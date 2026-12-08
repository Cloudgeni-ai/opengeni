# Postgres-native orchestrator

Status: behind `OPENGENI_ORCHESTRATOR=postgres`; **Temporal remains the default**
and with the default settings no new code path runs.

This document is the design contract for replacing Temporal with PostgreSQL.
PostgreSQL is already durable truth (architecture.md §3.1–3.2): sessions,
turns, attempts, queues, wake revisions, capacity waiters, approvals and
goal obligations all live there, and Temporal signals are only wake hints.
The Postgres engine keeps every existing activity function and every
attempt/dispatch fence; it replaces only the coordination layer.

## 1. Settings and engines

| Setting | Values | Default |
| --- | --- | --- |
| `OPENGENI_ORCHESTRATOR` | `temporal`, `postgres` | `temporal` |
| `OPENGENI_ORCHESTRATOR_DRAIN` | `auto`, `true`, `false` | `auto` |
| `OPENGENI_ORCHESTRATOR_TURN_LEASE_MS` | 15000–600000 | 60000 |
| `OPENGENI_ORCHESTRATOR_MAX_SESSION_LOOPS` | 1–10000 | 512 |

`resolveOrchestratorEngines()` (packages/config) decides what one process runs:

- `primary` is the backend that receives work with no recorded owner and is the
  migration target.
- `postgres` primary: the Temporal engine also runs (drain) when
  `OPENGENI_ORCHESTRATOR_DRAIN=true`, or `auto` and `OPENGENI_TEMPORAL_HOST` is set.
  A Postgres-only install sets no Temporal host and never connects to Temporal.
- `temporal` primary: the Postgres engine also runs when `DRAIN=true`, or `auto`
  and the durable cutover marker exists (the Postgres engine was used on this
  database before). This makes rollback a single setting flip.
- With the default settings (`temporal`, `auto`) a worker or API process does
  exactly one new thing: it reads `orchestrator_cutover_marker` (a singleton
  row) at startup and then every 30 s while the row is absent. Until it
  appears every code path is the pre-orchestrator one: no ownership reads, no
  new pollers, no LISTEN connection, no pg-boss, no extra Temporal
  connection. A missing table (migration not applied) reads as "no marker";
  any other startup read failure goes into the startup retry instead of
  settling on Temporal only.
- When the marker appears while such a process runs (another process started
  the Postgres engine on this database, for example an API with
  `OPENGENI_ORCHESTRATOR=postgres`), the process starts the Postgres engine in
  place, without a restart: the Temporal peek fence, ownership routing of
  session signals, the coordinator (control workers) or turn runner (turn
  workers), and the worker's pg-boss job lanes, the user schedule tick
  (control workers) and, on the worker that owns the internal schedules, the
  removal of the internal crons a non-primary engine does not run (§2.3,
  §2.4). A start that fails is retried on the next 30 s check; the job lanes
  stop with the process.
- A periodic check that fails is logged with its cause in the message
  (including the SQLSTATE): at info the first time and as a warning while it
  keeps failing. One expected first failure: right after migration 1886
  created the marker table and before role provisioning granted it to the
  runtime role, the read fails with SQLSTATE 42501.
- `DRAIN=false` with Temporal primary never runs the Postgres engine. Such a
  process checks at startup and every 30 s whether Postgres still owns open
  work (the Postgres-owned drain check of §3: leased or timed sessions,
  unprocessed turns, schedules it owns or is handing over, unfinished pg-boss
  jobs); while it does, it logs an error with the counts and a worker fails
  readiness (the work would stall and its sessions would run unfenced). It
  does not exit.
- With both engines ("transitional"), work is routed by recorded ownership.

## 2. Components

### 2.1 Session coordinator (replaces `sessionWorkflow`)

One loop per session, run by control workers. Its behaviour is a port of
`apps/worker/src/workflows/session.ts`, taking only the post-patch branch of
every `patched()` gate. The Temporal workflow file is not changed in
behaviour (pure helpers may move into a Temporal-free module that it
re-exports).

- **Lease.** A row per session (`orchestrator_sessions`) holds `backend`,
  a fencing `epoch`, `lease_owner`, `lease_expires_at` (renewed in batches
  every ~10 s, 30 s TTL; a failed renewal is retried every second, and a loop
  whose last successful renewal is older than the TTL stops before acting
  again). The batch renewal skips rows another transaction holds
  (`FOR UPDATE SKIP LOCKED`; a signal writer, the loop's own park, a takeover
  in flight) instead of waiting on them with the rest of the batch locked;
  a skipped row keeps its old lease and the loop's local deadline, and is
  retried a second later. This is sound because the local deadline only
  moves on a renewal the database confirmed, so a loop that keeps being
  skipped stops at its old deadline, before anyone can take the lease over.
  Signal counters (`wake_seq`, `interruption_seq`,
  `approval_seq`, `capacity_seq`), durable pending quiescence proofs,
  `next_wake_at` (durable timer), `hold_until` and `dispatch_settled_seq`
  (bumped whenever one of the session's turns settles).
- **Signals.** `userMessage`/`queueChanged` bump `wake_seq`, `sessionControl`
  bumps `interruption_seq`, `approvalDecision` bumps `approval_seq`,
  `codexCapacityChanged` bumps `capacity_seq`, `sessionAttemptQuiesced`
  appends its proof. Each also sets `next_wake_at = now()` (signal-with-start)
  and is followed by a wake hint on `opengeni_orchestrator_wake`. The loop's
  `condition()` reads counters from the row (the hint only shortens the wait;
  a periodic re-read is the safety net), so a lost hint can delay but never
  lose a wake.
- **Hints, never NOTIFY in a state change.** A transaction that calls NOTIFY
  takes a database-wide lock in its commit and holds it through the commit's
  WAL flush, so all notifying commits of a database run one at a time
  (measured below). No orchestrator state change notifies: signal and wake
  bumps, dispatch insert, completion, cancel request, outbox, settlement,
  sweeper, lease abandon and the peek fence commit plain, and their hints
  (session id, queue, whether a loop holds the session; dispatch id and
  state) are queued in a per-process sender
  (`packages/db/src/orchestrator-hints.ts`) that sends everything queued in a
  3 ms window as one autocommit `select pg_notify(...)` with
  `synchronous_commit` off for that statement only, identical hints once. The
  API's signal paths use the same sender. Polls and sweeps stay the
  correctness path. A coordinator ignores a wake hint for a session another
  loop holds (that loop re-reads it; an expired lease is taken over by the
  poll), turn workers ignore queued-turn hints while admission has no free
  slot, and a non-terminal dispatch hint causes no re-read. Every control
  worker hears every wake hint and every turn worker every queued-turn hint:
  each acts on one after a random delay of up to 8 ms (a control worker adds
  up to 8 ms more in proportion to its loop load), and hints arriving during
  the delay share that one claim or pickup. One process usually takes the
  work and the others find nothing or several rows at once. Counters:
  `opengeni_orchestrator_hint_statements_total{outcome}` and
  `opengeni_orchestrator_hints_total` (API and workers). The session-list
  trigger (`notify_session_list_change`, default path) is unchanged.
- **Claiming.** Control workers claim due rows (`backend='postgres'`, no
  lease, `next_wake_at <= now()`) with `FOR UPDATE SKIP LOCKED`, bumping
  `epoch`, from a partial index that holds no leased row. Rows whose lease
  expired are taken over by a separate scan of the leased index, run only on
  the 1 s claim poll or right after a LISTEN reconnect (never on a wake), at
  most once per sweep interval, and only by a process whose database access
  has been healthy for a full session lease (so after an outage the owners
  renew first). A per-process cap
  (`OPENGENI_ORCHESTRATOR_MAX_SESSION_LOOPS`, default 512) bounds concurrent
  loops, and a process never runs two loops of one session. Claim saturation
  is visible as `opengeni_orchestrator_due_sessions` and
  `opengeni_orchestrator_oldest_due_seconds` (due rows no loop claimed yet,
  per control queue) next to `opengeni_orchestrator_active_loops`.
- **Parked while a turn runs.** A loop whose only work is waiting for its
  running turn (or a control signal) parks after 2 s: the lease and the loop
  slot are released with a safety-net `next_wake_at` (the 2-minute heartbeat
  timeout plus three turn leases: 5 minutes with the default lease). The
  safety net only covers a lost wake, since settlements and signals are
  durable; a shorter one made every running turn re-claim, re-attach and
  re-park about once a minute. The cap therefore bounds sessions being decided, not
  running turns. The turn's settlement (completed, failed, cancelled or lost)
  bumps `dispatch_settled_seq` and, for an unleased row, sets
  `next_wake_at = now()` and sends a wake hint; the park is a
  compare-and-set on the counters and `dispatch_settled_seq`, so a settlement
  or signal that lands during the park is never lost. The next claim
  re-attaches to the turn with the dispatch-time baseline counters, so a
  Pause or Steer that arrived while parked still requests TRY_CANCEL at once.
- **Durable timers.** Every long wait in the workflow is derived from
  PostgreSQL (`expiresAt`, `notBefore`, `nextCheckAt`) or recorded
  (`hold_until`). A wait longer than the park threshold releases the lease
  with `next_wake_at = deadline`; the next claim restarts the loop from the
  top and the peek re-derives the same wait. Release is a compare-and-set on
  the counters, so a wake that lands during release keeps the loop running.
- **continueAsNew** has no equivalent and is not needed (no history).
- **Ownership fence.** `peekSessionWork` checks ownership when both engines
  run: a Temporal caller on a Postgres-owned session, or a coordinator whose
  epoch is stale, gets `{ kind: "deleted" }`, which ends that loop through its
  existing close path. The coordinator's fence is its own read before the
  peek activity, not folded into the peek's queries: the peek is the activity
  both engines share and it has side effects, so a fenced loop skips it.

### 2.2 Turn dispatch (replaces the `<queue>-turns` activity)

- `orchestrator_turn_dispatches`: one row per `runAgentTurn` call (id =
  activity id, unique `attempt_id`), queued → running → completed / failed /
  cancelled / lost, with input, serialized result or failure, worker lease and
  heartbeat details, `cancel_requested_at`, and `outcome_processed_at`.
- Turn workers pick up rows with `SKIP LOCKED` (a dispatch hint for latency,
  a short poll as backstop), only when the ported `MemoryAwareTurnSlotSupplier`
  admits another turn: a pickup reserves free slots and takes that many
  queued turns, oldest first, in one statement, starting with one and
  doubling up to 32 while pickups come back full (a burst). The activity runs inside a Temporal-shaped activity
  Context (`apps/worker/src/orchestrator/activity-context.ts`): its heartbeat
  renews the lease (~10 s cadence, `OPENGENI_ORCHESTRATOR_TURN_LEASE_MS` TTL,
  default 60 s; a failed renewal is retried every second, and at once when the
  LISTEN connection reconnects), and cancellation uses the SDK's
  `CancelledFailure` reasons.
- Cross-machine cancellation (TRY_CANCEL semantics): the coordinator sets
  `cancel_requested_at`, followed by a hint on `opengeni_orchestrator_cancel`;
  the owning worker re-reads the dispatch row and aborts the turn's
  AbortSignal only if the row asks for it (any login that can connect can
  send a NOTIFY), and also sees the flag on its next lease renewal.
- A sweeper marks rows whose lease expired `lost` and wakes the session. The
  coordinator turns `lost` into the same `ActivityFailure(TimeoutFailure
  HEARTBEAT)` the workflow handles today, so `recoverDispatch` runs unchanged.
  A sweeper declares turns lost only after its own process had healthy
  database access (successful calls with no gap longer than two sweep
  intervals; one slow statement failing does not reset it) for one full
  turn lease: after a
  database outage or failover every runner gets a full lease to renew first,
  so an outage longer than the lease does not sweep the fleet. A dead turn
  worker is recovered after its lease expires plus at most one sweep interval:
  with the defaults about 60–65 s after its last renewal, which is 50–65 s
  after it died (Temporal: the 2-minute heartbeat timeout). The regression
  suite measures this with a 2 s lease and a 500 ms sweep.
- Outcome processing is resumable: a coordinator that restarts (or a loop
  that parked while the turn ran) re-attaches to a dispatch that is in flight
  or terminal-but-unprocessed instead of dispatching again, judging signals
  against the baseline counters recorded in the dispatch row.
  The cancel decision is resumable too: when a loop settled the turn's
  interruption (Pause, Stop, Steer) but stopped before it asked the turn to
  stop, the re-attached loop's own settlement answers `stale`; it then reads
  the decision already applied for that exact attempt (its settled
  interruption rows, `readAppliedSessionInterruption`) and still cancels the
  turn, as a Temporal run replays the settlement's result from its history.
- Attempt rows keep `workflow_id`/`workflow_run_id`/`activity_id`; Postgres
  runs use a `pg:`-prefixed run id, and `inspectSessionAttemptActivity` answers
  from the dispatch row for those.
- The backlog metric (`turn-task-queue-reader.ts`) becomes a SQL count of
  queued dispatches with the same metric names.

### 2.2a Session engine: implementation notes

These refine §2.1–§2.2 as built (worker W1):

- **Marker.** `orchestrator_cutover_marker` is a singleton row written when a
  control process starts the Postgres engine and by an API that is Postgres
  primary (before it routes anything to Postgres). Temporal-primary processes
  read it at startup and every 30 s while it is absent
  (`postgresDrainNeedsMarker`), never per request. Processes that run both
  engines refresh `temporal_engine_seen_at` every 30 s (see §3, drain check);
  running coordinators refresh `coordinator_seen_at` every 15 s; the
  scheduled-task handover sweep of a Postgres-primary API refreshes
  `postgres_primary_seen_at` at the start of each pass and every 30 s while
  it runs (§2.4, handover precedence).
- **Coordinator liveness.** An API running the Postgres engine reports
  `opengeni_orchestrator_coordinator_seen_seconds` (-1: never) and logs an
  error every 30 s while due sessions have waited over a minute and no
  coordinator reported in the last 90 s (for example the Postgres setting on
  the API only). API readiness is not affected: the API keeps accepting
  messages, which run once a coordinator starts.
- **Retention.** A loop that sees its session deleted removes its row. Rows
  of sessions deleted while idle (including whole workspaces and accounts,
  whose deletion routines do not enumerate the orchestrator tables) are
  removed by the coordinators: every 15 minutes each pages through rows idle
  for over an hour (no lease, no timer, no proof, no unprocessed turn), up to
  10 pages of 100, and checks each page against `sessions` set-based (one
  workspace read per page, one tenant-scoped read per workspace) and deletes
  the rows whose session is gone in one statement, by compare-and-set on
  `updated_at`.
- **Dispatch retention.** A settled dispatch is deleted three hours after a
  loop processed its outcome; until then it keeps its input and result.
  Each sweep (every 5 s per control worker) purges oldest first through the
  processed index, 500 rows per statement, repeating while a batch comes back
  full (up to 20 statements). Rows are not compacted first: clearing the
  payloads is a non-HOT update that writes more WAL (7–9 KB per row) than it
  frees (about 0.7 KB). A missing dispatch row reads as settled.
- **Fenced outcome processing.** Marking a dispatch outcome processed and
  TRY_CANCEL both require the loop's epoch and lease owner, so a loop that
  was taken over cannot consume or cancel a turn the new owner is handling.
- **Rows.** `account_id` is nullable: a row created by a Temporal run's peek
  fence may not know the account yet (the Postgres loop needs it, so such a
  row moves only once it is known). `next_wake_at = 'infinity'` means
  "parked until the next signal" (never due by time). On a Temporal-owned row,
  `next_wake_at` set means "a Temporal start is owed" after a rollback flip;
  the migration sweep repairs a crash between the flip and the start.
- **Runs.** continueAsNew is dropped. A wait longer than `parkAfterMs`
  (default 60 s) parks the lease instead, and every claim starts a new `pg:`
  run id, so attempt rows and logs still show one run per loop lifetime.
- **Run failure.** A `TemporalFailure` escaping the loop closes the run as
  failed (as the Temporal workflow fails): the lease is released with no timer;
  the next signal starts a fresh run.
- **Signals.** Signal-with-start creates or wakes the row. A signal without
  start reaches only an open loop (leased, or parked on a timer), as a Temporal
  signal fails on a closed workflow.
- **Dispatch insert renews the lease** in the same statement, so a rollback
  flip (which needs an expired lease) and a dispatch can never both succeed.
- **Capacity-wake jitter** comes from coordinator config
  (`capacityWakeJitterMaxMs`), not the workflow input.
- **Maintenance cadences** that start Temporal workflows (wake-outbox
  delivery, idle reaper and similar) run only when the Temporal engine runs
  and is the primary for new work. The coordinator pumps
  `session_workflow_wake_outbox` itself (a hint on
  `opengeni_orchestrator_wake_outbox` plus a poll). With the Postgres engine
  as the primary, control workers remove the internal Temporal Schedules and
  run the same crons and cadences on pg-boss (§2.3); the API's and worker's
  non-session `start*` methods start pg-boss jobs.
- **Backlog metric.** In Postgres mode the backlog and oldest-age gauges come
  from one indexed count; add and dispatch rates are not tracked and read 0
  (`opengeni_turn_eligible_tasks_add_rate` and `..._dispatch_rate`; nothing in
  this repository alerts or scales on them). During the drain phase they come
  from Temporal alone.
- **LISTEN connection.** One per process, with `application_name`
  `opengeni-orchestrator-listen`; it runs only `LISTEN` and reads no table.
- **Postgres-only API.** With no Temporal engine the API composes a Postgres
  session client and never constructs a Temporal connection.

### 2.3 Background jobs (pg-boss)

All other workflow types in `apps/worker/src/workflows` run as pg-boss jobs.
pg-boss is pinned; its schema is created by a migration (generated from its
construction plan) and the runtime starts with `migrate: false`. Workflow-id
reuse policies map to deterministic job ids or singleton/stately policies;
`startDelay` and `sleep` map to `startAfter`; heartbeats map to pg-boss
heartbeats; activities run in the same activity Context. Jobs whose activities
ran on the turn task queue run on turn workers.

As built:

- **Engine.** pg-boss 12.41.0 (schema version 48), in-process. Migration 1887
  creates its schema `opengeni_jobs` (`<data schema>_jobs` for a dedicated
  data schema) from `getConstructionPlans`, owned by the migration owner; the
  runtime role gets USAGE, table DML and EXECUTE, never CREATE, and
  `provisionRoles` re-converges those grants. pg-boss talks to Postgres through
  the process's own postgres.js pool (`orchestratorJobsDatabase`), so it opens
  no connections of its own and LISTEN/NOTIFY is not used.
- **Queues.** Four `exclusive` queues (one queued or active job per singleton
  key): `opengeni-control`, `opengeni-lifecycle`, `opengeni-browser` on
  control workers and `opengeni-turn` on turn workers, mirroring the Temporal
  task queues the activities ran on.
- **Workflows as step machines.** A workflow is a chain of step jobs sharing a
  `pg:` run id (`apps/worker/src/orchestrator/jobs/definitions.ts`). Each step
  calls the same activity function inside the activity Context shim with the
  Temporal activity options of that call (`ORCHESTRATOR_STEP_POLICIES`). A
  step completes its job and sends the next one in one transaction, fenced on
  the job id and attempt (`OrchestratorJobs.advance`), and a workflow's last
  job carries its outcome, which `describe()` reads.
- **Id reuse.** The singleton key is the workflow id. `ALLOW_DUPLICATE` (the
  Temporal default) rejects only while a run is queued or active;
  `REJECT_DUPLICATE` uses a deterministic first-job id (UUIDv5 of the workflow
  id), so it also rejects after the run finished, for as long as pg-boss keeps
  the job (`deleteAfterSeconds`, 7 days); `ALLOW_DUPLICATE_FAILED_ONLY` reads
  the latest run's outcome. Rejections raise the same
  `WorkflowExecutionAlreadyStartedError` the start sites already handle.
  `signalWithStart` (the wake dispatcher) coalesces into a queued run.
- **Retries and timeouts.** `maximumAttempts` becomes `retryLimit`
  (unlimited is 1,000,000), initial and maximum interval become
  `retryDelay`/`retryDelayMax` with exponential backoff, start-to-close is a
  local timer that cancels the activity with `TIMED_OUT`, heartbeat timeout a
  local watchdog plus pg-boss `heartbeatSeconds` (throttled `touch`), so a
  dead worker's job is retried by the supervisor. A step that handles
  exhaustion itself (Temporal `catch` around the activity) gets one extra
  attempt, so a lost last attempt still runs the failure handling with
  `worker_stopped`/`timeout`.
- **Delays.** `startDelay` and workflow `sleep` become `startAfter`.
- **Local wakes.** A job a worker process starts or advances wakes that
  process's own lane in process once it is committed (a delayed job at its
  start time), so a step chain does not wait for idle polls; a start inside
  the caller's transaction leaves the wake to the caller after its commit
  (`OrchestratorJobs.nudgeWorkflow`). Jobs started by other processes are
  found by polling (every 1 to 2 s when idle). No NOTIFY is involved.
- **Internal cadences.** The file-upload reaper and session-storage
  maintenance Temporal Schedules become pg-boss cron schedules on UTC with the
  same ids and periods (singleton key = schedule id, so a still-running run
  skips the tick); the in-process maintenance cadences start jobs instead of
  workflows. When Postgres is primary, workers delete the two Temporal
  Schedules; when Temporal is primary again they are recreated and the crons
  removed.
- **Load.** Only control workers supervise and run cron (supervise every 30 s,
  maintenance every 5 min). The queue monitor runs with every supervise pass:
  pg-boss 12 expires a dead worker's jobs only in a monitor pass, so a longer
  monitor interval would leave them active that much past their expiry.
  Persisted queue statistics, warnings, reindexing, vacuum
  monitoring, the instance registry and pg-boss's own OpenTelemetry spans are
  off.
- **Starts.** `createOrchestratorWorkflowFacade` gives the start sites a
  Temporal-shaped `client.workflow` (start, signalWithStart, getHandle
  describe), so API and worker start code is shared between engines
  (`apps/worker/src/workflow-starts.ts`,
  `apps/api/src/orchestrator/workflow-starts.ts`).

### 2.4 User schedules

The owning backend and the scheduler bookkeeping live in a side table,
`scheduled_task_orchestration` (migration 1888), one row per task the
orchestrator has taken over; a task without a row is Temporal's. It is not
columns on `scheduled_tasks`: that table has many BEFORE UPDATE triggers and
change notifications, and the tick writes its row on every fire. The row
holds the schedule as last applied (spec, overlap policy, paused, like a
Temporal Schedule's copy; the tick never reads the live task row), Temporal's
scheduler state (LastProcessedTime as `processed_through`, UpdateTime as
`spec_updated_at`, the BUFFER_ONE entry, remaining actions), the last
started fire and an unfinished handover's state. It is workspace-scoped
(RLS), like the task.

Each row has a content-free companion in `scheduled_task_orchestration_claims`:
the task, account and workspace ids, the owner, `next_fire_at`, a tick's
short claim (`claim_until`) and whether a handover is unfinished. Every write
to a task's row writes its claims row in the same transaction. The claims
table is coordination state like the 1886 tables: control workers read it
for every tenant by design, so its policy admits every row to the runtime
role, and it carries ids and times only; the schedule and the task are read
inside the task's workspace scope. This needs no SECURITY DEFINER routine. A
release that does not know a definer refuses readiness when the runtime may
execute it, and provisioning grants EXECUTE on every private function, so a
new definer would break both a rolling deploy beside the previous release
and a rollback to it, or would have to wait a release for its grant (which
would leave Postgres-only installs unable to fire schedules in this one).

- **Calculator and state machine** (`packages/core/src/orchestrator`): a port
  of the Temporal server's spec and scheduler code, checked against a real
  Temporal server's answers (calendar with time zone and DST, interval with
  phase from `startAt`, `startAt`/`endAt`, run once, 24 h catch-up window,
  buffer of 1000, overlap SKIP / BUFFER_ONE / ALLOW_ALL, pause, update).
- **Tick** (`apps/worker/src/orchestrator/schedules`, control workers): claims
  due Postgres-owned claims rows across workspaces (`SKIP LOCKED` plus a
  lease, ids only), then per task, in its workspace scope, locks
  the row, re-checks it, runs one scheduler pass and enqueues each start as
  `scheduledTaskFireWorkflow` with Temporal's action workflow id
  (`<schedule id>-workflow-<UTC second>Z`, REJECT_DUPLICATE) in the same
  transaction. A fire's end calls `nudgeScheduledTaskFire` so a buffered
  start runs at the next tick (the worker that ran the fire ticks at once).
  The loop ticks every second as the correctness path, and sleeps less when
  a fire is due sooner: the claim statement also returns the time until the
  earliest Postgres-owned fire that is not due yet (same due index, no extra
  statement), so the tick wakes just after it. After a task's fires commit,
  the tick wakes this process's fire lane in process (no NOTIFY), so the fire
  job starts without waiting for the lane's idle poll; other workers keep
  polling. Claimed tasks advance four at a time, each in its own
  transaction. A row written by an API process (a schedule created moments
  before it is due) is seen at the next tick, within a second.
- **Sync** (`apps/api/src/orchestrator/scheduled-task-sync.ts`): same shape as
  the Temporal synchronizer, under the same per-schedule advisory lock. It
  processes what is due under the old applied schedule, then applies the
  update (or create) and drains the buffer, as a Temporal Schedule update
  does; delete and manual remove the row. Deleting a task tombstones it and
  settles its schedule cleanup claim through `deleteScheduledTaskSchedule`,
  which (with the claim's workspace, finding the task by its schedule id)
  also deletes the task's orchestration and claims rows under the writer
  lock: a paused task, a finished run-once task or one past its end has no
  next fire, so no tick would remove them, and both drain checks count
  them. With only the Temporal engine the
  factory returns the Temporal synchronizer itself. This replaces
  `temporal-schedule-sync.ts` and its outboxes on the Postgres path (the
  lifecycle and cleanup pumps keep calling the same client methods).
- **Handover sweep** (`scheduled-task-handover.ts`, API processes running the
  Postgres engine): lists tasks whose claims row names the other owner or an
  unfinished handover, and, in transitional mode with Postgres the primary,
  the scheduled tasks' Temporal Schedules (`scheduled-task-<task id>`; task,
  account and workspace ids from the schedule memo the API sets, or from the
  fire workflow's input), since a task Temporal owns has no row yet. Each
  task is then read and moved inside its workspace scope; a schedule whose
  ids do not match its task is skipped. Temporal lists schedules from its
  visibility store, so a just-created schedule can take a pass to appear.
  A listed row whose task is tombstoned, manual or gone is deleted (with
  its Temporal Schedule, when Temporal runs) rather than moved, so rows left
  by a deletion on an older replica do not hold the drain checks above 0.
  A Postgres-only install has no Temporal Schedules to list: its tasks get
  their rows from the sync, and an existing install moves its tasks through
  transitional mode (§3).
  When APIs of both primaries run at once (`OPENGENI_ORCHESTRATOR=postgres`
  on some APIs only, or during the flip, while Temporal-primary APIs of this
  release run the Postgres engine because the marker exists), the Postgres
  primary takes precedence. A running Postgres-primary sweep records
  `postgres_primary_seen_at` in the cutover marker at the start of each pass
  and every 30 s on its own timer (`POSTGRES_PRIMARY_HEARTBEAT_MS`), so a
  long pass never looks stopped. While that is under two minutes old
  (`POSTGRES_PRIMARY_PRECEDENCE_MS`), nothing moves a schedule from Postgres
  to Temporal: the rule is checked under the task's schedule writer lock
  before each such move starts (a move already started finishes). A
  Temporal-primary sweep then moves nothing and stops at the first move that
  yields, including one already running when a Postgres-primary API comes
  back; it logs once at info when it starts and stops deferring. A schedule
  edit or reconciliation on a Temporal-primary API applies the edit to the
  Postgres row instead of moving the schedule. Without this the two kinds of
  API would move schedules back and forth on each pass or edit.

## 3. Cutover and rollback

Ownership is recorded per session, per schedule and per job; the setting only
chooses the primary for new work.

**Procedure.** The cutover has three phases, each a complete rolling deploy:

1. **Drain on, Temporal primary.** Roll out `OPENGENI_ORCHESTRATOR_DRAIN=true`
   with `OPENGENI_ORCHESTRATOR=temporal` everywhere. Every process now runs
   the Postgres engine next to Temporal and fences Temporal session runs (the
   peek fence), but Temporal still takes all new work. Wait until no process
   of the previous release runs.
2. **Flip.** Roll out `OPENGENI_ORCHESTRATOR=postgres` with Temporal still
   reachable (`OPENGENI_ORCHESTRATOR_DRAIN=true` or `auto` with
   `OPENGENI_TEMPORAL_HOST` set). New work goes to Postgres, and the
   migration sweep moves Temporal-owned sessions over as their runs close.
3. **Remove Temporal** only when the drain check below is 0, then roll out
   without a Temporal host (`OPENGENI_ORCHESTRATOR_DRAIN=false` or `auto`
   with no host).

Phase 1 is what makes "Temporal and the coordinator never run one session at
once" hold during the flip: in phase 2, every process that can still run a
Temporal session workflow fences it. Skipping it leaves processes of a
release before this one (which do not know the marker) running Temporal
session workflows unfenced next to Postgres-primary processes until they are
gone. Processes of this release that started Temporal-only re-read the
marker every 30 s and start fencing (and draining) within 30 s of it
appearing, without a restart; any process that runs the Postgres engine, and
an API that is Postgres primary, writes the marker first. A Postgres-primary
control process logs a warning at startup when the marker shows the drain
phase never ran on this database (no Temporal-engine process was ever
recorded) and the install shows Temporal history: `OPENGENI_TEMPORAL_HOST`
is set, or a session or schedule is recorded as Temporal's. Without any of
these it logs at info that this is a Postgres-only install, where there is
nothing to drain. Temporal turn attempts are under row level security, so a
deployment whose only Temporal history is turn attempts (sessions that never
got an orchestrator row) and that removed its Temporal host before the
first Postgres start is not detected. Unfenced signalling by older processes
cannot be detected otherwise.

`OPENGENI_ORCHESTRATOR=postgres` on the API alone is a misconfiguration
that Opengeni recovers from once the workers pick up the marker; until then
the work waits. The API writes the marker before routing anything; workers
of this release that run with the default `DRAIN=auto` start their Postgres
engine in place within 30 s (session loops, turns, job lanes and the
schedule tick), so the sessions, jobs and schedule fires the API routed to
Postgres meanwhile run late, not never. Workers with `DRAIN=false`, or of a
release before this one, never pick it up; then:

- while due sessions wait with no coordinator alive, the API logs an error
  (§2.2a, coordinator liveness);
- while Postgres-owned schedule fires are more than 5 minutes past due with
  no tick holding them, or pg-boss jobs have waited more than 5 minutes to
  start, the API's liveness check and every control worker running the
  Postgres engine set `opengeni_orchestrator_postgres_overdue_work{kind=
  "schedules"|"jobs"}` and log an error with the counts and the oldest delay.
  This is not a readiness failure: every replica would fail together, and
  restarting them does not make the work run.

`OPENGENI_ORCHESTRATOR_DRAIN=false` with Temporal primary while Postgres
still owns work logs an error and fails worker readiness (§1).

**Drain check.** Remove Temporal only when all of these are 0:

- `opengeni_orchestrator_temporal_owned_sessions{state="running"}`: running
  Temporal session workflows on the control queue (a Temporal visibility
  count), emitted every 30 s by control processes that run both engines;
- `...{state="start_owed"}` and `...{state="handover_pending"}`:
  Temporal-owned rows still owed a Temporal start after a rollback flip, or
  asked to hand over (`orchestratorTemporalDrainCounts`);
- `opengeni_orchestrator_temporal_owned_work{kind}`: `schedules`
  (`scheduled-task-*` Temporal Schedules, from Temporal's schedule list),
  `schedule_rows` (scheduled tasks recorded as Temporal's or mid-handover in
  `scheduled_task_orchestration_claims`) and `workflows` (running Temporal
  workflows of any type: session loops, scheduled runs and background jobs);
- live Temporal turn attempts, as an operator query (the table is under row
  level security, so run it with the migration or an admin role):
  `select count(*) from session_turn_attempts where state in ('claimed',
  'running') and temporal_workflow_run_id not like 'pg:%'`. The SQL in
  docs/deployment.md (step 4 of the cutover) also counts scheduled tasks with
  no orchestration row, which are Temporal's.

Temporal configured but unreachable is not the same as Temporal absent. With
`OPENGENI_TEMPORAL_HOST` set (and `DRAIN=auto` or `true`), a process still
runs both engines: wakes for Temporal-owned sessions go to Temporal and fail
while it is unreachable (the wake outbox retries them), and nothing is taken
over. Without a host the process is Postgres-only: a wake for a
Temporal-owned session takes it over at once. Remove the host only after the
drain check is 0; then no Temporal loop or turn can still be open.

A Postgres-only process cannot ask Temporal whether a Temporal turn attempt
still runs. It answers "pending" for such an attempt (so the attempt is never
redispatched) until no process running the Temporal engine was seen for
longer than a Temporal turn can outlive its worker (the 2-minute heartbeat
timeout or the turn worker's shutdown deadline, whichever is longer, plus a
minute); with no record at all, until an hour after the Postgres engine first
started. It logs a warning (at most once a minute) while it holds an attempt
pending this way.

- **Sessions.** A wake for a session owned by the non-primary backend is
  delivered to that backend while its loop is live. Once that loop has closed
  (Temporal: signal without start returns not-found; Postgres: no lease, no
  unprocessed dispatch and no turn still running after a TRY_CANCEL), the
  owner flips to the primary in one compare-and-set and the wake starts the
  primary's loop. A migration sweep (every 30 s, per task queue) moves
  idle-but-waiting loops: it records a handover request and sends the old loop
  an interruption wake, so its next peek sees the fence and closes it.
  - A Temporal run denied by a handover request moves the session to Postgres
    in the same statement and makes it due, so a wake delivered to that
    closing run is never dropped. A Temporal run denied on a Postgres-owned
    session wakes the Postgres loop for the same reason.
  - The primary withdraws a stale handover request on a session its own
    engine owns (mixed primaries during a rolling deploy), so sessions do not
    close their loop on every wake.
  - A flip to Postgres fails if a Temporal run peeked after the not-found
    check (`temporal_seen_at`); a Temporal run started after a flip is ended
    by its peek fence. Given the procedure above (every process that can run
    a Temporal session workflow fences it), Temporal and the coordinator
    never run one session's turn at once (cutover suite, including a
    randomized mixed-primary run).
  - A rollback flip to Temporal waits while a recorded post-turn hold
    (`hold_until`) still runs, and the Temporal peek fence's pass-on wake
    keeps such a hold instead of ending it early.
- **Jobs.** New jobs go to the primary; the other engine keeps running until
  its in-flight work finishes. Workers run the pg-boss lanes whenever the
  Postgres engine is active (primary or draining) and the Temporal worker
  whenever Temporal is. A non-primary Postgres engine gets no new starts and
  no crons but keeps running its queued jobs and their next steps, so a
  workflow never splits across engines. On shutdown the lanes stop fetching
  and in-flight steps finish within the grace period
  (`PostgresJobsRuntime.close`).
- **Schedules.** Each task is handed over individually by the API (which owns
  every Temporal Schedule write), from its sync and from a handover sweep.
  Every step is its own transaction under the task's schedule writer lock,
  records its progress in the row and is safe to repeat.
  Temporal to Postgres: describe the schedule; while a SKIP or BUFFER_ONE
  action runs, defer; record the pause intent with N0, the first upcoming
  action time, then pause; describe again and, once paused with nothing
  running, set `processed_through` = W = max(N0 − 1 s, the latest action's
  nominal time), restore a BUFFER_ONE start the pause dropped, flip the owner
  and delete the schedule. Times up to W were Temporal's to take, times after
  W are the Postgres side's.
  Postgres to Temporal: process due fires up to T1 = now; while a fire runs
  (not ALLOW_ALL), defer; flip the owner with T1 recorded, create the
  schedule (it processes times after its creation C) and backfill (T1, C].
  Both backends start a nominal time under the same workflow id, which the
  fire uses as its run's producer key, so a time that still reaches both
  (for example through a replica that does not route yet) yields one run.
- **Rollback** flips `OPENGENI_ORCHESTRATOR` back; the cutover marker keeps the
  Postgres engine draining what it owns (`auto`), so every Temporal-primary
  process of a release that knows the marker fences and drains. Do not use
  `DRAIN=false` until Postgres owns no open work (§1). User schedules move
  back to Temporal once no Postgres-primary API has run a handover pass for
  two minutes (§2.4, handover sweep); until then the Temporal-primary APIs'
  sweeps defer, their schedule edits apply to the Postgres rows, and the
  schedules keep firing from Postgres.

**Postgres-owned drain check.** The mirror of the drain check above, for
leaving the Postgres engine: `opengeni_orchestrator_postgres_owned_work{kind}`,
emitted every 30 s by every control worker that runs the Postgres engine
(and by `DRAIN=false` processes), counts `sessions` (leased or with a
timer), `dispatches` (turns whose outcome no loop processed), `schedules`
(scheduled tasks the Postgres engine owns or is handing over) and `jobs`
(pg-boss jobs created, retrying or active). The same counts as SQL, run in
the data schema (the jobs schema is `opengeni_jobs` for `public`, otherwise
`<schema>_jobs`):

```sql
select
  (select count(*) from orchestrator_sessions
    where backend = 'postgres' and (lease_owner is not null or next_wake_at is not null)) as sessions,
  (select count(*) from orchestrator_turn_dispatches where outcome_processed_at is null) as dispatches,
  (select count(*) from scheduled_task_orchestration_claims
    where backend = 'postgres' or handover_pending) as schedules,
  (select count(*) from opengeni_jobs.job where state in ('created', 'retry', 'active')) as jobs;
```

**Image rollback below this release.** A release before the Postgres engine
runs nothing Postgres owns. Before rolling the image back below this release
after phase 2, roll out `OPENGENI_ORCHESTRATOR=temporal` with
`OPENGENI_ORCHESTRATOR_DRAIN=auto` (and Temporal reachable) and wait until
every kind of the Postgres-owned drain check reads 0; then roll the image
back. The older release's `db:provision-roles` revokes the runtime role's
grants on the five tables it does not know (`orchestrator_sessions`,
`orchestrator_turn_dispatches`, `orchestrator_cutover_marker`,
`scheduled_task_orchestration` and its claims table). Rolling forward again,
this release's processes answer 503 on readiness until this release's
`db:provision-roles` runs again, which re-grants them; run it with the
migrations, as in every deploy.

## 4. Code map

| Area | Location |
| --- | --- |
| Settings | `packages/config` (`orchestrator`, `orchestratorDrain`, `resolveOrchestratorEngines`) |
| Activity Context shim | `apps/worker/src/orchestrator/activity-context.ts` |
| Job engine (pg-boss) | `packages/db/src/orchestrator-jobs.ts`, `apps/worker/src/orchestrator/jobs/`, migration 1887 |
| Worker and API job starts | `apps/worker/src/workflow-starts.ts`, `apps/api/src/orchestrator/workflow-starts.ts`, `apps/api/src/orchestrator/workflow-client.ts` |
| User schedules | `packages/core/src/orchestrator/schedule-*.ts`, `scheduled-task-fires.ts`, `packages/db/src/orchestrator-schedules.ts`, `apps/worker/src/orchestrator/schedules/` (tick), `apps/api/src/orchestrator/scheduled-task-*.ts` (sync, handover, Temporal port), migration 1888 |
| Coordinator, dispatch, pickup, sweeper | `apps/worker/src/orchestrator/` |
| Orchestrator SQL | `packages/db/src/orchestrator*.ts`, migrations 1886+ |
| API workflow client | `apps/api/src/orchestrator/` (composed in `apps/api/src/index.ts`) |
| Deployment | Helm `orchestrator.*` values, compose, `bun run dev` |

Release note: migrations 1886 to 1888 add tables and the pg-boss schema
only, and no SECURITY DEFINER routine, so the previous release runs beside
this one on the same database and a rollback to it passes its readiness
check after its own provisioning. A freshly migrated database runs
`OPENGENI_ORCHESTRATOR=postgres`, user schedules included, with no manual
grant.

Job payloads carry workflow inputs only: ids, small enums and timestamps
(for example a recording's visibility and bundle hash, a sandbox sweep's
drain plan), the same arguments the Temporal workflows receive today;
account deletion carries its existing per-request worker ticket, as it does
on Temporal. Finished jobs are deleted 7 days after they finish
(`deleteAfterSeconds` 604800 on every queue, run by the control workers'
pg-boss maintenance every 5 minutes); queued jobs expire after 30 days;
pg-boss 12 keeps no archive table.

## 5. Latency signals

Message-to-turn-start latency per stage on both engines. Postgres-only
stages are recorded as `opengeni_orchestrator_stage_seconds{backend="postgres",
stage}` (a histogram with a bounded `stage` label).

| Stage | Temporal | Postgres |
| --- | --- | --- |
| 1. API accepts the message | existing HTTP and admission metrics | same |
| 2. Wake reaches the session loop | workflow-task schedule-to-start (SDK metrics) | `stage="wake_to_loop"` (last signal to loop observation) |
| 3. Loop picks up the work | as stage 2 (the workflow task runs the peek) | as stage 2 |
| 4. Turn dispatched | activity scheduled (SDK) | `stage="loop_to_dispatch"` |
| 5. Turn worker starts | activity schedule-to-start (SDK) | `stage="dispatch_to_start"` |
| Timer lateness | not exposed | `stage="timer_lateness"` (wake time minus due time) |
| Cancel to stop | not exposed | `stage="cancel_to_stop"` (cancel request to turn settled) |
| Lease takeover | not exposed | `stage="takeover"` (what made the session due to the takeover claim) |
| Turn settled to loop | workflow-task schedule-to-start (SDK metrics) | `stage="settle_to_loop"` (a turn settled while its loop was parked, to the claim that processes it) |

The end-to-end figure comparable on both engines is the "queue" segment of
the existing turn timing profile, which both engines record unchanged.

A session woken by its own turn settling after a park records neither
`wake_to_loop` nor `timer_lateness` (it is not a signal or a loop timer) but
`settle_to_loop` (turn settled to the claim that processes its outcome); a
Pause or Steer that woke a parked session records `wake_to_loop`. A claim
that took over an expired lease records `takeover` instead: its latency is
dominated by the lease expiry, not by wake delivery.

Measured on PostgreSQL 17 (dev VM; 500 active sessions with turns of
0.5–4 s and the next message 0.1–0.5 s after each reply; three processes each
running a control and a turn worker; steady state after the first round):

| Per turn | Value |
| --- | --- |
| Statements | 16.7 (session claims 2.4, turn pickups 1.9, hint statements 1.8) |
| WAL | 6.4 KB |
| Shared blocks | 174 |
| `Lock:object` waits | none sampled |
| `wake_to_loop` p50 / p95 / p99 | 4.6 / 9.0 / 12.7 ms |
| `dispatch_to_start` p50 / p95 / p99 | 5.1 / 11.0 / 13.7 ms |
| `settle_to_loop` p50 / p95 / p99 | 4.9 / 10.5 / 15.0 ms |

Without the hint delay (both bounds 0) the same run took 3.6 claims and 2.7
pickups per turn (18.7 statements) with `wake_to_loop` p99 36 ms. A burst of
500 queued turns is picked up in 17 statements (64 ms) at a fixed batch of 32;
a turn runner with 500 free slots, whose batch grows from 1 to 32, starts all
500 in about 100 ms. NOTIFY inside the
state change: a counter update alone ran at about 7,400 commits/s, the same
update with `pg_notify` in its transaction at about 460 commits/s flat from 8
to 32 clients, and the update followed by a separate post-commit hint
statement at about 7,900 commits/s.

Saturation and liveness of the Postgres session engine:
`opengeni_orchestrator_due_sessions`, `opengeni_orchestrator_oldest_due_seconds`,
`opengeni_orchestrator_active_loops` and `opengeni_orchestrator_parked_sessions`
(control workers, per control queue, every 15 s),
`opengeni_orchestrator_listen_connected`, `opengeni_orchestrator_purge_backlog`,
the counter `opengeni_orchestrator_events_total{event}` (`lost_dispatch`,
`purged_dispatch`, `takeover`, `claim_error`,
`renew_error`, `turn_renew_error`, `sweep_error`, `read_error`,
`session_failed`) and
`opengeni_orchestrator_coordinator_seen_seconds` (API), the hint counters
`opengeni_orchestrator_hint_statements_total{outcome}` and
`opengeni_orchestrator_hints_total`, and the Postgres-owned drain gauges
`opengeni_orchestrator_postgres_owned_work{kind}` and
`opengeni_orchestrator_postgres_overdue_work{kind}`. The Grafana board
`deploy/observability/dashboards/postgres-orchestrator.json` shows them.

Readiness: with the Postgres engine running, the API's and worker's
`/readyz` report it as `orchestrator`, and `temporal` only when the process
uses Temporal (Postgres-only processes have no `temporal` entry). Without the
Postgres engine the output is unchanged (`db`, `nats`, `temporal`).
A control worker is unready while its process-wide paths fail (claims, lease
renewals, sweeps, the wake outbox) within the last lease interval; one
session's failed run or loop is logged and counted as `session_failed` and
does not affect readiness.
