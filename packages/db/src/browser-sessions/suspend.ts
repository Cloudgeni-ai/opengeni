import {
  BrowserSessionCapabilities,
  BrowserSessionMutationResponse,
  type BrowserSessionMutationResponse as BrowserSessionMutationResponseValue,
  type InteractionError as InteractionErrorValue,
} from "@opengeni/contracts";
import { and, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as schema from "../schema";
import type { BrowserDeadlineCheckpointTarget } from "../browser-deadline-checkpoints";
import {
  type BrowserStateArtifactCommitInput,
  commitBrowserStateUploadInTransaction,
  validateBrowserStateArtifactCommitInput,
} from "../browser-state-artifacts";
import { type Database, withRlsContext } from "../database";
import { advanceWorkspaceInteractionRevision } from "../interaction-revisions";
import {
  BrowserCapacitySuspendClaimRejectedError,
  BrowserSessionNotFoundError,
  BrowserSessionOperationConflictError,
  BrowserSessionStateError,
} from "./capabilities";
import { assertDeadlineCheckpointAuthority } from "./dispatch";
import {
  type BrowserSessionRow,
  assertOperationResource,
  browserSessionFromRows,
  controllerFromRow,
  loadAssociations,
  loadOperation,
  lockBrowserSession,
  lockOperation,
  operationReceipt,
  replayedMutation,
} from "./rows";
import {
  failBrowserSessionTransition,
  failPreparedBrowserSessionTransition,
  prepareBrowserSessionLifecycleTransition,
} from "./transitions";
import type { BrowserCapacitySuspendClaim, PrepareBrowserSessionLifecycleInput } from "./types";

export async function prepareBrowserSessionSuspend(
  db: Database,
  input: PrepareBrowserSessionLifecycleInput & {
    /** Set for a capacity save; see {@link BrowserCapacitySuspendClaim}. A
     * browser that no longer qualifies, including one already suspended by
     * another save, is refused with BrowserCapacitySuspendClaimRejectedError. */
    capacityClaim?: BrowserCapacitySuspendClaim;
  },
): Promise<BrowserSessionMutationResponseValue> {
  const claim = input.capacityClaim;
  return await prepareBrowserSessionLifecycleTransition(db, input, {
    kind: "suspend",
    terminalLifecycle: "suspended",
    targetLifecycle: "suspending",
    ...(claim
      ? {
          claim: async (tx: Database, row: BrowserSessionRow) => {
            if (
              row.lifecycle !== "active" ||
              row.placementInstanceId !== claim.placementInstanceId ||
              row.controllerGeneration !== claim.controllerGeneration ||
              !row.lastUsedAt ||
              row.lastUsedAt.getTime() >= claim.idleBefore.getTime()
            ) {
              throw new BrowserCapacitySuspendClaimRejectedError(
                "BrowserSession is no longer idle on this controller",
              );
            }
            const [inFlight] = await tx
              .select({ operationId: schema.interactionOperations.operationId })
              .from(schema.interactionOperations)
              .where(
                and(
                  eq(schema.interactionOperations.workspaceId, row.workspaceId),
                  eq(schema.interactionOperations.resourceKind, "browser_session"),
                  eq(schema.interactionOperations.resourceId, row.id),
                  inArray(schema.interactionOperations.state, ["prepared", "dispatched"]),
                ),
              )
              .limit(1);
            if (inFlight) {
              throw new BrowserCapacitySuspendClaimRejectedError(
                "BrowserSession has an operation in flight",
              );
            }
          },
        }
      : {}),
    assertReady: (row) => {
      if (row.lifecycle !== "active" || !controllerFromRow(row)) {
        throw new BrowserSessionStateError("Only an active BrowserSession can be suspended");
      }
      const capabilities = BrowserSessionCapabilities.parse(row.capabilities);
      if (!capabilities.privateCheckpoint) {
        throw new BrowserSessionStateError("BrowserSession does not support private checkpoints");
      }
    },
  });
}

/** Restore the active controller when placement fails before a suspend was dispatched. */
export async function failPreparedBrowserSessionSuspend(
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
    kind: "suspend",
    transitionalLifecycle: "suspending",
    restoreLifecycle: "active",
  });
}

export async function commitBrowserSessionSuspension(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    browserSessionId: string;
    controllerGeneration: string;
    artifact: BrowserStateArtifactCommitInput;
    deadlineTarget?: BrowserDeadlineCheckpointTarget;
  },
): Promise<BrowserSessionMutationResponseValue> {
  let artifact: BrowserStateArtifactCommitInput;
  try {
    artifact = validateBrowserStateArtifactCommitInput(input.workspaceId, input.artifact);
  } catch (error) {
    throw new BrowserSessionStateError(
      error instanceof Error ? error.message : "Browser checkpoint metadata is invalid",
    );
  }
  return await withRlsContext(
    db,
    input,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await assertDeadlineCheckpointAuthority(tx, input);
        await lockOperation(tx, input.workspaceId, input.operationId);
        const operation = await loadOperation(tx, input.workspaceId, input.operationId);
        assertOperationResource(operation, input.browserSessionId, "suspend");
        if (operation!.state === "completed") {
          return await replayedMutation(tx, input.workspaceId, operation!, {
            kind: "suspend",
            digest: operation!.requestDigest,
          });
        }
        if (operation!.state !== "dispatched") {
          throw new BrowserSessionStateError("BrowserSession suspension is not dispatched");
        }
        if (operation!.controllerGeneration !== input.controllerGeneration) {
          throw new BrowserSessionOperationConflictError(
            "BrowserSession suspension controller generation changed",
          );
        }

        await lockBrowserSession(tx, input.workspaceId, input.browserSessionId);
        const [current] = await tx
          .select()
          .from(schema.browserSessions)
          .where(
            and(
              eq(schema.browserSessions.workspaceId, input.workspaceId),
              eq(schema.browserSessions.id, input.browserSessionId),
            ),
          )
          .limit(1);
        if (!current) throw new BrowserSessionNotFoundError("BrowserSession not found");
        if (
          current.lifecycle !== "suspending" ||
          current.controllerGeneration !== input.controllerGeneration
        ) {
          throw new BrowserSessionOperationConflictError(
            "BrowserSession suspension controller authority changed",
          );
        }

        const now = new Date();
        const artifactId = randomUUID();
        const [artifactRow] = await tx
          .insert(schema.browserStateArtifacts)
          .values({
            id: artifactId,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sourceBrowserSessionId: input.browserSessionId,
            purpose: "private_checkpoint",
            ...artifact,
          })
          .returning({ id: schema.browserStateArtifacts.id });
        if (!artifactRow) throw new Error("Browser checkpoint artifact insert was lost");
        await commitBrowserStateUploadInTransaction(tx, {
          workspaceId: input.workspaceId,
          operationId: input.operationId,
          sourceBrowserSessionId: input.browserSessionId,
          purpose: "private_checkpoint",
          objectKey: artifact.objectKey,
          artifactId,
        });

        if (current.privateCheckpointArtifactId) {
          const [retired] = await tx
            .update(schema.browserStateArtifacts)
            .set({ state: "delete_pending", retainedUntil: now })
            .where(
              and(
                eq(schema.browserStateArtifacts.workspaceId, input.workspaceId),
                eq(schema.browserStateArtifacts.id, current.privateCheckpointArtifactId),
                eq(schema.browserStateArtifacts.sourceBrowserSessionId, input.browserSessionId),
                eq(schema.browserStateArtifacts.purpose, "private_checkpoint"),
                eq(schema.browserStateArtifacts.state, "available"),
              ),
            )
            .returning({ id: schema.browserStateArtifacts.id });
          if (!retired) {
            throw new BrowserSessionStateError(
              "BrowserSession previous private checkpoint authority is inconsistent",
            );
          }
        }

        const [sessionRow] = await tx
          .update(schema.browserSessions)
          .set({
            lifecycle: "suspended",
            privateCheckpointArtifactId: artifactId,
            failureCode: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.browserSessions.workspaceId, input.workspaceId),
              eq(schema.browserSessions.id, input.browserSessionId),
              eq(schema.browserSessions.lifecycle, "suspending"),
              eq(schema.browserSessions.controllerGeneration, input.controllerGeneration),
            ),
          )
          .returning();
        const [operationRow] = await tx
          .update(schema.interactionOperations)
          .set({ state: "completed", settledAt: now, updatedAt: now })
          .where(
            and(
              eq(schema.interactionOperations.workspaceId, input.workspaceId),
              eq(schema.interactionOperations.operationId, input.operationId),
              eq(schema.interactionOperations.state, "dispatched"),
            ),
          )
          .returning();
        if (!sessionRow || !operationRow) {
          throw new Error("BrowserSession suspension completion was lost");
        }
        const associations = await loadAssociations(tx, input.workspaceId, [
          input.browserSessionId,
        ]);
        await advanceWorkspaceInteractionRevision(tx, input.accountId, input.workspaceId);
        return BrowserSessionMutationResponse.parse({
          session: browserSessionFromRows(sessionRow, associations),
          operation: operationReceipt(operationRow, false),
        });
      }),
    undefined,
    input.deadlineTarget ? "none" : "shared",
  );
}

export async function clearSuspendedBrowserSessionController(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    browserSessionId: string;
    expectedControllerGeneration: string;
  },
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) =>
    scopedDb.transaction(async (txRaw) => {
      const tx = txRaw as unknown as Database;
      await lockBrowserSession(tx, input.workspaceId, input.browserSessionId);
      const [current] = await tx
        .select()
        .from(schema.browserSessions)
        .where(
          and(
            eq(schema.browserSessions.workspaceId, input.workspaceId),
            eq(schema.browserSessions.id, input.browserSessionId),
          ),
        )
        .limit(1);
      if (!current) throw new BrowserSessionNotFoundError("BrowserSession not found");
      if (current.lifecycle !== "suspended") {
        throw new BrowserSessionStateError("BrowserSession is not suspended");
      }
      if (!current.controllerGeneration) return false;
      if (current.controllerGeneration !== input.expectedControllerGeneration) {
        throw new BrowserSessionOperationConflictError(
          "BrowserSession suspension cleanup has a stale controller generation",
        );
      }
      const [cleared] = await tx
        .update(schema.browserSessions)
        .set({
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
            eq(schema.browserSessions.lifecycle, "suspended"),
            eq(schema.browserSessions.controllerGeneration, input.expectedControllerGeneration),
          ),
        )
        .returning({ id: schema.browserSessions.id });
      if (!cleared) throw new Error("BrowserSession suspension cleanup was lost");
      await advanceWorkspaceInteractionRevision(tx, input.accountId, input.workspaceId);
      return true;
    }),
  );
}

export async function failBrowserSessionSuspension(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    browserSessionId: string;
    controllerGeneration: string;
    state?: "failed" | "outcome_unknown";
    missingControllerSession?: boolean;
    error: InteractionErrorValue;
  },
): Promise<BrowserSessionMutationResponseValue> {
  return await failBrowserSessionTransition(db, {
    ...input,
    kind: "suspend",
    expectedLifecycle: "suspending",
    resultLifecycle: input.missingControllerSession ? "lost" : "active",
    clearController: input.missingControllerSession === true,
  });
}

export async function failBrowserSessionResume(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    browserSessionId: string;
    controllerGeneration: string;
    error: InteractionErrorValue;
  },
): Promise<BrowserSessionMutationResponseValue> {
  return await failBrowserSessionTransition(db, {
    ...input,
    kind: "resume",
    expectedLifecycle: "restoring",
    resultLifecycle: "suspended",
    state: "failed",
    clearController: true,
  });
}
