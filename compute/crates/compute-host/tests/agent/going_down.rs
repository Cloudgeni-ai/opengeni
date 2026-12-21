//! An agent asked to stop as its machine goes down saves every VM first
//! (ADR 50): each sandbox wakes after the boot from its memory image, with
//! its programs, instead of booting afresh with what its guest had written
//! to its disk.

use std::sync::atomic::Ordering;
use std::time::Duration;

use compute_core::{HostPolicy, Priority, Step};
use compute_host::protocol::{
    DurabilityName, Id, LevelName, Reply, Request, SandboxConfig, SleepConfig,
};
use compute_host::{GoingDownSaves, HostError};
use compute_protocol::fleet::{Ruling, Verdict};
use tokio::time::Instant;

use super::{Delays, Lab, NEVER, PAUSE_SOON, SAVE_IN_PLACE, SAVE_QUICKLY, id, vm_name};

/// Plenty of time, for the saves that must all finish.
const AMPLE: Duration = Duration::from_secs(20);

/// Whether the agent holds `id` saved on this host, with its memory, as
/// its record vouches.
async fn assert_saved(lab: &Lab, id: Id) {
    let view = lab.current(id).await;
    assert_eq!(
        (
            view.level,
            view.durability,
            view.memory_saved,
            view.step.clone()
        ),
        (LevelName::Saved, DurabilityName::Local, true, None),
        "{id}: {view:#?}"
    );
    assert!(lab.image(id), "{id}: the record vouches for its image");
}

/// Whether `id` has a VM process.
fn live(lab: &Lab, id: Id) -> bool {
    lab.world.live.lock().unwrap().contains(&vm_name(id))
}

/// How many memory snapshots the fake took, full and diff.
fn snapshots(lab: &Lab) -> usize {
    lab.world
        .snapshots
        .iter()
        .map(|kind| kind.load(Ordering::Relaxed))
        .sum()
}

/// Creates `id` with `memory_mib` of memory.
async fn create_sized(lab: &Lab, id: Id, memory_mib: u32) {
    let config = SandboxConfig {
        disk_mib: None,
        scratch_disk: false,
        reach: Vec::new(),
        image: None,
        vcpus: 1,
        memory_mib,
        memory_request_mib: None,
        cpu_request_millis: None,
        sleep: NEVER,
        link: None,
    };
    let reply = lab
        .client
        .call(&Request::Create { id, config })
        .await
        .unwrap();
    assert_eq!(reply, Reply::Done);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn going_down_saves_every_sandbox_with_a_vm_before_it_returns() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let (running, paused, in_place, held, asleep) = (id(1), id(2), id(3), id(4), id(5));
    let compressed = id(6);
    lab.create(running, NEVER).await;
    lab.create(paused, PAUSE_SOON).await;
    lab.create(in_place, SAVE_IN_PLACE).await;
    lab.create(held, NEVER).await;
    lab.create(asleep, SAVE_QUICKLY).await;
    let compressible = SleepConfig {
        compress: true,
        ..PAUSE_SOON
    };
    lab.create(compressed, compressible).await;
    let all = [running, paused, in_place, held, asleep, compressed];
    for sandbox in all {
        lab.run(sandbox, &[&format!("set {sandbox}")]).await;
    }
    assert_eq!(
        lab.sleep_to(compressed, LevelName::Compressed).await,
        Reply::Done
    );
    lab.wait_level(compressed, LevelName::Compressed).await;
    lab.handle
        .hold(held, None, "turn", None, Priority::Interactive)
        .await
        .unwrap();
    lab.wait_level(paused, LevelName::Paused).await;
    lab.wait_level(asleep, LevelName::Saved).await;
    lab.wait_until("the save in place", |status| {
        let view = Lab::sandbox(status, in_place);
        view.durability == DurabilityName::Local && view.step.is_none()
    })
    .await;
    let before = snapshots(&lab);

    let saves = lab.handle.save_before_going_down(AMPLE).await;

    // The one already saved was not counted; the paused VM already saved
    // in place only ended.
    assert_eq!(
        GoingDownSaves {
            took: Duration::ZERO,
            ..saves
        },
        GoingDownSaves {
            saved: 5,
            ..GoingDownSaves::default()
        },
    );
    assert!(saves.took < AMPLE, "{saves:?}");
    for sandbox in all {
        assert_saved(&lab, sandbox).await;
        assert!(!live(&lab, sandbox), "{sandbox} has no VM left to end");
    }
    assert_eq!(
        snapshots(&lab) - before,
        4,
        "the paused VM saved in place was not saved again"
    );
    lab.assert_clean();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn after_the_reboot_the_saved_sandboxes_wake_from_their_memory_images() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let (running, paused, held) = (id(11), id(12), id(13));
    lab.create(running, NEVER).await;
    lab.create(paused, PAUSE_SOON).await;
    lab.create(held, NEVER).await;
    for sandbox in [running, paused, held] {
        lab.run(
            sandbox,
            &[&format!("set {sandbox}"), &format!("write disk-{sandbox}")],
        )
        .await;
    }
    lab.handle
        .hold(held, None, "turn", None, Priority::Interactive)
        .await
        .unwrap();
    lab.wait_level(paused, LevelName::Paused).await;
    let before = lab.status().await;
    let saves = lab.handle.save_before_going_down(AMPLE).await;
    assert_eq!((saves.saved, saves.left, saves.failed), (3, 0, 0));
    let (root, world) = lab.stop().await;

    // The machine goes down: whatever VM was left ends with it.
    let left: Vec<String> = world.live.lock().unwrap().iter().cloned().collect();
    assert!(left.is_empty(), "every VM was saved and ended: {left:?}");
    let (boots, restores) = (
        world.boots.load(Ordering::Relaxed),
        world.restores.load(Ordering::Relaxed),
    );
    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    for sandbox in [running, paused] {
        assert_saved(&lab, sandbox).await;
    }
    // The registration's rulings keep each on this host: what ownership
    // says does not depend on how deep a sandbox sleeps.
    let rulings = [running, paused, held]
        .into_iter()
        .map(|sandbox| Ruling {
            id: sandbox,
            verdict: Verdict::Keep {
                owner_epoch: lab.record(sandbox)["owner_epoch"].as_u64().unwrap(),
            },
            link: None,
        })
        .collect();
    lab.handle.reconcile(rulings).await.unwrap();
    for sandbox in [running, paused] {
        assert_saved(&lab, sandbox).await;
    }

    // Each wakes from its memory image: its programs, and the generation
    // they run under, are as they were. The held one, its hold kept on
    // disk, wakes on its own.
    for sandbox in [running, paused, held] {
        assert_eq!(
            lab.run(sandbox, &["get", "disk"]).await,
            [sandbox.to_string(), format!("disk-{sandbox}")],
            "{sandbox} kept its memory and its disk"
        );
        assert_eq!(
            lab.current(sandbox).await.generation,
            Lab::sandbox(&before, sandbox).generation,
            "{sandbox} goes on with the same execution"
        );
    }
    assert_eq!(
        lab.world.boots.load(Ordering::Relaxed),
        boots,
        "nothing booted afresh"
    );
    assert_eq!(lab.world.restores.load(Ordering::Relaxed) - restores, 3);
    lab.assert_clean();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_budget_that_runs_out_lets_the_stop_go_on_and_leaves_the_rest() {
    let delays = Delays {
        snapshot: Duration::from_millis(400),
        ..Delays::default()
    };
    let policy = HostPolicy {
        limits: HostPolicy::default().limits.with(Step::Save, 1),
        ..HostPolicy::default()
    };
    let lab = Lab::new(delays, policy).await;
    let all = [id(21), id(22), id(23), id(24)];
    for sandbox in all {
        lab.create(sandbox, NEVER).await;
        lab.run(sandbox, &[&format!("set {sandbox}")]).await;
    }
    let budget = Duration::from_millis(1000);
    let began = Instant::now();
    let saves = lab.handle.save_before_going_down(budget).await;
    let took = began.elapsed();

    assert!(
        took >= budget && took < budget + Duration::from_millis(500),
        "returned after {took:?} of a {budget:?} budget: {saves:?}"
    );
    assert!(saves.saved >= 1, "the first save fits: {saves:?}");
    assert!(saves.left >= 1, "not every save fits: {saves:?}");
    assert_eq!(
        (saves.saved + saves.left, saves.failed),
        (4, 0),
        "{saves:?}"
    );
    // The last ones were never asked: their VMs still run, for the
    // machine's going down to end as before.
    assert!(live(&lab, all[3]), "{saves:?}");
    assert_eq!(
        lab.world.max_snapshotting.load(Ordering::Relaxed),
        1,
        "no more saves at once than the host's limit"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_smallest_saves_go_first() {
    let delays = Delays {
        snapshot: Duration::from_millis(500),
        ..Delays::default()
    };
    let policy = HostPolicy {
        limits: HostPolicy::default().limits.with(Step::Save, 1),
        ..HostPolicy::default()
    };
    let lab = Lab::new(delays, policy).await;
    // Every VM holds all its memory, so a save writes all of it.
    *lab.world.resident.lock().unwrap() = Some(1 << 40);
    let (large, small, middle) = (id(31), id(32), id(33));
    create_sized(&lab, large, 512).await;
    create_sized(&lab, small, 128).await;
    create_sized(&lab, middle, 256).await;
    for sandbox in [large, small, middle] {
        lab.run(sandbox, &[&format!("set {sandbox}")]).await;
    }
    let saves = lab
        .handle
        .save_before_going_down(Duration::from_millis(800))
        .await;
    assert_eq!((saves.saved, saves.left), (1, 2), "{saves:?}");
    assert_saved(&lab, small).await;
    assert!(live(&lab, large), "the largest was left for last");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_plain_stop_saves_nothing_and_the_vms_keep_running() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let (running, paused) = (id(41), id(42));
    lab.create(running, NEVER).await;
    lab.create(paused, PAUSE_SOON).await;
    lab.run(running, &["set alive"]).await;
    lab.run(paused, &["set asleep"]).await;
    lab.wait_level(paused, LevelName::Paused).await;
    let before = snapshots(&lab);
    // A restart or an upgrade of the agent alone: its machine is not
    // going down, so the agent is not asked to save (see `main.rs`).
    let (root, world) = lab.stop().await;
    assert!(world.live.lock().unwrap().contains(&vm_name(running)));
    assert!(world.live.lock().unwrap().contains(&vm_name(paused)));
    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    assert_eq!(lab.current(running).await.level, LevelName::Running);
    assert_eq!(lab.current(paused).await.level, LevelName::Paused);
    assert_eq!(lab.world.adopted.load(Ordering::Relaxed), 2);
    assert_eq!(lab.run(running, &["get"]).await, ["alive"]);
    assert_eq!(lab.run(paused, &["get"]).await, ["asleep"]);
    assert_eq!(snapshots(&lab), before, "nothing was saved");
    assert_eq!(lab.world.restores.load(Ordering::Relaxed), 0);
    lab.assert_clean();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wakes_are_refused_once_the_machine_goes_down() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(51);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set kept"]).await;
    let saves = lab.handle.save_before_going_down(AMPLE).await;
    assert_eq!(saves.saved, 1);
    assert!(
        matches!(lab.wake(sandbox).await, Reply::Error { .. }),
        "a wake would undo the save"
    );
    assert!(matches!(
        lab.handle
            .hold(sandbox, None, "turn", None, Priority::Interactive)
            .await,
        Err(HostError::Stopped)
    ));
    // Anything else is still answered.
    assert_saved(&lab, sandbox).await;
    lab.assert_clean();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_budget_saves_nothing() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(61);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set kept"]).await;
    let saves = lab.handle.save_before_going_down(Duration::ZERO).await;
    assert_eq!(saves, GoingDownSaves::default());
    assert_eq!(lab.current(sandbox).await.level, LevelName::Running);
    assert_eq!(lab.run(sandbox, &["get"]).await, ["kept"], "still taken");
}
