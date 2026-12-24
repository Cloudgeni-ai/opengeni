import { ApiHttpError } from "../http/api-error";
import {
  CapabilityCatalogResponse,
  ChangeConnectorAddressRequest,
  ChangeConnectorAddressResponse,
  CreateCapabilityCatalogItemRequest,
  DiscoverMcpCapabilitiesResponse,
  EnableCapabilityRequest,
  RemoveCapabilityInstallationResponse,
  ConnectorToolPermissionsResponse,
  UpdateConnectorToolPermissionsRequest,
  SessionMcpToolPermissionsQuery,
  SessionMcpToolPermissionsResponse,
  UpdateSessionMcpToolPermissionsRequest,
} from "@opengeni/contracts";
import { PERSONAL_INTEGRATION_SETUP_PERMISSION } from "@opengeni/contracts/personal-integration-setup";
import type { Hono } from "hono";
import {
  canRemoveIntegration,
  ConnectorConnectionRequiredError,
  hasIntegrationAdminPermission,
  hasIntegrationSetupPermission,
  hasPermission,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireIntegrationSetupAuthorization,
  getConnectorToolPermissions,
  updateConnectorToolPermissions,
  getSessionMcpToolPermissions,
  updateSessionMcpToolPermissions,
  MissingPermissionRefusal,
} from "@opengeni/core";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  buildCapabilityCatalog,
  changeWorkspaceConnectorAddress,
  createCatalogItem,
  customMcpServerRemovability,
  deleteCustomMcpServer,
  disableCapability,
  discoverMcpRegistryCapabilities,
  enableCapability,
  officialMcpRegistryUrl,
  removeCustomMcpServer,
} from "@opengeni/core";
import { IntegrationChangeRequiresAdminError } from "@opengeni/db";
import { isPersonalConnectionOwnerPrincipal } from "../connection-ownership";
import { boundedLimit } from "../http/common";
import { z } from "zod";
import {
  discoverablePluginsFor,
  installedPluginKeys,
} from "../integrations/marketplace-plugin-catalog";
import { inspectMcpAuthentication } from "../integrations/oauth-client/discovery";
import { parseRequestJson, parseRequestQuery } from "../http/request-body";
import { withOrganizationIntegrationPolicyFence } from "@opengeni/db/organization-integration-policy";

export function registerCapabilityRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db, settings } = deps;
  app.get("/v1/workspaces/:workspaceId/capabilities/discovery/plugins", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const query = (c.req.query("query") ?? "").trim().toLowerCase();
    const provider = c.req.query("provider");
    const id = c.req.query("id");
    const { offset } = parseRequestQuery(
      z.object({ offset: z.coerce.number().int().min(0).max(10000).default(0) }),
      { offset: c.req.query("offset") },
    );
    // Without public Skill sources, a plugin that imports Skills is left out
    // unless already installed here: its install would be refused.
    const plugins = await discoverablePluginsFor(settings, () =>
      installedPluginKeys(db, workspaceId),
    );
    const matches = plugins.filter(
      (item) =>
        (!id || item.id === id) &&
        (!provider || item.provider === provider) &&
        query
          .split(/\s+/)
          .every((term) =>
            [
              item.displayName,
              item.name,
              item.description,
              item.category,
              item.author?.name,
              ...item.keywords,
              ...(item.components ?? []),
            ]
              .join(" ")
              .toLowerCase()
              .includes(term),
          ),
    );
    const end = offset + 40;
    return c.json({
      items: matches.slice(offset, end),
      total: matches.length,
      nextOffset: end < matches.length ? end : null,
    });
  });
  app.post("/v1/workspaces/:workspaceId/capabilities/discovery/mcp-auth", async (c) => {
    await requireAccessGrant(c, deps, c.req.param("workspaceId"), "workspace:read");
    const { url } = await parseRequestJson(c, z.object({ url: z.string().url().max(2048) }));
    return c.json(await inspectMcpAuthentication(url, settings));
  });

  app.get("/v1/workspaces/:workspaceId/capabilities", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    // Lets clients offer member setup only when the organization allows it.
    // The routes enforce it either way, so a failed read just omits it.
    const memberIntegrationSetup = await withOrganizationIntegrationPolicyFence(
      db,
      { accountId: grant.accountId, workspaceId },
      async (_tx, policy) => policy.personalIntegrationSetup,
    ).catch(() => undefined);
    const catalog = await buildCapabilityCatalog({
      db,
      workspaceId,
      settings,
      subjectId: grant.subjectId,
      accountId: grant.accountId,
    });
    const canRemove = await customMcpServerRemovability({
      db,
      workspaceId,
      items: catalog.items,
      admin: hasIntegrationAdminPermission(grant),
      canRemove: (installerSubjectId) => canRemoveIntegration(grant, installerSubjectId),
    });
    return c.json(
      CapabilityCatalogResponse.parse({
        ...catalog,
        items: catalog.items.map((item) => ({ ...item, canRemove: canRemove(item) })),
        ...(memberIntegrationSetup ? { memberIntegrationSetup } : {}),
      }),
    );
  });

  app.post("/v1/workspaces/:workspaceId/capabilities", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const { grant } = await requireIntegrationSetupAuthorization(c, deps, workspaceId);
    const payload = await parseRequestJson(c, CreateCapabilityCatalogItemRequest);
    return c.json(
      await createCatalogItem({
        db,
        accountId: grant.accountId,
        workspaceId,
        payload,
        // Members add new servers; only admins change existing ones.
        ...(hasIntegrationAdminPermission(grant) ? {} : { memberCreate: { settings } }),
      }),
      201,
    );
  });

  app.get("/v1/workspaces/:workspaceId/capabilities/discovery/mcp-registry", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const query = c.req.query("query");
    // With registry search turned off for the deployment this answers an empty
    // list, the same shape as a search that matched nothing, so a client needs
    // no special case and the registry is never contacted.
    const options: { query?: string; limit?: number; enabled: boolean } = {
      limit: boundedLimit(c.req.query("limit")),
      enabled: settings.mcpRegistryDiscoveryEnabled,
    };
    if (query) {
      options.query = query;
    }
    const items = await discoverMcpRegistryCapabilities(options);
    return c.json(
      DiscoverMcpCapabilitiesResponse.parse({
        items,
        source: "official_mcp_registry",
        sourceUrl: officialMcpRegistryUrl,
      }),
    );
  });

  app.get("/v1/workspaces/:workspaceId/capabilities/:capabilityId/tool-permissions", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId, "workspace:read");
    return c.json(
      ConnectorToolPermissionsResponse.parse(
        await getConnectorToolPermissions({
          db,
          settings,
          workspaceId,
          grant: access.grant,
          capabilityId: decodeURIComponent(c.req.param("capabilityId")),
          personalOwnerVerified: isPersonalConnectionOwnerPrincipal(access),
          ...(c.req.query("connectionId") ? { connectionId: c.req.query("connectionId")! } : {}),
          ...(c.req.query("instanceKey") ? { instanceKey: c.req.query("instanceKey")! } : {}),
        }).catch(rethrowConnectorPermissionError),
      ),
    );
  });

  app.patch(
    "/v1/workspaces/:workspaceId/capabilities/:capabilityId/tool-permissions",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const access = await requireAccessGrantAuthorization(
        c,
        deps,
        workspaceId,
        "capabilities:manage",
      );
      const payload = UpdateConnectorToolPermissionsRequest.safeParse(await c.req.json());
      if (!payload.success) return c.json({ error: "Invalid connector permission target" }, 400);
      await updateConnectorToolPermissions({
        db,
        settings,
        workspaceId,
        grant: access.grant,
        capabilityId: decodeURIComponent(c.req.param("capabilityId")),
        personalOwnerVerified: isPersonalConnectionOwnerPrincipal(access),
        payload: payload.data,
      }).catch(rethrowConnectorPermissionError);
      return c.json({ saved: true });
    },
  );

  // Host-attached session MCP servers: the host names the server id and exact
  // URL it attaches; rules apply to that server in every workspace session.
  app.get("/v1/workspaces/:workspaceId/session-mcp-tool-permissions", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId, "workspace:read");
    const query = SessionMcpToolPermissionsQuery.safeParse({
      serverId: c.req.query("serverId"),
      url: c.req.query("url"),
    });
    if (!query.success) return c.json({ error: "Invalid session MCP server" }, 400);
    return c.json(
      SessionMcpToolPermissionsResponse.parse(
        await getSessionMcpToolPermissions({
          db,
          workspaceId,
          grant: access.grant,
          query: query.data,
        }),
      ),
    );
  });

  app.patch("/v1/workspaces/:workspaceId/session-mcp-tool-permissions", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "capabilities:manage",
    );
    const payload = UpdateSessionMcpToolPermissionsRequest.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!payload.success) return c.json({ error: "Invalid session MCP permission target" }, 400);
    await updateSessionMcpToolPermissions({
      db,
      workspaceId,
      grant: access.grant,
      payload: payload.data,
    });
    return c.json({ saved: true });
  });

  app.post("/v1/workspaces/:workspaceId/capabilities/:capabilityId/enable", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId);
    // Integration admins enable or change anything. Members turn on any
    // integration that is not on yet. The personal setup permission turns a
    // reviewed OAuth integration on for personal accounts. Both are create-only.
    const memberSetup =
      !hasIntegrationAdminPermission(grant) && hasIntegrationSetupPermission(grant);
    const personalSetup = !hasIntegrationSetupPermission(grant);
    if (
      personalSetup &&
      !hasPermission(grant.permissions, PERSONAL_INTEGRATION_SETUP_PERMISSION, grant.permissionMode)
    )
      throw new MissingPermissionRefusal("connections:write");
    const payload = await parseRequestJson(c, EnableCapabilityRequest);
    const installation = await enableCapability({
      db,
      grant,
      ...(personalSetup ? { personalSetup: true } : {}),
      ...(memberSetup ? { memberSetup: true } : {}),
      accountId: grant.accountId,
      workspaceId,
      settings,
      capabilityId: decodeURIComponent(c.req.param("capabilityId")),
      payload,
      mcpServerLogoStorage: deps.objectStorage,
    });
    return c.json(installation, 201);
  });

  app.post("/v1/workspaces/:workspaceId/capabilities/:capabilityId/disable", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "capabilities:manage");
    const installation = await disableCapability({
      db,
      accountId: grant.accountId,
      workspaceId,
      settings,
      capabilityId: decodeURIComponent(c.req.param("capabilityId")),
    });
    return c.json(installation);
  });

  // Remove a custom MCP server added in this workspace. Integration admins
  // remove any; a member removes one they turned on, while it is on.
  app.delete("/v1/workspaces/:workspaceId/capabilities/:capabilityId/installation", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const { grant } = await requireIntegrationSetupAuthorization(c, deps, workspaceId);
    try {
      const removed = await removeCustomMcpServer({
        db,
        accountId: grant.accountId,
        workspaceId,
        settings,
        capabilityId: decodeURIComponent(c.req.param("capabilityId")),
        subjectId: grant.subjectId,
        ...(hasIntegrationAdminPermission(grant) ? {} : { memberRemoval: true }),
      });
      return c.json(RemoveCapabilityInstallationResponse.parse({ removed }));
    } catch (error) {
      if (error instanceof IntegrationChangeRequiresAdminError)
        throw new MissingPermissionRefusal("capabilities:manage", { message: error.message });
      throw error;
    }
  });

  // Move a custom MCP server added in this workspace to another address in
  // place: the same connector, tools and tool choices. Integration admins only.
  app.post("/v1/workspaces/:workspaceId/capabilities/:capabilityId/address", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const { grant } = await requireIntegrationSetupAuthorization(c, deps, workspaceId);
    if (!hasIntegrationAdminPermission(grant))
      throw new MissingPermissionRefusal("capabilities:manage", {
        message: "Only an admin can change a server's address",
      });
    const payload = await parseRequestJson(c, ChangeConnectorAddressRequest);
    return c.json(
      ChangeConnectorAddressResponse.parse(
        await changeWorkspaceConnectorAddress({
          db,
          accountId: grant.accountId,
          workspaceId,
          settings,
          capabilityId: decodeURIComponent(c.req.param("capabilityId")),
          subjectId: grant.subjectId,
          payload,
          inspectSignIn: inspectMcpAuthentication,
        }),
      ),
    );
  });

  // Delete a custom MCP server added in this workspace: its entry and its
  // installation, if any. How a server that never connected leaves.
  // Integration admins only.
  app.delete("/v1/workspaces/:workspaceId/capabilities/:capabilityId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const { grant } = await requireIntegrationSetupAuthorization(c, deps, workspaceId);
    if (!hasIntegrationAdminPermission(grant))
      throw new MissingPermissionRefusal("capabilities:manage", {
        message: "Only an admin can delete a server from this workspace",
      });
    await deleteCustomMcpServer({
      db,
      accountId: grant.accountId,
      workspaceId,
      settings,
      capabilityId: decodeURIComponent(c.req.param("capabilityId")),
    });
    return c.body(null, 204);
  });
}

function rethrowConnectorPermissionError(error: unknown): never {
  if (error instanceof ConnectorConnectionRequiredError) {
    throw new ApiHttpError(409, {
      code: "conflict",
      message: error.message,
      retryable: false,
      details: { code: "connector_connection_required" },
    });
  }
  throw error;
}
