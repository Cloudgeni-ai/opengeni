//! A seeded simulation of the whole fleet protocol.
//!
//! Hosts with drifting clocks renew leases with a store, run sandboxes,
//! archive them to a pointer store with conditional writes, and suffer
//! partitions, lost and late messages, agent restarts, suspends and power
//! losses, some for good. A service creates, wakes, moves and recovers sandboxes
//! with the crate's own decisions. Throughout, the simulation checks:
//!
//! - a sandbox never runs on two hosts: each run happens at an owner epoch
//!   no lower than any run before it, and a different host runs it only
//!   at a higher one;
//! - a VM the guard would leave running for being its sandbox's only copy
//!   never runs while a copy of the sandbox is in the store;
//! - a host given up on stopped its VMs before its sandboxes could go
//!   elsewhere, by at least what the lease terms leave to spare, all but
//!   those its guard left running for being their sandboxes' only copies
//!   while no copy of them could be handed on;
//! - an archive pointer's stamp never goes back, so a former owner never
//!   publishes over a new one and an older save never over a newer one;
//! - a move loses nothing: the archive holds every write when the host
//!   releases the sandbox;
//! - nothing is brought back rewound: an adopt restores the archive's
//!   memory only when no run of the sandbox wrote past the archive, and
//!   takes it up from its files alone otherwise;
//! - nothing is lost to a host being away: a host given up on keeps its
//!   sandboxes, which wait for it, so an adopt goes back past writes only
//!   when the host that made them was declared gone, and a copy ahead of
//!   the archive is never dropped while its sandbox exists. A host
//!   declared gone that comes back sets such copies aside.
//! - a sandbox the service forgets, as one whose create its host failed,
//!   exists nowhere: no host holds a copy of it and it has no archive;
//! - a draining host is given no sandbox, not even one it owns already.
//!
//! Now and then an operator drains a host, and undrains it a while later;
//! a wake of a sandbox there mostly has it handed off first.
//!
//! Now and then an operator declares a host given up on gone, whether or
//! not it is. At the end faults stop, the hosts that died for good are
//! declared gone, and every sandbox is woken: each must run on its owner
//! under the store's epoch, except those whose host died for good before
//! their first archive.
//!
//! The guard sees each VM's group. A sandbox is its only copy from its
//! create until its first archive begins, which clears its VM's mark
//! first; some, as runners' sandboxes, are archived only to hand them
//! off. A mark names the agent that set it, so an agent restart leaves
//! it orphaned until the next agent marks the VMs again, and a group a VM
//! leaves behind keeps it until the next VM starts in it, unmarked. Now
//! and then the groups cannot be listed, and the guard treats the VMs as
//! a whole.
//!
//! `FLEET_SIM_SEEDS` sets how many seeds run (default 6) and
//! `FLEET_SIM_FIRST_SEED` the first; `FLEET_SIM_PRINT` prints what each
//! run exercised.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashSet};
use std::time::Duration;

use compute_fleet::{
    AnsweredAt, At, Capacity, ClassId, Demand, Expiry, Fence, Fleet, Found, Group, Guard,
    GuardAction, HostEpoch, HostId, HostInfo, HostLease, HostState, LeaseRecord, LeaseTerms,
    Listed, Mutation, Next, Observed, Op, Outcome, OwnerEpoch, Ownership, Prefer, Renewal, Rng,
    SandboxId, Sends, Stamp, Verdict, ZoneId, answered, fence, reconcile,
};

const TERMS: LeaseTerms = LeaseTerms::RECOMMENDED;
const TICK_NS: u64 = 100_000_000;
const MS: u64 = 1_000_000;
const SEC: u64 = 1_000 * MS;
const HOST_MEMORY_MIB: u64 = 256 * 1024;
const SANDBOX_MIB: u64 = 1024;
/// How many hosts the model tries for one create or adopt.
const MODEL_TRIES: u32 = 3;
/// How long a host waits for an archive's answer before it starts another.
const ARCHIVE_GIVE_UP: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug)]
struct Params {
    hosts: usize,
    sandboxes: usize,
    seconds: u64,
    max_ppm: i64,
}

/// A host's boot clock: since the machine booted at true time `boot`, it
/// reads `offset + (true - boot) × (1 + ppm / 10⁶)`.
#[derive(Clone, Copy, Debug)]
struct Clock {
    boot: u64,
    offset: u64,
    ppm: i64,
}

impl Clock {
    fn read(self, true_ns: u64) -> At {
        let since = i128::from(true_ns - self.boot);
        let local = i128::from(self.offset) + since + since * i128::from(self.ppm) / 1_000_000;
        At::from_duration(Duration::from_nanos(u64::try_from(local).unwrap()))
    }

    /// True nanoseconds for `local` nanoseconds of this clock to pass.
    fn true_span(self, local: u64) -> u64 {
        u64::try_from(i128::from(local) * 1_000_000 / (1_000_000 + i128::from(self.ppm))).unwrap()
    }
}

#[derive(Clone, Debug)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "a simulated sandbox's independent facts"
)]
struct Local {
    epoch: OwnerEpoch,
    content: u64,
    archived: u64,
    awake: bool,
    /// When, on the host's clock, the archive under way began.
    archiving: Option<At>,
    /// Being handed off: it takes no wakes, and goes once archived.
    releasing: bool,
    /// The record says no copy of it could be handed on: from its create
    /// here until its first archive begins.
    only_copy: bool,
    /// Archived only to hand it off, as a runner's sandbox.
    runner: bool,
    /// Its VM's group's mark as its only copy: the agent incarnation that
    /// set it. A group its VM left behind keeps it.
    mark: Option<u64>,
    /// What the kernel does with its VM's own group.
    group: Kernel,
}

impl Local {
    fn new(epoch: OwnerEpoch, content: u64, only_copy: bool, runner: bool) -> Self {
        Self {
            epoch,
            content,
            archived: content,
            awake: false,
            archiving: None,
            releasing: false,
            only_copy,
            runner,
            mark: None,
            group: Kernel::default(),
        }
    }

    /// Its VM starts, in the group an earlier one may have left: the
    /// engine clears that group's mark and freezer first, then the agent
    /// `incarnation` marks it if its record says it is its only copy.
    fn start(&mut self, incarnation: u64) {
        self.awake = true;
        self.group = Kernel::default();
        self.mark = self.only_copy.then_some(incarnation);
    }

    /// Its VM ends; its group, left behind, keeps the mark.
    fn end(&mut self) {
        self.awake = false;
        self.group = Kernel::default();
    }
}

/// What the kernel does with a cgroup: the VMs', or one VM's own.
#[derive(Clone, Copy, Debug, Default)]
struct Kernel {
    /// A freeze is asked for (`cgroup.freeze` is 1).
    freezing: bool,
    frozen: bool,
    /// When a freeze asked for completes; `u64::MAX` if it never does.
    freeze_at: Option<u64>,
    /// When a kill asked for completes; `u64::MAX` if it never does.
    kill_at: Option<u64>,
}

#[derive(Clone, Debug)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "a simulated host's independent switches"
)]
struct Host {
    id: HostId,
    clock: Clock,
    machine_up: bool,
    dead: bool,
    agent_up: bool,
    /// Changes when the agent process restarts: answers sent to an
    /// earlier one are lost.
    incarnation: u64,
    cut_until: u64,
    lease: HostLease,
    /// The lease file in /run: what the guard and a restarted agent read.
    /// A reboot clears it.
    file: LeaseRecord,
    guard: Guard,
    kernel: Kernel,
    /// When the guard last fed the watchdog, in true time.
    fed: u64,
    /// The agent and the guard get no processor time until then; VMs do.
    stalled_until: u64,
    /// Suspended until then: nothing runs, and the watchdog's clock stops.
    suspended_until: Option<u64>,
    /// The sleep hook's mark that a suspend is under way.
    suspending: bool,
    /// Its guard is asked to stop, for the next one to take over, as in
    /// an upgrade: it stops at the first step that allows it.
    handing_over: bool,
    /// The registration attempt under way and what it lists, fixed for
    /// every copy.
    registering: Option<(u64, Vec<Listed>)>,
    sandboxes: BTreeMap<SandboxId, Local>,
}

impl Host {
    fn now(&self, true_ns: u64) -> At {
        self.clock.read(true_ns)
    }

    /// Whether VMs run now: the machine is up and their cgroup not frozen.
    fn vms_run(&self) -> bool {
        self.machine_up && self.suspended_until.is_none() && !self.kernel.frozen
    }

    /// Whether its agent takes in what reaches it: it runs, and the machine
    /// is not suspended.
    fn listens(&self) -> bool {
        self.agent_up && self.suspended_until.is_none()
    }

    fn awake(&self) -> u64 {
        self.sandboxes.values().filter(|local| local.awake).count() as u64
    }

    /// Every VM is frozen, by the cgroup above: a VM's own freeze asked
    /// for is then met too, as its processes are frozen, so it stays
    /// frozen once the cgroup above thaws.
    fn vms_frozen(&mut self) {
        self.kernel.frozen = true;
        self.kernel.freeze_at = None;
        for local in self.sandboxes.values_mut() {
            if local.group.freezing {
                local.group.frozen = true;
                local.group.freeze_at = None;
            }
        }
    }

    /// The VM of `local` as the guard sees its group: marked its only
    /// copy by an agent that runs, or by one that has ended.
    fn group(&self, local: &Local) -> Group {
        let only_copy = self.agent_up && local.mark == Some(self.incarnation);
        Group {
            only_copy,
            orphaned: local.mark.is_some() && !only_copy,
            freezing: local.group.freezing,
            frozen: local.group.frozen || self.kernel.frozen,
            empty: !local.awake,
        }
    }

    fn capacity(&self) -> Capacity {
        Capacity {
            memory_mib: HOST_MEMORY_MIB,
            free_memory_mib: HOST_MEMORY_MIB.saturating_sub(self.awake() * SANDBOX_MIB),
            reclaimable_memory_mib: 0,
            cpu_millis: 1_000_000,
            free_cpu_millis: 1_000_000,
            vcpus_awake: 0,
            free_disk_mib: 1_000_000,
            checkpoint_disk_mib: 0,
            ready: Vec::new(),
            sandboxes: u32::try_from(self.sandboxes.len()).unwrap(),
        }
    }
}

#[derive(Clone, Debug)]
struct HostRow {
    epoch: HostEpoch,
    state: HostState,
    /// Accepted renewals across registrations: what the leader watches.
    renewals: u64,
    /// The highest renewal number accepted under this registration:
    /// what requests are stamped with.
    seq: u64,
    /// The attempt this registration answered, and its answer, given
    /// again to every copy of that attempt.
    attempt: u64,
    answer: Vec<(SandboxId, Verdict)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Pointer {
    version: u64,
    epoch: OwnerEpoch,
    content: u64,
}

impl Pointer {
    /// The save a pointer names is numbered by its content, which only
    /// rises along a sandbox's history.
    fn stamp(self) -> Stamp {
        Stamp {
            epoch: self.epoch,
            save: self.content,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Answer {
    Ok,
    Full,
    Unavailable,
    NotFound,
    Stale,
    NoArchive,
    Busy,
    /// The host failed the create and kept nothing of it.
    Broken,
    /// The request reached the host after its window.
    Expired,
}

impl Answer {
    /// What the answer means for ownership.
    const fn outcome(self) -> Outcome {
        match self {
            Self::Ok => Outcome::Done,
            Self::Full | Self::Unavailable | Self::Expired => Outcome::Refused,
            Self::NotFound => Outcome::NotFound,
            Self::Stale | Self::NoArchive | Self::Busy | Self::Broken => Outcome::Other,
        }
    }
}

#[derive(Clone, Debug)]
enum Event {
    HostTick(usize),
    Register {
        host: usize,
        incarnation: u64,
        renewal: Renewal,
        listed: Vec<Listed>,
    },
    Renew {
        host: usize,
        renewal: Renewal,
        capacity: Capacity,
        incarnation: u64,
    },
    Registered {
        host: usize,
        incarnation: u64,
        renewal: Renewal,
        epoch: HostEpoch,
        verdicts: Vec<(SandboxId, Verdict)>,
    },
    Renewed {
        host: usize,
        incarnation: u64,
        renewal: Renewal,
        accepted: bool,
    },
    Request {
        host: usize,
        host_epoch: HostEpoch,
        /// The host's highest renewal the store had accepted when sent.
        stamp: u64,
        op: Op,
        id: SandboxId,
        epoch: OwnerEpoch,
        /// For an adopt, whether to take the archive up from its files
        /// alone, as the row said when it was sent.
        from_files: bool,
        tries: u32,
    },
    Answered {
        host: usize,
        op: Op,
        id: SandboxId,
        epoch: OwnerEpoch,
        answer: Answer,
        /// The registration the host answered under, and its last renewal
        /// then.
        host_epoch: Option<HostEpoch>,
        seq: u64,
        tries: u32,
    },
    ArchiveReads {
        host: usize,
        incarnation: u64,
        id: SandboxId,
        epoch: OwnerEpoch,
        content: u64,
    },
    PublishLands {
        host: usize,
        incarnation: u64,
        id: SandboxId,
        version: u64,
        epoch: OwnerEpoch,
        content: u64,
    },
    Published {
        host: usize,
        incarnation: u64,
        id: SandboxId,
        epoch: OwnerEpoch,
        content: u64,
        landed: bool,
    },
    Recovery,
    Client,
    Fault,
    NewLeader,
    AgentStarts(usize),
    PowerOn(usize),
    Resume(usize),
    Undrain(usize),
}

#[derive(Debug, Default)]
struct Stats {
    recoveries: u64,
    reclaims: u64,
    adopts: u64,
    /// Adopts that took an archive up from its files alone.
    adopts_from_files: u64,
    moves: u64,
    fenced: u64,
    lost_writes: u64,
    superseded: u64,
    watchdog_reboots: u64,
    kills: u64,
    /// Steps a VM marked its sandbox's only copy ran past its host's
    /// deadline, and steps one ran with its mark orphaned.
    only_copy_runs: u64,
    orphaned_runs: u64,
    /// Guards that handed over to the next one.
    handovers: u64,
    suspends: u64,
    /// Registration answers that arrived after the host had sent the
    /// attempt again, and counted.
    slow_registrations: u64,
    /// Hosts declared gone, and the copies they set aside on coming back.
    declarations: u64,
    set_aside: u64,
    /// Hosts drained, and the sandboxes that left one for a wake.
    drains: u64,
    left_draining: u64,
    /// Hosts that died for good, and the sandboxes lost with them.
    dead_hosts: u64,
    lost_sandboxes: u64,
    /// Creates their hosts failed, and sandboxes forgotten for existing
    /// nowhere.
    broken_creates: u64,
    forgotten: u64,
    min_stop_gap_ns: Option<u64>,
}

#[derive(Debug, Default)]
struct Ghost {
    /// The latest run of each sandbox: host, epoch.
    last_run: BTreeMap<SandboxId, (HostId, OwnerEpoch)>,
    /// When each host last ran anything, in true time.
    host_last_run: BTreeMap<HostId, u64>,
    /// Each sandbox's writes in its latest run; an adopt starts again from
    /// what its archive holds.
    written: BTreeMap<SandboxId, u64>,
    /// The host each sandbox was created on, for one that never ran.
    created_on: BTreeMap<SandboxId, HostId>,
}

impl Ghost {
    /// Notes a run; the first run that breaks the invariant is described.
    /// A run not `fenced` (an only copy's, with no copy to hand on) does
    /// not count as its host still running VMs.
    fn ran(
        &mut self,
        id: SandboxId,
        host: HostId,
        epoch: OwnerEpoch,
        content: u64,
        now: u64,
        fenced: bool,
    ) -> Result<bool, String> {
        let mut changed = true;
        if let Some(&(last_host, last_epoch)) = self.last_run.get(&id) {
            if epoch < last_epoch {
                return Err(format!(
                    "{id:?} ran on {host:?} at epoch {epoch} after {last_host:?} at {last_epoch}"
                ));
            }
            if last_host != host && epoch == last_epoch {
                return Err(format!(
                    "{id:?} ran on {host:?} and {last_host:?} at the same epoch {epoch}"
                ));
            }
            changed = (last_host, last_epoch) != (host, epoch);
        }
        self.last_run.insert(id, (host, epoch));
        if fenced {
            self.host_last_run.insert(host, now);
        }
        self.written.insert(id, content);
        Ok(changed)
    }
}

struct Sim {
    seed: u64,
    params: Params,
    now: u64,
    rng: Rng,
    /// How long the kernel takes to freeze and kill, and when the guard
    /// cannot list the VMs' groups: a stream of its own, so the faults and
    /// the service's choices follow the seed whatever the guard does.
    kernel_rng: Rng,
    seq: u64,
    queue: BinaryHeap<Reverse<(u64, u64)>>,
    events: BTreeMap<u64, Event>,
    hosts: Vec<Host>,
    host_rows: BTreeMap<HostId, HostRow>,
    rows: BTreeMap<SandboxId, Ownership>,
    objects: BTreeMap<SandboxId, Pointer>,
    fleet: Fleet,
    expiry: Expiry,
    next_host_epoch: u64,
    next_sandbox: u128,
    faults: bool,
    /// Sandboxes whose create the service saw succeed.
    confirmed: BTreeSet<SandboxId>,
    /// What the service kept of each sandbox's creates and adopts.
    sends: BTreeMap<SandboxId, Sends>,
    /// For each sandbox whose owner was declared gone, the epoch the latest
    /// declaration raised it to, as its row notes it.
    declared: BTreeMap<SandboxId, OwnerEpoch>,
    /// For each sandbox, the host that last left it without an owner and
    /// the epoch it left it under, as the store notes them.
    left: BTreeMap<SandboxId, (HostId, OwnerEpoch)>,
    /// Each sandbox and host it waited for until that host was declared
    /// gone: what that host wrote of it may be gone with it.
    forsaken: BTreeSet<(SandboxId, HostId)>,
    /// Hosts draining, which the store gives no sandbox to.
    draining: BTreeSet<HostId>,
    ghost: Ghost,
    stats: Stats,
    /// What happened to the sandbox `FLEET_SIM_TRACE` names, and to every
    /// host, printed when an invariant breaks.
    trace: Option<SandboxId>,
    log: Vec<String>,
}

/// True time in seconds, for the trace.
fn seconds(ns: u64) -> String {
    format!("{}.{:03}s", ns / SEC, ns % SEC / MS)
}

/// When a freeze or kill asked for at `now` completes: within `span`, or
/// one time in `hang` never.
fn completes(rng: &mut Rng, now: u64, hang: u64, span: u64) -> u64 {
    if rng.chance(1, hang) {
        u64::MAX
    } else {
        now + MS + rng.below(span)
    }
}

impl Sim {
    fn note(&mut self, id: SandboxId, what: &str) {
        if self.trace == Some(id) {
            self.log.push(format!("{:>14} {what}", seconds(self.now)));
        }
    }

    fn host_note(&mut self, index: usize, what: &str) {
        if self.trace.is_some() {
            let id = self.hosts[index].id;
            let local = self.hosts[index].now(self.now);
            self.log.push(format!(
                "{:>14} {id:?} (local {local:?}, deadline {:?}, lease {:?}) {what}",
                seconds(self.now),
                self.hosts[index].file.deadline,
                self.hosts[index].lease.epoch(),
            ));
        }
    }

    fn fail(&self, id: SandboxId, broken: &str) -> ! {
        if self.trace == Some(id) {
            for line in &self.log {
                eprintln!("{line}");
            }
        }
        panic!(
            "seed {}: {broken} (rerun with FLEET_SIM_FIRST_SEED={} FLEET_SIM_SEEDS=1 FLEET_SIM_TRACE={} to trace it)",
            self.seed, self.seed, id.0
        );
    }

    fn new(seed: u64, params: Params) -> Self {
        let mut rng = Rng::new(seed);
        let hosts = (0..params.hosts)
            .map(|index| {
                let span = u64::try_from(params.max_ppm * 2 + 1).unwrap();
                let ppm = i64::try_from(rng.below(span)).unwrap() - params.max_ppm;
                Host {
                    id: HostId(index as u64),
                    clock: Clock {
                        boot: 0,
                        offset: rng.below(1_000 * SEC),
                        ppm,
                    },
                    machine_up: true,
                    dead: false,
                    agent_up: true,
                    incarnation: 0,
                    cut_until: 0,
                    lease: HostLease::new(TERMS, rng.next_u64()),
                    file: LeaseRecord::NONE,
                    guard: Guard::new(),
                    kernel: Kernel::default(),
                    fed: 0,
                    stalled_until: 0,
                    suspended_until: None,
                    suspending: false,
                    handing_over: false,
                    registering: None,
                    sandboxes: BTreeMap::new(),
                }
            })
            .collect();
        let mut sim = Self {
            seed,
            params,
            now: 0,
            rng,
            kernel_rng: Rng::new(seed ^ 0x9e37_79b9_7f4a_7c15),
            seq: 0,
            queue: BinaryHeap::new(),
            events: BTreeMap::new(),
            hosts,
            host_rows: BTreeMap::new(),
            rows: BTreeMap::new(),
            objects: BTreeMap::new(),
            fleet: Fleet::new(),
            expiry: Expiry::new(TERMS),
            next_host_epoch: 1,
            next_sandbox: 1,
            faults: true,
            confirmed: BTreeSet::new(),
            sends: BTreeMap::new(),
            declared: BTreeMap::new(),
            left: BTreeMap::new(),
            forsaken: BTreeSet::new(),
            draining: BTreeSet::new(),
            ghost: Ghost::default(),
            stats: Stats::default(),
            trace: std::env::var("FLEET_SIM_TRACE")
                .ok()
                .map(|value| SandboxId(value.parse().unwrap())),
            log: Vec::new(),
        };
        for host in 0..params.hosts {
            let start = sim.rng.below(TICK_NS);
            sim.at(start, Event::HostTick(host));
        }
        sim.at(SEC, Event::Recovery);
        sim.at(2 * SEC, Event::Client);
        sim.at(5 * SEC, Event::Fault);
        sim
    }

    fn at(&mut self, when: u64, event: Event) {
        self.seq += 1;
        self.queue.push(Reverse((when, self.seq)));
        self.events.insert(self.seq, event);
    }

    /// Sends a message between `host` and the store or service: lost while
    /// the host is cut off, sometimes lost anyway, sometimes very late.
    fn send(&mut self, host: usize, event: Event) {
        if self.hosts[host].cut_until > self.now || self.rng.chance(1, 200) {
            return;
        }
        let delay = if self.faults && self.rng.chance(1, 300) {
            2 * SEC + self.rng.below(25 * SEC)
        } else {
            MS + self.rng.below(20 * MS)
        };
        self.at(self.now + delay, event);
    }

    fn run_until(&mut self, end: u64) {
        while let Some(&Reverse((when, seq))) = self.queue.peek() {
            if when > end {
                break;
            }
            self.queue.pop();
            self.now = when;
            let event = self.events.remove(&seq).unwrap();
            self.handle(event);
        }
        self.now = end;
    }

    fn handle(&mut self, event: Event) {
        match event {
            Event::HostTick(host) => self.host_tick(host),
            Event::Register {
                host,
                incarnation,
                renewal,
                listed,
            } => self.store_register(host, incarnation, renewal, &listed),
            Event::Renew {
                host,
                renewal,
                capacity,
                incarnation,
            } => self.store_renew(host, renewal, capacity, incarnation),
            Event::Registered {
                host,
                incarnation,
                renewal,
                epoch,
                verdicts,
            } => self.host_registered(host, incarnation, renewal, epoch, &verdicts),
            Event::Renewed {
                host,
                incarnation,
                renewal,
                accepted,
            } => self.host_renewed(host, incarnation, renewal, accepted),
            Event::Request {
                host,
                host_epoch,
                stamp,
                op,
                id,
                epoch,
                from_files,
                tries,
            } => self.host_request(
                host,
                Some((host_epoch, stamp)),
                (op, from_files),
                id,
                epoch,
                tries,
            ),
            Event::Answered {
                host,
                op,
                id,
                epoch,
                answer,
                host_epoch,
                seq,
                tries,
            } => {
                let at = AnsweredAt { host_epoch, seq };
                self.service_answer(host, op, id, epoch, answer, at, tries);
            }
            Event::ArchiveReads {
                host,
                incarnation,
                id,
                epoch,
                content,
            } => self.archive_reads(host, incarnation, id, epoch, content),
            Event::PublishLands {
                host,
                incarnation,
                id,
                version,
                epoch,
                content,
            } => self.publish_lands(host, incarnation, id, version, epoch, content),
            Event::Published {
                host,
                incarnation,
                id,
                epoch,
                content,
                landed,
            } => self.host_published(host, incarnation, id, epoch, content, landed),
            Event::Recovery => self.recovery(),
            Event::NewLeader => self.expiry = Expiry::new(TERMS),
            Event::Client => self.client(),
            Event::Fault => self.fault(),
            Event::AgentStarts(host) => self.agent_starts(host),
            Event::PowerOn(host) => self.power_on(host),
            Event::Resume(host) => self.resume(host),
            Event::Undrain(host) => self.undrain(host),
        }
    }

    // The host: guard, VMs and agent.

    fn host_tick(&mut self, index: usize) {
        let now = self.now;
        let next = now + self.hosts[index].clock.true_span(TICK_NS);
        self.at(next, Event::HostTick(index));
        if !self.hosts[index].machine_up || self.hosts[index].suspended_until.is_some() {
            return;
        }
        self.kernel_tick(index);
        if !self.hosts[index].machine_up {
            return;
        }
        if self.hosts[index].vms_run() {
            let host = &mut self.hosts[index];
            let id = host.id;
            let past = host.now(now) >= host.file.deadline;
            let mut runs = Vec::new();
            for (sandbox, local) in &host.sandboxes {
                if local.awake && !local.group.frozen {
                    let group = host.group(local);
                    runs.push((*sandbox, group.only_copy, group.orphaned));
                }
            }
            for (sandbox, only_copy, orphaned) in runs {
                let local = self.hosts[index].sandboxes.get_mut(&sandbox).unwrap();
                local.content += 1;
                let (epoch, content) = (local.epoch, local.content);
                if past && only_copy {
                    self.stats.only_copy_runs += 1;
                }
                if orphaned {
                    self.stats.orphaned_runs += 1;
                }
                // Marked by an agent that runs or one that ended.
                let marked = only_copy || orphaned;
                if marked && self.objects.contains_key(&sandbox) {
                    self.fail(
                        sandbox,
                        &format!("{sandbox:?} runs on {id:?} marked its only copy, with a copy in the store"),
                    );
                }
                // Left running for being its only copy (an orphaned mark's
                // until its freeze takes), it may outlast its host's
                // give-up: no copy of it can be handed on.
                match self.ghost.ran(sandbox, id, epoch, content, now, !marked) {
                    Ok(true) => self.note(sandbox, &format!("runs on {id:?} at {epoch}")),
                    Ok(false) => {}
                    Err(broken) => self.fail(sandbox, &broken),
                }
            }
        }
        if self.hosts[index].stalled_until > now {
            return;
        }
        self.guard_tick(index);
        if !self.hosts[index].agent_up {
            return;
        }
        let local_now = self.hosts[index].now(now);
        if local_now >= self.hosts[index].lease.due() {
            self.send_lease(index, local_now);
        }
        let may_run = self.hosts[index].lease.may_run(local_now);
        let ids: Vec<SandboxId> = self.hosts[index].sandboxes.keys().copied().collect();
        for id in ids {
            // Once faults end, nothing sleeps, so the final wake shows.
            let sleep = self.faults && self.rng.chance(1, 40);
            let archive = self.rng.chance(1, 15);
            let Some(local) = self.hosts[index].sandboxes.get_mut(&id) else {
                continue;
            };
            // A runner's sandbox never sleeps (its runner counts as a
            // running command), so it is never handed off either.
            if local.awake && sleep && !local.runner {
                local.end();
            }
            // An archive whose answer never came is given up on. It may
            // still land, over or under a later one: stamps order them.
            if local
                .archiving
                .is_some_and(|since| since + ARCHIVE_GIVE_UP < local_now)
            {
                local.archiving = None;
            }
            if local.releasing {
                if may_run && local.archiving.is_none() {
                    self.continue_release(index, id);
                }
            } else if may_run
                && archive
                && !local.runner
                && local.archiving.is_none()
                && local.content > local.archived
            {
                self.begin_archive(index, id);
            }
        }
    }

    /// The kernel: freezes and kills complete, and the watchdog fires. A
    /// kill of the VMs' cgroup kills every VM that is neither frozen nor
    /// gone, as the guard does.
    fn kernel_tick(&mut self, index: usize) {
        let now = self.now;
        let host = &mut self.hosts[index];
        if host.kernel.freeze_at.is_some_and(|at| at <= now) {
            host.vms_frozen();
        }
        if host.kernel.kill_at.is_some_and(|at| at <= now) {
            host.kernel.kill_at = None;
            let frozen = host.kernel.frozen;
            for local in host.sandboxes.values_mut() {
                if !frozen && !local.group.frozen {
                    local.end();
                }
            }
            self.stats.kills += 1;
        }
        for local in host.sandboxes.values_mut() {
            if local.group.freeze_at.is_some_and(|at| at <= now) {
                local.group.freeze_at = None;
                local.group.frozen = true;
            }
            if local.group.kill_at.is_some_and(|at| at <= now) {
                local.end();
                self.stats.kills += 1;
            }
        }
        // The watchdog counts on the host's own clock.
        let watchdog = u64::try_from(TERMS.watchdog.as_nanos()).unwrap();
        if now.saturating_sub(host.fed) >= host.clock.true_span(watchdog) {
            self.stats.watchdog_reboots += 1;
            self.host_note(index, "watchdog reboots");
            self.power_off(index);
            let back = now + 20 * SEC + self.rng.below(40 * SEC);
            self.at(back, Event::PowerOn(index));
        }
    }

    fn guard_tick(&mut self, index: usize) {
        let now = self.now;
        // Now and then what is in the cgroup cannot be listed.
        let apart = !self.kernel_rng.chance(1, 100);
        let upgrade = self.kernel_rng.chance(1, 2_000);
        let host = &mut self.hosts[index];
        if upgrade && !host.handing_over {
            host.handing_over = true;
            self.stats.handovers += 1;
        }
        let observed = Observed {
            freezing: host.kernel.freezing,
            frozen: host.kernel.frozen,
            empty: host.awake() == 0,
            suspending: host.suspending,
        };
        let (ids, groups): (Vec<SandboxId>, Vec<Group>) = host
            .sandboxes
            .iter()
            .filter(|(_, local)| local.awake)
            .map(|(id, local)| (*id, host.group(local)))
            .unzip();
        let plan = host.guard.plan(
            host.now(now),
            host.file.deadline,
            observed,
            apart.then_some(groups.as_slice()),
            host.handing_over,
        );
        if plan.vms.is_some() || plan.groups.iter().any(Option::is_some) {
            let acted: Vec<_> = plan.groups.iter().flatten().collect();
            self.host_note(index, &format!("guard {:?}, VMs {acted:?}", plan.vms));
        }
        for (id, action) in ids.iter().zip(&plan.groups) {
            let host = &mut self.hosts[index];
            let parent_frozen = host.kernel.frozen;
            let group = &mut host.sandboxes.get_mut(id).unwrap().group;
            match action {
                // One frozen already, by the cgroup above, stays so.
                Some(GuardAction::Freeze) if parent_frozen || group.frozen => {
                    group.freezing = true;
                    group.frozen = true;
                    group.freeze_at = None;
                }
                Some(GuardAction::Freeze) => {
                    group.freezing = true;
                    // One VM in ten waits on its disk past the deadline.
                    group.freeze_at = Some(completes(&mut self.kernel_rng, now, 10, 100 * MS));
                }
                Some(GuardAction::Kill) if group.kill_at.is_none() => {
                    group.kill_at = Some(completes(&mut self.kernel_rng, now, 100, 200 * MS));
                }
                Some(GuardAction::Thaw) => {
                    group.freezing = false;
                    group.frozen = false;
                    group.freeze_at = None;
                }
                Some(GuardAction::Kill) | None => {}
            }
        }
        let host = &mut self.hosts[index];
        match plan.vms {
            Some(GuardAction::Freeze) => {
                host.kernel.freezing = true;
                host.kernel.freeze_at = Some(completes(&mut self.kernel_rng, now, 50, 100 * MS));
            }
            // Asked again on every step; the first ask is the one that
            // completes, or hangs.
            Some(GuardAction::Kill) if host.kernel.kill_at.is_none() => {
                host.kernel.kill_at = Some(completes(&mut self.kernel_rng, now, 100, 200 * MS));
            }
            Some(GuardAction::Thaw) => {
                host.kernel.freezing = false;
                host.kernel.frozen = false;
                host.kernel.freeze_at = None;
            }
            Some(GuardAction::Kill) | None => {}
        }
        if plan.feed {
            host.fed = now;
        }
        if host.handing_over && plan.may_stop {
            // The next guard, of the same release, keeps no state.
            host.handing_over = false;
            host.guard = Guard::new();
        }
    }

    fn send_lease(&mut self, index: usize, local_now: At) {
        let host = &mut self.hosts[index];
        let incarnation = host.incarnation;
        if host.lease.epoch().is_none() {
            let renewal = host.lease.send(local_now);
            if host.lease.attempt_started(renewal) {
                let listed = host
                    .sandboxes
                    .iter()
                    .map(|(id, local)| Listed {
                        sandbox: *id,
                        epoch: local.epoch,
                    })
                    .collect();
                host.registering = Some((renewal.attempt, listed));
            }
            let (attempt, listed) = host.registering.clone().unwrap();
            assert_eq!(attempt, renewal.attempt, "a copy of another attempt");
            // Nothing is added to what the attempt lists, nor any epoch
            // changed, before it is answered. A copy may go (an archive
            // still in flight finds a later owner): the answer's keep for
            // it then changes nothing.
            for (id, local) in &host.sandboxes {
                assert!(
                    listed
                        .iter()
                        .any(|item| item.sandbox == *id && item.epoch == local.epoch),
                    "seed {}: {id:?} on {:?} at {} is not as its registration listed it",
                    self.seed,
                    host.id,
                    local.epoch
                );
            }
            self.send(
                index,
                Event::Register {
                    host: index,
                    incarnation,
                    renewal,
                    listed,
                },
            );
        } else {
            let renewal = host.lease.send(local_now);
            // Stored before it is sent: a restarted agent never takes a
            // request as fresher than the renewals already sent make it.
            host.file = host.lease.record();
            let capacity = host.capacity();
            self.send(
                index,
                Event::Renew {
                    host: index,
                    renewal,
                    capacity,
                    incarnation,
                },
            );
        }
    }

    /// Writes the lease file the guard reads.
    fn write_file(&mut self, index: usize) {
        self.host_note(index, "lease file written");
        let host = &mut self.hosts[index];
        host.file = host.lease.record();
    }

    fn host_registered(
        &mut self,
        index: usize,
        incarnation: u64,
        renewal: Renewal,
        epoch: HostEpoch,
        verdicts: &[(SandboxId, Verdict)],
    ) {
        let host = &mut self.hosts[index];
        if !host.listens() || host.incarnation != incarnation || !host.lease.awaits(renewal) {
            return;
        }
        if host.lease.due() > renewal.sent + TERMS.register_every {
            self.stats.slow_registrations += 1;
        }
        self.hosts[index].registering = None;
        // Drop and refetch before the new deadline lets anything run, and
        // keep nothing the answer does not name.
        let mut refetch = Vec::new();
        let mut kept = BTreeMap::new();
        for (id, verdict) in verdicts {
            match verdict {
                Verdict::Keep { epoch } => {
                    kept.insert(*id, *epoch);
                }
                Verdict::Drop => self.check_drop(index, *id),
                Verdict::SetAside => {
                    self.stats.set_aside += 1;
                    self.host_note(index, &format!("set aside {id:?}"));
                }
                Verdict::Refetch { epoch, from_files } => {
                    refetch.push((*id, *epoch, *from_files));
                }
                Verdict::Reclaim { .. } => unreachable!("the store resolves reclaims"),
            }
        }
        let host = &mut self.hosts[index];
        host.sandboxes.retain(|id, local| {
            kept.get(id).is_some_and(|epoch| {
                local.epoch = *epoch;
                true
            })
        });
        if let Some(traced) = self.trace {
            let what = format!("registered as {epoch:?}; keeps {:?}", kept.get(&traced));
            self.host_note(index, &what);
        }
        if self.hosts[index].lease.registered(renewal, epoch) {
            self.write_file(index);
        }
        for (id, epoch, from_files) in refetch {
            self.host_request(index, None, (Op::Adopt, from_files), id, epoch, 0);
        }
    }

    /// Checks a copy of `id` that host `index` drops as it registers is not
    /// ahead of all else of its sandbox, while the sandbox exists: the
    /// latest run's, with writes its archive lacks.
    fn check_drop(&self, index: usize, id: SandboxId) {
        let host = &self.hosts[index];
        let Some(local) = host.sandboxes.get(&id) else {
            return;
        };
        let latest = self.ghost.last_run.get(&id) == Some(&(host.id, local.epoch));
        let archived = self.objects.get(&id).map_or(0, |pointer| pointer.content);
        if self.rows.contains_key(&id) && latest && local.content > archived {
            self.fail(
                id,
                &format!(
                    "{id:?} dropped on {:?} with {} writes, its archive holding {archived}",
                    host.id, local.content
                ),
            );
        }
    }

    fn host_renewed(&mut self, index: usize, incarnation: u64, renewal: Renewal, accepted: bool) {
        let host = &mut self.hosts[index];
        if !host.listens() || host.incarnation != incarnation {
            return;
        }
        if accepted {
            if host.lease.renewed(renewal) {
                self.write_file(index);
            }
        } else {
            host.lease.refused(renewal);
            self.host_note(index, "renewal refused");
        }
    }

    /// A request from the service, sent under the host's registration
    /// and stamped with its renewal then (`None` for work the host gives
    /// itself); an adopt says whether to take the archive up from its
    /// files alone.
    fn host_request(
        &mut self,
        index: usize,
        sent: Option<(HostEpoch, u64)>,
        (op, from_files): (Op, bool),
        id: SandboxId,
        epoch: OwnerEpoch,
        tries: u32,
    ) {
        let host = &self.hosts[index];
        if !host.listens() || host.stalled_until > self.now {
            return;
        }
        let local_now = host.now(self.now);
        // A request sent under an earlier registration was decided before
        // the service gave up on this host: it holds nothing it asks for.
        let current = sent.is_none_or(|(epoch, _)| host.lease.epoch() == Some(epoch));
        // One held up for longer than the request window may have been
        // given up on already.
        let fresh = sent.is_none_or(|(_, stamp)| host.lease.admits(stamp));
        let answer = if !current || !host.lease.may_run(local_now) {
            Answer::Unavailable
        } else if !fresh {
            Answer::Expired
        } else {
            match op {
                Op::Create => self.host_create(index, id, epoch),
                Op::Wake => self.host_wake(index, id, epoch),
                Op::Adopt => self.host_adopt(index, id, epoch, from_files),
                Op::HandOff => match self.host_release(index, id, epoch) {
                    Some(answer) => answer,
                    None => return,
                },
            }
        };
        let host_id = self.hosts[index].id;
        self.note(
            id,
            &format!("{host_id:?} {op:?} at {epoch} (sent under {sent:?}): {answer:?}"),
        );
        let lease = &self.hosts[index].lease;
        let (host_epoch, seq) = (lease.epoch(), lease.seq());
        self.send(
            index,
            Event::Answered {
                host: index,
                op,
                id,
                epoch,
                answer,
                host_epoch,
                seq,
                tries,
            },
        );
    }

    fn host_create(&mut self, index: usize, id: SandboxId, epoch: OwnerEpoch) -> Answer {
        let host = &mut self.hosts[index];
        if host.sandboxes.contains_key(&id) {
            return Answer::Ok;
        }
        if host.capacity().free_memory_mib < SANDBOX_MIB || self.rng.chance(1, 50) {
            return Answer::Full;
        }
        // Now and then it fails, as a host that cannot fetch the image does.
        if self.rng.chance(1, 40) {
            self.stats.broken_creates += 1;
            return Answer::Broken;
        }
        self.ghost.created_on.entry(id).or_insert(host.id);
        // One in ten is a runner's.
        let mut local = Local::new(epoch, 0, true, id.0.is_multiple_of(10));
        local.start(host.incarnation);
        host.sandboxes.insert(id, local);
        Answer::Ok
    }

    fn host_wake(&mut self, index: usize, id: SandboxId, epoch: OwnerEpoch) -> Answer {
        let host = &mut self.hosts[index];
        let free = host.capacity().free_memory_mib;
        let incarnation = host.incarnation;
        let Some(local) = host.sandboxes.get_mut(&id) else {
            return Answer::NotFound;
        };
        if local.epoch < epoch {
            // The store says this host owns it under a later epoch it never
            // learned: its copy may be behind, so the service adopts it.
            return Answer::NotFound;
        }
        if local.epoch > epoch {
            return Answer::Stale;
        }
        if local.releasing {
            return Answer::Busy;
        }
        if !local.awake && free < SANDBOX_MIB {
            return Answer::Full;
        }
        if !local.awake {
            local.start(incarnation);
        }
        Answer::Ok
    }

    fn host_adopt(
        &mut self,
        index: usize,
        id: SandboxId,
        epoch: OwnerEpoch,
        from_files: bool,
    ) -> Answer {
        let host = &self.hosts[index];
        match host.sandboxes.get(&id) {
            Some(local) if local.epoch == epoch => return Answer::Ok,
            Some(local) if local.epoch > epoch => return Answer::Stale,
            _ => {}
        }
        if host.capacity().free_memory_mib < SANDBOX_MIB {
            return Answer::Full;
        }
        // Claim the pointer: store it again under this epoch.
        let Some(pointer) = self.objects.get(&id).copied() else {
            return Answer::NoArchive;
        };
        if pointer.epoch > epoch {
            return Answer::Stale;
        }
        self.write_pointer(
            id,
            Pointer {
                version: pointer.version + 1,
                epoch,
                content: pointer.content,
            },
        );
        let written = self.ghost.written.insert(id, pointer.content).unwrap_or(0);
        if written > pointer.content {
            // Only writes on a host declared gone may be gone with it.
            let writer = self.ghost.last_run.get(&id).map(|(host, _)| *host);
            if writer.is_none_or(|writer| !self.forsaken.contains(&(id, writer))) {
                self.fail(
                    id,
                    &format!(
                        "{id:?} went back from {written} writes to its archive's {} while {writer:?}, which made them, was not declared gone",
                        pointer.content
                    ),
                );
            }
        }
        if from_files {
            self.stats.adopts_from_files += 1;
        } else if written > pointer.content {
            // Its memory would be of a past its programs had already run
            // through, and told others of.
            self.fail(
                id,
                &format!(
                    "{id:?} restored rewound: archive at {}, but a run wrote up to {written}",
                    pointer.content
                ),
            );
        }
        self.stats.lost_writes += written.saturating_sub(pointer.content);
        self.stats.adopts += 1;
        // Taken up from the store, it is never its only copy.
        let mut local = Local::new(epoch, pointer.content, false, false);
        local.start(self.hosts[index].incarnation);
        self.hosts[index].sandboxes.insert(id, local);
        Answer::Ok
    }

    /// Starts handing a sleeping sandbox off: from now it takes no wakes,
    /// and once its latest state is archived the host forgets it and
    /// answers. Answers at once only to refuse.
    fn host_release(&mut self, index: usize, id: SandboxId, epoch: OwnerEpoch) -> Option<Answer> {
        let Some(local) = self.hosts[index].sandboxes.get_mut(&id) else {
            return Some(Answer::NotFound);
        };
        if local.epoch != epoch {
            return Some(Answer::Stale);
        }
        if local.awake {
            return Some(Answer::Busy);
        }
        local.releasing = true;
        if local.archiving.is_none() {
            self.continue_release(index, id);
        }
        None
    }

    fn continue_release(&mut self, index: usize, id: SandboxId) {
        let Some(local) = self.hosts[index].sandboxes.get(&id).cloned() else {
            return;
        };
        if local.content > local.archived || !self.objects.contains_key(&id) {
            self.begin_archive(index, id);
            return;
        }
        // Only a release of the latest run must carry every write: an
        // older copy whose final archive landed before another host took
        // the sandbox may hear of it late and forget itself.
        let host_id = self.hosts[index].id;
        let current = self
            .ghost
            .last_run
            .get(&id)
            .is_none_or(|&last| last == (host_id, local.epoch));
        let latest = if current {
            self.ghost.written.get(&id).copied().unwrap_or(0)
        } else {
            local.content
        };
        if local.content != latest {
            self.fail(
                id,
                &format!(
                    "{id:?} released from a copy at {} behind its latest run at {latest}",
                    local.content
                ),
            );
        }
        if current && self.objects[&id].content != latest {
            self.fail(
                id,
                &format!(
                    "{id:?} released with writes missing: archive at {}, latest {latest}",
                    self.objects[&id].content
                ),
            );
        }
        self.hosts[index].sandboxes.remove(&id);
        self.stats.moves += 1;
        self.send(
            index,
            Event::Answered {
                host: index,
                op: Op::HandOff,
                id,
                epoch: local.epoch,
                answer: Answer::Ok,
                host_epoch: self.hosts[index].lease.epoch(),
                seq: self.hosts[index].lease.seq(),
                tries: 0,
            },
        );
    }

    /// Starts an archive: it reads the pointer, then publishes on the
    /// version it read. The read itself may be held up for long, past the
    /// host's deadline and a new owner's claim.
    fn begin_archive(&mut self, index: usize, id: SandboxId) {
        let host = &mut self.hosts[index];
        let local = host.sandboxes.get_mut(&id).unwrap();
        // Before the store sees anything of it, its VM's mark goes (a
        // group a VM left behind keeps its own), then its record's.
        if local.awake {
            local.mark = None;
        }
        local.only_copy = false;
        local.archiving = Some(host.clock.read(self.now));
        let (epoch, content, incarnation) = (local.epoch, local.content, host.incarnation);
        let delay = if self.rng.chance(1, 30) {
            5 * SEC + self.rng.below(25 * SEC)
        } else {
            5 * MS + self.rng.below(50 * MS)
        };
        self.at(
            self.now + delay,
            Event::ArchiveReads {
                host: index,
                incarnation,
                id,
                epoch,
                content,
            },
        );
    }

    /// The archive's pointer read: the fence is checked on the exact
    /// version the publish will be conditional on.
    fn archive_reads(
        &mut self,
        index: usize,
        incarnation: u64,
        id: SandboxId,
        epoch: OwnerEpoch,
        content: u64,
    ) {
        // The agent reads the pointer itself: one that stopped reads
        // nothing more.
        let host = &self.hosts[index];
        if !host.listens() || host.incarnation != incarnation {
            return;
        }
        let found = self.objects.get(&id).copied();
        let own = Stamp {
            epoch,
            save: content,
        };
        let read = found.map_or(Found::Nothing, |pointer| Found::Copy(pointer.stamp()));
        match fence(Mutation::Archive(own), read) {
            Fence::Superseded { .. } => {
                // Someone else owns it now.
                self.stats.fenced += 1;
                self.note(id, &format!("fenced on host {index}"));
                let host = &mut self.hosts[index];
                if host
                    .sandboxes
                    .get(&id)
                    .is_some_and(|local| local.epoch == epoch)
                {
                    host.sandboxes.remove(&id);
                }
                return;
            }
            // An earlier try landed, or an overlapping later save did, which
            // holds every write this one does.
            Fence::Done | Fence::Outdated => {
                self.send(
                    index,
                    Event::Published {
                        host: index,
                        incarnation,
                        id,
                        epoch,
                        content,
                        landed: true,
                    },
                );
                return;
            }
            Fence::Write => {}
            Fence::Deleted => unreachable!("nothing deletes here"),
        }
        let version = found.map_or(0, |pointer| pointer.version);
        // The upload takes a while, sometimes very long.
        let delay = if self.rng.chance(1, 50) {
            5 * SEC + self.rng.below(30 * SEC)
        } else {
            50 * MS + self.rng.below(2 * SEC)
        };
        self.at(
            self.now + delay,
            Event::PublishLands {
                host: index,
                incarnation,
                id,
                version,
                epoch,
                content,
            },
        );
    }

    /// The archive's conditional pointer write reaches object storage.
    fn publish_lands(
        &mut self,
        host: usize,
        incarnation: u64,
        id: SandboxId,
        version: u64,
        epoch: OwnerEpoch,
        content: u64,
    ) {
        let current = self.objects.get(&id).map_or(0, |pointer| pointer.version);
        let landed = current == version;
        if !landed {
            self.stats.superseded += 1;
        }
        if landed {
            self.write_pointer(
                id,
                Pointer {
                    version: version + 1,
                    epoch,
                    content,
                },
            );
        }
        self.send(
            host,
            Event::Published {
                host,
                incarnation,
                id,
                epoch,
                content,
                landed,
            },
        );
    }

    fn host_published(
        &mut self,
        index: usize,
        incarnation: u64,
        id: SandboxId,
        epoch: OwnerEpoch,
        content: u64,
        landed: bool,
    ) {
        let host = &mut self.hosts[index];
        if !host.listens() || host.incarnation != incarnation {
            return;
        }
        if let Some(local) = host.sandboxes.get_mut(&id)
            && local.epoch == epoch
        {
            local.archiving = None;
            if landed {
                local.archived = local.archived.max(content);
            }
            if local.releasing && landed {
                self.continue_release(index, id);
            }
        }
    }

    fn set_row(&mut self, id: SandboxId, row: Ownership, why: &str) {
        self.note(id, &format!("row {row:?}: {why}"));
        if let (Some(Some(owner)), None) = (self.rows.get(&id).map(|old| old.owner), row.owner) {
            self.left.insert(id, (owner, row.epoch));
        }
        self.rows.insert(id, row);
    }

    fn write_pointer(&mut self, id: SandboxId, pointer: Pointer) {
        self.note(id, &format!("pointer {pointer:?}"));
        // A pointer's stamp never goes back: no former owner publishes
        // over a new one, and no older save over a newer one.
        if let Some(old) = self.objects.get(&id).copied()
            && pointer.stamp() < old.stamp()
        {
            self.fail(
                id,
                &format!("{:?} published over {:?}", pointer.stamp(), old.stamp()),
            );
        }
        self.objects.insert(id, pointer);
    }

    fn agent_starts(&mut self, index: usize) {
        self.host_note(index, "agent starts");
        let host = &mut self.hosts[index];
        if !host.machine_up || host.agent_up {
            return;
        }
        host.agent_up = true;
        host.incarnation += 1;
        host.lease = HostLease::resume(TERMS, host.file, self.rng.next_u64());
        host.registering = None;
        // Its recovery marks the VMs it takes back as their records say.
        let incarnation = host.incarnation;
        for local in host.sandboxes.values_mut() {
            local.archiving = None;
            if local.awake {
                local.mark = local.only_copy.then_some(incarnation);
            }
        }
    }

    /// The machine suspends: the sleep hook marks it and waits for the VMs
    /// to freeze first, then nothing runs and nothing reaches it.
    fn suspend(&mut self, index: usize, span: u64) {
        self.host_note(index, &format!("suspends for {}s", span / SEC));
        self.stats.suspends += 1;
        let until = self.now + span;
        let host = &mut self.hosts[index];
        host.suspending = true;
        host.kernel.freezing = true;
        host.vms_frozen();
        host.suspended_until = Some(until);
        host.cut_until = host.cut_until.max(until);
        // The watchdog's clock stops while suspended: it fires as much
        // later. Nothing steps meanwhile, so shifting it now is the same.
        host.fed += span;
        self.at(until, Event::Resume(index));
    }

    /// The machine resumes. Its boot clock counted the suspend; the
    /// watchdog's did not. The sleep hook lifts its mark.
    fn resume(&mut self, index: usize) {
        let host = &mut self.hosts[index];
        if host.suspended_until.take().is_none() {
            return;
        }
        host.suspending = false;
        self.host_note(index, "resumes");
    }

    fn power_off(&mut self, index: usize) {
        self.host_note(index, "power off");
        let host = &mut self.hosts[index];
        host.machine_up = false;
        host.agent_up = false;
        // The VMs' groups go with the machine.
        for local in host.sandboxes.values_mut() {
            local.end();
            local.mark = None;
        }
    }

    fn power_on(&mut self, index: usize) {
        let now = self.now;
        let host = &mut self.hosts[index];
        if host.machine_up || host.dead {
            return;
        }
        host.machine_up = true;
        // A reboot restarts the boot clock and empties /run.
        host.clock.boot = now;
        host.clock.offset = SEC;
        host.file = LeaseRecord::NONE;
        host.lease = HostLease::new(TERMS, self.rng.next_u64());
        host.guard = Guard::new();
        host.kernel = Kernel::default();
        host.fed = now;
        host.stalled_until = 0;
        host.suspended_until = None;
        host.suspending = false;
        host.handing_over = false;
        host.registering = None;
        host.incarnation += 1;
        host.agent_up = true;
        for local in host.sandboxes.values_mut() {
            local.end();
            local.mark = None;
            local.archiving = None;
        }
    }

    // The store and service.

    fn store_register(
        &mut self,
        index: usize,
        incarnation: u64,
        renewal: Renewal,
        listed: &[Listed],
    ) {
        let id = self.hosts[index].id;
        if let Some(row) = self.host_rows.get(&id)
            && row.state == HostState::Live
        {
            // Another copy of the attempt this registration answered: the
            // same answer again.
            if row.attempt == renewal.attempt {
                let (epoch, verdicts) = (row.epoch, row.answer.clone());
                self.send(
                    index,
                    Event::Registered {
                        host: index,
                        incarnation,
                        renewal,
                        epoch,
                        verdicts,
                    },
                );
                return;
            }
            // A host registers again only once its last registration
            // lapsed: until then that one may still be running its VMs.
            self.send(
                index,
                Event::Renewed {
                    host: index,
                    incarnation,
                    renewal,
                    accepted: false,
                },
            );
            return;
        }
        let epoch = HostEpoch(self.next_host_epoch);
        self.next_host_epoch += 1;
        let renewals = self.host_rows.get(&id).map_or(0, |row| row.renewals) + 1;
        let mut verdicts = Vec::new();
        for item in listed {
            let row = self.rows.get(&item.sandbox).copied();
            let declared = self.declared.get(&item.sandbox).copied();
            let left = self
                .left
                .get(&item.sandbox)
                .filter(|(host, _)| *host == id)
                .map(|(_, epoch)| *epoch);
            let verdict = match reconcile(id, item.epoch, row, declared, left) {
                Verdict::Reclaim { change } => {
                    // The only writer in this store; a real one retries.
                    assert_eq!(row, Some(change.expect));
                    self.set_row(item.sandbox, change.set, "reclaimed");
                    self.declared.remove(&item.sandbox);
                    self.forsaken.remove(&(item.sandbox, id));
                    self.stats.reclaims += 1;
                    Verdict::Keep {
                        epoch: change.set.epoch,
                    }
                }
                verdict => verdict,
            };
            verdicts.push((item.sandbox, verdict));
        }
        // What waited for it that it no longer has goes on from the store.
        let gone: Vec<(SandboxId, Ownership)> = self
            .rows
            .iter()
            .filter(|(sandbox, row)| {
                row.owner == Some(id) && !listed.iter().any(|item| item.sandbox == **sandbox)
            })
            .map(|(sandbox, row)| (*sandbox, *row))
            .collect();
        for (sandbox, row) in gone {
            self.set_row(sandbox, row.lose().set, "cleared: back without it");
        }
        self.host_rows.insert(
            id,
            HostRow {
                epoch,
                state: HostState::Live,
                renewals,
                seq: 0,
                attempt: renewal.attempt,
                answer: verdicts.clone(),
            },
        );
        let info = HostInfo {
            zone: ZoneId(u16::try_from(index % 3).unwrap()),
            class: ClassId(0),
            huge_pages: false,
            offers: compute_fleet::Offers::NONE,
        };
        let state = self.placed_as(id);
        self.fleet
            .upsert(id, info, state, self.hosts[index].capacity());
        self.send(
            index,
            Event::Registered {
                host: index,
                incarnation,
                renewal,
                epoch,
                verdicts,
            },
        );
    }

    /// The state placement has host `id` in while it is not given up on:
    /// one that comes back is still draining, if it was.
    fn placed_as(&self, id: HostId) -> HostState {
        if self.draining.contains(&id) {
            HostState::Draining
        } else {
            HostState::Live
        }
    }

    fn store_renew(
        &mut self,
        index: usize,
        renewal: Renewal,
        capacity: Capacity,
        incarnation: u64,
    ) {
        let id = self.hosts[index].id;
        let accepted = match self.host_rows.get_mut(&id) {
            Some(row) if Some(row.epoch) == renewal.epoch && row.state == HostState::Live => {
                row.renewals += 1;
                row.seq = row.seq.max(renewal.seq);
                true
            }
            _ => false,
        };
        if accepted {
            self.fleet.update(id, capacity);
        }
        self.send(
            index,
            Event::Renewed {
                host: index,
                incarnation,
                renewal,
                accepted,
            },
        );
    }

    /// The leader watches renewal counts on its own clock (true time here)
    /// and gives up on hosts whose count stood still for T plus the margin.
    fn recovery(&mut self) {
        self.at(self.now + 250 * MS, Event::Recovery);
        let now = At::from_duration(Duration::from_nanos(self.now));
        for (id, row) in &self.host_rows {
            if row.state == HostState::Live {
                self.expiry.observe(*id, row.renewals, now);
            }
        }
        let lost: Vec<(HostId, u64)> = self.expiry.expired(now).collect();
        for (host, renewals) in lost {
            self.expiry.forget(host);
            let row = self.host_rows.get_mut(&host).unwrap();
            // Conditional on the count it watched: a renewal since saves it.
            if row.state != HostState::Live || row.renewals != renewals {
                continue;
            }
            row.state = HostState::Lost;
            self.fleet.set_state(host, HostState::Lost);
            if let Some(&last) = self.ghost.host_last_run.get(&host) {
                let gap = self.now.saturating_sub(last);
                assert!(last < self.now, "{host:?} ran a VM as it was given up on");
                let min = self.stats.min_stop_gap_ns.get_or_insert(gap);
                *min = (*min).min(gap);
            }
            // Its sandboxes wait for it: it may come back with copies
            // newer than the store's.
            self.stats.recoveries += 1;
        }
    }

    /// An operator declares host `host`, given up on, gone: its sandboxes
    /// go on from the store's copies.
    fn declare_gone(&mut self, host: HostId) {
        if self
            .host_rows
            .get(&host)
            .is_none_or(|row| row.state != HostState::Lost)
        {
            return;
        }
        self.host_note(usize::try_from(host.0).unwrap(), "declared gone");
        let owned: Vec<(SandboxId, Ownership)> = self
            .rows
            .iter()
            .filter(|(_, row)| row.owner == Some(host))
            .map(|(id, row)| (*id, *row))
            .collect();
        for (id, row) in owned {
            let set = row.lose().set;
            self.set_row(id, set, "cleared: host declared gone");
            self.declared.insert(id, set.epoch);
            self.forsaken.insert((id, host));
        }
        self.stats.declarations += 1;
    }

    fn client(&mut self) {
        self.at(self.now + 20 * MS, Event::Client);
        let created = usize::try_from(self.next_sandbox - 1).unwrap();
        if created < self.params.sandboxes && self.rng.chance(1, 2) {
            let id = SandboxId(self.next_sandbox);
            self.next_sandbox += 1;
            self.place_and_send(id, None, Op::Create, 0);
            return;
        }
        if created == 0 {
            return;
        }
        let id = SandboxId(1 + u128::from(self.rng.below(created as u64)));
        if self.faults && self.rng.chance(1, 20) {
            self.move_one(id);
        } else {
            self.wake(id, 0);
        }
    }

    fn wake(&mut self, id: SandboxId, tries: u32) {
        let Some(row) = self.rows.get(&id).copied() else {
            return;
        };
        match row.owner {
            // Its host was given up on: it waits for it to come back.
            Some(owner) if self.lost(owner) => {}
            // A draining owner hands it off instead, unless the replica the
            // wake came to has not heard it drains.
            Some(owner) if self.draining.contains(&owner) && self.rng.chance(3, 4) => {
                self.request(owner, Op::HandOff, id, row.epoch, tries);
            }
            Some(owner) => self.request(owner, Op::Wake, id, row.epoch, tries),
            // Only an archive can come back elsewhere. Without one, the
            // only copy is on the host that lost it: wait for it to return.
            None if self.objects.contains_key(&id) => {
                self.place_and_send(id, Some(row), Op::Adopt, tries);
            }
            None => {}
        }
    }

    fn move_one(&mut self, id: SandboxId) {
        if let Some(row) = self.rows.get(&id).copied()
            && let Some(owner) = row.owner
            && !self.lost(owner)
        {
            self.request(owner, Op::HandOff, id, row.epoch, 0);
        }
    }

    /// Whether the store gave up on `host`.
    fn lost(&self, host: HostId) -> bool {
        self.host_rows
            .get(&host)
            .is_some_and(|row| row.state == HostState::Lost)
    }

    fn request(&mut self, host: HostId, op: Op, id: SandboxId, epoch: OwnerEpoch, tries: u32) {
        let index = usize::try_from(host.0).unwrap();
        // Sent under the registration the store holds now, stamped with the
        // host's latest renewal.
        let Some((host_epoch, stamp)) = self.host_rows.get(&host).map(|row| (row.epoch, row.seq))
        else {
            return;
        };
        if op.takes() {
            if self.draining.contains(&host) {
                self.fail(id, &format!("{id:?} given to {host:?}, which is draining"));
            }
            self.sends.entry(id).or_default().send(epoch, stamp);
        }
        let from_files = op == Op::Adopt && !self.rows.get(&id).is_some_and(|row| row.whole_copy());
        self.send(
            index,
            Event::Request {
                host: index,
                host_epoch,
                stamp,
                op,
                id,
                epoch,
                from_files,
                tries,
            },
        );
    }

    /// Places a new sandbox, or one nobody owns, and sends it there.
    fn place_and_send(&mut self, id: SandboxId, row: Option<Ownership>, op: Op, tries: u32) {
        let demand = Demand {
            memory_mib: SANDBOX_MIB,
            memory_max_mib: SANDBOX_MIB,
            cpu_millis: 0,
            vcpus: 0,
            disk_mib: 1,
            reach: compute_fleet::Offers::NONE,
            prefer: Prefer::Any,
        };
        let Some(placement) = self.fleet.place(&demand, &HashSet::new(), &mut self.rng) else {
            return;
        };
        self.fleet.reserve(placement, &demand);
        let set = match row {
            None => Ownership::created(placement.host),
            Some(row) => row.give(placement.host).set,
        };
        self.set_row(id, set, "placed");
        self.request(placement.host, op, id, set.epoch, tries);
    }

    #[expect(clippy::too_many_arguments, reason = "one per field of the answer")]
    fn service_answer(
        &mut self,
        host: usize,
        op: Op,
        id: SandboxId,
        epoch: OwnerEpoch,
        answer: Answer,
        at: AnsweredAt,
        tries: u32,
    ) {
        let host_id = self.hosts[host].id;
        let Some(row) = self.rows.get(&id).copied() else {
            return;
        };
        if op == Op::Create && answer == Answer::Ok {
            self.confirmed.insert(id);
        }
        let archived = self.objects.contains_key(&id);
        let next = answered(
            self.sends.entry(id).or_default(),
            TERMS,
            (op, host_id, epoch),
            answer.outcome(),
            at,
            row,
            archived,
        );
        match next {
            // The model places without excluding hosts that refused, so it
            // stops after a few.
            Next::PlaceElsewhere if tries < MODEL_TRIES => {
                self.place_and_send(id, Some(row), op, tries + 1);
            }
            Next::Nothing | Next::PlaceElsewhere => {}
            // The host holds nothing of it under this epoch: it finished a
            // hand-off the service has not heard of yet, or its copy is
            // behind. Adopt the archive there under a new epoch, so that a
            // late answer about the old one cannot touch the new.
            // The store refuses that for a draining host, which is asked to
            // hand it off instead: it holds nothing, so that clears it.
            Next::AdoptHere(_) if self.draining.contains(&host_id) => {
                self.request(host_id, Op::HandOff, id, epoch, tries);
            }
            Next::AdoptHere(change) => {
                self.set_row(id, change.set, "given back: not found");
                self.request(host_id, Op::Adopt, id, change.set.epoch, tries);
            }
            Next::Clear(change) => {
                let why = if answer == Answer::Ok {
                    "cleared: handed off"
                } else {
                    "cleared: not found"
                };
                self.set_row(id, change.set, why);
                if self.draining.contains(&host_id) {
                    self.stats.left_draining += 1;
                }
            }
            // It exists nowhere: no host holds a copy and nothing is
            // archived, or forgetting it loses it.
            Next::Forget => {
                let held = self
                    .hosts
                    .iter()
                    .find(|host| !host.dead && host.sandboxes.contains_key(&id));
                if let Some(host) = held {
                    self.fail(
                        id,
                        &format!("{id:?} forgotten while {:?} holds it", host.id),
                    );
                }
                if self.objects.contains_key(&id) || self.confirmed.contains(&id) {
                    self.fail(id, &format!("{id:?} forgotten though it was made"));
                }
                self.note(id, "forgotten: exists nowhere");
                self.rows.remove(&id);
                self.sends.remove(&id);
                self.stats.forgotten += 1;
            }
        }
    }

    // Faults.

    fn fault(&mut self) {
        if !self.faults {
            return;
        }
        let next = self.now + SEC + self.rng.below(4 * SEC);
        self.at(next, Event::Fault);
        let index = self.rng.index(self.hosts.len());
        if self.hosts[index].dead {
            return;
        }
        match self.rng.below(13) {
            0..=4 => {
                let span = 2 * SEC + self.rng.below(40 * SEC);
                self.hosts[index].cut_until = self.now + span;
                self.host_note(index, &format!("cut off for {}s", span / SEC));
            }
            8 => {
                // The agent and the guard get no processor time; VMs run on.
                let span = SEC + self.rng.below(20 * SEC);
                self.hosts[index].stalled_until = self.now + span;
                self.host_note(index, &format!("stalled for {}s", span / SEC));
            }
            9 if self.rng.chance(1, 5) => self.at(self.now, Event::NewLeader),
            9 if self.hosts[index].machine_up && self.hosts[index].suspended_until.is_none() => {
                let span = 2 * SEC + self.rng.below(60 * SEC);
                self.suspend(index, span);
            }
            5..=7 => {
                let host = &mut self.hosts[index];
                if host.agent_up {
                    host.agent_up = false;
                    let back = self.now + SEC / 2 + self.rng.below(20 * SEC);
                    self.at(back, Event::AgentStarts(index));
                }
            }
            9 => {}
            // An operator declares a host given up on gone, rightly or not.
            // An operator drains a host, and undrains it later.
            12 => {
                let id = self.hosts[index].id;
                if self.draining.len() < self.hosts.len() / 4 && self.draining.insert(id) {
                    if self.fleet.get(id).is_some() && !self.lost(id) {
                        self.fleet.set_state(id, HostState::Draining);
                    }
                    self.host_note(index, "draining");
                    self.stats.drains += 1;
                    let back = self.now + 10 * SEC + self.rng.below(60 * SEC);
                    self.at(back, Event::Undrain(index));
                }
            }
            10 if self.lost(self.hosts[index].id) => self.declare_gone(self.hosts[index].id),
            _ => {
                if !self.hosts[index].machine_up {
                    return;
                }
                self.power_off(index);
                if self.rng.chance(15, 100) {
                    self.hosts[index].dead = true;
                } else {
                    let back = self.now + 5 * SEC + self.rng.below(60 * SEC);
                    self.at(back, Event::PowerOn(index));
                }
            }
        }
    }

    fn undrain(&mut self, index: usize) {
        let id = self.hosts[index].id;
        if self.draining.remove(&id) {
            if self.fleet.get(id).is_some() && !self.lost(id) {
                self.fleet.set_state(id, HostState::Live);
            }
            self.host_note(index, "undrained");
        }
    }

    /// Ends every fault but deaths and lets the fleet settle.
    fn heal(&mut self) {
        self.faults = false;
        for index in 0..self.hosts.len() {
            self.undrain(index);
            let host = &mut self.hosts[index];
            host.cut_until = 0;
            host.stalled_until = 0;
            if host.dead {
                continue;
            }
            if host.suspended_until.is_some() {
                self.resume(index);
            }
            if !self.hosts[index].machine_up {
                self.power_on(index);
            } else if !self.hosts[index].agent_up {
                self.agent_starts(index);
            }
        }
    }
}

fn simulate(seed: u64, params: Params) -> Stats {
    let mut sim = Sim::new(seed, params);
    sim.run_until(params.seconds * SEC);
    sim.heal();
    let settle = sim.now + 60 * SEC;
    sim.run_until(settle);
    // What waits for hosts that died for good goes on once they are
    // declared gone.
    for index in 0..sim.hosts.len() {
        if sim.hosts[index].dead {
            sim.declare_gone(sim.hosts[index].id);
        }
    }
    // Wake everything, more than once to ride out lost messages.
    let ids: Vec<SandboxId> = sim.rows.keys().copied().collect();
    for round in 0..4 {
        for &id in &ids {
            sim.wake(id, 0);
        }
        let until = sim.now + 5 * SEC + round * SEC;
        sim.run_until(until);
    }
    let mut gone = 0;
    for (&id, row) in &sim.rows {
        let owner = row
            .owner
            .map(|host| &sim.hosts[usize::try_from(host.0).unwrap()]);
        let runs = owner
            .and_then(|host| host.sandboxes.get(&id))
            .is_some_and(|local| local.epoch == row.epoch && local.awake);
        if runs || !sim.confirmed.contains(&id) {
            // Running, or a create the client never saw succeed.
            continue;
        }
        // Only a sandbox never archived, last run on a host that died, may
        // be gone.
        let last = sim
            .ghost
            .last_run
            .get(&id)
            .map(|(host, _)| *host)
            .or_else(|| sim.ghost.created_on.get(&id).copied());
        let died = last.is_some_and(|host| sim.hosts[usize::try_from(host.0).unwrap()].dead);
        if sim.objects.contains_key(&id) || !died {
            sim.fail(
                id,
                &format!(
                    "{id:?} did not come back: archive {:?}, row {row:?}, on its owner {:?}, last run on {last:?}",
                    sim.objects.get(&id),
                    owner.and_then(|host| host.sandboxes.get(&id)),
                ),
            );
        }
        gone += 1;
    }
    // Each one lost was checked above to be allowed to be; this only
    // catches a run whose faults left too little to check (seed 767 of the
    // drifting run loses 11 of 200 to two hosts that died for good).
    assert!(
        gone * 10 <= ids.len(),
        "seed {seed}: {gone} of {} lost",
        ids.len()
    );
    // Every surviving copy runs on one host only.
    let mut holders: BTreeMap<SandboxId, usize> = BTreeMap::new();
    for host in sim.hosts.iter().filter(|host| !host.dead) {
        for (id, local) in &host.sandboxes {
            if local.awake && host.vms_run() {
                *holders.entry(*id).or_default() += 1;
            }
        }
    }
    assert!(
        holders.values().all(|&count| count == 1),
        "seed {seed}: a sandbox runs twice"
    );
    sim.stats.dead_hosts = sim.hosts.iter().filter(|host| host.dead).count() as u64;
    sim.stats.lost_sandboxes = gone as u64;
    sim.stats
}

fn seeds() -> impl Iterator<Item = u64> {
    let count = std::env::var("FLEET_SIM_SEEDS").map_or(6, |value| value.parse().unwrap());
    let first = std::env::var("FLEET_SIM_FIRST_SEED").map_or(1, |value| value.parse().unwrap());
    first..first + count
}

/// Runs every seed and checks that a host given up on had stopped its VMs
/// at least what the lease terms leave to spare before: with no time to
/// stop the machine here and the service's clock exact, the term and
/// margin less the term and watchdog on the slowest host clock, less the
/// steps' granularity.
fn run_seeds(params: Params) -> Stats {
    let mut total = Stats::default();
    for seed in seeds() {
        let stats = simulate(seed, params);
        total.recoveries += stats.recoveries;
        total.reclaims += stats.reclaims;
        total.adopts += stats.adopts;
        total.adopts_from_files += stats.adopts_from_files;
        total.moves += stats.moves;
        total.fenced += stats.fenced;
        total.lost_writes += stats.lost_writes;
        total.superseded += stats.superseded;
        total.watchdog_reboots += stats.watchdog_reboots;
        total.kills += stats.kills;
        total.only_copy_runs += stats.only_copy_runs;
        total.orphaned_runs += stats.orphaned_runs;
        total.handovers += stats.handovers;
        total.suspends += stats.suspends;
        total.slow_registrations += stats.slow_registrations;
        total.declarations += stats.declarations;
        total.set_aside += stats.set_aside;
        total.drains += stats.drains;
        total.left_draining += stats.left_draining;
        total.dead_hosts += stats.dead_hosts;
        total.lost_sandboxes += stats.lost_sandboxes;
        total.broken_creates += stats.broken_creates;
        total.forgotten += stats.forgotten;
        if let Some(gap) = stats.min_stop_gap_ns {
            let min = total.min_stop_gap_ns.get_or_insert(gap);
            *min = (*min).min(gap);
        }
    }
    let slowest = 1_000_000 - i128::from(params.max_ppm);
    let host =
        i128::try_from((TERMS.term + TERMS.watchdog).as_nanos()).unwrap() * 1_000_000 / slowest;
    let spare = i128::try_from((TERMS.term + TERMS.margin).as_nanos()).unwrap() - host;
    assert!(
        spare > 0,
        "the simulated clocks are outside the lease terms"
    );
    if let Some(gap) = total.min_stop_gap_ns {
        assert!(
            i128::from(gap + 3 * TICK_NS) >= spare,
            "a VM ran {gap} ns before its host was given up on; the terms leave {spare} ns"
        );
    }
    if std::env::var_os("FLEET_SIM_PRINT").is_some() {
        eprintln!("{params:?}: {total:?}, spare {spare} ns");
    }
    total
}

#[test]
fn the_protocol_keeps_every_sandbox_on_one_host_through_faults() {
    let total = run_seeds(Params {
        hosts: 16,
        sandboxes: 600,
        seconds: 600,
        max_ppm: 500,
    });
    // The run exercised every path it checks.
    assert!(
        total.recoveries > 0 && total.reclaims > 0 && total.adopts > 0,
        "{total:?}"
    );
    // Both kinds of adopt happened: from a handed-off archive's memory and
    // from a lost owner's files.
    assert!(
        total.adopts_from_files > 0 && total.adopts > total.adopts_from_files,
        "{total:?}"
    );
    assert!(
        total.moves > 0 && total.fenced > 0 && total.superseded > 0,
        "{total:?}"
    );
    assert!(
        total.watchdog_reboots > 0 && total.kills > 0 && total.suspends > 0,
        "{total:?}"
    );
    assert!(
        total.slow_registrations > 0 && total.min_stop_gap_ns.is_some(),
        "{total:?}"
    );
    // Hosts were declared gone, and some came back to set copies aside.
    assert!(total.declarations > 0 && total.set_aside > 0, "{total:?}");
    // Hosts drained, and sandboxes left them.
    assert!(total.drains > 0 && total.left_draining > 0, "{total:?}");
    // Only copies ran on past their hosts' deadlines, some with their
    // marks orphaned by an agent restart, and guards handed over.
    assert!(
        total.only_copy_runs > 0 && total.orphaned_runs > 0 && total.handovers > 0,
        "{total:?}"
    );
    // Hosts failed creates, and the wakes that found them nowhere forgot
    // them rather than asking their hosts again.
    assert!(total.broken_creates > 0 && total.forgotten > 0, "{total:?}");
}

#[test]
fn clocks_drifting_as_far_as_the_terms_allow_stay_safe() {
    // 1 %: a hundred times what an unsynchronised server clock drifts.
    let total = run_seeds(Params {
        hosts: 8,
        sandboxes: 200,
        seconds: 300,
        max_ppm: i64::from(TERMS.rate_error_ppm),
    });
    assert!(total.recoveries > 0, "{total:?}");
}
