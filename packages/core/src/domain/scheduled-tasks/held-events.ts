import type { AccessGrant, ScheduledTask } from "@opengeni/contracts";
import {
  type Database,
  dbSql,
  dismissHeldEvents,
  markScheduledTaskApiBilled,
  retryHeldEvents,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { resolveTurnBillingOrigin } from "../../billing-origin";
import { assertOwnerlessRunsWithinMemberAllowance } from "../scheduled-task-run-as";
import { assertScheduledTaskMutationOwner } from "./task-authority";

export const SCHEDULED_TASK_PAUSED_HELD_EVENTS_MESSAGE =
  "This automation is paused, so its events can't run now. Turn it on first, then run them.";

/**
 * Run the events that came back to an automation, as its owner asks. The
 * dispatcher starts them within the automation's limits, and only those no
 * earlier attempt worked on. Returns how many it will look at.
 */
export async function runHeldScheduledTaskEvents(
  db: Database,
  grant: AccessGrant,
  task: ScheduledTask,
): Promise<number> {
  if (task.ownerSubjectId === null && task.action.kind === "agent_turn")
    await assertOwnerlessRunsWithinMemberAllowance(db, grant, "run");
  const apiBilled = (await resolveTurnBillingOrigin(db, { grant })) === "api";
  return await db.transaction(async (tx) => {
    await assertScheduledTaskMutationOwner(tx, grant, task.id);
    if (apiBilled)
      await markScheduledTaskApiBilled(tx, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        taskId: task.id,
      });
    // Paused meanwhile, it would drop events that are to be tried. A share
    // lock: the dispatcher may write a run of this automation while it holds
    // the events this waits for.
    const active = await tx.execute(dbSql`select 1 from scheduled_tasks
      where workspace_id = ${grant.workspaceId} and id = ${task.id} and status = 'active'
        and deleted_at is null for share`);
    if (active.length === 0)
      throw new HTTPException(409, { message: SCHEDULED_TASK_PAUSED_HELD_EVENTS_MESSAGE });
    return await retryHeldEvents(tx, {
      workspaceId: grant.workspaceId,
      taskId: task.id,
      requested: true,
    });
  });
}

/** Leave the events that came back to an automation out for good, as its owner asks. */
export async function dismissHeldScheduledTaskEvents(
  db: Database,
  grant: AccessGrant,
  task: ScheduledTask,
): Promise<number> {
  return await db.transaction(async (tx) => {
    await assertScheduledTaskMutationOwner(tx, grant, task.id);
    return await dismissHeldEvents(tx, { workspaceId: grant.workspaceId, taskId: task.id });
  });
}
