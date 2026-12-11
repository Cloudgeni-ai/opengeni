//! Agent restarts and removal: VMs taken back, ids blocked, generations
//! fenced, teardowns ordered.

use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use compute_core::HostPolicy;
use compute_engine::{CancellationToken, EngineError, ErrorKind};
use compute_host::protocol::{
    DurabilityName, ErrorCode, Id, LevelName, PriorityName, Reply, Request, SandboxConfig,
    SleepConfig,
};
use compute_host::{
    Archive, Claimed, Directory, FetchInto, FetchedMemory, Owned, OwnerEpoch, Receipt, SavedFiles,
    Stamp, Store,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Semaphore;
use tokio::time::Instant;

use super::{Delays, Lab, NEVER, PAUSE_SOON, SAVE_IN_PLACE, SAVE_QUICKLY, id, vm_name};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restarted_agent_takes_back_running_vms_and_recovers_the_rest() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let (saved, running, paused) = (id(6), id(7), id(12));
    let in_place = id(14);
    lab.create(saved, SAVE_QUICKLY).await;
    lab.create(running, NEVER).await;
    lab.create(paused, PAUSE_SOON).await;
    lab.create(in_place, SAVE_IN_PLACE).await;
    lab.run(saved, &["set kept", "write saved-disk"]).await;
    lab.run(running, &["set alive", "write running-disk"]).await;
    lab.run(paused, &["set asleep"]).await;
    lab.run(in_place, &["set copied"]).await;
    lab.wait_level(saved, LevelName::Saved).await;
    lab.wait_level(paused, LevelName::Paused).await;
    lab.wait_until("the save in place", |status| {
        let view = Lab::sandbox(status, in_place);
        view.durability == DurabilityName::Local && view.step.is_none()
    })
    .await;
    let before = lab.status().await;
    let (root, world) = lab.stop().await;

    // VMs outlive the agent.
    assert!(world.live.lock().unwrap().contains(&vm_name(running)));
    assert!(world.live.lock().unwrap().contains(&vm_name(paused)));
    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    let after = lab.status().await;
    assert_eq!(after.sandboxes.len(), 4);
    for (old, new) in before.sandboxes.iter().zip(&after.sandboxes) {
        assert_eq!(
            (old.id, old.level, old.durability, old.generation),
            (new.id, new.level, new.durability, new.generation),
            "a restart changed a sandbox"
        );
    }
    assert_eq!(lab.world.adopted.load(Ordering::Relaxed), 3);
    assert!(
        lab.image(in_place),
        "a paused VM taken back keeps its saved copy"
    );
    assert_eq!(
        lab.run(saved, &["get", "disk"]).await,
        ["kept", "saved-disk"]
    );
    assert_eq!(
        lab.run(running, &["get", "disk"]).await,
        ["alive", "running-disk"],
        "the running VM was taken back as it was"
    );
    assert_eq!(lab.run(paused, &["get"]).await, ["asleep"]);
    assert_eq!(lab.run(in_place, &["get"]).await, ["copied"]);
    assert_eq!(
        lab.world.boots.load(Ordering::Relaxed),
        4,
        "nothing rebooted"
    );
    assert_eq!(lab.world.restores.load(Ordering::Relaxed), 1);
    lab.assert_clean();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn requests_for_a_replaced_execution_are_refused() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(13);
    lab.create(sandbox, SAVE_QUICKLY).await;
    assert_eq!(lab.current(sandbox).await.generation, 0, "not yet run");
    lab.run(sandbox, &["set first"]).await;
    let first = lab.current(sandbox).await.generation;
    assert_eq!(first, 1);
    let wake = |generation| Request::Wake {
        id: sandbox,
        generation: Some(generation),
        priority: PriorityName::Interactive,
    };
    assert!(matches!(
        lab.client.call(&wake(first)).await.unwrap(),
        Reply::Woken { generation, .. } if generation == first
    ));

    // Saving and restoring keep the guest's programs, so the execution
    // goes on.
    lab.wait_level(sandbox, LevelName::Saved).await;
    assert_eq!(lab.run(sandbox, &["get"]).await, ["first"]);
    assert_eq!(lab.current(sandbox).await.generation, first);
    assert!(matches!(
        lab.client.call(&wake(first)).await.unwrap(),
        Reply::Woken { generation, .. } if generation == first
    ));

    // A crash loses them: the next boot is a new execution.
    lab.world.crash(&vm_name(sandbox));
    assert_eq!(lab.run(sandbox, &["get"]).await, [""]);
    let second = lab.current(sandbox).await.generation;
    assert_eq!(second, first + 1);
    let reply = lab.client.call(&wake(first)).await.unwrap();
    assert!(
        matches!(
            reply,
            Reply::Error {
                code: ErrorCode::Stale,
                ..
            }
        ),
        "{reply:?}"
    );
    let reply = lab
        .client
        .call(&Request::Remove {
            id: sandbox,
            generation: Some(first),
        })
        .await
        .unwrap();
    assert!(
        matches!(
            reply,
            Reply::Error {
                code: ErrorCode::Stale,
                ..
            }
        ),
        "{reply:?}"
    );
    assert_eq!(lab.status().await.sandboxes.len(), 1, "a stale remove ran");
    let reply = lab
        .client
        .call(&Request::Remove {
            id: sandbox,
            generation: Some(second),
        })
        .await
        .unwrap();
    assert_eq!(reply, Reply::Done);
    lab.assert_clean();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_holds_outlast_a_restart_unless_they_lapse_meanwhile() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(17);
    lab.create(sandbox, PAUSE_SOON).await;
    let hold = |name: &str, ttl_ms| Request::Hold {
        id: sandbox,
        generation: None,
        hold: name.into(),
        ttl_ms,
        priority: PriorityName::Interactive,
    };
    assert_eq!(
        lab.client.call(&hold("turn", None)).await.unwrap(),
        Reply::Done
    );
    assert_eq!(
        lab.client.call(&hold("brief", Some(300))).await.unwrap(),
        Reply::Done
    );
    lab.wait_level(sandbox, LevelName::Running).await;
    let (root, world) = lab.stop().await;
    tokio::time::sleep(Duration::from_millis(400)).await;

    // The open-ended hold is back; the brief one lapsed while no agent ran.
    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    assert_eq!(lab.current(sandbox).await.holds, 1);
    tokio::time::sleep(Duration::from_millis(500)).await;
    let status = lab.status().await;
    assert_eq!(Lab::sandbox(&status, sandbox).level, LevelName::Running);
    assert_eq!(
        lab.world.boots.load(Ordering::Relaxed),
        1,
        "it kept running"
    );

    // Released, it is forgotten for good: idle, it pauses, and stays
    // unheld across another restart.
    let release = Request::Release {
        id: sandbox,
        generation: None,
        hold: "turn".into(),
    };
    assert_eq!(lab.client.call(&release).await.unwrap(), Reply::Done);
    lab.wait_level(sandbox, LevelName::Paused).await;
    let (root, world) = lab.stop().await;
    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    assert_eq!(lab.current(sandbox).await.holds, 0);
    lab.assert_clean();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn replies_name_the_execution_they_reached() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(16);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set first"]).await;
    let first = lab.current(sandbox).await.generation;
    let wake = Request::Wake {
        id: sandbox,
        generation: None,
        priority: PriorityName::Interactive,
    };
    let reply = lab.client.call(&wake).await.unwrap();
    assert!(
        matches!(reply, Reply::Woken { generation, .. } if generation == first),
        "{reply:?}"
    );

    // A connection that names no execution follows the sandbox to a fresh
    // boot, and says it reached the new one.
    lab.world.crash(&vm_name(sandbox));
    let (reply, mut stream) = lab
        .client
        .connect(sandbox, None, 52, PriorityName::Interactive)
        .await
        .unwrap();
    let second = first + 1;
    assert!(
        matches!(reply, Reply::Connected { generation, .. } if generation == second),
        "{reply:?}"
    );
    stream.get_mut().write_all(b"get\nexit\n").await.unwrap();
    let mut output = String::new();
    stream.read_to_string(&mut output).await.unwrap();
    assert_eq!(output, "\n", "the new execution starts empty");
    assert_eq!(lab.current(sandbox).await.generation, second);

    // One that names the old execution is refused rather than reaching
    // the new one.
    let (reply, _) = lab
        .client
        .connect(sandbox, Some(first), 52, PriorityName::Interactive)
        .await
        .unwrap();
    assert!(
        matches!(
            reply,
            Reply::Error {
                code: ErrorCode::Stale,
                ..
            }
        ),
        "{reply:?}"
    );
    let (reply, _) = lab
        .client
        .connect(sandbox, Some(second), 52, PriorityName::Interactive)
        .await
        .unwrap();
    assert!(
        matches!(reply, Reply::Connected { generation, .. } if generation == second),
        "{reply:?}"
    );
    lab.assert_clean();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_removal_cut_short_finishes_on_the_next_start() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let (doomed, kept) = (id(14), id(15));
    lab.create(doomed, NEVER).await;
    lab.create(kept, NEVER).await;
    lab.run(doomed, &["set x"]).await;
    let dir = lab.sandbox_dir(doomed);
    let (root, world) = lab.stop().await;

    // The agent died right after recording that removal began.
    let path = dir.join("sandbox.json");
    let mut record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    record["removing"] = true.into();
    std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    // And an unfinished creation left a directory without a record.
    let unfinished = root.join("state/vm/firecracker").join(id(16).to_string());
    std::fs::create_dir_all(unfinished.join("root")).unwrap();

    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    lab.wait_until("the removal to finish", |_| !dir.exists())
        .await;
    let status = lab.status().await;
    assert_eq!(status.sandboxes.len(), 1);
    assert_eq!(status.sandboxes[0].id, kept);
    assert!(!unfinished.exists());
    assert!(
        !lab.world.live.lock().unwrap().contains(&vm_name(doomed)),
        "the removed sandbox's VM still runs"
    );
    // Its id is free again.
    lab.create(doomed, NEVER).await;
    assert_eq!(lab.run(doomed, &["get"]).await, [""]);
    lab.assert_clean();
}

/// A record the agent cannot read blocks its id: the sandbox is reported,
/// its VM and files are left alone, the id cannot be created again, and
/// no newcomer gets its ordinal (its VM's user and host link).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unreadable_record_blocks_its_id() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let (broken, other) = (id(40), id(41));
    lab.create(broken, NEVER).await;
    assert_eq!(lab.run(broken, &["set alive"]).await, ["ok"]);
    let ordinal = lab.record(broken)["ordinal"].clone();
    let (root, world) = lab.stop().await;
    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    let mut record = lab.record(broken);
    record["generation"] = "unreadable".into();
    let path = lab.sandbox_dir(broken).join("sandbox.json");
    std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    let (root, world) = lab.stop().await;
    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;

    let status = lab.status().await;
    assert!(status.sandboxes.is_empty(), "{status:?}");
    assert_eq!(status.blocked.len(), 1);
    assert_eq!(status.blocked[0].id, broken);
    assert!(
        lab.world.live.lock().unwrap().contains(&vm_name(broken)),
        "its VM is left running"
    );
    for request in [
        Request::Create {
            id: broken,
            config: SandboxConfig {
                disk_mib: None,
                scratch_disk: false,
                reach: Vec::new(),
                image: None,
                vcpus: 1,
                memory_mib: 256,
                memory_request_mib: None,
                cpu_request_millis: None,
                sleep: NEVER,
                link: None,
            },
        },
        Request::Wake {
            id: broken,
            generation: None,
            priority: PriorityName::Interactive,
        },
        Request::Remove {
            id: broken,
            generation: None,
        },
    ] {
        let reply = lab.client.call(&request).await.unwrap();
        assert!(
            matches!(
                reply,
                Reply::Error {
                    code: ErrorCode::Blocked,
                    ..
                }
            ),
            "{request:?}: {reply:?}"
        );
    }
    assert!(path.exists(), "its files are left alone");
    lab.create(other, NEVER).await;
    assert_ne!(lab.record(other)["ordinal"], ordinal);
    lab.assert_clean();
}

/// A record so damaged that the user and network its sandbox holds cannot
/// be told stops all creation: any newcomer could be handed the same ones.
/// Creation resumes once the damaged sandbox is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unknown_ordinal_stops_creation_until_it_is_resolved() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let (broken, other) = (id(42), id(43));
    lab.create(broken, NEVER).await;
    let (root, world) = lab.stop().await;
    let dir = root.join("state/vm/firecracker").join(broken.to_string());
    std::fs::write(dir.join("sandbox.json"), b"{ not a record").unwrap();
    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;

    assert_eq!(lab.status().await.blocked.len(), 1);
    let reply = lab.client.call(&create_request(other)).await.unwrap();
    assert!(is_error(&reply, ErrorCode::Internal), "{reply:?}");

    let (root, world) = lab.stop().await;
    world.live.lock().unwrap().remove(&vm_name(broken));
    std::fs::remove_dir_all(&dir).unwrap();
    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    lab.create(other, NEVER).await;
    lab.assert_clean();
}

/// A removal that deleted the record but not the files can be retried
/// with Remove, and a successful retry unblocks the id.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_removal_that_left_files_behind_is_retried_by_removing_again() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let doomed = id(44);
    lab.create(doomed, NEVER).await;
    let stuck = lab.sandbox_dir(doomed).join("stuck");
    std::fs::create_dir(&stuck).unwrap();
    std::fs::write(stuck.join("file"), b"").unwrap();
    if !super::freeze(&stuck) {
        // Root deletes it anyway; nothing to test.
        super::thaw(&stuck);
        return;
    }
    let remove = Request::Remove {
        id: doomed,
        generation: None,
    };
    let reply = lab.client.call(&remove).await.unwrap();
    assert!(matches!(reply, Reply::Error { .. }), "{reply:?}");
    let status = lab.status().await;
    assert_eq!(status.blocked.len(), 1, "{status:?}");
    assert!(!lab.sandbox_dir(doomed).join("sandbox.json").exists());

    super::thaw(&stuck);
    assert_eq!(lab.client.call(&remove).await.unwrap(), Reply::Done);
    let status = lab.status().await;
    assert!(status.blocked.is_empty(), "{status:?}");
    assert!(!lab.sandbox_dir(doomed).exists());
    lab.create(doomed, NEVER).await;
    lab.assert_clean();
}

fn create_request(id: Id) -> Request {
    Request::Create {
        id,
        config: SandboxConfig {
            disk_mib: None,
            scratch_disk: false,
            reach: Vec::new(),
            image: None,
            vcpus: 1,
            memory_mib: 256,
            memory_request_mib: None,
            cpu_request_millis: None,
            sleep: NEVER,
            link: None,
        },
    }
}

fn is_error(reply: &Reply, expected: ErrorCode) -> bool {
    matches!(reply, Reply::Error { code, .. } if *code == expected)
}

/// A sandbox whose recovery fails is blocked, never forgotten: its record
/// and files stay, its id cannot be created afresh over them, and removing
/// it deletes it properly.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failed_recovery_blocks_the_id_until_removed() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(43);
    lab.create(sandbox, SAVE_QUICKLY).await;
    lab.run(sandbox, &["set x"]).await;
    lab.wait_level(sandbox, LevelName::Saved).await;
    let dir = lab.sandbox_dir(sandbox);
    let (root, world) = lab.stop().await;
    std::fs::remove_file(dir.join("root/disk.ext4")).unwrap();

    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    let status = lab.status().await;
    assert!(status.sandboxes.is_empty(), "{status:?}");
    assert_eq!(status.blocked.len(), 1);
    assert_eq!(status.blocked[0].id, sandbox);
    let reply = lab.client.call(&create_request(sandbox)).await.unwrap();
    assert!(is_error(&reply, ErrorCode::Blocked), "{reply:?}");
    assert!(dir.join("sandbox.json").exists(), "its record is kept");

    let reply = lab
        .client
        .call(&Request::Remove {
            id: sandbox,
            generation: None,
        })
        .await
        .unwrap();
    assert_eq!(reply, Reply::Done);
    assert!(!dir.exists());
    assert_eq!(lab.status().await.blocked.len(), 0);
    lab.create(sandbox, NEVER).await;
    assert_eq!(lab.run(sandbox, &["get"]).await, [""]);
    lab.assert_clean();
}

/// A VM the restarted agent cannot check on is left running and its
/// sandbox blocked; only removing it stops the VM.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_vm_that_cannot_be_checked_is_left_running() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(44);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set alive"]).await;
    let (root, world) = lab.stop().await;
    world.unadoptable.lock().unwrap().insert(vm_name(sandbox));

    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    let status = lab.status().await;
    assert_eq!(status.blocked.len(), 1, "{status:?}");
    assert!(
        lab.world.live.lock().unwrap().contains(&vm_name(sandbox)),
        "the VM was stopped"
    );
    assert_eq!(lab.world.boots.load(Ordering::Relaxed), 1);
    let reply = lab
        .client
        .call(&Request::Remove {
            id: sandbox,
            generation: None,
        })
        .await
        .unwrap();
    assert_eq!(reply, Reply::Done);
    assert!(!lab.world.live.lock().unwrap().contains(&vm_name(sandbox)));
    lab.assert_clean();
}

/// A VM the restarted agent cannot take back books all its processors,
/// however little its sandbox asks for: the agent that started it set its
/// weight, which may stand for any request up to them, such as all of
/// them before requests had a smaller default.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_vm_not_taken_back_books_all_its_processors() {
    let policy = HostPolicy {
        cpu_budget: Some(1500),
        ..HostPolicy::default()
    };
    let lab = Lab::new(Delays::default(), policy).await;
    let sandbox = id(44);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set alive"]).await;
    let reserved = |status: &compute_host::protocol::HostStatus| status.cpu.unwrap().reserved;
    assert_eq!(
        reserved(&lab.status().await),
        100,
        "one vCPU at the default"
    );
    let (root, world) = lab.stop().await;
    world.unadoptable.lock().unwrap().insert(vm_name(sandbox));

    let lab = Lab::start(root, world, Delays::default(), policy).await;
    let status = lab.status().await;
    assert_eq!(status.blocked.len(), 1, "{status:?}");
    assert_eq!(reserved(&status), 1000, "{status:?}");
    let reply = lab
        .client
        .call(&Request::Remove {
            id: sandbox,
            generation: None,
        })
        .await
        .unwrap();
    assert_eq!(reply, Reply::Done);
    lab.wait_until("its VM's processors to come back", |status| {
        reserved(status) == 0
    })
    .await;
    lab.assert_clean();
}

/// A VM whose VMM does not answer when the agent restarts, such as one the
/// guard holds frozen until the lease is renewed, is taken back once it
/// answers: its sandbox is no longer blocked, its guest kept running with
/// what it held, and the processors and memory booked for it while it was
/// not managed come back, so the host admits new sandboxes again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_vm_that_answers_later_is_taken_back() {
    // Room for the blocked VM's 1000 booked or for two sandboxes at 100
    // each, not for both.
    let policy = HostPolicy {
        cpu_budget: Some(1050),
        ..HostPolicy::default()
    };
    let lab = Lab::new(Delays::default(), policy).await;
    let sandbox = id(45);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set alive"]).await;
    let reserved = |status: &compute_host::protocol::HostStatus| status.cpu.unwrap().reserved;
    let booked = lab.status().await;
    let (root, world) = lab.stop().await;
    world.unadoptable.lock().unwrap().insert(vm_name(sandbox));

    let lab = Lab::start(root, world, Delays::default(), policy).await;
    let status = lab.status().await;
    assert_eq!(status.blocked.len(), 1, "{status:?}");
    assert_eq!(reserved(&status), 1000, "{status:?}");
    // Still not answering: tried again, and still blocked.
    tokio::time::sleep(Duration::from_millis(400)).await;
    let status = lab.status().await;
    assert_eq!(status.blocked.len(), 1, "{status:?}");
    assert_eq!(reserved(&status), 1000, "{status:?}");
    let other = id(46);
    let refused = lab
        .client
        .call(&Request::Create {
            id: other,
            config: SandboxConfig::new(1, 256, NEVER),
        })
        .await
        .unwrap();
    assert!(
        matches!(
            refused,
            Reply::Error {
                code: ErrorCode::HostFull,
                ..
            }
        ),
        "the blocked VM's processors are booked: {refused:?}"
    );

    lab.world.unadoptable.lock().unwrap().clear();
    lab.wait_until("the sandbox to be taken back", |status| {
        status.blocked.is_empty() && status.sandboxes.iter().any(|s| s.id == sandbox)
    })
    .await;
    // Its memory, processors and disk writes are booked as before the
    // restart, no longer as a VM the agent does not manage.
    let status = lab.status().await;
    assert_eq!(reserved(&status), reserved(&booked), "{status:?}");
    assert_eq!(
        status.capacity.as_ref().map(|c| c.reserved),
        booked.capacity.as_ref().map(|c| c.reserved),
        "{status:?}"
    );
    assert_eq!(
        status.disk.as_ref().map(|d| d.booked),
        booked.disk.as_ref().map(|d| d.booked),
        "{status:?}"
    );
    assert_eq!(lab.run(sandbox, &["get"]).await, ["alive"]);
    assert_eq!(
        lab.world.boots.load(Ordering::Relaxed),
        1,
        "never booted again"
    );
    lab.create(other, NEVER).await;
    assert_eq!(lab.run(other, &["get"]).await, [""]);
    lab.assert_clean();
}

/// A VM that ended while its sandbox was blocked, such as one the guard
/// killed while the lease had run out, is found gone when recovery is
/// tried again: its sandbox is taken back asleep, nothing stays booked for
/// the VM, and its next wake boots from its disk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_vm_gone_when_tried_again_frees_its_sandbox() {
    let policy = HostPolicy {
        cpu_budget: Some(1050),
        ..HostPolicy::default()
    };
    let lab = Lab::new(Delays::default(), policy).await;
    let sandbox = id(48);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set alive"]).await;
    let reserved = |status: &compute_host::protocol::HostStatus| status.cpu.unwrap().reserved;
    let (root, world) = lab.stop().await;
    world.unadoptable.lock().unwrap().insert(vm_name(sandbox));

    let lab = Lab::start(root, world, Delays::default(), policy).await;
    let status = lab.status().await;
    assert_eq!(status.blocked.len(), 1, "{status:?}");
    assert_eq!(reserved(&status), 1000, "{status:?}");

    lab.world.crash(&vm_name(sandbox));
    lab.world.unadoptable.lock().unwrap().clear();
    let status = lab
        .wait_until("the sandbox to be taken back", |status| {
            status.blocked.is_empty() && status.sandboxes.iter().any(|s| s.id == sandbox)
        })
        .await;
    assert_eq!(reserved(&status), 0, "{status:?}");
    assert_eq!(lab.run(sandbox, &["get"]).await, [""]);
    assert_eq!(lab.world.boots.load(Ordering::Relaxed), 2, "booted again");
    lab.assert_clean();
}

/// A sandbox removed while its recovery waits to be tried again is not
/// tried again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_removed_while_blocked_is_not_tried_again() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(47);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set alive"]).await;
    let (root, world) = lab.stop().await;
    world.unadoptable.lock().unwrap().insert(vm_name(sandbox));

    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    assert_eq!(lab.status().await.blocked.len(), 1);
    let reply = lab
        .client
        .call(&Request::Remove {
            id: sandbox,
            generation: None,
        })
        .await
        .unwrap();
    assert_eq!(reply, Reply::Done);
    lab.world.unadoptable.lock().unwrap().clear();
    tokio::time::sleep(Duration::from_millis(400)).await;
    let status = lab.status().await;
    assert!(status.blocked.is_empty(), "{status:?}");
    assert!(status.sandboxes.is_empty(), "{status:?}");
    assert!(!lab.world.live.lock().unwrap().contains(&vm_name(sandbox)));
    lab.assert_clean();
}

/// A removal gives its VM's processors back as soon as the VM has ended:
/// while the store is still deleting its copy, and when that then fails.
/// Only its id stays blocked, until removing it again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_removal_gives_its_vms_processors_back_once_the_vm_ends() {
    let policy = HostPolicy {
        cpu_budget: Some(1500),
        ..HostPolicy::default()
    };
    let root = Lab::root();
    let shelf = root.join("shelf");
    let refusing = Arc::new(AtomicBool::new(false));
    let deletes = Arc::new(Semaphore::new(0));
    let store = || Undeletable {
        inner: Directory::new(&shelf),
        refusing: Arc::clone(&refusing),
        deletes: Arc::clone(&deletes),
    };
    let lab = Lab::start_stored_configured(root, Arc::default(), store(), |config| {
        config.policy = policy;
    })
    .await;
    let sandbox = id(48);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set alive"]).await;
    let (root, world) = lab.stop().await;
    // Not taken back, it books all its processors.
    world.unadoptable.lock().unwrap().insert(vm_name(sandbox));
    let lab = Lab::start_stored_configured(root, world, store(), |config| {
        config.policy = policy;
    })
    .await;
    let reserved = |status: &compute_host::protocol::HostStatus| status.cpu.unwrap().reserved;
    assert_eq!(reserved(&lab.status().await), 1000);

    // The store holds the delete, and refuses it once let go.
    refusing.store(true, Ordering::SeqCst);
    let remove = Request::Remove {
        id: sandbox,
        generation: None,
    };
    let removing = tokio::spawn({
        let (client, remove) = (lab.client.clone(), remove.clone());
        async move { client.call(&remove).await.unwrap() }
    });
    lab.wait_until("its VM's processors to come back", |status| {
        reserved(status) == 0
    })
    .await;
    assert!(
        !lab.world.live.lock().unwrap().contains(&vm_name(sandbox)),
        "its VM ended"
    );
    assert!(!removing.is_finished(), "the delete is still held");
    // They are free for a sandbox that asks for most of the host.
    let config = SandboxConfig {
        disk_mib: None,
        scratch_disk: false,
        reach: Vec::new(),
        image: None,
        vcpus: 1,
        memory_mib: 256,
        memory_request_mib: None,
        cpu_request_millis: Some(1000),
        sleep: NEVER,
        link: None,
    };
    let other = id(49);
    let reply = lab
        .client
        .call(&Request::Create { id: other, config })
        .await
        .unwrap();
    assert_eq!(reply, Reply::Done);
    assert_eq!(lab.run(other, &["set awake", "get"]).await, ["ok", "awake"]);
    assert_eq!(reserved(&lab.status().await), 1000, "the new sandbox's");

    deletes.add_permits(1);
    let reply = removing.await.unwrap();
    assert!(matches!(reply, Reply::Error { .. }), "{reply:?}");
    assert_eq!(lab.status().await.blocked.len(), 1, "its id stays blocked");
    assert_eq!(reserved(&lab.status().await), 1000, "the new sandbox's");

    refusing.store(false, Ordering::SeqCst);
    deletes.add_permits(1);
    assert_eq!(lab.client.call(&remove).await.unwrap(), Reply::Done);
    assert_eq!(lab.status().await.blocked.len(), 0);
    assert_eq!(reserved(&lab.status().await), 1000, "the new sandbox's");
    lab.assert_clean();
}

/// A store whose deletes each wait for a permit from `deletes`, as a slow
/// one's take their time, and then fail while `refusing` is set, as one
/// out of reach does.
struct Undeletable {
    inner: Directory,
    refusing: Arc<AtomicBool>,
    deletes: Arc<Semaphore>,
}

impl Store for Undeletable {
    fn archive(
        &self,
        id: Id,
        save: Stamp,
        files: &SavedFiles,
        cancel: &CancellationToken,
    ) -> impl Future<Output = Result<Archive, EngineError>> + Send {
        self.inner.archive(id, save, files, cancel)
    }

    fn verify(
        &self,
        id: Id,
        receipt: &Receipt,
    ) -> impl Future<Output = Result<bool, EngineError>> + Send {
        self.inner.verify(id, receipt)
    }

    fn fetch(
        &self,
        id: Id,
        into: &FetchInto,
    ) -> impl Future<Output = Result<FetchedMemory, EngineError>> + Send {
        self.inner.fetch(id, into)
    }

    fn delete(
        &self,
        id: Id,
        own: OwnerEpoch,
    ) -> impl Future<Output = Result<Owned<()>, EngineError>> + Send {
        let (refusing, permits) = (Arc::clone(&self.refusing), Arc::clone(&self.deletes));
        let deleting = self.inner.delete(id, own);
        async move {
            permits.acquire().await.expect("never closed").forget();
            if refusing.load(Ordering::SeqCst) {
                return Err(EngineError::new(
                    ErrorKind::Transient,
                    "delete",
                    "the store is out of reach",
                ));
            }
            deleting.await
        }
    }

    fn claim(
        &self,
        id: Id,
        own: OwnerEpoch,
    ) -> impl Future<Output = Result<Owned<Option<Claimed>>, EngineError>> + Send {
        self.inner.claim(id, own)
    }

    fn forget_memory(
        &self,
        id: Id,
        change: Stamp,
    ) -> impl Future<Output = Result<Owned<Option<Receipt>>, EngineError>> + Send {
        self.inner.forget_memory(id, change)
    }
}

/// A VM that died is torn down before its replacement starts, however long
/// the teardown takes, so the teardown never touches the new VM's jail.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_replacement_waits_for_the_dead_vms_teardown() {
    let delays = Delays {
        stop: Duration::from_millis(300),
        ..Delays::default()
    };
    let lab = Lab::new(delays, HostPolicy::default()).await;
    let sandbox = id(45);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set lost"]).await;
    lab.world.crash(&vm_name(sandbox));
    let started = Instant::now();
    assert_eq!(lab.run(sandbox, &["get"]).await, [""]);
    assert!(started.elapsed() >= Duration::from_millis(250));
    assert_eq!(lab.world.boots.load(Ordering::Relaxed), 2);
    lab.assert_clean();
}

/// An agent that stops part way through checking a VM's disk leaves no
/// proof the disk kept every write. The next agent takes the VM back and
/// never saves it, but the sandbox is not broken: it still wakes and runs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_vm_whose_disk_check_was_cut_short_still_wakes_and_runs() {
    const SAVE_LATER: SleepConfig = SleepConfig {
        pause_after_ms: Some(30),
        save_after_ms: Some(1_500),
        keep_memory: true,
        ..NEVER
    };
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(47);
    lab.create(sandbox, SAVE_LATER).await;
    lab.run(sandbox, &["set alive"]).await;
    lab.wait_level(sandbox, LevelName::Paused).await;
    let marker = lab.sandbox_dir(sandbox).join("disk-check");
    let (root, world) = lab.stop().await;
    // As if the agent stopped after the VMM synced the disk but before it
    // learned how that went.
    std::fs::write(&marker, "").unwrap();

    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    let view = lab.current(sandbox).await;
    assert!(view.unsavable && !view.broken, "{view:?}");
    let reply = lab.sleep_to(sandbox, LevelName::Saved).await;
    assert!(is_error(&reply, ErrorCode::Invalid), "{reply:?}");
    // Well past its save time it is still only paused, and never saved.
    tokio::time::sleep(Duration::from_secs(2)).await;
    let view = lab.current(sandbox).await;
    assert_eq!(
        (view.level, view.durability),
        (LevelName::Paused, DurabilityName::Volatile),
        "{view:?}"
    );
    assert!(!lab.image(sandbox));
    assert!(marker.exists(), "the record of the cut-short check went");

    let reply = lab.wake(sandbox).await;
    assert!(matches!(reply, Reply::Woken { .. }), "{reply:?}");
    assert_eq!(lab.run(sandbox, &["get"]).await, ["alive"]);
    let view = lab.current(sandbox).await;
    assert!(view.unsavable && !view.broken, "{view:?}");
    assert_eq!(lab.world.boots.load(Ordering::Relaxed), 1);
    assert_eq!(lab.world.restores.load(Ordering::Relaxed), 0);
    lab.assert_clean();
}

/// A sandbox recorded as remote whose eviction left local files behind has
/// them deleted on the next start; nothing relies on them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn local_files_an_eviction_left_are_deleted_on_restart() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(46);
    lab.create(sandbox, SAVE_QUICKLY).await;
    lab.run(sandbox, &["set x"]).await;
    lab.wait_level(sandbox, LevelName::Saved).await;
    let dir = lab.sandbox_dir(sandbox);
    let (root, world) = lab.stop().await;
    // As if the eviction recorded the disk remote, then failed to delete.
    let path = dir.join("sandbox.json");
    let mut record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    record["disk"] = "remote".into();
    std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    assert!(dir.join("root/disk.ext4").exists());

    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    assert_eq!(lab.current(sandbox).await.level, LevelName::Remote);
    assert!(!dir.join("root/disk.ext4").exists());
    assert!(
        std::fs::read_dir(dir.join("images")).map_or(true, |entries| entries.count() == 0),
        "memory images are left"
    );
    lab.assert_clean();
}

/// A restart does not reset how long a sleeping sandbox has been idle, so
/// its retention clocks run on: a sandbox idle for almost its forget time
/// forgets its memory soon after the restart, not a full period later.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_keeps_how_long_a_sandbox_has_been_idle() {
    const FORGET_MS: u64 = 60_000;
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(47);
    let config = SleepConfig {
        forget_after_ms: Some(FORGET_MS),
        ..SAVE_QUICKLY
    };
    let unix_ms = || {
        u64::try_from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis(),
        )
        .unwrap()
    };
    lab.create(sandbox, config).await;
    let used = unix_ms();
    lab.run(sandbox, &["set x"]).await;
    lab.wait_level(sandbox, LevelName::Saved).await;
    let recorded = lab.record(sandbox)["last_used_ms"].as_u64().unwrap();
    assert!(
        (used..=unix_ms()).contains(&recorded),
        "the save recorded the last activity: {recorded} not after {used}"
    );
    let dir = lab.sandbox_dir(sandbox);
    let (root, world) = lab.stop().await;
    // As if its last activity were most of a forget period ago.
    let path = dir.join("sandbox.json");
    let mut record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    record["last_used_ms"] = (unix_ms() - FORGET_MS + 500).into();
    std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();

    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    lab.wait_until("the memory forgotten", |status| {
        !Lab::sandbox(status, sandbox).memory_saved
    })
    .await;
    assert_eq!(lab.run(sandbox, &["get"]).await, [""], "booted fresh");
    lab.assert_clean();
}

/// A pause records the sandbox's last activity, so an agent restarted
/// before the save counts its idle time from then, not from its boot.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pause_records_when_the_sandbox_was_last_used() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(48);
    let unix_ms = || {
        u64::try_from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis(),
        )
        .unwrap()
    };
    lab.create(sandbox, PAUSE_SOON).await;
    lab.run(sandbox, &["set x"]).await;
    lab.wait_level(sandbox, LevelName::Paused).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let used = unix_ms();
    lab.run(sandbox, &["get"]).await;
    lab.wait_level(sandbox, LevelName::Paused).await;
    let recorded = lab.record(sandbox)["last_used_ms"].as_u64().unwrap();
    assert!(
        (used..=unix_ms()).contains(&recorded),
        "the pause recorded the last activity: {recorded} not after {used}"
    );
    lab.assert_clean();
}

/// A restarted agent hands the core a sandbox together with its holds, so
/// a sandbox whose memory was due to be forgotten while no agent ran, but
/// which a caller holds awake, wakes with its memory instead of losing it.
/// A holds file that cannot be read holds it awake the same way, until
/// that hold is released by name.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn holds_taken_back_on_restart_come_before_any_forgetting() {
    const FORGET_MS: u64 = 60_000;
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let (held, unreadable) = (id(49), id(50));
    let config = SleepConfig {
        forget_after_ms: Some(FORGET_MS),
        ..SAVE_QUICKLY
    };
    for sandbox in [held, unreadable] {
        lab.create(sandbox, config).await;
        lab.run(sandbox, &["set kept"]).await;
        lab.wait_level(sandbox, LevelName::Saved).await;
    }
    let dirs = [lab.sandbox_dir(held), lab.sandbox_dir(unreadable)];
    let (root, world) = lab.stop().await;
    let long_ago = u64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis(),
    )
    .unwrap()
        - 2 * FORGET_MS;
    for dir in &dirs {
        // Idle past its forget time, as if the agent had been down long.
        let path = dir.join("sandbox.json");
        let mut record: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        record["last_used_ms"] = long_ago.into();
        std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    }
    // A hold acknowledged just before the agent stopped, its wake not yet
    // started; and a holds file damaged meanwhile.
    std::fs::write(dirs[0].join("holds.json"), r#"{"turn":null}"#).unwrap();
    std::fs::write(dirs[1].join("holds.json"), "not json").unwrap();

    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    let status = lab.status().await;
    let forgets = status
        .steps
        .iter()
        .find(|(name, _)| name == "forget")
        .map(|(_, stats)| stats.started);
    assert_eq!(
        forgets,
        Some(0),
        "a forget started before the holds were back"
    );
    for sandbox in [held, unreadable] {
        assert_eq!(lab.current(sandbox).await.holds, 1);
        lab.wait_level(sandbox, LevelName::Running).await;
        assert_eq!(
            lab.run(sandbox, &["get"]).await,
            ["kept"],
            "its memory was forgotten"
        );
    }
    let release = Request::Release {
        id: unreadable,
        generation: None,
        hold: "holds-file-unreadable".into(),
    };
    assert_eq!(lab.client.call(&release).await.unwrap(), Reply::Done);
    assert_eq!(lab.current(unreadable).await.holds, 0);
    lab.assert_clean();
}

/// Creating a sandbox whose directory is already there is refused, and the
/// directory is left as it was.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn create_refuses_an_existing_directory() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(42);
    let dir = lab.sandbox_dir(sandbox);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("kept"), "kept").unwrap();
    let reply = lab
        .client
        .call(&Request::Create {
            id: sandbox,
            config: SandboxConfig {
                disk_mib: None,
                scratch_disk: false,
                reach: Vec::new(),
                image: None,
                vcpus: 1,
                memory_mib: 256,
                memory_request_mib: None,
                cpu_request_millis: None,
                sleep: NEVER,
                link: None,
            },
        })
        .await
        .unwrap();
    assert!(
        matches!(
            reply,
            Reply::Error {
                code: ErrorCode::Exists,
                ..
            }
        ),
        "{reply:?}"
    );
    assert_eq!(std::fs::read_to_string(dir.join("kept")).unwrap(), "kept");
    assert_eq!(lab.status().await.sandboxes.len(), 0, "nothing was created");
    lab.assert_clean();
}

/// A client that lost the reply to its create retries it: the same
/// settings find the sandbox already made, other settings are refused, and
/// either way there is one sandbox.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_repeated_create_succeeds_only_with_the_same_settings() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(43);
    let config = SandboxConfig {
        disk_mib: None,
        scratch_disk: false,
        reach: Vec::new(),
        image: None,
        vcpus: 1,
        memory_mib: 256,
        memory_request_mib: None,
        cpu_request_millis: None,
        sleep: NEVER,
        link: None,
    };
    let create = |config: SandboxConfig| Request::Create {
        id: sandbox,
        config,
    };
    for _ in 0..2 {
        let reply = lab.client.call(&create(config.clone())).await.unwrap();
        assert!(matches!(reply, Reply::Done), "{reply:?}");
    }
    let other = SandboxConfig {
        image: None,
        memory_mib: 512,
        ..config.clone()
    };
    let reply = lab.client.call(&create(other)).await.unwrap();
    assert!(
        matches!(
            reply,
            Reply::Error {
                code: ErrorCode::Exists,
                ..
            }
        ),
        "{reply:?}"
    );
    assert_eq!(lab.status().await.sandboxes.len(), 1);
    let reply = lab
        .client
        .call(&Request::Remove {
            id: sandbox,
            generation: None,
        })
        .await
        .unwrap();
    assert!(matches!(reply, Reply::Done), "{reply:?}");
    let reply = lab
        .client
        .call(&Request::Remove {
            id: sandbox,
            generation: None,
        })
        .await
        .unwrap();
    assert!(
        matches!(
            reply,
            Reply::Error {
                code: ErrorCode::NotFound,
                ..
            }
        ),
        "a repeated remove: {reply:?}"
    );
    lab.assert_clean();
}

/// Fake guest memory spanning several pages, every one of them `fill`
/// but for the last few bytes, which are `tail`: changing only the tail
/// changes only the last page, so a diff merged over the wrong base loses
/// the others.
fn pages(fill: char, tail: char) -> String {
    let mut value: String = std::iter::repeat_n(fill, 3 * 4096 + 100).collect();
    value.extend(std::iter::repeat_n(tail, 8));
    value
}

/// Full and diff snapshots taken so far.
fn snapshots(lab: &Lab) -> (usize, usize) {
    let [full, diff] = &lab.world.snapshots;
    (full.load(Ordering::Relaxed), diff.load(Ordering::Relaxed))
}

/// Asks for sandbox `id` to be saved and its VM ended, and waits for it.
async fn saved(lab: &Lab, id: Id) {
    assert_eq!(lab.sleep_to(id, LevelName::Saved).await, Reply::Done);
    lab.wait_level(id, LevelName::Saved).await;
}

async fn restarted(lab: Lab) -> Lab {
    let (root, world) = lab.stop().await;
    Lab::start(root, world, Delays::default(), HostPolicy::default()).await
}

/// The record of what sandbox `id`'s live VM memory is based on.
fn base_record(lab: &Lab, id: Id) -> PathBuf {
    lab.sandbox_dir(id).join("memory-base.json")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_beside_a_vm_keeps_its_saves_to_what_changed() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(3);
    lab.create(sandbox, NEVER).await;
    let (first, second) = (pages('a', 'x'), pages('a', 'y'));
    lab.run(sandbox, &[&format!("set {first}")]).await;
    let lab = restarted(lab).await;
    assert_eq!(lab.world.adopted.load(Ordering::Relaxed), 1);
    saved(&lab, sandbox).await;
    assert_eq!(
        snapshots(&lab),
        (0, 1),
        "a VM booted before the restart is saved as a diff over zeros"
    );
    assert_eq!(
        lab.run(sandbox, &["get", &format!("set {second}")]).await,
        [first.as_str(), "ok"]
    );
    assert_eq!(lab.world.restores.load(Ordering::Relaxed), 1);
    let lab = restarted(lab).await;
    assert_eq!(lab.world.adopted.load(Ordering::Relaxed), 2);
    saved(&lab, sandbox).await;
    assert_eq!(
        snapshots(&lab),
        (0, 2),
        "a VM restored before the restart is saved as a diff over its image"
    );
    assert_eq!(lab.run(sandbox, &["get"]).await, [second.as_str()]);
    assert_eq!(lab.world.restores.load(Ordering::Relaxed), 2);
    lab.assert_clean();
}

/// A snapshot resets the VMM's record of which pages changed. From the
/// moment it is taken until its image is published, a restarted agent has
/// no base to save a diff over, so the record of the base is gone by then.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_base_record_is_withdrawn_before_each_snapshot() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(3);
    lab.create(sandbox, NEVER).await;
    let (first, second) = (pages('a', 'x'), pages('a', 'y'));
    lab.run(sandbox, &[&format!("set {first}")]).await;
    saved(&lab, sandbox).await;
    lab.run(sandbox, &[&format!("set {second}")]).await;
    assert!(
        base_record(&lab, sandbox).exists(),
        "a restored VM's base is recorded"
    );
    lab.world
        .stall_after_snapshots
        .store(true, Ordering::SeqCst);
    assert_eq!(lab.sleep_to(sandbox, LevelName::Saved).await, Reply::Done);
    let stalled = Instant::now() + Duration::from_secs(10);
    while snapshots(&lab) != (0, 2) {
        assert!(
            Instant::now() < stalled,
            "no snapshot: {:?}",
            snapshots(&lab)
        );
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    assert!(
        !base_record(&lab, sandbox).exists(),
        "the base record outlived the snapshot that reset the changed pages"
    );
    lab.world
        .stall_after_snapshots
        .store(false, Ordering::SeqCst);
    lab.wait_level(sandbox, LevelName::Saved).await;
    assert_eq!(lab.run(sandbox, &["get"]).await, [second.as_str()]);
    assert!(
        base_record(&lab, sandbox).exists(),
        "a restored VM's base is recorded"
    );
    lab.assert_clean();
}

/// After a restart, a VM whose base is not recorded, or recorded for a
/// process that is not the one running, as when its VM was started again
/// after the record was written, is saved whole: these VMs were restored
/// from an image, so a diff over zeros would lose every page they did not
/// change since.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_vm_without_its_own_base_record_is_saved_whole_after_a_restart() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let (unrecorded, foreign) = (id(3), id(4));
    let (first, second) = (pages('a', 'x'), pages('a', 'y'));
    for sandbox in [unrecorded, foreign] {
        lab.create(sandbox, NEVER).await;
        lab.run(sandbox, &[&format!("set {first}")]).await;
        saved(&lab, sandbox).await;
        lab.run(sandbox, &[&format!("set {second}")]).await;
    }
    assert_eq!(lab.world.restores.load(Ordering::Relaxed), 2);
    std::fs::remove_file(base_record(&lab, unrecorded)).unwrap();
    let path = base_record(&lab, foreign);
    let mut record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    record["process"] = "another process".into();
    record["image"] = serde_json::Value::Null;
    std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    let lab = restarted(lab).await;
    assert_eq!(lab.world.adopted.load(Ordering::Relaxed), 2);
    for sandbox in [unrecorded, foreign] {
        saved(&lab, sandbox).await;
    }
    assert_eq!(snapshots(&lab), (2, 2), "each next save holds every page");
    for sandbox in [unrecorded, foreign] {
        assert_eq!(lab.run(sandbox, &["get"]).await, [second.as_str()]);
    }
    lab.assert_clean();
}
