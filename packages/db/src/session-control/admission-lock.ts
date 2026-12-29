import { sql } from "drizzle-orm";
import type { Database } from "../database";
import { evaluateSessionControl } from "./effective-control";
import type { WorkspaceControlRow } from "./types";
import {
  type WorkspaceControlLockOptions,
  lockWorkspaceInferenceControl,
  workspaceControlLockBudget,
} from "./workspace-lock";

export type WorkspaceControlAdmissionLock = {
  control: WorkspaceControlRow;
  mode: "share" | "update";
};

const WORKSPACE_CONTROL_ADMISSION_SAVEPOINT = "opengeni_workspace_control_admission";

/**
 * Lock the workspace control prefix for an admission. Callers that may resume
 * a paused branch request escalation; inert queue admission stays shared.
 *
 * The common case (the target branch is active) holds only `FOR SHARE`. That
 * still excludes every control mutation (Pause/Resume/Cancel, workspace
 * control, auto-resume all take `FOR UPDATE`), so the effective state observed
 * here cannot change for the rest of the transaction, while other Sends,
 * Steers, claims, and event appends on the workspace proceed concurrently.
 *
 * When the branch is paused the admission must advance the workspace control
 * revision, so it needs `FOR UPDATE`. Upgrading in place would deadlock as soon
 * as two sharers decide to upgrade together (each waits for the other's share
 * lock), so the shared prefix is taken inside a savepoint and rolled back
 * before the exclusive prefix is requested: PostgreSQL releases row locks and
 * transaction-level advisory locks acquired inside a rolled-back savepoint, so
 * the exclusive request queues normally behind other holders.
 *
 * Callers that already hold the prefix exclusively (for example a realtime
 * sync that admitted a delegation) simply observe their own stronger lock.
 */
export async function lockWorkspaceInferenceControlForAdmission(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    resumePausedBranch: boolean;
  } & WorkspaceControlLockOptions,
): Promise<WorkspaceControlAdmissionLock> {
  // One budget spans the shared attempt and any escalation to the exclusive
  // prefix, so the caller's bound is the total wait, not a per-step timeout.
  const lockOptions: WorkspaceControlLockOptions =
    input.lockTimeoutMs === undefined
      ? {}
      : { budget: workspaceControlLockBudget(input.lockTimeoutMs) };
  await db.execute(sql.raw(`savepoint ${WORKSPACE_CONTROL_ADMISSION_SAVEPOINT}`));
  const shared = await lockWorkspaceInferenceControl(db, input.workspaceId, "share", lockOptions);
  if (!input.resumePausedBranch) {
    await db.execute(sql.raw(`release savepoint ${WORKSPACE_CONTROL_ADMISSION_SAVEPOINT}`));
    return { control: shared, mode: "share" };
  }
  const effective = await evaluateSessionControl(db, input.workspaceId, input.sessionId, {
    workspaceControl: shared,
  });
  if (effective.state === "active") {
    await db.execute(sql.raw(`release savepoint ${WORKSPACE_CONTROL_ADMISSION_SAVEPOINT}`));
    return { control: shared, mode: "share" };
  }
  await db.execute(sql.raw(`rollback to savepoint ${WORKSPACE_CONTROL_ADMISSION_SAVEPOINT}`));
  await db.execute(sql.raw(`release savepoint ${WORKSPACE_CONTROL_ADMISSION_SAVEPOINT}`));
  return {
    control: await lockWorkspaceInferenceControl(db, input.workspaceId, "update", lockOptions),
    mode: "update",
  };
}
