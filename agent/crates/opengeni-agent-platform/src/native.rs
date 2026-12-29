//! The cross-platform native [`Platform`] implementation.
//!
//! exec/fs are portable, so a single struct serves every OS: exec via
//! [`tokio::process`] and the filesystem via [`tokio::fs`]. The per-OS specifics
//! (OS/arch identity, the default shell) delegate to the cfg-gated
//! `linux`/`macos`/`windows` modules.

mod contained_exec;
mod files;
mod working_directory;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use async_trait::async_trait;
use opengeni_agent_proto::v1;
use tokio::io::AsyncWriteExt;

use self::contained_exec::{
    describe_program, read_optional_pipe, requested_policy, spawn_contained_with_policy,
};
pub use self::contained_exec::{spawn_contained, ContainedExec};
use self::files::{
    fs_mkdir_at, fs_move_at, fs_read_at, fs_remove_at, fs_stat_at, fs_write_at, list_dir,
};
pub use self::working_directory::{adopt_workspace_working_directory, resolve_workspace_root};
use self::working_directory::{user_home_dir, windows_system_dir};
use crate::cgroup::OpCgroups;
use crate::desktop::{resolve_desktop, DesktopBackend};
use crate::error::{PlatformError, PlatformResult};
use crate::run_as::RunAsChild;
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
}

struct ExecOutput {
    exit_code: i32,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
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

    fn file_fetch_supported(&self) -> bool {
        true
    }

    fn file_fetch(
        &self,
        operation: &str,
        req: &v1::FileFetch,
        transfer: &Arc<crate::transfer::Transfer>,
    ) -> PlatformResult<v1::FileFetchOutcome> {
        let identity = crate::run_as::resolve(&req.run_as)?;
        let resolve = |path: &str| self.resolve_path(path, identity.as_ref());
        let fetch = crate::file_fetch::FileFetch::new(
            operation,
            req,
            resolve(&req.path)?,
            (!req.within.is_empty())
                .then(|| resolve(&req.within))
                .transpose()?,
            transfer.clone(),
        )?;
        match identity {
            None => fetch.run(),
            Some(identity) => crate::run_as::on_identity_thread(&identity, move || fetch.run()),
        }
    }

    fn file_send_supported(&self) -> bool {
        true
    }

    fn file_send(
        &self,
        req: &v1::FileSend,
        transfer: &Arc<crate::transfer::Transfer>,
    ) -> PlatformResult<crate::FileContent> {
        let identity = crate::run_as::resolve(&req.run_as)?;
        let resolve = |path: &str| self.resolve_path(path, identity.as_ref());
        let send = crate::file_send::FileSend::new(
            req,
            resolve(&req.path)?,
            (!req.within.is_empty())
                .then(|| resolve(&req.within))
                .transpose()?,
            transfer.clone(),
        )?;
        match identity {
            None => send.run(),
            Some(identity) => crate::run_as::on_identity_thread(&identity, move || send.run()),
        }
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

/// Milliseconds elapsed since `start`, saturated into a `u64` (so an absurdly
/// long-running op can never overflow the wire field). Centralizes the one cast
/// the exec path needs for `duration_ms`.
fn elapsed_millis(start: Instant) -> u64 {
    u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests;
