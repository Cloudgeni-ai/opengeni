import type { Agent, MCPServer } from "@openai/agents";
import type { Settings } from "@opengeni/config";
import {
  mcpToolRecommendsApproval,
  toolPolicyActionName,
  toolReviewContextFromSchema,
} from "@opengeni/contracts";
import { isOfficialGmailMcpConfig } from "../gmail-rest-mcp/tools";
import type { McpAccountParameterChoiceError } from "../mcp-account-parameters";
import {
  type McpInputExchange,
  awaitingMcpInput,
  resumedMcpInputAnswer,
} from "../mcp-input-requests";
import { prefixedMcpToolName } from "../mcp-model-tool-name";
import { PrefixedMcpServer } from "../mcp/prefixed-mcp-server";
import { resolvedMcpConnectionId, sessionMcpApprovalConnectionId } from "../mcp/server-identity";
import { DeferredPreparedMcpServer } from "../mcp/server-lifecycle";
import {
  type ApprovalCapableAgent,
  NO_APPROVED_TOOL_CALLS,
  opengeniApprovalHook,
} from "./approval-hooks";
import { attemptToolSource } from "./attempt-tool-catalog";
import { connectorPolicyGoverns, prepareConnectorReview } from "./connector-action-gateway";
import type {
  ConnectorActionPolicyHooks,
  ConnectorActionPolicyPreparation,
  ConnectorActionToolCall,
  ConnectorReadCall,
  ToolReviewReader,
} from "./connector-action-hooks";
import { type ModelToolInvocation, runWithModelToolInvocation } from "./tool-invocation";
import { warnMcpModelNameCollision } from "./tool-name-resolution";

export function mcpServerDefersModelSchemas(server: MCPServer): boolean {
  const candidate = server as MCPServer & {
    deferredPreparation?: unknown;
    modelToolSchemasAreDeferred?: () => boolean;
  };
  return (
    candidate.deferredPreparation === true || candidate.modelToolSchemasAreDeferred?.() === true
  );
}

/** True when the unprefixed tool `name` requires approval under `policy`. */
function mcpToolRequiresApproval(
  policy: boolean | ReadonlySet<string>,
  unprefixedName: string,
): boolean {
  return policy === true || (policy !== false && policy.has(unprefixedName));
}

/** Exact server policy. Prefix matching is only for legacy unwrapped servers. */
type McpApprovalPolicy = {
  prefix: string;
  serverId: string;
  /** How a person knows this server, e.g. in "Linear asks". */
  label: string;
  requireApproval: boolean | ReadonlySet<string>;
  connectorBacked: boolean;
  reviewKind: "generic" | "gmail";
  connectionId: () => string | null;
};

function installMcpApprovalPolicy(
  agent: ApprovalCapableAgent,
  policies: McpApprovalPolicy[],
  connectorActionPolicy?: ConnectorActionPolicyHooks,
  approvedToolCallIds: ReadonlySet<string> = NO_APPROVED_TOOL_CALLS,
): void {
  const approvalRequiredCallIds = new Set<string>();
  const preparations = new Map<string, ConnectorActionPolicyPreparation>();
  const listMcpTools = agent.getMcpTools.bind(agent);
  agent.getMcpTools = async (resolutionContext: unknown) => {
    const tools = await listMcpTools(resolutionContext);
    // How a direct call of each tool is checked, by server and tool name, so
    // an update's paired read is checked exactly as a call of it would be.
    const directCalls = new Map<string, Map<string, ConnectorReadCall>>();
    const identities = new Map<
      string,
      {
        serverId: string;
        toolName: string;
        inputSchema: unknown;
        title?: string;
        accountLabel?: string | undefined;
        connector?: string;
        recommendsApproval: boolean;
        onlyReads: boolean;
        readReview: ToolReviewReader;
        accountChoice: (
          toolName: string,
          args: unknown,
        ) => Promise<McpAccountParameterChoiceError | undefined>;
      }
    >();
    for (const server of agent.mcpServers ?? []) {
      if (!(server instanceof PrefixedMcpServer || server instanceof DeferredPreparedMcpServer))
        continue;
      for (const descriptor of await server.listTools()) {
        if (identities.has(descriptor.name)) {
          warnMcpModelNameCollision(
            descriptor.name,
            identities.get(descriptor.name)!.serverId,
            server.registryId,
          );
          continue;
        }
        const display = server.toolDisplayMetadata(descriptor.name);
        const accountLabel = display?.connector
          ? display.accountLabel
            ? `${display.connector} · ${display.accountLabel}`
            : display.connector
          : display?.accountLabel;
        const toolName = await server.unprefixedToolName(descriptor.name);
        identities.set(descriptor.name, {
          serverId: server.registryId,
          toolName,
          inputSchema: descriptor.inputSchema,
          recommendsApproval: mcpToolRecommendsApproval(descriptor),
          onlyReads: server.bridgeListsOnlyReads(toolName),
          readReview: (name, args, options) => server.reviewContext(name, args, options),
          accountChoice: (name, args) => server.accountParameterChoice(name, args),
          ...(descriptor.title ? { title: descriptor.title } : {}),
          ...(display?.connector ? { connector: display.connector } : {}),
          ...(accountLabel ? { accountLabel } : {}),
        });
      }
    }
    return tools.map((tool) => {
      if (tool.type !== "function") {
        return tool;
      }
      const identity = identities.get(tool.name);
      const policy = identity
        ? policies.find((entry) => entry.serverId === identity.serverId)
        : policies.find((entry) => tool.name.startsWith(entry.prefix));
      if (!policy) {
        return tool;
      }
      const unprefixed = identity?.toolName ?? tool.name.slice(policy.prefix.length);
      const originalNeedsApproval = tool.needsApproval.bind(tool);
      const originalInvoke = tool.invoke.bind(tool);
      // The recommendation: the session's requireApproval or the tool's own
      // tools/list `_meta`. Either one asking makes Ask the default.
      const recommendsApproval =
        mcpToolRequiresApproval(policy.requireApproval, unprefixed) ||
        identity?.recommendsApproval === true;
      const legacyApproval = !policy.connectorBacked && recommendsApproval;
      const serverCalls = directCalls.get(policy.serverId) ?? new Map<string, ConnectorReadCall>();
      directCalls.set(policy.serverId, serverCalls);
      if (!policy.connectorBacked && !legacyApproval && !connectorActionPolicy) {
        serverCalls.set(unprefixed, () => "runs");
        return tool;
      }
      // Opengeni's own servers have no workspace connector policy: only a tool
      // they ask approval for goes through the ledger, as on the gateway path.
      if (!policy.connectorBacked && !legacyApproval && !connectorPolicyGoverns(policy.serverId)) {
        serverCalls.set(unprefixed, () => "runs");
        return tool;
      }
      const connectorCall = (approvalId: string, args: unknown): ConnectorActionToolCall => {
        const connectionId = policy.connectionId();
        if (!connectionId) {
          throw new Error("Connector action is missing its resolved connection identity");
        }
        return {
          approvalId,
          connectionId,
          serverId: policy.serverId,
          toolName: unprefixed,
          arguments: args,
          reviewContext: toolReviewContextFromSchema(identity?.inputSchema, {
            kind: policy.reviewKind,
            ...(identity?.title ? { title: identity.title } : {}),
            ...(identity?.accountLabel ? { accountLabel: identity.accountLabel } : {}),
          }),
          actionName: toolPolicyActionName(unprefixed, identity?.inputSchema, args),
          ...(legacyApproval ? { approvalMode: "session_mcp" as const } : {}),
          defaultDecision: recommendsApproval ? "ask" : "allow",
          ...(identity?.onlyReads ? { onlyReads: true as const } : {}),
        };
      };
      serverCalls.set(unprefixed, connectorCall);
      // A third-party server may ask the person mid-call (MCP elicitation)
      // only where a durable approval can carry the question across a pause.
      const invokeAnswering = async (
        invocation: Omit<ModelToolInvocation, "mcpInput">,
        execute: () => Promise<string>,
      ): Promise<string> => {
        if (!connectorActionPolicy || attemptToolSource(policy.serverId) !== "mcp") {
          return await runWithModelToolInvocation(invocation, execute);
        }
        const answered = resumedMcpInputAnswer(invocation.operationId);
        const mcpInput: McpInputExchange = {
          server: identity?.connector ?? policy.label,
          ...(answered ? { answered } : {}),
        };
        // The SDK pauses the call on this marker and keeps it on the approval.
        // The stand-in result a question leaves behind never reaches the model.
        const paused = () => awaitingMcpInput(mcpInput.requested!) as unknown as string;
        try {
          const output = await runWithModelToolInvocation({ ...invocation, mcpInput }, execute);
          return mcpInput.requested ? paused() : output;
        } catch (error) {
          if (mcpInput.requested) return paused();
          throw error;
        }
      };
      return {
        ...tool,
        needsApproval: opengeniApprovalHook(
          async (
            runContext: Parameters<typeof originalNeedsApproval>[0],
            parsedInput: Parameters<typeof originalNeedsApproval>[1],
            callId: Parameters<typeof originalNeedsApproval>[2],
          ) => {
            // A call the account's values must first be chosen for is never
            // sent; containment returns the choice for this call id instead of
            // asking anyone. Without an id the call itself returns it.
            const choice = callId
              ? await identity?.accountChoice(unprefixed, parsedInput)
              : undefined;
            if (choice) throw choice;
            if (!connectorActionPolicy) {
              return (
                recommendsApproval || (await originalNeedsApproval(runContext, parsedInput, callId))
              );
            }
            if (!callId) {
              throw new Error("Connector action is missing its durable approval identity");
            }
            const preparation = await prepareConnectorReview(
              connectorCall(callId, parsedInput),
              connectorActionPolicy,
              identity?.readReview,
              (approvalId, name, args) =>
                directCalls.get(policy.serverId)?.get(name)?.(approvalId, args),
            );
            preparations.set(callId, preparation);
            if (preparation.managed && preparation.decision === "block") {
              approvalRequiredCallIds.delete(callId);
              return false;
            }
            // An explicit Allow is a decision, not an exemption from one of several floors.
            const requiresApproval = preparation.managed
              ? preparation.decision === "ask"
              : recommendsApproval;
            if (requiresApproval) approvalRequiredCallIds.add(callId);
            else approvalRequiredCallIds.delete(callId);
            return requiresApproval;
          },
        ),
        invoke: async (runContext, input, details) => {
          if (!connectorActionPolicy && !policy.connectorBacked) {
            throw new Error(
              "Approval-gated MCP action was not executed: durable execution policy is unavailable",
            );
          }
          const callId = details?.toolCall?.callId;
          if (!callId) {
            throw new Error("Connector action was not executed: missing durable call identity");
          }
          if (policy.connectorBacked) {
            const approvalConfirmed =
              approvalRequiredCallIds.delete(callId) || approvedToolCallIds.has(callId);
            const preparation =
              preparations.get(callId) ??
              (approvedToolCallIds.has(callId)
                ? ({ managed: true, decision: "ask" } as const)
                : undefined);
            preparations.delete(callId);
            return await invokeAnswering(
              {
                modelName: tool.name,
                operationId: callId,
                approvalConfirmed,
                ...(preparation ? { preparation } : {}),
              },
              async () => await originalInvoke(runContext, input, details),
            );
          }
          const approvalConfirmed =
            approvalRequiredCallIds.has(callId) || approvedToolCallIds.has(callId);
          const preparation =
            preparations.get(callId) ??
            (approvedToolCallIds.has(callId)
              ? ({ managed: true, decision: "ask" } as const)
              : undefined);
          preparations.delete(callId);
          return await invokeAnswering(
            {
              modelName: tool.name,
              operationId: callId,
              approvalConfirmed,
              ...(preparation ? { preparation } : {}),
            },
            async () => await originalInvoke(runContext, input, details),
          );
        },
      };
    });
  };
  const originalClone = agent.clone?.bind(agent);
  if (originalClone) {
    agent.clone = (config: unknown) => {
      const cloned = originalClone(config);
      installMcpApprovalPolicy(cloned, policies, connectorActionPolicy, approvedToolCallIds);
      return cloned;
    };
  }
}

/**
 * Translate the canonical decision into the model SDK interruption protocol.
 * Legacy requireApproval and a tool's `opengeni/recommendedPermission` `_meta`
 * are recommendations only when no explicit choice exists. Every external MCP
 * server is wrapped so a tool's own recommendation holds even without hooks.
 * Standalone runtimes without policy hooks retain their configured behavior;
 * they cannot execute an approval-gated call without the durable authority.
 * Prepared server/tool identities take precedence over longest-prefix legacy
 * matching, and clones keep the same attempt-frozen resolver.
 */
export function applyMcpApprovalPolicy(
  agent: Agent<any, any>,
  settings: Settings,
  connectorActionPolicy?: ConnectorActionPolicyHooks,
  resolvedMcpConnectionIds?: ReadonlyMap<string, string>,
  approvedToolCallIds: ReadonlySet<string> = NO_APPROVED_TOOL_CALLS,
): void {
  const policies: McpApprovalPolicy[] = settings.mcpServers
    .filter(
      (server) =>
        Boolean(server.connectionRef) ||
        connectorPolicyGoverns(server.id) ||
        server.requireApproval === true ||
        (Array.isArray(server.requireApproval) && server.requireApproval.length > 0),
    )
    .map((server) => {
      const connectionId = (): string | null => {
        // A server without a connector row is always approved under its synthetic
        // session-MCP identity, exactly as the attempt gateway and saved tool
        // permission rules derive it. A local registration's own connection
        // identity is for its adapter, never a substitute for that identity.
        return server.connectionRef
          ? resolvedMcpConnectionId(server, resolvedMcpConnectionIds)
          : sessionMcpApprovalConnectionId(server.id, server.url);
      };
      return {
        prefix: prefixedMcpToolName(server.id, ""),
        serverId: server.id,
        label: server.name ?? server.id,
        requireApproval:
          server.requireApproval === true
            ? true
            : new Set(Array.isArray(server.requireApproval) ? server.requireApproval : []),
        connectorBacked: Boolean(server.connectionRef),
        reviewKind: isOfficialGmailMcpConfig(server.url ?? "", server.connectionRef)
          ? ("gmail" as const)
          : ("generic" as const),
        connectionId,
      };
    })
    .sort((a, b) => b.prefix.length - a.prefix.length);
  if (policies.length === 0) {
    return;
  }
  installMcpApprovalPolicy(
    agent as unknown as ApprovalCapableAgent,
    policies,
    connectorActionPolicy,
    approvedToolCallIds,
  );
}
