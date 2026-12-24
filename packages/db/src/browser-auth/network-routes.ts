import {
  CreateNetworkRouteRequest,
  type CreateNetworkRouteRequest as CreateNetworkRouteRequestValue,
  NetworkRoute,
  type NetworkRoute as NetworkRouteValue,
  NetworkRouteConfiguration,
  NetworkRouteConsistency,
  NetworkRouteListResponse,
  type NetworkRouteListResponse as NetworkRouteListResponseValue,
  NetworkRouteMutationResponse,
  type NetworkRouteMutationResponse as NetworkRouteMutationResponseValue,
  type SiteAuthConnection as SiteAuthConnectionValue,
  UpdateNetworkRouteRequest,
  type UpdateNetworkRouteRequest as UpdateNetworkRouteRequestValue,
  networkRoutePlacementCompatibilityIssue,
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
  credentialRefsFromRoute,
  introducedCredentialRefs,
} from "./credential-refs";
import {
  CONSISTENT_READ,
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
} from "./operations";
import { postgresConstraint } from "../browser-sessions/rows";

type NetworkRouteRow = typeof schema.networkRoutes.$inferSelect;

function routeFromRow(row: NetworkRouteRow): NetworkRouteValue {
  return NetworkRoute.parse({
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    name: row.name,
    status: row.status,
    configuration: row.configuration,
    consistency: row.consistency,
    version: row.version,
    createdBySubjectId: row.createdBySubjectId,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  });
}

export async function assertActiveBrowserIdentity(
  db: Database,
  workspaceId: string,
  identityId: string | null,
): Promise<void> {
  if (!identityId) return;
  const [identity] = await db
    .select({ status: schema.browserIdentities.status })
    .from(schema.browserIdentities)
    .where(
      and(
        eq(schema.browserIdentities.workspaceId, workspaceId),
        eq(schema.browserIdentities.id, identityId),
      ),
    )
    .limit(1);
  if (!identity) throw new InteractionResourceNotFoundError("Preferred browser identity not found");
  if (identity.status !== "active") {
    throw new InteractionResourceStateError("Preferred browser identity is archived");
  }
}

export async function assertActiveNetworkRoute(
  db: Database,
  workspaceId: string,
  routeId: string | null,
): Promise<NetworkRouteValue | null> {
  if (!routeId) return null;
  const [route] = await db
    .select()
    .from(schema.networkRoutes)
    .where(
      and(eq(schema.networkRoutes.workspaceId, workspaceId), eq(schema.networkRoutes.id, routeId)),
    )
    .for("share")
    .limit(1);
  if (!route) throw new InteractionResourceNotFoundError("Preferred network route not found");
  if (route.status !== "active") {
    throw new InteractionResourceStateError("Preferred network route is archived");
  }
  return routeFromRow(route);
}

async function assertNetworkRouteUpdateCompatibleWithSiteAuthConnections(
  db: Database,
  input: {
    workspaceId: string;
    routeId: string;
    status: NetworkRouteValue["status"];
    configuration: NetworkRouteValue["configuration"];
    consistency: NetworkRouteValue["consistency"];
  },
): Promise<void> {
  const references = await db
    .select({ preferredPlacement: schema.siteAuthConnections.preferredPlacement })
    .from(schema.siteAuthConnections)
    .where(
      and(
        eq(schema.siteAuthConnections.workspaceId, input.workspaceId),
        eq(schema.siteAuthConnections.preferredNetworkRouteId, input.routeId),
        eq(schema.siteAuthConnections.status, "active"),
      ),
    );
  if (references.length === 0) return;
  if (input.status !== "active") {
    throw new InteractionResourceStateError(
      "Network route is selected by an active site auth connection",
    );
  }
  for (const reference of references) {
    const issue = networkRoutePlacementCompatibilityIssue(
      input.configuration,
      input.consistency,
      reference.preferredPlacement,
    );
    if (issue) {
      throw new InteractionResourceStateError(
        `Network route update is incompatible with an active site auth connection: ${issue}`,
      );
    }
  }
}

export function assertSiteAuthRouteCompatibility(
  route: NetworkRouteValue | null,
  placement: SiteAuthConnectionValue["preferredPlacement"],
): void {
  if (!route) return;
  const issue = networkRoutePlacementCompatibilityIssue(
    route.configuration,
    route.consistency,
    placement,
  );
  if (issue) throw new InteractionResourceStateError(`Preferred network route: ${issue}`);
}

export async function listNetworkRoutes(
  db: Database,
  input: { accountId: string; workspaceId: string; includeArchived?: boolean },
): Promise<NetworkRouteListResponseValue> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) => {
      const predicate = input.includeArchived
        ? eq(schema.networkRoutes.workspaceId, input.workspaceId)
        : and(
            eq(schema.networkRoutes.workspaceId, input.workspaceId),
            eq(schema.networkRoutes.status, "active"),
          );
      const routes = await scopedDb
        .select()
        .from(schema.networkRoutes)
        .where(predicate)
        .orderBy(asc(schema.networkRoutes.name), asc(schema.networkRoutes.id));
      return NetworkRouteListResponse.parse({
        revision: await readWorkspaceInteractionRevision(scopedDb, input.workspaceId),
        routes: routes.map(routeFromRow),
      });
    },
    CONSISTENT_READ,
  );
}

export async function getNetworkRoute(
  db: Database,
  input: { accountId: string; workspaceId: string; routeId: string },
): Promise<NetworkRouteValue> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) => {
      const [row] = await scopedDb
        .select()
        .from(schema.networkRoutes)
        .where(
          and(
            eq(schema.networkRoutes.workspaceId, input.workspaceId),
            eq(schema.networkRoutes.id, input.routeId),
          ),
        )
        .limit(1);
      if (!row) throw new InteractionResourceNotFoundError("Network route not found");
      return routeFromRow(row);
    },
    CONSISTENT_READ,
  );
}

export async function createNetworkRoute(
  db: Database,
  input: InteractionMutationScope & CreateNetworkRouteRequestValue,
): Promise<NetworkRouteMutationResponseValue> {
  const request = CreateNetworkRouteRequest.parse({
    operationId: input.operationId,
    name: input.name,
    configuration: input.configuration,
    consistency: input.consistency,
  });
  const digest = operationDigest({
    version: 1,
    name: request.name,
    configuration: request.configuration,
    consistency: request.consistency,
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
          resourceKind: "network_route",
          kind: "create",
          requestDigest: digest,
          actorSubjectId: input.actorSubjectId,
        });
        const response = NetworkRouteMutationResponse.parse(existing.result);
        return { ...response, replayed: true };
      }
      await assertCredentialAuthorities(
        scopedDb,
        input.workspaceId,
        credentialRefsFromRoute(request.configuration),
      );
      const id = randomUUID();
      const [row] = await scopedDb
        .insert(schema.networkRoutes)
        .values({
          id,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          name: request.name,
          configuration: request.configuration,
          consistency: request.consistency,
          createOperationId: request.operationId,
          createdBySubjectId: input.actorSubjectId,
          updatedBySubjectId: input.actorSubjectId,
        })
        .returning();
      if (!row) throw new Error("Network route insert returned no row");
      const response = NetworkRouteMutationResponse.parse({
        route: routeFromRow(row),
        operationId: request.operationId,
        replayed: false,
      });
      await insertCompletedOperation(scopedDb, {
        operationId: request.operationId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        resourceKind: "network_route",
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
    if (postgresConstraint(error) === "network_routes_workspace_active_name_uq") {
      throw new InteractionResourceConflictError("An active network route already uses this name");
    }
    throw error;
  }
}

export async function updateNetworkRoute(
  db: Database,
  input: InteractionMutationScope & {
    routeId: string;
  } & UpdateNetworkRouteRequestValue,
): Promise<NetworkRouteMutationResponseValue> {
  const request = UpdateNetworkRouteRequest.parse({
    operationId: input.operationId,
    expectedVersion: input.expectedVersion,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.configuration !== undefined ? { configuration: input.configuration } : {}),
    ...(input.consistency !== undefined ? { consistency: input.consistency } : {}),
  });
  const { operationId: _operationId, ...digestRequest } = request;
  const digest = operationDigest({
    version: 1,
    routeId: input.routeId,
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
          resourceKind: "network_route",
          resourceId: input.routeId,
          kind: "update",
          requestDigest: digest,
          actorSubjectId: input.actorSubjectId,
        });
        const response = NetworkRouteMutationResponse.parse(existing.result);
        return { ...response, replayed: true };
      }
      const [current] = await scopedDb
        .select()
        .from(schema.networkRoutes)
        .where(
          and(
            eq(schema.networkRoutes.workspaceId, input.workspaceId),
            eq(schema.networkRoutes.id, input.routeId),
          ),
        )
        .for("update")
        .limit(1);
      if (!current) throw new InteractionResourceNotFoundError("Network route not found");
      if (current.version !== request.expectedVersion) {
        throw new InteractionResourceConflictError("Network route changed before this update");
      }
      const configuration = NetworkRouteConfiguration.parse(
        request.configuration ?? current.configuration,
      );
      const consistency = NetworkRouteConsistency.parse(request.consistency ?? current.consistency);
      await assertCredentialAuthorities(
        scopedDb,
        input.workspaceId,
        introducedCredentialRefs(
          credentialRefsFromRoute(NetworkRouteConfiguration.parse(current.configuration)),
          credentialRefsFromRoute(configuration),
        ),
      );
      if (
        request.configuration !== undefined ||
        request.consistency !== undefined ||
        (request.status !== undefined && request.status !== current.status)
      ) {
        await assertNetworkRouteUpdateCompatibleWithSiteAuthConnections(scopedDb, {
          workspaceId: input.workspaceId,
          routeId: input.routeId,
          status: request.status ?? current.status,
          configuration,
          consistency,
        });
      }
      const [row] = await scopedDb
        .update(schema.networkRoutes)
        .set({
          name: request.name ?? current.name,
          status: request.status ?? current.status,
          configuration,
          consistency,
          version: current.version + 1,
          updatedBySubjectId: input.actorSubjectId,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(schema.networkRoutes.workspaceId, input.workspaceId),
            eq(schema.networkRoutes.id, input.routeId),
            eq(schema.networkRoutes.version, request.expectedVersion),
          ),
        )
        .returning();
      if (!row) throw new InteractionResourceConflictError("Network route update lost its fence");
      const response = NetworkRouteMutationResponse.parse({
        route: routeFromRow(row),
        operationId: request.operationId,
        replayed: false,
      });
      await insertCompletedOperation(scopedDb, {
        operationId: request.operationId,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        resourceKind: "network_route",
        resourceId: input.routeId,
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
    if (postgresConstraint(error) === "network_routes_workspace_active_name_uq") {
      throw new InteractionResourceConflictError("An active network route already uses this name");
    }
    throw error;
  }
}
