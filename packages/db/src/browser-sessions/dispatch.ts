import {
  BrowserSessionMutationResponse,
  type BrowserSessionMutationResponse as BrowserSessionMutationResponseValue,
  InteractionControllerBinding,
  InteractionError,
  type InteractionError as InteractionErrorValue,
  type InteractionLifecycleOperationReceipt as InteractionLifecycleOperationReceiptValue,
} from "@opengeni/contracts";
import { and, eq, inArray } from "drizzle-orm";
import * as schema from "../schema";
import {
  type BrowserDeadlineCheckpointTarget,
  browserDeadlineCheckpoint,
} from "../browser-deadline-checkpoints";
import { prepareBrowserStateUploadInTransaction } from "../browser-state-artifacts";
import { type Database, withRlsContext } from "../database";
import { advanceWorkspaceInteractionRevision } from "../interaction-revisions";
import {
  BrowserSessionNotFoundError,
  BrowserSessionOperationConflictError,
  BrowserSessionStateError,
} from "./capabilities";
import {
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

export async function assertDeadlineCheckpointAuthority(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    browserSessionId: string;
    controllerGeneration: string;
    deadlineTarget?: BrowserDeadlineCheckpointTarget;
  },
): Promise<void> {
  const target = input.deadlineTarget;
  if (!target) return;
  if (
    target.accountId !== input.accountId ||
    target.workspaceId !== input.workspaceId ||
    target.browserSessionId !== input.browserSessionId ||
    target.controllerGeneration !== input.controllerGeneration ||
    (await browserDeadlineCheckpoint(db, target))?.operationId !== input.operationId
  ) {
    throw new BrowserSessionOperationConflictError("Browser deadline checkpoint authority changed");
  }
}

export async function dispatchBrowserSessionOperation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    browserSessionId: string;
    controllerGeneration: string;
    controller?: InteractionControllerBinding;
    stateUpload?: { objectKey: string; cleanupAfter: Date };
    deadlineTarget?: BrowserDeadlineCheckpointTarget;
  },
): Promise<InteractionLifecycleOperationReceiptValue> {
  const controller = input.controller ? InteractionControllerBinding.parse(input.controller) : null;
  if (controller && controller.controllerGeneration !== input.controllerGeneration) {
    throw new BrowserSessionOperationConflictError(
      "BrowserSession dispatch controller generations disagree",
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
        assertOperationResource(operation, input.browserSessionId);
        if (operation!.state === "prepared") {
          if (input.stateUpload) {
            await prepareBrowserStateUploadInTransaction(tx, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              operationId: input.operationId,
              sourceBrowserSessionId: input.browserSessionId,
              purpose: "private_checkpoint",
              ...input.stateUpload,
            });
          }
          if (controller) {
            await lockBrowserSession(tx, input.workspaceId, input.browserSessionId);
            const now = new Date();
            const [bound] = await tx
              .update(schema.browserSessions)
              .set({
                controllerId: controller.controllerId,
                controllerGeneration: controller.controllerGeneration,
                placementInstanceId: controller.placementInstanceId,
                controllerHeartbeatAt: now,
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.browserSessions.workspaceId, input.workspaceId),
                  eq(schema.browserSessions.id, input.browserSessionId),
                  inArray(schema.browserSessions.lifecycle, ["starting", "restoring"]),
                ),
              )
              .returning();
            if (!bound) {
              throw new BrowserSessionStateError(
                "BrowserSession cannot accept a controller dispatch binding",
              );
            }
          }
          const [updated] = await tx
            .update(schema.interactionOperations)
            .set({
              state: "dispatched",
              controllerGeneration: input.controllerGeneration,
              dispatchedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(schema.interactionOperations.operationId, input.operationId))
            .returning();
          if (!updated) throw new Error("BrowserSession operation dispatch was lost");
          return operationReceipt(updated, false);
        }
        if (
          operation!.controllerGeneration !== null &&
          operation!.controllerGeneration !== input.controllerGeneration
        ) {
          throw new BrowserSessionOperationConflictError(
            "BrowserSession operation belongs to another controller generation",
          );
        }
        if (controller) {
          const [row] = await tx
            .select()
            .from(schema.browserSessions)
            .where(
              and(
                eq(schema.browserSessions.workspaceId, input.workspaceId),
                eq(schema.browserSessions.id, input.browserSessionId),
              ),
            )
            .limit(1);
          const current = row ? controllerFromRow(row) : null;
          if (
            !current ||
            current.controllerId !== controller.controllerId ||
            current.controllerGeneration !== controller.controllerGeneration ||
            current.placementInstanceId !== controller.placementInstanceId
          ) {
            throw new BrowserSessionOperationConflictError(
              "BrowserSession dispatch belongs to another controller binding",
            );
          }
        }
        if (input.stateUpload && operation!.state === "dispatched") {
          await prepareBrowserStateUploadInTransaction(tx, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            operationId: input.operationId,
            sourceBrowserSessionId: input.browserSessionId,
            purpose: "private_checkpoint",
            ...input.stateUpload,
          });
        }
        return operationReceipt(operation!, true);
      }),
    undefined,
    input.deadlineTarget ? "none" : "shared",
  );
}

/** Pulse one exact dispatched lifecycle operation while its controller mutation
 * is still in flight. This is not viewer or resource activity: it exists only
 * so the global reaper can distinguish a long profile transfer from an API
 * caller that disappeared after dispatch. */
export async function touchInteractionOperation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    resourceId: string;
    controllerGeneration: string;
  },
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const [row] = await scopedDb
      .update(schema.interactionOperations)
      .set({ updatedAt: new Date() })
      .where(
        and(
          eq(schema.interactionOperations.accountId, input.accountId),
          eq(schema.interactionOperations.workspaceId, input.workspaceId),
          eq(schema.interactionOperations.operationId, input.operationId),
          eq(schema.interactionOperations.resourceId, input.resourceId),
          eq(schema.interactionOperations.state, "dispatched"),
          eq(schema.interactionOperations.controllerGeneration, input.controllerGeneration),
        ),
      )
      .returning({ operationId: schema.interactionOperations.operationId });
    return Boolean(row);
  });
}

export async function activateBrowserSession(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    browserSessionId: string;
    controller: InteractionControllerBinding;
    engineVersion: string | null;
    /** How the controller launched this headed browser, when it reports it. */
    display?: "window" | "offscreen" | null;
  },
): Promise<BrowserSessionMutationResponseValue> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockOperation(tx, input.workspaceId, input.operationId);
        const operation = await loadOperation(tx, input.workspaceId, input.operationId);
        assertOperationResource(operation, input.browserSessionId);
        if (operation!.state === "completed") {
          return await replayedMutation(tx, input.workspaceId, operation!, {
            kind: operation!.kind,
            digest: operation!.requestDigest,
          });
        }
        if (operation!.state !== "prepared" && operation!.state !== "dispatched") {
          throw new BrowserSessionStateError("BrowserSession operation is already terminal");
        }
        if (
          operation!.controllerGeneration !== null &&
          operation!.controllerGeneration !== input.controller.controllerGeneration
        ) {
          throw new BrowserSessionOperationConflictError(
            "BrowserSession activation has a stale controller generation",
          );
        }
        await lockBrowserSession(tx, input.workspaceId, input.browserSessionId);
        const [currentSession] = await tx
          .select({
            networkRouteId: schema.browserSessions.networkRouteId,
            networkRouteAuthorityDigest: schema.browserSessions.networkRouteAuthorityDigest,
          })
          .from(schema.browserSessions)
          .where(
            and(
              eq(schema.browserSessions.workspaceId, input.workspaceId),
              eq(schema.browserSessions.id, input.browserSessionId),
            ),
          )
          .limit(1);
        if (!currentSession) throw new BrowserSessionNotFoundError("BrowserSession not found");
        if (currentSession.networkRouteId && !currentSession.networkRouteAuthorityDigest) {
          throw new BrowserSessionStateError(
            "BrowserSession network route authority was not bound before activation",
          );
        }
        const now = new Date();
        const [sessionRow] = await tx
          .update(schema.browserSessions)
          .set({
            lifecycle: "active",
            controllerId: input.controller.controllerId,
            controllerGeneration: input.controller.controllerGeneration,
            placementInstanceId: input.controller.placementInstanceId,
            engineVersion: input.engineVersion,
            display: input.display ?? null,
            controllerHeartbeatAt: now,
            lastUsedAt: now,
            failureCode: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.browserSessions.workspaceId, input.workspaceId),
              eq(schema.browserSessions.id, input.browserSessionId),
              inArray(schema.browserSessions.lifecycle, ["starting", "restoring", "active"]),
            ),
          )
          .returning();
        if (!sessionRow) throw new BrowserSessionStateError("BrowserSession cannot be activated");
        const [operationRow] = await tx
          .update(schema.interactionOperations)
          .set({
            state: "completed",
            controllerGeneration: input.controller.controllerGeneration,
            dispatchedAt: operation!.dispatchedAt ?? now,
            settledAt: now,
            updatedAt: now,
          })
          .where(eq(schema.interactionOperations.operationId, input.operationId))
          .returning();
        if (!operationRow) throw new Error("BrowserSession operation completion was lost");
        const associations = await loadAssociations(tx, input.workspaceId, [
          input.browserSessionId,
        ]);
        await advanceWorkspaceInteractionRevision(tx, input.accountId, input.workspaceId);
        return BrowserSessionMutationResponse.parse({
          session: browserSessionFromRows(sessionRow, associations),
          operation: operationReceipt(operationRow, false),
        });
      }),
  );
}

export async function failBrowserSessionOperation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    browserSessionId: string;
    state?: "failed" | "outcome_unknown";
    onlyIfPreparedCreate?: boolean;
    error: InteractionErrorValue;
  },
): Promise<BrowserSessionMutationResponseValue> {
  const error = InteractionError.parse(input.error);
  return await withRlsContext(
    db,
    input,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockOperation(tx, input.workspaceId, input.operationId);
        const operation = await loadOperation(tx, input.workspaceId, input.operationId);
        assertOperationResource(operation, input.browserSessionId);
        if (
          operation!.state === "completed" ||
          operation!.state === "failed" ||
          operation!.state === "outcome_unknown" ||
          (input.onlyIfPreparedCreate &&
            (operation!.kind !== "create" ||
              operation!.state !== "prepared" ||
              operation!.controllerGeneration !== null))
        ) {
          return await replayedMutation(tx, input.workspaceId, operation!, {
            kind: operation!.kind,
            digest: operation!.requestDigest,
          });
        }
        await lockBrowserSession(tx, input.workspaceId, input.browserSessionId);
        const now = new Date();
        const preserveUncertainBinding = input.state === "outcome_unknown";
        const [sessionRow] = await tx
          .update(schema.browserSessions)
          .set({
            lifecycle: input.state === "outcome_unknown" ? "lost" : "failed",
            ...(preserveUncertainBinding
              ? {}
              : {
                  controllerId: null,
                  controllerGeneration: null,
                  placementInstanceId: null,
                }),
            ...(preserveUncertainBinding ? {} : { controllerHeartbeatAt: null }),
            failureCode: error.code,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.browserSessions.workspaceId, input.workspaceId),
              eq(schema.browserSessions.id, input.browserSessionId),
            ),
          )
          .returning();
        if (!sessionRow) throw new BrowserSessionNotFoundError("BrowserSession not found");
        const [operationRow] = await tx
          .update(schema.interactionOperations)
          .set({
            state: input.state ?? "failed",
            errorCode: error.code,
            errorMessage: error.message,
            errorRetryable: error.retryable,
            errorDetails: error.details ?? null,
            settledAt: now,
            updatedAt: now,
          })
          .where(eq(schema.interactionOperations.operationId, input.operationId))
          .returning();
        if (!operationRow) throw new Error("BrowserSession failure receipt was lost");
        const associations = await loadAssociations(tx, input.workspaceId, [
          input.browserSessionId,
        ]);
        await advanceWorkspaceInteractionRevision(tx, input.accountId, input.workspaceId);
        return BrowserSessionMutationResponse.parse({
          session: browserSessionFromRows(sessionRow, associations),
          operation: operationReceipt(operationRow, false),
        });
      }),
  );
}
