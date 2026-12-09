# Postgres-native orchestrator

Status: **Temporal remains the default.** The Postgres engine runs only with
`OPENGENI_ORCHESTRATOR=postgres`, during a drain (§3), or for workspaces
listed in §3.1; with the default settings and an empty list, no new code
path runs beyond one cheap check per process every 30 s.

PostgreSQL is already Opengeni's durable truth (architecture.md §3.1–3.2):
sessions, turns, attempts, queues, wake revisions, capacity waiters,
approvals and goal obligations live there, and Temporal signals are only wake
hints. The Postgres engine keeps every activity function and every attempt
and dispatch fence, and replaces only the coordination layer: who runs a
session's loop, where a turn runs, how background workflows and user
schedules are started.

The engine is the package `@opengeni/orchestrator` (`packages/orchestrator`,
§4). The worker and the API only define workflows on top of it. This guide is
for reviewers and operators: §2 is the design and its invariants, §3 the
switch between engines, §4 the interface, §5 operations, §6 why the session
side is our own engine and where DBOS Transact fits.

## 1. Settings and engines

| Setting | Values | Default |
| --- | --- | --- |
| `OPENGENI_ORCHESTRATOR` | `temporal`, `postgres` | `temporal` |
| `OPENGENI_ORCHESTRATOR_DRAIN` | `auto`, `true`, `false` | `auto` |
| `OPENGENI_ORCHESTRATOR_TURN_LEASE_MS` | 15000–600000 | 60000 |
| `OPENGENI_ORCHESTRATOR_MAX_SESSION_LOOPS` | 1–10000 | 512 |
| `OPENGENI_ORCHESTRATOR_CONTROL_POOL_MAX` | 1–100 | 10 |
| `OPENGENI_ORCHESTRATOR_TURN_POOL_MAX` | 1–100 | 3 |

`resolveOrchestratorEngines()` (packages/config) decides what one process
runs. `primary` receives work with no recorded owner and is the migration
target.

- **Postgres primary.** The Temporal engine also runs (drain) with
  `DRAIN=true`, or `auto` and `OPENGENI_TEMPORAL_HOST` set. A Postgres-only
  install sets no Temporal host and never connects to Temporal.
- **Temporal primary.** The Postgres engine also runs with `DRAIN=true`, or
  `auto` and the durable cutover marker exists (Postgres was used on this
  database before), so rollback is one setting flip.
- **Default (`temporal`, `auto`).** A process runs one statement at startup
  and every 30 s: does `orchestrator_cutover_marker` (a singleton row)
  exist, and is any workspace listed in `orchestrator_workspace_engines`
  (§3.1)? The same statement records the process in
  `orchestrator_processes` (one row per process, removed on shutdown). Until
  one of them is true nothing else is new: no ownership
  reads, pollers, LISTEN connection, DBOS or extra Temporal connection. A
  missing table reads as "no". When the marker appears (for example an
  API with `OPENGENI_ORCHESTRATOR=postgres` wrote it), the process starts the
  Postgres engine in place for good: the Temporal peek fence, ownership
  routing of signals, the coordinator or turn runner, the DBOS job lanes and
  the schedule tick. A listed workspace starts the same engine without
  writing the marker, and the process stops it again once the list is empty
  and Postgres owns nothing (§3.1). A failed start is retried at the next
  check, and a failed check is logged with its cause (one expected SQLSTATE
  42501 right after migration 1895, before role provisioning grants the
  table). Without grants on the process registry or the workspace list
  (42501), the check reads the rest with a warning; an unreadable marker
  always fails the check, since a process must never settle on Temporal only
  while a marker may exist.
- **`DRAIN=false` with Temporal primary** never runs the Postgres engine. It
  checks every 30 s whether Postgres still owns open work (the Postgres-owned
  drain check, §3); while it does it logs an error and a worker fails
  readiness, because that work would stall.
- With both engines running ("transitional"), work is routed by recorded
  ownership.

## 2. Design

### 2.0 Invariants and fencing

These are the properties reviewers should check; each has tests in the
suites listed in §5.

1. **One loop per session.** `orchestrator_sessions` holds a fencing `epoch`
   and a lease (`lease_owner`, `lease_expires_at`). Every claim bumps the
   epoch; every write a loop makes (dispatch insert, outcome processed,
   cancel, park, release, close) is a compare-and-set on owner and epoch.
   A loop stops before its local lease deadline, which moves only on a
   renewal the database confirmed and runs on the monotonic clock
   (`performance.now()`, so a wall clock step does not move it), so it is
   gone before anyone can take the lease over.
2. **One run per turn.** `orchestrator_turn_dispatches` has one row per
   turn (unique `attempt_id`). A turn worker holds a lease on the row; only
   the holder can complete it, and a row whose lease expired is declared
   `lost` by a sweeper, never re-run. The coordinator turns `lost` into the
   same heartbeat-timeout failure Temporal produces, so recovery is the
   existing `recoverDispatch`. The existing attempt fences in
   `session_turn_attempts` still apply on top.
3. **No lost wake.** Signals bump counters on the session row and set
   `next_wake_at`; NOTIFY is only a hint. Every wait re-reads the counters
   on a poll, and every park or close is a compare-and-set on the counters,
   so a signal that lands during a park or close keeps the loop running.
4. **Never both engines on one session.** The owner (`backend`) flips in one
   compare-and-set, only when the old engine's loop is closed (§3). A
   Temporal run that peeks a Postgres-owned session is ended by the peek
   fence.
5. **Outage safety.** Expiry is declared only by a process whose database
   access has been healthy for a full lease, so after an outage or failover
   every owner gets a full lease to renew first.
6. **No NOTIFY in a state change.** A transaction that notifies serializes
   on a database-wide lock at commit (measured: 460 commits/s against 7,400
   without it). Hints go out after commit from a per-process sender.

**Session state machine** (one row in `orchestrator_sessions`):

| State | Row | Leaves by |
| --- | --- | --- |
| idle | no lease, `next_wake_at` null | a signal (sets `next_wake_at = now()`) |
| due | no lease, `next_wake_at <= now()` | a claim (epoch + 1, lease taken) |
| running | lease held | park, close, failure or lease expiry |
| parked on a timer | no lease, `next_wake_at` = deadline | the deadline or a signal |
| parked on a turn | no lease, `next_wake_at` = safety net | the turn settling or a signal |
| parked until a signal | no lease, `next_wake_at = 'infinity'` | a signal |
| expired | lease past `lease_expires_at` | a takeover claim (epoch + 1) |

**Turn state machine** (one row in `orchestrator_turn_dispatches`):
queued → running → completed, failed, cancelled or lost; then
`outcome_processed_at` is set by the loop that consumed the outcome, and the
row is deleted three hours later.

### 2.1 Session coordinator

One loop per session, run by control workers. The loop is
`runSessionLoop` (`apps/worker/src/orchestrator/session-loop.ts`), a port of
the Temporal `sessionWorkflow` taking the post-patch branch of every
`patched()` gate; the coordinator gives it a `SessionLoopHost` (§4). The
Temporal workflow file is unchanged in behaviour.

- **Lease.** 30 s TTL, renewed in one batch statement every 10 s (retried
  every second after a failure). The batch skips rows another transaction
  holds (`SKIP LOCKED`) instead of waiting on them; a skipped row keeps its
  old lease and local deadline and is retried a second later.
- **Signals.** `userMessage` and `queueChanged` bump `wake_seq`,
  `sessionControl` bumps `interruption_seq`, `approvalDecision`
  `approval_seq`, `codexCapacityChanged` `capacity_seq`, and
  `sessionAttemptQuiesced` appends a durable proof. Each also sets
  `next_wake_at = now()` (signal-with-start). A signal without start reaches
  only an open loop, as a Temporal signal fails on a closed workflow.
- **Hints.** Signal and dispatch changes commit plain; their hints (session
  id, queue, whether a loop holds it; dispatch id and state) are queued in a
  per-process sender that sends everything queued in a 3 ms window as one
  autocommit `select pg_notify(...)`. Every control worker hears every wake
  hint and every turn worker every queued-turn hint; each acts after a
  random delay of up to 8 ms (control workers add up to 8 ms in proportion
  to their loop load), so one process usually takes the work. A
  coordinator ignores a hint for a session another loop holds, and turn
  workers ignore queued-turn hints while they have no free slot.
- **Claiming.** Due rows (`backend='postgres'`, no lease,
  `next_wake_at <= now()`) are claimed with `FOR UPDATE SKIP LOCKED` from a
  partial index that holds no leased row. Expired leases are taken over by a
  separate scan, only on the 1 s poll or after a LISTEN reconnect, at most
  once per sweep interval and only by a process healthy for a full lease. A
  process runs at most `OPENGENI_ORCHESTRATOR_MAX_SESSION_LOOPS` loops and
  never two loops of one session.
- **Parking.** A wait longer than 60 s whose deadline is durable releases
  the lease with `next_wake_at = deadline`; the next claim restarts the loop
  and its peek re-derives the same wait. Each claim statement also returns
  the earliest unleased `next_wake_at` of its queue within the next two
  polls (from the same due index), and the coordinator keeps one local timer
  that claims again at that moment (a process that parks a loop arms it
  itself), so a durable timer fires within tens of milliseconds instead of
  at the next 1 s poll. Wake claims of one process are at least 50 ms apart
  plus a per-process jitter of up to 25 ms, and the gap doubles (up to
  400 ms) while they find nothing, so timers falling due close together share
  claims: 300 timers 10 ms apart across three control processes cost about
  0.45 claims a timer, against 4 when every process claimed at every
  deadline. A loop that ends claims again only when a claim was skipped for
  lack of a free slot. A loop that only waits for its
  running turn parks after 2 s with a safety-net timer (heartbeat timeout
  plus three turn leases, 5 minutes by default): the turn's settlement bumps
  `dispatch_settled_seq` and makes the session due. The next claim
  re-attaches to the turn with the baseline counters stored in its dispatch
  row, so a Pause or Steer that arrived while parked still cancels the turn.
  The loop cap therefore bounds sessions being decided, not running turns.
- **Runs.** continueAsNew has no equivalent and is not needed. Every claim
  starts a new `pg:` run id. A `TemporalFailure` escaping the loop closes
  the run as failed; the next signal starts a fresh run.
- **Ownership fence.** With both engines running, `peekSessionWork` answers
  `{ kind: "deleted" }` to a Temporal run on a Postgres-owned session, and
  the coordinator checks its own epoch before each peek. An allowed peek
  changes only unindexed columns, so it is a HOT update (2,000 peeks: 2,000
  HOT updates). A process that runs the Postgres engine only for listed
  workspaces (§3.1) fences only their sessions, or every session once the
  cutover marker exists; other Temporal peeks do not touch the database.
- **Wake outbox.** The coordinator pumps `session_workflow_wake_outbox`
  itself (hint plus 5 s poll). Maintenance cadences that start Temporal
  workflows run only where Temporal is the primary.
- **Retention.** A loop that sees its session deleted removes its row. Every
  15 minutes each coordinator pages through rows idle for over an hour and
  deletes those whose session is gone (set-based, per workspace), so deleted
  workspaces and accounts leave no rows.

### 2.2 Turn dispatch

- **Pickup.** Turn workers take queued rows with `SKIP LOCKED` when the
  ported `MemoryAwareTurnSlotSupplier` admits more turns: one statement
  takes up to the free slots, oldest first, starting with one and doubling
  to 32 while pickups come back full. Dispatch hints give latency; a 2 s
  poll is the backstop.
- **Lease.** The turn runs inside a Temporal-shaped activity Context
  (`activity-context.ts`), whose heartbeat renews the lease every 10 s
  (`OPENGENI_ORCHESTRATOR_TURN_LEASE_MS` TTL). A failed renewal is retried
  every second and at once on a LISTEN reconnect. Once renewals have failed
  for a lease past the last confirmed one (monotonic clock), the worker
  cancels the turn itself (`TIMED_OUT`, event `turn_lease_expired`). A worker
  cut off alone is declared lost about one lease after its last renewal and
  the session runs the turn again, so the two runs overlap for at most a
  lease; a database failover shorter than about two leases keeps the turn,
  because the sweeper declares nothing lost until its own process reached
  the database for a whole lease.
- **Cancel (TRY_CANCEL).** The loop sets `cancel_requested_at` (fenced on
  its epoch) and sends a hint on `opengeni_orchestrator_cancel`. The owning
  worker re-reads the row and aborts only if the row asks for it (any login
  can NOTIFY); the next lease renewal also sees the flag. The cancel decision
  survives a lost loop: a re-attached loop whose settlement answers `stale`
  reads the decision already applied for that attempt and still cancels.
- **Lost turns.** The sweeper (every 5 s) marks expired rows `lost`. A dead
  turn worker is recovered 50–65 s after it died with the defaults
  (Temporal: the 2-minute heartbeat timeout).
- **Outcomes.** Processing is resumable: a restarted coordinator re-attaches
  to an in-flight or terminal-but-unprocessed dispatch instead of
  dispatching again. Marking an outcome processed requires the loop's epoch.
- **Inspection.** Postgres runs use a `pg:`-prefixed run id;
  `inspectSessionAttemptActivity` answers from the dispatch row for those.
- **Backlog.** The backlog and oldest-age gauges come from one indexed count
  of queued dispatches; add and dispatch rates read 0 in Postgres mode
  (nothing alerts or scales on them).
- **Retention.** A processed dispatch keeps its input and result for three
  hours, then the sweeper deletes it oldest first, 500 per statement. Rows
  are not compacted first: clearing payloads writes more WAL than it frees.

### 2.3 Background jobs (DBOS Transact)

Every other workflow in `apps/worker/src/workflows` runs as a DBOS Transact
workflow run. DBOS fits here and not turns: a job is a chain of short,
idempotent activity calls whose activities already tolerate a retry, so
DBOS's per-step journal and its recovery (re-run the step that was in
flight) are what we want; a turn is one step lasting minutes to hours that
must never run twice, and DBOS has no step heartbeat, lease, fencing token
or preemptive cancel (§6).

- **Engine.** `@dbos-inc/dbos-sdk` 5.7.0 (MIT, open source only: no
  Conductor, no `@dbos-inc/dbos-enterprise`, no `internal/*` imports),
  in-process. Its system schema `opengeni_dbos` (`<schema>_dbos` for a
  dedicated data schema) is created by migration 1896, which replays DBOS's
  own migrations 1–136 without the `pg_notify` triggers (invariant 6); the
  runtime starts with `runMigrations: false` and gets DML only, and
  readiness checks the schema is at version 136. DBOS runs on its own
  node-postgres pool per process (at most 4 connections in a worker, 2 in
  the API, idle-closing), with `useListenNotify: false`, no admin server
  and no OTLP.
- **One process, one DBOS.** `DBOS.launch()` is a process-wide singleton.
  A process with job lanes launches it; the API and other starters use a
  `DBOSClient`, which launches nothing and polls nothing
  (`openOrchestratorJobStarts`). An embedder that already launches its own
  DBOS application in the process that calls `runOpenGeniWorker` gets a
  clear error when the Postgres engine starts its job lanes there; it must
  run Opengeni's worker in a separate process. Nothing changes for
  embedders on the default Temporal engine.
- **Queues.** Four DBOS queues: `opengeni-control`, `opengeni-lifecycle`,
  `opengeni-browser` on control workers (32 runs each per process, the
  Temporal control worker's activity slots), `opengeni-turn` on turn
  workers (4).
- **Runs and steps.** Every job is a run of the one registered workflow
  `opengeniJob`, whose input names the workflow type and step
  (`apps/worker/src/orchestrator/jobs/definitions.ts`). The workflow is a
  loop: each attempt of each step is one checkpointed DBOS step that calls
  the same activity function in the activity Context with that call's
  Temporal options (`ORCHESTRATOR_STEP_POLICIES` in `@opengeni/core`), and
  what follows depends only on that step's journaled result, so a run
  recovered on another worker replays the finished attempts and re-runs the
  one in flight. Inputs, step outputs and results are plain JSON (a custom
  serializer), so they stay readable in SQL.
- **Application version.** DBOS dequeues and recovers only runs of the
  current application version, and moving runs across versions is an
  enterprise feature, so every release uses the fixed version
  `opengeni-jobs-1`. Rolling deploys are safe because the workflow function
  is data-driven: a run's steps are named by its input, and a new release
  must keep old step names replayable (as with Temporal patching).
- **Id reuse.** A start takes a per-workflow-id advisory lock, applies
  Temporal's id reuse policy, and enqueues in the caller's transaction
  when there is one (`enqueueInTransaction` through a small adapter over
  the Drizzle transaction). Every waiting or running run of an id holds one
  of four DBOS deduplication slots, so "a run of this id is waiting or
  running" is one indexed read. `REJECT_DUPLICATE` uses the run id
  `job:<workflowId>`, so it also rejects after the run finished while DBOS
  keeps the run (7 days); rejections raise the same
  `WorkflowExecutionAlreadyStartedError` the start sites handle.
- **Retries and timeouts.** `maximumAttempts` and Temporal's backoff are
  applied by the workflow loop: a backoff up to 30 s waits inside the run, a
  longer one (or a step's own delay) ends the run and enqueues a
  continuation run with a DBOS delay, so nothing long sleeps in memory or
  holds a queue slot. Start-to-close is a local timer and heartbeat timeout
  a local watchdog; both cancel the attempt with `TIMED_OUT` as Temporal
  does, and an attempt that ignores the cancellation is abandoned after 1 s
  so the retry starts without waiting for it (Temporal overlaps the same
  way). A step that handles exhaustion itself gets one extra attempt so a
  lost last attempt still runs its failure handling; an attempt lost with
  its worker counts as a failed attempt (from DBOS's `recovery_attempts`).
- **Dead executors.** DBOS recovers only its own executor id at launch and
  does not notice dead peers. Every process with job lanes beats its
  `orchestrator_processes` row every 10 s (the DBOS executor id is the
  process id); every control worker, every 10 s, calls
  `DBOS.recoverWorkflows` for executors whose row is missing or older than
  90 s and that still hold `PENDING` runs on our queues. The guard against
  recovering a live executor has two halves: an executor that cannot
  confirm a beat for 60 s (monotonic clock, timed from before the write)
  cancels its attempts and shuts DBOS down before any peer can count it
  dead, and relaunches under the same id once a beat succeeds; and a
  control worker recovers peers only after its own beats succeeded for the
  whole 90 s, so a partition on its side does not make everyone else look
  dead. DBOS's owner token then refuses the old executor's late
  checkpoints, but an attempt's side effects can run twice, exactly as with
  a heartbeat-timeout retry on Temporal. On a graceful stop a worker lets
  in-flight attempts finish (30 s), then hands its parked runs over at once
  with `recoverWorkflows` on its own id.
- **Wake dispatcher.** A dispatch request while a run is active queues one
  follow-up run (requests coalesce into a run that has not started), which
  may start while a stalled run is still active. Temporal overlaps too, and
  every dispatch claims outbox rows through the fenced claim path, so a
  wake is delivered by one claim.
- **Latency and idle cost.** DBOS dequeues by polling only (no NOTIFY,
  no wake-up API): the control and turn queues are polled every second,
  the lifecycle and browser queues (maintenance sweeps only) every 5 s, and
  each poll is about five statements per process. A job started by the API
  or by another lane waits for the next poll. Measured on PostgreSQL 17 (4
  vCPU) with one control worker and an API starter, production defaults:
  start to handler p50/p95/max 543/863/960 ms against 8/14/16 ms with the
  previous NOTIFY-hinted pg-boss queue; a user schedule's one-shot fire
  p50 about 0.95 s on an idle worker. Every job here is background work
  (indexing, reapers, wake dispatch, lifecycle, schedule fires), not on a
  user's turn path.
- **Recovery time.** Measured with a wake-dispatcher step (15 s heartbeat
  timeout) whose worker is killed: its retry starts 93 s after the kill
  (the 90 s liveness window plus the 10 s check), against 36 s with pg-boss
  (heartbeat timeout plus its 30 s monitor pass). A step without a
  heartbeat timeout is recovered after the same ~100 s, where pg-boss
  waited for its start-to-close timeout. A graceful stop hands a running
  step over after its 30 s grace and 5 s to settle (35 s; pg-boss: 60 s).
- **Crons.** The internal Temporal Schedules (file-upload reaper, session
  storage maintenance) become DBOS schedules (`DBOS.applySchedules`, UTC
  cron with the same ids and periods) when Postgres is primary; each tick
  starts the job under the schedule id, so a tick while the previous run
  is active is skipped. The Temporal Schedules are deleted; they are
  recreated when Temporal is primary again.
- **Starts.** `createOrchestratorWorkflowFacade` gives start sites a
  Temporal-shaped `client.workflow` (start, signalWithStart, getHandle,
  describe), so API and worker start code is shared between engines.
- **Payloads and retention.** Payloads are workflow inputs only (ids,
  enums, timestamps). Finished runs (with their journal) are deleted after
  7 days by a control worker every 10 minutes.

### 2.4 User schedules

A task's owner and scheduler state live in `scheduled_task_orchestration`
(migration 1897, workspace-scoped like the task); a task without a row is
Temporal's. A content-free companion row in
`scheduled_task_orchestration_claims` (ids, owner, `next_fire_at`, a tick's
short claim, an unfinished-handover flag) lets control workers find due
tasks across tenants without a SECURITY DEFINER routine.

- **Calculator and state.** A port of the Temporal server's schedule spec
  and scheduler, checked against a real Temporal server's answers (calendar
  with time zone and DST, interval with phase, start and end, run once,
  24 h catch-up, buffer of 1000, overlap SKIP, BUFFER_ONE and ALLOW_ALL,
  pause, update) by the oracle fixture.
- **Clock changes.** Calendar schedules fire as
  [scheduled-task-access.md](scheduled-task-access.md#missed-and-repeated-fires)
  says, from each local day's wall time: a local time the clocks skip fires
  at the instant they moved forward (the spring-forward entries the API
  writes into a Temporal spec), and a repeated one where Temporal fires it.
  Temporal's own times that show another local time (its search started in
  a repeated hour) are not fires, so every Postgres fire is one the Temporal
  Schedule makes. Each fire's workflow id carries its nominal time, so the
  worker's fire claim gives one catch-up run after downtime and merges a
  repeated local minute, whichever engine started it. Applying a schedule
  records its spec as current (`markScheduledTaskTemporalSpecSynced`), so a
  Postgres-owned task never asks for a Temporal spec reconciliation.
- **Tick** (control workers). Claims due claims rows with `SKIP LOCKED`,
  then per task, in its workspace scope, locks the row, runs one scheduler
  pass and enqueues each start as `scheduledTaskFireWorkflow` under
  Temporal's action workflow id (`<schedule id>-workflow-<UTC second>Z`,
  REJECT_DUPLICATE) in the same transaction. It ticks every second and
  sooner when the next fire is due sooner.
- **Sync** (API). Same shape and advisory lock as the Temporal synchronizer:
  process what is due under the old schedule, then apply the update, as a
  Temporal Schedule update does. Deleting a task removes its rows.
- **Handover.** The API moves each task between a Temporal Schedule and its
  row, from its sync and from a 30 s sweep, every step its own transaction
  under the task's schedule writer lock, recorded in the row and safe to
  repeat. Temporal to Postgres: pause the schedule (deferring while a SKIP or
  BUFFER_ONE action runs), take `processed_through` = W from the last action,
  flip the owner, delete the schedule. Postgres to Temporal: process fires
  up to T1, flip the owner, create the schedule at C and backfill (T1, C];
  a calendar schedule's move waits while its time zone repeats an hour
  (a Temporal Schedule created then can skip that night's fire).
  Both engines start a nominal time under the same workflow id, so a time
  that reaches both yields one run.
- **Precedence.** When APIs of both primaries run at once, the Postgres
  primary wins: its sweep records `postgres_primary_seen_at` every 30 s, and
  while that is under two minutes old nothing moves a schedule from Postgres
  to Temporal (checked under the writer lock before each move). A
  Temporal-primary API's edits then apply to the Postgres row. Only a process
  whose own setting names a primary runs a sweep; a dormant API that
  activated in place routes by recorded ownership only.

## 3. Cutover and rollback

Ownership is recorded per session, per schedule and per job; the setting
only chooses the primary for new work.

**Procedure.** Three phases, each a complete rolling deploy:

1. **Drain on, Temporal primary.** `OPENGENI_ORCHESTRATOR_DRAIN=true` with
   `OPENGENI_ORCHESTRATOR=temporal`. Every process runs both engines and
   fences Temporal session runs, but Temporal takes all new work. Wait until
   no process of the previous release runs.
2. **Flip.** `OPENGENI_ORCHESTRATOR=postgres` with Temporal still reachable.
   New work goes to Postgres; a migration sweep moves Temporal-owned sessions
   as their runs close.
3. **Remove Temporal** when the Temporal-owned drain check is 0: roll out
   without a Temporal host.

Phase 1 makes invariant 4 hold during the flip: older releases do not know
the marker and would run Temporal session workflows unfenced. A
Postgres-primary control process warns at startup when the drain phase never
ran and the database shows Temporal history (a Temporal host, or a session
or schedule recorded as Temporal's); otherwise it records a Postgres-only
install.

**Sessions.** A wake for a session owned by the non-primary engine goes to
that engine while its loop is live. Once the loop is closed (Temporal:
signal without start returns not-found; Postgres: no lease, no unprocessed
dispatch, no running turn), the owner flips in one compare-and-set and the
wake starts the primary's loop. The migration sweep (30 s) moves idle but
waiting loops by recording a handover request and waking the old loop, whose
next peek closes it. A flip to Postgres fails if a Temporal run peeked after
the not-found check (`temporal_seen_at`); a rollback flip waits for a
recorded post-turn hold (`hold_until`).

**Jobs.** New jobs go to the primary; the other engine keeps running its
queued jobs and their next steps, so a workflow never splits across engines.

**Schedules.** Handed over task by task by the API (§2.4).

**Misconfiguration.** `OPENGENI_ORCHESTRATOR=postgres` on the API alone is
recovered: the API writes the marker, and workers of this release with
`DRAIN=auto` start the Postgres engine within 30 s, so routed work runs late,
not never. Until then the API logs an error while due sessions have no live
coordinator, and `opengeni_orchestrator_postgres_overdue_work{kind}` reports
schedules or jobs more than 5 minutes overdue. Neither fails readiness: every
replica would fail together and a restart would not help.

**Temporal-owned drain check** (before removing Temporal), all 0:

- `opengeni_orchestrator_temporal_owned_sessions{state}`: `running`
  (Temporal visibility count), `start_owed` and `handover_pending`;
- `opengeni_orchestrator_temporal_owned_work{kind}`: `schedules`
  (`scheduled-task-*` Temporal Schedules), `schedule_rows` and `workflows`
  (running Temporal workflows of any type);
- live Temporal turn attempts, with an admin role (row level security):
  `select count(*) from session_turn_attempts where state in ('claimed',
  'running') and temporal_workflow_run_id not like 'pg:%'`.

Temporal configured but unreachable is not Temporal absent: with a host set
nothing Temporal owns is taken over. A Postgres-only process cannot ask
Temporal about a Temporal turn attempt; it answers "pending" for one until
no Temporal-engine process was seen for longer than such a turn can outlive
its worker.

**Postgres-owned drain check** (before going back to a Temporal-only setup
or an older image): `opengeni_orchestrator_postgres_owned_work{kind}` from
every control worker running the Postgres engine, or as SQL in the data
schema:

```sql
select
  (select count(*) from orchestrator_sessions
    where backend = 'postgres' and (lease_owner is not null or next_wake_at is not null)) as sessions,
  (select count(*) from orchestrator_turn_dispatches where outcome_processed_at is null) as dispatches,
  (select count(*) from scheduled_task_orchestration_claims
    where backend = 'postgres' or handover_pending) as schedules,
  (select count(*) from opengeni_dbos.workflow_status
    where status in ('ENQUEUED', 'DELAYED', 'PENDING') and queue_name like 'opengeni-%') as jobs;
```

**Rollback** flips `OPENGENI_ORCHESTRATOR` back to `temporal`. The marker
keeps the Postgres engine draining what it owns (`DRAIN=auto`); do not set
`DRAIN=false` until the Postgres-owned drain check is 0. Schedules move back
once no Postgres-primary API ran a sweep for two minutes. Then
`orchestrator-workspace-engine.ts marker clear` removes the marker; it
refuses while a Postgres-primary process ran in the last two minutes or the
Postgres-owned drain check is above 0. `DRAIN=auto` processes stop the
engine at their next check unless workspaces are listed (§3.1); `DRAIN=true`
processes keep it until rolled out with `DRAIN=auto`. Only processes whose
settings run the engine write the marker, so a cleared marker stays cleared
until one starts again. Without the marker the missing-drain-phase warning
(above) relies on the database evidence only. In the same transaction
`marker clear` sets the closed `postgres` ownership rows of workspaces not
listed on Postgres back to `temporal`, so those sessions are routed and
checked like any other Temporal session afterwards.

The Temporal-owned drain gauges come from one control worker: the oldest live
one in `orchestrator_processes` running the engine. A process that is not
registered never leads, and one that stops leading sets its gauges to NaN,
which the dashboard's `max` skips.

**Image rollback below this release.** Older releases run nothing Postgres
owns and ignore the per-workspace list. First move every listed workspace
back (`move <workspaceId> temporal`) and wait until `status` shows no row
left (a settled row is deleted two minutes after it settles). Then roll out
`OPENGENI_ORCHESTRATOR=temporal` with `DRAIN=auto` and wait for the
Postgres-owned drain check to read 0. The older
`db:provision-roles` revokes the runtime grants on the seven new tables;
rolling forward, readiness answers 503 until this release's
`db:provision-roles` re-grants them (it runs with the migrations), and until
then every process warns every 30 s that it cannot read the process
registry and the workspace list.

Migrations 1895–1899 only add tables and the DBOS system schema, with no
SECURITY DEFINER routine, so the previous release runs beside this one on
the same database.

### 3.1 Per-workspace selection

With the deployment default `OPENGENI_ORCHESTRATOR=temporal`, single
workspaces can run on the Postgres engine, both engines side by side in the
same processes. The list is the table `orchestrator_workspace_engines`
(migration 1898): per workspace the target `engine`, the move `state`
(`moving`, `settled`) and `effective_at`. It changes without a deploy, only
through the operator script (no public API or UI):

```sh
OPENGENI_MAINTENANCE_DATABASE_URL=… bun scripts/operator/orchestrator-workspace-engine.ts move <workspaceId> postgres
OPENGENI_MAINTENANCE_DATABASE_URL=… bun scripts/operator/orchestrator-workspace-engine.ts status [workspaceId]
OPENGENI_MAINTENANCE_DATABASE_URL=… bun scripts/operator/orchestrator-workspace-engine.ts move <workspaceId> temporal
```

`status` prints the row, the processes a waiting move to Postgres is still
waiting for, and what is left on the engine the workspace moves away from:
Temporal sessions handing over and Temporal schedules (target `postgres`), or
Postgres sessions, unprocessed turns, schedules and unfinished jobs (target
`temporal`), with why a `moving` row has not settled. `move` refuses an id
not found in the workspaces table and any move under a global Postgres
primary; moving an unlisted workspace to Temporal changes nothing. Ids are
case-insensitive. Usage errors exit 2, refusals and failures exit 1 with one
line on stderr; the script uses `OPENGENI_DB_SCHEMA` like the services.
`status` always ends with the live processes by role (how many run the
engine, how many run with `DRAIN=false`), their releases, and one line per
process whose engine is not running. `move … postgres` refuses while no
process is registered.

**Process registry.** Every API and worker process of this release
registers in `orchestrator_processes` (migration 1899): role, release,
`OPENGENI_ORCHESTRATOR_DRAIN`, whether its Postgres engine runs, when it
last read the list and which waiting moves that read contained
(`moves_seen`). A dormant process registers with its 30 s check (the
same statement), a process running the engine with its routing refresh
(every 30 s, every 5 s while a move waits). A process is live while seen in
the last 90 s and deletes its row when it shuts down.

**Preconditions (deploy gate).** Every API and worker runs this release with
`OPENGENI_ORCHESTRATOR_DRAIN=auto` (the default) before the first move.
Processes of older releases do not register, so a move cannot wait for
them, and they neither fence nor route listed workspaces; the database
cannot tell them apart reliably (every release connects with the same
`application_name`), so this is a rollout rule, not a check. The script
refuses a move to Postgres while a live process runs with `DRAIN=false` (it
would never start the engine). With a global Postgres primary the list is
ignored (every workspace already runs on Postgres), so there is no
per-workspace rollback under it.

**Routing.** Each process re-reads the list every 5 s and keeps its last
view if a read fails. Once its last successful read is more than 60 s old, a
Temporal peek reads the list again first (one read shared by every peek
waiting on it) and is fenced only if its workspace is listed; only if that
read fails too does it fail closed, fencing every workspace's peeks until a
read succeeds. A database blip with nothing listed therefore writes no
fence rows. New work of a workspace whose row has engine
`postgres` and `effective_at` in the past goes to Postgres: session starts
and wakes, turns, background jobs (by the job input's `workspaceId`) and
user schedules. Everything else goes to Temporal, including deployment-wide
work tied to no workspace: reapers, crons, the wake dispatcher, account
deletion and workspace-less starts such as the agent publish move. Work
already running stays with its recorded owner (§3), so the move reuses the
cutover's fences and handovers, scoped to the workspace.

**Moving in.** `move … postgres` lists the workspace with `effective_at`
`infinity`. Each dormant process sees it within 30 s, starts its Postgres
engine and from then registers its list reads, each with the waiting moves
it contained (by workspace and request time). As soon as every live process
runs its engine and has read the move itself, the next routing refresh of
any of them sets `effective_at` (a compare-and-set), so no process routes
the workspace to Postgres before every process fences its sessions; a read
that started before the move was visible never counts. A process whose engine fails to start
still fences the listed workspaces' Temporal sessions (the database-only
peek fence), holds the move, and reports
`opengeni_orchestrator_engine_not_running` = 1 (alert
`OpenGeniOrchestratorEngineNotRunning`). The migration sweep then hands over the workspace's
idle Temporal sessions and the schedule handover sweep its Temporal
schedules. Only the leading control worker sweeps (the oldest live one
running the engine, as for the drain gauges), under an advisory lock held
by a transaction with a 2-minute `idle_in_transaction_session_timeout`, so a
process cut off mid-sweep cannot keep the lock. Starting 10 s (two
routing refreshes) after `effective_at`, when no new Temporal loop of the
workspace can start, it reads the workspace's sessions from the database,
newest first and page after page for up to 10 s per beat, with 8 Temporal
describes in flight: those known to the fence, waiting on something (not
idle, or an open input wait) or updated in the last day. It asks each whose
Temporal run is still open to hand over, and remembers the runs it found
closed, skipping them on later passes until the session or its fence row
shows new activity. A loop it skips keeps running on Temporal
and moves at the session's next wake: the router, delivering a signal to a
live Temporal run of a workspace that is now on Postgres, asks that run to
hand over. The move settles after a full pass found
none of the workspace's loops on Temporal and no session handover or
schedule is left there; the sweep then stops scanning the workspace. A
1,000-session workspace with one parked Temporal loop settles in three
beats (the first one 0.8 s), where it took 41 beats (about 20 min) with one
page of 50 per beat.

**Moving out (rollback).** `move … temporal` takes effect at once. The
sweeps hand over Postgres-owned sessions and schedules as they go idle,
while Postgres keeps running its queued jobs and their next steps. A
delayed workflow start (a job at its first step, never attempted, due more
than a minute later, such as a browser recording's deletion six hours out)
does not hold the move: the migration sweep hands it to Temporal one job at
a time. It parks the job in one statement (`start_after` `infinity`, with
the original start time, when it was parked and the attempt count kept in
its output), starts the workflow on Temporal with the remaining delay, the
task queue and id reuse policy its starter named (kept on the job; older
jobs use their lane's queue, the base queue for control and turn workflows,
and Temporal's default `ALLOW_DUPLICATE`) and the job id as memo, then
cancels the job. A refusal under the starter's own policy is Temporal's own
deduplication and counts as started, as it would have for the starter. No
row lock or connection is held across the Temporal call. If the start
fails, the job stays parked, the failure is logged and reported, and the
next pass tries it again, first describing the workflow id: a latest run
with the job's memo, or started after the job was parked, means the earlier
attempt started it. Other jobs and workspaces carry on. A parked job never
runs on Postgres, and a process that stops its engine leaves it parked for
the next one; if the workspace moves to Postgres again first, that move
stays open until a re-drive has started the job on Temporal. A delayed later step of a running job workflow stays on Postgres, and
`status` lists it with the time of the first one. The move settles when
the workspace has no Postgres-owned session, unprocessed turn, schedule or
job. A settled `temporal` row is deleted two minutes
later (longer than the routing refresh). Once the list is empty and the
Postgres-owned drain check (§3) is 0, every process stops its Postgres
engine again.

**Edges.** An in-flight Temporal job finishes on Temporal. A job started
right at a move boundary can start on both engines only if two processes
route it at different sides of the boundary within one 5 s refresh; jobs
are idempotent by workflow id on each engine, not across them. The
per-workspace work count reads the session and dispatch tables by workspace
and DBOS's `workflow_status` for live runs only (waiting, delayed or
running on the engine's queues, never the retained history), and runs only while a
move is unsettled.

**Cost in the default mode.** The check stays one statement per process
every 30 s: it registers the process (a HOT update of its own row) and reads
the marker and the list in one round trip. On PostgreSQL 17 the read part
took 3.7 µs mean execution time with both tables empty (2.9 µs for the
marker-only read it replaces) and 5.2 µs with 50 listed workspaces (one
buffer hit), over 2,000 calls each. With the registration the statement
takes 57.5 µs and writes 136 bytes of WAL; as a write it commits, which adds
about 2 ms of round trip per process every 30 s. The default mode keeps
registering on purpose: a move needs the set of live processes before it
can be acknowledged. Without the registry, the first move after an empty
list would rest on timing (every process checks within 30 s), and a delayed
or failing process would miss the move and run Temporal peeks unfenced
while Postgres owns the session, which risks a double run.

**Cost once activated.** A process whose engine started for the list keeps
it running until the list is empty and its Postgres-owned work is gone,
even while the listed workspaces are idle. Measured on PostgreSQL 17 with
one idle listed workspace, over 120 s: a control worker ran 5.8 statements
per second on its engine pool (at most `OPENGENI_ORCHESTRATOR_CONTROL_POOL_MAX`,
10 connections), a turn worker 1.8 per second on its pool
(`OPENGENI_ORCHESTRATOR_TURN_POOL_MAX`, 3).
Per control worker that is the schedule tick (1 per second), the coordinator's due scan (about
1 per second), the routing refresh (every 5 s), the dispatch purge and stale
dispatch checks, and the 30 s registration, owned and overdue work and
marker checks; the 60 s stuck-work checker and the 30 s migration sweep
(one process at a time, under its advisory lock) come on top. A turn worker
polls its turn dispatches (1 per second) and the routing. On top of this
pool, DBOS's own pool runs the job queues: measured idle, a control
worker's job lanes run 16.6 statements per second (pg-boss: 4.1) and a
turn worker's 15.1 (pg-boss: 0.5): one queue polled every second plus
DBOS's once-a-second maintenance statements (queue and schedule refresh,
delayed-run promotion, deadline sweep, application version check).
Each process also keeps one Temporal connection and one LISTEN connection,
and a worker's engine pool holds at most 10 connections in a control worker
and 3 in a turn worker, opened on demand
(`OPENGENI_ORCHESTRATOR_CONTROL_POOL_MAX`,
`OPENGENI_ORCHESTRATOR_TURN_POOL_MAX`).

## 4. Interface and code map

`@opengeni/orchestrator` has three entry points. The main one does not load
DBOS or the schedule engine; processes import the other two lazily, only
when the Postgres engine runs.

**`@opengeni/orchestrator`: the session engine.**

- `PostgresSessionCoordinator({ db, taskQueue, workflow, activities, wakeOutbox, notifications, observability, … })`:
  claims sessions and runs `workflow(host)` for each, with the control
  `activities` the Temporal worker registers; `wakeOutbox` names the
  activity that delivers the workflow-wake outbox. `start()`, `stop()`,
  `status()`; defaults in `ORCHESTRATOR_DEFAULTS`.
- `PostgresTurnRunner({ db, taskQueue, activities, turn, admission, … })`:
  picks up and runs turns with the `turn` activity; `fixedTurnAdmission(n)`
  for a fixed slot count.
- The workflow contract: `SessionLoopHost<T>` with `counters()`, `wait()`
  (which may park), `control()`, `peek()`, `turn.dispatch/outcome/cancel/processed`,
  `close()` and the re-attached turn; `SessionWorkflowTypes` carries the
  workflow's own payload types, which the engine treats as opaque JSON.
- Wake-ups: `createOrchestratorNotificationSource` (the LISTEN connection).
- Signals: `signalOrchestratorSession`, `createOrchestratorSessionRouter`
  and `createOrchestratorSessionSignals` (route to whichever engine owns the
  session).
- Cutover: the marker functions, `fenceTemporalSessionActivities`,
  `startOrchestratorMigrationSweep`.
- Per-workspace selection (§3.1): `createOrchestratorWorkspaceRouting`
  (`primaryFor(workspaceId)`, refreshed every 5 s; `fixedOrchestratorRouting`
  for a Postgres primary), `requestOrchestratorWorkspaceEngine`,
  `listOrchestratorWorkspaceEngines`, `orchestratorWorkspaceWork` and
  `orchestratorEngineActivation` (the dormant check).
- A Temporal-primary process's dormant engine (§3): `startOrchestratorActivation`
  (the 30 s check, the start in place and the stop after the list empties;
  the worker and the API pass how they open the engine), and the reports both
  share: `reportOrchestratorOverdueWork`, `orchestratorOwnedWorkText`,
  `temporalDrainConnectError` (code in `src/activation.ts`).
- Status and drain checks: `orchestratorCoordinatorStatus`,
  `orchestratorTemporalDrainCounts`, `orchestratorPostgresOwnedWork`,
  `orchestratorPostgresOverdueWork`, `orchestratorTurnBacklog`.
- Stuck work (§5): `startOrchestratorStuckWorkChecker`,
  `ORCHESTRATOR_STUCK_WORK_KINDS` (code in `src/stuck/`: `checker.ts` and
  the statements in `sql.ts`).

**`@opengeni/orchestrator/jobs`: background workflows.**
`openPostgresJobsRuntime({ workflows, definitions, activities, … })` runs
the lanes of a role on DBOS (launch, queues, liveness beat, dead-executor
recovery, crons, retention); a workflow is `(data) => JobStepDefinition`,
built from `next`, `done`, `failed`. `openOrchestratorJobStarts` gives a
process that runs no jobs (the API) a DBOS client for starts;
`OrchestratorJobs` and `createOrchestratorWorkflowFacade` start jobs.
`workflows` is the application's catalogue: each workflow type's lane,
first step and policy.

The application owns every workflow name and policy: `@opengeni/core`
(`orchestrator-workflows.ts`) holds `ORCHESTRATOR_WORKFLOWS`,
`ORCHESTRATOR_STEP_POLICIES`, the turn activity
(`ORCHESTRATOR_TURN_ACTIVITY`) and the wake dispatcher
(`ORCHESTRATOR_WAKE_DISPATCHER`), which the API and the worker pass in.

**`@opengeni/orchestrator/schedules`: user schedules.**
`createScheduledTaskSynchronizer`, `startScheduledTaskTick`,
`startScheduledTaskHandoverSweep`, `createTemporalSchedulePort`,
`nudgeScheduledTaskFire`.

`@opengeni/orchestrator/testing` exports the internals for tests.

| Area | Location |
| --- | --- |
| Settings | `packages/config` (`resolveOrchestratorEngines`) |
| Engine | `packages/orchestrator/src`: `sessions/` (coordinator, turn runner, routing, cutover), `sql/` (every query), `wake/` (LISTEN, hints), `jobs/`, `schedules/`, `stuck/`, `activation.ts` (dormant engine) |
| Workflows on top | `packages/core/src/orchestrator-workflows.ts` (catalogue), `apps/worker/src/orchestrator/session-loop.ts`, `apps/worker/src/orchestrator/jobs/definitions.ts`, `apps/worker/src/orchestrator/runtime.ts` (wiring) |
| API wiring | `apps/api/src/orchestrator/` (workflow client, job starts) |
| Migrations | `packages/db/drizzle/1895_*` (sessions), `1896_*` (DBOS system schema), `1897_*` (schedules), `1898_*` (per-workspace list), `1899_*` (process registry) |
| Operator scripts | `scripts/operator/orchestrator-workspace-engine.ts` (§3.1), `scripts/operator/bench-postgres-orchestrator.ts` |
| Deployment | Helm `orchestrator.*` values, compose, `bun run dev` |

## 5. Operations

**Latency stages**, `opengeni_orchestrator_stage_seconds{stage}`:
`wake_to_loop` (signal to loop), `loop_to_dispatch`, `dispatch_to_start`,
`settle_to_loop` (turn settled while its loop was parked, to the claim that
processes it), `timer_lateness`, `cancel_to_stop` and `takeover` (lease
expiry dominated, kept out of `wake_to_loop`). The end-to-end figure
comparable on both engines is the "queue" segment of the turn timing
profile.

**Gauges and counters** (Grafana board
`deploy/observability/dashboards/postgres-orchestrator.json`):
`opengeni_orchestrator_due_sessions`, `..._oldest_due_seconds`,
`..._active_loops`, `..._parked_sessions` (per control queue, every 15 s),
`..._listen_connected`, `..._purge_backlog`, `..._coordinator_seen_seconds`
(API: since a control process with the engine last registered in
`orchestrator_processes`, -1 when none is registered), `..._events_total{event}` (`lost_dispatch`, `purged_dispatch`,
`takeover`, `claim_error`, `renew_error`, `turn_renew_error`, `sweep_error`,
`read_error`, `session_failed`), `..._hint_statements_total{outcome}`,
`..._hints_total`, and the drain gauges of §3.

**Alerts** (`deploy/helm/opengeni/templates/prometheusrule.yaml`; their
series exist only where the engine is active). The stuck-work alerts
("Stuck work") cover work a running checker sees. Four cover what it cannot
see because no control worker runs the engine, each paging for one cause:
`OpenGeniOrchestratorOverdueWork` (`postgres_overdue_work` above 0 for
5 minutes, only while no stuck-work checker reports),
`OpenGeniOrchestratorCoordinatorMissing` (the API's
`unattended_due_sessions`: sessions due over a minute while no control
process with the engine is registered), `OpenGeniOrchestratorEngineNotRunning`
(a pod with listed workspaces or the marker whose engine has not started for
10 minutes) and `OpenGeniOrchestratorListenDisconnected` (a control
worker's LISTEN connection down for 10 minutes; wake-ups then wait for the
polls).

**Readiness.** With the Postgres engine running, `/readyz` reports
`orchestrator`, and `temporal` only where the process uses Temporal; without
it the output is unchanged. A control worker is unready while its
process-wide paths (claims, renewals, sweeps, wake outbox) failed within the
last lease interval; one session's failure is logged and counted only.

**Connections.** One LISTEN connection per process
(`application_name` `opengeni-orchestrator-listen`, runs only `LISTEN`), and
the engine's own pool for claims, lease renewals, releases, dispatch insert,
pickup and completion, sweeps and hint flushes, so they never queue behind
activities on the shared pool: at most `OPENGENI_ORCHESTRATOR_CONTROL_POOL_MAX`
(10) connections in a control worker (with 5, the bench's loops queued for
it: `wake_to_loop` p50 0.9 s instead of 9 ms) and
`OPENGENI_ORCHESTRATOR_TURN_POOL_MAX` (3) in a turn worker (its
`dispatch_to_start` is the same as with 10). Its connections open
only when the coordinator or turn runner runs and close after 30 s idle.
Activities use the shared pool; DBOS has its own small pool (§2.3).

**Runbook.**

| Symptom | Check | Action |
| --- | --- | --- |
| Messages accepted, no turn starts | `due_sessions`, `coordinator_seen_seconds` | Control workers not running the Postgres engine: check they run this release with `DRAIN=auto` (`orchestrator-workspace-engine.ts status` lists the processes) |
| Turns queued, not started | turn backlog gauges, turn worker readiness | Turn workers saturated or not running the engine |
| `lost_dispatch` rising | turn worker restarts, `turn_renew_error` | Workers dying or losing the database; turns recover through `recoverDispatch` |
| `postgres_overdue_work` above 0 | which `kind` | No tick or job lane runs: a worker with `DRAIN=false` or an older release |
| Readiness fails with `DRAIN=false` | `postgres_owned_work` | Postgres still owns work: set `DRAIN=auto` until it is 0 |
| A workspace move stays `moving` | `orchestrator-workspace-engine.ts status <id>` | Work left on the old engine: a running turn or job finishes first; a busy loop hands over when idle. A move to Postgres also waits for one migration sweep pass that starts 10 s after `effective_at`. If it never settles, check that processes run with `DRAIN=auto` and that the primary is Temporal |
| A stuck-work alert | the checker's log lines (below) | See "Stuck work" |

**Benchmark.** `scripts/operator/bench-postgres-orchestrator.ts` runs a
control and a turn process with production defaults against a PostgreSQL
with `pg_stat_statements`, plays the API, and reports per turn statements,
WAL, buffer hits, rows locked, rows written and NOTIFYs, plus connections,
idle statements per second and the latency stages:

```sh
OPENGENI_TEST_PG_URL=… BENCH_SESSIONS=500 BENCH_TURNS=5 bun scripts/operator/bench-postgres-orchestrator.ts
```

Measured on PostgreSQL 17 (16 vCPU host shared with other load, so the tail
latencies vary between runs). 500 sessions × 5 turns of 50 ms, then 500
sessions × 3 turns of 3 s (which parks each loop while its turn runs):

| Per turn | 50 ms turns | 3 s turns |
| --- | --- | --- |
| Statements | 12.1 | 15.4 |
| WAL bytes (orchestrator / all sources) | 5,880 / 6,590 | 7,510 / 8,230 |
| Buffer hits | 190 | 225 |
| Rows locked / written | 2.1 / 8.5 | 3.1 / 10.9 |
| NOTIFY statements / notifications received | 1.22 / 3 | 1.20 / 4 |
| `wake_to_loop` p50 / p95 / p99 ms | 9.1 / 47 / 101 | 13 / 62 / 82 |
| `dispatch_to_start` p50 / p95 / p99 ms | 8.1 / 18 / 32 | 7.7 / 18 / 28 |
| `settle_to_loop` p50 / p95 / p99 ms | — | 8.2 / 50 / 67 |

Per process: the engine's pool opened 10 connections in the control worker
and 3 in the turn worker (its maxima),
plus one LISTEN connection each; idle, a control worker runs 1.1 statements
per second and a turn worker 1.05. The most frequent statements per turn are
the fence check (3) and the dispatch read (2–3), each without measurable WAL;
the writes are one session upsert, one dispatch insert/update pair and one
lease update.

**Tests.** Unit and package tests in `packages/orchestrator/test`,
`apps/worker/test/orchestrator-*`, `apps/api/test/orchestrator-*`; on a real
PostgreSQL (and Temporal) `test/integration/postgres-orchestrator*.integration.ts`,
including the cutover suite. The stuck-work checker: sessions, turns, the
wake outbox and the Temporal activation in
`test/integration/postgres-orchestrator-stuck-work.integration.ts`;
schedules, jobs and where it runs in
`apps/worker/test/orchestrator-stuck-work-postgres.test.ts`; the alerts in
`deploy/helm/opengeni/test/orchestrator-stuck-work-alert-promtool.test.ts`.

### Stuck work

A periodic checker inside the Postgres engine finds work that should be
moving but is not, repairs it through the engine's own fenced path, counts
it and logs it, so a lost NOTIFY, a dead process or a bug in a normal path
does not leave work stuck until someone restarts something.

**Where it runs.** Only where the Postgres engine runs, and it reads only
Postgres-owned rows. The control worker's session part starts one for the
session kinds of its control queue (after the coordinator starts), and the
worker's job lanes start one for schedules and jobs (with the tick). A
default Temporal worker is dormant and starts none; an in-place activation
(the marker, §3, or a listed workspace, §3.1) starts it with the engine and
the teardown after the list empties stops it. With workspaces listed, the
Postgres-owned rows are exactly those workspaces' work. Turn workers and the
API run none.

**Cadence.** Every 60 s, aligned to the wall clock with up to 2 s of jitter.
Per scope and slot, one control process wins a transaction-level advisory
lock (`pg_try_advisory_xact_lock`) and checks; the others skip the slot
(the wake-outbox check is per process, since the pump is). Each kind has a
grace several times the normal path's own cadence, so long legitimate work
is never measured: a loop or turn with a live lease, a timer in the future,
a parked `'infinity'` wait, a queue whose workers are busy, a job within its
deadline or a schedule a tick holds. The defaults are at the top of
`src/stuck/checker.ts`.

**No repair runs work.** Each repair is the state change the normal path
makes, as a compare-and-set on what the detection observed, or an
idempotent hint. The normal claim, pickup, tick or lane then takes the work
under the same fences as always (§2.0), so a normal path racing the checker
wins or loses cleanly and work runs once. Repairs that take a lease over
(release, mark lost) run only while the checker's own database access has
been healthy for a full lease (invariant 5); before that the case is logged
with reason `awaiting_health`.

| Kind | Stuck when | Grace | Repair (action) | Why it is safe |
| --- | --- | --- | --- | --- |
| `session_due_unclaimed` | a session is due (`next_wake_at` past) with no lease and no claim took it (claims poll every second) | 2 min | re-send the wake hint and claim now (`hint`); skipped while this process has no free loop slot | the normal claim (`skip locked`, epoch + 1) does the rest |
| `session_lease_expired` | a loop's lease expired and no takeover claimed it (sweep every 5 s) | 2 min | free the lease as `abandonOrchestratorSessionLease` does: no owner, due now (`release`) | compare-and-set on epoch, owner and the lease still expired; the old owner's writes are fenced on owner and epoch; the next claim bumps the epoch |
| `turn_lease_expired` | a running turn's worker lease expired and no sweeper declared it lost | 2 min | the sweeper's own statement for these rows (`mark_lost`) | only a `running` row changes; completion needs `running` and the lease, so a late worker is refused; the loop turns `lost` into the usual heartbeat-timeout recovery, the turn never re-runs from here |
| `turn_outcome_unwoken` | a turn settled, its outcome is unprocessed, and its session has no loop and is not due (the settle wake was lost) | 2 min | make the session due (`wake`) | only while it is still unleased, not due and unprocessed; processing the outcome is fenced on the next claim's epoch |
| `turn_queued_unpicked` | a turn is queued on a turn queue where no running turn holds a lease that is live or lapsed for less than `turn_lease_expired`'s grace | 10 min | re-send the queued hint (`hint`) | pickup is `skip locked` on the queued row |
| `turn_cancel_unacknowledged` | a cancelled turn's worker still renews its lease | 10 min | re-send the cancel hint (`hint`) | the runner re-reads the row and aborts only if it asks for it |
| `wake_outbox_stalled` | this process's wake-outbox pump made no successful pass while the outbox stayed due at two checks in a row | 5 min (for an in-flight pass) | NOTIFY the outbox channel so every coordinator pumps (`notify`) | delivery is the revision-fenced dispatcher activity |
| `schedule_fire_overdue` | a Postgres-owned schedule's next fire is past with no live tick claim, or with a claim further ahead than any tick takes (600 s) | 2 min | drop the impossible claim and wake the local tick (`nudge`) | the tick locks the row, re-checks it, and starts each nominal time under a deterministic workflow id |
| `job_overdue` | a DBOS run waits past its start time on a queue where no live executor runs anything (no lane takes it) | 5 min | none (`no_local_repair`): DBOS polls its queues, there is no wake-up to re-send | — |
| `job_orphaned` | a running (`PENDING`) DBOS run belongs to an executor whose `orchestrator_processes` row is missing or older than the 90 s liveness window, and recovery has not re-enqueued it | 2 min past the liveness window (recovery runs every 10 s) | run the dead-executor recovery now (`recover`, `DBOS.recoverWorkflows`) | only executors that are not live are recovered; a live one fences itself before it can look dead (§2.3); DBOS's owner token refuses the dead executor's late checkpoints |

`none` means nothing changed, with a reason in the log line: `resolved`
(the normal path got there first), `awaiting_health`, `no_local_repair` (a
turn-queue job is only woken by turn workers; a schedule needs a process
with a tick), or `repair_failed`.

**Metrics** (worker, Grafana board panels "Stuck work found and repaired"
and "Stuck-work checker: oldest stuck item and cost"):

- `opengeni_orchestrator_stuck_work_total{kind,action}`: stuck items found,
  by what the checker did. Every series starts at 0.
- `opengeni_orchestrator_stuck_work{kind}`, `..._persistent{kind}` (still
  stuck one interval after the grace and not moved since) and
  `..._oldest_seconds{kind}`: the last check's view. A process that lost
  the slot reports 0, so the fleet `max` is the elected checker's view.
- `opengeni_orchestrator_stuck_check_duration_seconds{scope}`,
  `..._statements{scope}` and `..._last_success_timestamp_seconds{scope}`.

**Logs.** One warning per stuck item (info when `resolved`):
`Postgres orchestrator stuck work: kind=… action=… [reason=…] overdue_ms=…
persistent=… <ids>`, with the session, workflow, dispatch, attempt, owner,
epoch, task, workspace, job or queue ids that apply. The structured
attributes are `op` (kind), `outcome` (action), `delayMs` and `reason`.

**Alerts** (`deploy/helm/opengeni/templates/prometheusrule.yaml`):

- `OpenGeniOrchestratorStuckWorkRepaired` (warning): any repair in the last
  15 minutes, by kind and action.
- `OpenGeniOrchestratorStuckWorkPersistent` (critical): items stuck across
  checks for 3 minutes (the repair did not clear them, or there is no local
  repair).
- `OpenGeniOrchestratorStuckCheckStale` (warning): no process completed a
  check for a scope in 5 minutes, for 5 minutes.

**Runbook.** Every case is a bug in a normal path, even when repaired:
find the log lines and root-cause it.

| Kind | Look at |
| --- | --- |
| `session_due_unclaimed` | `claim_error`, `listen_connected`, `due_sessions`; control workers running the engine for that queue |
| `session_lease_expired` | `takeover` and `sweep_error` events, control worker restarts, database failovers |
| `turn_lease_expired` | `sweep_error`, `turn_renew_error`, turn worker restarts |
| `turn_outcome_unwoken` | the settle path of that dispatch (its turn worker's logs) and the loop that last held the session |
| `turn_queued_unpicked` | turn workers for that queue: running, ready, running the engine |
| `turn_cancel_unacknowledged` | the owner's logs (`owner=`); a turn that ignores its abort signal |
| `wake_outbox_stalled` | the coordinator's outbox pump errors; a pass wedged on a slow statement |
| `schedule_fire_overdue` | the tick's errors, a worker with job lanes running; `reason=no_local_repair` means no process with a tick checked it |
| `job_overdue` | workers running that queue's lanes (control workers, or turn workers for `opengeni-turn`): running, ready, beating `orchestrator_processes` |
| `job_orphaned` | the executor that held the run (`executor_id`); the control workers' "dead executor recovery failed" warnings |

If the persistent alert stays with `awaiting_health`, the checker's own
database access keeps failing (see the stale alert and readiness). With
`repair_failed`, the repair ran and the item is still there: escalate with
the ids. A wedge inside a live process (a loop that renews its lease but
makes no progress) is outside the checker; the turn alerts cover it.

**Cost per run.** On PostgreSQL 17 with 20,000 sessions, 500 live loops,
500 running turns and 20,000 processed dispatches, the session check is 6
statements (median 26 to 35 ms, max 33 to 41 ms across test runs on a shared host), each on
a partial index: `orchestrator_sessions_due_idx` (2 buffers),
`orchestrator_sessions_leased_idx` (visits the live loops, 501 buffers) and
`orchestrator_turn_dispatches_running_idx` (30 buffers). The job check is 2
statements on DBOS's `workflow_status` joined to `orchestrator_processes`
(not re-measured at scale for DBOS), the schedule check 1 on
`scheduled_task_orchestration_claims_due_idx` (1 ms); repairs add one
statement per kind that has items. Once a minute per scope, fleet-wide.

**Limits.** `job_overdue` and schedules on a process without a tick have
no local repair: DBOS queues are polled every second by every live
executor, so an overdue run means no live process runs that queue (the
persistent alert is the signal). Schedules in
a handover between engines (`handover_pending`) are not checked: the API's
handover sweep retries them every 30 s, and the Postgres-owned drain check
(§3) and `orchestrator-workspace-engine.ts status` (§3.1) count them.

## 6. Why our own engine, and where DBOS fits

We reviewed the Postgres-backed workflow libraries before keeping this
engine:

- **Absurd:** no fencing; its docs allow brief overlapping execution of a
  task.
- **DBOS Transact** (MIT): used for background jobs (§2.3), not for session
  loops or turns (below).
- **pgflow:** tied to Supabase.
- **Graphile Worker:** recovery of crashed workers is in the paid Pro only.
- **Vercel Workflow (Postgres World):** needs a compiler plus a
  deterministic VM.
- **A job queue (pg-boss or DBOS) for turn dispatch:** no fencing tokens,
  so an expired or recovered turn that is retried while the old worker
  still runs executes twice.

**DBOS, area by area** (`@dbos-inc/dbos-sdk` 5.7.0, open source only,
measured on PostgreSQL 17 on a 4 vCPU host):

| Area | Engine | Why |
| --- | --- | --- |
| Jobs and multi-step background workflows | DBOS on this branch (verdict below) | Its queues, per-step journal, recovery of in-flight steps, delayed runs, deduplication and schedules replace the pg-boss runtime, its schema, the job NOTIFY hints and the supervisor path. We add executor liveness (DBOS does not detect dead executors), the Temporal retry and timeout semantics, id reuse policies and the hand-over to Temporal. |
| Internal crons | DBOS | `DBOS.applySchedules` with the same ids and periods. |
| User schedules | ours | Temporal-compatible intervals with phase, start and end times, run-once, catch-up windows and the SKIP, BUFFER_ONE and ALLOW_ALL overlap policies are checked against a Temporal oracle; DBOS schedules are cron strings with a time zone and backfill, which cannot express phases, intervals that do not divide a day, end times or buffered overlap. The fire itself is a DBOS job. |
| Session loops, wakes, timers, turn dispatch and cancel | ours | A sibling spike ran the unchanged session loop on DBOS: 6.5–8 times the statements and about 3 times the WAL per turn, message to turn start p50/p95 1,344/2,001 ms against 26/85 ms, timer lateness with 5,000 parked sessions 7.5 s against 39 ms, cancel 354 ms against 16 ms, and two replies after a long network cut or a false recovery of a live executor where ours gave one. A turn is one step lasting minutes to hours: DBOS has no step heartbeat, lease, fencing token or preemptive cancel (5.7 fences journal writes by owner, which does not stop the old step's side effects), and its journal and deterministic replay add writes to a loop that restarts cleanly from Postgres state. |
| Recovery and dead executors | ours, driving DBOS | `DBOS.recoverWorkflows` re-enqueues; detection, the self-fence and the guard are ours (§2.3), on the existing process registry. |
| Admission, autoscaling metrics, stuck work | ours | DBOS has no memory-aware admission or backlog metrics; the stuck-work checker now reads DBOS's tables for jobs. |
| Cutover and rollback | ours | DBOS has no notion of a second engine; the job hand-over parks and cancels DBOS runs by SQL. |

**Jobs on DBOS against pg-boss, measured** (PostgreSQL 17, 4 vCPU, one
control worker with production defaults and an API starter; the bench
starts 200 single-step jobs, 40 jobs at random poll phases, then kills and
stops the worker running a heartbeating step):

| | pg-boss (before) | DBOS |
| --- | --- | --- |
| Statements / WAL bytes per job | 2.8 / 3,090 | 15.1 / 5,223 |
| Idle control worker job lanes, statements / WAL bytes per second | 4.1 / 97 | 16.6 / 24 |
| Idle turn worker job lanes, statements per second | 0.5 | 15.1 |
| API start to handler p50 / p95 / max | 8 / 14 / 16 ms | 543 / 863 / 960 ms |
| Worker killed mid-step to retry (15 s heartbeat step) | 36 s | 93 s |
| Graceful stop mid-step to retry | 60 s | 35 s |
| Connections, worker idle / peak; API | 4 / 11; 2–3 | 4 / 14; 1–2 |
| Product lines, jobs area (runtime, steps, SQL, starts) | 1,708 | 1,891 |
| Job schema migration lines | 574 | 798 |

Beyond the numbers: DBOS is one launch per process (an embedder's own
DBOS cannot share the worker process); a recovered attempt re-runs, so its
side effects can happen twice (as with a pg-boss expiry or a Temporal
heartbeat-timeout retry); and we depend on DBOS's schema shape (version
136, replayed by migration 1896), so a DBOS upgrade that migrates the
schema needs a new expand-only migration and a review of the SQL that reads
DBOS's tables (stuck work, cutover, drain checks).

**Verdict for jobs.** DBOS works here (the job, cutover, stuck-work and
fault-injection suites pass on it) but does not make the code smaller or
the system cheaper: it adds executor liveness, the self-fence and the
recovery guard, which pg-boss's job expiry gave us, while costing about
5 times the statements per job, 4 times the idle statements in a control
worker (30 times in a turn worker), and a poll's
worth of start latency. Its gains are a journal of each attempt, bounded
recovery for steps without a heartbeat timeout, and a faster graceful
hand-over. On these measurements pg-boss remains the better fit for our
jobs; this branch keeps DBOS for jobs so the soak can confirm or refute
that at production scale.

At code level:

- **Structure.** The session loop is a port of the Temporal workflow and is
  re-entrant from durable state (counters, dispatch rows, the recorded
  hold), so it needs neither replay nor a journal. Rewriting it as an
  explicit state machine would give up line-by-line parity with the Temporal
  workflow, which both engines must keep while they coexist. A generic
  durable-step layer would add a journal write per step to the hot path.
- **One lease primitive?** The mechanisms only look alike. Session leases
  carry domain state (counters, timers, holds) updated in the same
  statement as the claim; turn leases are per attempt with a cancel flag;
  schedule claims are short tick claims next to ownership records; the
  cutover marker is a singleton; the wake outbox is product state; hints are
  not durable at all. A shared lease table would add a statement and a
  join to every claim and renewal.
- **DBOS** carries what fits it (idempotent step chains and crons) and
  stays off turns and session loops, which need fencing.
