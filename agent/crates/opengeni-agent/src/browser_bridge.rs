//! Local Chrome-extension bridge for attached, already-running browser profiles.
//!
//! Chrome starts one Native Messaging host process per extension connection. The
//! host is deliberately only a bounded stdio↔loopback proxy; this long-running
//! agent process owns authentication, profile/tab inventory, connection fencing,
//! and eventually command routing. A browser profile is a live endpoint, never a
//! reusable [`BrowserIdentity`](https://docs.opengeni.ai/) state snapshot.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, VecDeque},
    io::Write as _,
    net::Shutdown,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    time::{Duration, Instant, SystemTime},
};

use crate::uploads::update_drain::{UpdateDrain, WorkReservation};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use opengeni_agent_proto::v1;
use rand::{rngs::OsRng, RngCore as _};
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _},
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot, watch},
    task::JoinHandle,
};
use tracing::{debug, info, warn};

const BRIDGE_PROTOCOL_VERSION: u32 = 1;
const AUTHORITY_FILE: &str = "browser-bridge-authority.json";
const NATIVE_HOST_NAME: &str = "ai.opengeni.browser";
const EXTENSION_ID: &str = "imdmcebcclhibdfolbokjbiibpcnpbel";
const STORE_EXTENSION_ID: &str = "phpmmcbeelfkcinjfbbggegjdcdmnnch";
/// Comma-separated IDs of a product's own Chrome extensions (its branded build
/// of the attached-browser extension), set by the desktop app or installer
/// that registers this agent. Chrome lets them reach the agent too.
pub const EXTENSION_IDS_ENV: &str = "OPENGENI_AGENT_BROWSER_EXTENSION_IDS";
// Chrome Native Messaging is intentionally asymmetric: browser -> host may be
// 64 MiB, while host -> browser is limited to 1 MiB. CDP screenshots travel in
// browser -> host responses, so flattening both directions to 1 MiB breaks
// otherwise-valid observations.
const MAX_COMMAND_MESSAGE_BYTES: usize = 1024 * 1024;
const MAX_RESPONSE_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
const MAX_AUTH_MESSAGE_BYTES: usize = 4 * 1024;
const MAX_ATTACHED_PROFILES: usize = 1_000;
const MAX_TABS_PER_PROFILE: usize = 100_000;
const MAX_PENDING_COMMANDS: usize = 4_096;
/// Tabs whose debugger holders are tracked at once; more are relayed as
/// before, without holders.
const MAX_DEBUGGER_HOLDER_TABS: usize = 4_096;
const MAX_DEBUGGER_HOLDER_BYTES: usize = 128;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(120);
/// How long past the caller's timeout an unanswered command still counts as
/// work the extension is doing.
const LATE_RESULT_GRACE: Duration = Duration::from_secs(10 * 60);
/// Ended extension connections a bridge remembers and reports.
const MAX_RECORDED_CONNECTION_ENDS: usize = 32;
const MAX_CONNECTION_END_DETAIL_BYTES: usize = 512;
/// Chrome-supplied page metadata is bounded rather than trusted to fit.
const MAX_TAB_TITLE_BYTES: usize = 8_192;
const MAX_TAB_URL_BYTES: usize = 65_536;
const TAB_URL_TOO_LONG: &str = "This tab's address is too long for Opengeni to control";

/// Reading buffered debugger events changes nothing in the browser. Every live
/// attached connection polls continuously, so treating a poll as accepted work
/// would keep a self-update waiting for as long as any connection exists, and
/// refusing one during an idle probe would break every event stream.
fn is_passive_request(payload: &serde_json::Value) -> bool {
    payload.get("type").and_then(serde_json::Value::as_str) == Some("debugger.poll")
}

/// Failures at the trusted local browser-bridge boundary.
#[derive(Debug, thiserror::Error)]
pub enum BrowserBridgeError {
    /// Local IO failed.
    #[error("browser bridge io error: {0}")]
    Io(#[from] std::io::Error),
    /// Authority JSON could not be encoded or decoded.
    #[error("browser bridge authority is invalid: {0}")]
    Authority(#[from] serde_json::Error),
    /// A native/extension message violated the bounded protocol.
    #[error("browser bridge protocol error: {0}")]
    Protocol(String),
    /// The bridge server task ended unexpectedly.
    #[error("browser bridge task failed: {0}")]
    Task(#[from] tokio::task::JoinError),
    /// The requested live browser profile is not connected.
    #[error("attached browser is unavailable")]
    Unavailable,
    /// The profile reconnected after the caller resolved its transport fence.
    #[error("attached browser connection changed")]
    Fenced,
    /// The extension did not settle a bounded command in time.
    #[error("attached browser command timed out")]
    Timeout,
    /// The process has fenced new work for a verified self-update.
    #[error("attached browser work is draining for update")]
    Draining,
    /// The app package the agent ships in keeps the browser from seeing or
    /// starting it; the message names what the package must declare.
    #[error("browser bridge registration: {0}")]
    #[cfg_attr(not(windows), allow(dead_code))]
    Package(String),
}

/// Chrome passes the calling extension's origin as argv[1]. Native Messaging
/// manifests cannot append a subcommand, so the agent recognizes an extension
/// origin before ordinary CLI parsing. Which extensions may start the host is
/// decided by Chrome from the manifest's `allowed_origins`, which the agent
/// writes, so any well-formed extension origin is a host invocation here.
#[must_use]
pub fn is_native_host_invocation() -> bool {
    std::env::args()
        .nth(1)
        .is_some_and(|origin| is_extension_origin(&origin))
}

fn is_extension_origin(origin: &str) -> bool {
    origin
        .strip_prefix("chrome-extension://")
        .and_then(|rest| rest.strip_suffix('/'))
        .is_some_and(is_extension_id)
}

/// Chrome extension IDs are 32 letters from `a` to `p`.
fn is_extension_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|byte| (b'a'..=b'p').contains(&byte))
}

/// The extension IDs named in [`EXTENSION_IDS_ENV`]. Malformed entries are
/// logged and skipped, so a typo cannot widen the manifest to something Chrome
/// rejects as a whole.
#[must_use]
pub fn extension_ids_from_env() -> Vec<String> {
    std::env::var(EXTENSION_IDS_ENV)
        .map(|value| parse_extension_ids(&value))
        .unwrap_or_default()
}

fn parse_extension_ids(value: &str) -> Vec<String> {
    let mut ids = Vec::new();
    for id in value.split(',').map(str::trim).filter(|id| !id.is_empty()) {
        if !is_extension_id(id) {
            warn!(id, "ignoring a malformed Chrome extension ID");
        } else if !ids.iter().any(|known| known == id) {
            ids.push(id.to_string());
        }
    }
    ids
}

struct NativeHostRegistration {
    name: String,
    origins: Vec<String>,
}

/// Each branded extension gets a separate browser registration (rather than
/// taking the shared name from an existing standalone installation).
fn native_hosts(ids: &[String], standalone_service: bool) -> Vec<NativeHostRegistration> {
    let mut hosts: Vec<NativeHostRegistration> = Vec::new();
    for id in ids.iter().filter(|id| {
        is_extension_id(id) && id.as_str() != EXTENSION_ID && id.as_str() != STORE_EXTENSION_ID
    }) {
        let name = format!("{NATIVE_HOST_NAME}.{id}");
        if !hosts.iter().any(|host| host.name == name) {
            hosts.push(NativeHostRegistration {
                name,
                origins: vec![format!("chrome-extension://{id}/")],
            });
        }
    }
    if standalone_service || hosts.is_empty() {
        hosts.push(NativeHostRegistration {
            name: NATIVE_HOST_NAME.to_owned(),
            origins: vec![
                extension_origin(),
                format!("chrome-extension://{STORE_EXTENSION_ID}/"),
            ],
        });
    }
    hosts
}

fn extension_origin() -> String {
    format!("chrome-extension://{EXTENSION_ID}/")
}

/// Run the Chrome-spawned Native Messaging host. It owns no browser or cloud
/// authority: after reading the owner-only local authority file it authenticates
/// to the already-running agent and copies bounded native-message frames.
///
/// Chrome discards a host's stderr, so when the host cannot reach the agent it
/// first tells the extension why in one `unavailable` frame on stdout. The
/// extension shows that to the person instead of a bare disconnect.
pub fn run_native_host(
    config_dir: Result<PathBuf, BrowserBridgeError>,
) -> Result<(), BrowserBridgeError> {
    let mut browser_output = std::io::stdout().lock();
    let connected = config_dir
        .map_err(|error| (AgentUnavailableReason::AgentError, error))
        .and_then(|config_dir| connect_native_host(&config_dir));
    match connected {
        Ok(socket) => relay_native_host(socket, std::io::stdin(), browser_output),
        Err((reason, error)) => {
            write_agent_unavailable_sync(&mut browser_output, reason, &error.to_string());
            Err(error)
        }
    }
}

/// Use the installer's binding before consulting the browser's environment.
/// A standalone or older registration with no binding keeps the old lookup.
pub fn native_host_config_dir() -> Result<PathBuf, BrowserBridgeError> {
    if let Some(home) = native_host_home() {
        let binary = crate::update::installed_executable().map_err(BrowserBridgeError::Protocol)?;
        if let Some(config_dir) = read_native_host_config(binary, &home)? {
            return Ok(config_dir);
        }
    }
    crate::config::config_dir().map_err(|error| BrowserBridgeError::Protocol(error.to_string()))
}

pub fn native_host_home() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
        // Chrome passes on the environment of whatever started it, which can
        // be a cleared one; the installer's binding lives in the account home.
        .or_else(crate::config::account_home)
}

/// Opens the authenticated agent connection for this host, or says which
/// [`AgentUnavailableReason`] keeps it from doing so.
fn connect_native_host(
    config_dir: &Path,
) -> Result<std::net::TcpStream, (AgentUnavailableReason, BrowserBridgeError)> {
    use AgentUnavailableReason::{AgentError, AgentNotRunning, AgentOutdated};
    // The running agent writes this file when it starts its bridge.
    let authority = match read_authority(&authority_path(config_dir)) {
        Ok(authority) => authority,
        Err(BrowserBridgeError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err((AgentNotRunning, error.into()));
        }
        Err(error) => return Err((AgentError, error)),
    };
    if authority.protocol_version != BRIDGE_PROTOCOL_VERSION {
        // This host is the agent's installed program. A running agent with an
        // older bridge is a previous version that has not restarted yet.
        let reason = if authority.protocol_version < BRIDGE_PROTOCOL_VERSION {
            AgentOutdated
        } else {
            AgentError
        };
        return Err((
            reason,
            BrowserBridgeError::Protocol(
                "the running agent and its installed program use different browser bridge versions; restart the agent"
                    .to_string(),
            ),
        ));
    }
    let mut socket = std::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, authority.port))
        .map_err(|error| {
            // A file left behind by an agent that exited without removing it.
            let reason = if error.kind() == std::io::ErrorKind::ConnectionRefused {
                AgentNotRunning
            } else {
                AgentError
            };
            (reason, error.into())
        })?;
    authenticate_native_host(&mut socket, &authority.token).map_err(|error| (AgentError, error))?;
    Ok(socket)
}

fn authenticate_native_host(
    socket: &mut std::net::TcpStream,
    token: &str,
) -> Result<(), BrowserBridgeError> {
    socket.set_nodelay(true)?;
    let authentication = serde_json::to_vec(&serde_json::json!({
        "type": "authenticate",
        "protocolVersion": BRIDGE_PROTOCOL_VERSION,
        "role": "extension",
        "token": token,
    }))?;
    write_native_frame_sync_bounded(socket, &authentication, MAX_AUTH_MESSAGE_BYTES)
}

/// Copy frames between Chrome (`browser_input`/`browser_output`) and the
/// authenticated agent socket until either side ends.
fn relay_native_host<I, O>(
    mut socket: std::net::TcpStream,
    mut browser_input: I,
    mut browser_output: O,
) -> Result<(), BrowserBridgeError>
where
    I: std::io::Read + Send + 'static,
    O: std::io::Write,
{
    // Keep the agent -> Chrome direction on the main thread. If the agent
    // rejects a hello or shuts down, EOF now terminates this disposable native
    // host immediately instead of leaving it blocked forever on Chrome stdin.
    // Conversely, Chrome EOF shuts down the socket write half, which makes the
    // agent close its read half and releases the main loop below.
    // Before closing, the host tells the agent why in one final frame, so the
    // agent can tell a browser-side close from a host that simply vanished.
    let agent_writer = Arc::new(Mutex::new(socket.try_clone()?));
    let browser_writer = Arc::clone(&agent_writer);
    let _browser_input = std::thread::spawn(move || {
        let closing = loop {
            let message = match read_native_frame_sync_bounded(
                &mut browser_input,
                MAX_RESPONSE_MESSAGE_BYTES,
            ) {
                Ok(Some(message)) => message,
                Ok(None) => break Some((NativeHostClosingReason::ClosedPort, None)),
                Err(error) => {
                    break Some((
                        NativeHostClosingReason::MessageInvalid,
                        Some(error.to_string()),
                    ))
                }
            };
            let mut writer = browser_writer.lock().expect("native host agent writer");
            if write_native_frame_sync_bounded(&mut *writer, &message, MAX_RESPONSE_MESSAGE_BYTES)
                .is_err()
            {
                // The agent side is gone; nobody is left to tell.
                break None;
            }
        };
        let mut writer = browser_writer.lock().expect("native host agent writer");
        if let Some((reason, detail)) = closing {
            send_native_host_closing(&mut writer, reason, detail.as_deref());
        }
        let _ = writer.shutdown(Shutdown::Write);
    });

    let mut answered = false;
    let ended = loop {
        let message = match read_native_frame_sync_bounded(&mut socket, MAX_COMMAND_MESSAGE_BYTES) {
            Ok(Some(message)) => message,
            Ok(None) => break Ok(()),
            Err(error) => break Err(error),
        };
        answered = true;
        if let Err(error) = write_native_frame_sync_bounded(
            &mut browser_output,
            &message,
            MAX_COMMAND_MESSAGE_BYTES,
        ) {
            let mut writer = agent_writer.lock().expect("native host agent writer");
            send_native_host_closing(
                &mut writer,
                NativeHostClosingReason::OutputFailed,
                Some(&error.to_string()),
            );
            let _ = writer.shutdown(Shutdown::Write);
            return Err(error);
        }
    };
    if !answered {
        // The agent explains every hello it refuses. Closing without a word
        // means it stopped, or did not accept this host's authentication.
        let detail = match &ended {
            Ok(()) => "the agent closed the browser connection without answering".to_string(),
            Err(error) => format!("the agent connection failed before answering: {error}"),
        };
        write_agent_unavailable_sync(
            &mut browser_output,
            AgentUnavailableReason::AgentError,
            &detail,
        );
    }
    ended
}

/// Why this computer's agent cannot take an extension connection. The agent
/// side sends it in one `unavailable` frame before closing, so the extension
/// can tell the person which side to start or update.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum AgentUnavailableReason {
    /// No agent is running for this user.
    AgentNotRunning,
    /// The running agent is older than the extension (or than its own
    /// installed program, until it restarts).
    AgentOutdated,
    /// The extension is older than the running agent.
    ExtensionOutdated,
    /// Anything else; the frame's detail says what.
    AgentError,
}

/// The frame an extension of any version can read: it exists to explain a
/// version difference, so its shape never depends on the protocol version.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentUnavailable<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    protocol_version: u32,
    reason: AgentUnavailableReason,
    /// The running agent's version. Only the running agent sends it: a native
    /// host is the installed program, which may already be newer.
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_version: Option<&'static str>,
    detail: &'a str,
}

fn agent_unavailable_frame(
    reason: AgentUnavailableReason,
    agent_version: Option<&'static str>,
    detail: &str,
) -> Vec<u8> {
    serde_json::to_vec(&AgentUnavailable {
        kind: "unavailable",
        protocol_version: BRIDGE_PROTOCOL_VERSION,
        reason,
        agent_version,
        detail: truncate_utf8(detail, MAX_CONNECTION_END_DETAIL_BYTES),
    })
    .expect("agent unavailable frame serializes")
}

/// The native host's own report. Best effort: Chrome may already have closed
/// the port.
fn write_agent_unavailable_sync<W: std::io::Write>(
    browser_output: &mut W,
    reason: AgentUnavailableReason,
    detail: &str,
) {
    let frame = agent_unavailable_frame(reason, None, detail);
    let _ = write_native_frame_sync_bounded(browser_output, &frame, MAX_COMMAND_MESSAGE_BYTES);
}

/// Which side is outdated when a hello names another bridge protocol version.
/// Read before the full hello, whose shape belongs to that version.
fn hello_version_refusal(bytes: &[u8]) -> Option<AgentUnavailableReason> {
    #[derive(Deserialize)]
    struct HelloVersion {
        #[serde(rename = "type")]
        kind: String,
        #[serde(rename = "protocolVersion")]
        protocol_version: Option<u32>,
    }
    let hello = serde_json::from_slice::<HelloVersion>(bytes).ok()?;
    let version = hello.protocol_version.filter(|_| hello.kind == "hello")?;
    match version.cmp(&BRIDGE_PROTOCOL_VERSION) {
        std::cmp::Ordering::Less => Some(AgentUnavailableReason::ExtensionOutdated),
        std::cmp::Ordering::Equal => None,
        std::cmp::Ordering::Greater => Some(AgentUnavailableReason::AgentOutdated),
    }
}

fn send_native_host_closing(
    writer: &mut std::net::TcpStream,
    reason: NativeHostClosingReason,
    detail: Option<&str>,
) {
    let detail = detail.map(|detail| truncate_utf8(detail, MAX_CONNECTION_END_DETAIL_BYTES));
    if let Ok(frame) = serde_json::to_vec(&NativeHostClosing {
        kind: "native_host_closing",
        reason,
        detail,
    }) {
        let _ = write_native_frame_sync_bounded(writer, &frame, MAX_RESPONSE_MESSAGE_BYTES);
    }
}

fn truncate_utf8(value: &str, max_bytes: usize) -> &str {
    if value.len() <= max_bytes {
        return value;
    }
    let mut end = max_bytes;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    &value[..end]
}

/// Install the user-scoped Native Messaging manifest for Google Chrome and for
/// any already-present compatible Chromium channels. The manifest points at the
/// exact running agent binary. A branded app registers only its own extension
/// hosts; an ordinary app or standalone service registers Opengeni Browser.
/// A standalone service can also serve explicitly configured branded IDs.
/// `config_dir` binds a desktop runtime's host to its config. A standalone
/// service install uses its ordinary config discovery instead.
///
/// On Windows the browsers find the manifest through the per-user registry, so
/// each manifest file is written under `%LOCALAPPDATA%` and the browser's
/// `NativeMessagingHosts` key names it.
///
/// An agent shipped inside an app's MSIX package registers through the
/// package's execution alias instead, or fails naming the declarations the
/// package lacks (see [`crate::packaged_native_host`]).
pub fn install_native_host_manifests(
    binary_path: &Path,
    home: &Path,
    extra_extension_ids: &[String],
    config_dir: Option<&Path>,
) -> Result<Vec<PathBuf>, BrowserBridgeError> {
    update_native_host_config(binary_path, home, config_dir)?;
    let hosts = native_hosts(extra_extension_ids, config_dir.is_none());
    #[cfg(windows)]
    {
        let target = windows_host_target(binary_path, home)?;
        install_registered_native_host(
            &target.launch_path,
            &target.manifest_directory,
            &hosts,
            &CurrentUserRegistry,
        )
    }
    #[cfg(not(windows))]
    install_native_host_manifests_in(binary_path, &browser_data_home(home), &hosts)
}

/// The program a Windows browser starts for this agent and where its manifest
/// files go: the agent itself beside `%LOCALAPPDATA%\Opengeni`, or for an agent
/// inside an app package, the package's execution alias.
#[cfg(windows)]
fn windows_host_target(
    binary_path: &Path,
    home: &Path,
) -> Result<crate::packaged_native_host::PackagedHostTarget, BrowserBridgeError> {
    use crate::packaged_native_host::{
        packaged_host_target, PackagedHostProblem, PackagedHostTarget,
    };
    let Some(package_root) = opengeni_agent_windows_ffi::current_package_path() else {
        return Ok(PackagedHostTarget {
            launch_path: binary_path.to_path_buf(),
            manifest_directory: browser_data_home(home),
        });
    };
    let manifest = std::fs::read_to_string(package_root.join("AppxManifest.xml"))
        .map_err(|error| PackagedHostProblem::ManifestUnreadable(error.to_string()))
        .map_err(|problem| BrowserBridgeError::Package(problem.to_string()))?;
    packaged_host_target(
        &package_root,
        &manifest,
        binary_path,
        &local_app_data(home),
        home,
    )
    .map_err(|problem| BrowserBridgeError::Package(problem.to_string()))
}

#[cfg(windows)]
fn local_app_data(home: &Path) -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .filter(|value| !value.is_empty())
        .map_or_else(|| home.join("AppData").join("Local"), PathBuf::from)
}

/// The host only gets its executable identity and the extension origin, not the
/// manifest's path. Key the binding by the executable so another installation
/// cannot redirect it. Keep it outside the app bundle and independent of any
/// browser-specific directory or XDG override.
fn native_host_config_path(binary: &Path, home: &Path) -> PathBuf {
    let executable = launchable_program_path(binary);
    let key = blake3::hash(executable.as_os_str().as_encoded_bytes()).to_hex();
    home.join(".config/opengeni/native-hosts")
        .join(format!("{key}.json"))
}

fn update_native_host_config(
    binary: &Path,
    home: &Path,
    config_dir: Option<&Path>,
) -> Result<(), BrowserBridgeError> {
    let path = native_host_config_path(binary, home);
    if let Some(config_dir) = config_dir {
        // Chrome need not start the host in the runtime's working directory.
        let config_dir = std::path::absolute(config_dir)?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        write_public_atomic(&path, &serde_json::to_vec(&config_dir)?)
    } else {
        match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }
}

fn read_native_host_config(
    binary: &Path,
    home: &Path,
) -> Result<Option<PathBuf>, BrowserBridgeError> {
    let body = match std::fs::read(native_host_config_path(binary, home)) {
        Ok(body) => body,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let config_dir: PathBuf = serde_json::from_slice(&body)?;
    if !config_dir.is_absolute() {
        return Err(BrowserBridgeError::Protocol(
            "the registered native host config directory is not absolute".to_string(),
        ));
    }
    Ok(Some(config_dir))
}

fn write_native_host_manifest(
    binary_path: &Path,
    directory: &Path,
    host: &NativeHostRegistration,
) -> Result<PathBuf, BrowserBridgeError> {
    let binary = launchable_program_path(binary_path);
    let binary = binary.to_str().ok_or_else(|| {
        BrowserBridgeError::Protocol("agent binary path is not valid UTF-8".to_string())
    })?;
    let body = serde_json::to_vec_pretty(&NativeHostManifest {
        name: &host.name,
        description: "Opengeni attached-browser bridge",
        path: binary,
        kind: "stdio",
        allowed_origins: &host.origins,
    })?;
    let path = directory.join(format!("{}.json", host.name));
    write_public_atomic(&path, &body)?;
    Ok(path)
}

/// The path a manifest names for the agent binary. Chrome on Windows starts a
/// Native Messaging host through `cmd.exe`, which cannot run a program named by
/// a verbatim path (`\\?\C:\…`, the form `canonicalize` returns there): the host
/// never starts and the extension reports a broken connection. The manifest
/// therefore names the ordinary form of the same path.
fn launchable_program_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(ordinary) = path.to_str().and_then(ordinary_windows_path) {
        return PathBuf::from(ordinary);
    }
    path.to_path_buf()
}

/// `\\?\C:\dir\file` as `C:\dir\file` and `\\?\UNC\server\share\file` as
/// `\\server\share\file`; `None` when `path` is not such a verbatim path.
#[cfg_attr(not(windows), allow(dead_code))]
fn ordinary_windows_path(path: &str) -> Option<String> {
    if let Some(share) = path.strip_prefix(r"\\?\UNC\") {
        return Some(format!(r"\\{share}"));
    }
    let rest = path.strip_prefix(r"\\?\")?;
    let drive = rest.as_bytes();
    (drive.len() >= 3 && drive[0].is_ascii_alphabetic() && drive[1] == b':' && drive[2] == b'\\')
        .then(|| rest.to_string())
}

/// Whether a manifest naming `target` belongs to the agent at `binary_path`:
/// it names this binary, or a program that no longer exists in this agent's
/// own directory (a leftover from before the agent was renamed).
fn manifest_points_here(body: &[u8], binary_path: &Path) -> bool {
    let binary_path = launchable_program_path(binary_path);
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|manifest| {
            let target = manifest.get("path")?.as_str()?;
            Some(launchable_program_path(Path::new(target)))
        })
        .is_some_and(|target| {
            target == binary_path || (target.parent() == binary_path.parent() && !target.exists())
        })
}

#[cfg_attr(windows, allow(dead_code))]
fn install_native_host_manifests_in(
    binary_path: &Path,
    data_home: &Path,
    hosts: &[NativeHostRegistration],
) -> Result<Vec<PathBuf>, BrowserBridgeError> {
    let mut installed = Vec::new();
    for (browser_root, primary) in native_host_browser_roots(data_home) {
        if !primary && !browser_root.exists() {
            continue;
        }
        let directory = browser_root.join("NativeMessagingHosts");
        std::fs::create_dir_all(&directory)?;
        for host in hosts {
            installed.push(write_native_host_manifest(binary_path, &directory, host)?);
        }
        remove_owned_manifests(binary_path, &directory, hosts, |_, _| Ok(()))?;
    }
    Ok(installed)
}

/// Remove the manifests that point at `binary_path`, leaving those another agent
/// on this computer wrote. A manifest that points at a program which no longer
/// exists in this agent's own directory is a leftover from before the agent was
/// renamed, so it is removed too. Returns the removed paths.
pub fn remove_native_host_manifests_for(
    binary_path: &Path,
    home: &Path,
) -> Result<Vec<PathBuf>, BrowserBridgeError> {
    #[cfg(windows)]
    {
        let target = windows_host_target(binary_path, home)?;
        remove_registered_native_host_for(
            &target.launch_path,
            &target.manifest_directory,
            &CurrentUserRegistry,
        )
    }
    #[cfg(not(windows))]
    remove_native_host_manifests_for_in(binary_path, &browser_data_home(home))
}

#[cfg_attr(windows, allow(dead_code))]
fn remove_native_host_manifests_for_in(
    binary_path: &Path,
    data_home: &Path,
) -> Result<Vec<PathBuf>, BrowserBridgeError> {
    let mut removed = Vec::new();
    for (browser_root, _) in native_host_browser_roots(data_home) {
        removed.extend(remove_owned_manifests(
            binary_path,
            &browser_root.join("NativeMessagingHosts"),
            &[],
            |_, _| Ok(()),
        )?);
    }
    Ok(removed)
}

fn is_native_host_name(name: &str) -> bool {
    name == NATIVE_HOST_NAME
        || name
            .strip_prefix(NATIVE_HOST_NAME)
            .and_then(|suffix| suffix.strip_prefix('.'))
            .is_some_and(is_extension_id)
}

/// Reconcile only our host namespace and this executable. `keep` protects the
/// newly written registrations while retiring an old name or changed ID list.
fn remove_owned_manifests(
    binary_path: &Path,
    directory: &Path,
    keep: &[NativeHostRegistration],
    unregister: impl Fn(&str, &Path) -> Result<(), BrowserBridgeError>,
) -> Result<Vec<PathBuf>, BrowserBridgeError> {
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let mut removed = Vec::new();
    for entry in entries {
        let entry = entry?;
        let file_name = entry.file_name();
        let Some(name) = file_name
            .to_str()
            .and_then(|file| file.strip_suffix(".json"))
        else {
            continue;
        };
        if !is_native_host_name(name)
            || keep.iter().any(|host| host.name == name)
            || !entry.file_type()?.is_file()
        {
            continue;
        }
        let path = entry.path();
        let body = match std::fs::read(&path) {
            Ok(body) => body,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        if manifest_points_here(&body, binary_path) {
            unregister(name, &path)?;
            match std::fs::remove_file(&path) {
                Ok(()) => removed.push(path),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
    }
    Ok(removed)
}

/// Where a Chromium-family browser on Windows looks up a Native Messaging host:
/// the default value of a per-user registry key, naming the manifest file.
trait NativeHostRegistry {
    fn key_exists(&self, key: &str) -> std::io::Result<bool>;
    fn default_value(&self, key: &str) -> std::io::Result<Option<String>>;
    fn set_default_value(&self, key: &str, value: &str) -> std::io::Result<()>;
    fn delete_key(&self, key: &str) -> std::io::Result<()>;
}

#[cfg(windows)]
struct CurrentUserRegistry;

#[cfg(windows)]
impl NativeHostRegistry for CurrentUserRegistry {
    fn key_exists(&self, key: &str) -> std::io::Result<bool> {
        opengeni_agent_windows_ffi::current_user_registry::key_exists(key)
    }
    fn default_value(&self, key: &str) -> std::io::Result<Option<String>> {
        opengeni_agent_windows_ffi::current_user_registry::default_value(key)
    }
    fn set_default_value(&self, key: &str, value: &str) -> std::io::Result<()> {
        opengeni_agent_windows_ffi::current_user_registry::set_default_value(key, value)
    }
    fn delete_key(&self, key: &str) -> std::io::Result<()> {
        opengeni_agent_windows_ffi::current_user_registry::delete_key(key)
    }
}

/// The per-user registry roots of the Chromium-family browsers on Windows.
/// Google Chrome (all channels share its key) is always registered, so the
/// bridge works for a Chrome installed later; the others only when present.
const WINDOWS_BROWSER_KEYS: [(&str, bool); 4] = [
    (r"Software\Google\Chrome", true),
    (r"Software\Chromium", false),
    (r"Software\Microsoft\Edge", false),
    (r"Software\BraveSoftware\Brave-Browser", false),
];

fn windows_host_key(browser_key: &str, host_name: &str) -> String {
    format!(r"{browser_key}\NativeMessagingHosts\{host_name}")
}

/// Writes the manifest into `manifest_directory` and points each browser's
/// host key at it. Returns the manifest path.
#[cfg_attr(not(windows), allow(dead_code))]
fn install_registered_native_host(
    binary_path: &Path,
    manifest_directory: &Path,
    hosts: &[NativeHostRegistration],
    registry: &dyn NativeHostRegistry,
) -> Result<Vec<PathBuf>, BrowserBridgeError> {
    std::fs::create_dir_all(manifest_directory)?;
    let mut installed = Vec::new();
    for host in hosts {
        let manifest = write_native_host_manifest(binary_path, manifest_directory, host)?;
        let value = manifest.to_str().ok_or_else(|| {
            BrowserBridgeError::Protocol("manifest path is not valid UTF-8".to_string())
        })?;
        for (browser_key, primary) in WINDOWS_BROWSER_KEYS {
            if primary || registry.key_exists(browser_key)? {
                registry.set_default_value(&windows_host_key(browser_key, &host.name), value)?;
            }
        }
        installed.push(manifest);
    }
    remove_owned_manifests(binary_path, manifest_directory, hosts, |name, path| {
        unregister_windows_manifest(name, path, registry)
    })?;
    Ok(installed)
}

/// Removes the registration when its manifest points at `binary_path` (or at a
/// renamed predecessor in the same directory), leaving another agent's.
#[cfg_attr(not(windows), allow(dead_code))]
fn remove_registered_native_host_for(
    binary_path: &Path,
    manifest_directory: &Path,
    registry: &dyn NativeHostRegistry,
) -> Result<Vec<PathBuf>, BrowserBridgeError> {
    remove_owned_manifests(binary_path, manifest_directory, &[], |name, path| {
        unregister_windows_manifest(name, path, registry)
    })
}

fn unregister_windows_manifest(
    name: &str,
    manifest: &Path,
    registry: &dyn NativeHostRegistry,
) -> Result<(), BrowserBridgeError> {
    for (browser_key, _) in WINDOWS_BROWSER_KEYS {
        let key = windows_host_key(browser_key, name);
        let names_this = registry
            .default_value(&key)?
            .is_some_and(|value| Path::new(&value) == manifest);
        if names_this {
            registry.delete_key(&key)?;
        }
    }
    Ok(())
}

/// The directory under which Chromium-family browsers keep their per-user data
/// for `home`.
#[cfg(target_os = "macos")]
fn browser_data_home(home: &Path) -> PathBuf {
    home.join("Library").join("Application Support")
}

/// The directory under which Chromium-family browsers keep their per-user data
/// for `home`: `$XDG_CONFIG_HOME` when set, as the browsers themselves resolve it.
#[cfg(target_os = "linux")]
fn browser_data_home(home: &Path) -> PathBuf {
    std::env::var_os("XDG_CONFIG_HOME")
        .filter(|value| !value.is_empty())
        .map_or_else(|| home.join(".config"), PathBuf::from)
}

/// Where this agent keeps its Native Messaging manifest for `home`:
/// `%LOCALAPPDATA%\Opengeni\NativeMessagingHosts`, beside the agent's install
/// directory (`%LOCALAPPDATA%\Opengeni\bin`).
#[cfg(windows)]
fn browser_data_home(home: &Path) -> PathBuf {
    local_app_data(home)
        .join("Opengeni")
        .join("NativeMessagingHosts")
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn browser_data_home(home: &Path) -> PathBuf {
    home.to_path_buf()
}

#[cfg(target_os = "macos")]
fn native_host_browser_roots(applications: &Path) -> Vec<(PathBuf, bool)> {
    vec![
        (applications.join("Google").join("Chrome"), true),
        (applications.join("Google").join("Chrome Beta"), false),
        (applications.join("Chromium"), false),
        (
            applications.join("BraveSoftware").join("Brave-Browser"),
            false,
        ),
        (applications.join("Microsoft Edge"), false),
    ]
}

#[cfg(target_os = "linux")]
fn native_host_browser_roots(config: &Path) -> Vec<(PathBuf, bool)> {
    vec![
        (config.join("google-chrome"), true),
        (config.join("google-chrome-beta"), false),
        (config.join("chromium"), false),
        (config.join("BraveSoftware").join("Brave-Browser"), false),
        (config.join("microsoft-edge"), false),
    ]
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn native_host_browser_roots(_data_home: &Path) -> Vec<(PathBuf, bool)> {
    Vec::new()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BridgeAuthority {
    protocol_version: u32,
    port: u16,
    token: String,
    pid: u32,
}

#[derive(Serialize)]
struct NativeHostManifest<'a> {
    name: &'a str,
    description: &'static str,
    path: &'a str,
    #[serde(rename = "type")]
    kind: &'static str,
    allowed_origins: &'a [String],
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Authenticate {
    protocol_version: u32,
    #[serde(rename = "type")]
    kind: String,
    role: BridgeRole,
    token: String,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum BridgeRole {
    Extension,
    Controller,
}

// Extension messages ignore fields this agent does not know. The extension
// updates from its store independently of the agent; a newer extension adding
// a field must never be locked out by an older agent.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)] // Mirrors the public capability bitmap exactly.
struct ExtensionCapabilities {
    tab_inventory: bool,
    debugger_attachment: bool,
    semantic_observation: bool,
    screenshots: bool,
    live_frames: bool,
    human_input: bool,
    diagnostics: bool,
    raw_cdp: bool,
    linked_computer: bool,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ExtensionPlatform {
    Linux,
    Macos,
    Windows,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ExtensionArchitecture {
    X64,
    Arm64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionDevice {
    id: String,
    name: String,
    profile_label: Option<String>,
    browser_name: String,
    browser_version: String,
    extension_version: String,
    platform: ExtensionPlatform,
    architecture: ExtensionArchitecture,
    connection_generation: String,
    /// The extension's live-state generation: one value for the lifetime of
    /// its background worker, reused by every native reconnect. Chrome keeps
    /// tab ids and debugger attachments across those reconnects, so the
    /// control plane's placement stays the same while the per-port
    /// `connection_generation` keeps fencing this transport. Older extensions
    /// omit it; their placement then changes with every connection.
    #[serde(default)]
    state_generation: Option<String>,
    inventory_revision: u64,
    capabilities: ExtensionCapabilities,
}

impl ExtensionDevice {
    /// The generation the control plane binds sessions to.
    fn placement_generation(&self) -> &str {
        self.state_generation
            .as_deref()
            .unwrap_or(&self.connection_generation)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionProfileMetadata {
    profile_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)] // Chrome's tab observation is a boolean field set.
pub(crate) struct AttachedTab {
    pub(crate) id: String,
    pub(crate) window_id: u32,
    pub(crate) index: u32,
    pub(crate) title: String,
    pub(crate) url: Option<String>,
    pub(crate) active: bool,
    pub(crate) pinned: bool,
    pub(crate) incognito: bool,
    pub(crate) audible: bool,
    pub(crate) discarded: bool,
    pub(crate) controllable: bool,
    pub(crate) unavailable_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ExtensionMessage {
    Hello {
        #[serde(rename = "protocolVersion")]
        protocol_version: u32,
        device: ExtensionDevice,
        tabs: Vec<AttachedTab>,
    },
    Inventory {
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "connectionGeneration")]
        connection_generation: String,
        #[serde(rename = "inventoryRevision")]
        inventory_revision: u64,
        #[serde(default)]
        profile: Option<ExtensionProfileMetadata>,
        tabs: Vec<AttachedTab>,
    },
    CommandResult {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "connectionGeneration")]
        connection_generation: String,
        ok: bool,
        payload: Option<serde_json::Value>,
        error: Option<BridgeWireError>,
    },
    /// The native host's last frame before it closes the connection. A frame
    /// relayed from Chrome could claim this type too; it only labels why the
    /// connection is about to end and grants nothing.
    NativeHostClosing {
        reason: NativeHostClosingReason,
        #[serde(default)]
        detail: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
enum NativeHostClosingReason {
    #[serde(rename = "browser_closed_port")]
    ClosedPort,
    #[serde(rename = "browser_message_invalid")]
    MessageInvalid,
    #[serde(rename = "browser_output_failed")]
    OutputFailed,
}

#[derive(Serialize)]
struct NativeHostClosing<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    reason: NativeHostClosingReason,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<&'a str>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct BridgeWireError {
    code: String,
    message: String,
    retryable: bool,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum ControllerMessage {
    Request {
        #[serde(rename = "protocolVersion")]
        protocol_version: u32,
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "expectedConnectionGeneration")]
        expected_connection_generation: String,
        payload: serde_json::Value,
        /// The controller process that holds what this request attaches.
        /// Controllers the agent started name the holder it gave them.
        #[serde(default)]
        holder: Option<String>,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionCommand<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    protocol_version: u32,
    request_id: &'a str,
    device_id: &'a str,
    connection_generation: &'a str,
    payload: &'a serde_json::Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionReady<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    protocol_version: u32,
    device_id: &'a str,
    connection_generation: &'a str,
}

#[derive(Debug)]
struct ExtensionCommandResult {
    payload: Option<serde_json::Value>,
    error: Option<BridgeWireError>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ControllerResponse<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    protocol_version: u32,
    request_id: &'a str,
    device_id: &'a str,
    connection_generation: &'a str,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    payload: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<BridgeWireError>,
}

struct PendingCommand {
    device_id: String,
    connection_generation: String,
    settle: Option<oneshot::Sender<Result<ExtensionCommandResult, BrowserBridgeRequestFailure>>>,
    /// Physical work the extension may still be doing. Released when the
    /// result arrives, the port ends, or the extension has had
    /// `LATE_RESULT_GRACE` past the caller's timeout to answer.
    reservation: Option<WorkReservation>,
}

struct ControllerReply {
    bytes: Vec<u8>,
    // PendingCommand independently retains physical work through a late result.
    // An undeliverable reply must not permanently poison update admission.
    _reservation: Option<WorkReservation>,
}

#[derive(Debug, Clone, Copy)]
enum BrowserBridgeRequestFailure {
    Unavailable,
    Fenced,
}

#[derive(Clone)]
struct ConnectedProfile {
    device: ExtensionDevice,
    tabs: Vec<AttachedTab>,
    outbound: mpsc::Sender<Vec<u8>>,
    connected_at: Instant,
}

struct InventoryState {
    bridge_generation: String,
    revision: u64,
    profiles: BTreeMap<String, ConnectedProfile>,
    pending: HashMap<String, PendingCommand>,
    connection_ends: VecDeque<v1::AttachedBrowserConnectionEnd>,
    debugger_holders: HashMap<DebuggerTab, DebuggerHolders>,
}

impl InventoryState {
    fn new(bridge_generation: String) -> Self {
        Self {
            bridge_generation,
            revision: 0,
            profiles: BTreeMap::new(),
            pending: HashMap::new(),
            connection_ends: VecDeque::new(),
            debugger_holders: HashMap::new(),
        }
    }
}

/// One tab of one profile's live state (device and placement generation),
/// with the tab id as the controller sent it.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct DebuggerTab {
    device_id: String,
    placement_generation: String,
    tab: String,
}

/// The controller processes using the extension's one debugger attachment to
/// a tab. Chrome keeps one attachment per tab for the extension, so a
/// controller's release detaches it only when no other controller holds it.
#[derive(Debug)]
struct DebuggerHolders {
    /// The extension's number for the attachment the holders use; a new
    /// attachment (Chrome ended the old one) starts a new set of holders.
    attachment: Option<serde_json::Value>,
    tab_id: serde_json::Value,
    holders: BTreeSet<String>,
}

/// Why this bridge saw one extension connection end.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ConnectionEnd {
    reason: v1::AttachedBrowserConnectionEndReason,
    detail: Option<String>,
}

impl ConnectionEnd {
    /// Classify the end of one native-host connection from the host's own
    /// closing report (if it sent one) and how the agent's read loop ended.
    fn observe(
        result: &Result<(), BrowserBridgeError>,
        closing: Option<(NativeHostClosingReason, Option<String>)>,
    ) -> Self {
        use v1::AttachedBrowserConnectionEndReason as Reason;
        if let Err(error @ (BrowserBridgeError::Protocol(_) | BrowserBridgeError::Authority(_))) =
            result
        {
            return Self {
                reason: Reason::AgentRejected,
                detail: Some(error.to_string()),
            };
        }
        if let Some((reason, detail)) = closing {
            return Self {
                reason: match reason {
                    NativeHostClosingReason::ClosedPort => Reason::BrowserClosedPort,
                    NativeHostClosingReason::MessageInvalid => Reason::BrowserMessageInvalid,
                    NativeHostClosingReason::OutputFailed => Reason::BrowserOutputFailed,
                },
                detail,
            };
        }
        Self {
            reason: Reason::NativeHostLost,
            detail: match result {
                Ok(()) => None,
                Err(error) => Some(error.to_string()),
            },
        }
    }
}

/// Cheap clone held by the connection supervisor. Snapshotting never awaits the
/// extension and therefore cannot delay heartbeat/control RPCs.
#[derive(Clone)]
pub struct BrowserBridgeInventory {
    state: Arc<RwLock<InventoryState>>,
    update_drain: Arc<UpdateDrain>,
}

impl BrowserBridgeInventory {
    /// One complete authoritative snapshot for the heartbeat.
    #[must_use]
    pub fn snapshot(&self) -> v1::AttachedBrowserInventorySnapshot {
        let state = self.state.read().expect("browser bridge inventory lock");
        v1::AttachedBrowserInventorySnapshot {
            bridge_generation: state.bridge_generation.clone(),
            revision: state.revision,
            devices: state.profiles.values().map(announcement).collect(),
            connection_ends: state.connection_ends.iter().cloned().collect(),
        }
    }
}

impl std::fmt::Debug for BrowserBridgeInventory {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("BrowserBridgeInventory")
            .finish_non_exhaustive()
    }
}

impl BrowserBridgeInventory {
    /// Whether `placement` belongs to a connected profile whose extension
    /// reports no live-state generation: its next native connection, such as
    /// after this process restarts, gets a new placement and ends its sessions.
    #[must_use]
    pub fn placement_ends_on_reconnect(&self, placement: &str) -> bool {
        let state = self.state.read().expect("browser bridge inventory lock");
        state.profiles.values().any(|profile| {
            profile.device.state_generation.is_none()
                && profile.device.connection_generation == placement
        })
    }

    /// A controller's request. Controllers of different workspaces can use
    /// one tab, and the extension keeps one debugger attachment per tab: a
    /// holder's attach is recorded here, where every controller's requests
    /// meet, and its detach reaches the extension only once no other holder
    /// uses the attachment. Requests without a holder are relayed as they are.
    async fn controller_request(
        &self,
        request_id: &str,
        device_id: &str,
        expected_connection_generation: &str,
        payload: serde_json::Value,
        holder: Option<&str>,
    ) -> Result<ExtensionCommandResult, BrowserBridgeError> {
        let kind = payload.get("type").and_then(serde_json::Value::as_str);
        let tab_id = payload.get("tabId").cloned();
        let (Some(holder), Some(kind @ ("debugger.attach" | "debugger.detach")), Some(tab_id)) =
            (holder, kind, tab_id)
        else {
            return self
                .request(
                    request_id,
                    device_id,
                    expected_connection_generation,
                    payload,
                )
                .await;
        };
        let key = DebuggerTab {
            device_id: device_id.to_string(),
            placement_generation: expected_connection_generation.to_string(),
            tab: tab_id.to_string(),
        };
        if kind == "debugger.detach" {
            let held_elsewhere = {
                let mut state = self.state.write().expect("browser bridge inventory lock");
                match state.debugger_holders.get_mut(&key) {
                    Some(entry) => {
                        entry.holders.remove(holder);
                        let held = !entry.holders.is_empty();
                        if !held {
                            state.debugger_holders.remove(&key);
                        }
                        held
                    }
                    None => false,
                }
            };
            if held_elsewhere {
                return Ok(ExtensionCommandResult {
                    payload: Some(serde_json::json!({ "detached": false, "heldElsewhere": true })),
                    error: None,
                });
            }
            return self
                .request(
                    request_id,
                    device_id,
                    expected_connection_generation,
                    payload,
                )
                .await;
        }
        let result = self
            .request(
                request_id,
                device_id,
                expected_connection_generation,
                payload,
            )
            .await?;
        if result.error.is_none() {
            let attachment = result
                .payload
                .as_ref()
                .and_then(|payload| payload.get("attachment"))
                .filter(|attachment| !attachment.is_null())
                .cloned();
            let mut state = self.state.write().expect("browser bridge inventory lock");
            let tracked = state.debugger_holders.len();
            match state.debugger_holders.get_mut(&key) {
                Some(entry) => {
                    if attachment.is_some() && entry.attachment != attachment {
                        entry.attachment = attachment;
                        entry.holders.clear();
                    }
                    entry.holders.insert(holder.to_string());
                }
                None if tracked < MAX_DEBUGGER_HOLDER_TABS => {
                    state.debugger_holders.insert(
                        key,
                        DebuggerHolders {
                            attachment,
                            tab_id,
                            holders: BTreeSet::from([holder.to_string()]),
                        },
                    );
                }
                None => {}
            }
        }
        Ok(result)
    }

    /// A controller process ended: what it still held is released, and a tab
    /// it was the last holder of is detached, as its own release would have.
    pub fn release_debugger_holder(&self, holder: &str) {
        let orphaned = {
            let mut state = self.state.write().expect("browser bridge inventory lock");
            let mut orphaned = Vec::new();
            state.debugger_holders.retain(|key, entry| {
                if !entry.holders.remove(holder) || !entry.holders.is_empty() {
                    return true;
                }
                orphaned.push((key.clone(), entry.tab_id.clone()));
                false
            });
            orphaned
        };
        if orphaned.is_empty() {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        for (key, tab_id) in orphaned {
            let inventory = self.clone();
            runtime.spawn(async move {
                let request_id = uuid::Uuid::new_v4().to_string();
                if let Err(error) = inventory
                    .request(
                        &request_id,
                        &key.device_id,
                        &key.placement_generation,
                        serde_json::json!({ "type": "debugger.detach", "tabId": tab_id }),
                    )
                    .await
                {
                    debug!(%error, "a departed controller's debugger attachment was not released");
                }
            });
        }
    }

    async fn request(
        &self,
        request_id: &str,
        device_id: &str,
        expected_connection_generation: &str,
        payload: serde_json::Value,
    ) -> Result<ExtensionCommandResult, BrowserBridgeError> {
        uuid::Uuid::parse_str(request_id).map_err(|_| {
            BrowserBridgeError::Protocol("browser bridge request id must be a UUID".to_string())
        })?;
        uuid::Uuid::parse_str(device_id).map_err(|_| {
            BrowserBridgeError::Protocol("attached browser id must be a UUID".to_string())
        })?;
        bounded_string(
            expected_connection_generation,
            1,
            512,
            "browser connection generation",
        )?;
        if !payload.is_object() {
            return Err(BrowserBridgeError::Protocol(
                "browser bridge command payload must be an object".to_string(),
            ));
        }

        let (outbound, bytes, receiver, transport_generation) = {
            let mut state = self.state.write().expect("browser bridge inventory lock");
            if state.pending.len() >= MAX_PENDING_COMMANDS {
                return Err(BrowserBridgeError::Unavailable);
            }
            if state.pending.contains_key(request_id) {
                return Err(BrowserBridgeError::Protocol(
                    "browser bridge request id is already pending".to_string(),
                ));
            }
            let profile = state
                .profiles
                .get(device_id)
                .ok_or(BrowserBridgeError::Unavailable)?;
            if profile.device.placement_generation() != expected_connection_generation {
                return Err(BrowserBridgeError::Fenced);
            }
            let outbound = profile.outbound.clone();
            // The placement generation may outlive one native port; the
            // extension and every result fence use the exact live port.
            let transport_generation = profile.device.connection_generation.clone();
            let bytes = serde_json::to_vec(&ExtensionCommand {
                kind: "command",
                protocol_version: BRIDGE_PROTOCOL_VERSION,
                request_id,
                device_id,
                connection_generation: &transport_generation,
                payload: &payload,
            })?;
            if bytes.len() > MAX_COMMAND_MESSAGE_BYTES {
                return Err(BrowserBridgeError::Protocol(
                    "browser bridge command is too large".to_string(),
                ));
            }
            let (settle, receiver) = oneshot::channel();
            state.pending.insert(
                request_id.to_string(),
                PendingCommand {
                    device_id: device_id.to_string(),
                    connection_generation: transport_generation.clone(),
                    settle: Some(settle),
                    reservation: opengeni_agent_platform::current_work_reservation(),
                },
            );
            (outbound, bytes, receiver, transport_generation)
        };

        if outbound.send(bytes).await.is_err() {
            self.cancel_request(
                request_id,
                device_id,
                &transport_generation,
                BrowserBridgeRequestFailure::Unavailable,
            );
        }
        match tokio::time::timeout(COMMAND_TIMEOUT, receiver).await {
            Ok(Ok(Ok(result))) => Ok(result),
            Ok(Ok(Err(BrowserBridgeRequestFailure::Fenced))) => Err(BrowserBridgeError::Fenced),
            Ok(Ok(Err(BrowserBridgeRequestFailure::Unavailable)) | Err(_)) => {
                Err(BrowserBridgeError::Unavailable)
            }
            Err(_) => {
                // Timeout ends only the caller's wait. The extension may still
                // execute; a matching late result is the physical settlement.
                // A command that never answers (a CDP call that never returns)
                // must not hold self-updates while its port stays open, so its
                // work stops counting after a further grace period. A result
                // that still arrives later is matched and ignored as before.
                let inventory = self.clone();
                let request_id = request_id.to_string();
                tokio::spawn(async move {
                    tokio::time::sleep(LATE_RESULT_GRACE).await;
                    inventory.stop_counting_late_command(&request_id, &transport_generation);
                });
                Err(BrowserBridgeError::Timeout)
            }
        }
    }

    /// Keep an unanswered command matchable for its late result, but stop it
    /// holding self-updates.
    fn stop_counting_late_command(&self, request_id: &str, connection_generation: &str) {
        let released = {
            let mut state = self.state.write().expect("browser bridge inventory lock");
            state
                .pending
                .get_mut(request_id)
                .filter(|pending| pending.connection_generation == connection_generation)
                .and_then(|pending| pending.reservation.take())
        };
        drop(released);
    }

    fn register(
        &self,
        device: ExtensionDevice,
        mut tabs: Vec<AttachedTab>,
        outbound: mpsc::Sender<Vec<u8>>,
    ) -> Result<(), BrowserBridgeError> {
        validate_device(&device, &mut tabs)?;
        let mut state = self.state.write().expect("browser bridge inventory lock");
        if state.profiles.len() >= MAX_ATTACHED_PROFILES && !state.profiles.contains_key(&device.id)
        {
            return Err(BrowserBridgeError::Protocol(
                "too many attached browser profiles".to_string(),
            ));
        }
        notify_pending_for_profile(
            &mut state,
            &device.id,
            None,
            BrowserBridgeRequestFailure::Fenced,
        );
        // Attachments outlive a native reconnect of the same live state, and
        // end with it.
        let placement = device.placement_generation().to_string();
        state
            .debugger_holders
            .retain(|key, _| key.device_id != device.id || key.placement_generation == placement);
        state.profiles.insert(
            device.id.clone(),
            ConnectedProfile {
                device,
                tabs,
                outbound,
                connected_at: Instant::now(),
            },
        );
        state.revision = state.revision.saturating_add(1);
        drop(state);
        Ok(())
    }

    fn update(
        &self,
        device_id: &str,
        connection_generation: &str,
        inventory_revision: u64,
        metadata: Option<ExtensionProfileMetadata>,
        mut tabs: Vec<AttachedTab>,
    ) -> Result<(), BrowserBridgeError> {
        validate_tabs(&mut tabs)?;
        if let Some(label) = metadata
            .as_ref()
            .and_then(|metadata| metadata.profile_label.as_ref())
        {
            bounded_string(label, 1, 200, "browser profile label")?;
        }
        let mut state = self.state.write().expect("browser bridge inventory lock");
        let profile = state.profiles.get_mut(device_id).ok_or_else(|| {
            BrowserBridgeError::Protocol("inventory arrived before profile hello".to_string())
        })?;
        if profile.device.connection_generation != connection_generation {
            return Err(BrowserBridgeError::Protocol(
                "inventory connection generation is stale".to_string(),
            ));
        }
        if inventory_revision < profile.device.inventory_revision {
            return Ok(());
        }
        if inventory_revision == profile.device.inventory_revision
            && tabs == profile.tabs
            && metadata
                .as_ref()
                .is_none_or(|metadata| metadata.profile_label == profile.device.profile_label)
        {
            return Ok(());
        }
        profile.device.inventory_revision = inventory_revision;
        if let Some(metadata) = metadata {
            profile.device.name = metadata
                .profile_label
                .clone()
                .unwrap_or_else(|| "Chrome profile".to_string());
            profile.device.profile_label = metadata.profile_label;
        }
        profile.tabs = tabs;
        state.revision = state.revision.saturating_add(1);
        Ok(())
    }

    fn disconnect(&self, device_id: &str, connection_generation: &str, end: ConnectionEnd) {
        let mut state = self.state.write().expect("browser bridge inventory lock");
        let connected = state
            .profiles
            .get(device_id)
            .filter(|profile| profile.device.connection_generation == connection_generation)
            .map(|profile| profile.connected_at.elapsed());
        info!(
            %device_id,
            %connection_generation,
            reason = end.reason.as_str_name(),
            detail = end.detail.as_deref().unwrap_or(""),
            connected_ms = connected.map_or(0, |duration| duration.as_millis()),
            "attached browser connection ended"
        );
        if state.connection_ends.len() >= MAX_RECORDED_CONNECTION_ENDS {
            state.connection_ends.pop_front();
        }
        state
            .connection_ends
            .push_back(v1::AttachedBrowserConnectionEnd {
                device_id: device_id.to_string(),
                connection_generation: connection_generation.to_string(),
                reason: end.reason as i32,
                detail: end
                    .detail
                    .map(|mut detail| {
                        let length = truncate_utf8(&detail, MAX_CONNECTION_END_DETAIL_BYTES).len();
                        detail.truncate(length);
                        detail
                    })
                    .unwrap_or_default(),
                ended_at_unix_ms: SystemTime::now()
                    .duration_since(SystemTime::UNIX_EPOCH)
                    .map_or(0, |elapsed| {
                        i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
                    }),
                connected_ms: connected.map_or(0, |duration| {
                    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
                }),
            });
        state.revision = state.revision.saturating_add(1);
        if state
            .profiles
            .get(device_id)
            .is_some_and(|profile| profile.device.connection_generation == connection_generation)
        {
            state.profiles.remove(device_id);
            notify_pending_for_profile(
                &mut state,
                device_id,
                Some(connection_generation),
                BrowserBridgeRequestFailure::Unavailable,
            );
        }
    }

    fn settle_command(
        &self,
        request_id: &str,
        device_id: &str,
        connection_generation: &str,
        ok: bool,
        payload: Option<serde_json::Value>,
        error: Option<BridgeWireError>,
    ) -> Result<(), BrowserBridgeError> {
        uuid::Uuid::parse_str(request_id).map_err(|_| {
            BrowserBridgeError::Protocol("browser bridge result id must be a UUID".to_string())
        })?;
        if ok != (payload.is_some() && error.is_none()) {
            return Err(BrowserBridgeError::Protocol(
                "browser bridge result payload/error invariant failed".to_string(),
            ));
        }
        if let Some(error) = &error {
            bounded_string(&error.code, 1, 128, "browser bridge error code")?;
            bounded_string(&error.message, 1, 8_192, "browser bridge error message")?;
        }
        let pending = {
            let mut state = self.state.write().expect("browser bridge inventory lock");
            let Some(pending) = state.pending.get(request_id) else {
                return Ok(());
            };
            if pending.device_id != device_id
                || pending.connection_generation != connection_generation
            {
                return Err(BrowserBridgeError::Protocol(
                    "browser bridge result belongs to another request fence".to_string(),
                ));
            }
            state.pending.remove(request_id).expect("pending command")
        };
        if let Some(settle) = pending.settle {
            let _ = settle.send(Ok(ExtensionCommandResult { payload, error }));
        }
        Ok(())
    }

    fn cancel_request(
        &self,
        request_id: &str,
        device_id: &str,
        connection_generation: &str,
        reason: BrowserBridgeRequestFailure,
    ) {
        let pending = {
            let mut state = self.state.write().expect("browser bridge inventory lock");
            match state.pending.get(request_id) {
                Some(pending)
                    if pending.device_id == device_id
                        && pending.connection_generation == connection_generation =>
                {
                    state.pending.remove(request_id)
                }
                _ => None,
            }
        };
        if let Some(pending) = pending {
            if let Some(settle) = pending.settle {
                let _ = settle.send(Err(reason));
            }
        }
    }
}

/// Fail and forget every command sent on a native port that has ended or been
/// replaced. Its result can only come back on that port, so nothing can settle
/// it any more; keeping it would hold its work reservation, and with it every
/// self-update, for as long as the agent runs.
fn notify_pending_for_profile(
    state: &mut InventoryState,
    device_id: &str,
    connection_generation: Option<&str>,
    reason: BrowserBridgeRequestFailure,
) {
    state.pending.retain(|_, command| {
        let ended = command.device_id == device_id
            && connection_generation
                .is_none_or(|generation| command.connection_generation == generation);
        if ended {
            if let Some(settle) = command.settle.take() {
                let _ = settle.send(Err(reason));
            }
        }
        !ended
    });
}

/// Long-running loopback server owned by the main agent process.
pub struct BrowserBridgeServer {
    inventory: BrowserBridgeInventory,
    shutdown: watch::Sender<bool>,
    task: JoinHandle<Result<(), BrowserBridgeError>>,
    authority_path: PathBuf,
}

impl BrowserBridgeServer {
    /// Bind loopback, persist owner-only authority, and start accepting native
    /// hosts. The authority file contains no workspace credential.
    #[cfg(test)]
    pub async fn start(config_dir: &Path) -> Result<Self, BrowserBridgeError> {
        Self::start_with_update_drain(config_dir, Arc::new(UpdateDrain::default())).await
    }

    /// Shares the same host-wide admission boundary as every workspace RPC.
    pub async fn start_with_update_drain(
        config_dir: &Path,
        update_drain: Arc<UpdateDrain>,
    ) -> Result<Self, BrowserBridgeError> {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let port = listener.local_addr()?.port();
        let token = random_opaque(32);
        let inventory = BrowserBridgeInventory {
            update_drain,
            state: Arc::new(RwLock::new(InventoryState::new(random_opaque(24)))),
        };
        let authority_path = write_authority(
            config_dir,
            &BridgeAuthority {
                protocol_version: BRIDGE_PROTOCOL_VERSION,
                port,
                token: token.clone(),
                pid: std::process::id(),
            },
        )?;
        let (shutdown, shutdown_rx) = watch::channel(false);
        let server_inventory = inventory.clone();
        let task = tokio::spawn(async move {
            accept_loop(listener, token, server_inventory, shutdown_rx).await
        });
        Ok(Self {
            inventory,
            shutdown,
            task,
            authority_path,
        })
    }

    /// Handle used by every workspace connection's Hello/heartbeat.
    #[must_use]
    pub fn inventory(&self) -> BrowserBridgeInventory {
        self.inventory.clone()
    }

    /// Stop accepting, wait for connection tasks, and remove only this process's
    /// authority file.
    pub async fn shutdown(self) -> Result<(), BrowserBridgeError> {
        let _ = self.shutdown.send(true);
        self.task.await??;
        if let Ok(authority) = read_authority(&self.authority_path) {
            if authority.pid == std::process::id() {
                let _ = std::fs::remove_file(&self.authority_path);
            }
        }
        Ok(())
    }
}

async fn accept_loop(
    listener: TcpListener,
    token: String,
    inventory: BrowserBridgeInventory,
    mut shutdown: watch::Receiver<bool>,
) -> Result<(), BrowserBridgeError> {
    let mut connections = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            biased;
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                let (socket, peer) = accepted?;
                if !peer.ip().is_loopback() {
                    continue;
                }
                let expected_token = token.clone();
                let connection_inventory = inventory.clone();
                connections.spawn(async move {
                    if let Err(error) = serve_bridge_connection(socket, &expected_token, connection_inventory).await {
                        match &error {
                            BrowserBridgeError::Protocol(_) | BrowserBridgeError::Authority(_) => {
                                warn!(%error, "attached browser bridge rejected a local peer");
                            }
                            _ => debug!(%error, "attached browser bridge peer ended"),
                        }
                    }
                });
            }
            Some(result) = connections.join_next(), if !connections.is_empty() => {
                if let Err(error) = result {
                    warn!(%error, "attached browser native-host task panicked");
                }
            }
        }
    }
    connections.abort_all();
    while connections.join_next().await.is_some() {}
    Ok(())
}

async fn serve_bridge_connection(
    socket: TcpStream,
    expected_token: &str,
    inventory: BrowserBridgeInventory,
) -> Result<(), BrowserBridgeError> {
    socket.set_nodelay(true)?;
    let (mut reader, writer) = socket.into_split();
    let authentication =
        read_json_frame::<_, Authenticate>(&mut reader, MAX_AUTH_MESSAGE_BYTES).await?;
    if authentication.protocol_version != BRIDGE_PROTOCOL_VERSION
        || authentication.kind != "authenticate"
        || authentication.token != expected_token
    {
        return Err(BrowserBridgeError::Protocol(
            "browser bridge authentication failed".to_string(),
        ));
    }

    match authentication.role {
        BridgeRole::Extension => serve_extension(reader, writer, inventory).await,
        BridgeRole::Controller => serve_controller(reader, writer, inventory).await,
    }
}

#[allow(clippy::too_many_lines)] // One extension connection's protocol loop, read top to bottom.
async fn serve_extension<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    mut reader: R,
    mut writer: W,
    inventory: BrowserBridgeInventory,
) -> Result<(), BrowserBridgeError> {
    let (outbound, mut outbound_rx) = mpsc::channel::<Vec<u8>>(128);
    let mut claim: Option<(String, String)> = None;
    let mut closing: Option<(NativeHostClosingReason, Option<String>)> = None;
    // Until `ready` is written, a failure is a refused hello: the extension is
    // told why before the connection closes.
    let mut ready_sent = false;
    let mut refusal: Option<AgentUnavailableReason> = None;
    let result = async {
        loop {
            // read_exact may already have consumed part of the header or body.
            // Keep that same read alive while outbound commands are serviced.
            let incoming = read_native_frame_bounded(&mut reader, MAX_RESPONSE_MESSAGE_BYTES);
            tokio::pin!(incoming);
            loop {
                tokio::select! {
                    frame = &mut incoming => {
                        let Some(bytes) = frame? else { return Ok(()); };
                        if !ready_sent {
                            refusal = hello_version_refusal(&bytes);
                            if refusal.is_some() {
                                return Err(BrowserBridgeError::Protocol("extension protocol version is unsupported".to_string()));
                            }
                        }
                        let message: ExtensionMessage = serde_json::from_slice(&bytes)?;
                        match message {
                            ExtensionMessage::Hello { protocol_version, device, tabs } => {
                                if protocol_version != BRIDGE_PROTOCOL_VERSION {
                                    return Err(BrowserBridgeError::Protocol("extension protocol version is unsupported".to_string()));
                                }
                                if claim.is_some() {
                                    return Err(BrowserBridgeError::Protocol("one native-host connection sent multiple hellos".to_string()));
                                }
                                let device_id = device.id.clone();
                                let generation = device.connection_generation.clone();
                                let tab_count = tabs.len();
                                // Claimed before validation so a rejected hello is
                                // still recorded as this generation's end.
                                claim = Some((device_id.clone(), generation.clone()));
                                inventory.register(device, tabs, outbound.clone())?;
                                let ready = serde_json::to_vec(&ExtensionReady {
                                    kind: "ready",
                                    protocol_version: BRIDGE_PROTOCOL_VERSION,
                                    device_id: &device_id,
                                    connection_generation: &generation,
                                })?;
                                // Write readiness before servicing the outbound queue.
                                // A controller therefore cannot race its first command
                                // ahead of the extension's accepted-handshake signal.
                                write_native_frame_bounded(
                                    &mut writer,
                                    &ready,
                                    MAX_COMMAND_MESSAGE_BYTES,
                                )
                                .await?;
                                ready_sent = true;
                                debug!(%device_id, connection_generation = %generation, tab_count, "attached browser profile registered");
                            }
                            ExtensionMessage::Inventory { device_id, connection_generation, inventory_revision, profile, tabs } => {
                                if claim.as_ref() != Some(&(device_id.clone(), connection_generation.clone())) {
                                    return Err(BrowserBridgeError::Protocol("inventory does not belong to this native-host connection".to_string()));
                                }
                                inventory.update(&device_id, &connection_generation, inventory_revision, profile, tabs)?;
                            }
                            ExtensionMessage::CommandResult { request_id, device_id, connection_generation, ok, payload, error } => {
                                if claim.as_ref() != Some(&(device_id.clone(), connection_generation.clone())) {
                                    return Err(BrowserBridgeError::Protocol("command result does not belong to this native-host connection".to_string()));
                                }
                                inventory.settle_command(
                                    &request_id,
                                    &device_id,
                                    &connection_generation,
                                    ok,
                                    payload,
                                    error,
                                )?;
                            }
                            ExtensionMessage::NativeHostClosing { reason, detail } => {
                                closing = Some((reason, detail));
                            }
                        }
                        break;
                    }
                    outbound_message = outbound_rx.recv() => {
                        let Some(bytes) = outbound_message else { return Ok(()); };
                        write_native_frame_bounded(&mut writer, &bytes, MAX_COMMAND_MESSAGE_BYTES).await?;
                    }
                }
            }
        }
    }
    .await;
    if let (false, Err(error)) = (ready_sent, &result) {
        let frame = agent_unavailable_frame(
            refusal.unwrap_or(AgentUnavailableReason::AgentError),
            Some(env!("CARGO_PKG_VERSION")),
            &error.to_string(),
        );
        let _ = write_native_frame_bounded(&mut writer, &frame, MAX_COMMAND_MESSAGE_BYTES).await;
    }
    if let Some((device_id, generation)) = claim {
        inventory.disconnect(
            &device_id,
            &generation,
            ConnectionEnd::observe(&result, closing),
        );
    }
    result
}

async fn serve_controller(
    mut reader: tokio::net::tcp::OwnedReadHalf,
    mut writer: tokio::net::tcp::OwnedWriteHalf,
    inventory: BrowserBridgeInventory,
) -> Result<(), BrowserBridgeError> {
    let (responses, mut response_rx) = mpsc::channel::<ControllerReply>(128);
    let writer_task = tokio::spawn(async move {
        while let Some(response) = response_rx.recv().await {
            write_native_frame_bounded(&mut writer, &response.bytes, MAX_RESPONSE_MESSAGE_BYTES)
                .await?;
        }
        Ok::<(), BrowserBridgeError>(())
    });
    let mut requests = tokio::task::JoinSet::new();
    while let Some(bytes) =
        read_native_frame_bounded(&mut reader, MAX_COMMAND_MESSAGE_BYTES).await?
    {
        let message: ControllerMessage = serde_json::from_slice(&bytes)?;
        let ControllerMessage::Request {
            protocol_version,
            request_id,
            device_id,
            expected_connection_generation,
            payload,
            holder,
        } = message;
        if protocol_version != BRIDGE_PROTOCOL_VERSION {
            return Err(BrowserBridgeError::Protocol(
                "controller protocol version is unsupported".to_string(),
            ));
        }
        if let Some(holder) = &holder {
            bounded_string(holder, 1, MAX_DEBUGGER_HOLDER_BYTES, "debugger holder")?;
        }
        let request_inventory = inventory.clone();
        let request_responses = responses.clone();
        // Reserve before spawn/first await. A controller peer's disappearing
        // waiter cannot cancel an accepted extension command or its publisher.
        // A passive event poll is neither reserved nor refused: losing one in
        // a swap only makes the controller resynchronize its event cursor.
        let passive = is_passive_request(&payload);
        let reservation = if passive {
            None
        } else {
            inventory.update_drain.reserve_work(None)
        };
        if let Some(reservation) = &reservation {
            reservation.describe(format!("attached-browser request {request_id}"));
        }
        let accepted = passive || reservation.is_some();
        let reply_reservation = reservation.clone();
        let actual = tokio::spawn(opengeni_agent_platform::with_work_reservation(
            reservation,
            async move {
                let result = if accepted {
                    request_inventory
                        .controller_request(
                            &request_id,
                            &device_id,
                            &expected_connection_generation,
                            payload,
                            holder.as_deref(),
                        )
                        .await
                } else {
                    Err(BrowserBridgeError::Draining)
                };
                let response = controller_response(
                    &request_id,
                    &device_id,
                    &expected_connection_generation,
                    result,
                );
                if let Ok(bytes) = serde_json::to_vec(&response) {
                    let _ = request_responses
                        .send(ControllerReply {
                            bytes,
                            _reservation: reply_reservation,
                        })
                        .await;
                } else {
                    tracing::warn!(%request_id, "attached-browser controller reply could not be encoded");
                }
            },
        ));
        requests.spawn(async move {
            let _ = actual.await;
        });
    }
    drop(responses);
    while requests.join_next().await.is_some() {}
    writer_task.await??;
    Ok(())
}

fn controller_response<'a>(
    request_id: &'a str,
    device_id: &'a str,
    connection_generation: &'a str,
    result: Result<ExtensionCommandResult, BrowserBridgeError>,
) -> ControllerResponse<'a> {
    let (payload, error) = match result {
        Ok(result) => (result.payload, result.error),
        Err(error) => (None, Some(bridge_wire_error(&error))),
    };
    ControllerResponse {
        kind: "response",
        protocol_version: BRIDGE_PROTOCOL_VERSION,
        request_id,
        device_id,
        connection_generation,
        ok: error.is_none(),
        payload,
        error,
    }
}

fn bridge_wire_error(error: &BrowserBridgeError) -> BridgeWireError {
    let (code, retryable) = match error {
        BrowserBridgeError::Unavailable => ("resource_unavailable", true),
        BrowserBridgeError::Fenced => ("fenced", true),
        BrowserBridgeError::Timeout => ("timeout", true),
        BrowserBridgeError::Draining => ("update_draining", true),
        BrowserBridgeError::Protocol(_) | BrowserBridgeError::Authority(_) => ("protocol", false),
        BrowserBridgeError::Io(_) | BrowserBridgeError::Task(_) => ("bridge_failed", true),
        // Only registration reports this; a package fix needs a new app release.
        BrowserBridgeError::Package(_) => ("bridge_failed", false),
    };
    BridgeWireError {
        code: code.to_string(),
        message: error.to_string(),
        retryable,
    }
}

fn announcement(profile: &ConnectedProfile) -> v1::AttachedBrowserDeviceAnnouncement {
    let capabilities = &profile.device.capabilities;
    v1::AttachedBrowserDeviceAnnouncement {
        id: profile.device.id.clone(),
        name: profile.device.name.clone(),
        profile_label: profile.device.profile_label.clone().unwrap_or_default(),
        browser_name: profile.device.browser_name.clone(),
        browser_version: profile.device.browser_version.clone(),
        extension_version: profile.device.extension_version.clone(),
        platform: match profile.device.platform {
            ExtensionPlatform::Linux => v1::Os::Linux as i32,
            ExtensionPlatform::Macos => v1::Os::Macos as i32,
            ExtensionPlatform::Windows => v1::Os::Windows as i32,
        },
        arch: match profile.device.architecture {
            ExtensionArchitecture::X64 => v1::Arch::X8664 as i32,
            ExtensionArchitecture::Arm64 => v1::Arch::Aarch64 as i32,
        },
        connection_generation: profile.device.placement_generation().to_string(),
        inventory_revision: profile.device.inventory_revision,
        tab_count: u32::try_from(profile.tabs.len()).unwrap_or(u32::MAX),
        capabilities: Some(v1::AttachedBrowserDeviceCapabilities {
            tab_inventory: capabilities.tab_inventory,
            debugger_attachment: capabilities.debugger_attachment,
            semantic_observation: capabilities.semantic_observation,
            screenshots: capabilities.screenshots,
            live_frames: capabilities.live_frames,
            human_input: capabilities.human_input,
            diagnostics: capabilities.diagnostics,
            raw_cdp: capabilities.raw_cdp,
            linked_computer: capabilities.linked_computer,
        }),
    }
}

fn validate_device(
    device: &ExtensionDevice,
    tabs: &mut [AttachedTab],
) -> Result<(), BrowserBridgeError> {
    uuid::Uuid::parse_str(&device.id).map_err(|_| {
        BrowserBridgeError::Protocol("attached browser id must be a UUID".to_string())
    })?;
    bounded_string(&device.name, 1, 200, "browser name")?;
    if let Some(label) = &device.profile_label {
        bounded_string(label, 1, 200, "browser profile label")?;
    }
    bounded_string(&device.browser_name, 1, 100, "browser product name")?;
    bounded_string(&device.browser_version, 1, 256, "browser version")?;
    bounded_string(&device.extension_version, 1, 256, "extension version")?;
    bounded_string(
        &device.connection_generation,
        1,
        512,
        "browser connection generation",
    )?;
    if let Some(state_generation) = &device.state_generation {
        bounded_string(state_generation, 1, 512, "browser state generation")?;
    }
    validate_tabs(tabs)
}

/// Validate the extension's own fields and bound the page-supplied ones. A
/// page title or address is chosen by whatever site a tab shows, so an
/// oversized one is clamped (or makes that one tab uncontrollable) instead of
/// failing the whole profile connection, which would also fail every
/// reconnect for as long as the tab stays open.
fn validate_tabs(tabs: &mut [AttachedTab]) -> Result<(), BrowserBridgeError> {
    if tabs.len() > MAX_TABS_PER_PROFILE {
        return Err(BrowserBridgeError::Protocol(
            "attached browser tab inventory is too large".to_string(),
        ));
    }
    for tab in tabs {
        bounded_string(&tab.id, 1, 512, "browser tab id")?;
        if tab.controllable == tab.unavailable_reason.is_some() {
            return Err(BrowserBridgeError::Protocol(
                "unavailable reason must exist exactly when a tab is not controllable".to_string(),
            ));
        }
        if tab.title.len() > MAX_TAB_TITLE_BYTES {
            let length = truncate_utf8(&tab.title, MAX_TAB_TITLE_BYTES).len();
            tab.title.truncate(length);
        }
        if tab
            .url
            .as_ref()
            .is_some_and(|url| url.len() > MAX_TAB_URL_BYTES)
        {
            tab.url = None;
            tab.controllable = false;
            tab.unavailable_reason = Some(TAB_URL_TOO_LONG.to_string());
        }
        if tab.url.as_ref().is_some_and(String::is_empty) {
            tab.url = None;
        }
    }
    Ok(())
}

fn bounded_string(
    value: &str,
    min: usize,
    max: usize,
    label: &str,
) -> Result<(), BrowserBridgeError> {
    if value.len() < min || value.len() > max {
        return Err(BrowserBridgeError::Protocol(format!(
            "{label} length is outside {min}..={max}"
        )));
    }
    Ok(())
}

async fn read_json_frame<R, T>(reader: &mut R, max_bytes: usize) -> Result<T, BrowserBridgeError>
where
    R: AsyncRead + Unpin,
    T: for<'de> Deserialize<'de>,
{
    let bytes = read_native_frame_bounded(reader, max_bytes)
        .await?
        .ok_or_else(|| {
            BrowserBridgeError::Protocol("native host closed before auth".to_string())
        })?;
    Ok(serde_json::from_slice(&bytes)?)
}

#[cfg(test)]
async fn read_native_frame<R>(reader: &mut R) -> Result<Option<Vec<u8>>, BrowserBridgeError>
where
    R: AsyncRead + Unpin,
{
    read_native_frame_bounded(reader, MAX_RESPONSE_MESSAGE_BYTES).await
}

async fn read_native_frame_bounded<R>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<Vec<u8>>, BrowserBridgeError>
where
    R: AsyncRead + Unpin,
{
    let mut header = [0_u8; 4];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error.into()),
    }
    let length = u32::from_ne_bytes(header) as usize;
    if length == 0 || length > max_bytes {
        return Err(BrowserBridgeError::Protocol(format!(
            "native message length {length} is invalid"
        )));
    }
    let mut bytes = vec![0; length];
    reader.read_exact(&mut bytes).await?;
    Ok(Some(bytes))
}

#[cfg(test)]
async fn write_native_frame<W>(writer: &mut W, bytes: &[u8]) -> Result<(), BrowserBridgeError>
where
    W: AsyncWrite + Unpin,
{
    write_native_frame_bounded(writer, bytes, MAX_RESPONSE_MESSAGE_BYTES).await
}

async fn write_native_frame_bounded<W>(
    writer: &mut W,
    bytes: &[u8],
    max_bytes: usize,
) -> Result<(), BrowserBridgeError>
where
    W: AsyncWrite + Unpin,
{
    if bytes.is_empty() || bytes.len() > max_bytes {
        return Err(BrowserBridgeError::Protocol(
            "outbound native message length is invalid".to_string(),
        ));
    }
    let length = u32::try_from(bytes.len())
        .map_err(|_| BrowserBridgeError::Protocol("native message is too large".to_string()))?;
    writer.write_all(&length.to_ne_bytes()).await?;
    writer.write_all(bytes).await?;
    writer.flush().await?;
    Ok(())
}

#[cfg(test)]
fn read_native_frame_sync<R>(reader: &mut R) -> Result<Option<Vec<u8>>, BrowserBridgeError>
where
    R: std::io::Read,
{
    read_native_frame_sync_bounded(reader, MAX_RESPONSE_MESSAGE_BYTES)
}

fn read_native_frame_sync_bounded<R>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<Vec<u8>>, BrowserBridgeError>
where
    R: std::io::Read,
{
    let mut header = [0_u8; 4];
    let mut read = 0;
    while read < header.len() {
        let count = reader.read(&mut header[read..])?;
        if count == 0 {
            if read == 0 {
                return Ok(None);
            }
            return Err(BrowserBridgeError::Protocol(
                "native message ended inside its length header".to_string(),
            ));
        }
        read += count;
    }
    let length = u32::from_ne_bytes(header) as usize;
    if length == 0 || length > max_bytes {
        return Err(BrowserBridgeError::Protocol(format!(
            "native message length {length} is invalid"
        )));
    }
    let mut bytes = vec![0; length];
    reader.read_exact(&mut bytes)?;
    Ok(Some(bytes))
}

#[cfg(test)]
fn write_native_frame_sync<W>(writer: &mut W, bytes: &[u8]) -> Result<(), BrowserBridgeError>
where
    W: std::io::Write,
{
    write_native_frame_sync_bounded(writer, bytes, MAX_RESPONSE_MESSAGE_BYTES)
}

fn write_native_frame_sync_bounded<W>(
    writer: &mut W,
    bytes: &[u8],
    max_bytes: usize,
) -> Result<(), BrowserBridgeError>
where
    W: std::io::Write,
{
    if bytes.is_empty() || bytes.len() > max_bytes {
        return Err(BrowserBridgeError::Protocol(
            "outbound native message length is invalid".to_string(),
        ));
    }
    let length = u32::try_from(bytes.len())
        .map_err(|_| BrowserBridgeError::Protocol("native message is too large".to_string()))?;
    writer.write_all(&length.to_ne_bytes())?;
    writer.write_all(bytes)?;
    writer.flush()?;
    Ok(())
}

fn random_opaque(bytes: usize) -> String {
    let mut value = vec![0_u8; bytes];
    OsRng.fill_bytes(&mut value);
    URL_SAFE_NO_PAD.encode(value)
}

fn authority_path(config_dir: &Path) -> PathBuf {
    config_dir.join(AUTHORITY_FILE)
}

fn write_authority(
    config_dir: &Path,
    authority: &BridgeAuthority,
) -> Result<PathBuf, BrowserBridgeError> {
    std::fs::create_dir_all(config_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(config_dir, std::fs::Permissions::from_mode(0o700))?;
    }
    let destination = authority_path(config_dir);
    let temporary = config_dir.join(format!(".{AUTHORITY_FILE}.{}.tmp", random_opaque(8)));
    let body = serde_json::to_vec(authority)?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    file.write_all(&body)?;
    file.sync_all()?;
    #[cfg(windows)]
    if destination.exists() {
        std::fs::remove_file(&destination)?;
    }
    std::fs::rename(&temporary, &destination)?;
    Ok(destination)
}

fn write_public_atomic(destination: &Path, body: &[u8]) -> Result<(), BrowserBridgeError> {
    let parent = destination.parent().ok_or_else(|| {
        BrowserBridgeError::Protocol("native-host manifest has no parent directory".to_string())
    })?;
    let temporary = parent.join(format!(".{NATIVE_HOST_NAME}.{}.tmp", random_opaque(8)));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o644);
    }
    let mut file = options.open(&temporary)?;
    let result = file.write_all(body).and_then(|()| file.sync_all());
    drop(file);
    let result = result.and_then(|()| std::fs::rename(&temporary, destination));
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result.map_err(Into::into)
}

fn read_authority(path: &Path) -> Result<BridgeAuthority, BrowserBridgeError> {
    Ok(serde_json::from_slice(&std::fs::read(path)?)?)
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::{authority_path, read_authority, read_native_frame, write_native_frame};
    use std::path::Path;
    use tokio::net::TcpStream;

    /// Connects one authenticated extension to the bridge in `config_dir` and
    /// waits for its ready frame. `state_generation` is omitted for an older
    /// extension.
    pub(crate) async fn connect_extension(
        config_dir: &Path,
        device_id: &str,
        connection_generation: &str,
        state_generation: Option<&str>,
    ) -> TcpStream {
        let authority = read_authority(&authority_path(config_dir)).expect("authority");
        let mut socket = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, authority.port))
            .await
            .expect("connect");
        let auth = serde_json::json!({
            "type": "authenticate", "protocolVersion": 1, "role": "extension",
            "token": authority.token
        });
        write_native_frame(&mut socket, &serde_json::to_vec(&auth).expect("auth"))
            .await
            .expect("write auth");
        let mut device = serde_json::json!({
            "id": device_id, "name": "Chrome profile", "profileLabel": null,
            "browserName": "Chrome", "browserVersion": "151.0.0.0", "extensionVersion": "1.0.0",
            "platform": "linux", "architecture": "x64",
            "connectionGeneration": connection_generation, "inventoryRevision": 1,
            "capabilities": {
                "tabInventory": true, "debuggerAttachment": true, "semanticObservation": true,
                "screenshots": true, "liveFrames": true, "humanInput": true, "diagnostics": true,
                "rawCdp": false, "linkedComputer": true
            }
        });
        if let Some(state) = state_generation {
            device["stateGeneration"] = serde_json::json!(state);
        }
        let hello = serde_json::json!({
            "type": "hello", "protocolVersion": 1, "device": device, "tabs": []
        });
        write_native_frame(&mut socket, &serde_json::to_vec(&hello).expect("hello"))
            .await
            .expect("write hello");
        let ready = read_native_frame(&mut socket)
            .await
            .expect("ready")
            .expect("ready frame");
        let ready: serde_json::Value = serde_json::from_slice(&ready).expect("ready json");
        assert_eq!(ready["type"], "ready");
        socket
    }
}

#[cfg(test)]
mod tests;
