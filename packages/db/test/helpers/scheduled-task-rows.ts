/** Setup writes and row reads for scheduled tasks, for tests that check what the product stored. */
import {
  type ScheduledTask,
  type ScheduledTaskActionKind,
  type ScheduledTaskRunStatus,
} from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../../src/schema";
import { rawRows, withWorkspaceRls, type Database } from "../../src/database";
import { getScheduledTask } from "../../src/scheduled-tasks/tasks";

/**
 * The task's current clock revision (zero before its first clock change),
 * read in `db`'s snapshot. The Postgres orchestrator stamps it on the fires
 * it enqueues and on the Temporal schedule it hands a task back to.
 */
export async function readScheduledTaskClockRevision(
  db: Database,
  input: { workspaceId: string; taskId: string },
): Promise<number> {
  return await withWorkspaceRls(db, input.workspaceId, async (scoped) => {
    const [row] = await rawRows<{ clock_revision: number }>(
      scoped,
      sql`select clock_revision from scheduled_task_fire_state where task_id = ${input.taskId}::uuid`,
    );
    return row?.clock_revision ?? 0;
  });
}

export async function updateScheduledTaskRun(
  db: Database,
  workspaceId: string,
  runId: string,
  input: Partial<{
    status: ScheduledTaskRunStatus;
    sessionId: string | null;
    triggerEventId: string | null;
    actionKind: ScheduledTaskActionKind;
    knowledgeSyncRunId: string | null;
    knowledgeSummary: Record<string, unknown> | null;
    completedAt: Date | null;
    error: string | null;
  }>,
) {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .update(schema.scheduledTaskRuns)
      .set({
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(input.triggerEventId !== undefined ? { triggerEventId: input.triggerEventId } : {}),
        ...(input.actionKind !== undefined ? { actionKind: input.actionKind } : {}),
        ...(input.knowledgeSyncRunId !== undefined
          ? { knowledgeSyncRunId: input.knowledgeSyncRunId }
          : {}),
        ...(input.knowledgeSummary !== undefined
          ? { knowledgeSummary: input.knowledgeSummary }
          : {}),
        ...(input.completedAt !== undefined ? { completedAt: input.completedAt } : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.scheduledTaskRuns.workspaceId, workspaceId),
          eq(schema.scheduledTaskRuns.id, runId),
        ),
      )
      .returning();
    if (!row) {
      throw new Error(`Scheduled task run not found: ${runId}`);
    }
    return row;
  });
}

export async function requireScheduledTask(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<ScheduledTask> {
  const task = await getScheduledTask(db, workspaceId, taskId);
  if (!task) {
    throw new Error(`Scheduled task not found: ${taskId}`);
  }
  return task;
}
