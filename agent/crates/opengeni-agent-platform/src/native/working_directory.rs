//! Resolving a command's working directory, and recreating the ones that may be recreated.

use crate::error::{PlatformError, PlatformResult};
use crate::run_as::RunAsIdentity;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::NativePlatform;

impl NativePlatform {
    /// Resolves a request-supplied machine path. Empty falls back to the agent
    /// root, exact `~` / `~/...` expands against the agent user's home, ordinary
    /// relative paths join the root, and absolute paths pass through unchanged.
    /// For a request running as `identity`, `~` expands against that account's
    /// home instead.
    pub(super) fn resolve_path(
        &self,
        path: &str,
        identity: Option<&RunAsIdentity>,
    ) -> PlatformResult<PathBuf> {
        if path.is_empty() {
            Ok(self.workspace_root.clone())
        } else if path == "~" || path.starts_with("~/") {
            let home = identity
                .map(|identity| &identity.home)
                .or(self.home_dir.as_ref());
            let home = home.ok_or_else(|| {
                PlatformError::os(
                    "cannot resolve '~': the agent service has no HOME or USERPROFILE",
                )
            })?;
            if path == "~" {
                Ok(home.clone())
            } else {
                Ok(home.join(&path[2..]))
            }
        } else {
            let p = Path::new(path);
            if p.is_absolute() {
                Ok(p.to_path_buf())
            } else {
                Ok(self.workspace_root.join(p))
            }
        }
    }

    /// Resolves and validates a process working directory before spawn. Tokio's
    /// spawn error otherwise reports `ENOENT` against the executable even when
    /// the missing object is actually `current_dir`, which is actively misleading.
    ///
    /// A missing workspace root or home directory (the agent's, or the
    /// requested user's) is created again and the command runs: something on
    /// the machine moved or deleted it, and every command that starts there
    /// would otherwise fail. Any other missing directory stays a not-found
    /// error.
    pub(super) fn resolve_process_cwd(
        &self,
        cwd: &str,
        operation: &str,
        identity: Option<&RunAsIdentity>,
    ) -> PlatformResult<PathBuf> {
        let path = self.resolve_path(cwd, identity)?;
        let mut metadata = Self::cwd_metadata(&path, identity)?;
        let missing = metadata
            .as_ref()
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound);
        let mut recreate_failure = None;
        if let Some(kind) = self.recreatable_cwd(&path, identity).filter(|_| missing) {
            match recreate_directory(&path, kind) {
                Ok(()) => tracing::warn!(
                    path = %path.display(),
                    "the working directory was missing; the agent created it again"
                ),
                // Another command (or setup) created it meanwhile.
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => {
                    tracing::warn!(
                        path = %path.display(),
                        %error,
                        "the working directory is missing and could not be created again"
                    );
                    recreate_failure = Some(error);
                }
            }
            // Whatever happened, the directory as it is now decides.
            metadata = Self::cwd_metadata(&path, identity)?;
        }
        let metadata = metadata.map_err(|error| {
            // Name why the agent could not put it back, so the command's
            // error says more than "not found".
            let context = match &recreate_failure {
                Some(failure) => format!(
                    "{operation} working directory {} (it was missing and creating it again failed: {failure})",
                    path.display()
                ),
                None => format!("{operation} working directory {}", path.display()),
            };
            PlatformError::from_io(&context, &error)
        })?;
        if !metadata.is_dir() {
            let mut detail = BTreeMap::new();
            detail.insert("path".to_string(), path.to_string_lossy().into_owned());
            return Err(PlatformError::Os {
                message: format!(
                    "{operation} working directory is not a directory: {}",
                    path.display()
                ),
                detail,
            });
        }
        Ok(path)
    }

    /// Reads `path`'s metadata, as the requested user when there is one, so a
    /// directory only the agent can reach is reported the same way the user's
    /// own chdir would fail. The outer error is a failed switch to that user.
    pub(super) fn cwd_metadata(
        path: &Path,
        identity: Option<&RunAsIdentity>,
    ) -> PlatformResult<std::io::Result<std::fs::Metadata>> {
        match identity {
            Some(identity) => {
                let checked = path.to_path_buf();
                crate::run_as::on_identity_thread(identity, move || Ok(std::fs::metadata(&checked)))
            }
            None => Ok(std::fs::metadata(path)),
        }
    }

    /// Which directory the agent puts back when `path` is missing: the
    /// workspace root, the agent's home, or the requested user's home. A
    /// placeholder home such as `/nonexistent` is never created.
    pub(super) fn recreatable_cwd<'a>(
        &self,
        path: &Path,
        identity: Option<&'a RunAsIdentity>,
    ) -> Option<RecreatedCwd<'a>> {
        if path == self.workspace_root {
            Some(RecreatedCwd::WorkspaceRoot)
        } else if is_placeholder_home(path) {
            None
        } else if self.home_dir.as_deref() == Some(path) {
            Some(RecreatedCwd::AgentHome)
        } else {
            identity
                .filter(|identity| identity.home == path)
                .map(RecreatedCwd::UserHome)
        }
    }
}

/// A missing working directory the agent creates again.
#[derive(Clone, Copy)]
#[cfg_attr(not(unix), allow(dead_code))] // only Unix hands a home to its user
pub(super) enum RecreatedCwd<'a> {
    /// The workspace root, created with any missing parent, mode 0755 and
    /// owned by the agent so every user the agent runs commands as can enter
    /// it.
    WorkspaceRoot,
    /// The agent's home: mode 0700, owned by the agent, parent must exist.
    AgentHome,
    /// The requested user's home: mode 0700, handed to that user, parent must
    /// exist.
    UserHome(&'a RunAsIdentity),
}

/// Home directories that exist only as a placeholder for system accounts
/// (Debian's `nobody` uses `/nonexistent`, BSD and macOS daemons use
/// `/var/empty`). They must stay absent or empty, so they are never created.
pub(super) fn is_placeholder_home(path: &Path) -> bool {
    path.parent().is_none()
        || ["/nonexistent", "/var/empty", "/dev/null"]
            .iter()
            .any(|placeholder| path == Path::new(placeholder))
}

/// Creates the missing working directory `path` as `kind` describes.
///
/// On Linux and macOS the directory is made under a private staging name in
/// the same parent, given its owner and mode (set explicitly, so the agent's
/// umask does not narrow it), and only then renamed into place without
/// replacing anything. So `path` never appears half-made: a command that
/// finds it (including one that lost a race to create it) starts in the
/// finished directory. When the owner or mode cannot be set, the staged
/// directory is removed and the error returned, and the command that needed
/// it fails as not found.
pub(super) fn recreate_directory(path: &Path, kind: RecreatedCwd<'_>) -> std::io::Result<()> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        recreate_directory_staged(path, kind)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        recreate_directory_in_place(path, kind)
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) fn recreate_directory_staged(
    path: &Path,
    kind: RecreatedCwd<'_>,
) -> std::io::Result<()> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::NotFound))?;
    if matches!(kind, RecreatedCwd::WorkspaceRoot) {
        std::fs::create_dir_all(parent)?;
    }
    let stage = create_stage(parent)?;
    let published = prepare_stage(&stage, kind).and_then(|()| publish_stage(&stage, path));
    if published.is_err() {
        if let Err(error) = std::fs::remove_dir(&stage) {
            tracing::warn!(
                stage = %stage.display(),
                %error,
                "a staged working directory could not be removed"
            );
        }
    }
    published
}

/// Makes an empty staging directory in `parent`, under a short name so even
/// a parent with a long name has room for it. A name left behind by an
/// earlier agent process with the same process id is skipped. It starts
/// private to the agent (0700), whatever the umask leaves, until
/// [`prepare_stage`] sets its final mode.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) fn create_stage(parent: &Path) -> std::io::Result<PathBuf> {
    use std::os::unix::fs::DirBuilderExt as _;
    use std::sync::atomic::{AtomicU64, Ordering};

    static STAGES: AtomicU64 = AtomicU64::new(0);
    for _ in 0..16 {
        let stage = parent.join(format!(
            ".opengeni-cwd-{}-{}",
            std::process::id(),
            STAGES.fetch_add(1, Ordering::Relaxed)
        ));
        match std::fs::DirBuilder::new().mode(0o700).create(&stage) {
            Ok(()) => return Ok(stage),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    // Not `AlreadyExists`, which would read as "another command made it".
    Err(std::io::Error::other(format!(
        "no free staging name in {}",
        parent.display()
    )))
}

/// Gives the staging directory its owner and mode through a descriptor
/// opened without following symlinks, so a staging name swapped for a link
/// meanwhile changes nothing else.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) fn prepare_stage(stage: &Path, kind: RecreatedCwd<'_>) -> std::io::Result<()> {
    use rustix::fs::{fchmod, fchown, open, Gid, Mode, OFlags, Uid};

    let directory = open(
        stage,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    if let RecreatedCwd::UserHome(identity) = kind {
        fchown(
            &directory,
            Some(Uid::from_raw(identity.uid)),
            Some(Gid::from_raw(identity.gid)),
        )?;
    }
    let mode = match kind {
        RecreatedCwd::WorkspaceRoot => 0o755,
        RecreatedCwd::AgentHome | RecreatedCwd::UserHome(_) => 0o700,
    };
    fchmod(&directory, Mode::from_raw_mode(mode))?;
    Ok(())
}

/// Renames the prepared staging directory to `path` without replacing
/// anything. Two commands that recreate the same directory at once: one
/// publishes it, the other gets `AlreadyExists` and finds it finished.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) fn publish_stage(stage: &Path, path: &Path) -> std::io::Result<()> {
    use rustix::fs::{renameat_with, RenameFlags, CWD};

    /// Serializes the fallback's check and rename among the agent's own
    /// commands, so one never replaces a directory another just published.
    static FALLBACK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    match renameat_with(CWD, stage, CWD, path, RenameFlags::NOREPLACE) {
        Ok(()) => Ok(()),
        Err(rustix::io::Errno::EXIST) => Err(std::io::ErrorKind::AlreadyExists.into()),
        // A kernel or filesystem without no-replace renames: publish only
        // while nothing is there.
        Err(rustix::io::Errno::INVAL | rustix::io::Errno::NOSYS | rustix::io::Errno::NOTSUP) => {
            let _serialized = FALLBACK
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if std::fs::symlink_metadata(path).is_ok() {
                Err(std::io::ErrorKind::AlreadyExists.into())
            } else {
                std::fs::rename(stage, path)
            }
        }
        Err(errno) => Err(errno.into()),
    }
}

/// Creates the missing working directory `path` where no staged rename is
/// available, then sets its mode.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(super) fn recreate_directory_in_place(
    path: &Path,
    kind: RecreatedCwd<'_>,
) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(matches!(kind, RecreatedCwd::WorkspaceRoot));
    builder.create(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = match kind {
            RecreatedCwd::WorkspaceRoot => 0o755,
            RecreatedCwd::AgentHome | RecreatedCwd::UserHome(_) => 0o700,
        };
        if let RecreatedCwd::UserHome(identity) = kind {
            std::os::unix::fs::chown(path, Some(identity.uid), Some(identity.gid))?;
        }
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))?;
    }
    Ok(())
}

pub(super) fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// Chooses the agent's workspace root from its working directory.
///
/// A filesystem root or the Windows system directory is never a usable
/// workspace: service managers start a process there unless told otherwise
/// (launchd does at `/` for a LaunchAgent without `WorkingDirectory`, as does a
/// custom systemd unit; Windows starts services in `%SystemRoot%\System32`). It
/// is read-only or protected, and every relative write would land in it. In
/// that case (or when the working directory is unknown) the user's home
/// directory is used. Any other working directory is kept exactly as the
/// operator chose it.
#[must_use]
pub fn resolve_workspace_root(
    current_dir: Option<PathBuf>,
    home_dir: Option<&Path>,
    system_dir: Option<&Path>,
) -> PathBuf {
    let unusable = |directory: &Path| {
        directory.parent().is_none()
            || system_dir.is_some_and(|system| path_within_ignoring_case(directory, system))
    };
    let usable_home = home_dir.filter(|home| home.is_absolute() && !unusable(home));
    match (current_dir, usable_home) {
        (Some(directory), _) if !unusable(&directory) => directory,
        (_, Some(home)) => home.to_path_buf(),
        (directory, None) => directory.unwrap_or_else(|| PathBuf::from("/")),
    }
}

/// Whether `path` is `parent` or beneath it, comparing case-insensitively with
/// either separator (Windows paths are case-insensitive, and the system
/// directory is reported as both `C:\WINDOWS` and `C:\Windows`).
pub(super) fn path_within_ignoring_case(path: &Path, parent: &Path) -> bool {
    let normalize = |value: &Path| {
        value
            .to_string_lossy()
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_lowercase()
    };
    let (path, parent) = (normalize(path), normalize(parent));
    !parent.is_empty() && (path == parent || path.starts_with(&format!("{parent}/")))
}

/// The Windows system directory (`%SystemRoot%`); `None` on other platforms.
pub(super) fn windows_system_dir() -> Option<PathBuf> {
    if !cfg!(windows) {
        return None;
    }
    std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("windir"))
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// Moves the process into its workspace root when it was started at a
/// filesystem root or in the Windows system directory, so the reported workspace, relative paths and child
/// processes all agree on the user's home directory. Returns the directory it
/// moved to, or `None` when the working directory was already usable (or no
/// usable home directory exists).
///
/// # Errors
/// Returns the OS error when changing into the home directory fails.
pub fn adopt_workspace_working_directory() -> std::io::Result<Option<PathBuf>> {
    let current = std::env::current_dir().ok();
    let target = resolve_workspace_root(
        current.clone(),
        user_home_dir().as_deref(),
        windows_system_dir().as_deref(),
    );
    if current.as_ref() == Some(&target) || !target.is_dir() {
        return Ok(None);
    }
    std::env::set_current_dir(&target)?;
    Ok(Some(target))
}
