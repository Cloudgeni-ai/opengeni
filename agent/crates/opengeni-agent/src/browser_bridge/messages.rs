//! The messages exchanged between the extension, the native host and the agent.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct BridgeAuthority {
    pub(super) protocol_version: u32,
    pub(super) port: u16,
    pub(super) token: String,
    pub(super) pid: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Authenticate {
    pub(super) protocol_version: u32,
    #[serde(rename = "type")]
    pub(super) kind: String,
    pub(super) role: BridgeRole,
    pub(super) token: String,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum BridgeRole {
    Extension,
    Controller,
}

// Extension messages ignore fields this agent does not know. The extension
// updates from its store independently of the agent; a newer extension adding
// a field must never be locked out by an older agent.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)] // Mirrors the public capability bitmap exactly.
pub(super) struct ExtensionCapabilities {
    pub(super) tab_inventory: bool,
    pub(super) debugger_attachment: bool,
    pub(super) semantic_observation: bool,
    pub(super) screenshots: bool,
    pub(super) live_frames: bool,
    pub(super) human_input: bool,
    pub(super) diagnostics: bool,
    pub(super) raw_cdp: bool,
    pub(super) linked_computer: bool,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum ExtensionPlatform {
    Linux,
    Macos,
    Windows,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum ExtensionArchitecture {
    X64,
    Arm64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExtensionDevice {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) profile_label: Option<String>,
    pub(super) browser_name: String,
    pub(super) browser_version: String,
    pub(super) extension_version: String,
    pub(super) platform: ExtensionPlatform,
    pub(super) architecture: ExtensionArchitecture,
    pub(super) connection_generation: String,
    /// The extension's live-state generation: one value for the lifetime of
    /// its background worker, reused by every native reconnect. Chrome keeps
    /// tab ids and debugger attachments across those reconnects, so the
    /// control plane's placement stays the same while the per-port
    /// `connection_generation` keeps fencing this transport. Older extensions
    /// omit it; their placement then changes with every connection.
    #[serde(default)]
    pub(super) state_generation: Option<String>,
    pub(super) inventory_revision: u64,
    pub(super) capabilities: ExtensionCapabilities,
}

impl ExtensionDevice {
    /// The generation the control plane binds sessions to.
    pub(super) fn placement_generation(&self) -> &str {
        self.state_generation
            .as_deref()
            .unwrap_or(&self.connection_generation)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExtensionProfileMetadata {
    pub(super) profile_label: Option<String>,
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
pub(super) enum ExtensionMessage {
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
pub(super) enum NativeHostClosingReason {
    #[serde(rename = "browser_closed_port")]
    ClosedPort,
    #[serde(rename = "browser_message_invalid")]
    MessageInvalid,
    #[serde(rename = "browser_output_failed")]
    OutputFailed,
}

#[derive(Serialize)]
pub(super) struct NativeHostClosing<'a> {
    #[serde(rename = "type")]
    pub(super) kind: &'static str,
    pub(super) reason: NativeHostClosingReason,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) detail: Option<&'a str>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BridgeWireError {
    pub(super) code: String,
    pub(super) message: String,
    pub(super) retryable: bool,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum ControllerMessage {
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
pub(super) struct ExtensionCommand<'a> {
    #[serde(rename = "type")]
    pub(super) kind: &'static str,
    pub(super) protocol_version: u32,
    pub(super) request_id: &'a str,
    pub(super) device_id: &'a str,
    pub(super) connection_generation: &'a str,
    pub(super) payload: &'a serde_json::Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExtensionReady<'a> {
    #[serde(rename = "type")]
    pub(super) kind: &'static str,
    pub(super) protocol_version: u32,
    pub(super) device_id: &'a str,
    pub(super) connection_generation: &'a str,
}

#[derive(Debug)]
pub(super) struct ExtensionCommandResult {
    pub(super) payload: Option<serde_json::Value>,
    pub(super) error: Option<BridgeWireError>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ControllerResponse<'a> {
    #[serde(rename = "type")]
    pub(super) kind: &'static str,
    pub(super) protocol_version: u32,
    pub(super) request_id: &'a str,
    pub(super) device_id: &'a str,
    pub(super) connection_generation: &'a str,
    pub(super) ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) payload: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) error: Option<BridgeWireError>,
}
