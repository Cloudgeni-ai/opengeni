//! Downloading one file from a signed address to its place on this machine.
//!
//! The content is staged beside the target, so publishing it is one rename, and
//! the target's name only ever holds the previous file or the verified one.

use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Read as _, Seek as _, SeekFrom, Write as _};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use opengeni_agent_proto::v1::{self, FileFetchOutcome};
use reqwest::header::{CONTENT_RANGE, RANGE};
use reqwest::StatusCode;
use sha2::{Digest as _, Sha256};

use crate::transfer::{self, failure, io_failure, Attempt, Patience, Transfer};
use crate::PlatformResult;

/// A fetch whose request is well formed, ready to run on the thread that may
/// touch its files.
pub(crate) struct FileFetch {
    address: reqwest::Url,
    target: PathBuf,
    within: Option<PathBuf>,
    staged_name: String,
    size: u64,
    sha256: [u8; 32],
    replace: bool,
    create_parents: bool,
    transfer: Arc<Transfer>,
    patience: Patience,
}

impl FileFetch {
    pub(crate) fn new(
        operation: &str,
        request: &v1::FileFetch,
        target: PathBuf,
        within: Option<PathBuf>,
        transfer: Arc<Transfer>,
    ) -> PlatformResult<Self> {
        let malformed = |message: &str| failure(transfer::REQUEST, message);
        let size = request
            .size
            .ok_or_else(|| malformed("the size of the content is missing"))?;
        let mut sha256 = [0; 32];
        hex::decode_to_slice(&request.sha256, &mut sha256)
            .map_err(|_| malformed("the SHA-256 of the content is not 64 hex characters"))?;
        // `resolve_path` reads an empty path as the workspace folder itself.
        if request.path.is_empty() {
            return Err(malformed("the target path is missing"));
        }
        Ok(Self {
            address: transfer::address(&request.url)?,
            target,
            within,
            staged_name: format!(".opengeni-{operation}.part"),
            size,
            sha256,
            replace: request.replace,
            create_parents: request.create_parents,
            transfer,
            patience: Patience::STORAGE,
        })
    }

    /// Runs the whole transfer on this thread.
    pub(crate) fn run(self) -> PlatformResult<FileFetchOutcome> {
        let (folder, name) = self.place()?;
        let target = folder.join(name);
        if self.already_present(&target)? {
            self.transfer.set_bytes(self.size);
            return Ok(FileFetchOutcome::AlreadyPresent);
        }
        let mut staged = Staged::create(folder.join(&self.staged_name), &target, &self)?;
        // This thread belongs to the transfer, so its file writes may block.
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| io_failure("start the transfer", &error))?
            .block_on(self.download(&mut staged))?;
        staged.publish(&target)
    }

    /// The target's folder with every symlink resolved, and its file name.
    fn place(&self) -> PlatformResult<(PathBuf, &std::ffi::OsStr)> {
        let shown = self.target.display();
        let unusable = |why: &str| failure(transfer::PATH, format!("{shown} {why}"));
        let spelling = self.target.to_string_lossy();
        if spelling.ends_with(std::path::is_separator) {
            return Err(unusable("names a folder, not a file"));
        }
        if !self.target.is_absolute()
            || self
                .target
                .components()
                .any(|part| part == Component::ParentDir)
        {
            return Err(unusable("must be a full path without \"..\""));
        }
        let (Some(parent), Some(name)) = (self.target.parent(), self.target.file_name()) else {
            return Err(unusable("does not name a file"));
        };
        if !valid_name(name) {
            return Err(unusable("has a file name this system does not allow"));
        }

        let (mut folder, missing) = self.resolve_folder(parent)?;
        folder.extend(&missing);
        self.check_within(&folder)?;
        if !missing.is_empty() {
            if !missing.iter().all(|name| valid_name(name)) {
                return Err(unusable("has a folder name this system does not allow"));
            }
            std::fs::create_dir_all(&folder)
                .map_err(|error| io_failure(&format!("create {}", parent.display()), &error))?;
            // Someone may have put a symlink there meanwhile.
            folder = std::fs::canonicalize(&folder)
                .map_err(|error| io_failure(&format!("open {}", parent.display()), &error))?;
            self.check_within(&folder)?;
        }
        Ok((folder, name))
    }

    /// The nearest existing folder on the way to `parent`, resolved, and the
    /// names below it that don't exist yet.
    fn resolve_folder<'a>(
        &self,
        parent: &'a Path,
    ) -> PlatformResult<(PathBuf, Vec<&'a std::ffi::OsStr>)> {
        let no_folder = || {
            failure(
                transfer::NO_FOLDER,
                format!("there is no folder {}", parent.display()),
            )
        };
        let mut missing = Vec::new();
        let mut existing = parent;
        loop {
            match std::fs::canonicalize(existing) {
                Ok(folder) if folder.is_dir() => {
                    missing.reverse();
                    return Ok((folder, missing));
                }
                Ok(_) => return Err(no_folder()),
                Err(error) if error.kind() == ErrorKind::NotFound => {
                    // A symlink to nowhere is not a missing folder.
                    if !self.create_parents || existing.symlink_metadata().is_ok() {
                        return Err(no_folder());
                    }
                    let (Some(above), Some(name)) = (existing.parent(), existing.file_name())
                    else {
                        return Err(no_folder());
                    };
                    missing.push(name);
                    existing = above;
                }
                Err(error) if is_not_a_directory(&error) => return Err(no_folder()),
                Err(error) => {
                    return Err(io_failure(&format!("open {}", existing.display()), &error))
                }
            }
        }
    }

    fn check_within(&self, folder: &Path) -> PlatformResult<()> {
        let Some(within) = &self.within else {
            return Ok(());
        };
        let within = std::fs::canonicalize(within).map_err(|error| {
            failure(
                transfer::NO_FOLDER,
                format!("open {}: {error}", within.display()),
            )
        })?;
        if folder.starts_with(&within) {
            return Ok(());
        }
        Err(failure(
            transfer::OUTSIDE,
            format!(
                "{} is outside the folder it must stay in",
                self.target.display()
            ),
        ))
    }

    /// Whether the target already is the wanted file. Fails if something there
    /// stands in the way, so that nothing is downloaded in vain.
    fn already_present(&self, target: &Path) -> PlatformResult<bool> {
        let found = match target.symlink_metadata() {
            Ok(found) => found,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(io_failure(&self.shown("look at"), &error)),
        };
        if !found.is_file() {
            return Err(failure(
                transfer::NOT_A_FILE,
                format!("{} exists and is not a regular file", self.target.display()),
            ));
        }
        if found.len() == self.size && self.has_content(target)? {
            return Ok(true);
        }
        if !self.replace {
            return Err(self.exists());
        }
        if let Some(error) = held_open(target) {
            return Err(io_failure(&self.shown("replace"), &error));
        }
        Ok(false)
    }

    fn has_content(&self, target: &Path) -> PlatformResult<bool> {
        let mut file = match File::open(target) {
            Ok(file) => file,
            Err(error) if error.raw_os_error().is_some_and(transfer::is_locked) => {
                return Err(io_failure(&self.shown("read"), &error));
            }
            // Another account's file is not known to be the wanted one.
            Err(_) => return Ok(false),
        };
        let mut hash = Sha256::new();
        let mut buffer = vec![0; 256 * 1024];
        loop {
            self.transfer.check()?;
            match file.read(&mut buffer) {
                Ok(0) => return Ok(hash.finalize()[..] == self.sha256),
                Ok(count) => hash.update(&buffer[..count]),
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                Err(error) => return Err(io_failure(&self.shown("read"), &error)),
            }
        }
    }

    /// Downloads until the staged file holds all of the content, picking up
    /// where a broken connection left off.
    async fn download(&self, staged: &mut Staged<'_>) -> PlatformResult<()> {
        let client = transfer::client(&self.patience)?;
        let mut furthest = 0;
        let mut failed = 0;
        loop {
            let attempt = tokio::select! {
                biased;
                () = self.transfer.cancelled() => return Err(transfer::cancelled()),
                attempt = self.attempt(&client, staged) => attempt,
            };
            let error = match attempt {
                Ok(()) => return Ok(()),
                Err(Attempt::Final(error)) => return Err(error),
                Err(Attempt::Retry(error)) => error,
            };
            // Only content never reached before is progress: storage that
            // starts over each time must not keep the transfer going for ever.
            if staged.bytes > furthest {
                furthest = staged.bytes;
                failed = 0;
            }
            failed += 1;
            let Some(wait) = self.patience.wait_after(failed) else {
                return Err(error);
            };
            tracing::debug!(%error, received = staged.bytes, "file fetch will continue");
            tokio::select! {
                () = self.transfer.cancelled() => return Err(transfer::cancelled()),
                () = tokio::time::sleep(wait) => {}
            }
        }
    }

    async fn attempt(
        &self,
        client: &reqwest::Client,
        staged: &mut Staged<'_>,
    ) -> Result<(), Attempt> {
        if staged.bytes > 0 && staged.bytes == self.size {
            return Ok(());
        }
        let mut response = opengeni_agent_tls::retry_untrusted(|| {
            let request = client.get(self.address.clone());
            if staged.bytes > 0 {
                request.header(RANGE, format!("bytes={}-", staged.bytes))
            } else {
                request
            }
            .send()
        })
        .await
        .map_err(transfer::unreachable)?;

        match response.status() {
            StatusCode::PARTIAL_CONTENT if staged.bytes > 0 => {
                if range_start(&response) != Some(staged.bytes) {
                    staged.restart()?;
                    return Err(Attempt::Retry(failure(
                        transfer::STORAGE_UNREACHABLE,
                        "storage answered with another part of the content",
                    )));
                }
            }
            StatusCode::OK => {
                staged.restart()?;
                if let Some(size) = response.content_length().filter(|size| *size != self.size) {
                    return Err(self.wrong_size(size).into());
                }
            }
            StatusCode::RANGE_NOT_SATISFIABLE if staged.bytes > 0 => {
                return Err(self.wrong_size(staged.bytes).into());
            }
            status => return Err(transfer::refused(status)),
        }
        while let Some(chunk) = response.chunk().await.map_err(transfer::unreachable)? {
            staged.append(&chunk)?;
        }
        if staged.bytes < self.size {
            // Without a length, a connection that broke can look like the end.
            return Err(Attempt::Retry(self.wrong_size(staged.bytes)));
        }
        Ok(())
    }

    fn wrong_size(&self, received: u64) -> crate::PlatformError {
        failure(
            transfer::CONTENT,
            format!(
                "storage has {received} bytes, but {} were expected",
                self.size
            ),
        )
    }

    fn exists(&self) -> crate::PlatformError {
        failure(
            transfer::EXISTS,
            format!("another file already exists at {}", self.target.display()),
        )
    }

    /// Gives `file` the owner, group and permissions of the file it replaces.
    #[cfg(unix)]
    fn take_over(&self, previous: &std::fs::Metadata, file: &File) -> PlatformResult<()> {
        use std::os::unix::fs::{fchown, MetadataExt as _, PermissionsExt as _};
        let failed =
            |error: std::io::Error| io_failure(&self.shown("keep the owner and mode of"), &error);
        let staged = file.metadata().map_err(failed)?;
        let changed = |old: u32, new: u32| (old != new).then_some(old);
        let user = changed(previous.uid(), staged.uid());
        let group = changed(previous.gid(), staged.gid());
        if user.is_some() || group.is_some() {
            fchown(file, user, group).map_err(failed)?;
        }
        // Last: a replaced script stays executable, a private file private.
        file.set_permissions(std::fs::Permissions::from_mode(mode(previous)))
            .map_err(failed)
    }

    fn shown(&self, action: &str) -> String {
        format!("{action} {}", self.target.display())
    }
}

/// The content on its way in. Dropping it removes the file unless it was
/// published.
struct Staged<'a> {
    fetch: &'a FileFetch,
    path: PathBuf,
    /// Closed before the file is renamed or removed.
    file: Option<File>,
    hash: Sha256,
    bytes: u64,
}

impl<'a> Staged<'a> {
    fn create(path: PathBuf, target: &Path, fetch: &'a FileFetch) -> PlatformResult<Self> {
        let failed = |error: &std::io::Error| io_failure(&fetch.shown("write"), error);
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(failed(&error)),
        }
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        if let Ok(previous) = target.symlink_metadata() {
            use std::os::unix::fs::OpenOptionsExt as _;
            // New content of a private file is private from its first byte.
            options.mode(mode(&previous));
        }
        #[cfg(not(unix))]
        let _ = target;
        let file = options.open(&path).map_err(|error| failed(&error))?;
        let staged = Self {
            fetch,
            path,
            file: Some(file),
            hash: Sha256::new(),
            bytes: 0,
        };
        // A disk without room is known before anything is downloaded.
        if let Some(file) = &staged.file {
            reserve(file, fetch.size).map_err(|error| failed(&error))?;
            // So is a file whose owner cannot be kept.
            #[cfg(unix)]
            if let Some(previous) = target.symlink_metadata().ok().filter(|_| fetch.replace) {
                fetch.take_over(&previous, file)?;
            }
        }
        Ok(staged)
    }

    fn file(&mut self) -> &mut File {
        self.file.as_mut().expect("open until published")
    }

    fn append(&mut self, chunk: &[u8]) -> PlatformResult<()> {
        let bytes = self.bytes + chunk.len() as u64;
        if bytes > self.fetch.size {
            return Err(self.fetch.wrong_size(bytes));
        }
        self.file()
            .write_all(chunk)
            .map_err(|error| io_failure(&self.fetch.shown("write"), &error))?;
        self.hash.update(chunk);
        self.bytes = bytes;
        self.fetch.transfer.set_bytes(bytes);
        Ok(())
    }

    fn restart(&mut self) -> PlatformResult<()> {
        self.file()
            .seek(SeekFrom::Start(0))
            .map_err(|error| io_failure(&self.fetch.shown("write"), &error))?;
        self.hash.reset();
        self.bytes = 0;
        self.fetch.transfer.set_bytes(0);
        Ok(())
    }

    /// Verifies the content and gives it the target's name.
    fn publish(mut self, target: &Path) -> PlatformResult<FileFetchOutcome> {
        let fetch = self.fetch;
        if self.hash.finalize_reset()[..] != fetch.sha256 {
            return Err(failure(
                transfer::CONTENT,
                "the SHA-256 of the received content is not the expected one",
            ));
        }
        let failed = |error: &std::io::Error| io_failure(&fetch.shown("write"), error);
        let previous = target.symlink_metadata().ok();
        let file = self.file.take().expect("open until published");
        #[cfg(unix)]
        if let Some(previous) = previous.as_ref().filter(|_| fetch.replace) {
            fetch.take_over(previous, &file)?;
        }
        // Before the rename, so a power cut cannot leave the name on content
        // that never reached the disk.
        file.sync_all().map_err(|error| failed(&error))?;
        drop(file);
        if !fetch.transfer.publish() {
            return Err(transfer::cancelled());
        }
        if fetch.replace {
            // Never put a file in the place of something that is not one.
            if previous.as_ref().is_some_and(|found| !found.is_file()) {
                return Err(failure(
                    transfer::NOT_A_FILE,
                    format!(
                        "{} exists and is not a regular file",
                        fetch.target.display()
                    ),
                ));
            }
            patiently(|| std::fs::rename(&self.path, target)).map_err(|error| {
                // Windows reports a file in use as access denied as well.
                let error = held_open(target).unwrap_or(error);
                io_failure(&fetch.shown("replace"), &error)
            })?;
        } else {
            patiently(|| rename_new(&self.path, target)).map_err(|error| {
                if error.kind() == ErrorKind::AlreadyExists {
                    fetch.exists()
                } else {
                    failed(&error)
                }
            })?;
        }
        Ok(if fetch.replace && previous.is_some() {
            FileFetchOutcome::Replaced
        } else {
            FileFetchOutcome::Created
        })
    }
}

impl Drop for Staged<'_> {
    fn drop(&mut self) {
        drop(self.file.take());
        // Published content no longer has this name.
        match patiently(|| std::fs::remove_file(&self.path)) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => tracing::warn!(%error, "could not remove an unfinished file fetch"),
        }
    }
}

/// The permissions a file that replaces `previous` takes over, never setuid bits.
#[cfg(unix)]
fn mode(previous: &std::fs::Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt as _;
    previous.permissions().mode() & 0o777
}

/// Repeats `action` for a moment while Windows refuses it because a virus
/// scanner or an indexer is reading the file that was just written.
fn patiently(action: impl Fn() -> std::io::Result<()>) -> std::io::Result<()> {
    let mut wait = Duration::from_millis(25);
    loop {
        match action() {
            Err(error)
                if cfg!(windows)
                    && wait < Duration::from_secs(1)
                    && (error.kind() == ErrorKind::PermissionDenied
                        || error.raw_os_error().is_some_and(transfer::is_locked)) =>
            {
                std::thread::sleep(wait);
                wait *= 2;
            }
            result => return result,
        }
    }
}

/// The error replacing `target` would fail with because another program holds
/// it open. Only Windows refuses that.
#[cfg(windows)]
fn held_open(target: &Path) -> Option<std::io::Error> {
    use std::os::windows::fs::OpenOptionsExt as _;
    const DELETE: u32 = 0x0001_0000;
    OpenOptions::new()
        .access_mode(DELETE)
        .open(target)
        .err()
        .filter(|error| error.raw_os_error().is_some_and(transfer::is_locked))
}

#[cfg(not(windows))]
fn held_open(_target: &Path) -> Option<std::io::Error> {
    None
}

/// Reserves room for the content where the filesystem can.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn reserve(file: &File, size: u64) -> std::io::Result<()> {
    use rustix::fs::{fallocate, FallocateFlags};
    use rustix::io::Errno;
    if size == 0 {
        return Ok(());
    }
    match fallocate(file, FallocateFlags::empty(), 0, size) {
        Err(error @ (Errno::NOSPC | Errno::DQUOT)) => Err(error.into()),
        // Not every filesystem can.
        _ => Ok(()),
    }
}

/// Windows allocates the length it is given.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn reserve(file: &File, size: u64) -> std::io::Result<()> {
    file.set_len(size)
}

/// Renames `from` to `to`, failing with `AlreadyExists` if `to` exists.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn rename_new(from: &Path, to: &Path) -> std::io::Result<()> {
    use rustix::fs::{renameat_with, RenameFlags, CWD};
    use rustix::io::Errno;
    match renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE) {
        // A filesystem without that rename may still refuse to link over a file.
        Err(Errno::INVAL | Errno::NOSYS | Errno::NOTSUP) => {
            std::fs::hard_link(from, to)?;
            std::fs::remove_file(from)
        }
        result => Ok(result?),
    }
}

#[cfg(windows)]
fn rename_new(from: &Path, to: &Path) -> std::io::Result<()> {
    opengeni_agent_windows_ffi::rename_new(from, to)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn rename_new(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::hard_link(from, to)?;
    std::fs::remove_file(from)
}

/// `ErrorKind::NotADirectory` needs Rust 1.83; the agent supports 1.82.
fn is_not_a_directory(error: &std::io::Error) -> bool {
    #[cfg(unix)]
    let raw = nix::errno::Errno::ENOTDIR as i32;
    #[cfg(not(unix))]
    let raw = 267; // ERROR_DIRECTORY
    error.raw_os_error() == Some(raw)
}

/// Whether the system takes `name` as it is written. Windows would otherwise
/// drop a trailing dot, or write to a device or a hidden stream.
fn valid_name(name: &std::ffi::OsStr) -> bool {
    !cfg!(windows) || valid_windows_name(&name.to_string_lossy())
}

fn valid_windows_name(name: &str) -> bool {
    const DEVICES: [&str; 4] = ["CON", "PRN", "AUX", "NUL"];
    let stem = name.split('.').next().unwrap_or_default().trim_end();
    let stem = stem.to_ascii_uppercase();
    let numbered_device = ["COM", "LPT"].iter().any(|device| {
        stem.strip_prefix(device)
            .is_some_and(|number| matches!(number.as_bytes(), [b'1'..=b'9']))
    });
    !name.ends_with(['.', ' '])
        && !name.contains(|c: char| c.is_control() || r#"<>:"/\|?*"#.contains(c))
        && !DEVICES.contains(&stem.as_str())
        && !numbered_device
}

fn range_start(response: &reqwest::Response) -> Option<u64> {
    let range = response.headers().get(CONTENT_RANGE)?.to_str().ok()?;
    range
        .strip_prefix("bytes ")?
        .split('-')
        .next()?
        .parse()
        .ok()
}

#[cfg(test)]
mod tests;
