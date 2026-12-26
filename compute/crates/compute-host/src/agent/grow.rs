//! Making a sandbox's disk longer where it is
//! ([`crate::protocol::Request::GrowDisk`], ADR 49), while its VM runs or
//! while it sleeps, without moving it or ending anything in it.
//!
//! The host's disk book takes the longer disk first: the growth is refused
//! unless it fits, and once it does, an awake VM books what its guest may
//! now write before the guest can learn of it. One that fits only once
//! disk relief frees what the host keeps only to go faster, such as idle
//! sandboxes' local copies, books that as wanted, so relief frees it, and
//! waits for the next disk reading, as a create does. Then, off the agent's loop,
//! the disk's file is lengthened, its new end a hole that takes nothing
//! until written, and made durable; the record vouches for the length
//! next, as for a create's longer disk; and only then is a VM it has told
//! its drive grew, so its guest grows its file system as it runs. A
//! sandbox with no VM learns the length at its next wake (see
//! [`crate::step`]'s `tell_disk_length`), and one whose disk is only in
//! the store at its next fetch, which lengthens it to the recorded length.
//!
//! Steps of the sandbox the core starts meanwhile wait for it, as they
//! wait for a dead VM's teardown, so no save or wake sees the disk half
//! done; one under way refuses it as busy, and the caller asks again.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;

use compute_core::{CreateRoom, DiskSpace, Input};
use compute_engine::{Engine, EngineError};

use super::disk::{AfterReading, unwanted};
use super::{Command, Event, Handle, HostAgent, HostError, Reply};
use crate::protocol::{Id, MAX_DISK_MIB};
use crate::state::{Change, Disk, Records};
use crate::store::Store;

impl Handle {
    /// Makes sandbox `id`'s disk at least `disk_mib` MiB long where it is;
    /// see [`crate::protocol::Request::GrowDisk`].
    pub async fn grow_disk(&self, id: Id, disk_mib: u32) -> Result<(), HostError> {
        self.ask(|reply| Command::GrowDisk {
            id,
            disk_mib,
            reply,
        })
        .await?
    }
}

/// One lengthening, carried out off the agent's loop.
struct Growth {
    id: Id,
    disk_mib: u32,
    /// The length the disk is to have.
    length: u64,
    /// Its file, when it is on this host.
    file: Option<PathBuf>,
    records: Arc<Records>,
    /// Tells its VM, if it has one, that its drive grew.
    tell: Option<Telling>,
}

/// The VMM being told a drive grew, sent once polled.
type Telling = Pin<Box<dyn Future<Output = Result<(), EngineError>> + Send>>;

impl Growth {
    async fn run(self) -> Result<(), HostError> {
        let Self {
            id,
            disk_mib,
            length,
            file,
            records,
            tell,
        } = self;
        if let Some(file) = file {
            tokio::task::spawn_blocking(move || crate::layout::lengthen_jailed(&file, length))
                .await
                .map_err(|error| HostError::Io(error.to_string()))?
                .map_err(|error| {
                    HostError::Io(format!("could not lengthen sandbox {id}'s disk: {error}"))
                })?;
        }
        records
            .amend(id, Change::new().disk_length(disk_mib, length))
            .await?;
        if let Some(tell) = tell {
            tell.await.map_err(|error| {
                HostError::Io(format!(
                    "sandbox {id}'s disk is longer, but its VM was not told: {error}"
                ))
            })?;
        }
        Ok(())
    }
}

impl<E: Engine, S: Store> HostAgent<E, S> {
    /// Makes sandbox `id`'s disk at least `disk_mib` MiB long where it is,
    /// answering `reply` once it is and its VM, if it has one, was told. A
    /// growth that fits only once disk relief is in waits for the next
    /// disk reading, and is taken up again then.
    pub(super) fn grow_disk(&mut self, id: Id, disk_mib: u32, reply: Reply<()>) {
        let growth = match self.growth(id, disk_mib) {
            Ok(Some(growth)) => growth,
            Ok(None) => {
                self.after_reading(AfterReading::Grow(id, disk_mib, reply));
                return;
            }
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        };
        tracing::info!(%id, disk_mib, length = growth.length, "lengthening a disk where it is");
        self.growing.insert(id.0);
        let events = self.events_tx.clone();
        tokio::spawn(async move {
            let result = growth.run().await;
            let _ = events.send(Event::DiskGrown { id, result, reply });
        });
    }

    /// Why sandbox `id`'s disk cannot be made longer now, if it cannot.
    fn growth_refused(&self, id: Id, disk_mib: u32) -> Option<HostError> {
        if disk_mib > MAX_DISK_MIB {
            return Some(HostError::Invalid(format!(
                "a disk of {disk_mib} MiB is longer than the most a sandbox may ask for, \
                 {MAX_DISK_MIB} MiB"
            )));
        }
        if self.blocked.contains_key(&id.0) {
            return Some(self.blocked_error(id));
        }
        if self.handing_off.contains_key(&id.0) {
            return Some(HostError::HandingOff(id));
        }
        let busy = self.destroying.contains_key(&id.0) || self.settling(id);
        let Some(record) = self.records.get(id) else {
            return Some(if busy {
                HostError::Busy(id)
            } else {
                HostError::NotFound(id)
            });
        };
        let slot = self.slots.get(&id.0).filter(|slot| !slot.destroy);
        if busy || record.removing || slot.is_none() {
            return Some(HostError::Busy(id));
        }
        if self.core.sandbox(id.0).is_none_or(|view| view.broken) {
            return Some(HostError::Broken(id));
        }
        // A step, or a dead VM's teardown, holds its disk; or it is being
        // lengthened already, or waits for room to be.
        if slot.is_some_and(|slot| slot.op.is_some() || slot.deferred.is_some())
            || self.tearing_down.contains_key(&id.0)
            || self.growing.contains(&id.0)
            || self.growth_waits(id)
        {
            return Some(HostError::Busy(id));
        }
        None
    }

    /// Whether a growth of sandbox `id`'s disk waits for a disk reading.
    fn growth_waits(&self, id: Id) -> bool {
        self.after_reading
            .iter()
            .any(|work| matches!(work, AfterReading::Grow(waiting, ..) if *waiting == id))
    }

    /// Books the longer disk of sandbox `id`, if it fits, and makes the
    /// lengthening that follows. `None` if it fits only once disk relief
    /// is in: what it needs is booked as wanted meanwhile (see
    /// [`Input::Wants`]), so relief frees it and nothing else takes it.
    fn growth(&mut self, id: Id, disk_mib: u32) -> Result<Option<Growth>, HostError> {
        if let Some(error) = self.growth_refused(id, disk_mib) {
            return Err(error);
        }
        let (Some(record), Some(slot)) = (self.records.get(id), self.slots.get(&id.0)) else {
            return Err(HostError::NotFound(id));
        };
        let file = (record.disk == Disk::Local).then(|| slot.paths.disk.clone());
        let found = match &file {
            Some(file) => std::fs::symlink_metadata(file)
                .map_err(|error| HostError::Io(format!("reading sandbox {id}'s disk: {error}")))?
                .len(),
            None => record.allocation.disk_bytes.unwrap_or(0),
        };
        let length = found.max(u64::from(disk_mib) << 20);
        let before = self.record_size(&record).disk;
        let after = self.size(&record.config, Some(length)).disk.max(before);
        let extra = after - before;
        if extra > 0 {
            let disk = DiskSpace {
                bytes: extra,
                inodes: 0,
            };
            match self.core.disk_room_for(self.now(), id.0, disk) {
                CreateRoom::Fits => {}
                CreateRoom::AwaitsReading(..) => {
                    self.want_disk(id.0, disk, false);
                    return Ok(None);
                }
                CreateRoom::Short(resource, needed, free) => {
                    return Err(HostError::HostFull {
                        id,
                        resource,
                        needed,
                        free,
                    });
                }
            }
            self.inputs([
                unwanted(id.0),
                Input::DiskBound {
                    sandbox: id.0,
                    bytes: after,
                },
            ]);
        }
        let slot = self.slots.get(&id.0).ok_or(HostError::NotFound(id))?;
        let tell = slot
            .vm
            .as_ref()
            .map(|live| Box::pin(self.engine.resize_drives(&live.vm, &slot.spec)) as Telling);
        Ok(Some(Growth {
            id,
            disk_mib,
            length,
            file,
            records: Arc::clone(&self.records),
            tell,
        }))
    }

    /// The lengthening of sandbox `id`'s disk ended with `result`: its disk
    /// book keeps the length its record vouches for, booking all of it
    /// until its disk is measured again, and the steps that waited go on.
    pub(super) fn disk_grown(&mut self, id: Id, result: Result<(), HostError>, reply: Reply<()>) {
        self.growing.remove(&id.0);
        if self.slots.contains_key(&id.0)
            && let Some(record) = self.records.get(id)
        {
            // Its file is longer, and holds what it held: readings of it so
            // far, one taken before it grew among them, no longer stand for
            // it, so it books its whole bound until it is measured again,
            // as after a capture.
            self.disks.changed(id.0);
            let bytes = self.record_size(&record).disk;
            self.inputs([
                Input::DiskBound {
                    sandbox: id.0,
                    bytes,
                },
                Input::DiskGrowth {
                    sandbox: id.0,
                    bytes,
                },
            ]);
        }
        match &result {
            Ok(()) => tracing::info!(%id, "disk lengthened where it is"),
            Err(error) => tracing::warn!(%id, %error, "disk not lengthened"),
        }
        let _ = reply.send(result);
        if self.tearing_down.contains_key(&id.0) {
            // What waits goes on once the teardown is done.
            return;
        }
        let Some(slot) = self.slots.get_mut(&id.0) else {
            return;
        };
        if let Some(step) = slot.deferred.take() {
            if let Some(op) = slot.op.as_ref().map(|running| running.op) {
                self.spawn_job(id, op, step);
            }
        } else if slot.destroy && slot.op.is_none() {
            self.destroy_now(id);
        }
    }
}
