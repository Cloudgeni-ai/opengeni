//! Whole-bundle macOS updates. Never modify a sealed application's contents.

use std::fs;
use std::io::{Read as _, Seek as _};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::app_install::{apply_with, sweep_locked, try_lock, AppUpdateCleanup, BundleOps};
use crate::{sha256_hex, UpdateError, UpdateResult};

/// Signed manifest target for the complete notarized application ZIP.
pub const APP_BUNDLE_TARGET: &str = "universal-apple-darwin-app";
const EXECUTABLE: &str = "Contents/MacOS/opengeni-agent";

/// Recognizes the official app executable layout without following symlinks.
#[must_use]
pub fn app_bundle_root(executable: &Path) -> Option<&Path> {
    let macos = executable.parent()?;
    let contents = macos.parent()?;
    let app = contents.parent()?;
    (executable.file_name()? == "opengeni-agent"
        && macos.file_name()? == "MacOS"
        && contents.file_name()? == "Contents"
        && app.extension()? == "app")
        .then_some(app)
}

fn invalid(message: impl Into<String>) -> UpdateError {
    UpdateError::HealthCheck(message.into())
}

fn io(path: &Path, error: std::io::Error) -> UpdateError {
    UpdateError::io(path.display().to_string(), error)
}

// Output goes to owned files, avoiding pipe backpressure. The bounds apply to
// waiting and retained diagnostics, including an executable that never exits.
fn run(command: &mut Command, timeout: Duration) -> UpdateResult<String> {
    let mut output =
        tempfile::tempfile().map_err(|error| UpdateError::io("command output", error))?;
    let stdout = output
        .try_clone()
        .map_err(|error| UpdateError::io("command output", error))?;
    let stderr = output
        .try_clone()
        .map_err(|error| UpdateError::io("command output", error))?;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(stdout)
        .stderr(stderr)
        .spawn()
        .map_err(|error| UpdateError::io("app verification command", error))?;
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            result => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(invalid(format!(
                    "app verification command timed out or failed: {result:?}"
                )));
            }
        }
    };
    output
        .rewind()
        .map_err(|error| UpdateError::io("command output", error))?;
    let mut bytes = Vec::new();
    output
        .take(65_536)
        .read_to_end(&mut bytes)
        .map_err(|error| UpdateError::io("command output", error))?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if !status.success() {
        return Err(invalid(format!(
            "app verification failed ({status}): {text}"
        )));
    }
    Ok(text)
}

fn plist(app: &Path, key: &str) -> UpdateResult<String> {
    run(
        Command::new("/usr/bin/plutil")
            .args(["-extract", key, "raw", "-o", "-"])
            .arg(app.join("Contents/Info.plist")),
        Duration::from_secs(10),
    )
    .map(|value| value.trim().to_string())
}

fn verify_signature(app: &Path) -> UpdateResult<String> {
    if !fs::symlink_metadata(app)
        .map_err(|error| io(app, error))?
        .file_type()
        .is_dir()
    {
        return Err(invalid("application must be a real directory"));
    }
    run(
        Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict"])
            .arg(app),
        Duration::from_secs(30),
    )?;
    let identity = run(
        Command::new("/usr/bin/codesign")
            .args(["-d", "--verbose=4"])
            .arg(app),
        Duration::from_secs(10),
    )?;
    let team = identity
        .lines()
        .find_map(|line| line.strip_prefix("TeamIdentifier="))
        .filter(|team| team.len() == 10 && team.bytes().all(|c| c.is_ascii_alphanumeric()))
        .ok_or_else(|| invalid("app has no Developer ID team; reinstall the signed application"))?;
    if plist(app, "CFBundleIdentifier")? != "ai.opengeni.agent"
        || plist(app, "CFBundleExecutable")? != "opengeni-agent"
    {
        return Err(invalid("unexpected signed application identity"));
    }
    let executable = app.join(EXECUTABLE);
    if fs::canonicalize(&executable).map_err(|error| io(&executable, error))? != executable {
        return Err(invalid(
            "application executable must not resolve outside its fixed path",
        ));
    }
    Ok(team.to_string())
}

fn verify_candidate(app: &Path, team: &str, version: &str) -> UpdateResult<String> {
    if verify_signature(app)? != team {
        return Err(invalid("application signing team changed"));
    }
    if plist(app, "CFBundleVersion")? != version
        || plist(app, "CFBundleShortVersionString")? != version
    {
        return Err(invalid(
            "application version differs from signed update manifest",
        ));
    }
    let binary = app.join(EXECUTABLE);
    let output = run(
        Command::new(&binary).arg("--version"),
        Duration::from_secs(10),
    )?;
    if output.trim() != format!("opengeni-agent {version}") {
        return Err(invalid("application executable failed version preflight"));
    }
    let bytes = fs::read(&binary).map_err(|error| io(&binary, error))?;
    Ok(sha256_hex(&bytes))
}

/// The real bundle checks: Developer ID code signatures, the bundle's fixed
/// identity, and its version, for the release this agent runs.
struct MacBundle {
    running_version: &'static str,
}

impl MacBundle {
    const fn current() -> Self {
        Self {
            running_version: env!("CARGO_PKG_VERSION"),
        }
    }
}

impl BundleOps for MacBundle {
    fn installed_team(&self, app: &Path) -> UpdateResult<String> {
        verify_signature(app)
    }

    fn extract(&self, archive: &Path, into: &Path) -> UpdateResult<()> {
        // Only artifact bytes already authenticated by minisign + signed-manifest
        // SHA reach ditto. Its extraction preserves sealed resources and helpers.
        run(
            Command::new("/usr/bin/ditto")
                .args(["-x", "-k"])
                .arg(archive)
                .arg(into),
            Duration::from_secs(120),
        )
        .map(|_| ())
    }

    fn verify_candidate(&self, app: &Path, team: &str, version: &str) -> UpdateResult<String> {
        verify_candidate(app, team, version)
    }

    fn installed_is_running_release(&self, app: &Path) -> bool {
        verify_signature(app)
            .and_then(|team| verify_candidate(app, &team, self.running_version))
            .is_ok()
    }

    fn is_complete_app(&self, app: &Path) -> bool {
        // A strict deep signature check covers every sealed file and helper.
        verify_signature(app).is_ok()
    }
}

fn installed_app(executable: &Path) -> UpdateResult<std::path::PathBuf> {
    let app = app_bundle_root(executable).ok_or_else(|| invalid("not an app-bundle install"))?;
    fs::canonicalize(app).map_err(|error| io(app, error))
}

pub(crate) fn apply(
    executable: &Path,
    verified_zip: &[u8],
    version: &str,
    commit: impl FnOnce(&str) -> UpdateResult<()>,
) -> UpdateResult<String> {
    let app = installed_app(executable)?;
    apply_with(&MacBundle::current(), &app, verified_zip, version, commit)
}

/// Removes the copies earlier app updates and interrupted installers left
/// beside the installed app (see [`sweep_locked`]). `None` when another update
/// holds the app's update lock: that update cleans up itself.
pub(crate) fn clean_leftovers(executable: &Path) -> UpdateResult<Option<AppUpdateCleanup>> {
    let app = installed_app(executable)?;
    let Some(_lock) = try_lock(&app)? else {
        return Ok(None);
    };
    Ok(Some(sweep_locked(&MacBundle::current(), &app)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_install::{exchange_and_commit, Transaction, APP_DIR_NAME};
    use std::path::PathBuf;

    #[test]
    fn binary_update_cannot_modify_a_sealed_app() {
        let pending = crate::PendingUpdate {
            version: "1.0.0".into(),
            force: false,
            bytes: b"replacement".to_vec(),
        };
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("OpenGeni Agent.app").join(EXECUTABLE);
        fs::create_dir_all(executable.parent().unwrap()).unwrap();
        fs::write(&executable, "original").unwrap();
        assert!(pending
            .apply_to(&executable)
            .unwrap_err()
            .to_string()
            .contains("complete signed app"));
        assert!(pending.apply_running_at(&executable, |_| Ok(())).is_err());
        let alias = dir.path().join("agent");
        std::os::unix::fs::symlink(&executable, &alias).unwrap();
        assert!(pending.apply_to(&alias).is_err());
        assert!(pending.apply_running_at(&alias, |_| Ok(())).is_err());
        assert!(fs::symlink_metadata(&alias)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::read_to_string(executable).unwrap(), "original");
    }

    #[test]
    fn failed_receipt_restores_entire_app_including_helpers() {
        let dir = tempfile::tempdir().unwrap();
        let installed = dir.path().join("Installed.app");
        let staged = dir.path().join("Staged.app");
        for (path, version) in [(&installed, "old"), (&staged, "new")] {
            fs::create_dir_all(path.join("Contents/Helpers")).unwrap();
            fs::write(path.join("Contents/Helpers/browser"), version).unwrap();
            fs::write(path.join("seal"), version).unwrap();
        }
        let result = exchange_and_commit(&MacBundle::current(), &installed, &staged, || {
            assert_eq!(fs::read_to_string(installed.join("seal")).unwrap(), "new");
            Err(invalid("receipt disk full"))
        });
        let Transaction::RolledBack(error) = result else {
            panic!("expected a confirmed rollback");
        };
        assert!(error.to_string().contains("rolled back"));
        assert_eq!(fs::read_to_string(installed.join("seal")).unwrap(), "old");
        assert_eq!(
            fs::read_to_string(installed.join("Contents/Helpers/browser")).unwrap(),
            "old"
        );
        assert_eq!(fs::read_to_string(staged.join("seal")).unwrap(), "new");
    }

    #[test]
    fn copies_nothing_verifies_are_never_removed() {
        // Unsigned stand-ins: neither the installed app nor the copy passes
        // codesign, so nothing shows which one is good.
        let dir = tempfile::tempdir().unwrap();
        let dir = fs::canonicalize(dir.path()).unwrap();
        let app = dir.join(APP_DIR_NAME);
        fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        fs::write(app.join(EXECUTABLE), "original").unwrap();
        let copy = dir.join(".opengeni-app-update-abc123").join(APP_DIR_NAME);
        fs::create_dir_all(copy.join("Contents/MacOS")).unwrap();
        fs::write(copy.join(EXECUTABLE), "previous").unwrap();
        let report = clean_leftovers(&app.join(EXECUTABLE)).unwrap().unwrap();
        assert_eq!(report.undecided, 1);
        assert_eq!(report.removed, 0);
        assert_eq!(
            fs::read_to_string(copy.join(EXECUTABLE)).unwrap(),
            "previous"
        );
    }

    #[test]
    fn invalid_bundle_is_rejected_before_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("OpenGeni Agent.app");
        fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        let executable = app.join(EXECUTABLE);
        fs::write(&executable, "original").unwrap();
        assert!(apply(&executable, b"invalid zip", "1.0.0", |_| panic!(
            "must not commit"
        ))
        .is_err());
        assert_eq!(fs::read_to_string(executable).unwrap(), "original");
    }

    #[test]
    #[ignore = "requires official signed ZIP and installed app; operates only on a disposable copy"]
    fn official_signed_app_roundtrip_and_rollback() {
        let source = PathBuf::from(std::env::var_os("OPENGENI_TEST_SIGNED_APP").unwrap());
        let zip = fs::read(std::env::var_os("OPENGENI_TEST_SIGNED_APP_ZIP").unwrap()).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let dir = fs::canonicalize(dir.path()).unwrap();
        let app = dir.join("OpenGeni Agent.app");
        run(
            Command::new("/usr/bin/ditto").arg(&source).arg(&app),
            Duration::from_secs(120),
        )
        .unwrap();
        let version = plist(&source, "CFBundleVersion").unwrap();
        let alias = dir.join("opengeni-agent");
        std::os::unix::fs::symlink(app.join(EXECUTABLE), &alias).unwrap();
        let resolved = fs::canonicalize(&alias).unwrap();
        let before = verify_candidate(&app, &verify_signature(&app).unwrap(), &version).unwrap();
        let hash = apply(&resolved, &zip, &version, |hash| {
            assert_eq!(hash, before);
            Ok(())
        })
        .unwrap();
        assert_eq!(hash, before);
        assert!(fs::symlink_metadata(&alias)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::canonicalize(&alias).unwrap(), resolved);
        assert!(apply(&app.join(EXECUTABLE), &zip, "99.0.0", |_| panic!(
            "must not commit"
        ))
        .unwrap_err()
        .to_string()
        .contains("version differs"));
        assert!(
            apply(&app.join(EXECUTABLE), &zip, &version, |_| Err(invalid(
                "receipt failure"
            )))
            .unwrap_err()
            .to_string()
            .contains("rolled back")
        );
        assert_eq!(
            verify_candidate(&app, &verify_signature(&app).unwrap(), &version).unwrap(),
            before
        );
        // Neither the update nor its confirmed rollback left a copy behind.
        let mut beside: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        beside.sort();
        assert_eq!(
            beside,
            [
                format!(".{APP_DIR_NAME}.update.lock"),
                APP_DIR_NAME.to_owned(),
                "opengeni-agent".to_owned(),
            ]
        );
    }
}
