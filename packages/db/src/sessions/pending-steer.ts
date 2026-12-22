import * as schema from "../schema";
import { and, asc, eq, ne, sql, type SQL } from "drizzle-orm";
import type { Database } from "../database";
import { notWaitingForMachineOwnerSql, sessionMachineOwnerSubject } from "../machine-owner-wait";
import { rawRows } from "../database";

/**
 * The first queued Steer message that can take over from this current turn, or
 * null. It counts however it was accepted: while the turn ran, or before the
 * turn was claimed (it then carries no deferral facts). A Steer that waits for
 * the personal machine's owner cannot run, so it must not hand the owner's
 * turn over to it. The model-step handover and the handover of an ownerless
 * wait (`resolveWaitingSteerInTransaction`) both read this.
 */
export async function pendingSteerPromptId(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<string | null> {
  const first = async (runnable: SQL | undefined): Promise<string | null> => {
    const [row] = await db
      .select({ id: schema.sessionTurns.id })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, workspaceId),
          eq(schema.sessionTurns.sessionId, sessionId),
          eq(schema.sessionTurns.status, "queued"),
          ne(schema.sessionTurns.id, turnId),
          sql`${schema.sessionTurns.metadata} ->> 'delivery' = 'steer'`,
          runnable,
        ),
      )
      .orderBy(
        asc(schema.sessionTurns.position),
        asc(schema.sessionTurns.createdAt),
        asc(schema.sessionTurns.id),
      )
      .limit(1);
    return row?.id ?? null;
  };
  const steer = await first(undefined);
  if (steer === null) return null;
  const owner = await sessionMachineOwnerSubject(db, { accountId: null, workspaceId, sessionId });
  return owner === null ? steer : await first(notWaitingForMachineOwnerSql(owner));
}

/** The single predicate for a Steer waiting for a running turn's next model step. */
export async function pendingSteerExists(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<boolean> {
  if ((await pendingSteerPromptId(db, workspaceId, sessionId, turnId)) !== null) return true;
  const [agentSteer] = await db
    .select({ id: schema.sessionSystemUpdates.id })
    .from(schema.sessionSystemUpdates)
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
        eq(schema.sessionSystemUpdates.sessionId, sessionId),
        eq(schema.sessionSystemUpdates.kind, "agent_steer_instruction"),
        eq(schema.sessionSystemUpdates.state, "pending"),
      ),
    )
    .limit(1);
  if (agentSteer) return true;
  return await pendingAutomationSteerExists(db, workspaceId, sessionId, turnId);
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
  const turns = schema.sessionTurns;
  const runs = schema.scheduledTaskRuns;
  const tasks = schema.scheduledTasks;
  const updates = schema.sessionSystemUpdates;
  const [row] = await rawRows<{ present: number }>(
    db,
    sql`select 1 as present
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
      limit 1`,
  );
  return row !== undefined;
}
