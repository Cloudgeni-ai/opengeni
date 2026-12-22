import {
  CreateInteractionInterventionRequest,
  type CreateInteractionInterventionRequest as CreateInteractionInterventionRequestValue,
  InteractionIntervention,
  type InteractionIntervention as InteractionInterventionValue,
  InteractionInterventionListResponse,
  type InteractionInterventionListResponse as InteractionInterventionListResponseValue,
  InteractionInterventionMutationResponse,
  type InteractionInterventionMutationResponse as InteractionInterventionMutationResponseValue,
  ResolveInteractionInterventionRequest,
  type ResolveInteractionInterventionRequest as ResolveInteractionInterventionRequestValue,
  type SessionEvent,
} from "@opengeni/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as schema from "../schema";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import { advanceWorkspaceInteractionRevision } from "../interaction-revisions";
import { loadAuthRunRow, projectSettledAuthRunHealth } from "./auth-runs";
import {
  type AuthRunRow,
  type InteractionMutationScope,
  InteractionResourceConflictError,
  InteractionResourceNotFoundError,
  InteractionResourceStateError,
  assertOperation,
  assertWorkspaceAccount,
  insertCompletedOperation,
  iso,
  loadOperation,
  lockOperation,
  operationDigest,
  postgresConstraint,
} from "./operations";

type InterventionRow = typeof schema.interactionInterventions.$inferSelect;

export function interventionFromRow(row: InterventionRow): InteractionInterventionValue {
  return InteractionIntervention.parse({
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    resourceKind: row.resourceKind,
    resourceId: row.resourceId,
    targetId: row.targetId,
    controllerGeneration: row.controllerGeneration,
    targetGeneration: row.targetGeneration,
    documentGeneration: row.documentGeneration,
    kind: row.kind,
    reason: row.reason,
    status: row.status,
    authRunId: row.authRunId,
    originatingSessionId: row.originatingSessionId,
    originatingTurnId: row.originatingTurnId,
    originatingAttemptId: row.originatingAttemptId,
    originatingToolOperationId: row.originatingToolOperationId,
    responseActorSubjectId: row.responseActorSubjectId,
    version: row.version,
    operationId: row.operationId,
    expiresAt: iso(row.expiresAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    settledAt: row.settledAt ? iso(row.settledAt) : null,
  });
}

async function loadInterventionRow(
  db: Database,
  workspaceId: string,
  interventionId: string,
): Promise<InterventionRow | null> {
  const [row] = await db
    .select()
    .from(schema.interactionInterventions)
    .where(
      and(
        eq(schema.interactionInterventions.workspaceId, workspaceId),
        eq(schema.interactionInterventions.id, interventionId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function assertActiveInteractionResource(
  db: Database,
  input: {
    workspaceId: string;
    resourceKind: "browser_session" | "computer_session";
    resourceId: string;
    expectedControllerGeneration: string;
  },
): Promise<void> {
  if (input.resourceKind === "browser_session") {
    const [resource] = await db
      .select({
        lifecycle: schema.browserSessions.lifecycle,
        controllerGeneration: schema.browserSessions.controllerGeneration,
      })
      .from(schema.browserSessions)
      .where(
        and(
          eq(schema.browserSessions.workspaceId, input.workspaceId),
          eq(schema.browserSessions.id, input.resourceId),
        ),
      )
      .for("update")
      .limit(1);
    if (!resource) throw new InteractionResourceNotFoundError("Browser session not found");
    if (resource.lifecycle !== "active" || !resource.controllerGeneration) {
      throw new InteractionResourceStateError("Browser session is not active");
    }
    if (resource.controllerGeneration !== input.expectedControllerGeneration) {
      throw new InteractionResourceConflictError(
        "Browser intervention belongs to a stale controller",
      );
    }
    return;
  }
  const [resource] = await db
    .select({
      lifecycle: schema.computerSessions.lifecycle,
      controllerGeneration: schema.computerSessions.controllerGeneration,
    })
    .from(schema.computerSessions)
    .where(
      and(
        eq(schema.computerSessions.workspaceId, input.workspaceId),
        eq(schema.computerSessions.id, input.resourceId),
      ),
    )
    .for("update")
    .limit(1);
  if (!resource) throw new InteractionResourceNotFoundError("Computer session not found");
  if (resource.lifecycle !== "active" || !resource.controllerGeneration) {
    throw new InteractionResourceStateError("Computer session is not active");
  }
  if (resource.controllerGeneration !== input.expectedControllerGeneration) {
    throw new InteractionResourceConflictError(
      "Computer intervention belongs to a stale controller",
    );
  }
}

async function settleLinkedAuthRun(
  db: Database,
  input: {
    workspaceId: string;
    authRunId: string | null;
    interventionId: string;
    outcome: "completed" | "dismissed" | "expired" | "cancelled";
  },
): Promise<void> {
  if (!input.authRunId) return;
  const [run] = await db
    .select()
    .from(schema.authRuns)
    .where(
      and(
        eq(schema.authRuns.workspaceId, input.workspaceId),
        eq(schema.authRuns.id, input.authRunId),
      ),
    )
    .for("update")
    .limit(1);
  if (!run || run.interventionId !== input.interventionId || run.settledAt) return;
  const resumed = input.outcome === "completed";
  const [settled] = await db
    .update(schema.authRuns)
    .set({
      state: resumed ? "working" : input.outcome === "cancelled" ? "cancelled" : "failed",
      choices: [],
      externalAction: null,
      interventionId: null,
      failureCode:
        resumed || input.outcome === "cancelled" ? null : `intervention_${input.outcome}`,
      version: run.version + 1,
      updatedAt: sql`now()`,
      settledAt: resumed ? null : sql`now()`,
    })
    .where(
      and(
        eq(schema.authRuns.workspaceId, input.workspaceId),
        eq(schema.authRuns.id, input.authRunId),
        eq(schema.authRuns.version, run.version),
        eq(schema.authRuns.interventionId, input.interventionId),
      ),
    )
    .returning();
  if (!settled) {
    throw new InteractionResourceConflictError(
      "Linked auth run changed before intervention settlement",
    );
  }
  await projectSettledAuthRunHealth(db, {
    run: settled,
    actorSubjectId: run.createdBySubjectId,
  });
}

async function expireInterventionsInScope(
  db: Database,
  input: { accountId: string; workspaceId: string },
): Promise<number> {
  const expired = await db
    .update(schema.interactionInterventions)
    .set({
      status: "expired",
      version: sql`${schema.interactionInterventions.version} + 1`,
      updatedAt: sql`now()`,
      settledAt: sql`now()`,
    })
    .where(
      and(
        eq(schema.interactionInterventions.workspaceId, input.workspaceId),
        eq(schema.interactionInterventions.status, "open"),
        // Model-owned interventions are also pending approvals. Only the
        // owning session workflow may expire those rows, because it must append
        // the exact rejection that resumes the frozen RunState atomically.
        sql`${schema.interactionInterventions.originatingToolCallId} is null`,
        sql`${schema.interactionInterventions.expiresAt} <= now()`,
      ),
    )
    .returning({
      id: schema.interactionInterventions.id,
      authRunId: schema.interactionInterventions.authRunId,
    });
  for (const intervention of expired) {
    await settleLinkedAuthRun(db, {
      workspaceId: input.workspaceId,
      authRunId: intervention.authRunId,
      interventionId: intervention.id,
      outcome: "expired",
    });
  }
  if (expired.length > 0) {
    await advanceWorkspaceInteractionRevision(db, input.accountId, input.workspaceId);
  }
  return expired.length;
}

export async function listInteractionInterventions(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    resourceKind?: "browser_session" | "computer_session";
    resourceId?: string;
    includeSettled?: boolean;
  },
): Promise<InteractionInterventionListResponseValue> {
  return await withRlsContext(db, input, async (scopedDb) => {
    await expireInterventionsInScope(scopedDb, input);
    const predicates = [eq(schema.interactionInterventions.workspaceId, input.workspaceId)];
    if (input.resourceKind) {
      predicates.push(eq(schema.interactionInterventions.resourceKind, input.resourceKind));
    }
    if (input.resourceId) {
      predicates.push(eq(schema.interactionInterventions.resourceId, input.resourceId));
    }
    if (!input.includeSettled) {
      predicates.push(eq(schema.interactionInterventions.status, "open"));
    }
    const interventions = await scopedDb
      .select()
      .from(schema.interactionInterventions)
      .where(and(...predicates))
      .orderBy(
        asc(schema.interactionInterventions.createdAt),
        asc(schema.interactionInterventions.id),
      );
    return InteractionInterventionListResponse.parse({
      interventions: interventions.map(interventionFromRow),
    });
  });
}

export async function getInteractionIntervention(
  db: Database,
  input: { accountId: string; workspaceId: string; interventionId: string },
): Promise<InteractionInterventionValue> {
  return await withRlsContext(db, input, async (scopedDb) => {
    await expireInterventionsInScope(scopedDb, input);
    const row = await loadInterventionRow(scopedDb, input.workspaceId, input.interventionId);
    if (!row) throw new InteractionResourceNotFoundError("Interaction intervention not found");
    return interventionFromRow(row);
  });
}

export async function getInteractionInterventionApprovalTarget(
  db: Database,
  input: { accountId: string; workspaceId: string; interventionId: string },
): Promise<{ sessionId: string; toolCallId: string } | null> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const row = await loadInterventionRow(scopedDb, input.workspaceId, input.interventionId);
    return row?.originatingToolCallId
      ? {
          sessionId: row.originatingSessionId,
          toolCallId: row.originatingToolCallId,
        }
      : null;
  });
}

export async function getInteractionInterventionResumeForEvent(
  db: Database,
  workspaceId: string,
  sessionId: string,
  event: Pick<SessionEvent, "type" | "payload">,
): Promise<{
  toolCallId: string;
  intervention: InteractionInterventionValue;
} | null> {
  if (event.type !== "user.approvalDecision") return null;
  const payload = event.payload as { approvalId?: unknown; decision?: unknown };
  if (typeof payload.approvalId !== "string" || payload.decision !== "approve") return null;
  const approvalId = payload.approvalId;
  // Interventions are under forced row security: read in the workspace's
  // scope, or the row is invisible and the resumed call has no response.
  const [row] = await withWorkspaceRls(
    db,
    workspaceId,
    async (scopedDb) =>
      await scopedDb
        .select()
        .from(schema.interactionInterventions)
        .where(
          and(
            eq(schema.interactionInterventions.workspaceId, workspaceId),
            eq(schema.interactionInterventions.originatingSessionId, sessionId),
            eq(schema.interactionInterventions.originatingToolCallId, approvalId),
          ),
        )
        .orderBy(asc(schema.interactionInterventions.createdAt))
        .limit(1),
  );
  if (!row || row.status !== "completed") return null;
  return {
    toolCallId: approvalId,
    intervention: interventionFromRow(row),
  };
}

export async function createInteractionIntervention(
  db: Database,
  input: InteractionMutationScope &
    CreateInteractionInterventionRequestValue & {
      originatingSessionId: string;
      originatingTurnId?: string | null;
      originatingAttemptId?: string | null;
      originatingToolOperationId?: string | null;
    },
): Promise<InteractionInterventionMutationResponseValue> {
  const request = CreateInteractionInterventionRequest.parse({
    operationId: input.operationId,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    targetId: input.targetId,
    expectedControllerGeneration: input.expectedControllerGeneration,
    expectedTargetGeneration: input.expectedTargetGeneration,
    expectedDocumentGeneration: input.expectedDocumentGeneration,
    kind: input.kind,
    reason: input.reason,
    ...(input.authRunId !== undefined ? { authRunId: input.authRunId } : {}),
    expiresInSeconds: input.expiresInSeconds,
  });
  const { operationId: _operationId, ...digestRequest } = request;
  const digest = operationDigest({
    version: 1,
    request: digestRequest,
    originatingSessionId: input.originatingSessionId,
    originatingTurnId: input.originatingTurnId ?? null,
    originatingAttemptId: input.originatingAttemptId ?? null,
    originatingToolOperationId: input.originatingToolOperationId ?? null,
    actorSubjectId: input.actorSubjectId,
  });
  try {
    return await withRlsContext(db, input, async (scopedDb) => {
      await assertWorkspaceAccount(scopedDb, input.accountId, input.workspaceId);
      await lockOperation(scopedDb, request.operationId);
      const existing = await loadOperation(scopedDb, input.workspaceId, request.operationId);
      if (existing) {
        assertOperation(existing, {
          resourceKind: "intervention",
          kind: "create",
          requestDigest: digest,
          actorSubjectId: input.actorSubjectId,
        });
        const response = InteractionInterventionMutationResponse.parse(existing.result);
        return { ...response, replayed: true };
      }
      await expireInterventionsInScope(scopedDb, input);
      await assertActiveInteractionResource(scopedDb, {
        workspaceId: input.workspaceId,
        resourceKind: request.resourceKind,
        resourceId: request.resourceId,
        expectedControllerGeneration: request.expectedControllerGeneration,
      });
      let authRun: AuthRunRow | null = null;
      if (request.authRunId) {
        if (request.resourceKind !== "browser_session") {
          throw new InteractionResourceStateError(
            "Only browser interventions can belong to an auth run",
          );
        }
        authRun = await loadAuthRunRow(scopedDb, input.workspaceId, request.authRunId);
        if (!authRun) throw new InteractionResourceNotFoundError("Auth run not found");
        if (
          authRun.browserSessionId !== request.resourceId ||
          authRun.targetId !== request.targetId ||
          authRun.controllerGeneration !== request.expectedControllerGeneration ||
          authRun.targetGeneration !== request.expectedTargetGeneration ||
          authRun.documentGeneration !== request.expectedDocumentGeneration
        ) {
          throw new InteractionResourceConflictError(
            "Intervention does not match the exact auth-run target",
          );
        }
        if (authRun.settledAt) {
          throw new InteractionResourceStateError("Auth run is already settled");
        }
      }
      const id = randomUUID();
      const [row] = await scopedDb
        .insert(schema.interactionInterventions)
        .values({
          id,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          resourceKind: request.resourceKind,
          resourceId: request.resourceId,
          targetId: request.targetId,
          controllerGeneration: request.expectedControllerGeneration,
          targetGeneration: request.expectedTargetGeneration,
          documentGeneration: request.expectedDocumentGeneration,
          kind: request.kind,
          reason: request.reason,
          authRunId: request.authRunId ?? null,
          originatingSessionId: input.originatingSessionId,
          originatingTurnId: input.originatingTurnId ?? null,
          originatingAttemptId: input.originatingAttemptId ?? null,
          originatingToolOperationId: input.originatingToolOperationId ?? null,
          operationId: request.operationId,
          expiresAt: sql`now() + (${request.expiresInSeconds} * interval '1 second')`,
        })
        .returning();
      if (!row) throw new Error("Interaction intervention insert returned no row");
      if (authRun) {
        const linked = await scopedDb
          .update(schema.authRuns)
          .set({
            interventionId: id,
            version: authRun.version + 1,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              eq(schema.authRuns.workspaceId, input.workspaceId),
              eq(schema.authRuns.id, authRun.id),
              eq(schema.authRuns.version, authRun.version),
              sql`${schema.authRuns.settledAt} is null`,
            ),
          )
          .returning({ id: schema.authRuns.id });
        if (linked.length !== 1) {
          throw new InteractionResourceConflictError("Auth run changed before intervention link");
        }
      }
      const response = InteractionInterventionMutationResponse.parse({
        intervention: interventionFromRow(row),
        operationId: request.operationId,
        replayed: false,
      });
      await insertCompletedOperation(scopedDb, {
        operationId: request.operationId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        resourceKind: "intervention",
        resourceId: id,
        kind: "create",
        requestDigest: digest,
        resultVersion: row.version,
        result: response,
        actorSubjectId: input.actorSubjectId,
      });
      await advanceWorkspaceInteractionRevision(scopedDb, input.accountId, input.workspaceId);
      return response;
    });
  } catch (error) {
    if (
      postgresConstraint(error) === "interaction_interventions_open_target_kind_uq" ||
      postgresConstraint(error) === "interaction_interventions_open_auth_run_uq"
    ) {
      throw new InteractionResourceConflictError(
        "A matching interaction intervention is already open",
      );
    }
    throw error;
  }
}

export async function resolveInteractionInterventionInTransaction(
  db: Database,
  input: InteractionMutationScope & {
    interventionId: string;
  } & ResolveInteractionInterventionRequestValue,
): Promise<InteractionInterventionMutationResponseValue> {
  const request = ResolveInteractionInterventionRequest.parse({
    operationId: input.operationId,
    expectedVersion: input.expectedVersion,
    outcome: input.outcome,
  });
  const { operationId: _operationId, ...digestRequest } = request;
  const digest = operationDigest({
    version: 1,
    interventionId: input.interventionId,
    request: digestRequest,
    actorSubjectId: input.actorSubjectId,
  });
  const scopedDb = db;
  await assertWorkspaceAccount(scopedDb, input.accountId, input.workspaceId);
  await lockOperation(scopedDb, request.operationId);
  const existing = await loadOperation(scopedDb, input.workspaceId, request.operationId);
  if (existing) {
    assertOperation(existing, {
      resourceKind: "intervention",
      resourceId: input.interventionId,
      kind: "resolve",
      requestDigest: digest,
      actorSubjectId: input.actorSubjectId,
    });
    const response = InteractionInterventionMutationResponse.parse(existing.result);
    return { ...response, replayed: true };
  }
  const [current] = await scopedDb
    .select()
    .from(schema.interactionInterventions)
    .where(
      and(
        eq(schema.interactionInterventions.workspaceId, input.workspaceId),
        eq(schema.interactionInterventions.id, input.interventionId),
      ),
    )
    .for("update")
    .limit(1);
  if (!current) {
    throw new InteractionResourceNotFoundError("Interaction intervention not found");
  }
  if (current.version !== request.expectedVersion) {
    throw new InteractionResourceConflictError(
      "Interaction intervention changed before this response",
    );
  }
  if (current.status !== "open") {
    throw new InteractionResourceStateError("Interaction intervention is already settled");
  }
  const expired = current.expiresAt.getTime() <= Date.now();
  const status = expired ? "expired" : request.outcome;
  const [row] = await scopedDb
    .update(schema.interactionInterventions)
    .set({
      status,
      responseActorSubjectId: expired ? null : input.actorSubjectId,
      version: current.version + 1,
      updatedAt: sql`now()`,
      settledAt: sql`now()`,
    })
    .where(
      and(
        eq(schema.interactionInterventions.workspaceId, input.workspaceId),
        eq(schema.interactionInterventions.id, input.interventionId),
        eq(schema.interactionInterventions.version, request.expectedVersion),
        eq(schema.interactionInterventions.status, "open"),
      ),
    )
    .returning();
  if (!row) {
    throw new InteractionResourceConflictError("Intervention response lost its fence");
  }
  await settleLinkedAuthRun(scopedDb, {
    workspaceId: input.workspaceId,
    authRunId: row.authRunId,
    interventionId: row.id,
    outcome: status,
  });
  const response = InteractionInterventionMutationResponse.parse({
    intervention: interventionFromRow(row),
    operationId: request.operationId,
    replayed: false,
  });
  await insertCompletedOperation(scopedDb, {
    operationId: request.operationId,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    resourceKind: "intervention",
    resourceId: input.interventionId,
    kind: "resolve",
    requestDigest: digest,
    resultVersion: row.version,
    result: response,
    actorSubjectId: input.actorSubjectId,
  });
  await advanceWorkspaceInteractionRevision(scopedDb, input.accountId, input.workspaceId);
  return response;
}

export async function resolveInteractionIntervention(
  db: Database,
  input: InteractionMutationScope & {
    interventionId: string;
  } & ResolveInteractionInterventionRequestValue,
): Promise<InteractionInterventionMutationResponseValue> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) => await resolveInteractionInterventionInTransaction(scopedDb, input),
  );
}

/**
 * Cancel every still-open intervention created by a logical agent turn when
 * that turn becomes terminal. The caller already owns the turn-settlement
 * transaction, so no resource can outlive the terminal session truth.
 */
export async function cancelTurnInteractionInterventionsInTransaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
  },
): Promise<number> {
  const cancelled = await db
    .update(schema.interactionInterventions)
    .set({
      status: "cancelled",
      version: sql`${schema.interactionInterventions.version} + 1`,
      updatedAt: sql`now()`,
      settledAt: sql`now()`,
    })
    .where(
      and(
        eq(schema.interactionInterventions.workspaceId, input.workspaceId),
        eq(schema.interactionInterventions.originatingSessionId, input.sessionId),
        eq(schema.interactionInterventions.originatingTurnId, input.turnId),
        eq(schema.interactionInterventions.status, "open"),
      ),
    )
    .returning({
      id: schema.interactionInterventions.id,
      authRunId: schema.interactionInterventions.authRunId,
    });
  for (const intervention of cancelled) {
    await settleLinkedAuthRun(db, {
      workspaceId: input.workspaceId,
      authRunId: intervention.authRunId,
      interventionId: intervention.id,
      outcome: "cancelled",
    });
  }
  if (cancelled.length > 0) {
    await advanceWorkspaceInteractionRevision(db, input.accountId, input.workspaceId);
  }
  return cancelled.length;
}

export async function cancelOpenInteractionInterventions(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    resourceKind: "browser_session" | "computer_session";
    resourceId: string;
  },
): Promise<number> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const cancelled = await scopedDb
      .update(schema.interactionInterventions)
      .set({
        status: "cancelled",
        version: sql`${schema.interactionInterventions.version} + 1`,
        updatedAt: sql`now()`,
        settledAt: sql`now()`,
      })
      .where(
        and(
          eq(schema.interactionInterventions.workspaceId, input.workspaceId),
          eq(schema.interactionInterventions.resourceKind, input.resourceKind),
          eq(schema.interactionInterventions.resourceId, input.resourceId),
          eq(schema.interactionInterventions.status, "open"),
        ),
      )
      .returning({
        id: schema.interactionInterventions.id,
        authRunId: schema.interactionInterventions.authRunId,
      });
    for (const intervention of cancelled) {
      await settleLinkedAuthRun(scopedDb, {
        workspaceId: input.workspaceId,
        authRunId: intervention.authRunId,
        interventionId: intervention.id,
        outcome: "cancelled",
      });
    }
    if (cancelled.length > 0) {
      await advanceWorkspaceInteractionRevision(scopedDb, input.accountId, input.workspaceId);
    }
    return cancelled.length;
  });
}
