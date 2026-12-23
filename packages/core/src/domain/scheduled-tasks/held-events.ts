import type { AccessGrant, ScheduledTask } from "@opengeni/contracts";
import {
  type Database,
  dismissHeldEvents,
  markScheduledTaskApiBilled,
  runHeldEvents,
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
 * earlier attempt worked on. Returns how many it will look at. The check that
 * this person may (which locks the automation) commits before the events are
 * locked, in the dispatcher's order.
 */
export async function runHeldScheduledTaskEvents(
  db: Database,
  grant: AccessGrant,
  task: ScheduledTask,
): Promise<number> {
  if (task.ownerSubjectId === null && task.action.kind === "agent_turn")
    await assertOwnerlessRunsWithinMemberAllowance(db, grant, "run");
  const apiBilled = (await resolveTurnBillingOrigin(db, { grant })) === "api";
  await db.transaction(async (tx) => {
    await assertScheduledTaskMutationOwner(tx, grant, task.id);
    if (apiBilled)
      await markScheduledTaskApiBilled(tx, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        taskId: task.id,
      });
  });
  const count = await db.transaction((tx) =>
    runHeldEvents(tx, { workspaceId: grant.workspaceId, taskId: task.id }),
  );
  if (count === null)
    throw new HTTPException(409, { message: SCHEDULED_TASK_PAUSED_HELD_EVENTS_MESSAGE });
  return count;
}

/** Leave the events that came back to an automation out for good, as its owner asks. */
export async function dismissHeldScheduledTaskEvents(
  db: Database,
  grant: AccessGrant,
  task: ScheduledTask,
): Promise<number> {
  await db.transaction((tx) => assertScheduledTaskMutationOwner(tx, grant, task.id));
  return await db.transaction((tx) =>
    dismissHeldEvents(tx, { workspaceId: grant.workspaceId, taskId: task.id }),
  );
}
