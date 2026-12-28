//! Sandboxes whose guests run a quiet command (ADR 3, ADR 4): in use for
//! memory pressure and the free buffer, however quiet they are, so the host
//! never counts on their memory and frees it by its rules for sandboxes in
//! use (ADR 24).

use std::time::Duration;

use compute_core::{
    Action, Admission, At, Durability, HoldId, Host, HostPolicy, Input, KnownCommands, Level,
    MemoryPolicy, OpId, Outcome, Outgrowth, Priority, SandboxId, ShrinkCause, Size, SleepPolicy,
    SleepRules, State, Step, StepLimits,
};

const GIB: u64 = 1 << 30;

/// Between two answers of a guest on a loaded host: longer than a sandbox
/// may be quiet.
const EVERY: u64 = 10;

struct Rig {
    host: Host,
    now: At,
    /// What each sandbox holds, 1 GiB of it requested.
    resident: u64,
}

impl Rig {
    /// The low watermark is 4 GiB, the high 5 GiB, a sandbox active in the
    /// last 7 s is busy, and guests are asked what they run.
    fn new(outgrowth: Option<Outgrowth>) -> Self {
        Self::limited(outgrowth, StepLimits::default())
    }

    fn limited(outgrowth: Option<Outgrowth>, limits: StepLimits) -> Self {
        let policy = HostPolicy {
            limits,
            memory: Some(MemoryPolicy {
                low_watermark: 4 * GIB,
                high_watermark: 5 * GIB,
                compressed_percent: 30,
                balloon_grace: Duration::from_secs(2),
                outgrowth,
            }),
            admission: Some(Admission {
                budget: 1024 * GIB,
                buffer: 0,
                busy_grace: Duration::from_secs(7),
            }),
            asks_commands: true,
            ..HostPolicy::default()
        };
        Self {
            host: Host::new(policy).unwrap(),
            now: At::ZERO,
            resident: 4 * GIB,
        }
    }

    fn at(&mut self, secs: u64) -> &mut Self {
        self.now = At::from_duration(Duration::from_secs(secs));
        self
    }

    fn send(&mut self, input: Input) -> Vec<Action> {
        let mut out = Vec::new();
        self.host.handle(self.now, input, &mut out);
        out
    }

    /// A running sandbox that holds more than it requested.
    fn add(&mut self, id: u128, rules: SleepRules) {
        let sandbox = SandboxId(id);
        self.send(Input::Add {
            sandbox,
            state: State::new(Level::Running, Durability::Volatile, false),
            policy: SleepPolicy::new(rules).unwrap(),
            size: Size {
                request: GIB,
                limit: 16 * GIB,
                save: 16 * GIB,
                ..Size::default()
            },
            last_activity: self.now,
        });
        self.uses(id);
    }

    /// A reading of its VM, which nothing brings down.
    fn uses(&mut self, id: u128) -> Vec<Action> {
        let sandbox = SandboxId(id);
        let mut actions = self.send(Input::Resident {
            sandbox,
            bytes: self.resident,
        });
        actions.extend(self.send(Input::MemoryUse {
            sandbox,
            compressed: 0,
            swapped: 0,
            stall: 0,
            high: None,
            bringing_down: false,
            incompressible: false,
        }));
        actions
    }

    fn says(&mut self, id: u128, known: KnownCommands) -> Vec<Action> {
        self.send(Input::Commands {
            sandbox: SandboxId(id),
            known,
        })
    }

    /// Its guest runs no command, as of now.
    fn says_idle(&mut self, id: u128) -> Vec<Action> {
        let as_of = self.now;
        self.says(id, KnownCommands::Idle { as_of })
    }

    fn hold(&mut self, id: u128) {
        self.send(Input::Hold {
            sandbox: SandboxId(id),
            hold: HoldId(1),
            until: None,
            priority: Priority::Interactive,
        });
    }

    fn available(&mut self, bytes: u64) -> Vec<Action> {
        self.send(Input::Memory { available: bytes })
    }

    fn floor(&self, id: u128) -> Level {
        self.host.sandbox(SandboxId(id)).unwrap().floor
    }
}

fn started(actions: &[Action]) -> Vec<(u128, Step, OpId)> {
    actions
        .iter()
        .filter_map(|action| match action {
            Action::Start { sandbox, op, step } => Some((sandbox.0, *step, *op)),
            _ => None,
        })
        .collect()
}

fn sleeping(actions: &[Action]) -> Vec<u128> {
    started(actions)
        .into_iter()
        .filter(|(_, step, _)| !step.wakes() && *step != Step::Checkpoint)
        .map(|(id, ..)| id)
        .collect()
}

/// Two minutes with nothing available and three sandboxes above their
/// request whose guests cannot shrink, on a host short even if each held
/// only its request: what the host does for its memory,
/// second by second. In use because a caller holds them, or because their
/// guests say they run a command.
fn two_minutes_short(held: bool) -> Vec<(u64, Action)> {
    let mut rig = Rig::new(Some(Outgrowth::default()));
    rig.resident = 2 * GIB;
    for id in 1..=3 {
        rig.add(id, SleepRules::RECOMMENDED);
        if held {
            rig.hold(id);
        }
    }
    let mut live = vec![1, 2, 3];
    let mut done = Vec::new();
    for second in 0..120 {
        rig.at(second);
        let mut actions = Vec::new();
        for &id in &live {
            actions.extend(rig.uses(id));
            if !held && second % EVERY == 2 {
                actions.extend(rig.says(id, KnownCommands::Running));
            }
        }
        actions.extend(rig.available(0));
        assert_eq!(sleeping(&actions), [], "at {second} s, held {held}");
        // Bounds of one reading come in any order.
        actions.sort_by_key(|action| match action {
            Action::Bound { sandbox, .. } => sandbox.0,
            _ => u128::MAX,
        });
        for action in actions {
            match action {
                Action::Shrink {
                    sandbox, request, ..
                } => {
                    done.push((second, action));
                    rig.send(Input::ShrinkFailed { sandbox, request });
                }
                Action::EndForMemory { sandbox, .. } => {
                    done.push((second, action));
                    live.retain(|id| *id != sandbox.0);
                    rig.send(Input::Remove { sandbox });
                    rig.send(Input::Unmanaged {
                        sandbox,
                        bytes: 0,
                        cpu: 0,
                    });
                }
                Action::Bound { .. } => done.push((second, action)),
                _ => {}
            }
        }
    }
    done
}

#[test]
fn quiet_commands_everywhere_are_shrunk_and_ended_as_sandboxes_held_awake_are() {
    let commands = two_minutes_short(false);
    let count =
        |wanted: fn(&Action) -> bool| commands.iter().filter(|(_, action)| wanted(action)).count();
    assert_eq!(
        count(|action| matches!(
            action,
            Action::Shrink {
                cause: ShrinkCause::Short { .. },
                ..
            }
        )),
        3,
        "{commands:?}"
    );
    assert_eq!(
        count(|action| matches!(action, Action::EndForMemory { .. })),
        3,
        "{commands:?}"
    );
    assert_eq!(commands, two_minutes_short(true));
}

#[test]
fn a_checkpoint_of_a_quiet_command_finishes_under_steady_pressure() {
    let mut rig = Rig::new(None);
    rig.add(
        1,
        SleepRules {
            checkpoint_every: Some(Duration::from_secs(120)),
            ..SleepRules::RECOMMENDED
        },
    );
    let (mut under_way, mut finished) = (None, 0);
    for second in 0..600 {
        rig.at(second);
        let mut actions = Vec::new();
        if second % EVERY == 2 {
            actions.extend(rig.says(1, KnownCommands::Running));
        }
        actions.extend(rig.available(GIB));
        for (_, step, op) in started(&actions) {
            assert_eq!(step, Step::Checkpoint, "at {second} s");
            under_way = Some((op, second));
        }
        assert!(
            !actions
                .iter()
                .any(|action| matches!(action, Action::Cancel { .. })),
            "cancelled at {second} s"
        );
        // Three times as long as a sandbox may be quiet.
        if let Some((op, since)) = under_way
            && second - since >= 21
        {
            under_way = None;
            finished += 1;
            rig.send(Input::Finished {
                sandbox: SandboxId(1),
                op,
                outcome: Outcome::Done,
                wrote: true,
            });
        }
    }
    assert!(finished >= 3, "only {finished} finished");
}

#[test]
fn pressure_picks_an_idle_sandbox_over_an_older_one_with_a_command() {
    let mut rig = Rig::new(Some(Outgrowth::default()));
    rig.add(1, SleepRules::RECOMMENDED);
    rig.at(1).add(2, SleepRules::RECOMMENDED);
    rig.at(3).says(1, KnownCommands::Running);
    // The other one was used last.
    rig.send(Input::Busy {
        sandbox: SandboxId(2),
    });
    rig.at(4).says_idle(2);
    for second in 5..10 {
        assert_eq!(sleeping(&rig.at(second).available(3 * GIB)), []);
    }
    assert_eq!(sleeping(&rig.at(10).available(3 * GIB)), [2]);
    // Nor is the one with a command picked when that is not enough.
    assert_eq!(sleeping(&rig.at(30).available(GIB)), []);
    assert_eq!(rig.floor(1), Level::Running);
}

/// The free buffer picks its victims as pressure does.
#[test]
fn the_buffer_leaves_a_quiet_command_alone() {
    let policy = |id: u128| (SandboxId(id), SleepPolicy::new(SleepRules::RECOMMENDED));
    let mut host = Host::new(HostPolicy {
        admission: Some(Admission {
            budget: 8 * GIB,
            buffer: 2 * GIB,
            busy_grace: Duration::from_secs(7),
        }),
        asks_commands: true,
        ..HostPolicy::default()
    })
    .unwrap();
    let mut out = Vec::new();
    for (sandbox, rules) in [policy(1), policy(2)] {
        host.handle(
            At::ZERO,
            Input::Add {
                sandbox,
                state: State::RUNNING,
                policy: rules.unwrap(),
                size: Size::whole(4 * GIB),
                last_activity: At::ZERO,
            },
            &mut out,
        );
    }
    let at = |secs| At::from_duration(Duration::from_secs(secs));
    let says = |sandbox, known| Input::Commands {
        sandbox: SandboxId(sandbox),
        known,
    };
    host.handle_all(
        at(3),
        [
            says(1, KnownCommands::Running),
            says(2, KnownCommands::Idle { as_of: at(1) }),
        ],
        &mut out,
    );
    out.clear();
    host.handle(at(12), Input::Tick, &mut out);
    assert_eq!(sleeping(&out), [2]);
}

#[test]
fn a_sandbox_is_in_use_until_its_guest_answered_for_its_last_activity() {
    let mut rig = Rig::new(Some(Outgrowth::default()));
    rig.add(
        1,
        SleepRules {
            pause_after: Some(Duration::from_secs(3600)),
            save_after: Some(Duration::from_secs(7200)),
            archive_after: Some(Duration::from_secs(10_800)),
            ..SleepRules::RECOMMENDED
        },
    );
    // Nothing said yet, as after a wake or a restart of the host agent.
    assert_eq!(sleeping(&rig.at(60).available(GIB)), []);
    // It ran none before its last use, which may have started one.
    rig.send(Input::Busy {
        sandbox: SandboxId(1),
    });
    let as_of = At::from_duration(Duration::from_secs(59));
    rig.at(61).says(1, KnownCommands::Idle { as_of });
    assert_eq!(sleeping(&rig.at(90).available(GIB)), []);
    // None since either: it is idle.
    let actions = rig.says_idle(1);
    assert_eq!(sleeping(&actions), [1]);
}

#[test]
fn a_guest_that_does_not_say_counts_by_its_activity() {
    let mut rig = Rig::new(Some(Outgrowth::default()));
    rig.add(1, SleepRules::RECOMMENDED);
    rig.at(3).says(1, KnownCommands::Untold);
    assert_eq!(sleeping(&rig.at(6).available(GIB)), []);
    assert_eq!(sleeping(&rig.at(7).available(GIB)), [1]);
}

#[test]
fn a_command_that_ended_leaves_its_sandbox_idle_a_grace_later() {
    let mut rig = Rig::new(Some(Outgrowth::default()));
    rig.add(1, SleepRules::RECOMMENDED);
    // Long past where it would have slept for being idle.
    for second in 0..60 {
        let mut actions = rig.at(second).available(GIB);
        if second % EVERY == 2 {
            actions.extend(rig.says(1, KnownCommands::Running));
        }
        assert_eq!(sleeping(&actions), [], "at {second} s");
    }
    // One answer of none, as from a guest whose agent just started again,
    // is not taken alone: the command counted until now.
    let as_of = At::from_duration(Duration::from_secs(58));
    rig.at(60).says(1, KnownCommands::Idle { as_of });
    assert_eq!(sleeping(&rig.at(63).available(GIB)), []);
    rig.says_idle(1);
    assert_eq!(sleeping(&rig.at(66).available(GIB)), []);
    assert_eq!(sleeping(&rig.at(67).available(GIB)), [1]);
}

#[test]
fn a_running_command_is_never_due_to_sleep_for_being_idle_but_sleeps_when_asked() {
    let mut rig = Rig::new(Some(Outgrowth::default()));
    rig.add(1, SleepRules::RECOMMENDED);
    rig.at(3).says(1, KnownCommands::Running);
    // Not even while no more answers come.
    assert_eq!(rig.host.next_deadline(), None);
    assert_eq!(sleeping(&rig.at(100).send(Input::Tick)), []);
    let asked = rig.send(Input::Sleep {
        sandbox: SandboxId(1),
        level: Level::Paused,
        keep: false,
    });
    let [(1, Step::Pause, op)] = started(&asked)[..] else {
        panic!("a sleep asked for goes ahead: {asked:?}");
    };
    rig.send(Input::Finished {
        sandbox: SandboxId(1),
        op,
        outcome: Outcome::Done,
        wrote: false,
    });
    // Asleep on request, it does nothing: its memory is there to take.
    assert_eq!(sleeping(&rig.at(101).available(GIB)).len(), 1);
}

#[test]
fn a_command_found_withdraws_what_pressure_asked_before_it_began() {
    // One pauses at a time, and it takes two to end the shortage.
    let mut rig = Rig::limited(Some(Outgrowth::default()), StepLimits::uniform(1));
    for id in 1..=2 {
        rig.add(id, SleepRules::RECOMMENDED);
        rig.says(id, KnownCommands::Untold);
    }
    let begun = sleeping(&rig.at(8).available(0));
    let waits = if begun == [1] { 2 } else { 1 };
    assert_eq!(begun.len(), 1);
    assert_ne!(rig.floor(waits), Level::Running, "chosen, and queued");
    let relief = rig.host.memory_levels().unwrap().relief;
    rig.says(waits, KnownCommands::Running);
    assert_eq!(rig.floor(waits), Level::Running);
    rig.available(0);
    assert_eq!(
        rig.host.memory_levels().unwrap().relief,
        relief - 4 * GIB,
        "what it holds counts on its way back no more"
    );
}
