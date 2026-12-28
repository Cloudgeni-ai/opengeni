//! Running sandboxes that borrow memory above their request (ADR 24): the
//! bounds the host sets on their VMs, and the shrinks and ends it asks for
//! when bounds are not enough. A sandbox within its request is never
//! touched, and none in use is ever paused for memory.

use std::time::Duration;

use compute_core::{
    Action, At, Durability, HoldId, Host, HostPolicy, Input, Level, MemoryLevels, MemoryPolicy,
    Outgrowth, Priority, SandboxId, ShrinkCause, ShrinkRequest, Size, SleepPolicy, SleepRules,
    State, Step,
};

const GIB: u64 = 1 << 30;
const MIB: u64 = 1 << 20;

struct Rig {
    host: Host,
    now: At,
    /// Whether the engine says of every VM read that the kernel found what
    /// is left of its memory not to compress.
    incompressible: bool,
}

impl Rig {
    /// The low watermark is 4 GiB, the high 5 GiB; outgrowth as by
    /// default: a shrink after 10 s, answered within 15 s, the next 10 s
    /// after, 256 MiB at least, bounds written in 64 MiB steps.
    fn new() -> Self {
        let policy = HostPolicy {
            memory: Some(MemoryPolicy {
                low_watermark: 4 * GIB,
                high_watermark: 5 * GIB,
                compressed_percent: 30,
                balloon_grace: Duration::from_secs(2),
                outgrowth: Some(Outgrowth::default()),
            }),
            ..HostPolicy::default()
        };
        Self {
            host: Host::new(policy).unwrap(),
            now: At::ZERO,
            incompressible: true,
        }
    }

    fn send(&mut self, input: Input) -> Vec<Action> {
        let mut out = Vec::new();
        self.host.handle(self.now, input, &mut out);
        out
    }

    /// A running sandbox that never sleeps by its rules, with `request`
    /// of up to `limit` and a VM holding `resident`; held awake, in use,
    /// when `busy`.
    fn running(&mut self, id: u128, request: u64, limit: u64, resident: u64, busy: bool) {
        self.add(id, request, limit, resident, busy, SleepRules::NEVER);
    }

    /// A running sandbox as [`Self::running`], not held, that memory
    /// pressure may put to sleep: idle.
    fn sleepable(&mut self, id: u128, request: u64, limit: u64, resident: u64) {
        self.add(
            id,
            request,
            limit,
            resident,
            false,
            SleepRules::RECOMMENDED.keeping_memory(),
        );
    }

    fn add(
        &mut self,
        id: u128,
        request: u64,
        limit: u64,
        resident: u64,
        busy: bool,
        rules: SleepRules,
    ) {
        let sandbox = SandboxId(id);
        self.send(Input::Add {
            sandbox,
            state: State::new(Level::Running, Durability::Volatile, true),
            policy: SleepPolicy::new(rules).unwrap(),
            size: Size {
                request,
                limit,
                save: limit,
                ..Size::default()
            },
            last_activity: self.now,
        });
        if busy {
            self.send(Input::Hold {
                sandbox,
                hold: HoldId(1),
                until: None,
                priority: Priority::Interactive,
            });
        }
        self.uses(id, resident, 0, 0, 0);
    }

    /// A reading of `id`'s VM: `resident` bytes, `compressed` of them its
    /// compressed pages, `swapped` of its memory out of RAM at its
    /// original size, `stall` thousandths of the last ten seconds stalled.
    fn uses(&mut self, id: u128, resident: u64, compressed: u64, swapped: u64, stall: u16) {
        self.held(id, resident, compressed, swapped, stall, None);
    }

    /// A reading as [`Self::uses`], with the VM's `memory.high` as the
    /// kernel holds it.
    fn held(
        &mut self,
        id: u128,
        resident: u64,
        compressed: u64,
        swapped: u64,
        stall: u16,
        high: Option<u64>,
    ) {
        self.read(id, resident, compressed, swapped, stall, high, false);
    }

    /// A reading as [`Self::uses`] of a VM `resident` bytes large that
    /// the engine is still bringing down toward its bound, then what is
    /// `available`: what the host does on both.
    fn descending(&mut self, id: u128, resident: u64, available: u64) -> Vec<Action> {
        let mut actions = self.read(id, resident, 0, 0, 0, None, true);
        actions.extend(self.available(available));
        actions
    }

    /// A reading as [`Self::held`], `bringing_down` saying whether the
    /// engine is still bringing the VM down toward its bound; what the
    /// host does on it.
    #[allow(clippy::too_many_arguments)]
    fn read(
        &mut self,
        id: u128,
        resident: u64,
        compressed: u64,
        swapped: u64,
        stall: u16,
        high: Option<u64>,
        bringing_down: bool,
    ) -> Vec<Action> {
        let sandbox = SandboxId(id);
        let mut actions = self.send(Input::Resident {
            sandbox,
            bytes: resident,
        });
        actions.extend(self.send(Input::MemoryUse {
            sandbox,
            compressed,
            swapped,
            stall,
            high,
            bringing_down,
            incompressible: self.incompressible,
        }));
        actions
    }

    fn available(&mut self, bytes: u64) -> Vec<Action> {
        self.send(Input::Memory { available: bytes })
    }

    /// A reading of `available`, with `room` left below the wall and
    /// `kept` bytes of page cache kept for sandboxes.
    fn near(&mut self, available: u64, room: u64, kept: u64) -> Vec<Action> {
        let mut actions = self.look(room, kept);
        actions.extend(self.available(available));
        actions
    }

    /// The room left below the wall, read between two samples.
    fn look(&mut self, room: u64, kept: u64) -> Vec<Action> {
        self.send(Input::MemoryWall {
            room: Some(room),
            kept_cache: kept,
        })
    }

    fn at(&mut self, secs: u64) {
        self.now = At::from_duration(Duration::from_secs(secs));
    }

    fn levels(&self) -> MemoryLevels {
        self.host.memory_levels().unwrap()
    }

    fn level(&self, id: u128) -> Level {
        self.host.sandbox(SandboxId(id)).unwrap().state.level
    }
}

/// The bounds `actions` set: sandbox, `memory.min`, `memory.high`.
fn bounds(actions: &[Action]) -> Vec<(u128, u64, Option<u64>)> {
    let mut set: Vec<_> = actions
        .iter()
        .filter_map(|action| match action {
            Action::Bound { sandbox, low, high } => Some((sandbox.0, *low, *high)),
            _ => None,
        })
        .collect();
    set.sort_unstable();
    set
}

/// The shrinks `actions` ask: sandbox, bytes to free, bytes to keep, and
/// the request.
fn shrinks(actions: &[Action]) -> Vec<(u128, u64, u64, ShrinkRequest)> {
    actions
        .iter()
        .filter_map(|action| match action {
            Action::Shrink {
                sandbox,
                free,
                keep,
                request,
                ..
            } => Some((sandbox.0, *free, *keep, *request)),
            _ => None,
        })
        .collect()
}

fn ended(actions: &[Action]) -> Vec<u128> {
    actions
        .iter()
        .filter_map(|action| match action {
            Action::EndForMemory { sandbox, .. } => Some(sandbox.0),
            _ => None,
        })
        .collect()
}

/// Why `actions` shrink or end each sandbox they do.
fn causes(actions: &[Action]) -> Vec<(u128, ShrinkCause)> {
    actions
        .iter()
        .filter_map(|action| match action {
            Action::Shrink { sandbox, cause, .. } | Action::EndForMemory { sandbox, cause } => {
                Some((sandbox.0, *cause))
            }
            _ => None,
        })
        .collect()
}

/// Whether `actions` start a step that would take a sandbox off running.
fn sleeps(actions: &[Action]) -> bool {
    !sleeping(actions).is_empty()
}

/// The sandboxes `actions` start a step on that would take them off
/// running.
fn sleeping(actions: &[Action]) -> Vec<u128> {
    actions
        .iter()
        .filter_map(|action| match action {
            Action::Start {
                sandbox,
                step: Step::Pause | Step::Save | Step::Drop | Step::Compress,
                ..
            } => Some(sandbox.0),
            _ => None,
        })
        .collect()
}

#[test]
fn with_room_to_spare_a_running_sandbox_keeps_its_request_and_what_it_compressed_unbounded() {
    let mut rig = Rig::new();
    rig.running(1, 2 * GIB, 8 * GIB, 6 * GIB, true);
    // Its bounds are what it started with: its request, and no high.
    assert_eq!(bounds(&rig.available(40 * GIB)), []);
    let levels = rig.levels();
    assert!(!levels.short);
    assert_eq!((levels.held_back, levels.idle_held_back), (0, 0));
    // What the kernel compressed of it is kept for it too.
    rig.uses(1, 6 * GIB, 512 * MIB, 1536 * MIB, 0);
    assert_eq!(
        bounds(&rig.available(40 * GIB)),
        [(1, 2 * GIB + 512 * MIB, None)]
    );
}

#[test]
fn a_level_that_holds_nobody_back_still_keeps_the_largest_from_taking_all_that_is_left() {
    let mut rig = Rig::new();
    // 2 GiB borrowed, and 2 GiB more available above the low watermark:
    // it may hold 4 GiB above its request, not the 15 GiB its size lets it.
    rig.running(1, GIB, 16 * GIB, 3 * GIB, true);
    assert_eq!(bounds(&rig.available(6 * GIB)), [(1, GIB, Some(5 * GIB))]);
    assert_eq!(rig.levels().busy, 4 * GIB);
    assert_eq!(rig.levels().held_back, 0, "it is not held back yet");
}

#[test]
fn idle_sandboxes_go_to_sleep_before_those_in_use_give_back_anything() {
    let mut rig = Rig::new();
    rig.running(1, GIB, 16 * GIB, 4 * GIB, true);
    rig.sleepable(2, GIB, 16 * GIB, 4 * GIB);
    // 2 GiB below the low watermark: the idle one is put to sleep, and
    // what it holds is on its way back. The one in use is not held back
    // for it: it keeps its 3 GiB and may grow by 2.
    let actions = rig.available(2 * GIB);
    assert_eq!(sleeping(&actions), [2], "{actions:?}");
    assert_eq!(bounds(&actions), [(1, GIB, Some(6 * GIB))]);
    let levels = rig.levels();
    assert_eq!((levels.relief, levels.busy), (4 * GIB, 5 * GIB));
    assert_eq!((levels.held_back, levels.idle_held_back), (0, 0));
    assert!(!levels.short);
    // Nothing is shrunk while it goes to sleep, and neither is shrunk.
    for second in 1..30 {
        rig.at(second);
        let actions = rig.available(2 * GIB);
        assert_eq!(shrinks(&actions), [], "at {second} s");
        assert_eq!(ended(&actions), [], "at {second} s");
    }
    assert_eq!(rig.level(1), Level::Running);
}

#[test]
fn a_quiet_sandbox_that_never_sleeps_counts_as_in_use() {
    let mut rig = Rig::new();
    rig.running(1, GIB, 16 * GIB, 4 * GIB, true);
    // Not held, but it never sleeps, as a CI runner: its work goes on with
    // nobody calling it.
    rig.running(2, GIB, 16 * GIB, 4 * GIB, false);
    // 2 GiB below the low watermark: 4 GiB may be borrowed in all, and
    // both get the level of sandboxes in use.
    let actions = rig.available(2 * GIB);
    assert_eq!(
        bounds(&actions),
        [(1, GIB, Some(3 * GIB)), (2, GIB, Some(3 * GIB))]
    );
    let levels = rig.levels();
    assert_eq!(levels.busy, 2 * GIB);
    assert_eq!((levels.held_back, levels.idle_held_back), (2, 0));
    assert!(!sleeps(&actions), "{actions:?}");
}

#[test]
fn among_sandboxes_in_use_the_largest_borrowers_give_back_first() {
    let mut rig = Rig::new();
    rig.running(1, GIB, 16 * GIB, 2 * GIB, true);
    rig.running(2, GIB, 16 * GIB, 6 * GIB, true);
    // 4 GiB may be borrowed: the one borrowing 1 GiB keeps it, the one
    // borrowing 5 GiB is held to the 3 GiB left.
    let actions = rig.available(2 * GIB);
    assert_eq!(
        bounds(&actions),
        [(1, GIB, Some(4 * GIB)), (2, GIB, Some(4 * GIB))]
    );
    assert_eq!(rig.levels().busy, 3 * GIB);
    assert_eq!(rig.levels().held_back, 1);
}

#[test]
fn a_bound_is_written_again_only_once_it_moved_by_a_step() {
    let mut rig = Rig::new();
    rig.running(1, GIB, 16 * GIB, 3 * GIB, true);
    assert_eq!(bounds(&rig.available(6 * GIB)), [(1, GIB, Some(5 * GIB))]);
    // 10 MiB more compressed moves both bounds by less than a step.
    rig.uses(1, 3 * GIB, 10 * MIB, 30 * MIB, 0);
    assert_eq!(bounds(&rig.available(6 * GIB)), []);
    // 100 MiB does.
    rig.uses(1, 3 * GIB, 100 * MIB, 300 * MIB, 0);
    let set = bounds(&rig.available(6 * GIB));
    assert_eq!(set.len(), 1, "{set:?}");
    assert_eq!(set[0].1, GIB + 100 * MIB);
    // Room enough again: the high goes, whatever the step.
    assert_eq!(
        bounds(&rig.available(40 * GIB)),
        [(1, GIB + 100 * MIB, None)]
    );
}

/// Two sandboxes in use, both above their 1 GiB requests, much of their
/// memory compressed: even held to their requests, the host is 2.5 GiB
/// short of its low watermark. 1 uses 13 GiB above its request, 2 uses
/// 5.5.
fn short() -> Rig {
    let mut rig = Rig::new();
    rig.running(1, GIB, 16 * GIB, 6 * GIB, true);
    rig.running(2, GIB, 16 * GIB, 3 * GIB, true);
    rig.uses(1, 6 * GIB, 4 * GIB, 12 * GIB, 0);
    rig.uses(2, 3 * GIB + 512 * MIB, 2 * GIB, 5 * GIB, 0);
    rig
}

#[test]
fn a_short_host_holds_every_sandbox_to_its_request_then_shrinks_the_furthest_above() {
    let mut rig = short();
    let actions = rig.available(0);
    // Each keeps its request and its compressed pages, and no more.
    assert_eq!(
        bounds(&actions),
        [(1, 5 * GIB, Some(5 * GIB)), (2, 3 * GIB, Some(3 * GIB))]
    );
    let levels = rig.levels();
    assert!(levels.short);
    assert_eq!(levels.shortfall, 2 * GIB + 512 * MIB);
    assert!(shrinks(&actions).is_empty(), "not at once");
    rig.at(5);
    assert_eq!(shrinks(&rig.available(0)), []);
    // Still short after the hold: 1's guest is asked to free what the host
    // is short of, never below its request.
    rig.at(10);
    let actions = rig.available(0);
    let [(1, free, keep, request)] = shrinks(&actions)[..] else {
        panic!("{actions:?}");
    };
    assert_eq!((free, keep), (2 * GIB + 512 * MIB, GIB));
    // A shortage of the host's, not of one sandbox's memory.
    assert_eq!(
        causes(&actions),
        [(
            1,
            ShrinkCause::Short {
                shortfall: 2 * GIB + 512 * MIB,
                available: 0
            }
        )]
    );
    // One at a time.
    rig.at(11);
    assert_eq!(shrinks(&rig.available(0)), []);
    // A stale answer changes nothing.
    rig.send(Input::Shrunk {
        sandbox: SandboxId(1),
        request: ShrinkRequest(request.0 + 1),
        freed: GIB,
        spent: true,
    });
    assert_eq!(shrinks(&rig.available(0)), []);
    rig.send(Input::Shrunk {
        sandbox: SandboxId(1),
        request,
        freed: GIB,
        spent: false,
    });
    // Not before what it freed has had time to reach the host, and a
    // reading taken after shows it.
    rig.at(15);
    assert_eq!(shrinks(&rig.available(0)), []);
    rig.at(21);
    assert!(shrinks(&rig.send(Input::Tick)).is_empty(), "no reading yet");
    let actions = rig.available(0);
    assert_eq!(shrinks(&actions)[0].0, 1, "{actions:?}");
    // Nothing in use is ever paused for it.
    assert!(!sleeps(&actions));
    assert_eq!(
        (rig.level(1), rig.level(2)),
        (Level::Running, Level::Running)
    );
}

#[test]
fn a_guest_with_nothing_left_to_end_has_its_vm_ended_while_the_host_stays_short() {
    let mut rig = short();
    rig.available(0);
    rig.at(10);
    let actions = rig.available(0);
    let (_, _, _, request) = shrinks(&actions)[0];
    rig.send(Input::Shrunk {
        sandbox: SandboxId(1),
        request,
        freed: 0,
        spent: true,
    });
    rig.at(20);
    let actions = rig.available(0);
    assert_eq!(ended(&actions), [1]);
    assert_eq!(shrinks(&actions), []);
    // Nothing else while it ends.
    rig.at(31);
    let actions = rig.available(0);
    assert!(ended(&actions).is_empty() && shrinks(&actions).is_empty());
}

#[test]
fn a_guest_that_does_not_answer_counts_as_unable() {
    let mut rig = short();
    rig.available(0);
    rig.at(10);
    assert_eq!(shrinks(&rig.available(0)).len(), 1);
    // The agent gives a guest 15 s and says when it gave no answer. Not
    // even that word 10 s later: it counts as unable then, and its VM is
    // ended once a reading after that shows the host still short.
    rig.at(25);
    assert_eq!(ended(&rig.available(0)), [], "the agent may still say");
    rig.at(35);
    assert_eq!(ended(&rig.available(0)), [], "it settles first");
    rig.at(44);
    assert_eq!(ended(&rig.available(0)), []);
    rig.at(45);
    assert_eq!(ended(&rig.available(0)), [1]);
}

#[test]
fn a_guest_that_cannot_be_shrunk_is_ended_only_while_the_host_is_short() {
    let mut rig = short();
    rig.available(0);
    rig.at(10);
    let (_, _, _, request) = shrinks(&rig.available(0))[0];
    rig.send(Input::ShrinkFailed {
        sandbox: SandboxId(1),
        request,
    });
    // Room again before the next round: nothing is ended.
    rig.at(20);
    let actions = rig.available(20 * GIB);
    assert!(ended(&actions).is_empty() && shrinks(&actions).is_empty());
    assert!(!rig.levels().short);
    // Short again: it must hold again before anything is done.
    rig.at(30);
    assert_eq!(ended(&rig.available(0)), []);
    rig.at(40);
    assert_eq!(ended(&rig.available(0)), [1]);
}

#[test]
fn a_guest_back_within_its_request_may_be_shrunk_again() {
    let mut rig = short();
    rig.available(0);
    rig.at(10);
    let (_, _, _, request) = shrinks(&rig.available(0))[0];
    rig.send(Input::Shrunk {
        sandbox: SandboxId(1),
        request,
        freed: 0,
        spent: true,
    });
    // It had nothing left to end, then went back within its request and
    // grew again: its guest is asked again, its VM not ended.
    rig.at(15);
    rig.uses(1, GIB, 0, 0, 0);
    rig.available(0);
    rig.at(20);
    rig.uses(1, 6 * GIB, 4 * GIB, 12 * GIB, 0);
    let actions = rig.available(0);
    assert_eq!(ended(&actions), []);
    assert_eq!(shrinks(&actions)[0].0, 1, "{actions:?}");
}

#[test]
fn a_sandbox_barely_above_its_request_is_never_ended() {
    let mut rig = Rig::new();
    // 128 MiB above its request, and the host short anyway.
    rig.running(1, 4 * GIB, 16 * GIB, 4 * GIB, true);
    rig.uses(1, 4 * GIB + 128 * MIB, 0, 0, 0);
    rig.available(0);
    rig.at(10);
    let (_, free, _, request) = shrinks(&rig.available(0))[0];
    assert_eq!(
        free,
        128 * MIB,
        "never more than it holds above its request"
    );
    rig.send(Input::ShrinkFailed {
        sandbox: SandboxId(1),
        request,
    });
    for second in [20, 30, 60, 120] {
        rig.at(second);
        assert_eq!(ended(&rig.available(0)), []);
    }
}

#[test]
fn host_memory_held_above_the_request_ranks_a_guest_compressed_pages_included() {
    let mut rig = Rig::new();
    // 1 holds 5 GiB: 2 GiB in RAM, its request, and 3 GiB of compressed
    // pages. 2 holds 3 GiB in RAM, 2 GiB above its request.
    rig.running(1, 2 * GIB, 16 * GIB, 5 * GIB, true);
    rig.uses(1, 5 * GIB, 3 * GIB, 9 * GIB, 0);
    rig.running(2, GIB, 16 * GIB, 3 * GIB, true);
    // 2 GiB borrowed in RAM and none available: 2 GiB short.
    rig.available(0);
    assert_eq!(rig.levels().shortfall, 2 * GIB);
    rig.at(10);
    // Ending 1's programs gives the host 3 GiB, 2's only 2.
    let actions = rig.available(0);
    let [(1, free, keep, _)] = shrinks(&actions)[..] else {
        panic!("{actions:?}");
    };
    assert_eq!((free, keep), (2 * GIB, 2 * GIB));
}

#[test]
fn what_is_on_its_way_back_is_not_asked_of_a_guest() {
    // 2.5 GiB short; an idle sandbox holding 1 GiB goes to sleep, so a
    // guest is asked for the other 1.5.
    let mut rig = short();
    rig.sleepable(3, GIB, 4 * GIB, GIB);
    let actions = rig.available(0);
    assert_eq!(sleeping(&actions), [3], "{actions:?}");
    let levels = rig.levels();
    assert_eq!((levels.relief, levels.shortfall), (GIB, GIB + 512 * MIB));
    rig.at(10);
    let actions = rig.available(0);
    let [(1, free, _, _)] = shrinks(&actions)[..] else {
        panic!("{actions:?}");
    };
    assert_eq!(free, GIB + 512 * MIB);
    // With 1 GiB available, 1.5 GiB short; one holding 3 GiB covers it
    // all, and with it what the two borrow: no guest is asked, and none
    // is held below what it holds.
    let mut rig = short();
    rig.sleepable(3, 3 * GIB, 4 * GIB, 3 * GIB);
    assert_eq!(sleeping(&rig.available(GIB)), [3]);
    let levels = rig.levels();
    assert!(!levels.short, "{levels:?}");
    assert_eq!(levels.busy, GIB);
    for second in 1..40 {
        rig.at(second);
        assert_eq!(shrinks(&rig.available(GIB)), [], "at {second} s");
        assert_eq!(rig.levels().over_bound, 0, "at {second} s");
    }
}

#[test]
fn a_host_with_the_rule_never_balloons_a_sandbox_in_use() {
    let mut rig = short();
    for second in 0..30 {
        rig.at(second);
        let actions = rig.available(0);
        assert!(
            !actions
                .iter()
                .any(|action| matches!(action, Action::Balloon { .. })),
            "at {second} s: {actions:?}"
        );
    }
}

#[test]
fn spares_wait_while_borrowers_are_held_back() {
    let mut rig = Rig::new();
    rig.running(1, GIB, 16 * GIB, 3 * GIB, true);
    rig.available(40 * GIB);
    assert!(rig.host.spare_room().is_some_and(|room| room > 0));
    // 2 GiB below the low watermark: it is held back, and the room a new
    // spare would take is what it waits for.
    rig.at(1);
    rig.available(2 * GIB);
    assert_eq!(rig.levels().held_back, 1);
    assert_eq!(rig.host.spare_room(), Some(0));
}

#[test]
fn sandboxes_within_their_request_are_never_shrunk_or_ended_however_short_the_host() {
    let mut rig = Rig::new();
    rig.running(1, 4 * GIB, 16 * GIB, 3 * GIB, true);
    rig.running(2, 2 * GIB, 2 * GIB, 2 * GIB + 50 * MIB, true);
    for second in 0..30 {
        rig.at(second * 5);
        let actions = rig.available(0);
        assert!(shrinks(&actions).is_empty() && ended(&actions).is_empty());
        assert!(!sleeps(&actions), "{actions:?}");
    }
    assert!(rig.levels().short);
}

#[test]
fn a_sandbox_that_only_stalls_is_never_shrunk_or_ended() {
    let mut rig = Rig::new();
    rig.running(1, GIB, 16 * GIB, 3 * GIB, true);
    // Stalled most of the time on its own compressed pages, with the host
    // above its low watermark: it slows nobody but itself. Its stall is
    // reported, and it runs on, never shrunk or ended.
    for second in 0..300 {
        rig.at(second);
        rig.uses(1, 3 * GIB, 2 * GIB, 6 * GIB, 900);
        let actions = rig.available(5 * GIB);
        assert_eq!(shrinks(&actions), [], "at {second} s");
        assert_eq!(ended(&actions), [], "at {second} s");
        assert!(!sleeps(&actions), "at {second} s");
    }
    assert_eq!(rig.level(1), Level::Running);
}

#[test]
fn a_step_that_pauses_or_resumes_a_vm_has_its_bounds_asked_again() {
    let mut rig = Rig::new();
    rig.running(1, GIB, 16 * GIB, 3 * GIB, false);
    let set = bounds(&rig.available(6 * GIB));
    assert_eq!(set, [(1, GIB, Some(5 * GIB))]);
    // A pause starts.
    let actions = rig.send(Input::Sleep {
        sandbox: SandboxId(1),
        level: Level::Paused,
        keep: true,
    });
    let op = actions
        .iter()
        .find_map(|action| match action {
            Action::Start { op, step, .. } if *step == Step::Pause => Some(*op),
            _ => None,
        })
        .expect("a pause");
    // It is needed again, and its pause is given up before the next
    // reading: the engine set the VM's bounds back to its request and no
    // high.
    rig.send(Input::Touch {
        sandbox: SandboxId(1),
        priority: Priority::Interactive,
    });
    let after = rig.send(Input::Finished {
        sandbox: SandboxId(1),
        op,
        outcome: compute_core::Outcome::Cancelled,
        wrote: false,
    });
    assert!(
        !after
            .iter()
            .any(|action| matches!(action, Action::Start { .. })),
        "no step is started again: {after:?}"
    );
    assert_eq!(rig.level(1), Level::Running);
    // Running with no step on it, the same bounds are asked again.
    rig.uses(1, 3 * GIB, 0, 0, 0);
    assert_eq!(bounds(&rig.available(6 * GIB)), set);
}

/// 1 borrows 5 GiB above its 1 GiB request in pages that do not compress;
/// 2 grows within its 4 GiB request. Once the host is 2 GiB below its low
/// watermark, 1's level falls to 3 GiB.
fn incompressible() -> Rig {
    let mut rig = Rig::new();
    rig.running(1, GIB, 16 * GIB, 6 * GIB, true);
    rig.running(2, 4 * GIB, 8 * GIB, 3 * GIB, true);
    assert_eq!(bounds(&rig.available(6 * GIB)), [(1, GIB, Some(8 * GIB))]);
    rig.at(1);
    rig.uses(2, 4 * GIB, 0, 0, 0);
    assert_eq!(
        bounds(&rig.available(2 * GIB)),
        [(1, GIB, Some(4 * GIB)), (2, 4 * GIB, Some(7 * GIB))]
    );
    rig
}

#[test]
fn a_sandbox_the_kernel_cannot_hold_to_its_bound_is_shrunk_by_what_it_holds_above() {
    let mut rig = incompressible();
    // The kernel could not compress it to its bound, and it never stalls,
    // since it allocates nothing more: the other one pays while the host
    // stays below its low watermark.
    for second in 2..12 {
        rig.at(second);
        rig.uses(1, 6 * GIB, 0, 0, 0);
        let actions = rig.available(2 * GIB);
        assert!(
            shrinks(&actions).is_empty(),
            "not before the hold: {actions:?}"
        );
        assert!(!rig.levels().short);
        assert_eq!(rig.levels().over_bound, 1);
    }
    // Its own readings stay as they were from here on: a reading of it
    // would be what decides.
    rig.at(12);
    let actions = rig.available(2 * GIB);
    // Its guest frees what it holds above its bound, never below its
    // request; the one within its request is never asked.
    let [(1, free, keep, request)] = shrinks(&actions)[..] else {
        panic!("{actions:?}");
    };
    assert_eq!((free, keep), (2 * GIB, GIB));
    // Not a shortage of the host's: the kernel could not hold it.
    assert_eq!(
        causes(&actions),
        [(
            1,
            ShrinkCause::OverBound {
                over: 2 * GIB,
                available: 2 * GIB
            }
        )]
    );
    assert!(!sleeps(&actions));
    // It had nothing left to end: its VM is ended while it still costs
    // the others, once what its guest did had time to show.
    rig.send(Input::Shrunk {
        sandbox: SandboxId(1),
        request,
        freed: 0,
        spent: true,
    });
    rig.at(21);
    assert!(
        ended(&rig.available(2 * GIB)).is_empty(),
        "it settles first"
    );
    rig.at(22);
    let actions = rig.available(2 * GIB);
    assert_eq!(ended(&actions), [1]);
    assert!(
        matches!(causes(&actions)[..], [(1, ShrinkCause::OverBound { .. })]),
        "{actions:?}"
    );
    assert_eq!(rig.level(2), Level::Running);
}

#[test]
fn a_sandbox_back_within_its_bound_or_a_host_back_above_its_low_watermark_stops_the_hold() {
    let mut rig = incompressible();
    // Each reading: when, 1's resident size, compressed and swapped, what
    // is available, and whether 1 holds more than its last bound.
    let readings = [
        (2, 6 * GIB, 0, 0, 2 * GIB, 1),
        // The host has its low watermark again: the hold starts over, and
        // 1 may hold 6 GiB.
        (8, 6 * GIB, 0, 0, 5 * GIB, 0),
        // Below it again, but 1 is within that bound; it may hold 4 GiB.
        (9, 6 * GIB, 0, 0, 2 * GIB, 0),
        // The kernel compressed it to that, and then to the 3 GiB next.
        (10, 4 * GIB, GIB, 3 * GIB, 3 * GIB, 0),
        (13, 3 * GIB, GIB + GIB / 4, 4 * GIB, 3 * GIB + GIB / 2, 0),
    ];
    for (second, resident, compressed, swapped, available, over) in readings {
        rig.at(second);
        rig.uses(1, resident, compressed, swapped, 0);
        let actions = rig.available(available);
        assert_eq!(rig.levels().over_bound, over, "at {second} s");
        assert!(
            shrinks(&actions).is_empty() && ended(&actions).is_empty(),
            "at {second} s: {actions:?}"
        );
        assert!(!rig.levels().short, "at {second} s");
    }
}

#[test]
fn a_guest_asked_to_shrink_has_room_to_answer_and_is_bounded_again_after() {
    let mut rig = incompressible();
    for second in 2..12 {
        rig.at(second);
        rig.uses(1, 6 * GIB, 0, 0, 0);
        rig.available(2 * GIB);
    }
    rig.at(12);
    let actions = rig.available(2 * GIB);
    // Its high is lifted to what it holds and the least a shrink frees,
    // with the shrink: past its high its guest could not run to answer.
    assert_eq!(bounds(&actions), [(1, GIB, Some(6 * GIB + 256 * MIB))]);
    let [(1, _, _, request)] = shrinks(&actions)[..] else {
        panic!("{actions:?}");
    };
    // Until it answers it is not bounded again.
    rig.at(13);
    rig.uses(1, 6 * GIB + 200 * MIB, 0, 0, 0);
    assert_eq!(bounds(&rig.available(2 * GIB - 200 * MIB)), []);
    assert_eq!(rig.levels().over_bound, 0);
    rig.send(Input::Shrunk {
        sandbox: SandboxId(1),
        request,
        freed: 3 * GIB,
        spent: false,
    });
    // The first reading after its answer bounds it again.
    rig.at(14);
    rig.uses(1, 3 * GIB, 0, 0, 0);
    assert_eq!(bounds(&rig.available(5 * GIB)), [(1, GIB, Some(4 * GIB))]);
    rig.at(15);
    rig.uses(1, 3 * GIB, 0, 0, 0);
    assert_eq!(bounds(&rig.available(5 * GIB)), []);
}

#[test]
fn a_vm_the_kernel_holds_above_its_bound_is_bounded_again_once_it_comes_down() {
    let mut rig = incompressible();
    // The kernel could not compress it: its high stays at the 6 GiB it
    // holds, and bounding it again would change nothing.
    rig.at(2);
    rig.held(1, 6 * GIB, 0, 0, 0, Some(6 * GIB));
    assert_eq!(bounds(&rig.available(2 * GIB)), []);
    // It freed 3 GiB: bounded again, the high comes down to its bound.
    rig.at(3);
    rig.held(1, 3 * GIB, 0, 0, 0, Some(6 * GIB));
    assert_eq!(bounds(&rig.available(5 * GIB)), [(1, GIB, Some(4 * GIB))]);
    // Where it is now, there is nothing more to do.
    rig.at(4);
    rig.held(1, 3 * GIB, 0, 0, 0, Some(4 * GIB));
    assert_eq!(bounds(&rig.available(5 * GIB)), []);
}

#[test]
fn a_vm_the_kernel_is_bringing_down_is_not_over_its_bound_until_it_stops() {
    let mut rig = incompressible();
    // It comes down 128 MiB a reading, slowly but steadily, and what it
    // gives back is available: it is on its way to its 4 GiB bound.
    let mut resident = 6 * GIB;
    for second in 2..13 {
        rig.at(second);
        resident -= 128 * MIB;
        rig.uses(1, resident, 0, 0, 0);
        let actions = rig.available(2 * GIB + (6 * GIB - resident));
        assert_eq!(rig.levels().over_bound, 0, "at {second} s");
        assert_eq!(shrinks(&actions), [], "at {second} s");
    }
    // It stops 640 MiB above it: from then on the kernel cannot hold it,
    // and once that has lasted the hold its guest frees the rest.
    let available = 2 * GIB + (6 * GIB - resident);
    for second in 13..23 {
        rig.at(second);
        rig.uses(1, resident, 0, 0, 0);
        let actions = rig.available(available);
        assert_eq!(rig.levels().over_bound, 1, "at {second} s");
        assert_eq!(shrinks(&actions), [], "at {second} s");
    }
    // A reading of it would be what decides: the host reads first.
    rig.at(23);
    let actions = rig.available(available);
    let [(1, free, keep, _)] = shrinks(&actions)[..] else {
        panic!("{actions:?}");
    };
    assert_eq!((free, keep), (640 * MIB, GIB));
}

#[test]
fn a_vm_the_engine_is_still_bringing_down_is_given_the_descent_before_it_counts_as_not_held() {
    let mut rig = incompressible();
    // The kernel ages its pages before it compresses any: for a minute
    // it does not come down, while the engine is still at work on it.
    // It is reported, never shrunk for it.
    for second in 2..62 {
        rig.at(second);
        let actions = rig.descending(1, 6 * GIB, 2 * GIB);
        assert_eq!(shrinks(&actions), [], "at {second} s");
        assert_eq!(rig.levels().over_bound, 0, "at {second} s");
        assert_eq!(rig.levels().bringing_down, 1, "at {second} s");
        assert_eq!(
            rig.host.next_deadline(),
            Some(At::from_duration(Duration::from_secs(62))),
            "at {second} s"
        );
    }
    // A minute without coming down a step: the kernel cannot hold it, and
    // its guest frees what it holds above its bound. Its own readings
    // stay as they were: a reading of it would be what decides.
    rig.at(62);
    let actions = rig.available(2 * GIB);
    assert_eq!(rig.levels().over_bound, 1);
    assert_eq!(rig.levels().bringing_down, 0);
    let [(1, free, keep, _)] = shrinks(&actions)[..] else {
        panic!("{actions:?}");
    };
    assert_eq!((free, keep), (2 * GIB, GIB));
    assert!(!sleeps(&actions));
}

#[test]
fn a_vm_the_kernel_starts_to_compress_late_is_never_shrunk() {
    let mut rig = incompressible();
    // Twenty seconds of aging, twice the hold, then it comes down 256 MiB
    // a reading to its 4 GiB bound, and what it gives back is available.
    for second in 2..22 {
        rig.at(second);
        let actions = rig.descending(1, 6 * GIB, 2 * GIB);
        assert_eq!(shrinks(&actions), [], "at {second} s");
    }
    let mut resident = 6 * GIB;
    for second in 22..30 {
        rig.at(second);
        resident -= 256 * MIB;
        let actions = rig.descending(1, resident, 2 * GIB + (6 * GIB - resident));
        assert_eq!(shrinks(&actions), [], "at {second} s");
        assert_eq!(rig.levels().over_bound, 0, "at {second} s");
        assert_eq!(rig.levels().bringing_down, 0, "at {second} s");
    }
    // At its bound the engine is done, and nothing is asked of it.
    for second in 30..50 {
        rig.at(second);
        rig.uses(1, 4 * GIB, 0, 0, 0);
        let actions = rig.available(4 * GIB);
        assert!(
            shrinks(&actions).is_empty() && ended(&actions).is_empty(),
            "at {second} s: {actions:?}"
        );
        assert_eq!(rig.levels().over_bound, 0, "at {second} s");
    }
}

#[test]
fn a_vm_the_engine_brought_down_as_far_as_the_kernel_takes_is_shrunk_once_the_hold_has_passed() {
    let mut rig = incompressible();
    for second in 2..20 {
        rig.at(second);
        let actions = rig.descending(1, 6 * GIB, 2 * GIB);
        assert_eq!(shrinks(&actions), [], "at {second} s");
    }
    // The engine gives up above the bound: the kernel takes no more. It
    // has not come down for longer than the hold, so its guest is asked
    // at once.
    rig.at(20);
    let actions = rig.read(1, 6 * GIB, 0, 0, 0, None, false);
    let [(1, free, keep, _)] = shrinks(&actions)[..] else {
        panic!("{actions:?}");
    };
    assert_eq!((free, keep), (2 * GIB, GIB));
}

/// A borrower the kernel holds above its bound, and a neighbour that may
/// still take 6 GiB within its request, on a host whose room below the wall
/// goes from 2 GiB by `fell` MiB a second: what the host does on the
/// readings at seconds 0 to 2. The engine is still `bringing_down` the
/// borrower, or found that its memory does not compress.
fn falling(rig: &mut Rig, fell: u64, bringing_down: bool) -> Vec<Action> {
    rig.incompressible = !bringing_down;
    rig.running(1, GIB, 16 * GIB, 9 * GIB, true);
    rig.running(2, 8 * GIB, 8 * GIB, 2 * GIB, true);
    let mut actions = Vec::new();
    for second in 0..3 {
        rig.at(second);
        actions.extend(rig.read(1, 9 * GIB, 0, 0, 0, None, bringing_down));
        actions.extend(rig.near(GIB, 2 * GIB - second * fell * MIB, 0));
    }
    actions
}

fn asks_for_cache(actions: &[Action]) -> Vec<u128> {
    actions
        .iter()
        .filter_map(|action| match action {
            Action::DropKeptCache { borrower } => Some(borrower.0),
            _ => None,
        })
        .collect()
}

#[test]
fn a_borrower_is_asked_at_once_when_the_room_left_will_not_last() {
    // 100 MiB a second: it lasts 18 s, so the hold is waited out.
    let mut rig = Rig::new();
    assert_eq!(shrinks(&falling(&mut rig, 100, false)), []);
    // 400 MiB a second leaves 1.2 GiB, three seconds: no hold is waited.
    let mut rig = Rig::new();
    let actions = falling(&mut rig, 400, false);
    let asked = shrinks(&actions);
    assert_eq!(asked.len(), 1, "{actions:?}");
    assert_eq!(
        (asked[0].0, asked[0].2),
        (1, GIB),
        "the borrower, to its request"
    );
    assert_eq!(ended(&actions), []);
}

#[test]
fn room_that_goes_while_the_host_is_above_its_low_watermark_asks_nobody() {
    let mut rig = Rig::new();
    rig.running(1, GIB, 16 * GIB, 9 * GIB, true);
    for second in 0..20 {
        rig.at(second);
        rig.uses(1, 9 * GIB, 0, 0, 0);
        let actions = rig.near(4 * GIB, (20 - second) * 100 * MIB, 0);
        assert_eq!(shrinks(&actions), [], "at {second} s");
    }
}

#[test]
fn one_still_brought_down_is_asked_once_hardly_any_room_is_left() {
    // 300 MiB a second, and slower at the end. Nothing is available long
    // before, where the VMs are slowed well below the wall.
    let mut rig = Rig::new();
    assert_eq!(shrinks(&falling(&mut rig, 300, true)), []);
    assert_eq!(rig.levels().bringing_down, 1);
    for (second, room) in [(3, 1148), (4, 848), (5, 548), (6, 280), (7, 200)] {
        rig.at(second);
        rig.read(1, 9 * GIB, 0, 0, 0, None, true);
        assert_eq!(shrinks(&rig.near(0, room * MIB, 0)), [], "at {second} s");
    }
    rig.at(8);
    rig.read(1, 9 * GIB, 0, 0, 0, None, true);
    let actions = rig.near(0, 120 * MIB, 0);
    assert_eq!(shrinks(&actions).len(), 1, "{actions:?}");
    assert_eq!(ended(&actions), []);
}

#[test]
fn sandboxes_held_back_at_the_end_of_their_room_wait_two_seconds_for_an_answer() {
    // The kernel lets nobody take more, a neighbour within its request
    // neither, so the room left does not go any more.
    let mut rig = Rig::new();
    assert_eq!(shrinks(&falling(&mut rig, 300, true)), []);
    let mut asked = None;
    let mut done = None;
    for look in 1..60_u64 {
        rig.now = At::from_duration(Duration::from_millis(2000 + look * 100));
        let actions = rig.look(1448_u64.saturating_sub(look * 100).max(66) * MIB, 0);
        if !shrinks(&actions).is_empty() {
            asked.get_or_insert(look);
        }
        if ended(&actions) == [1] {
            done.get_or_insert(look);
        }
    }
    // Under 128 MiB it is asked, unless there is no time to: 100 MiB a look
    // leaves none.
    assert_eq!((asked, done), (None, Some(14)));

    let mut rig = Rig::new();
    assert_eq!(shrinks(&falling(&mut rig, 300, true)), []);
    let (mut asked, mut done) = (None, None);
    for look in 1..90_u64 {
        rig.now = At::from_duration(Duration::from_millis(2000 + look * 100));
        // It slows down before it stops.
        let room = if look < 13 {
            1448 - look * 100
        } else {
            248_u64.saturating_sub((look - 12) * 5).max(66)
        };
        let actions = rig.look(room * MIB, 0);
        if !shrinks(&actions).is_empty() {
            asked.get_or_insert(look);
        }
        if ended(&actions) == [1] {
            done.get_or_insert(look);
        }
    }
    let (asked, done) = (asked.unwrap(), done.unwrap());
    assert_eq!(done - asked, 20, "asked at {asked}, ended at {done}");
}

#[test]
fn the_wall_read_between_two_samples_is_enough_to_ask_and_to_end() {
    let mut rig = Rig::new();
    assert_eq!(shrinks(&falling(&mut rig, 300, true)), []);
    let (mut asked, mut done) = (None, None);
    // 200 MiB a second from here on, looked at twelve times a second.
    for look in 1..90_u64 {
        rig.now = At::from_duration(Duration::from_millis(2000 + look * 1000 / 12));
        let actions = rig.look(1448_u64.saturating_sub(look * 200 / 12) * MIB, 0);
        if !shrinks(&actions).is_empty() {
            asked.get_or_insert(look);
        }
        if ended(&actions) == [1] {
            done.get_or_insert(look);
        }
    }
    let (asked, done) = (asked.unwrap(), done.unwrap());
    assert!(asked < done, "asked at {asked}, ended at {done}");
    assert!(
        1448 - done * 200 / 12 >= 70,
        "a third of a second was left for its memory to come back: ended at {done}"
    );
}

#[test]
fn a_borrower_first_bounded_a_second_before_the_wall_is_ended_within_it() {
    // It was within its bound until the last sample, and whether its memory
    // compresses is not known yet.
    let mut rig = Rig::new();
    rig.incompressible = false;
    rig.running(1, GIB, 16 * GIB, 9 * GIB, true);
    rig.running(2, 8 * GIB, 8 * GIB, 2 * GIB, true);
    for (second, room) in [(0, 4100), (1, 2500), (2, 900)] {
        rig.at(second);
        rig.uses(1, 9 * GIB, 0, 0, 0);
        let actions = rig.near((room - 64) * MIB, room * MIB, 0);
        assert_eq!(shrinks(&actions), [], "at {second} s");
    }
    let mut looks = (1..=3_u64).map(|look| {
        rig.now = At::from_duration(Duration::from_millis(2000 + look * 250));
        rig.look((900 - look * 270) * MIB, 0)
    });
    assert_eq!(shrinks(&looks.next().unwrap()), [], "630 MiB left");
    assert_eq!(shrinks(&looks.next().unwrap()), [], "360 MiB left");
    // Its guest could not answer in the tenth of a second that is left.
    let last = looks.next().unwrap();
    assert_eq!(shrinks(&last), [], "90 MiB left: {last:?}");
    assert_eq!(ended(&last), [1], "90 MiB left: {last:?}");
}

#[test]
fn growth_that_stops_in_time_costs_a_borrower_that_may_still_compress_nothing() {
    // The neighbour takes 1 GiB, at whatever rate, and stops with 140 MiB
    // of room left. The kernel has not begun to take from the borrower, or
    // it paused between two steps.
    let rates = [100, 150, 300, 500, 700, 1000, 4000_u64];
    for (rate, bringing_down) in rates
        .into_iter()
        .flat_map(|rate| [(rate, true), (rate, false)])
    {
        let mut rig = Rig::new();
        rig.incompressible = false;
        rig.running(1, GIB, 16 * GIB, 9 * GIB, true);
        rig.running(2, 8 * GIB, 8 * GIB, 2 * GIB, true);
        for look in 0..60_u64 {
            rig.now = At::from_duration(Duration::from_millis(look * 250));
            let grown = (look.saturating_sub(10) * rate / 4).min(1024);
            let room = (1164 - grown) * MIB;
            let actions = if look % 4 == 0 {
                // Paused, it comes down a step every five seconds: the hold
                // is never up.
                let paused = if bringing_down {
                    0
                } else {
                    look / 20 * 64 * MIB
                };
                rig.read(1, 9 * GIB - paused, 0, 0, 0, None, bringing_down);
                rig.near(room - 64 * MIB, room, 0)
            } else {
                rig.look(room, 0)
            };
            assert_eq!(shrinks(&actions), [], "{rate} MiB/s, look {look}");
            assert_eq!(ended(&actions), [], "{rate} MiB/s, look {look}");
        }
    }
}

#[test]
fn one_found_not_to_compress_is_asked_while_the_engine_is_still_at_it() {
    // Its cache still goes, which takes time; the rest never will.
    let mut rig = Rig::new();
    rig.running(1, GIB, 16 * GIB, 9 * GIB, true);
    rig.at(1);
    rig.read(1, 9 * GIB, 0, 0, 0, None, true);
    rig.near(GIB, 2050 * MIB, 0);
    rig.at(2);
    rig.read(1, 9 * GIB, 0, 0, 0, None, true);
    let actions = rig.near(GIB, 1640 * MIB, 0);
    assert_eq!(shrinks(&actions).len(), 1, "{actions:?}");
}

#[test]
fn a_guest_that_freed_enough_keeps_its_vm_until_that_is_due_if_the_room_lasts() {
    // When its VM is ended, in quarters of a second after its guest
    // answered that it freed `freed`, with `room` MiB left by then that
    // goes by `fell` MiB a look.
    let ends = |freed: u64, room: u64, fell: u64| {
        let mut rig = Rig::new();
        let asked = shrinks(&falling(&mut rig, 400, false));
        rig.now = At::from_duration(Duration::from_millis(2100));
        rig.send(Input::Shrunk {
            sandbox: SandboxId(1),
            request: asked[0].3,
            freed,
            spent: false,
        });
        (1..=20_u64).find(|look| {
            rig.now = At::from_duration(Duration::from_millis(2100 + look * 250));
            ended(&rig.look(room.saturating_sub(look * fell) * MIB, 0)) == [1]
        })
    };
    // Too little to wait for: the last call as for any other.
    let little = ends(64 * MIB, 900, 100).unwrap();
    // Gone before the memory is due: the VM ends in time.
    let short = ends(3 * GIB, 1000, 140).unwrap();
    // It lasts just long enough, and the memory never comes.
    let enough = ends(3 * GIB, 1100, 100).unwrap();
    assert!(little <= 8, "{little}");
    assert!(short <= 7, "{short}");
    assert!((10..=11).contains(&enough), "{enough}");
    // Comes, or the growth stops: it keeps its VM.
    assert_eq!(ends(3 * GIB, 1200, 0), None);
}

#[test]
fn kept_cache_dropped_at_the_last_call_has_one_more_look_to_show() {
    let mut rig = Rig::new();
    assert_eq!(shrinks(&falling(&mut rig, 400, false)).len(), 1);
    let mut look = |millis: u64, room: u64, kept: u64| {
        rig.now = At::from_duration(Duration::from_millis(millis));
        rig.look(room * MIB, kept)
    };
    let actions = look(3000, 120, 2 * GIB);
    assert_eq!(asks_for_cache(&actions), [1]);
    assert_eq!(ended(&actions), []);
    assert_eq!(ended(&look(3100, 115, 2 * GIB)), []);
    // Read back, or never dropped: it does not wait again.
    assert_eq!(ended(&look(3250, 100, 2 * GIB)), [1]);
}

#[test]
fn a_rush_lifts_the_borrower_by_no_more_than_a_step() {
    let mut rig = Rig::new();
    let actions = falling(&mut rig, 400, false);
    assert!(
        bounds(&actions).contains(&(1, GIB, Some(9 * GIB + 64 * MIB))),
        "{actions:?}"
    );
}

#[test]
fn a_vm_whose_guest_does_not_answer_is_ended_while_its_memory_can_still_come_back() {
    let mut rig = Rig::new();
    assert_eq!(shrinks(&falling(&mut rig, 400, false)).len(), 1);
    // It went slower since: more than three seconds left.
    rig.at(3);
    rig.uses(1, 9 * GIB, 0, 0, 0);
    assert_eq!(ended(&rig.near(600 * MIB, 1100 * MIB, 0)), []);
    // A third of a second left, whatever is still available.
    rig.at(4);
    rig.uses(1, 9 * GIB, 0, 0, 0);
    let actions = rig.near(150 * MIB, 120 * MIB, 0);
    assert_eq!(ended(&actions), [1], "the one that borrowed");
    // One at a time: its memory is on its way back.
    rig.running(3, GIB, 16 * GIB, 9 * GIB, true);
    rig.now = At::from_duration(Duration::from_millis(4500));
    rig.uses(3, 9 * GIB, 0, 0, 0);
    let actions = rig.near(0, 80 * MIB, 0);
    assert_eq!((shrinks(&actions), ended(&actions)), (vec![], vec![]));
    // It should have begun to come, and what is left does not last until
    // all of it would have.
    rig.at(5);
    rig.uses(3, 9 * GIB, 0, 0, 0);
    let actions = rig.near(0, 48 * MIB, 0);
    assert_eq!(ended(&actions), [3]);
}

/// Two borrowers, 1 with the most, and a neighbour that may still take
/// 10 GiB within its request: the guest of 1 is asked at second 2, when
/// 1.2 GiB of room goes by 400 MiB a second.
fn two_borrow() -> (Rig, ShrinkRequest) {
    let mut rig = Rig::new();
    rig.running(1, GIB, 16 * GIB, 5 * GIB, true);
    rig.running(2, GIB, 16 * GIB, 4 * GIB + 512 * MIB, true);
    rig.running(3, 12 * GIB, 12 * GIB, 2 * GIB, true);
    let mut asked = Vec::new();
    for second in 0..3 {
        rig.at(second);
        rig.uses(1, 5 * GIB, 0, 0, 0);
        rig.uses(2, 4 * GIB + 512 * MIB, 0, 0, 0);
        asked.extend(shrinks(&rig.near(GIB, (2048 - second * 400) * MIB, 0)));
    }
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].0, 1);
    (rig, asked[0].3)
}

#[test]
fn a_guest_that_gave_back_what_it_was_asked_keeps_its_vm_and_the_next_is_asked() {
    let (mut rig, request) = two_borrow();
    rig.now = At::from_duration(Duration::from_millis(2300));
    rig.send(Input::Shrunk {
        sandbox: SandboxId(1),
        request,
        freed: 3 * GIB,
        spent: false,
    });
    // What it freed is back at second 5, and goes again.
    let (mut asked, mut done) = (Vec::new(), Vec::new());
    for quarter in 10..60_u64 {
        if !done.is_empty() {
            break;
        }
        rig.now = At::from_duration(Duration::from_millis(quarter * 250));
        let room = if quarter < 20 {
            1200 - (quarter - 10) * 40
        } else {
            3800_u64.saturating_sub((quarter - 20) * 125).max(100)
        };
        let actions = if quarter % 4 == 0 {
            let held = if quarter < 20 { 5 * GIB } else { 2 * GIB };
            rig.uses(1, held, 0, 0, 0);
            rig.uses(2, 4 * GIB + 512 * MIB, 0, 0, 0);
            rig.near((room - 60) * MIB, room * MIB, 0)
        } else {
            rig.look(room * MIB, 0)
        };
        asked.extend(shrinks(&actions).iter().map(|shrink| shrink.0));
        done.extend(ended(&actions));
    }
    assert_eq!(asked, [2], "the one still above its bound");
    assert_eq!(done, [2], "its guest never answered");
}

/// What the host does from second 3 on as the room left goes down slowly,
/// from 200 MiB, and the sandboxes of [`two_borrow`] hold as much as they
/// did: whose guest is asked, and whose VM is ended, by quarters of a
/// second.
fn slowly(rig: &mut Rig, quarters: std::ops::Range<u64>) -> Vec<(u64, u128, bool)> {
    let mut done = Vec::new();
    for quarter in quarters {
        rig.now = At::from_duration(Duration::from_millis(quarter * 250));
        let room = 200_u64.saturating_sub((quarter - 12) * 10).max(100) * MIB;
        let actions = if quarter % 4 == 0 {
            rig.uses(1, 5 * GIB, 0, 0, 0);
            rig.uses(2, 4 * GIB + 512 * MIB, 0, 0, 0);
            rig.near(0, room, 0)
        } else {
            rig.look(room, 0)
        };
        let asked = shrinks(&actions);
        done.extend(asked.iter().map(|shrink| (quarter, shrink.0, false)));
        done.extend(ended(&actions).iter().map(|id| (quarter, *id, true)));
    }
    done
}

#[test]
fn what_a_guest_freed_is_waited_for_and_then_it_is_asked_again_before_its_vm_is_ended() {
    let (mut rig, request) = two_borrow();
    rig.now = At::from_duration(Duration::from_millis(3000));
    rig.send(Input::Shrunk {
        sandbox: SandboxId(1),
        request,
        freed: GIB,
        spent: false,
    });
    // Under 128 MiB from second 5 on, and what it freed is due at 5.5.
    // Then, still above its bound, its guest has two seconds again.
    let done = slowly(&mut rig, 12..32);
    assert_eq!(done, [(22, 1, false), (30, 1, true)]);
}

#[test]
fn a_guest_that_freed_next_to_nothing_is_not_asked_again_at_once() {
    let (mut rig, request) = two_borrow();
    let answers = |rig: &mut Rig, ms, request, freed| {
        rig.now = At::from_duration(Duration::from_millis(ms));
        rig.send(Input::Shrunk {
            sandbox: SandboxId(1),
            request,
            freed,
            spent: false,
        })
    };
    answers(&mut rig, 3000, request, GIB);
    assert_eq!(slowly(&mut rig, 12..23), [(22, 1, false)]);
    let again = ShrinkRequest(request.0 + 1);
    let actions = answers(&mut rig, 5550, again, 5 * MIB);
    // The other is asked at once, and this one's two seconds go on.
    let asked: Vec<u128> = shrinks(&actions).iter().map(|shrink| shrink.0).collect();
    assert_eq!((asked, ended(&actions)), (vec![2], vec![]));
    assert_eq!(slowly(&mut rig, 23..32), [(30, 1, true)]);
}

#[test]
fn nothing_is_waited_for_after_a_guest_that_failed() {
    let (mut rig, request) = two_borrow();
    rig.now = At::from_duration(Duration::from_millis(2300));
    rig.send(Input::ShrinkFailed {
        sandbox: SandboxId(1),
        request,
    });
    // The other is asked while there is time, in place of ending this one.
    rig.at(3);
    rig.uses(1, 5 * GIB, 0, 0, 0);
    rig.uses(2, 4 * GIB + 512 * MIB, 0, 0, 0);
    let actions = rig.near(GIB, 1000 * MIB, 0);
    let asked = shrinks(&actions).iter().map(|shrink| shrink.0).collect();
    assert_eq!((asked, ended(&actions)), (vec![2], vec![]));
}

#[test]
fn a_guest_back_within_its_bound_that_has_not_answered_holds_up_nobody() {
    let (mut rig, _) = two_borrow();
    let mut actions = Vec::new();
    for (second, room) in [(3, 200), (4, 160), (5, 140), (6, 126)] {
        assert_eq!(shrinks(&actions), [], "by {second} s");
        rig.at(second);
        rig.uses(1, 2 * GIB, 0, 0, 0);
        rig.uses(2, 4 * GIB + 512 * MIB, 0, 0, 0);
        actions = rig.near(0, room * MIB, 0);
    }
    let asked = shrinks(&actions).iter().map(|shrink| shrink.0).collect();
    assert_eq!((asked, ended(&actions)), (vec![2], vec![]));
}

/// What the host does by quarters of a second from second 0 on, with ten
/// borrowers of 3 GiB each and `available` memory, as the room left goes
/// from 200 MiB to 100 within five seconds and stays there: whose guest is
/// asked, whose VM is ended, and how far above its bound each was.
fn ten_alike(available: u64) -> Vec<(u64, u128, bool, u64)> {
    let mut rig = Rig::new();
    for id in 1..=10 {
        rig.running(id, GIB, 16 * GIB, 3 * GIB, true);
    }
    let mut left: Vec<u128> = (1..=10).collect();
    let mut done = Vec::new();
    for quarter in 0..40_u64 {
        rig.now = At::from_duration(Duration::from_millis(quarter * 250));
        let room = 200_u64.saturating_sub(quarter * 5).max(100) * MIB;
        let actions = if quarter % 4 == 0 {
            for id in &left {
                rig.uses(*id, 3 * GIB, 0, 0, 0);
            }
            rig.near(available, room, 0)
        } else {
            rig.look(room, 0)
        };
        for (id, cause) in causes(&actions) {
            let ShrinkCause::OverBound { over, .. } = cause else {
                panic!("the host is not short: {cause:?}");
            };
            let ends = ended(&actions).contains(&id);
            if ends {
                left.retain(|other| *other != id);
                rig.send(Input::Lost {
                    sandbox: SandboxId(id),
                });
            }
            done.push((quarter, id, ends, over));
        }
    }
    done
}

#[test]
fn near_the_wall_borrowers_each_hardly_above_their_bound_pay_one_after_the_other() {
    // 300 MiB under the low watermark: 30 above its bound for each.
    let done = ten_alike(4 * GIB - 300 * MIB);
    assert!(done.iter().all(|(.., over)| *over <= 64 * MIB), "{done:?}");
    let done = done.iter().map(|(at, id, ends, _)| (*at, *id, *ends));
    // Under 128 MiB from quarter 15 on: the guest of one is asked, its VM
    // ended after two seconds without an answer, and the next one asked
    // once that one's memory is due.
    assert_eq!(
        done.collect::<Vec<_>>(),
        [
            (15, 10, false),
            (23, 10, true),
            (29, 9, false),
            (37, 9, true)
        ]
    );
}

#[test]
fn near_the_wall_borrowers_within_their_bounds_pay_nothing_above_the_low_watermark() {
    assert_eq!(ten_alike(4 * GIB + 64 * MIB), []);
}

/// The VM of 2 is ended at second 8. At 8.25 the guest of 1, asked long
/// before and back within its request since, gets `late`. Returns when the
/// next guest is asked, in milliseconds, and whose.
fn next_after(late: impl Fn(SandboxId, ShrinkRequest) -> Input) -> Option<(u64, u128)> {
    let (mut rig, request) = two_borrow();
    rig.running(4, GIB, 16 * GIB, 4 * GIB, true);
    for quarter in 12..48_u64 {
        let ms = quarter * 250;
        rig.now = At::from_duration(Duration::from_millis(ms));
        let mut actions = Vec::new();
        if quarter == 33 {
            actions.extend(rig.send(late(SandboxId(1), request)));
        }
        // Room that goes until second 6, and then stays.
        let room = 126 + 24_u64.saturating_sub(quarter) * 10;
        actions.extend(rig.look(room * MIB, 0));
        if ended(&actions) == [2] {
            assert_eq!(ms, 8000);
            rig.send(Input::Lost {
                sandbox: SandboxId(2),
            });
        } else if quarter > 32
            && let Some((next, ..)) = shrinks(&actions).first()
        {
            return Some((ms, *next));
        }
        if quarter % 4 == 0 {
            rig.uses(1, GIB, 0, 0, 0);
            if quarter < 32 {
                rig.uses(2, 4 * GIB + 512 * MIB, 0, 0, 0);
            }
            rig.uses(4, 4 * GIB, 0, 0, 0);
            rig.available(0);
        }
    }
    None
}

#[test]
fn a_late_answer_does_not_hide_what_an_ended_vm_gives_back() {
    // Due a second and a half after the end, whatever 1 says.
    let little = |sandbox, request| Input::Shrunk {
        sandbox,
        request,
        freed: 5 * MIB,
        spent: false,
    };
    assert_eq!(next_after(little), Some((9500, 4)));
    let failed = |sandbox, request| Input::ShrinkFailed { sandbox, request };
    assert_eq!(next_after(failed), Some((9500, 4)));
}

#[test]
fn a_guest_with_nothing_left_waits_for_the_others_while_there_is_time() {
    let (mut rig, request) = two_borrow();
    rig.now = At::from_duration(Duration::from_millis(2300));
    rig.send(Input::Shrunk {
        sandbox: SandboxId(1),
        request,
        freed: 256 * MIB,
        spent: true,
    });
    let mut asked = Vec::new();
    for second in 3..=5 {
        rig.at(second);
        rig.uses(1, 4 * GIB + 768 * MIB, 0, 0, 0);
        rig.uses(2, 4 * GIB + 512 * MIB, 0, 0, 0);
        let actions = rig.near(GIB, (2000 - second * 300) * MIB, 0);
        assert_eq!(ended(&actions), [], "at {second} s");
        asked.extend(shrinks(&actions).iter().map(|shrink| shrink.0));
    }
    assert_eq!(asked, [2]);
}

#[test]
fn a_vm_restored_since_its_guest_was_asked_is_asked_again_before_it_is_ended() {
    let (mut rig, _) = two_borrow();
    rig.now = At::from_duration(Duration::from_millis(2300));
    let sandbox = SandboxId(1);
    rig.send(Input::Lost { sandbox });
    rig.send(Input::Remove { sandbox });
    rig.running(1, GIB, 16 * GIB, 5 * GIB, true);
    rig.send(Input::Lost {
        sandbox: SandboxId(2),
    });
    let mut actions = Vec::new();
    for (second, room) in [(3, 200), (4, 160), (5, 140), (6, 126)] {
        assert_eq!(shrinks(&actions), [], "by {second} s");
        rig.at(second);
        rig.uses(1, 5 * GIB, 0, 0, 0);
        actions = rig.near(0, room * MIB, 0);
    }
    assert_eq!(ended(&actions), [], "{actions:?}");
    assert_eq!(shrinks(&actions).len(), 1, "{actions:?}");
}

#[test]
fn in_a_rush_a_guest_is_asked_for_what_goes_until_the_next_can_have_answered_too() {
    let over = |fell: u64| {
        let mut rig = Rig::new();
        let asked = shrinks(&falling(&mut rig, fell, false));
        assert_eq!(asked.len(), 1);
        asked[0].1
    };
    // Ten seconds at 40 MiB a second more.
    assert_eq!(over(440) - over(400), 400 * MIB);
    // Never more than it borrowed.
    assert_eq!(over(900), 8 * GIB);
}

#[test]
fn a_vm_ended_in_time_is_ended_for_what_its_guest_was_asked_for() {
    // Everyone held to their request leaves the host 1 GiB short.
    let mut rig = Rig::new();
    rig.running(1, 2 * GIB, 16 * GIB, 4 * GIB, true);
    rig.running(2, 8 * GIB, 8 * GIB, 7 * GIB, true);
    let mut actions = Vec::new();
    for (second, room) in [(0, 2000), (1, 1400), (2, 700), (3, 100)] {
        rig.at(second);
        rig.uses(1, 4 * GIB, 0, 0, 0);
        actions = rig.near(GIB, room * MIB, 0);
    }
    let cause = causes(&actions);
    assert_eq!(ended(&actions), [1], "{actions:?}");
    assert!(
        matches!(cause[..], [(1, ShrinkCause::Short { shortfall, .. })] if shortfall == GIB),
        "{cause:?}"
    );
}

#[test]
fn a_vm_is_not_ended_early_on_the_reading_that_asked_its_guest() {
    let mut rig = Rig::new();
    rig.running(1, GIB, 16 * GIB, 9 * GIB, true);
    rig.near(GIB, 2 * GIB, 0);
    rig.at(1);
    rig.uses(1, 9 * GIB, 0, 0, 0);
    let actions = rig.near(0, 300 * MIB, 0);
    assert_eq!(shrinks(&actions).len(), 1, "{actions:?}");
    assert_eq!(ended(&actions), []);
    let actions = rig.send(Input::Tick);
    assert_eq!(ended(&actions), [], "no reading since");
}

#[test]
fn an_asked_guest_that_brings_the_room_back_keeps_its_vm() {
    let mut rig = Rig::new();
    assert_eq!(shrinks(&falling(&mut rig, 400, false)).len(), 1);
    // It has not answered yet, but what it drops already reaches the host.
    for (second, room) in [(3, 848), (4, 900), (5, 1200), (6, 1500)] {
        rig.at(second);
        rig.uses(1, 9 * GIB, 0, 0, 0);
        let actions = rig.near(0, room * MIB, 0);
        if second > 3 {
            assert_eq!(ended(&actions), [], "at {second} s");
        }
    }
}

#[test]
fn kept_cache_is_dropped_before_a_guest_is_shrunk_and_not_again_soon() {
    let mut rig = incompressible();
    let mut dropped = None;
    let mut asked = None;
    for second in 1..90 {
        rig.at(second);
        rig.uses(1, 9 * GIB, 0, 0, 0);
        // Whatever is dropped is read back at once.
        let actions = rig.near(GIB, 8 * GIB, 2 * GIB);
        if asks_for_cache(&actions) == [1] {
            assert_eq!(shrinks(&actions), [], "one or the other");
            assert!(
                dropped.is_none_or(|at| second - at >= 60),
                "dropped at {dropped:?} and again at {second} s"
            );
            dropped = Some(second);
        }
        if !shrinks(&actions).is_empty() && asked.is_none() {
            asked = Some(second);
        }
    }
    let first = asked.expect("the guest is asked although the cache is back");
    assert!(first <= 15, "asked at {first} s");
}

#[test]
fn too_little_kept_cache_or_none_that_has_to_pay_drops_nothing() {
    // Less than the least worth it.
    let mut rig = incompressible();
    for second in 1..20 {
        rig.at(second);
        rig.uses(1, 9 * GIB, 0, 0, 0);
        let actions = rig.near(GIB, 8 * GIB, 255 * MIB);
        assert_eq!(asks_for_cache(&actions), [], "at {second} s");
    }
    // Everyone within its request: nobody would be shrunk or ended, so
    // what they were promised stays theirs however short the host.
    let mut rig = Rig::new();
    rig.running(2, 8 * GIB, 8 * GIB, 2 * GIB, true);
    for second in 0..30 {
        rig.at(second);
        rig.uses(2, 2 * GIB, 0, 0, 0);
        let actions = rig.near(0, (30 - second) * 50 * MIB, 4 * GIB);
        assert_eq!(asks_for_cache(&actions), [], "at {second} s");
    }
}

#[test]
fn a_decision_that_waits_for_a_reading_sets_no_time_that_has_passed() {
    let mut rig = incompressible();
    for second in 1..40 {
        rig.at(second);
        if second < 12 {
            rig.uses(1, 9 * GIB, 0, 0, 0);
            rig.available(GIB);
        } else {
            rig.send(Input::Tick);
        }
        assert!(
            rig.host.next_deadline().is_none_or(|due| due > rig.now),
            "at {second} s it asks to be called at {:?}",
            rig.host.next_deadline()
        );
    }
}
