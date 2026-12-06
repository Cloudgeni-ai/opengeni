//! The current account's profile directory as the Windows shell records it.

use std::ffi::{c_void, OsString};
use std::os::windows::ffi::OsStringExt as _;
use std::path::PathBuf;
use std::ptr;

use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::UI::Shell::{FOLDERID_Profile, SHGetKnownFolderPath};

/// `KF_FLAG_DEFAULT`, which windows-sys types as `i32` while the call takes
/// a `u32`.
const DEFAULT_FLAGS: u32 = 0;

/// `C:\Users\<name>` for the user this process runs as, read from the user's
/// token and profile record rather than from `%USERPROFILE%`, so a process
/// started with a cleared environment still gets it.
pub(crate) fn profile() -> Option<PathBuf> {
    let mut path: *mut u16 = ptr::null_mut();
    // SAFETY: FOLDERID_Profile is a static GUID, a null token selects the
    // calling process's user, and `path` is a valid out pointer.
    let status = unsafe {
        SHGetKnownFolderPath(
            &FOLDERID_Profile,
            DEFAULT_FLAGS,
            ptr::null_mut(),
            &raw mut path,
        )
    };
    let profile = if status >= 0 && !path.is_null() {
        // SAFETY: on success `path` is a NUL-terminated UTF-16 string that
        // stays allocated until the CoTaskMemFree below.
        let wide = unsafe {
            let mut length = 0;
            while *path.add(length) != 0 {
                length += 1;
            }
            std::slice::from_raw_parts(path, length)
        };
        Some(PathBuf::from(OsString::from_wide(wide)))
    } else {
        None
    };
    // SAFETY: the shell allocated `path` (or left it null) and requires the
    // caller to free it with CoTaskMemFree whether or not the call succeeded.
    unsafe { CoTaskMemFree(path.cast::<c_void>().cast_const()) };
    profile.filter(|path| path.is_absolute())
}
