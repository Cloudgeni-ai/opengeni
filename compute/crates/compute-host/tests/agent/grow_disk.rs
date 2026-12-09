//! Making a sandbox's disk longer where it is ([`Request::GrowDisk`], ADR
//! 49): its file is lengthened and recorded, its running VM is told, so
//! its guest grows its file system as it runs, and nothing in it ends.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use compute_core::{DiskPolicy, DiskSpace, HostPolicy};
use compute_host::protocol::{ErrorCode, Id, LevelName, MAX_DISK_MIB, Reply, Request};
use compute_host::{Directory, DiskGauge};
use tokio::time::{Instant, sleep};

use super::{Delays, Lab, NEVER, World, id};

async fn grow(lab: &Lab, sandbox: Id, disk_mib: u32) -> Reply {
    lab.client
        .call(&Request::GrowDisk {
            id: sandbox,
            disk_mib,
        })
        .await
        .unwrap()
}

fn code(reply: &Reply) -> Option<ErrorCode> {
    match reply {
        Reply::Error { code, .. } => Some(*code),
        _ => None,
    }
}

fn disk_len(lab: &Lab, sandbox: Id) -> u64 {
    std::fs::metadata(lab.sandbox_dir(sandbox).join("root/disk.ext4"))
        .unwrap()
        .len()
}

/// The lengths each VM told of a grown drive saw, in order.
fn told(lab: &Lab) -> Vec<Vec<u64>> {
    lab.world
        .drives_resized
        .lock()
        .unwrap()
        .iter()
        .map(|(_, lengths, _)| lengths.clone())
        .collect()
}

/// A running sandbox's disk grows where it runs: its file is longer, its
/// record vouches for the length and the size asked for, its VM is told
/// once the file is long, and its programs go on in the same execution.
/// Asking for less than it has changes nothing but telling its VM again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_running_sandboxs_disk_grows_where_it_runs() {
    const LONG: u64 = 64 << 20;
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(1);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set alive"]).await;
    let before = lab.current(sandbox).await;
    assert!(disk_len(&lab, sandbox) < LONG);

    assert_eq!(grow(&lab, sandbox, 64).await, Reply::Done);
    assert_eq!(disk_len(&lab, sandbox), LONG);
    let record = lab.record(sandbox);
    assert_eq!(record["allocation"]["disk_bytes"], LONG);
    assert_eq!(record["config"]["disk_mib"], 64);
    assert_eq!(told(&lab), [vec![LONG]], "its VM was told the new length");
    let after = lab.current(sandbox).await;
    assert_eq!(after.level, LevelName::Running);
    assert_eq!(after.generation, before.generation, "nothing restarted");
    assert_eq!(lab.run(sandbox, &["get"]).await, ["alive"]);

    assert_eq!(grow(&lab, sandbox, 16).await, Reply::Done);
    assert_eq!(disk_len(&lab, sandbox), LONG, "a disk never shrinks");
    assert_eq!(lab.record(sandbox)["config"]["disk_mib"], 64);
    assert_eq!(told(&lab).len(), 2);

    let missing = grow(&lab, id(9), 64).await;
    assert_eq!(code(&missing), Some(ErrorCode::NotFound), "{missing:?}");
    let huge = grow(&lab, sandbox, MAX_DISK_MIB + 1).await;
    assert_eq!(code(&huge), Some(ErrorCode::Invalid), "{huge:?}");
    lab.assert_clean();
}

/// A sleeping sandbox's disk grows at once with no VM to tell: it learns
/// the length as it wakes from its memory image, and keeps its programs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sleeping_sandbox_learns_its_longer_disk_as_it_wakes() {
    const LONG: u64 = 128 << 20;
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(2);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set alive"]).await;
    assert_eq!(lab.sleep_to(sandbox, LevelName::Saved).await, Reply::Done);
    lab.wait_level(sandbox, LevelName::Saved).await;

    assert_eq!(grow(&lab, sandbox, 128).await, Reply::Done);
    assert_eq!(disk_len(&lab, sandbox), LONG);
    assert_eq!(lab.record(sandbox)["allocation"]["disk_bytes"], LONG);
    assert!(told(&lab).is_empty(), "no VM to tell");
    assert_eq!(lab.current(sandbox).await.level, LevelName::Saved);

    assert_eq!(lab.run(sandbox, &["get"]).await, ["alive"]);
    assert_eq!(told(&lab), [vec![LONG]], "told as it woke");
    lab.assert_clean();
}

/// While a step holds the sandbox's disk, a growth is refused as busy, so
/// the caller asks again, never waiting on a save; afterwards it grows.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_growth_while_a_step_holds_the_disk_is_refused_as_busy() {
    let delays = Delays {
        snapshot: Duration::from_millis(800),
        ..Delays::default()
    };
    let lab = Lab::new(delays, HostPolicy::default()).await;
    let sandbox = id(3);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set warm"]).await;
    assert_eq!(lab.sleep_to(sandbox, LevelName::Saved).await, Reply::Done);
    lab.wait_until("the save to start", |status| {
        Lab::sandbox(status, sandbox).step.as_deref() == Some("save")
    })
    .await;
    let refused = grow(&lab, sandbox, 64).await;
    assert_eq!(code(&refused), Some(ErrorCode::Busy), "{refused:?}");
    assert!(disk_len(&lab, sandbox) < 64 << 20, "nothing changed");

    lab.wait_level(sandbox, LevelName::Saved).await;
    assert_eq!(grow(&lab, sandbox, 64).await, Reply::Done);
    assert_eq!(disk_len(&lab, sandbox), 64 << 20);
    lab.assert_clean();
}

/// The host's disk book takes the longer disk before anything changes: a
/// running sandbox's growth the host's disk cannot take is refused for
/// disk, leaving its file and record as they were, while one that fits is
/// booked at once, before the next reading of the disk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_growth_the_hosts_disk_cannot_take_is_refused_and_one_that_fits_is_booked() {
    let (lab, gauge) = gauged(Lab::root(), Arc::default()).await;
    let sandbox = id(4);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set alive"]).await;
    let length = disk_len(&lab, sandbox);
    let booked = read(&lab, &gauge).await;

    let refused = grow(&lab, sandbox, MAX_DISK_MIB).await;
    assert!(
        matches!(&refused, Reply::Error { code: ErrorCode::HostFull, message } if message.contains("disk")),
        "{refused:?}"
    );
    assert_eq!(disk_len(&lab, sandbox), length);
    assert_eq!(lab.record(sandbox)["config"].get("disk_mib"), None);

    assert_eq!(grow(&lab, sandbox, 1024).await, Reply::Done);
    let now = lab.status().await.disk.unwrap().booked;
    assert!(
        now >= booked + (1 << 30) - length - (1 << 20),
        "the longer disk is booked: {booked} then {now}"
    );
    assert_eq!(lab.run(sandbox, &["get"]).await, ["alive"]);
    lab.assert_clean();
}

/// A sandbox whose disk is only in the store takes the longer length at
/// once in its record, with no local file to lengthen, and its next fetch
/// makes its disk that long.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_only_in_the_store_takes_its_longer_disk_at_its_fetch() {
    const LONG: u64 = 96 << 20;
    let root = Lab::root();
    let store = Directory::new(root.join("store"));
    let lab = Lab::start_stored(root, Arc::default(), store).await;
    let sandbox = id(5);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set alive"]).await;
    assert_eq!(lab.sleep_to(sandbox, LevelName::Remote).await, Reply::Done);
    lab.wait_until("its disk to be only in the store", |status| {
        let found = Lab::sandbox(status, sandbox);
        found.level == LevelName::Remote && found.step.is_none()
    })
    .await;
    assert_eq!(lab.record(sandbox)["disk"], "remote");

    assert_eq!(grow(&lab, sandbox, 96).await, Reply::Done);
    let record = lab.record(sandbox);
    assert_eq!(record["allocation"]["disk_bytes"], LONG);
    assert_eq!(record["config"]["disk_mib"], 96);
    assert!(told(&lab).is_empty(), "no VM to tell");
    assert_eq!(lab.current(sandbox).await.level, LevelName::Remote);

    assert_eq!(lab.run(sandbox, &["get"]).await, ["alive"]);
    assert_eq!(disk_len(&lab, sandbox), LONG, "its fetch lengthened it");
    lab.assert_clean();
}

/// A lengthening that fails leaves the disk book as its record says,
/// giving back what the growth booked at the next reading, as any booking
/// that shrinks does, and the file and record as they were; the next
/// growth goes on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_failed_lengthening_gives_back_what_it_booked() {
    let (lab, gauge) = gauged(Lab::root(), Arc::default()).await;
    let sandbox = id(6);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set alive"]).await;
    let length = disk_len(&lab, sandbox);
    let booked = read(&lab, &gauge).await;
    let grown = booked + (1 << 30) - length - (1 << 20);

    // The jail holds a link in the disk's place, which is never followed.
    let disk = lab.sandbox_dir(sandbox).join("root/disk.ext4");
    let real = disk.with_extension("real");
    std::fs::rename(&disk, &real).unwrap();
    std::os::unix::fs::symlink(&real, &disk).unwrap();
    let failed = grow(&lab, sandbox, 1024).await;
    assert!(
        matches!(&failed, Reply::Error { message, .. } if message.contains("lengthen")),
        "{failed:?}"
    );
    let after = read(&lab, &gauge).await;
    assert!(
        after < grown,
        "the longer disk is no longer booked: {after}"
    );
    assert_eq!(std::fs::metadata(&real).unwrap().len(), length);
    assert_eq!(lab.record(sandbox)["config"].get("disk_mib"), None);
    assert!(told(&lab).is_empty(), "its VM was not told");

    std::fs::remove_file(&disk).unwrap();
    std::fs::rename(&real, &disk).unwrap();
    assert_eq!(grow(&lab, sandbox, 1024).await, Reply::Done);
    assert_eq!(disk_len(&lab, sandbox), 1 << 30);
    assert!(lab.status().await.disk.unwrap().booked >= grown);
    assert_eq!(lab.run(sandbox, &["get"]).await, ["alive"]);
    lab.assert_clean();
}

/// A remove while a growth runs, with a save waiting behind it, destroys
/// the sandbox only once its disk is long and its VM was told: nothing
/// ends its VM or files under the lengthening.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_remove_waits_for_a_growth_under_way() {
    let lab = Lab::new(Delays::default(), HostPolicy::default()).await;
    let sandbox = id(7);
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set alive"]).await;
    lab.world.resizes_held.store(true, Ordering::SeqCst);

    let growing = grow(&lab, sandbox, 64);
    let rest = async {
        let deadline = Instant::now() + Duration::from_secs(5);
        while lab.world.resizes_waiting.load(Ordering::SeqCst) == 0 {
            assert!(Instant::now() < deadline, "its VM was never told");
            sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(lab.sleep_to(sandbox, LevelName::Saved).await, Reply::Done);
        let release = async {
            sleep(Duration::from_millis(200)).await;
            lab.assert_clean();
            assert_eq!(disk_len(&lab, sandbox), 64 << 20);
            lab.world.resizes_held.store(false, Ordering::SeqCst);
        };
        tokio::join!(lab.remove(sandbox), release);
    };
    let (grown, ()) = tokio::join!(growing, rest);
    assert_eq!(grown, Reply::Done);
    lab.assert_clean();
}

/// A lab at `root` with a disk policy, whose agent reads its disk from the
/// gauge returned, and has read 64 GiB free.
async fn gauged(root: PathBuf, world: Arc<World>) -> (Lab, DiskGauge) {
    let gauge = DiskGauge::default();
    let reading = gauge.clone();
    let lab = Lab::start_configured(
        root,
        world,
        Delays::default(),
        HostPolicy::default(),
        move |config| {
            config.policy.disk = Some(DiskPolicy {
                reserve: 0,
                reserve_inodes: 0,
            });
            config.disk_reading = Some(reading);
        },
    )
    .await;
    read(&lab, &gauge).await;
    (lab, gauge)
}

/// Has the agent of `lab` read 64 GiB free, then tells what its disk book
/// holds.
async fn read(lab: &Lab, gauge: &DiskGauge) -> u64 {
    gauge.give(DiskSpace {
        bytes: 64 << 30,
        inodes: 1 << 30,
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    while !gauge.taken() {
        assert!(Instant::now() < deadline, "no sample took the reading");
        sleep(Duration::from_millis(5)).await;
    }
    lab.status().await.disk.unwrap().booked
}
