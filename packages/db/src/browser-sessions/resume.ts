import {
  BrowserSessionMutationResponse,
  type BrowserSessionMutationResponse as BrowserSessionMutationResponseValue,
  EPHEMERAL_CHROMIUM_DRIVER_ID,
  type InteractionControllerBinding,
  type InteractionError as InteractionErrorValue,
} from "@opengeni/contracts";
import { and, eq, isNull } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { advanceWorkspaceInteractionRevision } from "../interaction-revisions";
import {
  BrowserSessionNotFoundError,
  BrowserSessionOperationConflictError,
  BrowserSessionStateError,
  CONSISTENT_READ,
} from "./capabilities";
import { lifecycleRequestDigest } from "./create";
import {
  browserSessionFromRows,
  controllerFromRow,
  loadAssociations,
  loadBrowserSessionRow,
  loadOperation,
  lockBrowserSession,
  operationReceipt,
  replayedMutation,
} from "./rows";
import {
  CONTROLLER_TRANSITION_EXPIRED,
  failPreparedBrowserSessionTransition,
  prepareBrowserSessionLifecycleTransition,
  retainedWorkingCopyLoss,
} from "./transitions";
import type { PrepareBrowserSessionLifecycleInput } from "./types";
import { unusedBrowserRemovalMessage } from "./unused";

export async function prepareBrowserSessionResume(
  db: Database,
  input: PrepareBrowserSessionLifecycleInput,
): Promise<BrowserSessionMutationResponseValue> {
  return await prepareBrowserSessionLifecycleTransition(db, input, {
    kind: "resume",
    terminalLifecycle: "active",
    targetLifecycle: "restoring",
    claim: async (tx, row) => {
      if (row.lifecycle !== "ended") return;
      const removed = await unusedBrowserRemovalMessage(tx, row);
      if (removed) throw new BrowserSessionStateError(removed);
    },
    assertReady: (row) => {
      if (row.driverId === EPHEMERAL_CHROMIUM_DRIVER_ID)
        throw new BrowserSessionStateError("Ephemeral contexts cannot be resumed");
      if (row.lifecycle !== "suspended") {
        throw new BrowserSessionStateError("Only a suspended BrowserSession can be resumed");
      }
      if (controllerFromRow(row)) {
        throw new BrowserSessionStateError(
          "BrowserSession suspension cleanup must finish before resume",
        );
      }
      if (!row.privateCheckpointArtifactId && !row.baseRevisionId) {
        throw new BrowserSessionStateError("BrowserSession has no durable state to resume");
      }
    },
  });
}

export type ExpiredBrowserSessionResume = {
  /** Generation owning the retained working copy. For an expired resume this
   * is its retained binding, which must be ended before settling. */
  controllerGeneration: string | null;
  /** Whether the browser may be returned to suspended on its durable state
   * when its working copy cannot be continued. Only an expired resume, whose
   * durable state is unchanged, may; a browser lost to a controller restart
   * ran past its checkpoint and stays lost rather than silently reverting. */
  settleable: boolean;
};

/** A lost browser whose working copy its controller may still hold: an expired
 * resume, or a browser whose suspension found its controller restarted (see
 * `retainedWorkingCopyLoss`). Losses of create or end transitions, and
 * anything with a newer lifecycle operation, are excluded. */
export async function getExpiredBrowserSessionResume(
  db: Database,
  input: { accountId: string; workspaceId: string; browserSessionId: string },
): Promise<ExpiredBrowserSessionResume | null> {
  return await withRlsContext(db, input, async (scopedDb) =>
    scopedDb.transaction(async (txRaw) => {
      const tx = txRaw as unknown as Database;
      const row = await loadBrowserSessionRow(tx, input.workspaceId, input.browserSessionId);
      if (!row) throw new BrowserSessionNotFoundError("BrowserSession not found");
      return await retainedWorkingCopyLoss(tx, row);
    }, CONSISTENT_READ),
  );
}

/** Controller authority of an in-flight continuation of an expired resume.
 * That continuation has no dispatched operation of its own (its operation is
 * recorded only once the controller adopts the working copy), so its authority
 * is the expired resume itself: the browser is still lost from that resume and
 * still bound to the same retained controller generation. */
export async function touchExpiredBrowserSessionResume(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    browserSessionId: string;
    controllerGeneration: string;
  },
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) =>
    scopedDb.transaction(async (txRaw) => {
      const tx = txRaw as unknown as Database;
      const row = await loadBrowserSessionRow(tx, input.workspaceId, input.browserSessionId);
      if (!row) return false;
      const loss = await retainedWorkingCopyLoss(tx, row);
      return loss !== null && loss.controllerGeneration === input.controllerGeneration;
    }, CONSISTENT_READ),
  );
}

/** Return an expired resume to an ordinary suspended browser once its retained
 * controller generation was ended. The next resume restores the same durable
 * state under a fresh controller generation; nothing durable is deleted. */
export async function settleExpiredBrowserSessionResume(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    browserSessionId: string;
    expectedControllerGeneration: string | null;
  },
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) =>
    scopedDb.transaction(async (txRaw) => {
      const tx = txRaw as unknown as Database;
      await lockBrowserSession(tx, input.workspaceId, input.browserSessionId);
      const row = await loadBrowserSessionRow(tx, input.workspaceId, input.browserSessionId);
      if (!row) throw new BrowserSessionNotFoundError("BrowserSession not found");
      if (row.lifecycle === "suspended" && row.controllerGeneration === null) return false;
      const loss = await retainedWorkingCopyLoss(tx, row);
      if (!loss?.settleable) {
        // The same refusal resume preparation gives every other lost browser.
        throw new BrowserSessionStateError("Only a suspended BrowserSession can be resumed");
      }
      if (row.controllerGeneration !== input.expectedControllerGeneration) {
        throw new BrowserSessionOperationConflictError(
          "BrowserSession controller authority changed",
        );
      }
      const [settled] = await tx
        .update(schema.browserSessions)
        .set({
          lifecycle: "suspended",
          failureCode: null,
          controllerId: null,
          controllerGeneration: null,
          placementInstanceId: null,
          controllerHeartbeatAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.browserSessions.workspaceId, input.workspaceId),
            eq(schema.browserSessions.id, input.browserSessionId),
            eq(schema.browserSessions.lifecycle, "lost"),
            eq(schema.browserSessions.failureCode, CONTROLLER_TRANSITION_EXPIRED),
            input.expectedControllerGeneration === null
              ? isNull(schema.browserSessions.controllerGeneration)
              : eq(schema.browserSessions.controllerGeneration, input.expectedControllerGeneration),
          ),
        )
        .returning({ id: schema.browserSessions.id });
      if (!settled) throw new Error("BrowserSession expired resume settlement was lost");
      await advanceWorkspaceInteractionRevision(tx, input.accountId, input.workspaceId);
      return true;
    }),
  );
}

/** Continue an expired resume on its retained controller generation after that
 * controller re-adopted the generation's own working copy. The browser keeps
 * its record, history and working profile; nothing is restored or discarded.
 * The new resume operation completes on that generation, and the expired one
 * stays settled as `outcome_unknown`. */
export async function continueExpiredBrowserSessionResume(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    browserSessionId: string;
    operationId: string;
    actorSubjectId: string;
    controller: InteractionControllerBinding;
    /** How the controller relaunched this headed browser, when it reports it. */
    display?: "window" | "offscreen" | null;
  },
): Promise<BrowserSessionMutationResponseValue> {
  const digest = lifecycleRequestDigest(input.browserSessionId, "resume", input.actorSubjectId);
  return await withRlsContext(db, input, async (scopedDb) =>
    scopedDb.transaction(async (txRaw) => {
      const tx = txRaw as unknown as Database;
      await lockBrowserSession(tx, input.workspaceId, input.browserSessionId);
      const existing = await loadOperation(tx, input.workspaceId, input.operationId);
      if (existing) {
        return await replayedMutation(tx, input.workspaceId, existing, {
          kind: "resume",
          digest,
        });
      }
      const row = await loadBrowserSessionRow(tx, input.workspaceId, input.browserSessionId);
      if (!row) throw new BrowserSessionNotFoundError("BrowserSession not found");
      const loss = await retainedWorkingCopyLoss(tx, row);
      if (!loss) {
        throw new BrowserSessionStateError("Only a suspended BrowserSession can be resumed");
      }
      // A retained binding must match exactly. A restarted controller's binding
      // was cleared, so the continuing controller must hold the generation of
      // the failed suspension that owns the working copy.
      if (
        row.controllerGeneration === null
          ? input.controller.controllerGeneration !== loss.controllerGeneration
          : row.controllerGeneration !== input.controller.controllerGeneration ||
            row.controllerId !== input.controller.controllerId ||
            row.placementInstanceId !== input.controller.placementInstanceId
      ) {
        throw new BrowserSessionOperationConflictError(
          "BrowserSession controller authority changed",
        );
      }
      const now = new Date();
      const [operationRow] = await tx
        .insert(schema.interactionOperations)
        .values({
          operationId: input.operationId,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          resourceKind: "browser_session",
          resourceId: input.browserSessionId,
          kind: "resume",
          requestDigest: digest,
          state: "completed",
          actorSubjectId: input.actorSubjectId,
          controllerGeneration: input.controller.controllerGeneration,
          dispatchedAt: now,
          settledAt: now,
        })
        .returning();
      if (!operationRow) throw new Error("BrowserSession resume continuation insert was lost");
      const [sessionRow] = await tx
        .update(schema.browserSessions)
        .set({
          lifecycle: "active",
          failureCode: null,
          controllerId: input.controller.controllerId,
          controllerGeneration: input.controller.controllerGeneration,
          placementInstanceId: input.controller.placementInstanceId,
          display: input.display ?? null,
          controllerHeartbeatAt: now,
          lastUsedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.browserSessions.workspaceId, input.workspaceId),
            eq(schema.browserSessions.id, input.browserSessionId),
            eq(schema.browserSessions.lifecycle, "lost"),
            eq(schema.browserSessions.failureCode, row.failureCode!),
            row.controllerGeneration === null
              ? isNull(schema.browserSessions.controllerGeneration)
              : eq(
                  schema.browserSessions.controllerGeneration,
                  input.controller.controllerGeneration,
                ),
          ),
        )
        .returning();
      if (!sessionRow) throw new Error("BrowserSession resume continuation was lost");
      const associations = await loadAssociations(tx, input.workspaceId, [input.browserSessionId]);
      await advanceWorkspaceInteractionRevision(tx, input.accountId, input.workspaceId);
      return BrowserSessionMutationResponse.parse({
        session: browserSessionFromRows(sessionRow, associations),
        operation: operationReceipt(operationRow, false),
      });
    }),
  );
}

/** Return a browser to suspended when its resume fails before controller
 * dispatch. Returns null once the operation was dispatched or settled, so the
 * caller's original error stands and the dispatched path keeps its own
 * settlement. */
export async function failBrowserSessionResumePreparation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    browserSessionId: string;
    error: InteractionErrorValue;
  },
): Promise<BrowserSessionMutationResponseValue | null> {
  return await failPreparedBrowserSessionTransition(db, {
    ...input,
    kind: "resume",
    transitionalLifecycle: "restoring",
    restoreLifecycle: "suspended",
  });
}
