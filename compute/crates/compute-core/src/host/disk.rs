//! Whether the host's local disk can take everything its sandboxes may
//! still write: the next save of every VM whose state is not saved yet,
//! what the disks of awake VMs may grow by, and what wakes from object
//! storage still write locally; and the relief that makes room for it;
//! see [`crate::DiskPolicy`].
//!
//! Disk relief frees what the host can lose without losing anything: the
//! local copies of idle sandboxes whose state object storage holds, and
//! what the host keeps only to go faster, such as templates and cached
//! images ([`crate::Input::Cache`]). What it frees, as the host agent
//! measures it, counts as room for a create, an adopt or a wake, as instant
//! memory relief does (ADR 30): one that fits only with it books its room,
//! relief frees what it needs, least recently used first across every
//! kind, and the readings after decide it.
//!
//! So does the room a running checkpoint books besides its sandbox's own
//! (see [`Sandbox::checkpoint_need`]): when copies and caches do not cover
//! what is short, checkpoints give way, the newest first, which lost the
//! least work. One that gave way is due still and starts again once its
//! room is free. Only one that starves, overdue by as long as it may take
//! to come due at all ([`Sandbox::starves`]), keeps room: its own, one
//! sandbox at a time, and from new sandboxes alone, which another host can
//! take; a wake still has it give way ([`Host::kept_checkpoint`]). Only
//! after three intervals without a new copy does it keep that room from
//! wakes too ([`Host::held_checkpoint`]).

use core::fmt;

use super::{Action, Input, Size};
use super::{CreateRoom, Host};
use crate::ids::{CacheId, OpId, SandboxId};
use crate::level::{Level, Step};
use crate::policy::SleepPolicy;
use crate::sandbox::{GaveWay, InFlight, Sandbox};
use crate::time::At;

/// Inodes one save may create at most: a generation's few files, its
/// staging directory and the VM's own state files.
const SAVE_INODES: u64 = 16;

/// What a host can run short of for a wake.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Resource {
    /// Memory, in bytes; see [`crate::Admission`].
    Memory,
    /// Local disk for saves, in bytes; see [`crate::DiskPolicy`].
    Disk,
    /// Local disk, in bytes, for a wake that would fit but for the room
    /// kept for a checkpoint too late to give way to wakes; see
    /// [`crate::DiskPolicy`].
    LateCheckpoint,
    /// Local disk inodes for saves.
    Inodes,
    /// Processor time, in millicores; see [`crate::HostPolicy::cpu_budget`].
    Cpu,
}

impl fmt::Display for Resource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Memory => "memory",
            Self::Disk => "disk",
            Self::LateCheckpoint => "disk kept for a late checkpoint",
            Self::Inodes => "disk inodes",
            Self::Cpu => "processor time",
        })
    }
}

/// An amount of local disk.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DiskSpace {
    /// Bytes.
    pub bytes: u64,
    /// Inodes.
    pub inodes: u64,
}

impl DiskSpace {
    /// What one save that writes at most `bytes` books: those bytes and
    /// the inodes of one save's files.
    #[must_use]
    pub const fn save(bytes: u64) -> Self {
        Self {
            bytes,
            inodes: SAVE_INODES,
        }
    }

    /// Both together.
    #[must_use]
    pub const fn add(self, other: Self) -> Self {
        Self {
            bytes: self.bytes.saturating_add(other.bytes),
            inodes: self.inodes.saturating_add(other.inodes),
        }
    }

    /// Whether it is no space at all.
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.bytes == 0 && self.inodes == 0
    }

    pub(super) fn saturating_sub(self, other: Self) -> Self {
        Self {
            bytes: self.bytes.saturating_sub(other.bytes),
            inodes: self.inodes.saturating_sub(other.inodes),
        }
    }

    /// The larger of each part.
    pub(super) fn max(self, other: Self) -> Self {
        Self {
            bytes: self.bytes.max(other.bytes),
            inodes: self.inodes.max(other.inodes),
        }
    }

    pub(super) fn bytes(bytes: u64) -> Self {
        Self { bytes, inodes: 0 }
    }
}

/// How much of the host's local disk saves have booked; see
/// [`Host::disk`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DiskCapacity {
    /// What the disk had available at the last reading.
    pub available: DiskSpace,
    /// What sandboxes may still write at most: the next saves of VMs not
    /// saved yet, the growth of awake VMs' disks and the local copies
    /// wakes from object storage still write, and what spare VMs may
    /// still write; with what any of them wrote since the last reading.
    pub booked: DiskSpace,
    /// What is never booked; see [`crate::DiskPolicy::reserve`].
    pub reserve: DiskSpace,
}

impl DiskCapacity {
    /// What more wakes may still book.
    #[must_use]
    pub fn free(&self) -> DiskSpace {
        self.available
            .saturating_sub(self.booked)
            .saturating_sub(self.reserve)
    }
}

/// Disk left for more bookings in one decision, negative when overdrawn.
#[derive(Clone, Copy, Debug)]
pub(super) struct DiskRoom {
    bytes: i128,
    inodes: i128,
}

/// A wake the disk cannot book.
#[derive(Clone, Copy, Debug)]
pub(super) struct Short {
    pub resource: Resource,
    pub needed: u64,
    pub free: u64,
}

impl DiskRoom {
    /// Books `need` if it fits, otherwise says what is short.
    pub(super) fn take(&mut self, need: DiskSpace) -> Result<(), Short> {
        let short = |resource, needed: u64, room: i128| Short {
            resource,
            needed,
            free: u64::try_from(room).unwrap_or(0),
        };
        if i128::from(need.bytes) > self.bytes {
            return Err(short(Resource::Disk, need.bytes, self.bytes));
        }
        if i128::from(need.inodes) > self.inodes {
            return Err(short(Resource::Inodes, need.inodes, self.inodes));
        }
        self.bytes -= i128::from(need.bytes);
        self.inodes -= i128::from(need.inodes);
        Ok(())
    }

    /// Gives back what [`Self::take`] booked.
    pub(super) fn give_back(&mut self, need: DiskSpace) {
        self.bytes += i128::from(need.bytes);
        self.inodes += i128::from(need.inodes);
    }

    /// Books `need` whether it fits or not, for a wake that waits for the
    /// next reading: later ones in the same decision are charged it.
    pub(super) fn charge(&mut self, need: DiskSpace) {
        self.bytes -= i128::from(need.bytes);
        self.inodes -= i128::from(need.inodes);
    }

    /// Whether `need`, which does not fit, would fit if `unread`, what
    /// bookings that ended since the last reading stood for, had written
    /// nothing.
    pub(super) fn may_take(&self, need: DiskSpace, unread: DiskSpace) -> bool {
        i128::from(need.bytes) <= self.bytes + i128::from(unread.bytes)
            && i128::from(need.inodes) <= self.inodes + i128::from(unread.inodes)
    }

    /// Books `need` if it fits now, or charges it (see [`Self::charge`])
    /// if it would fit once `relief` is in: what readings may show free
    /// and disk relief frees. Returns whether it did either.
    pub(super) fn book(&mut self, need: DiskSpace, relief: DiskSpace) -> bool {
        if self.take(need).is_ok() {
            return true;
        }
        let fits = self.may_take(need, relief);
        if fits {
            self.charge(need);
        }
        fits
    }

    /// What is missing for `need` to fit.
    fn shortfall(&self, need: DiskSpace) -> DiskSpace {
        let missing = |need: u64, room: i128| u64::try_from(i128::from(need) - room).unwrap_or(0);
        DiskSpace {
            bytes: missing(need.bytes, self.bytes),
            inodes: missing(need.inodes, self.inodes),
        }
    }
}

/// What asks for local disk, which decides what gives way for it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Asker {
    /// A new sandbox, with the image it is copied from: another host can
    /// take it, so it leaves the room a starving checkpoint keeps.
    Create,
    /// A wake, or anything else only this host can do now: every
    /// checkpoint gives way for it but one held from wakes.
    Wake,
}

/// Local disk that work waits for; see [`crate::Input::Wants`].
#[derive(Clone, Copy, Debug)]
pub(super) struct Want {
    pub(super) disk: DiskSpace,
    pub(super) create: bool,
}

/// A running checkpoint that can give way.
#[derive(Clone, Copy, Debug)]
struct Yielding {
    /// Its step: a later one started later.
    op: OpId,
    sandbox: SandboxId,
    /// What its end frees.
    frees: DiskSpace,
}

/// Something the host keeps on local disk only to go faster; see
/// [`crate::Input::Cache`].
#[derive(Clone, Copy, Debug)]
pub(super) struct Cache {
    /// What removing it frees at least.
    disk: DiskSpace,
    /// When it was last used.
    last_used: At,
    /// Asked to be removed for disk relief.
    removing: bool,
    /// Whether [`Action::RemoveCache`] went out for it.
    sent: bool,
}

impl Sandbox {
    /// Whether its VM holds memory no copy has yet, or it is waking into
    /// one.
    pub(super) fn unsaved(&self) -> bool {
        self.reserves() || (self.state.level.has_process() && !self.state.memory_saved)
    }

    /// Whether it books disk for its next save: it is [`Self::unsaved`],
    /// and the host may save it without being asked (see
    /// [`crate::SleepPolicy::saves`]), a save of it is asked for or one
    /// runs. One the host never saves so books its save from the request
    /// on, which the host refuses unless it fits ([`Host::save_room`]), so
    /// its VM is never paused for a save the disk cannot take. One whose
    /// process ends unsaved ([`Self::ends_unsaved`]) has no save to book;
    /// one whose rules would end it so, but whose guest left writes in its
    /// memory ([`crate::Input::Unsynced`]), books the save it gets instead.
    pub(super) fn books_save(&self) -> bool {
        let asked = self.requested.max(self.floor) >= Level::Saved && !self.ends_unsaved();
        let saving = self
            .in_flight
            .is_some_and(|flight| flight.step == Step::Save);
        let unsynced = self.unsynced && self.policy().ends_unsaved();
        self.unsaved() && (self.policy().saves() || asked || saving || unsynced)
    }

    /// What its next save may need at most.
    pub(super) fn save_space(&self) -> DiskSpace {
        DiskSpace::save(self.size.save)
    }

    /// A restore clears `memory_saved` as soon as the guest runs. Its pager
    /// still owns the full image booking until the fill ends, even if the
    /// agent found that fill after a restart.
    pub(super) fn fetch_space(&self) -> DiskSpace {
        let memory = self.state.memory_saved || self.local_disk.hydrating;
        DiskSpace::save(self.size.for_fetch(memory).fetch)
    }

    /// What it books on local disk now: its next save while its VM holds
    /// state no copy has; what its disk may grow by while it is awake or
    /// waking or being fetched; and what a wake from object storage still
    /// writes besides that disk, from its admission, across
    /// any retry, until its copy is whole.
    ///
    /// While a checkpoint runs, a clone of its disk shares every block the
    /// disk held alone, so any guest write may take a new one. While a
    /// pause runs, its guest first trims its disk and may take what that
    /// frees again before it pauses, and its disk is not read meanwhile.
    /// Either way its disk may grow by its whole bound until the step ends
    /// and a reading shows what it took.
    pub(super) fn disk_booking(&self) -> DiskSpace {
        let whole_disk = self
            .in_flight
            .is_some_and(|flight| matches!(flight.step, Step::Checkpoint | Step::Pause));
        self.booking(whole_disk)
    }

    /// What a checkpoint or a pause of it books besides what it already
    /// does: the rest of its disk's bound, which its disk may grow by while
    /// the step runs; see [`Self::disk_booking`].
    pub(super) fn checkpoint_need(&self) -> DiskSpace {
        self.booking(true).saturating_sub(self.booking(false))
    }

    /// What ending its running checkpoint frees: what it books besides,
    /// and what the clone holds alone by now, as far as told (see
    /// [`crate::Input::LocalCopy`]). `None` without one.
    fn checkpoint_frees(&self) -> Option<DiskSpace> {
        self.in_flight
            .filter(|flight| flight.step == Step::Checkpoint)
            .map(|_| self.checkpoint_need().add(self.local_disk.copy))
    }

    /// [`Self::disk_booking`], with a step that books the whole disk
    /// running or not.
    fn booking(&self, whole_disk: bool) -> DiskSpace {
        let mut booked = DiskSpace::default();
        if self.books_save() {
            booked = booked.add(self.save_space());
        }
        if self.reserves() {
            booked = booked.add(DiskSpace::bytes(self.disk_headroom(whole_disk)));
        }
        if self.local_disk.hydrating || (self.reserves() && self.state.level == Level::Remote) {
            booked = booked.add(self.fetch_space());
        }
        booked
    }

    /// A remote wake replaces the disk file, so an earlier local file's
    /// measurement says nothing about its headroom. Fetching and guest
    /// writes share this one bound, never two disk reservations.
    fn disk_headroom(&self, whole_disk: bool) -> u64 {
        if whole_disk || self.state.level == Level::Remote {
            self.local_disk.growth.max(self.size.disk)
        } else {
            self.local_disk.growth
        }
    }

    /// What a wake of it books besides what it already does: its next
    /// save if the host may save it unasked, its disk's growth, and from
    /// object storage its local copy.
    pub(super) fn disk_need(&self) -> DiskSpace {
        let mut awake = DiskSpace::bytes(self.disk_headroom(false));
        if self.policy().saves() {
            awake = awake.add(self.save_space());
        }
        if self.local_disk.hydrating || self.state.level == Level::Remote {
            awake = awake.add(self.fetch_space());
        }
        awake.saturating_sub(self.disk_booking())
    }
}

impl Host {
    /// How much of the host's local disk is booked, or `None` without a
    /// disk policy or a reading: what sandboxes may still write (see
    /// [`DiskCapacity::booked`]), and what spare VMs may, such as a
    /// template build its snapshot. What any booking that ended since that
    /// reading stood for stays booked until the next one, which shows what
    /// was written. Work waiting for disk relief books what it waits for
    /// (see [`crate::Input::Wants`]).
    #[must_use]
    pub fn disk(&self) -> Option<DiskCapacity> {
        let policy = self.policy.disk?;
        let available = self.disk?;
        let booked = self
            .sandboxes
            .values()
            .fold(self.disk_spent.add(self.spares.disk()), |sum, slot| {
                sum.add(slot.disk_booking())
            });
        let booked = self
            .writes
            .values()
            .chain(self.removed_disk.values())
            .chain(self.wants.values().map(|want| &want.disk))
            .fold(booked, |sum, disk| sum.add(*disk));
        let booked = self
            .creating
            .values()
            .fold(booked, |sum, first| sum.add(first.disk()));
        Some(DiskCapacity {
            available,
            booked,
            reserve: DiskSpace {
                bytes: policy.reserve,
                inodes: policy.reserve_inodes,
            },
        })
    }

    /// Brings `id`'s disk booking up to date. What it no longer books
    /// stays counted until the next reading, which shows what was written
    /// meanwhile. A wake from object storage whose sandbox has nothing
    /// local left, nor a step that could write it, writes no more.
    pub(super) fn rebook_disk(&mut self, id: SandboxId) {
        let Some(slot) = self.sandboxes.get_mut(&id) else {
            return;
        };
        if slot.local_disk.hydrating
            && slot.state.level == Level::Remote
            && slot.in_flight.is_none()
        {
            slot.local_disk.hydrating = false;
        }
        let booked = slot.disk_booking();
        self.disk_spent = self
            .disk_spent
            .add(slot.local_disk.booked.saturating_sub(booked));
        slot.local_disk.booked = booked;
    }

    /// Takes in [`crate::Input::DiskGrowth`]: what `id`'s disk may still
    /// grow by. A smaller number than before stands for what the disk
    /// grew by, which only a reading taken after it shows: it stays
    /// booked until then, and a reading later in the same batch ends that
    /// at once.
    pub(super) fn disk_growth(&mut self, id: SandboxId, bytes: u64) {
        if let Some(slot) = self.sandboxes.get_mut(&id) {
            slot.local_disk.growth = bytes;
            self.mark(id);
        }
        self.rebook_disk(id);
    }

    /// Takes in [`crate::Input::DiskBound`]: `id`'s whole disk may take
    /// `bytes` from now on, and what it may still grow by changes by as
    /// much as that bound did. Less than it booked stays booked until the
    /// next reading, as for [`Self::disk_growth`].
    pub(super) fn disk_bound(&mut self, id: SandboxId, bytes: u64) {
        if let Some(slot) = self.sandboxes.get_mut(&id) {
            let growth = slot.local_disk.growth;
            slot.local_disk.growth = if bytes >= slot.size.disk {
                growth.saturating_add(bytes - slot.size.disk)
            } else {
                growth.saturating_sub(slot.size.disk - bytes)
            };
            slot.size.disk = bytes;
            self.mark(id);
        }
        self.rebook_disk(id);
    }

    /// Takes in [`crate::Input::Hydrating`]. What a finished wake no
    /// longer books is rebooked at once, as for [`Self::disk_growth`], so
    /// a reading later in the same batch, which shows what it wrote, ends
    /// it.
    pub(super) fn hydrating(&mut self, id: SandboxId, hydrating: bool) {
        if let Some(slot) = self.sandboxes.get_mut(&id) {
            slot.local_disk.hydrating = hydrating;
            self.mark(id);
        }
        self.rebook_disk(id);
    }

    /// Takes in [`crate::Input::Disk`]: it shows everything written so
    /// far, so nothing that ended before it stays booked.
    pub(super) fn disk_read(&mut self, available: DiskSpace) {
        self.disk = Some(available);
        self.disk_fresh = true;
        self.disk_spent = DiskSpace::default();
        self.disk_freed = DiskSpace::default();
    }

    /// Takes in [`crate::Input::Writes`].
    pub(super) fn writes(&mut self, key: SandboxId, disk: DiskSpace) {
        let before = if disk == DiskSpace::default() {
            self.writes.remove(&key)
        } else {
            self.writes.insert(key, disk)
        };
        self.disk_spent = self
            .disk_spent
            .add(before.unwrap_or_default().saturating_sub(disk));
    }

    /// Keeps `disk`, what the removed sandbox or spare VM `id` booked,
    /// booked until the host agent reports it ended (see
    /// [`Self::removal_ended`]): until then its VM, or a step still running
    /// for it, may write, and no reading can show what they will.
    pub(super) fn book_removed(&mut self, id: SandboxId, disk: DiskSpace) {
        if disk != DiskSpace::default() {
            let booked = self.removed_disk.entry(id).or_default();
            *booked = booked.add(disk);
        }
    }

    /// The removed `id` has ended: nothing of it writes any more, and what
    /// it booked stays counted only until the next reading, which shows
    /// what it wrote.
    pub(super) fn removal_ended(&mut self, id: SandboxId) {
        if let Some(disk) = self.removed_disk.remove(&id) {
            self.disk_spent = self.disk_spent.add(disk);
        }
    }

    /// What is short, if anything, for work that may write `disk` to
    /// local disk: the resource, what it needs and what is free. Nothing
    /// fits before the first reading; everything does without a disk
    /// policy.
    #[must_use]
    pub fn disk_shortage(&self, disk: DiskSpace) -> Option<(Resource, u64, u64)> {
        let mut room = self.disk_room()?;
        room.take(disk)
            .err()
            .map(|short| (short.resource, short.needed, short.free))
    }

    /// Whether work that may write `disk`, which does not fit now (see
    /// [`Self::disk_shortage`]), may fit once the next reading is in: what
    /// a booking that ended since the last reading stood for stays booked
    /// until a reading shows what was written, and `disk` is short by no
    /// more than that. Such work waits for the next reading, which
    /// decides it, rather than being refused for room that is perhaps
    /// there; work short by more is short whatever that reading shows.
    #[must_use]
    pub fn disk_awaits_reading(&self, disk: DiskSpace) -> bool {
        self.disk_room()
            .is_some_and(|room| room.may_take(disk, self.disk_spent))
    }

    /// What wakes may still book in one decision: nothing before the first
    /// reading.
    pub(super) fn disk_room(&self) -> Option<DiskRoom> {
        self.policy.disk?;
        let Some(disk) = self.disk() else {
            return Some(DiskRoom {
                bytes: 0,
                inodes: 0,
            });
        };
        let room = |available: u64, booked: u64, reserve: u64| {
            i128::from(available) - i128::from(booked) - i128::from(reserve)
        };
        Some(DiskRoom {
            bytes: room(disk.available.bytes, disk.booked.bytes, disk.reserve.bytes),
            inodes: room(
                disk.available.inodes,
                disk.booked.inodes,
                disk.reserve.inodes,
            ),
        })
    }

    /// [`Self::disk_room`] without the room held from wakes, if any, and
    /// that room (see [`Self::held_checkpoint`]): what wakes may book.
    pub(super) fn wakes_room(&self, now: At) -> Option<(DiskRoom, DiskSpace)> {
        let mut room = self.disk_room()?;
        let held = self
            .held_checkpoint(now)
            // One that runs books its room itself.
            .filter(|slot| slot.in_flight.is_none_or(InFlight::yields))
            .map(Sandbox::checkpoint_need)
            .unwrap_or_default();
        room.charge(held);
        Some((room, held))
    }

    /// `short`, what a wake that needs `need` lacks in `room` with `relief`
    /// to come, put down to the checkpoint held from wakes if the wake
    /// would fit with what that one takes, `held` (see
    /// [`Self::held_from_wakes`]).
    pub(super) fn blamed(
        short: Short,
        room: &DiskRoom,
        need: DiskSpace,
        relief: DiskSpace,
        held: DiskSpace,
    ) -> Short {
        if short.resource == Resource::Disk
            && !held.is_empty()
            && room.may_take(need, relief.add(held))
        {
            return Short {
                resource: Resource::LateCheckpoint,
                ..short
            };
        }
        short
    }

    /// Takes in [`Input::Unsynced`]: `sandbox`'s paused VM may hold writes
    /// in its memory alone, so it books the save it gets before its VM ends
    /// (see [`Sandbox::books_save`]).
    pub(super) fn unsynced(&mut self, sandbox: SandboxId) {
        if let Some(slot) = self.sandboxes.get_mut(&sandbox)
            && matches!(slot.state.level, Level::Paused | Level::Compressed)
        {
            slot.unsynced = true;
            self.mark(sandbox);
        }
    }

    /// Whether a save asked of `sandbox`, an [`crate::Input::Sleep`] to
    /// [`Level::Saved`] or deeper with its programs, can be booked on local
    /// disk now. One the
    /// host never saves unasked books its next save only from such a
    /// request on ([`Sandbox::books_save`]), so the host agent refuses a
    /// request this finds short at once rather than pause its VM for a
    /// save that would wait for room, as a hand-off would. Fits for a
    /// sandbox that books its save already or has nothing to save, and on
    /// a host that books no disk; and without `keep`, for one whose process
    /// ends unsaved, which the request then does not save either. Short by
    /// no more than what bookings that
    /// ended since the last reading stood for, it awaits the next reading
    /// (see [`Self::disk_awaits_reading`]), which decides it, as a create
    /// does; before the first reading, it awaits that one.
    #[must_use]
    pub fn save_room(&self, sandbox: SandboxId, keep: bool) -> CreateRoom {
        let Some(slot) = self.sandboxes.get(&sandbox) else {
            return CreateRoom::Fits;
        };
        if !slot.unsaved() || slot.books_save() || slot.cannot_save() {
            return CreateRoom::Fits;
        }
        if !keep && slot.policy().ends_unsaved() && !slot.unsynced {
            return CreateRoom::Fits;
        }
        let Some(mut room) = self.disk_room() else {
            return CreateRoom::Fits;
        };
        let save = slot.save_space();
        if self.disk.is_none() {
            return CreateRoom::AwaitsReading(Resource::Disk, save.bytes, 0);
        }
        match room.take(save) {
            Ok(()) => CreateRoom::Fits,
            Err(short) if room.may_take(save, self.disk_spent) => {
                CreateRoom::AwaitsReading(short.resource, short.needed, short.free)
            }
            Err(short) => CreateRoom::Short(short.resource, short.needed, short.free),
        }
    }

    /// What the first wake of a new sandbox of `size` that sleeps by
    /// `policy`, from object storage with `remote`, books on local disk, as
    /// [`Self::create_room`] counts it: for the host agent to book with
    /// [`crate::Input::Wants`] while a create waits for disk relief.
    #[must_use]
    pub fn first_wake_disk(size: Size, policy: SleepPolicy, remote: bool) -> DiskSpace {
        super::admission::FirstWake::new(size, policy, remote, At::ZERO).disk()
    }

    /// Whether work named `key` that may write `disk` to local disk, such
    /// as a disk made longer where it is, fits next to every wake
    /// already queued, as [`Self::create_room`] decides for a create: what
    /// `key` waits for already ([`crate::Input::Wants`]) counts as free for
    /// it. Fits on a host that books no disk.
    #[must_use]
    pub fn disk_room_for(&self, now: At, key: SandboxId, disk: DiskSpace) -> CreateRoom {
        let Some((mut room, relief)) = self.queued_disk_room(now, Asker::Wake) else {
            return CreateRoom::Fits;
        };
        if let Some(wanted) = self.wants.get(&key) {
            room.give_back(wanted.disk);
        }
        match room.take(disk) {
            Ok(()) => CreateRoom::Fits,
            Err(short) if room.may_take(disk, relief) => {
                CreateRoom::AwaitsReading(short.resource, short.needed, short.free)
            }
            Err(short) => CreateRoom::Short(short.resource, short.needed, short.free),
        }
    }

    /// What wakes may still book in one decision once every wake already
    /// queued for memory has booked its disk, each that fits now or once
    /// relief is in, with that relief: what bookings that ended since the
    /// last reading stood for, and what disk relief frees ([`Self::disk_relief`]).
    /// A queued wake short even so is refused, so it takes nothing. For a
    /// create, without the room a starving checkpoint keeps (see
    /// [`Self::kept_checkpoint`]). `None` without a disk policy.
    pub(super) fn queued_disk_room(&self, now: At, asker: Asker) -> Option<(DiskRoom, DiskSpace)> {
        let (mut room, _) = self.wakes_room(now)?;
        let relief = self.disk_spent.add(self.disk_relief(now, Asker::Wake));
        for slot in self.queued_wakes() {
            room.book(slot.disk_need(), relief);
        }
        if asker == Asker::Wake {
            return Some((room, relief));
        }
        if let Some(slot) = self
            .kept_checkpoint(now)
            .and_then(|kept| self.sandboxes.get(&kept))
            // One held from wakes is left out already, and one that runs
            // books its room itself.
            .filter(|slot| !slot.holds_from_wakes(now))
            .filter(|slot| slot.in_flight.is_none_or(InFlight::yields))
        {
            room.charge(slot.checkpoint_need());
        }
        Some((room, self.disk_spent.add(self.disk_relief(now, asker))))
    }

    /// Bytes beyond [`DiskCapacity::free`] that a new sandbox could book
    /// now by disk relief, as [`Self::create_room`] counts it: what relief
    /// under way frees and what more it could, less what an overdrawn disk
    /// and the wakes already queued take of that first. What bookings that
    /// ended since the last reading stood for is not counted: only the
    /// next reading shows whether it is free. Zero without a disk policy.
    /// Placement counts it as free. What only the end of a checkpoint would
    /// free is not among it, since that loses work; see
    /// [`Self::checkpoint_disk`].
    #[must_use]
    pub fn reclaimable_disk(&self, now: At) -> u64 {
        self.beyond_free(now, self.disk_coming(now).add(self.unused_disk(now)))
    }

    /// Bytes beyond [`DiskCapacity::free`] and [`Self::reclaimable_disk`]
    /// that a new sandbox could book now by having running checkpoints give
    /// way. Placement sends one here for it only when no host has room
    /// without.
    #[must_use]
    pub fn checkpoint_disk(&self, now: At) -> u64 {
        self.beyond_free(now, self.disk_relief(now, Asker::Create))
            .saturating_sub(self.reclaimable_disk(now))
    }

    /// Bytes beyond [`DiskCapacity::free`] that a new sandbox could book
    /// now with `relief`.
    fn beyond_free(&self, now: At, relief: DiskSpace) -> u64 {
        let (Some((_, held)), Some((mut free, _)), Some((room, _))) = (
            self.wakes_room(now),
            self.queued_disk_room(now, Asker::Wake),
            self.queued_disk_room(now, Asker::Create),
        ) else {
            return 0;
        };
        // [`DiskCapacity::free`] counts what is held from wakes.
        free.give_back(held);
        let relief = i128::from(relief.bytes);
        u64::try_from((room.bytes + relief).max(0) - free.bytes.max(0)).unwrap_or(0)
    }

    /// What disk relief frees, losing at most a checkpoint's work: what
    /// relief under way frees (see [`Self::disk_coming`]) and what more it could.
    /// That is the local copies of idle sandboxes whose copy object
    /// storage holds (see [`gives_up_copy`]) as measured, the caches
    /// nothing uses, and what the running checkpoints that give way for
    /// `asker` book besides. A copy not measured, or only saved locally,
    /// counts for nothing.
    pub(super) fn disk_relief(&self, now: At, asker: Asker) -> DiskSpace {
        if self.policy.disk.is_none() {
            return DiskSpace::default();
        }
        let kept = match asker {
            Asker::Create => self.kept_checkpoint(now),
            Asker::Wake => self
                .kept_checkpoint(now)
                .filter(|id| self.holds_from_wakes(*id, now)),
        };
        self.yielding_checkpoints()
            .filter(|checkpoint| Some(checkpoint.sandbox) != kept)
            .fold(self.disk_coming(now), |sum, checkpoint| {
                sum.add(checkpoint.frees)
            })
            .add(self.unused_disk(now))
    }

    /// What the local copies of idle sandboxes and the caches that disk
    /// relief may still take hold.
    fn unused_disk(&self, now: At) -> DiskSpace {
        let rule = self.idle_rule();
        let copies = self
            .sandboxes
            .values()
            .filter(|slot| slot.state.level == Level::Archived && gives_up_copy(slot, now, rule))
            .fold(DiskSpace::default(), |sum, slot| {
                sum.add(slot.local_disk.copy)
            });
        self.caches
            .values()
            .filter(|cache| !cache.removing)
            .fold(copies, |sum, cache| sum.add(cache.disk))
    }

    /// The running checkpoints not told to end yet.
    fn yielding_checkpoints(&self) -> impl Iterator<Item = Yielding> + '_ {
        self.sandboxes.iter().filter_map(|(id, slot)| {
            let flight = slot.in_flight.filter(|flight| !flight.yields())?;
            Some(Yielding {
                op: flight.op,
                sandbox: *id,
                frees: slot.checkpoint_frees()?,
            })
        })
    }

    /// The sandbox whose checkpoint starves (see [`Sandbox::starves`]) and
    /// waits, runs or just gave way: the longest due of them, so one at a
    /// time. Its checkpoint's room is kept from new sandboxes until it is
    /// done. One whose checkpoint would not fit even were nothing else
    /// booked keeps nothing, since other work ending does not help it.
    pub(super) fn kept_checkpoint(&self, now: At) -> Option<SandboxId> {
        let disk = self.disk()?;
        let whole = disk
            .available
            .add(self.disk_spent)
            .add(self.disk_coming(now))
            .add(self.unused_disk(now))
            .saturating_sub(disk.reserve);
        self.sandboxes
            .iter()
            .filter(|(_, slot)| {
                let checkpoints = slot
                    .queued
                    .is_some_and(|(step, _)| step == Step::Checkpoint)
                    || slot.checkpoint_frees().is_some();
                checkpoints && slot.starves(now) && {
                    let alone = slot.booking(true);
                    alone.saturating_sub(whole).is_empty()
                }
            })
            .filter_map(|(id, slot)| Some((slot.checkpoint_due_by_rules()?, *id)))
            .min()
            .map(|(_, id)| id)
    }

    /// The sandbox [`Self::kept_checkpoint`] names, once it went three
    /// intervals without a new copy ([`Sandbox::holds_from_wakes`]): its
    /// checkpoint's room is kept from wakes too until it is done.
    fn held_checkpoint(&self, now: At) -> Option<&Sandbox> {
        self.kept_checkpoint(now)
            .and_then(|id| self.sandboxes.get(&id))
            .filter(|slot| slot.holds_from_wakes(now))
    }

    fn holds_from_wakes(&self, id: SandboxId, now: At) -> bool {
        self.sandboxes
            .get(&id)
            .is_some_and(|slot| slot.holds_from_wakes(now))
    }

    /// What wakes lack for the checkpoint held from them: the room kept
    /// for it, or while it runs, what its end would free. Nothing when
    /// none is.
    pub(super) fn held_from_wakes(&self, now: At) -> DiskSpace {
        self.held_checkpoint(now)
            .map(|slot| {
                if slot.in_flight.is_none_or(InFlight::yields) {
                    slot.checkpoint_need()
                } else {
                    slot.checkpoint_frees().unwrap_or_default()
                }
            })
            .unwrap_or_default()
    }

    /// Has running checkpoints give way for the wakes queued and the work
    /// that waits for disk relief, where what readings may yet show free,
    /// relief under way, idle copies and caches do not cover them: the
    /// newest first, which lost the least work, and as few as cover it. A
    /// queued wake that not even all of them would let in counts for
    /// nothing, since it is refused. The one that starves gives way last,
    /// and never for a create; one held from wakes never does. Returns
    /// whether any did.
    fn yield_checkpoints(&mut self, now: At) -> bool {
        let kept = self.kept_checkpoint(now);
        let mut running: Vec<Yielding> = self
            .yielding_checkpoints()
            .filter(|checkpoint| {
                Some(checkpoint.sandbox) != kept || !self.holds_from_wakes(checkpoint.sandbox, now)
            })
            .collect();
        if running.is_empty() {
            return false;
        }
        let Some((mut room, _)) = self.wakes_room(now) else {
            return false;
        };
        room.give_back(
            self.disk_spent
                .add(self.disk_coming(now))
                .add(self.unused_disk(now)),
        );
        let all = running
            .iter()
            .fold(DiskSpace::default(), |sum, checkpoint| {
                sum.add(checkpoint.frees)
            });
        let mut wakes = false;
        for slot in self.queued_wakes() {
            wakes |= room.book(slot.disk_need(), all);
        }
        let creates = self
            .wants
            .values()
            .filter(|want| want.create)
            .fold(DiskSpace::default(), |sum, want| sum.add(want.disk));
        wakes |= self.wants.values().any(|want| !want.create);
        if !wakes && creates.is_empty() {
            // Nothing waits: what a guest writes during a checkpoint is
            // still booked for it too, which is no reason to end it.
            return false;
        }
        let mut short = room.shortfall(DiskSpace::default());
        // What is short for the wakes alone.
        room.give_back(creates);
        let mut waking = if wakes {
            room.shortfall(DiskSpace::default())
        } else {
            DiskSpace::default()
        };
        running.sort_unstable_by_key(|checkpoint| {
            (
                Some(checkpoint.sandbox) == kept,
                core::cmp::Reverse(checkpoint.op),
            )
        });
        let mut changed = false;
        for checkpoint in running {
            let needed = if Some(checkpoint.sandbox) == kept {
                waking
            } else {
                short
            };
            if needed.is_empty() {
                continue;
            }
            let gave_way = if waking.is_empty() {
                GaveWay::Create
            } else {
                GaveWay::Wake
            };
            short = short.saturating_sub(checkpoint.frees);
            waking = waking.saturating_sub(checkpoint.frees);
            if let Some(slot) = self.sandboxes.get_mut(&checkpoint.sandbox) {
                slot.yield_checkpoint(gave_way);
                changed = true;
            }
            self.mark(checkpoint.sandbox);
        }
        changed
    }

    /// Ends a checkpoint that gives way for disk, whether its sandbox is
    /// used or not, and tells of one that is late.
    pub(super) fn settle_checkpoint(&mut self, id: SandboxId, now: At, out: &mut Vec<Action>) {
        let Some(slot) = self.sandboxes.get_mut(&id) else {
            return;
        };
        if let Some(flight) = &mut slot.in_flight
            && flight.gives_way
            && !flight.cancel_sent
        {
            flight.cancel_sent = true;
            out.push(Action::Cancel {
                sandbox: id,
                op: flight.op,
                gives_way: true,
            });
        }
        if let Some(notice) = slot.checkpoint_late(now) {
            out.push(Action::Notify {
                sandbox: id,
                notice,
            });
        }
    }

    /// What relief under way frees that no reading shows yet: checkpoints
    /// told to end, archived
    /// local copies on their way out, caches being removed, and what went
    /// since the last reading. A copy whose eviction failed and backs off
    /// counts for nothing until it is tried again.
    fn disk_coming(&self, now: At) -> DiskSpace {
        let leaving = self
            .sandboxes
            .values()
            .filter(|slot| {
                slot.floor == Level::Remote
                    && slot.state.level == Level::Archived
                    && !slot.backing_off(now)
                    && !slot.wants_awake()
            })
            .fold(self.disk_freed, |sum, slot| sum.add(slot.local_disk.copy));
        let leaving = self
            .sandboxes
            .values()
            .filter(|slot| slot.in_flight.is_some_and(InFlight::yields))
            .filter_map(Sandbox::checkpoint_frees)
            .fold(leaving, DiskSpace::add);
        self.caches
            .values()
            .filter(|cache| cache.removing)
            .fold(leaving, |sum, cache| sum.add(cache.disk))
    }

    /// Takes in what disk relief needs to know: [`Input::Wants`],
    /// [`Input::Cache`], [`Input::CacheRemoved`] and [`Input::LocalCopy`].
    pub(super) fn relief_input(&mut self, input: Input) {
        match input {
            Input::Wants { key, disk, .. } if disk.is_empty() => {
                self.wants.remove(&key);
            }
            Input::Wants { key, disk, create } => {
                self.wants.insert(key, Want { disk, create });
            }
            Input::Cache {
                cache,
                disk,
                last_used,
            } => self.cache(cache, disk, last_used),
            Input::CacheRemoved { cache } => self.cache_removed(cache),
            Input::LocalCopy { sandbox, disk } => {
                if let Some(slot) = self.sandboxes.get_mut(&sandbox) {
                    slot.local_disk.copy = disk;
                }
            }
            _ => {}
        }
    }

    /// Takes in [`Input::Cache`].
    fn cache(&mut self, id: CacheId, disk: DiskSpace, last_used: At) {
        if disk.is_empty() {
            self.caches.remove(&id);
            return;
        }
        let cache = self.caches.entry(id).or_insert(Cache {
            disk,
            last_used,
            removing: false,
            sent: false,
        });
        cache.disk = disk;
        cache.last_used = last_used;
    }

    /// Takes in [`Input::CacheRemoved`]: what it held is free, as only
    /// the next reading shows.
    fn cache_removed(&mut self, id: CacheId) {
        if let Some(cache) = self.caches.remove(&id) {
            self.disk_freed = self.disk_freed.add(cache.disk);
        }
    }

    /// Tells the host agent to remove the caches disk relief chose since.
    pub(super) fn remove_caches(&mut self, out: &mut Vec<Action>) {
        let mut chosen: Vec<CacheId> = self
            .caches
            .iter_mut()
            .filter(|(_, cache)| cache.removing && !cache.sent)
            .map(|(id, cache)| {
                cache.sent = true;
                *id
            })
            .collect();
        chosen.sort_unstable();
        out.extend(
            chosen
                .into_iter()
                .map(|cache| Action::RemoveCache { cache }),
        );
    }

    /// Frees local disk while it cannot book what is booked already and
    /// what the wakes queued, and those refused and still held, need, and
    /// what queued checkpoints add, counting what readings may yet show
    /// free and the relief under way: archived local copies of idle
    /// sandboxes and caches nothing uses go, least recently used first
    /// across both, until what they hold, as measured, covers what is
    /// short. Work waiting for disk relief books what it waits for (see
    /// [`crate::Input::Wants`]), so this frees it too. Where those do not
    /// cover the wakes and that work, running checkpoints give way (see
    /// [`Self::yield_checkpoints`]), never for a queued one.
    ///
    /// When they cannot cover it, as before any copy is measured, idle
    /// sandboxes that may live in object storage give up their local
    /// copies, least recently used first, as many at once as may be
    /// evicted, saved ones uploading theirs first; it then waits for those
    /// to finish and for a reading taken after them before giving up more,
    /// since only the disk shows what they freed. Returns whether any
    /// floor changed or any cache is to go.
    pub(super) fn keep_disk(&mut self, now: At) -> bool {
        let yielded = self.yield_checkpoints(now);
        self.free_disk(now) | yielded
    }

    /// The part of [`Self::keep_disk`] that frees copies and caches.
    fn free_disk(&mut self, now: At) -> bool {
        let Some(mut room) = self.disk_room() else {
            return false;
        };
        let held = self
            .refused
            .iter()
            .filter_map(|id| self.sandboxes.get(id))
            .chain(self.queued_wakes())
            .fold(DiskSpace::default(), |sum, slot| sum.add(slot.disk_need()));
        let held = self.queues[Step::Checkpoint.index()]
            .iter()
            .filter_map(|key| self.sandboxes.get(&key.sandbox))
            .fold(held, |sum, slot| sum.add(slot.checkpoint_need()));
        room.give_back(self.disk_spent.add(self.disk_coming(now)));
        let short = room.shortfall(held);
        if short.is_empty() {
            return false;
        }
        let (short, mut changed) = self.free_measured(now, short);
        let leaving = self
            .sandboxes
            .values()
            .any(|slot| slot.floor == Level::Remote);
        if short.is_empty() || leaving || !self.disk_fresh {
            return changed;
        }
        let rule = self.idle_rule();
        let mut candidates: Vec<(At, SandboxId)> = self
            .sandboxes
            .iter()
            .filter(|(_, slot)| gives_up_copy(slot, now, rule))
            .map(|(id, slot)| (slot.last_activity, *id))
            .collect();
        candidates.sort_unstable();
        let mut evicted = false;
        for (_, id) in candidates
            .into_iter()
            .take(self.policy.limits.get(Step::Evict) as usize)
        {
            if let Some(slot) = self.sandboxes.get_mut(&id) {
                slot.floor = Level::Remote;
                evicted = true;
                self.mark(id);
            }
        }
        self.disk_fresh = !evicted;
        changed |= evicted;
        changed
    }

    /// Has archived local copies of idle sandboxes and caches nothing uses
    /// go, least recently used first across both, until what they hold, as
    /// measured, covers `short`; none if all of them would not. Returns
    /// what is still short, and whether any went.
    fn free_measured(&mut self, now: At, mut short: DiskSpace) -> (DiskSpace, bool) {
        /// What disk relief may free.
        #[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
        enum Freeable {
            Copy(SandboxId),
            Cache(CacheId),
        }
        let rule = self.idle_rule();
        let copies = self
            .sandboxes
            .iter()
            .filter(|(_, slot)| {
                slot.state.level == Level::Archived
                    && !slot.local_disk.copy.is_empty()
                    && gives_up_copy(slot, now, rule)
            })
            .map(|(id, slot)| {
                (
                    slot.last_activity,
                    Freeable::Copy(*id),
                    slot.local_disk.copy,
                )
            });
        let caches = self
            .caches
            .iter()
            .filter(|(_, cache)| !cache.removing)
            .map(|(id, cache)| (cache.last_used, Freeable::Cache(*id), cache.disk));
        let mut candidates: Vec<(At, Freeable, DiskSpace)> = copies.chain(caches).collect();
        let all = candidates
            .iter()
            .fold(DiskSpace::default(), |sum, (.., disk)| sum.add(*disk));
        if !short.saturating_sub(all).is_empty() {
            return (short, false);
        }
        candidates.sort_unstable_by_key(|&(at, which, _)| (at, which));
        let mut changed = false;
        for (_, which, disk) in candidates {
            if short.is_empty() {
                break;
            }
            short = short.saturating_sub(disk);
            changed = true;
            match which {
                Freeable::Copy(id) => {
                    if let Some(slot) = self.sandboxes.get_mut(&id) {
                        slot.floor = Level::Remote;
                    }
                    self.mark(id);
                }
                Freeable::Cache(id) => {
                    if let Some(cache) = self.caches.get_mut(&id) {
                        cache.removing = true;
                    }
                }
            }
        }
        (short, changed)
    }
}

/// Whether `slot` may give up its local copy to free disk now: it has no
/// VM process, may live in object storage, is idle, and nothing needs it.
fn gives_up_copy(slot: &Sandbox, now: At, rule: super::commands::IdleRule) -> bool {
    matches!(slot.state.level, Level::Saved | Level::Archived)
        && slot.policy().rules().archive_after.is_some()
        && slot.in_flight.is_none()
        && !slot.backing_off(now)
        && slot.floor == Level::Running
        && super::admission::pushable(slot, now, rule)
}
