//! The local bridge server that extensions and controllers connect to.

use crate::uploads::update_drain::UpdateDrain;
use std::future::Future;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tracing::{debug, warn};

use super::framing::{
    random_opaque, read_authority, read_json_frame, read_native_frame_bounded, write_authority,
    write_native_frame_bounded,
};
use super::inventory::{
    is_passive_request, BrowserBridgeInventory, ConnectionEnd, ControllerReply, InventoryState,
};
use super::messages::{
    AttachedTab, Authenticate, BridgeAuthority, BridgeRole, BridgeWireError, ControllerMessage,
    ControllerResponse, ExtensionCommandResult, ExtensionDevice, ExtensionMessage, ExtensionReady,
    NativeHostClosingReason,
};
use super::native_host::{
    agent_unavailable_frame, hello_version_refusal, truncate_utf8, AgentUnavailableReason,
};
use super::{
    BrowserBridgeError, BRIDGE_PROTOCOL_VERSION, MAX_AUTH_MESSAGE_BYTES, MAX_COMMAND_MESSAGE_BYTES,
    MAX_DEBUGGER_HOLDER_BYTES, MAX_RESPONSE_MESSAGE_BYTES, MAX_TABS_PER_PROFILE,
    MAX_TAB_TITLE_BYTES, MAX_TAB_URL_BYTES, TAB_URL_TOO_LONG,
};

/// Long-running loopback server owned by the main agent process.
pub struct BrowserBridgeServer {
    pub(super) inventory: BrowserBridgeInventory,
    pub(super) shutdown: watch::Sender<bool>,
    pub(super) task: JoinHandle<Result<(), BrowserBridgeError>>,
    pub(super) authority_path: PathBuf,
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

/// How long to wait after a failed accept, so a lasting failure does not spin.
const ACCEPT_RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(1);

/// The next peer, however many accepts fail first. A failure such as running
/// out of file handles passes, and ending the loop for it would leave Chrome
/// disconnected until the agent restarts.
pub(super) async fn accept_peer<Accept, Accepting>(mut accept: Accept) -> (TcpStream, SocketAddr)
where
    Accept: FnMut() -> Accepting,
    Accepting: Future<Output = std::io::Result<(TcpStream, SocketAddr)>>,
{
    loop {
        match accept().await {
            Ok(peer) => return peer,
            Err(error) => {
                warn!(%error, "attached browser bridge could not accept a connection; retrying");
                tokio::time::sleep(ACCEPT_RETRY_DELAY).await;
            }
        }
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
            (socket, peer) = accept_peer(|| listener.accept()) => {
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

pub(super) async fn serve_bridge_connection(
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
pub(super) async fn serve_extension<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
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

pub(super) async fn serve_controller(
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

pub(super) fn controller_response<'a>(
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

pub(super) fn bridge_wire_error(error: &BrowserBridgeError) -> BridgeWireError {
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

pub(super) fn validate_device(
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
pub(super) fn validate_tabs(tabs: &mut [AttachedTab]) -> Result<(), BrowserBridgeError> {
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

pub(super) fn bounded_string(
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
