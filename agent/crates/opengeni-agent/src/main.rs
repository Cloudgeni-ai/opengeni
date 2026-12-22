//! The Opengeni self-hosted agent binary.
//!
//! Run your own machine as a first-class Opengeni sandbox. After a one-time
//! device-flow enrollment the agent dials the Opengeni control plane over NATS,
//! claims one process generation and subscribes to its exact authority subject
//! (`agent.<ws>.<id>.connection.<instance>.rpc`), then answers control RPCs
//! (exec / filesystem / git today; terminal + desktop
//! streams in M8) against the host — all with bulletproof, full-jitter reconnect
//! resiliency and a clean SIGINT/SIGTERM going-offline (§23.0).
//!
//! # Architecture (M6)
//!
//! * [`enrollment`] — the device-flow client; **the single module owning the
//!   enrollment HTTP wire shape** (the M5 reconciliation seam).
//! * [`config`] — deployment-aware owner-only connection documents + migration.
//! * [`dispatch`] — the `ControlRequest` → [`Platform`](opengeni_agent_platform::Platform)
//!   → `ControlResponse` table; a handler error is a typed `AgentError`, never a
//!   panic.
//! * [`backoff`] — full-jitter exponential backoff (the resiliency headline).
//! * [`job`] — the op-stream job pump: one task per op, streaming a contained
//!   child through the engine's retention/credit-flow to an injected frame sink.
//! * [`metrics`] — the heartbeat metrics sample (deepened in M10).
//! * [`supervisor`] — dial → serve → reconnect, forever, with heartbeats + the
//!   clean going-offline.
//! * [`cli`] — the `run` / `connect` / `connections` / `disconnect` / `service` /
//!   `update` / `uninstall` surface plus native exact-attempt Codemode calls.
//! * [`service`] — the ordinary background-service lifecycle glue.
//! * [`update`] — the `update` subcommand wiring the self-update crate.
//! * [`uninstall`] — the `uninstall` subcommand (remove binary/creds/enrollment).
//!
//! The DESKTOP + terminal/framebuffer STREAMS are M8: the
//! [`Platform`](opengeni_agent_platform::Platform) trait declares them and the
//! dispatch table routes them, but they return a typed not-yet-implemented error
//! today, leaving clean seams.

#![doc(html_root_url = "https://docs.rs/opengeni-agent")]

mod backoff;
mod boot;
mod browser_bridge;
mod browser_control_http;
mod browser_sidecar;
mod build_identity;
mod capacity;
mod cli;
mod codemode;
mod compute;
mod config;
mod control_signature;
mod credential_renewal;
mod dispatch;
mod embedded_runtime;
mod engine;
mod enrollment;
#[cfg(unix)]
mod handover;
mod instance_lock;
mod inventory;
mod job;
#[cfg(target_os = "linux")]
mod keeper;
mod log_file;
mod metrics;
mod ops;
mod overrides;
// Only a Windows agent can run inside an app package; the plan is plain Rust
// and tested everywhere.
#[cfg_attr(not(windows), allow(dead_code))]
mod packaged_native_host;
mod restart;
mod rpc_replay;
mod service;
mod shell_tools;
#[cfg(target_os = "linux")]
mod stop_signal;
mod stream_digest;
mod supervisor;
mod uninstall;
mod update;
mod uploads;
mod windows_control;
mod windows_task;

use std::{path::Path, sync::Arc};

use clap::{CommandFactory as _, Parser as _};
use opengeni_agent_platform::{NativePlatform, Platform, PlatformError};
use opengeni_agent_stream::{RelayCredential, RelayHub, RelayHubConfig};
use tracing::{error, info, warn};
use tracing_subscriber::EnvFilter;

use browser_bridge::BrowserBridgeServer;
use browser_sidecar::BrowserSidecarManager;
use cli::{Cli, Command, DisconnectArgs, EnrollArgs, RunArgs};
use config::{StoredConnection, StoredCredentials};
use enrollment::{EnrollmentOffer, EnrollmentRequest, InstallIdentity};
use supervisor::{Supervisor, SupervisorLink};

/// The default control-plane API base URL when neither `--api-url` nor
/// `$OPENGENI_API_URL` is set.
pub(crate) const DEFAULT_API_URL: &str = "https://app.opengeni.ai";

/// Local connection-file reconciliation cadence. This is a responsiveness
/// setpoint, not a network or operation timeout.
const CONNECTION_RELOAD_INTERVAL: std::time::Duration = std::time::Duration::from_secs(2);

/// Process entry point. Parses the CLI, initializes tracing, and dispatches to
/// the selected subcommand. Returns a non-zero exit code on a fatal error.
fn main() -> std::process::ExitCode {
    // First, before any thread exists: an image this one replaced blocked
    // the reconnect signal across the exec, and every thread started with
    // it blocked would keep it so, as would every command it starts.
    #[cfg(unix)]
    let caught = reconnect_signal::catch_until_handled();
    if browser_bridge::is_native_host_invocation() {
        let config_dir = browser_bridge::native_host_config_dir();
        init_native_host_tracing(config_dir.as_deref().ok());
        return match browser_bridge::run_native_host(config_dir) {
            Ok(()) => std::process::ExitCode::SUCCESS,
            Err(error) => {
                error!(%error, "browser native host exited with an error");
                std::process::ExitCode::FAILURE
            }
        };
    }
    // Before any thread or child process exists: commands the previous agent
    // image handed over must not leak into anything spawned from here on.
    #[cfg(unix)]
    let inherited = handover::inherit_from_env();
    let cli = Cli::parse();
    // A foreground Linux agent that nothing would start again becomes a small
    // keeper that runs the real agent as its child and starts it again when
    // the kernel kills it (see `keeper`). Decided before any thread exists.
    // An image continuing handed-over commands keeps serving them itself.
    #[cfg(target_os = "linux")]
    if !keeper::kept_by_parent()
        && matches!(inherited, Ok(false))
        && keeper::wanted(&cli, hosted_by_desktop_app())
    {
        if let Some(code) = update::installed_executable().ok().and_then(keeper::keep) {
            return code;
        }
    }
    // Only the long-running agent persists its log; one-shot CLI commands
    // print to the terminal and must not interleave with the service's file.
    let persistent = matches!(cli.command, None | Some(Command::Run(_)));
    init_tracing(persistent);
    #[cfg(target_os = "linux")]
    keeper::report_restart();
    #[cfg(unix)]
    if let Err(error) = caught {
        error!(%error, "could not catch SIGUSR1 while this image starts: it stays blocked, in the commands this agent runs too");
    }
    #[cfg(unix)]
    match inherited {
        Ok(true) => info!("continuing commands handed over by the previous agent image"),
        Ok(false) => {}
        Err(error) => {
            error!(%error, "commands handed over by the previous agent image could not be continued; they end");
        }
    }

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("failed to start the async runtime: {e}");
            return std::process::ExitCode::FAILURE;
        }
    };

    let result = runtime.block_on(dispatch_command(cli));
    match result {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(e) => {
            if e.downcast_ref::<restart::NotRunning>().is_some() {
                println!("opengeni-agent is not running.");
                return std::process::ExitCode::from(restart::NOT_RUNNING_EXIT_CODE);
            }
            if let Some(error) = e.downcast_ref::<codemode::CodemodeError>() {
                eprintln!("{}", error.receipt());
            } else {
                error!(error = %e, "agent exited with an error");
            }
            std::process::ExitCode::FAILURE
        }
    }
}

/// Initializes structured `tracing` from `$RUST_LOG` (default `info`). Secret
/// values are NEVER logged; only op labels, counts, and timings.
///
/// With `persistent`, events also go to the size-bounded `<config>/logs/agent.log`
/// and panics are recorded there before the default hook runs, so a crashed
/// agent stays diagnosable on hosts whose service manager keeps no output.
/// A service definition that captures stderr itself sets
/// `OPENGENI_AGENT_STDERR_LOG=off` so the same lines are not stored twice.
fn init_tracing(persistent: bool) {
    use tracing_subscriber::layer::SubscriberExt as _;
    use tracing_subscriber::util::SubscriberInitExt as _;

    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info,opengeni_agent=info"));
    let mut file_error = None;
    let log = if persistent {
        match config::config_dir() {
            Ok(dir) => {
                let directory = log_file::log_directory(&dir);
                log_file::bound_appended_file(
                    &directory.join(log_file::AGENT_STDERR_LOG),
                    log_file::MAX_LOG_BYTES,
                );
                match log_file::RotatingLogFile::open(
                    &directory,
                    log_file::AGENT_LOG,
                    log_file::MAX_LOG_BYTES,
                ) {
                    Ok(log) => Some(log),
                    Err(error) => {
                        file_error = Some(format!("{}: {error}", directory.display()));
                        None
                    }
                }
            }
            Err(error) => {
                file_error = Some(error.to_string());
                None
            }
        }
    } else {
        None
    };
    let stderr_enabled = log.is_none()
        || !std::env::var(opengeni_agent_platform::service::AGENT_STDERR_LOG_ENV)
            .is_ok_and(|value| value == "off");
    let console = stderr_enabled.then(|| tracing_subscriber::fmt::layer().with_target(false));
    let file = log.map(|log| {
        tracing_subscriber::fmt::layer()
            .with_target(false)
            .with_ansi(false)
            .with_writer(log)
    });
    let installed = tracing_subscriber::registry()
        .with(filter)
        .with(console)
        .with(file)
        .try_init()
        .is_ok();
    if let Some(error) = file_error {
        warn!(%error, "agent log file unavailable; logging to the console only");
    }
    if persistent && installed {
        install_panic_logging();
    }
}

/// Records a panic, with its backtrace, through `tracing` before the default
/// hook prints it. A panic on a worker thread is otherwise only visible on the
/// console, which a background service usually does not keep.
fn install_panic_logging() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        let backtrace = std::backtrace::Backtrace::force_capture();
        error!(
            thread = thread.name().unwrap_or("unnamed"),
            panic = %info,
            %backtrace,
            "agent panicked"
        );
        default_hook(info);
    }));
}

/// The Native Messaging host's stdout is Chrome's message channel: a log line
/// there is read as a frame length and Chrome drops the connection. Its logs go
/// to stderr without terminal colors, and, because Chrome discards a host's
/// stderr, also to the size-bounded `<config>/logs/browser-native-host.log`.
fn init_native_host_tracing(config_dir: Option<&Path>) {
    use tracing_subscriber::layer::SubscriberExt as _;
    use tracing_subscriber::util::SubscriberInitExt as _;

    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info,opengeni_agent=info"));
    let log = config_dir.and_then(|dir| {
        log_file::RotatingLogFile::open(
            &log_file::log_directory(dir),
            log_file::NATIVE_HOST_LOG,
            log_file::MAX_NATIVE_HOST_LOG_BYTES,
        )
        .ok()
    });
    let file = log.map(|log| {
        tracing_subscriber::fmt::layer()
            .with_target(false)
            .with_ansi(false)
            .with_writer(log)
    });
    let installed = tracing_subscriber::registry()
        .with(filter)
        .with(
            tracing_subscriber::fmt::layer()
                .with_target(false)
                .with_ansi(false)
                .with_writer(std::io::stderr),
        )
        .with(file)
        .try_init()
        .is_ok();
    if installed {
        install_panic_logging();
    }
}

/// Routes a parsed CLI to its handler.
async fn dispatch_command(cli: Cli) -> anyhow_lite::Result {
    // `uninstall` only narrows its deployments to a `--api-url` typed on the
    // command line; `$OPENGENI_API_URL` never changes where it sends anything.
    let explicit_api_url = cli::api_url_on_command_line(std::env::args_os())
        .then(|| cli.api_url.clone())
        .flatten();
    let api_url = cli
        .api_url
        .clone()
        .unwrap_or_else(|| DEFAULT_API_URL.to_string());
    let Some(command) = cli.command else {
        // No subcommand. This is reached BOTH by a bare `opengeni-agent` in a
        // terminal AND by a Finder/Raycast/`open` launch of the .app bundle, which
        // execs the binary with no args and no controlling TTY. A blind
        // enroll-if-needed-then-serve (the old `Command::default()` = `run`) turns
        // that GUI launch into a headless process with no visible UI — which
        // LaunchServices reports as "the application does not respond" and which,
        // when not yet enrolled, drops into an invisible device-flow that can never
        // show its user code. So branch on enrollment: a double-click of an ENROLLED
        // machine starts the agent (the nicest outcome), and an un-enrolled one
        // prints usage and exits promptly — never a zombie.
        return run_default(&api_url).await;
    };
    match command {
        Command::Run(args) => run(args, &api_url).await,
        Command::Connect(args) | Command::Enroll(args) => {
            enroll_command(args, &api_url).await.map(|_| ())
        }
        Command::Connections => list_connections(),
        Command::Disconnect(args) => disconnect(&args),
        Command::Start(args) => service::ensure_running(&args).map_err(string_err),
        Command::Stop(args) => service::stop(&args).map_err(string_err),
        Command::Status(args) => service::show_status(&args).map_err(string_err),
        Command::Service(args) => service::run(&args).map_err(string_err),
        Command::Permissions(args) => {
            if let Some(permission) = args.request {
                request_permission(permission);
            }
            println!("{}", permissions_json());
            Ok(())
        }
        Command::Update(args) => {
            // The updater is synchronous (download → verify → swap); run it on a
            // blocking thread so it never stalls the async runtime.
            tokio::task::spawn_blocking(move || update::run(&args))
                .await
                .map_err(to_boxed)?
                .map_err(string_err)
        }
        Command::Codemode(args) => codemode::run(args).await.map_err(to_boxed),
        Command::Restart => restart::run().await,
        Command::Uninstall(args) => uninstall::run(&args, explicit_api_url.as_deref())
            .await
            .map_err(string_err),
        Command::BrowserNativeHost(_) => tokio::task::spawn_blocking(|| {
            browser_bridge::run_native_host(browser_bridge::native_host_config_dir())
        })
        .await
        .map_err(to_boxed)?
        .map_err(to_boxed),
    }
}

/// Handles a bare `opengeni-agent` invocation (no subcommand) so a GUI launch of
/// the `.app` bundle NEVER hangs as a headless zombie. Finder/Raycast/`open`
/// execute the binary with no args and
/// no TTY:
///   * already enrolled → behave exactly like `run` (a double-click starts the
///     agent — the nicest outcome; it serves deliberately until stopped);
///   * not enrolled (or credentials unreadable) → print usage to stderr and exit 0
///     promptly, rather than dropping into an invisible device-flow enroll that
///     needs a workspace id + a visible TTY and would otherwise appear to hang.
async fn run_default(api_url: &str) -> anyhow_lite::Result {
    if config::load_connections().map_err(to_boxed)?.is_empty() {
        // Not enrolled (or creds unreadable): show how to get started and exit
        // cleanly. Help goes to stderr so a `opengeni-agent | …` pipe is unchanged.
        eprintln!("{}", Cli::command().render_help());
        eprintln!(
            "This machine is not connected yet. Run `opengeni-agent connect` (see the \
             Machines page for the one-liner), then `opengeni-agent run`."
        );
        Ok(())
    } else {
        run(RunArgs::default(), api_url).await
    }
}

/// Wraps a human-facing error string into the boxed handler error.
fn string_err(message: String) -> anyhow_lite::BoxError {
    Box::<dyn std::error::Error + Send + Sync>::from(message)
}

/// Prints the non-secret local connection inventory.
fn list_connections() -> anyhow_lite::Result {
    let connections = config::load_connections().map_err(to_boxed)?;
    if connections.is_empty() {
        println!("No Opengeni connections configured. Run `opengeni-agent connect`.");
        return Ok(());
    }
    println!("Configured Opengeni connections ({}):", connections.len());
    for connection in connections {
        println!(
            "  {}  {}  workspace={}  agent={}",
            connection.connection_id,
            connection.api_url,
            connection.credentials.workspace_id,
            connection.credentials.agent_id
        );
        match connection.authentication_state {
            Some(config::AuthenticationState::RenewalRequired) => println!(
                "    Authentication rejected; transport retries paused while credentials are renewed."
            ),
            Some(config::AuthenticationState::ReconnectRequired) => println!(
                "    Reconnect required; automatic retries stopped. Run `{}` or disconnect this saved connection.",
                supervisor::rejected_bearer_reconnect_command(
                    Some(&connection.api_url),
                    &connection.credentials.workspace_id,
                )
            ),
            None => {}
        }
    }
    Ok(())
}

/// Removes one local connection. The running process watches the connection
/// directory and cleanly takes only this link offline; all others keep serving.
fn disconnect(args: &DisconnectArgs) -> anyhow_lite::Result {
    let connections = config::load_connections().map_err(to_boxed)?;
    let matches: Vec<_> = connections
        .iter()
        .filter(|connection| connection.connection_id.starts_with(&args.connection))
        .collect();
    match matches.as_slice() {
        [] => Err(string_err(format!(
            "no connection matches {:?}; run `opengeni-agent connections`",
            args.connection
        ))),
        [connection] => {
            let id = connection.connection_id.clone();
            let api_url = connection.api_url.clone();
            config::remove_connection(&id).map_err(to_boxed)?;
            println!("Disconnected {id} from {api_url}.");
            println!(
                "The local link stops automatically; remove the offline machine in that workspace if you also want to revoke its enrollment."
            );
            Ok(())
        }
        _ => Err(string_err(format!(
            "connection prefix {:?} is ambiguous; use a longer id from `opengeni-agent connections`",
            args.connection
        ))),
    }
}

/// The FOREGROUND `run` command: enroll-if-needed, then dial + serve until a
/// clean SIGINT/SIGTERM stops it.
#[allow(clippy::too_many_lines)]
async fn run(args: RunArgs, api_url: &str) -> anyhow_lite::Result {
    if let Some(link_file) = args.compute.clone() {
        return run_compute(&args, &link_file).await;
    }
    // Capture before any managed update replaces the running executable inode.
    update::installed_executable().map_err(string_err)?;
    // A verified self-update may have exec'd this new binary from the exact old
    // generated systemd unit. Refresh that narrowly-proven definition (its
    // restart policy; systemd applies it on reload without restarting us)
    // before admission.
    if let Err(error) = service::inspect_managed_service_definition() {
        warn!(
            %error,
            "could not inspect the managed service definition; continuing without assuming operation-cgroup capability"
        );
    }

    // A service manager may start us at the filesystem root (launchd does for a
    // LaunchAgent installed before the plist named a WorkingDirectory) or in the
    // Windows system directory (a Windows service). Neither is a usable
    // workspace, so work from the user's home instead; the platform below
    // reports the same directory as the workspace root.
    match opengeni_agent_platform::adopt_workspace_working_directory() {
        Ok(Some(directory)) => info!(
            directory = %directory.display(),
            "started at the filesystem root or system directory; using the home directory as the workspace"
        ),
        Ok(None) => {}
        Err(error) => warn!(
            %error,
            "started at the filesystem root or system directory and could not move to the home directory"
        ),
    }

    // Single-instance guard, taken before enroll-if-needed or any dial (the only
    // earlier action is the no-work service-definition handoff above): an
    // enrolled agent's NATS subject IS its identity, so two `run` processes on one
    // machine become duplicate control-RPC responders + heartbeat publishers and
    // ops route nondeterministically. This was seen live twice — a Finder/Raycast
    // run-by-default racing a terminal `run`. Held for the whole process lifetime
    // (dropped when `run` returns), and by the OS when the process exits, so a
    // crashed holder self-heals. Covers BOTH explicit `run` and run-by-default,
    // since both land here; `enroll`/`service`/`update`/`uninstall` do NOT lock.
    let mut instance_lock_guard: Option<instance_lock::InstanceLock> = match instance_lock::acquire(
    ) {
        Ok(lock) => Some(lock),
        Err(instance_lock::LockError::Contended { holder_pid }) => {
            let pid = holder_pid.map_or_else(|| "unknown".to_owned(), |p| p.to_string());
            // A launcher double-click of an already-running agent is a no-op, not an
            // error: print a clear line and exit 0 (SUCCESS) rather than a failure.
            eprintln!("opengeni-agent is already running (pid {pid}) — this instance will exit");
            return Ok(());
        }
        Err(e) => {
            // Fail-open: the guard is a safety net, not a hard gate. If the lock
            // file cannot be created/locked (unusual — same dir as credentials),
            // warn and continue rather than refuse to start.
            warn!(error = %e, "could not acquire the single-instance lock; continuing without it");
            None
        }
    };

    // macOS: request the Screen Recording + Accessibility grants ONCE so a
    // display-capable Mac can probe + advertise its display (the supervisor's
    // per-connect `capabilities()` re-probe then reflects a freshly-granted
    // display). A denied/pending grant degrades cleanly to `display_unavailable`
    // and never blocks the serve loop. No-op on every non-macOS / feature-off build.
    // Skipped entirely while screen control is turned off in the desktop app.
    if !screen_control_turned_off() {
        ensure_macos_desktop_grants();
    }

    // A desktop app starts this agent as its own helper. Chrome's attached-browser
    // bridge then has to point at this copy, since no service install wrote it,
    // unless the app's people don't use the extension: then this agent leaves the
    // bridge to the other agents on the computer.
    let config_dir = config::config_dir().ok();
    if hosted_by_desktop_app() {
        if hosted_browser_extension_value(
            std::env::var_os(DESKTOP_BROWSER_EXTENSION_ENV).as_deref(),
        ) {
            if let Some(directory) = &config_dir {
                register_hosted_native_host(directory);
            }
        } else {
            release_hosted_native_host();
        }
    }

    // Connect if we have no persisted connection yet ("connect-if-needed").
    let existing_connections = config::load_connections().map_err(to_boxed)?;
    let connections = if existing_connections.is_empty() {
        info!("no connection found; starting device-flow connection");
        let enroll_args = EnrollArgs {
            channel: args.channel.clone(),
            workspace_id: args.workspace_id.clone(),
            machine_name: args.machine_name.clone(),
            force: false,
            // A foreground `run` that needs to enroll honors a CI token if present
            // (so `OPENGENI_ENROLL_TOKEN … run` works), else the device flow.
            token: std::env::var("OPENGENI_ENROLL_TOKEN").ok(),
            non_interactive: false,
        };
        vec![enroll_command(enroll_args, api_url).await?]
    } else {
        let connections = existing_connections;
        info!(
            count = connections.len(),
            "loaded configured Opengeni connections"
        );
        connections
    };

    // Establish per-op OOM cgroup isolation (issue #345) BEFORE spawning any
    // agent-infra child (e.g. Xvfb below). systemd places the service process in the
    // generated unit's `supervisor` subgroup; startup verifies that topology, so
    // children spawned afterward inherit the supervisor leaf and only host execs
    // land in their own per-op memory leaves. Returns None (a logged, graceful
    // no-op) when that compatible delegated cgroup-v2 topology is unavailable —
    // the agent then serves exactly as before, with no per-op isolation.
    // Leaves of commands handed over by the previous image stay in place.
    #[cfg(unix)]
    let handed_over_cgroups = handover::inherited_cgroup_dirs();
    #[cfg(not(unix))]
    let handed_over_cgroups: Vec<std::path::PathBuf> = Vec::new();
    let op_cgroups = operation_cgroups(&handed_over_cgroups)?;

    // Opt-in Xvfb for a headless Linux box (`--virtual-desktop`). Held for the run
    // lifetime; dropping it (on stop) tears the virtual display down. Linux-only.
    let _virtual_desktop = maybe_spawn_virtual_desktop(&args);

    // Build the shared host platform after Xvfb is present. Every connection gets
    // a cheap clone wired to its OWN relay credentials; the desktop backend and
    // OOM-isolation manager remain shared Arcs underneath.
    let mut platform = NativePlatform::new();
    if let Some(cgroups) = op_cgroups {
        platform = platform.with_oom_isolation(cgroups);
    }
    if screen_control_turned_off() {
        // Turned off in the desktop app on this computer: no screen, no input,
        // and no question to the system about either, whatever the
        // connection's consent says. The app restarts this agent to undo it.
        info!("screen control is turned off on this computer; the desktop stays unavailable");
        platform = platform.with_desktop(Arc::new(opengeni_agent_platform::TurnedOffDesktop::new(
            SCREEN_CONTROL_OFF_REASON,
        )));
    }
    install_shell_tools(config_dir.as_deref(), instance_lock_guard.is_some());
    let update_drain = Arc::new(uploads::update_drain::UpdateDrain::default());
    let (next_platform, browser_sidecars) = attach_browser_controller(
        platform,
        config_dir.as_deref(),
        update_drain.clone(),
        !screen_control_turned_off(),
    );
    platform = next_platform;
    prune_interaction_runtime(instance_lock_guard.is_some(), config_dir.clone());
    if instance_lock_guard.is_some() {
        // Copies of the app that earlier updates left beside it (macOS).
        update::clean_app_update_leftovers_in_background();
    }
    // Clone connection platforms only after browser control is attached. Existing
    // links and links added by the watcher must expose the identical controller.
    // A successor image keeps its predecessor's connection instance, so the
    // op subjects of commands it continues stay valid.
    #[cfg(unix)]
    let inherited_instance = handover::inherited_connection_instance();
    #[cfg(not(unix))]
    let inherited_instance: Option<String> = None;
    let successor = inherited_instance.is_some();
    let connection_instance_id =
        inherited_instance.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let links = supervisor_links(&connections, &platform, &connection_instance_id);
    let (updates_tx, updates_rx) = tokio::sync::watch::channel(links.clone());
    // A desktop app whose person turned the Chrome extension off gets no bridge
    // from this agent at all, not only no Native Messaging registration.
    let browser_bridge = if hosted_by_desktop_app()
        && !hosted_browser_extension_value(
            std::env::var_os(DESKTOP_BROWSER_EXTENSION_ENV).as_deref(),
        ) {
        None
    } else {
        start_browser_bridge(config_dir.as_deref(), update_drain.clone()).await
    };
    if let (Some(sidecars), Some(bridge)) = (&browser_sidecars, &browser_bridge) {
        sidecars.observe_attached_inventory(bridge.inventory());
    }

    // The engine's disk spool and the binary's remembered digest live under
    // the config dir.
    let mut supervisor =
        Supervisor::in_config_dir(&links, env!("CARGO_PKG_VERSION"), config_dir.as_deref());
    note_machine_restart(&supervisor, config_dir.as_deref(), successor);
    supervisor = supervisor.with_update_drain(update_drain);
    if screen_control_turned_off() {
        supervisor = supervisor.with_screen_control_turned_off();
    }
    #[cfg(unix)]
    {
        let inherited = handover::take_inherited();
        if let Some(dir) = &config_dir {
            handover::remove_stray_frames(&dir.join("spool"), inherited.as_ref());
            supervisor = supervisor.with_update_handover(
                dir.join(handover::MANIFEST_FILE),
                connection_instance_id.clone(),
            );
        }
        if let Some(inherited) = inherited {
            supervisor.restore_lost_markers(inherited.lost_markers);
            supervisor.restore_reply_leases(inherited.reply_leases);
            supervisor.adopt_handed_over(&platform, inherited.ops);
        }
    }
    if let Some(bridge) = &browser_bridge {
        supervisor = supervisor.with_browser_bridge(bridge.inventory());
    }
    let shutdown = supervisor.shutdown_handle();
    let shutdown_status = shutdown.clone();

    // `opengeni-agent restart` (run by install.sh after it replaced the binary)
    // asks a hand-started agent to replace its process image with the
    // installed binary, as a verified self-update does. A desktop app restarts
    // its own helper, so its agent does not offer this.
    // Its lock file says so instead, so `restart` and `uninstall` leave it to
    // the app, which would start it again.
    #[cfg(unix)]
    if let Some(lock) = instance_lock_guard.as_mut() {
        if hosted_by_desktop_app() {
            lock.record_app_host();
        } else if spawn_restart_handler(shutdown.clone()) {
            lock.advertise_restart();
        }
    }

    // Wire SIGINT/SIGTERM to a clean shutdown so the lease flips offline
    // immediately (§23.0) rather than waiting on heartbeat dead-detect.
    spawn_signal_handler(shutdown);

    // Enrollment commands intentionally do not contend on the process-wide run
    // lock. Reconcile their independent credential files live so adding/removing
    // a workspace never requires restarting this agent or interrupts other links.
    let watcher_platform = platform.clone();
    let watcher_connection_instance_id = connection_instance_id.clone();
    let watcher = tokio::spawn(async move {
        let mut current = connections;
        loop {
            tokio::select! {
                () = updates_tx.closed() => return,
                () = tokio::time::sleep(CONNECTION_RELOAD_INTERVAL) => {}
            }
            match config::load_connections() {
                Ok(next) if next != current => {
                    let next_links =
                        supervisor_links(&next, &watcher_platform, &watcher_connection_instance_id);
                    if updates_tx.send(next_links).is_err() {
                        return;
                    }
                    info!(count = next.len(), "reconciled local Opengeni connections");
                    current = next;
                }
                Ok(_) => {}
                Err(error) => {
                    error!(%error, "could not reload Opengeni connections; keeping active links");
                }
            }
        }
    });

    info!("agent online — press Ctrl-C to stop (the machine goes offline cleanly)");
    let renewal = tokio::spawn(credential_renewal::run());
    let supervisor_result = supervisor.run_with_updates(updates_rx).await;
    renewal.abort();
    watcher.abort();
    if let Some(bridge) = browser_bridge {
        if let Err(error) = bridge.shutdown().await {
            warn!(%error, "attached browser bridge did not shut down cleanly");
        }
    }
    if let Some(sidecars) = browser_sidecars {
        sidecars.shutdown().await;
    }
    supervisor_result.map_err(to_boxed)?;
    // A restart asked for by hand that a stop has not overtaken is final here.
    if shutdown_status.seal_update() {
        // The running path has already been atomically replaced and health-gated.
        // Release the single-process lock before replacing/spawning the successor.
        drop(instance_lock_guard);
        #[cfg(unix)]
        let handover = supervisor.take_pending_handover();
        #[cfg(not(unix))]
        let handover = None::<()>;
        restart_after_verified_update(&handover)?;
    }
    info!("agent stopped");
    Ok(())
}

/// Per-operation OOM cgroup isolation (issue #345), established BEFORE any
/// agent-infra child (e.g. Xvfb) is spawned: systemd places the service process
/// in the generated unit's `supervisor` subgroup, startup verifies that
/// topology, so children spawned afterward inherit the supervisor leaf and only
/// host execs land in their own per-op memory leaves. `None` (a logged,
/// graceful no-op) when that compatible delegated cgroup-v2 topology is
/// unavailable — the agent then serves exactly as before, with no per-op
/// isolation — unless an explicit local resource policy demands enforcement.
fn operation_cgroups(
    handed_over: &[std::path::PathBuf],
) -> Result<Option<Arc<opengeni_agent_platform::OpCgroups>>, anyhow_lite::BoxError> {
    let config = opengeni_agent_platform::OpCgroupConfig::from_env().map_err(to_boxed)?;
    let cgroups = opengeni_agent_platform::establish_oom_isolation(config, handed_over);
    if config.has_limits()
        && cgroups
            .as_ref()
            .is_none_or(|cgroups| !cgroups.supports_policy(config))
    {
        return Err(to_boxed(std::io::Error::other(
            "explicit local operation resource policy requires the corresponding delegated Linux cgroup-v2 controllers; refusing to run it unenforced",
        )));
    }
    Ok(cgroups)
}

/// Puts this release's ripgrep and jq at the end of every command's `PATH`.
/// A failure only costs the fallback tools, so it never stops the agent. The
/// agent holding the instance lock (`prune`) then removes generations no
/// agent has used for a while, off the startup path, and every agent renews
/// its own generation's in-use marker while it runs.
fn install_shell_tools(config_dir: Option<&Path>, prune: bool) {
    match shell_tools::install(config_dir) {
        Ok(Some(directory)) => info!(directory = %directory.display(), "shell tools ready"),
        Ok(None) => return,
        Err(error) => {
            warn!(%error, "shell tools unavailable; commands use the machine's own");
            return;
        }
    }
    std::thread::spawn(|| loop {
        std::thread::sleep(shell_tools::IN_USE_RENEWAL_INTERVAL);
        shell_tools::mark_current_generation_in_use();
    });
    if prune {
        std::thread::spawn(|| {
            let removed = shell_tools::prune_stale_generations();
            if removed > 0 {
                info!(removed, "removed earlier shell tools generations");
            }
        });
    }
}

/// Removes the interaction runtime generations earlier releases left behind,
/// off the startup path. Only the agent holding the instance lock may (`prune`),
/// so no other agent is using them. Both `run` and `run --compute` call this:
/// a sandbox agent updates itself too, and each release otherwise leaves its
/// helpers (some 200 MB) on the sandbox's disk for as long as it lives.
fn prune_interaction_runtime(
    prune: bool,
    config_dir: Option<std::path::PathBuf>,
) -> Option<std::thread::JoinHandle<usize>> {
    let directory = config_dir.filter(|_| prune)?;
    Some(std::thread::spawn(move || {
        let removed = embedded_runtime::prune_stale_generations(&directory);
        if removed > 0 {
            info!(removed, "removed earlier interaction runtime generations");
        }
        removed
    }))
}

/// `run --compute`: the agent in an Opengeni compute sandbox, started by the
/// sandbox's guest init (`compute/docs/agent-link.md`, section 2). It serves
/// one link, dialed through the sandbox's host with no credential, and keeps
/// the relay credential the host sends in memory. It reports what it has in
/// use as the guest's activity file, reconnects at once on `SIGUSR1` (sent
/// when its host has lost its connections), and never enrolls, renews or
/// installs a service: Opengeni compute owns the sandbox's enrollment. It
/// does update itself, as a connected machine does: a sandbox keeps its disk
/// for as long as it lives, so the agent its image carried would otherwise
/// run for good. The verified release replaces the binary on that disk and
/// this process execs it, handing its commands over, so the guest init that
/// supervises it sees the same process carry on.
async fn run_compute(args: &RunArgs, link_file: &Path) -> anyhow_lite::Result {
    // Capture before any update replaces the running executable inode.
    update::installed_executable().map_err(string_err)?;
    let link_config = compute::ComputeConfig::load(link_file).map_err(to_boxed)?;
    std::fs::create_dir_all(&link_config.workspace_root).map_err(to_boxed)?;
    std::env::set_current_dir(&link_config.workspace_root).map_err(to_boxed)?;

    // One agent serves a sandbox: a second would be a duplicate responder for
    // the same subjects (see `run`).
    let instance_lock_guard = match instance_lock::acquire() {
        Ok(lock) => Some(lock),
        Err(instance_lock::LockError::Contended { holder_pid }) => {
            let pid = holder_pid.map_or_else(|| "unknown".to_owned(), |p| p.to_string());
            return Err(string_err(format!(
                "another opengeni-agent (pid {pid}) already serves this sandbox"
            )));
        }
        Err(error) => {
            warn!(%error, "could not acquire the single-instance lock; continuing without it");
            None
        }
    };

    // Leaves of commands handed over by the previous image stay in place.
    #[cfg(unix)]
    let handed_over_cgroups = handover::inherited_cgroup_dirs();
    #[cfg(not(unix))]
    let handed_over_cgroups: Vec<std::path::PathBuf> = Vec::new();
    let op_cgroups = operation_cgroups(&handed_over_cgroups)?;
    let _virtual_desktop = maybe_spawn_virtual_desktop(args);
    // The link file names the root explicitly, `/` included: no fallback to
    // the home directory as for a working directory a user started in.
    let mut platform = NativePlatform::with_root(&link_config.workspace_root);
    if let Some(cgroups) = op_cgroups {
        platform = platform.with_oom_isolation(cgroups);
    }
    let config_dir = config::config_dir().ok();
    install_shell_tools(config_dir.as_deref(), instance_lock_guard.is_some());
    let update_drain = Arc::new(uploads::update_drain::UpdateDrain::default());
    let (platform, browser_sidecars) =
        attach_browser_controller(platform, config_dir.as_deref(), update_drain.clone(), true);
    prune_interaction_runtime(instance_lock_guard.is_some(), config_dir.clone());

    let credentials = link_config.credentials();
    let relay = RelayCredential::pending();
    let hub = RelayHub::new(RelayHubConfig {
        workspace_id: credentials.workspace_id.clone(),
        agent_id: credentials.agent_id.clone(),
        credential: relay.clone(),
        allow_screen_control: credentials.consented_screen_control,
    });
    let streams = hub.activity().clone();
    let link_platform = Arc::new(platform.with_stream_registry(Arc::new(hub)));
    // A successor image keeps its predecessor's connection instance: the host
    // takes the same session up again, and the op subjects of the commands it
    // continues stay valid.
    #[cfg(unix)]
    let inherited_instance = handover::inherited_connection_instance();
    #[cfg(not(unix))]
    let inherited_instance: Option<String> = None;
    let successor = inherited_instance.is_some();
    let connection_instance_id =
        inherited_instance.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let link = SupervisorLink::new(
        link_config.connection_id(),
        link_platform.clone(),
        credentials,
    )
    .with_connection_instance_id(connection_instance_id.clone())
    .with_compute(supervisor::ComputeLink { relay });
    let links = vec![link];
    let (_keep_links, updates_rx) = tokio::sync::watch::channel(links.clone());

    let mut supervisor =
        Supervisor::in_config_dir(&links, env!("CARGO_PKG_VERSION"), config_dir.as_deref());
    note_machine_restart(&supervisor, config_dir.as_deref(), successor);
    supervisor = supervisor.with_update_drain(update_drain);
    #[cfg(unix)]
    {
        supervisor = carry_on_handed_over(
            supervisor,
            config_dir.as_deref(),
            &link_platform,
            connection_instance_id,
        );
    }
    let shutdown_status = supervisor.shutdown_handle();
    spawn_signal_handler(shutdown_status.clone());
    spawn_reconnect_handler(supervisor.reconnect_handle());

    let reporters = ComputeReporters::spawn(&supervisor, &link_config, streams);

    info!(
        workspace_root = %link_config.workspace_root.display(),
        "agent online in a compute sandbox"
    );
    let supervisor_result = supervisor.run_with_updates(updates_rx).await;
    reporters.stop().await;
    if let Some(sidecars) = browser_sidecars {
        sidecars.shutdown().await;
    }
    supervisor_result.map_err(to_boxed)?;
    if shutdown_status.is_update() {
        // The binary on the sandbox's disk has already been atomically
        // replaced and health-gated: exec it in this same process.
        exec_verified_successor(&supervisor, instance_lock_guard)?;
    }
    info!("agent stopped");
    Ok(())
}

/// What a compute sandbox's agent tells its guest through files: what keeps
/// the sandbox awake, and the commands it runs, which the host reads as the
/// sandbox pauses and which never keep it awake.
struct ComputeReporters {
    activity: tokio::task::JoinHandle<()>,
    running: Option<tokio::task::JoinHandle<()>>,
}

impl ComputeReporters {
    fn spawn<P: Platform + 'static>(
        supervisor: &Supervisor<P>,
        link_config: &compute::ComputeConfig,
        streams: opengeni_agent_stream::activity::StreamActivity,
    ) -> Self {
        let silence = link_config.stream_silence;
        let work = supervisor.work_in_progress(silence);
        let activity = tokio::spawn(compute::report_activity(
            compute::ActivityFile::new(&link_config.activity_dir, std::process::id()),
            move || work() + streams.moving(silence),
        ));
        let running = link_config.running_dir.as_deref().map(|dir| {
            tokio::spawn(compute::report_activity(
                compute::ActivityFile::new(dir, std::process::id()),
                supervisor.running_commands(),
            ))
        });
        Self { activity, running }
    }

    /// Stops both. Each file goes with its reporter; wait for them so the
    /// guest stops counting this process before it exits.
    async fn stop(self) {
        for reporter in std::iter::once(self.activity).chain(self.running) {
            reporter.abort();
            let _ = reporter.await;
        }
    }
}

/// Releases the single-process lock, then starts the verified successor with
/// whatever this image hands over. The guest init signals this process with
/// `SIGUSR1` whenever the host loses its connections, and an exec resets a
/// handled signal to its default, which ends the process: so the successor
/// starts with it blocked, and catches it from the start of its `main` until
/// it handles it (see [`reconnect_signal::catch_until_handled`]).
fn exec_verified_successor<P: Platform + 'static>(
    supervisor: &Supervisor<P>,
    instance_lock: Option<instance_lock::InstanceLock>,
) -> anyhow_lite::Result {
    drop(instance_lock);
    #[cfg(unix)]
    let handover = supervisor.take_pending_handover();
    #[cfg(not(unix))]
    let handover = {
        let _ = supervisor;
        None::<()>
    };
    exec_successor_holding_reconnect(&handover)
}

/// [`restart_after_verified_update`] with `SIGUSR1` blocked across the exec
/// (see [`exec_verified_successor`]). Returns only if the exec failed, and
/// this image handles the signal again then.
fn exec_successor_holding_reconnect(handover: &CarriedHandover) -> anyhow_lite::Result {
    #[cfg(unix)]
    let _held = reconnect_signal::Held::new().map_err(to_boxed)?;
    restart_after_verified_update(handover)
}

/// The signal the guest init sends to have the agent reconnect at once.
#[cfg(unix)]
mod reconnect_signal {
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
    /// [`crate::spawn_reconnect_handler`] handles it, and unblocks it. Called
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

/// Tells the supervisor, before it serves anything, whether this start
/// followed a restart of the machine (see [`boot`]); `successor` when this
/// image continues its predecessor's commands after an in-place update.
fn note_machine_restart<P: Platform + 'static>(
    supervisor: &Supervisor<P>,
    config_dir: Option<&Path>,
    successor: bool,
) {
    if let Some(dir) = config_dir {
        let restarted = boot::machine_restarted(dir, boot::current_boot_id().as_deref(), successor);
        if restarted {
            info!("the machine restarted since the agent before this one ran; commands this agent does not know of ended with it");
        }
        supervisor.set_machine_restarted(restarted);
    }
}

/// Continues the commands a previous agent image handed over, and readies
/// this one to hand its own over when a verified update replaces it. The
/// handover manifest lives in the config dir, so without one this image can
/// still continue what it was given but hands nothing over itself.
#[cfg(unix)]
fn carry_on_handed_over<P: Platform + 'static>(
    mut supervisor: Supervisor<P>,
    config_dir: Option<&Path>,
    platform: &P,
    connection_instance_id: String,
) -> Supervisor<P> {
    let inherited = handover::take_inherited();
    if let Some(dir) = config_dir {
        handover::remove_stray_frames(&dir.join("spool"), inherited.as_ref());
        supervisor = supervisor
            .with_update_handover(dir.join(handover::MANIFEST_FILE), connection_instance_id);
    }
    if let Some(inherited) = inherited {
        supervisor.restore_lost_markers(inherited.lost_markers);
        supervisor.restore_reply_leases(inherited.reply_leases);
        supervisor.adopt_handed_over(platform, inherited.ops);
    }
    supervisor
}

/// Wires `SIGUSR1` to an immediate reconnect: the guest init sends it when
/// the sandbox's host has no stream for the agent's connections (after a
/// move, a recovery on another host or a restart of the host agent).
///
/// An image this one replaced blocked it across the exec (see
/// [`exec_verified_successor`]), and `main` caught it from its start
/// ([`reconnect_signal::catch_until_handled`]); one that came meanwhile
/// reconnects this image at once.
fn spawn_reconnect_handler(reconnect: supervisor::ReconnectSignal) {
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

#[cfg(unix)]
type CarriedHandover = Option<supervisor::PendingHandover>;
#[cfg(not(unix))]
type CarriedHandover = Option<()>;

fn restart_after_verified_update(handover: &CarriedHandover) -> anyhow_lite::Result {
    let executable = update::installed_executable().map_err(string_err)?;
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    info!(path = %executable.display(), "starting the installed binary in this process");
    #[cfg(unix)]
    {
        use std::ffi::{CString, OsStr, OsString};
        use std::os::unix::ffi::{OsStrExt as _, OsStringExt as _};
        let c_string = |bytes: Vec<u8>| CString::new(bytes).map_err(to_boxed);
        let program = c_string(executable.as_os_str().as_bytes().to_vec())?;
        let mut command_line = vec![program.clone()];
        for arg in args {
            command_line.push(c_string(arg.into_vec())?);
        }
        let carried = handover
            .as_ref()
            .map(|handover| (OsStr::new(handover::HANDOVER_ENV), &handover.env_value));
        let mut envp = Vec::new();
        for (key, value) in std::env::vars_os() {
            if carried.is_some_and(|(name, _)| key.as_os_str() == name) {
                continue;
            }
            let mut entry = key.into_vec();
            entry.push(b'=');
            entry.extend(value.into_vec());
            envp.push(c_string(entry)?);
        }
        if let Some((name, value)) = carried {
            let mut entry = OsString::from(name).into_vec();
            entry.push(b'=');
            entry.extend(value.as_bytes());
            envp.push(c_string(entry)?);
        }
        // The successor replaces this process, so it is still the child of
        // this agent's keeper, which `main` removed from the environment.
        #[cfg(target_os = "linux")]
        if let Some((name, value)) = keeper::successor_env() {
            envp.push(c_string(format!("{name}={value}").into_bytes())?);
        }
        if let Some(handover) = handover {
            // Last step before exec: nothing else spawns from here, so only
            // the successor image inherits the carried descriptors.
            for exec in &handover.execs {
                exec.prepare_exec().map_err(to_boxed)?;
            }
        }
        // Not `std::process::Command::exec`, which clears the signal mask:
        // the successor keeps this thread's (see `exec_verified_successor`).
        let error = match nix::unistd::execve(&program, &command_line, &envp) {
            Ok(never) => match never {},
            Err(error) => error,
        };
        return Err(to_boxed(std::io::Error::from(error)));
    }
    #[cfg(windows)]
    {
        let _ = handover;
        // The desktop app supervises this process and starts the replaced file
        // itself. A detached successor would hold the instance lock outside it.
        if hosted_by_desktop_app() {
            info!("verified self-update installed; asking the desktop app to restart the agent");
            std::process::exit(HOSTED_RESTART_EXIT_CODE);
        }
        std::process::Command::new(executable)
            .args(&args)
            .spawn()
            .map_err(to_boxed)?;
        return Ok(());
    }
    #[allow(unreachable_code)]
    Err(string_err(
        "self-update restart is unsupported on this platform".to_string(),
    ))
}

/// Set by a desktop app that runs this agent as its own helper process. The app
/// owns the operating-system permission prompts and restarts the agent itself.
const DESKTOP_HOST_ENV: &str = "OPENGENI_AGENT_HOST";

/// Set to `off` by a desktop app whose people don't use the attached-browser
/// Chrome extension.
const DESKTOP_BROWSER_EXTENSION_ENV: &str = "OPENGENI_AGENT_BROWSER_EXTENSION";

/// Set to `off` by a desktop app whose person turned screen control off there.
/// The agent then never sees or controls the screen, whatever the connection's
/// consent says, until the app starts it without the setting.
const DESKTOP_SCREEN_CONTROL_ENV: &str = "OPENGENI_AGENT_SCREEN_CONTROL";

/// What agents and the person see instead of this computer's screen.
const SCREEN_CONTROL_OFF_REASON: &str =
    "Screen control is turned off on this computer. Its owner can turn it on in the Opengeni app's settings, under Computer use.";

/// The screen-control permissions as JSON. A fresh process reads macOS's current
/// answer; a long-running one can keep seeing a Screen Recording denial that the
/// person has since changed, until it restarts.
#[cfg(all(target_os = "macos", feature = "macos-desktop"))]
fn permissions_json() -> String {
    let grants = opengeni_agent_platform::desktop_grants();
    serde_json::json!({
        "required": true,
        "screenControlSwitch": true,
        "screenRecording": grants.screen_recording,
        "accessibility": grants.accessibility,
        "inputMonitoring": grants.input_monitoring,
    })
    .to_string()
}

#[cfg(all(target_os = "macos", feature = "macos-desktop"))]
fn request_permission(permission: cli::PermissionRequest) {
    use opengeni_agent_platform::DesktopPermission;
    opengeni_agent_platform::request_desktop_permission(match permission {
        cli::PermissionRequest::ScreenRecording => DesktopPermission::ScreenRecording,
        cli::PermissionRequest::Accessibility => DesktopPermission::Accessibility,
        cli::PermissionRequest::InputMonitoring => DesktopPermission::InputMonitoring,
    });
}

#[cfg(not(all(target_os = "macos", feature = "macos-desktop")))]
fn request_permission(_permission: cli::PermissionRequest) {}

/// Other platforms ask for no screen-control permission.
#[cfg(not(all(target_os = "macos", feature = "macos-desktop")))]
fn permissions_json() -> String {
    // `screenControlSwitch` tells a desktop host this agent honours
    // `OPENGENI_AGENT_SCREEN_CONTROL=off`; older agents leave it out.
    serde_json::json!({ "required": false, "screenControlSwitch": true }).to_string()
}

/// The exit status that asks a desktop host to start the (updated) agent again.
#[cfg(windows)]
const HOSTED_RESTART_EXIT_CODE: i32 = 75;

fn hosted_by_desktop_app() -> bool {
    hosted_by_desktop_app_value(std::env::var_os(DESKTOP_HOST_ENV).as_deref())
}

fn hosted_by_desktop_app_value(value: Option<&std::ffi::OsStr>) -> bool {
    value.is_some_and(|value| value == "desktop-app")
}

fn hosted_browser_extension_value(value: Option<&std::ffi::OsStr>) -> bool {
    value.is_none_or(|value| value != "off")
}

fn screen_control_turned_off() -> bool {
    screen_control_turned_off_value(std::env::var_os(DESKTOP_SCREEN_CONTROL_ENV).as_deref())
}

fn screen_control_turned_off_value(value: Option<&std::ffi::OsStr>) -> bool {
    value.is_some_and(|value| value == "off")
}

/// Removes a bridge registration an earlier run of this agent wrote, so the
/// extension reaches the computer's other agent again.
fn release_hosted_native_host() {
    let (Ok(binary), Some(home)) = (
        update::installed_executable(),
        browser_bridge::native_host_home(),
    ) else {
        return;
    };
    match browser_bridge::remove_native_host_manifests_for(binary, &home) {
        Ok(removed) => {
            for manifest in removed {
                info!(path = %manifest.display(), "removed this agent's Chrome Native Messaging host");
            }
        }
        Err(error) => warn!(%error, "could not remove this agent's attached-browser bridge"),
    }
}

fn register_hosted_native_host(config_dir: &Path) {
    let binary = match update::installed_executable() {
        Ok(binary) => binary,
        Err(error) => {
            warn!(%error, "could not resolve this agent's path for the attached-browser bridge");
            return;
        }
    };
    let Some(home) = browser_bridge::native_host_home() else {
        warn!("no home directory; the attached-browser bridge is not registered");
        return;
    };
    match browser_bridge::install_native_host_manifests(
        binary,
        &home,
        &browser_bridge::extension_ids_from_env(),
        Some(config_dir),
    ) {
        Ok(manifests) => {
            for manifest in manifests {
                info!(path = %manifest.display(), "registered Chrome Native Messaging host");
            }
        }
        Err(error) => warn!(%error, "could not register the attached-browser bridge"),
    }
}

fn attach_browser_controller(
    platform: NativePlatform,
    config_dir: Option<&Path>,
    update_drain: Arc<uploads::update_drain::UpdateDrain>,
    computer_control: bool,
) -> (NativePlatform, Option<Arc<BrowserSidecarManager>>) {
    let Some(directory) = config_dir else {
        return (platform, None);
    };
    match BrowserSidecarManager::discover(directory) {
        Ok(manager) => {
            // Screen control turned off: browser sessions still work, but the
            // controllers start without a computer backend, so no native
            // computer session can reach the screen around the turned-off desktop.
            let manager = if computer_control {
                manager
            } else {
                manager.without_computer_control()
            };
            let manager = Arc::new(manager.with_update_drain(update_drain));
            manager.spawn_empty_controller_reaper();
            manager.spawn_detached_browser_sweep();
            (
                platform.with_browser_control(manager.clone()),
                Some(manager),
            )
        }
        Err(error) => {
            warn!(%error, "browser controller sidecar unavailable; browser-native control is disabled");
            match error {
                // A system the controller cannot run on (for example a Linux
                // without its loader) is what a browser request reports instead
                // of a generic failure.
                PlatformError::UnsupportedPlatform(reason) => {
                    (platform.with_browser_control_unavailable(reason), None)
                }
                _ => (platform, None),
            }
        }
    }
}

async fn start_browser_bridge(
    config_dir: Option<&Path>,
    update_drain: Arc<uploads::update_drain::UpdateDrain>,
) -> Option<BrowserBridgeServer> {
    let directory = config_dir?;
    match BrowserBridgeServer::start_with_update_drain(directory, update_drain).await {
        Ok(bridge) => Some(bridge),
        Err(error) => {
            warn!(%error, "attached browser bridge unavailable; continuing without it");
            None
        }
    }
}

fn supervisor_links(
    connections: &[StoredConnection],
    platform: &NativePlatform,
    connection_instance_id: &str,
) -> Vec<SupervisorLink<NativePlatform>> {
    connections
        .iter()
        .map(|connection| {
            let credentials = connection.credentials.clone();
            let relay_credential = RelayCredential::fixed(
                credentials.relay_url.clone(),
                credentials.relay_token.clone(),
            );
            let hub = RelayHub::new(RelayHubConfig {
                workspace_id: credentials.workspace_id.clone(),
                agent_id: credentials.agent_id.clone(),
                credential: relay_credential.clone(),
                allow_screen_control: credentials.consented_screen_control
                    && !screen_control_turned_off(),
            });
            let link_platform = Arc::new(platform.clone().with_stream_registry(Arc::new(hub)));
            let mut link =
                SupervisorLink::new(connection.connection_id.clone(), link_platform, credentials)
                    .with_authentication_state(connection.authentication_state)
                    .with_connection_instance_id(connection_instance_id);
            link.relay_credential = Some(relay_credential);
            link.with_api_url(connection.api_url.clone())
        })
        .collect()
}

/// Spawns an Xvfb virtual framebuffer when `--virtual-desktop` is set on Linux,
/// returning the handle (held for the run lifetime). A spawn failure is logged but
/// non-fatal — the agent still runs, just headless (`display_unavailable`). On
/// non-Linux the flag is ignored.
#[cfg(target_os = "linux")]
fn maybe_spawn_virtual_desktop(
    args: &RunArgs,
) -> Option<opengeni_agent_platform::virtual_desktop::VirtualXvfb> {
    if !args.virtual_desktop {
        return None;
    }
    let (w, h) = parse_geometry(&args.virtual_geometry);
    match opengeni_agent_platform::virtual_desktop::VirtualXvfb::spawn(&args.virtual_display, w, h)
    {
        Ok(xvfb) => {
            info!(display = xvfb.display(), "spawned Xvfb virtual desktop");
            Some(xvfb)
        }
        Err(e) => {
            warn!(error = %e, "failed to spawn Xvfb; running headless (desktop unavailable)");
            None
        }
    }
}

/// Non-Linux stub: a virtual framebuffer is not the macOS/Windows model (the user's
/// real GUI session is the desktop), so the flag is a no-op.
#[cfg(not(target_os = "linux"))]
fn maybe_spawn_virtual_desktop(_args: &RunArgs) -> Option<()> {
    None
}

/// Parses a `WIDTHxHEIGHT` geometry string, defaulting to 1280x800 on a malformed
/// value.
#[cfg(target_os = "linux")]
fn parse_geometry(geometry: &str) -> (u32, u32) {
    let mut parts = geometry.split(['x', 'X']);
    let w = parts.next().and_then(|s| s.parse().ok()).unwrap_or(1280);
    let h = parts.next().and_then(|s| s.parse().ok()).unwrap_or(800);
    (w, h)
}

/// Probe the display offer independently of capture permission. A Mac awaiting
/// Screen Recording must still offer the user explicit screen-control consent.
async fn probe_offers_display() -> bool {
    // Turned off in the desktop app: nothing to offer, and no grant request.
    if screen_control_turned_off() {
        return false;
    }
    ensure_macos_desktop_grants();
    probe_offers_display_with_backend(opengeni_agent_platform::resolve_desktop()).await
}

async fn probe_offers_display_with_backend(
    desktop: Box<dyn opengeni_agent_platform::DesktopBackend>,
) -> bool {
    // X11 discovery can block; keep all platform probes off the async loop.
    tokio::task::spawn_blocking(move || desktop.can_offer_display())
        .await
        .unwrap_or(false)
}

/// macOS consent flow (feature `macos-desktop`): ensure the OS TCC grants the
/// desktop backend needs — Screen Recording (probe + capture) and Accessibility
/// (CGEvent input) — have been requested, so a display-capable Mac can actually
/// probe and advertise its display.
///
/// If either grant is missing it logs a clear human message and fires the OS
/// prompts ONCE per process (a [`std::sync::Once`] guard), then re-reads the state
/// for an informative log. A still-denied grant degrades cleanly: `probe()` keeps
/// returning `None`, so the capability stays `display_unavailable` — this NEVER
/// blocks enroll or the serve loop, and exec/fs/git remain fully available.
///
/// The grant reads + request are non-blocking, non-prompting-preflight + a single
/// prompt fire (the OS shows the dialog / the user toggles System Settings).
#[cfg(all(target_os = "macos", feature = "macos-desktop"))]
fn ensure_macos_desktop_grants() {
    use std::sync::Once;
    static REQUESTED: Once = Once::new();

    let grants = opengeni_agent_platform::desktop_grants();
    if grants.all_granted() {
        return;
    }
    // A desktop host asks for these itself, one at a time with an explanation,
    // under its own name. Prompts from its helper would arrive unexplained.
    if hosted_by_desktop_app() {
        return;
    }
    REQUESTED.call_once(|| {
        warn!(
            screen_recording = grants.screen_recording,
            accessibility = grants.accessibility,
            input_monitoring = grants.input_monitoring,
            "this Mac needs OS permission to expose its display to Opengeni — requesting \
             Screen Recording + Accessibility + Input Monitoring. Approve the system prompt(s), \
             or open System Settings > Privacy & Security and enable all three for \
             opengeni-agent, then let it reconnect. Capture and input capabilities appear as \
             their grants become available; exec/fs/git remain available."
        );
        opengeni_agent_platform::request_desktop_grants();
    });
    let after = opengeni_agent_platform::desktop_grants();
    if !after.all_granted() {
        info!(
            screen_recording = after.screen_recording,
            accessibility = after.accessibility,
            input_monitoring = after.input_monitoring,
            "macOS desktop grants still pending; capture/input stay capability-gated until \
             enabled in System Settings (does not block exec/fs/git or enroll)"
        );
    }
}

/// No-op on every build except macOS-with-`macos-desktop`, keeping the default and
/// non-macOS binaries byte-identical (mirrors the [`maybe_spawn_virtual_desktop`]
/// cfg-stub pattern).
#[cfg(not(all(target_os = "macos", feature = "macos-desktop")))]
fn ensure_macos_desktop_grants() {}

/// The `connect` command: drive the device flow, persist the credentials, and
/// return them (so `run` can chain straight into serving).
async fn enroll_command(
    args: EnrollArgs,
    api_url: &str,
) -> anyhow_lite::ResultOf<StoredConnection> {
    // A device-flow request names its workspace up front, so reuse only the exact
    // deployment/workspace connection. A token's workspace is encoded and unknown
    // until exchange, so that path always consumes the explicit one-time token.
    if !args.force && args.token.is_none() {
        if let Some(workspace_id) = args.workspace_id.as_deref() {
            if let Some(existing) =
                config::find_connection(api_url, workspace_id).map_err(to_boxed)?
            {
                info!(
                    connection_id = %existing.connection_id,
                    agent_id = %existing.credentials.agent_id,
                    "already connected; reusing this deployment/workspace connection"
                );
                println!(
                    "Already connected to {} (connection {}).",
                    existing.api_url, existing.connection_id
                );
                return Ok(existing);
            }
        }
    }

    // Non-interactive (CI/automation) enroll: a workspace-scoped token short-circuits
    // the device flow. The token→credentials exchange is the M5
    // enrollment endpoint; until that endpoint accepts a token here we refuse loudly
    // rather than fall back to a device flow that would hang an unattended install.
    if args.non_interactive || args.token.is_some() {
        let token = args.token.clone().ok_or_else(|| {
            string_err("--non-interactive requires --token (or $OPENGENI_ENROLL_TOKEN)".to_string())
        })?;
        return enroll_with_token(&args, api_url, &token).await;
    }

    // The device flow binds to a workspace the API requires at start. The user
    // supplies it via --workspace-id / $OPENGENI_WORKSPACE_ID; without it we cannot
    // enroll, so fail loudly rather than POST an invalid (workspace-less) start.
    let workspace_id = args.workspace_id.clone().ok_or_else(|| {
        string_err(
            "enrollment requires a workspace id: pass --workspace-id <UUID> (or set \
             $OPENGENI_WORKSPACE_ID). The user who approves this machine must hold a \
             grant in that workspace."
                .to_string(),
        )
    })?;

    let platform = NativePlatform::new();
    let identity = platform.host_identity();
    let machine_name = args
        .machine_name
        .clone()
        .unwrap_or_else(supervisor::hostname_or_default);

    // Offer consent based on display presence, including Macs awaiting OS grants.
    let offers_display = probe_offers_display().await;

    let request = EnrollmentRequest {
        api_base_url: api_url.to_string(),
        workspace_id,
        machine_name,
        offer: EnrollmentOffer {
            os: identity.os,
            arch: identity.arch,
            // Display presence allows consent during enrollment; runtime capture
            // and input still require the OS grants and the user's approval.
            offers_display,
            // The agent does not request screen control by default (the user's
            // approve-time allow_screen_control is the authoritative consent anyway).
            requests_screen_control: false,
        },
    };

    let config_dir = config::config_dir().map_err(to_boxed)?;
    let install = InstallIdentity::load_or_generate(&config_dir).map_err(to_boxed)?;
    let creds_proto = enrollment::enroll(&request, &install, |pending| {
        // Print the device-flow prompt exactly once, loudly, for the human.
        println!();
        println!("  To authorize this machine, visit:");
        println!("      {}", pending.verification_uri);
        println!("  and enter the code:");
        println!("      {}", pending.user_code);
        if !pending.verification_uri_complete.is_empty() {
            println!(
                "  (or open directly: {})",
                pending.verification_uri_complete
            );
        }
        println!();
        println!("  Waiting for authorization...");
    })
    .await
    .map_err(to_boxed)?;

    let credentials = StoredCredentials::from_proto(creds_proto, args.channel);
    let stored = StoredConnection::new(api_url, credentials);
    let path = config::save_connection(&stored).map_err(to_boxed)?;
    info!(
        connection_id = %stored.connection_id,
        agent_id = %stored.credentials.agent_id,
        path = %path.display(),
        "connection complete; credentials persisted"
    );
    println!(
        "Connected to {} (connection {}). Existing Opengeni connections were kept.",
        stored.api_url, stored.connection_id
    );
    println!("A running agent notices this connection automatically within a few seconds.");
    Ok(stored)
}

/// Non-interactive token enrollment (the CI/automation / fleet path, design
/// §23.1, spec §A2.4). A workspace-scoped enroll token IS the grant — there is no
/// human approve step — so this exchanges it directly at the control plane's
/// `POST /v1/enrollments/token/exchange` for the SAME credentials the device flow
/// receives, then persists them `0600` exactly like the device path
/// ([`config::save_connection`]). The workspace is encoded in the token, so none
/// is required on the CLI here.
async fn enroll_with_token(
    args: &EnrollArgs,
    api_url: &str,
    token: &str,
) -> anyhow_lite::ResultOf<StoredConnection> {
    let platform = NativePlatform::new();
    let identity = platform.host_identity();
    let machine_name = args
        .machine_name
        .clone()
        .unwrap_or_else(supervisor::hostname_or_default);

    // Offer consent based on display presence, including Macs awaiting OS grants.
    let offers_display = probe_offers_display().await;

    // The exchange carries the same identity fields as the device flow; the
    // workspace_id is unused on this path (it is encoded in the token) but the
    // EnrollmentRequest shape requires it, so pass an empty placeholder.
    let request = EnrollmentRequest {
        api_base_url: api_url.to_string(),
        workspace_id: String::new(),
        machine_name,
        offer: EnrollmentOffer {
            os: identity.os,
            arch: identity.arch,
            // Presence is independent of capture permission; the token remains
            // authoritative for whether the user allowed screen control.
            offers_display,
            // The agent does not request screen control; the token's
            // allow_screen_control (set at mint time) is the authoritative consent.
            requests_screen_control: false,
        },
    };

    info!(channel = %args.channel, "non-interactive token enrollment; exchanging token for credentials");
    let config_dir = config::config_dir().map_err(to_boxed)?;
    let install = InstallIdentity::load_or_generate(&config_dir).map_err(to_boxed)?;
    let creds_proto = enrollment::exchange_token(&request, &install, token)
        .await
        .map_err(to_boxed)?;

    let credentials = StoredCredentials::from_proto(creds_proto, args.channel.clone());
    let stored = StoredConnection::new(api_url, credentials);
    let path = config::save_connection(&stored).map_err(to_boxed)?;
    info!(
        connection_id = %stored.connection_id,
        agent_id = %stored.credentials.agent_id,
        path = %path.display(),
        "connection complete; credentials persisted"
    );
    println!(
        "Connected to {} (connection {}). Existing Opengeni connections were kept.",
        stored.api_url, stored.connection_id
    );
    println!("A running agent notices this connection automatically within a few seconds.");
    Ok(stored)
}

/// Spawns a task that triggers a clean shutdown on SIGINT or (unix) SIGTERM.
fn spawn_signal_handler(shutdown: supervisor::ShutdownSignal) {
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
const RESTART_STOP_GRACE: std::time::Duration = std::time::Duration::from_millis(250);

/// Wires [`instance_lock::RESTART_SIGNAL`] to replacing this process image
/// with the installed binary. Without a handler the signal would end the
/// process, so the lock advertises it only when this returns `true`.
#[cfg(unix)]
fn spawn_restart_handler(shutdown: supervisor::ShutdownSignal) -> bool {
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
async fn wait_for_shutdown_signal() {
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

/// Converts any `std::error::Error` into the boxed error our handlers return.
fn to_boxed<E: std::error::Error + Send + Sync + 'static>(e: E) -> anyhow_lite::BoxError {
    Box::new(e)
}

/// A tiny local error-alias module so the binary needs no `anyhow` dependency:
/// handlers return `Result<(), Box<dyn Error>>`. (We keep our own typed errors at
/// the module boundaries; this is only the top-level glue.)
mod anyhow_lite {
    /// A boxed, thread-safe error.
    pub type BoxError = Box<dyn std::error::Error + Send + Sync + 'static>;
    /// The handler result returning `()`.
    pub type Result = std::result::Result<(), BoxError>;
    /// A handler result returning a value.
    pub type ResultOf<T> = std::result::Result<T, BoxError>;
}

#[cfg(test)]
mod interaction_runtime_prune_tests {
    use super::{embedded_runtime, prune_interaction_runtime};

    fn earlier_generation(root: &std::path::Path) -> std::path::PathBuf {
        let earlier = root
            .join("interaction-runtime")
            .join("0123456789abcdef01234567");
        std::fs::create_dir_all(&earlier).expect("earlier generation");
        earlier
    }

    #[test]
    fn an_agent_without_the_instance_lock_leaves_generations_alone() {
        let root = tempfile::tempdir().expect("config root");
        let earlier = earlier_generation(root.path());
        assert!(prune_interaction_runtime(false, Some(root.path().to_path_buf())).is_none());
        assert!(prune_interaction_runtime(true, None).is_none());
        assert!(earlier.is_dir());
    }

    #[test]
    fn the_lock_holder_removes_earlier_generations() {
        let root = tempfile::tempdir().expect("config root");
        let earlier = earlier_generation(root.path());
        let removed = prune_interaction_runtime(true, Some(root.path().to_path_buf()))
            .expect("pruning started")
            .join()
            .expect("pruning finished");
        // A build without an embedded runtime has no generation of its own
        // to keep, so it removes nothing.
        assert_eq!(removed, usize::from(embedded_runtime::EMBEDDED));
        assert_eq!(earlier.exists(), !embedded_runtime::EMBEDDED);
    }
}

#[cfg(test)]
mod desktop_host_tests {
    use super::{
        hosted_browser_extension_value, hosted_by_desktop_app_value,
        screen_control_turned_off_value,
    };
    use std::ffi::OsStr;

    #[test]
    fn only_the_exact_desktop_app_value_marks_a_hosted_agent() {
        assert!(hosted_by_desktop_app_value(Some(OsStr::new("desktop-app"))));
        assert!(!hosted_by_desktop_app_value(None));
        assert!(!hosted_by_desktop_app_value(Some(OsStr::new(""))));
        assert!(!hosted_by_desktop_app_value(Some(OsStr::new("1"))));
    }

    #[test]
    fn a_desktop_app_turns_the_browser_extension_bridge_off_explicitly() {
        assert!(hosted_browser_extension_value(None));
        assert!(hosted_browser_extension_value(Some(OsStr::new("on"))));
        assert!(!hosted_browser_extension_value(Some(OsStr::new("off"))));
    }

    #[test]
    fn only_an_explicit_off_turns_screen_control_off() {
        assert!(!screen_control_turned_off_value(None));
        assert!(!screen_control_turned_off_value(Some(OsStr::new(""))));
        assert!(!screen_control_turned_off_value(Some(OsStr::new("on"))));
        assert!(screen_control_turned_off_value(Some(OsStr::new("off"))));
    }
}

#[cfg(test)]
mod display_offer_tests {
    use super::probe_offers_display_with_backend;
    use opengeni_agent_platform::{CapturedFrame, DesktopBackend, NoDesktop, PlatformResult};
    use opengeni_agent_proto::v1;

    struct DisplayAwaitingPermission;

    #[async_trait::async_trait]
    impl DesktopBackend for DisplayAwaitingPermission {
        fn probe(&self) -> Option<v1::Display> {
            None
        }

        fn can_offer_display(&self) -> bool {
            true
        }

        async fn capture(&self) -> PlatformResult<CapturedFrame> {
            panic!("enrollment must not capture the screen")
        }

        async fn inject(&self, _: &v1::DesktopInput) -> PlatformResult<()> {
            panic!("enrollment must not inject input")
        }
    }

    #[tokio::test]
    async fn pending_capture_permission_does_not_hide_control_consent() {
        let desktop = Box::new(DisplayAwaitingPermission);
        assert!(desktop.probe().is_none());
        assert!(probe_offers_display_with_backend(desktop).await);
    }

    #[tokio::test]
    async fn headless_enrollment_still_does_not_offer_screen_control() {
        assert!(!probe_offers_display_with_backend(Box::new(NoDesktop)).await);
    }
}

#[cfg(test)]
mod log_persistence_tests {
    const CHILD: &str = "OPENGENI_TEST_LOG_PERSISTENCE_CHILD";

    /// Runs the real tracing setup in a child process (a process can install a
    /// global subscriber and panic hook only once) and checks that its events
    /// and a worker-thread panic land in the bounded log file, not the console.
    #[test]
    fn a_service_agent_keeps_its_log_and_panics_on_disk() {
        if std::env::var_os(CHILD).is_some() {
            super::init_tracing(true);
            tracing::info!("persistent log child started");
            let worker = std::thread::Builder::new()
                .name("controller-worker".to_string())
                .spawn(|| panic!("simulated worker failure"))
                .unwrap();
            assert!(worker.join().is_err());
            return;
        }
        let config = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "log_persistence_tests::a_service_agent_keeps_its_log_and_panics_on_disk",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(CHILD, "1")
            .env("OPENGENI_CONFIG_DIR", config.path())
            .env(
                opengeni_agent_platform::service::AGENT_STDERR_LOG_ENV,
                "off",
            )
            .env("RUST_BACKTRACE", "0")
            .env_remove("RUST_LOG")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(output.status.success(), "child failed: {stdout}");
        let log = std::fs::read_to_string(config.path().join("logs").join("agent.log"))
            .expect("the service agent writes its own log file");
        assert!(log.contains("persistent log child started"), "{log}");
        assert!(log.contains("agent panicked"), "{log}");
        assert!(log.contains("simulated worker failure"), "{log}");
        assert!(log.contains("controller-worker"), "{log}");
        assert!(log.contains("backtrace="), "{log}");
        assert!(
            !log.contains('\u{1b}'),
            "the file must not contain terminal colors"
        );
        assert!(
            !stdout.contains("persistent log child started"),
            "a service that captures stderr itself must not store each line twice"
        );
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
    const CHILD_TEST: &str = "stop_signal_tests::agent_running_one_command";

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
