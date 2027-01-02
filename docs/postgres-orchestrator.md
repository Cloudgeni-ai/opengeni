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
switch between engines, §4 the interface, §5 operations, §6 why we built
our own engine.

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
  reads, pollers, LISTEN connection, pg-boss or extra Temporal connection. A
  missing table reads as "no". When the marker appears (for example an
  API with `OPENGENI_ORCHESTRATOR=postgres` wrote it), the process starts the
  Postgres engine in place: the Temporal peek fence, ownership
  routing of signals, the coordinator or turn runner, the pg-boss lanes and
  the schedule tick. A listed workspace starts the same engine. A marker or
  listed workspace found at startup starts it the same way, at once, and
  logs that at info (a restart in that state is normal); one that appears
  later logs a warning. An
  engine started this way never writes the marker, and the process stops it
  again once the marker is gone, the list is empty and Postgres owns nothing
  (§3 Rollback, §3.1). A failed start is retried at the next
  check, and a failed check is logged with its cause (one expected SQLSTATE
  42501 right after migration 2013, before role provisioning grants the
  table), and the first check that succeeds again logs one info line. When
  the one statement fails with 42501 or 42P01, the check runs one statement
  per table and names only a table whose own statement failed: without
  grants on the process registry or the workspace list it reads the rest
  with a warning; an unreadable marker always fails the check (after the
  registration), since a process must never settle on Temporal only while a
  marker may exist.
- **`DRAIN=false` with Temporal primary** never runs the Postgres engine. It
  makes the same check every 30 s as `auto` (registration, marker and list)
  and also checks whether Postgres still owns open work (the Postgres-owned
  drain check, §3). It keeps the rules of a process whose engine is not
  running (§3.1): it refuses new work of a held workspace and fences its
  sessions' Temporal peeks (every session's while the marker exists). Its
  first check runs before it serves and fails its startup when it cannot
  read, as `auto`'s does. It logs an error naming the cause while Postgres
  owns open work or a workspace is listed (and sets
  `opengeni_orchestrator_engine_not_running` while one is listed), a
  warning once while only the marker remains (clear it, §3), and a worker
  fails readiness while Postgres owns work, because that work would stall.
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
   The session-list trigger that the turn activities fire on both engines
   queues its hints for the API listeners to send after commit as well
   (migration 2018, "Session-list hints" in `docs/architecture.md`).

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
  `sessionAttemptQuiesced` appends a durable proof (the loop persists each
  proof once and removes it from the row; a duplicate delivered later is
  removed unpersisted, as the Temporal handler drops it). Each also sets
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
  Deadlines are compared with the database's `now()`, so the loop's clock
  (`host.now()`) and every park deadline it writes use the database clock:
  the coordinator keeps the offset from `now()` that each claim, renewal and
  session read returns, and an app clock that runs behind never writes a
  deadline that is already due. An answer can arrive long after its statement
  read `now()` (a claim waits for its commit to reach the disk), so it only
  proves that `now()` lay between the request and the answer: a slow answer
  leaves the offset where faster ones put it, and the local wake timer aims at
  the due time itself, so a slow commit does not push the next timer back.
- **Runs.** continueAsNew has no equivalent and is not needed. Every claim
  starts a new `pg:` run id. A `TemporalFailure` escaping the loop closes
  the run as failed; the next signal starts a fresh run.
- **Peeks take turns.** Each process runs at most four `peekSessionWork`
  attempts at once, and an attempt's 15 s limit starts when it gets its turn,
  as Temporal starts it when a worker has a slot. All peeks of a burst at once
  would share one database pool, and the wait for a connection would count
  against the limit: with a slow database they then all time out, run on for
  nothing and are started again, and queued turns wait for minutes.
- **Ownership fence.** With both engines running, `peekSessionWork` answers
  `{ kind: "deleted" }` to a Temporal run on a Postgres-owned session, and
  the coordinator checks its own epoch before each peek. An allowed peek
  changes only unindexed columns, so it is a HOT update (2,000 peeks: 2,000
  HOT updates). A process that runs the Postgres engine only for listed
  workspaces (§3.1) fences only their sessions, or every session once the
  cutover marker exists; other Temporal peeks do not touch the database.
  A denied Temporal run closes only when no signal arrived since that peek:
  the session may have moved back meanwhile, and the start it is owed is
  recorded as sent once an open run has accepted the signal.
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
  the database for a whole lease. A finished turn whose outcome could not be
  written for a lost connection keeps its lease and repeats that write.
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

### 2.3 Background jobs (pg-boss)

Every other workflow in `apps/worker/src/workflows` runs as a chain of
pg-boss jobs. pg-boss is a good fit here and a bad one for turns: jobs are
idempotent step chains whose activities already tolerate a retry, while a
turn must never run twice and pg-boss has no fencing token (§6).

- **Engine.** pg-boss 12.41.0 in-process, schema `opengeni_jobs`
  (`<schema>_jobs` for a dedicated data schema) created by migration 2014
  from its construction plan (`orchestratorJobsSchema` in
  `packages/db/src/orchestrator-jobs.ts` is the one definition of the name).
  A public install and one in schema `opengeni` both map to `opengeni_jobs`,
  so 2014 refuses with a clear error when that schema already holds a queue,
  and when the name would pass 63 bytes. The runtime starts with `migrate: false` and
  gets DML, never CREATE. pg-boss uses the process's own postgres.js pool, so
  it opens no connections and uses no LISTEN.
- **Queues.** Four `exclusive` queues (one queued or active job per singleton
  key): `opengeni-control`, `opengeni-lifecycle`, `opengeni-browser` on
  control workers, `opengeni-turn` on turn workers.
- **Steps.** A workflow is a chain of step jobs sharing a `pg:` run id
  (`apps/worker/src/orchestrator/jobs/definitions.ts`). Each step calls the
  same activity function in the activity Context with that call's Temporal
  options: both engines read one definition, `WORKFLOW_ACTIVITY_OPTIONS`
  (`@opengeni/core/workflow-activity-options`), which the Temporal workflows
  pass to `proxyActivities` and `ORCHESTRATOR_STEP_POLICIES` converts to
  pg-boss units. `apps/worker/test/orchestrator-job-workflow-pin.test.ts`
  fails when a workflow sets options inline or a ported workflow file
  changes without its port. Each step completes its job and sends the
  next in one transaction fenced on job id and attempt. The last job carries
  the outcome that `describe()` reads.
- **Id reuse.** The singleton key is the workflow id. `ALLOW_DUPLICATE`
  rejects while a run is queued or active; `REJECT_DUPLICATE` uses a
  deterministic first-job id (UUIDv5), so it also rejects after the run
  finished while pg-boss keeps the job (7 days); rejections raise the same
  `WorkflowExecutionAlreadyStartedError` the start sites handle.
- **Retries and timeouts.** `maximumAttempts` becomes `retryLimit`,
  intervals become exponential `retryDelay`/`retryDelayMax`, start-to-close
  is a local timer, heartbeat timeout a local watchdog plus pg-boss
  `heartbeatSeconds`. A step that handles exhaustion itself gets one extra
  attempt so a lost last attempt still runs its failure handling.
  pg-boss fails a timed-out or heartbeat-lost job only in its per-queue
  monitor pass, which runs every 30 s (`monitorIntervalSeconds`, claimed in
  the database so one control worker runs it per interval). A step whose
  worker died or ignores cancellation is retried at most about 30 s after
  its heartbeat or start-to-close timeout. Measured on PostgreSQL 17 with a
  wake-dispatcher step that stops heartbeating (15 s heartbeat timeout): the
  retry started 28 s after the first attempt (478 s with the earlier 600 s
  interval). One idle control worker with its job lanes ran 2.4 statements
  and 65 WAL bytes per second (1.8 and 4 before); the difference is the
  monitor pass, which runs once per interval for the whole deployment.
  A database outage or failover longer than a step's heartbeat timeout has
  the same effect: pg-boss judges heartbeats by its own timestamps, so its
  first monitor pass afterwards retries every heartbeating step whose
  touches failed, while the first attempt may still run. As with a Temporal
  heartbeat-timeout retry this is accepted: activities already tolerate a
  retry next to a silent attempt, and the first attempt's settle is fenced
  to the attempt it fetched.
- **Wake dispatcher.** A dispatch request while a run is active queues one
  follow-up run (requests coalesce into a queued run), which may start while
  a stalled run is still active. Temporal overlaps too: a heartbeat-timeout
  retry starts while the silent attempt may still run, and the maintenance
  workflow dispatches independently. Overlap is harmless because every
  dispatch claims outbox rows through the fenced claim path, so a wake is
  delivered by one claim; serial runs would need a dedicated queue for one
  workflow type.
- **Wakes.** A job a process starts or advances wakes that process's lane
  after commit. A due job for a lane the process does not run (an API start,
  or a turn worker starting a control job) sends a hint on
  `opengeni_orchestrator_job` instead, and the processes running that lane
  fetch at once. The hint only triggers a normal fetch; without it, idle
  lanes poll every 1–2 s. Measured on PostgreSQL 17, an API-started job with
  a separate control worker went from start to handler in p50/p95 13/34 ms
  (1,265/1,959 ms when only the idle poll found it).
- **Unknown steps.** All job types share the lane queues, so during a rolling
  deploy an older worker can fetch a step only newer workers have. It puts
  the job back unchanged, attempts intact, to start 60 s later, records the
  first put-back in the job's output (`putBackSince`) and logs it. It does
  not wake its own lane, so the other workers' polls find the job first.
  The stuck-work checker reports a job still put back after 10 min as
  `job_unknown_step`, and a lane fails it 24 h after the first put-back
  ("No running worker has step …").
- **Crons.** The internal Temporal Schedules (file-upload reaper, session
  storage maintenance) become pg-boss crons with the same ids and periods
  when Postgres is primary, and the Temporal Schedules are deleted; they are
  recreated when Temporal is primary again.
- **Starts.** `createOrchestratorWorkflowFacade` gives start sites a
  Temporal-shaped `client.workflow` (start, signalWithStart, getHandle,
  describe), so API and worker start code is shared between engines.
- **Payloads and retention.** Payloads are workflow inputs only (ids,
  enums, timestamps). Finished jobs are deleted after 7 days, queued jobs
  expire after 30.

### 2.4 User schedules

A task's owner and scheduler state live in `scheduled_task_orchestration`
(migration 2015, workspace-scoped like the task); a task without a row is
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
- **Clock revision.** Applying a schedule stores the task's clock revision
  ([scheduled-task-access.md](scheduled-task-access.md), read in the same
  statement as the schedule) as `applied_clock_revision`, and every fire of
  that schedule carries it, as a Temporal Schedule's action does. Once a
  timing edit or pause commits, a fire of the replaced schedule is obsolete
  at admission, whether it was queued before the edit or ticked before the
  synchronizer applied it. Applying a new revision also drops an occurrence
  buffered behind a running fire (`BUFFER_ONE`): started later, it would
  carry the new revision. Temporal keeps such a start across an update and
  starts it with the new action, so on Temporal it still runs; a sync at
  the same revision keeps the buffer on both.
- **Tick** (control workers). Claims due claims rows with `SKIP LOCKED`,
  then per task, in its workspace scope, locks the row, runs one scheduler
  pass and enqueues each start as `scheduledTaskFireWorkflow` under
  Temporal's action workflow id (`<schedule id>-workflow-<UTC second>Z`,
  REJECT_DUPLICATE) in the same transaction. It ticks every second and
  sooner when the next fire is due sooner. While ticks fail (a database
  outage, a missing table) it waits twice as long after each failure, up to
  30 s, logging the first failure as an error, then a warning with the
  running count, and one info line when a tick succeeds again.
- **Sync** (API). Same shape and advisory lock as the Temporal synchronizer:
  process what is due under the old schedule, then apply the update, as a
  Temporal Schedule update does. Deleting a task removes its rows.
  A new task's registration commits with the task row (the schedule
  outbox), so a create that stops before its sync still gets its row from
  the lifecycle pump; the sweep alone would not find a task with neither a
  row nor a Temporal Schedule. A pending handover or an unreachable Temporal
  keeps the saved write for reconciliation; Temporal's `RESOURCE_EXHAUSTED`
  undoes it and fails the request, except a pause, which is kept and reconciled
  ([scheduled-task-access.md](scheduled-task-access.md)).
- **Handover.** The API moves each task between a Temporal Schedule and its
  row, from its sync and from a 30 s sweep, every step its own transaction
  under the task's schedule writer lock, recorded in the row and safe to
  repeat. Each sweep pass lists a bounded number of pages of candidates and
  the next pass resumes after the last one listed, wrapping to the start, so
  tasks whose move keeps failing do not hold back the ones after them.
  Temporal to Postgres: pause the schedule (deferring while a SKIP or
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
  (select count(*) from opengeni_jobs.job where state in ('created', 'retry', 'active')) as jobs;
```

**Rollback** flips `OPENGENI_ORCHESTRATOR` back to `temporal`. The marker
keeps the Postgres engine draining what it owns (`DRAIN=auto`); do not set
`DRAIN=false` until the Postgres-owned drain check is 0. Schedules move back
once no Postgres-primary API ran a sweep for two minutes. Then
`orchestrator-workspace-engine.ts marker clear` removes the marker; it
refuses while a Postgres-primary process ran in the last two minutes (saying
when it was seen and when to retry) or the Postgres-owned drain check is
above 0. `DRAIN=auto` processes stop the
engine at their next check (within 30 s) unless workspaces are listed
(§3.1), including processes that started while the marker existed.
`DRAIN=true` processes keep it and write the marker again every 30 s: roll
them out with `DRAIN=auto` before clearing it. Only processes whose
settings run the engine write the marker, so a cleared marker stays cleared
while none runs. Without the marker the missing-drain-phase warning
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

Migrations 2013–2017 only add tables and the pg-boss schema, with no
SECURITY DEFINER routine, so the previous release runs beside this one on
the same database.

### 3.1 Per-workspace selection

With the deployment default `OPENGENI_ORCHESTRATOR=temporal`, single
workspaces can run on the Postgres engine, both engines side by side in the
same processes. The list is the table `orchestrator_workspace_engines`
(migration 2016): per workspace the target `engine`, the move `state`
(`moving`, `settled`) and `effective_at`. It changes without a deploy, only
through the operator script (no public API or UI):

```sh
OPENGENI_MAINTENANCE_DATABASE_URL=… bun scripts/operator/orchestrator-workspace-engine.ts move <workspaceId> postgres
OPENGENI_MAINTENANCE_DATABASE_URL=… bun scripts/operator/orchestrator-workspace-engine.ts status [workspaceId]
OPENGENI_MAINTENANCE_DATABASE_URL=… bun scripts/operator/orchestrator-workspace-engine.ts move <workspaceId> temporal
```

`status` starts with the deployment's primary engine and whether the
cutover marker exists, e.g. `primary: temporal · cutover marker: present`.
While a process with `OPENGENI_ORCHESTRATOR=postgres` runs (it registers
and deregisters when it stops) it reads `primary: postgres`. Postgres stays
primary for 2 minutes after the last one was seen (covering one killed
before it deregistered), so in that rollback window the line says when that
was and when Temporal is primary again if none runs:
`primary: postgres (a Postgres-primary process was seen <time>; temporal
from <time> if none runs)`, and `move` refuses with the time to retry
after. It then prints the row, the processes a waiting move to Postgres is still
waiting for (a process without the engine is expected for two check
intervals, 60 s, after the move: its next check starts the engine and the
engine's first list read records it; only after that does `status` point at
its start warnings), and what is left on the engine the workspace moves away from:
Temporal sessions handing over and Temporal schedules (target `postgres`), or
Postgres sessions, unprocessed turns, schedules and unfinished jobs (target
`temporal`), with why a `moving` row has not settled. `move` refuses an id
not found in the workspaces table and any move under a global Postgres
primary; moving an unlisted workspace to Temporal changes nothing. Ids are
case-insensitive. Usage errors exit 2 (a malformed id prints one line naming
it, other mistakes the usage), refusals and failures exit 1 with one
line on stderr; the script uses `OPENGENI_DB_SCHEMA` like the services.
`status` always ends with the live processes by role (how many run the
engine, how many run with `DRAIN=false`) and their releases; when the engine
should run (the marker exists or a workspace is listed), also one line per
process whose engine is not running. `move … postgres` refuses while no
process is registered.

**Process registry.** Every API and worker process of this release
registers in `orchestrator_processes` (migration 2017): role, release,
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
cannot tell them apart reliably (connection names say which service, not
which release), so this is a rollout rule, not a check. The script
refuses a move to Postgres while a live process runs with `DRAIN=false` (it
would never start the engine). With a global Postgres primary the list is
ignored (every workspace already runs on Postgres), so there is no
per-workspace rollback under it.

**Routing.** Each process re-reads the list every 5 s and keeps its last
view if a read fails, routing new work by that view meanwhile. Once its
last successful read is more than 60 s old, a
Temporal peek reads the list again first (one read shared by every peek
waiting on it) and is fenced only if its workspace is listed; only if that
read fails too does it fail closed, fencing every workspace's peeks until a
read succeeds. A database blip with nothing listed therefore writes no
fence rows. New work of a workspace whose row has engine
`postgres` and `effective_at` in the past, or engine `temporal` and
`effective_at` still ahead (a move back not in effect yet), goes to
Postgres: session starts
and wakes, turns, background jobs (by the job input's `workspaceId`, or
`target.workspaceId` for a background-command credential renewal; a move
counts a workspace's jobs by the same rule) and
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
any of them sets `effective_at` 10 s (two routing refreshes) ahead (a
compare-and-set), so no process routes the workspace to Postgres before
every process fences its sessions, and every process, having read the row
by then, switches at that same moment on the database clock; a read that
started before the move was visible never counts. A process whose engine fails to start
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

**Moving out (rollback).** `move … temporal` takes effect 10 s later, at
the same moment in every process (at once when it cancels a move to
Postgres that is still waiting for acknowledgements); until then the sweeps
leave the workspace alone. A move to the other engine while the current
one's switch time is still ahead is refused with one line (`switches to
Postgres at <time>; retry after that.`): processes that read the move switch
at that time, so changing it then would let them switch at different
moments. The
sweeps hand over Postgres-owned sessions and schedules as they go idle,
while Postgres keeps running its queued jobs and their next steps. The
session sweep pages through Postgres-owned sessions within the same 10 s
per beat (8 sessions at a time), so 1,000 idle sessions flip in one beat
(2.7 s), where they took 20 beats (about 10 min) with one page of 50 per
beat; a busy session is asked to hand over and flips on a later pass. A
delayed workflow start (a job at its first step, never attempted, due more
than a minute later, such as a browser recording's deletion six hours out)
does not hold the move: the migration sweep hands it to Temporal one job at
a time. A run that has already started is not a delayed start, even when its
next step repeats the first: every later step's job is marked `continued`,
so a background-command credential renewal waiting for its next check stays
on Postgres and the move waits until it ends (when its background commands
end). Only workflows marked `restartSafe`, the stateless session-title and
video reconcile loops, are handed over between their passes, starting over
from their input on Temporal. It parks the job in one statement (`start_after` `infinity`, with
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

**Edges.** An in-flight job finishes on the engine it started on. A start
routed by workspace first describes its workflow id on the other engine and
is refused as a duplicate while a run is open there, as within one engine,
so a run that outlives a move (a recording deletion the recovery sweep
starts again, for one) never gets a second run beside it. A worker whose
engine does not run (a move back settled, so the workspace is not listed
any more) looks a `REJECT_DUPLICATE` id up in the job schema's retained
history (one index probe per queue on `opengeni_job_singleton_latest`, not
a read of every retained run of the id) before starting it on Temporal, so
the day's failed rig image rebuild does not run again on the next turn; so
does an API, for its own
`REJECT_DUPLICATE` starts with or without a workspace (a retried agent
publish move after a rollback from a Postgres primary). Only two starts
of one id on both sides of the switch would race (the one routed by the old
view still waiting on its lookup while the other looks up, finds nothing and
starts), so while a workspace is listed (any engine or state) its routed
starts of one workflow id run one at a time: each holds a transaction-level
advisory lock on the id across its route decision, its lookup and its
start, and picks its engine under the lock, so whichever comes second finds
the first one's run. The job engine's lookup and start run in the lock's
transaction, so a fenced start uses exactly one pool connection (it works
with `OPENGENI_API_DATABASE_POOL_MAX=1`), at most 4 at a time per process. A
start waiting more than 10 s for a slot, a pool connection or the lock fails
and is retried by its caller; a holder idle in its transaction for 60 s is
cut off. Every routed or tracked start has 30 s from its route decision
(for a fenced start, from taking the lock) to reach its engine: its
Temporal requests carry that deadline, since a Temporal request has none of
its own and can hang, and a start not sent by then fails, retryably. A
fenced start therefore can no longer land once its lock could be cut.
Starts of unlisted workspaces take no lock and no connection, and a move
takes no lock. A start that passed
the unlisted check before its process read the move is covered the other
way: each process counts its unfenced routed starts, and its plain Temporal
starts before its engine runs, while they are in flight. A routing read that
finds a waiting move acknowledges it only once those in flight then have
ended (it waits up to 3 s, else registers without the move and tries again
at the next read, logging a warning once). Only a move it has not yet
acknowledged waits: a held read keeps the moves the process already
acknowledged. A process that starts its engine in place acknowledges no
move until its starts go through the routed client (its plain Temporal
client does not see a move); that read then waits for the plain starts
still in flight. A worker routes its starts as soon as its in-place job
starter is open; its job lanes, schedule tick and internal schedules start
after it and are retried on their own at each check, and it acknowledges
moves once they have started. Until a process routes its starts (its
engine not started, still opening, failing to start, or `DRAIN=false`), its
start of work of a workspace its own last check found held (on Postgres,
acknowledged to switch there, or moving back and not settled, since its
Postgres work may still run) fails with a retryable
`OrchestratorWorkspaceStartsNotReadyError` instead of going to Temporal,
and the video, title and recording sweeps and the next turn's rig refresh
start it again. The exception is a background-command credential renewal:
its workflow id belongs to one turn attempt, and only that attempt's
finalization starts it, so it starts at once, on Temporal while the starts
are not routed here. For a held workspace it first looks its id up in the
retained history and is refused as its policy would refuse that run on one
engine (open or completed), so a retried finalization does not start it on
Temporal beside its run on Postgres during a move either way (a routed
start looks it up on Temporal). A move still waiting for
acknowledgement is not held: it cannot switch before this process
acknowledges it, after its tracked Temporal starts, so those go to
Temporal. The switch comes 10 s after every process acknowledged. A start
that hangs holds the acknowledgement until its deadline at most: past it
the start can no longer land, and the 10 s before the switch cover a
request the server was still finishing. The
per-workspace work count reads the session and dispatch tables by workspace
and the job table through pg-boss's index of live jobs (filtered by the
engine's queue names, never the retained history), and runs only while a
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
Per control worker that is the pg-boss lane fetches (1.5 per second over its
lanes), the schedule tick (1 per second), the coordinator's due scan (about
1 per second), the routing refresh (every 5 s), the dispatch purge and stale
dispatch checks, and the 30 s registration, owned and overdue work and
marker checks; the 60 s stuck-work checker and the 30 s migration sweep
(one process at a time, under its advisory lock) come on top. A turn worker
polls its turn dispatches (1 per second), its pg-boss lane and the routing.
Each process also keeps one Temporal connection and one LISTEN connection,
and a worker's engine pool holds at most 10 connections in a control worker
and 3 in a turn worker, opened on demand
(`OPENGENI_ORCHESTRATOR_CONTROL_POOL_MAX`,
`OPENGENI_ORCHESTRATOR_TURN_POOL_MAX`).

## 4. Interface and code map

`@opengeni/orchestrator` has three entry points. The main one does not load
pg-boss or the schedule engine; processes import the other two lazily, only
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
the lanes of a role; a workflow is `(data) => JobStepDefinition`, built from
`next`, `done`, `failed`. `OrchestratorJobs` and
`createOrchestratorWorkflowFacade` start jobs. `workflows` is the
application's catalogue: each workflow type's lane, first step and policy.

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
| Migrations | `packages/db/drizzle/2011_*` (sessions), `2012_*` (pg-boss), `2013_*` (schedules), `2014_*` (per-workspace list), `2015_*` (process registry), `2016_*` (session-list hints) |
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

**Logs.** Plain logs print only the message, and structured logs publish
only reviewed attribute names, so every orchestrator log line carries its
ids, counts and error descriptions in the message as `key=value`
(`orchestratorLogMessage`). A job step's error shows only its class and
failure code (`error=Error/processing_failed`), since its message can carry
user or provider content; pg-boss keeps the message on the job. Other
errors (in logs, readiness reasons and the operator script) are described
by `describeOrchestratorError`: the reason PostgreSQL or the driver gave
plus its SQLSTATE, never a failed statement or its parameters, which can
carry a turn's encoded failure.
`packages/orchestrator/test/log-attributes.test.ts` fails on any
orchestrator log call passing an attribute the projection drops.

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

`lost_dispatch` starts at zero on control and turn workers. Only the winner of
the fenced transition to `lost` counts it (lease sweep, stuck-work repair or
heartbeat timeout). A local lease timeout alone is not that transition. As with
other process counters, losses before the first scrape or during process loss
can be missed; the dispatch rows are authoritative within retention.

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
last lease interval; one session's failure is logged and counted only. A claim
or turn pickup that gets no answer for a lease (a dropped connection without a
reset) counts as failed: the worker tries again on another connection, gives
back whatever a late answer brings, and stays unready until one succeeds. A turn
worker with no free slot has no pickup to try, so an earlier one no longer
counts.

**Connections.** One LISTEN connection per process
(`application_name` `<service>:orchestrator-listen`, runs only `LISTEN`), and
the engine's own pool for claims, lease renewals, releases, dispatch insert,
pickup and completion, sweeps and hint flushes, so they never queue behind
activities on the shared pool: at most `OPENGENI_ORCHESTRATOR_CONTROL_POOL_MAX`
(10) connections in a control worker (with 5, the bench's loops queued for
it: `wake_to_loop` p50 0.9 s instead of 9 ms) and
`OPENGENI_ORCHESTRATOR_TURN_POOL_MAX` (3) in a turn worker (its
`dispatch_to_start` is the same as with 10). Its connections open
only when the coordinator or turn runner runs and close after 30 s idle.
pg-boss and activities use the shared pool.

**Runbook.**

| Symptom | Check | Action |
| --- | --- | --- |
| Messages accepted, no turn starts | `due_sessions`, `coordinator_seen_seconds` | Control workers not running the Postgres engine: check they run this release with `DRAIN=auto` (`orchestrator-workspace-engine.ts status` lists the processes) |
| Turns queued, not started | turn backlog gauges, turn worker readiness | Turn workers saturated or not running the engine |
| `lost_dispatch` rising | turn worker restarts, `turn_renew_error`, worker logs with `outcome: "released"` | Workers dying or losing the database; turns recover through `recoverDispatch`. Without restarts, a slow database can also make a healthy worker release an attempt whose quiescence receipt or claim is stuck (see [run lifecycle](run-lifecycle.md)) |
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
| `job_overdue` | a pg-boss job waits past its start time on a queue with no live active job (no lane takes it) | 5 min | wake this process's lanes for their queues (`wake`) | the lanes fetch through pg-boss as always |
| `job_active_expired` | an active pg-boss job is past its expiry or heartbeat deadline and the supervisor did not expire it | 2 min (pg-boss expires a queue every 30 s) | run pg-boss's own supervise pass for the queue (`supervise`) | pg-boss fails or retries it; settling is fenced to the fetched attempt, so the dead worker cannot complete it |
| `job_unknown_step` | a waiting pg-boss job has been put back by workers without its step since longer than the grace (its output's `putBackSince`; each put-back moves `start_after`, so `job_overdue` never sees it) | 10 min | none (`no_local_repair`): no running release has the step; the job lane fails it 24 h after the first put-back | only reported |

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
| `job_overdue` | lanes for that queue; with `reason=no_local_repair`, the turn workers |
| `job_active_expired` | the worker that held the job; pg-boss supervise errors |
| `job_unknown_step` | the log line "has no step definition here; put back" for the workflow type and step; whether a release with that step still runs, or a rollout stalled or was rolled back |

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
`orchestrator_turn_dispatches_running_idx` (30 buffers). The job check is 6
statements (3 on pg-boss's `job_i14`, each after a catalog lookup of the job
table; median 4 ms with the first two; on a loaded shared 4-CPU host the
third, `job_unknown_step`, took the healthy-jobs test's median from 7–18 ms
to 19–55 ms), the schedule check 1 on
`scheduled_task_orchestration_claims_due_idx` (1 ms); repairs add one
statement per kind that has items. Once a minute per scope, fleet-wide.

**Limits.** `job_overdue` on the turn queue and schedules on a process
without a tick have no local repair: the checker runs on control workers,
and turn lanes already poll every 1–2 s, so an overdue turn job means no
turn worker runs its lane (the persistent alert is the signal). Schedules in
a handover between engines (`handover_pending`) are not checked: the API's
handover sweep retries them every 30 s, and the Postgres-owned drain check
(§3) and `orchestrator-workspace-engine.ts status` (§3.1) count them.

## 6. Why our own engine

We reviewed the Postgres-backed workflow libraries before keeping this
engine:

- **Absurd:** no fencing; its docs allow brief overlapping execution of a
  task.
- **DBOS Transact** (MIT): cross-node recovery without the paid Conductor
  means detecting dead executors ourselves; steps may run more than once;
  it needs deterministic replay and its own schema.
- **pgflow:** tied to Supabase.
- **Graphile Worker:** recovery of crashed workers is in the paid Pro only.
- **Vercel Workflow (Postgres World):** needs a compiler plus a
  deterministic VM.
- **pg-boss for turn dispatch:** no fencing tokens, so an expired job that
  is retried while the old worker still runs executes twice.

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
- **pg-boss** carries what fits it (idempotent step chains and crons) and
  stays off turns and session loops, which need fencing.
