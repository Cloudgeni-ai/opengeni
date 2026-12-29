import type { Agent, MCPServer } from "@openai/agents";
import type { Settings } from "@opengeni/config";
import {
  rarelyUsedRuntimeToolsSearchable,
  toolResultReaderInEveryRequest,
} from "@opengeni/contracts";
import type { BuildAgentOptions } from "../agent/build-options";
import { HARNESS_CONTROL_MCP_SERVER_ID } from "../codex-tool-search";
import { type ConnectedToolAccount } from "../lazy-tool-transport/connected-accounts";
import { catalogConnectCardRequest } from "../lazy-tool-transport/discovery-card";
import { catalogConnectableIntegrationLookup } from "../lazy-tool-transport/connectable-integrations";
import { installLazyToolRuntime } from "../lazy-tool-transport";
import type { McpToolReference } from "../mcp-model-tool-name";
import { AttemptDefinitionMcpServer } from "../mcp/attempt-definition-server";
import { PrefixedMcpServer } from "../mcp/prefixed-mcp-server";
import { mcpServerRegistryId, onlyAccountName } from "../mcp/server-identity";
import { DeferredPreparedMcpServer } from "../mcp/server-lifecycle";
import { createToolSelector } from "../tool-discovery-decision";
import { mcpServerDefersModelSchemas } from "./mcp-approval-policy";
import { warnMcpModelNameCollision } from "./tool-name-resolution";

/**
 * The lazy tool transport this attempt installs, or undefined when it has no
 * search router: no transport, or the deployment turned tool search off and
 * the session never exposed the router.
 */
export function lazyToolTransportFor(
  settings: Settings,
  options: Pick<BuildAgentOptions, "lazyToolTransport" | "agentConfig" | "toolRouterInHistory">,
): NonNullable<BuildAgentOptions["lazyToolTransport"]> | undefined {
  const transport =
    options.lazyToolTransport ??
    (options.agentConfig && options.toolRouterInHistory ? "generic_dispatch" : undefined);
  if (!transport) return undefined;
  const enabled =
    transport === "codex_native" ? settings.codexToolSearchEnabled : settings.lazyToolSearchEnabled;
  if (!enabled && !(options.agentConfig && options.toolRouterInHistory)) return undefined;
  return transport;
}

/**
 * Install the explicitly resolved progressive-disclosure transport. The legacy
 * rollout flag remains only an on/off switch; provider selection never depends
 * on the unrelated sandbox structured-tool Boolean.
 *
 * Every route uses ordinary search/list/invoke controls. Exact MCP objects
 * may finish materializing after the first request begins.
 * A remembered authorized name binds through resolveMissingFunctionTool after
 * that catalog is ready. Classification is origin, not transport: the same
 * always-visible base set, eager MCP tools, and authorized first-party harness
 * control tools are in the first request on every path. Selected schemas are
 * frozen in append-only history; a valid dispatcher call is renamed and bound by
 * the same hook before approval and execution.
 */
export function maybeInstallLazyToolTransport(
  agent: Agent<any, any>,
  settings: Settings,
  options: BuildAgentOptions,
): void {
  const transport = lazyToolTransportFor(settings, options);
  if (!transport) return;

  const mcpServers = options.mcpServers ?? [];
  // Prepared servers use exact model-name mappings, not SDK lifecycle names
  // or parseable prefixes. Preserve legacy embedded/test-server classification.
  const mcpServerIds = new Set(mcpServers.map((server) => mcpServerRegistryId(server)));
  // A best-effort server (optional, connection-backed or Codex Apps) never
  // joins the first-request barrier on a turn that defers preparation, so
  // there its tools arrive behind search. A turn that prepares every server
  // first (an approval or an answer to the agent's question) would otherwise
  // list its eager tools in the first request, and the tool block would flip
  // between attempts of one chat. Its tools stay behind search on every turn.
  for (const server of mcpServers) {
    if (server instanceof PrefixedMcpServer && server.preparesBestEffort()) {
      server.deferModelToolSchemaAccounting();
    }
  }
  const deferredMcpServerIds = new Set(
    mcpServers
      .filter((server) => mcpServerDefersModelSchemas(server))
      .map((server) => mcpServerRegistryId(server)),
  );
  const harnessControlServer = mcpServers.find(
    (server) => mcpServerRegistryId(server) === HARNESS_CONTROL_MCP_SERVER_ID,
  );
  const lazyRuntime = installLazyToolRuntime(
    agent as unknown as Parameters<typeof installLazyToolRuntime>[0],
    transport,
    mcpServerIds,
    options.toolPreparationReady,
    deferredMcpServerIds,
    new Set(options.preparationIndependentToolNames ?? []),
    () => {
      const identities = new Map<string, string>();
      for (const server of mcpServers) {
        if (!(server instanceof PrefixedMcpServer || server instanceof DeferredPreparedMcpServer))
          continue;
        for (const name of server.modelToolNames()) {
          // Server lists are disjoint by model name (the shared budget leaves a
          // taken name out), so this is only a backstop: keep the first owner.
          if (identities.has(name)) {
            warnMcpModelNameCollision(name, identities.get(name)!, server.registryId);
            continue;
          }
          identities.set(name, server.registryId);
        }
      }
      return identities;
    },
    options.agentConfig != null,
    options.toolRouterInHistory === true,
    options.startToolPreparation,
    new Set(
      mcpServers
        .filter(
          (server) =>
            (server as MCPServer & { deferredPreparation?: boolean }).deferredPreparation === true,
        )
        .map((server) => mcpServerRegistryId(server)),
    ),
    () => {
      const names = new Set<string>();
      for (const server of mcpServers) {
        if (!(server instanceof PrefixedMcpServer)) continue;
        for (const name of server.firstRequestModelToolNames()) names.add(name);
      }
      return names;
    },
    options.toolSearchDecisionModel
      ? createToolSelector(options.toolSearchDecisionModel, {
          ...(options.onToolSelectionError ? { onError: options.onToolSelectionError } : {}),
          loadThreshold: options.toolSearchLoadThreshold,
        })
      : undefined,
    () => options.unavailableMcpServers ?? new Map(),
    harnessControlServer ? catalogConnectableIntegrationLookup(harnessControlServer) : undefined,
    () => {
      // A labelled account route is a connected account: its connector, the
      // account when the connector has several, and the kind of need it serves.
      const accounts = new Map<string, ConnectedToolAccount>();
      for (const server of mcpServers) {
        if (!(server instanceof PrefixedMcpServer || server instanceof DeferredPreparedMcpServer))
          continue;
        const route = server.connectedAccountRoute();
        if (!route) continue;
        const account: ConnectedToolAccount = {
          source: server.registryId,
          // The connector's default account says so, as its tools' account line does.
          // A connector's only account is named by its model label's account.
          label: route.account
            ? `${route.connector} (${route.account}${route.defaultAccount === route.model ? ", the default" : ""})`
            : `${route.connector} (${onlyAccountName(route)})`,
          connector: route.connector,
          ...(route.kind ? { kind: route.kind } : {}),
          ...(route.providerDomain ? { providerDomain: route.providerDomain } : {}),
          ...(route.defaultAccount ? { isDefault: route.defaultAccount === route.model } : {}),
          missingAccess: (name) => server.missingToolAccess(name),
        };
        for (const name of server.modelToolNames()) accounts.set(name, account);
      }
      return accounts;
    },
    options.toolSearchMeaningRanker,
    () => {
      // What reference names (`server.tool`) resolve by, by model name.
      const references = new Map<string, McpToolReference>();
      for (const server of mcpServers) {
        if (!(server instanceof PrefixedMcpServer || server instanceof DeferredPreparedMcpServer))
          continue;
        for (const name of server.modelToolNames()) {
          const reference = server.toolReference(name);
          if (reference && !references.has(name)) references.set(name, reference);
        }
      }
      return references;
    },
    options.toolRouterExpected !== false,
    harnessControlServer ? catalogConnectCardRequest(harnessControlServer) : undefined,
    rarelyUsedRuntimeToolsSearchable(options.firstRequestToolsRevision ?? 0),
    toolResultReaderInEveryRequest(options.firstRequestToolsRevision ?? 0),
    options.repositorySkillReader === "searchable",
  );
  const attemptTools = mcpServers.find(
    (server): server is AttemptDefinitionMcpServer => server instanceof AttemptDefinitionMcpServer,
  );
  if (attemptTools) {
    lazyRuntime.callDisclosure = (toolName) => attemptTools.callDisclosure(toolName);
  }
  if (options.openingToolNames?.length) lazyRuntime.loadAtOpening(options.openingToolNames);
}
