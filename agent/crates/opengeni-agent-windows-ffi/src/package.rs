//! The MSIX package this process runs in, if any.

use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt as _;
use std::path::PathBuf;

use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS};
use windows_sys::Win32::Storage::Packaging::Appx::GetCurrentPackagePath;

/// The install directory of the package this process runs in (the directory
/// holding its `AppxManifest.xml`), or `None` when the process has no package
/// identity or Windows cannot say.
pub(crate) fn current_package_path() -> Option<PathBuf> {
    let mut length: u32 = 0;
    // SAFETY: a zero length with a null buffer asks only for the needed length.
    let status = unsafe { GetCurrentPackagePath(&raw mut length, std::ptr::null_mut()) };
    if status != ERROR_INSUFFICIENT_BUFFER || length == 0 {
        return None;
    }
    let mut buffer = vec![0u16; length as usize];
    // SAFETY: `buffer` holds `length` UTF-16 units, as the call requires.
    let status = unsafe { GetCurrentPackagePath(&raw mut length, buffer.as_mut_ptr()) };
    if status != ERROR_SUCCESS {
        return None;
    }
    let end = buffer
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(buffer.len());
    Some(PathBuf::from(OsString::from_wide(&buffer[..end]))).filter(|path| path.is_absolute())
}
