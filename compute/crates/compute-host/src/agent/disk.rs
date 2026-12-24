//! What sandboxes, and the agent's own work, may still write to local
//! disk, for the decision core's disk book (see [`compute_core::Host::disk`]).
//!
//! Besides saves, which the core sizes by itself, three kinds of writes
//! can fill the disk: a guest writing to its disk while its VM runs, a wake
//! from object storage writing its local copy while its pager fills the
//! memory image, and copies the agent makes, such as a new sandbox's first
//! files and a ready sandbox's fill. A full disk blocks the very saves that
//! relieve memory, so each is booked before it can write and stays booked
//! until a disk reading shows what it wrote.
//!
//! Work short of disk by no more than what such bookings stood for since
//! the last reading may yet fit (see
//! [`compute_core::Host::disk_awaits_reading`]): it waits for the next
//! reading, about a second away, which decides it.
//!
//! So does work that fits only once disk relief frees what the host keeps
//! without needing it (ADR 30; see [`super::relief`]): it books what it
//! waits for ([`compute_core::Input::Wants`]), which has the core free
//! that, and the readings after decide it.
//!
//! A guest also frees space while its VM runs, since its disk takes
//! discards: the space comes back to the host's disk, but stays the
//! guest's to take again. A guest may free and write at any moment, and
//! the disk reading and the disks cannot be read at one instant, so each
//! running disk is read after the disk reading and also books what its
//! VMM wrote, and the pages it dirtied, from just before that reading
//! until every write it had started by the disk's read has returned (see
//! [`HostAgent::disk_growth_readings`]).
//!
//! A sandbox may ask for a longer disk than its image's
//! ([`SandboxConfig::disk_mib`]): its copy is made that long at once, the
//! new end a hole its guest's file system grows into, and it is booked at
//! that length like any disk.

use std::path::{Path, PathBuf};
use std::time::Duration;

use compute_core::{DiskSpace, Input, Level, Outcome, SandboxId, Step};
use compute_engine::{Engine, VmSpec, Writes};
use tokio::task::JoinSet;

use crate::disk_growth;
use crate::layout::{Paths, copy_size, vm_spec};
use crate::protocol::SandboxConfig;
use crate::state::Record;
use crate::store::{Claimed, ImageSize, OwnerEpoch, Store};

use super::disk_meter::{Growth, RunningDisk};
use super::{Going, HostAgent, HostError, Reply};
use crate::protocol::{Id, ImageId};

/// Inodes a new sandbox's or a ready sandbox's files take at most: its
/// directories, disk, kernel link, image files and record, with room to
/// spare.
pub(super) const FIRST_FILES_INODES: u64 = 32;

/// The most one write call may take of the host's disk beyond the bytes it
/// writes. A file system widens a write to whole blocks at each end, XFS
/// a write over shared blocks to whole copy-on-write extents (128 KiB by
/// default), and each sets blocks aside for the extent map; 1 MiB covers
/// them with room to spare.
const WRITE_SLACK: u64 = 1 << 20;

/// The smallest page a host has: what its VMM dirtied, counted in these,
/// is never fewer pages than it dirtied.
const PAGE: u64 = 4096;

/// The most one page a VMM dirties may take of the host's disk. A discard
/// over part of a block, which takes no write call, zeroes the rest of the
/// block in its page, and XFS writes a shared block's page to a new whole
/// copy-on-write extent (128 KiB by default), setting blocks aside for its
/// map; 256 KiB covers them with room to spare. Pages that write calls
/// dirty count again here, so this bounds, not estimates.
const DIRTIED_SLACK: u64 = 256 << 10;

/// The most `wrote` may have taken of the host's disk.
fn may_have_taken(wrote: Writes) -> u64 {
    let pages = wrote.dirtied.div_ceil(PAGE);
    wrote
        .bytes
        .saturating_add(wrote.calls.saturating_mul(WRITE_SLACK))
        .saturating_add(pages.saturating_mul(DIRTIED_SLACK))
}

/// How long a sample waits for running VMs' writes to return (see
/// [`Engine::settle_writes`]). A VM whose writes have not by then books
/// all its disk may take, for that reading.
const SETTLE_WITHIN: Duration = Duration::from_millis(100);

pub(super) use crate::layout::lengthen;

/// Ends what work named `key` waited for disk relief to free, if it did
/// (see [`Input::Wants`]): it goes on, booking what it writes, or ends.
pub(super) fn unwanted(key: SandboxId) -> Input {
    Input::Wants {
        key,
        disk: DiskSpace::default(),
        create: false,
    }
}

/// The disk of a ready sandbox a create claims, which the claim makes as
/// long as the create asks for (see [`ClaimedDisk::lengthen`]).
#[derive(Debug)]
pub(super) struct ClaimedDisk {
    /// Its VM's spec, which names its drives.
    spec: VmSpec,
    disk: PathBuf,
    /// How long its guest was told the disk is, at its fill.
    known: Option<u64>,
}

impl ClaimedDisk {
    /// Makes the disk as long as `config` asks for, and tells the paused
    /// guest of `vm` if that is longer than it knows: the guest learns it
    /// as it next runs, and grows its file system to fit before it answers
    /// the restore notice, which says the length. Returns its length, or
    /// why it could not be done.
    pub(super) async fn lengthen<E: Engine>(
        self,
        engine: &E,
        vm: &E::Vm,
        config: &SandboxConfig,
    ) -> Result<u64, String> {
        let (disk, wanted) = (self.disk, config.clone());
        let length = tokio::task::spawn_blocking(move || {
            let found = std::fs::metadata(&disk)?.len();
            lengthen(&disk, wanted.disk_bytes(found))
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("could not lengthen its disk: {error}"))?;
        if self.known != Some(length) {
            engine
                .resize_drives(vm, &self.spec)
                .await
                .map_err(|error| error.to_string())?;
        }
        Ok(length)
    }
}

/// Work that waits for the next disk reading to say whether the disk can
/// take it.
#[derive(Debug)]
pub(super) enum AfterReading {
    /// A create whose first files and first wake may not fit; its id is
    /// reserved meanwhile.
    Create(Id, Box<SandboxConfig>, OwnerEpoch, Reply<()>),
    /// An adopt whose first wake may not fit, with whether it is from the
    /// copy's files alone; its id is reserved meanwhile.
    Adopt(Id, Box<SandboxConfig>, OwnerEpoch, bool, Reply<()>),
    /// An adopt that claimed the store's copy, as `Claimed` says, whose
    /// first wake with the copy's disk fits only once disk relief is in
    /// (see [`HostAgent::copy_claimed`]); its id is reserved meanwhile.
    Claimed(Box<Record>, Box<Claimed>, Reply<()>),
    /// The fetch of an image whose file is this large, which with what the
    /// creates waiting for it need may not fit.
    Fetch(ImageId, ImageSize),
    /// A request, under `generation` if one is named, that sandbox `id`
    /// sleep to `level` or deeper, whose save may not fit; see
    /// [`compute_core::Host::save_room`].
    Sleep(Id, Option<u64>, Level, Reply<()>),
    /// Storing sandbox `id`, which is to leave this host, as
    /// [`HostAgent::make_ready`] does of its own while it sleeps.
    Ready(Id),
    /// A hand-off of sandbox `id` under `owner`, going as asked, whose save
    /// may not fit.
    HandOff(Id, OwnerEpoch, Going, Reply<()>),
    /// A growth of sandbox `id`'s disk to `disk_mib` MiB that fits only
    /// once disk relief is in, booked as wanted meanwhile (ADR 49).
    Grow(Id, u32, Reply<()>),
}

/// What each VM had written, read just before the disk reading of a
/// sample, with whether its memory image was still being filled and the
/// headroom of disks at rest; see [`HostAgent::disk_readings`].
#[derive(Debug, Default)]
pub(super) struct BeforeReading {
    writes: Vec<(SandboxId, Option<Writes>)>,
    inputs: Vec<Input>,
}

/// When a new sandbox fits; see [`HostAgent::room_for`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Room {
    /// Now: it may be taken and its first wake booked.
    Now,
    /// Only the next disk reading can tell: it waits for that.
    AfterReading,
}

impl<E: Engine, S: Store> HostAgent<E, S> {
    /// What a disk may still grow by, only while no step or guest can
    /// change it. Callers establish that it is local and not running
    /// (including a pause that just finished). It is the latest reading of
    /// the disk if that still stands for it; for a wake's admission
    /// (`now`), else the disk read at once, within a bound; else all the
    /// disk may take (see [`super::disk_meter`]). A missing or unreadable
    /// file reads as its whole bound.
    fn resting_disk(&mut self, id: SandboxId, now: bool) -> Option<Input> {
        let slot = self.slots.get(&id)?;
        // The whole bound never books too little, so only a reading waits
        // for the disk to be left alone.
        if slot.destroy || (now && (slot.op.is_some() || self.tearing_down.contains_key(&id))) {
            return None;
        }
        let record = self.records.get(Id(id))?;
        let whole = self.record_size(&record).disk;
        let bytes = if now {
            self.stopped_growth(id, whole)
        } else {
            whole
        };
        Some(Input::DiskGrowth { sandbox: id, bytes })
    }

    /// At rest, a disk needs no running-VMM race allowance. Measure before
    /// admission, so a wake arriving before the next sample uses the file,
    /// not its whole bound. A disk just added, or left stopped by a step
    /// that just ended, books its whole bound until it is measured again
    /// (see [`super::disk_meter`]).
    pub(super) fn disk_inputs(&mut self, inputs: impl IntoIterator<Item = Input>) -> Vec<Input> {
        let mut batch = Vec::new();
        for input in inputs {
            if let Input::Add { sandbox, .. } | Input::Finished { sandbox, .. } = &input {
                self.disks.changed(*sandbox);
            }
            let (id, now) = match &input {
                Input::Touch { sandbox, .. } | Input::Hold { sandbox, .. }
                    if self.core.sandbox(*sandbox).is_some_and(|view| {
                        view.step.is_none()
                            && !matches!(view.state.level, Level::Running | Level::Remote)
                    }) =>
                {
                    (Some(*sandbox), true)
                }
                Input::Add { sandbox, state, .. }
                    if !matches!(state.level, Level::Running | Level::Remote) =>
                {
                    (Some(*sandbox), false)
                }
                Input::Finished {
                    sandbox, outcome, ..
                } if self.core.sandbox(*sandbox).is_some_and(|view| {
                    // A pause done, or any step of a stopped disk that
                    // leaves it with no VM, a wake that failed included; a
                    // disk a step leaves running is read with the running
                    // disks.
                    (*outcome == Outcome::Done && view.step == Some(Step::Pause))
                        || (matches!(view.state.level, Level::Saved | Level::Archived)
                            && self
                                .slots
                                .get(sandbox)
                                .is_some_and(|slot| slot.vm.is_none()))
                }) =>
                {
                    // A wake already waiting is decided with this batch:
                    // it reads the disk as a wake asked for now does.
                    let waiting = self
                        .core
                        .sandbox(*sandbox)
                        .is_some_and(|view| view.wants_awake);
                    (Some(*sandbox), waiting)
                }
                _ => (None, false),
            };
            let reading = id.and_then(|id| self.resting_disk(id, now));
            if matches!(input, Input::Add { .. } | Input::Finished { .. }) {
                batch.push(input);
                batch.extend(reading);
            } else {
                batch.extend(reading);
                batch.push(input);
            }
        }
        batch
    }

    /// The disk of ready sandbox `record`, for a claim of it.
    pub(super) fn claimed_disk(&self, record: &Record) -> ClaimedDisk {
        let paths = Paths::of(&self.root, record);
        ClaimedDisk {
            spec: vm_spec(record, &paths, &self.images),
            disk: paths.disk,
            known: record.allocation.disk_bytes,
        }
    }

    /// How long `image`'s disk is, or the base image's: the base image's
    /// length when the agent started if it cannot be read now.
    fn image_length(&self, image: Option<ImageId>) -> u64 {
        std::fs::metadata(self.image_path(image)).map_or(self.base_length, |found| found.len())
    }

    /// The most a sandbox's disk, a copy of `image` or the base image, may
    /// take: its length in whole allocation units, and the blocks that map
    /// them (see [`disk_growth::disk_bound`]). The base image's length when
    /// the agent started, if the image's cannot be read now.
    pub(super) fn disk_bound(&self, image: Option<ImageId>) -> u64 {
        disk_growth::disk_bound(self.image_length(image), self.allocation_unit)
    }

    /// The most a new sandbox of `config` may take of its disk: its
    /// image's grown to the length `config` asks for, if longer (see
    /// [`SandboxConfig::disk_bytes`]), as [`Self::disk_bound`] counts it.
    pub(super) fn new_disk_bound(&self, config: &SandboxConfig) -> u64 {
        let length = config.disk_bytes(self.image_length(config.image));
        disk_growth::disk_bound(length, self.allocation_unit)
    }

    /// What each sandbox with a VM has written, and whether its memory
    /// image is still being filled from object storage, and what each image
    /// fetch still has to write. Read just before the disk reading of the
    /// same sample, which then shows what the fill or fetch wrote; the
    /// disks themselves are read after it, by
    /// [`Self::disk_growth_readings`]. Disks at rest are measured apart,
    /// off the loop (see [`super::disk_meter`]).
    pub(super) fn disk_readings(&mut self) -> BeforeReading {
        let mut before = BeforeReading {
            inputs: self.fetch_readings(),
            ..BeforeReading::default()
        };
        for (id, slot) in &self.slots {
            let Some(live) = slot.vm.as_ref() else {
                continue;
            };
            before.writes.push((*id, self.vm_writes(*id, &live.vm)));
            before.inputs.push(Input::Hydrating {
                sandbox: *id,
                hydrating: live.memory.hydrating(),
            });
        }
        before
    }

    /// The readings of `before`, with what each of its disks may still
    /// grow by as the disk reading of the same sample saw it.
    ///
    /// Each disk is read after the disk reading, which shows free any
    /// space its guest freed until then (as a trim does), so what the disk
    /// read counts that space as the guest's to take again. What the
    /// guest wrote after the disk reading, the disk's read counts as taken
    /// although the disk reading shows it free: every byte of it came
    /// through a write call of its VMM, or a page it dirtied, as a discard
    /// over part of a shared block does, that had not returned before the
    /// writes of `before` were read, and had started by the disk's read.
    /// So once every write the VMM started by then has returned, which
    /// [`Engine::settle_writes`] waits for, a second count of the VMM's
    /// writes counts all of them, and the disk books what they wrote, with
    /// [`WRITE_SLACK`] per call and [`DIRTIED_SLACK`] per page dirtied,
    /// besides what it may grow by: never less than it may grow by as the
    /// disk reading saw it.
    ///
    /// The disks are read all together, off the loop (see
    /// [`HostAgent::read_running_disks`]), and only then are their writes
    /// settled. One not read in time goes by its latest reading, whose
    /// bound holds as the disk is now, so what is said above holds for it
    /// too; one read late counts its VM's writes from before that reading.
    /// A disk with no reading that stands for it, or whose VM's writes
    /// cannot be counted or do not return within [`SETTLE_WITHIN`], books
    /// all it may take, its whole bound, for this reading.
    pub(super) async fn disk_growth_readings(&mut self, before: BeforeReading) -> Vec<Input> {
        let disks = before
            .writes
            .iter()
            .filter_map(|(id, wrote)| {
                Some(RunningDisk {
                    id: *id,
                    path: self.slots.get(id)?.paths.disk.clone(),
                    wrote: (*wrote)?,
                })
            })
            .collect();
        let mut growths = self.read_running_disks(disks).await;
        let mut readings = before.inputs;
        let mut read: Vec<(SandboxId, Option<u64>, Vec<Growth>)> = Vec::new();
        let mut settling = JoinSet::new();
        for (id, _) in before.writes {
            let Some(slot) = self.slots.get(&id) else {
                continue;
            };
            let whole = self
                .records
                .get(crate::protocol::Id(id))
                .map(|record| self.record_size(&record).disk);
            let growth = growths.remove(&id);
            if let (Some(growth), Some(live)) = (growth, slot.vm.as_ref()) {
                // Sent once polled, so after the disk's read.
                let settled = self.engine.settle_writes(&live.vm);
                let index = read.len();
                settling.spawn(async move { (index, settled.await) });
                read.push((id, whole, growth));
            } else {
                read.push((id, whole, Vec::new()));
            }
        }
        let mut wrote: Vec<Option<Writes>> = vec![None; read.len()];
        let deadline = tokio::time::Instant::now() + SETTLE_WITHIN;
        while let Ok(Some(joined)) = tokio::time::timeout_at(deadline, settling.join_next()).await {
            let Ok((index, settled)) = joined else {
                continue;
            };
            let (id, ..) = read[index];
            match settled {
                Ok(()) => {
                    wrote[index] = self
                        .slots
                        .get(&id)
                        .and_then(|slot| slot.vm.as_ref())
                        .and_then(|live| self.vm_writes(id, &live.vm));
                }
                Err(error) => tracing::debug!(
                    sandbox = %crate::protocol::Id(id),
                    %error,
                    "could not wait for a VM's writes to return"
                ),
            }
        }
        // Those still waiting book their whole bound; their requests end.
        settling.abort_all();
        for ((id, whole, growths), wrote) in read.into_iter().zip(wrote) {
            let least = growths
                .iter()
                .filter_map(|growth| {
                    let taken = may_have_taken(wrote?.since(growth.since));
                    self.disks.keep_running(id, growth, taken);
                    // No disk takes more than its whole bound.
                    let most = whole.unwrap_or(0).max(growth.bound);
                    Some(growth.left.saturating_add(taken).min(most))
                })
                .min();
            // Gone meanwhile: nothing of it is left to book.
            let Some(bytes) = least.or(whole) else {
                continue;
            };
            readings.push(Input::DiskGrowth { sandbox: id, bytes });
        }
        readings
    }

    /// What the VM of sandbox `id` has written, if it can be read; see
    /// [`Engine::writes`].
    fn vm_writes(&self, id: SandboxId, vm: &E::Vm) -> Option<Writes> {
        self.engine
            .writes(vm)
            .inspect_err(|error| {
                tracing::debug!(
                    sandbox = %crate::protocol::Id(id),
                    %error,
                    "could not read what a VM has written"
                );
            })
            .ok()
    }

    /// What a new sandbox's first files may write: a copy of its
    /// template's disk where it has one, otherwise of its image (`image`
    /// or the base image), whichever is larger since a stale template
    /// falls back to the image, as [`copy_size`] counts them; the
    /// template's memory and state are shared by hard link. A source that
    /// cannot be read counts at the most a disk may take.
    pub(super) fn first_files_disk(
        &self,
        image: Option<ImageId>,
        template: Option<&Path>,
    ) -> DiskSpace {
        let unit = self.allocation_unit;
        let copy =
            |source: &Path| copy_size(source, unit).unwrap_or_else(|_| self.disk_bound(image));
        let bytes = template.map_or(0, copy).max(copy(&self.image_path(image)));
        DiskSpace {
            bytes,
            inodes: FIRST_FILES_INODES,
        }
    }

    /// Books `disk` that work named `key` waits for disk relief to free
    /// (see [`Input::Wants`]), so the core frees it and nothing else takes
    /// it; `create` says whether for a new sandbox.
    pub(super) fn want_disk(&mut self, key: SandboxId, disk: DiskSpace, create: bool) {
        self.input(Input::Wants { key, disk, create });
    }

    /// Has `work` wait for the next disk reading.
    pub(super) fn after_reading(&mut self, work: AfterReading) {
        if let AfterReading::Create(id, ..) | AfterReading::Adopt(id, ..) = &work {
            self.preparing.insert(id.0);
        }
        self.after_reading.push(work);
    }

    /// Takes up again, after a disk reading, the work that waited for one.
    /// What each waited for stays booked until it is booked as its own or
    /// refused, and counts as free for its own check. Were it let go
    /// first, the core would give the room to a checkpoint waiting for it,
    /// the very one that gave way, and the work would wait again.
    pub(super) fn resume_after_reading(&mut self) {
        for work in std::mem::take(&mut self.after_reading) {
            match work {
                AfterReading::Create(id, config, owner, reply) => {
                    self.preparing.remove(&id.0);
                    self.create_fresh(id, *config, owner, reply);
                }
                AfterReading::Adopt(id, config, owner, from_files, reply) => {
                    self.preparing.remove(&id.0);
                    self.adopt(id, *config, owner, from_files, reply);
                    self.unwanted_unless_waiting(id);
                }
                AfterReading::Claimed(record, claimed, reply) => {
                    self.copy_claimed(*record, *claimed, reply);
                }
                AfterReading::Fetch(image, size) => self.image_sized(image, Ok(Some(size))),
                AfterReading::Sleep(id, generation, level, reply) => {
                    self.sleep(id, generation, level, reply);
                }
                // Only if it still sleeps: it may have woken meanwhile.
                AfterReading::Ready(id) => self.make_ready(id),
                AfterReading::HandOff(id, owner, going, reply) => {
                    self.hand_off(id, owner, going, reply);
                }
                AfterReading::Grow(id, disk_mib, reply) => {
                    self.grow_disk(id, disk_mib, reply);
                    self.unwanted_unless_waiting(id);
                }
            }
        }
    }

    /// Lets go what sandbox `id`'s adopt or growth waited for, unless it
    /// waits for the next reading again.
    fn unwanted_unless_waiting(&mut self, id: Id) {
        let waits = self.after_reading.iter().any(|work| {
            matches!(work, AfterReading::Adopt(waiting, ..) | AfterReading::Grow(waiting, ..) if *waiting == id)
        });
        if !waits {
            self.input(unwanted(id.0));
        }
    }

    /// Refuses with `error` the work that waits for a disk reading, none of
    /// which has started: its creates and adopts, and those waiting for
    /// its fetches, sleeps and hand-offs. It frees the ids of the creates
    /// and adopts, and the room its creates held.
    pub(super) fn refuse_after_reading(&mut self, error: &HostError) {
        for work in std::mem::take(&mut self.after_reading) {
            match work {
                AfterReading::Create(id, _, _, reply) => {
                    self.preparing.remove(&id.0);
                    self.first_wake_unbooked(id);
                    let _ = reply.send(Err(error.clone()));
                }
                AfterReading::Adopt(id, _, _, _, reply) => {
                    self.preparing.remove(&id.0);
                    self.input(unwanted(id.0));
                    let _ = reply.send(Err(error.clone()));
                }
                AfterReading::Claimed(record, _, reply) => {
                    // Its first wake and what it waited for are unbooked.
                    let (id, ordinal) = (record.id, record.ordinal);
                    self.prepared(id, ordinal, Err(error.clone()), reply, None, None);
                }
                AfterReading::Fetch(image, _) => self.fetch_ended(image, &Err(error.clone())),
                AfterReading::Sleep(.., reply) | AfterReading::HandOff(.., reply) => {
                    let _ = reply.send(Err(error.clone()));
                }
                AfterReading::Ready(_) => {}
                AfterReading::Grow(id, _, reply) => {
                    self.input(unwanted(id.0));
                    let _ = reply.send(Err(error.clone()));
                }
            }
        }
    }

    /// What a ready sandbox's fill may write until it is ready: its copy of
    /// the template's disk and what its guest writes to it until then,
    /// together never more than the most a disk may take.
    pub(super) fn fill_disk(&self, image: Option<ImageId>) -> DiskSpace {
        DiskSpace {
            bytes: self.disk_bound(image),
            inodes: FIRST_FILES_INODES,
        }
    }
}
