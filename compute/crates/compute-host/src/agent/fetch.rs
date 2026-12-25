//! Creates naming an image the host does not have yet (ADR 19): it is
//! fetched from the store once, however many creates wait for it, and the
//! creates go on as usual once it is here.
//!
//! The fetch writes the image's file to local disk, so it is booked with
//! the core like any other write first: the store is asked how large the
//! file is, the agent books it, and only then does the fetch start. It
//! starts only if the creates waiting for it fit beside the image too,
//! each with its first files and its first wake, whose disk is as long as
//! the image's: a create this host could not take afterwards is refused
//! before anything is downloaded, so another host can take it at once.
//! What each needs stays booked until it goes on (see
//! [`compute_core::Input::Wants`]), so nothing takes it while the image
//! comes. Creates that fit only once disk relief is in wait for it, booked
//! the same way.
//!
//! An image an earlier agent left on the host is checked against its id
//! first: when it matches, the creates go on with it, and the store is
//! neither asked nor needed.
//!
//! A waiting create keeps the memory and processor time of its first wake
//! booked (see [`HostAgent::hold_room`]): the host took it, so nothing
//! that comes after it, a template build included, takes its room while
//! the image comes.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use compute_core::{DiskSpace, Host, Input};
use compute_engine::{Engine, EngineError};

use crate::disk_growth::disk_bound;
use crate::protocol::{Id, ImageId, SandboxConfig};
use crate::rootfs::Missing;
use crate::store::{ImageSize, OwnerEpoch, Store};

use super::disk::{AfterReading, Room};
use super::first_files::FIRST_FILES_INODES;
use super::{Event, HostAgent, HostError, Reply};

/// Inodes a fetch takes: the image's file and its staging name.
const FETCH_INODES: u64 = 2;

/// A fetch of one image and the creates waiting for it.
#[derive(Debug)]
pub(super) struct Fetch {
    /// The name its write is booked under with the core.
    key: Id,
    waiting: Vec<Waiting>,
    /// Once it started, what it writes.
    started: Option<Started>,
}

/// A create waiting for an image.
type Waiting = (Id, SandboxConfig, OwnerEpoch, Reply<()>);

/// A fetch under way.
#[derive(Debug)]
struct Started {
    size: ImageSize,
    /// What it was booked to write.
    disk: DiskSpace,
    written: Arc<Written>,
}

/// What a fetch had written when last looked at, off the agent's loop: a
/// directory on a pressed disk can take seconds to read (#6976).
#[derive(Debug, Default)]
struct Written {
    bytes: AtomicU64,
    /// Whether it is being looked at now.
    reading: AtomicBool,
}

impl Fetch {
    pub(super) fn key(&self) -> Id {
        self.key
    }

    /// The creates waiting for the fetch, each with what it asks for.
    pub(super) fn waiting(&self) -> impl Iterator<Item = (Id, &SandboxConfig)> {
        self.waiting.iter().map(|(id, config, ..)| (*id, config))
    }
}

impl<E: Engine, S: Store> HostAgent<E, S> {
    /// Creates sandbox `id` once the host has `image`, fetching it unless a
    /// fetch already runs. The id is reserved meanwhile, and the room of
    /// its first wake held.
    pub(super) fn create_after_fetch(
        &mut self,
        image: ImageId,
        id: Id,
        config: SandboxConfig,
        owner: OwnerEpoch,
        reply: Reply<()>,
    ) {
        self.preparing.insert(id.0);
        self.hold_room(id, &config);
        if let Some(started) = self
            .fetching
            .get(&image)
            .map(|fetch| fetch.started.as_ref().map(|started| started.size))
        {
            // One not started yet checks and books it with the others.
            if let Some(size) = started {
                match self.room_after_fetch(id, &config, size, DiskSpace::default()) {
                    Ok((_, needed)) => self.want_disk(id.0, needed, true),
                    Err(error) => {
                        self.refuse_waiting(id, reply, error);
                        return;
                    }
                }
            }
            if let Some(fetch) = self.fetching.get_mut(&image) {
                fetch.waiting.push((id, config, owner, reply));
            }
            return;
        }
        let key = self.spare_name();
        self.fetching.insert(
            image,
            Fetch {
                key,
                waiting: vec![(id, config, owner, reply)],
                started: None,
            },
        );
        let (rootfs, store) = (Arc::clone(&self.rootfs), Arc::clone(&self.store));
        let events = self.events_tx.clone();
        tokio::spawn(async move {
            // A kept image that matches its id needs nothing fetched.
            if rootfs.hold(image).await.is_some() {
                let _ = events.send(Event::ImageFetched {
                    image,
                    result: Ok(()),
                });
                return;
            }
            let size = store.image_size(image).await;
            let _ = events.send(Event::ImageSized { image, size });
        });
    }

    /// What fetching an image of `size` writes to local disk.
    fn fetch_disk(&self, size: ImageSize) -> DiskSpace {
        // A sparse file of this length takes at most as much as a disk
        // copied from it may, and no more than what is written of it where
        // the file system allocates no larger units than that counts.
        let whole = disk_bound(size.length, self.allocation_unit);
        let bytes = if self.allocation_unit <= ImageSize::UNIT {
            whole.min(disk_bound(size.written, ImageSize::UNIT))
        } else {
            whole
        };
        DiskSpace {
            bytes,
            inodes: FETCH_INODES,
        }
    }

    /// Whether create `id` of `config` fits once its image of `size` is
    /// here, `image` still to be written for it: its first files, a copy of
    /// the image that takes no bytes where it is a clone, and its first
    /// wake, whose disk is as long as the image's or as `config` asks for.
    /// Says what of the disk it takes besides the image.
    /// Refused as [`Self::create_fresh`] would refuse it with the image
    /// here.
    fn room_after_fetch(
        &self,
        id: Id,
        config: &SandboxConfig,
        size: ImageSize,
        image: DiskSpace,
    ) -> Result<(Room, DiskSpace), HostError> {
        let policy = self.sleep_policy(config).map_err(HostError::Invalid)?;
        let wake = self.size(config, Some(config.disk_bytes(size.length)));
        // Copied from the image once that is in place.
        let source = self.image_path(config.image);
        let files = DiskSpace {
            bytes: if self.clones_from(&source) {
                0
            } else {
                self.fetch_disk(size).bytes
            },
            inodes: FIRST_FILES_INODES,
        };
        let room = self.room_for(id, wake, policy, false, files.add(image))?;
        let needed = files.add(Host::first_wake_disk(wake, policy, false));
        Ok((room, needed))
    }

    /// Refuses create `id`, which waited for an image, with `error`, and
    /// lets go what it held.
    fn refuse_waiting(&mut self, id: Id, reply: Reply<()>, error: HostError) {
        self.preparing.remove(&id.0);
        self.first_wake_unbooked(id);
        let _ = reply.send(Err(error));
    }

    /// The store told the size of `image`'s file: books the fetch with
    /// what the creates waiting for it need once it is here and starts it.
    /// Refuses those that do not fit beside it, and fetches nothing when
    /// none does.
    pub(super) fn image_sized(
        &mut self,
        image: ImageId,
        size: Result<Option<ImageSize>, EngineError>,
    ) {
        let size = match size {
            Ok(Some(size)) => size,
            Ok(None) => return self.fetch_ended(image, &Err(Missing::Unknown(image).into())),
            Err(error) => {
                let missing = Missing::Failed {
                    image,
                    error: error.to_string(),
                };
                return self.fetch_ended(image, &Err(missing.into()));
            }
        };
        let Some(key) = self.fetching.get(&image).map(Fetch::key) else {
            return;
        };
        let disk = self.fetch_disk(size);
        let mut fits = true;
        // What the first of them takes beside the image. Until the fetch
        // starts, it books the image too, so the room it was found to fit
        // in is never given up in between.
        let mut first = None;
        let mut taken: Vec<Waiting> = Vec::new();
        for (id, config, owner, reply) in self.take_waiting(image) {
            let with = if first.is_none() {
                disk
            } else {
                DiskSpace::default()
            };
            match self.room_after_fetch(id, &config, size, with) {
                Ok((room, needed)) => {
                    fits &= room == Room::Now;
                    self.want_disk(id.0, needed.add(with), true);
                    first.get_or_insert((id, needed));
                    taken.push((id, config, owner, reply));
                }
                Err(error) => {
                    tracing::info!(%image, %id, %error, "a create does not fit beside its image, which is not fetched for it");
                    self.refuse_waiting(id, reply, error);
                }
            }
        }
        let Some((first, needed)) = first else {
            self.fetching.remove(&image);
            return;
        };
        if let Some(fetch) = self.fetching.get_mut(&image) {
            fetch.waiting = taken;
            if fits {
                fetch.started = Some(Started {
                    size,
                    disk,
                    written: Arc::default(),
                });
            }
        }
        if !fits {
            // Booked meanwhile, so disk relief frees it.
            self.after_reading(AfterReading::Fetch(image, size));
            return;
        }
        self.inputs([
            Input::Writes { key: key.0, disk },
            Input::Wants {
                key: first.0,
                disk: needed,
                create: true,
            },
        ]);
        let (rootfs, store) = (Arc::clone(&self.rootfs), Arc::clone(&self.store));
        let events = self.events_tx.clone();
        tokio::spawn(async move {
            let result = rootfs
                .get(image, &*store)
                .await
                .map(drop)
                .map_err(HostError::from);
            let _ = events.send(Event::ImageFetched { image, result });
        });
    }

    /// Takes the creates waiting for `image`, for the caller to put back
    /// those that still wait.
    fn take_waiting(&mut self, image: ImageId) -> Vec<Waiting> {
        self.fetching
            .get_mut(&image)
            .map(|fetch| std::mem::take(&mut fetch.waiting))
            .unwrap_or_default()
    }

    /// What each fetch under way still writes, as last looked at before a
    /// disk reading, which then shows the rest: counted in both, an image
    /// would take its room twice while it comes, and disk relief would free
    /// as much for nothing. What it wrote since then stays booked until the
    /// next sample. Has each looked at again for that one, unless it still
    /// is.
    pub(super) fn fetch_readings(&mut self) -> Vec<Input> {
        self.fetching
            .iter()
            .filter_map(|(image, fetch)| {
                let started = fetch.started.as_ref()?;
                let written = started.written.bytes.load(Ordering::Acquire);
                if !started.written.reading.swap(true, Ordering::AcqRel) {
                    let (image, rootfs) = (*image, Arc::clone(&self.rootfs));
                    let found = Arc::clone(&started.written);
                    tokio::task::spawn_blocking(move || {
                        // Its staging file is gone once it is in place, a
                        // moment before the fetch ends.
                        found
                            .bytes
                            .fetch_max(rootfs.fetched(image), Ordering::AcqRel);
                        found.reading.store(false, Ordering::Release);
                    });
                }
                Some(Input::Writes {
                    key: fetch.key.0,
                    disk: DiskSpace {
                        bytes: started.disk.bytes.saturating_sub(written),
                        inodes: started.disk.inodes,
                    },
                })
            })
            .collect()
    }

    /// The fetch of `image` ended: the creates waiting for it go on, or are
    /// refused with why it failed and the room they held let go. What it
    /// wrote shows in the next disk reading.
    pub(super) fn fetch_ended(&mut self, image: ImageId, result: &Result<(), HostError>) {
        let Some(fetch) = self.fetching.remove(&image) else {
            return;
        };
        self.input(Input::Writes {
            key: fetch.key.0,
            disk: DiskSpace::default(),
        });
        if let Err(error) = result {
            tracing::warn!(%image, %error, "creates naming an image could not have it");
        }
        for (id, config, owner, reply) in fetch.waiting {
            self.preparing.remove(&id.0);
            match result {
                // Just fetched, it counts as used now, so it is kept.
                Ok(()) if self.rootfs.has(image) => self.create_fresh(id, config, owner, reply),
                Ok(()) => {
                    self.first_wake_unbooked(id);
                    let missing = Missing::Failed {
                        image,
                        error: "it was removed again before its creates".into(),
                    };
                    let _ = reply.send(Err(missing.into()));
                }
                Err(error) => {
                    self.first_wake_unbooked(id);
                    let error = match error {
                        HostError::HostFull {
                            resource,
                            needed,
                            free,
                            ..
                        } => HostError::HostFull {
                            id,
                            resource: *resource,
                            needed: *needed,
                            free: *free,
                        },
                        other => other.clone(),
                    };
                    let _ = reply.send(Err(error));
                }
            }
        }
    }
}
