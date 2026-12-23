//! Installing an agent update: reserving the operation, reporting progress, and what blocks it.

use crate::dispatch;
use crate::engine::Engine;
use crate::uploads::update_drain::{UpdateDrain, UpdateReservation};
use opengeni_agent_platform::Platform;
use opengeni_agent_proto::v1::agent_event::Event;
use opengeni_agent_proto::v1::{self, AgentEvent, ControlRequest};
use prost::Message as _;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tracing::{info, warn};

#[cfg(unix)]
use super::handover::hand_over_for_update;
use super::lanes::UpdateReporter;
use super::links::WorkspaceLink;
use super::requests::publish_response;
use super::signals::ShutdownSignal;
use super::Supervisor;

/// How often an accepted update re-attempts its idle proof while the host is
/// busy. Each attempt is a few local checks and, when otherwise idle, one
/// short controller fence — pacing.
#[cfg(not(test))]
pub(super) const UPDATE_IDLE_RECHECK: Duration = Duration::from_secs(10);

#[cfg(test)]
pub(super) const UPDATE_IDLE_RECHECK: Duration = Duration::from_millis(20);

/// Starts replacing the process after a verified self-update was applied.
/// A stop requested meanwhile wins; the applied update then runs at the next
/// start.
pub(super) fn start_verified_update(shutdown: &ShutdownSignal) -> bool {
    let started = shutdown.request_update();
    if !started {
        warn!("a stop was already requested; stopping instead of starting the update");
    }
    started
}

impl<P: Platform + 'static> Supervisor<P> {
    #[allow(clippy::too_many_lines)]
    pub(super) async fn spawn_agent_update(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        request: &ControlRequest,
        update: v1::AgentUpdateApplyRequest,
        reply: async_nats::Subject,
    ) {
        let max_payload = client.server_info().max_payload;
        let request_id = request.request_id.clone();
        if request.epoch != 0 && request.epoch < link.epoch.load() {
            publish_response(
                client,
                reply,
                dispatch::fenced_reply(request_id, request.epoch, link.epoch.load()),
                "agent_update_apply",
                max_payload,
            )
            .await;
            return;
        }
        let invalid = uuid::Uuid::parse_str(&update.operation_id).is_err()
            || semver::Version::parse(&update.target_version).is_err()
            || !matches!(update.channel.as_str(), "stable" | "beta")
            || !(update.release_base_url.starts_with("https://")
                || update.release_base_url.starts_with("http://"))
            || update.expected_current_version != self.agent_version
            || (!update.expected_current_sha256.is_empty()
                && update.expected_current_sha256 != self.binary_sha256);
        // Older servers can still ask. Refuse before reserving the updater,
        // draining work or downloading a standalone replacement.
        let refusal = if invalid {
            Some("update_precondition_failed")
        } else if crate::update::app_manages_update() {
            Some("update_managed_by_app")
        } else {
            None
        };
        if let Some(code) = refusal {
            publish_response(
                client,
                reply,
                update_error_response(request_id, code, false),
                "agent_update_apply",
                max_payload,
            )
            .await;
            return;
        }

        let newly_started =
            match self.reserve_update_operation(&update.operation_id, &link.creds.agent_id) {
                UpdateReservation::Started => true,
                UpdateReservation::AlreadyAccepted => false,
                UpdateReservation::Busy => {
                    publish_response(
                        client,
                        reply,
                        update_error_response(request_id, "update_already_in_progress", true),
                        "agent_update_apply",
                        max_payload,
                    )
                    .await;
                    return;
                }
                UpdateReservation::Unavailable => {
                    publish_response(
                        client,
                        reply,
                        update_unavailable_response(request_id, &self.update_drain),
                        "agent_update_apply",
                        max_payload,
                    )
                    .await;
                    return;
                }
            };

        let response = v1::ControlResponse {
            request_id,
            error: None,
            result: Some(v1::control_response::Result::AgentUpdateApply(
                v1::AgentUpdateApplyResponse {
                    accepted: true,
                    operation_id: update.operation_id.clone(),
                    current_version: self.agent_version.clone(),
                    current_sha256: self.binary_sha256.clone(),
                    target_version: update.target_version.clone(),
                },
            )),
        };
        publish_response(client, reply, response, "agent_update_apply", max_payload).await;
        // A lost-reply retry is deliberately response-idempotent. The original
        // task remains the sole owner of progress, mutation, and restart.
        if !newly_started {
            return;
        }

        let reporter = UpdateReporter {
            lane: link.control.clone(),
            requested_on: client.clone(),
        };
        let events_subject = link.events_subject();
        let agent_id = link.creds.agent_id.clone();
        let engine = self.engine.clone();
        let update_drain = self.update_drain.clone();
        let update_steps = self.update_steps.clone();
        let browser_control = link.platform.browser_control_backend();
        let shutdown = self.shutdown.clone();
        #[cfg(unix)]
        let handover = self.handover.clone();
        #[cfg(unix)]
        let handing_over = handover.is_some();
        #[cfg(not(unix))]
        let handing_over = false;
        #[cfg(unix)]
        let (adoption_platform, frame_lanes, from_version) = (
            link.platform.clone(),
            self.frame_lanes.clone(),
            self.agent_version.clone(),
        );
        // Process-global ownership is intentional. Credential rotation or one
        // transport generation ending must not cancel a verified binary swap.
        tokio::spawn(async move {
            publish_agent_update_progress(
                &reporter.client(),
                &events_subject,
                &agent_id,
                &update,
                v1::AgentUpdateStage::Accepted,
                "",
                "",
                false,
                false,
                &[],
            )
            .await;
            publish_agent_update_progress(
                &reporter.client(),
                &events_subject,
                &agent_id,
                &update,
                v1::AgentUpdateStage::WaitingForIdle,
                "",
                "",
                false,
                false,
                &[],
            )
            .await;

            // Commands may intentionally live forever (development servers, PTYs).
            // Never fence the whole host waiting for their lifetime to end, and
            // never give up on a busy host: the accepted update waits without
            // fencing, and each attempt fences only for its own short idle proof.
            // A busy attempt reopens admission and tries again later.
            let mut reported_busy = None;
            let mut last_busy_report = tokio::time::Instant::now();
            // The verified release, fetched once the host first proves idle.
            let mut prepared: Option<crate::update::PreparedManagedUpdate> = None;
            loop {
                if shutdown.is_requested() {
                    // The successor's Hello settles this update as replaced.
                    update_drain.finish_update(&update.operation_id);
                    return;
                }
                if !update_drain.is_accepted(&update.operation_id) {
                    return;
                }
                let mut blockers = Vec::new();
                let mut busy_code = match update_drain.fence_update(&update.operation_id) {
                    UpdateReservation::Started | UpdateReservation::AlreadyAccepted => {
                        update_busy_code(&update_drain, &engine, handing_over)
                    }
                    // Acceptance was finished while this attempt was pending.
                    UpdateReservation::Busy if !update_drain.is_accepted(&update.operation_id) => {
                        return;
                    }
                    UpdateReservation::Busy => Some("update_busy_work"),
                    UpdateReservation::Unavailable => Some(update_drain.unavailable_code()),
                };
                if busy_code.is_none() {
                    if let Some(backend) = browser_control.as_ref() {
                        busy_code = match backend.begin_update(&update.operation_id).await {
                            Ok(proof) => {
                                blockers = proof.blockers;
                                if proof.idle {
                                    None
                                } else {
                                    Some("update_busy_interactions")
                                }
                            }
                            Err(_) => Some("update_state_unavailable"),
                        };
                    }
                }
                // Controller fencing awaits external IO. Recheck the shared fence:
                // an admitted control on any link may have arrived during that proof.
                if busy_code.is_none() && prepared.is_none() {
                    // Idle, but the release is not here yet. Download and verify
                    // it with admission open: a large artifact takes tens of
                    // seconds to fetch, and holding the fence for that long
                    // would refuse every new request, open browsers and
                    // computer sessions included. The next attempt fences
                    // only for the swap and the handover.
                    if let Some(backend) = browser_control.as_ref() {
                        if backend.release_update(&update.operation_id).await.is_err() {
                            warn!("browser controller update fence could not be released");
                        }
                    }
                    update_drain.release_update(&update.operation_id);
                    let base_url = update.release_base_url.clone();
                    let channel = update.channel.clone();
                    let target = update.target_version.clone();
                    let operation_id = update.operation_id.clone();
                    let fetching = UpdateStep::begin(&update_steps);
                    let fetched = tokio::task::spawn_blocking(move || {
                        crate::update::prepare_managed(
                            &operation_id,
                            &base_url,
                            &channel,
                            &target,
                            |_| {},
                        )
                    })
                    .await;
                    drop(fetching);
                    let failure = match fetched {
                        Ok(Ok(release)) => {
                            prepared = Some(release);
                            continue;
                        }
                        Ok(Err(code)) => code,
                        Err(error) => {
                            warn!(%error, "self-update download worker failed");
                            "update_worker_failed".to_string()
                        }
                    };
                    publish_agent_update_progress(
                        &reporter.client(),
                        &events_subject,
                        &agent_id,
                        &update,
                        v1::AgentUpdateStage::Failed,
                        "",
                        &failure,
                        true,
                        false,
                        &[],
                    )
                    .await;
                    update_drain.finish_update(&update.operation_id);
                    return;
                }
                if busy_code.is_none() {
                    busy_code = update_busy_code(&update_drain, &engine, handing_over);
                    let sealed = if handing_over {
                        update_drain.seal_update_with_handover(&update.operation_id)
                    } else {
                        update_drain.seal_update(&update.operation_id)
                    };
                    if busy_code.is_none() && !sealed {
                        busy_code = Some("update_busy_work");
                    }
                }
                let Some(code) = busy_code else { break };
                if blockers.is_empty() {
                    blockers = native_update_blockers(&update_drain, &engine, handing_over);
                }
                if let Some(backend) = browser_control.as_ref() {
                    if backend.release_update(&update.operation_id).await.is_err() {
                        warn!("browser controller update fence could not be released");
                    }
                }
                // Reopen host admission. Any lost controller-release receipt
                // retains its exact owner for ordinary scoped recovery.
                update_drain.release_update(&update.operation_id);
                if update_drain.snapshot().is_none() {
                    // Retain the exact cleanup fault; its owner may recover it.
                    // Report it now rather than hiding it behind indefinite idle.
                    warn!(reason = ?update_drain.unavailable_reason(), "self-update could not confirm producer cleanup");
                    update_drain.finish_update(&update.operation_id);
                    publish_agent_update_progress(
                        &reporter.client(),
                        &events_subject,
                        &agent_id,
                        &update,
                        v1::AgentUpdateStage::Failed,
                        "",
                        update_drain.unavailable_code(),
                        true,
                        false,
                        &blockers,
                    )
                    .await;
                    return;
                }
                blockers.sort_by(|a, b| {
                    (&a.kind, &a.resource_id, a.count).cmp(&(&b.kind, &b.resource_id, b.count))
                });
                let changed = reported_busy.as_ref().is_none_or(
                    |(previous_code, previous): &(
                        &str,
                        Vec<opengeni_agent_platform::UpdateBlocker>,
                    )| {
                        *previous_code != code
                            || previous
                                .iter()
                                .map(|b| (&b.kind, &b.resource_id))
                                .ne(blockers.iter().map(|b| (&b.kind, &b.resource_id)))
                    },
                );
                if changed || last_busy_report.elapsed() >= Duration::from_secs(60) {
                    info!(
                        reason = code,
                        ?blockers,
                        "self-update is waiting for retained work"
                    );
                    // Say what the update is waiting for, once per reason.
                    publish_agent_update_progress(
                        &reporter.client(),
                        &events_subject,
                        &agent_id,
                        &update,
                        v1::AgentUpdateStage::WaitingForIdle,
                        "",
                        code,
                        true,
                        false,
                        &blockers,
                    )
                    .await;
                    reported_busy = Some((code, blockers));
                    last_busy_report = tokio::time::Instant::now();
                }
                tokio::select! {
                    () = tokio::time::sleep(UPDATE_IDLE_RECHECK) => {}
                    () = shutdown.notified() => {}
                }
            }

            // Held to the end: from here the update either execs its successor
            // or reports its failure.
            let _swapping = UpdateStep::begin(&update_steps);
            let (phase_tx, mut phase_rx) = tokio::sync::mpsc::unbounded_channel();
            let prepared = prepared.expect("the idle wait exits only with a prepared release");
            let apply = tokio::task::spawn_blocking(move || {
                crate::update::apply_prepared(prepared, |phase| {
                    let _ = phase_tx.send(phase);
                })
            });
            tokio::pin!(apply);
            let result = loop {
                tokio::select! {
                    phase = phase_rx.recv() => {
                        let Some(phase) = phase else { continue; };
                        let stage = match phase {
                            crate::update::ManagedUpdatePhase::Downloading => v1::AgentUpdateStage::Downloading,
                            crate::update::ManagedUpdatePhase::Verifying => v1::AgentUpdateStage::Verifying,
                            crate::update::ManagedUpdatePhase::Applying => v1::AgentUpdateStage::Applying,
                        };
                        publish_agent_update_progress(
                            &reporter.client(), &events_subject, &agent_id, &update, stage, "", "", false, false, &[],
                        ).await;
                    }
                    joined = &mut apply => break joined,
                }
            };

            #[cfg(unix)]
            let result = match (result, handover.as_ref()) {
                (Ok(Ok(applied)), Some(handover)) => {
                    match hand_over_for_update(
                        &engine,
                        handover,
                        adoption_platform.as_ref(),
                        &frame_lanes,
                        &from_version,
                        &update_drain,
                        &update.operation_id,
                    )
                    .await
                    {
                        Ok(()) => Ok(Ok(applied)),
                        // Everything keeps running here; the next attempt
                        // re-applies the same verified version.
                        Err(code) => Ok(Err(code.to_string())),
                    }
                }
                (result, _) => result,
            };
            match result {
                Ok(Ok(applied)) => {
                    let client = reporter.client();
                    publish_agent_update_progress(
                        &client,
                        &events_subject,
                        &agent_id,
                        &update,
                        v1::AgentUpdateStage::Restarting,
                        &applied.expected_sha256,
                        "",
                        false,
                        false,
                        &[],
                    )
                    .await;
                    let _ = client.flush().await;
                    start_verified_update(&shutdown);
                }
                Ok(Err(code)) => {
                    if let Some(backend) = browser_control.as_ref() {
                        if backend.release_update(&update.operation_id).await.is_err() {
                            warn!("browser controller update fence could not be released");
                        }
                    }
                    let rolled_back = matches!(
                        code.as_str(),
                        "startup_preflight_failed_rolled_back"
                            | "update_receipt_persist_failed_rolled_back"
                            | "signed_app_update_failed_rolled_back"
                    );
                    publish_agent_update_progress(
                        &reporter.client(),
                        &events_subject,
                        &agent_id,
                        &update,
                        v1::AgentUpdateStage::Failed,
                        "",
                        &code,
                        !rolled_back,
                        rolled_back,
                        &[],
                    )
                    .await;
                    update_drain.finish_update(&update.operation_id);
                }
                Err(error) => {
                    if let Some(backend) = browser_control.as_ref() {
                        if backend.release_update(&update.operation_id).await.is_err() {
                            warn!("browser controller update fence could not be released");
                        }
                    }
                    warn!(%error, "self-update worker failed");
                    publish_agent_update_progress(
                        &reporter.client(),
                        &events_subject,
                        &agent_id,
                        &update,
                        v1::AgentUpdateStage::Failed,
                        "",
                        "update_worker_failed",
                        true,
                        false,
                        &[],
                    )
                    .await;
                    update_drain.finish_update(&update.operation_id);
                }
            }
        });
    }

    /// Accepts the process-global updater without retaining a synchronous mutex
    /// guard across an async reply, and without fencing work: the update waits
    /// for idle. The same operation id is response-idempotent; a different
    /// operation is rejected until the owner finishes or restarts, unless the
    /// enrollment that asked for the waiting update asks again (it gave the
    /// earlier operation up as lost) and replaces it.
    pub(super) fn reserve_update_operation(
        &self,
        operation_id: &str,
        requester: &str,
    ) -> UpdateReservation {
        self.update_drain.accept_update(operation_id, requester)
    }
}

pub(super) fn update_unavailable_response(
    request_id: String,
    drain: &UpdateDrain,
) -> v1::ControlResponse {
    let mut response = update_error_response(request_id, drain.unavailable_code(), true);
    if let Some(reason) = drain.unavailable_reason() {
        warn!(%reason, "self-update admission unavailable");
        let error = response.error.as_mut().expect("update error response");
        error.message.clone_from(&reason);
        error.detail.insert("cleanup_reason".into(), reason);
    }
    response
}

pub(super) fn update_error_response(
    request_id: String,
    failure_code: &str,
    retryable: bool,
) -> v1::ControlResponse {
    let mut detail = HashMap::new();
    detail.insert("failure_code".to_string(), failure_code.to_string());
    v1::ControlResponse {
        request_id,
        error: Some(v1::AgentError {
            code: if retryable {
                v1::ErrorCode::Draining as i32
            } else {
                v1::ErrorCode::Protocol as i32
            },
            message: format!("self-update request rejected: {failure_code}"),
            retryable,
            detail,
        }),
        result: None,
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn publish_agent_update_progress(
    client: &async_nats::Client,
    subject: &str,
    agent_id: &str,
    update: &v1::AgentUpdateApplyRequest,
    stage: v1::AgentUpdateStage,
    expected_binary_sha256: &str,
    error_code: &str,
    retryable: bool,
    rolled_back: bool,
    blockers: &[opengeni_agent_platform::UpdateBlocker],
) {
    // This event is enrollment-wide, unlike the individual controller scopes.
    // Never export private session IDs; bound the snapshot across all scopes.
    let mut counts = std::collections::BTreeMap::<String, u32>::new();
    for blocker in blockers {
        let kind = if counts.contains_key(&blocker.kind) || counts.len() < 32 {
            blocker.kind.clone()
        } else {
            "other_work".to_owned()
        };
        let count = counts.entry(kind).or_default();
        *count = count.saturating_add(blocker.count);
    }
    let event = AgentEvent {
        agent_id: agent_id.to_string(),
        event: Some(Event::AgentUpdateProgress(v1::AgentUpdateProgress {
            operation_id: update.operation_id.clone(),
            target_version: update.target_version.clone(),
            stage: stage as i32,
            expected_binary_sha256: expected_binary_sha256.to_string(),
            error_code: error_code.to_string(),
            retryable,
            rolled_back,
            blockers: counts
                .into_iter()
                .map(|(kind, count)| v1::AgentUpdateBlocker {
                    kind,
                    resource_id: String::new(),
                    count,
                })
                .collect(),
        })),
    };
    if let Err(error) = client
        .publish(subject.to_string(), event.encode_to_vec().into())
        .await
    {
        warn!(%error, operation_id = %update.operation_id, ?stage, "failed to publish self-update progress");
    }
}

/// Diagnostic counters for the same ownership layers as the admission proof.
/// They can overlap and are not a count of distinct commands.
pub(super) fn native_update_blockers(
    drain: &UpdateDrain,
    engine: &Engine,
    handover: bool,
) -> Vec<opengeni_agent_platform::UpdateBlocker> {
    let Some(pending) = drain.snapshot() else {
        return vec![opengeni_agent_platform::UpdateBlocker {
            kind: "native_cleanup".into(),
            resource_id: String::new(),
            count: 1,
        }];
    };
    let admission = engine.admission_snapshot();
    let (live, running) = if handover {
        engine.handover_counts()
    } else {
        (0, 0)
    };
    [
        ("upload", pending.uploads),
        (
            "native_request",
            pending
                .routed
                .saturating_sub(if handover { pending.handover } else { 0 }),
        ),
        ("native_operation", engine.live_ops().saturating_sub(live)),
        ("native_light_running", admission.light_running),
        ("native_light_queued", admission.light_queued),
        (
            "native_heavy_running",
            admission.heavy_running.saturating_sub(running),
        ),
        ("native_heavy_queued", admission.heavy_queued),
    ]
    .into_iter()
    .filter(|(_, count)| *count > 0)
    .map(|(kind, count)| opengeni_agent_platform::UpdateBlocker {
        kind: kind.into(),
        resource_id: String::new(),
        count: u32::try_from(count).unwrap_or(u32::MAX),
    })
    .collect()
}

/// Why an update cannot proceed yet. With `handover`, jobs the update will
/// hand to its successor image do not count; anything else still does.
/// One self-update step, counted as work in progress while it is held.
pub(super) struct UpdateStep(pub(super) Arc<std::sync::atomic::AtomicUsize>);

impl UpdateStep {
    pub(super) fn begin(steps: &Arc<std::sync::atomic::AtomicUsize>) -> Self {
        steps.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Self(steps.clone())
    }
}

impl Drop for UpdateStep {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    }
}

pub(super) fn update_busy_code(
    update_drain: &UpdateDrain,
    engine: &Engine,
    handover: bool,
) -> Option<&'static str> {
    let pending = update_drain.snapshot();
    let admission = engine.admission_snapshot();
    let (handed_live, handed_running) = if handover {
        engine.handover_counts()
    } else {
        (0, 0)
    };
    match pending {
        None => Some(update_drain.unavailable_code()),
        Some(pending) if pending.uploads > 0 => Some("update_busy_uploads"),
        Some(pending)
            if pending.routed > if handover { pending.handover } else { 0 }
                // A completed child may still own an unconsumed terminal result.
                || engine.live_ops() > handed_live
                || admission.light_running > 0
                || admission.light_queued > 0
                || admission.heavy_running > handed_running
                || admission.heavy_queued > 0 =>
        {
            Some("update_busy_work")
        }
        Some(_) => None,
    }
}
