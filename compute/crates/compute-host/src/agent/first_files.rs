//! What a new sandbox's first files take of the host's disk, and how they
//! are made.
//!
//! Its disk starts as a copy of its template's disk or of its image. Where
//! both are on a filesystem whose files share blocks, that copy is a clone:
//! it writes nothing, and what the guest later writes over a shared block
//! is in what the first wake books, all the disk may ever take. So the
//! copy books no bytes, and is made as a clone or not at all (see
//! [`Copying::Shared`]). Elsewhere it is written out, and booked whole
//! before it starts, besides that first wake.
//!
//! A clone that fails all the same has written nothing. The agent then
//! books copies in full for as long as it runs, and takes the create up
//! again that way (see [`HostAgent::unshared`]).

use std::io;
use std::path::Path;

use compute_core::{DiskSpace, Input};
use compute_engine::Engine;

use super::{HostAgent, Reply};
use crate::layout::{Copying, copy_size};
use crate::protocol::{Id, ImageId, SandboxConfig};
use crate::store::{OwnerEpoch, Store};

/// Inodes a new sandbox's or a ready sandbox's files take at most: its
/// directories, disk, kernel link, image files and record, with room to
/// spare.
pub(super) const FIRST_FILES_INODES: u64 = 32;

/// What a new sandbox's first files may write, and how its disk may
/// therefore be made.
#[derive(Clone, Copy, Debug)]
pub(super) struct FirstFiles {
    pub(super) disk: DiskSpace,
    pub(super) copying: Copying,
}

/// A create whose disk could not share its source's blocks although it
/// booked none of its own; see [`HostAgent::unshared`].
#[derive(Debug)]
pub(super) struct Unshared {
    pub(super) id: Id,
    pub(super) ordinal: u32,
    pub(super) config: SandboxConfig,
    pub(super) owner: OwnerEpoch,
    pub(super) error: String,
    pub(super) reply: Reply<()>,
}

/// Whether `source`, or where it is yet to be made the directory it goes
/// in, is on the filesystem of `root`.
fn same_filesystem(source: &Path, root: &Path) -> io::Result<bool> {
    use std::os::unix::fs::MetadataExt;

    let found = match std::fs::metadata(source) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            std::fs::metadata(source.parent().unwrap_or(root))?
        }
        found => found?,
    };
    Ok(found.dev() == std::fs::metadata(root)?.dev())
}

impl<E: Engine, S: Store> HostAgent<E, S> {
    /// Whether a new sandbox's disk can be a clone of `source`: files
    /// under the state root were found to share blocks when the agent
    /// started, by cloning one, `source` is on the same filesystem, and no
    /// such clone failed since.
    pub(super) fn clones_from(&self, source: &Path) -> bool {
        self.shares_extents()
            && self.new_disks == Copying::Shared
            && same_filesystem(source, &self.root).unwrap_or(false)
    }

    /// What a new sandbox's first files may write: a copy of its
    /// template's disk where it has one, otherwise of its image (`image`
    /// or the base image), whichever is larger since a stale template
    /// falls back to the image, as [`copy_size`] counts them, and nothing
    /// where the copy is a clone; the template's memory and state are
    /// shared by hard link. A source that cannot be read counts at the
    /// most a disk may take.
    pub(super) fn first_files(
        &self,
        image: Option<ImageId>,
        template: Option<&Path>,
    ) -> FirstFiles {
        let base = self.image_path(image);
        let copying = if self.clones_from(&base) && template.is_none_or(|t| self.clones_from(t)) {
            Copying::Shared
        } else {
            Copying::Whole
        };
        let copy = |source: &Path| {
            copy_size(source, self.allocation_unit).unwrap_or_else(|_| self.disk_bound(image))
        };
        let bytes = match copying {
            Copying::Shared => 0,
            Copying::Whole => template.map_or(0, copy).max(copy(&base)),
        };
        FirstFiles {
            disk: DiskSpace {
                bytes,
                inodes: FIRST_FILES_INODES,
            },
            copying,
        }
    }

    /// A create's disk could not be cloned, and nothing is left of it:
    /// takes the create up again with its copy booked in full, as every
    /// one is from now on.
    pub(super) fn unshared(&mut self, create: Unshared) {
        let Unshared {
            id,
            ordinal,
            config,
            owner,
            error,
            reply,
        } = create;
        tracing::warn!(%id, %error, "a new sandbox's disk could not share its image's blocks; new disks are booked in full from now on");
        self.new_disks = Copying::Whole;
        self.preparing.remove(&id.0);
        self.ordinals.remove(&ordinal);
        self.input(Input::Writes {
            key: id.0,
            disk: DiskSpace::default(),
        });
        self.create_fresh(id, config, owner, reply);
    }
}
