import {
  BrowserSessionMutationResponse,
  type BrowserSessionMutationResponse as BrowserSessionMutationResponseValue,
  type InteractionError as InteractionErrorValue,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { advanceWorkspaceInteractionRevision } from "../interaction-revisions";
import {
  BrowserSessionNotFoundError,
  BrowserSessionOperationConflictError,
  BrowserSessionStateError,
} from "./capabilities";
import { lifecycleRequestDigest } from "./create";
import {
  type BrowserSessionRow,
  assertOperationResource,
  browserSessionFromRows,
  loadAssociations,
  loadBrowserSession,
  loadOperation,
  lockBrowserSession,
  lockOperation,
  operationReceipt,
  postgresConstraint,
  replayedMutation,
} from "./rows";
import { failPreparedBrowserSessionTransition } from "./transitions";
import type { PrepareBrowserSessionEndInput } from "./types";

/** Restore the previous lifecycle when an end fails before controller dispatch. */
export async function failPreparedBrowserSessionEnd(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    browserSessionId: string;
    restoreLifecycle: BrowserSessionRow["lifecycle"];
    restoreFailureCode: string | null;
    expectedControllerGeneration: string | null;
    error: InteractionErrorValue;
  },
): Promise<BrowserSessionMutationResponseValue | null> {
  return await failPreparedBrowserSessionTransition(db, {
    ...input,
    kind: "end",
    transitionalLifecycle: "ending",
  });
}

export async function prepareBrowserSessionEnd(
  db: Database,
  input: PrepareBrowserSessionEndInput,
): Promise<BrowserSessionMutationResponseValue> {
  const digest = lifecycleRequestDigest(input.browserSessionId, "end", input.actorSubjectId);
  try {
    return await withRlsContext(
      db,
      input,
      async (scopedDb) =>
        await scopedDb.transaction(async (txRaw) => {
          const tx = txRaw as unknown as Database;
          await lockBrowserSession(tx, input.workspaceId, input.browserSessionId);
          const session = await loadBrowserSession(tx, input.workspaceId, input.browserSessionId);
          if (!session) throw new BrowserSessionNotFoundError("BrowserSession not found");
          if (
            (input.expectedLifecycle !== undefined &&
              session.lifecycle !== input.expectedLifecycle) ||
            (input.expectedFailureCode !== undefined &&
              session.failureCode !== input.expectedFailureCode) ||
            (input.expectedControllerGeneration !== undefined &&
              (session.controller?.controllerGeneration ?? null) !==
                input.expectedControllerGeneration)
          ) {
            throw new BrowserSessionOperationConflictError(
              "BrowserSession changed before end preparation",
            );
          }
          const now = new Date();
          const terminal = session.lifecycle === "ended";
          const [insertedOperation] = await tx
            .insert(schema.interactionOperations)
            .values({
              operationId: input.operationId,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              resourceKind: "browser_session",
              resourceId: input.browserSessionId,
              kind: "end",
              requestDigest: digest,
              state: terminal ? "completed" : "prepared",
              actorSubjectId: input.actorSubjectId,
              ...(terminal ? { dispatchedAt: now, settledAt: now } : {}),
            })
            .onConflictDoNothing({
              target: schema.interactionOperations.operationId,
            })
            .returning();
          if (!insertedOperation) {
            const existing = await loadOperation(tx, input.workspaceId, input.operationId);
            if (!existing) {
              throw new BrowserSessionOperationConflictError(
                "Interaction operation id belongs to another workspace",
              );
            }
            return await replayedMutation(tx, input.workspaceId, existing, {
              kind: "end",
              digest,
            });
          }
          if (terminal) {
            return BrowserSessionMutationResponse.parse({
              session,
              operation: operationReceipt(insertedOperation, false),
            });
          }
          const [sessionRow] = await tx
            .update(schema.browserSessions)
            .set({ lifecycle: "ending", failureCode: null, updatedAt: now })
            .where(
              and(
                eq(schema.browserSessions.workspaceId, input.workspaceId),
                eq(schema.browserSessions.id, input.browserSessionId),
              ),
            )
            .returning();
          if (!sessionRow) throw new BrowserSessionNotFoundError("BrowserSession not found");
          const associations = await loadAssociations(tx, input.workspaceId, [
            input.browserSessionId,
          ]);
          await advanceWorkspaceInteractionRevision(tx, input.accountId, input.workspaceId);
          return BrowserSessionMutationResponse.parse({
            session: browserSessionFromRows(sessionRow, associations),
            operation: operationReceipt(insertedOperation, false),
          });
        }),
    );
  } catch (error) {
    if (postgresConstraint(error) === "interaction_operations_active_resource_uq") {
      throw new BrowserSessionOperationConflictError(
        "BrowserSession already has an active lifecycle operation",
      );
    }
    throw error;
  }
}

export async function completeBrowserSessionEnd(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    browserSessionId: string;
    expectedControllerGeneration: string | null;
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
        assertOperationResource(operation, input.browserSessionId, "end");
        if (operation!.state === "completed") {
          return await replayedMutation(tx, input.workspaceId, operation!, {
            kind: "end",
            digest: operation!.requestDigest,
          });
        }
        if (operation!.state !== "prepared" && operation!.state !== "dispatched") {
          throw new BrowserSessionStateError("BrowserSession end operation is already terminal");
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
        if (current.controllerGeneration !== input.expectedControllerGeneration) {
          throw new BrowserSessionOperationConflictError(
            "BrowserSession end has a stale controller generation",
          );
        }
        const now = new Date();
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
              "BrowserSession private checkpoint authority is inconsistent",
            );
          }
        }
        const [sessionRow] = await tx
          .update(schema.browserSessions)
          .set({
            lifecycle: "ended",
            controllerId: null,
            controllerGeneration: null,
            placementInstanceId: null,
            controllerHeartbeatAt: null,
            privateCheckpointArtifactId: null,
            failureCode: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.browserSessions.workspaceId, input.workspaceId),
              eq(schema.browserSessions.id, input.browserSessionId),
            ),
          )
          .returning();
        const [operationRow] = await tx
          .update(schema.interactionOperations)
          .set({
            state: "completed",
            controllerGeneration: input.expectedControllerGeneration,
            dispatchedAt: operation!.dispatchedAt ?? now,
            settledAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.interactionOperations.workspaceId, input.workspaceId),
              eq(schema.interactionOperations.operationId, input.operationId),
            ),
          )
          .returning();
        if (!sessionRow || !operationRow) throw new Error("BrowserSession end completion was lost");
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
