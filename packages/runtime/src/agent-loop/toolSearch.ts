import {
  ModelBehaviorError,
  UserError,
  getClientToolSearchExecutor,
  type FunctionTool,
  type ModelResponse,
  type Tool,
  type protocol,
} from "@openai/agents-core";
import {
  getToolSearchExecution,
  getToolSearchMatchKey,
  getToolSearchProviderCallId,
  getToolSearchRuntimeRoutingKey,
  resolveToolSearchCallId,
  serializeTool,
  type FunctionToolLookupKey,
} from "@openai/agents-core/internal";
import { enabledTools } from "./modelPreparation";
import type { RunState } from "./runState";

export type ToolSearchResult = {
  output: protocol.ToolSearchOutputItem;
  tools: FunctionTool<any>[];
};

function findClientToolSearchTool(tools: Tool<any>[]): Tool<any> | undefined {
  return tools.find(
    (tool) =>
      tool.type === "hosted_tool" &&
      tool.providerData?.type === "tool_search" &&
      tool.providerData.execution === "client",
  );
}

/** The searches of a response that this process answers, leaving out those it already answers. */
function getUnresolvedClientToolSearchCalls(
  response: ModelResponse,
  hasClientToolSearchTool: boolean,
): protocol.ToolSearchCallItem[] {
  const calls: protocol.ToolSearchCallItem[] = [];
  const pendingCalls: protocol.ToolSearchCallItem[] = [];
  const latestCallByMatchKey = new Map<string, protocol.ToolSearchCallItem>();
  const resolvedCalls = new Set<protocol.ToolSearchCallItem>();

  for (const output of response.output) {
    if (output.type === "tool_search_call") {
      const execution = getToolSearchExecution(output);
      if (execution === "client" || (execution === undefined && hasClientToolSearchTool)) {
        calls.push(output);
        pendingCalls.push(output);
        const matchKey = getToolSearchMatchKey(output);
        if (matchKey) {
          latestCallByMatchKey.set(matchKey, output);
        }
      }
      continue;
    }
    if (output.type !== "tool_search_output" || getToolSearchExecution(output) === "server") {
      continue;
    }
    const callId = getToolSearchProviderCallId(output);
    const call = callId ? latestCallByMatchKey.get(callId) : pendingCalls.shift();
    if (call) {
      resolvedCalls.add(call);
      const pendingIndex = pendingCalls.indexOf(call);
      if (pendingIndex >= 0) {
        pendingCalls.splice(pendingIndex, 1);
      }
    }
  }

  return calls.filter((call) => !resolvedCalls.has(call));
}

/**
 * Runs a response's client tool searches one after another, so that a later one
 * sees what an earlier one loaded.
 */
export async function executeClientToolSearches(
  response: ModelResponse,
  tools: Tool<any>[],
  state: RunState,
): Promise<Map<protocol.ToolSearchCallItem, ToolSearchResult>> {
  const results = new Map<protocol.ToolSearchCallItem, ToolSearchResult>();
  const toolSearchTool = findClientToolSearchTool(tools);
  const calls = getUnresolvedClientToolSearchCalls(response, toolSearchTool !== undefined);
  if (calls.length === 0) {
    return results;
  }
  const execute = toolSearchTool && getClientToolSearchExecutor(toolSearchTool);
  if (!execute) {
    throw new UserError("Client tool_search execution requires a registered execute callback.");
  }

  const availableTools = [...tools];
  for (const toolCall of calls) {
    const found = await execute({
      agent: state._currentAgent,
      availableTools: [...availableTools],
      loadDefault: () => {
        throw new UserError("Tool search has no default loader.");
      },
      runContext: state._context,
      toolCall,
    });
    const foundTools = found ? (Array.isArray(found) ? found : [found]) : [];
    const loadedTools = assertDistinctFunctionTools(await enabledTools(state, foundTools));
    results.set(toolCall, {
      output: createToolSearchOutput(toolCall, loadedTools),
      tools: loadedTools,
    });
    addOrReplaceTools(availableTools, foundTools);
  }
  return results;
}

function assertDistinctFunctionTools(tools: Tool<any>[]): FunctionTool<any>[] {
  const functionTools: FunctionTool<any>[] = [];
  const names = new Set<string>();
  for (const tool of tools) {
    if (tool.type !== "function") {
      throw new ModelBehaviorError(
        "Client tool_search execute() returned an unsupported tool type.",
      );
    }
    if (names.has(tool.name)) {
      throw new ModelBehaviorError(
        "Client tool_search execute() returned multiple tools with the same routed identity. Return only one tool for each routed identity.",
      );
    }
    names.add(tool.name);
    functionTools.push(tool);
  }
  return functionTools;
}

function createToolSearchOutput(
  toolCall: protocol.ToolSearchCallItem,
  tools: FunctionTool<any>[],
): protocol.ToolSearchOutputItem {
  return {
    type: "tool_search_output",
    status: "completed",
    tools: tools.map((tool) => {
      const { providerData: _providerData, ...payload } = serializeTool(tool) as Record<
        string,
        unknown
      >;
      return payload as protocol.ToolSearchOutputTool;
    }),
    providerData: { call_id: resolveToolSearchCallId(toolCall), execution: "client" },
  };
}

function addOrReplaceTools(availableTools: Tool<any>[], foundTools: Tool<any>[]): void {
  for (const tool of foundTools) {
    const key = getToolSearchRuntimeRoutingKey(tool);
    const index = availableTools.findIndex(
      (available) => getToolSearchRuntimeRoutingKey(available) === key,
    );
    if (index === -1) {
      availableTools.push(tool);
    } else {
      availableTools[index] = tool;
    }
  }
}

/**
 * Makes the tools of a search callable. A search may replace what an earlier
 * search loaded, but not a tool the agent has of its own.
 */
export function registerSearchedTools(args: {
  state: RunState;
  result: ToolSearchResult;
  functionTools: Map<FunctionToolLookupKey, FunctionTool<any>>;
  replaceableKeys: Set<FunctionToolLookupKey>;
}): void {
  const { state, result, functionTools, replaceableKeys } = args;
  const agent = state._currentAgent;
  const byKey = result.tools.map((tool) => [functionToolKey(tool), tool] as const);
  for (const [key, tool] of byKey) {
    const existing = functionTools.get(key);
    if (existing && existing !== tool && !replaceableKeys.has(key)) {
      throw new ModelBehaviorError(
        "Client tool_search execute() returned a tool that conflicts with an existing available tool.",
      );
    }
  }

  const replaced = new Set<Tool<any>>(
    state.getToolSearchRuntimeToolsForOutput(agent, result.output),
  );
  for (const [key, tool] of functionTools) {
    if (replaced.has(tool)) {
      functionTools.delete(key);
    }
  }
  const registered: FunctionTool<any>[] = [];
  for (const [key, tool] of byKey) {
    const isAgentsOwn = functionTools.get(key) === tool && !replaceableKeys.has(key);
    if (!isAgentsOwn) {
      functionTools.set(key, tool);
      replaceableKeys.add(key);
      registered.push(tool);
    }
  }
  state.recordToolSearchRuntimeTools(agent, result.output, registered);
}

export function functionToolKey(tool: Tool<any>): FunctionToolLookupKey {
  return getToolSearchRuntimeRoutingKey(tool) as FunctionToolLookupKey;
}
