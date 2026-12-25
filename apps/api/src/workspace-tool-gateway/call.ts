import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  type AccessGrant,
  ToolGatewayApprovalRequest,
  ToolGatewayApprovalResponse,
  ToolGatewayCallRequest,
  ToolGatewayCallResponse,
  ToolGatewayDeclarationsResponse,
  type ToolGatewayIdentity,
  currentFirstPartyToolIdentity,
  currentFirstPartyToolReference,
} from "@opengeni/contracts";
import {
  type AccessGrantAuthorization,
  type ApiRouteDeps,
  withSiteSessionOrigin,
} from "@opengeni/core";
import {
  ToolGatewayApprovalOperationStartedError,
  ToolGatewayApprovalRateLimitError,
  consumeToolGatewayApproval,
  issueToolGatewayApproval,
} from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import {
  type PreparedToolGatewayCall,
  ToolGatewayApprovalRequiredError,
  ToolGatewayCatalogStaleError,
  ToolGatewayInputValidationError,
  ToolGatewayToolNotFoundError,
  digestCanonicalJson,
  generateToolGatewayDeclarations,
} from "@opengeni/tool-gateway";
import { HTTPException } from "hono/http-exception";
import { createHash, randomBytes } from "node:crypto";
import { ApiHttpError } from "../http/api-error";
import { resolveSiteSessionOrigin } from "../site-session-origin";
import {
  type WorkspaceToolGatewayCatalogAttestations,
  digestWorkspaceToolGatewayCatalogEntry,
} from "../workspace-tool-gateway-attestations";
import { startWorkspaceToolGatewayObservation } from "../workspace-tool-gateway-observability";
import { withSiteSecretContext } from "../workspace-tool-gateway-secrets";
import { toolServerAccountDigest } from "./account-digests";
import { requireWorkspaceSiteToolAuthorization } from "./authorization";
import {
  throwWorkspaceToolGatewayExecuteError,
  throwWorkspaceToolGatewayHttpError,
  toolServerUnreachableError,
} from "./errors";
import { prepareWorkspaceToolGateway, workspaceToolGatewayAttestationScope } from "./prepare";
import type { PreparedWorkspaceToolGateway, WorkspaceSiteToolContext } from "./types";

type AuthorizeWorkspaceSiteTool = (
  db: ApiRouteDeps["db"],
  grant: AccessGrant,
  context: WorkspaceSiteToolContext,
) => Promise<void>;

export type WorkspaceToolGatewayPreparationScope = "complete" | "target";

export type WorkspaceToolGatewayAttestationOutcome = "hit" | "miss" | "mismatch" | "bypass";

export type WorkspaceToolGatewayTiming = {
  /** Wall time spent preparing gateways (all preparations, including fallback). */
  prepareMs: number;
  /** Wall time from the last successful preparation to the response. */
  callMs: number;
  scope: WorkspaceToolGatewayPreparationScope;
  attestation: WorkspaceToolGatewayAttestationOutcome;
};

/**
 * HTTP/SDK/Site call adapter. When the caller's `catalogDigest` names a
 * complete catalog this process prepared for the same caller scope, only the
 * target identity's connector is prepared live and its entry must match the
 * attested entry exactly. Every other case (approval capability, unknown or
 * expired digest, missing/changed entry) prepares the complete catalog and
 * applies the unchanged stale-catalog contract.
 */
export async function callWorkspaceToolGatewayForCaller(
  routeDeps: ApiRouteDeps,
  authorization: AccessGrantAuthorization,
  requested: ToolGatewayCallRequest,
  options: {
    attestations?: WorkspaceToolGatewayCatalogAttestations;
    observability?: Observability;
    /** Must enforce current-caller gateway authorization before provider work. */
    prepare?: typeof prepareWorkspaceToolGateway;
    authorizeSiteTool?: AuthorizeWorkspaceSiteTool;
    resolveOrigin?: typeof resolveSiteSessionOrigin;
    /** Called once with the preparation split, whether the call succeeds or fails. */
    onPreparation?: (
      preparation: Pick<WorkspaceToolGatewayTiming, "prepareMs" | "scope" | "attestation">,
    ) => void;
  } = {},
): Promise<{ response: ToolGatewayCallResponse; timing: WorkspaceToolGatewayTiming }> {
  // `prepare` (prepareWorkspaceToolGateway in production) rejects any caller
  // without live current-caller gateway authority before provider work. The
  // attestation lookup below grants nothing and reveals nothing to a caller
  // that preparation then rejects.
  const grant = authorization.grant;
  // A first-party tool's hidden alias names the same tool as its current name.
  const request = {
    ...requested,
    identity: currentFirstPartyToolIdentity(requested.identity),
  };
  const prepare = options.prepare ?? prepareWorkspaceToolGateway;
  const callGateway = (
    prepared: PreparedWorkspaceToolGateway,
    callRequest: ToolGatewayCallRequest,
  ) =>
    callWorkspaceToolGateway(
      prepared,
      grant,
      callRequest,
      routeDeps.db,
      undefined,
      options.observability,
      options.authorizeSiteTool,
      options.resolveOrigin,
    );
  const scope = workspaceToolGatewayAttestationScope(authorization);
  let prepareMs = 0;
  const timedPrepare = async (allowedIdentities?: readonly ToolGatewayIdentity[]) => {
    const startedAt = performance.now();
    try {
      return await prepare(
        routeDeps,
        authorization,
        // A target-only call must behave exactly like the complete call: only
        // provider construction narrows, never the settings first-party tools see.
        // The complete catalog only checks the digest: another server that is
        // down is left out, and the called tool's own server stays required.
        allowedIdentities
          ? { allowedIdentities, firstPartySettings: "caller" }
          : { callServerId: request.identity.serverId },
      );
    } finally {
      prepareMs += performance.now() - startedAt;
    }
  };
  const attestedEntry =
    request.approvalToken === undefined
      ? options.attestations?.entryDigest(scope, request.catalogDigest, request.identity)
      : undefined;
  let attestation: WorkspaceToolGatewayAttestationOutcome =
    request.approvalToken !== undefined || !options.attestations
      ? "bypass"
      : attestedEntry
        ? "hit"
        : "miss";
  let preparedScope: WorkspaceToolGatewayPreparationScope = "complete";
  try {
    if (attestedEntry) {
      preparedScope = "target";
      const target = await timedPrepare([request.identity]);
      try {
        const entry = target.toolGatewayCatalog.entries.find(
          (candidate) =>
            candidate.identity.serverId === request.identity.serverId &&
            candidate.identity.toolName === request.identity.toolName,
        );
        if (entry && digestWorkspaceToolGatewayCatalogEntry(entry) === attestedEntry) {
          const callStartedAt = performance.now();
          // The target-only gateway verifies its own digest; the caller's
          // complete digest was verified through the exact attested entry.
          const response = await callGateway(target, {
            ...request,
            catalogDigest: target.toolGatewayCatalog.digest,
          });
          return {
            response: ToolGatewayCallResponse.parse({
              ...response,
              catalogDigest: request.catalogDigest,
            }),
            timing: {
              prepareMs,
              callMs: performance.now() - callStartedAt,
              scope: "target",
              attestation,
            },
          };
        }
        attestation = "mismatch";
        preparedScope = "complete";
      } finally {
        await target.close();
      }
    }
    const prepared = await timedPrepare();
    try {
      options.attestations?.record(scope, prepared.toolGatewayCatalog);
      const callStartedAt = performance.now();
      const response = await callGateway(prepared, request);
      return {
        response,
        timing: {
          prepareMs,
          callMs: performance.now() - callStartedAt,
          scope: "complete",
          attestation,
        },
      };
    } finally {
      await prepared.close();
    }
  } finally {
    try {
      options.onPreparation?.({ prepareMs, scope: preparedScope, attestation });
    } catch {
      // Telemetry must never change gateway execution truth.
    }
  }
}

/** Content-free Server-Timing for gateway preparation versus execution. */
export function workspaceToolGatewayServerTiming(timing: {
  prepareMs: number;
  callMs?: number;
  scope: WorkspaceToolGatewayPreparationScope;
  attestation?: WorkspaceToolGatewayAttestationOutcome;
}): string {
  const prepare = `gw-prepare;dur=${timing.prepareMs.toFixed(1)};desc="${timing.scope}${
    timing.attestation ? `/${timing.attestation}` : ""
  }"`;
  return timing.callMs === undefined
    ? prepare
    : `${prepare}, gw-call;dur=${timing.callMs.toFixed(1)}`;
}

export function buildWorkspaceToolGatewayMcpServer(
  prepared: PreparedWorkspaceToolGateway,
  grant: AccessGrant,
  observability?: Observability,
): Server {
  const callableEntries = prepared.toolGatewayCatalog.entries.filter(
    (entry) => entry.approval !== "human",
  );
  const server = new Server(
    { name: "opengeni-tool-gateway", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await prepared.reauthorize?.();
    return {
      tools: callableEntries.map((entry) => ({
        name: entry.modelName,
        ...(entry.title ? { title: entry.title } : {}),
        ...(entry.description ? { description: entry.description } : {}),
        inputSchema: entry.inputSchema,
        ...(entry.outputSchema ? { outputSchema: entry.outputSchema } : {}),
        ...(entry.annotations ? { annotations: entry.annotations } : {}),
        ...(entry.icons ? { icons: entry.icons } : {}),
        _meta: {
          "opengeni/identity": entry.identity,
          "opengeni/path": entry.codemodePath,
          "opengeni/source": entry.source,
          "opengeni/approval": entry.approval,
          "opengeni/catalogDigest": prepared.toolGatewayCatalog.digest,
        },
      })),
    };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    // A first-party tool's hidden alias (its former name) calls the same tool.
    const entry = workspaceToolGatewayMcpEntry(callableEntries, request.params.name);
    if (!entry) throw new ToolGatewayToolNotFoundError();
    const observation = startWorkspaceToolGatewayObservation(observability, {
      adapter: "mcp",
      operation: "call",
      source: entry.source,
    });
    try {
      await prepared.reauthorize?.();
      const call = await prepared.toolGateway.prepareCall(
        {
          operationId: crypto.randomUUID(),
          catalogDigest: prepared.toolGatewayCatalog.digest,
          identity: entry.identity,
          arguments: request.params.arguments ?? {},
          caller: { kind: "mcp", subjectId: grant.subjectId },
        },
        { signal: extra.signal },
      );
      await prepared.reauthorize?.();
      const result = (await call.execute()) as CallToolResult;
      observation.end(result.isError ? "tool_error" : "ok");
      return result;
    } catch (error) {
      observation.end(workspaceToolGatewayOutcome(error));
      throw error;
    }
  });
  return server;
}

export async function callWorkspaceToolGateway(
  prepared: PreparedWorkspaceToolGateway,
  grant: AccessGrant,
  input: unknown,
  db?: ApiRouteDeps["db"],
  consumeApproval: typeof consumeToolGatewayApproval = consumeToolGatewayApproval,
  observability?: Observability,
  authorizeSiteTool: AuthorizeWorkspaceSiteTool = requireWorkspaceSiteToolAuthorization,
  resolveOrigin: typeof resolveSiteSessionOrigin = resolveSiteSessionOrigin,
) {
  const parsed = ToolGatewayCallRequest.parse(input);
  // A first-party tool's hidden alias names the same tool as its current name.
  const request = { ...parsed, identity: currentFirstPartyToolIdentity(parsed.identity) };
  const operationId = request.operationId ?? crypto.randomUUID();
  const entry = prepared.toolGatewayCatalog.entries.find(
    (candidate) =>
      candidate.identity.serverId === request.identity.serverId &&
      candidate.identity.toolName === request.identity.toolName,
  );
  const observation = startWorkspaceToolGatewayObservation(observability, {
    adapter: "http",
    operation: "call",
    source: entry?.source ?? "aggregate",
  });
  try {
    // Missing because its server couldn't be reached, not because the catalog
    // changed: nothing was sent, so the same call can simply be tried again.
    if (!entry && prepared.unreachable?.has(request.identity.serverId))
      throw toolServerUnreachableError();
    const siteContext =
      request.siteArtifactId && request.siteVersionId
        ? {
            siteArtifactId: request.siteArtifactId,
            siteVersionId: request.siteVersionId,
            identity: request.identity,
          }
        : null;
    await prepared.reauthorize?.();
    if (siteContext) {
      if (!db) throw new HTTPException(503, { message: "site_tool_authorization_unavailable" });
      await authorizeSiteTool(db, grant, siteContext);
    }
    // Approval is adapter-owned. Prepare provisionally so provider preflight can
    // run, then require the ordinary single-use capability before execution.
    const transportMeta: Record<string, unknown> = { approvalConfirmed: true };
    const preparedCall = await prepared.toolGateway.prepareCall(
      {
        operationId,
        catalogDigest: request.catalogDigest,
        identity: request.identity,
        arguments: request.arguments,
        caller: { kind: "http", subjectId: grant.subjectId },
      },
      { transportMeta },
    );
    await prepared.reauthorize?.();
    let approvalConfirmed = false;
    const approvalRequired =
      preparedCall.approvalDecision === "ask" ||
      (preparedCall.approvalDecision === undefined && preparedCall.entry.approval === "human");
    if (approvalRequired && request.approvalToken && db) {
      approvalConfirmed = await consumeApproval(db, {
        tokenHash: hashOpaqueValue(request.approvalToken),
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId: grant.subjectId,
        operationId,
        catalogDigest: request.catalogDigest,
        identity: request.identity,
        argumentsDigest: digestCanonicalJson(request.arguments),
        approvalAuthorityDigest: preparedCall.approvalAuthorityDigest,
      });
    }
    if (approvalRequired && !approvalConfirmed) {
      throw new HTTPException(409, { message: "tool_gateway_approval_required" });
    }
    transportMeta.approvalConfirmed = approvalConfirmed;
    const origin =
      siteContext && db
        ? await resolveOrigin(db, grant, siteContext.siteArtifactId, siteContext.siteVersionId)
        : null;
    await prepared.reauthorize?.();
    // Secret references in a Site call resolve with the viewer's reach.
    const secretContext = siteContext
      ? { siteId: siteContext.siteArtifactId, siteVersion: siteContext.siteVersionId }
      : null;
    let result: Awaited<ReturnType<PreparedToolGatewayCall["execute"]>>;
    try {
      result = await withSiteSecretContext(secretContext, () =>
        origin
          ? withSiteSessionOrigin(origin, () => preparedCall.execute())
          : preparedCall.execute(),
      );
    } catch (error) {
      throwWorkspaceToolGatewayExecuteError(error);
    }
    observation.end(result.isError ? "tool_error" : "ok");
    return ToolGatewayCallResponse.parse({
      operationId,
      catalogDigest: prepared.toolGatewayCatalog.digest,
      result,
    });
  } catch (error) {
    observation.end(workspaceToolGatewayOutcome(error));
    throwWorkspaceToolGatewayHttpError(error);
  }
}

export async function approveWorkspaceToolGatewayCall(
  prepared: PreparedWorkspaceToolGateway,
  grant: AccessGrant,
  db: ApiRouteDeps["db"],
  input: unknown,
  issueApproval: typeof issueToolGatewayApproval = issueToolGatewayApproval,
  observability?: Observability,
  expectedAccountDigest?: string,
) {
  const request = ToolGatewayApprovalRequest.parse(input);
  let preparedCall: PreparedToolGatewayCall;
  try {
    await prepared.reauthorize?.();
    preparedCall = await prepared.toolGateway.prepareCall(
      {
        operationId: request.operationId,
        catalogDigest: request.catalogDigest,
        identity: request.identity,
        arguments: request.arguments,
        caller: { kind: "http", subjectId: grant.subjectId },
      },
      { transportMeta: { approvalConfirmed: true } },
    );
    // The caller says which account it showed. The approval below is bound to
    // this same preparation's account.
    if (
      expectedAccountDigest !== undefined &&
      expectedAccountDigest !== toolServerAccountDigest(prepared, request.identity.serverId)
    )
      throw new ToolGatewayCatalogStaleError();
  } catch (error) {
    throwWorkspaceToolGatewayHttpError(error);
  }
  if (
    preparedCall.approvalDecision !== "ask" &&
    !(preparedCall.approvalDecision === undefined && preparedCall.entry.approval === "human")
  ) {
    throw new HTTPException(422, { message: "tool_does_not_require_human_approval" });
  }
  const observation = startWorkspaceToolGatewayObservation(observability, {
    adapter: "http",
    operation: "approval",
    source: preparedCall.entry.source,
  });
  const approvalToken = `ogta_${randomBytes(32).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + 5 * 60_000);
  try {
    await prepared.reauthorize?.();
    await issueApproval(db, {
      tokenHash: hashOpaqueValue(approvalToken),
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      operationId: request.operationId,
      catalogDigest: request.catalogDigest,
      identity: request.identity,
      argumentsDigest: digestCanonicalJson(request.arguments),
      approvalAuthorityDigest: preparedCall.approvalAuthorityDigest,
      expiresAt,
    });
  } catch (error) {
    if (error instanceof ToolGatewayApprovalRateLimitError) {
      observation.end("rate_limited");
      throw new HTTPException(429, { message: "tool_approval_rate_limited", cause: error });
    }
    if (error instanceof ToolGatewayApprovalOperationStartedError) {
      observation.end("failed");
      throw new ApiHttpError(409, {
        code: "conflict",
        message:
          "This tool operation may already have started and cannot be approved again. Reconcile its outcome before creating a new operation.",
        retryable: false,
        outcomeUnknown: true,
        details: {
          code: "tool_gateway_operation_already_started",
          operationId: request.operationId,
        },
      });
    }
    observation.end("failed");
    throw error;
  }
  observation.end("ok");
  return ToolGatewayApprovalResponse.parse({
    operationId: request.operationId,
    catalogDigest: request.catalogDigest,
    identity: preparedCall.entry.identity,
    approvalToken,
    expiresAt: expiresAt.toISOString(),
  });
}

function hashOpaqueValue(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function workspaceToolGatewayOutcome(error: unknown) {
  if (error instanceof ToolGatewayApprovalRequiredError) return "approval_required" as const;
  if (error instanceof ToolGatewayCatalogStaleError) return "catalog_stale" as const;
  if (error instanceof ToolGatewayInputValidationError) return "invalid_input" as const;
  if (error instanceof ToolGatewayToolNotFoundError) return "not_found" as const;
  return "failed" as const;
}

/** The callable catalog entry an MCP tool name (or a first-party alias) names. */
function workspaceToolGatewayMcpEntry<
  Entry extends { modelName: string; identity: { serverId: string } },
>(entries: readonly Entry[], name: string): Entry | undefined {
  const current = currentFirstPartyToolReference(name);
  return (
    entries.find((candidate) => candidate.modelName === name) ??
    (current === undefined
      ? undefined
      : entries.find(
          (candidate) =>
            candidate.modelName === current && candidate.identity.serverId === "opengeni",
        ))
  );
}

export function workspaceToolGatewayDeclarations(
  prepared: PreparedWorkspaceToolGateway,
): ToolGatewayDeclarationsResponse {
  const moduleSpecifier = "@opengeni/sdk";
  return ToolGatewayDeclarationsResponse.parse({
    catalogDigest: prepared.toolGatewayCatalog.digest,
    moduleSpecifier,
    source: generateToolGatewayDeclarations(prepared.toolGatewayCatalog, { moduleSpecifier }),
  });
}
