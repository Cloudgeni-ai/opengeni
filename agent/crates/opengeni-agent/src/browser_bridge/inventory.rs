//! The attached browser profiles, their tabs and their pending commands.

use crate::uploads::update_drain::{UpdateDrain, WorkReservation};
use opengeni_agent_proto::v1;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::sync::{Arc, RwLock};
use std::time::{Instant, SystemTime};
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, info};

use super::messages::{
    AttachedTab, BridgeWireError, ExtensionArchitecture, ExtensionCommand, ExtensionCommandResult,
    ExtensionDevice, ExtensionPlatform, ExtensionProfileMetadata, NativeHostClosingReason,
};
use super::native_host::truncate_utf8;
use super::server::{bounded_string, validate_device, validate_tabs};
use super::{
    BrowserBridgeError, BRIDGE_PROTOCOL_VERSION, COMMAND_TIMEOUT, LATE_RESULT_GRACE,
    MAX_ATTACHED_PROFILES, MAX_COMMAND_MESSAGE_BYTES, MAX_CONNECTION_END_DETAIL_BYTES,
    MAX_DEBUGGER_HOLDER_TABS, MAX_PENDING_COMMANDS, MAX_RECORDED_CONNECTION_ENDS,
};

/// Reading buffered debugger events changes nothing in the browser. Every live
/// attached connection polls continuously, so treating a poll as accepted work
/// would keep a self-update waiting for as long as any connection exists, and
/// refusing one during an idle probe would break every event stream.
pub(super) fn is_passive_request(payload: &serde_json::Value) -> bool {
    payload.get("type").and_then(serde_json::Value::as_str) == Some("debugger.poll")
}

pub(super) struct PendingCommand {
    pub(super) device_id: String,
    pub(super) connection_generation: String,
    pub(super) settle:
        Option<oneshot::Sender<Result<ExtensionCommandResult, BrowserBridgeRequestFailure>>>,
    /// Physical work the extension may still be doing. Released when the
    /// result arrives, the port ends, or the extension has had
    /// `LATE_RESULT_GRACE` past the caller's timeout to answer.
    pub(super) reservation: Option<WorkReservation>,
}

pub(super) struct ControllerReply {
    pub(super) bytes: Vec<u8>,
    // PendingCommand independently retains physical work through a late result.
    // An undeliverable reply must not permanently poison update admission.
    pub(super) _reservation: Option<WorkReservation>,
}

#[derive(Debug, Clone, Copy)]
pub(super) enum BrowserBridgeRequestFailure {
    Unavailable,
    Fenced,
}

#[derive(Clone)]
pub(super) struct ConnectedProfile {
    pub(super) device: ExtensionDevice,
    pub(super) tabs: Vec<AttachedTab>,
    pub(super) outbound: mpsc::Sender<Vec<u8>>,
    pub(super) connected_at: Instant,
}

pub(super) struct InventoryState {
    pub(super) bridge_generation: String,
    pub(super) revision: u64,
    pub(super) profiles: BTreeMap<String, ConnectedProfile>,
    pub(super) pending: HashMap<String, PendingCommand>,
    pub(super) connection_ends: VecDeque<v1::AttachedBrowserConnectionEnd>,
    pub(super) debugger_holders: HashMap<DebuggerTab, DebuggerHolders>,
}

impl InventoryState {
    pub(super) fn new(bridge_generation: String) -> Self {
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
pub(super) struct DebuggerTab {
    pub(super) device_id: String,
    pub(super) placement_generation: String,
    pub(super) tab: String,
}

/// The controller processes using the extension's one debugger attachment to
/// a tab. Chrome keeps one attachment per tab for the extension, so a
/// controller's release detaches it only when no other controller holds it.
#[derive(Debug)]
pub(super) struct DebuggerHolders {
    /// The extension's number for the attachment the holders use; a new
    /// attachment (Chrome ended the old one) starts a new set of holders.
    pub(super) attachment: Option<serde_json::Value>,
    pub(super) tab_id: serde_json::Value,
    pub(super) holders: BTreeSet<String>,
}

/// Why this bridge saw one extension connection end.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ConnectionEnd {
    pub(super) reason: v1::AttachedBrowserConnectionEndReason,
    pub(super) detail: Option<String>,
}

impl ConnectionEnd {
    /// Classify the end of one native-host connection from the host's own
    /// closing report (if it sent one) and how the agent's read loop ended.
    pub(super) fn observe(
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
    pub(super) state: Arc<RwLock<InventoryState>>,
    pub(super) update_drain: Arc<UpdateDrain>,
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
    pub(super) async fn controller_request(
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

    pub(super) async fn request(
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
    pub(super) fn stop_counting_late_command(&self, request_id: &str, connection_generation: &str) {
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

    pub(super) fn register(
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

    pub(super) fn update(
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

    pub(super) fn disconnect(
        &self,
        device_id: &str,
        connection_generation: &str,
        end: ConnectionEnd,
    ) {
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

    pub(super) fn settle_command(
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

    pub(super) fn cancel_request(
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
pub(super) fn notify_pending_for_profile(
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

pub(super) fn announcement(profile: &ConnectedProfile) -> v1::AttachedBrowserDeviceAnnouncement {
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
