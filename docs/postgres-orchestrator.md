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

`scheduled_tasks` gains the owning backend and `next_fire_at`. A tick claims
due tasks with `SKIP LOCKED`, fires each nominal time once (producer key per
task and nominal time, in the same format Temporal Schedules use so a
boundary fire is deduplicated across backends) and computes the next time.
Semantics match the Temporal Schedule spec used today: calendar with time
zone (DST included), interval with phase from `startAt` and `startAt`/`endAt`,
run once, 24 h catch-up window, overlap SKIP / BUFFER_ONE / ALLOW_ALL, pause.
This replaces `temporal-schedule-sync.ts` and its outboxes on the Postgres path.

## 3. Cutover and rollback

Ownership is recorded per session, per schedule and per job; the setting only
chooses the primary for new work.

- **Sessions.** A wake for a session owned by the non-primary backend is
  delivered to that backend while its loop is live. Once that loop has closed
  (Temporal: signal without start returns not-found; Postgres: no lease), the
  owner flips to the primary in one compare-and-set and the wake starts the
  primary's loop. A migration sweep moves idle-but-waiting loops: it flips the
  owner when no attempt is live and sends the old loop an interruption wake,
  so its next peek sees the fence and closes it.
- **Jobs.** New jobs go to the primary; the other engine keeps running until
  its in-flight work finishes. Workers run the pg-boss lanes whenever the
  Postgres engine is active (primary or draining) and the Temporal worker
  whenever Temporal is. A non-primary Postgres engine gets no new starts and
  no crons but keeps running its queued jobs and their next steps, so a
  workflow never splits across engines. On shutdown the lanes stop fetching
  and in-flight steps finish within the grace period
  (`PostgresJobsRuntime.close`).
- **Schedules.** Each task is handed over individually: pause the Temporal
  schedule, read its last and next action times, move `next_fire_at` there,
  flip the owner, delete the Temporal schedule. The shared producer key makes a
  boundary fire idempotent.
- **Rollback** flips `OPENGENI_ORCHESTRATOR` back; the cutover marker keeps the
  Postgres engine draining what it owns.

## 4. Code map

| Area | Location |
| --- | --- |
| Settings | `packages/config` (`orchestrator`, `orchestratorDrain`, `resolveOrchestratorEngines`) |
| Activity Context shim | `apps/worker/src/orchestrator/activity-context.ts` |
| Job engine (pg-boss) | `packages/db/src/orchestrator-jobs.ts`, `apps/worker/src/orchestrator/jobs/`, migration 1874 |
| Worker and API job starts | `apps/worker/src/workflow-starts.ts`, `apps/api/src/orchestrator/workflow-starts.ts`, `apps/api/src/orchestrator/workflow-client.ts` |
| Coordinator, dispatch, pickup, sweeper | `apps/worker/src/orchestrator/` |
| Orchestrator SQL | `packages/db/src/orchestrator*.ts`, migrations 1873+ |
| API workflow client | `apps/api/src/orchestrator/` (composed in `apps/api/src/index.ts`) |
| Deployment | Helm `orchestrator.*` values, compose, `bun run dev` |
