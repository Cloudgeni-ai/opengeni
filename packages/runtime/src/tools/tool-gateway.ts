import type { MCPServer } from "@openai/agents";
import type { Settings } from "@opengeni/config";
import type { ToolGatewayCatalog } from "@opengeni/contracts";
import {
  type ToolGateway,
  type ToolGatewayDefinition,
  createWorkspaceToolGateway,
  digestCanonicalJson,
} from "@opengeni/tool-gateway";
import {
  MCP_MAX_CONCURRENT_SERVER_OPERATIONS,
  MCP_MAX_RESPONSE_BYTES,
  boundedParallelMap,
} from "../mcp-network";
import { runRecoverableMcpOperation } from "../mcp-operation-dispatch";
import { type RunMcpCredentials, isRunMcpCredentialError } from "../mcp-run-credentials";
import { PrefixedMcpServer, configuredMcpOperationRecovery } from "../mcp/prefixed-mcp-server";
import { attributeMcpSetupFailure } from "../mcp/transport-errors";
import {
  type McpCallIdentity,
  attemptToolApproval,
  attemptToolCallMeta,
  attemptToolCodemodePath,
  attemptToolSource,
} from "./attempt-tool-catalog";
import { normalizedCredentialTargetUrl } from "./attempt-tool-scope";
import type { PrepareToolsOptions } from "./prepare-tools-options";
import { activeModelToolInvocation } from "./tool-invocation";

export async function prepareWorkspaceToolGatewayEnvironment(
  servers: MCPServer[],
  registry: ReadonlyMap<string, Settings["mcpServers"][number]>,
  options: PrepareToolsOptions,
): Promise<{ catalog: ToolGatewayCatalog; gateway: ToolGateway }> {
  if (!options.accountId || !options.workspaceId || !options.workspaceToolGateway) {
    throw new Error("workspace tool gateway requires account and workspace scope");
  }
  const prepared = await prepareToolGatewayDefinitionsFromServers(servers, registry);
  // Map before filtering: the filter must see each tool's effective approval
  // (a saved Allow over a recommended Ask), not only the provider default.
  const mappedDefinitions = options.workspaceToolGateway.mapDefinition
    ? prepared.definitions.map(options.workspaceToolGateway.mapDefinition)
    : prepared.definitions;
  const definitions = options.workspaceToolGateway.filterDefinition
    ? mappedDefinitions.filter(options.workspaceToolGateway.filterDefinition)
    : mappedDefinitions;
  return createWorkspaceToolGateway({
    accountId: options.accountId,
    workspaceId: options.workspaceId,
    generation: options.workspaceToolGateway.generation ?? 1,
    definitions,
    ...(options.workspaceToolGateway.createdAt
      ? { createdAt: options.workspaceToolGateway.createdAt }
      : {}),
    ...(options.workspaceToolGateway.authorize
      ? { authorize: options.workspaceToolGateway.authorize }
      : {}),
    ...(options.workspaceToolGateway.resolveApproval
      ? { resolveApproval: options.workspaceToolGateway.resolveApproval }
      : {}),
    ...(options.workspaceToolGateway.requireApproval
      ? { requireApproval: options.workspaceToolGateway.requireApproval }
      : {}),
    ...(options.workspaceToolGateway.resolveArguments
      ? { resolveArguments: options.workspaceToolGateway.resolveArguments }
      : {}),
  });
}

export async function prepareToolGatewayDefinitionsFromServers(
  servers: MCPServer[],
  registry: ReadonlyMap<string, Settings["mcpServers"][number]>,
  callIdentity?: McpCallIdentity,
  externalIdentityTargets: readonly { id: string; url: string }[] = [],
  runMcpCredentials?: RunMcpCredentials,
  /** Codemode paths use each server's readable namespace (an agent attempt), not its id. */
  readablePaths = false,
): Promise<{
  servers: { server: PrefixedMcpServer; config: Settings["mcpServers"][number] }[];
  definitions: ToolGatewayDefinition[];
}> {
  const preparedServers = servers.map((server) => {
    if (!(server instanceof PrefixedMcpServer)) {
      throw new Error("tool gateway received an unknown MCP server implementation");
    }
    const config = registry.get(server.registryId);
    if (!config) {
      throw new Error(`tool gateway lost MCP registry entry: ${server.registryId}`);
    }
    return { server, config };
  });
  // Network listings run within the concurrency bound; ordered admission
  // happens afterwards, so a slow early server never blocks later listings.
  await boundedParallelMap(preparedServers, MCP_MAX_CONCURRENT_SERVER_OPERATIONS, ({ server }) =>
    server.prefetchTools(),
  );
  // A failure of ours alongside a customer's stays ours: the rethrown list
  // failure counts as a customer's only when every server of ours listed
  // (the map stops scheduling after the first failure).
  const listFailures: unknown[] = [];
  const listed = new Set<PrefixedMcpServer>();
  const perServerDefinitions = await boundedParallelMap(
    preparedServers,
    MCP_MAX_CONCURRENT_SERVER_OPERATIONS,
    async ({ server, config }): Promise<ToolGatewayDefinition[]> => {
      const internalIdentity = callIdentity ? { ...callIdentity } : undefined;
      if (internalIdentity) delete internalIdentity.initiatingHumanExternalIdentity;
      const serverIdentity = callIdentity
        ? {
            workspaceId: callIdentity.workspaceId,
            sessionId: callIdentity.sessionId,
            turnId: callIdentity.turnId,
            attemptId: callIdentity.attemptId,
            initiatingHumanSubjectId: callIdentity.initiatingHumanSubjectId,
            ...internalIdentity,
            ...(externalIdentityTargets.some(
              (target) =>
                target.id === config.id &&
                normalizedCredentialTargetUrl(target.url) ===
                  normalizedCredentialTargetUrl(config.url),
            )
              ? {
                  initiatingHumanExternalIdentity:
                    callIdentity.initiatingHumanExternalIdentity ?? null,
                }
              : {}),
          }
        : undefined;
      const tools = await server.freezeTools().catch((error: unknown) => {
        listFailures.push(error);
        throw error;
      });
      listed.add(server);
      return tools.map((tool) => {
        const toolName = server.unprefixedToolName(tool.name);
        return {
          identity: { serverId: server.registryId, toolName },
          modelName: tool.name,
          // Agents call a tool by its readable `server.tool` path. Published
          // Sites address workspace tools by `[server id, tool]` paths derived
          // from identity alone (workspace-tool-target), so those stay as they are.
          codemodePath: attemptToolCodemodePath(
            server.registryId,
            toolName,
            readablePaths ? server.namespace : server.registryId,
          ),
          ...(tool.title ? { title: tool.title } : {}),
          ...(tool.description ? { description: tool.description } : {}),
          inputSchema: tool.inputSchema,
          ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
          ...(tool.icons ? { icons: tool.icons } : {}),
          source: attemptToolSource(server.registryId),
          approval: attemptToolApproval(config, toolName, tool),
          effectAuthorityDigest: digestCanonicalJson({
            version: 1,
            serverId: server.registryId,
            toolName,
            endpoint: config.url,
            connectionRef: config.connectionRef ?? null,
            authority: server.catalogEffectAuthority(toolName) ?? null,
          }),
          ...(config.connectionRef ? { requiresProviderPreflight: true } : {}),
          ...(config.connectionRef || server.catalogApprovalAuthority() !== undefined
            ? {
                approvalAuthorityDigest: digestCanonicalJson({
                  version: 1,
                  serverId: server.registryId,
                  toolName,
                  connectionRef: config.connectionRef ?? null,
                  authority: server.catalogApprovalAuthority() ?? null,
                }),
              }
            : {}),
          ...(server.hasCatalogCallPreflight()
            ? {
                preflightCall: async ({ call, context }) =>
                  await server.preflightCatalogTool(toolName, call.arguments, {
                    ...(context.signal ? { signal: context.signal } : {}),
                  }),
              }
            : {}),
          execute: async (args, context) => {
            try {
              runMcpCredentials?.assertAvailable(config.id);
            } catch (error) {
              if (!isRunMcpCredentialError(error)) throw error;
              return {
                isError: true,
                content: [{ type: "text", text: error.message }],
              };
            }
            const recovery = configuredMcpOperationRecovery(server, toolName);
            // A recoverable operation must finish in one exchange, so it never asks.
            const mcpInput =
              context.caller.kind === "model" && !recovery
                ? activeModelToolInvocation(tool.name)?.mcpInput
                : undefined;
            const execute = async () =>
              await server.executeCatalogTool(
                toolName,
                args,
                attemptToolCallMeta(server.registryId, context, serverIdentity),
                {
                  ...(context.signal ? { signal: context.signal } : {}),
                  maxResultBytes: MCP_MAX_RESPONSE_BYTES,
                  ...(context.transportMeta?.targetedCall === true
                    ? { propagateInvocationErrors: true }
                    : {}),
                  ...(mcpInput ? { mcpInput } : {}),
                },
              );
            if (!recovery) return await execute();
            if (!recovery.supported || !["model", "codemode"].includes(context.caller.kind)) {
              throw new Error(
                "MCP operation recovery requires an exact attempt and remote brokered execution",
              );
            }
            return await runRecoverableMcpOperation(
              {
                operationId: context.operationId,
                ...(context.sourceCallId === undefined
                  ? {}
                  : { sourceCallId: context.sourceCallId }),
                serverId: server.registryId,
                originalTool: toolName,
                observerTool: recovery.policy[toolName]!.observerTool,
                destinationDigest: recovery.destinationDigest,
                argumentDigest: digestCanonicalJson(args),
              },
              recovery.persistence,
              execute,
            );
          },
        };
      });
    },
  ).catch((error: unknown) => {
    attributeMcpSetupFailure(
      error,
      listFailures,
      preparedServers.some(
        ({ server }) => server.serverOrigin !== "customer" && !listed.has(server),
      ),
    );
    throw error;
  });
  return { servers: preparedServers, definitions: perServerDefinitions.flat() };
}
