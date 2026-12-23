//! Which chunks of a disk still lie in the blocks of the image it was
//! cloned from, so an archive takes the image's hashes for them and reads
//! only the others ([ADR 34](../../../../docs/adr/0034-a-checkpoint-copies-the-disk-alone.md)).
//!
//! Two files that hold the same block at once hold the same bytes there.
//! That is all this rests on, and what each part of it takes:
//!
//! - **At once.** Both files stay open while their maps are read, and
//!   nothing writes to either: the disk is a checkpoint's clone or that of
//!   a stopped VM, and an image's file is never written once in place. So
//!   each goes on holding every block its map names, even if its name is
//!   removed or given to another file meanwhile, and no block goes from one
//!   to the other between the two readings.
//! - **What the map says.** What is only in memory is written out first:
//!   until then a map may show the shared block that a write is about to
//!   replace. An extent counts only if the kernel calls it shared and says
//!   nothing else of it (see [`Extent::shared_as_is`]).
//! - **The image's hashes** were taken by reading the file that is mapped:
//!   the same inode, length and modified time, before and after. An image
//!   replaced, rebuilt or removed meanwhile has no such hashes, and the
//!   archive reads the disk as if there were no image.

use std::fs::File;
use std::io;
use std::ops::Range;
use std::path::Path;
use std::sync::Arc;

use compute_engine::CancellationToken;

use super::Chunked;
use super::seeds::Identity;
use crate::extent_map::{Cached, Extent, walk};
use crate::image::{chunk_count, chunk_range};
use crate::store::{DiskChunks, JailedFile};

/// What comparing a disk with its image found.
#[derive(Debug)]
struct Compared {
    /// The image as it was mapped.
    image: Identity,
    /// How many chunks the disk has.
    chunks: usize,
    /// Those that lie in the image's blocks, or are holes in both.
    same: Vec<usize>,
}

impl Chunked {
    /// [`crate::store::Store::unchanged_chunks`].
    pub(super) async fn in_same_blocks(
        &self,
        disk: &JailedFile,
        image: &Path,
        hold: impl Send + 'static,
        cancel: &CancellationToken,
    ) -> Option<DiskChunks> {
        let (disk, path) = (disk.clone(), image.to_owned());
        // To its end even once cancelled, so the disk is not read after.
        let compared = tokio::task::spawn_blocking(move || compare(&disk, &path)).await;
        let Compared {
            image: mapped,
            chunks,
            same,
        } = match compared {
            Ok(Ok(compared)) => compared?,
            Ok(Err(error)) => {
                tracing::debug!(%error, "a disk's blocks could not be compared with its image's");
                return None;
            }
            Err(error) => {
                tracing::warn!(%error, "comparing a disk's blocks with its image's failed");
                return None;
            }
        };
        // Reading a whole image takes a while, once per version of it: it
        // goes on for the next archive if this one is cancelled.
        let (this, path) = (self.clone(), image.to_owned());
        let hashing = tokio::spawn(async move {
            let seed = this.seed(&path).await;
            drop(hold);
            seed
        });
        let seed = tokio::select! {
            () = cancel.cancelled() => return None,
            seed = hashing => seed.ok()?.ok()?,
        };
        if seed.identity != mapped {
            return None;
        }
        let mut hashes = vec![None; chunks];
        for index in same {
            hashes[index] = seed.hashes.get(index).copied();
        }
        Some(Arc::new(hashes))
    }
}

/// Compares where the chunks of `disk` lie with where those of `image` do;
/// `None` if they have none in common. Blocks.
fn compare(disk: &JailedFile, image: &Path) -> io::Result<Option<Compared>> {
    let disk = disk.open()?;
    let (disk_extents, shared) = extents(&disk)?;
    if !shared {
        return Ok(None);
    }
    let image = File::open(image)?;
    let identity = Identity::of_open(&image)?;
    let disk_identity = Identity::of_open(&disk)?;
    if !identity.beside(&disk_identity) {
        return Ok(None);
    }
    let (image_extents, _) = extents(&image)?;
    if Identity::of_open(&image)? != identity {
        return Ok(None);
    }
    let same = same_chunks(
        (&disk_extents, disk_identity.len()),
        (&image_extents, identity.len()),
    );
    Ok((!same.is_empty()).then(|| Compared {
        image: identity,
        chunks: chunk_count(disk_identity.len()),
        same,
    }))
}

/// The extents of `file`, all of it written out, and whether it shares any.
fn extents(file: &File) -> io::Result<(Vec<Extent>, bool)> {
    let mut all = Vec::new();
    let mut shared = false;
    walk(file, Cached::WrittenOut, |some| {
        shared |= some.iter().any(Extent::shared_as_is);
        all.extend_from_slice(some);
    })?;
    Ok((all, shared))
}

/// The chunks that two files, each given as its extents in order and its
/// length, hold in the same blocks throughout, or as holes in both.
fn same_chunks(one: (&[Extent], u64), other: (&[Extent], u64)) -> Vec<usize> {
    let length = one.1.min(other.1);
    let mut same = Vec::new();
    for run in same_runs(one.0, other.0, length) {
        // The first chunk that starts in the run, then those it holds whole.
        let first = usize::try_from(run.start.div_ceil(super::CHUNK_BYTES)).unwrap_or(usize::MAX);
        for index in first..chunk_count(one.1) {
            let chunk = chunk_range(index, one.1);
            // The last chunk of a file may be a short one: only another as
            // short has its hash.
            if chunk.end > run.end || chunk != chunk_range(index, other.1) {
                break;
            }
            same.push(index);
        }
    }
    same
}

/// The runs below `length` that both files hold in the same blocks, or as
/// holes, each as long as it can be.
fn same_runs(one: &[Extent], other: &[Extent], length: u64) -> Vec<Range<u64>> {
    let mut runs: Vec<Range<u64>> = Vec::new();
    let (mut one, mut other) = (Places::new(one), Places::new(other));
    let mut at = 0;
    while at < length {
        let (here, until) = one.at(at);
        let (there, until_other) = other.at(at);
        let end = until.min(until_other).min(length);
        let same = match (here, there) {
            (Place::Hole, Place::Hole) => true,
            (Place::Block(here), Place::Block(there)) => here == there,
            _ => false,
        };
        if same {
            match runs.last_mut() {
                Some(run) if run.end == at => run.end = end,
                _ => runs.push(at..end),
            }
        }
        at = end;
    }
    runs
}

/// Where a byte of a file is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Place {
    /// Nowhere: it reads as zero.
    Hole,
    /// At this address, in blocks shared as they are.
    Block(u64),
    /// Anywhere else.
    Other,
}

/// Finds places in a file's extents, asked for in rising order.
struct Places<'a> {
    rest: std::iter::Peekable<std::slice::Iter<'a, Extent>>,
}

impl<'a> Places<'a> {
    fn new(extents: &'a [Extent]) -> Self {
        Self {
            rest: extents.iter().peekable(),
        }
    }

    /// The place of byte `at`, and where the bytes that follow on from it
    /// there end, always after `at`.
    fn at(&mut self, at: u64) -> (Place, u64) {
        while self.rest.next_if(|extent| extent.end() <= at).is_some() {}
        match self.rest.peek() {
            None => (Place::Hole, u64::MAX),
            Some(next) if next.logical > at => (Place::Hole, next.logical),
            Some(extent) if extent.shared_as_is() => {
                let block = extent.physical.saturating_add(at - extent.logical);
                (Place::Block(block), extent.end())
            }
            Some(extent) => (Place::Other, extent.end()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::extent_map::{ENCODED, SHARED};

    const CHUNK: u64 = super::super::CHUNK_BYTES;
    const BLOCK: u64 = 4096;

    fn shared(logical: u64, physical: u64, length: u64) -> Extent {
        Extent::test(logical, physical, length, SHARED)
    }

    /// Only chunks whose every byte lies where the image's does count,
    /// however either file's extents are cut.
    #[test]
    fn chunks_wholly_in_the_images_blocks_are_the_same() {
        let far = 1 << 40;
        let image = [shared(0, far, 6 * CHUNK), shared(8 * CHUNK, 0, CHUNK)];
        let disk = [
            // Chunk 0 in two extents, and chunk 1 with a block of its own.
            shared(0, far, BLOCK),
            shared(BLOCK, far + BLOCK, CHUNK),
            Extent::test(CHUNK + BLOCK, 7 * far, BLOCK, 0),
            shared(
                CHUNK + 2 * BLOCK,
                far + CHUNK + 2 * BLOCK,
                2 * CHUNK - 2 * BLOCK,
            ),
            // Chunk 3 is a hole where the image has data; 4 lies elsewhere,
            // shared with another file; 5 is the image's.
            shared(4 * CHUNK, 3 * far, CHUNK),
            shared(5 * CHUNK, far + 5 * CHUNK, CHUNK),
            // 6 is a hole in both, 7 only in the image, 8 the image's.
            shared(7 * CHUNK, 5 * far, CHUNK),
            shared(8 * CHUNK, 0, CHUNK),
        ];
        let length = 10 * CHUNK;
        assert_eq!(
            same_chunks((&disk, length), (&image, length)),
            [0, 2, 5, 6, 8, 9]
        );
    }

    /// An address says nothing of bytes that are not there as they are:
    /// not placed, not written, or encoded; nor does one the kernel does
    /// not call shared.
    #[test]
    fn only_written_shared_blocks_count() {
        const UNKNOWN: u32 = 0x2;
        const DELALLOC: u32 = 0x4;
        const INLINE: u32 = 0x200;
        const UNWRITTEN: u32 = 0x800;
        let image = [shared(0, 1 << 30, CHUNK)];
        let same = |flags| {
            let disk = [Extent::test(0, 1 << 30, CHUNK, flags)];
            let length = CHUNK;
            same_chunks((&disk, length), (&image, length)).len()
        };
        assert_eq!(same(SHARED), 1);
        assert_eq!(same(SHARED | 0x1), 1, "the last extent");
        assert_eq!(same(0), 0);
        for flag in [UNKNOWN, DELALLOC, ENCODED, INLINE, UNWRITTEN] {
            assert_eq!(same(SHARED | flag), 0, "{flag:#x}");
        }
    }

    /// A disk made longer than its image shares the image's whole chunks,
    /// but not the short one at the image's end.
    #[test]
    fn a_longer_disk_does_not_share_the_images_short_last_chunk() {
        let image = [shared(0, 1 << 30, CHUNK + BLOCK)];
        let of = |disk| same_chunks((&image, disk), (&image, CHUNK + BLOCK));
        assert_eq!(of(CHUNK + BLOCK), [0, 1]);
        assert_eq!(of(3 * CHUNK), [0]);
    }
}
