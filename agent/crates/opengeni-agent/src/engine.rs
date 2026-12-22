//! The impure assembly of the pure op engine, at supervisor scope.
//!
//! ONE `Engine` exists per runner process and survives every connection
//! generation (op ⊥ connection). Every [`WorkspaceLink`](crate::supervisor)
//! drives jobs through it:
//!
//! * **Registry** — idempotent begin / cancel tombstones / bounded completed
//!   retention (`opengeni-agent-engine::registry`). The per-op state stored in
//!   the registry is [`OpHandles`]: the seq watermark and the terminal record.
//! * **Admission** — fair start-ordering + derived circuit breakers, NEVER a
//!   throughput governor (LIMITS-DOCTRINE.md). [`Engine::admit`] returns an
//!   RAII [`AdmissionTicket`]; a queued caller parks until promotion.
//! * **Budgets** — every byte figure is derived from the measured
//!   [`HostCapacity`] as a fraction with the old absolute defaults as FLOORS
//!   (rule R), and the per-frame wire size is T-derived from the negotiated
//!   NATS `max_payload` (the smallest active link value wins).
//! * **Spool ledger** — the global disk budget (PROTOCOL.md ruling M2) is
//!   shared by every job and charged only for bytes actually spooled. Starting
//!   many commands consumes no disk budget; concurrent writes cannot
//!   oversubscribe it.
//! * **Routing** — connection-scoped `op_id → mailbox` for wire-command
//!   delivery. A lost link detaches only the jobs it owns.
//!
//! Lock discipline: every mutex here is a plain `std::sync::Mutex` held only
//! for map/state operations — never across an `.await`, a spawn, or a hook.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use opengeni_agent_engine::admission::{
    AdmissionConfig, AdmissionOutcome, AdmissionSnapshot, AdmissionState, JobClass, RefusalReason,
};
use opengeni_agent_engine::registry::{
    BeginOutcome, CancelOutcome, LostReason, OpRegistry, QueryAnswer, RegistryConfig,
    RegistryCounters, ReleaseOutcome,
};
use opengeni_agent_engine::retention::{GlobalMemoryBudget, GlobalSpoolBudget, RetentionConfig};
use opengeni_agent_engine::{Frame, HostCapacity, OpId};
use opengeni_agent_platform::ContainedExec;
use tokio::sync::{mpsc, oneshot, Notify};
use tracing::{info, warn};

use crate::inventory::Inventory;
use crate::job::{run_job, JobCommand, JobConfig, JobEnd, JobExit, JobHooks, JobParams};

/// The admission-fairness origin for request/reply work, which carries no
/// session identity and therefore shares one fairness domain.
pub const LEGACY_ORIGIN: &str = "legacy";

/// Builds the process-internal operation identity. The wire id remains unchanged;
/// the local connection scope prevents unrelated Opengeni deployments from
/// colliding in the shared registry/admission/router.
#[must_use]
pub fn scoped_op_id(scope: &str, wire_op_id: &str) -> OpId {
    OpId::new(format!("{scope}:{wire_op_id}"))
}

/// Namespaces an admission fairness origin for the same reason as
/// [`scoped_op_id`].
#[must_use]
pub fn scoped_origin(scope: &str, origin: &str) -> String {
    format!("{scope}:{origin}")
}

/// Commands queued to one job. A pipe diameter, not a limit (queue rule):
/// senders block/backpressure, the pump drains every loop iteration.
const JOB_MAILBOX_DEPTH: usize = 1024;

/// Wire-envelope margin subtracted from the negotiated `max_payload` when
/// deriving the per-frame data size (the `OpFrame` wrapper: op id, seq, tags).
const FRAME_ENVELOPE_MARGIN: usize = 4 * 1024;

/// The per-frame size used when no transport has negotiated yet (T unknown).
/// A fallback/floor only — never a ceiling (LIMITS-DOCTRINE).
const FALLBACK_FRAME_BYTES: usize = 128 * 1024;

/// Byte budgets derived from measured host capacity (rule R: fractions that
/// scale with the machine; the old absolute defaults survive only as floors).
#[derive(Debug, Clone)]
pub struct EngineBudgets {
    /// Per-op retention template (memory ring + spool quota + segment size).
    pub retention_per_op: RetentionConfig,
    /// Shared in-memory record budget; excess output spills without truncation.
    pub retention_memory_bytes: u64,
    /// The global budget for actual retained spool bytes (M2).
    pub spool_budget_bytes: u64,
}

impl EngineBudgets {
    /// Derives the budgets from measured capacity. Fractions scale with the
    /// host; the floors are the engine-era absolute defaults.
    #[must_use]
    pub fn derive(capacity: &HostCapacity) -> Self {
        let memory_max_bytes = usize::try_from(capacity.mem_available_bytes / 64)
            .unwrap_or(usize::MAX)
            .max(16 * 1024 * 1024);
        let spool_max_bytes = (capacity.disk_free_bytes / 16).max(256 * 1024 * 1024);
        Self {
            retention_per_op: RetentionConfig {
                memory_max_bytes,
                // A breaker, not a working figure (bytes are the real bound;
                // the count exists so a flood of zero-byte progress frames
                // during a very long detach cannot grow the deque unbounded).
                memory_max_frames: 1_000_000,
                spool_max_bytes,
                // IO granularity (P), not a limit.
                spool_segment_bytes: 8 * 1024 * 1024,
            },
            retention_memory_bytes: (capacity.mem_available_bytes / 16).max(64 * 1024 * 1024),
            spool_budget_bytes: capacity.disk_free_bytes / 4,
        }
    }
}

/// The shared per-op state stored in the registry AND handed to callers: the
/// pump's seq watermark (answers `OpStatus.next_seq`) and the terminal record
/// (bounded by registry GC — ruling M6).
#[derive(Debug, Clone, Default)]
pub struct OpHandles {
    /// Last assigned frame seq (the pump publishes it on every append).
    pub watermark: Arc<AtomicU64>,
    /// When the op last started or wrote output (see [`crate::job::OpHeard`]).
    pub heard: Arc<crate::job::OpHeard>,
    /// The terminal record, set exactly once at completion.
    pub exit: Arc<OnceLock<JobExit>>,
    /// Notification delivery only, independent of retained output custody.
    pub completion_received: Arc<std::sync::atomic::AtomicBool>,
    /// The send window granted at OpStart — the fallback for an `OpAttach`
    /// that carries `window_bytes: 0` (reuse the original grant).
    pub window_bytes: Arc<AtomicU64>,
    /// Set (once) if post-exit replay failed: the terminal record survives,
    /// the retained frames do not — status answers carry it typed.
    pub collection_failure: Arc<OnceLock<crate::job::JobFailure>>,
    /// Where the op's frames go, set when the op can be handed to a
    /// successor process image across an in-place update.
    pub handover: Arc<OnceLock<OpHandoverTag>>,
}

/// What a successor process image needs, besides the job itself, to keep
/// serving an op: which link owns it and where its frames are published.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct OpHandoverTag {
    /// The owning link's local scope.
    pub scope: String,
    /// The wire op id.
    pub request_id: String,
    /// The op's frame subject (stable: the successor keeps the connection
    /// instance).
    pub subject: String,
    /// The send window granted at OpStart.
    #[serde(default)]
    pub window_bytes: u64,
    /// The connection generation the op was admitted under, 0 when an older
    /// Opengeni started it (see [`crate::inventory`]).
    #[serde(default)]
    pub connection_generation: u64,
}

/// One op handed to a successor process image.
#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct HandedOverOp {
    /// Where its frames go.
    pub tag: OpHandoverTag,
    /// The job.
    pub job: crate::job::JobHandover,
}

/// Outcome of [`Engine::start_job`].
pub enum StartOutcome<E> {
    /// A fresh job is running; command it through [`StartedJob::mailbox`].
    Started(StartedJob),
    /// The spawn closure failed. The registry entry was completed as failed
    /// (typed) so late duplicates see a terminal op; the caller crafts the
    /// reply.
    SpawnFailed {
        /// The spawn error.
        error: E,
        /// The failed op's shared handles (for stashing the typed reply).
        handles: OpHandles,
    },
    /// The op id is already known — NEVER re-run (ruling B1). The caller
    /// answers from the phase + handles.
    Known {
        /// The op's current phase.
        answer: QueryAnswer,
        /// Present when the op's state is live (Running/Complete).
        handles: Option<OpHandles>,
    },
    /// A cancel tombstone exists: nothing was spawned (ruling M5).
    BornCancelled,
}

/// A running job started through the engine.
pub struct StartedJob {
    /// The job's command mailbox.
    pub mailbox: mpsc::Sender<JobCommand>,
    /// The job's shared state handles.
    pub handles: OpHandles,
}

/// RAII admission slot: dropping it releases the slot and wakes promoted
/// waiters. Obtained from [`Engine::admit`].
pub struct AdmissionTicket {
    engine: Arc<Engine>,
    class: JobClass,
    armed: bool,
}

impl AdmissionTicket {
    /// Defuses the ticket (its slot is accounted elsewhere — used when a
    /// promotion could not be delivered and the slot is re-released manually).
    fn disarm(mut self) {
        self.armed = false;
    }
}

impl Drop for AdmissionTicket {
    fn drop(&mut self) {
        if self.armed {
            self.engine.release_slot(self.class);
        }
    }
}

/// Owned by the pump task: route removal runs on Drop, so a PANICKING pump
/// still cleans up. The retention log independently owns and releases its
/// actual spool-byte charge.
struct JobCleanup {
    engine: Arc<Engine>,
    op_id: OpId,
}

impl Drop for JobCleanup {
    fn drop(&mut self) {
        self.engine
            .routes
            .lock()
            .expect("routes lock")
            .remove(&self.op_id);
        self.engine
            .handover_ops
            .lock()
            .expect("handover ops lock")
            .remove(&self.op_id);
    }
}

/// The engine assembly. See module docs. Construct once, share via `Arc`.
pub struct Engine {
    registry: Mutex<OpRegistry<OpHandles>>,
    admission: Mutex<AdmissionState>,
    /// Queued admissions awaiting promotion (op → waker).
    waiters: Mutex<HashMap<OpId, oneshot::Sender<Result<AdmissionTicket, RefusalReason>>>>,
    /// op → job mailbox, for wire-command routing + broadcast detach. Entries
    /// are inserted at job start and removed when the pump task ends; registry
    /// GC also clears entries for ops it evicts (which ends their linger).
    routes: Mutex<HashMap<OpId, mpsc::Sender<JobCommand>>>,
    /// Live jobs (running or lingering) that an in-place update can hand to
    /// its successor, with their handles.
    handover_ops: Mutex<HashMap<OpId, OpHandles>>,
    budgets: RwLock<EngineBudgets>,
    capacity: RwLock<HostCapacity>,
    spool_root: PathBuf,
    spool_budget: Arc<GlobalSpoolBudget>,
    memory_budget: Arc<GlobalMemoryBudget>,
    /// T-derived per-frame data size (from the negotiated max_payload).
    max_frame_bytes: AtomicUsize,
    /// Negotiated payload per active deployment link. The shared engine uses the
    /// smallest active transport envelope so every emitted frame is publishable on
    /// the link that owns it; removing a link recomputes the value.
    transport_payloads: Mutex<HashMap<String, usize>>,
    /// Op frames dropped by the fire-and-forget publish path (bulk lane down
    /// or its channel full). Protocol-healed (gap-detect + replay), but per
    /// FAILURE-VISIBILITY healed faults are RECORDED — this feeds the
    /// heartbeat so an undersized lane is visible before it matters.
    frames_dropped: AtomicU64,
    /// Monotonic clock base for the pure engine's injected `now_ms`.
    started: std::time::Instant,
    /// What each link reports it holds on a new connection, and the
    /// connection generations the answers taught it.
    inventory: Mutex<Inventory>,
    /// Whether this agent's start followed a restart of its machine (see
    /// [`crate::boot`]): an op it does not know of then ended with the
    /// machine, not only with an earlier agent process.
    machine_restarted: AtomicBool,
}

impl std::fmt::Debug for Engine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Engine")
            .field("spool_root", &self.spool_root)
            .field(
                "max_frame_bytes",
                &self.max_frame_bytes.load(Ordering::Relaxed),
            )
            .finish_non_exhaustive()
    }
}

impl Engine {
    /// Builds the engine from measured capacity: admission breakers and byte
    /// budgets are derived (never ambient constants).
    #[must_use]
    pub fn new(spool_root: PathBuf, capacity: HostCapacity) -> Arc<Self> {
        Self::with_admission(spool_root, capacity, AdmissionConfig::derive(&capacity))
    }

    /// Test/entry constructor with an explicit admission config (tests install
    /// tiny breakers to exercise queueing/refusal deterministically).
    #[must_use]
    pub fn with_admission(
        spool_root: PathBuf,
        capacity: HostCapacity,
        admission: AdmissionConfig,
    ) -> Arc<Self> {
        let _ = std::fs::create_dir_all(&spool_root);
        // Harness-only shrink knobs (ENGINE-SCENARIOS open question 2): loud
        // when active, inert otherwise.
        let overrides = crate::overrides::get();
        let mut budgets = EngineBudgets::derive(&capacity);
        if let Some(v) = overrides.retention_memory_max_bytes {
            budgets.retention_per_op.memory_max_bytes = v;
        }
        if let Some(v) = overrides.retention_spool_max_bytes {
            budgets.retention_per_op.spool_max_bytes = v;
        }
        let mut registry = RegistryConfig::default();
        if let Some(v) = overrides.registry_max_completed {
            registry.max_completed = v;
        }
        if let Some(v) = overrides.registry_completed_ttl_ms {
            registry.completed_ttl_ms = v;
        }
        if let Some(v) = overrides.registry_tombstone_ttl_ms {
            registry.tombstone_ttl_ms = v;
        }
        let spool_budget = Arc::new(GlobalSpoolBudget::new(budgets.spool_budget_bytes));
        let memory_budget = Arc::new(GlobalMemoryBudget::new(budgets.retention_memory_bytes));
        Arc::new(Self {
            registry: Mutex::new(OpRegistry::new(registry)),
            admission: Mutex::new(AdmissionState::new(admission)),
            waiters: Mutex::new(HashMap::new()),
            routes: Mutex::new(HashMap::new()),
            handover_ops: Mutex::new(HashMap::new()),
            budgets: RwLock::new(budgets),
            capacity: RwLock::new(capacity),
            spool_root,
            spool_budget,
            memory_budget,
            max_frame_bytes: AtomicUsize::new(FALLBACK_FRAME_BYTES),
            transport_payloads: Mutex::new(HashMap::new()),
            frames_dropped: AtomicU64::new(0),
            started: std::time::Instant::now(),
            inventory: Mutex::new(Inventory::default()),
            machine_restarted: AtomicBool::new(false),
        })
    }

    /// Records whether this agent's start followed a restart of its machine.
    pub fn set_machine_restarted(&self, restarted: bool) {
        self.machine_restarted.store(restarted, Ordering::Relaxed);
    }

    /// Why an op this agent does not know of is lost: an earlier agent
    /// process held it, and when the machine restarted since, its process
    /// ended with the machine.
    #[must_use]
    pub fn unknown_op_lost_reason(&self) -> opengeni_agent_proto::v1::OpLostReason {
        if self.machine_restarted.load(Ordering::Relaxed) {
            opengeni_agent_proto::v1::OpLostReason::MachineRestarted
        } else {
            opengeni_agent_proto::v1::OpLostReason::AgentRestarted
        }
    }

    /// Milliseconds since engine start — the injected clock for the pure
    /// engine (which never reads clocks itself).
    #[must_use]
    pub fn now_ms(&self) -> u64 {
        u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    /// Installs a fresh capacity sample: byte budgets re-derive so long-lived
    /// runners track their host. (Admission breakers keep their boot-time
    /// derivation — they are pathology backstops, not load figures, and
    /// re-deriving them mid-flight would make refusals timing-dependent.)
    pub fn refresh_capacity(&self, capacity: HostCapacity) {
        let overrides = crate::overrides::get();
        let mut budgets = EngineBudgets::derive(&capacity);
        if let Some(v) = overrides.retention_memory_max_bytes {
            budgets.retention_per_op.memory_max_bytes = v;
        }
        if let Some(v) = overrides.retention_spool_max_bytes {
            budgets.retention_per_op.spool_max_bytes = v;
        }
        self.spool_budget.set_max_bytes(budgets.spool_budget_bytes);
        self.memory_budget
            .set_max_bytes(budgets.retention_memory_bytes);
        *self.budgets.write().expect("budgets lock") = budgets;
        *self.capacity.write().expect("capacity lock") = capacity;
    }

    /// The current derived budgets.
    #[must_use]
    pub fn budgets(&self) -> EngineBudgets {
        self.budgets.read().expect("budgets lock").clone()
    }

    /// The last installed capacity sample (heartbeat telemetry).
    #[must_use]
    pub fn capacity(&self) -> HostCapacity {
        *self.capacity.read().expect("capacity lock")
    }

    /// Admission counts for the heartbeat's upward capacity report.
    #[must_use]
    pub fn admission_snapshot(&self) -> AdmissionSnapshot {
        self.admission.lock().expect("admission lock").snapshot()
    }

    /// How many running ops have written no output for longer than `silence`
    /// (nor started within it). A compute sandbox's activity count leaves
    /// them out, so a quiet command left running cannot keep the sandbox
    /// awake forever.
    #[must_use]
    pub fn quiet_running(&self, silence: std::time::Duration) -> usize {
        use opengeni_agent_engine::registry::OpEntry;
        let now = tokio::time::Instant::now();
        self.registry
            .lock()
            .expect("registry lock")
            .live()
            .filter(|(_, entry)| match entry {
                OpEntry::Running { state, .. } => state.heard.silent_for(now) > silence,
                OpEntry::Complete { .. } => false,
            })
            .count()
    }

    /// How many ops are running, quiet or not: what a compute sandbox's
    /// guest tells its host the agent holds as the sandbox pauses.
    #[must_use]
    pub fn running(&self) -> usize {
        use opengeni_agent_engine::registry::OpEntry;
        self.registry
            .lock()
            .expect("registry lock")
            .live()
            .filter(|(_, entry)| matches!(entry, OpEntry::Running { .. }))
            .count()
    }

    /// Derives the per-frame data size from the connection's negotiated
    /// `max_payload` (rule T: query the external constraint, derive from it).
    #[cfg(test)]
    pub fn set_negotiated_max_payload(&self, max_payload: usize) {
        self.set_link_max_payload("default", max_payload);
    }

    /// Records one active link's negotiated payload and derives the safe shared
    /// frame size from the smallest active transport.
    pub fn set_link_max_payload(&self, scope: &str, max_payload: usize) {
        self.transport_payloads
            .lock()
            .expect("transport payloads lock")
            .insert(scope.to_string(), max_payload);
        self.recompute_frame_bytes();
    }

    /// Removes a disconnected link's transport envelope from the shared minimum.
    pub fn clear_link_max_payload(&self, scope: &str) {
        self.transport_payloads
            .lock()
            .expect("transport payloads lock")
            .remove(scope);
        self.recompute_frame_bytes();
    }

    fn recompute_frame_bytes(&self) {
        let min_payload = self
            .transport_payloads
            .lock()
            .expect("transport payloads lock")
            .values()
            .copied()
            .min();
        let frame = min_payload.map_or(FALLBACK_FRAME_BYTES, |max_payload| {
            if max_payload > 2 * FRAME_ENVELOPE_MARGIN {
                max_payload - FRAME_ENVELOPE_MARGIN
            } else {
                FALLBACK_FRAME_BYTES
            }
        });
        self.max_frame_bytes.store(frame, Ordering::Relaxed);
    }

    /// The current per-frame data size.
    #[must_use]
    pub fn max_frame_bytes(&self) -> usize {
        self.max_frame_bytes.load(Ordering::Relaxed)
    }

    /// The spool root this engine was built against (the capacity sampler's
    /// disk target).
    #[must_use]
    pub fn spool_root(&self) -> &std::path::Path {
        &self.spool_root
    }

    /// Requests an admission slot, parking until promoted when queued. Under
    /// the derived config this admits immediately in all but pathological
    /// states; a refusal names the tripped breaker (typed, loud).
    ///
    /// Cancellation-safe: a caller dropped while queued surrenders its place;
    /// the slot a later promotion would have given it is re-released.
    ///
    /// # Errors
    ///
    /// The tripped breaker when the admission circuit refuses.
    pub async fn admit(
        self: &Arc<Self>,
        op: &OpId,
        class: JobClass,
        origin: &str,
    ) -> Result<AdmissionTicket, RefusalReason> {
        let outcome = self.admission.lock().expect("admission lock").request(
            op,
            class,
            origin,
            self.now_ms(),
        );
        match outcome {
            AdmissionOutcome::Admitted => Ok(self.ticket(class)),
            AdmissionOutcome::Refused(reason) => {
                warn!(op = %op, ?class, ?reason, "admission breaker tripped");
                Err(reason)
            }
            AdmissionOutcome::Queued => {
                let (tx, rx) = oneshot::channel();
                self.waiters
                    .lock()
                    .expect("waiters lock")
                    .insert(op.clone(), tx);
                match rx.await {
                    Ok(result) => result,
                    // The engine (and its waiter map) went away mid-wait —
                    // process shutdown; report as a queue refusal.
                    Err(_) => Err(RefusalReason::QueueFull),
                }
            }
        }
    }

    fn ticket(self: &Arc<Self>, class: JobClass) -> AdmissionTicket {
        AdmissionTicket {
            engine: self.clone(),
            class,
            armed: true,
        }
    }

    /// Releases one running slot and delivers tickets to every waiter the
    /// promotion wakes. A promotion whose waiter died (its admit future was
    /// cancelled) is re-released, iteratively, so slots never leak.
    fn release_slot(self: &Arc<Self>, class: JobClass) {
        let mut to_wake = {
            self.admission
                .lock()
                .expect("admission lock")
                .release(class)
        };
        while let Some(op) = to_wake.pop() {
            let sender = self.waiters.lock().expect("waiters lock").remove(&op);
            let ticket = self.ticket(class);
            let delivered = if let Some(sender) = sender {
                match sender.send(Ok(ticket)) {
                    Ok(()) => true,
                    Err(returned) => {
                        // The waiter is gone; defuse the bounced ticket and
                        // free its slot iteratively (no Drop recursion).
                        if let Ok(ticket) = returned {
                            ticket.disarm();
                        }
                        false
                    }
                }
            } else {
                ticket.disarm();
                false
            };
            if !delivered {
                to_wake.extend(
                    self.admission
                        .lock()
                        .expect("admission lock")
                        .release(class),
                );
            }
        }
    }

    /// Idempotently starts a job (ruling B1: a known id NEVER re-runs — the
    /// registry is consulted BEFORE `spawn` so a duplicate has no side
    /// effects). On the fresh path: spawns the child via `spawn`, wires the
    /// pump hooks (engine lifecycle bookkeeping composed in front of the
    /// caller's `on_exit`), and launches the pump task. The admission ticket
    /// rides inside `on_exit`, releasing at completion (linger is not running
    /// work). Route removal lives in a task-owned Drop guard; the retention
    /// log owns exact shared-spool charging and release.
    #[allow(clippy::too_many_arguments)] // the job seams are irreducible; a builder would just rename them
    pub fn start_job<E>(
        self: &Arc<Self>,
        op_id: &OpId,
        ticket: AdmissionTicket,
        stdin: Vec<u8>,
        deadline: Option<tokio::time::Instant>,
        generation: u64,
        spawn: impl FnOnce() -> Result<ContainedExec, E>,
        emit: impl Fn(Frame) -> crate::job::Delivery + Send + 'static,
        encode_exit: impl Fn(&JobExit) -> Vec<u8> + Send + 'static,
        on_exit: impl FnOnce(Option<u64>, &JobExit) + Send + 'static,
    ) -> StartOutcome<E> {
        let handles = OpHandles::default();
        {
            let mut registry = self.registry.lock().expect("registry lock");
            match registry.begin(op_id, handles.clone(), self.now_ms()) {
                BeginOutcome::Fresh(_) => {}
                BeginOutcome::Known(answer) => {
                    let handles = match registry.get_mut(op_id) {
                        Some(
                            opengeni_agent_engine::registry::OpEntry::Running { state, .. }
                            | opengeni_agent_engine::registry::OpEntry::Complete { state, .. },
                        ) => Some(state.clone()),
                        None => None,
                    };
                    return StartOutcome::Known { answer, handles };
                }
                BeginOutcome::BornCancelled => return StartOutcome::BornCancelled,
            }
        }
        self.inventory
            .lock()
            .expect("inventory lock")
            .note_started(op_id, generation);

        let child = match spawn() {
            Ok(child) => child,
            Err(error) => {
                // Complete the entry as terminal so late duplicates see a
                // settled op instead of a ghost Running; final-ack it so GC
                // drops it quietly on its TTL.
                let mut registry = self.registry.lock().expect("registry lock");
                registry.complete(op_id, 0, self.now_ms());
                registry.final_ack(op_id);
                return StartOutcome::SpawnFailed { error, handles };
            }
        };

        let retention = self.budgets().retention_per_op;

        let (mailbox_tx, mailbox_rx) = mpsc::channel(JOB_MAILBOX_DEPTH);
        let params = JobParams {
            child,
            stdin,
            retention,
            spool_budget: self.spool_budget.clone(),
            memory_budget: self.memory_budget.clone(),
            spool_dir: self.spool_root.join(op_dir_name(op_id)),
            deadline,
            config: JobConfig {
                max_frame_bytes: self.max_frame_bytes(),
                ..JobConfig::default()
            },
            watermark: handles.watermark.clone(),
            heard: handles.heard.clone(),
            collection_failure: handles.collection_failure.clone(),
        };

        // Engine lifecycle bookkeeping runs FIRST at exit (stash the record,
        // flip the registry to Complete, release the admission slot), then the
        // caller's own on_exit.
        let hooks = {
            let engine = self.clone();
            let id = op_id.clone();
            let exit_stash = handles.exit.clone();
            let watermark = handles.watermark.clone();
            JobHooks::new(emit, encode_exit, move |exit_seq, exit: &JobExit| {
                let _ = exit_stash.set(exit.clone());
                let terminal_seq = exit_seq.unwrap_or_else(|| watermark.load(Ordering::Relaxed));
                engine.registry.lock().expect("registry lock").complete(
                    &id,
                    terminal_seq,
                    engine.now_ms(),
                );
                engine.drop_if_stopping(&id, terminal_seq);
                drop(ticket);
                on_exit(exit_seq, exit);
            })
        };

        self.routes
            .lock()
            .expect("routes lock")
            .insert(op_id.clone(), mailbox_tx.clone());

        let cleanup = JobCleanup {
            engine: self.clone(),
            op_id: op_id.clone(),
        };
        opengeni_agent_platform::spawn_reserved(async move {
            // Owned here so a PANIC in the pump still removes the route. The
            // RetentionLog drop separately releases actual spool bytes.
            let cleanup = cleanup;
            let end = run_job(params, mailbox_rx, hooks).await;
            if end == JobEnd::FinalAcked {
                // The pump is the single authority on final-ack acceptance
                // (it fences consumer generations); only then may the
                // registry entry GC quietly.
                cleanup
                    .engine
                    .registry
                    .lock()
                    .expect("registry lock")
                    .final_ack(&cleanup.op_id);
            }
        });

        StartOutcome::Started(StartedJob {
            mailbox: mailbox_tx,
            handles,
        })
    }

    /// Marks a started job as one an in-place update may hand to its
    /// successor, with where its frames go. A job that already ended is not
    /// marked.
    pub fn mark_handover_capable(&self, op_id: &OpId, handles: &OpHandles, tag: OpHandoverTag) {
        let _ = handles.handover.set(tag);
        if self.routes.lock().expect("routes lock").contains_key(op_id) {
            self.handover_ops
                .lock()
                .expect("handover ops lock")
                .insert(op_id.clone(), handles.clone());
        }
    }

    /// Live jobs an in-place update can hand over, and how many of them are
    /// still running (the rest linger for result collection).
    #[must_use]
    pub fn handover_counts(&self) -> (usize, usize) {
        let ops = self.handover_ops.lock().expect("handover ops lock");
        let running = ops
            .values()
            .filter(|handles| handles.exit.get().is_none())
            .count();
        (ops.len(), running)
    }

    /// Hands every live job to a successor process image (see
    /// [`JobCommand::Handover`]). All or nothing: if any live job cannot be
    /// handed over, `Err` returns the ones that were, for
    /// [`Engine::adopt_job`] to take back in this process.
    ///
    /// # Errors
    ///
    /// A live job is not handover-capable or refused.
    #[cfg(unix)]
    pub async fn handover_all(&self) -> Result<Vec<HandedOverOp>, Vec<HandedOverOp>> {
        let live: Vec<(OpId, mpsc::Sender<JobCommand>)> = self
            .routes
            .lock()
            .expect("routes lock")
            .iter()
            .map(|(op, sender)| (op.clone(), sender.clone()))
            .collect();
        let tags = self.handover_ops.lock().expect("handover ops lock").clone();
        let mut handed = Vec::with_capacity(live.len());
        let mut complete = true;
        for (op_id, sender) in live {
            let Some(handles) = tags.get(&op_id) else {
                warn!(op = %op_id, "a live job cannot be handed over");
                complete = false;
                continue;
            };
            let Some(mut tag) = handles.handover.get().cloned() else {
                complete = false;
                continue;
            };
            tag.window_bytes = handles.window_bytes.load(Ordering::Relaxed);
            tag.connection_generation = self
                .inventory
                .lock()
                .expect("inventory lock")
                .generation_of(&op_id);
            let (reply, receipt) = oneshot::channel();
            if sender.send(JobCommand::Handover { reply }).await.is_err() {
                // It ended meanwhile; nothing is left to carry.
                continue;
            }
            match receipt.await {
                Ok(Some(job)) => handed.push(HandedOverOp { tag, job: *job }),
                Ok(None) => complete = false,
                // The pump ended before answering.
                Err(_) => {}
            }
        }
        if complete {
            Ok(handed)
        } else {
            Err(handed)
        }
    }

    /// Continues a job handed over by [`Engine::handover_all`], in this
    /// process or a successor process image, with `child` adopted by the
    /// platform (`Err` when its process could not be adopted). A job whose
    /// process or state cannot be restored ends as a typed failure, and its
    /// adopted process is killed.
    #[cfg(unix)]
    #[allow(clippy::too_many_lines)] // one restore sequence: registry, admission, route, pump
    pub fn adopt_job(
        self: &Arc<Self>,
        handed: HandedOverOp,
        child: Result<Option<ContainedExec>, String>,
        emit: impl Fn(Frame) -> crate::job::Delivery + Send + 'static,
        encode_exit: impl Fn(&JobExit) -> Vec<u8> + Send + 'static,
        on_exit: impl FnOnce(Option<u64>, &JobExit) + Send + 'static,
    ) {
        let HandedOverOp { tag, job } = handed;
        let op_id = scoped_op_id(&tag.scope, &tag.request_id);
        self.inventory
            .lock()
            .expect("inventory lock")
            .note_started(&op_id, tag.connection_generation);
        let carried_exit = match job.state.exit() {
            Ok(carried) => carried,
            Err(error) => {
                warn!(op = %op_id, %error, "a handed-over job's terminal record is unreadable");
                None
            }
        };
        let handles = {
            let mut registry = self.registry.lock().expect("registry lock");
            let existing = match registry.get_mut(&op_id) {
                Some(
                    opengeni_agent_engine::registry::OpEntry::Running { state, .. }
                    | opengeni_agent_engine::registry::OpEntry::Complete { state, .. },
                ) => Some(state.clone()),
                None => None,
            };
            existing.unwrap_or_else(|| {
                let handles = OpHandles::default();
                let _ = registry.begin(&op_id, handles.clone(), self.now_ms());
                if let Some((exit_seq, exit)) = &carried_exit {
                    let _ = handles.exit.set(exit.clone());
                    registry.complete(
                        &op_id,
                        exit_seq.unwrap_or_else(|| job.state.high()),
                        self.now_ms(),
                    );
                }
                handles
            })
        };
        handles
            .window_bytes
            .store(tag.window_bytes, Ordering::Relaxed);
        handles.watermark.store(job.state.high(), Ordering::Relaxed);
        let _ = handles.handover.set(tag.clone());
        let ticket = carried_exit.is_none().then(|| {
            self.admission
                .lock()
                .expect("admission lock")
                .adopt_running(JobClass::Heavy);
            self.ticket(JobClass::Heavy)
        });
        let hooks = {
            let engine = self.clone();
            let id = op_id.clone();
            let exit_stash = handles.exit.clone();
            let watermark = handles.watermark.clone();
            JobHooks::new(emit, encode_exit, move |exit_seq, exit: &JobExit| {
                let _ = exit_stash.set(exit.clone());
                let terminal_seq = exit_seq.unwrap_or_else(|| watermark.load(Ordering::Relaxed));
                engine.registry.lock().expect("registry lock").complete(
                    &id,
                    terminal_seq,
                    engine.now_ms(),
                );
                engine.drop_if_stopping(&id, terminal_seq);
                drop(ticket);
                on_exit(exit_seq, exit);
            })
        };
        let (mailbox_tx, mailbox_rx) = mpsc::channel(JOB_MAILBOX_DEPTH);
        self.routes
            .lock()
            .expect("routes lock")
            .insert(op_id.clone(), mailbox_tx);
        self.handover_ops
            .lock()
            .expect("handover ops lock")
            .insert(op_id.clone(), handles.clone());
        let (child, adoption_error) = match child {
            Ok(child) => (child, None),
            Err(error) => (None, Some(error)),
        };
        let params = crate::job::ResumeParams {
            state: job.state,
            child,
            retention: self.budgets().retention_per_op,
            spool_budget: self.spool_budget.clone(),
            memory_budget: self.memory_budget.clone(),
            spool_dir: self.spool_root.join(op_dir_name(&op_id)),
            config: JobConfig {
                max_frame_bytes: self.max_frame_bytes(),
                ..JobConfig::default()
            },
            watermark: handles.watermark.clone(),
            heard: handles.heard.clone(),
            collection_failure: handles.collection_failure.clone(),
        };
        let cleanup = JobCleanup {
            engine: self.clone(),
            op_id,
        };
        opengeni_agent_platform::spawn_reserved(async move {
            let cleanup = cleanup;
            let resumed = match adoption_error {
                None => crate::job::run_job_resumed(params, mailbox_rx, hooks).await,
                Some(error) => {
                    let _ = std::fs::remove_file(params.state.frames_path());
                    Err((None, error))
                }
            };
            match resumed {
                Ok(JobEnd::FinalAcked) => {
                    cleanup
                        .engine
                        .registry
                        .lock()
                        .expect("registry lock")
                        .final_ack(&cleanup.op_id);
                }
                Ok(_) => {}
                Err((child, error)) => {
                    warn!(op = %cleanup.op_id, %error, "could not resume a handed-over job; it ends as failed");
                    // Dropping the adopted exec kills its whole group.
                    drop(child);
                    let _ = handles.exit.set(JobExit {
                        outcome: crate::job::JobOutcome::Failed(crate::job::JobFailure::PipeIo {
                            detail: format!("resume after agent update failed: {error}"),
                        }),
                        duration_ms: 0,
                        background_children_stopped: false,
                        stdout: crate::job::ChannelStats {
                            total_bytes: 0,
                            digest: blake3::hash(&[]),
                        },
                        stderr: crate::job::ChannelStats {
                            total_bytes: 0,
                            digest: blake3::hash(&[]),
                        },
                    });
                    cleanup
                        .engine
                        .registry
                        .lock()
                        .expect("registry lock")
                        .complete(
                            &cleanup.op_id,
                            handles.watermark.load(Ordering::Relaxed),
                            cleanup.engine.now_ms(),
                        );
                }
            }
        });
    }

    /// Delivers a wire command to a job's mailbox without blocking. `false`
    /// when the op is unknown/ended or its mailbox is saturated (fire-and-
    /// forget wire messages are healed by repetition — ruling M1).
    pub fn route_command(&self, op_id: &OpId, cmd: JobCommand) -> bool {
        let Some(sender) = self.routes.lock().expect("routes lock").get(op_id).cloned() else {
            return false;
        };
        sender.try_send(cmd).is_ok()
    }

    /// Live jobs with a routable mailbox (running + lingering-completed) —
    /// the heartbeat's routes-map telemetry.
    #[must_use]
    pub fn live_ops(&self) -> usize {
        self.routes.lock().expect("routes lock").len()
    }

    /// Records one dropped op frame (fire-and-forget lane down/full). The drop
    /// is protocol-healed by replay; the COUNT is the out-of-band record.
    pub fn note_frame_dropped(&self) {
        self.frames_dropped.fetch_add(1, Ordering::Relaxed);
    }

    /// Total op frames dropped by the publish path since start (monotonic).
    #[must_use]
    pub fn frames_dropped_total(&self) -> u64 {
        self.frames_dropped.load(Ordering::Relaxed)
    }

    /// The registry's loud counters (evictions of un-final-acked results).
    #[must_use]
    pub fn registry_counters(&self) -> RegistryCounters {
        self.registry.lock().expect("registry lock").counters()
    }

    /// Replayable terminal notifications for this exact connection only. Keep
    /// retrying until delivery is acknowledged, independently of output custody.
    #[must_use]
    pub fn retained_completions(&self, scope: &str) -> Vec<(String, JobExit)> {
        let prefix = format!("{scope}:");
        self.registry
            .lock()
            .expect("registry lock")
            .unacknowledged_completed()
            .filter_map(|(id, handles)| {
                if handles.completion_received.load(Ordering::Acquire) {
                    return None;
                }
                Some((
                    id.as_str().strip_prefix(&prefix)?.to_string(),
                    handles.exit.get()?.clone(),
                ))
            })
            .collect()
    }

    /// Accept an exact-connection notification receipt without touching output.
    pub fn acknowledge_completion(&self, scope: &str, op_id: &str) {
        if let Some(handles) = self.handles(&scoped_op_id(scope, op_id)) {
            if handles.exit.get().is_some() {
                handles.completion_received.store(true, Ordering::Release);
            }
        }
    }

    /// Detaches only jobs owned by one deployment/workspace link. Other links
    /// continue streaming uninterrupted when this transport reconnects.
    pub async fn detach_scope(&self, scope: &str) {
        let prefix = format!("{scope}:");
        let routes: Vec<mpsc::Sender<JobCommand>> = self
            .routes
            .lock()
            .expect("routes lock")
            .iter()
            .filter(|(op_id, _)| op_id.as_str().starts_with(&prefix))
            .map(|(_, sender)| sender.clone())
            .collect();
        let mut completions = Vec::with_capacity(routes.len());
        for sender in routes {
            let completed = Arc::new(Notify::new());
            if sender
                .send(JobCommand::Detach {
                    completed: Some(completed.clone()),
                })
                .await
                .is_ok()
            {
                completions.push((sender, completed));
            }
        }
        // FIFO mailbox ordering makes each receipt a hard generation fence:
        // every earlier Ack/Attach has been handled and Detach has disabled
        // emission before a successor bulk lane may become visible.
        for (sender, completed) in completions {
            tokio::select! {
                () = completed.notified() => {}
                () = sender.closed() => {}
            }
        }
    }

    /// The op's current phase (for `OpQuery`/`OpStarted` answers).
    #[must_use]
    pub fn query(&self, op_id: &OpId) -> QueryAnswer {
        self.registry.lock().expect("registry lock").query(op_id)
    }

    /// Requests cancellation: flags/tombstones in the registry (ruling M5) and,
    /// for a running op, delivers the kill to its pump. Idempotent.
    pub fn cancel(&self, op_id: &OpId) -> CancelOutcome {
        let outcome = self
            .registry
            .lock()
            .expect("registry lock")
            .cancel(op_id, self.now_ms());
        if outcome == CancelOutcome::KillRunning {
            self.route_command(op_id, JobCommand::Cancel);
        }
        outcome
    }

    /// Releases a completed op's retained output once its consumer stored it
    /// through `exit_seq` (wire: `OpRelease`): the registry drops it now and
    /// its lingering pump ends, freeing the retained frames. Idempotent.
    pub fn release(&self, op_id: &OpId, exit_seq: u64) -> ReleaseOutcome {
        let now = self.now_ms();
        let outcome = self
            .registry
            .lock()
            .expect("registry lock")
            .release(op_id, exit_seq, now);
        if outcome == ReleaseOutcome::Released {
            // The pump finishes as consumed; dropping its route also ends it
            // if the command cannot be queued.
            self.route_command(op_id, JobCommand::Release);
            self.routes.lock().expect("routes lock").remove(op_id);
        }
        outcome
    }

    /// The ops that are gone but whose starts may still arrive, each with why
    /// it is gone and how much longer it is kept: carried to the successor
    /// image of an in-place update, so it answers them instead of running
    /// them again.
    #[must_use]
    pub fn carried_markers(&self) -> Vec<(OpId, LostReason, u64)> {
        let now = self.now_ms();
        self.registry
            .lock()
            .expect("registry lock")
            .lost_markers(now)
    }

    /// Keeps the markers a predecessor image carried (see
    /// [`Self::carried_markers`]) for their remaining time.
    pub fn restore_markers(&self, markers: impl IntoIterator<Item = (OpId, LostReason, u64)>) {
        let now = self.now_ms();
        let mut registry = self.registry.lock().expect("registry lock");
        for (op_id, reason, remaining_ms) in markers {
            registry.restore_lost(op_id, reason, remaining_ms, now);
        }
    }

    /// A new connection of a link: its operation inventory is due at once
    /// (see [`crate::inventory`]).
    pub fn begin_link_connection(&self, scope: &str) {
        self.inventory
            .lock()
            .expect("inventory lock")
            .begin_connection(scope);
    }

    /// The pages of a link's operation inventory to send now: the unanswered
    /// pages of its current report, or a new report when the connection has
    /// none yet or completed output has gone unreleased (see
    /// [`crate::inventory`]). A report lists every op of the link that still
    /// runs or retains unreleased output.
    pub fn inventory_pages(
        &self,
        scope: &str,
    ) -> Vec<opengeni_agent_proto::v1::OperationInventory> {
        let prefix = format!("{scope}:");
        let live = || {
            use opengeni_agent_engine::registry::OpEntry;
            self.registry
                .lock()
                .expect("registry lock")
                .live()
                .filter_map(|(op, entry)| {
                    let completed_at_ms = match entry {
                        OpEntry::Running { .. } => None,
                        OpEntry::Complete {
                            final_acked: true, ..
                        } => return None,
                        OpEntry::Complete {
                            completed_at_ms, ..
                        } => Some(*completed_at_ms),
                    };
                    let wire = op.as_str().strip_prefix(&prefix)?.to_string();
                    Some(crate::inventory::LiveOp {
                        op: op.clone(),
                        wire,
                        completed_at_ms,
                    })
                })
                .collect()
        };
        let now_ms = self.now_ms();
        self.inventory
            .lock()
            .expect("inventory lock")
            .pending_pages(scope, now_ms, live)
    }

    /// Applies Opengeni's answer to one inventory page of a link: each op it
    /// no longer recognises is stopped (a running one is cancelled and
    /// dropped when it exits, a retained one is dropped now). Returns how
    /// many were stopped, or `None` for an answer that does not belong to the
    /// link's current report.
    pub fn apply_inventory_answer(
        &self,
        scope: &str,
        ack: &opengeni_agent_proto::v1::OperationInventoryAck,
    ) -> Option<usize> {
        let stop = self
            .inventory
            .lock()
            .expect("inventory lock")
            .answer(scope, ack)?;
        let stopped = stop
            .iter()
            .filter(|wire| self.stop_unrecognised(&scoped_op_id(scope, wire)))
            .count();
        if stopped > 0 {
            info!(
                scope,
                stopped, "stopped operations Opengeni no longer recognises"
            );
        }
        Some(stopped)
    }

    /// Stops one op Opengeni no longer recognises. Nothing it produces is
    /// collected any more, so it leaves the registry as released.
    fn stop_unrecognised(&self, op_id: &OpId) -> bool {
        match self.query(op_id) {
            QueryAnswer::Running { .. } => {
                self.inventory
                    .lock()
                    .expect("inventory lock")
                    .mark_stopping(op_id);
                self.cancel(op_id);
                // It may have exited between the query and the mark.
                if let QueryAnswer::Complete { exit_seq, .. } = self.query(op_id) {
                    self.drop_if_stopping(op_id, exit_seq);
                }
                true
            }
            QueryAnswer::Complete { exit_seq, .. } => {
                self.release(op_id, exit_seq);
                true
            }
            QueryAnswer::Lost(_) | QueryAnswer::Tombstoned | QueryAnswer::Unknown => false,
        }
    }

    /// Drops an op that exited after Opengeni asked to stop it.
    fn drop_if_stopping(&self, op_id: &OpId, exit_seq: u64) {
        let stopping = self
            .inventory
            .lock()
            .expect("inventory lock")
            .take_stopping(op_id);
        if stopping {
            self.release(op_id, exit_seq);
        }
    }

    /// The live state handles of a known (Running/Complete) op.
    #[must_use]
    pub fn handles(&self, op_id: &OpId) -> Option<OpHandles> {
        use opengeni_agent_engine::registry::OpEntry;
        match self.registry.lock().expect("registry lock").get_mut(op_id) {
            Some(OpEntry::Running { state, .. } | OpEntry::Complete { state, .. }) => {
                Some(state.clone())
            }
            None => None,
        }
    }

    /// One GC pass: expire tombstones, drop consumed/expired completed ops
    /// (loud for un-final-acked evictions), end evicted ops' lingering pumps,
    /// and expire queue waiters past an explicitly-configured wait breaker.
    pub fn gc_tick(&self) {
        let now = self.now_ms();
        let report = { self.registry.lock().expect("registry lock").gc(now) };
        if !report.evicted_unacked.is_empty() {
            warn!(
                evicted = report.evicted_unacked.len(),
                ops = ?report.evicted_unacked,
                "evicted completed ops whose results were never final-acked (dropped results)"
            );
        }
        {
            let mut routes = self.routes.lock().expect("routes lock");
            for op in &report.evicted_unacked {
                routes.remove(op);
            }
        }
        let expired = { self.admission.lock().expect("admission lock").expire(now) };
        for (op, reason) in expired {
            if let Some(waiter) = self.waiters.lock().expect("waiters lock").remove(&op) {
                let _ = waiter.send(Err(reason));
            }
        }
        if report.dropped_completed > 0 || report.expired_tombstones > 0 {
            info!(
                dropped_completed = report.dropped_completed,
                expired_tombstones = report.expired_tombstones,
                "engine gc pass"
            );
        }
    }
}

/// A filesystem-safe per-op spool directory name. Op ids carry `:` and
/// arbitrary caller content, so the name is a digest, not the id.
fn op_dir_name(op_id: &OpId) -> String {
    let digest = blake3::hash(op_id.as_str().as_bytes()).to_hex();
    format!("op-{}", &digest.as_str()[..24])
}

#[cfg(test)]
mod tests {
    use opengeni_agent_engine::admission::ClassLimits;

    use super::*;
    use crate::job::JobOutcome;

    fn tiny_admission(max_running: usize) -> AdmissionConfig {
        AdmissionConfig {
            light: ClassLimits::default(),
            heavy: ClassLimits {
                max_running: Some(max_running),
                max_queued: Some(2),
                queue_wait_max_ms: None,
            },
        }
    }

    fn test_engine(admission: AdmissionConfig) -> (Arc<Engine>, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let engine =
            Engine::with_admission(dir.path().join("spool"), HostCapacity::default(), admission);
        (engine, dir)
    }

    #[cfg(unix)]
    fn sh(script: &str) -> ContainedExec {
        let mut cmd = tokio::process::Command::new("/bin/sh");
        cmd.arg("-c").arg(script);
        opengeni_agent_platform::spawn_contained(cmd, None).expect("spawn")
    }

    #[test]
    fn budgets_scale_with_capacity_and_floor_below() {
        let small = EngineBudgets::derive(&HostCapacity {
            mem_available_bytes: 1024,
            disk_free_bytes: 1024,
            ..HostCapacity::default()
        });
        // A starved reading floors at the absolute defaults, never below.
        assert_eq!(small.retention_per_op.memory_max_bytes, 16 * 1024 * 1024);
        assert_eq!(small.retention_per_op.spool_max_bytes, 256 * 1024 * 1024);
        assert_eq!(small.retention_memory_bytes, 64 * 1024 * 1024);

        let big = EngineBudgets::derive(&HostCapacity {
            mem_available_bytes: 2 * 1024 * 1024 * 1024 * 1024,
            disk_free_bytes: 64 * 1024 * 1024 * 1024 * 1024,
            ..HostCapacity::default()
        });
        // A 2x host gets 2x budgets (rule R: fractions, not constants).
        assert_eq!(
            big.retention_per_op.memory_max_bytes as u64,
            2 * 1024 * 1024 * 1024 * 1024 / 64
        );
        assert_eq!(big.spool_budget_bytes, 64 * 1024 * 1024 * 1024 * 1024 / 4);
        assert_eq!(
            big.retention_memory_bytes,
            2 * 1024 * 1024 * 1024 * 1024 / 16
        );
    }

    #[test]
    fn frame_size_is_derived_from_negotiated_max_payload() {
        let (engine, _dir) = test_engine(AdmissionConfig::default());
        assert_eq!(engine.max_frame_bytes(), FALLBACK_FRAME_BYTES);
        engine.set_negotiated_max_payload(1024 * 1024);
        assert_eq!(
            engine.max_frame_bytes(),
            1024 * 1024 - FRAME_ENVELOPE_MARGIN
        );
        // A degenerate negotiation falls back to the floor, never to zero.
        engine.set_negotiated_max_payload(1024);
        assert_eq!(engine.max_frame_bytes(), FALLBACK_FRAME_BYTES);
    }

    #[test]
    fn shared_frame_size_uses_smallest_active_connection() {
        let (engine, _dir) = test_engine(AdmissionConfig::default());
        engine.set_link_max_payload("large", 4 * 1024 * 1024);
        engine.set_link_max_payload("small", 1024 * 1024);
        assert_eq!(
            engine.max_frame_bytes(),
            1024 * 1024 - FRAME_ENVELOPE_MARGIN
        );
        engine.clear_link_max_payload("small");
        assert_eq!(
            engine.max_frame_bytes(),
            4 * 1024 * 1024 - FRAME_ENVELOPE_MARGIN
        );
    }

    #[test]
    fn identical_wire_operation_ids_are_distinct_across_connections() {
        let first = scoped_op_id("deployment-a", "call:0");
        let second = scoped_op_id("deployment-b", "call:0");
        assert_ne!(first, second);
        assert_eq!(first.as_str(), "deployment-a:call:0");
    }

    #[tokio::test]
    async fn detach_scope_waits_through_a_full_mailbox_for_the_pump_receipt() {
        let (engine, _dir) = test_engine(AdmissionConfig::default());
        let op = scoped_op_id("deployment-a", "slow-pump");
        let (sender, mut receiver) = mpsc::channel(1);
        engine
            .routes
            .lock()
            .expect("routes lock")
            .insert(op, sender.clone());

        // Fill the mailbox so detach_scope must wait for pump capacity before
        // it can even enqueue the generation fence.
        sender
            .send(JobCommand::Ack {
                generation: 1,
                acked_seq: 0,
                credit_bytes: 0,
                final_ack: false,
            })
            .await
            .expect("prefill mailbox");

        let detach = {
            let engine = engine.clone();
            tokio::spawn(async move { engine.detach_scope("deployment-a").await })
        };
        tokio::task::yield_now().await;
        assert!(
            !detach.is_finished(),
            "a full pump mailbox must hold the generation fence"
        );

        assert!(matches!(
            receiver.recv().await,
            Some(JobCommand::Ack { .. })
        ));
        let completed = match receiver.recv().await {
            Some(JobCommand::Detach {
                completed: Some(completed),
            }) => completed,
            other => panic!("expected receipt-bearing detach, got {other:?}"),
        };
        tokio::task::yield_now().await;
        assert!(
            !detach.is_finished(),
            "enqueue alone is not proof that the pump applied detach"
        );

        completed.notify_one();
        tokio::time::timeout(std::time::Duration::from_secs(1), detach)
            .await
            .expect("detach scope completes after the pump receipt")
            .expect("detach task did not panic");
    }

    #[tokio::test]
    async fn detach_scope_accepts_route_closure_as_terminal_proof() {
        let (engine, _dir) = test_engine(AdmissionConfig::default());
        let op = scoped_op_id("deployment-a", "dead-pump");
        let (sender, receiver) = mpsc::channel(1);
        engine
            .routes
            .lock()
            .expect("routes lock")
            .insert(op, sender);
        drop(receiver);

        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            engine.detach_scope("deployment-a"),
        )
        .await
        .expect("a dead pump cannot strand generation teardown");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn detached_active_job_cannot_emit_into_a_successor_lane_before_reattach() {
        let (engine, _dir) = test_engine(AdmissionConfig::default());
        let op = scoped_op_id("deployment-a", "streaming-op");
        let ticket = engine
            .admit(&op, JobClass::Heavy, "o")
            .await
            .expect("admit");

        // Mirrors the supervisor's shared bulk-lane cell: each emission reads
        // whichever generation sender is currently installed.
        let lane: Arc<RwLock<Option<mpsc::UnboundedSender<Frame>>>> = Arc::new(RwLock::new(None));
        let (first_tx, mut first_rx) = mpsc::unbounded_channel();
        *lane.write().expect("lane lock") = Some(first_tx);
        let emit_lane = lane.clone();
        let outcome = engine.start_job(
            &op,
            ticket,
            Vec::new(),
            None,
            0,
            || {
                Ok::<_, std::io::Error>(sh(
                    "i=0; while [ $i -lt 200 ]; do printf '%08d' $i; i=$((i+1)); sleep 0.005; done",
                ))
            },
            move |frame| {
                if let Some(sender) = emit_lane.read().expect("lane lock").as_ref() {
                    let _ = sender.send(frame);
                }
                crate::job::Delivery::Taken
            },
            |_| Vec::new(),
            |_, _| {},
        );
        let StartOutcome::Started(started) = outcome else {
            panic!("fresh op must start");
        };
        started
            .mailbox
            .send(JobCommand::Attach {
                generation: 1,
                from_seq: 0,
                window_bytes: 1 << 20,
            })
            .await
            .expect("initial attach");
        let first = tokio::time::timeout(std::time::Duration::from_secs(2), first_rx.recv())
            .await
            .expect("first generation emits in time")
            .expect("first lane remains open");

        engine.detach_scope("deployment-a").await;
        let (successor_tx, mut successor_rx) = mpsc::unbounded_channel();
        *lane.write().expect("lane lock") = Some(successor_tx);

        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), successor_rx.recv(),)
                .await
                .is_err(),
            "a detached old pump must not emit through the successor lane"
        );

        started
            .mailbox
            .send(JobCommand::Attach {
                generation: 2,
                from_seq: first.seq,
                window_bytes: 1 << 20,
            })
            .await
            .expect("successor attach");
        let replayed = tokio::time::timeout(std::time::Duration::from_secs(2), successor_rx.recv())
            .await
            .expect("reattached generation emits in time")
            .expect("successor lane remains open");
        assert!(
            replayed.seq > first.seq,
            "successor resumes strictly after the acknowledged floor"
        );

        engine.cancel(&op);
    }

    #[tokio::test]
    async fn default_admission_admits_immediately() {
        let (engine, _dir) = test_engine(AdmissionConfig::default());
        let mut tickets = Vec::new();
        for i in 0..100 {
            let op = OpId::new(format!("op-{i}"));
            let ticket = engine
                .admit(&op, JobClass::Heavy, "origin")
                .await
                .expect("unbounded default admits");
            // Hold every ticket simultaneously: the normal default must support
            // at least 100 concurrent agent operations without an artificial
            // queue or fixed process-count gate.
            tickets.push(ticket);
        }
        assert_eq!(tickets.len(), 100);
    }

    #[tokio::test]
    async fn breaker_queues_then_promotes_on_release() {
        let (engine, _dir) = test_engine(tiny_admission(1));
        let first = engine
            .admit(&OpId::from("a"), JobClass::Heavy, "o")
            .await
            .expect("first admitted");

        let engine2 = engine.clone();
        let queued =
            tokio::spawn(
                async move { engine2.admit(&OpId::from("b"), JobClass::Heavy, "o").await },
            );
        tokio::task::yield_now().await;

        drop(first); // release → promotion delivers the queued ticket
        let ticket = tokio::time::timeout(std::time::Duration::from_secs(5), queued)
            .await
            .expect("promotion within timeout")
            .expect("task ok")
            .expect("admitted after release");
        drop(ticket);
    }

    #[tokio::test]
    async fn cancelled_queued_waiter_does_not_leak_the_slot() {
        let (engine, _dir) = test_engine(tiny_admission(1));
        let first = engine
            .admit(&OpId::from("a"), JobClass::Heavy, "o")
            .await
            .expect("admitted");

        // A queued waiter whose future is dropped (JoinSet abort).
        let engine2 = engine.clone();
        let doomed = tokio::spawn(async move {
            engine2
                .admit(&OpId::from("dead"), JobClass::Heavy, "o")
                .await
        });
        tokio::task::yield_now().await;
        doomed.abort();
        let _ = doomed.await;

        // Releasing the running slot promotes the dead waiter, whose bounced
        // ticket must free the slot again — so a THIRD admit succeeds.
        drop(first);
        let third = engine
            .admit(&OpId::from("c"), JobClass::Heavy, "o")
            .await
            .expect("slot recovered from the dead waiter");
        drop(third);
    }

    #[tokio::test]
    async fn queue_breaker_refuses_typed() {
        let (engine, _dir) = test_engine(tiny_admission(1));
        let _held = engine
            .admit(&OpId::from("a"), JobClass::Heavy, "o")
            .await
            .expect("admitted");
        // Fill the tiny queue breaker (2), then the third trips it.
        let mut parked = Vec::new();
        for name in ["q1", "q2"] {
            let engine2 = engine.clone();
            let op = OpId::from(name);
            parked.push(tokio::spawn(async move {
                engine2.admit(&op, JobClass::Heavy, "o").await
            }));
        }
        tokio::task::yield_now().await;
        let refused = engine.admit(&OpId::from("q3"), JobClass::Heavy, "o").await;
        assert!(matches!(refused, Err(RefusalReason::QueueFull)));
        for task in parked {
            task.abort();
        }
    }

    // Drives REAL /bin/sh children (unix-only by nature; the #349 CI lesson).
    #[cfg(unix)]
    #[tokio::test]
    async fn a_running_op_is_quiet_once_it_writes_nothing_for_the_silence() {
        use std::time::Duration;

        let (engine, _dir) = test_engine(AdmissionConfig::default());
        let silence = Duration::from_millis(300);
        let mut jobs = Vec::new();
        for (id, script) in [
            ("quiet", "printf once; sleep 30"),
            ("talking", "while :; do printf x; sleep 0.05; done"),
            ("finished", "exit 0"),
        ] {
            let op = OpId::from(id);
            let ticket = engine
                .admit(&op, JobClass::Heavy, "o")
                .await
                .expect("admit");
            let (exit_tx, exit_rx) = oneshot::channel();
            let outcome = engine.start_job(
                &op,
                ticket,
                Vec::new(),
                None,
                0,
                || Ok::<_, std::io::Error>(sh(script)),
                |_frame| crate::job::Delivery::Taken,
                |exit| format!("{exit:?}").into_bytes(),
                move |_, _: &JobExit| {
                    let _ = exit_tx.send(());
                },
            );
            let StartOutcome::Started(job) = outcome else {
                panic!("fresh id must start");
            };
            jobs.push((job, exit_rx));
        }
        assert_eq!(engine.quiet_running(silence), 0, "every op was just heard");

        let (_, finished) = jobs.pop().expect("the finished op");
        tokio::time::timeout(Duration::from_secs(10), finished)
            .await
            .expect("exit in time")
            .expect("exit delivered");
        tokio::time::sleep(silence * 2).await;
        assert_eq!(
            engine.quiet_running(silence),
            1,
            "only the op that stopped writing is quiet; a finished op is not running"
        );
        assert_eq!(engine.admission_snapshot().heavy_running, 2);
        assert_eq!(engine.quiet_running(Duration::from_secs(600)), 0);

        for (job, _) in &jobs {
            let _ = job.mailbox.send(JobCommand::Cancel).await;
        }
        for (_, exit) in jobs {
            let _ = tokio::time::timeout(Duration::from_secs(10), exit).await;
        }
    }

    // Drives a REAL /bin/sh child (unix-only by nature; the #349 CI lesson).
    #[cfg(unix)]
    #[tokio::test]
    async fn start_job_runs_a_real_child_and_never_reruns_a_known_id() {
        let (engine, _dir) = test_engine(AdmissionConfig::default());
        let op = OpId::from("job-1");
        let ticket = engine
            .admit(&op, JobClass::Heavy, "o")
            .await
            .expect("admit");
        let (exit_tx, exit_rx) = oneshot::channel();

        let outcome = engine.start_job(
            &op,
            ticket,
            Vec::new(),
            None,
            0,
            || Ok::<_, std::io::Error>(sh("printf out; exit 4")),
            |_frame| crate::job::Delivery::Taken,
            |exit| format!("{exit:?}").into_bytes(),
            move |seq, exit: &JobExit| {
                let _ = exit_tx.send((seq, exit.clone()));
            },
        );
        let StartOutcome::Started(started) = outcome else {
            panic!("fresh id must start");
        };

        let (exit_seq, exit) = tokio::time::timeout(std::time::Duration::from_secs(10), exit_rx)
            .await
            .expect("exit in time")
            .expect("exit delivered");
        assert_eq!(exit.outcome, JobOutcome::Exited { exit_code: 4 });
        assert_eq!(exit.stdout.total_bytes, 3);
        // Registry answers Complete; handles stash the record.
        assert!(matches!(
            engine.query(&op),
            QueryAnswer::Complete {
                final_acked: false,
                ..
            }
        ));
        assert_eq!(started.handles.exit.get(), Some(&exit));
        assert_eq!(
            started.handles.watermark.load(Ordering::Relaxed),
            exit_seq.expect("retained")
        );

        // A duplicate start NEVER re-runs: it attaches to the known phase.
        let ticket2 = engine
            .admit(&op, JobClass::Heavy, "o")
            .await
            .expect("admit");
        let dup = engine.start_job(
            &op,
            ticket2,
            Vec::new(),
            None,
            0,
            || -> Result<ContainedExec, std::io::Error> { panic!("a known op id must not spawn") },
            |_| crate::job::Delivery::Taken,
            |_| Vec::new(),
            |_, _| {},
        );
        match dup {
            StartOutcome::Known { answer, handles } => {
                assert!(matches!(answer, QueryAnswer::Complete { .. }));
                assert_eq!(
                    handles
                        .expect("live handles")
                        .exit
                        .get()
                        .map(|e| &e.outcome),
                    Some(&JobOutcome::Exited { exit_code: 4 })
                );
            }
            _ => panic!("expected Known"),
        }

        // Collection requires an attached consumer: strict generation fencing
        // refuses acks (including final) from a generation that never
        // attached. Attach as generation 1, then final-ack; the pump ends and
        // the wrapper marks the registry entry final-acked (JobEnd::FinalAcked).
        let _ = started
            .mailbox
            .send(JobCommand::Attach {
                generation: 1,
                from_seq: 0,
                window_bytes: 1 << 20,
            })
            .await;
        let _ = started
            .mailbox
            .send(JobCommand::Ack {
                generation: 1,
                acked_seq: u64::MAX,
                credit_bytes: 0,
                final_ack: true,
            })
            .await;
        for _ in 0..200 {
            if !engine.route_command(&op, JobCommand::Detach { completed: None }) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(
            !engine.route_command(&op, JobCommand::Detach { completed: None }),
            "route removed once the pump task ends"
        );
    }

    #[tokio::test]
    async fn spawn_failure_completes_typed_and_spool_ledger_balances() {
        let (engine, _dir) = test_engine(AdmissionConfig::default());
        let op = OpId::from("bad-spawn");
        let ticket = engine
            .admit(&op, JobClass::Heavy, "o")
            .await
            .expect("admit");
        let outcome = engine.start_job(
            &op,
            ticket,
            Vec::new(),
            None,
            0,
            || Err(std::io::Error::other("no such program")),
            |_| crate::job::Delivery::Taken,
            |_| Vec::new(),
            |_, _| {},
        );
        assert!(matches!(outcome, StartOutcome::SpawnFailed { .. }));
        // The entry settled terminal (a late duplicate sees Complete, not a
        // ghost Running) and is GC-eligible (final-acked).
        assert!(matches!(
            engine.query(&op),
            QueryAnswer::Complete {
                final_acked: true,
                ..
            }
        ));
        assert_eq!(engine.spool_budget.used_bytes(), 0);
        assert_eq!(engine.memory_budget.used_bytes(), 0);
    }

    #[tokio::test]
    async fn born_cancelled_spawns_nothing() {
        let (engine, _dir) = test_engine(AdmissionConfig::default());
        let op = OpId::from("cancelled-early");
        // Tombstone via the registry (the wire's OpCancel path).
        engine
            .registry
            .lock()
            .expect("registry")
            .cancel(&op, engine.now_ms());
        let ticket = engine
            .admit(&op, JobClass::Heavy, "o")
            .await
            .expect("admit");
        let outcome = engine.start_job(
            &op,
            ticket,
            Vec::new(),
            None,
            0,
            || -> Result<ContainedExec, std::io::Error> {
                panic!("a tombstoned op must not spawn")
            },
            |_| crate::job::Delivery::Taken,
            |_| Vec::new(),
            |_, _| {},
        );
        assert!(matches!(outcome, StartOutcome::BornCancelled));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn panicking_pump_still_cleans_up_route_and_ledger() {
        // The emit hook panics on the first frame: task and retention-log Drop
        // guards must still remove the route and release actual spool bytes.
        let (engine, _dir) = test_engine(AdmissionConfig::default());
        let op = OpId::from("panicky");
        let ticket = engine
            .admit(&op, JobClass::Heavy, "o")
            .await
            .expect("admit");
        let outcome = engine.start_job(
            &op,
            ticket,
            Vec::new(),
            None,
            0,
            || Ok::<_, std::io::Error>(sh("printf boom")),
            |_frame| panic!("emit hook panic (deliberate)"),
            |_| Vec::new(),
            |_, _| {},
        );
        let StartOutcome::Started(started) = outcome else {
            panic!("fresh id must start");
        };
        // Attach so the first frame is emitted (and panics the task).
        let _ = started
            .mailbox
            .send(JobCommand::Attach {
                generation: 1,
                from_seq: 0,
                window_bytes: 1 << 20,
            })
            .await;
        // Poll NON-destructively (a probe command like Detach would detach
        // the pump before the child's first output, and the hook never fires).
        let route_alive =
            |engine: &Arc<Engine>| engine.routes.lock().expect("routes lock").contains_key(&op);
        for _ in 0..500 {
            if !route_alive(&engine) && engine.spool_budget.used_bytes() == 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(!route_alive(&engine), "route removed on the panic path");
        assert_eq!(engine.spool_budget.used_bytes(), 0);
        assert_eq!(engine.memory_budget.used_bytes(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn starting_a_job_does_not_reserve_its_theoretical_spool_quota() {
        let (engine, _dir) = test_engine(AdmissionConfig::default());
        let op = OpId::from("legacy-early-release");
        let ticket = engine
            .admit(&op, JobClass::Heavy, "o")
            .await
            .expect("admit");
        let (exit_tx, exit_rx) = oneshot::channel();
        let outcome = engine.start_job(
            &op,
            ticket,
            Vec::new(),
            None,
            0,
            || Ok::<_, std::io::Error>(sh("printf done")),
            |_frame| crate::job::Delivery::Taken,
            |_| Vec::new(),
            move |seq, exit: &JobExit| {
                let _ = exit_tx.send((seq, exit.clone()));
            },
        );
        let StartOutcome::Started(started) = outcome else {
            panic!("fresh id must start");
        };
        let _ = tokio::time::timeout(std::time::Duration::from_secs(10), exit_rx)
            .await
            .expect("exit in time")
            .expect("exit delivered");
        assert_eq!(engine.spool_budget.used_bytes(), 0);
        assert!(
            engine.route_command(&op, JobCommand::Detach { completed: None }),
            "the pump still lingers (route alive) after exit"
        );
        // Normal teardown still works.
        let _ = started
            .mailbox
            .send(JobCommand::Attach {
                generation: 1,
                from_seq: 0,
                window_bytes: 1 << 20,
            })
            .await;
        let _ = started
            .mailbox
            .send(JobCommand::Ack {
                generation: 1,
                acked_seq: u64::MAX,
                credit_bytes: 0,
                final_ack: true,
            })
            .await;
    }

    #[test]
    fn op_dir_names_are_filesystem_safe() {
        let name = op_dir_name(&OpId::from("call_abc:0/../../etc"));
        assert!(name.starts_with("op-"));
        assert!(name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
    }
}
