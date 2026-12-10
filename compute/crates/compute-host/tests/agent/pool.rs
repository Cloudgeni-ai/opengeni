//! Warm templates: new sandboxes restore a booted guest instead of booting.

use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use compute_core::{Admission, DiskPolicy, HostPolicy, MemoryPolicy};
use compute_host::protocol::{
    HostStatus, Id, LevelName, Reply, Request, SandboxConfig, TemplateState,
};
use compute_host::{Directory, HostConfig, PoolConfig, Shape};
use tokio::time::{Instant, sleep};

use super::{Delays, Lab, NEVER, World, id, vm_name};

/// The shape [`Lab::create`] gives every sandbox.
const SHAPE: Shape = Shape::new(1, 256);

fn warm(shapes: Vec<Shape>) -> impl FnOnce(&mut HostConfig) {
    move |config| {
        config.restore_notice_port = Some(53);
        config.pool = Some(PoolConfig {
            ready_port: 52,
            shapes,
            depends_on: Vec::new(),
            ready_timeout: Duration::from_secs(5),
            ready: std::collections::BTreeMap::new(),
            unused_after: PoolConfig::UNUSED_AFTER,
        });
    }
}

async fn warm_lab(root: PathBuf, world: Arc<World>, delays: Delays, shapes: Vec<Shape>) -> Lab {
    Lab::start_configured(root, world, delays, HostPolicy::default(), warm(shapes)).await
}

fn template_state(status: &HostStatus) -> Option<TemplateState> {
    status
        .templates
        .iter()
        .find(|template| (template.vcpus, template.memory_mib) == (SHAPE.vcpus, SHAPE.memory_mib))
        .map(|template| template.state)
}

async fn wait_ready(lab: &Lab) {
    lab.wait_until("a ready template", |status| {
        template_state(status) == Some(TemplateState::Ready)
    })
    .await;
}

/// The directories of every ready template.
fn templates(root: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = std::fs::read_dir(root.join("state/templates"))
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            !["vm", "used", "inputs"].contains(&path.file_name().unwrap().to_str().unwrap())
        })
        .collect();
    found.sort();
    found
}

/// The memory file of the only image in `images`.
fn image_memory(images: &Path) -> PathBuf {
    let current = std::fs::read_to_string(images.join("current")).unwrap();
    images.join(current.trim()).join("memory")
}

fn memory_saved(status: &HostStatus, sandbox: Id) -> bool {
    Lab::sandbox(status, sandbox).memory_saved
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn new_sandboxes_restore_the_template_and_learn_who_they_are() {
    let lab = warm_lab(Lab::root(), Arc::default(), Delays::default(), vec![SHAPE]).await;
    wait_ready(&lab).await;
    assert_eq!(lab.world.boots.load(Ordering::Relaxed), 1, "the template");
    assert!(
        lab.world.live.lock().unwrap().is_empty(),
        "the template's VM has ended"
    );
    let template = templates(&lab.root).pop().unwrap();

    let sandboxes = [id(1), id(2), id(3)];
    for sandbox in sandboxes {
        lab.create(sandbox, NEVER).await;
        let status = lab.status().await;
        let view = Lab::sandbox(&status, sandbox);
        assert_eq!(view.level, LevelName::Saved);
        assert!(
            view.memory_saved,
            "a template's sandbox holds a memory image"
        );
        // Its image is the template's own file: one page cache for all.
        let inode = |path: PathBuf| std::fs::metadata(path).unwrap().ino();
        assert_eq!(
            inode(image_memory(&lab.sandbox_dir(sandbox).join("images"))),
            inode(image_memory(&template.join("images")))
        );
    }
    for sandbox in sandboxes {
        assert_eq!(
            lab.run(sandbox, &["sandbox?"]).await,
            [sandbox.to_string()],
            "told its own id before anything reached it"
        );
    }
    assert_eq!(lab.world.boots.load(Ordering::Relaxed), 1, "none booted");
    assert_eq!(lab.world.restores.load(Ordering::Relaxed), 3);

    // Each has a disk of its own.
    assert_eq!(
        lab.run(id(1), &["write mine", "disk"]).await,
        ["ok", "mine"]
    );
    assert_eq!(lab.run(id(2), &["disk"]).await, ["base"]);
    lab.assert_clean();
}

/// A new sandbox that asks for a longer disk still restores the template:
/// its copy of the disk is made that long, and its restored VM is told
/// while paused, before its guest first runs and learns which sandbox it
/// is, so the guest grows its file system into it. Later wakes are not
/// told again: the guest knows its disk's length from then on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_with_a_longer_disk_restores_the_template_and_its_vm_is_told() {
    const LONG: u64 = 64 << 20;
    let lab = warm_lab(Lab::root(), Arc::default(), Delays::default(), vec![SHAPE]).await;
    wait_ready(&lab).await;
    let sandbox = id(1);
    let create = Request::Create {
        id: sandbox,
        config: SandboxConfig::new(SHAPE.vcpus, SHAPE.memory_mib, NEVER).with_disk_mib(64),
    };
    assert_eq!(lab.client.call(&create).await.unwrap(), Reply::Done);
    assert!(memory_saved(&lab.status().await, sandbox), "a template's");
    let disk = lab.sandbox_dir(sandbox).join("root/disk.ext4");
    assert_eq!(std::fs::metadata(&disk).unwrap().len(), LONG);
    assert_eq!(lab.record(sandbox)["allocation"]["disk_bytes"], LONG);
    assert!(lab.world.drives_resized.lock().unwrap().is_empty());

    assert_eq!(lab.run(sandbox, &["sandbox?"]).await, [sandbox.to_string()]);
    assert_eq!(
        *lab.world.drives_resized.lock().unwrap(),
        [(vm_name(sandbox), vec![LONG], true)],
        "told while paused, before its guest ran"
    );
    assert_eq!(lab.world.boots.load(Ordering::Relaxed), 1, "none booted");

    assert_eq!(lab.sleep_to(sandbox, LevelName::Saved).await, Reply::Done);
    lab.wait_level(sandbox, LevelName::Saved).await;
    assert_eq!(lab.run(sandbox, &["sandbox?"]).await, [sandbox.to_string()]);
    assert_eq!(lab.world.drives_resized.lock().unwrap().len(), 1);
    lab.assert_clean();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn without_a_ready_template_a_sandbox_boots_cold_at_once() {
    let lab = warm_lab(Lab::root(), Arc::default(), Delays::default(), Vec::new()).await;
    assert!(
        lab.status().await.templates.is_empty(),
        "built on first use"
    );

    // A template build boots a VM, and every boot waits now: a create that
    // waited for the build would never return.
    lab.world.hold_boots.store(true, Ordering::SeqCst);
    tokio::time::timeout(Duration::from_secs(10), lab.create(id(1), NEVER))
        .await
        .expect("creating never waits for a template build");
    assert_eq!(lab.world.boots.load(Ordering::Relaxed), 0, "none booted");
    assert_ne!(
        template_state(&lab.status().await),
        Some(TemplateState::Ready)
    );
    assert!(!memory_saved(&lab.status().await, id(1)));
    lab.world.hold_boots.store(false, Ordering::SeqCst);
    assert_eq!(lab.run(id(1), &["sandbox?"]).await, [""]);

    wait_ready(&lab).await;
    lab.create(id(2), NEVER).await;
    assert!(memory_saved(&lab.status().await, id(2)));
    assert_eq!(lab.run(id(2), &["sandbox?"]).await, [id(2).to_string()]);
    assert_eq!(
        lab.world.boots.load(Ordering::Relaxed),
        2,
        "one cold, one template"
    );
    lab.assert_clean();
}

/// A restore keeps the drive its template's VM booted with, so a sandbox
/// whose disk is scratch (ADR 48) restores a template of its own, booted
/// with a scratch drive, and never the one other sandboxes of its size
/// restore; those never get a scratch drive.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_scratch_sandbox_restores_only_a_template_booted_with_a_scratch_disk() {
    let lab = warm_lab(Lab::root(), Arc::default(), Delays::default(), vec![SHAPE]).await;
    wait_ready(&lab).await;
    let scratch_boots = || lab.world.scratch_boots.load(Ordering::Relaxed);
    assert_eq!(scratch_boots(), 0, "the kept template takes flushes");
    let create = |sandbox: Id, scratch: bool| Request::Create {
        id: sandbox,
        config: SandboxConfig::new(SHAPE.vcpus, SHAPE.memory_mib, NEVER).with_scratch_disk(scratch),
    };
    let scratch_template = |status: &HostStatus| {
        status
            .templates
            .iter()
            .find(|template| template.scratch_disk)
            .map(|template| template.state)
    };

    // No template of its shape yet: it boots cold, on a scratch disk, and
    // its shape's template is built, also on one.
    assert_eq!(
        lab.client.call(&create(id(1), true)).await.unwrap(),
        Reply::Done
    );
    assert!(!memory_saved(&lab.status().await, id(1)));
    assert_eq!(lab.run(id(1), &["sandbox?"]).await, [""]);
    lab.wait_until("a ready scratch template", |status| {
        scratch_template(status) == Some(TemplateState::Ready)
    })
    .await;
    assert_eq!(scratch_boots(), 2, "the cold one and its template");
    let dirs = templates(&lab.root);
    assert_eq!(dirs.len(), 2, "{dirs:?}");
    assert!(
        dirs.iter().any(|dir| dir
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("1x256+scratch-")),
        "{dirs:?}"
    );

    // Now each restores its own kind's template, and nothing boots.
    let boots = lab.world.boots.load(Ordering::Relaxed);
    assert_eq!(
        lab.client.call(&create(id(2), true)).await.unwrap(),
        Reply::Done
    );
    assert_eq!(
        lab.client.call(&create(id(3), false)).await.unwrap(),
        Reply::Done
    );
    for sandbox in [id(2), id(3)] {
        assert!(memory_saved(&lab.status().await, sandbox), "{sandbox}");
        assert_eq!(lab.run(sandbox, &["sandbox?"]).await, [sandbox.to_string()]);
    }
    assert_eq!(
        lab.world.boots.load(Ordering::Relaxed),
        boots,
        "none booted"
    );
    assert_eq!(scratch_boots(), 2);
    let inode = |path: PathBuf| std::fs::metadata(path).unwrap().ino();
    let template_of = |sandbox: Id| {
        let memory = inode(image_memory(&lab.sandbox_dir(sandbox).join("images")));
        dirs.iter()
            .find(|dir| inode(image_memory(&dir.join("images"))) == memory)
            .map(|dir| dir.file_name().unwrap().to_str().unwrap().to_owned())
            .unwrap()
    };
    assert!(template_of(id(2)).starts_with("1x256+scratch-"));
    assert!(template_of(id(3)).starts_with("1x256-"));
    lab.assert_clean();
}

/// A guest restored from a template thinks it is the template until it
/// acknowledges the notice naming its sandbox. One that does not is never
/// used: its VM is ended, and the sandbox boots from its disk instead. That
/// disk is the template's too, machine identity and all, so the booted
/// guest must acknowledge the same notice before the sandbox runs; until
/// it does, the boot is retried.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_clone_that_never_learns_which_sandbox_it_is_is_never_used() {
    let lab = warm_lab(Lab::root(), Arc::default(), Delays::default(), vec![SHAPE]).await;
    wait_ready(&lab).await;
    lab.create(id(1), NEVER).await;
    assert_eq!(
        lab.record(id(1))["identity"],
        "pending",
        "recorded before restore"
    );

    // The restored guest refuses, then the booted one, until it no longer
    // does. One that takes its id but cannot apply the seed would draw the
    // numbers its siblings draw: it is turned down the same way.
    let refuse = |on: bool| lab.world.refuse_notices.store(on, Ordering::Relaxed);
    let unseed = |on: bool| lab.world.unseeded_notices.store(on, Ordering::Relaxed);
    let turns: [(Id, &dyn Fn(bool)); 2] = [(id(1), &refuse), (id(3), &unseed)];
    for (sandbox, turn_down) in turns {
        if sandbox != id(1) {
            lab.create(sandbox, NEVER).await;
        }
        let (restores, boots) = (
            lab.world.restores.load(Ordering::Relaxed),
            lab.world.boots.load(Ordering::Relaxed),
        );
        let turned_down = lab.world.notices_turned_down.load(Ordering::Relaxed);
        turn_down(true);
        let (woken, ()) = tokio::join!(lab.wake(sandbox), async {
            while lab.world.notices_turned_down.load(Ordering::Relaxed) < turned_down + 2 {
                sleep(Duration::from_millis(5)).await;
            }
            assert_eq!(
                lab.record(sandbox)["identity"],
                "pending",
                "a boot whose guest did not acknowledge settles nothing"
            );
            turn_down(false);
        });
        assert!(matches!(woken, Reply::Woken { .. }), "{woken:?}");
        assert_eq!(lab.world.restores.load(Ordering::Relaxed), restores + 1);
        assert_eq!(
            lab.world.boots.load(Ordering::Relaxed),
            boots + 2,
            "a boot that was turned down, then one that was not"
        );
        assert_eq!(
            lab.run(sandbox, &["sandbox?"]).await,
            [sandbox.to_string()],
            "the booted guest acknowledged its id"
        );
        assert_eq!(
            lab.record(sandbox)["identity"],
            "known",
            "and that settles it"
        );
    }

    // An acknowledged notice is recorded, so nothing after it repeats it.
    lab.create(id(2), NEVER).await;
    assert_eq!(lab.run(id(2), &["sandbox?"]).await, [id(2).to_string()]);
    assert_eq!(lab.record(id(2))["identity"], "known");
    lab.assert_clean();
}

/// An agent that stopped after restoring a template's sandbox but before
/// its guest acknowledged which sandbox it is leaves a VM that may still
/// think it is the template. The next agent ends it rather than take it
/// back, and the sandbox boots from its disk on its next wake.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_ends_a_clone_whose_guest_was_never_told() {
    let lab = warm_lab(Lab::root(), Arc::default(), Delays::default(), vec![SHAPE]).await;
    wait_ready(&lab).await;
    lab.create(id(1), NEVER).await;
    lab.run(id(1), &["set x"]).await;
    let dir = lab.sandbox_dir(id(1));
    let (root, world) = lab.stop().await;
    assert!(world.live.lock().unwrap().contains(&vm_name(id(1))));

    // The agent died after the guest ran but before its answer was
    // recorded.
    let path = dir.join("sandbox.json");
    let mut record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(record["image"], false, "recorded before the guest ran");
    record["identity"] = "pending".into();
    std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();

    let lab = warm_lab(root, world, Delays::default(), vec![SHAPE]).await;
    assert!(
        !lab.world.live.lock().unwrap().contains(&vm_name(id(1))),
        "its VM was ended"
    );
    assert_eq!(
        Lab::sandbox(&lab.status().await, id(1)).level,
        LevelName::Saved
    );
    assert_eq!(lab.run(id(1), &["get"]).await, [""], "booted afresh");
    assert_eq!(lab.world.boots.load(Ordering::Relaxed), 2);
    assert_eq!(lab.record(id(1))["identity"], "known");
    lab.assert_clean();
}

/// A template build whose VM cannot be proven gone keeps its ordinal, so
/// no sandbox gets the user its VMM may still run as, until a later start
/// of the agent ends it, whether or not that agent keeps templates.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_build_whose_vm_may_survive_keeps_its_user_taken() {
    let world = Arc::<World>::default();
    world.stuck_clean_ups.store(true, Ordering::Relaxed);
    let lab = warm_lab(
        Lab::root(),
        Arc::clone(&world),
        Delays::default(),
        vec![SHAPE],
    )
    .await;
    wait_ready(&lab).await;
    let jails = lab.root.join("state/templates/vm/firecracker");
    let leftovers = || std::fs::read_dir(&jails).unwrap().count();
    assert_eq!(leftovers(), 1, "its files stay with it");
    lab.create(id(1), NEVER).await;
    assert_eq!(
        lab.record(id(1))["ordinal"],
        1,
        "the build's ordinal is taken"
    );
    let (root, world) = lab.stop().await;

    // An agent that keeps no templates still ends it, and frees its user.
    world.stuck_clean_ups.store(false, Ordering::Relaxed);
    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    assert_eq!(leftovers(), 0, "the leftover build is gone");
    lab.create(id(2), NEVER).await;
    assert_eq!(lab.record(id(2))["ordinal"], 0);
    let (root, world) = lab.stop().await;

    // One whose ordinal nothing records could clash with any sandbox, and
    // with any template build: neither a create nor a configured shape's
    // build takes an ordinal while it may run.
    std::fs::create_dir_all(jails.join("template-feedface/root")).unwrap();
    world.stuck_clean_ups.store(true, Ordering::Relaxed);
    remove_templates(&root);
    let lab = warm_lab(root, world, Delays::default(), vec![SHAPE]).await;
    refuse_creates_and_builds(&lab).await;
    let (root, world) = lab.stop().await;
    world.stuck_clean_ups.store(false, Ordering::Relaxed);
    let lab = Lab::start(root, world, Delays::default(), HostPolicy::default()).await;
    lab.create(id(3), NEVER).await;
    let (root, world) = lab.stop().await;

    // The same for a sandbox whose record is unreadable and whose user is
    // unknown.
    let record = root
        .join("state/vm/firecracker")
        .join(id(3).to_string())
        .join("sandbox.json");
    std::fs::write(record, b"{").unwrap();
    remove_templates(&root);
    let lab = warm_lab(root, world, Delays::default(), vec![SHAPE]).await;
    refuse_creates_and_builds(&lab).await;
    lab.stop().await;
}

/// Removes every finished template, so the next agent must build.
fn remove_templates(root: &Path) {
    for template in templates(root) {
        std::fs::remove_dir_all(template).unwrap();
    }
}

const MIB: u64 = 1 << 20;

/// Admission with room for eight of [`SHAPE`].
fn admitting() -> HostPolicy {
    HostPolicy {
        admission: Some(Admission {
            budget: 2048 * MIB,
            buffer: 0,
            busy_grace: Duration::from_millis(100),
        }),
        ..HostPolicy::default()
    }
}

fn occupied(status: &HostStatus) -> u64 {
    status.capacity.expect("admission is on").occupied
}

/// A build VM that may still run stays counted at its size, also by a
/// later agent that keeps no templates, until one proves it gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_build_whose_vm_may_survive_stays_counted_until_it_is_gone() {
    let world = Arc::<World>::default();
    world.stuck_clean_ups.store(true, Ordering::Relaxed);
    let lab = Lab::start_configured(
        Lab::root(),
        Arc::clone(&world),
        Delays::default(),
        admitting(),
        warm(vec![SHAPE]),
    )
    .await;
    wait_ready(&lab).await;
    lab.wait_until("the surviving build counted", |status| {
        occupied(status) == 256 * MIB
    })
    .await;
    let (root, world) = lab.stop().await;

    let lab = Lab::start(root, world, Delays::default(), admitting()).await;
    assert_eq!(
        occupied(&lab.status().await),
        256 * MIB,
        "a later agent that cannot end it counts it"
    );
    let (root, world) = lab.stop().await;

    world.stuck_clean_ups.store(false, Ordering::Relaxed);
    let lab = Lab::start(root, world, Delays::default(), admitting()).await;
    assert_eq!(occupied(&lab.status().await), 0, "ended at last");
    lab.assert_clean();
}

/// A build that ends proves gone an earlier VM of its name that could not
/// be, since it cleans that one up first: the memory counted for it is
/// free again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_build_that_ends_frees_what_an_earlier_vm_of_its_name_kept_counted() {
    let world = Arc::<World>::default();
    world.stuck_clean_ups.store(true, Ordering::Relaxed);
    let lab = Lab::start_configured(
        Lab::root(),
        Arc::clone(&world),
        Delays::default(),
        admitting(),
        warm(vec![SHAPE]),
    )
    .await;
    wait_ready(&lab).await;
    lab.wait_until("the surviving build counted", |status| {
        occupied(status) == 256 * MIB
    })
    .await;
    world.stuck_clean_ups.store(false, Ordering::Relaxed);

    // Another base image: a template of another VM, which ends.
    std::fs::write(lab.root.join("base.img"), "base two").unwrap();
    lab.create(id(1), NEVER).await;
    lab.wait_until("the second build", |status| {
        lab.world.boots.load(Ordering::Relaxed) == 2
            && template_state(status) == Some(TemplateState::Ready)
    })
    .await;
    // The create only started the build: its sandbox's first wake is not
    // what this counts.
    lab.remove(id(1)).await;
    assert_eq!(occupied(&lab.status().await), 256 * MIB, "the first VM");

    // The first image again: its build ends the first VM, of its name.
    std::fs::write(lab.root.join("base.img"), "base").unwrap();
    lab.create(id(2), NEVER).await;
    lab.wait_until("the third build", |status| {
        lab.world.boots.load(Ordering::Relaxed) == 3
            && template_state(status) == Some(TemplateState::Ready)
    })
    .await;
    lab.remove(id(2)).await;
    lab.wait_until("the third build, and nothing counted", |status| {
        lab.world.boots.load(Ordering::Relaxed) == 3
            && template_state(status) == Some(TemplateState::Ready)
            && occupied(status) == 0
    })
    .await;
    lab.assert_clean();
}

/// A build's snapshot is booked on disk like a sandbox save: without the
/// room, the build waits and nothing boots.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_build_waits_for_disk_its_snapshot_may_take() {
    let full = HostPolicy {
        disk: Some(DiskPolicy {
            reserve: u64::MAX / 4,
            reserve_inodes: 0,
        }),
        ..HostPolicy::default()
    };
    let lab = Lab::start_configured(
        Lab::root(),
        Arc::<World>::default(),
        Delays::default(),
        full,
        warm(vec![SHAPE]),
    )
    .await;
    lab.wait_until("a template build refused", |status| {
        template_state(status) == Some(TemplateState::Failed)
    })
    .await;
    assert_eq!(lab.world.boots.load(Ordering::Relaxed), 0, "nothing booted");
}

/// A create that finds no template asks for its build, which starts only
/// once the create has booked its first wake, in the room left: on a host
/// with room for the sandbox or the build but not both, the sandbox boots
/// cold and the build waits.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_create_keeps_the_room_its_template_build_would_take() {
    let one = HostPolicy {
        admission: Some(Admission {
            budget: 384 * MIB,
            buffer: 0,
            busy_grace: Duration::from_millis(100),
        }),
        ..HostPolicy::default()
    };
    let lab = Lab::start_configured(
        Lab::root(),
        Arc::<World>::default(),
        Delays::default(),
        one,
        warm(Vec::new()),
    )
    .await;
    lab.create(id(1), NEVER).await;
    assert_eq!(
        template_state(&lab.status().await),
        Some(TemplateState::Failed),
        "no room left for the build"
    );
    assert_eq!(lab.run(id(1), &["sandbox?"]).await, [""], "booted cold");
    assert_eq!(
        lab.world.boots.load(Ordering::Relaxed),
        1,
        "the sandbox's boot alone"
    );
    lab.assert_clean();
}

/// Keeps templates of `shape`, with `ready` ready sandboxes.
fn keeping(shape: Shape, ready: u32) -> impl FnOnce(&mut HostConfig) {
    move |config| {
        warm(vec![shape])(config);
        if let Some(pool) = &mut config.pool {
            pool.ready = std::collections::BTreeMap::from([(shape, ready)]);
        }
    }
}

/// A build VM a restart finds and cannot end may have stopped part way
/// through coming up, so what it may still take stays claimed above the
/// high watermark: no ready sandbox takes that room until it is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_surviving_build_keeps_its_claim_on_memory_across_a_restart() {
    let Some(available) = compute_host::host_memory::available(false) else {
        return;
    };
    // A shape of a quarter of what the host has free; the fake engine
    // takes nothing for it. The high watermark first leaves room for one
    // and a half of it, so the build fits; after the restart, room for half
    // of it: a ready sandbox, which books a small part of its shape, fits
    // only once the surviving build's claim of the whole shape is gone.
    // Memory read at any moment in the test stays within a few hundred MiB
    // of what it was at the start.
    let mib = u32::try_from((available >> 20) / 4)
        .unwrap_or(u32::MAX)
        .min(compute_host::protocol::MAX_MEMORY_MIB);
    if mib < 1024 {
        eprintln!("skipped: the host has too little memory free");
        return;
    }
    let big = Shape::new(1, mib);
    let policy = |room: u64| HostPolicy {
        memory: Some(MemoryPolicy {
            low_watermark: available - room - big.bytes(),
            high_watermark: available - room,
            compressed_percent: 30,
            balloon_grace: Duration::from_secs(2),
            outgrowth: None,
        }),
        ..HostPolicy::default()
    };
    let state = |status: &HostStatus| {
        status
            .templates
            .iter()
            .find(|template| template.memory_mib == mib)
            .map(|template| (template.state, template.ready, template.filling))
    };
    let world = Arc::<World>::default();
    world.stuck_clean_ups.store(true, Ordering::Relaxed);
    let start = |root: PathBuf, world: Arc<World>, ready: u32| {
        let room = if ready == 0 {
            big.bytes() * 3 / 2
        } else {
            big.bytes() / 2
        };
        Lab::start_configured(
            root,
            world,
            Delays::default(),
            policy(room),
            keeping(big, ready),
        )
    };
    let lab = start(Lab::root(), Arc::clone(&world), 0).await;
    lab.wait_until("a template whose build VM survives", |status| {
        state(status).is_some_and(|(state, ..)| state == TemplateState::Ready)
    })
    .await;
    let (root, world) = lab.stop().await;

    let lab = start(root, world, 1).await;
    lab.wait_until("the template checked", |status| {
        state(status).is_some_and(|(state, ..)| state == TemplateState::Ready)
    })
    .await;
    sleep(Duration::from_secs(1)).await;
    assert_eq!(
        state(&lab.status().await),
        Some((TemplateState::Ready, 0, 0)),
        "the surviving build's claim leaves no room for a ready sandbox"
    );
    let (root, world) = lab.stop().await;

    world.stuck_clean_ups.store(false, Ordering::Relaxed);
    let lab = start(root, world, 1).await;
    lab.wait_until("a ready sandbox once the build is gone", |status| {
        state(status) == Some((TemplateState::Ready, 1, 0))
    })
    .await;
}

/// Checks that `lab`, started with an ordinal it cannot know, creates no
/// sandbox and builds no template.
async fn refuse_creates_and_builds(lab: &Lab) {
    let boots = lab.world.boots.load(Ordering::Relaxed);
    lab.wait_until("a template build refused", |status| {
        template_state(status) == Some(TemplateState::Failed)
    })
    .await;
    let config = compute_host::protocol::SandboxConfig::new(1, 256, NEVER);
    let refused = lab
        .client
        .call(&compute_host::protocol::Request::Create { id: id(4), config })
        .await
        .unwrap();
    assert!(matches!(refused, Reply::Error { .. }), "{refused:?}");
    assert_eq!(
        lab.world.boots.load(Ordering::Relaxed),
        boots,
        "nothing booted"
    );
}

/// A template found on disk whose memory changed without changing its
/// length passes the light check each clone makes. A starting agent checks
/// every chunk once before it uses the template, and builds it again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_template_corrupted_on_disk_is_rebuilt() {
    let lab = warm_lab(Lab::root(), Arc::default(), Delays::default(), vec![SHAPE]).await;
    wait_ready(&lab).await;
    let (root, world) = lab.stop().await;
    let memory = image_memory(&templates(&root)[0].join("images"));
    let mut bytes = std::fs::read(&memory).unwrap();
    let first = bytes.first_mut().expect("the template has memory");
    *first ^= 0x5a;
    std::fs::set_permissions(&memory, std::os::unix::fs::PermissionsExt::from_mode(0o644)).unwrap();
    std::fs::write(&memory, &bytes).unwrap();

    let lab = warm_lab(root, world, Delays::default(), vec![SHAPE]).await;
    wait_ready(&lab).await;
    assert_eq!(lab.world.boots.load(Ordering::Relaxed), 2, "built again");
    lab.create(id(1), NEVER).await;
    assert!(memory_saved(&lab.status().await, id(1)), "from the new one");
    assert_eq!(lab.run(id(1), &["sandbox?"]).await, [id(1).to_string()]);
    lab.assert_clean();
}

/// A template a file of which is gone is not kept as ready: the sandbox
/// that found it boots cold, and the template is built again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_template_missing_a_file_is_rebuilt() {
    let lab = warm_lab(Lab::root(), Arc::default(), Delays::default(), vec![SHAPE]).await;
    wait_ready(&lab).await;
    let old = templates(&lab.root);
    std::fs::remove_file(old[0].join("disk.ext4")).unwrap();

    lab.create(id(1), NEVER).await;
    assert!(!memory_saved(&lab.status().await, id(1)), "booted cold");
    lab.wait_until("a rebuilt template", |status| {
        template_state(status) == Some(TemplateState::Ready)
            && status.templates.len() == 1
            && templates(&lab.root)
                .iter()
                .all(|dir| dir.join("disk.ext4").exists())
    })
    .await;
    assert_eq!(lab.world.boots.load(Ordering::Relaxed), 2, "built again");

    lab.create(id(2), NEVER).await;
    assert!(memory_saved(&lab.status().await, id(2)), "from the new one");
    assert_eq!(lab.run(id(2), &["sandbox?"]).await, [id(2).to_string()]);
    lab.assert_clean();
}

/// Template builds count against the host's boot and save limits like any
/// sandbox's steps: with one boot and one save at a time, builds for
/// several shapes never boot at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn template_builds_respect_the_boot_limit() {
    let delays = Delays {
        boot: Duration::from_millis(100),
        ..Delays::default()
    };
    let policy = HostPolicy {
        limits: compute_core::StepLimits::default()
            .with(compute_core::Step::Boot, 1)
            .with(compute_core::Step::Save, 1),
        ..HostPolicy::default()
    };
    let shapes = vec![SHAPE, Shape::new(2, 256), Shape::new(1, 512)];
    let lab =
        Lab::start_configured(Lab::root(), Arc::default(), delays, policy, warm(shapes)).await;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let status = lab.status().await;
        if status.templates.len() == 3
            && status
                .templates
                .iter()
                .all(|template| template.state == TemplateState::Ready)
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "templates never built: {status:?}"
        );
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    // One booting and one being saved; without the limits all three boot
    // at once. A build waiting for its turn to be saved is neither, so up
    // to three may be alive at a time.
    let booting = lab.world.max_booting.load(Ordering::SeqCst);
    let saving = lab.world.max_snapshotting.load(Ordering::SeqCst);
    assert_eq!(
        (booting, saving),
        (1, 1),
        "build VMs booting and saved at once"
    );
    lab.assert_clean();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_changed_base_image_rebuilds_the_template() {
    let lab = warm_lab(Lab::root(), Arc::default(), Delays::default(), vec![SHAPE]).await;
    wait_ready(&lab).await;
    let old = templates(&lab.root);

    std::fs::write(lab.root.join("base.img"), "base two").unwrap();
    lab.create(id(1), NEVER).await;
    assert!(
        !memory_saved(&lab.status().await, id(1)),
        "an outdated template is not used"
    );
    assert_eq!(lab.run(id(1), &["disk"]).await, ["base two"]);

    let rebuilt = lab
        .wait_until("a rebuilt template", |status| {
            template_state(status) == Some(TemplateState::Ready)
        })
        .await;
    assert_eq!(rebuilt.templates.len(), 1);
    let new = templates(&lab.root);
    assert_eq!(new.len(), 1, "the old template is gone: {new:?}");
    assert_ne!(new, old);

    lab.create(id(2), NEVER).await;
    assert!(memory_saved(&lab.status().await, id(2)));
    assert_eq!(lab.run(id(2), &["disk"]).await, ["base two"]);
    lab.assert_clean();
}

/// A stored image's template keeps fitting while creates mark the image
/// used, and creates of it at once all restore it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn creates_of_a_stored_image_restore_its_template() {
    let root = Lab::root();
    let store = Directory::new(root.join("store"));
    let file = root.join("image.ext4");
    std::fs::write(&file, b"an image").unwrap();
    let image = store.put_rootfs(&file).await.unwrap();
    let lab = Lab::start_stored_configured(root, Arc::default(), store, warm(Vec::new())).await;
    let config = SandboxConfig::new(SHAPE.vcpus, SHAPE.memory_mib, NEVER).with_image(image);
    lab.handle.create(id(1), config.clone()).await.unwrap();
    lab.wait_until("a ready template of the image", |status| {
        status
            .templates
            .iter()
            .any(|template| template.image == Some(image) && template.state == TemplateState::Ready)
    })
    .await;

    let creates = (2..=4).map(|n| {
        let (handle, config) = (lab.handle.clone(), config.clone());
        async move { handle.create(id(n), config).await }
    });
    for created in futures::future::join_all(creates).await {
        created.unwrap();
    }
    let status = lab.status().await;
    for n in 2..=4 {
        assert!(
            memory_saved(&status, id(n)),
            "sandbox {n} restores the template"
        );
    }
    for n in 2..=4 {
        assert_eq!(lab.run(id(n), &["disk"]).await, ["an image"]);
    }
    assert_eq!(lab.world.restores.load(Ordering::Relaxed), 3);
    lab.assert_clean();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn templates_outlive_the_agent_and_its_leftovers_do_not() {
    let world = Arc::<World>::default();
    let lab = warm_lab(
        Lab::root(),
        Arc::clone(&world),
        Delays::default(),
        vec![SHAPE],
    )
    .await;
    wait_ready(&lab).await;
    let (root, world) = lab.stop().await;
    let kept = templates(&root);

    // What a build cut short by a crash leaves.
    let state = root.join("state/templates");
    std::fs::create_dir_all(state.join("1x256-0123456789abcdef.building")).unwrap();
    let jail = state.join("vm/firecracker/template-0123456789abcdef/root");
    std::fs::create_dir_all(&jail).unwrap();

    let lab = warm_lab(root, world, Delays::default(), vec![SHAPE]).await;
    // Its memory is checked again before it is trusted, then it is used
    // as it is.
    wait_ready(&lab).await;
    assert_eq!(templates(&lab.root), kept);
    assert!(!jail.exists(), "a dead build's jail is removed");
    assert_eq!(lab.world.boots.load(Ordering::Relaxed), 1, "not rebuilt");

    lab.create(id(1), NEVER).await;
    assert_eq!(lab.run(id(1), &["sandbox?"]).await, [id(1).to_string()]);
    lab.assert_clean();
}
