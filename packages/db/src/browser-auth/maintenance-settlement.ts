import {
  SITE_AUTH_MAINTENANCE_CONNECTION_CONTEXT_KEY,
  SITE_AUTH_MAINTENANCE_OPERATION_CONTEXT_KEY,
} from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { advanceWorkspaceInteractionRevision } from "../interaction-revisions";
import { projectSettledAuthRunHealth } from "./auth-runs";
import { MAX_SITE_AUTH_MAINTENANCE_RETRY_MS } from "./operations";

export type SettleSessionMaintenanceResult = {
  cancelledAuthRuns: number;
  releasedClaim: boolean;
};

/** A terminal-for-now maintenance session cannot leave an AuthRun or its claim
 * pinned. Interventions settle linked runs first; this covers every other path. */
export async function settleSessionMaintenanceInTransaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
  },
): Promise<SettleSessionMaintenanceResult> {
  const [session] = await db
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
  const maintenanceOperationId =
    session?.createdByContext[SITE_AUTH_MAINTENANCE_OPERATION_CONTEXT_KEY];
  const siteAuthConnectionId =
    session?.createdByContext[SITE_AUTH_MAINTENANCE_CONNECTION_CONTEXT_KEY];
  if (
    session?.createdByKind !== "service" ||
    session.createdBySubjectId !== "site-auth-maintenance" ||
    typeof maintenanceOperationId !== "string" ||
    typeof siteAuthConnectionId !== "string"
  ) {
    return { cancelledAuthRuns: 0, releasedClaim: false };
  }
  const settledAt = new Date();
  const cancelled = await db
    .update(schema.authRuns)
    .set({
      state: "cancelled",
      choices: [],
      externalAction: null,
      verifiedUrl: null,
      failureCode: null,
      version: sql`${schema.authRuns.version} + 1`,
      updatedAt: settledAt,
      settledAt,
    })
    .where(
      and(
        eq(schema.authRuns.workspaceId, input.workspaceId),
        eq(schema.authRuns.siteAuthConnectionId, siteAuthConnectionId),
        eq(schema.authRuns.maintenanceOperationId, maintenanceOperationId),
        sql`${schema.authRuns.settledAt} is null`,
      ),
    )
    .returning();
  for (const run of cancelled) {
    await projectSettledAuthRunHealth(db, {
      run,
      actorSubjectId: "site-auth-maintenance",
    });
  }
  const [orphanedClaim] = await db
    .select()
    .from(schema.siteAuthConnections)
    .where(
      and(
        eq(schema.siteAuthConnections.workspaceId, input.workspaceId),
        eq(schema.siteAuthConnections.id, siteAuthConnectionId),
        eq(schema.siteAuthConnections.maintenanceOperationId, maintenanceOperationId),
        eq(schema.siteAuthConnections.maintenanceSessionId, input.sessionId),
      ),
    )
    .for("update")
    .limit(1);
  let releasedClaim = false;
  if (orphanedClaim) {
    const intervalSeconds = orphanedClaim.healthPolicy.intervalSeconds;
    const retryAt =
      orphanedClaim.status === "active" &&
      orphanedClaim.healthPolicy.mode === "maintained" &&
      intervalSeconds !== null
        ? new Date(
            settledAt.getTime() +
              Math.min(intervalSeconds * 1_000, MAX_SITE_AUTH_MAINTENANCE_RETRY_MS),
          )
        : null;
    const [released] = await db
      .update(schema.siteAuthConnections)
      .set({
        maintenanceOperationId: null,
        maintenanceAction: null,
        maintenanceDueAt: null,
        maintenanceClaimedAt: null,
        maintenanceSessionId: null,
        maintenanceStartedAt: null,
        nextCheckAt: retryAt,
        version: sql`${schema.siteAuthConnections.version} + 1`,
        updatedBySubjectId: "site-auth-maintenance",
        updatedAt: settledAt,
      })
      .where(
        and(
          eq(schema.siteAuthConnections.workspaceId, input.workspaceId),
          eq(schema.siteAuthConnections.id, orphanedClaim.id),
          eq(schema.siteAuthConnections.maintenanceOperationId, maintenanceOperationId),
        ),
      )
      .returning({ id: schema.siteAuthConnections.id });
    releasedClaim = released !== undefined;
  }
  if (cancelled.length > 0 || releasedClaim) {
    await advanceWorkspaceInteractionRevision(db, input.accountId, input.workspaceId);
  }
  return { cancelledAuthRuns: cancelled.length, releasedClaim };
}
