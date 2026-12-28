//! Tunable policy: when idle sandboxes sleep and get saved, how many steps a
//! host runs at once, how failures back off, and when memory pressure frees
//! memory.
//!
//! Sleep follows activity, not a ladder of timers. An idle sandbox pauses
//! almost at once, because resuming a paused VM takes a fraction of a second.
//! Soon after, its files are copied to object storage while the VM stays
//! paused in memory, so a wake is still instant and losing the host loses
//! no file. Memory itself is freed only when the host needs it, least
//! recently used first, by ending the VM process, which is instant. Days
//! later the local copy is deleted.
//!
//! A sandbox's memory is saved nowhere unless its rules say so
//! ([`SleepRules::keep_memory`]): a sandbox is a computer, its files are
//! what lasts, and one whose VM process ended boots fresh from them
//! ([ADR 36](../../../docs/adr/0036-idle-memory-stays-in-ram.md)). One that
//! keeps its memory has it saved to local disk and object storage beside
//! its files, wakes from there with its programs running, and has the
//! memory image deleted after about a month.

use core::fmt;
use core::time::Duration;

use crate::level::{Durability, Level, State, Step};

/// One rule of a [`SleepRules`], used to explain an invalid combination.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Rule {
    /// [`SleepRules::pause_after`].
    Pause,
    /// [`SleepRules::save_after`].
    Save,
    /// [`SleepRules::archive_after`].
    Archive,
    /// [`SleepRules::drop_after`].
    Drop,
    /// [`SleepRules::evict_after`].
    Evict,
    /// [`SleepRules::forget_after`].
    Forget,
    /// [`SleepRules::compress_under_pressure`].
    Compress,
    /// [`SleepRules::checkpoint_every`].
    Checkpoint,
}

impl fmt::Display for Rule {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Pause => "pause",
            Self::Save => "save",
            Self::Archive => "archive",
            Self::Drop => "drop",
            Self::Evict => "evict",
            Self::Forget => "forget",
            Self::Compress => "compress",
            Self::Checkpoint => "checkpoint",
        })
    }
}

/// How one sandbox sleeps, as plain data. Every duration is idle time,
/// measured from the sandbox's last activity; `None` disables that rule.
///
/// Validate with [`SleepPolicy::new`]. The default never sleeps, which suits
/// a pinned machine.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct SleepRules {
    /// Pause the VM. Cheap both ways, so this is short: it only has to
    /// bridge the gaps inside one burst of activity.
    pub pause_after: Option<Duration>,
    /// From when the sandbox may be put away: its VM process ended to free
    /// memory, and what is kept of it copied to object storage. With
    /// [`SleepRules::keep_memory`], memory and device state are saved to
    /// local disk at this time while the VM stays paused; afterwards,
    /// memory pressure can end the VM process instantly, and a crash of the
    /// process loses nothing. Without it nothing is written: the VM stays
    /// paused in host RAM until memory pressure or a later rule ends it,
    /// which its programs do not survive.
    pub save_after: Option<Duration>,
    /// Whether the sandbox's memory is saved, so its programs survive the
    /// end of its VM process. `false` keeps its memory in host RAM alone:
    /// nothing saves it unless asked ([`crate::Input::Sleep`]).
    pub keep_memory: bool,
    /// Copy what is kept, the files and any saved memory, to object
    /// storage, so losing the host loses nothing of it either.
    pub archive_after: Option<Duration>,
    /// End the VM process even without memory pressure. Usually `None`: an
    /// idle VM whose state is saved costs nothing while memory is plentiful,
    /// and memory pressure ends it the moment the memory is needed.
    pub drop_after: Option<Duration>,
    /// Delete the local copy and keep only object storage. Also ends the VM
    /// process if it still exists.
    pub evict_after: Option<Duration>,
    /// Delete the saved memory image and keep the files; the next wake boots
    /// fresh. Also ends the VM process if it still exists.
    pub forget_after: Option<Duration>,
    /// Whether memory pressure may compress the paused VM's memory before
    /// ending its process. Needs ordinary pages: memory backed by huge pages
    /// cannot be compressed.
    pub compress_under_pressure: bool,
    /// Copy a sandbox in use to object storage once it has run this long
    /// since its newest copy there, or since it woke if that is later,
    /// copying its disk alone and never pausing it; see
    /// [`Step::Checkpoint`]. Unlike the rules above this counts running
    /// time, not idle time: it bounds what losing the host costs a sandbox
    /// that never goes idle. One with no copy there yet gets its first after
    /// at most [`FIRST_CHECKPOINT`], and one that never ran is archived at
    /// once. Needs a host with a store.
    pub checkpoint_every: Option<Duration>,
}

/// The longest a sandbox with no copy in object storage runs before its
/// first checkpoint, whatever [`SleepRules::checkpoint_every`] says: until
/// then, losing its host loses the sandbox, not only its latest changes,
/// and it is its only copy, which runs on through a lapse of its host's
/// lease (ADR 18 counts on this bound).
pub const FIRST_CHECKPOINT: Duration = Duration::from_secs(60);

impl SleepRules {
    /// Never sleeps.
    pub const NEVER: Self = Self {
        pause_after: None,
        save_after: None,
        keep_memory: false,
        archive_after: None,
        drop_after: None,
        evict_after: None,
        forget_after: None,
        compress_under_pressure: false,
        checkpoint_every: None,
    };

    /// A starting point for interactive agent sandboxes.
    ///
    /// Pause after 10 seconds without activity and copy the files to
    /// object storage after two minutes, so a typical pause between two
    /// replies already ends with every file safe against losing the host.
    /// Memory stays in host RAM alone and is freed only under pressure, by
    /// ending the VM process, idle ones longest unused first, at once and
    /// without compressing them first (ADR 37). Delete the local copy after
    /// three idle days, and a memory image a request left after 30. No
    /// checkpoints: they need a store, and a fleet sets them for its
    /// sandboxes.
    pub const RECOMMENDED: Self = Self {
        pause_after: Some(Duration::from_secs(10)),
        save_after: Some(Duration::from_secs(30)),
        keep_memory: false,
        archive_after: Some(Duration::from_secs(120)),
        drop_after: None,
        evict_after: Some(Duration::from_secs(3 * 86_400)),
        forget_after: Some(Duration::from_secs(30 * 86_400)),
        compress_under_pressure: false,
        checkpoint_every: None,
    };

    /// These rules for a sandbox whose memory is saved; see
    /// [`SleepRules::keep_memory`].
    #[must_use]
    pub const fn keeping_memory(self) -> Self {
        Self {
            keep_memory: true,
            ..self
        }
    }

    const fn get(&self, rule: Rule) -> Option<Duration> {
        match rule {
            Rule::Pause => self.pause_after,
            Rule::Save => self.save_after,
            Rule::Archive => self.archive_after,
            Rule::Drop => self.drop_after,
            Rule::Evict => self.evict_after,
            Rule::Forget => self.forget_after,
            Rule::Compress => {
                if self.compress_under_pressure {
                    Some(Duration::ZERO)
                } else {
                    None
                }
            }
            Rule::Checkpoint => self.checkpoint_every,
        }
    }
}

/// [`SleepRules`] that have been checked for consistency.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct SleepPolicy {
    rules: SleepRules,
    /// Earliest idle time at which the VM process must end on its own.
    end_after: Option<Duration>,
}

impl SleepPolicy {
    /// Never sleeps.
    pub const NEVER: Self = Self {
        rules: SleepRules::NEVER,
        end_after: None,
    };

    /// Checks `rules`.
    ///
    /// Each rule needs the one it builds on, and must not come earlier:
    /// saving and compressing need pausing; archiving, ending the process
    /// and forgetting memory need the sandbox put away
    /// ([`SleepRules::save_after`]); evicting needs an archived copy.
    pub fn new(rules: SleepRules) -> Result<Self, PolicyError> {
        const NEEDS: [(Rule, Rule); 6] = [
            (Rule::Save, Rule::Pause),
            (Rule::Compress, Rule::Pause),
            (Rule::Archive, Rule::Save),
            (Rule::Drop, Rule::Save),
            (Rule::Forget, Rule::Save),
            (Rule::Evict, Rule::Archive),
        ];
        for (rule, required) in NEEDS {
            let Some(after) = rules.get(rule) else {
                continue;
            };
            let Some(earliest) = rules.get(required) else {
                return Err(PolicyError::Requires { rule, required });
            };
            if rule != Rule::Compress && after < earliest {
                return Err(PolicyError::OutOfOrder {
                    rule,
                    before: required,
                });
            }
        }
        if rules.checkpoint_every == Some(Duration::ZERO) {
            return Err(PolicyError::Zero(Rule::Checkpoint));
        }
        let end_after = [rules.drop_after, rules.evict_after, rules.forget_after]
            .into_iter()
            .flatten()
            .min();
        Ok(Self { rules, end_after })
    }

    /// This policy for a VM process no copy of which can be trusted, its
    /// disk included: it may pause and compress, but never save, checkpoint
    /// or end, since ending it would lose its programs and leave a disk
    /// nothing vouches for.
    #[must_use]
    pub(crate) const fn without_saving(&self) -> Self {
        Self {
            rules: SleepRules {
                save_after: None,
                keep_memory: false,
                checkpoint_every: None,
                ..self.rules
            },
            end_after: None,
        }
    }

    /// How long a running sandbox runs before its next checkpoint, counted
    /// from the later of its newest copy in object storage and its wake;
    /// `copied` says whether it has such a copy. `None`: never.
    #[must_use]
    pub fn checkpoint_after(&self, copied: bool) -> Option<Duration> {
        let every = self.rules.checkpoint_every?;
        Some(if copied {
            every
        } else {
            every.min(FIRST_CHECKPOINT)
        })
    }

    /// The rules this policy was built from.
    #[must_use]
    pub const fn rules(&self) -> SleepRules {
        self.rules
    }

    /// Whether the sandbox ever sleeps.
    #[must_use]
    pub const fn sleeps(&self) -> bool {
        self.rules.pause_after.is_some()
    }

    /// Whether the host may save the sandbox's VM without being asked: to
    /// put it to sleep or to relieve memory. A checkpoint saves no memory
    /// image, so a policy that only checkpoints saves nothing unasked. One
    /// the host never saves so, such as a CI runner's or one whose memory
    /// is not kept, is saved only by an [`crate::Input::Sleep`] request
    /// that asks for its programs, as the hand-off of a sandbox in use
    /// makes.
    #[must_use]
    pub const fn saves(&self) -> bool {
        self.rules.save_after.is_some() && self.rules.keep_memory
    }

    /// Whether the host may end the sandbox's paused VM without saving its
    /// memory, to relieve memory or as a later rule says: its programs
    /// end, and its files stay ([`Step::End`]).
    #[must_use]
    pub const fn ends_unsaved(&self) -> bool {
        self.rules.save_after.is_some() && !self.rules.keep_memory
    }

    /// The next step that moves an unneeded sandbox in `state`, idle for
    /// `idle`, toward where its rules want it. `floor` is the least depth
    /// demanded regardless of the rules, by memory pressure or an explicit
    /// request; [`Level::Running`] demands nothing. Reaching
    /// [`Level::Saved`] means ending the VM process: one whose memory is
    /// not saved is saved first, unless the rules end it unsaved
    /// ([`SleepPolicy::ends_unsaved`]) and `keep` is false. `keep` says
    /// the floor was asked for with the sandbox's programs, which a save
    /// then keeps whatever the rules say.
    ///
    /// The floor comes first, then saving, then archiving. An unneeded
    /// sandbox only ever moves deeper or becomes better protected, but for
    /// the programs its rules give up.
    #[must_use]
    pub fn next_step(
        &self,
        state: State,
        idle: Duration,
        floor: Level,
        keep: bool,
    ) -> Option<Step> {
        let due = |rule: Option<Duration>| rule.is_some_and(|after| idle >= after);
        let rules = &self.rules;
        match state.level {
            Level::Running => {
                (floor > Level::Running || due(rules.pause_after)).then_some(Step::Pause)
            }
            Level::Paused | Level::Compressed => {
                let ends_unsaved = self.ends_unsaved() && !keep;
                if floor >= Level::Saved || due(self.end_after) {
                    Some(if state.memory_saved {
                        Step::Drop
                    } else if ends_unsaved {
                        Step::End
                    } else {
                        Step::Save
                    })
                } else if floor == Level::Compressed && state.level == Level::Paused {
                    Some(Step::Compress)
                } else if !state.memory_saved && self.saves() && due(rules.save_after) {
                    Some(Step::Save)
                } else if due(rules.archive_after)
                    && match state.durability {
                        // Its files alone, while it stays paused.
                        Durability::Volatile => ends_unsaved,
                        Durability::Local => true,
                        Durability::Remote => false,
                    }
                {
                    Some(Step::Archive)
                } else {
                    None
                }
            }
            Level::Saved | Level::Archived | Level::Remote => {
                if state.level == Level::Saved
                    && (floor >= Level::Archived || due(rules.archive_after))
                {
                    Some(Step::Archive)
                } else if state.memory_saved && due(rules.forget_after) {
                    Some(Step::Forget)
                } else if state.level == Level::Archived
                    && (floor >= Level::Remote || due(rules.evict_after))
                {
                    Some(Step::Evict)
                } else {
                    None
                }
            }
        }
    }

    /// The smallest idle time beyond `idle` at which a rule that matters in
    /// `state` becomes due. Without new input or memory pressure,
    /// [`SleepPolicy::next_step`] gives nothing new before then, and nothing
    /// at all if there is no such time.
    #[must_use]
    pub fn next_threshold(&self, state: State, idle: Duration) -> Option<Duration> {
        let rules = &self.rules;
        let forget = rules.forget_after.filter(|_| state.memory_saved);
        // What applies to a paused VM whose memory is not saved: it is
        // saved, or its files are archived alone.
        let save = rules.save_after.filter(|_| self.saves());
        let unsaved = if self.ends_unsaved() {
            rules.archive_after
        } else {
            save
        };
        let relevant = match (state.level, state.durability) {
            (Level::Running, _) => [rules.pause_after, None, None],
            (Level::Paused | Level::Compressed, Durability::Volatile) => {
                [unsaved, self.end_after, None]
            }
            (Level::Paused | Level::Compressed, Durability::Local) => {
                [rules.archive_after, self.end_after, None]
            }
            (Level::Paused | Level::Compressed, Durability::Remote) => {
                [save.filter(|_| !state.memory_saved), self.end_after, None]
            }
            (Level::Saved, _) => [rules.archive_after, forget, rules.evict_after],
            (Level::Archived, _) => [forget, rules.evict_after, None],
            (Level::Remote, _) => [forget, None, None],
        };
        relevant
            .into_iter()
            .flatten()
            .filter(|after| *after > idle)
            .min()
    }

    /// The next depth memory pressure may push a sandbox to from `reached`,
    /// the deeper of its level and its current floor: compressed if allowed,
    /// otherwise the end of the VM process if its rules put it away, saved
    /// first or unsaved.
    #[must_use]
    pub const fn relief_target(&self, reached: Level) -> Option<Level> {
        let compress = self.rules.compress_under_pressure;
        let save = self.rules.save_after.is_some();
        match reached {
            Level::Running | Level::Paused if compress => Some(Level::Compressed),
            Level::Running | Level::Paused | Level::Compressed if save => Some(Level::Saved),
            _ => None,
        }
    }
}

/// The most steps of each kind a host runs at once.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StepLimits([u32; Step::COUNT]);

impl StepLimits {
    /// The same limit for every step.
    #[must_use]
    pub const fn uniform(limit: u32) -> Self {
        Self([limit; Step::COUNT])
    }

    /// The limit for `step`.
    #[must_use]
    pub const fn get(&self, step: Step) -> u32 {
        self.0[step.index()]
    }

    /// Returns these limits with `step` limited to `limit`.
    #[must_use]
    pub const fn with(mut self, step: Step, limit: u32) -> Self {
        self.0[step.index()] = limit;
        self
    }
}

impl Default for StepLimits {
    /// Sized for one large host. Pausing, resuming and ending processes are
    /// nearly free. Restores, saves and transfers compete for memory
    /// bandwidth, disk and network; incremental saves write little, so many
    /// can run at once.
    ///
    /// Fetch is 32. Measured on a 192-vCPU bare-metal cloud host waking 100
    /// sandboxes at once from object storage (about 195 MB each: the
    /// working-set pack and the disk blocks the base image lacks), once
    /// background hydration gives way to waiting wakes: at 8, fetches
    /// queued behind each other (first byte p50 21 s, p90 39 s; done p90
    /// 43 s); at 32, first byte p50 18 s, p90 28 s, done p90 29 s and the
    /// last at 31 s, against about 11 s for the host's network to carry
    /// all 19.5 GB. Before that fix a bottleneck shared by every fetch set
    /// the pace and width did not help. A single wake takes about 0.9 s to
    /// first byte. Restore at 32 matches: a remote restore waits only for
    /// its pack.
    fn default() -> Self {
        Self::uniform(8)
            .with(Step::Resume, 64)
            .with(Step::Pause, 64)
            .with(Step::Drop, 64)
            .with(Step::End, 64)
            .with(Step::Fetch, 32)
            .with(Step::Restore, 32)
            .with(Step::Boot, 16)
            .with(Step::Save, 16)
            .with(Step::Evict, 16)
    }
}

/// Exponential backoff after transient failures.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Backoff {
    /// Delay after the first failure.
    pub first: Duration,
    /// Upper bound on any delay.
    pub max: Duration,
}

impl Backoff {
    /// Delay before the next attempt after `failures` consecutive failures.
    #[must_use]
    pub fn delay(&self, failures: u32) -> Duration {
        let doublings = failures.saturating_sub(1).min(31);
        self.first.saturating_mul(1 << doublings).min(self.max)
    }
}

/// When the host frees memory held by idle sandboxes and, once they have
/// none left to give, by sandboxes in use above their request. A sandbox in
/// use is never paused for memory (ADR 24).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MemoryPolicy {
    /// Below this many available bytes, idle sandboxes are pushed deeper,
    /// least recently used first; when that is not enough, sandboxes in
    /// use above their request are asked to give memory back through
    /// their balloons. What they borrowed beyond that the kernel
    /// compresses, and [`MemoryPolicy::outgrowth`] bounds.
    pub low_watermark: u64,
    /// Pushing continues until the expected available memory reaches this.
    pub high_watermark: u64,
    /// Share of a sandbox's memory that remains after compression, in percent.
    pub compressed_percent: u8,
    /// How long a guest asked to give memory back through its balloon is
    /// expected to take, counted as on its way meanwhile.
    pub balloon_grace: Duration,
    /// How running sandboxes that borrow memory above their request are
    /// held back when the host is short, shrunk from inside, and ended as
    /// a last resort (ADR 24); `None` does none of it, as on a host whose
    /// guests take their memory from a huge-page pool.
    pub outgrowth: Option<Outgrowth>,
}

/// How running sandboxes that borrow memory are held back, shrunk and, as a
/// last resort, ended (ADR 24). Each running VM's `memory.min` (ADR 44) is its
/// request plus what the kernel compressed of it, and while the host is
/// short its `memory.high` lets it keep its request and a level of
/// borrowed memory, the same for every sandbox at that level, idle ones
/// held back before those in use.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Outgrowth {
    /// How long the host stays short with every sandbox held to its
    /// request, or the kernel unable to hold a sandbox to its bound,
    /// before a shrink.
    pub hold: Duration,
    /// How long a sandbox above its bound may go without coming down a
    /// step while the engine is still bringing it down, before it counts
    /// as one the kernel cannot hold: before the kernel compresses a VM
    /// that has just written gigabytes it ages its pages, which on a busy
    /// host takes many seconds before the first megabytes compress. Once
    /// the engine has brought it down as far as the kernel takes, `hold`
    /// counts instead.
    pub descent: Duration,
    /// How long a guest has to answer a shrink before it counts as unable;
    /// the guest answers with what it managed well within it.
    pub answer: Duration,
    /// How long after a shrink or an end the next may come: what a guest
    /// frees reaches the host over a few seconds.
    pub settle: Duration,
    /// When the room below the wall, the most memory sandboxes may hold
    /// together before the kernel ends one of them, lasts less than this at
    /// the rate it went lately, a sandbox above its bound whose memory was
    /// found not to compress has its guest asked without the `hold`; any
    /// other only once less than `last_room` is left.
    pub soon: Duration,
    /// With less room than this left, at whatever rate it goes, a sandbox
    /// above its bound has its guest asked at once, and one that was asked
    /// is ended when `last_call` or `last_answer` says so. No more than
    /// this: growth that stops by itself just before would cost a program
    /// or a VM for nothing, and nobody can tell that it will.
    pub last_room: u64,
    /// When the last of that room lasts less than this, a VM whose guest
    /// was asked is ended without waiting for the answer: the first
    /// gigabyte of a VM that ends takes a quarter of a second to come back.
    pub last_call: Duration,
    /// When it lasts less than this, there is no time for any guest to
    /// answer, and the VM is ended without asking it.
    pub too_late: Duration,
    /// How long a guest is given to answer while no more than that room is
    /// left: the kernel then holds back every sandbox that takes memory,
    /// those within their request and the guest that should answer too.
    pub last_answer: Duration,
    /// How long after a guest answered that it freed at least `least` that
    /// is due on the host, which its kernel hands back in steps two seconds
    /// apart: its VM is not ended before, if the room lasts until then.
    pub returns: Duration,
    /// How long after a VM was ended all its memory is back on the host.
    pub comes_back: Duration,
    /// How long after dropping the page cache kept for sandboxes within
    /// their request it may be dropped again: a sandbox that reads it
    /// back at once gains nobody anything, so meanwhile the host goes on as
    /// if there were none.
    pub cache_rest: Duration,
    /// Fewest bytes a shrink asks for, the least kept page cache worth
    /// dropping instead, and the least a sandbox must be above its request
    /// for its VM to be ended.
    pub least: u64,
    /// Smallest change of a VM's `memory.min` or `memory.high` worth
    /// writing.
    pub step: u64,
}

impl Default for Outgrowth {
    fn default() -> Self {
        Self {
            hold: Duration::from_secs(10),
            descent: Duration::from_secs(60),
            answer: Duration::from_secs(15),
            settle: Duration::from_secs(10),
            soon: Duration::from_secs(5),
            last_room: 128 << 20,
            last_call: Duration::from_millis(600),
            too_late: Duration::from_millis(350),
            last_answer: Duration::from_secs(2),
            returns: Duration::from_millis(2500),
            comes_back: Duration::from_millis(1500),
            cache_rest: Duration::from_secs(60),
            least: 256 << 20,
            step: 64 << 20,
        }
    }
}

/// Host-wide policy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HostPolicy {
    /// Concurrency limits per step kind.
    pub limits: StepLimits,
    /// Backoff for failed wake steps. Someone may be waiting, so keep it short.
    pub wake_backoff: Backoff,
    /// Backoff for failed sleep steps.
    pub sleep_backoff: Backoff,
    /// Memory-pressure handling; `None` disables it.
    pub memory: Option<MemoryPolicy>,
    /// How much memory wakes may take; `None` admits every wake.
    pub admission: Option<Admission>,
    /// Millicores of processor time the host guarantees its sandboxes at
    /// once: its processors less a reserve for its own work. Every sandbox
    /// awake or waking, and every VM not managed here that may run, counts
    /// its CPU request ([`crate::Size::cpu`]) against it, and a wake that
    /// does not fit is refused at once with [`crate::Notice::HostFull`].
    /// Nothing frees processor time instantly: it comes back as sandboxes
    /// go to sleep, and a refused wake still held wakes then by itself.
    /// A sleeping sandbox counts none. 0 while the host can guarantee
    /// none: then no wake is admitted. `None` counts no processor time.
    pub cpu_budget: Option<u64>,
    /// How much local disk saves may book; `None` books none.
    pub disk: Option<DiskPolicy>,
    /// Whether the host agent asks running guests which commands they run
    /// and says so with [`crate::Input::Commands`]: then a sandbox nothing
    /// was said of since it started running counts as in use for memory
    /// pressure, until the first answer.
    pub asks_commands: bool,
}

/// The memory a host lets its sandboxes take, which decides whether a wake
/// may start; see [`crate::Size`].
///
/// A wake that creates or resumes a VM process starts only if what the
/// sandbox then occupies fits into what is left of the budget. The decision
/// is arithmetic on numbers the host already holds. The only relief a wake
/// may wait for is instant: ending idle VM processes whose state is already
/// saved, which frees their memory in milliseconds without any I/O. If that
/// is not enough, the wake is refused at once with
/// [`crate::Notice::HostFull`]. Slow relief, pausing, compressing or saving
/// idle sandboxes, happens ahead of time instead: the host keeps
/// [`Admission::buffer`] bytes free in the background.
///
/// A create is admitted the same way: a host takes a new sandbox only
/// while its first wake would fit now, and books that wake
/// ([`crate::Input::Creating`]) from its yes until the sandbox first
/// runs, so a burst of creates takes no more sandboxes than the host can
/// wake. The host agent keeps that booking's deadline in the sandbox's
/// record until a wake succeeds, so a restarted agent books it again, and
/// judges an adoption's disk by its copy's own once the copy is claimed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Admission {
    /// Bytes of guest memory the host can hold at once: its capacity for
    /// guests, less a headroom for everything else.
    pub budget: u64,
    /// Bytes of the budget kept free ahead of wakes, by pushing idle
    /// sandboxes deeper, least recently used first, before any wake needs
    /// the room.
    pub buffer: u64,
    /// A sandbox active this recently counts as busy and is never pushed
    /// deeper to make room, neither for the buffer nor under memory
    /// pressure. Readings of work of its own arrive about this often or
    /// more.
    pub busy_grace: Duration,
}

/// The local disk a host keeps for saves, which also decides whether a
/// wake may start; see [`crate::Size::save`].
///
/// A full disk blocks the very saves that free memory, and a save that
/// cannot be written leaves its sandbox unprotected. So every sandbox
/// whose VM holds state not saved yet, or is waking into one, books the
/// disk its next save may need at most, as a memory request is booked. A
/// wake that would book more than the disk has left beyond the reserve is
/// refused at once with [`crate::Notice::HostFull`]; nothing on disk is
/// freed inside a request. What a booking that ended stood for stays booked
/// until a disk reading shows what was written, so a wake short by no more
/// than that waits for the next reading instead, which decides it. In the
/// background, while the disk is short, idle sandboxes that may live in
/// object storage give up their local copies, least recently used first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DiskPolicy {
    /// Bytes of the disk never booked: room for records, logs and anything
    /// else written beside the saves.
    pub reserve: u64,
    /// Inodes never booked.
    pub reserve_inodes: u64,
}

impl HostPolicy {
    /// Checks the parts that can be inconsistent.
    pub fn validate(&self) -> Result<(), PolicyError> {
        if let Some(memory) = self.memory {
            if memory.low_watermark > memory.high_watermark {
                return Err(PolicyError::Watermarks);
            }
            if memory.compressed_percent > 100 {
                return Err(PolicyError::CompressedPercent);
            }
        }
        Ok(())
    }
}

impl Default for HostPolicy {
    fn default() -> Self {
        Self {
            limits: StepLimits::default(),
            wake_backoff: Backoff {
                first: Duration::from_millis(200),
                max: Duration::from_secs(10),
            },
            sleep_backoff: Backoff {
                first: Duration::from_secs(5),
                max: Duration::from_secs(600),
            },
            memory: None,
            admission: None,
            cpu_budget: None,
            disk: None,
            asks_commands: false,
        }
    }
}

/// An inconsistent policy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PolicyError {
    /// A rule is enabled without the rule it builds on.
    Requires {
        /// The enabled rule.
        rule: Rule,
        /// The rule it needs.
        required: Rule,
    },
    /// A rule comes earlier than the rule it builds on.
    OutOfOrder {
        /// The rule that comes too early.
        rule: Rule,
        /// The rule that must come first.
        before: Rule,
    },
    /// The low memory watermark is above the high one.
    Watermarks,
    /// The compressed share is above 100 percent.
    CompressedPercent,
    /// A rule that counts running time is zero, so it would never stop.
    Zero(Rule),
}

impl fmt::Display for PolicyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Requires { rule, required } => {
                write!(f, "the {rule} rule needs the {required} rule")
            }
            Self::OutOfOrder { rule, before } => {
                write!(f, "the {rule} rule comes before the {before} rule it needs")
            }
            Self::Watermarks => f.write_str("the low memory watermark is above the high one"),
            Self::CompressedPercent => f.write_str("the compressed share is above 100 percent"),
            Self::Zero(rule) => write!(f, "the {rule} rule must be longer than zero"),
        }
    }
}

impl std::error::Error for PolicyError {}

#[cfg(test)]
mod tests {
    use super::*;

    fn secs(s: u64) -> Duration {
        Duration::from_secs(s)
    }

    /// The recommended rules for a sandbox whose memory is saved.
    fn recommended() -> SleepPolicy {
        SleepPolicy::new(SleepRules::RECOMMENDED.keeping_memory()).unwrap()
    }

    /// The recommended rules as they are: memory stays in host RAM alone.
    fn unsaved() -> SleepPolicy {
        SleepPolicy::new(SleepRules::RECOMMENDED).unwrap()
    }

    fn state(level: Level, durability: Durability, memory_saved: bool) -> State {
        State::new(level, durability, memory_saved)
    }

    #[test]
    fn an_idle_sandbox_pauses_then_gets_protected_while_staying_in_memory() {
        let policy = recommended();
        let running = State::RUNNING;
        let paused = |durability| state(Level::Paused, durability, true);
        let none = Level::Running;
        assert_eq!(policy.next_step(running, secs(9), none, false), None);
        assert_eq!(
            policy.next_step(running, secs(10), none, false),
            Some(Step::Pause)
        );
        assert_eq!(
            policy.next_step(paused(Durability::Volatile), secs(29), none, false),
            None
        );
        assert_eq!(
            policy.next_step(paused(Durability::Volatile), secs(30), none, false),
            Some(Step::Save)
        );
        assert_eq!(
            policy.next_step(paused(Durability::Local), secs(119), none, false),
            None
        );
        assert_eq!(
            policy.next_step(paused(Durability::Local), secs(120), none, false),
            Some(Step::Archive)
        );
        // Without memory pressure, a protected VM stays in memory for days.
        assert_eq!(
            policy.next_step(paused(Durability::Remote), secs(2 * 86_400), none, false),
            None
        );
        // On the third day the process ends and the local copy goes.
        let day3 = secs(3 * 86_400);
        assert_eq!(
            policy.next_step(paused(Durability::Remote), day3, none, false),
            Some(Step::Drop)
        );
        let archived = state(Level::Archived, Durability::Remote, true);
        assert_eq!(
            policy.next_step(archived, day3, none, false),
            Some(Step::Evict)
        );
        let remote = state(Level::Remote, Durability::Remote, true);
        assert_eq!(policy.next_step(remote, day3, none, false), None);
        assert_eq!(
            policy.next_step(remote, secs(30 * 86_400), none, false),
            Some(Step::Forget)
        );
        assert_eq!(
            policy.next_step(Step::Forget.apply(remote), secs(400 * 86_400), none, false),
            None
        );
    }

    #[test]
    fn a_sandbox_whose_memory_is_not_kept_stays_in_ram_until_the_host_needs_it() {
        let policy = unsaved();
        assert!(!policy.saves());
        assert!(policy.ends_unsaved());
        let none = Level::Running;
        let paused = state(Level::Paused, Durability::Volatile, false);
        // Nothing saves it: only its files are copied, while it stays
        // paused in memory with its programs.
        assert_eq!(policy.next_step(paused, secs(30), none, false), None);
        assert_eq!(policy.next_threshold(paused, secs(30)), Some(secs(120)));
        assert_eq!(
            policy.next_step(paused, secs(120), none, false),
            Some(Step::Archive)
        );
        let copied = Step::Archive.apply(paused);
        assert_eq!(copied, state(Level::Paused, Durability::Remote, false));
        assert!(copied.keeps_programs());
        assert_eq!(
            policy.next_step(copied, secs(2 * 86_400), none, false),
            None
        );
        // Memory pressure ends it at once, with nothing written, whether
        // its files are copied yet or not; it then boots from them.
        assert_eq!(policy.relief_target(Level::Compressed), Some(Level::Saved));
        assert_eq!(
            policy.next_step(paused, secs(11), Level::Saved, false),
            Some(Step::End)
        );
        assert_eq!(
            policy.next_step(copied, secs(200), Level::Saved, false),
            Some(Step::End)
        );
        let ended = Step::End.apply(copied);
        assert_eq!(ended, state(Level::Archived, Durability::Remote, false));
        assert!(Step::Boot.can_start(ended));
        let ended_early = Step::End.apply(paused);
        assert_eq!(ended_early, state(Level::Saved, Durability::Local, false));
        assert_eq!(
            policy.next_step(ended_early, secs(120), none, false),
            Some(Step::Archive)
        );
        // On the third day the process ends and the local copy goes.
        let day3 = secs(3 * 86_400);
        assert_eq!(policy.next_step(copied, day3, none, false), Some(Step::End));
        assert_eq!(
            policy.next_step(ended, day3, none, false),
            Some(Step::Evict)
        );
        assert_eq!(
            policy.next_step(Step::Evict.apply(ended), secs(400 * 86_400), none, false),
            None
        );
    }

    #[test]
    fn a_request_for_its_programs_saves_a_sandbox_whose_memory_is_not_kept() {
        let policy = unsaved();
        let paused = state(Level::Paused, Durability::Volatile, false);
        assert_eq!(
            policy.next_step(paused, secs(11), Level::Saved, true),
            Some(Step::Save)
        );
        // A copy of its files alone does not hold its programs.
        let copied = Step::Archive.apply(paused);
        assert_eq!(
            policy.next_step(copied, secs(200), Level::Archived, true),
            Some(Step::Save)
        );
        // The memory image such a request left is what ends its process
        // from then on, and is forgotten like any other.
        let saved = Step::Save.apply(copied);
        assert_eq!(saved, state(Level::Paused, Durability::Local, true));
        assert_eq!(
            policy.next_step(saved, secs(200), Level::Saved, false),
            Some(Step::Drop)
        );
        let remote = state(Level::Remote, Durability::Remote, true);
        assert_eq!(
            policy.next_step(remote, secs(30 * 86_400), Level::Running, false),
            Some(Step::Forget)
        );
    }

    #[test]
    fn a_sandbox_that_only_pauses_is_never_ended() {
        let policy = SleepPolicy::new(SleepRules {
            pause_after: Some(secs(10)),
            ..SleepRules::NEVER
        })
        .unwrap();
        assert!(!policy.ends_unsaved());
        assert_eq!(policy.relief_target(Level::Paused), None);
        let paused = state(Level::Paused, Durability::Volatile, false);
        assert_eq!(
            policy.next_step(paused, secs(400 * 86_400), Level::Running, false),
            None
        );
    }

    #[test]
    fn memory_pressure_compresses_then_ends_the_process_saving_first_if_needed() {
        let policy = SleepPolicy::new(SleepRules {
            compress_under_pressure: true,
            ..SleepRules::RECOMMENDED.keeping_memory()
        })
        .unwrap();
        let paused = state(Level::Paused, Durability::Volatile, false);
        assert_eq!(policy.relief_target(Level::Paused), Some(Level::Compressed));
        assert_eq!(policy.relief_target(Level::Compressed), Some(Level::Saved));
        assert_eq!(policy.relief_target(Level::Saved), None);
        assert_eq!(
            policy.next_step(State::RUNNING, secs(0), Level::Compressed, false),
            Some(Step::Pause)
        );
        assert_eq!(
            policy.next_step(paused, secs(0), Level::Compressed, false),
            Some(Step::Compress)
        );
        let compressed = Step::Compress.apply(paused);
        assert_eq!(
            policy.next_step(compressed, secs(0), Level::Saved, false),
            Some(Step::Save)
        );
        let saved = Step::Save.apply(compressed);
        assert_eq!(saved.level, Level::Compressed);
        assert_eq!(
            policy.next_step(saved, secs(0), Level::Saved, false),
            Some(Step::Drop)
        );
        assert_eq!(
            Step::Drop.apply(saved),
            state(Level::Saved, Durability::Local, true)
        );
    }

    /// Compression is asked for, never the default (ADR 37): pressure
    /// ends an idle sandbox's process directly.
    #[test]
    fn pressure_skips_compression_when_it_is_not_allowed() {
        const { assert!(!SleepRules::RECOMMENDED.compress_under_pressure) };
        let policy = recommended();
        assert_eq!(policy.relief_target(Level::Running), Some(Level::Saved));
        assert_eq!(policy.relief_target(Level::Paused), Some(Level::Saved));
        let paused = state(Level::Paused, Durability::Local, true);
        assert_eq!(
            policy.next_step(paused, secs(0), Level::Saved, false),
            Some(Step::Drop)
        );
    }

    #[test]
    fn a_policy_without_saving_can_only_compress() {
        let policy = SleepPolicy::new(SleepRules {
            pause_after: Some(secs(5)),
            compress_under_pressure: true,
            ..SleepRules::NEVER
        })
        .unwrap();
        assert_eq!(policy.relief_target(Level::Paused), Some(Level::Compressed));
        assert_eq!(policy.relief_target(Level::Compressed), None);
        assert_eq!(
            policy.next_threshold(State::RUNNING, secs(0)),
            Some(secs(5))
        );
        let paused = Step::Pause.apply(State::RUNNING);
        assert_eq!(policy.next_threshold(paused, secs(5)), None);
    }

    #[test]
    fn never_policy_never_moves() {
        let policy = SleepPolicy::NEVER;
        assert!(!policy.sleeps());
        assert_eq!(
            policy.next_step(State::RUNNING, Duration::MAX, Level::Running, false),
            None
        );
        assert_eq!(policy.next_threshold(State::RUNNING, Duration::ZERO), None);
        assert_eq!(policy.relief_target(Level::Running), None);
    }

    #[test]
    fn an_untouched_sandbox_walks_through_every_rule_in_order() {
        let policy = recommended();
        let mut state = State::RUNNING;
        let mut idle = Duration::ZERO;
        let mut walk = Vec::new();
        loop {
            if let Some(step) = policy.next_step(state, idle, Level::Running, false) {
                state = step.apply(state);
                walk.push((step, idle.as_secs()));
            } else if let Some(next) = policy.next_threshold(state, idle) {
                idle = next;
            } else {
                break;
            }
        }
        let day = 86_400;
        assert_eq!(
            walk,
            [
                (Step::Pause, 10),
                (Step::Save, 30),
                (Step::Archive, 120),
                (Step::Drop, 3 * day),
                (Step::Evict, 3 * day),
                (Step::Forget, 30 * day),
            ]
        );
        assert_eq!(state, State::new(Level::Remote, Durability::Remote, false));
    }

    /// For every consistent state and a range of policies, floors and idle
    /// times: the chosen step can start and never wakes; nothing becomes due
    /// between two thresholds; and with no threshold left, nothing is ever
    /// due again.
    #[test]
    fn thresholds_never_miss_a_due_step() {
        let ms = Duration::from_millis;
        let policies = [
            recommended(),
            SleepPolicy::NEVER,
            SleepPolicy::new(SleepRules {
                pause_after: Some(secs(1)),
                save_after: Some(secs(2)),
                drop_after: Some(secs(3)),
                ..SleepRules::NEVER
            })
            .unwrap(),
            SleepPolicy::new(SleepRules {
                pause_after: Some(secs(0)),
                save_after: Some(secs(0)),
                archive_after: Some(secs(5)),
                evict_after: Some(secs(5)),
                forget_after: Some(secs(4)),
                compress_under_pressure: true,
                ..SleepRules::NEVER
            })
            .unwrap(),
        ];
        let mut states = Vec::new();
        for level in Level::ALL {
            for durability in [Durability::Volatile, Durability::Local, Durability::Remote] {
                for memory_saved in [false, true] {
                    states.push(State::new(level, durability, memory_saved));
                }
            }
        }
        for policy in policies {
            let rules = policy.rules();
            let mut points: Vec<Duration> = [
                rules.pause_after,
                rules.save_after,
                rules.archive_after,
                rules.drop_after,
                rules.evict_after,
                rules.forget_after,
            ]
            .into_iter()
            .flatten()
            .flat_map(|at| [at.saturating_sub(ms(1)), at, at + ms(1)])
            .chain([Duration::ZERO, secs(100 * 86_400)])
            .collect();
            points.sort_unstable();
            for state in &states {
                for floor in Level::ALL {
                    for idle in &points {
                        if let Some(step) = policy.next_step(*state, *idle, floor, false) {
                            assert!(step.can_start(*state), "{step:?} from {state:?}");
                            assert!(!step.wakes());
                        }
                    }
                    // A floor is always reached within a few steps, whatever
                    // the rules allow, and the steps then come to rest.
                    let mut reached = *state;
                    let mut steps = 0;
                    while let Some(step) = policy.next_step(reached, Duration::ZERO, floor, false) {
                        reached = step.apply(reached);
                        steps += 1;
                        assert!(steps <= 8, "{state:?} toward {floor:?} never rests");
                    }
                    assert!(
                        reached.level >= floor,
                        "{floor:?} not reached from {state:?}: stuck at {reached:?}"
                    );
                }
                for (index, idle) in points.iter().enumerate() {
                    if policy
                        .next_step(*state, *idle, Level::Running, false)
                        .is_some()
                    {
                        continue;
                    }
                    let next = policy.next_threshold(*state, *idle);
                    for later in &points[index..] {
                        if next.is_none_or(|next| *later < next) {
                            assert_eq!(
                                policy.next_step(*state, *later, Level::Running, false),
                                None,
                                "{state:?} is due at {later:?}, but the next threshold \
                                 after {idle:?} is {next:?}"
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn rejects_inconsistent_rules() {
        let rules = |f: fn(&mut SleepRules)| {
            let mut rules = SleepRules::RECOMMENDED.keeping_memory();
            f(&mut rules);
            SleepPolicy::new(rules)
        };
        assert_eq!(
            rules(|r| r.pause_after = None),
            Err(PolicyError::Requires {
                rule: Rule::Save,
                required: Rule::Pause
            })
        );
        assert_eq!(
            rules(|r| r.archive_after = None),
            Err(PolicyError::Requires {
                rule: Rule::Evict,
                required: Rule::Archive
            })
        );
        assert_eq!(
            rules(|r| r.save_after = Some(secs(1))),
            Err(PolicyError::OutOfOrder {
                rule: Rule::Save,
                before: Rule::Pause
            })
        );
        assert_eq!(
            rules(|r| r.evict_after = Some(secs(60))),
            Err(PolicyError::OutOfOrder {
                rule: Rule::Evict,
                before: Rule::Archive
            })
        );
        assert_eq!(
            SleepPolicy::new(SleepRules {
                compress_under_pressure: true,
                ..SleepRules::NEVER
            }),
            Err(PolicyError::Requires {
                rule: Rule::Compress,
                required: Rule::Pause
            })
        );
        assert_eq!(
            SleepPolicy::new(SleepRules {
                pause_after: Some(secs(5)),
                save_after: Some(secs(10)),
                drop_after: Some(secs(7)),
                ..SleepRules::NEVER
            }),
            Err(PolicyError::OutOfOrder {
                rule: Rule::Drop,
                before: Rule::Save
            })
        );
    }

    #[test]
    fn backoff_doubles_up_to_the_cap() {
        let backoff = Backoff {
            first: Duration::from_millis(100),
            max: secs(1),
        };
        assert_eq!(backoff.delay(1), Duration::from_millis(100));
        assert_eq!(backoff.delay(2), Duration::from_millis(200));
        assert_eq!(backoff.delay(4), Duration::from_millis(800));
        assert_eq!(backoff.delay(5), secs(1));
        assert_eq!(backoff.delay(u32::MAX), secs(1));
    }
}
