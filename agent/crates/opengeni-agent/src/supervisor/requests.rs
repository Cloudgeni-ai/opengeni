//! Routing each control request to the work that answers it, and publishing the answer.

use crate::credential_renewal::{renew_now, RenewNowError};
use crate::dispatch::{self, DispatchContext};
use crate::engine::Engine;
use crate::uploads::update_drain::WorkReservation;
use opengeni_agent_engine::admission::JobClass;
use opengeni_agent_platform::Platform;
use opengeni_agent_proto::v1::{self, ControlRequest, ControlResponse};
use prost::Message as _;
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::task::JoinSet;
use tracing::{debug, error, warn};

use super::lanes::{bulk_frame_sink, control_event_sink};
use super::links::WorkspaceLink;
use super::{millis_u64, Supervisor};

pub(super) type ReplyScope = (Option<String>, String, String);

pub(super) type ReplyJournal = Arc<std::sync::Mutex<crate::rpc_replay::Registry>>;

/// What the agent counts of its uploads as in use: every upload request
/// being served, and the accepted transactions while their clients keep
/// sending. An abandoned transaction stops counting once uploads have been
/// silent for the window, so it cannot keep its sandbox awake for ever.
#[derive(Default)]
pub(super) struct UploadActivity {
    pub(super) serving: std::sync::atomic::AtomicUsize,
    pub(super) last: std::sync::Mutex<Option<Instant>>,
}

impl UploadActivity {
    /// Counts one upload request from its admission until it is served.
    pub(super) fn serve(self: &Arc<Self>) -> ServingUpload {
        self.serving.fetch_add(1, Ordering::AcqRel);
        self.touch();
        ServingUpload(self.clone())
    }

    pub(super) fn touch(&self) {
        *self
            .last
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Instant::now());
    }

    /// The uploads in use at `now`, given how many transactions are accepted.
    pub(super) fn in_use_at(&self, now: Instant, accepted: usize, silence: Duration) -> usize {
        let recent = self
            .last
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some_and(|at| now.saturating_duration_since(at) <= silence);
        self.serving.load(Ordering::Acquire) + if recent { accepted } else { 0 }
    }
}

/// One upload request being served; its end also counts as upload traffic.
pub(super) struct ServingUpload(pub(super) Arc<UploadActivity>);

impl Drop for ServingUpload {
    fn drop(&mut self) {
        self.0.touch();
        self.0.serving.fetch_sub(1, Ordering::AcqRel);
    }
}

impl<P: Platform + 'static> Supervisor<P> {
    pub(super) fn retain_reply_scope(&self, mut link: WorkspaceLink<P>) -> Arc<WorkspaceLink<P>> {
        let key = (
            link.api_url.clone(),
            link.connection_id.clone(),
            link.subject_prefix(),
        );
        link.replies = self
            .reply_journals
            .lock()
            .expect("reply scopes")
            .entry(key)
            .or_insert_with(|| link.replies.clone())
            .clone();
        let lane_key = (link.connection_id.clone(), link.subject_prefix());
        let mut lanes = self.frame_lanes.lock().expect("frame lanes");
        if let Some(adopted) = lanes.adopted.remove(&lane_key) {
            // Jobs continued from the predecessor image publish here.
            link.bulk_tx = adopted;
        }
        lanes.links.insert(lane_key, link.bulk_tx.clone());
        drop(lanes);
        Arc::new(link)
    }

    pub(super) fn collect_replies(&self) {
        for journal in self.reply_journals.lock().expect("reply scopes").values() {
            journal.lock().expect("control receipts").collect();
        }
    }

    /// Decodes one request and routes it: `ping` is answered inline (liveness
    /// never enters admission), `exec` runs as an engine job through the
    /// legacy adapter, and every other op runs on its own task behind an
    /// engine admission ticket (fair ordering + derived breakers; the runner
    /// holds no concurrency policy — LIMITS-DOCTRINE).
    #[allow(clippy::too_many_lines)]
    pub(super) async fn route_message(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        message: async_nats::Message,
        rpc_tasks: &mut JoinSet<()>,
    ) {
        // Every control delivery, direct or replayed, must carry a valid
        // signature once the control plane has handed this agent its keys.
        if !crate::control_signature::request_is_authorized(
            &link.creds.control_verification_keys,
            message.subject.as_str(),
            message.headers.as_ref(),
            message.payload.as_ref(),
        ) {
            warn!(
                subject = message.subject.as_str(),
                "refused a control request without a valid signature"
            );
            if let Some(reply) = message.reply.clone() {
                let request_id = ControlRequest::decode(message.payload.as_ref())
                    .map(|request| request.request_id)
                    .unwrap_or_default();
                publish_response(
                    client,
                    reply,
                    dispatch::protocol_error(
                        request_id,
                        "control request signature is missing or invalid",
                    ),
                    "control_signature",
                    client.server_info().max_payload,
                )
                .await;
            }
            return;
        }
        let prefix = format!("{}.replay.", link.rpc_subject());
        let Some(suffix) = message.subject.as_str().strip_prefix(&prefix) else {
            self.route_request(link, client, message, rpc_tasks).await;
            return;
        };
        let Some(reply) = message.reply.clone() else {
            return;
        };
        let admission = link
            .replies
            .lock()
            .expect("control receipts")
            .admit(suffix, &message.payload);
        match admission {
            crate::rpc_replay::Admission::New(receipt) => {
                crate::rpc_replay::scope(
                    Some(receipt),
                    self.route_request(link, client, message, rpc_tasks),
                )
                .await;
            }
            crate::rpc_replay::Admission::Existing(receipt) => {
                let client = client.clone();
                rpc_tasks.spawn(async move {
                    receipt.deliver(&client, reply).await;
                });
            }
            crate::rpc_replay::Admission::Rejected(reason) => {
                // Refusing this delivery does not prove that an earlier attempt
                // never executed. Return that uncertainty promptly, not silence.
                warn!(?reason, "rejected control delivery");
                let request_id = ControlRequest::decode(message.payload.as_ref())
                    .map(|request| request.request_id)
                    .unwrap_or_default();
                publish_response(
                    client,
                    reply,
                    reason.response(request_id),
                    "control_replay",
                    client.server_info().max_payload,
                )
                .await;
            }
        }
    }

    #[allow(clippy::too_many_lines)]
    pub(super) async fn route_request(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        message: async_nats::Message,
        rpc_tasks: &mut JoinSet<()>,
    ) {
        let Some(reply) = message.reply.clone() else {
            warn!("dropping rpc with no reply inbox");
            return;
        };
        let max_payload = client.server_info().max_payload;
        let mut request = match ControlRequest::decode(message.payload.as_ref()) {
            Ok(request) => request,
            Err(decode_error) => {
                error!(error = %decode_error, "undecodable ControlRequest");
                let payload = dispatch::dispatch_bytes(
                    message.payload.as_ref(),
                    &link.platform,
                    &self.ctx(link, max_payload),
                );
                if let Err(publish_error) = client.publish(reply, payload.into()).await {
                    warn!(error = %publish_error, "failed to publish protocol error reply");
                }
                return;
            }
        };
        if let Some(api_url) = link.api_url.as_deref() {
            crate::codemode::bind_connection_origin(
                &mut request,
                api_url,
                &link.creds.workspace_id,
            );
        }
        let request_id = request.request_id.clone();
        let label = op_label(&request);
        let route = classify(&request);
        // The reservation is synchronous with the update fence, before any task
        // can be spawned but not yet visible in the engine's admission counters.
        let upload = crate::uploads::handles(&request);
        let reservation = if upload
            || !matches!(
                &route,
                Route::Liveness | Route::AgentUpdate(_) | Route::CredentialRenew
            ) {
            let identity = upload
                .then(|| crate::uploads::identity(&request, &link.connection_id))
                .flatten();
            let admitted = if matches!(route, Route::OpControl) {
                self.update_drain.reserve_control()
            } else {
                self.update_drain.reserve_work(identity)
            };
            let Some(reservation) = admitted else {
                publish_response(
                    client,
                    reply,
                    dispatch::update_draining_reply(request_id, label),
                    label,
                    max_payload,
                )
                .await;
                return;
            };
            reservation.describe(format!("{label} request {request_id}"));
            Some(reservation)
        } else {
            None
        };
        if crate::uploads::handles(&request) {
            let uploads = link.uploads.clone();
            let platform = link.platform.clone();
            let shutdown = link.shutdown.clone();
            let global_shutdown = self.shutdown.clone();
            let client = client.clone();
            let reply_reservation = reservation.expect("upload reservation");
            let worker_reservation = reply_reservation.clone();
            let serving = self.upload_activity.serve();
            spawn_admitted_rpc(rpc_tasks, reply_reservation, async move {
                // A blocking filesystem call outlives cancellation of its reply task.
                let response = opengeni_agent_platform::spawn_blocking_reserved(move || {
                    let _serving = serving;
                    uploads.lock().expect("upload registry").serve_reserved(
                        platform.as_ref(),
                        &request,
                        // RPC admission is scoped to this exact connection's
                        // subject. Session route epochs are pinned per upload;
                        // they are not a machine-wide generation.
                        &|| !shutdown.is_requested() && !global_shutdown.is_requested(),
                        &worker_reservation,
                    )
                })
                .await;
                match response {
                    Ok(response) => {
                        publish_response(&client, reply, response, label, max_payload).await;
                    }
                    Err(error) => {
                        warn!(%error, "transactional upload task failed; outcome unknown");
                        publish_response(
                            &client,
                            reply,
                            crate::uploads::unknown_response(request_id),
                            label,
                            max_payload,
                        )
                        .await;
                    }
                }
            });
            return;
        }
        if crate::transfers::handles(&request) {
            let reservation = reservation.expect("transfer reservation");
            // The transfer itself holds back an update, and a sandbox's sleep,
            // until it ends. This answer does not wait for it.
            let held = self.upload_activity.serve();
            let response = opengeni_agent_platform::with_work_reservation_sync(
                Some(reservation.clone()),
                || link.transfers.serve(&link.platform, &request, held),
            );
            let client = client.clone();
            spawn_admitted_rpc(rpc_tasks, reservation, async move {
                publish_response(&client, reply, response, label, max_payload).await;
            });
            return;
        }
        match route {
            Route::Liveness => {
                debug!(request_id = %request_id, op = label, "serving liveness rpc outside admission");
                if let Some(v1::control_request::Op::Ping(ping)) = &request.op {
                    if ping.control_replay_window_ms != 0 {
                        let issued = link
                            .replies
                            .lock()
                            .expect("control receipts")
                            .issue_batch(Duration::from_millis(ping.control_replay_window_ms));
                        let response = match issued {
                            Ok(token) => v1::ControlResponse {
                                request_id,
                                error: None,
                                result: Some(v1::control_response::Result::Ping(
                                    v1::PingResponse {
                                        nonce: ping.nonce,
                                        agent_monotonic_ms: self
                                            .ctx(link, max_payload)
                                            .monotonic_ms(),
                                        control_replay_tokens: token,
                                    },
                                )),
                            },
                            Err(reason) => reason.response(request_id),
                        };
                        publish_response(client, reply, response, label, max_payload).await;
                        return;
                    }
                }
                serve_request(
                    client,
                    reply,
                    request,
                    &link.platform,
                    &self.ctx(link, max_payload),
                    max_payload,
                )
                .await;
            }
            Route::OpStart(start) => {
                let resource_policy = request.resource_policy;
                self.spawn_op_start(
                    link,
                    client,
                    &request,
                    start,
                    resource_policy,
                    reply,
                    label,
                    reservation.expect("work reservation"),
                    rpc_tasks,
                );
            }
            Route::OpControl => {
                let engine = self.engine.clone();
                let connection_id = link.connection_id.clone();
                let client = client.clone();
                spawn_admitted_rpc(
                    rpc_tasks,
                    reservation.expect("control reservation"),
                    async move {
                        let response =
                            serve_op_control(&engine, &connection_id, request_id, &request);
                        publish_response(&client, reply, response, label, max_payload).await;
                    },
                );
            }
            Route::AgentUpdate(update) => {
                self.spawn_agent_update(link, client, &request, update, reply)
                    .await;
            }
            Route::CredentialRenew => {
                // Bounded by the renewal HTTP timeout. Detached so adopting the
                // renewed file (which restarts this link) cannot cut the reply.
                let connection_id = link.connection_id.clone();
                let compute = link.compute.is_some();
                let client = client.clone();
                let receipt = crate::rpc_replay::current();
                let renewal = tokio::spawn(crate::rpc_replay::scope(receipt, async move {
                    let renewed = if compute {
                        Err(RenewNowError::Unsupported)
                    } else {
                        renew_now(&connection_id).await
                    };
                    let response = credential_renew_response(request_id, renewed);
                    publish_response(&client, reply, response, label, max_payload).await;
                    // Adopting the renewed file restarts this link; send first.
                    let _ = client.flush().await;
                }));
                rpc_tasks.spawn(async move {
                    let _ = renewal.await;
                });
            }
            Route::Work(class) => {
                let client = client.clone();
                let platform = link.platform.clone();
                let engine = self.engine.clone();
                let ctx = self.ctx(link, max_payload);
                let scope = link.connection_id.clone();
                spawn_admitted_rpc(
                    rpc_tasks,
                    reservation.expect("work reservation"),
                    async move {
                        let op = crate::engine::scoped_op_id(&scope, &request_id);
                        let origin =
                            crate::engine::scoped_origin(&scope, crate::engine::LEGACY_ORIGIN);
                        let ticket = match engine.admit(&op, class, &origin).await {
                            Ok(ticket) => ticket,
                            Err(reason) => {
                                let response =
                                    dispatch::breaker_reply_error(request_id, label, reason);
                                publish_response(&client, reply, response, label, max_payload)
                                    .await;
                                return;
                            }
                        };
                        serve_request(&client, reply, request, &platform, &ctx, max_payload).await;
                        drop(ticket);
                    },
                );
            }
        }
    }

    /// Spawns an `OpStart` onto its own task (admission may park) with the
    /// frame sink bound to the op's subject on the link's CURRENT bulk lane
    /// (`None` between generations — frames drop and OpAttach replay heals;
    /// fire-and-forget by protocol design).
    #[allow(clippy::too_many_arguments)] // a routing seam; bundling would just rename the parts
    pub(super) fn spawn_op_start(
        &self,
        link: &WorkspaceLink<P>,
        client: &async_nats::Client,
        request: &ControlRequest,
        start: v1::OpStart,
        resource_policy: Option<v1::OperationResourcePolicy>,
        reply: async_nats::Subject,
        label: &'static str,
        reservation: WorkReservation,
        rpc_tasks: &mut JoinSet<()>,
    ) {
        let max_payload = client.server_info().max_payload;
        let client = client.clone();
        let engine = self.engine.clone();
        let platform = link.platform.clone();
        let ctx = self.ctx(link, max_payload);
        let scope = link.connection_id.clone();
        let request_id = request.request_id.clone();
        let (request_epoch, held_epoch) = (request.epoch, ctx.epoch);
        let subject = link.op_subject(&request_id);
        // Only a link that can continue jobs across an update tags them.
        let frame_subject = self.handover_enabled().then(|| subject.clone());
        let sink = bulk_frame_sink(link.bulk_tx.clone(), subject, self.engine.clone());
        let completion_sink = control_event_sink(link.control.clone(), link.events_subject());
        spawn_admitted_rpc(rpc_tasks, reservation, async move {
            let response = if request_epoch != 0 && request_epoch < held_epoch {
                dispatch::fenced_reply(request_id, request_epoch, held_epoch)
            } else {
                crate::ops::serve_op_start_scoped_with_policy(
                    &engine,
                    &platform,
                    &scope,
                    sink,
                    request_id,
                    start,
                    resource_policy,
                    frame_subject,
                    Some(completion_sink),
                )
                .await
            };
            publish_response(&client, reply, response, label, max_payload).await;
        });
    }
}

/// How a decoded control RPC is served.
pub(super) enum Route {
    /// Answered inline on the serve loop — liveness never enters admission.
    Liveness,
    /// Starts an op-stream job (admission may park; runs on its own task).
    OpStart(v1::OpStart),
    /// Op-control (cancel/query/attach): engine state + routing only — served
    /// inline like liveness (admission gates job STARTS, never byte flow).
    OpControl,
    /// Process-global signed self-update, coordinated outside host admission.
    AgentUpdate(v1::AgentUpdateApplyRequest),
    /// Renew this connection's credentials now; touches no host work.
    CredentialRenew,
    /// Runs on its own task behind an engine admission ticket of this class.
    Work(JobClass),
}

/// Classifies a decoded RPC. Request/reply platform work is light; `ping`
/// bypasses admission entirely (liveness ⊥ work — invariant #4).
pub(super) fn classify(request: &ControlRequest) -> Route {
    use v1::control_request::Op;
    match &request.op {
        Some(Op::Ping(_)) => Route::Liveness,
        Some(Op::OpStart(start)) => Route::OpStart(start.clone()),
        Some(Op::OpCancel(_) | Op::OpQuery(_) | Op::OpAttach(_) | Op::OpRelease(_)) => {
            Route::OpControl
        }
        Some(Op::AgentUpdateApply(update)) => Route::AgentUpdate(update.clone()),
        Some(Op::CredentialRenew(_)) => Route::CredentialRenew,
        _ => Route::Work(JobClass::Light),
    }
}

/// Serves the three operation-control messages against one connection's local
/// namespace. Keeping this outside `route_message` makes the transport router
/// a compact policy table instead of embedding protocol mechanics in it.
pub(super) fn serve_op_control(
    engine: &Arc<Engine>,
    scope: &str,
    request_id: String,
    request: &ControlRequest,
) -> ControlResponse {
    use v1::control_request::Op;
    match &request.op {
        Some(Op::OpCancel(cancel)) => {
            crate::ops::serve_op_cancel_scoped(engine, scope, request_id, cancel)
        }
        Some(Op::OpQuery(query)) => {
            crate::ops::serve_op_query_scoped(engine, scope, request_id, query)
        }
        Some(Op::OpAttach(attach)) => {
            crate::ops::serve_op_attach_scoped(engine, scope, request_id, attach)
        }
        Some(Op::OpRelease(release)) => {
            crate::ops::serve_op_release_scoped(engine, scope, request_id, release)
        }
        _ => unreachable!("classified OpControl"),
    }
}

/// The three macOS desktop permissions, read without prompting. `None` off
/// macOS desktop builds, where the control plane must treat them as unknown.
#[cfg(all(target_os = "macos", feature = "macos-desktop"))]
#[allow(clippy::unnecessary_wraps)] // Shared signature with the non-macOS implementation below.
pub(super) fn mac_desktop_permissions() -> Option<v1::MacDesktopPermissions> {
    let grants = opengeni_agent_platform::desktop_grants();
    Some(v1::MacDesktopPermissions {
        screen_recording: grants.screen_recording,
        accessibility: grants.accessibility,
        input_monitoring: grants.input_monitoring,
    })
}

#[cfg(not(all(target_os = "macos", feature = "macos-desktop")))]
pub(super) fn mac_desktop_permissions() -> Option<v1::MacDesktopPermissions> {
    None
}

/// The reply to a CredentialRenewRequest. Failures carry a stable
/// `failure_code` so the control plane can explain them without parsing text.
pub(super) fn credential_renew_response(
    request_id: String,
    outcome: Result<bool, RenewNowError>,
) -> v1::ControlResponse {
    match outcome {
        Ok(consented_screen_control) => v1::ControlResponse {
            request_id,
            error: None,
            result: Some(v1::control_response::Result::CredentialRenew(
                v1::CredentialRenewResponse {
                    renewed: true,
                    consented_screen_control,
                },
            )),
        },
        Err(error) => {
            let mut detail = HashMap::new();
            detail.insert("failure_code".to_string(), error.code().to_string());
            v1::ControlResponse {
                request_id,
                error: Some(v1::AgentError {
                    code: v1::ErrorCode::Os as i32,
                    message: format!("credential renewal failed: {}", error.code()),
                    retryable: error.retryable(),
                    detail,
                }),
                result: None,
            }
        }
    }
}

/// Dispatch one already-decoded request and publish its typed response. This
/// function owns no connection-generation state. The generation waits on its
/// independently retained execution; disconnect does not cancel accepted work. (No duration
/// policing here: an op producing output is healthy at any age — the
/// LIMITS-DOCTRINE health rule; liveness is the op-stream progress cadence.)
pub(super) async fn serve_request<P: Platform>(
    client: &async_nats::Client,
    reply: async_nats::Subject,
    request: ControlRequest,
    platform: &Arc<P>,
    ctx: &DispatchContext,
    max_payload: usize,
) {
    let label = op_label(&request);
    let request_id = request.request_id.clone();
    let started = Instant::now();
    let response = dispatch::dispatch(request, platform, ctx).await;
    debug!(
        request_id = %request_id,
        op = label,
        elapsed_ms = millis_u64(started.elapsed()),
        "served control rpc"
    );
    publish_response(client, reply, response, label, max_payload).await;
}

/// Generation tasks wait on, but do not own, accepted physical work. Dropping
/// their JoinHandle detaches the actual worker; its guard covers execution and
/// transport settlement on the original client, even after another link updates.
pub(super) fn spawn_admitted_rpc<F>(tasks: &mut JoinSet<()>, reservation: WorkReservation, work: F)
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let receipt = crate::rpc_replay::current();
    let actual = tokio::spawn(crate::rpc_replay::scope(
        receipt,
        opengeni_agent_platform::with_work_reservation(Some(reservation), work),
    ));
    tasks.spawn(async move {
        if let Err(error) = actual.await {
            warn!(%error, "accepted control worker ended without a complete receipt");
        }
    });
}

/// Encode and publish a response with the generic negotiated-payload guard. A
/// payload failure remains an operation-level typed outcome and never changes
/// heartbeat or machine-liveness state.
pub(super) async fn publish_response(
    client: &async_nats::Client,
    reply: async_nats::Subject,
    response: v1::ControlResponse,
    label: &'static str,
    max_payload: usize,
) {
    let reservation = opengeni_agent_platform::current_work_reservation();
    let request_id = response.request_id.clone();
    let encoded = response.encode_to_vec();
    let payload = if max_payload > 0 && encoded.len() > max_payload {
        warn!(
            request_id = %request_id,
            op = label,
            encoded_bytes = encoded.len(),
            max_payload,
            liveness_affected = false,
            "reply exceeds negotiated max payload; replacing it with typed error"
        );
        dispatch::oversized_reply_error(request_id, label, encoded.len(), max_payload)
            .encode_to_vec()
    } else {
        encoded
    };

    if let Some(receipt) = crate::rpc_replay::current() {
        receipt.complete(payload, reservation);
        receipt.deliver(client, reply).await;
    } else if let Some(_reservation) = reservation {
        // Attach the reply's receipt to its actual publication command. A
        // reconnect must fail that receipt rather than redeem it on a socket
        // that never wrote the old reply. This is not a consumer storage ACK.
        if let Err(flush_error) = client.publish_with_flush(reply, payload.into()).await {
            warn!(error = %flush_error, op = label, "control rpc reply transport did not settle");
        }
    } else {
        let mut headers = async_nats::HeaderMap::new();
        headers.insert("Opengeni-Control-Replay", "2");
        if let Err(publish_error) = client
            .publish_with_headers(reply, headers, payload.into())
            .await
        {
            warn!(error = %publish_error, op = label, "failed to publish control rpc reply");
        }
    }
}

/// A short label for the op in a `ControlRequest`, for structured logs. Never
/// logs payload contents (no secret leakage, §10.6).
pub(super) fn op_label(req: &ControlRequest) -> &'static str {
    use v1::control_request::Op;
    match &req.op {
        Some(Op::Ping(_)) => "ping",
        Some(Op::Hello(_)) => "hello",
        Some(Op::Resume(_)) => "resume",
        Some(Op::FsRead(_)) => "fs_read",
        Some(Op::FsWrite(_)) => "fs_write",
        Some(Op::FsList(_)) => "fs_list",
        Some(Op::FsMkdir(_)) => "fs_mkdir",
        Some(Op::FsMove(_)) => "fs_move",
        Some(Op::FsStat(_)) => "fs_stat",
        Some(Op::FsRemove(_)) => "fs_remove",
        Some(Op::PtyOpen(_)) => "pty_open",
        Some(Op::PtyWrite(_)) => "pty_write",
        Some(Op::PtyResize(_)) => "pty_resize",
        Some(Op::PtyClose(_)) => "pty_close",
        Some(Op::DesktopEnsure(_)) => "desktop_ensure",
        Some(Op::DesktopInput(_)) => "desktop_input",
        Some(Op::DesktopScreenshot(_)) => "desktop_screenshot",
        Some(Op::BrowserControlEnsure(_)) => "browser_control_ensure",
        Some(Op::BrowserControlHttp(_)) => "browser_control_http",
        Some(Op::BrowserControlHttpRead(_)) => "browser_control_http_read",
        Some(Op::BrowserFramesOpen(_)) => "browser_frames_open",
        Some(Op::ComputerFramesOpen(_)) => "computer_frames_open",
        Some(Op::AgentUpdateApply(_)) => "agent_update_apply",
        Some(Op::CredentialRenew(_)) => "credential_renew",
        Some(Op::Metrics(_)) => "metrics",
        Some(Op::UpdateMayProceed(_)) => "update_may_proceed",
        // Op-stream (v1.1) — wire types present; no runtime serves them yet.
        Some(Op::OpStart(_)) => "op_start",
        Some(Op::OpCancel(_)) => "op_cancel",
        Some(Op::OpQuery(_)) => "op_query",
        Some(Op::OpAttach(_)) => "op_attach",
        Some(Op::OpRelease(_)) => "op_release",
        Some(Op::WriteChunk(_)) => "write_chunk",
        None => "none",
    }
}
