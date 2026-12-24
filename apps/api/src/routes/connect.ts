import { parseConnectResultPageTextJson } from "@opengeni/config";
import { ConnectOperationRequest } from "@opengeni/contracts/connect";
import {
  type AccessGrantAuthorization,
  type ApiRouteDeps,
  MissingPermissionRefusal,
  WORKSPACE_SETTINGS_REFUSAL,
  connectSetupPermission,
  executeConnectOperation,
  hasIntegrationAdminPermission,
  hasPermission,
  requireAccessGrantAuthorization,
  requireConnectOwnerAuthority,
  workspaceSettingsAuthorized,
} from "@opengeni/core";
import { getConnectAttempt, listPendingConnectAttempts } from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { createHash } from "node:crypto";
import { parseRequestJson } from "../http/request-body";
import { CONNECT_FINISHED_PATH, connectFinishedPage } from "../integrations/connect-finished-page";
import {
  curatedConnectFinishPermissions,
  finishUnfinishedCuratedSetups,
} from "../integrations/curated-connect-finish";
import { assertAgentPreparedConnect, connectRequestActor } from "../prepared-mcp-actor";
import { registerAdvanceConnectAttemptRoute } from "./connect/advance-attempt";
import { type ConnectPermission, PERSONAL_OWNER_SETTINGS } from "./connect/authorization";
import { registerConnectAccountsRoute, registerConnectCatalogRoute } from "./connect/catalog";
import { registerCreateConnectAttemptRoute } from "./connect/create-attempt";
import { stableJson } from "@opengeni/contracts/values";

/**
 * Whether a Connect step's permission is held. A workspace-owned social
 * account (`workspace:admin`) is a workspace setting, which the owner of a
 * Personal workspace manages too (requireWorkspaceSettingsGrant).
 */
/**
 * Whether a Connect step's permission is held. `workspace:admin` is the
 * workspace settings decision ({@link workspaceSettingsAuthorized}), worked out
 * before the Connect transaction so it never queries while that holds locks.
 */
function connectPermissionHeld(
  authorization: AccessGrantAuthorization,
  settingsAuthorized: boolean,
  permission: ConnectPermission,
): boolean {
  return permission === "workspace:admin"
    ? settingsAuthorized
    : hasPermission(authorization.grant.permissions, permission);
}

const canReadAttempt = (
  permissions: Parameters<typeof hasPermission>[0],
  attempt: Parameters<typeof connectSetupPermission>[0],
) => {
  const providerId = attempt.providerId;
  return ["x", "reddit", "mcp-install"].includes(providerId)
    ? hasPermission(permissions, "workspace:read")
    : providerId === "github-app"
      ? hasPermission(permissions, "github:use") || hasPermission(permissions, "github:manage")
      : hasPermission(permissions, "connections:read") ||
        // One's own sign-in attempt is readable with the permission that started it.
        (connectSetupPermission(attempt) === "connections:personal" &&
          hasPermission(permissions, "connections:personal"));
};

function registerCancelConnectAttemptRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.post("/v1/workspaces/:workspaceId/connect/attempts/:attemptId/cancel", async (c) => {
    const input = await parseRequestJson(c, ConnectOperationRequest);
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const actor = await connectRequestActor(deps, authorization);
    const scope = actor.scope;
    const settingsAuthorized = await workspaceSettingsAuthorized(deps, authorization, workspaceId);
    return c.json(
      await executeConnectOperation({
        db: deps.db,
        scope,
        attemptId: c.req.param("attemptId"),
        expectedRevision: input.expectedRevision,
        operationId: input.idempotencyKey,
        inputDigest: createHash("sha256")
          .update(stableJson({ ...input, action: "cancel" }))
          .digest("hex"),
        purpose: "cancellation",
        beforeOperation: actor.beforeOperation,
        authorize: async (tx, attempt, origin) => {
          assertAgentPreparedConnect(actor, attempt);
          const permission =
            attempt.providerId === "mcp-install"
              ? "connections:write"
              : ["x", "reddit"].includes(attempt.providerId)
                ? attempt.ownership === "workspace"
                  ? "workspace:admin"
                  : "workspace:read"
                : attempt.providerId === "github-app"
                  ? "github:manage"
                  : attempt.providerId === "slack-bot"
                    ? "capabilities:manage"
                    : connectSetupPermission(attempt);
          if (!connectPermissionHeld(authorization, settingsAuthorized, permission))
            throw new MissingPermissionRefusal(
              permission,
              permission === "workspace:admin" ? { message: WORKSPACE_SETTINGS_REFUSAL } : {},
            );
          await requireConnectOwnerAuthority(
            tx,
            scope,
            permission,
            origin,
            permission === "workspace:admin" ? PERSONAL_OWNER_SETTINGS : {},
          );
        },
        execute: async () => ({
          commit: async (_tx, current) => ({
            ...current,
            revision: current.revision + 1,
            state: "cancelled",
            nextAction: { type: "none" },
          }),
        }),
      }),
    );
  });

  // Public and content-free: the sign-in popup's last page (finishInPopup).
  app.get(CONNECT_FINISHED_PATH, () =>
    connectFinishedPage(parseConnectResultPageTextJson(deps.settings.connectResultPageTextJson)),
  );
}

function registerConnectAttemptReadRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.get("/v1/workspaces/:workspaceId/connect/attempts", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const actor = await connectRequestActor(deps, authorization);
    const { grant } = actor;
    return c.json(
      (await listPendingConnectAttempts(deps.db, actor.scope)).filter(
        (attempt) =>
          canReadAttempt(grant.permissions, attempt) &&
          (!actor.preparedOnly || (attempt.providerId === "mcp-headers" && attempt.mcpSetup)),
      ),
    );
  });

  // Finishes the caller's built-in integration setups that saved an account
  // but never added its tools (the app was closed before the last step),
  // with exactly the caller's own rights. The app calls it when Capabilities
  // opens; it returns the setups it completed.
  app.post("/v1/workspaces/:workspaceId/connect/attempts/finish", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const actor = await connectRequestActor(deps, authorization);
    if (actor.preparedOnly) return c.json([]);
    const finishPermissions = curatedConnectFinishPermissions((permission) =>
      permission === "capabilities:manage"
        ? hasIntegrationAdminPermission(authorization.grant)
        : hasPermission(
            authorization.grant.permissions,
            permission,
            authorization.grant.permissionMode,
          ),
    );
    return c.json(await finishUnfinishedCuratedSetups(deps, actor.scope, finishPermissions));
  });

  app.get("/v1/workspaces/:workspaceId/connect/attempts/:attemptId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const actor = await connectRequestActor(deps, authorization);
    const { grant } = actor;
    const { attempt } = await getConnectAttempt(deps.db, actor.scope, c.req.param("attemptId"));
    assertAgentPreparedConnect(actor, attempt);
    if (!canReadAttempt(grant.permissions, attempt))
      throw new HTTPException(403, { message: "Connect read permission required" });
    return c.json(attempt);
  });
}

/** Shared durable setup entry. Provider completion is distinct from
 * subsequent preview/install; never report an OAuth token as a ready integration. */
export function registerConnectRoutes(app: Hono, deps: ApiRouteDeps): void {
  registerConnectCatalogRoute(app, deps);
  registerConnectAccountsRoute(app, deps);
  registerAdvanceConnectAttemptRoute(app, deps);
  registerCancelConnectAttemptRoutes(app, deps);
  registerCreateConnectAttemptRoute(app, deps);
  registerConnectAttemptReadRoutes(app, deps);
}
