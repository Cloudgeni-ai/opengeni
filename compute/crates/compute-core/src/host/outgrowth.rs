//! Running sandboxes that borrow memory above their request (ADR 24).
//!
//! A running VM's `memory.min` (ADR 44) is its request plus the host memory
//! its compressed pages take, so the kernel never takes what the sandbox was
//! promised, however much of what it borrowed it compressed. Its
//! `memory.high` is that and a level of borrowed memory: past it the kernel
//! compresses the sandbox's own coldest pages and the sandbox waits on its
//! own allocations, so the one that borrowed pays, never the others. The
//! levels leave the low watermark of the host's memory available. Idle
//! sandboxes, those memory pressure may put to sleep, are held back first;
//! those in use may grow into whatever idle ones borrowed. A sandbox that
//! never sleeps, such as a CI runner, is in use however quiet it is: its
//! work goes on with nobody calling it. Within a group every sandbox gets
//! the same level, so the largest borrowers give back first, and a level
//! that holds nobody back still keeps one sandbox from taking more than is
//! left.
//!
//! The levels count memory on its way back as available: sandboxes the
//! host is putting to sleep and spares ending. Pressure puts idle
//! sandboxes to sleep before any of this, and a sandbox in use is not
//! compressed for memory an idle one is about to give back.
//!
//! The engine never sets a high below what a VM holds, since past its high
//! every page the VM takes waits, the longer the further past: it brings
//! the VM down toward its bound as far as the kernel can compress it and
//! leaves the high there. A VM the kernel holds above its bound is bounded
//! again once it has come down a step, so that it is brought down as far
//! as it then can be.
//!
//! A host still short with every running sandbox held to its request and
//! what is on its way back counted, which means pressure has put to sleep
//! every idle sandbox it could, has the guest of the sandbox in use holding
//! the most host memory above its request shrunk from inside: it drops its
//! page cache and ends its largest programs, never below its request. So
//! does a sandbox that holds more than its bound and no longer comes down
//! while the host runs below its low watermark: the kernel could not
//! compress what it borrowed (its pages do not compress, or zswap's pool
//! or swap slots are full), so the others would pay for it. That is known
//! only once the engine has brought it down as far as the kernel takes:
//! before the kernel compresses a VM that has just written gigabytes it
//! ages its pages, which on a busy host can take many seconds before the
//! first megabytes compress and the VM comes down hundreds of megabytes a
//! second. One the engine is still bringing down counts as not held only
//! once it has not come down for the longer `descent`, and is reported
//! meanwhile. Until its guest answers, its high is lifted
//! to what it holds and the least a shrink frees, so that the guest can run
//! to answer. A guest that cannot be shrunk (it has nothing left to end,
//! does not answer, or is older than shrinking) has its VM ended. A
//! sandbox that only stalls slows nobody but itself, and is never shrunk or
//! ended for that: its stall is reported. One action at a time, the next
//! only once a reading taken after it shows what it did, and not before
//! what the guest freed has had time to reach the host. A sandbox in use
//! is never paused for memory, and an idle one is put to sleep, never
//! shrunk.
//!
//! None of these waits is worth more than the room left below the wall,
//! the most sandboxes may hold together before the kernel ends one of them
//! (see [`super::wall`]). When at the rate it went lately that room does
//! not last `soon`, one that holds more than its bound and whose memory was
//! found not to compress is asked without the `hold`; any other only once
//! less than `last_room` is left. From there on a VM whose guest was asked
//! is ended when the room does not last `last_call`, while there is still
//! time for its memory to come back, or when its guest did not answer
//! within `last_answer`. One whose guest answered is given until `returns`
//! after that, when what the guest freed is due, if the room lasts so
//! long; then it is one like any other, asked again before it is ended.
//! When it does not even last `too_late`, no guest is asked first. Nor does
//! the next one wait `settle` after the last: only until what that one
//! gives back is due (`returns` after an answer, `comes_back` after an
//! end), and near the wall no longer than the room lasts. What is asked of
//! a guest then is what goes until another could have answered too.
//!
//! The bounds share what the host lacks among all who borrow. Many that
//! hold about the same are then each hardly above their bound, and yet
//! together reach the wall. So with less than `last_room` left and nobody a
//! step above its bound, everyone who borrows may be asked or ended, the
//! one that holds most above its request first.
//!
//! Before any of that, the host drops page cache its VMs keep under their
//! `memory.min`, the borrower's own first: what sandboxes within their
//! request read again is worth less than a program. Not twice within
//! `cache_rest`, so one that reads it all back is not made to again and
//! again while nothing else gives.

use super::admission::releasable;
use super::wall::{Rush, Wall};
use super::{Action, Host};
use crate::ids::{SandboxId, ShrinkRequest};
use crate::level::Level;
use crate::policy::Outgrowth;
use crate::sandbox::{Health, Sandbox};
use crate::time::At;

/// How long dropping cache is given to show as room before a guest is
/// asked.
const CACHE_DROPS: std::time::Duration = std::time::Duration::from_millis(500);

/// How long with hardly any room left, where there is no time for more than
/// the next looks at the wall.
const CACHE_DROPS_LAST: std::time::Duration = std::time::Duration::from_millis(200);

/// How a running VM uses memory beyond what its resident size says.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Paging {
    /// Bytes its compressed pages take in host memory: part of its
    /// resident size.
    pub compressed: u64,
    /// Bytes of its memory out of RAM, at their original size: compressed
    /// or on swap.
    pub swapped: u64,
    /// Thousandths of the last ten seconds all its threads were stalled on
    /// memory: reported, never acted on.
    pub stall: u16,
    /// Since when it has held more than its bound lets it while the host
    /// was below its low watermark, and not come down a step on any
    /// reading since: the kernel could not hold it there, or is still
    /// working up to it (see `bringing_down`).
    pub unheld_since: Option<At>,
    /// Whether the engine was still bringing it down toward its bound on
    /// the latest reading: the kernel has not yet shown that it can take
    /// no more.
    pub bringing_down: bool,
    /// Whether the kernel was last found unable to take more of it: what
    /// is left does not compress.
    pub incompressible: bool,
    /// Its resident size on the reading before, to tell a VM the kernel
    /// is bringing down from one it cannot.
    pub before: u64,
    /// Its `memory.high` as the kernel last held it; `None` for none or
    /// unknown.
    pub high: Option<u64>,
    /// Whether its high was lifted for its guest to answer a shrink, and
    /// it is not bounded again yet.
    pub lifted: bool,
    /// When its guest was last asked to shrink, unless it answered that it
    /// freed what was worth asking for: one that did what it was asked is
    /// chosen afresh, and asked again if it has more to give.
    pub asked: Option<At>,
}

/// Memory on its way back to the host after a shrink or an end.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Coming {
    /// Before this nothing of it shows, however little room is left.
    first: At,
    /// When all of it is due.
    due: At,
}

impl Coming {
    /// Nothing comes, so nothing after `now` is waited for.
    fn nothing(now: At) -> Self {
        Self {
            first: now,
            due: now,
        }
    }
}

/// The memory bounds asked of a running VM.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Bound {
    /// Its `memory.min`.
    pub low: u64,
    /// Its `memory.high`; `None` for none.
    pub high: Option<u64>,
}

/// The borrowed memory running sandboxes may keep, from the latest reading.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MemoryLevels {
    /// Bytes above its request an idle sandbox may hold in RAM.
    pub idle: u64,
    /// Bytes above its request a sandbox in use may hold in RAM.
    pub busy: u64,
    /// Whether the host is short even with every running sandbox held to
    /// its request and what is on its way back counted.
    pub short: bool,
    /// Bytes it is short by then, below the low watermark: what guests are
    /// shrunk for. 0 when it is not short.
    pub shortfall: u64,
    /// Bytes on their way back: from sandboxes the host is putting to
    /// sleep and from spares ending. The levels count them as available.
    pub relief: u64,
    /// Running sandboxes in use whose borrowed memory the level holds
    /// back now.
    pub held_back: u64,
    /// Idle running sandboxes it holds back now.
    pub idle_held_back: u64,
    /// Running sandboxes that hold more than their bound lets them while
    /// the host is below its low watermark, and no longer come down:
    /// memory the kernel cannot compress, such as data that is compressed
    /// already, or a full zswap pool or swap device.
    pub over_bound: u64,
    /// Running sandboxes that hold more than their bound lets them while
    /// the host is below its low watermark, and have not come down since
    /// the last reading, while the engine is still bringing them down and
    /// for less than [`crate::Outgrowth::descent`]: the kernel is slow to
    /// start compressing them, aging their pages first.
    pub bringing_down: u64,
}

/// Whether a sandbox's guest may still be shrunk for host memory.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Shrink {
    /// It may.
    #[default]
    Open,
    /// It was asked, by `request`, at `since`, and has not answered.
    Asked {
        /// The request.
        request: ShrinkRequest,
        /// When it was asked.
        since: At,
    },
    /// Its guest has nothing more it may end, did not answer, or cannot be
    /// shrunk: if it is chosen while the host is short, its VM is ended.
    Spent,
    /// Its VM is being ended for memory, since `since`.
    Ending {
        /// When it was asked to end.
        since: At,
    },
}

/// Why the host shrinks a sandbox's guest or ends its VM for memory: the
/// two cases operators act on differently, the one a host too small or too
/// full for what it runs, the other a sandbox whose memory the kernel
/// cannot compress.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShrinkCause {
    /// The host is short of memory even with every running sandbox held to
    /// its request and what is on its way back counted: it is `shortfall`
    /// bytes below its low watermark, with `available` bytes available.
    Short {
        /// Bytes it is short by.
        shortfall: u64,
        /// Bytes of host memory available on the latest reading.
        available: u64,
    },
    /// The sandbox holds `over` bytes more than its bound lets it, and the
    /// kernel has not brought it down while the host ran below its low
    /// watermark: what it borrowed does not compress, or zswap has no room.
    OverBound {
        /// Bytes it holds above its bound.
        over: u64,
        /// Bytes of host memory available on the latest reading.
        available: u64,
    },
}

/// The host's side of bounding running sandboxes.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Outgrown {
    /// The levels from the latest reading.
    pub levels: MemoryLevels,
    /// Since when the host has been short with every running sandbox held
    /// to its request and what is on its way back counted.
    pub short_since: Option<At>,
    /// When the last shrink or end was asked or answered.
    pub acted: Option<At>,
    /// When the latest memory reading came in.
    pub read_at: Option<At>,
    /// Whether a memory reading came in since the bounds were last set.
    pub fresh: bool,
    /// The next shrink request's number.
    pub next_request: u64,
    /// The room below the wall, at the last few readings.
    pub wall: Wall,
    /// Bytes of page cache kept for sandboxes by their `memory.min`, on the
    /// latest reading.
    kept_cache: u64,
    /// When that cache was last dropped.
    cache_dropped: Option<At>,
    /// What the last guest asked, or the last VM ended, gives back: due at
    /// once, for nothing comes, after a guest that failed. None after one
    /// that freed next to nothing, which could go on answering so.
    coming: Option<Coming>,
    /// When it was last decided whether to shrink or end anything: what
    /// was due by then waits for the next reading, not for a time.
    decided: At,
}

impl Outgrown {
    /// Notes that a shrink was answered or given up at `now`, and what
    /// `comes` of it. What an earlier one gives back is still waited for: a
    /// guest may answer after another VM was ended.
    fn answered(&mut self, now: At, comes: Option<Coming>) {
        self.acted = Some(now);
        let before = self.coming.filter(|before| before.due > now);
        self.coming = match (before, comes) {
            (Some(before), Some(comes)) => Some(Coming {
                first: before.first.max(comes.first),
                due: before.due.max(comes.due),
            }),
            (before, comes) => comes.or(before),
        };
    }
}

impl Paging {
    /// When, held above its bound since `since`, it counts as one the
    /// kernel cannot hold: `hold` later once the engine has brought it
    /// down as far as the kernel takes, `descent` later while it is still
    /// bringing it down.
    fn unheld_at(&self, since: At, rule: Outgrowth) -> At {
        since
            + if self.bringing_down {
                rule.descent.max(rule.hold)
            } else {
                rule.hold
            }
    }

    /// When it counts as one the kernel cannot hold, if it is held above
    /// its bound.
    fn unheld_due(&self, rule: Outgrowth) -> Option<At> {
        self.unheld_since.map(|since| self.unheld_at(since, rule))
    }
}

impl Sandbox {
    /// Bytes of host memory its VM holds uncompressed: its resident size
    /// less what its compressed pages take.
    pub(crate) fn in_ram(&self) -> u64 {
        self.resident_bytes().saturating_sub(self.paging.compressed)
    }

    /// Bytes of host memory its VM holds above its request, its compressed
    /// pages included: what ending its programs can give the host. None
    /// for a sandbox whose request is its whole size.
    pub(crate) fn held_above_request(&self) -> u64 {
        if self.size.request >= self.size.limit {
            0
        } else {
            self.resident_bytes().saturating_sub(self.size.request)
        }
    }

    /// Bytes it holds in RAM above its request.
    pub(crate) fn borrowed(&self) -> u64 {
        if self.size.request >= self.size.limit {
            0
        } else {
            self.in_ram().saturating_sub(self.size.request)
        }
    }

    /// Whether its VM's bounds are the host's to set now: it runs, with a
    /// reading and no step on it.
    fn bounded(&self) -> bool {
        self.state.level == Level::Running && self.in_flight.is_none() && self.resident.is_some()
    }

    /// Whether it may be shrunk or ended for host memory now: its VM runs
    /// holding host memory above its request with no step on it, nothing
    /// already makes it sleep, and no shrink or end of it is under way.
    fn outgrows(&self) -> bool {
        self.pays() && matches!(self.shrink, Shrink::Open | Shrink::Spent)
    }

    /// Whether its VM runs holding host memory above its request with no
    /// step on it, and nothing already makes it sleep or ends it.
    fn pays(&self) -> bool {
        self.state.level == Level::Running
            && self.in_flight.is_none()
            && self.health != Health::Broken
            && self.floor == Level::Running
            && !matches!(self.shrink, Shrink::Ending { .. })
            && self.held_above_request() > 0
    }

    /// When a shrink or an end of it under way counts as failed, if one
    /// is: the agent gives a guest `answer` and says when it did not
    /// answer, so the core waits a `settle` longer for that word.
    fn shrink_due(&self, rule: Outgrowth) -> Option<At> {
        match self.shrink {
            Shrink::Asked { since, .. } => Some(since + rule.answer + rule.settle),
            Shrink::Ending { since } => Some(since + rule.answer),
            Shrink::Open | Shrink::Spent => None,
        }
    }

    /// Whether its VM is to be asked for `wanted`: it differs from the
    /// bound asked last by a step, its high was lifted for a shrink, or
    /// the kernel holds it above its bound, where it could compress it no
    /// further, and it has come down a step since, so that bounded again
    /// it is brought down as far as it now can be.
    fn rebound(&self, wanted: Bound, step: u64) -> bool {
        let asked = self.bound.unwrap_or(Bound {
            low: self.size.request,
            high: None,
        });
        let came_down = wanted
            .high
            .zip(self.paging.high)
            .is_some_and(|(high, kernel)| {
                kernel >= high.saturating_add(step)
                    && self.resident_bytes().saturating_add(step) <= kernel
            });
        moved(asked, wanted, step) || came_down || self.paging.lifted
    }

    /// Whether it costs the others now: `everyone` who borrows does (see
    /// [`Host::everyone_owes`]), or it is one of those [`Self::pays_in`]
    /// says.
    fn owes(&self, everyone: bool, rush: Rush, step: u64) -> bool {
        self.pays() && (everyone || self.pays_in(rush, step))
    }

    /// Why it is shrunk or ended when it is for what it holds above its
    /// bound, with `available` host memory.
    fn over_bound(&self, available: u64) -> ShrinkCause {
        let high = self.bound.and_then(|bound| bound.high).unwrap_or(u64::MAX);
        ShrinkCause::OverBound {
            over: self.resident_bytes().saturating_sub(high),
            available,
        }
    }

    /// Whether it is given none of that time in `rush`, for holding more
    /// than the bound last asked for it by a `step` or more: the host looks
    /// at the wall more often than at what each VM holds, so this does not
    /// wait for the next reading to show that the kernel left it there. Not
    /// long before the wall it takes one whose memory the kernel found it
    /// cannot compress, for only its guest can give that back. Any other
    /// the kernel usually brings down in the end, so it is given all the
    /// time there is until hardly any room is left.
    fn pays_in(&self, rush: Rush, step: u64) -> bool {
        let high = self.bound.and_then(|bound| bound.high);
        high.is_some_and(|high| self.resident_bytes() > high.saturating_add(step))
            && match rush {
                Rush::None => false,
                Rush::Soon => self.paging.incompressible,
                Rush::Last => true,
            }
    }

    /// Lifts its VM's high for its guest to answer a shrink. Past its high
    /// every page its VM takes waits, the longer the further past: a guest
    /// the kernel could not compress would not even answer. Until it does,
    /// it may hold what it holds and `room` more; its bound stays what it
    /// was, and is asked again on the first reading after the answer.
    fn lift(&mut self, id: SandboxId, room: u64, out: &mut Vec<Action>) {
        if let Some(Bound {
            low,
            high: Some(high),
        }) = self.bound
        {
            let lifted = self.resident_bytes().saturating_add(room);
            if lifted > high {
                self.paging.lifted = true;
                out.push(Action::Bound {
                    sandbox: id,
                    low,
                    high: Some(lifted),
                });
            }
        }
    }
}

/// The level of borrowed memory that lets sandboxes borrowing `borrows`
/// hold together at most `room`: every one at most the level, the smaller
/// ones what they have. When all of them fit, the largest may grow by
/// what is left, and the others up to it.
fn level(room: u64, borrows: &mut [u64]) -> u64 {
    borrows.sort_unstable();
    let total: u64 = borrows.iter().sum();
    if total <= room {
        let largest = borrows.last().copied().unwrap_or(0);
        return largest.saturating_add(room - total);
    }
    let mut left = room;
    let count = borrows.len() as u64;
    for (index, &borrow) in borrows.iter().enumerate() {
        let rest = count - index as u64;
        if borrow.saturating_mul(rest) > left {
            return left / rest;
        }
        left -= borrow;
    }
    unreachable!("borrows that do not fit leave a level below the largest")
}

impl Host {
    /// Takes in [`crate::Input::MemoryWall`].
    pub(super) fn wall_read(&mut self, now: At, room: Option<u64>, kept_cache: u64) {
        self.outgrown.wall.read(now, room);
        self.outgrown.kept_cache = kept_cache;
    }

    /// Takes in an input of bounding running sandboxes.
    pub(super) fn outgrowth_input(&mut self, now: At, input: crate::Input) {
        match input {
            crate::Input::MemoryUse {
                sandbox,
                compressed,
                swapped,
                stall,
                high,
                bringing_down,
                incompressible,
            } => self.memory_use(
                sandbox,
                Paging {
                    compressed,
                    swapped,
                    stall,
                    bringing_down,
                    incompressible,
                    high,
                    ..Paging::default()
                },
            ),
            crate::Input::Shrunk {
                sandbox,
                request,
                freed,
                spent,
            } => self.shrunk(now, sandbox, request, freed, spent),
            crate::Input::ShrinkFailed { sandbox, request } => {
                self.shrink_failed(now, sandbox, request);
            }
            _ => {}
        }
    }

    /// Takes in [`crate::Input::MemoryUse`] of `id`: what `read` says of
    /// it.
    fn memory_use(&mut self, id: SandboxId, read: Paging) {
        let Some(slot) = self.sandboxes.get_mut(&id) else {
            return;
        };
        if slot.state.level != Level::Running {
            return;
        }
        slot.paging.compressed = read.compressed;
        slot.paging.swapped = read.swapped;
        slot.paging.stall = read.stall;
        slot.paging.high = read.high;
        slot.paging.bringing_down = read.bringing_down;
        slot.paging.incompressible = read.incompressible;
        // Back within its request, its guest may be asked again.
        if slot.held_above_request() == 0 && slot.shrink == Shrink::Spent {
            slot.shrink = Shrink::Open;
        }
    }

    /// Takes in [`crate::Input::Shrunk`]: `id`'s guest answered `request`
    /// and freed `freed` bytes, and `spent` says whether it has nothing more
    /// it may end. An answer to any other request changes nothing.
    fn shrunk(&mut self, now: At, id: SandboxId, request: ShrinkRequest, freed: u64, spent: bool) {
        let rule = self.policy.memory.and_then(|memory| memory.outgrowth);
        if let Some(slot) = self.sandboxes.get_mut(&id)
            && matches!(slot.shrink, Shrink::Asked { request: asked, .. } if asked == request)
        {
            slot.shrink = if spent { Shrink::Spent } else { Shrink::Open };
            let coming = rule.filter(|rule| freed >= rule.least).map(|rule| {
                slot.paging.asked = None;
                Coming {
                    first: now,
                    due: now + rule.returns,
                }
            });
            self.outgrown.answered(now, coming);
        }
    }

    /// Takes in [`crate::Input::ShrinkFailed`]: `id`'s guest could not be
    /// asked, did not answer, or cannot be shrunk.
    fn shrink_failed(&mut self, now: At, id: SandboxId, request: ShrinkRequest) {
        if let Some(slot) = self.sandboxes.get_mut(&id)
            && matches!(slot.shrink, Shrink::Asked { request: asked, .. } if asked == request)
        {
            slot.shrink = Shrink::Spent;
            self.outgrown.answered(now, Some(Coming::nothing(now)));
        }
    }

    /// The levels of borrowed memory from the latest reading.
    #[must_use]
    pub fn memory_levels(&self) -> Option<MemoryLevels> {
        self.policy.memory?.outgrowth?;
        self.available_memory?;
        Some(self.outgrown.levels)
    }

    /// The levels of borrowed memory that leave `low_watermark` of host
    /// memory available with `available` available now and what is on its
    /// way back. A sandbox the host is putting to sleep is in that, not in
    /// what running sandboxes hold.
    fn levels(&self, now: At, available: u64, low_watermark: u64) -> MemoryLevels {
        let idle_rule = self.idle_rule();
        let (mut in_ram, mut base) = (0_u64, 0_u64);
        let (mut idle, mut busy) = (Vec::new(), Vec::new());
        for slot in self
            .sandboxes
            .values()
            .filter(|slot| slot.bounded() && slot.floor == Level::Running)
        {
            in_ram = in_ram.saturating_add(slot.in_ram());
            base = base.saturating_add(slot.in_ram().min(slot.size.request));
            let borrowed = slot.borrowed();
            if borrowed > 0 {
                if releasable(slot, now, idle_rule) {
                    idle.push(borrowed);
                } else {
                    busy.push(borrowed);
                }
            }
        }
        let relief = self
            .pending_relief
            .saturating_add(self.settled_relief)
            .saturating_add(self.spares.ending());
        // What they may hold uncompressed, with their compressed pages, so
        // that the low watermark stays available: holding one back moves
        // memory from what it holds to what is available, which leaves
        // `have` where it was, less what its compressed pages take.
        let have = in_ram.saturating_add(available).saturating_add(relief);
        let need = base.saturating_add(low_watermark);
        match have.checked_sub(need) {
            None => MemoryLevels {
                short: true,
                shortfall: need - have,
                relief,
                ..MemoryLevels::default()
            },
            Some(room) => {
                let in_use: u64 = busy.iter().sum();
                MemoryLevels {
                    busy: level(room, &mut busy),
                    idle: level(room.saturating_sub(in_use), &mut idle),
                    relief,
                    ..MemoryLevels::default()
                }
            }
        }
    }

    /// Sets the levels from a fresh reading, and asks every running VM
    /// whose bounds they change for its new ones; see the module.
    pub(super) fn bound_memory(&mut self, now: At, out: &mut Vec<Action>) {
        let (Some(memory), Some(available)) = (self.policy.memory, self.available_memory) else {
            return;
        };
        let Some(rule) = memory.outgrowth else {
            return;
        };
        if !std::mem::take(&mut self.outgrown.fresh) {
            return;
        }
        let idle_rule = self.idle_rule();
        let mut levels = self.levels(now, available, memory.low_watermark);
        if levels.short {
            self.outgrown.short_since.get_or_insert(now);
        } else {
            self.outgrown.short_since = None;
        }
        // The bounds leave the low watermark available only where the
        // kernel can hold each VM to its bound. One above it that did not
        // come down a step since the last reading, while less than that is
        // available, is one the kernel cannot hold, and costs the others.
        let pressed = available < memory.low_watermark;
        for (id, slot) in &mut self.sandboxes {
            if slot.state.level != Level::Running {
                // A VM starts and resumes with its request and no high.
                slot.bound = None;
                slot.paging.unheld_since = None;
                slot.paging.bringing_down = false;
                slot.paging.incompressible = false;
                slot.paging.lifted = false;
                slot.paging.before = 0;
                continue;
            }
            if !slot.bounded() {
                slot.paging.unheld_since = None;
                continue;
            }
            let resident = slot.resident_bytes();
            let came_down = slot.paging.before.saturating_sub(resident) >= rule.step;
            slot.paging.before = resident;
            if matches!(slot.shrink, Shrink::Asked { .. }) {
                // Its high is lifted for its guest to answer (see
                // `bound_outgrowth`): the first reading after the answer
                // bounds it again, and finds whether it still holds more
                // than its bound.
                continue;
            }
            let unheld = pressed
                && !came_down
                && slot
                    .bound
                    .and_then(|bound| bound.high)
                    .is_some_and(|high| resident > high.saturating_add(rule.step));
            if unheld {
                let since = *slot.paging.unheld_since.get_or_insert(now);
                if slot.paging.bringing_down && now < slot.paging.unheld_at(since, rule) {
                    levels.bringing_down += 1;
                } else {
                    levels.over_bound += 1;
                }
            } else {
                slot.paging.unheld_since = None;
            }
            let idle = releasable(slot, now, idle_rule);
            let level = if idle { levels.idle } else { levels.busy };
            let low = slot.size.request.saturating_add(slot.paging.compressed);
            let high = (slot.size.request.saturating_add(level) < slot.size.limit)
                .then(|| low.saturating_add(level));
            // Held back: it borrows, and would take more than its level
            // were its bound not there.
            if high.is_some()
                && slot.borrowed() > 0
                && slot.borrowed().saturating_add(rule.step) >= level
            {
                if idle {
                    levels.idle_held_back += 1;
                } else {
                    levels.held_back += 1;
                }
            }
            let wanted = Bound { low, high };
            if slot.rebound(wanted, rule.step) {
                slot.bound = Some(wanted);
                slot.paging.lifted = false;
                out.push(Action::Bound {
                    sandbox: *id,
                    low,
                    high,
                });
            }
        }
        self.outgrown.levels = levels;
    }

    /// Shrinks the guest of the sandbox in use that holds the most host
    /// memory above its request among those that cost the others, or ends
    /// its VM if it cannot be shrunk; see the module.
    pub(super) fn bound_outgrowth(&mut self, now: At, out: &mut Vec<Action>) {
        let Some(rule) = self.policy.memory.and_then(|memory| memory.outgrowth) else {
            return;
        };
        self.outgrown.decided = now;
        self.give_up_waiting(now, rule);
        let rush = self.rush(rule);
        if rush == Rush::Last && self.end_in_time(now, rule, out) {
            return;
        }
        if !self.may_act(now, rush, rule) {
            return;
        }
        let everyone = self.everyone_owes(now, rush, rule);
        let short = self
            .outgrown
            .short_since
            .is_some_and(|since| rush >= Rush::Soon || now.saturating_since(since) >= rule.hold);
        let unheld = |slot: &Sandbox| {
            let due = slot.paging.unheld_due(rule);
            due.is_some_and(|due| now >= due) || slot.pays_in(rush, rule.step)
        };
        let idle_rule = self.idle_rule();
        // While there is time to ask another guest, one that can give no
        // more has the whole wait before its VM is ended. Near the wall one
        // that answered lately and freed next to nothing would only answer
        // so again: its VM is ended once its time is up (`end_in_time`).
        let spares = rush == Rush::Soon && !self.settled(rule);
        let answered = |slot: &Sandbox| {
            let lately = |at| now.saturating_since(at) < rule.last_answer;
            rush == Rush::Last
                && slot.shrink == Shrink::Open
                && slot.paging.asked.is_some_and(lately)
        };
        // Only one that costs the others: the host is short, the kernel
        // cannot hold it to its bound, or near the wall everyone who borrows
        // does. An idle one goes to sleep instead.
        let Some((excess, id)) = self
            .sandboxes
            .iter()
            .filter(|(_, slot)| slot.outgrows() && !releasable(slot, now, idle_rule))
            .filter(|(_, slot)| short || everyone || unheld(slot))
            .filter(|(_, slot)| !spares || slot.shrink != Shrink::Spent)
            .filter(|(_, slot)| !answered(slot))
            .map(|(id, slot)| (slot.held_above_request(), *id))
            .max()
        else {
            return;
        };
        if self.drop_kept_cache(now, id, rule, out) {
            return;
        }
        let Some(slot) = self.sandboxes.get(&id) else {
            return;
        };
        // What the host is short of, or what it holds above its bound,
        // which the kernel could not take, and in a rush what the others
        // take until the next guest can have given anything back: not all it
        // borrowed if that is more, so its guest ends no more than it must.
        let cause = self.cause(slot, short);
        let wanted = match cause {
            ShrinkCause::Short { shortfall, .. } => shortfall,
            ShrinkCause::OverBound { over, .. } => over,
        };
        let wanted = if rush == Rush::None {
            wanted
        } else {
            wanted.saturating_add(self.outgrown.wall.goes(rule.settle))
        };
        let Some(slot) = self.sandboxes.get_mut(&id) else {
            return;
        };
        let too_late = rush == Rush::Last
            && excess >= rule.least
            && !self.outgrown.wall.lasts(rule.too_late, 0);
        if slot.shrink == Shrink::Spent || too_late {
            // Ending a VM barely above its request frees its request too:
            // that is the host's to keep, not this sandbox's to lose.
            if excess < rule.least {
                return;
            }
            self.end(now, id, rule, cause, out);
        } else {
            let request = ShrinkRequest(self.outgrown.next_request);
            self.outgrown.next_request += 1;
            // In a rush what it is lifted by is room the others have not.
            let lift = if rush == Rush::None {
                rule.least
            } else {
                rule.step.min(self.outgrown.wall.room() / 4)
            };
            slot.lift(id, lift, out);
            slot.paging.asked = Some(now);
            slot.shrink = Shrink::Asked {
                request,
                since: now,
            };
            out.push(Action::Shrink {
                sandbox: id,
                free: wanted.max(rule.least).min(excess),
                keep: slot.size.request,
                request,
                cause,
            });
            self.outgrown.acted = Some(now);
        }
    }

    /// Whether with hardly any room left everyone who borrows costs the
    /// others, not only those far above their bound: the host is short with
    /// everyone held to their request, or below its low watermark with
    /// nobody a step above. The bounds share what it lacks among all who
    /// borrow, so many that hold about the same are each hardly above
    /// theirs, however much they hold together.
    fn everyone_owes(&self, now: At, rush: Rush, rule: Outgrowth) -> bool {
        let low = self.policy.memory.map_or(0, |memory| memory.low_watermark);
        let idle_rule = self.idle_rule();
        rush == Rush::Last
            && (self.outgrown.levels.short
                || self.available_memory.is_some_and(|left| left < low)
                    && !self.sandboxes.values().any(|slot| {
                        slot.owes(false, rush, rule.step) && !releasable(slot, now, idle_rule)
                    }))
    }

    /// Why `slot` is shrunk or ended: the host is `short`, or for what it
    /// holds above its bound.
    fn cause(&self, slot: &Sandbox, short: bool) -> ShrinkCause {
        let available = self.available_memory.unwrap_or(0);
        if short {
            ShrinkCause::Short {
                shortfall: self.outgrown.levels.shortfall,
                available,
            }
        } else {
            slot.over_bound(available)
        }
    }

    /// Has the VM of `id` ended for `cause`.
    fn end(
        &mut self,
        now: At,
        id: SandboxId,
        rule: Outgrowth,
        cause: ShrinkCause,
        out: &mut Vec<Action>,
    ) {
        if let Some(slot) = self.sandboxes.get_mut(&id) {
            slot.shrink = Shrink::Ending { since: now };
        }
        self.outgrown.acted = Some(now);
        self.outgrown.coming = Some(Coming {
            first: now + rule.last_call,
            due: now + rule.comes_back,
        });
        out.push(Action::EndForMemory { sandbox: id, cause });
    }

    /// Whether a guest may be asked or a VM ended now: none is under way, and
    /// what the last one freed, or the last drop of cache, had time to reach
    /// the host and was read since. After a drop that is a reading of the
    /// wall alone where that is what hurries.
    ///
    /// Without a rush the next waits `settle` after the last. In one, only
    /// until what the last gives back is due, which is long before; and with
    /// hardly any room left no longer than that lasts, nor for a guest that
    /// holds no more than its bound any more, though it has not answered.
    fn may_act(&self, now: At, rush: Rush, rule: Outgrowth) -> bool {
        let last = rush == Rush::Last;
        let coming = last && self.coming_back();
        let everyone = self.everyone_owes(now, rush, rule);
        let under_way = self.sandboxes.values().any(|slot| match slot.shrink {
            Shrink::Asked { .. } => !last || slot.owes(everyone, rush, rule.step),
            Shrink::Ending { .. } => !last || coming,
            Shrink::Open | Shrink::Spent => false,
        });
        let due = |read: At| {
            self.outgrown
                .coming
                .is_some_and(|coming| read >= coming.due)
        };
        let read = self.outgrown.read_at.is_some_and(|read| {
            let given = match rush {
                Rush::None => self.settled(rule),
                Rush::Soon => self.settled(rule) || due(read),
                Rush::Last => !coming,
            };
            given
                && self
                    .outgrown
                    .cache_dropped
                    .is_none_or(|at| read > at || rush != Rush::None)
        });
        let drops = if last { CACHE_DROPS_LAST } else { CACHE_DROPS };
        !under_way && read && !self.cache_dropping(drops)
    }

    /// Whether what the host holds was read long enough after the last
    /// shrink or end to show all that one did.
    fn settled(&self, rule: Outgrowth) -> bool {
        let acted = self.outgrown.acted;
        self.outgrown.read_at.is_some_and(|read| {
            acted.is_none_or(|acted| read.saturating_since(acted) >= rule.settle)
        })
    }

    /// Whether, with hardly any room left, what the last guest freed or the
    /// last VM ended gives back is still to be waited for: it is not due by
    /// the latest look at the wall, and the room lasts until it is. The
    /// first of a VM that ends is waited for either way: until then the
    /// room goes as if it had not been ended.
    fn coming_back(&self) -> bool {
        let wall = &self.outgrown.wall;
        self.outgrown.coming.is_some_and(|coming| {
            wall.read_at().is_none_or(|read| {
                read < coming.first
                    || read < coming.due && wall.lasts(coming.due.saturating_since(read), 0)
            })
        })
    }

    /// Counts a guest that has not answered in time as unable to shrink,
    /// and an end that never came as one to ask again.
    fn give_up_waiting(&mut self, now: At, rule: Outgrowth) {
        // A guest that does not answer in time cannot help, and an end
        // that never came is tried again. The agent gives a guest `answer`
        // and says when it gave none; this is for when it never says.
        for slot in self.sandboxes.values_mut() {
            if slot.shrink_due(rule).is_some_and(|due| now >= due) {
                slot.shrink = Shrink::Spent;
                self.outgrown.answered(now, Some(Coming::nothing(now)));
            }
        }
    }

    /// How little time is left before the wall, on a host below its low
    /// watermark: by the room left below the wall too, which is read more
    /// often than what is available.
    fn rush(&self, rule: Outgrowth) -> Rush {
        let pressed =
            self.policy
                .memory
                .zip(self.available_memory)
                .is_some_and(|(memory, available)| {
                    available.min(self.outgrown.wall.room()) < memory.low_watermark
                });
        if pressed {
            self.outgrown.wall.rush(rule)
        } else {
            Rush::None
        }
    }

    /// Whether page cache was dropped so lately that the room it makes may
    /// not show yet.
    fn cache_dropping(&self, given: std::time::Duration) -> bool {
        let read = self.outgrown.wall.read_at().or(self.outgrown.read_at);
        let dropped = self.outgrown.cache_dropped;
        dropped.is_some_and(|at| read.is_none_or(|read| read.saturating_since(at) < given))
    }

    /// Ends the VM whose guest was asked when a reading taken since shows
    /// that the wall comes before its memory would otherwise, or that hardly
    /// any room is left and its guest had its time to answer. Not one that
    /// did what it was asked: that one costs the others no more, or is
    /// chosen afresh, by what it holds, once what it freed is due. Only one
    /// at a time, the next once its memory has come back. Returns whether
    /// there is nothing more to do for now.
    fn end_in_time(&mut self, now: At, rule: Outgrowth, out: &mut Vec<Action>) -> bool {
        if self.coming_back() {
            return false;
        }
        let wall = &self.outgrown.wall;
        let short = self.outgrown.levels.short;
        let everyone = self.everyone_owes(now, Rush::Last, rule);
        let had_its_time = |asked: At| {
            let since = now.saturating_since(asked);
            wall.read_at().is_some_and(|read| read > asked)
                && since < rule.answer + rule.settle
                && (since >= rule.last_answer || !wall.lasts(rule.last_call, 0))
        };
        let Some((_, id, cause)) = self
            .sandboxes
            .iter()
            .filter(|(_, slot)| slot.paging.asked.is_some_and(had_its_time))
            .filter(|(_, slot)| slot.owes(everyone, Rush::Last, rule.step))
            .map(|(id, slot)| (slot.held_above_request(), *id, self.cause(slot, short)))
            .filter(|(excess, ..)| *excess >= rule.least)
            .max_by_key(|(excess, id, _)| (*excess, *id))
        else {
            return false;
        };
        let kept = self.outgrown.kept_cache;
        if self.cache_dropping(CACHE_DROPS_LAST)
            || wall.lasts(rule.last_call, kept) && self.drop_kept_cache(now, id, rule, out)
        {
            return true;
        }
        self.end(now, id, rule, cause, out);
        true
    }

    /// Asks for the page cache kept for sandboxes to be dropped in place of
    /// shrinking or ending `borrower`, if there is enough of it and it was
    /// not dropped lately. Returns whether it did: the next reading shows
    /// whether that was enough.
    fn drop_kept_cache(
        &mut self,
        now: At,
        borrower: SandboxId,
        rule: Outgrowth,
        out: &mut Vec<Action>,
    ) -> bool {
        let lately = self
            .outgrown
            .cache_dropped
            .is_some_and(|at| now.saturating_since(at) < rule.cache_rest);
        if lately || self.outgrown.kept_cache < rule.least {
            return false;
        }
        self.outgrown.cache_dropped = Some(now);
        out.push(Action::DropKeptCache { borrower });
        true
    }

    /// The next moment bounding running sandboxes can change without new
    /// input.
    pub(super) fn outgrowth_deadline(&self) -> Option<At> {
        let rule = self.policy.memory?.outgrowth?;
        let slots = self.sandboxes.values();
        let answers = slots.clone().filter_map(|slot| slot.shrink_due(rule));
        let unheld = slots.filter_map(|slot| slot.paging.unheld_due(rule));
        let short = self.outgrown.short_since.map(|since| since + rule.hold);
        answers
            .chain(unheld)
            .chain(short)
            .filter(|due| *due > self.outgrown.decided)
            .min()
    }
}

/// Whether `wanted` differs from `current` enough to write.
fn moved(current: Bound, wanted: Bound, step: u64) -> bool {
    let far = |a: u64, b: u64| a.abs_diff(b) >= step;
    far(current.low, wanted.low)
        || match (current.high, wanted.high) {
            (Some(current), Some(wanted)) => far(current, wanted),
            (None, None) => false,
            _ => true,
        }
}

#[cfg(test)]
mod tests {
    use super::level;

    #[test]
    fn a_level_holds_the_largest_borrowers_back_first() {
        // 1, 3 and 6 borrowed, 7 of room: the smallest keeps its 1, the
        // other two 3 each.
        assert_eq!(level(7, &mut [6, 1, 3]), 3);
        // Room for exactly the two smaller ones and a part of the largest.
        assert_eq!(level(9, &mut [6, 1, 3]), 5);
        assert_eq!(level(0, &mut [6, 1, 3]), 0);
    }

    #[test]
    fn a_level_with_room_to_spare_lets_the_largest_grow_by_it() {
        assert_eq!(level(12, &mut [6, 1, 3]), 8);
        assert_eq!(level(10, &mut [6, 1, 3]), 6);
        assert_eq!(level(5, &mut []), 5);
    }
}
