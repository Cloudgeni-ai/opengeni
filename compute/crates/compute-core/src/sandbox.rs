//! One sandbox's state and the decisions that depend only on it.

use std::collections::BTreeMap;
use std::time::Duration;

use crate::host::{
    Balloon, DiskSpace, Failure, KnownCommands, Notice, Outcome, Size, Squeeze, WakeRoom,
};
use crate::ids::{BalloonRequest, HoldId, OpId, SandboxId};
use crate::level::{Durability, Level, Priority, State, Step};
use crate::policy::{Backoff, SleepPolicy};
use crate::time::At;

/// A step the host has started and not yet heard back about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct InFlight {
    pub op: OpId,
    pub step: Step,
    pub cancel_sent: bool,
    /// Whether it, a checkpoint, was told to end for the disk it books.
    pub gives_way: bool,
    /// Whether it still counts against its kind's concurrency limit; see
    /// [`crate::Input::Unthrottled`].
    pub throttled: bool,
}

impl InFlight {
    /// Whether it is a checkpoint on its way to end early.
    pub fn yields(self) -> bool {
        self.step == Step::Checkpoint && (self.gives_way || self.cancel_sent)
    }
}

/// What a checkpoint gave its local disk to; see [`Notice::CheckpointLate`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum GaveWay {
    /// A wake, or other work only this host could do.
    Wake,
    /// A new sandbox, or the image it is copied from.
    Create,
}

/// What became of a sandbox's checkpoints since the last one done.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Yielded {
    /// How many gave way.
    pub times: u32,
    /// What the last gave way to.
    pub to: Option<GaveWay>,
    /// How many had, when [`Notice::CheckpointLate`] was last told.
    pub told: Option<u32>,
}

/// Backoff state after consecutive transient failures.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Retry {
    pub failures: u32,
    pub not_before: At,
}

/// A restart under way (see [`crate::Input::Restart`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Restart {
    /// Whether its VM was asked to end since the restart was last asked.
    pub ending: bool,
}

/// An outstanding request to be awake.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Wake {
    pub priority: Priority,
    pub since: At,
}

/// What a finished step did to its sandbox beyond changing its state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Settled {
    /// Running programs were lost.
    pub lost: bool,
    /// What to tell the host agent about a failure, if anything.
    pub notice: Option<Notice>,
}

/// Position in a step queue. Lower sorts first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct QueueKey {
    pub rank: u8,
    pub since: At,
    pub sandbox: SandboxId,
}

#[derive(Debug)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "independent facts about one sandbox, each set and read on its own"
)]
pub(crate) struct Sandbox {
    pub state: State,
    pub policy: SleepPolicy,
    pub last_activity: At,
    /// What its guest last said of the commands it runs.
    pub commands: KnownCommands,
    pub wake: Option<Wake>,
    /// Hold ids and their expiry; `None` lasts until released.
    pub holds: BTreeMap<HoldId, Option<At>>,
    /// Minimum depth demanded by memory pressure. [`Level::Running`] means none.
    pub floor: Level,
    /// Bytes the host expects to regain once the floor is reached.
    pub floor_relief: u64,
    /// Minimum depth asked for by [`crate::Input::Sleep`]. [`Level::Running`]
    /// means none.
    pub requested: Level,
    /// Whether that depth was asked for with its programs; see
    /// [`crate::Input::Sleep`].
    pub requested_keeps: bool,
    /// Its guest did not say it wrote its files out as its VM was last
    /// paused (see [`crate::Input::Unsynced`]): writes may live in its
    /// memory alone, so until it runs again its VM never ends unsaved.
    pub unsynced: bool,
    /// Latest reported resident memory in bytes of the current VM process;
    /// `None` until one is reported, except for a VM found running, which
    /// counts at its full size until then.
    pub resident: Option<u64>,
    /// How its running VM uses memory beyond what `resident` says: what
    /// the kernel compressed of it and how long it stalled (ADR 24).
    pub paging: crate::host::outgrowth::Paging,
    /// Whether its guest may still be shrunk for host memory (ADR 24).
    pub shrink: crate::host::outgrowth::Shrink,
    /// The memory bounds last asked of its running VM; `None` for those it
    /// runs with from its start or resume (its request, no `memory.high`).
    pub bound: Option<crate::host::outgrowth::Bound>,
    /// What it may take of host memory.
    pub size: Size,
    /// Where its wake stands with admission.
    pub room: WakeRoom,
    /// Until when the room for its first wake stays booked, for a new
    /// sandbox whose create booked it (see [`crate::Input::Creating`]):
    /// `None` once it ran, or never booked.
    pub fresh_until: Option<At>,
    /// What the host asks of its running VM's balloon, if anything.
    pub balloon: Option<Balloon>,
    /// Bytes its VM's balloon was last set to take; `None` when not known,
    /// as after a step that may have left the balloon as it was, or for a
    /// VM found running: it is then set once the VM runs again.
    pub balloon_sent: Option<u64>,
    /// Bytes its VM confirmed its balloon takes, for the setting last
    /// sent; `None` until it does.
    pub balloon_taken: Option<u64>,
    /// The request that carried the setting last sent: only a reply to it
    /// counts.
    pub balloon_request: BalloonRequest,
    /// When a balloon setting the VM did not take is asked again, and how
    /// many in a row it did not take.
    pub balloon_retry: Option<(At, u32)>,
    /// Whether it was paused for host memory while in use.
    pub squeeze: Squeeze,
    /// Whether the host agent was last told it waits for room after a
    /// pause for host memory; see [`Notice::PausedForMemory`].
    pub wait_told: bool,
    /// Host memory its VM held when it was paused for memory, for a wait
    /// the host agent kept across a restart that found its VM still there,
    /// paused: the agent is told it waits until the VM runs again.
    pub kept_wait: Option<u64>,
    /// What it may still write to local disk, and what it booked there.
    pub local_disk: LocalDisk,
    pub in_flight: Option<InFlight>,
    /// When the state its newest copy in object storage holds was taken,
    /// as far as this core knows: `None` while it has none, or none known.
    pub copied: Option<At>,
    /// Its checkpoints that gave way since then.
    pub yielded: Yielded,
    /// When its next checkpoint was last asked for at once; see
    /// [`crate::Input::Checkpoint`].
    pub copy_asked: Option<At>,
    /// When its VM last started running: what a checkpoint counts from.
    pub running_since: At,
    /// The VM process died while a step was in flight.
    pub process_lost: bool,
    pub retry: Option<Retry>,
    /// A restart under way: its programs end and its memory image is
    /// forgotten before it runs again.
    pub restart: Option<Restart>,
    pub queued: Option<(Step, QueueKey)>,
    pub timer: Option<At>,
    pub dirty: bool,
    pub health: Health,
}

#[derive(Debug)]
pub(crate) struct LocalDisk {
    /// Bytes its disk may still grow by while its VM runs: its size's
    /// `disk` until [`crate::Input::DiskGrowth`] measures it, and again
    /// from the end of each pause that trimmed it or fetch that replaced it.
    pub growth: u64,
    /// Whether a wake from object storage may still be writing its memory
    /// image: from that wake's start until [`crate::Input::Hydrating`]
    /// says it is whole, or nothing local is left.
    pub hydrating: bool,
    /// What it booked on local disk as of its last reconcile, so what it
    /// stops booking is counted until a reading shows it.
    pub booked: DiskSpace,
    /// What giving up its local copy frees at least, as last measured
    /// while it slept with no VM (see [`crate::Input::LocalCopy`]);
    /// nothing until then, and again once it wakes or its copy goes.
    pub copy: DiskSpace,
}

/// What can still be done with a sandbox.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Health {
    Sound,
    /// No copy of the current VM process can be trusted; see
    /// [`Failure::Unsavable`]. Ends when the process is gone or replaced.
    Unsavable,
    /// Beyond recovery on this host.
    Broken,
}

impl Sandbox {
    pub fn new(last_activity: At, state: State, policy: SleepPolicy, size: Size) -> Self {
        let state = State::new(state.level, state.durability, state.memory_saved);
        Self {
            state,
            policy,
            last_activity,
            commands: KnownCommands::Unasked,
            wake: None,
            holds: BTreeMap::new(),
            floor: Level::Running,
            floor_relief: 0,
            requested: Level::Running,
            requested_keeps: false,
            unsynced: false,
            // Until it is measured, a VM found running may hold all of it.
            resident: state.level.has_process().then_some(size.limit),
            paging: crate::host::outgrowth::Paging::default(),
            shrink: crate::host::outgrowth::Shrink::Open,
            bound: None,
            size,
            room: WakeRoom::Open,
            fresh_until: None,
            balloon: None,
            balloon_sent: None,
            balloon_taken: None,
            balloon_request: BalloonRequest(0),
            balloon_retry: None,
            squeeze: Squeeze::None,
            wait_told: false,
            kept_wait: None,
            local_disk: LocalDisk {
                growth: size.disk,
                hydrating: false,
                booked: DiskSpace::default(),
                copy: DiskSpace::default(),
            },
            in_flight: None,
            // A copy found in object storage counts as taken at its last
            // activity; a running one found has none known, and is
            // checkpointed soon.
            copied: (state.durability == Durability::Remote).then_some(last_activity),
            yielded: Yielded::default(),
            copy_asked: None,
            running_since: last_activity,
            process_lost: false,
            retry: None,
            restart: None,
            queued: None,
            timer: None,
            dirty: false,
            health: Health::Sound,
        }
    }

    /// Records activity at `at`; activity never moves backwards.
    pub fn touch(&mut self, at: At) {
        self.last_activity = self.last_activity.max(at);
    }

    /// Applies how `step` ended to the state and the retry bookkeeping.
    /// `backoff` spaces out retries after transient failures.
    pub fn settle_step(
        &mut self,
        step: Step,
        outcome: Outcome,
        now: At,
        backoff: &Backoff,
    ) -> Settled {
        let mut settled = Settled {
            lost: false,
            notice: None,
        };
        if matches!(step, Step::Resume | Step::Restore)
            && matches!(
                outcome,
                Outcome::Failed(Failure::MemoryLost | Failure::Fatal)
            )
        {
            // The guest may have run before the step broke down, so no saved
            // copy, here or in object storage, may match the disk any more.
            // The host agent stops trusting them before letting the guest
            // run and trusts them again only when it was refused, which is a
            // transient failure.
            settled.lost = self.lose(State::without_saved_copies);
        }
        match outcome {
            Outcome::Done => {
                debug_assert!(step.can_start(self.state), "{step:?} from {:?}", self.state);
                self.state = step.apply(self.state);
                if matches!(step, Step::Boot | Step::Restore) {
                    self.renew();
                }
                if step.wakes() && self.state.level == Level::Running {
                    self.touch(now);
                    self.running_since = now;
                    self.commands = KnownCommands::Unasked;
                    // Its guest runs: its next pause asks it again.
                    self.unsynced = false;
                }
                if matches!(step, Step::Archive | Step::Checkpoint) {
                    self.copied = Some(now);
                    self.yielded = Yielded::default();
                }
                self.retry = None;
            }
            // Nothing changed; the host is told why the sandbox will not
            // sleep deeper.
            Outcome::Cancelled | Outcome::Failed(Failure::Unsavable) => {}
            Outcome::Failed(
                failure @ (Failure::Transient | Failure::Untrusted | Failure::RemoteUntrusted),
            ) => {
                match failure {
                    Failure::Untrusted => settled.lost |= self.lose(State::without_saved_copies),
                    Failure::RemoteUntrusted => self.state = self.state.without_remote_copy(),
                    _ => {}
                }
                // With the programs lost there is nothing to retry: the next
                // wake boots fresh from the files.
                if !settled.lost {
                    let failures = self
                        .retry
                        .map_or(1, |retry| retry.failures.saturating_add(1));
                    self.retry = Some(Retry {
                        failures,
                        not_before: now + backoff.delay(failures),
                    });
                    settled.notice = Some(Notice::Retrying { step, failures });
                }
            }
            Outcome::Failed(Failure::MemoryLost) => {
                settled.lost |= self.lose(State::without_memory_image);
            }
            Outcome::Failed(Failure::Fatal) => {
                self.health = Health::Broken;
                settled.notice = Some(Notice::Broken);
            }
        }
        settled
    }

    /// Moves to the state `change` gives and returns whether running programs
    /// were lost on the way.
    fn lose(&mut self, change: impl FnOnce(State) -> (State, bool)) -> bool {
        let (state, lost) = change(self.state);
        self.state = state;
        lost
    }

    /// Asks for the sandbox to be awake, keeping the most urgent priority and
    /// the earliest request time.
    pub fn request_wake(&mut self, priority: Priority, now: At) {
        match &mut self.wake {
            Some(wake) => wake.priority = wake.priority.min(priority),
            None => {
                self.wake = Some(Wake {
                    priority,
                    since: now,
                });
            }
        }
    }

    /// Drops expired holds. A hold means the sandbox was in use, so its
    /// expiry counts as activity.
    pub fn expire_holds(&mut self, now: At) {
        let mut latest = None;
        self.holds.retain(|_, until| match until {
            Some(expiry) if *expiry <= now => {
                latest = latest.max(Some(*expiry));
                false
            }
            _ => true,
        });
        if let Some(expiry) = latest {
            self.touch(expiry);
        }
    }

    /// Whether the sandbox needs a copy of its VM process to sleep deeper
    /// but none can be made.
    pub fn cannot_save(&self) -> bool {
        self.health == Health::Unsavable
            && self.state.level.has_process()
            && !self.state.memory_saved
    }

    /// The policy as it applies now: one that never saves while no copy of
    /// the process can be trusted.
    pub fn policy(&self) -> SleepPolicy {
        if self.cannot_save() {
            self.policy.without_saving()
        } else {
            self.policy
        }
    }

    /// A new VM process, or none, starts with a clean slate.
    pub fn renew(&mut self) {
        if self.health == Health::Unsavable {
            self.health = Health::Sound;
        }
        self.unsynced = false;
        self.resident = None;
        self.paging = crate::host::outgrowth::Paging::default();
        self.shrink = crate::host::outgrowth::Shrink::Open;
        self.bound = None;
        self.balloon = None;
        self.balloon_sent = None;
        self.balloon_taken = None;
        self.balloon_retry = None;
    }

    /// Latest reported resident memory in bytes, 0 if none was.
    pub fn resident_bytes(&self) -> u64 {
        self.resident.unwrap_or(0)
    }

    pub fn is_broken(&self) -> bool {
        self.health == Health::Broken
    }

    pub fn wants_awake(&self) -> bool {
        self.wake.is_some() || !self.holds.is_empty()
    }

    /// Whether the sandbox is needed awake or a step is already waking it.
    pub fn waking(&self) -> bool {
        self.wants_awake() || self.in_flight.is_some_and(|flight| flight.step.wakes())
    }

    /// Asks for at least `level` of depth, with its programs if `keep`;
    /// [`Level::Running`] or a level already reached withdraws the request.
    /// A sandbox on its way up counts as running, so the request applies
    /// once the wake it serves is done.
    pub fn request_sleep(&mut self, level: Level, keep: bool) {
        // A process that cannot be saved sleeps no deeper than compressed.
        let level = if self.cannot_save() {
            level.min(Level::Compressed)
        } else {
            level
        };
        let current = if self.waking() {
            Level::Running
        } else {
            self.state.level
        };
        self.requested = if level > current {
            level
        } else {
            Level::Running
        };
        self.requested_keeps = keep && self.requested != Level::Running;
    }

    /// Whether its programs are to be kept on the way to the depth asked
    /// of it, whatever its rules say.
    pub fn keeps_asked(&self) -> bool {
        self.requested >= Level::Saved && self.requested_keeps
    }

    /// Whether its memory is saved before its VM process ends, whatever
    /// its rules say: its programs were asked for, or its memory may hold
    /// writes its guest never wrote out (see [`crate::Input::Unsynced`]).
    pub fn keeps(&self) -> bool {
        self.keeps_asked() || self.unsynced
    }

    /// Whether its VM process, once it must end, ends with no memory of it
    /// saved: its rules give its programs up, nothing asked for them, and
    /// its files are all on its disk.
    pub fn ends_unsaved(&self) -> bool {
        self.policy().ends_unsaved() && !self.keeps()
    }

    /// Whether ending the VM process right now would free its memory without
    /// keeping anyone waiting, and without losing anything its rules keep:
    /// a copy holds its memory, or its rules end it unsaved.
    pub fn reclaimable(&self) -> bool {
        self.state.level.has_process()
            && self.state.level != Level::Running
            && (self.state.memory_saved || self.ends_unsaved())
            && !self.wants_awake()
            && !self.is_broken()
    }

    /// Whether a failed step keeps it from starting any step before a
    /// backoff ends.
    pub fn backing_off(&self, now: At) -> bool {
        self.retry.is_some_and(|retry| retry.not_before > now)
    }

    /// The next step to start now, if any.
    ///
    /// A needed sandbox moves straight up to [`Level::Running`]. An unneeded
    /// one only ever moves deeper or gets better protected; see
    /// [`SleepPolicy::next_step`].
    pub fn next_step(&self, now: At) -> Option<Step> {
        if self.is_broken() || self.in_flight.is_some() {
            return None;
        }
        if self.backing_off(now) {
            return None;
        }
        if self.restart.is_some() {
            // Its VM ends first, then its memory image goes, before any
            // wake: the wake then boots it from its files.
            if self.state.level.has_process() {
                return None;
            }
            if self.state.memory_saved {
                return Some(Step::Forget);
            }
        }
        if self.wants_awake() {
            if self.room == WakeRoom::Refused {
                return None;
            }
            return match self.state.level {
                Level::Running => self.checkpoint_due(now).then_some(Step::Checkpoint),
                Level::Paused | Level::Compressed => Some(Step::Resume),
                Level::Saved | Level::Archived if self.state.memory_saved => Some(Step::Restore),
                Level::Saved | Level::Archived => Some(Step::Boot),
                Level::Remote => Some(Step::Fetch),
            };
        }
        // One known to run a command is never due to sleep for being idle:
        // its steps, checkpoints and bounds are not disturbed by asking.
        let idle = if self.runs_command() {
            Duration::ZERO
        } else {
            now.saturating_since(self.last_activity)
        };
        let floor = self.floor.max(self.requested);
        self.policy()
            .next_step(self.state, idle, floor, self.keeps())
            .or_else(|| self.first_copy(floor))
            .or_else(|| self.checkpoint_due(now).then_some(Step::Checkpoint))
    }

    /// When its next checkpoint is due, if it runs and has one coming: at
    /// once while its newest copy is older than one asked for.
    pub fn checkpoint_at(&self) -> Option<At> {
        let due = self.checkpoint_due_by_rules()?;
        let asked = self
            .copy_asked
            .filter(|asked| self.copied.is_none_or(|copied| copied < *asked));
        Some(asked.map_or(due, |asked| due.min(asked)))
    }

    /// When its next checkpoint is due by its rules alone: what counts for
    /// how late it is, since one asked for sooner makes nobody lose more.
    pub fn checkpoint_due_by_rules(&self) -> Option<At> {
        self.checkpoint_times().map(|(due, _)| due)
    }

    /// When its next checkpoint is due by its rules, and how long it took
    /// to come due: its interval, or until its first copy the shorter time
    /// to that.
    fn checkpoint_times(&self) -> Option<(At, Duration)> {
        if self.state.level != Level::Running {
            return None;
        }
        let after = self.policy().checkpoint_after(self.copied.is_some())?;
        let from = self
            .copied
            .map_or(self.running_since, |copied| copied.max(self.running_since));
        Some((from + after, after))
    }

    /// Whether its checkpoint has been due for as long as it took to come
    /// due: losing the host then costs what its guest did in twice the
    /// time its rules accept, or, with no copy yet, the sandbox itself
    /// after twice the time it should stay without one. Counted so, the
    /// limit follows the rules of each sandbox.
    pub fn starves(&self, now: At) -> bool {
        self.checkpoint_times()
            .is_some_and(|(due, after)| due + after <= now)
    }

    /// Whether three of its intervals passed without a new copy: its
    /// checkpoint then gives way to wakes no more, which bounds what losing
    /// the host costs it on a host whose wakes never stop.
    pub fn holds_from_wakes(&self, now: At) -> bool {
        self.checkpoint_times()
            .is_some_and(|(due, after)| due + after * 2 <= now)
    }

    /// Has its running checkpoint end, to give its disk `to` something
    /// else.
    pub fn yield_checkpoint(&mut self, to: GaveWay) {
        if let Some(flight) = &mut self.in_flight {
            flight.gives_way = true;
            self.yielded.times = self.yielded.times.saturating_add(1);
            self.yielded.to = Some(to);
        }
    }

    /// What to tell of its checkpoint once it starves, and again each time
    /// it gives way after.
    pub fn checkpoint_late(&mut self, now: At) -> Option<Notice> {
        if !self.starves(now) || self.yielded.told == Some(self.yielded.times) {
            return None;
        }
        self.yielded.told = Some(self.yielded.times);
        Some(Notice::CheckpointLate {
            overdue: now.saturating_since(self.checkpoint_due_by_rules()?),
            gave_way: self.yielded.times,
            to: self.yielded.to,
        })
    }

    fn checkpoint_due(&self, now: At) -> bool {
        self.checkpoint_at().is_some_and(|due| due <= now)
    }

    /// A sandbox that checkpoints, has no copy in object storage, and
    /// sleeps with only a local one, as a new one that never ran: archived
    /// at once, so losing the host never loses the sandbox itself.
    fn first_copy(&self, floor: Level) -> Option<Step> {
        let wanted = self.copied.is_none()
            && self.policy().checkpoint_after(false).is_some()
            && floor == Level::Running
            && self.state.level == Level::Saved;
        (wanted && Step::Archive.can_start(self.state)).then_some(Step::Archive)
    }

    /// Queue position for `step`: wakes by urgency then age, checkpoints
    /// of sandboxes with no copy first, then the longest due, so each gets
    /// its turn; sleep steps driven by memory pressure first, then the
    /// longest idle.
    pub fn queue_key(&self, id: SandboxId, step: Step, now: At) -> QueueKey {
        if step.wakes() {
            let wake = self.wake.unwrap_or(Wake {
                priority: Priority::Interactive,
                since: now,
            });
            QueueKey {
                rank: wake.priority as u8,
                since: wake.since,
                sandbox: id,
            }
        } else if step == Step::Checkpoint {
            QueueKey {
                rank: u8::from(self.copied.is_some()),
                since: self.checkpoint_at().unwrap_or(now),
                sandbox: id,
            }
        } else {
            let unpressured = u8::from(self.floor == Level::Running);
            QueueKey {
                rank: unpressured,
                since: self.last_activity,
                sandbox: id,
            }
        }
    }

    /// The next moment this sandbox's decision can change without new input.
    pub fn next_deadline(&self, now: At) -> Option<At> {
        let retry = self.retry.map(|retry| retry.not_before);
        let lease = self.holds.values().flatten().copied().min();
        let idle = if self.wants_awake() || self.runs_command() {
            None
        } else {
            let idle = now.saturating_since(self.last_activity);
            self.policy()
                .next_threshold(self.state, idle)
                .map(|after| self.last_activity + after)
        };
        let balloon = self.balloon_retry.map(|(at, _)| at);
        let checkpoint = self.checkpoint_at();
        let starves = self.checkpoint_times().map(|(due, after)| due + after);
        [
            retry,
            lease,
            idle,
            balloon,
            checkpoint,
            starves,
            self.fresh_until,
        ]
        .into_iter()
        .flatten()
        .filter(|at| *at > now)
        .min()
    }

    /// Bytes expected to be freed by moving from `from` to `to`, given the
    /// actual level and the latest resident size.
    pub fn relief_between(&self, from: Level, to: Level, compressed_percent: u8) -> u64 {
        let remaining = |at: Level| -> u64 {
            if at >= Level::Saved {
                0
            } else if at == Level::Compressed && self.state.level < Level::Compressed {
                self.resident_bytes() / 100 * u64::from(compressed_percent)
            } else {
                self.resident_bytes()
            }
        };
        remaining(from).saturating_sub(remaining(to))
    }
}
