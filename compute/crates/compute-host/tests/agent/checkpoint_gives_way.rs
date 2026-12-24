//! A checkpoint books its sandbox's whole disk again while its clone
//! shares it. A create or a wake that needs that room has the checkpoint
//! end, its clone go, and a reading then let the work in. One that gets no
//! room for long is told of, and after three intervals gives way no more.

use std::os::fd::AsRawFd;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use compute_core::{DiskPolicy, DiskSpace, HostPolicy, Resource};
use compute_host::observe::{Event, ObserveConfig, Observer};
use compute_host::protocol::{ErrorCode, Id, LevelName, Reply, SandboxConfig, SleepConfig};
use compute_host::{Directory, DiskGauge};
use tokio::time::{Instant, sleep};

use super::checkpoint::{Slow, Stalled, shared_extents};
use super::{Delays, Lab, NEVER, id};

/// What the sandbox's disk holds, all its own.
const DISK: u64 = 16 << 20;
const PLENTY: u64 = 1 << 50;

fn space(bytes: u64) -> DiskSpace {
    DiskSpace {
        bytes,
        inodes: 1 << 40,
    }
}

/// Gives the agent a reading of `bytes` free and tells what it books then.
async fn read(gauge: &DiskGauge, lab: &Lab, bytes: u64) -> u64 {
    gauge.give(space(bytes));
    let deadline = Instant::now() + Duration::from_secs(10);
    while !gauge.taken() {
        assert!(Instant::now() < deadline, "no sample took the reading");
        sleep(Duration::from_millis(5)).await;
    }
    lab.status().await.disk.expect("a disk policy").booked
}

/// A lab under `dir` whose uploads take half a minute, with sandbox 1 in
/// use and checkpointed `every_ms`, its disk full of its own blocks, and
/// what its agent counts and tells.
async fn in_use(
    dir: &Path,
    gauge: &DiskGauge,
    every_ms: u64,
    compares: Option<Stalled>,
) -> (Lab, Observer, tokio::sync::mpsc::Receiver<Event>) {
    let root = Lab::root_in(dir);
    let mut config = Lab::config(
        &root,
        HostPolicy {
            disk: Some(DiskPolicy {
                reserve: 0,
                reserve_inodes: 0,
            }),
            ..HostPolicy::default()
        },
    );
    std::fs::File::create(&config.base_image)
        .unwrap()
        .set_len(DISK)
        .unwrap();
    config.disk_reading = Some(gauge.clone());
    let (tap, told) = tokio::sync::mpsc::channel(1024);
    config.observer = Observer::start(ObserveConfig {
        journal: false,
        tap: Some(tap),
        ..ObserveConfig::default()
    });
    let observer = config.observer.clone();
    let store = Slow {
        inner: Directory::new(root.join("shelf")),
        delay: Duration::from_secs(30),
        compares,
    };
    gauge.give(space(PLENTY));
    let lab = Lab::launch(root, Arc::default(), Delays::default(), config, store).await;
    read(gauge, &lab, PLENTY).await;
    let checkpointed = SleepConfig {
        checkpoint_every_ms: Some(every_ms),
        ..NEVER
    };
    lab.create(id(1), checkpointed).await;
    lab.run(id(1), &["set kept"]).await;
    let disk = lab.sandbox_dir(id(1)).join("root/disk.ext4");
    let file = std::fs::OpenOptions::new().write(true).open(disk).unwrap();
    let ones = vec![1_u8; usize::try_from(DISK).unwrap()];
    std::os::unix::fs::FileExt::write_all_at(&file, &ones, 0).unwrap();
    file.sync_all().unwrap();
    // A clone from before that shares hardly any blocks, so its end would
    // free none of the room these tests count on.
    let clone = lab.sandbox_dir(id(1)).join("checkpoint.disk");
    assert!(
        !clone.exists(),
        "a checkpoint began before its disk was full"
    );
    (lab, observer, told)
}

fn step(lab_status: &compute_host::protocol::HostStatus, sandbox: Id) -> Option<String> {
    Lab::sandbox(lab_status, sandbox).step.clone()
}

/// A create short only of what a running checkpoint books ends it long
/// before its upload would, and goes on once a reading shows the clone
/// gone. The sandbox copied runs on, and its checkpoint is tried again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_create_has_a_running_checkpoint_give_way() {
    gives_way_to_a_create(HeldBy::Nothing).await;
}

/// The clone's blocks are free by then also where something still has it
/// open, which a removed file's blocks otherwise wait for: the create gets
/// the room that the checkpoint ended for.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_checkpoint_gives_its_disk_way_while_its_clone_is_held_open() {
    gives_way_to_a_create(HeldBy::Other).await;
}

/// So also where what has it open is the comparison of the clone with its
/// image, which a cancelled checkpoint does not wait for.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_checkpoint_gives_its_disk_way_while_its_clone_is_compared() {
    gives_way_to_a_create(HeldBy::Comparison).await;
}

/// What has the clone open as its checkpoint ends.
#[derive(PartialEq)]
enum HeldBy {
    Nothing,
    Other,
    Comparison,
}

/// Where this process has `path` open, if it has.
fn open_as(path: &Path) -> Option<PathBuf> {
    std::fs::read_dir("/proc/self/fd")
        .unwrap()
        .filter_map(|entry| Some(entry.ok()?.path()))
        .find(|fd| std::fs::read_link(fd).is_ok_and(|to| to == path))
}

async fn gives_way_to_a_create(held_by: HeldBy) {
    let Some(dir) = shared_extents() else {
        return;
    };
    let gauge = DiskGauge::default();
    let pipe = tempfile::tempdir_in(&dir).unwrap();
    let (stalled, release) = Stalled::new(pipe.path());
    let compares = (held_by == HeldBy::Comparison).then_some(stalled);
    // Due as long again it would starve, and keep its room from the create.
    let (lab, _, _told) = Box::pin(in_use(&dir, &gauge, 8_000, compares)).await;
    let clone = lab.sandbox_dir(id(1)).join("checkpoint.disk");
    let alone = read(&gauge, &lab, PLENTY).await;
    lab.wait_until("a checkpoint under way", |status| {
        step(status, id(1)).as_deref() == Some("checkpoint") && clone.exists()
    })
    .await;
    let other = (held_by == HeldBy::Other).then(|| std::fs::File::open(&clone).unwrap());
    let mut held: Option<PathBuf> =
        (other.as_ref()).map(|file| format!("/proc/self/fd/{}", file.as_raw_fd()).into());
    if held_by == HeldBy::Comparison {
        // The checkpoint itself has closed the clone by then.
        lab.wait_until("the clone compared", |_| {
            release.asked() && open_as(&clone).is_some()
        })
        .await;
        held = open_as(&clone);
    }
    let inode = std::fs::metadata(&clone).unwrap().ino();
    let copying = read(&gauge, &lab, PLENTY).await;
    assert!(
        copying >= alone + DISK,
        "it books the disk again: {alone} then {copying}"
    );
    // A quarter of a disk free besides: too little for one more.
    let free = copying + DISK / 4;
    assert_eq!(read(&gauge, &lab, free).await, copying);
    let handle = lab.handle.clone();
    let config = SandboxConfig::new(1, 256, NEVER);
    let create = tokio::spawn(async move { handle.create(id(2), config).await });
    let asked = Instant::now();
    while clone.exists() {
        assert!(
            asked.elapsed() < Duration::from_secs(8),
            "the checkpoint never gave way"
        );
        sleep(Duration::from_millis(10)).await;
    }
    assert!(!create.is_finished(), "it waits for a reading");
    if let Some(held) = &held {
        let clone = std::fs::metadata(held).expect("still open");
        assert_eq!((clone.ino(), clone.blocks()), (inode, 0), "emptied first");
    }
    while !create.is_finished() {
        assert!(
            asked.elapsed() < Duration::from_secs(20),
            "still refused room"
        );
        read(&gauge, &lab, free).await;
        assert!(!clone.exists(), "it took the room it gave up");
    }
    create.await.unwrap().unwrap();
    assert_eq!(lab.current(id(1)).await.level, LevelName::Running);
    assert_eq!(lab.run(id(1), &["get"]).await, ["kept"]);
    // With room again, it is copied after all.
    read(&gauge, &lab, PLENTY).await;
    lab.wait_until("the checkpoint again", |status| {
        step(status, id(1)).as_deref() == Some("checkpoint")
    })
    .await;
    drop((other, release));
    lab.assert_clean();
}

/// A checkpoint that ends for its sandbox's sleep only removes its clone:
/// no one waits for that disk, and emptying one in very many pieces would
/// hold the sleep up.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_checkpoint_that_ends_for_sleep_does_not_empty_its_clone() {
    let Some(dir) = shared_extents() else {
        return;
    };
    let gauge = DiskGauge::default();
    let (lab, _, _told) = in_use(&dir, &gauge, 2_000, None).await;
    let clone = lab.sandbox_dir(id(1)).join("checkpoint.disk");
    lab.wait_until("a checkpoint under way", |status| {
        step(status, id(1)).as_deref() == Some("checkpoint") && clone.exists()
    })
    .await;
    let held = std::fs::File::open(&clone).unwrap();
    assert_eq!(lab.sleep_to(id(1), LevelName::Saved).await, Reply::Done);
    lab.wait_until("the clone gone", |_| !clone.exists()).await;
    assert!(held.metadata().unwrap().blocks() > 0);
    lab.assert_clean();
}

/// A sandbox in use whose checkpoint gets no room is told of once it has
/// been due as long again as its interval.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_checkpoint_that_gets_no_room_is_told_of() {
    let Some(dir) = shared_extents() else {
        return;
    };
    let gauge = DiskGauge::default();
    let (lab, _, mut told) = in_use(&dir, &gauge, 2_000, None).await;
    let alone = read(&gauge, &lab, PLENTY).await;
    read(&gauge, &lab, alone + DISK / 2).await;
    let late = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let event = told.recv().await.expect("the agent tells");
            let line: serde_json::Value = serde_json::from_str(&event.to_json_line()).unwrap();
            assert_ne!(line["compute.step"], "checkpoint", "none fits: {line}");
            if line["event"] == "compute.checkpoint.late" {
                return line;
            }
        }
    })
    .await
    .expect("a late checkpoint is told of");
    assert_eq!(late["compute.sandbox.id"], id(1).to_string());
    assert!(
        late["compute.checkpoint.overdue_us"].as_u64() >= Some(2_000_000),
        "{late}"
    );
    assert_eq!(late["compute.checkpoint.gave_way"], 0);
    lab.assert_clean();
}

/// A checkpoint that went three intervals without a new copy runs on when
/// a wake lacks its room, and the wake refused for it is counted as such.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_late_checkpoint_stands_and_the_wake_it_refuses_is_counted() {
    let Some(dir) = shared_extents() else {
        return;
    };
    let gauge = DiskGauge::default();
    let (lab, observer, _told) = in_use(&dir, &gauge, 4_000, None).await;
    lab.create(id(2), NEVER).await;
    // Its create booked its first wake, so it is the second that lacks room.
    lab.run(id(2), &["set kept"]).await;
    assert_eq!(lab.sleep_to(id(2), LevelName::Saved).await, Reply::Done);
    lab.wait_level(id(2), LevelName::Saved).await;
    let clone = lab.sandbox_dir(id(1)).join("checkpoint.disk");
    lab.wait_until("a checkpoint under way", |status| {
        step(status, id(1)).as_deref() == Some("checkpoint") && clone.exists()
    })
    .await;
    // Three intervals, its first copy still not there.
    sleep(Duration::from_secs(10)).await;
    let copying = read(&gauge, &lab, PLENTY).await;
    // Less than the wake books, and more once the checkpoint ended.
    read(&gauge, &lab, copying + DISK / 4).await;
    let wake = tokio::time::timeout(Duration::from_secs(10), lab.wake(id(2)));
    let reply = wake.await.expect("refused at once, not left to wait");
    assert!(
        matches!(&reply, Reply::Error { code: ErrorCode::HostFull, message } if message.contains("late checkpoint")),
        "{reply:?}"
    );
    assert!(clone.exists(), "the checkpoint runs on");
    let metrics = observer.metrics();
    assert_eq!(metrics.wakes_refused(Resource::LateCheckpoint), 1);
    assert_eq!(metrics.wakes_refused(Resource::Disk), 0);
    lab.assert_clean();
}
