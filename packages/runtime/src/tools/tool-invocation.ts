import { AsyncLocalStorage } from "node:async_hooks";
import type { McpInputExchange } from "../mcp-input-requests";
import type { ApprovalCapableAgent } from "./approval-hooks";
import type { ConnectorActionPolicyPreparation } from "./connector-action-hooks";

export type ModelToolInvocation = {
  modelName: string;
  operationId: string;
  approvalConfirmed: boolean;
  preparation?: ConnectorActionPolicyPreparation;
  /** Present when this call may ask the person through its MCP server. */
  mcpInput?: McpInputExchange;
};

const modelToolInvocation = new AsyncLocalStorage<ModelToolInvocation>();

// Correlation must not activate the separate approval-only invocation guard.
const modelMcpCallIdentity = new AsyncLocalStorage<{
  modelName: string;
  callId: string;
} | null>();

/** Preserve SDK correlation through MCP projection without granting approval.
 * SandboxAgent clones rebuild instance methods, so reinstall on every clone. */
export function installModelMcpCallIdentity(agent: ApprovalCapableAgent): void {
  const listMcpTools = agent.getMcpTools.bind(agent);
  agent.getMcpTools = async (resolutionContext: unknown) =>
    (await listMcpTools(resolutionContext)).map((tool) => {
      if (tool.type !== "function") return tool;
      const invoke = tool.invoke.bind(tool);
      return {
        ...tool,
        invoke: async (runContext, input, details) => {
          const callId = details?.toolCall?.callId;
          return await modelMcpCallIdentity.run(
            typeof callId === "string" && callId.length > 0
              ? { modelName: tool.name, callId }
              : null,
            async () => await invoke(runContext, input, details),
          );
        },
      };
    });
  const clone = agent.clone?.bind(agent);
  if (clone) {
    agent.clone = (config: unknown) => {
      const cloned = clone(config);
      installModelMcpCallIdentity(cloned);
      return cloned;
    };
  }
}

export function modelMcpSourceCallId(modelName: string): string | undefined {
  const identity = modelMcpCallIdentity.getStore();
  return identity?.modelName === modelName ? identity.callId : undefined;
}

export function runWithModelToolInvocation<T>(
  invocation: ModelToolInvocation,
  execute: () => T,
): T {
  return modelToolInvocation.run(invocation, execute);
}

export function activeModelToolInvocation(modelName: string): ModelToolInvocation | null {
  const invocation = modelToolInvocation.getStore();
  return invocation?.modelName === modelName ? invocation : null;
}
