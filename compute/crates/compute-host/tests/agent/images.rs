//! Creates naming a sandbox image (ADR 19): the host fetches it from its
//! store once, however many creates wait for it, keeps it, and copies it
//! for each new disk, an agent after a restart included; an image nowhere
//! is refused and frees the id. A create waiting for its image keeps its
//! room. An image the host is asked to keep is fetched ahead of its
//! creates (ADR 41). A host without its base image yet, as a new one
//! that joined before install.sh built it, sends creates of it elsewhere
//! and creates sandboxes of stored images meanwhile.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use compute_core::{Admission, DiskPolicy, DiskSpace, HostPolicy};
use compute_engine::{CancellationToken, EngineError};
use compute_host::protocol::{ErrorCode, Id, ImageId, LevelName, Reply, Request, SandboxConfig};
use compute_host::{
    Archive, Claimed, Directory, DiskGauge, FetchInto, FetchedMemory, HostAgent, HostError,
    ImageSize, NoSeed, Owned, OwnerEpoch, Receipt, SavedFiles, Stamp, Store,
};
use tokio::sync::Semaphore;

use super::{Delays, Fake, Lab, NEVER, id};

/// The disk of sandbox `id` on an agent whose state root is `state`.
fn disk(state: &Path, id: Id) -> PathBuf {
    state
        .join("vm/firecracker")
        .join(id.to_string())
        .join("root/disk.ext4")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn creates_fetch_their_image_once_keep_it_and_copy_it() {
    let root = Lab::root();
    let store = Directory::new(root.join("store"));
    let file = root.join("image.ext4");
    std::fs::write(&file, b"an image").unwrap();
    let image = store.put_rootfs(&file).await.unwrap();
    let config = Lab::config(&root, HostPolicy::default());
    let state = config.root.clone();
    let world = Arc::default();
    let engine = Fake {
        world: Arc::clone(&world),
        delays: Delays::default(),
    };
    let (handle, agent) = HostAgent::start(config, engine, store).await.unwrap();
    let sandbox = SandboxConfig::new(1, 128, NEVER).with_image(image);

    // Three creates at once share one fetch.
    let creates = (1..=3).map(|n| {
        let (handle, sandbox) = (handle.clone(), sandbox.clone());
        async move { handle.create(id(n), sandbox).await }
    });
    for created in futures::future::join_all(creates).await {
        created.unwrap();
    }
    for n in 1..=3 {
        assert_eq!(std::fs::read(disk(&state, id(n))).unwrap(), b"an image");
    }
    let kept = state.join("rootfs").join(format!("{image}.ext4"));
    assert_eq!(std::fs::read(&kept).unwrap(), b"an image");

    // With the store's copy gone, the host's serves later creates.
    std::fs::remove_file(root.join("store/rootfs").join(format!("{image}.ext4"))).unwrap();
    handle.create(id(4), sandbox.clone()).await.unwrap();
    assert_eq!(std::fs::read(disk(&state, id(4))).unwrap(), b"an image");

    // An image neither has is refused, and the id is free again.
    let nowhere: ImageId = "ab".repeat(32).parse().unwrap();
    let refused = handle
        .create(id(5), SandboxConfig::new(1, 128, NEVER).with_image(nowhere))
        .await;
    assert!(
        matches!(&refused, Err(HostError::Invalid(why)) if why.contains("no image")),
        "{refused:?}"
    );
    handle
        .create(id(5), SandboxConfig::new(1, 128, NEVER))
        .await
        .unwrap();
    assert_eq!(std::fs::read(disk(&state, id(5))).unwrap(), b"base");

    // After a restart, the image the host kept is checked and used, with
    // the store's copy still gone.
    drop(handle);
    tokio::time::timeout(std::time::Duration::from_secs(10), agent)
        .await
        .expect("the agent stops once its handles are gone")
        .unwrap();
    let engine = Fake {
        world,
        delays: Delays::default(),
    };
    let (handle, _agent) = HostAgent::start(
        Lab::config(&root, HostPolicy::default()),
        engine,
        Directory::new(root.join("store")),
    )
    .await
    .unwrap();
    handle.create(id(6), sandbox).await.unwrap();
    assert_eq!(std::fs::read(disk(&state, id(6))).unwrap(), b"an image");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_without_its_base_image_yet_sends_creates_of_it_elsewhere() {
    let root = Lab::root();
    std::fs::remove_file(root.join("base.img")).unwrap();
    let store = Directory::new(root.join("store"));
    let file = root.join("image.ext4");
    std::fs::write(&file, b"an image").unwrap();
    let image = store.put_rootfs(&file).await.unwrap();
    let lab = Lab::start_stored(root.clone(), Arc::default(), store).await;
    let state = root.join("state");
    let base = SandboxConfig::new(1, 128, NEVER);

    // Refused as a full host refuses, which the control service places
    // elsewhere, before anything of it is made.
    let refused = lab
        .client
        .call(&Request::Create {
            id: id(1),
            config: base.clone(),
        })
        .await
        .unwrap();
    assert!(
        matches!(&refused, Reply::Error { code: ErrorCode::HostFull, message } if message.contains("no base image")),
        "{refused:?}"
    );
    assert!(!disk(&state, id(1)).exists());
    // An empty file, as a reset can leave one, is none either.
    std::fs::write(root.join("base.img"), b"").unwrap();
    let refused = lab.handle.create(id(1), base.clone()).await;
    assert!(
        matches!(&refused, Err(HostError::NoBaseImage(_))),
        "{refused:?}"
    );

    // A stored image's sandbox needs no base image, and takes the id the
    // refusals left free.
    lab.handle
        .create(id(1), base.clone().with_image(image))
        .await
        .unwrap();
    assert_eq!(std::fs::read(disk(&state, id(1))).unwrap(), b"an image");

    // Once install.sh has built it, creates of it go ahead, with the agent
    // that started without it.
    std::fs::write(root.join("base.img"), b"base").unwrap();
    lab.handle.create(id(2), base).await.unwrap();
    assert_eq!(std::fs::read(disk(&state, id(2))).unwrap(), b"base");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_image_the_host_is_asked_to_keep_is_here_before_its_first_create() {
    let root = Lab::root();
    let store = Directory::new(root.join("store"));
    let file = root.join("image.ext4");
    std::fs::write(&file, b"a new image").unwrap();
    let image = store.put_rootfs(&file).await.unwrap();
    let config = Lab::config(&root, HostPolicy::default());
    let state = config.root.clone();
    let engine = Fake {
        world: Arc::default(),
        delays: Delays::default(),
    };
    let (handle, _agent) = HostAgent::start(config, engine, store).await.unwrap();

    // The request is answered before the fetch; the image arrives after.
    handle.keep(image, None).await.unwrap();
    let kept = state.join("rootfs").join(format!("{image}.ext4"));
    tokio::time::timeout(Duration::from_secs(10), async {
        while std::fs::read(&kept).ok().as_deref() != Some(b"a new image".as_slice()) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the kept image is fetched");

    // Its first create needs nothing from the store.
    std::fs::remove_file(root.join("store/rootfs").join(format!("{image}.ext4"))).unwrap();
    handle
        .create(id(1), SandboxConfig::new(1, 128, NEVER).with_image(image))
        .await
        .unwrap();
    assert_eq!(std::fs::read(disk(&state, id(1))).unwrap(), b"a new image");

    // Asked again, a host that has the image fetches nothing and says so
    // at once; one asked to keep an image nowhere still answers.
    handle.keep(image, None).await.unwrap();
    let nowhere: ImageId = "cd".repeat(32).parse().unwrap();
    handle.keep(nowhere, Some(image)).await.unwrap();
}

/// A store whose image lengths each wait for a permit, so a create naming
/// an image waits for its fetch until the test adds one.
struct Gated {
    inner: Directory,
    sizes: Arc<Semaphore>,
    /// Each fetch of an image takes one, for a test that gives them.
    fetches: Option<Arc<Semaphore>>,
    /// Each fetch of a disk takes one, for a test that gives them, and
    /// says what it is fetched over.
    disks: Option<(Arc<Semaphore>, Seeds)>,
}

/// What each disk was fetched over.
type Seeds = Arc<Mutex<Vec<Result<PathBuf, NoSeed>>>>;

impl Store for Gated {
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
        let into = into.clone();
        async move {
            if let Some((permits, seeds)) = &self.disks {
                seeds.lock().unwrap().push(into.seed.clone());
                permits.acquire().await.expect("never closed").forget();
            }
            self.inner.fetch(id, &into).await
        }
    }

    fn delete(
        &self,
        id: Id,
        own: OwnerEpoch,
    ) -> impl Future<Output = Result<Owned<()>, EngineError>> + Send {
        self.inner.delete(id, own)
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

    fn image_size(
        &self,
        image: ImageId,
    ) -> impl Future<Output = Result<Option<ImageSize>, EngineError>> + Send {
        let sizes = Arc::clone(&self.sizes);
        async move {
            sizes.acquire().await.expect("never closed").forget();
            self.inner.image_size(image).await
        }
    }

    fn fetch_image(
        &self,
        image: ImageId,
        path: &Path,
        seed: Option<&Path>,
    ) -> impl Future<Output = Result<bool, EngineError>> + Send {
        let fetches = self.fetches.clone();
        async move {
            if let Some(fetches) = fetches {
                fetches.acquire().await.expect("never closed").forget();
            }
            self.inner.fetch_image(image, path, seed).await
        }
    }
}

const MIB: u64 = 1 << 20;

/// A create waiting for its image holds the room of its first wake: one
/// after it that would take that room is refused at once, rather than the
/// waiting one once its image is here. A fetch that fails lets the room
/// go.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_create_waiting_for_its_image_keeps_its_room() {
    let root = Lab::root();
    let store = Directory::new(root.join("store"));
    let file = root.join("image.ext4");
    std::fs::write(&file, b"an image").unwrap();
    let image = store.put_rootfs(&file).await.unwrap();
    let sizes = Arc::new(Semaphore::new(0));
    let gated = Gated {
        inner: store,
        sizes: Arc::clone(&sizes),
        fetches: None,
        disks: None,
    };
    // Room for one sandbox of 256 MiB.
    let lab = Lab::start_stored_configured(root, Arc::default(), gated, |config| {
        config.policy = HostPolicy {
            admission: Some(Admission {
                budget: 384 * MIB,
                buffer: 0,
                busy_grace: Duration::from_millis(100),
            }),
            ..HostPolicy::default()
        };
    })
    .await;
    let sandbox = SandboxConfig::new(1, 256, NEVER);
    let waiting = tokio::spawn({
        let (handle, config) = (lab.handle.clone(), sandbox.clone().with_image(image));
        async move { handle.create(id(1), config).await }
    });
    lab.wait_until("the waiting create's room held", |status| {
        status
            .capacity
            .is_some_and(|capacity| capacity.occupied == 256 * MIB)
    })
    .await;
    let refused = lab.handle.create(id(2), sandbox.clone()).await;
    assert!(
        matches!(refused, Err(HostError::HostFull { .. })),
        "{refused:?}"
    );

    sizes.add_permits(1 << 20);
    waiting.await.unwrap().unwrap();
    assert_eq!(lab.run(id(1), &["disk"]).await, ["an image"]);
    lab.remove(id(1)).await;

    let nowhere: ImageId = "ab".repeat(32).parse().unwrap();
    let missing = lab
        .handle
        .create(id(3), sandbox.clone().with_image(nowhere))
        .await;
    assert!(
        matches!(&missing, Err(HostError::Invalid(why)) if why.contains("no image")),
        "{missing:?}"
    );
    lab.handle.create(id(4), sandbox).await.unwrap();
    lab.assert_clean();
}

/// A create keeps its room however long its image takes: the hold of its
/// first wake is renewed while it waits, well past when an unwoken first
/// wake stops being booked.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_create_keeps_its_room_however_long_its_image_takes() {
    let root = Lab::root();
    let store = Directory::new(root.join("store"));
    let file = root.join("image.ext4");
    std::fs::write(&file, b"an image").unwrap();
    let image = store.put_rootfs(&file).await.unwrap();
    let sizes = Arc::new(Semaphore::new(0));
    let gated = Gated {
        inner: store,
        sizes: Arc::clone(&sizes),
        fetches: None,
        disks: None,
    };
    let within = Duration::from_millis(300);
    // Room for one sandbox of 256 MiB.
    let lab = Lab::start_stored_configured(root, Arc::default(), gated, |config| {
        config.first_wake_within = within;
        config.policy = HostPolicy {
            admission: Some(Admission {
                budget: 384 * MIB,
                buffer: 0,
                busy_grace: Duration::from_millis(100),
            }),
            ..HostPolicy::default()
        };
    })
    .await;
    let sandbox = SandboxConfig::new(1, 256, NEVER);
    let waiting = tokio::spawn({
        let (handle, config) = (lab.handle.clone(), sandbox.clone().with_image(image));
        async move { handle.create(id(1), config).await }
    });
    lab.wait_until("the waiting create's room held", |status| {
        status
            .capacity
            .is_some_and(|capacity| capacity.occupied == 256 * MIB)
    })
    .await;
    tokio::time::sleep(within * 4).await;
    let occupied = lab
        .status()
        .await
        .capacity
        .map(|capacity| capacity.occupied);
    assert_eq!(
        occupied,
        Some(256 * MIB),
        "the hold lapsed while its create waited"
    );
    let refused = lab.handle.create(id(2), sandbox.clone()).await;
    assert!(
        matches!(refused, Err(HostError::HostFull { .. })),
        "{refused:?}"
    );

    sizes.add_permits(1 << 20);
    waiting.await.unwrap().unwrap();
    lab.remove(id(1)).await;
    lab.assert_clean();
}

/// A create waiting for its image keeps the disk it needs once the image is
/// here booked while it comes: one after it that would take that room, of
/// the same image or not, is refused at once, and the waiting one goes on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_create_waiting_for_its_image_keeps_its_disk() {
    const PLENTY: u64 = 1 << 50;
    let root = Lab::root();
    let store = Directory::new(root.join("store"));
    let file = root.join("image.ext4");
    std::fs::write(&file, vec![0xab; 32 << 20]).unwrap();
    let image = store.put_rootfs(&file).await.unwrap();
    let fetches = Arc::new(Semaphore::new(0));
    let gated = Gated {
        inner: store,
        sizes: Arc::new(Semaphore::new(1)),
        fetches: Some(Arc::clone(&fetches)),
        disks: None,
    };
    let gauge = DiskGauge::default();
    gauge.give(DiskSpace {
        bytes: 100 * MIB,
        inodes: PLENTY,
    });
    let lab = Lab::start_stored_configured(root, Arc::default(), gated, |config| {
        config.disk_reading = Some(gauge.clone());
        config.policy = HostPolicy {
            disk: Some(DiskPolicy {
                reserve: 0,
                reserve_inodes: 0,
            }),
            ..HostPolicy::default()
        };
    })
    .await;
    lab.wait_until("the disk reading", |status| {
        status.disk.is_some_and(|disk| disk.free == 100 * MIB)
    })
    .await;
    let sandbox = SandboxConfig::new(1, 256, NEVER).with_image(image);
    let create = |n: u128| {
        let (handle, config) = (lab.handle.clone(), sandbox.clone());
        tokio::spawn(async move { handle.create(id(n), config).await })
    };
    let waiting = create(1);
    // The image, a copy of it, and what its guest may write.
    lab.wait_until("the waiting create's disk booked", |status| {
        status.disk.is_some_and(|disk| disk.booked >= 96 * MIB)
    })
    .await;
    let refused = tokio::time::timeout(Duration::from_secs(5), create(2))
        .await
        .expect("it does not wait for the image")
        .unwrap();
    assert!(
        matches!(refused, Err(HostError::HostFull { id: full, .. }) if full == id(2)),
        "{refused:?}"
    );
    assert!(!waiting.is_finished());

    fetches.add_permits(1);
    // What the fetch wrote stays booked until a reading shows it.
    let fed = tokio::spawn(async move {
        loop {
            gauge.give(DiskSpace {
                bytes: 68 * MIB,
                inodes: PLENTY,
            });
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    });
    waiting.await.unwrap().unwrap();
    fed.abort();
    lab.remove(id(1)).await;
    lab.assert_clean();
}

/// A disk is fetched over its image while the image stays: disk relief
/// counts it as room before and after the fetch and never during it, when
/// it could not go.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_image_a_disk_is_fetched_over_is_no_room_until_the_fetch_ends() {
    let root = Lab::root();
    let store = Directory::new(root.join("store"));
    let file = root.join("image.ext4");
    std::fs::write(&file, vec![7; 1 << 20]).unwrap();
    let image = store.put_rootfs(&file).await.unwrap();
    let kept = root.join("state/rootfs").join(format!("{image}.ext4"));
    let (permits, seeds) = (Arc::new(Semaphore::new(0)), Seeds::default());
    let gated = Gated {
        inner: store,
        sizes: Arc::new(Semaphore::new(1 << 20)),
        fetches: None,
        disks: Some((Arc::clone(&permits), Arc::clone(&seeds))),
    };
    let lab = Lab::start_stored_configured(root, Arc::default(), gated, |config| {
        config.policy.disk = Some(DiskPolicy {
            reserve: 0,
            reserve_inodes: 0,
        });
    })
    .await;
    let sandbox = id(1);
    let config = SandboxConfig::new(1, 128, NEVER).with_image(image);
    lab.handle.create(sandbox, config).await.unwrap();
    lab.run(sandbox, &["set alive"]).await;
    assert_eq!(lab.sleep_to(sandbox, LevelName::Remote).await, Reply::Done);
    lab.wait_until("its disk to be only in the store", |status| {
        let found = Lab::sandbox(status, sandbox);
        found.level == LevelName::Remote && found.step.is_none()
    })
    .await;
    let counted = async |what, counts: bool| {
        lab.wait_until(what, |status| {
            status
                .disk
                .is_some_and(|disk| (disk.reclaimable > 0) == counts)
        })
        .await;
    };
    counted("the image to count as room", true).await;

    let woken = lab.run(sandbox, &["get"]);
    let meanwhile = async {
        counted("the image to count for nothing", false).await;
        assert_eq!(*seeds.lock().unwrap(), [Ok(kept.clone())]);
        assert!(kept.exists());
        permits.add_permits(1);
    };
    let (answer, ()) = tokio::join!(woken, meanwhile);
    assert_eq!(answer, ["alive"]);
    counted("the image to count as room again", true).await;
    lab.assert_clean();
}
