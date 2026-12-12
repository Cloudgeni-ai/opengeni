import { WorkspaceAttentionCounts } from "@opengeni/contracts";
import { PERSONAL_INTEGRATION_SETUP_PERMISSION } from "@opengeni/contracts/personal-integration-setup";
import {
  hasPermission,
  listConnectionsNeedingReconnect,
  nangoBackendsFor,
  requireAccessGrant,
  scheduledTaskAttentionScope,
  type ApiRouteDeps,
} from "@opengeni/core";
import { countScheduledTasksNeedingAttention } from "@opengeni/db";
import type { Hono } from "hono";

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

    const [needingReconnect, automations] = await Promise.all([
      // The same list as the in-app "needs reconnecting" notice: the person's
      // own accounts wherever they were added, and the workspace's shared ones.
      own || shared
        ? (async () =>
            await listConnectionsNeedingReconnect(db, {
              accountId: grant.accountId,
              workspaceId,
              subjectId: own ? grant.subjectId : null,
              integrationBackends: await nangoBackendsFor(db, settings),
            }))()
        : [],
      scope ? countScheduledTasksNeedingAttention(db, workspaceId, scope) : 0,
    ]);
    const connections = needingReconnect.filter((connection) =>
      connection.ownership === "workspace" ? shared : own,
    ).length;
    return c.json(WorkspaceAttentionCounts.parse({ connections, automations }));
  });
}
