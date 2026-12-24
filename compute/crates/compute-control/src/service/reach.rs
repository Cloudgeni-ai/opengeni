//! Waking and connecting: at the owner, or, for a sandbox nobody owns, at a
//! host that first adopts its latest archive. An owner with no room for a
//! wake hands the sandbox off when another host has room, and the wake
//! places it there ([ADR 38](../../../../docs/adr/0038-a-full-owner-hands-a-wake-on.md)).
//! A draining owner hands it off whether it has room or not, once nothing
//! of it is left to store and another host keeps a place for it
//! ([`Service::leave_for_a_place`]).
//!
//! A wake that finds no room waits for it cheaply. A host that refuses a
//! sandbox as full is not asked about it again until what it reports
//! could have changed ([`View::refused`](crate::view::View::refused)), so
//! a try that finds nowhere to place it reads nothing from the archive,
//! writes no row and asks no host. Meanwhile the wake looks for room in
//! the view every [`AGAIN_AFTER`], which costs nothing, and reads its row
//! again every [`READ_AGAIN_AFTER`], in case another replica placed it.
//! Of the callers waking one sandbox nobody owns, one at a time on each
//! replica places it ([`Service::turn`]); the rest wait their turn, and
//! then find it placed.
//!
//! A wake that ends at its deadline still waiting for room answers
//! [`Failure::NoCapacity`]; one that waited on anything else last answers
//! [`Failure::Unavailable`] and says on what ([`WaitedOn`]).

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, PoisonError};
use std::time::{Duration, Instant};

use compute_fleet::{Demand, HostId, Next, Op, Outcome, OwnerEpoch, Prefer};
use compute_protocol::host::{ErrorCode, Id, PriorityName, Request};
use tokio::sync::OwnedMutexGuard;

use super::moves::Going;
use super::{Asked, Failure, Service, host_failure};
use crate::hosts::Answered;
use crate::store::{SandboxRow, Store, Write, replace};
use crate::view::{Refused, Target};

/// How long a host may take to wake a sandbox and answer.
const WAKE_WAIT: Duration = Duration::from_secs(60);
/// How long a host may take to adopt a sandbox.
const ADOPT_WAIT: Duration = Duration::from_secs(30);
/// How long to wait before asking again after an answer that may change
/// soon: a host busy, or not yet past a create it may still receive.
const AGAIN_AFTER: Duration = Duration::from_millis(250);
/// How long a wake waiting for room, or for a host that refused it as
/// full, goes between reads of its row.
const READ_AGAIN_AFTER: Duration = Duration::from_secs(1);
/// How many sandboxes' turns [`Service::turn`] keeps before it forgets
/// those nobody holds.
const TURNS_KEPT: usize = 64;
/// How many refused adopts [`Service::held_nothing`] remembers before it
/// forgets them all: forgetting one costs a wake at most.
const REFUSED_ADOPTS_KEPT: usize = 4096;
/// How many times an adopt asks the host it names before giving up, while
/// that host refuses it for when it was sent.
const ASKS_OF_A_NAMED_HOST: u32 = 3;

/// What a caller wants of a sandbox.
#[derive(Clone, Copy, Debug)]
enum Want {
    Wake(PriorityName),
    Connect(u32, PriorityName),
}

impl Want {
    fn request(self, id: Id) -> Request {
        match self {
            Self::Wake(priority) => Request::Wake {
                id,
                generation: None,
                priority,
            },
            Self::Connect(port, priority) => Request::Connect {
                id,
                generation: None,
                port,
                priority,
            },
        }
    }
}

/// What one wake learned of owners that had no room for it, or drain.
#[derive(Debug, Default)]
struct Passed {
    /// Hosts that handed it off for want of room: not where it goes next
    /// while another host has room.
    avoid: HashSet<HostId>,
    /// Owners asked to hand it off, under the epoch they owned it by: each
    /// is asked once per wake, however long it waits.
    asked: HashSet<(HostId, OwnerEpoch)>,
    /// The draining host that handed it off for this wake, and when it was
    /// asked to: the sandbox has not run since.
    moved_off: Option<(HostId, Instant)>,
    /// The full owner that did not hand it off when asked, the epoch it
    /// owned it by, and why.
    not_let_go: Option<(HostId, OwnerEpoch, String)>,
    /// Whether it had the place kept for the sandbox, if any, kept for as
    /// long as this wake may need it.
    kept: bool,
    /// The turn of another caller it waited behind, if any.
    behind: Option<Arc<Turn>>,
}

/// What became of asking a draining owner to let its sandbox go.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Departure {
    /// It was handed off, or is still being when the wake's time is up.
    Left,
    /// The owner keeps it.
    Stays,
    /// Not known, as when the owner's answer was lost: it may have left.
    Unknown,
}

impl Passed {
    /// Logs how long a move off a draining host kept the sandbox from
    /// running, if this wake made one: until now, when it runs again,
    /// or, not `reached`, when the wake gives up and leaves it to the next.
    fn log_pause(&self, sandbox: Id, reached: bool) {
        if let Some((host, since)) = self.moved_off {
            let paused_ms = u64::try_from(since.elapsed().as_millis()).unwrap_or(u64::MAX);
            tracing::info!(
                %sandbox,
                from = host.0,
                paused_ms,
                reached,
                "a wake moved a sandbox off a draining host"
            );
        }
    }
}

/// What a wake last waited on, which decides what it answers at its
/// deadline: a caller told there is no room waits for some, one told the
/// sandbox is unavailable asks again at once. Empty while it knows of
/// nothing but another caller's turn, which [`WaitedOn::anothers_turn`]
/// then explains.
#[derive(Debug, Default)]
struct WaitedOn {
    why: String,
    room: bool,
}

impl WaitedOn {
    /// Only room was missing.
    fn room(&mut self, why: impl Into<String>) {
        *self = Self {
            why: why.into(),
            room: true,
        };
    }

    /// Says more about the room it waits for; nothing if it last waited
    /// on something else, which this must not hide.
    fn room_detail(&mut self, why: impl Into<String>) {
        if self.room {
            self.why = why.into();
        }
    }

    /// Something other than room.
    fn other(&mut self, why: impl Into<String>) {
        *self = Self {
            why: why.into(),
            room: false,
        };
    }

    /// What a wake that at its deadline had only waited for its turn, or
    /// just got it, waited on: whatever the caller with the turn does.
    fn anothers_turn(&mut self, behind: Option<&Turn>) {
        if behind.is_some_and(Turn::waits_for_room) {
            self.room("no host has room for it, as another caller waits for");
        } else {
            self.other("another caller is placing it");
        }
    }

    /// What a wake of `sandbox` that ends without reaching it answers.
    fn failure(mut self, sandbox: Id, within: Duration, behind: Option<&Turn>) -> Failure {
        if self.why.is_empty() {
            self.anothers_turn(behind);
        }
        let Self { why, room } = self;
        if room {
            tracing::info!(%sandbox, ?within, why, "a wake found no room");
            return Failure::NoCapacity;
        }
        Failure::Unavailable(format!("not reached within {within:?}: {why}"))
    }
}

/// One sandbox's turn to be placed on this replica.
#[derive(Debug, Default)]
pub(super) struct Turn {
    lock: Arc<tokio::sync::Mutex<()>>,
    /// Whether the caller that last had it found only room missing.
    for_room: AtomicBool,
    /// Since when it has been asking for a host, while it does.
    asking: std::sync::Mutex<Option<Instant>>,
}

impl Turn {
    /// Notes that its caller asks for a host now.
    fn asks(&self) {
        *self.asking.lock().unwrap_or_else(PoisonError::into_inner) = Some(Instant::now());
    }

    /// Notes what came of that: whether only room was missing.
    fn asked(&self, for_room: bool) {
        self.for_room.store(for_room, Ordering::SeqCst);
        *self.asking.lock().unwrap_or_else(PoisonError::into_inner) = None;
    }

    /// Whether its caller waits for room. A full host refuses at once: one
    /// asked for longer than that is taking it.
    fn waits_for_room(&self) -> bool {
        let asking = *self.asking.lock().unwrap_or_else(PoisonError::into_inner);
        self.for_room.load(Ordering::SeqCst)
            && asking.is_none_or(|since| since.elapsed() < AGAIN_AFTER)
    }
}

/// A caller's hold of a [`Turn`].
struct Held {
    _guard: OwnedMutexGuard<()>,
    turn: Arc<Turn>,
}

enum WakeSignal {
    Ineligible,
    Wait,
    Reread,
}

/// An adopt's answer, what follows it, and the row as it was written.
#[derive(Debug)]
pub(super) struct Adopted {
    pub(super) next: Next,
    pub(super) answered: Answered,
    pub(super) row: Option<SandboxRow>,
}

/// A sandbox reached: its row and its owner's answer, whose stream, for a
/// connect, leads to the guest port.
#[derive(Debug)]
pub struct Reached {
    pub row: SandboxRow,
    pub answered: Answered,
}

/// Why a host refused what it was asked, unless for want of room.
fn not_for_room(answered: &Answered) -> Option<String> {
    (answered.code() != Some(ErrorCode::HostFull)).then(|| host_failure(answered).to_string())
}

impl<S: Store> Service<S> {
    /// Wakes a team's sandbox and answers once it runs.
    pub async fn wake(
        &self,
        team: &str,
        id: Id,
        priority: PriorityName,
    ) -> Result<Reached, Failure> {
        self.reach(team, id, Want::Wake(priority)).await
    }

    /// Wakes a team's sandbox and opens a byte stream to `port` in it.
    pub async fn connect(
        &self,
        team: &str,
        id: Id,
        port: u32,
        priority: PriorityName,
    ) -> Result<Reached, Failure> {
        self.reach(team, id, Want::Connect(port, priority)).await
    }

    async fn reach(&self, team: &str, id: Id, want: Want) -> Result<Reached, Failure> {
        let deadline = Instant::now() + self.settings.wake_within;
        let mut waited_on = WaitedOn::default();
        // This caller's turn to place it while nobody owns it.
        let mut turn: Option<Held> = None;
        let mut passed = Passed::default();
        while Instant::now() < deadline {
            let row = self.get(team, id).await?;
            let epoch = row.ownership.epoch;
            // An owner that refused to adopt it under this epoch holds
            // nothing of it: placed as a sandbox nobody owns is, without
            // asking it.
            let owner = (row.ownership.owner).filter(|host| !self.held_nothing(id, *host, epoch));
            let Some(host) = owner else {
                self.prolong_place(&row, &mut passed.kept).await;
                self.place_unowned(row, &mut turn, &mut passed, deadline, &mut waited_on)
                    .await?;
                continue;
            };
            let Some(target) = self.view.target(host) else {
                waited_on.other(self.unreachable(host));
                tokio::time::sleep(AGAIN_AFTER).await;
                continue;
            };
            // Another caller here is giving it to `host` now, which may not
            // hold it yet: asked once that settles, not meanwhile.
            if turn.is_none() && self.placing_now(id) {
                turn = self
                    .turn(id, deadline, &mut passed.behind)
                    .await
                    .map(|(held, _)| held);
                waited_on = WaitedOn::default();
                continue;
            }
            turn = None;
            if self.view.draining(host)
                && (self.leave_for_a_place(&row, host, &mut passed, &mut waited_on, deadline)).await
            {
                continue;
            }
            let full = Refused::Wake(id);
            if self.view.refuses(host, &full) {
                self.owner_is_full(&row, host, &passed, &mut waited_on);
                self.full_owner(&row, host, &mut passed, &mut waited_on, deadline)
                    .await;
                continue;
            }
            let answered = match self
                .hosts
                .call(&target, Some(epoch), &want.request(id), WAKE_WAIT)
                .await
            {
                Ok(answered) => answered,
                Err(error) => {
                    waited_on.other(error.to_string());
                    tokio::time::sleep(AGAIN_AFTER).await;
                    continue;
                }
            };
            if answered.outcome() == Outcome::Done {
                self.clear_capacity(id, deadline.into()).await;
                self.arrived(id).await;
                passed.log_pause(id, true);
                return Ok(Reached { row, answered });
            }
            let asked = Asked {
                op: Op::Wake,
                host,
                epoch,
            };
            let (next, now) = self.settle(id, asked, &answered).await?;
            // It exists nowhere, and its row is gone: not asked again.
            if next == Next::Forget {
                return Err(Failure::NotFound);
            }
            if let Next::AdoptHere(_) = next {
                let row = now.ok_or(Failure::NotFound)?;
                self.adopt_here(row, &target, &mut waited_on, deadline)
                    .await?;
                continue;
            }
            match answered.code() {
                // The row moved on: read it again.
                Some(ErrorCode::Stale) => waited_on.other("its owner changed"),
                // Asked again once what it reports could have changed.
                Some(ErrorCode::HostFull) => {
                    self.view.refused(host, full);
                    self.owner_is_full(&row, host, &passed, &mut waited_on);
                    self.full_owner(&row, host, &mut passed, &mut waited_on, deadline)
                        .await;
                }
                // The store gives nothing to a draining host, its archive
                // neither: off it, then, to wait for room elsewhere. It
                // cannot run where it is, so it goes without a place.
                Some(ErrorCode::NotFound)
                    if (self.leave(&row, host, &mut passed, &mut waited_on, deadline)).await => {}
                Some(
                    ErrorCode::NotFound
                    | ErrorCode::Busy
                    | ErrorCode::Unavailable
                    | ErrorCode::Expired,
                ) => {
                    waited_on.other(host_failure(&answered).to_string());
                    tokio::time::sleep(AGAIN_AFTER).await;
                }
                _ => return Err(host_failure(&answered)),
            }
        }
        passed.log_pause(id, false);
        let behind = passed.behind.as_deref();
        Err(waited_on.failure(id, self.settings.wake_within, behind))
    }

    /// Has `target`, just given `row`'s sandbox back under a new epoch,
    /// adopt its archive; elsewhere if it refuses outright.
    async fn adopt_here(
        &self,
        row: SandboxRow,
        target: &Target,
        waited_on: &mut WaitedOn,
        deadline: Instant,
    ) -> Result<(), Failure> {
        let (demand, reach) = (self.placing(&row), row.spec.config.reach.clone());
        let exclude = HashSet::from([target.host]);
        waited_on.other("its owner is adopting it again");
        if let Some(adopted) = self.send_adopt(&row, target).await?
            && let (Next::PlaceElsewhere, Some(now)) = (adopted.next, adopted.row)
        {
            let refusal = not_for_room(&adopted.answered);
            if !self
                .adopt_or_wait(now, exclude.clone(), refusal, None, waited_on, deadline)
                .await?
            {
                self.wait_for_room(&demand, &reach, &exclude, deadline)
                    .await;
            }
        }
        Ok(())
    }

    /// Notes why a wake waits on `host`, the full owner of `row`'s sandbox:
    /// for room, unless another host has some. Then what keeps it waiting
    /// is that `host` did not hand it off.
    fn owner_is_full(
        &self,
        row: &SandboxRow,
        host: HostId,
        passed: &Passed,
        waited_on: &mut WaitedOn,
    ) {
        let mut elsewhere = passed.avoid.clone();
        elsewhere.insert(host);
        if !self.has_room_for(row, &elsewhere) {
            waited_on.room("its owner has no room for it");
            return;
        }
        match &passed.not_let_go {
            Some((by, epoch, why)) if (*by, *epoch) == (host, row.ownership.epoch) => {
                waited_on.other(format!("its full owner did not hand it off: {why}"));
            }
            _ => waited_on.other("another host has room for it, but its full owner has it"),
        }
    }

    /// Whether a host outside `exclude` has room for `row`'s sandbox now,
    /// or keeps a place for it, which the view counts as taken. A silent
    /// host's place is no room, as none of its other room is.
    fn has_room_for(&self, row: &SandboxRow, exclude: &HashSet<HostId>) -> bool {
        let demand = self.placing(row);
        let kept = self.view.kept(row.id).is_some_and(|host| {
            !exclude.contains(&host)
                && self.view.heard(host)
                && !self.view.refuses(host, &Refused::Place(demand))
        });
        kept || (self.view).has_room_now(&demand, &row.spec.config.reach, exclude)
    }

    /// Growth is optional for a wake: an existing owner or destination can
    /// recover even if the group lookup or the demand write failed. Keep the
    /// diagnostic for the deadline, and preserve the one handoff attempt.
    async fn wake_capacity(
        &self,
        (id, epoch): (Id, OwnerEpoch),
        demand: &Demand,
        reach: &[String],
        waited_on: &mut WaitedOn,
        deadline: Instant,
        can_retry: impl Fn() -> bool,
    ) -> WakeSignal {
        // A slow group lookup should not hide a recovered host. Keep the
        // same signal in flight across checks while no host has room.
        let recovered = async {
            loop {
                tokio::time::sleep(AGAIN_AFTER).await;
                if can_retry() {
                    break;
                }
            }
        };
        // A different replica can take the last slot for this very guest.
        // Free capacity alone cannot tell us when to retry the new owner.
        let changed = async {
            loop {
                tokio::time::sleep(READ_AGAIN_AFTER).await;
                if !matches!(self.store.sandbox(id).await, Ok(Some(row)) if row.ownership.epoch == epoch)
                {
                    break;
                }
            }
        };
        let signal = tokio::select! {
            () = recovered => {
                if waited_on.room {
                    waited_on.other("room for it came back only now");
                }
                return WakeSignal::Reread;
            }
            () = changed => {
                waited_on.other("its row changed");
                return WakeSignal::Reread;
            }
            result = tokio::time::timeout_at(deadline.into(), self.signal_capacity(id, demand, reach)) => result,
        };
        match signal {
            Ok(Ok(false)) => return WakeSignal::Ineligible,
            Ok(Ok(true)) => return WakeSignal::Wait,
            Ok(Err(error)) => {
                waited_on.room_detail(format!(
                    "no room, and elastic capacity unavailable: {error}"
                ));
            }
            Err(_) => {
                waited_on.room_detail("no room, and the elastic capacity signal timed out");
            }
        }
        WakeSignal::Wait
    }

    /// Deals with `host`, the owner of `row`'s sandbox, refusing a wake of
    /// it as full: has it hand the sandbox off for the wake to place
    /// elsewhere ([`Self::hand_on`]), once per owner and wake, or else
    /// waits until it could have room. The caller reads the row again
    /// after.
    async fn full_owner(
        &self,
        row: &SandboxRow,
        host: HostId,
        passed: &mut Passed,
        waited_on: &mut WaitedOn,
        deadline: Instant,
    ) {
        // Do not spend the one handoff attempt before a new member arrives.
        if self.settings.capacity_wait.is_some()
            && !passed.asked.contains(&(host, row.ownership.epoch))
        {
            let mut elsewhere = passed.avoid.clone();
            elsewhere.insert(host);
            let demand = self.placing(row);
            let room = || self.has_room_for(row, &elsewhere);
            if !room() {
                match self
                    .wake_capacity(
                        (row.id, row.ownership.epoch),
                        &demand,
                        &row.spec.config.reach,
                        waited_on,
                        deadline,
                        || !self.view.refuses(host, &Refused::Wake(row.id)) || room(),
                    )
                    .await
                {
                    WakeSignal::Reread => return,
                    WakeSignal::Ineligible => {}
                    WakeSignal::Wait => {
                        self.wait_while(deadline, || {
                            self.view.refuses(host, &Refused::Wake(row.id)) && !room()
                        })
                        .await;
                        return;
                    }
                }
            }
        }
        if passed.asked.insert((host, row.ownership.epoch))
            && self.hand_on(row, host, passed, waited_on).await
        {
            return;
        }
        let full = Refused::Wake(row.id);
        self.wait_while(deadline, || self.view.refuses(host, &full))
            .await;
    }

    /// [`Self::leave`], once another host keeps a place for `row`'s
    /// sandbox: a draining host cannot take it back, so of several leaving
    /// at once, through any replica, no more go than have somewhere to go.
    /// With no place to be had it is not asked to leave. The place is
    /// given up if the sandbox stays; otherwise it outlasts this wake, for
    /// the next one ([`super::places`]).
    async fn leave_for_a_place(
        &self,
        row: &SandboxRow,
        host: HostId,
        passed: &mut Passed,
        waited_on: &mut WaitedOn,
        deadline: Instant,
    ) -> bool {
        let Some(until_ms) = self.keep_place(row, host).await else {
            return false;
        };
        passed.kept = true;
        let departure = (self.depart(row, host, passed, waited_on, deadline)).await;
        if departure == Departure::Stays {
            self.give_up_place(row.id, until_ms).await;
        }
        departure == Departure::Left
    }

    /// [`Self::depart`] without a place kept: whether it left.
    async fn leave(
        &self,
        row: &SandboxRow,
        host: HostId,
        passed: &mut Passed,
        waited_on: &mut WaitedOn,
        deadline: Instant,
    ) -> bool {
        (self.depart(row, host, passed, waited_on, deadline)).await == Departure::Left
    }

    /// Has `host`, the owner of `row`'s sandbox, hand it off with its
    /// programs if it is draining, before a wake of it runs it there again,
    /// so the wake places it on another host. A sandbox woken often would
    /// otherwise never leave: a drain finds it in use each time. It left once
    /// it was handed off, or `deadline` passed; one under way already is
    /// joined.
    ///
    /// It stays when `host` is not draining, or refused to hand it off,
    /// after noting why in `waited_on`: one in use, or with something left to
    /// store, is reached there, and the host stores it as soon as it sleeps
    /// again, so that a later wake moves it at once. Only one the host has
    /// not got stored in half an hour makes a wake wait for that. Past
    /// `deadline` that wake fails as unavailable; the hand-off goes on, and
    /// the next wake joins it.
    async fn depart(
        &self,
        row: &SandboxRow,
        host: HostId,
        passed: &mut Passed,
        waited_on: &mut WaitedOn,
        deadline: Instant,
    ) -> Departure {
        if !self.view.draining(host) {
            return Departure::Stays;
        }
        let going = Going {
            awake: false,
            keep_memory: true,
            leaving: true,
            once_stored: true,
        };
        let asked = Instant::now();
        let handed_off = self.hand_off_as(row, host, going);
        match tokio::time::timeout_at(deadline.into(), handed_off).await {
            Ok(Ok(())) => {
                passed.moved_off.get_or_insert((host, asked));
                Departure::Left
            }
            Ok(Err(error)) => {
                waited_on.other(error.to_string());
                if matches!(error, Failure::Busy(_)) {
                    Departure::Stays
                } else {
                    Departure::Unknown
                }
            }
            Err(_) => {
                passed.moved_off.get_or_insert((host, asked));
                waited_on.other("it is being moved off a draining host");
                Departure::Left
            }
        }
    }

    /// Has `host`, the owner of `row`'s sandbox, which refused a wake of it
    /// as full, hand it off, if another host has room for it: the wake
    /// then places it like a sandbox nobody owns, rather than waiting for
    /// room on the host that last ran it (ADR 38). Its files go with it;
    /// the owner stores what it has not stored yet before it lets go. True
    /// once it was handed off, after adding `host` to those to avoid. False when
    /// no other host has room, so moving it would not wake it sooner, or
    /// when the owner did not hand it off, after noting why in
    /// `waited_on`: the wake waits for room where it is, as before.
    async fn hand_on(
        &self,
        row: &SandboxRow,
        host: HostId,
        passed: &mut Passed,
        waited_on: &mut WaitedOn,
    ) -> bool {
        let mut elsewhere = passed.avoid.clone();
        elsewhere.insert(host);
        if !self.has_room_for(row, &elsewhere) {
            return false;
        }
        match self.hand_off(row, host, false).await {
            Ok(()) => {
                tracing::info!(
                    sandbox = %row.id,
                    host = host.0,
                    "a full owner handed a sandbox off, to wake it where there is room"
                );
                passed.avoid.insert(host);
                // Not for room any more, also if this took the wake past
                // its deadline.
                waited_on.other("its full owner just handed it off");
                true
            }
            Err(error) => {
                tracing::warn!(
                    %error,
                    sandbox = %row.id,
                    host = host.0,
                    "a full owner did not hand a sandbox off"
                );
                let why = error.to_string();
                waited_on.other(why.clone());
                passed.not_let_go = Some((host, row.ownership.epoch, why));
                false
            }
        }
    }

    /// Places `row`'s sandbox, which nobody owns, for a wake, outside
    /// `avoid` while there is room elsewhere, once it is this caller's
    /// `turn`, or waits for room or for the turn, until `deadline` at most.
    /// The caller reads the row again after.
    async fn place_unowned(
        &self,
        row: SandboxRow,
        turn: &mut Option<Held>,
        passed: &mut Passed,
        deadline: Instant,
        waited_on: &mut WaitedOn,
    ) -> Result<(), Failure> {
        if turn.is_none() {
            let Some((held, waited)) = self.turn(row.id, deadline, &mut passed.behind).await else {
                *waited_on = WaitedOn::default();
                return Ok(());
            };
            *turn = Some(held);
            // Another caller had the turn: it may have placed it.
            if waited {
                *waited_on = WaitedOn::default();
                return Ok(());
            }
        }
        let (demand, reach) = (self.placing(&row), row.spec.config.reach.clone());
        // A host it was handed off from for want of room is a last resort.
        let exclude = if self.view.has_room_now(&demand, &reach, &passed.avoid) {
            passed.avoid.clone()
        } else {
            HashSet::new()
        };
        let holds = turn.as_ref().map(|held| Arc::clone(&held.turn));
        let placed = self
            .adopt_or_wait(row, exclude, None, holds.as_deref(), waited_on, deadline)
            .await?;
        if !placed {
            self.wait_for_room(&demand, &reach, &HashSet::new(), deadline)
                .await;
        }
        Ok(())
    }

    /// This caller's turn to place sandbox `id`, and whether it waited for
    /// it behind another caller; `None` once `deadline` passes first. One
    /// caller at a time on this replica places a sandbox nobody owns, so
    /// callers waking it together ask no more of the store or the hosts
    /// than one does.
    async fn turn(
        &self,
        id: Id,
        deadline: Instant,
        behind: &mut Option<Arc<Turn>>,
    ) -> Option<(Held, bool)> {
        let lock = {
            let mut turns = self.turns.lock().unwrap_or_else(PoisonError::into_inner);
            if turns.len() >= TURNS_KEPT {
                turns.retain(|_, turn| turn.strong_count() > 0);
            }
            if let Some(lock) = turns.get(&id).and_then(std::sync::Weak::upgrade) {
                lock
            } else {
                let lock = Arc::new(Turn::default());
                turns.insert(id, Arc::downgrade(&lock));
                lock
            }
        };
        if let Ok(held) = Arc::clone(&lock.lock).try_lock_owned() {
            return Some((
                Held {
                    _guard: held,
                    turn: lock,
                },
                false,
            ));
        }
        *behind = Some(Arc::clone(&lock));
        tokio::time::timeout_at(deadline.into(), Arc::clone(&lock.lock).lock_owned())
            .await
            .ok()
            .map(|held| {
                (
                    Held {
                        _guard: held,
                        turn: lock,
                    },
                    true,
                )
            })
    }

    /// Whether another caller on this replica has the turn to place sandbox
    /// `id` now ([`Self::turn`]).
    fn placing_now(&self, id: Id) -> bool {
        self.turns
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&id)
            .and_then(std::sync::Weak::upgrade)
            .is_some_and(|lock| lock.lock.try_lock().is_err())
    }

    /// Whether `host` refused to adopt sandbox `id` as full under owner
    /// epoch `epoch`, as this replica last saw: it holds nothing of it
    /// under that epoch, and never will, so asking it to wake it under
    /// that epoch only leads to adopting it there again.
    fn held_nothing(&self, id: Id, host: HostId, epoch: OwnerEpoch) -> bool {
        self.refused_adopts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&id)
            == Some(&(host, epoch))
    }

    /// What placing `row`'s sandbox asks of a host, as [`Self::adopt`]
    /// places it.
    pub(super) fn placing(&self, row: &SandboxRow) -> Demand {
        let prefer = row
            .class
            .as_deref()
            .and_then(|class| self.view.class(class))
            .map_or(Prefer::Any, Prefer::Class);
        self.demand(&row.spec.config, prefer)
    }

    /// Waits until the view has room for `demand`, reaching `reach`,
    /// outside `exclude`, or [`READ_AGAIN_AFTER`] has passed, or
    /// `deadline`. Reads nothing but the view.
    async fn wait_for_room(
        &self,
        demand: &Demand,
        reach: &[String],
        exclude: &HashSet<HostId>,
        deadline: Instant,
    ) {
        self.wait_while(deadline, || !self.view.has_room(demand, reach, exclude))
            .await;
    }

    /// Waits while `waiting` holds, looking every [`AGAIN_AFTER`], for at
    /// least that long and at most [`READ_AGAIN_AFTER`], or until
    /// `deadline`.
    async fn wait_while(&self, deadline: Instant, waiting: impl Fn() -> bool) {
        let until = (Instant::now() + READ_AGAIN_AFTER).min(deadline);
        loop {
            tokio::time::sleep(AGAIN_AFTER.min(until.saturating_duration_since(Instant::now())))
                .await;
            if Instant::now() >= until || !waiting() {
                return;
            }
        }
    }

    /// Places a sandbox nobody owns, as [`Self::adopt`] does, for a wake.
    /// A fleet with no room for it now is waited on like a host that is
    /// full: room comes back as other sandboxes sleep or end, so the wake
    /// keeps trying until its deadline. Returns false when there was no
    /// room, after noting it in `waited_on`; or, if a host refused it for
    /// anything but room, now or (`refusal`) just before, noting that: a
    /// broken host is no full fleet.
    async fn adopt_or_wait(
        &self,
        row: SandboxRow,
        exclude: HashSet<HostId>,
        mut refusal: Option<String>,
        turn: Option<&Turn>,
        waited_on: &mut WaitedOn,
        deadline: Instant,
    ) -> Result<bool, Failure> {
        let id = row.id;
        let epoch = row.ownership.epoch;
        let demand = self.placing(&row);
        let reach = row.spec.config.reach.clone();
        if let Some(turn) = turn {
            turn.asks();
        }
        let adopted = self.adopt(row, None, exclude, &mut refusal).await;
        if let Some(turn) = turn {
            turn.asked(refusal.is_none() && matches!(adopted, Err(Failure::NoCapacity)));
        }
        match adopted {
            Ok(()) => {
                // Placed, or its row changed: not for room any more, also
                // if this took the wake past its deadline.
                waited_on.other("it was just given to a host");
                self.clear_capacity(id, deadline.into()).await;
                Ok(true)
            }
            Err(Failure::NoCapacity) => {
                match refusal {
                    Some(why) => waited_on.other(format!("a host did not take it: {why}")),
                    None => waited_on.room("no host has room for it"),
                }
                let signal = self
                    .wake_capacity((id, epoch), &demand, &reach, waited_on, deadline, || {
                        self.view.has_room_now(&demand, &reach, &HashSet::new())
                    })
                    .await;
                Ok(matches!(signal, WakeSignal::Reread))
            }
            Err(other) => Err(other),
        }
    }

    /// Gives a sandbox nobody owns, or whose owner refused it outright, to
    /// host `on`, or to a host placement picks outside `exclude`, and has
    /// it adopt the latest archive. Each try takes its host's target from
    /// the view as it is then, so the request carries that host's latest
    /// renewal. Every host placement can find is tried once; a host named
    /// by `on` that refuses a request as too old or under another
    /// registration is asked again, up to [`ASKS_OF_A_NAMED_HOST`] times in
    /// all. Returns once one adopted it, or once the row changed under it,
    /// for the caller to read again. What last kept a host from taking it,
    /// other than room, is left in `refusal`.
    pub(super) async fn adopt(
        &self,
        mut row: SandboxRow,
        on: Option<HostId>,
        mut exclude: HashSet<HostId>,
        refusal: &mut Option<String>,
    ) -> Result<(), Failure> {
        let demand = self.placing(&row);
        // Where a place is kept for it, unless that host just refused it.
        let mut kept = self.view.kept(row.id).filter(|host| {
            on.is_none() && !exclude.contains(host) && {
                let full = Refused::Place(demand);
                !self.view.refuses(*host, &full)
            }
        });
        let mut archived = false;
        let mut asked = 0;
        loop {
            let target = match on {
                Some(host) => self.view.target(host).ok_or_else(|| {
                    Failure::Unavailable("the host asked for was given up on".into())
                })?,
                None => match kept.take().and_then(|host| self.view.target(host)) {
                    Some(target) => target,
                    None => self.place(&demand, &row.spec.config.reach, &exclude)?,
                },
            };
            // Read once there is a host to give it to: a try that finds no
            // room reads nothing.
            if !archived {
                if !self.archived(row.id).await? {
                    return Err(Failure::Unavailable(
                        "nobody owns it and it has no archive yet; it comes back if its host does"
                            .into(),
                    ));
                }
                archived = true;
            }
            row.ownership = row.ownership.give(target.host).set;
            row.sends.send(row.ownership.epoch, target.seq);
            row.class = Some(target.class.clone());
            match replace(&*self.store, &mut row).await? {
                Write::Done => {}
                // (Only an insert finds its template gone.)
                Write::Conflict | Write::TemplateGone => return Ok(()),
                // Given up on since it was placed: elsewhere, unless it
                // was asked for there.
                Write::OwnerLost if on.is_none() => {
                    exclude.insert(target.host);
                    *refusal = Some("the host picked for it was given up on".into());
                    match self.store.sandbox(row.id).await? {
                        Some(now) => row = now,
                        None => return Ok(()),
                    }
                    continue;
                }
                Write::OwnerLost => {
                    return Err(Failure::Unavailable(
                        "the host asked for was given up on".into(),
                    ));
                }
            }
            let Some(adopted) = self.send_adopt(&row, &target).await? else {
                return Ok(());
            };
            if adopted.answered.outcome() == Outcome::Done {
                return Ok(());
            }
            if let Some(why) = not_for_room(&adopted.answered) {
                *refusal = Some(why);
            }
            match (adopted.next, adopted.row) {
                // The host holds nothing of it: give it on from the row as
                // it is now.
                (Next::PlaceElsewhere, Some(now)) if on.is_none() => {
                    exclude.insert(target.host);
                    row = now;
                }
                // The host asked for refused it for when it was sent, so it
                // holds nothing of it either: try it there again.
                (Next::PlaceElsewhere, Some(now))
                    if matches!(
                        adopted.answered.code(),
                        Some(ErrorCode::Expired | ErrorCode::Unavailable)
                    ) =>
                {
                    asked += 1;
                    if asked == ASKS_OF_A_NAMED_HOST {
                        return Err(host_failure(&adopted.answered));
                    }
                    row = now;
                    tokio::time::sleep(AGAIN_AFTER).await;
                }
                _ if adopted.answered.code() == Some(ErrorCode::Stale) => return Ok(()),
                _ => return Err(host_failure(&adopted.answered)),
            }
        }
    }

    /// Sends the adopt `row`'s current owner epoch names to `target` and
    /// applies the answer; `None` if no answer came. One the host refused
    /// outright comes back with no owner ([`Self::settle`]).
    pub(super) async fn send_adopt(
        &self,
        row: &SandboxRow,
        target: &Target,
    ) -> Result<Option<Adopted>, Failure> {
        let epoch = row.ownership.epoch;
        let request = Request::Adopt {
            id: row.id,
            config: self.sent_config(row, target),
            owner_epoch: epoch.0,
            whole: row.ownership.whole_copy(),
        };
        let answered = match self
            .hosts
            .call(target, Some(epoch), &request, ADOPT_WAIT)
            .await
        {
            Ok(answered) => answered,
            Err(error) => {
                tracing::warn!(%error, sandbox = %row.id, "an adopt got no answer");
                return Ok(None);
            }
        };
        if answered.code() == Some(ErrorCode::HostFull) {
            // Not asked to adopt it, or one like it, again until what it
            // reports could have changed.
            self.view
                .refused(target.host, Refused::Place(self.placing(row)));
            let mut refused = self
                .refused_adopts
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if refused.len() >= REFUSED_ADOPTS_KEPT {
                refused.clear();
            }
            refused.insert(row.id, (target.host, epoch));
        }
        let asked = Asked {
            op: Op::Adopt,
            host: target.host,
            epoch,
        };
        let (next, row) = self.settle(row.id, asked, &answered).await?;
        Ok(Some(Adopted {
            next,
            answered,
            row,
        }))
    }
}
