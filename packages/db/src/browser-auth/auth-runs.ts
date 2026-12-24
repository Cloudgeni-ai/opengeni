import {
  AuthRun,
  type AuthRun as AuthRunValue,
  AuthRunListResponse,
  type AuthRunListResponse as AuthRunListResponseValue,
  AuthRunMutationResponse,
  type AuthRunMutationResponse as AuthRunMutationResponseValue,
  ExternalAuthRunRequest,
  type ExternalAuthRunRequest as ExternalAuthRunRequestValue,
  ExternalAuthRunResponse,
  type ExternalAuthRunResponse as ExternalAuthRunResponseValue,
  ReportAuthRunRequest,
  type ReportAuthRunRequest as ReportAuthRunRequestValue,
  SITE_AUTH_MAINTENANCE_CONNECTION_CONTEXT_KEY,
  SITE_AUTH_MAINTENANCE_OPERATION_CONTEXT_KEY,
  SiteAuthAuthority,
  type SiteAuthAuthority as SiteAuthAuthorityValue,
  type SiteAuthConnection as SiteAuthConnectionValue,
  StartAuthRunRequest,
  type StartAuthRunRequest as StartAuthRunRequestValue,
} from "@opengeni/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { advanceWorkspaceInteractionRevision } from "../interaction-revisions";
import {
  type AuthRunRow,
  CONSISTENT_READ,
  type InteractionMutationScope,
  InteractionResourceConflictError,
  InteractionResourceNotFoundError,
  InteractionResourceStateError,
  MAX_SITE_AUTH_MAINTENANCE_RETRY_MS,
  type ResourceOperationRow,
  assertOperation,
  assertWorkspaceAccount,
  insertCompletedOperation,
  iso,
  loadOperation,
  lockOperation,
  operationDigest,
} from "./operations";
import { getSiteAuthConnectionRow, siteAuthConnectionFromRow } from "./site-connections";
import { postgresConstraint } from "../browser-sessions/rows";

export function authRunFromRow(row: AuthRunRow): AuthRunValue {
  return AuthRun.parse({
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    siteAuthConnectionId: row.siteAuthConnectionId,
    browserSessionId: row.browserSessionId,
    targetId: row.targetId,
    controllerGeneration: row.controllerGeneration,
    targetGeneration: row.targetGeneration,
    documentGeneration: row.documentGeneration,
    purpose: row.purpose,
    methodId: row.methodId,
    authorityId: row.authorityId,
    state: row.state,
    choices: row.choices,
    externalAction: row.externalAction,
    interventionId: row.interventionId,
    verifiedUrl: row.verifiedUrl,
    failureCode: row.failureCode,
    version: row.version,
    operationId: row.operationId,
    createdBySubjectId: row.createdBySubjectId,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    settledAt: row.settledAt ? iso(row.settledAt) : null,
  });
}

/**
 * Project only terminal authentication evidence. `healthSequence` is allocated
 * by PostgreSQL when a run starts, so an older browser may finish later without
 * overwriting evidence from a newer run. A cancelled run carries no evidence.
 */
export async function projectSettledAuthRunHealth(
  db: Database,
  input: { run: AuthRunRow; actorSubjectId: string },
): Promise<boolean> {
  const { run } = input;
  if (!run.settledAt) return false;
  const carriesEvidence = run.state === "verified" || run.state === "failed";
  if (!carriesEvidence && (run.state !== "cancelled" || !run.maintenanceOperationId)) {
    return false;
  }
  const [connection] = await db
    .select()
    .from(schema.siteAuthConnections)
    .where(
      and(
        eq(schema.siteAuthConnections.workspaceId, run.workspaceId),
        eq(schema.siteAuthConnections.id, run.siteAuthConnectionId),
      ),
    )
    .for("update")
    .limit(1);
  if (!connection) throw new InteractionResourceNotFoundError("Site auth connection not found");
  const checkedAt = run.settledAt;
  const maintenanceMatches =
    run.maintenanceOperationId !== null &&
    connection.maintenanceOperationId === run.maintenanceOperationId;
  const evidenceAdvances =
    carriesEvidence &&
    connection.healthSequence < run.healthSequence &&
    (run.maintenanceOperationId === null || maintenanceMatches);
  if (!maintenanceMatches && !evidenceAdvances) return false;
  const intervalSeconds = connection.healthPolicy.intervalSeconds;
  const nextEvidenceCheckAt =
    connection.status === "active" &&
    connection.healthPolicy.mode === "maintained" &&
    intervalSeconds !== null
      ? run.state === "failed" &&
        run.purpose === "health_check" &&
        connection.healthPolicy.automaticRepair
        ? checkedAt
        : new Date(checkedAt.getTime() + intervalSeconds * 1_000)
      : null;
  const failureState = run.purpose === "repair" ? "failed" : "needs_repair";
  const cancelledMaintenanceCheckAt =
    connection.status === "active" &&
    connection.healthPolicy.mode === "maintained" &&
    intervalSeconds !== null
      ? new Date(
          checkedAt.getTime() +
            Math.min(intervalSeconds * 1_000, MAX_SITE_AUTH_MAINTENANCE_RETRY_MS),
        )
      : null;
  const [projected] = await db
    .update(schema.siteAuthConnections)
    .set({
      ...(evidenceAdvances
        ? {
            verificationState: run.state === "verified" ? "verified" : failureState,
            ...(run.state === "verified"
              ? {
                  lastVerifiedAt: checkedAt,
                  lastVerifiedUrl: run.verifiedUrl,
                  repairCode: null,
                }
              : { repairCode: run.failureCode }),
            lastCheckedAt: checkedAt,
            nextCheckAt: nextEvidenceCheckAt,
            healthSequence: run.healthSequence,
          }
        : maintenanceMatches && run.state === "cancelled"
          ? { nextCheckAt: cancelledMaintenanceCheckAt }
          : {}),
      ...(maintenanceMatches
        ? {
            maintenanceOperationId: null,
            maintenanceAction: null,
            maintenanceDueAt: null,
            maintenanceClaimedAt: null,
            maintenanceSessionId: null,
            maintenanceStartedAt: null,
          }
        : {}),
      version: sql`${schema.siteAuthConnections.version} + 1`,
      updatedBySubjectId: input.actorSubjectId,
      updatedAt: checkedAt,
    })
    .where(
      and(
        eq(schema.siteAuthConnections.workspaceId, run.workspaceId),
        eq(schema.siteAuthConnections.id, run.siteAuthConnectionId),
        sql`(
          ${schema.siteAuthConnections.healthSequence} < ${run.healthSequence}
          or ${schema.siteAuthConnections.maintenanceOperationId} = ${run.maintenanceOperationId}
        )`,
      ),
    )
    .returning({ id: schema.siteAuthConnections.id });
  return Boolean(projected);
}

export async function loadAuthRunRow(
  db: Database,
  workspaceId: string,
  authRunId: string,
): Promise<AuthRunRow | null> {
  const [row] = await db
    .select()
    .from(schema.authRuns)
    .where(and(eq(schema.authRuns.workspaceId, workspaceId), eq(schema.authRuns.id, authRunId)))
    .limit(1);
  return row ?? null;
}

export function assertAuthSelection(
  connection: SiteAuthConnectionValue,
  selection: { methodId?: string | null; authorityId?: string | null },
): void {
  const method = selection.methodId
    ? connection.methods.find((candidate) => candidate.id === selection.methodId)
    : null;
  const authority = selection.authorityId
    ? connection.authorities.find((candidate) => candidate.id === selection.authorityId)
    : null;
  if (selection.methodId && !method) {
    throw new InteractionResourceStateError("Auth method is not configured");
  }
  if (selection.authorityId && !authority) {
    throw new InteractionResourceStateError("Auth authority is not configured");
  }
  if (method && authority && !method.authorityIds.includes(authority.id)) {
    throw new InteractionResourceStateError(
      "Auth authority does not belong to the selected method",
    );
  }
}

export const AUTH_RUN_TRANSITIONS: Readonly<
  Record<AuthRunRow["state"], ReadonlySet<AuthRunRow["state"]>>
> = {
  discovering: new Set([
    "awaiting_choice",
    "awaiting_external_action",
    "working",
    "failed",
    "cancelled",
  ]),
  awaiting_choice: new Set([
    "awaiting_choice",
    "awaiting_external_action",
    "working",
    "failed",
    "cancelled",
  ]),
  awaiting_external_action: new Set(["awaiting_external_action", "working", "failed", "cancelled"]),
  working: new Set([
    "working",
    "awaiting_choice",
    "awaiting_external_action",
    "failed",
    "cancelled",
  ]),
  verified: new Set(),
  failed: new Set(),
  cancelled: new Set(),
};

export type ExternalAuthOperationMetadata = {
  schemaVersion: 1;
  authRunVersion: number;
  authority: Extract<SiteAuthAuthorityValue, { kind: "external_provider" }>;
};

export type ExternalAuthPreparation = {
  run: AuthRunValue;
  authority: ExternalAuthOperationMetadata["authority"];
  operationState: ResourceOperationRow["state"];
  response: ExternalAuthRunResponseValue | null;
  replayed: boolean;
};

export function parseExternalAuthRunRequest(
  input: ExternalAuthRunRequestValue,
): ExternalAuthRunRequestValue {
  return ExternalAuthRunRequest.parse({
    operationId: input.operationId,
    expectedVersion: input.expectedVersion,
    action: input.action,
  });
}

export function externalAuthDigest(
  authRunId: string,
  request: ExternalAuthRunRequestValue,
  actorSubjectId: string,
): string {
  const { operationId: _operationId, ...digestRequest } = request;
  return operationDigest({
    version: 1,
    authRunId,
    request: digestRequest,
    actorSubjectId,
  });
}

export function externalAuthOperationMetadata(value: unknown): ExternalAuthOperationMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InteractionResourceStateError("External-auth operation metadata is invalid");
  }
  const record = value as Record<string, unknown>;
  const authority = SiteAuthAuthority.parse(record.authority);
  if (
    record.schemaVersion !== 1 ||
    !Number.isSafeInteger(record.authRunVersion) ||
    (record.authRunVersion as number) < 1 ||
    authority.kind !== "external_provider"
  ) {
    throw new InteractionResourceStateError("External-auth operation metadata is invalid");
  }
  return {
    schemaVersion: 1,
    authRunVersion: record.authRunVersion as number,
    authority,
  };
}

export function externalAuthPreparationFromOperation(
  operation: ResourceOperationRow,
  run: AuthRunRow,
): ExternalAuthPreparation {
  const metadata = externalAuthOperationMetadata(operation.metadata);
  return {
    run: authRunFromRow(run),
    authority: metadata.authority,
    operationState: operation.state,
    response:
      operation.state === "completed" && operation.result
        ? {
            ...ExternalAuthRunResponse.parse(operation.result),
            replayed: true,
          }
        : null,
    replayed: operation.state === "completed",
  };
}

export async function listAuthRuns(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    browserSessionId?: string;
    siteAuthConnectionId?: string;
    includeSettled?: boolean;
  },
): Promise<AuthRunListResponseValue> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) => {
      const predicates = [eq(schema.authRuns.workspaceId, input.workspaceId)];
      if (input.browserSessionId) {
        predicates.push(eq(schema.authRuns.browserSessionId, input.browserSessionId));
      }
      if (input.siteAuthConnectionId) {
        predicates.push(eq(schema.authRuns.siteAuthConnectionId, input.siteAuthConnectionId));
      }
      if (!input.includeSettled) predicates.push(sql`${schema.authRuns.settledAt} is null`);
      const runs = await scopedDb
        .select()
        .from(schema.authRuns)
        .where(and(...predicates))
        .orderBy(asc(schema.authRuns.createdAt), asc(schema.authRuns.id));
      return AuthRunListResponse.parse({ runs: runs.map(authRunFromRow) });
    },
    CONSISTENT_READ,
  );
}

export async function getAuthRun(
  db: Database,
  input: { accountId: string; workspaceId: string; authRunId: string },
): Promise<AuthRunValue> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) => {
      const row = await loadAuthRunRow(scopedDb, input.workspaceId, input.authRunId);
      if (!row) throw new InteractionResourceNotFoundError("Auth run not found");
      return authRunFromRow(row);
    },
    CONSISTENT_READ,
  );
}

export async function startAuthRun(
  db: Database,
  input: InteractionMutationScope & {
    browserSessionId: string;
    controllerGeneration: string;
    /** Trusted attempt provenance supplied by the API grant. */
    originatingSessionId?: string | null;
  } & StartAuthRunRequestValue,
): Promise<AuthRunMutationResponseValue> {
  const request = StartAuthRunRequest.parse({
    operationId: input.operationId,
    siteAuthConnectionId: input.siteAuthConnectionId,
    targetId: input.targetId,
    expectedTargetGeneration: input.expectedTargetGeneration,
    expectedDocumentGeneration: input.expectedDocumentGeneration,
    ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
    ...(input.methodId !== undefined ? { methodId: input.methodId } : {}),
    ...(input.authorityId !== undefined ? { authorityId: input.authorityId } : {}),
  });
  const { operationId: _operationId, ...digestRequest } = request;
  const digest = operationDigest({
    version: 1,
    browserSessionId: input.browserSessionId,
    controllerGeneration: input.controllerGeneration,
    request: digestRequest,
    actorSubjectId: input.actorSubjectId,
  });
  try {
    return await withRlsContext(db, input, async (scopedDb) => {
      await assertWorkspaceAccount(scopedDb, input.accountId, input.workspaceId);
      await lockOperation(scopedDb, request.operationId);
      const existing = await loadOperation(scopedDb, input.workspaceId, request.operationId);
      if (existing) {
        assertOperation(existing, {
          resourceKind: "auth_run",
          kind: "start",
          requestDigest: digest,
          actorSubjectId: input.actorSubjectId,
        });
        const response = AuthRunMutationResponse.parse(existing.result);
        return { ...response, replayed: true };
      }
      const [browser] = await scopedDb
        .select()
        .from(schema.browserSessions)
        .where(
          and(
            eq(schema.browserSessions.workspaceId, input.workspaceId),
            eq(schema.browserSessions.id, input.browserSessionId),
          ),
        )
        .for("update")
        .limit(1);
      if (!browser) throw new InteractionResourceNotFoundError("Browser session not found");
      if (
        browser.lifecycle !== "active" ||
        !browser.controllerGeneration ||
        browser.controllerGeneration !== input.controllerGeneration
      ) {
        throw new InteractionResourceStateError("Browser session is not active");
      }
      const authConnection = await getSiteAuthConnectionRow(
        scopedDb,
        input.workspaceId,
        request.siteAuthConnectionId,
      );
      if (authConnection.status !== "active") {
        throw new InteractionResourceStateError("Site auth connection is archived");
      }
      const connection = siteAuthConnectionFromRow(authConnection);
      assertAuthSelection(connection, {
        methodId: request.methodId ?? null,
        authorityId: request.authorityId ?? null,
      });
      let originatingMaintenanceOperationId: string | null = null;
      if (input.originatingSessionId) {
        const [originatingSession] = await scopedDb
          .select({
            createdByKind: schema.sessions.createdByKind,
            createdBySubjectId: schema.sessions.createdBySubjectId,
            createdByContext: schema.sessions.createdByContext,
          })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.originatingSessionId),
            ),
          )
          .limit(1);
        const contextOperationId =
          originatingSession?.createdByContext[SITE_AUTH_MAINTENANCE_OPERATION_CONTEXT_KEY];
        const contextConnectionId =
          originatingSession?.createdByContext[SITE_AUTH_MAINTENANCE_CONNECTION_CONTEXT_KEY];
        if (
          originatingSession?.createdByKind === "service" &&
          originatingSession.createdBySubjectId === "site-auth-maintenance" &&
          typeof contextOperationId === "string"
        ) {
          if (contextConnectionId !== request.siteAuthConnectionId) {
            throw new InteractionResourceStateError(
              "Site auth maintenance session belongs to another connection",
            );
          }
          originatingMaintenanceOperationId = contextOperationId;
        }
      }
      if (
        originatingMaintenanceOperationId &&
        (input.originatingSessionId !== authConnection.maintenanceSessionId ||
          originatingMaintenanceOperationId !== authConnection.maintenanceOperationId)
      ) {
        throw new InteractionResourceStateError("Site auth maintenance claim is no longer active");
      }
      const maintenanceOperationId = originatingMaintenanceOperationId;
      if (
        maintenanceOperationId &&
        (request.purpose ?? "authenticate") !== authConnection.maintenanceAction
      ) {
        throw new InteractionResourceStateError(
          "Maintenance auth run purpose does not match its durable claim",
        );
      }
      const id = randomUUID();
      const [row] = await scopedDb
        .insert(schema.authRuns)
        .values({
          id,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          siteAuthConnectionId: request.siteAuthConnectionId,
          browserSessionId: input.browserSessionId,
          targetId: request.targetId,
          controllerGeneration: browser.controllerGeneration,
          targetGeneration: request.expectedTargetGeneration,
          documentGeneration: request.expectedDocumentGeneration,
          purpose: request.purpose ?? "authenticate",
          maintenanceOperationId,
          methodId: request.methodId ?? null,
          authorityId: request.authorityId ?? null,
          operationId: request.operationId,
          createdBySubjectId: input.actorSubjectId,
        })
        .returning();
      if (!row) throw new Error("Auth run insert returned no row");
      const response = AuthRunMutationResponse.parse({
        run: authRunFromRow(row),
        operationId: request.operationId,
        replayed: false,
      });
      await insertCompletedOperation(scopedDb, {
        operationId: request.operationId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        resourceKind: "auth_run",
        resourceId: id,
        kind: "start",
        requestDigest: digest,
        resultVersion: row.version,
        result: response,
        actorSubjectId: input.actorSubjectId,
      });
      await advanceWorkspaceInteractionRevision(scopedDb, input.accountId, input.workspaceId);
      return response;
    });
  } catch (error) {
    if (postgresConstraint(error) === "auth_runs_workspace_maintenance_operation_uq") {
      throw new InteractionResourceConflictError(
        "This maintenance session already has an auth run",
      );
    }
    if (postgresConstraint(error) === "auth_runs_active_browser_target_uq") {
      throw new InteractionResourceConflictError(
        "This browser target already has an active auth run",
      );
    }
    throw error;
  }
}

export async function reportAuthRun(
  db: Database,
  input: InteractionMutationScope & {
    authRunId: string;
    controllerGeneration: string;
  } & ReportAuthRunRequestValue,
): Promise<AuthRunMutationResponseValue> {
  const request = ReportAuthRunRequest.parse({
    operationId: input.operationId,
    expectedVersion: input.expectedVersion,
    ...(input.methodId !== undefined ? { methodId: input.methodId } : {}),
    ...(input.authorityId !== undefined ? { authorityId: input.authorityId } : {}),
    state: input.state,
    ...(input.choices !== undefined ? { choices: input.choices } : {}),
    ...(input.externalAction !== undefined ? { externalAction: input.externalAction } : {}),
    ...(input.failureCode !== undefined ? { failureCode: input.failureCode } : {}),
  });
  const { operationId: _operationId, ...digestRequest } = request;
  const digest = operationDigest({
    version: 1,
    authRunId: input.authRunId,
    controllerGeneration: input.controllerGeneration,
    request: digestRequest,
    actorSubjectId: input.actorSubjectId,
  });
  return await withRlsContext(db, input, async (scopedDb) => {
    await assertWorkspaceAccount(scopedDb, input.accountId, input.workspaceId);
    await lockOperation(scopedDb, request.operationId);
    const existing = await loadOperation(scopedDb, input.workspaceId, request.operationId);
    if (existing) {
      assertOperation(existing, {
        resourceKind: "auth_run",
        resourceId: input.authRunId,
        kind: "report",
        requestDigest: digest,
        actorSubjectId: input.actorSubjectId,
      });
      const response = AuthRunMutationResponse.parse(existing.result);
      return { ...response, replayed: true };
    }
    const [current] = await scopedDb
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
    if (!current) throw new InteractionResourceNotFoundError("Auth run not found");
    if (current.controllerGeneration !== input.controllerGeneration) {
      throw new InteractionResourceConflictError("Auth run belongs to a stale browser controller");
    }
    if (current.version !== request.expectedVersion) {
      throw new InteractionResourceConflictError("Auth run changed before this report");
    }
    if (!AUTH_RUN_TRANSITIONS[current.state].has(request.state)) {
      throw new InteractionResourceStateError(
        `Auth run cannot transition from ${current.state} to ${request.state}`,
      );
    }
    const authConnection = await getSiteAuthConnectionRow(
      scopedDb,
      input.workspaceId,
      current.siteAuthConnectionId,
    );
    assertAuthSelection(siteAuthConnectionFromRow(authConnection), {
      methodId: request.methodId ?? current.methodId,
      authorityId: request.authorityId ?? current.authorityId,
    });
    const settled = request.state === "failed" || request.state === "cancelled";
    const [row] = await scopedDb
      .update(schema.authRuns)
      .set({
        methodId: request.methodId ?? current.methodId,
        authorityId: request.authorityId ?? current.authorityId,
        state: request.state,
        choices: request.choices ?? [],
        externalAction: request.externalAction ?? null,
        failureCode: request.state === "failed" ? request.failureCode! : null,
        version: current.version + 1,
        updatedAt: sql`now()`,
        settledAt: settled ? sql`now()` : null,
      })
      .where(
        and(
          eq(schema.authRuns.workspaceId, input.workspaceId),
          eq(schema.authRuns.id, input.authRunId),
          eq(schema.authRuns.version, request.expectedVersion),
          eq(schema.authRuns.controllerGeneration, input.controllerGeneration),
        ),
      )
      .returning();
    if (!row) throw new InteractionResourceConflictError("Auth run report lost its fence");
    await projectSettledAuthRunHealth(scopedDb, {
      run: row,
      actorSubjectId: input.actorSubjectId,
    });
    const response = AuthRunMutationResponse.parse({
      run: authRunFromRow(row),
      operationId: request.operationId,
      replayed: false,
    });
    await insertCompletedOperation(scopedDb, {
      operationId: request.operationId,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      resourceKind: "auth_run",
      resourceId: input.authRunId,
      kind: "report",
      requestDigest: digest,
      resultVersion: row.version,
      result: response,
      actorSubjectId: input.actorSubjectId,
    });
    await advanceWorkspaceInteractionRevision(scopedDb, input.accountId, input.workspaceId);
    return response;
  });
}
