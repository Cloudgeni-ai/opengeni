import {
  CreateSiteAuthConnectionRequest,
  type CreateSiteAuthConnectionRequest as CreateSiteAuthConnectionRequestValue,
  SiteAuthConnection,
  type SiteAuthConnection as SiteAuthConnectionValue,
  SiteAuthConnectionListResponse,
  type SiteAuthConnectionListResponse as SiteAuthConnectionListResponseValue,
  SiteAuthConnectionMutationResponse,
  type SiteAuthConnectionMutationResponse as SiteAuthConnectionMutationResponseValue,
  UpdateSiteAuthConnectionRequest,
  type UpdateSiteAuthConnectionRequest as UpdateSiteAuthConnectionRequestValue,
  interactionPlacementsEqual,
} from "@opengeni/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as schema from "../schema";
import { type Database, setSubjectRlsContext, withRlsContext } from "../database";
import {
  advanceWorkspaceInteractionRevision,
  readWorkspaceInteractionRevision,
} from "../interaction-revisions";
import {
  assertCredentialAuthorities,
  credentialRefsFromAuthorities,
  introducedCredentialRefs,
} from "./credential-refs";
import {
  assertActiveBrowserIdentity,
  assertActiveNetworkRoute,
  assertSiteAuthRouteCompatibility,
} from "./network-routes";
import {
  CONSISTENT_READ,
  type InteractionMutationScope,
  InteractionResourceConflictError,
  InteractionResourceNotFoundError,
  assertOperation,
  assertWorkspaceAccount,
  insertCompletedOperation,
  iso,
  loadOperation,
  lockOperation,
  operationDigest,
} from "./operations";
import { postgresConstraint } from "../browser-sessions/rows";

type SiteAuthConnectionRow = typeof schema.siteAuthConnections.$inferSelect;

export function siteAuthConnectionFromRow(row: SiteAuthConnectionRow): SiteAuthConnectionValue {
  return SiteAuthConnection.parse({
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    name: row.name,
    accountLabel: row.accountLabel,
    status: row.status,
    origins: row.origins,
    loginUrl: row.loginUrl,
    verificationUrlPrefixes: row.verificationUrlPrefixes,
    authorities: row.authorities,
    methods: row.methods,
    preferredIdentityId: row.preferredIdentityId,
    preferredPlacement: row.preferredPlacement,
    preferredNetworkRouteId: row.preferredNetworkRouteId,
    healthPolicy: row.healthPolicy,
    verificationState: row.verificationState,
    lastVerifiedAt: row.lastVerifiedAt ? iso(row.lastVerifiedAt) : null,
    lastVerifiedUrl: row.lastVerifiedUrl,
    lastCheckedAt: row.lastCheckedAt ? iso(row.lastCheckedAt) : null,
    nextCheckAt: row.nextCheckAt ? iso(row.nextCheckAt) : null,
    maintenance: row.maintenanceOperationId
      ? {
          action: row.maintenanceAction,
          sessionId: row.maintenanceStartedAt ? row.maintenanceSessionId : null,
          dueAt: iso(row.maintenanceDueAt!),
          startedAt: row.maintenanceStartedAt ? iso(row.maintenanceStartedAt) : null,
        }
      : null,
    repairCode: row.repairCode,
    version: row.version,
    createdBySubjectId: row.createdBySubjectId,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  });
}

function nextMaintainedAuthCheck(
  status: SiteAuthConnectionRow["status"],
  policy: SiteAuthConnectionRow["healthPolicy"],
  lastCheckedAt: Date | null,
): Date | null {
  if (status !== "active" || policy.mode !== "maintained" || policy.intervalSeconds === null) {
    return null;
  }
  return lastCheckedAt
    ? new Date(lastCheckedAt.getTime() + policy.intervalSeconds * 1_000)
    : new Date();
}

export async function listSiteAuthConnections(
  db: Database,
  input: { accountId: string; workspaceId: string; includeArchived?: boolean },
): Promise<SiteAuthConnectionListResponseValue> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) => {
      const predicate = input.includeArchived
        ? eq(schema.siteAuthConnections.workspaceId, input.workspaceId)
        : and(
            eq(schema.siteAuthConnections.workspaceId, input.workspaceId),
            eq(schema.siteAuthConnections.status, "active"),
          );
      const connections = await scopedDb
        .select()
        .from(schema.siteAuthConnections)
        .where(predicate)
        .orderBy(asc(schema.siteAuthConnections.name), asc(schema.siteAuthConnections.id));
      return SiteAuthConnectionListResponse.parse({
        revision: await readWorkspaceInteractionRevision(scopedDb, input.workspaceId),
        connections: connections.map(siteAuthConnectionFromRow),
      });
    },
    CONSISTENT_READ,
  );
}

export async function getSiteAuthConnection(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    siteAuthConnectionId: string;
  },
): Promise<SiteAuthConnectionValue> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) => {
      const [row] = await scopedDb
        .select()
        .from(schema.siteAuthConnections)
        .where(
          and(
            eq(schema.siteAuthConnections.workspaceId, input.workspaceId),
            eq(schema.siteAuthConnections.id, input.siteAuthConnectionId),
          ),
        )
        .limit(1);
      if (!row) throw new InteractionResourceNotFoundError("Site auth connection not found");
      return siteAuthConnectionFromRow(row);
    },
    CONSISTENT_READ,
  );
}

async function validateSiteAuthReferences(
  db: Database,
  workspaceId: string,
  connection: Pick<
    SiteAuthConnectionValue,
    "authorities" | "preferredIdentityId" | "preferredNetworkRouteId" | "preferredPlacement"
  >,
): Promise<void> {
  await assertCredentialAuthorities(
    db,
    workspaceId,
    credentialRefsFromAuthorities(connection.authorities),
  );
  await assertActiveBrowserIdentity(db, workspaceId, connection.preferredIdentityId);
  const route = await assertActiveNetworkRoute(db, workspaceId, connection.preferredNetworkRouteId);
  assertSiteAuthRouteCompatibility(route, connection.preferredPlacement);
}

async function validateSiteAuthUpdateReferences(
  db: Database,
  workspaceId: string,
  current: SiteAuthConnectionValue,
  candidate: SiteAuthConnectionValue,
): Promise<void> {
  await assertCredentialAuthorities(
    db,
    workspaceId,
    introducedCredentialRefs(
      credentialRefsFromAuthorities(current.authorities),
      credentialRefsFromAuthorities(candidate.authorities),
    ),
  );
  if (candidate.preferredIdentityId !== current.preferredIdentityId) {
    await assertActiveBrowserIdentity(db, workspaceId, candidate.preferredIdentityId);
  }
  if (
    candidate.status === "active" &&
    (current.status !== "active" ||
      candidate.preferredNetworkRouteId !== current.preferredNetworkRouteId ||
      (candidate.preferredPlacement === null) !== (current.preferredPlacement === null) ||
      (candidate.preferredPlacement !== null &&
        current.preferredPlacement !== null &&
        !interactionPlacementsEqual(candidate.preferredPlacement, current.preferredPlacement)))
  ) {
    const route = await assertActiveNetworkRoute(
      db,
      workspaceId,
      candidate.preferredNetworkRouteId,
    );
    assertSiteAuthRouteCompatibility(route, candidate.preferredPlacement);
  }
}

export async function createSiteAuthConnection(
  db: Database,
  input: InteractionMutationScope & CreateSiteAuthConnectionRequestValue,
): Promise<SiteAuthConnectionMutationResponseValue> {
  const request = CreateSiteAuthConnectionRequest.parse({
    operationId: input.operationId,
    name: input.name,
    accountLabel: input.accountLabel,
    origins: input.origins,
    loginUrl: input.loginUrl,
    verificationUrlPrefixes: input.verificationUrlPrefixes,
    authorities: input.authorities,
    methods: input.methods,
    preferredIdentityId: input.preferredIdentityId,
    preferredPlacement: input.preferredPlacement,
    preferredNetworkRouteId: input.preferredNetworkRouteId,
    healthPolicy: input.healthPolicy,
  });
  const { operationId: _operationId, ...digestRequest } = request;
  const digest = operationDigest({
    version: 1,
    request: digestRequest,
    actorSubjectId: input.actorSubjectId,
  });
  try {
    return await withRlsContext(db, input, async (scopedDb) => {
      await assertWorkspaceAccount(scopedDb, input.accountId, input.workspaceId);
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      await lockOperation(scopedDb, request.operationId);
      const existing = await loadOperation(scopedDb, input.workspaceId, request.operationId);
      if (existing) {
        assertOperation(existing, {
          resourceKind: "site_auth_connection",
          kind: "create",
          requestDigest: digest,
          actorSubjectId: input.actorSubjectId,
        });
        const response = SiteAuthConnectionMutationResponse.parse(existing.result);
        return { ...response, replayed: true };
      }
      await validateSiteAuthReferences(scopedDb, input.workspaceId, {
        authorities: request.authorities,
        preferredIdentityId: request.preferredIdentityId,
        preferredPlacement: request.preferredPlacement,
        preferredNetworkRouteId: request.preferredNetworkRouteId,
      });
      const id = randomUUID();
      const [row] = await scopedDb
        .insert(schema.siteAuthConnections)
        .values({
          id,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          name: request.name,
          accountLabel: request.accountLabel,
          origins: request.origins,
          loginUrl: request.loginUrl,
          verificationUrlPrefixes: request.verificationUrlPrefixes,
          authorities: request.authorities,
          methods: request.methods,
          preferredIdentityId: request.preferredIdentityId,
          preferredPlacement: request.preferredPlacement,
          preferredNetworkRouteId: request.preferredNetworkRouteId,
          healthPolicy: request.healthPolicy,
          nextCheckAt: nextMaintainedAuthCheck("active", request.healthPolicy, null),
          createOperationId: request.operationId,
          createdBySubjectId: input.actorSubjectId,
          updatedBySubjectId: input.actorSubjectId,
        })
        .returning();
      if (!row) throw new Error("Site auth connection insert returned no row");
      const response = SiteAuthConnectionMutationResponse.parse({
        connection: siteAuthConnectionFromRow(row),
        operationId: request.operationId,
        replayed: false,
      });
      await insertCompletedOperation(scopedDb, {
        operationId: request.operationId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        resourceKind: "site_auth_connection",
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
    if (postgresConstraint(error) === "site_auth_connections_workspace_active_name_uq") {
      throw new InteractionResourceConflictError(
        "An active site auth connection already uses this name",
      );
    }
    throw error;
  }
}

export async function updateSiteAuthConnection(
  db: Database,
  input: InteractionMutationScope & {
    siteAuthConnectionId: string;
  } & UpdateSiteAuthConnectionRequestValue,
): Promise<SiteAuthConnectionMutationResponseValue> {
  const request = UpdateSiteAuthConnectionRequest.parse({
    operationId: input.operationId,
    expectedVersion: input.expectedVersion,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.accountLabel !== undefined ? { accountLabel: input.accountLabel } : {}),
    ...(input.origins !== undefined ? { origins: input.origins } : {}),
    ...(input.loginUrl !== undefined ? { loginUrl: input.loginUrl } : {}),
    ...(input.verificationUrlPrefixes !== undefined
      ? { verificationUrlPrefixes: input.verificationUrlPrefixes }
      : {}),
    ...(input.authorities !== undefined ? { authorities: input.authorities } : {}),
    ...(input.methods !== undefined ? { methods: input.methods } : {}),
    ...(input.preferredIdentityId !== undefined
      ? { preferredIdentityId: input.preferredIdentityId }
      : {}),
    ...(input.preferredPlacement !== undefined
      ? { preferredPlacement: input.preferredPlacement }
      : {}),
    ...(input.preferredNetworkRouteId !== undefined
      ? { preferredNetworkRouteId: input.preferredNetworkRouteId }
      : {}),
    ...(input.healthPolicy !== undefined ? { healthPolicy: input.healthPolicy } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
  });
  const {
    operationId: _operationId,
    expectedVersion: _expectedVersion,
    ...candidatePatch
  } = request;
  const digest = operationDigest({
    version: 1,
    siteAuthConnectionId: input.siteAuthConnectionId,
    request: { expectedVersion: request.expectedVersion, ...candidatePatch },
    actorSubjectId: input.actorSubjectId,
  });
  try {
    return await withRlsContext(db, input, async (scopedDb) => {
      await assertWorkspaceAccount(scopedDb, input.accountId, input.workspaceId);
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      await lockOperation(scopedDb, request.operationId);
      const existing = await loadOperation(scopedDb, input.workspaceId, request.operationId);
      if (existing) {
        assertOperation(existing, {
          resourceKind: "site_auth_connection",
          resourceId: input.siteAuthConnectionId,
          kind: "update",
          requestDigest: digest,
          actorSubjectId: input.actorSubjectId,
        });
        const response = SiteAuthConnectionMutationResponse.parse(existing.result);
        return { ...response, replayed: true };
      }
      const [current] = await scopedDb
        .select()
        .from(schema.siteAuthConnections)
        .where(
          and(
            eq(schema.siteAuthConnections.workspaceId, input.workspaceId),
            eq(schema.siteAuthConnections.id, input.siteAuthConnectionId),
          ),
        )
        .for("update")
        .limit(1);
      if (!current) throw new InteractionResourceNotFoundError("Site auth connection not found");
      if (current.version !== request.expectedVersion) {
        throw new InteractionResourceConflictError(
          "Site auth connection changed before this update",
        );
      }
      const currentValue = siteAuthConnectionFromRow(current);
      const candidate = SiteAuthConnection.parse({
        ...currentValue,
        ...candidatePatch,
        // Any configuration change invalidates the scheduler's frozen prompt.
        // The already-created session remains auditable but can no longer bind
        // a maintenance AuthRun to this connection.
        maintenance: null,
        id: current.id,
        accountId: current.accountId,
        workspaceId: current.workspaceId,
        version: current.version + 1,
        createdBySubjectId: current.createdBySubjectId,
        createdAt: iso(current.createdAt),
        updatedAt: new Date().toISOString(),
      });
      await validateSiteAuthUpdateReferences(scopedDb, input.workspaceId, currentValue, candidate);
      const [row] = await scopedDb
        .update(schema.siteAuthConnections)
        .set({
          name: candidate.name,
          accountLabel: candidate.accountLabel,
          status: candidate.status,
          origins: candidate.origins,
          loginUrl: candidate.loginUrl,
          verificationUrlPrefixes: candidate.verificationUrlPrefixes,
          authorities: candidate.authorities,
          methods: candidate.methods,
          preferredIdentityId: candidate.preferredIdentityId,
          preferredPlacement: candidate.preferredPlacement,
          preferredNetworkRouteId: candidate.preferredNetworkRouteId,
          healthPolicy: candidate.healthPolicy,
          nextCheckAt: nextMaintainedAuthCheck(
            candidate.status,
            candidate.healthPolicy,
            current.lastCheckedAt,
          ),
          maintenanceOperationId: null,
          maintenanceAction: null,
          maintenanceDueAt: null,
          maintenanceClaimedAt: null,
          maintenanceSessionId: null,
          maintenanceStartedAt: null,
          version: candidate.version,
          updatedBySubjectId: input.actorSubjectId,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(schema.siteAuthConnections.workspaceId, input.workspaceId),
            eq(schema.siteAuthConnections.id, input.siteAuthConnectionId),
            eq(schema.siteAuthConnections.version, request.expectedVersion),
          ),
        )
        .returning();
      if (!row) {
        throw new InteractionResourceConflictError("Site auth connection update lost its fence");
      }
      const response = SiteAuthConnectionMutationResponse.parse({
        connection: siteAuthConnectionFromRow(row),
        operationId: request.operationId,
        replayed: false,
      });
      await insertCompletedOperation(scopedDb, {
        operationId: request.operationId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        resourceKind: "site_auth_connection",
        resourceId: input.siteAuthConnectionId,
        kind: "update",
        requestDigest: digest,
        resultVersion: row.version,
        result: response,
        actorSubjectId: input.actorSubjectId,
      });
      await advanceWorkspaceInteractionRevision(scopedDb, input.accountId, input.workspaceId);
      return response;
    });
  } catch (error) {
    if (postgresConstraint(error) === "site_auth_connections_workspace_active_name_uq") {
      throw new InteractionResourceConflictError(
        "An active site auth connection already uses this name",
      );
    }
    throw error;
  }
}

export async function getSiteAuthConnectionRow(
  db: Database,
  workspaceId: string,
  siteAuthConnectionId: string,
): Promise<SiteAuthConnectionRow> {
  const [row] = await db
    .select()
    .from(schema.siteAuthConnections)
    .where(
      and(
        eq(schema.siteAuthConnections.workspaceId, workspaceId),
        eq(schema.siteAuthConnections.id, siteAuthConnectionId),
      ),
    )
    .limit(1);
  if (!row) throw new InteractionResourceNotFoundError("Site auth connection not found");
  return row;
}
