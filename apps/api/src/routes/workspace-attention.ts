import { WorkspaceAttentionCounts } from "@opengeni/contracts";
import { PERSONAL_INTEGRATION_SETUP_PERMISSION } from "@opengeni/contracts/personal-integration-setup";
import {
  hasPermission,
  INTEGRATION_BACKEND_PROJECTION_KEY,
  nangoBackendsFor,
  projectConnectionsForBackends,
  requireAccessGrant,
  scheduledTaskAttentionScope,
  type ApiRouteDeps,
} from "@opengeni/core";
import { countScheduledTasksNeedingAttention, listConnectionsMetadata } from "@opengeni/db";
import type { Hono } from "hono";

/** A connection whose sign-in stopped working: someone must sign in again. */
const SIGNED_OUT = new Set(["needs_reauth", "error"]);

export function registerWorkspaceAttentionRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db, settings } = deps;

  // How many things need the reading person, for counts beside settings and
  // management pages. Each count covers only what this person may fix, so a
  // permission they lack reads as zero rather than refusing the whole read.
  app.get("/v1/workspaces/:workspaceId/attention-counts", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId);
    const may = (permission: Parameters<typeof hasPermission>[1]) =>
      hasPermission(grant.permissions, permission, grant.permissionMode);
    const own = may(PERSONAL_INTEGRATION_SETUP_PERMISSION);
    const shared = may("connections:write");
    const scope = may("scheduled_tasks:run") ? scheduledTaskAttentionScope(grant) : null;

    // Connections as the connections page reads them (the same rows and backend projection).
    const connections =
      own || shared
        ? projectConnectionsForBackends(
            await listConnectionsMetadata(db, workspaceId, grant.subjectId),
            await nangoBackendsFor(db, settings),
          ).filter(
            (connection) =>
              SIGNED_OUT.has(connection.status) &&
              // Already replaced by a Nango connection of the same owner.
              connection.metadata[INTEGRATION_BACKEND_PROJECTION_KEY] !== "superseded" &&
              (connection.subjectId === null
                ? shared
                : own && connection.subjectId === grant.subjectId),
          ).length
        : 0;
    const automations = scope
      ? await countScheduledTasksNeedingAttention(db, workspaceId, scope)
      : 0;
    return c.json(WorkspaceAttentionCounts.parse({ connections, automations }));
  });
}
