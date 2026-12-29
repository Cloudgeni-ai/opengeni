//! What the control plane knows about this machine: hello, capabilities, heartbeats and going offline.

use crate::browser_bridge::BrowserBridgeInventory;
use crate::engine::Engine;
use opengeni_agent_platform::Platform;
use opengeni_agent_proto::v1::agent_event::Event;
use opengeni_agent_proto::v1::{
    self, AgentEvent, GoingOffline, GoingOfflineReason, Heartbeat, Hello,
};
use prost::Message as _;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tracing::{debug, info, warn};

use super::lanes::report_retained_events;
use super::links::WorkspaceLink;
use super::requests::mac_desktop_permissions;
use super::{hostname_or_default, millis_u64, Supervisor};

/// How long a stop waits for the server to confirm it has the going-offline
/// event before the connection closes anyway.
pub(super) const GOING_OFFLINE_CONFIRMATION: Duration = Duration::from_secs(2);

/// Engine housekeeping cadence (registry GC + queue-wait expiry) — pacing.
pub(super) const HOUSEKEEPING_TICK: Duration = Duration::from_secs(30);

/// Host-capacity resample cadence (budgets track the host over time) — pacing.
pub(super) const CAPACITY_RESAMPLE: Duration = Duration::from_secs(60);

impl<P: Platform + 'static> Supervisor<P> {
    /// Publishes the connect [`Hello`] on the events subject and folds the
    /// assigned epoch into the shared cell. The hello carries the resume token so
    /// the control plane recognizes a reconnect and fences by epoch.
    pub(super) async fn send_hello(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
    ) -> Result<(), async_nats::PublishError> {
        let identity = link.platform.host_identity();
        let completed_update = match crate::update::load_completed_update_receipt() {
            Ok(receipt) => receipt,
            Err(error_code) => {
                warn!(%error_code, "ignoring invalid managed-update receipt");
                None
            }
        };
        let hello = Hello {
            agent_id: link.creds.agent_id.clone(),
            workspace_id: link.creds.workspace_id.clone(),
            agent_version: self.agent_version.clone(),
            os: identity.os as i32,
            arch: identity.arch as i32,
            machine_name: hostname_or_default(),
            workspace_root: link.platform.workspace_root(),
            capabilities: Some(self.capabilities(link).await),
            update_channel: link.creds.update_channel.clone(),
            resume_token: link.creds.resume_token.clone(),
            binary_sha256: self.binary_sha256.clone(),
            completed_update_operation_id: completed_update
                .as_ref()
                .map_or_else(String::new, |receipt| receipt.operation_id.clone()),
            completed_update_target_version: completed_update
                .as_ref()
                .map_or_else(String::new, |receipt| receipt.target_version.clone()),
            completed_update_binary_sha256: completed_update
                .as_ref()
                .map_or_else(String::new, |receipt| receipt.binary_sha256.clone()),
        };
        // The hello is its own message (not an AgentEvent oneof member): it is
        // published on the dedicated hello subject the control plane listens on,
        // which replies (out of band) with a HelloAck whose epoch we adopt. Until
        // that arrives we hold the last persisted epoch so dispatch can fence.
        link.epoch.store(link.creds.last_known_epoch);
        client
            .publish(link.hello_subject(), hello.encode_to_vec().into())
            .await?;
        client.flush().await.ok();
        debug!(epoch = link.epoch.load(), "sent hello");
        Ok(())
    }

    /// The agent's advertised capabilities. Channel-A (exec/fs/git) is always
    /// available on a connected agent. The M8 stream surfaces are now served: `pty`
    /// is true whenever a relay stream registrar is wired (the supervisor always
    /// wires one); `desktop` is true when the host has a probeable display (a real
    /// screen or an Xvfb virtual framebuffer) — otherwise the control plane degrades
    /// the desktop cell to `display_unavailable`. The probed [`Display`] detail
    /// rides along so the UI can size the viewer + show the virtual flag.
    pub(super) async fn capabilities(&self, link: &WorkspaceLink<P>) -> v1::Capabilities {
        // `probe()` does a synchronous x11rb connect; run it on the blocking pool so
        // a wedged X server cannot stall this async connect task (mirrors
        // `Platform::desktop_ensure`).
        let desktop = link.platform.desktop();
        // Probe the display AND the CAPTURE PREFLIGHT together on the blocking pool
        // (both are synchronous OS calls): a display can physically exist while the OS
        // withholds the screen-capture grant (macOS Screen Recording / TCC), in which
        // case capture would yield nothing and the model would see a blank.
        let screen_control_off = self.screen_control_off;
        let (display, capture_blocked, mac_permissions) = tokio::task::spawn_blocking(move || {
            (
                desktop.probe(),
                desktop.capture_blocked_reason(),
                // Nothing to ask for while screen control is off.
                (!screen_control_off)
                    .then(mac_desktop_permissions)
                    .flatten(),
            )
        })
        .await
        .unwrap_or((None, None, None));
        let has_relay = link.platform.stream_registry().is_some();
        // A desktop is available only when a display probes, we can stream it, AND the
        // OS actually permits capture. Advertising `desktop: true` on a machine that
        // cannot capture is exactly how the 0.1.3 incident hid — the capability was
        // claimed, the capture then failed, and the model saw a blank. When capture is
        // blocked we report `desktop: false` and carry the actionable reason so the
        // control plane degrades the cell with a legible hint.
        let can_capture = display.is_some() && capture_blocked.is_none();
        v1::Capabilities {
            exec: true,
            filesystem: true,
            git: true,
            // A PTY can be opened whenever the relay registrar is wired.
            pty: has_relay,
            desktop: has_relay && can_capture,
            consented_whole_machine: link.creds.consented_whole_machine,
            consented_screen_control: link.creds.consented_screen_control
                && !self.screen_control_off,
            display,
            desktop_unavailable_reason: capture_blocked.unwrap_or_default(),
            // The op engine is wired: OpStart/OpCancel/OpQuery/OpAttach are
            // served, frames publish on the bulk lane, acks route to pumps.
            // The server uses this path iff its own feature flag is also on
            // (PROTOCOL.md §Compatibility — no flag day, rollback safe).
            op_stream: true,
            browser_bridge: self.browser_bridge.is_some(),
            operation_resource_policy: link.platform.operation_resource_policy_supported(),
            operation_cpu_quota: link.platform.operation_cpu_quota_supported(),
            transactional_fs_write: link.platform.transactional_fs_write_supported(),
            transactional_fs_write_machine: link.platform.transactional_fs_write_supported(),
            // Opengeni compute keeps a sandbox's enrollment; its agent has nothing
            // to renew.
            credential_renew: link.compute.is_none(),
            mac_permissions,
            browser_control_http: link.platform.browser_control_http_supported(),
            // Linux agents running as root switch user per request.
            run_as: link.platform.run_as_supported(),
            // OpRelease is served: a release is confirmed in its answer.
            op_release: true,
            // ExecRequest.github_gateway is honored: gh in that one command
            // reaches GitHub through a private proxy to the Opengeni gateway.
            // Not where Unix sockets don't work (Windows before 10 1803): gh
            // there keeps the machine's login, as with an older agent.
            github_gateway_proxy: opengeni_agent_platform::github_gateway_proxy_supported(),
            file_fetch: link.platform.file_fetch_supported(),
            file_send: link.platform.file_send_supported(),
            app_managed_update: crate::update::app_manages_update().then_some(true),
        }
    }

    /// One heartbeat on the control connection, with the completions and
    /// inventory the connection still owes: a few bytes each, never queued
    /// behind output frames on the bulk lane.
    pub(super) async fn beat(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        seq: u64,
    ) -> Result<(), String> {
        self.send_heartbeat(link, client, seq)
            .await
            .map_err(|e| format!("heartbeat failed: {e}"))?;
        report_retained_events(
            &self.engine,
            client,
            &link.connection_id,
            &link.events_subject(),
        )
        .await
        .map_err(|e| format!("completion report failed: {e}"))
    }

    /// Publishes a heartbeat AgentEvent carrying a metrics sample (§10.7).
    pub(super) async fn send_heartbeat(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        seq: u64,
    ) -> Result<(), async_nats::PublishError> {
        // The metrics sample comes from the background cache — the sampler's
        // /proc/stat CPU delta blocks ~200ms, and awaiting it here would
        // head-of-line-block every rpc arriving during a heartbeat (invariant
        // #4 violation, found live by harness scenario E3). A not-yet-filled
        // cache degrades to a default sample (a metrics gap is never fatal).
        let metrics = self.metrics.read().expect("metrics lock").clone();
        // The upward capacity report (LIMITS-DOCTRINE: the runner holds no
        // concurrency policy — the server paces against these figures).
        let capacity = self.engine.capacity();
        let admission = self.engine.admission_snapshot();
        let event = AgentEvent {
            agent_id: link.creds.agent_id.clone(),
            event: Some(Event::Heartbeat(Heartbeat {
                seq,
                uptime_ms: millis_u64(self.started.elapsed()),
                active_sessions: 0,
                metrics: Some(metrics),
                draining: false,
                capacity: Some(v1::HostCapacitySample {
                    mem_available_bytes: capacity.mem_available_bytes,
                    disk_free_bytes: capacity.disk_free_bytes,
                    fd_headroom: capacity.fd_headroom,
                    pid_headroom: capacity.pid_headroom,
                    nproc: capacity.nproc,
                }),
                admission: Some(v1::AdmissionTelemetry {
                    light_running: admission.light_running as u64,
                    light_queued: admission.light_queued as u64,
                    heavy_running: admission.heavy_running as u64,
                    heavy_queued: admission.heavy_queued as u64,
                    live_ops: self.engine.live_ops() as u64,
                    op_frames_dropped_total: self.engine.frames_dropped_total(),
                    evicted_unacked_total: self.engine.registry_counters().evicted_unacked_total,
                }),
                attached_browser_inventory: self
                    .browser_bridge
                    .as_ref()
                    .map(BrowserBridgeInventory::snapshot),
                desktop_status: link
                    .desktop_status
                    .read()
                    .expect("desktop status lock")
                    .clone(),
            })),
        };
        client
            .publish(link.events_subject(), event.encode_to_vec().into())
            .await
    }

    /// Publishes a clean [`GoingOffline`] event so the lease flips offline
    /// immediately (§23.0), then waits for the server to confirm it has it
    /// before the connection closes.
    pub(super) async fn announce_going_offline(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
    ) {
        // Removing a link or stopping the daemon retires the runner. Replacing
        // settings on the same exact link does not: GoingOffline would clear
        // its DB claim, bump the generation on reconnect and allow inventory
        // to discard live foreground work (or the reaper to mark it lost).
        if link.reconfiguring.load(Ordering::Acquire) && !self.shutdown.is_requested() {
            return;
        }
        #[cfg(unix)]
        let handing_over = self
            .handover
            .as_ref()
            .is_some_and(|handover| handover.is_pending());
        #[cfg(not(unix))]
        let handing_over = false;
        // Handing running commands over commits the replacement; otherwise a
        // stop may still overtake a restart until the process is replaced.
        let updating = if handing_over {
            self.shutdown.seal_update()
        } else {
            self.shutdown.is_update()
        };
        #[cfg(unix)]
        if updating && handing_over {
            // Running commands continue in the successor image on this same
            // connection instance: to the server this is a short reconnect,
            // not a machine going offline.
            let _ = client.flush().await;
            info!("handing running commands to the updated agent; reconnecting shortly");
            return;
        }
        let event = AgentEvent {
            agent_id: link.creds.agent_id.clone(),
            event: Some(Event::GoingOffline(GoingOffline {
                reason: if updating {
                    GoingOfflineReason::Update as i32
                } else {
                    GoingOfflineReason::UserStop as i32
                },
                message: if updating && self.shutdown.is_manual_restart() {
                    "restarting onto the installed binary".to_string()
                } else if updating {
                    "verified self-update installed; replacing agent process".to_string()
                } else {
                    "agent stopped (foreground run ended)".to_string()
                },
            })),
        };
        // A flush only writes the event to the socket, and the connection
        // closes right after this; on Windows, closing right after a flush
        // has lost the event. The server answers the PING sent right behind
        // the event, on the same connection, only after handling the event.
        // A server that doesn't answer in time doesn't hold up the stop.
        let announcement =
            client.publish_round_trip(link.events_subject(), event.encode_to_vec().into());
        match tokio::time::timeout(GOING_OFFLINE_CONFIRMATION, announcement).await {
            Ok(Ok(())) => info!("announced going-offline; closing cleanly"),
            Ok(Err(error)) => warn!(%error, "server did not confirm going-offline; closing"),
            Err(_) => warn!("server did not confirm going-offline in time; closing"),
        }
    }
}

/// Samples host capacity, applying the harness-only injected figures
/// (E12 scaling probes) when the test-overrides env is active.
pub(super) fn sampled_capacity(
    spool_root: &std::path::Path,
) -> opengeni_agent_engine::HostCapacity {
    let mut capacity = crate::capacity::sample(spool_root);
    let overrides = crate::overrides::get();
    if let Some(v) = overrides.capacity_mem_bytes {
        capacity.mem_available_bytes = v;
    }
    if let Some(v) = overrides.capacity_disk_bytes {
        capacity.disk_free_bytes = v;
    }
    capacity
}

/// The engine's periodic housekeeping, for the run's lifetime: registry GC +
/// queue-wait expiry every tick; a fresh host-capacity sample (budgets track
/// the host — rule R's "periodically refreshed") on the slower cadence.
pub(super) async fn housekeeping_loop(engine: Arc<Engine>) {
    let tick = crate::overrides::get()
        .housekeeping_tick_ms
        .map_or(HOUSEKEEPING_TICK, Duration::from_millis);
    let mut ticker = tokio::time::interval(tick);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut last_sample = Instant::now();
    loop {
        ticker.tick().await;
        engine.gc_tick();
        if last_sample.elapsed() >= CAPACITY_RESAMPLE {
            last_sample = Instant::now();
            let spool_root = engine.spool_root().to_path_buf();
            if let Ok(capacity) =
                tokio::task::spawn_blocking(move || crate::capacity::sample(&spool_root)).await
            {
                engine.refresh_capacity(capacity);
            }
        }
    }
}
