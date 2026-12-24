//! Connection-instance-local transactional upload lifecycle. No op frames,
//! child processes, implicit authority, automatic retries, or restart adoption.

pub(crate) use opengeni_agent_engine::update_drain;
use opengeni_agent_platform::{transactional_write::TransactionalWrite, Platform, PlatformError};
use opengeni_agent_proto::v1::{self, control_request::Op, control_response::Result as ResultBody};
use std::collections::HashMap;
use std::time::{Duration, Instant};
use update_drain::{UploadIdentity, WorkReservation};

/// Existing protocol chunk bound (not a host workload policy).
const CHUNK_BYTES: usize = 512 * 1024;

/// How long an accepted upload may go without any request before its sender
/// counts as gone. A sender asks again within seconds, so this only ends uploads
/// whose server stopped midway or whose cancellation never arrived.
pub const ABANDONED_AFTER: Duration = Duration::from_secs(60 * 60);

/// A disjoint operation namespace so query/cancel can route without guessing.
pub fn is_upload_id(id: &str) -> bool {
    id.starts_with("fsw-")
}

/// A handler panic/poisoned registry cannot establish whether publication won.
pub fn unknown_response(request_id: String) -> v1::ControlResponse {
    v1::ControlResponse {
        request_id,
        error: Some(error(
            v1::ErrorCode::Os,
            "WRITE_OUTCOME_UNKNOWN",
            "upload outcome is unknown; do not restart or retry the write",
        )),
        result: None,
    }
}

/// True only for transactional operations, including unsupported attachment.
pub fn handles(request: &v1::ControlRequest) -> bool {
    match &request.op {
        Some(Op::OpStart(start)) => matches!(start.op, Some(v1::op_start::Op::FsWrite(_))),
        Some(Op::WriteChunk(_)) => true,
        Some(Op::OpQuery(op)) => is_upload_id(&op.op_id),
        Some(Op::OpCancel(op)) => is_upload_id(&op.op_id),
        Some(Op::OpAttach(op)) => is_upload_id(&op.op_id),
        _ => false,
    }
}

#[derive(PartialEq, Eq)]
struct ChunkIdentity {
    seq: u64,
    offset: u64,
    last: bool,
    length: usize,
    digest: blake3::Hash,
}

impl From<&v1::WriteChunk> for ChunkIdentity {
    fn from(chunk: &v1::WriteChunk) -> Self {
        Self {
            seq: chunk.seq,
            offset: chunk.offset,
            last: chunk.last,
            length: chunk.bytes.len(),
            digest: blake3::hash(&chunk.bytes),
        }
    }
}

struct Upload {
    epoch: u32,
    begin: Option<v1::OpStart>,
    staged: Option<Box<dyn TransactionalWrite>>,
    reservation: Option<WorkReservation>,
    last: Option<ChunkIdentity>,
    status: v1::OpStatus,
    /// When the latest request for this upload was served.
    touched: Instant,
}

/// What an abandoned upload still held: dropping it removes the staged file and
/// then lets a waiting update proceed. The removal can block on the filesystem.
pub struct Abandoned {
    _staged: Option<Box<dyn TransactionalWrite>>,
    _reservation: Option<WorkReservation>,
}

/// Owned by one WorkspaceLink: connection scope AND process instance, never
/// shared between links. Records live until the link is dropped; staging drops
/// on cancel/failure/commit. Process death does not mint a resumable transaction.
#[derive(Default)]
pub struct Uploads {
    records: HashMap<String, Upload>,
}

fn error(code: v1::ErrorCode, failure: &str, message: &str) -> v1::AgentError {
    v1::AgentError {
        code: code as i32,
        message: message.into(),
        retryable: false,
        detail: [("failure_code".into(), failure.into())].into(),
    }
}

fn protocol(failure: &str, message: &str) -> v1::AgentError {
    error(v1::ErrorCode::Protocol, failure, message)
}

fn platform_error(error: &PlatformError) -> v1::AgentError {
    let mut wire = error.to_agent_error();
    wire.retryable = false;
    if wire
        .detail
        .get("failure_code")
        .is_some_and(|code| code == "WRITE_FENCED")
    {
        wire.code = v1::ErrorCode::Fenced as i32;
    }
    wire.detail.entry("failure_code".into()).or_insert_with(|| {
        if wire.code == v1::ErrorCode::Unsupported as i32 {
            "WRITE_UNSUPPORTED".into()
        } else {
            "WRITE_IO".into()
        }
    });
    wire
}

fn valid_id(id: &str) -> bool {
    is_upload_id(id)
        && id.len() > 4
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

/// Scope an upload identity without locking its filesystem registry on the
/// control/liveness runtime. The drain owns the accepted identity set.
pub fn identity(request: &v1::ControlRequest, connection: &str) -> Option<UploadIdentity> {
    let operation = match &request.op {
        Some(Op::OpStart(_)) => &request.request_id,
        Some(Op::WriteChunk(chunk)) => &chunk.op_id,
        Some(Op::OpQuery(query)) => &query.op_id,
        Some(Op::OpCancel(cancel)) => &cancel.op_id,
        _ => return None,
    };
    Some(UploadIdentity {
        connection: connection.to_owned(),
        operation: operation.clone(),
        epoch: request.epoch,
    })
}

impl Uploads {
    /// The pre-spawn route reservation covers begin until its staged transaction
    /// retains a lifetime reservation. Terminal records retain only receipts.
    pub fn serve_reserved<P: Platform>(
        &mut self,
        platform: &P,
        request: &v1::ControlRequest,
        connection_live: &dyn Fn() -> bool,
        reservation: &WorkReservation,
    ) -> v1::ControlResponse {
        let response = self.serve(platform, request, connection_live);
        if let Some(record) = self.records.get_mut(&request.request_id) {
            if record.staged.is_some() && record.reservation.is_none() {
                record.reservation = Some(reservation.retain_upload());
            }
        }
        response
    }

    /// Caller serializes through the exact link's mutex on a blocking thread.
    /// The live connection predicate is also checked at the actual commit point.
    /// Request epochs belong to individual sessions, not this shared machine.
    /// Zero denotes a machine-addressed operation and is pinned like any epoch.
    pub fn serve<P: Platform>(
        &mut self,
        platform: &P,
        request: &v1::ControlRequest,
        connection_live: &dyn Fn() -> bool,
    ) -> v1::ControlResponse {
        let result = self.dispatch(platform, request, connection_live);
        let operation = match &request.op {
            Some(Op::WriteChunk(chunk)) => &chunk.op_id,
            Some(Op::OpQuery(query)) => &query.op_id,
            _ => &request.request_id,
        };
        if let Some(record) = self.records.get_mut(operation) {
            record.touched = Instant::now();
        }
        match result {
            Ok(result) => v1::ControlResponse {
                request_id: request.request_id.clone(),
                error: None,
                result: Some(result),
            },
            Err(error) => v1::ControlResponse {
                request_id: request.request_id.clone(),
                error: Some(error),
                result: None,
            },
        }
    }

    fn dispatch<P: Platform>(
        &mut self,
        platform: &P,
        request: &v1::ControlRequest,
        connection_live: &dyn Fn() -> bool,
    ) -> Result<ResultBody, v1::AgentError> {
        if !connection_live() {
            return Err(error(
                v1::ErrorCode::Fenced,
                "WRITE_FENCED",
                "transaction requires a live connection",
            ));
        }
        if request.resource_policy.is_some() {
            return Err(error(
                v1::ErrorCode::Unsupported,
                "WRITE_UNSUPPORTED",
                "upload does not accept execution resource policy",
            ));
        }
        match &request.op {
            Some(Op::OpStart(start)) => {
                self.begin(platform, &request.request_id, request.epoch, start)
            }
            Some(Op::WriteChunk(chunk)) => self.chunk(request.epoch, chunk, connection_live),
            Some(Op::OpQuery(query)) => Ok(ResultBody::OpStatus(
                self.status(&query.op_id, request.epoch)?,
            )),
            Some(Op::OpCancel(cancel)) => self.cancel(&cancel.op_id, request.epoch),
            _ => Err(error(
                v1::ErrorCode::Unsupported,
                "WRITE_UNSUPPORTED",
                "uploads have no frames or attachment; use OpQuery",
            )),
        }
    }

    fn begin<P: Platform>(
        &mut self,
        platform: &P,
        id: &str,
        epoch: u32,
        start: &v1::OpStart,
    ) -> Result<ResultBody, v1::AgentError> {
        if !valid_id(id) {
            return Err(protocol(
                "WRITE_ID",
                "upload operation ID must use fsw- namespace",
            ));
        }
        if let Some(record) = self.records.get(id) {
            if record.epoch != epoch {
                return Err(error(
                    v1::ErrorCode::Fenced,
                    "WRITE_FENCED",
                    "upload belongs to another epoch",
                ));
            }
            if record
                .begin
                .as_ref()
                .is_some_and(|original| original != start)
            {
                return Err(protocol(
                    "WRITE_DUPLICATE",
                    "begin payload differs from original",
                ));
            }
            return Ok(ResultBody::OpStart(v1::OpStarted {
                accepted: record.begin.is_some(),
                status: Some(record.status.clone()),
            }));
        }
        if start.window_bytes != 0 || start.deadline_ms != 0 {
            return Err(error(
                v1::ErrorCode::Unsupported,
                "WRITE_UNSUPPORTED",
                "uploads do not accept stream windows or deadlines",
            ));
        }
        let Some(v1::op_start::Op::FsWrite(begin)) = &start.op else {
            return Err(protocol("WRITE_CONTRACT", "expected FsWriteBegin"));
        };
        // Failed begins are terminal too: a lost error reply cannot silently
        // re-evaluate a filesystem precondition under the same identity.
        let result = platform
            .fs_write_begin(begin)
            .map_err(|error| platform_error(&error));
        let mut record = Upload {
            epoch,
            begin: Some(start.clone()),
            staged: None,
            reservation: None,
            touched: Instant::now(),
            last: None,
            status: v1::OpStatus {
                op_id: id.into(),
                state: v1::OpState::Running as i32,
                ..Default::default()
            },
        };
        match result {
            Ok(staged) => record.staged = Some(staged),
            Err(error) => {
                record.fail(&error);
                self.records.insert(id.into(), record);
                return Err(error);
            }
        }
        let status = record.status.clone();
        self.records.insert(id.into(), record);
        Ok(ResultBody::OpStart(v1::OpStarted {
            accepted: true,
            status: Some(status),
        }))
    }

    fn status(&self, id: &str, epoch: u32) -> Result<v1::OpStatus, v1::AgentError> {
        if !valid_id(id) {
            return Err(protocol("WRITE_ID", "invalid upload operation ID"));
        }
        match self.records.get(id) {
            Some(record) if record.epoch != epoch => Err(error(
                v1::ErrorCode::Fenced,
                "WRITE_FENCED",
                "upload belongs to another epoch",
            )),
            Some(record) => Ok(record.status.clone()),
            None => Ok(v1::OpStatus {
                op_id: id.into(),
                state: v1::OpState::Lost as i32,
                lost_reason: v1::OpLostReason::AgentRestarted as i32,
                ..Default::default()
            }),
        }
    }

    fn cancel(&mut self, id: &str, epoch: u32) -> Result<ResultBody, v1::AgentError> {
        self.status(id, epoch)?;
        let record = self.records.entry(id.into()).or_insert_with(|| Upload {
            epoch,
            begin: None,
            staged: None,
            reservation: None,
            touched: Instant::now(),
            last: None,
            status: v1::OpStatus {
                op_id: id.into(),
                ..Default::default()
            },
        });
        if record.status.state != v1::OpState::Complete as i32 {
            drop(record.end_cancelled());
        }
        Ok(ResultBody::OpStatus(record.status.clone()))
    }

    /// Ends the uploads nobody has asked about for [`ABANDONED_AFTER`], as if
    /// they were cancelled. Without this, one whose server died keeps its staged
    /// file and holds back every agent update until the connection is replaced.
    pub fn end_abandoned(&mut self, now: Instant) -> Vec<Abandoned> {
        self.records
            .values_mut()
            .filter(|record| {
                record.staged.is_some()
                    && now.saturating_duration_since(record.touched) >= ABANDONED_AFTER
            })
            .map(Upload::end_cancelled)
            .collect()
    }

    fn chunk(
        &mut self,
        epoch: u32,
        chunk: &v1::WriteChunk,
        authorized: &dyn Fn() -> bool,
    ) -> Result<ResultBody, v1::AgentError> {
        self.status(&chunk.op_id, epoch)?;
        if chunk.bytes.len() > CHUNK_BYTES {
            return Err(protocol(
                "WRITE_CHUNK_SIZE",
                "chunk exceeds existing 512 KiB protocol bound",
            ));
        }
        let record = self.records.get_mut(&chunk.op_id).ok_or_else(|| {
            protocol(
                "WRITE_UNKNOWN",
                "unknown upload; do not restart automatically",
            )
        })?;
        let identity = ChunkIdentity::from(chunk);
        if record.last.as_ref() == Some(&identity)
            && record
                .status
                .exit
                .as_ref()
                .is_none_or(|exit| !exit.cancelled && exit.failure_code.is_empty())
        {
            return Ok(ResultBody::WriteChunk(v1::WriteChunkAck { seq: chunk.seq }));
        }
        if record.staged.is_none() {
            return Err(protocol(
                "WRITE_COMPLETE",
                "upload is terminal; query its outcome",
            ));
        }
        if chunk.seq != record.status.next_seq
            || chunk.offset != record.status.write_offset
            || (!chunk.last && chunk.bytes.is_empty())
        {
            return Err(protocol(
                "WRITE_SEQUENCE",
                "chunk sequence/offset or duplicate body differs",
            ));
        }
        let next_seq = chunk
            .seq
            .checked_add(1)
            .ok_or_else(|| protocol("WRITE_SEQUENCE", "sequence overflow"))?;
        let next_offset = chunk
            .offset
            .checked_add(chunk.bytes.len() as u64)
            .ok_or_else(|| protocol("WRITE_SIZE", "offset overflow"))?;
        let staged = record.staged.as_mut().expect("checked staging");
        let result = staged.append(&chunk.bytes).and_then(|()| {
            if chunk.last {
                staged.commit(authorized)
            } else {
                Ok(())
            }
        });
        if let Err(error) = result {
            let error = platform_error(&error);
            record.fail(&error);
            return Err(error);
        }
        record.status.next_seq = next_seq;
        record.status.write_offset = next_offset;
        record.last = Some(identity);
        if chunk.last {
            let Some(v1::op_start::Op::FsWrite(begin)) =
                record.begin.as_ref().and_then(|start| start.op.as_ref())
            else {
                unreachable!("upload begin")
            };
            record.status.state = v1::OpState::Complete as i32;
            record.status.exit = Some(v1::OpExit {
                digests: [("content".into(), begin.content_digest.clone())].into(),
                totals: [("content".into(), next_offset)].into(),
                ..Default::default()
            });
            record.staged = None;
            record.reservation = None;
        }
        Ok(ResultBody::WriteChunk(v1::WriteChunkAck { seq: chunk.seq }))
    }
}

impl Upload {
    fn end_cancelled(&mut self) -> Abandoned {
        self.status.state = v1::OpState::Complete as i32;
        self.status.exit = Some(v1::OpExit {
            cancelled: true,
            ..Default::default()
        });
        Abandoned {
            _staged: self.staged.take(),
            _reservation: self.reservation.take(),
        }
    }

    fn fail(&mut self, error: &v1::AgentError) {
        self.staged = None;
        self.reservation = None;
        self.status.state = v1::OpState::Complete as i32;
        self.status.exit = Some(v1::OpExit {
            failure_code: error
                .detail
                .get("failure_code")
                .cloned()
                .unwrap_or_else(|| "WRITE_IO".into()),
            failure_detail: error.detail.clone(),
            ..Default::default()
        });
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use super::*;
    use opengeni_agent_platform::NativePlatform;

    const ID: &str = "fsw-synthetic";
    #[test]
    fn upload_reservation_releases_on_complete_failure_cancel_or_link_drop() {
        use super::update_drain::UpdateDrain;
        use std::sync::Arc;
        for outcome in ["complete", "failure", "cancel", "drop"] {
            let mut rig = Rig::new();
            let drain = Arc::new(UpdateDrain::default());
            let body = b"synthetic";
            let begin = request(start(body), 7);
            let reserved = drain
                .reserve_work(identity(&begin, "connection-one"))
                .unwrap();
            assert!(rig
                .uploads
                .serve_reserved(&rig.platform, &begin, &|| true, &reserved)
                .error
                .is_none());
            drop(reserved);
            assert_eq!(drain.snapshot().unwrap().uploads, 1);
            assert_eq!(drain.snapshot().unwrap().routed, 0);
            match outcome {
                "complete" => assert!(rig.call(chunk(0, 0, body, true)).error.is_none()),
                "failure" => assert!(rig.call(chunk(0, 0, b"incorrect", true)).error.is_some()),
                "cancel" => {
                    rig.call(Op::OpCancel(v1::OpCancel { op_id: ID.into() }));
                }
                "drop" => {
                    drop(rig);
                }
                _ => unreachable!(),
            }
            assert_eq!(drain.snapshot().unwrap().uploads, 0, "{outcome}");
        }
    }

    #[test]
    fn an_upload_its_sender_abandoned_ends_as_cancelled_and_lets_an_update_proceed() {
        use super::update_drain::UpdateDrain;
        use std::sync::Arc;
        let mut rig = Rig::new();
        let drain = Arc::new(UpdateDrain::default());
        let begin = request(start(b"synthetic"), 7);
        let reserved = drain
            .reserve_work(identity(&begin, "connection-one"))
            .unwrap();
        rig.uploads
            .serve_reserved(&rig.platform, &begin, &|| true, &reserved);
        drop(reserved);
        let started = Instant::now();
        assert!(rig.call(chunk(0, 0, b"syn", false)).error.is_none());

        // Silent for less than that, the upload can still continue.
        assert!(rig
            .uploads
            .end_abandoned(started + ABANDONED_AFTER)
            .is_empty());
        assert_eq!(drain.snapshot().unwrap().uploads, 1);
        assert_eq!(std::fs::read_dir(rig.dir.path()).unwrap().count(), 1);

        // Asking about it counts as its sender still being there.
        rig.uploads.records.get_mut(ID).unwrap().touched = started;
        rig.query();
        assert!(rig
            .uploads
            .end_abandoned(started + ABANDONED_AFTER)
            .is_empty());

        let ended = rig.uploads.end_abandoned(Instant::now() + ABANDONED_AFTER);
        assert_eq!(ended.len(), 1);
        drop(ended);
        assert_eq!(drain.snapshot().unwrap().uploads, 0);
        assert_eq!(std::fs::read_dir(rig.dir.path()).unwrap().count(), 0);
        assert!(rig.query().exit.unwrap().cancelled);
        assert!(rig.call(chunk(1, 3, b"thetic", true)).error.is_some());
        assert_eq!(std::fs::read_dir(rig.dir.path()).unwrap().count(), 0);
    }

    struct Rig {
        dir: tempfile::TempDir,
        platform: NativePlatform,
        uploads: Uploads,
    }
    impl Rig {
        fn new() -> Self {
            let dir =
                tempfile::tempdir_in(std::fs::canonicalize(std::env::temp_dir()).unwrap()).unwrap();
            Self {
                platform: NativePlatform::with_root(dir.path()),
                dir,
                uploads: Uploads::default(),
            }
        }
        fn call(&mut self, op: Op) -> v1::ControlResponse {
            self.uploads
                .serve(&self.platform, &request(op, 7), &|| true)
        }
        fn begin(&mut self, bytes: &[u8]) -> v1::ControlResponse {
            self.call(start(bytes))
        }
        fn query(&mut self) -> v1::OpStatus {
            let Some(ResultBody::OpStatus(status)) = self
                .call(Op::OpQuery(v1::OpQuery { op_id: ID.into() }))
                .result
            else {
                panic!("status");
            };
            status
        }
    }

    fn request(op: Op, epoch: u32) -> v1::ControlRequest {
        v1::ControlRequest {
            request_id: ID.into(),
            epoch,
            op: Some(op),
            ..Default::default()
        }
    }
    fn start(bytes: &[u8]) -> Op {
        Op::OpStart(v1::OpStart {
            op: Some(v1::op_start::Op::FsWrite(v1::FsWriteBegin {
                path: "document".into(),
                expected_absent: true,
                content_digest: blake3::hash(bytes).to_hex().to_string(),
                content_size: Some(bytes.len() as u64),
                ..Default::default()
            })),
            ..Default::default()
        })
    }
    fn chunk(seq: u64, offset: u64, bytes: &[u8], last: bool) -> Op {
        Op::WriteChunk(v1::WriteChunk {
            op_id: ID.into(),
            seq,
            offset,
            bytes: bytes.to_vec().into(),
            last,
        })
    }

    #[test]
    fn large_upload_has_verified_receipt_and_exact_lost_ack_replay() {
        let mut rig = Rig::new();
        let bytes = vec![b'x'; 3 * CHUNK_BYTES + 13];
        assert!(rig.begin(&bytes).error.is_none());
        assert!(rig.begin(&bytes).error.is_none());
        for (seq, body) in bytes.chunks(CHUNK_BYTES).enumerate() {
            let offset = seq * CHUNK_BYTES;
            let op = chunk(
                seq as u64,
                offset as u64,
                body,
                offset + body.len() == bytes.len(),
            );
            assert!(rig.call(op.clone()).error.is_none());
            assert!(rig.call(op).error.is_none(), "exact latest chunk replay");
            let status = rig.query();
            assert_eq!(status.next_seq, seq as u64 + 1);
            assert_eq!(status.write_offset, (offset + body.len()) as u64);
        }
        let path = rig.dir.path().join("document");
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        let status = rig.query();
        assert_eq!(status.state, v1::OpState::Complete as i32);
        let exit = status.exit.unwrap();
        assert_eq!(exit.totals["content"], bytes.len() as u64);
        assert_eq!(
            exit.digests["content"],
            blake3::hash(&bytes).to_hex().to_string()
        );
        // Replaying final/complete begin never replaces subsequent external work.
        std::fs::write(&path, b"external").unwrap();
        assert!(rig
            .call(chunk(
                3,
                (3 * CHUNK_BYTES) as u64,
                &bytes[3 * CHUNK_BYTES..],
                true
            ))
            .error
            .is_none());
        assert!(rig.begin(&bytes).error.is_none());
        assert_eq!(std::fs::read(path).unwrap(), b"external");
    }

    #[test]
    fn changed_begin_duplicate_order_offset_and_oversize_are_refused_without_effects() {
        let mut rig = Rig::new();
        assert!(rig.begin(b"abcdef").error.is_none());
        assert!(rig.begin(b"other").error.is_some());
        assert!(rig.call(chunk(0, 0, b"abc", false)).error.is_none());
        for op in [
            chunk(0, 0, b"xyz", false),
            chunk(2, 3, b"def", true),
            chunk(1, 2, b"def", true),
            chunk(1, 3, &vec![0; CHUNK_BYTES + 1], true),
        ] {
            assert!(rig.call(op).error.is_some());
            assert!(!rig.dir.path().join("document").exists());
            assert_eq!(rig.query().write_offset, 3);
        }
        assert!(rig.call(chunk(1, 3, b"def", true)).error.is_none());
        assert!(
            rig.call(chunk(0, 0, b"abc", false)).error.is_some(),
            "old replay never re-applies"
        );
        assert_eq!(
            std::fs::read(rig.dir.path().join("document")).unwrap(),
            b"abcdef"
        );
    }

    #[test]
    fn digest_failure_is_terminal_and_never_retried_under_same_identity() {
        let mut rig = Rig::new();
        assert!(rig.begin(b"good").error.is_none());
        assert!(rig.call(chunk(0, 0, b"evil", true)).error.is_some());
        assert!(!rig.dir.path().join("document").exists());
        assert_eq!(rig.query().exit.unwrap().failure_code, "WRITE_DIGEST");
        assert!(rig.call(chunk(0, 0, b"good", true)).error.is_some());
        assert!(rig.begin(b"good").error.is_none());
        assert_eq!(rig.query().state, v1::OpState::Complete as i32);
        assert_eq!(std::fs::read_dir(rig.dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn cancel_before_begin_and_after_chunk_are_terminal_and_remove_staging() {
        for begin_first in [false, true] {
            let mut rig = Rig::new();
            if begin_first {
                assert!(rig.begin(b"hello").error.is_none());
                assert!(rig.call(chunk(0, 0, b"he", false)).error.is_none());
            }
            assert!(rig
                .call(Op::OpCancel(v1::OpCancel { op_id: ID.into() }))
                .error
                .is_none());
            assert!(rig.query().exit.unwrap().cancelled);
            assert!(rig.begin(b"hello").error.is_none());
            assert!(rig.call(chunk(1, 2, b"llo", true)).error.is_some());
            assert_eq!(std::fs::read_dir(rig.dir.path()).unwrap().count(), 0);
        }
    }

    #[test]
    fn registry_recreation_and_other_connection_have_no_adoptable_write() {
        let mut rig = Rig::new();
        assert!(rig.begin(b"hello").error.is_none());
        assert!(rig.call(chunk(0, 0, b"he", false)).error.is_none());
        let mut other = Uploads::default();
        let query = request(Op::OpQuery(v1::OpQuery { op_id: ID.into() }), 7);
        let response = other.serve(&rig.platform, &query, &|| true);
        let Some(ResultBody::OpStatus(status)) = response.result else {
            panic!("status");
        };
        assert_eq!(status.state, v1::OpState::Lost as i32);
        assert_eq!(status.lost_reason, v1::OpLostReason::AgentRestarted as i32);
        assert!(other
            .serve(
                &rig.platform,
                &request(chunk(1, 2, b"llo", true), 7),
                &|| true
            )
            .error
            .is_some());
        rig.uploads = Uploads::default();
        assert_eq!(rig.query().state, v1::OpState::Lost as i32);
        assert_eq!(std::fs::read_dir(rig.dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn machine_addressed_upload_keeps_zero_epoch_and_exact_identity() {
        let mut rig = Rig::new();
        let bytes = vec![b'm'; 3 * CHUNK_BYTES + 13];
        let begin = request(start(&bytes), 0);
        assert!(rig
            .uploads
            .serve(&rig.platform, &begin, &|| true)
            .error
            .is_none());
        for op in [
            start(&bytes),
            chunk(0, 0, b"wrong epoch", true),
            Op::OpQuery(v1::OpQuery { op_id: ID.into() }),
            Op::OpCancel(v1::OpCancel { op_id: ID.into() }),
        ] {
            let reply = rig.uploads.serve(&rig.platform, &request(op, 1), &|| true);
            assert_eq!(reply.error.unwrap().code, v1::ErrorCode::Fenced as i32);
        }
        for (seq, body) in bytes.chunks(CHUNK_BYTES).enumerate() {
            let offset = seq * CHUNK_BYTES;
            let op = chunk(
                seq as u64,
                offset as u64,
                body,
                offset + body.len() == bytes.len(),
            );
            let request = request(op, 0);
            assert!(rig
                .uploads
                .serve(&rig.platform, &request, &|| true)
                .error
                .is_none());
        }
        let query = request(Op::OpQuery(v1::OpQuery { op_id: ID.into() }), 0);
        let reply = rig.uploads.serve(&rig.platform, &query, &|| true);
        let Some(ResultBody::OpStatus(status)) = reply.result else {
            panic!("status")
        };
        assert_eq!(status.state, v1::OpState::Complete as i32);
        assert_eq!(
            status.exit.unwrap().digests["content"],
            blake3::hash(&bytes).to_hex().to_string()
        );
        assert_eq!(
            std::fs::read(rig.dir.path().join("document")).unwrap(),
            bytes
        );
    }

    #[test]
    fn exact_operation_epoch_and_live_connection_are_required() {
        let mut rig = Rig::new();
        assert!(rig.begin(b"hello").error.is_none());
        for epoch in [0, 6, 8] {
            for op in [
                start(b"hello"),
                chunk(0, 0, b"hello", true),
                Op::OpQuery(v1::OpQuery { op_id: ID.into() }),
                Op::OpCancel(v1::OpCancel { op_id: ID.into() }),
            ] {
                let response = rig
                    .uploads
                    .serve(&rig.platform, &request(op, epoch), &|| true);
                assert_eq!(response.error.unwrap().code, v1::ErrorCode::Fenced as i32);
            }
        }
        // Connection shutdown can land after admission, before publication.
        let calls = std::cell::Cell::new(0);
        let response = rig.uploads.serve(
            &rig.platform,
            &request(chunk(0, 0, b"hello", true), 7),
            &|| {
                let n = calls.get();
                calls.set(n + 1);
                n == 0
            },
        );
        assert_eq!(
            response.error.unwrap().detail["failure_code"],
            "WRITE_FENCED"
        );
        assert!(!rig.dir.path().join("document").exists());
        assert_eq!(rig.query().exit.unwrap().failure_code, "WRITE_FENCED");
    }

    #[test]
    fn independent_sessions_share_a_connection_without_sharing_epochs() {
        let mut rig = Rig::new();
        assert!(rig.begin(b"hello").error.is_none());
        let mut second = request(start(b"other"), 19);
        second.request_id = "fsw-other-session".into();
        if let Some(Op::OpStart(v1::OpStart {
            op: Some(v1::op_start::Op::FsWrite(begin)),
            ..
        })) = second.op.as_mut()
        {
            begin.path = "other-document".into();
        }
        assert!(rig
            .uploads
            .serve(&rig.platform, &second, &|| true)
            .error
            .is_none());
        assert!(rig.call(chunk(0, 0, b"hello", true)).error.is_none());
        let mut finish = chunk(0, 0, b"other", true);
        if let Op::WriteChunk(body) = &mut finish {
            body.op_id = second.request_id;
        }
        assert!(rig
            .uploads
            .serve(&rig.platform, &request(finish, 19), &|| true)
            .error
            .is_none());
        assert_eq!(
            std::fs::read(rig.dir.path().join("document")).unwrap(),
            b"hello"
        );
        assert_eq!(
            std::fs::read(rig.dir.path().join("other-document")).unwrap(),
            b"other"
        );
    }

    #[test]
    fn stopped_connection_rejects_every_upload_action() {
        for epoch in [0, 7] {
            let mut rig = Rig::new();
            assert!(rig
                .uploads
                .serve(&rig.platform, &request(start(b"hello"), epoch), &|| true)
                .error
                .is_none());
            for op in [
                start(b"hello"),
                chunk(0, 0, b"hello", true),
                Op::OpQuery(v1::OpQuery { op_id: ID.into() }),
                Op::OpCancel(v1::OpCancel { op_id: ID.into() }),
            ] {
                let reply = rig
                    .uploads
                    .serve(&rig.platform, &request(op, epoch), &|| false);
                assert_eq!(reply.error.unwrap().code, v1::ErrorCode::Fenced as i32);
            }
            assert!(!rig.dir.path().join("document").exists());
        }
    }

    #[test]
    fn newer_epoch_cannot_adopt_old_registry_record() {
        let mut rig = Rig::new();
        assert!(rig.begin(b"hello").error.is_none());
        let response = rig.uploads.serve(
            &rig.platform,
            &request(chunk(0, 0, b"hello", true), 8),
            &|| true,
        );
        assert_eq!(response.error.unwrap().code, v1::ErrorCode::Fenced as i32);
        assert!(!rig.dir.path().join("document").exists());
    }

    #[test]
    fn upload_routing_is_disjoint_from_exec_and_requires_no_stream_capability() {
        assert!(handles(&request(start(b"hello"), 7)));
        assert!(handles(&request(chunk(0, 0, b"hello", true), 7)));
        assert!(handles(&request(
            Op::OpQuery(v1::OpQuery { op_id: ID.into() }),
            7
        )));
        assert!(!handles(&request(
            Op::OpQuery(v1::OpQuery {
                op_id: "exec-synthetic".into()
            }),
            7
        )));
        assert!(!handles(&request(
            Op::OpStart(v1::OpStart {
                op: Some(v1::op_start::Op::Exec(v1::ExecRequest::default())),
                ..Default::default()
            }),
            7
        )));
        let mut rig = Rig::new();
        assert!(rig.platform.transactional_fs_write_supported());
        assert!(rig.begin(b"hello").error.is_none());
        let attach = rig.call(Op::OpAttach(v1::OpAttach {
            op_id: ID.into(),
            ..Default::default()
        }));
        assert_eq!(
            attach.error.unwrap().code,
            v1::ErrorCode::Unsupported as i32
        );
        assert!(rig.call(chunk(0, 0, b"hello", true)).error.is_none());
        assert!(rig
            .call(Op::OpCancel(v1::OpCancel { op_id: ID.into() }))
            .error
            .is_none());
        assert!(
            !rig.query().exit.unwrap().cancelled,
            "cancel after commit never undoes commit"
        );
    }
}
