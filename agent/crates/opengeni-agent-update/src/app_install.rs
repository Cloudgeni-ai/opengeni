//! The filesystem side of a whole-app update, independent of how a bundle is
//! verified: the update lock, the staging directory beside the installed app,
//! the exchange/commit/rollback transaction, and the removal of the copies
//! earlier attempts left beside the app.
//!
//! Every copy an update writes lives in a `.opengeni-app-update-*` directory
//! next to the installed app (the exchange needs both on one volume), and each
//! is a complete application of hundreds of MB. A copy is needed only while a
//! transaction is unsettled: once an update settles, or a later start finds
//! the installed app healthy, every copy is garbage. [`sweep_locked`] removes
//! them, keeping at most one complete copy while the installed app does not
//! verify, and never deciding what is good when nothing verifies.

use std::fs::{self, File};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use rustix::fd::OwnedFd;
use rustix::fs::{flock, renameat_with, FlockOperation, RenameFlags, CWD};

use crate::{UpdateError, UpdateResult};

/// Prefix of the staging directory each update attempt creates beside the app.
pub(crate) const STAGE_PREFIX: &str = ".opengeni-app-update-";
/// The application directory inside the signed archive and inside a staging
/// directory.
pub(crate) const APP_DIR_NAME: &str = "OpenGeni Agent.app";

/// What a cleanup of the copies earlier app updates left behind did.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct AppUpdateCleanup {
    /// Copies removed.
    pub removed: usize,
    /// Disk space those copies occupied, in bytes.
    pub freed_bytes: u64,
    /// The one complete copy kept to recover from, because the installed app
    /// does not verify as the release this agent runs.
    pub kept: Option<PathBuf>,
    /// Copies left alone because neither the installed app nor any copy
    /// verifies, so nothing shows which one is good.
    pub undecided: usize,
    /// Installer backups left alone because the installer that made them is
    /// still running.
    pub in_use: usize,
    /// Copies that could not be removed, with the reason.
    pub failures: Vec<String>,
    /// Whether any failure concerns an update's own staging copy. A new
    /// attempt would add another one that likely cannot be removed either.
    pub staging_failures: bool,
}

impl AppUpdateCleanup {
    /// Logs what was done; failures as warnings.
    pub(crate) fn log(&self, when: &str) {
        if self.removed > 0 {
            tracing::info!(
                when,
                removed = self.removed,
                freed_bytes = self.freed_bytes,
                "removed copies earlier app updates left beside the app"
            );
        }
        if let Some(kept) = &self.kept {
            tracing::warn!(when, path = %kept.display(), "the installed app does not verify; kept one complete copy to recover from");
        }
        if self.undecided > 0 {
            tracing::warn!(
                when,
                copies = self.undecided,
                "neither the installed app nor any earlier update copy verifies; left them all in place"
            );
        }
        if self.in_use > 0 {
            tracing::info!(
                when,
                copies = self.in_use,
                "left installer backups of a still running installer"
            );
        }
        for failure in &self.failures {
            tracing::warn!(when, %failure, "could not remove a copy an earlier app update left");
        }
    }
}

/// How bundles are unpacked and verified, and the two filesystem operations
/// tests need to make fail. macOS checks code signatures (`app_bundle.rs`).
pub(crate) trait BundleOps {
    /// The signing team of the installed app; an error when it does not verify.
    fn installed_team(&self, app: &Path) -> UpdateResult<String>;
    /// Unpacks the authenticated archive into `into`.
    fn extract(&self, archive: &Path, into: &Path) -> UpdateResult<()>;
    /// The executable digest of a candidate signed by `team` at exactly
    /// `version`; an error otherwise.
    fn verify_candidate(&self, app: &Path, team: &str, version: &str) -> UpdateResult<String>;
    /// Whether the installed app verifies as the release this process runs.
    fn installed_is_running_release(&self, app: &Path) -> bool;
    /// Whether `app` is a complete application that verifies, of any version.
    fn is_complete_app(&self, app: &Path) -> bool;

    /// Atomically swaps two directories; failure leaves both in place.
    fn exchange(&self, a: &Path, b: &Path) -> UpdateResult<()> {
        // macOS renameatx_np(RENAME_SWAP), Linux renameat2(RENAME_EXCHANGE):
        // neither pathname ever disappears. No two-rename crash gap.
        renameat_with(CWD, a, CWD, b, RenameFlags::EXCHANGE)
            .map_err(|error| UpdateError::io(a.display().to_string(), error.into()))
    }

    /// Removes a directory tree without following symbolic links.
    fn remove_tree(&self, path: &Path) -> std::io::Result<()> {
        remove_tree(path)
    }
}

fn invalid(message: impl Into<String>) -> UpdateError {
    UpdateError::HealthCheck(message.into())
}

fn io(path: &Path, error: std::io::Error) -> UpdateError {
    UpdateError::io(path.display().to_string(), error)
}

/// The advisory lock every update and cleanup of one installed app holds.
/// Updaters since whole-app updates began use this same file.
pub(crate) struct UpdateLock {
    fd: OwnedFd,
}

impl Drop for UpdateLock {
    /// Closing `fd` alone is not enough: a process another thread is starting
    /// holds a copy of it until it execs, and the lock lasts as long as any
    /// copy. Unlocking releases it for all of them.
    fn drop(&mut self) {
        let _ = flock(&self.fd, FlockOperation::Unlock);
    }
}

/// Takes the app's update lock, or `None` while another process (or another
/// attempt in this one) holds it.
pub(crate) fn try_lock(app: &Path) -> UpdateResult<Option<UpdateLock>> {
    let parent = app
        .parent()
        .ok_or_else(|| invalid("application has no parent"))?;
    let name = app
        .file_name()
        .ok_or_else(|| invalid("application has no name"))?;
    let lock_path = parent.join(format!(".{}.update.lock", name.to_string_lossy()));
    let fd = rustix::fs::open(
        &lock_path,
        rustix::fs::OFlags::CREATE
            | rustix::fs::OFlags::RDWR
            | rustix::fs::OFlags::NOFOLLOW
            | rustix::fs::OFlags::CLOEXEC,
        rustix::fs::Mode::RUSR | rustix::fs::Mode::WUSR,
    )
    .map_err(|error| io(&lock_path, error.into()))?;
    match flock(&fd, FlockOperation::NonBlockingLockExclusive) {
        Ok(()) => Ok(Some(UpdateLock { fd })),
        Err(rustix::io::Errno::WOULDBLOCK) => Ok(None),
        Err(error) => Err(io(&lock_path, error.into())),
    }
}

/// How an exchange-and-commit transaction ended.
pub(crate) enum Transaction {
    /// The new app is installed and its receipt committed.
    Committed(String),
    /// The exchange itself failed, which leaves both directories as they
    /// were: the installed app is untouched.
    NotExchanged(UpdateError),
    /// The commit failed and the old app is back in place.
    RolledBack(UpdateError),
    /// The commit failed and so did the rollback: the staging directory now
    /// holds the previous app, the only copy to recover from.
    Unsettled(UpdateError),
}

pub(crate) fn exchange_and_commit(
    ops: &impl BundleOps,
    installed: &Path,
    staged: &Path,
    commit: impl FnOnce() -> UpdateResult<String>,
) -> Transaction {
    if let Err(error) = ops.exchange(installed, staged) {
        return Transaction::NotExchanged(error);
    }
    match commit() {
        Ok(hash) => Transaction::Committed(hash),
        Err(error) => match ops.exchange(installed, staged) {
            Ok(()) => Transaction::RolledBack(UpdateError::AppRolledBack(error.to_string())),
            // Leave BOTH whole bundles for recovery.
            Err(rollback) => Transaction::Unsettled(invalid(format!(
                "{error}; whole-app rollback failed: {rollback}; retained at {}",
                staged.display()
            ))),
        },
    }
}

/// Installs the verified archive as the complete app at `app` (a canonical
/// path), under the update lock. Copies earlier attempts left are removed
/// first; when one of them cannot be removed the attempt stops before adding
/// another. Whatever this attempt stages is removed once the transaction
/// settles; only an unsettled one keeps its copy.
pub(crate) fn apply_with(
    ops: &impl BundleOps,
    app: &Path,
    verified_zip: &[u8],
    version: &str,
    commit: impl FnOnce(&str) -> UpdateResult<()>,
) -> UpdateResult<String> {
    let parent = app
        .parent()
        .ok_or_else(|| invalid("application has no parent"))?;
    let _lock =
        try_lock(app)?.ok_or_else(|| invalid("another application update is already running"))?;
    let cleanup = sweep_locked(ops, app);
    cleanup.log("before an app update");
    if cleanup.staging_failures {
        return Err(UpdateError::AppCleanup(cleanup.failures.join("; ")));
    }
    let team = ops.installed_team(app)?;
    let stage = tempfile::Builder::new()
        .prefix(STAGE_PREFIX)
        .tempdir_in(parent)
        .map_err(|error| io(parent, error))?;
    let zip = stage.path().join("verified.zip");
    let mut file = File::create(&zip).map_err(|error| io(&zip, error))?;
    file.write_all(verified_zip)
        .and_then(|()| file.sync_all())
        .map_err(|error| io(&zip, error))?;
    drop(file);
    ops.extract(&zip, stage.path())?;
    fs::remove_file(&zip).map_err(|error| io(&zip, error))?;
    let staged = stage.path().join(APP_DIR_NAME);
    let expected_hash = ops.verify_candidate(&staged, &team, version)?;
    // Stop RAII cleanup BEFORE exchange. A crash or panic from here on must
    // retain the old complete app, not delete the only recovery copy; the
    // next start's sweep removes it once the installed app verifies.
    let recovery_dir = stage.keep();
    let transaction = exchange_and_commit(ops, app, &staged, || {
        let actual_hash = ops.verify_candidate(app, &team, version)?;
        if actual_hash != expected_hash {
            return Err(invalid("installed application changed during update"));
        }
        commit(&actual_hash)?;
        Ok(actual_hash)
    });
    let (result, settled) = match transaction {
        Transaction::Committed(hash) => (Ok(hash), true),
        // A failed exchange leaves only the candidate in the staging copy; a
        // confirmed rollback leaves the failed candidate there and the old
        // app installed again. Either way nothing needs the copy.
        Transaction::NotExchanged(error) | Transaction::RolledBack(error) => (Err(error), true),
        Transaction::Unsettled(error) => (Err(error), false),
    };
    if settled {
        if let Err(error) = ops.remove_tree(&recovery_dir) {
            // The next start, or the next attempt, removes it again.
            tracing::warn!(%error, path = %recovery_dir.display(), "app transaction settled; could not remove its staging copy");
        }
    } else {
        tracing::warn!(path = %recovery_dir.display(), "app transaction unsettled; kept the previous app to recover from");
    }
    result
}

#[derive(Debug)]
enum LeftoverKind {
    /// An update's staging directory; the app inside it is [`APP_DIR_NAME`].
    Staging,
    /// `install.sh` moves the installed app aside to `.<App>.bak.<pid>` while
    /// it swaps in a new one, and removes it afterwards unless interrupted.
    InstallerBackup(i32),
}

#[derive(Debug)]
struct Leftover {
    path: PathBuf,
    kind: LeftoverKind,
    modified: Option<SystemTime>,
}

impl Leftover {
    fn app(&self) -> PathBuf {
        match self.kind {
            LeftoverKind::Staging => self.path.join(APP_DIR_NAME),
            LeftoverKind::InstallerBackup(_) => self.path.clone(),
        }
    }

    /// An installer backup whose installer may still be running: it may still
    /// move the backup back into place.
    fn in_use(&self) -> bool {
        match self.kind {
            LeftoverKind::Staging => false,
            LeftoverKind::InstallerBackup(pid) => {
                rustix::process::Pid::from_raw(pid).is_some_and(|pid| {
                    !matches!(
                        rustix::process::test_kill_process(pid),
                        Err(rustix::io::Errno::SRCH)
                    )
                })
            }
        }
    }
}

fn installer_backup_pid(name: &str, app_name: &str) -> Option<i32> {
    let pid = name
        .strip_prefix('.')?
        .strip_prefix(app_name)?
        .strip_prefix(".bak.")?;
    if pid.is_empty() || !pid.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    pid.parse().ok()
}

/// Real directories (never symbolic links) beside the app that only an update
/// or the installer creates there.
fn find_leftovers(parent: &Path, app_name: &str) -> std::io::Result<Vec<Leftover>> {
    let mut leftovers = Vec::new();
    for entry in fs::read_dir(parent)? {
        let entry = entry?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let kind = if name.starts_with(STAGE_PREFIX) {
            LeftoverKind::Staging
        } else if let Some(pid) = installer_backup_pid(&name, app_name) {
            LeftoverKind::InstallerBackup(pid)
        } else {
            continue;
        };
        // DirEntry metadata does not follow symbolic links.
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if !metadata.file_type().is_dir() {
            continue;
        }
        leftovers.push(Leftover {
            path: entry.path(),
            kind,
            modified: metadata.modified().ok(),
        });
    }
    Ok(leftovers)
}

/// Removes the copies earlier updates (and interrupted installers) left beside
/// `app`, a canonical path. The caller holds the update lock, so no update
/// that could still need one is running.
///
/// - The installed app verifies as the running release: every copy is
///   garbage and all are removed.
/// - It does not: the newest copy holding a complete verified app is kept to
///   recover from, and the rest are removed.
/// - Neither it nor any copy verifies: nothing is removed, since nothing
///   shows which copy is good.
///
/// Verification runs only when there is something to clean.
pub(crate) fn sweep_locked(ops: &impl BundleOps, app: &Path) -> AppUpdateCleanup {
    let mut report = AppUpdateCleanup::default();
    let (Some(parent), Some(app_name)) = (app.parent(), app.file_name().and_then(|n| n.to_str()))
    else {
        return report;
    };
    let mut leftovers = match find_leftovers(parent, app_name) {
        Ok(leftovers) => leftovers,
        Err(error) => {
            report
                .failures
                .push(format!("{}: cannot list: {error}", parent.display()));
            return report;
        }
    };
    // A symlinked install can resolve into a copy: never remove that one.
    leftovers.retain(|leftover| !app.starts_with(&leftover.path));
    if leftovers.is_empty() {
        return report;
    }
    // Newest first: the most recent transaction's copy holds the most recently
    // installed app.
    leftovers.sort_by(|a, b| b.modified.cmp(&a.modified).then(b.path.cmp(&a.path)));
    let keep = if ops.installed_is_running_release(app) {
        None
    } else if let Some(index) = leftovers
        .iter()
        .position(|leftover| ops.is_complete_app(&leftover.app()))
    {
        Some(index)
    } else {
        report.undecided = leftovers.len();
        return report;
    };
    for (index, leftover) in leftovers.iter().enumerate() {
        if Some(index) == keep {
            report.kept = Some(leftover.path.clone());
            continue;
        }
        if leftover.in_use() {
            report.in_use += 1;
            continue;
        }
        let bytes = disk_usage(&leftover.path);
        match ops.remove_tree(&leftover.path) {
            Ok(()) => {
                report.removed += 1;
                report.freed_bytes = report.freed_bytes.saturating_add(bytes);
            }
            Err(error) => {
                report
                    .failures
                    .push(format!("{}: {error}", leftover.path.display()));
                report.staging_failures |= matches!(leftover.kind, LeftoverKind::Staging);
            }
        }
    }
    report
}

/// Disk space a tree occupies, without following symbolic links. Entries that
/// cannot be read count as nothing.
fn disk_usage(root: &Path) -> u64 {
    use std::os::unix::fs::MetadataExt as _;
    let mut total = 0_u64;
    let mut pending = vec![root.to_path_buf()];
    while let Some(path) = pending.pop() {
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        total = total.saturating_add(metadata.blocks().saturating_mul(512));
        if metadata.file_type().is_dir() {
            if let Ok(entries) = fs::read_dir(&path) {
                pending.extend(entries.flatten().map(|entry| entry.path()));
            }
        }
    }
    total
}

/// `remove_dir_all`, retried once after making every directory in the tree
/// writable by its owner (a read-only directory refuses removal of its
/// entries). Symbolic links are removed, never followed.
pub(crate) fn remove_tree(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt as _;
    let Err(first) = fs::remove_dir_all(path) else {
        return Ok(());
    };
    if first.kind() == std::io::ErrorKind::NotFound {
        return Ok(());
    }
    let mut pending = vec![path.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let Ok(metadata) = fs::symlink_metadata(&dir) else {
            continue;
        };
        if !metadata.file_type().is_dir() {
            continue;
        }
        let mode = metadata.permissions().mode();
        if mode & 0o700 != 0o700 {
            let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(mode | 0o700));
        }
        if let Ok(entries) = fs::read_dir(&dir) {
            pending.extend(entries.flatten().map(|entry| entry.path()));
        }
    }
    match fs::remove_dir_all(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::time::Duration;

    /// A fake bundle: `Contents/version` names its version, and a `seal`
    /// file reading `ok` makes it verify. The "archive" is the version text.
    struct Fake {
        running: String,
        exchanges: Cell<usize>,
        fail_exchange: Option<usize>,
        undeletable: Option<PathBuf>,
        extract_hook: Option<Box<dyn Fn()>>,
    }

    impl Fake {
        fn running(version: &str) -> Self {
            Self {
                running: version.to_owned(),
                exchanges: Cell::new(0),
                fail_exchange: None,
                undeletable: None,
                extract_hook: None,
            }
        }
    }

    fn sealed(app: &Path) -> bool {
        fs::read_to_string(app.join("seal")).is_ok_and(|seal| seal == "ok")
    }

    fn version_of(app: &Path) -> Option<String> {
        fs::read_to_string(app.join("Contents/version")).ok()
    }

    impl BundleOps for Fake {
        fn installed_team(&self, app: &Path) -> UpdateResult<String> {
            sealed(app)
                .then(|| "TEAM".to_owned())
                .ok_or_else(|| invalid("installed app does not verify"))
        }
        fn extract(&self, archive: &Path, into: &Path) -> UpdateResult<()> {
            if let Some(hook) = &self.extract_hook {
                hook();
            }
            let version = fs::read_to_string(archive).unwrap();
            make_app(&into.join(APP_DIR_NAME), &version, true);
            Ok(())
        }
        fn verify_candidate(&self, app: &Path, team: &str, version: &str) -> UpdateResult<String> {
            if team == "TEAM" && sealed(app) && version_of(app).as_deref() == Some(version) {
                Ok(format!("hash-{version}"))
            } else {
                Err(invalid("candidate does not verify"))
            }
        }
        fn installed_is_running_release(&self, app: &Path) -> bool {
            sealed(app) && version_of(app).as_deref() == Some(self.running.as_str())
        }
        fn is_complete_app(&self, app: &Path) -> bool {
            sealed(app)
        }
        fn exchange(&self, a: &Path, b: &Path) -> UpdateResult<()> {
            let call = self.exchanges.get() + 1;
            self.exchanges.set(call);
            if self.fail_exchange == Some(call) {
                return Err(invalid("exchange refused"));
            }
            renameat_with(CWD, a, CWD, b, RenameFlags::EXCHANGE)
                .map_err(|error| UpdateError::io(a.display().to_string(), error.into()))
        }
        fn remove_tree(&self, path: &Path) -> std::io::Result<()> {
            if self.undeletable.as_deref() == Some(path) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "operation not permitted",
                ));
            }
            remove_tree(path)
        }
    }

    fn make_app(app: &Path, version: &str, seal: bool) {
        fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        fs::write(app.join("Contents/version"), version).unwrap();
        // Some bulk, so freed space is measurable.
        fs::write(
            app.join("Contents/MacOS/opengeni-agent"),
            vec![7_u8; 64 * 1024],
        )
        .unwrap();
        if seal {
            fs::write(app.join("seal"), "ok").unwrap();
        }
    }

    struct Install {
        _dir: tempfile::TempDir,
        parent: PathBuf,
        app: PathBuf,
    }

    fn install(version: &str) -> Install {
        let dir = tempfile::tempdir().unwrap();
        let parent = fs::canonicalize(dir.path()).unwrap();
        let app = parent.join(APP_DIR_NAME);
        make_app(&app, version, true);
        Install {
            _dir: dir,
            parent,
            app,
        }
    }

    /// Entries beside the app other than the app and its lock file.
    fn beside(install: &Install) -> Vec<String> {
        let lock = format!(".{APP_DIR_NAME}.update.lock");
        let mut names: Vec<String> = fs::read_dir(&install.parent)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name != APP_DIR_NAME && *name != lock)
            .collect();
        names.sort();
        names
    }

    fn staging_copies(install: &Install) -> Vec<PathBuf> {
        beside(install)
            .into_iter()
            .filter(|name| name.starts_with(STAGE_PREFIX))
            .map(|name| install.parent.join(name))
            .collect()
    }

    /// A copy an earlier attempt left, holding `version` (sealed or partial).
    fn leftover(install: &Install, suffix: &str, version: &str, complete: bool) -> PathBuf {
        let dir = install.parent.join(format!("{STAGE_PREFIX}{suffix}"));
        make_app(&dir.join(APP_DIR_NAME), version, complete);
        dir
    }

    fn age(path: &Path, seconds_ago: u64) {
        let when = SystemTime::now() - Duration::from_secs(seconds_ago);
        File::open(path).unwrap().set_modified(when).unwrap();
    }

    fn sweep(ops: &Fake, install: &Install) -> AppUpdateCleanup {
        let _lock = try_lock(&install.app).unwrap().expect("lock is free");
        sweep_locked(ops, &install.app)
    }

    #[test]
    fn a_successful_update_leaves_nothing_beside_the_app() {
        let install = install("1.0.0");
        let committed = Cell::new(false);
        let hash = apply_with(
            &Fake::running("1.0.0"),
            &install.app,
            b"2.0.0",
            "2.0.0",
            |hash| {
                assert_eq!(hash, "hash-2.0.0");
                committed.set(true);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(hash, "hash-2.0.0");
        assert!(committed.get());
        assert_eq!(version_of(&install.app).as_deref(), Some("2.0.0"));
        assert_eq!(beside(&install), Vec::<String>::new());
    }

    #[test]
    fn a_confirmed_rollback_leaves_nothing_beside_the_app() {
        let install = install("1.0.0");
        let error = apply_with(
            &Fake::running("1.0.0"),
            &install.app,
            b"2.0.0",
            "2.0.0",
            |_| Err(invalid("receipt disk full")),
        )
        .unwrap_err();
        assert!(matches!(error, UpdateError::AppRolledBack(_)), "{error}");
        assert_eq!(version_of(&install.app).as_deref(), Some("1.0.0"));
        assert_eq!(beside(&install), Vec::<String>::new());
    }

    #[test]
    fn a_failed_exchange_leaves_nothing_beside_the_app() {
        let install = install("1.0.0");
        let ops = Fake {
            fail_exchange: Some(1),
            ..Fake::running("1.0.0")
        };
        let error = apply_with(&ops, &install.app, b"2.0.0", "2.0.0", |_| {
            panic!("must not commit")
        })
        .unwrap_err();
        assert!(error.to_string().contains("exchange refused"), "{error}");
        assert_eq!(version_of(&install.app).as_deref(), Some("1.0.0"));
        assert_eq!(beside(&install), Vec::<String>::new());
    }

    #[test]
    fn a_candidate_that_does_not_verify_leaves_nothing_beside_the_app() {
        let install = install("1.0.0");
        let error = apply_with(
            &Fake::running("1.0.0"),
            &install.app,
            b"2.0.0",
            "3.0.0",
            |_| panic!("must not commit"),
        )
        .unwrap_err();
        assert!(error.to_string().contains("does not verify"), "{error}");
        assert_eq!(version_of(&install.app).as_deref(), Some("1.0.0"));
        assert_eq!(beside(&install), Vec::<String>::new());
    }

    #[test]
    fn an_unsettled_failure_keeps_exactly_one_recovery_copy_until_a_healthy_start() {
        let install = install("1.0.0");
        // The rollback exchange fails too: the new app stays installed and the
        // staging copy now holds the previous one.
        let ops = Fake {
            fail_exchange: Some(2),
            ..Fake::running("1.0.0")
        };
        let error = apply_with(&ops, &install.app, b"2.0.0", "2.0.0", |_| {
            Err(invalid("receipt disk full"))
        })
        .unwrap_err();
        assert!(!matches!(error, UpdateError::AppRolledBack(_)), "{error}");
        assert!(error.to_string().contains("rollback failed"), "{error}");
        let copies = staging_copies(&install);
        assert_eq!(copies.len(), 1, "{copies:?}");
        let recovery = copies[0].join(APP_DIR_NAME);
        assert_eq!(version_of(&recovery).as_deref(), Some("1.0.0"));
        assert!(sealed(&recovery));

        // Still running the previous release, the installed app does not verify
        // as that release: the one recovery copy stays.
        let report = sweep(&Fake::running("1.0.0"), &install);
        assert_eq!(report.kept.as_deref(), Some(copies[0].as_path()));
        assert_eq!(report.removed, 0);
        assert_eq!(staging_copies(&install), copies);

        // A later start runs the installed release and finds it healthy.
        let report = sweep(&Fake::running("2.0.0"), &install);
        assert_eq!(report.removed, 1);
        assert!(report.freed_bytes >= 64 * 1024, "{report:?}");
        assert_eq!(report.kept, None);
        assert_eq!(report.failures, Vec::<String>::new());
        assert_eq!(beside(&install), Vec::<String>::new());
    }

    #[test]
    fn many_old_leftovers_are_swept_and_nothing_else_is_touched() {
        let install = install("1.0.31");
        let mut expected = 0;
        for n in 0..28 {
            leftover(&install, &format!("old{n:02}"), &format!("1.0.{n}"), true);
            expected += 1;
        }
        // Interrupted attempts: a partial extraction, a lone archive and an
        // empty staging directory.
        leftover(&install, "partial", "1.0.31", false);
        let zip_only = install.parent.join(format!("{STAGE_PREFIX}ziponly"));
        fs::create_dir(&zip_only).unwrap();
        fs::write(zip_only.join("verified.zip"), vec![1_u8; 32 * 1024]).unwrap();
        fs::create_dir(install.parent.join(format!("{STAGE_PREFIX}empty"))).unwrap();
        expected += 3;
        // An interrupted installer's backup, from an installer long gone.
        let backup = install
            .parent
            .join(format!(".{APP_DIR_NAME}.bak.{}", i32::MAX));
        make_app(&backup, "1.0.30", true);
        expected += 1;
        // Not ours: another app, a file and a link that only look alike.
        let other = install.parent.join("Other.app");
        make_app(&other, "9", true);
        fs::write(install.parent.join(format!("{STAGE_PREFIX}file")), "x").unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        make_app(&elsewhere.path().join(APP_DIR_NAME), "1.0.0", true);
        std::os::unix::fs::symlink(
            elsewhere.path(),
            install.parent.join(format!("{STAGE_PREFIX}link")),
        )
        .unwrap();
        let named_like_backup = install.parent.join(format!(".{APP_DIR_NAME}.bak.x1"));
        fs::create_dir(&named_like_backup).unwrap();

        let report = sweep(&Fake::running("1.0.31"), &install);
        assert_eq!(report.removed, expected, "{report:?}");
        assert!(report.freed_bytes >= 29 * 64 * 1024, "{report:?}");
        assert_eq!(report.failures, Vec::<String>::new());
        assert_eq!(
            beside(&install),
            vec![
                format!(".{APP_DIR_NAME}.bak.x1"),
                format!("{STAGE_PREFIX}file"),
                format!("{STAGE_PREFIX}link"),
                "Other.app".to_owned(),
            ]
        );
        assert!(sealed(&elsewhere.path().join(APP_DIR_NAME)));
        assert!(sealed(&install.app));
    }

    #[test]
    fn the_only_good_copy_is_never_deleted() {
        // The installed app is broken: the one complete copy is kept even
        // though newer partial ones exist, and only those are removed.
        let install = install("2.0.0");
        fs::remove_file(install.app.join("seal")).unwrap();
        let good = leftover(&install, "good", "1.0.0", true);
        age(&good, 3_600);
        let partial = leftover(&install, "partial", "2.0.0", false);
        age(&partial, 60);
        fs::create_dir(install.parent.join(format!("{STAGE_PREFIX}empty"))).unwrap();
        let report = sweep(&Fake::running("2.0.0"), &install);
        assert_eq!(report.kept.as_deref(), Some(good.as_path()));
        assert_eq!(report.removed, 2);
        assert_eq!(staging_copies(&install), vec![good.clone()]);
        assert!(sealed(&good.join(APP_DIR_NAME)));

        // The installed app is gone altogether: the copy is all there is.
        fs::remove_dir_all(&install.app).unwrap();
        let report = sweep(&Fake::running("2.0.0"), &install);
        assert_eq!(report.kept.as_deref(), Some(good.as_path()));
        assert_eq!(report.removed, 0);
        assert!(sealed(&good.join(APP_DIR_NAME)));
    }

    #[test]
    fn with_nothing_verified_nothing_is_removed() {
        let install = install("2.0.0");
        fs::remove_file(install.app.join("seal")).unwrap();
        let first = leftover(&install, "a", "1.0.0", false);
        let second = leftover(&install, "b", "1.0.1", false);
        let report = sweep(&Fake::running("2.0.0"), &install);
        assert_eq!(report.undecided, 2);
        assert_eq!(report.removed, 0);
        assert_eq!(staging_copies(&install), vec![first, second]);
    }

    #[test]
    fn the_newest_complete_copy_is_the_one_kept() {
        let install = install("3.0.0");
        fs::remove_file(install.app.join("seal")).unwrap();
        let older = leftover(&install, "older", "1.0.0", true);
        age(&older, 7_200);
        let newer = leftover(&install, "newer", "2.0.0", true);
        age(&newer, 60);
        let report = sweep(&Fake::running("3.0.0"), &install);
        assert_eq!(report.kept.as_deref(), Some(newer.as_path()));
        assert_eq!(staging_copies(&install), vec![newer]);
    }

    #[test]
    fn a_running_installers_backup_is_left_alone() {
        let install = install("1.0.0");
        let backup = install
            .parent
            .join(format!(".{APP_DIR_NAME}.bak.{}", std::process::id()));
        make_app(&backup, "0.9.0", true);
        let report = sweep(&Fake::running("1.0.0"), &install);
        assert_eq!(report.in_use, 1);
        assert_eq!(report.removed, 0);
        assert!(sealed(&backup));
    }

    #[test]
    fn a_copy_that_cannot_be_removed_stops_the_next_attempt_before_it_adds_one() {
        let install = install("1.0.0");
        let stuck = leftover(&install, "stuck", "0.9.0", true);
        let ops = Fake {
            undeletable: Some(stuck.clone()),
            ..Fake::running("1.0.0")
        };
        let error = apply_with(&ops, &install.app, b"2.0.0", "2.0.0", |_| {
            panic!("must not commit")
        })
        .unwrap_err();
        assert!(matches!(error, UpdateError::AppCleanup(_)), "{error}");
        assert!(error.to_string().contains("not permitted"), "{error}");
        assert_eq!(staging_copies(&install), vec![stuck]);
        assert_eq!(version_of(&install.app).as_deref(), Some("1.0.0"));
    }

    #[test]
    fn an_update_sweeps_earlier_copies_before_it_stages_its_own() {
        let install = install("1.0.0");
        leftover(&install, "a", "0.8.0", true);
        leftover(&install, "b", "0.9.0", false);
        let seen = std::rc::Rc::new(Cell::new(usize::MAX));
        let probe = seen.clone();
        let parent = install.parent.clone();
        let ops = Fake {
            // While extracting, only this attempt's own copy exists.
            extract_hook: Some(Box::new(move || {
                let count = fs::read_dir(&parent)
                    .unwrap()
                    .filter(|entry| {
                        entry
                            .as_ref()
                            .unwrap()
                            .file_name()
                            .to_string_lossy()
                            .starts_with(STAGE_PREFIX)
                    })
                    .count();
                probe.set(count);
            })),
            ..Fake::running("1.0.0")
        };
        apply_with(&ops, &install.app, b"2.0.0", "2.0.0", |_| Ok(())).unwrap();
        assert_eq!(seen.get(), 1);
        assert_eq!(beside(&install), Vec::<String>::new());
    }

    #[test]
    fn the_update_lock_is_exclusive() {
        let install = install("1.0.0");
        let held = try_lock(&install.app).unwrap().expect("free");
        assert!(try_lock(&install.app).unwrap().is_none());
        let error = apply_with(
            &Fake::running("1.0.0"),
            &install.app,
            b"2.0.0",
            "2.0.0",
            |_| panic!("must not commit"),
        )
        .unwrap_err();
        assert!(error.to_string().contains("already running"), "{error}");
        drop(held);
        assert!(try_lock(&install.app).unwrap().is_some());
    }

    #[test]
    fn dropping_the_update_lock_frees_it_while_a_copied_descriptor_is_open() {
        let install = install("1.0.0");
        let held = try_lock(&install.app).unwrap().expect("free");
        // What a process that is just being started holds until it execs.
        let copy = held.fd.try_clone().unwrap();
        assert!(try_lock(&install.app).unwrap().is_none());
        drop(held);
        let next = try_lock(&install.app).unwrap().expect("free again");
        // Closing the copy later must not release the next holder's lock.
        drop(copy);
        assert!(try_lock(&install.app).unwrap().is_none());
        drop(next);
    }

    #[test]
    fn read_only_directories_do_not_stop_removal() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let tree = dir.path().join("tree");
        fs::create_dir_all(tree.join("a/b")).unwrap();
        fs::write(tree.join("a/b/file"), "x").unwrap();
        fs::set_permissions(tree.join("a"), fs::Permissions::from_mode(0o555)).unwrap();
        remove_tree(&tree).unwrap();
        assert!(!tree.exists());
        // An absent tree is already removed.
        remove_tree(&tree).unwrap();
    }

    #[test]
    fn installer_backup_names_are_recognised_exactly() {
        let app = "OpenGeni Agent.app";
        assert_eq!(
            installer_backup_pid(".OpenGeni Agent.app.bak.123", app),
            Some(123)
        );
        assert_eq!(installer_backup_pid(".OpenGeni Agent.app.bak.", app), None);
        assert_eq!(
            installer_backup_pid(".OpenGeni Agent.app.bak.12a", app),
            None
        );
        assert_eq!(
            installer_backup_pid("OpenGeni Agent.app.bak.123", app),
            None
        );
        assert_eq!(installer_backup_pid(".Other.app.bak.123", app), None);
    }
}
