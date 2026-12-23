import type { AccessGrant, ScheduledTask } from "@opengeni/contracts";
import {
  type Database,
  ScheduledTaskHeadChangedError,
  getScheduledTask,
  nestedPostgresMessage,
  nestedPostgresSqlState,
  scheduledTaskMutationOwnerMatches,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { hasPermission } from "../../access";
import {
  currentSiteSessionOrigin,
  siteOriginsMatch,
  siteSessionOriginFromMetadata,
} from "../../site-session-origin";
import { scheduledTaskInitiatorForGrant } from "./pins";

/**
 * Scheduled-task authority writes fail closed inside SECURITY DEFINER seams
 * (42501): a non-human writer delegating resources, an authorizer without
 * active workspace membership, or a foreign human retaining another subject's
 * grants. Those are caller-resolvable conflicts, not server faults.
 */
export async function withScheduledTaskAuthorityWriteErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ScheduledTaskHeadChangedError)
      throw new HTTPException(409, {
        message: "Scheduled task changed. Reload it before saving.",
      });
    if (nestedPostgresSqlState(error) === "40001")
      throw new HTTPException(409, {
        message: "Scheduled task learning settings changed. Reload the task before saving.",
      });
    if (nestedPostgresSqlState(error) === "42501") {
      const detail = nestedPostgresMessage(error);
      throw new HTTPException(409, {
        message: detail
          ? `scheduled task authority denied: ${detail}`
          : "scheduled task authority denied",
      });
    }
    throw error;
  }
}

export async function assertScheduledTaskMutationOwner(
  db: Database,
  grant: AccessGrant,
  taskId: string,
): Promise<void> {
  await assertSiteMayReachScheduledTask(db, grant, taskId);
  const writer = scheduledTaskInitiatorForGrant(grant);
  const matches = await scheduledTaskMutationOwnerMatches(db, {
    workspaceId: grant.workspaceId,
    taskId,
    ...(writer.initiator ? { createdBy: writer.initiator } : {}),
    ...(writer.context ? { createdByContext: writer.context } : {}),
    createdByActor: writer.actor ?? null,
  });
  if (!matches) {
    const task = await getScheduledTask(db, grant.workspaceId, taskId);
    if (task?.creatorLocked)
      throw new HTTPException(403, {
        message:
          "This schedule is locked to the app or key that created it, so only that creator can change, run or delete it. A workspace admin can pause or resume it.",
      });
    throw new HTTPException(403, {
      message:
        "Only the schedule owner can change or run it. A workspace admin can pause or resume it. Copy it to create your own schedule.",
    });
  }
}

/**
 * A request from a Site page (a tool the page called) may change or run only
 * a schedule that same Site created. Refused as a missing schedule.
 */
async function assertSiteMayReachScheduledTask(
  db: Database,
  grant: AccessGrant,
  taskId: string,
): Promise<void> {
  const origin = currentSiteSessionOrigin();
  if (!origin) return;
  const task = await getScheduledTask(db, grant.workspaceId, taskId);
  if (!siteOriginsMatch(origin, siteSessionOriginFromMetadata(task?.agentConfig.metadata)))
    throw new HTTPException(404, { message: "scheduled task not found" });
}

export function scheduledTaskForGrant(task: ScheduledTask, grant: AccessGrant): ScheduledTask {
  if (hasPermission(grant.permissions, "sessions:control") || task.targetSessionId === null) {
    return task;
  }
  return { ...task, targetSessionId: null };
}

export function scheduledTaskRunForGrant<T extends { sessionId: string | null }>(
  run: T,
  grant: AccessGrant,
): T {
  if (hasPermission(grant.permissions, "sessions:control") || run.sessionId === null) {
    return run;
  }
  return { ...run, sessionId: null };
}

export async function requireScheduledTaskForApi(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<ScheduledTask> {
  const task = await getScheduledTask(db, workspaceId, taskId);
  if (!task) {
    throw new HTTPException(404, { message: "scheduled task not found" });
  }
  return task;
}
