//! Always-on service install/start/stop/status handlers.
//!
//! The normal post-connect model is the always-on background service; `run` is
//! the explicit foreground mode. The cross-platform service mechanism lives in
//! [`opengeni_agent_platform::service`] (one trait, cargo-unit-tested); this module
//! is the thin binary-side glue that resolves the installed binary path, writes the
//! rendered unit/plist, and drives the platform service tool (`systemctl` /
//! `launchctl` / `schtasks`).

use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

use opengeni_agent_platform::service::{self, ServiceBackend, ServiceScope, ServiceSpec};
use tracing::info;

use crate::browser_bridge;
use crate::cli::{
    ServiceAction, ServiceArgs, ServiceInstallArgs, ServiceScopeArgs, ServiceStatusArgs, StartArgs,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LaunchdInstallAction {
    KeepLoaded,
    Bootstrap,
    Reload,
}

const SYSTEMD_DELEGATE_SUBGROUP_MIN_VERSION: u32 = 254;

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ManagedSystemdDefinition {
    CompatibleOwned,
    CurrentOwned,
    /// An unchanged unit an earlier release generated for managers predating
    /// `DelegateSubgroup`; it is replaced by the current compatible unit.
    PreviousCompatibleOwned,
    /// An unchanged unit an earlier release generated with the supervisor
    /// subgroup; it is replaced by the current unit.
    PreviousCurrentOwned,
    Unowned,
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ManagedSystemdCgroup {
    ServiceRoot,
    Supervisor,
}

fn launchd_install_action(
    loaded_configuration_matches: Option<bool>,
    restart: bool,
    definition_changed: bool,
) -> LaunchdInstallAction {
    if loaded_configuration_matches.is_none() {
        LaunchdInstallAction::Bootstrap
    } else if restart || definition_changed || loaded_configuration_matches == Some(false) {
        LaunchdInstallAction::Reload
    } else {
        LaunchdInstallAction::KeepLoaded
    }
}

fn launchd_loaded_program_matches(output: &str, binary_path: &Path) -> bool {
    let expected = binary_path.to_string_lossy();
    output.lines().any(|line| {
        line.trim()
            .strip_prefix("program = ")
            .is_some_and(|program| program == expected)
    })
}

fn launchd_loaded_configuration_matches(
    output: &str,
    binary_path: &Path,
    user_home: &Path,
) -> bool {
    let expected_home = user_home.to_string_lossy();
    launchd_loaded_program_matches(output, binary_path)
        && output.lines().any(|line| {
            line.trim_start()
                .strip_prefix("working directory = ")
                .is_some_and(|directory| directory == expected_home)
        })
}

fn launchd_enable_args(target: &str) -> [&str; 2] {
    ["enable", target]
}

fn enable_launchd_label(target: &str) -> Result<(), String> {
    run_tool("launchctl", &launchd_enable_args(target))
}

/// Idempotently installs, enables, and starts the ordinary background service.
pub fn ensure_running(args: &StartArgs) -> Result<(), String> {
    install(&ServiceInstallArgs {
        system: args.system,
        print: false,
        restart: args.restart,
    })
}

/// Stops the ordinary background service.
pub fn stop(args: &ServiceScopeArgs) -> Result<(), String> {
    lifecycle("stop", scope(args))
}

/// The pid of the agent the service manager runs in `install_scope`, if it runs
/// one now. `None` too when the manager cannot be asked.
#[must_use]
pub fn running_pid(install_scope: ServiceScope) -> Option<u32> {
    match ServiceSpec::backend() {
        ServiceBackend::Systemd => {
            let mut args = if install_scope == ServiceScope::User {
                vec!["--user"]
            } else {
                vec![]
            };
            args.extend(["show", service::ids::SYSTEMD_UNIT, "--property=MainPID"]);
            systemd_main_pid(&capture_systemctl(&args).ok()?)
        }
        ServiceBackend::Launchd if install_scope == ServiceScope::User => {
            let target = format!("gui/{}/{}", unsafe_uid(), service::ids::LAUNCHD_LABEL);
            launchd_pid(&capture("launchctl", &["print", &target]).ok()?)
        }
        _ => None,
    }
}

/// `MainPID=<pid>` from `systemctl show`; systemd reports 0 for no process.
fn systemd_main_pid(output: &str) -> Option<u32> {
    output
        .lines()
        .find_map(|line| line.trim().strip_prefix("MainPID="))
        .and_then(|pid| pid.parse().ok())
        .filter(|pid| *pid != 0)
}

/// Whether the systemd system service is installed (its unit file exists),
/// running or not. Other service managers have no system service here.
#[must_use]
pub fn system_service_installed() -> bool {
    matches!(ServiceSpec::backend(), ServiceBackend::Systemd)
        && systemd_unit_path_for_scope(ServiceScope::System).is_ok_and(|path| path.exists())
}

/// Restarts the running service in `install_scope` through its manager, so it
/// starts again from the binary its definition names.
///
/// # Errors
///
/// The manager's error, or that this platform's service can't be restarted.
pub fn restart(install_scope: ServiceScope) -> Result<(), String> {
    match ServiceSpec::backend() {
        ServiceBackend::Systemd => {
            let mut args = if install_scope == ServiceScope::User {
                vec!["--user"]
            } else {
                vec![]
            };
            args.extend(["restart", service::ids::SYSTEMD_UNIT]);
            systemctl(&args)
        }
        ServiceBackend::Launchd if install_scope == ServiceScope::User => {
            let target = format!("gui/{}/{}", unsafe_uid(), service::ids::LAUNCHD_LABEL);
            run_tool("launchctl", &["kickstart", "-k", &target])
        }
        _ => Err("this service can't be restarted here".to_owned()),
    }
}

/// The `pid = <pid>` line of a running job in `launchctl print`.
fn launchd_pid(output: &str) -> Option<u32> {
    output.lines().find_map(|line| {
        line.trim()
            .strip_prefix("pid = ")
            .and_then(|pid| pid.trim().parse().ok())
    })
}

/// Prints the ordinary background service status.
pub fn show_status(args: &ServiceStatusArgs) -> Result<(), String> {
    if args.json {
        println!(
            "{}",
            serde_json::to_string(&inspect(scope(&args.scope))?).map_err(|e| e.to_string())?
        );
        Ok(())
    } else {
        status(scope(&args.scope))
    }
}

/// Dispatches a `service` subcommand. Returns a human-facing result string on
/// success or an error message on failure.
pub fn run(args: &ServiceArgs) -> Result<(), String> {
    info!(action = args.action.label(), "service subcommand");
    match &args.action {
        ServiceAction::Install(a) => install(a),
        ServiceAction::Uninstall(a) => uninstall(scope(a)),
        ServiceAction::Start(a) => lifecycle("start", scope(a)),
        ServiceAction::Stop(a) => lifecycle("stop", scope(a)),
        ServiceAction::Status(a) => show_status(a),
    }
}

fn scope(a: &ServiceScopeArgs) -> ServiceScope {
    if a.system {
        ServiceScope::System
    } else {
        ServiceScope::User
    }
}

/// Resolves the absolute path to the running binary (a service uses an absolute
/// path so it runs regardless of the user's PATH).
fn binary_path() -> Result<PathBuf, String> {
    std::env::current_exe()
        .map_err(|e| format!("could not resolve the agent binary path: {e}"))?
        .canonicalize()
        .map_err(|e| format!("could not canonicalize the agent binary path: {e}"))
}

fn home() -> Result<PathBuf, String> {
    service::service_user_home().map_err(|error| error.to_string())
}

fn systemd_unit_path_for_scope(install_scope: ServiceScope) -> Result<PathBuf, String> {
    match install_scope {
        ServiceScope::User => Ok(service::systemd_user_unit_path(&home()?)),
        ServiceScope::System => Ok(service::systemd_system_unit_path()),
    }
}

fn spec_for(install_scope: ServiceScope) -> Result<ServiceSpec, String> {
    Ok(ServiceSpec {
        binary_path: binary_path()?,
        args: vec!["run".to_string()],
        scope: install_scope,
        environment_path: std::env::var("PATH").ok().filter(|value| !value.is_empty()),
    })
}

/// Refreshes an unchanged unit an earlier release generated (its restart
/// policy let systemd stop restarting the agent after five quick kills), and
/// warns when the live systemd unit cannot give this process its operation
/// cgroup: a custom unit, or a generated unit that systemd did not place in the
/// `supervisor` subgroup. A custom unit is never rewritten.
#[cfg_attr(not(target_os = "linux"), allow(clippy::unnecessary_wraps))]
pub fn inspect_managed_service_definition() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        inspect_managed_systemd_definition()
    }
    #[cfg(not(target_os = "linux"))]
    {
        Ok(())
    }
}

#[cfg(target_os = "linux")]
fn inspect_managed_systemd_definition() -> Result<(), String> {
    let Some((cgroup_path, cgroup_location)) = current_managed_systemd_cgroup()? else {
        return Ok(());
    };
    let Some((install_scope, unit_path)) = find_live_managed_systemd_scope(&binary_path()?)? else {
        return Ok(());
    };
    let spec = spec_for(install_scope)?;
    let existing = std::fs::read_to_string(&unit_path)
        .map_err(|error| format!("read {}: {error}", unit_path.display()))?;
    let definition = managed_systemd_definition(&existing, &spec);
    if let Some(replacement) = refreshed_systemd_definition(definition, &spec) {
        if let Err(error) = refresh_previous_systemd_unit(install_scope, &unit_path, &replacement) {
            tracing::warn!(
                %error,
                path = %unit_path.display(),
                "could not update the generated systemd unit; it keeps its earlier restart policy until `opengeni-agent service install --restart`"
            );
        }
    }
    match definition {
        ManagedSystemdDefinition::Unowned => {
            tracing::warn!(
                path = %unit_path.display(),
                "the active systemd unit is custom; leaving it untouched. Run `opengeni-agent service install --restart` to adopt the generated containment topology"
            );
        }
        ManagedSystemdDefinition::CompatibleOwned
        | ManagedSystemdDefinition::PreviousCompatibleOwned => {}
        ManagedSystemdDefinition::CurrentOwned | ManagedSystemdDefinition::PreviousCurrentOwned => {
            if cgroup_location != ManagedSystemdCgroup::Supervisor {
                tracing::warn!(
                    path = %unit_path.display(),
                    cgroup = cgroup_path,
                    "the managed unit already requests the supervisor subgroup but systemd did not place this process there; continuing without operation-cgroup capability to avoid a restart loop"
                );
            }
        }
    }
    Ok(())
}

/// Replaces an unchanged earlier generated unit with the current one of the
/// same shape and reloads the manager. Only the restart policy differs, which
/// systemd applies on reload, so the running agent is not restarted. A failed
/// reload leaves the new, valid unit on disk for the next reload to apply. The
/// reload runs on its own thread so a stuck manager never holds up startup.
#[cfg(target_os = "linux")]
fn refresh_previous_systemd_unit(
    install_scope: ServiceScope,
    unit_path: &Path,
    replacement: &str,
) -> Result<(), String> {
    replace_unit_file(unit_path, replacement)?;
    let reload: &[&str] = match install_scope {
        ServiceScope::User => &["--user", "daemon-reload"],
        ServiceScope::System => &["daemon-reload"],
    };
    let path = unit_path.display().to_string();
    let spawned = std::thread::Builder::new()
        .name("systemd-unit-reload".into())
        .spawn(move || match systemctl(reload) {
            Ok(()) => info!(
                path = %path,
                "updated the generated systemd unit so the agent keeps restarting however often it is stopped"
            ),
            Err(error) => tracing::warn!(
                %error,
                path = %path,
                "updated the generated systemd unit, but systemd could not reload it yet; it applies on the next reload"
            ),
        });
    if let Err(error) = spawned {
        tracing::warn!(
            %error,
            path = %unit_path.display(),
            "updated the generated systemd unit, but could not start its reload; it applies on the next reload"
        );
    }
    Ok(())
}

/// Atomically replaces `unit_path` with `contents`: written and flushed to a
/// hidden file in the same directory, renamed over the unit, then the
/// directory is flushed, so a crash leaves either the old or the new unit,
/// never an empty one. A failure removes the staged file and leaves the unit
/// as it was.
#[cfg(any(target_os = "linux", test))]
fn replace_unit_file(unit_path: &Path, contents: &str) -> Result<(), String> {
    use std::io::Write;
    let file_name = unit_path.file_name().map_or_else(
        || service::ids::SYSTEMD_UNIT.to_owned(),
        |name| name.to_string_lossy().into_owned(),
    );
    let staged = unit_path.with_file_name(format!(".{file_name}.opengeni-update"));
    let written = std::fs::File::create(&staged).and_then(|mut file| {
        file.write_all(contents.as_bytes())?;
        file.sync_all()
    });
    if let Err(error) = written {
        let _ = std::fs::remove_file(&staged);
        return Err(format!("write {}: {error}", staged.display()));
    }
    if let Err(error) = std::fs::rename(&staged, unit_path) {
        let _ = std::fs::remove_file(&staged);
        return Err(format!("replace {}: {error}", unit_path.display()));
    }
    if let Some(dir) = unit_path.parent() {
        // Best effort: the rename itself already succeeded.
        let _ = std::fs::File::open(dir).and_then(|dir| dir.sync_all());
    }
    Ok(())
}

/// The unit that replaces an unchanged earlier generated one, keeping its
/// cgroup shape (switching shape would need a restart); `None` for anything
/// else, which is left as it is.
#[cfg(any(target_os = "linux", test))]
fn refreshed_systemd_definition(
    definition: ManagedSystemdDefinition,
    spec: &ServiceSpec,
) -> Option<String> {
    match definition {
        ManagedSystemdDefinition::PreviousCurrentOwned => Some(service::render_systemd_unit(spec)),
        ManagedSystemdDefinition::PreviousCompatibleOwned => Some(
            service::render_systemd_unit_without_supervisor_subgroup(spec),
        ),
        ManagedSystemdDefinition::CurrentOwned
        | ManagedSystemdDefinition::CompatibleOwned
        | ManagedSystemdDefinition::Unowned => None,
    }
}

#[cfg(target_os = "linux")]
fn current_managed_systemd_cgroup() -> Result<Option<(String, ManagedSystemdCgroup)>, String> {
    let current_cgroup = std::fs::read_to_string("/proc/self/cgroup")
        .map_err(|error| format!("read /proc/self/cgroup: {error}"))?;
    let Some(path) = current_cgroup
        .lines()
        .find_map(|line| line.strip_prefix("0::"))
        .map(str::trim)
    else {
        return Ok(None);
    };
    let Some(cgroup_location) = managed_systemd_cgroup(path) else {
        return Ok(None);
    };
    Ok(Some((path.to_string(), cgroup_location)))
}

#[cfg(target_os = "linux")]
fn find_live_managed_systemd_scope(
    binary: &Path,
) -> Result<Option<(ServiceScope, PathBuf)>, String> {
    let current_pid = std::process::id();
    let mut matched = Vec::new();
    for install_scope in [ServiceScope::User, ServiceScope::System] {
        let prefix = match install_scope {
            ServiceScope::User => vec!["--user"],
            ServiceScope::System => Vec::new(),
        };
        let mut show = prefix.clone();
        show.extend([
            "show",
            service::ids::SYSTEMD_UNIT,
            "--property=MainPID",
            "--value",
        ]);
        let Ok(main_pid) = capture_systemctl(&show) else {
            continue;
        };
        if main_pid.trim().parse::<u32>().ok() != Some(current_pid) {
            continue;
        }

        let mut fragment_args = prefix.clone();
        fragment_args.extend([
            "show",
            service::ids::SYSTEMD_UNIT,
            "--property=FragmentPath",
            "--value",
        ]);
        let fragment = capture_systemctl(&fragment_args)?;
        let canonical_fragment = systemd_unit_path_for_scope(install_scope)?;
        if !systemd_show_path_matches(&fragment, &canonical_fragment) {
            continue;
        }

        let mut exec_args = prefix;
        exec_args.extend([
            "show",
            service::ids::SYSTEMD_UNIT,
            "--property=ExecStart",
            "--value",
        ]);
        let exec_start = capture_systemctl(&exec_args)?;
        if !systemd_exec_start_matches(&exec_start, binary) {
            continue;
        }
        matched.push((install_scope, canonical_fragment));
    }

    match matched.as_slice() {
        [] => Ok(None),
        [(scope, path)] => Ok(Some((*scope, path.clone()))),
        _ => Err("multiple canonical systemd scopes claim this runner MainPID".to_string()),
    }
}

#[cfg(any(target_os = "linux", test))]
fn managed_systemd_definition(existing: &str, spec: &ServiceSpec) -> ManagedSystemdDefinition {
    // Earlier releases generated the same units with a different product-name
    // spelling. Accept that exact historical description, not arbitrary marker-
    // bearing units or changes to service policy, commands, or environment.
    let matches = |generated: String| {
        existing == generated
            || existing
                == generated.replacen(
                    "\nDescription=Opengeni self-hosted agent\n",
                    "\nDescription=OpenGeni self-hosted agent\n",
                    1,
                )
    };
    if matches(service::render_systemd_unit(spec)) {
        ManagedSystemdDefinition::CurrentOwned
    } else if matches(service::render_systemd_unit_without_supervisor_subgroup(
        spec,
    )) {
        ManagedSystemdDefinition::CompatibleOwned
    } else if matches(service::render_previous_systemd_unit(spec)) {
        ManagedSystemdDefinition::PreviousCurrentOwned
    } else if matches(service::render_previous_systemd_unit_without_supervisor_subgroup(spec)) {
        ManagedSystemdDefinition::PreviousCompatibleOwned
    } else {
        ManagedSystemdDefinition::Unowned
    }
}

#[cfg(any(target_os = "linux", test))]
fn managed_systemd_cgroup(path: &str) -> Option<ManagedSystemdCgroup> {
    let service_suffix = format!("/{}", service::ids::SYSTEMD_UNIT);
    if path.ends_with(&format!("{service_suffix}/supervisor")) {
        Some(ManagedSystemdCgroup::Supervisor)
    } else if path.ends_with(&service_suffix) {
        Some(ManagedSystemdCgroup::ServiceRoot)
    } else {
        None
    }
}

fn render_systemd_for_version(spec: &ServiceSpec, version: Option<u32>) -> String {
    if version.is_some_and(|version| version >= SYSTEMD_DELEGATE_SUBGROUP_MIN_VERSION) {
        service::render_systemd_unit(spec)
    } else {
        service::render_systemd_unit_without_supervisor_subgroup(spec)
    }
}

fn parse_systemd_version(output: &str) -> Option<u32> {
    let mut fields = output.lines().next()?.split_whitespace();
    (fields.next()? == "systemd")
        .then(|| fields.next()?.parse::<u32>().ok())
        .flatten()
}

#[cfg(any(target_os = "linux", test))]
fn systemd_exec_start_matches(output: &str, binary: &Path) -> bool {
    let expected = binary.to_string_lossy();
    let expected_argv = format!("{expected} run");
    let paths = output
        .split(';')
        .filter_map(|field| field.trim().strip_prefix("{ path="))
        .map(decode_systemd_show_value)
        .collect::<Option<Vec<_>>>();
    let argvs = output
        .split(';')
        .filter_map(|field| field.trim().strip_prefix("argv[]="))
        .map(decode_systemd_show_value)
        .collect::<Option<Vec<_>>>();
    matches!(
        (paths.as_deref(), argvs.as_deref()),
        (Some([path]), Some([argv]))
            if path == expected.as_ref() && argv == &expected_argv
    )
}

#[cfg(any(target_os = "linux", test))]
fn systemd_show_path_matches(output: &str, expected: &Path) -> bool {
    decode_systemd_show_value(output.trim()).is_some_and(|path| Path::new(&path) == expected)
}

/// Decodes systemd's own C-style `show` escaping. This is deliberately not shell
/// parsing: manager output is a serialized value, and every unknown or incomplete
/// escape fails ownership proof rather than being guessed.
#[cfg(any(target_os = "linux", test))]
fn decode_systemd_show_value(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] != b'\\' {
            decoded.push(bytes[index]);
            index += 1;
            continue;
        }
        index += 1;
        let escaped = *bytes.get(index)?;
        index += 1;
        match escaped {
            b'\\' => decoded.push(b'\\'),
            b'"' => decoded.push(b'"'),
            b'\'' => decoded.push(b'\''),
            b's' => decoded.push(b' '),
            b'n' => decoded.push(b'\n'),
            b'r' => decoded.push(b'\r'),
            b't' => decoded.push(b'\t'),
            b'x' => {
                let high = hex_nibble(*bytes.get(index)?)?;
                let low = hex_nibble(*bytes.get(index + 1)?)?;
                decoded.push(high << 4 | low);
                index += 2;
            }
            _ => return None,
        }
    }
    String::from_utf8(decoded).ok()
}

#[cfg(any(target_os = "linux", test))]
fn hex_nibble(value: u8) -> Option<u8> {
    match value {
        b'0'..=b'9' => Some(value - b'0'),
        b'a'..=b'f' => Some(value - b'a' + 10),
        b'A'..=b'F' => Some(value - b'A' + 10),
        _ => None,
    }
}

/// `service install` — write the rendered unit/plist + enable it. `--print` is a
/// dry-run that dumps the definition and exits without touching the system.
fn install(args: &ServiceInstallArgs) -> Result<(), String> {
    let install_scope = if args.system {
        ServiceScope::System
    } else {
        ServiceScope::User
    };
    let spec = spec_for(install_scope)?;

    if args.print {
        let definition = if ServiceSpec::backend() == ServiceBackend::Launchd {
            launchd_definition(&spec, &home()?)?
        } else {
            service::render_for_host(&spec).map_err(|e| e.to_string())?
        };
        println!("{definition}");
        return Ok(());
    }

    match ServiceSpec::backend() {
        ServiceBackend::Systemd => install_systemd(&spec, args.restart),
        ServiceBackend::Launchd => install_launchd(&spec, args.restart),
        ServiceBackend::WindowsTask => {
            windows_user_scope(install_scope)?;
            crate::windows_task::install(&spec, args.restart)
        }
        ServiceBackend::Unsupported => Err(service::unsupported_backend().to_string()),
    }?;
    if install_scope == ServiceScope::User {
        let manifests = browser_bridge::install_native_host_manifests(
            &spec.binary_path,
            &home()?,
            &browser_bridge::extension_ids_from_env(),
            None,
        )
        .map_err(|error| error.to_string())?;
        for manifest in manifests {
            info!(path = %manifest.display(), "installed Chrome Native Messaging host");
        }
    }
    Ok(())
}

/// Linux: write the user (or system) unit, reload systemd, enable+start it, and —
/// for a user unit — enable lingering so it survives logout / boots without a
/// session. This is the concrete, testable live path.
fn install_systemd(spec: &ServiceSpec, restart: bool) -> Result<(), String> {
    let unit_path = systemd_unit_path_for_scope(spec.scope)?;
    let systemd_version = capture_systemctl(&["--version"])
        .ok()
        .and_then(|output| parse_systemd_version(&output));
    let body = render_systemd_for_version(spec, systemd_version);
    if let Some(parent) = unit_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
    }
    std::fs::write(&unit_path, body).map_err(|e| format!("write {}: {e}", unit_path.display()))?;
    info!(path = %unit_path.display(), "wrote systemd unit");

    match spec.scope {
        ServiceScope::User => {
            systemctl(&["--user", "daemon-reload"])?;
            // Linger so the user service runs without an active login session.
            if let Ok(user) = std::env::var("USER") {
                let _ = run_tool_path(&systemd_tool("loginctl"), &["enable-linger", &user]);
            }
            systemctl(&["--user", "enable", "--now", service::ids::SYSTEMD_UNIT])?;
            if restart {
                systemctl(&["--user", "restart", service::ids::SYSTEMD_UNIT])?;
            }
        }
        ServiceScope::System => {
            systemctl(&["daemon-reload"])?;
            systemctl(&["enable", "--now", service::ids::SYSTEMD_UNIT])?;
            if restart {
                systemctl(&["restart", service::ids::SYSTEMD_UNIT])?;
            }
        }
    }
    println!(
        "installed + started the opengeni-agent service ({} scope).",
        scope_label(spec.scope)
    );
    Ok(())
}

/// macOS: write the LaunchAgent plist and bootstrap it into the user's GUI session.
fn install_launchd(spec: &ServiceSpec, restart: bool) -> Result<(), String> {
    let user_home = home()?;
    let plist_path = service::launchd_plist_path(&user_home);
    let body = launchd_definition(spec, &user_home)?;
    let definition_changed =
        std::fs::read(&plist_path).map_or(true, |existing| existing != body.as_bytes());
    if let Some(parent) = plist_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
    }
    std::fs::write(&plist_path, body)
        .map_err(|e| format!("write {}: {e}", plist_path.display()))?;
    info!(path = %plist_path.display(), "wrote LaunchAgent plist");
    // launchd opens StandardErrorPath itself and does not create its parent.
    let stderr_log = service::launchd_stderr_log_path(&user_home);
    if let Some(directory) = stderr_log.parent() {
        crate::log_file::create_private_directory(directory)
            .map_err(|e| format!("mkdir {}: {e}", directory.display()))?;
    }

    let uid = unsafe_uid();
    let domain = format!("gui/{uid}");
    let target = format!("{domain}/{}", service::ids::LAUNCHD_LABEL);
    // `launchctl disable` persists outside the plist and survives both bootout
    // and rewriting the LaunchAgent. Re-enable the exact label before deciding
    // whether to keep, reload, or bootstrap it; otherwise bootstrap fails with
    // the opaque exit status 5 on a previously disabled installation.
    enable_launchd_label(&target)?;
    let loaded_definition = capture("launchctl", &["print", &target]).ok();
    // A previous install can write the desired plist and fail before reloading
    // the old job. Compare the loaded cwd too, so retrying without --restart
    // cannot mistake an unchanged disk plist for an applied definition.
    let loaded_configuration_matches = loaded_definition
        .as_deref()
        .map(|output| launchd_loaded_configuration_matches(output, &spec.binary_path, &user_home));
    match launchd_install_action(loaded_configuration_matches, restart, definition_changed) {
        LaunchdInstallAction::KeepLoaded => {}
        LaunchdInstallAction::Reload => {
            // launchd caches a loaded job's definition. Rewriting the plist and
            // kickstarting the label restarts the *old* ProgramArguments, which
            // makes an apparently successful binary upgrade keep executing the
            // previous build indefinitely. Boot the loaded definition out and
            // bootstrap the exact plist we just wrote so the restarted process
            // is definition-coherent with disk.
            if let Err(error) = run_tool("launchctl", &["bootout", &target]) {
                if capture("launchctl", &["print", &target]).is_ok() {
                    return Err(error);
                }
            }
            activate_launchd_definition(
                &domain,
                &target,
                &plist_path,
                &spec.binary_path,
                &user_home,
                true,
            )?;
        }
        LaunchdInstallAction::Bootstrap => {
            activate_launchd_definition(
                &domain,
                &target,
                &plist_path,
                &spec.binary_path,
                &user_home,
                false,
            )?;
        }
    }
    println!(
        "installed the opengeni-agent LaunchAgent at {}.",
        plist_path.display()
    );
    Ok(())
}

fn launchd_definition(spec: &ServiceSpec, user_home: &Path) -> Result<String, String> {
    let existing_environment = launchd_environment(&service::launchd_plist_path(user_home))?;
    service::render_launchd_plist_with_environment(spec, user_home, &existing_environment)
        .map_err(|e| e.to_string())
}

fn launchd_environment(path: &Path) -> Result<std::collections::BTreeMap<String, String>, String> {
    match std::fs::metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(std::collections::BTreeMap::new())
        }
        Err(error) => return Err(format!("read {}: {error}", path.display())),
        Ok(_) => {}
    }
    // plutil handles both XML and binary plists; never scrape XML or silently
    // overwrite a configuration that could not be read.
    let output = Command::new("/usr/bin/plutil")
        .args(["-convert", "json", "-o", "-"])
        .arg(path)
        .stdin(opengeni_agent_platform::discarded_stdio())
        .output()
        .map_err(|error| format!("read {}: {error}", path.display()))?;
    if !output.status.success() {
        return Err(format!("could not read LaunchAgent {}", path.display()));
    }
    parse_launchd_environment(&output.stdout)
}

fn parse_launchd_environment(
    json: &[u8],
) -> Result<std::collections::BTreeMap<String, String>, String> {
    let value: serde_json::Value =
        serde_json::from_slice(json).map_err(|error| format!("invalid LaunchAgent: {error}"))?;
    match value.get("EnvironmentVariables") {
        Some(environment) => serde_json::from_value(environment.clone())
            .map_err(|error| format!("invalid LaunchAgent environment: {error}")),
        None => Ok(std::collections::BTreeMap::new()),
    }
}

/// `bootout` may return before launchd has completely retired the old job.
/// A restart must first observe the old label disappear, even when its program
/// path matches the replacement. Otherwise the retiring job can be mistaken for
/// the replacement and disappear after a falsely successful restart.
fn activate_launchd_definition(
    domain: &str,
    target: &str,
    plist_path: &Path,
    expected_binary: &Path,
    expected_home: &Path,
    await_retirement: bool,
) -> Result<(), String> {
    activate_launchd_definition_with_capture(
        domain,
        target,
        plist_path,
        expected_binary,
        expected_home,
        await_retirement,
        capture_launchctl_activation,
    )
}

fn activate_launchd_definition_with_capture(
    domain: &str,
    target: &str,
    plist_path: &Path,
    expected_binary: &Path,
    expected_home: &Path,
    mut await_retirement: bool,
    mut launchctl: impl FnMut(&[&str]) -> Result<Option<String>, String>,
) -> Result<(), String> {
    // Budget both the old job's termination and the replacement's bootstrap.
    let deadline = Instant::now() + Duration::from_secs(10);
    let plist = plist_path.to_string_lossy();
    let mut last_error = "launchd did not accept the new service definition".to_string();
    loop {
        match launchctl(&["print", target]) {
            Err(error) => last_error = error,
            Ok(definition) => {
                if definition.is_none() {
                    await_retirement = false;
                }
                if await_retirement {
                    last_error = "the previous launchd job is still retiring".to_string();
                } else if let Some(definition) = definition {
                    if launchd_loaded_configuration_matches(
                        &definition,
                        expected_binary,
                        expected_home,
                    ) {
                        return Ok(());
                    }
                    last_error =
                        "launchd loaded the label with an unexpected program path or working directory".to_string();
                } else {
                    match launchctl(&["bootstrap", domain, &plist]) {
                        Ok(_) => {}
                        Err(error) => last_error = error,
                    }
                }
            }
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "could not converge the LaunchAgent to {} within ten seconds: {last_error}",
                expected_binary.display()
            ));
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn capture_launchctl_activation(args: &[&str]) -> Result<Option<String>, String> {
    let output = Command::new("launchctl")
        .args(args)
        .stdin(opengeni_agent_platform::discarded_stdio())
        .output()
        .map_err(|error| format!("could not run launchctl: {error}"))?;
    if output.status.success() {
        return Ok(Some(String::from_utf8_lossy(&output.stdout).into_owned()));
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    if args.first() == Some(&"print")
        && args.get(1).is_some_and(|target| {
            launchctl_service_is_absent(output.status.code(), &stderr, target)
        })
    {
        return Ok(None);
    }
    Err(format!("launchctl {args:?} exited with {}", output.status))
}

fn launchctl_service_is_absent(code: Option<i32>, stderr: &str, target: &str) -> bool {
    let label = target.rsplit('/').next().unwrap_or(target);
    code == Some(113) && stderr.contains(&format!("Could not find service \"{label}\""))
}

/// Windows runs the agent per user, at sign-in, in the user's desktop session
/// (see [`crate::windows_task`]). There is no machine-wide variant: a Windows
/// Service runs in session 0, out of reach of the screen and the user's browser.
fn windows_user_scope(install_scope: ServiceScope) -> Result<(), String> {
    match install_scope {
        ServiceScope::User => Ok(()),
        ServiceScope::System => Err(
            "on Windows the agent runs for the signed-in user; run `opengeni-agent start` \
             without --system, as the user whose desktop agents should use"
                .to_string(),
        ),
    }
}

fn uninstall(install_scope: ServiceScope) -> Result<(), String> {
    match ServiceSpec::backend() {
        ServiceBackend::Systemd => {
            // Best effort and quiet: a unit that is not there, or a user
            // manager that is not running, is the ordinary case here.
            let teardown = systemd_teardown_args(install_scope, systemd_booted());
            if let Some([disable, _]) = &teardown {
                if let Err(error) = capture_systemctl(disable) {
                    info!(%error, "could not disable the unit (none installed is the usual reason)");
                }
            }
            let unit_path = systemd_unit_path_for_scope(install_scope)?;
            let _ = std::fs::remove_file(&unit_path);
            if let Some([_, reload]) = &teardown {
                if let Err(error) = capture_systemctl(reload) {
                    info!(%error, "could not reload systemd after removing the unit");
                }
            }
            println!(
                "uninstalled the opengeni-agent {} service.",
                if install_scope == ServiceScope::System {
                    "system"
                } else {
                    "user"
                }
            );
            Ok(())
        }
        ServiceBackend::Launchd => {
            let plist_path = service::launchd_plist_path(&home()?);
            let uid = unsafe_uid();
            let _ = run_tool(
                "launchctl",
                &[
                    "bootout",
                    &format!("gui/{uid}/{}", service::ids::LAUNCHD_LABEL),
                ],
            );
            let _ = std::fs::remove_file(&plist_path);
            println!("uninstalled the opengeni-agent LaunchAgent.");
            Ok(())
        }
        ServiceBackend::WindowsTask => {
            windows_user_scope(install_scope)?;
            crate::windows_task::uninstall()
        }
        ServiceBackend::Unsupported => Err(service::unsupported_backend().to_string()),
    }?;
    if install_scope == ServiceScope::User {
        browser_bridge::remove_native_host_manifests_for(&binary_path()?, &home()?)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn lifecycle(action: &str, install_scope: ServiceScope) -> Result<(), String> {
    match ServiceSpec::backend() {
        ServiceBackend::Systemd => {
            systemctl(&systemd_lifecycle_args(action, install_scope))?;
            println!("{action}ed the opengeni-agent service.");
            Ok(())
        }
        ServiceBackend::Launchd => {
            let uid = unsafe_uid();
            let domain = format!("gui/{uid}");
            let target = format!("gui/{uid}/{}", service::ids::LAUNCHD_LABEL);
            if action == "start" {
                // A persistent launchd override can outlive the plist. `start`
                // promises to enable the service, so clear that override first.
                enable_launchd_label(&target)?;
                if capture("launchctl", &["print", &target]).is_ok() {
                    run_tool("launchctl", &["kickstart", &target])?;
                } else {
                    let plist = service::launchd_plist_path(&home()?);
                    run_tool(
                        "launchctl",
                        &["bootstrap", &domain, &plist.to_string_lossy()],
                    )?;
                }
            } else {
                // Disable first: logout/login must not silently undo a pause.
                run_tool("launchctl", &["disable", &target])?;
                if capture("launchctl", &["print", &target]).is_ok() {
                    run_tool("launchctl", &["bootout", &target])?;
                }
            }
            println!("{action}ed the opengeni-agent LaunchAgent.");
            Ok(())
        }
        ServiceBackend::WindowsTask => {
            windows_user_scope(install_scope)?;
            if action == "start" {
                crate::windows_task::resume()
            } else {
                crate::windows_task::stop()
            }
        }
        ServiceBackend::Unsupported => Err(service::unsupported_backend().to_string()),
    }
}

fn systemd_lifecycle_args(action: &str, install_scope: ServiceScope) -> Vec<&'static str> {
    let mut args = if install_scope == ServiceScope::User {
        vec!["--user"]
    } else {
        vec![]
    };
    args.extend([
        if action == "start" {
            "enable"
        } else {
            "disable"
        },
        "--now",
        service::ids::SYSTEMD_UNIT,
    ]);
    args
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ServiceInspection {
    schema_version: u32,
    installed: bool,
    enabled: bool,
    running: bool,
    /// The configured launch identity, not the inspecting helper's executable.
    binary_path: Option<String>,
}

fn launchd_disabled(output: &str, label: &str) -> bool {
    output.lines().any(|line| {
        line.trim()
            .strip_prefix(&format!("\"{label}\" => "))
            .is_some_and(|value| {
                matches!(
                    value.trim_end_matches([',', ';']).trim(),
                    "true" | "disabled"
                )
            })
    })
}

fn inspect(install_scope: ServiceScope) -> Result<ServiceInspection, String> {
    let mut result = ServiceInspection {
        schema_version: 1,
        installed: false,
        enabled: false,
        running: false,
        binary_path: None,
    };
    match ServiceSpec::backend() {
        ServiceBackend::Launchd => {
            let plist = service::launchd_plist_path(&home()?);
            result.installed = plist.exists();
            if result.installed {
                result.binary_path = Some(
                    capture(
                        "/usr/bin/plutil",
                        &[
                            "-extract",
                            "ProgramArguments.0",
                            "raw",
                            "-o",
                            "-",
                            &plist.to_string_lossy(),
                        ],
                    )?
                    .trim()
                    .to_string(),
                );
                let domain = format!("gui/{}", unsafe_uid());
                let disabled = capture("launchctl", &["print-disabled", &domain])?;
                result.enabled = !launchd_disabled(&disabled, service::ids::LAUNCHD_LABEL);
                let target = format!("{domain}/{}", service::ids::LAUNCHD_LABEL);
                result.running = capture("launchctl", &["print", &target]).is_ok_and(|output| {
                    output.lines().any(|line| line.trim() == "state = running")
                });
            }
        }
        ServiceBackend::Systemd => {
            let unit = service::ids::SYSTEMD_UNIT;
            let mut args = if install_scope == ServiceScope::User {
                vec!["--user"]
            } else {
                vec![]
            };
            args.extend([
                "show",
                unit,
                "--property=LoadState,UnitFileState,ActiveState",
            ]);
            let output = capture_systemctl(&args)?;
            result.installed = output.lines().any(|line| line == "LoadState=loaded");
            result.enabled = output.lines().any(|line| line == "UnitFileState=enabled");
            result.running = output.lines().any(|line| line == "ActiveState=active");
        }
        ServiceBackend::WindowsTask => {
            windows_user_scope(install_scope)?;
            (result.installed, result.enabled, result.running) = crate::windows_task::inspect();
        }
        ServiceBackend::Unsupported => return Err(service::unsupported_backend().to_string()),
    }
    Ok(result)
}

fn status(install_scope: ServiceScope) -> Result<(), String> {
    match ServiceSpec::backend() {
        ServiceBackend::Systemd => {
            let unit = service::ids::SYSTEMD_UNIT;
            let out = match install_scope {
                ServiceScope::User => capture_systemctl(&["--user", "is-active", unit]),
                ServiceScope::System => capture_systemctl(&["is-active", unit]),
            };
            match out {
                Ok(s) => println!("opengeni-agent service: {}", s.trim()),
                Err(_) => println!("opengeni-agent service: not installed"),
            }
            Ok(())
        }
        ServiceBackend::Launchd => {
            let out = capture("launchctl", &["list", service::ids::LAUNCHD_LABEL]);
            match out {
                Ok(_) => println!("opengeni-agent LaunchAgent: loaded"),
                Err(_) => println!("opengeni-agent LaunchAgent: not loaded"),
            }
            Ok(())
        }
        ServiceBackend::WindowsTask => {
            windows_user_scope(install_scope)?;
            crate::windows_task::print_status();
            Ok(())
        }
        ServiceBackend::Unsupported => Err(service::unsupported_backend().to_string()),
    }
}

fn scope_label(s: ServiceScope) -> &'static str {
    match s {
        ServiceScope::User => "user",
        ServiceScope::System => "system",
    }
}

/// Whether systemd manages this host, as `sd_booted(3)` checks. Without it
/// every `systemctl` call fails.
fn systemd_booted() -> bool {
    Path::new("/run/systemd/system").is_dir()
}

/// The `systemctl` calls that stop the unit in `install_scope` and, once its
/// file is removed, forget it; none when systemd does not run this host.
fn systemd_teardown_args(
    install_scope: ServiceScope,
    booted: bool,
) -> Option<[Vec<&'static str>; 2]> {
    if !booted {
        return None;
    }
    let scoped = |args: &[&'static str]| {
        let mut all = if install_scope == ServiceScope::User {
            vec!["--user"]
        } else {
            vec![]
        };
        all.extend_from_slice(args);
        all
    };
    Some([
        scoped(&["disable", "--now", service::ids::SYSTEMD_UNIT]),
        scoped(&["daemon-reload"]),
    ])
}

/// Runs `systemctl` with args, mapping a non-zero exit to an error string.
fn systemctl(args: &[&str]) -> Result<(), String> {
    run_tool_path(&systemd_tool("systemctl"), args)
}

fn capture_systemctl(args: &[&str]) -> Result<String, String> {
    capture_path(&systemd_tool("systemctl"), args)
}

/// Resolves systemd's own tools ahead of PATH. Agent command execution should
/// preserve the user's PATH, but service lifecycle commands must not be hijacked
/// by an unrelated user shim with the same name.
fn systemd_tool(name: &str) -> PathBuf {
    resolve_systemd_tool(
        name,
        &[
            Path::new("/run/current-system/sw/bin"),
            Path::new("/usr/bin"),
            Path::new("/bin"),
        ],
    )
}

fn resolve_systemd_tool(name: &str, trusted_dirs: &[&Path]) -> PathBuf {
    trusted_dirs
        .iter()
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
        .unwrap_or_else(|| PathBuf::from(name))
}

/// Runs an external tool, erroring on a non-zero exit or a spawn failure.
fn run_tool(tool: &str, args: &[&str]) -> Result<(), String> {
    run_tool_path(Path::new(tool), args)
}

fn run_tool_path(tool: &Path, args: &[&str]) -> Result<(), String> {
    let status = Command::new(tool)
        .args(args)
        .status()
        .map_err(|e| format!("could not run {}: {e}", tool.display()))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("{} {args:?} exited with {status}", tool.display()))
    }
}

/// Runs an external tool and captures its stdout.
fn capture(tool: &str, args: &[&str]) -> Result<String, String> {
    capture_path(Path::new(tool), args)
}

fn capture_path(tool: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new(tool)
        .args(args)
        .stdin(opengeni_agent_platform::discarded_stdio())
        .output()
        .map_err(|e| format!("could not run {}: {e}", tool.display()))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(format!(
            "{} {args:?} exited with {}",
            tool.display(),
            out.status
        ))
    }
}

/// The current user's uid for the launchd `gui/<uid>` domain. On non-unix it is a
/// harmless placeholder (the Windows/other paths never use it). We avoid an FFI
/// `getuid` (the workspace forbids `unsafe`) by reading `$UID` / the `id -u` output;
/// the name keeps the historical call-sites unchanged.
fn unsafe_uid() -> String {
    if let Ok(uid) = std::env::var("UID") {
        if !uid.is_empty() {
            return uid;
        }
    }
    // Fall back to `id -u`.
    capture("id", &["-u"]).map_or_else(|_| "0".to_string(), |s| s.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli::ServiceScopeArgs;
    use std::fs;

    #[test]
    fn uninstall_leaves_systemctl_alone_where_systemd_does_not_run() {
        assert!(systemd_teardown_args(ServiceScope::User, false).is_none());
        assert!(systemd_teardown_args(ServiceScope::System, false).is_none());
        assert_eq!(
            systemd_teardown_args(ServiceScope::User, true),
            Some([
                vec!["--user", "disable", "--now", "opengeni-agent.service"],
                vec!["--user", "daemon-reload"],
            ])
        );
        assert_eq!(
            systemd_teardown_args(ServiceScope::System, true),
            Some([
                vec!["disable", "--now", "opengeni-agent.service"],
                vec!["daemon-reload"],
            ])
        );
    }

    #[test]
    fn explicit_pause_and_resume_persist_without_replacing_systemd_definition() {
        assert_eq!(
            systemd_lifecycle_args("stop", ServiceScope::User),
            ["--user", "disable", "--now", "opengeni-agent.service"]
        );
        assert_eq!(
            systemd_lifecycle_args("start", ServiceScope::System),
            ["enable", "--now", "opengeni-agent.service"]
        );
    }

    #[test]
    fn launchd_pause_inspection_matches_only_the_exact_service_override() {
        let label = service::ids::LAUNCHD_LABEL;
        assert!(launchd_disabled(
            &format!("disabled services = {{\n  \"{label}\" => true\n}}"),
            label
        ));
        assert!(!launchd_disabled(&format!("\"{label}\" => false"), label));
        assert!(launchd_disabled(&format!("\"{label}\" => disabled"), label));
        assert!(!launchd_disabled(&format!("\"{label}\" => enabled"), label));
        assert!(!launchd_disabled(
            &format!("\"{label}.other\" => true"),
            label
        ));
        assert!(!launchd_disabled("disabled services = {}", label));
    }

    #[test]
    fn service_inspection_is_versioned_and_keeps_paused_distinct_from_missing() {
        let value = serde_json::to_value(ServiceInspection {
            schema_version: 1,
            installed: true,
            enabled: false,
            running: false,
            binary_path: Some("/Applications/Agent.app/Contents/MacOS/agent".into()),
        })
        .unwrap();
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["installed"], true);
        assert_eq!(value["enabled"], false);
        assert_eq!(value["running"], false);
        assert!(value["binaryPath"].as_str().unwrap().contains("Agent.app"));
    }

    #[test]
    fn scope_maps_system_flag() {
        assert_eq!(
            scope(&ServiceScopeArgs { system: true }),
            ServiceScope::System
        );
        assert_eq!(
            scope(&ServiceScopeArgs { system: false }),
            ServiceScope::User
        );
    }

    #[test]
    fn scope_label_is_human_readable() {
        assert_eq!(scope_label(ServiceScope::User), "user");
        assert_eq!(scope_label(ServiceScope::System), "system");
    }

    #[test]
    fn systemd_system_scope_path_does_not_require_a_home_directory() {
        assert_eq!(
            systemd_unit_path_for_scope(ServiceScope::System).unwrap(),
            PathBuf::from("/etc/systemd/system/opengeni-agent.service")
        );
    }

    #[test]
    fn restart_reads_existing_launchd_environment_without_importing_shell_values() {
        let env = parse_launchd_environment(
            br#"{"EnvironmentVariables":{"PATH":"/opt/tools/bin:/usr/bin","LANG":"en_US.UTF-8"}}"#,
        )
        .unwrap();
        assert_eq!(env.get("PATH").unwrap(), "/opt/tools/bin:/usr/bin");
        assert_eq!(env.get("LANG").unwrap(), "en_US.UTF-8");
        assert!(parse_launchd_environment(b"{}").unwrap().is_empty());
        assert!(parse_launchd_environment(br#"{"EnvironmentVariables":{"PATH":5}}"#).is_err());
        assert!(parse_launchd_environment(b"invalid").is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn launchd_environment_reads_xml_and_binary_plists() {
        let dir = tempfile::tempdir().unwrap();
        let path = service::launchd_plist_path(dir.path());
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let environment = std::collections::BTreeMap::from([
            ("PATH".to_string(), "/opt/tools/bin:/usr/bin".to_string()),
            ("LANG".to_string(), "en_US.UTF-8".to_string()),
        ]);
        let spec = ServiceSpec {
            binary_path: PathBuf::from(
                "/Applications/OpenGeni Agent.app/Contents/MacOS/opengeni-agent",
            ),
            args: vec!["run".into()],
            scope: ServiceScope::User,
            environment_path: None,
        };
        let body = service::render_launchd_plist_with_environment(
            &spec,
            Path::new("/Users/runner"),
            &environment,
        )
        .unwrap();
        std::fs::write(&path, body).unwrap();
        for format in ["xml1", "binary1"] {
            assert!(Command::new("/usr/bin/plutil")
                .args(["-convert", format])
                .arg(&path)
                .status()
                .unwrap()
                .success());
            let parsed = launchd_environment(&path).unwrap();
            for (key, value) in &environment {
                assert_eq!(parsed.get(key), Some(value));
            }
            let rendered = launchd_definition(&spec, dir.path()).unwrap();
            assert!(rendered.contains("/opt/tools/bin:/usr/bin"));
            assert!(rendered.contains("en_US.UTF-8"));
        }
    }

    #[test]
    fn launchd_restart_reloads_the_definition_instead_of_kickstarting_the_cached_job() {
        for (loaded_program_matches, restart, definition_changed, expected) in [
            (Some(true), true, false, LaunchdInstallAction::Reload),
            (Some(true), false, false, LaunchdInstallAction::KeepLoaded),
            (None, false, false, LaunchdInstallAction::Bootstrap),
            (Some(true), false, true, LaunchdInstallAction::Reload),
            (Some(false), false, false, LaunchdInstallAction::Reload),
        ] {
            assert_eq!(
                launchd_install_action(loaded_program_matches, restart, definition_changed),
                expected
            );
        }
    }

    #[test]
    fn launchd_loaded_program_match_is_exact_and_space_safe() {
        let expected = Path::new("/Applications/OpenGeni Agent/opengeni-agent");
        assert!(launchd_loaded_program_matches(
            "gui/501/ai.opengeni.agent = {\n\tprogram = /Applications/OpenGeni Agent/opengeni-agent\n}\n",
            expected,
        ));
        assert!(!launchd_loaded_program_matches(
            "gui/501/ai.opengeni.agent = {\n\tprogram = /tmp/old/opengeni-agent\n}\n",
            expected,
        ));
    }

    #[test]
    fn launchd_retry_reloads_a_stale_cwd_even_when_disk_plist_is_unchanged() {
        let binary = Path::new("/Applications/OpenGeni Agent/opengeni-agent");
        let home = Path::new("/Users/Runner & Co");
        let program = format!("program = {}\n", binary.display());
        for cwd in [
            None,
            Some("/"),
            Some("/Users/username"),
            Some("/Users/Runner & Co-extra"),
        ] {
            let definition = cwd.map_or_else(
                || program.clone(),
                |cwd| format!("{program}working directory = {cwd}\n"),
            );
            let matches = launchd_loaded_configuration_matches(&definition, binary, home);
            assert!(!matches);
            assert_eq!(
                launchd_install_action(Some(matches), false, false),
                LaunchdInstallAction::Reload
            );
        }
        let current = format!("{program}\tworking directory = /Users/Runner & Co\n");
        assert!(launchd_loaded_configuration_matches(&current, binary, home));
        assert_eq!(
            launchd_install_action(Some(true), false, false),
            LaunchdInstallAction::KeepLoaded
        );
        assert!(!launchd_loaded_configuration_matches(
            &current,
            Path::new("/tmp/old-agent"),
            home
        ));
    }

    #[test]
    fn launchd_activation_does_not_accept_a_matching_program_with_a_stale_cwd() {
        let binary = Path::new("/Applications/OpenGeni Agent/opengeni-agent");
        let program = format!("program = {}\n", binary.display());
        let mut replies = std::collections::VecDeque::from([
            Some(format!("{program}working directory = /\n")),
            Some(format!("{program}working directory = /Users/runner\n")),
        ]);
        activate_launchd_definition_with_capture(
            "gui/501",
            "gui/501/ai.opengeni.agent",
            Path::new("/tmp/agent.plist"),
            binary,
            Path::new("/Users/runner"),
            false,
            |args| {
                assert_eq!(args[0], "print");
                Ok(replies.pop_front().expect("bounded launchd calls"))
            },
        )
        .expect("confirm the directory before accepting the replacement");
        assert!(replies.is_empty());
    }

    #[test]
    fn launchd_restart_waits_for_retirement_even_when_the_program_path_matches() {
        let binary = Path::new("/Applications/OpenGeni Agent/opengeni-agent");
        let definition = format!(
            "program = {}\nworking directory = /Users/runner\n",
            binary.display()
        );
        let mut replies = std::collections::VecDeque::from([
            ("print", Ok(Some(definition.clone()))),
            ("print", Err("transient launchd IPC failure".to_string())),
            ("print", Ok(Some(definition.clone()))),
            ("print", Ok(None)),
            ("bootstrap", Ok(Some(String::new()))),
            ("print", Ok(Some(definition))),
        ]);
        activate_launchd_definition_with_capture(
            "gui/501",
            "gui/501/ai.opengeni.agent",
            Path::new("/tmp/agent.plist"),
            binary,
            Path::new("/Users/runner"),
            true,
            |args| {
                let (command, reply) = replies.pop_front().expect("bounded launchd calls");
                assert_eq!(args[0], command);
                reply
            },
        )
        .expect("start replacement after old job disappears");
        assert!(
            replies.is_empty(),
            "must not accept the retiring definition"
        );
    }

    #[test]
    fn launchd_activation_recovers_a_lost_bootstrap_reply_without_repeating_it() {
        let binary = Path::new("/Applications/OpenGeni Agent/opengeni-agent");
        let mut replies = std::collections::VecDeque::from([
            ("print", Ok(None)),
            ("bootstrap", Err("reply lost".to_string())),
            (
                "print",
                Ok(Some(format!(
                    "program = {}\nworking directory = /Users/runner\n",
                    binary.display()
                ))),
            ),
        ]);
        activate_launchd_definition_with_capture(
            "gui/501",
            "gui/501/ai.opengeni.agent",
            Path::new("/tmp/agent.plist"),
            binary,
            Path::new("/Users/runner"),
            false,
            |args| {
                let (command, reply) = replies.pop_front().expect("no duplicate bootstrap");
                assert_eq!(args[0], command);
                reply
            },
        )
        .expect("confirm the replacement after an uncertain bootstrap reply");
        assert!(replies.is_empty());
    }

    #[test]
    fn the_running_service_pid_is_read_from_its_manager() {
        assert_eq!(systemd_main_pid("MainPID=4242\n"), Some(4242));
        // systemd reports 0 for a stopped unit.
        assert_eq!(systemd_main_pid("MainPID=0\n"), None);
        assert_eq!(systemd_main_pid(""), None);
        assert_eq!(
            launchd_pid("gui/501/ai.opengeni.agent = {\n\tstate = running\n\tpid = 917\n}"),
            Some(917)
        );
        assert_eq!(
            launchd_pid("gui/501/ai.opengeni.agent = {\n\tstate = not running\n}"),
            None
        );
    }

    #[test]
    fn launchd_enable_target_uses_the_full_service_domain() {
        let target = format!("gui/501/{}", service::ids::LAUNCHD_LABEL);
        assert_eq!(
            launchd_enable_args(&target),
            ["enable", "gui/501/ai.opengeni.agent"]
        );
    }

    #[test]
    fn launchctl_service_absence_excludes_probe_failures_and_missing_domains() {
        let target = "gui/501/ai.opengeni.agent";
        let absent = "Bad request.\nCould not find service \"ai.opengeni.agent\" in domain for user gui: 501";
        assert!(launchctl_service_is_absent(Some(113), absent, target));
        for (code, message) in [
            (None, absent),
            (Some(1), absent),
            (Some(113), "Could not find domain for user gui: 501"),
            (Some(113), "Could not find service \"another.agent\""),
            (Some(5), "Input/output error"),
        ] {
            assert!(!launchctl_service_is_absent(code, message, target));
        }
    }

    #[test]
    fn systemd_tool_prefers_the_os_binary_over_path_fallback() {
        let temp = tempfile::tempdir().expect("temp dir");
        let first = temp.path().join("nix-system");
        let second = temp.path().join("usr-bin");
        fs::create_dir_all(&first).expect("first trusted dir");
        fs::create_dir_all(&second).expect("second trusted dir");
        fs::write(second.join("systemctl"), b"real systemctl").expect("trusted tool");

        assert_eq!(
            resolve_systemd_tool("systemctl", &[&first, &second]),
            second.join("systemctl")
        );
    }

    #[test]
    fn systemd_tool_uses_path_only_when_the_os_has_no_binary() {
        let temp = tempfile::tempdir().expect("temp dir");

        assert_eq!(
            resolve_systemd_tool("systemctl", &[temp.path()]),
            PathBuf::from("systemctl")
        );
    }

    #[test]
    fn systemd_version_parser_is_strict_and_suffix_tolerant() {
        assert_eq!(
            parse_systemd_version("systemd 254 (254.5-1)\n+PAM"),
            Some(254)
        );
        assert_eq!(parse_systemd_version("systemd 255\n"), Some(255));
        assert_eq!(parse_systemd_version("not-systemd 254\n"), None);
        assert_eq!(parse_systemd_version("systemd unknown\n"), None);
    }

    #[test]
    fn live_systemd_exec_start_requires_exact_binary_and_run_argv() {
        let binary = Path::new("/home/u/.local/bin/opengeni-agent");
        assert!(systemd_exec_start_matches(
            "{ path=/home/u/.local/bin/opengeni-agent ; argv[]=/home/u/.local/bin/opengeni-agent run ; ignore_errors=no ; }\n",
            binary,
        ));
        assert!(!systemd_exec_start_matches(
            "{ path=/home/u/.local/bin/opengeni-agent ; argv[]=/home/u/.local/bin/opengeni-agent run --extra ; ignore_errors=no ; }\n",
            binary,
        ));
        assert!(!systemd_exec_start_matches(
            "{ path=/tmp/opengeni-agent ; argv[]=/tmp/opengeni-agent run ; ignore_errors=no ; }\n",
            binary,
        ));
        let spaced = Path::new("/opt/Open Geni/opengeni-agent");
        assert!(systemd_exec_start_matches(
            "{ path=/opt/Open\\x20Geni/opengeni-agent ; argv[]=/opt/Open\\x20Geni/opengeni-agent\\srun ; ignore_errors=no ; }\n",
            spaced,
        ));
        assert!(!systemd_exec_start_matches(
            "{ path=/opt/Open\\x2Geni/opengeni-agent ; argv[]=/opt/Open\\x20Geni/opengeni-agent\\srun ; ignore_errors=no ; }\n",
            spaced,
        ));
        assert!(!systemd_exec_start_matches(
            "{ path=/home/u/.local/bin/opengeni-agent ; argv[]=/home/u/.local/bin/opengeni-agent run ; ignore_errors=no ; } ; { path=/tmp/other ; argv[]=/tmp/other ; ignore_errors=no ; }\n",
            binary,
        ));
    }

    #[test]
    fn systemd_cgroup_migration_accepts_only_root_or_single_supervisor_leaf() {
        assert_eq!(
            managed_systemd_cgroup(
                "/user.slice/user-1000.slice/user@1000.service/app.slice/opengeni-agent.service"
            ),
            Some(ManagedSystemdCgroup::ServiceRoot)
        );
        assert_eq!(
            managed_systemd_cgroup(
                "/user.slice/user-1000.slice/user@1000.service/app.slice/opengeni-agent.service/supervisor"
            ),
            Some(ManagedSystemdCgroup::Supervisor)
        );
        assert_eq!(
            managed_systemd_cgroup(
                "/user.slice/user-1000.slice/user@1000.service/app.slice/opengeni-agent.service/supervisor/nested"
            ),
            None
        );
        assert_eq!(managed_systemd_cgroup("/system.slice/custom.service"), None);
    }

    #[test]
    fn systemd_fragment_path_comparison_decodes_manager_escaping_only() {
        assert!(systemd_show_path_matches(
            "/opt/Open\\x20Geni/opengeni-agent.service\n",
            Path::new("/opt/Open Geni/opengeni-agent.service")
        ));
        assert!(!systemd_show_path_matches(
            "/opt/Open\\qGeni/opengeni-agent.service\n",
            Path::new("/opt/Open Geni/opengeni-agent.service")
        ));
    }

    #[test]
    fn only_exact_generated_systemd_definitions_are_owned() {
        let spec = ServiceSpec {
            binary_path: PathBuf::from("/home/u/.local/bin/opengeni-agent"),
            args: vec!["run".to_string()],
            scope: ServiceScope::User,
            environment_path: Some("/usr/bin:/bin".to_string()),
        };
        let current = service::render_systemd_unit(&spec);
        for version in [None, Some(249), Some(SYSTEMD_DELEGATE_SUBGROUP_MIN_VERSION)] {
            // Installation and ownership-checked migration use this same selector.
            let generated = render_systemd_for_version(&spec, version);
            assert!(generated.contains("KillMode=mixed\n"));
            assert!(generated.contains("TimeoutStopSec=90\n"));
            let modern = version.is_some_and(|v| v >= SYSTEMD_DELEGATE_SUBGROUP_MIN_VERSION);
            assert_eq!(generated.contains("DelegateSubgroup=supervisor\n"), modern);
            assert_eq!(
                managed_systemd_definition(&generated, &spec),
                if modern {
                    ManagedSystemdDefinition::CurrentOwned
                } else {
                    ManagedSystemdDefinition::CompatibleOwned
                }
            );
        }
        assert_eq!(
            managed_systemd_definition(&current, &spec),
            ManagedSystemdDefinition::CurrentOwned
        );

        let custom = current.replace("MemoryMax=infinity", "MemoryMax=8G");
        assert_eq!(
            managed_systemd_definition(&custom, &spec),
            ManagedSystemdDefinition::Unowned
        );
        let forged_marker = format!("# X-OpenGeni-Managed-Service=v2\n{custom}");
        assert_eq!(
            managed_systemd_definition(&forged_marker, &spec),
            ManagedSystemdDefinition::Unowned,
            "a marker alone must never adopt a custom unit"
        );
    }

    #[test]
    fn an_unchanged_earlier_unit_is_refreshed_to_keep_restarting_the_agent() {
        // Units released up to 0.1.150 let systemd stop restarting the agent
        // after five starts in a minute. Upgrading replaces exactly those
        // generated units with the current one of the same cgroup shape.
        let spec = ServiceSpec {
            binary_path: PathBuf::from("/home/u/.local/bin/opengeni-agent"),
            args: vec!["run".into()],
            scope: ServiceScope::User,
            environment_path: Some("/usr/bin:/bin".into()),
        };
        for (previous, expected, replacement) in [
            (
                service::render_previous_systemd_unit(&spec),
                ManagedSystemdDefinition::PreviousCurrentOwned,
                service::render_systemd_unit(&spec),
            ),
            (
                service::render_previous_systemd_unit_without_supervisor_subgroup(&spec),
                ManagedSystemdDefinition::PreviousCompatibleOwned,
                service::render_systemd_unit_without_supervisor_subgroup(&spec),
            ),
        ] {
            assert!(previous.contains("\nStartLimitBurst=5\n"));
            for existing in [
                previous.clone(),
                previous.replace(
                    "\nDescription=Opengeni self-hosted agent\n",
                    "\nDescription=OpenGeni self-hosted agent\n",
                ),
            ] {
                let definition = managed_systemd_definition(&existing, &spec);
                assert_eq!(definition, expected);
                let refreshed = refreshed_systemd_definition(definition, &spec)
                    .expect("an unchanged earlier unit is refreshed");
                assert_eq!(refreshed, replacement);
                assert!(refreshed.contains("\nStartLimitIntervalSec=0\n"));
                assert!(!refreshed.contains("StartLimitBurst="));
            }
            // An operator's edit to an earlier unit is never replaced.
            let edited = previous.replace("RestartSec=5", "RestartSec=1");
            assert_eq!(
                managed_systemd_definition(&edited, &spec),
                ManagedSystemdDefinition::Unowned
            );
            assert_eq!(
                refreshed_systemd_definition(ManagedSystemdDefinition::Unowned, &spec),
                None
            );
        }
        for current in [
            ManagedSystemdDefinition::CurrentOwned,
            ManagedSystemdDefinition::CompatibleOwned,
        ] {
            assert_eq!(refreshed_systemd_definition(current, &spec), None);
        }
    }

    #[test]
    fn a_refreshed_unit_replaces_the_file_whole_and_leaves_nothing_staged() {
        let dir = tempfile::tempdir().expect("temp dir");
        let unit = dir.path().join(service::ids::SYSTEMD_UNIT);
        std::fs::write(&unit, "[Unit]\nStartLimitBurst=5\n").expect("seed unit");
        replace_unit_file(&unit, "[Unit]\nStartLimitIntervalSec=0\n").expect("replace");
        assert_eq!(
            std::fs::read_to_string(&unit).expect("read unit"),
            "[Unit]\nStartLimitIntervalSec=0\n"
        );
        let names: Vec<_> = std::fs::read_dir(dir.path())
            .expect("list")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        assert_eq!(
            names,
            vec![std::ffi::OsString::from(service::ids::SYSTEMD_UNIT)]
        );

        // A unit that cannot be replaced is reported and leaves no staged file.
        let blocked = dir.path().join("blocked");
        std::fs::create_dir(&blocked).expect("dir in the unit's place");
        std::fs::write(blocked.join("keep"), "").expect("non-empty dir");
        assert!(replace_unit_file(&blocked, "[Unit]\n").is_err());
        assert!(!dir.path().join(".blocked.opengeni-update").exists());
        assert!(blocked.join("keep").exists());
    }

    #[test]
    fn generated_systemd_units_before_branding_change_remain_owned() {
        let spec = ServiceSpec {
            binary_path: PathBuf::from("/home/u/.local/bin/opengeni-agent"),
            args: vec!["run".into()],
            scope: ServiceScope::User,
            environment_path: Some("/usr/bin:/bin".into()),
        };
        for (generated, expected) in [
            (
                service::render_systemd_unit(&spec),
                ManagedSystemdDefinition::CurrentOwned,
            ),
            (
                service::render_systemd_unit_without_supervisor_subgroup(&spec),
                ManagedSystemdDefinition::CompatibleOwned,
            ),
        ] {
            let previous = generated.replace(
                "\nDescription=Opengeni self-hosted agent\n",
                "\nDescription=OpenGeni self-hosted agent\n",
            );
            assert_ne!(previous, generated);
            assert_eq!(managed_systemd_definition(&previous, &spec), expected);
            for custom in [
                previous.replace("MemoryMax=infinity", "MemoryMax=8G"),
                previous.replace("TimeoutStopSec=", "TimeoutStopSec=1"),
                previous.replace("Description=OpenGeni", "Description=Custom"),
                previous.replace("ExecStart=", "ExecStart=/other "),
            ] {
                assert_eq!(
                    managed_systemd_definition(&custom, &spec),
                    ManagedSystemdDefinition::Unowned
                );
            }
        }
    }
}
