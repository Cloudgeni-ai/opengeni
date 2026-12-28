import {
  type FirstPartyMcpToolPolicySettings,
  selectableFirstPartyMcpToolPolicy,
} from "@opengeni/config";
import { catalogForReferences } from "@opengeni/codemode";
import {
  CodemodeCallRequest,
  type FirstPartyMcpToolName,
  type Session,
  SiteSessionPathError,
  ToolGatewayApprovalRequest,
  ToolGatewayApprovalReviewRequest,
  ToolGatewayCallRequest,
  ToolGatewayInvokeRequest,
  ToolGatewayManifestRequest,
  ToolGatewayResolveRequest,
  ToolGatewaySiteAllowancesResetRequest,
  ToolGatewaySiteConsentRequest,
  ToolGatewaySiteReadinessRequest,
  ToolGatewaySiteSetupRequest,
  ToolGatewayTargetApprovalRequest,
  resolveAgentToolFamilies,
} from "@opengeni/contracts";
import { SiteDataUnsupportedError } from "@opengeni/contracts/site-session-http";
import {
  type ApiRouteDeps,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  hasPermission,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireFreshAccessGrant,
} from "@opengeni/core";
import {
  CodemodeOperationConflictError,
  CodemodeOperationLimitError,
  CodemodeOperationNotExecutableError,
  CodemodePayloadTooLargeError,
  CodemodeToolApprovalRequiredError,
  CodemodeToolNotInCatalogError,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  CodemodeAuthorityError,
  CodemodeCatalogNotReadyError,
  CodemodeCatalogStaleError,
  codemodeSessionRequest,
  isCodemodeGrant,
  codemodeOperationResponse,
  readCodemodeOperation,
  requireActiveCodemodeCatalog,
  submitAndDispatchCodemodeCall,
} from "../codemode";
import { ApiHttpError, databaseContentionHttpError } from "../http/api-error";
import { markLocalInternalDispatch } from "../http/local-browser-boundary";
import { parseRequestBody } from "../http/request-body";
import { claimsStoredApproval } from "../mcp/stored-approval-claim";
import { isPreparedMcpConnectPath } from "../prepared-mcp-permissions";
import { toolServerAccountDigests } from "../workspace-tool-gateway/account-digests";
import {
  approveWorkspaceToolGatewayCall,
  callWorkspaceToolGatewayForCaller,
  workspaceToolGatewayDeclarations,
  workspaceToolGatewayServerTiming,
} from "../workspace-tool-gateway/call";
import {
  prepareAttestedWorkspaceToolGateway,
  prepareWorkspaceToolGateway,
} from "../workspace-tool-gateway/prepare";
import { requireWorkspaceToolApprovalAuthorization } from "../workspace-tool-gateway/authorization";
import { createWorkspaceToolGatewayCatalogAttestations } from "../workspace-tool-gateway-attestations";
import {
  recordWorkspaceToolGatewayPreparation,
  recordWorkspaceToolTargetOperation,
} from "../workspace-tool-gateway-observability";
import {
  approveWorkspaceToolTarget,
  describeWorkspaceSiteToolConsent,
  describeWorkspaceSiteToolReadiness,
  describeWorkspaceSiteToolSetup,
  invokeWorkspaceToolTarget,
  resetWorkspaceSiteToolAllowances,
  resolveWorkspaceToolManifest,
  resolveWorkspaceToolTarget,
  reviewWorkspaceToolApproval,
} from "../workspace-tool-target";
import type { TargetAuthorityFence } from "../workspace-tool-target-fence";
import { requireAiProcessingConsent } from "./ai-processing-consent";

export function registerWorkspaceToolGatewayRoutes(app: Hono, routeDeps: ApiRouteDeps): void {
  // Known calls need no preceding full-catalog discovery or replica-local attestation.
  // Every targeted tool route, the Site consent prompt included, keeps the
  // caller's fresh grant: a person's request fence requires it. Organization
  // keys and external actors are re-read by the request fence itself.
  const freshToolCaller =
    (
      c: Context,
      workspaceId: string,
      authorization: Awaited<ReturnType<typeof requireAccessGrantAuthorization>>,
    ) =>
    async () => {
      const live = await requireFreshAccessGrant(c, routeDeps, workspaceId, "workspace:read");
      const original = authorization.grant;
      if (
        live.accountId !== original.accountId ||
        live.subjectId !== original.subjectId ||
        live.principalKind !== original.principalKind ||
        original.permissions.some((permission) => !hasPermission(live.permissions, permission))
      )
        throw new HTTPException(403, { message: "tool_access_changed" });
    };

  for (const operation of [
    "resolve",
    "invoke",
    "approval-review",
    "target-approvals",
    "manifest",
    "readiness",
    "site-setup",
  ] as const) {
    app.post(`/v1/workspaces/:workspaceId/tools/${operation}`, async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const authorization = await requireAccessGrantAuthorization(
        c,
        routeDeps,
        workspaceId,
        "workspace:read",
      );
      if (operation === "invoke") await requireAiProcessingConsent(c, routeDeps);
      let fence: TargetAuthorityFence | undefined;
      const options = {
        signal: c.req.raw.signal,
        ...(operation === "invoke" && claimsStoredApproval(c.req.raw)
          ? { claimStoredApproval: true }
          : {}),
        reauthorize: freshToolCaller(c, workspaceId, authorization),
        onFence: (created: TargetAuthorityFence) => {
          fence = created;
        },
      };
      const body: unknown = await c.req.json().catch(() => null);
      const schema =
        operation === "resolve"
          ? ToolGatewayResolveRequest
          : operation === "invoke"
            ? ToolGatewayInvokeRequest
            : operation === "manifest"
              ? ToolGatewayManifestRequest
              : operation === "readiness"
                ? ToolGatewaySiteReadinessRequest
                : operation === "site-setup"
                  ? ToolGatewaySiteSetupRequest
                  : operation === "approval-review"
                    ? ToolGatewayApprovalReviewRequest
                    : ToolGatewayTargetApprovalRequest;
      parseRequestBody(schema, body, { status: 400, message: "Invalid targeted tool request" });
      c.header("cache-control", "no-store");
      const started = performance.now();
      let outcome: "ok" | "failed" | "aborted" = "failed";
      try {
        const response =
          operation === "resolve"
            ? await resolveWorkspaceToolTarget(
                routeDeps,
                authorization,
                ToolGatewayResolveRequest.parse(body),
                options,
              )
            : operation === "invoke"
              ? await invokeWorkspaceToolTarget(
                  routeDeps,
                  authorization,
                  ToolGatewayInvokeRequest.parse(body),
                  options,
                )
              : operation === "manifest"
                ? await resolveWorkspaceToolManifest(
                    routeDeps,
                    authorization,
                    ToolGatewayManifestRequest.parse(body),
                    options,
                  )
                : operation === "readiness"
                  ? await describeWorkspaceSiteToolReadiness(
                      routeDeps,
                      authorization,
                      ToolGatewaySiteReadinessRequest.parse(body),
                      options,
                    )
                  : operation === "site-setup"
                    ? await describeWorkspaceSiteToolSetup(
                        routeDeps,
                        authorization,
                        ToolGatewaySiteSetupRequest.parse(body),
                        options,
                      )
                    : operation === "approval-review"
                      ? await reviewWorkspaceToolApproval(
                          routeDeps,
                          authorization,
                          ToolGatewayApprovalReviewRequest.parse(body),
                          options,
                        )
                      : await approveWorkspaceToolTarget(
                          routeDeps,
                          authorization,
                          ToolGatewayTargetApprovalRequest.parse(body),
                          options,
                        );
        c.header(
          "server-timing",
          `gw-target;dur=${(performance.now() - started).toFixed(1)};desc="${operation}"` +
            (fence
              ? `, gw-fence;dur=${fence.stats.durationMs.toFixed(1)};desc="${fence.stats.evaluations}"`
              : ""),
        );
        outcome = "ok";
        return c.json(response, operation === "target-approvals" ? 201 : 200);
      } catch (error) {
        // A caller that disconnects aborts the target work through `signal`.
        // That is a client disconnect, not a server failure: answer with the
        // client-gone convention (mcp/request-abort.ts), 499 and no body.
        if (c.req.raw.signal.aborted) {
          outcome = "aborted";
          return new Response(null, { status: 499 });
        }
        throw error;
      } finally {
        recordWorkspaceToolTargetOperation(routeDeps.observability, {
          operation,
          outcome,
          durationSeconds: (performance.now() - started) / 1000,
        });
      }
    });
  }

  // The Opengeni frame's consent prompt for a Site call: the viewer's own
  // accounts for the declared tool, or what to connect. Never Site code.
  app.post("/v1/workspaces/:workspaceId/tools/site-consent", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      routeDeps,
      workspaceId,
      "workspace:read",
    );
    const body = parseRequestBody(
      ToolGatewaySiteConsentRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "Invalid app consent request" },
    );
    c.header("cache-control", "no-store");
    return c.json(
      await describeWorkspaceSiteToolConsent(routeDeps, authorization, body, {
        signal: c.req.raw.signal,
        // Reading what the call would do prepares the viewer's route under
        // the same request fence as the call itself.
        reauthorize: freshToolCaller(c, workspaceId, authorization),
      }),
    );
  });

  // The person's own "Always allow for this Site" choices on one Site, from
  // the Opengeni frame's Site menu.
  app.post("/v1/workspaces/:workspaceId/tools/site-allowances/reset", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      routeDeps,
      workspaceId,
      "workspace:read",
    );
    const body = parseRequestBody(
      ToolGatewaySiteAllowancesResetRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "Invalid app allowances request" },
    );
    c.header("cache-control", "no-store");
    return c.json(
      await resetWorkspaceSiteToolAllowances(routeDeps, authorization, body, {
        signal: c.req.raw.signal,
        reauthorize: freshToolCaller(c, workspaceId, authorization),
      }),
    );
  });

  // Legacy calls retain their content-free, per-process catalog attestations.
  const toolGatewayCatalogAttestations = createWorkspaceToolGatewayCatalogAttestations();

  app.get("/v1/workspaces/:workspaceId/tools/catalog", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      routeDeps,
      workspaceId,
      "workspace:read",
    );
    const startedAt = performance.now();
    const prepared = await prepareAttestedWorkspaceToolGateway(
      routeDeps,
      authorization,
      toolGatewayCatalogAttestations,
    );
    try {
      const prepareMs = performance.now() - startedAt;
      recordWorkspaceToolGatewayPreparation(routeDeps.observability, {
        operation: "catalog",
        scope: "complete",
        attestation: "record",
        durationSeconds: prepareMs / 1_000,
      });
      c.header("cache-control", "no-store");
      c.header("server-timing", workspaceToolGatewayServerTiming({ prepareMs, scope: "complete" }));
      // Only on request: earlier SDKs refuse fields they don't know.
      return c.json(
        c.req.query("accounts") === "1"
          ? { ...prepared.toolGatewayCatalog, accounts: toolServerAccountDigests(prepared) }
          : prepared.toolGatewayCatalog,
      );
    } finally {
      await prepared.close();
    }
  });

  app.post("/v1/workspaces/:workspaceId/tools/calls", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      routeDeps,
      workspaceId,
      "workspace:read",
    );
    await requireAiProcessingConsent(c, routeDeps);
    const parsed = parseRequestBody(ToolGatewayCallRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "Invalid tool gateway call",
    });
    const { response, timing } = await callWorkspaceToolGatewayForCaller(
      routeDeps,
      authorization,
      parsed,
      {
        attestations: toolGatewayCatalogAttestations,
        ...(routeDeps.observability ? { observability: routeDeps.observability } : {}),
        onPreparation: (preparation) =>
          recordWorkspaceToolGatewayPreparation(routeDeps.observability, {
            operation: "call",
            scope: preparation.scope,
            attestation: preparation.attestation,
            durationSeconds: preparation.prepareMs / 1_000,
          }),
      },
    );
    c.header("server-timing", workspaceToolGatewayServerTiming(timing));
    return c.json(response);
  });

  app.post("/v1/workspaces/:workspaceId/tools/approvals", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      routeDeps,
      workspaceId,
      "workspace:read",
    );
    const parsed = parseRequestBody(
      ToolGatewayApprovalRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "Invalid tool gateway approval" },
    );
    requireWorkspaceToolApprovalAuthorization(authorization);
    // The catalog only checks the digest: another server that is down is left
    // out, and the approved tool's own server stays required.
    const prepared = await prepareWorkspaceToolGateway(routeDeps, authorization, {
      callServerId: parsed.identity.serverId,
    });
    try {
      return c.json(
        await approveWorkspaceToolGatewayCall(
          prepared,
          authorization.grant,
          routeDeps.db,
          parsed,
          undefined,
          routeDeps.observability,
          // A query parameter: earlier servers refuse body fields they don't
          // know, and ignore this.
          c.req.query("account"),
        ),
        201,
      );
    } finally {
      await prepared.close();
    }
  });

  app.get("/v1/workspaces/:workspaceId/tools/declarations", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      routeDeps,
      workspaceId,
      "workspace:read",
    );
    const prepared = await prepareAttestedWorkspaceToolGateway(
      routeDeps,
      authorization,
      toolGatewayCatalogAttestations,
    );
    try {
      c.header("cache-control", "no-store");
      return c.json(workspaceToolGatewayDeclarations(prepared));
    } finally {
      await prepared.close();
    }
  });
}

export function registerCodemodeRoutes(app: Hono, routeDeps: ApiRouteDeps): void {
  app.all("/v1/workspaces/:workspaceId/codemode/sdk/*", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, routeDeps, workspaceId);
    const url = new URL(c.req.url);
    const prefix = `/v1/workspaces/${workspaceId}/codemode/sdk`;
    let forwarded: Request;
    try {
      const path = url.pathname.slice(prefix.length) + url.search;
      forwarded = await codemodeSessionRequest(routeDeps, grant, c.req.raw, path, (session) => {
        assertConfiguredCodemodeSessionProxyPath(session, path, c.req.method);
        const proxyTools = configuredCodemodeSessionProxyTools(routeDeps.settings, session);
        return proxyTools === null
          ? routeDeps.settings
          : { ...routeDeps.settings, allowedFirstPartyMcpTools: proxyTools };
      });
    } catch (error) {
      throw codemodeHttpError(error);
    }
    // The forwarded request drops the caller's Host and names a non-sandbox
    // path; the request it was built from already passed the local boundary.
    return app.fetch(markLocalInternalDispatch(forwarded));
  });

  app.get("/v1/workspaces/:workspaceId/codemode/catalog", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, routeDeps, workspaceId);
    if (!isCodemodeGrant(grant)) {
      throw new HTTPException(403, { message: "Codemode access denied" });
    }
    try {
      // Whole catalogs are megabytes of schemas. A client that already knows
      // which tools it wants names them and gets those entries only.
      const { catalog } = await requireActiveCodemodeCatalog(routeDeps, grant);
      return c.json(catalogForReferences(catalog, c.req.queries("tool") ?? []));
    } catch (error) {
      throw codemodeHttpError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/codemode/calls", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, routeDeps, workspaceId);
    if (!isCodemodeGrant(grant)) {
      throw new HTTPException(403, { message: "Codemode access denied" });
    }
    const parsed = parseRequestBody(CodemodeCallRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "Invalid Codemode call",
    });
    try {
      const submission = await submitAndDispatchCodemodeCall(
        routeDeps,
        grant,
        parsed,
        c.req.raw.signal,
      );
      const terminal = ["completed", "failed", "outcome_unknown", "cancelled"].includes(
        submission.operation.state,
      );
      const { operation, headers } = codemodeOperationResponse(submission.operation);
      return c.json({ ...submission, operation }, terminal ? 200 : 202, headers);
    } catch (error) {
      throw codemodeHttpError(error);
    }
  });

  app.get("/v1/workspaces/:workspaceId/codemode/calls/:operationId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, routeDeps, workspaceId);
    if (!isCodemodeGrant(grant)) {
      throw new HTTPException(403, { message: "Codemode access denied" });
    }
    try {
      const operation = await readCodemodeOperation(routeDeps, grant, c.req.param("operationId"), {
        durableApproval: c.req.header("x-opengeni-codemode-capabilities") === "durable-approval-v1",
      });
      if (!operation)
        throw new HTTPException(404, {
          message: "Codemode operation not found",
        });
      const response = codemodeOperationResponse(operation);
      return c.json(response.operation, 200, response.headers);
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      throw codemodeHttpError(error);
    }
  });
}

/** Configured SDK credentials cannot regain tools from widened legacy columns. */
export function configuredCodemodeSessionProxyTools(
  settings: FirstPartyMcpToolPolicySettings,
  session: Pick<Session, "agent">,
): FirstPartyMcpToolName[] | null {
  if (!session.agent) return null;
  const families = resolveAgentToolFamilies(session.agent);
  return selectableFirstPartyMcpToolPolicy(settings).allowed.filter((tool) =>
    families.allowsFirstPartyTool(tool),
  );
}

/**
 * Permissions span capabilities: project_create grants sessions:create,
 * and runtime titling grants sessions:control. Fence the endpoint family
 * too, without changing null-config routing or ordinary REST authorization.
 */
export function assertConfiguredCodemodeSessionProxyPath(
  session: Pick<Session, "id" | "agent">,
  path: string,
  method: string,
): void {
  if (!session.agent) return;
  const families = resolveAgentToolFamilies(session.agent);
  const pathname = new URL(path, "http://codemode.invalid").pathname;
  const segments = pathname.split("/").filter(Boolean);
  const verb = method.toUpperCase();
  const read = verb === "GET" || verb === "HEAD";
  const allows = (tool: FirstPartyMcpToolName) => families.allowsFirstPartyTool(tool);
  let allowed = false;
  if (pathname === "/v1/config/client") {
    allowed = read;
  } else if (segments[0] === "v1" && segments[1] === "workspaces" && segments[2] === "site-host") {
    const [surface, targetSessionId, operation] = segments.slice(3);
    if (!surface) {
      allowed = read;
    } else if (surface === "sessions") {
      const ownSession = targetSessionId === session.id;
      const targetAllowed = ownSession || families.subagents;
      if (!targetSessionId) {
        allowed = families.subagents;
      } else if (ownSession && !operation && read) {
        allowed = true;
      } else if (ownSession && !operation && verb === "PATCH") {
        allowed = allows("set_session_title");
      } else if (ownSession && operation === "background-commands") {
        allowed = read && allows("command_read");
      } else if (operation === "goal") {
        allowed = allows("goal_set") && targetAllowed;
      } else if (operation === "browser" || operation === "computer") {
        allowed = allows("browser_open") && targetAllowed;
      } else if (operation === "human-input-requests") {
        allowed = families.humanInput && targetAllowed;
      } else if (operation === "artifacts") {
        allowed = allows("artifacts_list") && targetAllowed;
      } else if (ownSession && ["fs", "git", "terminal", "workspace"].includes(operation ?? "")) {
        // Resource-derived sandbox mechanics are not platform capabilities.
        allowed = true;
      } else if (
        ["agent", "tool-policy", "mcp-servers", "mcp-credentials", "project"].includes(
          operation ?? "",
        )
      ) {
        allowed = allows("project_get") && targetAllowed;
      } else {
        allowed = families.subagents;
      }
    } else if (surface === "connect") {
      allowed = allows("custom_mcp_setup_request") && isPreparedMcpConnectPath(pathname, verb);
    } else if (surface === "files") {
      allowed = families.allowsMcpServer("files");
    } else if (surface === "skills") {
      allowed = families.skills === "manage" || (families.skills === "read" && read);
    } else if (surface === "human-input-requests") {
      allowed = families.humanInput;
    } else {
      const owners: Record<string, FirstPartyMcpToolName> = {
        "model-catalog": "sessions_list",
        "realtime-model-catalog": "sessions_list",
        "model-policy": "sessions_list",
        "gateway-custom-models": "sessions_list",
        "openrouter-custom-models": "sessions_list",
        "opper-custom-models": "sessions_list",
        "new-session-draft": "session_create",
        "session-tenancy": "session_create",
        "session-message-search": "session_events",
        "agent-topology": "sessions_list",
        projects: "project_get",
        sandboxes: "sandboxes_list",
        machines: "sandboxes_list",
        rigs: "rig_list",
        capabilities: "capability_catalog_search",
        catalog: "capability_catalog_search",
        members: "project_get",
        "member-candidates": "project_get",
        "control-events": "project_get",
        "browser-identities": "browser_identity",
        "browser-sessions": "browser_open",
        "computer-sessions": "computer_open",
        "attached-browsers": "browser_open",
        documents: "knowledge_search",
        knowledge: "knowledge_search",
        memory: "knowledge_search",
        "instruction-policy": "instruction_policy_get",
        preferences: "preference_registry_get",
        artifacts: "artifacts_list",
        "scheduled-tasks": "scheduled_tasks_list",
        automations: "scheduled_tasks_list",
        connections: "github_connect_link",
        integrations: "github_connect_link",
        github: "github_connect_link",
        social: "social_connections_list",
        mcp: "github_connect_link",
      };
      const tool = owners[surface];
      allowed = tool !== undefined && allows(tool);
    }
  }
  if (!allowed) {
    throw new HTTPException(403, {
      message: "Agent configuration does not allow this Codemode SDK operation",
    });
  }
}

function codemodeHttpError(error: unknown): HTTPException {
  // The journal admission is one idempotent transaction keyed by the
  // caller-owned operation id and is already retried in-process; every other
  // step is a read. An exhausted 40P01/40001 victim therefore committed
  // nothing and the client may resubmit the same operation id.
  const contention = databaseContentionHttpError(error, "POST", { outcomeUnknown: false });
  if (contention) return contention;
  if (error instanceof SiteSessionPathError || error instanceof SiteDataUnsupportedError) {
    // Site frame requests are held to the SITE_OPERATIONS allowlist and the
    // agent's own SDK requests to its workspace; a route outside them (or Site
    // Data on a host without a published Site) does not exist for this
    // caller rather than being a server fault.
    return new HTTPException(404, { message: error.message, cause: error });
  }
  if (error instanceof SessionAuthorizationDeniedError) {
    return new HTTPException(404, {
      message: "session not found",
      cause: error,
    });
  }
  if (error instanceof SessionAuthorizationUnavailableError) {
    return new HTTPException(503, {
      message: "session authorization is unavailable",
      cause: error,
    });
  }
  if (error instanceof CodemodeCatalogNotReadyError) {
    return new ApiHttpError(409, {
      code: "conflict",
      message: error.message,
      retryable: true,
      outcomeUnknown: false,
      details: { code: error.code },
    });
  }
  if (error instanceof CodemodeCatalogStaleError) {
    return new ApiHttpError(409, {
      code: "conflict",
      message: error.message,
      retryable: true,
      outcomeUnknown: false,
      details: { code: error.code },
    });
  }
  if (error instanceof CodemodeAuthorityError) {
    return new ApiHttpError(error.reason === "invalid_grant" ? 403 : 409, {
      code: error.reason === "invalid_grant" ? "forbidden" : "conflict",
      message: error.message,
      retryable: false,
      outcomeUnknown: false,
      details: { code: error.code },
    });
  }
  if (error instanceof CodemodeOperationNotExecutableError) {
    return new HTTPException(409, { message: error.message, cause: error });
  }
  if (error instanceof CodemodeOperationConflictError) {
    return new HTTPException(409, { message: error.message, cause: error });
  }
  if (error instanceof CodemodeToolNotInCatalogError) {
    return new HTTPException(404, { message: error.message, cause: error });
  }
  if (error instanceof CodemodeToolApprovalRequiredError) {
    return new HTTPException(409, { message: error.message, cause: error });
  }
  if (error instanceof CodemodePayloadTooLargeError) {
    return new HTTPException(413, { message: error.message, cause: error });
  }
  if (error instanceof CodemodeOperationLimitError) {
    return new HTTPException(429, { message: error.message, cause: error });
  }
  return error instanceof HTTPException
    ? error
    : new HTTPException(500, {
        message: "Codemode request failed",
        cause: error,
      });
}
