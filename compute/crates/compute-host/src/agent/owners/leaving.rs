//! When a sandbox leaves a host on its way out
//! ([ADR 51](../../../../../docs/adr/0051-a-sandbox-leaves-a-draining-host-at-a-wake.md)).
//!
//! A wake moves a sandbox off such a host only once nothing of it is left to
//! store, so whoever waits for it waits for no upload. The first request
//! that finds it in use, or not all stored, makes it ready to go: it is
//! checkpointed at once if its rules checkpoint it, which leaves little of
//! its disk to store later, and each time it sleeps it is archived with its
//! programs at once, until a copy is whole. One woken too often for that is
//! let go by a wake with something left to store, once per
//! [`HostConfig::leaves_within`].
//!
//! All of this is in the agent's memory alone: an agent that restarts is
//! told again by the next wake. Nothing tells a host that it is no longer on
//! its way out, but nobody asks it for its sandboxes then either: a sandbox
//! not asked for in as long is stored so no more, once that was tried
//! since it was last asked for.

use std::collections::{HashMap, VecDeque};
use std::time::Duration;

use compute_core::{Input, Level, SandboxId};
use compute_engine::Engine;
use tokio::time::Instant;

use crate::protocol::Id;
use crate::store::{OwnerEpoch, Store};

use super::super::disk::{AfterReading, Room};
use super::super::{HostAgent, HostConfig, HostError, Reply};
use super::{Going, HandOff};

/// How many finished hand-offs [`HandOffTerms`] remembers.
const HANDED_OFF_KEPT: usize = 1024;

/// How long hand-offs refuse wakes, those finished lately, and which
/// sandboxes are to leave.
#[derive(Debug)]
pub(in crate::agent) struct HandOffTerms {
    /// [`HostConfig::hand_off_unwakeable`].
    unwakeable: Duration,
    /// [`HostConfig::leaving_unwakeable`].
    leaving_unwakeable: Duration,
    /// [`HostConfig::leaves_within`].
    leaves_within: Duration,
    /// Sandboxes told to leave and not all stored since.
    leaving: HashMap<SandboxId, Told>,
    /// The epoch each sandbox was last handed off under, for the latest
    /// [`HANDED_OFF_KEPT`] of them since the agent started: one asked for
    /// again, by a wake that found the hand-off under way or a service
    /// that missed the answer, is answered done rather than that this host
    /// holds nothing, which would not vouch for the store's copy.
    under: HashMap<SandboxId, OwnerEpoch>,
    oldest: VecDeque<SandboxId>,
}

/// A sandbox told to leave.
#[derive(Clone, Copy, Debug)]
struct Told {
    /// When it was first told, or last let go with something left to store.
    first: Instant,
    /// When it was last told.
    last: Instant,
    /// Whether it was put to sleep to be stored since it was last told.
    tried: bool,
}

impl Told {
    fn now() -> Self {
        let now = Instant::now();
        Self {
            first: now,
            last: now,
            tried: false,
        }
    }
}

impl HandOffTerms {
    pub(in crate::agent) fn of(config: &HostConfig) -> Self {
        Self {
            unwakeable: config.hand_off_unwakeable,
            leaving_unwakeable: config.leaving_unwakeable,
            leaves_within: config.leaves_within,
            leaving: HashMap::new(),
            under: HashMap::new(),
            oldest: VecDeque::new(),
        }
    }

    /// How long a hand-off refuses wakes, one that `empties` this host or
    /// another.
    pub(super) fn unwakeable(&self, empties: bool) -> Duration {
        if empties {
            self.leaving_unwakeable
        } else {
            self.unwakeable
        }
    }

    pub(super) fn note(&mut self, id: SandboxId, owner: OwnerEpoch) {
        if self.under.insert(id, owner).is_none() {
            self.oldest.push_back(id);
        }
        if self.oldest.len() > HANDED_OFF_KEPT
            && let Some(oldest) = self.oldest.pop_front()
        {
            self.under.remove(&oldest);
        }
    }

    pub(super) fn finished(&self, id: SandboxId, owner: OwnerEpoch) -> bool {
        self.under.get(&id) == Some(&owner)
    }

    /// Sandbox `id` is no longer here, or is all stored.
    pub(in crate::agent) fn gone(&mut self, id: SandboxId) {
        self.leaving.remove(&id);
    }

    /// Whether sandbox `id` was told to leave so long ago that it goes with
    /// something left to store.
    fn overdue(&self, id: SandboxId) -> bool {
        self.leaving
            .get(&id)
            .is_some_and(|told| told.first.elapsed() >= self.leaves_within)
    }

    /// Sandbox `id` is told to leave. Whether it was not on its way yet.
    fn tell(&mut self, id: SandboxId) -> bool {
        let known = self.leaving.get_mut(&id);
        let first = known.is_none();
        match known {
            Some(told) => {
                told.last = Instant::now();
                told.tried = false;
            }
            None => {
                self.leaving.insert(id, Told::now());
            }
        }
        first
    }

    /// Whether sandbox `id`, asleep, is to be stored now to leave. One not
    /// told so for as long as it has to leave, and stored or tried to be
    /// since, is forgotten: the host is most likely no longer on its way out.
    fn store_now(&mut self, id: SandboxId) -> bool {
        let Some(told) = self.leaving.get_mut(&id) else {
            return false;
        };
        if told.tried && told.last.elapsed() >= self.leaves_within {
            self.leaving.remove(&id);
            return false;
        }
        told.tried = true;
        true
    }
}

impl<E: Engine, S: Store> HostAgent<E, S> {
    /// Whether sandbox `id`, `in_use` or not and all `stored` or not, may
    /// be handed off as `going` asks. One that is to leave and may not yet
    /// is made ready to.
    pub(super) fn may_go(
        &mut self,
        id: Id,
        going: Going,
        in_use: bool,
        stored: bool,
    ) -> Result<(), HostError> {
        let refused = if in_use && !going.awake {
            HostError::Awake(id)
        } else if going.once_stored && !stored && !self.hand_off_terms.overdue(id.0) {
            HostError::NotStored(id)
        } else {
            return Ok(());
        };
        if going.leaving && self.hand_off_terms.tell(id.0) {
            self.input(Input::Checkpoint { sandbox: id.0 });
        }
        Err(refused)
    }

    /// A hand-off of sandbox `id`, all `stored` or not, is under way from
    /// now on. One let go with something left to store for having had long
    /// enough has as long again if a wake cancels this.
    pub(super) fn begin_hand_off(&mut self, id: Id, going: Going, stored: bool, reply: Reply<()>) {
        if going.once_stored && !stored {
            self.hand_off_terms.leaving.insert(id.0, Told::now());
        }
        self.handing_off.insert(id.0, HandOff::new(going, reply));
        self.tell_link(id);
    }

    /// Has sandbox `id`, a step of which just ended, stored with its
    /// programs if it is to leave and sleeps; a wake cancels that as any
    /// sleep. Once it is all stored it is ready.
    pub(in crate::agent) fn make_ready(&mut self, id: Id) {
        if !self.hand_off_terms.leaving.contains_key(&id.0) {
            return;
        }
        let Some(view) = self.core.sandbox(id.0) else {
            return;
        };
        if view.wants_awake || view.runs() || self.handing_off.contains_key(&id.0) {
            return;
        }
        if view.state.level >= Level::Archived {
            self.hand_off_terms.gone(id.0);
            return;
        }
        if !self.hand_off_terms.store_now(id.0) {
            return;
        }
        // One whose save only the next disk reading can admit is looked at
        // again then: a wake may come first, and whatever runs by then is
        // not put to sleep for this. One refused, as for want of disk,
        // sleeps on as its rules say.
        let asked = self
            .check(id, None)
            .and_then(|()| self.request_sleep(id, Level::Archived, true));
        if let Ok(Room::AfterReading) = asked {
            self.after_reading(AfterReading::Ready(id));
        }
    }
}
