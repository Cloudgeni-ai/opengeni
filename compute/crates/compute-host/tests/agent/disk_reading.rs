//! Work that may fit on disk once the next reading shows what bookings
//! that ended wrote: it waits for that reading, which lets it in or
//! refuses it, and a host registering again refuses it unstarted, since
//! with no lease held no reading comes. The tests give the agent its disk
//! readings one at a time, so each is decided exactly when they say.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use compute_core::{DiskPolicy, DiskSpace, HostPolicy, Level, Priority};
use compute_engine::Writes;
use compute_host::fleet::{LeaseGate, boot_now};
use compute_host::protocol::{DiskStatus, Id, ImageId, LevelName, SandboxConfig, SleepConfig};
use compute_host::{Directory, DiskGauge, Going, Handle, HostAgent, HostError, OwnerEpoch};
use tokio::task::JoinHandle;
use tokio::time::{Instant, sleep};

use super::{Delays, Fake, Lab, NEVER, id};

/// More bytes than anything here books, so only inodes are ever short.
const PLENTY: u64 = 1 << 50;

/// How long work that waits for a reading is watched not to finish:
/// several samples, none of which takes a reading.
const WAITS: Duration = Duration::from_millis(300);

/// Saves after an hour idle, so the host may save it, but none of these
/// tests sees it sleep.
const SAVES_LATER: SleepConfig = SleepConfig {
    pause_after_ms: Some(3_600_000),
    save_after_ms: Some(3_600_000),
    keep_memory: true,
    ..NEVER
};

struct Host {
    handle: Handle,
    gauge: DiskGauge,
    /// An image only the store has.
    image: ImageId,
    _root: PathBuf,
}

impl Host {
    async fn start(lease: Option<LeaseGate>) -> Self {
        let root = Lab::root();
        let store = Directory::new(root.join("store"));
        let file = root.join("image.ext4");
        std::fs::write(&file, b"an image").unwrap();
        let image = store.put_rootfs(&file).await.unwrap();
        let policy = HostPolicy {
            disk: Some(DiskPolicy {
                reserve: 0,
                reserve_inodes: 0,
            }),
            ..HostPolicy::default()
        };
        let gauge = DiskGauge::default();
        let mut config = Lab::config(&root, policy);
        config.disk_reading = Some(gauge.clone());
        config.lease = lease;
        let engine = Fake {
            world: Arc::default(),
            delays: Delays::default(),
        };
        let (handle, _agent) = HostAgent::start(config, engine, store).await.unwrap();
        Self {
            handle,
            gauge,
            image,
            _root: root,
        }
    }

    /// Has the agent read `inodes` free, and plenty of bytes, then tells
    /// what its disk book holds.
    async fn read(&self, inodes: u64) -> DiskStatus {
        self.gauge.give(DiskSpace {
            bytes: PLENTY,
            inodes,
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while !self.gauge.taken() {
            assert!(Instant::now() < deadline, "no sample took the reading");
            sleep(Duration::from_millis(5)).await;
        }
        self.disk().await
    }

    async fn disk(&self) -> DiskStatus {
        let status = self.handle.status().await.unwrap();
        status.disk.expect("a disk policy")
    }

    async fn level(&self, id: Id) -> LevelName {
        let status = self.handle.status().await.unwrap();
        let sandbox = status.sandboxes.into_iter().find(|s| s.id == id);
        sandbox.expect("a sandbox here").level
    }

    /// Wakes `id` and waits until it runs.
    async fn run(&self, id: Id) {
        self.handle
            .touch(id, None, Priority::Interactive)
            .await
            .unwrap();
        self.reaches(id, LevelName::Running).await;
    }

    async fn reaches(&self, id: Id, level: LevelName) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while self.level(id).await != level {
            assert!(Instant::now() < deadline, "it never reached {level:?}");
            sleep(Duration::from_millis(5)).await;
        }
    }

    fn create(&self, id: Id, image: Option<ImageId>) -> JoinHandle<Result<(), HostError>> {
        self.create_as(id, image, SAVES_LATER)
    }

    fn create_as(
        &self,
        id: Id,
        image: Option<ImageId>,
        sleep: SleepConfig,
    ) -> JoinHandle<Result<(), HostError>> {
        let handle = self.handle.clone();
        let mut config = SandboxConfig::new(1, 128, sleep);
        if let Some(image) = image {
            config = config.with_image(image);
        }
        tokio::spawn(async move { handle.create(id, config).await })
    }

    /// Creates sandbox `id` with room to spare and measures, in inodes,
    /// what a new sandbox's first files book until a reading shows them,
    /// and what its next save books from its create on, for its first
    /// wake.
    async fn measure(&self, id: Id) -> (u64, u64) {
        self.read(PLENTY).await;
        self.create(id, None).await.unwrap().unwrap();
        let with_first = self.disk().await.inodes_booked;
        let save = self.read(PLENTY).await.inodes_booked;
        let first = with_first - save;
        assert!(first > 2, "first files {first}, save {save}");
        (first, save)
    }
}

/// A sandbox the host never saves on its own, such as a CI runner, books
/// no save from its create on, only its disk's growth, which takes no
/// inodes; one it may save books its save.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_the_host_never_saves_books_no_save() {
    let host = Host::start(None).await;
    host.read(PLENTY).await;
    host.create_as(id(1), None, NEVER).await.unwrap().unwrap();
    assert_eq!(host.read(PLENTY).await.inodes_booked, 0);
    host.create(id(2), None).await.unwrap().unwrap();
    assert!(host.read(PLENTY).await.inodes_booked > 0, "its save");
}

/// A save asked of such a sandbox, as a hand-off asks for one, is refused
/// at once while the disk cannot book it, and its VM goes on running: it
/// is never paused for a save that would then wait for room.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_save_the_disk_cannot_book_is_refused_before_anything_pauses() {
    let host = Host::start(None).await;
    let (_, save) = host.measure(id(9)).await;
    host.create_as(id(1), None, NEVER).await.unwrap().unwrap();
    host.run(id(1)).await;
    // Beside sandbox 9's save, room for one save less an inode.
    host.read(2 * save - 1).await;
    let refused = host.handle.sleep(id(1), None, Level::Saved).await;
    assert!(
        matches!(refused, Err(HostError::HostFull { .. })),
        "{refused:?}"
    );
    sleep(WAITS).await;
    assert_eq!(host.level(id(1)).await, LevelName::Running);
    assert_eq!(host.disk().await.inodes_booked, save, "nothing booked");
    // With room, it is taken, and books its save at once.
    host.read(2 * save).await;
    host.handle.sleep(id(1), None, Level::Saved).await.unwrap();
    assert_eq!(host.disk().await.inodes_free, 0);
}

/// Such a save short by no more than what a create's files booked since
/// the last reading waits for the next reading, as the create would, with
/// its VM running meanwhile: one that shows no room refuses it, one that
/// shows room takes it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_save_that_may_fit_waits_for_the_reading_that_decides_it() {
    let host = Host::start(None).await;
    let (first, save) = host.measure(id(9)).await;
    host.create_as(id(1), None, NEVER).await.unwrap().unwrap();
    host.run(id(1)).await;
    let asked = || {
        let handle = host.handle.clone();
        tokio::spawn(async move { handle.sleep(id(1), None, Level::Saved).await })
    };

    // Beside sandbox 9's save, room for one save and half a create's
    // files, until a reading shows what another create's files wrote.
    host.read(2 * save + first / 2).await;
    host.create_as(id(2), None, NEVER).await.unwrap().unwrap();
    let refused = asked();
    sleep(WAITS).await;
    assert!(!refused.is_finished(), "it waits for a reading");
    assert_eq!(host.level(id(1)).await, LevelName::Running);

    // This reading shows one inode too few: it is refused, and its VM
    // goes on running.
    host.read(2 * save - 1).await;
    let refused = refused.await.unwrap();
    assert!(
        matches!(refused, Err(HostError::HostFull { .. })),
        "{refused:?}"
    );
    assert_eq!(host.level(id(1)).await, LevelName::Running);

    // Again, and this reading shows room: it is taken, and books its save.
    host.read(2 * save + first / 2).await;
    host.create_as(id(3), None, NEVER).await.unwrap().unwrap();
    let taken = asked();
    sleep(WAITS).await;
    assert!(!taken.is_finished(), "it waits for a reading");
    host.read(2 * save).await;
    taken.await.unwrap().unwrap();
    assert_eq!(host.disk().await.inodes_free, 0);
}

/// Storing a sandbox that is to leave a draining host is the host's own
/// idea, and waits for the reading that decides whether its save fits. One
/// woken before that reading runs on: it is not put to sleep for it, though
/// nothing holds it awake. One still asleep then is stored.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_woken_before_the_reading_that_admits_its_save_runs_on() {
    let host = Host::start(None).await;
    let (first, save) = host.measure(id(9)).await;
    host.create_as(id(1), None, NEVER).await.unwrap().unwrap();
    host.run(id(1)).await;
    let going = Going {
        awake: false,
        keep_memory: true,
        leaving: true,
        once_stored: true,
    };
    let refused = host
        .handle
        .hand_off_as(id(1), OwnerEpoch::FIRST, going)
        .await;
    assert!(matches!(refused, Err(HostError::Awake(_))), "{refused:?}");

    for (n, woken) in [(2, true), (3, false)] {
        // Beside sandbox 9's save, room for one save and half a create's
        // files, until a reading shows what another create's files wrote.
        host.read(2 * save + first / 2).await;
        host.create_as(id(n), None, NEVER).await.unwrap().unwrap();
        host.handle.sleep(id(1), None, Level::Paused).await.unwrap();
        host.reaches(id(1), LevelName::Paused).await;
        sleep(WAITS).await;
        assert_eq!(
            host.level(id(1)).await,
            LevelName::Paused,
            "its save waits for a reading"
        );
        if woken {
            host.run(id(1)).await;
        }
        host.read(2 * save).await;
        if woken {
            sleep(WAITS).await;
            assert_eq!(host.level(id(1)).await, LevelName::Running);
        } else {
            host.reaches(id(1), LevelName::Archived).await;
        }
    }
}

/// A create short of inodes by no more than what an earlier create's
/// files booked waits for the next reading: one that shows room lets it
/// in, one that shows none refuses it and frees its id.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_create_that_may_fit_waits_for_the_reading_that_decides_it() {
    let host = Host::start(None).await;
    let (first, save) = host.measure(id(1)).await;

    // One sandbox more leaves room for half another's first files, until
    // a reading shows what its own wrote.
    host.read(2 * save + first + first / 2).await;
    host.create(id(2), None).await.unwrap().unwrap();
    assert_eq!(host.disk().await.inodes_free, first / 2);
    let waiting = host.create(id(3), None);
    sleep(WAITS).await;
    assert!(!waiting.is_finished(), "it waits for a reading");

    // The reading shows room: it goes on, and leaves the next one waiting
    // in turn.
    host.read(3 * save + first + first / 2).await;
    waiting.await.unwrap().unwrap();
    let refused = host.create(id(4), None);
    sleep(WAITS).await;
    assert!(!refused.is_finished(), "it waits for a reading");

    // This one shows none: it is refused, and its id is free again.
    host.read(3 * save + first / 2).await;
    let refused = refused.await.unwrap();
    assert!(
        matches!(refused, Err(HostError::HostFull { .. })),
        "{refused:?}"
    );
    host.read(PLENTY).await;
    host.create(id(4), None).await.unwrap().unwrap();
}

/// With no lease held no reading comes, so a host registering again
/// refuses the creates and image fetches waiting for one, unstarted,
/// rather than wait for them to settle: the service asks again under the
/// new registration, and they go on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_registering_host_refuses_work_waiting_for_a_disk_reading() {
    let gate = LeaseGate::new(boot_now() + Duration::from_secs(60));
    let host = Host::start(Some(gate.clone())).await;
    let (first, save) = host.measure(id(1)).await;

    // Four sandboxes more leave room neither for another's first files and
    // first wake nor for the image's fetch with those of its create, until
    // a reading shows what their first files wrote.
    host.read(5 * save + 4 * first + 1).await;
    for n in [2, 5, 6, 7] {
        host.create(id(n), None).await.unwrap().unwrap();
    }
    let create = host.create(id(3), None);
    let fetch = host.create(id(4), Some(host.image));
    sleep(WAITS).await;
    assert!(!create.is_finished() && !fetch.is_finished());

    gate.set(boot_now());
    let listed = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match host.handle.inventory().await.unwrap() {
                Ok(listed) => break listed,
                Err(_) => sleep(Duration::from_millis(5)).await,
            }
        }
    })
    .await
    .expect("the list does not wait for work only a reading could decide");
    let mut held: Vec<Id> = listed.sandboxes.iter().map(|held| held.id).collect();
    held.sort_unstable();
    assert_eq!(held, [1, 2, 5, 6, 7].map(id));
    for refused in [create.await.unwrap(), fetch.await.unwrap()] {
        assert!(
            matches!(refused, Err(HostError::NotAdmitted)),
            "{refused:?}"
        );
    }

    // Renewed, the same creates go on.
    gate.set(boot_now() + Duration::from_secs(60));
    host.read(PLENTY).await;
    host.create(id(3), None).await.unwrap().unwrap();
    host.create(id(4), Some(host.image)).await.unwrap().unwrap();
}

/// What the guest of the tests below writes to its disk.
const WRITTEN: u64 = 64 << 20;

/// A lab whose agent takes the disk readings `gauge` gives it, with one
/// awake sandbox whose disk holds [`WRITTEN`] bytes: its disk's path, and
/// what more wakes may book once a reading shows them written.
async fn awake_with_written_disk(gauge: &DiskGauge) -> (Lab, PathBuf, u64) {
    let reading = gauge.clone();
    let lab = Lab::start_configured(
        Lab::root(),
        Arc::default(),
        Delays::default(),
        HostPolicy::default(),
        move |config| {
            // A base image as long as what the guest writes, so its
            // sandbox's disk is, and books, that length.
            std::fs::File::create(&config.base_image)
                .unwrap()
                .set_len(WRITTEN)
                .unwrap();
            config.policy.disk = Some(DiskPolicy {
                reserve: 0,
                reserve_inodes: 0,
            });
            config.disk_reading = Some(reading);
            // Far enough apart that only the sample taking a reading
            // finds what each test does as it is read.
            config.sample_every = Duration::from_millis(500);
            // Its guest is asked to write its disks out before it pauses.
            config.restore_notice_port = Some(53);
        },
    )
    .await;
    let sandbox = id(1);
    read_free(gauge, &lab, None).await;
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set awake"]).await;
    let disk = lab.sandbox_dir(sandbox).join("root/disk.ext4");
    write_again(&disk);
    let written = read_free(gauge, &lab, None).await;
    (lab, disk, written)
}

/// [`WRITTEN`] bytes no file system compresses or skips as zeros.
fn ones() -> Vec<u8> {
    vec![1_u8; usize::try_from(WRITTEN).unwrap()]
}

/// Frees all [`WRITTEN`] bytes of `disk`, as a guest's trim does.
fn trim(disk: &Path) {
    let file = std::fs::OpenOptions::new().write(true).open(disk).unwrap();
    rustix::fs::fallocate(
        &file,
        rustix::fs::FallocateFlags::PUNCH_HOLE | rustix::fs::FallocateFlags::KEEP_SIZE,
        0,
        WRITTEN,
    )
    .unwrap();
}

/// Writes all [`WRITTEN`] bytes of `disk` again in one call, as a guest's
/// VMM does.
fn write_again(disk: &Path) {
    use std::os::unix::fs::FileExt;

    let file = std::fs::OpenOptions::new().write(true).open(disk).unwrap();
    file.write_all_at(&ones(), 0).unwrap();
    file.sync_all().unwrap();
}

/// Asserts that a reading after `written`, which left `raced` for more
/// wakes, booked the disk's [`WRITTEN`] bytes for its guest again.
fn assert_booked_again(written: u64, raced: u64) {
    assert!(
        written - raced >= WRITTEN - (1 << 20),
        "space the guest may take was left for others: {written} then {raced}"
    );
}

/// Asserts that `read`, a reading taken once the disk holds its
/// [`WRITTEN`] bytes again, leaves as much for more wakes as `written`
/// did, the blocks that map the disk aside. Those are the disk's too, and
/// a filesystem lays them out anew with each write: a fragmented ext4
/// splits the same bytes into more or fewer extents, mapped by more or
/// fewer blocks. The disk's bound allows [`WRITTEN`]/256 for them.
fn assert_taken_again(written: u64, read: u64) {
    assert!(
        read.abs_diff(written) <= WRITTEN / 256,
        "the disk's space was not booked as before: {written} then {read}"
    );
}

/// Space a guest frees while the agent reads the disk, as its trim before
/// a pause may, stays booked for that guest: its disk is read after the
/// reading, which shows the space free, so the space is not left for
/// other sandboxes while the guest may take it back at once. A later
/// reading, showing it taken again, ends that.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn space_a_guest_frees_while_the_disk_is_read_stays_booked_for_it() {
    let gauge = DiskGauge::default();
    let (lab, disk, written) = awake_with_written_disk(&gauge).await;

    // The guest frees all it wrote as the disk is read, and writes it
    // all again at once.
    let freed = disk.clone();
    let raced = read_free(&gauge, &lab, Some(Box::new(move || trim(&freed)))).await;
    write_again(&disk);
    assert_booked_again(written, raced);

    // Readings of the disk alone keep it booked, until a disk reading
    // shows it taken again. Its map may hold a block less meanwhile, as
    // its filesystem merges the extents of what it writes back, and that
    // block is booked too.
    sleep(Duration::from_millis(1100)).await;
    let status = lab.status().await.disk.unwrap();
    assert!(
        status.free.abs_diff(raced) <= WRITTEN / 256,
        "it stays booked until a reading: {raced} then {}",
        status.free
    );
    assert_taken_again(written, read_free(&gauge, &lab, None).await);
    lab.assert_clean();
}

/// A guest that frees space just before the disk reading and writes it
/// again just after, before the agent reads its disk, leaves the disk
/// holding as much as before while the reading shows the space free. What
/// its VMM wrote meanwhile is counted, so the space stays booked for it
/// all the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn space_a_guest_frees_and_takes_again_as_the_disk_is_read_stays_booked_for_it() {
    let gauge = DiskGauge::default();
    let (lab, disk, written) = awake_with_written_disk(&gauge).await;

    let world = Arc::clone(&lab.world);
    let rewritten = disk.clone();
    let race = move || {
        trim(&rewritten);
        write_again(&rewritten);
        let mut counted = world.written.lock().unwrap();
        *counted = Writes {
            bytes: counted.bytes + WRITTEN,
            calls: counted.calls + 1,
            dirtied: counted.dirtied,
        };
    };
    let raced = read_free(&gauge, &lab, Some(Box::new(race))).await;
    assert_booked_again(written, raced);
    assert_taken_again(written, read_free(&gauge, &lab, None).await);
    lab.assert_clean();
}

/// A guest that frees space just before the disk reading and takes it
/// again with no write call, as discards over part of shared blocks do
/// (the file system copies each such block to a new one), leaves the disk
/// holding as much as before while the reading shows the space free. The
/// pages its VMM dirtied meanwhile are counted, so the space stays booked
/// for it all the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn space_a_guest_takes_again_with_no_write_call_stays_booked_for_it() {
    let gauge = DiskGauge::default();
    let (lab, disk, written) = awake_with_written_disk(&gauge).await;

    let world = Arc::clone(&lab.world);
    let rewritten = disk.clone();
    let race = move || {
        trim(&rewritten);
        write_again(&rewritten);
        world.written.lock().unwrap().dirtied += WRITTEN;
    };
    let raced = read_free(&gauge, &lab, Some(Box::new(race))).await;
    assert_booked_again(written, raced);
    assert_taken_again(written, read_free(&gauge, &lab, None).await);
    lab.assert_clean();
}

/// Space a guest frees as it trims its disk before a pause stays booked
/// for it: the pause holds the VM, so no reading of its disk comes until
/// the pause ends, and the guest may take the space again before it
/// pauses, or once it wakes. A reading of its disk after it woke ends
/// that.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn space_a_guest_trims_as_it_pauses_stays_booked_for_it() {
    let gauge = DiskGauge::default();
    let (lab, disk, written) = awake_with_written_disk(&gauge).await;
    let sandbox = id(1);

    lab.world.syncs_held.store(true, Ordering::SeqCst);
    let asked = lab.world.syncs.load(Ordering::SeqCst);
    let trims = async {
        let deadline = Instant::now() + Duration::from_secs(5);
        while lab.world.syncs.load(Ordering::SeqCst) == asked {
            assert!(
                Instant::now() < deadline,
                "the pause never asked for a sync"
            );
            sleep(Duration::from_millis(5)).await;
        }
        // The guest trims as the disk reading is taken, and writes it all
        // again before it answers.
        let freed = disk.clone();
        let raced = read_free(&gauge, &lab, Some(Box::new(move || trim(&freed)))).await;
        write_again(&disk);
        lab.world.syncs_held.store(false, Ordering::SeqCst);
        raced
    };
    let (_, raced) = tokio::join!(lab.sleep_to(sandbox, LevelName::Paused), trims);
    assert_booked_again(written, raced);

    lab.wait_level(sandbox, LevelName::Paused).await;
    lab.wake(sandbox).await;
    lab.wait_level(sandbox, LevelName::Running).await;
    sleep(Duration::from_millis(1100)).await;
    assert_taken_again(written, read_free(&gauge, &lab, None).await);
    lab.assert_clean();
}

/// A sleeping disk retains allocated blocks after trim. Without a new
/// sample, a local wake must use that file's headroom, not the reset bound.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_local_wake_measures_its_stopped_disk_before_admission() {
    use std::os::unix::fs::FileExt;

    for level in [LevelName::Paused, LevelName::Saved] {
        let gauge = DiskGauge::default();
        let (lab, disk, _) = awake_with_written_disk(&gauge).await;
        lab.sleep_to(id(1), level).await;
        lab.wait_level(id(1), level).await;
        // Leave half the disk allocated, as a trim of only its free
        // blocks would. No VM writes while it is stopped.
        trim(&disk);
        let file = std::fs::OpenOptions::new().write(true).open(&disk).unwrap();
        file.write_all_at(&ones()[..usize::try_from(WRITTEN / 2).unwrap()], 0)
            .unwrap();
        file.sync_all().unwrap();
        // End the old pause/save bookings. Only half a disk plus its map
        // fits; booking the whole disk would refuse the wake.
        gauge.give(DiskSpace {
            bytes: WRITTEN / 2 + (1 << 20),
            inodes: PLENTY,
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while !gauge.taken() {
            assert!(Instant::now() < deadline, "no reading");
            sleep(Duration::from_millis(5)).await;
        }
        lab.status().await;
        // A previously readable file that goes missing must not leave a
        // small cached measurement usable for admission.
        let away = disk.with_extension("away");
        std::fs::rename(&disk, &away).unwrap();
        let refused = lab.wake(id(1)).await;
        assert!(
            matches!(
                refused,
                compute_host::protocol::Reply::Error {
                    code: compute_host::protocol::ErrorCode::HostFull,
                    ..
                }
            ),
            "{refused:?}"
        );
        std::fs::rename(&away, &disk).unwrap();
        let woken = lab.wake(id(1)).await;
        assert!(
            matches!(woken, compute_host::protocol::Reply::Woken { .. }),
            "{woken:?}"
        );
        lab.wait_level(id(1), LevelName::Running).await;
        let booked = lab.status().await.disk.unwrap().booked;
        assert!(
            (WRITTEN / 2..=WRITTEN / 2 + (1 << 20)).contains(&booked),
            "{level:?}: {booked}"
        );
        lab.assert_clean();
    }
}

/// A capture shares every block of a saved disk, so the disk may grow by
/// all of it again while its file stays as it was: a wake after it never
/// books the reading taken before (#6976).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wake_after_a_capture_never_books_the_reading_from_before() {
    let Some(dir) = super::checkpoint::shared_extents() else {
        return;
    };
    let gauge = DiskGauge::default();
    let reading = gauge.clone();
    let root = Lab::root_in(&dir);
    let shelf = root.join("shelf");
    let lab = Lab::start_stored_configured(
        root,
        Arc::default(),
        Directory::new(&shelf),
        move |config| {
            std::fs::File::create(&config.base_image)
                .unwrap()
                .set_len(WRITTEN)
                .unwrap();
            config.policy.disk = Some(DiskPolicy {
                reserve: 0,
                reserve_inodes: 0,
            });
            config.disk_reading = Some(reading);
        },
    )
    .await;
    let sandbox = id(1);
    read_free(&gauge, &lab, None).await;
    lab.create(sandbox, NEVER).await;
    lab.run(sandbox, &["set awake"]).await;
    let disk = lab.sandbox_dir(sandbox).join("root/disk.ext4");
    write_again(&disk);
    lab.sleep_to(sandbox, LevelName::Saved).await;
    lab.wait_level(sandbox, LevelName::Saved).await;
    // The disk holds all its blocks alone: a reading of it at rest finds
    // it may grow by little.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        read_free(&gauge, &lab, None).await;
        let booked = lab.status().await.disk.unwrap().booked;
        if booked < WRITTEN / 4 {
            break;
        }
        assert!(Instant::now() < deadline, "no reading at rest: {booked}");
        sleep(Duration::from_millis(20)).await;
    }
    super::capture::captured(&lab, sandbox, "k1").await;
    // Room for half the disk: the wake fits only if it books the reading
    // from before the capture.
    gauge.give(DiskSpace {
        bytes: WRITTEN / 2,
        inodes: PLENTY,
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    while !gauge.taken() {
        assert!(Instant::now() < deadline, "no reading");
        sleep(Duration::from_millis(5)).await;
    }
    let refused = lab.wake(sandbox).await;
    assert!(
        matches!(
            refused,
            compute_host::protocol::Reply::Error {
                code: compute_host::protocol::ErrorCode::HostFull,
                ..
            }
        ),
        "{refused:?}"
    );
    lab.assert_clean();
}

/// A disk that cannot be read as the disk reading is taken, or whose VM's
/// writes do not return in time, books all it may take for that reading:
/// what its guest freed may be taken again, and nothing tells how much
/// it did.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_disk_not_read_whole_books_all_it_may_take() {
    let gauge = DiskGauge::default();
    let (lab, disk, written) = awake_with_written_disk(&gauge).await;

    // Freed as the disk reading is taken, and gone when the disk is read.
    let (freed, away) = (disk.clone(), disk.with_extension("away"));
    let hide = move || {
        trim(&freed);
        std::fs::rename(&freed, away).unwrap();
    };
    let raced = read_free(&gauge, &lab, Some(Box::new(hide))).await;
    std::fs::rename(disk.with_extension("away"), &disk).unwrap();
    write_again(&disk);
    assert_booked_again(written, raced);
    assert_taken_again(written, read_free(&gauge, &lab, None).await);

    // Read whole, but by a VM whose writes do not return in time: what it
    // wrote after the disk reading cannot be counted.
    lab.world.unsettled.store(true, Ordering::SeqCst);
    let raced = read_free(&gauge, &lab, None).await;
    lab.world.unsettled.store(false, Ordering::SeqCst);
    assert_booked_again(written, raced);
    assert_taken_again(written, read_free(&gauge, &lab, None).await);
    lab.assert_clean();
}

/// A running disk that cannot be read in time, and is not the file its
/// latest reading was of, books all it may take for that reading, and as
/// before once it can be read again. The agent never waits for it (#6976):
/// the test is watched from outside its runtime.
#[test]
fn a_running_disk_read_late_books_all_it_may_take() {
    super::stuck_disk::within(|| async {
        let gauge = DiskGauge::default();
        let (lab, disk, written) = awake_with_written_disk(&gauge).await;
        let stuck = super::stuck_disk::Stuck::at(&disk);
        let late = read_free(&gauge, &lab, None).await;
        drop(stuck);
        assert_booked_again(written, late);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let read = read_free(&gauge, &lab, None).await;
            if read.abs_diff(written) <= WRITTEN / 256 {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "the disk was not booked as before once readable: {written} then {read}"
            );
        }
        lab.assert_clean();
    });
}

/// One running disk that takes longer to read than a sample waits, as one
/// in a hundred thousand pieces does, makes no other book all it may take:
/// the others go by their latest readings meanwhile. What their guests
/// free is booked for them all the same.
#[test]
fn a_running_disk_read_late_makes_no_other_book_all_it_may_take() {
    super::stuck_disk::within(|| async {
        let gauge = DiskGauge::default();
        let (lab, disk, _) = awake_with_written_disk(&gauge).await;
        let slow = id(2);
        lab.create(slow, NEVER).await;
        lab.run(slow, &["set awake"]).await;
        // Its disk holds nothing, so it books all it may take, stuck or not.
        read_free(&gauge, &lab, None).await;
        let written = read_free(&gauge, &lab, None).await;
        let stuck = super::stuck_disk::Stuck::at(&lab.sandbox_dir(slow).join("root/disk.ext4"));
        for _ in 0..4 {
            assert_taken_again(written, read_free(&gauge, &lab, None).await);
        }
        let freed = disk.clone();
        let raced = read_free(&gauge, &lab, Some(Box::new(move || trim(&freed)))).await;
        assert_booked_again(written, raced);
        assert_booked_again(written, read_free(&gauge, &lab, None).await);
        // Read again, it books what it holds no more.
        write_again(&disk);
        drop(stuck);
        let deadline = Instant::now() + Duration::from_secs(5);
        while read_free(&gauge, &lab, None).await.abs_diff(written) > WRITTEN / 256 {
            assert!(
                Instant::now() < deadline,
                "the disk was not booked as before once readable"
            );
        }
        lab.assert_clean();
    });
}

/// Has the agent of `lab` read plenty free on its disk, just after
/// `change` is made if one is given, and tells what more wakes may book.
async fn read_free(gauge: &DiskGauge, lab: &Lab, change: Option<Box<dyn FnOnce() + Send>>) -> u64 {
    let plenty = DiskSpace {
        bytes: PLENTY,
        inodes: PLENTY,
    };
    match change {
        Some(change) => gauge.give_after(change, plenty),
        None => gauge.give(plenty),
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    while !gauge.taken() {
        assert!(Instant::now() < deadline, "no sample took the reading");
        sleep(Duration::from_millis(5)).await;
    }
    lab.status().await.disk.expect("a disk policy").free
}
