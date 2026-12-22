import type { WorkspacePauseTimerRequest } from "@opengeni/contracts";
import { eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { SessionActivityDatabase } from "../database";
import {
  canonicalSessionCommandHash,
  reserveSessionCommandReceipt,
  updateSessionCommandReceiptResult,
} from "./command-receipts";
import { SessionControlConflictError } from "./errors";
import { nextRevision } from "./wakes";
import {
  lockWorkspaceInferenceControl,
  workspaceControlRequestLockTimeoutMs,
} from "./workspace-lock";
import {
  type WorkspaceControlMutationResult,
  clearWorkspaceTimerFields,
  insertWorkspaceControlEventInTransaction,
  mutateWorkspaceControlInTransaction,
} from "./workspace-mutation";

export class WorkspacePauseTimerInputError extends Error {}

/** Called under workspace RLS. The same control fence serializes timers and human actions. */
export async function setWorkspacePauseTimerInTransaction(
  db: SessionActivityDatabase,
  input: WorkspacePauseTimerRequest & { accountId: string; workspaceId: string; subjectId: string },
): Promise<{
  workspaceControlEventId: string | null;
  affectedSessionEvents: WorkspaceControlMutationResult["affectedSessionEvents"];
}> {
  let workspace = await lockWorkspaceInferenceControl(db, input.workspaceId, "update", {
    lockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
  });
  const reserved = await reserveSessionCommandReceipt(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    actor: { type: "human", subjectId: input.subjectId },
    action: `workspace.timer.${input.action}`,
    targetSessionId: null,
    targetTurnId: null,
    operationKey: input.clientEventId,
    canonicalRequestHash: canonicalSessionCommandHash({
      action: input.action,
      pauseInSeconds: input.pauseInSeconds ?? 0,
      pauseForSeconds: input.pauseForSeconds ?? null,
      expectedRevision: input.expectedRevision,
    }),
  });
  if (reserved.replay)
    return {
      workspaceControlEventId:
        (reserved.receipt.result.workspaceControlEventId as string | null) ?? null,
      affectedSessionEvents: [],
    };
  if (Number(workspace.revision) !== input.expectedRevision)
    throw new SessionControlConflictError();
  let action: "pause" | "resume" = "pause";
  let delay = input.pauseInSeconds ?? 0;
  let pauseRevision: number | null = null;
  let affectedSessionEvents: WorkspaceControlMutationResult["affectedSessionEvents"] = [];
  if (input.action === "set") {
    if (workspace.workspaceState === "paused") {
      if (delay !== 0 || input.pauseForSeconds == null) {
        throw new WorkspacePauseTimerInputError("A paused workspace requires a resume duration");
      }
      action = "resume";
      delay = input.pauseForSeconds;
      pauseRevision = Number(workspace.workspacePauseRevision);
    } else if (delay === 0) {
      const paused = await mutateWorkspaceControlInTransaction(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        actor: { type: "human", subjectId: input.subjectId },
        operationKey: `timer-pause:${reserved.receipt.id}`,
        action: "pause",
      });
      affectedSessionEvents = paused.affectedSessionEvents;
      workspace = await lockWorkspaceInferenceControl(db, input.workspaceId, "update");
      action = "resume";
      delay = input.pauseForSeconds ?? 0;
      pauseRevision = Number(workspace.workspacePauseRevision);
    }
  }
  const hasTimer = input.action === "set" && delay > 0;
  const [clock] = await db.execute<{ now: Date }>(sql`select clock_timestamp() as now`);
  const revision = nextRevision(workspace);
  await db
    .update(schema.workspaceInferenceControls)
    .set({
      ...clearWorkspaceTimerFields,
      ...(hasTimer
        ? {
            timerId: reserved.receipt.id,
            timerAction: action,
            timerDueAt: new Date(new Date(clock!.now).getTime() + delay * 1000),
            timerPauseForSeconds: action === "pause" ? (input.pauseForSeconds ?? null) : null,
            timerPauseRevision: pauseRevision,
          }
        : {}),
      revision,
      updatedAt: new Date(clock!.now),
    })
    .where(eq(schema.workspaceInferenceControls.workspaceId, input.workspaceId));
  const workspaceControlEventId = await insertWorkspaceControlEventInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    revision,
    scope: "workspace",
    rootSessionId: null,
    action: hasTimer ? "timer_set" : "timer_cancelled",
    automatic: false,
    reason: null,
    actor: input.subjectId,
  });
  await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
    controlRevision: revision,
    result: { workspaceControlEventId },
  });
  return { workspaceControlEventId, affectedSessionEvents };
}

/** Discovery is a hint. Identity, deadline and pause ownership are rechecked under the fence. */
export async function fireWorkspacePauseTimerInTransaction(
  db: SessionActivityDatabase,
  input: { workspaceId: string; timerId: string },
): Promise<Pick<
  WorkspaceControlMutationResult,
  "workspaceControlEventId" | "wakeCount" | "affectedSessionEvents"
> | null> {
  const workspace = await lockWorkspaceInferenceControl(db, input.workspaceId, "update", {
    lockTimeoutMs: 1000,
  });
  const [clock] = await db.execute<{ now: Date }>(sql`select clock_timestamp() as now`);
  if (
    workspace.timerId !== input.timerId ||
    !workspace.timerDueAt ||
    new Date(workspace.timerDueAt).getTime() > new Date(clock!.now).getTime()
  )
    return null;
  const action = workspace.timerAction as "pause" | "resume";
  // A superseding pause must never be undone by an old timer, even across rolling upgrades.
  if (
    action === "resume" &&
    (workspace.workspaceState !== "paused" ||
      Number(workspace.workspacePauseRevision) !== Number(workspace.timerPauseRevision))
  ) {
    await db
      .update(schema.workspaceInferenceControls)
      .set(clearWorkspaceTimerFields)
      .where(eq(schema.workspaceInferenceControls.workspaceId, input.workspaceId));
    return null;
  }
  const result = await mutateWorkspaceControlInTransaction(db, {
    accountId: workspace.accountId,
    workspaceId: input.workspaceId,
    actor: { type: "service", subjectId: "service:workspace-pause-timer" },
    operationKey: `timer:${input.timerId}:${action}`,
    action,
    timerExecution: true,
  });
  // Use application time only for display elsewhere; deadlines are database-clock based.
  const [applied] = await db.execute<{ now: Date }>(sql`select clock_timestamp() as now`);
  await db
    .update(schema.workspaceInferenceControls)
    .set({
      ...clearWorkspaceTimerFields,
      ...(action === "pause" && workspace.timerPauseForSeconds !== null
        ? {
            timerId: input.timerId,
            timerAction: "resume",
            timerDueAt: new Date(
              new Date(applied!.now).getTime() + workspace.timerPauseForSeconds * 1000,
            ),
            timerPauseRevision: result.revision,
          }
        : {}),
    })
    .where(eq(schema.workspaceInferenceControls.workspaceId, input.workspaceId));
  return result;
}
