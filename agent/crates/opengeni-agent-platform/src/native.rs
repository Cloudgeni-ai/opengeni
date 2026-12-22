//! The cross-platform native [`Platform`] implementation.
//!
//! exec/fs are portable, so a single struct serves every OS: exec via
//! [`tokio::process`] and the filesystem via [`tokio::fs`]. The per-OS specifics
//! (OS/arch identity, the default shell) delegate to the cfg-gated
//! `linux`/`macos`/`windows` modules.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Instant;

use async_trait::async_trait;
use opengeni_agent_proto::v1;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

use crate::cgroup::{OpCgroupConfig, OpCgroups};
use crate::desktop::{resolve_desktop, DesktopBackend};
use crate::error::{PlatformError, PlatformResult};
use crate::run_as::{RunAsChild, RunAsIdentity};
use crate::{BrowserControlBackend, HostIdentity, Platform, StreamRegistry};

/// The host-native platform: exec/fs against the machine the agent runs on,
/// plus the desktop backend (capture + computer-use input) and the optional relay
/// stream registrar that powers the M8 pty/desktop streams.
#[derive(Clone)]
pub struct NativePlatform {
    /// The working root reported to the control plane (the sandbox cwd). Defaults
    /// to the process's current directory at construction time.
    workspace_root: PathBuf,
    /// The operating-system user's home directory, captured once at startup.
    /// Used only for exact `~` / `~/...` path expansion; arbitrary shell or
    /// environment expansion is deliberately unsupported.
    home_dir: Option<PathBuf>,
    /// The host desktop backend (X11 on Linux, structured native on macOS/Windows,
    /// [`NoDesktop`](crate::NoDesktop) when headless). Resolved once at construction.
    desktop: Arc<dyn DesktopBackend>,
    /// The relay stream registrar that pumps pty/desktop channels, wired by the
    /// agent supervisor once it has a relay connection. `None` until then (and in
    /// unit contexts), in which case the stream ops report a clean `Unsupported`.
    stream_registry: Option<Arc<dyn StreamRegistry>>,
    /// Agent-owned browserd lifecycle shared by every workspace link on this host.
    browser_control: Option<Arc<dyn BrowserControlBackend>>,
    /// Why this computer's system cannot run managed browsers, when the agent
    /// found out at startup; reported instead of a generic "unavailable".
    browser_control_unavailable: Option<String>,
    /// The per-op OOM cgroup manager, wired by the supervisor at startup on a
    /// delegated Linux cgroup v2 host (issue #345). `None` until then (and on every
    /// non-Linux / non-delegated host), in which case exec runs with no per-op
    /// memory isolation — its children still receive the `oom_score_adj`
    /// victim preference derived from the live supervisor.
    cgroups: Option<Arc<OpCgroups>>,
}

impl std::fmt::Debug for NativePlatform {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NativePlatform")
            .field("workspace_root", &self.workspace_root)
            .field("home_dir", &self.home_dir)
            .field("has_stream_registry", &self.stream_registry.is_some())
            .field("has_browser_control", &self.browser_control.is_some())
            .field("has_oom_isolation", &self.cgroups.is_some())
            // The desktop is left out: probing it opens displays and reads
            // session state, which formatting must not do.
            .finish_non_exhaustive()
    }
}

impl Default for NativePlatform {
    fn default() -> Self {
        Self::new()
    }
}

impl NativePlatform {
    /// Builds a platform rooted at the process's current working directory (or the
    /// user's home when that directory is a filesystem root, see
    /// [`resolve_workspace_root`]), with the host desktop backend resolved and no
    /// relay registrar yet (the supervisor wires one via
    /// [`with_stream_registry`](Self::with_stream_registry)).
    #[must_use]
    pub fn new() -> Self {
        #[cfg(unix)]
        crate::null_device::prime();
        let home_dir = user_home_dir();
        let workspace_root = resolve_workspace_root(
            std::env::current_dir().ok(),
            home_dir.as_deref(),
            windows_system_dir().as_deref(),
        );
        Self {
            workspace_root,
            home_dir,
            desktop: Arc::from(resolve_desktop()),
            stream_registry: None,
            browser_control: None,
            browser_control_unavailable: None,
            cgroups: None,
        }
    }

    /// Builds a platform rooted at an explicit directory (used in tests and when
    /// the user overrides the workspace root).
    #[must_use]
    pub fn with_root(workspace_root: impl Into<PathBuf>) -> Self {
        #[cfg(unix)]
        crate::null_device::prime();
        Self {
            workspace_root: workspace_root.into(),
            home_dir: user_home_dir(),
            desktop: Arc::from(resolve_desktop()),
            stream_registry: None,
            browser_control: None,
            browser_control_unavailable: None,
            cgroups: None,
        }
    }

    /// Returns a copy of this platform with the relay stream registrar wired in,
    /// enabling the M8 pty/desktop stream ops. Called by the agent supervisor once
    /// it holds a relay connection.
    #[must_use]
    pub fn with_stream_registry(mut self, registry: Arc<dyn StreamRegistry>) -> Self {
        self.stream_registry = Some(registry);
        self
    }

    /// Wires the agent-owned browser controller lifecycle into this platform.
    #[must_use]
    pub fn with_browser_control(mut self, backend: Arc<dyn BrowserControlBackend>) -> Self {
        self.browser_control = Some(backend);
        self
    }

    /// Records why this computer's system cannot run managed browsers, so a
    /// browser request is refused as an unsupported platform with that reason
    /// instead of a generic failure.
    #[must_use]
    pub fn with_browser_control_unavailable(mut self, reason: impl Into<String>) -> Self {
        self.browser_control_unavailable = Some(reason.into());
        self
    }

    /// Returns a copy of this platform with a per-op OOM cgroup manager wired in, so
    /// each `exec` child is placed in its own resource-accounting cgroup (issue #345). Called
    /// by the agent supervisor at startup after [`crate::establish_oom_isolation`]
    /// succeeds on a delegated Linux cgroup v2 host; left unset everywhere else.
    #[must_use]
    pub fn with_oom_isolation(mut self, cgroups: Arc<OpCgroups>) -> Self {
        self.cgroups = Some(cgroups);
        self
    }

    /// Overrides the desktop backend (used by `--virtual-desktop`, which spawns
    /// Xvfb and re-resolves the X11 backend against it, and by tests).
    #[must_use]
    pub fn with_desktop(mut self, desktop: Arc<dyn DesktopBackend>) -> Self {
        self.desktop = desktop;
        self
    }

    /// Resolves a request-supplied machine path. Empty falls back to the agent
    /// root, exact `~` / `~/...` expands against the agent user's home, ordinary
    /// relative paths join the root, and absolute paths pass through unchanged.
    /// For a request running as `identity`, `~` expands against that account's
    /// home instead.
    fn resolve_path(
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
    fn resolve_process_cwd(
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
    fn cwd_metadata(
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
    fn recreatable_cwd<'a>(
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
enum RecreatedCwd<'a> {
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
fn is_placeholder_home(path: &Path) -> bool {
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
fn recreate_directory(path: &Path, kind: RecreatedCwd<'_>) -> std::io::Result<()> {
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
fn recreate_directory_staged(path: &Path, kind: RecreatedCwd<'_>) -> std::io::Result<()> {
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
fn create_stage(parent: &Path) -> std::io::Result<PathBuf> {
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
fn prepare_stage(stage: &Path, kind: RecreatedCwd<'_>) -> std::io::Result<()> {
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
fn publish_stage(stage: &Path, path: &Path) -> std::io::Result<()> {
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
fn recreate_directory_in_place(path: &Path, kind: RecreatedCwd<'_>) -> std::io::Result<()> {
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

fn user_home_dir() -> Option<PathBuf> {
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
fn path_within_ignoring_case(path: &Path, parent: &Path) -> bool {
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
fn windows_system_dir() -> Option<PathBuf> {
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

fn requested_policy(
    policy: Option<&v1::OperationResourcePolicy>,
) -> PlatformResult<OpCgroupConfig> {
    let (memory_max, memory_high, cpu_max_millicores) =
        policy.map_or((None, None, None), |policy| {
            (
                policy.memory_max_bytes,
                policy.memory_high_bytes,
                policy.cpu_max_millicores,
            )
        });
    OpCgroupConfig::from_limits(memory_max, memory_high, cpu_max_millicores)
        .map_err(|error| PlatformError::os(format!("invalid operation resource policy: {error}")))
}

/// A Unix process-group leader and runner-death witness. The parent keeps the
/// anchor's stdin writer open; a runner crash closes it in the kernel, causing
/// the anchor to kill the operation cgroup when present or its own process group
/// otherwise. Keeping this private child unreaped also fences numeric PGID reuse.
/// Its stderr is already the agent's kept null device, so the script never
/// names `/dev/null`: a removed one would otherwise skip every kill below.
#[cfg(unix)]
const UNIX_EXEC_ANCHOR: &str = "\
while IFS= read -r _; do :; done; \
if [ -n \"$1\" ] && printf '1' > \"$1\"; then exit 0; fi; \
kill -KILL -- \"-$$\" || kill -KILL \"-$$\" || true";

struct ExecOutput {
    exit_code: i32,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

/// One native exec and every ordinary descendant it spawns, contained as a POSIX
/// process group on Unix.
///
/// The requested command is a direct child with its native argv/spawn/status
/// semantics unchanged. A separate stopped anchor owns the group ID until cleanup
/// is issued. Tokio's direct-child waits are cancel-safe; Drop only signals while
/// the still-unreaped anchor fences the numeric PGID against reuse.
#[cfg(unix)]
#[allow(clippy::struct_excessive_bools)] // Cleanup progress, cancellation intent and observed evidence are independent.
struct ExecProcessGroup {
    anchor: crate::exec_handover::UnixProc,
    /// The sole writer for the anchor's kernel-close death lease. Tokio creates
    /// child pipes close-on-exec, so user commands and descendants cannot inherit
    /// authority to keep the anchor alive after the runner process disappears.
    /// Only an in-place agent update deliberately carries it across `exec`.
    runner_lease: Option<std::os::fd::OwnedFd>,
    child: crate::exec_handover::UnixProc,
    pgid: i32,
    running: bool,
    reservation: Option<crate::WorkReservation>,
    /// Whether [`wait`](Self::wait)'s post-exit group kill already ran. The
    /// wait future may be dropped mid-sequence and re-created (the op-engine
    /// pump polls it inside a select that drops arm futures every iteration);
    /// re-running the group kill on re-entry is not just redundant — on macOS
    /// `killpg` returns EPERM once the group holds only zombies (the anchor
    /// killed but not yet reaped), which surfaced as a spurious typed wait
    /// failure. Explicit [`terminate`](Self::terminate) calls do NOT set this:
    /// the post-exit kill must still run once after a cancel, closing the
    /// fork-race window (a descendant forked between a cancel's kill scan and
    /// the direct child's exit).
    wait_killed_group: bool,
    /// Positive pre-cleanup evidence, retained across cancelled wait futures.
    background_children_stopped: bool,
    termination_requested: bool,
    /// The per-op resource-accounting leaf this exec's processes were placed in (issue #345),
    /// or `None` when isolation is unavailable. Torn down once the process tree is
    /// reaped. Always `None` off Linux (no manager is ever wired there).
    op_cgroup: Option<crate::cgroup::OpCgroupHandle>,
    /// Counts this command as running until its process tree is cleaned up.
    running_command: Option<crate::command_activity::RunningCommand>,
}

#[cfg(unix)]
impl ExecProcessGroup {
    #[allow(clippy::too_many_lines)] // one ordered containment sequence; each step's failure unwinds the previous ones
    fn spawn(
        mut command: tokio::process::Command,
        cgroups: Option<&OpCgroups>,
        requested_policy: OpCgroupConfig,
        run_as: Option<&RunAsChild>,
    ) -> std::io::Result<Self> {
        #[cfg(not(target_os = "linux"))]
        if run_as.is_some() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "run_as requires Linux",
            ));
        }
        // Create and configure the operation leaf before either child is forked.
        // Their pre-exec hooks migrate them before user code can create a
        // session-detached or double-forked descendant.
        #[cfg(target_os = "linux")]
        let prepared_op = if let Some(cgroups) = cgroups {
            cgroups.prepare_op(requested_policy)?
        } else {
            None
        };

        // `/bin/sh`, or dash or bash when it was moved away, so a machine
        // without `/bin/sh` still starts programs.
        let mut anchor_command = tokio::process::Command::new(crate::system_shell::system_shell());
        #[cfg(target_os = "linux")]
        let cgroup_kill_path = prepared_op
            .as_ref()
            .and_then(crate::cgroup::PreparedOpCgroup::kill_file_path);
        #[cfg(not(target_os = "linux"))]
        let cgroup_kill_path: Option<PathBuf> = None;
        anchor_command
            .arg("-c")
            .arg(UNIX_EXEC_ANCHOR)
            .arg("opengeni-exec-anchor")
            .arg(cgroup_kill_path.as_deref().unwrap_or_else(|| Path::new("")))
            .process_group(0)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            // The retained null device, never `/dev/null` by path: a machine
            // whose `/dev/null` was removed must still start programs.
            .stdout(crate::null_device::null_stdio())
            .stderr(crate::null_device::null_stdio());
        #[cfg(target_os = "linux")]
        let _ = crate::cgroup::configure_exec_oom_score_adj_before_exec(&mut anchor_command);
        #[cfg(target_os = "linux")]
        if let (Some(cgroups), Some(prepared)) = (cgroups, prepared_op.as_ref()) {
            cgroups.configure_process_cgroup_before_exec(prepared, &mut anchor_command)?;
        }
        let anchor = anchor_command.spawn()?;
        let pgid = i32::try_from(anchor.id().expect("new anchor must have a pid"))
            .expect("a Unix PID fits pid_t");
        // Own cleanup as soon as the first child exists, including every later
        // setup/spawn error. Signaling a child is not an exit receipt.
        let mut group = Self {
            anchor: crate::exec_handover::UnixProc::Owned(anchor),
            runner_lease: None,
            child: crate::exec_handover::UnixProc::released(),
            pgid,
            running: true,
            reservation: crate::current_work_reservation(),
            wait_killed_group: false,
            background_children_stopped: false,
            termination_requested: false,
            op_cgroup: None,
            running_command: Some(crate::command_activity::RunningCommand::start()),
        };
        let crate::exec_handover::UnixProc::Owned(anchor) = &mut group.anchor else {
            unreachable!("new anchor is owned");
        };
        group.runner_lease = Some(
            anchor
                .stdin
                .take()
                .ok_or_else(|| {
                    std::io::Error::other("exec anchor did not expose its runner-death lease")
                })?
                .into_owned_fd()?,
        );

        command.process_group(pgid);
        #[cfg(target_os = "linux")]
        let child_oom_score = crate::cgroup::configure_exec_oom_score_adj_before_exec(&mut command);
        #[cfg(target_os = "linux")]
        if let (Some(cgroups), Some(prepared)) = (cgroups, prepared_op.as_ref()) {
            cgroups.configure_process_cgroup_before_exec(prepared, &mut command)?;
        }
        // Registered last: the hooks above still need the agent's privileges.
        // A failure here, like any later one, is cleaned up by `group`.
        #[cfg(target_os = "linux")]
        if let Some(run_as) = run_as {
            crate::run_as::configure_child(run_as, &mut command)?;
        }
        group.child = crate::exec_handover::UnixProc::Owned(command.spawn()?);

        // Make this child (and its inheriting descendants) the kernel OOM
        // killer's preferred victim over an unprotected supervisor (see
        // `exec_oom_score_adj_for_supervisor`). Always applied on Linux —
        // independent of, and composing with, the per-op cgroup below (which
        // bounds systemd-oomd's scope).
        #[cfg(target_os = "linux")]
        if let Some(child_pid) = group.child.id() {
            crate::cgroup::raise_exec_oom_score_adj(child_pid, child_oom_score);
        }

        // Verify both live direct roots in the prepared leaf. The pre-exec
        // migration is the race-free admission boundary; this does not attempt a
        // changing-member repair. Any failure kills the owned cgroup before spawn
        // returns an error. This is a no-op when isolation is unavailable/off Linux.
        #[cfg(target_os = "linux")]
        let op_cgroup = if let (Some(cg), Some(prepared)) = (cgroups, prepared_op) {
            let pids: Vec<u32> = [group.anchor.id(), group.child.id()]
                .into_iter()
                .flatten()
                .collect();
            Some(cg.place_process_group(pgid, &pids, prepared)?)
        } else {
            None
        };
        #[cfg(not(target_os = "linux"))]
        let op_cgroup = if let Some(cg) = cgroups {
            let pids: Vec<u32> = [group.anchor.id(), group.child.id()]
                .into_iter()
                .flatten()
                .collect();
            cg.place_op(&pids, requested_policy)?
        } else {
            None
        };

        group.op_cgroup = op_cgroup;
        Ok(group)
    }

    /// Removes the child's stdio handles for the streaming [`ContainedExec`]; after
    /// this the group only tracks lifecycle (wait/terminate), the caller owns I/O.
    fn take_pipes(&mut self) -> ContainedPipes {
        match &mut self.child {
            crate::exec_handover::UnixProc::Owned(child) => {
                (child.stdin.take(), child.stdout.take(), child.stderr.take())
            }
            crate::exec_handover::UnixProc::Adopted(_) => (None, None, None),
        }
    }

    fn terminate(&mut self) -> std::io::Result<()> {
        self.termination_requested = true;
        let group_result = terminate_unix_process_group(self.pgid);
        let cgroup_result = self
            .op_cgroup
            .as_ref()
            .map_or(Ok(()), crate::cgroup::OpCgroupHandle::kill_all);
        match (group_result, cgroup_result) {
            (Ok(()), Ok(())) => Ok(()),
            (Err(error), Ok(())) | (Ok(()), Err(error)) => Err(error),
            (Err(group_error), Err(cgroup_error)) => Err(std::io::Error::other(format!(
                "could not terminate process group {} ({group_error}) or its operation cgroup ({cgroup_error})",
                self.pgid
            ))),
        }
    }

    /// Waits for the DIRECT command to exit, then tears the group down in the #344
    /// order: kill the process group (so descendants that inherited the pipes are
    /// gone before the caller drains to EOF), THEN reap the stopped anchor fence.
    /// `running` flips false only after the reap, so a cancellation at any earlier
    /// point still fences the PGID via [`Drop`].
    ///
    /// RESUMABLE: every await point is cancel-safe and the group kill runs
    /// exactly once (`wait_killed_group`), so a caller may drop this future at
    /// any point and call `wait` again — the op-engine pump does exactly that
    /// every select iteration.
    async fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        let status = self.child.wait().await?;
        if !self.wait_killed_group {
            let had_children = if self.termination_requested {
                false
            } else {
                #[cfg(target_os = "linux")]
                {
                    self.op_cgroup.as_ref().map_or_else(
                        || crate::process_cleanup::group_has_live_children(self.pgid),
                        |group| group.has_live_children(self.pgid),
                    )?
                }
                #[cfg(not(target_os = "linux"))]
                {
                    crate::process_cleanup::group_has_live_children(self.pgid)?
                }
            };
            self.terminate()?;
            self.background_children_stopped = had_children;
            self.wait_killed_group = true;
        }
        // A successful signal (including macOS EPERM for a zombie) is not a
        // completed tree. Keep the anchor unreaped while observing descendants.
        while crate::process_cleanup::group_has_live_children(self.pgid)? {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // Reap the fence only after the group kill. Tokio wait is cancel-safe; if
        // this future is dropped after reaping, anchor.id() is None and Drop will
        // not signal the now-recyclable numeric PGID.
        let _ = self.anchor.wait().await?;
        self.runner_lease.take();
        self.running = false;
        // The complete cgroup-owned tree is now killed. Remove the leaf after the
        // kernel reports it unpopulated; taking the handle here means Drop below
        // will not touch it.
        if let Some(handle) = self.op_cgroup.take() {
            handle.teardown().await;
        }
        Ok(status)
    }
}

#[cfg(unix)]
impl Drop for ExecProcessGroup {
    fn drop(&mut self) {
        if !self.running {
            return;
        }
        if self.anchor.id().is_some() {
            if let Err(error) = self.terminate() {
                if error.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(
                        group_id = self.pgid,
                        %error,
                        "failed to terminate cancelled exec process group"
                    );
                }
            }
        }
        let reservation = self.reservation.take();
        let mut cleanup = Self {
            anchor: std::mem::replace(&mut self.anchor, crate::exec_handover::UnixProc::released()),
            child: std::mem::replace(&mut self.child, crate::exec_handover::UnixProc::released()),
            runner_lease: self.runner_lease.take(),
            pgid: self.pgid,
            // This cleanup owner must not recursively schedule itself on drop.
            running: false,
            reservation: None,
            wait_killed_group: self.wait_killed_group,
            background_children_stopped: self.background_children_stopped,
            termination_requested: true,
            op_cgroup: self.op_cgroup.take(),
            running_command: self.running_command.take(),
        };
        self.running = false;
        let witness = crate::work_scope::CleanupWitness::new(
            reservation.clone(),
            format!("exec process group {}", self.pgid),
        );
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(crate::with_work_reservation(reservation, async move {
                let mut witness = witness;
                loop {
                    match cleanup.wait().await {
                        Ok(_) => {
                            witness.settle();
                            break;
                        }
                        Err(error) => witness.failed(&error),
                    }
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
            }));
        }
    }
}

#[cfg(unix)]
impl ExecProcessGroup {
    /// Completes a handover prepared by [`ContainedExec::into_handover`]:
    /// gives up ownership of every part without signaling anything.
    /// Infallible, so nothing is half given up.
    fn finish_handover(
        mut self,
        anchor: crate::exec_handover::ProcHandover,
        child: crate::exec_handover::ProcHandover,
        pipes: [Option<std::os::fd::OwnedFd>; 3],
    ) -> crate::exec_handover::ExecHandover {
        use crate::exec_handover::{release_fd, UnixProc};

        std::mem::replace(&mut self.anchor, UnixProc::released()).release();
        std::mem::replace(&mut self.child, UnixProc::released()).release();
        // Drop must neither signal the group nor touch the leaf from here on.
        let running = std::mem::replace(&mut self.running, false);
        let op_cgroup = self
            .op_cgroup
            .take()
            .and_then(crate::cgroup::OpCgroupHandle::into_handover);
        let [stdin, stdout, stderr] = pipes;
        crate::exec_handover::ExecHandover {
            anchor,
            child,
            pgid: self.pgid,
            running,
            wait_killed_group: self.wait_killed_group,
            background_children_stopped: self.background_children_stopped,
            termination_requested: self.termination_requested,
            lease_fd: self.runner_lease.take().map(release_fd),
            stdin_fd: stdin.map(release_fd),
            stdout_fd: stdout.map(release_fd),
            stderr_fd: stderr.map(release_fd),
            op_cgroup,
            github_gateway_dir: None,
        }
    }

    /// Takes over a contained exec a predecessor process image handed over.
    /// Any failure drops what was already claimed; dropping the death lease
    /// makes the anchor kill the operation, the same fail-closed outcome as a
    /// crashed runner.
    fn adopt(
        handover: &crate::exec_handover::ExecHandover,
        cgroups: Option<&OpCgroups>,
    ) -> std::io::Result<(Self, ContainedPipes)> {
        use crate::exec_handover::{claim, UnixProc};

        let runner_lease = handover.lease_fd.map(claim).transpose()?;
        let stdin = handover
            .stdin_fd
            .map(|fd| {
                claim(fd).and_then(|fd| {
                    tokio::process::ChildStdin::from_std(std::process::ChildStdin::from(fd))
                })
            })
            .transpose()?;
        let stdout = handover
            .stdout_fd
            .map(|fd| {
                claim(fd).and_then(|fd| {
                    tokio::process::ChildStdout::from_std(std::process::ChildStdout::from(fd))
                })
            })
            .transpose()?;
        let stderr = handover
            .stderr_fd
            .map(|fd| {
                claim(fd).and_then(|fd| {
                    tokio::process::ChildStderr::from_std(std::process::ChildStderr::from(fd))
                })
            })
            .transpose()?;
        let op_cgroup = match (&handover.op_cgroup, cgroups) {
            (Some(leaf), Some(cgroups)) => Some(cgroups.adopt_op(leaf)?),
            (Some(leaf), None) => {
                tracing::warn!(
                    dir = %leaf.dir.display(),
                    "operation cgroups are unavailable after the update; the handed-over command keeps only process-group containment"
                );
                None
            }
            (None, _) => None,
        };
        Ok((
            Self {
                anchor: UnixProc::adopt(handover.anchor),
                runner_lease,
                child: UnixProc::adopt(handover.child),
                pgid: handover.pgid,
                running: handover.running,
                reservation: crate::current_work_reservation(),
                wait_killed_group: handover.wait_killed_group,
                background_children_stopped: handover.background_children_stopped,
                termination_requested: handover.termination_requested,
                op_cgroup,
                running_command: Some(crate::command_activity::RunningCommand::start()),
            },
            (stdin, stdout, stderr),
        ))
    }
}

#[cfg(unix)]
fn terminate_unix_process_group(pgid: i32) -> std::io::Result<()> {
    use nix::errno::Errno;
    use nix::sys::signal::{killpg, Signal};
    use nix::unistd::Pid;

    match killpg(Pid::from_raw(pgid), Signal::SIGKILL) {
        Ok(()) | Err(Errno::ESRCH) => Ok(()),
        // POSIX delivers the signal to every member the caller has permission
        // for and reports EPERM only about the rest — members we could never
        // kill under ANY handling. macOS raises it when the group holds a
        // transiently unsignalable member (e.g. a zombie mid-reparent from a
        // child git itself forked — seen live on macOS CI the moment git
        // gained containment), where Linux reports success. The kill has done
        // all it can either way; failing the op over it turned a SUCCESSFUL
        // git commit into a typed error.
        Err(Errno::EPERM) => {
            // A successful command result does not establish that every member
            // exited. Keep ordinary exec behavior, but refuse an update whose
            // process-tree cleanup could not be proved.
            tracing::debug!(
                group_id = pgid,
                "group kill reported EPERM (unsignalable member); owned members were signaled"
            );
            Ok(())
        }
        Err(error) => Err(std::io::Error::from(error)),
    }
}

/// One native exec and every ordinary descendant it spawns, contained as a
/// Windows Job Object. The Job Object is a stable kernel handle, so cancellation
/// can terminate the complete job even after its direct leader exits.
#[cfg(windows)]
struct ExecProcessGroup {
    child: tokio::process::Child,
    job: opengeni_agent_windows_ffi::ProcessJob,
    cleanup_wait: Option<tokio::task::JoinHandle<std::io::Result<()>>>,
    running: bool,
    reservation: Option<crate::WorkReservation>,
    background_children_stopped: bool,
    termination_requested: bool,
    /// Counts this command as running for as long as this owner lives.
    _running_command: crate::command_activity::RunningCommand,
}

#[cfg(windows)]
impl ExecProcessGroup {
    fn spawn(mut command: tokio::process::Command) -> std::io::Result<Self> {
        /// A console of its own, without a window: a command that sends a
        /// console control event to "every process on my console"
        /// (`GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0)`, the Windows `kill 0`)
        /// reaches only itself and its children, never the agent and other
        /// commands sharing the agent's console. Nothing flashes on screen.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let job = opengeni_agent_windows_ffi::ProcessJob::new()?;
        // As before, no user code runs until the suspended child joins its job.
        let mut child = command
            .creation_flags(opengeni_agent_windows_ffi::ProcessJob::SUSPENDED | CREATE_NO_WINDOW)
            .kill_on_drop(true)
            .spawn()?;
        if let Err(error) = job.assign_and_resume(child.id().expect("new child has a pid")) {
            let _ = child.start_kill();
            let reservation = crate::current_work_reservation();
            let witness = crate::work_scope::CleanupWitness::new(
                reservation.clone(),
                format!("Windows suspended child {:?}", child.id()),
            );
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(crate::with_work_reservation(reservation, async move {
                    let mut witness = witness;
                    loop {
                        match child.wait().await {
                            Ok(_) => {
                                witness.settle();
                                break;
                            }
                            Err(error) => witness.failed(&error),
                        }
                        tokio::time::sleep(Duration::from_secs(1)).await;
                    }
                }));
            }
            return Err(error);
        }
        Ok(Self {
            child,
            job,
            cleanup_wait: None,
            running: true,
            reservation: crate::current_work_reservation(),
            background_children_stopped: false,
            termination_requested: false,
            _running_command: crate::command_activity::RunningCommand::start(),
        })
    }

    /// Removes the child's stdio handles for the streaming [`ContainedExec`].
    fn take_pipes(&mut self) -> ContainedPipes {
        let child = &mut self.child;
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    }

    /// Terminates the exact owned Job Object, including any remaining children.
    fn terminate(&mut self) -> std::io::Result<()> {
        self.termination_requested = true;
        self.job.terminate()
    }

    async fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        let status = self.child.wait().await?;
        if !self.running {
            return Ok(status);
        }
        if self.cleanup_wait.is_none() {
            let had_children = !self.termination_requested && self.job.active_processes()? > 0;
            self.terminate()?;
            self.background_children_stopped = had_children;
            let job = self.job.clone();
            self.cleanup_wait = Some(crate::spawn_blocking_reserved(move || job.wait_empty()));
        }
        // Keep one producer across cancel-safe select polls. Only the kernel's
        // actual active-process count, not any job-port packet, proves cleanup.
        self.cleanup_wait
            .as_mut()
            .expect("cleanup waiter")
            .await
            .map_err(std::io::Error::other)??;
        self.cleanup_wait = None;
        self.running = false;
        Ok(status)
    }
}

#[cfg(windows)]
impl Drop for ExecProcessGroup {
    fn drop(&mut self) {
        if !self.running {
            return;
        }
        let group_id = self.child.id();
        if let Err(error) = self.job.terminate() {
            if !matches!(
                error.kind(),
                std::io::ErrorKind::InvalidInput | std::io::ErrorKind::NotFound
            ) {
                tracing::warn!(?group_id, %error, "failed to terminate cancelled exec process group");
            }
        }
        let job = self.job.clone();
        let reservation = self.reservation.take();
        let witness = crate::work_scope::CleanupWitness::new(
            reservation.clone(),
            format!("Windows exec job for {group_id:?}"),
        );
        let _ = std::thread::Builder::new()
            .name("exec-job-cleanup".into())
            .spawn(move || {
                let mut witness = witness;
                loop {
                    match job.wait_empty() {
                        Ok(()) => {
                            witness.settle();
                            break;
                        }
                        Err(error) => witness.failed(&error),
                    }
                    std::thread::sleep(Duration::from_secs(1));
                }
            });
    }
}

async fn read_optional_pipe<R>(pipe: Option<R>) -> std::io::Result<Vec<u8>>
where
    R: AsyncRead + Unpin,
{
    let mut bytes = Vec::new();
    if let Some(mut pipe) = pipe {
        pipe.read_to_end(&mut bytes).await?;
    }
    Ok(bytes)
}

/// The three stdio handles a [`ContainedExec`] exposes — stdin (write), stdout and
/// stderr (read), each present until the caller takes it.
type ContainedPipes = (
    Option<tokio::process::ChildStdin>,
    Option<tokio::process::ChildStdout>,
    Option<tokio::process::ChildStderr>,
);

/// A spawned command and every ordinary descendant it spawns, contained as a POSIX
/// process group (Unix) or a Job Object (Windows), with its stdio exposed for
/// streaming.
///
/// This is the shared containment primitive: the one-shot [`NativePlatform::exec`]
/// drains the pipes to EOF and assembles a single reply over it, while the op-stream
/// job runner reads them incrementally into sequenced frames. The #344 cancellation
/// semantics are preserved verbatim — [`terminate`](Self::terminate) SIGKILLs the
/// whole group (idempotent), and [`Drop`] terminates any still-running group so a
/// dropped handle never leaks descendants.
pub struct ContainedExec {
    /// The child's stdin (write end). Take it to feed input; drop it to signal EOF.
    pub stdin: Option<tokio::process::ChildStdin>,
    /// The child's stdout (read end). Take it to stream or assemble output.
    pub stdout: Option<tokio::process::ChildStdout>,
    /// The child's stderr (read end).
    pub stderr: Option<tokio::process::ChildStderr>,
    /// The lifecycle handle (anchored process group on Unix / Job Object on Windows).
    /// Its `Drop` terminates the group.
    group: ExecProcessGroup,
    /// The command's private GitHub gateway proxy, when it asked for one. Its
    /// `Drop` (exit, kill, timeout, cancel or handover) stops the proxy and
    /// removes its directory.
    github_gateway: Option<crate::GitHubGatewayGuard>,
}

impl ContainedExec {
    /// Whether normal shell-exit teardown stopped observed remaining children.
    /// Explicit cancellation/deadline and unknown cleanup never claim this.
    #[must_use]
    pub fn background_children_stopped(&self) -> bool {
        !self.group.running && self.group.background_children_stopped
    }

    /// Waits for the direct command to exit, then tears the contained group down
    /// (Unix: SIGKILL the process group, then reap the stopped anchor fence;
    /// Windows: the Job Object is reaped on drop). Returns the command's exit status.
    ///
    /// Drain the taken `stdout`/`stderr` concurrently with this call — on Unix the
    /// group is not killed until the direct command exits, so a descendant holding a
    /// pipe open keeps it from reaching EOF until then.
    ///
    /// # Errors
    ///
    /// Propagates a wait/cleanup IO error.
    pub async fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        self.group.wait().await
    }

    /// SIGKILLs the whole contained group NOW (for cancellation or a deadline).
    /// Idempotent: a repeat call, or a call after the group already exited, is a
    /// no-op.
    ///
    /// # Errors
    ///
    /// Propagates a signal/kill IO error other than "already gone".
    pub fn terminate(&mut self) -> std::io::Result<()> {
        self.group.terminate()
    }

    /// Gives this exec (running, or exited but not yet torn down) to a
    /// successor process image, with whichever of its `stdin`/`stdout`/
    /// `stderr` handles are still open. Nothing is signaled. Every carried
    /// descriptor stays close-on-exec until [`crate::ExecHandover::prepare_exec`]
    /// runs immediately before `exec`, so a command spawned meanwhile cannot
    /// inherit the death lease or a pipe.
    ///
    /// # Errors
    ///
    /// The child's state could not be read or a pipe could not be duplicated.
    /// The exec is returned untouched, still owned by this process.
    #[cfg(unix)]
    #[allow(clippy::result_large_err)] // a cold path; the caller must get the exec back unchanged
    pub fn into_handover(mut self) -> Result<crate::ExecHandover, (Self, std::io::Error)> {
        use std::os::fd::AsFd as _;

        let prepared = (|| {
            let anchor = self.group.anchor.carried()?;
            let child = self.group.child.carried()?;
            let stdin = self
                .stdin
                .as_ref()
                .map(|pipe| pipe.as_fd().try_clone_to_owned())
                .transpose()?;
            let stdout = self
                .stdout
                .as_ref()
                .map(|pipe| pipe.as_fd().try_clone_to_owned())
                .transpose()?;
            let stderr = self
                .stderr
                .as_ref()
                .map(|pipe| pipe.as_fd().try_clone_to_owned())
                .transpose()?;
            std::io::Result::Ok((anchor, child, [stdin, stdout, stderr]))
        })();
        match prepared {
            Err(error) => Err((self, error)),
            Ok((anchor, child, pipes)) => {
                // The command outlives this process's gh proxy; its directory
                // stays, so gh in it fails instead of using another login,
                // and the successor removes it when the command ends.
                let github_gateway_dir = self
                    .github_gateway
                    .take()
                    .map(crate::github_gateway::GitHubGatewayGuard::stop_keeping_directory);
                // The duplicates keep every pipe open; these registrations go.
                self.stdin = None;
                self.stdout = None;
                self.stderr = None;
                let mut handover = self.group.finish_handover(anchor, child, pipes);
                handover.github_gateway_dir = github_gateway_dir;
                Ok(handover)
            }
        }
    }

    /// Takes over an exec a predecessor process image of this agent handed
    /// over, with its pipe ends in `stdin`/`stdout`/`stderr`.
    ///
    /// # Errors
    ///
    /// A carried descriptor or the operation cgroup could not be claimed; the
    /// operation has then been killed by its anchor.
    #[cfg(unix)]
    pub fn adopt(
        handover: &crate::ExecHandover,
        cgroups: Option<&OpCgroups>,
    ) -> std::io::Result<Self> {
        let (group, (stdin, stdout, stderr)) = ExecProcessGroup::adopt(handover, cgroups)?;
        Ok(Self {
            stdin,
            stdout,
            stderr,
            group,
            github_gateway: handover
                .github_gateway_dir
                .as_deref()
                .and_then(crate::github_gateway::GitHubGatewayGuard::adopt_kept_directory),
        })
    }
}

/// Spawns `command` inside a fresh containment group with piped stdio, returning a
/// [`ContainedExec`] whose stdin/stdout/stderr handles are taken for streaming.
///
/// `kill_on_drop` and the three piped stdio slots are configured here, so callers
/// pass a command with only program/args/cwd/env set. The containment is the #344
/// design: on Unix a stopped anchor owns the process-group id; on Windows a Job
/// Object owns the tree.
///
/// `cgroups` is the per-op OOM-isolation root: when present (Linux with isolation
/// available), the group's processes are placed into a fresh accounting leaf so
/// CPU, I/O, memory, and PID use are attributable to the operation. Page cache and
/// anonymous memory share one OOM fate, billed away from the supervisor.
/// Pass `None` where isolation is unavailable or not wanted (tests, non-Linux).
///
/// # Errors
///
/// Propagates the spawn IO error (e.g. the program is missing or not executable).
pub fn spawn_contained(
    command: tokio::process::Command,
    cgroups: Option<&OpCgroups>,
) -> std::io::Result<ContainedExec> {
    spawn_contained_with_policy(command, cgroups, OpCgroupConfig::default(), None)
}

/// Policy-aware form of [`spawn_contained`]. `requested_policy` is one
/// connection's explicit snapshot; the cgroup manager composes it with tighter
/// runner-local and ancestor host policy before the child resumes.
fn spawn_contained_with_policy(
    mut command: tokio::process::Command,
    cgroups: Option<&OpCgroups>,
    requested_policy: OpCgroupConfig,
    run_as: Option<&RunAsChild>,
) -> std::io::Result<ContainedExec> {
    command
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    let mut group = ExecProcessGroup::spawn(command, cgroups, requested_policy, run_as)?;
    #[cfg(windows)]
    let mut group = {
        if run_as.is_some() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "run_as requires Linux",
            ));
        }
        // Job Objects give the whole-tree kill; per-op cgroup leaves are Linux-only.
        let _ = (cgroups, requested_policy);
        ExecProcessGroup::spawn(command)?
    };
    let (stdin, stdout, stderr) = group.take_pipes();
    Ok(ContainedExec {
        stdin,
        stdout,
        stderr,
        group,
        github_gateway: None,
    })
}

/// The longest program name a spawn error repeats.
const PROGRAM_NAME_LIMIT: usize = 160;

/// A program name for an error message: one line, bounded, so an error can
/// never carry a whole script.
fn describe_program(program: &std::ffi::OsStr) -> String {
    let text = program.to_string_lossy();
    let line: String = text
        .chars()
        .map(|c| match c {
            c if c.is_control() => ' ',
            // The message quotes the name, so it never holds a `"` itself.
            '"' => '\'',
            c => c,
        })
        .collect();
    let line = line.trim();
    if line.chars().count() > PROGRAM_NAME_LIMIT {
        let head: String = line.chars().take(PROGRAM_NAME_LIMIT).collect();
        format!("{head}…")
    } else {
        line.to_string()
    }
}

#[async_trait]
impl Platform for NativePlatform {
    fn host_identity(&self) -> HostIdentity {
        crate::host_identity()
    }

    fn workspace_root(&self) -> String {
        self.workspace_root.to_string_lossy().into_owned()
    }

    fn operation_resource_policy_supported(&self) -> bool {
        self.cgroups.is_some()
    }

    fn run_as_supported(&self) -> bool {
        crate::run_as::supported()
    }

    fn operation_cpu_quota_supported(&self) -> bool {
        self.cgroups
            .as_ref()
            .is_some_and(|cgroups| cgroups.cpu_quota_supported())
    }

    fn desktop(&self) -> Arc<dyn DesktopBackend> {
        self.desktop.clone()
    }

    fn default_shell(&self) -> Vec<String> {
        crate::default_shell()
    }

    fn stream_registry(&self) -> Option<Arc<dyn StreamRegistry>> {
        self.stream_registry.clone()
    }

    fn browser_control_backend(&self) -> Option<Arc<dyn BrowserControlBackend>> {
        self.browser_control.clone()
    }

    fn browser_control_unavailable_reason(&self) -> Option<String> {
        self.browser_control_unavailable.clone()
    }

    async fn pty_open(&self, req: &v1::PtyOpenRequest) -> PlatformResult<v1::PtyOpenResponse> {
        let registry = self.stream_registry.as_ref().ok_or_else(|| {
            PlatformError::Unsupported("pty_open: no relay stream registrar is wired".to_string())
        })?;
        let identity = crate::run_as::resolve(&req.run_as)?;
        let mut resolved = req.clone();
        // A run-as terminal without a cwd starts where that user's login would
        // (the PTY layer picks the user's home); every other cwd resolves here.
        if !(req.cwd.is_empty() && identity.is_some()) {
            resolved.cwd = self
                .resolve_process_cwd(&req.cwd, "pty", identity.as_ref())?
                .to_string_lossy()
                .into_owned();
        }
        registry.open_pty(&resolved, &self.default_shell()).await
    }

    /// Builds the command (shell vs argv, cwd/env resolution) and spawns it
    /// inside the shared containment primitive — the streaming job path. The
    /// per-op cgroup leaf (#351) rides inside the group: placed at spawn, torn
    /// down after the anchor reap in `wait()`, and cancellation-safe in `Drop`.
    fn spawn_exec(&self, req: &v1::ExecRequest) -> PlatformResult<ContainedExec> {
        self.spawn_exec_with_policy(req, None)
    }

    #[cfg(unix)]
    fn adopt_exec(&self, handover: &crate::ExecHandover) -> std::io::Result<ContainedExec> {
        ContainedExec::adopt(handover, self.cgroups.as_deref())
    }

    fn spawn_exec_with_policy(
        &self,
        req: &v1::ExecRequest,
        policy: Option<&v1::OperationResourcePolicy>,
    ) -> PlatformResult<ContainedExec> {
        if req.command.is_empty() {
            return Err(PlatformError::Os {
                message: "exec: empty command".to_string(),
                detail: BTreeMap::new(),
            });
        }

        let identity = crate::run_as::resolve(&req.run_as)?;
        let mut cmd = if req.shell {
            crate::shell_command(&req.command)
        } else {
            // An explicitly requested `/bin/sh` starts a fallback shell when
            // it is gone, like the default shell does.
            #[cfg(unix)]
            let program = crate::system_shell::substitute(std::ffi::OsStr::new(&req.command[0]))
                .map_or_else(
                    || std::ffi::OsString::from(&req.command[0]),
                    PathBuf::into_os_string,
                );
            #[cfg(not(unix))]
            let program = std::ffi::OsString::from(&req.command[0]);
            let mut command = tokio::process::Command::new(program);
            command.args(&req.command[1..]);
            command
        };

        let cwd = self.resolve_process_cwd(&req.cwd, "exec", identity.as_ref())?;
        let run_as = identity.map(|identity| RunAsChild {
            identity,
            cwd: cwd.clone(),
        });
        if let Some(run_as) = &run_as {
            // Entered as the user by the credential hook, never here as root.
            cmd.envs(run_as.identity.login_env());
        } else {
            cmd.current_dir(&cwd);
        }
        // Scripts that start `/bin/sh` by path (Opengeni's own command
        // wrappers among them) read the fallback from here while it is gone.
        #[cfg(unix)]
        if let Some(shell) = crate::system_shell::fallback_in_use() {
            cmd.env(crate::system_shell::SYSTEM_SHELL_ENV, shell);
        }
        for (k, v) in &req.env {
            cmd.env(k, v);
        }
        // Refuse an unsupported policy before anything runs for this command
        // (the gh version check below starts gh).
        let requested_policy = requested_policy(policy)?;
        if requested_policy.has_limits()
            && self
                .cgroups
                .as_ref()
                .is_none_or(|cgroups| !cgroups.supports_policy(requested_policy))
        {
            return Err(PlatformError::Unsupported(
                "operation resource policy requires the corresponding delegated Linux cgroup-v2 controller support on the runner"
                    .to_string(),
            ));
        }
        // gh acts as the person through Your GitHub, through a proxy private
        // to this command (Capabilities.github_gateway_proxy).
        let github_gateway = req.github_gateway.as_ref().map(|request| {
            let gateway = crate::github_gateway::prepare(
                request,
                &req.env,
                run_as.as_ref().map(|run_as| &run_as.identity),
                &cwd,
            );
            for name in gateway.remove {
                cmd.env_remove(name);
            }
            for (name, value) in gateway.set {
                cmd.env(name, value);
            }
            gateway.guard
        });
        if let Some(email) = crate::default_git_email(req.env.keys()) {
            cmd.env("EMAIL", email);
        }
        // The agent's own shell tools go last, so the machine's copies win.
        if let Some(path) = crate::shell_tools::path_with_shell_tools(&req.env) {
            cmd.env("PATH", path);
        }

        // Name the program actually started (the shell in shell mode), never the
        // command text: a shell command can be a whole script.
        let program = describe_program(cmd.as_std().get_program());
        spawn_contained_with_policy(
            cmd,
            self.cgroups.as_deref(),
            requested_policy,
            run_as.as_ref(),
        )
        .map(|mut contained| {
            contained.github_gateway = github_gateway.flatten();
            contained
        })
        .map_err(|e| {
            // Quoted, so the runtime can tell a program name (which may hold
            // spaces or backslashes) from an older agent's command text.
            let context = format!("spawn or apply execution containment for program \"{program}\"");
            #[cfg(unix)]
            let context = match crate::null_device::spawn_failure_note(&e)
                .or_else(|| crate::system_shell::spawn_failure_note(&e))
            {
                Some(note) => format!("{context} ({note})"),
                None => context,
            };
            PlatformError::from_io(&context, &e)
        })
    }

    async fn exec(&self, req: &v1::ExecRequest) -> PlatformResult<v1::ExecResponse> {
        let started = Instant::now();
        // Spawn inside the shared containment primitive. `spawn_contained` (via
        // `spawn_exec`) configures piped stdio + kill_on_drop; the group's Drop
        // SIGKILLs the POSIX process group (Unix) / Job Object (Windows) on any
        // early return, incl. the timeout.
        let mut contained = self.spawn_exec(req)?;

        // Feed stdin (if any) then drop the handle so the child sees EOF.
        if req.stdin.is_empty() {
            // Close stdin immediately so a child reading stdin does not hang.
            drop(contained.stdin.take());
        } else if let Some(mut stdin) = contained.stdin.take() {
            let _ = stdin.write_all(&req.stdin).await;
            let _ = stdin.shutdown().await;
        }

        // Assemble the full reply: drain both pipes to EOF WHILE waiting for the
        // command, so large output cannot deadlock the child. `ContainedExec::wait`
        // kills the group on the direct command's exit, letting descendant-held pipes
        // reach EOF — the #344 ordering, unchanged.
        let stdout = contained.stdout.take();
        let stderr = contained.stderr.take();
        let assemble = async {
            let (status, stdout, stderr) = tokio::try_join!(
                contained.wait(),
                read_optional_pipe(stdout),
                read_optional_pipe(stderr),
            )?;
            Ok::<ExecOutput, std::io::Error>(ExecOutput {
                exit_code: status.code().unwrap_or(-1),
                stdout,
                stderr,
            })
        };

        let output = if req.timeout_ms > 0 {
            let dur = std::time::Duration::from_millis(u64::from(req.timeout_ms));
            match tokio::time::timeout(dur, assemble).await {
                Ok(out) => out.map_err(|e| PlatformError::from_io("exec wait", &e))?,
                Err(_) => {
                    // Dropping `contained` below synchronously initiates process-group
                    // cleanup before this typed timeout becomes unobservable work.
                    return Ok(v1::ExecResponse {
                        exit_code: -1,
                        stdout: prost::bytes::Bytes::new(),
                        stderr: prost::bytes::Bytes::from_static(b"timed out"),
                        timed_out: true,
                        duration_ms: elapsed_millis(started),
                        background_children_stopped: false,
                    });
                }
            }
        } else {
            assemble
                .await
                .map_err(|e| PlatformError::from_io("exec wait", &e))?
        };

        Ok(v1::ExecResponse {
            exit_code: output.exit_code,
            stdout: prost::bytes::Bytes::from(output.stdout),
            stderr: prost::bytes::Bytes::from(output.stderr),
            timed_out: false,
            duration_ms: elapsed_millis(started),
            background_children_stopped: contained.background_children_stopped(),
        })
    }

    async fn fs_read(&self, req: &v1::FsReadRequest) -> PlatformResult<v1::FsReadResponse> {
        let identity = crate::run_as::resolve(&req.run_as)?;
        let path = self.resolve_path(&req.path, identity.as_ref())?;
        let (offset, length) = (req.offset, req.length);
        crate::run_as::run(identity, move || fs_read_at(path, offset, length)).await
    }

    fn transactional_fs_write_supported(&self) -> bool {
        cfg!(any(target_os = "linux", target_os = "macos"))
    }

    fn fs_write_begin(
        &self,
        req: &v1::FsWriteBegin,
    ) -> PlatformResult<Box<dyn crate::transactional_write::TransactionalWrite>> {
        let identity = crate::run_as::resolve(&req.run_as)?;
        let path = self.resolve_path(&req.path, identity.as_ref())?;
        let Some(identity) = identity else {
            return crate::transactional_write::begin(&path, req);
        };
        // The whole transaction runs as the user (their permissions, their
        // ownership): staging, publication and the cleanup of an unpublished
        // write, with the content unnamed until the verified inode is linked.
        crate::run_as::begin_transactional_write(&identity, path, req.clone())
    }

    async fn fs_write(&self, req: &v1::FsWriteRequest) -> PlatformResult<v1::FsWriteResponse> {
        let identity = crate::run_as::resolve(&req.run_as)?;
        let path = self.resolve_path(&req.path, identity.as_ref())?;
        let req = req.clone();
        crate::run_as::run(identity, move || fs_write_at(path, req)).await
    }

    async fn fs_list(&self, req: &v1::FsListRequest) -> PlatformResult<v1::FsListResponse> {
        let identity = crate::run_as::resolve(&req.run_as)?;
        let root = self.resolve_path(&req.path, identity.as_ref())?;
        let recursive = req.recursive;
        crate::run_as::run(identity, move || async move {
            let mut entries = Vec::new();
            list_dir(&root, &root, recursive, &mut entries).await?;
            Ok(v1::FsListResponse { entries })
        })
        .await
    }

    async fn fs_mkdir(&self, req: &v1::FsMkdirRequest) -> PlatformResult<v1::FsMkdirResponse> {
        let identity = crate::run_as::resolve(&req.run_as)?;
        let path = self.resolve_path(&req.path, identity.as_ref())?;
        let (parents, mode) = (req.parents, req.mode);
        crate::run_as::run(identity, move || fs_mkdir_at(path, parents, mode)).await
    }

    async fn fs_move(&self, req: &v1::FsMoveRequest) -> PlatformResult<v1::FsMoveResponse> {
        let identity = crate::run_as::resolve(&req.run_as)?;
        let from = self.resolve_path(&req.from, identity.as_ref())?;
        let to = self.resolve_path(&req.to, identity.as_ref())?;
        let overwrite = req.overwrite;
        crate::run_as::run(identity, move || fs_move_at(from, to, overwrite)).await
    }

    async fn fs_stat(&self, req: &v1::FsStatRequest) -> PlatformResult<v1::FsStatResponse> {
        let identity = crate::run_as::resolve(&req.run_as)?;
        let path = self.resolve_path(&req.path, identity.as_ref())?;
        let requested = req.path.clone();
        crate::run_as::run(identity, move || fs_stat_at(path, requested)).await
    }

    async fn fs_remove(&self, req: &v1::FsRemoveRequest) -> PlatformResult<v1::FsRemoveResponse> {
        let identity = crate::run_as::resolve(&req.run_as)?;
        let path = self.resolve_path(&req.path, identity.as_ref())?;
        let recursive = req.recursive;
        crate::run_as::run(identity, move || fs_remove_at(path, recursive)).await
    }
}

async fn fs_read_at(path: PathBuf, offset: u64, length: u64) -> PlatformResult<v1::FsReadResponse> {
    let (content, total_size) = crate::spawn_blocking_reserved(move || {
        use std::io::{copy, sink, Read};

        let read = || -> std::io::Result<(Vec<u8>, u64)> {
            let mut file = std::fs::File::open(&path)?;
            // Drain unrequested bytes without retaining them. Metadata is
            // not the byte count for procfs/sysfs and other virtual files;
            // keep the existing actual-stream total_size contract.
            let skipped = copy(&mut file.by_ref().take(offset), &mut sink())?;
            let mut content = Vec::new();
            let selected = if length == 0 {
                file.read_to_end(&mut content)?
            } else {
                file.by_ref().take(length).read_to_end(&mut content)?
            };
            let remaining = copy(&mut file, &mut sink())?;
            Ok((content, skipped + selected as u64 + remaining))
        };
        read().map_err(|e| PlatformError::from_io(&format!("read {}", path.display()), &e))
    })
    .await
    .map_err(|e| PlatformError::os(format!("file read task failed: {e}")))??;

    Ok(v1::FsReadResponse {
        content: prost::bytes::Bytes::from(content),
        total_size,
    })
}

async fn fs_write_at(
    path: PathBuf,
    req: v1::FsWriteRequest,
) -> PlatformResult<v1::FsWriteResponse> {
    if req.create_parents {
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|e| {
                PlatformError::from_io(&format!("mkdir -p {}", parent.display()), &e)
            })?;
        }
    }

    let mut opts = tokio::fs::OpenOptions::new();
    opts.write(true).create(true);
    if req.append {
        opts.append(true);
    } else {
        opts.truncate(true);
    }
    apply_mode(&mut opts, req.mode);

    let mut file = opts
        .open(&path)
        .await
        .map_err(|e| PlatformError::from_io(&format!("open {}", path.display()), &e))?;
    file.write_all(&req.content)
        .await
        .map_err(|e| PlatformError::from_io(&format!("write {}", path.display()), &e))?;
    file.flush()
        .await
        .map_err(|e| PlatformError::from_io(&format!("flush {}", path.display()), &e))?;

    Ok(v1::FsWriteResponse {
        bytes_written: req.content.len() as u64,
    })
}

async fn fs_mkdir_at(
    path: PathBuf,
    parents: bool,
    mode: u32,
) -> PlatformResult<v1::FsMkdirResponse> {
    let result = if parents {
        tokio::fs::create_dir_all(&path).await
    } else {
        tokio::fs::create_dir(&path).await
    };
    result.map_err(|e| PlatformError::from_io(&format!("mkdir {}", path.display()), &e))?;
    set_mode(&path, mode).await?;
    Ok(v1::FsMkdirResponse {})
}

async fn fs_move_at(
    from: PathBuf,
    to: PathBuf,
    overwrite: bool,
) -> PlatformResult<v1::FsMoveResponse> {
    if !overwrite && tokio::fs::try_exists(&to).await.unwrap_or(false) {
        return Err(PlatformError::Os {
            message: format!("move: destination exists: {}", to.display()),
            detail: BTreeMap::new(),
        });
    }
    tokio::fs::rename(&from, &to).await.map_err(|e| {
        PlatformError::from_io(&format!("move {} -> {}", from.display(), to.display()), &e)
    })?;
    Ok(v1::FsMoveResponse {})
}

async fn fs_stat_at(path: PathBuf, requested: String) -> PlatformResult<v1::FsStatResponse> {
    match tokio::fs::symlink_metadata(&path).await {
        Ok(meta) => {
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            Ok(v1::FsStatResponse {
                exists: true,
                entry: Some(metadata_to_entry(&name, &requested, &meta)),
            })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(v1::FsStatResponse {
            exists: false,
            entry: None,
        }),
        Err(e) => Err(PlatformError::from_io(
            &format!("stat {}", path.display()),
            &e,
        )),
    }
}

async fn fs_remove_at(path: PathBuf, recursive: bool) -> PlatformResult<v1::FsRemoveResponse> {
    let meta = tokio::fs::symlink_metadata(&path)
        .await
        .map_err(|e| PlatformError::from_io(&format!("stat {}", path.display()), &e))?;
    let result = if meta.is_dir() {
        if recursive {
            tokio::fs::remove_dir_all(&path).await
        } else {
            tokio::fs::remove_dir(&path).await
        }
    } else {
        tokio::fs::remove_file(&path).await
    };
    result.map_err(|e| PlatformError::from_io(&format!("remove {}", path.display()), &e))?;
    Ok(v1::FsRemoveResponse {})
}

/// Recursively (or shallowly) lists a directory into `entries`, with each
/// entry's `path` relative to `root`.
///
/// A listing is not atomic: another process may remove an entry after the
/// directory read returned its name (Git's short-lived `.gitconfig.lock`, a
/// build's temp file). Such an entry no longer exists, so it is left out, as
/// is a subdirectory removed before or while it is read. Only the directory
/// the caller asked for (`root`) reports its own absence as not found.
///
/// On Windows an entry's metadata comes with the directory read, so a removed
/// file cannot fail the listing; a subdirectory still being deleted, though,
/// cannot be opened and reports access denied, which stays an error because
/// it cannot be told apart from a real permission problem.
///
/// Some targets (musl) stat an entry by its full path rather than through the
/// open directory, so a directory renamed or removed mid-listing makes every
/// later entry look removed. When anything was left out, the directory itself
/// is checked again: if it is gone, `root` reports not found and a nested
/// directory is left out whole, its own entry included, rather than listed
/// partly or empty. A directory replaced by a file is treated the same way,
/// except that `root` then reports that it is no longer a directory.
fn list_dir<'a>(
    root: &'a Path,
    dir: &'a Path,
    recursive: bool,
    entries: &'a mut Vec<v1::FsEntry>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = PlatformResult<Listed>> + Send + 'a>> {
    Box::pin(async move {
        let nested = dir != root;
        let start = entries.len();
        let mut left_out = false;
        let mut rd = match tokio::fs::read_dir(dir).await {
            Ok(rd) => rd,
            Err(e) if nested && (is_not_found(&e) || is_not_a_directory(&e)) => {
                return Ok(Listed::Gone)
            }
            Err(e) => {
                return Err(PlatformError::from_io(
                    &format!("readdir {}", dir.display()),
                    &e,
                ))
            }
        };
        loop {
            let de = match rd.next_entry().await {
                Ok(Some(de)) => de,
                Ok(None) => break,
                Err(e) if nested && is_not_found(&e) => {
                    left_out = true;
                    break;
                }
                Err(e) => {
                    return Err(PlatformError::from_io(
                        &format!("readdir {}", dir.display()),
                        &e,
                    ))
                }
            };
            let full = de.path();
            let meta = match de.metadata().await {
                Ok(meta) => meta,
                // Not a directory: the directory being listed was replaced by
                // a file, so this entry is gone too (musl stats by path).
                Err(e) if is_not_found(&e) || is_not_a_directory(&e) => {
                    left_out = true;
                    continue;
                }
                Err(e) => {
                    return Err(PlatformError::from_io(
                        &format!("stat {}", full.display()),
                        &e,
                    ))
                }
            };
            let rel = full
                .strip_prefix(root)
                .unwrap_or(&full)
                .to_string_lossy()
                .into_owned();
            let name = de.file_name().to_string_lossy().into_owned();
            let at = entries.len();
            entries.push(metadata_to_entry(&name, &rel, &meta));
            if recursive && meta.is_dir() {
                match list_dir(root, &full, recursive, entries).await? {
                    Listed::Complete => {}
                    Listed::LeftOut => left_out = true,
                    Listed::Gone => {
                        entries.truncate(at);
                        left_out = true;
                    }
                }
            }
        }
        if !left_out {
            return Ok(Listed::Complete);
        }
        // A nested directory was entered as a real directory, never through a
        // symlink; the listed directory itself may be reached through one.
        let now = if nested {
            tokio::fs::symlink_metadata(dir).await
        } else {
            tokio::fs::metadata(dir).await
        };
        let gone = match now {
            Err(e) if is_not_found(&e) => e,
            Ok(meta) if !meta.is_dir() => {
                std::io::Error::other(format!("{} is no longer a directory", dir.display()))
            }
            _ => return Ok(Listed::LeftOut),
        };
        if !nested {
            return Err(PlatformError::from_io(
                &format!("readdir {}", dir.display()),
                &gone,
            ));
        }
        entries.truncate(start);
        Ok(Listed::Gone)
    })
}

/// What [`list_dir`] found while listing one directory.
enum Listed {
    /// Every entry it read was listed.
    Complete,
    /// It left out entries that vanished; the directory itself is still there.
    LeftOut,
    /// The nested directory is gone (or no longer a directory) and none of
    /// its entries were listed.
    Gone,
}

fn is_not_found(e: &std::io::Error) -> bool {
    e.kind() == std::io::ErrorKind::NotFound
}

/// `ErrorKind::NotADirectory` needs Rust 1.83; the agent supports 1.82.
fn is_not_a_directory(e: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        e.raw_os_error() == Some(nix::errno::Errno::ENOTDIR as i32)
    }
    #[cfg(not(unix))]
    {
        let _ = e;
        false
    }
}

/// Converts filesystem metadata into a wire [`v1::FsEntry`].
fn metadata_to_entry(name: &str, rel_path: &str, meta: &std::fs::Metadata) -> v1::FsEntry {
    let kind = if meta.file_type().is_symlink() {
        v1::FsEntryKind::Symlink
    } else if meta.is_dir() {
        v1::FsEntryKind::Directory
    } else {
        v1::FsEntryKind::File
    };
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX));

    v1::FsEntry {
        name: name.to_string(),
        path: rel_path.to_string(),
        kind: kind as i32,
        size: meta.len(),
        modified_ms,
        mode: file_mode(meta),
    }
}

// --- Per-OS mode helpers (POSIX permission bits where they exist) ------------

#[cfg(unix)]
fn file_mode(meta: &std::fs::Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode()
}

#[cfg(not(unix))]
fn file_mode(_meta: &std::fs::Metadata) -> u32 {
    0
}

#[cfg(unix)]
fn apply_mode(opts: &mut tokio::fs::OpenOptions, mode: u32) {
    // `tokio::fs::OpenOptions` exposes `mode` as an inherent method on unix, so no
    // `OpenOptionsExt` import is needed (unlike `std::fs::OpenOptions`).
    if mode != 0 {
        opts.mode(mode);
    }
}

#[cfg(not(unix))]
fn apply_mode(_opts: &mut tokio::fs::OpenOptions, _mode: u32) {
    // POSIX modes are a no-op on non-unix targets.
}

#[cfg(unix)]
async fn set_mode(path: &Path, mode: u32) -> PlatformResult<()> {
    use std::os::unix::fs::PermissionsExt;
    if mode == 0 {
        return Ok(());
    }
    tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
        .await
        .map_err(|e| PlatformError::from_io(&format!("chmod {}", path.display()), &e))
}

#[cfg(not(unix))]
async fn set_mode(_path: &Path, _mode: u32) -> PlatformResult<()> {
    Ok(())
}

/// Milliseconds elapsed since `start`, saturated into a `u64` (so an absurdly
/// long-running op can never overflow the wire field). Centralizes the one cast
/// the exec path needs for `duration_ms`.
fn elapsed_millis(start: Instant) -> u64 {
    u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use opengeni_agent_proto::v1::{
        ExecRequest, FsListRequest, FsMkdirRequest, FsMoveRequest, FsReadRequest, FsRemoveRequest,
        FsStatRequest, FsWriteRequest,
    };

    /// A platform rooted at a fresh temp dir, plus the dir guard (kept alive so it
    /// is not reaped while the test runs).
    fn rooted() -> (NativePlatform, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let platform = NativePlatform::with_root(dir.path());
        (platform, dir)
    }

    fn rooted_with_home() -> (NativePlatform, tempfile::TempDir, tempfile::TempDir) {
        let root = tempfile::tempdir().expect("root tempdir");
        let home = tempfile::tempdir().expect("home tempdir");
        let mut platform = NativePlatform::with_root(root.path());
        platform.home_dir = Some(home.path().to_path_buf());
        (platform, root, home)
    }

    #[tokio::test]
    async fn a_browser_request_reports_why_browsers_cannot_run_here() {
        let request = v1::BrowserControlEnsureRequest::default();
        let (platform, _dir) = rooted();
        let unknown = platform.browser_control_ensure(&request).await.unwrap_err();
        assert!(matches!(unknown, PlatformError::Unsupported(ref message)
            if message.contains("browser controller sidecar is unavailable")));
        assert!(unknown.to_agent_error().detail.is_empty());
        let platform = platform.with_browser_control_unavailable("no loader here");
        let known = platform.browser_control_ensure(&request).await.unwrap_err();
        assert!(
            matches!(known, PlatformError::UnsupportedPlatform(ref message) if message == "no loader here")
        );
        assert_eq!(
            known
                .to_agent_error()
                .detail
                .get(crate::UNSUPPORTED_DETAIL_KEY)
                .map(String::as_str),
            Some(crate::UNSUPPORTED_PLATFORM)
        );
    }

    #[test]
    fn workspace_root_keeps_a_chosen_directory_and_replaces_a_filesystem_root() {
        // Host-native absolute paths: a Windows path needs its drive.
        let (root, home, work) = if cfg!(windows) {
            (r"C:\", r"C:\Users\me", r"C:\srv\work")
        } else {
            ("/", "/Users/me", "/srv/work")
        };
        let home = Path::new(home);
        assert_eq!(
            resolve_workspace_root(Some(PathBuf::from(work)), Some(home), None),
            PathBuf::from(work)
        );
        assert_eq!(
            resolve_workspace_root(Some(PathBuf::from(root)), Some(home), None),
            home.to_path_buf()
        );
        assert_eq!(
            resolve_workspace_root(None, Some(home), None),
            home.to_path_buf()
        );
        // Without a usable home there is nothing better than the directory we have.
        assert_eq!(
            resolve_workspace_root(Some(PathBuf::from(root)), None, None),
            PathBuf::from(root)
        );
        assert_eq!(
            resolve_workspace_root(Some(PathBuf::from(root)), Some(Path::new(root)), None),
            PathBuf::from(root)
        );
        assert_eq!(
            resolve_workspace_root(Some(PathBuf::from(root)), Some(Path::new("relative")), None),
            PathBuf::from(root)
        );
    }

    #[test]
    fn workspace_root_replaces_the_windows_system_directory() {
        // Host-native absolute paths; the comparison ignores case and separators.
        let (system, launch, home, other) = if cfg!(windows) {
            (
                r"C:\Windows",
                r"C:\WINDOWS\system32",
                r"C:\Users\me",
                r"C:\WindowsApps",
            )
        } else {
            ("/Windows", "/WINDOWS/system32", "/Users/me", "/WindowsApps")
        };
        let (system, home) = (Path::new(system), Path::new(home));
        // A service started in the system directory works from the user's home.
        assert_eq!(
            resolve_workspace_root(Some(PathBuf::from(launch)), Some(home), Some(system)),
            home.to_path_buf()
        );
        // A sibling that merely shares the prefix is kept.
        assert_eq!(
            resolve_workspace_root(Some(PathBuf::from(other)), Some(home), Some(system)),
            PathBuf::from(other)
        );
        // A system account's profile lives under the system directory too, so it
        // is no better: keep the launch directory.
        let system_profile = system.join("system32").join("config").join("systemprofile");
        assert_eq!(
            resolve_workspace_root(
                Some(PathBuf::from(launch)),
                Some(&system_profile),
                Some(system)
            ),
            PathBuf::from(launch)
        );
    }

    /// A service manager that starts the agent at `/` (launchd without a
    /// `WorkingDirectory`) must still give it a writable workspace: the process
    /// moves into the user's home and reports that as its workspace root. Runs in
    /// a child copy of this test binary because the working directory is
    /// process-wide.
    #[cfg(unix)]
    #[test]
    fn agent_started_at_the_filesystem_root_works_in_the_users_home() {
        const CHILD: &str = "OPENGENI_TEST_FILESYSTEM_ROOT_CWD_CHILD";
        if std::env::var_os(CHILD).is_some() {
            let moved = adopt_workspace_working_directory().expect("adopt home");
            let platform = NativePlatform::new();
            println!("moved={}", moved.is_some());
            println!("cwd={}", std::env::current_dir().expect("cwd").display());
            println!("root={}", platform.workspace_root());
            return;
        }
        let home = tempfile::tempdir().expect("home tempdir");
        let home_path = home.path().canonicalize().expect("canonical home");
        let output = std::process::Command::new(std::env::current_exe().expect("test binary"))
            .args([
                "--exact",
                "native::tests::agent_started_at_the_filesystem_root_works_in_the_users_home",
                "--nocapture",
                "--test-threads=1",
            ])
            .current_dir("/")
            .env(CHILD, "1")
            .env("HOME", &home_path)
            .env_remove("USERPROFILE")
            .output()
            .expect("run child test");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(output.status.success(), "child failed: {stdout}");
        assert!(stdout.contains("moved=true"), "{stdout}");
        assert!(
            stdout.contains(&format!("cwd={}\n", home_path.display())),
            "{stdout}"
        );
        assert!(
            stdout.contains(&format!("root={}\n", home_path.display())),
            "{stdout}"
        );
    }

    /// TEST-ONLY NixOS-sandbox fork/exec transient-ENOENT mitigation.
    ///
    /// Under the default parallel `cargo test`, this NixOS sandbox intermittently
    /// fails a `fork`/`exec` of a *known-present* binary (`/bin/sh`) with
    /// `ENOENT` ("No such file or directory", os error 2) purely from concurrent
    /// subprocess churn — re-running the same test with `--test-threads=1` always
    /// passes. It is NOT a code bug (production agents on normal Linux never hit
    /// it), but a non-deterministic gate is unacceptable, so the test harness
    /// retries the spawn a few times when — and ONLY when — the failure is that
    /// transient spawn ENOENT for a binary the caller KNOWS is installed.
    ///
    /// This is strictly a `#[cfg(test)]` helper: production exec paths are
    /// untouched, so a user command that genuinely does not exist still returns
    /// `NotFound` immediately with no masking. Callers must only wrap spawns of
    /// binaries they have already confirmed are present (the exec tests gate on
    /// the platform shell); tests that deliberately assert
    /// `NotFound` for a missing target must NOT route through here.
    async fn retry_transient_spawn<T, F, Fut>(mut op: F) -> PlatformResult<T>
    where
        F: FnMut() -> Fut,
        Fut: std::future::Future<Output = PlatformResult<T>>,
    {
        const MAX_ATTEMPTS: u32 = 6;
        for attempt in 1..=MAX_ATTEMPTS {
            match op().await {
                Ok(value) => return Ok(value),
                Err(err) if attempt < MAX_ATTEMPTS && is_transient_spawn_enoent(&err) => {
                    tokio::time::sleep(std::time::Duration::from_millis(5 * u64::from(attempt)))
                        .await;
                }
                Err(err) => return Err(err),
            }
        }
        unreachable!("the loop returns on the final attempt")
    }

    /// True only for the NixOS-sandbox transient spawn `ENOENT` described on
    /// [`retry_transient_spawn`]: an error whose message is from a *spawn* context
    /// (`spawn git`, `spawn <cmd>`) and carries the os-error-2 signature. A genuine
    /// missing-file/missing-ref `NotFound` (e.g. an `fs_read` of a path that does
    /// not exist) has no `spawn` context and is therefore never matched, so those
    /// assertions keep failing/asserting immediately.
    fn is_transient_spawn_enoent(err: &PlatformError) -> bool {
        let message = match err {
            PlatformError::NotFound(m) => m.as_str(),
            PlatformError::Os { message, .. } => message.as_str(),
            _ => return false,
        };
        message.contains("spawn")
            && (message.contains("os error 2") || message.contains("No such file or directory"))
    }

    /// argv for a portable "print a fixed string" used by the exec tests.
    ///
    /// Uses the shell's `echo` BUILTIN (`shell = true`) rather than spawning
    /// `printf`/`echo` as a coreutil: on NixOS there is no `/bin/printf` (coreutils
    /// live in the nix profile) and, under heavy parallel test load, a coreutil
    /// fork/exec intermittently ENOENTs in this sandbox. A shell builtin needs no
    /// second fork, the platform shell is a stable absolute path (`/bin/sh`,
    /// `cmd.exe`), and the test still asserts real stdout capture (the callers use
    /// `contains`, tolerating `echo`'s trailing newline).
    fn echo_request(text: &str) -> ExecRequest {
        ExecRequest {
            command: vec![format!("echo {text}")],
            shell: true,
            ..Default::default()
        }
    }

    const EXEC_DESCENDANT_PID_FILE_ENV: &str = "OPENGENI_TEST_EXEC_DESCENDANT_PID_FILE";

    /// Names how the re-executed child hides `/dev` (`rw` or `ro` tmpfs).
    #[cfg(target_os = "linux")]
    const HIDDEN_NULL_DEVICE_MODE_ENV: &str = "OPENGENI_TEST_HIDDEN_NULL_DEVICE_MODE";
    /// The parent's mount namespace, so the child can prove it is in another one
    /// before it mounts anything over `/dev`.
    #[cfg(target_os = "linux")]
    const HIDDEN_NULL_DEVICE_PARENT_NS_ENV: &str = "OPENGENI_TEST_HIDDEN_NULL_DEVICE_PARENT_NS";

    /// The `unshare` arguments that give a child a private mount namespace it
    /// may mount in: a plain mount namespace when the tests run as root, else a
    /// rootless user namespace. `None` where neither is permitted.
    #[cfg(target_os = "linux")]
    fn private_mount_namespace_args() -> Option<&'static [&'static str]> {
        const ROOTLESS: &[&str] = &["--user", "--map-root-user", "--mount"];
        const ROOT: &[&str] = &["--mount", "--propagation", "private"];
        let works = |args: &[&str]| {
            std::process::Command::new("unshare")
                .args(args)
                .arg("true")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        };
        // Real root tries its own form first: in a rootless user namespace it
        // would no longer be real root, so the repair would never be checked.
        if nix::unistd::geteuid().is_root() && works(ROOT) {
            Some(ROOT)
        } else if works(ROOTLESS) {
            Some(ROOTLESS)
        } else {
            None
        }
    }

    /// Regression: a chat's command ran `rm -rf /dev/null` as root on a compute
    /// box, and every later process start failed with "not found: spawn or apply
    /// execution containment" until the box was rebooted. The agent must keep
    /// starting programs once `/dev/null` is gone, whether or not it can put the
    /// device back (`rw`: repair allowed as real root; `ro`: never repairable).
    /// Skips where no private mount namespace is permitted, unless
    /// `OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE` is set (Linux agent CI).
    #[cfg(target_os = "linux")]
    #[test]
    fn exec_starts_programs_after_dev_null_is_removed() {
        let Some(namespace) = private_mount_namespace_args() else {
            assert!(
                std::env::var_os("OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE")
                    .is_none_or(|value| value.is_empty()),
                "OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE is set, but this machine permits no private mount namespace"
            );
            eprintln!("skipping: this machine permits no private mount namespace");
            return;
        };
        let parent_ns = std::fs::read_link("/proc/self/ns/mnt").expect("own mount namespace");
        for mode in ["rw", "ro"] {
            let output = std::process::Command::new("unshare")
                .args(namespace)
                .arg(std::env::current_exe().expect("current test executable"))
                .args([
                    "--ignored",
                    "--exact",
                    "native::tests::hidden_null_device_child",
                    "--nocapture",
                    "--test-threads=1",
                ])
                .env(HIDDEN_NULL_DEVICE_MODE_ENV, mode)
                .env(HIDDEN_NULL_DEVICE_PARENT_NS_ENV, &parent_ns)
                .output()
                .expect("run the hidden /dev child");
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(
                output.status.success() && stdout.contains("1 passed"),
                "mode {mode}: the child failed\nstdout:\n{stdout}\nstderr:\n{stderr}"
            );
        }
    }

    /// Runs only when re-executed by
    /// [`exec_starts_programs_after_dev_null_is_removed`]: hides `/dev` behind an
    /// empty tmpfs in this private mount namespace, then starts a program.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    #[ignore = "re-executed inside a private mount namespace by exec_starts_programs_after_dev_null_is_removed"]
    async fn hidden_null_device_child() {
        let Ok(mode) = std::env::var(HIDDEN_NULL_DEVICE_MODE_ENV) else {
            return;
        };
        let parent_ns = std::env::var_os(HIDDEN_NULL_DEVICE_PARENT_NS_ENV)
            .expect("the parent's mount namespace");
        let own_ns = std::fs::read_link("/proc/self/ns/mnt").expect("own mount namespace");
        assert_ne!(
            own_ns.as_os_str(),
            parent_ns.as_os_str(),
            "refusing to hide /dev outside a private mount namespace"
        );
        // The agent is up (platform built) before the device disappears.
        let (platform, _dir) = rooted();
        let mounted = std::process::Command::new("mount")
            .args(["-t", "tmpfs", "-o", &mode, "none", "/dev"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("run mount");
        assert!(mounted.success(), "mount an empty /dev");
        assert!(!Path::new("/dev/null").exists(), "/dev/null must be gone");

        // `Command::output` opens /dev/null by path for stdin. This changes
        // nothing, so the exec below still meets the missing device.
        let bare = std::process::Command::new("true").output();
        assert!(
            bare.as_ref()
                .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound),
            "{bare:?}"
        );

        let response = platform
            .exec(&echo_request("still-starts"))
            .await
            .expect("a program starts after /dev/null was removed");
        assert!(
            String::from_utf8_lossy(&response.stdout).contains("still-starts"),
            "stdout: {:?}",
            response.stdout
        );
        let state = crate::null_device::inspect(Path::new("/dev/null"));
        if mode == "ro" {
            assert_eq!(state, crate::null_device::NullDeviceState::Missing);
        } else if nix::unistd::geteuid().is_root() && in_initial_user_namespace() {
            // Real root may mknod, so the agent puts the device back.
            assert_eq!(state, crate::null_device::NullDeviceState::Healthy);
        }
        eprintln!("mode {mode}: /dev/null afterwards: {state:?}");

        // The agent's other program starts (self-update check, metrics,
        // service probes, app launch) hand `Command::output` the retained
        // device instead. Checked after exec, so exec's own repair is what the
        // checks above saw; in `ro` the device is still missing here.
        let probed = std::process::Command::new("true")
            .stdin(crate::discarded_stdio())
            .output()
            .expect("a program starts with the retained null device");
        assert!(probed.status.success());
        if mode == "ro" {
            assert_eq!(
                crate::null_device::inspect(Path::new("/dev/null")),
                crate::null_device::NullDeviceState::Missing
            );
        }
    }

    /// Whether this process's root is the machine's root, not a user
    /// namespace's (which may not create device nodes).
    #[cfg(target_os = "linux")]
    fn in_initial_user_namespace() -> bool {
        std::fs::read_to_string("/proc/self/uid_map")
            .is_ok_and(|map| map.split_whitespace().collect::<Vec<_>>() == ["0", "0", "4294967295"])
    }

    /// Names how the re-executed child hides `/bin/sh`: `rw` (a fallback
    /// shell remains and `/bin/sh` may be restored), `ro` (a fallback remains,
    /// nothing may be restored) or `none` (no shell remains).
    #[cfg(target_os = "linux")]
    const HIDDEN_SHELL_MODE_ENV: &str = "OPENGENI_TEST_HIDDEN_SHELL_MODE";

    /// Regression: a chat's command ran `mv /bin/sh …` as root on a compute
    /// box, and every later command failed with "not found: spawn or apply
    /// execution containment …" (the shell and the exec anchor are both
    /// `/bin/sh`), across restarts, because the root disk keeps the damage.
    /// The agent must keep running commands with dash or bash, put `/bin/sh`
    /// back where it may, and name the missing shell when none is left.
    /// Skips where no private mount namespace is permitted, unless
    /// `OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE` is set (Linux agent CI).
    #[cfg(target_os = "linux")]
    #[test]
    fn exec_runs_commands_after_bin_sh_is_moved_away() {
        let Some(namespace) = private_mount_namespace_args() else {
            assert!(
                std::env::var_os("OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE")
                    .is_none_or(|value| value.is_empty()),
                "OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE is set, but this machine permits no private mount namespace"
            );
            eprintln!("skipping: this machine permits no private mount namespace");
            return;
        };
        let parent_ns = std::fs::read_link("/proc/self/ns/mnt").expect("own mount namespace");
        for mode in ["rw", "ro", "none"] {
            let output = std::process::Command::new("unshare")
                .args(namespace)
                .arg(std::env::current_exe().expect("current test executable"))
                .args([
                    "--ignored",
                    "--exact",
                    "native::tests::hidden_shell_child",
                    "--nocapture",
                    "--test-threads=1",
                ])
                .env(HIDDEN_SHELL_MODE_ENV, mode)
                .env(HIDDEN_NULL_DEVICE_PARENT_NS_ENV, &parent_ns)
                .output()
                .expect("run the hidden /bin/sh child");
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(
                output.status.success() && stdout.contains("1 passed"),
                "mode {mode}: the child failed\nstdout:\n{stdout}\nstderr:\n{stderr}"
            );
        }
    }

    /// Runs only when re-executed by
    /// [`exec_runs_commands_after_bin_sh_is_moved_away`]: in this private
    /// mount namespace, hides the directory holding `/bin/sh` (and, on a
    /// merged-`/usr` system, every shell in it) behind a tmpfs that holds at
    /// most one fallback shell, then runs commands.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    #[ignore = "re-executed inside a private mount namespace by exec_runs_commands_after_bin_sh_is_moved_away"]
    #[allow(clippy::too_many_lines)] // one ordered scenario per mode
    async fn hidden_shell_child() {
        use std::os::unix::fs::PermissionsExt;

        let Ok(mode) = std::env::var(HIDDEN_SHELL_MODE_ENV) else {
            return;
        };
        let parent_ns = std::env::var_os(HIDDEN_NULL_DEVICE_PARENT_NS_ENV)
            .expect("the parent's mount namespace");
        let own_ns = std::fs::read_link("/proc/self/ns/mnt").expect("own mount namespace");
        assert_ne!(
            own_ns.as_os_str(),
            parent_ns.as_os_str(),
            "refusing to hide /bin outside a private mount namespace"
        );
        let system = Path::new("/bin/sh");
        let bin = std::fs::canonicalize(system.parent().expect("/bin")).expect("canonical /bin");
        // The first fallback that exists now, kept to be put back under the
        // tmpfs at the same name.
        let fallback = HIDDEN_SHELL_FALLBACKS
            .iter()
            .map(Path::new)
            .find(|shell| executable_file(shell))
            .expect("the test machine has dash or bash");
        let fallback_bytes =
            std::fs::read(std::fs::canonicalize(fallback).expect("fallback")).expect("read it");
        let fallback_name = fallback.file_name().expect("a file name");
        // Opengeni's command wrappers re-execute the shell through setsid.
        let setsid_bytes = std::fs::read(std::fs::canonicalize(which("setsid")).expect("setsid"))
            .expect("read setsid");
        // `mount` itself is usually in the hidden directory: keep a copy.
        let tools = tempfile::tempdir().expect("tempdir");
        let mount = tools.path().join("mount");
        std::fs::copy(
            std::fs::canonicalize(which("mount")).expect("mount"),
            &mount,
        )
        .expect("copy mount");

        // The agent is up (platform built) before the shell disappears.
        let (platform, _dir) = rooted();
        let mounted = std::process::Command::new(&mount)
            .args(["-t", "tmpfs", "-o", "rw", "none"])
            .arg(&bin)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("run mount");
        assert!(mounted.success(), "mount an empty {}", bin.display());
        assert!(
            std::fs::symlink_metadata(system).is_err(),
            "/bin/sh must be gone"
        );
        if mode != "none" {
            let kept = bin.join(fallback_name);
            std::fs::write(&kept, &fallback_bytes).expect("put the fallback back");
            std::fs::set_permissions(&kept, std::fs::Permissions::from_mode(0o755)).expect("chmod");
            assert!(executable_file(fallback));
            let setsid = bin.join("setsid");
            std::fs::write(&setsid, &setsid_bytes).expect("put setsid back");
            std::fs::set_permissions(&setsid, std::fs::Permissions::from_mode(0o755))
                .expect("chmod");
        }
        if mode == "ro" {
            let remounted = std::process::Command::new(&mount)
                // Only the mount's flags: a user namespace may not remount
                // the tmpfs itself.
                .args(["-o", "remount,ro,bind"])
                .arg(&bin)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .expect("run mount");
            assert!(remounted.success(), "remount {} read-only", bin.display());
        }
        // The fallback the agent should now pick (on a merged-`/usr` system,
        // the one just put back; elsewhere one outside the hidden directory).
        let expected = HIDDEN_SHELL_FALLBACKS
            .iter()
            .map(Path::new)
            .find(|shell| executable_file(shell));

        let explicit = ExecRequest {
            command: vec![
                system.display().to_string(),
                "-c".to_string(),
                "echo explicit-sh".to_string(),
            ],
            ..Default::default()
        };
        if mode == "none" {
            if let Some(left) = expected {
                eprintln!(
                    "skipping mode none: {} is outside the hidden directory",
                    left.display()
                );
                return;
            }
            let error = platform
                .exec(&echo_request("no-shell"))
                .await
                .expect_err("nothing can start without a shell");
            let message = error.to_string();
            assert!(
                message.contains(&format!(
                    "spawn or apply execution containment for program \"{}\" ({})",
                    system.display(),
                    HIDDEN_SHELL_NOTE
                )),
                "{message}"
            );
            assert!(!message.contains("echo no-shell"), "{message}");
            eprintln!("mode {mode}: {message}");
            return;
        }

        let response = platform
            .exec(&echo_request("still-runs"))
            .await
            .expect("a shell command runs after /bin/sh was moved away");
        assert_eq!(
            String::from_utf8_lossy(&response.stdout).trim(),
            "still-runs"
        );
        let response = platform
            .exec(&explicit)
            .await
            .expect("an explicit /bin/sh command runs after it was moved away");
        assert_eq!(
            String::from_utf8_lossy(&response.stdout).trim(),
            "explicit-sh"
        );
        // A wrapper that starts the shell by path, as Opengeni's command
        // wrappers do, gets the fallback from the agent while /bin/sh is gone.
        let response = platform
            .exec(&ExecRequest {
                command: vec![
                    r#"exec setsid "${OPENGENI_SYSTEM_SHELL:-/bin/sh}" -c 'echo via-setsid'"#
                        .to_string(),
                ],
                shell: true,
                ..Default::default()
            })
            .await
            .expect("a setsid re-exec runs after /bin/sh was moved away");
        assert_eq!(
            String::from_utf8_lossy(&response.stdout).trim(),
            "via-setsid",
            "exit {:?}, stderr {}",
            response.exit_code,
            String::from_utf8_lossy(&response.stderr)
        );

        let link = std::fs::read_link(system).ok();
        if mode == "ro" {
            assert_eq!(link, None, "a read-only /bin is never changed");
        } else if nix::unistd::geteuid().is_root() {
            // Root restores /bin/sh as a link to the fallback it used.
            assert_eq!(link.as_deref(), expected);
            assert!(executable_file(system));
        }
        eprintln!("mode {mode}: /bin/sh afterwards: {link:?}");
    }

    /// Where the agent looks for a shell once `/bin/sh` is gone, in order.
    #[cfg(target_os = "linux")]
    const HIDDEN_SHELL_FALLBACKS: [&str; 4] =
        ["/bin/dash", "/usr/bin/dash", "/bin/bash", "/usr/bin/bash"];
    /// The note a start carries when no shell is left.
    #[cfg(target_os = "linux")]
    const HIDDEN_SHELL_NOTE: &str = "the shell /bin/sh is missing and no dash or bash was found";

    /// Whether `path` is a file this process may execute.
    #[cfg(target_os = "linux")]
    fn executable_file(path: &Path) -> bool {
        std::fs::metadata(path).is_ok_and(|meta| meta.is_file())
            && nix::unistd::access(path, nix::unistd::AccessFlags::X_OK).is_ok()
    }

    /// The first `name` on `PATH`.
    #[cfg(target_os = "linux")]
    fn which(name: &str) -> PathBuf {
        std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
            .map(|dir| dir.join(name))
            .find(|candidate| candidate.is_file())
            .unwrap_or_else(|| panic!("{name} is not on PATH"))
    }

    /// A shell command that prints the working directory as the OS names it.
    /// Windows runs shell commands through cmd.exe, where `pwd` can only be a
    /// POSIX tool printing a `/c/...` path the OS can't resolve; `cd` is the
    /// cmd.exe built-in.
    const PRINT_CWD: &str = if cfg!(windows) { "cd" } else { "pwd" };

    /// Regression: a chat moved `/workspace` away on a compute box, and every
    /// command failed with "not found: exec working directory /workspace"
    /// until a later turn's setup made it again. A missing workspace root or
    /// home directory is created again and the command runs there.
    #[tokio::test]
    async fn exec_recreates_a_missing_workspace_root_or_home() {
        let parent = tempfile::tempdir().expect("tempdir");
        let root = parent.path().join("workspace");
        let home = parent.path().join("agent-home");
        let mut platform = NativePlatform::with_root(&root);
        platform.home_dir = Some(home.clone());
        let pwd = |cwd: &str| ExecRequest {
            command: vec![PRINT_CWD.to_string()],
            shell: true,
            cwd: cwd.to_string(),
            ..Default::default()
        };
        let reported = |response: &v1::ExecResponse| {
            std::fs::canonicalize(String::from_utf8_lossy(&response.stdout).trim())
                .expect("canonicalize the reported cwd")
        };

        // The default cwd (the root), then the root named explicitly.
        for cwd in [String::new(), root.display().to_string()] {
            if root.exists() {
                std::fs::remove_dir(&root).expect("move the root away");
            }
            let request = pwd(&cwd);
            let response = retry_transient_spawn(|| platform.exec(&request))
                .await
                .expect("a command runs in a missing workspace root");
            assert_eq!(response.exit_code, 0);
            assert!(root.is_dir(), "the workspace root is back");
            assert_eq!(
                reported(&response),
                std::fs::canonicalize(&root).expect("root")
            );
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&root).expect("root").permissions().mode();
            assert_eq!(mode & 0o777, 0o755, "{mode:o}");
        }

        // The home directory, through `~`: private to its owner.
        let request = pwd("~");
        let response = retry_transient_spawn(|| platform.exec(&request))
            .await
            .expect("a command runs in a missing home directory");
        assert!(home.is_dir(), "the home directory is back");
        assert_eq!(
            reported(&response),
            std::fs::canonicalize(&home).expect("home")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&home).expect("home").permissions().mode();
            assert_eq!(mode & 0o777, 0o700, "{mode:o}");
        }

        // Commands that find it missing at the same time all run.
        std::fs::remove_dir(&home).expect("move the home away again");
        let (first, second, third, fourth) = tokio::join!(
            platform.exec(&request),
            platform.exec(&request),
            platform.exec(&request),
            platform.exec(&request)
        );
        for response in [first, second, third, fourth] {
            let response = response.expect("every concurrent command runs");
            assert_eq!(response.exit_code, 0);
        }
        // The home has its mode, and nothing but the root and the home is
        // left in their parent. (This runtime is single-threaded, so these
        // commands do not truly race; the test below races real threads.)
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&home).expect("home").permissions().mode();
            assert_eq!(mode & 0o777, 0o700, "{mode:o}");
        }
        let mut entries: Vec<_> = std::fs::read_dir(parent.path())
            .expect("read the parent")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        entries.sort();
        assert_eq!(entries, ["agent-home", "workspace"], "{entries:?}");

        // A home is only created inside an existing parent.
        let nested = parent.path().join("homes").join("agent");
        platform.home_dir = Some(nested.clone());
        let error = platform
            .exec(&pwd("~"))
            .await
            .expect_err("a home whose parent is gone is not created");
        assert!(matches!(error, PlatformError::NotFound(_)), "{error}");
        assert!(!nested.exists());

        // Any other missing directory is still not found, and not created.
        let other = root.join("missing-project");
        let error = platform
            .exec(&pwd(&other.display().to_string()))
            .await
            .expect_err("another missing cwd still fails");
        assert!(matches!(error, PlatformError::NotFound(_)), "{error}");
        assert!(
            error.to_string().contains("exec working directory"),
            "{error}"
        );
        assert!(!other.exists());
    }

    /// A home the agent cannot hand to its user is not left behind: no
    /// command may start in an agent-owned directory with the umask's mode
    /// where the user's own home belongs.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_home_that_cannot_be_handed_to_its_user_is_not_left_behind() {
        use std::os::unix::fs::PermissionsExt;
        let parent = tempfile::tempdir().expect("tempdir");
        std::fs::set_permissions(parent.path(), std::fs::Permissions::from_mode(0o777))
            .expect("open the parent to every user");
        let home = parent.path().join("user-home");
        // The home belongs to root, which this process may not hand it to:
        // an unprivileged test runs as itself, a root one as `nobody`.
        let target = RunAsIdentity {
            name: "root".to_string(),
            uid: 0,
            gid: 0,
            groups: vec![0],
            home: home.clone(),
            shell: PathBuf::from("/bin/sh"),
        };
        let attempt = {
            let home = home.clone();
            move || recreate_directory(&home, RecreatedCwd::UserHome(&target))
        };
        let result = if nix::unistd::geteuid().is_root() {
            let nobody = crate::run_as::supported()
                .then(|| crate::run_as::resolve("nobody").ok().flatten())
                .flatten();
            let Some(nobody) = nobody else {
                eprintln!("skipped: a root test needs run-as and the nobody account");
                return;
            };
            crate::run_as::on_identity_thread(&nobody, move || Ok(attempt()))
                .expect("switch to nobody")
        } else {
            attempt()
        };
        let error = result.expect_err("the home cannot be handed to root");
        assert_eq!(
            error.kind(),
            std::io::ErrorKind::PermissionDenied,
            "{error}"
        );
        assert!(!home.exists(), "the half-made home is gone");
        let left: Vec<_> = std::fs::read_dir(parent.path())
            .expect("read the parent")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        assert!(left.is_empty(), "nothing is left behind: {left:?}");
    }

    /// Commands that find the home missing at the same moment, on real
    /// threads: exactly one makes it, the others get `AlreadyExists`, and
    /// every one of them then finds it finished (mode 0700), never with the
    /// umask's mode it had before its mode was set.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn racing_recreations_only_ever_find_a_finished_home() {
        use std::os::unix::fs::PermissionsExt;
        use std::sync::{Arc, Barrier};
        const RACERS: usize = 8;
        let parent = tempfile::tempdir().expect("tempdir");
        let home = parent.path().join("agent-home");
        for round in 0..200 {
            let barrier = Arc::new(Barrier::new(RACERS));
            let racers: Vec<_> = (0..RACERS)
                .map(|_| {
                    let barrier = Arc::clone(&barrier);
                    let home = home.clone();
                    std::thread::spawn(move || {
                        barrier.wait();
                        let result = recreate_directory(&home, RecreatedCwd::AgentHome)
                            .map_err(|error| error.kind());
                        let mode = std::fs::metadata(&home)
                            .map(|metadata| metadata.permissions().mode() & 0o777)
                            .ok();
                        (result, mode)
                    })
                })
                .collect();
            let outcomes: Vec<_> = racers
                .into_iter()
                .map(|racer| racer.join().expect("racer"))
                .collect();
            let made = outcomes.iter().filter(|(result, _)| result.is_ok()).count();
            assert_eq!(made, 1, "round {round}: {outcomes:?}");
            for (result, mode) in &outcomes {
                assert!(
                    matches!(result, Ok(()) | Err(std::io::ErrorKind::AlreadyExists)),
                    "round {round}: {outcomes:?}"
                );
                assert_eq!(
                    *mode,
                    Some(0o700),
                    "round {round}: a command found a half-made home: {outcomes:?}"
                );
            }
            std::fs::remove_dir(&home).expect("move the home away for the next round");
        }
        let left: Vec<_> = std::fs::read_dir(parent.path())
            .expect("read the parent")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        assert!(left.is_empty(), "nothing is left behind: {left:?}");
    }

    /// A missing workspace root whose parents are gone too is created with
    /// them, and the command runs there.
    #[tokio::test]
    async fn exec_recreates_a_workspace_root_and_its_missing_parents() {
        let parent = tempfile::tempdir().expect("tempdir");
        let root = parent.path().join("gone").join("too").join("workspace");
        let platform = NativePlatform::with_root(&root);
        let request = ExecRequest {
            command: vec![PRINT_CWD.to_string()],
            shell: true,
            ..Default::default()
        };
        let response = retry_transient_spawn(|| platform.exec(&request))
            .await
            .expect("a command runs in a recreated root");
        assert_eq!(response.exit_code, 0);
        assert_eq!(
            std::fs::canonicalize(String::from_utf8_lossy(&response.stdout).trim())
                .expect("canonicalize the reported cwd"),
            std::fs::canonicalize(&root).expect("root")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&root).expect("root").permissions().mode();
            assert_eq!(mode & 0o777, 0o755, "{mode:o}");
        }
        let left: Vec<_> = std::fs::read_dir(root.parent().expect("parent"))
            .expect("read the parent")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        assert_eq!(left, ["workspace"], "{left:?}");
    }

    /// When the agent cannot make a missing home again, the command's
    /// not-found error says why.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_home_that_cannot_be_made_again_names_why() {
        use std::os::unix::fs::PermissionsExt;
        if nix::unistd::geteuid().is_root() {
            eprintln!("skipped: root may create the home in a read-only parent");
            return;
        }
        let parent = tempfile::tempdir().expect("tempdir");
        let locked = parent.path().join("locked");
        std::fs::create_dir(&locked).expect("parent of the home");
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o555))
            .expect("make the parent read-only");
        let mut platform = NativePlatform::with_root(parent.path());
        platform.home_dir = Some(locked.join("home"));
        let error = platform
            .exec(&ExecRequest {
                command: vec!["pwd".to_string()],
                shell: true,
                cwd: "~".to_string(),
                ..Default::default()
            })
            .await
            .expect_err("the home cannot be made");
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755))
            .expect("let the tempdir be removed");
        assert!(matches!(error, PlatformError::NotFound(_)), "{error}");
        let message = error.to_string();
        assert!(
            message.contains("creating it again failed") && message.contains("ermission denied"),
            "{message}"
        );
    }

    #[test]
    fn spawn_errors_name_a_bounded_single_line_program() {
        let script = format!("node -e '\nconst raw = 1;\n{}'", "x".repeat(500));
        let described = describe_program(std::ffi::OsStr::new(&script));
        assert!(!described.contains('\n'), "{described}");
        assert!(
            described.chars().count() <= PROGRAM_NAME_LIMIT + 1,
            "{described}"
        );
        assert_eq!(describe_program(std::ffi::OsStr::new("/bin/sh")), "/bin/sh");
        assert_eq!(
            describe_program(std::ffi::OsStr::new("/opt/a \"b\"/run")),
            "/opt/a 'b'/run"
        );
    }

    #[tokio::test]
    async fn a_failed_start_names_the_program_not_its_arguments() {
        let (platform, _dir) = rooted();
        let error = platform
            .exec(&ExecRequest {
                command: vec![
                    "/nonexistent/opengeni-missing-program".to_string(),
                    "--secret-argument".to_string(),
                ],
                ..Default::default()
            })
            .await
            .expect_err("a missing program cannot start");
        let message = error.to_string();
        assert!(
            message.contains(
                "spawn or apply execution containment for program \"/nonexistent/opengeni-missing-program\""
            ),
            "{message}"
        );
        assert!(!message.contains("--secret-argument"), "{message}");
    }

    #[cfg(any(unix, windows))]
    fn descendant_command(parent_fixture: &str) -> Vec<String> {
        vec![
            std::env::current_exe()
                .expect("current test executable")
                .to_string_lossy()
                .into_owned(),
            "--ignored".to_string(),
            "--exact".to_string(),
            parent_fixture.to_string(),
            "--nocapture".to_string(),
        ]
    }

    #[cfg(any(unix, windows))]
    fn descendant_exec_env(pid_file: &Path) -> std::collections::HashMap<String, String> {
        std::collections::HashMap::from([(
            EXEC_DESCENDANT_PID_FILE_ENV.to_string(),
            pid_file.to_string_lossy().into_owned(),
        )])
    }

    fn spawn_descendant_fixture() -> std::process::Child {
        std::process::Command::new(std::env::current_exe().expect("current test executable"))
            .args([
                "--ignored",
                "--exact",
                "native::tests::exec_descendant_fixture",
                "--nocapture",
            ])
            .spawn()
            .expect("spawn descendant fixture")
    }

    #[test]
    #[ignore = "waiting process-tree parent fixture; invoked explicitly by exec tests"]
    fn exec_descendant_parent_fixture() {
        let status = spawn_descendant_fixture()
            .wait()
            .expect("wait for descendant fixture");
        panic!("descendant fixture exited unexpectedly: {status}");
    }

    #[test]
    #[ignore = "early-exit process-tree parent fixture; invoked explicitly by exec tests"]
    fn exec_exiting_parent_fixture() {
        let pid_file = std::env::var_os(EXEC_DESCENDANT_PID_FILE_ENV)
            .expect("descendant fixture pid-file env");
        let child = spawn_descendant_fixture();
        for _ in 0..200 {
            if Path::new(&pid_file).exists() {
                drop(child);
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        drop(child);
        panic!("descendant fixture did not publish its pid");
    }

    #[cfg(any(unix, windows))]
    #[tokio::test]
    #[ignore = "runner-crash containment fixture; invoked explicitly by the parent test"]
    async fn exec_runner_crash_fixture() {
        let pid_file = std::env::var_os(EXEC_DESCENDANT_PID_FILE_ENV)
            .expect("runner-crash fixture pid-file env");
        let mut command =
            tokio::process::Command::new(std::env::current_exe().expect("current test executable"));
        command
            .args([
                "--ignored",
                "--exact",
                "native::tests::exec_descendant_parent_fixture",
                "--nocapture",
            ])
            .env(EXEC_DESCENDANT_PID_FILE_ENV, &pid_file);
        let _contained = spawn_contained(command, None).expect("spawn crash-contained fixture");
        for _ in 0..400 {
            if Path::new(&pid_file).exists() {
                // The parent test SIGKILLs this whole test process. Keeping the
                // ContainedExec live here proves kernel-handle cleanup rather
                // than the ordinary Rust Drop path.
                tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        panic!("runner-crash descendant fixture did not publish its pid");
    }

    #[test]
    #[ignore = "bounded child fixture; invoked explicitly by the parent fixture"]
    fn exec_descendant_fixture() {
        let pid_file = std::env::var_os(EXEC_DESCENDANT_PID_FILE_ENV)
            .expect("descendant fixture pid-file env");
        let pid_file = Path::new(&pid_file);
        let pending_pid_file = pid_file.with_extension("pending");
        std::fs::write(&pending_pid_file, std::process::id().to_string())
            .expect("write descendant fixture pid");
        // Existence is the parent's exit signal. Publish a complete PID before
        // it can exit and cause containment to terminate this child.
        std::fs::rename(&pending_pid_file, pid_file).expect("publish descendant fixture pid");
        // Bound the fixture itself so a failing containment regression cannot leave
        // permanent test work behind. Production cleanup should terminate it well
        // before this fallback expires.
        std::thread::sleep(std::time::Duration::from_secs(10));
    }

    #[cfg(any(unix, windows))]
    async fn recorded_pid(pid_file: &Path) -> u32 {
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if let Ok(raw_pid) = tokio::fs::read_to_string(pid_file).await {
                    break raw_pid.trim().parse::<u32>().expect("descendant pid");
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("descendant should publish its pid")
    }

    #[cfg(unix)]
    fn process_exists(pid: u32) -> bool {
        use nix::errno::Errno;
        use nix::sys::signal::kill;
        use nix::unistd::Pid;

        let pid = i32::try_from(pid).expect("fixture PID exceeds i32");
        match kill(Pid::from_raw(pid), None) {
            Ok(()) => true,
            Err(Errno::ESRCH) => false,
            Err(error) => panic!("failed to probe descendant PID {pid}: {error}"),
        }
    }

    #[cfg(windows)]
    async fn process_exists(pid: u32) -> bool {
        let probe = format!(
            "$p = Get-Process -Id {pid} -ErrorAction SilentlyContinue; \
             if ($null -eq $p) {{ [Console]::Out.Write('absent') }} \
             else {{ [Console]::Out.Write('present') }}"
        );
        let output = tokio::process::Command::new("powershell.exe")
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"])
            .arg(probe)
            .stderr(Stdio::null())
            .output()
            .await
            .expect("run descendant process probe");
        assert!(
            output.status.success(),
            "descendant process probe failed: {:?}",
            output.status.code()
        );
        match output.stdout.as_slice() {
            b"present" => true,
            b"absent" => false,
            other => panic!("descendant process probe returned an unexpected sentinel: {other:?}"),
        }
    }

    #[cfg(unix)]
    async fn assert_process_exits(pid: u32, context: &str) {
        for _ in 0..100 {
            if !process_exists(pid) {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        // Do not signal the bare PID here: it may have been reused. The bounded
        // fixture exits by itself, so a failed assertion remains identity-safe.
        panic!("{context} descendant {pid} survived process-group cleanup");
    }

    #[cfg(windows)]
    async fn assert_process_exits(pid: u32, context: &str) {
        for _ in 0..100 {
            if !process_exists(pid).await {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        // Do not signal the bare PID here: it may have been reused. The bounded
        // fixture exits by itself, so a failed assertion remains identity-safe.
        panic!("{context} descendant {pid} survived process-group cleanup");
    }

    /// The op-engine pump recreates the `wait` future every select iteration,
    /// so `ContainedExec::wait` must be RESUMABLE: dropped at any await point
    /// and called again, it must still return the status — and must not
    /// re-run the post-exit group kill (on macOS a second `killpg` on the
    /// then-zombie-only group returns EPERM, which surfaced as a spurious
    /// typed wait failure in CI).
    #[cfg(unix)]
    #[tokio::test]
    async fn contained_wait_is_resumable_across_drops() {
        let mut cmd = tokio::process::Command::new("/bin/sh");
        cmd.arg("-c").arg("exit 7");
        let mut contained = spawn_contained(cmd, None).expect("spawn");
        drop(contained.stdin.take());
        // Repeatedly drop the wait future mid-flight (1ms slices) until it
        // completes — the pump's exact usage pattern under select.
        let status = loop {
            let sliced =
                tokio::time::timeout(std::time::Duration::from_millis(1), contained.wait()).await;
            if let Ok(result) = sliced {
                break result.expect("wait must resume cleanly, never EPERM");
            }
        };
        assert_eq!(status.code(), Some(7));
    }

    /// A command that signals its own process group, by number (`kill -TERM
    /// -<pgid>`) or as `kill 0`, reaches only itself: never the agent that runs
    /// it (this test process) and never a sibling command. A shared staging
    /// machine went offline after a test run was stopped that way.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_command_signalling_its_own_process_group_reaches_only_itself() {
        use nix::sys::signal::Signal;
        use nix::unistd::{getpgrp, Pid};

        let (platform, _dir) = rooted();
        let mut sibling_command = tokio::process::Command::new("/bin/sh");
        sibling_command.arg("-c").arg("exec sleep 60");
        let mut sibling = spawn_contained(sibling_command, None).expect("spawn the sibling");
        drop(sibling.stdin.take());
        let agent_group = getpgrp();
        for (name, script) in [
            (
                "kill -TERM -<own pgid>",
                "if [ -r /proc/$$/stat ]; then read -r _ _ _ _ pgid _ < /proc/$$/stat; \
                 else pgid=$(ps -o pgid= -p $$ | tr -d ' '); fi; \
                 [ -n \"$pgid\" ] || exit 90; \
                 [ \"$pgid\" != \"$OPENGENI_TEST_AGENT_PGID\" ] || exit 91; \
                 kill -TERM \"-$pgid\"; sleep 5; exit 92",
            ),
            ("kill 0", "kill -TERM 0; sleep 5; exit 92"),
        ] {
            let req = ExecRequest {
                command: vec![script.to_string()],
                shell: true,
                env: [(
                    "OPENGENI_TEST_AGENT_PGID".to_string(),
                    agent_group.to_string(),
                )]
                .into(),
                ..Default::default()
            };
            let resp = tokio::time::timeout(
                Duration::from_secs(20),
                retry_transient_spawn(|| platform.exec(&req)),
            )
            .await
            .unwrap_or_else(|_| panic!("{name}: the exec must finish"))
            .unwrap_or_else(|error| panic!("{name}: exec failed: {error}"));
            assert!(
                !matches!(resp.exit_code, 90..=92),
                "{name}: the command was not stopped by its own group signal (exit {}, stderr {:?})",
                resp.exit_code,
                String::from_utf8_lossy(&resp.stderr)
            );
        }
        // This process is the agent here: it is still running, and nothing
        // signalled its group.
        assert_eq!(nix::sys::signal::kill(Pid::this(), None::<Signal>), Ok(()));
        assert!(
            tokio::time::timeout(Duration::from_millis(300), sibling.wait())
                .await
                .is_err(),
            "a sibling command must survive another command's group signal"
        );
        sibling.terminate().expect("stop the sibling");
        let _ = sibling.wait().await;
    }

    /// Set in the helper [`a_command_does_not_share_the_agents_console`]
    /// starts on a console of its own.
    #[cfg(windows)]
    const CONSOLE_HELPER: &str = "OPENGENI_TEST_CONSOLE_HELPER";

    /// Only re-executed, on a new console, by
    /// [`a_command_does_not_share_the_agents_console`]. Plays the agent:
    /// reports the console window of a plain child (which shares this
    /// process's console) and of a command it runs. Processes on one console
    /// report the same window.
    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "re-executed by a_command_does_not_share_the_agents_console"]
    async fn agent_on_a_console() {
        const CONSOLE_WINDOW: &str = "$k = Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern IntPtr GetConsoleWindow();' -Name ConsoleWindow -Namespace OpengeniTest -PassThru\r\n\
            'window ' + $k::GetConsoleWindow().ToInt64()\r\n";
        if std::env::var_os(CONSOLE_HELPER).is_none() {
            return;
        }
        let (platform, dir) = rooted();
        let script = dir.path().join("console-window.ps1");
        std::fs::write(&script, CONSOLE_WINDOW).expect("write the console probe");
        let argv: Vec<String> = [
            "powershell",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ]
        .into_iter()
        .map(str::to_string)
        .chain([script.to_string_lossy().into_owned()])
        .collect();
        let inherited = std::process::Command::new(&argv[0])
            .args(&argv[1..])
            .output()
            .expect("run the console probe");
        let req = ExecRequest {
            command: argv,
            ..Default::default()
        };
        let resp = retry_transient_spawn(|| platform.exec(&req))
            .await
            .expect("exec the console probe");
        println!(
            "\nverdict child: {}",
            String::from_utf8_lossy(&inherited.stdout).trim()
        );
        println!(
            "\nverdict command: {} (exit {})",
            String::from_utf8_lossy(&resp.stdout).trim(),
            resp.exit_code
        );
    }

    /// The Windows `kill 0`: a console control event sent to "every process on
    /// my console" (`GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0)`) reaches every
    /// process sharing the sender's console. A command therefore runs on a
    /// console of its own, never the agent's. The agent is this test binary
    /// again, started on a console of its own as from a terminal, since a CI
    /// runner gives this process none.
    #[cfg(windows)]
    #[test]
    fn a_command_does_not_share_the_agents_console() {
        use std::os::windows::process::CommandExt as _;
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        let output = std::process::Command::new(std::env::current_exe().expect("test binary"))
            .args([
                "--ignored",
                "--exact",
                "native::tests::agent_on_a_console",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(CONSOLE_HELPER, "1")
            .creation_flags(CREATE_NEW_CONSOLE)
            .stdin(std::process::Stdio::null())
            .output()
            .expect("start the agent on a console");
        let text = String::from_utf8_lossy(&output.stdout);
        let window = |name: &str| {
            text.lines()
                .find_map(|line| line.split(&format!("verdict {name}: window ")).nth(1))
                .and_then(|rest| rest.split_whitespace().next())
                .and_then(|window| window.parse::<i64>().ok())
        };
        let agents = window("child");
        assert!(
            agents.is_some_and(|window| window != 0),
            "the agent must have a console, or this test proves nothing: {text} {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let commands = window("command");
        assert!(commands.is_some(), "the command's probe failed: {text}");
        assert_ne!(
            commands, agents,
            "a command shares the agent's console: {text}"
        );
    }

    #[tokio::test]
    async fn exec_captures_stdout_and_exit_code() {
        let (platform, _dir) = rooted();
        // `/bin/sh` is known-present; retry the transient NixOS spawn ENOENT.
        let req = echo_request("hello");
        let resp = retry_transient_spawn(|| platform.exec(&req))
            .await
            .expect("exec");
        assert_eq!(resp.exit_code, 0);
        let out = String::from_utf8_lossy(&resp.stdout);
        assert!(out.contains("hello"), "stdout was {out:?}");
        assert!(!resp.timed_out);
    }

    /// A machine with no Git identity can still commit: with the default email
    /// where Git cannot guess one (a fresh container), with Git's own guess
    /// elsewhere. Any identity the repository or the request sets wins.
    #[cfg(unix)]
    #[tokio::test]
    async fn exec_commits_without_a_configured_git_identity() {
        // Pin PATH in the request: a parallel test briefly points the process
        // PATH at a missing directory, which would hide git from the shell.
        let Some(git_dir) = ["/usr/bin", "/usr/local/bin", "/bin", "/opt/homebrew/bin"]
            .into_iter()
            .map(std::path::PathBuf::from)
            .find(|dir| dir.join("git").is_file())
        else {
            eprintln!("skipped: git is not installed");
            return;
        };
        let path = format!("{}:/usr/bin:/bin", git_dir.display());
        // A developer's exported identity would mask the fallback under test.
        if [
            "GIT_AUTHOR_NAME",
            "GIT_AUTHOR_EMAIL",
            "GIT_COMMITTER_NAME",
            "GIT_COMMITTER_EMAIL",
        ]
        .iter()
        .any(|name| std::env::var_os(name).is_some())
        {
            eprintln!("skipped: a GIT_* identity is exported");
            return;
        }
        // The probe resolves git through the process PATH; retry past that race
        // once, after which its answer is remembered for the exec below.
        let mut guesses = None;
        for _ in 0..50 {
            guesses = crate::git_guesses_email();
            if guesses.is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let Some(guesses) = guesses else {
            eprintln!("skipped: the git identity probe could not run");
            return;
        };
        let (platform, dir) = rooted();
        let home = tempfile::tempdir().expect("home tempdir");
        // Only the agent's own environment decides the fallback; keep this
        // test truthful on a developer machine that exports EMAIL.
        let ambient = std::env::var("EMAIL").ok();
        let isolated = |extra: &[(&str, &str)]| {
            [
                ("PATH", path.as_str()),
                ("HOME", home.path().to_str().expect("utf-8 home")),
                ("XDG_CONFIG_HOME", home.path().to_str().expect("utf-8 home")),
                ("GIT_CONFIG_NOSYSTEM", "1"),
            ]
            .into_iter()
            .chain(extra.iter().copied())
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect::<std::collections::HashMap<String, String>>()
        };
        let run = |script: &str, env: std::collections::HashMap<String, String>| ExecRequest {
            command: vec![script.to_string()],
            shell: true,
            cwd: dir.path().to_string_lossy().into_owned(),
            env,
            ..Default::default()
        };
        let commit = "git init -q repo && cd repo && echo a > a && git add a && \
                      git -c user.name=Agent commit -qm first && git log -1 --format=%ae";
        let req = run(commit, isolated(&[]));
        let resp = retry_transient_spawn(|| platform.exec(&req))
            .await
            .expect("exec");
        let stderr = String::from_utf8_lossy(&resp.stderr);
        assert_eq!(resp.exit_code, 0, "stderr was {stderr:?}");
        let email = String::from_utf8_lossy(&resp.stdout).trim().to_string();
        match ambient {
            Some(ambient) => assert_eq!(email, ambient),
            None if !guesses => assert_eq!(email, crate::DEFAULT_GIT_EMAIL),
            None => assert_ne!(email, crate::DEFAULT_GIT_EMAIL, "Git's own guess is kept"),
        }

        let repository = "cd repo && git config user.email repo@example.com && \
                          echo b > b && git add b && git -c user.name=Agent commit -qm second && \
                          git log -1 --format=%ae";
        let req = run(repository, isolated(&[]));
        let resp = retry_transient_spawn(|| platform.exec(&req))
            .await
            .expect("exec");
        assert_eq!(resp.exit_code, 0);
        assert_eq!(
            String::from_utf8_lossy(&resp.stdout).trim(),
            "repo@example.com"
        );

        let req = run(
            "printf %s \"$EMAIL\"",
            isolated(&[("EMAIL", "me@example.com")]),
        );
        let resp = retry_transient_spawn(|| platform.exec(&req))
            .await
            .expect("exec");
        assert_eq!(String::from_utf8_lossy(&resp.stdout), "me@example.com");
    }

    #[test]
    fn path_resolution_expands_only_the_current_users_tilde() {
        let (platform, root, home) = rooted_with_home();
        assert_eq!(platform.resolve_path("", None).expect("empty"), root.path());
        assert_eq!(platform.resolve_path("~", None).expect("home"), home.path());
        assert_eq!(
            platform
                .resolve_path("~/repo/src", None)
                .expect("home child"),
            home.path().join("repo/src")
        );
        assert_eq!(
            platform.resolve_path("repo/src", None).expect("relative"),
            root.path().join("repo/src")
        );
        assert_eq!(
            platform
                .resolve_path("~someone/repo", None)
                .expect("named tilde"),
            root.path().join("~someone/repo")
        );
        let identity = crate::run_as::RunAsIdentity {
            name: "dev".into(),
            uid: 1000,
            gid: 1000,
            groups: vec![1000],
            home: root.path().join("dev-home"),
            shell: "/bin/sh".into(),
        };
        assert_eq!(
            platform
                .resolve_path("~/repo", Some(&identity))
                .expect("run-as tilde"),
            root.path().join("dev-home/repo")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exec_and_filesystem_share_the_tilde_working_frame() {
        let (platform, _root, home) = rooted_with_home();
        let repo = home.path().join("repos/project");
        std::fs::create_dir_all(&repo).expect("create project");

        platform
            .fs_write(&FsWriteRequest {
                path: "~/repos/project/probe.txt".to_string(),
                content: prost::bytes::Bytes::from_static(b"ok"),
                create_parents: true,
                ..Default::default()
            })
            .await
            .expect("tilde fs write");
        assert_eq!(
            std::fs::read(repo.join("probe.txt")).expect("read probe"),
            b"ok"
        );

        let request = ExecRequest {
            command: vec!["pwd".to_string()],
            shell: true,
            cwd: "~/repos/project".to_string(),
            ..Default::default()
        };
        let response = retry_transient_spawn(|| platform.exec(&request))
            .await
            .expect("tilde cwd exec");
        let reported = std::fs::canonicalize(String::from_utf8_lossy(&response.stdout).trim())
            .expect("canonicalize reported cwd");
        let expected = std::fs::canonicalize(&repo).expect("canonicalize expected cwd");
        assert_eq!(reported, expected);
    }

    #[tokio::test]
    async fn missing_exec_cwd_is_attributed_to_the_working_directory() {
        let (platform, _root, _home) = rooted_with_home();
        let error = platform
            .exec(&ExecRequest {
                command: vec!["pwd".to_string()],
                shell: true,
                cwd: "~/missing-project".to_string(),
                ..Default::default()
            })
            .await
            .expect_err("missing cwd must fail before spawn");
        let message = error.to_string();
        assert!(message.contains("exec working directory"), "got {message}");
        assert!(!message.contains("spawn pwd"), "got {message}");
    }

    #[tokio::test]
    async fn exec_nonzero_exit_is_reported_not_errored() {
        let (platform, _dir) = rooted();
        let req = ExecRequest {
            command: vec!["exit 7".to_string()],
            shell: true,
            ..Default::default()
        };
        // `/bin/sh` is known-present; retry the transient NixOS spawn ENOENT.
        let resp = retry_transient_spawn(|| platform.exec(&req))
            .await
            .expect("exec");
        assert_eq!(resp.exit_code, 7);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exec_non_shell_uses_request_path_not_shell_builtin() {
        use std::os::unix::fs::PermissionsExt;

        let (platform, dir) = rooted();
        let executable = dir.path().join("echo");
        std::fs::write(&executable, "#!/bin/sh\nprintf 'external-program'\n")
            .expect("write external echo fixture");
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755))
            .expect("make external echo fixture executable");
        let resp = platform
            .exec(&ExecRequest {
                command: vec!["echo".to_string(), "builtin-output".to_string()],
                shell: false,
                env: std::collections::HashMap::from([(
                    "PATH".to_string(),
                    dir.path().to_string_lossy().into_owned(),
                )]),
                ..Default::default()
            })
            .await
            .expect("exec external PATH fixture");
        assert_eq!(&resp.stdout[..], b"external-program");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn failed_spawn_does_not_permanently_disable_updates() {
        use opengeni_agent_engine::update_drain::{UpdateDrain, UpdateReservation};
        let drain = Arc::new(UpdateDrain::default());
        let (platform, _dir) = rooted();
        crate::with_work_reservation(Some(drain.reserve_work(None).unwrap()), async {
            let error = platform
                .exec(&ExecRequest {
                    command: vec!["opengeni-command-that-does-not-exist".into()],
                    shell: false,
                    ..Default::default()
                })
                .await
                .unwrap_err();
            assert!(matches!(error, PlatformError::NotFound(_)));
        })
        .await;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if drain.snapshot().is_some_and(|state| state.routed == 0) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("failed spawn cleanup must settle without restarting the agent");
        assert_eq!(
            drain.reserve_update("after-failed-spawn"),
            UpdateReservation::Started
        );
        assert!(drain.seal_update("after-failed-spawn"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dropped_exec_retains_cleanup_until_updates_can_safely_resume() {
        use opengeni_agent_engine::update_drain::{UpdateDrain, UpdateReservation};
        let drain = Arc::new(UpdateDrain::default());
        let work = drain.reserve_work(None).unwrap();
        work.mark_handover();
        let mut command = tokio::process::Command::new("/bin/sh");
        command.args(["-c", "sleep 30"]);
        let group = crate::with_work_reservation_sync(Some(work), || {
            spawn_contained(command, None).unwrap()
        });
        drop(group);
        assert_eq!(
            drain.reserve_update("after-drop"),
            UpdateReservation::Started
        );
        assert!(!drain.seal_update_with_handover("after-drop"));
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if drain.snapshot().is_some_and(|state| state.routed == 0) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("owned cancellation cleanup must settle");
        assert!(drain.seal_update_with_handover("after-drop"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exec_missing_direct_command_is_not_found() {
        let (platform, _dir) = rooted();
        let err = platform
            .exec(&ExecRequest {
                command: vec!["opengeni-command-that-does-not-exist".to_string()],
                shell: false,
                ..Default::default()
            })
            .await
            .expect_err("missing direct executable must error");
        assert!(matches!(err, PlatformError::NotFound(_)));
    }

    #[tokio::test]
    async fn exec_empty_command_is_os_error() {
        let (platform, _dir) = rooted();
        let err = platform
            .exec(&ExecRequest::default())
            .await
            .expect_err("empty command must error");
        assert!(matches!(err, PlatformError::Os { .. }));
    }

    #[tokio::test]
    async fn exec_stdin_is_fed_to_child() {
        let (platform, _dir) = rooted();
        // `cat` echoes stdin; portable on unix. Skip the assertion shape on Windows
        // where `cat` may be absent — there we just assert the call succeeds via
        // `more` is unreliable, so this test is unix-only.
        if cfg!(windows) {
            return;
        }
        // Read stdin with the shell's `read` BUILTIN + re-emit with the `echo`
        // builtin — no `cat` coreutil fork (which flakes under parallel load on
        // NixOS, where coreutils live in the nix profile). This still proves stdin
        // reaches the child; the callers tolerate `echo`'s trailing newline.
        let req = ExecRequest {
            command: vec!["IFS= read -r x; echo \"$x\"".to_string()],
            shell: true,
            stdin: prost::bytes::Bytes::from_static(b"piped-in\n"),
            ..Default::default()
        };
        // `/bin/sh` is known-present; retry the transient NixOS spawn ENOENT.
        let resp = retry_transient_spawn(|| platform.exec(&req))
            .await
            .expect("exec");
        let out = String::from_utf8_lossy(&resp.stdout);
        assert!(
            out.contains("piped-in"),
            "stdin should reach the child: {out:?}"
        );
    }

    #[cfg(any(unix, windows))]
    #[tokio::test]
    async fn exec_timeout_kills_and_flags() {
        let (platform, dir) = rooted();
        let pid_file = dir.path().join("timed-out-descendant.pid");
        // The direct exec helper launches a second ignored copy of this test
        // binary. Recording that grandchild PID catches the regression where
        // kill-on-drop terminated only the parent and reparented its child.
        let req = ExecRequest {
            command: descendant_command("native::tests::exec_descendant_parent_fixture"),
            shell: false,
            env: descendant_exec_env(&pid_file),
            timeout_ms: 1_000,
            ..Default::default()
        };
        // Retry the transient NixOS spawn ENOENT. It happens before the timeout
        // path, so the retry cannot mask the deliberate timeout asserted below;
        // other platforms return on the first attempt.
        let resp = retry_transient_spawn(|| platform.exec(&req))
            .await
            .expect("exec");
        assert!(
            resp.timed_out,
            "the loop should be killed by the timeout: exit={} stdout={:?} stderr={:?}",
            resp.exit_code, resp.stdout, resp.stderr
        );
        assert_eq!(resp.exit_code, -1);
        assert!(
            !resp.background_children_stopped,
            "explicit deadlines need no shell-exit notice"
        );
        let descendant_pid = recorded_pid(&pid_file).await;
        assert_process_exits(descendant_pid, "timed-out exec").await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exec_leader_exit_kills_remaining_descendants() {
        let (platform, dir) = rooted();
        let pid_file = dir.path().join("leader-exit-descendant.pid");
        let req = ExecRequest {
            command: descendant_command("native::tests::exec_exiting_parent_fixture"),
            shell: false,
            env: descendant_exec_env(&pid_file),
            timeout_ms: 5_000,
            ..Default::default()
        };

        let resp = retry_transient_spawn(|| platform.exec(&req))
            .await
            .expect("exec");
        assert!(!resp.timed_out, "early leader exit must complete normally");
        assert_eq!(resp.exit_code, 0);
        let descendant_pid = recorded_pid(&pid_file).await;
        assert!(
            resp.background_children_stopped,
            "observed live descendants must be reported"
        );
        assert_process_exits(descendant_pid, "early-exit exec").await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shell_cleanup_reports_only_live_background_children() {
        let (platform, _dir) = rooted();
        for (shell, expected) in [
            ("sleep 60 >/dev/null 2>&1 & printf done", true),
            ("(sleep 60) >/dev/null 2>&1 & printf done", true),
            ("nohup sleep 60 >/dev/null 2>&1 & printf done", true),
            ("sleep 0.01 & wait; printf done", false),
            ("printf done", false),
        ] {
            let request = ExecRequest {
                command: vec![shell.into()],
                shell: true,
                ..Default::default()
            };
            let response = retry_transient_spawn(|| platform.exec(&request))
                .await
                .expect("shell fixture");
            assert_eq!(response.background_children_stopped, expected, "{shell}");
            assert_eq!(response.stdout.as_ref(), b"done");
            assert!(
                response.stderr.is_empty(),
                "cleanup evidence must not contaminate stderr"
            );
        }
    }

    #[cfg(any(unix, windows))]
    #[tokio::test]
    async fn cancelling_exec_future_kills_descendant_tree() {
        let (platform, dir) = rooted();
        let pid_file = dir.path().join("cancelled-descendant.pid");
        let req = ExecRequest {
            command: descendant_command("native::tests::exec_descendant_parent_fixture"),
            shell: false,
            env: descendant_exec_env(&pid_file),
            timeout_ms: 0,
            ..Default::default()
        };
        let platform = Arc::new(platform);
        let task_platform = platform.clone();
        let exec_task = tokio::spawn(async move { task_platform.exec(&req).await });

        let descendant_pid = recorded_pid(&pid_file).await;

        // `JoinSet::shutdown` aborts the dispatch task when a NATS connection
        // generation ends. Aborting this task exercises the same drop path: the
        // unbounded child must not outlive the caller that could observe it.
        exec_task.abort();
        let _ = exec_task.await;

        assert_process_exits(descendant_pid, "cancelled exec").await;
    }

    #[cfg(any(unix, windows))]
    #[tokio::test]
    async fn runner_process_crash_kills_descendant_tree_without_drop() {
        let dir = tempfile::tempdir().expect("tempdir");
        let pid_file = dir.path().join("runner-crash-descendant.pid");
        let mut helper =
            tokio::process::Command::new(std::env::current_exe().expect("current test executable"));
        helper
            .args([
                "--ignored",
                "--exact",
                "native::tests::exec_runner_crash_fixture",
                "--nocapture",
            ])
            .env(EXEC_DESCENDANT_PID_FILE_ENV, &pid_file)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut helper = helper.spawn().expect("spawn runner-crash helper");
        let descendant_pid = recorded_pid(&pid_file).await;

        // Kill the owning runner process itself so no Rust destructor can run.
        helper.start_kill().expect("kill runner-crash helper");
        let status = helper.wait().await.expect("wait for runner-crash helper");
        assert!(
            !status.success(),
            "runner-crash helper should be forcibly killed"
        );

        assert_process_exits(descendant_pid, "runner-crash exec").await;
    }

    /// Every exec child receives the OOM-score adjustment derived from the live
    /// supervisor: neutral under a protected supervisor, the ABI maximum
    /// otherwise. This needs no cgroup delegation, so it runs on any Linux host.
    /// The direct child reports its own PID and stays live for the
    /// authoritative `/proc` read.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn exec_child_gets_raised_oom_score_adj() {
        let (platform, dir) = rooted();
        let pid_file = dir.path().join("oom-score-child.pid");
        let req = ExecRequest {
            command: descendant_command("native::tests::exec_descendant_fixture"),
            shell: false,
            env: descendant_exec_env(&pid_file),
            timeout_ms: 5_000,
            ..Default::default()
        };
        let platform = Arc::new(platform);
        let task_platform = platform.clone();
        let exec_task = tokio::spawn(async move { task_platform.exec(&req).await });

        let child_pid = recorded_pid(&pid_file).await;
        let oom_path = format!("/proc/{child_pid}/oom_score_adj");
        let observed = tokio::fs::read_to_string(&oom_path)
            .await
            .expect("read child OOM score")
            .trim()
            .to_string();
        exec_task.abort();
        let _ = exec_task.await;
        let supervisor = std::fs::read_to_string("/proc/self/oom_score_adj")
            .expect("read supervisor OOM score")
            .trim()
            .parse::<i32>()
            .expect("numeric supervisor OOM score");
        let expected = crate::cgroup::exec_oom_score_adj_for_supervisor(supervisor).to_string();
        assert_eq!(observed, expected, "exec child {child_pid} OOM bias");
    }

    /// The pre-exec hook closes the no-cgroup race: user code cannot fork a
    /// descendant that still carries the supervisor's OOM bias.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn immediate_descendant_inherits_raised_oom_score_adj_without_cgroups() {
        let (platform, dir) = rooted();
        let pid_file = dir.path().join("oom-score-tree.pid");
        let req = ExecRequest {
            command: vec![format!(
                "sleep 10 & printf '%s %s' \"$$\" \"$!\" > {}; wait",
                pid_file.display()
            )],
            shell: true,
            timeout_ms: 15_000,
            ..Default::default()
        };
        let platform = Arc::new(platform);
        let task_platform = platform.clone();
        let exec_task = tokio::spawn(async move { task_platform.exec(&req).await });

        let (parent, descendant) = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if let Ok(raw) = tokio::fs::read_to_string(&pid_file).await {
                    let pids = raw
                        .split_whitespace()
                        .map(str::parse::<u32>)
                        .collect::<Result<Vec<_>, _>>()
                        .expect("fixture pids");
                    if let [parent, descendant] = pids.as_slice() {
                        break (*parent, *descendant);
                    }
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fixture should publish both pids");

        let supervisor = std::fs::read_to_string("/proc/self/oom_score_adj")
            .expect("read supervisor OOM score")
            .trim()
            .parse::<i32>()
            .expect("numeric supervisor OOM score");
        let expected = crate::cgroup::exec_oom_score_adj_for_supervisor(supervisor).to_string();
        for pid in [parent, descendant] {
            let score = tokio::fs::read_to_string(format!("/proc/{pid}/oom_score_adj"))
                .await
                .expect("read process OOM score");
            assert_eq!(
                score.trim(),
                expected,
                "pid {pid} inherited the wrong OOM bias"
            );
        }
        exec_task.abort();
        let _ = exec_task.await;
    }

    #[tokio::test]
    async fn fs_write_then_read_roundtrips() {
        let (platform, _dir) = rooted();
        let body = b"the quick brown fox";
        let written = platform
            .fs_write(&FsWriteRequest {
                path: "sub/dir/file.txt".to_string(),
                content: prost::bytes::Bytes::from_static(body),
                create_parents: true,
                ..Default::default()
            })
            .await
            .expect("write");
        assert_eq!(written.bytes_written, body.len() as u64);

        let read = platform
            .fs_read(&FsReadRequest {
                path: "sub/dir/file.txt".to_string(),
                ..Default::default()
            })
            .await
            .expect("read");
        assert_eq!(&read.content[..], body);
        assert_eq!(read.total_size, body.len() as u64);
    }

    #[tokio::test]
    async fn fs_read_ranged_slices_the_buffer() {
        let (platform, _dir) = rooted();
        platform
            .fs_write(&FsWriteRequest {
                path: "f".to_string(),
                content: prost::bytes::Bytes::from_static(b"0123456789"),
                ..Default::default()
            })
            .await
            .expect("write");
        let read = platform
            .fs_read(&FsReadRequest {
                run_as: String::new(),
                path: "f".to_string(),
                offset: 3,
                length: 4,
            })
            .await
            .expect("read");
        assert_eq!(&read.content[..], b"3456");
        assert_eq!(read.total_size, 10);
    }

    #[tokio::test]
    async fn fs_read_missing_is_not_found() {
        let (platform, _dir) = rooted();
        let err = platform
            .fs_read(&FsReadRequest {
                path: "nope".to_string(),
                ..Default::default()
            })
            .await
            .expect_err("missing read must error");
        assert!(matches!(err, PlatformError::NotFound(_)));
    }

    #[tokio::test]
    async fn fs_read_ranges_preserve_actual_size_at_eof_and_wire_limits() {
        let (platform, dir) = rooted();
        std::fs::write(dir.path().join("ranges"), b"0123456789").expect("fixture");
        for (offset, length, expected) in [
            (0, 0, b"0123456789".as_slice()),
            (4, 0, b"456789".as_slice()),
            (8, 100, b"89".as_slice()),
            (10, 1, b"".as_slice()),
            (u64::MAX, u64::MAX, b"".as_slice()),
            (8, u64::MAX, b"89".as_slice()),
        ] {
            let response = platform
                .fs_read(&FsReadRequest {
                    run_as: String::new(),
                    path: "ranges".to_string(),
                    offset,
                    length,
                })
                .await
                .expect("read range");
            assert_eq!(&response.content[..], expected);
            assert_eq!(response.total_size, 10);
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn fs_read_virtual_file_uses_stream_length_instead_of_stat_size() {
        let (platform, _dir) = rooted();
        let path = "/proc/sys/kernel/ostype";
        let expected = std::fs::read(path).expect("procfs fixture");
        assert_eq!(std::fs::metadata(path).expect("metadata").len(), 0);
        assert!(expected.len() > 4);
        let response = platform
            .fs_read(&FsReadRequest {
                run_as: String::new(),
                path: path.to_string(),
                offset: 1,
                length: 3,
            })
            .await
            .expect("read virtual file");
        assert_eq!(&response.content[..], &expected[1..4]);
        assert_eq!(response.total_size, expected.len() as u64);
    }

    #[tokio::test]
    async fn fs_write_append_extends() {
        let (platform, _dir) = rooted();
        let w = |body: &'static [u8], append: bool| FsWriteRequest {
            path: "log".to_string(),
            content: prost::bytes::Bytes::from_static(body),
            append,
            ..Default::default()
        };
        platform.fs_write(&w(b"a", false)).await.expect("write");
        platform.fs_write(&w(b"b", true)).await.expect("append");
        let read = platform
            .fs_read(&FsReadRequest {
                path: "log".to_string(),
                ..Default::default()
            })
            .await
            .expect("read");
        assert_eq!(&read.content[..], b"ab");
    }

    #[tokio::test]
    async fn fs_mkdir_list_stat_remove_lifecycle() {
        let (platform, _dir) = rooted();
        platform
            .fs_mkdir(&FsMkdirRequest {
                path: "a/b/c".to_string(),
                parents: true,
                ..Default::default()
            })
            .await
            .expect("mkdir");

        // Stat the directory exists.
        let stat = platform
            .fs_stat(&FsStatRequest {
                run_as: String::new(),
                path: "a/b/c".to_string(),
            })
            .await
            .expect("stat");
        assert!(stat.exists);
        assert_eq!(stat.entry.unwrap().kind, v1::FsEntryKind::Directory as i32);

        // Drop a file in and list non-recursively from the root.
        platform
            .fs_write(&FsWriteRequest {
                path: "a/top.txt".to_string(),
                content: prost::bytes::Bytes::from_static(b"x"),
                ..Default::default()
            })
            .await
            .expect("write");
        let listing = platform
            .fs_list(&FsListRequest {
                run_as: String::new(),
                path: "a".to_string(),
                recursive: false,
            })
            .await
            .expect("list");
        let names: Vec<_> = listing.entries.iter().map(|e| e.name.clone()).collect();
        assert!(names.contains(&"b".to_string()));
        assert!(names.contains(&"top.txt".to_string()));

        // Recursive list reaches the nested dir.
        let deep = platform
            .fs_list(&FsListRequest {
                run_as: String::new(),
                path: "a".to_string(),
                recursive: true,
            })
            .await
            .expect("list recursive");
        assert!(deep.entries.iter().any(|e| e.path.contains('c')));

        // Remove recursively.
        platform
            .fs_remove(&FsRemoveRequest {
                run_as: String::new(),
                path: "a".to_string(),
                recursive: true,
            })
            .await
            .expect("remove");
        let gone = platform
            .fs_stat(&FsStatRequest {
                run_as: String::new(),
                path: "a".to_string(),
            })
            .await
            .expect("stat after remove");
        assert!(!gone.exists);
    }

    /// Another process creates and removes entries while the agent lists the
    /// directory, as Git does with `$HOME/.gitconfig.lock` on a box several
    /// chats share. An entry removed between the directory read and its stat,
    /// or a subdirectory removed before it is read, no longer exists and is
    /// left out; the listing itself succeeds with every stable entry. The
    /// directory the caller asked for still reports its own absence.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn fs_list_leaves_out_entries_removed_while_listing() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        const STABLE: usize = 200;

        let (platform, dir) = rooted();
        let listed = dir.path().join("ws");
        std::fs::create_dir_all(listed.join("nested")).expect("mkdir");
        for i in 0..STABLE {
            std::fs::write(listed.join(format!("stable-{i}")), b"x").expect("write");
        }
        let stop = Arc::new(AtomicBool::new(false));
        let churner = {
            let stop = Arc::clone(&stop);
            let lock = listed.join(".gitconfig.lock");
            let transient = listed.join("nested").join("transient");
            std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    let _ = std::fs::write(&lock, b"");
                    let _ = std::fs::remove_file(&lock);
                    // On Windows a subdirectory being deleted reports access
                    // denied rather than not found (see `list_dir`).
                    if cfg!(unix) {
                        let _ = std::fs::create_dir(&transient);
                        let _ = std::fs::write(transient.join("f"), b"");
                        let _ = std::fs::remove_file(transient.join("f"));
                        let _ = std::fs::remove_dir(&transient);
                    }
                }
            })
        };
        // The old listing failed within the first few rounds.
        let rounds = 100;
        let mut failure = None;
        for round in 0..rounds {
            let result = platform
                .fs_list(&FsListRequest {
                    run_as: String::new(),
                    path: "ws".to_string(),
                    recursive: round % 2 == 1,
                })
                .await;
            match result {
                Ok(listing) => {
                    let stable = listing
                        .entries
                        .iter()
                        .filter(|entry| entry.name.starts_with("stable-"))
                        .count();
                    assert_eq!(stable, STABLE, "round {round} lost a stable entry");
                    assert!(listing.entries.iter().any(|entry| entry.name == "nested"));
                }
                Err(error) => {
                    failure = Some((round, error));
                    break;
                }
            }
        }
        stop.store(true, Ordering::Relaxed);
        churner.join().expect("churner");
        if let Some((round, error)) = failure {
            panic!("listing failed in round {round} of {rounds}: {error}");
        }

        let missing = platform
            .fs_list(&FsListRequest {
                run_as: String::new(),
                path: "ws/missing".to_string(),
                recursive: false,
            })
            .await
            .expect_err("a missing listed directory is not found");
        assert!(matches!(missing, PlatformError::NotFound(_)), "{missing}");
    }

    /// The directory being listed, or a subdirectory, is renamed away
    /// mid-listing, or the subdirectory is replaced by a file. On targets that
    /// stat entries by full path (musl, which the released Linux agent uses)
    /// every later entry then looks removed; the listing must not pass that
    /// off as a complete, partly empty directory. When the listed directory
    /// moves, the listing is complete or not found, even if the move happened
    /// while a subdirectory was being read; a moved or replaced subdirectory
    /// is listed whole (its entry and all its files) or not at all. Unix only:
    /// Windows refuses to rename a directory that is open.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn fs_list_never_returns_part_of_a_directory_renamed_away() {
        const FILES: usize = 2000;
        let (platform, dir) = rooted();
        for round in 0..80u64 {
            // 0: the listed directory moves; 1: its subdirectory moves;
            // 2: the listed directory, holding only a subdirectory, moves;
            // 3: the subdirectory is moved away and a file takes its name.
            // Only mode 0 has files beside the subdirectory, so in the others
            // the move lands while the subdirectory is being read.
            let mode = round % 4;
            let nested_moves = mode == 1 || mode == 3;
            let listed = dir.path().join(format!("ws-{round}"));
            let sub = listed.join("sub");
            std::fs::create_dir_all(&sub).expect("mkdir");
            for i in 0..FILES {
                if mode == 0 {
                    std::fs::write(listed.join(format!("f-{i}")), b"x").expect("write");
                }
                std::fs::write(sub.join(format!("g-{i}")), b"x").expect("write");
            }
            let (moved, away) = match mode {
                1 => (sub.clone(), listed.join("sub-away")),
                3 => (sub.clone(), dir.path().join(format!("sub-{round}-away"))),
                _ => (listed.clone(), dir.path().join(format!("ws-{round}-away"))),
            };
            let delay = std::time::Duration::from_micros(round / 4 * 150);
            let renamer = std::thread::spawn(move || {
                std::thread::sleep(delay);
                std::fs::rename(&moved, &away).expect("rename");
                if mode == 3 {
                    std::fs::write(&moved, b"x").expect("replace with a file");
                }
            });
            let result = platform
                .fs_list(&FsListRequest {
                    run_as: String::new(),
                    path: format!("ws-{round}"),
                    recursive: true,
                })
                .await;
            renamer.join().expect("renamer");
            match result {
                Ok(listing) => {
                    let under = |prefix: &str| {
                        listing
                            .entries
                            .iter()
                            .filter(|entry| entry.path.starts_with(prefix))
                            .count()
                    };
                    let top = under("f-");
                    let expected_top = if mode == 0 { FILES } else { 0 };
                    assert_eq!(
                        top, expected_top,
                        "round {round} returned a partial listing"
                    );
                    let nested = under("sub/");
                    if nested_moves {
                        for parent in ["sub", "sub-away"] {
                            let count = under(&format!("{parent}/"));
                            let listed_as_dir = listing.entries.iter().any(|entry| {
                                entry.path == parent
                                    && entry.kind == v1::FsEntryKind::Directory as i32
                            });
                            let expected = if listed_as_dir { FILES } else { 0 };
                            assert!(
                                count == expected,
                                "round {round} listed {count} of {FILES} entries under {parent} \
                                 (listed as a directory: {listed_as_dir})"
                            );
                        }
                    } else {
                        assert_eq!(nested, FILES, "round {round} emptied a subdirectory");
                    }
                }
                // Only a whole-directory rename may make the listing not found.
                Err(PlatformError::NotFound(_)) if !nested_moves => {}
                Err(error) => panic!("round {round} failed: {error}"),
            }
        }
    }

    #[tokio::test]
    async fn fs_move_renames_and_guards_overwrite() {
        let (platform, _dir) = rooted();
        let write = |p: &str, b: &'static [u8]| FsWriteRequest {
            path: p.to_string(),
            content: prost::bytes::Bytes::from_static(b),
            ..Default::default()
        };
        platform.fs_write(&write("from", b"src")).await.expect("w");
        platform.fs_write(&write("to", b"dst")).await.expect("w");

        // Without overwrite, the move is refused.
        let err = platform
            .fs_move(&FsMoveRequest {
                run_as: String::new(),
                from: "from".to_string(),
                to: "to".to_string(),
                overwrite: false,
            })
            .await
            .expect_err("must refuse overwrite");
        assert!(matches!(err, PlatformError::Os { .. }));

        // With overwrite it succeeds and the destination now holds the source.
        platform
            .fs_move(&FsMoveRequest {
                run_as: String::new(),
                from: "from".to_string(),
                to: "to".to_string(),
                overwrite: true,
            })
            .await
            .expect("overwrite move");
        let read = platform
            .fs_read(&FsReadRequest {
                path: "to".to_string(),
                ..Default::default()
            })
            .await
            .expect("read");
        assert_eq!(&read.content[..], b"src");
    }

    #[tokio::test]
    async fn fs_stat_absent_path_succeeds_with_exists_false() {
        let (platform, _dir) = rooted();
        let stat = platform
            .fs_stat(&FsStatRequest {
                run_as: String::new(),
                path: "ghost".to_string(),
            })
            .await
            .expect("stat must succeed for an absent path");
        assert!(!stat.exists);
        assert!(stat.entry.is_none());
    }

    #[tokio::test]
    async fn pty_open_without_relay_is_unsupported() {
        // Spawning a PTY succeeds, but with no relay registrar wired the op reports
        // a clean Unsupported (the registrar is wired by the agent supervisor).
        let (platform, _dir) = rooted();
        let err = platform
            .pty_open(&v1::PtyOpenRequest::default())
            .await
            .expect_err("no relay registrar");
        assert!(matches!(err, PlatformError::Unsupported(_)));
        assert_eq!(err.code(), v1::ErrorCode::Unsupported);
    }

    #[tokio::test]
    async fn desktop_ensure_is_unsupported_without_display_or_relay() {
        // Force a headless desktop so the test is deterministic regardless of the
        // host's $DISPLAY: no display => display_unavailable (Unsupported).
        let platform = NativePlatform::with_root("/")
            .with_desktop(std::sync::Arc::new(crate::desktop::NoDesktop));
        let err = platform
            .desktop_ensure(&v1::DesktopEnsureRequest::default())
            .await
            .expect_err("no display");
        assert!(matches!(err, PlatformError::Unsupported(_)));
    }

    #[tokio::test]
    async fn desktop_input_on_headless_is_unsupported() {
        let platform = NativePlatform::with_root("/")
            .with_desktop(std::sync::Arc::new(crate::desktop::NoDesktop));
        let err = platform
            .desktop_input(&v1::DesktopInput::default())
            .await
            .expect_err("no display");
        assert!(matches!(err, PlatformError::Unsupported(_)));
    }

    /// A desktop backend that records every injected input, so a test can assert the
    /// computer-use mapping (a `desktop_input` proto → the platform inject call).
    #[derive(Default)]
    struct RecordingDesktop {
        injected: std::sync::Mutex<Vec<v1::DesktopInput>>,
    }

    #[async_trait]
    impl crate::desktop::DesktopBackend for RecordingDesktop {
        fn probe(&self) -> Option<v1::Display> {
            Some(v1::Display {
                id: ":0".to_string(),
                width: 100,
                height: 100,
                r#virtual: false,
            })
        }
        async fn capture(&self) -> PlatformResult<crate::desktop::CapturedFrame> {
            Ok(crate::desktop::CapturedFrame {
                png: Vec::new(),
                width: 100,
                height: 100,
            })
        }
        async fn inject(&self, input: &v1::DesktopInput) -> PlatformResult<()> {
            self.injected.lock().unwrap().push(input.clone());
            Ok(())
        }
    }

    #[tokio::test]
    async fn desktop_input_proto_maps_to_the_platform_inject_call() {
        // The computer-use mapping: a DesktopInput proto routed through
        // Platform::desktop_input reaches the backend's inject verbatim.
        let recorder = std::sync::Arc::new(RecordingDesktop::default());
        let platform = NativePlatform::with_root("/").with_desktop(recorder.clone());

        let input = v1::DesktopInput {
            channel_id: "desk-1".to_string(),
            event: Some(v1::desktop_input::Event::Pointer(v1::PointerEvent {
                x: 42,
                y: 99,
                action: v1::PointerAction::Click as i32,
                button: v1::PointerButton::Right as i32,
            })),
        };
        platform.desktop_input(&input).await.expect("inject");

        let seen = recorder.injected.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0], input, "the proto must reach inject byte-identical");
    }
}
