//! The resiliency supervisor: dial → serve → reconnect, forever, with full-jitter
//! backoff, fast heartbeats, and a clean SIGINT/SIGTERM going-offline.
//!
//! This is the runtime heart of the FOREGROUND run model and the
//! headline resiliency pillar (§10.6). The supervisor:
//!
//! 1. **Dials** the control plane over NATS with the enrollment Account creds and
//!    sends a [`Hello`] (carrying the resume token so the control plane fences by
//!    epoch and recognizes a reconnect vs a fresh enrollment).
//! 2. **Claims one process generation** and subscribes to
//!    `agent.<ws>.<id>.connection.<instance>.rpc`. The exact process subject is
//!    the live routing authority: a cloned credential cannot share or steal its
//!    work. Each [`ControlRequest`] is dispatched to the [`Platform`] and the
//!    response is sent on the message's reply inbox.
//! 3. **Heartbeats** every 5s on the events subject with a metrics sample so the
//!    control plane can dead-detect a vanished agent (§10.6 cadence).
//! 4. On an **unexpected disconnect**, sleeps a full-jitter [`Backoff::standard`]
//!    delay (a ~30s FAST phase of ≤3s retries so a rolling-deploy blip recovers
//!    in seconds, then exponential up to a 10s cap for a prolonged outage)
//!    before reconnecting — NEVER a tight loop (the #1 outage cause). Expected
//!    NATS credential rotation prepares fresh sockets before retiring the old pair. A reconnect
//!    re-subscribes the RPC subject (a fresh subscription), which — together with
//!    the ~5s heartbeat on this same connection — is what restores the machine's
//!    `last_seen`/ping liveness the attach gate reads.
//! 5. On a **clean stop** (SIGINT/SIGTERM) sends a [`GoingOffline`] event and
//!    closes cleanly so the lease flips offline IMMEDIATELY (§23.0), rather than
//!    waiting on heartbeat dead-detection.
//!
//! Resiliency here covers TRANSIENT BLIPS WHILE RUNNING (wifi roam, sleep/wake,
//! NAT rebind). A deliberate stop is offline, not a blip (§23.0).

mod agent_update;
mod connection;
#[cfg(unix)]
mod handover;
mod lanes;
mod links;
mod liveness;
mod presence;
mod requests;
mod retired;
mod signals;

use crate::uploads::update_drain::UpdateDrain;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::stream::FuturesUnordered;
use futures::StreamExt as _;
use opengeni_agent_platform::Platform;
use opengeni_agent_proto::v1;
use thiserror::Error;
use tracing::{error, info, warn};

pub(crate) use self::connection::rejected_bearer_reconnect_command;
use self::connection::PreparedNats;
#[cfg(unix)]
pub use self::handover::{PendingHandover, UpdateHandover};
use self::lanes::FrameLanes;
use self::links::WorkspaceLink;
pub use self::links::{ComputeLink, SupervisorLink};
use self::presence::{housekeeping_loop, sampled_capacity, HOUSEKEEPING_TICK};
use self::requests::{ReplyJournal, ReplyScope, UploadActivity};
use self::retired::RetiredControl;
pub use self::signals::{ReconnectSignal, ShutdownSignal};
use crate::backoff::Backoff;
use crate::browser_bridge::BrowserBridgeInventory;
#[cfg(test)]
use crate::config::StoredCredentials;
use crate::dispatch::DispatchContext;
use crate::engine::Engine;

/// The default heartbeat cadence (§10.6: 5s ping — a pacing constant, rule P).
/// The control plane may later override it via the [`HelloAck`](v1::HelloAck)
/// (M-later); the connect path holds this cadence today.
const DEFAULT_HEARTBEAT: Duration = Duration::from_secs(5);

/// How long a refused machine waits before it presents the same credentials
/// once more. The control plane lets one agent process hold a machine's
/// connection, and keeps it for a process that vanished without saying goodbye
/// until 20 seconds after its last heartbeat. A new process started meanwhile
/// gets the same answer as a rejected login. Up to an eleventh is added at
/// random, so machines that restarted together do not all dial at once.
const REFUSED_RETRY_WAIT: Duration = Duration::from_secs(22);

/// Errors that abort the supervisor's *current connection* (it then backs off and
/// retries). Both variants are transient — a deliberate stop is a clean shutdown,
/// not an error.
#[derive(Debug, Error)]
pub enum SupervisorError {
    /// The NATS connection could not be established or was lost. Transient — the
    /// supervisor backs off and reconnects.
    #[error("nats connection error: {0}")]
    Connect(String),
    /// The control plane REJECTED the enrollment bearer at connect (the auth-callout
    /// responder denied it: a revoked/expired enrollment, or an unconfigured
    /// credential plane). A CLEAR, typed authentication failure — NOT a panic. It is
    /// still treated as a (slow) retry by the supervise loop because a re-enroll can
    /// rotate the bearer in place; the agent loudly logs the auth denial each attempt so the operator
    /// knows to re-enroll rather than wait on a transient blip.
    #[error("control plane rejected the enrollment bearer (re-enroll may be required): {0}")]
    Authentication(String),
}

/// A shared, atomically-updated epoch the dispatcher reads to fence stale ops.
/// The supervisor bumps it whenever the control plane assigns a new epoch (on
/// connect/resume), so an in-flight op resolved against an older generation is
/// rejected with [`ErrorCode::Fenced`](v1::ErrorCode::Fenced).
#[derive(Debug, Default)]
struct EpochCell(AtomicU32);

impl EpochCell {
    fn load(&self) -> u32 {
        self.0.load(Ordering::Acquire)
    }
    fn store(&self, epoch: u32) {
        self.0.store(epoch, Ordering::Release);
    }
}

/// The supervisor owns the platform, the shared op engine, the workspace
/// links, and a shutdown signal.
pub struct Supervisor<P: Platform> {
    engine: Arc<Engine>,
    #[cfg(test)]
    links: Vec<SupervisorLink<P>>,
    platform_type: std::marker::PhantomData<fn() -> P>,
    agent_version: String,
    binary_sha256: String,
    started: Instant,
    /// The latest metrics sample, refreshed by a background task so the
    /// heartbeat send never blocks the serve loop (the sampler's /proc/stat
    /// CPU delta blocks ~200ms — awaited inline it head-of-line-blocked every
    /// rpc arriving during a heartbeat, found live by harness scenario E3).
    metrics: Arc<std::sync::RwLock<v1::MetricsSample>>,
    /// Live attached-browser inventory shared by every workspace link.
    browser_bridge: Option<BrowserBridgeInventory>,
    /// Screen control is turned off on this computer (the desktop app's
    /// switch): every link reports no screen-control consent and no macOS
    /// permission states, and refuses computer-use input, whatever its
    /// enrollment says.
    screen_control_off: bool,
    /// Latched once a clean shutdown (SIGINT/SIGTERM) is requested.
    shutdown: ShutdownSignal,
    /// Asks every link to reconnect at once (a compute sandbox whose host lost
    /// its connections).
    reconnect: ReconnectSignal,
    /// [`REFUSED_RETRY_WAIT`], shortened by tests.
    refused_retry_wait: Duration,
    /// Process-global update admission fence + idempotency key. One binary backs
    /// every workspace link, so concurrent per-link updates cannot be independent.
    update_drain: Arc<UpdateDrain>,
    /// Upload requests being served and when the last one began or ended.
    upload_activity: Arc<UploadActivity>,
    /// Self-update steps under way: fetching and verifying a release, then
    /// swapping the binary and handing over. Waiting for idle is not one.
    update_steps: Arc<std::sync::atomic::AtomicUsize>,
    /// Keep exact-scope receipts even if a credential file temporarily disappears.
    /// Re-adding that same process subject must never re-admit an old delivery.
    reply_journals: std::sync::Mutex<HashMap<ReplyScope, ReplyJournal>>,
    /// Frame lanes for jobs continued across an in-place update.
    frame_lanes: Arc<std::sync::Mutex<FrameLanes>>,
    /// Set when running commands may be handed to the successor image of an
    /// in-place update instead of making the update wait for them.
    #[cfg(unix)]
    handover: Option<Arc<UpdateHandover>>,
}

impl<P: Platform + 'static> Supervisor<P> {
    /// Builds a supervisor over a platform + persisted credentials. The op
    /// engine's budgets and breakers are derived from a live host-capacity
    /// sample (LIMITS-DOCTRINE) against the default spool root; callers that
    /// know a better disk (the config dir) override it via
    /// [`with_spool_root`](Self::with_spool_root) BEFORE running.
    #[must_use]
    #[cfg(test)]
    pub fn new(
        platform: Arc<P>,
        creds: StoredCredentials,
        agent_version: impl Into<String>,
    ) -> Self {
        let connection_id = format!("{}-{}", creds.workspace_id, creds.agent_id);
        Self::new_links(
            &[SupervisorLink::new(connection_id, platform, creds)],
            agent_version,
        )
    }

    /// Builds one process-wide supervisor over every configured connection.
    /// Links share the operation engine, capacity sampling, and global shutdown;
    /// each retains independent transport, relay, reconnect, and credential state.
    #[must_use]
    #[cfg(test)]
    pub fn new_links(links: &[SupervisorLink<P>], agent_version: impl Into<String>) -> Self {
        Self::with_identity(
            links,
            agent_version,
            crate::build_identity::running_binary_sha256(None),
        )
    }

    /// Builds one process-wide supervisor over every configured connection of
    /// an agent keeping its state in `config_dir`. The engine spools to that
    /// disk (a real filesystem, unlike a tmpfs temp dir, which would spool
    /// "to disk" in RAM and defeat the budgets), and the running executable's
    /// digest is remembered there, so a start does not read the whole binary
    /// again ([`crate::build_identity`]).
    #[must_use]
    pub fn in_config_dir(
        links: &[SupervisorLink<P>],
        agent_version: impl Into<String>,
        config_dir: Option<&std::path::Path>,
    ) -> Self {
        let supervisor = Self::with_identity(
            links,
            agent_version,
            crate::build_identity::running_binary_sha256(config_dir),
        );
        match config_dir {
            Some(dir) => supervisor.with_spool_root(dir.join("spool")),
            None => supervisor,
        }
    }

    fn with_identity(
        links: &[SupervisorLink<P>],
        agent_version: impl Into<String>,
        binary_sha256: String,
    ) -> Self {
        let spool_key = links
            .first()
            .map_or("multi".to_string(), |link| link.connection_id.clone());
        let spool_root = std::env::temp_dir().join(format!("opengeni-runner-{spool_key}"));
        let capacity = sampled_capacity(&spool_root);
        let engine = Engine::new(spool_root, capacity);
        Self {
            engine,
            #[cfg(test)]
            links: links.to_vec(),
            platform_type: std::marker::PhantomData,
            agent_version: agent_version.into(),
            binary_sha256,
            started: Instant::now(),
            metrics: Arc::new(std::sync::RwLock::new(v1::MetricsSample::default())),
            browser_bridge: None,
            screen_control_off: false,
            shutdown: ShutdownSignal::default(),
            reconnect: ReconnectSignal::default(),
            refused_retry_wait: REFUSED_RETRY_WAIT,
            update_drain: Arc::new(UpdateDrain::default()),
            upload_activity: Arc::default(),
            update_steps: Arc::default(),
            reply_journals: std::sync::Mutex::new(HashMap::new()),
            frame_lanes: Arc::new(std::sync::Mutex::new(FrameLanes::default())),
            #[cfg(unix)]
            handover: None,
        }
    }

    /// Rebuilds the engine against an explicit spool root (the config dir's
    /// filesystem — a real disk, unlike a tmpfs temp dir). Call before
    /// [`run`](Self::run); jobs never span the swap.
    #[must_use]
    pub fn with_spool_root(mut self, spool_root: std::path::PathBuf) -> Self {
        let capacity = sampled_capacity(&spool_root);
        self.engine = Engine::new(spool_root, capacity);
        self
    }

    /// Advertise and heartbeat one process-wide attached-browser bridge across
    /// every configured workspace link.
    #[must_use]
    pub fn with_browser_bridge(mut self, browser_bridge: BrowserBridgeInventory) -> Self {
        self.browser_bridge = Some(browser_bridge);
        self
    }

    /// Screen control is turned off on this computer; see `screen_control_off`.
    #[must_use]
    pub fn with_screen_control_turned_off(mut self) -> Self {
        self.screen_control_off = true;
        self
    }

    /// All ingress transports share one process-wide accepted-work boundary.
    #[must_use]
    pub fn with_update_drain(mut self, update_drain: Arc<UpdateDrain>) -> Self {
        self.update_drain = update_drain;
        self
    }

    /// A handle that, when [`request`](ShutdownSignal::request)ed, drives a clean
    /// shutdown of the run loop. Wired to SIGINT/SIGTERM by [`crate::run`].
    #[must_use]
    pub fn shutdown_handle(&self) -> ShutdownSignal {
        self.shutdown.clone()
    }

    /// A handle that asks every link to drop its connection and dial again at
    /// once. Wired to `SIGUSR1` in compute mode.
    #[must_use]
    pub fn reconnect_handle(&self) -> ReconnectSignal {
        self.reconnect.clone()
    }

    /// How much host work is running or waiting to run: what the agent reports
    /// as in use in a compute sandbox. That is admitted engine work, every
    /// upload request being served, and accepted upload transactions while
    /// their clients keep sending within `silence` (a sleep between chunks
    /// would reconnect the agent and fence the transaction), plus a
    /// self-update's download and swap, so the sandbox does not sleep in the
    /// middle of one. An update waiting for idle counts for nothing more:
    /// whatever it waits for counts already, or does not keep a sandbox awake.
    pub fn work_in_progress(
        &self,
        silence: Duration,
    ) -> impl Fn() -> usize + Send + Sync + 'static {
        let engine = self.engine.clone();
        let drain = self.update_drain.clone();
        let uploads = self.upload_activity.clone();
        let update_steps = self.update_steps.clone();
        move || {
            let admission = engine.admission_snapshot();
            let accepted = drain.snapshot().map_or(0, |snapshot| snapshot.uploads);
            // A running command counts while it started or wrote output
            // within the silence limit. Busy but silent work (a long compile)
            // is kept awake by the host, which sees its CPU and IO.
            let heavy_running = admission
                .heavy_running
                .saturating_sub(engine.quiet_running(silence));
            admission.light_running
                + admission.light_queued
                + heavy_running
                + admission.heavy_queued
                + uploads.in_use_at(Instant::now(), accepted, silence)
                + update_steps.load(std::sync::atomic::Ordering::Relaxed)
        }
    }

    /// How many commands are running, quiet or not: what the agent reports a
    /// compute sandbox runs, so its host can tell a sandbox paused with
    /// commands still running (whose processes end if its VM ends without its
    /// memory saved) from one paused with nothing running.
    pub fn running_commands(&self) -> impl Fn() -> usize + Send + Sync + 'static {
        let engine = self.engine.clone();
        move || engine.running()
    }

    /// Records whether this agent's start followed a restart of its machine
    /// (see [`crate::boot`]), so a command it does not know of is answered as
    /// lost to that restart.
    pub fn set_machine_restarted(&self, restarted: bool) {
        self.engine.set_machine_restarted(restarted);
    }

    fn link_stop_requested(&self, link: &WorkspaceLink<P>) -> bool {
        self.shutdown.is_requested() || link.shutdown.is_requested()
    }

    /// Resolves once the process or this link is asked to stop, at once if
    /// either already was, so a stop that came while nothing waited (say,
    /// while a hello was being prepared) is still seen.
    async fn link_stop_notified(&self, link: &WorkspaceLink<P>) {
        tokio::select! {
            () = self.shutdown.requested() => {},
            () = link.shutdown.requested() => {},
        }
    }

    /// Runs the supervise loop until a clean shutdown is requested. Each iteration
    /// is one connection generation; on any connection error it backs off
    /// (full-jitter) and retries. A clean shutdown breaks the loop after sending
    /// [`GoingOffline`].
    ///
    /// # Errors
    ///
    /// Never returns an error in practice: every connection failure (transport drop
    /// or an auth denial) is handled internally by backing off + retrying, and a
    /// clean shutdown returns `Ok(())`. The `Result` is kept so a future
    /// non-recoverable condition can surface without a signature change.
    #[cfg(test)]
    pub async fn run(&self) -> Result<(), SupervisorError> {
        let (_keep_open, updates) = tokio::sync::watch::channel(self.links.clone());
        self.run_with_updates(updates).await
    }

    /// Runs the process while reconciling a live set of configured connections.
    /// Adding/removing a credential file starts/stops only that link; unaffected
    /// deployments, host work, and streams continue without a process restart.
    pub async fn run_with_updates(
        &self,
        mut updates: tokio::sync::watch::Receiver<Vec<SupervisorLink<P>>>,
    ) -> Result<(), SupervisorError> {
        // Engine housekeeping rides its own task for the run's lifetime:
        // registry GC + queue-wait expiry every tick, a fresh host-capacity
        // sample (budgets track the host) on the slower cadence.
        let housekeeping = tokio::spawn(housekeeping_loop(self.engine.clone()));
        // The metrics sampler refreshes the cached heartbeat sample off-loop
        // (the /proc/stat CPU delta blocks ~200ms — never on the serve path).
        let metrics_cache = self.metrics.clone();
        let metrics_task = tokio::spawn(async move {
            loop {
                if let Ok(sample) = tokio::task::spawn_blocking(crate::metrics::sample).await {
                    *metrics_cache.write().expect("metrics lock") = sample;
                }
                tokio::time::sleep(DEFAULT_HEARTBEAT).await;
            }
        });
        let mut desired: HashMap<String, SupervisorLink<P>> = updates
            .borrow()
            .iter()
            .cloned()
            .map(|link| (link.connection_id.clone(), link))
            .collect();
        let mut active: HashMap<String, Arc<WorkspaceLink<P>>> = HashMap::new();
        let mut removed_or_rescoped = HashSet::new();
        let mut serves = FuturesUnordered::new();
        for definition in desired.values().cloned() {
            let link = self.retain_reply_scope(WorkspaceLink::from_definition(definition));
            active.insert(link.connection_id.clone(), link.clone());
            serves.push(self.run_owned_link(link));
        }

        let mut updates_open = true;
        let mut reply_collection = tokio::time::interval(HOUSEKEEPING_TICK);
        loop {
            if self.shutdown.is_requested() {
                for link in active.values() {
                    link.shutdown.request();
                }
                while serves.next().await.is_some() {}
                break;
            }
            tokio::select! {
                _ = reply_collection.tick() => {
                    self.collect_replies();
                }
                () = self.shutdown.notified() => {
                    for link in active.values() {
                        link.shutdown.request();
                    }
                }
                changed = updates.changed(), if updates_open => {
                    if changed.is_err() {
                        updates_open = false;
                        continue;
                    }
                    let next: HashMap<String, SupervisorLink<P>> = updates
                        .borrow_and_update()
                        .iter()
                        .cloned()
                        .map(|link| (link.connection_id.clone(), link))
                        .collect();

                    for (id, link) in &active {
                        let same_scope = next.get(id).is_some_and(|candidate| {
                            link.same_frame_scope(candidate)
                        });
                        if !same_scope {
                            // Removal or an authority change is not a credential
                            // refresh, even if the same name later reappears.
                            removed_or_rescoped.insert(id.clone());
                        }
                        let unchanged = same_scope && next.get(id).is_some_and(|candidate| {
                            link.refresh_credentials(candidate)
                        });
                        if !unchanged {
                            link.reconfiguring.store(same_scope && !removed_or_rescoped.contains(id), Ordering::Release);
                            link.shutdown.request();
                        }
                    }
                    desired = next;
                    for (id, definition) in &desired {
                        if !active.contains_key(id) {
                            let link = self.retain_reply_scope(WorkspaceLink::from_definition(definition.clone()));
                            active.insert(id.clone(), link.clone());
                            serves.push(self.run_owned_link(link));
                        }
                    }
                }
                finished = serves.next(), if !serves.is_empty() => {
                    if let Some(id) = finished {
                        let previous = active.remove(&id);
                        let may_reuse = !removed_or_rescoped.remove(&id);
                        if let Some(definition) = desired.get(&id).cloned() {
                            let link = self.retain_reply_scope(match (previous.as_deref(), may_reuse) {
                                (Some(previous), true) =>
                                    WorkspaceLink::replacing_definition(definition, previous),
                                _ => WorkspaceLink::from_definition(definition),
                            });
                            active.insert(id.clone(), link.clone());
                            serves.push(self.run_owned_link(link));
                        }
                    }
                }
            }
        }
        housekeeping.abort();
        metrics_task.abort();
        Ok(())
    }

    async fn run_owned_link(&self, link: Arc<WorkspaceLink<P>>) -> String {
        let id = link.connection_id.clone();
        // Poll the sampler alongside the connection lifecycle, without spawning
        // orphan tasks. Dropping this branch stops future probes when the link ends.
        tokio::select! {
            () = self.run_link(&link) => {},
            () = self.refresh_desktop_status(&link) => {},
        }
        id
    }

    async fn refresh_desktop_status(&self, link: &WorkspaceLink<P>) {
        loop {
            let capabilities = self.capabilities(link).await;
            *link.desktop_status.write().expect("desktop status lock") = Some(v1::DesktopStatus {
                available: capabilities.desktop,
                unavailable_reason: capabilities.desktop_unavailable_reason,
                mac_permissions: capabilities.mac_permissions,
            });
            tokio::time::sleep(DEFAULT_HEARTBEAT).await;
        }
    }

    /// Serves one workspace link until a clean shutdown is requested. Sockets
    /// retired by a planned swap finish answering beside their successor; what
    /// is left of them closes when the link stops.
    async fn run_link(&self, link: &WorkspaceLink<P>) {
        let (retire, retired) = tokio::sync::mpsc::unbounded_channel();
        tokio::select! {
            () = self.serve_link(link, &retire) => {},
            () = self.finish_retired(link, retired) => {},
        }
    }

    /// Runs one link's dial → serve → reconnect loop.
    async fn serve_link(
        &self,
        link: &WorkspaceLink<P>,
        retired: &tokio::sync::mpsc::UnboundedSender<RetiredControl>,
    ) {
        if link.authentication_state.is_some() {
            // Keep the frame/reply scope alive. Returning would make the outer
            // reconciler respawn this same rejected link in a tight loop.
            self.link_stop_notified(link).await;
            info!(connection_id = %link.connection_id, "paused connection stopped or updated");
            return;
        }
        let mut redials = Redials {
            backoff: Backoff::standard(),
            refused: None,
        };
        let mut reconnect = self.reconnect.subscribe();
        let mut credentials = link.nats_bearer.subscribe();
        let mut prepared: Option<Box<PreparedNats>> = None;
        info!(
            connection_id = %link.connection_id,
            agent_id = %link.creds.agent_id,
            subject = %link.rpc_subject(),
            "agent supervisor starting (foreground run model)"
        );

        loop {
            // A shutdown requested before a connection or between connections (e.g.
            // during the previous backoff sleep) has no live client to announce on,
            // so exit promptly. This is checked at the loop top — NOT raced against
            // `serve_one_connection` — because a `notified()` branch here would win
            // the biased select and return BEFORE `serve_connection_generation`
            // could publish going-offline, which is exactly the bug this fixes. The
            // shutdown is now owned by whichever phase holds the live client.
            if self.link_stop_requested(link) {
                if let Some(prepared) = prepared {
                    self.announce_going_offline(link, &prepared.control.client)
                        .await;
                }
                info!("clean shutdown requested before/between connections");
                return;
            }

            // The dial that follows answers every reconnect asked for so far.
            reconnect.mark_unchanged();
            credentials.mark_unchanged();
            match self
                .serve_one_connection(link, &mut redials, &mut reconnect, prepared.take(), retired)
                .await
            {
                ConnectionOutcome::CleanShutdown => return,
                ConnectionOutcome::AuthenticationRejected(bearer) => {
                    // Renewal may have completed while this dial was rejected.
                    // Never suspend a newer bearer or wait for another file edit.
                    if *credentials.borrow() != bearer {
                        continue;
                    }
                    let resumed = if redials.refused.as_ref() == Some(&bearer) {
                        self.pause_until_renewed(
                            link,
                            &bearer,
                            &mut credentials,
                            &mut redials.backoff,
                        )
                        .await
                    } else {
                        redials.refused = Some(bearer);
                        self.wait_for_previous_process(link, &mut credentials).await
                    };
                    if !resumed {
                        return;
                    }
                }
                ConnectionOutcome::CredentialRotation => {
                    info!(
                        connection_id = %link.connection_id,
                        "NATS user credential rotated; reconnecting immediately"
                    );
                }
                ConnectionOutcome::RotateTo { next, .. } => {
                    info!(connection_id = %link.connection_id, "rotating NATS sockets before credential expiry");
                    prepared = Some(next);
                }
                ConnectionOutcome::Reconnect => {
                    info!(
                        connection_id = %link.connection_id,
                        "reconnecting at once, as asked"
                    );
                }
                ConnectionOutcome::Disconnected(reason) => {
                    let delay = redials.backoff.next_delay();
                    warn!(
                        connection_id = %link.connection_id,
                        attempt = redials.backoff.attempt(),
                        delay_ms = millis_u64(delay),
                        reason = %reason,
                        "connection lost; backing off before reconnect"
                    );
                    // Sleep the jittered delay, but wake early on shutdown. There is
                    // no live client during the sleep, so waking straight to the
                    // return (no announce) is correct; the loop-top check re-confirms.
                    tokio::select! {
                        biased;
                        () = self.link_stop_notified(link) => return,
                        Ok(()) = reconnect.changed() => {}
                        () = tokio::time::sleep(delay) => {}
                    }
                }
            }
        }
    }

    /// Waits until the server has given up on a process that held this machine's
    /// connection and vanished, or until new credentials arrive. False when the
    /// link stops first.
    async fn wait_for_previous_process(
        &self,
        link: &WorkspaceLink<P>,
        credentials: &mut tokio::sync::watch::Receiver<String>,
    ) -> bool {
        let wait = self.refused_retry_wait;
        let delay = wait + wait.mul_f64(rand::random::<f64>() / 11.0);
        warn!(
            connection_id = %link.connection_id,
            delay_ms = millis_u64(delay),
            "control plane refused this connection; a previous agent process may still hold it, so trying once more"
        );
        tokio::select! {
            () = self.link_stop_notified(link) => false,
            Ok(()) = credentials.changed() => true,
            () = tokio::time::sleep(delay) => true,
        }
    }

    /// Records that the control plane rejected `bearer`, and dials no more until
    /// new credentials arrive. False when the link stops first.
    async fn pause_until_renewed(
        &self,
        link: &WorkspaceLink<P>,
        bearer: &str,
        credentials: &mut tokio::sync::watch::Receiver<String>,
        backoff: &mut Backoff,
    ) -> bool {
        // Renewal runs independently and the file watcher adopts fresh
        // credentials. Explicit reconnect is recovery only when the existing
        // grant/key cannot authorize automatic renewal.
        let reconnect_command =
            rejected_bearer_reconnect_command(link.api_url.as_deref(), &link.creds.workspace_id);
        error!(
            connection_id = %link.connection_id,
            "control plane rejected this connection's credentials; transport retries paused pending renewal. Inspect `opengeni-agent connections`; if reconnect is required, use `{reconnect_command}`"
        );
        // The file watcher adopts recovery state and later renewed credentials
        // without discarding retained work. If the disk is temporarily
        // unwritable, retry only that local write, never the rejected network
        // credential.
        while let Err(error) =
            crate::credential_renewal::record_authentication_rejection(&link.connection_id, bearer)
        {
            warn!(connection_id = %link.connection_id, %error,
                "could not persist authentication recovery; transport retries remain paused");
            tokio::select! {
                () = self.link_stop_notified(link) => return false,
                () = tokio::time::sleep(backoff.next_delay()) => {}
            }
        }
        tokio::select! {
            () = self.link_stop_notified(link) => false,
            Ok(()) = credentials.changed() => true,
        }
    }

    fn handover_enabled(&self) -> bool {
        #[cfg(unix)]
        {
            self.handover.is_some()
        }
        #[cfg(not(unix))]
        {
            false
        }
    }

    /// Builds the dispatch context snapshot for a request. `max_reply_bytes` is the
    /// connection's NEGOTIATED max payload (from `server_info()`), threaded so an op
    /// that produces a large reply (the screenshot) can fit it under the budget
    /// agent-side rather than emit an un-publishable reply the caller waits out.
    fn ctx(&self, link: &WorkspaceLink<P>, max_reply_bytes: usize) -> DispatchContext {
        DispatchContext {
            agent_id: link.creds.agent_id.clone(),
            epoch: link.epoch.load(),
            started: self.started,
            // The computer-use input consent gate reads the SAME enrollment grant
            // the relay pump's `allow_input` uses.
            consented_screen_control: link.creds.consented_screen_control
                && !self.screen_control_off,
            max_reply_bytes,
        }
    }
}

/// What a link remembers about its failed dials until one connects.
struct Redials {
    backoff: Backoff,
    /// The refused bearer that has had its one extra try.
    refused: Option<String>,
}

impl Redials {
    /// Starts afresh after a connection that worked.
    fn reset(&mut self) {
        self.backoff.reset();
        self.refused = None;
    }
}

/// The outcome of one connection generation.
enum ConnectionOutcome {
    /// Stop transport attempts until the connection store resolves authority.
    AuthenticationRejected(String),
    /// The connection dropped (transient); the supervisor backs off + reconnects.
    Disconnected(String),
    /// An older server expired the NATS user credential. Reconnect immediately.
    CredentialRotation,
    /// A proactive rotation already authenticated and subscribed its successor.
    /// The replaced pair works until `expires_at`.
    RotateTo {
        next: Box<PreparedNats>,
        expires_at: tokio::time::Instant,
    },
    /// A reconnect was asked for ([`ReconnectSignal`]): dial again at once.
    Reconnect,
    /// A clean shutdown was requested; the run loop should exit.
    CleanShutdown,
}

impl ConnectionOutcome {
    fn reason(&self) -> &'static str {
        match self {
            Self::CleanShutdown => "shutdown",
            Self::CredentialRotation | Self::RotateTo { .. } => "credential_rotation",
            Self::Reconnect => "reconnect",
            Self::AuthenticationRejected(_) => "authentication_rejected",
            Self::Disconnected(_) => "disconnect",
        }
    }
}

/// Milliseconds in a [`Duration`], saturated into a `u64` for the wire/log
/// fields (an absurdly long span can never overflow or panic).
fn millis_u64(d: Duration) -> u64 {
    u64::try_from(d.as_millis()).unwrap_or(u64::MAX)
}

/// The host name, falling back to `"unknown"` if it cannot be read. Shared with
/// the enrollment path (the machine-name default) via `pub(crate)`.
pub(crate) fn hostname_or_default() -> String {
    hostname::get().map_or_else(
        |_| "unknown".to_string(),
        |h| h.to_string_lossy().into_owned(),
    )
}

#[cfg(test)]
mod tests;
