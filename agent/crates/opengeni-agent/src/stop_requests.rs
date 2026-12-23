//! The signals that stop, restart or reconnect the running agent.

use tracing::{info, warn};

#[cfg(unix)]
use super::instance_lock;
#[cfg(target_os = "linux")]
use super::stop_signal;
use super::supervisor;
#[cfg(windows)]
use super::{config, windows_control};

/// The signal the guest init sends to have the agent reconnect at once.
#[cfg(unix)]
pub(super) mod reconnect_signal {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, PoisonError};

    use nix::sys::signal::{pthread_sigmask, SigSet, SigmaskHow, Signal};

    fn usr1() -> SigSet {
        let mut set = SigSet::empty();
        set.add(Signal::SIGUSR1);
        set
    }

    /// What catches `SIGUSR1` until it is handled: the flag it sets.
    static CAUGHT: Mutex<Option<(signal_hook::SigId, Arc<AtomicBool>)>> = Mutex::new(None);

    /// Blocks `SIGUSR1` on this thread until dropped. An exec keeps the
    /// block, and a signal that arrives meanwhile stays pending.
    pub(crate) struct Held(());

    impl Held {
        pub(crate) fn new() -> nix::Result<Self> {
            pthread_sigmask(SigmaskHow::SIG_BLOCK, Some(&usr1()), None)?;
            Ok(Self(()))
        }
    }

    impl Drop for Held {
        fn drop(&mut self) {
            let _ = release();
        }
    }

    /// Unblocks `SIGUSR1` on this thread: one pending is delivered now.
    pub(crate) fn release() -> nix::Result<()> {
        pthread_sigmask(SigmaskHow::SIG_UNBLOCK, Some(&usr1()), None)
    }

    /// In an image that another replaced, which blocked `SIGUSR1` across the
    /// exec ([`Held`]): catches it with a flag until
    /// [`super::spawn_reconnect_handler`] handles it, and unblocks it. Called
    /// first in `main`, before this process starts any thread, since a
    /// thread started with it blocked keeps it blocked, and so does every
    /// process such a thread starts, the user's commands among them, which
    /// then never receive it. One pending since the exec sets the flag now.
    /// An image started otherwise does not have it blocked, and this leaves
    /// it as it is.
    pub(crate) fn catch_until_handled() -> std::io::Result<()> {
        if !SigSet::thread_get_mask()?.contains(Signal::SIGUSR1) {
            return Ok(());
        }
        let came = Arc::new(AtomicBool::new(false));
        let id = signal_hook::flag::register(signal_hook::consts::SIGUSR1, Arc::clone(&came))?;
        *CAUGHT.lock().unwrap_or_else(PoisonError::into_inner) = Some((id, came));
        release()?;
        Ok(())
    }

    /// Ends [`catch_until_handled`]'s catching, now that `SIGUSR1` is
    /// handled: whether it came meanwhile.
    pub(crate) fn handled() -> bool {
        let caught = CAUGHT.lock().unwrap_or_else(PoisonError::into_inner).take();
        let Some((id, came)) = caught else {
            return false;
        };
        signal_hook::low_level::unregister(id);
        came.load(Ordering::SeqCst)
    }
}

/// Wires `SIGUSR1` to an immediate reconnect: the guest init sends it when
/// the sandbox's host has no stream for the agent's connections (after a
/// move, a recovery on another host or a restart of the host agent).
///
/// An image this one replaced blocked it across the exec (see
/// [`exec_verified_successor`]), and `main` caught it from its start
/// ([`reconnect_signal::catch_until_handled`]); one that came meanwhile
/// reconnects this image at once.
pub(super) fn spawn_reconnect_handler(reconnect: supervisor::ReconnectSignal) {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut restored = match signal(SignalKind::user_defined1()) {
            Ok(restored) => restored,
            Err(error) => {
                // Still caught or blocked, it waits rather than ends this
                // process.
                warn!(%error, "could not install the SIGUSR1 handler; reconnects after the host loses the link wait for back-off");
                return;
            }
        };
        if reconnect_signal::handled() {
            info!("the host lost this sandbox's connections while this image started; reconnecting at once");
            reconnect.request();
        }
        // Unblocked already, unless `main` could not catch it.
        if let Err(error) = reconnect_signal::release() {
            warn!(%error, "could not unblock SIGUSR1; reconnects after the host loses the link wait for back-off");
        }
        tokio::spawn(async move {
            while restored.recv().await.is_some() {
                info!("the host lost this sandbox's connections; reconnecting at once");
                reconnect.request();
            }
        });
    }
    #[cfg(not(unix))]
    drop(reconnect);
}

/// Spawns a task that triggers a clean shutdown on SIGINT or (unix) SIGTERM.
pub(super) fn spawn_signal_handler(shutdown: supervisor::ShutdownSignal) {
    tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        info!("received stop signal; shutting down cleanly");
        shutdown.request();
        if shutdown.is_update() {
            warn!("stop ignored: restart already under way");
        }
    });
}

/// How long a restart request waits for a stop sent together with it.
#[cfg(unix)]
pub(super) const RESTART_STOP_GRACE: std::time::Duration = std::time::Duration::from_millis(250);

/// Wires [`instance_lock::RESTART_SIGNAL`] to replacing this process image
/// with the installed binary. Without a handler the signal would end the
/// process, so the lock advertises it only when this returns `true`.
#[cfg(unix)]
pub(super) fn spawn_restart_handler(shutdown: supervisor::ShutdownSignal) -> bool {
    use tokio::signal::unix::{signal, SignalKind};
    let mut restart = match signal(SignalKind::from_raw(instance_lock::RESTART_SIGNAL as i32)) {
        Ok(restart) => restart,
        Err(error) => {
            warn!(%error, "could not handle the restart signal; `opengeni-agent restart` cannot restart this agent");
            return false;
        }
    };
    tokio::spawn(async move {
        while restart.recv().await.is_some() {
            // A stop sent with it is delivered after it (lower signal numbers
            // come first): give that stop a moment to win.
            tokio::time::sleep(RESTART_STOP_GRACE).await;
            if shutdown.request_restart() {
                info!("asked to restart; starting the installed binary in this process");
                return;
            }
            info!("asked to restart while already stopping; stopping instead");
        }
    });
    true
}

/// Resolves once an OS stop signal arrives (Ctrl-C everywhere; SIGTERM on unix;
/// on Windows also a closing console and `opengeni-agent stop`'s pipe request).
/// On Linux a stop signal one of the agent's own commands sent (`kill -1` in a
/// command) does not count (see `stop_signal`).
pub(super) async fn wait_for_shutdown_signal() {
    #[cfg(target_os = "linux")]
    match stop_signal::wait().await {
        Ok(()) => return,
        Err(e) => {
            warn!(error = %e, "could not tell a command's stop signal from others; any stop signal stops the agent");
        }
    }
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = match signal(SignalKind::terminate()) {
            Ok(s) => s,
            Err(e) => {
                warn!(error = %e, "could not install SIGTERM handler; relying on Ctrl-C only");
                let _ = tokio::signal::ctrl_c().await;
                return;
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(windows)]
    {
        let stop_request = async {
            match config::config_dir() {
                Ok(dir) => windows_control::wait_for_stop_request(&dir).await,
                Err(_) => std::future::pending().await,
            }
        };
        let console_closing = async {
            match tokio::signal::windows::ctrl_close() {
                Ok(mut close) => {
                    close.recv().await;
                }
                Err(_) => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            () = stop_request => {}
            () = console_closing => {}
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(all(test, target_os = "linux"))]
mod stop_signal_tests {
    use std::io::{BufRead as _, BufReader, Lines};
    use std::process::{Child, ChildStdout, Command, Stdio};
    use std::time::Duration;

    use nix::sys::signal::{kill, Signal};
    use nix::unistd::Pid;

    /// The command the re-executed agent runs.
    const SCRIPT: &str = "OPENGENI_TEST_STOP_SIGNAL_SCRIPT";
    /// Set when the re-executed agent should exit once it survived.
    const EXIT_AFTER: &str = "OPENGENI_TEST_STOP_SIGNAL_EXIT";
    const CHILD_TEST: &str = "stop_requests::stop_signal_tests::agent_running_one_command";

    /// Only re-executed by the tests below. Waits for a stop signal as the
    /// agent does, runs `$OPENGENI_TEST_STOP_SIGNAL_SCRIPT` as one of its
    /// contained commands (with `$AGENT` naming this process), and prints the
    /// verdict `survived` when the command ended without stopping it, then
    /// `stopped` when a stop signal from elsewhere arrives.
    #[test]
    #[ignore = "re-executed by the stop signal tests"]
    fn agent_running_one_command() {
        let Some(script) = std::env::var_os(SCRIPT) else {
            return;
        };
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("runtime");
        runtime.block_on(async move {
            let mut stop = tokio::spawn(super::wait_for_shutdown_signal());
            // Wait until it handles both stop signals, as the agent does once
            // it started.
            wait_until_handled(&[Signal::SIGTERM, Signal::SIGINT]).await;
            let mut command = tokio::process::Command::new("/bin/sh");
            command
                .arg("-c")
                .arg(script)
                .env("AGENT", std::process::id().to_string());
            let mut exec =
                opengeni_agent_platform::spawn_contained(command, None).expect("start the command");
            drop(exec.stdin.take());
            tokio::time::timeout(Duration::from_secs(20), exec.wait())
                .await
                .expect("the command ends")
                .expect("the command's status");
            if tokio::time::timeout(Duration::from_millis(700), &mut stop)
                .await
                .is_ok()
            {
                println!("\nverdict: stopped by its own command");
                std::process::exit(3);
            }
            println!("\nverdict: survived");
            if std::env::var_os(EXIT_AFTER).is_some() {
                std::process::exit(0);
            }
            stop.await.expect("the stop wait");
            println!("\nverdict: stopped");
        });
    }

    /// Waits until this process handles every one of `signals`.
    async fn wait_until_handled(signals: &[Signal]) {
        let wanted = signals
            .iter()
            .fold(0_u64, |mask, signal| mask | 1 << (*signal as i32 - 1));
        for _ in 0..400 {
            let caught = std::fs::read_to_string("/proc/self/status")
                .ok()
                .and_then(|status| {
                    status
                        .lines()
                        .find_map(|line| line.strip_prefix("SigCgt:"))
                        .and_then(|mask| u64::from_str_radix(mask.trim(), 16).ok())
                })
                .unwrap_or(0);
            if caught & wanted == wanted {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("the stop signal handlers were never installed");
    }

    /// Sends the agent `TERM` and `INT` in the ways a command does, many
    /// times over, so a sender that exits before the agent can look it up is
    /// covered: the shell's own `kill`, `/bin/kill` where it exists, a nested
    /// shell, and a `kill` that ends the script.
    const SIGNAL_THE_AGENT: &str = "i=0; while [ $i -lt 10 ]; do \
         kill -TERM \"$AGENT\"; \
         if [ -x /bin/kill ]; then /bin/kill -INT \"$AGENT\"; fi; \
         sh -c 'kill -TERM \"$AGENT\"'; \
         sh -c 'kill -INT \"$AGENT\"'; \
         i=$((i + 1)); done; \
         kill -TERM \"$AGENT\"";

    /// `kill -1` as commands send it. The first keeps its own shell alive and
    /// ends with a nested shell's `kill -1`, a sender often gone before the
    /// agent can look it up. In the second, `/bin/kill -1` (where it exists)
    /// also ends the command's shell, so the sender is often an orphaned
    /// zombie by then.
    const KILL_MINUS_ONE: [&str; 2] = [
        "trap '' TERM INT; kill -TERM -1; kill -INT -1; sh -c 'kill -TERM -1; kill -INT -1'",
        "if [ -x /bin/kill ]; then /bin/kill -TERM -- -1; else kill -TERM -1; fi; sleep 1",
    ];

    fn agent_command(script: &str) -> Command {
        let mut command = Command::new(std::env::current_exe().expect("test binary"));
        command
            .args([
                "--ignored",
                "--exact",
                CHILD_TEST,
                "--nocapture",
                "--test-threads=1",
            ])
            .env(SCRIPT, script)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        command
    }

    fn next_line(lines: &mut Lines<BufReader<ChildStdout>>) -> String {
        for line in lines.by_ref() {
            // libtest may print the test's name on the same line.
            if let Some(verdict) = line.expect("agent output").split("verdict: ").nth(1) {
                return verdict.to_string();
            }
        }
        "(no verdict: the agent ended)".to_string()
    }

    fn start(mut command: Command) -> (Child, Lines<BufReader<ChildStdout>>) {
        let mut child = command.spawn().expect("start the agent");
        let lines = BufReader::new(child.stdout.take().expect("stdout")).lines();
        (child, lines)
    }

    /// A command that signals the agent itself, as `pkill -f opengeni` or a
    /// group signal aimed at the wrong group does, no longer stops it; a stop
    /// signal from anywhere else still does.
    #[test]
    fn a_stop_signal_from_the_agents_own_command_does_not_stop_it() {
        let (mut agent, mut lines) = start(agent_command(SIGNAL_THE_AGENT));
        let verdict = next_line(&mut lines);
        if verdict != "survived" {
            let _ = agent.kill();
            let _ = agent.wait();
        }
        assert_eq!(verdict, "survived");
        let pid = Pid::from_raw(i32::try_from(agent.id()).expect("pid"));
        kill(pid, Signal::SIGTERM).expect("stop the agent from outside");
        assert_eq!(next_line(&mut lines), "stopped");
        let status = agent.wait().expect("agent status");
        assert!(status.success(), "agent exit {status:?}");
    }

    /// The `unshare` arguments for a private PID namespace (with its own
    /// `/proc`): as real root, or in a rootless user namespace. `None` where
    /// neither is permitted.
    fn private_pid_namespace_args() -> Option<&'static [&'static str]> {
        const ROOT: &[&str] = &["--pid", "--fork", "--mount-proc"];
        const ROOTLESS: &[&str] = &[
            "--user",
            "--map-root-user",
            "--pid",
            "--fork",
            "--mount-proc",
        ];
        let works = |args: &[&str]| {
            Command::new("unshare")
                .args(args)
                .arg("true")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        };
        if nix::unistd::geteuid().is_root() && works(ROOT) {
            Some(ROOT)
        } else if works(ROOTLESS) {
            Some(ROOTLESS)
        } else {
            None
        }
    }

    /// Regression: `kill -1` in a command signals every process of the user,
    /// the agent among them, and the agent went offline. Runs the real
    /// `kill -1` in a private PID namespace, so it reaches nothing outside this
    /// test. Skips where no such namespace is permitted, unless
    /// `OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE` is set (Linux agent CI).
    #[test]
    fn kill_minus_one_in_a_command_leaves_the_agent_running() {
        let Some(namespace) = private_pid_namespace_args() else {
            assert!(
                std::env::var_os("OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE")
                    .is_none_or(|value| value.is_empty()),
                "OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE is set, but this machine permits no private PID namespace"
            );
            eprintln!("skipping: this machine permits no private PID namespace");
            return;
        };
        for script in KILL_MINUS_ONE {
            // The namespace's first process is immune to `kill -1`, so a shell
            // takes that place and the agent runs as its child.
            let inner = agent_command(script);
            let mut command = Command::new("unshare");
            command
                .args(namespace)
                .arg("/bin/sh")
                .arg("-c")
                .arg("\"$0\" \"$@\" & wait $!")
                .arg(inner.get_program())
                .args(inner.get_args())
                .env(EXIT_AFTER, "1")
                .env(SCRIPT, script)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit());
            let (mut agent, mut lines) = start(command);
            let verdict = next_line(&mut lines);
            let status = agent.wait().expect("namespace status");
            assert_eq!(verdict, "survived", "{script}: namespace exit {status:?}");
            assert!(status.success(), "{script}: namespace exit {status:?}");
        }
    }
}
