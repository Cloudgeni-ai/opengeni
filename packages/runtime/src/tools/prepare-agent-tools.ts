import type { MCPServer } from "@openai/agents";
import { createLocalMcpBridgeFromAdapters } from "@opengeni/capabilities";
import type { AttemptToolEnvironment } from "@opengeni/codemode";
import { CODEX_APPS_MCP_SERVER_ID, codexAppsSanitizingFetch } from "@opengeni/codex";
import type { Settings } from "@opengeni/config";
import {
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  type ToolAuthNeededPayload,
  type ToolGatewayCatalog,
  type ToolRef,
} from "@opengeni/contracts";
import { recordToolCatalogLimit } from "@opengeni/observability";
import type { ToolGateway } from "@opengeni/tool-gateway";
import { deriveAgentPromptToolAvailability } from "../agent-instructions/tool-availability";
import { withCallingWorkspaceProof } from "../calling-workspace";
import {
  HARNESS_CONTROL_FIRST_PARTY_TOOLS,
  HARNESS_CONTROL_MCP_SERVER_ID,
} from "../codex-tool-search";
import { InputWaitYield } from "../input-wait-yield";
import { mcpAccountParametersFor } from "../mcp-account-parameters";
import { SharedToolsMcpServer, mcpStreamableHttpClientOptions } from "../mcp-client";
import {
  MCP_MAX_CONCURRENT_SERVER_OPERATIONS,
  MCP_MAX_SELECTED_SERVERS,
  McpAggregateToolListBudget,
  boundedParallelMap,
  carryMcpRequestNotSentMark,
  guardedMcpFetch,
  mcpOuterConnectTimeoutMs,
  redactMcpTransportRequestFailure,
  mcpTransportRequestFailureDiagnostic,
  undiciFetch,
} from "../mcp-network";
import { McpToolListCredentialRecorder } from "../mcp-tool-list-cache";
import { AttemptDefinitionMcpServer } from "../mcp/attempt-definition-server";
import { parseWwwAuthenticate, publishAuthNeeded } from "../mcp/auth-needed";
import { codexAppsAuthFetch } from "../mcp/codex-apps";
import {
  type McpDestinationPolicyFailure,
  connectionApprovalPreflight,
  connectionBrokerFetch,
  recordMcpSetupCredential,
  recordResolvedMcpConnectionId,
  resolveConnectionForRequest,
} from "../mcp/connection-broker";
import { buildConnectorAttachmentAuthority } from "../mcp/connector-attachment-authority";
import {
  BUILT_IN_MCP_BRIDGE_ADAPTERS,
  type BuiltInMcpBridgeConfig,
  type BuiltInMcpBridgeContext,
} from "../mcp/connector-bridges";
import { PrefixedMcpServer } from "../mcp/prefixed-mcp-server";
import { McpSentCredentials } from "../mcp/sent-credentials";
import {
  firstPartyAuthFetch,
  firstPartyMcpServerUrlForRun,
  mcpServerRequestInit,
  mcpTransportLogger,
} from "../mcp/request-auth";
import { isCodexAppsMcpServer, isFirstPartyMcpServer } from "../mcp/server-identity";
import {
  type ConnectedMcpServerBatches,
  DeferredPreparedMcpServer,
  connectMcpServersInBatches,
  mcpSessionTimeoutOptions,
  mcpSetupTimeoutMs,
} from "../mcp/server-lifecycle";
import { mcpErrorFields, mcpUnavailableReason } from "../mcp/setup-errors";
import { mcpToolListCacheBinding } from "../mcp/tool-list-cache-binding";
import { mcpToolCallGroups } from "../metrics";
import {
  attributeMcpSetupFailure,
  isMcpServerUnreachableError,
  mcpServerOriginFor,
  mcpToolCallOriginFor,
} from "../mcp/transport-errors";
import { wrapAttemptToolDefinitions } from "../model-tool-result-store";
import { redactingAttemptToolDefinitions } from "../tool-output-secret-redaction";
import {
  configureMcpOperationRecovery,
  prepareAttemptToolEnvironment,
} from "./attempt-tool-environment";
import {
  attemptToolScope,
  localMcpServerRegistry,
  selectedSessionRemoteMcpTargets,
} from "./attempt-tool-scope";
import {
  type PrepareToolsOptions,
  type PreparedAgentTools,
  type ToolPreparationPhaseMeasurement,
  measureToolPreparationPhase,
} from "./prepare-tools-options";
import { prepareWorkspaceToolGatewayEnvironment } from "./tool-gateway";

/**
 * More servers than one turn can connect must not fail the turn. Opengeni's
 * own server is kept first, then required servers, then best-effort ones
 * (optional or connection-backed), each group in selection order; the
 * servers left out are logged and named to the model.
 */
function fitMcpServerSelection(
  settings: Settings,
  tools: ToolRef[],
  unavailableSink: Map<string, string>,
): ToolRef[] {
  if (tools.length <= MCP_MAX_SELECTED_SERVERS) return tools;
  const configs = new Map(settings.mcpServers.map((server) => [server.id, server]));
  const rank = (tool: ToolRef): number => {
    const config = configs.get(tool.id);
    if (config && !config.connectionRef && isFirstPartyMcpServer(settings, config)) return 0;
    return tool.optional === true || config?.connectionRef ? 2 : 1;
  };
  const ordered = [0, 1, 2].flatMap((group) => tools.filter((tool) => rank(tool) === group));
  const kept = new Set(ordered.slice(0, MCP_MAX_SELECTED_SERVERS));
  const left = tools.filter((tool) => !kept.has(tool));
  recordToolCatalogLimit("server_selection_limit", "trimmed");
  console.warn("[mcp] more servers selected than one turn can connect; skipping the rest", {
    event: "tool_catalog_degraded",
    code: "server_selection_limit",
    selectedCount: tools.length,
    keptCount: kept.size,
    skippedServerIds: left.slice(0, 32).map((tool) => tool.id.slice(0, 256)),
  });
  for (const tool of left) {
    unavailableSink.set(
      tool.id,
      `not loaded this turn: more than ${MCP_MAX_SELECTED_SERVERS} integrations are selected, so its tools are unavailable.`,
    );
  }
  return tools.filter((tool) => kept.has(tool));
}

/** The turn can narrow the server allowlist. Undefined is unrestricted, [] allows nothing. */
function effectiveMcpAllowedTools(
  server: Settings["mcpServers"][number],
  tool: ToolRef,
): string[] | undefined {
  if (tool.allowedTools === undefined) return server.allowedTools;
  const allowed = server.allowedTools;
  return allowed === undefined
    ? tool.allowedTools
    : tool.allowedTools.filter((name) => allowed.includes(name));
}

export async function prepareAgentTools(
  settings: Settings,
  tools: ToolRef[],
  options: PrepareToolsOptions = {},
): Promise<PreparedAgentTools> {
  const inputWaitYield = new InputWaitYield(options.inputWaitReplyGuard);
  // One live Set per prepared tool environment, shared with the codex_apps
  // sanitizing fetch and the current turn's tool_search description.
  const codexConnectorNamespaces = options.deferredCodexConnectorNamespaces ?? new Set<string>();
  const unavailableMcpServers = new Map<string, string>(options.preparationUnavailableMcpServers);
  // The best-effort servers among them that could not be reached at all.
  const unreachableMcpServers = new Set<string>();
  // Why a connection-backed server's setup was refused a credential, by
  // server id, so its connect/list failure says why instead of a bare 401.
  const setupAuthNeededReasons = new Map<string, ToolAuthNeededPayload["reason"]>();
  // True once the owner gave this preparation up. A setup that ends after
  // that ended because of it (or at least can no longer matter), so it is
  // counted and logged as cancelled instead of as a failing server.
  const setupCancelled = (): boolean =>
    options.requestSignal?.aborted === true || options.cancellationSignal?.aborted === true;
  const resolvedMcpConnectionIds = options.deferredResolvedMcpConnectionIds ?? new Map();
  const resolvedMcpToolConnectionIds = new Map<string, string>();
  tools = fitMcpServerSelection(settings, tools, unavailableMcpServers);
  if (options.attemptToolDefinitions?.length && !attemptToolScope(options)) {
    throw new Error("in-process attempt tools require exact attempt scope");
  }
  const attemptToolDefinitions = wrapAttemptToolDefinitions(
    redactingAttemptToolDefinitions(
      options.attemptToolDefinitions ?? [],
      options.toolOutputSecretRedaction,
    ),
    options.modelToolResultStore,
  );
  const registry = new Map(settings.mcpServers.map((server) => [server.id, server]));
  const localRegistry = localMcpServerRegistry(options.localMcpServers ?? [], registry);
  // An explicit empty permission ceiling is valid zero authority, not a
  // request for the default grant. There is no delegated bearer to mint and
  // no Opengeni MCP capability to prepare. Host/local adapters and independent
  // connection credentials do not use that bearer and keep their own authority.
  const unavailableFirstPartyServers = new Map<string, Settings["mcpServers"][number]>();
  const refs = tools.filter((tool) => {
    const config = registry.get(tool.id);
    if (
      options.firstPartyPermissions?.length !== 0 ||
      !config ||
      config.connectionRef ||
      localRegistry.has(config.id) ||
      !isFirstPartyMcpServer(settings, config)
    ) {
      return true;
    }
    unavailableFirstPartyServers.set(config.id, config);
    return false;
  });
  for (const config of unavailableFirstPartyServers.values()) {
    if (
      config.id === "opengeni" &&
      (options.firstPartyTools ?? DEFAULT_FIRST_PARTY_MCP_TOOLS).length === 0
    ) {
      continue;
    }
    await publishAuthNeeded(options, {
      serverId: config.id,
      providerDomain: "opengeni",
      reason: "insufficient_scope",
    });
  }
  const identityTargets = selectedSessionRemoteMcpTargets(
    settings,
    options.sessionAttachedRemoteMcpTargets ?? [],
    refs,
    options.localMcpServers,
  );
  options = { ...options, sessionAttachedRemoteMcpTargets: identityTargets };
  options.runMcpCredentials?.assertRemoteTargets(
    settings.mcpServers.filter(
      (config) =>
        refs.some((tool) => tool.id === config.id) &&
        !config.connectionRef &&
        !localRegistry.has(config.id) &&
        !isFirstPartyMcpServer(settings, config) &&
        !isCodexAppsMcpServer(config),
    ),
  );
  const aggregateToolBudget = new McpAggregateToolListBudget();
  // The harness control tools (goal lifecycle, command polling,
  // wait_for_input) are visible in the first request when authorized, so the
  // first-party server that lists them must join the first-request barrier
  // whenever the attempt could list one. Otherwise the tool block would gain
  // them mid-turn when background preparation settles and break the cached
  // prefix. Its other tools stay deferred behind search.
  const harnessControlAvailability = deriveAgentPromptToolAvailability({
    selectedFirstPartyTools: options.firstPartyTools ?? DEFAULT_FIRST_PARTY_MCP_TOOLS,
    firstPartyPermissions: options.firstPartyPermissions,
  });
  const harnessControlToolsPossible = HARNESS_CONTROL_FIRST_PARTY_TOOLS.some(
    (name) => !harnessControlAvailability.unavailable.includes(name),
  );
  // Codex Apps retains its sanitizer-specific Bun fetch path. Ordinary MCP
  // traffic uses @opengeni/network's explicit undici.request() adapter under
  // Bun so the vetted DNS answer remains the actual connection destination.
  const useBunNativeFetch = options.mcpFetchImpl === undefined && !!process.versions.bun;
  const mcpFetchImpl =
    options.mcpFetchImpl ?? (useBunNativeFetch ? globalThis.fetch.bind(globalThis) : undiciFetch);
  const servers = await measureToolPreparationPhase(
    options,
    "server_construction",
    async () =>
      await boundedParallelMap(refs, MCP_MAX_CONCURRENT_SERVER_OPERATIONS, async (tool, index) => {
        const registeredConfig = registry.get(tool.id);
        if (!registeredConfig) {
          throw new Error(`Unknown MCP server id: ${tool.id}`);
        }
        // `eager: true` puts every schema on the first request. A list keeps the
        // server deferred but prepares it before the first request, so exactly
        // the named tools are in it and the rest stay searchable.
        const eagerToolNames =
          Array.isArray(tool.eager) && tool.eager.length > 0 ? tool.eager : undefined;
        const firstRequestTools = tool.eager === true || eagerToolNames !== undefined;
        const allowedTools = effectiveMcpAllowedTools(registeredConfig, tool);
        const config =
          allowedTools === undefined ? registeredConfig : { ...registeredConfig, allowedTools };
        if (config.id === CODEX_APPS_MCP_SERVER_ID && !isCodexAppsMcpServer(config)) {
          throw new Error("Codex Apps server id is reserved for the canonical endpoint");
        }
        const local = localRegistry.get(config.id);
        if (local) {
          if (local.resolvedConnectionId) {
            recordResolvedMcpConnectionId(
              resolvedMcpConnectionIds,
              config,
              local.resolvedConnectionId,
            );
          }
          const optional = tool.optional === true;
          return {
            server: configureMcpOperationRecovery(
              new PrefixedMcpServer(
                local.server,
                config.id,
                config.allowedTools,
                optional || Boolean(config.connectionRef),
                aggregateToolBudget,
                `${config.id}:${index}`,
                false,
                buildConnectorAttachmentAuthority(
                  config,
                  options,
                  resolvedMcpToolConnectionIds,
                  config.url,
                  local.resolvedConnectionId,
                ),
                tool.eager !== true,
                local.preflightCall,
                local.approvalAuthority,
                undefined,
                undefined,
                options.mcpAccountLabels?.get(config.id),
                undefined,
                local.effectAuthority,
                false,
                eagerToolNames,
                [],
                // A local registration is ours, unless it wraps a prepared
                // server, whose own origin then holds.
                local.server instanceof PrefixedMcpServer ? local.server.serverOrigin : "platform",
                local.server instanceof PrefixedMcpServer
                  ? local.server.toolCallOrigin
                  : "platform",
              ),
              config,
              options,
              config.url,
              false,
            ),
            bestEffort: optional || Boolean(config.connectionRef),
            optional,
            eager: firstRequestTools,
            joinsFirstRequestBarrier: firstRequestTools,
            timeoutMs: mcpSetupTimeoutMs(config),
          };
        }
        const url =
          firstPartyMcpServerUrlForRun(settings, config, options.workspaceId) ?? config.url;
        const firstParty = isFirstPartyMcpServer(settings, config);
        const baseFetch = isCodexAppsMcpServer(config)
          ? codexAppsSanitizingFetch(
              // The generic network guard forces manual redirects. Core Apps
              // needs the stricter policy at the final physical transport too:
              // one reservation can never authorize a redirect chain.
              options.codexAppsAuth?.withRequest
                ? (input, init) => mcpFetchImpl(input, { ...init, redirect: "error" })
                : mcpFetchImpl,
              codexConnectorNamespaces,
            )
          : mcpFetchImpl;
        // The SDK can replace a size refusal's error (a later page, an SSE
        // disconnect); this record lets the server still recognise it.
        const listSizeRefusal = { refused: false };
        // The SDK drops the status from errors of a server whose URL holds a
        // credential, so the last request's refusal is kept here.
        const accessRefusal: { status?: number } = {};
        // What this server was sent, to take out of what it answers.
        const sentCredentials = new McpSentCredentials({
          ownServer: firstParty,
          // What a connected account's sign-in adds isn't in the settings.
          ...(config.connectionRef ? { configuredHeaders: Object.keys(config.headers ?? {}) } : {}),
        });
        // Protocol negotiation can replace the original fetch error. Keep the
        // bounded reason beside this physical server, like list size refusals.
        const destinationPolicyFailure: McpDestinationPolicyFailure = {};
        // A remote server of a customer's (never Opengeni's own, and never
        // Codex Apps, whose listing also records the account's connectors)
        // may serve its tools/list from the cross-turn cache. Its transport
        // records which credential each setup request carried.
        const toolListCache =
          settings.mcpToolListCacheEnabled !== false &&
          options.workspaceId &&
          !firstParty &&
          !isCodexAppsMcpServer(config)
            ? (options.mcpToolListCache ?? null)
            : null;
        const toolListRecorder = toolListCache ? new McpToolListCredentialRecorder() : null;
        const guardedTransport = guardedMcpFetch(
          firstParty ? { ...settings, integrationsAllowPrivateNetworkTargets: true } : settings,
          baseFetch,
          {
            onSizeRefusal: (rpcMethod) => {
              if (rpcMethod === undefined || rpcMethod === "tools/list") {
                listSizeRefusal.refused = true;
              }
            },
            ...(firstParty ? { requireHttpsOutsideLocalTest: false } : {}),
            // The internal tools address: retry a failed lookup with backoff.
            ...(firstParty ? { internalDestination: true } : {}),
            ...(useBunNativeFetch && !isCodexAppsMcpServer(config)
              ? { usePinnedRequestTransport: true }
              : useBunNativeFetch
                ? { pinResolvedDestination: false }
                : {}),
          },
        );
        const guardedFetch: typeof guardedTransport = async (input, init) => {
          // Only POSTs carry MCP requests; the optional event stream and the
          // session's end may be refused without failing the setup.
          const carriesRequest =
            (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase() ===
            "POST";
          if (carriesRequest) delete accessRefusal.status;
          options.requestSignal?.throwIfAborted();
          await options.authorizeProviderRequest?.();
          options.requestSignal?.throwIfAborted();
          const credentialed = options.runMcpCredentials?.requestInit(config, input, init) ?? init;
          if (toolListRecorder)
            await recordMcpSetupCredential(toolListRecorder, input, credentialed);
          // Opengeni's own endpoints added as a remote server learn which
          // workspace is calling, so EU-only content stays out of non-EU ones.
          const initial = firstParty
            ? credentialed
            : await withCallingWorkspaceProof(settings, options, input, credentialed);
          const requestInit = options.requestSignal
            ? {
                ...initial,
                signal: initial?.signal
                  ? AbortSignal.any([initial.signal, options.requestSignal])
                  : options.requestSignal,
              }
            : initial;
          sentCredentials.record(input, requestInit);
          let response: Response;
          try {
            response = await sentCredentials.redactChallenge(
              await guardedTransport(input, requestInit),
            );
            if (carriesRequest && (response.status === 401 || response.status === 403))
              accessRefusal.status = response.status;
            delete destinationPolicyFailure.reason;
            delete destinationPolicyFailure.report;
          } catch (error) {
            await redactMcpTransportRequestFailure(error, (copy) =>
              sentCredentials.redactCopy(copy),
            );
            const reason = mcpTransportRequestFailureDiagnostic(error)?.destinationPolicyReason;
            if (reason) destinationPolicyFailure.reason = reason;
            else delete destinationPolicyFailure.reason;
            delete destinationPolicyFailure.report;
            if (!options.runMcpCredentials?.has(config.id)) throw error;
            // Transport failures may echo request headers in their message or
            // cause chain. This exception can reach required-tool history.
            const redacted = new Error("MCP credentialed transport request failed");
            carryMcpRequestNotSentMark(error, redacted);
            // eslint-disable-next-line preserve-caught-error -- the raw cause can expose credentials
            throw redacted;
          }
          if (!response.ok && options.runMcpCredentials?.has(config.id)) {
            await response.body?.cancel().catch(() => undefined);
            return new Response("MCP credentialed transport request failed", {
              status: response.status,
              // Keep only the structural denial. Provider-controlled scope,
              // resource, realm and descriptions may echo request secrets,
              // and the broker publishes scope/resource in auth-needed events.
              headers:
                parseWwwAuthenticate(response.headers.get("www-authenticate")).error ===
                "insufficient_scope"
                  ? { "www-authenticate": 'Bearer error="insufficient_scope"' }
                  : {},
            });
          }
          return response;
        };
        const optional = tool.optional === true;
        const fetchImpl = isCodexAppsMcpServer(config)
          ? codexAppsAuthFetch(guardedFetch, settings, options)
          : config.connectionRef
            ? connectionBrokerFetch(
                guardedFetch,
                config,
                options,
                resolvedMcpConnectionIds,
                resolvedMcpToolConnectionIds,
                optional,
                setupAuthNeededReasons,
                destinationPolicyFailure,
              )
            : firstParty
              ? firstPartyAuthFetch(guardedFetch, settings, options)
              : guardedFetch;
        // A server is connected BEST-EFFORT (a connect OR tools-list failure drops
        // it — its tools go unavailable for the turn — instead of failing the turn)
        // in two cases:
        //  - codex_apps: connector availability is RUNTIME-DISCOVERED — the
        //    device-code login may lack the connector scopes, and the backend can
        //    reject the bearer at the initialize/tools-list handshake, so a 401/403
        //    (or a missing/failed token) drops the server.
        //  - an optional ToolRef: either an auto-attached workspace-default

        //    broken/expired credential or unavailable endpoint skips the server
        //    with a warning, never killing the turn before the model runs. Bare
        //    refs stay strict (below), preserving the fail-loud default.
        // The connect-time drop is handled by connectMcpServers({ strict: false });
        // the tools-list-time drop is enforced inside PrefixedMcpServer.listTools —
        // a best-effort server whose tools/list throws (e.g. an expired connection
        // credential surfacing as a StreamableHTTP "authentication required" 401)
        // degrades to zero tools rather than throwing out of the SDK's run-time
        // getAllMcpTools and failing an unrelated turn. Codex Apps setup-time
        // auth misses are logged, not published: Apps is discovered on every
        // turn, so a setup card would repeat on each one (see codexAppsAuthFetch).
        const bestEffort = isCodexAppsMcpServer(config) || optional || !!config.connectionRef;
        const remoteRequestInit = await mcpServerRequestInit(settings, config);
        const createRemoteServer = () =>
          new SharedToolsMcpServer({
            url,
            name: config.name ?? config.id,
            cacheToolsList: config.cacheToolsList,
            // The upstream transport logger receives raw thrown errors, whose
            // messages may contain response bodies, URLs, headers, or echoed
            // credentials. Keep its diagnostic surface structural only.
            // This logger spans tool invocation as well as setup. Only the
            // connect/list lifecycle wrappers may add setup-safe recovery facts.
            logger: mcpTransportLogger(config.id, setupCancelled),
            // codex_apps returns connector tools with empty `outputSchema: {}` that the
            // MCP SDK's strict Tool schema rejects (fails the turn during tools/list);
            // sanitize the response on the wire before validation. The namespace Set
            // also captures each tool's original connector namespace (P4 Part B.1).
            fetch: fetchImpl,
            ...mcpStreamableHttpClientOptions({
              firstParty,
              codexApps: isCodexAppsMcpServer(config),
            }),
            ...remoteRequestInit,
            ...(config.timeoutMs ? { timeout: config.timeoutMs } : {}),
            ...mcpSessionTimeoutOptions(config),
          });
        // First-party bridges are ordinary in-process MCP servers selected by
        // adapter-owned matchers. Adding another provider extends this registry;
        // generic transport/catalog code never branches on provider identity.
        const bridge = createLocalMcpBridgeFromAdapters<
          BuiltInMcpBridgeConfig,
          BuiltInMcpBridgeContext
        >(
          BUILT_IN_MCP_BRIDGE_ADAPTERS,
          {
            url: config.url,
            ...(config.connectionRef ? { connectionRef: config.connectionRef } : {}),
          },
          {
            createRemoteServer,
            workspaceId: options.workspaceId ?? "",
            ...(options.credentialSubjectId ? { subjectId: options.credentialSubjectId } : {}),
            serverId: config.id,
            resolveCredential: async (request) => {
              const credential = await resolveConnectionForRequest(
                options,
                request.serverId,
                request.connectionRef,
                request.destinationUrl,
                request.toolName,
                request.forceRefresh === true,
                "acceptedTransports" in request ? request.acceptedTransports : undefined,
              );
              // Setup names no tool. Keep why it got no credential, as
              // `connectionBrokerFetch` does, so the model hears the cause.
              if (!request.toolName) {
                if (credential.status === "auth_needed")
                  setupAuthNeededReasons.set(config.id, credential.reason);
                else setupAuthNeededReasons.delete(config.id);
              }
              if (credential.status === "ok") sentCredentials.recordHeaders(credential.headers);
              return credential;
            },
            ...(options.recordNangoUsage ? { recordNangoUsage: options.recordNangoUsage } : {}),
            ...(options.nangoIntegrationDefinitions
              ? { nangoIntegrationDefinitions: options.nangoIntegrationDefinitions }
              : {}),
            ...(settings.nangoApiBaseUrl ? { nangoApiBaseUrl: settings.nangoApiBaseUrl } : {}),
            onAuthNeeded: async (payload) => {
              await publishAuthNeeded(options, payload);
            },
            onResolvedConnectionId: (connectionId) =>
              recordResolvedMcpConnectionId(resolvedMcpConnectionIds, config, connectionId),
            fetchImpl: mcpFetchImpl,
            ...(options.slackRateLimit ? { slackRateLimit: options.slackRateLimit } : {}),
            ...(options.materializeGmailFile
              ? { materializeGmailFile: options.materializeGmailFile }
              : {}),
            ...(options.readGmailFile ? { readGmailFile: options.readGmailFile } : {}),
            ...(options.materializeConnectorFile
              ? { materializeConnectorFile: options.materializeConnectorFile }
              : {}),
            ...(settings.gmailWatchTopicName
              ? { watchTopicName: settings.gmailWatchTopicName }
              : {}),
          },
        );
        const innerServer = bridge ?? createRemoteServer();
        if (bridge) options.runMcpCredentials?.excludeLocalTarget(config.id);
        const server = configureMcpOperationRecovery(
          new PrefixedMcpServer(
            innerServer,
            config.id,
            config.allowedTools,
            bestEffort,
            aggregateToolBudget,
            `${config.id}:${index}`,
            firstParty && !bestEffort,
            buildConnectorAttachmentAuthority(config, options, resolvedMcpToolConnectionIds, url),
            tool.eager !== true,
            options.connectionApprovalPreflight &&
              config.connectionRef &&
              !isCodexAppsMcpServer(config)
              ? connectionApprovalPreflight(options, config.id, config.connectionRef, url)
              : undefined,
            undefined,
            firstParty && config.id === "opengeni" && !config.connectionRef && !bridge
              ? inputWaitYield
              : undefined,
            firstParty && config.id === "opengeni" && !config.connectionRef && !bridge
              ? options.refreshOwnedCommand
              : undefined,
            options.mcpAccountLabels?.get(config.id),
            options.runMcpCredentials,
            undefined,
            firstParty,
            eagerToolNames,
            firstParty || bridge ? [] : mcpAccountParametersFor(config.url),
            mcpServerOriginFor(config, firstParty, Boolean(bridge)),
            mcpToolCallOriginFor(config, firstParty, Boolean(bridge)),
          ),
          config,
          options,
          url,
          Boolean(config.connectionRef) && !bridge && !isCodexAppsMcpServer(config),
        );
        server.sentCredentials = sentCredentials;
        if (!bridge) {
          server.listSizeRefusal = listSizeRefusal;
          server.accessRefusal = accessRefusal;
          server.destinationPolicyFailure = destinationPolicyFailure;
          if (toolListCache && toolListRecorder) {
            server.toolListCache = mcpToolListCacheBinding(
              toolListCache,
              toolListRecorder,
              config,
              url,
              options,
              resolvedMcpConnectionIds,
            );
          }
        }
        return {
          server,
          bestEffort,
          optional,
          eager: firstRequestTools,
          joinsFirstRequestBarrier:
            firstRequestTools ||
            (firstParty &&
              config.id === HARNESS_CONTROL_MCP_SERVER_ID &&
              harnessControlToolsPossible),
          timeoutMs: mcpSetupTimeoutMs(config),
        };
      }),
  );
  const deferNonEager = options.deferNonEagerUntilToolDemand === true;
  // Optional/best-effort integrations are never a first-token dependency. An
  // explicit eager hint may make them available sooner, but when progressive
  // disclosure is active their connect/list work joins the same shared
  // preparation promise as every other deferred server. Required eager MCPs
  // retain their fail-closed pre-inference contract. The first-party server
  // that lists the always-visible harness control tools also joins, so their
  // schemas are in the first request; its other schemas stay deferred. A
  // ToolRef.eager tool list follows the same rule as `eager: true` (`eager`
  // below): its required server joins so exactly the named tools are in the
  // first request, and its other schemas stay deferred.
  const joinsBarrier = (entry: (typeof servers)[number]): boolean =>
    entry.eager ? !entry.bestEffort : entry.joinsFirstRequestBarrier;
  for (const entry of servers) {
    // Every server reports missing tools: a best-effort server that failed to
    // list, and any server whose list was trimmed to fit this turn.
    if (entry.server instanceof PrefixedMcpServer) {
      entry.server.unavailableSink = unavailableMcpServers;
      entry.server.unreachableSink = unreachableMcpServers;
      entry.server.onToolListFailure = options.onMcpToolListFailure;
      entry.server.setupAuthNeededReasons = setupAuthNeededReasons;
      entry.server.setupCancelled = setupCancelled;
      if (options.sessionId) {
        entry.server.toolCallGroups = mcpToolCallGroups({
          sessionId: options.sessionId,
          firstParty: entry.server.isFirstPartyCatalog(),
          serverId: entry.server.registryId,
          url: registry.get(entry.server.registryId)?.url,
        });
      }
    }
  }
  const eagerEntries = deferNonEager ? servers.filter(joinsBarrier) : servers;
  const deferredEntries = deferNonEager ? servers.filter((entry) => !joinsBarrier(entry)) : [];
  const eagerRequiredEntries = eagerEntries.filter((entry) => !entry.bestEffort);
  const eagerBestEffortEntries = eagerEntries.filter((entry) => entry.bestEffort);
  const deferredRequiredEntries = deferredEntries.filter((entry) => !entry.bestEffort);
  const deferredBestEffortEntries = deferredEntries.filter((entry) => entry.bestEffort);
  // Names of optional servers so a setup drop is surfaced with the registry
  // identity and safe retry metadata. Codex Apps is intentionally included:
  // its catalog entry told the user the surface was available, so an auth or
  // transport failure must not collapse into a silent empty tool_search pool.
  const optionalServerIds = new Set(
    servers
      .filter((entry) => entry.optional)
      .map((entry) => entry.server)
      .filter((server): server is PrefixedMcpServer => server instanceof PrefixedMcpServer)
      .map((server) => server.registryId),
  );
  const connectEntries = async (
    entries: typeof servers,
    strict: boolean,
    phase: "required_connect" | "optional_connect",
    execution: ToolPreparationPhaseMeasurement["execution"],
  ): Promise<ConnectedMcpServerBatches | null> =>
    entries.length === 0
      ? null
      : await measureToolPreparationPhase(
          options,
          phase,
          async () =>
            await connectMcpServersInBatches(
              entries.map((entry) => entry.server),
              {
                strict,
                connectTimeoutMs: mcpOuterConnectTimeoutMs(entries.map((entry) => entry.timeoutMs)),
              },
            ),
          execution,
        );
  const warnBestEffortFailures = (connected: ConnectedMcpServerBatches | null): void => {
    if (!connected) return;
    for (const failed of connected.failed) {
      if (failed instanceof PrefixedMcpServer) {
        failed.releaseAggregateBudget();
        const error = connected.errors.get(failed);
        const unreachable =
          !setupAuthNeededReasons.has(failed.registryId) && isMcpServerUnreachableError(error);
        unavailableMcpServers.set(
          failed.registryId,
          failed.namingAccount(
            mcpUnavailableReason(error, "connect", setupAuthNeededReasons.get(failed.registryId), {
              ...(failed.destinationPolicyFailure?.reason
                ? { destinationPolicyReason: failed.destinationPolicyFailure.reason }
                : {}),
              unreachable,
            }),
          ),
        );
        if (unreachable) unreachableMcpServers.add(failed.registryId);
      }
      if (
        !(failed instanceof PrefixedMcpServer) ||
        (failed.registryId !== CODEX_APPS_MCP_SERVER_ID &&
          !optionalServerIds.has(failed.registryId))
      ) {
        continue;
      }
      const error = connected.errors.get(failed);
      const destinationPolicyReason = failed.destinationPolicyFailure?.reason;
      if (setupCancelled()) {
        // The turn that wanted this server is gone; nothing failed for it.
        console.info("[mcp] optional server setup ended by cancellation", {
          serverId: failed.registryId,
          serverOrigin: failed.serverOrigin,
        });
        continue;
      }
      console.warn(
        failed.registryId === CODEX_APPS_MCP_SERVER_ID
          ? "[mcp] Codex Apps setup failed; reconnect or retry before relying on its tools"
          : "[mcp] optional server failed to connect/list tools; skipping it for this turn",
        {
          ...mcpErrorFields(error, "mcp_connect_failed", failed.registryId),
          ...(destinationPolicyReason ? { destinationPolicyReason } : {}),
        },
      );
    }
  };
  const connectEntryGroups = async (
    required: typeof servers,
    bestEffort: typeof servers,
    execution: ToolPreparationPhaseMeasurement["execution"],
  ): Promise<{
    required: ConnectedMcpServerBatches | null;
    bestEffort: ConnectedMcpServerBatches | null;
  }> => {
    const [requiredResult, bestEffortResult] = await Promise.allSettled([
      connectEntries(required, true, "required_connect", execution),
      connectEntries(bestEffort, false, "optional_connect", execution),
    ]);
    const connectedBestEffort =
      bestEffortResult.status === "fulfilled" ? bestEffortResult.value : null;
    if (requiredResult.status === "rejected") {
      await connectedBestEffort?.close().catch(() => undefined);
      throw requiredResult.reason;
    }
    if (bestEffortResult.status === "rejected") {
      for (const entry of bestEffort) {
        if (entry.server instanceof PrefixedMcpServer) entry.server.releaseAggregateBudget();
      }
    }
    return { required: requiredResult.value, bestEffort: connectedBestEffort };
  };
  // Built-in tools claim their model names and budget before any connector
  // lists, so a connector's tool can never displace or impersonate one.
  let localToolServer: AttemptDefinitionMcpServer | null = attemptToolDefinitions.length
    ? new AttemptDefinitionMcpServer(
        attemptToolDefinitions,
        aggregateToolBudget,
        options.subjectId ?? "worker:mcp-model",
        unavailableMcpServers,
      )
    : null;
  const connectedEager = await connectEntryGroups(
    eagerRequiredEntries,
    eagerBestEffortEntries,
    "blocking",
  ).catch(async (error: unknown) => {
    // The built-in tool server is created first; free its budget share too.
    await localToolServer?.close().catch(() => undefined);
    throw error;
  });
  const connectedEagerRequired = connectedEager.required;
  const connectedEagerBestEffort = connectedEager.bestEffort;
  warnBestEffortFailures(connectedEagerBestEffort);
  let connectedDeferredRequired: ConnectedMcpServerBatches | null = null;
  let connectedDeferredBestEffort: ConnectedMcpServerBatches | null = null;
  // Eager servers must connect before disclosure, but their complete execution
  // catalog is still independent of the first model request. The same deferred
  // lifecycle owns catalog work even when no server needs a deferred connection.
  const exposesDeferredPreparation =
    deferNonEager &&
    (deferredEntries.length > 0 || options.deferredPreparationStart === "provider-dispatch");
  const closePublishedServers = async (): Promise<void> => {
    await localToolServer?.close().catch(() => undefined);
    await connectedEagerBestEffort?.close().catch(() => undefined);
    await connectedEagerRequired?.close().catch(() => undefined);
  };
  const closeUnstartedPreparation = async (): Promise<void> => {
    await Promise.all(deferredEntries.map((entry) => entry.server.close().catch(() => undefined)));
    await closePublishedServers();
  };
  // Set below only in host-joins mode, before any deferred preparation runs.
  let eagerToolsListed: Promise<void> | undefined;
  const completePreparation = async (): Promise<PreparedAgentTools> => {
    const execution = exposesDeferredPreparation ? "background" : "blocking";
    let attemptToolEnvironment: AttemptToolEnvironment | null = null;
    let toolGatewayCatalog: ToolGatewayCatalog | null = null;
    let toolGateway: ToolGateway | null = null;
    try {
      // Nothing in the deferred catalog may outrun a failed eager list,
      // whichever starts first.
      if (eagerToolsListed) await eagerToolsListed;
      const connectedDeferred = await connectEntryGroups(
        deferredRequiredEntries,
        deferredBestEffortEntries,
        execution,
      );
      connectedDeferredRequired = connectedDeferred.required;
      connectedDeferredBestEffort = connectedDeferred.bestEffort;
      warnBestEffortFailures(connectedDeferredBestEffort);
      const activeMcpServers = [
        ...(connectedEagerRequired?.active ?? []),
        ...(connectedEagerBestEffort?.active ?? []),
        ...(connectedDeferredRequired?.active ?? []),
        ...(connectedDeferredBestEffort?.active ?? []),
      ];
      // Eager servers come first here and in the first-request freeze below,
      // so both fix one consistent admission order.
      PrefixedMcpServer.sequenceAggregateBudget(aggregateToolBudget, activeMcpServers);
      attemptToolEnvironment = await measureToolPreparationPhase(
        options,
        "attempt_catalog_build",
        async () =>
          await prepareAttemptToolEnvironment(
            activeMcpServers,
            registry,
            resolvedMcpConnectionIds,
            options,
            settings.modelToolOutputTruncationTokens,
            unavailableMcpServers,
          ),
        execution,
      );
      if (attemptToolEnvironment && localToolServer) {
        localToolServer.bindAttemptToolEnvironment(attemptToolEnvironment);
      }
      if (attemptToolEnvironment) {
        await measureToolPreparationPhase(
          options,
          "attempt_catalog_persist",
          async () => {
            await options.onAttemptToolCatalog?.(attemptToolEnvironment!.catalog);
          },
          execution,
        );
      }
      if (options.workspaceToolGateway) {
        const prepared = await measureToolPreparationPhase(
          options,
          "workspace_gateway_catalog_build",
          async () =>
            await prepareWorkspaceToolGatewayEnvironment(activeMcpServers, registry, options),
          execution,
        );
        toolGatewayCatalog = prepared.catalog;
        toolGateway = prepared.gateway;
      }
      return {
        mcpServers: localToolServer ? [...activeMcpServers, localToolServer] : activeMcpServers,
        toolGatewayCatalog,
        toolGateway,
        attemptToolCatalog: attemptToolEnvironment?.catalog ?? null,
        attemptToolEnvironment,
        inputWaitYield,
        // Keep this by-reference so connector approval can observe an identity
        // resolved while best-effort preparation was running in parallel.
        resolvedMcpConnectionIds,
        close: async () => {
          let firstError: unknown;
          if (localToolServer) {
            try {
              await localToolServer.close();
            } catch (error) {
              firstError ??= error;
            }
          }
          for (const connected of [
            connectedDeferredBestEffort,
            connectedDeferredRequired,
            connectedEagerBestEffort,
            connectedEagerRequired,
          ]) {
            if (!connected) continue;
            try {
              await connected.close();
            } catch (error) {
              firstError ??= error;
            }
          }
          if (firstError !== undefined) throw firstError;
        },
        codexConnectorNamespaces,
        unavailableMcpServers,
        unreachableMcpServers,
      };
    } catch (error) {
      // In deferred mode the eager and in-process servers have already been
      // published to the Agent. The provisional PreparedAgentTools below owns
      // them until turn finalization; a background preparation failure may
      // clean up only resources acquired by that deferred preparation.
      if (!exposesDeferredPreparation) {
        await closePublishedServers();
      }
      await connectedDeferredBestEffort?.close().catch(() => undefined);
      await connectedDeferredRequired?.close().catch(() => undefined);
      throw error;
    }
  };

  if (!exposesDeferredPreparation) {
    return await completePreparation();
  }

  // One preparation and completion fence, regardless of whether provider
  // dispatch or an earlier real tool demand starts it. Merely observing ready
  // must not start synchronous catalog work on the first-request path.
  let preparation: Promise<PreparedAgentTools> | null = null;
  let preparationClosed = false;
  let resolveReady!: (value: PreparedAgentTools) => void;
  let rejectReady!: (reason: unknown) => void;
  const ready = new Promise<PreparedAgentTools>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const startDeferredPreparation = (): void => {
    if (preparation || preparationClosed) return;
    preparation = Promise.resolve().then(completePreparation);
    void preparation.then(resolveReady, rejectReady);
  };
  if (options.deferredPreparationStart !== "provider-dispatch") startDeferredPreparation();
  localToolServer?.bindAttemptToolEnvironmentProvider(async () => {
    startDeferredPreparation();
    const prepared = await ready;
    if (!prepared.attemptToolEnvironment) {
      throw new Error("local model tool server has no exact attempt authority");
    }
    return prepared.attemptToolEnvironment;
  });
  let preparationSettled = false;
  void ready.then(
    () => {
      preparationSettled = true;
    },
    () => {
      // The exact rejection remains on ready and crosses the model fence.
    },
  );
  void ready.catch(() => undefined);
  const hostJoinsEagerListing = options.eagerToolListing === "host-joins";
  try {
    const eagerActive = [
      ...(connectedEagerRequired?.active ?? []),
      ...(connectedEagerBestEffort?.active ?? []),
    ];
    PrefixedMcpServer.sequenceAggregateBudget(aggregateToolBudget, eagerActive);
    const listing = measureToolPreparationPhase(
      options,
      "eager_tool_list",
      async () => {
        // Fails fast on the first rejection. It counts as a customer's only
        // when no listing of ours is still running or failed, so a failure
        // of ours alongside a customer's stays ours.
        const listed = new Set<MCPServer>();
        await Promise.all(
          eagerActive.map(async (server) => {
            if (!(server instanceof PrefixedMcpServer)) return;
            try {
              await server.freezeTools();
              listed.add(server);
            } catch (error) {
              const oursUnsettled = eagerActive.some(
                (other) =>
                  other !== server &&
                  other instanceof PrefixedMcpServer &&
                  other.serverOrigin !== "customer" &&
                  !listed.has(other),
              );
              attributeMcpSetupFailure(error, [error], oursUnsettled);
              throw error;
            }
          }),
        );
      },
      hostJoinsEagerListing ? "background" : "blocking",
    );
    if (hostJoinsEagerListing) {
      // The handle below is published now, so its owner releases every
      // server through close(). A failed list fences later demand exactly as
      // the blocking path does; the host's join rethrows the same error.
      eagerToolsListed = listing.catch((error: unknown) => {
        preparationClosed = true;
        if (!preparation) rejectReady(error);
        throw error;
      });
      void eagerToolsListed.catch(() => undefined);
    } else {
      await listing;
    }
  } catch (error) {
    // Publication did not complete, so no caller can own these resources.
    // Join the bounded deferred preparation and let its complete owner close
    // every server when available; if preparation itself failed, it already
    // released deferred resources and this scope still owns eager/local ones.
    preparationClosed = true;
    if (!preparation) rejectReady(error);
    const fullyPrepared = preparation ? await ready.catch(() => null) : null;
    if (fullyPrepared) {
      await fullyPrepared.close().catch(() => undefined);
    } else if (!preparation) {
      await closeUnstartedPreparation();
    } else {
      await closePublishedServers();
    }
    throw error;
  }

  const deferredServers = deferredEntries.map(
    (entry) =>
      new DeferredPreparedMcpServer(
        entry.server.registryId,
        () => preparationSettled,
        async () => {
          startDeferredPreparation();
          const prepared = await ready;
          return prepared.mcpServers.includes(entry.server) ? entry.server : null;
        },
      ),
  );
  return {
    mcpServers: [
      ...(connectedEagerRequired?.active ?? []),
      ...(connectedEagerBestEffort?.active ?? []),
      ...deferredServers,
      ...(localToolServer ? [localToolServer] : []),
    ],
    toolGatewayCatalog: null,
    toolGateway: null,
    attemptToolCatalog: null,
    attemptToolEnvironment: null,
    inputWaitYield,
    resolvedMcpConnectionIds,
    close: async () => {
      preparationClosed = true;
      if (!preparation) {
        rejectReady(new Error("Deferred tool preparation closed before it started"));
        await closeUnstartedPreparation();
        return;
      }
      let prepared: PreparedAgentTools;
      try {
        prepared = await ready;
      } catch (error) {
        // completePreparation already released any deferred resources. The
        // provisional owner must still release the eager and in-process
        // servers that remained live so the Agent could observe the original
        // preparation failure instead of a synthetic "server is closed" race.
        await closePublishedServers();
        throw error;
      }
      await prepared.close();
    },
    codexConnectorNamespaces,
    unavailableMcpServers,
    unreachableMcpServers,
    ready,
    startDeferredPreparation,
    ...(eagerToolsListed ? { eagerToolsListed } : {}),
  };
}
