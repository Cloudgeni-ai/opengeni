import type { Settings } from "@opengeni/config";
import type { AccessGrant, ScheduledTask } from "@opengeni/contracts";
import {
  type Database,
  recordAuditEvent,
  updateScheduledTask,
  withScheduledTaskEventsUndo,
} from "@opengeni/db";
import {
  rearmScheduledTaskEventsOnResume,
  scheduledTaskFinishedOnce,
} from "../event-triggers/automation-events";
import { eventTriggersUseGitHub, requireAgentTriggerReady } from "../ready-made-setup-readiness";
import { scheduledTaskWorkspaceRunSubjectId } from "../scheduled-task-run-as";
import { automationChatId, runChat, triggerBringsRepository } from "./repository-sources";
import type { ScheduledTaskRestoreState } from "./schedule-sync";
import { withScheduledTaskAuthorityWriteErrors } from "./task-authority";

/** Audit actions for an admin turning a schedule they may not edit off or on. */
export const SCHEDULED_TASK_ADMIN_PAUSED_AUDIT_ACTION = "scheduled_task.admin_paused";

export const SCHEDULED_TASK_ADMIN_RESUMED_AUDIT_ACTION = "scheduled_task.admin_resumed";

type AdminToggledTask = Pick<ScheduledTask, "workspaceId" | "id" | "status" | "ownerSubjectId">;

async function recordScheduledTaskAdminToggle(
  tx: Database,
  grant: AccessGrant,
  task: AdminToggledTask,
  action: string,
): Promise<void> {
  await recordAuditEvent(tx, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    action,
    targetType: "scheduled_task",
    targetId: task.id,
    metadata: {
      principalKind: grant.principalKind ?? null,
      ownerSubjectId: task.ownerSubjectId,
      previousStatus: task.status,
    },
  });
}

/**
 * An admin's pause of a schedule they may not edit. Pausing is reversible and
 * changes nothing else; `resumeScheduledTaskAsAdmin` undoes it. Only the
 * owner can change or run it. Audited, so the owner can see who paused it.
 */
export async function pauseScheduledTaskAsAdmin(
  db: Database,
  grant: AccessGrant,
  existing: AdminToggledTask,
  restoreState: ScheduledTaskRestoreState,
): Promise<ScheduledTask> {
  return await withScheduledTaskAuthorityWriteErrors(() =>
    updateScheduledTask(
      db,
      existing.workspaceId,
      existing.id,
      {
        status: "paused",
        beforeUpdateCommit: async (tx: Database) => {
          await recordScheduledTaskAdminToggle(
            tx,
            grant,
            existing,
            SCHEDULED_TASK_ADMIN_PAUSED_AUDIT_ACTION,
          );
        },
      },
      restoreState,
    ),
  );
}

/**
 * An admin's resume of a schedule they may not edit: the undo of
 * `pauseScheduledTaskAsAdmin`, so turning it off and on needs the same
 * permission. It changes nothing else, so it runs as its owner again, exactly
 * as before the pause, and its event triggers are re-armed. This also turns
 * on one its owner paused; the audit event records who did. It deliberately
 * skips the owner's edit checks (such as a target chat still existing): those
 * run under the owner's grant, and every run re-checks them as the owner.
 */
export async function resumeScheduledTaskAsAdmin(
  db: Database,
  grant: AccessGrant,
  existing: ScheduledTask,
  settings: Settings,
  restoreState: ScheduledTaskRestoreState,
): Promise<ScheduledTask> {
  // An active one is already on, unless it ran once and needs re-arming.
  if (existing.status === "active" && !(await scheduledTaskFinishedOnce(db, existing)))
    return existing;
  // Turning it back on (or re-arming one that finished its one run) needs
  // its ready-made agent's required connections, the owner's: runs use the
  // owner's access, not the admin's.
  await requireAgentTriggerReady(
    { db, settings },
    existing.ownerSubjectId ? { ...grant, subjectId: existing.ownerSubjectId } : grant,
    existing.agentConfig.agentId,
    {
      ownRepository: () =>
        triggerBringsRepository(db, existing.workspaceId, existing, automationChatId(existing)),
      githubEvents: () => eventTriggersUseGitHub(db, grant.workspaceId, existing.events?.triggers),
      chat: () =>
        runChat(
          db,
          existing.workspaceId,
          automationChatId(existing),
          existing.agentConfig.resources,
        ),
      forOwner: Boolean(existing.ownerSubjectId && existing.ownerSubjectId !== grant.subjectId),
    },
  );
  return await withScheduledTaskAuthorityWriteErrors(() =>
    updateScheduledTask(
      db,
      existing.workspaceId,
      existing.id,
      {
        status: "active",
        beforeUpdateCommit: async (tx: Database) => {
          const events = await withScheduledTaskEventsUndo(tx, existing, (scoped) =>
            rearmScheduledTaskEventsOnResume(scoped, existing),
          );
          if (events) restoreState.events = events;
          await recordScheduledTaskAdminToggle(
            tx,
            grant,
            existing,
            SCHEDULED_TASK_ADMIN_RESUMED_AUDIT_ACTION,
          );
        },
      },
      restoreState,
    ),
  );
}

/**
 * Whether an admin's pause or resume takes the status-only path: someone
 * else's schedule, or one locked to the app or key that created it. An admin
 * may turn either off and on, but never edit it.
 *
 * A schedule made as the workspace takes the ordinary edit instead, as for
 * anyone who manages automations: that keeps each revision under its own
 * service authority, and turning it off and on repairs one an older server
 * recorded under a person.
 */
export function scheduledTaskTogglesAsAdmin(
  viewer: { subjectId: string | null; admin: boolean },
  task: Pick<ScheduledTask, "id" | "ownerSubjectId" | "creatorLocked" | "createdBy">,
): boolean {
  if (task.createdBy?.subjectId === scheduledTaskWorkspaceRunSubjectId(task.id)) return false;
  return (
    viewer.admin &&
    (viewer.subjectId === null ||
      task.ownerSubjectId !== viewer.subjectId ||
      task.creatorLocked === true)
  );
}
