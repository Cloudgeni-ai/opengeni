use std::path::Path;
use std::process::Stdio;

use opengeni_agent_proto::v1::{
    ExecRequest, FsListRequest, FsMkdirRequest, FsMoveRequest, FsReadRequest, FsRemoveRequest,
    FsStatRequest, FsWriteRequest,
};

use super::contained_exec::PROGRAM_NAME_LIMIT;
#[cfg(unix)]
use super::working_directory::recreate_directory;
#[cfg(unix)]
use super::working_directory::RecreatedCwd;
use super::*;
#[cfg(unix)]
use crate::run_as::RunAsIdentity;
#[cfg(unix)]
use std::time::Duration;

/// A platform rooted at a fresh temp dir, plus the dir guard (kept alive so it
/// is not reaped while the test runs).
fn rooted() -> (NativePlatform, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("tempdir");
    let platform = NativePlatform::with_root(dir.path());
    (platform, dir)
}

fn rooted_with_home() -> (NativePlatform, tempfile::TempDir, tempfile::TempDir) {
    let root = tempfile::tempdir().expect("root tempdir");
    let home = tempfile::tempdir().expect("home tempdir");
    let mut platform = NativePlatform::with_root(root.path());
    platform.home_dir = Some(home.path().to_path_buf());
    (platform, root, home)
}

#[tokio::test]
async fn a_browser_request_reports_why_browsers_cannot_run_here() {
    let request = v1::BrowserControlEnsureRequest::default();
    let (platform, _dir) = rooted();
    let unknown = platform.browser_control_ensure(&request).await.unwrap_err();
    assert!(matches!(unknown, PlatformError::Unsupported(ref message)
            if message.contains("browser controller sidecar is unavailable")));
    assert!(unknown.to_agent_error().detail.is_empty());
    let platform = platform.with_browser_control_unavailable("no loader here");
    let known = platform.browser_control_ensure(&request).await.unwrap_err();
    assert!(
        matches!(known, PlatformError::UnsupportedPlatform(ref message) if message == "no loader here")
    );
    assert_eq!(
        known
            .to_agent_error()
            .detail
            .get(crate::UNSUPPORTED_DETAIL_KEY)
            .map(String::as_str),
        Some(crate::UNSUPPORTED_PLATFORM)
    );
}

#[test]
fn workspace_root_keeps_a_chosen_directory_and_replaces_a_filesystem_root() {
    // Host-native absolute paths: a Windows path needs its drive.
    let (root, home, work) = if cfg!(windows) {
        (r"C:\", r"C:\Users\me", r"C:\srv\work")
    } else {
        ("/", "/Users/me", "/srv/work")
    };
    let home = Path::new(home);
    assert_eq!(
        resolve_workspace_root(Some(PathBuf::from(work)), Some(home), None),
        PathBuf::from(work)
    );
    assert_eq!(
        resolve_workspace_root(Some(PathBuf::from(root)), Some(home), None),
        home.to_path_buf()
    );
    assert_eq!(
        resolve_workspace_root(None, Some(home), None),
        home.to_path_buf()
    );
    // Without a usable home there is nothing better than the directory we have.
    assert_eq!(
        resolve_workspace_root(Some(PathBuf::from(root)), None, None),
        PathBuf::from(root)
    );
    assert_eq!(
        resolve_workspace_root(Some(PathBuf::from(root)), Some(Path::new(root)), None),
        PathBuf::from(root)
    );
    assert_eq!(
        resolve_workspace_root(Some(PathBuf::from(root)), Some(Path::new("relative")), None),
        PathBuf::from(root)
    );
}

#[test]
fn workspace_root_replaces_the_windows_system_directory() {
    // Host-native absolute paths; the comparison ignores case and separators.
    let (system, launch, home, other) = if cfg!(windows) {
        (
            r"C:\Windows",
            r"C:\WINDOWS\system32",
            r"C:\Users\me",
            r"C:\WindowsApps",
        )
    } else {
        ("/Windows", "/WINDOWS/system32", "/Users/me", "/WindowsApps")
    };
    let (system, home) = (Path::new(system), Path::new(home));
    // A service started in the system directory works from the user's home.
    assert_eq!(
        resolve_workspace_root(Some(PathBuf::from(launch)), Some(home), Some(system)),
        home.to_path_buf()
    );
    // A sibling that merely shares the prefix is kept.
    assert_eq!(
        resolve_workspace_root(Some(PathBuf::from(other)), Some(home), Some(system)),
        PathBuf::from(other)
    );
    // A system account's profile lives under the system directory too, so it
    // is no better: keep the launch directory.
    let system_profile = system.join("system32").join("config").join("systemprofile");
    assert_eq!(
        resolve_workspace_root(
            Some(PathBuf::from(launch)),
            Some(&system_profile),
            Some(system)
        ),
        PathBuf::from(launch)
    );
}

/// A service manager that starts the agent at `/` (launchd without a
/// `WorkingDirectory`) must still give it a writable workspace: the process
/// moves into the user's home and reports that as its workspace root. Runs in
/// a child copy of this test binary because the working directory is
/// process-wide.
#[cfg(unix)]
#[test]
fn agent_started_at_the_filesystem_root_works_in_the_users_home() {
    const CHILD: &str = "OPENGENI_TEST_FILESYSTEM_ROOT_CWD_CHILD";
    if std::env::var_os(CHILD).is_some() {
        let moved = adopt_workspace_working_directory().expect("adopt home");
        let platform = NativePlatform::new();
        println!("moved={}", moved.is_some());
        println!("cwd={}", std::env::current_dir().expect("cwd").display());
        println!("root={}", platform.workspace_root());
        return;
    }
    let home = tempfile::tempdir().expect("home tempdir");
    let home_path = home.path().canonicalize().expect("canonical home");
    let output = std::process::Command::new(std::env::current_exe().expect("test binary"))
        .args([
            "--exact",
            "native::tests::agent_started_at_the_filesystem_root_works_in_the_users_home",
            "--nocapture",
            "--test-threads=1",
        ])
        .current_dir("/")
        .env(CHILD, "1")
        .env("HOME", &home_path)
        .env_remove("USERPROFILE")
        .output()
        .expect("run child test");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success(), "child failed: {stdout}");
    assert!(stdout.contains("moved=true"), "{stdout}");
    assert!(
        stdout.contains(&format!("cwd={}\n", home_path.display())),
        "{stdout}"
    );
    assert!(
        stdout.contains(&format!("root={}\n", home_path.display())),
        "{stdout}"
    );
}

/// TEST-ONLY NixOS-sandbox fork/exec transient-ENOENT mitigation.
///
/// Under the default parallel `cargo test`, this NixOS sandbox intermittently
/// fails a `fork`/`exec` of a *known-present* binary (`/bin/sh`) with
/// `ENOENT` ("No such file or directory", os error 2) purely from concurrent
/// subprocess churn — re-running the same test with `--test-threads=1` always
/// passes. It is NOT a code bug (production agents on normal Linux never hit
/// it), but a non-deterministic gate is unacceptable, so the test harness
/// retries the spawn a few times when — and ONLY when — the failure is that
/// transient spawn ENOENT for a binary the caller KNOWS is installed.
///
/// This is strictly a `#[cfg(test)]` helper: production exec paths are
/// untouched, so a user command that genuinely does not exist still returns
/// `NotFound` immediately with no masking. Callers must only wrap spawns of
/// binaries they have already confirmed are present (the exec tests gate on
/// the platform shell); tests that deliberately assert
/// `NotFound` for a missing target must NOT route through here.
async fn retry_transient_spawn<T, F, Fut>(mut op: F) -> PlatformResult<T>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = PlatformResult<T>>,
{
    const MAX_ATTEMPTS: u32 = 6;
    for attempt in 1..=MAX_ATTEMPTS {
        match op().await {
            Ok(value) => return Ok(value),
            Err(err) if attempt < MAX_ATTEMPTS && is_transient_spawn_enoent(&err) => {
                tokio::time::sleep(std::time::Duration::from_millis(5 * u64::from(attempt))).await;
            }
            Err(err) => return Err(err),
        }
    }
    unreachable!("the loop returns on the final attempt")
}

/// True only for the NixOS-sandbox transient spawn `ENOENT` described on
/// [`retry_transient_spawn`]: an error whose message is from a *spawn* context
/// (`spawn git`, `spawn <cmd>`) and carries the os-error-2 signature. A genuine
/// missing-file/missing-ref `NotFound` (e.g. an `fs_read` of a path that does
/// not exist) has no `spawn` context and is therefore never matched, so those
/// assertions keep failing/asserting immediately.
fn is_transient_spawn_enoent(err: &PlatformError) -> bool {
    let message = match err {
        PlatformError::NotFound(m) => m.as_str(),
        PlatformError::Os { message, .. } => message.as_str(),
        _ => return false,
    };
    message.contains("spawn")
        && (message.contains("os error 2") || message.contains("No such file or directory"))
}

/// argv for a portable "print a fixed string" used by the exec tests.
///
/// Uses the shell's `echo` BUILTIN (`shell = true`) rather than spawning
/// `printf`/`echo` as a coreutil: on NixOS there is no `/bin/printf` (coreutils
/// live in the nix profile) and, under heavy parallel test load, a coreutil
/// fork/exec intermittently ENOENTs in this sandbox. A shell builtin needs no
/// second fork, the platform shell is a stable absolute path (`/bin/sh`,
/// `cmd.exe`), and the test still asserts real stdout capture (the callers use
/// `contains`, tolerating `echo`'s trailing newline).
fn echo_request(text: &str) -> ExecRequest {
    ExecRequest {
        command: vec![format!("echo {text}")],
        shell: true,
        ..Default::default()
    }
}

const EXEC_DESCENDANT_PID_FILE_ENV: &str = "OPENGENI_TEST_EXEC_DESCENDANT_PID_FILE";

/// Names how the re-executed child hides `/dev` (`rw` or `ro` tmpfs).
#[cfg(target_os = "linux")]
const HIDDEN_NULL_DEVICE_MODE_ENV: &str = "OPENGENI_TEST_HIDDEN_NULL_DEVICE_MODE";
/// The parent's mount namespace, so the child can prove it is in another one
/// before it mounts anything over `/dev`.
#[cfg(target_os = "linux")]
const HIDDEN_NULL_DEVICE_PARENT_NS_ENV: &str = "OPENGENI_TEST_HIDDEN_NULL_DEVICE_PARENT_NS";

/// The `unshare` arguments that give a child a private mount namespace it
/// may mount in: a plain mount namespace when the tests run as root, else a
/// rootless user namespace. `None` where neither is permitted.
#[cfg(target_os = "linux")]
fn private_mount_namespace_args() -> Option<&'static [&'static str]> {
    const ROOTLESS: &[&str] = &["--user", "--map-root-user", "--mount"];
    const ROOT: &[&str] = &["--mount", "--propagation", "private"];
    let works = |args: &[&str]| {
        std::process::Command::new("unshare")
            .args(args)
            .arg("true")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    };
    // Real root tries its own form first: in a rootless user namespace it
    // would no longer be real root, so the repair would never be checked.
    if nix::unistd::geteuid().is_root() && works(ROOT) {
        Some(ROOT)
    } else if works(ROOTLESS) {
        Some(ROOTLESS)
    } else {
        None
    }
}

/// Regression: a chat's command ran `rm -rf /dev/null` as root on a compute
/// box, and every later process start failed with "not found: spawn or apply
/// execution containment" until the box was rebooted. The agent must keep
/// starting programs once `/dev/null` is gone, whether or not it can put the
/// device back (`rw`: repair allowed as real root; `ro`: never repairable).
/// Skips where no private mount namespace is permitted, unless
/// `OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE` is set (Linux agent CI).
#[cfg(target_os = "linux")]
#[test]
fn exec_starts_programs_after_dev_null_is_removed() {
    let Some(namespace) = private_mount_namespace_args() else {
        assert!(
                std::env::var_os("OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE")
                    .is_none_or(|value| value.is_empty()),
                "OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE is set, but this machine permits no private mount namespace"
            );
        eprintln!("skipping: this machine permits no private mount namespace");
        return;
    };
    let parent_ns = std::fs::read_link("/proc/self/ns/mnt").expect("own mount namespace");
    for mode in ["rw", "ro"] {
        let output = std::process::Command::new("unshare")
            .args(namespace)
            .arg(std::env::current_exe().expect("current test executable"))
            .args([
                "--ignored",
                "--exact",
                "native::tests::hidden_null_device_child",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(HIDDEN_NULL_DEVICE_MODE_ENV, mode)
            .env(HIDDEN_NULL_DEVICE_PARENT_NS_ENV, &parent_ns)
            .output()
            .expect("run the hidden /dev child");
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "mode {mode}: the child failed\nstdout:\n{stdout}\nstderr:\n{stderr}"
        );
    }
}

/// Runs only when re-executed by
/// [`exec_starts_programs_after_dev_null_is_removed`]: hides `/dev` behind an
/// empty tmpfs in this private mount namespace, then starts a program.
#[cfg(target_os = "linux")]
#[tokio::test]
#[ignore = "re-executed inside a private mount namespace by exec_starts_programs_after_dev_null_is_removed"]
async fn hidden_null_device_child() {
    let Ok(mode) = std::env::var(HIDDEN_NULL_DEVICE_MODE_ENV) else {
        return;
    };
    let parent_ns =
        std::env::var_os(HIDDEN_NULL_DEVICE_PARENT_NS_ENV).expect("the parent's mount namespace");
    let own_ns = std::fs::read_link("/proc/self/ns/mnt").expect("own mount namespace");
    assert_ne!(
        own_ns.as_os_str(),
        parent_ns.as_os_str(),
        "refusing to hide /dev outside a private mount namespace"
    );
    // The agent is up (platform built) before the device disappears.
    let (platform, _dir) = rooted();
    let mounted = std::process::Command::new("mount")
        .args(["-t", "tmpfs", "-o", &mode, "none", "/dev"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("run mount");
    assert!(mounted.success(), "mount an empty /dev");
    assert!(!Path::new("/dev/null").exists(), "/dev/null must be gone");

    // `Command::output` opens /dev/null by path for stdin. This changes
    // nothing, so the exec below still meets the missing device.
    let bare = std::process::Command::new("true").output();
    assert!(
        bare.as_ref()
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound),
        "{bare:?}"
    );

    let response = platform
        .exec(&echo_request("still-starts"))
        .await
        .expect("a program starts after /dev/null was removed");
    assert!(
        String::from_utf8_lossy(&response.stdout).contains("still-starts"),
        "stdout: {:?}",
        response.stdout
    );
    let state = crate::null_device::inspect(Path::new("/dev/null"));
    if mode == "ro" {
        assert_eq!(state, crate::null_device::NullDeviceState::Missing);
    } else if nix::unistd::geteuid().is_root() && in_initial_user_namespace() {
        // Real root may mknod, so the agent puts the device back.
        assert_eq!(state, crate::null_device::NullDeviceState::Healthy);
    }
    eprintln!("mode {mode}: /dev/null afterwards: {state:?}");

    // The agent's other program starts (self-update check, metrics,
    // service probes, app launch) hand `Command::output` the retained
    // device instead. Checked after exec, so exec's own repair is what the
    // checks above saw; in `ro` the device is still missing here.
    let probed = std::process::Command::new("true")
        .stdin(crate::discarded_stdio())
        .output()
        .expect("a program starts with the retained null device");
    assert!(probed.status.success());
    if mode == "ro" {
        assert_eq!(
            crate::null_device::inspect(Path::new("/dev/null")),
            crate::null_device::NullDeviceState::Missing
        );
    }
}

/// Whether this process's root is the machine's root, not a user
/// namespace's (which may not create device nodes).
#[cfg(target_os = "linux")]
fn in_initial_user_namespace() -> bool {
    std::fs::read_to_string("/proc/self/uid_map")
        .is_ok_and(|map| map.split_whitespace().collect::<Vec<_>>() == ["0", "0", "4294967295"])
}

/// Names how the re-executed child hides `/bin/sh`: `rw` (a fallback
/// shell remains and `/bin/sh` may be restored), `ro` (a fallback remains,
/// nothing may be restored) or `none` (no shell remains).
#[cfg(target_os = "linux")]
const HIDDEN_SHELL_MODE_ENV: &str = "OPENGENI_TEST_HIDDEN_SHELL_MODE";

/// Regression: a chat's command ran `mv /bin/sh …` as root on a compute
/// box, and every later command failed with "not found: spawn or apply
/// execution containment …" (the shell and the exec anchor are both
/// `/bin/sh`), across restarts, because the root disk keeps the damage.
/// The agent must keep running commands with dash or bash, put `/bin/sh`
/// back where it may, and name the missing shell when none is left.
/// Skips where no private mount namespace is permitted, unless
/// `OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE` is set (Linux agent CI).
#[cfg(target_os = "linux")]
#[test]
fn exec_runs_commands_after_bin_sh_is_moved_away() {
    let Some(namespace) = private_mount_namespace_args() else {
        assert!(
                std::env::var_os("OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE")
                    .is_none_or(|value| value.is_empty()),
                "OPENGENI_AGENT_REQUIRE_MOUNT_NAMESPACE is set, but this machine permits no private mount namespace"
            );
        eprintln!("skipping: this machine permits no private mount namespace");
        return;
    };
    let parent_ns = std::fs::read_link("/proc/self/ns/mnt").expect("own mount namespace");
    for mode in ["rw", "ro", "none"] {
        let output = std::process::Command::new("unshare")
            .args(namespace)
            .arg(std::env::current_exe().expect("current test executable"))
            .args([
                "--ignored",
                "--exact",
                "native::tests::hidden_shell_child",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(HIDDEN_SHELL_MODE_ENV, mode)
            .env(HIDDEN_NULL_DEVICE_PARENT_NS_ENV, &parent_ns)
            .output()
            .expect("run the hidden /bin/sh child");
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "mode {mode}: the child failed\nstdout:\n{stdout}\nstderr:\n{stderr}"
        );
    }
}

/// Runs only when re-executed by
/// [`exec_runs_commands_after_bin_sh_is_moved_away`]: in this private
/// mount namespace, hides the directory holding `/bin/sh` (and, on a
/// merged-`/usr` system, every shell in it) behind a tmpfs that holds at
/// most one fallback shell, then runs commands.
#[cfg(target_os = "linux")]
#[tokio::test]
#[ignore = "re-executed inside a private mount namespace by exec_runs_commands_after_bin_sh_is_moved_away"]
#[allow(clippy::too_many_lines)] // one ordered scenario per mode
async fn hidden_shell_child() {
    use std::os::unix::fs::PermissionsExt;

    let Ok(mode) = std::env::var(HIDDEN_SHELL_MODE_ENV) else {
        return;
    };
    let parent_ns =
        std::env::var_os(HIDDEN_NULL_DEVICE_PARENT_NS_ENV).expect("the parent's mount namespace");
    let own_ns = std::fs::read_link("/proc/self/ns/mnt").expect("own mount namespace");
    assert_ne!(
        own_ns.as_os_str(),
        parent_ns.as_os_str(),
        "refusing to hide /bin outside a private mount namespace"
    );
    let system = Path::new("/bin/sh");
    let bin = std::fs::canonicalize(system.parent().expect("/bin")).expect("canonical /bin");
    // The first fallback that exists now, kept to be put back under the
    // tmpfs at the same name.
    let fallback = HIDDEN_SHELL_FALLBACKS
        .iter()
        .map(Path::new)
        .find(|shell| executable_file(shell))
        .expect("the test machine has dash or bash");
    let fallback_bytes =
        std::fs::read(std::fs::canonicalize(fallback).expect("fallback")).expect("read it");
    let fallback_name = fallback.file_name().expect("a file name");
    // Opengeni's command wrappers re-execute the shell through setsid.
    let setsid_bytes = std::fs::read(std::fs::canonicalize(which("setsid")).expect("setsid"))
        .expect("read setsid");
    // `mount` itself is usually in the hidden directory: keep a copy.
    let tools = tempfile::tempdir().expect("tempdir");
    let mount = tools.path().join("mount");
    std::fs::copy(
        std::fs::canonicalize(which("mount")).expect("mount"),
        &mount,
    )
    .expect("copy mount");

    // The agent is up (platform built) before the shell disappears.
    let (platform, _dir) = rooted();
    let mounted = std::process::Command::new(&mount)
        .args(["-t", "tmpfs", "-o", "rw", "none"])
        .arg(&bin)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("run mount");
    assert!(mounted.success(), "mount an empty {}", bin.display());
    assert!(
        std::fs::symlink_metadata(system).is_err(),
        "/bin/sh must be gone"
    );
    if mode != "none" {
        let kept = bin.join(fallback_name);
        std::fs::write(&kept, &fallback_bytes).expect("put the fallback back");
        std::fs::set_permissions(&kept, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        assert!(executable_file(fallback));
        let setsid = bin.join("setsid");
        std::fs::write(&setsid, &setsid_bytes).expect("put setsid back");
        std::fs::set_permissions(&setsid, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    }
    if mode == "ro" {
        let remounted = std::process::Command::new(&mount)
            // Only the mount's flags: a user namespace may not remount
            // the tmpfs itself.
            .args(["-o", "remount,ro,bind"])
            .arg(&bin)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("run mount");
        assert!(remounted.success(), "remount {} read-only", bin.display());
    }
    // The fallback the agent should now pick (on a merged-`/usr` system,
    // the one just put back; elsewhere one outside the hidden directory).
    let expected = HIDDEN_SHELL_FALLBACKS
        .iter()
        .map(Path::new)
        .find(|shell| executable_file(shell));

    let explicit = ExecRequest {
        command: vec![
            system.display().to_string(),
            "-c".to_string(),
            "echo explicit-sh".to_string(),
        ],
        ..Default::default()
    };
    if mode == "none" {
        if let Some(left) = expected {
            eprintln!(
                "skipping mode none: {} is outside the hidden directory",
                left.display()
            );
            return;
        }
        let error = platform
            .exec(&echo_request("no-shell"))
            .await
            .expect_err("nothing can start without a shell");
        let message = error.to_string();
        assert!(
            message.contains(&format!(
                "spawn or apply execution containment for program \"{}\" ({})",
                system.display(),
                HIDDEN_SHELL_NOTE
            )),
            "{message}"
        );
        assert!(!message.contains("echo no-shell"), "{message}");
        eprintln!("mode {mode}: {message}");
        return;
    }

    let response = platform
        .exec(&echo_request("still-runs"))
        .await
        .expect("a shell command runs after /bin/sh was moved away");
    assert_eq!(
        String::from_utf8_lossy(&response.stdout).trim(),
        "still-runs"
    );
    let response = platform
        .exec(&explicit)
        .await
        .expect("an explicit /bin/sh command runs after it was moved away");
    assert_eq!(
        String::from_utf8_lossy(&response.stdout).trim(),
        "explicit-sh"
    );
    // A wrapper that starts the shell by path, as Opengeni's command
    // wrappers do, gets the fallback from the agent while /bin/sh is gone.
    let response = platform
        .exec(&ExecRequest {
            command: vec![
                r#"exec setsid "${OPENGENI_SYSTEM_SHELL:-/bin/sh}" -c 'echo via-setsid'"#
                    .to_string(),
            ],
            shell: true,
            ..Default::default()
        })
        .await
        .expect("a setsid re-exec runs after /bin/sh was moved away");
    assert_eq!(
        String::from_utf8_lossy(&response.stdout).trim(),
        "via-setsid",
        "exit {:?}, stderr {}",
        response.exit_code,
        String::from_utf8_lossy(&response.stderr)
    );

    let link = std::fs::read_link(system).ok();
    if mode == "ro" {
        assert_eq!(link, None, "a read-only /bin is never changed");
    } else if nix::unistd::geteuid().is_root() {
        // Root restores /bin/sh as a link to the fallback it used.
        assert_eq!(link.as_deref(), expected);
        assert!(executable_file(system));
    }
    eprintln!("mode {mode}: /bin/sh afterwards: {link:?}");
}

/// Where the agent looks for a shell once `/bin/sh` is gone, in order.
#[cfg(target_os = "linux")]
const HIDDEN_SHELL_FALLBACKS: [&str; 4] =
    ["/bin/dash", "/usr/bin/dash", "/bin/bash", "/usr/bin/bash"];
/// The note a start carries when no shell is left.
#[cfg(target_os = "linux")]
const HIDDEN_SHELL_NOTE: &str = "the shell /bin/sh is missing and no dash or bash was found";

/// Whether `path` is a file this process may execute.
#[cfg(target_os = "linux")]
fn executable_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|meta| meta.is_file())
        && nix::unistd::access(path, nix::unistd::AccessFlags::X_OK).is_ok()
}

/// The first `name` on `PATH`.
#[cfg(target_os = "linux")]
fn which(name: &str) -> PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
        .unwrap_or_else(|| panic!("{name} is not on PATH"))
}

/// A shell command that prints the working directory as the OS names it.
/// Windows runs shell commands through cmd.exe, where `pwd` can only be a
/// POSIX tool printing a `/c/...` path the OS can't resolve; `cd` is the
/// cmd.exe built-in.
const PRINT_CWD: &str = if cfg!(windows) { "cd" } else { "pwd" };

/// Regression: a chat moved `/workspace` away on a compute box, and every
/// command failed with "not found: exec working directory /workspace"
/// until a later turn's setup made it again. A missing workspace root or
/// home directory is created again and the command runs there.
#[tokio::test]
async fn exec_recreates_a_missing_workspace_root_or_home() {
    let parent = tempfile::tempdir().expect("tempdir");
    let root = parent.path().join("workspace");
    let home = parent.path().join("agent-home");
    let mut platform = NativePlatform::with_root(&root);
    platform.home_dir = Some(home.clone());
    let pwd = |cwd: &str| ExecRequest {
        command: vec![PRINT_CWD.to_string()],
        shell: true,
        cwd: cwd.to_string(),
        ..Default::default()
    };
    let reported = |response: &v1::ExecResponse| {
        std::fs::canonicalize(String::from_utf8_lossy(&response.stdout).trim())
            .expect("canonicalize the reported cwd")
    };

    // The default cwd (the root), then the root named explicitly.
    for cwd in [String::new(), root.display().to_string()] {
        if root.exists() {
            std::fs::remove_dir(&root).expect("move the root away");
        }
        let request = pwd(&cwd);
        let response = retry_transient_spawn(|| platform.exec(&request))
            .await
            .expect("a command runs in a missing workspace root");
        assert_eq!(response.exit_code, 0);
        assert!(root.is_dir(), "the workspace root is back");
        assert_eq!(
            reported(&response),
            std::fs::canonicalize(&root).expect("root")
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&root).expect("root").permissions().mode();
        assert_eq!(mode & 0o777, 0o755, "{mode:o}");
    }

    // The home directory, through `~`: private to its owner.
    let request = pwd("~");
    let response = retry_transient_spawn(|| platform.exec(&request))
        .await
        .expect("a command runs in a missing home directory");
    assert!(home.is_dir(), "the home directory is back");
    assert_eq!(
        reported(&response),
        std::fs::canonicalize(&home).expect("home")
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&home).expect("home").permissions().mode();
        assert_eq!(mode & 0o777, 0o700, "{mode:o}");
    }

    // Commands that find it missing at the same time all run.
    std::fs::remove_dir(&home).expect("move the home away again");
    let (first, second, third, fourth) = tokio::join!(
        platform.exec(&request),
        platform.exec(&request),
        platform.exec(&request),
        platform.exec(&request)
    );
    for response in [first, second, third, fourth] {
        let response = response.expect("every concurrent command runs");
        assert_eq!(response.exit_code, 0);
    }
    // The home has its mode, and nothing but the root and the home is
    // left in their parent. (This runtime is single-threaded, so these
    // commands do not truly race; the test below races real threads.)
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&home).expect("home").permissions().mode();
        assert_eq!(mode & 0o777, 0o700, "{mode:o}");
    }
    let mut entries: Vec<_> = std::fs::read_dir(parent.path())
        .expect("read the parent")
        .map(|entry| entry.expect("entry").file_name())
        .collect();
    entries.sort();
    assert_eq!(entries, ["agent-home", "workspace"], "{entries:?}");

    // A home is only created inside an existing parent.
    let nested = parent.path().join("homes").join("agent");
    platform.home_dir = Some(nested.clone());
    let error = platform
        .exec(&pwd("~"))
        .await
        .expect_err("a home whose parent is gone is not created");
    assert!(matches!(error, PlatformError::NotFound(_)), "{error}");
    assert!(!nested.exists());

    // Any other missing directory is still not found, and not created.
    let other = root.join("missing-project");
    let error = platform
        .exec(&pwd(&other.display().to_string()))
        .await
        .expect_err("another missing cwd still fails");
    assert!(matches!(error, PlatformError::NotFound(_)), "{error}");
    assert!(
        error.to_string().contains("exec working directory"),
        "{error}"
    );
    assert!(!other.exists());
}

/// A home the agent cannot hand to its user is not left behind: no
/// command may start in an agent-owned directory with the umask's mode
/// where the user's own home belongs.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn a_home_that_cannot_be_handed_to_its_user_is_not_left_behind() {
    use std::os::unix::fs::PermissionsExt;
    let parent = tempfile::tempdir().expect("tempdir");
    std::fs::set_permissions(parent.path(), std::fs::Permissions::from_mode(0o777))
        .expect("open the parent to every user");
    let home = parent.path().join("user-home");
    // The home belongs to root, which this process may not hand it to:
    // an unprivileged test runs as itself, a root one as `nobody`.
    let target = RunAsIdentity {
        name: "root".to_string(),
        uid: 0,
        gid: 0,
        groups: vec![0],
        home: home.clone(),
        shell: PathBuf::from("/bin/sh"),
    };
    let attempt = {
        let home = home.clone();
        move || recreate_directory(&home, RecreatedCwd::UserHome(&target))
    };
    let result = if nix::unistd::geteuid().is_root() {
        let nobody = crate::run_as::supported()
            .then(|| crate::run_as::resolve("nobody").ok().flatten())
            .flatten();
        let Some(nobody) = nobody else {
            eprintln!("skipped: a root test needs run-as and the nobody account");
            return;
        };
        crate::run_as::on_identity_thread(&nobody, move || Ok(attempt())).expect("switch to nobody")
    } else {
        attempt()
    };
    let error = result.expect_err("the home cannot be handed to root");
    assert_eq!(
        error.kind(),
        std::io::ErrorKind::PermissionDenied,
        "{error}"
    );
    assert!(!home.exists(), "the half-made home is gone");
    let left: Vec<_> = std::fs::read_dir(parent.path())
        .expect("read the parent")
        .map(|entry| entry.expect("entry").file_name())
        .collect();
    assert!(left.is_empty(), "nothing is left behind: {left:?}");
}

/// Commands that find the home missing at the same moment, on real
/// threads: exactly one makes it, the others get `AlreadyExists`, and
/// every one of them then finds it finished (mode 0700), never with the
/// umask's mode it had before its mode was set.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn racing_recreations_only_ever_find_a_finished_home() {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::{Arc, Barrier};
    const RACERS: usize = 8;
    let parent = tempfile::tempdir().expect("tempdir");
    let home = parent.path().join("agent-home");
    for round in 0..200 {
        let barrier = Arc::new(Barrier::new(RACERS));
        let racers: Vec<_> = (0..RACERS)
            .map(|_| {
                let barrier = Arc::clone(&barrier);
                let home = home.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    let result = recreate_directory(&home, RecreatedCwd::AgentHome)
                        .map_err(|error| error.kind());
                    let mode = std::fs::metadata(&home)
                        .map(|metadata| metadata.permissions().mode() & 0o777)
                        .ok();
                    (result, mode)
                })
            })
            .collect();
        let outcomes: Vec<_> = racers
            .into_iter()
            .map(|racer| racer.join().expect("racer"))
            .collect();
        let made = outcomes.iter().filter(|(result, _)| result.is_ok()).count();
        assert_eq!(made, 1, "round {round}: {outcomes:?}");
        for (result, mode) in &outcomes {
            assert!(
                matches!(result, Ok(()) | Err(std::io::ErrorKind::AlreadyExists)),
                "round {round}: {outcomes:?}"
            );
            assert_eq!(
                *mode,
                Some(0o700),
                "round {round}: a command found a half-made home: {outcomes:?}"
            );
        }
        std::fs::remove_dir(&home).expect("move the home away for the next round");
    }
    let left: Vec<_> = std::fs::read_dir(parent.path())
        .expect("read the parent")
        .map(|entry| entry.expect("entry").file_name())
        .collect();
    assert!(left.is_empty(), "nothing is left behind: {left:?}");
}

/// A missing workspace root whose parents are gone too is created with
/// them, and the command runs there.
#[tokio::test]
async fn exec_recreates_a_workspace_root_and_its_missing_parents() {
    let parent = tempfile::tempdir().expect("tempdir");
    let root = parent.path().join("gone").join("too").join("workspace");
    let platform = NativePlatform::with_root(&root);
    let request = ExecRequest {
        command: vec![PRINT_CWD.to_string()],
        shell: true,
        ..Default::default()
    };
    let response = retry_transient_spawn(|| platform.exec(&request))
        .await
        .expect("a command runs in a recreated root");
    assert_eq!(response.exit_code, 0);
    assert_eq!(
        std::fs::canonicalize(String::from_utf8_lossy(&response.stdout).trim())
            .expect("canonicalize the reported cwd"),
        std::fs::canonicalize(&root).expect("root")
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&root).expect("root").permissions().mode();
        assert_eq!(mode & 0o777, 0o755, "{mode:o}");
    }
    let left: Vec<_> = std::fs::read_dir(root.parent().expect("parent"))
        .expect("read the parent")
        .map(|entry| entry.expect("entry").file_name())
        .collect();
    assert_eq!(left, ["workspace"], "{left:?}");
}

/// When the agent cannot make a missing home again, the command's
/// not-found error says why.
#[cfg(unix)]
#[tokio::test]
async fn a_home_that_cannot_be_made_again_names_why() {
    use std::os::unix::fs::PermissionsExt;
    if nix::unistd::geteuid().is_root() {
        eprintln!("skipped: root may create the home in a read-only parent");
        return;
    }
    let parent = tempfile::tempdir().expect("tempdir");
    let locked = parent.path().join("locked");
    std::fs::create_dir(&locked).expect("parent of the home");
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o555))
        .expect("make the parent read-only");
    let mut platform = NativePlatform::with_root(parent.path());
    platform.home_dir = Some(locked.join("home"));
    let error = platform
        .exec(&ExecRequest {
            command: vec!["pwd".to_string()],
            shell: true,
            cwd: "~".to_string(),
            ..Default::default()
        })
        .await
        .expect_err("the home cannot be made");
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755))
        .expect("let the tempdir be removed");
    assert!(matches!(error, PlatformError::NotFound(_)), "{error}");
    let message = error.to_string();
    assert!(
        message.contains("creating it again failed") && message.contains("ermission denied"),
        "{message}"
    );
}

#[test]
fn spawn_errors_name_a_bounded_single_line_program() {
    let script = format!("node -e '\nconst raw = 1;\n{}'", "x".repeat(500));
    let described = describe_program(std::ffi::OsStr::new(&script));
    assert!(!described.contains('\n'), "{described}");
    assert!(
        described.chars().count() <= PROGRAM_NAME_LIMIT + 1,
        "{described}"
    );
    assert_eq!(describe_program(std::ffi::OsStr::new("/bin/sh")), "/bin/sh");
    assert_eq!(
        describe_program(std::ffi::OsStr::new("/opt/a \"b\"/run")),
        "/opt/a 'b'/run"
    );
}

#[tokio::test]
async fn a_failed_start_names_the_program_not_its_arguments() {
    let (platform, _dir) = rooted();
    let error = platform
        .exec(&ExecRequest {
            command: vec![
                "/nonexistent/opengeni-missing-program".to_string(),
                "--secret-argument".to_string(),
            ],
            ..Default::default()
        })
        .await
        .expect_err("a missing program cannot start");
    let message = error.to_string();
    assert!(
            message.contains(
                "spawn or apply execution containment for program \"/nonexistent/opengeni-missing-program\""
            ),
            "{message}"
        );
    assert!(!message.contains("--secret-argument"), "{message}");
}

#[cfg(any(unix, windows))]
fn descendant_command(parent_fixture: &str) -> Vec<String> {
    vec![
        std::env::current_exe()
            .expect("current test executable")
            .to_string_lossy()
            .into_owned(),
        "--ignored".to_string(),
        "--exact".to_string(),
        parent_fixture.to_string(),
        "--nocapture".to_string(),
    ]
}

#[cfg(any(unix, windows))]
fn descendant_exec_env(pid_file: &Path) -> std::collections::HashMap<String, String> {
    std::collections::HashMap::from([(
        EXEC_DESCENDANT_PID_FILE_ENV.to_string(),
        pid_file.to_string_lossy().into_owned(),
    )])
}

fn spawn_descendant_fixture() -> std::process::Child {
    std::process::Command::new(std::env::current_exe().expect("current test executable"))
        .args([
            "--ignored",
            "--exact",
            "native::tests::exec_descendant_fixture",
            "--nocapture",
        ])
        .spawn()
        .expect("spawn descendant fixture")
}

#[test]
#[ignore = "waiting process-tree parent fixture; invoked explicitly by exec tests"]
fn exec_descendant_parent_fixture() {
    let status = spawn_descendant_fixture()
        .wait()
        .expect("wait for descendant fixture");
    panic!("descendant fixture exited unexpectedly: {status}");
}

#[test]
#[ignore = "early-exit process-tree parent fixture; invoked explicitly by exec tests"]
fn exec_exiting_parent_fixture() {
    let pid_file =
        std::env::var_os(EXEC_DESCENDANT_PID_FILE_ENV).expect("descendant fixture pid-file env");
    let child = spawn_descendant_fixture();
    for _ in 0..200 {
        if Path::new(&pid_file).exists() {
            drop(child);
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    drop(child);
    panic!("descendant fixture did not publish its pid");
}

#[cfg(any(unix, windows))]
#[tokio::test]
#[ignore = "runner-crash containment fixture; invoked explicitly by the parent test"]
async fn exec_runner_crash_fixture() {
    let pid_file =
        std::env::var_os(EXEC_DESCENDANT_PID_FILE_ENV).expect("runner-crash fixture pid-file env");
    let mut command =
        tokio::process::Command::new(std::env::current_exe().expect("current test executable"));
    command
        .args([
            "--ignored",
            "--exact",
            "native::tests::exec_descendant_parent_fixture",
            "--nocapture",
        ])
        .env(EXEC_DESCENDANT_PID_FILE_ENV, &pid_file);
    let _contained = spawn_contained(command, None).expect("spawn crash-contained fixture");
    for _ in 0..400 {
        if Path::new(&pid_file).exists() {
            // The parent test SIGKILLs this whole test process. Keeping the
            // ContainedExec live here proves kernel-handle cleanup rather
            // than the ordinary Rust Drop path.
            tokio::time::sleep(std::time::Duration::from_secs(10)).await;
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    panic!("runner-crash descendant fixture did not publish its pid");
}

#[test]
#[ignore = "bounded child fixture; invoked explicitly by the parent fixture"]
fn exec_descendant_fixture() {
    let pid_file =
        std::env::var_os(EXEC_DESCENDANT_PID_FILE_ENV).expect("descendant fixture pid-file env");
    let pid_file = Path::new(&pid_file);
    let pending_pid_file = pid_file.with_extension("pending");
    std::fs::write(&pending_pid_file, std::process::id().to_string())
        .expect("write descendant fixture pid");
    // Existence is the parent's exit signal. Publish a complete PID before
    // it can exit and cause containment to terminate this child.
    std::fs::rename(&pending_pid_file, pid_file).expect("publish descendant fixture pid");
    // Bound the fixture itself so a failing containment regression cannot leave
    // permanent test work behind. Production cleanup should terminate it well
    // before this fallback expires.
    std::thread::sleep(std::time::Duration::from_secs(10));
}

#[cfg(any(unix, windows))]
async fn recorded_pid(pid_file: &Path) -> u32 {
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if let Ok(raw_pid) = tokio::fs::read_to_string(pid_file).await {
                break raw_pid.trim().parse::<u32>().expect("descendant pid");
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("descendant should publish its pid")
}

#[cfg(unix)]
fn process_exists(pid: u32) -> bool {
    use nix::errno::Errno;
    use nix::sys::signal::kill;
    use nix::unistd::Pid;

    let pid = i32::try_from(pid).expect("fixture PID exceeds i32");
    match kill(Pid::from_raw(pid), None) {
        Ok(()) => true,
        Err(Errno::ESRCH) => false,
        Err(error) => panic!("failed to probe descendant PID {pid}: {error}"),
    }
}

#[cfg(windows)]
async fn process_exists(pid: u32) -> bool {
    let probe = format!(
        "$p = Get-Process -Id {pid} -ErrorAction SilentlyContinue; \
             if ($null -eq $p) {{ [Console]::Out.Write('absent') }} \
             else {{ [Console]::Out.Write('present') }}"
    );
    let output = tokio::process::Command::new("powershell.exe")
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"])
        .arg(probe)
        .stderr(Stdio::null())
        .output()
        .await
        .expect("run descendant process probe");
    assert!(
        output.status.success(),
        "descendant process probe failed: {:?}",
        output.status.code()
    );
    match output.stdout.as_slice() {
        b"present" => true,
        b"absent" => false,
        other => panic!("descendant process probe returned an unexpected sentinel: {other:?}"),
    }
}

#[cfg(unix)]
async fn assert_process_exits(pid: u32, context: &str) {
    for _ in 0..100 {
        if !process_exists(pid) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    // Do not signal the bare PID here: it may have been reused. The bounded
    // fixture exits by itself, so a failed assertion remains identity-safe.
    panic!("{context} descendant {pid} survived process-group cleanup");
}

#[cfg(windows)]
async fn assert_process_exits(pid: u32, context: &str) {
    for _ in 0..100 {
        if !process_exists(pid).await {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    // Do not signal the bare PID here: it may have been reused. The bounded
    // fixture exits by itself, so a failed assertion remains identity-safe.
    panic!("{context} descendant {pid} survived process-group cleanup");
}

/// The op-engine pump recreates the `wait` future every select iteration,
/// so `ContainedExec::wait` must be RESUMABLE: dropped at any await point
/// and called again, it must still return the status — and must not
/// re-run the post-exit group kill (on macOS a second `killpg` on the
/// then-zombie-only group returns EPERM, which surfaced as a spurious
/// typed wait failure in CI).
#[cfg(unix)]
#[tokio::test]
async fn contained_wait_is_resumable_across_drops() {
    let mut cmd = tokio::process::Command::new("/bin/sh");
    cmd.arg("-c").arg("exit 7");
    let mut contained = spawn_contained(cmd, None).expect("spawn");
    drop(contained.stdin.take());
    // Repeatedly drop the wait future mid-flight (1ms slices) until it
    // completes — the pump's exact usage pattern under select.
    let status = loop {
        let sliced =
            tokio::time::timeout(std::time::Duration::from_millis(1), contained.wait()).await;
        if let Ok(result) = sliced {
            break result.expect("wait must resume cleanly, never EPERM");
        }
    };
    assert_eq!(status.code(), Some(7));
}

/// A command that signals its own process group, by number (`kill -TERM
/// -<pgid>`) or as `kill 0`, reaches only itself: never the agent that runs
/// it (this test process) and never a sibling command. A shared staging
/// machine went offline after a test run was stopped that way.
#[cfg(unix)]
#[tokio::test]
async fn a_command_signalling_its_own_process_group_reaches_only_itself() {
    use nix::sys::signal::Signal;
    use nix::unistd::{getpgrp, Pid};

    let (platform, _dir) = rooted();
    let mut sibling_command = tokio::process::Command::new("/bin/sh");
    sibling_command.arg("-c").arg("exec sleep 60");
    let mut sibling = spawn_contained(sibling_command, None).expect("spawn the sibling");
    drop(sibling.stdin.take());
    let agent_group = getpgrp();
    for (name, script) in [
        (
            "kill -TERM -<own pgid>",
            "if [ -r /proc/$$/stat ]; then read -r _ _ _ _ pgid _ < /proc/$$/stat; \
                 else pgid=$(ps -o pgid= -p $$ | tr -d ' '); fi; \
                 [ -n \"$pgid\" ] || exit 90; \
                 [ \"$pgid\" != \"$OPENGENI_TEST_AGENT_PGID\" ] || exit 91; \
                 kill -TERM \"-$pgid\"; sleep 5; exit 92",
        ),
        ("kill 0", "kill -TERM 0; sleep 5; exit 92"),
    ] {
        let req = ExecRequest {
            command: vec![script.to_string()],
            shell: true,
            env: [(
                "OPENGENI_TEST_AGENT_PGID".to_string(),
                agent_group.to_string(),
            )]
            .into(),
            ..Default::default()
        };
        let resp = tokio::time::timeout(
            Duration::from_secs(20),
            retry_transient_spawn(|| platform.exec(&req)),
        )
        .await
        .unwrap_or_else(|_| panic!("{name}: the exec must finish"))
        .unwrap_or_else(|error| panic!("{name}: exec failed: {error}"));
        assert!(
            !matches!(resp.exit_code, 90..=92),
            "{name}: the command was not stopped by its own group signal (exit {}, stderr {:?})",
            resp.exit_code,
            String::from_utf8_lossy(&resp.stderr)
        );
    }
    // This process is the agent here: it is still running, and nothing
    // signalled its group.
    assert_eq!(nix::sys::signal::kill(Pid::this(), None::<Signal>), Ok(()));
    assert!(
        tokio::time::timeout(Duration::from_millis(300), sibling.wait())
            .await
            .is_err(),
        "a sibling command must survive another command's group signal"
    );
    sibling.terminate().expect("stop the sibling");
    let _ = sibling.wait().await;
}

/// Set in the helper [`a_command_does_not_share_the_agents_console`]
/// starts on a console of its own.
#[cfg(windows)]
const CONSOLE_HELPER: &str = "OPENGENI_TEST_CONSOLE_HELPER";

/// Only re-executed, on a new console, by
/// [`a_command_does_not_share_the_agents_console`]. Plays the agent:
/// reports the console window of a plain child (which shares this
/// process's console) and of a command it runs. Processes on one console
/// report the same window.
#[cfg(windows)]
#[tokio::test]
#[ignore = "re-executed by a_command_does_not_share_the_agents_console"]
async fn agent_on_a_console() {
    const CONSOLE_WINDOW: &str = "$k = Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern IntPtr GetConsoleWindow();' -Name ConsoleWindow -Namespace OpengeniTest -PassThru\r\n\
            'window ' + $k::GetConsoleWindow().ToInt64()\r\n";
    if std::env::var_os(CONSOLE_HELPER).is_none() {
        return;
    }
    let (platform, dir) = rooted();
    let script = dir.path().join("console-window.ps1");
    std::fs::write(&script, CONSOLE_WINDOW).expect("write the console probe");
    let argv: Vec<String> = [
        "powershell",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
    ]
    .into_iter()
    .map(str::to_string)
    .chain([script.to_string_lossy().into_owned()])
    .collect();
    let inherited = std::process::Command::new(&argv[0])
        .args(&argv[1..])
        .output()
        .expect("run the console probe");
    let req = ExecRequest {
        command: argv,
        ..Default::default()
    };
    let resp = retry_transient_spawn(|| platform.exec(&req))
        .await
        .expect("exec the console probe");
    println!(
        "\nverdict child: {}",
        String::from_utf8_lossy(&inherited.stdout).trim()
    );
    println!(
        "\nverdict command: {} (exit {})",
        String::from_utf8_lossy(&resp.stdout).trim(),
        resp.exit_code
    );
}

/// The Windows `kill 0`: a console control event sent to "every process on
/// my console" (`GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0)`) reaches every
/// process sharing the sender's console. A command therefore runs on a
/// console of its own, never the agent's. The agent is this test binary
/// again, started on a console of its own as from a terminal, since a CI
/// runner gives this process none.
#[cfg(windows)]
#[test]
fn a_command_does_not_share_the_agents_console() {
    use std::os::windows::process::CommandExt as _;
    const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
    let output = std::process::Command::new(std::env::current_exe().expect("test binary"))
        .args([
            "--ignored",
            "--exact",
            "native::tests::agent_on_a_console",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(CONSOLE_HELPER, "1")
        .creation_flags(CREATE_NEW_CONSOLE)
        .stdin(std::process::Stdio::null())
        .output()
        .expect("start the agent on a console");
    let text = String::from_utf8_lossy(&output.stdout);
    let window = |name: &str| {
        text.lines()
            .find_map(|line| line.split(&format!("verdict {name}: window ")).nth(1))
            .and_then(|rest| rest.split_whitespace().next())
            .and_then(|window| window.parse::<i64>().ok())
    };
    let agents = window("child");
    assert!(
        agents.is_some_and(|window| window != 0),
        "the agent must have a console, or this test proves nothing: {text} {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let commands = window("command");
    assert!(commands.is_some(), "the command's probe failed: {text}");
    assert_ne!(
        commands, agents,
        "a command shares the agent's console: {text}"
    );
}

#[tokio::test]
async fn exec_captures_stdout_and_exit_code() {
    let (platform, _dir) = rooted();
    // `/bin/sh` is known-present; retry the transient NixOS spawn ENOENT.
    let req = echo_request("hello");
    let resp = retry_transient_spawn(|| platform.exec(&req))
        .await
        .expect("exec");
    assert_eq!(resp.exit_code, 0);
    let out = String::from_utf8_lossy(&resp.stdout);
    assert!(out.contains("hello"), "stdout was {out:?}");
    assert!(!resp.timed_out);
}

/// A machine with no Git identity can still commit: with the default email
/// where Git cannot guess one (a fresh container), with Git's own guess
/// elsewhere. Any identity the repository or the request sets wins.
#[cfg(unix)]
#[tokio::test]
async fn exec_commits_without_a_configured_git_identity() {
    // Pin PATH in the request: a parallel test briefly points the process
    // PATH at a missing directory, which would hide git from the shell.
    let Some(git_dir) = ["/usr/bin", "/usr/local/bin", "/bin", "/opt/homebrew/bin"]
        .into_iter()
        .map(std::path::PathBuf::from)
        .find(|dir| dir.join("git").is_file())
    else {
        eprintln!("skipped: git is not installed");
        return;
    };
    let path = format!("{}:/usr/bin:/bin", git_dir.display());
    // A developer's exported identity would mask the fallback under test.
    if [
        "GIT_AUTHOR_NAME",
        "GIT_AUTHOR_EMAIL",
        "GIT_COMMITTER_NAME",
        "GIT_COMMITTER_EMAIL",
    ]
    .iter()
    .any(|name| std::env::var_os(name).is_some())
    {
        eprintln!("skipped: a GIT_* identity is exported");
        return;
    }
    // The probe resolves git through the process PATH; retry past that race
    // once, after which its answer is remembered for the exec below.
    let mut guesses = None;
    for _ in 0..50 {
        guesses = crate::git_guesses_email();
        if guesses.is_some() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let Some(guesses) = guesses else {
        eprintln!("skipped: the git identity probe could not run");
        return;
    };
    let (platform, dir) = rooted();
    let home = tempfile::tempdir().expect("home tempdir");
    // Only the agent's own environment decides the fallback; keep this
    // test truthful on a developer machine that exports EMAIL.
    let ambient = std::env::var("EMAIL").ok();
    let isolated = |extra: &[(&str, &str)]| {
        [
            ("PATH", path.as_str()),
            ("HOME", home.path().to_str().expect("utf-8 home")),
            ("XDG_CONFIG_HOME", home.path().to_str().expect("utf-8 home")),
            ("GIT_CONFIG_NOSYSTEM", "1"),
        ]
        .into_iter()
        .chain(extra.iter().copied())
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect::<std::collections::HashMap<String, String>>()
    };
    let run = |script: &str, env: std::collections::HashMap<String, String>| ExecRequest {
        command: vec![script.to_string()],
        shell: true,
        cwd: dir.path().to_string_lossy().into_owned(),
        env,
        ..Default::default()
    };
    let commit = "git init -q repo && cd repo && echo a > a && git add a && \
                      git -c user.name=Agent commit -qm first && git log -1 --format=%ae";
    let req = run(commit, isolated(&[]));
    let resp = retry_transient_spawn(|| platform.exec(&req))
        .await
        .expect("exec");
    let stderr = String::from_utf8_lossy(&resp.stderr);
    assert_eq!(resp.exit_code, 0, "stderr was {stderr:?}");
    let email = String::from_utf8_lossy(&resp.stdout).trim().to_string();
    match ambient {
        Some(ambient) => assert_eq!(email, ambient),
        None if !guesses => assert_eq!(email, crate::DEFAULT_GIT_EMAIL),
        None => assert_ne!(email, crate::DEFAULT_GIT_EMAIL, "Git's own guess is kept"),
    }

    let repository = "cd repo && git config user.email repo@example.com && \
                          echo b > b && git add b && git -c user.name=Agent commit -qm second && \
                          git log -1 --format=%ae";
    let req = run(repository, isolated(&[]));
    let resp = retry_transient_spawn(|| platform.exec(&req))
        .await
        .expect("exec");
    assert_eq!(resp.exit_code, 0);
    assert_eq!(
        String::from_utf8_lossy(&resp.stdout).trim(),
        "repo@example.com"
    );

    let req = run(
        "printf %s \"$EMAIL\"",
        isolated(&[("EMAIL", "me@example.com")]),
    );
    let resp = retry_transient_spawn(|| platform.exec(&req))
        .await
        .expect("exec");
    assert_eq!(String::from_utf8_lossy(&resp.stdout), "me@example.com");
}

#[test]
fn path_resolution_expands_only_the_current_users_tilde() {
    let (platform, root, home) = rooted_with_home();
    assert_eq!(platform.resolve_path("", None).expect("empty"), root.path());
    assert_eq!(platform.resolve_path("~", None).expect("home"), home.path());
    assert_eq!(
        platform
            .resolve_path("~/repo/src", None)
            .expect("home child"),
        home.path().join("repo/src")
    );
    assert_eq!(
        platform.resolve_path("repo/src", None).expect("relative"),
        root.path().join("repo/src")
    );
    assert_eq!(
        platform
            .resolve_path("~someone/repo", None)
            .expect("named tilde"),
        root.path().join("~someone/repo")
    );
    let identity = crate::run_as::RunAsIdentity {
        name: "dev".into(),
        uid: 1000,
        gid: 1000,
        groups: vec![1000],
        home: root.path().join("dev-home"),
        shell: "/bin/sh".into(),
    };
    assert_eq!(
        platform
            .resolve_path("~/repo", Some(&identity))
            .expect("run-as tilde"),
        root.path().join("dev-home/repo")
    );
}

#[cfg(unix)]
#[tokio::test]
async fn exec_and_filesystem_share_the_tilde_working_frame() {
    let (platform, _root, home) = rooted_with_home();
    let repo = home.path().join("repos/project");
    std::fs::create_dir_all(&repo).expect("create project");

    platform
        .fs_write(&FsWriteRequest {
            path: "~/repos/project/probe.txt".to_string(),
            content: prost::bytes::Bytes::from_static(b"ok"),
            create_parents: true,
            ..Default::default()
        })
        .await
        .expect("tilde fs write");
    assert_eq!(
        std::fs::read(repo.join("probe.txt")).expect("read probe"),
        b"ok"
    );

    let request = ExecRequest {
        command: vec!["pwd".to_string()],
        shell: true,
        cwd: "~/repos/project".to_string(),
        ..Default::default()
    };
    let response = retry_transient_spawn(|| platform.exec(&request))
        .await
        .expect("tilde cwd exec");
    let reported = std::fs::canonicalize(String::from_utf8_lossy(&response.stdout).trim())
        .expect("canonicalize reported cwd");
    let expected = std::fs::canonicalize(&repo).expect("canonicalize expected cwd");
    assert_eq!(reported, expected);
}

#[tokio::test]
async fn missing_exec_cwd_is_attributed_to_the_working_directory() {
    let (platform, _root, _home) = rooted_with_home();
    let error = platform
        .exec(&ExecRequest {
            command: vec!["pwd".to_string()],
            shell: true,
            cwd: "~/missing-project".to_string(),
            ..Default::default()
        })
        .await
        .expect_err("missing cwd must fail before spawn");
    let message = error.to_string();
    assert!(message.contains("exec working directory"), "got {message}");
    assert!(!message.contains("spawn pwd"), "got {message}");
}

#[tokio::test]
async fn exec_nonzero_exit_is_reported_not_errored() {
    let (platform, _dir) = rooted();
    let req = ExecRequest {
        command: vec!["exit 7".to_string()],
        shell: true,
        ..Default::default()
    };
    // `/bin/sh` is known-present; retry the transient NixOS spawn ENOENT.
    let resp = retry_transient_spawn(|| platform.exec(&req))
        .await
        .expect("exec");
    assert_eq!(resp.exit_code, 7);
}

#[cfg(unix)]
#[tokio::test]
async fn exec_non_shell_uses_request_path_not_shell_builtin() {
    use std::os::unix::fs::PermissionsExt;

    let (platform, dir) = rooted();
    let executable = dir.path().join("echo");
    std::fs::write(&executable, "#!/bin/sh\nprintf 'external-program'\n")
        .expect("write external echo fixture");
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755))
        .expect("make external echo fixture executable");
    let resp = platform
        .exec(&ExecRequest {
            command: vec!["echo".to_string(), "builtin-output".to_string()],
            shell: false,
            env: std::collections::HashMap::from([(
                "PATH".to_string(),
                dir.path().to_string_lossy().into_owned(),
            )]),
            ..Default::default()
        })
        .await
        .expect("exec external PATH fixture");
    assert_eq!(&resp.stdout[..], b"external-program");
}

#[cfg(unix)]
#[tokio::test]
async fn failed_spawn_does_not_permanently_disable_updates() {
    use opengeni_agent_engine::update_drain::{UpdateDrain, UpdateReservation};
    let drain = Arc::new(UpdateDrain::default());
    let (platform, _dir) = rooted();
    crate::with_work_reservation(Some(drain.reserve_work(None).unwrap()), async {
        let error = platform
            .exec(&ExecRequest {
                command: vec!["opengeni-command-that-does-not-exist".into()],
                shell: false,
                ..Default::default()
            })
            .await
            .unwrap_err();
        assert!(matches!(error, PlatformError::NotFound(_)));
    })
    .await;
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if drain.snapshot().is_some_and(|state| state.routed == 0) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("failed spawn cleanup must settle without restarting the agent");
    assert_eq!(
        drain.reserve_update("after-failed-spawn"),
        UpdateReservation::Started
    );
    assert!(drain.seal_update("after-failed-spawn"));
}

#[cfg(unix)]
#[tokio::test]
async fn dropped_exec_retains_cleanup_until_updates_can_safely_resume() {
    use opengeni_agent_engine::update_drain::{UpdateDrain, UpdateReservation};
    let drain = Arc::new(UpdateDrain::default());
    let work = drain.reserve_work(None).unwrap();
    work.mark_handover();
    let mut command = tokio::process::Command::new("/bin/sh");
    command.args(["-c", "sleep 30"]);
    let group =
        crate::with_work_reservation_sync(Some(work), || spawn_contained(command, None).unwrap());
    drop(group);
    assert_eq!(
        drain.reserve_update("after-drop"),
        UpdateReservation::Started
    );
    assert!(!drain.seal_update_with_handover("after-drop"));
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if drain.snapshot().is_some_and(|state| state.routed == 0) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("owned cancellation cleanup must settle");
    assert!(drain.seal_update_with_handover("after-drop"));
}

#[cfg(unix)]
#[tokio::test]
async fn exec_missing_direct_command_is_not_found() {
    let (platform, _dir) = rooted();
    let err = platform
        .exec(&ExecRequest {
            command: vec!["opengeni-command-that-does-not-exist".to_string()],
            shell: false,
            ..Default::default()
        })
        .await
        .expect_err("missing direct executable must error");
    assert!(matches!(err, PlatformError::NotFound(_)));
}

#[tokio::test]
async fn exec_empty_command_is_os_error() {
    let (platform, _dir) = rooted();
    let err = platform
        .exec(&ExecRequest::default())
        .await
        .expect_err("empty command must error");
    assert!(matches!(err, PlatformError::Os { .. }));
}

#[tokio::test]
async fn exec_stdin_is_fed_to_child() {
    let (platform, _dir) = rooted();
    // `cat` echoes stdin; portable on unix. Skip the assertion shape on Windows
    // where `cat` may be absent — there we just assert the call succeeds via
    // `more` is unreliable, so this test is unix-only.
    if cfg!(windows) {
        return;
    }
    // Read stdin with the shell's `read` BUILTIN + re-emit with the `echo`
    // builtin — no `cat` coreutil fork (which flakes under parallel load on
    // NixOS, where coreutils live in the nix profile). This still proves stdin
    // reaches the child; the callers tolerate `echo`'s trailing newline.
    let req = ExecRequest {
        command: vec!["IFS= read -r x; echo \"$x\"".to_string()],
        shell: true,
        stdin: prost::bytes::Bytes::from_static(b"piped-in\n"),
        ..Default::default()
    };
    // `/bin/sh` is known-present; retry the transient NixOS spawn ENOENT.
    let resp = retry_transient_spawn(|| platform.exec(&req))
        .await
        .expect("exec");
    let out = String::from_utf8_lossy(&resp.stdout);
    assert!(
        out.contains("piped-in"),
        "stdin should reach the child: {out:?}"
    );
}

#[cfg(any(unix, windows))]
#[tokio::test]
async fn exec_timeout_kills_and_flags() {
    let (platform, dir) = rooted();
    let pid_file = dir.path().join("timed-out-descendant.pid");
    // The direct exec helper launches a second ignored copy of this test
    // binary. Recording that grandchild PID catches the regression where
    // kill-on-drop terminated only the parent and reparented its child.
    let req = ExecRequest {
        command: descendant_command("native::tests::exec_descendant_parent_fixture"),
        shell: false,
        env: descendant_exec_env(&pid_file),
        timeout_ms: 1_000,
        ..Default::default()
    };
    // Retry the transient NixOS spawn ENOENT. It happens before the timeout
    // path, so the retry cannot mask the deliberate timeout asserted below;
    // other platforms return on the first attempt.
    let resp = retry_transient_spawn(|| platform.exec(&req))
        .await
        .expect("exec");
    assert!(
        resp.timed_out,
        "the loop should be killed by the timeout: exit={} stdout={:?} stderr={:?}",
        resp.exit_code, resp.stdout, resp.stderr
    );
    assert_eq!(resp.exit_code, -1);
    assert!(
        !resp.background_children_stopped,
        "explicit deadlines need no shell-exit notice"
    );
    let descendant_pid = recorded_pid(&pid_file).await;
    assert_process_exits(descendant_pid, "timed-out exec").await;
}

#[cfg(unix)]
#[tokio::test]
async fn exec_leader_exit_kills_remaining_descendants() {
    let (platform, dir) = rooted();
    let pid_file = dir.path().join("leader-exit-descendant.pid");
    let req = ExecRequest {
        command: descendant_command("native::tests::exec_exiting_parent_fixture"),
        shell: false,
        env: descendant_exec_env(&pid_file),
        timeout_ms: 5_000,
        ..Default::default()
    };

    let resp = retry_transient_spawn(|| platform.exec(&req))
        .await
        .expect("exec");
    assert!(!resp.timed_out, "early leader exit must complete normally");
    assert_eq!(resp.exit_code, 0);
    let descendant_pid = recorded_pid(&pid_file).await;
    assert!(
        resp.background_children_stopped,
        "observed live descendants must be reported"
    );
    assert_process_exits(descendant_pid, "early-exit exec").await;
}

#[cfg(unix)]
#[tokio::test]
async fn shell_cleanup_reports_only_live_background_children() {
    let (platform, _dir) = rooted();
    for (shell, expected) in [
        ("sleep 60 >/dev/null 2>&1 & printf done", true),
        ("(sleep 60) >/dev/null 2>&1 & printf done", true),
        ("nohup sleep 60 >/dev/null 2>&1 & printf done", true),
        ("sleep 0.01 & wait; printf done", false),
        ("printf done", false),
    ] {
        let request = ExecRequest {
            command: vec![shell.into()],
            shell: true,
            ..Default::default()
        };
        let response = retry_transient_spawn(|| platform.exec(&request))
            .await
            .expect("shell fixture");
        assert_eq!(response.background_children_stopped, expected, "{shell}");
        assert_eq!(response.stdout.as_ref(), b"done");
        assert!(
            response.stderr.is_empty(),
            "cleanup evidence must not contaminate stderr"
        );
    }
}

#[cfg(any(unix, windows))]
#[tokio::test]
async fn cancelling_exec_future_kills_descendant_tree() {
    let (platform, dir) = rooted();
    let pid_file = dir.path().join("cancelled-descendant.pid");
    let req = ExecRequest {
        command: descendant_command("native::tests::exec_descendant_parent_fixture"),
        shell: false,
        env: descendant_exec_env(&pid_file),
        timeout_ms: 0,
        ..Default::default()
    };
    let platform = Arc::new(platform);
    let task_platform = platform.clone();
    let exec_task = tokio::spawn(async move { task_platform.exec(&req).await });

    let descendant_pid = recorded_pid(&pid_file).await;

    // `JoinSet::shutdown` aborts the dispatch task when a NATS connection
    // generation ends. Aborting this task exercises the same drop path: the
    // unbounded child must not outlive the caller that could observe it.
    exec_task.abort();
    let _ = exec_task.await;

    assert_process_exits(descendant_pid, "cancelled exec").await;
}

#[cfg(any(unix, windows))]
#[tokio::test]
async fn runner_process_crash_kills_descendant_tree_without_drop() {
    let dir = tempfile::tempdir().expect("tempdir");
    let pid_file = dir.path().join("runner-crash-descendant.pid");
    let mut helper =
        tokio::process::Command::new(std::env::current_exe().expect("current test executable"));
    helper
        .args([
            "--ignored",
            "--exact",
            "native::tests::exec_runner_crash_fixture",
            "--nocapture",
        ])
        .env(EXEC_DESCENDANT_PID_FILE_ENV, &pid_file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut helper = helper.spawn().expect("spawn runner-crash helper");
    let descendant_pid = recorded_pid(&pid_file).await;

    // Kill the owning runner process itself so no Rust destructor can run.
    helper.start_kill().expect("kill runner-crash helper");
    let status = helper.wait().await.expect("wait for runner-crash helper");
    assert!(
        !status.success(),
        "runner-crash helper should be forcibly killed"
    );

    assert_process_exits(descendant_pid, "runner-crash exec").await;
}

/// Every exec child receives the OOM-score adjustment derived from the live
/// supervisor: neutral under a protected supervisor, the ABI maximum
/// otherwise. This needs no cgroup delegation, so it runs on any Linux host.
/// The direct child reports its own PID and stays live for the
/// authoritative `/proc` read.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn exec_child_gets_raised_oom_score_adj() {
    let (platform, dir) = rooted();
    let pid_file = dir.path().join("oom-score-child.pid");
    let req = ExecRequest {
        command: descendant_command("native::tests::exec_descendant_fixture"),
        shell: false,
        env: descendant_exec_env(&pid_file),
        timeout_ms: 5_000,
        ..Default::default()
    };
    let platform = Arc::new(platform);
    let task_platform = platform.clone();
    let exec_task = tokio::spawn(async move { task_platform.exec(&req).await });

    let child_pid = recorded_pid(&pid_file).await;
    let oom_path = format!("/proc/{child_pid}/oom_score_adj");
    let observed = tokio::fs::read_to_string(&oom_path)
        .await
        .expect("read child OOM score")
        .trim()
        .to_string();
    exec_task.abort();
    let _ = exec_task.await;
    let supervisor = std::fs::read_to_string("/proc/self/oom_score_adj")
        .expect("read supervisor OOM score")
        .trim()
        .parse::<i32>()
        .expect("numeric supervisor OOM score");
    let expected = crate::cgroup::exec_oom_score_adj_for_supervisor(supervisor).to_string();
    assert_eq!(observed, expected, "exec child {child_pid} OOM bias");
}

/// The pre-exec hook closes the no-cgroup race: user code cannot fork a
/// descendant that still carries the supervisor's OOM bias.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn immediate_descendant_inherits_raised_oom_score_adj_without_cgroups() {
    let (platform, dir) = rooted();
    let pid_file = dir.path().join("oom-score-tree.pid");
    let req = ExecRequest {
        command: vec![format!(
            "sleep 10 & printf '%s %s' \"$$\" \"$!\" > {}; wait",
            pid_file.display()
        )],
        shell: true,
        timeout_ms: 15_000,
        ..Default::default()
    };
    let platform = Arc::new(platform);
    let task_platform = platform.clone();
    let exec_task = tokio::spawn(async move { task_platform.exec(&req).await });

    let (parent, descendant) = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if let Ok(raw) = tokio::fs::read_to_string(&pid_file).await {
                let pids = raw
                    .split_whitespace()
                    .map(str::parse::<u32>)
                    .collect::<Result<Vec<_>, _>>()
                    .expect("fixture pids");
                if let [parent, descendant] = pids.as_slice() {
                    break (*parent, *descendant);
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("fixture should publish both pids");

    let supervisor = std::fs::read_to_string("/proc/self/oom_score_adj")
        .expect("read supervisor OOM score")
        .trim()
        .parse::<i32>()
        .expect("numeric supervisor OOM score");
    let expected = crate::cgroup::exec_oom_score_adj_for_supervisor(supervisor).to_string();
    for pid in [parent, descendant] {
        let score = tokio::fs::read_to_string(format!("/proc/{pid}/oom_score_adj"))
            .await
            .expect("read process OOM score");
        assert_eq!(
            score.trim(),
            expected,
            "pid {pid} inherited the wrong OOM bias"
        );
    }
    exec_task.abort();
    let _ = exec_task.await;
}

#[tokio::test]
async fn fs_write_then_read_roundtrips() {
    let (platform, _dir) = rooted();
    let body = b"the quick brown fox";
    let written = platform
        .fs_write(&FsWriteRequest {
            path: "sub/dir/file.txt".to_string(),
            content: prost::bytes::Bytes::from_static(body),
            create_parents: true,
            ..Default::default()
        })
        .await
        .expect("write");
    assert_eq!(written.bytes_written, body.len() as u64);

    let read = platform
        .fs_read(&FsReadRequest {
            path: "sub/dir/file.txt".to_string(),
            ..Default::default()
        })
        .await
        .expect("read");
    assert_eq!(&read.content[..], body);
    assert_eq!(read.total_size, body.len() as u64);
}

#[tokio::test]
async fn fs_read_ranged_slices_the_buffer() {
    let (platform, _dir) = rooted();
    platform
        .fs_write(&FsWriteRequest {
            path: "f".to_string(),
            content: prost::bytes::Bytes::from_static(b"0123456789"),
            ..Default::default()
        })
        .await
        .expect("write");
    let read = platform
        .fs_read(&FsReadRequest {
            run_as: String::new(),
            path: "f".to_string(),
            offset: 3,
            length: 4,
        })
        .await
        .expect("read");
    assert_eq!(&read.content[..], b"3456");
    assert_eq!(read.total_size, 10);
}

#[tokio::test]
async fn fs_read_missing_is_not_found() {
    let (platform, _dir) = rooted();
    let err = platform
        .fs_read(&FsReadRequest {
            path: "nope".to_string(),
            ..Default::default()
        })
        .await
        .expect_err("missing read must error");
    assert!(matches!(err, PlatformError::NotFound(_)));
}

#[tokio::test]
async fn fs_read_ranges_preserve_actual_size_at_eof_and_wire_limits() {
    let (platform, dir) = rooted();
    std::fs::write(dir.path().join("ranges"), b"0123456789").expect("fixture");
    for (offset, length, expected) in [
        (0, 0, b"0123456789".as_slice()),
        (4, 0, b"456789".as_slice()),
        (8, 100, b"89".as_slice()),
        (10, 1, b"".as_slice()),
        (u64::MAX, u64::MAX, b"".as_slice()),
        (8, u64::MAX, b"89".as_slice()),
    ] {
        let response = platform
            .fs_read(&FsReadRequest {
                run_as: String::new(),
                path: "ranges".to_string(),
                offset,
                length,
            })
            .await
            .expect("read range");
        assert_eq!(&response.content[..], expected);
        assert_eq!(response.total_size, 10);
    }
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn fs_read_virtual_file_uses_stream_length_instead_of_stat_size() {
    let (platform, _dir) = rooted();
    let path = "/proc/sys/kernel/ostype";
    let expected = std::fs::read(path).expect("procfs fixture");
    assert_eq!(std::fs::metadata(path).expect("metadata").len(), 0);
    assert!(expected.len() > 4);
    let response = platform
        .fs_read(&FsReadRequest {
            run_as: String::new(),
            path: path.to_string(),
            offset: 1,
            length: 3,
        })
        .await
        .expect("read virtual file");
    assert_eq!(&response.content[..], &expected[1..4]);
    assert_eq!(response.total_size, expected.len() as u64);
}

#[tokio::test]
async fn fs_write_append_extends() {
    let (platform, _dir) = rooted();
    let w = |body: &'static [u8], append: bool| FsWriteRequest {
        path: "log".to_string(),
        content: prost::bytes::Bytes::from_static(body),
        append,
        ..Default::default()
    };
    platform.fs_write(&w(b"a", false)).await.expect("write");
    platform.fs_write(&w(b"b", true)).await.expect("append");
    let read = platform
        .fs_read(&FsReadRequest {
            path: "log".to_string(),
            ..Default::default()
        })
        .await
        .expect("read");
    assert_eq!(&read.content[..], b"ab");
}

#[tokio::test]
async fn fs_mkdir_list_stat_remove_lifecycle() {
    let (platform, _dir) = rooted();
    platform
        .fs_mkdir(&FsMkdirRequest {
            path: "a/b/c".to_string(),
            parents: true,
            ..Default::default()
        })
        .await
        .expect("mkdir");

    // Stat the directory exists.
    let stat = platform
        .fs_stat(&FsStatRequest {
            run_as: String::new(),
            path: "a/b/c".to_string(),
        })
        .await
        .expect("stat");
    assert!(stat.exists);
    assert_eq!(stat.entry.unwrap().kind, v1::FsEntryKind::Directory as i32);

    // Drop a file in and list non-recursively from the root.
    platform
        .fs_write(&FsWriteRequest {
            path: "a/top.txt".to_string(),
            content: prost::bytes::Bytes::from_static(b"x"),
            ..Default::default()
        })
        .await
        .expect("write");
    let listing = platform
        .fs_list(&FsListRequest {
            run_as: String::new(),
            path: "a".to_string(),
            recursive: false,
        })
        .await
        .expect("list");
    let names: Vec<_> = listing.entries.iter().map(|e| e.name.clone()).collect();
    assert!(names.contains(&"b".to_string()));
    assert!(names.contains(&"top.txt".to_string()));

    // Recursive list reaches the nested dir.
    let deep = platform
        .fs_list(&FsListRequest {
            run_as: String::new(),
            path: "a".to_string(),
            recursive: true,
        })
        .await
        .expect("list recursive");
    assert!(deep.entries.iter().any(|e| e.path.contains('c')));

    // Remove recursively.
    platform
        .fs_remove(&FsRemoveRequest {
            run_as: String::new(),
            path: "a".to_string(),
            recursive: true,
        })
        .await
        .expect("remove");
    let gone = platform
        .fs_stat(&FsStatRequest {
            run_as: String::new(),
            path: "a".to_string(),
        })
        .await
        .expect("stat after remove");
    assert!(!gone.exists);
}

/// Another process creates and removes entries while the agent lists the
/// directory, as Git does with `$HOME/.gitconfig.lock` on a box several
/// chats share. An entry removed between the directory read and its stat,
/// or a subdirectory removed before it is read, no longer exists and is
/// left out; the listing itself succeeds with every stable entry. The
/// directory the caller asked for still reports its own absence.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fs_list_leaves_out_entries_removed_while_listing() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    const STABLE: usize = 200;

    let (platform, dir) = rooted();
    let listed = dir.path().join("ws");
    std::fs::create_dir_all(listed.join("nested")).expect("mkdir");
    for i in 0..STABLE {
        std::fs::write(listed.join(format!("stable-{i}")), b"x").expect("write");
    }
    let stop = Arc::new(AtomicBool::new(false));
    let churner = {
        let stop = Arc::clone(&stop);
        let lock = listed.join(".gitconfig.lock");
        let transient = listed.join("nested").join("transient");
        std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                let _ = std::fs::write(&lock, b"");
                let _ = std::fs::remove_file(&lock);
                // On Windows a subdirectory being deleted reports access
                // denied rather than not found (see `list_dir`).
                if cfg!(unix) {
                    let _ = std::fs::create_dir(&transient);
                    let _ = std::fs::write(transient.join("f"), b"");
                    let _ = std::fs::remove_file(transient.join("f"));
                    let _ = std::fs::remove_dir(&transient);
                }
            }
        })
    };
    // The old listing failed within the first few rounds.
    let rounds = 100;
    let mut failure = None;
    for round in 0..rounds {
        let result = platform
            .fs_list(&FsListRequest {
                run_as: String::new(),
                path: "ws".to_string(),
                recursive: round % 2 == 1,
            })
            .await;
        match result {
            Ok(listing) => {
                let stable = listing
                    .entries
                    .iter()
                    .filter(|entry| entry.name.starts_with("stable-"))
                    .count();
                assert_eq!(stable, STABLE, "round {round} lost a stable entry");
                assert!(listing.entries.iter().any(|entry| entry.name == "nested"));
            }
            Err(error) => {
                failure = Some((round, error));
                break;
            }
        }
    }
    stop.store(true, Ordering::Relaxed);
    churner.join().expect("churner");
    if let Some((round, error)) = failure {
        panic!("listing failed in round {round} of {rounds}: {error}");
    }

    let missing = platform
        .fs_list(&FsListRequest {
            run_as: String::new(),
            path: "ws/missing".to_string(),
            recursive: false,
        })
        .await
        .expect_err("a missing listed directory is not found");
    assert!(matches!(missing, PlatformError::NotFound(_)), "{missing}");
}

/// The directory being listed, or a subdirectory, is renamed away
/// mid-listing, or the subdirectory is replaced by a file. On targets that
/// stat entries by full path (musl, which the released Linux agent uses)
/// every later entry then looks removed; the listing must not pass that
/// off as a complete, partly empty directory. When the listed directory
/// moves, the listing is complete or not found, even if the move happened
/// while a subdirectory was being read; a moved or replaced subdirectory
/// is listed whole (its entry and all its files) or not at all. Unix only:
/// Windows refuses to rename a directory that is open.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fs_list_never_returns_part_of_a_directory_renamed_away() {
    const FILES: usize = 2000;
    let (platform, dir) = rooted();
    for round in 0..80u64 {
        // 0: the listed directory moves; 1: its subdirectory moves;
        // 2: the listed directory, holding only a subdirectory, moves;
        // 3: the subdirectory is moved away and a file takes its name.
        // Only mode 0 has files beside the subdirectory, so in the others
        // the move lands while the subdirectory is being read.
        let mode = round % 4;
        let nested_moves = mode == 1 || mode == 3;
        let listed = dir.path().join(format!("ws-{round}"));
        let sub = listed.join("sub");
        std::fs::create_dir_all(&sub).expect("mkdir");
        for i in 0..FILES {
            if mode == 0 {
                std::fs::write(listed.join(format!("f-{i}")), b"x").expect("write");
            }
            std::fs::write(sub.join(format!("g-{i}")), b"x").expect("write");
        }
        let (moved, away) = match mode {
            1 => (sub.clone(), listed.join("sub-away")),
            3 => (sub.clone(), dir.path().join(format!("sub-{round}-away"))),
            _ => (listed.clone(), dir.path().join(format!("ws-{round}-away"))),
        };
        let delay = std::time::Duration::from_micros(round / 4 * 150);
        let renamer = std::thread::spawn(move || {
            std::thread::sleep(delay);
            std::fs::rename(&moved, &away).expect("rename");
            if mode == 3 {
                std::fs::write(&moved, b"x").expect("replace with a file");
            }
        });
        let result = platform
            .fs_list(&FsListRequest {
                run_as: String::new(),
                path: format!("ws-{round}"),
                recursive: true,
            })
            .await;
        renamer.join().expect("renamer");
        match result {
            Ok(listing) => {
                let under = |prefix: &str| {
                    listing
                        .entries
                        .iter()
                        .filter(|entry| entry.path.starts_with(prefix))
                        .count()
                };
                let top = under("f-");
                let expected_top = if mode == 0 { FILES } else { 0 };
                assert_eq!(
                    top, expected_top,
                    "round {round} returned a partial listing"
                );
                let nested = under("sub/");
                if nested_moves {
                    for parent in ["sub", "sub-away"] {
                        let count = under(&format!("{parent}/"));
                        let listed_as_dir = listing.entries.iter().any(|entry| {
                            entry.path == parent && entry.kind == v1::FsEntryKind::Directory as i32
                        });
                        let expected = if listed_as_dir { FILES } else { 0 };
                        assert!(
                            count == expected,
                            "round {round} listed {count} of {FILES} entries under {parent} \
                                 (listed as a directory: {listed_as_dir})"
                        );
                    }
                } else {
                    assert_eq!(nested, FILES, "round {round} emptied a subdirectory");
                }
            }
            // Only a whole-directory rename may make the listing not found.
            Err(PlatformError::NotFound(_)) if !nested_moves => {}
            Err(error) => panic!("round {round} failed: {error}"),
        }
    }
}

#[tokio::test]
async fn fs_move_renames_and_guards_overwrite() {
    let (platform, _dir) = rooted();
    let write = |p: &str, b: &'static [u8]| FsWriteRequest {
        path: p.to_string(),
        content: prost::bytes::Bytes::from_static(b),
        ..Default::default()
    };
    platform.fs_write(&write("from", b"src")).await.expect("w");
    platform.fs_write(&write("to", b"dst")).await.expect("w");

    // Without overwrite, the move is refused.
    let err = platform
        .fs_move(&FsMoveRequest {
            run_as: String::new(),
            from: "from".to_string(),
            to: "to".to_string(),
            overwrite: false,
        })
        .await
        .expect_err("must refuse overwrite");
    assert!(matches!(err, PlatformError::Os { .. }));

    // With overwrite it succeeds and the destination now holds the source.
    platform
        .fs_move(&FsMoveRequest {
            run_as: String::new(),
            from: "from".to_string(),
            to: "to".to_string(),
            overwrite: true,
        })
        .await
        .expect("overwrite move");
    let read = platform
        .fs_read(&FsReadRequest {
            path: "to".to_string(),
            ..Default::default()
        })
        .await
        .expect("read");
    assert_eq!(&read.content[..], b"src");
}

#[tokio::test]
async fn fs_stat_absent_path_succeeds_with_exists_false() {
    let (platform, _dir) = rooted();
    let stat = platform
        .fs_stat(&FsStatRequest {
            run_as: String::new(),
            path: "ghost".to_string(),
        })
        .await
        .expect("stat must succeed for an absent path");
    assert!(!stat.exists);
    assert!(stat.entry.is_none());
}

#[tokio::test]
async fn pty_open_without_relay_is_unsupported() {
    // Spawning a PTY succeeds, but with no relay registrar wired the op reports
    // a clean Unsupported (the registrar is wired by the agent supervisor).
    let (platform, _dir) = rooted();
    let err = platform
        .pty_open(&v1::PtyOpenRequest::default())
        .await
        .expect_err("no relay registrar");
    assert!(matches!(err, PlatformError::Unsupported(_)));
    assert_eq!(err.code(), v1::ErrorCode::Unsupported);
}

#[tokio::test]
async fn desktop_ensure_is_unsupported_without_display_or_relay() {
    // Force a headless desktop so the test is deterministic regardless of the
    // host's $DISPLAY: no display => display_unavailable (Unsupported).
    let platform =
        NativePlatform::with_root("/").with_desktop(std::sync::Arc::new(crate::desktop::NoDesktop));
    let err = platform
        .desktop_ensure(&v1::DesktopEnsureRequest::default())
        .await
        .expect_err("no display");
    assert!(matches!(err, PlatformError::Unsupported(_)));
}

#[tokio::test]
async fn desktop_input_on_headless_is_unsupported() {
    let platform =
        NativePlatform::with_root("/").with_desktop(std::sync::Arc::new(crate::desktop::NoDesktop));
    let err = platform
        .desktop_input(&v1::DesktopInput::default())
        .await
        .expect_err("no display");
    assert!(matches!(err, PlatformError::Unsupported(_)));
}

/// A desktop backend that records every injected input, so a test can assert the
/// computer-use mapping (a `desktop_input` proto → the platform inject call).
#[derive(Default)]
struct RecordingDesktop {
    injected: std::sync::Mutex<Vec<v1::DesktopInput>>,
}

#[async_trait]
impl crate::desktop::DesktopBackend for RecordingDesktop {
    fn probe(&self) -> Option<v1::Display> {
        Some(v1::Display {
            id: ":0".to_string(),
            width: 100,
            height: 100,
            r#virtual: false,
        })
    }
    async fn capture(&self) -> PlatformResult<crate::desktop::CapturedFrame> {
        Ok(crate::desktop::CapturedFrame {
            png: Vec::new(),
            width: 100,
            height: 100,
        })
    }
    async fn inject(&self, input: &v1::DesktopInput) -> PlatformResult<()> {
        self.injected.lock().unwrap().push(input.clone());
        Ok(())
    }
}

#[tokio::test]
async fn desktop_input_proto_maps_to_the_platform_inject_call() {
    // The computer-use mapping: a DesktopInput proto routed through
    // Platform::desktop_input reaches the backend's inject verbatim.
    let recorder = std::sync::Arc::new(RecordingDesktop::default());
    let platform = NativePlatform::with_root("/").with_desktop(recorder.clone());

    let input = v1::DesktopInput {
        channel_id: "desk-1".to_string(),
        event: Some(v1::desktop_input::Event::Pointer(v1::PointerEvent {
            x: 42,
            y: 99,
            action: v1::PointerAction::Click as i32,
            button: v1::PointerButton::Right as i32,
        })),
    };
    platform.desktop_input(&input).await.expect("inject");

    let seen = recorder.injected.lock().unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0], input, "the proto must reach inject byte-identical");
}
