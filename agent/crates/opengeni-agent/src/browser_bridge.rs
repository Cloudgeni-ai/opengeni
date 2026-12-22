//! Local Chrome-extension bridge for attached, already-running browser profiles.
//!
//! Chrome starts one Native Messaging host process per extension connection. The
//! host is deliberately only a bounded stdio↔loopback proxy; this long-running
//! agent process owns authentication, profile/tab inventory, connection fencing,
//! and eventually command routing. A browser profile is a live endpoint, never a
//! reusable [`BrowserIdentity`](https://docs.opengeni.ai/) state snapshot.

mod framing;
mod host_manifests;
mod inventory;
mod messages;
mod native_host;
mod server;

#[cfg(test)]
use std::path::Path;
use std::time::Duration;

#[cfg(test)]
use self::framing::{authority_path, read_authority};
#[cfg(test)]
use self::framing::{read_native_frame, write_native_frame};
pub use self::host_manifests::{install_native_host_manifests, remove_native_host_manifests_for};
pub use self::inventory::BrowserBridgeInventory;
pub use self::native_host::{
    extension_ids_from_env, is_native_host_invocation, native_host_config_dir, native_host_home,
    run_native_host,
};
pub use self::server::BrowserBridgeServer;
#[cfg(test)]
use tokio::net::TcpStream;

const BRIDGE_PROTOCOL_VERSION: u32 = 1;
const AUTHORITY_FILE: &str = "browser-bridge-authority.json";
const NATIVE_HOST_NAME: &str = "ai.opengeni.browser";
const EXTENSION_ID: &str = "imdmcebcclhibdfolbokjbiibpcnpbel";
const STORE_EXTENSION_ID: &str = "phpmmcbeelfkcinjfbbggegjdcdmnnch";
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
