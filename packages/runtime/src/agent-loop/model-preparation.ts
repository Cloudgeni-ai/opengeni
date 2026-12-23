import type { Agent, SerializedTool, Tool } from "@openai/agents-core";
import { logger } from "./logger";
import type { RunState } from "./run-state";
import { serializeTool } from "./tool-identity";

export type AgentTools = {
  tools: Tool<any>[];
  serializedTools: SerializedTool[];
  toolsExplicitlyProvided: boolean;
};

/** The tools of the next model call: the agent's enabled ones, then what tool searches loaded. */
export async function collectModelTools(
  state: RunState,
  executionAgent: Agent<any, any>,
): Promise<AgentTools> {
  const configured = (await executionAgent.getAllTools(
    state._context,
    state._currentAgentSpan,
  )) as Tool<any>[];
  const loaded = await enabledTools(state, state.getToolSearchRuntimeTools(state._currentAgent));
  const tools = keepLastOfEachFunctionName([...configured, ...loaded]);
  if (state._currentAgentSpan) {
    state._currentAgentSpan.spanData.tools = tools.map((tool) => tool.name);
  }
  return {
    tools,
    serializedTools: tools.map((tool) => serializeTool(tool)),
    toolsExplicitlyProvided: executionAgent.hasExplicitToolConfig(),
  };
}

export async function enabledTools(state: RunState, tools: Tool<any>[]): Promise<Tool<any>[]> {
  const enabled = await Promise.all(
    tools.map(
      async (tool) =>
        tool.type !== "function" || (await tool.isEnabled(state._context, state._currentAgent)),
    ),
  );
  return tools.filter((_tool, index) => enabled[index]);
}

/** A call reaches the last tool with its name, so the model sees only that one. */
function keepLastOfEachFunctionName(tools: Tool<any>[]): Tool<any>[] {
  const lastByName = new Map<string, Tool<any>>();
  const duplicateNames = new Set<string>();
  for (const tool of tools) {
    if (tool.type === "function") {
      if (lastByName.has(tool.name)) {
        duplicateNames.add(tool.name);
      }
      lastByName.set(tool.name, tool);
    }
  }
  if (duplicateNames.size === 0) {
    return tools;
  }
  for (const _name of duplicateNames) {
    logger.warn(
      "Tool name collision detected. Assign unique routed tool names or enable tool data logging for details. Only the current dispatch winner will be exposed.",
    );
  }
  return tools.filter((tool) => tool.type !== "function" || lastByName.get(tool.name) === tool);
}
