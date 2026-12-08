//! The agent link's logic, without input or output: what the host does
//! for each operation a guest's agent sends, each frame a gateway sends and
//! each link that comes or goes. [`crate::hub`] runs it; tests drive it
//! directly.
//!
//! The rules ([`docs/agent-link.md`](../../../docs/agent-link.md),
//! sections 3 and 5):
//!
//! - A guest's connection gets `INFO` once its gateway's link is up, and
//!   the `PONG` for its first `PING` once its session is open, so an agent
//!   that counts itself connected is reachable end to end. A link that
//!   goes ends the connections of its sandboxes, as a server that goes
//!   would.
//! - A session belongs to the sandbox and the agent's connection instance,
//!   not to one connection: it stays open while the sandbox sleeps, and a
//!   connection with the same instance takes up its subscriptions. An agent
//!   holds several connections at once (Opengeni's agent opens a control
//!   and a bulk one), each with subscriptions of its own; a connection of
//!   another instance starts a new session and ends them all.
//! - A message for a subscription no connection holds waits until a
//!   connection subscribes to it again or it has waited
//!   [`Settings::hold_ms`]. What waits for a sandbox is bounded
//!   ([`Settings::max_waiting`] and [`Settings::waiting_bytes`]); one more
//!   is dropped, as a NATS server drops a message for a slow consumer, and
//!   its sender times out.
//! - A request, a message with a reply subject someone waits on, wakes its
//!   sandbox: at once when the host does not say it runs, and otherwise at
//!   most once per [`Settings::wake_every_ms`], which counts it as active
//!   and withdraws a sleep asked of it. A request delivered to the agent,
//!   or waiting for it, is then owed an answer until the agent publishes
//!   on that reply subject, the request is [`Settings::hold_ms`] old, or
//!   it goes unread (dropped from what waits, or delivered to an agent
//!   process another replaced); a sandbox that goes to sleep owing one is
//!   woken again. Any other message (an acknowledgement, a receipt, a notice)
//!   reaches the agent whenever it runs and never wakes it, so an explicit
//!   sleep stays until something asks the agent for something.
//! - A no-wake request ([`NO_WAKE_HEADER`]) never wakes its sandbox, is not
//!   activity and never waits: it is delivered only while the host says
//!   the sandbox runs and its agent holds the subscription, and otherwise
//!   the host answers it itself ([`UNANSWERED_HEADER`]). One delivered is
//!   never owed: if the sandbox goes to sleep before its agent answers, the
//!   host answers it then. Only the host says so: the header is dropped
//!   from what an agent publishes.
//! - A request that asks to be told when its sandbox cannot be woken
//!   ([`ANSWER_IF_FULL_HEADER`]) waits on the host while the host does not
//!   say its sandbox runs, and is not sent into the sleeping guest's
//!   stream; what arrives for its subscription after it waits behind it,
//!   so a subscription's messages keep their order. Once the host says the
//!   sandbox runs, all of it goes to the agent. When the host has no room
//!   to wake the sandbox ([`Input::Full`]), the host answers each such
//!   request waiting for it itself, at once ([`Unanswered::Full`]), drops
//!   it, and sends on what waited behind it: one answered so never reached
//!   the agent, and its sender wakes the sandbox through the fleet.
//! - Subscriptions a reconnected agent did not take up within
//!   [`Settings::grace_ms`] end, and so do those of a connection that
//!   ended while others of its agent stay, each counted from when it was
//!   left.
//! - What a guest can make the host keep is bounded: its connections
//!   ([`Settings::max_conns`]), the subscriptions of its sandbox and of
//!   each connection ([`Settings::max_subs`]), and what a connection sends
//!   before its session opens ([`Settings::pending_bytes`], every
//!   operation counted by [`ClientOp::cost`]). The [`crate::Hub`] bounds
//!   the rest: what is in flight from a connection and what waits to be
//!   written to it.

mod conns;
mod frames;

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use bytes::Bytes;
use compute_protocol::link::{
    ANSWER_IF_FULL_HEADER, AgentLink, Busy, GatewayFrame, Headers, HostFrame, NO_WAKE_HEADER,
    Relay, Running, UNANSWERED_HEADER, Unanswered, has_header, may_publish,
};

use crate::nats::{ClientOp, ServerOp};
use crate::nats::{OP_OVERHEAD, header_block_len};
use crate::saved::{Saved, SavedSub};

/// A guest connection's number, unique on the host.
pub type ConnId = u64;
/// A link's number, unique on the host: each time a gateway's link comes
/// up it has a new one.
pub type LinkId = u64;

/// The prefix of an agent's `CONNECT` name, before its instance.
pub const CONNECTION_NAME: &str = "opengeni-agent/connection/";

/// How the host keeps sessions.
#[derive(Clone, Debug)]
pub struct Settings {
    /// How long a message waits for a connection to take it.
    pub hold_ms: u64,
    /// How long a reconnected agent has to subscribe again.
    pub grace_ms: u64,
    /// The first wait before opening a session again after a transient
    /// refusal; it doubles up to `retry_max_ms`.
    pub retry_min_ms: u64,
    pub retry_max_ms: u64,
    /// Requests wake a sandbox the host says runs at most this often; a
    /// sandbox it does not say runs is woken for each.
    pub wake_every_ms: u64,
    /// What a connection may send before its session opens, by
    /// [`ClientOp::cost`]; past it, the connection ends as a slow consumer.
    pub pending_bytes: usize,
    /// Connections a sandbox's guest may hold open at once; one past it
    /// is refused. Opengeni's agent holds two.
    pub max_conns: usize,
    /// Subscriptions a sandbox's session, and each of its connections,
    /// may hold; one past it is refused, as a NATS server refuses one past
    /// its limit. Opengeni's agent holds a handful.
    pub max_subs: usize,
    /// Messages that may wait for a sandbox's agent at once; one more is
    /// dropped. Opengeni sends a sleeping agent a few at a time. It also
    /// bounds the requests delivered to a sandbox's agent that it is kept
    /// owing answers to, one by one: past it, its agent owes answers to all
    /// it got since, until the latest is [`Settings::hold_ms`] old, as no
    /// answer to them is told apart.
    pub max_waiting: usize,
    /// What the messages waiting for a sandbox's agent may hold, each
    /// counted as its bytes plus [`OP_OVERHEAD`]; one past it is dropped.
    pub waiting_bytes: usize,
    /// Seeds the jitter of retries.
    pub seed: u64,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            hold_ms: 120_000,
            grace_ms: 10_000,
            retry_min_ms: 1_000,
            retry_max_ms: 30_000,
            wake_every_ms: 250,
            pending_bytes: 4 << 20,
            max_conns: 16,
            max_subs: 1024,
            max_waiting: 1024,
            waiting_bytes: 16 << 20,
            seed: 0x9e37_79b9_7f4a_7c15,
        }
    }
}

/// The `-ERR` a NATS server sends for a subscription past its limit.
pub(crate) const MAX_SUBS: &str = "Maximum Subscriptions Exceeded";
/// The `-ERR` a NATS server sends for a connection past its limit.
pub(crate) const MAX_CONNS: &str = "maximum connections exceeded";

/// Something that happened.
#[derive(Clone, Debug)]
pub enum Input {
    /// A sandbox on the host runs Opengeni's agent behind `link`, with the
    /// session kept on disk, if any. Again for a sandbox already attached,
    /// a new ticket or gateway, as after it was adopted again.
    Attach {
        sandbox: String,
        link: AgentLink,
        saved: Option<Saved>,
    },
    /// The sandbox left the host: its session ends.
    Detach { sandbox: String },
    /// The sandbox's agent process is gone for good: its VM ended and no
    /// copy of its memory is kept to resume it. Its session ends, with what
    /// waits for it, and the sandbox's next agent starts a new one.
    Gone { sandbox: String },
    /// A guest connection for `sandbox` was accepted.
    Accepted { conn: ConnId, sandbox: String },
    /// A guest connection sent an operation.
    Guest { conn: ConnId, op: ClientOp },
    /// A guest connection ended.
    GuestClosed { conn: ConnId },
    /// `gateway`'s link came up and said hello.
    LinkUp {
        gateway: String,
        link: LinkId,
        max_payload: u32,
    },
    /// A frame arrived on a link.
    Gateway {
        link: LinkId,
        frame: GatewayFrame,
        payload: Bytes,
    },
    /// A link went.
    LinkDown { link: LinkId },
    /// Whether a sandbox runs, for its gateway to show.
    Running { sandbox: String, running: Running },
    /// What its host is busy with that keeps a sandbox from running for
    /// now, if anything, for its gateway to tell apart from its agent
    /// failing.
    Busy { sandbox: String, busy: Option<Busy> },
    /// The host had no room to wake the sandbox: each request waiting for
    /// it that asked to be told ([`ANSWER_IF_FULL_HEADER`]) is answered and
    /// dropped.
    Full { sandbox: String },
    /// Time passed.
    Tick,
}

/// Something the host is to do.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Effect {
    /// Keep a link to `gateway` up.
    Dial { gateway: String },
    /// No sandbox needs `gateway` any more.
    Hangup { gateway: String },
    /// Send a frame on a link.
    Frame {
        link: LinkId,
        frame: HostFrame,
        payload: Bytes,
    },
    /// Send an operation to a guest connection.
    ToGuest { conn: ConnId, op: ServerOp },
    /// End a guest connection, after what was sent to it.
    CloseGuest { conn: ConnId },
    /// Wake the sandbox, if it sleeps, and count it as active.
    Wake { sandbox: String },
    /// Keep the sandbox's session on disk, or remove it for `None`.
    Save {
        sandbox: String,
        saved: Option<Saved>,
    },
}

/// The host's sessions.
#[derive(Debug)]
pub struct Core {
    settings: Settings,
    rng: u64,
    sandboxes: BTreeMap<String, Sandbox>,
    conns: BTreeMap<ConnId, Conn>,
    links: BTreeMap<String, Link>,
    /// The gateway of each link that is up.
    link_ids: BTreeMap<LinkId, String>,
    effects: Vec<Effect>,
}

#[derive(Debug)]
struct Sandbox {
    gateway: String,
    ticket: String,
    /// The agent's connection instance, once one connected.
    instance: Option<String>,
    session: Session,
    /// By the host's sid.
    subs: BTreeMap<u32, Sub>,
    next_sid: u32,
    /// Messages for subscriptions no connection holds.
    waiting: Waiting,
    relay: Option<Relay>,
    /// The connections of its instance that said `CONNECT`.
    conns: BTreeSet<ConnId>,
    /// Its connections the host holds, whatever their stage.
    accepted: usize,
    /// The gateway refused it for good, until a new ticket.
    refused: bool,
    retry_at: Option<u64>,
    retry_delay: u64,
    /// The earliest time a subscription no connection took up ends.
    grace_until: Option<u64>,
    /// When it was last woken.
    woke_at: Option<u64>,
    /// The requests delivered to its agent that it owes an answer to, by
    /// reply subject, with when each arrived; those waiting for it are
    /// owed as long as they wait.
    unanswered: BTreeMap<String, u64>,
    /// When the latest request delivered to its agent arrived that
    /// [`Sandbox::unanswered`] had no room for: until it is
    /// [`Settings::hold_ms`] old, the agent owes an answer as if it never
    /// sent one.
    untracked: Option<u64>,
    /// The no-wake requests delivered to its agent that it has not
    /// answered, by reply subject, with when each arrived. It is never
    /// woken for them: the host answers them itself when it sleeps.
    quiet: BTreeMap<String, u64>,
    /// Whether it runs, as the host last said; every session that opens is
    /// told.
    running: Option<Running>,
    /// What its host is busy with, as it last said; told with `running`.
    busy: Option<Busy>,
}

impl Sandbox {
    /// Keeps [`Sandbox::grace_until`] the earliest of its subscriptions'.
    fn regrace(&mut self) {
        self.grace_until = self.subs.values().filter_map(|sub| sub.ends_at).min();
    }

    /// Its agent published on `subject`, which answers the request it owed
    /// an answer on it, if any.
    fn answered(&mut self, subject: &str) {
        if !self.unanswered.is_empty() {
            self.unanswered.remove(subject);
        }
        if !self.quiet.is_empty() {
            self.quiet.remove(subject);
        }
    }

    /// Nothing delivered to its agent will be answered: another agent
    /// process holds its session.
    fn owes_nothing(&mut self) {
        self.unanswered.clear();
        self.untracked = None;
        self.quiet.clear();
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Session {
    Idle,
    Opening { link: LinkId, s: u32 },
    Open { link: LinkId, s: u32, scope: String },
}

impl Session {
    fn on(&self) -> Option<(LinkId, u32)> {
        match self {
            Self::Idle => None,
            Self::Opening { link, s } | Self::Open { link, s, .. } => Some((*link, *s)),
        }
    }
}

#[derive(Debug)]
struct Sub {
    subject: String,
    queue: Option<String>,
    /// The connection that holds it, and its sid there.
    guest: Option<(ConnId, String)>,
    /// Messages delivered since that connection subscribed.
    delivered: u64,
    /// Unsubscribe once that many were delivered.
    max: Option<u64>,
    /// When it ends if no connection takes it up: set while no connection
    /// holds it and others of its agent's connections stay.
    ends_at: Option<u64>,
}

#[derive(Debug)]
struct Queued {
    sid: u32,
    at: u64,
    subject: String,
    reply: Option<String>,
    headers: Option<Headers>,
    payload: Bytes,
}

impl Queued {
    /// Whether it is a no-wake request ([`NO_WAKE_HEADER`]).
    fn quiet(&self) -> bool {
        self.reply.is_some() && has_header(self.headers.as_ref(), NO_WAKE_HEADER)
    }

    /// Whether it is a request that asked to be told when its sandbox
    /// cannot be woken ([`ANSWER_IF_FULL_HEADER`]). A no-wake request never
    /// wakes anything, so it is never one.
    fn answers_if_full(&self) -> bool {
        self.reply.is_some()
            && has_header(self.headers.as_ref(), ANSWER_IF_FULL_HEADER)
            && !self.quiet()
    }

    /// What keeping it costs: every byte it holds, plus [`OP_OVERHEAD`].
    fn cost(&self) -> usize {
        OP_OVERHEAD
            + self.subject.len()
            + self.reply.as_ref().map_or(0, String::len)
            + self.headers.as_ref().map_or(0, header_block_len)
            + self.payload.len()
    }
}

/// Messages waiting for a sandbox's agent, oldest first, and what keeping
/// them costs.
#[derive(Debug, Default)]
struct Waiting {
    messages: VecDeque<Queued>,
    bytes: usize,
    /// One was dropped since the last went: the next drop is not logged.
    dropping: bool,
}

impl Waiting {
    /// Keeps `queued` if it fits the bounds; `false` if it was dropped.
    fn push(&mut self, queued: Queued, settings: &Settings) -> bool {
        let cost = queued.cost();
        if self.messages.len() >= settings.max_waiting
            || self.bytes.saturating_add(cost) > settings.waiting_bytes
        {
            return false;
        }
        self.bytes += cost;
        self.messages.push_back(queued);
        true
    }

    /// When the oldest arrived.
    fn oldest(&self) -> Option<u64> {
        self.messages.front().map(|queued| queued.at)
    }

    /// Drops those that arrived at or before `at`.
    /// Drops those that waited since `at` or before, and returns them.
    fn expire(&mut self, at: u64) -> Vec<Queued> {
        let mut expired = Vec::new();
        while self.messages.front().is_some_and(|queued| queued.at <= at) {
            expired.extend(self.pop_front());
        }
        expired
    }

    fn pop_front(&mut self) -> Option<Queued> {
        let queued = self.messages.pop_front()?;
        self.bytes -= queued.cost();
        self.dropping = false;
        Some(queued)
    }

    /// Takes those for `sid`, in order.
    fn take(&mut self, sid: u32) -> VecDeque<Queued> {
        let (taken, rest): (VecDeque<Queued>, VecDeque<Queued>) =
            std::mem::take(&mut self.messages)
                .into_iter()
                .partition(|queued| queued.sid == sid);
        self.messages = rest;
        if !taken.is_empty() {
            self.bytes -= taken.iter().map(Queued::cost).sum::<usize>();
            self.dropping = false;
        }
        taken
    }

    fn clear(&mut self) {
        *self = Self::default();
    }

    /// Whether a message for `sid` waits.
    fn holds(&self, sid: u32) -> bool {
        self.messages.iter().any(|queued| queued.sid == sid)
    }

    /// Takes, in order, those `send` lets go, stopping for each
    /// subscription at the first it keeps, so what is taken keeps the
    /// order of its subscription.
    fn release(&mut self, send: impl Fn(&Queued) -> bool) -> Vec<Queued> {
        if self.messages.is_empty() {
            return Vec::new();
        }
        let mut kept_sids = BTreeSet::new();
        let mut taken = Vec::new();
        let mut kept = VecDeque::new();
        for queued in std::mem::take(&mut self.messages) {
            if !kept_sids.contains(&queued.sid) && send(&queued) {
                self.bytes -= queued.cost();
                taken.push(queued);
            } else {
                kept_sids.insert(queued.sid);
                kept.push_back(queued);
            }
        }
        self.messages = kept;
        if !taken.is_empty() {
            self.dropping = false;
        }
        taken
    }

    /// Takes, in order, every request that asked to be told when its
    /// sandbox cannot be woken.
    fn take_answering_if_full(&mut self) -> Vec<Queued> {
        if !self.messages.iter().any(Queued::answers_if_full) {
            return Vec::new();
        }
        let (taken, rest): (VecDeque<Queued>, VecDeque<Queued>) =
            std::mem::take(&mut self.messages)
                .into_iter()
                .partition(Queued::answers_if_full);
        self.messages = rest;
        if !taken.is_empty() {
            self.bytes -= taken.iter().map(Queued::cost).sum::<usize>();
            self.dropping = false;
        }
        taken.into()
    }
}

#[derive(Debug)]
struct Conn {
    sandbox: String,
    stage: Stage,
    verbose: bool,
    /// What it sent before its session opened, in order.
    pending: Vec<ClientOp>,
    pending_bytes: usize,
    /// Its sids.
    sids: BTreeMap<String, Target>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    /// Waits for its gateway's link, to send `INFO`.
    AwaitInfo,
    AwaitConnect,
    Connected,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Target {
    Host(u32),
    Relay,
}

#[derive(Debug)]
struct Link {
    id: Option<LinkId>,
    max_payload: u32,
    next_s: u32,
    /// The sandbox of each session on the link that is up.
    sessions: BTreeMap<u32, String>,
}

impl Core {
    #[must_use]
    pub fn new(settings: Settings) -> Self {
        Self {
            rng: settings.seed | 1,
            settings,
            sandboxes: BTreeMap::new(),
            conns: BTreeMap::new(),
            links: BTreeMap::new(),
            link_ids: BTreeMap::new(),
            effects: Vec::new(),
        }
    }

    /// Takes what is to be done, in order.
    pub fn take(&mut self) -> Vec<Effect> {
        std::mem::take(&mut self.effects)
    }

    /// When [`Input::Tick`] next has something to do, if ever.
    #[must_use]
    pub fn deadline(&self) -> Option<u64> {
        self.sandboxes
            .values()
            .flat_map(|sandbox| {
                [
                    sandbox
                        .waiting
                        .oldest()
                        .map(|at| at + self.settings.hold_ms),
                    sandbox.grace_until,
                    sandbox.retry_at,
                ]
            })
            .flatten()
            .min()
    }

    /// Whether `sandbox` is attached.
    #[must_use]
    pub fn attached(&self, sandbox: &str) -> bool {
        self.sandboxes.contains_key(sandbox)
    }

    /// Handles `input`, at `now` in milliseconds.
    pub fn on(&mut self, now: u64, input: Input) {
        match input {
            Input::Attach {
                sandbox,
                link,
                saved,
            } => self.attach(now, &sandbox, link, saved),
            Input::Detach { sandbox } => self.detach(now, &sandbox),
            Input::Gone { sandbox } => self.gone(now, &sandbox),
            Input::Accepted { conn, sandbox } => self.accepted(conn, sandbox),
            Input::Guest { conn, op } => self.guest(now, conn, op),
            Input::GuestClosed { conn } => self.drop_conn(now, conn),
            Input::LinkUp {
                gateway,
                link,
                max_payload,
            } => self.link_up(now, &gateway, link, max_payload),
            Input::Gateway {
                link,
                frame,
                payload,
            } => self.gateway(now, link, frame, payload),
            Input::LinkDown { link } => self.link_down(now, link),
            Input::Running { sandbox, running } => self.running(now, &sandbox, running),
            Input::Busy { sandbox, busy } => self.busy(&sandbox, busy),
            Input::Full { sandbox } => self.full(now, &sandbox),
            Input::Tick => self.tick(now),
        }
    }

    fn attach(&mut self, now: u64, id: &str, link: AgentLink, saved: Option<Saved>) {
        if let Some(sandbox) = self.sandboxes.get(id) {
            if sandbox.gateway == link.gateway && sandbox.ticket == link.ticket {
                return;
            }
            // A new placement: its session opens again under the new
            // ticket, and its agent connects again to be let in by it.
            self.end_session(id);
            self.close_sandbox_conns(now, id, None);
            let sandbox = self.sandboxes.get_mut(id).expect("checked above");
            let old = std::mem::replace(&mut sandbox.gateway, link.gateway.clone());
            sandbox.ticket = link.ticket;
            sandbox.refused = false;
            sandbox.retry_at = None;
            sandbox.retry_delay = self.settings.retry_min_ms;
            if old != link.gateway {
                self.use_gateway(&link.gateway);
                self.release_gateway(&old);
            }
            self.try_open(now, id);
            return;
        }
        let (instance, subs, next_sid) = match saved {
            Some(saved) => (
                Some(saved.instance),
                saved
                    .subs
                    .into_iter()
                    .map(|sub| {
                        (
                            sub.sid,
                            Sub {
                                subject: sub.subject,
                                queue: sub.queue,
                                guest: None,
                                delivered: 0,
                                max: None,
                                ends_at: None,
                            },
                        )
                    })
                    .collect(),
                saved.next_sid.max(1),
            ),
            None => (None, BTreeMap::new(), 1),
        };
        self.use_gateway(&link.gateway);
        self.sandboxes.insert(
            id.to_owned(),
            Sandbox {
                gateway: link.gateway,
                ticket: link.ticket,
                instance,
                session: Session::Idle,
                subs,
                next_sid,
                waiting: Waiting::default(),
                relay: None,
                conns: BTreeSet::new(),
                accepted: 0,
                refused: false,
                retry_at: None,
                retry_delay: self.settings.retry_min_ms,
                grace_until: None,
                woke_at: None,
                unanswered: BTreeMap::new(),
                untracked: None,
                quiet: BTreeMap::new(),
                running: None,
                busy: None,
            },
        );
        self.try_open(now, id);
    }

    fn detach(&mut self, now: u64, id: &str) {
        if !self.sandboxes.contains_key(id) {
            return;
        }
        self.end_session(id);
        self.close_sandbox_conns(now, id, None);
        let sandbox = self.sandboxes.remove(id).expect("checked above");
        // Connections still waiting for their first operation.
        let waiting: Vec<ConnId> = self
            .conns
            .iter()
            .filter(|(_, conn)| conn.sandbox == id)
            .map(|(conn, _)| *conn)
            .collect();
        for conn in waiting {
            self.close_conn(now, conn, None);
        }
        self.effects.push(Effect::Save {
            sandbox: id.to_owned(),
            saved: None,
        });
        self.release_gateway(&sandbox.gateway);
    }

    /// The sandbox's agent process is gone for good, so its session can
    /// never be held again: it ends, and its gateway no longer routes to
    /// an agent that is not there. Nothing waits for that agent either:
    /// what waited was never delivered, and its senders hear that the
    /// session ended. The sandbox stays attached, so its next agent's
    /// connection opens a session of its own. Nothing for a sandbox whose
    /// agent is already gone.
    fn gone(&mut self, now: u64, id: &str) {
        let Some(sandbox) = self.sandboxes.get(id) else {
            return;
        };
        if sandbox.instance.is_none() {
            return;
        }
        self.end_session(id);
        self.close_sandbox_conns(now, id, None);
        let sandbox = self.sandboxes.get_mut(id).expect("checked above");
        sandbox.instance = None;
        sandbox.subs.clear();
        sandbox.next_sid = 1;
        sandbox.waiting.clear();
        sandbox.owes_nothing();
        sandbox.relay = None;
        sandbox.retry_at = None;
        sandbox.retry_delay = self.settings.retry_min_ms;
        sandbox.grace_until = None;
        self.save(id);
    }

    fn use_gateway(&mut self, gateway: &str) {
        if !self.links.contains_key(gateway) {
            self.links.insert(
                gateway.to_owned(),
                Link {
                    id: None,
                    max_payload: 0,
                    next_s: 1,
                    sessions: BTreeMap::new(),
                },
            );
            self.effects.push(Effect::Dial {
                gateway: gateway.to_owned(),
            });
        }
    }

    fn release_gateway(&mut self, gateway: &str) {
        if self
            .sandboxes
            .values()
            .any(|sandbox| sandbox.gateway == gateway)
        {
            return;
        }
        if let Some(link) = self.links.remove(gateway) {
            if let Some(id) = link.id {
                self.link_ids.remove(&id);
            }
            self.effects.push(Effect::Hangup {
                gateway: gateway.to_owned(),
            });
        }
    }

    /// Opens the sandbox's session if it can be: it has an instance, no
    /// session, no refusal or wait, and its link is up.
    fn try_open(&mut self, now: u64, id: &str) {
        let Some(sandbox) = self.sandboxes.get_mut(id) else {
            return;
        };
        if sandbox.refused
            || sandbox.session != Session::Idle
            || sandbox.retry_at.is_some_and(|at| at > now)
        {
            return;
        }
        let Some(instance) = sandbox.instance.clone() else {
            return;
        };
        let Some(link) = self.links.get_mut(&sandbox.gateway) else {
            return;
        };
        let Some(link_id) = link.id else {
            return;
        };
        let s = link.next_s;
        link.next_s += 1;
        link.sessions.insert(s, id.to_owned());
        sandbox.session = Session::Opening { link: link_id, s };
        sandbox.retry_at = None;
        self.effects.push(Effect::Frame {
            link: link_id,
            frame: HostFrame::Open {
                s,
                sandbox: id.to_owned(),
                ticket: sandbox.ticket.clone(),
                connection: instance,
            },
            payload: Bytes::new(),
        });
    }

    /// Ends the sandbox's session, if it has one, telling its gateway.
    fn end_session(&mut self, id: &str) {
        let Some(sandbox) = self.sandboxes.get_mut(id) else {
            return;
        };
        let Some((link_id, s)) = std::mem::replace(&mut sandbox.session, Session::Idle).on() else {
            return;
        };
        let gateway = &sandbox.gateway;
        if let Some(link) = self.links.get_mut(gateway)
            && link.id == Some(link_id)
        {
            link.sessions.remove(&s);
            self.effects.push(Effect::Frame {
                link: link_id,
                frame: HostFrame::Close { s },
                payload: Bytes::new(),
            });
        }
    }

    fn schedule_retry(&mut self, now: u64, id: &str) {
        let jitter = self.random();
        let Some(sandbox) = self.sandboxes.get_mut(id) else {
            return;
        };
        let delay = sandbox.retry_delay;
        // Between half the delay and all of it, and never now, so that a
        // tick always moves the deadline on.
        let wait = (delay / 2 + jitter % (delay / 2 + 1)).max(1);
        sandbox.retry_at = Some(now + wait);
        sandbox.retry_delay = (delay * 2).min(self.settings.retry_max_ms);
    }

    fn random(&mut self) -> u64 {
        // xorshift64*
        self.rng ^= self.rng >> 12;
        self.rng ^= self.rng << 25;
        self.rng ^= self.rng >> 27;
        self.rng.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    fn link_up(&mut self, now: u64, gateway: &str, link_id: LinkId, max_payload: u32) {
        let Some(link) = self.links.get_mut(gateway) else {
            return;
        };
        if let Some(old) = link.id.replace(link_id) {
            self.link_ids.remove(&old);
        }
        link.max_payload = max_payload;
        link.next_s = 1;
        link.sessions.clear();
        self.link_ids.insert(link_id, gateway.to_owned());
        let waiting: Vec<ConnId> = self
            .conns
            .iter()
            .filter(|(_, conn)| {
                conn.stage == Stage::AwaitInfo
                    && self
                        .sandboxes
                        .get(&conn.sandbox)
                        .is_some_and(|sandbox| sandbox.gateway == gateway)
            })
            .map(|(conn, _)| *conn)
            .collect();
        for conn in waiting {
            self.send_info(conn, max_payload);
        }
        let ids: Vec<String> = self
            .sandboxes
            .iter()
            .filter(|(_, sandbox)| sandbox.gateway == gateway)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            // Sessions on the link that went are gone with it.
            if let Some(sandbox) = self.sandboxes.get_mut(&id) {
                sandbox.session = Session::Idle;
            }
            self.try_open(now, &id);
        }
    }

    fn link_down(&mut self, now: u64, link_id: LinkId) {
        let Some(gateway) = self.link_ids.remove(&link_id) else {
            return;
        };
        if let Some(link) = self.links.get_mut(&gateway) {
            link.id = None;
            link.sessions.clear();
        }
        let ids: Vec<String> = self
            .sandboxes
            .iter()
            .filter(|(_, sandbox)| sandbox.gateway == gateway)
            .map(|(id, _)| id.clone())
            .collect();
        for id in &ids {
            if let Some(sandbox) = self.sandboxes.get_mut(id) {
                sandbox.session = Session::Idle;
                sandbox.retry_at = None;
            }
        }
        let conns: Vec<ConnId> = self
            .conns
            .iter()
            .filter(|(_, conn)| ids.contains(&conn.sandbox))
            .map(|(conn, _)| *conn)
            .collect();
        for conn in conns {
            self.close_conn(now, conn, None);
        }
    }

    fn running(&mut self, now: u64, id: &str, running: Running) {
        let Some(sandbox) = self.sandboxes.get_mut(id) else {
            return;
        };
        if sandbox.running == Some(running) {
            return;
        }
        sandbox.running = Some(running);
        if let Session::Open { link, s, .. } = &sandbox.session {
            self.effects.push(Effect::Frame {
                link: *link,
                frame: HostFrame::State {
                    s: *s,
                    state: running,
                    busy: sandbox.busy,
                },
                payload: Bytes::new(),
            });
        }
        if running == Running::Asleep {
            // A sleeping agent changes nothing, so its session is kept
            // once more: if an earlier save was lost, this one is what a
            // restarted host opens.
            self.save(id);
            self.answer_quiet(now, id);
            self.owed(now, id);
        } else {
            // What waited for it to run goes to its agent now.
            self.send_waiting(now, id);
        }
    }

    /// Takes in what the host is busy with for sandbox `id`, telling its
    /// open session when that changed and whether it runs is known.
    fn busy(&mut self, id: &str, busy: Option<Busy>) {
        let Some(sandbox) = self.sandboxes.get_mut(id) else {
            return;
        };
        if sandbox.busy == busy {
            return;
        }
        sandbox.busy = busy;
        if let (Session::Open { link, s, .. }, Some(state)) = (&sandbox.session, sandbox.running) {
            self.effects.push(Effect::Frame {
                link: *link,
                frame: HostFrame::State { s: *s, state, busy },
                payload: Bytes::new(),
            });
        }
    }

    fn tick(&mut self, now: u64) {
        let hold = self.settings.hold_ms;
        let mut retry = Vec::new();
        let mut graced = Vec::new();
        let mut expired = Vec::new();
        for (id, sandbox) in &mut self.sandboxes {
            if let Some(at) = now.checked_sub(hold) {
                let gone = sandbox.waiting.expire(at);
                if !gone.is_empty() {
                    expired.push((id.clone(), gone));
                }
            }
            if sandbox.grace_until.is_some_and(|at| at <= now) {
                graced.push(id.clone());
            }
            if sandbox.retry_at.is_some_and(|at| at <= now) {
                sandbox.retry_at = None;
                retry.push(id.clone());
            }
        }
        // A request that asked to be told is told its sandbox was not woken
        // in time, as on a refusal, and what waited behind it goes on.
        for (id, gone) in expired {
            for queued in gone {
                if queued.answers_if_full()
                    && let Some(reply) = queued.reply
                {
                    self.unanswered(&id, reply, Unanswered::Full);
                }
            }
            self.send_waiting(now, &id);
        }
        for id in graced {
            self.end_unclaimed(now, &id);
        }
        for id in retry {
            self.try_open(now, &id);
        }
    }

    /// Ends the subscriptions no connection of the session took up in
    /// time.
    fn end_unclaimed(&mut self, now: u64, id: &str) {
        let Some(sandbox) = self.sandboxes.get_mut(id) else {
            return;
        };
        if sandbox.conns.is_empty() || !matches!(sandbox.session, Session::Open { .. }) {
            // They wait again for the agent: their time starts once its
            // session is open and it is connected.
            for sub in sandbox.subs.values_mut() {
                sub.ends_at = None;
            }
            sandbox.grace_until = None;
            return;
        }
        let unclaimed: Vec<u32> = sandbox
            .subs
            .iter()
            .filter(|(_, sub)| sub.guest.is_none() && sub.ends_at.is_some_and(|at| at <= now))
            .map(|(sid, _)| *sid)
            .collect();
        sandbox.regrace();
        if unclaimed.is_empty() {
            return;
        }
        for sid in unclaimed {
            self.remove_sub(id, sid, true);
        }
        if let Some(sandbox) = self.sandboxes.get_mut(id) {
            sandbox.regrace();
        }
        self.save(id);
    }

    /// Removes a subscription and what waits for it, telling the gateway
    /// when `tell`.
    fn remove_sub(&mut self, id: &str, sid: u32, tell: bool) {
        let Some(sandbox) = self.sandboxes.get_mut(id) else {
            return;
        };
        let Some(sub) = sandbox.subs.remove(&sid) else {
            return;
        };
        sandbox.waiting.take(sid);
        if let Some((conn, guest)) = sub.guest
            && let Some(conn) = self.conns.get_mut(&conn)
        {
            conn.sids.remove(&guest);
        }
        if tell && let Some((link, s)) = sandbox.session.on() {
            self.effects.push(Effect::Frame {
                link,
                frame: HostFrame::Unsub { s, sid },
                payload: Bytes::new(),
            });
        }
    }

    fn save(&mut self, id: &str) {
        let Some(sandbox) = self.sandboxes.get(id) else {
            return;
        };
        let saved = sandbox.instance.as_ref().map(|instance| Saved {
            instance: instance.clone(),
            subs: sandbox
                .subs
                .iter()
                .map(|(sid, sub)| SavedSub {
                    sid: *sid,
                    subject: sub.subject.clone(),
                    queue: sub.queue.clone(),
                })
                .collect(),
            next_sid: sandbox.next_sid,
        });
        self.effects.push(Effect::Save {
            sandbox: id.to_owned(),
            saved,
        });
    }

    /// A request for sandbox `id`'s agent arrived: the sandbox is woken for
    /// it. While the host says it runs, at most once per
    /// [`Settings::wake_every_ms`]: a request in between needs no wake of
    /// its own, since the sandbox is woken again if it goes to sleep
    /// before it answers ([`Core::owed`]).
    pub(super) fn asked(&mut self, now: u64, id: &str) {
        let every = self.settings.wake_every_ms;
        let Some(sandbox) = self.sandboxes.get_mut(id) else {
            return;
        };
        if sandbox.running == Some(Running::Awake)
            && sandbox
                .woke_at
                .is_some_and(|at| now < at.saturating_add(every))
        {
            return;
        }
        sandbox.woke_at = Some(now);
        self.effects.push(Effect::Wake {
            sandbox: id.to_owned(),
        });
    }

    /// A request that arrived at `at`, to be answered on `reply`, reached
    /// sandbox `id`'s agent: the agent owes it an answer. Past
    /// [`Settings::max_waiting`] young ones, it owes one to all it gets
    /// until the latest is [`Settings::hold_ms`] old.
    pub(super) fn owes(&mut self, now: u64, at: u64, id: &str, reply: String) {
        let (hold, most) = (self.settings.hold_ms, self.settings.max_waiting);
        let Some(sandbox) = self.sandboxes.get_mut(id) else {
            return;
        };
        if sandbox.unanswered.len() >= most && !sandbox.unanswered.contains_key(&reply) {
            sandbox
                .unanswered
                .retain(|_, at| now < at.saturating_add(hold));
        }
        if sandbox.unanswered.len() < most || sandbox.unanswered.contains_key(&reply) {
            sandbox.unanswered.insert(reply, at);
        } else {
            sandbox.untracked = sandbox.untracked.max(Some(at));
        }
    }

    /// Sandbox `id` went to sleep: it is woken again if its agent still
    /// owes an answer to a request younger than [`Settings::hold_ms`],
    /// which it got too late to answer before it slept, or one such waits
    /// for it.
    fn owed(&mut self, now: u64, id: &str) {
        let hold = self.settings.hold_ms;
        let Some(sandbox) = self.sandboxes.get_mut(id) else {
            return;
        };
        sandbox
            .unanswered
            .retain(|_, at| now < at.saturating_add(hold));
        if sandbox
            .untracked
            .is_some_and(|at| now >= at.saturating_add(hold))
        {
            sandbox.untracked = None;
        }
        let waits = sandbox
            .waiting
            .messages
            .iter()
            .any(|queued| queued.reply.is_some() && now < queued.at.saturating_add(hold));
        if !sandbox.unanswered.is_empty() || sandbox.untracked.is_some() || waits {
            sandbox.woke_at = Some(now);
            self.effects.push(Effect::Wake {
                sandbox: id.to_owned(),
            });
        }
    }

    /// A no-wake request for sandbox `id`'s agent arrived. It never wakes
    /// the sandbox nor counts as activity, and it never waits: it is
    /// delivered only while the host says the sandbox runs and its agent
    /// holds the subscription, and otherwise the host answers it itself.
    fn quiet_request(&mut self, now: u64, id: &str, queued: Queued) {
        let (hold, most) = (self.settings.hold_ms, self.settings.max_waiting);
        let Some(sandbox) = self.sandboxes.get_mut(id) else {
            return;
        };
        let taken = matches!(sandbox.session, Session::Open { .. })
            && sandbox
                .subs
                .get(&queued.sid)
                .is_some_and(|sub| sub.guest.is_some());
        let why = if sandbox.running != Some(Running::Awake) {
            Some(Unanswered::Asleep)
        } else if !taken {
            Some(Unanswered::Away)
        } else {
            if sandbox.quiet.len() >= most {
                sandbox.quiet.retain(|_, at| now < at.saturating_add(hold));
            }
            (sandbox.quiet.len() >= most).then_some(Unanswered::Busy)
        };
        match (why, queued.reply.clone()) {
            (Some(why), Some(reply)) => self.unanswered(id, reply, why),
            _ => self.deliver(now, id, queued),
        }
    }

    /// Sandbox `id` went to sleep: the host answers each no-wake request
    /// its agent got and has not answered, as its agent may not run again
    /// for a long time and is not woken for them.
    fn answer_quiet(&mut self, now: u64, id: &str) {
        let hold = self.settings.hold_ms;
        let Some(sandbox) = self.sandboxes.get_mut(id) else {
            return;
        };
        if sandbox.quiet.is_empty() {
            return;
        }
        let mut replies: Vec<(u64, String)> = std::mem::take(&mut sandbox.quiet)
            .into_iter()
            .filter(|(_, at)| now < at.saturating_add(hold))
            .map(|(reply, at)| (at, reply))
            .collect();
        replies.sort();
        for (_, reply) in replies {
            self.unanswered(id, reply, Unanswered::Asleep);
        }
    }

    /// Whether a message for sandbox `id`'s agent waits on the host rather
    /// than going to its agent now: no connection holds its subscription,
    /// or, while the host does not say the sandbox runs, it is a request
    /// that asked to be told if it cannot be woken, or one waits for the
    /// same subscription before it, which it may not overtake.
    fn waits(sandbox: &Sandbox, queued: &Queued) -> bool {
        let held = sandbox
            .subs
            .get(&queued.sid)
            .is_some_and(|sub| sub.guest.is_some());
        !held
            || (sandbox.running != Some(Running::Awake) && queued.answers_if_full())
            || sandbox.waiting.holds(queued.sid)
    }

    /// Sends sandbox `id`'s agent what waited only for the host to say it
    /// runs, or for a request before it that went, in order for each
    /// subscription.
    fn send_waiting(&mut self, now: u64, id: &str) {
        let Some(sandbox) = self.sandboxes.get_mut(id) else {
            return;
        };
        if !matches!(sandbox.session, Session::Open { .. }) {
            return;
        }
        let awake = sandbox.running == Some(Running::Awake);
        let subs = &sandbox.subs;
        let ready = sandbox.waiting.release(|queued| {
            subs.get(&queued.sid).is_some_and(|sub| sub.guest.is_some())
                && (awake || !queued.answers_if_full())
        });
        for queued in ready {
            self.deliver(now, id, queued);
        }
    }

    /// The host had no room to wake sandbox `id`: it answers each request
    /// waiting for it that asked to be told, at once, and drops it, so none
    /// of them ever reaches the agent; its sender wakes the sandbox through
    /// the fleet and sends it again. What waited behind them goes on.
    fn full(&mut self, now: u64, id: &str) {
        let Some(sandbox) = self.sandboxes.get_mut(id) else {
            return;
        };
        let refused = sandbox.waiting.take_answering_if_full();
        if refused.is_empty() {
            return;
        }
        tracing::info!(
            sandbox = id,
            requests = refused.len(),
            "no room to wake a sandbox: its requests are told so at once"
        );
        for queued in refused {
            if let Some(reply) = queued.reply {
                self.unanswered(id, reply, Unanswered::Full);
            }
        }
        self.send_waiting(now, id);
    }

    /// The host answers a request itself, on the sandbox's open session: an
    /// empty reply marked [`UNANSWERED_HEADER`]. With no open session there
    /// is no one to tell; its gateway tells the requester when that session
    /// ended.
    fn unanswered(&mut self, id: &str, reply: String, why: Unanswered) {
        let Some(sandbox) = self.sandboxes.get(id) else {
            return;
        };
        let Session::Open { link, s, scope } = &sandbox.session else {
            return;
        };
        if !may_publish(scope, &reply) {
            return;
        }
        self.effects.push(Effect::Frame {
            link: *link,
            frame: HostFrame::Pub {
                s: *s,
                subject: reply,
                reply: None,
                headers: Some(vec![(
                    UNANSWERED_HEADER.to_owned(),
                    why.as_str().to_owned(),
                )]),
            },
            payload: Bytes::new(),
        });
    }
}
