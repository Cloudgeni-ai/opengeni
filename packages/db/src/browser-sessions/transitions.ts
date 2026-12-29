import {
  BrowserSessionMutationResponse,
  type BrowserSessionMutationResponse as BrowserSessionMutationResponseValue,
  EPHEMERAL_CHROMIUM_DRIVER_ID,
  InteractionError,
  type InteractionError as InteractionErrorValue,
} from "@opengeni/contracts";
import { and, desc, eq, isNull } from "drizzle-orm";
import * as schema from "../schema";
import { markBrowserStateUploadsDeletePendingInTransaction } from "../browser-state-artifacts";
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
  loadOperation,
  lockBrowserSession,
  lockOperation,
  operationReceipt,
  postgresConstraint,
  replayedMutation,
} from "./rows";
import type { PrepareBrowserSessionLifecycleInput } from "./types";

export async function failPreparedBrowserSessionTransition(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    browserSessionId: string;
    kind: "suspend" | "resume" | "end";
    transitionalLifecycle: "suspending" | "restoring" | "ending";
    restoreLifecycle: BrowserSessionRow["lifecycle"];
    restoreFailureCode?: string | null;
    expectedControllerGeneration?: string | null;
    error: InteractionErrorValue;
  },
): Promise<BrowserSessionMutationResponseValue | null> {
  const error = InteractionError.parse(input.error);
  return await withRlsContext(
    db,
    input,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockOperation(tx, input.workspaceId, input.operationId);
        const operation = await loadOperation(tx, input.workspaceId, input.operationId);
        assertOperationResource(operation, input.browserSessionId, input.kind);
        if (operation.state !== "prepared" || operation.dispatchedAt) return null;

        await lockBrowserSession(tx, input.workspaceId, input.browserSessionId);
        if (input.expectedControllerGeneration !== undefined) {
          const [current] = await tx
            .select({ controllerGeneration: schema.browserSessions.controllerGeneration })
            .from(schema.browserSessions)
            .where(
              and(
                eq(schema.browserSessions.workspaceId, input.workspaceId),
                eq(schema.browserSessions.id, input.browserSessionId),
              ),
            )
            .limit(1);
          if (!current || current.controllerGeneration !== input.expectedControllerGeneration) {
            throw new BrowserSessionOperationConflictError(
              "Prepared BrowserSession controller generation changed",
            );
          }
        }
        const now = new Date();
        const [sessionRow] = await tx
          .update(schema.browserSessions)
          .set({
            lifecycle: input.restoreLifecycle,
            failureCode: input.restoreFailureCode ?? null,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.browserSessions.workspaceId, input.workspaceId),
              eq(schema.browserSessions.id, input.browserSessionId),
              eq(schema.browserSessions.lifecycle, input.transitionalLifecycle),
            ),
          )
          .returning();
        if (!sessionRow) {
          throw new BrowserSessionStateError("Prepared BrowserSession lifecycle changed state");
        }
        const [operationRow] = await tx
          .update(schema.interactionOperations)
          .set({
            state: "failed",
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

async function linkedComputerIsLive(
  tx: Database,
  workspaceId: string,
  computerSessionId: string,
): Promise<boolean> {
  const [computer] = await tx
    .select({ lifecycle: schema.computerSessions.lifecycle })
    .from(schema.computerSessions)
    .where(
      and(
        eq(schema.computerSessions.workspaceId, workspaceId),
        eq(schema.computerSessions.id, computerSessionId),
      ),
    )
    .limit(1);
  return computer !== undefined && !["ended", "failed", "lost"].includes(computer.lifecycle);
}

export async function prepareBrowserSessionLifecycleTransition(
  db: Database,
  input: PrepareBrowserSessionLifecycleInput,
  transition: {
    kind: "suspend" | "resume";
    terminalLifecycle: "suspended" | "active";
    targetLifecycle: "suspending" | "restoring";
    assertReady: (row: BrowserSessionRow) => void;
    /** Checked under the row lock before anything is written. */
    claim?: (tx: Database, row: BrowserSessionRow) => Promise<void>;
  },
): Promise<BrowserSessionMutationResponseValue> {
  const digest = lifecycleRequestDigest(
    input.browserSessionId,
    transition.kind,
    input.actorSubjectId,
  );
  try {
    return await withRlsContext(
      db,
      input,
      async (scopedDb) =>
        await scopedDb.transaction(async (txRaw) => {
          const tx = txRaw as unknown as Database;
          await lockBrowserSession(tx, input.workspaceId, input.browserSessionId);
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
          if (!row) throw new BrowserSessionNotFoundError("BrowserSession not found");

          const existing = await loadOperation(tx, input.workspaceId, input.operationId);
          if (existing) {
            return await replayedMutation(tx, input.workspaceId, existing, {
              kind: transition.kind,
              digest,
            });
          }

          if (transition.claim) await transition.claim(tx, row);
          const terminal = row.lifecycle === transition.terminalLifecycle;
          if (!terminal) transition.assertReady(row);
          const now = new Date();
          // A saved browser outlives the desktop it was shown on: that desktop
          // stops with its box (idle release, provider deadline). Resume
          // restores the profile on its own display instead of failing on a
          // dead link.
          const unlinkStoppedComputer =
            !terminal &&
            transition.kind === "resume" &&
            row.linkedComputerSessionId !== null &&
            !(await linkedComputerIsLive(tx, input.workspaceId, row.linkedComputerSessionId));
          const [operation] = await tx
            .insert(schema.interactionOperations)
            .values({
              operationId: input.operationId,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              resourceKind: "browser_session",
              resourceId: input.browserSessionId,
              kind: transition.kind,
              requestDigest: digest,
              state: terminal ? "completed" : "prepared",
              actorSubjectId: input.actorSubjectId,
              ...(terminal ? { dispatchedAt: now, settledAt: now } : {}),
            })
            .returning();
          if (!operation) throw new Error("BrowserSession lifecycle operation insert was lost");

          const sessionRow = terminal
            ? row
            : (
                await tx
                  .update(schema.browserSessions)
                  .set({
                    lifecycle: transition.targetLifecycle,
                    failureCode: null,
                    ...(transition.kind === "resume"
                      ? {
                          networkRouteCredentialVersion: null,
                          networkRouteAuthorityDigest: null,
                        }
                      : {}),
                    ...(unlinkStoppedComputer ? { linkedComputerSessionId: null } : {}),
                    updatedAt: now,
                  })
                  .where(
                    and(
                      eq(schema.browserSessions.workspaceId, input.workspaceId),
                      eq(schema.browserSessions.id, input.browserSessionId),
                    ),
                  )
                  .returning()
              )[0];
          if (!sessionRow) throw new Error("BrowserSession lifecycle transition was lost");
          const associations = await loadAssociations(tx, input.workspaceId, [
            input.browserSessionId,
          ]);
          if (!terminal) {
            await advanceWorkspaceInteractionRevision(tx, input.accountId, input.workspaceId);
          }
          return BrowserSessionMutationResponse.parse({
            session: browserSessionFromRows(sessionRow, associations),
            operation: operationReceipt(operation, false),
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

export const CONTROLLER_TRANSITION_EXPIRED = "controller_transition_expired";

const CONTROLLER_RESOURCE_MISSING = "controller_resource_missing";

/** A lost browser whose controller may still hold its own working copy:
 *
 * - an expired resume (`controller_transition_expired`, latest operation an
 *   unknown-outcome resume). It never became active again, so its durable
 *   state is unchanged and settling it back to suspended loses nothing;
 * - a browser whose suspension found its controller had restarted and
 *   forgotten it (`controller_resource_missing`, latest operation a failed
 *   suspend). Its working copy is newer than any checkpoint, so it may only
 *   be continued from that copy, never silently returned to an older one.
 *
 * `controllerGeneration` is the generation that owns the working copy: the
 * retained binding, or for a restarted controller whose binding was cleared,
 * the generation of the failed suspension. */
type RetainedWorkingCopyLoss = { controllerGeneration: string | null; settleable: boolean };

export async function retainedWorkingCopyLoss(
  tx: Database,
  row: BrowserSessionRow,
): Promise<RetainedWorkingCopyLoss | null> {
  if (
    row.lifecycle !== "lost" ||
    (row.failureCode !== CONTROLLER_TRANSITION_EXPIRED &&
      row.failureCode !== CONTROLLER_RESOURCE_MISSING) ||
    row.driverId === EPHEMERAL_CHROMIUM_DRIVER_ID ||
    // Settling an expired resume restores its durable state, so it needs one.
    (row.failureCode === CONTROLLER_TRANSITION_EXPIRED &&
      !row.privateCheckpointArtifactId &&
      !row.baseRevisionId)
  ) {
    return null;
  }
  const [latest] = await tx
    .select({
      kind: schema.interactionOperations.kind,
      state: schema.interactionOperations.state,
      controllerGeneration: schema.interactionOperations.controllerGeneration,
    })
    .from(schema.interactionOperations)
    .where(
      and(
        eq(schema.interactionOperations.workspaceId, row.workspaceId),
        eq(schema.interactionOperations.resourceKind, "browser_session"),
        eq(schema.interactionOperations.resourceId, row.id),
      ),
    )
    .orderBy(desc(schema.interactionOperations.createdAt))
    .limit(1);
  if (
    !latest ||
    (row.controllerGeneration !== null && latest.controllerGeneration !== row.controllerGeneration)
  ) {
    return null;
  }
  if (row.failureCode === CONTROLLER_TRANSITION_EXPIRED) {
    return latest.kind === "resume" && latest.state === "outcome_unknown"
      ? { controllerGeneration: row.controllerGeneration, settleable: true }
      : null;
  }
  return latest.kind === "suspend" && latest.state === "failed" && latest.controllerGeneration
    ? { controllerGeneration: latest.controllerGeneration, settleable: false }
    : null;
}

export async function failBrowserSessionTransition(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    operationId: string;
    browserSessionId: string;
    controllerGeneration: string | null;
    kind: "suspend" | "resume";
    expectedLifecycle: "suspending" | "restoring";
    resultLifecycle: "active" | "suspended" | "lost";
    state?: "failed" | "outcome_unknown";
    clearController: boolean;
    error: InteractionErrorValue;
  },
): Promise<BrowserSessionMutationResponseValue> {
  const failure = InteractionError.parse(input.error);
  return await withRlsContext(
    db,
    input,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockOperation(tx, input.workspaceId, input.operationId);
        const operation = await loadOperation(tx, input.workspaceId, input.operationId);
        assertOperationResource(operation, input.browserSessionId, input.kind);
        if (
          operation!.state === "completed" ||
          operation!.state === "failed" ||
          operation!.state === "outcome_unknown"
        ) {
          return await replayedMutation(tx, input.workspaceId, operation!, {
            kind: input.kind,
            digest: operation!.requestDigest,
          });
        }
        if (operation!.controllerGeneration !== input.controllerGeneration) {
          throw new BrowserSessionOperationConflictError(
            "BrowserSession lifecycle failure has a stale controller generation",
          );
        }
        await lockBrowserSession(tx, input.workspaceId, input.browserSessionId);
        const now = new Date();
        const [sessionRow] = await tx
          .update(schema.browserSessions)
          .set({
            lifecycle: input.resultLifecycle,
            ...(input.clearController
              ? {
                  controllerId: null,
                  controllerGeneration: null,
                  placementInstanceId: null,
                  controllerHeartbeatAt: null,
                }
              : {}),
            failureCode: input.resultLifecycle === "lost" ? CONTROLLER_RESOURCE_MISSING : null,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.browserSessions.workspaceId, input.workspaceId),
              eq(schema.browserSessions.id, input.browserSessionId),
              eq(schema.browserSessions.lifecycle, input.expectedLifecycle),
              input.controllerGeneration === null
                ? isNull(schema.browserSessions.controllerGeneration)
                : eq(schema.browserSessions.controllerGeneration, input.controllerGeneration),
            ),
          )
          .returning();
        const [operationRow] = await tx
          .update(schema.interactionOperations)
          .set({
            state: input.state ?? "failed",
            errorCode: failure.code,
            errorMessage: failure.message,
            errorRetryable: failure.retryable,
            errorDetails: failure.details ?? null,
            settledAt: now,
            updatedAt: now,
          })
          .where(eq(schema.interactionOperations.operationId, input.operationId))
          .returning();
        if (!sessionRow || !operationRow) {
          throw new Error("BrowserSession lifecycle failure settlement was lost");
        }
        if (input.kind === "suspend") {
          await markBrowserStateUploadsDeletePendingInTransaction(tx, input);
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
  );
}
