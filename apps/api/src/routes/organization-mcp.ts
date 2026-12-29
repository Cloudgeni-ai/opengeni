import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { canonicalPublicOrigin } from "@opengeni/config";
import { normalizeOrganizationAccessPolicy } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  type AppDependencies,
  accountScopedApiKeyWorkspaceAuthority,
  createGitHubSkillSourceClient,
  fundedBillingOrigin,
  readSkillRepository,
  requireAccessContext,
  stampRequestBillingOrigin,
  verifiedDelegatedHumanAuthorizationForRequest,
} from "@opengeni/core";
import {
  type OrganizationMcpConnectionSettings,
  admitMcpConnectionRateLimit,
  getOrganizationMcpConnectionSettings,
  updateOrganizationMcpConnectionSettings,
} from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import { McpPayloadTooLargeError, boundedMcpRequest } from "@opengeni/runtime/mcp-network";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ActionAuditProvenance } from "../http/disconnect-audit-actor";
import { mcpOAuthAuthenticateHeader, resolveOrganizationMcpOAuthAccess } from "../mcp-oauth";
import { ORGANIZATION_MCP_PATH } from "../http/oauth-paths";
import { createSharedConnectionRateLimiter } from "../mcp/connection-rate-limit";
import { handleMcpRequestWithClientAbort } from "../mcp/request-abort";
import { createApiMcpTransport } from "../mcp/transport";
import { requireCallingWorkspaceContentExchange } from "../mcp/workspace-content-flow";
import { type OrganizationMcpCaller } from "../organization-mcp/caller";
import { buildOrganizationMcpServer } from "../organization-mcp";

export function registerOrganizationMcpRoute(
  deps: AppDependencies,
  app: Hono,
  routeDeps: ApiRouteDeps,
  observability: Observability,
): void {
  // Per connection: calls in general, and new delegated chats. Counted in
  // Postgres so every API process shares one budget per connection.
  const sharedMcpLimiter = (budget: string, capacity: number, refillPerSecond: number) =>
    createSharedConnectionRateLimiter({
      capacity,
      refillPerSecond,
      admitShared: (input) => admitMcpConnectionRateLimit(routeDeps.db, { ...input, budget }),
      onFallback: (error) =>
        observability.warn("MCP rate limit fell back to this process", {
          budget,
          error: error instanceof Error ? error.message : String(error),
        }),
    });

  const organizationMcpCallLimiter = sharedMcpLimiter("call", 120, 2);

  const organizationMcpDelegateLimiter = sharedMcpLimiter("delegate", 20, 1 / 30);

  // skills_sync from a repository reads public GitHub, like a Skill import.
  const skillRepositoryReader = createGitHubSkillSourceClient(routeDeps.settings);

  // The organization MCP server: every public action, as a person who signed
  // in (capped by their connection's access setting) or as an organization
  // API key. Each action runs the real route in this process.
  app.all(ORGANIZATION_MCP_PATH, async (c) => {
    let boundedRequest: Request;
    try {
      boundedRequest = await boundedMcpRequest(c.req.raw);
    } catch (error) {
      if (error instanceof McpPayloadTooLargeError) {
        throw new HTTPException(413, { message: "MCP request body exceeds the safety limit" });
      }
      throw error;
    }
    const challenge = () => {
      if (deps.settings.mcpOauthEnabled) {
        c.header("www-authenticate", mcpOAuthAuthenticateHeader(routeDeps, ORGANIZATION_MCP_PATH));
      }
    };
    let caller: OrganizationMcpCaller;
    let auditProvenance: ActionAuditProvenance | undefined;
    let organizationKeyAccountId: string | null = null;
    let connectionSettings:
      | {
          id: string;
          accountId: string;
          subjectId: string;
          settings: OrganizationMcpConnectionSettings;
        }
      | undefined;
    // Who the per-connection rate limit counts: the connection, the person's
    // key, or the organization key.
    let rateKey: string;
    try {
      const connection = await resolveOrganizationMcpOAuthAccess(routeDeps, c.req.raw);
      const personalKey = connection
        ? null
        : verifiedDelegatedHumanAuthorizationForRequest(c.req.raw);
      if (connection) {
        caller = {
          kind: "person",
          accountId: connection.accountId,
          subjectId: connection.subjectId,
          access: connection.organizationAccess,
        };
        // A connected agent (signed in with the person's Opengeni login).
        auditProvenance = {
          source: "agent",
          principalKind: "organization_mcp_connection",
          via: "organization_mcp",
          organizationMcpConnectionId: connection.refreshFamilyId,
        };
        connectionSettings = {
          id: connection.refreshFamilyId,
          accountId: connection.accountId,
          subjectId: connection.subjectId,
          settings: await getOrganizationMcpConnectionSettings(routeDeps.db, {
            accountId: connection.accountId,
            connectionId: connection.refreshFamilyId,
            subjectId: connection.subjectId,
          }),
        };
        rateKey = `connection:${connection.refreshFamilyId}`;
      } else if (personalKey) {
        // A personal API key: the person who created it, with its access.
        // Each action rechecks their live access, exactly as for sign-in.
        await requireAccessContext(c, routeDeps);
        caller = {
          kind: "person",
          accountId: personalKey.organizationId,
          subjectId: personalKey.subjectId,
          access: normalizeOrganizationAccessPolicy({
            preset: "custom",
            permissions: [...personalKey.permissions],
            workspaceScope: personalKey.workspaceScope,
          }),
        };
        auditProvenance = {
          source: "api",
          principalKind: "personal_api_key",
          via: "organization_mcp",
        };
        rateKey = `person:${personalKey.organizationId}:${personalKey.subjectId}`;
      } else {
        const context = await requireAccessContext(c, routeDeps);
        const authorization = c.req.header("authorization");
        organizationKeyAccountId =
          accountScopedApiKeyWorkspaceAuthority(context)?.accountId ?? null;
        if (!organizationKeyAccountId || !authorization) {
          throw new HTTPException(403, {
            message:
              "Connect with Opengeni sign-in, a personal API key or an organization API key.",
          });
        }
        caller = {
          kind: "key",
          authorization,
          accessKey: c.req.header("x-opengeni-access-key") ?? null,
        };
        rateKey = `key:${organizationKeyAccountId}:${context.subjectId}`;
      }
    } catch (error) {
      if (error instanceof HTTPException && error.status === 401) challenge();
      throw error;
    }
    // The organization whose account context holds the shared bucket.
    const rateAccountId = caller.kind === "person" ? caller.accountId : organizationKeyAccountId!;
    // This reaches every workspace of the organization: EU-only content stays
    // in EU-only workspaces when another Opengeni workspace calls.
    await requireCallingWorkspaceContentExchange(routeDeps.db, c.req.raw, {
      accountId: caller.kind === "person" ? caller.accountId : organizationKeyAccountId!,
    });
    // Stateless JSON-response transport: there is no server-to-client stream.
    // Answering GET with an empty 200 made clients (Claude) reconnect every
    // second; refuse it after authorization, as the workspace endpoint does.
    if (c.req.method === "GET") {
      const version = c.req.header("mcp-protocol-version");
      if (version && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
        return c.json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "Unsupported protocol version." },
          },
          400,
        );
      }
      return c.json(
        { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed." } },
        405,
        { allow: "POST" },
      );
    }
    const transport = createApiMcpTransport({ enableJsonResponse: true });
    const mcp = buildOrganizationMcpServer({
      caller,
      ...(auditProvenance ? { auditProvenance } : {}),
      origin: new URL(c.req.url).origin,
      publicOrigin: canonicalPublicOrigin(deps.settings.publicBaseUrl),
      // Sign-in, personal and organization keys over MCP are API use.
      // A coding agent on someone's computer (a connection or a personal key)
      // reads app data as a viewer unless its connection may manage it, and
      // reaches only members-only apps.
      ...(caller.kind === "person"
        ? {
            outsideAgent: {
              appData: connectionSettings?.settings.appDataAccess ?? "viewer",
              // Its writes are recorded as this connected agent, not as the person.
              ...(connectionSettings ? { connectionId: connectionSettings.id } : {}),
            },
          }
        : {}),
      ...(connectionSettings
        ? {
            connection: {
              id: connectionSettings.id,
              settings: connectionSettings.settings,
              setDefaultWorkspace: async (workspaceId: string) => {
                await updateOrganizationMcpConnectionSettings(routeDeps.db, {
                  accountId: connectionSettings!.accountId,
                  connectionId: connectionSettings!.id,
                  subjectId: connectionSettings!.subjectId,
                  defaultWorkspaceId: workspaceId,
                });
              },
            },
          }
        : {}),
      readSkillRepository: async (url) => await readSkillRepository(url, skillRepositoryReader),
      admit: async (toolName) => {
        const bucket = { accountId: rateAccountId, key: rateKey };
        const call = await organizationMcpCallLimiter.admit(bucket);
        if (call > 0 || toolName !== "delegate") return call;
        return await organizationMcpDelegateLimiter.admit(bucket);
      },
      dispatch: async (request) => {
        stampRequestBillingOrigin(
          request,
          fundedBillingOrigin(
            caller.kind === "person" ? caller.accountId : organizationKeyAccountId,
            "api",
          ),
        );
        return await app.fetch(request, c.env);
      },
      signal: c.req.raw.signal,
    });
    try {
      await mcp.connect(transport);
      return await handleMcpRequestWithClientAbort(transport, boundedRequest, c.req.raw.signal);
    } finally {
      await mcp.close().catch(() => undefined);
    }
  });
}
