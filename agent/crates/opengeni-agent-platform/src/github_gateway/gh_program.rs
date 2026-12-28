//! Finding `gh` on the command's path and checking that it can use the gateway socket.

use crate::run_as::RunAsIdentity;
use std::collections::HashMap;
use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use super::short_id;

/// The most of the machine's `hosts.yml` read to find its github.com login.
pub(super) const MAX_HOSTS_BYTES: u64 = 64 * 1024;

/// A gh binary (its real path, size and modification time) and the account
/// that runs it.
pub(super) type GhBinary = (PathBuf, u64, Option<std::time::SystemTime>, Option<u32>);

/// What a version manager's shim picks its gh by: the working directory and
/// the variables in `gh_selection`.
pub(super) type GhSelection = (PathBuf, Vec<(String, OsString)>);

/// A check is kept per binary when that binary is gh itself, and per
/// selection when it is a shim.
pub(super) type GhKey = (GhBinary, Option<GhSelection>);

/// Whether it uses the socket, and until when that holds: a check that failed
/// or timed out is repeated after `GH_RECHECK_AFTER`.
pub(super) type GhAnswer = (bool, Option<std::time::Instant>);

pub(super) static CHECKED: OnceLock<Mutex<HashMap<GhKey, GhAnswer>>> = OnceLock::new();

/// How `gh --version` went.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum GhRun {
    /// It printed `gh version <this>`.
    Version(String),
    /// It succeeded but printed no version.
    Unreadable,
    /// It ran and failed (a broken version manager shim, a script PowerShell
    /// refuses): a gh that fails to run can't use the command's login either.
    Failed,
    /// It could not be started, or its exit could not be read: unknown, so it
    /// counts as too old.
    NotRun,
    /// It did not finish in time.
    TimedOut,
}

/// The oldest gh that sends its requests over `http_unix_socket`.
pub(super) const MIN_GH_VERSION: (u64, u64) = (1, 12);

/// How long the version check may take.
pub(super) const GH_VERSION_TIMEOUT: Duration = Duration::from_secs(5);

/// How long the check of this `gh` may take. PowerShell alone can take longer
/// than `GH_VERSION_TIMEOUT` to start on a busy CI machine, so tests, which
/// check what a script does and not how fast it starts, wait longer for one.
fn gh_version_timeout(gh: &Path) -> Duration {
    if cfg!(test) && is_powershell_script(gh) {
        Duration::from_secs(60)
    } else {
        GH_VERSION_TIMEOUT
    }
}

pub(super) const GH_RECHECK_AFTER: Duration = Duration::from_secs(60);

/// The most checks remembered; past it they start over.
pub(super) const MAX_GH_CHECKS: usize = 4096;

/// Whether the `gh` on the command's `PATH`, if any, sends its requests over
/// the proxy's socket. Checked by running `gh --version` (as the command's
/// account). A version that can't be read, or a check that timed out, counts
/// as too old, as does one that can't be started; a gh that runs and fails
/// (a broken version manager shim, a script PowerShell refuses) counts as no
/// gh. Either answer from a
/// check that failed or timed out is checked again after `GH_RECHECK_AFTER`.
/// The answer is kept for gh itself. A shim (a script, or a link to a version
/// manager) may pick another gh whenever its configuration changes, so it is
/// checked for every command, and only an answer that fails closed is kept
/// for a while.
pub(super) fn gh_uses_the_socket(
    lookup: &dyn Fn(&str) -> Option<OsString>,
    request_env: &HashMap<String, String>,
    cwd: &Path,
    run_as: Option<&RunAsIdentity>,
) -> bool {
    find_gh(lookup, cwd)
        .into_iter()
        .all(|gh| this_gh_uses_the_socket(gh, lookup, request_env, cwd, run_as))
}

/// Whether `gh` sends its requests over the proxy's socket.
pub(super) fn this_gh_uses_the_socket(
    gh: PathBuf,
    lookup: &dyn Fn(&str) -> Option<OsString>,
    request_env: &HashMap<String, String>,
    cwd: &Path,
    run_as: Option<&RunAsIdentity>,
) -> bool {
    // Resolving links reads no file, so a FIFO can't block it.
    let Ok(real) = std::fs::canonicalize(&gh) else {
        return true;
    };
    let Ok(metadata) = std::fs::metadata(&real) else {
        return true;
    };
    let binary: GhBinary = (
        real.clone(),
        metadata.len(),
        metadata.modified().ok(),
        run_as.map(|identity| identity.uid),
    );
    let selection: GhSelection = (cwd.to_path_buf(), gh_selection(lookup, request_env));
    let checked = CHECKED.get_or_init(Mutex::default);
    {
        let checked = checked
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for key in [
            (binary.clone(), None),
            (binary.clone(), Some(selection.clone())),
        ] {
            if let Some(&(uses, until)) = checked.get(&key) {
                if until.is_none_or(|until| std::time::Instant::now() < until) {
                    return uses;
                }
            }
        }
    }
    // The command's own environment, so a version manager's shim picks the
    // gh the command would: the run-as login environment, then the request's.
    let mut env: Vec<(OsString, OsString)> = run_as
        .map(|identity| {
            identity
                .login_env()
                .into_iter()
                .map(|(name, value)| (OsString::from(name), OsString::from(value)))
                .collect()
        })
        .unwrap_or_default();
    env.extend(
        request_env
            .iter()
            .map(|(name, value)| (OsString::from(name), OsString::from(value))),
    );
    #[cfg(target_os = "linux")]
    let check = move || {
        if let Some(identity) = run_as {
            let (gh, cwd) = (gh.clone(), cwd.to_path_buf());
            // A check that can't switch to the user fails closed.
            crate::run_as::on_identity_thread(identity, move || {
                Ok((gh_version(&gh, &cwd, env), is_gh_itself(&real)))
            })
            .unwrap_or((GhRun::TimedOut, false))
        } else {
            (gh_version(&gh, cwd, env), is_gh_itself(&real))
        }
    };
    #[cfg(not(target_os = "linux"))]
    let check = move || {
        let _ = run_as;
        (gh_version(&gh, cwd, env), is_gh_itself(&real))
    };
    // Commands start on the agent's runtime: let its other work move off
    // this thread while gh runs.
    let (version, gh_itself) = match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(check)
        }
        _ => check(),
    };
    // Shown only when a test fails: what the check found.
    #[cfg(test)]
    eprintln!("gh check of {}: {version:?}", binary.0.display());
    let later = Some(std::time::Instant::now() + GH_RECHECK_AFTER);
    let (uses, until) = match version {
        GhRun::Version(version) => (version_at_least(&version, MIN_GH_VERSION), None),
        GhRun::Unreadable => (false, None),
        GhRun::Failed => (true, later),
        GhRun::TimedOut | GhRun::NotRun => (false, later),
    };
    let key = if gh_itself {
        (binary, None)
    } else if !uses {
        (binary, Some(selection))
    } else {
        return uses;
    };
    let mut checked = checked
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if checked.len() >= MAX_GH_CHECKS {
        checked.clear();
    }
    checked.insert(key, (uses, if gh_itself { until } else { later }));
    uses
}

/// Whether `real` (a resolved path) is gh itself rather than a shim that
/// picks one: it is named `gh` (`gh.exe`), isn't a script, isn't in a
/// `shims` directory (proto, Scoop) and has no `gh.shim` beside it (Scoop).
/// Runs as the command's account, and never blocks on a FIFO.
pub(super) fn is_gh_itself(real: &Path) -> bool {
    let named_gh = real.file_name().is_some_and(|name| {
        if cfg!(windows) {
            name.eq_ignore_ascii_case("gh.exe")
        } else {
            name == "gh"
        }
    });
    let in_shims = real
        .parent()
        .and_then(Path::file_name)
        .is_some_and(|dir| dir.eq_ignore_ascii_case("shims"));
    if !named_gh || in_shims || real.with_file_name("gh.shim").exists() {
        return false;
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, nix::libc::O_NONBLOCK);
    let Ok(mut file) = options.open(real) else {
        return false;
    };
    if !file.metadata().is_ok_and(|metadata| metadata.is_file()) {
        return false;
    }
    let mut start = [0_u8; 2];
    file.read_exact(&mut start).is_ok() && &start != b"#!"
}

/// The variables a version manager picks gh by: `PATH`, and the command's
/// `*_VERSION`, `ASDF_*`, `MISE_*` and `RTX_*` variables, sorted.
pub(super) fn gh_selection(
    lookup: &dyn Fn(&str) -> Option<OsString>,
    request_env: &HashMap<String, String>,
) -> Vec<(String, OsString)> {
    let mut selection: Vec<(String, OsString)> = request_env
        .iter()
        .filter(|(name, _)| {
            let name = name.to_ascii_uppercase();
            name.ends_with("_VERSION")
                || ["ASDF_", "MISE_", "RTX_"]
                    .iter()
                    .any(|prefix| name.starts_with(prefix))
        })
        .map(|(name, value)| (name.clone(), OsString::from(value)))
        .collect();
    if let Some(path) = lookup("PATH") {
        selection.push(("PATH".to_string(), path));
    }
    selection.sort();
    selection
}

/// The `gh` the command's shell would run. On Unix that is the first on
/// `PATH`, where an empty entry is the working directory. On Windows,
/// `cmd.exe` looks in the working directory before `PATH` and PowerShell
/// only on `PATH`, so both are returned (once if they are the same).
pub(super) fn find_gh(lookup: &dyn Fn(&str) -> Option<OsString>, cwd: &Path) -> Vec<PathBuf> {
    let Some(path) = lookup("PATH") else {
        return Vec::new();
    };
    let names: Vec<OsString> = if cfg!(windows) {
        let extensions = lookup("PATHEXT")
            .and_then(|value| value.into_string().ok())
            .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_string());
        extensions
            .split(';')
            .filter(|extension| !extension.is_empty())
            .map(|extension| OsString::from(format!("gh{extension}")))
            .collect()
    } else {
        vec![OsString::from("gh")]
    };
    let first_in = |dirs: Vec<PathBuf>| {
        dirs.into_iter()
            .flat_map(|dir| {
                let dir = cwd.join(dir);
                names
                    .iter()
                    .map(move |name| dir.join(name))
                    .collect::<Vec<_>>()
            })
            .find(|candidate| is_executable(candidate))
    };
    let on_path: Vec<PathBuf> = std::env::split_paths(&path)
        .filter(|dir| !cfg!(windows) || !dir.as_os_str().is_empty())
        .collect();
    let mut found: Vec<PathBuf> = Vec::new();
    let mut add = |gh: Option<PathBuf>| {
        if let Some(gh) = gh {
            if !found.contains(&gh) {
                found.push(gh);
            }
        }
    };
    if cfg!(windows) {
        let from_cwd = std::iter::once(PathBuf::new())
            .chain(on_path.iter().cloned())
            .collect();
        add(first_in(from_cwd));
    }
    add(first_in(on_path.clone()));
    if cfg!(windows) {
        // PowerShell also runs `gh.ps1`, whatever `PATHEXT` says: the one in
        // the first directory holding a gh it could run.
        let script = OsString::from("gh.ps1");
        add(on_path
            .iter()
            .map(|dir| cwd.join(dir))
            .find(|dir| {
                std::iter::once(&script)
                    .chain(&names)
                    .any(|name| is_executable(&dir.join(name)))
            })
            .map(|dir| dir.join(&script))
            .filter(|candidate| is_executable(candidate)));
    }
    found
}

pub(super) fn is_executable(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        metadata.is_file()
    }
}

/// Whether PowerShell runs this `gh`.
fn is_powershell_script(gh: &Path) -> bool {
    cfg!(windows)
        && gh
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("ps1"))
}

/// The command that runs `gh`: a PowerShell script runs through PowerShell,
/// as from its prompt.
pub(super) fn gh_command(gh: &Path) -> std::process::Command {
    if is_powershell_script(gh) {
        let system = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let mut command = std::process::Command::new(
            Path::new(&system).join("System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
        );
        command
            // The command's own execution policy applies: a script its
            // PowerShell would refuse isn't run, and counts as no gh.
            .args(["-NoProfile", "-NonInteractive", "-File"])
            .arg(gh);
        command
    } else {
        std::process::Command::new(gh)
    }
}

/// Runs `gh --version`.
pub(super) fn gh_version(gh: &Path, cwd: &Path, env: Vec<(OsString, OsString)>) -> GhRun {
    let missing = std::env::temp_dir().join(format!("ogh-unavailable-{}", short_id()));
    let mut command = gh_command(gh);
    // Its own process group, so a shim's children end with it on a timeout.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    // Its own kill-on-close Job Object, so whatever it starts ends with it.
    #[cfg(windows)]
    let Ok(job) = opengeni_agent_windows_ffi::ProcessJob::new() else {
        return GhRun::TimedOut;
    };
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::os::windows::process::CommandExt::creation_flags(
            &mut command,
            opengeni_agent_windows_ffi::ProcessJob::SUSPENDED | CREATE_NO_WINDOW,
        );
    }
    let child = command
        .arg("--version")
        .current_dir(cwd)
        .envs(env)
        .env("GH_CONFIG_DIR", missing)
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GH_PROMPT_DISABLED", "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn();
    let Ok(mut child) = child else {
        return GhRun::NotRun;
    };
    // Nothing runs until the suspended child is in its job.
    #[cfg(windows)]
    if job.assign_and_resume(child.id()).is_err() {
        let _ = child.kill();
        let _ = child.wait();
        return GhRun::TimedOut;
    }
    let deadline = std::time::Instant::now() + gh_version_timeout(gh);
    // Its output is read on another thread, so one deadline covers both the
    // exit and the output (a helper it started may keep the pipe open).
    let (sender, output) = std::sync::mpsc::channel();
    let reader = child.stdout.take().map(|stdout| {
        std::thread::Builder::new()
            .name("gh-version".to_string())
            .spawn(move || {
                let mut text = String::new();
                let _ = stdout.take(64 * 1024).read_to_string(&mut text);
                let _ = sender.send(text);
            })
    });
    // Its output first, then its exit: gh isn't collected before a timeout,
    // so its process group ID stays reserved for the kill below.
    let run = match reader {
        Some(Ok(_)) => match output
            .recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
        {
            Err(_) => GhRun::TimedOut,
            Ok(text) => loop {
                match child.try_wait() {
                    Ok(Some(status)) if status.success() => {
                        break text
                            .find("gh version ")
                            .and_then(|at| {
                                text[at + "gh version ".len()..].split_whitespace().next()
                            })
                            .map_or(GhRun::Unreadable, |version| {
                                GhRun::Version(version.to_string())
                            });
                    }
                    Ok(Some(_)) => break GhRun::Failed,
                    Err(_) => break GhRun::NotRun,
                    Ok(None) if std::time::Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Ok(None) => break GhRun::TimedOut,
                }
            },
        },
        // No reader: the version is unknown.
        _ => GhRun::TimedOut,
    };
    // On a timeout, whatever it started ends with it. gh hasn't been
    // collected then, so its process ID can't have been reused.
    #[cfg(unix)]
    if run == GhRun::TimedOut {
        if let Ok(pid) = i32::try_from(child.id()) {
            let _ = nix::sys::signal::killpg(
                nix::unistd::Pid::from_raw(pid),
                nix::sys::signal::Signal::SIGKILL,
            );
        }
    }
    // A job can't be reused, so its leftovers end in every case.
    #[cfg(windows)]
    let _ = job.terminate();
    let _ = child.kill();
    let _ = child.wait();
    run
}

/// Whether `version` (`2.40.1`, `v1.12.0`) is at least `minimum`. A build
/// without a release number (`DEV`) is current.
pub(super) fn version_at_least(version: &str, minimum: (u64, u64)) -> bool {
    let version = version.strip_prefix('v').unwrap_or(version);
    if !version.starts_with(|c: char| c.is_ascii_digit()) {
        return version.eq_ignore_ascii_case("dev");
    }
    let mut parts = version
        .split(|c: char| !c.is_ascii_digit())
        .map(|part| part.parse::<u64>().unwrap_or(0));
    let major = parts.next().unwrap_or(0);
    let minor = parts.next().unwrap_or(0);
    (major, minor) >= minimum
}

/// A variable as the child sees it: the request's value, then the run-as
/// login environment, then the agent's own. Windows names ignore case.
pub(super) fn effective_var(
    name: &str,
    env: &HashMap<String, String>,
    run_as: Option<&RunAsIdentity>,
) -> Option<OsString> {
    let same = |candidate: &str| {
        if cfg!(windows) {
            candidate.eq_ignore_ascii_case(name)
        } else {
            candidate == name
        }
    };
    if let Some((_, value)) = env.iter().find(|(key, _)| same(key)) {
        return Some(OsString::from(value));
    }
    if let Some(identity) = run_as {
        if let Some((_, value)) = identity.login_env().into_iter().find(|(key, _)| same(key)) {
            return Some(OsString::from(value));
        }
    }
    std::env::var_os(name)
}

/// The directory gh reads its configuration from, resolved as gh does.
pub(super) fn gh_config_dir(lookup: &dyn Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    let set = |name: &str| lookup(name).filter(|value| !value.is_empty());
    if let Some(dir) = set("GH_CONFIG_DIR") {
        return Some(PathBuf::from(dir));
    }
    if let Some(dir) = set("XDG_CONFIG_HOME") {
        return Some(PathBuf::from(dir).join("gh"));
    }
    if cfg!(windows) {
        if let Some(dir) = set("AppData") {
            return Some(PathBuf::from(dir).join("GitHub CLI"));
        }
    }
    let home = if cfg!(windows) {
        set("USERPROFILE")
    } else {
        set("HOME")
    };
    home.map(|home| PathBuf::from(home).join(".config").join("gh"))
}

/// Whether `hosts` is a regular file listing a github.com login. It is read
/// carefully, because the agent may run as root while the file belongs to
/// the command's account: never through a final symlink, never blocking on a
/// FIFO or device, at most `MAX_HOSTS_BYTES`, and only when that account owns
/// it.
pub(super) fn has_github_login(hosts: &Path, run_as: Option<&RunAsIdentity>) -> bool {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(
        &mut options,
        nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK,
    );
    let Ok(file) = options.open(hosts) else {
        return false;
    };
    let Ok(metadata) = file.metadata() else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    if let Some(identity) = run_as {
        if std::os::unix::fs::MetadataExt::uid(&metadata) != identity.uid {
            return false;
        }
    }
    #[cfg(not(unix))]
    let _ = run_as;
    let mut contents = String::new();
    if file
        .take(MAX_HOSTS_BYTES)
        .read_to_string(&mut contents)
        .is_err()
    {
        return false;
    }
    contents
        .lines()
        .any(|line| line.trim_end() == "github.com:")
}
