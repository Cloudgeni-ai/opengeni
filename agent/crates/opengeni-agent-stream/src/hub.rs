//! The relay hub: the agent's [`StreamRegistry`] implementation.
//!
//! [`RelayHub`] is what the agent supervisor wires into the platform
//! (`NativePlatform::with_stream_registry`). When the control plane resolves a
//! stream port (`pty_open` / `desktop_ensure`), the platform hands the hub a
//! freshly-allocated PTY or the desktop backend; the hub:
//!
//! 1. mints a [`StreamChannel`] descriptor (a fresh `channel_id`, the channel key,
//!    the kind + port),
//! 2. opens a [`RelayChannel`] (dials the relay, registers as the producing AGENT,
//!    presenting the agent's relay token),
//! 3. spawns the matching pump ([`crate::pty_pump`] / [`crate::framebuffer_pump`])
//!    as a supervised background task that auto-reconnects + resumes on a relay
//!    blip (§10.6),
//! 4. returns the channel descriptor the control plane mints the viewer `ogs_`
//!    token against + returns to the browser.
//!
//! # The two tokens (a documented seam for M8b)
//!
//! The relay pairs a *producer* (agent) registration with a *consumer* (viewer)
//! attach by the channel key `{workspaceId, agentId, port}`. The viewer presents
//! the control-plane-minted scoped `ogs_` token (`mintStreamToken`); the AGENT
//! presents its enrollment-scoped relay token here. The proto `StreamOpen.token`
//! carries whichever side is registering. M8b's relay MUST validate BOTH sides'
//! tokens and only splice a producer↔consumer pair when the keys match and both
//! tokens pass (see the crate-level relay-dial protocol doc).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use async_trait::async_trait;
use opengeni_agent_platform::{
    spawn_pty, DesktopBackend, PlatformError, PlatformResult, PtyProcess, StreamRegistry,
};
use opengeni_agent_proto::v1::{
    self, DesktopEnsureRequest, PtyOpenRequest, PtyOpenResponse, StreamChannel,
};
use tokio::sync::{mpsc, oneshot, Mutex as AsyncMutex};

use crate::activity::StreamActivity;
use crate::backoff::ChannelBackoff;
use crate::browser_pump;
use crate::channel::{ChannelConfig, RelayChannel};
use crate::credential::RelayCredential;
use crate::framebuffer_pump::{self, InputPolicy};
use crate::pty_pump::{self, PtyCommand, PtyControlTx};

/// The control-channel buffer per PTY (write/resize/close commands).
const PTY_COMMAND_BUFFER: usize = 32;

/// How long `register_pty`/`register_desktop` wait for the spawned pump to confirm
/// it is LIVE and has buffered its first real byte(s)/frame before giving up. The
/// mint is gated on this so a consumer dialing the minted URL always finds
/// replayable bytes; on a timeout the op returns a typed error rather than minting a
/// dead URL (or hanging forever). Generous enough for a cold Xvfb/X11 to settle and
/// a login shell to print a prompt, tight enough that a wedged pump fails the mint
/// fast. A browser frame pump is ready once browserd has opened its subscription,
/// since a busy page sends its first frame only once it answers.
const PUMP_READY_TIMEOUT: Duration = Duration::from_secs(5);

/// The logical port a PTY (terminal) stream maps to. Mirrors the in-box ttyd port
/// the existing terminal-server uses, so `resolveExposedPort(7681)` addresses it.
pub const PTY_STREAM_PORT: u32 = 7681;
/// The logical port a desktop (framebuffer) stream maps to (the noVNC port).
pub const DESKTOP_STREAM_PORT: u32 = 6080;
const BROWSER_STREAM_PORT_START: u32 = 20_000;
const BROWSER_STREAM_PORT_END: u32 = 65_535;

/// Configuration for the relay hub: the agent identity, its relay credential,
/// and its consent policy.
#[derive(Debug, Clone)]
pub struct RelayHubConfig {
    /// The workspace this agent is scoped to (the channel key + token scope).
    pub workspace_id: String,
    /// The agent (machine) id.
    pub agent_id: String,
    /// The relay address and the agent's producer token, presented on each
    /// producer registration: fixed by a Connected Machine's enrollment, or
    /// handed to a compute sandbox's agent by its host and replaced before it
    /// expires. Never logged. The viewer's `ogs_` token is a SEPARATE
    /// control-plane mint (see the module + crate docs).
    pub credential: RelayCredential,
    /// Whether the user consented to screen-control (computer-use input). When
    /// false, desktop channels are view-only (inbound input is dropped).
    pub allow_screen_control: bool,
}

/// The agent-side relay hub. Cheap to clone (an `Arc` over the immutable config +
/// the shared PTY control table), so it can be shared with the platform and spawned
/// tasks.
#[derive(Clone)]
pub struct RelayHub {
    config: Arc<RelayHubConfig>,
    /// Live PTYs by `pty_id`, each with the control-channel sender the
    /// `pty_write`/`pty_resize`/`pty_close` ops reach. Entries are removed when the
    /// pump ends.
    ptys: Arc<Mutex<HashMap<String, PtyControlTx>>>,
    /// Idempotent terminal scopes → their live PTY/channel. The value is removed
    /// when the PTY pump exits. A scope is supplied by the control plane's durable
    /// Opengeni session identity; explicit unscoped `pty_open` remains create-new.
    pty_scopes: Arc<Mutex<HashMap<String, ScopedPty>>>,
    /// Per-scope singleflight locks. Weak values make the lock table self-pruning:
    /// it does not retain one allocation for every historical session forever.
    pty_scope_locks: Arc<Mutex<HashMap<String, Weak<AsyncMutex<()>>>>>,
    /// Allocated logical relay ports for browser frame subscriptions. They are
    /// routing handles, not listening TCP ports.
    browser_ports: Arc<Mutex<HashSet<u32>>>,
    /// When each open channel last carried traffic.
    activity: StreamActivity,
}

#[derive(Clone)]
struct ScopedPty {
    response: PtyOpenResponse,
    descriptor: tokio::sync::watch::Receiver<Option<StreamChannel>>,
}

impl ScopedPty {
    async fn response(mut self) -> PlatformResult<PtyOpenResponse> {
        let descriptor = tokio::time::timeout(
            PUMP_READY_TIMEOUT,
            self.descriptor.wait_for(Option::is_some),
        )
        .await
        .map_err(|_| PlatformError::stream("terminal relay is reconnecting", true))?
        .map_err(|_| PlatformError::stream("terminal relay ended during reconnect", true))?;
        Ok(PtyOpenResponse {
            pty_id: self.response.pty_id.clone(),
            channel: descriptor.clone(),
        })
    }
}

impl std::fmt::Debug for RelayHub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayHub")
            .field("workspace_id", &self.config.workspace_id)
            .field("agent_id", &self.config.agent_id)
            .field("live_ptys", &self.ptys.lock().map_or(0, |m| m.len()))
            .finish_non_exhaustive()
    }
}

impl RelayHub {
    /// Builds a hub over the static config.
    #[must_use]
    pub fn new(config: RelayHubConfig) -> Self {
        Self {
            config: Arc::new(config),
            ptys: Arc::new(Mutex::new(HashMap::new())),
            pty_scopes: Arc::new(Mutex::new(HashMap::new())),
            pty_scope_locks: Arc::new(Mutex::new(HashMap::new())),
            browser_ports: Arc::new(Mutex::new(HashSet::new())),
            activity: StreamActivity::new(),
        }
    }

    /// When the hub's open channels last carried traffic: what the agent
    /// reports as streams in use.
    #[must_use]
    pub fn activity(&self) -> &StreamActivity {
        &self.activity
    }

    /// Builds a [`StreamChannel`] descriptor for `(kind, port)` with a fresh
    /// channel id.
    fn descriptor(&self, kind: v1::StreamKind, port: u32) -> StreamChannel {
        StreamChannel {
            channel_id: new_channel_id(),
            workspace_id: self.config.workspace_id.clone(),
            agent_id: self.config.agent_id.clone(),
            kind: kind as i32,
            port,
            relay_route: None,
        }
    }

    /// The channel config (descriptor, credential, activity stamp) for a
    /// descriptor.
    fn channel_config(&self, channel: StreamChannel) -> ChannelConfig {
        ChannelConfig {
            channel,
            credential: self.config.credential.clone(),
            activity: self.activity.track(),
        }
    }

    fn scope_lock(&self, scope_id: &str) -> Arc<AsyncMutex<()>> {
        let mut locks = self
            .pty_scope_locks
            .lock()
            .expect("pty scope lock table poisoned");
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(scope_id).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(AsyncMutex::new(()));
        locks.insert(scope_id.to_string(), Arc::downgrade(&lock));
        lock
    }

    /// Returns the scoped PTY only while its pump/control sender is still live.
    /// A stale scope entry is removed eagerly so the next ensure can recreate it.
    fn live_scoped_pty(&self, scope_id: &str) -> Option<ScopedPty> {
        let response = self
            .pty_scopes
            .lock()
            .ok()
            .and_then(|scopes| scopes.get(scope_id).cloned())?;
        let live = self
            .ptys
            .lock()
            .ok()
            .and_then(|ptys| ptys.get(&response.response.pty_id).cloned())
            .is_some_and(|sender| !sender.is_closed());
        if live {
            return Some(response);
        }
        if let Ok(mut scopes) = self.pty_scopes.lock() {
            if scopes
                .get(scope_id)
                .is_some_and(|candidate| candidate.response.pty_id == response.response.pty_id)
            {
                scopes.remove(scope_id);
            }
        }
        None
    }

    async fn register_pty_scoped(
        &self,
        process: PtyProcess,
        scope_id: Option<String>,
    ) -> PlatformResult<PtyOpenResponse> {
        let descriptor = self.descriptor(v1::StreamKind::Pty, PTY_STREAM_PORT);
        let config = self.channel_config(descriptor.clone());
        let channel = RelayChannel::register(config)
            .await
            .map_err(stream_to_platform)?;
        let pty_id = descriptor.channel_id.clone();
        let response = PtyOpenResponse {
            pty_id: pty_id.clone(),
            channel: Some(channel.channel().clone()),
        };

        let (cmd_tx, cmd_rx) = mpsc::channel::<PtyCommand>(PTY_COMMAND_BUFFER);
        if let Ok(mut ptys) = self.ptys.lock() {
            ptys.insert(pty_id.clone(), cmd_tx);
        }
        if let Some(scope_id) = scope_id.as_ref() {
            if let Ok(mut scopes) = self.pty_scopes.lock() {
                scopes.insert(
                    scope_id.clone(),
                    ScopedPty {
                        response: response.clone(),
                        descriptor: channel.descriptor_updates(),
                    },
                );
            }
        }

        let (ready_tx, ready_rx) = oneshot::channel();
        spawn_pty_pump(
            process,
            channel,
            cmd_rx,
            pty_id.clone(),
            scope_id.clone(),
            self.ptys.clone(),
            self.pty_scopes.clone(),
            ready_tx,
        );

        await_pump_ready(ready_rx, "pty").await.inspect_err(|_| {
            if let Ok(mut ptys) = self.ptys.lock() {
                ptys.remove(&pty_id);
            }
            if let (Some(scope_id), Ok(mut scopes)) = (scope_id.as_ref(), self.pty_scopes.lock()) {
                if scopes
                    .get(scope_id)
                    .is_some_and(|candidate| candidate.response.pty_id == pty_id)
                {
                    scopes.remove(scope_id);
                }
            }
        })?;

        Ok(response)
    }
}

#[async_trait]
impl StreamRegistry for RelayHub {
    async fn open_pty(
        &self,
        req: &PtyOpenRequest,
        default_shell: &[String],
    ) -> PlatformResult<PtyOpenResponse> {
        if req.scope_id.is_empty() {
            let process = spawn_pty(req, default_shell)?;
            return self.register_pty_scoped(process, None).await;
        }

        // Singleflight only the SAME durable session. Different sessions on one
        // machine open concurrently and receive different PTYs/channels.
        let lock = self.scope_lock(&req.scope_id);
        let _guard = lock.lock().await;
        if let Some(response) = self.live_scoped_pty(&req.scope_id) {
            return response.response().await;
        }
        let process = spawn_pty(req, default_shell)?;
        self.register_pty_scoped(process, Some(req.scope_id.clone()))
            .await
    }

    async fn register_pty(&self, process: PtyProcess) -> PlatformResult<PtyOpenResponse> {
        self.register_pty_scoped(process, None).await
    }

    async fn register_desktop(
        &self,
        desktop: Arc<dyn DesktopBackend>,
        _display: &v1::Display,
        _req: &DesktopEnsureRequest,
    ) -> PlatformResult<StreamChannel> {
        let descriptor = self.descriptor(v1::StreamKind::Desktop, DESKTOP_STREAM_PORT);
        let config = self.channel_config(descriptor.clone());
        let channel = RelayChannel::register(config)
            .await
            .map_err(stream_to_platform)?;

        let descriptor = channel.channel().clone();

        let policy = InputPolicy {
            allow_input: self.config.allow_screen_control,
        };
        // Gate the mint on the framebuffer pump having captured + forwarded its first
        // real frame (retrying a transient first-capture against Xvfb readiness), so
        // a consumer dialing the minted URL immediately replays a frame.
        let (ready_tx, ready_rx) = oneshot::channel();
        spawn_desktop_pump(desktop, channel, policy, ready_tx);
        await_pump_ready(ready_rx, "desktop").await?;

        Ok(descriptor)
    }

    async fn register_browser_frames(
        &self,
        browserd_port: u16,
        req: &v1::BrowserFramesOpenRequest,
    ) -> PlatformResult<StreamChannel> {
        let port = allocate_browser_port(&self.browser_ports)?;
        let descriptor = self.descriptor(v1::StreamKind::Browser, port);
        let config = self.channel_config(descriptor.clone());
        let mut channel = match RelayChannel::register(config).await {
            Ok(channel) => channel,
            Err(error) => {
                release_browser_port(&self.browser_ports, port);
                return Err(stream_to_platform(error));
            }
        };
        let socket = match browser_pump::connect(browserd_port, req).await {
            Ok(socket) => socket,
            Err(error) => {
                channel
                    .close(
                        v1::StreamCloseReason::Normal,
                        "browser frame source unavailable",
                    )
                    .await;
                release_browser_port(&self.browser_ports, port);
                return Err(stream_to_platform(error));
            }
        };
        let descriptor = channel.channel().clone();
        let (ready_tx, ready_rx) = oneshot::channel();
        let browser_ports = self.browser_ports.clone();
        opengeni_agent_platform::spawn_reserved(async move {
            match browser_pump::run(socket, &mut channel, Some(ready_tx)).await {
                Ok(()) => {
                    channel
                        .close(v1::StreamCloseReason::Normal, "browser frame stream closed")
                        .await;
                }
                Err(error) => {
                    tracing::warn!(%error, "browser frame pump ended");
                    channel
                        .close(
                            v1::StreamCloseReason::ProcessExit,
                            "browser frame stream failed",
                        )
                        .await;
                }
            }
            release_browser_port(&browser_ports, port);
        });
        // Ready once browserd has opened the subscription; a page that is
        // busy sends its first frame later. When this stops waiting, the pump
        // ends the subscription, closes the channel and frees its port.
        await_pump_ready(ready_rx, "browser").await?;
        Ok(descriptor)
    }

    async fn register_computer_frames(
        &self,
        browserd_port: u16,
        req: &v1::ComputerFramesOpenRequest,
    ) -> PlatformResult<StreamChannel> {
        let port = allocate_browser_port(&self.browser_ports)?;
        let descriptor = self.descriptor(v1::StreamKind::Computer, port);
        let config = self.channel_config(descriptor.clone());
        let mut channel = match RelayChannel::register(config).await {
            Ok(channel) => channel,
            Err(error) => {
                release_browser_port(&self.browser_ports, port);
                return Err(stream_to_platform(error));
            }
        };
        let socket = match browser_pump::connect_computer(browserd_port, req).await {
            Ok(socket) => socket,
            Err(error) => {
                channel
                    .close(
                        v1::StreamCloseReason::Normal,
                        "computer frame source unavailable",
                    )
                    .await;
                release_browser_port(&self.browser_ports, port);
                return Err(stream_to_platform(error));
            }
        };
        let descriptor = channel.channel().clone();
        let (ready_tx, ready_rx) = oneshot::channel();
        let browser_ports = self.browser_ports.clone();
        opengeni_agent_platform::spawn_reserved(async move {
            match browser_pump::run(socket, &mut channel, Some(ready_tx)).await {
                Ok(()) => {
                    channel
                        .close(
                            v1::StreamCloseReason::Normal,
                            "computer frame stream closed",
                        )
                        .await;
                }
                Err(error) => {
                    tracing::warn!(%error, "computer frame pump ended");
                    channel
                        .close(
                            v1::StreamCloseReason::ProcessExit,
                            "computer frame stream failed",
                        )
                        .await;
                }
            }
            release_browser_port(&browser_ports, port);
        });
        // When this stops waiting, the pump ends the subscription, closes the
        // channel and frees its port.
        await_pump_ready(ready_rx, "computer").await?;
        Ok(descriptor)
    }

    async fn pty_write(&self, pty_id: &str, data: &[u8]) -> PlatformResult<()> {
        let tx = self.pty_sender(pty_id)?;
        tx.send(PtyCommand::Write(data.to_vec()))
            .await
            .map_err(|_| PlatformError::os("pty pump is no longer running"))
    }

    async fn pty_resize(&self, pty_id: &str, cols: u16, rows: u16) -> PlatformResult<()> {
        let tx = self.pty_sender(pty_id)?;
        tx.send(PtyCommand::Resize { cols, rows })
            .await
            .map_err(|_| PlatformError::os("pty pump is no longer running"))
    }

    async fn pty_close(&self, pty_id: &str) -> PlatformResult<i32> {
        let tx = self.pty_sender(pty_id)?;
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        tx.send(PtyCommand::Close(reply_tx))
            .await
            .map_err(|_| PlatformError::os("pty pump is no longer running"))?;
        // The pump replies with the exit code then ends; a dropped reply (pump
        // already gone) is treated as an unknown exit code.
        Ok(reply_rx.await.unwrap_or(-1))
    }
}

impl RelayHub {
    /// Looks up the control sender for an open PTY, or a typed `NotFound`.
    fn pty_sender(&self, pty_id: &str) -> PlatformResult<PtyControlTx> {
        self.ptys
            .lock()
            .ok()
            .and_then(|m| m.get(pty_id).cloned())
            .ok_or_else(|| PlatformError::NotFound(format!("no open pty: {pty_id}")))
    }
}

/// Spawns the supervised PTY pump: run the pump; on a retryable transport drop,
/// reconnect (full-jitter) + resume; stop on a clean PTY exit or a terminal error.
/// De-registers the pty control entry on exit.
#[allow(clippy::too_many_arguments)]
fn spawn_pty_pump(
    mut process: PtyProcess,
    mut channel: RelayChannel,
    mut commands: mpsc::Receiver<PtyCommand>,
    pty_id: String,
    scope_id: Option<String>,
    ptys: Arc<Mutex<HashMap<String, PtyControlTx>>>,
    pty_scopes: Arc<Mutex<HashMap<String, ScopedPty>>>,
    ready: oneshot::Sender<()>,
) {
    opengeni_agent_platform::spawn_reserved(async move {
        // The PTY pump owns reconnects because its reader/writer handles are
        // once-only and must remain alive across every relay transport generation.
        match pty_pump::run(&mut process, &mut channel, &mut commands, Some(ready)).await {
            Ok(()) => {
                channel
                    .close(v1::StreamCloseReason::ProcessExit, "pty exited")
                    .await;
            }
            Err(e) => tracing::error!(error = %e, "pty pump terminal error"),
        }
        let _ = process.kill();
        if let Ok(mut map) = ptys.lock() {
            map.remove(&pty_id);
        }
        if let (Some(scope_id), Ok(mut scopes)) = (scope_id.as_ref(), pty_scopes.lock()) {
            if scopes
                .get(scope_id)
                .is_some_and(|candidate| candidate.response.pty_id == pty_id)
            {
                scopes.remove(scope_id);
            }
        }
    });
}

/// Spawns the supervised desktop framebuffer pump (auto-reconnect + resume).
fn spawn_desktop_pump(
    desktop: Arc<dyn DesktopBackend>,
    mut channel: RelayChannel,
    policy: InputPolicy,
    ready: oneshot::Sender<()>,
) {
    opengeni_agent_platform::spawn_reserved(async move {
        // The readiness signal is fired by the pump on its FIRST run only (after the
        // first frame is captured + forwarded); a reconnect re-enters with `None`.
        let mut ready = Some(ready);
        let mut backoff = ChannelBackoff::standard();
        loop {
            match framebuffer_pump::run(&desktop, &mut channel, policy, ready.take()).await {
                Ok(()) => {
                    channel
                        .close(v1::StreamCloseReason::Normal, "desktop closed")
                        .await;
                    break;
                }
                Err(e) if e.retryable() => {
                    tracing::warn!(error = %e, "desktop relay channel dropped; reconnecting");
                    let reconnected = loop {
                        match channel.reconnect(backoff.next_delay()).await {
                            Err(error) if error.retryable() => {
                                tracing::warn!(%error, "desktop relay reconnect failed");
                            }
                            settled => break settled,
                        }
                    };
                    if let Err(error) = reconnected {
                        tracing::error!(%error, "desktop relay reconnect refused");
                        break;
                    }
                    backoff.reset();
                }
                Err(e) => {
                    tracing::error!(error = %e, "desktop pump terminal error");
                    break;
                }
            }
        }
    });
}

/// Awaits the pump's readiness signal with a bounded timeout, mapping the two
/// failure modes to typed platform errors so the mint never hangs and never returns
/// a dead URL:
///
/// * the sender is DROPPED before firing (the pump died — e.g. a relay drop or a
///   non-retryable first-capture failure — before serving a byte) ⇒ `Stream`,
/// * the timeout elapses (the pump is wedged) ⇒ `Timeout`.
async fn await_pump_ready(ready_rx: oneshot::Receiver<()>, kind: &str) -> PlatformResult<()> {
    match tokio::time::timeout(PUMP_READY_TIMEOUT, ready_rx).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(_recv)) => Err(PlatformError::stream(
            format!("{kind} stream pump ended before it became ready"),
            false,
        )),
        Err(_elapsed) => Err(PlatformError::Timeout(format!(
            "{kind} stream pump did not become ready within {}s",
            PUMP_READY_TIMEOUT.as_secs()
        ))),
    }
}

/// A fresh channel id (a random hex token). Avoids pulling a uuid crate for what is
/// only a relay routing handle.
fn new_channel_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    // Mix in a per-process counter so two channels opened in the same nanosecond
    // tick still differ.
    let counter = CHANNEL_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("ch-{nanos:x}-{counter:x}")
}

static CHANNEL_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static BROWSER_PORT_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn allocate_browser_port(ports: &Arc<Mutex<HashSet<u32>>>) -> PlatformResult<u32> {
    let mut ports = ports
        .lock()
        .map_err(|_| PlatformError::os("browser relay allocation state is unavailable"))?;
    let range = u64::from(BROWSER_STREAM_PORT_END - BROWSER_STREAM_PORT_START + 1);
    for _ in 0..range {
        let offset =
            BROWSER_PORT_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % range;
        let port = BROWSER_STREAM_PORT_START + u32::try_from(offset).unwrap_or(0);
        if ports.insert(port) {
            return Ok(port);
        }
    }
    Err(PlatformError::os(
        "browser relay channel allocation bound was reached",
    ))
}

fn release_browser_port(ports: &Arc<Mutex<HashSet<u32>>>, port: u32) {
    if let Ok(mut ports) = ports.lock() {
        ports.remove(&port);
    }
}

/// Maps a stream error to a platform error so the dispatch path surfaces a typed
/// `AgentError`. Never flatten a relay/source failure into `OS`: callers need the
/// stable `STREAM` discriminant and the stream layer's retryability ruling.
fn stream_to_platform(e: crate::error::StreamError) -> PlatformError {
    match e {
        crate::error::StreamError::Platform(p) => p,
        other => {
            let retryable = other.retryable();
            PlatformError::stream(other.to_string(), retryable)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_ids_are_unique() {
        let a = new_channel_id();
        let b = new_channel_id();
        assert_ne!(a, b);
        assert!(a.starts_with("ch-"));
    }

    #[test]
    fn descriptor_carries_the_channel_key() {
        let hub = RelayHub::new(RelayHubConfig {
            workspace_id: "ws".to_string(),
            agent_id: "ag".to_string(),
            credential: RelayCredential::fixed("wss://relay", "tok"),
            allow_screen_control: true,
        });
        let d = hub.descriptor(v1::StreamKind::Pty, PTY_STREAM_PORT);
        assert_eq!(d.workspace_id, "ws");
        assert_eq!(d.agent_id, "ag");
        assert_eq!(d.port, PTY_STREAM_PORT);
        assert_eq!(d.kind(), v1::StreamKind::Pty);
    }

    #[test]
    fn stream_mapping_preserves_typed_code_and_retryability() {
        let transport = stream_to_platform(crate::error::StreamError::Transport(
            "connection reset".to_string(),
        ));
        let protocol = stream_to_platform(crate::error::StreamError::Protocol(
            "source closed before first frame".to_string(),
        ));
        assert_eq!(transport.code(), v1::ErrorCode::Stream);
        assert!(transport.retryable());
        assert_eq!(protocol.code(), v1::ErrorCode::Stream);
        assert!(!protocol.retryable());
    }

    #[tokio::test]
    async fn await_pump_ready_returns_when_the_pump_signals() {
        let (tx, rx) = oneshot::channel();
        tx.send(()).expect("send ready");
        await_pump_ready(rx, "pty")
            .await
            .expect("a fired signal resolves Ok");
    }

    #[tokio::test]
    async fn await_pump_ready_times_out_with_a_typed_error_rather_than_hanging() {
        // A pump that never becomes ready must yield a typed Timeout (retryable at
        // the control plane), NOT hang the mint forever. `pause`d time fast-forwards
        // past the readiness timeout deterministically.
        tokio::time::pause();
        // Hold the sender so the channel is open but never fires.
        let (_tx, rx) = oneshot::channel();
        let waiter = tokio::spawn(async move { await_pump_ready(rx, "desktop").await });
        // Advance virtual time past the readiness budget.
        tokio::time::advance(PUMP_READY_TIMEOUT + Duration::from_secs(1)).await;
        let err = waiter
            .await
            .expect("waiter task")
            .expect_err("an un-fired pump must error");
        assert!(matches!(err, PlatformError::Timeout(_)), "got {err:?}");
        assert_eq!(err.code(), v1::ErrorCode::Timeout);
    }

    #[tokio::test]
    async fn await_pump_ready_reports_a_pump_that_died_before_becoming_ready() {
        // A pump that drops its sender (it died — a relay drop / non-retryable first
        // capture — before serving a byte) must surface a typed stream error, not a hang.
        let (tx, rx) = oneshot::channel();
        drop(tx); // the pump ended without firing readiness.
        let err = await_pump_ready(rx, "pty")
            .await
            .expect_err("a dropped sender must error");
        assert!(matches!(err, PlatformError::Stream { .. }), "got {err:?}");
    }

    #[tokio::test]
    async fn scoped_open_reuses_the_live_pty_without_spawning_a_replacement() {
        let hub = RelayHub::new(RelayHubConfig {
            workspace_id: "ws".to_string(),
            agent_id: "ag".to_string(),
            credential: RelayCredential::fixed("wss://unreachable.invalid", "tok"),
            allow_screen_control: true,
        });
        let descriptor = hub.descriptor(v1::StreamKind::Pty, PTY_STREAM_PORT);
        let response = PtyOpenResponse {
            pty_id: descriptor.channel_id.clone(),
            channel: Some(descriptor),
        };
        let (control, _commands) = mpsc::channel(1);
        let (current_descriptor, descriptor_updates) =
            tokio::sync::watch::channel(response.channel.clone());
        hub.ptys
            .lock()
            .expect("ptys")
            .insert(response.pty_id.clone(), control);
        hub.pty_scopes.lock().expect("scopes").insert(
            "session-1".to_string(),
            ScopedPty {
                response: response.clone(),
                descriptor: descriptor_updates,
            },
        );

        // An impossible command proves reuse occurs before spawn/dial. Concurrent
        // capability refreshes must both receive the exact existing descriptor.
        let request = PtyOpenRequest {
            command: vec!["/definitely/not/a/real/shell".to_string()],
            scope_id: "session-1".to_string(),
            ..Default::default()
        };
        let first_hub = hub.clone();
        let second_hub = hub.clone();
        let first_request = request.clone();
        let second_request = request.clone();
        let (first, second) = tokio::join!(
            first_hub.open_pty(&first_request, &[]),
            second_hub.open_pty(&second_request, &[]),
        );
        assert_eq!(first.expect("first reuse"), response);
        assert_eq!(second.expect("second reuse"), response);
        assert_eq!(hub.ptys.lock().expect("ptys").len(), 1);
        let mut migrated = response.channel.clone().unwrap();
        migrated.relay_route = Some("new-owner-route".into());
        current_descriptor.send_replace(Some(migrated.clone()));
        let refreshed = hub.open_pty(&request, &[]).await.unwrap();
        assert_eq!(refreshed.pty_id, response.pty_id);
        assert_eq!(refreshed.channel, Some(migrated));
        current_descriptor.send_replace(None);
        let pending_refresh = hub.open_pty(&request, &[]);
        tokio::pin!(pending_refresh);
        assert!(
            tokio::time::timeout(Duration::from_millis(20), &mut pending_refresh)
                .await
                .is_err(),
            "a refresh must not return the known-dead owner during backoff"
        );
        current_descriptor.send_replace(response.channel.clone());
        assert_eq!(pending_refresh.await.unwrap(), response);
    }
}
