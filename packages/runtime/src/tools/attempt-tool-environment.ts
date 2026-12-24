import type { MCPServer } from "@openai/agents";
import {
  type AttemptToolDefinition,
  type AttemptToolEnvironment,
  createAttemptToolEnvironment,
} from "@opengeni/codemode";
import { McpOperationRecoverySchema, type Settings } from "@opengeni/config";
import { DEFAULT_FIRST_PARTY_MCP_PERMISSIONS } from "@opengeni/contracts";
import {
  type PreparedToolGatewayCallLifecycle,
  type ToolGatewayCallLifecycle,
  type ToolGatewayCatalogWarning,
  digestCanonicalJson,
} from "@opengeni/tool-gateway";
import { type PrefixedMcpServer, mcpOperationRecoveryByServer } from "../mcp/prefixed-mcp-server";
import {
  modelToolTextBudgetBytes,
  wrapAttemptToolDefinitions,
  wrapAttemptToolExecute,
} from "../model-tool-result-store";
import { createSecretArgumentResolver } from "../secret-argument-resolution";
import {
  redactingAttemptToolDefinitions,
  secretRedactingExecute,
} from "../tool-output-secret-redaction";
import type { ToolReviewReadOptions } from "../tool-review-current-values";
import { attemptToolScope } from "./attempt-tool-scope";
import { installAttemptConnectorActionGatewayLifecycle } from "./connector-action-gateway";
import { toolIdentityKey } from "./connector-action-policy";
import type { PrepareToolsOptions } from "./prepare-tools-options";
import { prepareToolGatewayDefinitionsFromServers } from "./tool-gateway";
import { activeModelToolInvocation } from "./tool-invocation";

export async function prepareAttemptToolEnvironment(
  servers: MCPServer[],
  registry: ReadonlyMap<string, Settings["mcpServers"][number]>,
  resolvedMcpConnectionIds: ReadonlyMap<string, string>,
  options: PrepareToolsOptions,
  defaultModelToolOutputTruncationTokens: number,
  unavailableSink?: Map<string, string>,
): Promise<AttemptToolEnvironment | null> {
  const scope = attemptToolScope(options);
  if (!scope) return null;
  const prepared = await prepareToolGatewayDefinitionsFromServers(
    servers,
    registry,
    {
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
      turnId: scope.turnId,
      attemptId: scope.attemptId,
      initiatingHumanSubjectId: options.initiatingHumanSubjectId ?? null,
      initiatingHumanExternalIdentity: options.initiatingHumanExternalIdentity ?? null,
    },
    options.sessionAttachedRemoteMcpTargets,
    options.runMcpCredentials,
    true,
  );
  const serversByRegistryId = new Map(
    prepared.servers.map(({ server }) => [server.registryId, server]),
  );
  const { toolOutputSecretRedaction: redaction, modelToolResultStore: resultStore } = options;
  const modelToolOutputBudget = () => ({
    maxTextBytes: modelToolTextBudgetBytes(
      options.modelToolOutputTruncationTokens?.() ?? defaultModelToolOutputTruncationTokens,
    ),
  });
  // A built-in tool keeps its identity: a connector tool claiming the same
  // identity under another name is left out, rather than both being refused.
  const builtInIdentities = new Set(
    (options.attemptToolDefinitions ?? []).map(({ identity }) => toolIdentityKey(identity)),
  );
  const definitions = installAttemptConnectorActionGatewayLifecycle(
    [
      ...prepared.definitions
        .filter(({ identity }) => !builtInIdentities.has(toolIdentityKey(identity)))
        .map((definition): AttemptToolDefinition => {
          // Keep only what a call needs: a closure over the definition would
          // hold one more copy of it for every tool of the turn. The layers
          // around it are made at the call, so a tool nobody calls holds none.
          const { identity, execute } = definition;
          return {
            ...definition,
            execute: async (args, context) => {
              const server = serversByRegistryId.get(identity.serverId);
              return await wrapAttemptToolExecute(
                secretRedactingExecute(execute, redaction, identity),
                resultStore,
                identity,
                server?.hasModelToolResultProjection()
                  ? (result) =>
                      server.projectModelToolResult(
                        identity.toolName,
                        result,
                        modelToolOutputBudget(),
                      )
                  : undefined,
              )(args, context);
            },
          };
        }),
      ...wrapAttemptToolDefinitions(
        redactingAttemptToolDefinitions(
          options.attemptToolDefinitions ?? [],
          options.toolOutputSecretRedaction,
        ),
        options.modelToolResultStore,
      ),
    ],
    registry,
    resolvedMcpConnectionIds,
    options.attemptConnectorActionBindings ?? [],
    options.connectorActionPolicy,
    options.mcpAccountLabels,
    new Map(
      prepared.servers.map(({ server }) => [
        server.registryId,
        (name: string, args: Record<string, unknown>, readOptions?: ToolReviewReadOptions) =>
          server.reviewContext(name, args, readOptions),
      ]),
    ),
    (serverId, toolName) =>
      serversByRegistryId.get(serverId)?.bridgeListsOnlyReads(toolName) ?? false,
  );
  const subjectId = options.subjectId ?? "worker:mcp-model";
  const secretArguments = createSecretArgumentResolver({ resolver: options.secretResolver });
  const { authorizeAttemptExecution } = options;
  const guardedDefinitions = authorizeAttemptExecution
    ? definitions.map((definition) => ({
        ...definition,
        lifecycle: new AuthorizedLifecycle(authorizeAttemptExecution, definition.lifecycle),
      }))
    : definitions;
  const environment = createAttemptToolEnvironment({
    scope,
    firstPartyMcpPermissions: options.firstPartyPermissions ?? [
      ...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
    ],
    generation: options.attemptToolCatalogGeneration ?? 1,
    definitions: guardedDefinitions,
    confirmModelApproval: ({ modelName, subjectId: callerSubjectId }) =>
      callerSubjectId === subjectId &&
      activeModelToolInvocation(modelName)?.approvalConfirmed === true,
    ...(options.attemptToolAuthorize ? { authorize: options.attemptToolAuthorize } : {}),
    ...(secretArguments ? { resolveArguments: secretArguments } : {}),
    ...(unavailableSink
      ? { onWarnings: (warnings) => noteToolCatalogOmissions(warnings, unavailableSink) }
      : {}),
  });
  for (const { server } of prepared.servers) {
    server.bindAttemptToolEnvironment(environment, subjectId);
  }
  return environment;
}

/**
 * A tool's checks, and before it runs the proof that this attempt still may.
 * A class because a turn prepares hundreds of tools and calls a few.
 */
class AuthorizedLifecycle implements ToolGatewayCallLifecycle {
  constructor(
    private readonly authorize: () => Promise<void> | void,
    private readonly checks: ToolGatewayCallLifecycle | undefined,
  ) {}

  async prepare(
    input: Parameters<ToolGatewayCallLifecycle["prepare"]>[0],
  ): Promise<PreparedToolGatewayCallLifecycle> {
    const { authorize } = this;
    const prior = await this.checks?.prepare(input);
    return {
      begin: async () => {
        await authorize();
        await prior?.begin?.();
      },
      ...(prior?.waitingForApproval ? { waitingForApproval: prior.waitingForApproval } : {}),
      ...(prior?.complete ? { complete: prior.complete } : {}),
    };
  }
}

/**
 * Tell the model, through tool_search's unavailable sources, which servers lost
 * tools while the catalog was built. A server that already reported its own,
 * more specific reason keeps it.
 */
function noteToolCatalogOmissions(
  warnings: readonly ToolGatewayCatalogWarning[],
  unavailableSink: Map<string, string>,
): void {
  const omitted = new Map<string, { count: number; full: boolean; names: string[] }>();
  for (const warning of warnings) {
    if (warning.code === "path_disambiguated" || warning.code === "duplicate_identity") continue;
    if (!warning.serverId) continue;
    const entry = omitted.get(warning.serverId) ?? { count: 0, full: false, names: [] };
    entry.count += 1;
    entry.full ||= warning.code === "catalog_entry_limit" || warning.code === "catalog_byte_limit";
    if (entry.names.length < 5 && warning.toolName) entry.names.push(warning.toolName);
    omitted.set(warning.serverId, entry);
  }
  for (const [serverId, { count, full, names }] of omitted) {
    if (unavailableSink.has(serverId)) continue;
    unavailableSink.set(
      serverId,
      `connected, but ${count} of its tools are unavailable this turn (${
        full
          ? "this turn's tool catalog is full"
          : "their definitions conflict with another tool or are invalid"
      })${names.length ? `, for example ${names.join(", ")}` : ""}. Its other tools work.`.slice(
        0,
        1_000,
      ),
    );
  }
}

export function configureMcpOperationRecovery(
  server: PrefixedMcpServer,
  config: Settings["mcpServers"][number],
  options: PrepareToolsOptions,
  destinationUrl: string,
  brokered: boolean,
): PrefixedMcpServer {
  if (config.operationRecovery && options.mcpOperationPersistence) {
    mcpOperationRecoveryByServer.set(server, {
      policy: McpOperationRecoverySchema.parse(config.operationRecovery),
      persistence: options.mcpOperationPersistence,
      destinationDigest: digestCanonicalJson(new URL(destinationUrl).toString()),
      supported: brokered && attemptToolScope(options) !== null,
    });
  }
  return server;
}
