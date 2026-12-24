//! What the service does for its callers: create, wake, connect, move and
//! delete sandboxes, by the fleet's rules
//! ([ADR 18](../../../docs/adr/0018-the-control-service-leases-and-fences.md)).
//!
//! Every decision about ownership is `compute_fleet`'s; this module reads
//! the store, sends requests to hosts and writes back what the rules say,
//! each write conditional on the row's version. A write that loses to
//! another replica's decides again from the row as it is then.

mod capacity;
mod grow;
mod holds;
mod images;
mod moves;
mod places;
mod reach;
mod requests;
mod templates;

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use compute_fleet::{
    Demand, HostId, LeaseTerms, Next, Offers, Op, Outcome, OwnerEpoch, Ownership, Prefer,
    SandboxId, answered,
};
use compute_protocol::host::{ErrorCode, Id, ImageId, Reply, Request, SandboxConfig, SleepConfig};
use compute_storage::store::ChunkStore;

use crate::hosts::{Answered, Hosts};
use crate::link::Links;
use crate::store::{SandboxRow, Spec, Store, StoreError, Write, replace};
use crate::view::{Target, Unplaced, View, shape_key};

pub use holds::Depth;
pub use moves::{Drained, Leaving, Resize, leaving};
pub use reach::Reached;
pub use requests::request_digest;
pub use templates::{COLLECT_EVERY, TEMPLATE_PREFIX, UNUSED_FOR};

#[derive(Clone, Copy, Debug)]
pub(crate) enum CreateGuard<'a> {
    Unconditional,
    Request(&'a str),
    Lifecycle,
}

/// How a fleet sandbox sleeps when its create says nothing: the
/// recommended ladder, which keeps its memory in host RAM alone (ADR 36),
/// with a checkpoint after every ten minutes it runs,
/// counted from when the last one reached the store. That is a scheduling
/// target, not a bound on loss: losing its host costs a sandbox what it did
/// since the capture of its newest published copy, which its status reports
/// as `backed_up_ms` (ADR 18). A host whose files share no extents takes no
/// checkpoints, and says so.
pub const DEFAULT_SLEEP: SleepConfig = SleepConfig {
    checkpoint_every_ms: Some(10 * 60 * 1000),
    ..SleepConfig::RECOMMENDED
};

/// How long a host may take to answer a create. A host without the image
/// a create names fetches it from the store first (ADR 19), however long
/// that takes for a large image, and answers once the VM is up; booting
/// itself takes seconds. A host that restarts or goes away meanwhile ends
/// the call sooner. The E2B layer gives a create ten minutes after placement
/// ([`crate::e2b::lifecycle::CREATE_WITHIN_MS`]), so this leaves the
/// guest's init a minute.
pub(crate) const CREATE_WAIT: Duration = Duration::from_secs(9 * 60);
/// How long a host may take to answer a remove.
const REMOVE_WAIT: Duration = Duration::from_secs(60);

/// Why a request failed.
#[derive(Debug, thiserror::Error)]
pub enum Failure {
    #[error("no such sandbox")]
    NotFound,
    #[error("{0}")]
    Invalid(String),
    #[error("no host can take it now")]
    NoCapacity,
    #[error("busy: {0}")]
    Busy(String),
    /// What a create of something named asked for exists already.
    #[error("{0}")]
    Exists(String),
    /// A create's request id was used before for another create.
    #[error("request {0} was used for another create")]
    Mismatch(String),
    /// A create's request id made a sandbox that was deleted since.
    #[error("request {0} made a sandbox that was deleted since")]
    Gone(String),
    #[error("unavailable for now: {0}")]
    Unavailable(String),
    /// A host was asked and did not answer, so the request may or may not
    /// have happened.
    #[error("sandbox {id}: {why}; it may or may not have happened, so look again")]
    Unknown { id: Id, why: String },
    #[error("the host: {0}")]
    Host(String),
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error("the archive store: {0}")]
    Archive(String),
}

impl Failure {
    /// This failure to reach a sandbox, as a create that already made it
    /// answers it. "No capacity" from a create means it made nothing, so
    /// its caller may go on to make another; this one exists.
    #[must_use]
    pub(crate) fn of_a_made_sandbox(self) -> Self {
        match self {
            Self::NoCapacity => {
                Self::Unavailable("it was made, but no host has room to wake it now".into())
            }
            other => other,
        }
    }
}

/// What a host's error answer means to a caller.
fn host_failure(answered: &Answered) -> Failure {
    match &answered.answer.reply {
        Reply::Error { message, code } => match code {
            ErrorCode::Busy => Failure::Busy(message.clone()),
            ErrorCode::Invalid => Failure::Invalid(message.clone()),
            ErrorCode::NotFound | ErrorCode::Removed => Failure::NotFound,
            ErrorCode::HostFull => Failure::NoCapacity,
            ErrorCode::Unavailable | ErrorCode::Expired | ErrorCode::Stale => {
                Failure::Unavailable(message.clone())
            }
            _ => Failure::Host(message.clone()),
        },
        other => Failure::Host(format!("unexpected answer {other:?}")),
    }
}

/// What placing nothing means to a caller: a fleet without room, or a
/// replica that cannot read its hosts and so cannot tell.
fn unplaced(unplaced: Unplaced) -> Failure {
    match unplaced {
        Unplaced::NoRoom => Failure::NoCapacity,
        Unplaced::Blind(None) => {
            Failure::Unavailable("this replica has not read its hosts from the store yet".into())
        }
        Unplaced::Blind(Some(since)) => Failure::Unavailable(format!(
            "this replica has not read its hosts from the store for {} s",
            since.as_secs()
        )),
        Unplaced::Unoffered(name) => {
            Failure::Unavailable(format!("no host offers {name:?}, which it asks to reach"))
        }
    }
}

/// How the service runs.
#[derive(Clone, Debug)]
pub struct Settings {
    /// Placement may have to wait for a new VM in an elastic fleet.
    pub capacity_wait: Option<Duration>,
    pub capacity_group: Option<(Arc<dyn crate::group::HostGroup>, u64)>,
    /// A future elastic host reserves the full guest on huge pages.
    pub scale_huge_pages: bool,
    /// Zero for a legacy deployment that learns these from registrations.
    pub scale_host_cpu_millis: u64,
    pub scale_host_disk_mib: u64,
    /// The lease terms hosts are told.
    pub terms: LeaseTerms,
    /// Disk in MiB each sandbox is booked for where it is placed, or the
    /// disk it asks for if that is longer.
    pub disk_mib: u64,
    /// How long a wake or connect may take in all.
    pub wake_within: Duration,
    /// How long a create waits for the image it names while the release's
    /// image of that name is built for the first time, as in a new fleet,
    /// before it is answered unavailable for now (tried again).
    pub build_within: Duration,
    /// The image a create that names none starts from.
    pub image: String,
    /// How a sandbox whose create says nothing sleeps.
    pub sleep: SleepConfig,
    /// The images creates may name, by the fleet's names for them: the id
    /// of each stored image (ADR 19), which hosts fetch by it, or `None`
    /// for the hosts' own base image. The default image is always known,
    /// as the base image unless named here. Images built for a release
    /// ([`crate::images`]) join it as they are built.
    pub images: crate::images::Images,
    /// The agent link's keys and each team's gateway, if sandboxes may run
    /// Opengeni's agent.
    pub links: Option<Arc<Links>>,
    /// How long the leader waits for a host whose renewals stopped while
    /// it holds sandboxes, counted from its last renewal, before giving up
    /// on it: giving up costs them their running programs and what they
    /// wrote since their last archive, while a host cut off only by the
    /// network keeps them, frozen, and runs them on once it renews again.
    /// One that holds none, or whose instance its group finds stopped or
    /// gone, is given up on as soon as its lease allows. Never shorter
    /// than the lease's term and margin, which keep it safe.
    pub give_up_after: Duration,
    /// What each team's sandboxes may ask to reach of what hosts offer
    /// ([`SandboxConfig::reach`]), by team: a team not here may ask for
    /// none.
    pub reach: BTreeMap<String, BTreeSet<String>>,
}

impl Settings {
    pub(crate) fn with_group(mut self, scaling: Option<&crate::leader::Scaling>) -> Self {
        if self.capacity_wait.is_some() {
            self.capacity_group = scaling.map(|s| (s.group.clone(), s.policy.host_memory_mib));
        }
        self
    }
    /// The image the fleet calls `name`: `Some(None)` for the hosts' base
    /// image, `None` for no image it knows.
    #[must_use]
    pub fn image_named(&self, name: &str) -> Option<Option<ImageId>> {
        match self.images.get(name) {
            Some(image) => Some(image),
            None => (name == self.image).then_some(None),
        }
    }

    /// Refuses `team` a sandbox that reaches `reach`, unless it may reach
    /// every one.
    ///
    /// # Errors
    ///
    /// The first it may not reach.
    pub fn may_reach(&self, team: &str, reach: &[String]) -> Result<(), Failure> {
        let granted = self.reach.get(team);
        match reach
            .iter()
            .find(|name| !granted.is_some_and(|granted| granted.contains(*name)))
        {
            Some(name) => Err(Failure::Invalid(format!(
                "this team's sandboxes may not reach {name:?}"
            ))),
            None => Ok(()),
        }
    }

    /// Every offer `team`'s sandboxes may reach, in name order: what the
    /// E2B front door's creates ask for, as E2B's API has no way to name
    /// one.
    #[must_use]
    pub fn reach_of(&self, team: &str) -> Vec<String> {
        self.reach
            .get(team)
            .map(|granted| granted.iter().cloned().collect())
            .unwrap_or_default()
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            terms: LeaseTerms::RECOMMENDED,
            disk_mib: 1024,
            wake_within: Duration::from_secs(60),
            capacity_wait: None,
            capacity_group: None,
            scale_huge_pages: true,
            scale_host_cpu_millis: 0,
            scale_host_disk_mib: 0,
            build_within: Duration::from_secs(90),
            image: "base".into(),
            sleep: DEFAULT_SLEEP,
            images: crate::images::Images::default(),
            links: None,
            give_up_after: Duration::from_secs(120),
            reach: BTreeMap::new(),
        }
    }
}

/// A request about one sandbox, as the rules know it: what, to which host,
/// under which owner epoch.
#[derive(Clone, Copy, Debug)]
struct Asked {
    op: Op,
    host: HostId,
    epoch: OwnerEpoch,
}

/// The control service.
#[derive(Debug)]
pub struct Service<S> {
    store: Arc<S>,
    view: Arc<View>,
    hosts: Hosts,
    archive: Option<ChunkStore>,
    settings: Settings,
    signalled: capacity::Signals,
    group_prefix: tokio::sync::OnceCell<String>,
    /// Whose turn it is to place each sandbox nobody owns, on this
    /// replica ([`Service::turn`]).
    turns: std::sync::Mutex<HashMap<Id, std::sync::Weak<reach::Turn>>>,
    /// The last adopt of each sandbox this replica saw a host refuse as
    /// full: that host holds nothing of it under that owner epoch, for
    /// good ([`Service::held_nothing`]).
    refused_adopts: std::sync::Mutex<HashMap<Id, (HostId, OwnerEpoch)>>,
}

/// The wall-clock time in milliseconds since the Unix epoch.
pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}

/// A new sandbox id: the time in milliseconds, then random bits, laid out
/// as a version 7 UUID, so ids sort by when they were made.
///
/// # Errors
///
/// When the system's random numbers cannot be read.
pub fn new_id() -> Result<Id, Failure> {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|error| Failure::Host(error.to_string()))?;
    let random = u128::from_le_bytes(random);
    let millis = u128::from(now_ms() & ((1 << 48) - 1));
    let value = (millis << 80)
        | (0x7 << 76)
        | (random & (((1 << 12) - 1) << 64))
        | (0b10 << 62)
        | (random & ((1 << 62) - 1));
    Ok(Id(SandboxId(value)))
}

impl<S: Store> Service<S> {
    /// A service over `store`, placing with `view`, calling hosts through
    /// `hosts`, and reading archive pointers in `archive` if the fleet
    /// archives to object storage.
    #[must_use]
    pub fn new(
        store: Arc<S>,
        view: Arc<View>,
        hosts: Hosts,
        archive: Option<ChunkStore>,
        settings: Settings,
    ) -> Self {
        Self {
            store,
            view,
            hosts,
            archive,
            settings,
            signalled: capacity::Signals::default(),
            group_prefix: tokio::sync::OnceCell::new(),
            turns: std::sync::Mutex::new(HashMap::new()),
            refused_adopts: std::sync::Mutex::new(HashMap::new()),
        }
    }

    /// The store it runs on.
    #[must_use]
    pub fn store(&self) -> &Arc<S> {
        &self.store
    }

    /// Its view of the hosts.
    #[must_use]
    pub fn view(&self) -> &Arc<View> {
        &self.view
    }

    /// How it runs.
    #[must_use]
    pub fn settings(&self) -> &Settings {
        &self.settings
    }

    /// What a sandbox of `config` asks of the host it is placed on, but
    /// for what it reaches, which is numbered as it is placed
    /// ([`Service::place`]).
    fn demand(&self, config: &SandboxConfig, prefer: Prefer) -> Demand {
        Demand {
            memory_mib: u64::from(config.memory_request()),
            memory_max_mib: u64::from(config.memory_mib),
            cpu_millis: u64::from(config.cpu_request()),
            vcpus: u64::from(config.vcpus),
            disk_mib: self
                .settings
                .disk_mib
                .max(config.disk_mib.map_or(0, u64::from)),
            reach: Offers::NONE,
            prefer,
        }
    }

    /// The config `target` is sent for `row`'s sandbox, which it holds
    /// under the row's owner epoch: the spec's, and for a sandbox that runs
    /// Opengeni's agent, the ticket for that host and epoch.
    pub(crate) fn sent_config(&self, row: &SandboxRow, target: &Target) -> SandboxConfig {
        let mut config = row.spec.config.clone();
        if let Some(agent) = &row.spec.agent {
            config.link = self.settings.links.as_ref().and_then(|links| {
                links.ticket(
                    &row.team,
                    &row.id.to_string(),
                    &target.name,
                    row.ownership.epoch.0,
                    agent,
                )
            });
            if config.link.is_none() {
                tracing::warn!(
                    sandbox = %row.id,
                    team = %row.team,
                    "the sandbox runs an agent but its team has no agent link now"
                );
            }
        }
        config
    }

    /// Places `demand`, reaching the offers named `reach`, on a host not
    /// in `exclude`.
    fn place(
        &self,
        demand: &Demand,
        reach: &[String],
        exclude: &HashSet<HostId>,
    ) -> Result<Target, Failure> {
        let placement = self.view.place(demand, reach, exclude).map_err(|why| {
            if matches!(why, Unplaced::Unoffered(_))
                && self.settings.capacity_wait.is_some()
                && self
                    .group_prefix
                    .get()
                    .is_none_or(|prefix| !self.view.has_live_host(prefix))
            {
                Failure::NoCapacity
            } else {
                unplaced(why)
            }
        })?;
        self.view.target(placement.host).ok_or(Failure::NoCapacity)
    }

    async fn place_create(
        &self,
        demand: &Demand,
        row: &SandboxRow,
        exclude: &HashSet<HostId>,
        until: Option<tokio::time::Instant>,
        refused: Option<&Answered>,
    ) -> Result<Target, Failure> {
        // A placement race on a newly booted host can leave a caller
        // with only outright refusals. Keep its request and epoch; other
        // failures are not evidence that more capacity could help.
        let wait = refused.is_none_or(|r| r.code() == Some(ErrorCode::HostFull));
        let mut pending = None;
        loop {
            match (self.place(demand, &row.spec.config.reach, exclude), until) {
                (Err(Failure::NoCapacity), Some(end)) if wait => {
                    let now = tokio::time::Instant::now();
                    if now >= end {
                        self.clear_capacity(row.id, end).await;
                        return Err(Failure::NoCapacity);
                    }
                    // Recheck local placement without restarting a slow
                    // provider call, and never sleep past the same deadline.
                    let next = (now + Duration::from_secs(1)).min(end);
                    let signal = pending.get_or_insert_with(|| {
                        Box::pin(self.signal_capacity(row.id, demand, &row.spec.config.reach))
                    });
                    match tokio::time::timeout_at(next, signal).await {
                        Err(_) => continue,
                        Ok(Ok(false)) => return Err(Failure::NoCapacity),
                        Ok(Err(error)) => {
                            tracing::warn!(%error, "retrying placement without elastic capacity");
                        }
                        Ok(Ok(true)) => {}
                    }
                    pending = None;
                    tokio::time::sleep_until(next).await;
                }
                (result, budget) => {
                    if let Some(end) = budget {
                        self.clear_capacity(row.id, end).await;
                    }
                    return result;
                }
            }
        }
    }

    /// Whether object storage holds an archive of `id`.
    async fn archived(&self, id: Id) -> Result<bool, Failure> {
        let Some(archive) = &self.archive else {
            return Ok(false);
        };
        archive
            .get_owned_pointer(&id.to_string())
            .await
            .map(|pointer| pointer.is_some())
            .map_err(|error| Failure::Archive(error.to_string()))
    }

    /// Applies the rules to `reply`, the answer to `asked`, against the
    /// sandbox's row as it is now, and writes the row if they change it.
    /// Returns what follows and the row as written, or `None` if the
    /// sandbox no longer exists.
    ///
    /// An adopt its host refused outright leaves the sandbox without an
    /// owner again, under a new epoch, in the same write that records the
    /// answer: that host holds nothing of it and never will under that
    /// epoch, so whatever the caller does next (another host, or giving up
    /// as a move to a full host does), the row never names an owner that
    /// never took it.
    async fn settle(
        &self,
        id: Id,
        asked: Asked,
        reply: &Answered,
    ) -> Result<(Next, Option<SandboxRow>), Failure> {
        let outcome = reply.outcome();
        let archived = if asked.op == Op::Wake && outcome == Outcome::NotFound {
            self.archived(id).await?
        } else {
            false
        };
        loop {
            let Some(mut row) = self.store.sandbox(id).await? else {
                return Ok((Next::Nothing, None));
            };
            let before = (row.ownership, row.sends);
            let next = answered(
                &mut row.sends,
                self.settings.terms,
                (asked.op, asked.host, asked.epoch),
                outcome,
                reply.at(),
                row.ownership,
                archived,
            );
            match next {
                Next::AdoptHere(change) => {
                    // The adopt that follows goes out under the new epoch.
                    let stamp = self
                        .view
                        .target(asked.host)
                        .map_or(reply.at().seq, |target| target.seq);
                    row.ownership = change.set;
                    row.sends.send(change.set.epoch, stamp);
                }
                Next::Clear(change) => row.ownership = change.set,
                Next::PlaceElsewhere if asked.op == Op::Adopt => {
                    row.ownership = row.ownership.clear().set;
                }
                // It exists nowhere: its row goes, unless written meanwhile.
                Next::Forget => {
                    if self.store.delete(id, row.version).await? {
                        tracing::info!(
                            sandbox = %id,
                            host = asked.host.0,
                            "forgot a sandbox its host never held and nothing archived"
                        );
                        return Ok((next, None));
                    }
                    continue;
                }
                Next::Nothing | Next::PlaceElsewhere => {}
            }
            if (row.ownership, row.sends) == before {
                return Ok((next, Some(row)));
            }
            match replace(&*self.store, &mut row).await? {
                Write::Done => return Ok((next, Some(row))),
                // Its owner, which answered, was given up on since: the
                // sandbox waits for it, and the answer changes nothing.
                Write::OwnerLost => {
                    return Ok((Next::Nothing, self.store.sandbox(id).await?));
                }
                // Written meanwhile: the rules run again on the row as it
                // is. (Only an insert finds its template gone.)
                Write::Conflict | Write::TemplateGone => {}
            }
        }
    }

    /// Creates a sandbox for `team`: places it, records it with its first
    /// owner, and has that host create it, trying another host when one
    /// refuses.
    pub async fn create(
        &self,
        team: &str,
        spec: Spec,
        metadata: BTreeMap<String, String>,
    ) -> Result<SandboxRow, Failure> {
        self.create_as(new_id()?, team, spec, metadata).await
    }

    /// Creates a sandbox for `team` as [`Self::create`] does, under `id`
    /// (from [`new_id`]), for a caller that records the id first.
    pub async fn create_as(
        &self,
        id: Id,
        team: &str,
        spec: Spec,
        metadata: BTreeMap<String, String>,
    ) -> Result<SandboxRow, Failure> {
        self.create_for(id, team, spec, metadata, CreateGuard::Unconditional)
            .await
    }

    /// As [`Self::create_as`], for `team`'s create request `request` when
    /// given: its row is inserted only while that request is not retired.
    pub(crate) async fn create_for(
        &self,
        id: Id,
        team: &str,
        spec: Spec,
        metadata: BTreeMap<String, String>,
        request: CreateGuard<'_>,
    ) -> Result<SandboxRow, Failure> {
        let (mut row, demand) = self.new_row(id, team, spec, metadata).await?;
        let id = row.id;
        let mut exclude = HashSet::new();
        let mut inserted = false;
        // The last refusal of a host that holds nothing of it.
        let mut refused: Option<Answered> = None;
        let until = self
            .settings
            .capacity_wait
            .map(|wait| tokio::time::Instant::now() + wait);
        // A refusal holds nothing. A booting host can register before its
        // base image is ready: let the view expire HostFull during a wait.
        loop {
            let target = match self
                .place_create(&demand, &row, &exclude, until, refused.as_ref())
                .await
            {
                Ok(target) => target,
                Err(failure) => {
                    self.forget_if_refused(&row, refused.as_ref()).await?;
                    return Err(failure);
                }
            };
            row.ownership = if inserted {
                // The host before it refused outright and holds nothing.
                row.ownership.give(target.host).set
            } else {
                Ownership::created(target.host)
            };
            row.sends.send(row.ownership.epoch, target.seq);
            row.class = Some(target.class.clone());
            let written = if inserted {
                replace(&*self.store, &mut row).await?
            } else {
                self.insert(&row, request).await?
            };
            match written {
                Write::Done => inserted = true,
                // Given up on since it was placed: place it elsewhere,
                // from the row as stored.
                Write::OwnerLost => {
                    exclude.insert(target.host);
                    if inserted {
                        row = self.store.sandbox(id).await?.ok_or(Failure::NotFound)?;
                    } else {
                        row.sends = compute_fleet::Sends::default();
                    }
                    continue;
                }
                Write::Conflict => {
                    return Err(Failure::Unknown {
                        id,
                        why: "it changed while being created".into(),
                    });
                }
                // Deleted since the create found it: its image may be
                // forgotten. Only an insert, which holds nothing yet.
                Write::TemplateGone => {
                    return Err(Failure::Invalid(format!(
                        "no such template: {}",
                        row.spec.image
                    )));
                }
            }
            let asked = Asked {
                op: Op::Create,
                host: target.host,
                epoch: row.ownership.epoch,
            };
            let request = Request::Create {
                id,
                config: self.sent_config(&row, &target),
            };
            let answered = self
                .hosts
                .call(&target, Some(asked.epoch), &request, CREATE_WAIT)
                .await
                .map_err(|error| Failure::Unknown {
                    id,
                    why: error.to_string(),
                })?;
            let (next, now) = self.settle(id, asked, &answered).await?;
            row = now.ok_or(Failure::NotFound)?;
            match next {
                _ if answered.outcome() == Outcome::Done => return Ok(row),
                Next::PlaceElsewhere => {
                    // Not asked again for a create like it until what it
                    // reports could have changed.
                    if answered.code() == Some(ErrorCode::HostFull) {
                        self.view
                            .refused_create(target.host, demand, &answered.answer.reply);
                    }
                    if answered.code() != Some(ErrorCode::HostFull)
                        || until.is_none_or(|end| tokio::time::Instant::now() >= end)
                    {
                        exclude.insert(target.host);
                    }
                    refused = Some(answered);
                }
                _ => {
                    self.forget_if_refused(&row, Some(&answered)).await?;
                    return Err(host_failure(&answered));
                }
            }
        }
    }

    /// A new sandbox's row, not yet placed, and what it asks of a host.
    async fn new_row(
        &self,
        id: Id,
        team: &str,
        mut spec: Spec,
        metadata: BTreeMap<String, String>,
    ) -> Result<(SandboxRow, Demand), Failure> {
        spec.config.validate().map_err(Failure::Invalid)?;
        // What hosts offer to reach is the operator's to give, per team.
        self.settings.may_reach(team, &spec.config.reach)?;
        // Only the service names a link, per host and owner epoch.
        spec.config.link = None;
        if let Some(agent) = &spec.agent {
            agent.validate().map_err(Failure::Invalid)?;
            let linked = self
                .settings
                .links
                .as_ref()
                .is_some_and(|links| links.gateway(team).is_some());
            if !linked {
                return Err(Failure::Invalid(
                    "a sandbox that runs an agent needs its team to have an agent link".into(),
                ));
            }
        }
        // The host boots the image the config names, fetching it by id;
        // a name the fleet does not know never boots something else.
        spec.config.image = self.image_of(team, &mut spec).await?;
        let shape = shape_key(
            &spec.image,
            u32::from(spec.config.vcpus),
            spec.config.memory_mib,
        );
        let demand = self.demand(&spec.config, Prefer::ReadyClone(shape));
        let row = SandboxRow {
            id,
            team: team.to_owned(),
            spec,
            metadata,
            ownership: Ownership::created(HostId(0)),
            sends: compute_fleet::Sends::default(),
            class: None,
            created_ms: now_ms(),
            lost: None,
            version: 0,
        };
        Ok((row, demand))
    }

    /// Inserts `row`, for create request `request` when given: refused as
    /// gone when that request's sandbox was made and deleted meanwhile.
    async fn insert(&self, row: &SandboxRow, request: CreateGuard<'_>) -> Result<Write, Failure> {
        match request {
            CreateGuard::Unconditional => Ok(self.store.insert(row).await?),
            CreateGuard::Lifecycle => self
                .store
                .insert_creating(row)
                .await?
                .ok_or(Failure::NotFound),
            CreateGuard::Request(request) => self
                .store
                .insert_requested(row, request)
                .await?
                .ok_or_else(|| Failure::Gone(request.to_owned())),
        }
    }

    /// Deletes the row of a sandbox whose create its owner refused
    /// outright: that host holds nothing of it, and no other create was
    /// sent under its epoch.
    async fn forget_if_refused(
        &self,
        row: &SandboxRow,
        answered: Option<&Answered>,
    ) -> Result<(), Failure> {
        let Some(answered) = answered else {
            return Ok(());
        };
        if answered.outcome() == Outcome::Refused && row.sends.unanswered.is_none() {
            self.store.delete(row.id, row.version).await?;
        }
        Ok(())
    }

    /// A team's sandbox.
    pub async fn get(&self, team: &str, id: Id) -> Result<SandboxRow, Failure> {
        self.store
            .sandbox(id)
            .await?
            .filter(|row| row.team == team)
            .ok_or(Failure::NotFound)
    }

    /// A team's sandboxes whose metadata holds every pair in `metadata`.
    pub async fn list(
        &self,
        team: &str,
        metadata: &BTreeMap<String, String>,
    ) -> Result<Vec<SandboxRow>, Failure> {
        Ok(self.store.list(team, metadata).await?)
    }

    /// Deletes a team's sandbox: its owner removes it, or, with no owner,
    /// the service raises its epoch, leaves a tombstone in object storage
    /// under that epoch, so no former owner's archive lands after, and
    /// deletes the row, retiring in the same write the create requests that
    /// made it, which then answer that it is gone.
    pub async fn delete(&self, team: &str, id: Id) -> Result<(), Failure> {
        self.delete_row(team, id).await
    }

    async fn delete_row(&self, team: &str, id: Id) -> Result<(), Failure> {
        loop {
            let Some(mut row) = self.store.sandbox(id).await? else {
                return Ok(());
            };
            if row.team != team {
                return Err(Failure::NotFound);
            }
            // A host given up on keeps what it owned, waiting for it to
            // come back; deleting the sandbox need not wait. Should it come
            // back, it finds the sandbox gone and drops its copy.
            let owner = match row.ownership.owner {
                Some(host) if self.view.lost(host) && !self.renews(host).await? => None,
                owner => owner,
            };
            let Some(host) = owner else {
                let change = if row.ownership.owner.is_some() {
                    row.ownership.lose()
                } else {
                    row.ownership.clear()
                };
                row.ownership = change.set;
                if !replace(&*self.store, &mut row).await?.done() {
                    continue;
                }
                if let Some(archive) = &self.archive {
                    match archive
                        .delete_pointer(&id.to_string(), row.ownership.epoch)
                        .await
                    {
                        Ok(()) => {}
                        // Adopted meanwhile: remove it from its new owner.
                        Err(compute_storage::Error::Fenced { .. }) => continue,
                        Err(error) => return Err(Failure::Archive(error.to_string())),
                    }
                }
                if self
                    .store
                    .delete_retiring(id, row.version, now_ms())
                    .await?
                {
                    return Ok(());
                }
                continue;
            };
            if self.remove_from(&row, host).await? {
                return Ok(());
            }
        }
    }

    /// Why a sandbox owned by `host`, which the view has no target for,
    /// cannot be reached now, in words for whoever waits on it.
    pub(super) fn unreachable(&self, host: HostId) -> String {
        let Some(name) = self.view.name(host).filter(|_| self.view.lost(host)) else {
            return "its host is not reachable".into();
        };
        format!(
            "its host {name} stopped answering, and the sandbox waits for that host to come \
             back rather than going back to its older stored copy and losing what was written \
             since; if the host is gone for good, an operator can declare it gone, and the \
             sandbox then goes on from that stored copy"
        )
    }

    /// Whether the store counts `host` as not given up on, as it is now:
    /// the view may lag a registration. A registration after this read
    /// raises the version of every sandbox it keeps, so a write read
    /// before it is refused.
    async fn renews(&self, host: HostId) -> Result<bool, Failure> {
        Ok(self
            .store
            .renewals()
            .await?
            .iter()
            .any(|counted| counted.host == host))
    }

    /// Has `host`, the owner, remove `row`'s sandbox, then deletes the row.
    /// False when the row should be read again.
    async fn remove_from(&self, row: &SandboxRow, host: HostId) -> Result<bool, Failure> {
        let epoch = row.ownership.epoch;
        let target = self
            .view
            .target(host)
            .ok_or_else(|| Failure::Unavailable("its host is not reachable; try again".into()))?;
        let request = Request::Remove {
            id: row.id,
            generation: None,
        };
        let answered = self
            .hosts
            .call(&target, Some(epoch), &request, REMOVE_WAIT)
            .await
            .map_err(|error| Failure::Unavailable(error.to_string()))?;
        let (gone, unheld) = match answered.outcome() {
            Outcome::Done => (true, false),
            // Final only once no create or adopt sent under the epoch can
            // still land there.
            Outcome::NotFound => (
                row.sends.settled(self.settings.terms, epoch, answered.at()),
                true,
            ),
            Outcome::Refused | Outcome::Other => match answered.code() {
                Some(ErrorCode::Stale) => return Ok(false),
                _ => return Err(host_failure(&answered)),
            },
        };
        if !gone {
            return Err(Failure::Unavailable(
                "its host may still be creating it; try again in a few seconds".into(),
            ));
        }
        // A host that no longer holds the sandbox may have handed it off
        // before the row heard, its copy published under this epoch: a
        // removal it answers removes nothing stored. Leave a tombstone
        // under the epoch, as a delete with no owner does, so no copy
        // outlives its row with nothing to delete it.
        if unheld && let Some(archive) = &self.archive {
            match archive.delete_pointer(&row.id.to_string(), epoch).await {
                Ok(()) => {}
                // Adopted meanwhile: remove it from its new owner.
                Err(compute_storage::Error::Fenced { .. }) => return Ok(false),
                Err(error) => return Err(Failure::Archive(error.to_string())),
            }
        }
        Ok(self
            .store
            .delete_retiring(row.id, row.version, now_ms())
            .await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_blind_replica_is_unavailable_and_a_full_fleet_has_no_capacity() {
        assert!(matches!(unplaced(Unplaced::NoRoom), Failure::NoCapacity));
        let blind = unplaced(Unplaced::Blind(Some(Duration::from_secs(12))));
        assert!(
            matches!(&blind, Failure::Unavailable(why) if why.contains("for 12 s")),
            "{blind}"
        );
        assert!(matches!(
            unplaced(Unplaced::Blind(None)),
            Failure::Unavailable(_)
        ));
        let unoffered = unplaced(Unplaced::Unoffered("previews".into()));
        assert!(
            matches!(&unoffered, Failure::Unavailable(why) if why.contains("\"previews\"")),
            "{unoffered}"
        );
    }

    #[test]
    fn a_team_may_reach_only_what_it_was_given() {
        let settings = Settings {
            reach: BTreeMap::from([(
                "team-a".to_owned(),
                BTreeSet::from(["builds".to_owned(), "previews".to_owned()]),
            )]),
            ..Settings::default()
        };
        let names = |names: &[&str]| -> Vec<String> {
            names.iter().map(|name| (*name).to_owned()).collect()
        };
        assert!(settings.may_reach("team-a", &[]).is_ok());
        assert!(settings.may_reach("team-b", &[]).is_ok());
        assert!(
            settings
                .may_reach("team-a", &names(&["builds", "previews"]))
                .is_ok()
        );
        let refused = settings
            .may_reach("team-a", &names(&["builds", "other"]))
            .unwrap_err();
        assert!(
            matches!(&refused, Failure::Invalid(why) if why.contains("\"other\"")),
            "{refused}"
        );
        assert!(settings.may_reach("team-b", &names(&["previews"])).is_err());
        assert_eq!(settings.reach_of("team-a"), names(&["builds", "previews"]));
        assert_eq!(settings.reach_of("team-b"), Vec::<String>::new());
    }
}
