import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { type AccessGrant, resolveWorkspaceAgentTasksEnabled } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  type AppDependencies,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  hasPermission,
  nangoBackendsFor,
  nangoReplacedSocialProviders,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requirePermission,
  requireSessionAuthorization,
  resolveWorkspaceCatalogSettings,
  sessionListsDecisionCards,
  stampRequestBillingOrigin,
  withSessionAuthorizationReadReuse,
} from "@opengeni/core";
import {
  ambientBillingOrigin,
  resolveSessionAccessAuthorities,
  sessionToolFacts,
} from "@opengeni/db";
import { McpPayloadTooLargeError, boundedMcpRequest } from "@opengeni/runtime/mcp-network";
import type { Hono, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  alongsideAuthorization,
  requireLiveAgentAttemptGrant,
  withAccessGrantSessionRlsContext,
  withAgentToolSurfaceContext,
} from "../access-grant-rls";
import { isCodemodeGrant } from "../codemode";
import { registeredHandlerRoutePath } from "../http/registered-route-label";
import { workspaceActorContextExempt } from "../http/request-guards";
import { serverDrainSignal } from "../http/server-drain";
import { mcpOAuthAuthenticateHeader, resolveMcpOAuthRouteAccess } from "../mcp-oauth";
import { isAgentSetupChat } from "../mcp/agent-setup-tools";
import { handleMcpRequestWithClientAbort } from "../mcp/request-abort";
import {
  buildOpenGeniMcpProtocolServer,
  buildOpenGeniMcpServer,
  isOpenGeniMcpProtocolOnlyMessage,
} from "../mcp/server";
import {
  mcpMessageNeedsSlackBotAvailability,
  resolveSlackBotToolAvailability,
} from "../mcp/slack-bot-tools";
import { createApiMcpTransport } from "../mcp/transport";
import { requireCallingWorkspaceContentExchange } from "../mcp/workspace-content-flow";
import { siteFrameGuard } from "../site-frame-guard";
import { buildWorkspaceToolGatewayMcpServer } from "../workspace-tool-gateway/call";
import { grantUsesAttemptScopedMcp } from "../workspace-tool-gateway/authorization";
import {
  prepareMcpOAuthWorkspaceToolGateway,
  prepareWorkspaceToolGateway,
  prepareWorkspaceToolGatewayForMcpRequest,
} from "../workspace-tool-gateway/prepare";

export async function resolveWorkspaceMcpRouteDeps(
  routeDeps: ApiRouteDeps,
  grant: AccessGrant,
): Promise<ApiRouteDeps> {
  const catalogSourceSettings = routeDeps.catalogSourceSettings ?? routeDeps.settings;
  const resolvedCatalog = await resolveWorkspaceCatalogSettings(
    routeDeps.db,
    catalogSourceSettings,
    {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
    },
  );
  return { ...routeDeps, catalogSourceSettings, settings: resolvedCatalog.settings };
}

export function registerWorkspaceMcpRoute(
  deps: AppDependencies,
  app: Hono,
  routeDeps: ApiRouteDeps,
): void {
  app.use(
    "/v1/workspaces/:workspaceId/*",
    nativeWorkspaceMiddleware(async (c, next) => {
      const workspaceId = c.req.param("workspaceId")!;
      if (workspaceRequestRequiresCodexAccountPrevalidation(c.req.raw)) {
        const grant = await requireAccessGrant(c, routeDeps, workspaceId);
        await validateCodexAccountTarget(c.req.raw);
        await withAccessGrantSessionRlsContext(routeDeps, grant, next);
        return;
      }
      if (workspaceActorContextExempt(c.req.method, new URL(c.req.url).pathname, c.req.path)) {
        await next();
        return;
      }
      // Match Hono's decoded routing path before first-use membership and RLS.
      const permission =
        c.req.method === "PUT" &&
        /^\/v1\/workspaces\/[^/]+\/artifact-catalog\/[^/]+\/[^/]+\/pin$/.test(c.req.path)
          ? "artifacts:publish"
          : undefined;
      const grant = await requireAccessGrant(c, routeDeps, workspaceId, permission);
      await withAccessGrantSessionRlsContext(routeDeps, grant, next);
    }),
  );

  // Requests a host forwarded from a Site frame: SITE_OPERATIONS only, only
  // the frame's own sessions, and the validated Site origin as provenance.
  app.use("/v1/workspaces/:workspaceId/*", nativeWorkspaceMiddleware(siteFrameGuard(routeDeps)));

  app.all("/v1/workspaces/:workspaceId/mcp", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    // This endpoint uses a fresh stateless JSON-response transport per POST;
    // there is no persistent server-to-client stream. Refuse GET only after
    // the existing OAuth/workspace/session authorization, before tool setup.
    const unsupportedGet = () => {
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
    };
    let boundedRequest: Request;
    try {
      boundedRequest = await boundedMcpRequest(c.req.raw);
    } catch (error) {
      if (error instanceof McpPayloadTooLargeError) {
        throw new HTTPException(413, {
          message: "MCP request body exceeds the safety limit",
        });
      }
      throw error;
    }
    let oauthAccess: Awaited<ReturnType<typeof resolveMcpOAuthRouteAccess>>;
    try {
      oauthAccess = await resolveMcpOAuthRouteAccess(routeDeps, c.req.raw, workspaceId);
    } catch (error) {
      if (error instanceof HTTPException && error.status === 401) {
        c.header(
          "www-authenticate",
          mcpOAuthAuthenticateHeader(routeDeps, new URL(c.req.url).pathname),
        );
      }
      throw error;
    }
    if (oauthAccess) {
      return await withAccessGrantSessionRlsContext(routeDeps, oauthAccess.grant, async () => {
        if (c.req.method === "GET") return unsupportedGet();
        const prepared = await prepareWorkspaceToolGatewayForMcpRequest(boundedRequest, (options) =>
          prepareMcpOAuthWorkspaceToolGateway(
            routeDeps,
            oauthAccess.grant,
            oauthAccess.allowedToolIdentities,
            options,
          ),
        );
        const transport = createApiMcpTransport({
          enableJsonResponse: true,
        });
        const mcp = buildWorkspaceToolGatewayMcpServer(
          prepared,
          oauthAccess.grant,
          routeDeps.observability,
        );
        try {
          await mcp.connect(transport);
          return await handleMcpRequestWithClientAbort(transport, boundedRequest, c.req.raw.signal);
        } finally {
          await Promise.allSettled([mcp.close(), prepared.close()]);
        }
      });
    }
    let authorization: Awaited<ReturnType<typeof requireMcpAccessGrantAuthorization>>;
    try {
      authorization = await requireMcpAccessGrantAuthorization(c, routeDeps, workspaceId);
    } catch (error) {
      if (deps.settings.mcpOauthEnabled && error instanceof HTTPException && error.status === 401) {
        c.header(
          "www-authenticate",
          mcpOAuthAuthenticateHeader(routeDeps, new URL(c.req.url).pathname),
        );
      }
      throw error;
    }
    const grant = authorization.grant;
    // Another Opengeni workspace calling: EU-only content stays in EU-only
    // workspaces.
    await requireCallingWorkspaceContentExchange(routeDeps.db, c.req.raw, {
      workspaceId: grant.workspaceId,
    });
    // MCP handshakes (initialize, ping, notifications) read and disclose
    // nothing scoped. A session-bound agent attempt still proves it is the
    // live attempt, but skips the catalog and admin reads
    // that building the tool surface costs on every tools/* POST.
    if (
      c.req.method === "POST" &&
      grant.principalKind === "agent_attempt" &&
      typeof grant.metadata?.sessionId === "string" &&
      (await isProtocolOnlyMcpRequest(boundedRequest))
    ) {
      await requireLiveAgentAttemptGrant(routeDeps, grant);
      const transport = createApiMcpTransport({
        enableJsonResponse: true,
      });
      const mcp = buildOpenGeniMcpProtocolServer(grant);
      try {
        await mcp.connect(transport);
        return await handleMcpRequestWithClientAbort(transport, boundedRequest, c.req.raw.signal);
      } finally {
        await mcp.close().catch(() => undefined);
      }
    }
    // Admin actions dispatch back into this API as a person. Capture the
    // context now, before this request takes on the agent's database and
    // billing scope, so none of it carries into those actions.
    const outsideAgentContext = AsyncLocalStorage.snapshot();
    // The agent-attempt context, this route check, and a tool's own entry check
    // re-read the same caller session and attempt; share those reads.
    return await withSessionAuthorizationReadReuse((reads) =>
      withAgentToolSurfaceContext(routeDeps, grant, async (limitToTurnPerson) => {
        const boundSessionId = grant.metadata?.sessionId;
        const authorizeBoundSession = async () => {
          if (typeof boundSessionId !== "string") return;
          try {
            await requireSessionAuthorization(routeDeps, grant, {
              sessionId: boundSessionId,
              operation: "session.first_party_mcp.call",
              surface: "first_party_mcp",
            });
          } catch (error) {
            if (error instanceof SessionAuthorizationDeniedError) {
              throw new HTTPException(404, { message: "session not found" });
            }
            if (error instanceof SessionAuthorizationUnavailableError) {
              throw new HTTPException(503, {
                message: "session authorization is unavailable",
              });
            }
            throw error;
          }
        };
        const transport = createApiMcpTransport({
          enableJsonResponse: true,
        });
        if (c.req.method === "GET" || !grantUsesAttemptScopedMcp(grant)) {
          await authorizeBoundSession();
          if (c.req.method === "GET") return unsupportedGet();
          reads.handOffToToolDispatch();
          const prepared = await prepareWorkspaceToolGatewayForMcpRequest(
            boundedRequest,
            (options) => prepareWorkspaceToolGateway(routeDeps, authorization, options),
          );
          const mcp = buildWorkspaceToolGatewayMcpServer(prepared, grant, routeDeps.observability);
          try {
            await mcp.connect(transport);
            return await handleMcpRequestWithClientAbort(
              transport,
              boundedRequest,
              c.req.raw.signal,
            );
          } finally {
            await Promise.allSettled([mcp.close(), prepared.close()]);
          }
        }
        // Only the current model catalog and the app-action facts shape this
        // surface. Legacy Memory settings/selectors no longer register tools;
        // Knowledge resolves its own scope at execution. Keep the bound-session
        // check alongside these reads and before anything reaches the response.
        const sessionScope =
          typeof boundSessionId === "string"
            ? { accountId: grant.accountId, workspaceId, sessionId: boundSessionId }
            : null;
        const [, [mcpDeps, sessionFacts, fullAccess, slackBotAvailable]] =
          await alongsideAuthorization(authorizeBoundSession(), () =>
            Promise.all([
              resolveWorkspaceMcpRouteDeps(routeDeps, grant),
              // Fixed for the session's life, read together: a person started
              // it themselves, and its guided setup (a ready-made agent's setup
              // chat lists its plan tool).
              sessionScope ? sessionToolFacts(routeDeps.db, sessionScope) : null,
              // Live, as before: full access lists the tools whatever the
              // selection, everywhere or in this workspace.
              sessionScope
                ? resolveSessionAccessAuthorities(routeDeps.db, sessionScope).then((given) =>
                    given.everywhere ? "everywhere" : given.workspace ? "workspace" : null,
                  )
                : null,
              // Live: the bot tools are listed only while a bot is available.
              // Read only for a tool listing or a bot tool call.
              mcpRequestNeedsSlackBotAvailability(boundedRequest).then((needed) =>
                needed ? resolveSlackBotToolAvailability(routeDeps.db, grant) : undefined,
              ),
            ]),
          );
        const startedByPerson = sessionFacts?.startedByPerson ?? false;
        const setupChat = isAgentSetupChat(sessionFacts);
        reads.handOffToToolDispatch();
        const mcp = buildOpenGeniMcpServer(mcpDeps, grant, {
          requestOrigin: new URL(c.req.url).origin,
          drain: serverDrainSignal(c),
          slackBotAvailable,
          setupChat,
          agentTasks:
            sessionFacts?.rootSessionId != null &&
            resolveWorkspaceAgentTasksEnabled(
              sessionFacts.workspaceSettings,
              sessionFacts.rootSessionId,
            ),
          decisionCards: sessionFacts !== null && sessionListsDecisionCards(sessionFacts),
          organizationAuthority: authorization,
          nangoReplacedSocialProviders: nangoReplacedSocialProviders(
            await nangoBackendsFor(routeDeps.db, routeDeps.settings),
          ),
          appActions: sessionScope
            ? {
                access: {
                  origin: new URL(c.req.url).origin,
                  dispatch: (request: Request) => {
                    // The agent acts as its person but keeps its chat's origin.
                    const billingOrigin = ambientBillingOrigin();
                    if (billingOrigin) stampRequestBillingOrigin(request, billingOrigin);
                    return outsideAgentContext(async () => await app.fetch(request, c.env));
                  },
                  signal: c.req.raw.signal,
                },
                startedByPerson,
                fullAccess: fullAccess !== null,
                inWorkspaceOnly: fullAccess === "workspace",
              }
            : null,
        });
        // The tools are listed as the model has always seen them; what a call
        // may do follows the person this turn works for, as of now.
        limitToTurnPerson();
        // Bind tool handlers' `extra.signal` to the HTTP client's connection: a
        // worker that drops the call (Steer/Pause) aborts a blocking tool here.
        // Each POST builds a fresh server; close it once the JSON response is
        // ready, like the gateway paths above, so it can't outlive the request.
        try {
          await mcp.connect(transport);
          return await handleMcpRequestWithClientAbort(transport, boundedRequest, c.req.raw.signal);
        } finally {
          await mcp.close().catch(() => undefined);
        }
      }),
    );
  });
}

/** All native-workspace middleware shares one namespace boundary, not route exemption lists. */
function nativeWorkspaceMiddleware(middleware: MiddlewareHandler): MiddlewareHandler {
  return async (c, next) => {
    // Hono's wildcard also captures the external namespace. Only an actual
    // registered external handler may resolve that organization-local identity.
    // Unknown paths/methods must not fall through to a native workspace handler.
    const route = registeredHandlerRoutePath(c);
    if (route && /^\/v1\/workspaces\/external(?:\/|$)/.test(route)) {
      await next();
      return;
    }
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        c.req.param("workspaceId") ?? "",
      )
    ) {
      throw new HTTPException(404, { message: "workspace not found" });
    }
    return await middleware(c, next);
  };
}

function workspaceRequestRequiresCodexAccountPrevalidation(request: Request): boolean {
  return (
    request.method === "POST" &&
    /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/codex-account$/.test(new URL(request.url).pathname)
  );
}

async function validateCodexAccountTarget(request: Request): Promise<void> {
  const body = (await request
    .clone()
    .json()
    .catch(() => null)) as { target?: unknown } | null;
  if (typeof body?.target !== "string" || body.target.length === 0) {
    throw new HTTPException(400, {
      message: 'target is required ("auto" or an account id)',
    });
  }
}

/** Whether a POST carries only MCP protocol messages that touch no tool. */
async function isProtocolOnlyMcpRequest(request: Request): Promise<boolean> {
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    // The transport answers malformed bodies itself, on the full path.
    return false;
  }
  const messages = Array.isArray(body) ? body : [body];
  return messages.length > 0 && messages.every(isOpenGeniMcpProtocolOnlyMessage);
}

async function mcpRequestNeedsSlackBotAvailability(request: Request): Promise<boolean> {
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    // The transport answers malformed bodies itself; nothing is listed.
    return false;
  }
  return (Array.isArray(body) ? body : [body]).some(mcpMessageNeedsSlackBotAvailability);
}

async function requireMcpAccessGrantAuthorization(
  c: Parameters<typeof requireAccessGrant>[0],
  deps: ApiRouteDeps,
  workspaceId: string,
): Promise<Awaited<ReturnType<typeof requireAccessGrantAuthorization>>> {
  const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
  const grant = authorization.grant;
  if (hasPermission(grant.permissions, "workspace:read")) {
    return authorization;
  }
  if (isCodemodeGrant(grant)) {
    requirePermission(grant, "workspace:read");
  }
  // A worker-signed session-bound grant is allowed to reach the transport
  // without inheriting broad workspace read access. The exact session
  // authorization seam runs immediately after this gate, and tool registration
  // still exposes only capabilities permitted by the delegated grant.
  if (grant.metadata?.delegated === true && typeof grant.metadata.sessionId === "string") {
    return authorization;
  }
  requirePermission(grant, "workspace:read");
  return authorization;
}
