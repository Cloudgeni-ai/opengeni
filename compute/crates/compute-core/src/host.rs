//! Every sandbox on one machine, with shared concurrency limits and memory
//! pressure handling.

use std::collections::hash_map::Entry;
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::time::Duration;

use crate::ids::{BalloonRequest, CacheId, HoldId, LoanId, OpId, SandboxId, ShrinkRequest};
use crate::level::{Level, Priority, State, Step};
use crate::policy::{HostPolicy, PolicyError, SleepPolicy};
use crate::sandbox::{GaveWay, InFlight, QueueKey, Sandbox, Wake};
use crate::time::At;

mod admission;
pub(crate) mod commands;
mod disk;
pub(crate) mod outgrowth;
mod process;
mod restart;
mod spare;
mod squeeze;
mod view;
mod wall;

use admission::FirstWake;
pub(crate) use admission::WakeRoom;
pub use admission::{Capacity, CpuCapacity, CreateRoom, Size};
pub use commands::KnownCommands;
pub use disk::{DiskCapacity, DiskSpace, Resource};
pub use outgrowth::{MemoryLevels, ShrinkCause};
pub use spare::Claims;
pub(crate) use squeeze::{Balloon, Squeeze};
pub use view::SandboxView;

/// Something that happened, fed to [`Host::handle`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Input {
    /// Start managing a sandbox, either newly created or found on disk after
    /// the host agent restarted. Ignored if the sandbox is already managed.
    /// A new sandbox whose create booked its first wake with
    /// [`Input::Creating`] keeps that booking.
    Add {
        /// The sandbox.
        sandbox: SandboxId,
        /// Where its state is now. Inconsistent combinations are corrected
        /// as [`State::new`] does.
        state: State,
        /// When it sleeps deeper.
        policy: SleepPolicy,
        /// What it may take of host memory.
        size: Size,
        /// Its last activity: now for a new sandbox, or as recorded for one
        /// found on disk, so a restart does not reset how long it has been
        /// idle. A time after now counts as now.
        last_activity: At,
    },
    /// A sandbox is being created or adopted here, to be woken soon after:
    /// from now on it books what its first wake takes, memory and
    /// processor time as it would awake and the local disk that wake
    /// books, so creates and wakes after it count that room taken, and its
    /// first wake takes nothing more. Check that it fits first with
    /// [`Host::create_room`]. [`Input::Add`] carries the booking over
    /// to the sandbox; it ends once the sandbox runs, when it is removed,
    /// or at `until`, whichever comes first. Sent again, it replaces the
    /// booking; with `until` no later than now, it ends it, as for a
    /// create that failed.
    Creating {
        /// The sandbox.
        sandbox: SandboxId,
        /// What it may take of host memory.
        size: Size,
        /// How it will sleep: its first wake books its next save only if
        /// the host may save it unasked ([`SleepPolicy::saves`]).
        policy: SleepPolicy,
        /// Whether its first wake fetches it from object storage, as an
        /// adopted sandbox's does, and so books its fetch too.
        remote: bool,
        /// When the booking lapses if the sandbox has not run by then.
        until: At,
    },
    /// Stop managing a sandbox and delete it. What its VM occupied stays
    /// counted against the admission budget, and the processor time it
    /// reserved awake against the processor budget, as with
    /// [`Input::Unmanaged`], until the host agent reports that VM ended.
    Remove {
        /// The sandbox.
        sandbox: SandboxId,
    },
    /// A VM this core does not manage holds `bytes` of host memory and may
    /// run with `cpu` millicores reserved: the VM of a removed sandbox not
    /// yet ended, or one the host agent found running but could not take
    /// back. Counted against the admission and processor budgets until
    /// reported again with 0 bytes once it has ended, as is what a removed
    /// sandbox or spare VM booked on local disk.
    Unmanaged {
        /// The sandbox whose VM it is.
        sandbox: SandboxId,
        /// Bytes it holds; 0 once it has ended.
        bytes: u64,
        /// Millicores of processor time it may run with; 0 for a VM that
        /// stays paused.
        cpu: u64,
    },
    /// Work outside any step, named `key`, may still write `disk` to local
    /// disk, such as a new sandbox's first files: booked like a save until
    /// reported again with nothing once it is done, and what it booked
    /// then stays booked until a disk reading taken after that. Check
    /// that it fits first with [`Host::disk_shortage`].
    Writes {
        /// Names the work; any id no other work uses.
        key: SandboxId,
        /// What it may still write.
        disk: DiskSpace,
    },
    /// Work named `key` that has written nothing yet, such as a create,
    /// waits for `disk` of local disk: until disk relief frees it (see
    /// [`CreateRoom::AwaitsReading`]), or until the image it is copied
    /// from is here. It is booked from now
    /// on, so nothing else takes the room relief frees for it, and is
    /// given back to the same key's own checks ([`Host::create_room`],
    /// [`Host::disk_room_for`]). Reported again with nothing once the
    /// work goes on, together with what it books then, or is refused:
    /// since it wrote nothing, that ends the booking at once.
    Wants {
        /// Names the work, as its other bookings do.
        key: SandboxId,
        /// What it waits for.
        disk: DiskSpace,
        /// Whether it is for a new sandbox, which another host could take
        /// instead: it then leaves a starving checkpoint its room.
        create: bool,
    },
    /// Something the host keeps on local disk only to go faster, such as
    /// a template or a cached image, that nothing uses now: removing it
    /// loses nothing, and frees at least `disk`. It counts as disk relief
    /// ([`Host::reclaimable_disk`]), and the core may ask for its removal
    /// with [`Action::RemoveCache`], least recently used first among it
    /// and idle sandboxes' local copies. Reported again when it changes;
    /// with nothing, it is forgotten, as when it went or is in use again.
    Cache {
        /// Names it.
        cache: CacheId,
        /// What removing it frees at least.
        disk: DiskSpace,
        /// When it was last used.
        last_used: At,
    },
    /// [`Action::RemoveCache`] removed `cache`: what it held counts as
    /// freed until the next [`Input::Disk`] reading, which shows it. One
    /// that could not be removed, as when it was in use after all, is
    /// reported with [`Input::Cache`] and nothing instead.
    CacheRemoved {
        /// The cache.
        cache: CacheId,
    },
    /// What giving up the sandbox's local copy frees at least, measured
    /// while it sleeps with no VM: counted as disk relief while its copy
    /// is archived in object storage and it is idle (see
    /// [`Host::reclaimable_disk`]). Forgotten when it wakes or its copy
    /// goes, until measured again. While a checkpoint runs, that copy is
    /// the clone of its disk, which holds alone what its guest wrote over
    /// since: an estimate will do, since only a disk reading taken after
    /// the clone went lets anything in.
    LocalCopy {
        /// The sandbox.
        sandbox: SandboxId,
        /// What its local copy holds alone.
        disk: DiskSpace,
    },
    /// The sandbox is needed: wake it if it sleeps, and count it as activity.
    Touch {
        /// The sandbox.
        sandbox: SandboxId,
        /// How urgently.
        priority: Priority,
    },
    /// Keep the sandbox awake for a reason such as a running command, an open
    /// terminal or a declared background job. Counts as activity.
    Hold {
        /// The sandbox.
        sandbox: SandboxId,
        /// The reason; reusing an id refreshes its expiry.
        hold: HoldId,
        /// When the hold lapses on its own; `None` lasts until released.
        until: Option<At>,
        /// How urgently to wake for it.
        priority: Priority,
    },
    /// A hold ended. Counts as activity even when the hold is not known
    /// here, such as one taken before the host agent restarted: whoever
    /// held it used the sandbox until now.
    Release {
        /// The sandbox.
        sandbox: SandboxId,
        /// The reason that ended.
        hold: HoldId,
    },
    /// Nothing here wants the sandbox awake any more: every hold on it
    /// ended at once, whatever held it, and so did any wake asked of it,
    /// even one still retrying, as when its host hands it off awake.
    /// Counts as activity, as a release does; a hold released later,
    /// already ended here, changes nothing.
    LetGo {
        /// The sandbox.
        sandbox: SandboxId,
    },
    /// The sandbox did work on its own while running, such as a build using
    /// its processors or a download moving data. Counts as activity only
    /// while it runs with no step in progress but a checkpoint, which lets
    /// it run: it never wakes the sandbox, never cancels an
    /// [`Input::Sleep`] request, and a step already putting the sandbox to
    /// sleep goes ahead.
    Busy {
        /// The sandbox.
        sandbox: SandboxId,
    },
    /// What the sandbox's guest said of the commands it runs that keep it
    /// awake, asked ahead of time while it runs quiet (ADR 3, ADR 4). While
    /// it runs one it is in use, as if it were busy: it does not sleep for
    /// being idle, and memory pressure does not pick it. Counts as
    /// activity while one runs, and as the last one ends. Taken in only
    /// while it runs with no step in progress but a checkpoint, as
    /// [`Input::Busy`] is, and forgotten once it runs again after a sleep.
    Commands {
        /// The sandbox.
        sandbox: SandboxId,
        /// What it said.
        known: KnownCommands,
    },
    /// A started step finished.
    Finished {
        /// The sandbox.
        sandbox: SandboxId,
        /// The op from [`Action::Start`].
        op: OpId,
        /// How it went.
        outcome: Outcome,
        /// Whether it may have written to the host's local disk, which
        /// then stays booked until a disk reading shows it. `false` only
        /// when the host agent is certain it wrote nothing, as for a step
        /// cancelled before its work began.
        wrote: bool,
    },
    /// A started step no longer does the work its kind's concurrency limit
    /// protects, such as a wake whose VM already runs and only waits for
    /// its guest to answer. It stops counting against the limit, so another
    /// step of its kind may start, but stays the sandbox's step until
    /// [`Input::Finished`]. Unknown or repeated reports are ignored.
    Unthrottled {
        /// The sandbox.
        sandbox: SandboxId,
        /// The op from [`Action::Start`].
        op: OpId,
    },
    /// Work outside any sandbox, such as building a template, asks for a
    /// place under `step`'s concurrency limit, so it never runs beside more
    /// steps of that kind than the limit allows. It gets one after every
    /// step of that kind queued for a sandbox, in the order asked, and is
    /// told with [`Action::Lend`]. Asking again with a loan id already in
    /// use is ignored.
    Borrow {
        /// Names this loan in [`Action::Lend`] and [`Input::Return`].
        loan: LoanId,
        /// Whose limit it counts against.
        step: Step,
    },
    /// The work of `loan` is done, or no longer wants its place: the place
    /// is given back, or the request withdrawn. Unknown loans are ignored.
    Return {
        /// The loan.
        loan: LoanId,
    },
    /// A spare VM, one the host runs outside sandbox management that
    /// nobody uses yet such as a ready sandbox or a template build, holds
    /// `bytes` of host memory; 0 once it has ended, or is no longer spare.
    /// Book one before it starts, within [`Host::spare_fits`], as
    /// `filling`: until reported otherwise its memory is claimed above the
    /// high watermark, since no reading shows it. Spare VMs count against
    /// the admission budget, and ready ones (not `filling`) are the first
    /// memory given back, with [`Action::Discard`]. What one may still
    /// write to local disk is booked like a save's, and what it wrote
    /// stays booked until a disk reading taken after it ended. While
    /// `filling` its guest runs, so it books `cpu` of the processor
    /// budget as an awake sandbox does; once ready (paused) it books none.
    Spare {
        /// Names the VM.
        sandbox: SandboxId,
        /// Bytes it holds, or will once filled.
        bytes: u64,
        /// Local disk it may still write, such as a template build's
        /// snapshot; nothing for a ready sandbox.
        disk: DiskSpace,
        /// Whether it is still coming up.
        filling: bool,
        /// Millicores of processor time it is guaranteed while filling:
        /// what its VM's `cpu.weight` gives it.
        cpu: u64,
    },
    /// No copy of the sandbox's current VM process can be trusted, as with
    /// [`Failure::Unsavable`]: found out other than by a step, such as when
    /// the host agent takes back a running VM. Ignored without a process.
    Unsavable {
        /// The sandbox.
        sandbox: SandboxId,
    },
    /// The sandbox's guest did not say it wrote its files out as its VM
    /// was paused: writes may live in its memory alone. Until it runs
    /// again its VM does not end unsaved, whatever its rules say: where
    /// they would end it, its memory is saved first, as for a sandbox
    /// whose memory is kept. Ignored unless its VM is paused.
    Unsynced {
        /// The sandbox.
        sandbox: SandboxId,
    },
    /// The sandbox's VM did not take the [`Action::Balloon`] of `request`,
    /// or it was not asked, as when the VM had paused or ended: what its
    /// balloon takes is not known. It is asked again after a backoff.
    BalloonFailed {
        /// The sandbox.
        sandbox: SandboxId,
        /// The request.
        request: BalloonRequest,
    },
    /// The sandbox's VM took the [`Action::Balloon`] of `request`: for a
    /// balloon let go, its guest has taken back every page it gave.
    BalloonSet {
        /// The sandbox.
        sandbox: SandboxId,
        /// The request.
        request: BalloonRequest,
    },
    /// The VM process ended unexpectedly. Files survive, and so do running
    /// programs if a current copy was saved.
    Lost {
        /// The sandbox.
        sandbox: SandboxId,
    },
    /// Bytes of host memory currently available.
    Memory {
        /// Available bytes.
        available: u64,
    },
    /// What the local disk holding sandboxes' copies has available; see
    /// [`crate::DiskPolicy`].
    Disk {
        /// Available bytes and inodes.
        available: DiskSpace,
    },
    /// Millicores of processor time the host can guarantee its sandboxes
    /// now, in place of [`crate::HostPolicy::cpu_budget`]: less while what
    /// else runs on the host may take more of its processors than it
    /// keeps back, and more again once that is over. Sandboxes awake stay
    /// awake; while more is reserved than the budget, no wake is admitted
    /// until enough sleep, and a refused wake still held wakes by itself
    /// once it fits. While it is 0 no wake is admitted. Ignored without a
    /// processor budget.
    CpuBudget {
        /// Millicores.
        millis: u64,
    },
    /// Bytes the sandbox's disk may still grow by, measured: what its
    /// awake VM or next local wake books for its disk instead of its
    /// size's `disk`. Send it before the [`Input::Disk`] reading taken after it,
    /// in the same batch, since that reading shows what the disk grew by.
    DiskGrowth {
        /// The sandbox.
        sandbox: SandboxId,
        /// Bytes it may still grow by.
        bytes: u64,
    },
    /// The most `sandbox`'s disk may take of the local disk is now `bytes`,
    /// in place of its size's `disk`: its disk was made longer where it is
    /// (or, sent again with the earlier bound, the lengthening failed).
    /// What it may still grow by changes by as much, at once, so an awake
    /// VM books the longer disk before its guest is told of it. A disk the
    /// host agent lengthens must fit first; see [`Host::disk_room_for`].
    DiskBound { sandbox: SandboxId, bytes: u64 },
    /// Whether the sandbox's local copy may still be written by a wake
    /// from object storage, such as the memory image a pager fills while
    /// its guest runs: what such a wake books on local disk (its size's
    /// `fetch`) is kept until this says `false`. A wake that starts from
    /// [`Level::Remote`] books it by itself; the host agent says `true`
    /// for a copy it finds still being filled after a restart.
    Hydrating {
        /// The sandbox.
        sandbox: SandboxId,
        /// Whether it may still be written.
        hydrating: bool,
    },
    /// The sandbox was paused and saved for host memory while in use
    /// before the host agent restarted, holding `bytes` (see
    /// [`Notice::PausedForMemory`]): it waits again, wanted awake, until
    /// they fit above the high watermark, and then wakes by itself.
    /// Ignored for a sandbox with a VM process or a step in flight.
    PausedForMemory {
        /// The sandbox.
        sandbox: SandboxId,
        /// Host memory its VM held.
        bytes: u64,
    },
    /// Bytes of host memory one sandbox currently holds.
    Resident {
        /// The sandbox.
        sandbox: SandboxId,
        /// Resident bytes.
        bytes: u64,
    },
    /// How one running sandbox's VM uses memory beyond what
    /// [`Input::Resident`] says, read with it; see [`crate::Outgrowth`].
    /// Ignored for a sandbox not running.
    MemoryUse {
        /// The sandbox.
        sandbox: SandboxId,
        /// Bytes its compressed pages take in host memory, which its
        /// resident size includes (`memory.zswap.current`).
        compressed: u64,
        /// Bytes of its memory out of RAM, at their original size,
        /// compressed or on swap (`memory.swap.current`).
        swapped: u64,
        /// Thousandths of the last ten seconds all its threads were
        /// stalled on memory (`full avg10` of its `memory.pressure`).
        stall: u16,
        /// Its `memory.high` as the kernel holds it: where the host's last
        /// [`Action::Bound`] left it, which is above that bound when the
        /// kernel could not bring the VM down to it; `None` for none or
        /// unknown.
        high: Option<u64>,
        /// Whether the engine is still bringing the VM down toward that
        /// bound: the kernel is at work on it and has not shown that it
        /// can take no more. Before it compresses a VM that has just
        /// written gigabytes, the kernel may age its pages for many
        /// seconds of a busy host's time.
        bringing_down: bool,
        /// Whether the kernel was last found unable to take more of it:
        /// what is left does not compress, and only its guest can give it
        /// back. `false` where the engine cannot tell.
        incompressible: bool,
    },
    /// How far sandboxes together are from the wall, read with every
    /// [`Input::Memory`], and between them a few times a second while the
    /// host is short: it bounds nobody, but tells how long the room left
    /// lasts. Never given, the host knows of no wall and no kept cache.
    MemoryWall {
        /// Bytes they may still take before the kernel ends one of them,
        /// page cache it drops by itself left out; `None` where nothing
        /// limits them together.
        room: Option<u64>,
        /// Bytes of page cache kept for sandboxes by their `memory.min`,
        /// which the kernel does not drop for the others.
        kept_cache: u64,
    },
    /// The guest of the sandbox answered the [`Action::Shrink`] of
    /// `request`: it freed `freed` bytes, and `spent` says whether it has
    /// nothing more it may end.
    Shrunk {
        /// The sandbox.
        sandbox: SandboxId,
        /// The request.
        request: ShrinkRequest,
        /// Bytes its guest freed.
        freed: u64,
        /// Whether it has nothing left it may end above what it keeps.
        spent: bool,
    },
    /// The guest of the sandbox could not be asked, did not answer, or
    /// cannot be shrunk (a guest of a release before shrinking), for the
    /// [`Action::Shrink`] of `request`: if it is chosen again while the
    /// host is short, its VM is ended instead.
    ShrinkFailed {
        /// The sandbox.
        sandbox: SandboxId,
        /// The request.
        request: ShrinkRequest,
    },
    /// Put the sandbox at least as deep as `level` now, whatever its sleep
    /// rules say, for example to drain the host or to benchmark a level.
    /// It waits while something holds the sandbox awake; a later
    /// [`Input::Touch`] or [`Input::Hold`] cancels it, and so does reaching
    /// the level. A request made while the sandbox is waking applies once
    /// that wake is done. [`Level::Running`] cancels an earlier request.
    Sleep {
        /// The sandbox.
        sandbox: SandboxId,
        /// The least depth to reach.
        level: Level,
        /// Whether its programs are to be kept on the way: a VM whose
        /// memory is not saved is then saved before its process ends,
        /// whatever its rules say, as for a sandbox moved while in use.
        /// Without it the sandbox goes as its rules say, so one whose
        /// memory is never saved ([`crate::SleepRules::keep_memory`]) has
        /// its process ended unsaved.
        keep: bool,
    },
    /// The sandbox is to leave this host soon: its next checkpoint is due
    /// at once, while it runs or as soon as it does, if its rules checkpoint
    /// it ([`crate::SleepRules::checkpoint_every`]), so little is left to
    /// copy when it goes. Its later ones follow its rules again.
    Checkpoint {
        /// The sandbox.
        sandbox: SandboxId,
    },
    /// Boot the sandbox afresh from its disk where it is: any step under
    /// way that would keep or bring back its running programs is
    /// cancelled, its VM, if it has one, ends without being saved
    /// ([`Action::EndForRestart`]), and its saved memory image, here and in
    /// object storage, is forgotten ([`Step::Forget`]) before anything
    /// wakes it, so its next wake boots from its files. Its files, and the
    /// copy of them in object storage, stay as they are. A wake asked
    /// meanwhile waits for that, then boots it. Done once
    /// [`Host::restarting`] is false. Ignored for a broken sandbox.
    Restart {
        /// The sandbox.
        sandbox: SandboxId,
    },
    /// Time passed. Call at [`Host::next_deadline`].
    Tick,
}

/// How a step ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// The sandbox reached the step's target level.
    Done,
    /// The step was cancelled before it took effect; nothing changed. The
    /// host agent reports this only when that is certain.
    Cancelled,
    /// The step failed.
    Failed(Failure),
}

/// Why a step failed, which decides what happens next.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    /// Nothing changed and a retry may succeed, after a backoff. The host
    /// agent reports this only when that is certain; a failure whose effect
    /// on the VM is unknown is [`Failure::MemoryLost`].
    Transient,
    /// Like [`Failure::Transient`], except that the host could not keep the
    /// records vouching for the sandbox's saved copies, so they are no
    /// longer trusted. This happens when a step takes those records away
    /// before letting the guest run, as a resume or restore does, is refused,
    /// and then cannot put them back. A VM process is unaffected; without
    /// one, the files on local disk remain. See
    /// [`State::without_saved_copies`](crate::State::without_saved_copies).
    Untrusted,
    /// Like [`Failure::Untrusted`], except that the host did put back the
    /// record vouching for the copy on local disk, so only the copy in
    /// object storage is no longer trusted. Nothing is lost and the step can
    /// be retried from the local copy. See
    /// [`State::without_remote_copy`](crate::State::without_remote_copy).
    RemoteUntrusted,
    /// For a step on a VM process: the process is gone. A current saved
    /// copy takes its place; without one, only the files survive. For any
    /// other step: the memory image is unusable but the files are intact,
    /// so the sandbox boots fresh from its disk next time it is needed.
    /// The host agent reports this only once the process has ended, so a
    /// replacement never runs beside it.
    MemoryLost,
    /// For a step that saves a VM process: no copy of this process can be
    /// trusted, such as when its disk may have lost writes nobody can now
    /// rule out. Nothing changed and the VM still runs, resumes and pauses,
    /// but it is never saved, so it sleeps no deeper than its process
    /// allows until a new process replaces it. See [`Input::Unsavable`].
    Unsavable,
    /// The sandbox cannot be recovered on this host. It is left alone until
    /// removed.
    Fatal,
}

/// Something the host agent must do, returned by [`Host::handle`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    /// Start `step` and report back with [`Input::Finished`] for `op`.
    Start {
        /// The sandbox.
        sandbox: SandboxId,
        /// Echo this back when finished.
        op: OpId,
        /// What to do.
        step: Step,
    },
    /// Cancel `op` if that is still possible. The step must still finish with
    /// [`Outcome::Cancelled`], or with its real outcome if it was too late.
    Cancel {
        /// The sandbox.
        sandbox: SandboxId,
        /// The op to cancel.
        op: OpId,
        /// Whether work waits for the disk it frees, a checkpoint that
        /// gives way: the blocks of its clone must then be free before it
        /// finishes, whatever still has the clone open.
        gives_way: bool,
    },
    /// Delete the sandbox's VM and local state, after any step still running
    /// for it has ended.
    Destroy {
        /// The sandbox.
        sandbox: SandboxId,
    },
    /// The work that asked with [`Input::Borrow`] for `loan` may start: it
    /// now counts against its step kind's limit until [`Input::Return`].
    Lend {
        /// The loan.
        loan: LoanId,
    },
    /// End the spare VM named `sandbox` for memory; report it with
    /// [`Input::Spare`] and 0 once it has ended. Comes once per VM.
    Discard {
        /// Names the VM.
        sandbox: SandboxId,
    },
    /// Remove `cache` (see [`Input::Cache`]) to free local disk; report
    /// it with [`Input::CacheRemoved`] once removed, or with
    /// [`Input::Cache`] and nothing if it is in use and stays. Comes once
    /// per report of it.
    RemoveCache {
        /// The cache.
        cache: CacheId,
    },
    /// Report a change to the control plane.
    Notify {
        /// The sandbox.
        sandbox: SandboxId,
        /// What changed.
        notice: Notice,
    },
    /// Ask the guest of the sandbox's running VM to give `bytes` of its
    /// memory back to the host through its balloon, or none for 0. Comes
    /// only while the VM runs and no step holds it; the engine lets the
    /// balloon go before any pause, so a VM never sleeps with it set. The
    /// answer, [`Input::BalloonSet`] or [`Input::BalloonFailed`], names
    /// `request`.
    Balloon {
        /// The sandbox.
        sandbox: SandboxId,
        /// Bytes the balloon takes.
        bytes: u64,
        /// Which request this is.
        request: BalloonRequest,
    },
    /// Ask the guest of the sandbox's running VM to free `free` bytes of
    /// its memory for the host, dropping its page cache and then ending its
    /// largest processes, never below `keep` bytes in use (its request).
    /// Answer with [`Input::Shrunk`] or [`Input::ShrinkFailed`], naming
    /// `request`. Comes for one sandbox at a time (ADR 24).
    Shrink {
        /// The sandbox.
        sandbox: SandboxId,
        /// Bytes to free.
        free: u64,
        /// Bytes its guest keeps in use whatever it frees.
        keep: u64,
        /// Which request this is.
        request: ShrinkRequest,
        /// Why the host asks it.
        cause: ShrinkCause,
    },
    /// Drop the page cache kept for sandboxes by their `memory.min`, that
    /// of `borrower` first, until the low watermark is free again. The host
    /// asks it only where it would otherwise shrink the guest of
    /// `borrower` or end its VM: those within their request read again
    /// what they lose, and nobody loses a program (ADR 44).
    DropKeptCache {
        /// The sandbox that would have been shrunk or ended.
        borrower: SandboxId,
    },
    /// End the sandbox's running VM: its guest could not be shrunk, or not
    /// in time, and the host is still short with every running sandbox held
    /// to its request, or the kernel still cannot hold it to its bound.
    /// Report it with [`Input::Lost`] once it has ended; it is then restored
    /// from its last copy as any lost VM is.
    EndForMemory {
        /// The sandbox.
        sandbox: SandboxId,
        /// Why the host ends it.
        cause: ShrinkCause,
    },
    /// End the sandbox's running VM without saving it, for an
    /// [`Input::Restart`]. Report it with [`Input::Lost`] once it has
    /// ended. Comes again after each [`Input::Restart`] while it runs.
    EndForRestart {
        /// The sandbox.
        sandbox: SandboxId,
    },
    /// Set the sandbox's running VM's `memory.min` (ADR 44) to `low` and
    /// its `memory.high` to `high` (`None` for none). A VM starts, resumes
    /// and is adopted with its request as `memory.min` and no `memory.high`;
    /// this comes only when that or the last setting changes, or when the
    /// kernel holds the VM above it and the VM has since come down
    /// (ADR 24). The engine never sets a high below what the VM holds: it
    /// brings the VM down toward `high` as far as the kernel can compress
    /// it, and leaves the high there (see [`Input::MemoryUse`]).
    Bound {
        /// The sandbox.
        sandbox: SandboxId,
        /// Bytes the kernel keeps it from losing to others.
        low: u64,
        /// Bytes past which it waits on its own allocations while the
        /// kernel compresses its coldest pages.
        high: Option<u64>,
    },
}

/// A change worth reporting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Notice {
    /// The sandbox's state changed: its level, its saved copies, or both.
    State(State),
    /// Running programs were lost; files survive.
    MemoryLost,
    /// A step failed transiently and will be retried.
    Retrying {
        /// The failed step.
        step: Step,
        /// Consecutive failures so far.
        failures: u32,
    },
    /// No copy of the sandbox's VM process can be trusted: it keeps running
    /// from memory, and sleeps no deeper than its process allows, until it
    /// is replaced. See [`Failure::Unsavable`].
    Unsavable,
    /// The sandbox cannot be recovered on this host.
    Broken,
    /// A wake was refused because the host cannot make room for it at
    /// once: it needs `needed` of `resource` and only `free` are left even
    /// after ending every idle VM already saved. The wake request is
    /// dropped; a new one tries again, and so does a hold once there is
    /// room. See [`crate::Admission`], [`crate::HostPolicy::cpu_budget`]
    /// and [`crate::DiskPolicy`].
    HostFull {
        /// What the host is short of.
        resource: Resource,
        /// Bytes, inodes or millicores the wake needs.
        needed: u64,
        /// Bytes, inodes or millicores free.
        free: u64,
    },
    /// Whether the sandbox waits, saved, for room after a pause for host
    /// memory, and how much its VM held: `Some` once it waits, `None` once
    /// it no longer does, because it was let through to wake or nothing
    /// wants it awake any more. Keep it across restarts and give it back
    /// with [`Input::PausedForMemory`], so the sandbox still wakes by
    /// itself.
    PausedForMemory(Option<u64>),
    /// The sandbox runs, and its checkpoint is late: overdue by as long as
    /// it may take to come due at all, so losing the host would cost twice
    /// what it should. Told as that comes and each time its checkpoint
    /// gives way after, until one is done.
    CheckpointLate {
        /// How long it has been due.
        overdue: Duration,
        /// How many of its checkpoints gave way since the last one done.
        gave_way: u32,
        /// What the last of them gave way to.
        to: Option<GaveWay>,
    },
}

/// The decision core for one host.
///
/// Feed it every [`Input`] with the current time; execute the [`Action`]s it
/// appends; call it again with [`Input::Tick`] at [`Host::next_deadline`].
/// At most one step runs per sandbox, each step kind respects its
/// concurrency limit, and wake steps are always admitted before sleep steps.
#[derive(Debug)]
pub struct Host {
    policy: HostPolicy,
    sandboxes: HashMap<SandboxId, Sandbox>,
    timers: BTreeSet<(At, SandboxId)>,
    queues: [BTreeSet<QueueKey>; Step::COUNT],
    in_flight: [u32; Step::COUNT],
    /// Steps still running for sandboxes that were removed and still
    /// counted against their limits.
    orphans: HashMap<OpId, Step>,
    /// Loans waiting for a place, by step kind, in the order asked.
    borrowers: [VecDeque<LoanId>; Step::COUNT],
    /// Loans holding a place, with the kind it counts against.
    lent: HashMap<LoanId, Step>,
    dirty: Vec<SandboxId>,
    next_op: u64,
    next_balloon: u64,
    available_memory: Option<u64>,
    /// Memory expected back from pressure floors not yet reached.
    pending_relief: u64,
    /// Memory expected back from pressure floors reached since the last
    /// [`Input::Memory`] reading, which may not show it yet. Counting it
    /// prevents freeing the same shortfall twice.
    settled_relief: u64,
    /// Sandboxes whose wake was refused for want of memory and that are
    /// still held awake.
    refused: BTreeSet<SandboxId>,
    /// Bytes held by VMs not managed here; see [`Input::Unmanaged`].
    unmanaged: HashMap<SandboxId, u64>,
    /// Millicores reserved by VMs not managed here; see
    /// [`Input::Unmanaged`].
    unmanaged_cpu: HashMap<SandboxId, u64>,
    /// Room claims (see [`Squeeze::Returning`]) that ended since the last
    /// [`Input::Memory`] reading: their guests may have taken that room
    /// before it, which only a reading taken since shows.
    unread_claims: u64,
    /// Room claims of removed sandboxes whose VMs may still run, until the
    /// host agent reports them ended.
    removed_claims: HashMap<SandboxId, u64>,
    /// Spare VMs; see [`Input::Spare`].
    spares: spare::Spares,
    /// The last [`Input::Disk`] reading.
    disk: Option<DiskSpace>,
    /// Whether that reading was taken after local copies last went, so it
    /// shows what they freed.
    disk_fresh: bool,
    /// Bookings that steps finished since that reading gave up: what they
    /// wrote shows only in the next one.
    disk_spent: DiskSpace,
    /// What disk relief freed since that reading: local copies given up
    /// and caches removed, which only the next one shows.
    disk_freed: DiskSpace,
    /// Things kept on local disk only to go faster; see [`Input::Cache`].
    caches: HashMap<CacheId, disk::Cache>,
    /// Local disk that work waits for; see [`Input::Wants`].
    wants: HashMap<SandboxId, disk::Want>,
    /// Whether it decides nothing of its own; see [`Host::suspend`].
    suspended: bool,
    /// Local disk that work outside any step may still write; see
    /// [`Input::Writes`].
    writes: HashMap<SandboxId, DiskSpace>,
    /// What removed sandboxes and spare VMs whose removal has not finished
    /// booked: their VM or a step still running for them may still write,
    /// until the host agent reports them ended ([`Input::Unmanaged`] with
    /// 0).
    removed_disk: HashMap<SandboxId, DiskSpace>,
    /// First wakes booked for sandboxes being created or adopted and not
    /// added yet; see [`Input::Creating`].
    creating: HashMap<SandboxId, FirstWake>,
    /// Bounding sandboxes in use that outgrow the host (ADR 24).
    outgrown: outgrowth::Outgrown,
}

impl Host {
    /// A host with no sandboxes.
    pub fn new(policy: HostPolicy) -> Result<Self, PolicyError> {
        policy.validate()?;
        Ok(Self {
            policy,
            sandboxes: HashMap::new(),
            timers: BTreeSet::new(),
            queues: Default::default(),
            in_flight: [0; Step::COUNT],
            orphans: HashMap::new(),
            borrowers: Default::default(),
            lent: HashMap::new(),
            dirty: Vec::new(),
            next_op: 0,
            next_balloon: 0,
            available_memory: None,
            pending_relief: 0,
            settled_relief: 0,
            refused: BTreeSet::new(),
            unmanaged: HashMap::new(),
            unmanaged_cpu: HashMap::new(),
            unread_claims: 0,
            removed_claims: HashMap::new(),
            spares: spare::Spares::default(),
            disk: None,
            disk_fresh: false,
            disk_spent: DiskSpace::default(),
            disk_freed: DiskSpace::default(),
            caches: HashMap::new(),
            wants: HashMap::new(),
            suspended: false,
            writes: HashMap::new(),
            removed_disk: HashMap::new(),
            creating: HashMap::new(),
            outgrown: outgrowth::Outgrown::default(),
        })
    }

    /// Stops or resumes the host's own decisions, as when a host in a
    /// fleet loses its lease and its VMs are frozen. While suspended it
    /// still takes in every input, and carries out what was asked of it
    /// alone: removals, cancellations and the bookkeeping of steps already
    /// under way. It starts no step, balloon change or loan, and neither
    /// time nor memory or disk pressure deepens any sandbox's sleep. Once
    /// resumed it reconsiders every sandbox at the next input.
    pub fn suspend(&mut self, suspended: bool) {
        if self.suspended && !suspended {
            let ids: Vec<SandboxId> = self.sandboxes.keys().copied().collect();
            for id in ids {
                self.mark(id);
            }
        }
        self.suspended = suspended;
    }

    /// Whether it is suspended; see [`Host::suspend`].
    #[must_use]
    pub fn is_suspended(&self) -> bool {
        self.suspended
    }

    /// Applies `input` at time `now` and appends the resulting actions.
    pub fn handle(&mut self, now: At, input: Input, out: &mut Vec<Action>) {
        self.handle_all(now, [input], out);
    }

    /// Applies several inputs observed together at time `now`, then decides
    /// once. Use it for readings taken in one sweep, such as [`Input::Busy`]
    /// for every sandbox that did work of its own: deciding after each one
    /// would let a sleep timer fire for a sandbox whose own reading has not
    /// been applied yet.
    pub fn handle_all(
        &mut self,
        now: At,
        inputs: impl IntoIterator<Item = Input>,
        out: &mut Vec<Action>,
    ) {
        for input in inputs {
            self.apply(now, input, out);
        }
        // A create's booking lapses when its sandbox was not added in time.
        self.creating.retain(|_, booked| booked.until > now);
        if self.suspended {
            self.reconcile_dirty(now, out);
            return;
        }
        self.fire_timers(now);
        self.reconcile_dirty(now, out);
        // Room is made ahead of wakes, never inside one.
        if self.relieve_pressure(now) | self.keep_buffer(now) | self.keep_disk(now) {
            self.reconcile_dirty(now, out);
        }
        // Refused wakes still held try again once per decision, never inside
        // the loop below, so a retry and a refusal cannot alternate.
        if self.retry_refused(now) {
            self.reconcile_dirty(now, out);
        }
        // Ending idle saved VMs for a wake or refusing it changes other
        // sandboxes' next steps; each round only deepens floors or refuses
        // wakes, so it settles.
        while self.admit(now, out) {
            self.reconcile_dirty(now, out);
        }
        self.discard_spares(out);
        self.remove_caches(out);
        self.bound_memory(now, out);
        self.bound_outgrowth(now, out);
    }

    /// When to call [`Host::handle`] with [`Input::Tick`] next.
    #[must_use]
    pub fn next_deadline(&self) -> Option<At> {
        let lapses = self.creating.values().map(|booked| booked.until).min();
        self.timers
            .first()
            .map(|(at, _)| *at)
            .into_iter()
            .chain(lapses)
            .chain(self.outgrowth_deadline())
            .min()
    }

    /// Whether sandbox `id` holds its request of the host's memory and
    /// processor budgets: it is awake, waking, its wake was let in, or it
    /// is new and its first wake is booked (see [`Input::Creating`]).
    #[must_use]
    pub fn reserves(&self, id: SandboxId) -> bool {
        self.sandboxes.get(&id).is_some_and(Sandbox::reserves)
    }

    /// Ids of all managed sandboxes, in no particular order.
    pub fn sandbox_ids(&self) -> impl Iterator<Item = SandboxId> + '_ {
        self.sandboxes.keys().copied()
    }

    /// Number of managed sandboxes.
    #[must_use]
    pub fn len(&self) -> usize {
        self.sandboxes.len()
    }

    /// Whether no sandboxes are managed.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.sandboxes.is_empty()
    }

    /// Steps of kind `step` currently running, including those of removed
    /// sandboxes that have not finished yet.
    #[must_use]
    pub fn in_flight(&self, step: Step) -> u32 {
        self.in_flight[step.index()]
    }

    /// How many steps of kind `step` may run at once ([`HostPolicy::limits`]).
    #[must_use]
    pub fn limit(&self, step: Step) -> u32 {
        self.policy.limits.get(step)
    }

    /// Takes a sleep request for `sandbox`; see [`Input::Sleep`].
    fn asked_to_sleep(&mut self, sandbox: SandboxId, level: Level, keep: bool) {
        if let Some(slot) = self.sandboxes.get_mut(&sandbox) {
            slot.request_sleep(level, keep);
            self.mark(sandbox);
        }
    }

    fn apply(&mut self, now: At, input: Input, out: &mut Vec<Action>) {
        match input {
            Input::Add {
                sandbox,
                state,
                policy,
                size,
                last_activity,
            } => {
                let slot = Sandbox::new(last_activity.min(now), state, policy, size);
                self.add(now, sandbox, slot);
            }
            Input::Creating {
                sandbox,
                size,
                policy,
                remote,
                until,
            } => self.creating(now, sandbox, FirstWake::new(size, policy, remote, until)),
            Input::Remove { sandbox } => self.remove(sandbox, out),
            Input::Spare {
                sandbox,
                bytes,
                disk,
                filling,
                cpu,
            } => self.spare(sandbox, bytes, disk, filling, cpu),
            Input::Unmanaged {
                sandbox,
                bytes,
                cpu,
            } => self.unmanaged(sandbox, bytes, cpu),
            Input::Writes { key, disk } => self.writes(key, disk),
            input @ (Input::Wants { .. }
            | Input::Cache { .. }
            | Input::CacheRemoved { .. }
            | Input::LocalCopy { .. }) => self.relief_input(input),
            Input::Touch { sandbox, priority } => self.touch(now, sandbox, priority, out),
            Input::Hold {
                sandbox,
                hold,
                until,
                priority,
            } => self.hold(now, sandbox, (hold, until), priority, out),
            Input::Release { sandbox, hold } => self.release(now, sandbox, Some(hold)),
            Input::LetGo { sandbox } => self.release(now, sandbox, None),
            Input::Busy { sandbox } => self.busy(now, sandbox),
            Input::Commands { sandbox, known } => self.commands(now, sandbox, known),
            Input::Finished {
                sandbox,
                op,
                outcome,
                wrote,
            } => self.finish(now, sandbox, op, outcome, wrote, out),
            Input::Unthrottled { sandbox, op } => self.unthrottle(sandbox, op),
            Input::Borrow { loan, step } => self.borrow(loan, step),
            Input::Return { loan } => self.give_back(loan),
            Input::Lost { sandbox } => self.lost(sandbox, out),
            Input::BalloonFailed { sandbox, request } => {
                self.balloon_failed(now, sandbox, request);
            }
            Input::BalloonSet { sandbox, request } => self.balloon_set(sandbox, request),
            Input::Unsavable { sandbox } => self.unsavable_if_running(sandbox, out),
            Input::Unsynced { sandbox } => self.unsynced(sandbox),
            Input::MemoryWall { room, kept_cache } => self.wall_read(now, room, kept_cache),
            Input::Memory { available } => self.memory_read(now, available),
            Input::Disk { available } => self.disk_read(available),
            Input::CpuBudget { millis } => self.set_cpu_budget(millis),
            Input::DiskGrowth { sandbox, bytes } => self.disk_growth(sandbox, bytes),
            Input::DiskBound { sandbox, bytes } => self.disk_bound(sandbox, bytes),
            Input::Hydrating { sandbox, hydrating } => self.hydrating(sandbox, hydrating),
            Input::PausedForMemory { sandbox, bytes } => {
                self.paused_for_memory(now, sandbox, bytes);
            }
            Input::Resident { sandbox, bytes } => {
                if let Some(slot) = self.sandboxes.get_mut(&sandbox)
                    && slot.state.level.has_process()
                {
                    slot.resident = Some(bytes);
                }
            }
            input @ (Input::MemoryUse { .. }
            | Input::Shrunk { .. }
            | Input::ShrinkFailed { .. }) => {
                self.outgrowth_input(now, input);
            }
            Input::Sleep {
                sandbox,
                level,
                keep,
            } => self.asked_to_sleep(sandbox, level, keep),
            Input::Checkpoint { sandbox } => {
                if let Some(slot) = self.sandboxes.get_mut(&sandbox) {
                    slot.copy_asked = Some(now);
                    self.mark(sandbox);
                }
            }
            Input::Restart { sandbox } => self.restart(sandbox),
            Input::Tick => {}
        }
    }

    /// Takes in [`Input::Touch`].
    fn touch(&mut self, now: At, sandbox: SandboxId, priority: Priority, out: &mut Vec<Action>) {
        self.ask_awake(sandbox, out);
        if let Some(slot) = self.sandboxes.get_mut(&sandbox) {
            slot.touch(now);
            slot.requested = Level::Running;
            slot.request_wake(priority, now);
            self.mark(sandbox);
        }
    }

    /// Takes in [`Input::Release`] of `hold`, or [`Input::LetGo`] for
    /// every hold and any wake asked.
    fn release(&mut self, now: At, sandbox: SandboxId, hold: Option<HoldId>) {
        if let Some(slot) = self.sandboxes.get_mut(&sandbox) {
            if let Some(hold) = hold {
                slot.holds.remove(&hold);
            } else {
                slot.holds.clear();
                slot.wake = None;
            }
            slot.touch(now);
            self.mark(sandbox);
        }
    }

    /// Takes in [`Input::Busy`].
    fn busy(&mut self, now: At, sandbox: SandboxId) {
        // A checkpoint never pauses the VM: its guest runs, and works,
        // throughout.
        if let Some(slot) = self.sandboxes.get_mut(&sandbox)
            && slot.state.level == Level::Running
            && slot
                .in_flight
                .is_none_or(|flight| flight.step == Step::Checkpoint)
        {
            slot.touch(now);
            self.mark(sandbox);
        }
    }

    /// Takes in [`Input::Add`] of the sandbox `id`, new as `slot`, which
    /// keeps the first wake its create booked, if any.
    fn add(&mut self, now: At, id: SandboxId, mut slot: Sandbox) {
        let booked = self
            .creating
            .remove(&id)
            .filter(|booked| booked.until > now);
        if let Entry::Vacant(entry) = self.sandboxes.entry(id) {
            slot.fresh_until = booked.map(|booked| booked.until);
            entry.insert(slot);
            self.mark(id);
        }
    }

    fn hold(
        &mut self,
        now: At,
        sandbox: SandboxId,
        (hold, until): (HoldId, Option<At>),
        priority: Priority,
        out: &mut Vec<Action>,
    ) {
        self.ask_awake(sandbox, out);
        if let Some(slot) = self.sandboxes.get_mut(&sandbox) {
            slot.holds.insert(hold, until);
            slot.touch(now);
            slot.requested = Level::Running;
            if slot.state.level != Level::Running || slot.in_flight.is_some() {
                slot.request_wake(priority, now);
            }
            self.mark(sandbox);
        }
    }

    fn borrow(&mut self, loan: LoanId, step: Step) {
        let waiting = self.borrowers.iter().any(|queue| queue.contains(&loan));
        if !waiting && !self.lent.contains_key(&loan) {
            self.borrowers[step.index()].push_back(loan);
        }
    }

    fn give_back(&mut self, loan: LoanId) {
        if let Some(step) = self.lent.remove(&loan) {
            self.in_flight[step.index()] -= 1;
        } else {
            for queue in &mut self.borrowers {
                queue.retain(|waiting| *waiting != loan);
            }
        }
    }

    fn unthrottle(&mut self, id: SandboxId, op: OpId) {
        if let Some(step) = self.orphans.remove(&op) {
            self.in_flight[step.index()] -= 1;
            return;
        }
        if let Some(flight) = self
            .sandboxes
            .get_mut(&id)
            .and_then(|slot| slot.in_flight.as_mut())
            .filter(|flight| flight.op == op && flight.throttled)
        {
            flight.throttled = false;
            self.in_flight[flight.step.index()] -= 1;
        }
    }

    fn finish(
        &mut self,
        now: At,
        id: SandboxId,
        op: OpId,
        outcome: Outcome,
        wrote: bool,
        out: &mut Vec<Action>,
    ) {
        if let Some(step) = self.orphans.remove(&op) {
            self.in_flight[step.index()] -= 1;
            return;
        }
        let Some(slot) = self.sandboxes.get_mut(&id) else {
            return;
        };
        let Some(flight) = slot.in_flight.filter(|flight| flight.op == op) else {
            return;
        };
        slot.in_flight = None;
        if flight.step == Step::Checkpoint {
            // Its clone went, and with it what that held alone, which only
            // the next reading shows.
            let clone = core::mem::take(&mut slot.local_disk.copy);
            self.disk_freed = self.disk_freed.add(clone);
        }
        if flight.throttled {
            self.in_flight[flight.step.index()] -= 1;
        }
        // What deleting local files freed shows only in a later reading.
        self.disk_fresh &= !matches!(flight.step, Step::Evict | Step::Forget);
        // What a step wrote stays booked until a reading shows it. A
        // failed save or fetch may leave what it wrote, such as a failed
        // copy kept in quarantine, while a retry books its writes afresh.
        // A checkpoint leaves nothing of its own behind: it copies the disk
        // alone and removes its clone as it ends. What its guest's disk
        // took meanwhile, through the clone's shared blocks or a trim it
        // took back, which one cancelled while the guest wrote its disks
        // out may also have had, stays booked until a reading measures it,
        // as anything a booking stops standing for does. A step that
        // certainly wrote nothing, such as one cancelled before it began,
        // books nothing.
        let written = match (flight.step, outcome) {
            _ if !wrote => DiskSpace::default(),
            (Step::Save, Outcome::Failed(_)) => slot.save_space(),
            (Step::Fetch, Outcome::Failed(_)) => {
                slot.fetch_space().add(DiskSpace::bytes(slot.size.disk))
            }
            _ => DiskSpace::default(),
        };
        self.disk_spent = self.disk_spent.add(written);
        if !wrote && matches!(flight.step, Step::Checkpoint | Step::Pause) {
            // Nor did it clone the disk or have the guest trim it, so what
            // it booked for the guest's writes meanwhile stood for nothing:
            // it is not kept until the next reading, as what a booking
            // stops standing for is. What the guest may write to its own
            // disk stays booked.
            slot.local_disk.booked = slot
                .local_disk
                .booked
                .saturating_sub(slot.checkpoint_need());
        } else if matches!(flight.step, Step::Pause | Step::Fetch) {
            // A pause trimmed the disk; a fetch replaced it. Until measured
            // again, either may grow by its whole bound, also once it wakes.
            slot.local_disk.growth = slot.size.disk;
        }
        let before = slot.state;
        let backoff = if flight.step.wakes() {
            &self.policy.wake_backoff
        } else {
            &self.policy.sleep_backoff
        };
        let settled = slot.settle_step(flight.step, outcome, now, backoff);
        if let Some(notice) = settled.notice {
            out.push(Action::Notify {
                sandbox: id,
                notice,
            });
        }
        if outcome == Outcome::Failed(Failure::Unsavable) {
            self.unsavable(id, out);
        }
        let Some(slot) = self.sandboxes.get_mut(&id) else {
            return;
        };
        let mut lost = settled.lost;
        if std::mem::take(&mut slot.process_lost) {
            let (state, lost_now) = slot.state.without_process();
            slot.state = state;
            lost |= lost_now;
        }
        if !slot.state.level.has_process() {
            slot.renew();
        }
        // What its local copy held is freed once the copy is gone, which
        // only the next reading shows, and is unknown once it wakes, until
        // measured again.
        if !matches!(slot.state.level, Level::Saved | Level::Archived) {
            let copy = core::mem::take(&mut slot.local_disk.copy);
            if slot.state.level == Level::Remote && before.level != Level::Remote {
                self.disk_freed = self.disk_freed.add(copy);
            }
        }
        // A restart whose memory image cannot be forgotten, as while the
        // store is out of reach, ends: the sandbox wakes from its last
        // save rather than not at all.
        if flight.step == Step::Forget
            && matches!(outcome, Outcome::Failed(_))
            && slot.state.memory_saved
        {
            slot.restart = None;
        }
        if lost {
            slot.retry = None;
            if slot.restart.is_none() {
                out.push(Action::Notify {
                    sandbox: id,
                    notice: Notice::MemoryLost,
                });
            }
        }
        if slot.floor != Level::Running && slot.state.level >= slot.floor {
            self.pending_relief = self.pending_relief.saturating_sub(slot.floor_relief);
            self.settled_relief = self.settled_relief.saturating_add(slot.floor_relief);
            slot.floor = Level::Running;
            slot.floor_relief = 0;
        }
        // A request to sleep made while the sandbox is wanted awake applies
        // once it is awake again. A wake passes through deeper levels on its
        // way up, such as Archived after a fetch, and a sleep step asked to
        // stop for a wake may still finish, so only a sleep step that leaves
        // nobody waiting settles the request.
        slot.expire_holds(now);
        if !flight.step.wakes() && !slot.wants_awake() && slot.state.level >= slot.requested {
            slot.requested = Level::Running;
        }
        if slot.state != before {
            out.push(state_notice(id, slot));
        }
        self.mark(id);
    }

    fn remove(&mut self, id: SandboxId, out: &mut Vec<Action>) {
        let percent = self.compressed_percent();
        self.creating.remove(&id);
        let Some(slot) = self.sandboxes.remove(&id) else {
            return;
        };
        // Its VM, if any, holds its memory until the host agent has ended
        // it, after any step still running for it; a first wake booked but
        // not started holds nothing.
        let held = slot.vm_occupies(percent);
        let claim = slot.squeeze.claim();
        if held > 0 {
            *self.unmanaged.entry(id).or_default() += held;
            if slot.awake_or_waking() {
                // Its VM may go on running until it is ended.
                *self.unmanaged_cpu.entry(id).or_default() += slot.size.cpu;
            }
            if claim > 0 {
                *self.removed_claims.entry(id).or_default() += claim;
            }
        } else {
            self.unread_claims += claim;
        }
        if let Some(flight) = slot.in_flight {
            // Only a step still counted against its limit has a place to
            // give back when it finishes.
            if flight.throttled {
                self.orphans.insert(flight.op, flight.step);
            }
            if !flight.cancel_sent {
                out.push(Action::Cancel {
                    sandbox: id,
                    op: flight.op,
                    gives_way: false,
                });
            }
        }
        if let Some((step, key)) = slot.queued {
            self.queues[step.index()].remove(&key);
        }
        if let Some(at) = slot.timer {
            self.timers.remove(&(at, id));
        }
        self.refused.remove(&id);
        self.pending_relief = self.pending_relief.saturating_sub(slot.floor_relief);
        // What it booked on disk, as of its last reconcile or since, stays
        // booked while its VM or step may still write.
        self.book_removed(id, slot.local_disk.booked.max(slot.disk_booking()));
        out.push(Action::Destroy { sandbox: id });
    }

    fn mark(&mut self, id: SandboxId) {
        if let Some(slot) = self.sandboxes.get_mut(&id)
            && !slot.dirty
        {
            slot.dirty = true;
            self.dirty.push(id);
        }
    }

    fn fire_timers(&mut self, now: At) {
        while let Some(&(at, id)) = self.timers.first() {
            if at > now {
                break;
            }
            self.timers.pop_first();
            if let Some(slot) = self.sandboxes.get_mut(&id) {
                slot.timer = None;
            }
            self.mark(id);
        }
    }

    fn reconcile_dirty(&mut self, now: At, out: &mut Vec<Action>) {
        let mut dirty = std::mem::take(&mut self.dirty);
        for id in dirty.drain(..) {
            self.reconcile(id, now, out);
        }
        self.dirty = dirty;
    }

    /// Brings one sandbox's derived state up to date: wake bookkeeping,
    /// cancellation, its queue entry and its timer.
    fn reconcile(&mut self, id: SandboxId, now: At, out: &mut Vec<Action>) {
        let Some(slot) = self.sandboxes.get_mut(&id) else {
            return;
        };
        slot.dirty = false;
        slot.expire_holds(now);
        self.settle_squeeze(id, out);
        self.settle_restart(id, out);
        self.settle_checkpoint(id, now, out);
        let Some(slot) = self.sandboxes.get_mut(&id) else {
            return;
        };
        slot.settle_room();
        slot.settle_first_wake(now);
        // A checkpoint leaves the VM running, so a sandbox under one is
        // already awake: a use meanwhile wakes nothing.
        if slot.state.level == Level::Running
            && slot
                .in_flight
                .is_none_or(|flight| flight.step == Step::Checkpoint)
        {
            slot.wake = None;
        } else if slot.wake.is_none() && !slot.holds.is_empty() && slot.room != WakeRoom::Refused {
            slot.wake = Some(Wake {
                priority: Priority::Interactive,
                since: now,
            });
        }
        if slot.wants_awake() {
            if slot.floor != Level::Running {
                self.pending_relief = self.pending_relief.saturating_sub(slot.floor_relief);
                slot.floor = Level::Running;
                slot.floor_relief = 0;
            }
            // A checkpoint is for a sandbox in use: it goes on, and the VM
            // runs again as soon as its state is captured.
            if let Some(flight) = &mut slot.in_flight
                && !flight.step.wakes()
                && flight.step != Step::Checkpoint
                // A restart forgets its memory image before it wakes.
                && !(slot.restart.is_some() && flight.step == Step::Forget)
                && !flight.cancel_sent
            {
                flight.cancel_sent = true;
                out.push(Action::Cancel {
                    sandbox: id,
                    op: flight.op,
                    gives_way: false,
                });
            }
        } else if let Some(flight) = &mut slot.in_flight
            && !flight.cancel_sent
            && match flight.step {
                // Archiving frees no memory and is not needed to free it,
                // so it must not hold up the memory pressure demands. It
                // starts again from the saved copy once the pressure is
                // relieved.
                Step::Archive => slot.floor != Level::Running,
                // Nor may a checkpoint hold up any sleep, demanded or asked
                // for: the sleep keeps a copy of its own, and the sandbox
                // is checkpointed again once it runs again.
                Step::Checkpoint => slot.floor.max(slot.requested) != Level::Running,
                _ => false,
            }
        {
            flight.cancel_sent = true;
            out.push(Action::Cancel {
                sandbox: id,
                op: flight.op,
                gives_way: false,
            });
        }
        let wanted = slot
            .next_step(now)
            .map(|step| (step, slot.queue_key(id, step, now)));
        if wanted != slot.queued {
            if let Some((step, key)) = slot.queued {
                self.queues[step.index()].remove(&key);
            }
            if let Some((step, key)) = wanted {
                self.queues[step.index()].insert(key);
            }
            slot.queued = wanted;
        }
        if !self.suspended
            && let Some(bytes) = slot.balloon_due(now)
        {
            let request = BalloonRequest(self.next_balloon);
            self.next_balloon += 1;
            slot.balloon_request = request;
            out.push(Action::Balloon {
                sandbox: id,
                bytes,
                request,
            });
        }
        let deadline = slot.next_deadline(now);
        if deadline != slot.timer {
            if let Some(at) = slot.timer {
                self.timers.remove(&(at, id));
            }
            if let Some(at) = deadline {
                self.timers.insert((at, id));
            }
            slot.timer = deadline;
        }
        self.rebook_disk(id);
    }

    /// Starts queued steps while their limits allow, wake steps first,
    /// and wakes that need memory only while it fits; see
    /// [`crate::Admission`]. Returns whether other sandboxes must be
    /// reconciled because of it.
    fn admit(&mut self, now: At, out: &mut Vec<Action>) -> bool {
        let mut left = self.left(now);
        let mut changed = false;
        for step in Step::ALL {
            if let Some(left) = left.as_mut().filter(|_| admission::needs_memory(step)) {
                changed |= self.admit_measured(now, step, left, out);
            } else if step == Step::Checkpoint {
                self.admit_checkpoints(now, left.as_mut(), out);
            } else {
                let index = step.index();
                let limit = self.policy.limits.get(step);
                while self.in_flight[index] < limit {
                    let Some(key) = self.queues[index].pop_first() else {
                        break;
                    };
                    self.start(step, key, out);
                }
            }
            self.lend(step, out);
        }
        changed
    }

    /// Lends places under `step`'s limit to work outside sandboxes, after
    /// every sandbox's step of its kind, in the order asked.
    fn lend(&mut self, step: Step, out: &mut Vec<Action>) {
        let index = step.index();
        let limit = self.policy.limits.get(step);
        while self.in_flight[index] < limit && self.queues[index].is_empty() {
            let Some(loan) = self.borrowers[index].pop_front() else {
                break;
            };
            self.in_flight[index] += 1;
            self.lent.insert(loan, step);
            out.push(Action::Lend { loan });
        }
    }

    /// Starts `step` for the sandbox of `key`, already taken off its queue.
    fn start(&mut self, step: Step, key: QueueKey, out: &mut Vec<Action>) {
        let Some(slot) = self.sandboxes.get_mut(&key.sandbox) else {
            return;
        };
        debug_assert_eq!(slot.queued, Some((step, key)));
        slot.queued = None;
        // The engine lets the balloon go before the VM pauses, but may not
        // manage to, and a restored VM has the balloon its image had: it
        // is set again once the VM runs. A balloon its VM confirmed let go
        // stays known so: letting it go again changes nothing, an older
        // setting cannot land after it (the engine applies them in the
        // order asked), a new VM process starts with a clean slate anyway,
        // and a step declined before its work began, such as an idle pause
        // while a command runs, does not have it set again each time.
        slot.balloon = None;
        if slot.balloon_taken != Some(0) {
            slot.balloon_sent = None;
            slot.balloon_taken = None;
        }
        // Every pause and resume sets the VM's memory bounds back to its
        // request and no high, a checkpoint's too, however quickly they
        // come and go: they are asked again once it runs with no step on
        // it (ADR 24).
        slot.bound = None;
        if admission::needs_memory(step) {
            slot.room = WakeRoom::Admitted;
            // Only a memory image can keep filling after Fetch. The disk
            // and profile are whole before a files-only sandbox boots.
            slot.local_disk.hydrating |=
                slot.state.level == Level::Remote && slot.state.memory_saved;
        }
        let op = OpId(self.next_op);
        self.next_op += 1;
        slot.in_flight = Some(InFlight {
            op,
            step,
            cancel_sent: false,
            gives_way: false,
            throttled: true,
        });
        self.in_flight[step.index()] += 1;
        out.push(Action::Start {
            sandbox: key.sandbox,
            op,
            step,
        });
        // A wake books more from now on: record it, so what it later stops
        // booking is counted from there.
        self.rebook_disk(key.sandbox);
    }
}

fn state_notice(sandbox: SandboxId, slot: &Sandbox) -> Action {
    Action::Notify {
        sandbox,
        notice: Notice::State(slot.state),
    }
}
