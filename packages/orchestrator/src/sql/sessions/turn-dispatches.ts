import type { Database } from "@opengeni/db";
import { rawRows } from "@opengeni/db/raw-rows";
import { sql } from "drizzle-orm";
import { sendOrchestratorHint } from "../../wake/hints";
import {
  ORCHESTRATOR_CANCEL_CHANNEL,
  ORCHESTRATOR_DISPATCH_CHANNEL,
  ORCHESTRATOR_WAKE_CHANNEL,
} from "./channels";
import { ms, nullableNumber } from "./session-rows";

// ---------------------------------------------------------------------------
// Turn dispatch (§2.2)

export type OrchestratorDispatchState =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "lost";

export type OrchestratorTurnDispatchRow = {
  id: string;
  attemptId: string;
  sessionId: string;
  accountId: string;
  workspaceId: string;
  workflowId: string;
  workflowRunId: string;
  coordinatorEpoch: number;
  taskQueue: string;
  state: OrchestratorDispatchState;
  input: unknown;
  result: unknown;
  failure: unknown;
  workerLeaseOwner: string | null;
  heartbeatDetails: unknown;
  cancelRequested: boolean;
  outcomeProcessed: boolean;
  queuedAtMs: number;
  startedAtMs: number | null;
  finishedAtMs: number | null;
  cancelRequestedAtMs: number | null;
  nowMs: number;
};

type DispatchSqlRow = {
  id: string;
  attempt_id: string;
  session_id: string;
  account_id: string;
  workspace_id: string;
  workflow_id: string;
  workflow_run_id: string;
  coordinator_epoch: number;
  task_queue: string;
  state: OrchestratorDispatchState;
  input: unknown;
  result: unknown;
  failure: unknown;
  worker_lease_owner: string | null;
  heartbeat_details: unknown;
  cancel_requested: boolean;
  outcome_processed: boolean;
  queued_at_ms: number;
  started_at_ms: number | null;
  finished_at_ms: number | null;
  cancel_requested_at_ms: number | null;
  now_ms: number;
};

const DISPATCH_COLUMNS = sql.join(
  [
    sql.raw(`d.id, d.attempt_id, d.session_id, d.account_id, d.workspace_id, d.workflow_id,
      d.workflow_run_id, d.coordinator_epoch::float8 as coordinator_epoch, d.task_queue, d.state,
      d.input, d.result, d.failure, d.worker_lease_owner, d.heartbeat_details,
      (d.cancel_requested_at is not null) as cancel_requested,
      (d.outcome_processed_at is not null) as outcome_processed,
      (extract(epoch from now()) * 1000)::float8 as now_ms`),
    ms("d.queued_at"),
    ms("d.started_at"),
    ms("d.finished_at"),
    ms("d.cancel_requested_at"),
  ],
  sql`, `,
);

function dispatchRow(row: DispatchSqlRow): OrchestratorTurnDispatchRow {
  return {
    id: row.id,
    attemptId: row.attempt_id,
    sessionId: row.session_id,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    workflowId: row.workflow_id,
    workflowRunId: row.workflow_run_id,
    coordinatorEpoch: Number(row.coordinator_epoch),
    taskQueue: row.task_queue,
    state: row.state,
    input: row.input,
    result: row.result,
    failure: row.failure,
    workerLeaseOwner: row.worker_lease_owner,
    heartbeatDetails: row.heartbeat_details,
    cancelRequested: row.cancel_requested === true,
    outcomeProcessed: row.outcome_processed === true,
    queuedAtMs: Number(row.queued_at_ms),
    startedAtMs: nullableNumber(row.started_at_ms),
    finishedAtMs: nullableNumber(row.finished_at_ms),
    cancelRequestedAtMs: nullableNumber(row.cancel_requested_at_ms),
    nowMs: Number(row.now_ms),
  };
}

/**
 * A turn settled: bump the session's settled counter and, when no loop holds
 * the session (it parked while the turn ran), make it due and wake a
 * coordinator, which re-attaches and processes the outcome.
 */
const settleWake = (alias: string) =>
  sql.raw(`settled as (
      update orchestrator_sessions s set dispatch_settled_seq = s.dispatch_settled_seq + 1,
        next_wake_at = case when s.lease_owner is null then now() else s.next_wake_at end
      where s.session_id in (select session_id from ${alias}) and s.backend = 'postgres'
      returning s.session_id, s.task_queue, s.lease_owner)`);

/** Wake hint: the owning loop re-reads; other coordinators claim unless it is leased. */
export function hintSessionWake(
  db: Database,
  input: { sessionId: string; taskQueue: string; leased: boolean },
): void {
  sendOrchestratorHint(db, ORCHESTRATOR_WAKE_CHANNEL, {
    sessionId: input.sessionId,
    taskQueue: input.taskQueue,
    leased: input.leased,
  });
}

/** Dispatch hint: queued turns for turn workers, outcomes for the watching loop. */
function hintDispatch(
  db: Database,
  input: { id: string; session_id: string; task_queue: string; state: string },
): void {
  sendOrchestratorHint(db, ORCHESTRATOR_DISPATCH_CHANNEL, {
    id: input.id,
    sessionId: input.session_id,
    taskQueue: input.task_queue,
    state: input.state,
  });
}

/**
 * Queue one turn for the turn workers. Fenced by the session lease: a loop
 * whose epoch or lease is stale inserts nothing and gets false.
 */
export async function insertOrchestratorTurnDispatch(
  db: Database,
  input: {
    id: string;
    attemptId: string;
    sessionId: string;
    workflowRunId: string;
    epoch: number;
    owner: string;
    /** The coordinator's lease length; dispatching renews the lease. */
    leaseMs: number;
    /** Turn queue (`<base>-turns`). */
    taskQueue: string;
    input: unknown;
  },
): Promise<boolean> {
  // The insert writes the session row (renewing its lease) in the same
  // statement. A concurrent rollback flip, which needs an expired lease and
  // no open dispatch, then either commits first (the epoch moved, nothing is
  // inserted) or re-reads the renewed lease after this commits and fails, so
  // the two can never both succeed.
  const rows = await rawRows<{ id: string; session_id: string; task_queue: string; state: string }>(
    db,
    sql`with s as (
      update orchestrator_sessions set
        lease_expires_at = greatest(lease_expires_at, now() + ${input.leaseMs} * interval '1 millisecond')
      where session_id = ${input.sessionId}::uuid and epoch = ${input.epoch}
        and lease_owner = ${input.owner} and backend = 'postgres'
      returning session_id, account_id, workspace_id, workflow_id, epoch),
    ins as (
      insert into orchestrator_turn_dispatches (id, attempt_id, session_id, account_id, workspace_id,
        workflow_id, workflow_run_id, coordinator_epoch, task_queue, input)
      select ${input.id}::uuid, ${input.attemptId}::uuid, s.session_id, s.account_id, s.workspace_id,
        s.workflow_id, ${input.workflowRunId}, s.epoch, ${input.taskQueue}, ${JSON.stringify(input.input)}::jsonb
      from s
      returning id, session_id, task_queue, state)
    select ins.id, ins.session_id, ins.task_queue, ins.state from ins`,
  );
  for (const row of rows) hintDispatch(db, row);
  return rows.length > 0;
}

export async function readOrchestratorTurnDispatch(
  db: Database,
  id: string,
): Promise<OrchestratorTurnDispatchRow | null> {
  const [row] = await rawRows<DispatchSqlRow>(
    db,
    sql`select ${DISPATCH_COLUMNS} from orchestrator_turn_dispatches d where d.id = ${id}::uuid`,
  );
  return row ? dispatchRow(row) : null;
}

/** Several dispatches at once (the session loops' outcome poll). */
export async function readOrchestratorTurnDispatches(
  db: Database,
  ids: readonly string[],
): Promise<OrchestratorTurnDispatchRow[]> {
  if (ids.length === 0) return [];
  const rows = await rawRows<DispatchSqlRow>(
    db,
    // `= any(array(...))`: a primary-key lookup per id. An `in (select ...)`
    // over the jsonb elements is planned as a hash join that reads the whole
    // table (about 600 blocks per poll at a few thousand rows).
    sql`select ${DISPATCH_COLUMNS} from orchestrator_turn_dispatches d
      where d.id = any(array(select value::uuid from jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)))`,
  );
  return rows.map(dispatchRow);
}

/** A session's dispatch whose outcome no loop has processed (at most one). */
export async function findUnprocessedOrchestratorTurnDispatch(
  db: Database,
  sessionId: string,
): Promise<OrchestratorTurnDispatchRow | null> {
  const [row] = await rawRows<DispatchSqlRow>(
    db,
    sql`select ${DISPATCH_COLUMNS} from orchestrator_turn_dispatches d
      where d.session_id = ${sessionId}::uuid and d.outcome_processed_at is null
      order by d.queued_at desc limit 1`,
  );
  return row ? dispatchRow(row) : null;
}

export async function markOrchestratorTurnDispatchProcessed(
  db: Database,
  input: { id: string; sessionId: string },
  /** The loop's claim: refused (false) once another claim or a flip moved the epoch. */
  fence?: { epoch: number; owner: string },
): Promise<boolean> {
  const fenced = fence
    ? sql`and exists (select 1 from orchestrator_sessions s
        where s.session_id = d.session_id and s.epoch = ${fence.epoch}
          and s.lease_owner = ${fence.owner} and s.backend = 'postgres')`
    : sql``;
  // The session id lets every plan use the unprocessed index's key instead
  // of filtering every unprocessed dispatch. The outer select sees the
  // snapshot before the update, so `already` means a loop processed the
  // outcome earlier (a retry of this same call).
  const [row] = await rawRows<{ updated: boolean; already: boolean }>(
    db,
    sql`with up as (
      update orchestrator_turn_dispatches d set outcome_processed_at = now(), updated_at = now()
      where d.id = ${input.id}::uuid and d.session_id = ${input.sessionId}::uuid
        and d.outcome_processed_at is null ${fenced}
      returning d.id)
    select exists (select 1 from up) as updated,
      exists (select 1 from orchestrator_turn_dispatches d
        where d.id = ${input.id}::uuid and d.outcome_processed_at is not null ${fenced}) as already`,
  );
  if (!fence) return true;
  return row?.updated === true || row?.already === true;
}

/**
 * Take the oldest queued turn of a turn queue and start it under this
 * worker's lease.
 */
export async function pickupOrchestratorTurnDispatch(
  db: Database,
  input: { taskQueue: string; owner: string; leaseMs: number },
): Promise<OrchestratorTurnDispatchRow | null> {
  const [row] = await pickupOrchestratorTurnDispatches(db, { ...input, limit: 1 });
  return row ?? null;
}

/**
 * Take up to `limit` queued turns of one queue, oldest first, in one
 * statement (a worker passes its free slots). Rows locked by another
 * worker's pickup are skipped.
 */
export async function pickupOrchestratorTurnDispatches(
  db: Database,
  input: { taskQueue: string; owner: string; leaseMs: number; limit: number },
): Promise<OrchestratorTurnDispatchRow[]> {
  if (input.limit <= 0) return [];
  const rows = await rawRows<DispatchSqlRow>(
    db,
    sql`with next as (
      select id from orchestrator_turn_dispatches
      where state = 'queued' and task_queue = ${input.taskQueue}
      order by queued_at limit ${input.limit}
      for update skip locked)
    update orchestrator_turn_dispatches d set state = 'running', worker_lease_owner = ${input.owner},
      worker_lease_expires_at = now() + ${input.leaseMs} * interval '1 millisecond',
      started_at = now(), heartbeat_at = now(), updated_at = now()
    from next where d.id = next.id
    returning ${DISPATCH_COLUMNS}`,
  );
  return rows.map(dispatchRow).sort((a, b) => a.queuedAtMs - b.queuedAtMs);
}

/** Only for the just-returned pickup batch, before any activity was invoked.
 * A concurrent TRY_CANCEL has already abandoned its outcome; never requeue it. */
export async function releaseUnstartedDispatches(
  db: Database,
  owner: string,
  ids: string[],
): Promise<void> {
  if (!ids.length) return;
  const released = await rawRows<{
    id: string;
    session_id: string;
    task_queue: string;
    state: string;
  }>(
    db,
    sql`
    update orchestrator_turn_dispatches set
      state = case when cancel_requested_at is null then 'queued' else 'cancelled' end,
      finished_at = case when cancel_requested_at is null then null else now() end,
      failure = case when cancel_requested_at is null then null else '{"kind":"cancelled","message":"Activity cancelled"}'::jsonb end,
      worker_lease_owner = null, worker_lease_expires_at = null, started_at = null,
      heartbeat_at = null, updated_at = now()
    where id in (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})
      and state = 'running' and worker_lease_owner = ${owner}
    returning id, session_id, task_queue, state`,
  );
  for (const row of released) hintDispatch(db, row);
}

/**
 * Renew the leases of the turns one worker runs and persist their latest
 * heartbeat details. Returns the rows still held, each with whether
 * cancellation was requested; a missing row was declared lost.
 */
export async function renewOrchestratorTurnDispatchLeases(
  db: Database,
  input: {
    owner: string;
    leaseMs: number;
    dispatches: Array<{ id: string; heartbeatDetails?: unknown; heartbeat: boolean }>;
  },
): Promise<Array<{ id: string; cancelRequested: boolean }>> {
  if (input.dispatches.length === 0) return [];
  const held = JSON.stringify(
    input.dispatches.map((d) => ({
      id: d.id,
      details: d.heartbeatDetails === undefined ? null : d.heartbeatDetails,
      has_details: d.heartbeatDetails !== undefined,
      heartbeat: d.heartbeat,
    })),
  );
  const rows = await rawRows<{ id: string; cancel_requested: boolean }>(
    db,
    sql`update orchestrator_turn_dispatches d set
      worker_lease_expires_at = now() + ${input.leaseMs} * interval '1 millisecond',
      heartbeat_details = case when held.has_details then held.details else d.heartbeat_details end,
      heartbeat_at = case when held.heartbeat then now() else d.heartbeat_at end
    from jsonb_to_recordset(${held}::jsonb) as held(id uuid, details jsonb, has_details boolean, heartbeat boolean)
    where d.id = held.id and d.state = 'running' and d.worker_lease_owner = ${input.owner}
    returning d.id, (d.cancel_requested_at is not null) as cancel_requested`,
  );
  return rows.map((row) => ({ id: row.id, cancelRequested: row.cancel_requested === true }));
}

/**
 * Record a running turn's outcome. Only the lease owner of a running row can
 * settle it; anything else (the sweeper declared it lost) returns null.
 */
export async function completeOrchestratorTurnDispatch(
  db: Database,
  input: {
    id: string;
    /**
     * The dispatch's session. Every running row also sits in the unprocessed
     * index, which a plan may pick for this update while its statistics say
     * it is nearly empty: keyed by the session, that costs one index entry
     * instead of every unprocessed dispatch.
     */
    sessionId: string;
    owner: string;
    state: "completed" | "failed" | "cancelled" | "lost";
    result?: unknown;
    failure?: unknown;
  },
): Promise<{ cancelRequestedAtMs: number | null; finishedAtMs: number } | null> {
  const [row] = await rawRows<{
    cancel_requested_at_ms: number | null;
    finished_at_ms: number;
    id: string;
    session_id: string;
    task_queue: string;
    state: string;
    session_task_queue: string | null;
    session_unleased: boolean | null;
  }>(
    db,
    sql`with up as (
      update orchestrator_turn_dispatches set state = ${input.state},
        result = ${input.result === undefined ? null : JSON.stringify(input.result)}::jsonb,
        failure = ${input.failure === undefined ? null : JSON.stringify(input.failure)}::jsonb,
        worker_lease_owner = null, worker_lease_expires_at = null,
        finished_at = now(), updated_at = now()
      where id = ${input.id}::uuid and session_id = ${input.sessionId}::uuid
        and state = 'running' and worker_lease_owner = ${input.owner}
      returning id, session_id, task_queue, state, cancel_requested_at, finished_at),
    ${settleWake("up")}
    select (extract(epoch from up.cancel_requested_at) * 1000)::float8 as cancel_requested_at_ms,
      (extract(epoch from up.finished_at) * 1000)::float8 as finished_at_ms,
      up.id, up.session_id, up.task_queue, up.state,
      (select settled.task_queue from settled limit 1) as session_task_queue,
      (select settled.lease_owner is null from settled limit 1) as session_unleased
    from up`,
  );
  if (row) {
    hintDispatch(db, row);
    // A parked session (no loop holds it) was made due: wake a coordinator.
    if (row.session_unleased === true && row.session_task_queue) {
      hintSessionWake(db, {
        sessionId: row.session_id,
        taskQueue: row.session_task_queue,
        leased: false,
      });
    }
  }
  return row
    ? {
        cancelRequestedAtMs: nullableNumber(row.cancel_requested_at_ms),
        finishedAtMs: Number(row.finished_at_ms),
      }
    : null;
}

/**
 * TRY_CANCEL: the session loop stops observing the turn. A queued turn is
 * cancelled outright; a running one is asked to stop (NOTIFY plus the flag
 * its next lease renewal reads). The loop has abandoned the outcome, so it is
 * marked processed.
 */
export async function requestOrchestratorTurnCancel(
  db: Database,
  id: string,
  /** The loop's claim: refused (false) once another claim or a flip moved the epoch. */
  fence?: { epoch: number; owner: string },
): Promise<boolean> {
  const fenced = fence
    ? sql`and exists (select 1 from orchestrator_sessions s
        where s.session_id = orchestrator_turn_dispatches.session_id and s.epoch = ${fence.epoch}
          and s.lease_owner = ${fence.owner} and s.backend = 'postgres')`
    : sql``;
  const rows = await rawRows<{ id: string }>(
    db,
    sql`with up as (
      update orchestrator_turn_dispatches set
        cancel_requested_at = coalesce(cancel_requested_at, now()),
        outcome_processed_at = coalesce(outcome_processed_at, now()),
        state = case when state = 'queued' then 'cancelled' else state end,
        finished_at = case when state = 'queued' then now() else finished_at end,
        failure = case when state = 'queued'
          then '{"kind":"cancelled","message":"Activity cancelled"}'::jsonb else failure end,
        updated_at = now()
      where id = ${id}::uuid ${fenced}
      returning id)
    select up.id from up`,
  );
  for (const row of rows) sendOrchestratorHint(db, ORCHESTRATOR_CANCEL_CHANNEL, { id: row.id });
  return rows.length > 0;
}

/**
 * Housekeeping: running turns whose worker lease expired become `lost` (the
 * session loop turns that into the heartbeat-timeout failure), and processed
 * turns past the retention window are removed. The purge takes up to
 * `purgeLimit` rows per statement, oldest first through the processed index,
 * and repeats while a batch comes back full, up to `maxBatches` statements.
 * Processed rows keep their payloads until they are deleted: dropping them
 * earlier is a non-HOT update that writes more WAL than it frees.
 */
export async function sweepOrchestratorTurnDispatches(
  db: Database,
  input: {
    retentionMs: number;
    purgeLimit: number;
    /** Purge statements per call while batches come back full (default 1). */
    maxBatches?: number;
    /**
     * Declare expired running turns lost (default true). The caller passes
     * false until its own database connectivity was healthy for a full turn
     * lease, so runners that lost the database for a while renew first.
     */
    markLost?: boolean;
    /** The loss update commits independently of the subsequent retention purge. */
    onLost?: (count: number) => void;
  },
): Promise<{ lost: string[]; purged: number; backlogged: boolean }> {
  const lost =
    input.markLost === false
      ? []
      : await rawRows<{
          id: string;
          session_id: string;
          task_queue: string;
          state: string;
          session_task_queue: string | null;
          session_unleased: boolean | null;
        }>(
          db,
          sql`with up as (
      update orchestrator_turn_dispatches d set state = 'lost', finished_at = now(),
        worker_lease_owner = null, worker_lease_expires_at = null, updated_at = now()
      where d.state = 'running' and d.worker_lease_expires_at < now()
      returning d.id, d.session_id, d.task_queue, d.state),
    woke as (
      update orchestrator_sessions s set next_wake_at = least(coalesce(s.next_wake_at, now()), now()),
        dispatch_settled_seq = s.dispatch_settled_seq + 1
      where s.session_id in (select session_id from up) and s.backend = 'postgres'
      returning s.session_id, s.task_queue, s.lease_owner)
    select up.id, up.session_id, up.task_queue, up.state,
      woke.task_queue as session_task_queue, woke.lease_owner is null as session_unleased
    from up left join woke on woke.session_id = up.session_id`,
        );
  if (lost.length) input.onLost?.(lost.length);
  for (const row of lost) {
    hintDispatch(db, row);
    if (row.session_unleased === true && row.session_task_queue) {
      hintSessionWake(db, {
        sessionId: row.session_id,
        taskQueue: row.session_task_queue,
        leased: false,
      });
    }
  }
  const maxBatches = Math.max(1, input.maxBatches ?? 1);
  let backlogged = false;
  let purged = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const rows = await rawRows<{ id: string }>(
      db,
      sql`delete from orchestrator_turn_dispatches where id in (
        select id from orchestrator_turn_dispatches
        where outcome_processed_at is not null
          and outcome_processed_at < now() - ${input.retentionMs} * interval '1 millisecond'
          and state not in ('queued', 'running')
        order by outcome_processed_at
        limit ${input.purgeLimit})
      returning id`,
    );
    purged += rows.length;
    if (rows.length < input.purgeLimit) break;
    if (batch === maxBatches - 1) backlogged = true;
  }
  return { lost: lost.map((row) => row.id), purged, backlogged };
}

/** Queued turns of one turn queue (the backlog metric's SQL source). */
export async function orchestratorTurnBacklog(
  db: Database,
  taskQueue: string,
): Promise<{ queued: number; oldestQueuedAgeMs: number | null }> {
  const [row] = await rawRows<{ queued: number; oldest_ms: number | null }>(
    db,
    sql`select count(*)::float8 as queued,
      (extract(epoch from (now() - min(queued_at))) * 1000)::float8 as oldest_ms
    from orchestrator_turn_dispatches where state = 'queued' and task_queue = ${taskQueue}`,
  );
  return {
    queued: Number(row?.queued ?? 0),
    oldestQueuedAgeMs: nullableNumber(row?.oldest_ms),
  };
}
