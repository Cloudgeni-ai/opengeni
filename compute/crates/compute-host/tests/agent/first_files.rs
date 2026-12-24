//! What a new sandbox's first files book. Where files share blocks its
//! disk is a clone, which takes no room: a create that fits its disk's
//! bound is let in, and nothing more is booked. Elsewhere the copy is
//! booked in full besides, as it is where a clone turns out to fail.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use compute_core::{DiskPolicy, DiskSpace, HostPolicy};
use compute_host::protocol::{DiskStatus, HostStatus, Id, ImageId, SandboxConfig, TemplateState};
use compute_host::{Directory, DiskGauge, Handle, HostAgent, HostError, PoolConfig, Shape};
use tokio::time::{Instant, sleep};

use super::checkpoint::shared_extents;
use super::{Delays, Fake, Lab, NEVER, id};

const MIB: u64 = 1 << 20;
/// How long the images are, all of it data.
const IMAGE: u64 = 32 * MIB;
/// The most a disk of that length takes, with what maps its blocks.
const BOUND: u64 = IMAGE + IMAGE / 256;
const PLENTY: u64 = 1 << 50;
const SHAPE: Shape = Shape::new(1, 256);

struct Host {
    handle: Handle,
    gauge: DiskGauge,
    root: PathBuf,
    /// An image as long as the base image that only the store has.
    image: ImageId,
    /// Whether files under the state root share blocks.
    clones: bool,
}

impl Host {
    /// A host with its files under `dir`, keeping a template of [`SHAPE`]
    /// if `warm`, that has read plenty of room.
    async fn start(dir: &Path, warm: bool) -> Self {
        let root = Lab::root_in(dir);
        let length = usize::try_from(IMAGE).unwrap();
        std::fs::write(root.join("base.img"), vec![0xcd; length]).unwrap();
        let file = root.join("image.ext4");
        std::fs::write(&file, vec![0xab; length]).unwrap();
        let store = Directory::new(root.join("store"));
        let image = store.put_rootfs(&file).await.unwrap();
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
        let gauge = DiskGauge::default();
        gauge.give(space(PLENTY));
        config.disk_reading = Some(gauge.clone());
        if warm {
            config.restore_notice_port = Some(53);
            config.pool = Some(PoolConfig {
                ready_port: 52,
                shapes: vec![SHAPE],
                depends_on: Vec::new(),
                ready_timeout: Duration::from_secs(5),
                ready: std::collections::BTreeMap::new(),
                unused_after: PoolConfig::UNUSED_AFTER,
            });
        }
        let engine = Fake {
            world: Arc::default(),
            delays: Delays::default(),
        };
        let (handle, _agent) = HostAgent::start(config, engine, store).await.unwrap();
        // It takes checkpoints exactly where its files share blocks.
        let clones = handle.status().await.unwrap().about.checkpoints;
        let host = Self {
            handle,
            gauge,
            root,
            image,
            clones,
        };
        host.read(PLENTY).await;
        host
    }

    /// Has the agent read `bytes` free, then tells what its disk book
    /// holds.
    async fn read(&self, bytes: u64) -> DiskStatus {
        self.gauge.give(space(bytes));
        let deadline = Instant::now() + Duration::from_secs(5);
        while !self.gauge.taken() {
            assert!(Instant::now() < deadline, "no sample took the reading");
            sleep(Duration::from_millis(5)).await;
        }
        self.disk().await
    }

    async fn disk(&self) -> DiskStatus {
        self.status().await.disk.expect("a disk policy")
    }

    async fn status(&self) -> HostStatus {
        self.handle.status().await.unwrap()
    }

    /// Creates sandbox `id`, never saved unasked, so it books its disk
    /// alone.
    async fn create(&self, id: Id, image: Option<ImageId>) -> Result<(), HostError> {
        let mut config = SandboxConfig::new(SHAPE.vcpus, SHAPE.memory_mib, NEVER);
        if let Some(image) = image {
            config = config.with_image(image);
        }
        self.handle.create(id, config).await
    }
}

fn space(bytes: u64) -> DiskSpace {
    DiskSpace {
        bytes,
        inodes: PLENTY,
    }
}

fn is_full(created: &Result<(), HostError>) -> bool {
    matches!(created, Err(HostError::HostFull { .. }))
}

/// A create with its image here needs its disk's bound where the copy is a
/// clone, and that and the copy where it is not; and it books just that.
async fn a_create_books_its_copy_only_where_one_is_written(dir: &Path) {
    let host = Host::start(dir, false).await;
    let needs = if host.clones { BOUND } else { BOUND + IMAGE };

    host.read(needs - 1).await;
    let refused = host.create(id(1), None).await;
    assert!(is_full(&refused), "{refused:?}");
    host.read(needs).await;
    host.create(id(1), None).await.unwrap();
    assert_eq!(
        host.disk().await.booked,
        needs,
        "until a reading shows the copy"
    );
    // Its whole disk stays booked, all its guest may write over.
    assert_eq!(host.read(PLENTY).await.booked, BOUND);
}

/// So does one whose image must be fetched first, besides the image.
async fn a_fetch_books_the_copy_only_where_one_is_written(dir: &Path) {
    let host = Host::start(dir, false).await;
    let copy = if host.clones { 0 } else { BOUND };
    let needs = BOUND + copy + BOUND;

    host.read(needs - 1).await;
    let refused = host.create(id(1), Some(host.image)).await;
    assert!(is_full(&refused), "{refused:?}");
    let kept = host.root.join("state/rootfs");
    let kept = kept.join(format!("{}.ext4", host.image));
    assert!(!kept.exists(), "nothing was fetched");
    host.read(needs).await;
    host.create(id(1), Some(host.image)).await.unwrap();
    assert!(kept.exists());
}

/// On whatever filesystem the other tests run: ext4 as a rule, where a
/// copy is written and booked.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn first_files_book_what_they_write() {
    let dir = Path::new("/tmp");
    a_create_books_its_copy_only_where_one_is_written(dir).await;
    a_fetch_books_the_copy_only_where_one_is_written(dir).await;
}

/// Where files share blocks, a clone books nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn first_files_that_share_blocks_book_none() {
    let Some(dir) = shared_extents() else {
        return;
    };
    a_create_books_its_copy_only_where_one_is_written(&dir).await;
    a_fetch_books_the_copy_only_where_one_is_written(&dir).await;
}

/// A clone that fails writes nothing, and its create is taken up again
/// with the copy booked: refused while that does not fit, let in when it
/// does. A directory in the place of the template's disk is what cannot be
/// cloned here; that disk is back for the second create, which books the
/// copy all the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_create_whose_clone_fails_books_the_copy_first() {
    let Some(dir) = shared_extents() else {
        return;
    };
    let host = Host::start(&dir, true).await;
    assert!(host.clones);
    let deadline = Instant::now() + Duration::from_secs(10);
    let ready = |status: HostStatus| {
        let mut templates = status.templates.into_iter();
        templates.any(|template| template.state == TemplateState::Ready)
    };
    while !ready(host.status().await) {
        assert!(Instant::now() < deadline, "the template was never ready");
        sleep(Duration::from_millis(10)).await;
    }
    let templates = std::fs::read_dir(host.root.join("state/templates")).unwrap();
    let disks: Vec<PathBuf> = templates
        .map(|entry| entry.unwrap().path().join("disk.ext4"))
        .filter(|disk| disk.is_file())
        .collect();
    assert_eq!(disks.len(), 1, "{disks:?}");
    let aside = host.root.join("disk.ext4");
    std::fs::rename(&disks[0], &aside).unwrap();
    std::fs::create_dir(&disks[0]).unwrap();

    host.read(BOUND).await;
    let refused = host.create(id(1), None).await;
    assert!(is_full(&refused), "the copy does not fit: {refused:?}");
    let made = host.root.join("state/vm/firecracker");
    let left = std::fs::read_dir(&made).map_or(0, Iterator::count);
    assert_eq!(left, 0, "nothing of it is left");
    assert_eq!(host.read(BOUND + IMAGE).await.booked, 0);

    std::fs::remove_dir(&disks[0]).unwrap();
    std::fs::rename(&aside, &disks[0]).unwrap();
    host.create(id(1), None).await.unwrap();
    assert_eq!(host.disk().await.booked, BOUND + IMAGE);
    assert_eq!(host.read(PLENTY).await.booked, BOUND);
}
