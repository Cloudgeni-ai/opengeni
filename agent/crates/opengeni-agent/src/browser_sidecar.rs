//! Supervised lifecycle for the loopback browser controller sidecar.
//!
//! One sidecar exists per authority scope (normally workspace + attached Chrome
//! profile) and physical browser connection generation. The control plane never
//! receives its token or loopback URL. Repeated ensures are idempotent; a changed
//! generation or authority replaces the child atomically from the caller's point
//! of view and fences every stale frame/control request.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use async_trait::async_trait;
use opengeni_agent_platform::{
    BrowserControlBackend, BrowserControlEndpoint, PlatformError, PlatformResult, UpdateAdmission,
    UpdateBlocker,
};
use opengeni_agent_proto::v1;
use serde::Deserialize;
use tokio::{
    io::{AsyncBufReadExt as _, AsyncReadExt as _, BufReader},
    process::{Child, ChildStderr, ChildStdin, Command},
    sync::Mutex,
    task::JoinHandle,
    time::Instant,
};

const BROWSERD_BINARY_ENV: &str = "OPENGENI_BROWSERD_BINARY";
const LIGHTPANDA_BINARY_ENV: &str = "OPENGENI_BROWSERD_LIGHTPANDA_BINARY";
const COMPUTER_NATIVE_BINARY_ENV: &str = "OPENGENI_BROWSERD_COMPUTER_NATIVE_BINARY";
/// The pasta browserd runs managed Linux browsers in their own network
/// namespace through (`packages/browserd/src/browser-network-isolation.ts`).
const PASTA_BINARY_ENV: &str = "OPENGENI_BROWSERD_PASTA_BINARY";
const COMPUTER_BACKEND_ENV: &str = "OPENGENI_BROWSERD_COMPUTER_BACKEND";
/// The holder a controller names on the attached-browser bridge
/// (`packages/browserd/src/attached-bridge.ts`).
const BRIDGE_HOLDER_ENV: &str = "OPENGENI_BROWSERD_BRIDGE_HOLDER";
/// Helper file names. People see them as process names (Activity Monitor, Task
/// Manager), so they carry no product name: an app that runs this agent under its
/// own name shows only that name.
pub(crate) const BROWSERD_FILE: &str = "browserd";
pub(crate) const COMPUTER_NATIVE_FILE: &str = "computer-native";
/// passt chooses its mode by its file name, which must contain "pasta".
pub(crate) const PASTA_FILE: &str = "pasta";
/// The names installer layouts and earlier releases put beside the agent.
const LEGACY_BROWSERD_FILE: &str = "opengeni-browserd";
const LEGACY_COMPUTER_NATIVE_FILE: &str = "opengeni-computer-native";
const READY_TIMEOUT: Duration = Duration::from_secs(20);
/// Far above the longest check of a new executable seen (33 seconds).
const FIRST_RUN_TIMEOUT: Duration = Duration::from_secs(3 * 60);
const MAX_READY_LINE_BYTES: usize = 4_096;
const MAX_STARTUP_DIAGNOSTIC_BYTES: usize = 4_096;
const MAX_SCOPES: usize = 1_000;
const MAX_SCOPE_BYTES: usize = 512;
const MAX_GENERATION_BYTES: usize = 512;
const MAX_ORIGINS: usize = 64;
const MAX_ORIGIN_BYTES: usize = 2_048;
const MIN_TOKEN_BYTES: usize = 32;
const MAX_TOKEN_BYTES: usize = 2_048;
const IDLE_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// How often the agent looks for controllers that hold nothing.
const EMPTY_CONTROLLER_CHECK_INTERVAL: Duration = Duration::from_secs(60);
/// A controller that stayed empty, and was not ensured, for this long is
/// stopped. Every scope (workspace, placement kind and placement) has its own
/// controller; without this one per scope ever used stays resident until the
/// agent exits. The next ensure starts a fresh one in about a second.
const EMPTY_CONTROLLER_GRACE: Duration = Duration::from_secs(10 * 60);
/// Beside the admin token: the non-secret part of the scope's last ensure, so
/// the agent can start that controller again on its own (see
/// `resume_scopes_with_detached_browsers`).
const SCOPE_RECORD_FILE: &str = "scope.json";
/// browserd writes this into a session directory for a browser it left
/// running at shutdown, for its successor to stop once idle.
const DETACHED_BROWSER_FILE: &str = "detached-browser.json";
/// browserd opt-in: exit gracefully when the agent's end of stdin closes.
const PARENT_LIFELINE_ENV: &str = "OPENGENI_BROWSERD_PARENT_LIFELINE";
// The controller summarizes at most 32 kinds plus overflow, without IDs.
// Keep a byte bound as well as that cardinality bound.
const MAX_IDLE_RESPONSE_BYTES: usize = 8_192;

#[derive(Debug)]
struct Sidecar {
    child: Child,
    /// The write end of the controller's stdin. Never written; the kernel
    /// closes it however this process ends (crash, SIGKILL, exec), and the
    /// controller then shuts down instead of outliving its agent in its own
    /// process group.
    _lifeline: ChildStdin,
    /// Last ensure or resolve of this scope.
    last_used: Instant,
    /// When the controller was first seen holding nothing, if it still is.
    empty_since: Option<Instant>,
    stderr_task: JoinHandle<()>,
    endpoint: BrowserControlEndpoint,
    scope_generation: String,
    token_digest: blake3::Hash,
    token_file: PathBuf,
    allowed_origins: Vec<String>,
    pending_update: Option<String>,
    exit_reported: bool,
    /// The controller's own process group (it is spawned as its leader).
    process_group: Option<u32>,
    /// Releases what the controller held of attached browsers once it is gone.
    _bridge_holder: BridgeHolder,
}

/// The name a controller holds attached-browser debugger attachments under
/// (see `BrowserBridgeInventory::release_debugger_holder`). Dropped with its
/// controller, however that controller ends, after its process was waited
/// for or abandoned.
#[derive(Debug)]
struct BridgeHolder {
    id: String,
    inventory: Option<crate::browser_bridge::BrowserBridgeInventory>,
}

impl Drop for BridgeHolder {
    fn drop(&mut self) {
        if let Some(inventory) = &self.inventory {
            inventory.release_debugger_holder(&self.id);
        }
    }
}

impl Sidecar {
    /// Polls the controller process, recording an unexpected exit and its
    /// status once. Its stderr is already in the agent log; the status is what
    /// tells a crash (signal) from a clean exit apart afterwards.
    fn try_wait_logged(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        let status = self.child.try_wait()?;
        if let Some(status) = status {
            if !self.exit_reported {
                self.exit_reported = true;
                tracing::warn!(
                    service = "opengeni-browserd",
                    port = self.endpoint.port,
                    %status,
                    "browser controller exited unexpectedly"
                );
            }
        }
        Ok(status)
    }
}

/// Process owner for browserd children installed beside the connected agent.
#[derive(Debug)]
pub struct BrowserSidecarManager {
    config_dir: PathBuf,
    binary: BrowserdBinary,
    /// Whether the embedded controller's first run succeeded, once it was tried.
    first_run: tokio::sync::OnceCell<bool>,
    sidecars: Mutex<HashMap<String, Sidecar>>,
    update_drain: Arc<crate::uploads::update_drain::UpdateDrain>,
    /// Process groups of controllers that ended without a clean cooperative
    /// stop. Updates wait until nothing remains in them; see
    /// `record_unclean_exit`.
    unclean_exits: std::sync::Mutex<Vec<u32>>,
    /// The local attached-Chrome inventory, once the bridge is listening.
    attached: std::sync::OnceLock<crate::browser_bridge::BrowserBridgeInventory>,
    /// Pooled loopback client for controller requests.
    http_client: reqwest::Client,
    /// Remainders of controller responses too large for one reply.
    http_spool: std::sync::Mutex<crate::browser_control_http::ResponseSpool>,
    /// False when screen control is turned off on this computer: controllers
    /// then start with no computer backend, so no ComputerSession can see
    /// the screen or send input.
    computer_control: bool,
}

/// Where the controller's executable comes from.
#[derive(Debug)]
enum BrowserdBinary {
    /// Installed beside the agent, or named by the operator.
    Installed(PathBuf),
    /// Embedded in this agent, and written out or checked once, before the
    /// first controller starts ([`crate::embedded_runtime::materialize`]).
    /// A failure is kept: browser control then stays unavailable, as it
    /// was when the agent checked the helpers at start.
    Embedded(tokio::sync::OnceCell<Result<PathBuf, ()>>),
}

impl BrowserSidecarManager {
    /// Resolves the packaged sidecar and creates a manager rooted in the agent's
    /// owner-only configuration directory. An embedded runtime is only named
    /// here: reading back the helpers it wrote out, some 230 MB in a release,
    /// waits for the first controller, so it never delays the agent's start.
    pub fn discover(config_dir: impl Into<PathBuf>) -> PlatformResult<Self> {
        let config_dir = config_dir.into();
        let explicit = std::env::var_os(BROWSERD_BINARY_ENV).is_some();
        if !explicit && crate::embedded_runtime::EMBEDDED {
            return Self::embedded(
                config_dir,
                crate::embedded_runtime::browserd_head(ELF_HEAD_BYTES),
            );
        }
        let binary = select_packaged_browserd(&config_dir, explicit, discover_browserd_binary)?;
        Self::with_binary(config_dir, binary)
    }

    /// A manager for the controller embedded in this agent, given the start
    /// of its executable. On Linux it is refused, as an installed one is, when
    /// the program loader it asks for is missing: releases embed a glibc
    /// controller, which a musl system cannot start. Only the embedded bytes'
    /// ELF headers are read, so the agent's start is not delayed.
    fn embedded(config_dir: PathBuf, head: &[u8]) -> PlatformResult<Self> {
        #[cfg(target_os = "linux")]
        refuse_missing_program_loader(head)?;
        #[cfg(not(target_os = "linux"))]
        let _ = head;
        Self::new(
            config_dir,
            BrowserdBinary::Embedded(tokio::sync::OnceCell::new()),
        )
    }

    /// Constructs a manager with an explicit binary (the live-test seam).
    pub fn with_binary(
        config_dir: impl Into<PathBuf>,
        binary: impl Into<PathBuf>,
    ) -> PlatformResult<Self> {
        let binary = binary.into();
        let metadata = std::fs::metadata(&binary)
            .map_err(|error| PlatformError::from_io("inspect browserd binary", &error))?;
        if !metadata.is_file() {
            return Err(PlatformError::NotFound(
                "browser controller sidecar is not a regular file".to_string(),
            ));
        }
        #[cfg(target_os = "linux")]
        ensure_program_loader_present(&binary)?;
        Self::new(config_dir.into(), BrowserdBinary::Installed(binary))
    }

    fn new(config_dir: PathBuf, binary: BrowserdBinary) -> PlatformResult<Self> {
        Ok(Self {
            config_dir,
            binary,
            first_run: tokio::sync::OnceCell::new(),
            sidecars: Mutex::new(HashMap::new()),
            update_drain: Arc::default(),
            unclean_exits: std::sync::Mutex::default(),
            attached: std::sync::OnceLock::new(),
            http_client: crate::browser_control_http::client()?,
            http_spool: std::sync::Mutex::default(),
            computer_control: true,
        })
    }

    /// The controller's executable. An embedded one is written out, or
    /// checked, by the first call; one that fails its check leaves browser
    /// control unavailable, answered as if this agent had none.
    async fn browserd(&self) -> PlatformResult<PathBuf> {
        let cell = match &self.binary {
            BrowserdBinary::Installed(binary) => return Ok(binary.clone()),
            BrowserdBinary::Embedded(cell) => cell,
        };
        let resolved = cell
            .get_or_init(|| async {
                let config_dir = self.config_dir.clone();
                let selected = tokio::task::spawn_blocking(move || {
                    select_packaged_browserd(&config_dir, false, discover_browserd_binary)
                })
                .await
                .unwrap_or_else(|error| {
                    Err(PlatformError::os(format!(
                        "embedded interaction runtime check did not finish: {error}"
                    )))
                });
                selected.map_err(|error| {
                    tracing::warn!(%error, "browser controller sidecar unavailable; browser-native control is disabled");
                })
            })
            .await;
        resolved.clone().map_err(|()| {
            PlatformError::Unsupported(
                "browser_control_ensure: browser controller sidecar is unavailable".to_string(),
            )
        })
    }

    /// Start controllers without a computer backend (screen control is turned
    /// off on this computer). Browsers keep working.
    pub fn without_computer_control(mut self) -> Self {
        self.computer_control = false;
        self
    }

    /// Share the host's admission boundary, including lost descendant cleanup.
    pub fn with_update_drain(
        mut self,
        drain: Arc<crate::uploads::update_drain::UpdateDrain>,
    ) -> Self {
        self.update_drain = drain;
        self
    }

    /// Records a controller that ended without a clean cooperative stop
    /// (crashed, killed, timed out or failed to start). It may have left
    /// helpers behind, so updates wait until its private process group is
    /// empty. The browsers it launched run in their own sessions and are meant
    /// to outlive it (its successor adopts them), so they never count. Where
    /// a process group cannot be observed, the host stays unsettled.
    fn record_unclean_exit(&self, process_group: Option<u32>) {
        #[cfg(unix)]
        if let Some(group) = process_group {
            if let Ok(mut groups) = self.unclean_exits.lock() {
                if !groups.contains(&group) {
                    groups.push(group);
                }
                return;
            }
        }
        let _ = process_group;
        self.update_drain.mark_unsettled(format!(
            "browser controller {process_group:?} exited without observable process-group cleanup"
        ));
    }

    /// Whether nothing remains of any controller that ended uncleanly.
    fn unclean_exits_settled(&self) -> bool {
        let Ok(mut groups) = self.unclean_exits.lock() else {
            return false;
        };
        groups.retain(|group| process_group_is_alive(*group));
        groups.is_empty()
    }

    /// Removes controllers that already exited from the map, recording each
    /// as an unclean exit. Only an unreadable process state is unprovable.
    fn retire_exited_sidecars(
        &self,
        sidecars: &mut HashMap<String, Sidecar>,
    ) -> PlatformResult<()> {
        let mut exited = Vec::new();
        for (scope_id, sidecar) in sidecars.iter_mut() {
            match sidecar.try_wait_logged() {
                Ok(None) => {}
                Ok(Some(_)) => exited.push(scope_id.clone()),
                Err(_) => {
                    return Err(PlatformError::os(
                        "browser controller process state unavailable",
                    ));
                }
            }
        }
        for scope_id in exited {
            if let Some(sidecar) = sidecars.remove(&scope_id) {
                sidecar.stderr_task.abort();
                self.record_unclean_exit(sidecar.process_group);
            }
        }
        Ok(())
    }

    /// Lets the update gate see which attached-Chrome placements would not
    /// survive a restart of this process.
    pub fn observe_attached_inventory(
        &self,
        inventory: crate::browser_bridge::BrowserBridgeInventory,
    ) {
        let _ = self.attached.set(inventory);
    }

    /// Gracefully stops every scoped browser controller so it can terminate
    /// its browser daemons and release profile locks before the agent exits.
    pub async fn shutdown(&self) {
        let sidecars = {
            let mut sidecars = self.sidecars.lock().await;
            sidecars
                .drain()
                .map(|(_, sidecar)| sidecar)
                .collect::<Vec<_>>()
        };
        // Every authority receives its cooperative signal immediately. Serial
        // per-scope waits multiply the stop budget and let the service manager
        // kill later scopes before their profile cleanup even starts.
        futures::future::join_all(
            sidecars
                .into_iter()
                .map(|sidecar| stop_sidecar(sidecar, self)),
        )
        .await;
    }

    #[cfg(test)]
    async fn sidecar_pid(&self, scope_id: &str) -> Option<u32> {
        self.sidecars.lock().await.get(scope_id)?.child.id()
    }

    /// Stops controllers that hold nothing in the background, checking every
    /// minute. The task ends with the manager.
    pub fn spawn_empty_controller_reaper(self: &Arc<Self>) {
        let manager = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(EMPTY_CONTROLLER_CHECK_INTERVAL);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            tick.tick().await;
            loop {
                tick.tick().await;
                let Some(manager) = manager.upgrade() else {
                    return;
                };
                manager
                    .retire_empty_controllers(EMPTY_CONTROLLER_GRACE)
                    .await;
            }
        });
    }

    /// Starts, once, the controller of every scope whose previous controller
    /// left browsers running when it shut down (this agent's restart or
    /// update). A controller adopts such a browser only when its session is
    /// used again, and a browser whose session never returns would otherwise
    /// run until the machine reboots. Started here, the controller stops each
    /// one once it has been unused for its idle release time, then holds
    /// nothing and is retired like any empty controller.
    pub fn spawn_detached_browser_sweep(self: &Arc<Self>) {
        let manager = Arc::downgrade(self);
        tokio::spawn(async move {
            let Some(manager) = manager.upgrade() else {
                return;
            };
            let started = manager.resume_scopes_with_detached_browsers().await;
            if started > 0 {
                tracing::info!(
                    service = "opengeni-browserd",
                    controllers = started,
                    "started browser controllers to stop browsers left running by their predecessors"
                );
            }
        });
    }

    /// Windows only: gets a newly installed or updated agent's controller ready
    /// in the background. Windows checks a new executable when it first runs,
    /// which has held up the first browser for 7 to 33 seconds, after the
    /// second or more it takes to write the helpers out. Once this version's
    /// controller has run, a start does nothing here, so it never reads the
    /// helpers back.
    pub fn spawn_first_run_preparation(self: &Arc<Self>) {
        if !cfg!(windows) || !self.awaits_first_run() {
            return;
        }
        let manager = Arc::downgrade(self);
        tokio::spawn(async move {
            let Some(manager) = manager.upgrade() else {
                return;
            };
            if let Ok(binary) = manager.browserd().await {
                manager.finish_first_run(&binary).await;
            }
        });
    }

    /// Whether the controller is embedded and has not yet run on this computer.
    fn awaits_first_run(&self) -> bool {
        matches!(self.binary, BrowserdBinary::Embedded(_))
            && !crate::embedded_runtime::has_run(&self.config_dir)
    }

    /// Windows only: waits until a new controller has run once, starting that
    /// run if nothing did.
    async fn finish_first_run(&self, binary: &Path) {
        if cfg!(windows) && self.awaits_first_run() {
            self.first_run_with(|| first_run_helper(binary)).await;
        }
    }

    /// Runs the helper once in this agent's lifetime, however many callers
    /// wait for it. A run that fails is tried again by the next agent start;
    /// until then the controller starts as if there had been none.
    async fn first_run_with(
        &self,
        helper: impl FnOnce() -> std::io::Result<Command> + Send,
    ) -> bool {
        *self
            .first_run
            .get_or_init(|| async {
                let started = Instant::now();
                let ran = match helper() {
                    Ok(command) => run_first_run_helper(command).await,
                    Err(error) => Err(error.to_string()),
                };
                let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                if let Err(reason) = ran {
                    tracing::warn!(
                        service = "opengeni-browserd",
                        reason,
                        elapsed_ms,
                        "browser controller's first run failed"
                    );
                    return false;
                }
                if let Err(error) = crate::embedded_runtime::record_run(&self.config_dir) {
                    tracing::warn!(%error, "could not record the browser controller's first run");
                }
                tracing::info!(
                    service = "opengeni-browserd",
                    elapsed_ms,
                    "browser controller is ready for its first browser"
                );
                true
            })
            .await
    }

    async fn resume_scopes_with_detached_browsers(&self) -> usize {
        let scopes = self.config_dir.join("browserd").join("scopes");
        let Ok(entries) = std::fs::read_dir(&scopes) else {
            return 0;
        };
        let mut started = 0;
        for entry in entries.flatten() {
            let root = entry.path();
            if !scope_has_detached_browsers(&root) {
                continue;
            }
            let Some((record, admin_token)) = read_scope_authority(&root) else {
                continue;
            };
            if entry.file_name().to_str() != Some(scope_storage_key(&record.scope_id).as_str()) {
                continue;
            }
            // Before the lock, which stopping this agent needs too.
            if let Ok(binary) = self.browserd().await {
                self.finish_first_run(&binary).await;
            }
            if self.update_drain.is_draining() {
                break;
            }
            let mut sidecars = self.sidecars.lock().await;
            if sidecars.contains_key(&record.scope_id) || sidecars.len() >= MAX_SCOPES {
                continue;
            }
            match self
                .start(
                    &record.scope_id,
                    &record.scope_generation,
                    &admin_token,
                    &record.allowed_origins,
                )
                .await
            {
                Ok(sidecar) => {
                    sidecars.insert(record.scope_id, sidecar);
                    started += 1;
                }
                Err(error) => tracing::warn!(
                    service = "opengeni-browserd",
                    %error,
                    "could not start a browser controller to stop browsers left running"
                ),
            }
        }
        started
    }

    /// Stops each controller that has reported holding no session for at least
    /// `grace` and has not been ensured or resolved within it. A controller
    /// with any session, retained browser, in-flight work or pending update is
    /// kept. Returns how many were stopped.
    async fn retire_empty_controllers(&self, grace: Duration) -> usize {
        if self.update_drain.is_draining() {
            return 0;
        }
        let Ok(client) = runtime_client() else {
            return 0;
        };
        // Hold the map across the decision and the stop, so an ensure for the
        // same scope cannot start a second controller on its state root.
        let mut sidecars = self.sidecars.lock().await;
        let now = Instant::now();
        let mut retiring = Vec::new();
        for (scope_id, sidecar) in sidecars.iter_mut() {
            let empty = sidecar.pending_update.is_none()
                && matches!(sidecar.try_wait_logged(), Ok(None))
                && sidecar_is_empty(&client, sidecar).await.unwrap_or(false);
            if !empty {
                sidecar.empty_since = None;
                continue;
            }
            let since = *sidecar.empty_since.get_or_insert(now);
            if now.duration_since(since) >= grace && now.duration_since(sidecar.last_used) >= grace
            {
                retiring.push(scope_id.clone());
            }
        }
        for scope_id in &retiring {
            if let Some(sidecar) = sidecars.remove(scope_id) {
                tracing::info!(
                    service = "opengeni-browserd",
                    port = sidecar.endpoint.port,
                    "stopping a browser controller that holds no sessions"
                );
                stop_sidecar(sidecar, self).await;
            }
        }
        retiring.len()
    }

    #[allow(clippy::too_many_lines)] // one spawn with its environment, readiness and diagnostics
    async fn start(
        &self,
        scope_id: &str,
        scope_generation: &str,
        admin_token: &str,
        allowed_origins: &[String],
    ) -> PlatformResult<Sidecar> {
        let scope_key = scope_storage_key(scope_id);
        let root = self
            .config_dir
            .join("browserd")
            .join("scopes")
            .join(scope_key);
        let authority_dir = root.join("authority");
        let token_file = authority_dir.join("admin-token");
        write_owner_only(&token_file, format!("{admin_token}\n").as_bytes())?;
        write_scope_record(&authority_dir, scope_id, scope_generation, allowed_origins)?;

        let binary = self.browserd().await?;
        // Started before Windows has checked it, the controller would keep
        // every other command waiting (see `first_run_helper`).
        self.finish_first_run(&binary).await;
        let bridge_holder = BridgeHolder {
            id: uuid::Uuid::new_v4().to_string(),
            inventory: self.attached.get().cloned(),
        };
        let mut command = Command::new(&binary);
        command
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .env(PARENT_LIFELINE_ENV, "stdin")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("OPENGENI_BROWSERD_ROOT", root.join("state"))
            .env("OPENGENI_BROWSERD_ADMIN_TOKEN_FILE", &token_file)
            .env("OPENGENI_BROWSERD_HOSTNAME", "127.0.0.1")
            .env("OPENGENI_BROWSERD_PORT", "0")
            .env(
                "OPENGENI_BROWSERD_ALLOWED_ORIGINS",
                allowed_origins.join(","),
            )
            // The attached bridge resolves its authority from the same exact
            // config directory as the parent agent, including custom/XDG roots.
            .env("OPENGENI_CONFIG_DIR", &self.config_dir)
            .env(BRIDGE_HOLDER_ENV, &bridge_holder.id);
        #[cfg(unix)]
        // Keep terminal Ctrl-C/SIGHUP propagation from racing the manager's
        // single cooperative shutdown signal. Without a private process group,
        // browserd receives the terminal SIGINT first, unregisters that one-shot
        // handler, then the manager's second SIGINT kills it mid-cleanup and
        // leaves its browser daemon/profile lock behind.
        command.process_group(0);
        configure_companion_binaries(&mut command, &binary);
        if !self.computer_control {
            without_computer_backend(&mut command);
        }
        let mut child = command
            .spawn()
            .map_err(|error| PlatformError::from_io("start browser controller sidecar", &error))?;
        let process_group = child.id();
        let (lifeline, stdout, stderr) = take_sidecar_pipes(&mut child).inspect_err(|_| {
            self.record_unclean_exit(process_group);
        })?;
        let stderr_diagnostic = Arc::new(Mutex::new(Vec::new()));
        let stderr_task = tokio::spawn(drain_bounded_stderr(
            stderr,
            Arc::clone(&stderr_diagnostic),
            admin_token.to_string(),
        ));
        let ready = match tokio::time::timeout(READY_TIMEOUT, read_ready_line(stdout)).await {
            Ok(result) => result,
            Err(_) => Err(PlatformError::Timeout(
                "browser controller sidecar did not become ready".to_string(),
            )),
        };
        let ready = match ready {
            Ok(ready) => ready,
            Err(error) => {
                self.record_unclean_exit(process_group);
                return Err(stop_with_startup_diagnostic(
                    child,
                    stderr_task,
                    stderr_diagnostic,
                    admin_token,
                    error,
                )
                .await);
            }
        };
        if let Some(mismatches) = ready_document_mismatches(&ready, admin_token) {
            self.record_unclean_exit(process_group);
            return Err(stop_with_startup_diagnostic(
                child,
                stderr_task,
                stderr_diagnostic,
                admin_token,
                PlatformError::os(
                    format!("browser controller sidecar returned an incompatible ready document: {mismatches}"),
                ),
            )
            .await);
        }
        Ok(Sidecar {
            child,
            _lifeline: lifeline,
            last_used: Instant::now(),
            empty_since: None,
            stderr_task,
            endpoint: BrowserControlEndpoint {
                port: ready.port,
                sidecar_generation: uuid::Uuid::new_v4().to_string(),
            },
            scope_generation: scope_generation.to_string(),
            token_digest: blake3::hash(admin_token.as_bytes()),
            token_file,
            allowed_origins: allowed_origins.to_vec(),
            pending_update: None,
            exit_reported: false,
            process_group,
            _bridge_holder: bridge_holder,
        })
    }
}

/// This agent's own executable, told to run the controller once and end.
///
/// Windows checks a new executable inside the call that starts it, and Rust
/// starts one process at a time, under a lock for the whole process. Started
/// from this process, the controller would therefore hold up every command
/// the agent is asked to run until the check is over.
fn first_run_helper(binary: &Path) -> std::io::Result<Command> {
    let mut command = Command::new(std::env::current_exe()?);
    command.arg("browser-first-run").arg(binary);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    Ok(command)
}

/// Waits for the helper without holding a thread. It ends with this agent.
async fn run_first_run_helper(mut command: Command) -> Result<(), String> {
    let status = command
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    match tokio::time::timeout(FIRST_RUN_TIMEOUT, status).await {
        Ok(Ok(status)) if status.success() => Ok(()),
        Ok(Ok(status)) => Err(status.to_string()),
        Ok(Err(error)) => Err(error.to_string()),
        Err(_) => Err("it did not end in time".to_string()),
    }
}

/// The helper's side of [`first_run_helper`]: runs the controller, only to
/// report its version.
pub fn run_controller_once(binary: &Path) -> std::io::Result<()> {
    let status = std::process::Command::new(binary)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()?;
    if status.success() {
        Ok(())
    } else {
        Err(std::io::Error::other(format!(
            "browser controller's first run: {status}"
        )))
    }
}

fn take_sidecar_pipes(
    child: &mut Child,
) -> PlatformResult<(ChildStdin, tokio::process::ChildStdout, ChildStderr)> {
    let missing = |pipe: &str| {
        PlatformError::os(format!(
            "browser controller sidecar {pipe} was not captured"
        ))
    };
    Ok((
        child.stdin.take().ok_or_else(|| missing("lifeline"))?,
        child.stdout.take().ok_or_else(|| missing("stdout"))?,
        child.stderr.take().ok_or_else(|| missing("stderr"))?,
    ))
}

fn configure_companion_binaries(command: &mut Command, browserd_binary: &Path) {
    for (environment, names) in [
        (LIGHTPANDA_BINARY_ENV, &["lightpanda"][..]),
        (
            COMPUTER_NATIVE_BINARY_ENV,
            &[COMPUTER_NATIVE_FILE, LEGACY_COMPUTER_NATIVE_FILE][..],
        ),
        (PASTA_BINARY_ENV, &[PASTA_FILE][..]),
    ] {
        // Explicit operator overrides remain authoritative. Release and local
        // app bundles need no configuration: companions installed beside
        // browserd are forwarded privately to the child.
        if std::env::var_os(environment).is_none() {
            if let Some(path) = names
                .iter()
                .find_map(|name| discover_companion_binary(browserd_binary, &companion_name(name)))
            {
                command.env(environment, path);
            }
        }
    }
}

/// No computer backend: the native backend with no native helper opens none,
/// whatever the platform's default or an operator's override says.
fn without_computer_backend(command: &mut Command) {
    command
        .env(COMPUTER_BACKEND_ENV, "native")
        .env_remove(COMPUTER_NATIVE_BINARY_ENV);
}

async fn add_allowed_origins(
    endpoint: &BrowserControlEndpoint,
    admin_token: &str,
    origins: &[String],
) -> PlatformResult<()> {
    let request = reqwest::Client::new()
        .put(format!("http://127.0.0.1:{}/v1/origins", endpoint.port))
        .bearer_auth(admin_token)
        .json(&serde_json::json!({ "origins": origins }))
        .send();
    let response = tokio::time::timeout(Duration::from_secs(5), request)
        .await
        .map_err(|_| {
            PlatformError::Timeout(
                "browser controller origin update exceeded its deadline".to_string(),
            )
        })?
        .map_err(|_| PlatformError::os("browser controller origin update failed"))?;
    if !response.status().is_success() {
        return Err(PlatformError::os(format!(
            "browser controller rejected its origin update with status {}",
            response.status().as_u16()
        )));
    }
    Ok(())
}

#[async_trait]
impl BrowserControlBackend for BrowserSidecarManager {
    async fn begin_update(&self, operation_id: &str) -> PlatformResult<UpdateAdmission> {
        sidecars_update_admission(self, operation_id, true).await
    }

    async fn release_update(&self, operation_id: &str) -> PlatformResult<()> {
        sidecars_update_admission(self, operation_id, false)
            .await
            .map(|_| ())
    }

    async fn is_idle(&self) -> PlatformResult<bool> {
        // Hold the generation map across the proof. The supervisor has already
        // fenced routed work; this also prevents an in-flight ensure replacing
        // one endpoint between observation and the update decision.
        tokio::time::timeout(IDLE_PROBE_TIMEOUT, async {
            let mut sidecars = self.sidecars.lock().await;
            self.retire_exited_sidecars(&mut sidecars)?;
            if !self.unclean_exits_settled() {
                return Ok(false);
            }
            if sidecars.is_empty() {
                return Ok(true);
            }
            let client = reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(IDLE_PROBE_TIMEOUT)
                .build()
                .map_err(|_| PlatformError::os("browser controller idle probe unavailable"))?;
            for sidecar in sidecars.values_mut() {
                if !sidecar_is_idle(&client, sidecar).await? {
                    return Ok(false);
                }
                // A controller bound to an older extension's per-port
                // placement would see it change when the bridge restarts,
                // ending that profile's sessions. Wait for idle instead.
                if self.attached.get().is_some_and(|attached| {
                    attached.placement_ends_on_reconnect(&sidecar.scope_generation)
                }) {
                    return Ok(false);
                }
            }
            Ok(true)
        })
        .await
        .map_err(|_| PlatformError::Timeout("browser controller idle probe timed out".into()))?
    }

    async fn ensure(
        &self,
        req: &v1::BrowserControlEnsureRequest,
    ) -> PlatformResult<BrowserControlEndpoint> {
        // First, as an agent without a controller answers.
        let binary = self.browserd().await?;
        let scope_id =
            bounded_identifier(&req.scope_id, MAX_SCOPE_BYTES, "browser authority scope")?;
        let scope_generation = bounded_identifier(
            &req.scope_generation,
            MAX_GENERATION_BYTES,
            "attached browser generation",
        )?;
        let admin_token = validate_token(&req.admin_token)?;
        let allowed_origins = canonical_origins(&req.allowed_origins)?;
        let token_digest = blake3::hash(admin_token.as_bytes());

        // Before the lock, which stopping this agent needs too.
        self.finish_first_run(&binary).await;
        let mut sidecars = self.sidecars.lock().await;
        if let Some(existing) = sidecars.get_mut(scope_id) {
            let live = existing
                .try_wait_logged()
                .map_err(|error| {
                    PlatformError::from_io("inspect browser controller sidecar", &error)
                })?
                .is_none();
            // An exited controller is replaced below; stopping it records the
            // unclean exit.
            if live
                && existing.scope_generation == scope_generation
                && existing.token_digest == token_digest
            {
                recover_update_admission(existing, &self.update_drain).await?;
                existing.last_used = Instant::now();
                let additions = allowed_origins
                    .iter()
                    .filter(|origin| !existing.allowed_origins.contains(origin))
                    .cloned()
                    .collect::<Vec<_>>();
                if !additions.is_empty() {
                    add_allowed_origins(&existing.endpoint, admin_token, &additions).await?;
                    existing.allowed_origins.extend(additions);
                    existing.allowed_origins.sort_unstable();
                    existing.allowed_origins.dedup();
                }
                return Ok(existing.endpoint.clone());
            }
        }
        if sidecars.len() >= MAX_SCOPES && !sidecars.contains_key(scope_id) {
            return Err(PlatformError::os(
                "browser controller sidecar scope bound was reached",
            ));
        }
        if let Some(stale) = sidecars.remove(scope_id) {
            stop_sidecar(stale, self).await;
        }
        let sidecar = self
            .start(scope_id, scope_generation, admin_token, &allowed_origins)
            .await?;
        let endpoint = sidecar.endpoint.clone();
        sidecars.insert(scope_id.to_string(), sidecar);
        Ok(endpoint)
    }

    async fn resolve(
        &self,
        scope_id: &str,
        scope_generation: &str,
    ) -> PlatformResult<BrowserControlEndpoint> {
        let scope_id = bounded_identifier(scope_id, MAX_SCOPE_BYTES, "browser authority scope")?;
        let scope_generation = bounded_identifier(
            scope_generation,
            MAX_GENERATION_BYTES,
            "attached browser generation",
        )?;
        let mut sidecars = self.sidecars.lock().await;
        let sidecar = sidecars.get_mut(scope_id).ok_or_else(|| {
            PlatformError::NotFound("browser controller sidecar is not running".to_string())
        })?;
        if sidecar.scope_generation != scope_generation {
            return Err(PlatformError::Unsupported(
                "browser controller sidecar generation is stale".to_string(),
            ));
        }
        if sidecar
            .try_wait_logged()
            .map_err(|error| PlatformError::from_io("inspect browser controller sidecar", &error))?
            .is_some()
        {
            sidecar.stderr_task.abort();
            let process_group = sidecar.process_group;
            sidecars.remove(scope_id);
            self.record_unclean_exit(process_group);
            return Err(PlatformError::NotFound(
                "browser controller sidecar is no longer running".to_string(),
            ));
        }
        recover_update_admission(sidecar, &self.update_drain).await?;
        sidecar.last_used = Instant::now();
        Ok(sidecar.endpoint.clone())
    }

    fn http_supported(&self) -> bool {
        true
    }

    async fn http(
        &self,
        req: &v1::BrowserControlHttpRequest,
        inline_limit: Option<usize>,
    ) -> PlatformResult<v1::BrowserControlHttpResponse> {
        let checked = crate::browser_control_http::check(req)?;
        // A replaced generation means the caller's controller is gone; like a
        // missing one, nothing was sent, so it may ensure and send again.
        let endpoint = self
            .resolve(&req.scope_id, &req.scope_generation)
            .await
            .map_err(|error| match error {
                PlatformError::Unsupported(message) => PlatformError::NotFound(message),
                other => other,
            })?;
        crate::browser_control_http::send(
            &self.http_client,
            endpoint.port,
            req,
            checked,
            inline_limit,
            &self.http_spool,
        )
        .await
    }

    async fn http_read(
        &self,
        req: &v1::BrowserControlHttpReadRequest,
        max_bytes: Option<usize>,
    ) -> PlatformResult<v1::BrowserControlHttpReadResponse> {
        self.http_spool
            .lock()
            .map_err(|_| PlatformError::os("browser controller response spool is unavailable"))?
            .read(req, max_bytes)
    }
}

async fn sidecar_is_idle(client: &reqwest::Client, sidecar: &Sidecar) -> PlatformResult<bool> {
    Ok(sidecar_runtime_request(client, sidecar, None).await?.idle)
}

/// Whether the controller reports that it holds no session at all. A
/// controller from before this report never counts as empty.
async fn sidecar_is_empty(client: &reqwest::Client, sidecar: &Sidecar) -> PlatformResult<bool> {
    Ok(sidecar_runtime_request(client, sidecar, None)
        .await?
        .empty
        .unwrap_or(false))
}

fn runtime_client() -> PlatformResult<reqwest::Client> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(IDLE_PROBE_TIMEOUT)
        .build()
        .map_err(|_| PlatformError::os("browser controller update admission unavailable"))
}

async fn release_sidecar_update(
    client: &reqwest::Client,
    sidecar: &mut Sidecar,
    operation_id: &str,
) -> PlatformResult<()> {
    sidecar_runtime_request(client, sidecar, Some((operation_id, false))).await?;
    if sidecar.pending_update.as_deref() == Some(operation_id) {
        sidecar.pending_update = None;
    }
    Ok(())
}

async fn recover_update_admission(
    sidecar: &mut Sidecar,
    drain: &crate::uploads::update_drain::UpdateDrain,
) -> PlatformResult<()> {
    if drain.is_draining() {
        return Ok(());
    }
    if let Some(operation_id) = sidecar.pending_update.clone() {
        release_sidecar_update(&runtime_client()?, sidecar, &operation_id).await?;
    }
    Ok(())
}

async fn sidecars_update_admission(
    manager: &BrowserSidecarManager,
    operation_id: &str,
    begin: bool,
) -> PlatformResult<UpdateAdmission> {
    tokio::time::timeout(IDLE_PROBE_TIMEOUT, async {
        let mut sidecars = manager.sidecars.lock().await;
        manager.retire_exited_sidecars(&mut sidecars)?;
        let client = runtime_client()?;
        // A controller that ended uncleanly holds the update back (busy, not
        // failed) until nothing of it remains.
        let mut idle = manager.unclean_exits_settled();
        let mut blockers = Vec::new();
        if !idle {
            blockers.push(UpdateBlocker {
                kind: "controller_process_cleanup".into(),
                resource_id: String::new(),
                count: 1,
            });
        }
        let mut failure = None;
        for sidecar in sidecars.values_mut() {
            if let Some(previous) = sidecar.pending_update.clone() {
                if previous != operation_id {
                    if !begin {
                        failure =
                            Some(PlatformError::os("browser controller update owner differs"));
                        continue;
                    }
                    if let Err(error) = release_sidecar_update(&client, sidecar, &previous).await {
                        failure = Some(error);
                        continue;
                    }
                }
            }
            // Remember before dispatch: cancellation or a lost reply does not
            // prove that the controller failed to install this exact fence.
            if begin {
                sidecar.pending_update = Some(operation_id.to_owned());
            }
            match sidecar_runtime_request(&client, sidecar, Some((operation_id, begin))).await {
                Ok(state) => {
                    idle &= state.idle;
                    if !state.idle && state.blockers.is_empty() {
                        blockers.push(UpdateBlocker {
                            kind: "controller_unknown".into(),
                            resource_id: String::new(),
                            count: 1,
                        });
                    }
                    blockers.extend(state.blockers);
                    if !begin {
                        sidecar.pending_update = None;
                    }
                }
                Err(error) => failure = Some(error),
            }
        }
        match failure {
            Some(error) => Err(error),
            None => Ok(UpdateAdmission { idle, blockers }),
        }
    })
    .await
    .map_err(|_| PlatformError::Timeout("browser controller update admission timed out".into()))?
}

async fn sidecar_runtime_request(
    client: &reqwest::Client,
    sidecar: &Sidecar,
    update: Option<(&str, bool)>,
) -> PlatformResult<RuntimeIdleState> {
    // Read the existing owner-only authority instead of keeping another bearer
    // in the manager's printable state. Refuse mutable authority drift.
    let file = tokio::fs::File::open(&sidecar.token_file)
        .await
        .map_err(|_| PlatformError::os("browser controller authority unavailable"))?;
    let mut token = String::new();
    file.take((MAX_TOKEN_BYTES + 2) as u64)
        .read_to_string(&mut token)
        .await
        .map_err(|_| PlatformError::os("browser controller authority unreadable"))?;
    let token = validate_token(token.trim())?;
    if blake3::hash(token.as_bytes()) != sidecar.token_digest {
        return Err(PlatformError::os("browser controller authority changed"));
    }
    let request = match update {
        Some((operation_id, begin)) => client
            .request(
                if begin {
                    reqwest::Method::POST
                } else {
                    reqwest::Method::DELETE
                },
                format!(
                    "http://127.0.0.1:{}/v1/runtime/update",
                    sidecar.endpoint.port
                ),
            )
            .json(&serde_json::json!({"operationId": operation_id})),
        None => client.get(format!(
            "http://127.0.0.1:{}/v1/runtime",
            sidecar.endpoint.port
        )),
    };
    let mut response = request
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| PlatformError::os("browser controller idle probe failed"))?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(PlatformError::os(
            "browser controller idle proof unavailable",
        ));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| PlatformError::os("browser controller idle proof unreadable"))?
    {
        if body.len().saturating_add(chunk.len()) > MAX_IDLE_RESPONSE_BYTES {
            return Err(PlatformError::os(
                "browser controller idle proof exceeded its bound",
            ));
        }
        body.extend_from_slice(&chunk);
    }
    let proof: RuntimeIdleResponse = serde_json::from_slice(&body)
        .map_err(|_| PlatformError::os("browser controller idle proof incompatible"))?;
    if !proof.ok
        || proof.protocol_version != 1
        || update.is_some_and(|(operation_id, _)| {
            proof.data.operation_id.as_deref() != Some(operation_id)
        })
        || update.is_some_and(|(_, begin)| !begin && proof.data.released != Some(true))
    {
        return Err(PlatformError::os(
            "browser controller idle proof incompatible",
        ));
    }
    Ok(proof.data)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimeIdleResponse {
    protocol_version: u32,
    ok: bool,
    data: RuntimeIdleState,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RuntimeIdleState {
    idle: bool,
    #[serde(default)]
    blockers: Vec<UpdateBlocker>,
    #[serde(default)]
    empty: Option<bool>,
    #[serde(default)]
    operation_id: Option<String>,
    #[serde(default)]
    released: Option<bool>,
}

async fn stop_sidecar(mut sidecar: Sidecar, manager: &BrowserSidecarManager) {
    let cooperative = matches!(sidecar.child.try_wait(), Ok(None))
        && signal_sidecar_termination(&mut sidecar.child);
    match tokio::time::timeout(
        Duration::from_secs(
            opengeni_agent_platform::service::BROWSER_SIDECAR_SHUTDOWN_TIMEOUT_SECS,
        ),
        sidecar.child.wait(),
    )
    .await
    {
        Ok(Ok(status)) if cooperative && status.success() => {}
        result => {
            if result.is_err() {
                let _ = sidecar.child.kill().await;
                let _ = sidecar.child.wait().await;
            }
            manager.record_unclean_exit(sidecar.process_group);
        }
    }
    if tokio::time::timeout(Duration::from_secs(1), &mut sidecar.stderr_task)
        .await
        .is_err()
    {
        sidecar.stderr_task.abort();
    }
}

#[cfg(unix)]
fn signal_sidecar_termination(child: &mut Child) -> bool {
    use nix::sys::signal::{kill, Signal};
    use nix::unistd::Pid;

    if let Some(id) = child.id().and_then(|id| i32::try_from(id).ok()) {
        // browserd's Bun standalone reliably runs its registered graceful
        // shutdown path for SIGINT. On macOS a SIGTERM exits the standalone at
        // the native launcher boundary before Bun dispatches the JS signal
        // listener, skipping its graceful managed-browser shutdown. SIGINT
        // is still a cooperative termination request; the bounded wait + exact
        // child kill below remains the hard-stop fallback.
        return kill(Pid::from_raw(id), Signal::SIGINT).is_ok();
    }
    false
}

#[cfg(windows)]
fn signal_sidecar_termination(child: &mut Child) -> bool {
    let _ = child.start_kill();
    false
}

/// Whether any process of ours remains in `group`. A group owned by another
/// user can only be an unrelated reuse of the id, so it does not count.
#[cfg(unix)]
fn process_group_is_alive(group: u32) -> bool {
    use nix::errno::Errno;
    use nix::sys::signal::killpg;
    use nix::unistd::Pid;

    let Ok(group) = i32::try_from(group) else {
        return false;
    };
    !matches!(
        killpg(Pid::from_raw(group), None),
        Err(Errno::ESRCH | Errno::EPERM)
    )
}

#[cfg(not(unix))]
fn process_group_is_alive(_group: u32) -> bool {
    false
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadyDocument {
    service: String,
    status: String,
    protocol_version: u32,
    runtime_build_id: String,
    #[serde(rename = "computer")]
    _computer_available: bool,
    hostname: String,
    port: u16,
}

fn expected_runtime_build_id() -> &'static str {
    option_env!("OPENGENI_RUNTIME_BUILD_ID").unwrap_or("development")
}

fn ready_document_mismatches(ready: &ReadyDocument, admin_token: &str) -> Option<String> {
    let mut mismatches = Vec::new();
    for (field, expected, received) in [
        ("service", "opengeni-browserd", ready.service.as_str()),
        ("status", "ready", ready.status.as_str()),
        (
            "runtimeBuildId",
            expected_runtime_build_id(),
            ready.runtime_build_id.as_str(),
        ),
        ("hostname", "127.0.0.1", ready.hostname.as_str()),
    ] {
        if received != expected {
            mismatches.push(format!(
                "{field} expected {}, received {}",
                bounded_ready_value(expected, admin_token),
                bounded_ready_value(received, admin_token)
            ));
        }
    }
    if ready.protocol_version != 1 {
        mismatches.push(format!(
            "protocolVersion expected 1, received {}",
            ready.protocol_version
        ));
    }
    if ready.port == 0 {
        mismatches.push("port expected nonzero, received 0".to_string());
    }
    (!mismatches.is_empty()).then(|| mismatches.join("; "))
}

fn bounded_ready_value(value: &str, admin_token: &str) -> String {
    format!(
        "{:?}",
        value
            .replace(admin_token, "[redacted]")
            .chars()
            .take(128)
            .collect::<String>()
    )
}

async fn read_ready_line(stdout: tokio::process::ChildStdout) -> PlatformResult<ReadyDocument> {
    let mut lines = BufReader::new(stdout).lines();
    let line = lines
        .next_line()
        .await
        .map_err(|error| PlatformError::from_io("read browser controller ready line", &error))?
        .ok_or_else(|| PlatformError::os("browser controller sidecar exited before ready"))?;
    if line.is_empty() || line.len() > MAX_READY_LINE_BYTES {
        return Err(PlatformError::os(
            "browser controller sidecar returned an invalid ready line",
        ));
    }
    serde_json::from_str(&line)
        .map_err(|_| PlatformError::os("browser controller sidecar ready document is invalid"))
}

async fn drain_bounded_stderr(
    mut stderr: ChildStderr,
    diagnostic: Arc<Mutex<Vec<u8>>>,
    admin_token: String,
) {
    let mut chunk = [0_u8; 1_024];
    let mut line = Vec::new();
    let mut oversized = false;
    loop {
        let count = match stderr.read(&mut chunk).await {
            Ok(0) | Err(_) => return,
            Ok(count) => count,
        };
        {
            let mut diagnostic = diagnostic.lock().await;
            let remaining = MAX_STARTUP_DIAGNOSTIC_BYTES.saturating_sub(diagnostic.len());
            diagnostic.extend_from_slice(&chunk[..count.min(remaining)]);
        }
        for byte in &chunk[..count] {
            if *byte == b'\n' {
                if oversized {
                    tracing::warn!(
                        service = "opengeni-browserd",
                        "controller diagnostic exceeded the line limit"
                    );
                } else if !line.is_empty() {
                    let message =
                        String::from_utf8_lossy(&line).replace(&admin_token, "[redacted]");
                    tracing::warn!(service = "opengeni-browserd", diagnostic = %message, "controller diagnostic");
                }
                line.clear();
                oversized = false;
            } else if !oversized {
                if line.len() < MAX_STARTUP_DIAGNOSTIC_BYTES {
                    line.push(*byte);
                } else {
                    // Discard the whole oversized line, including partial credentials.
                    line.clear();
                    oversized = true;
                }
            }
        }
    }
}

async fn stop_with_startup_diagnostic(
    mut child: Child,
    mut stderr_task: JoinHandle<()>,
    diagnostic: Arc<Mutex<Vec<u8>>>,
    admin_token: &str,
    error: PlatformError,
) -> PlatformError {
    let _ = child.kill().await;
    let _ = child.wait().await;
    if tokio::time::timeout(Duration::from_secs(1), &mut stderr_task)
        .await
        .is_err()
    {
        stderr_task.abort();
    }
    let diagnostic = diagnostic.lock().await;
    let rendered = String::from_utf8_lossy(&diagnostic)
        .replace(admin_token, "[redacted]")
        .chars()
        .map(|character| {
            if character.is_control() && !matches!(character, '\n' | '\r' | '\t') {
                ' '
            } else {
                character
            }
        })
        .collect::<String>();
    let rendered = rendered.trim();
    if rendered.is_empty() {
        error
    } else {
        let diagnostic = format!("browserd: {rendered}");
        append_platform_error(error, &diagnostic)
    }
}

fn append_platform_error(error: PlatformError, diagnostic: &str) -> PlatformError {
    match error {
        PlatformError::Unsupported(message) => {
            PlatformError::Unsupported(format!("{message}; {diagnostic}"))
        }
        PlatformError::UnsupportedPlatform(message) => {
            PlatformError::UnsupportedPlatform(format!("{message}; {diagnostic}"))
        }
        PlatformError::NotFound(message) => {
            PlatformError::NotFound(format!("{message}; {diagnostic}"))
        }
        PlatformError::ConsentRequired(message) => {
            PlatformError::ConsentRequired(format!("{message}; {diagnostic}"))
        }
        PlatformError::Timeout(message) => {
            PlatformError::Timeout(format!("{message}; {diagnostic}"))
        }
        PlatformError::Os {
            message,
            mut detail,
        } => {
            detail.insert("browserd_stderr".to_string(), diagnostic.to_string());
            PlatformError::Os {
                message: format!("{message}; {diagnostic}"),
                detail,
            }
        }
        PlatformError::Stream { message, retryable } => PlatformError::Stream {
            message: format!("{message}; {diagnostic}"),
            retryable,
        },
        PlatformError::RunAsUnknownUser(message) => {
            PlatformError::RunAsUnknownUser(format!("{message}; {diagnostic}"))
        }
    }
}

fn select_packaged_browserd(
    config_dir: &Path,
    explicit: bool,
    adjacent: impl FnOnce() -> PlatformResult<PathBuf>,
) -> PlatformResult<PathBuf> {
    if explicit {
        adjacent()
    } else if let Some(embedded) = crate::embedded_runtime::materialize(config_dir)? {
        Ok(embedded)
    } else {
        adjacent()
    }
}

/// Refuses a controller this Linux cannot start. The Linux controller is
/// linked against glibc; on a musl system (for example Alpine) its program
/// loader does not exist, and starting it fails with a bare "No such file or
/// directory". Finding that out at startup turns it into a plain reason.
#[cfg(target_os = "linux")]
fn ensure_program_loader_present(binary: &Path) -> PlatformResult<()> {
    use std::io::Read;
    let mut head = Vec::with_capacity(ELF_HEAD_BYTES);
    std::fs::File::open(binary)
        .and_then(|file| file.take(ELF_HEAD_BYTES as u64).read_to_end(&mut head))
        .map_err(|error| PlatformError::from_io("inspect browserd binary", &error))?;
    refuse_missing_program_loader(&head)
}

/// Refuses a controller, given the start of its executable, whose program
/// loader this Linux does not have.
#[cfg(target_os = "linux")]
fn refuse_missing_program_loader(head: &[u8]) -> PlatformResult<()> {
    match elf_program_interpreter(head) {
        Some(loader) if !Path::new(&loader).exists() => Err(PlatformError::UnsupportedPlatform(
            missing_loader_reason(&loader),
        )),
        _ => Ok(()),
    }
}

/// How much of the controller is read to find its program loader. The ELF
/// header and program headers sit at the start of the file.
const ELF_HEAD_BYTES: usize = 64 * 1024;

#[cfg(any(target_os = "linux", test))]
fn missing_loader_reason(loader: &str) -> String {
    format!(
        "Managed browsers can't run on this computer: its Linux has no {loader}, the \
         system loader the browser controller needs (musl systems such as Alpine lack it). \
         Open the browser on another machine or in the person's own Chrome."
    )
}

/// The program loader (`PT_INTERP`) a 64-bit little-endian ELF file asks for,
/// or `None` for anything else (a static binary, a script, another format).
#[cfg(any(target_os = "linux", test))]
fn elf_program_interpreter(head: &[u8]) -> Option<String> {
    const PT_INTERP: u32 = 3;
    let u16_at = |at: usize| Some(u16::from_le_bytes(head.get(at..at + 2)?.try_into().ok()?));
    let u32_at = |at: usize| Some(u32::from_le_bytes(head.get(at..at + 4)?.try_into().ok()?));
    let u64_at = |at: usize| Some(u64::from_le_bytes(head.get(at..at + 8)?.try_into().ok()?));
    // Magic, 64-bit class, little-endian data.
    if head.get(..6)? != b"\x7fELF\x02\x01" {
        return None;
    }
    let table = usize::try_from(u64_at(0x20)?).ok()?;
    let entry_size = usize::from(u16_at(0x36)?);
    let entries = usize::from(u16_at(0x38)?);
    (0..entries).find_map(|index| {
        let header = table.checked_add(index.checked_mul(entry_size)?)?;
        if u32_at(header)? != PT_INTERP {
            return None;
        }
        let offset = usize::try_from(u64_at(header + 8)?).ok()?;
        let size = usize::try_from(u64_at(header + 32)?).ok()?;
        let raw = head.get(offset..offset.checked_add(size)?)?;
        let path = raw.split(|byte| *byte == 0).next()?;
        Some(String::from_utf8_lossy(path).into_owned()).filter(|path| !path.is_empty())
    })
}

fn discover_browserd_binary() -> PlatformResult<PathBuf> {
    let candidates = if let Some(explicit) = std::env::var_os(BROWSERD_BINARY_ENV) {
        vec![PathBuf::from(explicit)]
    } else {
        let executable = std::env::current_exe()
            .map_err(|error| PlatformError::from_io("resolve running agent path", &error))?;
        let parent = executable.parent().unwrap_or_else(|| Path::new("."));
        [BROWSERD_FILE, LEGACY_BROWSERD_FILE]
            .into_iter()
            .map(companion_name)
            .flat_map(|name| {
                [
                    parent.join(&name),
                    parent.join("../Helpers").join(&name),
                    parent.join("../Resources").join(&name),
                ]
            })
            .collect()
    };
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| {
            PlatformError::NotFound(
                "browser controller sidecar is not installed beside the agent".to_string(),
            )
        })
}

fn companion_name(base: &str) -> String {
    if cfg!(windows) {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

fn discover_companion_binary(browserd: &Path, name: &str) -> Option<PathBuf> {
    let browserd_parent = browserd.parent().unwrap_or_else(|| Path::new("."));
    let agent = std::env::current_exe().ok();
    let agent_parent = agent.as_deref().and_then(Path::parent);
    [
        Some(browserd_parent.join(name)),
        Some(browserd_parent.join("../Helpers").join(name)),
        Some(browserd_parent.join("../Resources").join(name)),
        agent_parent.map(|parent| parent.join(name)),
        agent_parent.map(|parent| parent.join("../Helpers").join(name)),
        agent_parent.map(|parent| parent.join("../Resources").join(name)),
    ]
    .into_iter()
    .flatten()
    .find(|candidate| candidate.is_file())
}

fn bounded_identifier<'a>(value: &'a str, maximum: usize, label: &str) -> PlatformResult<&'a str> {
    if value.is_empty()
        || value.len() > maximum
        || value.starts_with('/')
        || value.ends_with('/')
        || value
            .split('/')
            .any(|segment| segment.is_empty() || matches!(segment, "." | ".."))
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:-/".contains(&byte))
    {
        return Err(PlatformError::os(format!("{label} is invalid")));
    }
    Ok(value)
}

fn validate_token(value: &str) -> PlatformResult<&str> {
    if value.len() < MIN_TOKEN_BYTES
        || value.len() > MAX_TOKEN_BYTES
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._~-".contains(&byte))
    {
        return Err(PlatformError::os("browser controller authority is invalid"));
    }
    Ok(value)
}

fn canonical_origins(origins: &[String]) -> PlatformResult<Vec<String>> {
    if origins.len() > MAX_ORIGINS {
        return Err(PlatformError::os(
            "browser controller origin bound was reached",
        ));
    }
    let mut result = Vec::with_capacity(origins.len());
    for origin in origins {
        if origin.is_empty()
            || origin.len() > MAX_ORIGIN_BYTES
            || origin
                .bytes()
                .any(|byte| byte == b',' || byte.is_ascii_control())
        {
            return Err(PlatformError::os("browser controller origin is invalid"));
        }
        result.push(origin.clone());
    }
    result.sort_unstable();
    result.dedup();
    Ok(result)
}

fn scope_storage_key(scope_id: &str) -> String {
    blake3::hash(scope_id.as_bytes()).to_hex().to_string()
}

/// The non-secret part of a scope's last ensure.
#[derive(Debug, PartialEq, Eq, serde::Serialize, Deserialize)]
struct ScopeRecord {
    scope_id: String,
    scope_generation: String,
    allowed_origins: Vec<String>,
}

/// Record the scope a controller starts for, so a later agent can restart
/// that controller to release browsers it left running.
fn write_scope_record(
    authority_dir: &Path,
    scope_id: &str,
    scope_generation: &str,
    allowed_origins: &[String],
) -> PlatformResult<()> {
    let record = serde_json::to_vec(&ScopeRecord {
        scope_id: scope_id.to_string(),
        scope_generation: scope_generation.to_string(),
        allowed_origins: allowed_origins.to_vec(),
    })
    .map_err(|_| PlatformError::os("browser controller scope record is unencodable"))?;
    write_owner_only(&authority_dir.join(SCOPE_RECORD_FILE), &record)
}

/// Whether any session under this scope root holds a browser its previous
/// controller left running.
fn scope_has_detached_browsers(root: &Path) -> bool {
    let Ok(sessions) = std::fs::read_dir(root.join("state").join("sessions")) else {
        return false;
    };
    sessions
        .flatten()
        .any(|session| session.path().join(DETACHED_BROWSER_FILE).is_file())
}

/// The scope record and admin token the scope's last controller started
/// with, when both are present and still valid.
fn read_scope_authority(root: &Path) -> Option<(ScopeRecord, String)> {
    let authority = root.join("authority");
    let record = std::fs::read(authority.join(SCOPE_RECORD_FILE)).ok()?;
    if record.len() > 64 * 1024 {
        return None;
    }
    let record: ScopeRecord = serde_json::from_slice(&record).ok()?;
    bounded_identifier(&record.scope_id, MAX_SCOPE_BYTES, "browser authority scope").ok()?;
    bounded_identifier(
        &record.scope_generation,
        MAX_GENERATION_BYTES,
        "attached browser generation",
    )
    .ok()?;
    let allowed_origins = canonical_origins(&record.allowed_origins).ok()?;
    let token = std::fs::read_to_string(authority.join("admin-token")).ok()?;
    let token = validate_token(token.trim_end_matches('\n'))
        .ok()?
        .to_string();
    Some((
        ScopeRecord {
            allowed_origins,
            ..record
        },
        token,
    ))
}

fn write_owner_only(destination: &Path, body: &[u8]) -> PlatformResult<()> {
    use std::io::Write as _;

    let parent = destination
        .parent()
        .ok_or_else(|| PlatformError::os("browser controller authority path has no parent"))?;
    std::fs::create_dir_all(parent).map_err(|error| {
        PlatformError::from_io("create browser controller authority directory", &error)
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700)).map_err(
            |error| PlatformError::from_io("secure browser controller authority directory", &error),
        )?;
        let temporary = parent.join(format!(
            ".admin-token.{}.{}.tmp",
            std::process::id(),
            TOKEN_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true).mode(0o600);
        let mut file = options.open(&temporary).map_err(|error| {
            PlatformError::from_io("create browser controller authority", &error)
        })?;
        file.write_all(body)
            .and_then(|()| file.sync_all())
            .map_err(|error| {
                PlatformError::from_io("write browser controller authority", &error)
            })?;
        std::fs::rename(&temporary, destination).map_err(|error| {
            PlatformError::from_io("publish browser controller authority", &error)
        })?;
    }
    #[cfg(windows)]
    {
        let temporary = parent.join(format!(
            ".admin-token.{}.{}.tmp",
            std::process::id(),
            TOKEN_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|error| {
                PlatformError::from_io("create browser controller authority", &error)
            })?;
        file.write_all(body)
            .and_then(|()| file.sync_all())
            .map_err(|error| {
                PlatformError::from_io("write browser controller authority", &error)
            })?;
        if destination.exists() {
            std::fs::remove_file(destination).map_err(|error| {
                PlatformError::from_io("replace browser controller authority", &error)
            })?;
        }
        std::fs::rename(&temporary, destination).map_err(|error| {
            PlatformError::from_io("publish browser controller authority", &error)
        })?;
    }
    Ok(())
}

static TOKEN_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[cfg(test)]
mod tests;
