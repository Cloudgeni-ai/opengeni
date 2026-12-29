//! The native-messaging host process a browser starts, relaying between the extension and the agent.

use serde::{Deserialize, Serialize};
use std::net::Shutdown;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tracing::warn;

use super::framing::{
    authority_path, read_authority, read_native_frame_sync_bounded, write_native_frame_sync_bounded,
};
use super::host_manifests::read_native_host_config;
use super::messages::{NativeHostClosing, NativeHostClosingReason};
use super::{
    BrowserBridgeError, BRIDGE_PROTOCOL_VERSION, EXTENSION_ID, MAX_AUTH_MESSAGE_BYTES,
    MAX_COMMAND_MESSAGE_BYTES, MAX_CONNECTION_END_DETAIL_BYTES, MAX_RESPONSE_MESSAGE_BYTES,
};

/// Comma-separated IDs of a product's own Chrome extensions (its branded build
/// of the attached-browser extension), set by the desktop app or installer
/// that registers this agent. Chrome lets them reach the agent too.
pub const EXTENSION_IDS_ENV: &str = "OPENGENI_AGENT_BROWSER_EXTENSION_IDS";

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

pub(super) fn is_extension_origin(origin: &str) -> bool {
    origin
        .strip_prefix("chrome-extension://")
        .and_then(|rest| rest.strip_suffix('/'))
        .is_some_and(is_extension_id)
}

/// Chrome extension IDs are 32 letters from `a` to `p`.
pub(super) fn is_extension_id(id: &str) -> bool {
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

pub(super) fn parse_extension_ids(value: &str) -> Vec<String> {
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

pub(super) fn extension_origin() -> String {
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
pub(super) fn connect_native_host(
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

pub(super) fn authenticate_native_host(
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
pub(super) fn relay_native_host<I, O>(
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
pub(super) enum AgentUnavailableReason {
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
pub(super) struct AgentUnavailable<'a> {
    #[serde(rename = "type")]
    pub(super) kind: &'static str,
    pub(super) protocol_version: u32,
    pub(super) reason: AgentUnavailableReason,
    /// The running agent's version. Only the running agent sends it: a native
    /// host is the installed program, which may already be newer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) agent_version: Option<&'static str>,
    pub(super) detail: &'a str,
}

pub(super) fn agent_unavailable_frame(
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
pub(super) fn write_agent_unavailable_sync<W: std::io::Write>(
    browser_output: &mut W,
    reason: AgentUnavailableReason,
    detail: &str,
) {
    let frame = agent_unavailable_frame(reason, None, detail);
    let _ = write_native_frame_sync_bounded(browser_output, &frame, MAX_COMMAND_MESSAGE_BYTES);
}

/// Which side is outdated when a hello names another bridge protocol version.
/// Read before the full hello, whose shape belongs to that version.
pub(super) fn hello_version_refusal(bytes: &[u8]) -> Option<AgentUnavailableReason> {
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

pub(super) fn send_native_host_closing(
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

pub(super) fn truncate_utf8(value: &str, max_bytes: usize) -> &str {
    if value.len() <= max_bytes {
        return value;
    }
    let mut end = max_bytes;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    &value[..end]
}
