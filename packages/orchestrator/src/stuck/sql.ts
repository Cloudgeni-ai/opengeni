import { sql, type SQL } from "drizzle-orm";
import { type Database } from "@opengeni/db";
import { rawRows } from "@opengeni/db/raw-rows";
import { ORCHESTRATOR_JOB_PUT_BACK_SINCE, orchestratorJobRows } from "../sql/sessions";

/**
 * Detection and repair statements of the stuck-work checker
 * (docs/postgres-orchestrator.md §5, "Stuck work"). Each detection reads one
 * partial index of the engine's own tables (named on each statement) and
 * returns at most `limit` rows, oldest first. Each repair is one statement
 * that makes the same state change as the engine's normal path for that
 * state, compare-and-set on what the detection observed, so it changes
 * nothing once the normal path (or another checker) got there first. No
 * repair runs work: it frees, wakes or declares lost, and the normal fenced
 * claim, pickup or tick does the rest.
 */

const ms = (value: number) => sql`${Math.max(0, Math.round(value))} * interval '1 millisecond'`;
const ageMs = (column: string) =>
  sql.raw(`(extract(epoch from (now() - ${column})) * 1000)::float8`);

// ---------------------------------------------------------------------------
// Sessions (orchestrator_sessions, migration 2011)

export type StuckSessionRow = {
  sessionId: string;
  workspaceId: string;
  taskQueue: string;
  epoch: number;
  leaseOwner: string | null;
  overdueMs: number;
};

type SessionSql = {
  session_id: string;
  workspace_id: string;
  task_queue: string;
  epoch: number;
  lease_owner: string | null;
  overdue_ms: number;
};

const sessionRow = (row: SessionSql): StuckSessionRow => ({
  sessionId: row.session_id,
  workspaceId: row.workspace_id,
  taskQueue: row.task_queue,
  epoch: Number(row.epoch),
  leaseOwner: row.lease_owner,
  overdueMs: Number(row.overdue_ms),
});

/**
 * Due sessions no loop claimed for `graceMs` (the claim poll runs every
 * second). Reads `orchestrator_sessions_due_idx` for one control queue; a
 * parked session's future or 'infinity' timer is not due and never matches.
 */
export async function findStuckDueSessions(
  db: Database,
  input: { taskQueue: string; graceMs: number; limit: number },
): Promise<StuckSessionRow[]> {
  const rows = await rawRows<SessionSql>(
    db,
    sql`select session_id, workspace_id, task_queue, epoch::float8 as epoch, lease_owner,
        ${ageMs("next_wake_at")} as overdue_ms
      from orchestrator_sessions
      where backend = 'postgres' and task_queue = ${input.taskQueue}
        and lease_owner is null and next_wake_at is not null
        and next_wake_at <= now() - ${ms(input.graceMs)}
      order by next_wake_at
      limit ${input.limit}`,
  );
  return rows.map(sessionRow);
}

/**
 * Session leases expired for more than `graceMs` that no takeover claimed
 * (healthy coordinators take them over within a sweep interval). Reads
 * `orchestrator_sessions_leased_idx` (the queue's live loops).
 */
export async function findStuckExpiredSessionLeases(
  db: Database,
  input: { taskQueue: string; graceMs: number; limit: number },
): Promise<StuckSessionRow[]> {
  const rows = await rawRows<SessionSql>(
    db,
    sql`select session_id, workspace_id, task_queue, epoch::float8 as epoch, lease_owner,
        ${ageMs("lease_expires_at")} as overdue_ms
      from orchestrator_sessions
      where backend = 'postgres' and task_queue = ${input.taskQueue}
        and lease_owner is not null and lease_expires_at < now() - ${ms(input.graceMs)}
      order by lease_expires_at
      limit ${input.limit}`,
  );
  return rows.map(sessionRow);
}

/**
 * Free expired leases, as a loop that gives its lease back does
 * (`abandonOrchestratorSessionLease`): no owner, due now. Compare-and-set on
 * the observed epoch and owner and on the lease still being expired past the
 * grace, so a renewal or a takeover that committed first wins and this
 * changes nothing. The old owner's every write is fenced on its owner and
 * epoch, so it cannot act on the session again; the next claim (epoch + 1)
 * re-runs the loop from durable state.
 */
export async function releaseStuckSessionLeases(
  db: Database,
  input: { sessions: StuckSessionRow[]; graceMs: number },
): Promise<Array<{ sessionId: string; taskQueue: string }>> {
  const held = input.sessions
    .filter((row) => row.leaseOwner !== null)
    .map((row) => ({ session_id: row.sessionId, epoch: row.epoch, owner: row.leaseOwner }));
  if (held.length === 0) return [];
  const rows = await rawRows<{ session_id: string; task_queue: string }>(
    db,
    sql`with held as (
      select * from jsonb_to_recordset(${JSON.stringify(held)}::jsonb)
        as h(session_id uuid, epoch bigint, owner text)),
    up as (
      update orchestrator_sessions s set lease_owner = null, lease_expires_at = null,
        next_wake_at = least(coalesce(s.next_wake_at, now()), now()), updated_at = now()
      from held
      where s.session_id = held.session_id and s.epoch = held.epoch
        and s.lease_owner = held.owner and s.backend = 'postgres'
        and s.lease_expires_at < now() - ${ms(input.graceMs)}
      returning s.session_id, s.task_queue)
    select session_id, task_queue from up`,
  );
  return rows.map((row) => ({ sessionId: row.session_id, taskQueue: row.task_queue }));
}

// ---------------------------------------------------------------------------
// Turn dispatches (orchestrator_turn_dispatches, migration 2011)

export type StuckDispatchRow = {
  dispatchId: string;
  sessionId: string;
  workspaceId: string;
  taskQueue: string;
  state: string;
  workerLeaseOwner: string | null;
  overdueMs: number;
};

type DispatchSql = {
  id: string;
  session_id: string;
  workspace_id: string;
  task_queue: string;
  state: string;
  worker_lease_owner: string | null;
  overdue_ms: number;
};

const dispatchRow = (row: DispatchSql): StuckDispatchRow => ({
  dispatchId: row.id,
  sessionId: row.session_id,
  workspaceId: row.workspace_id,
  taskQueue: row.task_queue,
  state: row.state,
  workerLeaseOwner: row.worker_lease_owner,
  overdueMs: Number(row.overdue_ms),
});

/**
 * Running turns whose worker lease expired more than `graceMs` ago and that
 * no sweeper declared lost (the sweep runs every 5 s). Reads
 * `orchestrator_turn_dispatches_running_idx` (every running turn).
 */
export async function findStuckExpiredTurnLeases(
  db: Database,
  input: { graceMs: number; limit: number },
): Promise<StuckDispatchRow[]> {
  const rows = await rawRows<DispatchSql>(
    db,
    sql`select id, session_id, workspace_id, task_queue, state, worker_lease_owner,
        ${ageMs("worker_lease_expires_at")} as overdue_ms
      from orchestrator_turn_dispatches
      where state = 'running' and worker_lease_expires_at < now() - ${ms(input.graceMs)}
      order by worker_lease_expires_at
      limit ${input.limit}`,
  );
  return rows.map(dispatchRow);
}

/**
 * Declare those turns lost: the sweeper's statement
 * (`sweepOrchestratorTurnDispatches`) restricted to these rows and to the
 * lease still being expired past the grace. Only a running row changes, so a
 * worker whose completion committed first keeps its outcome, and a worker
 * that completes afterwards is refused (completion requires `running` and
 * its lease). The session loop turns `lost` into the heartbeat-timeout
 * failure; the turn is never run again from here.
 */
export async function markStuckTurnsLost(
  db: Database,
  input: { dispatchIds: string[]; graceMs: number },
): Promise<
  Array<{
    id: string;
    sessionId: string;
    taskQueue: string;
    sessionTaskQueue: string | null;
    sessionUnleased: boolean;
  }>
> {
  if (input.dispatchIds.length === 0) return [];
  const rows = await rawRows<{
    id: string;
    session_id: string;
    task_queue: string;
    session_task_queue: string | null;
    session_unleased: boolean | null;
  }>(
    db,
    sql`with up as (
      update orchestrator_turn_dispatches d set state = 'lost', finished_at = now(),
        worker_lease_owner = null, worker_lease_expires_at = null, updated_at = now()
      where d.id = any(array(select value::uuid from jsonb_array_elements_text(${JSON.stringify(input.dispatchIds)}::jsonb)))
        and d.state = 'running' and d.worker_lease_expires_at < now() - ${ms(input.graceMs)}
      returning d.id, d.session_id, d.task_queue),
    woke as (
      update orchestrator_sessions s set next_wake_at = least(coalesce(s.next_wake_at, now()), now()),
        dispatch_settled_seq = s.dispatch_settled_seq + 1
      where s.session_id in (select session_id from up) and s.backend = 'postgres'
      returning s.session_id, s.task_queue, s.lease_owner)
    select up.id, up.session_id, up.task_queue, woke.task_queue as session_task_queue,
      woke.lease_owner is null as session_unleased
    from up left join woke on woke.session_id = up.session_id`,
  );
  return rows.map((row) => ({
    id: row.id,
    sessionId: row.session_id,
    taskQueue: row.task_queue,
    sessionTaskQueue: row.session_task_queue,
    sessionUnleased: row.session_unleased === true,
  }));
}

/**
 * Settled turns whose outcome no loop processed for `graceMs` while their
 * session has no loop and is not due: the settle wake that should have made
 * it due was lost (or the run that owned it closed without processing it).
 * The normal path never leaves this state: settlement makes an unleased
 * session due in the same statement, and a loop processes an outcome before
 * it parks. Reads `orchestrator_turn_dispatches_unprocessed_idx` (open
 * dispatches) and the session row by primary key.
 */
export async function findStuckUnwokenOutcomes(
  db: Database,
  input: { taskQueue: string; graceMs: number; limit: number },
): Promise<StuckDispatchRow[]> {
  const rows = await rawRows<DispatchSql>(
    db,
    sql`select d.id, d.session_id, d.workspace_id, d.task_queue, d.state, d.worker_lease_owner,
        ${ageMs("d.finished_at")} as overdue_ms
      from orchestrator_turn_dispatches d
      join orchestrator_sessions s on s.session_id = d.session_id
      where d.outcome_processed_at is null and d.state not in ('queued', 'running')
        and d.finished_at < now() - ${ms(input.graceMs)}
        and s.backend = 'postgres' and s.task_queue = ${input.taskQueue}
        and s.lease_owner is null and (s.next_wake_at is null or s.next_wake_at > now())
      order by d.finished_at
      limit ${input.limit}`,
  );
  return rows.map(dispatchRow);
}

/**
 * Make those sessions due, as a settlement does for a parked session
 * (`settleWake`). Only while the session still has no loop and is not due,
 * and the outcome is still unprocessed. The next claim (epoch + 1)
 * re-attaches to the dispatch and processes its outcome once: marking it
 * processed is fenced on that claim's epoch.
 */
export async function wakeStuckOutcomeSessions(
  db: Database,
  input: { sessionIds: string[] },
): Promise<Array<{ sessionId: string; taskQueue: string }>> {
  if (input.sessionIds.length === 0) return [];
  const rows = await rawRows<{ session_id: string; task_queue: string }>(
    db,
    sql`update orchestrator_sessions s set next_wake_at = now(), updated_at = now()
      where s.session_id = any(array(select value::uuid from jsonb_array_elements_text(${JSON.stringify(input.sessionIds)}::jsonb)))
        and s.backend = 'postgres' and s.lease_owner is null
        and (s.next_wake_at is null or s.next_wake_at > now())
        and exists (select 1 from orchestrator_turn_dispatches d
          where d.session_id = s.session_id and d.outcome_processed_at is null
            and d.state not in ('queued', 'running'))
      returning s.session_id, s.task_queue`,
  );
  return rows.map((row) => ({ sessionId: row.session_id, taskQueue: row.task_queue }));
}

/**
 * Queued turns older than `graceMs` on a turn queue where no turn worker
 * holds a live lease: no worker is taking that queue's turns. A saturated
 * queue (workers busy with long turns) holds live leases and never matches.
 * Reads `orchestrator_turn_dispatches_queued_idx` and the running index.
 */
export async function findStuckQueuedTurns(
  db: Database,
  input: {
    taskQueue: string;
    graceMs: number;
    /**
     * A running turn whose lease lapsed less than this long ago still holds
     * its slot (a late renewal, not a lost turn: turn_lease_expired's grace),
     * so the queue counts as saturated.
     */
    leaseLapseMs: number;
    limit: number;
  },
): Promise<StuckDispatchRow[]> {
  const rows = await rawRows<DispatchSql>(
    db,
    sql`select d.id, d.session_id, d.workspace_id, d.task_queue, d.state, d.worker_lease_owner,
        ${ageMs("d.queued_at")} as overdue_ms
      from orchestrator_turn_dispatches d
      where d.state = 'queued' and d.task_queue = ${input.taskQueue}
        and d.queued_at < now() - ${ms(input.graceMs)}
        and not exists (select 1 from orchestrator_turn_dispatches r
          where r.state = 'running' and r.task_queue = d.task_queue
            and r.worker_lease_expires_at > now() - ${ms(input.leaseLapseMs)})
      order by d.queued_at
      limit ${input.limit}`,
  );
  return rows.map(dispatchRow);
}

/**
 * Running turns whose cancellation was requested more than `graceMs` ago and
 * whose worker still renews the lease: the abort never reached the turn.
 * Reads the running index.
 */
export async function findStuckCancelledTurns(
  db: Database,
  input: { graceMs: number; limit: number },
): Promise<StuckDispatchRow[]> {
  const rows = await rawRows<DispatchSql>(
    db,
    sql`select id, session_id, workspace_id, task_queue, state, worker_lease_owner,
        ${ageMs("cancel_requested_at")} as overdue_ms
      from orchestrator_turn_dispatches
      where state = 'running' and cancel_requested_at < now() - ${ms(input.graceMs)}
        and worker_lease_expires_at > now()
      order by cancel_requested_at
      limit ${input.limit}`,
  );
  return rows.map(dispatchRow);
}

// ---------------------------------------------------------------------------
// User schedules (scheduled_task_orchestration_claims, migration 2013)

/** The tick's longest claim (`scheduledTaskFireClaimQuery` accepts 5 to 600 seconds). */
const MAX_SCHEDULE_CLAIM_SECONDS = 600;

export type StuckScheduleRow = {
  taskId: string;
  workspaceId: string;
  overdueMs: number;
  /** The row's claim reaches past the longest claim a tick takes (a corrupt claim). */
  claimBeyondMax: boolean;
};

/**
 * Postgres-owned tasks whose next fire is more than `graceMs` past with no
 * live tick claim (the tick runs every second; a claim lasts 60 s), or with
 * a claim further ahead than any tick takes. Reads
 * `scheduled_task_orchestration_claims_due_idx`.
 */
export async function findStuckScheduleFires(
  db: Database,
  input: { graceMs: number; limit: number },
): Promise<StuckScheduleRow[]> {
  const rows = await rawRows<{
    task_id: string;
    workspace_id: string;
    overdue_ms: number;
    claim_beyond_max: boolean;
  }>(
    db,
    sql`select task_id::text as task_id, workspace_id::text as workspace_id,
        ${ageMs("next_fire_at")} as overdue_ms,
        coalesce(claim_until > now() + make_interval(secs => ${MAX_SCHEDULE_CLAIM_SECONDS}), false) as claim_beyond_max
      from scheduled_task_orchestration_claims
      where backend = 'postgres' and next_fire_at is not null
        and next_fire_at < now() - ${ms(input.graceMs)}
        and (claim_until is null or claim_until < now()
          or claim_until > now() + make_interval(secs => ${MAX_SCHEDULE_CLAIM_SECONDS}))
      order by next_fire_at, task_id
      limit ${input.limit}`,
  );
  return rows.map((row) => ({
    taskId: row.task_id,
    workspaceId: row.workspace_id,
    overdueMs: Number(row.overdue_ms),
    claimBeyondMax: row.claim_beyond_max === true,
  }));
}

/**
 * Drop claims that reach past the longest claim a tick takes, so the next
 * tick can claim the task. The tick still locks the task's row in its
 * workspace scope, re-checks it, and starts each nominal time under a
 * deterministic workflow id (REJECT_DUPLICATE), so a fire starts once.
 */
export async function clearStuckScheduleClaims(
  db: Database,
  input: { taskIds: string[]; graceMs: number },
): Promise<string[]> {
  if (input.taskIds.length === 0) return [];
  const rows = await rawRows<{ task_id: string }>(
    db,
    sql`update scheduled_task_orchestration_claims c set claim_until = null, updated_at = now()
      where c.task_id = any(array(select value::uuid from jsonb_array_elements_text(${JSON.stringify(input.taskIds)}::jsonb)))
        and c.backend = 'postgres' and c.next_fire_at < now() - ${ms(input.graceMs)}
        and c.claim_until > now() + make_interval(secs => ${MAX_SCHEDULE_CLAIM_SECONDS})
      returning c.task_id::text as task_id`,
  );
  return rows.map((row) => row.task_id);
}

// ---------------------------------------------------------------------------
// pg-boss jobs (migration 2012's schema)

export type StuckJobRow = {
  jobId: string;
  queue: string;
  state: string;
  workflowType: string | null;
  workflowId: string | null;
  overdueMs: number;
};

type JobSql = {
  id: string;
  name: string;
  state: string;
  workflow_type: string | null;
  workflow_id: string | null;
  overdue_ms: number;
};

const jobRow = (row: JobSql): StuckJobRow => ({
  jobId: row.id,
  queue: row.name,
  state: row.state,
  workflowType: row.workflow_type,
  workflowId: row.workflow_id,
  overdueMs: Number(row.overdue_ms),
});

const jobRows = async (db: Database, query: (table: SQL) => SQL) =>
  (await orchestratorJobRows<JobSql>(db, query)).map(jobRow);

/**
 * The orchestrator's queue names (`ORCHESTRATOR_JOB_QUEUE_NAMES`, passed in so
 * this module does not load pg-boss) as a literal array, so the planner
 * prunes partitions and reads `job_i14` by name.
 */
const queueNames = (queues: readonly string[]) =>
  sql.raw(`array[${queues.map((name) => `'${name.replaceAll("'", "''")}'`).join(", ")}]::text[]`);

/**
 * Jobs waiting to start for more than `graceMs` on a queue where no job is
 * active within its expiry and heartbeat: no lane takes that queue (lanes
 * poll every 1 to 2 s). A lane busy with long jobs keeps live active jobs and
 * never matches. Reads pg-boss's `job_i14` (name, state, blocked, start_after).
 */
export async function findStuckOverdueJobs(
  db: Database,
  input: { queues: readonly string[]; graceMs: number; limit: number },
): Promise<StuckJobRow[]> {
  return await jobRows(
    db,
    (table) => sql`select j.id::text as id, j.name, j.state::text as state,
        j.data->>'workflowType' as workflow_type, j.data->>'workflowId' as workflow_id,
        ${ageMs("j.start_after")} as overdue_ms
      from ${table} j
      where j.name = any(${queueNames(input.queues)}) and j.state in ('created', 'retry') and not j.blocked
        and j.start_after < now() - ${ms(input.graceMs)}
        and not exists (select 1 from ${table} a
          where a.name = j.name and a.state = 'active'
            and a.started_on + a.expire_seconds * interval '1 second' > now()
            and (a.heartbeat_seconds is null
              or a.heartbeat_on + a.heartbeat_seconds * interval '1 second' > now()))
      order by j.start_after
      limit ${input.limit}`,
  );
}

/**
 * Waiting jobs that workers without their step have kept putting back for
 * more than `graceMs` (OrchestratorJobs.postpone records the first put-back
 * in the job's output). Each put-back moves start_after forward, so
 * findStuckOverdueJobs never sees them. Reads `job_i14`.
 */
export async function findStuckUnknownStepJobs(
  db: Database,
  input: { queues: readonly string[]; graceMs: number; limit: number },
): Promise<StuckJobRow[]> {
  // Only OrchestratorJobs.postpone writes this key, always as now()'s text.
  const since = `(j.output ->> '${ORCHESTRATOR_JOB_PUT_BACK_SINCE}')::timestamptz`;
  return await jobRows(
    db,
    (table) => sql`select j.id::text as id, j.name, j.state::text as state,
        j.data->>'workflowType' as workflow_type, j.data->>'workflowId' as workflow_id,
        ${ageMs(since)} as overdue_ms
      from ${table} j
      where j.name = any(${queueNames(input.queues)}) and j.state in ('created', 'retry')
        and jsonb_typeof(j.output) = 'object'
        and ${sql.raw(since)} < now() - ${ms(input.graceMs)}
      order by ${sql.raw(since)}
      limit ${input.limit}`,
  );
}

/**
 * Active jobs past their expiry or heartbeat deadline by more than `graceMs`
 * that pg-boss's supervisor has not failed (control workers supervise every
 * 30 s, but expire a queue's jobs only when its 600 s monitor claim is due).
 * Reads `job_i14`.
 */
export async function findStuckActiveJobs(
  db: Database,
  input: { queues: readonly string[]; graceMs: number; limit: number },
): Promise<StuckJobRow[]> {
  return await jobRows(
    db,
    (table) => sql`select j.id::text as id, j.name, j.state::text as state,
        j.data->>'workflowType' as workflow_type, j.data->>'workflowId' as workflow_id,
        (extract(epoch from (now() - least(
          j.started_on + j.expire_seconds * interval '1 second',
          coalesce(j.heartbeat_on + j.heartbeat_seconds * interval '1 second', 'infinity'::timestamptz)
        ))) * 1000)::float8 as overdue_ms
      from ${table} j
      where j.name = any(${queueNames(input.queues)}) and j.state = 'active'
        and (j.started_on + j.expire_seconds * interval '1 second' < now() - ${ms(input.graceMs)}
          or (j.heartbeat_seconds is not null
            and j.heartbeat_on + j.heartbeat_seconds * interval '1 second' < now() - ${ms(input.graceMs)}))
      order by j.started_on
      limit ${input.limit}`,
  );
}

/** Which of these jobs are still active (after an on-demand supervise pass). */
export async function stillActiveJobs(
  db: Database,
  input: { queues: readonly string[]; jobIds: string[] },
): Promise<Set<string>> {
  const { jobIds } = input;
  if (jobIds.length === 0 || input.queues.length === 0) return new Set();
  const rows = await jobRows(
    db,
    (table) => sql`select j.id::text as id, j.name, j.state::text as state,
        null::text as workflow_type, null::text as workflow_id, 0::float8 as overdue_ms
      from ${table} j
      where j.name = any(${queueNames(input.queues)}) and j.state = 'active'
        and j.id = any(array(select value::uuid from jsonb_array_elements_text(${JSON.stringify(jobIds)}::jsonb)))`,
  );
  return new Set(rows.map((row) => row.jobId));
}
