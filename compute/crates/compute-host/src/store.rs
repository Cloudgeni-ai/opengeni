//! Durable storage off the host, for the deepest sleep levels.
//!
//! Archiving copies a saved sandbox (its disk, plus its memory image if it
//! has one) somewhere that survives losing the host. The real store chunks,
//! compresses and deduplicates into object storage; [`Directory`] is a plain
//! directory used for tests and single-machine setups.
//!
//! An archive returns a [`Receipt`] naming exactly the copy it stored. The
//! host deletes its local files only after [`Store::verify`] confirms the
//! store still holds that copy: the local files may be the only good copy.
//!
//! Every write names its owner: the sandbox's owner epoch, raised each time
//! it changes hands between hosts, and for an archive the owner's number
//! for the save ([ADR 18](../../docs/adr/0018-the-control-service-leases-and-fences.md)).
//! A store refuses a write once a later owner holds the copy, so a host the
//! fleet gave up on can never overwrite what the next one stored.

use std::fmt::Write as _;
use std::fs::{self, File};
use std::future::ready;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use compute_engine::{CancellationToken, EngineError, ErrorKind};
pub use compute_fleet::{OwnerEpoch, Stamp};
use compute_storage::store::ChunkStore;
use serde::{Deserialize, Serialize};

use crate::lanes::Lanes;
use crate::layout::{copy_file, copy_sparse, sync_file};
use crate::protocol::{Id, ImageId};

/// A memory image as the store sees it.
#[derive(Clone, Debug)]
pub struct SavedImage {
    /// Processor and device state.
    pub state: PathBuf,
    /// Guest memory, sparse.
    pub memory: PathBuf,
    /// BLAKE3 of each 256 KiB chunk of `memory` (all zeros for a chunk of
    /// zeros), when known: chunks whose hash matches the stored copy are
    /// then neither read nor uploaded again.
    pub chunks: Option<Arc<Vec<[u8; 32]>>>,
    /// The runtime that made it, if known ([`compute_engine::Engine::runtime`]),
    /// kept with the copy so a fetched image still says.
    pub runtime: Option<String>,
    /// How many virtual processors the VM it was saved from had, if known,
    /// kept with the copy so a new owner can tell whether it fits the
    /// shape it is given (see [`Claimed::made_at`]).
    pub vcpus: Option<u8>,
}

/// A file in a VM's jail. Its VMM can put a link to a host file or a pipe
/// in its place at any time, so it is only read through
/// [`JailedFile::open`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JailedFile(PathBuf);

impl JailedFile {
    /// The file at `path`, inside a VM's jail.
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self(path.into())
    }

    /// Opens it for reading without following a link or blocking on a
    /// pipe, and only if it is a regular file with no other name.
    ///
    /// # Errors
    ///
    /// It is anything else, or opening it fails.
    pub fn open(&self) -> io::Result<File> {
        crate::layout::open_jailed(&self.0)
    }

    /// Where it is, for messages.
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.0
    }
}

/// The local files that make up a saved sandbox.
#[derive(Clone, Debug)]
pub struct SavedFiles {
    /// The root disk, in the sandbox's jail.
    pub disk: JailedFile,
    /// The memory image, when the sandbox has one.
    pub memory: Option<SavedImage>,
    /// The learned order in which the guest touches memory after a wake,
    /// when one exists.
    pub profile: Option<PathBuf>,
    /// The stored image the disk was made from, if it was: a store may
    /// name the image's chunks where the disk still holds the same bytes.
    pub image: Option<ImageId>,
    /// The chunks of the disk known without reading it, from
    /// [`Store::unchanged_chunks`].
    pub disk_chunks: Option<DiskChunks>,
}

/// Of each chunk of a disk, in order, its hash where that is known without
/// reading it.
pub type DiskChunks = Arc<Vec<Option<[u8; 32]>>>;

/// Names one stored copy of a sandbox.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Receipt(pub String);

/// What an archive came to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Archive {
    /// The copy is durable in the store and named by the receipt. An
    /// archive of a save the store already holds, as one whose answer was
    /// lost and that is tried again, finds it stored.
    Stored(Receipt),
    /// Cancelled before anything was published: the store's earlier copy,
    /// if any, is still the one it names.
    Cancelled,
    /// The store holds a later change by the same owner: this save
    /// changes nothing.
    Outdated,
    /// The sandbox was deleted: nothing of it is archived again.
    Deleted,
    /// A later owner holds the copy: the sandbox is no longer this host's.
    Fenced {
        /// The owner epoch that holds it.
        by: OwnerEpoch,
    },
}

impl Archive {
    /// The receipt, unless the archive stored nothing.
    #[must_use]
    pub fn stored(self) -> Option<Receipt> {
        match self {
            Self::Stored(receipt) => Some(receipt),
            Self::Cancelled | Self::Outdated | Self::Deleted | Self::Fenced { .. } => None,
        }
    }
}

/// What a write that changes the stored copy came to (see
/// [`Store::forget_memory`] and [`Store::delete`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Owned<T> {
    /// It was carried out.
    Done(T),
    /// A later owner holds the copy, which stays as that owner stored it.
    Fenced {
        /// The owner epoch that holds it.
        by: OwnerEpoch,
    },
}

/// A stored copy a new owner took over (see [`Store::claim`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Claimed {
    /// The number of the save it holds, which the new owner counts on from.
    pub save: u64,
    /// Names the copy, as an archive's receipt does.
    pub receipt: Receipt,
    /// Whether it holds a memory image.
    pub memory: bool,
    /// The length of the disk it holds, which the new owner books and
    /// grows the sandbox's disk from.
    pub disk_bytes: u64,
    /// The machine its memory image was saved from, if it holds one.
    pub made_at: MadeAt,
}

/// The machine a memory image was saved from, which restoring it brings
/// back whatever the sandbox is given now: a sandbox given another shape
/// boots from its disk instead, and so does one adopted by a host of
/// another kind than the one the image was made on.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MadeAt {
    /// Its virtual processors; `None` for a copy stored before they were
    /// recorded, taken to be the sandbox's.
    pub vcpus: Option<u8>,
    /// Its memory's length in bytes.
    pub memory_bytes: Option<u64>,
    /// The runtime that made it ([`compute_engine::Engine::runtime`]),
    /// which names the kind of host; `None` when the copy does not say.
    pub runtime: Option<String>,
}

impl MadeAt {
    /// Whether an image made here differs from a VM of `config`. Only
    /// what it says counts: an unknown field is taken to match.
    #[must_use]
    pub fn differs(&self, config: &crate::protocol::SandboxConfig) -> bool {
        self.vcpus.is_some_and(|vcpus| vcpus != config.vcpus)
            || self
                .memory_bytes
                .is_some_and(|bytes| bytes != u64::from(config.memory_mib) << 20)
    }
}

/// Where a fetch puts what it brings back.
#[derive(Clone, Debug)]
pub struct FetchInto {
    /// The root disk, replaced whole.
    pub disk: PathBuf,
    /// An empty directory for the memory image's files.
    pub scratch: PathBuf,
    /// Where the learned wake profile goes, if the copy has one.
    pub profile: PathBuf,
    /// Whether to bring back the memory image.
    pub memory: bool,
    /// A local file the disk was probably created from, such as the host's
    /// base image, or why there is none: a store may start the disk as a
    /// copy of it, sharing its blocks where the file system can, and
    /// download and write only what differs. The caller keeps the file as
    /// it is until the fetch returns.
    pub seed: Result<PathBuf, NoSeed>,
}

/// Why a fetched disk was not started from the image it was created from,
/// and so was downloaded and written whole.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoSeed {
    /// The host does not have the image.
    Missing,
    /// The host is still fetching the image.
    Arriving,
    /// The host is removing the image.
    Leaving,
    /// The image could not be read or copied.
    Unreadable,
    /// The image was replaced while the fetch read it.
    Changed,
}

impl NoSeed {
    /// Its name in logs and events.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::Arriving => "arriving",
            Self::Leaving => "leaving",
            Self::Unreadable => "unreadable",
            Self::Changed => "changed",
        }
    }
}

/// The memory image a fetch brought back.
#[derive(Debug)]
pub enum FetchedMemory {
    /// No memory image was asked for.
    None,
    /// Complete files in the scratch directory.
    Local {
        state: PathBuf,
        memory: PathBuf,
        /// The runtime that made the image, as archived.
        runtime: Option<String>,
        /// The virtual processors it was saved with, as archived.
        vcpus: Option<u8>,
    },
    /// The state, in the scratch directory; memory stays in the store, to be
    /// paged in as the guest touches it.
    Remote {
        state: PathBuf,
        memory_len: u64,
        /// Per-chunk hashes, as in [`SavedImage::chunks`].
        chunks: Vec<[u8; 32]>,
        /// The stored memory manifest (JSON), from which the chunks come.
        manifest: Vec<u8>,
        /// What the fetch brought back of memory already: the working set
        /// the guest touched first after its last wake.
        prefilled: Option<Prefilled>,
        /// The runtime that made the image, as archived.
        runtime: Option<String>,
        /// The virtual processors it was saved with, as archived.
        vcpus: Option<u8>,
    },
}

/// Part of a memory image brought back ahead of the rest.
#[derive(Debug)]
pub struct Prefilled {
    /// A file of the image's full length, in the scratch directory, holding
    /// the image's bytes in `pages` and zeros elsewhere.
    pub memory: PathBuf,
    /// The byte ranges filled, sorted, disjoint and 4 KiB-aligned.
    pub pages: Vec<std::ops::Range<u64>>,
}

/// How large a stored sandbox image's file is once fetched (see
/// [`Store::image_size`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ImageSize {
    /// Its length, holes included.
    pub length: u64,
    /// The most of it a fetch writes, in whole units of [`Self::UNIT`]:
    /// the rest arrives as holes.
    pub written: u64,
}

impl ImageSize {
    /// What `written` counts in: no smaller than the units the file systems
    /// a host keeps its state on usually allocate, so what is written takes
    /// no more than it counts.
    pub const UNIT: u64 = 64 << 10;

    /// Of an image of `length` bytes that may be written whole.
    #[must_use]
    pub const fn dense(length: u64) -> Self {
        Self {
            length,
            written: length,
        }
    }

    /// Of an image of `length` bytes of which a fetch writes `ranges`, in
    /// order.
    #[must_use]
    pub fn of(length: u64, ranges: impl IntoIterator<Item = std::ops::Range<u64>>) -> Self {
        let mut written = 0_u64;
        // The end of the last unit counted, which the next range may start
        // in.
        let mut counted = 0_u64;
        for range in ranges {
            let start = (range.start / Self::UNIT * Self::UNIT).max(counted);
            let end = range.end.next_multiple_of(Self::UNIT);
            if end > start {
                written = written.saturating_add(end - start);
                counted = end;
            }
        }
        Self {
            length,
            written: written.min(length),
        }
    }
}

/// Somewhere that keeps sandboxes when the host does not.
pub trait Store: Send + Sync + 'static {
    /// Whether this store can hold anything. A host without one rejects
    /// sleep ladders that reach [`compute_core::Level::Archived`].
    fn is_configured(&self) -> bool {
        true
    }

    /// Copies `files` to the store, replacing any older copy, and returns
    /// only once the copy is durable.
    ///
    /// `save` is the owner's epoch and its number for this save, higher
    /// than any it archived before: the copy replaces only an earlier save
    /// of the same owner, or one of an earlier owner.
    ///
    /// `cancel` is checked between pieces of work. Once it is seen, nothing
    /// more is started, nothing is published, and [`Archive::Cancelled`] is
    /// returned after the work already under way has finished, so nothing
    /// is still writing when the call returns. A cancel that comes after the
    /// copy was published is too late and changes nothing.
    fn archive(
        &self,
        id: Id,
        save: Stamp,
        files: &SavedFiles,
        cancel: &CancellationToken,
    ) -> impl Future<Output = Result<Archive, EngineError>> + Send;

    /// The chunks of `disk`, which nothing writes to, that lie in the very
    /// blocks the local file `image` holds there, so an archive of the disk
    /// need not read them; `None` if there are none, or they cannot be told.
    ///
    /// `hold` keeps `image` on the host and is dropped once it is no longer
    /// read, which may be after a cancelled call returned; `disk` is not
    /// read after it did.
    fn unchanged_chunks(
        &self,
        disk: &JailedFile,
        image: &Path,
        hold: impl Send + 'static,
        cancel: &CancellationToken,
    ) -> impl Future<Output = Option<DiskChunks>> + Send {
        let _ = (disk, image, hold, cancel);
        async { None }
    }

    /// Whether the store still holds, intact, exactly the copy `receipt`
    /// names. Only `Ok(true)` permits deleting the local files.
    fn verify(
        &self,
        id: Id,
        receipt: &Receipt,
    ) -> impl Future<Output = Result<bool, EngineError>> + Send;

    /// Copies the stored sandbox back as `into` says.
    fn fetch(
        &self,
        id: Id,
        into: &FetchInto,
    ) -> impl Future<Output = Result<FetchedMemory, EngineError>> + Send;

    /// Deletes the stored copy as its owner under `own`; succeeds when there
    /// is none. Refused once a later owner holds it.
    fn delete(
        &self,
        id: Id,
        own: OwnerEpoch,
    ) -> impl Future<Output = Result<Owned<()>, EngineError>> + Send;

    /// Takes the stored copy over as its owner under `own`, a later epoch
    /// than any that wrote it, so no archive a former owner still has in
    /// flight can replace it. `None` when there is no copy. Taking over a
    /// copy this owner already holds changes nothing.
    fn claim(
        &self,
        id: Id,
        own: OwnerEpoch,
    ) -> impl Future<Output = Result<Owned<Option<Claimed>>, EngineError>> + Send;

    /// The chunk store that remote memory images page in from, if this store
    /// keeps memory as chunks, and the host's transfer lanes, which the
    /// agent's own fetches from it share with the store's.
    fn chunks(&self) -> Option<(&ChunkStore, &Arc<Lanes>)> {
        None
    }

    /// Deletes the memory image from the stored copy and keeps its disk,
    /// as the change `change` of its owner: a number no other change of
    /// that owner has used, which the copy carries afterwards, so a try
    /// whose answer was lost finds itself done and an archive begun
    /// earlier no longer lands. Returns the receipt of what is stored
    /// afterwards, `None` if nothing is.
    fn forget_memory(
        &self,
        id: Id,
        change: Stamp,
    ) -> impl Future<Output = Result<Owned<Option<Receipt>>, EngineError>> + Send;

    /// How large the stored sandbox image `image`'s file is, `None` if
    /// the store does not hold it, which a store that keeps no images
    /// never does.
    fn image_size(
        &self,
        image: ImageId,
    ) -> impl Future<Output = Result<Option<ImageSize>, EngineError>> + Send {
        let _ = image;
        ready(Ok(None))
    }

    /// Copies the stored sandbox image `image` (ADR 19) to `path`, a new
    /// file, checked against its id. False if the store does not hold it,
    /// which a store that keeps no images never does. A store may copy the
    /// chunks that match `seed`, a local image, at the same offset rather
    /// than download them (ADR 41).
    fn fetch_image(
        &self,
        image: ImageId,
        path: &Path,
        seed: Option<&Path>,
    ) -> impl Future<Output = Result<bool, EngineError>> + Send {
        let _ = (image, path, seed);
        ready(Ok(false))
    }

    /// Stores the sandbox image file at `path` (ADR 19) and returns the
    /// id creates name it by; `None` from a store that keeps no images.
    /// With `over`, the image it was built over (ADR 40), a store may name
    /// what it holds of `over` at the same offsets rather than store it
    /// again.
    fn put_image(
        &self,
        path: &Path,
        over: Option<ImageId>,
    ) -> impl Future<Output = Result<Option<ImageId>, EngineError>> + Send {
        let _ = (path, over);
        ready(Ok(None))
    }
}

/// No store: sandboxes never leave the host.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoStore;

fn unconfigured<T>(operation: &'static str) -> Result<T, EngineError> {
    Err(EngineError::new(
        ErrorKind::Fatal,
        operation,
        "no store configured",
    ))
}

impl Store for NoStore {
    fn is_configured(&self) -> bool {
        false
    }

    fn archive(
        &self,
        _: Id,
        _: Stamp,
        _: &SavedFiles,
        _: &CancellationToken,
    ) -> impl Future<Output = Result<Archive, EngineError>> + Send {
        ready(unconfigured("archive"))
    }

    fn verify(&self, _: Id, _: &Receipt) -> impl Future<Output = Result<bool, EngineError>> + Send {
        ready(Ok(false))
    }

    fn fetch(
        &self,
        _: Id,
        _: &FetchInto,
    ) -> impl Future<Output = Result<FetchedMemory, EngineError>> + Send {
        ready(unconfigured("fetch"))
    }

    fn delete(
        &self,
        _: Id,
        _: OwnerEpoch,
    ) -> impl Future<Output = Result<Owned<()>, EngineError>> + Send {
        ready(Ok(Owned::Done(())))
    }

    fn claim(
        &self,
        _: Id,
        _: OwnerEpoch,
    ) -> impl Future<Output = Result<Owned<Option<Claimed>>, EngineError>> + Send {
        ready(Ok(Owned::Done(None)))
    }

    fn forget_memory(
        &self,
        _: Id,
        _: Stamp,
    ) -> impl Future<Output = Result<Owned<Option<Receipt>>, EngineError>> + Send {
        ready(Ok(Owned::Done(None)))
    }
}

/// A store in a local directory, one subdirectory per sandbox.
///
/// It serves one host, so its sandboxes never change hands: it keeps no
/// owner stamps and refuses no owner. A fleet uses [`crate::chunked`].
#[derive(Clone, Debug)]
pub struct Directory {
    root: PathBuf,
}

impl Directory {
    /// Keeps sandboxes under `root`.
    #[must_use]
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    fn dir(&self, id: Id) -> PathBuf {
        self.root.join(id.to_string())
    }

    /// Where the image `image` is kept: beside the sandboxes, under a name
    /// no sandbox id has.
    fn rootfs(&self, image: ImageId) -> PathBuf {
        self.root.join("rootfs").join(format!("{image}.ext4"))
    }

    /// Stores the image at `path` and returns its id.
    pub async fn put_rootfs(&self, path: &Path) -> Result<ImageId, EngineError> {
        let (from, root) = (path.to_owned(), self.clone());
        blocking("store image", move || {
            let image = ImageId(
                *blake3::Hasher::new()
                    .update_reader(File::open(&from)?)?
                    .finalize()
                    .as_bytes(),
            );
            let to = root.rootfs(image);
            if let Some(dir) = to.parent() {
                fs::create_dir_all(dir)?;
            }
            let staging = to.with_extension("staging");
            copy_sparse(&from, &staging)?;
            sync_file(&staging)?;
            fs::rename(&staging, &to)?;
            sync_file(to.parent().unwrap_or(&root.root))?;
            Ok(image)
        })
        .await
    }
}

/// The list of a stored copy's files and their hashes; its own hash is the
/// copy's receipt, so a receipt vouches for the files' contents, not only
/// their names.
const CONTENTS: &str = "contents";
/// The stored file naming the runtime that made the memory image.
const RUNTIME: &str = "runtime";
/// The stored file saying how many virtual processors the memory image
/// was saved with.
const VCPUS: &str = "vcpus";

/// The contents list for `files` (name and path) as stored in `dir`, with
/// `made` telling apart copies of the same bytes.
fn contents(dir: &Path, names: &[&str], made: &str) -> std::io::Result<String> {
    let mut listed = String::new();
    for name in names {
        writeln!(listed, "{name} {}", hash_file(&dir.join(name))?)
            .map_err(std::io::Error::other)?;
    }
    writeln!(listed, "made {made}").map_err(std::io::Error::other)?;
    Ok(listed)
}

fn hash_file(path: &Path) -> std::io::Result<String> {
    let mut hasher = blake3::Hasher::new();
    hasher.update_reader(fs::File::open(path)?)?;
    Ok(hasher.finalize().to_hex().to_string())
}

/// The virtual processors a stored [`VCPUS`] file says.
fn read_vcpus(path: &Path) -> std::io::Result<u8> {
    fs::read_to_string(path)?.trim().parse().map_err(|_| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "the stored vcpus is not a number",
        )
    })
}

/// Whether the copy in `dir` is the one `receipt` names, with every file
/// as it was stored.
fn holds(dir: &Path, receipt: &str) -> std::io::Result<bool> {
    let listed = match fs::read_to_string(dir.join(CONTENTS)) {
        Ok(listed) => listed,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    if blake3::hash(listed.as_bytes()).to_hex().as_str() != receipt {
        return Ok(false);
    }
    let mut disk = false;
    for line in listed.lines() {
        let Some((name, hash)) = line.split_once(' ') else {
            return Ok(false);
        };
        if name == "made" {
            continue;
        }
        disk |= name == "disk";
        match hash_file(&dir.join(name)) {
            Ok(found) if found == hash => {}
            Ok(_) => return Ok(false),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error),
        }
    }
    Ok(disk)
}

/// The hash the contents list of the copy in `dir` records for each file.
fn listed(dir: &Path) -> std::io::Result<std::collections::HashMap<String, String>> {
    let listed = fs::read_to_string(dir.join(CONTENTS))?;
    Ok(listed
        .lines()
        .filter_map(|line| line.split_once(' '))
        .filter(|(name, _)| *name != "made")
        .map(|(name, hash)| (name.to_owned(), hash.to_owned()))
        .collect())
}

/// Copies stored file `name` from `dir` to `to` and checks the copy against
/// the hash `listed` records for it; a copy that differs is removed.
fn copy_checked(
    dir: &Path,
    name: &str,
    to: &Path,
    listed: &std::collections::HashMap<String, String>,
) -> std::io::Result<()> {
    let differs = || {
        std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("the stored {name} differs from what was archived"),
        )
    };
    let expected = listed.get(name).ok_or_else(differs)?;
    copy_sparse(&dir.join(name), to)?;
    if hash_file(to)? != *expected {
        let _ = fs::remove_file(to);
        return Err(differs());
    }
    Ok(())
}

async fn blocking<T: Send + 'static>(
    operation: &'static str,
    work: impl FnOnce() -> std::io::Result<T> + Send + 'static,
) -> Result<T, EngineError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| EngineError::caused_by(ErrorKind::Transient, operation, error))?
        .map_err(|error| EngineError::io(operation, error))
}

impl Store for Directory {
    async fn archive(
        &self,
        id: Id,
        _: Stamp,
        files: &SavedFiles,
        cancel: &CancellationToken,
    ) -> Result<Archive, EngineError> {
        let stored = self.dir(id);
        let cancel = cancel.clone();
        let disk = files.disk.clone();
        let mut pairs = Vec::new();
        let runtime = files
            .memory
            .as_ref()
            .and_then(|memory| memory.runtime.clone());
        let vcpus = files.memory.as_ref().and_then(|memory| memory.vcpus);
        if let Some(memory) = &files.memory {
            pairs.push((memory.state.clone(), "state"));
            pairs.push((memory.memory.clone(), "memory"));
        }
        if let Some(profile) = &files.profile {
            pairs.push((profile.clone(), "profile"));
        }
        blocking("archive", move || {
            // Write a fresh copy beside the old one, then swap, so a crash
            // never leaves a half-written archive in place.
            let staging = stored.with_extension("staging");
            let old = stored.with_extension("old");
            for leftover in [&staging, &old] {
                if leftover.exists() {
                    fs::remove_dir_all(leftover)?;
                }
            }
            fs::create_dir_all(&staging)?;
            if cancel.is_cancelled() {
                fs::remove_dir_all(&staging)?;
                return Ok(Archive::Cancelled);
            }
            copy_file(&disk.open()?, &staging.join("disk"))?;
            let mut names = Vec::with_capacity(pairs.len() + 1);
            names.push("disk");
            for (local, name) in &pairs {
                if cancel.is_cancelled() {
                    fs::remove_dir_all(&staging)?;
                    return Ok(Archive::Cancelled);
                }
                copy_sparse(local, &staging.join(name))?;
                names.push(*name);
            }
            if let Some(runtime) = &runtime {
                fs::write(staging.join(RUNTIME), runtime)?;
                names.push(RUNTIME);
            }
            if let Some(vcpus) = vcpus {
                fs::write(staging.join(VCPUS), vcpus.to_string())?;
                names.push(VCPUS);
            }
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |elapsed| elapsed.as_nanos());
            let listed = contents(&staging, &names, &nanos.to_string())?;
            let receipt = blake3::hash(listed.as_bytes()).to_hex().to_string();
            fs::write(staging.join(CONTENTS), &listed)?;
            sync_file(&staging.join(CONTENTS))?;
            sync_file(&staging)?;
            if cancel.is_cancelled() {
                fs::remove_dir_all(&staging)?;
                return Ok(Archive::Cancelled);
            }
            if stored.exists() {
                fs::rename(&stored, &old)?;
            }
            fs::rename(&staging, &stored)?;
            sync_file(stored.parent().unwrap_or(&stored))?;
            if old.exists() {
                fs::remove_dir_all(&old)?;
            }
            Ok(Archive::Stored(Receipt(receipt)))
        })
        .await
    }

    async fn verify(&self, id: Id, receipt: &Receipt) -> Result<bool, EngineError> {
        let stored = self.dir(id);
        let expected = receipt.0.clone();
        blocking("verify", move || holds(&stored, &expected)).await
    }

    async fn fetch(&self, id: Id, into: &FetchInto) -> Result<FetchedMemory, EngineError> {
        let stored = self.dir(id);
        let into = into.clone();
        blocking("fetch", move || {
            // Every file is checked against the contents list before it is
            // used: what comes back is what was archived, or nothing.
            let listed = listed(&stored)?;
            let staging = crate::layout::Staging::beside(&into.disk)?;
            copy_checked(&stored, "disk", staging.path(), &listed)?;
            staging.publish()?;
            if listed.contains_key("profile") {
                copy_checked(&stored, "profile", &into.profile, &listed)?;
            }
            if !into.memory {
                return Ok(FetchedMemory::None);
            }
            if !stored.join("memory").exists() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "the stored copy has no memory image",
                ));
            }
            fs::create_dir_all(&into.scratch)?;
            let state = into.scratch.join("state");
            let memory = into.scratch.join("memory");
            copy_checked(&stored, "state", &state, &listed)?;
            copy_checked(&stored, "memory", &memory, &listed)?;
            let runtime = if listed.contains_key(RUNTIME) {
                let copy = into.scratch.join(RUNTIME);
                copy_checked(&stored, RUNTIME, &copy, &listed)?;
                Some(fs::read_to_string(&copy)?)
            } else {
                None
            };
            let vcpus = if listed.contains_key(VCPUS) {
                let copy = into.scratch.join(VCPUS);
                copy_checked(&stored, VCPUS, &copy, &listed)?;
                Some(read_vcpus(&copy)?)
            } else {
                None
            };
            Ok(FetchedMemory::Local {
                state,
                memory,
                runtime,
                vcpus,
            })
        })
        .await
    }

    async fn delete(&self, id: Id, _: OwnerEpoch) -> Result<Owned<()>, EngineError> {
        let stored = self.dir(id);
        blocking("delete", move || match fs::remove_dir_all(&stored) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
            _ => Ok(Owned::Done(())),
        })
        .await
    }

    async fn claim(&self, id: Id, _: OwnerEpoch) -> Result<Owned<Option<Claimed>>, EngineError> {
        let stored = self.dir(id);
        blocking("claim", move || {
            let listed = match fs::read_to_string(stored.join(CONTENTS)) {
                Ok(listed) => listed,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(Owned::Done(None));
                }
                Err(error) => return Err(error),
            };
            let names: Vec<&str> = listed
                .lines()
                .filter_map(|line| line.split_once(' ').map(|(name, _)| name))
                .collect();
            let memory = names.contains(&"memory");
            let disk_bytes = fs::metadata(stored.join("disk"))?.len();
            let made_at = if memory {
                MadeAt {
                    vcpus: names
                        .contains(&VCPUS)
                        .then(|| read_vcpus(&stored.join(VCPUS)))
                        .transpose()?,
                    memory_bytes: Some(fs::metadata(stored.join("memory"))?.len()),
                    runtime: names
                        .contains(&RUNTIME)
                        .then(|| fs::read_to_string(stored.join(RUNTIME)))
                        .transpose()?,
                }
            } else {
                MadeAt::default()
            };
            Ok(Owned::Done(Some(Claimed {
                save: 0,
                receipt: Receipt(blake3::hash(listed.as_bytes()).to_hex().to_string()),
                memory,
                disk_bytes,
                made_at,
            })))
        })
        .await
    }

    async fn image_size(&self, image: ImageId) -> Result<Option<ImageSize>, EngineError> {
        let file = self.rootfs(image);
        blocking("image size", move || match fs::metadata(&file) {
            Ok(metadata) => Ok(Some(ImageSize::dense(metadata.len()))),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        })
        .await
    }

    async fn fetch_image(
        &self,
        image: ImageId,
        path: &Path,
        _seed: Option<&Path>,
    ) -> Result<bool, EngineError> {
        let (from, to) = (self.rootfs(image), path.to_owned());
        blocking("fetch image", move || {
            match File::open(&from) {
                Ok(file) => copy_file(&file, &to)?,
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
                Err(error) => return Err(error),
            }
            if hash_file(&to)? != image.to_string() {
                let _ = fs::remove_file(&to);
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("the stored image {image} differs from its id"),
                ));
            }
            Ok(true)
        })
        .await
    }

    async fn put_image(
        &self,
        path: &Path,
        _over: Option<ImageId>,
    ) -> Result<Option<ImageId>, EngineError> {
        self.put_rootfs(path).await.map(Some)
    }

    async fn forget_memory(&self, id: Id, _: Stamp) -> Result<Owned<Option<Receipt>>, EngineError> {
        let stored = self.dir(id);
        blocking("forget", move || {
            // The device state goes first: without it, what remains of the
            // memory image can never be mistaken for a usable one.
            for name in ["state", "memory", RUNTIME] {
                match fs::remove_file(stored.join(name)) {
                    Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                        return Err(error);
                    }
                    _ => {}
                }
            }
            if !stored.exists() {
                return Ok(Owned::Done(None));
            }
            sync_file(&stored)?;
            // The copy now holds the same disk without the image: list what
            // is left, under the same `made`, as a new receipt.
            let listed = match fs::read_to_string(stored.join(CONTENTS)) {
                Ok(listed) => listed,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(Owned::Done(None));
                }
                Err(error) => return Err(error),
            };
            let mut kept = String::with_capacity(listed.len());
            for line in listed.lines() {
                let name = line.split_once(' ').map_or(line, |(name, _)| name);
                if !["state", "memory", RUNTIME].contains(&name) {
                    kept.push_str(line);
                    kept.push('\n');
                }
            }
            crate::layout::write_atomic(&stored.join(CONTENTS), kept.as_bytes())?;
            Ok(Owned::Done(Some(Receipt(
                blake3::hash(kept.as_bytes()).to_hex().to_string(),
            ))))
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAVE: Stamp = Stamp {
        epoch: OwnerEpoch::FIRST,
        save: 1,
    };

    #[test]
    fn what_a_fetch_writes_counts_whole_units_once() {
        const UNIT: u64 = ImageSize::UNIT;
        let written = |ranges: &[(u64, u64)]| {
            let ranges = ranges.iter().map(|&(start, end)| start..end);
            ImageSize::of(10 * UNIT, ranges).written
        };
        assert_eq!(written(&[]), 0);
        assert_eq!(written(&[(0, 1)]), UNIT);
        // Two pieces of one unit, then one that reaches into the next.
        assert_eq!(written(&[(0, 1), (5, 6)]), UNIT);
        assert_eq!(written(&[(0, 1), (5, UNIT + 1)]), 2 * UNIT);
        assert_eq!(
            written(&[(UNIT - 1, UNIT + 1), (9 * UNIT, 10 * UNIT)]),
            3 * UNIT
        );
        assert_eq!(ImageSize::of(100, std::iter::once(0..100)).written, 100);
    }

    #[tokio::test]
    async fn a_cancelled_directory_archive_keeps_the_earlier_copy() {
        let dir = tempfile::tempdir().unwrap();
        let disk = dir.path().join("disk");
        fs::write(&disk, b"first").unwrap();
        let files = SavedFiles {
            disk: JailedFile::new(disk.clone()),
            memory: None,
            profile: None,
            image: None,
            disk_chunks: None,
        };
        let store = Directory::new(dir.path().join("store"));
        let id: Id = "00000000000000000000000000000004".parse().unwrap();
        let first = store
            .archive(id, SAVE, &files, &CancellationToken::new())
            .await
            .unwrap()
            .stored()
            .unwrap();
        fs::write(&disk, b"second").unwrap();
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let outcome = store.archive(id, SAVE, &files, &cancelled).await.unwrap();
        assert_eq!(outcome, Archive::Cancelled);
        assert!(store.verify(id, &first).await.unwrap());
        assert_eq!(fs::read(store.dir(id).join("disk")).unwrap(), b"first");
        assert!(!store.dir(id).with_extension("staging").exists());
    }

    #[tokio::test]
    async fn a_directory_receipt_vouches_for_the_stored_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let files = SavedFiles {
            disk: JailedFile::new(dir.path().join("disk")),
            memory: Some(SavedImage {
                state: dir.path().join("state"),
                memory: dir.path().join("memory"),
                chunks: None,
                runtime: None,
                vcpus: None,
            }),
            profile: None,
            image: None,
            disk_chunks: None,
        };
        for (path, bytes) in [
            (files.disk.path(), &b"disk"[..]),
            (files.memory.as_ref().unwrap().state.as_path(), b"state"),
            (files.memory.as_ref().unwrap().memory.as_path(), b"memory"),
        ] {
            fs::write(path, bytes).unwrap();
        }
        let store = Directory::new(dir.path().join("store"));
        let id: Id = "00000000000000000000000000000006".parse().unwrap();
        let archive = || async {
            store
                .archive(id, SAVE, &files, &CancellationToken::new())
                .await
                .unwrap()
                .stored()
                .unwrap()
        };
        let first = archive().await;
        assert!(store.verify(id, &first).await.unwrap());
        // Same names, other bytes: not the copy the receipt names.
        fs::write(store.dir(id).join("memory"), b"memorX").unwrap();
        assert!(!store.verify(id, &first).await.unwrap());
        fs::remove_file(store.dir(id).join("memory")).unwrap();
        assert!(!store.verify(id, &first).await.unwrap());

        let second = archive().await;
        assert!(store.verify(id, &second).await.unwrap());
        let Owned::Done(Some(disk_only)) = store.forget_memory(id, SAVE).await.unwrap() else {
            panic!("the disk stays");
        };
        assert!(!store.verify(id, &second).await.unwrap());
        assert!(store.verify(id, &disk_only).await.unwrap());
    }

    #[tokio::test]
    async fn a_directory_fetch_brings_back_only_what_was_archived() {
        let dir = tempfile::tempdir().unwrap();
        let files = SavedFiles {
            disk: JailedFile::new(dir.path().join("disk")),
            memory: Some(SavedImage {
                state: dir.path().join("state"),
                memory: dir.path().join("memory"),
                chunks: None,
                runtime: Some("Firecracker v1.0.0 on a test processor".into()),
                vcpus: Some(2),
            }),
            profile: None,
            image: None,
            disk_chunks: None,
        };
        fs::write(files.disk.path(), b"GOOD").unwrap();
        fs::write(&files.memory.as_ref().unwrap().state, b"state").unwrap();
        fs::write(&files.memory.as_ref().unwrap().memory, b"memory").unwrap();
        let store = Directory::new(dir.path().join("store"));
        let id: Id = "00000000000000000000000000000007".parse().unwrap();
        store
            .archive(id, SAVE, &files, &CancellationToken::new())
            .await
            .unwrap();
        let into = |name: &str| FetchInto {
            disk: dir.path().join(name).join("disk"),
            scratch: dir.path().join(name).join("scratch"),
            profile: dir.path().join(name).join("profile"),
            memory: true,
            seed: Err(NoSeed::Missing),
        };
        let good = into("good");
        fs::create_dir_all(dir.path().join("good")).unwrap();
        assert!(matches!(
            store.fetch(id, &good).await.unwrap(),
            FetchedMemory::Local { runtime: Some(runtime), .. }
                if runtime == "Firecracker v1.0.0 on a test processor"
        ));
        assert_eq!(fs::read(&good.disk).unwrap(), b"GOOD");

        // The same length, other bytes: refused, and nothing published.
        fs::write(store.dir(id).join("disk"), b"BADD").unwrap();
        let bad = into("bad");
        fs::create_dir_all(dir.path().join("bad")).unwrap();
        let error = store.fetch(id, &bad).await.unwrap_err();
        assert!(error.to_string().contains("differs"), "{error}");
        assert!(!bad.disk.exists());
        fs::write(store.dir(id).join("disk"), b"GOOD").unwrap();
        fs::write(store.dir(id).join("memory"), b"memorX").unwrap();
        let worse = into("worse");
        fs::create_dir_all(dir.path().join("worse")).unwrap();
        assert!(store.fetch(id, &worse).await.is_err());
        assert!(!worse.scratch.join("memory").exists());
    }
}
