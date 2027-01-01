import { sql } from "drizzle-orm";
import { CAPACITY_WAIT_NOTICE_KEY, capacityWaitNoticeWithdrawal } from "../capacity-wait-attention";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import {
  evaluateSessionControl,
  evaluateSessionControls,
} from "../session-control/effective-control";
import type { WorkspaceControlRow } from "../session-control/types";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { appendSessionEvents } from "../sessions/event-append";
import { settleScheduledTaskRunInTransaction } from "./runs";

/** The recorded skip of a waiting run whose schedule fired again before it could start. */
export const SCHEDULED_RUN_REPLACED_BY_NEWER_RUN = "scheduled_replaced_by_newer_run";

/** How many of a schedule's newest runs one occurrence looks at, and replaces at most. */
const WAITING_RUN_SCAN = 100;
const WAITING_RUN_LIMIT = 10;

export type NewerScheduledOccurrence = {
  workspaceId: string;
  taskId: string;
  /** The occurrence that replaces the waiting ones. */
  newerRunId: string;
  /** The chat it is about to be delivered into, when that chat exists. */
  intoSessionId?: string | undefined;
};

export type ReplaceableWaitingScheduledRun = NewerScheduledOccurrence & {
  accountId: string;
  runId: string;
  sessionId: string;
  parentSessionId: string | null;
  turnId: string;
};

/** Parked until a model account or a sandbox is free, with no attempt running. */
const turnParkedOnCapacity = sql`turn.active_attempt_id is null and (
  turn.status = 'waiting_capacity'
  or (turn.status = 'recovering'
    and turn.metadata #>> '{sandboxCapacityWaitV1,executionGeneration}'
      = turn.execution_generation::text))`;

/** The chat was made for this one run. */
const chatIsTheRunsOwn = sql`(session.metadata ->> 'scheduledTaskRunMode' = 'new_session_per_run'
  and session.metadata ->> 'scheduledTaskRunId' = run.id::text)`;

/**
 * A run that is only waiting for capacity, in a chat where nothing else would
 * be lost by ending that wait. Expects `run`, `session` and `turn`.
 *
 * A turn whose model already answered or called a tool has started and is
 * never replaced; a request the provider refused before any output has not.
 * A turn or chat holding anyone else's input, or other work, is left alone. A
 * chat made for this one run may hold the task's own goal; a shared one may not.
 * In the chat the newer occurrence goes into, the schedule's own undelivered
 * occurrences are no reason to wait: that delivery withdraws them.
 */
const runOnlyWaitsForCapacity = (newer: NewerScheduledOccurrence) => sql`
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
      and update_row.state = 'pending'
      and not (update_row.kind = 'scheduled_occurrence'
        and update_row.session_id = ${newer.intoSessionId ?? null}::uuid
        and exists (select 1 from scheduled_task_runs undelivered
          where undelivered.workspace_id = update_row.workspace_id
            and undelivered.id = update_row.scheduled_task_run_id
            and undelivered.task_id = run.task_id and undelivered.trigger_type = 'scheduled'
            and undelivered.status = 'dispatched' and ${olderThanRun(newer, sql`undelivered`)})))
  and not exists (select 1 from session_system_updates delivered
    where delivered.workspace_id = turn.workspace_id and delivered.delivered_turn_id = turn.id
      and delivered.scheduled_task_run_id is distinct from run.id)
  and not exists (select 1 from sessions child
    where child.workspace_id = session.workspace_id and child.parent_session_id = session.id)
  and (${chatIsTheRunsOwn}
    or (coalesce(cardinality(session.awaiting_connection_keys), 0) = 0
      and not exists (select 1 from session_goals goal
        where goal.workspace_id = session.workspace_id and goal.session_id = session.id
          and goal.status = 'active')))`;

/** `run` (or another alias of it) came before the newer occurrence of the same schedule. The strict
 * order means of two occurrences at most the older one is ever replaced. */
function olderThanRun(input: NewerScheduledOccurrence, run = sql`run`) {
  return sql`(${run}.created_at, ${run}.id) < (select newer.created_at, newer.id
    from scheduled_task_runs newer
    where newer.workspace_id = ${input.workspaceId}::uuid and newer.id = ${input.newerRunId}::uuid
      and newer.task_id = ${input.taskId}::uuid and newer.trigger_type = 'scheduled')`;
}

/**
 * The older runs of a schedule that only wait for capacity, newest first,
 * which a newer occurrence replaces. Advisory: each is decided again under its chat's locks
 * by {@link skipReplacedWaitingRunInTransaction}. Runs in a paused chat wait
 * for a person instead and are left out here, so they cost no lock and never
 * use up the limit.
 */
export async function listReplaceableWaitingScheduledRuns(
  db: Database,
  input: NewerScheduledOccurrence,
): Promise<ReplaceableWaitingScheduledRun[]> {
  return await withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const rows = await rawRows<{
      account_id: string;
      run_id: string;
      session_id: string;
      parent_session_id: string | null;
      turn_id: string;
    }>(
      tx,
      sql`
      select run.account_id, run.id as run_id, session.id as session_id,
        session.parent_session_id, turn.id as turn_id
      from (select recent.* from scheduled_task_runs recent
        where recent.workspace_id = ${input.workspaceId}::uuid
          and recent.task_id = ${input.taskId}::uuid
        order by recent.created_at desc limit ${WAITING_RUN_SCAN}) run
      join sessions session
        on session.workspace_id = run.workspace_id and session.id = run.session_id
      join session_turns turn
        on turn.workspace_id = session.workspace_id and turn.id = session.active_turn_id
      where ${olderThanRun(input)} and ${runOnlyWaitsForCapacity(input)}
      order by run.created_at desc, run.id desc`,
    );
    if (rows.length === 0) return [];
    const controls = await evaluateSessionControls(
      tx,
      input.workspaceId,
      rows.map((row) => row.session_id),
      { lock: "none", omitMissing: true },
    );
    return rows
      .filter((row) => controls.get(row.session_id)?.state === "active")
      .slice(0, WAITING_RUN_LIMIT)
      .map((row) => ({
        ...input,
        accountId: row.account_id,
        runId: row.run_id,
        sessionId: row.session_id,
        parentSessionId: row.parent_session_id,
        turnId: row.turn_id,
      }));
  });
}

/**
 * Record a waiting run as skipped because a newer occurrence of its schedule
 * replaces it, or return false when it started, settled or changed meanwhile.
 * Holds the workspace control, session, turn and run locks a claim needs, so
 * the caller can stop its parked turn in the same transaction. The run is
 * settled first: the turn's own ending then has nothing left to record. In a
 * chat shared with later runs its unanswered prompt leaves the model's
 * history, so the next run does not carry out a skipped one as well. Only that
 * row does: the turn may also have written a summary of the chat so far.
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
    // The Stop that follows also locks the parent, so take both in lock order.
    sessionIds: [input.sessionId, ...(input.parentSessionId ? [input.parentSessionId] : [])],
    turnIds: [input.turnId],
  });
  const [waiting] = await rawRows<{ own_chat: boolean | null }>(
    tx,
    sql`
    select ${chatIsTheRunsOwn} as own_chat
    from scheduled_task_runs run
    join sessions session
      on session.workspace_id = run.workspace_id and session.id = run.session_id
    join session_turns turn
      on turn.workspace_id = session.workspace_id and turn.id = session.active_turn_id
    where run.workspace_id = ${input.workspaceId}::uuid and run.id = ${input.runId}::uuid
      and run.task_id = ${input.taskId}::uuid
      and session.id = ${input.sessionId}::uuid and turn.id = ${input.turnId}::uuid
      and ${olderThanRun(input)} and ${runOnlyWaitsForCapacity(input)}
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
  if (waiting.own_chat !== true) {
    await tx.execute(sql`
      update session_history_items history set active = false
      from session_events delivered
      where history.workspace_id = ${input.workspaceId}::uuid
        and history.session_id = ${input.sessionId}::uuid and history.active
        and delivered.workspace_id = history.workspace_id
        and delivered.session_id = history.session_id
        and delivered.turn_id = ${input.turnId}::uuid
        and delivered.type = 'system.update.delivered'
        and history.id = (delivered.payload ->> 'historyItemId')::uuid`);
  }
  return true;
}

/** Whether this turn was a waiting run that a newer occurrence of its schedule replaced. */
export async function scheduledTurnWasReplacedByNewerRun(
  db: Database,
  input: { workspaceId: string; turnId: string },
): Promise<boolean> {
  return await withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const rows = await rawRows(
      tx,
      sql`select 1 from session_turns turn
        join scheduled_task_runs run
          on run.workspace_id = turn.workspace_id and run.id = turn.scheduled_task_run_id
        where turn.workspace_id = ${input.workspaceId}::uuid and turn.id = ${input.turnId}::uuid
          and run.status = 'skipped' and run.error = ${SCHEDULED_RUN_REPLACED_BY_NEWER_RUN}`,
    );
    return rows.length > 0;
  });
}

/**
 * A replaced run's "waiting for capacity" notice stays open, so that the newer
 * run's own notice takes its place without alerting the owner's phone again.
 * Withdraw it once the newer run goes ahead, or ends, without waiting itself.
 * Only the newest replaced run's notice can still be open; the older ones'
 * markers go without an event, so their chats don't look active again.
 * Returns the chat it was in and the event to publish, or null.
 */
export async function withdrawReplacedRunWaitNotice(
  db: Database,
  input: { workspaceId: string; runId: string },
) {
  const replaced = await withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const [newest, ...older] = await rawRows<{
      session_id: string;
      turn_id: string;
      metadata: Record<string, unknown>;
    }>(
      tx,
      sql`
      select run.session_id, turn.id as turn_id, turn.metadata
      from scheduled_task_runs current_run
      cross join lateral (select recent.* from scheduled_task_runs recent
        where recent.workspace_id = current_run.workspace_id
          and recent.task_id = current_run.task_id
          and (recent.created_at, recent.id) < (current_run.created_at, current_run.id)
        order by recent.created_at desc, recent.id desc limit ${WAITING_RUN_SCAN}) run
      join session_turns turn on turn.workspace_id = run.workspace_id
        and turn.session_id = run.session_id and turn.scheduled_task_run_id = run.id
      where current_run.workspace_id = ${input.workspaceId}::uuid
        and current_run.id = ${input.runId}::uuid and current_run.trigger_type = 'scheduled'
        and run.status = 'skipped' and run.error = ${SCHEDULED_RUN_REPLACED_BY_NEWER_RUN}
        and turn.metadata ? ${CAPACITY_WAIT_NOTICE_KEY}
      order by run.created_at desc, run.id desc`,
    );
    if (older.length > 0) {
      await tx.execute(sql`
        update session_turns set metadata = metadata - ${CAPACITY_WAIT_NOTICE_KEY}::text
        where workspace_id = ${input.workspaceId}::uuid
          and id in (${sql.join(
            older.map((row) => sql`${row.turn_id}::uuid`),
            sql`, `,
          )})`);
    }
    return newest;
  });
  const withdrawal = capacityWaitNoticeWithdrawal(replaced?.metadata);
  if (!replaced || !withdrawal) return null;
  const events = await appendSessionEvents(
    db,
    input.workspaceId,
    replaced.session_id,
    [withdrawal],
    {
      // Taking the marker off under the chat's lock withdraws it only once.
      onlyIf: async (tx) =>
        (
          await rawRows(
            tx,
            sql`update session_turns
            set metadata = metadata - ${CAPACITY_WAIT_NOTICE_KEY}::text
            where workspace_id = ${input.workspaceId}::uuid and id = ${replaced.turn_id}::uuid
              and metadata ? ${CAPACITY_WAIT_NOTICE_KEY}
            returning id`,
          )
        ).length > 0,
    },
  );
  return events.length > 0 ? { sessionId: replaced.session_id, events } : null;
}

/**
 * In a chat parked on capacity by a turn that can't be replaced (someone
 * else's message, say), a schedule's occurrences wait as undelivered input.
 * Keep only the newest: older ones of the same task are recorded as skipped
 * and withdrawn. The same goes for a chat whose waiting run this occurrence
 * just replaced (`waitEnded`). Returns their update ids. Call under the
 * session lock.
 */
export async function supersedeWaitingScheduledOccurrencesInTransaction(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    taskId: string;
    newerRunId: string;
    waitEnded: boolean;
  },
): Promise<string[]> {
  const older = await rawRows<{ update_id: string; run_id: string }>(
    tx,
    sql`
    select update_row.id as update_id, run.id as run_id
    from sessions session
    left join session_turns turn
      on turn.workspace_id = session.workspace_id and turn.id = session.active_turn_id
    join session_system_updates update_row
      on update_row.workspace_id = session.workspace_id and update_row.session_id = session.id
    join scheduled_task_runs run
      on run.workspace_id = session.workspace_id and run.id = update_row.scheduled_task_run_id
    where session.workspace_id = ${input.workspaceId}::uuid
      and session.id = ${input.sessionId}::uuid
      and (${input.waitEnded}::boolean or (turn.id is not null and ${turnParkedOnCapacity}))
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
