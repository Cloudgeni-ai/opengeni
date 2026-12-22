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

use crate::uploads::update_drain::{UpdateDrain, UpdateReservation, WorkReservation};

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::stream::FuturesUnordered;
use futures::StreamExt as _;
use opengeni_agent_engine::admission::JobClass;
use opengeni_agent_platform::Platform;
use opengeni_agent_proto::v1::{
    self, agent_event::Event, AgentEvent, ControlRequest, ControlResponse, GoingOffline,
    GoingOfflineReason, Heartbeat, Hello,
};
use opengeni_agent_stream::RelayCredential;
use prost::Message as _;
use thiserror::Error;
use tokio::sync::Notify;
use tokio::task::JoinSet;
use tracing::{debug, error, info, warn};

use crate::backoff::Backoff;
use crate::browser_bridge::BrowserBridgeInventory;
use crate::config::StoredCredentials;
use crate::credential_renewal::{renew_now, RenewNowError};
use crate::dispatch::{self, DispatchContext};
use crate::engine::Engine;

/// The default heartbeat cadence (§10.6: 5s ping — a pacing constant, rule P).
/// The control plane may later override it via the [`HelloAck`](v1::HelloAck)
/// (M-later); the connect path holds this cadence today.
const DEFAULT_HEARTBEAT: Duration = Duration::from_secs(5);
/// NATS reports the remaining lifetime of the user JWT on the connected socket.
const NATS_USER_INFO: &str = "$SYS.REQ.USER.INFO";
const NATS_ROTATION_MARGIN: Duration = Duration::from_secs(30);
/// How long a stop waits for the server to confirm it has the going-offline
/// event before the connection closes anyway.
const GOING_OFFLINE_CONFIRMATION: Duration = Duration::from_secs(2);
/// Engine housekeeping cadence (registry GC + queue-wait expiry) — pacing.
const HOUSEKEEPING_TICK: Duration = Duration::from_secs(30);
/// Host-capacity resample cadence (budgets track the host over time) — pacing.
const CAPACITY_RESAMPLE: Duration = Duration::from_secs(60);
/// How often an accepted update re-attempts its idle proof while the host is
/// busy. Each attempt is a few local checks and, when otherwise idle, one
/// short controller fence — pacing.
#[cfg(not(test))]
const UPDATE_IDLE_RECHECK: Duration = Duration::from_secs(10);
#[cfg(test)]
const UPDATE_IDLE_RECHECK: Duration = Duration::from_millis(20);
/// Op frames queued toward the bulk publisher. A pipe diameter, not a limit:
/// a full channel refuses the frame without blocking the pump, which keeps it
/// and sends it once the channel drains. Frames are never dropped for want of
/// room: a replay of a retained backlog is far wider than the channel, and a
/// frame dropped from its tail is one the consumer cannot notice is missing.
const BULK_CHANNEL_DEPTH: usize = 1024;

/// The current generation's bulk frame channel: (subject, encoded OpFrame)
/// pairs toward the bulk publisher task. `None` between generations.
type BulkLane = Arc<std::sync::RwLock<Option<tokio::sync::mpsc::Sender<(String, Vec<u8>)>>>>;

/// The current generation's control connection. `None` between generations.
///
/// Work that outlives the generation that started it reports through this,
/// not through the connection it was started on: a generation lasts only as
/// long as its broker credential (minutes), and its connection is closed when
/// it ends, so anything published on it later is lost.
type ControlLane = Arc<std::sync::RwLock<Option<async_nats::Client>>>;

/// Binds a generation's control connection to its link's lane while it serves.
struct ServingControl<'a>(&'a ControlLane);

impl<'a> ServingControl<'a> {
    fn bind(lane: &'a ControlLane, client: &async_nats::Client) -> Self {
        *lane.write().expect("control lane lock") = Some(client.clone());
        Self(lane)
    }
}

impl Drop for ServingControl<'_> {
    fn drop(&mut self) {
        *self.0.write().expect("control lane lock") = None;
    }
}

/// Where a self-update reports its progress: the link's current control
/// connection, or the one its request arrived on while there is none yet.
struct UpdateReporter {
    lane: ControlLane,
    requested_on: async_nats::Client,
}

impl UpdateReporter {
    fn client(&self) -> async_nats::Client {
        self.lane
            .read()
            .expect("control lane lock")
            .clone()
            .unwrap_or_else(|| self.requested_on.clone())
    }
}

/// Keeps a compute link's relay credential current with what its host sends
/// on [`crate::compute::RELAY_SUBJECT`], for as long as the generation lasts.
/// The host sends the latest credential on each subscription, so a new
/// generation starts with one.
async fn follow_relay_credential(
    mut subscription: async_nats::Subscriber,
    credential: RelayCredential,
) {
    while let Some(message) = subscription.next().await {
        match crate::compute::parse_relay_credential(&message.payload) {
            Ok(endpoint) => {
                debug!(expires_at_ms = ?endpoint.expires_at_ms, "relay credential from the host");
                credential.set(endpoint);
            }
            Err(error) => warn!(%error, "ignoring a relay credential the host sent"),
        }
    }
}

/// A compute agent's relay credential comes from its host, on a subject only
/// the host answers: follow it for the generation on `client`.
async fn follow_compute_relay(
    compute: Option<&ComputeLink>,
    client: &async_nats::Client,
) -> Result<Option<AbortOnDrop>, ConnectionOutcome> {
    let Some(compute) = compute else {
        return Ok(None);
    };
    let subscription = client
        .subscribe(crate::compute::RELAY_SUBJECT)
        .await
        .map_err(|e| {
            ConnectionOutcome::Disconnected(format!("relay credential subscribe failed: {e}"))
        })?;
    Ok(Some(AbortOnDrop(tokio::spawn(follow_relay_credential(
        subscription,
        compute.relay.clone(),
    )))))
}

/// Publishes op frames, in order, on a generation's bulk connection.
///
/// Only output frames ride this lane. A command's completion notice and the
/// connection's operation inventory are a few bytes each and go on the
/// control connection (see [`report_retained_events`] and
/// [`control_event_sink`]): behind this FIFO they would wait for every frame
/// already queued, which on a slow uplink is minutes of output.
async fn publish_bulk_lane(
    engine: Arc<Engine>,
    client: async_nats::Client,
    mut receiver: tokio::sync::mpsc::Receiver<(String, Vec<u8>)>,
    transport_lost: TransportLossSignal,
) {
    while let Some((subject, bytes)) = receiver.recv().await {
        if let Err(error) = client.publish(subject, bytes.into()).await {
            engine.note_frame_dropped();
            warn!(%error, "op frame publish failed (replay heals)");
            transport_lost.request(TransportLossKind::Disconnected);
            return;
        }
    }
}

/// Reports what this connection still owes Opengeni, on `client`: every
/// completion Opengeni has not acknowledged, and the connection's inventory
/// until every page is answered (and again while completed output goes
/// unreleased: Opengeni names the ops to end and collects what it has not
/// stored, inventory.rs). The runner starts every such exchange.
///
/// Called on the control connection at each heartbeat, the first one right
/// after a connection is established, so a lost or unacknowledged notice is
/// repeated within one heartbeat whatever the bulk lane carries.
async fn report_retained_events(
    engine: &Engine,
    client: &async_nats::Client,
    scope: &str,
    subject: &str,
) -> Result<(), async_nats::PublishError> {
    for (op_id, exit) in engine.retained_completions(scope) {
        let event = crate::ops::completion_event(op_id, &exit);
        client
            .publish(subject.to_string(), event.encode_to_vec().into())
            .await?;
    }
    for page in engine.inventory_pages(scope) {
        let event = crate::ops::inventory_event(page);
        client
            .publish(subject.to_string(), event.encode_to_vec().into())
            .await?;
    }
    Ok(())
}

/// Builds a sink that publishes an agent event on a link's current control
/// connection: the immediate completion notice of an op. Between generations
/// there is none and the notice is not sent; the retained completion is
/// reported by the next generation's first heartbeat
/// ([`report_retained_events`]).
fn control_event_sink(lane: ControlLane, subject: String) -> crate::ops::FrameSink {
    Arc::new(move |bytes: Vec<u8>| {
        let Some(client) = lane.read().expect("control lane lock").clone() else {
            debug!("no control connection; the completion is reported on the next heartbeat");
            return crate::job::Delivery::Taken;
        };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            debug!("no runtime for the completion notice; it is reported on the next heartbeat");
            return crate::job::Delivery::Taken;
        };
        let subject = subject.clone();
        runtime.spawn(async move {
            if let Err(error) = client.publish(subject, bytes.into()).await {
                debug!(%error, "completion notice not sent; it is reported on the next heartbeat");
            }
        });
        crate::job::Delivery::Taken
    })
}

/// A link's frame scope: its connection and process subject prefix.
type LaneKey = (String, String);

/// Where the frames of jobs continued after an in-place update go.
#[derive(Default)]
struct FrameLanes {
    /// The lane of every link created so far, by frame scope.
    links: HashMap<LaneKey, BulkLane>,
    /// Lanes of adopted jobs whose link does not exist yet; the first link
    /// created for that exact scope takes it.
    adopted: HashMap<LaneKey, BulkLane>,
}

impl FrameLanes {
    #[cfg_attr(not(unix), allow(dead_code))]
    fn lane_for(&mut self, key: LaneKey) -> BulkLane {
        if let Some(lane) = self.links.get(&key) {
            return lane.clone();
        }
        self.adopted
            .entry(key)
            .or_insert_with(|| Arc::new(std::sync::RwLock::new(None)))
            .clone()
    }
}

/// Builds the frame sink of one op on a link's bulk lane.
fn bulk_frame_sink(lane: BulkLane, subject: String, engine: Arc<Engine>) -> crate::ops::FrameSink {
    Arc::new(move |bytes: Vec<u8>| {
        use tokio::sync::mpsc::error::TrySendError;
        if let Some(tx) = lane.read().expect("bulk lock").as_ref() {
            match tx.try_send((subject.clone(), bytes)) {
                Ok(()) => return crate::job::Delivery::Taken,
                // Full: the pump keeps the frame and sends it once this
                // generation's channel has room (or has closed).
                Err(TrySendError::Full(_)) => {
                    let tx = tx.clone();
                    return crate::job::Delivery::Full(Box::pin(async move {
                        let _ = tx.reserve().await;
                    }));
                }
                Err(TrySendError::Closed(_)) => {}
            }
        }
        // No connection: the frame is gone with it. The consumer re-attaches
        // after the reconnect and its replay carries it. RECORDED: a rising
        // counter means the bulk lane is down.
        engine.note_frame_dropped();
        debug!("bulk lane closed; op frame dropped (replay heals)");
        crate::job::Delivery::Taken
    })
}

/// How long a verified update keeps asking running jobs to hand themselves
/// over before giving up for this attempt. Refusals are transient (a job
/// already being killed, a pipe hiccup).
#[cfg(unix)]
const HANDOVER_ATTEMPTS: Duration = Duration::from_secs(60);
#[cfg(unix)]
const HANDOVER_RETRY: Duration = Duration::from_millis(250);

/// Continuing running commands across an in-place update (unix): where the
/// manifest goes and what the successor image keeps.
#[cfg(unix)]
pub struct UpdateHandover {
    manifest: std::path::PathBuf,
    connection_instance_id: String,
    pending: std::sync::Mutex<Option<PendingHandover>>,
}

/// A written handover the process must carry into its successor image.
#[cfg(unix)]
#[derive(Debug)]
pub struct PendingHandover {
    /// Value for [`crate::handover::HANDOVER_ENV`].
    pub env_value: String,
    /// The carried processes; their descriptors must survive `exec`.
    pub execs: Vec<opengeni_agent_platform::ExecHandover>,
}

#[cfg(unix)]
impl UpdateHandover {
    fn is_pending(&self) -> bool {
        self.pending.lock().expect("pending handover").is_some()
    }
}

/// Continues handed-over jobs in this process image, each publishing on its
/// link's lane. A job whose process cannot be adopted ends as a typed failure.
#[cfg(unix)]
fn adopt_ops<P: Platform>(
    engine: &Arc<Engine>,
    platform: &P,
    lanes: &std::sync::Mutex<FrameLanes>,
    update_drain: &Arc<UpdateDrain>,
    ops: Vec<crate::engine::HandedOverOp>,
) {
    for op in ops {
        let suffix = format!(".op.{}", op.tag.request_id);
        let prefix = op
            .tag
            .subject
            .strip_suffix(&suffix)
            .unwrap_or(&op.tag.subject)
            .to_string();
        let lane = lanes
            .lock()
            .expect("frame lanes")
            .lane_for((op.tag.scope.clone(), prefix.clone()));
        // Its link's heartbeat reports the completion on the control
        // connection (report_retained_events); the link may not exist yet.
        let on_exit = crate::ops::completion_publisher(None, op.tag.request_id.clone());
        let sink = bulk_frame_sink(lane, op.tag.subject.clone(), engine.clone());
        let emit = crate::ops::frame_publisher(sink, op.tag.request_id.clone());
        let reservation = update_drain.reserve_adopted_work();
        if let Some(reservation) = &reservation {
            reservation.describe(format!("adopted exec request {}", op.tag.request_id));
        }
        opengeni_agent_platform::with_work_reservation_sync(reservation, || {
            let child = match op.job.exec.as_ref() {
                None => Ok(None),
                Some(exec) => platform.adopt_exec(exec).map(Some).map_err(|error| {
                    // A failed native-handle claim is not physical exit proof.
                    // Do not erase that uncertainty when the typed job fails.
                    if let Some(reservation) = opengeni_agent_platform::current_work_reservation() {
                        reservation
                            .mark_unsettled(format!("native process adoption failed: {error}"));
                    }
                    format!("could not adopt the command's process: {error}")
                }),
            };
            info!(op = %op.tag.request_id, running = op.job.exec.is_some(), "continuing a handed-over command");
            engine.adopt_job(
                op,
                child,
                emit,
                |exit| crate::ops::wire_exit(exit).encode_to_vec(),
                on_exit,
            );
        });
    }
}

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

/// Heuristically classify a NATS connect error as an AUTHENTICATION denial (the
/// callout rejected the bearer) vs a generic transport disconnect. async-nats
/// surfaces both denials and handshake timeouts using "authorization" or
/// "authentication". A timeout does not establish a credential rejection, so
/// exclude it before recognizing denial messages.
fn is_authentication_error(err: &async_nats::ConnectError) -> bool {
    message_is_authentication_denial(&err.to_string())
}

/// The string predicate behind [`is_authentication_error`], split out so it is
/// unit-testable without constructing an `async_nats::ConnectError`.
fn message_is_authentication_denial(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    if lower.contains("timeout") || lower.contains("timed out") {
        return false;
    }
    lower.contains("authorization")
        || lower.contains("authentication")
        || lower.contains("auth violation")
}

/// Build the exact refresh command for a rejected durable enrollment bearer.
/// Persisted connection metadata predates strict URL validation, so unexpected
/// shell metacharacters are replaced by a visible placeholder instead of being
/// reflected into copy/pasteable operator guidance.
pub(crate) fn rejected_bearer_reconnect_command(
    api_url: Option<&str>,
    workspace_id: &str,
) -> String {
    fn safe_argument(value: &str) -> bool {
        !value.is_empty()
            && value.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'/' | b'.' | b'_' | b'-')
            })
    }

    let api_url = api_url.unwrap_or(crate::DEFAULT_API_URL);
    let api_url = if safe_argument(api_url) {
        api_url
    } else {
        "<api-url>"
    };
    let workspace_id = if safe_argument(workspace_id) {
        workspace_id
    } else {
        "<workspace-id>"
    };
    format!("opengeni-agent connect --force --api-url {api_url} --workspace-id {workspace_id}")
}

/// Control planes issue expiring user JWTs to bound revoked access. Distinguish
/// their expected expiry from unrelated transport failures.
fn message_is_expected_credential_rotation(message: &str) -> bool {
    message
        .to_ascii_lowercase()
        .contains("user authentication expired")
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

/// Starts replacing the process after a verified self-update was applied.
/// A stop requested meanwhile wins; the applied update then runs at the next
/// start.
fn start_verified_update(shutdown: &ShutdownSignal) -> bool {
    let started = shutdown.request_update();
    if !started {
        warn!("a stop was already requested; stopping instead of starting the update");
    }
    started
}

/// A LEVEL-triggered clean-shutdown signal shared between the signal handler and
/// the supervise loop.
///
/// A bare [`Notify`] is edge-triggered: `notify_waiters()` wakes only the waiters
/// registered *at that instant* and stores no permit, so a stop signal that lands
/// while the loop is between `.notified()` registrations — mid-connect, mid-hello,
/// or in the sync gap before a select re-arms — is lost, and the agent never stops
/// (or, worse, the loser of a race exits WITHOUT announcing going-offline). This
/// pairs the notify with a latched flag: every wait registers before checking the
/// flag, so a request is never missed. Callers can also check
/// [`is_requested`](Self::is_requested) at decision points to prioritize the
/// clean-shutdown path, which publishes [`GoingOffline`] while a client is live
/// (§23.0).
#[derive(Clone, Default)]
pub struct ShutdownSignal {
    requested: Arc<AtomicBool>,
    reason: Arc<AtomicU8>,
    notify: Arc<Notify>,
}

/// No shutdown requested.
const SHUTDOWN_NONE: u8 = 0;
/// A stop: the process exits.
const SHUTDOWN_STOP: u8 = 1;
/// A sealed process replacement (a verified self-update, or a restart past
/// its handover decision): a later stop no longer changes it.
const SHUTDOWN_UPDATE: u8 = 2;
/// A restart onto the installed binary that was asked for by hand: a stop
/// that arrives before it is sealed turns it back into a stop.
const SHUTDOWN_RESTART: u8 = 3;
/// A restart asked for by hand, sealed like [`SHUTDOWN_UPDATE`].
const SHUTDOWN_RESTART_SEALED: u8 = 4;

impl ShutdownSignal {
    /// Requests a clean shutdown: latch the flag FIRST (so any subsequent
    /// [`is_requested`](Self::is_requested) sees it), then wake current waiters.
    /// It overrides a restart that is not sealed yet, never an update.
    pub fn request(&self) {
        self.transition(&[SHUTDOWN_NONE, SHUTDOWN_RESTART], SHUTDOWN_STOP);
        self.wake();
    }

    /// Requests a verified self-update's process replacement. A stop already
    /// requested wins: this returns `false` and the process stops instead.
    pub fn request_update(&self) -> bool {
        if self.transition(&[SHUTDOWN_NONE, SHUTDOWN_RESTART], SHUTDOWN_UPDATE) {
            self.wake();
        }
        self.is_update()
    }

    /// Requests a restart onto the installed binary, asked for by hand. A stop
    /// already requested wins (`false`), and a stop requested before
    /// [`seal_update`](Self::seal_update) still does.
    pub fn request_restart(&self) -> bool {
        if self
            .reason
            .compare_exchange(
                SHUTDOWN_NONE,
                SHUTDOWN_RESTART,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
        {
            self.wake();
        }
        self.is_update()
    }

    /// Commits a pending restart, from the point where running work is handed
    /// to the successor: a later stop no longer changes it. Returns whether
    /// the process is being replaced.
    pub fn seal_update(&self) -> bool {
        let _ = self.reason.compare_exchange(
            SHUTDOWN_RESTART,
            SHUTDOWN_RESTART_SEALED,
            Ordering::AcqRel,
            Ordering::Acquire,
        );
        self.is_update()
    }

    /// Whether the replacement is a restart asked for by hand rather than a
    /// verified self-update.
    #[must_use]
    pub fn is_manual_restart(&self) -> bool {
        matches!(
            self.reason.load(Ordering::Acquire),
            SHUTDOWN_RESTART | SHUTDOWN_RESTART_SEALED
        )
    }

    /// Whether the process is to be replaced rather than stopped.
    #[must_use]
    pub fn is_update(&self) -> bool {
        matches!(
            self.reason.load(Ordering::Acquire),
            SHUTDOWN_UPDATE | SHUTDOWN_RESTART | SHUTDOWN_RESTART_SEALED
        )
    }

    /// Moves the reason to `to` if it is one of `from`; whether it did.
    fn transition(&self, from: &[u8], to: u8) -> bool {
        let mut current = self.reason.load(Ordering::Acquire);
        while from.contains(&current) {
            match self
                .reason
                .compare_exchange(current, to, Ordering::AcqRel, Ordering::Acquire)
            {
                Ok(_) => return true,
                Err(actual) => current = actual,
            }
        }
        false
    }

    fn wake(&self) {
        self.requested.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    /// Whether a clean shutdown has been requested (level-triggered — true forever
    /// once requested, regardless of waiter timing).
    #[must_use]
    pub fn is_requested(&self) -> bool {
        self.requested.load(Ordering::Acquire)
    }

    /// Resolves once shutdown is requested, including before the first poll.
    pub async fn notified(&self) {
        self.requested().await;
    }

    /// Resolves once a shutdown is requested, at once if one already was.
    /// The waiter is registered before the flag is read, so a request racing
    /// this call is never missed. [`notified`](Self::notified) shares this path.
    pub async fn requested(&self) {
        let mut notified = std::pin::pin!(self.notify.notified());
        notified.as_mut().enable();
        if self.is_requested() {
            return;
        }
        notified.await;
    }
}

/// Why the current NATS connection generation ended.
///
/// Expiry from an older control plane outranks a subsequent generic
/// `Disconnected` event so mixed-version rollout does not add outage backoff.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
enum TransportLossKind {
    Disconnected = 1,
    CredentialRotation = 2,
}

/// Asks every link to drop its connection and dial again at once, without
/// the back-off it uses for an outage. An agent in a compute sandbox gets this
/// when its host has no stream for its connections, after a move, a recovery
/// on another host or a restart of the host agent: its connections went with
/// the host that carried them, and the host answers at once. A request that
/// arrives while a link is dialing is kept, so that link redials once more
/// after it connects.
#[derive(Clone)]
pub struct ReconnectSignal {
    generation: Arc<tokio::sync::watch::Sender<u64>>,
}

impl Default for ReconnectSignal {
    fn default() -> Self {
        let (generation, _) = tokio::sync::watch::channel(0);
        Self {
            generation: Arc::new(generation),
        }
    }
}

impl ReconnectSignal {
    /// Asks every link to reconnect now.
    pub fn request(&self) {
        self.generation
            .send_modify(|generation| *generation = generation.wrapping_add(1));
    }

    pub(crate) fn subscribe(&self) -> tokio::sync::watch::Receiver<u64> {
        self.generation.subscribe()
    }
}

/// What a link needs when the agent runs in a compute sandbox (see
/// [`crate::compute`]): it dials its host with no credential, and the relay
/// credential arrives from the host on [`crate::compute::RELAY_SUBJECT`].
#[derive(Clone, Debug)]
pub struct ComputeLink {
    /// The credential the link's relay hub presents, kept current from the
    /// host's messages.
    pub relay: RelayCredential,
}

/// Aborts a generation's helper task when the generation ends, however it
/// ends.
struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// A level-triggered signal that one NATS client in the current connection
/// generation lost its transport.
///
/// async-nats may reconnect a client internally before a subscription or publish
/// call surfaces the loss. That is not sufficient for this supervisor: control
/// and bulk are a single logical generation, so either lane disconnecting must
/// tear down both lanes and let the outer loop establish a fresh pair. The
/// latched flag closes the same missed-wakeup race as [`ShutdownSignal`].
#[derive(Clone, Default)]
struct TransportLossSignal {
    kind: Arc<AtomicU8>,
    notify: Arc<Notify>,
}

impl TransportLossSignal {
    fn request(&self, kind: TransportLossKind) {
        self.kind.fetch_max(kind as u8, Ordering::AcqRel);
        self.notify.notify_waiters();
    }

    fn is_requested(&self) -> bool {
        self.kind().is_some()
    }

    fn kind(&self) -> Option<TransportLossKind> {
        match self.kind.load(Ordering::Acquire) {
            0 => None,
            1 => Some(TransportLossKind::Disconnected),
            2 => Some(TransportLossKind::CredentialRotation),
            unexpected => {
                debug_assert!(false, "unexpected transport-loss kind {unexpected}");
                Some(TransportLossKind::Disconnected)
            }
        }
    }

    async fn notified(&self) {
        let mut notified = std::pin::pin!(self.notify.notified());
        notified.as_mut().enable();
        if self.is_requested() {
            return;
        }
        notified.await;
    }
}

fn transport_loss_outcome(lane: &'static str, signal: &TransportLossSignal) -> ConnectionOutcome {
    match signal.kind() {
        Some(TransportLossKind::CredentialRotation) => ConnectionOutcome::CredentialRotation,
        Some(TransportLossKind::Disconnected) | None => {
            ConnectionOutcome::Disconnected(format!("{lane} transport disconnected"))
        }
    }
}

struct ConnectedNats {
    client: async_nats::Client,
    transport_lost: TransportLossSignal,
    owner: NatsConnectionOwner,
}

struct NatsSubscriptions {
    rpc: async_nats::Subscriber,
    replay: async_nats::Subscriber,
    ack: async_nats::Subscriber,
}

/// Both authenticated sockets and all subscriptions are ready before the old
/// generation is detached. Only the supervisor's single serving loop dispatches.
struct PreparedNats {
    control: ConnectedNats,
    bulk: ConnectedNats,
    subscriptions: NatsSubscriptions,
    rotate_at: Option<tokio::time::Instant>,
}

async fn nats_rotation_at(
    client: &async_nats::Client,
    inbox_prefix: &str,
) -> Option<tokio::time::Instant> {
    #[derive(serde::Deserialize)]
    struct Info {
        data: UserInfo,
    }
    #[derive(serde::Deserialize)]
    struct UserInfo {
        expires: u64, // NATS encodes a remaining Go duration in nanoseconds.
    }
    // Anchor the broker's relative deadline before the request so neither
    // wall clock skew nor reply latency can postpone renewal. Use an inbox
    // inside the authenticated process's existing subscription permissions.
    let started = tokio::time::Instant::now();
    let reply = client.send_request(
        NATS_USER_INFO,
        async_nats::Request::new()
            .inbox(format!("{inbox_prefix}.user-info.{}", uuid::Uuid::new_v4()))
            .timeout(Some(Duration::from_secs(2))),
    );
    let response = tokio::time::timeout(Duration::from_secs(2), reply)
        .await
        .ok()?
        .ok()?;
    let remaining = Duration::from_nanos(
        serde_json::from_slice::<Info>(&response.payload)
            .ok()?
            .data
            .expires,
    );
    let margin = NATS_ROTATION_MARGIN.min(remaining / 4);
    // Older servers without permission for USER.INFO keep the existing
    // expiry recovery. A zero/absent deadline is not a reason to spin.
    (!remaining.is_zero()).then(|| started + remaining - margin)
}

/// The generation owns the socket, not the last RPC holding a client clone.
/// Dropping this guard also cancels an in-progress library reconnect. Accepted
/// physical work and its replay receipts remain owned by the engine.
struct NatsConnectionOwner(async_nats::Client);

impl Drop for NatsConnectionOwner {
    fn drop(&mut self) {
        self.0.close();
    }
}

/// What ends a live connection generation besides a shutdown and its own
/// subscriptions: either lane losing its transport, or a reconnect request.
struct GenerationEnds<'a> {
    control_lost: TransportLossSignal,
    bulk_lost: TransportLossSignal,
    reconnect: &'a mut tokio::sync::watch::Receiver<u64>,
    rotation: Option<NatsRotation>,
}

enum NatsRotation {
    Discover(async_nats::Client),
    Scheduled(tokio::time::Instant),
}

/// Ending either half retires the generation, rather than silently serving
/// only half of the advertised control surface.
fn rpc_messages(
    control: impl futures::Stream<Item = async_nats::Message> + Unpin + Send,
    replay: impl futures::Stream<Item = async_nats::Message> + Unpin + Send,
) -> impl futures::Stream<Item = async_nats::Message> + Unpin + Send {
    futures::stream::select(
        control
            .map(Some)
            .chain(futures::stream::once(futures::future::ready(None))),
        replay
            .map(Some)
            .chain(futures::stream::once(futures::future::ready(None))),
    )
    .take_while(|message| futures::future::ready(message.is_some()))
    .map(|message| message.expect("subscription termination was handled"))
}

/// Public, immutable definition of one independently authenticated connection.
/// The platform carries that connection's relay registrar while host-operation
/// containment is shared underneath (for `NativePlatform`, the cgroup manager is
/// an `Arc`).
pub struct SupervisorLink<P: Platform> {
    /// Stable local deployment/workspace identity.
    pub connection_id: String,
    /// Platform instance wired to this connection's relay credentials.
    pub platform: Arc<P>,
    /// Workspace-scoped control-plane credentials.
    pub credentials: StoredCredentials,
    /// Authoritative deployment origin persisted by a non-legacy enrollment.
    pub api_url: Option<String>,
    /// Persisted authentication recovery state for these exact credentials.
    pub authentication_state: Option<crate::config::AuthenticationState>,
    /// Random for this daemon process and stable across control/bulk reconnects.
    /// Auth-callout leases this exact value and operational subjects include it.
    pub connection_instance_id: String,
    /// Set when the agent runs in a compute sandbox behind its host.
    pub compute: Option<ComputeLink>,
    /// Shared with the relay hub so renewal updates future registrations in place.
    pub relay_credential: Option<RelayCredential>,
}

impl<P: Platform> Clone for SupervisorLink<P> {
    fn clone(&self) -> Self {
        Self {
            connection_id: self.connection_id.clone(),
            platform: self.platform.clone(),
            credentials: self.credentials.clone(),
            api_url: self.api_url.clone(),
            authentication_state: self.authentication_state,
            connection_instance_id: self.connection_instance_id.clone(),
            compute: self.compute.clone(),
            relay_credential: self.relay_credential.clone(),
        }
    }
}

impl<P: Platform> SupervisorLink<P> {
    /// Creates a connection definition.
    #[must_use]
    pub fn new(
        connection_id: impl Into<String>,
        platform: Arc<P>,
        credentials: StoredCredentials,
    ) -> Self {
        Self {
            connection_id: connection_id.into(),
            platform,
            credentials,
            api_url: None,
            authentication_state: None,
            connection_instance_id: uuid::Uuid::new_v4().to_string(),
            compute: None,
            relay_credential: None,
        }
    }

    /// Serve this link as an agent in a compute sandbox.
    #[must_use]
    pub fn with_compute(mut self, compute: ComputeLink) -> Self {
        self.compute = Some(compute);
        self
    }

    /// Attach the deployment origin that this exact link enrolled against.
    #[must_use]
    pub fn with_api_url(mut self, api_url: impl Into<String>) -> Self {
        self.api_url = Some(api_url.into());
        self
    }

    /// Suspend transport dialing while the connection store owns recovery.
    #[must_use]
    pub fn with_authentication_state(
        mut self,
        state: Option<crate::config::AuthenticationState>,
    ) -> Self {
        self.authentication_state = state;
        self
    }

    /// Use the process-wide runner identity. Credential-directory reconciliation
    /// must preserve it rather than looking like a competing daemon.
    #[must_use]
    pub fn with_connection_instance_id(mut self, instance_id: impl Into<String>) -> Self {
        self.connection_instance_id = instance_id.into();
        self
    }
}

/// One active workspace/deployment link and its connection-generation state.
/// Links share one host engine but own credentials, relay, epoch, and shutdown.
struct WorkspaceLink<P: Platform> {
    connection_id: String,
    platform: Arc<P>,
    creds: StoredCredentials,
    /// Refreshed login credential for the next dial; never tears down a live socket.
    nats_bearer: tokio::sync::watch::Sender<String>,
    relay_credential: Option<RelayCredential>,
    api_url: Option<String>,
    authentication_state: Option<crate::config::AuthenticationState>,
    connection_instance_id: String,
    compute: Option<ComputeLink>,
    epoch: Arc<EpochCell>,
    shutdown: ShutdownSignal,
    /// A same-scope settings change replaces the link, not the runner.
    reconfiguring: AtomicBool,
    /// The CURRENT generation's bulk frame channel (op-frame publishes ride a
    /// second NATS connection so saturated op flow cannot head-of-line-block
    /// control liveness — invariant #4). Job emit hooks read this per frame;
    /// `None` between generations (frames drop; replay heals — fire-and-forget
    /// by protocol design).
    bulk_tx: BulkLane,
    /// The CURRENT generation's control connection, for work that outlives
    /// the generation it started on (see [`ControlLane`]).
    control: ControlLane,
    /// Upload identity is local to this exact connection/process instance.
    uploads: Arc<std::sync::Mutex<crate::uploads::Uploads>>,
    replies: Arc<std::sync::Mutex<crate::rpc_replay::Registry>>,
    /// Display sleep/wake and permission changes must not require a reconnect.
    /// OS probing runs off-loop; heartbeats only clone the last completed sample.
    desktop_status: std::sync::RwLock<Option<v1::DesktopStatus>>,
}

impl<P: Platform> WorkspaceLink<P> {
    fn from_definition(definition: SupervisorLink<P>) -> Self {
        Self {
            connection_id: definition.connection_id,
            platform: definition.platform,
            nats_bearer: tokio::sync::watch::channel(definition.credentials.nats_bearer.clone()).0,
            relay_credential: definition.relay_credential,
            creds: definition.credentials,
            api_url: definition.api_url,
            authentication_state: definition.authentication_state,
            connection_instance_id: definition.connection_instance_id,
            compute: definition.compute,
            epoch: Arc::new(EpochCell::default()),
            shutdown: ShutdownSignal::default(),
            reconfiguring: AtomicBool::new(false),
            bulk_tx: Arc::new(std::sync::RwLock::new(None)),
            control: Arc::new(std::sync::RwLock::new(None)),
            uploads: Arc::new(std::sync::Mutex::new(crate::uploads::Uploads::default())),
            replies: Arc::new(std::sync::Mutex::new(crate::rpc_replay::Registry::default())),
            desktop_status: std::sync::RwLock::new(None),
        }
    }

    /// Only an exact process subject at the same local connection and origin
    /// may inherit the lane captured by an existing op's frame sink. A changed
    /// bearer is deliberately not part of that identity: the new transport
    /// authenticates with it while retained ops keep their original subject.
    fn same_frame_scope(&self, candidate: &SupervisorLink<P>) -> bool {
        self.connection_id == candidate.connection_id
            && self.api_url == candidate.api_url
            && self.creds.workspace_id == candidate.credentials.workspace_id
            && self.creds.agent_id == candidate.credentials.agent_id
            && self.connection_instance_id == candidate.connection_instance_id
            && self.subject_prefix()
                == format!(
                    "agent.{}.{}.connection.{}",
                    candidate.credentials.workspace_id,
                    candidate.credentials.agent_id,
                    candidate.connection_instance_id
                )
    }

    fn replacing_definition(definition: SupervisorLink<P>, previous: &Self) -> Self {
        let reuse_lane = previous.same_frame_scope(&definition);
        let mut replacement = Self::from_definition(definition);
        if reuse_lane {
            // The previous serve task has cleared its sender before returning.
            // Rebinding this same Arc lets retained pumps replay through the
            // successor's authenticated bulk connection.
            replacement.bulk_tx = previous.bulk_tx.clone();
            replacement.control = previous.control.clone();
            replacement.replies = previous.replies.clone();
        }
        replacement
    }

    fn refresh_credentials(&self, candidate: &SupervisorLink<P>) -> bool {
        if !self.same_frame_scope(candidate) {
            return false;
        }
        if candidate.credentials == self.creds
            && candidate.authentication_state == self.authentication_state
        {
            return true;
        }
        if self.authentication_state.is_some() || candidate.authentication_state.is_some() {
            return false;
        }
        let mut settings = candidate.credentials.clone();
        settings.nats_bearer.clone_from(&self.creds.nats_bearer);
        settings.relay_token.clone_from(&self.creds.relay_token);
        if settings != self.creds
            || !crate::enrollment::same_bearer_authority(
                &self.creds.nats_bearer,
                &candidate.credentials.nats_bearer,
            )
            || (candidate.credentials.relay_token != self.creds.relay_token
                && self.relay_credential.is_none())
        {
            return false;
        }
        self.nats_bearer.send_if_modified(|bearer| {
            if *bearer == candidate.credentials.nats_bearer {
                return false;
            }
            bearer.clone_from(&candidate.credentials.nats_bearer);
            true
        });
        if let Some(relay) = &self.relay_credential {
            relay.set(opengeni_agent_stream::RelayEndpoint {
                url: candidate.credentials.relay_url.clone(),
                token: candidate.credentials.relay_token.clone(),
                expires_at_ms: None,
            });
        }
        true
    }

    fn subject_prefix(&self) -> String {
        format!(
            "agent.{}.{}.connection.{}",
            self.creds.workspace_id, self.creds.agent_id, self.connection_instance_id
        )
    }

    fn rpc_subject(&self) -> String {
        format!("{}.rpc", self.subject_prefix())
    }

    fn events_subject(&self) -> String {
        format!("{}.events", self.subject_prefix())
    }

    fn hello_subject(&self) -> String {
        format!("{}.hello", self.subject_prefix())
    }

    fn ack_subject(&self) -> String {
        format!("{}.ack", self.subject_prefix())
    }

    fn op_subject(&self, op_id: &str) -> String {
        format!("{}.op.{op_id}", self.subject_prefix())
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

type ReplyScope = (Option<String>, String, String);
type ReplyJournal = Arc<std::sync::Mutex<crate::rpc_replay::Registry>>;

/// What the agent counts of its uploads as in use: every upload request
/// being served, and the accepted transactions while their clients keep
/// sending. An abandoned transaction stops counting once uploads have been
/// silent for the window, so it cannot keep its sandbox awake for ever.
#[derive(Default)]
struct UploadActivity {
    serving: std::sync::atomic::AtomicUsize,
    last: std::sync::Mutex<Option<Instant>>,
}

impl UploadActivity {
    /// Counts one upload request from its admission until it is served.
    fn serve(self: &Arc<Self>) -> ServingUpload {
        self.serving.fetch_add(1, Ordering::AcqRel);
        self.touch();
        ServingUpload(self.clone())
    }

    fn touch(&self) {
        *self
            .last
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Instant::now());
    }

    /// The uploads in use at `now`, given how many transactions are accepted.
    fn in_use_at(&self, now: Instant, accepted: usize, silence: Duration) -> usize {
        let recent = self
            .last
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some_and(|at| now.saturating_duration_since(at) <= silence);
        self.serving.load(Ordering::Acquire) + if recent { accepted } else { 0 }
    }
}

/// One upload request being served; its end also counts as upload traffic.
struct ServingUpload(Arc<UploadActivity>);

impl Drop for ServingUpload {
    fn drop(&mut self) {
        self.0.touch();
        self.0.serving.fetch_sub(1, Ordering::AcqRel);
    }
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

    /// Lets a verified in-place update hand running commands to its successor
    /// image through a private manifest at `manifest`, keeping this process's
    /// connection instance so their op subjects stay valid.
    #[cfg(unix)]
    #[must_use]
    pub fn with_update_handover(
        mut self,
        manifest: std::path::PathBuf,
        connection_instance_id: impl Into<String>,
    ) -> Self {
        self.handover = Some(Arc::new(UpdateHandover {
            manifest,
            connection_instance_id: connection_instance_id.into(),
            pending: std::sync::Mutex::new(None),
        }));
        self
    }

    /// The handover a finished update run must carry into its successor.
    /// Every link has stopped serving by then, so this image also hands the
    /// successor the control delivery tokens no delivery used: it answers the
    /// same subjects, and Opengeni keeps calling with the tokens it holds.
    #[cfg(unix)]
    pub fn take_pending_handover(&self) -> Option<PendingHandover> {
        let handover = self.handover.as_ref()?;
        let pending = handover.pending.lock().expect("pending handover").take()?;
        let leases = self.hand_over_reply_leases();
        if !leases.is_empty() {
            if let Err(error) = crate::handover::carry_reply_leases(&handover.manifest, leases) {
                // Opengeni's next call with one of them gets an unknown
                // outcome, as after a restart.
                warn!(%error, "could not hand control delivery tokens to the updated agent");
            }
        }
        Some(pending)
    }

    /// Removes every reply scope's unused tokens. This image refuses them from
    /// now on, so each is admitted at most once across both images.
    #[cfg(unix)]
    fn hand_over_reply_leases(&self) -> Vec<crate::handover::CarriedReplyLeases> {
        self.reply_journals
            .lock()
            .expect("reply scopes")
            .iter()
            .filter_map(|((api_url, connection_id, subject_prefix), journal)| {
                let leases = journal.lock().expect("control receipts").hand_over_unused();
                (!leases.is_empty()).then(|| crate::handover::CarriedReplyLeases {
                    api_url: api_url.clone(),
                    connection_id: connection_id.clone(),
                    subject_prefix: subject_prefix.clone(),
                    leases,
                })
            })
            .collect()
    }

    /// Takes over the control delivery tokens a predecessor image handed
    /// over, in the reply scope each link with that exact subject joins. Call
    /// before running.
    #[cfg(unix)]
    pub fn restore_reply_leases(&self, carried: Vec<crate::handover::CarriedReplyLeases>) {
        let mut journals = self.reply_journals.lock().expect("reply scopes");
        for scope in carried {
            journals
                .entry((scope.api_url, scope.connection_id, scope.subject_prefix))
                .or_default()
                .lock()
                .expect("control receipts")
                .adopt(scope.leases);
        }
    }

    /// Keeps the gone-op markers a predecessor image carried, so a start it
    /// already answered or released never runs here. Call before running.
    #[cfg(unix)]
    pub fn restore_lost_markers(&self, markers: Vec<crate::handover::CarriedMarker>) {
        self.engine.restore_markers(
            markers
                .into_iter()
                .map(crate::handover::CarriedMarker::into_parts),
        );
    }

    /// Continues the jobs a predecessor image handed over. Call before
    /// running: their frames flow once their links connect.
    #[cfg(unix)]
    pub fn adopt_handed_over(&self, platform: &P, ops: Vec<crate::engine::HandedOverOp>) {
        adopt_ops(
            &self.engine,
            platform,
            &self.frame_lanes,
            &self.update_drain,
            ops,
        );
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

    fn retain_reply_scope(&self, mut link: WorkspaceLink<P>) -> Arc<WorkspaceLink<P>> {
        let key = (
            link.api_url.clone(),
            link.connection_id.clone(),
            link.subject_prefix(),
        );
        link.replies = self
            .reply_journals
            .lock()
            .expect("reply scopes")
            .entry(key)
            .or_insert_with(|| link.replies.clone())
            .clone();
        let lane_key = (link.connection_id.clone(), link.subject_prefix());
        let mut lanes = self.frame_lanes.lock().expect("frame lanes");
        if let Some(adopted) = lanes.adopted.remove(&lane_key) {
            // Jobs continued from the predecessor image publish here.
            link.bulk_tx = adopted;
        }
        lanes.links.insert(lane_key, link.bulk_tx.clone());
        drop(lanes);
        Arc::new(link)
    }

    fn collect_replies(&self) {
        for journal in self.reply_journals.lock().expect("reply scopes").values() {
            journal.lock().expect("control receipts").collect();
        }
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

    /// Runs one workspace link's dial → serve → reconnect loop until a clean
    /// shutdown is requested.
    async fn run_link(&self, link: &WorkspaceLink<P>) {
        if link.authentication_state.is_some() {
            // Keep the frame/reply scope alive. Returning would make the outer
            // reconciler respawn this same rejected link in a tight loop.
            self.link_stop_notified(link).await;
            info!(connection_id = %link.connection_id, "paused connection stopped or updated");
            return;
        }
        let mut backoff = Backoff::standard();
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
                .serve_one_connection(link, &mut backoff, &mut reconnect, prepared.take())
                .await
            {
                ConnectionOutcome::CleanShutdown => return,
                ConnectionOutcome::AuthenticationRejected(bearer) => {
                    // Renewal may have completed while this dial was rejected.
                    // Never suspend a newer bearer or wait for another file edit.
                    if *credentials.borrow() != bearer {
                        continue;
                    }
                    // The file watcher adopts recovery state and later renewed
                    // credentials without discarding retained work. If the disk
                    // is temporarily unwritable, retry only that local write,
                    // never the rejected network credential.
                    loop {
                        match crate::credential_renewal::record_authentication_rejection(
                            &link.connection_id,
                            &bearer,
                        ) {
                            Ok(()) => break,
                            Err(error) => warn!(connection_id = %link.connection_id, %error,
                                "could not persist authentication recovery; transport retries remain paused"),
                        }
                        tokio::select! {
                            () = self.link_stop_notified(link) => return,
                            () = tokio::time::sleep(backoff.next_delay()) => {}
                        }
                    }
                    tokio::select! {
                        () = self.link_stop_notified(link) => return,
                        Ok(()) = credentials.changed() => {}
                    }
                }
                ConnectionOutcome::CredentialRotation => {
                    info!(
                        connection_id = %link.connection_id,
                        "NATS user credential rotated; reconnecting immediately"
                    );
                }
                ConnectionOutcome::RotateTo(next) => {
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
                    let delay = backoff.next_delay();
                    warn!(
                        connection_id = %link.connection_id,
                        attempt = backoff.attempt(),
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

    /// Establishes one connection, sends the hello, then serves RPCs + heartbeats
    /// until the connection drops or shutdown is requested. Resets the backoff on
    /// a successful connect so the NEXT blip starts from the base again.
    async fn serve_one_connection(
        &self,
        link: &WorkspaceLink<P>,
        backoff: &mut Backoff,
        reconnect: &mut tokio::sync::watch::Receiver<u64>,
        prepared: Option<Box<PreparedNats>>,
    ) -> ConnectionOutcome {
        let prepared = if let Some(prepared) = prepared {
            *prepared
        } else {
            match self.establish_generation(link, reconnect).await {
                Ok(prepared) => prepared,
                Err(outcome) => return outcome,
            }
        };
        let PreparedNats {
            control,
            bulk,
            subscriptions,
            rotate_at,
        } = prepared;
        let ConnectedNats {
            client,
            transport_lost: control_transport_lost,
            owner: _control_owner,
        } = control;
        let ConnectedNats {
            client: bulk_client,
            transport_lost: bulk_transport_lost,
            owner: bulk_owner,
        } = bulk;
        let NatsSubscriptions { rpc, replay, ack } = subscriptions;
        let subscription = rpc_messages(rpc, replay);

        if self.link_stop_requested(link) {
            self.announce_going_offline(link, &client).await;
            return ConnectionOutcome::CleanShutdown;
        }
        if control_transport_lost.is_requested() {
            return transport_loss_outcome("control", &control_transport_lost);
        }
        if bulk_transport_lost.is_requested() {
            return transport_loss_outcome("bulk", &bulk_transport_lost);
        }
        let rotation = link.compute.is_none().then(|| {
            rotate_at.map_or_else(
                || NatsRotation::Discover(bulk_client.clone()),
                NatsRotation::Scheduled,
            )
        });

        // Following the relay credential before the hello means the first
        // stream Opengeni asks for finds it.
        let _relay_follower = match follow_compute_relay(link.compute.as_ref(), &client).await {
            Ok(follower) => follower,
            Err(outcome) => return outcome,
        };

        let (bulk_tx, bulk_rx) =
            tokio::sync::mpsc::channel::<(String, Vec<u8>)>(BULK_CHANNEL_DEPTH);
        // A new connection reports the link's operations afresh.
        self.engine.begin_link_connection(&link.connection_id);
        let publisher = tokio::spawn(publish_bulk_lane(
            self.engine.clone(),
            bulk_client,
            bulk_rx,
            bulk_transport_lost.clone(),
        ));
        *link.bulk_tx.write().expect("bulk lock") = Some(bulk_tx);

        // Hello is also the controller's recovery notification. Send it only
        // after both lanes and all subscriptions exist: recovered requests must
        // reach this generation, not a gap before its subscription is installed.
        let outcome = if let Err(e) = self.send_hello(link, &client).await {
            ConnectionOutcome::Disconnected(format!("hello failed: {e}"))
        } else {
            backoff.reset();
            self.engine
                .set_link_max_payload(&link.connection_id, client.server_info().max_payload);
            self.serve_connection_generation(
                link,
                &client,
                subscription,
                ack,
                GenerationEnds {
                    control_lost: control_transport_lost,
                    bulk_lost: bulk_transport_lost,
                    reconnect,
                    rotation,
                },
            )
            .await
        };

        // Retire the old bulk publisher BEFORE waiting on the pumps' detach
        // receipts. A dead or blocked socket must not keep a full frame lane
        // alive and delay readiness of the replacement pair.
        *link.bulk_tx.write().expect("bulk lock") = None;
        publisher.abort();
        drop(bulk_owner);
        if !matches!(&outcome, ConnectionOutcome::CleanShutdown) {
            client.close();
        }
        if let Err(error) = publisher.await {
            if !error.is_cancelled() {
                warn!(%error, "bulk publisher task failed during generation teardown");
            }
        }
        self.engine.detach_scope(&link.connection_id).await;
        self.engine.clear_link_max_payload(&link.connection_id);
        if matches!(&outcome, ConnectionOutcome::CleanShutdown) {
            self.announce_going_offline(link, &client).await;
        }
        outcome
    }

    async fn establish_generation(
        &self,
        link: &WorkspaceLink<P>,
        reconnect: &mut tokio::sync::watch::Receiver<u64>,
    ) -> Result<PreparedNats, ConnectionOutcome> {
        // The dial has no client yet, so a shutdown here just exits (nothing to
        // announce).
        let (connect, bearer) = match self.dial(link, reconnect).await {
            Ok(result) => result,
            Err(outcome) => return Err(outcome),
        };
        let control = match connect {
            Ok(connection) => connection,
            Err(e @ SupervisorError::Authentication(_)) => {
                // Renewal runs independently and the file watcher adopts fresh
                // credentials. Explicit reconnect is recovery only when the
                // existing grant/key cannot authorize automatic renewal.
                let reconnect_command = rejected_bearer_reconnect_command(
                    link.api_url.as_deref(),
                    &link.creds.workspace_id,
                );
                error!(
                    connection_id = %link.connection_id,
                    error = %e,
                    "control plane rejected this connection's credentials; transport retries paused pending renewal. Inspect `opengeni-agent connections`; if reconnect is required, use `{reconnect_command}`"
                );
                return Err(ConnectionOutcome::AuthenticationRejected(bearer));
            }
            Err(e) => return Err(ConnectionOutcome::Disconnected(e.to_string())),
        };
        info!(connection_id = %link.connection_id, agent_id = %link.creds.agent_id, "connected to control plane");

        // A shutdown latched during the dial select — before any hello established a
        // lease — has nothing meaningful to announce; close cleanly without a hello.
        if self.link_stop_requested(link) {
            return Err(ConnectionOutcome::CleanShutdown);
        }
        // The BULK connection: op frames publish here so a saturated stream
        // can never head-of-line-block control liveness (invariant #4). Its
        // loss is a generation loss (conservative: detach + reconnect).
        let bulk = self.dial_bulk(link, &control.client, reconnect).await?;
        let subscriptions = Self::subscribe_generation(link, &control.client)
            .await
            .map_err(ConnectionOutcome::Disconnected)?;
        Ok(PreparedNats {
            control,
            bulk,
            subscriptions,
            rotate_at: None,
        })
    }

    async fn subscribe_generation(
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
    ) -> Result<NatsSubscriptions, String> {
        let rpc = link.rpc_subject();
        let replay = format!("{rpc}.replay.>");
        let (rpc, replay) = if link.compute.is_some() {
            tokio::try_join!(client.subscribe(rpc), client.subscribe(replay))
        } else {
            // The replacement can register interest before the incumbent
            // closes without delivering a legacy mutation to both sockets.
            let queue = link.connection_instance_id.clone();
            tokio::try_join!(
                client.queue_subscribe(rpc, queue.clone()),
                client.queue_subscribe(replay, queue)
            )
        }
        .map_err(|e| format!("rpc subscribe failed: {e}"))?;
        let ack = client
            .subscribe(link.ack_subject())
            .await
            .map_err(|e| format!("ack subscribe failed: {e}"))?;
        Ok(NatsSubscriptions { rpc, replay, ack })
    }

    async fn pair_rotation_at(
        control: &async_nats::Client,
        bulk: &async_nats::Client,
        prefix: &str,
    ) -> Option<tokio::time::Instant> {
        let (control_at, bulk_at) = tokio::join!(
            nats_rotation_at(control, prefix),
            nats_rotation_at(bulk, prefix)
        );
        Some(control_at?.min(bulk_at?))
    }

    async fn prepare_rotation(
        &self,
        link: &WorkspaceLink<P>,
        control: &async_nats::Client,
        rotation: Option<NatsRotation>,
    ) -> Box<PreparedNats> {
        let prefix = link.subject_prefix();
        let at = match rotation {
            Some(NatsRotation::Scheduled(at)) => Some(at),
            Some(NatsRotation::Discover(bulk)) => {
                Self::pair_rotation_at(control, &bulk, &prefix).await
            }
            None => None,
        };
        let Some(at) = at else {
            return std::future::pending().await;
        };
        tokio::time::sleep_until(at).await;
        let mut backoff = Backoff::standard();
        loop {
            let bearer = link.nats_bearer.borrow().clone();
            let prepare = async {
                let (control, bulk) = tokio::try_join!(
                    self.connect_with_bearer(link, &bearer),
                    self.connect_with_bearer(link, &bearer),
                )
                .map_err(|e| e.to_string())?;
                let subscriptions = Self::subscribe_generation(link, &control.client).await?;
                // A broker response on the control socket also proves it has
                // processed all the preceding SUBs. A local flush alone does not.
                let rotate_at = Self::pair_rotation_at(&control.client, &bulk.client, &prefix)
                    .await
                    .ok_or("could not confirm replacement credentials with the broker")?;
                if control.transport_lost.is_requested() || bulk.transport_lost.is_requested() {
                    return Err("replacement socket disconnected before handoff".to_string());
                }
                Ok(Box::new(PreparedNats {
                    control,
                    bulk,
                    subscriptions,
                    rotate_at: Some(rotate_at),
                }))
            };
            match tokio::time::timeout(NATS_ROTATION_MARGIN, Box::pin(prepare)).await {
                Ok(Ok(prepared)) => return prepared,
                Ok(Err(error)) => {
                    warn!(connection_id = %link.connection_id, %error, "could not prepare fresh NATS sockets; retaining current sockets");
                }
                Err(_) => {
                    warn!(connection_id = %link.connection_id, "timed out preparing fresh NATS sockets; retaining current sockets");
                }
            }
            tokio::time::sleep(backoff.next_delay()).await;
        }
    }

    /// Serves one subscribed NATS generation until shutdown or disconnect. Host
    /// work lives in `rpc_tasks`; this loop owns only control liveness and
    /// dispatch, so platform latency cannot delay a heartbeat.
    async fn serve_connection_generation(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        mut subscription: impl futures::Stream<Item = async_nats::Message> + Unpin,
        mut ack_subscription: async_nats::Subscriber,
        ends: GenerationEnds<'_>,
    ) -> ConnectionOutcome {
        let GenerationEnds {
            control_lost: control_transport_lost,
            bulk_lost: bulk_transport_lost,
            reconnect,
            rotation,
        } = ends;
        let mut rotation = Box::pin(self.prepare_rotation(link, client, rotation));
        let _serving = ServingControl::bind(&link.control, client);
        let mut heartbeat = tokio::time::interval(DEFAULT_HEARTBEAT);
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut hb_seq: u64 = 0;
        let mut rpc_tasks = JoinSet::new();

        let outcome = loop {
            // Prioritize already-latched shutdown and transport loss before
            // accepting more work. The waits below also check their latch after
            // registration, covering a request between these checks and select.
            if self.link_stop_requested(link) {
                break ConnectionOutcome::CleanShutdown;
            }
            if control_transport_lost.is_requested() {
                break transport_loss_outcome("control", &control_transport_lost);
            }
            if bulk_transport_lost.is_requested() {
                break transport_loss_outcome("bulk", &bulk_transport_lost);
            }
            tokio::select! {
                biased;
                // Stop accepting work immediately. Generation waiters retire below;
                // the actual accepted work retains its reservation independently.
                () = self.link_stop_notified(link) => {
                    break ConnectionOutcome::CleanShutdown;
                }
                () = control_transport_lost.notified() => {
                    break transport_loss_outcome("control", &control_transport_lost);
                }
                () = bulk_transport_lost.notified() => {
                    break transport_loss_outcome("bulk", &bulk_transport_lost);
                }
                Ok(()) = reconnect.changed() => {
                    break ConnectionOutcome::Reconnect;
                }
                prepared = &mut rotation => {
                    break ConnectionOutcome::RotateTo(prepared);
                }
                // Heartbeat is deliberately ahead of inbound work in this biased
                // select. A ready subscription can never starve the liveness tick.
                _ = heartbeat.tick() => {
                    link.replies.lock().expect("control receipts").collect();
                    hb_seq = hb_seq.wrapping_add(1);
                    if let Err(reason) = self.beat(link, client, hb_seq).await {
                        break ConnectionOutcome::Disconnected(reason);
                    }
                }
                // Reap completed host work so panics are visible and the JoinSet
                // does not grow for the lifetime of the connection.
                joined = rpc_tasks.join_next(), if !rpc_tasks.is_empty() => {
                    if let Some(Err(join_error)) = joined {
                        warn!(error = %join_error, "control rpc task failed");
                    }
                }
                // Ack/credit frames: pure routing into the op pumps (the pump
                // owns generation fencing and final-ack acceptance) — cheap,
                // served inline.
                ack = ack_subscription.next() => match ack {
                    Some(message) => {
                        if crate::ops::handle_event_ack_scoped(&self.engine, &link.connection_id, message.payload.as_ref()) {
                            continue;
                        }
                        match v1::OpAck::decode(message.payload.as_ref()) {
                            Ok(ack) => crate::ops::handle_op_ack_scoped(
                                &self.engine,
                                &link.connection_id,
                                &ack,
                            ),
                            Err(error) => warn!(%error, "undecodable OpAck dropped"),
                        }
                    }
                    None => {
                        break ConnectionOutcome::Disconnected(
                            "ack subscription ended".to_string(),
                        );
                    }
                },
                // Decode + route inbound control work. Only `ping` executes
                // inline; everything else runs on its own task through engine
                // admission (fair ordering + derived breakers — never a cap).
                msg = subscription.next() => match msg {
                    Some(message) => self.route_message(link, client, message, &mut rpc_tasks).await,
                    None => {
                        break ConnectionOutcome::Disconnected(
                            "rpc subscription ended".to_string(),
                        );
                    }
                }
            }
        };

        // This count covers generation waiters, not the accepted workers. Those
        // workers keep executing and settle on their original client. Established
        // op-stream jobs also detach and replay after the next connection.
        let generation_bound_tasks = rpc_tasks.len();
        if generation_bound_tasks > 0 {
            info!(
                reason = outcome.reason(),
                generation_bound_tasks,
                "ending generation-bound reply tasks; established op-stream jobs remain running"
            );
        }
        rpc_tasks.shutdown().await;

        outcome
    }

    /// Decodes one request and routes it: `ping` is answered inline (liveness
    /// never enters admission), `exec` runs as an engine job through the
    /// legacy adapter, and every other op runs on its own task behind an
    /// engine admission ticket (fair ordering + derived breakers; the runner
    /// holds no concurrency policy — LIMITS-DOCTRINE).
    #[allow(clippy::too_many_lines)]
    async fn route_message(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        message: async_nats::Message,
        rpc_tasks: &mut JoinSet<()>,
    ) {
        // Every control delivery, direct or replayed, must carry a valid
        // signature once the control plane has handed this agent its keys.
        if !crate::control_signature::request_is_authorized(
            &link.creds.control_verification_keys,
            message.subject.as_str(),
            message.headers.as_ref(),
            message.payload.as_ref(),
        ) {
            warn!(
                subject = message.subject.as_str(),
                "refused a control request without a valid signature"
            );
            if let Some(reply) = message.reply.clone() {
                let request_id = ControlRequest::decode(message.payload.as_ref())
                    .map(|request| request.request_id)
                    .unwrap_or_default();
                publish_response(
                    client,
                    reply,
                    dispatch::protocol_error(
                        request_id,
                        "control request signature is missing or invalid",
                    ),
                    "control_signature",
                    client.server_info().max_payload,
                )
                .await;
            }
            return;
        }
        let prefix = format!("{}.replay.", link.rpc_subject());
        let Some(suffix) = message.subject.as_str().strip_prefix(&prefix) else {
            self.route_request(link, client, message, rpc_tasks).await;
            return;
        };
        let Some(reply) = message.reply.clone() else {
            return;
        };
        let admission = link
            .replies
            .lock()
            .expect("control receipts")
            .admit(suffix, &message.payload);
        match admission {
            crate::rpc_replay::Admission::New(receipt) => {
                crate::rpc_replay::scope(
                    Some(receipt),
                    self.route_request(link, client, message, rpc_tasks),
                )
                .await;
            }
            crate::rpc_replay::Admission::Existing(receipt) => {
                let client = client.clone();
                rpc_tasks.spawn(async move {
                    receipt.deliver(&client, reply).await;
                });
            }
            crate::rpc_replay::Admission::Rejected(reason) => {
                // Refusing this delivery does not prove that an earlier attempt
                // never executed. Return that uncertainty promptly, not silence.
                warn!(?reason, "rejected control delivery");
                let request_id = ControlRequest::decode(message.payload.as_ref())
                    .map(|request| request.request_id)
                    .unwrap_or_default();
                publish_response(
                    client,
                    reply,
                    reason.response(request_id),
                    "control_replay",
                    client.server_info().max_payload,
                )
                .await;
            }
        }
    }

    #[allow(clippy::too_many_lines)]
    async fn route_request(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        message: async_nats::Message,
        rpc_tasks: &mut JoinSet<()>,
    ) {
        let Some(reply) = message.reply.clone() else {
            warn!("dropping rpc with no reply inbox");
            return;
        };
        let max_payload = client.server_info().max_payload;
        let mut request = match ControlRequest::decode(message.payload.as_ref()) {
            Ok(request) => request,
            Err(decode_error) => {
                error!(error = %decode_error, "undecodable ControlRequest");
                let payload = dispatch::dispatch_bytes(
                    message.payload.as_ref(),
                    &link.platform,
                    &self.ctx(link, max_payload),
                );
                if let Err(publish_error) = client.publish(reply, payload.into()).await {
                    warn!(error = %publish_error, "failed to publish protocol error reply");
                }
                return;
            }
        };
        if let Some(api_url) = link.api_url.as_deref() {
            crate::codemode::bind_connection_origin(
                &mut request,
                api_url,
                &link.creds.workspace_id,
            );
        }
        let request_id = request.request_id.clone();
        let label = op_label(&request);
        let route = classify(&request);
        // The reservation is synchronous with the update fence, before any task
        // can be spawned but not yet visible in the engine's admission counters.
        let upload = crate::uploads::handles(&request);
        let reservation = if upload
            || !matches!(
                &route,
                Route::Liveness | Route::AgentUpdate(_) | Route::CredentialRenew
            ) {
            let identity = upload
                .then(|| crate::uploads::identity(&request, &link.connection_id))
                .flatten();
            let admitted = if matches!(route, Route::OpControl) {
                self.update_drain.reserve_control()
            } else {
                self.update_drain.reserve_work(identity)
            };
            let Some(reservation) = admitted else {
                publish_response(
                    client,
                    reply,
                    dispatch::update_draining_reply(request_id, label),
                    label,
                    max_payload,
                )
                .await;
                return;
            };
            reservation.describe(format!("{label} request {request_id}"));
            Some(reservation)
        } else {
            None
        };
        if crate::uploads::handles(&request) {
            let uploads = link.uploads.clone();
            let platform = link.platform.clone();
            let shutdown = link.shutdown.clone();
            let global_shutdown = self.shutdown.clone();
            let client = client.clone();
            let reply_reservation = reservation.expect("upload reservation");
            let worker_reservation = reply_reservation.clone();
            let serving = self.upload_activity.serve();
            spawn_admitted_rpc(rpc_tasks, reply_reservation, async move {
                // A blocking filesystem call outlives cancellation of its reply task.
                let response = opengeni_agent_platform::spawn_blocking_reserved(move || {
                    let _serving = serving;
                    uploads.lock().expect("upload registry").serve_reserved(
                        platform.as_ref(),
                        &request,
                        // RPC admission is scoped to this exact connection's
                        // subject. Session route epochs are pinned per upload;
                        // they are not a machine-wide generation.
                        &|| !shutdown.is_requested() && !global_shutdown.is_requested(),
                        &worker_reservation,
                    )
                })
                .await;
                match response {
                    Ok(response) => {
                        publish_response(&client, reply, response, label, max_payload).await;
                    }
                    Err(error) => {
                        warn!(%error, "transactional upload task failed; outcome unknown");
                        publish_response(
                            &client,
                            reply,
                            crate::uploads::unknown_response(request_id),
                            label,
                            max_payload,
                        )
                        .await;
                    }
                }
            });
            return;
        }
        match route {
            Route::Liveness => {
                debug!(request_id = %request_id, op = label, "serving liveness rpc outside admission");
                if let Some(v1::control_request::Op::Ping(ping)) = &request.op {
                    if ping.control_replay_window_ms != 0 {
                        let issued = link
                            .replies
                            .lock()
                            .expect("control receipts")
                            .issue_batch(Duration::from_millis(ping.control_replay_window_ms));
                        let response = match issued {
                            Ok(token) => v1::ControlResponse {
                                request_id,
                                error: None,
                                result: Some(v1::control_response::Result::Ping(
                                    v1::PingResponse {
                                        nonce: ping.nonce,
                                        agent_monotonic_ms: self
                                            .ctx(link, max_payload)
                                            .monotonic_ms(),
                                        control_replay_tokens: token,
                                    },
                                )),
                            },
                            Err(reason) => reason.response(request_id),
                        };
                        publish_response(client, reply, response, label, max_payload).await;
                        return;
                    }
                }
                serve_request(
                    client,
                    reply,
                    request,
                    &link.platform,
                    &self.ctx(link, max_payload),
                    max_payload,
                )
                .await;
            }
            Route::OpStart(start) => {
                let resource_policy = request.resource_policy;
                self.spawn_op_start(
                    link,
                    client,
                    &request,
                    start,
                    resource_policy,
                    reply,
                    label,
                    reservation.expect("work reservation"),
                    rpc_tasks,
                );
            }
            Route::OpControl => {
                let engine = self.engine.clone();
                let connection_id = link.connection_id.clone();
                let client = client.clone();
                spawn_admitted_rpc(
                    rpc_tasks,
                    reservation.expect("control reservation"),
                    async move {
                        let response =
                            serve_op_control(&engine, &connection_id, request_id, &request);
                        publish_response(&client, reply, response, label, max_payload).await;
                    },
                );
            }
            Route::AgentUpdate(update) => {
                self.spawn_agent_update(link, client, &request, update, reply)
                    .await;
            }
            Route::CredentialRenew => {
                // Bounded by the renewal HTTP timeout. Detached so adopting the
                // renewed file (which restarts this link) cannot cut the reply.
                let connection_id = link.connection_id.clone();
                let compute = link.compute.is_some();
                let client = client.clone();
                let receipt = crate::rpc_replay::current();
                tokio::spawn(crate::rpc_replay::scope(receipt, async move {
                    let renewed = if compute {
                        Err(RenewNowError::Unsupported)
                    } else {
                        renew_now(&connection_id).await
                    };
                    let response = credential_renew_response(request_id, renewed);
                    publish_response(&client, reply, response, label, max_payload).await;
                    // Adopting the renewed file restarts this link; send first.
                    let _ = client.flush().await;
                }));
            }
            Route::Work(class) => {
                let client = client.clone();
                let platform = link.platform.clone();
                let engine = self.engine.clone();
                let ctx = self.ctx(link, max_payload);
                let scope = link.connection_id.clone();
                spawn_admitted_rpc(
                    rpc_tasks,
                    reservation.expect("work reservation"),
                    async move {
                        let op = crate::engine::scoped_op_id(&scope, &request_id);
                        let origin =
                            crate::engine::scoped_origin(&scope, crate::engine::LEGACY_ORIGIN);
                        let ticket = match engine.admit(&op, class, &origin).await {
                            Ok(ticket) => ticket,
                            Err(reason) => {
                                let response =
                                    dispatch::breaker_reply_error(request_id, label, reason);
                                publish_response(&client, reply, response, label, max_payload)
                                    .await;
                                return;
                            }
                        };
                        serve_request(&client, reply, request, &platform, &ctx, max_payload).await;
                        drop(ticket);
                    },
                );
            }
        }
    }

    #[allow(clippy::too_many_lines)]
    async fn spawn_agent_update(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        request: &ControlRequest,
        update: v1::AgentUpdateApplyRequest,
        reply: async_nats::Subject,
    ) {
        let max_payload = client.server_info().max_payload;
        let request_id = request.request_id.clone();
        if request.epoch != 0 && request.epoch < link.epoch.load() {
            publish_response(
                client,
                reply,
                dispatch::fenced_reply(request_id, request.epoch, link.epoch.load()),
                "agent_update_apply",
                max_payload,
            )
            .await;
            return;
        }
        let invalid = uuid::Uuid::parse_str(&update.operation_id).is_err()
            || semver::Version::parse(&update.target_version).is_err()
            || !matches!(update.channel.as_str(), "stable" | "beta")
            || !(update.release_base_url.starts_with("https://")
                || update.release_base_url.starts_with("http://"))
            || update.expected_current_version != self.agent_version
            || (!update.expected_current_sha256.is_empty()
                && update.expected_current_sha256 != self.binary_sha256);
        // Older servers can still ask. Refuse before reserving the updater,
        // draining work or downloading a standalone replacement.
        let refusal = if invalid {
            Some("update_precondition_failed")
        } else if crate::update::app_manages_update() {
            Some("update_managed_by_app")
        } else {
            None
        };
        if let Some(code) = refusal {
            publish_response(
                client,
                reply,
                update_error_response(request_id, code, false),
                "agent_update_apply",
                max_payload,
            )
            .await;
            return;
        }

        let newly_started =
            match self.reserve_update_operation(&update.operation_id, &link.creds.agent_id) {
                UpdateReservation::Started => true,
                UpdateReservation::AlreadyAccepted => false,
                UpdateReservation::Busy => {
                    publish_response(
                        client,
                        reply,
                        update_error_response(request_id, "update_already_in_progress", true),
                        "agent_update_apply",
                        max_payload,
                    )
                    .await;
                    return;
                }
                UpdateReservation::Unavailable => {
                    publish_response(
                        client,
                        reply,
                        update_unavailable_response(request_id, &self.update_drain),
                        "agent_update_apply",
                        max_payload,
                    )
                    .await;
                    return;
                }
            };

        let response = v1::ControlResponse {
            request_id,
            error: None,
            result: Some(v1::control_response::Result::AgentUpdateApply(
                v1::AgentUpdateApplyResponse {
                    accepted: true,
                    operation_id: update.operation_id.clone(),
                    current_version: self.agent_version.clone(),
                    current_sha256: self.binary_sha256.clone(),
                    target_version: update.target_version.clone(),
                },
            )),
        };
        publish_response(client, reply, response, "agent_update_apply", max_payload).await;
        // A lost-reply retry is deliberately response-idempotent. The original
        // task remains the sole owner of progress, mutation, and restart.
        if !newly_started {
            return;
        }

        let reporter = UpdateReporter {
            lane: link.control.clone(),
            requested_on: client.clone(),
        };
        let events_subject = link.events_subject();
        let agent_id = link.creds.agent_id.clone();
        let engine = self.engine.clone();
        let update_drain = self.update_drain.clone();
        let update_steps = self.update_steps.clone();
        let browser_control = link.platform.browser_control_backend();
        let shutdown = self.shutdown.clone();
        #[cfg(unix)]
        let handover = self.handover.clone();
        #[cfg(unix)]
        let handing_over = handover.is_some();
        #[cfg(not(unix))]
        let handing_over = false;
        #[cfg(unix)]
        let (adoption_platform, frame_lanes, from_version) = (
            link.platform.clone(),
            self.frame_lanes.clone(),
            self.agent_version.clone(),
        );
        // Process-global ownership is intentional. Credential rotation or one
        // transport generation ending must not cancel a verified binary swap.
        tokio::spawn(async move {
            publish_agent_update_progress(
                &reporter.client(),
                &events_subject,
                &agent_id,
                &update,
                v1::AgentUpdateStage::Accepted,
                "",
                "",
                false,
                false,
                &[],
            )
            .await;
            publish_agent_update_progress(
                &reporter.client(),
                &events_subject,
                &agent_id,
                &update,
                v1::AgentUpdateStage::WaitingForIdle,
                "",
                "",
                false,
                false,
                &[],
            )
            .await;

            // Commands may intentionally live forever (development servers, PTYs).
            // Never fence the whole host waiting for their lifetime to end, and
            // never give up on a busy host: the accepted update waits without
            // fencing, and each attempt fences only for its own short idle proof.
            // A busy attempt reopens admission and tries again later.
            let mut reported_busy = None;
            let mut last_busy_report = tokio::time::Instant::now();
            // The verified release, fetched once the host first proves idle.
            let mut prepared: Option<crate::update::PreparedManagedUpdate> = None;
            loop {
                if shutdown.is_requested() {
                    // The successor's Hello settles this update as replaced.
                    update_drain.finish_update(&update.operation_id);
                    return;
                }
                if !update_drain.is_accepted(&update.operation_id) {
                    return;
                }
                let mut blockers = Vec::new();
                let mut busy_code = match update_drain.fence_update(&update.operation_id) {
                    UpdateReservation::Started | UpdateReservation::AlreadyAccepted => {
                        update_busy_code(&update_drain, &engine, handing_over)
                    }
                    // Acceptance was finished while this attempt was pending.
                    UpdateReservation::Busy if !update_drain.is_accepted(&update.operation_id) => {
                        return;
                    }
                    UpdateReservation::Busy => Some("update_busy_work"),
                    UpdateReservation::Unavailable => Some(update_drain.unavailable_code()),
                };
                if busy_code.is_none() {
                    if let Some(backend) = browser_control.as_ref() {
                        busy_code = match backend.begin_update(&update.operation_id).await {
                            Ok(proof) => {
                                blockers = proof.blockers;
                                if proof.idle {
                                    None
                                } else {
                                    Some("update_busy_interactions")
                                }
                            }
                            Err(_) => Some("update_state_unavailable"),
                        };
                    }
                }
                // Controller fencing awaits external IO. Recheck the shared fence:
                // an admitted control on any link may have arrived during that proof.
                if busy_code.is_none() && prepared.is_none() {
                    // Idle, but the release is not here yet. Download and verify
                    // it with admission open: a large artifact takes tens of
                    // seconds to fetch, and holding the fence for that long
                    // would refuse every new request, open browsers and
                    // computer sessions included. The next attempt fences
                    // only for the swap and the handover.
                    if let Some(backend) = browser_control.as_ref() {
                        if backend.release_update(&update.operation_id).await.is_err() {
                            warn!("browser controller update fence could not be released");
                        }
                    }
                    update_drain.release_update(&update.operation_id);
                    let base_url = update.release_base_url.clone();
                    let channel = update.channel.clone();
                    let target = update.target_version.clone();
                    let operation_id = update.operation_id.clone();
                    let fetching = UpdateStep::begin(&update_steps);
                    let fetched = tokio::task::spawn_blocking(move || {
                        crate::update::prepare_managed(
                            &operation_id,
                            &base_url,
                            &channel,
                            &target,
                            |_| {},
                        )
                    })
                    .await;
                    drop(fetching);
                    let failure = match fetched {
                        Ok(Ok(release)) => {
                            prepared = Some(release);
                            continue;
                        }
                        Ok(Err(code)) => code,
                        Err(error) => {
                            warn!(%error, "self-update download worker failed");
                            "update_worker_failed".to_string()
                        }
                    };
                    publish_agent_update_progress(
                        &reporter.client(),
                        &events_subject,
                        &agent_id,
                        &update,
                        v1::AgentUpdateStage::Failed,
                        "",
                        &failure,
                        true,
                        false,
                        &[],
                    )
                    .await;
                    update_drain.finish_update(&update.operation_id);
                    return;
                }
                if busy_code.is_none() {
                    busy_code = update_busy_code(&update_drain, &engine, handing_over);
                    let sealed = if handing_over {
                        update_drain.seal_update_with_handover(&update.operation_id)
                    } else {
                        update_drain.seal_update(&update.operation_id)
                    };
                    if busy_code.is_none() && !sealed {
                        busy_code = Some("update_busy_work");
                    }
                }
                let Some(code) = busy_code else { break };
                if blockers.is_empty() {
                    blockers = native_update_blockers(&update_drain, &engine, handing_over);
                }
                if let Some(backend) = browser_control.as_ref() {
                    if backend.release_update(&update.operation_id).await.is_err() {
                        warn!("browser controller update fence could not be released");
                    }
                }
                // Reopen host admission. Any lost controller-release receipt
                // retains its exact owner for ordinary scoped recovery.
                update_drain.release_update(&update.operation_id);
                if update_drain.snapshot().is_none() {
                    // Retain the exact cleanup fault; its owner may recover it.
                    // Report it now rather than hiding it behind indefinite idle.
                    warn!(reason = ?update_drain.unavailable_reason(), "self-update could not confirm producer cleanup");
                    update_drain.finish_update(&update.operation_id);
                    publish_agent_update_progress(
                        &reporter.client(),
                        &events_subject,
                        &agent_id,
                        &update,
                        v1::AgentUpdateStage::Failed,
                        "",
                        update_drain.unavailable_code(),
                        true,
                        false,
                        &blockers,
                    )
                    .await;
                    return;
                }
                blockers.sort_by(|a, b| {
                    (&a.kind, &a.resource_id, a.count).cmp(&(&b.kind, &b.resource_id, b.count))
                });
                let changed = reported_busy.as_ref().is_none_or(
                    |(previous_code, previous): &(
                        &str,
                        Vec<opengeni_agent_platform::UpdateBlocker>,
                    )| {
                        *previous_code != code
                            || previous
                                .iter()
                                .map(|b| (&b.kind, &b.resource_id))
                                .ne(blockers.iter().map(|b| (&b.kind, &b.resource_id)))
                    },
                );
                if changed || last_busy_report.elapsed() >= Duration::from_secs(60) {
                    info!(
                        reason = code,
                        ?blockers,
                        "self-update is waiting for retained work"
                    );
                    // Say what the update is waiting for, once per reason.
                    publish_agent_update_progress(
                        &reporter.client(),
                        &events_subject,
                        &agent_id,
                        &update,
                        v1::AgentUpdateStage::WaitingForIdle,
                        "",
                        code,
                        true,
                        false,
                        &blockers,
                    )
                    .await;
                    reported_busy = Some((code, blockers));
                    last_busy_report = tokio::time::Instant::now();
                }
                tokio::select! {
                    () = tokio::time::sleep(UPDATE_IDLE_RECHECK) => {}
                    () = shutdown.notified() => {}
                }
            }

            // Held to the end: from here the update either execs its successor
            // or reports its failure.
            let _swapping = UpdateStep::begin(&update_steps);
            let (phase_tx, mut phase_rx) = tokio::sync::mpsc::unbounded_channel();
            let prepared = prepared.expect("the idle wait exits only with a prepared release");
            let apply = tokio::task::spawn_blocking(move || {
                crate::update::apply_prepared(prepared, |phase| {
                    let _ = phase_tx.send(phase);
                })
            });
            tokio::pin!(apply);
            let result = loop {
                tokio::select! {
                    phase = phase_rx.recv() => {
                        let Some(phase) = phase else { continue; };
                        let stage = match phase {
                            crate::update::ManagedUpdatePhase::Downloading => v1::AgentUpdateStage::Downloading,
                            crate::update::ManagedUpdatePhase::Verifying => v1::AgentUpdateStage::Verifying,
                            crate::update::ManagedUpdatePhase::Applying => v1::AgentUpdateStage::Applying,
                        };
                        publish_agent_update_progress(
                            &reporter.client(), &events_subject, &agent_id, &update, stage, "", "", false, false, &[],
                        ).await;
                    }
                    joined = &mut apply => break joined,
                }
            };

            #[cfg(unix)]
            let result = match (result, handover.as_ref()) {
                (Ok(Ok(applied)), Some(handover)) => {
                    match hand_over_for_update(
                        &engine,
                        handover,
                        adoption_platform.as_ref(),
                        &frame_lanes,
                        &from_version,
                        &update_drain,
                        &update.operation_id,
                    )
                    .await
                    {
                        Ok(()) => Ok(Ok(applied)),
                        // Everything keeps running here; the next attempt
                        // re-applies the same verified version.
                        Err(code) => Ok(Err(code.to_string())),
                    }
                }
                (result, _) => result,
            };
            match result {
                Ok(Ok(applied)) => {
                    let client = reporter.client();
                    publish_agent_update_progress(
                        &client,
                        &events_subject,
                        &agent_id,
                        &update,
                        v1::AgentUpdateStage::Restarting,
                        &applied.expected_sha256,
                        "",
                        false,
                        false,
                        &[],
                    )
                    .await;
                    let _ = client.flush().await;
                    start_verified_update(&shutdown);
                }
                Ok(Err(code)) => {
                    if let Some(backend) = browser_control.as_ref() {
                        if backend.release_update(&update.operation_id).await.is_err() {
                            warn!("browser controller update fence could not be released");
                        }
                    }
                    let rolled_back = matches!(
                        code.as_str(),
                        "startup_preflight_failed_rolled_back"
                            | "update_receipt_persist_failed_rolled_back"
                            | "signed_app_update_failed_rolled_back"
                    );
                    publish_agent_update_progress(
                        &reporter.client(),
                        &events_subject,
                        &agent_id,
                        &update,
                        v1::AgentUpdateStage::Failed,
                        "",
                        &code,
                        !rolled_back,
                        rolled_back,
                        &[],
                    )
                    .await;
                    update_drain.finish_update(&update.operation_id);
                }
                Err(error) => {
                    if let Some(backend) = browser_control.as_ref() {
                        if backend.release_update(&update.operation_id).await.is_err() {
                            warn!("browser controller update fence could not be released");
                        }
                    }
                    warn!(%error, "self-update worker failed");
                    publish_agent_update_progress(
                        &reporter.client(),
                        &events_subject,
                        &agent_id,
                        &update,
                        v1::AgentUpdateStage::Failed,
                        "",
                        "update_worker_failed",
                        true,
                        false,
                        &[],
                    )
                    .await;
                    update_drain.finish_update(&update.operation_id);
                }
            }
        });
    }

    /// Accepts the process-global updater without retaining a synchronous mutex
    /// guard across an async reply, and without fencing work: the update waits
    /// for idle. The same operation id is response-idempotent; a different
    /// operation is rejected until the owner finishes or restarts, unless the
    /// enrollment that asked for the waiting update asks again (it gave the
    /// earlier operation up as lost) and replaces it.
    fn reserve_update_operation(&self, operation_id: &str, requester: &str) -> UpdateReservation {
        self.update_drain.accept_update(operation_id, requester)
    }

    /// Spawns an `OpStart` onto its own task (admission may park) with the
    /// frame sink bound to the op's subject on the link's CURRENT bulk lane
    /// (`None` between generations — frames drop and OpAttach replay heals;
    /// fire-and-forget by protocol design).
    #[allow(clippy::too_many_arguments)] // a routing seam; bundling would just rename the parts
    fn spawn_op_start(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        request: &ControlRequest,
        start: v1::OpStart,
        resource_policy: Option<v1::OperationResourcePolicy>,
        reply: async_nats::Subject,
        label: &'static str,
        reservation: WorkReservation,
        rpc_tasks: &mut JoinSet<()>,
    ) {
        let max_payload = client.server_info().max_payload;
        let client = client.clone();
        let engine = self.engine.clone();
        let platform = link.platform.clone();
        let ctx = self.ctx(link, max_payload);
        let scope = link.connection_id.clone();
        let request_id = request.request_id.clone();
        let (request_epoch, held_epoch) = (request.epoch, ctx.epoch);
        let subject = link.op_subject(&request_id);
        // Only a link that can continue jobs across an update tags them.
        let frame_subject = self.handover_enabled().then(|| subject.clone());
        let sink = bulk_frame_sink(link.bulk_tx.clone(), subject, self.engine.clone());
        let completion_sink = control_event_sink(link.control.clone(), link.events_subject());
        spawn_admitted_rpc(rpc_tasks, reservation, async move {
            let response = if request_epoch != 0 && request_epoch < held_epoch {
                dispatch::fenced_reply(request_id, request_epoch, held_epoch)
            } else {
                crate::ops::serve_op_start_scoped_with_policy(
                    &engine,
                    &platform,
                    &scope,
                    sink,
                    request_id,
                    start,
                    resource_policy,
                    frame_subject,
                    Some(completion_sink),
                )
                .await
            };
            publish_response(&client, reply, response, label, max_payload).await;
        });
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

    /// Dials one connection unless the link stops or a reconnect is asked
    /// for first. A server that accepts the socket but never sends `INFO`
    /// holds a dial indefinitely, so neither waits behind one; a reconnect
    /// abandons the dial and the link dials afresh at once.
    async fn dial(
        &self,
        link: &WorkspaceLink<P>,
        reconnect: &mut tokio::sync::watch::Receiver<u64>,
    ) -> Result<(Result<ConnectedNats, SupervisorError>, String), ConnectionOutcome> {
        let bearer = link.nats_bearer.borrow().clone();
        tokio::select! {
            biased;
            () = self.link_stop_notified(link) => Err(ConnectionOutcome::CleanShutdown),
            Ok(()) = reconnect.changed() => Err(ConnectionOutcome::Reconnect),
            result = self.connect_with_bearer(link, &bearer) => Ok((result, bearer)),
        }
    }

    /// Dials a generation's bulk connection after its hello is out, so a
    /// stop during the dial is announced like any other.
    async fn dial_bulk(
        &self,
        link: &WorkspaceLink<P>,
        control: &async_nats::Client,
        reconnect: &mut tokio::sync::watch::Receiver<u64>,
    ) -> Result<ConnectedNats, ConnectionOutcome> {
        match self.dial(link, reconnect).await {
            Ok((Ok(connection), _)) => Ok(connection),
            // A rejected credential pauses retries until renewal, as on the
            // control connection, rather than redialing in a storm.
            Ok((Err(SupervisorError::Authentication(_)), bearer)) => {
                Err(ConnectionOutcome::AuthenticationRejected(bearer))
            }
            Ok((Err(e), _)) => Err(ConnectionOutcome::Disconnected(format!(
                "bulk dial failed: {e}"
            ))),
            Err(ConnectionOutcome::CleanShutdown) => {
                self.announce_going_offline(link, control).await;
                Err(ConnectionOutcome::CleanShutdown)
            }
            Err(outcome) => Err(outcome),
        }
    }

    /// Dials NATS presenting the enrollment BEARER as the connect auth-token (the
    /// AUTH-CALLOUT model, / M-AUTH): the server delegates to the
    /// control-plane callout responder, which validates the bearer and returns a
    /// process-scoped user JWT — so this connection can pub/sub ONLY its exact
    /// `agent.<ws>.<id>.connection.<instance>.>` subtree (and publish reply inboxes).
    /// The URL(s) are `wss://` (the relay-symmetric
    /// TLS ingress); async-nats's default features include the websocket transport,
    /// so a `wss://` server URL rides the same TLS endpoint as the relay with no
    /// separate TCP load balancer.
    ///
    /// Per §10.6 we run our OWN supervised reconnect (full-jitter), so we minimize
    /// the client's internal retry and treat a drop as a return to the outer loop
    /// where the backoff lives. NOTE: async-nats treats `max_reconnects(Some(0))` as
    /// `None` (= UNLIMITED internal retry, the opposite of what we want), so we pass
    /// `Some(1)` — the minimal value that still surfaces a sustained outage to our
    /// supervised loop rather than letting the client silently retry forever.
    ///
    /// A rejected bearer surfaces as [`SupervisorError::Authentication`]. The
    /// link stays paused until renewal or explicit reconnect supplies credentials;
    /// transport failures alone use the reconnect backoff.
    async fn connect_with_bearer(
        &self,
        link: &WorkspaceLink<P>,
        bearer: &str,
    ) -> Result<ConnectedNats, SupervisorError> {
        // A compute agent dials its own host, which authenticates the sandbox
        // on its link; it presents no credential.
        if link.compute.is_none() && bearer.is_empty() {
            // No bearer means the control plane never minted one (an enrollment from
            // before the credential plane was configured). Surface a clear, typed
            // disconnect rather than dial with an empty token the callout will deny.
            return Err(SupervisorError::Authentication(
                "no enrollment bearer; re-enroll to obtain a control-plane credential".to_string(),
            ));
        }
        let connection_id = link.connection_id.clone();
        let transport_lost = TransportLossSignal::default();
        let event_transport_lost = transport_lost.clone();
        let opts = if link.compute.is_some() {
            async_nats::ConnectOptions::new()
        } else {
            async_nats::ConnectOptions::new().token(bearer.to_owned())
        };
        let opts = opts
            .name(format!(
                "opengeni-agent/connection/{}",
                link.connection_instance_id
            ))
            // See the note above: Some(1), NOT 0 (which means unlimited).
            .max_reconnects(Some(1))
            // A clustered NATS advertises its servers' internal addresses as bare
            // host:port, which the client would dial as plain `nats://` and send
            // the bearer to. Only ever dial the configured TLS URL.
            .ignore_discovered_servers()
            .event_callback(move |event| {
                let connection_id = connection_id.clone();
                let transport_lost = event_transport_lost.clone();
                async move {
                    match event {
                        async_nats::Event::Disconnected => {
                            warn!(%connection_id, "nats event: disconnected");
                            transport_lost.request(TransportLossKind::Disconnected);
                        }
                        async_nats::Event::Connected => {
                            info!(%connection_id, "nats event: connected");
                        }
                        async_nats::Event::ClientError(e) => {
                            warn!(%connection_id, error = %e, "nats client error");
                        }
                        async_nats::Event::ServerError(e) => {
                            if message_is_expected_credential_rotation(&e.to_string()) {
                                info!(%connection_id, "nats user credential expired as scheduled");
                                transport_lost.request(TransportLossKind::CredentialRotation);
                            } else {
                                warn!(%connection_id, error = %e, "nats server error");
                            }
                        }
                        other => debug!(%connection_id, ?other, "nats event"),
                    }
                }
            });

        let client = async_nats::connect_with_options(link.creds.nats_urls.clone(), opts)
            .await
            .map_err(|e| {
                // A compute host refuses a link it does not serve yet (a stale
                // epoch, an invalid ticket, a sandbox it no longer holds) with
                // the same authorization error. A compute link has no credential
                // to renew, so that refusal is a disconnect: the link backs off
                // and dials again at once when its host asks it to reconnect.
                if link.compute.is_none() && is_authentication_error(&e) {
                    SupervisorError::Authentication(e.to_string())
                } else {
                    SupervisorError::Connect(e.to_string())
                }
            })?;
        Ok(ConnectedNats {
            owner: NatsConnectionOwner(client.clone()),
            client,
            transport_lost,
        })
    }

    #[cfg(test)]
    async fn connect(&self, link: &WorkspaceLink<P>) -> Result<ConnectedNats, SupervisorError> {
        let bearer = link.nats_bearer.borrow().clone();
        self.connect_with_bearer(link, &bearer).await
    }

    /// Publishes the connect [`Hello`] on the events subject and folds the
    /// assigned epoch into the shared cell. The hello carries the resume token so
    /// the control plane recognizes a reconnect and fences by epoch.
    async fn send_hello(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
    ) -> Result<(), async_nats::PublishError> {
        let identity = link.platform.host_identity();
        let completed_update = match crate::update::load_completed_update_receipt() {
            Ok(receipt) => receipt,
            Err(error_code) => {
                warn!(%error_code, "ignoring invalid managed-update receipt");
                None
            }
        };
        let hello = Hello {
            agent_id: link.creds.agent_id.clone(),
            workspace_id: link.creds.workspace_id.clone(),
            agent_version: self.agent_version.clone(),
            os: identity.os as i32,
            arch: identity.arch as i32,
            machine_name: hostname_or_default(),
            workspace_root: link.platform.workspace_root(),
            capabilities: Some(self.capabilities(link).await),
            update_channel: link.creds.update_channel.clone(),
            resume_token: link.creds.resume_token.clone(),
            binary_sha256: self.binary_sha256.clone(),
            completed_update_operation_id: completed_update
                .as_ref()
                .map_or_else(String::new, |receipt| receipt.operation_id.clone()),
            completed_update_target_version: completed_update
                .as_ref()
                .map_or_else(String::new, |receipt| receipt.target_version.clone()),
            completed_update_binary_sha256: completed_update
                .as_ref()
                .map_or_else(String::new, |receipt| receipt.binary_sha256.clone()),
        };
        // The hello is its own message (not an AgentEvent oneof member): it is
        // published on the dedicated hello subject the control plane listens on,
        // which replies (out of band) with a HelloAck whose epoch we adopt. Until
        // that arrives we hold the last persisted epoch so dispatch can fence.
        link.epoch.store(link.creds.last_known_epoch);
        client
            .publish(link.hello_subject(), hello.encode_to_vec().into())
            .await?;
        client.flush().await.ok();
        debug!(epoch = link.epoch.load(), "sent hello");
        Ok(())
    }

    /// The agent's advertised capabilities. Channel-A (exec/fs/git) is always
    /// available on a connected agent. The M8 stream surfaces are now served: `pty`
    /// is true whenever a relay stream registrar is wired (the supervisor always
    /// wires one); `desktop` is true when the host has a probeable display (a real
    /// screen or an Xvfb virtual framebuffer) — otherwise the control plane degrades
    /// the desktop cell to `display_unavailable`. The probed [`Display`] detail
    /// rides along so the UI can size the viewer + show the virtual flag.
    async fn capabilities(&self, link: &WorkspaceLink<P>) -> v1::Capabilities {
        // `probe()` does a synchronous x11rb connect; run it on the blocking pool so
        // a wedged X server cannot stall this async connect task (mirrors
        // `Platform::desktop_ensure`).
        let desktop = link.platform.desktop();
        // Probe the display AND the CAPTURE PREFLIGHT together on the blocking pool
        // (both are synchronous OS calls): a display can physically exist while the OS
        // withholds the screen-capture grant (macOS Screen Recording / TCC), in which
        // case capture would yield nothing and the model would see a blank.
        let screen_control_off = self.screen_control_off;
        let (display, capture_blocked, mac_permissions) = tokio::task::spawn_blocking(move || {
            (
                desktop.probe(),
                desktop.capture_blocked_reason(),
                // Nothing to ask for while screen control is off.
                (!screen_control_off)
                    .then(mac_desktop_permissions)
                    .flatten(),
            )
        })
        .await
        .unwrap_or((None, None, None));
        let has_relay = link.platform.stream_registry().is_some();
        // A desktop is available only when a display probes, we can stream it, AND the
        // OS actually permits capture. Advertising `desktop: true` on a machine that
        // cannot capture is exactly how the 0.1.3 incident hid — the capability was
        // claimed, the capture then failed, and the model saw a blank. When capture is
        // blocked we report `desktop: false` and carry the actionable reason so the
        // control plane degrades the cell with a legible hint.
        let can_capture = display.is_some() && capture_blocked.is_none();
        v1::Capabilities {
            exec: true,
            filesystem: true,
            git: true,
            // A PTY can be opened whenever the relay registrar is wired.
            pty: has_relay,
            desktop: has_relay && can_capture,
            consented_whole_machine: link.creds.consented_whole_machine,
            consented_screen_control: link.creds.consented_screen_control
                && !self.screen_control_off,
            display,
            desktop_unavailable_reason: capture_blocked.unwrap_or_default(),
            // The op engine is wired: OpStart/OpCancel/OpQuery/OpAttach are
            // served, frames publish on the bulk lane, acks route to pumps.
            // The server uses this path iff its own feature flag is also on
            // (PROTOCOL.md §Compatibility — no flag day, rollback safe).
            op_stream: true,
            browser_bridge: self.browser_bridge.is_some(),
            operation_resource_policy: link.platform.operation_resource_policy_supported(),
            operation_cpu_quota: link.platform.operation_cpu_quota_supported(),
            transactional_fs_write: link.platform.transactional_fs_write_supported(),
            transactional_fs_write_machine: link.platform.transactional_fs_write_supported(),
            // Opengeni compute keeps a sandbox's enrollment; its agent has nothing
            // to renew.
            credential_renew: link.compute.is_none(),
            mac_permissions,
            browser_control_http: link.platform.browser_control_http_supported(),
            // Linux agents running as root switch user per request.
            run_as: link.platform.run_as_supported(),
            // OpRelease is served: a release is confirmed in its answer.
            op_release: true,
            // ExecRequest.github_gateway is honored: gh in that one command
            // reaches GitHub through a private proxy to the Opengeni gateway.
            // Not where Unix sockets don't work (Windows before 10 1803): gh
            // there keeps the machine's login, as with an older agent.
            github_gateway_proxy: opengeni_agent_platform::github_gateway_proxy_supported(),
            app_managed_update: crate::update::app_manages_update().then_some(true),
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

    /// One heartbeat on the control connection, with the completions and
    /// inventory the connection still owes: a few bytes each, never queued
    /// behind output frames on the bulk lane.
    async fn beat(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        seq: u64,
    ) -> Result<(), String> {
        self.send_heartbeat(link, client, seq)
            .await
            .map_err(|e| format!("heartbeat failed: {e}"))?;
        report_retained_events(
            &self.engine,
            client,
            &link.connection_id,
            &link.events_subject(),
        )
        .await
        .map_err(|e| format!("completion report failed: {e}"))
    }

    /// Publishes a heartbeat AgentEvent carrying a metrics sample (§10.7).
    async fn send_heartbeat(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        seq: u64,
    ) -> Result<(), async_nats::PublishError> {
        // The metrics sample comes from the background cache — the sampler's
        // /proc/stat CPU delta blocks ~200ms, and awaiting it here would
        // head-of-line-block every rpc arriving during a heartbeat (invariant
        // #4 violation, found live by harness scenario E3). A not-yet-filled
        // cache degrades to a default sample (a metrics gap is never fatal).
        let metrics = self.metrics.read().expect("metrics lock").clone();
        // The upward capacity report (LIMITS-DOCTRINE: the runner holds no
        // concurrency policy — the server paces against these figures).
        let capacity = self.engine.capacity();
        let admission = self.engine.admission_snapshot();
        let event = AgentEvent {
            agent_id: link.creds.agent_id.clone(),
            event: Some(Event::Heartbeat(Heartbeat {
                seq,
                uptime_ms: millis_u64(self.started.elapsed()),
                active_sessions: 0,
                metrics: Some(metrics),
                draining: false,
                capacity: Some(v1::HostCapacitySample {
                    mem_available_bytes: capacity.mem_available_bytes,
                    disk_free_bytes: capacity.disk_free_bytes,
                    fd_headroom: capacity.fd_headroom,
                    pid_headroom: capacity.pid_headroom,
                    nproc: capacity.nproc,
                }),
                admission: Some(v1::AdmissionTelemetry {
                    light_running: admission.light_running as u64,
                    light_queued: admission.light_queued as u64,
                    heavy_running: admission.heavy_running as u64,
                    heavy_queued: admission.heavy_queued as u64,
                    live_ops: self.engine.live_ops() as u64,
                    op_frames_dropped_total: self.engine.frames_dropped_total(),
                    evicted_unacked_total: self.engine.registry_counters().evicted_unacked_total,
                }),
                attached_browser_inventory: self
                    .browser_bridge
                    .as_ref()
                    .map(BrowserBridgeInventory::snapshot),
                desktop_status: link
                    .desktop_status
                    .read()
                    .expect("desktop status lock")
                    .clone(),
            })),
        };
        client
            .publish(link.events_subject(), event.encode_to_vec().into())
            .await
    }

    /// Publishes a clean [`GoingOffline`] event so the lease flips offline
    /// immediately (§23.0), then waits for the server to confirm it has it
    /// before the connection closes.
    async fn announce_going_offline(&self, link: &WorkspaceLink<P>, client: &async_nats::Client) {
        // Removing a link or stopping the daemon retires the runner. Replacing
        // settings on the same exact link does not: GoingOffline would clear
        // its DB claim, bump the generation on reconnect and allow inventory
        // to discard live foreground work (or the reaper to mark it lost).
        if link.reconfiguring.load(Ordering::Acquire) && !self.shutdown.is_requested() {
            return;
        }
        #[cfg(unix)]
        let handing_over = self
            .handover
            .as_ref()
            .is_some_and(|handover| handover.is_pending());
        #[cfg(not(unix))]
        let handing_over = false;
        // Handing running commands over commits the replacement; otherwise a
        // stop may still overtake a restart until the process is replaced.
        let updating = if handing_over {
            self.shutdown.seal_update()
        } else {
            self.shutdown.is_update()
        };
        #[cfg(unix)]
        if updating && handing_over {
            // Running commands continue in the successor image on this same
            // connection instance: to the server this is a short reconnect,
            // not a machine going offline.
            let _ = client.flush().await;
            info!("handing running commands to the updated agent; reconnecting shortly");
            return;
        }
        let event = AgentEvent {
            agent_id: link.creds.agent_id.clone(),
            event: Some(Event::GoingOffline(GoingOffline {
                reason: if updating {
                    GoingOfflineReason::Update as i32
                } else {
                    GoingOfflineReason::UserStop as i32
                },
                message: if updating && self.shutdown.is_manual_restart() {
                    "restarting onto the installed binary".to_string()
                } else if updating {
                    "verified self-update installed; replacing agent process".to_string()
                } else {
                    "agent stopped (foreground run ended)".to_string()
                },
            })),
        };
        // A flush only writes the event to the socket, and the connection
        // closes right after this; on Windows, closing right after a flush
        // has lost the event. The server answers the PING sent right behind
        // the event, on the same connection, only after handling the event.
        // A server that doesn't answer in time doesn't hold up the stop.
        let announcement =
            client.publish_round_trip(link.events_subject(), event.encode_to_vec().into());
        match tokio::time::timeout(GOING_OFFLINE_CONFIRMATION, announcement).await {
            Ok(Ok(())) => info!("announced going-offline; closing cleanly"),
            Ok(Err(error)) => warn!(%error, "server did not confirm going-offline; closing"),
            Err(_) => warn!("server did not confirm going-offline in time; closing"),
        }
    }
}

/// How a decoded control RPC is served.
enum Route {
    /// Answered inline on the serve loop — liveness never enters admission.
    Liveness,
    /// Starts an op-stream job (admission may park; runs on its own task).
    OpStart(v1::OpStart),
    /// Op-control (cancel/query/attach): engine state + routing only — served
    /// inline like liveness (admission gates job STARTS, never byte flow).
    OpControl,
    /// Process-global signed self-update, coordinated outside host admission.
    AgentUpdate(v1::AgentUpdateApplyRequest),
    /// Renew this connection's credentials now; touches no host work.
    CredentialRenew,
    /// Runs on its own task behind an engine admission ticket of this class.
    Work(JobClass),
}

/// Classifies a decoded RPC. Request/reply platform work is light; `ping`
/// bypasses admission entirely (liveness ⊥ work — invariant #4).
fn classify(request: &ControlRequest) -> Route {
    use v1::control_request::Op;
    match &request.op {
        Some(Op::Ping(_)) => Route::Liveness,
        Some(Op::OpStart(start)) => Route::OpStart(start.clone()),
        Some(Op::OpCancel(_) | Op::OpQuery(_) | Op::OpAttach(_) | Op::OpRelease(_)) => {
            Route::OpControl
        }
        Some(Op::AgentUpdateApply(update)) => Route::AgentUpdate(update.clone()),
        Some(Op::CredentialRenew(_)) => Route::CredentialRenew,
        _ => Route::Work(JobClass::Light),
    }
}

/// Serves the three operation-control messages against one connection's local
/// namespace. Keeping this outside `route_message` makes the transport router
/// a compact policy table instead of embedding protocol mechanics in it.
fn serve_op_control(
    engine: &Arc<Engine>,
    scope: &str,
    request_id: String,
    request: &ControlRequest,
) -> ControlResponse {
    use v1::control_request::Op;
    match &request.op {
        Some(Op::OpCancel(cancel)) => {
            crate::ops::serve_op_cancel_scoped(engine, scope, request_id, cancel)
        }
        Some(Op::OpQuery(query)) => {
            crate::ops::serve_op_query_scoped(engine, scope, request_id, query)
        }
        Some(Op::OpAttach(attach)) => {
            crate::ops::serve_op_attach_scoped(engine, scope, request_id, attach)
        }
        Some(Op::OpRelease(release)) => {
            crate::ops::serve_op_release_scoped(engine, scope, request_id, release)
        }
        _ => unreachable!("classified OpControl"),
    }
}

/// The three macOS desktop permissions, read without prompting. `None` off
/// macOS desktop builds, where the control plane must treat them as unknown.
#[cfg(all(target_os = "macos", feature = "macos-desktop"))]
#[allow(clippy::unnecessary_wraps)] // Shared signature with the non-macOS implementation below.
fn mac_desktop_permissions() -> Option<v1::MacDesktopPermissions> {
    let grants = opengeni_agent_platform::desktop_grants();
    Some(v1::MacDesktopPermissions {
        screen_recording: grants.screen_recording,
        accessibility: grants.accessibility,
        input_monitoring: grants.input_monitoring,
    })
}

#[cfg(not(all(target_os = "macos", feature = "macos-desktop")))]
fn mac_desktop_permissions() -> Option<v1::MacDesktopPermissions> {
    None
}

/// The reply to a CredentialRenewRequest. Failures carry a stable
/// `failure_code` so the control plane can explain them without parsing text.
fn credential_renew_response(
    request_id: String,
    outcome: Result<bool, RenewNowError>,
) -> v1::ControlResponse {
    match outcome {
        Ok(consented_screen_control) => v1::ControlResponse {
            request_id,
            error: None,
            result: Some(v1::control_response::Result::CredentialRenew(
                v1::CredentialRenewResponse {
                    renewed: true,
                    consented_screen_control,
                },
            )),
        },
        Err(error) => {
            let mut detail = HashMap::new();
            detail.insert("failure_code".to_string(), error.code().to_string());
            v1::ControlResponse {
                request_id,
                error: Some(v1::AgentError {
                    code: v1::ErrorCode::Os as i32,
                    message: format!("credential renewal failed: {}", error.code()),
                    retryable: error.retryable(),
                    detail,
                }),
                result: None,
            }
        }
    }
}

fn update_unavailable_response(request_id: String, drain: &UpdateDrain) -> v1::ControlResponse {
    let mut response = update_error_response(request_id, drain.unavailable_code(), true);
    if let Some(reason) = drain.unavailable_reason() {
        warn!(%reason, "self-update admission unavailable");
        let error = response.error.as_mut().expect("update error response");
        error.message.clone_from(&reason);
        error.detail.insert("cleanup_reason".into(), reason);
    }
    response
}

fn update_error_response(
    request_id: String,
    failure_code: &str,
    retryable: bool,
) -> v1::ControlResponse {
    let mut detail = HashMap::new();
    detail.insert("failure_code".to_string(), failure_code.to_string());
    v1::ControlResponse {
        request_id,
        error: Some(v1::AgentError {
            code: if retryable {
                v1::ErrorCode::Draining as i32
            } else {
                v1::ErrorCode::Protocol as i32
            },
            message: format!("self-update request rejected: {failure_code}"),
            retryable,
            detail,
        }),
        result: None,
    }
}

#[allow(clippy::too_many_arguments)]
async fn publish_agent_update_progress(
    client: &async_nats::Client,
    subject: &str,
    agent_id: &str,
    update: &v1::AgentUpdateApplyRequest,
    stage: v1::AgentUpdateStage,
    expected_binary_sha256: &str,
    error_code: &str,
    retryable: bool,
    rolled_back: bool,
    blockers: &[opengeni_agent_platform::UpdateBlocker],
) {
    // This event is enrollment-wide, unlike the individual controller scopes.
    // Never export private session IDs; bound the snapshot across all scopes.
    let mut counts = std::collections::BTreeMap::<String, u32>::new();
    for blocker in blockers {
        let kind = if counts.contains_key(&blocker.kind) || counts.len() < 32 {
            blocker.kind.clone()
        } else {
            "other_work".to_owned()
        };
        let count = counts.entry(kind).or_default();
        *count = count.saturating_add(blocker.count);
    }
    let event = AgentEvent {
        agent_id: agent_id.to_string(),
        event: Some(Event::AgentUpdateProgress(v1::AgentUpdateProgress {
            operation_id: update.operation_id.clone(),
            target_version: update.target_version.clone(),
            stage: stage as i32,
            expected_binary_sha256: expected_binary_sha256.to_string(),
            error_code: error_code.to_string(),
            retryable,
            rolled_back,
            blockers: counts
                .into_iter()
                .map(|(kind, count)| v1::AgentUpdateBlocker {
                    kind,
                    resource_id: String::new(),
                    count,
                })
                .collect(),
        })),
    };
    if let Err(error) = client
        .publish(subject.to_string(), event.encode_to_vec().into())
        .await
    {
        warn!(%error, operation_id = %update.operation_id, ?stage, "failed to publish self-update progress");
    }
}

/// Samples host capacity, applying the harness-only injected figures
/// (E12 scaling probes) when the test-overrides env is active.
fn sampled_capacity(spool_root: &std::path::Path) -> opengeni_agent_engine::HostCapacity {
    let mut capacity = crate::capacity::sample(spool_root);
    let overrides = crate::overrides::get();
    if let Some(v) = overrides.capacity_mem_bytes {
        capacity.mem_available_bytes = v;
    }
    if let Some(v) = overrides.capacity_disk_bytes {
        capacity.disk_free_bytes = v;
    }
    capacity
}

/// The engine's periodic housekeeping, for the run's lifetime: registry GC +
/// queue-wait expiry every tick; a fresh host-capacity sample (budgets track
/// the host — rule R's "periodically refreshed") on the slower cadence.
async fn housekeeping_loop(engine: Arc<Engine>) {
    let tick = crate::overrides::get()
        .housekeeping_tick_ms
        .map_or(HOUSEKEEPING_TICK, Duration::from_millis);
    let mut ticker = tokio::time::interval(tick);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut last_sample = Instant::now();
    loop {
        ticker.tick().await;
        engine.gc_tick();
        if last_sample.elapsed() >= CAPACITY_RESAMPLE {
            last_sample = Instant::now();
            let spool_root = engine.spool_root().to_path_buf();
            if let Ok(capacity) =
                tokio::task::spawn_blocking(move || crate::capacity::sample(&spool_root)).await
            {
                engine.refresh_capacity(capacity);
            }
        }
    }
}

/// Dispatch one already-decoded request and publish its typed response. This
/// function owns no connection-generation state. The generation waits on its
/// independently retained execution; disconnect does not cancel accepted work. (No duration
/// policing here: an op producing output is healthy at any age — the
/// LIMITS-DOCTRINE health rule; liveness is the op-stream progress cadence.)
async fn serve_request<P: Platform>(
    client: &async_nats::Client,
    reply: async_nats::Subject,
    request: ControlRequest,
    platform: &Arc<P>,
    ctx: &DispatchContext,
    max_payload: usize,
) {
    let label = op_label(&request);
    let request_id = request.request_id.clone();
    let started = Instant::now();
    let response = dispatch::dispatch(request, platform, ctx).await;
    debug!(
        request_id = %request_id,
        op = label,
        elapsed_ms = millis_u64(started.elapsed()),
        "served control rpc"
    );
    publish_response(client, reply, response, label, max_payload).await;
}

/// Generation tasks wait on, but do not own, accepted physical work. Dropping
/// their JoinHandle detaches the actual worker; its guard covers execution and
/// transport settlement on the original client, even after another link updates.
fn spawn_admitted_rpc<F>(tasks: &mut JoinSet<()>, reservation: WorkReservation, work: F)
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let receipt = crate::rpc_replay::current();
    let actual = tokio::spawn(crate::rpc_replay::scope(
        receipt,
        opengeni_agent_platform::with_work_reservation(Some(reservation), work),
    ));
    tasks.spawn(async move {
        if let Err(error) = actual.await {
            warn!(%error, "accepted control worker ended without a complete receipt");
        }
    });
}

/// Encode and publish a response with the generic negotiated-payload guard. A
/// payload failure remains an operation-level typed outcome and never changes
/// heartbeat or machine-liveness state.
async fn publish_response(
    client: &async_nats::Client,
    reply: async_nats::Subject,
    response: v1::ControlResponse,
    label: &'static str,
    max_payload: usize,
) {
    let reservation = opengeni_agent_platform::current_work_reservation();
    let request_id = response.request_id.clone();
    let encoded = response.encode_to_vec();
    let payload = if max_payload > 0 && encoded.len() > max_payload {
        warn!(
            request_id = %request_id,
            op = label,
            encoded_bytes = encoded.len(),
            max_payload,
            liveness_affected = false,
            "reply exceeds negotiated max payload; replacing it with typed error"
        );
        dispatch::oversized_reply_error(request_id, label, encoded.len(), max_payload)
            .encode_to_vec()
    } else {
        encoded
    };

    if let Some(receipt) = crate::rpc_replay::current() {
        receipt.complete(payload, reservation);
        receipt.deliver(client, reply).await;
    } else if let Some(_reservation) = reservation {
        // Attach the reply's receipt to its actual publication command. A
        // reconnect must fail that receipt rather than redeem it on a socket
        // that never wrote the old reply. This is not a consumer storage ACK.
        if let Err(flush_error) = client.publish_with_flush(reply, payload.into()).await {
            warn!(error = %flush_error, op = label, "control rpc reply transport did not settle");
        }
    } else {
        let mut headers = async_nats::HeaderMap::new();
        headers.insert("Opengeni-Control-Replay", "2");
        if let Err(publish_error) = client
            .publish_with_headers(reply, headers, payload.into())
            .await
        {
            warn!(error = %publish_error, op = label, "failed to publish control rpc reply");
        }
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
    RotateTo(Box<PreparedNats>),
    /// A reconnect was asked for ([`ReconnectSignal`]): dial again at once.
    Reconnect,
    /// A clean shutdown was requested; the run loop should exit.
    CleanShutdown,
}

impl ConnectionOutcome {
    fn reason(&self) -> &'static str {
        match self {
            Self::CleanShutdown => "shutdown",
            Self::CredentialRotation | Self::RotateTo(_) => "credential_rotation",
            Self::Reconnect => "reconnect",
            Self::AuthenticationRejected(_) => "authentication_rejected",
            Self::Disconnected(_) => "disconnect",
        }
    }
}

/// A short label for the op in a `ControlRequest`, for structured logs. Never
/// logs payload contents (no secret leakage, §10.6).
fn op_label(req: &ControlRequest) -> &'static str {
    use v1::control_request::Op;
    match &req.op {
        Some(Op::Ping(_)) => "ping",
        Some(Op::Hello(_)) => "hello",
        Some(Op::Resume(_)) => "resume",
        Some(Op::FsRead(_)) => "fs_read",
        Some(Op::FsWrite(_)) => "fs_write",
        Some(Op::FsList(_)) => "fs_list",
        Some(Op::FsMkdir(_)) => "fs_mkdir",
        Some(Op::FsMove(_)) => "fs_move",
        Some(Op::FsStat(_)) => "fs_stat",
        Some(Op::FsRemove(_)) => "fs_remove",
        Some(Op::PtyOpen(_)) => "pty_open",
        Some(Op::PtyWrite(_)) => "pty_write",
        Some(Op::PtyResize(_)) => "pty_resize",
        Some(Op::PtyClose(_)) => "pty_close",
        Some(Op::DesktopEnsure(_)) => "desktop_ensure",
        Some(Op::DesktopInput(_)) => "desktop_input",
        Some(Op::DesktopScreenshot(_)) => "desktop_screenshot",
        Some(Op::BrowserControlEnsure(_)) => "browser_control_ensure",
        Some(Op::BrowserControlHttp(_)) => "browser_control_http",
        Some(Op::BrowserControlHttpRead(_)) => "browser_control_http_read",
        Some(Op::BrowserFramesOpen(_)) => "browser_frames_open",
        Some(Op::ComputerFramesOpen(_)) => "computer_frames_open",
        Some(Op::AgentUpdateApply(_)) => "agent_update_apply",
        Some(Op::CredentialRenew(_)) => "credential_renew",
        Some(Op::Metrics(_)) => "metrics",
        Some(Op::UpdateMayProceed(_)) => "update_may_proceed",
        // Op-stream (v1.1) — wire types present; no runtime serves them yet.
        Some(Op::OpStart(_)) => "op_start",
        Some(Op::OpCancel(_)) => "op_cancel",
        Some(Op::OpQuery(_)) => "op_query",
        Some(Op::OpAttach(_)) => "op_attach",
        Some(Op::OpRelease(_)) => "op_release",
        Some(Op::WriteChunk(_)) => "write_chunk",
        None => "none",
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

/// Hands every running job to the successor image of a verified update and
/// records the manifest it will read. Refusals are retried for a while; on
/// failure every job continues in this process and nothing is written.
#[cfg(unix)]
async fn hand_over_for_update<P: Platform>(
    engine: &Arc<Engine>,
    handover: &UpdateHandover,
    platform: &P,
    lanes: &std::sync::Mutex<FrameLanes>,
    from_version: &str,
    update_drain: &Arc<UpdateDrain>,
    operation_id: &str,
) -> Result<(), &'static str> {
    let deadline = Instant::now() + HANDOVER_ATTEMPTS;
    let ops = loop {
        match engine.handover_all().await {
            Ok(ops) => break ops,
            Err(partial) => {
                adopt_ops(engine, platform, lanes, update_drain, partial);
                if Instant::now() >= deadline {
                    warn!(
                        "running commands could not be handed to the updated agent; not restarting"
                    );
                    return Err("update_handover_failed");
                }
                tokio::time::sleep(HANDOVER_RETRY).await;
            }
        }
    };
    // A carried job may have ended or failed while the binary downloaded.
    // Its cleanup is not transferable. After every job surrendered its native
    // handles, prove the remaining producers settled before committing to exec.
    while !update_drain.seal_update_with_handover(operation_id) {
        let code = if update_drain.snapshot().is_none() {
            Some(update_drain.unavailable_code())
        } else if Instant::now() >= deadline {
            Some("update_handover_failed")
        } else {
            None
        };
        if let Some(code) = code {
            warn!(reason = ?update_drain.unavailable_reason(), "producer cleanup prevented final update handover");
            adopt_ops(engine, platform, lanes, update_drain, ops);
            return Err(code);
        }
        tokio::time::sleep(HANDOVER_RETRY).await;
    }
    let manifest = crate::handover::HandoverManifest {
        nonce: uuid::Uuid::new_v4().to_string(),
        from_version: from_version.to_string(),
        connection_instance_id: handover.connection_instance_id.clone(),
        ops,
        lost_markers: engine
            .carried_markers()
            .into_iter()
            .map(crate::handover::CarriedMarker::from)
            .collect(),
        // Added once every link has stopped serving: see
        // `Supervisor::take_pending_handover`.
        reply_leases: Vec::new(),
    };
    if let Err(error) = crate::handover::write_manifest(&handover.manifest, &manifest) {
        warn!(%error, "could not record the update handover; commands keep running here");
        adopt_ops(engine, platform, lanes, update_drain, manifest.ops);
        return Err("update_handover_failed");
    }
    info!(
        commands = manifest.ops.len(),
        "handing running commands to the updated agent"
    );
    let pending = PendingHandover {
        env_value: manifest.env_value(&handover.manifest),
        execs: manifest
            .ops
            .into_iter()
            .filter_map(|op| op.job.exec)
            .collect(),
    };
    *handover.pending.lock().expect("pending handover") = Some(pending);
    Ok(())
}

/// Diagnostic counters for the same ownership layers as the admission proof.
/// They can overlap and are not a count of distinct commands.
fn native_update_blockers(
    drain: &UpdateDrain,
    engine: &Engine,
    handover: bool,
) -> Vec<opengeni_agent_platform::UpdateBlocker> {
    let Some(pending) = drain.snapshot() else {
        return vec![opengeni_agent_platform::UpdateBlocker {
            kind: "native_cleanup".into(),
            resource_id: String::new(),
            count: 1,
        }];
    };
    let admission = engine.admission_snapshot();
    let (live, running) = if handover {
        engine.handover_counts()
    } else {
        (0, 0)
    };
    [
        ("upload", pending.uploads),
        (
            "native_request",
            pending
                .routed
                .saturating_sub(if handover { pending.handover } else { 0 }),
        ),
        ("native_operation", engine.live_ops().saturating_sub(live)),
        ("native_light_running", admission.light_running),
        ("native_light_queued", admission.light_queued),
        (
            "native_heavy_running",
            admission.heavy_running.saturating_sub(running),
        ),
        ("native_heavy_queued", admission.heavy_queued),
    ]
    .into_iter()
    .filter(|(_, count)| *count > 0)
    .map(|(kind, count)| opengeni_agent_platform::UpdateBlocker {
        kind: kind.into(),
        resource_id: String::new(),
        count: u32::try_from(count).unwrap_or(u32::MAX),
    })
    .collect()
}

/// Why an update cannot proceed yet. With `handover`, jobs the update will
/// hand to its successor image do not count; anything else still does.
/// One self-update step, counted as work in progress while it is held.
struct UpdateStep(Arc<std::sync::atomic::AtomicUsize>);

impl UpdateStep {
    fn begin(steps: &Arc<std::sync::atomic::AtomicUsize>) -> Self {
        steps.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Self(steps.clone())
    }
}

impl Drop for UpdateStep {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    }
}

fn update_busy_code(
    update_drain: &UpdateDrain,
    engine: &Engine,
    handover: bool,
) -> Option<&'static str> {
    let pending = update_drain.snapshot();
    let admission = engine.admission_snapshot();
    let (handed_live, handed_running) = if handover {
        engine.handover_counts()
    } else {
        (0, 0)
    };
    match pending {
        None => Some(update_drain.unavailable_code()),
        Some(pending) if pending.uploads > 0 => Some("update_busy_uploads"),
        Some(pending)
            if pending.routed > if handover { pending.handover } else { 0 }
                // A completed child may still own an unconsumed terminal result.
                || engine.live_ops() > handed_live
                || admission.light_running > 0
                || admission.light_queued > 0
                || admission.heavy_running > handed_running
                || admission.heavy_queued > 0 =>
        {
            Some("update_busy_work")
        }
        Some(_) => None,
    }
}

#[cfg(test)]
mod tests;
