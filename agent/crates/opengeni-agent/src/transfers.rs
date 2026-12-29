//! File transfers between this machine and storage: one job per operation ID.
//!
//! A transfer needs the control connection only to be started and asked about.
//! It runs on a thread of its own, so it goes on while the connection is away,
//! and starting the same ID again returns the running or finished job.

use opengeni_agent_platform::transfer::{self, Transfer};
use opengeni_agent_platform::{Platform, PlatformError, PlatformResult};
use opengeni_agent_proto::v1::{self, control_request::Op, control_response::Result as ResultBody};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};
use tracing::info;

use v1::op_start::Op as Asked;

const NAMESPACE: &str = "xfer-";

/// The ID becomes part of the staged file's name.
const MAX_ID_LENGTH: usize = 128;

/// How long an ended transfer can be asked about. Starting it again after that
/// is safe: it finds its file in place.
const REMEMBERED: Duration = Duration::from_secs(24 * 60 * 60);

/// Reserved so that a query or cancellation finds its owner without guessing.
pub fn is_transfer_id(id: &str) -> bool {
    id.starts_with(NAMESPACE)
}

/// Whether `request` belongs to a file transfer.
pub fn handles(request: &v1::ControlRequest) -> bool {
    match &request.op {
        Some(Op::OpStart(start)) => {
            matches!(start.op, Some(Asked::FileFetch(_) | Asked::FileSend(_)))
        }
        Some(Op::OpQuery(op)) => is_transfer_id(&op.op_id),
        Some(Op::OpCancel(op)) => is_transfer_id(&op.op_id),
        Some(Op::OpAttach(op)) => is_transfer_id(&op.op_id),
        Some(Op::OpRelease(op)) => is_transfer_id(&op.op_id),
        _ => false,
    }
}

/// The transfers of one connection. Dropping it cancels those still running.
#[derive(Default)]
pub struct Transfers {
    jobs: Mutex<HashMap<String, Arc<Job>>>,
}

struct Job {
    /// What was asked for, without the signed addresses. `None` if the operation
    /// was cancelled before it was started.
    request: Option<Asked>,
    transfer: Arc<Transfer>,
    exit: Mutex<Option<v1::OpExit>>,
    ended: OnceLock<Instant>,
}

impl Transfers {
    /// Answers one request without waiting for any transfer. `held` is kept
    /// until a transfer this request starts has ended.
    pub fn serve<P: Platform + 'static>(
        &self,
        platform: &Arc<P>,
        request: &v1::ControlRequest,
        held: impl Send + 'static,
    ) -> v1::ControlResponse {
        let result = match &request.op {
            Some(Op::OpStart(start)) if request.resource_policy.is_none() => {
                self.start(platform, &request.request_id, start, held)
            }
            Some(Op::OpQuery(query)) => Ok(ResultBody::OpStatus(self.status(&query.op_id))),
            Some(Op::OpCancel(cancel)) => self.cancel(&cancel.op_id),
            _ => Err(refusal(
                v1::ErrorCode::Unsupported,
                "file transfers have no output, resource policy or release; use OpQuery",
            )),
        };
        let (result, error) = match result {
            Ok(result) => (Some(result), None),
            Err(error) => (None, Some(error)),
        };
        v1::ControlResponse {
            request_id: request.request_id.clone(),
            error,
            result,
        }
    }

    fn jobs(&self) -> MutexGuard<'_, HashMap<String, Arc<Job>>> {
        self.jobs.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn start<P: Platform + 'static>(
        &self,
        platform: &Arc<P>,
        id: &str,
        start: &v1::OpStart,
        held: impl Send + 'static,
    ) -> Result<ResultBody, v1::AgentError> {
        check_id(id)?;
        let Some(request @ (Asked::FileFetch(_) | Asked::FileSend(_))) = &start.op else {
            return Err(refusal(v1::ErrorCode::Protocol, "expected a file transfer"));
        };
        if start.window_bytes != 0 || start.deadline_ms != 0 {
            return Err(refusal(
                v1::ErrorCode::Unsupported,
                "file transfers have no stream window or deadline",
            ));
        }
        let asked = without_addresses(request);
        let mut jobs = self.jobs();
        jobs.retain(|_, job| job.is_remembered(Instant::now()));
        if let Some(job) = jobs.get(id) {
            if job.request.as_ref().is_some_and(|first| *first != asked) {
                return Err(refusal(
                    v1::ErrorCode::Protocol,
                    "this operation was started with another request",
                ));
            }
            return Ok(ResultBody::OpStart(v1::OpStarted {
                accepted: job.request.is_some(),
                status: Some(job.status(id)),
            }));
        }
        let job = Arc::new(Job {
            request: Some(asked),
            transfer: Arc::default(),
            exit: Mutex::default(),
            ended: OnceLock::new(),
        });
        jobs.insert(id.into(), job.clone());
        drop(jobs);
        let status = job.status(id);
        let running = Running {
            id: id.into(),
            job,
            began: Instant::now(),
        };
        let (platform, request) = (platform.clone(), request.clone());
        opengeni_agent_platform::spawn_blocking_reserved(move || {
            let _held = held;
            let result = running.run(&*platform, &request);
            running.end(result);
        });
        Ok(ResultBody::OpStart(v1::OpStarted {
            accepted: true,
            status: Some(status),
        }))
    }

    fn status(&self, id: &str) -> v1::OpStatus {
        self.jobs().get(id).map_or_else(
            || v1::OpStatus {
                op_id: id.into(),
                state: v1::OpState::Lost as i32,
                lost_reason: v1::OpLostReason::AgentRestarted as i32,
                ..Default::default()
            },
            |job| job.status(id),
        )
    }

    /// Answers with a cancelled status when the transfer will publish nothing,
    /// otherwise with where it is: publishing its result, or ended.
    fn cancel(&self, id: &str) -> Result<ResultBody, v1::AgentError> {
        check_id(id)?;
        let mut jobs = self.jobs();
        // Remembered also when unknown, so a start that arrives late does nothing.
        let job = jobs.entry(id.into()).or_insert_with(|| {
            Arc::new(Job {
                request: None,
                transfer: Arc::default(),
                exit: Mutex::default(),
                ended: Instant::now().into(),
            })
        });
        if job.exit().is_none() {
            job.transfer.cancel();
        }
        Ok(ResultBody::OpStatus(job.status(id)))
    }
}

impl Drop for Transfers {
    fn drop(&mut self) {
        for job in self.jobs().values() {
            job.transfer.cancel();
        }
    }
}

impl Job {
    fn is_remembered(&self, now: Instant) -> bool {
        self.ended
            .get()
            .is_none_or(|ended| now.saturating_duration_since(*ended) < REMEMBERED)
    }

    fn exit(&self) -> MutexGuard<'_, Option<v1::OpExit>> {
        self.exit.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn status(&self, id: &str) -> v1::OpStatus {
        let exit = self.exit().clone().or_else(|| {
            self.transfer.is_cancelled().then(|| v1::OpExit {
                cancelled: true,
                ..Default::default()
            })
        });
        let state = if exit.is_some() {
            v1::OpState::Complete
        } else {
            v1::OpState::Running
        };
        v1::OpStatus {
            op_id: id.into(),
            state: state as i32,
            exit,
            transferred_bytes: self.transfer.bytes(),
            ..Default::default()
        }
    }
}

/// A job on its own thread. It ends as failed if that thread panics.
struct Running {
    id: String,
    job: Arc<Job>,
    began: Instant,
}

impl Running {
    fn run(&self, platform: &impl Platform, request: &Asked) -> PlatformResult<v1::OpExit> {
        let content = |size: u64, sha256: String| v1::OpExit {
            digests: [("sha256".into(), sha256)].into(),
            totals: [("content".into(), size)].into(),
            ..Default::default()
        };
        match request {
            Asked::FileFetch(fetch) => {
                let outcome = platform.file_fetch(&self.id, fetch, &self.job.transfer)?;
                Ok(v1::OpExit {
                    file_fetch_outcome: outcome as i32,
                    ..content(fetch.size.unwrap_or_default(), fetch.sha256.clone())
                })
            }
            Asked::FileSend(send) => {
                let sent_file = platform.file_send(send, &self.job.transfer)?;
                Ok(content(sent_file.size, hex::encode(sent_file.sha256)))
            }
            _ => unreachable!("only file transfers are started"),
        }
    }

    fn end(&self, result: PlatformResult<v1::OpExit>) {
        let mut exit = result.unwrap_or_else(|error| failed(&error));
        exit.duration_ms = u64::try_from(self.began.elapsed().as_millis()).unwrap_or(u64::MAX);
        info!(
            operation = %self.id,
            bytes = self.job.transfer.bytes(),
            duration_ms = exit.duration_ms,
            cancelled = exit.cancelled,
            failure = %exit.failure_code,
            "file transfer ended"
        );
        let _ = self.job.ended.set(Instant::now());
        *self.job.exit() = Some(exit);
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        let mut exit = self.job.exit();
        if exit.is_none() {
            *exit = Some(failed(&PlatformError::os(
                "the transfer ended unexpectedly",
            )));
            let _ = self.job.ended.set(Instant::now());
        }
    }
}

fn failed(error: &PlatformError) -> v1::OpExit {
    // Read by a person, so without the error's class in front.
    let message = match error {
        PlatformError::Os { message, .. } => Some(message.clone()),
        _ => None,
    };
    let mut error = error.to_agent_error();
    let class = error.code();
    let mut detail = std::mem::take(&mut error.detail);
    let code = detail
        .remove("failure_code")
        .unwrap_or_else(|| match class {
            v1::ErrorCode::Unsupported | v1::ErrorCode::RunAsUnknownUser => {
                transfer::REQUEST.into()
            }
            _ => transfer::IO.into(),
        });
    if code == transfer::CANCELLED {
        return v1::OpExit {
            cancelled: true,
            ..Default::default()
        };
    }
    detail.insert("message".into(), message.unwrap_or(error.message));
    v1::OpExit {
        failure_code: code,
        failure_detail: detail,
        ..Default::default()
    }
}

/// `request` without its signed addresses, which may be signed again.
fn without_addresses(request: &Asked) -> Asked {
    let mut asked = request.clone();
    match &mut asked {
        Asked::FileFetch(fetch) => fetch.url.clear(),
        Asked::FileSend(send) => {
            for part in send.upload.iter_mut().flat_map(|upload| &mut upload.parts) {
                part.url.clear();
            }
        }
        _ => {}
    }
    asked
}

fn check_id(id: &str) -> Result<(), v1::AgentError> {
    let valid = is_transfer_id(id)
        && (NAMESPACE.len() + 1..=MAX_ID_LENGTH).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_');
    if valid {
        return Ok(());
    }
    Err(refusal(
        v1::ErrorCode::Protocol,
        "a file transfer's operation ID is xfer- followed by letters, digits, - or _",
    ))
}

fn refusal(code: v1::ErrorCode, message: &str) -> v1::AgentError {
    v1::AgentError {
        code: code as i32,
        message: message.into(),
        retryable: false,
        detail: [("failure_code".into(), transfer::REQUEST.into())].into(),
    }
}

#[cfg(test)]
pub(crate) mod tests;
