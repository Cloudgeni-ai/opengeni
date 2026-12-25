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
//! Each side hands the registry a bounded send queue ([`Outbox`]); a message from
//! one role is [`forward`](ChannelRegistry::forward)ed to the OTHER role's queue,
//! after a per-token rate-limit check, and frames are kept in the ring. At a limit:
//!
//! * a PICTURE never waits: the queue drops its oldest frames for the newest one, and
//!   the rate limit sheds the frame;
//! * TERMINAL bytes (both directions) and typed desktop input are never dropped: the
//!   sender waits, so the relay stops reading its socket until there is room. A peer
//!   that takes nothing for the stall timeout is disconnected instead, which releases
//!   the sender; the ring replays what the peer missed when it reconnects.

use std::collections::{BinaryHeap, HashMap};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use opengeni_agent_proto::v1::{StreamClose, StreamCloseReason, StreamFrame};
use opengeni_agent_stream::codec::RelayMessage;
use opengeni_agent_stream::{ChannelKey, DESKTOP_STREAM_PORT, PTY_STREAM_PORT};

use crate::config::RelayConfig;
use crate::metrics::RelayMetrics;
use crate::outbox::{message_len, Abort, Outbox, Progress, Refused};
use crate::rate_limit::LeakyBucket;
use crate::ring::{Evicted, HeldBytes, ReplayRing};

/// Which end of a channel a connection is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    /// The agent producing pty/desktop bytes (and receiving input).
    Agent,
    /// The viewer consuming them (and sending input back).
    Client,
}

/// What became of one try to pass a message on.
enum Attempt {
    /// Settled: whether the message was accepted.
    Done(bool),
    /// The sender is over its byte rate; try again after this long.
    RateLimited(Duration),
    /// The peer's send queue is full; try again when it made progress.
    PeerFull(FullPeer),
}

/// A peer whose send queue has no room.
struct FullPeer {
    role: Role,
    gen: ConnGen,
    progress: Progress,
    abort: Abort,
}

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
    sink: Outbox,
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

impl Direction {
    fn bytes(&self) -> usize {
        self.ring.as_ref().map_or(0, ReplayRing::bytes)
    }

    /// Give up all but the end of the replay.
    fn shrink(&mut self) -> Evicted {
        self.ring.as_mut().map_or_else(Evicted::default, |ring| {
            ring.shrink_to_tail(QUIET_TERMINAL_REPLAY_BYTES)
        })
    }
}

/// What one workspace's channels keep for replay.
#[derive(Default)]
struct WorkspaceReplay<'a> {
    bytes: usize,
    /// The terminals that can give up output, and since when each is unwatched.
    trimmable: Vec<(Instant, &'a mut Direction)>,
}

/// The replay left to a terminal nobody watches once it is quiet or the relay keeps too
/// much: enough to draw its screen again.
const QUIET_TERMINAL_REPLAY_BYTES: usize = 64 * 1024;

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
    /// When the last viewer left, or the channel was created. Read only while no
    /// viewer is attached.
    unwatched_since: Instant,
}

impl LiveChannel {
    /// The frame data kept for replay in both directions.
    fn replay_bytes(&self) -> usize {
        self.to_client.bytes() + self.to_agent.bytes()
    }

    /// Apply the epoch fences: `false` when either claim is below its floor, and
    /// then no floor moves. Otherwise the floors advance to the claims.
    fn pass_epoch_fences(&mut self, viewer: ViewerEpochs) -> bool {
        let authority_stale = viewer
            .authority
            .is_some_and(|epoch| epoch < self.authority_floor);
        let lease_stale = viewer.lease.is_some_and(|epoch| epoch < self.epoch_floor);
        if authority_stale || lease_stale {
            return false;
        }
        if let Some(epoch) = viewer.authority {
            self.authority_floor = self.authority_floor.max(epoch);
        }
        if let Some(epoch) = viewer.lease {
            self.epoch_floor = self.epoch_floor.max(epoch);
        }
        true
    }
}

/// The registry of live channels.
pub struct ChannelRegistry {
    channels: Mutex<HashMap<ChannelKey, LiveChannel>>,
    metrics: RelayMetrics,
    ring_frames: usize,
    ring_bytes: usize,
    /// What all rings hold together, and how much they may.
    held: HeldBytes,
    replay_budget: usize,
    /// Above this total, unwatched terminals are trimmed. It is higher than the budget
    /// while there is nothing left to trim, so a full relay does not search for more on
    /// every frame.
    trim_above: AtomicUsize,
    rate_burst_bytes: u64,
    rate_bytes_per_sec: u64,
    pair_timeout: Duration,
    stall_timeout: Duration,
    /// A monotonic generation counter minted per attach (reconnect-safety).
    gen_counter: std::sync::atomic::AtomicU64,
}

impl ChannelRegistry {
    /// Build a registry from the relay config + metrics sink.
    #[must_use]
    pub fn new(config: &RelayConfig, metrics: RelayMetrics) -> Self {
        Self {
            channels: Mutex::new(HashMap::new()),
            ring_frames: config.ring_frames,
            ring_bytes: config.ring_bytes,
            held: metrics.replay_bytes().clone(),
            replay_budget: config.replay_budget_bytes,
            trim_above: AtomicUsize::new(config.replay_budget_bytes),
            rate_burst_bytes: config.rate_burst_bytes,
            rate_bytes_per_sec: config.rate_bytes_per_sec,
            pair_timeout: Duration::from_secs(config.pair_timeout_secs),
            stall_timeout: Duration::from_secs(config.stall_timeout_secs),
            gen_counter: std::sync::atomic::AtomicU64::new(1),
            metrics,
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
        sink: Outbox,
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
            unwatched_since: now,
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
        if !chan.pass_epoch_fences(viewer) {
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
        let gen = ConnGen(self.gen_counter.fetch_add(1, Ordering::Relaxed));
        let side = Side {
            sink,
            bucket: LeakyBucket::new(self.rate_burst_bytes, self.rate_bytes_per_sec, now),
            next_seq: resume_from_seq,
            gen,
        };

        // A reconnect is an attach onto a key/role that was already present.
        let reconnect = match role {
            Role::Agent => chan.agent.replace(side).is_some(),
            Role::Client => chan.client.replace(side).is_some(),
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

    /// Apply a renewed token's epoch claims for the live connection `gen`, with the
    /// same fences as [`attach`](Self::attach). The connection keeps its queue, its
    /// cursors and its rate budget.
    ///
    /// # Errors
    ///
    /// [`AttachError::StaleEpoch`] when an epoch is below the floor or a newer
    /// connection has taken this side over. Nothing changes then.
    pub fn renew(
        &self,
        key: &ChannelKey,
        role: Role,
        gen: ConnGen,
        viewer: ViewerEpochs,
    ) -> Result<(), AttachError> {
        let renewed = self
            .channels()
            .get_mut(key)
            .is_some_and(|chan| owns_connection(chan, role, gen) && chan.pass_epoch_fences(viewer));
        if renewed {
            Ok(())
        } else {
            self.metrics.record_open_rejected();
            Err(AttachError::StaleEpoch)
        }
    }

    /// Pass a frame or a typed `DesktopInput` from the live `from_role` connection
    /// `gen` to the other side, keeping frames in the ring. The relay never
    /// interprets the bytes. Terminal bytes and input wait here for room and for the
    /// byte rate; the caller must not read more from its socket meanwhile. Returns
    /// whether the message was accepted.
    pub async fn forward(
        &self,
        key: &ChannelKey,
        from_role: Role,
        gen: ConnGen,
        message: RelayMessage,
    ) -> bool {
        loop {
            match self.try_forward(key, from_role, gen, &message, Instant::now()) {
                Attempt::Done(accepted) => return accepted,
                Attempt::RateLimited(wait) => tokio::time::sleep(wait).await,
                Attempt::PeerFull(mut peer) => {
                    let progressed =
                        tokio::time::timeout(self.stall_timeout, peer.progress.next()).await;
                    if progressed.is_err() {
                        tracing::info!(port = key.port, role = ?peer.role, "relay: disconnecting a peer that takes nothing");
                        self.metrics.record_stalled_disconnect();
                        self.detach(key, peer.role, peer.gen);
                        peer.abort.abort();
                    }
                }
            }
        }
    }

    /// One non-blocking try of [`forward`](Self::forward). Unless it is settled, it
    /// changed nothing.
    fn try_forward(
        &self,
        key: &ChannelKey,
        from_role: Role,
        gen: ConnGen,
        message: &RelayMessage,
        now: Instant,
    ) -> Attempt {
        let mut channels = self.channels();
        let Some(chan) = channels.get_mut(key) else {
            return Attempt::Done(false);
        };
        // A replaced connection must not produce into its successor's channel.
        if !owns_connection(chan, from_role, gen) {
            return Attempt::Done(false);
        }
        chan.last_touch = now;
        let (from, peer, peer_role, dir) = match from_role {
            Role::Agent => (
                &mut chan.agent,
                &chan.client,
                Role::Client,
                &mut chan.to_client,
            ),
            Role::Client => (
                &mut chan.client,
                &chan.agent,
                Role::Agent,
                &mut chan.to_agent,
            ),
        };
        let Some(from) = from else {
            return Attempt::Done(false);
        };
        let frame = match message {
            RelayMessage::Frame(frame) => Some(frame),
            _ => None,
        };
        let bytes = message_len(message) as u64;
        // Every picture stands alone; a terminal byte or an input does not.
        let lossless = frame.is_none() || key.port == PTY_STREAM_PORT;

        // Rate-limit on the PRODUCING side's bucket.
        if lossless {
            if let Some(wait) = from.bucket.ready_in(bytes, now) {
                return Attempt::RateLimited(wait);
            }
        } else if !from.bucket.admit(bytes, now) {
            self.metrics.record_rate_limit_drop();
            return Attempt::Done(false);
        }

        // An absent peer is not a drop: the ring keeps the frame for its return.
        let delivered = match peer {
            None => false,
            Some(peer) if lossless => match peer.sink.push_lossless(message) {
                Ok(()) => true,
                Err(Refused::Gone) => false,
                Err(Refused::Full(progress)) => {
                    return Attempt::PeerFull(FullPeer {
                        role: peer_role,
                        gen: peer.gen,
                        progress,
                        abort: peer.sink.abort_handle(),
                    });
                }
            },
            Some(peer) => match peer.sink.push_latest(message.clone()) {
                Some(removed) => {
                    self.metrics.record_buffer_drops(removed);
                    true
                }
                None => false,
            },
        };
        let Some(frame) = frame else {
            return Attempt::Done(delivered);
        };
        if lossless {
            from.bucket.admit(bytes, now);
        }
        // Track the producing side's seq cursor (for an accurate resume ack).
        from.next_seq = frame.seq.wrapping_add(1);
        let depth = dir
            .ring
            .get_or_insert_with(|| {
                // Every other port carries whole pictures, of which a returning viewer
                // needs only the newest.
                let frames = if key.port == PTY_STREAM_PORT {
                    self.ring_frames
                } else {
                    1
                };
                ReplayRing::new(frames, self.ring_bytes, self.held.clone())
            })
            .push(frame.clone());
        let evicted = if self.held.get() > self.trim_above.load(Ordering::Relaxed) {
            self.trim_unwatched(&mut channels, now)
        } else {
            Vec::new()
        };
        // Other connections need not wait while the memory is returned.
        drop(channels);
        drop(evicted);
        self.metrics.observe_buffer_depth(depth);
        if delivered {
            let data = frame.data.len() as u64;
            match from_role {
                Role::Agent => self.metrics.record_agent_to_viewer(data),
                Role::Client => self.metrics.record_viewer_to_agent(data),
            }
        }
        Attempt::Done(true)
    }

    /// Bring the rings back under the budget by cutting the output of terminals nobody
    /// has watched for the pair timeout: a viewer that only lost its connection finds
    /// everything it missed, and a workspace that keeps no more than an equal share of
    /// the budget gives up nothing. Only when that leaves a quarter more than the budget
    /// can any unwatched terminal be cut, so the relay does not run out of memory.
    ///
    /// Returns the frames, to drop after the lock.
    fn trim_unwatched(
        &self,
        channels: &mut HashMap<ChannelKey, LiveChannel>,
        now: Instant,
    ) -> Vec<Evicted> {
        let budget = self.replay_budget;
        let last_resort = budget + budget / 4;
        let mut evicted = self.trim_unwatched_for(channels, now, self.pair_timeout, budget, true);
        // What was left long ago still goes before what a viewer may come back for.
        for unwatched_for in [self.pair_timeout, Duration::ZERO] {
            if self.held.get() > last_resort {
                evicted.append(&mut self.trim_unwatched_for(
                    channels,
                    now,
                    unwatched_for,
                    last_resort,
                    false,
                ));
            }
        }
        self.trim_above
            .store(budget.max(self.held.get() + budget / 16), Ordering::Relaxed);
        evicted
    }

    /// Cut the output of terminals nobody has watched for `unwatched_for` until the rings
    /// are under `limit`. Watched terminals, input and what is waiting to be sent are
    /// never cut.
    ///
    /// The workspace keeping the most gives up output first, starting with the terminal
    /// left the longest ago. With `keep_shares`, one that keeps no more than an equal
    /// share of the limit gives up nothing, whatever the others keep.
    fn trim_unwatched_for(
        &self,
        channels: &mut HashMap<ChannelKey, LiveChannel>,
        now: Instant,
        unwatched_for: Duration,
        limit: usize,
        keep_shares: bool,
    ) -> Vec<Evicted> {
        // Some room below the limit, so this runs once per that much new output.
        let target = limit - limit / 16;
        let mut workspaces: HashMap<&str, WorkspaceReplay<'_>> = HashMap::new();
        for (key, chan) in channels.iter_mut() {
            let bytes = chan.replay_bytes();
            if bytes == 0 {
                continue;
            }
            let workspace = workspaces.entry(&key.workspace_id).or_default();
            workspace.bytes += bytes;
            if key.port == PTY_STREAM_PORT
                && chan.client.is_none()
                && now.saturating_duration_since(chan.unwatched_since) >= unwatched_for
                && chan.to_client.bytes() > QUIET_TERMINAL_REPLAY_BYTES
            {
                let terminal = (chan.unwatched_since, &mut chan.to_client);
                workspace.trimmable.push(terminal);
            }
        }
        let share = if keep_shares {
            target / workspaces.len().max(1)
        } else {
            0
        };
        let mut workspaces: Vec<_> = workspaces.into_values().collect();
        for workspace in &mut workspaces {
            // The one left the longest ago is taken from the end.
            workspace
                .trimmable
                .sort_unstable_by_key(|(since, _)| std::cmp::Reverse(*since));
        }
        let mut largest: BinaryHeap<(usize, usize)> = workspaces
            .iter()
            .enumerate()
            .map(|(index, workspace)| (workspace.bytes, index))
            .collect();
        let mut evicted = Vec::new();
        while self.held.get() > target {
            let Some((bytes, index)) = largest.pop().filter(|(bytes, _)| *bytes > share) else {
                break;
            };
            if let Some((_, output)) = workspaces[index].trimmable.pop() {
                let before = output.bytes();
                evicted.push(output.shrink());
                largest.push((bytes - (before - output.bytes()), index));
            }
        }
        evicted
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
                    chan.unwatched_since = Instant::now();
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
            side.sink.push_final(close);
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
    ///
    /// A desktop nobody watches is reaped although its machine keeps sending: the
    /// machine is told to close it, which ends the capture. A viewer that comes back
    /// within the timeout finds the same stream. A terminal is kept for as long as its
    /// machine is connected, however quiet it is: the command running in it must outlive
    /// its viewer, and its replay is what a reopened terminal shows. Once it has been
    /// quiet and unwatched for the timeout, only [`QUIET_TERMINAL_REPLAY_BYTES`] of that
    /// replay stay, so many such terminals do not fill the relay's memory.
    pub fn reap_half_open(&self, now: Instant) -> usize {
        let mut channels = self.channels();
        let timeout = self.pair_timeout;
        let mut evicted = Vec::new();
        for (key, chan) in channels.iter_mut() {
            if key.port == PTY_STREAM_PORT
                && chan.client.is_none()
                && now.saturating_duration_since(chan.last_touch.max(chan.unwatched_since))
                    > timeout
            {
                evicted.push(chan.to_client.shrink());
                evicted.push(chan.to_agent.shrink());
            }
        }
        let stale: Vec<ChannelKey> = channels
            .iter()
            .filter(|(key, c)| {
                let half_open = if key.port == PTY_STREAM_PORT {
                    c.agent.is_none()
                } else {
                    c.agent.is_none() || c.client.is_none()
                };
                let since = if key.port == DESKTOP_STREAM_PORT && c.client.is_none() {
                    c.unwatched_since
                } else {
                    c.last_touch
                };
                half_open && now.saturating_duration_since(since) > timeout
            })
            .map(|(k, _)| k.clone())
            .collect();
        for key in &stale {
            let removed = channels.remove(key);
            if let Some(agent) = removed.and_then(|channel| channel.agent) {
                if key.port == DESKTOP_STREAM_PORT {
                    agent.sink.push_final(RelayMessage::Close(StreamClose {
                        channel_id: key.channel_id.clone(),
                        reason: StreamCloseReason::Normal as i32,
                        message: "nobody is watching".to_string(),
                    }));
                }
            }
            self.metrics.channel_closed();
        }
        // Viewers may have left, or other streams ended, since the last trim: let the
        // next output over the budget look again.
        self.trim_above.store(self.replay_budget, Ordering::Relaxed);
        // Other connections need not wait while the memory is returned.
        drop(channels);
        drop(evicted);
        stale.len()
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
    use crate::outbox::{channel, OutboxReceiver};
    use opengeni_agent_proto::v1;

    fn key() -> ChannelKey {
        ChannelKey {
            workspace_id: "ws-1".to_string(),
            agent_id: "ag-1".to_string(),
            port: 7681,
            channel_id: "ch".to_string(),
        }
    }

    fn frame(seq: u64, data: &str) -> RelayMessage {
        RelayMessage::Frame(StreamFrame {
            channel_id: "ch".to_string(),
            seq,
            data: prost::bytes::Bytes::copy_from_slice(data.as_bytes()),
            produced_at_ms: 0,
        })
    }

    impl ChannelRegistry {
        /// Forward without waiting; whether the message was accepted at once.
        #[allow(clippy::needless_pass_by_value)] // Mirrors `forward`.
        fn forward_now(
            &self,
            key: &ChannelKey,
            from_role: Role,
            gen: ConnGen,
            message: RelayMessage,
        ) -> bool {
            matches!(
                self.try_forward(key, from_role, gen, &message, Instant::now()),
                Attempt::Done(true)
            )
        }
    }

    /// Attach both sides with a client queue of `max_messages`; the agent's queue is
    /// returned too, so it stays open.
    fn attach_pair(
        reg: &ChannelRegistry,
        key: &ChannelKey,
        max_messages: usize,
    ) -> (ConnGen, OutboxReceiver, OutboxReceiver) {
        let now = Instant::now();
        let (agent_tx, agent_rx) = channel(16, 1024);
        let (client_tx, client_rx) = channel(max_messages, 1024);
        let agent = reg
            .attach(key, Role::Agent, ViewerEpochs::default(), 0, agent_tx, now)
            .unwrap();
        reg.attach(
            key,
            Role::Client,
            ViewerEpochs::lease_only(0),
            0,
            client_tx,
            now,
        )
        .unwrap();
        (agent.gen, agent_rx, client_rx)
    }

    fn seq(message: &RelayMessage) -> u64 {
        match message {
            RelayMessage::Frame(frame) => frame.seq,
            other => panic!("expected a frame, got {other:?}"),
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

    #[tokio::test]
    async fn a_replaced_connection_cannot_forward_or_close_on_its_successor() {
        for role in [Role::Agent, Role::Client] {
            let reg = registry();
            let now = Instant::now();
            let peer_role = match role {
                Role::Agent => Role::Client,
                Role::Client => Role::Agent,
            };
            let (peer_tx, mut peer_rx) = channel(16, 1024);
            reg.attach(&key(), peer_role, ViewerEpochs::default(), 0, peer_tx, now)
                .unwrap();
            let (old_tx, _old_rx) = channel(16, 1024);
            let old = reg
                .attach(&key(), role, ViewerEpochs::default(), 0, old_tx, now)
                .unwrap();
            // A reconnect replaces the old connection on the same key.
            let (new_tx, _new_rx) = channel(16, 1024);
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
            assert!(!reg.forward_now(&key(), role, old.gen, frame(0, "stale")));
            assert!(!reg.forward_now(&key(), role, old.gen, input.clone()));
            reg.close(&key(), role, old.gen, close.clone());
            assert!(
                reg.is_paired(&key()),
                "a stale Close must not tear the channel down"
            );
            assert!(peer_rx.try_recv().is_none());

            // The live connection keeps every capability.
            assert!(reg.forward_now(&key(), role, new.gen, frame(0, "live")));
            match peer_rx.recv().await.unwrap() {
                RelayMessage::Frame(f) => assert_eq!(&f.data[..], b"live"),
                other => panic!("expected the live frame, got {other:?}"),
            }
            assert!(reg.forward_now(&key(), role, new.gen, input));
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
        let (agent_tx, mut agent_rx) = channel(16, 1024);
        let (client_tx, mut client_rx) = channel(16, 1024);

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
        assert!(reg.forward_now(
            &key(),
            Role::Agent,
            live_gen(&reg, &key(), Role::Agent),
            frame(0, "tty")
        ));
        match client_rx.recv().await.unwrap() {
            RelayMessage::Frame(f) => assert_eq!(&f.data[..], b"tty"),
            other => panic!("expected a frame, got {other:?}"),
        }
        // client → agent (input).
        assert!(reg.forward_now(
            &key(),
            Role::Client,
            live_gen(&reg, &key(), Role::Client),
            frame(0, "key")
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
        let (a_tx, _a_rx) = channel(16, 1024);
        let (c_tx, _c_rx) = channel(16, 1024);
        let (stale_tx, _s_rx) = channel(16, 1024);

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

        let (agent_a_tx, _aa) = channel(16, 1024);
        let (client_a_tx, mut client_a_rx) = channel(16, 1024);
        let (agent_b_tx, _ab) = channel(16, 1024);
        let (client_b_tx, mut client_b_rx) = channel(16, 1024);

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
        reg.forward_now(
            &key_a,
            Role::Agent,
            live_gen(&reg, &key_a, Role::Agent),
            frame(0, "secretA"),
        );
        match client_a_rx.recv().await.unwrap() {
            RelayMessage::Frame(f) => assert_eq!(&f.data[..], b"secretA"),
            other => panic!("expected a frame, got {other:?}"),
        }
        // B's viewer received nothing from A.
        assert!(client_b_rx.try_recv().is_none());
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
        let (agent_a_tx, _agent_a_rx) = channel(16, 1024);
        let (client_a_tx, mut client_a_rx) = channel(16, 1024);
        let (agent_b_tx, _agent_b_rx) = channel(16, 1024);
        let (client_b_tx, mut client_b_rx) = channel(16, 1024);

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

        assert!(reg.forward_now(
            &key_a,
            Role::Agent,
            live_gen(&reg, &key_a, Role::Agent),
            frame(0, "shell-a")
        ));
        assert!(reg.forward_now(
            &key_b,
            Role::Agent,
            live_gen(&reg, &key_b, Role::Agent),
            frame(0, "shell-b")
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
        let (a_tx, _a_rx) = channel(16, 1024);
        reg.attach(&key(), Role::Agent, ViewerEpochs::default(), 0, a_tx, now)
            .unwrap();

        // The agent produces 3 frames while the client is absent — buffered in the
        // to_client ring.
        for s in 0..3 {
            reg.forward_now(
                &key(),
                Role::Agent,
                live_gen(&reg, &key(), Role::Agent),
                frame(s, &format!("f{s}")),
            );
        }

        // The client attaches (reconnect) resuming from seq 1 — it replays f1, f2.
        let (c_tx, _c_rx) = channel(16, 1024);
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
    async fn a_slow_viewer_loses_old_pictures_and_keeps_the_newest() {
        let reg = registry();
        let desktop = ChannelKey {
            port: 6080,
            ..key()
        };
        let (agent, _agent_rx, mut client_rx) = attach_pair(&reg, &desktop, 2);
        for s in 0..5 {
            assert!(reg.forward_now(&desktop, Role::Agent, agent, frame(s, "picture")));
        }
        assert_eq!(seq(&client_rx.recv().await.unwrap()), 3);
        assert_eq!(seq(&client_rx.recv().await.unwrap()), 4);
        assert!(client_rx.try_recv().is_none());
        assert!(reg
            .metrics()
            .render_prometheus()
            .contains("opengeni_relay_buffer_drops_total 3"));
    }

    #[tokio::test]
    async fn terminal_bytes_and_input_wait_for_a_slow_peer_and_all_arrive() {
        let reg = registry();
        let (agent, _agent_rx, mut client_rx) = attach_pair(&reg, &key(), 1);
        let send = async {
            for s in 0..20 {
                assert!(
                    reg.forward(&key(), Role::Agent, agent, frame(s, "tty"))
                        .await
                );
            }
        };
        let receive = async {
            let mut got = Vec::new();
            while got.len() < 20 {
                tokio::task::yield_now().await;
                got.push(seq(&client_rx.recv().await.unwrap()));
            }
            got
        };
        let ((), got) = tokio::time::timeout(Duration::from_secs(60), async {
            tokio::join!(send, receive)
        })
        .await
        .expect("every frame arrives");
        assert_eq!(got, (0..20).collect::<Vec<_>>());
    }

    #[tokio::test(start_paused = true)]
    async fn a_peer_that_takes_nothing_is_disconnected_and_resumes_from_the_ring() {
        let reg = registry();
        let (agent, _agent_rx, client_rx) = attach_pair(&reg, &key(), 1);
        let aborted = client_rx.aborted();
        for s in 0..3 {
            assert!(
                reg.forward(&key(), Role::Agent, agent, frame(s, "tty"))
                    .await,
                "the producer continues"
            );
        }
        aborted.await;
        assert!(!reg.is_paired(&key()));
        assert!(reg
            .metrics()
            .render_prometheus()
            .contains("opengeni_relay_stalled_disconnects_total 1"));

        let (tx, _rx) = channel(16, 1024);
        let attached = reg
            .attach(
                &key(),
                Role::Client,
                ViewerEpochs::lease_only(0),
                0,
                tx,
                Instant::now(),
            )
            .unwrap();
        let replayed: Vec<u64> = attached.replay.iter().map(|f| f.seq).collect();
        assert_eq!(replayed, vec![0, 1, 2]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_sender_waiting_on_a_replaced_peer_continues_with_its_successor() {
        let reg = registry();
        let key = key();
        // The first connection stays alive and takes nothing.
        let (agent, _agent_rx, _stuck_rx) = attach_pair(&reg, &key, 1);
        assert!(reg.forward_now(&key, Role::Agent, agent, frame(0, "tty")));
        let started = tokio::time::Instant::now();
        let send = reg.forward(&key, Role::Agent, agent, frame(1, "tty"));
        let reconnect = async {
            tokio::task::yield_now().await;
            let (tx, rx) = channel(16, 1024);
            let viewer = ViewerEpochs::lease_only(0);
            reg.attach(&key, Role::Client, viewer, 0, tx, Instant::now())
                .unwrap();
            rx
        };
        let (delivered, mut rx) = tokio::join!(send, reconnect);
        assert!(delivered);
        assert_eq!(started.elapsed(), Duration::ZERO, "nothing waited");
        assert_eq!(seq(&rx.try_recv().unwrap()), 1);
        assert!(reg
            .metrics()
            .render_prometheus()
            .contains("opengeni_relay_stalled_disconnects_total 0"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_peer_still_receiving_its_replay_is_not_disconnected() {
        let reg = registry();
        let (agent, _agent_rx, mut client_rx) = attach_pair(&reg, &key(), 1);
        assert!(reg.forward_now(&key(), Role::Agent, agent, frame(0, "tty")));
        let key = key();
        let send = reg.forward(&key, Role::Agent, agent, frame(1, "tty"));
        let receive = async {
            // Far longer than the stall timeout in total, but never without progress.
            for _ in 0..10 {
                tokio::time::sleep(Duration::from_millis(700)).await;
                client_rx.progressed();
            }
            assert_eq!(seq(&client_rx.recv().await.unwrap()), 0);
            assert_eq!(seq(&client_rx.recv().await.unwrap()), 1);
        };
        let (delivered, ()) = tokio::time::timeout(Duration::from_secs(60), async {
            tokio::join!(send, receive)
        })
        .await
        .expect("both frames arrive");
        assert!(delivered);
        assert!(reg.is_paired(&key));
    }

    #[tokio::test]
    async fn detach_then_reattach_resumes_invisibly() {
        let reg = registry();
        let now = Instant::now();
        let (a_tx, _a_rx) = channel(16, 1024);
        let (c_tx, _c_rx) = channel(16, 1024);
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
        reg.forward_now(
            &key(),
            Role::Agent,
            live_gen(&reg, &key(), Role::Agent),
            frame(0, "x"),
        );

        // The client drops — the channel survives (agent still present).
        reg.detach(&key(), Role::Client, client.gen);
        assert!(!reg.is_paired(&key()));
        // The agent keeps producing into the ring.
        reg.forward_now(
            &key(),
            Role::Agent,
            live_gen(&reg, &key(), Role::Agent),
            frame(1, "y"),
        );

        // The client reconnects resuming from 1 → replays y (seq 1).
        let (c2_tx, _c2_rx) = channel(16, 1024);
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
        let (a1_tx, _a1) = channel(16, 1024);
        let first = reg
            .attach(&key(), Role::Agent, ViewerEpochs::default(), 0, a1_tx, now)
            .unwrap();
        // The agent reconnects (a new connection, new gen) BEFORE the old one's
        // teardown lands.
        let (a2_tx, mut a2_rx) = channel(16, 1024);
        let second = reg
            .attach(&key(), Role::Agent, ViewerEpochs::default(), 0, a2_tx, now)
            .unwrap();
        assert_ne!(first.gen, second.gen);

        // The OLD connection's detach (stale gen) is a no-op — the new agent stays.
        reg.detach(&key(), Role::Agent, first.gen);

        // A client → agent input still reaches the NEW agent connection.
        let (c_tx, _c_rx) = channel(16, 1024);
        reg.attach(
            &key(),
            Role::Client,
            ViewerEpochs::lease_only(0),
            0,
            c_tx,
            now,
        )
        .unwrap();
        assert!(reg.forward_now(
            &key(),
            Role::Client,
            live_gen(&reg, &key(), Role::Client),
            frame(0, "input")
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
        let (a_tx, _a_rx) = channel(16, 1024);
        let (c_tx, mut c_rx) = channel(16, 1024);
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

    /// A channel's machine sends a frame every second for `seconds`, with the reaper
    /// running; whether the channel is still there afterwards.
    fn sends_for(reg: &ChannelRegistry, key: &ChannelKey, start: Instant, seconds: u64) -> bool {
        for second in 0..=seconds {
            let now = start + Duration::from_secs(second);
            let gen = match reg.channels().get(key) {
                Some(channel) => channel.agent.as_ref().expect("agent attached").gen,
                None => return false,
            };
            reg.try_forward(key, Role::Agent, gen, &frame(second, "frame"), now);
            reg.reap_half_open(now);
        }
        reg.channels().contains_key(key)
    }

    #[tokio::test]
    async fn a_desktop_nobody_watches_is_closed_after_the_pair_timeout() {
        let reg = registry(); // The pair timeout is 5 seconds.
        let desktop = ChannelKey {
            port: DESKTOP_STREAM_PORT,
            ..key()
        };
        let start = Instant::now();
        let (agent_tx, mut agent_rx) = channel(16, 1024);
        reg.attach(
            &desktop,
            Role::Agent,
            ViewerEpochs::default(),
            0,
            agent_tx,
            start,
        )
        .unwrap();
        assert!(
            sends_for(&reg, &desktop, start, 5),
            "a viewer may still come"
        );

        // Watched: it stays for as long as the viewer does.
        let (client_tx, _client_rx) = channel(16, 1024);
        let viewer = reg
            .attach(
                &desktop,
                Role::Client,
                ViewerEpochs::lease_only(0),
                0,
                client_tx,
                start,
            )
            .unwrap();
        assert!(sends_for(&reg, &desktop, start, 60));
        assert!(agent_rx.try_recv().is_none());

        // The time counts from when the viewer left, not from the channel's start.
        reg.detach(&desktop, Role::Client, viewer.gen);
        let left = Instant::now();
        assert!(sends_for(&reg, &desktop, left, 4));
        assert!(!sends_for(&reg, &desktop, left, 7));
        assert!(matches!(
            agent_rx.recv().await,
            Some(RelayMessage::Close(close)) if close.channel_id == desktop.channel_id
        ));
        assert_eq!(reg.metrics().live_channels(), 0);
    }

    #[tokio::test]
    async fn a_terminal_without_a_viewer_is_kept() {
        let reg = registry();
        let start = Instant::now();
        let (agent_tx, mut agent_rx) = channel(16, 1024);
        reg.attach(
            &key(),
            Role::Agent,
            ViewerEpochs::default(),
            0,
            agent_tx,
            start,
        )
        .unwrap();
        assert!(sends_for(&reg, &key(), start, 600));
        assert!(agent_rx.try_recv().is_none());
    }

    /// A registry with a 1 MiB replay budget and terminals that each print 200 KiB.
    struct Budgeted {
        reg: ChannelRegistry,
        /// What "now" is for everything the relay does.
        now: Instant,
        /// Keeps the send queues open.
        receivers: Vec<OutboxReceiver>,
    }

    const KIB: usize = 1024;

    impl Budgeted {
        fn new() -> Self {
            let mut config = RelayConfig::for_test("s");
            config.replay_budget_bytes = 1024 * KIB;
            Self {
                reg: ChannelRegistry::new(&config, RelayMetrics::new()),
                now: Instant::now(),
                receivers: Vec::new(),
            }
        }

        /// Terminals from 100 on belong to another workspace.
        fn key(id: usize) -> ChannelKey {
            ChannelKey {
                workspace_id: format!("ws-{}", id / 100),
                channel_id: format!("t-{id}"),
                ..key()
            }
        }

        fn attach(&mut self, id: usize, role: Role) -> ConnGen {
            let (tx, rx) = channel(1024, 16 * 1024 * KIB);
            self.receivers.push(rx);
            let viewer = ViewerEpochs::default();
            self.reg
                .attach(&Self::key(id), role, viewer, 0, tx, self.now)
                .unwrap()
                .gen
        }

        fn leave(&mut self, id: usize, viewer: ConnGen) {
            self.reg.detach(&Self::key(id), Role::Client, viewer);
            let mut channels = self.reg.channels();
            channels.get_mut(&Self::key(id)).unwrap().unwatched_since = self.now;
        }

        /// Pass more than the pair timeout (5 seconds).
        fn wait(&mut self) {
            self.now += Duration::from_secs(6);
        }

        /// A terminal whose machine is connected and has printed 200 KiB.
        fn terminal(&mut self, id: usize, watched: bool) -> ConnGen {
            let agent = self.attach(id, Role::Agent);
            if watched {
                self.attach(id, Role::Client);
            }
            for seq in 0..25 {
                self.print(id, agent, seq);
            }
            agent
        }

        fn print(&self, id: usize, agent: ConnGen, seq: u64) {
            let output = frame(seq, &"x".repeat(8 * KIB));
            let sent = self
                .reg
                .try_forward(&Self::key(id), Role::Agent, agent, &output, self.now);
            assert!(matches!(sent, Attempt::Done(true)));
        }

        /// What the terminal would replay, in KiB.
        fn kept(&self, id: usize) -> usize {
            let channels = self.reg.channels();
            let frames = replay_dir(&channels[&Self::key(id)].to_client, 0);
            frames.iter().map(|frame| frame.data.len()).sum::<usize>() / KIB
        }
    }

    #[tokio::test]
    async fn over_the_budget_the_terminal_left_the_longest_ago_is_trimmed_first() {
        let mut relay = Budgeted::new();
        relay.terminal(0, true);
        let left = relay.attach(1, Role::Client);
        relay.terminal(1, false);
        for id in 2..5 {
            relay.terminal(id, false);
            relay.now += Duration::from_millis(1);
        }
        assert!((0..5).all(|id| relay.kept(id) == 200), "within the budget");

        // Its viewer left last, although its machine connected before the others.
        relay.leave(1, left);
        relay.wait();
        relay.terminal(5, true);
        let kept: Vec<_> = (0..6).map(|id| relay.kept(id)).collect();
        assert_eq!(kept, [200, 200, 64, 64, 200, 200]);
        assert_eq!(relay.reg.held.get(), 928 * KIB);
        let metrics = relay.reg.metrics().render_prometheus();
        assert!(metrics.contains(&format!("opengeni_relay_replay_bytes {}", 928 * KIB)));
    }

    #[tokio::test]
    async fn unwatched_terminals_stay_within_the_budget_and_connected() {
        let mut relay = Budgeted::new();
        for id in 0..12 {
            relay.terminal(id, false);
            relay.wait();
            assert!(relay.reg.held.get() <= 1024 * KIB);
        }
        assert_eq!(relay.reg.channels().len(), 12);
        assert!((0..12).all(|id| relay.kept(id) >= 64));
    }

    #[tokio::test]
    async fn over_the_budget_a_viewer_that_lost_its_connection_misses_nothing() {
        let mut relay = Budgeted::new();
        for id in 1..6 {
            relay.terminal(id, true);
        }
        let agent = relay.attach(0, Role::Agent);
        let viewer = relay.attach(0, Role::Client);
        relay.leave(0, viewer);
        for seq in 0..25 {
            relay.print(0, agent, seq);
            relay.reg.reap_half_open(relay.now);
        }
        assert_eq!(relay.kept(0), 200);

        // Its viewer did not come back.
        relay.wait();
        relay.print(0, agent, 25);
        relay.reg.reap_half_open(relay.now);
        assert_eq!(relay.kept(0), 64);
    }

    #[tokio::test]
    async fn far_over_the_budget_terminals_left_just_now_give_up_output_too() {
        let mut relay = Budgeted::new();
        for id in 0..12 {
            relay.terminal(id, false);
            relay.now += Duration::from_millis(1);
            assert!(relay.reg.held.get() <= (1280 + 64) * KIB);
        }
        // The one left the longest ago first, and no more than needed.
        assert_eq!(relay.kept(0), 64);
        assert_eq!(relay.kept(11), 200);
        assert!(relay.reg.held.get() > 1024 * KIB);
    }

    #[tokio::test]
    async fn a_workspace_within_its_share_keeps_its_replay_whatever_others_keep() {
        // Another workspace's terminals fill the relay, watched or not.
        for watched in [true, false] {
            let mut relay = Budgeted::new();
            relay.terminal(0, false);
            relay.terminal(1, false);
            relay.wait();
            for id in 100..103 {
                relay.terminal(id, watched);
                relay.now += Duration::from_millis(1);
            }
            relay.wait();
            relay.terminal(110, watched);
            assert_eq!([relay.kept(0), relay.kept(1)], [200, 200]);
            assert_eq!(relay.kept(100), if watched { 200 } else { 64 });
        }
    }

    #[tokio::test]
    async fn far_over_the_budget_workspaces_within_their_share_give_up_output_too() {
        let mut relay = Budgeted::new();
        for id in 0..5 {
            relay.terminal(id, true);
        }
        for workspace in 1..5 {
            relay.terminal(workspace * 100, false);
            relay.wait();
            assert!(relay.reg.held.get() <= (1280 + 64) * KIB);
        }
        assert!((0..5).all(|id| relay.kept(id) == 200), "watched");
    }

    #[tokio::test]
    async fn far_over_the_budget_output_left_long_ago_goes_before_a_viewer_that_just_left() {
        let mut relay = Budgeted::new();
        relay.terminal(100, false);
        relay.terminal(200, false);
        relay.wait();
        for id in 0..4 {
            relay.terminal(id, true);
        }
        relay.terminal(4, false);
        assert_eq!(relay.kept(4), 200);
        assert!(relay.reg.held.get() <= 1280 * KIB);
    }

    #[tokio::test]
    async fn over_the_budget_input_is_kept() {
        let mut relay = Budgeted::new();
        relay.terminal(0, false);
        let viewer = relay.attach(0, Role::Client);
        for seq in 0..25 {
            let input = frame(seq, &"x".repeat(8 * KIB));
            assert!(relay
                .reg
                .forward_now(&Budgeted::key(0), Role::Client, viewer, input));
        }
        relay.leave(0, viewer);
        relay.wait();
        for id in 1..6 {
            relay.terminal(id, true);
        }
        assert_eq!(relay.kept(0), 64);
        let channels = relay.reg.channels();
        assert_eq!(channels[&Budgeted::key(0)].to_agent.bytes(), 200 * KIB);
    }

    #[tokio::test]
    async fn a_picture_stream_keeps_only_its_newest_picture() {
        // A desktop, and a browser or computer view.
        for port in [DESKTOP_STREAM_PORT, 40_001] {
            let reg = registry();
            let pictures = ChannelKey { port, ..key() };
            let (agent, _agent_rx, _client_rx) = attach_pair(&reg, &pictures, 16);
            for s in 0..5 {
                assert!(reg.forward_now(&pictures, Role::Agent, agent, frame(s, "picture")));
            }
            assert_eq!(reg.held.get(), "picture".len());
            let (tx, _rx) = channel(16, 1024);
            let viewer = ViewerEpochs::lease_only(0);
            let attached = reg
                .attach(&pictures, Role::Client, viewer, 0, tx, Instant::now())
                .unwrap();
            let replayed: Vec<u64> = attached.replay.iter().map(|f| f.seq).collect();
            assert_eq!(replayed, [4]);
        }
    }

    #[tokio::test]
    async fn watched_terminals_over_the_budget_keep_their_replay() {
        let mut relay = Budgeted::new();
        let agents: Vec<_> = (0..8).map(|id| relay.terminal(id, true)).collect();
        relay.wait();
        relay.reg.reap_half_open(relay.now);
        relay.print(0, agents[0], 25);
        assert_eq!(relay.kept(0), 208);
        assert!((1..8).all(|id| relay.kept(id) == 200));
        // With nothing to cut, it does not look again for every message.
        assert!(relay.reg.trim_above.load(Ordering::Relaxed) > relay.reg.held.get());
        // Every message also waits for its viewer: nothing live was dropped.
        for rx in relay.receivers.iter_mut().skip(1).step_by(2) {
            for expected in 0..25 {
                assert_eq!(seq(&rx.recv().await.unwrap()), expected);
            }
        }
        // Once the others end, the budget holds and the next trim starts there again.
        for (id, agent) in agents.into_iter().enumerate().skip(1) {
            let close = RelayMessage::Close(StreamClose::default());
            relay
                .reg
                .close(&Budgeted::key(id), Role::Agent, agent, close);
        }
        assert_eq!(relay.reg.held.get(), 208 * KIB);
        relay.reg.reap_half_open(relay.now);
        assert_eq!(relay.reg.trim_above.load(Ordering::Relaxed), 1024 * KIB);
    }

    #[tokio::test]
    async fn a_quiet_terminal_without_a_viewer_keeps_only_its_last_output() {
        let reg = registry();
        let start = Instant::now();
        let (agent_tx, _agent_rx) = channel(16, 1024);
        let agent = reg
            .attach(
                &key(),
                Role::Agent,
                ViewerEpochs::default(),
                0,
                agent_tx,
                start,
            )
            .unwrap();
        let held = || -> Vec<u64> {
            let channels = reg.channels();
            let replay = replay_dir(&channels[&key()].to_client, 0);
            replay.iter().map(|frame| frame.seq).collect()
        };
        let output = "x".repeat(8 * 1024);
        for seq in 0..60 {
            reg.try_forward(&key(), Role::Agent, agent.gen, &frame(seq, &output), start);
        }
        reg.reap_half_open(start);
        assert_eq!(held(), (0..60).collect::<Vec<_>>(), "within the timeout");

        assert_eq!(reg.reap_half_open(start + Duration::from_secs(3600)), 0);
        assert_eq!(held(), (52..60).collect::<Vec<_>>());
    }

    #[tokio::test]
    async fn authority_floor_rejects_stale_and_ignores_absent_claims() {
        let reg = registry();
        let now = Instant::now();
        let (a_tx, _a_rx) = channel(4, 1024);
        reg.attach(&key(), Role::Agent, ViewerEpochs::default(), 0, a_tx, now)
            .unwrap();
        // A viewer with authority epoch 3 establishes the floor.
        let (c_tx, _c_rx) = channel(4, 1024);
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
        let (stale_tx, _stale_rx) = channel(4, 1024);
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
        let (legacy_tx, _legacy_rx) = channel(4, 1024);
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

    #[tokio::test]
    async fn a_renewal_passes_the_same_epoch_fences_as_an_attach() {
        let reg = registry();
        let (_agent, _agent_rx, _client_rx) = attach_pair(&reg, &key(), 4);
        let client = live_gen(&reg, &key(), Role::Client);
        let renew =
            |gen, epoch| reg.renew(&key(), Role::Client, gen, ViewerEpochs::lease_only(epoch));
        renew(client, 3).expect("a newer epoch");
        assert_eq!(renew(client, 2), Err(AttachError::StaleEpoch));
        renew(client, 3).expect("the refused renewal changed nothing");

        // A connection that was replaced cannot renew.
        let (tx, _rx) = channel(4, 1024);
        reg.attach(
            &key(),
            Role::Client,
            ViewerEpochs::lease_only(3),
            0,
            tx,
            Instant::now(),
        )
        .unwrap();
        assert_eq!(renew(client, 9), Err(AttachError::StaleEpoch));
    }
}
