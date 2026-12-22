//! What a step tells the guest, over its notice port (see
//! [`crate::restore_notice`]): that it was restored, and to write its disks
//! out before it is saved; and, through its VMM, that its disk grew.

use std::time::{Duration, Instant};

use compute_core::{Failure, Outcome};
use compute_engine::{Engine, EngineError};

use super::Job;
use crate::image::Verified;
use crate::observe::notes;
use crate::restore_notice::{ask_running, ask_sync, tell_restored};
use crate::state::{Change, Identity};
use crate::store::Store;

/// How long a restore keeps trying to tell the guest of it. A listening
/// guest answers in milliseconds, but only once its kernel has handled the
/// vsock transport reset that follows every restore; under a burst of
/// restores that can take a while.
const NOTICE_DEADLINE: Duration = Duration::from_secs(5);
/// The same for a guest that must learn which sandbox it is. It is never
/// used without answering, and the alternative, booting from its disk, is
/// slower still under the same burst: a burst of 100 restores on a nested
/// host keeps many guests from answering for well over five seconds.
const IDENTITY_DEADLINE: Duration = Duration::from_secs(30);

/// Longest a pause to save the guest, or to checkpoint it, waits for the
/// guest to write out what it holds for its disks. One that takes longer
/// is saved anyway, its disk then as after a power cut.
const SYNC_LIMIT: Duration = Duration::from_secs(10);

/// How long a pause waits for its guest to say how many commands its agent
/// runs. A guest of an earlier release, or one whose agent does not tell,
/// closes the connection at once.
const RUNNING_LIMIT: Duration = Duration::from_secs(1);

/// What came of asking a guest to write out what it holds for its disks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Synced {
    /// It says it did; or the host has no port to ask its guests on.
    Written,
    /// It did not answer in [`SYNC_LIMIT`]: writes may live in its memory
    /// alone.
    Unanswered,
    /// The step was cancelled meanwhile.
    Cancelled,
}

impl<E: Engine, S: Store> Job<E, S> {
    /// Tells a guest restored from `image`, before it runs, how long its
    /// disk is when that is longer than the image knew: the disk of a
    /// sandbox resized since it was saved, or of a template's clone, may
    /// have been made longer (see [`compute_engine::Engine::resize_drives`]).
    /// An image that does not record its disk's length was made before it
    /// was recorded: only a template's memory, which a guest that has yet
    /// to learn which sandbox it is still runs on, knows a shorter disk
    /// then, unless the sandbox asked for no disk length and kept the
    /// template's.
    pub(super) async fn tell_disk_length(
        &self,
        vm: &E::Vm,
        image: &Verified,
    ) -> Result<(), EngineError> {
        let longer = match image.meta().disk_len {
            Some(known) => match tokio::fs::metadata(&self.paths.disk).await {
                Ok(found) => found.len() > known,
                Err(error) => return Err(EngineError::io("restore", error)),
            },
            None => {
                self.record.identity == Identity::Pending && self.record.config.disk_mib.is_some()
            }
        };
        if !longer {
            return Ok(());
        }
        self.engine.resize_drives(vm, &self.spec).await
    }

    /// Has the running guest write out what it holds for its disks before
    /// it pauses to be saved, so its saved disk is whole without the memory
    /// saved beside it, as when its host is lost (see
    /// [`crate::restore_notice::ask_sync`]). A guest that does not answer
    /// in [`SYNC_LIMIT`] is paused anyway. `false` once the step is
    /// cancelled meanwhile: the VM is not paused, though its guest may
    /// already have trimmed its disk (and so changed the disk's file).
    pub(super) async fn sync_guest(&self) -> Synced {
        let Some(port) = self.restore_notice_port else {
            return Synced::Written;
        };
        let vsock = self.spec.vsock_path();
        let started = Instant::now();
        tokio::select! {
            () = self.cancel.cancelled() => Synced::Cancelled,
            synced = ask_sync(&vsock, port, SYNC_LIMIT) => {
                match synced {
                    Ok(()) => {
                        tracing::debug!(id = %self.id, us = started.elapsed().as_micros(), "guest wrote its disks out");
                        Synced::Written
                    }
                    Err(error) => {
                        tracing::warn!(id = %self.id, %error, "guest did not write its disks out; it goes on as it is");
                        notes::detail("compute.guest.sync", "unanswered");
                        Synced::Unanswered
                    }
                }
            }
        }
    }

    /// How many commands the running guest's agent runs, quiet or not, as
    /// its sandbox pauses (see [`crate::restore_notice::ask_running`]): `None`
    /// when it does not say in [`RUNNING_LIMIT`], as a guest of an earlier
    /// release or one whose agent does not tell does not, the host has no port to ask its guests on, or the
    /// pause is cancelled first.
    pub(super) async fn running_by_guest(&self) -> Option<u32> {
        let port = self.restore_notice_port?;
        let vsock = self.spec.vsock_path();
        let asked = tokio::select! {
            () = self.cancel.cancelled() => return None,
            asked = ask_running(&vsock, port, RUNNING_LIMIT) => asked,
        };
        match asked {
            Ok(running) => Some(running),
            Err(error) => {
                tracing::debug!(id = %self.id, %error, "guest did not say how many commands its agent runs");
                None
            }
        }
    }

    /// Lets the guest fix its clock, drop dead connections and learn which
    /// sandbox it is before the sandbox counts as awake.
    ///
    /// Failing to is not fatal for a guest that knows which sandbox it is:
    /// a guest without an agent still runs, just with a stale clock. One
    /// that does not (see [`Identity::Pending`]) must acknowledge the notice
    /// before anything may use it, so otherwise this reports its memory
    /// lost: the caller's VM is ended, and the sandbox's next wake boots
    /// from its disk, where the guest finds its id on the kernel command
    /// line and must still acknowledge the notice (see `boot`).
    pub(super) async fn tell_guest_restored(&mut self) -> Result<(), Outcome> {
        const LOST: Outcome = Outcome::Failed(Failure::MemoryLost);
        let must = self.record.identity == Identity::Pending;
        let Some(port) = self.restore_notice_port else {
            if must {
                tracing::error!(id = %self.id, "the guest must learn which sandbox it is, but no restore notice port is set");
                return Err(LOST);
            }
            return Ok(());
        };
        let started = Instant::now();
        let deadline = if must {
            IDENTITY_DEADLINE
        } else {
            NOTICE_DEADLINE
        };
        // Every way here wrote the record since the guest's last notice, so
        // its fence is above that notice's, if this owner sent it; one from
        // an earlier owner (on another host, whose record this one does not
        // continue) is at a lower epoch.
        let order = (
            self.record.owner_epoch,
            self.record.generation,
            self.record.revision,
        );
        // How long its disk is now: the guest grows its file system to fill
        // it before it answers, so a disk a claim or a template's clone
        // lengthened is never used at the length the guest's memory knew.
        let disk = match tokio::fs::metadata(&self.paths.disk).await {
            Ok(found) => Some(found.len()),
            Err(error) => {
                tracing::warn!(id = %self.id, %error, "could not read its disk's length for the restore notice");
                None
            }
        };
        let vsock = self.spec.vsock_path();
        match tell_restored(&vsock, port, self.id, order, disk, deadline).await {
            Ok(told) if must && !told.seeded => {
                // It took its id but draws the numbers every other clone
                // of its snapshot draws.
                tracing::error!(id = %self.id, "the guest did not apply the restore notice's seed; it is not used");
                return Err(LOST);
            }
            Ok(told) => tracing::debug!(
                id = %self.id,
                us = started.elapsed().as_micros(),
                attempts = told.attempts,
                seeded = told.seeded,
                "guest acknowledged the restore"
            ),
            Err(error) if must => {
                tracing::error!(id = %self.id, %error, "the guest did not learn which sandbox it is; it is not used");
                return Err(LOST);
            }
            Err(error) => {
                tracing::warn!(id = %self.id, %error, "guest not told of its restore");
                return Ok(());
            }
        }
        if must && let Err(error) = self.commit(Change::new().identity(Identity::Known)).await {
            // A record that still says the guest must be told ends the VM
            // after a restart anyway.
            tracing::error!(id = %self.id, %error, "could not record that the guest knows which sandbox it is");
            return Err(LOST);
        }
        Ok(())
    }
}
