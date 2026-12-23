//! A nearly full host over hours: sandboxes that come, work, sleep and wake
//! as people and CI jobs use them, with checkpoints while they run. A
//! model of the drive beside the core knows what every file takes, so the
//! simulation tells three things apart: whether the drive ever ran out,
//! what was refused, and how long a running sandbox went without a copy.

use std::collections::BTreeMap;
use std::time::Duration;

use compute_core::{
    Action, At, CreateRoom, DiskPolicy, DiskSpace, Durability, HoldId, Host, HostPolicy, Input,
    Level, Notice, OpId, Outcome, Priority, Resource, SandboxId, Size, SleepPolicy, SleepRules,
    State, Step, StepLimits,
};

const GIB: u64 = 1 << 30;
const MIB: u64 = 1 << 20;
/// The most one sandbox's disk may take.
const DISK: u64 = 24 * GIB;
/// The most one save writes.
const SAVE: u64 = 4 * GIB;
const RESERVE: u64 = 40 * GIB;
const EVERY: Duration = Duration::from_secs(600);

/// A `SplitMix64` generator: small, seeded and good enough for test histories.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: u64) -> u64 {
        if n == 0 { 0 } else { self.next() % n }
    }

    fn between(&mut self, low: u64, high: u64) -> u64 {
        low + self.below(high - low + 1)
    }
}

/// The clone a checkpoint copies.
#[derive(Clone, Copy, Debug)]
struct Clone {
    /// What the disk held alone when it was made, and shares since.
    shared: u64,
    /// What the clone holds alone: blocks the guest wrote over since.
    alone: u64,
}

/// One sandbox: its files on the drive and what its user does.
#[derive(Debug)]
struct Model {
    /// What its disk holds alone, or shares with its clone alone.
    disk: u64,
    /// A memory image on the drive.
    image: u64,
    /// Its copy in object storage holds this much disk.
    stored: u64,
    clone: Option<Clone>,
    /// Bytes its guest writes in a second while it runs.
    rate: u64,
    /// When its user stops, or comes back.
    turns: u64,
    used: bool,
    /// A CI job: it goes for good once done.
    job: bool,
    /// Since when it runs with no copy newer.
    copied: Option<u64>,
}

/// What a step that runs is to do, when it ends.
#[derive(Clone, Copy, Debug)]
struct Running {
    sandbox: SandboxId,
    step: Step,
    ends: u64,
    /// When it makes its clone, for a checkpoint.
    clones: u64,
    cancelled: bool,
}

/// What the host is offered.
#[derive(Clone, Copy, Debug)]
pub struct Load {
    /// The drive.
    pub drive: u64,
    /// People's sandboxes, which sleep and wake.
    pub people: u64,
    /// Seconds between CI jobs on average.
    pub job_every: u64,
}

/// What came of it.
#[derive(Clone, Copy, Debug, Default)]
pub struct Found {
    pub creates: u64,
    pub creates_refused: u64,
    pub wakes: u64,
    pub wakes_refused: u64,
    /// Those of them refused for the room a late checkpoint keeps.
    pub wakes_held: u64,
    /// The longest a waking sandbox waited for the disk, in seconds.
    pub wake_waited: u64,
    pub checkpoints: u64,
    pub cancelled: u64,
    /// The longest a sandbox ran with no newer copy, in seconds.
    pub uncopied: u64,
    /// Running sandboxes with no copy newer than twice the interval, in
    /// sandbox seconds, of all that ran.
    pub late: u64,
    pub ran: u64,
}

struct Sim {
    host: Host,
    rng: Rng,
    second: u64,
    load: Load,
    models: BTreeMap<SandboxId, Model>,
    steps: BTreeMap<OpId, Running>,
    /// Creates waiting for a reading, since when.
    creating: BTreeMap<SandboxId, u64>,
    waking: BTreeMap<SandboxId, u64>,
    next: u128,
    found: Found,
}

fn person() -> SleepPolicy {
    SleepPolicy::new(SleepRules {
        pause_after: Some(Duration::from_secs(30)),
        save_after: Some(Duration::from_secs(120)),
        keep_memory: true,
        archive_after: Some(Duration::from_secs(300)),
        checkpoint_every: Some(EVERY),
        ..SleepRules::NEVER
    })
    .unwrap()
}

fn job() -> SleepPolicy {
    SleepPolicy::new(SleepRules {
        checkpoint_every: Some(EVERY),
        ..SleepRules::NEVER
    })
    .unwrap()
}

const SIZE: Size = Size {
    request: 0,
    limit: 4 * GIB,
    cpu: 0,
    vcpus: 0,
    save: SAVE,
    disk: DISK,
    fetch: SAVE,
};

fn hold(sandbox: SandboxId) -> Input {
    Input::Hold {
        sandbox,
        hold: HoldId(1),
        until: None,
        priority: Priority::Interactive,
    }
}

fn wants(key: SandboxId, disk: DiskSpace) -> Input {
    Input::Wants {
        key,
        disk,
        create: true,
    }
}

impl Sim {
    fn new(seed: u64, load: Load) -> Self {
        let host = Host::new(HostPolicy {
            limits: StepLimits::uniform(4),
            disk: Some(DiskPolicy {
                reserve: RESERVE,
                reserve_inodes: 0,
            }),
            ..HostPolicy::default()
        })
        .unwrap();
        let mut sim = Self {
            host,
            rng: Rng(seed),
            second: 0,
            load,
            models: BTreeMap::new(),
            steps: BTreeMap::new(),
            creating: BTreeMap::new(),
            waking: BTreeMap::new(),
            next: 0,
            found: Found::default(),
        };
        sim.sample();
        for _ in 0..load.people {
            let disk = sim.rng.between(2, 14) * GIB;
            let turns = sim.rng.below(3600);
            let id = sim.model(disk, turns, false);
            sim.models.get_mut(&id).unwrap().stored = disk;
            sim.add(id, State::new(Level::Remote, Durability::Remote, false));
        }
        sim
    }

    fn model(&mut self, disk: u64, turns: u64, job: bool) -> SandboxId {
        self.next += 1;
        let id = SandboxId(self.next);
        // Most write little; some, as builds do, a lot.
        let rate = if self.rng.below(4) == 0 {
            self.rng.between(8, 40) * MIB
        } else {
            self.rng.between(0, 2 * MIB)
        };
        self.models.insert(
            id,
            Model {
                disk: if job { disk } else { 0 },
                image: 0,
                stored: 0,
                clone: None,
                rate,
                turns,
                used: job,
                job,
                copied: None,
            },
        );
        id
    }

    fn add(&mut self, sandbox: SandboxId, state: State) {
        let policy = if self.models[&sandbox].job {
            job()
        } else {
            person()
        };
        self.send(vec![Input::Add {
            sandbox,
            state,
            policy,
            size: SIZE,
            last_activity: At::from_duration(Duration::from_secs(self.second)),
        }]);
    }

    /// What every file takes of the drive.
    fn taken(&self) -> u64 {
        self.models
            .values()
            .map(|model| model.disk + model.image + model.clone.map_or(0, |clone| clone.alone))
            .sum()
    }

    fn send(&mut self, inputs: Vec<Input>) {
        let mut out = Vec::new();
        let now = At::from_duration(Duration::from_secs(self.second));
        self.host.handle_all(now, inputs, &mut out);
        for action in out {
            match action {
                Action::Start { sandbox, op, step } => self.start(sandbox, op, step),
                Action::Cancel { op, .. } => {
                    if let Some(running) = self.steps.get_mut(&op) {
                        running.cancelled = true;
                        // A clone being made is waited for.
                        running.ends = running.ends.min(running.clones.max(self.second) + 1);
                    }
                }
                Action::Notify {
                    sandbox,
                    notice: Notice::HostFull { resource, .. },
                } if self.waking.contains_key(&sandbox) => {
                    self.found.wakes_held += u64::from(resource == Resource::LateCheckpoint);
                    self.refused(sandbox);
                }
                _ => {}
            }
        }
    }

    /// Another host takes `sandbox`, whose wake found no room: its user is
    /// back here another time.
    fn refused(&mut self, sandbox: SandboxId) {
        self.found.wakes_refused += 1;
        self.waking.remove(&sandbox);
        let model = self.models.get_mut(&sandbox).unwrap();
        model.used = false;
        model.turns = self.second + 60 * self.rng.between(5, 90);
        self.send(vec![Input::LetGo { sandbox }]);
    }

    fn start(&mut self, sandbox: SandboxId, op: OpId, step: Step) {
        let model = &self.models[&sandbox];
        let gib = model.disk.max(model.stored) / GIB;
        let clones = self.second + self.rng.between(1, 8);
        let takes = match step {
            Step::Checkpoint => clones - self.second + self.rng.between(5, 60) + 4 * gib,
            Step::Archive => self.rng.between(5, 60) + 4 * gib,
            Step::Fetch => 2 + 3 * gib,
            Step::Save => self.rng.between(5, 20),
            _ => 1,
        };
        self.steps.insert(
            op,
            Running {
                sandbox,
                step,
                ends: self.second + takes,
                clones,
                cancelled: false,
            },
        );
    }

    fn finish(&mut self, op: OpId, running: Running) {
        self.steps.remove(&op);
        let Some(model) = self.models.get_mut(&running.sandbox) else {
            return;
        };
        let done = !running.cancelled;
        match running.step {
            Step::Checkpoint => {
                model.clone = None;
                if done {
                    self.found.checkpoints += 1;
                    model.copied = Some(self.second);
                    model.stored = model.disk;
                } else {
                    self.found.cancelled += 1;
                }
            }
            Step::Save if done => model.image = SAVE / 2,
            Step::Archive if done => model.stored = model.disk,
            Step::Evict => (model.disk, model.image) = (0, 0),
            Step::Fetch if done => {
                (model.disk, model.image) = (model.stored, SAVE / 2);
            }
            Step::Boot | Step::Restore | Step::Resume => {
                model.copied = Some(self.second);
                if let Some(since) = self.waking.remove(&running.sandbox) {
                    let waited = self.second - since;
                    self.found.wake_waited = self.found.wake_waited.max(waited);
                }
            }
            _ => {}
        }
        if running.step == Step::Resume || running.step == Step::Restore {
            model.image = 0;
        }
        let mut inputs = vec![Input::Finished {
            sandbox: running.sandbox,
            op,
            outcome: if done {
                Outcome::Done
            } else {
                Outcome::Cancelled
            },
            wrote: true,
        }];
        if running.step == Step::Restore {
            inputs.push(Input::Hydrating {
                sandbox: running.sandbox,
                hydrating: false,
            });
        }
        self.send(inputs);
    }

    fn view(&self, id: SandboxId) -> (Level, Option<Step>) {
        let view = self.host.sandbox(id).unwrap();
        (view.state.level, view.step)
    }

    fn runs(&self, id: SandboxId) -> bool {
        self.host.sandbox(id).is_some_and(|view| view.runs())
    }

    /// The guests write: over blocks they hold and to new ones, as much of
    /// each.
    fn write(&mut self) {
        let ids: Vec<SandboxId> = self.models.keys().copied().collect();
        for id in ids {
            if !self.runs(id) || !self.models[&id].used {
                continue;
            }
            let model = self.models.get_mut(&id).unwrap();
            let bytes = self.rng.below(2 * model.rate + 1);
            let new = (bytes / 2).min(DISK * 9 / 10 - model.disk.min(DISK * 9 / 10));
            model.disk += new;
            if let Some(clone) = &mut model.clone {
                let over = (bytes - new).min(clone.shared);
                clone.shared -= over;
                clone.alone += over;
            }
        }
    }

    /// What each disk may still grow by, what copies hold, and the drive.
    fn sample(&mut self) {
        let mut inputs = Vec::new();
        for (id, model) in &self.models {
            let Some(view) = self.host.sandbox(*id) else {
                continue;
            };
            let grows = Input::DiskGrowth {
                sandbox: *id,
                bytes: DISK - model.disk,
            };
            let copy = |bytes: u64| Input::LocalCopy {
                sandbox: *id,
                disk: DiskSpace { bytes, inodes: 0 },
            };
            match (view.state.level, view.step) {
                (Level::Remote, _) => {}
                (Level::Running, Some(Step::Checkpoint)) => {
                    inputs.extend(model.clone.map(|clone| copy(clone.alone)));
                }
                (Level::Archived, None) => {
                    inputs.extend([grows, copy(model.disk + model.image)]);
                }
                (_, None) => inputs.push(grows),
                _ => {}
            }
        }
        inputs.push(Input::Disk {
            available: DiskSpace {
                bytes: self.load.drive - self.taken(),
                inodes: 1 << 40,
            },
        });
        self.send(inputs);
    }

    /// Whether the drive could still take everything every awake guest may
    /// write now: what no booking may ever get wrong.
    fn check(&self) {
        let mut owed = self.taken();
        for (id, model) in &self.models {
            if self.host.sandbox(*id).is_none() {
                continue;
            }
            let (level, step) = self.view(*id);
            if level == Level::Running {
                // Every block it shares, and every one it does not have.
                owed += DISK - model.disk + model.clone.map_or(0, |clone| clone.shared);
            } else if step.is_some_and(Step::wakes) {
                owed += DISK - model.disk;
            }
        }
        assert!(
            owed <= self.load.drive,
            "second {}: the drive holds {} MiB, but {} may be taken",
            self.second,
            self.load.drive / MIB,
            owed / MIB
        );
    }

    fn create(&mut self, id: SandboxId, since: u64) {
        let files = DiskSpace::default();
        let now = At::from_duration(Duration::from_secs(self.second));
        match self.host.create_room(now, id, SIZE, job(), false, files) {
            CreateRoom::Fits => {
                self.creating.remove(&id);
                self.send(vec![
                    wants(id, DiskSpace::default()),
                    Input::Creating {
                        sandbox: id,
                        size: SIZE,
                        policy: job(),
                        remote: false,
                        until: now + Duration::from_secs(60),
                    },
                ]);
                self.add(id, State::new(Level::Saved, Durability::Local, false));
                self.send(vec![hold(id)]);
            }
            CreateRoom::AwaitsReading(..) => {
                self.creating.insert(id, since);
                self.send(vec![wants(id, Host::first_wake_disk(SIZE, job(), false))]);
            }
            CreateRoom::Short(..) => {
                self.found.creates_refused += 1;
                self.creating.remove(&id);
                self.models.remove(&id);
                self.send(vec![wants(id, DiskSpace::default())]);
            }
        }
    }

    fn turn(&mut self, id: SandboxId) {
        let model = self.models.get_mut(&id).unwrap();
        if model.job {
            self.models.remove(&id);
            let mut inputs = vec![Input::Remove { sandbox: id }];
            // Its step ends with it: else it would hold its place under
            // its kind's limit for good.
            let ops = self.steps.iter().filter(|(_, step)| step.sandbox == id);
            inputs.extend(ops.map(|(op, _)| Input::Finished {
                sandbox: id,
                op: *op,
                outcome: Outcome::Cancelled,
                wrote: true,
            }));
            self.steps.retain(|_, running| running.sandbox != id);
            inputs.push(Input::Unmanaged {
                sandbox: id,
                bytes: 0,
                cpu: 0,
            });
            self.send(inputs);
            return;
        }
        model.used = !model.used;
        if model.used {
            // Some work for hours on end.
            let minutes = if self.rng.below(5) == 0 {
                self.rng.between(120, 300)
            } else {
                self.rng.between(5, 60)
            };
            model.turns = self.second + 60 * minutes;
            if !self.runs(id) {
                self.found.wakes += 1;
                self.waking.insert(id, self.second);
            }
            self.send(vec![hold(id)]);
        } else {
            self.waking.remove(&id);
            model.turns = self.second + 60 * self.rng.between(5, 90);
            self.send(vec![Input::Release {
                sandbox: id,
                hold: HoldId(1),
            }]);
        }
    }

    fn step(&mut self) {
        self.second += 1;
        self.write();
        let ended: Vec<(OpId, Running)> = self
            .steps
            .iter()
            .filter(|(_, running)| running.ends <= self.second)
            .map(|(op, running)| (*op, *running))
            .collect();
        for (op, running) in ended {
            if self.steps.contains_key(&op) {
                self.finish(op, running);
            }
        }
        for running in self.steps.values() {
            if running.step == Step::Checkpoint
                && running.clones == self.second
                && let Some(model) = self.models.get_mut(&running.sandbox)
            {
                model.clone = Some(Clone {
                    shared: model.disk,
                    alone: 0,
                });
            }
        }
        self.check();
        self.sample();
        for (id, since) in std::mem::take(&mut self.creating) {
            self.create(id, since);
        }
        let turning: Vec<SandboxId> = self
            .models
            .iter()
            .filter(|(id, model)| model.turns <= self.second && self.host.sandbox(**id).is_some())
            .map(|(id, _)| *id)
            .collect();
        for id in turning {
            self.turn(id);
        }
        if self.rng.below(self.load.job_every) == 0 {
            let turns = self.second + 60 * self.rng.between(5, 45);
            let id = self.model(self.rng.0 % GIB, turns, true);
            self.found.creates += 1;
            self.create(id, self.second);
        }
        self.send(vec![Input::Tick]);
        self.check();
        for (id, model) in &self.models {
            let Some(copied) = model.copied.filter(|_| self.runs(*id)) else {
                continue;
            };
            let since = self.second - copied;
            self.found.uncopied = self.found.uncopied.max(since);
            self.found.ran += 1;
            self.found.late += u64::from(since > 2 * EVERY.as_secs());
        }
    }
}

/// Runs `load` for `hours` over `seeds`, adding up what it found.
fn run(load: Load, seeds: u64, hours: u64) -> Found {
    let found: Vec<Found> = std::thread::scope(|scope| {
        let runs: Vec<_> = (0..seeds)
            .map(|seed| {
                scope.spawn(move || {
                    let mut sim = Sim::new(seed, load);
                    for _ in 0..hours * 3600 {
                        sim.step();
                    }
                    sim.found
                })
            })
            .collect();
        runs.into_iter().map(|run| run.join().unwrap()).collect()
    });
    let mut sum = Found::default();
    for found in found {
        sum.creates += found.creates;
        sum.creates_refused += found.creates_refused;
        sum.wakes += found.wakes;
        sum.wakes_refused += found.wakes_refused;
        sum.wakes_held += found.wakes_held;
        sum.wake_waited = sum.wake_waited.max(found.wake_waited);
        sum.checkpoints += found.checkpoints;
        sum.cancelled += found.cancelled;
        sum.uncopied = sum.uncopied.max(found.uncopied);
        sum.late += found.late;
        sum.ran += found.ran;
    }
    sum
}

/// On a nearly full host, checkpoints cost wakes and creates little: with
/// the room of every running checkpoint booked past them, this load had
/// 11% of its wakes refused, not 5%. The checkpoints still get done, and
/// the drive always holds what every guest may write ([`Sim::check`]).
#[test]
fn checkpoints_give_way_on_a_nearly_full_host_and_still_get_done() {
    let load = Load {
        drive: 800 * GIB,
        people: 24,
        job_every: 240,
    };
    let found = run(load, 8, 12);
    println!("{found:?}");
    assert!(found.wakes_refused * 100 < found.wakes * 8, "{found:?}");
    assert!(found.cancelled > 0, "none ever had to give way");
    assert!(found.uncopied < 5 * EVERY.as_secs(), "{found:?}");
    assert!(found.late * 100 < found.ran * 4, "{found:?}");
}

/// On a host far too small for its load, where wakes never stop coming, no
/// sandbox runs for long without a newer copy. If checkpoints gave way to
/// wakes without a limit, one would run for hours.
#[test]
fn checkpoints_get_done_on_an_overloaded_host() {
    let load = Load {
        drive: 800 * GIB,
        people: 36,
        job_every: 60,
    };
    let found = run(load, 8, 12);
    println!("{found:?}");
    assert!(found.wakes_held > 0, "none ever stood in a wake's way");
    assert!(found.uncopied < 9 * EVERY.as_secs(), "{found:?}");
}

/// Prints how the rule does under a range of loads, to compare rules by.
#[test]
#[ignore = "a comparison to read, not a check"]
fn compare() {
    for (people, job_every) in [
        (20, 240),
        (24, 240),
        (28, 240),
        (24, 120),
        (36, 240),
        (36, 60),
    ] {
        let load = Load {
            drive: 800 * GIB,
            people,
            job_every,
        };
        println!("{people} {job_every} {:?}", run(load, 16, 12));
    }
}
