//! Archives storing their chunks in packs (ADR 31).

use super::*;

/// A clock stopped half way through an hour, so no test spans two.
fn mid_hour() -> compute_storage::fresh::Clock {
    hours_before_mid(0)
}

/// A clock stopped half way through the hour `hours` before this one.
fn hours_before_mid(hours: u64) -> compute_storage::fresh::Clock {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let at =
        SystemTime::UNIX_EPOCH + Duration::from_secs(now - now % 3_600 + 1_800 - hours * 3_600);
    compute_storage::fresh::Clock::from_fn(move || at)
}

fn packed(backend: &Arc<Counted>) -> Chunked {
    Chunked::new(ChunkStore::new(backend.clone(), ObjectPath::from("t")).with_clock(mid_hour()))
}

/// A store of an earlier release, one object per chunk, in the hour
/// before.
fn unpacked(backend: &Arc<Counted>) -> Chunked {
    Chunked::new(
        ChunkStore::new(backend.clone(), ObjectPath::from("t"))
            .with_clock(hours_before_mid(1))
            .with_packs(false),
    )
}

/// Writes a disk of eight chunks, chunk `i` holding `marks[i]` a few times.
fn disk_of(saved: &SavedFiles, marks: [u8; 8]) {
    let bytes: Vec<(u64, Vec<u8>)> = (0_u64..)
        .zip(marks)
        .map(|(index, mark)| (at_chunk(index, 1), vec![mark; 64]))
        .collect();
    let writes: Vec<(u64, &[u8])> = bytes.iter().map(|(at, b)| (*at, b.as_slice())).collect();
    sparse(saved.disk.path(), at_chunk(8, 0), &writes);
}

/// The stored objects under `prefix`, with their sizes.
async fn listed(backend: &Counted, prefix: &str) -> Vec<(ObjectPath, u64)> {
    let mut found: Vec<_> = backend
        .inner
        .list(Some(&ObjectPath::from(prefix)))
        .map_ok(|meta| (meta.location, meta.size))
        .try_collect()
        .await
        .unwrap();
    found.sort();
    found
}

async fn delete_all(backend: &Counted, prefix: &str) {
    for (location, _) in listed(backend, prefix).await {
        backend.inner.delete(&location).await.unwrap();
    }
}

/// The sandbox's disk as a fetch brings it back.
async fn fetched_disk(store: &Chunked, sandbox: Id) -> Result<Vec<u8>, EngineError> {
    let dir = tempfile::tempdir().unwrap();
    let into = into(dir.path(), false);
    store.fetch(sandbox, &into).await?;
    Ok(fs::read(&into.disk).unwrap())
}

/// An archive's new chunks go into packs, not objects of their own; the
/// copy is written in the packs format and comes back byte for byte, and
/// an unchanged copy archived again stores nothing.
#[tokio::test]
async fn an_archive_packs_its_chunks_and_comes_back_byte_for_byte() {
    let dir = tempfile::tempdir().unwrap();
    let saved = files(dir.path(), false);
    disk_of(&saved, *b"abcdefgh");
    let backend = Arc::new(Counted::default());
    let store = packed(&backend);
    let sandbox = id("000000000000000000000000000000a1");
    archived(&store, sandbox, &saved).await;
    assert_eq!(objects(&backend.inner, "t/chunks").await, 0);
    assert_eq!(
        listed(&backend, "t/packs").await.len(),
        1,
        "eight chunks, one pack"
    );
    let head = store.head("test", sandbox).await.unwrap().unwrap();
    assert_eq!(head.version, copy::VERSION_PACKS);
    let disk = fs::read(saved.disk.path()).unwrap();
    assert_eq!(fetched_disk(&store, sandbox).await.unwrap(), disk);

    backend.take();
    archived(&store, sandbox, &saved).await;
    assert_eq!(backend.take().1, 0, "nothing stored again");
    assert_eq!(listed(&backend, "t/packs").await.len(), 1);
}

/// A sweep that takes stock while an archive uploads stops that try from
/// publishing. The archive tries again with the same files at once, finds
/// the pack the stopped try stored and publishes: it neither fails nor
/// uploads the sandbox twice.
#[tokio::test]
async fn an_archive_a_sweep_takes_stock_of_in_flight_still_publishes() {
    let dir = tempfile::tempdir().unwrap();
    let saved = files(dir.path(), false);
    disk_of(&saved, *b"abcdefgh");
    let backend = Arc::new(Counted::default());
    let store = packed(&backend);
    let sandbox = id("000000000000000000000000000000a7");
    let sweep = store.chunks.clone();
    let name = sandbox.to_string();
    backend.before_pack(async move {
        sweep.fence(&name).await.unwrap();
    });
    let cancel = CancellationToken::new();
    let archived = store.archive(sandbox, at(2, 4), &saved, &cancel).await;
    assert!(matches!(archived, Ok(Archive::Stored(_))), "{archived:?}");
    assert_eq!(backend.take().1, 1, "the pack is uploaded once");
    assert_eq!(listed(&backend, "t/packs").await.len(), 1);
    let disk = fs::read(saved.disk.path()).unwrap();
    assert_eq!(fetched_disk(&store, sandbox).await.unwrap(), disk);
}

/// A copy an earlier release stored as one object per chunk keeps those
/// objects: each is a pack of one chunk, named whole, so the next archive
/// reuses it as it is, storing and copying nothing. Only chunks that
/// change go into packs, and the objects they replace are no longer named.
#[tokio::test]
async fn a_copy_of_chunk_objects_reuses_them_and_packs_only_what_changes() {
    let dir = tempfile::tempdir().unwrap();
    let saved = files(dir.path(), false);
    disk_of(&saved, *b"abcdefgh");
    let backend = Arc::new(Counted::default());
    let sandbox = id("000000000000000000000000000000a2");
    archived(&unpacked(&backend), sandbox, &saved).await;
    let chunk_objects = listed(&backend, "t/chunks").await;
    assert_eq!(chunk_objects.len(), 8);

    let store = packed(&backend);
    backend.take();
    archived(&store, sandbox, &saved).await;
    assert_eq!(backend.take().1, 0, "nothing uploaded again");
    assert_eq!(
        listed(&backend, "t/chunks").await,
        chunk_objects,
        "nothing copied into this hour"
    );
    assert_eq!(
        listed(&backend, "t/packs").await,
        [] as [(ObjectPath, u64); 0]
    );
    let disk = fs::read(saved.disk.path()).unwrap();
    assert_eq!(fetched_disk(&store, sandbox).await.unwrap(), disk);

    // Two chunks change: they go into one pack, and the six left are
    // still read from their objects.
    disk_of(&saved, *b"xycdefgh");
    archived(&store, sandbox, &saved).await;
    assert_eq!(backend.take().1, 1, "one pack stored");
    let packs = listed(&backend, "t/packs").await;
    assert_eq!(packs.len(), 1);
    let largest = chunk_objects.iter().map(|(_, size)| *size).max().unwrap();
    assert!(
        packs[0].1 < 3 * largest,
        "the pack holds the two changed chunks alone: {packs:?} beside {chunk_objects:?}"
    );
    let disk = fs::read(saved.disk.path()).unwrap();
    assert_eq!(fetched_disk(&store, sandbox).await.unwrap(), disk);
    delete_all(&backend, "t/chunks").await;
    assert!(
        fetched_disk(&store, sandbox).await.is_err(),
        "the copy still names the chunk objects left unchanged"
    );
}

/// A pack the next copy would name less than half of is not kept alive
/// for the few chunks left in it: those are stored again with the new
/// ones. A pack still named for at least half is reused as it is.
#[tokio::test]
async fn chunks_left_in_a_mostly_replaced_pack_are_stored_again() {
    let dir = tempfile::tempdir().unwrap();
    let saved = files(dir.path(), false);
    disk_of(&saved, *b"abcdefgh");
    let backend = Arc::new(Counted::default());
    let store = packed(&backend);
    let sandbox = id("000000000000000000000000000000a3");
    archived(&store, sandbox, &saved).await;
    let first = listed(&backend, "t/packs").await;

    // Five of eight change: the three left are stored again, so the copy
    // no longer names the first pack.
    disk_of(&saved, *b"ABCDEfgh");
    archived(&store, sandbox, &saved).await;
    for (location, _) in &first {
        backend.inner.delete(location).await.unwrap();
    }
    let disk = fs::read(saved.disk.path()).unwrap();
    assert_eq!(fetched_disk(&store, sandbox).await.unwrap(), disk);
    let second = listed(&backend, "t/packs").await;
    assert_eq!(second.len(), 1);

    // Two of eight change: the six left are reused where they are, and
    // the new pack holds only the two.
    disk_of(&saved, *b"xyCDEfgh");
    archived(&store, sandbox, &saved).await;
    let third: Vec<_> = listed(&backend, "t/packs")
        .await
        .into_iter()
        .filter(|pack| !second.contains(pack))
        .collect();
    assert_eq!(third.len(), 1);
    assert!(
        third[0].1 * 2 < second[0].1,
        "the new pack holds two chunks: {third:?} beside {second:?}"
    );
    let disk = fs::read(saved.disk.path()).unwrap();
    assert_eq!(fetched_disk(&store, sandbox).await.unwrap(), disk);
    backend.inner.delete(&second[0].0).await.unwrap();
    assert!(
        fetched_disk(&store, sandbox).await.is_err(),
        "the copy still names the second pack"
    );
}

/// An image file of eight chunks at `path`, chunk `i` holding `marks[i]`
/// a few times.
fn image_of(path: &Path, marks: [u8; 8]) {
    let bytes: Vec<(u64, Vec<u8>)> = (0_u64..)
        .zip(marks)
        .map(|(index, mark)| (at_chunk(index, 1), vec![mark; 64]))
        .collect();
    let writes: Vec<(u64, &[u8])> = bytes.iter().map(|(at, b)| (*at, b.as_slice())).collect();
    sparse(path, at_chunk(8, 0), &writes);
}

/// An image built over another names what that one's stored copy holds
/// at the same offsets, so only the chunk that changed is uploaded (ADR
/// 40); stored without it, the whole image is packed again.
#[tokio::test]
async fn an_image_built_over_another_stores_only_what_changed() {
    use crate::store::Store as _;
    let dir = tempfile::tempdir().unwrap();
    let backend = Arc::new(Counted::default());
    let store = packed(&backend);
    let first_path = dir.path().join("first");
    image_of(&first_path, *b"abcdefgh");
    let first = store.put_rootfs(&first_path, None).await.unwrap();
    let first_packs = listed(&backend, "t/packs").await;
    assert_eq!(first_packs.len(), 1);

    let next_path = dir.path().join("next");
    image_of(&next_path, *b"abcdefgZ");
    let next = store.put_rootfs(&next_path, Some(first)).await.unwrap();
    let new: Vec<_> = listed(&backend, "t/packs")
        .await
        .into_iter()
        .filter(|pack| !first_packs.contains(pack))
        .collect();
    assert_eq!(new.len(), 1);
    assert!(
        new[0].1 * 4 < first_packs[0].1,
        "the new pack holds the one chunk that changed: {new:?} beside {first_packs:?}"
    );
    let fetched = dir.path().join("fetched");
    assert!(store.fetch_image(next, &fetched, None).await.unwrap());
    assert_eq!(fs::read(&fetched).unwrap(), fs::read(&next_path).unwrap());

    let alone_path = dir.path().join("alone");
    image_of(&alone_path, *b"abcdefgY");
    let before = listed(&backend, "t/packs").await;
    store.put_rootfs(&alone_path, None).await.unwrap();
    let alone: Vec<_> = listed(&backend, "t/packs")
        .await
        .into_iter()
        .filter(|pack| !before.contains(pack))
        .collect();
    assert_eq!(alone.len(), 1);
    assert!(
        alone[0].1 * 2 > first_packs[0].1,
        "without the image before, every chunk is packed again: {alone:?}"
    );
}

/// A fetch reads the chunks of a file that follow one another in a pack
/// with one request, where chunks stored on their own take one each.
#[tokio::test]
async fn a_fetch_reads_the_chunks_of_a_pack_with_one_request() {
    let dir = tempfile::tempdir().unwrap();
    let saved = files(dir.path(), false);
    disk_of(&saved, *b"abcdefgh");
    let disk = fs::read(saved.disk.path()).unwrap();
    let sandbox = id("000000000000000000000000000000a4");
    for (store, backend, reads) in [
        (packed as fn(&Arc<Counted>) -> Chunked, Arc::default(), 1),
        (unpacked, Arc::default(), 8),
    ] {
        let backend: Arc<Counted> = backend;
        let store = store(&backend);
        archived(&store, sandbox, &saved).await;
        backend.take();
        assert_eq!(fetched_disk(&store, sandbox).await.unwrap(), disk);
        assert_eq!(backend.take().0, reads);
    }
}

/// Incompressible bytes, the same for the same `seed`.
pub(super) fn noise(seed: u64, length: u64) -> Vec<u8> {
    let mut bytes = vec![0; usize::try_from(length).unwrap()];
    blake3::Hasher::new()
        .update(&seed.to_le_bytes())
        .finalize_xof()
        .fill(&mut bytes);
    bytes
}

/// The bytes of the packs stored since `before` was listed.
async fn stored_since(backend: &Counted, before: &[(ObjectPath, u64)]) -> u64 {
    listed(backend, "t/packs")
        .await
        .into_iter()
        .filter(|pack| !before.contains(pack))
        .map(|(_, size)| size)
        .sum()
}

/// An idle guest's checkpoints store about what it wrote since the one
/// before, and nothing once it writes nothing, because memory it gave back
/// reads as zeros in its image.
///
/// The guest used all of its memory once, then gave back all but its first
/// chunks. Idle from then on, it writes a page here and there between
/// checkpoints, in memory it takes and gives back again, as a kernel's own
/// bookkeeping does. Its diffs hold only those pages, so an image that kept
/// what freed memory held before would change whole chunks of stale bytes
/// around each page, and store them all again: sixteen chunks for sixteen
/// pages here. The copy still comes back byte for byte.
#[tokio::test]
async fn an_idle_guests_checkpoints_store_only_what_it_wrote() {
    const CHUNKS: u64 = 64;
    const USED: u64 = 4;
    const PAGES_PER_CHUNK: u64 = CHUNK_BYTES / PAGE;
    let len = CHUNKS * CHUNK_BYTES;
    let dir = tempfile::tempdir().unwrap();
    let images = crate::image::Images::new(dir.path().join("images"));
    let backend = Arc::new(Counted::default());
    let store = packed(&backend);
    let sandbox = id("000000000000000000000000000000a9");
    let disk = dir.path().join("disk");
    sparse(&disk, CHUNK_BYTES, &[(0, b"disk")]);
    let (state, diff) = (dir.path().join("state"), dir.path().join("diff"));
    let saved = |image: &crate::image::Verified| SavedFiles {
        disk: crate::store::JailedFile::new(&disk),
        memory: Some(crate::store::SavedImage {
            state: images.state(image.generation()),
            memory: images.memory(image.generation()),
            chunks: Some(Arc::new(images.chunk_map(image).unwrap().0)),
            runtime: Some(RUNTIME.to_owned()),
            vcpus: Some(VCPUS),
        }),
        profile: None,
        image: None,
        disk_chunks: None,
    };
    // A checkpoint: the guest wrote `written` (page, seed) and gave back
    // `freed` since the last one. Returns the bytes it stored.
    let checkpoint = async |image: &mut crate::image::Verified,
                            written: &[(u64, u64)],
                            freed: &[std::ops::Range<u64>]| {
        let writes: Vec<(u64, Vec<u8>)> = written
            .iter()
            .map(|(page, seed)| (page * PAGE, noise(*seed, PAGE)))
            .collect();
        let writes: Vec<(u64, &[u8])> = writes.iter().map(|(at, b)| (*at, b.as_slice())).collect();
        sparse(&diff, len, &writes);
        fs::write(&state, b"state").unwrap();
        let next = images
            .publish(crate::image::Parts::Diff {
                base: image.generation(),
                state: &state,
                diff: &diff,
                freed,
            })
            .unwrap();
        images.retire(&next, &[]).unwrap();
        *image = next;
        let before = listed(&backend, "t/packs").await;
        archived(&store, sandbox, &saved(image)).await;
        stored_since(&backend, &before).await
    };

    fs::write(&diff, noise(0, len)).unwrap();
    fs::write(&state, b"state").unwrap();
    let mut image = images
        .publish(crate::image::Parts::Whole {
            state: &state,
            memory: &diff,
            len,
        })
        .unwrap();
    archived(&store, sandbox, &saved(&image)).await;

    // The guest gives back all but its first chunks: those are all it
    // stores, packed anew rather than kept alive in packs mostly freed.
    let unused = USED * CHUNK_BYTES..len;
    let stored = checkpoint(&mut image, &[], std::slice::from_ref(&unused)).await;
    assert!(
        stored <= (USED + 1) * CHUNK_BYTES,
        "{stored} bytes stored for {USED} chunks in use"
    );

    let mut last: Vec<u64> = Vec::new();
    for round in 1..=4_u64 {
        // A page in each of sixteen chunks it does not use, a different one
        // each time; the pages of the round before are given back.
        let pages: Vec<u64> = (0..16)
            .map(|k| (USED + k * 3 + round) * PAGES_PER_CHUNK + round * 5)
            .collect();
        let written: Vec<(u64, u64)> = pages
            .iter()
            .map(|page| (*page, round * 1000 + page))
            .collect();
        let freed: Vec<std::ops::Range<u64>> = last
            .iter()
            .map(|page| page * PAGE..(page + 1) * PAGE)
            .collect();
        let stored = checkpoint(&mut image, &written, &freed).await;
        let wrote = written.len() as u64 * PAGE;
        assert!(
            stored <= 2 * wrote,
            "round {round}: {stored} bytes stored for {wrote} written"
        );
        last = pages;
    }

    // Nothing written, nothing given back: nothing stored.
    assert_eq!(checkpoint(&mut image, &[], &[]).await, 0);

    let restored = tempfile::tempdir().unwrap();
    let FetchedMemory::Remote { manifest, .. } = store
        .fetch(sandbox, &into(restored.path(), true))
        .await
        .unwrap()
    else {
        panic!("memory should stay in the store");
    };
    assert_eq!(
        page_in(&store, &manifest).await,
        fs::read(images.memory(image.generation())).unwrap()
    );
}
