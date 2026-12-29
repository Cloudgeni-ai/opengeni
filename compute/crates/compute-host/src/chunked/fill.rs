//! Filling in a fetched file: one that began as a copy of its image
//! already holds most of what comes, so only the blocks that differ are
//! written, and the others stay shared with the image where the file
//! system shares extents.

use std::fs::File;
use std::io;
use std::ops::Range;
use std::os::unix::fs::FileExt;

use crate::image::punch_hole;
use crate::observe::notes;
use crate::protocol::Id;
use crate::store::NoSeed;

/// The blocks compared: the smallest a guest or a file system writes.
const BLOCK: usize = 4096;

/// How a fetched file began.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Start {
    /// Empty, for the reason its seed could not be copied if it had one.
    Empty(Option<NoSeed>),
    /// As its seed, sharing the seed's blocks.
    Shared,
    /// As its seed, in blocks of its own.
    Copied,
}

/// What filling in a file, or a part of one, took.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Filled {
    pub(super) start: Start,
    /// Bytes downloaded, decoded.
    pub(super) downloaded: u64,
    /// Bytes written, those of a copy of the seed included.
    pub(super) written: u64,
    /// Bytes left as the seed holds them, in blocks shared with it. Whole
    /// chunks the seed holds count with any zeros in them.
    pub(super) shared: u64,
}

impl Filled {
    pub(super) const fn new(start: Start) -> Self {
        Self {
            start,
            downloaded: 0,
            written: 0,
            shared: 0,
        }
    }

    /// A file that began as a copy of its seed, which wrote `copied` bytes:
    /// none where the two share their blocks.
    pub(super) const fn over_copy(copied: u64) -> Self {
        let mut filled = Self::new(if copied == 0 {
            Start::Shared
        } else {
            Start::Copied
        });
        filled.written = copied;
        filled
    }

    /// Counts `bytes` left as the seed holds them.
    pub(super) fn kept(&mut self, bytes: u64) {
        if self.start == Start::Shared {
            self.shared += bytes;
        }
    }

    /// Adds what filling in another part of the file took.
    pub(super) fn add(&mut self, part: &Self) {
        self.downloaded += part.downloaded;
        self.written += part.written;
        self.shared += part.shared;
    }

    /// Says what bringing back the disk of sandbox `id` took, in the log
    /// and on the step. `unseeded` is why it had no seed, if it had none.
    pub(super) fn report(&self, id: Id, unseeded: Option<NoSeed>) {
        let start = match self.start {
            Start::Shared => "image",
            Start::Copied => "image_copy",
            Start::Empty(why) => unseeded.or(why).map_or("empty", NoSeed::name),
        };
        tracing::info!(
            %id,
            start,
            downloaded = self.downloaded,
            written = self.written,
            shared = self.shared,
            "disk fetched"
        );
        notes::detail("compute.disk.start", start);
        notes::bytes("written", self.written);
        notes::bytes("shared", self.shared);
    }
}

/// Makes `file` hold the downloaded `bytes` at offset `at`, writing only
/// the blocks that differ where it began as a copy of its seed, and counts
/// what that took in `filled`.
pub(super) fn put_changed(
    file: &File,
    bytes: &[u8],
    at: u64,
    filled: &mut Filled,
) -> io::Result<()> {
    filled.downloaded += bytes.len() as u64;
    if let Start::Empty(_) = filled.start {
        filled.written += bytes.len() as u64;
        return file.write_all_at(bytes, at);
    }
    let mut held = vec![0; bytes.len()];
    file.read_exact_at(&mut held, at)?;
    let Changes { runs, same } = Changes::between(bytes, &held);
    filled.kept(same);
    let within = |run: &Range<usize>| at + run.start as u64..at + run.end as u64;
    // Zeros become a hole. So does what is written into shared blocks,
    // first: XFS otherwise sets aside 128 KiB for each write into a shared
    // extent, however small. All holes come before all writes, so no hole
    // waits for a write next to it to reach the disk.
    for (run, zeros) in &runs {
        if *zeros || filled.start == Start::Shared {
            punch_hole(file, within(run))?;
        }
    }
    for (run, zeros) in runs {
        if !zeros {
            filled.written += run.len() as u64;
            file.write_all_at(&bytes[run.clone()], within(&run).start)?;
        }
    }
    Ok(())
}

/// How bytes to put in a file differ from what it holds there.
#[derive(Debug, PartialEq, Eq)]
struct Changes {
    /// The runs of blocks that differ, and whether each is to hold zeros.
    runs: Vec<(Range<usize>, bool)>,
    /// The bytes of the blocks that are the same and hold anything.
    same: u64,
}

impl Changes {
    fn between(new: &[u8], held: &[u8]) -> Self {
        let mut changes = Self {
            runs: Vec::new(),
            same: 0,
        };
        let mut from = 0;
        for (new, held) in new.chunks(BLOCK).zip(held.chunks(BLOCK)) {
            let to = from + new.len();
            let zeros = new.iter().all(|&byte| byte == 0);
            if new != held {
                match changes.runs.last_mut() {
                    Some((run, same)) if run.end == from && *same == zeros => run.end = to,
                    _ => changes.runs.push((from..to, zeros)),
                }
            } else if !zeros {
                changes.same += new.len() as u64;
            }
            from = to;
        }
        changes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changes_are_whole_blocks_in_runs_with_zeros_apart() {
        let mut held = vec![7; 6 * BLOCK + 10];
        held[4 * BLOCK..5 * BLOCK].fill(0);
        let mut new = held.clone();
        new[BLOCK + 5] = 1;
        new[2 * BLOCK] = 1;
        new[3 * BLOCK..4 * BLOCK].fill(0);
        new[6 * BLOCK + 9] = 1;
        assert_eq!(
            Changes::between(&new, &held),
            Changes {
                runs: vec![
                    (BLOCK..3 * BLOCK, false),
                    (3 * BLOCK..4 * BLOCK, true),
                    (6 * BLOCK..6 * BLOCK + 10, false),
                ],
                same: 2 * BLOCK as u64,
            }
        );
    }
}
