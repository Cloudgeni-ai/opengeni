//! The leader: one replica at a time, holding the store's lock, gives up on
//! hosts whose renewals stopped and sizes the host group.
//!
//! It watches each host's renewal count on its own monotonic clock and
//! gives up on a host once the count stood still for the term plus the
//! margin ([`compute_fleet::Expiry`]). A count is timed when its read
//! returns, never when it was asked for: any renewal it shows was sent
//! before then, so the leader never counts from earlier than the host
//! does, however slow the read. Giving up is conditional on the count it
//! watched, so a renewal accepted meanwhile saves the host, and a second
//! leader, which can only happen while the first has not yet seen it lost
//! the lock, is as safe as one. A new leader starts with nothing seen and
//! so waits a whole term and margin before giving up on anyone.
//!
//! The lease only says when giving up is safe, not when it is worth it.
//! A host whose renewals stopped has frozen its VMs, but one cut off only
//! by the network still has them, and runs them on once it renews again;
//! giving up on it costs every sandbox it holds its running programs, and
//! resets the whole machine. So while a silent host holds sandboxes the
//! leader waits for it, up to `give_up_after` from its last renewal, unless
//! its group finds its instance stopped or gone, which leaves nothing to
//! keep. One that holds none goes as soon as its lease allows.
//!
//! Giving up never costs a sandbox its files: the host keeps owning its
//! sandboxes, which wait for it to register again with its copies, newer
//! than the store's (ADR 32). Only a host whose instance its group finds
//! deleted, disks and all, has its copies given up for gone here, so its
//! sandboxes go on from their stored copies; any other is declared gone
//! by an operator.
//!
//! A host of the group it sizes is fenced before it is given up on: its
//! instance is reset (or found stopped or gone) through the cloud's API,
//! so nothing it ran can still run when its sandboxes go elsewhere. Fences
//! run beside the leader's loop, and a host whose fence fails is not given
//! up on until one succeeds. A host outside any group has only its own
//! deadline, the guard and the watchdog to stop it (ADR 18).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use compute_fleet::{At, Expiry, GroupView, HostId, LeaseTerms, ScaleDecision, ScalePolicy};
use compute_protocol::fleet::Boot as MachineBoot;
use tokio::task::JoinSet;
use tokio::time::Instant;

use crate::group::{Fenced, GcpGroup, Made, Member, Started, template_name};
use crate::metrics::{GaveUp, GroupSeen, Metrics};
use crate::service::{Drained, Service};
use crate::shrink::{Aged, Look as GroupLook, Shrinker, Shrinking, Step};
use crate::store::{self, Counted, Gone, Store};
use crate::view::{GroupHost, View};

/// How often the leader looks at renewal counts.
const EVERY: Duration = Duration::from_millis(250);
/// How often a replica that does not lead tries to.
const TRY_EVERY: Duration = Duration::from_secs(1);
/// How long a fence may take before it counts as failed.
const FENCE_WITHIN: Duration = Duration::from_secs(120);
/// How long after a failed fence the next one starts.
const FENCE_AGAIN: Duration = Duration::from_secs(5);
/// How often the leader asks the cloud about the instance of a silent host
/// it waits for.
const LOOK_EVERY: Duration = Duration::from_secs(5);
/// How often the leader reads again when each instance of its group was
/// made, for rotation: an instance the group recreates keeps its name.
const AGE_AGAIN: Duration = Duration::from_secs(3600);
/// How long after a failed read of when an instance was made the leader
/// reads it again.
const AGE_RETRY: Duration = Duration::from_secs(60);
/// How many of those reads go at once.
const AGE_READS: usize = 4;

/// How the leader sizes a host group.
#[derive(Debug)]
pub struct Scaling {
    pub group: Arc<GcpGroup>,
    pub policy: ScalePolicy,
    /// How often it looks.
    pub every: Duration,
    /// How long a member of the group without a registered host counts as
    /// booting, its memory as coming. Past it the member is stalled: it
    /// keeps its place in the group but no longer stands in for capacity,
    /// so the group grows around it.
    pub boot_within: Duration,
    /// How it shrinks the group by itself; never, without.
    pub shrinking: Option<Shrinking>,
}

/// What the leader needs of the store.
pub trait Leases: Send + Sync + 'static {
    /// The renewal count of every host not given up on, with the boot its
    /// registration named; see [`Store::renewals`].
    fn renewals(&self) -> impl Future<Output = store::Result<Vec<Counted>>> + Send;

    /// Gives up on `host` if its count is still `renewals`; see
    /// [`Store::give_up`].
    fn give_up(
        &self,
        host: HostId,
        renewals: u64,
    ) -> impl Future<Output = store::Result<Option<usize>>> + Send;

    /// Gives up for gone the copies of `host`, given up on, whose machine
    /// was found deleted; see [`Store::declare_gone`].
    fn deleted(&self, host: HostId) -> impl Future<Output = store::Result<()>> + Send;
}

impl<S: Store> Leases for S {
    fn renewals(&self) -> impl Future<Output = store::Result<Vec<Counted>>> + Send {
        Store::renewals(self)
    }

    fn give_up(
        &self,
        host: HostId,
        renewals: u64,
    ) -> impl Future<Output = store::Result<Option<usize>>> + Send {
        Store::give_up(self, host, renewals, crate::service::now_ms())
    }

    async fn deleted(&self, host: HostId) -> store::Result<()> {
        let at_ms = crate::service::now_ms();
        if let Some(forsaken) = Store::declare_gone(self, host, Gone::Deleted, at_ms).await? {
            tracing::warn!(
                host = host.0,
                sandboxes = forsaken.len(),
                "a host's machine is gone, disks and all: its sandboxes go on from their stored copies"
            );
        }
        Ok(())
    }
}

/// The leader's clock: monotonic time since it began leading. It is
/// Tokio's, so tests can stop and move it.
#[derive(Clone, Copy, Debug)]
pub struct Clock(Instant);

impl Clock {
    #[must_use]
    pub fn start() -> Self {
        Self(Instant::now())
    }

    #[must_use]
    pub fn now(&self) -> At {
        At::from_duration(self.0.elapsed())
    }
}

/// Leads whenever no other replica does, for as long as it runs.
/// It watches the hosts of `service`, by its store, view and settings.
pub async fn lead<S: Store>(
    service: Arc<Service<S>>,
    scaling: Option<Scaling>,
    metrics: Arc<Metrics>,
) {
    let store = Arc::clone(service.store());
    let view = Arc::clone(service.view());
    let terms = service.settings().terms;
    let give_up_after = service.settings().give_up_after;
    loop {
        let lead = match store.try_lead().await {
            Ok(Some(lead)) => lead,
            Ok(None) => {
                tokio::time::sleep(TRY_EVERY).await;
                continue;
            }
            Err(error) => {
                tracing::warn!(%error, "trying to lead failed");
                tokio::time::sleep(TRY_EVERY).await;
                continue;
            }
        };
        tracing::info!("this replica leads");
        metrics.leads(true);
        let leading = Leading::new(
            Arc::clone(&store),
            terms,
            scaling.as_ref().map(|scaling| Arc::clone(&scaling.group)),
        )
        .giving_up_after(give_up_after)
        .reporting_to(Arc::clone(&metrics));
        let sizing = Sizing {
            service: Arc::clone(&service),
            boots: Boots::default(),
            shrinker: Shrinker::default(),
            shrinking: None,
            ages: Ages::default(),
        };
        led(
            &store,
            &view,
            leading,
            scaling.as_ref(),
            sizing,
            &metrics,
            lead,
        )
        .await;
        metrics.leads(false);
        tracing::warn!("this replica no longer leads");
    }
}

async fn led<S: Store>(
    store: &Arc<S>,
    view: &View,
    mut leading: Leading<S>,
    scaling: Option<&Scaling>,
    mut sizing: Sizing<S>,
    metrics: &Arc<Metrics>,
    mut lead: S::Lead,
) {
    let mut tick = tokio::time::interval(EVERY);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut scaled: Option<Instant> = None;
    loop {
        tick.tick().await;
        if !store.leads(&mut lead).await {
            return;
        }
        leading.tick(view).await;
        metrics.still(leading.still());
        if let Some(scaling) = scaling
            && scaled.is_none_or(|when| when.elapsed() >= scaling.every)
        {
            scaled = Some(Instant::now());
            match scale(scaling, view, &mut sizing).await {
                Ok((prefix, seen)) => {
                    leading.prefix = Some(prefix);
                    metrics.group(seen);
                }
                Err(error) => {
                    metrics.group_failed();
                    tracing::warn!(%error, "sizing the host group failed");
                }
            }
        }
    }
}

/// What one leadership watches and has under way.
#[derive(Debug)]
pub struct Leading<L> {
    leases: Arc<L>,
    expiry: Expiry,
    clock: Clock,
    /// The group whose hosts are fenced before they are given up on, and
    /// the prefix of its instances' names once read.
    group: Option<Arc<GcpGroup>>,
    prefix: Option<String>,
    fences: JoinSet<FenceResult>,
    /// The host each fence under way is for, and whether it was draining.
    fencing: HashMap<tokio::task::Id, (HostId, bool)>,
    /// Hosts whose last fence failed, and when the next may start.
    again_at: HashMap<HostId, Instant>,
    /// How long a silent host holding sandboxes is waited for.
    give_up_after: Duration,
    /// The silent hosts it waits for, and what it knows of each one's
    /// instance.
    waiting: HashMap<HostId, Look>,
    /// The asks about those instances under way, apart from the ticks so
    /// that a slow answer holds up nothing else: each answers for its
    /// host and the ask it was.
    looks: JoinSet<(HostId, u64, Option<bool>)>,
    /// The number the next ask gets.
    next_ask: u64,
    metrics: Arc<Metrics>,
}

/// What the leader knows of the instance of a silent host it waits for.
#[derive(Debug, Default)]
struct Look {
    /// When it last asked the cloud about it.
    asked: Option<Instant>,
    /// The ask under way, if one is. An answer to any other, such as one
    /// asked before the host last renewed, says nothing of this wait.
    asking: Option<u64>,
    /// Whether the instance may still hold its memory, as last answered;
    /// until the cloud says it does not, it may.
    holds: Option<bool>,
}

type FenceResult = (HostId, Result<Option<usize>, String>);

/// What follows for a host whose count stood still too long.
enum Lapse {
    GiveUp,
    /// Fence its instance, named so, whose host's registration named the
    /// machine's boot so, if it did.
    Fence(Arc<GcpGroup>, String, Option<MachineBoot>),
    /// Not known yet, or a fence is under way or failed just now.
    Later,
}

impl<L: Leases> Leading<L> {
    /// A leadership that has seen nothing yet, fencing the hosts of
    /// `group`, and giving up on a host as soon as its lease allows.
    #[must_use]
    pub fn new(leases: Arc<L>, terms: LeaseTerms, group: Option<Arc<GcpGroup>>) -> Self {
        Self {
            leases,
            expiry: Expiry::new(terms),
            clock: Clock::start(),
            group,
            prefix: None,
            fences: JoinSet::new(),
            fencing: HashMap::new(),
            again_at: HashMap::new(),
            give_up_after: Duration::ZERO,
            waiting: HashMap::new(),
            looks: JoinSet::new(),
            next_ask: 0,
            metrics: Arc::default(),
        }
    }

    /// Waits up to `give_up_after` from its last renewal for a silent host
    /// that holds sandboxes; see the module's documentation.
    #[must_use]
    pub fn giving_up_after(mut self, give_up_after: Duration) -> Self {
        self.give_up_after = give_up_after;
        self
    }

    /// Counts what it gives up on and the fences that fail in `metrics`.
    #[must_use]
    pub fn reporting_to(mut self, metrics: Arc<Metrics>) -> Self {
        self.metrics = metrics;
        self
    }

    /// How long each host's renewal count has stood still, as seen now.
    pub fn still(&self) -> impl Iterator<Item = (HostId, Duration)> + '_ {
        self.expiry.still(self.clock.now())
    }

    /// Reads every host's renewal count and gives up on, or fences, each
    /// whose count stood still too long.
    pub async fn tick(&mut self, view: &View) {
        self.reap();
        let counted = match self.leases.renewals().await {
            Ok(counted) => counted,
            Err(error) => {
                // Seen nothing new: a host is given up on only once the
                // store shows again that its count stood still.
                tracing::warn!(%error, "reading renewal counts failed");
                return;
            }
        };
        let now = self.clock.now();
        // The read lists every host not given up on: one it lacks was
        // given up on (perhaps without this leadership seeing the outcome)
        // and perhaps since forgotten, so nothing is left to watch or try
        // again for it.
        self.expiry.observe_all(
            counted
                .iter()
                .map(|counted| (counted.host, counted.renewals)),
            now,
        );
        self.again_at.retain(|host, _| self.expiry.watches(*host));
        let lapsed: Vec<_> = self.expiry.expired(now).collect();
        let still: HashMap<HostId, Duration> = if lapsed.is_empty() {
            HashMap::new()
        } else {
            self.expiry.still(now).collect()
        };
        // A host that renewed again, or is no longer watched, is no longer
        // waited for.
        self.waiting
            .retain(|host, _| lapsed.iter().any(|(lapsed, _)| lapsed == host));
        for (host, renewals) in lapsed {
            let draining = view.draining(host);
            let still = still.get(&host).copied().unwrap_or(Duration::MAX);
            // The boot named by the registration this count is under, read
            // with the count: the view may still show an earlier
            // registration of the host, whose boot ended when this one's
            // began.
            let boot = counted
                .iter()
                .find(|counted| counted.host == host && counted.renewals == renewals)
                .and_then(|counted| counted.boot.clone());
            match self.lapse(host, view, still, boot).await {
                Lapse::GiveUp => {
                    let result = self.leases.give_up(host, renewals).await;
                    self.given_up(host, draining, result.map_err(|error| error.to_string()));
                }
                Lapse::Fence(group, name, boot) => {
                    let leases = Arc::clone(&self.leases);
                    let task = self
                        .fences
                        .spawn(fence_and_give_up(leases, group, host, name, boot, renewals));
                    self.fencing.insert(task.id(), (host, draining));
                }
                Lapse::Later => {}
            }
        }
    }

    /// Whether `host`, silent for `still` under a registration that named
    /// the machine's boot `boot` if it named one, is fenced first, given
    /// up on now, or decided later.
    async fn lapse(
        &mut self,
        host: HostId,
        view: &View,
        still: Duration,
        boot: Option<MachineBoot>,
    ) -> Lapse {
        if self.fencing.values().any(|(fenced, _)| *fenced == host)
            || self
                .again_at
                .get(&host)
                .is_some_and(|at| Instant::now() < *at)
        {
            return Lapse::Later;
        }
        let waits = still < self.give_up_after && view.holds_sandboxes(host);
        if waits && !self.waiting.contains_key(&host) {
            tracing::warn!(
                host = host.0,
                ?still,
                give_up_after = ?self.give_up_after,
                "a host holding sandboxes stopped renewing; waiting for it before giving up on it"
            );
            self.waiting.insert(host, Look::default());
        }
        let Some(group) = self.group.clone() else {
            return if waits { Lapse::Later } else { Lapse::GiveUp };
        };
        let Some(name) = view.name(host) else {
            // The view has not caught up with the store yet.
            return Lapse::Later;
        };
        if self.prefix.is_none() {
            match group.describe().await {
                Ok(described) => {
                    self.prefix = Some(format!("{}-", described.base_instance_name));
                }
                Err(error) => {
                    // Whether it must be fenced is not known: it waits.
                    tracing::warn!(%error, "reading the host group failed");
                    return Lapse::Later;
                }
            }
        }
        if self
            .prefix
            .as_deref()
            .is_some_and(|prefix| name.starts_with(prefix))
        {
            if waits && self.may_hold_memory(host, &group, &name, boot.as_ref()) {
                return Lapse::Later;
            }
            Lapse::Fence(group, name, boot)
        } else if waits {
            Lapse::Later
        } else {
            Lapse::GiveUp
        }
    }

    /// Whether the instance `name` of silent host `host`, whose
    /// registration named the machine's boot `boot` if it did, may still
    /// hold its memory, as the cloud last answered; it asks again, apart
    /// from the tick, at most every [`LOOK_EVERY`]. Until it answers that
    /// the instance is stopped or gone, or has restarted since, it may.
    fn may_hold_memory(
        &mut self,
        host: HostId,
        group: &Arc<GcpGroup>,
        name: &str,
        boot: Option<&MachineBoot>,
    ) -> bool {
        let look = self.waiting.entry(host).or_default();
        if look.holds == Some(false) {
            return false;
        }
        if look.asking.is_none() && look.asked.is_none_or(|at| at.elapsed() >= LOOK_EVERY) {
            let ask = self.next_ask;
            self.next_ask += 1;
            look.asking = Some(ask);
            look.asked = Some(Instant::now());
            let group = Arc::clone(group);
            let name = name.to_owned();
            let boot = boot.cloned();
            self.looks.spawn(async move {
                match group.may_hold_memory(&name, boot.as_ref()).await {
                    Ok(holds) => (host, ask, Some(holds)),
                    Err(error) => {
                        tracing::warn!(%error, %name, "reading a silent host's instance failed");
                        (host, ask, None)
                    }
                }
            });
        }
        true
    }

    /// Takes in the fences and asks about instances that ended.
    fn reap(&mut self) {
        while let Some(joined) = self.looks.try_join_next() {
            // An ask that panicked leaves its host asking: it is then
            // given up on once the wait ends.
            let Ok((host, ask, holds)) = joined else {
                continue;
            };
            if let Some(look) = self
                .waiting
                .get_mut(&host)
                .filter(|look| look.asking == Some(ask))
            {
                look.asking = None;
                look.holds = holds.or(look.holds);
            }
        }
        while let Some(joined) = self.fences.try_join_next_with_id() {
            let (id, result) = match joined {
                Ok((id, (_, result))) => (id, result),
                Err(error) => (error.id(), Err(format!("the fence ended: {error}"))),
            };
            if let Some((host, draining)) = self.fencing.remove(&id) {
                self.given_up(host, draining, result);
            }
        }
    }

    /// Takes in how giving up on `host`, `draining` or not, went. A
    /// draining host given up on with no sandboxes left was removed as
    /// planned; any other was lost.
    fn given_up(&mut self, host: HostId, draining: bool, result: Result<Option<usize>, String>) {
        match result {
            Ok(given_up) => {
                // Either way it starts afresh: a host that renewed is
                // watched again from its new count, and one already given
                // up on is no longer listed.
                self.expiry.forget(host);
                self.again_at.remove(&host);
                match given_up {
                    Some(0) if draining => {
                        self.metrics.gave_up(GaveUp::Removed);
                        tracing::info!(host = host.0, "a drained host is gone");
                    }
                    Some(sandboxes) => {
                        self.metrics.gave_up(GaveUp::Lost);
                        tracing::warn!(host = host.0, sandboxes, "gave up on a host");
                    }
                    None => {}
                }
            }
            Err(error) => {
                self.metrics.give_up_failed();
                tracing::warn!(%error, host = host.0, "giving up on a host failed");
                self.again_at.insert(host, Instant::now() + FENCE_AGAIN);
            }
        }
    }

    /// How many fences are under way.
    #[must_use]
    pub fn fences(&self) -> usize {
        self.fencing.len()
    }
}

/// Fences host `host`'s instance `name`, whose machine ran boot `boot`
/// when the host registered, if it said, then gives up on the host if its
/// count is still `renewals`, and starts the instance again if the fence
/// found it stopped: it then registers afresh. One that restarted since
/// already does.
async fn fence_and_give_up<L: Leases>(
    leases: Arc<L>,
    group: Arc<GcpGroup>,
    host: HostId,
    name: String,
    boot: Option<MachineBoot>,
    renewals: u64,
) -> FenceResult {
    let result = async {
        let fenced = group
            .fence(&name, boot.as_ref(), FENCE_WITHIN)
            .await
            .map_err(|error| format!("fencing {name}: {error:#}"))?;
        tracing::info!(host = host.0, %name, ?fenced, "fenced a host");
        let given_up = leases
            .give_up(host, renewals)
            .await
            .map_err(|error| error.to_string())?;
        if given_up.is_some()
            && fenced == Fenced::Gone
            && let Err(error) = leases.deleted(host).await
        {
            // Its sandboxes wait for it until an operator declares it gone.
            tracing::error!(%error, %name, "giving up a deleted host's copies failed");
        }
        if given_up.is_some() && fenced == Fenced::Stopped {
            match group.start(&name).await {
                Ok(Started::Asked) => {}
                // The group deleted it to recreate it.
                Ok(Started::Gone) => tracing::info!(%name, "a fenced host is gone"),
                // The group's next look starts it.
                Err(error) => tracing::warn!(%error, %name, "starting a fenced host failed"),
            }
        }
        Ok(given_up)
    }
    .await;
    (host, result)
}

/// Starts the group's stopped members whose hosts are given up on or never
/// registered, and that the group itself is doing nothing to: a fenced
/// host stopped before the leader could start it again, or one stopped
/// for any other reason. One still live in the view is started once it is
/// given up on. One that fails to start is tried again at the next look,
/// and keeps neither the others from starting nor the group from growing.
async fn start_stopped(scaling: &Scaling, hosts: &HashMap<String, GroupHost>, members: &[Member]) {
    for member in members {
        if !member.stopped || !member.idle || hosts.contains_key(&member.name) {
            continue;
        }
        let name = &member.name;
        tracing::info!(%name, "starting a stopped host");
        match scaling.group.start(name).await {
            Ok(Started::Asked) => {}
            Ok(Started::Gone) => tracing::info!(%name, "a stopped host is gone"),
            Err(error) => tracing::warn!(%error, %name, "starting a stopped host failed"),
        }
    }
}

/// When each member of the group without a registered host was first seen
/// so, as one leadership has watched it.
#[derive(Debug, Default)]
struct Boots(HashMap<String, Boot>);

#[derive(Clone, Copy, Debug)]
struct Boot {
    since: Instant,
    stalled: bool,
}

impl Boots {
    /// Counts a group of `target_size` places, whose manager lists
    /// `members`, against the `hosts` registered under its names, so that
    /// each place counts once:
    ///
    /// - a listed member with a host brings that host, live or draining;
    /// - one without a host is booting, within `within` of when this
    ///   leadership first saw it without one, and stalled past it;
    /// - one the group is removing holds no place and brings nothing;
    /// - a host the listing does not name may be one the group has not
    ///   listed yet, or one it has let go: such hosts take the places
    ///   asked for and not listed, as many as there are, the ones with
    ///   least to bring first, and only those bring anything;
    /// - the places left of those are booting.
    ///
    /// Says once when a member stalls, and when a stalled one registers.
    fn count(
        &mut self,
        target_size: u32,
        members: &[Member],
        hosts: &HashMap<String, GroupHost>,
        within: Duration,
        policy: &ScalePolicy,
    ) -> GroupView {
        let now = Instant::now();
        let mut before = std::mem::take(&mut self.0);
        let mut seen = GroupView::default();
        let mut listed = 0u32;
        for member in members {
            if member.leaving {
                continue;
            }
            listed += 1;
            let boot = before.remove(&member.name);
            if let Some(host) = hosts.get(&member.name) {
                if boot.is_some_and(|boot| boot.stalled) {
                    tracing::info!(name = %member.name, "a stalled host registered");
                }
                bring(&mut seen, host, policy);
                continue;
            }
            let mut boot = boot.unwrap_or(Boot {
                since: now,
                stalled: false,
            });
            if now.duration_since(boot.since) < within {
                seen.booting += 1;
            } else {
                if !boot.stalled {
                    tracing::warn!(
                        name = %member.name,
                        ?within,
                        "a host group member has not registered in time; its memory no longer counts as coming"
                    );
                    boot.stalled = true;
                }
                seen.stalled += 1;
            }
            self.0.insert(member.name.clone(), boot);
        }
        let names: HashSet<&str> = members.iter().map(|member| member.name.as_str()).collect();
        let mut unnamed: Vec<&GroupHost> = hosts
            .iter()
            .filter(|(name, _)| !names.contains(name.as_str()))
            .map(|(_, host)| host)
            .collect();
        // Least spare first, so a host the group has let go never makes
        // the group look roomier than one it is yet to list would.
        unnamed.sort_by_key(|host| {
            if host.draining {
                0
            } else {
                host.free_memory_mib
            }
        });
        let mut unlisted = target_size.saturating_sub(listed);
        for host in unnamed {
            if unlisted == 0 {
                break;
            }
            bring(&mut seen, host, policy);
            unlisted -= 1;
        }
        seen.booting += unlisted;
        seen
    }
}

/// Adds what `host` brings to `seen`, its rooms for the largest sandbox
/// by `policy` among it.
fn bring(seen: &mut GroupView, host: &GroupHost, policy: &ScalePolicy) {
    if host.draining {
        seen.draining += 1;
    } else {
        seen.hosts += 1;
        seen.memory_mib += host.memory_mib;
        seen.most_memory_mib = seen.most_memory_mib.max(host.memory_mib);
        seen.free_memory_mib += host.free_memory_mib;
        seen.memory_rooms = seen
            .memory_rooms
            .saturating_add(policy.rooms(host.free_memory_mib, None));
        seen.cpu_millis += host.cpu_millis;
        seen.free_cpu_millis += host.free_cpu_millis;
        seen.most_cpu_millis = seen.most_cpu_millis.max(host.cpu_millis);
        seen.most_rooms = seen
            .most_rooms
            .max(policy.rooms(host.memory_mib, Some(host.cpu_millis)));
        seen.host_cpu_millis = seen.host_cpu_millis.max(host.registered_cpu_millis);
        seen.rooms = seen
            .rooms
            .saturating_add(policy.rooms(host.free_memory_mib, Some(host.free_cpu_millis)));
    }
}

/// The group size that gives `seen` the `usable` hosts the policy asks
/// for: the group holds its draining and stalled places besides, so it
/// grows from its present size by as many as are short, up to `max_hosts`
/// and the `draining` members it lists on top. The maximum bounds the
/// hosts that take sandboxes: a draining host takes none, and may hold its
/// place long while its sandboxes are handed off, so it must not keep the
/// group from growing (#6976). A stalled place still counts, so that
/// members that never register cannot grow the group without bound.
fn grown_size(
    target_size: u32,
    seen: &GroupView,
    usable: u32,
    max_hosts: u32,
    draining: u32,
) -> u32 {
    let short = usable.saturating_sub(seen.hosts + seen.booting);
    target_size
        .saturating_add(short)
        .min(max_hosts.saturating_add(draining))
}

/// How many of the group's `members`, not on their way out, have a
/// registered host among `hosts` that is draining. A draining host the
/// listing does not name (one the group has let go) holds no member's
/// place, so it lifts no maximum.
fn draining_members(members: &[Member], hosts: &HashMap<String, GroupHost>) -> u32 {
    let draining = members
        .iter()
        .filter(|member| !member.leaving)
        .filter(|member| hosts.get(&member.name).is_some_and(|host| host.draining))
        .count();
    u32::try_from(draining).unwrap_or(u32::MAX)
}

/// What one leadership keeps for sizing its group.
pub(crate) struct Sizing<S> {
    service: Arc<Service<S>>,
    boots: Boots,
    shrinker: Shrinker,
    /// The drain or removal under way for the host on its way out: one at
    /// a time, beside the leader's loop, which it never holds up.
    shrinking: Option<tokio::task::JoinHandle<Shrunk>>,
    /// When each member's instance was made, for rotation.
    ages: Ages,
}

impl<S> Drop for Sizing<S> {
    /// A leadership that ends stops its drain or removal: the next
    /// leadership decides afresh.
    fn drop(&mut self) {
        if let Some(task) = self.shrinking.take() {
            task.abort();
        }
    }
}

/// What a drain or removal of a host on its way out came to.
enum Shrunk {
    Drained(String, Result<Drained, String>),
    Removed(String, Result<(), String>),
}

impl<S: Store> Sizing<S> {
    /// Takes in the drain or removal that finished, if one did.
    async fn collect(&mut self) {
        if !self
            .shrinking
            .as_ref()
            .is_some_and(tokio::task::JoinHandle::is_finished)
        {
            return;
        }
        let Some(task) = self.shrinking.take() else {
            return;
        };
        match task.await {
            Ok(Shrunk::Drained(name, drained)) => {
                self.shrinker.drained(&name, Instant::now(), drained);
            }
            Ok(Shrunk::Removed(name, removed)) => self.shrinker.removed(&name, removed),
            Err(error) => tracing::warn!(%error, "a drain or removal of a host stopped"),
        }
    }

    /// Does `step` for the group of `scaling`: a drain or removal starts
    /// beside the loop unless one is under way, which the next due step
    /// asks again for. A take-back waits for the one under way to finish,
    /// so that no removal it started deletes a host taken back. A
    /// replacement grows the group of `target_size` by one, at most to one
    /// past its maximum. Answers whether a host was taken back.
    async fn act(&mut self, scaling: &Scaling, target_size: u32, step: Step) -> bool {
        let busy = self.shrinking.is_some();
        match step {
            Step::Replace(name) => {
                let to = target_size.saturating_add(1);
                if to > scaling.policy.max_hosts.saturating_add(1) {
                    self.shrinker
                        .already_replaced(&name, scaling.policy.max_hosts);
                    return false;
                }
                let grown = scaling
                    .group
                    .resize(to)
                    .await
                    .map_err(|error| format!("{error:#}"));
                self.shrinker.replaced(&name, grown);
            }
            Step::TakeBack(name) if !busy => {
                let taken = if self.shrinker.slow(&name) {
                    self.service.take_back_slow(&name).await
                } else {
                    self.service.undrain(&name).await
                };
                let taken = taken.map(|_| ()).map_err(|error| error.to_string());
                let held = taken.is_ok();
                self.shrinker.taken_back(&name, taken);
                return held;
            }
            Step::Drain(name) if !busy => {
                let service = Arc::clone(&self.service);
                let adopted = !self.shrinker.ours(&name);
                self.shrinking = Some(tokio::spawn(async move {
                    let drained = service
                        .drain_keeping_programs(&name, adopted)
                        .await
                        .map_err(|error| error.to_string());
                    Shrunk::Drained(name, drained)
                }));
            }
            Step::Remove(name) if !busy => {
                let service = Arc::clone(&self.service);
                let group = Arc::clone(&scaling.group);
                let adopted = !self.shrinker.ours(&name);
                self.shrinking = Some(tokio::spawn(async move {
                    // One last pass, right before: a sandbox that came to
                    // it meanwhile keeps it, and one on a host no longer
                    // drained as it should be fails.
                    match service.drain_keeping_programs(&name, adopted).await {
                        Ok(drained) if drained == Drained::default() => {
                            let removed = group
                                .remove(&name)
                                .await
                                .map_err(|error| format!("{error:#}"));
                            Shrunk::Removed(name, removed)
                        }
                        drained => {
                            Shrunk::Drained(name, drained.map_err(|error| error.to_string()))
                        }
                    }
                }));
            }
            Step::Hold | Step::Drain(_) | Step::Remove(_) | Step::TakeBack(_) => {}
        }
        false
    }

    /// The members of the group whose instance is older than
    /// [`Shrinking::rotate_after`] or made from another template than
    /// `template`, the group's own, oldest first, with whether the hosts
    /// the group lists keep what its policy asks for without each, and the
    /// members whose age is not read yet: none without rotation.
    async fn aged(
        &mut self,
        scaling: &Scaling,
        rules: &Shrinking,
        template: Option<&str>,
        members: &[Member],
        hosts: &HashMap<String, GroupHost>,
    ) -> (Vec<Aged>, Vec<String>) {
        let Some(after) = rules.rotate_after else {
            return (Vec::new(), Vec::new());
        };
        self.ages.refresh(&scaling.group, members).await;
        let unread = members
            .iter()
            .filter(|member| !member.leaving && self.ages.made(member).is_none())
            .map(|member| member.name.clone())
            .collect();
        let aged = aged(
            &self.ages,
            crate::service::now_ms(),
            after,
            template,
            members,
            hosts,
            &scaling.policy,
        );
        (aged, unread)
    }
}

/// What reading when each of some instances was made came to, by name.
type AgesRead = Vec<(String, anyhow::Result<Option<Made>>)>;

/// When each member of the group was made, and from which template, as
/// the cloud last said, and when that was read; the reads go beside the
/// leader's loop, which never waits for them.
#[derive(Debug, Default)]
struct Ages {
    /// What the cloud said of each member's instance, by name, and when.
    known: HashMap<String, (Made, Instant)>,
    /// The members whose last read failed, by name, and when: not read
    /// again before [`AGE_RETRY`].
    failed: HashMap<String, Instant>,
    /// The reads under way, if any.
    reading: Option<tokio::task::JoinHandle<AgesRead>>,
}

impl Drop for Ages {
    fn drop(&mut self) {
        if let Some(task) = self.reading.take() {
            task.abort();
        }
    }
}

impl Ages {
    /// Takes in the reads that finished, forgets what no longer holds for
    /// `members` ([`Ages::forget`]), and starts reading those
    /// [`Ages::due`], unless reads are under way: at most [`AGE_READS`] at
    /// once, in a task of their own, so that a slow cloud holds up nothing
    /// the leader watches.
    async fn refresh(&mut self, group: &Arc<GcpGroup>, members: &[Member]) {
        if self
            .reading
            .as_ref()
            .is_some_and(tokio::task::JoinHandle::is_finished)
            && let Some(task) = self.reading.take()
        {
            match task.await {
                Ok(read) => self.take_in(read, Instant::now()),
                Err(error) => {
                    tracing::warn!(%error, "reading when hosts' instances were made stopped");
                }
            }
        }
        self.forget(members);
        if self.reading.is_some() {
            return;
        }
        let due = self.due(members, Instant::now());
        if due.is_empty() {
            return;
        }
        let group = Arc::clone(group);
        self.reading = Some(tokio::spawn(async move {
            use futures::StreamExt as _;
            futures::stream::iter(due)
                .map(|name| {
                    let group = Arc::clone(&group);
                    async move {
                        let made = group.made(&name).await;
                        (name, made)
                    }
                })
                .buffer_unordered(AGE_READS)
                .collect()
                .await
        }));
    }

    /// Takes in what reads came to at `now`: one that failed, or found no
    /// instance, is read again only after [`AGE_RETRY`], keeping what was
    /// read before, if anything.
    fn take_in(&mut self, read: AgesRead, now: Instant) {
        for (name, made) in read {
            match made {
                Ok(Some(made)) => {
                    self.failed.remove(&name);
                    self.known.insert(name, (made, now));
                }
                Ok(None) => {
                    self.failed.insert(name, now);
                }
                Err(error) => {
                    tracing::warn!(%error, %name, "reading when a host's instance was made failed");
                    self.failed.insert(name, now);
                }
            }
        }
    }

    /// Forgets what was read of each instance that is no longer one of
    /// `members`, that the group is removing or doing something to (such
    /// as recreating it), or that the group lists under another id: an
    /// instance the group makes again keeps its name, not its age.
    fn forget(&mut self, members: &[Member]) {
        self.known.retain(|name, (made, _)| {
            members
                .iter()
                .any(|member| member.name == *name && member.idle && same(member, made))
        });
        self.failed.retain(|name, _| {
            members
                .iter()
                .any(|member| member.name == *name && !member.leaving)
        });
    }

    /// The members due to be read at `now`: those the group is doing
    /// nothing to, not read within [`AGE_AGAIN`], nor failed within
    /// [`AGE_RETRY`].
    fn due(&self, members: &[Member], now: Instant) -> Vec<String> {
        members
            .iter()
            .filter(|member| member.idle && !member.leaving)
            .filter(|member| {
                self.known
                    .get(&member.name)
                    .is_none_or(|(_, read)| now.duration_since(*read) >= AGE_AGAIN)
            })
            .filter(|member| {
                self.failed
                    .get(&member.name)
                    .is_none_or(|failed| now.duration_since(*failed) >= AGE_RETRY)
            })
            .map(|member| member.name.clone())
            .collect()
    }

    /// What was read of `member`'s instance, if it is the instance listed.
    fn made(&self, member: &Member) -> Option<&Made> {
        self.known
            .get(&member.name)
            .map(|(made, _)| made)
            .filter(|made| same(member, made))
    }
}

/// Whether `made` was read of the instance `member` lists, as far as
/// their ids tell.
fn same(member: &Member, made: &Made) -> bool {
    member.id.is_none() || made.id.is_none() || member.id == made.id
}

/// The members of the group with a registered host whose instance, by
/// `ages`, is at least `after` old at `now_ms`, or was made from another
/// template than `template` (the group's, when it names one, as after a
/// new bundle or boot image), oldest first (then by name), each with
/// whether the group keeps what `policy` asks for without it: what
/// [`without`] it leaves of the hosts the group lists would not grow the
/// group, were the group free to grow past its maximum (a group at its
/// maximum that would be short without the host cannot spare it). Only
/// listed hosts count: a registration the listing does not name may be a
/// host the group has let go, so it never makes a host look spare. A
/// draining host is listed too, so that a drain a leader before began goes
/// on as a rotation. Those of an older template come first.
fn aged(
    ages: &Ages,
    now_ms: u64,
    after: Duration,
    template: Option<&str>,
    members: &[Member],
    hosts: &HashMap<String, GroupHost>,
    policy: &ScalePolicy,
) -> Vec<Aged> {
    let seen = listed(members, hosts, policy);
    // Whether the group would be short, however far past its maximum.
    let uncapped = ScalePolicy {
        max_hosts: u32::MAX,
        ..*policy
    };
    let mut listed: Vec<Aged> = members
        .iter()
        .filter(|member| !member.leaving)
        .filter_map(|member| {
            let host = hosts.get(&member.name)?;
            let made = ages.made(member)?;
            let age = Duration::from_millis(now_ms.saturating_sub(made.at_ms));
            let stale = template
                .zip(made.template.as_deref())
                .is_some_and(|(group, made)| template_name(group) != template_name(made));
            (age >= after || stale).then(|| Aged {
                name: member.name.clone(),
                age,
                stale,
                spare_without: host.draining
                    || !matches!(
                        uncapped.decide(&without(&seen, host, policy)),
                        ScaleDecision::Grow { .. }
                    ),
            })
        })
        .collect();
    listed.sort_by(|a, b| {
        b.stale
            .cmp(&a.stale)
            .then_with(|| b.age.cmp(&a.age))
            .then_with(|| a.name.cmp(&b.name))
    });
    listed
}

/// What the hosts the group lists, `members` not leaving, bring of
/// `hosts`: live or draining; one not registered yet brings nothing.
fn listed(
    members: &[Member],
    hosts: &HashMap<String, GroupHost>,
    policy: &ScalePolicy,
) -> GroupView {
    let mut seen = GroupView::default();
    for host in members
        .iter()
        .filter(|member| !member.leaving)
        .filter_map(|member| hosts.get(&member.name))
    {
        bring(&mut seen, host, policy);
    }
    seen
}

/// What the group `seen` has without live host `host`, as if it drained:
/// the host's place is draining, and all of its memory and processor time
/// is gone from what the others have free, as if every sandbox it holds
/// moved to them, so a rotation counts its cost in full.
fn without(seen: &GroupView, host: &GroupHost, policy: &ScalePolicy) -> GroupView {
    let mut less = *seen;
    less.hosts = less.hosts.saturating_sub(1);
    less.draining = less.draining.saturating_add(1);
    less.memory_mib = less.memory_mib.saturating_sub(host.memory_mib);
    less.free_memory_mib = less.free_memory_mib.saturating_sub(host.memory_mib);
    less.memory_rooms = less
        .memory_rooms
        .saturating_sub(policy.rooms(host.memory_mib, None));
    less.cpu_millis = less.cpu_millis.saturating_sub(host.cpu_millis);
    less.free_cpu_millis = less.free_cpu_millis.saturating_sub(host.cpu_millis);
    less.rooms = less
        .rooms
        .saturating_sub(policy.rooms(host.memory_mib, Some(host.cpu_millis)));
    less
}

/// Sizes the group once: grows it if its spare memory would run short,
/// shrinks it by itself one host at a time with [`Scaling::shrinking`],
/// and starts its stopped members whose hosts are gone. A member without
/// a host counts as booting for [`Scaling::boot_within`]; one stalled past
/// that keeps its place in the group but brings nothing, so the group
/// grows past it. Answers its instances' name prefix and how it looked.
async fn scale<S: Store>(
    scaling: &Scaling,
    view: &View,
    sizing: &mut Sizing<S>,
) -> anyhow::Result<(String, GroupSeen)> {
    let described = scaling.group.describe().await?;
    let prefix = format!("{}-", described.base_instance_name);
    let members = scaling.group.members().await?;
    let hosts = view.group(|name| name.starts_with(&prefix));
    start_stopped(scaling, &hosts, &members).await;
    let seen = sizing.boots.count(
        described.target_size,
        &members,
        &hosts,
        scaling.boot_within,
        &scaling.policy,
    );
    let mut decision = scaling.policy.decide(&seen);
    if let Some(shrinking) = &scaling.shrinking {
        sizing.collect().await;
        let (aged, unread) = sizing
            .aged(
                scaling,
                shrinking,
                described.instance_template.as_deref(),
                &members,
                &hosts,
            )
            .await;
        let step = sizing.shrinker.plan(
            shrinking,
            &GroupLook {
                now: Instant::now(),
                now_ms: crate::service::now_ms(),
                decision,
                members: &members,
                hosts: &hosts,
                min_hosts: scaling.policy.min_hosts,
                aged: &aged,
                unread: &unread,
                coming: seen.booting.saturating_add(seen.stalled),
            },
        );
        if sizing.act(scaling, described.target_size, step).await {
            // The host taken back counts again at the next look, which
            // grows the group if that is still short.
            decision = ScaleDecision::Hold;
        }
    }
    match decision {
        ScaleDecision::Grow { to } => {
            let draining = draining_members(&members, &hosts);
            let to = grown_size(
                described.target_size,
                &seen,
                to,
                scaling.policy.max_hosts,
                draining,
            );
            // A removal finishing beside this look leaves the target it
            // read one too high, so this asks for one host fewer than it
            // means; the next look grows by the rest.
            if to > described.target_size {
                tracing::info!(
                    from = described.target_size,
                    to,
                    draining = seen.draining,
                    draining_allowance = draining,
                    stalled = seen.stalled,
                    free_mib = seen.free_memory_mib,
                    "growing the host group"
                );
                scaling.group.resize(to).await?;
            }
        }
        ScaleDecision::Shrink if scaling.shrinking.is_none() => {
            tracing::info!(
                "the host group has more spare than it needs; drain a host to shrink it"
            );
        }
        ScaleDecision::Shrink | ScaleDecision::Hold => {}
    }
    let seen = GroupSeen {
        view: seen,
        size: described.target_size,
        max: scaling.policy.max_hosts,
        shrink: scaling
            .shrinking
            .is_some()
            .then(|| sizing.shrinker.seen(Instant::now())),
        leaving: leaving(&members, &hosts),
        every: scaling.every,
    };
    Ok((prefix, seen))
}

/// The names of the group's registered `hosts` whose instance `members`
/// lists as being deleted or abandoned, or does not list at all: hosts on
/// their way out of the group, whose renewals stopping is no sign of a
/// host cut off once they are drained and own no sandbox.
fn leaving(members: &[Member], hosts: &HashMap<String, GroupHost>) -> BTreeSet<String> {
    hosts
        .keys()
        .filter(|name| {
            !members
                .iter()
                .any(|member| member.name == **name && !member.leaving)
        })
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests;
