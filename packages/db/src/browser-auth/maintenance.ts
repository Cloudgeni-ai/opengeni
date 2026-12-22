import {
  SITE_AUTH_MAINTENANCE_CONNECTION_CONTEXT_KEY,
  SITE_AUTH_MAINTENANCE_OPERATION_CONTEXT_KEY,
  type SiteAuthConnection as SiteAuthConnectionValue,
} from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withRlsContext } from "../database";
import { advanceWorkspaceInteractionRevision } from "../interaction-revisions";

export type SiteAuthMaintenanceClaim = {
  operationId: string;
  sessionId: string;
  accountId: string;
  workspaceId: string;
  siteAuthConnectionId: string;
  connectionVersion: number;
  action: "health_check" | "repair";
  dueAt: Date;
  claimedAt: Date;
  name: string;
  accountLabel: string;
  loginUrl: string | null;
  verificationUrlPrefixes: string[];
  preferredIdentityId: string | null;
  preferredPlacement: SiteAuthConnectionValue["preferredPlacement"];
  preferredNetworkRouteId: string | null;
  healthPolicy: SiteAuthConnectionValue["healthPolicy"];
  verificationState: SiteAuthConnectionValue["verificationState"];
};

/** Claim a bounded cross-workspace batch. Stale pre-start claims keep the same
 * operation/session ids, so worker loss repairs one durable dispatch. */
export async function claimSiteAuthMaintenance(
  db: Database,
  input: { claimTimeoutMs: number; limit: number },
): Promise<SiteAuthMaintenanceClaim[]> {
  if (!Number.isSafeInteger(input.claimTimeoutMs) || input.claimTimeoutMs < 0) {
    throw new Error("site auth maintenance claim timeout must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1_000) {
    throw new Error("site auth maintenance claim limit must be between 1 and 1000");
  }
  const rows = await rawRows<{
    operation_id: string;
    session_id: string;
    account_id: string;
    workspace_id: string;
    site_auth_connection_id: string;
    connection_version: number;
    action: "health_check" | "repair";
    due_at: Date;
    claimed_at: Date;
    name: string;
    account_label: string;
    login_url: string | null;
    verification_url_prefixes: string[];
    preferred_identity_id: string | null;
    preferred_placement: SiteAuthConnectionValue["preferredPlacement"];
    preferred_network_route_id: string | null;
    health_policy: SiteAuthConnectionValue["healthPolicy"];
    verification_state: SiteAuthConnectionValue["verificationState"];
  }>(
    db,
    sql`
      select *
      from opengeni_private.claim_site_auth_maintenance(
        ${input.claimTimeoutMs},
        ${input.limit}
      )
    `,
  );
  return rows.map((row) => ({
    operationId: row.operation_id,
    sessionId: row.session_id,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    siteAuthConnectionId: row.site_auth_connection_id,
    connectionVersion: Number(row.connection_version),
    action: row.action,
    dueAt: new Date(row.due_at),
    claimedAt: new Date(row.claimed_at),
    name: row.name,
    accountLabel: row.account_label,
    loginUrl: row.login_url,
    verificationUrlPrefixes: row.verification_url_prefixes,
    preferredIdentityId: row.preferred_identity_id,
    preferredPlacement: row.preferred_placement,
    preferredNetworkRouteId: row.preferred_network_route_id,
    healthPolicy: row.health_policy,
    verificationState: row.verification_state,
  }));
}

/** Link the exact hidden maintenance claim to its service-created session in
 * the caller's create transaction. A false result must abort that transaction. */
export async function confirmSiteAuthMaintenanceSessionInTransaction(
  tx: Database,
  input: {
    accountId: string;
    workspaceId: string;
    siteAuthConnectionId: string;
    operationId: string;
    sessionId: string;
  },
): Promise<boolean> {
  const [session] = await tx
    .select({
      createdByKind: schema.sessions.createdByKind,
      createdBySubjectId: schema.sessions.createdBySubjectId,
      createdByContext: schema.sessions.createdByContext,
    })
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.id, input.sessionId),
      ),
    )
    .limit(1);
  if (
    !session ||
    session.createdByKind !== "service" ||
    session.createdBySubjectId !== "site-auth-maintenance" ||
    session.createdByContext[SITE_AUTH_MAINTENANCE_OPERATION_CONTEXT_KEY] !== input.operationId ||
    session.createdByContext[SITE_AUTH_MAINTENANCE_CONNECTION_CONTEXT_KEY] !==
      input.siteAuthConnectionId
  ) {
    return false;
  }
  const startedAt = new Date();
  const [confirmed] = await tx
    .update(schema.siteAuthConnections)
    .set({
      maintenanceStartedAt: startedAt,
      version: sql`${schema.siteAuthConnections.version} + 1`,
      updatedBySubjectId: "site-auth-maintenance",
      updatedAt: startedAt,
    })
    .where(
      and(
        eq(schema.siteAuthConnections.workspaceId, input.workspaceId),
        eq(schema.siteAuthConnections.id, input.siteAuthConnectionId),
        eq(schema.siteAuthConnections.maintenanceOperationId, input.operationId),
        eq(schema.siteAuthConnections.maintenanceSessionId, input.sessionId),
        sql`${schema.siteAuthConnections.maintenanceStartedAt} is null`,
      ),
    )
    .returning({ id: schema.siteAuthConnections.id });
  if (!confirmed) {
    const [existing] = await tx
      .select({ startedAt: schema.siteAuthConnections.maintenanceStartedAt })
      .from(schema.siteAuthConnections)
      .where(
        and(
          eq(schema.siteAuthConnections.workspaceId, input.workspaceId),
          eq(schema.siteAuthConnections.id, input.siteAuthConnectionId),
          eq(schema.siteAuthConnections.maintenanceOperationId, input.operationId),
          eq(schema.siteAuthConnections.maintenanceSessionId, input.sessionId),
        ),
      )
      .limit(1);
    return existing?.startedAt !== null && existing?.startedAt !== undefined;
  }
  await advanceWorkspaceInteractionRevision(tx, input.accountId, input.workspaceId);
  return true;
}

/** Standalone wrapper retained for exact DB callers and tests. Session creation
 * uses the in-transaction form so a changed claim cannot leave an empty shell. */
export async function confirmSiteAuthMaintenanceSession(
  db: Database,
  input: Parameters<typeof confirmSiteAuthMaintenanceSessionInTransaction>[1],
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) =>
    confirmSiteAuthMaintenanceSessionInTransaction(scopedDb, input),
  );
}

/** Release an exact claim that failed before a maintenance session started. */
export async function deferSiteAuthMaintenance(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    siteAuthConnectionId: string;
    operationId: string;
    sessionId: string;
    retryAt: Date;
  },
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) =>
    scopedDb.transaction(async (tx) => {
      const [deferred] = await tx
        .update(schema.siteAuthConnections)
        .set({
          maintenanceOperationId: null,
          maintenanceAction: null,
          maintenanceDueAt: null,
          maintenanceClaimedAt: null,
          maintenanceSessionId: null,
          maintenanceStartedAt: null,
          nextCheckAt: input.retryAt,
          version: sql`${schema.siteAuthConnections.version} + 1`,
          updatedBySubjectId: "site-auth-maintenance",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.siteAuthConnections.workspaceId, input.workspaceId),
            eq(schema.siteAuthConnections.id, input.siteAuthConnectionId),
            eq(schema.siteAuthConnections.maintenanceOperationId, input.operationId),
            eq(schema.siteAuthConnections.maintenanceSessionId, input.sessionId),
            sql`${schema.siteAuthConnections.maintenanceStartedAt} is null`,
          ),
        )
        .returning({ id: schema.siteAuthConnections.id });
      if (!deferred) return false;
      await advanceWorkspaceInteractionRevision(
        tx as unknown as Database,
        input.accountId,
        input.workspaceId,
      );
      return true;
    }),
  );
}
