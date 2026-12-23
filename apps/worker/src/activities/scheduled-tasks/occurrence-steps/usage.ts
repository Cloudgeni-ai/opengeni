import type { ScheduledTaskRun, ScheduledTaskRunAcceptedExecution } from "@opengeni/contracts";
import { type Database, recordUsageEvent } from "@opengeni/db";

export async function recordScheduledTaskFiredUsage(
  db: Database,
  acceptedExecution: ScheduledTaskRunAcceptedExecution,
  run: ScheduledTaskRun,
): Promise<void> {
  const task = acceptedExecution.task;
  await recordUsageEvent(db, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    eventType: "scheduled_task.fired",
    quantity: 1,
    unit: "run",
    sourceResourceType: "scheduled_task_run",
    sourceResourceId: run.id,
    initiator: acceptedExecution.triggerInitiator,
    initiatorContext: { scheduledTaskId: task.id, scheduledTaskRunId: run.id },
    origin: "scheduled_task",
    idempotencyKey: `usage:scheduled_task.fired:${run.id}`,
  });
}
