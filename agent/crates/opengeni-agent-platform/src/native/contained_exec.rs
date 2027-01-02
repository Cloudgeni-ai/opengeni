//! Running a command in its own contained process group.

use crate::cgroup::{OpCgroupConfig, OpCgroups};
use crate::error::{PlatformError, PlatformResult};
use crate::run_as::RunAsChild;
use opengeni_agent_proto::v1;
#[cfg(unix)]
use std::path::Path;
#[cfg(target_os = "macos")]
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};

pub(super) fn requested_policy(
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
pub(super) const UNIX_EXEC_ANCHOR: &str = "\
while IFS= read -r _; do :; done; \
if [ -n \"$1\" ] && printf '1' > \"$1\"; then exit 0; fi; \
kill -KILL -- \"-$$\" || kill -KILL \"-$$\" || true";

/// One native exec and every ordinary descendant it spawns, contained as a POSIX
/// process group on Unix.
///
/// The requested command is a direct child with its native argv/spawn/status
/// semantics unchanged. A separate stopped anchor owns the group ID until cleanup
/// is issued. Tokio's direct-child waits are cancel-safe; Drop only signals while
/// the still-unreaped anchor fences the numeric PGID against reuse.
#[cfg(unix)]
#[allow(clippy::struct_excessive_bools)] // Cleanup progress, cancellation intent and observed evidence are independent.
pub(super) struct ExecProcessGroup {
    pub(super) anchor: crate::exec_handover::UnixProc,
    /// The sole writer for the anchor's kernel-close death lease. Tokio creates
    /// child pipes close-on-exec, so user commands and descendants cannot inherit
    /// authority to keep the anchor alive after the runner process disappears.
    /// Only an in-place agent update deliberately carries it across `exec`.
    pub(super) runner_lease: Option<std::os::fd::OwnedFd>,
    pub(super) child: crate::exec_handover::UnixProc,
    pub(super) pgid: i32,
    pub(super) running: bool,
    pub(super) reservation: Option<crate::WorkReservation>,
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
    pub(super) wait_killed_group: bool,
    /// Positive pre-cleanup evidence, retained across cancelled wait futures.
    pub(super) background_children_stopped: bool,
    pub(super) termination_requested: bool,
    /// The per-op resource-accounting leaf this exec's processes were placed in (issue #345),
    /// or `None` when isolation is unavailable. Torn down once the process tree is
    /// reaped. Always `None` off Linux (no manager is ever wired there).
    pub(super) op_cgroup: Option<crate::cgroup::OpCgroupHandle>,
    /// Counts this command as running until its process tree is cleaned up.
    pub(super) running_command: Option<crate::command_activity::RunningCommand>,
}

#[cfg(unix)]
impl ExecProcessGroup {
    #[allow(clippy::too_many_lines)] // one ordered containment sequence; each step's failure unwinds the previous ones
    pub(super) fn spawn(
        #[cfg_attr(target_os = "linux", allow(unused_mut))] mut command: tokio::process::Command,
        cgroups: Option<&OpCgroups>,
        requested_policy: OpCgroupConfig,
        run_as: Option<&RunAsChild>,
    ) -> std::io::Result<(Self, ContainedPipes)> {
        #[cfg(not(target_os = "linux"))]
        if run_as.is_some() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "run_as requires Linux",
            ));
        }
        // Create and configure the operation leaf before either child exists.
        // Both start inside it, before user code can create a session-detached
        // or double-forked descendant.
        #[cfg(target_os = "linux")]
        let prepared_op = if let Some(cgroups) = cgroups {
            cgroups.prepare_op(requested_policy)?
        } else {
            None
        };
        #[cfg(target_os = "linux")]
        let placement = match (cgroups, prepared_op.as_ref()) {
            (Some(cgroups), Some(prepared)) => Some(cgroups.open_placement(prepared)?),
            _ => None,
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
            .process_group(0);
        #[cfg(target_os = "linux")]
        let (anchor, lease) = start_anchor(&anchor_command, placement.as_ref())?;
        #[cfg(not(target_os = "linux"))]
        let (anchor, lease) = {
            let mut anchor = anchor_command
                .kill_on_drop(true)
                .stdin(Stdio::piped())
                // The retained null device, never `/dev/null` by path: a machine
                // whose `/dev/null` was removed must still start programs.
                .stdout(crate::null_device::null_stdio())
                .stderr(crate::null_device::null_stdio())
                .spawn()?;
            let lease = anchor.stdin.take();
            (crate::exec_handover::UnixProc::Owned(anchor), lease)
        };
        let pgid = i32::try_from(anchor.id().expect("new anchor must have a pid"))
            .expect("a Unix PID fits pid_t");
        // Own cleanup as soon as the first child exists, including every later
        // setup/spawn error. Signaling a child is not an exit receipt.
        let mut group = Self {
            anchor,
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
        #[cfg(target_os = "linux")]
        {
            group.runner_lease = Some(lease);
        }
        #[cfg(not(target_os = "linux"))]
        {
            group.runner_lease = Some(
                lease
                    .ok_or_else(|| {
                        std::io::Error::other("exec anchor did not expose its runner-death lease")
                    })?
                    .into_owned_fd()?,
            );
        }

        // A failure here, like any later one, is cleaned up by `group`.
        #[cfg(target_os = "linux")]
        let (child, pipes, child_oom_score) = match run_as {
            None => start_sharing_memory(&command, pgid, placement.as_ref())?,
            Some(run_as) => start_as_user(command, pgid, placement.as_ref(), run_as)?,
        };
        #[cfg(not(target_os = "linux"))]
        let (child, pipes) = {
            command.process_group(pgid);
            owned_child(command.spawn()?)
        };
        group.child = child;

        // Make this child (and its inheriting descendants) the kernel OOM
        // killer's preferred victim over an unprotected supervisor (see
        // `exec_oom_score_adj_for_supervisor`). Always applied on Linux —
        // independent of, and composing with, the per-op cgroup below (which
        // bounds systemd-oomd's scope).
        #[cfg(target_os = "linux")]
        if let Some(child_pid) = group.child.id() {
            crate::cgroup::raise_exec_oom_score_adj(child_pid, child_oom_score);
        }

        // Both children started inside the leaf or not at all, so there is
        // nothing to place or repair here.
        #[cfg(target_os = "linux")]
        let op_cgroup = match (cgroups, prepared_op) {
            (Some(cgroups), Some(prepared)) => Some(cgroups.finish_start(prepared)?),
            _ => None,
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
        Ok((group, pipes))
    }

    pub(super) fn terminate(&mut self) -> std::io::Result<()> {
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

    /// Whether anything but the anchor is still alive in this command. With an
    /// operation cgroup the kernel keeps that list; without one, every process
    /// on the machine is inspected.
    fn has_live_children(&self) -> std::io::Result<bool> {
        #[cfg(target_os = "linux")]
        if let Some(cgroup) = &self.op_cgroup {
            return cgroup.has_live_children(self.pgid);
        }
        crate::process_cleanup::group_has_live_children(self.pgid)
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
    pub(super) async fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        let status = self.child.wait().await?;
        if !self.wait_killed_group {
            let had_children = !self.termination_requested && self.has_live_children()?;
            self.terminate()?;
            self.background_children_stopped = had_children;
            self.wait_killed_group = true;
        }
        // A successful signal (including macOS EPERM for a zombie) is not a
        // completed tree. Keep the anchor unreaped while observing descendants.
        while self.has_live_children()? {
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
    pub(super) fn finish_handover(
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
    pub(super) fn adopt(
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

/// A tokio child and the stdio handles taken from it.
#[cfg(unix)]
fn owned_child(
    mut child: tokio::process::Child,
) -> (crate::exec_handover::UnixProc, ContainedPipes) {
    let pipes = (child.stdin.take(), child.stdout.take(), child.stderr.take());
    (crate::exec_handover::UnixProc::Owned(child), pipes)
}

/// Starts the anchor and returns it with the writer of its death lease.
#[cfg(target_os = "linux")]
fn start_anchor(
    command: &tokio::process::Command,
    placement: Option<&crate::cgroup::OpCgroupPlacement>,
) -> std::io::Result<(crate::exec_handover::UnixProc, std::os::fd::OwnedFd)> {
    use std::os::fd::AsFd as _;

    let (stdin, lease) = private_pipe()?;
    // The retained null device, never `/dev/null` by path: a machine whose
    // `/dev/null` was removed must still start programs.
    let null = crate::null_device::null_file()?;
    let pid = opengeni_agent_linux_ffi::spawn_sharing_memory(
        command.as_std(),
        &opengeni_agent_linux_ffi::SpawnOptions {
            stdio: [stdin.as_fd(), null.as_fd(), null.as_fd()],
            process_group: 0,
            oom_score_adj: crate::cgroup::exec_oom_score_adj(),
            cgroup: placement.map(crate::cgroup::OpCgroupPlacement::for_spawn),
        },
    )?;
    Ok((crate::exec_handover::UnixProc::started(pid), lease))
}

/// Starts a command as the agent's own user, without copying the agent's
/// memory map.
#[cfg(target_os = "linux")]
fn start_sharing_memory(
    command: &tokio::process::Command,
    pgid: i32,
    placement: Option<&crate::cgroup::OpCgroupPlacement>,
) -> std::io::Result<(crate::exec_handover::UnixProc, ContainedPipes, Option<u16>)> {
    use std::os::fd::AsFd as _;

    let (child_stdin, stdin) = private_pipe()?;
    let (stdout, child_stdout) = private_pipe()?;
    let (stderr, child_stderr) = private_pipe()?;
    // Before the start, so a failure here leaves no process behind.
    let pipes = (
        Some(tokio::process::ChildStdin::from_std(stdin.into())?),
        Some(tokio::process::ChildStdout::from_std(stdout.into())?),
        Some(tokio::process::ChildStderr::from_std(stderr.into())?),
    );
    let oom_score_adj = crate::cgroup::exec_oom_score_adj();
    let started = opengeni_agent_linux_ffi::spawn_sharing_memory(
        command.as_std(),
        &opengeni_agent_linux_ffi::SpawnOptions {
            stdio: [
                child_stdin.as_fd(),
                child_stdout.as_fd(),
                child_stderr.as_fd(),
            ],
            process_group: pgid,
            oom_score_adj,
            cgroup: placement.map(crate::cgroup::OpCgroupPlacement::for_spawn),
        },
    )?;
    Ok((
        crate::exec_handover::UnixProc::started(started),
        pipes,
        oom_score_adj,
    ))
}

/// Starts a command as another user with `fork`. A child that borrowed the
/// agent's memory would briefly hold it under that user's identity.
#[cfg(target_os = "linux")]
fn start_as_user(
    mut command: tokio::process::Command,
    pgid: i32,
    placement: Option<&crate::cgroup::OpCgroupPlacement>,
    run_as: &RunAsChild,
) -> std::io::Result<(crate::exec_handover::UnixProc, ContainedPipes, Option<u16>)> {
    command.process_group(pgid);
    let oom_score_adj = crate::cgroup::configure_exec_oom_score_adj_before_exec(&mut command);
    if let Some(placement) = placement {
        placement.configure_before_exec(&mut command)?;
    }
    // Registered last: the hooks above still need the agent's privileges.
    crate::run_as::configure_child(run_as, &mut command)?;
    let (child, pipes) = owned_child(command.spawn()?);
    Ok((child, pipes, oom_score_adj))
}

/// A pipe as (read end, write end), closed in every other program.
#[cfg(target_os = "linux")]
fn private_pipe() -> std::io::Result<(std::os::fd::OwnedFd, std::os::fd::OwnedFd)> {
    nix::unistd::pipe2(nix::fcntl::OFlag::O_CLOEXEC).map_err(std::io::Error::from)
}

#[cfg(unix)]
pub(super) fn terminate_unix_process_group(pgid: i32) -> std::io::Result<()> {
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
pub(super) struct ExecProcessGroup {
    pub(super) child: tokio::process::Child,
    pub(super) job: opengeni_agent_windows_ffi::ProcessJob,
    pub(super) cleanup_wait: Option<tokio::task::JoinHandle<std::io::Result<()>>>,
    pub(super) running: bool,
    pub(super) reservation: Option<crate::WorkReservation>,
    pub(super) background_children_stopped: bool,
    pub(super) termination_requested: bool,
    /// Counts this command as running for as long as this owner lives.
    pub(super) _running_command: crate::command_activity::RunningCommand,
}

#[cfg(windows)]
impl ExecProcessGroup {
    pub(super) fn spawn(mut command: tokio::process::Command) -> std::io::Result<Self> {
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
    pub(super) fn take_pipes(&mut self) -> ContainedPipes {
        let child = &mut self.child;
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    }

    /// Terminates the exact owned Job Object, including any remaining children.
    pub(super) fn terminate(&mut self) -> std::io::Result<()> {
        self.termination_requested = true;
        self.job.terminate()
    }

    pub(super) async fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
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

pub(super) async fn read_optional_pipe<R>(pipe: Option<R>) -> std::io::Result<Vec<u8>>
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
pub(super) type ContainedPipes = (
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
    pub(super) group: ExecProcessGroup,
    /// The command's private GitHub gateway proxy, when it asked for one. Its
    /// `Drop` (exit, kill, timeout, cancel or handover) stops the proxy and
    /// removes its directory.
    pub(super) github_gateway: Option<crate::GitHubGatewayGuard>,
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
pub(super) fn spawn_contained_with_policy(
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
    let (group, (stdin, stdout, stderr)) =
        ExecProcessGroup::spawn(command, cgroups, requested_policy, run_as)?;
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
    #[cfg(windows)]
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
pub(super) const PROGRAM_NAME_LIMIT: usize = 160;

/// A program name for an error message: one line, bounded, so an error can
/// never carry a whole script.
pub(super) fn describe_program(program: &std::ffi::OsStr) -> String {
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
