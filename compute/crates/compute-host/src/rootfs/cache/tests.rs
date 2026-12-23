use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};

use super::{Cache, Missing};
use crate::protocol::ImageId;
use crate::state::Ownership;
use crate::store::{Directory, NoSeed, NoStore};

const WEEK: Duration = Duration::from_secs(7 * 86_400);

/// A store holding one image of `bytes`, and its id.
async fn stored(dir: &Path, bytes: &[u8]) -> (Directory, ImageId) {
    let file = dir.join("built.ext4");
    fs::write(&file, bytes).unwrap();
    let store = Directory::new(dir.join("store"));
    let image = store.put_rootfs(&file).await.unwrap();
    assert_eq!(image, ImageId(*blake3::hash(bytes).as_bytes()));
    (store, image)
}

fn age(path: &Path, by: Duration) {
    fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(SystemTime::now() - by)
        .unwrap();
}

/// How many files `rootfs` holds, besides the use marks and stamps.
fn images_in(rootfs: &Path) -> usize {
    fs::read_dir(rootfs)
        .unwrap()
        .filter(|entry| {
            let name = entry.as_ref().unwrap().file_name();
            name != "used" && name != "checked"
        })
        .count()
}

/// Makes `image` look last used `by` ago.
fn age_use(cache: &Cache, image: ImageId, by: Duration) {
    age(&cache.mark(image), by);
}

/// What fetching a disk over an image trusts to say its file is unchanged.
fn identity(path: &Path) -> (u64, u64, u64, SystemTime) {
    use std::os::unix::fs::MetadataExt;
    let metadata = fs::metadata(path).unwrap();
    (
        metadata.dev(),
        metadata.ino(),
        metadata.len(),
        metadata.modified().unwrap(),
    )
}

#[tokio::test]
async fn an_image_is_fetched_once_checked_and_then_kept() {
    let dir = tempfile::tempdir().unwrap();
    let (store, image) = stored(dir.path(), b"an image").await;
    let cache = Cache::open(dir.path().join("rootfs"), WEEK, Ownership::detached()).unwrap();
    assert!(!cache.has(image));
    let held = cache.get(image, &store).await.unwrap();
    assert_eq!(fs::read(&held.path).unwrap(), b"an image");
    drop(held);
    assert!(cache.has(image));
    // Kept: a host without the store still has it, and so does the next
    // agent.
    assert!(cache.get(image, &NoStore).await.is_ok());
    let reopened = Cache::open(dir.path().join("rootfs"), WEEK, Ownership::detached()).unwrap();
    // Checked by its fetch, and stamped: the next agent takes it as is.
    assert!(reopened.has(image));
    assert!(reopened.hold(image).await.is_some());
    assert!(reopened.has(image));
}

/// Writes `bytes` over the file at `path`, keeping its length and its
/// modified time: a change a stamp cannot see.
fn overwrite_unseen(path: &Path, bytes: &[u8]) {
    let modified = fs::metadata(path).unwrap().modified().unwrap();
    assert_eq!(fs::metadata(path).unwrap().len(), bytes.len() as u64);
    fs::write(path, bytes).unwrap();
    fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(modified)
        .unwrap();
}

/// An image found to match its id is stamped with its file's identity,
/// and a later agent takes it as checked without reading it while it is
/// that file: checking hashes every byte, which cost a 64 GiB image's
/// first create after each restart 15 to 33 seconds. The stamp is
/// written whichever way the image was found to match: fetched, built
/// here, or checked after a restart.
#[tokio::test]
async fn a_next_agent_takes_an_image_found_to_match_as_checked() {
    let dir = tempfile::tempdir().unwrap();
    let rootfs = dir.path().join("rootfs");
    let (store, fetched) = stored(dir.path(), b"fetched").await;
    let cache = Cache::open(rootfs.clone(), WEEK, Ownership::detached()).unwrap();
    drop(cache.get(fetched, &store).await.unwrap());
    let built = dir.path().join("built.ext4");
    fs::write(&built, b"built here").unwrap();
    let made = ImageId(*blake3::hash(b"built here").as_bytes());
    cache.adopt(made, &built).await.unwrap();
    // Left unstamped, as an earlier agent left every image.
    let left = ImageId(*blake3::hash(b"left before").as_bytes());
    fs::write(rootfs.join(format!("{left}.ext4")), b"left before").unwrap();
    drop(cache);

    let reopened = Cache::open(rootfs.clone(), WEEK, Ownership::detached()).unwrap();
    assert!(reopened.has(fetched) && reopened.has(made));
    assert!(!reopened.has(left), "unstamped: checked first");
    assert!(reopened.hold(left).await.is_some());
    drop(reopened);

    // Nothing is read: a change the stamp cannot see goes unnoticed, which
    // shows the agent took each image on its stamp alone.
    overwrite_unseen(&rootfs.join(format!("{fetched}.ext4")), b"FETCHED");
    overwrite_unseen(&rootfs.join(format!("{left}.ext4")), b"LEFT BEFORE");
    let again = Cache::open(rootfs, WEEK, Ownership::detached()).unwrap();
    for image in [fetched, made, left] {
        assert!(again.has(image), "taken as checked");
    }
}

/// A stamp vouches only for the file it was taken of: an image whose file
/// changed since, or was replaced, is checked again, and removed if it no
/// longer matches its id.
#[tokio::test]
async fn an_image_changed_or_replaced_since_its_stamp_is_checked_again() {
    let dir = tempfile::tempdir().unwrap();
    let rootfs = dir.path().join("rootfs");
    let cache = Cache::open(rootfs.clone(), WEEK, Ownership::detached()).unwrap();
    let mut images = Vec::new();
    for bytes in [&b"changed"[..], b"replaced"] {
        let (store, image) = stored(dir.path(), bytes).await;
        drop(cache.get(image, &store).await.unwrap());
        images.push(image);
    }
    let [changed, replaced] = images[..] else {
        panic!()
    };
    drop(cache);
    let changed_path = rootfs.join(format!("{changed}.ext4"));
    fs::write(&changed_path, b"CHANGED").unwrap();
    age(&changed_path, Duration::from_secs(60));
    // The same bytes in a new file: another inode.
    let replaced_path = rootfs.join(format!("{replaced}.ext4"));
    let other = dir.path().join("other.ext4");
    fs::write(&other, b"replaced").unwrap();
    fs::rename(&other, &replaced_path).unwrap();

    let reopened = Cache::open(rootfs, WEEK, Ownership::detached()).unwrap();
    assert!(!reopened.has(changed) && !reopened.has(replaced));
    assert!(
        reopened.hold(changed).await.is_none(),
        "no longer its image"
    );
    assert!(!changed_path.exists());
    assert!(reopened.hold(replaced).await.is_some(), "still its image");
}

/// A file an earlier agent left under an image's name is used only if it
/// is that image: one that is not is removed, and fetched again.
#[tokio::test]
async fn a_kept_image_that_does_not_match_its_id_is_never_used() {
    let dir = tempfile::tempdir().unwrap();
    let (store, image) = stored(dir.path(), b"the real image").await;
    let rootfs = dir.path().join("rootfs");
    fs::create_dir_all(&rootfs).unwrap();
    let path = rootfs.join(format!("{image}.ext4"));
    // What an old fetch renamed into place after a successor started one.
    fs::write(&path, b"the real").unwrap();
    let cache = Cache::open(rootfs.clone(), WEEK, Ownership::detached()).unwrap();
    assert!(cache.hold(image).await.is_none());
    assert!(!path.exists(), "the wrong file is gone");
    fs::write(&path, b"the real").unwrap();
    let cache = Cache::open(rootfs, WEEK, Ownership::detached()).unwrap();
    let held = cache.get(image, &store).await.unwrap();
    assert_eq!(fs::read(&held.path).unwrap(), b"the real image");
}

/// Every fetch stages under a name of its own, and the cache keeps its
/// agent's state root until its last piece of work ends.
#[tokio::test(flavor = "multi_thread")]
async fn fetches_never_share_a_staging_name_and_keep_the_root() {
    use crate::state::{Records, StateError};
    let dir = tempfile::tempdir().unwrap();
    let state = dir.path().join("state");
    let (records, _) = Records::open(state.clone(), Duration::from_millis(100), None)
        .await
        .unwrap();
    let cache = std::sync::Arc::new(
        Cache::open(dir.path().join("rootfs"), WEEK, records.ownership()).unwrap(),
    );
    let image = ImageId([3; 32]);
    let (first, second) = (cache.staging(image), cache.staging(image));
    assert_ne!(first, second);
    let other = Cache::open(dir.path().join("other"), WEEK, Ownership::detached()).unwrap();
    assert_ne!(other.staging(image).file_name(), first.file_name());
    drop(records);
    let early = Records::open(state.clone(), Duration::from_millis(100), None).await;
    assert!(
        matches!(early, Err(StateError::Locked(_))),
        "a successor took the root while the cache could still write"
    );
    drop(cache);
    assert!(
        Records::open(state, Duration::from_secs(10), None)
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn concurrent_creates_of_one_image_share_its_fetch() {
    let dir = tempfile::tempdir().unwrap();
    let (store, image) = stored(dir.path(), &vec![7; 1 << 20]).await;
    let cache = Cache::open(dir.path().join("rootfs"), WEEK, Ownership::detached()).unwrap();
    let (first, second) = tokio::join!(
        async {
            let held = cache.get(image, &store).await.unwrap();
            fs::read(&held.path).unwrap()
        },
        async {
            let held = cache.get(image, &store).await.unwrap();
            fs::read(&held.path).unwrap()
        },
    );
    assert_eq!(first, vec![7; 1 << 20]);
    assert_eq!(first, second);
    assert_eq!(images_in(&dir.path().join("rootfs")), 1);
}

/// A create checks for a local copy before asking the store for its size.
/// A keep already fetching the image must finish before that check can miss.
#[tokio::test]
async fn a_local_lookup_joins_an_earlier_fetch_but_not_the_copy() {
    let dir = tempfile::tempdir().unwrap();
    let (store, image) = stored(dir.path(), b"an image").await;
    let cache = Cache::open(dir.path().join("rootfs"), WEEK, Ownership::detached()).unwrap();
    // Queue both on the image's FIFO work lock, in that order.
    let gate = cache.locks(image).work.lock_owned().await;
    let mut fetch = std::pin::pin!(cache.get(image, &store));
    assert!(futures::poll!(&mut fetch).is_pending());
    let mut lookup = std::pin::pin!(cache.hold(image));
    assert!(futures::poll!(&mut lookup).is_pending());
    drop(gate);
    let held = fetch.await.unwrap();
    let local = lookup.await.expect("the fetched image is here");
    assert_eq!(local.path, held.path);
    assert_eq!(fs::read(&local.path).unwrap(), b"an image");
}

/// Creates of one image copy it at the same time: none waits for another
/// to finish its copy, an agent's first check of a kept image included.
#[tokio::test]
async fn copies_of_one_image_share_it() {
    let dir = tempfile::tempdir().unwrap();
    let (store, image) = stored(dir.path(), b"an image").await;
    let cache = Cache::open(dir.path().join("rootfs"), WEEK, Ownership::detached()).unwrap();
    let first = cache.get(image, &store).await.unwrap();
    let second = tokio::time::timeout(Duration::from_secs(5), cache.get(image, &store))
        .await
        .expect("a second create waits for none")
        .unwrap();
    let third = tokio::time::timeout(Duration::from_secs(5), cache.hold(image))
        .await
        .expect("a third create waits for none")
        .unwrap();
    assert!(
        cache
            .retire(&HashSet::new(), SystemTime::now() + WEEK * 2)
            .await
            .is_empty(),
        "never removed while copied"
    );
    drop((first, second, third));

    let reopened = Cache::open(dir.path().join("rootfs"), WEEK, Ownership::detached()).unwrap();
    let (one, other) = tokio::join!(reopened.hold(image), reopened.hold(image));
    let (one, other) = (one.unwrap(), other.unwrap());
    assert_eq!(fs::read(&one.path).unwrap(), b"an image");
    assert_eq!(one.path, other.path);
}

/// Creates that find an image still to be checked or fetched wait for
/// that work alone: once it is done, none waits for another's copy.
#[tokio::test(flavor = "multi_thread")]
async fn creates_waiting_for_a_check_or_fetch_never_wait_for_a_copy() {
    let dir = tempfile::tempdir().unwrap();
    let (store, image) = stored(dir.path(), b"an image").await;
    let store = std::sync::Arc::new(store);
    let kept = dir.path().join("rootfs");
    {
        let cache = Cache::open(kept.clone(), WEEK, Ownership::detached()).unwrap();
        drop(cache.get(image, &*store).await.unwrap());
    }

    // A kept image, unchecked, wanted by two creates queued behind a
    // removal's look at it.
    let cache = std::sync::Arc::new(Cache::open(kept, WEEK, Ownership::detached()).unwrap());
    let removal = cache.locks(image).file.write_owned().await;
    let holds: Vec<_> = (0..2)
        .map(|_| {
            let cache = std::sync::Arc::clone(&cache);
            tokio::spawn(async move { cache.hold(image).await })
        })
        .collect();
    tokio::time::sleep(Duration::from_millis(50)).await;
    drop(removal);
    let mut held = Vec::new();
    for hold in holds {
        held.push(patient(hold).await.expect("checked and kept"));
    }

    // An image to fetch, wanted by two creates at once.
    let fresh = std::sync::Arc::new(
        Cache::open(dir.path().join("fresh"), WEEK, Ownership::detached()).unwrap(),
    );
    let locks = fresh.locks(image);
    let work = locks.work.lock().await;
    let gets: Vec<_> = (0..2)
        .map(|_| {
            let (cache, store) = (std::sync::Arc::clone(&fresh), std::sync::Arc::clone(&store));
            tokio::spawn(async move { cache.get(image, &*store).await })
        })
        .collect();
    tokio::time::sleep(Duration::from_millis(50)).await;
    drop(work);
    for get in gets {
        held.push(patient(get).await.expect("fetched once"));
    }
    assert_eq!(images_in(&dir.path().join("fresh")), 1);
    for held in &held {
        assert_eq!(fs::read(&held.path).unwrap(), b"an image");
    }
}

/// What `task` ends with, which must be soon.
async fn patient<T>(task: tokio::task::JoinHandle<T>) -> T {
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("waits for no copy")
        .unwrap()
}

#[tokio::test]
async fn an_image_nowhere_or_damaged_is_refused_and_leaves_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let cache = Cache::open(dir.path().join("rootfs"), WEEK, Ownership::detached()).unwrap();
    let nowhere = ImageId([9; 32]);
    assert!(matches!(
        cache.get(nowhere, &NoStore).await,
        Err(Missing::Unknown(image)) if image == nowhere
    ));

    let (store, image) = stored(dir.path(), b"the real image").await;
    fs::write(
        dir.path()
            .join("store/rootfs")
            .join(format!("{image}.ext4")),
        b"something else",
    )
    .unwrap();
    assert!(matches!(
        cache.get(image, &store).await,
        Err(Missing::Failed { .. })
    ));
    assert!(!cache.has(image));
    assert_eq!(fs::read_dir(dir.path().join("rootfs")).unwrap().count(), 0);
}

#[tokio::test]
async fn unused_images_retire_unless_kept_or_in_use() {
    let dir = tempfile::tempdir().unwrap();
    let cache = Cache::open(dir.path().join("rootfs"), WEEK, Ownership::detached()).unwrap();
    let mut images = Vec::new();
    for bytes in [&b"one"[..], b"two", b"three", b"four"] {
        let (store, image) = stored(dir.path(), bytes).await;
        drop(cache.get(image, &store).await.unwrap());
        images.push(image);
    }
    let [recent, kept, held, old] = images[..] else {
        panic!()
    };
    for image in [kept, held, old] {
        age_use(&cache, image, WEEK + Duration::from_secs(60));
    }
    let holding = cache.get(held, &NoStore).await.unwrap();
    // Getting it marked it used: age it again while it is held.
    age_use(&cache, held, WEEK + Duration::from_secs(60));
    let keep: HashSet<_> = [kept].into();
    let removed = cache.retire(&keep, SystemTime::now()).await;
    assert_eq!(removed, vec![old]);
    assert!(!cache.has(old) && !cache.path(old).exists() && !cache.mark(old).exists());
    for image in [recent, kept, held] {
        assert!(cache.has(image) && cache.path(image).exists());
    }
    drop(holding);
    assert_eq!(cache.retire(&keep, SystemTime::now()).await, vec![held]);
}

/// Disk relief removes an image however lately it was used, but never
/// one a copy holds; [`Cache::images`] lists what is left, and
/// [`Cache::last_used`] says when each was last used.
#[tokio::test]
async fn relief_removes_an_image_now_unless_in_use() {
    let dir = tempfile::tempdir().unwrap();
    let cache = Cache::open(dir.path().join("rootfs"), WEEK, Ownership::detached()).unwrap();
    let (store, used) = stored(dir.path(), b"used").await;
    drop(cache.get(used, &store).await.unwrap());
    let (store, held) = stored(dir.path(), b"held").await;
    let holding = cache.get(held, &store).await.unwrap();
    let mut both = vec![used, held];
    both.sort_unstable();
    assert_eq!(cache.images(), both);
    let since = SystemTime::now()
        .duration_since(cache.last_used(used).unwrap())
        .unwrap_or_default();
    assert!(since < Duration::from_secs(60), "just used: {since:?}");

    assert!(cache.remove(used).await, "unused, if lately");
    assert!(cache.stamp(held).exists(), "stamped when fetched");
    assert!(!cache.has(used) && !cache.path(used).exists() && !cache.mark(used).exists());
    assert!(!cache.stamp(used).exists(), "its stamp goes with it");
    assert!(!cache.remove(held).await, "a copy holds it");
    assert!(cache.has(held) && cache.path(held).exists());
    assert_eq!(cache.images(), vec![held]);
    drop(holding);
    assert!(cache.remove(held).await);
    assert_eq!(cache.images(), Vec::new());
    assert!(!cache.remove(held).await, "already gone");
}

/// An image the host built is kept without any store: moved into place,
/// used like a fetched one, and kept by the next agent. One built again
/// while the host has it leaves the kept file as it was.
#[tokio::test]
async fn a_built_image_is_kept_without_a_store() {
    let dir = tempfile::tempdir().unwrap();
    let cache = Cache::open(dir.path().join("rootfs"), WEEK, Ownership::detached()).unwrap();
    let built = dir.path().join("image.ext4");
    fs::write(&built, b"built here").unwrap();
    let image = ImageId(*blake3::hash(b"built here").as_bytes());
    cache.adopt(image, &built).await.unwrap();
    assert!(!built.exists(), "moved into place");
    assert!(cache.has(image));
    let held = cache.get(image, &NoStore).await.unwrap();
    assert_eq!(fs::read(&held.path).unwrap(), b"built here");
    let before = identity(&held.path);
    drop(held);

    fs::write(&built, b"built here").unwrap();
    cache.adopt(image, &built).await.unwrap();
    assert!(!built.exists(), "the second build is dropped");
    assert_eq!(
        identity(&cache.path(image)),
        before,
        "the kept file untouched"
    );
    assert_eq!(images_in(&dir.path().join("rootfs")), 1);

    let reopened = Cache::open(dir.path().join("rootfs"), WEEK, Ownership::detached()).unwrap();
    assert!(reopened.get(image, &NoStore).await.is_ok());
}

/// Fetching a sandbox's disk over its image hashes the image once per
/// version of its file's metadata: using the image must not touch it, or
/// every create made the next fetch download the whole disk.
#[tokio::test]
async fn using_an_image_never_changes_its_file() {
    let dir = tempfile::tempdir().unwrap();
    let (store, image) = stored(dir.path(), b"an image").await;
    let cache = Cache::open(dir.path().join("rootfs"), WEEK, Ownership::detached()).unwrap();
    drop(cache.get(image, &store).await.unwrap());
    let path = cache.path(image);
    age(&path, Duration::from_secs(3600));
    let before = identity(&path);
    for _ in 0..3 {
        drop(cache.get(image, &store).await.unwrap());
        drop(cache.hold(image).await.unwrap());
    }
    let reopened = Cache::open(dir.path().join("rootfs"), WEEK, Ownership::detached()).unwrap();
    drop(reopened.hold(image).await.unwrap());
    assert_eq!(identity(&path), before);
    // The use is still counted, on the mark.
    let marked = fs::metadata(reopened.mark(image))
        .unwrap()
        .modified()
        .unwrap();
    assert!(SystemTime::now().duration_since(marked).unwrap() < Duration::from_secs(60));
    assert_eq!(
        reopened.retire(&HashSet::new(), SystemTime::now()).await,
        Vec::<ImageId>::new(),
        "used just now"
    );
}

/// An image an earlier agent left without a use mark was last used when
/// its file was last modified, which is how that agent kept the time.
#[tokio::test]
async fn an_image_without_a_use_mark_ages_from_its_file() {
    let dir = tempfile::tempdir().unwrap();
    let rootfs = dir.path().join("rootfs");
    fs::create_dir_all(&rootfs).unwrap();
    let mut images = Vec::new();
    for bytes in [&b"old"[..], b"recent"] {
        let image = ImageId(*blake3::hash(bytes).as_bytes());
        fs::write(rootfs.join(format!("{image}.ext4")), bytes).unwrap();
        images.push(image);
    }
    let [old, recent] = images[..] else { panic!() };
    age(
        &rootfs.join(format!("{old}.ext4")),
        WEEK + Duration::from_secs(60),
    );
    let cache = Cache::open(rootfs, WEEK, Ownership::detached()).unwrap();
    assert_eq!(
        cache.retire(&HashSet::new(), SystemTime::now()).await,
        vec![old]
    );
    assert!(cache.hold(recent).await.is_some());
}

/// A use mark or stamp whose image is gone (a removal stopped between
/// them) or that names no image is removed when the cache opens.
#[tokio::test]
async fn marks_without_their_image_are_removed_on_open() {
    let dir = tempfile::tempdir().unwrap();
    let (store, image) = stored(dir.path(), b"an image").await;
    let rootfs = dir.path().join("rootfs");
    let cache = Cache::open(rootfs.clone(), WEEK, Ownership::detached()).unwrap();
    drop(cache.get(image, &store).await.unwrap());
    let gone = ImageId(*blake3::hash(b"gone").as_bytes());
    fs::write(cache.mark(gone), b"").unwrap();
    fs::write(rootfs.join("used").join("not-an-image"), b"").unwrap();
    fs::write(cache.stamp(gone), b"").unwrap();
    fs::write(rootfs.join("checked").join("not-an-image"), b"").unwrap();
    let reopened = Cache::open(rootfs.clone(), WEEK, Ownership::detached()).unwrap();
    for marks in ["used", "checked"] {
        let names: Vec<_> = fs::read_dir(rootfs.join(marks))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(names, [image.to_string()], "{marks}");
    }
    assert!(reopened.hold(image).await.is_some());
}

#[tokio::test]
async fn a_fetch_an_earlier_agent_left_is_removed() {
    let dir = tempfile::tempdir().unwrap();
    let rootfs = dir.path().join("rootfs");
    fs::create_dir_all(&rootfs).unwrap();
    let image = ImageId(*blake3::hash(b"whole").as_bytes());
    fs::write(rootfs.join(format!("{image}.ext4.fetching")), b"part").unwrap();
    fs::write(rootfs.join(format!("{image}.ext4.fetching.1-2-3")), b"part").unwrap();
    fs::write(rootfs.join(format!("{image}.ext4")), b"whole").unwrap();
    fs::write(rootfs.join("not-an-image"), b"other").unwrap();
    let cache = Cache::open(rootfs.clone(), WEEK, Ownership::detached()).unwrap();
    let mut names: Vec<_> = fs::read_dir(&rootfs)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    assert_eq!(names, [format!("{image}.ext4"), "not-an-image".to_owned()]);
    assert!(cache.hold(image).await.is_some());
}

/// A disk is fetched over the host's image without waiting for anything:
/// the image is held and marked used, whether or not it was checked since
/// a restart, or the fetch is told why there is none.
#[tokio::test]
async fn an_image_is_held_at_once_for_a_fetch_or_the_reason_said() {
    let dir = tempfile::tempdir().unwrap();
    let (store, image) = stored(dir.path(), b"an image").await;
    let rootfs = dir.path().join("rootfs");
    let cache = Cache::open(rootfs.clone(), WEEK, Ownership::detached()).unwrap();
    let why = async |cache: &Cache| cache.hold_now(image).await.err();
    assert_eq!(why(&cache).await, Some(NoSeed::Missing));
    {
        let _fetch = cache.locks(image).work.lock_owned().await;
        assert_eq!(why(&cache).await, Some(NoSeed::Arriving));
    }
    drop(cache.get(image, &store).await.unwrap());
    {
        let _removal = cache.locks(image).file.write_owned().await;
        assert_eq!(why(&cache).await, Some(NoSeed::Leaving));
    }

    // As an earlier agent left it, with no stamp.
    fs::remove_file(rootfs.join("checked").join(image.to_string())).unwrap();
    let cache = Cache::open(rootfs, WEEK, Ownership::detached()).unwrap();
    assert!(!cache.has(image), "not checked yet");
    age_use(&cache, image, 2 * WEEK);
    let held = cache.hold_now(image).await.ok().unwrap();
    assert_eq!(fs::read(&held.path).unwrap(), b"an image");
    let used = cache.last_used(image).unwrap();
    assert!(used.elapsed().unwrap() < WEEK, "a wake is a use of it");
    assert!(!cache.remove(image).await, "held");
    drop(held);
    assert!(cache.remove(image).await);
    assert_eq!(why(&cache).await, Some(NoSeed::Missing));
}
