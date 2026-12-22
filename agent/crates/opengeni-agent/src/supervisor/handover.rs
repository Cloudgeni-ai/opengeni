//! Handing running work over to the updated agent process, and adopting it there.

use crate::engine::Engine;
use crate::uploads::update_drain::UpdateDrain;
use opengeni_agent_platform::Platform;
use prost::Message as _;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tracing::{info, warn};

use super::lanes::{bulk_frame_sink, FrameLanes};
use super::Supervisor;

/// How long a verified update keeps asking running jobs to hand themselves
/// over before giving up for this attempt. Refusals are transient (a job
/// already being killed, a pipe hiccup).
pub(super) const HANDOVER_ATTEMPTS: Duration = Duration::from_secs(60);

pub(super) const HANDOVER_RETRY: Duration = Duration::from_millis(250);

/// Continuing running commands across an in-place update (unix): where the
/// manifest goes and what the successor image keeps.
pub struct UpdateHandover {
    pub(super) manifest: std::path::PathBuf,
    pub(super) connection_instance_id: String,
    pub(super) pending: std::sync::Mutex<Option<PendingHandover>>,
}

/// A written handover the process must carry into its successor image.
#[derive(Debug)]
pub struct PendingHandover {
    /// Value for [`crate::handover::HANDOVER_ENV`].
    pub env_value: String,
    /// The carried processes; their descriptors must survive `exec`.
    pub execs: Vec<opengeni_agent_platform::ExecHandover>,
}

impl UpdateHandover {
    pub(super) fn is_pending(&self) -> bool {
        self.pending.lock().expect("pending handover").is_some()
    }
}

/// Continues handed-over jobs in this process image, each publishing on its
/// link's lane. A job whose process cannot be adopted ends as a typed failure.
pub(super) fn adopt_ops<P: Platform>(
    engine: &Arc<Engine>,
    platform: &P,
    lanes: &std::sync::Mutex<FrameLanes>,
    update_drain: &Arc<UpdateDrain>,
    ops: Vec<crate::engine::HandedOverOp>,
) {
    for op in ops {
        let suffix = format!(".op.{}", op.tag.request_id);
        let prefix = op
            .tag
            .subject
            .strip_suffix(&suffix)
            .unwrap_or(&op.tag.subject)
            .to_string();
        let lane = lanes
            .lock()
            .expect("frame lanes")
            .lane_for((op.tag.scope.clone(), prefix.clone()));
        // Its link's heartbeat reports the completion on the control
        // connection (report_retained_events); the link may not exist yet.
        let on_exit = crate::ops::completion_publisher(None, op.tag.request_id.clone());
        let sink = bulk_frame_sink(lane, op.tag.subject.clone(), engine.clone());
        let emit = crate::ops::frame_publisher(sink, op.tag.request_id.clone());
        let reservation = update_drain.reserve_adopted_work();
        if let Some(reservation) = &reservation {
            reservation.describe(format!("adopted exec request {}", op.tag.request_id));
        }
        opengeni_agent_platform::with_work_reservation_sync(reservation, || {
            let child = match op.job.exec.as_ref() {
                None => Ok(None),
                Some(exec) => platform.adopt_exec(exec).map(Some).map_err(|error| {
                    // A failed native-handle claim is not physical exit proof.
                    // Do not erase that uncertainty when the typed job fails.
                    if let Some(reservation) = opengeni_agent_platform::current_work_reservation() {
                        reservation
                            .mark_unsettled(format!("native process adoption failed: {error}"));
                    }
                    format!("could not adopt the command's process: {error}")
                }),
            };
            info!(op = %op.tag.request_id, running = op.job.exec.is_some(), "continuing a handed-over command");
            engine.adopt_job(
                op,
                child,
                emit,
                |exit| crate::ops::wire_exit(exit).encode_to_vec(),
                on_exit,
            );
        });
    }
}

impl<P: Platform + 'static> Supervisor<P> {
    /// Lets a verified in-place update hand running commands to its successor
    /// image through a private manifest at `manifest`, keeping this process's
    /// connection instance so their op subjects stay valid.
    #[must_use]
    pub fn with_update_handover(
        mut self,
        manifest: std::path::PathBuf,
        connection_instance_id: impl Into<String>,
    ) -> Self {
        self.handover = Some(Arc::new(UpdateHandover {
            manifest,
            connection_instance_id: connection_instance_id.into(),
            pending: std::sync::Mutex::new(None),
        }));
        self
    }

    /// The handover a finished update run must carry into its successor.
    /// Every link has stopped serving by then, so this image also hands the
    /// successor the control delivery tokens no delivery used: it answers the
    /// same subjects, and Opengeni keeps calling with the tokens it holds.
    pub fn take_pending_handover(&self) -> Option<PendingHandover> {
        let handover = self.handover.as_ref()?;
        let pending = handover.pending.lock().expect("pending handover").take()?;
        let leases = self.hand_over_reply_leases();
        if !leases.is_empty() {
            if let Err(error) = crate::handover::carry_reply_leases(&handover.manifest, leases) {
                // Opengeni's next call with one of them gets an unknown
                // outcome, as after a restart.
                warn!(%error, "could not hand control delivery tokens to the updated agent");
            }
        }
        Some(pending)
    }

    /// Removes every reply scope's unused tokens. This image refuses them from
    /// now on, so each is admitted at most once across both images.
    pub(super) fn hand_over_reply_leases(&self) -> Vec<crate::handover::CarriedReplyLeases> {
        self.reply_journals
            .lock()
            .expect("reply scopes")
            .iter()
            .filter_map(|((api_url, connection_id, subject_prefix), journal)| {
                let leases = journal.lock().expect("control receipts").hand_over_unused();
                (!leases.is_empty()).then(|| crate::handover::CarriedReplyLeases {
                    api_url: api_url.clone(),
                    connection_id: connection_id.clone(),
                    subject_prefix: subject_prefix.clone(),
                    leases,
                })
            })
            .collect()
    }

    /// Takes over the control delivery tokens a predecessor image handed
    /// over, in the reply scope each link with that exact subject joins. Call
    /// before running.
    pub fn restore_reply_leases(&self, carried: Vec<crate::handover::CarriedReplyLeases>) {
        let mut journals = self.reply_journals.lock().expect("reply scopes");
        for scope in carried {
            journals
                .entry((scope.api_url, scope.connection_id, scope.subject_prefix))
                .or_default()
                .lock()
                .expect("control receipts")
                .adopt(scope.leases);
        }
    }

    /// Keeps the gone-op markers a predecessor image carried, so a start it
    /// already answered or released never runs here. Call before running.
    pub fn restore_lost_markers(&self, markers: Vec<crate::handover::CarriedMarker>) {
        self.engine.restore_markers(
            markers
                .into_iter()
                .map(crate::handover::CarriedMarker::into_parts),
        );
    }

    /// Continues the jobs a predecessor image handed over. Call before
    /// running: their frames flow once their links connect.
    pub fn adopt_handed_over(&self, platform: &P, ops: Vec<crate::engine::HandedOverOp>) {
        adopt_ops(
            &self.engine,
            platform,
            &self.frame_lanes,
            &self.update_drain,
            ops,
        );
    }
}

/// Hands every running job to the successor image of a verified update and
/// records the manifest it will read. Refusals are retried for a while; on
/// failure every job continues in this process and nothing is written.
pub(super) async fn hand_over_for_update<P: Platform>(
    engine: &Arc<Engine>,
    handover: &UpdateHandover,
    platform: &P,
    lanes: &std::sync::Mutex<FrameLanes>,
    from_version: &str,
    update_drain: &Arc<UpdateDrain>,
    operation_id: &str,
) -> Result<(), &'static str> {
    let deadline = Instant::now() + HANDOVER_ATTEMPTS;
    let ops = loop {
        match engine.handover_all().await {
            Ok(ops) => break ops,
            Err(partial) => {
                adopt_ops(engine, platform, lanes, update_drain, partial);
                if Instant::now() >= deadline {
                    warn!(
                        "running commands could not be handed to the updated agent; not restarting"
                    );
                    return Err("update_handover_failed");
                }
                tokio::time::sleep(HANDOVER_RETRY).await;
            }
        }
    };
    // A carried job may have ended or failed while the binary downloaded.
    // Its cleanup is not transferable. After every job surrendered its native
    // handles, prove the remaining producers settled before committing to exec.
    while !update_drain.seal_update_with_handover(operation_id) {
        let code = if update_drain.snapshot().is_none() {
            Some(update_drain.unavailable_code())
        } else if Instant::now() >= deadline {
            Some("update_handover_failed")
        } else {
            None
        };
        if let Some(code) = code {
            warn!(reason = ?update_drain.unavailable_reason(), "producer cleanup prevented final update handover");
            adopt_ops(engine, platform, lanes, update_drain, ops);
            return Err(code);
        }
        tokio::time::sleep(HANDOVER_RETRY).await;
    }
    let manifest = crate::handover::HandoverManifest {
        nonce: uuid::Uuid::new_v4().to_string(),
        from_version: from_version.to_string(),
        connection_instance_id: handover.connection_instance_id.clone(),
        ops,
        lost_markers: engine
            .carried_markers()
            .into_iter()
            .map(crate::handover::CarriedMarker::from)
            .collect(),
        // Added once every link has stopped serving: see
        // `Supervisor::take_pending_handover`.
        reply_leases: Vec::new(),
    };
    if let Err(error) = crate::handover::write_manifest(&handover.manifest, &manifest) {
        warn!(%error, "could not record the update handover; commands keep running here");
        adopt_ops(engine, platform, lanes, update_drain, manifest.ops);
        return Err("update_handover_failed");
    }
    info!(
        commands = manifest.ops.len(),
        "handing running commands to the updated agent"
    );
    let pending = PendingHandover {
        env_value: manifest.env_value(&handover.manifest),
        execs: manifest
            .ops
            .into_iter()
            .filter_map(|op| op.job.exec)
            .collect(),
    };
    *handover.pending.lock().expect("pending handover") = Some(pending);
    Ok(())
}
