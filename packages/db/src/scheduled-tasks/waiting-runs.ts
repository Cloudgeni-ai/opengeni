import { sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import {
  evaluateSessionControl,
  evaluateSessionControls,
} from "../session-control/effective-control";
import type { WorkspaceControlRow } from "../session-control/types";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { settleScheduledTaskRunInTransaction } from "./runs";

/** The recorded skip of a waiting run whose schedule fired again before it could start. */
export const SCHEDULED_RUN_REPLACED_BY_NEWER_RUN = "scheduled_replaced_by_newer_run";

/** How many of a schedule's newest runs one occurrence looks at, and replaces at most. */
const WAITING_RUN_SCAN = 100;
const WAITING_RUN_LIMIT = 10;

export type ReplaceableWaitingScheduledRun = {
  accountId: string;
  workspaceId: string;
  taskId: string;
  /** The occurrence that replaces it. */
  newerRunId: string;
  runId: string;
  sessionId: string;
  turnId: string;
};

/** Parked until a model account or a sandbox is free, with no attempt running. */
const turnParkedOnCapacity = sql`turn.active_attempt_id is null and (
  turn.status = 'waiting_capacity'
  or (turn.status = 'recovering'
    and turn.metadata #>> '{sandboxCapacityWaitV1,executionGeneration}'
      = turn.execution_generation::text))`;

/**
 * A run that is only waiting for capacity, in a chat where nothing else would
 * be lost by ending that wait. Expects `run`, `session` and `turn`.
 *
 * A turn whose model already answered or called a tool has started and is
 * never replaced; a request the provider refused before any output has not.
 * A turn or chat holding anyone else's input, or other work, is left alone. A
 * chat made for this one run may hold the task's own goal; a shared one may not.
 */
const runOnlyWaitsForCapacity = sql`
  run.status = 'dispatched' and run.trigger_type = 'scheduled'
  and turn.scheduled_task_run_id = run.id
  and ${turnParkedOnCapacity}
  and session.status <> 'cancelled' and session.archived_at is null
  and session.content_archive_state is null and not session.compact_requested
  and session.input_wait_until is null and session.admission_block is null
  and not exists (select 1 from session_events event
    where event.workspace_id = turn.workspace_id and event.turn_id = turn.id
      and event.type in ('agent.message.delta', 'agent.message.completed',
        'agent.reasoning.delta', 'agent.toolCall.created', 'agent.toolCall.output',
        'agent.model.usage'))
  and not exists (select 1 from session_turns other
    where other.workspace_id = session.workspace_id and other.session_id = session.id
      and other.id <> turn.id
      and other.status in ('queued', 'running', 'recovering', 'waiting_capacity', 'requires_action'))
  and not exists (select 1 from session_system_updates update_row
    where update_row.workspace_id = session.workspace_id and update_row.session_id = session.id
      and update_row.state = 'pending')
  and not exists (select 1 from session_system_updates delivered
    where delivered.workspace_id = turn.workspace_id and delivered.delivered_turn_id = turn.id
      and delivered.scheduled_task_run_id is distinct from run.id)
  and not exists (select 1 from sessions child
    where child.workspace_id = session.workspace_id and child.parent_session_id = session.id)
  and ((session.metadata ->> 'scheduledTaskRunMode' = 'new_session_per_run'
      and session.metadata ->> 'scheduledTaskRunId' = run.id::text)
    or (coalesce(cardinality(session.awaiting_connection_keys), 0) = 0
      and not exists (select 1 from session_goals goal
        where goal.workspace_id = session.workspace_id and goal.session_id = session.id
          and goal.status = 'active')))`;

/** `run` came before the newer occurrence of the same schedule. The strict
 * order means of two occurrences at most the older one is ever replaced. */
function olderThanRun(input: { workspaceId: string; taskId: string; newerRunId: string }) {
  return sql`(run.created_at, run.id) < (select newer.created_at, newer.id
    from scheduled_task_runs newer
    where newer.workspace_id = ${input.workspaceId}::uuid and newer.id = ${input.newerRunId}::uuid
      and newer.task_id = ${input.taskId}::uuid and newer.trigger_type = 'scheduled')`;
}

/**
 * The older runs of a schedule that only wait for capacity, which a newer
 * occurrence replaces. Advisory: each is decided again under its chat's locks
 * by {@link skipReplacedWaitingRunInTransaction}. Runs in a paused chat wait
 * for a person instead and are left out here, so they cost no lock.
 */
export async function listReplaceableWaitingScheduledRuns(
  db: Database,
  input: { workspaceId: string; taskId: string; newerRunId: string },
): Promise<ReplaceableWaitingScheduledRun[]> {
  return await withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const rows = await rawRows<{
      account_id: string;
      run_id: string;
      session_id: string;
      turn_id: string;
    }>(
      tx,
      sql`
      select run.account_id, run.id as run_id, session.id as session_id, turn.id as turn_id
      from (select recent.* from scheduled_task_runs recent
        where recent.workspace_id = ${input.workspaceId}::uuid
          and recent.task_id = ${input.taskId}::uuid
        order by recent.created_at desc limit ${WAITING_RUN_SCAN}) run
      join sessions session
        on session.workspace_id = run.workspace_id and session.id = run.session_id
      join session_turns turn
        on turn.workspace_id = session.workspace_id and turn.id = session.active_turn_id
      where ${olderThanRun(input)} and ${runOnlyWaitsForCapacity}
      order by run.created_at, run.id
      limit ${WAITING_RUN_LIMIT}`,
    );
    if (rows.length === 0) return [];
    const controls = await evaluateSessionControls(
      tx,
      input.workspaceId,
      rows.map((row) => row.session_id),
      { lock: "none" },
    );
    return rows
      .filter((row) => controls.get(row.session_id)?.state === "active")
      .map((row) => ({
        ...input,
        accountId: row.account_id,
        runId: row.run_id,
        sessionId: row.session_id,
        turnId: row.turn_id,
      }));
  });
}

/**
 * Record a waiting run as skipped because a newer occurrence of its schedule
 * replaces it, or return false when it started, settled or changed meanwhile.
 * Holds the workspace control, session, turn and run locks a claim needs, so
 * the caller can stop its parked turn in the same transaction. The run is
 * settled first: the turn's own ending then has nothing left to record.
 */
export async function skipReplacedWaitingRunInTransaction(
  tx: Database,
  input: ReplaceableWaitingScheduledRun & { controlLockTimeoutMs: number },
): Promise<boolean> {
  const control: WorkspaceControlRow = await lockWorkspaceInferenceControl(
    tx,
    input.workspaceId,
    "update",
    { lockTimeoutMs: input.controlLockTimeoutMs },
  );
  await lockSessionEventWriteRows(tx, {
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    sessionIds: [input.sessionId],
    turnIds: [input.turnId],
  });
  const [waiting] = await rawRows<{ id: string }>(
    tx,
    sql`
    select run.id
    from scheduled_task_runs run
    join sessions session
      on session.workspace_id = run.workspace_id and session.id = run.session_id
    join session_turns turn
      on turn.workspace_id = session.workspace_id and turn.id = session.active_turn_id
    where run.workspace_id = ${input.workspaceId}::uuid and run.id = ${input.runId}::uuid
      and run.task_id = ${input.taskId}::uuid
      and session.id = ${input.sessionId}::uuid and turn.id = ${input.turnId}::uuid
      and ${olderThanRun(input)} and ${runOnlyWaitsForCapacity}
    for update of run`,
  );
  if (!waiting) return false;
  const effective = await evaluateSessionControl(tx, input.workspaceId, input.sessionId, {
    workspaceControl: control,
  });
  if (effective.state !== "active") return false;
  await settleScheduledTaskRunInTransaction(tx, {
    workspaceId: input.workspaceId,
    runId: input.runId,
    sessionId: input.sessionId,
    triggerEventId: null,
    status: "skipped",
    error: SCHEDULED_RUN_REPLACED_BY_NEWER_RUN,
  });
  return true;
}

/**
 * In a chat parked on capacity by a turn that can't be replaced (someone
 * else's message, say), a schedule's occurrences wait as undelivered input.
 * Keep only the newest: older ones of the same task are recorded as skipped
 * and withdrawn. Returns their update ids. Call under the session lock.
 */
export async function supersedeWaitingScheduledOccurrencesInTransaction(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    taskId: string;
    newerRunId: string;
  },
): Promise<string[]> {
  const older = await rawRows<{ update_id: string; run_id: string }>(
    tx,
    sql`
    select update_row.id as update_id, run.id as run_id
    from sessions session
    join session_turns turn
      on turn.workspace_id = session.workspace_id and turn.id = session.active_turn_id
    join session_system_updates update_row
      on update_row.workspace_id = session.workspace_id and update_row.session_id = session.id
    join scheduled_task_runs run
      on run.workspace_id = session.workspace_id and run.id = update_row.scheduled_task_run_id
    where session.workspace_id = ${input.workspaceId}::uuid
      and session.id = ${input.sessionId}::uuid
      and ${turnParkedOnCapacity}
      and update_row.state = 'pending' and update_row.kind = 'scheduled_occurrence'
      and run.task_id = ${input.taskId}::uuid and run.trigger_type = 'scheduled'
      and run.status = 'dispatched' and ${olderThanRun(input)}
    order by run.id
    for update of run`,
  );
  if (older.length === 0) return [];
  for (const row of older) {
    await settleScheduledTaskRunInTransaction(tx, {
      workspaceId: input.workspaceId,
      runId: row.run_id,
      sessionId: input.sessionId,
      triggerEventId: null,
      status: "skipped",
      error: SCHEDULED_RUN_REPLACED_BY_NEWER_RUN,
    });
  }
  const updateIds = older.map((row) => row.update_id).sort();
  await tx.execute(sql`
    update session_system_updates set state = 'superseded'
    where workspace_id = ${input.workspaceId}::uuid and session_id = ${input.sessionId}::uuid
      and state = 'pending'
      and id in (${sql.join(
        updateIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`);
  return updateIds;
}
