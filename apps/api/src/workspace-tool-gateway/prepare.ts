import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CODEX_APPS_MCP_SERVER_ID } from "@opengeni/codex";
import type { Settings } from "@opengeni/config";
import {
  type AccessGrant,
  EDITABLE_ARTIFACT_MCP_CODEMODE_PATHS,
  FIRST_PARTY_MCP_TOOL_NAMES,
  type ToolAuthNeededPayload,
  type ToolGatewayIdentity,
  type ToolGatewayTarget,
  type ToolRef,
  type ToolReviewContext,
  currentFirstPartyToolIdentity,
  firstPartyMcpToolAliasTarget,
  toolPolicyActionName,
} from "@opengeni/contracts";
import {
  type AccessGrantAuthorization,
  type ApiRouteDeps,
  availableMcpAccountBindings,
  buildApiIntegrationMcpServers,
  codexAppsRequestAuthForDesignation,
  expandApiIntegrationAccountRoutes,
  expandMcpAccountRoutes,
  externalActorContinuationForAuthorization,
  externalContinuationCommitAuthorizer,
  hasPermission,
  isVerifiedOrganizationServiceAuthorization,
  knowledgeContextForGateway,
  nangoBackendsFor,
  nangoReplacedSocialProviders,
  resolveCodexAppsDesignationForRun,
  resolveWorkspaceCatalogSettings,
  serviceConnectionCredentialReferences,
  settingsWithEnabledCapabilityMcpServers,
  settingsWithEnabledCapabilityMcpServersForTargets,
  visibleMcpAccountConnections,
  visibleMcpAccountConnectionsByIds,
} from "@opengeni/core";
import {
  type ApiIntegrationRuntime,
  type Database,
  type EnabledMcpCapabilityServer,
  buildConnectionTokenResolver,
  buildSlackApiRateLimiter,
  connectorActionPolicyDecision,
  listConnectorToolPermissionPolicies,
  lockActiveExternalOrganizationKeyAuthority,
  projectConnectorToolPermission,
  recordNangoUsageEvent,
  requireWorkspace,
  resolveConnectorActionPolicy,
  withAccountRls,
} from "@opengeni/db";
import { recordToolApproval } from "@opengeni/observability";
import {
  type LocalMcpServerRegistration,
  type ResolveConnectionCredentialInput,
  type ResolveConnectionCredentialResult,
  isMcpServerUnreachableError,
  mcpServerNamespace,
  prepareWorkspaceToolGatewayTools,
  sessionMcpApprovalConnectionId,
} from "@opengeni/runtime/workspace-tool-gateway";
import {
  ToolGatewayApprovalRequiredError,
  ToolGatewayBlockedError,
  type ToolGatewayDefinition,
  digestCanonicalJson,
  projectToolGatewayPath,
  safeNamespaceSegment,
} from "@opengeni/tool-gateway";
import { HTTPException } from "hono/http-exception";
import { buildDocumentsMcpServer } from "../mcp/documents";
import { buildFilesMcpServer } from "../mcp/files";
import { resolveSlackBotToolAvailability } from "../mcp/slack-bot-tools";
import {
  PERSONAL_GITHUB_TOOLS_SERVER_ID,
  type PersonalGitHubToolsAuthority,
  buildPersonalGitHubToolsServer,
  readPersonalGitHubToolsAuthority,
  samePersonalGitHubToolsAuthority,
  withPersonalGitHubToolsServer,
} from "../personal-github-tools";
import { vaultProviderRegistryFor } from "../routes/vault-providers";
import {
  isPublishedSiteToolAuthorization,
  publishedSiteToolAuthority,
} from "../site-publishing/page-tool-authority";
import type { WorkspaceToolGatewayCatalogAttestations } from "../workspace-tool-gateway-attestations";
import { workspaceGatewaySecretArguments } from "../workspace-tool-gateway-secrets";
import type { TargetAuthorityFence } from "../workspace-tool-target-fence";
import {
  ownAccountHomeWorkspaces,
  requireWorkspaceToolGatewayAuthorization,
  withTargetFenceConnectionAuthorization,
  withWorkspaceConnectionAuthorization,
  workspaceToolGatewaySettingsForGrant,
} from "./authorization";
import { ToolReviewAuthNeededError, toolServerUnreachableError } from "./errors";
import type {
  PreparedWorkspaceToolGateway,
  WorkspaceToolGatewayAccount,
  WorkspaceToolGatewayAuthorization,
} from "./types";
import { allGatewayToolRefs } from "./tool-refs";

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
  /** Trusted: see `McpServerOptions.onAccountUse`. */
  onAccountUse?: (account: string) => void;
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
  /** Route name by account route id, labelled as if it were the only account. */
  ownRouteNames: ReadonlyMap<string, string | undefined>;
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
  // An account's label depends on its siblings (two accounts with one name are
  // told apart in it), and the live read below sees only the selected account.
  // So both sides label it alone: a rename is a change, a namesake is not.
  const expectedServers = digestCanonicalJson(
    gatewaySettings.mcpServers.map((server) =>
      input.ownRouteNames.has(server.id)
        ? { ...server, name: input.ownRouteNames.get(server.id) }
        : server,
    ),
  );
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
  // Only a targeted call labels its account alone (below), from this same read.
  const accountConnections =
    options.target &&
    settings.mcpServers.some(
      (server) => server.connectionRef && server.connectionRef.authoritySource !== "host",
    )
      ? await visibleMcpAccountConnections(routeDeps.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          source: bindingSource,
        })
      : undefined;
  const bindingInput = {
    db: routeDeps.db,
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    settings,
    tools: allGatewayToolRefs(settings),
    source: bindingSource,
  };
  const accountBindings = await availableMcpAccountBindings({
    ...bindingInput,
    ...(accountConnections ? { connections: accountConnections } : {}),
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
  if (fence && options.target) {
    const ownRouteNames = new Map<string, string | undefined>();
    for (const binding of accountBindings.filter((item) => gatewayServerIds.has(item.serverId))) {
      const alone = expandMcpAccountRoutes({
        settings,
        tools: allGatewayToolRefs(settings),
        // Supplied connections: this reads nothing.
        bindings: await availableMcpAccountBindings({
          ...bindingInput,
          connections: (accountConnections ?? []).filter(
            (item) => item.id === binding.connectionId,
          ),
        }),
      });
      ownRouteNames.set(
        binding.serverId,
        alone.settings.mcpServers.find((server) => server.id === binding.serverId)?.name,
      );
    }
    fence.setRoute(
      workspaceToolGatewayTargetRouteCheck({
        grant,
        deploymentSettings: routeDeps.settings,
        staticSettings: resolvedCatalog.settings,
        gatewaySettings,
        integrations,
        capabilityServers,
        accountBindings,
        ownRouteNames,
        bindingSource,
        personalGitHub,
      }),
    );
  }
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
    // One gateway request uses one account from start to finish. A connection
    // keeps its id when a different account is connected to it, so its
    // generation is what says that the account is still the routed one.
    const generation = accountBindings.find(
      (binding) => binding.connectionId === input.connectionRef.connectionId,
    )?.connectionAuthorityGeneration;
    const pinned: ResolveConnectionCredentialInput =
      generation === undefined || input.expectedAuthorityGeneration !== undefined
        ? input
        : { ...input, expectedAuthorityGeneration: generation };
    if (pinned.connectionRef.subjectScope !== "subject") return pinned;
    const home = input.connectionRef.connectionId
      ? ownAccountHomes.get(input.connectionRef.connectionId)
      : undefined;
    return { ...pinned, subjectId: grant.subjectId, ...(home ? { workspaceId: home } : {}) };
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
          // Loaded here because the server's own tools (Apps, app sync, files)
          // call other tools through this gateway.
          Promise.all([
            import("../mcp/server"),
            resolveSlackBotToolAvailability(routeDeps.db, grant),
          ]).then(([{ buildOpenGeniMcpServer }, slackBotAvailable]) =>
            inMemoryMcpRegistration(
              "opengeni",
              buildOpenGeniMcpServer(deps, grant, {
                slackBotAvailable,
                nangoReplacedSocialProviders: nangoReplacedSocialProviders(nangoBackends),
                organizationAuthority,
                onAccountUse: options.onAccountUse,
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
  /** The account a server's tools use here; null for a server without one. */
  const connectedAccount = (serverId: string): WorkspaceToolGatewayAccount | null => {
    const account =
      serverId === PERSONAL_GITHUB_TOOLS_SERVER_ID
        ? personalGitHub
        : serverId === CODEX_APPS_MCP_SERVER_ID
          ? codexAppsDesignation
          : accountBindings.find((binding) => binding.serverId === serverId);
    if (!account) return null;
    return {
      connectionId: account.connectionId,
      connectionAuthorityGeneration:
        "connectionAuthorityGeneration" in account
          ? (account.connectionAuthorityGeneration ?? null)
          : null,
    };
  };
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
          // An approval is for the account connected when it was given. Some
          // connections keep their id when a different account is connected to
          // them, and some tools keep their server id when their connection is
          // replaced, so the approval names both the connection and its
          // generation.
          const account = connectedAccount(definition.identity.serverId);
          if (account)
            definition = {
              ...definition,
              approvalAuthorityDigest: digestCanonicalJson({
                domain: "opengeni.account-approval-authority",
                version: 1,
                authority:
                  definition.approvalAuthorityDigest ?? definition.effectAuthorityDigest ?? null,
                ...account,
              }),
            };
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
    connectedAccount,
    accountName: (serverId) =>
      serverId === PERSONAL_GITHUB_TOOLS_SERVER_ID
        ? (personalGitHub?.login ?? null)
        : (accountBindings.find((binding) => binding.serverId === serverId)?.accountLabel ?? null),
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
