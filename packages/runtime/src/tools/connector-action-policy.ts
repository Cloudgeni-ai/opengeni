import type { MCPServer } from "@openai/agents";
import { AttemptDefinitionMcpServer } from "../mcp/attempt-definition-server";
import { PrefixedMcpServer } from "../mcp/prefixed-mcp-server";
import { DeferredPreparedMcpServer } from "../mcp/server-lifecycle";
import {
  type ApprovalCapableAgent,
  NO_APPROVED_TOOL_CALLS,
  opengeniApprovalHook,
} from "./approval-hooks";
import {
  type AttemptConnectorActionBinding,
  ConnectorActionBindingRejectedError,
  type ConnectorActionPolicyHooks,
  type ConnectorActionPolicyPreparation,
  type ConnectorActionToolCall,
} from "./connector-action-hooks";
import { preparedServerHasModelToolName } from "./tool-families";
import { runWithModelToolInvocation } from "./tool-invocation";

export function toolIdentityKey(identity: { serverId: string; toolName: string }): string {
  return `${identity.serverId}\u0000${identity.toolName}`;
}

export function connectorActionBindingsByIdentity(
  bindings: readonly AttemptConnectorActionBinding[],
): Map<string, AttemptConnectorActionBinding> {
  const byIdentity = new Map<string, AttemptConnectorActionBinding>();
  for (const binding of bindings) {
    const key = toolIdentityKey(binding.identity);
    if (byIdentity.has(key)) {
      throw new Error(
        `Duplicate attempt connector action binding: ${binding.identity.serverId}.${binding.identity.toolName}`,
      );
    }
    byIdentity.set(key, binding);
  }
  return byIdentity;
}

/**
 * The (server, tool) identity behind one model-visible MCP tool name, read
 * from already-prepared servers only.
 */
function modelToolIdentity(
  servers: readonly MCPServer[],
  name: string,
): { serverId: string; toolName: string } | undefined {
  for (const server of servers) {
    if (server instanceof AttemptDefinitionMcpServer) {
      const identity = server.toolCatalogIdentity(name)?.identity;
      if (identity) return identity;
      continue;
    }
    if (
      (server instanceof PrefixedMcpServer || server instanceof DeferredPreparedMcpServer) &&
      preparedServerHasModelToolName(server, name)
    ) {
      const toolName =
        server instanceof PrefixedMcpServer
          ? server.unprefixedToolName(name)
          : server.toolDisplayMetadata(name)?.toolName;
      return toolName === undefined ? undefined : { serverId: server.registryId, toolName };
    }
  }
  return undefined;
}

/**
 * Project connector Ask into the model SDK approval protocol for exact-name,
 * attempt-local tools. The gateway owns prepare/begin/complete; this wrapper
 * only carries the exact approved SDK call id into that host-only lifecycle.
 */
export function installAttemptConnectorActionPolicy(
  agent: ApprovalCapableAgent,
  bindings: readonly AttemptConnectorActionBinding[],
  connectorActionPolicy?: ConnectorActionPolicyHooks,
  approvedToolCallIds: ReadonlySet<string> = NO_APPROVED_TOOL_CALLS,
): void {
  if (bindings.length === 0) return;
  const approvalRequiredCallIds = new Set<string>();
  const preparations = new Map<string, ConnectorActionPolicyPreparation>();
  const byIdentity = connectorActionBindingsByIdentity(bindings);
  const listMcpTools = agent.getMcpTools.bind(agent);
  agent.getMcpTools = async (resolutionContext: unknown) => {
    const tools = await listMcpTools(resolutionContext);
    return tools.map((tool) => {
      if (tool.type !== "function") return tool;
      const identity = modelToolIdentity(agent.mcpServers ?? [], tool.name);
      const binding = identity ? byIdentity.get(toolIdentityKey(identity)) : undefined;
      if (!binding) return tool;
      const originalNeedsApproval = tool.needsApproval.bind(tool);
      const originalInvoke = tool.invoke.bind(tool);
      return {
        ...tool,
        needsApproval: opengeniApprovalHook(
          async (
            runContext: Parameters<typeof originalNeedsApproval>[0],
            parsedInput: Parameters<typeof originalNeedsApproval>[1],
            callId: Parameters<typeof originalNeedsApproval>[2],
          ) => {
            if (!connectorActionPolicy) {
              return await originalNeedsApproval(runContext, parsedInput, callId);
            }
            if (!callId) {
              throw new Error("Attempt connector action is missing its durable approval identity");
            }
            let call: ConnectorActionToolCall;
            try {
              call = binding.call(callId, parsedInput);
            } catch (error) {
              if (!(error instanceof ConnectorActionBindingRejectedError)) throw error;
              // Exact-resource and connection bindings are evaluated before the
              // provider can run. A model can name a repository outside the
              // accepted turn resources; that is an ordinary rejected tool call,
              // not an Agents SDK lifecycle failure.
              approvalRequiredCallIds.delete(callId);
              return false;
            }
            const preparation = await connectorActionPolicy.prepare(call);
            preparations.set(callId, preparation);
            if (!preparation.managed || preparation.decision === "block") {
              approvalRequiredCallIds.delete(callId);
              return false;
            }
            const requiresApproval = preparation.decision === "ask";
            if (requiresApproval) approvalRequiredCallIds.add(callId);
            else approvalRequiredCallIds.delete(callId);
            return requiresApproval;
          },
        ),
        invoke: async (runContext, input, details) => {
          const callId = details?.toolCall?.callId;
          if (!callId) {
            throw new Error("Attempt connector action was not executed: missing durable identity");
          }
          const approvalConfirmed =
            approvalRequiredCallIds.delete(callId) || approvedToolCallIds.has(callId);
          const preparation =
            preparations.get(callId) ??
            (approvedToolCallIds.has(callId)
              ? ({ managed: true, decision: "ask" } as const)
              : undefined);
          preparations.delete(callId);
          return await runWithModelToolInvocation(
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
      installAttemptConnectorActionPolicy(
        cloned,
        bindings,
        connectorActionPolicy,
        approvedToolCallIds,
      );
      return cloned;
    };
  }
}

export function connectorActionOutcome(error: unknown): "not_executed" | "uncertain" {
  if (
    error &&
    typeof error === "object" &&
    "connectorActionOutcome" in error &&
    (error as { connectorActionOutcome?: unknown }).connectorActionOutcome === "not_executed"
  ) {
    return "not_executed";
  }
  return "uncertain";
}
