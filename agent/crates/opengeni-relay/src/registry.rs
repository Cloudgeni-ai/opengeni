//! The channel registry — the stateful-but-bounded pairing + splice core.
//!
//! Keyed by [`ChannelKey`] (`{workspaceId, agentId, port, channelId}`), the registry holds the
//! live channels and pairs a PRODUCER (`role=AGENT`) with a CONSUMER (`role=CLIENT`)
//! that present the same key. It is the relay's ONLY state, and it is bounded:
//! per-channel it keeps two [`ReplayRing`]s (one per direction, for resume) and the
//! two peers' outbound queues; nothing persists past a channel's life.
//!
//! # The epoch fence
//!
//! Each live channel tracks an `epoch_floor` — the highest lease/active epoch any
//! VIEWER token has presented for the key. A swap-away bumps `lease_epoch` at the
//! control plane and the next viewer is minted a token with the new (higher) epoch;
//! the floor advances. A viewer presenting a token with `leaseEpoch < epoch_floor`
//! is REJECTED ([`AttachError::StaleEpoch`]) — it cannot reach a swapped-away box.
//! The producer (`ogr_`) token carries no epoch (it is the user's machine, fenced
//! at the control plane by the lease); the floor is established + advanced purely by
//! viewer tokens.
//!
//! # Splice + backpressure
//!
//! Each side hands the registry a bounded outbound queue
//! ([`PeerSink`]); a frame from one role is [`forward`](ChannelRegistry::forward)ed
//! to the OTHER role's sink, after a per-token rate-limit check and a ring push. A
//! full sink (a slow peer) sheds the frame (counted) rather than buffering
//! unboundedly — the bounded queue + ring is the backpressure point (§10.5).

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use opengeni_agent_proto::v1::{StreamClose, StreamCloseReason, StreamFrame};
use opengeni_agent_stream::codec::RelayMessage;
use opengeni_agent_stream::ChannelKey;

use crate::config::RelayConfig;
use crate::metrics::RelayMetrics;
use crate::rate_limit::LeakyBucket;
use crate::ring::ReplayRing;

/// Which end of a channel a connection is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    /// The agent producing pty/desktop bytes (and receiving input).
    Agent,
    /// The viewer consuming them (and sending input back).
    Client,
}

/// The logical port of a desktop stream. Its agent captures the screen for as long
/// as the channel lives, so a desktop nobody watches is closed. Terminals, browser
/// and computer views use other ports and are left alone.
const DESKTOP_STREAM_PORT: u32 = 6080;

/// The bounded outbound queue to one peer. A clone of the `tokio::mpsc::Sender` the
/// connection task drains onto its socket. `try_send` is non-blocking so a slow
/// peer sheds rather than stalling the splice (the queue is the backpressure point).
pub type PeerSink = tokio::sync::mpsc::Sender<RelayMessage>;

/// Why an attach (a `StreamOpen`) was rejected at the registry layer (AFTER token
/// authenticity passed — these are the scope/fence gates).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttachError {
    /// The viewer's token epoch is below the channel's active-epoch floor — it
    /// would reach a swapped-away box. The headline stream-side fence.
    StaleEpoch,
}

impl std::fmt::Display for AttachError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::StaleEpoch => f.write_str("stale epoch (a newer sandbox is active)"),
        }
    }
}

/// A per-side connection generation. Every attach to a `(key, role)` mints a fresh
/// generation; forwarding, `Close` and [`detach`](ChannelRegistry::detach) only act
/// when the caller's generation MATCHES the live one — so an OLD connection (a
/// reconnect's stale socket still draining buffered input or finally closing) can
/// never inject into, tear down or clobber the NEW connection that already
/// re-attached. This is the relay's reconnect-safety invariant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConnGen(u64);

/// The client stream-token epoch claims applied at attach: the lease-epoch
/// fence plus the optional session authority-epoch fence (0281). Both `None`
/// for an agent side.
#[derive(Debug, Clone, Copy, Default)]
pub struct ViewerEpochs {
    /// The lease-epoch fence claim (`Some` for a client, `None` for an agent).
    pub lease: Option<u64>,
    /// The session authority-epoch claim (0281); `None` for a pre-0281 token.
    pub authority: Option<u64>,
}

impl ViewerEpochs {
    /// A lease-epoch-only claim (a pre-0281 token, or a fixture).
    #[must_use]
    pub fn lease_only(epoch: u64) -> Self {
        Self {
            lease: Some(epoch),
            authority: None,
        }
    }
}

/// The outcome of a successful attach: the seq the peer should resume sending from,
/// the frames to replay immediately, and this connection's generation handle.
#[derive(Debug)]
pub struct Attached {
    /// Echoed in `StreamOpenAck.resume_from_seq`.
    pub resume_from_seq: u64,
    /// Frames to replay to THIS side immediately (the buffered tail the peer already
    /// produced toward this side, from the requested resume point).
    pub replay: Vec<StreamFrame>,
    /// This connection's generation — pass it back to [`detach`](ChannelRegistry::detach)
    /// so a stale teardown cannot clobber a newer reconnect.
    pub gen: ConnGen,
}

/// Whether `gen` is still the live connection for `role` on this channel.
fn owns_connection(channel: &LiveChannel, role: Role, gen: ConnGen) -> bool {
    let side = match role {
        Role::Agent => channel.agent.as_ref(),
        Role::Client => channel.client.as_ref(),
    };
    side.is_some_and(|side| side.gen == gen)
}

/// One side's live state within a channel.
struct Side {
    sink: PeerSink,
    /// The rate-limit bucket metering frames this side PRODUCES.
    bucket: LeakyBucket,
    /// The next seq the relay expects this side to send (its observed cursor).
    next_seq: u64,
    /// This side's live connection generation (the reconnect-safety fence).
    gen: ConnGen,
}

/// The per-channel-direction state: the ring of frames a producer-role pushed
/// toward the consumer (and vice-versa) for resume.
#[derive(Default)]
struct Direction {
    ring: Option<ReplayRing>,
}

/// One live channel: the two sides + the two directional rings + the epoch floor.
struct LiveChannel {
    agent: Option<Side>,
    client: Option<Side>,
    /// Frames agent→client (replayed to a reconnecting client).
    to_client: Direction,
    /// Frames client→agent (replayed to a reconnecting agent).
    to_agent: Direction,
    /// The highest viewer epoch seen — the stale-viewer fence floor.
    epoch_floor: u64,
    /// The highest session AUTHORITY epoch any viewer presented (0281). A
    /// viewer whose token carries a lower authority epoch was minted before an
    /// authority revocation and is rejected; tokens without the claim
    /// (pre-0281 mints) enforce nothing and never advance the floor.
    authority_floor: u64,
    /// When the channel was created / last touched (for half-open reaping).
    last_touch: Instant,
    /// Since when no viewer has been connected; `None` while one is.
    unwatched_since: Option<Instant>,
}

/// The registry of live channels.
pub struct ChannelRegistry {
    channels: Mutex<HashMap<ChannelKey, LiveChannel>>,
    metrics: RelayMetrics,
    ring_frames: usize,
    rate_burst_bytes: u64,
    rate_bytes_per_sec: u64,
    pair_timeout: Duration,
    unwatched_desktop_timeout: Duration,
    /// A monotonic generation counter minted per attach (reconnect-safety).
    gen_counter: std::sync::atomic::AtomicU64,
}

impl ChannelRegistry {
    /// Build a registry from the relay config + metrics sink.
    #[must_use]
    pub fn new(config: &RelayConfig, metrics: RelayMetrics) -> Self {
        Self {
            channels: Mutex::new(HashMap::new()),
            metrics,
            ring_frames: config.ring_frames,
            rate_burst_bytes: config.rate_burst_bytes,
            rate_bytes_per_sec: config.rate_bytes_per_sec,
            pair_timeout: Duration::from_secs(config.pair_timeout_secs),
            unwatched_desktop_timeout: Duration::from_secs(config.unwatched_desktop_timeout_secs),
            gen_counter: std::sync::atomic::AtomicU64::new(1),
        }
    }

    /// The shared metrics handle.
    #[must_use]
    pub fn metrics(&self) -> &RelayMetrics {
        &self.metrics
    }

    /// Lock the channel map, recovering a poisoned lock rather than panicking (a
    /// panic while holding the lock leaves the map structurally valid; recovering
    /// keeps the relay serving). This makes every registry method panic-free.
    fn channels(&self) -> std::sync::MutexGuard<'_, HashMap<ChannelKey, LiveChannel>> {
        self.channels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Attach a side to its channel. Registers the side's outbound `sink`, advances
    /// the epoch floors (for a client), and returns the resume cursor + any frames
    /// to replay to this side. `viewer.lease` is `Some(epoch)` for a CLIENT (the
    /// fence) and `None` for an AGENT; `viewer.authority` is the optional session
    /// authority-epoch claim (0281).
    ///
    /// `resume_from_seq` is the seq the RECONNECTING side last processed; the relay
    /// replays the OTHER side's buffered frames from there toward this side.
    ///
    /// # Errors
    ///
    /// [`AttachError::StaleEpoch`] when a client's epoch is below the floor.
    pub fn attach(
        &self,
        key: &ChannelKey,
        role: Role,
        viewer: ViewerEpochs,
        resume_from_seq: u64,
        sink: PeerSink,
        now: Instant,
    ) -> Result<Attached, AttachError> {
        let mut channels = self.channels();
        let fresh = !channels.contains_key(key);
        let chan = channels.entry(key.clone()).or_insert_with(|| LiveChannel {
            agent: None,
            client: None,
            to_client: Direction::default(),
            to_agent: Direction::default(),
            epoch_floor: 0,
            authority_floor: 0,
            last_touch: now,
            unwatched_since: Some(now),
        });
        if fresh {
            self.metrics.channel_opened();
        }
        chan.last_touch = now;

        // Epoch fences (clients only): reject a stale viewer, then advance the
        // floors. The authority-epoch floor (0281) applies the same fence to
        // the session authority epoch when the token carries the claim. Both
        // rejections are evaluated BEFORE either floor advances, so a rejected
        // attach never moves a floor.
        let authority_stale = viewer
            .authority
            .is_some_and(|epoch| epoch < chan.authority_floor);
        let lease_stale = viewer.lease.is_some_and(|epoch| epoch < chan.epoch_floor);
        if authority_stale || lease_stale {
            self.metrics.record_open_rejected();
            // Drop the channel entry if it was created fresh just for this
            // rejected attach and is otherwise empty.
            if chan.agent.is_none() && chan.client.is_none() {
                let was_fresh = fresh;
                drop(channels);
                if was_fresh {
                    self.maybe_remove_empty(key);
                }
            } else {
                drop(channels);
            }
            return Err(AttachError::StaleEpoch);
        }
        if let Some(authority_epoch) = viewer.authority {
            chan.authority_floor = chan.authority_floor.max(authority_epoch);
        }
        if let Some(epoch) = viewer.lease {
            chan.epoch_floor = chan.epoch_floor.max(epoch);
        }

        let gen = ConnGen(
            self.gen_counter
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed),
        );
        let side = Side {
            sink,
            bucket: LeakyBucket::new(self.rate_burst_bytes, self.rate_bytes_per_sec, now),
            next_seq: resume_from_seq,
            gen,
        };

        // A reconnect is an attach onto a key/role that was already present.
        let reconnect = match role {
            Role::Agent => chan.agent.replace(side).is_some(),
            Role::Client => {
                chan.unwatched_since = None;
                chan.client.replace(side).is_some()
            }
        };
        if reconnect {
            self.metrics.record_reconnect();
        }
        self.metrics.record_open_accepted();

        // Replay the buffered frames the PEER produced toward this side, from the
        // resume point. (A reconnecting agent gets the client→agent ring; a
        // reconnecting client gets the agent→client ring.)
        let replay = match role {
            Role::Agent => replay_dir(&chan.to_agent, resume_from_seq),
            Role::Client => replay_dir(&chan.to_client, resume_from_seq),
        };

        Ok(Attached {
            resume_from_seq,
            replay,
            gen,
        })
    }

    /// Forward a frame produced by `from_role` to the other side, after a
    /// rate-limit check + ring push. Returns the peer's [`PeerSink`] outcome:
    /// `Ok(true)` forwarded, `Ok(false)` shed (rate-limited OR peer absent/slow),
    /// recording the appropriate metric. Splices in a DUMB pass-through — the relay
    /// never interprets the bytes.
    pub fn forward(
        &self,
        key: &ChannelKey,
        from_role: Role,
        gen: ConnGen,
        frame: StreamFrame,
        now: Instant,
    ) -> bool {
        let mut channels = self.channels();
        let Some(chan) = channels.get_mut(key) else {
            return false;
        };
        // A replaced connection must not produce into its successor's channel.
        if !owns_connection(chan, from_role, gen) {
            return false;
        }
        chan.last_touch = now;
        let bytes = frame.data.len() as u64;

        // Rate-limit on the PRODUCING side's bucket.
        let admit = match from_role {
            Role::Agent => chan.agent.as_mut().map(|s| s.bucket.admit(bytes, now)),
            Role::Client => chan.client.as_mut().map(|s| s.bucket.admit(bytes, now)),
        };
        if admit != Some(true) {
            self.metrics.record_rate_limit_drop();
            return false;
        }

        // Track the producing side's seq cursor (for an accurate resume ack).
        match from_role {
            Role::Agent => {
                if let Some(s) = chan.agent.as_mut() {
                    s.next_seq = frame.seq.wrapping_add(1);
                }
            }
            Role::Client => {
                if let Some(s) = chan.client.as_mut() {
                    s.next_seq = frame.seq.wrapping_add(1);
                }
            }
        }

        // Push into the directional ring for resume, observe high-water.
        let (dir, peer_sink) = match from_role {
            Role::Agent => (
                &mut chan.to_client,
                chan.client.as_ref().map(|s| s.sink.clone()),
            ),
            Role::Client => (
                &mut chan.to_agent,
                chan.agent.as_ref().map(|s| s.sink.clone()),
            ),
        };
        let ring = dir
            .ring
            .get_or_insert_with(|| ReplayRing::new(self.ring_frames));
        let depth = ring.push(frame.clone());
        self.metrics.observe_buffer_depth(depth as u64);

        // Forward to the peer's bounded sink (non-blocking — a full sink sheds).
        let Some(sink) = peer_sink else {
            // No peer yet (half-open); the frame is buffered in the ring for replay
            // when the peer attaches. Not a drop.
            return true;
        };
        if sink.try_send(RelayMessage::Frame(frame)).is_ok() {
            match from_role {
                Role::Agent => self.metrics.record_agent_to_viewer(bytes),
                Role::Client => self.metrics.record_viewer_to_agent(bytes),
            }
            true
        } else {
            // The peer's bounded queue is full (slow peer) or gone — shed + count.
            // The ring still holds it, so a reconnect resumes it.
            self.metrics.record_buffer_drop();
            false
        }
    }

    /// Forward a non-frame message (a typed `DesktopInput`, or a `StreamClose`) from
    /// the live `from_role` connection `gen` to the peer verbatim. Returns whether a
    /// peer received it.
    pub fn forward_message(
        &self,
        key: &ChannelKey,
        from_role: Role,
        gen: ConnGen,
        msg: RelayMessage,
    ) -> bool {
        let channels = self.channels();
        let Some(chan) = channels.get(key) else {
            return false;
        };
        if !owns_connection(chan, from_role, gen) {
            return false;
        }
        let peer = match from_role {
            Role::Agent => chan.client.as_ref(),
            Role::Client => chan.agent.as_ref(),
        };
        let Some(side) = peer else { return false };
        side.sink.try_send(msg).is_ok()
    }

    /// Detach a side (its connection dropped). Keeps the channel (and its rings)
    /// alive so the OTHER side can keep producing into the ring and the dropped side
    /// can reconnect + resume — UNLESS both sides are now gone, in which case the
    /// channel is removed (the relay holds no idle state).
    ///
    /// `gen` is the detaching connection's generation: the side is cleared ONLY when
    /// it still holds THIS generation. A stale teardown (an old reconnected-away
    /// connection's socket finally closing) whose generation no longer matches is a
    /// NO-OP — it cannot clobber the newer connection that already re-attached
    /// (the relay's reconnect-safety invariant).
    pub fn detach(&self, key: &ChannelKey, role: Role, gen: ConnGen) {
        let mut channels = self.channels();
        let Some(chan) = channels.get_mut(key) else {
            return;
        };
        let cleared = match role {
            Role::Agent => {
                if chan.agent.as_ref().is_some_and(|s| s.gen == gen) {
                    chan.agent = None;
                    true
                } else {
                    false
                }
            }
            Role::Client => {
                if chan.client.as_ref().is_some_and(|s| s.gen == gen) {
                    chan.client = None;
                    chan.unwatched_since = Some(Instant::now());
                    true
                } else {
                    false
                }
            }
        };
        if cleared && chan.agent.is_none() && chan.client.is_none() {
            channels.remove(key);
            self.metrics.channel_closed();
        }
    }

    /// Tear a channel down entirely (a `StreamClose`/`FENCED`): notify any live peer
    /// then remove it. Only the live `from_role` connection `gen` may do this.
    pub fn close(&self, key: &ChannelKey, from_role: Role, gen: ConnGen, close: RelayMessage) {
        // Fence, notify and remove under one lock: a stale socket's buffered Close
        // must never tear down a connection that re-attached concurrently.
        let mut channels = self.channels();
        let Some(chan) = channels.get(key) else {
            return;
        };
        if !owns_connection(chan, from_role, gen) {
            return;
        }
        let peer = match from_role {
            Role::Agent => chan.client.as_ref(),
            Role::Client => chan.agent.as_ref(),
        };
        if let Some(side) = peer {
            // Best-effort notify, exactly as before.
            let _ = side.sink.try_send(close);
        }
        channels.remove(key);
        self.metrics.channel_closed();
    }

    /// Whether a channel currently has both ends connected (paired + splicing).
    #[must_use]
    pub fn is_paired(&self, key: &ChannelKey) -> bool {
        let channels = self.channels();
        channels
            .get(key)
            .is_some_and(|c| c.agent.is_some() && c.client.is_some())
    }

    /// Reap channels whose only side has been half-open longer than the pair
    /// timeout (bounds transient state). Returns how many were reaped.
    pub fn reap_half_open(&self, now: Instant) -> usize {
        let mut channels = self.channels();
        let timeout = self.pair_timeout;
        let stale: Vec<ChannelKey> = channels
            .iter()
            .filter(|(_, c)| {
                let half_open = c.agent.is_none() || c.client.is_none();
                half_open && now.saturating_duration_since(c.last_touch) > timeout
            })
            .map(|(k, _)| k.clone())
            .collect();
        for key in &stale {
            channels.remove(key);
            self.metrics.channel_closed();
        }
        stale.len()
    }

    /// Close desktop channels nobody watches, so the agent stops capturing the
    /// screen. The timeout outlasts the viewer's token, so a viewer that is slow to
    /// arrive or comes back never finds its channel gone while it may still open it.
    /// The agent must receive the Close: a plain disconnect makes it redial and
    /// capture again. Returns how many were closed.
    pub fn close_unwatched_desktops(&self, now: Instant) -> usize {
        let mut channels = self.channels();
        let before = channels.len();
        channels.retain(|key, chan| {
            let unwatched = key.port == DESKTOP_STREAM_PORT
                && chan.unwatched_since.is_some_and(|since| {
                    now.saturating_duration_since(since) > self.unwatched_desktop_timeout
                });
            let Some(agent) = chan.agent.as_ref().filter(|_| unwatched) else {
                return true;
            };
            let close = RelayMessage::Close(StreamClose {
                channel_id: key.channel_id.clone(),
                reason: StreamCloseReason::Normal as i32,
                message: "no viewer is connected".to_string(),
            });
            // A full or closing queue keeps the channel; the next pass retries.
            agent.sink.try_send(close).is_err()
        });
        let closed = before - channels.len();
        for _ in 0..closed {
            self.metrics.channel_closed();
        }
        closed
    }

    fn maybe_remove_empty(&self, key: &ChannelKey) {
        let mut channels = self.channels();
        if let Some(c) = channels.get(key) {
            if c.agent.is_none() && c.client.is_none() {
                channels.remove(key);
                self.metrics.channel_closed();
            }
        }
    }
}

/// The frames to replay to a side from `resume_from_seq` (the PEER's directional
/// ring; empty when there is no ring yet or nothing matches).
fn replay_dir(dir: &Direction, resume_from_seq: u64) -> Vec<StreamFrame> {
    dir.ring
        .as_ref()
        .map(|r| r.replay_from(resume_from_seq))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use opengeni_agent_proto::v1;

    fn key() -> ChannelKey {
        ChannelKey {
            workspace_id: "ws-1".to_string(),
            agent_id: "ag-1".to_string(),
            port: 7681,
            channel_id: "ch".to_string(),
        }
    }

    fn frame(seq: u64, data: &str) -> StreamFrame {
        StreamFrame {
            channel_id: "ch".to_string(),
            seq,
            data: prost::bytes::Bytes::copy_from_slice(data.as_bytes()),
            produced_at_ms: 0,
        }
    }

    fn registry() -> ChannelRegistry {
        ChannelRegistry::new(&RelayConfig::for_test("s"), RelayMetrics::new())
    }

    /// The live generation of an attached side (tests forward as that connection).
    fn live_gen(reg: &ChannelRegistry, key: &ChannelKey, role: Role) -> ConnGen {
        let channels = reg.channels();
        let channel = channels.get(key).expect("channel is live");
        match role {
            Role::Agent => channel.agent.as_ref().expect("agent attached").gen,
            Role::Client => channel.client.as_ref().expect("client attached").gen,
        }
    }

    const DESKTOP_TIMEOUT: Duration = Duration::from_secs(150);
    const SECOND: Duration = Duration::from_secs(1);

    /// A registry with the shipped desktop limit and one agent on `port`.
    fn unwatched(
        port: u32,
        now: Instant,
        queue: usize,
    ) -> (
        ChannelRegistry,
        ChannelKey,
        tokio::sync::mpsc::Receiver<RelayMessage>,
    ) {
        let reg = registry();
        let key = ChannelKey { port, ..key() };
        let (tx, rx) = tokio::sync::mpsc::channel(queue);
        reg.attach(&key, Role::Agent, ViewerEpochs::default(), 0, tx, now)
            .unwrap();
        (reg, key, rx)
    }

    fn watch(reg: &ChannelRegistry, key: &ChannelKey, now: Instant) -> ConnGen {
        let (tx, _rx) = tokio::sync::mpsc::channel(16);
        reg.attach(key, Role::Client, ViewerEpochs::lease_only(0), 0, tx, now)
            .unwrap()
            .gen
    }

    #[tokio::test]
    async fn a_desktop_no_viewer_ever_opened_is_closed_after_its_token_expired() {
        let start = Instant::now();
        let (reg, key, mut agent) = unwatched(6080, start, 16);
        // The capture keeps producing; that is not a viewer.
        for second in 0..=150 {
            let now = start + SECOND * second;
            let gen = live_gen(&reg, &key, Role::Agent);
            assert!(reg.forward(&key, Role::Agent, gen, frame(u64::from(second), "f"), now));
            assert_eq!(reg.close_unwatched_desktops(now), 0, "at {second} s");
        }
        // An agent reconnect does not restart the clock.
        let (tx, mut reconnected) = tokio::sync::mpsc::channel(16);
        let now = start + DESKTOP_TIMEOUT + SECOND;
        reg.attach(&key, Role::Agent, ViewerEpochs::default(), 0, tx, now)
            .unwrap();
        assert_eq!(reg.close_unwatched_desktops(now), 1);
        assert!(agent.try_recv().is_err());
        assert!(matches!(reconnected.try_recv(), Ok(RelayMessage::Close(_))));
        assert_eq!(reg.metrics().live_channels(), 0);
    }

    #[tokio::test]
    async fn a_watched_desktop_stays_open_until_its_last_viewer_has_been_gone_a_while() {
        let start = Instant::now();
        let (reg, key, mut agent) = unwatched(6080, start, 16);
        let first = watch(&reg, &key, start);
        let hour = SECOND * 3600;
        assert_eq!(reg.close_unwatched_desktops(start + hour), 0);
        // A replaced viewer leaving late is not the live viewer leaving.
        let second = watch(&reg, &key, start);
        reg.detach(&key, Role::Client, first);
        assert_eq!(reg.close_unwatched_desktops(start + hour), 0);

        reg.detach(&key, Role::Client, second);
        let left = Instant::now();
        let soon = left + SECOND * 149;
        assert_eq!(reg.close_unwatched_desktops(soon), 0);
        // A viewer that returns starts over.
        let third = watch(&reg, &key, left);
        assert_eq!(reg.close_unwatched_desktops(left + hour), 0);
        reg.detach(&key, Role::Client, third);
        assert!(agent.try_recv().is_err());
        assert_eq!(reg.close_unwatched_desktops(Instant::now() + hour), 1);
        assert!(matches!(agent.try_recv(), Ok(RelayMessage::Close(_))));
    }

    #[tokio::test]
    async fn an_unwatched_desktop_is_kept_until_the_close_can_be_queued() {
        let start = Instant::now();
        let (reg, key, mut agent) = unwatched(6080, start, 1);
        let gen = watch(&reg, &key, start);
        assert!(reg.forward(&key, Role::Client, gen, frame(0, "input"), start));
        reg.detach(&key, Role::Client, gen);
        let late = Instant::now() + SECOND * 3600;
        assert_eq!(reg.close_unwatched_desktops(late), 0);
        assert_eq!(reg.metrics().live_channels(), 1);
        assert!(matches!(agent.try_recv(), Ok(RelayMessage::Frame(_))));
        assert_eq!(reg.close_unwatched_desktops(late), 1);
        assert!(matches!(agent.try_recv(), Ok(RelayMessage::Close(_))));
    }

    #[tokio::test]
    async fn unwatched_terminals_and_browser_views_are_not_closed() {
        let start = Instant::now();
        for port in [7681, 20_000] {
            let (reg, _key, _agent) = unwatched(port, start, 16);
            assert_eq!(reg.close_unwatched_desktops(start + SECOND * 3600), 0);
        }
    }

    #[tokio::test]
    async fn a_replaced_connection_cannot_forward_or_close_on_its_successor() {
        for role in [Role::Agent, Role::Client] {
            let reg = registry();
            let now = Instant::now();
            let peer_role = match role {
                Role::Agent => Role::Client,
                Role::Client => Role::Agent,
            };
            let (peer_tx, mut peer_rx) = tokio::sync::mpsc::channel(16);
            reg.attach(&key(), peer_role, ViewerEpochs::default(), 0, peer_tx, now)
                .unwrap();
            let (old_tx, _old_rx) = tokio::sync::mpsc::channel(16);
            let old = reg
                .attach(&key(), role, ViewerEpochs::default(), 0, old_tx, now)
                .unwrap();
            // A reconnect replaces the old connection on the same key.
            let (new_tx, _new_rx) = tokio::sync::mpsc::channel(16);
            let new = reg
                .attach(&key(), role, ViewerEpochs::default(), 0, new_tx, now)
                .unwrap();
            assert_ne!(old.gen, new.gen);

            let input = RelayMessage::DesktopInput(v1::DesktopInput {
                channel_id: "ch".to_string(),
                ..Default::default()
            });
            let close = RelayMessage::Close(v1::StreamClose {
                channel_id: "ch".to_string(),
                ..Default::default()
            });
            // The stale socket's buffered input and Close are all dropped.
            assert!(!reg.forward(&key(), role, old.gen, frame(0, "stale"), now));
            assert!(!reg.forward_message(&key(), role, old.gen, input.clone()));
            reg.close(&key(), role, old.gen, close.clone());
            assert!(
                reg.is_paired(&key()),
                "a stale Close must not tear the channel down"
            );
            assert!(matches!(
                peer_rx.try_recv(),
                Err(tokio::sync::mpsc::error::TryRecvError::Empty)
            ));

            // The live connection keeps every capability.
            assert!(reg.forward(&key(), role, new.gen, frame(0, "live"), now));
            match peer_rx.recv().await.unwrap() {
                RelayMessage::Frame(f) => assert_eq!(&f.data[..], b"live"),
                other => panic!("expected the live frame, got {other:?}"),
            }
            assert!(reg.forward_message(&key(), role, new.gen, input));
            assert!(matches!(
                peer_rx.recv().await.unwrap(),
                RelayMessage::DesktopInput(_)
            ));
            reg.close(&key(), role, new.gen, close);
            assert!(matches!(
                peer_rx.recv().await.unwrap(),
                RelayMessage::Close(_)
            ));
            assert!(!reg.is_paired(&key()));
        }
    }

    #[tokio::test]
    async fn pairs_and_splices_both_directions() {
        let reg = registry();
        let now = Instant::now();
        let (agent_tx, mut agent_rx) = tokio::sync::mpsc::channel(16);
        let (client_tx, mut client_rx) = tokio::sync::mpsc::channel(16);

        reg.attach(
            &key(),
            Role::Agent,
            ViewerEpochs::default(),
            0,
            agent_tx,
            now,
        )
        .unwrap();
        reg.attach(
            &key(),
            Role::Client,
            ViewerEpochs::lease_only(0),
            0,
            client_tx,
            now,
        )
        .unwrap();
        assert!(reg.is_paired(&key()));

        // agent → client.
        assert!(reg.forward(
            &key(),
            Role::Agent,
            live_gen(&reg, &key(), Role::Agent),
            frame(0, "tty"),
            now
        ));
        match client_rx.recv().await.unwrap() {
            RelayMessage::Frame(f) => assert_eq!(&f.data[..], b"tty"),
            other => panic!("expected a frame, got {other:?}"),
        }
        // client → agent (input).
        assert!(reg.forward(
            &key(),
            Role::Client,
            live_gen(&reg, &key(), Role::Client),
            frame(0, "key"),
            now
        ));
        match agent_rx.recv().await.unwrap() {
            RelayMessage::Frame(f) => assert_eq!(&f.data[..], b"key"),
            other => panic!("expected a frame, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_stale_epoch_viewer_is_rejected() {
        let reg = registry();
        let now = Instant::now();
        let (a_tx, _a_rx) = tokio::sync::mpsc::channel(16);
        let (c_tx, _c_rx) = tokio::sync::mpsc::channel(16);
        let (stale_tx, _s_rx) = tokio::sync::mpsc::channel(16);

        reg.attach(&key(), Role::Agent, ViewerEpochs::default(), 0, a_tx, now)
            .unwrap();
        // A viewer at epoch 5 advances the floor to 5.
        reg.attach(
            &key(),
            Role::Client,
            ViewerEpochs::lease_only(5),
            0,
            c_tx,
            now,
        )
        .unwrap();
        // A viewer at epoch 4 (a swapped-away generation) is REJECTED.
        let err = reg
            .attach(
                &key(),
                Role::Client,
                ViewerEpochs::lease_only(4),
                0,
                stale_tx,
                now,
            )
            .unwrap_err();
        assert_eq!(err, AttachError::StaleEpoch);
        assert_eq!(reg.metrics().opens_rejected(), 1);
    }

    #[tokio::test]
    async fn cross_channel_isolation_a_viewer_cannot_read_another_channel() {
        let reg = registry();
        let now = Instant::now();
        let key_a = key();
        let key_b = ChannelKey {
            port: 6080,
            channel_id: "ch-b".to_string(),
            ..key()
        };

        let (agent_a_tx, _aa) = tokio::sync::mpsc::channel(16);
        let (client_a_tx, mut client_a_rx) = tokio::sync::mpsc::channel(16);
        let (agent_b_tx, _ab) = tokio::sync::mpsc::channel(16);
        let (client_b_tx, mut client_b_rx) = tokio::sync::mpsc::channel(16);

        reg.attach(
            &key_a,
            Role::Agent,
            ViewerEpochs::default(),
            0,
            agent_a_tx,
            now,
        )
        .unwrap();
        reg.attach(
            &key_a,
            Role::Client,
            ViewerEpochs::lease_only(0),
            0,
            client_a_tx,
            now,
        )
        .unwrap();
        reg.attach(
            &key_b,
            Role::Agent,
            ViewerEpochs::default(),
            0,
            agent_b_tx,
            now,
        )
        .unwrap();
        reg.attach(
            &key_b,
            Role::Client,
            ViewerEpochs::lease_only(0),
            0,
            client_b_tx,
            now,
        )
        .unwrap();

        // A frame on channel A reaches A's viewer only.
        reg.forward(
            &key_a,
            Role::Agent,
            live_gen(&reg, &key_a, Role::Agent),
            frame(0, "secretA"),
            now,
        );
        match client_a_rx.recv().await.unwrap() {
            RelayMessage::Frame(f) => assert_eq!(&f.data[..], b"secretA"),
            other => panic!("expected a frame, got {other:?}"),
        }
        // B's viewer received nothing from A.
        assert!(client_b_rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn concurrent_channels_on_the_same_machine_and_port_never_replace_each_other() {
        let reg = registry();
        let now = Instant::now();
        let key_a = key();
        let key_b = ChannelKey {
            channel_id: "ch-b".to_string(),
            ..key()
        };
        let (agent_a_tx, _agent_a_rx) = tokio::sync::mpsc::channel(16);
        let (client_a_tx, mut client_a_rx) = tokio::sync::mpsc::channel(16);
        let (agent_b_tx, _agent_b_rx) = tokio::sync::mpsc::channel(16);
        let (client_b_tx, mut client_b_rx) = tokio::sync::mpsc::channel(16);

        reg.attach(
            &key_a,
            Role::Agent,
            ViewerEpochs::default(),
            0,
            agent_a_tx,
            now,
        )
        .unwrap();
        reg.attach(
            &key_a,
            Role::Client,
            ViewerEpochs::lease_only(0),
            0,
            client_a_tx,
            now,
        )
        .unwrap();
        reg.attach(
            &key_b,
            Role::Agent,
            ViewerEpochs::default(),
            0,
            agent_b_tx,
            now,
        )
        .unwrap();
        reg.attach(
            &key_b,
            Role::Client,
            ViewerEpochs::lease_only(0),
            0,
            client_b_tx,
            now,
        )
        .unwrap();

        assert!(reg.forward(
            &key_a,
            Role::Agent,
            live_gen(&reg, &key_a, Role::Agent),
            frame(0, "shell-a"),
            now
        ));
        assert!(reg.forward(
            &key_b,
            Role::Agent,
            live_gen(&reg, &key_b, Role::Agent),
            frame(0, "shell-b"),
            now
        ));
        match client_a_rx.recv().await.unwrap() {
            RelayMessage::Frame(f) => assert_eq!(&f.data[..], b"shell-a"),
            other => panic!("expected shell-a frame, got {other:?}"),
        }
        match client_b_rx.recv().await.unwrap() {
            RelayMessage::Frame(f) => assert_eq!(&f.data[..], b"shell-b"),
            other => panic!("expected shell-b frame, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn reconnect_replays_from_the_resume_seq() {
        let reg = registry();
        let now = Instant::now();
        let (a_tx, _a_rx) = tokio::sync::mpsc::channel(16);
        reg.attach(&key(), Role::Agent, ViewerEpochs::default(), 0, a_tx, now)
            .unwrap();

        // The agent produces 3 frames while the client is absent — buffered in the
        // to_client ring.
        for s in 0..3 {
            reg.forward(
                &key(),
                Role::Agent,
                live_gen(&reg, &key(), Role::Agent),
                frame(s, &format!("f{s}")),
                now,
            );
        }

        // The client attaches (reconnect) resuming from seq 1 — it replays f1, f2.
        let (c_tx, _c_rx) = tokio::sync::mpsc::channel(16);
        let attached = reg
            .attach(
                &key(),
                Role::Client,
                ViewerEpochs::lease_only(0),
                1,
                c_tx,
                now,
            )
            .unwrap();
        let seqs: Vec<u64> = attached.replay.iter().map(|f| f.seq).collect();
        assert_eq!(seqs, vec![1, 2]);
    }

    #[tokio::test]
    async fn a_slow_peer_sheds_rather_than_blocking() {
        let reg = registry();
        let now = Instant::now();
        let (a_tx, _a_rx) = tokio::sync::mpsc::channel(16);
        // The client's sink has capacity 1; the second frame sheds (buffer_drop).
        let (c_tx, _c_rx) = tokio::sync::mpsc::channel::<RelayMessage>(1);
        reg.attach(&key(), Role::Agent, ViewerEpochs::default(), 0, a_tx, now)
            .unwrap();
        reg.attach(
            &key(),
            Role::Client,
            ViewerEpochs::lease_only(0),
            0,
            c_tx,
            now,
        )
        .unwrap();

        assert!(reg.forward(
            &key(),
            Role::Agent,
            live_gen(&reg, &key(), Role::Agent),
            frame(0, "a"),
            now
        ));
        // The queue (cap 1) is full; the next forward sheds.
        let forwarded = reg.forward(
            &key(),
            Role::Agent,
            live_gen(&reg, &key(), Role::Agent),
            frame(1, "b"),
            now,
        );
        assert!(!forwarded, "a full peer queue sheds the frame");
    }

    #[tokio::test]
    async fn detach_then_reattach_resumes_invisibly() {
        let reg = registry();
        let now = Instant::now();
        let (a_tx, _a_rx) = tokio::sync::mpsc::channel(16);
        let (c_tx, _c_rx) = tokio::sync::mpsc::channel(16);
        reg.attach(&key(), Role::Agent, ViewerEpochs::default(), 0, a_tx, now)
            .unwrap();
        let client = reg
            .attach(
                &key(),
                Role::Client,
                ViewerEpochs::lease_only(0),
                0,
                c_tx,
                now,
            )
            .unwrap();
        reg.forward(
            &key(),
            Role::Agent,
            live_gen(&reg, &key(), Role::Agent),
            frame(0, "x"),
            now,
        );

        // The client drops — the channel survives (agent still present).
        reg.detach(&key(), Role::Client, client.gen);
        assert!(!reg.is_paired(&key()));
        // The agent keeps producing into the ring.
        reg.forward(
            &key(),
            Role::Agent,
            live_gen(&reg, &key(), Role::Agent),
            frame(1, "y"),
            now,
        );

        // The client reconnects resuming from 1 → replays y (seq 1).
        let (c2_tx, _c2_rx) = tokio::sync::mpsc::channel(16);
        let attached = reg
            .attach(
                &key(),
                Role::Client,
                ViewerEpochs::lease_only(0),
                1,
                c2_tx,
                now,
            )
            .unwrap();
        assert_eq!(
            attached.replay.iter().map(|f| f.seq).collect::<Vec<_>>(),
            vec![1]
        );
        assert!(reg.is_paired(&key()));
    }

    #[tokio::test]
    async fn a_stale_detach_does_not_clobber_a_reconnect() {
        // The reconnect-safety invariant: an OLD connection's delayed teardown
        // (carrying its stale generation) must NOT remove the side the NEW
        // (reconnected) connection already re-attached.
        let reg = registry();
        let now = Instant::now();
        let (a1_tx, _a1) = tokio::sync::mpsc::channel(16);
        let first = reg
            .attach(&key(), Role::Agent, ViewerEpochs::default(), 0, a1_tx, now)
            .unwrap();
        // The agent reconnects (a new connection, new gen) BEFORE the old one's
        // teardown lands.
        let (a2_tx, mut a2_rx) = tokio::sync::mpsc::channel(16);
        let second = reg
            .attach(&key(), Role::Agent, ViewerEpochs::default(), 0, a2_tx, now)
            .unwrap();
        assert_ne!(first.gen, second.gen);

        // The OLD connection's detach (stale gen) is a no-op — the new agent stays.
        reg.detach(&key(), Role::Agent, first.gen);

        // A client → agent input still reaches the NEW agent connection.
        let (c_tx, _c_rx) = tokio::sync::mpsc::channel(16);
        reg.attach(
            &key(),
            Role::Client,
            ViewerEpochs::lease_only(0),
            0,
            c_tx,
            now,
        )
        .unwrap();
        assert!(reg.forward(
            &key(),
            Role::Client,
            live_gen(&reg, &key(), Role::Client),
            frame(0, "input"),
            now
        ));
        match a2_rx.recv().await.unwrap() {
            RelayMessage::Frame(f) => assert_eq!(&f.data[..], b"input"),
            other => panic!("expected the input frame on the new agent, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn close_removes_the_channel_and_notifies_the_peer() {
        let reg = registry();
        let now = Instant::now();
        let (a_tx, _a_rx) = tokio::sync::mpsc::channel(16);
        let (c_tx, mut c_rx) = tokio::sync::mpsc::channel(16);
        reg.attach(&key(), Role::Agent, ViewerEpochs::default(), 0, a_tx, now)
            .unwrap();
        reg.attach(
            &key(),
            Role::Client,
            ViewerEpochs::lease_only(0),
            0,
            c_tx,
            now,
        )
        .unwrap();

        let close = RelayMessage::Close(v1::StreamClose {
            channel_id: "ch".to_string(),
            reason: v1::StreamCloseReason::Fenced as i32,
            message: "swapped away".to_string(),
        });
        reg.close(
            &key(),
            Role::Agent,
            live_gen(&reg, &key(), Role::Agent),
            close,
        );
        // The viewer is notified.
        match c_rx.recv().await.unwrap() {
            RelayMessage::Close(c) => assert_eq!(c.reason, v1::StreamCloseReason::Fenced as i32),
            other => panic!("expected a close, got {other:?}"),
        }
        assert!(!reg.is_paired(&key()));
    }

    #[tokio::test]
    async fn authority_floor_rejects_stale_and_ignores_absent_claims() {
        let reg = registry();
        let now = Instant::now();
        let (a_tx, _a_rx) = tokio::sync::mpsc::channel(4);
        reg.attach(&key(), Role::Agent, ViewerEpochs::default(), 0, a_tx, now)
            .unwrap();
        // A viewer with authority epoch 3 establishes the floor.
        let (c_tx, _c_rx) = tokio::sync::mpsc::channel(4);
        reg.attach(
            &key(),
            Role::Client,
            ViewerEpochs {
                lease: Some(1),
                authority: Some(3),
            },
            0,
            c_tx,
            now,
        )
        .unwrap();
        // A viewer minted before the authority revocation (epoch 2) is stale.
        let (stale_tx, _stale_rx) = tokio::sync::mpsc::channel(4);
        assert!(matches!(
            reg.attach(
                &key(),
                Role::Client,
                ViewerEpochs {
                    lease: Some(1),
                    authority: Some(2)
                },
                0,
                stale_tx,
                now
            )
            .unwrap_err(),
            AttachError::StaleEpoch
        ));
        // A pre-0281 token without the claim enforces nothing and still attaches.
        let (legacy_tx, _legacy_rx) = tokio::sync::mpsc::channel(4);
        reg.attach(
            &key(),
            Role::Client,
            ViewerEpochs::lease_only(1),
            0,
            legacy_tx,
            now,
        )
        .unwrap();
    }
}
