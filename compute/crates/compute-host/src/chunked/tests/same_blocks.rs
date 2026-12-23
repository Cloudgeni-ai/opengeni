//! Archiving a disk that shares its blocks with the image it started as:
//! what is read, and that the copy is right whatever became of either file.
//! Without a place whose files share extents, only that nothing is assumed.

use std::ops::ControlFlow;
use std::os::unix::fs::FileExt;

use super::over_image::{BLOCK, disks, moved};
use super::packs::noise;
use super::*;
use crate::extent_map::{Cached, Extent, walk};
use crate::image::punch_hole;
use crate::observe::notes::{self, Notes};
use crate::store::JailedFile;

/// An image of `chunks` chunks of data and one that is a hole, stored, and
/// the file and store.
async fn image_of(dir: &Path, chunks: u64) -> (PathBuf, ImageId, Chunked) {
    let path = dir.join("image");
    fs::write(&path, noise(1, chunks * CHUNK_BYTES)).unwrap();
    let file = File::options().write(true).open(&path).unwrap();
    file.set_len((chunks + 1) * CHUNK_BYTES).unwrap();
    file.sync_all().unwrap();
    let store = Chunked::new(ChunkStore::new(
        Arc::new(InMemory::new()),
        ObjectPath::from("t"),
    ));
    let image = store.put_rootfs(&path, None).await.unwrap();
    (path, image, store)
}

/// A disk that starts as the image at `path`, and it open for writing.
fn disk_of(dir: &Path, path: &Path, image: ImageId, name: &str) -> (SavedFiles, File) {
    let mut saved = files(dir, false);
    let disk = dir.join(name);
    crate::layout::copy_sparse(path, &disk).unwrap();
    saved.disk = JailedFile::new(&disk);
    saved.image = Some(image);
    let file = File::options().read(true).write(true).open(disk);
    (saved, file.unwrap())
}

/// Archives `saved` as a step does, going by its image at `path`, and
/// returns what that noted.
async fn copied(store: &Chunked, sandbox: Id, saved: &mut SavedFiles, path: &Path) -> Notes {
    let cancel = CancellationToken::new();
    saved.disk_chunks = store.unchanged_chunks(&saved.disk, path, (), &cancel).await;
    let ((), notes) = Box::pin(notes::scope(async {
        archived(store, sandbox, saved).await;
    }))
    .await;
    notes
}

/// The stored disk of `sandbox`, fetched with nothing local to go by.
async fn stored_disk(store: &Chunked, sandbox: Id) -> Vec<u8> {
    let to = tempfile::tempdir().unwrap();
    let mut into = into(to.path(), false);
    into.seed = Err(NoSeed::Missing);
    store.fetch(sandbox, &into).await.unwrap();
    fs::read(&into.disk).unwrap()
}

/// A disk with little changed over its image: an archive reads the chunks
/// that hold what changed and nothing else, the first time and every time.
#[tokio::test]
async fn a_disk_is_read_only_where_it_left_its_images_blocks() {
    const CHUNKS: u64 = 64;
    let (dir, shares) = disks();
    let (path, image, store) = image_of(dir.path(), CHUNKS).await;
    let (mut saved, file) = disk_of(dir.path(), &path, image, "disk");
    // One block of chunk 3, all of chunks 10 and 11, a hole in 20, and new
    // data where the image has none.
    file.write_all_at(&noise(2, BLOCK as u64), 3 * CHUNK_BYTES + 8192)
        .unwrap();
    file.write_all_at(&noise(3, 2 * CHUNK_BYTES), 10 * CHUNK_BYTES)
        .unwrap();
    let hole = 20 * CHUNK_BYTES;
    punch_hole(&file, hole..hole + BLOCK as u64).unwrap();
    file.write_all_at(&noise(4, BLOCK as u64), CHUNKS * CHUNK_BYTES)
        .unwrap();

    let sandbox = id("00000000000000000000000000000c01");
    let expected = if shares { 5 } else { CHUNKS + 1 };
    for _ in 0..2 {
        let notes = copied(&store, sandbox, &mut saved, &path).await;
        assert_eq!(moved(&notes, "read"), expected * CHUNK_BYTES);
        assert_eq!(moved(&notes, "reread"), 0);
        assert_eq!(saved.disk_chunks.is_some(), shares);
    }
    let now = fs::read(saved.disk.path()).unwrap();
    assert!(
        stored_disk(&store, sandbox).await == now,
        "the copy holds the disk"
    );
}

/// A disk that holds the image's bytes in blocks of its own, as one brought
/// back whole does, saves no reading: nothing says they are the same.
#[tokio::test]
async fn a_disk_with_no_block_of_its_image_is_read_whole() {
    const CHUNKS: u64 = 8;
    let (dir, _) = disks();
    let (path, image, store) = image_of(dir.path(), CHUNKS).await;
    let mut saved = files(dir.path(), false);
    fs::write(saved.disk.path(), fs::read(&path).unwrap()).unwrap();
    saved.image = Some(image);
    let sandbox = id("00000000000000000000000000000c02");
    let notes = copied(&store, sandbox, &mut saved, &path).await;
    assert!(saved.disk_chunks.is_none());
    assert_eq!(moved(&notes, "read"), (CHUNKS + 1) * CHUNK_BYTES);
}

/// Whatever a guest did to its disk, and however little of it reached the
/// blocks yet, the copy holds the disk as it reads.
#[tokio::test]
async fn a_copy_that_skips_the_images_blocks_holds_the_disk_as_it_reads() {
    const CHUNKS: u64 = 24;
    let (dir, shares) = disks();
    let (path, image, store) = image_of(dir.path(), CHUNKS).await;
    let sandbox = id("00000000000000000000000000000c03");
    let (mut saved, file) = disk_of(dir.path(), &path, image, "disk");
    let blocks = (CHUNKS + 1) * CHUNK_BYTES / BLOCK as u64;
    let draw = noise(9, 8 * 4096);
    let (draw, _) = draw.as_chunks::<8>();
    let mut draw = draw.iter().map(|bytes| u64::from_le_bytes(*bytes));
    let mut draw = |below: u64| draw.next().unwrap() % below;
    let mut skipped = false;
    for round in 0..12 {
        for _ in 0..6 {
            let from = draw(blocks) * BLOCK as u64;
            let length = (1 + draw(12)) * BLOCK as u64;
            let end = (from + length).min(blocks * BLOCK as u64);
            match draw(4) {
                0 => punch_hole(&file, from..end).unwrap(),
                // The image's own bytes again, in the disk's own blocks.
                1 => {
                    let mut same = vec![0; usize::try_from(end - from).unwrap()];
                    File::open(&path)
                        .unwrap()
                        .read_exact_at(&mut same, from)
                        .unwrap();
                    file.write_all_at(&same, from).unwrap();
                }
                // Not at a block's edges.
                _ => file
                    .write_all_at(&noise(draw(1 << 30), end - from - 100), from + 50)
                    .unwrap(),
            }
        }
        // Mostly not written out when the archive begins.
        if round % 4 == 3 {
            file.sync_all().unwrap();
        }
        copied(&store, sandbox, &mut saved, &path).await;
        let known = saved.disk_chunks.iter().flat_map(|chunks| chunks.iter());
        skipped |= known.flatten().count() > 0;
        let now = fs::read(saved.disk.path()).unwrap();
        assert!(stored_disk(&store, sandbox).await == now, "round {round}");
    }
    assert_eq!(skipped, shares, "some chunks lay in the image's blocks");
}

/// An image removed, replaced by another file or written anew where it was
/// lends its hashes only to blocks it still holds; the copy is right each
/// time.
#[tokio::test]
async fn an_image_that_changed_lends_only_what_it_still_holds() {
    const CHUNKS: u64 = 8;
    let (dir, shares) = disks();
    let (path, image, store) = image_of(dir.path(), CHUNKS).await;
    let sandbox = id("00000000000000000000000000000c04");
    let (mut saved, _) = disk_of(dir.path(), &path, image, "disk");
    let disk = fs::read(saved.disk.path()).unwrap();
    // Its hashes are known from here on.
    copied(&store, sandbox, &mut saved, &path).await;
    assert_eq!(saved.disk_chunks.is_some(), shares);

    // One chunk of it written anew in place.
    let file = File::options().write(true).open(&path).unwrap();
    file.write_all_at(&noise(5, CHUNK_BYTES), 2 * CHUNK_BYTES)
        .unwrap();
    let notes = copied(&store, sandbox, &mut saved, &path).await;
    if shares {
        assert_eq!(moved(&notes, "read"), CHUNK_BYTES, "the one it lost");
        assert_eq!(saved.disk_chunks.as_ref().unwrap()[2], None);
    }
    assert!(
        stored_disk(&store, sandbox).await == disk,
        "the copy holds the disk"
    );

    // Another file, of the same length, takes its name.
    let other = dir.path().join("other");
    fs::write(&other, noise(6, disk.len() as u64)).unwrap();
    fs::rename(&other, &path).unwrap();
    copied(&store, sandbox, &mut saved, &path).await;
    assert!(saved.disk_chunks.is_none());
    assert!(
        stored_disk(&store, sandbox).await == disk,
        "the copy holds the disk"
    );

    fs::remove_file(&path).unwrap();
    copied(&store, sandbox, &mut saved, &path).await;
    assert!(saved.disk_chunks.is_none());
    assert!(
        stored_disk(&store, sandbox).await == disk,
        "the copy holds the disk"
    );
}

/// A disk made longer than its image, as one given more room is, goes by
/// the image for the chunks they share.
#[tokio::test]
async fn a_disk_longer_than_its_image_goes_by_it_too() {
    const CHUNKS: u64 = 8;
    let (dir, shares) = disks();
    let (path, image, store) = image_of(dir.path(), CHUNKS).await;
    let sandbox = id("00000000000000000000000000000c05");
    let (mut saved, file) = disk_of(dir.path(), &path, image, "disk");
    file.set_len(100 * CHUNK_BYTES + 512).unwrap();
    file.write_all_at(b"more", 100 * CHUNK_BYTES).unwrap();
    let notes = copied(&store, sandbox, &mut saved, &path).await;
    if shares {
        assert_eq!(moved(&notes, "read"), 512);
    }
    let now = fs::read(saved.disk.path()).unwrap();
    assert!(
        stored_disk(&store, sandbox).await == now,
        "the copy holds the disk"
    );
}

/// A checkpoint maps a clone of a disk its guest may have just written:
/// cloning puts all of that on the disk first, so nothing of the clone is
/// left in memory for the map to miss, or to wait for.
#[test]
fn a_clone_has_nothing_left_to_write_out() {
    let (dir, shares) = disks();
    if !shares {
        return;
    }
    let (disk, clone) = (dir.path().join("disk"), dir.path().join("clone"));
    fs::write(&disk, noise(8, 64 * CHUNK_BYTES)).unwrap();
    let map = |path: &Path, cached| {
        let mut all = Vec::new();
        walk(&File::open(path).unwrap(), cached, |some| {
            all.extend_from_slice(some);
            ControlFlow::Continue(())
        })
        .unwrap();
        all
    };
    let places = |extents: &[Extent]| -> Vec<_> {
        let place = |extent: &Extent| (extent.logical, extent.physical, extent.length);
        extents.iter().map(place).collect()
    };
    let before = map(&disk, Cached::AsIs);
    crate::layout::clone_jailed(&disk, &clone).unwrap();
    let after = map(&clone, Cached::AsIs);
    assert!(after.iter().all(Extent::shared_as_is));
    assert_eq!(places(&after), places(&map(&clone, Cached::WrittenOut)));
    assert_ne!(places(&before), places(&after), "it was written out before");
}

/// A wake waits for the step it cancels, and what a guest left unwritten
/// may take seconds to write out: a cancelled comparison returns at once,
/// though the thread that does it is still at work, and the image is held
/// until that ends.
#[test]
fn a_cancelled_comparison_is_not_waited_for() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .max_blocking_threads(1)
        .enable_all()
        .build()
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let store = Chunked::new(ChunkStore::new(
        Arc::new(InMemory::new()),
        ObjectPath::from("t"),
    ));
    let disk = dir.path().join("disk");
    fs::write(&disk, noise(1, CHUNK_BYTES)).unwrap();
    // Has the only thread for as long as the drive would take.
    let (done, wait) = std::sync::mpsc::channel::<()>();
    let busy = runtime.spawn_blocking(move || wait.recv());
    let (hold, mut let_go) = tokio::sync::oneshot::channel::<()>();
    runtime.block_on(async {
        let cancel = CancellationToken::new();
        let stop = cancel.clone();
        let disk = JailedFile::new(&disk);
        let image = dir.path().join("image");
        let compared = async {
            tokio::join!(
                store.unchanged_chunks(&disk, &image, hold, &cancel),
                async move { stop.cancel() }
            )
        };
        let (found, ()) = tokio::time::timeout(std::time::Duration::from_secs(20), compared)
            .await
            .expect("it waits for the drive");
        assert!(found.is_none());
        assert!(
            matches!(
                let_go.try_recv(),
                Err(tokio::sync::oneshot::error::TryRecvError::Empty)
            ),
            "the image is held while it may be read"
        );
        drop(done);
        busy.await.unwrap().unwrap_err();
        let_go.await.unwrap_err();
    });
}

/// A comparison cancelled while its image is hashed returns, and the image
/// is let go once its hashes are taken; they then serve the next archive.
#[tokio::test]
async fn a_cancelled_comparison_leaves_its_hashes_for_the_next() {
    let (dir, shares) = disks();
    if !shares {
        return;
    }
    let (path, image, store) = image_of(dir.path(), 8).await;
    let (saved, _) = disk_of(dir.path(), &path, image, "disk");
    let slot = {
        let mut slots = store.seeds.by_path.lock().unwrap();
        Arc::clone(slots.entry(path.clone()).or_default())
    };
    // The hashing waits for this.
    let busy = slot.lock().await;
    let (hold, mut let_go) = tokio::sync::oneshot::channel::<()>();
    let cancel = CancellationToken::new();
    let stop = cancel.clone();
    let compared = tokio::join!(
        store.unchanged_chunks(&saved.disk, &path, hold, &cancel),
        async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            stop.cancel();
        }
    );
    assert!(compared.0.is_none());
    assert!(
        matches!(
            let_go.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ),
        "the image is held while it is read"
    );
    drop(busy);
    let_go.await.unwrap_err();
    assert!(slot.lock().await.is_some());
}
