//! How the leader shrinks its host group by itself: one host at a time,
//! without costing any sandbox its programs or files.
//!
//! The group's policy says when it has more spare than it needs
//! ([`ScaleDecision::Shrink`]: a whole new host's worth beyond its target
//! even with one host gone, or with
//! [`compute_fleet::ScalePolicy::shrink_to_target`] the target with a
//! margin for the group of one more sandbox of up to the largest per host
//! left; nothing booting, draining or stalled, and more hosts than its
//! minimum). The leader acts
//! on that by default only once every
//! look has said so for [`Shrinking::after`], and as long after the group
//! last grew or lost a host, so a burst that comes and goes moves nothing;
//! and only while every host of the group keeps an idle sandbox's memory
//! in a hand-off ([`GroupHost::keeps_memory`]), so hosts are upgraded
//! before the service. It then drains the live host with the most memory
//! free without ending any VM process, the one holding the fewest
//! sandboxes among equals, so the fewest sandboxes move. Each pass,
//! [`crate::service::Service::drain_keeping_programs`] every
//! [`Shrinking::drain_every`], puts idle sandboxes to sleep with their
//! memory and hands them off through the store, so they wake elsewhere
//! with their programs; one in use is left until it is idle, never forced.
//! The store gives a draining host no sandbox it does not own already. A
//! pass finds it owning none; once it has drained for [`Shrinking::quiet`]
//! since its first pass that held, so that a create, adopt or move placed
//! on it before its drain landed has landed too, the leader checks once
//! more and deletes its instance from the group, which leaves the group
//! one smaller.
//!
//! The store notes that the leader drained it, and when, so a leader after
//! this one goes on with the drain as its own. The host is taken back
//! (undrained) as soon as the group would grow, or if its sandboxes have
//! not all left within [`Shrinking::drain_within`] (then it is not drained
//! again for as long, which the store notes too, so a leader after this
//! one leaves it be as well): once no drain pass is under way, and never
//! once its deletion was asked for. A take-back that fails is asked again
//! until it holds. A host someone else drains, such as an operator, is
//! theirs: it is removed only with [`Shrinking::adopt_after`], once it has
//! drained that long, never taken back, and left draining if its sandboxes
//! do not leave in time.
//!
//! The same way out replaces hosts that have run too long
//! ([`Shrinking::rotate_after`]), so that each host in turn comes back
//! from the group's template, with its image's kernel and packages: the
//! one way a host's kernel updates are applied. The oldest host past that
//! age goes first, one at a time, whether or not the group has more spare
//! than it needs. If the group would run short without it, or fall below
//! its minimum, the leader first grows the group by one
//! ([`Step::Replace`]) and waits for the new host to register; otherwise
//! it drains the old host at once, and the group grows again later if it
//! needs to. A host rotated out is not taken back when the group would
//! grow: the group grows around it, as it does around any draining host.
//! Nothing of a rotation is kept apart from the store's note that the
//! leader drained the host, and the instance's age, which the cloud keeps:
//! a leader after this one goes on with it as a rotation. Until it has
//! read the host's age, it does not take such a drain back when the group
//! would grow, as it may be a rotation; once read, a drain of a host not
//! past its age is a shrink's.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use compute_fleet::ScaleDecision;
use tokio::time::Instant;

use crate::group::Member;
use crate::service::Drained;
use crate::view::GroupHost;

/// How the leader shrinks a host group by itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Shrinking {
    /// Use the leader's persisted spare window instead of the local timer.
    pub windowed: bool,
    /// How long the group must keep more spare than it needs, and how
    /// long after it last grew or lost a host, before a host is drained.
    pub after: Duration,
    /// How often a host on its way out is drained again.
    pub drain_every: Duration,
    /// How long the leader's own drain may take before the host is taken
    /// back, and how long it is then left alone.
    pub drain_within: Duration,
    /// How long a host someone else drains is left to them before the
    /// leader removes it; never without.
    pub adopt_after: Option<Duration>,
    /// How long a host must have drained, since its first pass that held,
    /// before it is removed: longer than a create, adopt or move placed on
    /// it before its drain landed takes to land.
    pub quiet: Duration,
    /// How old a host's instance may get before the leader replaces it,
    /// one at a time; never, without.
    pub rotate_after: Option<Duration>,
}

impl Shrinking {
    /// Half an hour of plenty, a pass every half minute, six hours to
    /// drain, never a host someone else drains, a quarter of an hour
    /// draining before removal, and no rotation.
    pub const RECOMMENDED: Self = Self {
        windowed: false,
        after: Duration::from_secs(30 * 60),
        drain_every: Duration::from_secs(30),
        drain_within: Duration::from_secs(6 * 3600),
        adopt_after: None,
        quiet: Duration::from_secs(15 * 60),
        rotate_after: None,
    };

    /// The rules the `--scale-*` flags of these seconds set, if they shrink
    /// or rotate at all, 0 turning each off. Rotation goes the shrinker's
    /// way out, which then never shrinks for spare unless that is on too.
    #[must_use]
    pub fn from_seconds(
        after: u64,
        drain_within: u64,
        adopt_after: u64,
        rotate_after: u64,
    ) -> Option<Self> {
        let set = |secs: u64| (secs > 0).then(|| Duration::from_secs(secs));
        (after > 0 || rotate_after > 0).then(|| Self {
            after: set(after).unwrap_or(Duration::MAX),
            drain_within: Duration::from_secs(drain_within),
            adopt_after: set(adopt_after),
            rotate_after: set(rotate_after),
            ..Self::RECOMMENDED
        })
    }
}

/// What the leader does next to shrink the group.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    /// Nothing now.
    Hold,
    /// Drain the host of this name (again), keeping programs.
    Drain(String),
    /// Delete the instance of this name from the group: its host owns no
    /// sandbox.
    Remove(String),
    /// Undrain the host of this name, which takes sandboxes again.
    TakeBack(String),
    /// Grow the group by one host, so that the host of this name, past its
    /// age, can be rotated out without the group running short or below
    /// its minimum.
    Replace(String),
}

/// Why a host on its way out is taken back.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Back {
    /// The group would grow.
    Grow,
    /// Its sandboxes did not all leave within [`Shrinking::drain_within`].
    Slow,
}

impl Back {
    pub const ALL: [Self; 2] = [Self::Grow, Self::Slow];

    #[must_use]
    pub fn label(self) -> &'static str {
        match self {
            Self::Grow => "grow",
            Self::Slow => "slow",
        }
    }
}

/// One look at the group, for [`Shrinker::plan`].
#[derive(Clone, Copy, Debug)]
pub struct Look<'a> {
    pub now: Instant,
    /// The service's clock now, in milliseconds, which the store notes a
    /// drain's start by ([`GroupHost::leader_drained_ms`]).
    pub now_ms: u64,
    /// What the group's policy decided.
    pub decision: ScaleDecision,
    /// The group's members, as its manager lists them.
    pub members: &'a [Member],
    /// Its registered hosts, by name.
    pub hosts: &'a HashMap<String, GroupHost>,
    /// The fewest live hosts it keeps.
    pub min_hosts: u32,
    /// Members of the group whose instance is past
    /// [`Shrinking::rotate_after`], oldest first.
    pub aged: &'a [Aged],
    /// With rotation on, members whose instance's age the leader has not
    /// read yet (as right after it took over): whether a drain of one is
    /// a rotation is not known yet.
    pub unread: &'a [String],
    /// Places in the group asked for that have no registered host yet,
    /// booting or stalled: a rotation waits for them.
    pub coming: u32,
}

/// A member of the group whose instance is past [`Shrinking::rotate_after`],
/// or was made from another template than the group's.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Aged {
    pub name: String,
    /// How old its instance is.
    pub age: Duration,
    /// Whether it was made from another template than the group makes
    /// instances from now, whatever its age.
    pub stale: bool,
    /// Whether the group keeps the spare its policy asks for, and its
    /// minimum, without this host: drained now, it would not grow.
    pub spare_without: bool,
}

/// The host on its way out.
#[derive(Clone, Debug)]
struct Outgoing {
    name: String,
    /// When this leadership took it on, and how long its way out had
    /// already lasted then: a drain a leader before it began.
    since: Instant,
    head_start: Duration,
    /// Whether the leader drained it, rather than adopting it.
    ours: bool,
    /// When it was last asked to drain or be removed.
    asked: Option<Instant>,
    /// When a pass of this leadership first held: its quiet period counts
    /// from then.
    drained_since: Option<Instant>,
    /// What its last pass found; `None` before one, or if it failed.
    last: Option<Drained>,
    /// Whether the leader has seen it draining as it should.
    seen_draining: bool,
    /// Why it is on its way out.
    why: Why,
    /// Where its way out stands.
    way: Way,
}

/// Why a host is on its way out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Why {
    /// For the group's spare: taken back when the group would grow.
    Shrink,
    /// For its age, or an older template: not taken back when the group
    /// would grow.
    Rotation,
    /// Not known yet: a leader's drain this leadership went on with before
    /// it read the host's age. Not taken back when the group would grow
    /// until it is known to be a shrink's.
    Unknown,
}

impl Outgoing {
    fn age(&self, now: Instant) -> Duration {
        now.duration_since(self.since) + self.head_start
    }

    fn empty(&self) -> bool {
        self.last == Some(Drained::default())
    }
}

/// Where the way out of a host stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Way {
    /// On its way out.
    Out,
    /// To be taken back: asked until that holds.
    Back(Back),
    /// Its deletion was asked for, which the group may have accepted: it is
    /// never taken back.
    Removing,
}

/// What the leader's shrinking of its group is doing, for its metrics.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ShrinkSeen {
    /// The host on its way out.
    pub outgoing: Option<String>,
    /// How long its way out has lasted.
    pub draining_for: Duration,
    /// The sandboxes it still owned at its last pass.
    pub left: Option<usize>,
    /// Hosts the leader leaves draining or will not drain for now: ones
    /// whose sandboxes did not leave in time.
    pub skipped: usize,
    /// Whether shrinking waits for every host of the group to keep an idle
    /// sandbox's memory in a hand-off.
    pub held_back: bool,
    /// Removals asked of the group that it took, and that failed.
    pub removals: u64,
    pub removal_failures: u64,
    /// Take-backs that held, by [`Back`].
    pub taken_back: [u64; 2],
    /// Whether the host on its way out goes for its age.
    pub rotating: bool,
    /// Hosts of the group past their age, at the last look.
    pub aged: usize,
    /// Hosts rotated out: removals asked of the group that it took, for a
    /// host that went for its age.
    pub rotated: u64,
    /// Growths of the group by one asked for a rotation.
    pub replacements: u64,
}

/// What one leadership remembers of shrinking its group.
#[derive(Debug, Default)]
pub struct Shrinker {
    /// Since when every look has found more spare than the group needs.
    wanted_since: Option<Instant>,
    /// When the group last grew or lost a host.
    changed: Option<Instant>,
    outgoing: Option<Outgoing>,
    /// Members someone else drains, by when it first saw each.
    draining_since: HashMap<String, Instant>,
    /// Members someone else drains whose removal it gave up on: left to
    /// whoever drained them.
    passed_over: HashSet<String>,
    /// Members it took back as too slow to drain, by until when it leaves
    /// them be.
    cooling: HashMap<String, Instant>,
    /// Whether some host of the group does not keep memory in a hand-off.
    held_back: bool,
    removals: u64,
    removal_failures: u64,
    taken_back: [u64; 2],
    /// Hosts past their age at the last look.
    aged: usize,
    rotated: u64,
    replacements: u64,
    /// The host more the group was asked for, for a rotation that has
    /// not drained its host yet: once it has registered, the next
    /// rotation drains without asking for another, so one rotation grows
    /// the group by one host at most.
    surge: Option<Surge>,
}

/// A host more asked of the group to replace one past its age.
#[derive(Debug)]
struct Surge {
    /// The host it replaces.
    name: String,
    /// How many live hosts the group has once the replacement has come:
    /// one more than when it was asked, so a host lost and made again
    /// meanwhile, a larger target, or no host booting is not taken for it.
    need: u32,
    /// When it was asked.
    at: Instant,
    /// Whether the group took the growth.
    granted: bool,
}

impl Surge {
    /// Whether the group has the live host more it was asked for.
    fn arrived(&self, look: &Look<'_>) -> bool {
        self.granted && live_hosts(look) >= self.need
    }
}

impl Shrinker {
    /// The name of the host on its way out, if one is.
    #[must_use]
    pub fn outgoing(&self) -> Option<&str> {
        self.outgoing
            .as_ref()
            .map(|outgoing| outgoing.name.as_str())
    }

    /// Whether host `name` is on its way out as one the leader drained,
    /// rather than one it adopted from someone else.
    #[must_use]
    pub fn ours(&self, name: &str) -> bool {
        self.outgoing
            .as_ref()
            .is_some_and(|outgoing| outgoing.name == name && outgoing.ours)
    }

    /// Whether host `name` is to be taken back because its sandboxes did
    /// not leave in time, which the store notes so that a leader after
    /// this one leaves it be as long ([`GroupHost::taken_back_ms`]).
    #[must_use]
    pub fn slow(&self, name: &str) -> bool {
        self.outgoing
            .as_ref()
            .is_some_and(|outgoing| outgoing.name == name && outgoing.way == Way::Back(Back::Slow))
    }

    /// What it is doing at `now`, for the metrics.
    #[must_use]
    pub fn seen(&self, now: Instant) -> ShrinkSeen {
        ShrinkSeen {
            outgoing: self.outgoing.as_ref().map(|outgoing| outgoing.name.clone()),
            draining_for: self
                .outgoing
                .as_ref()
                .map_or(Duration::ZERO, |outgoing| outgoing.age(now)),
            left: self
                .outgoing
                .as_ref()
                .and_then(|outgoing| outgoing.last)
                .map(|last| last.left),
            skipped: self.cooling.len() + self.passed_over.len(),
            held_back: self.held_back,
            removals: self.removals,
            removal_failures: self.removal_failures,
            taken_back: self.taken_back,
            rotating: self
                .outgoing
                .as_ref()
                .is_some_and(|outgoing| outgoing.why == Why::Rotation),
            aged: self.aged,
            rotated: self.rotated,
            replacements: self.replacements,
        }
    }

    /// What to do now, with the group as `look` saw it.
    pub fn plan(&mut self, rules: &Shrinking, look: &Look<'_>) -> Step {
        self.plan_with_window(rules, look, false)
    }

    pub(crate) fn plan_with_window(
        &mut self,
        rules: &Shrinking,
        look: &Look<'_>,
        ready: bool,
    ) -> Step {
        let now = look.now;
        self.aged = if rules.rotate_after.is_some() {
            look.aged.len()
        } else {
            0
        };
        self.settle_why(rules, look);
        match look.decision {
            ScaleDecision::Grow { .. } => {
                self.wanted_since = None;
                self.changed = Some(now);
                if let Some(outgoing) = self.outgoing.as_mut().filter(|outgoing| {
                    outgoing.ours && outgoing.why == Why::Shrink && outgoing.way == Way::Out
                }) {
                    outgoing.way = Way::Back(Back::Grow);
                }
            }
            ScaleDecision::Shrink => {
                self.wanted_since.get_or_insert(now);
            }
            ScaleDecision::Hold => {
                if self.outgoing.is_none() {
                    self.wanted_since = None;
                }
            }
        }
        self.remember_taken_back(rules, look);
        self.cooling.retain(|_, until| *until > now);
        let capable = self.capable(look);
        if let Some(step) = self.outgoing_step(rules, look, capable) {
            return step;
        }
        if let Some((name, at_ms)) = resumable(look) {
            // A drain a leader before this one began goes on as this one's.
            tracing::info!(
                host = name,
                "going on with a leader's drain of a host to remove it"
            );
            let head_start = Duration::from_millis(look.now_ms.saturating_sub(at_ms));
            // One past its age goes on as a rotation; one whose age is not
            // read yet, as one that may be.
            let why = if rules.rotate_after.is_none() {
                Why::Shrink
            } else if look.aged.iter().any(|aged| aged.name == name) {
                Why::Rotation
            } else if look.unread.iter().any(|unread| unread == name) {
                Why::Unknown
            } else {
                Why::Shrink
            };
            self.start(name, now, true, head_start, why);
            if let (ScaleDecision::Grow { .. }, Some(outgoing)) = (
                look.decision,
                self.outgoing
                    .as_mut()
                    .filter(|outgoing| outgoing.why == Why::Shrink),
            ) {
                outgoing.way = Way::Back(Back::Grow);
            }
            return self
                .outgoing_step(rules, look, capable)
                .unwrap_or(Step::Hold);
        }
        if let Some(name) = self.adoptable(rules, look) {
            tracing::info!(host = %name, "removing a host of the group that someone else drained");
            self.start(&name, now, false, Duration::ZERO, Why::Shrink);
            return self
                .outgoing_step(rules, look, capable)
                .unwrap_or(Step::Hold);
        }
        if let Some(step) = self.rotation(rules, look, capable) {
            return step;
        }
        let settled = |since: Option<Instant>| {
            since.is_none_or(|since| now.duration_since(since) >= rules.after)
        };
        let enough = if rules.windowed {
            ready
        } else {
            self.wanted_since.is_some() && settled(self.wanted_since)
        };
        if look.decision != ScaleDecision::Shrink
            || !enough
            || !settled(self.changed)
            || !capable
            || live_hosts(look) <= look.min_hosts
        {
            return Step::Hold;
        }
        let Some(name) = self.roomiest(look, rules.windowed) else {
            return Step::Hold;
        };
        tracing::info!(
            host = %name,
            "the host group has more spare than it needs; draining a host to remove it"
        );
        self.start(&name, now, true, Duration::ZERO, Why::Shrink);
        self.outgoing_step(rules, look, capable)
            .unwrap_or(Step::Hold)
    }

    /// What rotating the group's oldest host past its age asks for, if
    /// rotation is on and one is: nothing while the group grows anyway,
    /// while a place asked for has no host yet, or while any host of it
    /// drains; then a drain, if the group keeps its spare and minimum
    /// without it, or else a host more first.
    fn rotation(&mut self, rules: &Shrinking, look: &Look<'_>, capable: bool) -> Option<Step> {
        rules.rotate_after?;
        if let Some(surge) = self.surge.take_if(|surge| {
            surge.granted
                && look.now.duration_since(surge.at) >= rules.drain_within
                && !surge.arrived(look)
        }) {
            // Its host never came, or came and never registered (it then
            // shows as stalled, as any host that does not). The old host
            // keeps serving, and is left be for as long.
            tracing::warn!(host = %surge.name, within = ?rules.drain_within, "the host the group grew by to replace a host did not come into service in time; leaving that host be as long");
            self.cooling
                .insert(surge.name, look.now + rules.drain_within);
            return Some(Step::Hold);
        }
        let aged = look.aged.iter().find(|aged| {
            !self.cooling.contains_key(&aged.name)
                && look.members.iter().any(|member| {
                    member.name == aged.name && !member.leaving && !member.stopped && member.idle
                })
                && look
                    .hosts
                    .get(&aged.name)
                    .is_some_and(|host| !host.draining)
        })?;
        let draining = look.members.iter().any(|member| {
            !member.leaving
                && look
                    .hosts
                    .get(&member.name)
                    .is_some_and(|host| host.draining)
        });
        if !capable
            || matches!(look.decision, ScaleDecision::Grow { .. })
            || look.coming > 0
            || draining
        {
            return Some(Step::Hold);
        }
        // Once the group has grown by a host for it, the host goes even if
        // the group still cannot spare it (admissions took the new room,
        // or the new host offers less): capacity is then what it was
        // before the rotation, and ordinary growth covers any more.
        let replaced = self.surge.as_ref().is_some_and(|surge| surge.arrived(look));
        if (aged.spare_without || replaced) && live_hosts(look) > look.min_hosts {
            tracing::info!(
                host = %aged.name,
                age = ?aged.age,
                stale_template = aged.stale,
                replaced,
                "a host has run longer than the group's hosts may, or from an older template; draining it to replace it"
            );
            self.start(&aged.name, look.now, true, Duration::ZERO, Why::Rotation);
            return Some(
                self.outgoing_step(rules, look, capable)
                    .unwrap_or(Step::Hold),
            );
        }
        if self.surge.as_ref().is_some_and(|surge| surge.granted) {
            // Its host has not come into service yet.
            return Some(Step::Hold);
        }
        // The new host counts as a change: the group does not shrink it
        // away before the old one has gone.
        self.changed = Some(look.now);
        self.surge = Some(Surge {
            name: aged.name.clone(),
            need: live_hosts(look).saturating_add(1),
            at: look.now,
            granted: false,
        });
        Some(Step::Replace(aged.name.clone()))
    }

    /// Takes in what asking the group for a host more, to replace host
    /// `name`, came to; a failure is asked again at the next look.
    pub fn replaced(&mut self, name: &str, grown: Result<(), String>) {
        match grown {
            Ok(()) => {
                self.replacements += 1;
                if let Some(surge) = self.surge.as_mut() {
                    surge.granted = true;
                }
                tracing::info!(
                    host = name,
                    "grew the host group by one to replace a host past its age"
                );
            }
            Err(error) => {
                self.surge = None;
                tracing::warn!(%error, host = name, "growing the host group to replace a host failed");
            }
        }
    }

    /// Takes in that the group is already a host past its maximum
    /// `max_hosts`, which only a rotation grows it to (one an earlier
    /// leader asked for, say): that host stands in for the replacement of
    /// host `name` once the group has that many live hosts.
    pub fn already_replaced(&mut self, name: &str, max_hosts: u32) {
        let Some(surge) = self.surge.as_mut() else {
            return;
        };
        if !surge.granted {
            tracing::info!(
                host = name,
                "the host group is already a host past its maximum; draining the host to replace it without growing it more"
            );
        }
        surge.granted = true;
        surge.need = max_hosts.saturating_add(1);
    }

    /// The member someone else drains that is due to be adopted, if
    /// adopting is on, one is, and the group keeps its minimum without it.
    fn adoptable(&mut self, rules: &Shrinking, look: &Look<'_>) -> Option<String> {
        let others: Vec<&str> = look
            .members
            .iter()
            .filter(|member| !member.leaving)
            .filter(|member| {
                look.hosts
                    .get(&member.name)
                    .is_some_and(|host| host.draining && host.leader_drained_ms.is_none())
            })
            .map(|member| member.name.as_str())
            .collect();
        self.draining_since
            .retain(|name, _| others.contains(&name.as_str()));
        self.passed_over
            .retain(|name| others.contains(&name.as_str()));
        let listed = look.members.iter().filter(|member| !member.leaving).count();
        let room = live_hosts(look) >= look.min_hosts
            && u32::try_from(listed).unwrap_or(u32::MAX) > look.min_hosts;
        let mut due = None;
        for name in others {
            let since = *self
                .draining_since
                .entry(name.to_owned())
                .or_insert(look.now);
            if due.is_none()
                && room
                && !self.passed_over.contains(name)
                && rules
                    .adopt_after
                    .is_some_and(|after| look.now.duration_since(since) >= after)
            {
                due = Some(name.to_owned());
            }
        }
        due
    }

    /// Leaves be, as long as one it took back itself, each member the store
    /// says a leader took back as too slow to drain within the last
    /// [`Shrinking::drain_within`]: one before this leadership, perhaps.
    fn remember_taken_back(&mut self, rules: &Shrinking, look: &Look<'_>) {
        let within = u64::try_from(rules.drain_within.as_millis()).unwrap_or(u64::MAX);
        for member in look.members {
            let Some(at_ms) = look
                .hosts
                .get(&member.name)
                .and_then(|host| host.taken_back_ms)
            else {
                continue;
            };
            let left_ms = at_ms.saturating_add(within).saturating_sub(look.now_ms);
            if left_ms > 0 && !self.cooling.contains_key(&member.name) {
                self.cooling.insert(
                    member.name.clone(),
                    look.now + Duration::from_millis(left_ms),
                );
            }
        }
    }

    /// Check the snapshot once more after the durable consume. No await
    /// between this comparison and choosing the host to drain.
    pub(crate) fn confirm_window(
        &mut self,
        rules: &Shrinking,
        look: &Look<'_>,
        minimum: u32,
        requested: u32,
    ) -> Step {
        if minimum != look.min_hosts
            || requested != 0
            || look.decision != ScaleDecision::Shrink
            || look.coming != 0
            || look.members.iter().any(|m| {
                look.hosts
                    .get(&m.name)
                    .is_none_or(|h| h.draining || !h.keeps_memory)
            })
        {
            return Step::Hold;
        }
        self.plan_with_window(rules, look, true)
    }

    /// Do not consume a mature spare window while every host is busy or
    /// cooling. The planner selects again from a fresh view after the save.
    pub(crate) fn window_candidate(&mut self, rules: &Shrinking, look: &Look<'_>) -> bool {
        self.remember_taken_back(rules, look);
        self.cooling.retain(|_, until| *until > look.now);
        self.changed
            .is_none_or(|at| look.now.duration_since(at) >= rules.after)
            && self.roomiest(look, true).is_some()
    }

    /// The live host to drain: the most memory free without ending any VM
    /// process, then the fewest sandboxes, so the fewest move and the group
    /// loses the least; ties go by name. Never one it left be.
    fn roomiest(&self, look: &Look<'_>, idle_only: bool) -> Option<String> {
        look.members
            .iter()
            .filter(|member| !member.leaving && !member.stopped && member.idle)
            .filter(|member| !self.cooling.contains_key(&member.name))
            .filter_map(|member| {
                look.hosts
                    .get(&member.name)
                    .filter(|host| !host.draining && (!idle_only || host.awake == 0))
                    .map(|host| (member.name.as_str(), host))
            })
            .max_by(|(a, a_host), (b, b_host)| {
                a_host
                    .unreclaimed_free_mib
                    .cmp(&b_host.unreclaimed_free_mib)
                    .then_with(|| b_host.sandboxes.cmp(&a_host.sandboxes))
                    .then_with(|| b.cmp(a))
            })
            .map(|(name, _)| name.to_owned())
    }

    /// Whether every host of the group keeps an idle sandbox's memory in a
    /// hand-off; says so once each time that changes.
    fn capable(&mut self, look: &Look<'_>) -> bool {
        let lacking: Vec<&str> = look
            .members
            .iter()
            .filter(|member| !member.leaving)
            .filter(|member| {
                look.hosts
                    .get(&member.name)
                    .is_some_and(|host| !host.keeps_memory)
            })
            .map(|member| member.name.as_str())
            .collect();
        let held_back = !lacking.is_empty();
        if held_back && !self.held_back {
            tracing::info!(
                hosts = ?lacking,
                "not shrinking the host group: hosts of an earlier release would end idle sandboxes' programs on the way out"
            );
        }
        self.held_back = held_back;
        !held_back
    }

    /// What to do with the host on its way out, if one is and anything
    /// follows for it. With `capable` false, it is neither drained nor
    /// removed meanwhile.
    fn outgoing_step(&mut self, rules: &Shrinking, look: &Look<'_>, capable: bool) -> Option<Step> {
        let now = look.now;
        let outgoing = self.outgoing.as_mut()?;
        let name = outgoing.name.clone();
        if !look
            .members
            .iter()
            .any(|member| member.name == name && !member.leaving)
        {
            // The group has removed it, or is removing it.
            tracing::info!(host = %name, "a host left the group");
            self.outgoing = None;
            self.wanted_since = None;
            self.changed = Some(now);
            return Some(Step::Hold);
        }
        // Drained as it should be: by the leader, if the leader drained it.
        let draining = look.hosts.get(&name).is_some_and(|host| {
            host.draining && (!outgoing.ours || host.leader_drained_ms.is_some())
        });
        if draining {
            outgoing.seen_draining = true;
        } else if outgoing.seen_draining {
            // Taken back, or drained anew, by someone else, or given up on:
            // nothing of it is the leader's to finish. Until it is first
            // seen draining, its drain may not have landed yet.
            tracing::info!(host = %name, "a host on its way out is no longer the leader's drain; leaving it");
            self.outgoing = None;
            return Some(Step::Hold);
        }
        if let Way::Back(_) = outgoing.way {
            // Asked again until it holds ([`Self::taken_back`]).
            return Some(Step::TakeBack(name));
        }
        let due = outgoing
            .asked
            .is_none_or(|asked| now.duration_since(asked) >= rules.drain_every);
        // One whose reason is not known yet is not deleted: it may be a
        // shrink's, which a group that would grow takes back. Nor does it
        // wait on that for ever: past its drain window it is taken back,
        // as a slow drain is, so the rest of the group can go on.
        let known = outgoing.why != Why::Unknown;
        if outgoing.empty() && (known || outgoing.age(now) < rules.drain_within) {
            let quiet = outgoing
                .drained_since
                .is_some_and(|since| now.duration_since(since) >= rules.quiet);
            return Some(if due && quiet && capable && known {
                outgoing.asked = Some(now);
                Step::Remove(name)
            } else {
                Step::Hold
            });
        }
        if outgoing.age(now) >= rules.drain_within && outgoing.way != Way::Removing {
            if outgoing.ours {
                if outgoing.empty() {
                    tracing::warn!(host = %name, within = ?rules.drain_within, "a drained host's reason for leaving is still not known; taking it back, and leaving it be as long");
                } else {
                    tracing::warn!(host = %name, within = ?rules.drain_within, "a host's sandboxes did not all leave in time; taking it back, and leaving it be as long");
                }
                outgoing.way = Way::Back(Back::Slow);
                self.cooling.insert(name.clone(), now + rules.drain_within);
                return Some(Step::TakeBack(name));
            }
            self.outgoing = None;
            tracing::warn!(host = %name, within = ?rules.drain_within, "a drained host's sandboxes did not all leave in time; leaving it draining");
            self.passed_over.insert(name);
            return Some(Step::Hold);
        }
        Some(if due && capable {
            outgoing.asked = Some(now);
            Step::Drain(name)
        } else {
            Step::Hold
        })
    }

    fn start(&mut self, name: &str, now: Instant, ours: bool, head_start: Duration, why: Why) {
        self.wanted_since = None;
        self.surge = None;
        self.outgoing = Some(Outgoing {
            name: name.to_owned(),
            since: now,
            head_start,
            ours,
            asked: None,
            drained_since: None,
            last: None,
            seen_draining: false,
            why,
            way: Way::Out,
        });
    }

    /// Settles why the host on its way out goes, once the leader has read
    /// its age: a rotation if it is past it (or of an older template), a
    /// shrink's otherwise; with rotation off, a shrink's.
    fn settle_why(&mut self, rules: &Shrinking, look: &Look<'_>) {
        let Some(outgoing) = self
            .outgoing
            .as_mut()
            .filter(|outgoing| outgoing.why == Why::Unknown)
        else {
            return;
        };
        if rules.rotate_after.is_none() {
            outgoing.why = Why::Shrink;
        } else if look.aged.iter().any(|aged| aged.name == outgoing.name) {
            outgoing.why = Why::Rotation;
            tracing::info!(host = %outgoing.name, "a leader's drain of a host past its age goes on as a rotation");
        } else if !look.unread.contains(&outgoing.name) {
            outgoing.why = Why::Shrink;
        }
    }

    /// Takes in what a drain pass of host `name` that ended at `now` came
    /// to: the first that held starts its quiet period, and one that found
    /// it owning no sandbox lets it be removed after that.
    pub fn drained(&mut self, name: &str, now: Instant, drained: Result<Drained, String>) {
        let Some(outgoing) = self
            .outgoing
            .as_mut()
            .filter(|outgoing| outgoing.name == name)
        else {
            return;
        };
        match drained {
            Ok(drained) => {
                outgoing.drained_since.get_or_insert(now);
                let before = outgoing.last.replace(drained).map(|last| last.left);
                if before != Some(drained.left) {
                    tracing::info!(
                        host = name,
                        moved = drained.moved,
                        left = drained.left,
                        "draining a host to remove it"
                    );
                }
            }
            Err(error) => {
                outgoing.last = None;
                tracing::warn!(%error, host = name, "draining a host to remove it failed");
            }
        }
    }

    /// Takes in what asking the group to delete host `name`'s instance
    /// came to. The host stays outgoing until the group no longer lists
    /// it; a failure is asked again. Asked once, it is never taken back:
    /// the group may have accepted it whatever the answer.
    pub fn removed(&mut self, name: &str, removed: Result<(), String>) {
        let mut rotation = false;
        if let Some(outgoing) = self
            .outgoing
            .as_mut()
            .filter(|outgoing| outgoing.name == name)
        {
            outgoing.way = Way::Removing;
            rotation = outgoing.why == Why::Rotation;
        }
        match removed {
            Ok(()) => {
                self.removals += 1;
                if rotation {
                    self.rotated += 1;
                }
                tracing::info!(
                    host = name,
                    rotation,
                    "removed a drained host from the group"
                );
            }
            Err(error) => {
                self.removal_failures += 1;
                tracing::warn!(%error, host = name, "removing a drained host from the group failed");
            }
        }
    }

    /// Takes in what taking host `name` back came to: it is forgotten once
    /// that holds, and asked again otherwise.
    pub fn taken_back(&mut self, name: &str, taken: Result<(), String>) {
        let Some(Way::Back(why)) = self
            .outgoing
            .as_ref()
            .filter(|outgoing| outgoing.name == name)
            .map(|outgoing| outgoing.way)
        else {
            return;
        };
        match taken {
            Ok(()) => {
                tracing::info!(
                    host = name,
                    why = why.label(),
                    "took back a host on its way out"
                );
                self.taken_back[why as usize] += 1;
                self.outgoing = None;
            }
            Err(error) => {
                tracing::warn!(%error, host = name, "taking back a host on its way out failed; asking again");
            }
        }
    }
}

/// The member the leader drained that it is not draining now (a leader
/// before it began the drain), with when its drain began: the earliest.
fn resumable<'a>(look: &Look<'a>) -> Option<(&'a str, u64)> {
    look.members
        .iter()
        .filter(|member| !member.leaving)
        .filter_map(|member| {
            look.hosts
                .get(&member.name)
                .filter(|host| host.draining)
                .and_then(|host| host.leader_drained_ms)
                .map(|at_ms| (member.name.as_str(), at_ms))
        })
        .min_by_key(|(name, at_ms)| (*at_ms, *name))
}

/// How many of the group's members have a live host, which takes
/// sandboxes.
fn live_hosts(look: &Look<'_>) -> u32 {
    let live = look
        .members
        .iter()
        .filter(|member| !member.leaving)
        .filter(|member| {
            look.hosts
                .get(&member.name)
                .is_some_and(|host| !host.draining)
        })
        .count();
    u32::try_from(live).unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests;
