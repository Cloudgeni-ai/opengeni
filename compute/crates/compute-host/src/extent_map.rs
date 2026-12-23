//! Where the bytes of a file are on its file system, as the kernel maps
//! them (`FS_IOC_FIEMAP`).
//!
//! On XFS reading a map takes the allocation groups' locks to see which
//! extents are shared, and may wait for seconds on a pressed disk: never
//! read one on the agent's loop.

use std::fs::File;
use std::io;
use std::ops::{ControlFlow, Range};

/// Its blocks hold it encoded, as compressed ones do.
pub(crate) const ENCODED: u32 = 0x8;
/// Another file holds the same blocks.
pub(crate) const SHARED: u32 = 0x2000;
/// The file's last extent.
const LAST: u32 = 0x1;
/// Made up of blocks the file system maps one by one.
const MERGED: u32 = 0x1000;

/// `struct fiemap_extent` of `linux/fiemap.h`: a run of a file's bytes that
/// lies in one run of blocks.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Extent {
    /// Where the run starts in the file.
    pub logical: u64,
    /// Where it lies on the file system.
    pub physical: u64,
    pub length: u64,
    reserved64: [u64; 2],
    /// `FIEMAP_EXTENT_*`.
    pub flags: u32,
    reserved: [u32; 3],
}

impl Extent {
    /// An extent as the kernel would tell of it.
    #[cfg(test)]
    pub(crate) fn test(logical: u64, physical: u64, length: u64, flags: u32) -> Self {
        Self {
            logical,
            physical,
            length,
            flags,
            ..Self::default()
        }
    }

    /// Whether the file holds these bytes just as they lie in blocks it
    /// shares with another. Not so of an extent the kernel says anything
    /// else of: one not placed yet, not written yet (it reads as zeros
    /// whatever its blocks hold), encoded, or kept among other data.
    pub(crate) fn shared_as_is(&self) -> bool {
        self.flags & !(LAST | MERGED) == SHARED
    }

    /// Where it ends in the file.
    pub(crate) fn end(&self) -> u64 {
        self.logical.saturating_add(self.length)
    }
}

/// What becomes of bytes written to the file that are only in memory.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Cached {
    /// They stay there: the map may show where they will go as not placed
    /// yet, or still show the shared blocks they replace.
    AsIs,
    /// They are written out first, so the map shows where every byte is.
    WrittenOut,
}

/// Calls `visit` with the extents of `file` in order, some at a time, until
/// it breaks. Blocks, and holds back writes to the file while the kernel
/// maps those it visits next.
#[cfg(target_os = "linux")]
pub(crate) fn walk(
    file: &File,
    cached: Cached,
    mut visit: impl FnMut(&[Extent]) -> ControlFlow<()>,
) -> io::Result<()> {
    use rustix::ioctl::{Updater, ioctl, opcode};

    const EXTENTS: u32 = 256;
    const SYNC: u32 = 0x1;
    const FIEMAP: rustix::ioctl::Opcode = opcode::read_write::<Header>(b'f', 11);

    /// `struct fiemap`, without its extents.
    #[repr(C)]
    #[derive(Default)]
    struct Header {
        start: u64,
        length: u64,
        flags: u32,
        mapped: u32,
        count: u32,
        reserved: u32,
    }
    #[repr(C)]
    struct Map {
        header: Header,
        extents: [Extent; EXTENTS as usize],
    }

    let mut map = Box::new(Map {
        header: Header::default(),
        extents: [Extent::default(); EXTENTS as usize],
    });
    let mut start = 0_u64;
    loop {
        map.header = Header {
            start,
            length: u64::MAX - start,
            flags: if cached == Cached::WrittenOut {
                SYNC
            } else {
                0
            },
            count: EXTENTS,
            ..Header::default()
        };
        // SAFETY: `FIEMAP` is `FS_IOC_FIEMAP`, whose argument is a `struct
        // fiemap` followed by `count` extents, which `Map` lays out in C
        // order; the kernel writes at most `count` of them.
        unsafe { ioctl(file, Updater::<FIEMAP, Map>::new(&mut map)) }?;
        let mapped = map.header.mapped.min(EXTENTS) as usize;
        let extents = &map.extents[..mapped];
        let Some(last) = extents.last() else {
            return Ok(());
        };
        if visit(extents).is_break() || last.flags & LAST != 0 {
            return Ok(());
        }
        start = last.end();
    }
}

/// Files cannot be mapped here.
#[cfg(not(target_os = "linux"))]
pub(crate) fn walk(
    _: &File,
    _: Cached,
    _: impl FnMut(&[Extent]) -> ControlFlow<()>,
) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

/// Writes out what of `file`'s bytes in `range` is only in memory, and
/// waits until it is on the disk. Nothing else that reads or writes the
/// file waits for it. Blocks.
#[cfg(target_os = "linux")]
pub(crate) fn write_out(file: &File, range: &Range<u64>) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    let at = |byte| i64::try_from(byte).map_err(io::Error::other);
    let (from, length) = (at(range.start)?, at(range.end - range.start)?);
    let all_of_it = libc::SYNC_FILE_RANGE_WAIT_BEFORE
        | libc::SYNC_FILE_RANGE_WRITE
        | libc::SYNC_FILE_RANGE_WAIT_AFTER;
    // SAFETY: takes an open descriptor and numbers, and no memory of ours.
    match unsafe { libc::sync_file_range(file.as_raw_fd(), from, length, all_of_it) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

/// [`write_out`] where a file can only be written out whole.
#[cfg(not(target_os = "linux"))]
pub(crate) fn write_out(file: &File, _: &Range<u64>) -> io::Result<()> {
    file.sync_data()
}
