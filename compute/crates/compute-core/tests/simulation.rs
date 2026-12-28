//! Randomized simulation: a fake engine with random delays, failures, crashes,
//! removals and memory pressure. After every input it checks the core's
//! invariants against an independent model of the true state, including that
//! running programs are lost only when a failure leaves no saved copy. At the
//! end it checks that every sandbox settles where its policy says and wakes
//! when asked.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use compute_core::{
    Action, At, Durability, Failure, HoldId, Host, HostPolicy, Input, KnownCommands, Level,
    MemoryPolicy, Notice, OpId, Outcome, Priority, SandboxId, Size, SleepPolicy, SleepRules, State,
    Step, StepLimits,
};

const GIB: u64 = 1 << 30;

/// `SplitMix64`: tiny, fast and good enough for test randomness.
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
        self.next() % n
    }

    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }

    fn pick<T: Copy>(&mut self, items: &[T]) -> T {
        items[usize::try_from(self.below(items.len() as u64)).unwrap()]
    }
}

fn policies() -> [SleepPolicy; 9] {
    let s = Duration::from_secs;
    let policy = |rules| SleepPolicy::new(rules).unwrap();
    [
        // The default: asleep in RAM, ended with its files once the host
        // needs the room, its memory never saved.
        policy(SleepRules::RECOMMENDED),
        // The same on a fleet: its files are copied while it is in use.
        policy(SleepRules {
            checkpoint_every: Some(s(120)),
            ..SleepRules::RECOMMENDED
        }),
        // Its memory kept: saved, then copied to object storage.
        policy(SleepRules::RECOMMENDED.keeping_memory()),
        // A fleet's sandboxes: checkpointed while in use.
        policy(SleepRules {
            checkpoint_every: Some(s(120)),
            ..SleepRules::RECOMMENDED.keeping_memory()
        }),
        // Never asleep, at a fleet's default interval: only checkpoints
        // copy it. (Shorter intervals cost the long quiet phase dearly.)
        policy(SleepRules {
            checkpoint_every: Some(s(600)),
            ..SleepRules::NEVER
        }),
        // Its memory kept, and compression asked for (ADR 37): pressure
        // compresses it before ending its process.
        policy(SleepRules {
            compress_under_pressure: true,
            ..SleepRules::RECOMMENDED.keeping_memory()
        }),
        // Ends processes on a timer, without object storage.
        policy(SleepRules {
            pause_after: Some(s(5)),
            save_after: Some(s(20)),
            keep_memory: true,
            drop_after: Some(s(60)),
            forget_after: Some(s(3600)),
            ..SleepRules::NEVER
        }),
        // Pauses only; pressure may compress it.
        policy(SleepRules {
            pause_after: Some(s(10)),
            compress_under_pressure: true,
            ..SleepRules::NEVER
        }),
        SleepPolicy::NEVER,
    ]
}

/// Every consistent state.
fn states() -> Vec<State> {
    let mut states = Vec::new();
    for level in Level::ALL {
        for durability in [Durability::Volatile, Durability::Local, Durability::Remote] {
            for memory_saved in [false, true] {
                let state = State::new(level, durability, memory_saved);
                if !states.contains(&state) {
                    states.push(state);
                }
            }
        }
    }
    states
}

/// What is really true about a sandbox, maintained independently of the core.
#[expect(
    clippy::struct_excessive_bools,
    reason = "a flat test model is easiest to audit"
)]
struct Truth {
    state: State,
    policy: SleepPolicy,
    op: Option<(OpId, Step)>,
    holds: BTreeMap<HoldId, Option<At>>,
    wake_pending: bool,
    process_lost: bool,
    broken: bool,
    woke: bool,
    /// The deepest level asked for by a sleep request still to be met.
    requested: Option<Level>,
    /// Losses of running programs the core has yet to report.
    unreported_losses: u32,
    /// Latest resident memory reported to the core.
    resident: u64,
    /// When the newest copy in object storage was taken, if one is known.
    copied: Option<At>,
    /// When a checkpoint was last asked for at once.
    copy_asked: Option<At>,
    /// When it last started running.
    running_since: At,
    /// A restart is under way: its VM must end without a save and its
    /// memory image be forgotten before it runs again.
    restarting: bool,
    /// Its guest did not say it wrote its files out as its VM paused:
    /// that VM must not end with nothing of its memory saved.
    unsynced: bool,
    /// Its guest last said that it runs a command, since it last started
    /// running.
    command: bool,
}

impl Truth {
    /// Whether a checkpoint may start: only once its running time since the
    /// later of its newest copy and its wake is long enough, or once asked
    /// for with no copy since.
    fn checkpoint_due(&self, now: At) -> bool {
        let after = self
            .policy
            .checkpoint_after(self.copied.is_some())
            .expect("checkpointed without the rule");
        let from = self
            .copied
            .map_or(self.running_since, |at| at.max(self.running_since));
        let asked = self
            .copy_asked
            .is_some_and(|asked| self.copied.is_none_or(|copied| copied < asked));
        asked || now >= from + after
    }

    /// Whether it is in use by a command its guest told of.
    fn runs_command(&self) -> bool {
        self.command && self.state.level == Level::Running
    }

    /// Whether an answer of its guest is taken in now.
    fn hears(&self) -> bool {
        self.state.level == Level::Running
            && self.op.is_none_or(|(_, step)| step == Step::Checkpoint)
    }

    fn held(&self, now: At) -> bool {
        self.holds
            .values()
            .any(|until| until.is_none_or(|until| until > now))
    }

    /// Whether someone waits for the sandbox to wake, or a step wakes it.
    fn waking(&self, now: At) -> bool {
        self.wake_pending || self.held(now) || self.op.is_some_and(|(_, step)| step.wakes())
    }

    /// A wake is done once the sandbox runs. A held sandbox that ends up
    /// anywhere else needs waking, and stays wanted awake until it runs even
    /// if the hold ends first.
    fn update_wake(&mut self, now: At) {
        if self.state.level == Level::Running {
            self.wake_pending = false;
        } else if self.held(now) {
            self.wake_pending = true;
        }
    }

    /// A request to sleep counts relative to where the sandbox is going: a
    /// sandbox on its way up counts as running.
    fn request_sleep(&mut self, level: Level, now: At) {
        let current = if self.waking(now) {
            Level::Running
        } else {
            self.state.level
        };
        self.requested = (level > current).then_some(level);
    }

    /// Its process gone under no step, it is as deep as any sleep asked of
    /// it wanted, once nobody waits for it.
    fn meet_request(&mut self, now: At) {
        if !self.wake_pending
            && !self.held(now)
            && self
                .requested
                .is_some_and(|level| self.state.level >= level)
        {
            self.requested = None;
        }
    }

    /// Applies a loss computed by the model and expects it to be reported.
    /// A restart ends programs on purpose: nothing is reported then.
    fn settle(&mut self, (state, lost): (State, bool)) {
        self.state = state;
        self.unreported_losses += u32::from(lost && !self.restarting);
    }

    /// A restart is done once nothing could bring its old programs back:
    /// no VM, no memory image, and no step under way but a boot.
    fn settle_restart(&mut self) {
        let stepping = self.op.is_some_and(|(_, step)| step != Step::Boot);
        if self.broken
            || self.op.is_some_and(|(_, step)| step == Step::Boot)
            || (!stepping && !self.state.level.has_process() && !self.state.memory_saved)
        {
            self.restarting = false;
        }
    }
}

#[derive(Clone, Copy)]
struct Pending {
    at: At,
    sandbox: SandboxId,
    op: OpId,
    step: Step,
    cancel: bool,
}

struct World {
    host: Host,
    limits: StepLimits,
    now: At,
    rng: Rng,
    live: BTreeMap<SandboxId, Truth>,
    pending: Vec<Pending>,
    failures: bool,
    next_id: u128,
    next_hold: u64,
    /// Steps started, by kind, so the test can prove it reached every path.
    started: [u64; Step::COUNT],
    /// Losses of running programs, to prove failures were exercised.
    losses: u64,
    /// Sandboxes whose VM the core asked to end for a restart, ended once
    /// the actions of the input that asked are carried out.
    ending: Vec<SandboxId>,
    /// Restarts that ended their VM, to prove the path was exercised.
    restart_ends: u64,
    /// Times memory was short while a command kept a sandbox out of it that
    /// pressure could have put to sleep.
    spared: u64,
}

impl World {
    fn new(seed: u64) -> Self {
        let mut rng = Rng(seed);
        let limits = StepLimits::uniform(1 + u32::try_from(rng.below(6)).unwrap())
            .with(Step::Resume, 1 + u32::try_from(rng.below(10)).unwrap());
        let policy = HostPolicy {
            limits,
            memory: Some(MemoryPolicy {
                low_watermark: 8 * GIB,
                high_watermark: 10 * GIB,
                compressed_percent: 30,
                balloon_grace: Duration::from_secs(2),
                outgrowth: None,
            }),
            asks_commands: true,
            ..HostPolicy::default()
        };
        Self {
            host: Host::new(policy).unwrap(),
            limits,
            now: At::ZERO,
            rng,
            live: BTreeMap::new(),
            pending: Vec::new(),
            failures: true,
            next_id: 0,
            next_hold: 0,
            started: [0; Step::COUNT],
            losses: 0,
            ending: Vec::new(),
            restart_ends: 0,
            spared: 0,
        }
    }

    fn send(&mut self, input: Input) {
        self.send_all(vec![input]);
    }

    fn send_all(&mut self, inputs: Vec<Input>) {
        let mut out = Vec::new();
        self.host.handle_all(self.now, inputs, &mut out);
        for action in out {
            self.act(action);
        }
        self.check();
        for sandbox in std::mem::take(&mut self.ending) {
            self.end_for_restart(sandbox);
        }
    }

    /// Ends a VM the core asked to end for a restart, as the host does.
    fn end_for_restart(&mut self, sandbox: SandboxId) {
        let now = self.now;
        let Some(truth) = self.live.get_mut(&sandbox) else {
            return;
        };
        assert!(truth.restarting, "{sandbox:?} ended with no restart");
        assert!(truth.op.is_none(), "{sandbox:?} ended under a step");
        if !truth.state.level.has_process() {
            return;
        }
        truth.settle(truth.state.without_process());
        truth.update_wake(now);
        truth.settle_restart();
        truth.meet_request(now);
        self.restart_ends += 1;
        self.send(Input::Lost { sandbox });
    }

    fn act(&mut self, action: Action) {
        match action {
            Action::Start { sandbox, op, step } => {
                let now = self.now;
                self.started[step.index()] += 1;
                let truth = self
                    .live
                    .get_mut(&sandbox)
                    .expect("start for a live sandbox");
                assert!(truth.op.is_none(), "two steps at once for {sandbox:?}");
                assert!(!truth.broken, "step for a broken sandbox");
                // Only the VM that was paused so: one that ran since, or a
                // new one, was asked again.
                truth.unsynced &= matches!(truth.state.level, Level::Paused | Level::Compressed);
                assert!(
                    step != Step::End || !truth.unsynced,
                    "{sandbox:?} ended unsaved with files it never wrote out"
                );
                assert!(
                    step.can_start(truth.state),
                    "{step:?} cannot start from {:?}",
                    truth.state
                );
                if truth.restarting {
                    // Nothing may keep or bring back its programs.
                    assert_eq!(step, Step::Forget, "{sandbox:?} restarting");
                } else if step == Step::Checkpoint {
                    assert!(
                        truth.checkpoint_due(now),
                        "checkpoint for {sandbox:?} before it was due"
                    );
                } else if !step.wakes() {
                    assert!(!truth.held(now), "sleep step {step:?} while held");
                    assert!(
                        !truth.wake_pending,
                        "sleep step {step:?} while a wake is pending"
                    );
                    // Neither pressure nor idleness: only a request.
                    assert!(
                        !truth.runs_command() || truth.requested.is_some(),
                        "{sandbox:?} put to sleep by {step:?} under a command"
                    );
                }
                truth.op = Some((op, step));
                let delay = Duration::from_millis(1 + self.rng.below(3000));
                self.pending.push(Pending {
                    at: now + delay,
                    sandbox,
                    op,
                    step,
                    cancel: false,
                });
            }
            Action::Cancel { op, .. } => {
                if let Some(pending) = self.pending.iter_mut().find(|p| p.op == op) {
                    pending.cancel = true;
                }
            }
            Action::Destroy { sandbox } => assert!(!self.live.contains_key(&sandbox)),
            // Every sandbox here requests its whole size: its balloon is
            // only ever let go.
            Action::Balloon { sandbox, bytes, .. } => {
                assert_eq!(bytes, 0, "{sandbox:?} squeezed within its request");
            }
            Action::Lend { loan } => panic!("{loan:?} lent, but nothing borrows here"),
            Action::Discard { sandbox } => panic!("{sandbox:?} discarded, but nothing is spare"),
            Action::RemoveCache { cache } => panic!("{cache:?} removed, but nothing is cached"),
            Action::Shrink { sandbox, .. }
            | Action::EndForMemory { sandbox, .. }
            | Action::DropKeptCache { borrower: sandbox }
            | Action::Bound { sandbox, .. } => {
                panic!("{sandbox:?} bounded, but this host has no rule for outgrowth")
            }
            Action::EndForRestart { sandbox } => self.ending.push(sandbox),
            Action::Notify { sandbox, notice } => {
                let Some(truth) = self.live.get_mut(&sandbox) else {
                    return;
                };
                match notice {
                    Notice::State(state) => {
                        assert_eq!(state, truth.state, "{sandbox:?}");
                        truth.woke |= state.level == Level::Running;
                    }
                    Notice::MemoryLost => {
                        assert!(
                            truth.unreported_losses > 0,
                            "{sandbox:?} reported a loss that did not happen"
                        );
                        truth.unreported_losses -= 1;
                        self.losses += 1;
                    }
                    Notice::Retrying { .. }
                    | Notice::Unsavable
                    | Notice::Broken
                    | Notice::PausedForMemory(_)
                    | Notice::CheckpointLate { .. } => {}
                    Notice::HostFull { .. } => panic!("{sandbox:?} refused without admission"),
                }
            }
        }
    }

    fn complete(&mut self, pending: Pending) {
        let outcome = if pending.cancel && self.rng.chance(60) {
            Outcome::Cancelled
        } else if !self.failures {
            Outcome::Done
        } else {
            match self.rng.below(1000) {
                0..900 => Outcome::Done,
                900..945 => Outcome::Failed(Failure::Transient),
                945..953 => Outcome::Failed(Failure::Untrusted),
                953..960 => Outcome::Failed(Failure::RemoteUntrusted),
                960..995 => Outcome::Failed(Failure::MemoryLost),
                _ => Outcome::Failed(Failure::Fatal),
            }
        };
        let now = self.now;
        if let Some(truth) = self.live.get_mut(&pending.sandbox)
            && truth.op.is_some_and(|(op, _)| op == pending.op)
        {
            truth.op = None;
            if matches!(pending.step, Step::Resume | Step::Restore)
                && matches!(
                    outcome,
                    Outcome::Failed(Failure::MemoryLost | Failure::Fatal)
                )
            {
                // The guest may have run, so every saved copy is stale. A
                // refused or cancelled wake changed nothing.
                truth.settle(truth.state.without_saved_copies());
            }
            match outcome {
                Outcome::Done => {
                    truth.state = pending.step.apply(truth.state);
                    if pending.step.wakes() && truth.state.level == Level::Running {
                        truth.running_since = now;
                        truth.command = false;
                    }
                    if matches!(pending.step, Step::Archive | Step::Checkpoint) {
                        truth.copied = Some(now);
                    }
                }
                Outcome::Cancelled | Outcome::Failed(Failure::Transient | Failure::Unsavable) => {}
                Outcome::Failed(Failure::Untrusted) => {
                    truth.settle(truth.state.without_saved_copies());
                }
                Outcome::Failed(Failure::RemoteUntrusted) => {
                    truth.settle((truth.state.without_remote_copy(), false));
                }
                Outcome::Failed(Failure::MemoryLost) => {
                    truth.settle(truth.state.without_memory_image());
                }
                Outcome::Failed(Failure::Fatal) => truth.broken = true,
            }
            if std::mem::take(&mut truth.process_lost) {
                truth.settle(truth.state.without_process());
            }
            // A restart whose memory image could not be forgotten ends; the
            // sandbox wakes from its last save.
            if pending.step == Step::Forget
                && matches!(outcome, Outcome::Failed(_))
                && truth.state.memory_saved
            {
                truth.restarting = false;
            }
            truth.update_wake(now);
            truth.settle_restart();
            // A sleep step meets a request once nobody waits for a wake.
            if !pending.step.wakes()
                && !truth.wake_pending
                && !truth.held(now)
                && truth
                    .requested
                    .is_some_and(|level| truth.state.level >= level)
            {
                truth.requested = None;
            }
        }
        let finished = Input::Finished {
            sandbox: pending.sandbox,
            op: pending.op,
            outcome,
            wrote: true,
        };
        // Now and then a guest does not say it wrote its files out as its
        // VM pauses; the core hears of it with the pause.
        let unsynced = pending.step == Step::Pause
            && outcome == Outcome::Done
            && self.rng.chance(10)
            && self.live.get_mut(&pending.sandbox).is_some_and(|truth| {
                truth.unsynced = truth.state.level == Level::Paused;
                truth.unsynced
            });
        if unsynced {
            self.send_all(vec![
                finished,
                Input::Unsynced {
                    sandbox: pending.sandbox,
                },
            ]);
        } else {
            self.send(finished);
        }
    }

    /// Processes completions and timers in time order up to `to`.
    fn advance(&mut self, to: At) {
        loop {
            let next_completion = self.pending.iter().map(|p| p.at).min();
            let next = [next_completion, self.host.next_deadline()]
                .into_iter()
                .flatten()
                .min();
            let Some(next) = next.filter(|at| *at <= to) else {
                break;
            };
            self.now = self.now.max(next);
            if next_completion == Some(next) {
                let index = self.pending.iter().position(|p| p.at == next).unwrap();
                let pending = self.pending.swap_remove(index);
                self.complete(pending);
            } else {
                self.send(Input::Tick);
            }
        }
        self.now = self.now.max(to);
        let now = self.now;
        for truth in self.live.values_mut() {
            truth
                .holds
                .retain(|_, until| until.is_none_or(|until| until > now));
        }
    }

    fn check(&self) {
        for step in Step::ALL {
            let running = self.pending.iter().filter(|p| p.step == step).count();
            assert_eq!(
                u32::try_from(running).unwrap(),
                self.host.in_flight(step),
                "{step:?} count"
            );
            assert!(
                self.host.in_flight(step) <= self.limits.get(step),
                "{step:?} over its limit"
            );
        }
        assert_eq!(self.host.len(), self.live.len());
        for (id, truth) in &self.live {
            let view = self.host.sandbox(*id).expect("live sandbox is managed");
            assert_eq!(view.state, truth.state, "{id:?} state");
            assert!(view.state.is_consistent(), "{id:?} {:?}", view.state);
            assert_eq!(view.step, truth.op.map(|(_, step)| step), "{id:?} step");
            assert_eq!(view.broken, truth.broken, "{id:?} broken");
            assert_eq!(
                self.host.restarting(*id),
                truth.restarting,
                "{id:?} restarting"
            );
            assert_eq!(
                view.requested,
                truth.requested.unwrap_or(Level::Running),
                "{id:?} sleep request"
            );
            if truth.runs_command() && truth.hears() {
                assert_eq!(view.commands, KnownCommands::Running, "{id:?}");
                assert_eq!(view.floor, Level::Running, "{id:?} pressed on");
            }
            assert_eq!(truth.unreported_losses, 0, "{id:?} lost programs silently");
        }
    }

    fn add(&mut self) {
        self.next_id += 1;
        let id = SandboxId(self.next_id);
        let policy = self.rng.pick(&policies());
        let state = self.rng.pick(&states());
        self.live.insert(
            id,
            Truth {
                state,
                policy,
                op: None,
                holds: BTreeMap::new(),
                wake_pending: false,
                process_lost: false,
                broken: false,
                woke: false,
                requested: None,
                unreported_losses: 0,
                // A VM found running counts whole until it is measured.
                resident: if state.level.has_process() { GIB } else { 0 },
                copied: (state.durability == Durability::Remote).then_some(self.now),
                copy_asked: None,
                running_since: self.now,
                restarting: false,
                unsynced: false,
                command: false,
            },
        );
        self.send(Input::Add {
            sandbox: id,
            state,
            policy,
            size: Size::whole(GIB),
            last_activity: self.now,
        });
    }

    fn random_sandbox(&mut self) -> Option<SandboxId> {
        let ids: Vec<SandboxId> = self.live.keys().copied().collect();
        (!ids.is_empty()).then(|| self.rng.pick(&ids))
    }

    /// What a guest answered when asked which commands it runs.
    fn say(&mut self, id: SandboxId, known: KnownCommands) {
        let truth = self.live.get_mut(&id).unwrap();
        if truth.hears() {
            truth.command = known == KnownCommands::Running;
        }
        self.send(Input::Commands { sandbox: id, known });
    }

    /// A random answer of a guest.
    fn say_something(&mut self, id: SandboxId) {
        // Late answers speak for a while ago.
        let late = Duration::from_millis(self.rng.below(20_000));
        let as_of = At::from_duration(self.now.since_origin().saturating_sub(late));
        let known = self.rng.pick(&[
            KnownCommands::Running,
            KnownCommands::Running,
            KnownCommands::Idle { as_of },
            KnownCommands::Untold,
        ]);
        self.say(id, known);
    }

    /// A reading of host memory, short every third time.
    fn read_memory(&mut self) {
        let available = 4 * GIB + self.rng.below(12 * GIB);
        let now = self.now;
        let spares = |truth: &Truth| {
            truth.runs_command()
                && !truth.waking(now)
                && truth.policy.relief_target(Level::Running).is_some()
        };
        self.spared += u64::from(available < 8 * GIB && self.live.values().any(spares));
        self.send(Input::Memory { available });
    }

    fn request_sleep(&mut self, id: SandboxId) {
        let level = self.rng.pick(&Level::ALL);
        let now = self.now;
        self.live.get_mut(&id).unwrap().request_sleep(level, now);
        // With or without its programs: either way it gets as deep.
        let keep = self.rng.chance(50);
        self.send(Input::Sleep {
            sandbox: id,
            level,
            keep,
        });
    }

    /// A request to sleep right behind a wake, often while a sleep step is
    /// still giving way to the wake, which must hold it until the wake ends.
    fn maybe_request_sleep_while_waking(&mut self, id: SandboxId) {
        if self.rng.chance(20) {
            self.request_sleep(id);
        }
    }

    /// A sandbox is told to leave now and then: only when it is copied
    /// changes.
    fn maybe_ask_for_a_checkpoint(&mut self) {
        if self.rng.chance(3)
            && let Some(sandbox) = self.random_sandbox()
        {
            let truth = self.live.get_mut(&sandbox).expect("a live sandbox");
            truth.copy_asked = Some(self.now);
            self.send(Input::Checkpoint { sandbox });
        }
    }

    fn random_input(&mut self) {
        let Some(id) = self.random_sandbox() else {
            self.add();
            return;
        };
        let priority = self.rng.pick(&[
            Priority::Interactive,
            Priority::Proactive,
            Priority::Background,
        ]);
        match self.rng.below(112) {
            0..30 => {
                let truth = self.live.get_mut(&id).unwrap();
                // A use during a checkpoint finds it awake already, and
                // asks for nothing more should the checkpoint lose it.
                if truth.state.level != Level::Running
                    || truth.op.is_some_and(|(_, step)| step != Step::Checkpoint)
                {
                    truth.wake_pending = true;
                }
                truth.requested = None;
                self.send(Input::Touch {
                    sandbox: id,
                    priority,
                });
                self.maybe_request_sleep_while_waking(id);
            }
            30..45 => {
                self.next_hold += 1;
                let hold = HoldId(self.next_hold);
                let until = self
                    .rng
                    .chance(50)
                    .then(|| self.now + Duration::from_millis(1 + self.rng.below(120_000)));
                let truth = self.live.get_mut(&id).unwrap();
                truth.holds.insert(hold, until);
                if truth.state.level != Level::Running || truth.op.is_some() {
                    truth.wake_pending = true;
                }
                truth.requested = None;
                self.send(Input::Hold {
                    sandbox: id,
                    hold,
                    until,
                    priority,
                });
                self.maybe_request_sleep_while_waking(id);
            }
            45..60 => {
                let truth = self.live.get_mut(&id).unwrap();
                if let Some(hold) = truth.holds.keys().next().copied() {
                    truth.holds.remove(&hold);
                    self.send(Input::Release { sandbox: id, hold });
                }
            }
            60..65 => {
                let now = self.now;
                let truth = self.live.get_mut(&id).unwrap();
                if truth.state.level.has_process() {
                    if truth.op.is_some() {
                        truth.process_lost = true;
                    } else {
                        truth.settle(truth.state.without_process());
                        truth.update_wake(now);
                        truth.settle_restart();
                        truth.meet_request(now);
                    }
                    self.send(Input::Lost { sandbox: id });
                }
            }
            65..75 => self.read_memory(),
            75..85 => {
                let bytes = 100 << 20 | self.rng.below(2 * GIB);
                self.live.get_mut(&id).unwrap().resident = bytes;
                self.send(Input::Resident { sandbox: id, bytes });
            }
            85..90 => {
                self.live.remove(&id);
                self.send(Input::Remove { sandbox: id });
            }
            90..95 => self.add(),
            95..97 => self.request_sleep(id),
            97..98 => {
                let truth = self.live.get_mut(&id).unwrap();
                truth.restarting = !truth.broken;
                truth.settle_restart();
                self.send(Input::Restart { sandbox: id });
            }
            98..100 => {
                // One sweep of processor readings arrives as one batch.
                let mut batch = vec![Input::Busy { sandbox: id }];
                for _ in 0..self.rng.below(3) {
                    if let Some(sandbox) = self.random_sandbox() {
                        batch.push(Input::Busy { sandbox });
                    }
                }
                self.send_all(batch);
            }
            100..112 => self.say_something(id),
            _ => {}
        }
    }
}

/// What one seeded simulation went through.
struct Ran {
    /// How often each step started.
    started: [u64; Step::COUNT],
    /// Times running programs were lost.
    losses: u64,
    /// Restarts that ended a VM.
    restart_ends: u64,
    /// Times a command kept its sandbox from memory pressure.
    spared: u64,
}

fn run(seed: u64, events: usize) -> Ran {
    let mut world = World::new(seed);
    for _ in 0..8 {
        world.add();
    }
    for _ in 0..events {
        world.random_input();
        world.maybe_ask_for_a_checkpoint();
        let step = Duration::from_millis(world.rng.below(20_000));
        world.advance(world.now + step);
    }

    // Quiet phase: no failures, no holds, plenty of memory, a long time.
    world.failures = false;
    world.send(Input::Memory {
        available: 64 * GIB,
    });
    let holds: Vec<(SandboxId, HoldId)> = world
        .live
        .iter()
        .flat_map(|(id, truth)| truth.holds.keys().map(move |hold| (*id, *hold)))
        .collect();
    for (sandbox, hold) in holds {
        world.live.get_mut(&sandbox).unwrap().holds.remove(&hold);
        world.send(Input::Release { sandbox, hold });
    }
    // Every command ends; one whose sandbox is falling asleep or waking says
    // so once it runs.
    while let Some(id) = world
        .live
        .iter()
        .find_map(|(id, truth)| truth.runs_command().then_some(*id))
    {
        let as_of = world.now;
        world.say(id, KnownCommands::Idle { as_of });
        world.advance(world.now + Duration::from_secs(1));
    }
    world.advance(world.now + Duration::from_secs(400 * 86_400));
    // Only checkpoints of sandboxes that never sleep go on: they bound what
    // losing the host costs for as long as the sandbox runs.
    for pending in &world.pending {
        let truth = &world.live[&pending.sandbox];
        assert!(
            pending.step == Step::Checkpoint
                && truth.state.level == Level::Running
                && truth.policy.rules().checkpoint_every.is_some(),
            "seed {seed}: {:?} still running when idle at {:?}",
            pending.step,
            truth.state
        );
    }
    for (id, truth) in &world.live {
        assert!(
            !truth.restarting,
            "seed {seed}: {id:?} never finished restarting at {:?}",
            truth.state
        );
        if !truth.broken {
            let settled = Duration::from_secs(300 * 86_400);
            assert_eq!(
                truth
                    .policy
                    .next_step(truth.state, settled, Level::Running, false),
                None,
                "seed {seed}: {id:?} has not settled at {:?}",
                truth.state
            );
            assert_eq!(
                truth.requested, None,
                "seed {seed}: {id:?} never met its sleep request at {:?}",
                truth.state
            );
        }
    }

    // Wake phase: everything that is not broken wakes when touched.
    let ids: BTreeSet<SandboxId> = world.live.keys().copied().collect();
    for id in &ids {
        let truth = world.live.get_mut(id).unwrap();
        truth.woke = truth.state.level == Level::Running;
        if truth.state.level != Level::Running {
            truth.wake_pending = true;
        }
        truth.requested = None;
        world.send(Input::Touch {
            sandbox: *id,
            priority: Priority::Interactive,
        });
    }
    world.advance(world.now + Duration::from_secs(3600));
    for (id, truth) in &world.live {
        assert!(
            truth.broken || truth.woke,
            "seed {seed}: {id:?} never woke, stuck at {:?}",
            truth.state
        );
    }
    Ran {
        started: world.started,
        losses: world.losses,
        restart_ends: world.restart_ends,
        spared: world.spared,
    }
}

#[test]
fn random_interleavings_keep_every_invariant() {
    let mut started = [0; Step::COUNT];
    let mut losses = 0;
    let mut restart_ends = 0;
    let mut spared = 0;
    for seed in 0..400 {
        let ran = run(seed, 600);
        restart_ends += ran.restart_ends;
        for (total, count) in started.iter_mut().zip(ran.started) {
            *total += count;
        }
        losses += ran.losses;
        spared += ran.spared;
    }
    // The simulation proves little unless it reaches every path.
    for step in Step::ALL {
        assert!(
            started[step.index()] >= 100,
            "{step:?} started only {} times",
            started[step.index()]
        );
    }
    assert!(losses >= 100, "only {losses} losses");
    assert!(
        restart_ends >= 100,
        "only {restart_ends} restarts ended a VM"
    );
    assert!(spared >= 100, "only {spared} times a command mattered");
}
