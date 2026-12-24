//! Fetching a disk over the image it was created from: what is written,
//! what stays shared with the image, and what a fetch without one says.

use super::packs::noise;
use super::*;
use crate::observe::notes::{self, Notes};

pub(super) const BLOCK: usize = 4096;

/// A directory for disks, where they can share extents if the tests are
/// given such a place, and whether they can there.
pub(super) fn disks() -> (tempfile::TempDir, bool) {
    let given = std::env::var_os("COMPUTE_TEST_SHARED_EXTENTS_DIR");
    let dir = given
        .as_ref()
        .map_or_else(tempfile::tempdir, tempfile::tempdir_in)
        .unwrap();
    let shares = crate::layout::shares_extents(dir.path()).unwrap();
    assert!(shares || given.is_none(), "it cannot share extents");
    (dir, shares)
}

pub(super) fn moved(notes: &Notes, what: &str) -> u64 {
    let found = notes.bytes.iter().find(|(known, _)| *known == what);
    found.map_or(0, |(_, bytes)| *bytes)
}

/// Fetches `sandbox` over `seed`, and returns the disk and what the fetch
/// noted.
async fn fetched_over(
    store: &Chunked,
    sandbox: Id,
    dir: &Path,
    seed: Result<PathBuf, NoSeed>,
) -> (PathBuf, Notes) {
    let mut into = into(dir, false);
    into.seed = seed;
    let (fetched, notes) = Box::pin(notes::scope(store.fetch(sandbox, &into))).await;
    fetched.unwrap();
    (into.disk, notes)
}

/// A guest changes little of most of the chunks it touches: a fetch over
/// its image writes only the blocks it changed, not the chunks they are in,
/// makes holes of those it zeroed, and leaves the rest shared with the
/// image, so the disk takes no more room than what is written.
#[tokio::test]
async fn a_disk_fetched_over_its_image_writes_only_the_blocks_that_differ() {
    const CHUNKS: u64 = 40;
    let (dir, shares) = disks();
    let image = dir.path().join("image");
    let mut bytes = noise(1, CHUNKS * CHUNK_BYTES);
    let length = bytes.len() as u64;
    fs::write(&image, &bytes).unwrap();
    File::open(&image).unwrap().sync_all().unwrap();

    // Every chunk but the first has one block changed, at a place of its
    // own, and one of them another zeroed.
    let per_chunk = usize::try_from(CHUNK_BYTES).unwrap() / BLOCK;
    for chunk in 1..usize::try_from(CHUNKS).unwrap() {
        bytes[(chunk * per_chunk + chunk * 7 % per_chunk) * BLOCK + 9] ^= 1;
    }
    let zeroed = (5 * per_chunk + 5 * 7 % per_chunk + 1) * BLOCK;
    bytes[zeroed..zeroed + BLOCK].fill(0);
    let changed = (CHUNKS - 1) * BLOCK as u64;
    let kept = length - changed - BLOCK as u64;

    let work = tempfile::tempdir().unwrap();
    let saved = files(work.path(), false);
    fs::write(saved.disk.path(), &bytes).unwrap();
    let store = Chunked::new(ChunkStore::new(
        Arc::new(InMemory::new()),
        ObjectPath::from("t"),
    ));
    let sandbox = id("00000000000000000000000000000002");
    archived(&store, sandbox, &saved).await;

    let to = dir.path().join("sandbox");
    fs::create_dir(&to).unwrap();
    let (disk, notes) = Box::pin(fetched_over(&store, sandbox, &to, Ok(image.clone()))).await;
    assert!(
        fs::read(&disk).unwrap() == bytes,
        "the disk as it was saved"
    );
    assert_eq!(moved(&notes, "fetched"), (CHUNKS - 1) * CHUNK_BYTES);
    if shares {
        assert_eq!(notes.details, [("compute.disk.start", "image")]);
        assert_eq!(moved(&notes, "written"), changed);
        assert_eq!(moved(&notes, "shared"), kept);
        let (own, _) = crate::disk_growth::freed_by_removing(&disk, BLOCK as u64).unwrap();
        assert_eq!(own, changed, "all it takes of the host's disk");
    } else {
        // The copy of the image is written, and then only what differs.
        assert_eq!(notes.details, [("compute.disk.start", "image_copy")]);
        assert_eq!(moved(&notes, "written"), length + changed);
        assert_eq!(moved(&notes, "shared"), 0);
    }
}

/// A fetch with no image to start from downloads and writes everything,
/// and says why.
#[tokio::test]
async fn a_disk_fetched_without_its_image_says_why() {
    let dir = tempfile::tempdir().unwrap();
    let saved = files(dir.path(), false);
    let length = 3 * CHUNK_BYTES;
    fs::write(saved.disk.path(), noise(1, length)).unwrap();
    let store = Chunked::new(ChunkStore::new(
        Arc::new(InMemory::new()),
        ObjectPath::from("t"),
    ));
    let sandbox = id("00000000000000000000000000000003");
    archived(&store, sandbox, &saved).await;

    let gone = dir.path().join("gone");
    let not_a_directory = saved.disk.path().join("image");
    for (seed, why) in [
        (Err(NoSeed::Missing), "missing"),
        (Err(NoSeed::Arriving), "arriving"),
        (Err(NoSeed::Leaving), "leaving"),
        (Ok(gone), "missing"),
        (Ok(not_a_directory), "unreadable"),
    ] {
        let to = tempfile::tempdir().unwrap();
        let (disk, notes) = Box::pin(fetched_over(&store, sandbox, to.path(), seed)).await;
        let saved = noise(1, length);
        assert!(
            fs::read(&disk).unwrap() == saved,
            "the disk as it was saved"
        );
        assert_eq!(notes.details, [("compute.disk.start", why)]);
        assert_eq!(moved(&notes, "written"), length);
        assert_eq!(moved(&notes, "shared"), 0);
    }
}
