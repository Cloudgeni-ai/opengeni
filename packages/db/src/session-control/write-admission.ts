import type * as schema from "../schema";
import type { Database } from "../database";
import { loadTargetAncestryRows, type sendTargetAncestryRows } from "./ancestry";
import { projectEffectiveControl } from "./effective-control";
import { SessionControlInvariantError } from "./errors";
import {
  type EffectiveControlBlocker,
  type EffectiveControlState,
  NO_SETTLEMENT_ATTEMPTS,
  type WorkspaceControlLockMode,
  type WorkspaceControlRow,
  asSafeRevision,
} from "./types";
import { lockWorkspaceInferenceControl } from "./workspace-lock";

/**
 * The bounded control projection required by a locked activity-write fence.
 * Settlement and background-command summaries are read-model concerns and must
 * not extend the session-event critical section when admission only needs the
 * effective run state and blocker scope.
 */
export type SessionWriteAdmissionControl = {
  state: EffectiveControlState;
  controlVersion: number;
  primaryBlockerKind: EffectiveControlBlocker["kind"] | null;
};

/**
 * Evaluate only the control facts needed to admit an already locked session
 * write. The workspace-control row must be reused when the caller established
 * the canonical prefix before session/turn/attempt locks.
 *
 * Deliberately omit settlementAttemptCounts and
 * stoppingBackgroundCommandCounts: those recursive summaries do not affect
 * effective pause state and their results are discarded by the write fence.
 */
export async function evaluateSessionWriteAdmissionControl(
  db: Database,
  workspaceId: string,
  sessionId: string,
  options: {
    lock?: WorkspaceControlLockMode;
    workspaceControl?: WorkspaceControlRow | undefined;
    /** Same-transaction NO KEY UPDATE or SHARE row; KEY SHARE is not sufficient. */
    lockedSession?: Pick<
      typeof schema.sessions.$inferSelect,
      | "id"
      | "workspaceId"
      | "parentSessionId"
      | "directControlState"
      | "directPauseRevision"
      | "subtreeRunOverrideRevision"
      | "controlVersion"
    >;
    /** The ancestry's first statement when already sent, after the locks (see `sendTargetAncestryRows`). */
    ancestry?: ReturnType<typeof sendTargetAncestryRows> | undefined;
  } = {},
): Promise<SessionWriteAdmissionControl> {
  if (options.workspaceControl && options.workspaceControl.workspaceId !== workspaceId) {
    throw new SessionControlInvariantError(
      `Locked workspace control ${options.workspaceControl.workspaceId} does not match ${workspaceId}`,
    );
  }
  const workspace =
    options.workspaceControl ??
    (await lockWorkspaceInferenceControl(db, workspaceId, options.lock ?? "share"));
  const locked = options.lockedSession;
  if (locked && (locked.id !== sessionId || locked.workspaceId !== workspaceId)) {
    throw new SessionControlInvariantError("Locked session does not match write admission scope");
  }
  if (locked?.parentSessionId === null) {
    // A locked root is its complete ancestry. Keep the same revision validation
    // and blocker precedence as projectEffectiveControl, without re-reading the
    // row or building display names, resume options and settlement projections.
    const workspaceRevision = asSafeRevision(workspace.revision, "workspace control revision")!;
    const pauseRevision = asSafeRevision(locked.directPauseRevision, "direct pause revision");
    const overrideRevision = asSafeRevision(
      locked.subtreeRunOverrideRevision,
      "subtree run override revision",
    );
    const controlVersion = asSafeRevision(locked.controlVersion, "session control version")!;
    const workspacePauseRevision = asSafeRevision(
      workspace.workspacePauseRevision,
      "workspace pause revision",
    );
    if (workspace.workspaceState === "paused" && workspacePauseRevision === null) {
      throw new SessionControlInvariantError("Paused workspace is missing its pause revision");
    }
    const primaryBlockerKind =
      locked.directControlState === "paused" && pauseRevision !== null
        ? "session"
        : workspace.workspaceState === "paused" &&
            !(overrideRevision !== null && overrideRevision > workspacePauseRevision!)
          ? "workspace"
          : null;
    return {
      state: primaryBlockerKind === null ? "active" : "paused",
      controlVersion: Math.max(workspaceRevision, controlVersion),
      primaryBlockerKind,
    };
  }
  const projected = projectEffectiveControl(
    workspace,
    sessionId,
    await loadTargetAncestryRows(db, workspaceId, [sessionId], options.ancestry),
    NO_SETTLEMENT_ATTEMPTS,
    0,
  );
  return {
    state: projected.state,
    controlVersion: projected.controlVersion,
    primaryBlockerKind: projected.primaryBlocker?.kind ?? null,
  };
}
