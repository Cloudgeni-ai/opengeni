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
  delivery, idle reaper and similar) run only when the Temporal engine runs.
  The coordinator pumps `session_workflow_wake_outbox` itself
  (`NOTIFY opengeni_orchestrator_wake_outbox` plus a poll). The remaining
  cadences move to pg-boss (§2.3, W2); until then, Postgres-only mode skips
  them and the API's `start*` methods for non-session workflows throw an error
  that names the missing engine.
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
  its in-flight work finishes.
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
| Coordinator, dispatch, pickup, sweeper | `apps/worker/src/orchestrator/` |
| Orchestrator SQL | `packages/db/src/orchestrator*.ts`, migrations 1873+ |
| API workflow client | `apps/api/src/orchestrator/` (composed in `apps/api/src/index.ts`) |
| Deployment | Helm `orchestrator.*` values, compose, `bun run dev` |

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
