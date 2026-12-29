//! Several borrowers beside a neighbour that grows within its request, on a
//! model of a host whose memory does not compress (ADR 24): the wall, where
//! the kernel ends a VM of its own choice, is never reached, and a guest
//! that gives back what it was asked for keeps its VM.
//!
//! The model gives back memory the way hosts were measured to: a VM that is
//! ended gives nothing for 0.16 s and then 18 GiB a second, and what a guest
//! frees comes two seconds after its answer, or for some not at all in the
//! time there is. It does not slow anyone past the VMs' `memory.high`, as
//! the kernel does, so a host has more time.

use std::collections::HashMap;
use std::time::Duration;

use compute_core::{
    Action, At, Durability, HoldId, Host, HostPolicy, Input, Level, MemoryPolicy, Outgrowth,
    Priority, SandboxId, ShrinkCause, ShrinkRequest, Size, SleepPolicy, SleepRules, State,
};

const GIB: u64 = 1 << 30;
const MIB: u64 = 1 << 20;

/// Turns the agent has to look at the wall in a second, and in one sample.
const LOOKS: u64 = 12;

const NEIGHBOUR: u128 = 100;

/// A borrower's VM: guaranteed 1 GiB, holding programs beyond it.
#[derive(Clone, Debug)]
struct Vm {
    id: u128,
    held: u64,
    /// What it held at the latest sample.
    sampled: u64,
    /// The shrink its guest works on, what it is asked to free, and when
    /// it answers.
    asked: Option<(ShrinkRequest, u64, u64)>,
    /// What its programs that ended held, and when the host has it.
    returning: Vec<(u64, u64)>,
}

/// How much room a host has: from the low watermark to its VMs'
/// `memory.high`, and from there to the wall.
#[derive(Clone, Copy, Debug)]
struct Room {
    low: u64,
    past_high: u64,
}

/// A host whose `memory.high` is close to the wall, and one of 16 GiB with
/// the default limits.
const NARROW: Room = Room {
    low: 1120 * MIB,
    past_high: 60 * MIB,
};
const SMALL: Room = Room {
    low: 512 * MIB,
    past_high: 256 * MIB,
};

#[derive(Clone, Copy, Debug)]
struct Case {
    room: Room,
    borrowers: u64,
    /// What each borrows.
    each: u64,
    /// What each of its programs holds.
    program: u64,
    /// MiB a second the neighbour takes.
    rate: u64,
    /// Milliseconds a guest takes to answer.
    answers: u64,
    /// Milliseconds after its answer until the host has what it freed.
    given_back: u64,
    /// Whether the kernel has found that their memory does not compress.
    known: bool,
}

#[derive(Debug, Default)]
struct Seen {
    /// When the wall was reached, in milliseconds.
    wall: Option<u64>,
    /// When a guest was asked, and whose.
    asked: Vec<(u64, u128)>,
    /// When a VM was ended, which, and why.
    ended: Vec<(u64, u128, ShrinkCause)>,
    /// Those of them that held no more than their bound while another held
    /// more than its own.
    wronged: Vec<u128>,
}

/// A host with its borrowers, and a neighbour that takes everything they
/// borrowed and no more.
struct Model {
    case: Case,
    host: Host,
    vms: Vec<Vm>,
    /// VMs that were ended: what each held, and when.
    leaving: Vec<(u64, u64)>,
    /// Each VM's `memory.high`.
    bounds: HashMap<u128, u64>,
    /// The `memory.high` of all of them together.
    high: u64,
    last_room: u64,
    seen: Seen,
}

impl Model {
    fn new(case: Case) -> Self {
        let policy = HostPolicy {
            memory: Some(MemoryPolicy {
                low_watermark: case.room.low,
                high_watermark: case.room.low + 128 * MIB,
                compressed_percent: 30,
                balloon_grace: Duration::from_secs(2),
                outgrowth: Some(Outgrowth::default()),
            }),
            ..HostPolicy::default()
        };
        let vms: Vec<Vm> = (1..=u128::from(case.borrowers))
            .map(|id| Vm {
                id,
                held: GIB + case.each,
                sampled: GIB + case.each,
                asked: None,
                returning: Vec::new(),
            })
            .collect();
        let mut model = Self {
            case,
            host: Host::new(policy).unwrap(),
            // Twice the low watermark is left as they begin.
            high: vms.iter().map(|vm| vm.held).sum::<u64>() + GIB + 2 * case.room.low,
            leaving: Vec::new(),
            bounds: HashMap::new(),
            last_room: u64::MAX,
            seen: Seen::default(),
            vms,
        };
        for borrower in 1..=u128::from(case.borrowers) {
            model.add(borrower, GIB, 32 * GIB);
        }
        let grown = GIB + case.borrowers * case.each;
        model.add(NEIGHBOUR, grown, grown);
        model
    }

    /// A running sandbox in use, guaranteed `request` of `limit`.
    fn add(&mut self, id: u128, request: u64, limit: u64) {
        let sandbox = SandboxId(id);
        let add = Input::Add {
            sandbox,
            state: State::new(Level::Running, Durability::Volatile, true),
            policy: SleepPolicy::new(SleepRules::NEVER).unwrap(),
            size: Size {
                request,
                limit,
                save: limit,
                ..Size::default()
            },
            last_activity: At::ZERO,
        };
        let hold = Input::Hold {
            sandbox,
            hold: HoldId(1),
            until: None,
            priority: Priority::Interactive,
        };
        self.act(0, vec![add, hold]);
    }

    /// Guests whose time it is answer, and what they freed before reaches
    /// the host.
    fn guests(&mut self, ms: u64) -> Vec<Input> {
        let Case {
            program,
            given_back,
            ..
        } = self.case;
        let mut answers = Vec::new();
        for vm in &mut self.vms {
            let going: u64 = vm.returning.iter().map(|(bytes, _)| bytes).sum();
            if let Some((request, free, _)) = vm.asked.take_if(|(.., at)| ms >= *at) {
                // It ends one program after the other, never below its
                // request.
                let has = (vm.held - going - GIB) / program;
                let ends = free.div_ceil(program).min(has);
                vm.returning.push((ends * program, ms + given_back));
                answers.push(Input::Shrunk {
                    sandbox: SandboxId(vm.id),
                    request,
                    freed: ends * program,
                    spent: ends == has,
                });
            }
            let due = |(_, at): &&(u64, u64)| ms >= *at;
            let back: u64 = vm
                .returning
                .iter()
                .filter(due)
                .map(|(bytes, _)| bytes)
                .sum();
            vm.held -= back;
            vm.returning.retain(|(_, at)| ms < *at);
        }
        answers
    }

    fn neighbour(&self, ms: u64) -> u64 {
        let grown = self.case.rate * MIB * ms / 1000;
        GIB + grown.min(self.case.borrowers * self.case.each)
    }

    /// What all of them hold, those that are ending included.
    fn used(&self, ms: u64) -> u64 {
        let back = |at: u64| 18 * GIB / 1000 * ms.saturating_sub(at + 160);
        let gone = self.leaving.iter();
        let gone: u64 = gone.map(|(held, at)| held.saturating_sub(back(*at))).sum();
        self.vms.iter().map(|vm| vm.held).sum::<u64>() + self.neighbour(ms) + gone
    }

    /// What the agent reads of each running VM once a second.
    fn sample(&self, ms: u64) -> Vec<Input> {
        let borrowers = self.vms.iter().map(|vm| (vm.id, vm.held));
        borrowers
            .chain([(NEIGHBOUR, self.neighbour(ms))])
            .flat_map(|(id, bytes)| {
                let sandbox = SandboxId(id);
                [
                    Input::Resident { sandbox, bytes },
                    Input::MemoryUse {
                        sandbox,
                        compressed: 0,
                        swapped: 0,
                        stall: 0,
                        high: self.bounds.get(&id).copied(),
                        bringing_down: !self.case.known,
                        incompressible: self.case.known && id != NEIGHBOUR,
                    },
                ]
            })
            .collect()
    }

    /// Gives the host `inputs`, and does what it asks.
    fn act(&mut self, ms: u64, mut inputs: Vec<Input>) {
        let now = At::from_duration(Duration::from_millis(ms));
        while !inputs.is_empty() {
            let mut out = Vec::new();
            for input in inputs.drain(..) {
                self.host.handle(now, input, &mut out);
            }
            for action in out {
                match action {
                    Action::Bound { sandbox, high, .. } => {
                        self.bounds.insert(sandbox.0, high.unwrap_or(u64::MAX));
                    }
                    Action::Shrink {
                        sandbox,
                        free,
                        request,
                        ..
                    } => {
                        let vm = self.vms.iter_mut().find(|vm| vm.id == sandbox.0);
                        let vm = vm.expect("only borrowers are asked");
                        vm.asked = Some((request, free, ms + self.case.answers));
                        self.seen.asked.push((ms, vm.id));
                    }
                    Action::EndForMemory { sandbox, cause } => {
                        self.judge(sandbox.0, cause);
                        let vm = self.vms.iter().position(|vm| vm.id == sandbox.0);
                        let vm = self.vms.remove(vm.expect("only borrowers are ended"));
                        self.leaving.push((vm.held, ms));
                        self.seen.ended.push((ms, vm.id, cause));
                        // As the agent does: at once, long before the
                        // memory is back.
                        inputs.push(Input::Lost { sandbox });
                    }
                    _ => {}
                }
            }
        }
    }

    /// Notes whether another VM should have been ended than `id`, for
    /// `cause`: one that held more than its bound by a step at the latest
    /// sample, where this one did not.
    fn judge(&mut self, id: u128, cause: ShrinkCause) {
        let ShrinkCause::OverBound { over, .. } = cause else {
            return;
        };
        let above = |vm: &Vm| {
            let bound = self.bounds.get(&vm.id).copied().unwrap_or(u64::MAX);
            vm.id != id && vm.sampled > bound.saturating_add(64 * MIB)
        };
        if over <= 64 * MIB && self.vms.iter().any(above) {
            self.seen.wronged.push(id);
        }
    }

    /// One of the agent's turns. Returns whether the wall was reached.
    fn turn(&mut self, turn: u64) -> bool {
        let ms = turn * 1000 / LOOKS;
        let mut inputs = self.guests(ms);
        let used = self.used(ms);
        let room = (self.high + self.case.room.past_high).saturating_sub(used);
        if room == 0 {
            self.seen.wall = Some(ms);
            return true;
        }
        let sample = turn.is_multiple_of(LOOKS);
        if sample {
            for vm in &mut self.vms {
                vm.sampled = vm.held;
            }
            inputs.extend(self.sample(ms));
        }
        if sample || self.last_room < 512 * MIB || turn.is_multiple_of(3) {
            self.last_room = room;
            inputs.push(Input::MemoryWall {
                room: Some(room),
                kept_cache: 0,
            });
        }
        if sample {
            let available = self.high.saturating_sub(used);
            inputs.push(Input::Memory { available });
        }
        inputs.push(Input::Tick);
        self.act(ms, inputs);
        false
    }
}

/// Runs `case` until the neighbour has all it asks for, and ten seconds
/// more.
fn run(case: Case) -> Seen {
    let mut model = Model::new(case);
    let seconds = case.borrowers * case.each / MIB / case.rate + 10;
    let _ = (0..seconds * LOOKS).any(|turn| model.turn(turn));
    model.seen
}

/// From one borrower to so many that what the host is short of, shared
/// among them, puts none of them a step above its bound.
fn cases() -> impl Iterator<Item = Case> {
    [(1, 9), (2, 4), (3, 3), (4, 2), (6, 2), (10, 2), (20, 2)]
        .into_iter()
        .flat_map(|(borrowers, each)| {
            [100, 200, 300, 400, 500, 600]
                .into_iter()
                .map(move |rate| (borrowers, each, rate))
        })
        .flat_map(|given| [NARROW, SMALL].map(|room| (given, room)))
        .flat_map(|((borrowers, each, rate), room)| {
            [
                (300, 2000, true),
                (700, 2000, true),
                (300, 2000, false),
                (4000, 2000, true),
                (300, 60_000, true),
            ]
            .into_iter()
            .flat_map(move |(answers, given_back, known)| {
                [256 * MIB, GIB, each * GIB].map(|program| Case {
                    room,
                    borrowers,
                    each: each * GIB,
                    program,
                    rate,
                    answers,
                    given_back,
                    known,
                })
            })
        })
}

#[test]
fn the_wall_is_never_reached_and_no_vm_pays_for_one_that_is_above_its_bound() {
    let mut wrong = Vec::new();
    for case in cases() {
        let seen = run(case);
        if seen.wall.is_some() || !seen.wronged.is_empty() {
            wrong.push(format!("{case:?}:\n    {seen:?}"));
        }
    }
    let all = cases().count();
    let count = wrong.len();
    assert!(count == 0, "{count} of {all}:\n{}", wrong.join("\n"));
}

#[test]
fn guests_that_answer_within_a_second_keep_their_vms_at_200_mib_a_second() {
    // Four seconds from the low watermark to the wall and more: what one
    // guest frees is back before that, and the next is asked in time. Not
    // where there is less room, nor with so many borrowers that none is a
    // step above its bound before hardly any room is left: then a guest is
    // no longer asked: its VM is ended.
    let given = |case: &Case| {
        case.room.low == NARROW.low
            && case.borrowers <= 6
            && case.known
            && case.answers < 1000
            && case.given_back <= 2000
            && case.rate <= 200
    };
    assert!(cases().any(|case| given(&case)));
    for case in cases().filter(given) {
        let seen = run(case);
        assert!(!seen.asked.is_empty(), "{case:?}: {seen:?}");
        assert!(seen.ended.is_empty(), "{case:?}: {seen:?}");
    }
}
