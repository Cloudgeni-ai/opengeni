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

`resolveOrchestratorEngines()` (packages/config) decides what one process runs:

- `primary` is the backend that receives work with no recorded owner and is the
  migration target.
- `postgres` primary: the Temporal engine also runs (drain) when
  `OPENGENI_ORCHESTRATOR_DRAIN=true`, or `auto` and `OPENGENI_TEMPORAL_HOST` is set.
  A Postgres-only install sets no Temporal host and never connects to Temporal.
- `temporal` primary: the Postgres engine also runs when `DRAIN=true`, or `auto`
  and the durable cutover marker exists (the Postgres engine was used on this
  database before). This makes rollback a single setting flip.
- With only the Temporal engine, every code path is the pre-orchestrator one
  (no ownership reads, no new pollers, no pg-boss).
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
  every ~10 s, 30 s TTL), signal counters (`wake_seq`, `interruption_seq`,
  `approval_seq`, `capacity_seq`), durable pending quiescence proofs,
  `next_wake_at` (durable timer) and `hold_until`.
- **Signals.** `userMessage`/`queueChanged` bump `wake_seq`, `sessionControl`
  bumps `interruption_seq`, `approvalDecision` bumps `approval_seq`,
  `codexCapacityChanged` bumps `capacity_seq`, `sessionAttemptQuiesced`
  appends its proof. Each also sets `next_wake_at = now()` (signal-with-start)
  and sends `NOTIFY opengeni_orchestrator_wake`. The loop's `condition()` reads
  counters from the row (NOTIFY only shortens the wait; a periodic re-read is
  the safety net), so a lost NOTIFY can delay but never lose a wake.
- **Claiming.** Control workers claim due rows (`backend='postgres'`, lease
  free or expired, `next_wake_at <= now()`) with `FOR UPDATE SKIP LOCKED`,
  bumping `epoch`. A per-process cap bounds concurrent loops.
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
  existing close path.

### 2.2 Turn dispatch (replaces the `<queue>-turns` activity)

- `orchestrator_turn_dispatches`: one row per `runAgentTurn` call (id =
  activity id, unique `attempt_id`), queued → running → completed / failed /
  cancelled / lost, with input, serialized result or failure, worker lease and
  heartbeat details, `cancel_requested_at`, and `outcome_processed_at`.
- Turn workers pick up rows with `SKIP LOCKED` (NOTIFY for latency, a short
  poll as backstop), only when the ported `MemoryAwareTurnSlotSupplier`
  admits another turn. The activity runs inside a Temporal-shaped activity
  Context (`apps/worker/src/orchestrator/activity-context.ts`): its heartbeat
  renews the lease (~10 s cadence, 30 s TTL), and cancellation uses the SDK's
  `CancelledFailure` reasons.
- Cross-machine cancellation (TRY_CANCEL semantics): the coordinator sets
  `cancel_requested_at` and sends `NOTIFY opengeni_orchestrator_cancel`; the
  owning worker aborts the turn's AbortSignal at once and also sees the flag on
  its next lease renewal.
- A sweeper marks rows whose lease expired `lost` and wakes the session. The
  coordinator turns `lost` into the same `ActivityFailure(TimeoutFailure
  HEARTBEAT)` the workflow handles today, so `recoverDispatch` runs unchanged.
- Outcome processing is resumable: a coordinator that restarts while a
  dispatch is in flight or terminal-but-unprocessed re-attaches to it instead of
  dispatching again.
- Attempt rows keep `workflow_id`/`workflow_run_id`/`activity_id`; Postgres
  runs use a `pg:`-prefixed run id, and `inspectSessionAttemptActivity` answers
  from the dispatch row for those.
- The backlog metric (`turn-task-queue-reader.ts`) becomes a SQL count of
  queued dispatches with the same metric names.

### 2.2a Session engine: implementation notes

These refine §2.1–§2.2 as built (worker W1):

- **Marker.** `orchestrator_cutover_marker` is a singleton row written when a
  process starts the Postgres engine; `resolveOrchestratorEngines` reads it
  once at startup (`postgresDrainNeedsMarker`), never per request.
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
  `session_workflow_wake_outbox` itself (`NOTIFY
  opengeni_orchestrator_wake_outbox` plus a poll). With the Postgres engine
  as the primary, control workers remove the internal Temporal Schedules and
  run the same crons and cadences on pg-boss (§2.3); the API's and worker's
  non-session `start*` methods start pg-boss jobs.
- **Backlog metric.** In Postgres mode the backlog and oldest-age gauges come
  from one indexed count; add and dispatch rates are not tracked and read 0.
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

- **Engine.** pg-boss 12.41.0 (schema version 48), in-process. Migration 1874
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
- **Internal cadences.** The file-upload reaper and session-storage
  maintenance Temporal Schedules become pg-boss cron schedules on UTC with the
  same ids and periods (singleton key = schedule id, so a still-running run
  skips the tick); the in-process maintenance cadences start jobs instead of
  workflows. When Postgres is primary, workers delete the two Temporal
  Schedules; when Temporal is primary again they are recreated and the crons
  removed.
- **Load.** Only control workers supervise and run cron (supervise every 30 s,
  maintenance every 5 min); queue statistics, warnings, reindexing, vacuum
  monitoring and the instance registry are off.
- **Starts.** `createOrchestratorWorkflowFacade` gives the start sites a
  Temporal-shaped `client.workflow` (start, signalWithStart, getHandle
  describe), so API and worker start code is shared between engines
  (`apps/worker/src/workflow-starts.ts`,
  `apps/api/src/orchestrator/workflow-starts.ts`).

### 2.4 User schedules

The owning backend and the scheduler bookkeeping live in a side table,
`scheduled_task_orchestration` (migration 1875), one row per task the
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
table is coordination state like the 1873 tables: control workers read it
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
  start runs at the next tick.
- **Sync** (`apps/api/src/orchestrator/scheduled-task-sync.ts`): same shape as
  the Temporal synchronizer, under the same per-schedule advisory lock. It
  processes what is due under the old applied schedule, then applies the
  update (or create) and drains the buffer, as a Temporal Schedule update
  does; delete and manual remove the row. With only the Temporal engine the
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
  A Postgres-only install has no Temporal Schedules to list: its tasks get
  their rows from the sync, and an existing install moves its tasks through
  transitional mode (§3).

## 3. Cutover and rollback

Ownership is recorded per session, per schedule and per job; the setting only
chooses the primary for new work.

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
    by its peek fence. Temporal and the coordinator never run one session's
    turn at once (cutover suite, including a randomized mixed-primary run).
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
  Postgres engine draining what it owns.

## 4. Code map

| Area | Location |
| --- | --- |
| Settings | `packages/config` (`orchestrator`, `orchestratorDrain`, `resolveOrchestratorEngines`) |
| Activity Context shim | `apps/worker/src/orchestrator/activity-context.ts` |
| Job engine (pg-boss) | `packages/db/src/orchestrator-jobs.ts`, `apps/worker/src/orchestrator/jobs/`, migration 1874 |
| Worker and API job starts | `apps/worker/src/workflow-starts.ts`, `apps/api/src/orchestrator/workflow-starts.ts`, `apps/api/src/orchestrator/workflow-client.ts` |
| User schedules | `packages/core/src/orchestrator/schedule-*.ts`, `scheduled-task-fires.ts`, `packages/db/src/orchestrator-schedules.ts`, `apps/worker/src/orchestrator/schedules/` (tick), `apps/api/src/orchestrator/scheduled-task-*.ts` (sync, handover, Temporal port), migration 1875 |
| Coordinator, dispatch, pickup, sweeper | `apps/worker/src/orchestrator/` |
| Orchestrator SQL | `packages/db/src/orchestrator*.ts`, migrations 1873+ |
| API workflow client | `apps/api/src/orchestrator/` (composed in `apps/api/src/index.ts`) |
| Deployment | Helm `orchestrator.*` values, compose, `bun run dev` |

Release note: migrations 1873 to 1875 add tables and the pg-boss schema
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

The end-to-end figure comparable on both engines is the "queue" segment of
the existing turn timing profile, which both engines record unchanged.
