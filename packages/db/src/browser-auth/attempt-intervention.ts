import {
  type InteractionIntervention as InteractionInterventionValue,
  RequestHumanInteractionToolInput,
  type RequestHumanInteractionToolInput as RequestHumanInteractionToolInputValue,
} from "@opengeni/contracts";
import { and, eq, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { advanceWorkspaceInteractionRevision } from "../interaction-revisions";
import { loadAuthRunRow } from "./auth-runs";
import { assertActiveInteractionResource, interventionFromRow } from "./interventions";
import {
  type AuthRunRow,
  InteractionResourceConflictError,
  InteractionResourceNotFoundError,
  InteractionResourceStateError,
} from "./operations";
import { postgresConstraint } from "../browser-sessions/rows";

export type AttemptInteractionInterventionRequest = {
  id: string;
  operationId: string;
  accountId: string;
  workspaceId: string;
  originatingSessionId: string;
  originatingTurnId: string;
  originatingAttemptId: string;
  toolCallId: string;
  input: RequestHumanInteractionToolInputValue;
  /**
   * The target as the worker read it when the turn paused. It supplies the
   * generations a request left out; a string says why it could not be read.
   */
  currentTarget?: InteractionRequestCurrentTarget | string;
};

export type InteractionRequestCurrentTarget = {
  controllerGeneration: string;
  targetGeneration: string;
  documentGeneration: string | null;
};

/**
 * An interaction_request_human call the pause could not record. `refusal` is
 * the call's tool result: what happened in plain words and what to do next.
 * Nothing was written for the call.
 */
export class InteractionRequestRefusedError extends Error {
  readonly name = "InteractionRequestRefusedError";
  get refusal(): string {
    return this.message;
  }
}

const OBSERVE_AND_ASK_AGAIN =
  "Observe the tab or window again, then call interaction_request_human again if a person still needs to act there.";

const ASK_WITHOUT_GENERATIONS =
  "Call interaction_request_human again and leave out expectedControllerGeneration, expectedTargetGeneration and expectedDocumentGeneration; they are read from the tab or window when the turn pauses.";

const ASK_WITHOUT_AUTH_RUN =
  "Call interaction_request_human again without authRunId and the expected generation fields, or wait with operation=wait and the interventionId browser_auth returned.";

const WAIT_ONLY_FOR_RETURNED =
  "Use operation=wait only with an interventionId browser_auth returned in this turn; otherwise ask with operation=request.";

function plainReason(reason: string): string {
  return reason.trim().replace(/[.\s]+$/u, "");
}

function refuseRequest(reason: string, next: string): InteractionRequestRefusedError {
  return new InteractionRequestRefusedError(
    `Nothing was requested: ${plainReason(reason)}. ${next}`,
  );
}

function refuseWait(reason: string, next: string): InteractionRequestRefusedError {
  return new InteractionRequestRefusedError(`Not waiting: ${plainReason(reason)}. ${next}`);
}

function isOpenInterventionUniqueViolation(error: unknown): boolean {
  const constraint = postgresConstraint(error);
  return (
    constraint === "interaction_interventions_open_target_kind_uq" ||
    constraint === "interaction_interventions_open_auth_run_uq"
  );
}

/**
 * Persist one interaction interruption inside the same transaction as its
 * frozen Agent RunState. This is deliberately transaction-local: callers must
 * already hold the session/turn/attempt settlement locks and RLS context.
 * A call that cannot be recorded throws InteractionRequestRefusedError, whose
 * refusal becomes the call's result; callers run this in a savepoint so the
 * refusal leaves nothing behind.
 */
export async function persistAttemptInteractionInterventionInTransaction(
  db: Database,
  raw: AttemptInteractionInterventionRequest,
): Promise<InteractionInterventionValue> {
  const input = RequestHumanInteractionToolInput.parse(raw.input);
  if (Buffer.byteLength(raw.toolCallId) < 1 || Buffer.byteLength(raw.toolCallId) > 1_024) {
    throw new Error("Interaction tool call id is invalid");
  }
  if (input.operation === "wait") {
    const interventionId = input.interventionId;
    const [current] = await db
      .select()
      .from(schema.interactionInterventions)
      .where(
        and(
          eq(schema.interactionInterventions.workspaceId, raw.workspaceId),
          eq(schema.interactionInterventions.id, interventionId),
        ),
      )
      .for("update")
      .limit(1);
    if (!current) {
      throw refuseWait(`intervention ${interventionId} was not found`, WAIT_ONLY_FOR_RETURNED);
    }
    if (current.status !== "open" || current.expiresAt.getTime() <= Date.now()) {
      throw refuseWait(
        `intervention ${interventionId} is no longer open; it was finished, dismissed or expired`,
        "Observe the tab or window again, then call interaction_request_human with operation=request if a person still needs to act there.",
      );
    }
    if (
      current.originatingSessionId !== raw.originatingSessionId ||
      current.originatingTurnId !== raw.originatingTurnId
    ) {
      throw refuseWait(
        `intervention ${interventionId} was opened by another agent turn`,
        WAIT_ONLY_FOR_RETURNED,
      );
    }
    if (
      current.originatingToolCallId !== null &&
      current.originatingToolCallId !== raw.toolCallId
    ) {
      throw refuseWait(
        `another interaction_request_human call already waits for intervention ${interventionId}`,
        "That call's result says how the person finished; do not wait for it twice.",
      );
    }
    const row =
      current.originatingToolCallId === raw.toolCallId
        ? current
        : (
            await db
              .update(schema.interactionInterventions)
              .set({
                originatingToolCallId: raw.toolCallId,
                updatedAt: sql`now()`,
              })
              .where(
                and(
                  eq(schema.interactionInterventions.workspaceId, raw.workspaceId),
                  eq(schema.interactionInterventions.id, current.id),
                  eq(schema.interactionInterventions.version, current.version),
                  eq(schema.interactionInterventions.status, "open"),
                  sql`${schema.interactionInterventions.originatingToolCallId} is null`,
                ),
              )
              .returning()
          )[0];
    if (!row) {
      throw refuseWait(
        `intervention ${interventionId} changed while this call started waiting`,
        "Call interaction_request_human with operation=wait again.",
      );
    }
    return interventionFromRow(row);
  }

  // A re-freeze (another approval of the same pause was answered first)
  // finds the intervention it recorded before; the person may already be
  // acting on it, so it stands without checking the target again.
  const [existing] = await db
    .select()
    .from(schema.interactionInterventions)
    .where(
      and(
        eq(schema.interactionInterventions.workspaceId, raw.workspaceId),
        eq(schema.interactionInterventions.id, raw.id),
      ),
    )
    .for("update")
    .limit(1);
  if (existing) {
    const matches = (requested: string | null | undefined, recorded: string | null) =>
      requested === undefined || requested === recorded;
    if (
      existing.operationId !== raw.operationId ||
      existing.originatingSessionId !== raw.originatingSessionId ||
      existing.originatingTurnId !== raw.originatingTurnId ||
      existing.originatingToolCallId !== raw.toolCallId ||
      existing.resourceKind !== input.resourceKind ||
      existing.resourceId !== input.resourceId ||
      existing.targetId !== input.targetId ||
      !matches(input.expectedControllerGeneration, existing.controllerGeneration) ||
      !matches(input.expectedTargetGeneration, existing.targetGeneration) ||
      !matches(input.expectedDocumentGeneration, existing.documentGeneration) ||
      existing.kind !== input.kind ||
      existing.reason !== input.reason ||
      existing.authRunId !== (input.authRunId ?? null) ||
      existing.status !== "open"
    ) {
      throw new InteractionResourceConflictError("Interaction interruption replay changed");
    }
    return interventionFromRow(existing);
  }
  let authRun: AuthRunRow | null = null;
  if (input.authRunId) {
    if (input.resourceKind !== "browser_session") {
      throw refuseRequest(
        "authRunId applies only to browser tabs",
        "Call interaction_request_human again without authRunId.",
      );
    }
    authRun = await loadAuthRunRow(db, raw.workspaceId, input.authRunId);
    if (!authRun) {
      throw refuseRequest(`auth run ${input.authRunId} was not found`, ASK_WITHOUT_AUTH_RUN);
    }
  }
  const suppliedGenerations =
    input.expectedControllerGeneration !== undefined ||
    input.expectedTargetGeneration !== undefined ||
    input.expectedDocumentGeneration !== undefined;
  // Generations the request left out come from its auth run, else from the
  // target as the worker read it at this pause. Supplied ones must match that
  // reading (an auth run is matched below). When the target could not be
  // read, only a request that supplied all three is recorded, as given; its
  // controller is still checked against the session below.
  const current = authRun ? null : typeof raw.currentTarget === "object" ? raw.currentTarget : null;
  if (
    current &&
    ((input.expectedControllerGeneration !== undefined &&
      input.expectedControllerGeneration !== current.controllerGeneration) ||
      (input.expectedTargetGeneration !== undefined &&
        input.expectedTargetGeneration !== current.targetGeneration) ||
      (input.expectedDocumentGeneration !== undefined &&
        input.expectedDocumentGeneration !== current.documentGeneration))
  ) {
    throw refuseRequest(
      "the expected generation values given do not match the tab or window as it is now",
      ASK_WITHOUT_GENERATIONS,
    );
  }
  const source = authRun ?? current;
  const controllerGeneration =
    input.expectedControllerGeneration ?? source?.controllerGeneration ?? null;
  const targetGeneration = input.expectedTargetGeneration ?? source?.targetGeneration ?? null;
  const documentGeneration =
    input.expectedDocumentGeneration !== undefined
      ? input.expectedDocumentGeneration
      : source
        ? source.documentGeneration
        : undefined;
  if (
    controllerGeneration === null ||
    targetGeneration === null ||
    documentGeneration === undefined
  ) {
    throw refuseRequest(
      typeof raw.currentTarget === "string"
        ? raw.currentTarget
        : "the tab or window could not be read when the turn paused",
      OBSERVE_AND_ASK_AGAIN,
    );
  }
  const sessionLabel = input.resourceKind === "browser_session" ? "browser" : "computer";
  try {
    await assertActiveInteractionResource(db, {
      workspaceId: raw.workspaceId,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      expectedControllerGeneration: controllerGeneration,
    });
  } catch (error) {
    if (error instanceof InteractionResourceNotFoundError) {
      throw refuseRequest(
        `${sessionLabel} session ${input.resourceId} was not found`,
        OBSERVE_AND_ASK_AGAIN,
      );
    }
    if (error instanceof InteractionResourceStateError) {
      throw refuseRequest(
        `${sessionLabel} session ${input.resourceId} is not active`,
        OBSERVE_AND_ASK_AGAIN,
      );
    }
    if (error instanceof InteractionResourceConflictError) {
      if (authRun) {
        throw refuseRequest(
          `the browser session restarted after auth run ${authRun.id} started`,
          ASK_WITHOUT_AUTH_RUN,
        );
      }
      throw input.expectedControllerGeneration !== undefined
        ? refuseRequest(
            "the expected generation values given do not match the tab or window as it is now",
            ASK_WITHOUT_GENERATIONS,
          )
        : refuseRequest(
            `the ${sessionLabel} session restarted while the request was being made`,
            OBSERVE_AND_ASK_AGAIN,
          );
    }
    throw error;
  }
  if (
    authRun &&
    (authRun.browserSessionId !== input.resourceId ||
      authRun.targetId !== input.targetId ||
      authRun.controllerGeneration !== controllerGeneration ||
      authRun.targetGeneration !== targetGeneration ||
      authRun.documentGeneration !== documentGeneration ||
      authRun.settledAt)
  ) {
    throw refuseRequest(
      authRun.settledAt
        ? `auth run ${authRun.id} has already finished`
        : `auth run ${authRun.id} is for another tab or page${suppliedGenerations ? ", or the expected generation values given do not match it" : ""}`,
      ASK_WITHOUT_AUTH_RUN,
    );
  }
  // One open request per target and kind (and per auth run); the resource
  // row lock above serializes this with every other insert.
  const [alreadyOpen] = await db
    .select({ id: schema.interactionInterventions.id })
    .from(schema.interactionInterventions)
    .where(
      and(
        eq(schema.interactionInterventions.workspaceId, raw.workspaceId),
        eq(schema.interactionInterventions.status, "open"),
        or(
          and(
            eq(schema.interactionInterventions.resourceKind, input.resourceKind),
            eq(schema.interactionInterventions.resourceId, input.resourceId),
            eq(schema.interactionInterventions.targetId, input.targetId),
            eq(schema.interactionInterventions.kind, input.kind),
          ),
          ...(input.authRunId
            ? [eq(schema.interactionInterventions.authRunId, input.authRunId)]
            : []),
        ),
      ),
    )
    .limit(1);
  const alreadyOpenNext =
    "If browser_auth returned that interventionId, wait for it with operation=wait; otherwise ask again only after that request is finished.";
  if (alreadyOpen) {
    throw refuseRequest(
      `another open request (intervention ${alreadyOpen.id}) already asks a person to act on this tab or window`,
      alreadyOpenNext,
    );
  }
  let inserted: Array<typeof schema.interactionInterventions.$inferSelect>;
  try {
    inserted = await db
      .insert(schema.interactionInterventions)
      .values({
        id: raw.id,
        accountId: raw.accountId,
        workspaceId: raw.workspaceId,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        targetId: input.targetId,
        controllerGeneration,
        targetGeneration,
        documentGeneration,
        kind: input.kind,
        reason: input.reason,
        authRunId: input.authRunId ?? null,
        originatingSessionId: raw.originatingSessionId,
        originatingTurnId: raw.originatingTurnId,
        originatingAttemptId: raw.originatingAttemptId,
        originatingToolOperationId: raw.operationId,
        originatingToolCallId: raw.toolCallId,
        operationId: raw.operationId,
        expiresAt: sql`now() + (${input.expiresInSeconds} * interval '1 second')`,
      })
      .returning();
  } catch (error) {
    // A request opened concurrently by a writer that does not take the
    // resource lock (or committed after this snapshot) is the same refusal.
    if (!isOpenInterventionUniqueViolation(error)) throw error;
    throw refuseRequest(
      "another open request already asks a person to act on this tab or window",
      alreadyOpenNext,
    );
  }
  const [row] = inserted;
  if (!row) throw new Error("Interaction interruption insert returned no row");
  if (authRun) {
    const linked = await db
      .update(schema.authRuns)
      .set({
        interventionId: row.id,
        version: authRun.version + 1,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(schema.authRuns.workspaceId, raw.workspaceId),
          eq(schema.authRuns.id, authRun.id),
          eq(schema.authRuns.version, authRun.version),
          sql`${schema.authRuns.settledAt} is null`,
        ),
      )
      .returning({ id: schema.authRuns.id });
    if (linked.length !== 1) {
      throw refuseRequest(
        `auth run ${authRun.id} changed while the request was being made`,
        ASK_WITHOUT_AUTH_RUN,
      );
    }
  }
  await advanceWorkspaceInteractionRevision(db, raw.accountId, raw.workspaceId);
  return interventionFromRow(row);
}
