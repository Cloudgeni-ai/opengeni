import * as schema from "../schema";
import { type SQL, and, asc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import type { Database } from "../database";
import { notWaitingForMachineOwnerSql, sessionMachineOwnerSubject } from "../machine-owner-wait";
import { rawRows } from "../database";
import { sessionInputHoldTx } from "../session-input-hold";
import { steerClaimRefusedSql, steerGivenSequenceSql } from "../steer-order";

/** Sources of a turn that a person's message started. */
const PERSON_TURN_SOURCES = ["user", "api"];

/**
 * When the current turn's own direction was given, or null when any Steer may
 * take over from it: a turn no person's message started (a goal continuation,
 * an automation, an agent message), or one whose time is unknown.
 */
async function currentTurnGivenSequence(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<number | null> {
  const [current] = await db
    .select({ given: steerGivenSequenceSql() })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, sessionId),
        eq(schema.sessionTurns.id, turnId),
        inArray(schema.sessionTurns.source, PERSON_TURN_SOURCES),
      ),
    )
    .limit(1);
  return current?.given == null ? null : Number(current.given);
}

// The states below are written out, not bound: a partial index serves only a
// statement whose text shows its condition, whatever plan PostgreSQL keeps.

/** The chat's queued Steer messages other than the current turn's own. */
function waitingSteerPrompt(workspaceId: string, sessionId: string, turnId: string) {
  const turns = schema.sessionTurns;
  return and(
    eq(turns.workspaceId, workspaceId),
    eq(turns.sessionId, sessionId),
    sql`${turns.status} = 'queued'`,
    ne(turns.id, turnId),
    sql`${turns.metadata} ->> 'delivery' = 'steer'`,
  );
}

function pendingAgentSteer(workspaceId: string, sessionId: string) {
  const updates = schema.sessionSystemUpdates;
  return and(
    eq(updates.workspaceId, workspaceId),
    eq(updates.sessionId, sessionId),
    sql`${updates.kind} = 'agent_steer_instruction'`,
    sql`${updates.state} = 'pending'`,
  );
}

/**
 * The next queued Steer message that can take over from this current turn, or
 * null. The newest direction wins: only a Steer given after the current turn's
 * own message takes over. It counts however it was accepted: while the turn
 * ran, before the turn was claimed (it then carries no deferral facts), or as
 * an older queued message Steered later. A Steer that waits for the personal
 * machine's owner cannot run, so it must not hand the owner's turn over to it.
 * One whose claim was refused comes after every other one.
 * The model-step handover and the handover of an ownerless wait
 * (`resolveWaitingSteerInTransaction`) both read this.
 */
export async function pendingSteerPromptId(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<string | null> {
  const turns = schema.sessionTurns;
  const waiting = await db
    .select({
      id: turns.id,
      refused: sql<boolean>`${steerClaimRefusedSql()}`,
    })
    .from(turns)
    .where(waitingSteerPrompt(workspaceId, sessionId, turnId))
    .orderBy(asc(turns.position), asc(turns.createdAt), asc(turns.id));
  // Nearly always there is none, and this runs before every model request.
  // Planning the event lookups costs more than running them, so every time
  // needed is read in one plain query.
  if (waiting.length === 0) return null;
  const times = await db
    .select({ id: turns.id, source: turns.source, given: steerGivenSequenceSql() })
    .from(turns)
    .where(
      and(
        eq(turns.workspaceId, workspaceId),
        inArray(turns.id, [turnId, ...waiting.map((row) => row.id)]),
      ),
    );
  const givenAt = new Map(
    times.map((row) => [row.id, row.given === null ? Infinity : Number(row.given)]),
  );
  const own = times.find((row) => row.id === turnId);
  const current =
    own?.given != null && PERSON_TURN_SOURCES.includes(own.source) ? Number(own.given) : -Infinity;
  const given = (row: { id: string }) => givenAt.get(row.id) ?? Infinity;
  const newer = waiting.filter((row) => given(row) > current);
  if (newer.length === 0) return null;
  const owner = await sessionMachineOwnerSubject(db, { accountId: null, workspaceId, sessionId });
  const runnable = new Set(
    (
      await db
        .select({ id: turns.id })
        .from(turns)
        .where(
          and(
            eq(turns.workspaceId, workspaceId),
            inArray(
              turns.id,
              newer.map((row) => row.id),
            ),
            notWaitingForMachineOwnerSql(owner),
          ),
        )
    ).map((row) => row.id),
  );
  const [next] = newer
    .filter((row) => runnable.has(row.id))
    .sort(
      (left, right) =>
        Number(left.refused) - Number(right.refused) ||
        (given(left) === given(right) ? 0 : given(left) - given(right)),
    );
  return next?.id ?? null;
}

/** The chat's pending Agent Steer. There is at most one: a newer one replaces it. */
export async function pendingAgentSteerUpdateId(
  db: Database,
  workspaceId: string,
  sessionId: string,
  options: { lock?: boolean } = {},
): Promise<string | null> {
  const updates = schema.sessionSystemUpdates;
  const query = db
    .select({ id: updates.id })
    .from(updates)
    .where(pendingAgentSteer(workspaceId, sessionId))
    .limit(1);
  const [pending] = await (options.lock ? query.for("update") : query);
  return pending?.id ?? null;
}

/**
 * The pending Agent Steer that may start a turn, locked for the caller. One that
 * an input hold covers (it was already pending when admission failed) starts
 * nothing and holds nothing back until another turn has started. The claim, the
 * peek and the settlement of a failed claim must all see the same one.
 */
export async function runnableAgentSteerUpdateIdTx(
  tx: Database,
  workspaceId: string,
  sessionId: string,
): Promise<string | null> {
  const updateId = await pendingAgentSteerUpdateId(tx, workspaceId, sessionId, { lock: true });
  if (updateId === null) return null;
  // A pending Agent Steer lifts every hold that does not cover it.
  return (await sessionInputHoldTx(tx, workspaceId, sessionId)) === null ? updateId : null;
}

/**
 * Whether the pending Agent Steer was given after `sequence`. Its own
 * `steer_requested` event says when. Only Steers given since are read, and a
 * newer one always replaces the pending one, so this stays a point lookup
 * however long the chat is.
 */
export async function agentSteerGivenAfter(
  db: Database,
  workspaceId: string,
  sessionId: string,
  updateId: string,
  sequence: number,
): Promise<boolean> {
  const events = schema.sessionEvents;
  const [given] = await db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.workspaceId, workspaceId),
        eq(events.sessionId, sessionId),
        eq(events.type, "session.control.steer_requested"),
        gt(events.sequence, sequence),
        sql`${events.payload} ->> 'targetUpdateId' = ${updateId}`,
      ),
    )
    .limit(1);
  return given !== undefined;
}

/**
 * A pending Agent Steer that takes over from this current turn, or null. One
 * given before the turn's own message can still be pending: a voice delegation
 * takes no session updates in, and neither does a turn whose person did not
 * cause it. The person's newer direction then runs, and the instruction after it.
 */
export async function pendingAgentSteerId(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<string | null> {
  const pending = await pendingAgentSteerUpdateId(db, workspaceId, sessionId);
  if (pending === null) return null;
  const given = await currentTurnGivenSequence(db, workspaceId, sessionId, turnId);
  if (given === null) return pending;
  return (await agentSteerGivenAfter(db, workspaceId, sessionId, pending, given)) ? pending : null;
}

/**
 * One row when `pendingSteerExists` has anything to look at, none otherwise. It
 * runs before every model request, and nearly always finds nothing.
 */
export function steerMayWaitQuery(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<{ waiting: number }[]> {
  return rawRows(
    db,
    sql`select 1 as waiting
      where exists (
          select 1 from ${schema.sessionTurns}
          where ${waitingSteerPrompt(workspaceId, sessionId, turnId)}
        ) or exists (
          select 1 from ${schema.sessionSystemUpdates}
          where ${pendingAgentSteer(workspaceId, sessionId)}
        ) or exists (${automationSteerSql(workspaceId, sessionId, turnId)})`,
  );
}

/** The single predicate for a Steer waiting for a running turn's next model step. */
export async function pendingSteerExists(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<boolean> {
  // Nearly always all three find nothing, and this runs before every model
  // request: they go out together and cost one wait instead of three. Each may
  // read again after its first answer, so all of them end before this returns.
  const [prompt, agent, automation] = await Promise.allSettled([
    pendingSteerPromptId(db, workspaceId, sessionId, turnId),
    pendingAgentSteerId(db, workspaceId, sessionId, turnId),
    pendingAutomationSteerExists(db, workspaceId, sessionId, turnId),
  ]);
  if (prompt.status === "rejected") throw prompt.reason;
  if (agent.status === "rejected") throw agent.reason;
  if (automation.status === "rejected") throw automation.reason;
  return prompt.value !== null || agent.value !== null || automation.value;
}

/**
 * A later run of the automation that owns the running turn waits in the chat,
 * and that automation hands its running turn over (`overlapPolicy: "steer"`).
 * Only the automation's own turn yields: a person's turn, a goal continuation
 * or another automation's run never matches, so they finish first and the run
 * is delivered after them as usual. The waiting run must be deliverable as it
 * stands (dispatched with its accepted execution, the claim's own preclaim
 * rule), so a run the claim would refuse never ends the turn for nothing.
 */
export async function pendingAutomationSteerExists(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<boolean> {
  const [row] = await rawRows<{ present: number }>(
    db,
    automationSteerSql(workspaceId, sessionId, turnId),
  );
  return row !== undefined;
}

function automationSteerSql(workspaceId: string, sessionId: string, turnId: string): SQL {
  const turns = schema.sessionTurns;
  const runs = schema.scheduledTaskRuns;
  const tasks = schema.scheduledTasks;
  const updates = schema.sessionSystemUpdates;
  return sql`select 1 as present
      from ${turns} running_turn
      join ${runs} running_run
        on running_run.workspace_id = running_turn.workspace_id
        and running_run.id = running_turn.scheduled_task_run_id
      join ${tasks} task
        on task.workspace_id = running_run.workspace_id
        and task.id = running_run.task_id
      where running_turn.workspace_id = ${workspaceId}
        and running_turn.session_id = ${sessionId}
        and running_turn.id = ${turnId}
        and task.overlap_policy = 'steer'
        and task.status = 'active'
        and task.deleted_at is null
        and exists (
          select 1
          from ${updates} waiting
          join ${runs} waiting_run
            on waiting_run.workspace_id = waiting.workspace_id
            and waiting_run.id = waiting.scheduled_task_run_id
          where waiting.workspace_id = running_turn.workspace_id
            and waiting.session_id = running_turn.session_id
            and waiting.kind = 'scheduled_occurrence'
            and waiting.state = 'pending'
            and waiting_run.task_id = task.id
            and waiting_run.id <> running_run.id
            and waiting_run.status = 'dispatched'
            and waiting_run.accepted_execution_snapshot is not null
        )
      limit 1`;
}
