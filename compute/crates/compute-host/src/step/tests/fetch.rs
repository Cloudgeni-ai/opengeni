//! A fetch keeps the image its disk starts from on the host until it ends.

use std::sync::Mutex;

use super::*;
use crate::protocol::ImageId;
use crate::store::{
    Archive, Claimed, FetchInto, FetchedMemory, NoSeed, Owned, OwnerEpoch, SavedFiles, Stamp,
};

/// A store that, while it fetches a disk, has someone try to remove
/// `image`, and notes whether that went and what the disk starts as.
struct Removing {
    inner: Directory,
    rootfs: Arc<Cache>,
    image: ImageId,
    seen: Seen,
}

/// For each fetch, whether the image went and what the disk starts as.
type Seen = Arc<Mutex<Vec<(bool, Result<PathBuf, NoSeed>)>>>;

impl Store for Removing {
    async fn archive(
        &self,
        id: Id,
        save: Stamp,
        files: &SavedFiles,
        cancel: &CancellationToken,
    ) -> Result<Archive, EngineError> {
        self.inner.archive(id, save, files, cancel).await
    }

    async fn verify(&self, id: Id, receipt: &Receipt) -> Result<bool, EngineError> {
        self.inner.verify(id, receipt).await
    }

    async fn fetch(&self, id: Id, into: &FetchInto) -> Result<FetchedMemory, EngineError> {
        let removed = self.rootfs.remove(self.image).await;
        let seen = (removed, into.seed.clone());
        self.seen.lock().unwrap().push(seen);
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

/// The image a disk is fetched over cannot be removed under the fetch, and
/// can once it ended; the next fetch then says the image is missing.
#[tokio::test]
async fn an_image_stays_while_a_disk_is_fetched_over_it() {
    let sandbox = Sandbox::new().await;
    let store = sandbox.root.path().join("store");
    let built = sandbox.root.path().join("built");
    fs::write(&built, "an image").unwrap();
    let image = Directory::new(&store).put_rootfs(&built).await.unwrap();
    let rootfs = sandbox.root.path().join("rootfs");
    let rootfs = Cache::open(rootfs, Duration::MAX, Ownership::detached());
    let rootfs = Arc::new(rootfs.unwrap());
    let kept = rootfs.get(image, &Directory::new(&store)).await.ok();
    let path = kept.unwrap().path;

    let mut record = sandbox.record(Change::new()).await;
    let ran = sandbox.job(Directory::new(&store), record, false);
    assert_eq!(ran.run(Step::Archive).await.outcome, Outcome::Done);
    let seen = Seen::default();
    for goes in [true, false] {
        record = sandbox.records.get(sandbox.id).unwrap();
        // As if it had been created from the image.
        record.config.image = Some(image);
        let removing = Removing {
            inner: Directory::new(&store),
            rootfs: Arc::clone(&rootfs),
            image,
            seen: Arc::clone(&seen),
        };
        let mut job = sandbox.job(removing, record, false);
        job.rootfs = Arc::clone(&rootfs);
        assert_eq!(job.fetch().await, Outcome::Done);
        assert_eq!(fs::read(&sandbox.paths.disk).unwrap(), b"disk");
        assert_eq!(rootfs.remove(image).await, goes, "held by nothing now");
    }
    assert_eq!(
        *seen.lock().unwrap(),
        [(false, Ok(path)), (false, Err(NoSeed::Missing))]
    );
}
