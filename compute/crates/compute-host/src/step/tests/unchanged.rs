//! An archive and a checkpoint go by what the store tells of the disk's
//! chunks, and let the image go before they upload.

use std::sync::Mutex;

use super::*;
use crate::protocol::ImageId;
use crate::store::{
    Archive, Claimed, DiskChunks, FetchInto, FetchedMemory, JailedFile, Owned, OwnerEpoch,
    SavedFiles, Stamp,
};

/// A store that knows of the disk's one chunk, and notes what it is asked
/// and what an archive is given.
struct Knowing {
    inner: Directory,
    rootfs: Arc<Cache>,
    image: ImageId,
    seen: Seen,
    asked: When,
}

/// What happens while it is asked.
#[derive(Clone, Copy, PartialEq)]
enum When {
    Tells,
    /// The step is cancelled.
    Cancelled,
    /// The disk becomes something that no file can be removed at.
    Stuck,
}

#[derive(Debug, PartialEq)]
enum Asked {
    /// About this disk and image, which could not be removed then.
    Unchanged { disk: PathBuf, image: PathBuf },
    /// To store what it told of, `disk`, with the image free to go.
    Archived { disk: PathBuf, told: bool },
}

type Seen = Arc<Mutex<Vec<Asked>>>;

const TOLD: [Option<[u8; 32]>; 1] = [Some([7; 32])];

impl Store for Knowing {
    async fn unchanged_chunks(
        &self,
        disk: &JailedFile,
        image: &Path,
        hold: impl Send + 'static,
        cancel: &CancellationToken,
    ) -> Option<DiskChunks> {
        match self.asked {
            When::Tells => {}
            When::Cancelled => {
                cancel.cancel();
                return None;
            }
            When::Stuck => {
                fs::remove_file(disk.path()).unwrap();
                fs::create_dir(disk.path()).unwrap();
                return None;
            }
        }
        assert!(!self.rootfs.remove(self.image).await, "the image is held");
        self.seen.lock().unwrap().push(Asked::Unchanged {
            disk: disk.path().to_owned(),
            image: image.to_owned(),
        });
        drop(hold);
        Some(Arc::new(TOLD.to_vec()))
    }

    async fn archive(
        &self,
        id: Id,
        save: Stamp,
        files: &SavedFiles,
        cancel: &CancellationToken,
    ) -> Result<Archive, EngineError> {
        if self.asked != When::Tells {
            return Ok(Archive::Cancelled);
        }
        self.seen.lock().unwrap().push(Asked::Archived {
            disk: files.disk.path().to_owned(),
            told: files.disk_chunks.as_deref().map(Vec::as_slice) == Some(&TOLD),
        });
        assert!(self.rootfs.remove(self.image).await, "nothing holds it now");
        self.inner.archive(id, save, files, cancel).await
    }

    async fn verify(&self, id: Id, receipt: &Receipt) -> Result<bool, EngineError> {
        self.inner.verify(id, receipt).await
    }

    async fn fetch(&self, id: Id, into: &FetchInto) -> Result<FetchedMemory, EngineError> {
        self.inner.fetch(id, into).await
    }

    async fn delete(&self, id: Id, own: OwnerEpoch) -> Result<Owned<()>, EngineError> {
        self.inner.delete(id, own).await
    }

    async fn claim(&self, id: Id, own: OwnerEpoch) -> Result<Owned<Option<Claimed>>, EngineError> {
        self.inner.claim(id, own).await
    }

    async fn forget_memory(
        &self,
        id: Id,
        change: Stamp,
    ) -> Result<Owned<Option<Receipt>>, EngineError> {
        self.inner.forget_memory(id, change).await
    }
}

fn shares_extents(sandbox: &Sandbox) -> bool {
    let shares = crate::layout::shares_extents(sandbox.root.path()).unwrap();
    if !shares {
        eprintln!("skipped: the temporary directory cannot share extents");
    }
    shares
}

/// Both compare the disk they copy with the image it started as, which is
/// held only meanwhile, and hand the archive what they learn.
#[tokio::test]
async fn a_copy_takes_what_is_known_of_the_disk_from_its_image() {
    for step in [Step::Archive, Step::Checkpoint] {
        let sandbox = Sandbox::new().await;
        if step == Step::Checkpoint && !shares_extents(&sandbox) {
            continue;
        }
        let root = sandbox.root.path();
        let store = root.join("store");
        let built = root.join("built");
        fs::write(&built, "an image").unwrap();
        let image = Directory::new(&store).put_rootfs(&built).await.unwrap();
        let rootfs = Cache::open(root.join("rootfs"), Duration::MAX, Ownership::detached());
        let rootfs = Arc::new(rootfs.unwrap());
        let kept = rootfs.get(image, &Directory::new(&store)).await.ok();
        let path = kept.unwrap().path;

        let mut record = sandbox.record(Change::new()).await;
        record.config.image = Some(image);
        let seen = Seen::default();
        let knowing = Knowing {
            inner: Directory::new(&store),
            rootfs: Arc::clone(&rootfs),
            image,
            seen: Arc::clone(&seen),
            asked: When::Tells,
        };
        let mut job = sandbox.job(knowing, record, step == Step::Checkpoint);
        job.rootfs = rootfs;
        let outcome = match job.live.take() {
            None => job.archive().await,
            Some(live) => job.checkpoint(live).await.0,
        };
        assert_eq!(outcome, Outcome::Done, "{step:?}");
        // The clone is gone, and nothing has it open.
        assert_eq!(job.unshared, step == Step::Checkpoint);
        let disk = if step == Step::Archive {
            sandbox.paths.disk.clone()
        } else {
            checkpoint_disk(&sandbox.paths)
        };
        let compared = Asked::Unchanged {
            disk: disk.clone(),
            image: path,
        };
        let archived = Asked::Archived { disk, told: true };
        assert_eq!(*seen.lock().unwrap(), [compared, archived], "{step:?}");
    }
}

/// A checkpoint cancelled while its clone is compared leaves that going on,
/// with the clone open: only one that empties it says that the disk shares
/// no blocks any more, and none that could not remove it.
#[tokio::test]
async fn a_clone_that_may_still_be_open_counts_as_shared() {
    for (asked, gives_way) in [
        (When::Cancelled, false),
        (When::Cancelled, true),
        (When::Stuck, false),
        (When::Stuck, true),
    ] {
        let sandbox = Sandbox::new().await;
        if !shares_extents(&sandbox) {
            return;
        }
        let record = sandbox.record(Change::new()).await;
        let rootfs = Cache::open(
            sandbox.root.path().join("images"),
            Duration::MAX,
            Ownership::detached(),
        );
        let knowing = Knowing {
            inner: Directory::new(sandbox.root.path().join("store")),
            rootfs: Arc::new(rootfs.unwrap()),
            image: ImageId([0; 32]),
            seen: Seen::default(),
            asked,
        };
        let job = sandbox.job(knowing, record, true);
        job.gives_way.store(gives_way, Ordering::Release);
        let ran = job.run(Step::Checkpoint).await;
        assert_eq!(ran.outcome, Outcome::Cancelled);
        let removed = asked == When::Cancelled;
        assert_eq!(!checkpoint_disk(&sandbox.paths).exists(), removed);
        assert_eq!(ran.report.unshared, gives_way && removed);
    }
}
