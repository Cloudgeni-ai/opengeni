//! The outgoing lanes of a connection: control events, bulk frames, and the reports that follow a reconnect.

use crate::engine::Engine;
use futures::StreamExt as _;
use opengeni_agent_stream::RelayCredential;
use prost::Message as _;
use std::collections::HashMap;
use std::sync::Arc;
use tracing::{debug, warn};

use super::links::{AbortOnDrop, ComputeLink};
use super::signals::{TransportLossKind, TransportLossSignal};
use super::ConnectionOutcome;

/// Op frames queued toward the bulk publisher. A pipe diameter, not a limit:
/// a full channel refuses the frame without blocking the pump, which keeps it
/// and sends it once the channel drains. Frames are never dropped for want of
/// room: a replay of a retained backlog is far wider than the channel, and a
/// frame dropped from its tail is one the consumer cannot notice is missing.
pub(super) const BULK_CHANNEL_DEPTH: usize = 1024;

/// The current generation's bulk frame channel: (subject, encoded OpFrame)
/// pairs toward the bulk publisher task. `None` between generations.
pub(super) type BulkLane =
    Arc<std::sync::RwLock<Option<tokio::sync::mpsc::Sender<(String, Vec<u8>)>>>>;

/// The current generation's control connection. `None` between generations.
///
/// Work that outlives the generation that started it reports through this,
/// not through the connection it was started on: a generation lasts only as
/// long as its broker credential (minutes), and its connection is closed when
/// it ends, so anything published on it later is lost.
pub(super) type ControlLane = Arc<std::sync::RwLock<Option<async_nats::Client>>>;

/// Binds a generation's control connection to its link's lane while it serves.
pub(super) struct ServingControl<'a>(pub(super) &'a ControlLane);

impl<'a> ServingControl<'a> {
    pub(super) fn bind(lane: &'a ControlLane, client: &async_nats::Client) -> Self {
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
pub(super) struct UpdateReporter {
    pub(super) lane: ControlLane,
    pub(super) requested_on: async_nats::Client,
}

impl UpdateReporter {
    pub(super) fn client(&self) -> async_nats::Client {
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
pub(super) async fn follow_relay_credential(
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
pub(super) async fn follow_compute_relay(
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
pub(super) async fn publish_bulk_lane(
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
pub(super) async fn report_retained_events(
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
pub(super) fn control_event_sink(lane: ControlLane, subject: String) -> crate::ops::FrameSink {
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
pub(super) type LaneKey = (String, String);

/// Where the frames of jobs continued after an in-place update go.
#[derive(Default)]
pub(super) struct FrameLanes {
    /// The lane of every link created so far, by frame scope.
    pub(super) links: HashMap<LaneKey, BulkLane>,
    /// Lanes of adopted jobs whose link does not exist yet; the first link
    /// created for that exact scope takes it.
    pub(super) adopted: HashMap<LaneKey, BulkLane>,
}

impl FrameLanes {
    #[cfg_attr(not(unix), allow(dead_code))]
    pub(super) fn lane_for(&mut self, key: LaneKey) -> BulkLane {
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
pub(super) fn bulk_frame_sink(
    lane: BulkLane,
    subject: String,
    engine: Arc<Engine>,
) -> crate::ops::FrameSink {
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
