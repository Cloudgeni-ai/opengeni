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
mod tests;
