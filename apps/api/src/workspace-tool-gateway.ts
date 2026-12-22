import {
  isVerifiedDelegatedHumanAuthorization,
  knowledgeContextForGateway,
  outsideAgentReach,
  serviceConnectionCredentialReferences,
} from "@opengeni/core";
import { createHash, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { withSiteSessionOrigin } from "@opengeni/core";
import { nangoBackendsFor, nangoReplacedSocialProviders } from "@opengeni/core";
import { resolveSiteSessionOrigin } from "./site-session-origin";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { recordToolApproval } from "@opengeni/observability";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { IntegrationInvocationError } from "@opengeni/capabilities";
import { CODEX_APPS_MCP_SERVER_ID } from "@opengeni/codex";
import type { Settings } from "@opengeni/config";
import {
  FIRST_PARTY_MCP_TOOL_NAMES,
  EDITABLE_ARTIFACT_MCP_CODEMODE_PATHS,
  ToolGatewayCallRequest,
  ToolGatewayCallResponse,
  ToolGatewayApprovalRequest,
  ToolGatewayApprovalResponse,
  ToolGatewayDeclarationsResponse,
  toolPolicyActionName,
  isSecretReferenceError,
  type AccessGrant,
  type ToolAuthNeededPayload,
  type ToolGatewayIdentity,
  type ToolReviewContext,
  type ToolRef,
  type ToolGatewayTarget,
  currentFirstPartyToolIdentity,
  currentFirstPartyToolReference,
  firstPartyMcpToolAliasTarget,
} from "@opengeni/contracts";
import {
  availableMcpAccountBindings,
  buildApiIntegrationMcpServers,
  expandApiIntegrationAccountRoutes,
  expandMcpAccountRoutes,
  hasPermission,
  externalActorContinuationForAuthorization,
  isVerifiedOrganizationServiceAuthorization,
  externalContinuationCommitAuthorizer,
  requireResolvedAccessGrantAuthorization,
  codexAppsRequestAuthForDesignation,
  resolveCodexAppsDesignationForRun,
  resolveWorkspaceCatalogSettings,
  settingsWithEnabledCapabilityMcpServers,
  settingsWithEnabledCapabilityMcpServersForTargets,
  visibleMcpAccountConnectionsByIds,
  type AccessGrantAuthorization,
  type ApiRouteDeps,
  siteViewerForGrant,
} from "@opengeni/core";
import {
  buildConnectionTokenResolver,
  buildSlackApiRateLimiter,
  recordNangoUsageEvent,
  lockActiveExternalOrganizationKeyAuthority,
  withAccountRls,
  requireWorkspace,
  consumeToolGatewayApproval,
  getWorkspaceArtifactContentRef,
  issueToolGatewayApproval,
  ToolGatewayApprovalOperationStartedError,
  ToolGatewayApprovalRateLimitError,
  WorkspaceArtifactNotFoundError,
  listConnectorToolPermissionPolicies,
  projectConnectorToolPermission,
  resolveConnectorActionPolicy,
  connectorActionPolicyDecision,
  type ApiIntegrationRuntime,
  type Database,
  type EnabledMcpCapabilityServer,
} from "@opengeni/db";
import {
  ConnectionApprovalPreflightError,
  isMcpAccountParameterChoiceError,
  isMcpRequestNotSentError,
  isMcpServerUnreachableError,
  mcpServerNamespace,
  type LocalMcpServerRegistration,
  type PreparedWorkspaceToolGatewayTools,
  type ResolveConnectionCredentialInput,
  type ResolveConnectionCredentialResult,
  prepareWorkspaceToolGatewayTools,
  sessionMcpApprovalConnectionId,
} from "@opengeni/runtime/workspace-tool-gateway";
import {
  ToolGatewayApprovalRequiredError,
  ToolGatewayBlockedError,
  ToolGatewayCatalogStaleError,
  ToolGatewayInputValidationError,
  ToolGatewayToolNotFoundError,
  digestCanonicalJson,
  generateToolGatewayDeclarations,
  safeNamespaceSegment,
  projectToolGatewayPath,
  type PreparedToolGatewayCall,
  type ToolGatewayDefinition,
} from "@opengeni/tool-gateway";
import { HTTPException } from "hono/http-exception";

import { ApiHttpError } from "./http/api-error";
import { buildDocumentsMcpServer } from "./mcp/documents";
import { buildFilesMcpServer } from "./mcp/files";
import { buildOpenGeniMcpServer, resolveSlackBotToolAvailability } from "./mcp/server";
import {
  buildPersonalGitHubToolsServer,
  PERSONAL_GITHUB_TOOLS_SERVER_ID,
  readPersonalGitHubToolsAuthority,
  samePersonalGitHubToolsAuthority,
  withPersonalGitHubToolsServer,
  type PersonalGitHubToolsAuthority,
} from "./personal-github-tools";
import { startWorkspaceToolGatewayObservation } from "./workspace-tool-gateway-observability";
import {
  withSiteSecretContext,
  workspaceGatewaySecretArguments,
} from "./workspace-tool-gateway-secrets";
import { vaultProviderRegistryFor } from "./routes/vault-providers";
import type { TargetAuthorityFence } from "./workspace-tool-target-fence";
import {
  digestWorkspaceToolGatewayCatalogEntry,
  type WorkspaceToolGatewayCatalogAttestations,
} from "./workspace-tool-gateway-attestations";
import type { Observability } from "@opengeni/observability";
import {
  isPublishedSiteToolAuthorization,
  publishedSiteToolAuthority,
  type PublishedSiteToolAuthorization,
} from "./site-publishing/page-tool-authority";

export type WorkspaceToolGatewayAuthorization =
  | AccessGrantAuthorization
  | PublishedSiteToolAuthorization;

export type PreparedWorkspaceToolGateway = Pick<
  PreparedWorkspaceToolGatewayTools,
  "toolGateway" | "toolGatewayCatalog" | "close"
> & {
  toolGateway: NonNullable<PreparedWorkspaceToolGatewayTools["toolGateway"]>;
  toolGatewayCatalog: NonNullable<PreparedWorkspaceToolGatewayTools["toolGatewayCatalog"]>;
  reauthorize?: () => Promise<void>;
  /**
   * Servers that dropped out of this preparation because they could not be
   * reached (`PreparedAgentTools.unreachableMcpServers`), so a missing tool
   * on one of them is answered as "try again", not as a tool that isn't there.
   */
  unreachable?: ReadonlySet<string>;
  /**
   * The provider's own review of exact arguments (for Gmail, the message as it
   * would be sent), read through the same fenced connection. Empty when the
   * provider has none.
   */
  review?: (
    identity: ToolGatewayIdentity,
    args: Record<string, unknown>,
  ) => Promise<Partial<ToolReviewContext>>;
};

/**
 * A provider review that stopped because the account must first sign in again
 * or allow more access. `payload` is the connector's own typed auth-needed
 * report for that exact tool, raised while reading the review; nothing ran.
 */
export class ToolReviewAuthNeededError extends Error {
  constructor(readonly payload: ToolAuthNeededPayload) {
    super("tool review needs the account's sign-in or more access");
    this.name = "ToolReviewAuthNeededError";
  }
}

type WorkspaceSiteToolContext = {
  siteArtifactId: string;
  siteVersionId: string;
  identity: { serverId: string; toolName: string };
  /**
   * The declared identity that authorizes `identity` when the Site routed a
   * declared canonical connector to the viewer's own account
   * (`site-tool-routing.ts`). Server-derived, never a request field.
   */
  declaredIdentity?: { serverId: string; toolName: string };
};

type AuthorizeWorkspaceSiteTool = (
  db: ApiRouteDeps["db"],
  grant: AccessGrant,
  context: WorkspaceSiteToolContext,
) => Promise<void>;

export function grantUsesAttemptScopedMcp(grant: AccessGrant): boolean {
  return (
    grant.principalKind === "agent_attempt" ||
    grant.metadata?.delegated === true ||
    typeof grant.metadata?.sessionId === "string"
  );
}

export function requireWorkspaceToolGatewayGrant(grant: AccessGrant): void {
  if (
    grantUsesAttemptScopedMcp(grant) ||
    (grant.principalKind !== undefined && grant.principalKind !== "human_session")
  ) {
    throw new HTTPException(403, { message: "current-human tool access required" });
  }
}

export function requireWorkspaceToolGatewayAuthorization(
  authorization: WorkspaceToolGatewayAuthorization,
): AccessGrant {
  if (isPublishedSiteToolAuthorization(authorization)) return authorization.grant;
  const grant = requireResolvedAccessGrantAuthorization(
    authorization,
    authorization.grant.workspaceId,
  );
  if (isVerifiedOrganizationServiceAuthorization(authorization)) {
    if (grantUsesAttemptScopedMcp(grant))
      throw new HTTPException(403, {
        message: "service tool access cannot carry attempt authority",
      });
    return grant;
  }
  requireWorkspaceToolGatewayGrant(grant);
  if (
    !authorization.canonicalManagedHumanSession &&
    !authorization.canonicalLocalHumanSession &&
    !isVerifiedDelegatedHumanAuthorization(authorization) &&
    !externalActorContinuationForAuthorization(authorization)
  ) {
    throw new HTTPException(403, { message: "current-human tool access required" });
  }
  return grant;
}

/**
 * An approval capability records one person's consent to one call. A verified
 * organization service key may call tools, but there is no person behind it to
 * consent, so it cannot approve its own calls. A host approves as the verified
 * external actor whose approval UI it showed.
 */
export function requireWorkspaceToolApprovalAuthorization(
  authorization: WorkspaceToolGatewayAuthorization,
): AccessGrant {
  const grant = requireWorkspaceToolGatewayAuthorization(authorization);
  if (
    isPublishedSiteToolAuthorization(authorization) ||
    isVerifiedOrganizationServiceAuthorization(authorization)
  ) {
    throw new HTTPException(403, { message: "tool approval requires a person" });
  }
  // A coding agent connected as the person asks; the person decides, in the
  // Opengeni app. Its retry then claims the stored approval.
  if (outsideAgentReach(grant)) {
    throw new HTTPException(403, {
      message:
        "Connected agents can't approve tool calls. The person approves this call in Opengeni, from the link tool_call returned.",
    });
  }
  return grant;
}

export async function prepareWorkspaceToolGateway(
  routeDeps: ApiRouteDeps,
  authorization: WorkspaceToolGatewayAuthorization,
  options: {
    /**
     * Prepare only these exact (account-qualified) identities. Servers outside
     * them are never constructed, credentialed, connected, or listed; the
     * resulting catalog and digest describe only this subset.
     */
    allowedIdentities?: readonly ToolGatewayIdentity[];
  } & WorkspaceToolGatewayPreparationOptions = {},
): Promise<PreparedWorkspaceToolGateway> {
  const grant = requireWorkspaceToolGatewayAuthorization(authorization);
  if (isPublishedSiteToolAuthorization(authorization)) {
    const site = publishedSiteToolAuthority(authorization);
    // A former first-party name (site_*) stands for the current tool (app_*),
    // whether the page declared it, targets it or lists it.
    const same = (left: ToolGatewayIdentity, right: ToolGatewayIdentity) => {
      const a = currentFirstPartyToolIdentity(left);
      const b = currentFirstPartyToolIdentity(right);
      return a.serverId === b.serverId && a.toolName === b.toolName;
    };
    const allowed = site.requestedTools
      .map(currentFirstPartyToolIdentity)
      .filter(
        (identity) =>
          !options.allowedIdentities ||
          options.allowedIdentities.some((item) => same(item, identity)),
      );
    // A declared canonical identity runs on the viewer's own account route.
    const route = options.siteRoute;
    if (
      route &&
      options.target &&
      "identity" in options.target &&
      same(route.identity, options.target.identity) &&
      site.requestedTools.some((identity) => same(identity, route.declaredIdentity)) &&
      !allowed.some((identity) => same(identity, route.identity))
    )
      allowed.push(route.identity);
    // Targeted preparation replaces its allowlist with the target. It must be
    // an exact declared identity first; paths are resolved by the Site adapter.
    const target = options.target;
    if (target && (!("identity" in target) || !allowed.some((item) => same(item, target.identity))))
      throw new HTTPException(403, { message: "site_tool_not_authorized" });
    await site.reauthorize();
    // No organization authority here: a chat or schedule a Site creates gets
    // no organization powers (none of its agent sets hold any).
    const prepared = await prepareWorkspaceToolGatewayForGrantInternal(
      routeDeps,
      grant,
      allowed,
      site.reauthorize,
      options,
    );
    try {
      await site.reauthorize();
    } catch (error) {
      await prepared.close().catch(() => undefined);
      throw error;
    }
    return { ...prepared, reauthorize: site.reauthorize };
  }
  if (options.fence) {
    // The fence owns live caller authority for a targeted request: admission
    // ran before preparation, and each physical request evaluates it once.
    return await prepareWorkspaceToolGatewayForGrantInternal(
      routeDeps,
      grant,
      options.allowedIdentities,
      undefined,
      options,
      authorization,
    );
  }
  const external = externalActorContinuationForAuthorization(authorization);
  const reauthorizeExternal = externalContinuationCommitAuthorizer(authorization);
  const service = isVerifiedOrganizationServiceAuthorization(authorization);
  const scope = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
  };
  const permissions = [...grant.permissions];
  const reauthorize =
    external || service
      ? async () => {
          await withAccountRls(routeDeps.db, scope.accountId, async (tx) => {
            if (reauthorizeExternal) await reauthorizeExternal(tx);
            else {
              const live = await lockActiveExternalOrganizationKeyAuthority(
                tx,
                scope.accountId,
                scope.subjectId.slice("api_key:".length),
                scope.workspaceId,
              );
              const workspace = await requireWorkspace(tx, scope.workspaceId);
              if (
                !live ||
                permissions.some(
                  (permission) => !hasPermission(live.permissions, permission, live.permissionMode),
                ) ||
                workspace.accountId !== scope.accountId ||
                workspace.kind !== "shared"
              )
                throw new HTTPException(403, { message: "service gateway authority changed" });
            }
          });
        }
      : undefined;
  const reauthorizeCaller = async () => {
    options.signal?.throwIfAborted();
    await options.reauthorize?.();
    await reauthorize?.();
  };
  await reauthorizeCaller();
  const prepared = await prepareWorkspaceToolGatewayForGrantInternal(
    routeDeps,
    grant,
    options.allowedIdentities,
    reauthorizeCaller,
    options,
    authorization,
  );
  try {
    await reauthorizeCaller();
  } catch (error) {
    await prepared.close().catch(() => undefined);
    throw error;
  }
  return {
    ...prepared,
    reauthorize: async () => {
      await reauthorizeCaller();
      await prepared.reauthorize?.();
    },
  };
}

/**
 * Bounded caller scope for catalog attestations. It binds the exact caller,
 * actor class, and permission set; attestations still grant no authority.
 */
export function workspaceToolGatewayAttestationScope(
  authorization: AccessGrantAuthorization,
): string {
  const grant = authorization.grant;
  const external = externalActorContinuationForAuthorization(authorization);
  return digestCanonicalJson({
    version: 1,
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    principalKind: grant.principalKind ?? null,
    permissions: [...new Set(grant.permissions)].sort(),
    actor: isVerifiedOrganizationServiceAuthorization(authorization)
      ? "service"
      : external
        ? { external: digestCanonicalJson(external) }
        : "human",
  });
}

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

/** Prepare one complete current-caller catalog and remember its content-free attestation. */
export async function prepareAttestedWorkspaceToolGateway(
  routeDeps: ApiRouteDeps,
  authorization: AccessGrantAuthorization,
  attestations: WorkspaceToolGatewayCatalogAttestations | undefined,
  prepare: typeof prepareWorkspaceToolGateway = prepareWorkspaceToolGateway,
): Promise<PreparedWorkspaceToolGateway> {
  // Listing only: a remote server that fails is left out of the list.
  const prepared = await prepare(routeDeps, authorization, { listing: true });
  attestations?.record(
    workspaceToolGatewayAttestationScope(authorization),
    prepared.toolGatewayCatalog,
  );
  return prepared;
}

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

export async function prepareMcpOAuthWorkspaceToolGateway(
  routeDeps: ApiRouteDeps,
  grant: AccessGrant,
  allowedIdentities: readonly { serverId: string; toolName: string }[],
  options: WorkspaceToolGatewayPreparationOptions = {},
): Promise<PreparedWorkspaceToolGateway> {
  if (grant.metadata?.mcpOAuth !== true || grant.principalKind !== "human_session") {
    throw new HTTPException(403, { message: "MCP OAuth authority is invalid" });
  }
  return await prepareWorkspaceToolGatewayForGrant(routeDeps, grant, allowedIdentities, options);
}

export async function prepareWorkspaceToolGatewayForGrant(
  routeDeps: ApiRouteDeps,
  grant: AccessGrant,
  allowedIdentities?: readonly { serverId: string; toolName: string }[],
  options: WorkspaceToolGatewayPreparationOptions = {},
): Promise<PreparedWorkspaceToolGateway> {
  return await prepareWorkspaceToolGatewayForGrantInternal(
    routeDeps,
    grant,
    allowedIdentities,
    undefined,
    options,
  );
}

export type WorkspaceToolGatewayPreparationOptions = {
  target?: ToolGatewayTarget;
  signal?: AbortSignal;
  /**
   * Trusted (never a request-body field): this preparation only lists tools
   * (catalog, declarations, MCP tools/list, the MCP consent screen). A remote
   * MCP server that fails to connect is left out of the list instead of
   * failing it.
   */
  listing?: boolean;
  /**
   * Trusted (never a request-body field): the server of the one tool this
   * preparation calls or approves. Every other remote server only shapes the
   * catalog, so one that fails is left out, as in a listing; this server stays
   * required, so a call to a server that is down still reports its failure.
   * An id that names no configured server keeps every server required.
   */
  callServerId?: string;
  /**
   * Trusted: the tool names one MCP request calls (`tools/call`), as the
   * request wrote them. A remote server whose namespace could own one of them
   * stays required; every other one is left out when it fails, as in a
   * listing. A misspelled name therefore answers "tool not found".
   */
  calledToolNames?: readonly string[];
  /** Trusted transport callback, never a request-body field. */
  reauthorize?: () => Promise<void>;
  /**
   * Trusted per-request live fence of a targeted or manifest request (never a
   * request-body field). Required with `target`; replaces `reauthorize`.
   */
  fence?: TargetAuthorityFence;
  /**
   * Settings visible to first-party (opengeni/files/docs) tool handlers.
   * `prepared` (default, MCP OAuth): the identity-narrowed server set.
   * `caller`: the complete caller-authorized set, so a target-only call
   * executes exactly as it would from the complete gateway.
   */
  firstPartySettings?: "prepared" | "caller";
  /**
   * Trusted Site routing of `target` (never a request-body field): the
   * viewer's own account route and the declared identity that authorizes it.
   */
  siteRoute?: {
    identity: ToolGatewayIdentity;
    declaredIdentity: ToolGatewayIdentity;
  };
};

/** Keep live caller authority independent of native connection acquisition and refresh. */
export function withWorkspaceConnectionAuthorization(
  resolve: ReturnType<typeof buildConnectionTokenResolver>,
  reauthorize?: () => Promise<void>,
): ReturnType<typeof buildConnectionTokenResolver> {
  if (!reauthorize) return resolve;
  return async (input) => {
    await reauthorize();
    const result = await resolve(input);
    await reauthorize();
    if (result.status !== "ok") return result;
    return {
      ...result,
      authorizeProviderRequest: async () => {
        try {
          await reauthorize();
          const allowed = result.authorizeProviderRequest
            ? await result.authorizeProviderRequest()
            : true;
          await reauthorize();
          return allowed;
        } catch {
          return false;
        }
      },
    };
  };
}

/**
 * Credential boundary of a fenced targeted request. Before an execution-mode
 * resolve (which may refresh a token or record use) only the live caller is
 * checked. The returned hook runs immediately before one physical provider
 * request: the native hook, then (targeted) a non-refreshing native preflight
 * that must still name the same connection version, then one full fence
 * evaluation, the hook's last step. A hook retained past the request scope
 * reads nothing.
 */
export function withTargetFenceConnectionAuthorization(
  resolve: ReturnType<typeof buildConnectionTokenResolver>,
  fence: Pick<TargetAuthorityFence, "caller" | "allows" | "assertOpen">,
  options: { preflight: boolean },
): ReturnType<typeof buildConnectionTokenResolver> {
  return async (input) => {
    await fence.caller();
    const result = await resolve(input);
    if (result.status !== "ok") return result;
    return {
      ...result,
      authorizeProviderRequest: async () => {
        try {
          fence.assertOpen();
          if (result.authorizeProviderRequest && !(await result.authorizeProviderRequest()))
            return false;
          if (options.preflight) {
            const live = await resolve({
              ...input,
              forceRefresh: false,
              credentialResolutionMode: "preflight",
            });
            if (
              live.status !== "ok" ||
              live.connectionId !== result.connectionId ||
              live.connectionVersion !== result.connectionVersion ||
              (live.authorizeProviderRequest && !(await live.authorizeProviderRequest()))
            )
              return false;
          }
        } catch {
          return false;
        }
        return await fence.allows();
      },
    };
  };
}

/**
 * The API integration routes a targeted fence compares between preparation
 * and the provider request. `connectionLastUsedAt` is use tracking, not
 * authority: the credential resolve of the call itself stamps it between those
 * two reads, so a digest that covers it reports a changed route for every
 * call. The connection's status and authority generation stay compared.
 */
export function targetFenceIntegrationRoutes(
  routes: readonly ApiIntegrationRuntime[],
): Omit<ApiIntegrationRuntime, "connectionLastUsedAt">[] {
  return routes.map(({ connectionLastUsedAt: _lastUsedAt, ...route }) => route);
}

/**
 * The route part of a targeted fence. It reads only the rows that can produce
 * the selected servers (their capability installations and explicit claimants,
 * integrations with their runtime keys, the selected connections, and Codex
 * only for a Codex target) and feeds them through the same projections as
 * preparation. Any difference from the prepared route denies.
 */
function workspaceToolGatewayTargetRouteCheck(input: {
  grant: AccessGrant;
  deploymentSettings: Settings;
  staticSettings: Settings;
  gatewaySettings: Settings;
  integrations: readonly ApiIntegrationRuntime[];
  capabilityServers: readonly EnabledMcpCapabilityServer[];
  accountBindings: Awaited<ReturnType<typeof availableMcpAccountBindings>>;
  bindingSource: Parameters<typeof availableMcpAccountBindings>[0]["source"];
  personalGitHub: PersonalGitHubToolsAuthority | null;
}): (db: Database, stop: AbortSignal) => Promise<void> {
  const { grant, gatewaySettings, bindingSource } = input;
  const gatewayServerIds = new Set(gatewaySettings.mcpServers.map((server) => server.id));
  const usesPersonalGitHub =
    input.personalGitHub !== null && gatewayServerIds.has(PERSONAL_GITHUB_TOOLS_SERVER_ID);
  const selectedBindings = input.accountBindings.filter((binding) =>
    gatewayServerIds.has(binding.serverId),
  );
  // Canonical connector ids plus the account route ids themselves: any row
  // that could produce, shadow or collide with the selected route is read.
  const serverIds = [
    ...new Set(
      gatewaySettings.mcpServers.flatMap((server) => [
        server.id,
        ...selectedBindings
          .filter((binding) => binding.serverId === server.id)
          .map((binding) => binding.canonicalServerId),
      ]),
    ),
  ];
  const capabilityIds = [
    ...new Set(
      input.capabilityServers
        .filter((server) => serverIds.includes(server.id))
        .map((server) => server.capabilityId),
    ),
  ];
  const connectionIds = (scope: "workspace" | "subject") =>
    selectedBindings
      .filter((binding) => binding.subjectScope === scope)
      .map((binding) => binding.connectionId);
  const integrationRoutes = (
    integrations: readonly ApiIntegrationRuntime[],
    bindings: typeof input.accountBindings,
  ) =>
    targetFenceIntegrationRoutes(
      expandApiIntegrationAccountRoutes({
        integrations,
        bindings,
        tools: allGatewayToolRefs(gatewaySettings),
      }),
    );
  const expectedServers = digestCanonicalJson(gatewaySettings.mcpServers);
  const expectedIntegrations = digestCanonicalJson(
    integrationRoutes(input.integrations, input.accountBindings),
  );
  const changed = () => new HTTPException(403, { message: "tool_access_changed" });
  return async (db, stop) => {
    let currentIntegrations: readonly ApiIntegrationRuntime[] = [];
    const currentSettings = await settingsWithEnabledCapabilityMcpServersForTargets(
      db,
      grant.workspaceId,
      input.staticSettings,
      {
        subjectId: grant.subjectId,
        accountId: grant.accountId,
        serverIds,
        capabilityIds,
        onResolvedApiIntegrations: (items) => {
          currentIntegrations = items;
        },
        signal: stop,
      },
    );
    stop.throwIfAborted();
    const connections = await visibleMcpAccountConnectionsByIds(db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      source: bindingSource,
      workspaceConnectionIds: connectionIds("workspace"),
      personalConnectionIds: connectionIds("subject"),
    });
    // Reads nothing more: the selected connections are supplied.
    const currentBindings = await availableMcpAccountBindings({
      db,
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      settings: currentSettings,
      tools: allGatewayToolRefs(currentSettings),
      source: bindingSource,
      connections,
    });
    // The caller's own Your GitHub, still the same connection and grant.
    const currentPersonalGitHub = usesPersonalGitHub
      ? await readPersonalGitHubToolsAuthority(db, input.deploymentSettings, grant)
      : null;
    stop.throwIfAborted();
    if (
      usesPersonalGitHub &&
      !samePersonalGitHubToolsAuthority(currentPersonalGitHub, input.personalGitHub)
    )
      throw changed();
    let currentServers: string;
    let currentIntegrationRoutes: string;
    try {
      const currentRoutes = expandMcpAccountRoutes({
        settings: currentSettings,
        tools: allGatewayToolRefs(currentSettings),
        bindings: currentBindings,
      });
      currentServers = digestCanonicalJson(
        workspaceToolGatewaySettingsForGrant(
          withPersonalGitHubToolsServer(currentRoutes.settings, currentPersonalGitHub),
          grant,
        ).mcpServers.filter((server) => gatewayServerIds.has(server.id)),
      );
      currentIntegrationRoutes = digestCanonicalJson(
        integrationRoutes(currentIntegrations, currentBindings),
      );
    } catch {
      // A route that can no longer be expanded is a changed route.
      throw changed();
    }
    if (currentServers !== expectedServers || currentIntegrationRoutes !== expectedIntegrations)
      throw changed();
  };
}

async function prepareWorkspaceToolGatewayForGrantInternal(
  routeDeps: ApiRouteDeps,
  grant: AccessGrant,
  allowedIdentities?: readonly { serverId: string; toolName: string }[],
  reauthorize?: () => Promise<void>,
  options: WorkspaceToolGatewayPreparationOptions = {},
  // The caller's resolved authorization: first-party tools use it only to
  // prove organization powers a chat or schedule they create gives its agent.
  organizationAuthority?: AccessGrantAuthorization,
): Promise<PreparedWorkspaceToolGateway> {
  const catalogSourceSettings = routeDeps.catalogSourceSettings ?? routeDeps.settings;
  // Remote tools do not consume the model catalog. First-party handlers keep
  // the complete caller model/settings context (not a narrowed provider view).
  const targetNamespace =
    options.target &&
    ("identity" in options.target ? options.target.identity.serverId : options.target.path[0]);
  const needsModelContext =
    !targetNamespace || ["opengeni", "docs", "files", "artifacts"].includes(targetNamespace);
  const resolvedCatalog = needsModelContext
    ? await resolveWorkspaceCatalogSettings(routeDeps.db, catalogSourceSettings, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
      })
    : { settings: catalogSourceSettings };
  let integrations: readonly ApiIntegrationRuntime[] = [];
  let capabilityServers: readonly EnabledMcpCapabilityServer[] = [];
  // One designation read serves the catalog overlay and the Apps request
  // authentication below (every Apps request is rechecked by the database).
  let codexAppsDesignationRead: ReturnType<typeof resolveCodexAppsDesignationForRun> | null = null;
  const codexAppsDesignationForGrant = () =>
    (codexAppsDesignationRead ??= resolveCodexAppsDesignationForRun(
      routeDeps.db,
      grant.workspaceId,
      { accountId: grant.accountId },
    ));
  const settings = await settingsWithEnabledCapabilityMcpServers(
    routeDeps.db,
    grant.workspaceId,
    resolvedCatalog.settings,
    {
      subjectId: grant.subjectId,
      onResolvedApiIntegrations: (resolved) => {
        integrations = resolved;
      },
      onResolvedCapabilityServers: (resolved) => {
        capabilityServers = resolved;
      },
      ...(resolvedCatalog.settings.codexConnectedAppsEnabled
        ? { codexApps: codexAppsDesignationForGrant() }
        : {}),
    },
  );
  // Transport admission has already verified the current caller. A service
  // receives workspace accounts only; human transports use their exact subject.
  const bindingSource: Parameters<typeof availableMcpAccountBindings>[0]["source"] =
    grant.principalKind === "service" || grant.principalKind === "api_key"
      ? { kind: "none" }
      : { kind: "subject", accountId: grant.accountId, subjectId: grant.subjectId };
  const accountBindings = await availableMcpAccountBindings({
    db: routeDeps.db,
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    settings,
    tools: allGatewayToolRefs(settings),
    source: bindingSource,
  });
  const accountRoutes = expandMcpAccountRoutes({
    settings,
    tools: allGatewayToolRefs(settings),
    bindings: accountBindings,
  });
  // Your GitHub tools run on the caller's own connection, when they have one
  // with All my repositories (read only when this request may use them).
  // A configured server never takes the reserved id (as in a turn); if one
  // does, it stays as configured and Your GitHub isn't added.
  const personalGitHub =
    !accountRoutes.settings.mcpServers.some(
      (server) => server.id === PERSONAL_GITHUB_TOOLS_SERVER_ID,
    ) &&
    (!targetNamespace || targetNamespace === PERSONAL_GITHUB_TOOLS_SERVER_ID) &&
    (!allowedIdentities ||
      allowedIdentities.some((identity) => identity.serverId === PERSONAL_GITHUB_TOOLS_SERVER_ID))
      ? await readPersonalGitHubToolsAuthority(routeDeps.db, routeDeps.settings, grant)
      : null;
  const routedSettings = withPersonalGitHubToolsServer(accountRoutes.settings, personalGitHub);
  const callerSettings = workspaceToolGatewaySettingsForGrant(routedSettings, grant);
  const targetServerId = options.target
    ? workspaceToolGatewayTargetServer(callerSettings, options.target)
    : undefined;
  if (options.target && "identity" in options.target) allowedIdentities = [options.target.identity];
  // OAuth/Site identities are account-qualified. Intersect only after expansion;
  // canonical connector IDs are never aliases for an account's execution route.
  const gatewaySettings = workspaceToolGatewaySettingsForGrant(
    targetServerId
      ? {
          ...routedSettings,
          mcpServers: routedSettings.mcpServers.filter((server) => server.id === targetServerId),
        }
      : routedSettings,
    grant,
    allowedIdentities,
  );
  const gatewayServerIds = new Set(gatewaySettings.mcpServers.map((server) => server.id));
  const fence = options.fence;
  // Targeted preparation is always fenced: its live route and policy checks
  // exist only as fence parts. Frozen attempt/Codemode decisions and the
  // complete gateway retain their existing lifecycle semantics.
  if (options.target && !fence) throw new Error("targeted tool preparation requires a live fence");
  if (fence && options.target)
    fence.setRoute(
      workspaceToolGatewayTargetRouteCheck({
        grant,
        deploymentSettings: routeDeps.settings,
        staticSettings: resolvedCatalog.settings,
        gatewaySettings,
        integrations,
        capabilityServers,
        accountBindings,
        bindingSource,
        personalGitHub,
      }),
    );
  const firstPartySettings =
    options.firstPartySettings === "caller" && (allowedIdentities || options.target)
      ? callerSettings
      : gatewaySettings;
  const deps = { ...routeDeps, catalogSourceSettings, settings: firstPartySettings };
  // A shared service connection's vault references resolve with the
  // connection's own reach, whoever calls (a person, an app, a sync).
  const nativeResolveConnection = buildConnectionTokenResolver(
    routeDeps.db,
    gatewaySettings,
    undefined,
    {
      resolveCredentialReferences: serviceConnectionCredentialReferences({
        db: routeDeps.db,
        settings: routeDeps.settings,
        providers: (workspaceId) =>
          vaultProviderRegistryFor(routeDeps, { workspaceId, subjectId: null }),
      }),
    },
  );
  // A person's own account may live in the workspace it was added in and be
  // turned on here ("Use it here"). Its credential is read where it lives,
  // exactly as an accepted turn reads it. Only the caller's own routed
  // accounts qualify: the bindings above are the caller's turned-on logins,
  // and the fence re-reads them before every provider request.
  const ownAccountHomes = ownAccountHomeWorkspaces(accountBindings, grant);
  const callerConnectionRequest = (
    input: ResolveConnectionCredentialInput,
  ): ResolveConnectionCredentialInput => {
    if (input.connectionRef.subjectScope !== "subject") return input;
    const home = input.connectionRef.connectionId
      ? ownAccountHomes.get(input.connectionRef.connectionId)
      : undefined;
    return { ...input, subjectId: grant.subjectId, ...(home ? { workspaceId: home } : {}) };
  };
  const resolveConnection = fence
    ? withTargetFenceConnectionAuthorization(nativeResolveConnection, fence, {
        preflight: options.target !== undefined,
      })
    : withWorkspaceConnectionAuthorization(nativeResolveConnection, reauthorize);
  // The runtime's guarded transport runs this before every remote MCP request.
  // Connection-broker requests are already fenced by their credential hook, so
  // only Codex Apps and connectors without a connection reference (the
  // runtime's own routing rule, widened to every Codex id) evaluate it here.
  const authorizeTransportRequest = fence
    ? gatewaySettings.mcpServers.some(
        (server) => server.id === CODEX_APPS_MCP_SERVER_ID || !server.connectionRef,
      )
      ? async () => await fence.full()
      : async () => fence.assertOpen()
    : reauthorize;
  const resolveCredential = async (
    input: ResolveConnectionCredentialInput,
  ): Promise<ResolveConnectionCredentialResult> =>
    await resolveConnection(callerConnectionRequest(input));
  // Read once per gateway request: a backend flip reaches the next request.
  const nangoBackends = await nangoBackendsFor(routeDeps.db, routeDeps.settings);
  const firstPartyServers = await Promise.all([
    ...(gatewayServerIds.has("opengeni")
      ? [
          // Read alongside the other first-party servers, not before them.
          resolveSlackBotToolAvailability(routeDeps.db, grant).then((slackBotAvailable) =>
            inMemoryMcpRegistration(
              "opengeni",
              buildOpenGeniMcpServer(deps, grant, {
                slackBotAvailable,
                nangoReplacedSocialProviders: nangoReplacedSocialProviders(nangoBackends),
                organizationAuthority,
              }),
            ),
          ),
        ]
      : []),
    ...(gatewayServerIds.has("files")
      ? [inMemoryMcpRegistration("files", buildFilesMcpServer(deps, grant))]
      : []),
    ...(gatewayServerIds.has("docs") && hasPermission(grant.permissions, "documents:search")
      ? [
          inMemoryMcpRegistration(
            "docs",
            buildDocumentsMcpServer(
              routeDeps.db,
              grant.accountId,
              grant.workspaceId,
              routeDeps.getDocumentServices(),
              {
                knowledge: await knowledgeContextForGateway(routeDeps, grant),
                settings: firstPartySettings,
                observability: routeDeps.observability,
              },
            ),
          ),
        ]
      : []),
  ]);
  const apiIntegrationServers = buildApiIntegrationMcpServers({
    settings: gatewaySettings,
    integrations: expandApiIntegrationAccountRoutes({
      integrations,
      bindings: accountBindings,
      tools: allGatewayToolRefs(gatewaySettings),
    }),
    authority: {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initiatingSubjectId: grant.subjectId,
    },
    resolveCredential: async (input) => await resolveConnection(callerConnectionRequest(input)),
  });
  // Legacy designation without a Codex cutover row; the core designation
  // (rechecked by the database on every request) with an enabled cutover;
  // none with a disabled cutover.
  const codexAppsDesignation = gatewayServerIds.has("codex_apps")
    ? await codexAppsDesignationForGrant()
    : null;
  const codexAppsAuth = codexAppsDesignation
    ? codexAppsRequestAuthForDesignation(
        routeDeps.db,
        settings,
        grant.workspaceId,
        codexAppsDesignation,
      )
    : undefined;
  const personalGitHubServers =
    personalGitHub && gatewayServerIds.has(PERSONAL_GITHUB_TOOLS_SERVER_ID)
      ? [
          buildPersonalGitHubToolsServer({
            db: routeDeps.db,
            settings: routeDeps.settings,
            grant,
            authority: personalGitHub,
            resolveCredential: async (request) =>
              await resolveConnection(callerConnectionRequest(request)),
            ...(routeDeps.githubPersonalFetch ? { fetchImpl: routeDeps.githubPersonalFetch } : {}),
          }),
        ]
      : [];
  const localMcpServers = [
    ...firstPartyServers,
    ...apiIntegrationServers,
    ...personalGitHubServers,
  ];
  const policyTargets = new Map(
    gatewaySettings.mcpServers.map((config) => {
      // Your GitHub's choices are the person's GitHub action choices for that
      // connection (Settings, GitHub), exactly as in their chats.
      if (config.id === PERSONAL_GITHUB_TOOLS_SERVER_ID && personalGitHub)
        return [
          config.id,
          {
            connectionId: personalGitHub.connectionId,
            serverId: PERSONAL_GITHUB_TOOLS_SERVER_ID,
            policyWorkspaceId: grant.workspaceId,
          },
        ] as const;
      const binding = accountBindings.find((candidate) => candidate.serverId === config.id);
      return [
        config.id,
        {
          connectionId:
            binding?.connectionId ??
            config.connectionRef?.connectionId ??
            sessionMcpApprovalConnectionId(config.id, config.url),
          serverId: binding?.canonicalServerId ?? config.id,
          // A personal login's choices are kept where it was connected and
          // follow it everywhere, as for a turn (`connectorActionPolicySnapshotForTurn`).
          policyWorkspaceId:
            binding?.subjectScope === "subject" ? binding.originWorkspaceId : grant.workspaceId,
        },
      ] as const;
    }),
  );
  const policiesByServer = new Map(
    await Promise.all(
      [...policyTargets].map(
        async ([id, target]) =>
          [
            id,
            await listConnectorToolPermissionPolicies(routeDeps.db, {
              ...grant,
              workspaceId: target.policyWorkspaceId,
              connectionId: target.connectionId,
            }),
          ] as const,
      ),
    ),
  );
  const recommendations = new Map<string, "allow" | "ask">();
  // Connectors report "sign in again" or "allow more access" through their
  // typed auth-needed hook; a review that stops on one says which.
  const authNeeded: ToolAuthNeededPayload[] = [];
  const prepared = await prepareWorkspaceToolGatewayTools(
    gatewaySettings,
    workspaceToolGatewayPreparationRefs(gatewaySettings, {
      listing: options.listing === true,
      ...(options.callServerId === undefined ? {} : { callServerId: options.callServerId }),
      ...(options.calledToolNames === undefined
        ? {}
        : { calledToolNames: options.calledToolNames }),
    }),
    {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      onAuthNeeded: (payload) => {
        authNeeded.push(payload);
      },
      ...(options.signal ? { requestSignal: options.signal } : {}),
      ...(authorizeTransportRequest ? { authorizeProviderRequest: authorizeTransportRequest } : {}),
      // A person may confirm an approval-required connection tool here, so
      // every connection-backed server gets the non-refreshing preflight.
      connectionApprovalPreflight: true,
      credentialSubjectId: grant.subjectId,
      nangoIntegrationDefinitions: new Map(
        [...nangoBackends].map(([key, integration]) => [key, integration.definition] as const),
      ),
      recordNangoUsage: (report) =>
        recordNangoUsageEvent(routeDeps.db, {
          ...report,
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: grant.subjectId,
        }),
      mcpAccountLabels: accountRoutes.accountLabels,
      resolveCredential,
      slackRateLimit: buildSlackApiRateLimiter(routeDeps.db, gatewaySettings),
      localMcpServers,
      ...(codexAppsAuth ? { codexAppsAuth } : {}),
      workspaceToolGateway: {
        resolveArguments: workspaceGatewaySecretArguments({
          db: routeDeps.db,
          settings: gatewaySettings,
          grant,
          providersForSubject: (subjectId, site) =>
            vaultProviderRegistryFor(routeDeps, {
              workspaceId: grant.workspaceId,
              subjectId,
              ...(site ? { executionContext: { siteId: site.siteId } } : {}),
            }),
        }),
        mapDefinition: (definition) => {
          // Raw/local providers have no native credential revision. The legacy
          // gateway fallback binds the whole public catalog, including Ask/Allow
          // presentation. Targeted approvals instead use the runtime's existing
          // executable authority plus the exact selected configuration already
          // fenced by the target route check. Never replace adapter authority.
          if (options.target && definition.approvalAuthorityDigest === undefined) {
            const config = gatewaySettings.mcpServers.find(
              (server) => server.id === definition.identity.serverId,
            );
            if (!config || !definition.effectAuthorityDigest)
              throw new Error("target approval authority unavailable");
            definition = {
              ...definition,
              approvalAuthorityDigest: digestCanonicalJson({
                domain: "opengeni.target-tool-config-authority",
                version: 1,
                accountId: grant.accountId,
                workspaceId: grant.workspaceId,
                identity: definition.identity,
                effectAuthorityDigest: definition.effectAuthorityDigest,
                configuration: config,
              }),
            };
          }
          const recommendation = definition.approval === "human" ? "ask" : "allow";
          recommendations.set(workspaceToolGatewayIdentityKey(definition.identity), recommendation);
          const target = policyTargets.get(definition.identity.serverId);
          if (!target) return definition;
          const permission = projectConnectorToolPermission(
            policiesByServer.get(definition.identity.serverId) ?? [],
            {
              ...target,
              toolName: definition.identity.toolName,
              defaultDecision: recommendation,
            },
          );
          // The filter then hides a tool that still needs approval only when
          // its provider recommends Ask and it has no approval preflight. Its
          // execution still resolves the exact arguments.
          // A tool whose every action is blocked is refused on call; say so
          // in the catalog instead of listing it as allowed.
          const decision =
            permission.permission === "block" &&
            permission.actionPermissions.every((action) => action.permission === "block")
              ? "block"
              : permission.approvalRequired
                ? "ask"
                : "allow";
          return {
            ...definition,
            approval: permission.approvalRequired ? "human" : "policy",
            permission: { decision, fromSetting: permission.source !== "recommended" },
          };
        },
        resolveApproval: async ({ call, entry }) => {
          const defaultDecision =
            recommendations.get(workspaceToolGatewayIdentityKey(entry.identity)) ??
            (entry.approval === "human" ? "ask" : "allow");
          const target = policyTargets.get(entry.identity.serverId);
          if (!target) return defaultDecision;
          const resolveSelectedPolicy = async (db: Database = routeDeps.db) =>
            resolveConnectorActionPolicy(
              await listConnectorToolPermissionPolicies(db, {
                ...grant,
                workspaceId: target.policyWorkspaceId,
                connectionId: target.connectionId,
              }),
              {
                ...target,
                toolName: entry.identity.toolName,
                defaultDecision,
                actionName: toolPolicyActionName(
                  entry.identity.toolName,
                  entry.inputSchema,
                  call.arguments,
                ),
              },
            );
          const resolved = await resolveSelectedPolicy();
          const decision = !resolved.managed
            ? defaultDecision
            : connectorActionPolicyDecision(resolved);
          recordToolApproval(decision, resolved.managed ? resolved.source : "default");
          // Only targeted current requests fence their decided action policy
          // live, at every later physical-request boundary of this call.
          if (fence && options.target)
            fence.setPolicy(async (db) => {
              const live = await resolveSelectedPolicy(db);
              const current = live.managed ? connectorActionPolicyDecision(live) : defaultDecision;
              if (current === "block") throw new ToolGatewayBlockedError();
              if (current === "ask" && decision !== "ask")
                throw new ToolGatewayApprovalRequiredError();
            });
          return decision;
        },
        filterDefinition: (definition) => {
          if (
            !workspaceToolGatewayDefinitionFilter(gatewaySettings, allowedIdentities, (identity) =>
              recommendations.get(workspaceToolGatewayIdentityKey(identity)),
            )(definition)
          )
            return false;
          const target = options.target;
          if (!target || "identity" in target) return true;
          const path = projectToolGatewayPath(definition);
          return (
            path.length === target.path.length &&
            path.every((part, index) => part === target.path[index])
          );
        },
      },
    },
  ).catch((error: unknown) => {
    // A server this preparation requires (the called tool's own server, or a
    // first-party one) could not be reached: nothing was sent, so say so
    // instead of failing with the raw transport error.
    if (!(error instanceof HTTPException) && isMcpServerUnreachableError(error))
      throw toolServerUnreachableError(error);
    throw error;
  });
  if (!prepared.toolGateway || !prepared.toolGatewayCatalog) {
    await prepared.close().catch(() => undefined);
    throw new Error("workspace tool gateway preparation did not produce a gateway");
  }
  if (options.signal?.aborted) {
    await prepared.close().catch(() => undefined);
    options.signal.throwIfAborted();
  }
  return {
    toolGateway: prepared.toolGateway,
    toolGatewayCatalog: prepared.toolGatewayCatalog,
    close: prepared.close,
    unreachable: prepared.unreachableMcpServers,
    review: async (identity, args) => {
      const server = prepared.mcpServers.find(
        (candidate) => (candidate as { registryId?: unknown }).registryId === identity.serverId,
      ) as
        | {
            reviewContext?: (
              toolName: string,
              args: Record<string, unknown>,
            ) => Promise<Partial<ToolReviewContext>>;
          }
        | undefined;
      // The route's own server is always prepared here; failing to find it
      // must not read as "this provider has no review".
      if (!server) throw new Error("tool review server unavailable");
      if (typeof server.reviewContext !== "function") return {};
      const before = authNeeded.length;
      try {
        return await server.reviewContext(identity.toolName, args);
      } catch (error) {
        const reported = authNeeded
          .slice(before)
          .find(
            (payload) =>
              payload.serverId === identity.serverId && payload.toolName === identity.toolName,
          );
        if (reported) throw new ToolReviewAuthNeededError(reported);
        throw error;
      }
    },
  };
}

/** Select one authorized connector without constructing any provider. */
export function workspaceToolGatewayTargetServer(
  settings: Pick<Settings, "mcpServers">,
  target: ToolGatewayTarget,
): string {
  if ("identity" in target) {
    if (settings.mcpServers.some((server) => server.id === target.identity.serverId))
      return target.identity.serverId;
  } else {
    const candidates = new Set(
      settings.mcpServers
        .filter((server) => safeNamespaceSegment(server.id) === target.path[0])
        .map((server) => server.id),
    );
    if (
      Object.values(EDITABLE_ARTIFACT_MCP_CODEMODE_PATHS).some(
        (path) =>
          path.length === target.path.length &&
          path.every((part, index) => part === target.path[index]),
      ) &&
      settings.mcpServers.some((server) => server.id === "opengeni")
    )
      candidates.add("opengeni");
    if (candidates.size === 1) return [...candidates][0]!;
  }
  throw new HTTPException(404, { message: "tool_unavailable" });
}

export function workspaceToolGatewayDefinitionFilter(
  settings: Pick<Settings, "allowedFirstPartyMcpTools">,
  allowedIdentities?: readonly ToolGatewayIdentity[],
  /** The provider's own Ask/Allow recommendation, before saved choices. */
  recommendedApproval?: (identity: ToolGatewayIdentity) => "ask" | "allow" | undefined,
): (definition: ToolGatewayDefinition) => boolean {
  const allowedFirstPartyTools = new Set<string>(
    settings.allowedFirstPartyMcpTools ?? FIRST_PARTY_MCP_TOOL_NAMES,
  );
  // A deployment allowlist written with a hidden alias allows the current tool.
  for (const name of [...allowedFirstPartyTools]) {
    const current = firstPartyMcpToolAliasTarget(name);
    if (current !== undefined) allowedFirstPartyTools.add(current);
  }
  // An identity frozen under a former first-party name keeps the current tool.
  const frozenIdentityKeys = allowedIdentities
    ? new Set(
        allowedIdentities.map((identity) =>
          workspaceToolGatewayIdentityKey(currentFirstPartyToolIdentity(identity)),
        ),
      )
    : null;
  return (definition) => {
    if (
      definition.identity.serverId === "opengeni" &&
      !allowedFirstPartyTools.has(definition.identity.toolName)
    ) {
      return false;
    }
    // `approval` is the effective one: the runtime maps saved Allow/Ask
    // choices before filtering, so a saved Allow keeps a recommended-Ask tool.
    // A saved Ask over a recommended Allow stays listed and answers
    // approval_required at call time instead of disappearing.
    if (
      definition.approval === "human" &&
      recommendedApproval?.(definition.identity) !== "allow" &&
      definition.requiresProviderPreflight === true &&
      !definition.preflightCall
    ) {
      return false;
    }
    return frozenIdentityKeys?.has(workspaceToolGatewayIdentityKey(definition.identity)) ?? true;
  };
}

function workspaceToolGatewayIdentityKey(identity: ToolGatewayIdentity): string {
  return JSON.stringify([identity.serverId, identity.toolName]);
}

export function workspaceToolGatewaySettingsForGrant(
  settings: Settings,
  grant: AccessGrant,
  allowedIdentities?: readonly { serverId: string; toolName: string }[],
): Settings {
  const allowedServerIds = allowedIdentities
    ? new Set(allowedIdentities.map((identity) => identity.serverId))
    : null;
  return {
    ...settings,
    mcpServers: settings.mcpServers.filter((server) => {
      if (allowedServerIds && !allowedServerIds.has(server.id)) return false;
      if (server.id === "docs" && !hasPermission(grant.permissions, "documents:search")) {
        return false;
      }
      if (server.id === "files" && !hasPermission(grant.permissions, "files:read")) return false;
      return true;
    }),
  };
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

function catalogStaleHttpError(): ApiHttpError {
  return new ApiHttpError(409, {
    code: "conflict",
    message: "The workspace tool catalog changed; retry with the current catalog.",
    retryable: true,
    details: { code: "catalog_stale" },
  });
}

export function throwWorkspaceToolGatewayHttpError(error: unknown): never {
  if (error instanceof ToolGatewayCatalogStaleError) {
    throw catalogStaleHttpError();
  }
  if (error instanceof ToolGatewayToolNotFoundError) {
    throw new HTTPException(404, { message: error.code, cause: error });
  }
  if (error instanceof ToolGatewayInputValidationError) {
    // The same value-free summary the model sees: which properties are missing
    // or mistyped, never the submitted argument values.
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: error.message,
      retryable: false,
      details: {
        code: error.code,
        issues: error.issues,
        omittedIssueCount: error.omittedIssueCount,
      },
    });
  }
  if (error instanceof ToolGatewayApprovalRequiredError) {
    throw new HTTPException(409, { message: error.code, cause: error });
  }
  if (error instanceof ToolGatewayBlockedError) {
    // The message stays the bare code existing callers match on.
    throw new ApiHttpError(403, {
      code: "forbidden",
      message: error.code,
      retryable: false,
      outcomeUnknown: false,
      details: { code: "tool_blocked" },
    });
  }
  if (isMcpRequestNotSentError(error)) throw toolServerUnreachableError();
  if (isMcpAccountParameterChoiceError(error)) {
    // Nothing was sent; the message names the account's values to choose from.
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: error.message,
      retryable: false,
      outcomeUnknown: false,
      details: { code: "account_parameter_choice_required", parameter: error.parameter },
    });
  }
  if (error instanceof ConnectionApprovalPreflightError) {
    // Nothing reached the provider: the person's connection needs attention.
    throw new ApiHttpError(409, {
      code: "conflict",
      message: "Reconnect this account in Opengeni, then try again.",
      retryable: false,
      outcomeUnknown: false,
      details: { code: "tool_connection_needs_attention", reason: error.reason },
    });
  }
  if (isSecretReferenceError(error)) {
    // Nothing ran. The failures name references, never values.
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: error.message,
      retryable: false,
      details: {
        code: error.code,
        failures: error.failures.map((failure) => ({
          raw: failure.raw,
          code: failure.code,
          message: failure.message,
          ...(failure.candidates ? { candidates: failure.candidates } : {}),
        })),
      },
    });
  }
  if (error instanceof IntegrationInvocationError && error.outcome === "unknown") {
    throw new ApiHttpError(502, {
      code: "upstream_unavailable",
      message:
        "The integration call ended without a confirmed provider result. Inspect the external system before retrying.",
      retryable: false,
      outcomeUnknown: true,
      details: { code: "tool_outcome_unknown", providerCode: error.code },
    });
  }
  throw error;
}

/**
 * The tool's server could not be reached (connection refused, DNS failure, a
 * tunnel that is gone), and the call itself was never sent. Safe to retry.
 */
export function toolServerUnreachableError(cause?: unknown): ApiHttpError {
  return new ApiHttpError(503, {
    code: "upstream_unavailable",
    message: "The tool's server couldn't be reached. Nothing was sent; try again.",
    retryable: true,
    outcomeUnknown: false,
    details: { code: "tool_server_unreachable" },
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * A failure while executing a prepared call. A request that provably never
 * left is retryable; any other typed transport failure may have reached the
 * provider, so its outcome is unknown. Everything else keeps the ordinary
 * gateway mapping.
 */
export function throwWorkspaceToolGatewayExecuteError(error: unknown): never {
  if (isMcpRequestNotSentError(error)) throw toolServerUnreachableError();
  if (!(error instanceof HTTPException) && isMcpServerUnreachableError(error))
    throw new ApiHttpError(502, {
      code: "upstream_unavailable",
      message: "The tool call ended without a confirmed result. Reconcile before retrying.",
      retryable: false,
      outcomeUnknown: true,
      details: { code: "tool_outcome_unknown" },
    });
  throwWorkspaceToolGatewayHttpError(error);
}

/** A saved Site version, only when the caller can see the Site. */
export type WorkspaceSiteVersionResolver = (
  db: ApiRouteDeps["db"],
  grant: AccessGrant,
  artifactId: string,
  versionId: string,
) => Promise<{
  status: Awaited<ReturnType<typeof getWorkspaceArtifactContentRef>>["status"];
  version: Pick<
    Awaited<ReturnType<typeof getWorkspaceArtifactContentRef>>["version"],
    "id" | "requestedTools"
  >;
}>;

const resolveVisibleSiteVersion: WorkspaceSiteVersionResolver = async (
  db,
  grant,
  artifactId,
  versionId,
) =>
  await getWorkspaceArtifactContentRef(
    db,
    grant.workspaceId,
    await siteViewerForGrant(db, grant),
    artifactId,
    versionId,
  );

export async function requireWorkspaceSiteToolAuthorization(
  db: ApiRouteDeps["db"],
  grant: AccessGrant,
  context: WorkspaceSiteToolContext,
  resolveVersion: WorkspaceSiteVersionResolver = resolveVisibleSiteVersion,
): Promise<void> {
  try {
    const { status, version } = await resolveVersion(
      db,
      grant,
      context.siteArtifactId,
      context.siteVersionId,
    );
    const declared = currentFirstPartyToolIdentity(context.declaredIdentity ?? context.identity);
    const requested = version.requestedTools
      .map(currentFirstPartyToolIdentity)
      .some(
        (identity) =>
          identity.serverId === declared.serverId && identity.toolName === declared.toolName,
      );
    if (status !== "active" || version.id !== context.siteVersionId || !requested) {
      throw new HTTPException(403, { message: "site_tool_not_authorized" });
    }
  } catch (error) {
    if (error instanceof WorkspaceArtifactNotFoundError) {
      throw new HTTPException(403, { message: "site_tool_not_authorized" });
    }
    throw error;
  }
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

export function allGatewayToolRefs(settings: Settings): ToolRef[] {
  return settings.mcpServers.map((server) => ({
    kind: "mcp" as const,
    id: server.id,
    ...(server.connectionRef ? { optional: true } : {}),
  }));
}

const FIRST_PARTY_GATEWAY_SERVER_IDS: ReadonlySet<string> = new Set(["opengeni", "files", "docs"]);

/**
 * The tools the gateway connects. A listing (catalog, declarations) shows
 * what it can reach: a remote server that fails to connect (a custom MCP
 * server that is down or whose host no longer resolves) is left out, as a
 * turn leaves it out, instead of failing every app's tool list. A call needs
 * only its own server (`callServerId`, or the servers whose namespace could
 * own a called MCP tool name): the others are left out the same way, so a
 * dead server never fails calls to healthy tools. A preparation that names
 * none of these, or a `callServerId` that matches no server, keeps every
 * server required, and first-party servers stay required everywhere.
 */
export function workspaceToolGatewayPreparationRefs(
  settings: Settings,
  scope: { listing?: boolean; callServerId?: string; calledToolNames?: readonly string[] } = {},
): ToolRef[] {
  const refs = allGatewayToolRefs(settings);
  const { callServerId, calledToolNames } = scope;
  const callScoped =
    (callServerId !== undefined && refs.some((ref) => ref.id === callServerId)) ||
    calledToolNames !== undefined;
  if (scope.listing !== true && !callScoped) return refs;
  const required = (id: string) => {
    if (scope.listing === true) return false;
    if (id === callServerId) return true;
    const prefix = `${mcpServerNamespace(id).namespace}__`;
    return calledToolNames?.some((name) => name.startsWith(prefix)) === true;
  };
  return refs.map((ref) =>
    FIRST_PARTY_GATEWAY_SERVER_IDS.has(ref.id) || required(ref.id)
      ? ref
      : { ...ref, optional: true },
  );
}

/** The tool names an MCP request calls (`tools/call`); empty when it only lists. */
export async function mcpRequestCalledToolNames(request: Request): Promise<string[]> {
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    // The transport answers malformed bodies itself.
    return [];
  }
  return (Array.isArray(body) ? body : [body]).flatMap((message) => {
    if (!message || typeof message !== "object") return [];
    const { method, params } = message as { method?: unknown; params?: unknown };
    if (method !== "tools/call" || !params || typeof params !== "object") return [];
    const name = (params as { name?: unknown }).name;
    return typeof name === "string" ? [name] : [];
  });
}

/**
 * Prepares the gateway behind one MCP request. Listing tools and finding a
 * called tool only need the catalog, so a remote server that fails is left
 * out, except a server that could own a called tool's name: a call to a
 * server that is down reports that server's failure, not "tool not found".
 */
export async function prepareWorkspaceToolGatewayForMcpRequest(
  request: Request,
  prepare: (options: {
    calledToolNames: readonly string[];
  }) => Promise<PreparedWorkspaceToolGateway>,
): Promise<PreparedWorkspaceToolGateway> {
  return await prepare({ calledToolNames: await mcpRequestCalledToolNames(request) });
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

async function inMemoryMcpRegistration(
  id: string,
  server: McpServer,
): Promise<LocalMcpServerRegistration> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: `opengeni-tool-gateway-${id}`, version: "1.0.0" });
  let connected = false;
  let closed = false;
  type RuntimeMcpServer = LocalMcpServerRegistration["server"];
  type RuntimeMcpTools = Awaited<ReturnType<RuntimeMcpServer["listTools"]>>;
  type RuntimeMcpCallResult = Awaited<ReturnType<NonNullable<RuntimeMcpServer["callToolResult"]>>>;
  return {
    id,
    server: {
      name: `opengeni-tool-gateway-local:${id}`,
      cacheToolsList: false,
      connect: async () => {
        if (closed) throw new Error(`Local MCP server ${id} is closed`);
        if (connected) return;
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        connected = true;
      },
      close: async () => {
        if (closed) return;
        closed = true;
        await Promise.allSettled([client.close(), server.close()]);
      },
      listTools: async () => (await client.listTools()).tools as unknown as RuntimeMcpTools,
      callTool: async (toolName, args, _meta, options) =>
        (
          (await client.callTool(
            { name: toolName, arguments: args ?? {} },
            undefined,
            options?.signal ? { signal: options.signal } : undefined,
          )) as CallToolResult
        ).content,
      callToolResult: async (toolName, args, _meta, options) =>
        (await client.callTool(
          { name: toolName, arguments: args ?? {} },
          undefined,
          options?.signal ? { signal: options.signal } : undefined,
        )) as unknown as RuntimeMcpCallResult,
      invalidateToolsCache: async () => undefined,
    },
  };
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

/** The other workspaces the caller's own turned-on accounts live in, by
 * connection id. Only accounts the caller owns qualify; a colleague's or a
 * shared account never redirects a credential read to another workspace. */
export function ownAccountHomeWorkspaces(
  bindings: readonly {
    connectionId: string;
    subjectScope: string;
    ownerSubjectId?: string | null;
    originWorkspaceId: string;
  }[],
  caller: { subjectId: string; workspaceId: string },
): Map<string, string> {
  return new Map(
    bindings
      .filter(
        (binding) =>
          binding.subjectScope === "subject" &&
          binding.ownerSubjectId === caller.subjectId &&
          binding.originWorkspaceId !== caller.workspaceId,
      )
      .map((binding) => [binding.connectionId, binding.originWorkspaceId]),
  );
}
