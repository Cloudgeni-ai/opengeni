//! Dialing the control plane, serving one connection generation, and rotating its credentials.

use crate::backoff::Backoff;
use futures::StreamExt as _;
use opengeni_agent_platform::Platform;
use opengeni_agent_proto::v1;
use prost::Message as _;
use std::time::{Duration, Instant};
use tokio::task::JoinSet;
use tracing::{debug, error, info, warn};

use super::lanes::{follow_compute_relay, publish_bulk_lane, ServingControl, BULK_CHANNEL_DEPTH};
use super::links::WorkspaceLink;
use super::liveness::server_silent;
use super::retired::{answer_until, RetiredControl};
use super::signals::{transport_loss_outcome, TransportLossKind, TransportLossSignal};
use super::{ConnectionOutcome, Supervisor, SupervisorError, DEFAULT_HEARTBEAT};

/// NATS reports the remaining lifetime of the user JWT on the connected socket.
pub(super) const NATS_USER_INFO: &str = "$SYS.REQ.USER.INFO";

pub(super) const NATS_ROTATION_MARGIN: Duration = Duration::from_secs(30);

/// How long one dial may take, TLS and authentication included. The client
/// bounds only opening the socket, so a network that drops during the rest, or a
/// proxy that accepts and never forwards, would hold the machine offline until
/// its agent is restarted. Generous, since a dial may try several addresses.
pub(super) const DIAL_DEADLINE: Duration = Duration::from_secs(60);

/// Whether the server itself rejected the machine's credentials.
///
/// Only the server's own answer counts. What the TLS, DNS or network layer
/// reports never does: its text can say "authentication" too, as when a
/// certificate isn't meant for a server or is issued to such a name. Taken for a
/// rejection, that would stop the machine from dialing.
pub(super) fn is_authentication_error(error: &async_nats::ConnectError) -> bool {
    match std::error::Error::source(error).and_then(|source| source.downcast_ref()) {
        Some(async_nats::ServerError::AuthorizationViolation) => true,
        Some(async_nats::ServerError::Other(message)) => message_is_authentication_denial(message),
        _ => false,
    }
}

/// Whether a server's error text denies the credentials. NATS has no code for
/// it, and an authentication timeout, which uses the same words, does not
/// establish a rejection.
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
pub(super) fn message_is_expected_credential_rotation(message: &str) -> bool {
    message
        .to_ascii_lowercase()
        .contains("user authentication expired")
}

pub(super) struct ConnectedNats {
    pub(super) client: async_nats::Client,
    pub(super) transport_lost: TransportLossSignal,
    pub(super) owner: NatsConnectionOwner,
}

pub(super) struct NatsSubscriptions {
    pub(super) rpc: async_nats::Subscriber,
    pub(super) replay: async_nats::Subscriber,
    pub(super) ack: async_nats::Subscriber,
}

/// Both authenticated sockets and all subscriptions are ready before the old
/// generation is detached. Only the supervisor's single serving loop dispatches.
pub(super) struct PreparedNats {
    pub(super) control: ConnectedNats,
    pub(super) bulk: ConnectedNats,
    pub(super) subscriptions: NatsSubscriptions,
    pub(super) lifetime: Option<CredentialLifetime>,
}

/// When a socket's credential is due for replacement, and when the broker
/// disconnects it. Neither is ever later than the broker's own deadline.
#[derive(Clone, Copy)]
pub(super) struct CredentialLifetime {
    pub(super) rotate_at: tokio::time::Instant,
    pub(super) expires_at: tokio::time::Instant,
}

pub(super) async fn credential_lifetime(
    client: &async_nats::Client,
    inbox_prefix: &str,
) -> Option<CredentialLifetime> {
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
    (!remaining.is_zero()).then(|| CredentialLifetime {
        rotate_at: started + remaining - margin,
        expires_at: started + remaining,
    })
}

/// The generation owns the socket, not the last RPC holding a client clone.
/// Dropping this guard also cancels an in-progress library reconnect. Accepted
/// physical work and its replay receipts remain owned by the engine.
pub(super) struct NatsConnectionOwner(pub(super) async_nats::Client);

impl Drop for NatsConnectionOwner {
    fn drop(&mut self) {
        self.0.close();
    }
}

/// What ends a live connection generation besides a shutdown and its own
/// subscriptions: either lane losing its transport, or a reconnect request.
pub(super) struct GenerationEnds<'a> {
    pub(super) control_lost: TransportLossSignal,
    pub(super) bulk_lost: TransportLossSignal,
    pub(super) reconnect: &'a mut tokio::sync::watch::Receiver<u64>,
    pub(super) rotation: Option<NatsRotation>,
}

pub(super) enum NatsRotation {
    Discover(async_nats::Client),
    Scheduled(CredentialLifetime),
}

impl NatsRotation {
    /// A compute link dials its host without a credential, so nothing expires.
    fn plan<P: Platform>(
        link: &WorkspaceLink<P>,
        lifetime: Option<CredentialLifetime>,
        bulk: &async_nats::Client,
    ) -> Option<Self> {
        link.compute
            .is_none()
            .then(|| lifetime.map_or_else(|| Self::Discover(bulk.clone()), Self::Scheduled))
    }
}

/// The outcome for a pair that has already lost one of its sockets.
fn already_lost(
    control: &TransportLossSignal,
    bulk: &TransportLossSignal,
) -> Option<ConnectionOutcome> {
    [("control", control), ("bulk", bulk)]
        .into_iter()
        .find(|(_, lost)| lost.is_requested())
        .map(|(lane, lost)| transport_loss_outcome(lane, lost))
}

/// Ending either half retires the generation, rather than silently serving
/// only half of the advertised control surface.
pub(super) fn rpc_messages(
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

/// Resolves once the link's server has stopped answering. A compute agent's
/// server is its own host, over a link that does not roam or sleep apart from
/// it, and that host says when to dial again.
async fn link_silent(link: &WorkspaceLink<impl Platform>, client: &async_nats::Client) {
    match link.compute {
        Some(_) => std::future::pending().await,
        None => server_silent(client).await,
    }
}

impl<P: Platform + 'static> Supervisor<P> {
    /// Establishes one connection, sends the hello, then serves RPCs + heartbeats
    /// until the connection drops or shutdown is requested. Resets the backoff on
    /// a successful connect so the NEXT blip starts from the base again.
    pub(super) async fn serve_one_connection(
        &self,
        link: &WorkspaceLink<P>,
        backoff: &mut Backoff,
        reconnect: &mut tokio::sync::watch::Receiver<u64>,
        prepared: Option<Box<PreparedNats>>,
        retired: &tokio::sync::mpsc::UnboundedSender<RetiredControl>,
    ) -> ConnectionOutcome {
        let established = match prepared {
            Some(prepared) => Ok(*prepared),
            None => self.establish_generation(link, reconnect).await,
        };
        let PreparedNats {
            control,
            bulk,
            subscriptions,
            lifetime,
        } = match established {
            Ok(prepared) => prepared,
            Err(outcome) => return outcome,
        };
        let client = control.client.clone();
        let control_transport_lost = control.transport_lost.clone();
        let ConnectedNats {
            client: bulk_client,
            transport_lost: bulk_transport_lost,
            owner: bulk_owner,
        } = bulk;
        let NatsSubscriptions {
            mut rpc,
            mut replay,
            ack,
        } = subscriptions;
        let mut rpc_tasks = JoinSet::new();

        if self.link_stop_requested(link) {
            self.announce_going_offline(link, &client).await;
            return ConnectionOutcome::CleanShutdown;
        }
        if let Some(outcome) = already_lost(&control_transport_lost, &bulk_transport_lost) {
            return outcome;
        }
        let rotation = NatsRotation::plan(link, lifetime, &bulk_client);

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
        let greeted = self.greet(link, &client, &control_transport_lost).await;
        let outcome = if let Err(outcome) = greeted {
            outcome
        } else {
            backoff.reset();
            self.engine
                .set_link_max_payload(&link.connection_id, client.server_info().max_payload);
            self.serve_connection_generation(
                link,
                &client,
                rpc_messages(&mut rpc, &mut replay),
                ack,
                &mut rpc_tasks,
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
        match &outcome {
            ConnectionOutcome::CleanShutdown => {}
            // The successor takes new work; this socket still owes answers.
            ConnectionOutcome::RotateTo { expires_at, .. } => {
                let _ = retired.send(RetiredControl {
                    control,
                    rpc,
                    replay,
                    rpc_tasks,
                    queue: link.rpc_queue.lock().expect("rpc queue lock").clone(),
                    until: answer_until(*expires_at),
                });
            }
            _ => client.close(),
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

    /// Sends the hello, unless the connection is lost first: a lost one may
    /// never take it.
    async fn greet(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        lost: &TransportLossSignal,
    ) -> Result<(), ConnectionOutcome> {
        tokio::select! {
            () = lost.notified() => Err(transport_loss_outcome("control", lost)),
            sent = self.send_hello(link, client) => sent
                .map_err(|e| ConnectionOutcome::Disconnected(format!("hello failed: {e}"))),
        }
    }

    pub(super) async fn establish_generation(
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
        link.renew_rpc_queue();
        let subscriptions = Self::subscribe_generation(link, &control.client)
            .await
            .map_err(ConnectionOutcome::Disconnected)?;
        Ok(PreparedNats {
            control,
            bulk,
            subscriptions,
            lifetime: None,
        })
    }

    pub(super) async fn subscribe_generation(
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
            let queue = link.rpc_queue.lock().expect("rpc queue lock").clone();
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

    /// The shorter lifetime of the two sockets, which are replaced together.
    pub(super) async fn pair_lifetime(
        control: &async_nats::Client,
        bulk: &async_nats::Client,
        prefix: &str,
    ) -> Option<CredentialLifetime> {
        let (control, bulk) = tokio::join!(
            credential_lifetime(control, prefix),
            credential_lifetime(bulk, prefix)
        );
        let (control, bulk) = (control?, bulk?);
        Some(CredentialLifetime {
            rotate_at: control.rotate_at.min(bulk.rotate_at),
            expires_at: control.expires_at.min(bulk.expires_at),
        })
    }

    /// Resolves with the replacement pair once the current one is due, and
    /// with when the current one expires.
    pub(super) async fn prepare_rotation(
        &self,
        link: &WorkspaceLink<P>,
        control: &async_nats::Client,
        rotation: Option<NatsRotation>,
    ) -> (Box<PreparedNats>, tokio::time::Instant) {
        let prefix = link.subject_prefix();
        let current = match rotation {
            Some(NatsRotation::Scheduled(lifetime)) => Some(lifetime),
            Some(NatsRotation::Discover(bulk)) => {
                Self::pair_lifetime(control, &bulk, &prefix).await
            }
            None => None,
        };
        let Some(current) = current else {
            return std::future::pending().await;
        };
        tokio::time::sleep_until(current.rotate_at).await;
        let mut backoff = Backoff::standard();
        loop {
            let bearer = link.nats_bearer.borrow().clone();
            let prepare = async {
                let (control, bulk) = tokio::try_join!(
                    self.connect_with_bearer(link, &bearer),
                    self.connect_with_bearer(link, &bearer),
                )
                .map_err(|e| e.to_string())?;
                let lifetime = Self::pair_lifetime(&control.client, &bulk.client, &prefix)
                    .await
                    .ok_or("could not confirm replacement credentials with the broker")?;
                // Last, because from here on the broker gives this pair
                // requests, and an attempt abandoned later would lose them.
                let subscriptions = Self::subscribe_generation(link, &control.client).await?;
                // The broker's answer proves it has processed the SUBs. A
                // local flush alone does not.
                control
                    .client
                    .round_trip()
                    .await
                    .map_err(|e| format!("could not confirm replacement subscriptions: {e}"))?;
                if control.transport_lost.is_requested() || bulk.transport_lost.is_requested() {
                    return Err("replacement socket disconnected before handoff".to_string());
                }
                Ok(Box::new(PreparedNats {
                    control,
                    bulk,
                    subscriptions,
                    lifetime: Some(lifetime),
                }))
            };
            match tokio::time::timeout(NATS_ROTATION_MARGIN, Box::pin(prepare)).await {
                Ok(Ok(prepared)) => return (prepared, current.expires_at),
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
    /// work is awaited in `rpc_tasks`; this loop owns only control liveness and
    /// dispatch, so platform latency cannot delay a heartbeat.
    pub(super) async fn serve_connection_generation(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        mut subscription: impl futures::Stream<Item = async_nats::Message> + Unpin,
        mut ack_subscription: async_nats::Subscriber,
        rpc_tasks: &mut JoinSet<()>,
        ends: GenerationEnds<'_>,
    ) -> ConnectionOutcome {
        let GenerationEnds {
            control_lost: control_transport_lost,
            bulk_lost: bulk_transport_lost,
            reconnect,
            rotation,
        } = ends;
        let mut rotation = Box::pin(self.prepare_rotation(link, client, rotation));
        let mut silent = Box::pin(link_silent(link, client));
        let _serving = ServingControl::bind(&link.control, client);
        let mut heartbeat = tokio::time::interval(DEFAULT_HEARTBEAT);
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut hb_seq: u64 = 0;

        let outcome = loop {
            // Prioritize already-latched shutdown and transport loss before
            // accepting more work. The waits below also check their latch after
            // registration, covering a request between these checks and select.
            if self.link_stop_requested(link) {
                break ConnectionOutcome::CleanShutdown;
            }
            if let Some(outcome) = already_lost(&control_transport_lost, &bulk_transport_lost) {
                break outcome;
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
                (next, expires_at) = &mut rotation => {
                    break ConnectionOutcome::RotateTo { next, expires_at };
                }
                () = &mut silent => {
                    break ConnectionOutcome::Disconnected(
                        "the server stopped answering".to_string(),
                    );
                }
                // Heartbeat is deliberately ahead of inbound work in this biased
                // select. A ready subscription can never starve the liveness tick.
                _ = heartbeat.tick() => {
                    link.replies.lock().expect("control receipts").collect();
                    link.end_abandoned_uploads(Instant::now());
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
                    Some(message) => self.route_message(link, client, message, rpc_tasks).await,
                    None => {
                        break ConnectionOutcome::Disconnected(
                            "rpc subscription ended".to_string(),
                        );
                    }
                }
            }
        };

        // A planned swap keeps the waiters: the retired socket answers them.
        if matches!(&outcome, ConnectionOutcome::RotateTo { .. }) {
            return outcome;
        }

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

    /// Dials one connection unless the link stops or a reconnect is asked
    /// for first. A server that accepts the socket but never sends `INFO`
    /// holds a dial until [`DIAL_DEADLINE`], or indefinitely on a compute link,
    /// whose host answers only once it can serve it. So neither waits behind
    /// one; a reconnect abandons the dial and the link dials afresh at once.
    pub(super) async fn dial(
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
    pub(super) async fn dial_bulk(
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
    pub(super) async fn connect_with_bearer(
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
        // Repeating a dial is harmless, and the one refused address may not be the
        // last one tried, whose error the client reports.
        opengeni_agent_tls::redial_untrusted(|| Box::pin(self.dial_once(link, bearer))).await
    }

    async fn dial_once(
        &self,
        link: &WorkspaceLink<P>,
        bearer: &str,
    ) -> Result<ConnectedNats, SupervisorError> {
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
            .tls_client_config(opengeni_agent_tls::client_config())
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

        let dial = async_nats::connect_with_options(link.creds.nats_urls.clone(), opts);
        let dialed = if link.compute.is_some() {
            dial.await
        } else {
            tokio::time::timeout(DIAL_DEADLINE, dial)
                .await
                .map_err(|_| {
                    SupervisorError::Connect("the server did not answer the dial".to_string())
                })?
        };
        let client = dialed.map_err(|e| {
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
    pub(super) async fn connect(
        &self,
        link: &WorkspaceLink<P>,
    ) -> Result<ConnectedNats, SupervisorError> {
        let bearer = link.nats_bearer.borrow().clone();
        self.connect_with_bearer(link, &bearer).await
    }
}
