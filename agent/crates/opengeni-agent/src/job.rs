//! The op-stream job pump: one tokio task per job, streaming a contained
//! child's output through the pure op engine to an injected frame sink.
//!
//! This module is TRANSPORT-FREE (the engine integration contract §"The job
//! runner"): it emits engine [`Frame`]s through a send hook and receives
//! [`JobCommand`]s through a mailbox. NATS subjects, protobuf encoding, and
//! publish failures are the supervisor's business; the pump never blocks on the
//! hook. The engine ([`RetentionLog`] + [`CreditFlow`]) owns every durability
//! and flow-control decision — the pump is the impure choreography around it.
//!
//! # The pump contract (binding, from ENGINE-INTEGRATION.md + PROTOCOL.md v1.1)
//!
//! * Reads of stdout/stderr share one budget and stop jointly: while attached
//!   the gate is `flow.allowance() > 0` (window exhaustion stops reads → the
//!   child blocks on write(2) → end-to-end throttle); while detached, and while
//!   draining after child exit, the gate is retention headroom (ruling M2).
//!   A consumer that unfollows (`OpAck.detach`) leaves the op detached but
//!   ungated: it drains to retention's typed overflow, sending nothing.
//! * Ack accounting: freed sent-bytes are computed against retention BEFORE
//!   anything is freed (the frames are gone afterwards), and EVERY ack side
//!   effect — the credit window, the retention floor, final-ack honoring — is
//!   gated on the flow's `Applied` outcome (strict generation fencing,
//!   design-review ruling 2026-07-10: only the exact current attach
//!   generation speaks for the live consumer; stale AND future generations
//!   are refused wholesale).
//! * Frames are emitted in strictly ascending seq order — the engine's
//!   `on_sent` contract. When a frame cannot be sent at append time (window
//!   exhausted, detached, or mid-replay exhaustion) it stays retained and
//!   `flow.sent_hi()` becomes the pending-send cursor: every credit/attach
//!   event resumes sending from there ([`Pump::catch_up`]). A Progress tick
//!   appended while the pump is caught up is emitted immediately even with a
//!   zero allowance (credit-free — the M1 healing channel); one appended while
//!   data frames are still queued is emitted in order behind them, and M1
//!   healing rides the server's 5s re-ack timer leg instead.
//! * Progress ticks append every `progress_interval` of data silence while the
//!   op is alive — attached or not (they consume seqs and are retained, so gap
//!   detection stays uniform).
//! * The Exit frame is appended exactly once, on every path. If even the Exit
//!   append fails (retention already exhausted — the overflow path), the exit
//!   is NOT emitted as a frame; the [`JobHooks::on_exit`] lifecycle hook still
//!   fires (with `exit_seq: None`) and the supervisor answers `OpQuery` from
//!   the registry — honest, typed, never silent.
//! * After Exit the task lingers, serving Ack/Attach (replay of retained
//!   frames including the Exit) until a current-generation final ack or the
//!   supervisor drops the mailbox — completed-op replay is how a reconnecting
//!   server collects results; registry GC (supervisor scope) drops the mailbox.
//!
//! Input hygiene decisions (documented here because the wire can be hostile):
//! an `Attach.from_seq` beyond the high watermark is clamped to it (attaching
//! "past the end" would poison the ascending-seq send order); an attach floor
//! below the retention floor is served from the retention floor (the freed
//! frames are gone; server reassembly is seq-idempotent, so over-serving is
//! safe); a `final_ack` before completion is applied as a plain ack and the
//! final flag ignored.

// Handing a job to a successor process image is unix-only.
#![cfg_attr(not(unix), allow(dead_code))]

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use opengeni_agent_engine::flow::{AckOutcome, AttachOutcome, CreditFlow};
use opengeni_agent_engine::retention::{
    GlobalMemoryBudget, GlobalSpoolBudget, RetentionConfig, RetentionError, RetentionLog,
};
use opengeni_agent_engine::{Channel, Frame, FrameBody};
use opengeni_agent_platform::ContainedExec;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWriteExt as _};
use tokio::sync::{mpsc, oneshot, Notify};
use tokio::time::{Instant, MissedTickBehavior};
use tracing::{debug, warn};

use crate::stream_digest::{DigestState, StreamDigest};

/// A command delivered to a running (or lingering completed) job through its
/// mailbox. The supervisor translates wire messages (`OpAck`/`OpAttach`/…)
/// into these; the pump never sees the transport.
#[derive(Debug)]
pub enum JobCommand {
    /// A cumulative ack + absolute credit grant from the consumer
    /// (wire: `OpAck`).
    Ack {
        /// The consumer's attach generation. Only the exact current
        /// generation applies (strict fencing); every side effect of a
        /// refused ack is discarded.
        generation: u64,
        /// Cumulative: every frame with `seq <= acked_seq` is acknowledged.
        acked_seq: u64,
        /// The replenished ABSOLUTE send-credit window in bytes.
        credit_bytes: u64,
        /// The consumer has fully consumed the terminal frame; the job may
        /// finish (honored only from the current generation, post-exit).
        final_ack: bool,
    },
    /// A consumer (re)attaches and requests replay (wire: `OpAttach`).
    Attach {
        /// The consumer's monotonic attach generation (ruling B2).
        generation: u64,
        /// Resume strictly after this seq (the consumer's cumulative-ack floor).
        from_seq: u64,
        /// The fresh send-credit window in bytes.
        window_bytes: u64,
    },
    /// The consumer stops following the op's frames (wire: `OpAck.detach`):
    /// its turn yielded or its read ended, and nothing receives the op's
    /// subject until a later attach. Sending stops and the child keeps
    /// draining into retention ungated by credit, so an unread noisy command
    /// still ends typed at its quota instead of parking. Applies only from the
    /// exact current generation, like every ack side effect.
    Unfollow {
        /// The consumer's attach generation.
        generation: u64,
        /// Cumulative: every frame with `seq <= acked_seq` is acknowledged.
        acked_seq: u64,
    },
    /// The transport is gone (connection loss). Sending stops; the op keeps
    /// running and retention keeps accumulating (op ⊥ connection).
    Detach {
        /// Optional teardown barrier. The pump signals this only after the
        /// detach has been applied, allowing a transport generation to prove
        /// every prior sink is quiescent before exposing its successor lane.
        completed: Option<Arc<Notify>>,
    },
    /// Kill the job (wire: `OpCancel`). Terminates the process group and
    /// produces `Exit{cancelled}`. Idempotent; a no-op once terminal.
    Cancel,
    /// The consumer stored the result and released it (wire: `OpRelease`,
    /// already checked against the terminal frame by the registry). Ends a
    /// completed job's lingering collection; ignored while it still runs.
    Release,
    /// Stop pumping and hand the job, untouched, to a successor process image
    /// (an in-place agent update). The reply carries everything needed to
    /// resume it, or `None` if the state could not be exported, in which case
    /// the job simply keeps running here. The child is never signaled.
    #[cfg(unix)]
    Handover {
        /// Receives the exported state.
        reply: oneshot::Sender<Option<Box<JobHandover>>>,
    },
    /// Test-only mailbox receipt. A sender that observes this notification
    /// knows every command queued before it has been applied by the pump.
    #[cfg(test)]
    Barrier { completed: Arc<Notify> },
}

/// Tuning knobs for one job's pump.
#[derive(Debug, Clone)]
pub struct JobConfig {
    /// Max payload bytes per Data frame (and per pipe read). Wire cap 128 KiB.
    pub max_frame_bytes: usize,
    /// Emit a Progress frame after this much data silence while the op lives.
    pub progress_interval: Duration,
}

impl Default for JobConfig {
    /// TEST-FLOOR values (LIMITS-DOCTRINE): production construction happens
    /// in the engine assembly, which derives `max_frame_bytes` from the
    /// NEGOTIATED transport `max_payload` (rule T) — the 128 KiB here is the
    /// no-transport fallback floor, never a ceiling. The progress interval is
    /// a pacing constant (rule P).
    fn default() -> Self {
        Self {
            max_frame_bytes: 128 * 1024,
            progress_interval: Duration::from_secs(5),
        }
    }
}

/// Everything a job needs at start. The supervisor performs admission and
/// spawns the contained child; the pump owns it from here to the grave.
pub struct JobParams {
    /// The spawned containment group (its stdio still attached; the pump takes
    /// stdin/stdout/stderr itself).
    pub child: ContainedExec,
    /// Bytes to feed the child's stdin; the handle is closed after writing
    /// (empty ⇒ closed immediately so a stdin-reading child never hangs).
    pub stdin: Vec<u8>,
    /// Retention bounds for this op.
    pub retention: RetentionConfig,
    /// Machine-wide actual-byte disk-spool ledger (ruling M2).
    pub spool_budget: Arc<GlobalSpoolBudget>,
    /// Shared record-cost budget for memory-backed retained frames.
    pub memory_budget: Arc<GlobalMemoryBudget>,
    /// The op-private spool directory (created lazily on first spill; removed
    /// when the job task ends).
    pub spool_dir: PathBuf,
    /// Absolute runner-enforced deadline. Reaching it kills the process tree
    /// and produces `Exit{timed_out}` (deadline enforcement is authoritative
    /// agent-side).
    pub deadline: Option<Instant>,
    /// Pump tuning.
    pub config: JobConfig,
    /// The pump publishes its high watermark (the last assigned seq) here after
    /// every append, attached or not — the supervisor reads it to answer
    /// `OpQuery`/`OpStatus.next_seq` without reaching into the pump.
    pub watermark: Arc<AtomicU64>,
    /// When the child last wrote output; see [`OpHeard`].
    pub heard: Arc<OpHeard>,
    /// Set (once) if POST-EXIT replay fails (spool IO/corruption): the
    /// terminal record survives in the registry, but the retained frames are
    /// unrecoverable — status answers must say so typed rather than let a
    /// consumer wait forever on replay (FAILURE-VISIBILITY two-planes rule).
    pub collection_failure: Arc<OnceLock<JobFailure>>,
}

/// When a job last showed a sign of life: when it was started (or adopted by
/// this process image), or when its child last wrote output. Frames other
/// than output (progress, exit) do not count, so a quiet command that is
/// only being watched stays quiet.
///
/// A running command that has been silent for longer than its sandbox's
/// silence limit no longer keeps a compute sandbox awake: a dev server or a
/// `sleep` left in the background must not hold it forever, while CPU or IO
/// still keep genuinely busy work awake on the host's side.
#[derive(Debug)]
pub struct OpHeard {
    base: Instant,
    after_base_ms: AtomicU64,
}

impl Default for OpHeard {
    /// Heard now.
    fn default() -> Self {
        Self {
            base: Instant::now(),
            after_base_ms: AtomicU64::new(0),
        }
    }
}

impl OpHeard {
    /// Records a sign of life now.
    pub fn touch(&self) {
        let after = u64::try_from(self.base.elapsed().as_millis()).unwrap_or(u64::MAX);
        self.after_base_ms.fetch_max(after, Ordering::Relaxed);
    }

    /// How long the job has been silent at `now`.
    #[must_use]
    pub fn silent_for(&self, now: Instant) -> Duration {
        let after = Duration::from_millis(self.after_base_ms.load(Ordering::Relaxed));
        self.base
            .checked_add(after)
            .map_or(Duration::ZERO, |heard| now.saturating_duration_since(heard))
    }
}

/// The typed terminal outcome of a job — the engine-side form of the wire
/// `OpExit`; the supervisor encodes it (exit_code/timed_out/cancelled mapping).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum JobOutcome {
    /// The child exited on its own; `-1` when killed by an un-caught signal
    /// (mirrors the one-shot `ExecResponse` mapping).
    Exited {
        /// The child's exit code.
        exit_code: i32,
    },
    /// The absolute deadline fired; the process tree was killed.
    TimedOut,
    /// Cancelled via [`JobCommand::Cancel`] (or an orphaning mailbox drop);
    /// the process tree was killed.
    Cancelled,
    /// The job was failed by the runner itself with a typed reason; the
    /// process tree was killed. Never silent (invariant #1).
    Failed(JobFailure),
}

/// Why the runner failed a job (each maps to a typed wire failure).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum JobFailure {
    /// Retention memory + spool quotas were exhausted (`OP_OVERFLOW`).
    Overflow {
        /// Payload bytes retained when the append was refused.
        retained_bytes: u64,
    },
    /// A spool read/write failed, including ENOSPC (`OP_SPOOL_IO`).
    SpoolIo {
        /// The rendered underlying error.
        detail: String,
    },
    /// Reading the child's pipes (or reaping it) failed.
    PipeIo {
        /// The rendered underlying error.
        detail: String,
    },
}

impl JobFailure {
    /// Maps a typed retention failure onto the job-failure form.
    fn from_retention(error: &RetentionError) -> Self {
        match error {
            RetentionError::Overflow { retained_bytes, .. }
            | RetentionError::GlobalSpoolExhausted { retained_bytes, .. } => JobFailure::Overflow {
                retained_bytes: *retained_bytes,
            },
            // SpoolIo — and ReplayBelowFloor, which cannot come out of an
            // append and is clamped away before replay; folded here so the
            // mapping stays total and honest.
            other => JobFailure::SpoolIo {
                detail: other.to_string(),
            },
        }
    }
}

/// Byte total + blake3 digest of one output channel's full stream — the
/// byte-exact assembly proof carried in the Exit frame.
#[derive(Debug, Clone, PartialEq)]
pub struct ChannelStats {
    /// Total bytes the child emitted on this channel.
    pub total_bytes: u64,
    /// blake3 of the full channel stream.
    pub digest: blake3::Hash,
}

/// The terminal record of a job. Encoded by the supervisor into the wire
/// `OpExit`; retained (encoded) as the Exit frame's payload for replay.
#[derive(Debug, Clone, PartialEq)]
pub struct JobExit {
    /// How the job ended.
    pub outcome: JobOutcome,
    /// Wall-clock job duration in milliseconds.
    pub duration_ms: u64,
    /// Normal shell-exit cleanup stopped observed live child processes.
    pub background_children_stopped: bool,
    /// stdout totals + digest.
    pub stdout: ChannelStats,
    /// stderr totals + digest.
    pub stderr: ChannelStats,
}

impl JobExit {
    fn record(&self) -> ExitRecord {
        ExitRecord {
            outcome: self.outcome.clone(),
            duration_ms: self.duration_ms,
            background_children_stopped: self.background_children_stopped,
            stdout_total: self.stdout.total_bytes,
            stdout_digest: self.stdout.digest.to_hex().to_string(),
            stderr_total: self.stderr.total_bytes,
            stderr_digest: self.stderr.digest.to_hex().to_string(),
        }
    }
}

/// Serializable form of a [`JobExit`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExitRecord {
    outcome: JobOutcome,
    duration_ms: u64,
    #[serde(default)]
    background_children_stopped: bool,
    stdout_total: u64,
    stdout_digest: String,
    stderr_total: u64,
    stderr_digest: String,
}

impl ExitRecord {
    /// The terminal record this was made from.
    ///
    /// # Errors
    ///
    /// A malformed digest.
    pub fn exit(&self) -> Result<JobExit, String> {
        let digest = |hex: &str| {
            blake3::Hash::from_hex(hex).map_err(|error| format!("invalid exit digest: {error}"))
        };
        Ok(JobExit {
            outcome: self.outcome.clone(),
            duration_ms: self.duration_ms,
            background_children_stopped: self.background_children_stopped,
            stdout: ChannelStats {
                total_bytes: self.stdout_total,
                digest: digest(&self.stdout_digest)?,
            },
            stderr: ChannelStats {
                total_bytes: self.stderr_total,
                digest: digest(&self.stderr_digest)?,
            },
        })
    }
}

/// A job handed to a successor process image: the contained exec (absent
/// once the child was reaped and both pipes closed) and the pump state.
#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobHandover {
    /// The live process parts, while there are any.
    pub exec: Option<opengeni_agent_platform::ExecHandover>,
    /// Everything the pump knew.
    pub state: JobState,
}

/// The pump state carried across an in-place update. Retained frames travel
/// in a side file because they can be large.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobState {
    /// Every frame up to here was acknowledged and freed.
    floor: u64,
    /// The last assigned sequence number.
    high: u64,
    /// The consumer generation the pump was fenced to.
    generation: u64,
    /// The retained frames `(floor, high]`, in order.
    frames: PathBuf,
    stdout: DigestState,
    stdout_total: u64,
    stderr: DigestState,
    stderr_total: u64,
    child_done: bool,
    child_code: i32,
    #[serde(default)]
    background_children_stopped: bool,
    pending_outcome: Option<JobOutcome>,
    /// Time the job had been running for.
    elapsed_ms: u64,
    /// Time left before the deadline, if the job has one.
    deadline_ms: Option<u64>,
    /// Stdin bytes not yet written (hex), while the runner still feeds it.
    stdin: Option<String>,
    /// The terminal record and its frame, once produced.
    exit: Option<(Option<u64>, ExitRecord)>,
    exit_fence: Option<u64>,
    collection_failure: Option<JobFailure>,
}

impl JobState {
    /// The terminal record, once the job has produced it.
    ///
    /// # Errors
    ///
    /// A malformed record.
    pub fn exit(&self) -> Result<Option<(Option<u64>, JobExit)>, String> {
        self.exit
            .as_ref()
            .map(|(seq, record)| record.exit().map(|exit| (*seq, exit)))
            .transpose()
    }

    /// The last assigned sequence number.
    #[must_use]
    pub fn high(&self) -> u64 {
        self.high
    }

    /// The side file holding the retained frames.
    #[must_use]
    pub fn frames_path(&self) -> &std::path::Path {
        &self.frames
    }
}

/// Resolves once a full output lane has room again.
pub type LaneRoom = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;

/// What the output lane did with an emitted frame.
pub enum Delivery {
    /// The lane took the frame. Also the answer when no lane exists at all
    /// (between connections): the frame is gone, and the consumer's next
    /// attach replays it.
    Taken,
    /// The lane is full and did not take the frame. The pump keeps it as its
    /// next frame to send and sends it once `LaneRoom` resolves: a full lane
    /// holds a replay back, it never loses frames the consumer could only
    /// recover by noticing a gap after the fact.
    Full(LaneRoom),
}

/// The frame send hook, called in ascending seq order. It never blocks.
type EmitFn = Box<dyn Fn(Frame) -> Delivery + Send>;
/// Encodes the terminal record into the retained Exit-frame payload.
type EncodeExitFn = Box<dyn Fn(&JobExit) -> Vec<u8> + Send>;
/// The exactly-once lifecycle notification at completion.
type OnExitFn = Box<dyn FnOnce(Option<u64>, &JobExit) + Send>;

/// The supervisor-injected seams. None blocks the pump; a frame a full lane
/// refuses is retained and sent again when the lane has room.
pub struct JobHooks {
    emit: EmitFn,
    encode_exit: EncodeExitFn,
    on_exit: Option<OnExitFn>,
}

impl JobHooks {
    /// Bundles the three seams.
    ///
    /// * `emit` — called for every frame the pump sends (live or replay), in
    ///   strictly ascending seq order per attachment; it reports whether the
    ///   lane took the frame (see [`Delivery`]).
    /// * `encode_exit` — produces the opaque Exit-frame payload the retention
    ///   log stores and replays (the wire encoding, at supervisor level).
    /// * `on_exit` — fires exactly once when the job reaches its terminal
    ///   record, attached or not; `exit_seq` is `None` in the rare case the
    ///   Exit frame itself could not be retained (see module docs). The
    ///   supervisor routes this to `registry.complete()`.
    pub fn new(
        emit: impl Fn(Frame) -> Delivery + Send + 'static,
        encode_exit: impl Fn(&JobExit) -> Vec<u8> + Send + 'static,
        on_exit: impl FnOnce(Option<u64>, &JobExit) + Send + 'static,
    ) -> Self {
        Self {
            emit: Box::new(emit),
            encode_exit: Box::new(encode_exit),
            on_exit: Some(Box::new(on_exit)),
        }
    }
}

/// How a job task ended — the pump is the single authority on final-ack
/// acceptance (it fences generations), so the caller uses this to decide
/// whether the registry entry may GC quietly.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobEnd {
    /// A current-generation final ack confirmed full consumption of the
    /// terminal frame.
    FinalAcked,
    /// The mailbox was dropped/closed before a final ack (orphaned op, or
    /// supervisor-driven GC).
    Orphaned,
    /// The job was handed to a successor process image and keeps running
    /// there; nothing about it ended.
    HandedOver,
}

/// Runs one job to completion: pump the child's output into retention and (as
/// credit allows) out through the emit hook, service the mailbox, enforce the
/// deadline, then linger post-exit for result collection. See module docs for
/// the full contract. The future resolves when the job is fully collected
/// (current-generation final ack) or abandoned (mailbox dropped).
pub async fn run_job(
    params: JobParams,
    mailbox: mpsc::Receiver<JobCommand>,
    hooks: JobHooks,
) -> JobEnd {
    let JobParams {
        mut child,
        stdin,
        retention,
        spool_budget,
        memory_budget,
        spool_dir,
        deadline,
        config,
        watermark,
        heard,
        collection_failure,
    } = params;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let stdin = StdinFeed::spawn(child.stdin.take(), stdin);

    let pump = Pump {
        retention: RetentionLog::with_budgets(
            retention.clone(),
            spool_dir.clone(),
            memory_budget,
            spool_budget,
        ),
        retention_config: retention,
        flow: CreditFlow::new(),
        unfollowed: false,
        hooks,
        watermark,
        heard,
        collection_failure,
        exit_fence: None,
        exit_record: None,
        child: Some(child),
        child_done: false,
        child_code: -1,
        background_children_stopped: false,
        stdin,
        stdout,
        stderr,
        stdout_hash: StreamDigest::default(),
        stdout_total: 0,
        stderr_hash: StreamDigest::default(),
        stderr_total: 0,
        mailbox,
        mailbox_closed: false,
        pending_outcome: None,
        final_acked: false,
        started: Instant::now(),
        deadline,
        config,
        spool_dir: spool_dir.clone(),
        lane_room: None,
    };
    // Boxed: the pump future carries the read buffers' state machine and this
    // sits at a task's root, so one heap allocation per job is the right trade.
    let end = Box::pin(pump.run()).await;

    // Op teardown removes the whole spool dir (retention.rs relies on this for
    // any segment an unlink failure leaked). Best-effort; absent dir is fine.
    // A handed-over job exported its frames to a side file first.
    let _ = std::fs::remove_dir_all(&spool_dir);
    end
}

/// Everything needed to continue a job a predecessor process image handed
/// over (see [`JobCommand::Handover`]).
pub struct ResumeParams {
    /// The pump state.
    pub state: JobState,
    /// The adopted exec, while the job still has live process parts.
    pub child: Option<ContainedExec>,
    /// Retention bounds for this op.
    pub retention: RetentionConfig,
    /// See [`JobParams::spool_budget`].
    pub spool_budget: Arc<GlobalSpoolBudget>,
    /// See [`JobParams::memory_budget`].
    pub memory_budget: Arc<GlobalMemoryBudget>,
    /// See [`JobParams::spool_dir`].
    pub spool_dir: PathBuf,
    /// Pump tuning.
    pub config: JobConfig,
    /// See [`JobParams::watermark`].
    pub watermark: Arc<AtomicU64>,
    /// See [`JobParams::heard`].
    pub heard: Arc<OpHeard>,
    /// See [`JobParams::collection_failure`].
    pub collection_failure: Arc<OnceLock<JobFailure>>,
}

/// Continues a handed-over job exactly where its predecessor stopped: the
/// same sequence numbers, retained frames, digests and deadline. The
/// consumer re-attaches to resume the stream. A job that had already
/// produced its terminal record goes straight back to lingering for
/// collection; its `on_exit` already ran in the predecessor and is not
/// called again.
///
/// # Errors
///
/// The carried state or frames could not be restored. The adopted exec is
/// returned so the caller can end it; nothing was emitted.
#[allow(clippy::result_large_err)] // a cold path; the caller kills the returned process
#[allow(clippy::too_many_lines)] // one restore sequence: state, frames, pump
pub async fn run_job_resumed(
    params: ResumeParams,
    mailbox: mpsc::Receiver<JobCommand>,
    mut hooks: JobHooks,
) -> Result<JobEnd, (Option<ContainedExec>, String)> {
    let ResumeParams {
        state,
        mut child,
        retention: retention_config,
        spool_budget,
        memory_budget,
        spool_dir,
        config,
        watermark,
        heard,
        collection_failure,
    } = params;
    let restored = (|| -> Result<_, String> {
        let stdout_hash = StreamDigest::from_state(&state.stdout)?;
        let stderr_hash = StreamDigest::from_state(&state.stderr)?;
        let exit = state.exit()?;
        let stdin = state
            .stdin
            .as_deref()
            .map(hex::decode)
            .transpose()
            .map_err(|error| format!("invalid carried stdin: {error}"))?;
        // A predecessor's abandoned segments must not mix with the new log.
        let _ = std::fs::remove_dir_all(&spool_dir);
        let mut log = RetentionLog::resuming_after(
            retention_config.clone(),
            spool_dir.clone(),
            memory_budget,
            spool_budget,
            state.floor,
        );
        import_frames(&state.frames, &mut log)?;
        if log.high_seq() != state.high.max(state.floor) {
            return Err(format!(
                "carried frames end at {} but the stream was at {}",
                log.high_seq(),
                state.high
            ));
        }
        Ok((stdout_hash, stderr_hash, exit, stdin, log))
    })();
    let _ = std::fs::remove_file(&state.frames);
    let (stdout_hash, stderr_hash, exit, stdin, retention) = match restored {
        Ok(restored) => restored,
        Err(error) => return Err((child, error)),
    };
    watermark.store(retention.high_seq(), Ordering::Relaxed);
    if let Some(failure) = state.collection_failure.clone() {
        let _ = collection_failure.set(failure);
    }
    let (stdin_pipe, stdout, stderr) = match child.as_mut() {
        Some(exec) => (exec.stdin.take(), exec.stdout.take(), exec.stderr.take()),
        None => (None, None, None),
    };
    let now = Instant::now();
    let lingering = exit.is_some();
    if lingering {
        // Its lifecycle hook already ran in the predecessor.
        hooks.on_exit = None;
    }
    let pump = Pump {
        retention,
        retention_config,
        flow: CreditFlow::resumed(state.generation),
        unfollowed: false,
        hooks,
        watermark,
        heard,
        collection_failure,
        exit_fence: state.exit_fence,
        exit_record: exit,
        child,
        child_done: state.child_done,
        child_code: state.child_code,
        background_children_stopped: state.background_children_stopped,
        stdin: StdinFeed::spawn(stdin_pipe, stdin.unwrap_or_default()),
        stdout,
        stderr,
        stdout_hash,
        stdout_total: state.stdout_total,
        stderr_hash,
        stderr_total: state.stderr_total,
        mailbox,
        mailbox_closed: false,
        pending_outcome: state.pending_outcome,
        final_acked: false,
        started: now
            .checked_sub(Duration::from_millis(state.elapsed_ms))
            .unwrap_or(now),
        deadline: state.deadline_ms.map(|ms| now + Duration::from_millis(ms)),
        config,
        spool_dir: spool_dir.clone(),
        lane_room: None,
    };
    let end = if lingering {
        Box::pin(pump.linger()).await
    } else {
        Box::pin(pump.run()).await
    };
    let _ = std::fs::remove_dir_all(&spool_dir);
    Ok(end)
}

/// Frame kinds in a handover frames file.
const FRAME_DATA: u8 = 0;
const FRAME_PROGRESS: u8 = 1;
const FRAME_EXIT: u8 = 2;

fn channel_code(channel: Channel) -> u8 {
    match channel {
        Channel::Stdout => 0,
        Channel::Stderr => 1,
        Channel::Content => 2,
    }
}

/// Writes one frame as `seq u64 | kind u8 | channel u8 | len u64 | bytes`
/// (little-endian).
fn write_frame(out: &mut impl std::io::Write, frame: &Frame) -> std::io::Result<()> {
    let (kind, channel, bytes): (u8, u8, &[u8]) = match &frame.body {
        FrameBody::Data { channel, bytes } => (FRAME_DATA, channel_code(*channel), bytes),
        FrameBody::Progress => (FRAME_PROGRESS, 0, &[]),
        FrameBody::Exit { payload } => (FRAME_EXIT, 0, payload),
    };
    out.write_all(&frame.seq.to_le_bytes())?;
    out.write_all(&[kind, channel])?;
    out.write_all(&u64::try_from(bytes.len()).unwrap_or(u64::MAX).to_le_bytes())?;
    out.write_all(bytes)
}

/// Re-appends a handover frames file to `log`, checking that every frame
/// keeps its original sequence number.
fn import_frames(path: &std::path::Path, log: &mut RetentionLog) -> Result<(), String> {
    use std::io::Read as _;
    let file = std::fs::File::open(path)
        .map_err(|error| format!("open carried frames {}: {error}", path.display()))?;
    let mut input = std::io::BufReader::new(file);
    loop {
        let mut header = [0u8; 18];
        match input.read_exact(&mut header[..1]) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(()),
            Err(error) => return Err(format!("read carried frames: {error}")),
        }
        input
            .read_exact(&mut header[1..])
            .map_err(|error| format!("read carried frames: {error}"))?;
        let seq = u64::from_le_bytes(header[0..8].try_into().expect("8 bytes"));
        let (kind, channel) = (header[8], header[9]);
        let len = usize::try_from(u64::from_le_bytes(
            header[10..18].try_into().expect("8 bytes"),
        ))
        .map_err(|_| "carried frame too large".to_string())?;
        let mut bytes = vec![0u8; len];
        input
            .read_exact(&mut bytes)
            .map_err(|error| format!("read carried frames: {error}"))?;
        let body = match (kind, channel) {
            (FRAME_DATA, 0) => FrameBody::Data {
                channel: Channel::Stdout,
                bytes,
            },
            (FRAME_DATA, 1) => FrameBody::Data {
                channel: Channel::Stderr,
                bytes,
            },
            (FRAME_DATA, 2) => FrameBody::Data {
                channel: Channel::Content,
                bytes,
            },
            (FRAME_PROGRESS, _) => FrameBody::Progress,
            (FRAME_EXIT, _) => FrameBody::Exit { payload: bytes },
            _ => return Err(format!("unknown carried frame kind {kind}/{channel}")),
        };
        let assigned = log
            .append(body)
            .map_err(|error| format!("retain carried frame {seq}: {error}"))?;
        if assigned != seq {
            return Err(format!("carried frame {seq} was re-assigned {assigned}"));
        }
    }
}

/// Feeds the child's stdin from a buffer on a side task (writing inline could
/// deadlock against a child that fills stdout before reading stdin), then
/// closes the handle so the child sees EOF. An empty buffer closes immediately.
/// The feed can be reclaimed mid-write for a handover.
struct StdinFeed {
    reclaim: oneshot::Sender<()>,
    task: tokio::task::JoinHandle<Option<(tokio::process::ChildStdin, Vec<u8>)>>,
}

impl StdinFeed {
    fn spawn(stdin: Option<tokio::process::ChildStdin>, bytes: Vec<u8>) -> Option<Self> {
        let mut stdin = stdin?;
        if bytes.is_empty() {
            drop(stdin);
            return None;
        }
        let (reclaim, mut reclaimed) = oneshot::channel::<()>();
        let task = opengeni_agent_platform::spawn_reserved(async move {
            let mut written = 0;
            let mut may_reclaim = true;
            while written < bytes.len() {
                tokio::select! {
                    biased;
                    claim = &mut reclaimed, if may_reclaim => {
                        if claim.is_ok() {
                            return Some((stdin, bytes[written..].to_vec()));
                        }
                        may_reclaim = false;
                    }
                    // `write` is cancel-safe: a write it did not finish wrote
                    // nothing.
                    result = stdin.write(&bytes[written..]) => match result {
                        // A dead child (EPIPE) is the child's business; the
                        // pump sees its exit.
                        Ok(0) | Err(_) => return None,
                        Ok(n) => written += n,
                    },
                }
            }
            let _ = stdin.shutdown().await;
            None
        });
        Some(Self { reclaim, task })
    }

    /// Stops feeding and returns the pipe with the bytes not yet written, or
    /// `None` once everything was written and the pipe closed.
    async fn reclaim(self) -> Option<(tokio::process::ChildStdin, Vec<u8>)> {
        let _ = self.reclaim.send(());
        self.task.await.ok().flatten()
    }
}

/// One pump-loop wakeup, produced by the select and handled with full `&mut`
/// access afterwards (the arm futures are dropped before handling).
enum Event {
    /// A mailbox command (`None` = the supervisor dropped the mailbox).
    Command(Option<JobCommand>),
    /// The direct child exited (the containment group is already reaped).
    ChildExit(std::io::Result<std::process::ExitStatus>),
    /// The absolute deadline fired.
    Deadline,
    /// The progress ticker fired (data silence).
    ProgressTick,
    /// The output lane that refused a frame has room again.
    LaneRoom,
    /// A pipe read completed on `channel` (`Ok(0)` = EOF).
    Read(Channel, std::io::Result<usize>),
}

/// The per-job pump state. One instance per job task; nothing is shared.
#[allow(clippy::struct_excessive_bools)] // Cleanup evidence is independent of pump/transport progress.
struct Pump {
    retention: RetentionLog,
    retention_config: RetentionConfig,
    flow: CreditFlow,
    /// The current generation's consumer stopped following (see
    /// [`JobCommand::Unfollow`]); cleared by the next accepted attach.
    unfollowed: bool,
    hooks: JobHooks,
    /// Mirror of `retention.high_seq()` for supervisor-side status answers.
    watermark: Arc<AtomicU64>,
    /// See [`JobParams::heard`].
    heard: Arc<OpHeard>,
    /// See [`JobParams::collection_failure`].
    collection_failure: Arc<OnceLock<JobFailure>>,
    /// The final-ack fence: the terminal frame's seq (or, when the exit frame
    /// could not be retained, the high watermark — everything retained). A
    /// final ack must reach it; set exactly once when the record is produced.
    exit_fence: Option<u64>,
    /// The terminal record once produced (carried by a lingering handover).
    exit_record: Option<(Option<u64>, JobExit)>,
    /// `None` only after the exec was handed to a successor.
    child: Option<ContainedExec>,
    child_done: bool,
    background_children_stopped: bool,
    /// The child's exit code once `child_done` (`-1` for signal deaths,
    /// mirroring one-shot exec response semantics).
    child_code: i32,
    /// The stdin feed while it is still writing.
    stdin: Option<StdinFeed>,
    stdout: Option<tokio::process::ChildStdout>,
    stderr: Option<tokio::process::ChildStderr>,
    stdout_hash: StreamDigest,
    stdout_total: u64,
    stderr_hash: StreamDigest,
    stderr_total: u64,
    mailbox: mpsc::Receiver<JobCommand>,
    mailbox_closed: bool,
    /// A terminal outcome decided before the exit record is built
    /// (cancel/deadline/typed failure). First writer wins.
    pending_outcome: Option<JobOutcome>,
    final_acked: bool,
    started: Instant,
    deadline: Option<Instant>,
    config: JobConfig,
    /// The op's spool directory; a handover exports frames beside it.
    spool_dir: PathBuf,
    /// The output lane refused the next frame to send: resolves when it has
    /// room, and sending resumes from the pending-send cursor.
    lane_room: Option<LaneRoom>,
}

impl Pump {
    /// The main loop: run until the child is reaped AND both pipes hit EOF,
    /// then emit the terminal record and linger for collection.
    async fn run(mut self) -> JobEnd {
        let period = self.config.progress_interval;
        let mut ticker = tokio::time::interval_at(self.started + period, period);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut stdout_buf = vec![0u8; self.config.max_frame_bytes];
        let mut stderr_buf = vec![0u8; self.config.max_frame_bytes];

        while !(self.child_done && self.stdout.is_none() && self.stderr.is_none()) {
            // The joint read gate (shared budget, both pipes stop together):
            // live-attached ⇒ credit; detached or post-exit drain ⇒ retention
            // headroom. Progress/mailbox stay serviced regardless (the arms
            // below are ungated) — a throttled pump must keep receiving the
            // credit that un-throttles it.
            let may_read = self.may_read();
            let lane_full = self.lane_room.is_some();
            let event = tokio::select! {
                cmd = self.mailbox.recv(), if !self.mailbox_closed => Event::Command(cmd),
                () = lane_room(&mut self.lane_room), if lane_full => Event::LaneRoom,
                status = wait_child(self.child.as_mut(), self.child_done) => Event::ChildExit(status),
                () = sleep_until_opt(self.deadline), if self.deadline.is_some()
                    && !self.child_done
                    && self.pending_outcome.is_none() => Event::Deadline,
                _ = ticker.tick() => Event::ProgressTick,
                n = read_some(&mut self.stdout, &mut stdout_buf), if may_read
                    && self.stdout.is_some() => Event::Read(Channel::Stdout, n),
                n = read_some(&mut self.stderr, &mut stderr_buf), if may_read
                    && self.stderr.is_some() => Event::Read(Channel::Stderr, n),
            };
            match event {
                Event::Command(None) => {
                    // Orphaned: the supervisor is gone, nobody will collect.
                    // Kill the work; the exit record still forms (on_exit).
                    self.mailbox_closed = true;
                    if !self.child_done && self.pending_outcome.is_none() {
                        self.pending_outcome = Some(JobOutcome::Cancelled);
                        self.terminate_child();
                    }
                }
                #[cfg(unix)]
                Event::Command(Some(JobCommand::Handover { reply })) => {
                    if self.hand_over(reply).await {
                        return JobEnd::HandedOver;
                    }
                }
                Event::Command(Some(cmd)) => self.handle_command(cmd),
                Event::LaneRoom => {
                    self.lane_room = None;
                    self.drive_catch_up();
                }
                Event::ChildExit(Ok(status)) => {
                    self.child_done = true;
                    self.child_code = status.code().unwrap_or(-1);
                    self.background_children_stopped = self
                        .child
                        .as_ref()
                        .is_some_and(ContainedExec::background_children_stopped);
                }
                Event::ChildExit(Err(error)) => {
                    self.child_done = true;
                    self.fail(JobFailure::PipeIo {
                        detail: format!("wait: {error}"),
                    });
                }
                Event::Deadline => {
                    self.pending_outcome = Some(JobOutcome::TimedOut);
                    self.terminate_child();
                    // Keep looping: drain what the pipes hold (bounded by
                    // retention), then exit via the normal path.
                }
                Event::ProgressTick => {
                    if let Err(error) = self.append_and_send(FrameBody::Progress) {
                        self.fail(JobFailure::from_retention(&error));
                    }
                }
                Event::Read(channel, Ok(0)) => self.close_pipe(channel),
                Event::Read(channel, Ok(n)) => {
                    let bytes = match channel {
                        Channel::Stdout => &stdout_buf[..n],
                        Channel::Stderr | Channel::Content => &stderr_buf[..n],
                    };
                    self.on_data(channel, bytes);
                    // Data is the op's heartbeat; progress fills silences only.
                    ticker.reset();
                }
                Event::Read(channel, Err(error)) => {
                    self.fail(JobFailure::PipeIo {
                        detail: format!("read {channel:?}: {error}"),
                    });
                }
            }
        }

        // Collection can linger for the registry TTL. Replay reads retention,
        // never these transport-sized scratch buffers: release them before
        // publishing completion, not after the eventual final acknowledgement.
        drop(stdout_buf);
        drop(stderr_buf);
        self.finish().await
    }

    /// Emits the terminal record exactly once, then lingers serving
    /// replay/acks until a current-generation final ack or mailbox drop.
    async fn finish(mut self) -> JobEnd {
        let outcome = self.pending_outcome.take().unwrap_or(JobOutcome::Exited {
            exit_code: self.child_code,
        });
        let exit = JobExit {
            outcome,
            duration_ms: u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX),
            background_children_stopped: self.background_children_stopped,
            stdout: ChannelStats {
                total_bytes: self.stdout_total,
                digest: self.stdout_hash.finalize(),
            },
            stderr: ChannelStats {
                total_bytes: self.stderr_total,
                digest: self.stderr_hash.finalize(),
            },
        };
        let payload = (self.hooks.encode_exit)(&exit);
        let exit_seq = match self.append_and_send(FrameBody::Exit { payload }) {
            Ok(seq) => Some(seq),
            Err(error) => {
                // Retention is exhausted (the overflow path lands here). The
                // result still reaches the supervisor via on_exit; a late
                // consumer gets it through OpQuery — typed, never silent.
                warn!(%error, "exit frame could not be retained; result flows via lifecycle only");
                None
            }
        };
        // The final-ack fence: a consumer's final must cover the terminal
        // frame; when the exit frame itself could not be retained, covering
        // everything that WAS retained suffices (the record flows via query).
        self.exit_fence = Some(exit_seq.unwrap_or_else(|| self.retention.high_seq()));
        if let Some(on_exit) = self.hooks.on_exit.take() {
            on_exit(exit_seq, &exit);
        }
        self.exit_record = Some((exit_seq, exit));
        self.linger().await
    }

    /// Post-exit collection: replay/acks for the retained frames (incl. the
    /// Exit) until the consumer confirms full consumption. Errors here are
    /// logged, not fatal — the terminal record already exists.
    async fn linger(mut self) -> JobEnd {
        while !self.final_acked && !self.mailbox_closed {
            let lane_full = self.lane_room.is_some();
            let cmd = tokio::select! {
                cmd = self.mailbox.recv() => cmd,
                () = lane_room(&mut self.lane_room), if lane_full => {
                    self.lane_room = None;
                    self.drive_catch_up();
                    continue;
                }
            };
            let Some(cmd) = cmd else {
                break;
            };
            #[cfg(unix)]
            if let JobCommand::Handover { reply } = cmd {
                if self.hand_over(reply).await {
                    return JobEnd::HandedOver;
                }
                continue;
            }
            self.handle_command(cmd);
        }
        if self.final_acked {
            JobEnd::FinalAcked
        } else {
            JobEnd::Orphaned
        }
    }

    /// Services one mailbox command. Valid in both phases; phase-dependent
    /// behavior (cancel, final ack) checks `child_done`/`pending_outcome`.
    fn handle_command(&mut self, cmd: JobCommand) {
        match cmd {
            JobCommand::Ack {
                generation,
                acked_seq,
                credit_bytes,
                final_ack,
            } => {
                let applied = self.apply_ack(generation, acked_seq, credit_bytes);
                if final_ack {
                    // A final ack is honored ONLY from the exact current
                    // generation (Applied), post-exit, and covering the
                    // terminal frame (PROTOCOL v1.1: `acked_seq >= exit_seq`).
                    // Anything less applies as a plain ack, flag ignored,
                    // loudly — a "final" below the exit frame proves the
                    // consumer has NOT consumed the result.
                    match self.exit_fence {
                        Some(fence) if applied && acked_seq >= fence => {
                            self.final_acked = true;
                        }
                        Some(fence) => warn!(
                            generation,
                            acked_seq,
                            fence,
                            applied,
                            "final ack refused (wrong generation or below the terminal frame); \
                             applied as a plain ack"
                        ),
                        None => {
                            warn!(generation, acked_seq, "final ack before completion ignored");
                        }
                    }
                }
            }
            JobCommand::Attach {
                generation,
                from_seq,
                window_bytes,
            } => self.apply_attach(generation, from_seq, window_bytes),
            JobCommand::Unfollow {
                generation,
                acked_seq,
            } => self.apply_unfollow(generation, acked_seq),
            JobCommand::Detach { completed } => {
                self.flow.detach();
                if let Some(completed) = completed {
                    // `notify_one` stores a permit when the supervisor has not
                    // registered its waiter yet, so the completion receipt
                    // cannot be lost in the send→wait handoff.
                    completed.notify_one();
                }
            }
            JobCommand::Release => {
                if self.exit_fence.is_some() {
                    self.final_acked = true;
                }
            }
            JobCommand::Cancel => {
                // Idempotent; once the child is done the natural result stands
                // (the registry answers a late OpCancel with AlreadyComplete).
                if !self.child_done && self.pending_outcome.is_none() {
                    self.pending_outcome = Some(JobOutcome::Cancelled);
                    self.terminate_child();
                }
            }
            // Needs the await-capable path in the loops above.
            #[cfg(unix)]
            JobCommand::Handover { reply } => {
                let _ = reply.send(None);
            }
            #[cfg(test)]
            JobCommand::Barrier { completed } => completed.notify_one(),
        }
    }

    /// Hands this job to a successor process image (see
    /// [`JobCommand::Handover`]). Returns whether it was handed over; if not,
    /// the job is exactly as it was and keeps running here.
    #[cfg(unix)]
    async fn hand_over(&mut self, reply: oneshot::Sender<Option<Box<JobHandover>>>) -> bool {
        if self.pending_outcome.is_some() && !self.exited() {
            // A decided ending is already killing the work; let it finish.
            let _ = reply.send(None);
            return false;
        }
        let frames = self.spool_dir.with_extension("handover");
        if let Err(error) = self.export_frames(&frames) {
            warn!(%error, "could not export a job's retained frames for handover; it keeps running here");
            let _ = std::fs::remove_file(&frames);
            let _ = reply.send(None);
            return false;
        }
        let (stdin_pipe, stdin_remaining) = match self.stdin.take() {
            Some(feed) => match feed.reclaim().await {
                Some((pipe, remaining)) => (Some(pipe), Some(remaining)),
                None => (None, None),
            },
            None => (None, None),
        };
        let exec = if self.exited() {
            // Fully torn down: nothing of the process remains to carry.
            self.child = None;
            None
        } else if let Some(mut exec) = self.child.take() {
            exec.stdin = stdin_pipe;
            exec.stdout = self.stdout.take();
            exec.stderr = self.stderr.take();
            match exec.into_handover() {
                Ok(handover) => Some(handover),
                Err((mut exec, error)) => {
                    warn!(%error, "could not hand a job's process over; it keeps running here");
                    self.stdout = exec.stdout.take();
                    self.stderr = exec.stderr.take();
                    self.stdin =
                        StdinFeed::spawn(exec.stdin.take(), stdin_remaining.unwrap_or_default());
                    self.child = Some(exec);
                    let _ = std::fs::remove_file(&frames);
                    let _ = reply.send(None);
                    return false;
                }
            }
        } else {
            None
        };
        let carried_stdin = exec
            .as_ref()
            .and_then(|exec| exec.stdin_fd)
            .and(stdin_remaining)
            .map(hex::encode);
        let state = JobState {
            floor: self.retention.floor(),
            high: self.retention.high_seq(),
            generation: self.flow.generation(),
            frames,
            stdout: self.stdout_hash.state(),
            stdout_total: self.stdout_total,
            stderr: self.stderr_hash.state(),
            stderr_total: self.stderr_total,
            child_done: self.child_done,
            child_code: self.child_code,
            background_children_stopped: self.background_children_stopped,
            pending_outcome: self.pending_outcome.clone(),
            elapsed_ms: u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX),
            deadline_ms: self.deadline.map(|deadline| {
                u64::try_from(
                    deadline
                        .saturating_duration_since(Instant::now())
                        .as_millis(),
                )
                .unwrap_or(u64::MAX)
            }),
            stdin: carried_stdin,
            exit: self
                .exit_record
                .as_ref()
                .map(|(seq, exit)| (*seq, exit.record())),
            exit_fence: self.exit_fence,
            collection_failure: self.collection_failure.get().cloned(),
        };
        if let Err(Some(handover)) = reply.send(Some(Box::new(JobHandover { exec, state }))) {
            // Nobody took it: the agent is going down. Releasing the carried
            // death lease makes the anchor end the operation, as for a crash.
            warn!("a handed-over job was not taken; its operation ends");
            if let Some(exec) = handover.exec {
                opengeni_agent_platform::ExecHandover::abandon(&exec);
            }
            let _ = std::fs::remove_file(handover.state.frames);
        }
        true
    }

    /// Writes every retained frame `(floor, high]` to `path`, in order.
    #[cfg(unix)]
    fn export_frames(&mut self, path: &std::path::Path) -> std::io::Result<()> {
        use std::io::Write as _;
        use std::os::unix::fs::OpenOptionsExt as _;
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        let mut out = std::io::BufWriter::new(file);
        let mut from = self.retention.floor();
        while from < self.retention.high_seq() {
            let frames = self
                .retention
                .replay_bounded(from, 8 * 1024 * 1024)
                .map_err(std::io::Error::other)?;
            let Some(last) = frames.last().map(|frame| frame.seq) else {
                break;
            };
            for frame in &frames {
                write_frame(&mut out, frame)?;
            }
            from = last;
        }
        out.flush()?;
        out.get_ref().sync_all()
    }

    /// Whether the terminal record has been produced (we are lingering).
    fn exited(&self) -> bool {
        self.child_done && self.stdout.is_none() && self.stderr.is_none()
    }

    /// The ack-accounting order: freed sent-bytes are computed against
    /// retention FIRST (the frames are gone once freed), then the flow rules
    /// on the generation, and only an `Applied` outcome touches anything —
    /// the retention floor moves and catch-up runs for the live consumer
    /// alone (strict fencing: a zombie or never-attached generation's ack
    /// must not free frames or grant credit). Returns whether it applied.
    fn apply_ack(&mut self, generation: u64, acked_seq: u64, credit_bytes: u64) -> bool {
        let upper = acked_seq.min(self.flow.sent_hi());
        let freed = self
            .retention
            .payload_bytes_in_range(self.retention.floor(), upper);
        let applied = matches!(
            self.flow.on_ack(generation, credit_bytes, freed),
            AckOutcome::Applied
        );
        if applied {
            self.retention.ack(acked_seq);
            self.drive_catch_up();
        }
        applied
    }

    /// Handles an attach: generation fencing via the flow, then replay of
    /// retained frames under the fresh window. `from_seq` is clamped to the
    /// high watermark (see module docs on input hygiene).
    fn apply_attach(&mut self, generation: u64, from_seq: u64, window_bytes: u64) {
        let from = from_seq.min(self.retention.high_seq());
        match self.flow.attach(generation, from, window_bytes) {
            AttachOutcome::Accepted => {
                self.unfollowed = false;
                self.drive_catch_up();
            }
            AttachOutcome::StaleGeneration { current } => {
                debug!(generation, current, "stale attach refused");
            }
        }
    }

    /// Handles an unfollow: the ack floor applies as for any current-generation
    /// ack, then sending stops without replaying anything the departed
    /// consumer would never receive. The read gate becomes ungated draining
    /// (see [`Self::may_read`]).
    fn apply_unfollow(&mut self, generation: u64, acked_seq: u64) {
        let upper = acked_seq.min(self.flow.sent_hi());
        let freed = self
            .retention
            .payload_bytes_in_range(self.retention.floor(), upper);
        match self.flow.on_ack(generation, 0, freed) {
            AckOutcome::Applied => {
                self.retention.ack(acked_seq);
                self.flow.detach();
                self.unfollowed = true;
            }
            AckOutcome::StaleGeneration { current } => {
                debug!(generation, current, "stale unfollow refused");
            }
        }
    }

    /// Runs [`Self::catch_up`], converting a pre-exit replay failure into the
    /// typed terminal path. Post-exit, a replay failure means the retained
    /// frames are UNRECOVERABLE (spool IO/corruption) while the terminal
    /// record survives — surfaced typed through the shared collection-failure
    /// slot so status answers stop promising a replay that cannot come.
    fn drive_catch_up(&mut self) {
        if let Err(error) = self.catch_up() {
            if self.exited() {
                warn!(
                    %error,
                    "post-exit replay failed; retained frames unrecoverable — \
                     the terminal record remains queryable and now carries the failure"
                );
                let _ = self
                    .collection_failure
                    .set(JobFailure::from_retention(&error));
            } else {
                self.fail(JobFailure::from_retention(&error));
            }
        }
    }

    /// Sends retained-but-unsent frames in seq order while the window allows.
    /// `flow.sent_hi()` is the pending-send cursor: it lags `retention`'s high
    /// watermark whenever frames were appended un-sendable (detached, window
    /// exhausted, mid-replay exhaustion) and this closes the gap. A cursor
    /// below the retention floor resumes at the floor (those frames are freed;
    /// serving from the floor is safe because server reassembly is
    /// seq-idempotent).
    ///
    /// The tail is walked through [`RetentionLog::replay_bounded`] with the
    /// remaining send allowance as the budget, so a huge spooled backlog is
    /// read in window-sized bites instead of being materialized whole.
    fn catch_up(&mut self) -> Result<(), RetentionError> {
        loop {
            if !self.flow.is_attached() {
                return Ok(());
            }
            let from = self.flow.sent_hi().max(self.retention.floor());
            if from >= self.retention.high_seq() {
                return Ok(());
            }
            let budget = self.flow.allowance();
            if budget == 0 {
                return Ok(());
            }
            let frames = self.retention.replay_bounded(from, budget)?;
            if frames.is_empty() {
                return Ok(());
            }
            for frame in frames {
                if !self.flow.may_send(payload_len(&frame.body)) {
                    // Window exhausted mid-catch-up: the cursor holds; the
                    // next current-generation ack resumes from here.
                    return Ok(());
                }
                if !self.send(frame) {
                    // The lane is full: the cursor holds, and sending
                    // resumes from here once it has room.
                    return Ok(());
                }
            }
            // Everything in this bite was sent; loop for the next bite (the
            // cursor advanced, so the walk always terminates).
        }
    }

    /// Appends a frame to retention and emits it immediately iff the pump is
    /// attached, caught up (in-order), and within the window. Otherwise the
    /// frame waits in retention for [`Self::catch_up`].
    fn append_and_send(&mut self, body: FrameBody) -> Result<u64, RetentionError> {
        let len = payload_len(&body);
        let live = self.flow.is_attached()
            && self.flow.sent_hi() == self.retention.high_seq()
            && self.flow.may_send(len);
        let live_copy = live.then(|| body.clone());
        let seq = self.retention.append(body)?;
        self.watermark.store(seq, Ordering::Relaxed);
        if let Some(body) = live_copy {
            // A refused frame stays retained behind the cursor.
            self.send(Frame { seq, body });
        }
        Ok(seq)
    }

    /// The single emit choke point: every frame the lane takes passes through
    /// `flow.on_sent` accounting (a pinned invariant). A frame a full lane
    /// refuses is not sent: the pending-send cursor stays before it, and the
    /// lane's room wakes [`Self::catch_up`]. Returns whether it was sent.
    fn send(&mut self, frame: Frame) -> bool {
        let (seq, len) = (frame.seq, payload_len(&frame.body));
        match (self.hooks.emit)(frame) {
            Delivery::Taken => {
                self.flow.on_sent(seq, len);
                true
            }
            Delivery::Full(room) => {
                self.lane_room = Some(room);
                false
            }
        }
    }

    /// Digests + appends one chunk of child output.
    fn on_data(&mut self, channel: Channel, bytes: &[u8]) {
        self.heard.touch();
        let n = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        match channel {
            Channel::Stdout => {
                self.stdout_hash.update(bytes);
                self.stdout_total = self.stdout_total.saturating_add(n);
            }
            Channel::Stderr => {
                self.stderr_hash.update(bytes);
                self.stderr_total = self.stderr_total.saturating_add(n);
            }
            Channel::Content => {}
        }
        let body = FrameBody::Data {
            channel,
            bytes: bytes.to_vec(),
        };
        if let Err(error) = self.append_and_send(body) {
            self.fail(JobFailure::from_retention(&error));
        }
    }

    /// The joint read gate. See the loop comment in [`Self::run`].
    ///
    /// Attached, the gate is windowed: allowance must remain AND the pump
    /// must be caught up. The caught-up requirement is load-bearing (found
    /// live by harness scenario E3): a chunked read that overshoots the
    /// remaining allowance leaves a retained-UNSENT frame which consumes no
    /// window — with `allowance() > 0` alone the gate would never close and
    /// the child would stream unbounded into retention instead of being
    /// throttled end-to-end. Behind = the window is exhausted in spirit: the
    /// next frame cannot be sent either, so reading more only buys buffered
    /// bytes nobody granted credit for.
    fn may_read(&self) -> bool {
        if self.child_done {
            // Post-exit drain: the group is killed, EOF is imminent; what the
            // pipes still hold counts against retention like any output.
            self.retention_headroom()
        } else if self.flow.is_attached() {
            self.flow.sent_hi() >= self.retention.high_seq() && self.flow.allowance() > 0
        } else if self.unfollowed {
            // Nobody follows and nobody throttles: drain until retention's
            // typed overflow, as an unlimited window would, without sending.
            true
        } else {
            self.retention_headroom()
        }
    }

    /// Whether retention can take one more max-size frame. Stopping reads one
    /// frame early keeps the (small) Exit frame appendable at quota, so a
    /// detached op that fills its quota parks (child pipe-blocked, resumable)
    /// instead of dying — ruling M2. Appends can still fail typed if a
    /// consumer's credit outruns its acks (the OP_OVERFLOW path).
    fn retention_headroom(&self) -> bool {
        let budget = if self.retention_config.spool_max_bytes > 0 {
            self.retention_config.spool_max_bytes
        } else {
            u64::try_from(self.retention_config.memory_max_bytes).unwrap_or(u64::MAX)
        };
        let reserve = u64::try_from(self.config.max_frame_bytes).unwrap_or(u64::MAX);
        self.retention.retained_bytes().saturating_add(reserve) <= budget
    }

    /// SIGKILLs the containment group (idempotent), logging a residual error.
    fn terminate_child(&mut self) {
        let Some(child) = self.child.as_mut() else {
            return;
        };
        if let Err(error) = child.terminate() {
            warn!(%error, "terminating the job's process group failed");
        }
    }

    /// Enters the typed-failure path: record the outcome (first writer wins),
    /// kill the work, and stop reading — the loop then falls through to the
    /// terminal record as soon as the child is reaped.
    fn fail(&mut self, failure: JobFailure) {
        if self.pending_outcome.is_none() {
            self.pending_outcome = Some(JobOutcome::Failed(failure));
        }
        self.terminate_child();
        self.stdout = None;
        self.stderr = None;
    }

    /// Drops a pipe handle at EOF.
    fn close_pipe(&mut self, channel: Channel) {
        match channel {
            Channel::Stdout => self.stdout = None,
            Channel::Stderr => self.stderr = None,
            Channel::Content => {}
        }
    }
}

/// A frame body's payload size as the engine's u64 accounting unit.
fn payload_len(body: &FrameBody) -> u64 {
    u64::try_from(body.payload_len()).unwrap_or(u64::MAX)
}

/// Reads from an optional pipe; pends forever on `None` (select-arm safe: a
/// disabled precondition still constructs the future).
async fn read_some<R>(pipe: &mut Option<R>, buf: &mut [u8]) -> std::io::Result<usize>
where
    R: AsyncRead + Unpin,
{
    match pipe.as_mut() {
        Some(reader) => reader.read(buf).await,
        None => std::future::pending().await,
    }
}

/// Waits for the direct child once; pends forever after it was reaped so the
/// select arm never polls a finished wait.
async fn wait_child(
    child: Option<&mut ContainedExec>,
    done: bool,
) -> std::io::Result<std::process::ExitStatus> {
    match child {
        Some(child) if !done => child.wait().await,
        _ => std::future::pending().await,
    }
}

/// Sleeps until an optional absolute deadline; pends forever on `None`.
async fn sleep_until_opt(deadline: Option<Instant>) {
    match deadline {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

/// Waits for a full output lane to have room; pends forever when none is full.
async fn lane_room(room: &mut Option<LaneRoom>) {
    match room.as_mut() {
        Some(room) => room.await,
        None => std::future::pending().await,
    }
}

// The tests drive REAL /bin/sh children through the containment primitive —
// they validate POSIX child semantics (exit codes, pipes, process groups)
// and are unix-only by nature (the #349 CI lesson). The code under test itself
// compiles and runs on Windows (Job Objects); its Windows behavior is
// covered by the platform crate's cross-platform surface.
#[cfg(all(test, unix))]
mod tests;
