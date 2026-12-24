//! Atomic self-replace + rollback — the platform-honest headline.
//!
//! The replace is a same-filesystem rename dance so the worst power-loss outcome
//! is "old binary still in place" — NEVER a half-written live binary:
//!
//!   1. write the verified new bytes to a temp file ON THE SAME FILESYSTEM as the
//!      install path (so the later rename is atomic, not a cross-device copy);
//!   2. move the current binary aside to a `.bak` (Linux/macOS) / `.old`
//!      (Windows) BACKUP — kept until the new version proves healthy;
//!   3. rename the verified-new temp into the canonical path.
//!
//! On Linux/macOS the running ELF/Mach-O is held by its inode, so the on-disk path
//! can be replaced while running (the next exec picks up the new binary). On
//! Windows the loader holds an exclusive lock, so step 2 IS the rename-self-aside
//! that makes step 3 legal. We delegate the genuinely-hard running-exe replace to
//! the `self-replace` crate ([`replace_running_exe`]); the lower-level
//! [`swap_binary`] does the same rename dance on an ARBITRARY path so the
//! swap/rollback logic is unit-testable without being the live process.
//!
//! [`rollback`] restores the backup over the live path — the local safety net a
//! failed post-swap startup preflight consumes immediately.

use std::io::Write as _;
use std::path::{Path, PathBuf};

use crate::error::{UpdateError, UpdateResult};

/// The backup suffix kept next to the live binary until the new version is healthy.
/// `.bak` on unix, `.old` on Windows (where the rename-self-aside uses it too).
#[cfg(not(windows))]
pub const BACKUP_SUFFIX: &str = "bak";
/// The backup suffix (Windows).
#[cfg(windows)]
pub const BACKUP_SUFFIX: &str = "old";

/// The backup path for an install path (`<path>.bak` / `<path>.old`).
#[must_use]
pub fn backup_path(install_path: &Path) -> PathBuf {
    let mut s = install_path.as_os_str().to_os_string();
    s.push(".");
    s.push(BACKUP_SUFFIX);
    PathBuf::from(s)
}

/// Atomically replaces the binary at `install_path` with `new_bytes`, keeping the
/// prior binary at [`backup_path`]. Returns the backup path so the caller can
/// promote (delete) it once healthy or [`rollback`] from it.
///
/// This is the testable core: it performs the EXACT rename dance the running-exe
/// path uses, but on an explicit path, so a unit test can drive a successful swap
/// AND a forced-failure rollback without being the live process.
///
/// # Errors
///
/// [`UpdateError::Io`] on any filesystem failure. On failure the function makes a
/// best effort to leave the original binary in place (it writes the temp first and
/// only renames once the temp is fully written), and never deletes the backup
/// until the new file is renamed into place.
pub fn swap_binary(install_path: &Path, new_bytes: &[u8]) -> UpdateResult<PathBuf> {
    let dir = install_path
        .parent()
        .ok_or_else(|| UpdateError::io(install_path.display().to_string(), no_parent()))?;

    // 1. Write the new bytes to a temp file on the SAME directory/filesystem.
    let tmp = temp_sibling(install_path);
    write_executable(&tmp, new_bytes)?;

    // 2. Move the current binary aside to the backup (if it exists).
    let backup = backup_path(install_path);
    if install_path.exists() {
        // Remove a stale backup first so the rename never fails on Windows.
        let _ = std::fs::remove_file(&backup);
        std::fs::rename(install_path, &backup)
            .map_err(|e| UpdateError::io(backup.display().to_string(), e))?;
    }

    // 3. Rename the verified-new temp into the canonical path.
    if let Err(e) = std::fs::rename(&tmp, install_path) {
        // Roll the backup back so we never end up with NO binary at the path.
        if backup.exists() {
            let _ = std::fs::rename(&backup, install_path);
        }
        let _ = std::fs::remove_file(&tmp);
        return Err(UpdateError::io(install_path.display().to_string(), e));
    }

    let _ = dir; // (parent existence already validated)
    Ok(backup)
}

/// Restores the backup over the live binary (the rollback the boot health-gate or
/// the service-manager recovery action triggers). After this the prior, known-good
/// binary is back at `install_path` and the backup is consumed.
///
/// # Errors
///
/// [`UpdateError::Io`] if the backup is missing or the restore rename fails.
pub fn rollback(install_path: &Path) -> UpdateResult<()> {
    let backup = backup_path(install_path);
    if !backup.exists() {
        return Err(UpdateError::io(
            backup.display().to_string(),
            std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "no backup to roll back to (the update may have already promoted)",
            ),
        ));
    }
    // Remove the (broken) new binary, then move the backup back into place.
    let _ = std::fs::remove_file(install_path);
    std::fs::rename(&backup, install_path)
        .map_err(|e| UpdateError::io(install_path.display().to_string(), e))
}

/// Promotes a successful update by deleting the retained backup. Called once the
/// new binary passes the boot health gate.
///
/// # Errors
///
/// [`UpdateError::Io`] only if the backup exists and cannot be removed; a missing
/// backup is fine (already promoted).
pub fn promote(install_path: &Path) -> UpdateResult<()> {
    let backup = backup_path(install_path);
    if backup.exists() {
        std::fs::remove_file(&backup)
            .map_err(|e| UpdateError::io(backup.display().to_string(), e))?;
    }
    Ok(())
}

/// Replaces the CURRENTLY-RUNNING executable with `new_bytes`, delegating the
/// platform-honest atomic replace (incl. the Windows rename-self-aside) to the
/// `self-replace` crate. Keeps the backup the same way [`swap_binary`] does so the
/// boot health-gate can roll back.
///
/// `preflight` checks the new binary staged beside the running one before
/// anything is replaced, as [`replace_running_exe_at`] does on Unix: a binary
/// that cannot start on this machine (for example one that needs a DLL the
/// machine lacks) never replaces a working agent.
///
/// Use this in the live agent; tests drive [`swap_binary`] on a temp path instead.
///
/// # Errors
///
/// Returns `preflight`'s error with the running executable unchanged, or
/// [`UpdateError::Io`] if the current-exe path cannot be resolved or the replace
/// fails.
pub fn replace_running_exe(
    new_bytes: &[u8],
    preflight: impl FnOnce(&Path) -> UpdateResult<()>,
) -> UpdateResult<PathBuf> {
    let exe = std::env::current_exe().map_err(|e| UpdateError::io("current_exe".to_string(), e))?;
    replace_exe_with_preflight(&exe, new_bytes, preflight, |staged| {
        self_replace::self_replace(staged)
    })
}

/// Writes the verified bytes to a same-dir temp, lets `preflight` start it there,
/// keeps a backup, then lets `replace` swap the temp over the live exe (the
/// running-exe lock handling). The temp never outlives the call.
fn replace_exe_with_preflight(
    exe: &Path,
    new_bytes: &[u8],
    preflight: impl FnOnce(&Path) -> UpdateResult<()>,
    replace: impl FnOnce(&Path) -> std::io::Result<()>,
) -> UpdateResult<PathBuf> {
    let tmp = temp_sibling(exe);
    write_executable(&tmp, new_bytes)?;
    let result = (|| {
        preflight(&tmp)?;
        // Back up the current exe before the swap so rollback has a known-good copy.
        let backup = backup_path(exe);
        let _ = std::fs::remove_file(&backup);
        std::fs::copy(exe, &backup)
            .map_err(|e| UpdateError::io(backup.display().to_string(), e))?;
        replace(&tmp).map_err(|e| UpdateError::io(exe.display().to_string(), e))?;
        Ok(backup)
    })();
    let _ = std::fs::remove_file(&tmp);
    result
}

/// Atomically replaces a Unix executable at its previously captured install path.
/// Keeps a copied rollback backup without ever moving the canonical file aside.
/// Unlike a late current_exe lookup, this remains valid after a prior apply or
/// rollback in the same process.
///
/// `preflight` checks the new binary staged beside the install path, with the
/// install's permissions, before anything replaces it, so the install path only
/// ever holds the old binary or one that passed it. A copy of the disk taken at
/// any moment (a checkpoint, a reboot, a power loss) then never starts a binary
/// the startup check would have rolled back, with nothing left to roll it back.
///
/// # Errors
///
/// Returns `preflight`'s error, the install unchanged, or an I/O error if the
/// existing install cannot be inspected, backed up, or atomically replaced.
#[cfg(unix)]
pub fn replace_running_exe_at(
    install_path: &Path,
    new_bytes: &[u8],
    preflight: impl FnOnce(&Path) -> UpdateResult<()>,
) -> UpdateResult<PathBuf> {
    let permissions = std::fs::metadata(install_path)
        .map_err(|error| UpdateError::io(install_path.display().to_string(), error))?
        .permissions();
    let tmp = temp_sibling(install_path);
    write_executable(&tmp, new_bytes)?;
    let backup = backup_path(install_path);
    let result = (|| {
        std::fs::set_permissions(&tmp, permissions)
            .map_err(|error| UpdateError::io(tmp.display().to_string(), error))?;
        preflight(&tmp)?;
        let _ = std::fs::remove_file(&backup);
        std::fs::copy(install_path, &backup)
            .map_err(|error| UpdateError::io(backup.display().to_string(), error))?;
        std::fs::rename(&tmp, install_path)
            .map_err(|error| UpdateError::io(install_path.display().to_string(), error))?;
        Ok(backup)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// A temp file name sibling to `path` on the same directory/filesystem.
fn temp_sibling(path: &Path) -> PathBuf {
    let mut s = path.as_os_str().to_os_string();
    s.push(".new");
    PathBuf::from(s)
}

/// Writes `bytes` to `path`, marks it executable (unix) and flushes it to disk,
/// so a power loss right after the rename cannot leave an empty or partial
/// binary under the live name. On a failure the temp is removed so a partial
/// write never lingers.
fn write_executable(path: &Path, bytes: &[u8]) -> UpdateResult<()> {
    write_executable_with(path, |file| file.write_all(bytes))
}

fn write_executable_with(
    path: &Path,
    write: impl FnOnce(&mut std::fs::File) -> std::io::Result<()>,
) -> UpdateResult<()> {
    let staged = std::fs::File::create(path).and_then(|mut file| {
        write(&mut file)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o755))?;
        }
        file.sync_all()
    });
    staged.map_err(|e| {
        let _ = std::fs::remove_file(path);
        UpdateError::io(path.display().to_string(), e)
    })
}

fn no_parent() -> std::io::Error {
    std::io::Error::new(
        std::io::ErrorKind::InvalidInput,
        "install path has no parent directory",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn a_write_that_fails_part_way_leaves_no_staged_binary() {
        let dir = tempfile::tempdir().expect("directory");
        let staged = dir.path().join("agent.new");
        let failed = write_executable_with(&staged, |file| {
            file.write_all(b"half")?;
            Err(std::io::Error::other("disk full"))
        });
        assert!(failed.is_err());
        assert!(!staged.exists());
    }

    fn read(path: &Path) -> Vec<u8> {
        fs::read(path).expect("read")
    }

    #[cfg(unix)]
    #[test]
    fn captured_install_replacement_preserves_permissions_and_rollback() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("agent");
        fs::write(&bin, b"old").unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o750)).unwrap();
        let backup = replace_running_exe_at(&bin, b"new", |staged| {
            // The candidate as it will be installed, beside the install.
            assert_eq!(read(staged), b"new");
            assert_eq!(staged.parent(), bin.parent());
            assert_eq!(
                fs::metadata(staged).unwrap().permissions().mode() & 0o777,
                0o750
            );
            assert_eq!(read(&bin), b"old");
            Ok(())
        })
        .unwrap();
        assert_eq!(read(&bin), b"new");
        assert_eq!(read(&backup), b"old");
        assert_eq!(
            fs::metadata(&bin).unwrap().permissions().mode() & 0o777,
            0o750
        );
        rollback(&bin).unwrap();
        assert_eq!(read(&bin), b"old");
        replace_running_exe_at(&bin, b"retry", |_| Ok(())).unwrap();
        promote(&bin).unwrap();
        assert_eq!(read(&bin), b"retry");
        assert!(!backup.exists());
        assert!(!temp_sibling(&bin).exists());
    }

    /// A candidate the startup check rejects never reaches the install path,
    /// so no copy of the disk, whenever it is taken, can start it: the install
    /// stays the old binary, with no backup or staged file left beside it.
    #[cfg(unix)]
    #[test]
    fn a_candidate_rejected_by_its_preflight_never_replaces_the_install() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("agent");
        fs::write(&bin, b"old").unwrap();
        let error = replace_running_exe_at(&bin, b"broken", |staged| {
            assert_eq!(read(&bin), b"old", "replaced before its preflight");
            assert!(!backup_path(&bin).exists());
            Err(UpdateError::HealthCheck(format!(
                "{} does not start",
                staged.display()
            )))
        })
        .unwrap_err();
        assert!(matches!(error, UpdateError::HealthCheck(_)), "{error}");
        assert_eq!(read(&bin), b"old");
        assert!(!backup_path(&bin).exists());
        assert!(!temp_sibling(&bin).exists());
    }

    #[test]
    fn swap_replaces_and_keeps_a_backup() {
        let dir = tempfile::tempdir().expect("tempdir");
        let bin = dir.path().join("opengeni-agent");
        fs::write(&bin, b"OLD-v1").expect("seed");

        let backup = swap_binary(&bin, b"NEW-v2").expect("swap");
        assert_eq!(read(&bin), b"NEW-v2", "new bytes are live");
        assert_eq!(read(&backup), b"OLD-v1", "old bytes are retained as backup");
        assert_eq!(backup, backup_path(&bin));
    }

    /// The running-executable replace (the Windows self-update) refuses a
    /// candidate whose startup check fails before it touches the running agent.
    #[test]
    fn a_running_exe_candidate_rejected_by_its_preflight_is_never_swapped_in() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("opengeni-agent.exe");
        fs::write(&exe, b"old").unwrap();
        let error = replace_exe_with_preflight(
            &exe,
            b"broken",
            |staged| {
                assert_eq!(read(staged), b"broken");
                assert_eq!(staged.parent(), exe.parent());
                Err(UpdateError::HealthCheck("exit code: 0xc0000135".into()))
            },
            |_| panic!("a rejected candidate must not be swapped in"),
        )
        .unwrap_err();
        assert!(matches!(error, UpdateError::HealthCheck(_)), "{error}");
        assert_eq!(read(&exe), b"old");
        assert!(!backup_path(&exe).exists());
        assert!(!temp_sibling(&exe).exists());
    }

    #[test]
    fn a_running_exe_candidate_that_passes_its_preflight_is_swapped_in_with_a_backup() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("opengeni-agent.exe");
        fs::write(&exe, b"old").unwrap();
        let backup = replace_exe_with_preflight(
            &exe,
            b"new",
            |_| Ok(()),
            |staged| fs::copy(staged, &exe).map(drop),
        )
        .unwrap();
        assert_eq!(read(&exe), b"new");
        assert_eq!(read(&backup), b"old");
        assert!(!temp_sibling(&exe).exists());
    }

    /// The staged candidate keeps a `.new` suffix after `.exe`; Windows must
    /// still start it so the preflight tests the real binary.
    #[cfg(windows)]
    #[test]
    fn windows_starts_a_staged_candidate_for_its_preflight() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("opengeni-agent.exe");
        fs::write(&exe, b"old").unwrap();
        let this_test_binary = fs::read(std::env::current_exe().unwrap()).unwrap();
        replace_exe_with_preflight(
            &exe,
            &this_test_binary,
            |staged| {
                let status = std::process::Command::new(staged)
                    .args(["--list", "--format", "terse"])
                    .stdout(std::process::Stdio::null())
                    .status()
                    .map_err(|error| UpdateError::io(staged.display().to_string(), error))?;
                if status.success() {
                    Ok(())
                } else {
                    Err(UpdateError::HealthCheck(status.to_string()))
                }
            },
            |staged| fs::copy(staged, &exe).map(drop),
        )
        .unwrap();
        assert_eq!(read(&exe), this_test_binary);
    }

    #[test]
    fn rollback_restores_the_prior_binary() {
        let dir = tempfile::tempdir().expect("tempdir");
        let bin = dir.path().join("opengeni-agent");
        fs::write(&bin, b"OLD-v1").expect("seed");

        swap_binary(&bin, b"NEW-v2-broken").expect("swap");
        assert_eq!(read(&bin), b"NEW-v2-broken");

        // The new binary fails its health gate => roll back to v1.
        rollback(&bin).expect("rollback");
        assert_eq!(read(&bin), b"OLD-v1", "the known-good binary is restored");
        assert!(
            !backup_path(&bin).exists(),
            "the backup is consumed by rollback"
        );
    }

    #[test]
    fn rollback_without_a_backup_is_a_typed_error() {
        let dir = tempfile::tempdir().expect("tempdir");
        let bin = dir.path().join("opengeni-agent");
        fs::write(&bin, b"only-v1").expect("seed");
        // No prior swap => no backup => rollback errors rather than nuking the binary.
        assert!(matches!(
            rollback(&bin).unwrap_err(),
            UpdateError::Io { .. }
        ));
        assert_eq!(read(&bin), b"only-v1", "the live binary is untouched");
    }

    #[test]
    fn promote_deletes_the_backup() {
        let dir = tempfile::tempdir().expect("tempdir");
        let bin = dir.path().join("opengeni-agent");
        fs::write(&bin, b"OLD").expect("seed");
        swap_binary(&bin, b"NEW").expect("swap");
        assert!(backup_path(&bin).exists());
        promote(&bin).expect("promote");
        assert!(
            !backup_path(&bin).exists(),
            "the backup is gone after promote"
        );
        assert_eq!(read(&bin), b"NEW");
    }

    #[cfg(unix)]
    #[test]
    fn swapped_binary_is_executable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().expect("tempdir");
        let bin = dir.path().join("opengeni-agent");
        fs::write(&bin, b"OLD").expect("seed");
        swap_binary(&bin, b"NEW").expect("swap");
        let mode = fs::metadata(&bin).expect("meta").permissions().mode();
        assert_eq!(mode & 0o111, 0o111, "the new binary must be executable");
    }

    #[test]
    fn swap_into_a_fresh_path_works_without_a_prior_binary() {
        // First-ever install (no existing binary, no backup) still places the file.
        let dir = tempfile::tempdir().expect("tempdir");
        let bin = dir.path().join("opengeni-agent");
        let backup = swap_binary(&bin, b"FIRST").expect("swap");
        assert_eq!(read(&bin), b"FIRST");
        assert!(!backup.exists(), "no backup when there was no prior binary");
    }
}
