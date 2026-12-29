//! A rename that never replaces a file, which the standard library lacks.

use std::io;
use std::os::windows::ffi::OsStrExt as _;
use std::path::Path;

use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

/// Renames `from` to `to` on the same volume. Give full paths; only canonical
/// ones may be longer than 260 characters.
///
/// # Errors
/// `AlreadyExists` if something has the name `to`, or the system's own error.
pub fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    let wide = |path: &Path| -> Vec<u16> { path.as_os_str().encode_wide().chain([0]).collect() };
    let (from, to) = (wide(from), wide(to));
    // SAFETY: both strings are NUL-terminated and outlive the call.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
