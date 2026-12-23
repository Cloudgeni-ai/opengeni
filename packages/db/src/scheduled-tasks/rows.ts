import {
  ConnectionAccountSelectionDiagnostic,
  type ScheduledTask,
  type ScheduledTaskAction,
  type ScheduledTaskActionKind,
  ScheduledTaskAdmissionRefusal,
  type ScheduledTaskAgentConfig,
  ScheduledTaskDegradedAccounts,
  type ScheduledTaskOverlapPolicy,
  type ScheduledTaskRun,
  type ScheduledTaskRunMode,
  type ScheduledTaskRunStatus,
  type ScheduledTaskScheduleSpec,
  type ScheduledTaskStatus,
  type ScheduledTaskTriggerType,
  type TurnInitiatorContext,
} from "@opengeni/contracts";
import type * as schema from "../schema";
import { initiatorFromStorage } from "../turn-initiator";

export function mapScheduledTask(row: typeof schema.scheduledTasks.$inferSelect): ScheduledTask {
  const existingSessionTarget = row.runMode === "existing_session";
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    name: row.name,
    ownerSubjectId: row.ownerSubjectId,
    visibility: row.visibility === "user_private" ? "private" : "workspace",
    status: row.status as ScheduledTaskStatus,
    schedule: row.schedule as ScheduledTaskScheduleSpec,
    temporalScheduleId: row.temporalScheduleId,
    runMode: row.runMode as ScheduledTaskRunMode,
    overlapPolicy: row.overlapPolicy as ScheduledTaskOverlapPolicy,
    action: (row.action ?? { kind: "agent_turn" }) as ScheduledTaskAction,
    agentConfig: row.agentConfig as ScheduledTaskAgentConfig,
    createdBy: initiatorFromStorage(
      row.createdByKind,
      row.createdBySubjectId,
      row.createdByContext as TurnInitiatorContext,
    ),
    createdByContext: row.createdByContext as TurnInitiatorContext,
    authorityRevision: row.authorityRevision,
    executionDigest: row.executionDigest,
    reusableSessionId: existingSessionTarget ? null : row.reusableSessionId,
    targetSessionId: existingSessionTarget ? row.reusableSessionId : null,
    rigId: row.rigId ?? null,
    vaultPolicy: row.vaultPolicy ?? { mode: "all" },
    metadata: row.metadata,
    // Projected only when set, so unlocked tasks keep their exact shape.
    ...(row.creatorLocked ? { creatorLocked: true as const } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * The pinned accounts an admitted run went without, read from its accepted
 * execution. Only this credential-free list is projected; the snapshot itself
 * stays private worker authority.
 */
function scheduledTaskRunDegradedAccounts(
  snapshot: unknown,
): Pick<ScheduledTaskRun, "degradedAccounts"> {
  if (!snapshot || typeof snapshot !== "object") return {};
  const parsed = ScheduledTaskDegradedAccounts.safeParse(
    (snapshot as { degradedAccounts?: unknown }).degradedAccounts,
  );
  return parsed.success && parsed.data.length > 0 ? { degradedAccounts: parsed.data } : {};
}

/**
 * A run only its chat could settle no longer has one: the chat was deleted
 * (1994 clears `session_id`). A turn settles its run as `succeeded` or as
 * `scheduled_turn_*`, an update that never became a turn as
 * `scheduled_update_*`. Runs refused before they had a chat end otherwise.
 */
function scheduledTaskRunSessionDeleted(
  row: Pick<
    typeof schema.scheduledTaskRuns.$inferSelect,
    "actionKind" | "sessionId" | "status" | "error"
  >,
): boolean {
  return (
    row.actionKind === "agent_turn" &&
    row.sessionId === null &&
    (row.status === "succeeded" || /^scheduled_(?:turn|update)_/u.test(row.error ?? ""))
  );
}

export function mapScheduledTaskRun(
  row: typeof schema.scheduledTaskRuns.$inferSelect,
): ScheduledTaskRun {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    taskId: row.taskId,
    taskAuthorityRevision: row.taskAuthorityRevision,
    taskExecutionDigest: row.taskExecutionDigest,
    status: row.status as ScheduledTaskRunStatus,
    triggerType: row.triggerType as ScheduledTaskTriggerType,
    scheduledAt: row.scheduledAt ? row.scheduledAt.toISOString() : null,
    firedAt: row.firedAt.toISOString(),
    sessionId: row.sessionId,
    ...(scheduledTaskRunSessionDeleted(row) ? { sessionDeleted: true as const } : {}),
    triggerEventId: row.triggerEventId,
    actionKind: row.actionKind as ScheduledTaskActionKind,
    knowledgeSyncRunId: row.knowledgeSyncRunId,
    knowledgeSummary: row.knowledgeSummary as ScheduledTaskRun["knowledgeSummary"],
    ...(row.syncSummary ? { syncSummary: row.syncSummary as ScheduledTaskRun["syncSummary"] } : {}),
    completedAt: row.completedAt?.toISOString() ?? null,
    error: row.error,
    admissionDiagnostic:
      row.admissionDiagnostic == null
        ? null
        : ConnectionAccountSelectionDiagnostic.parse(row.admissionDiagnostic),
    ...scheduledTaskRunDegradedAccounts(row.acceptedExecutionSnapshot),
    admissionRefusal:
      row.admissionRefusal == null
        ? null
        : ScheduledTaskAdmissionRefusal.parse(row.admissionRefusal),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
