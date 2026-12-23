import {
  UserError,
  getToolSearchRuntimeToolKey,
  type FunctionTool,
  type SerializedTool,
  type Tool,
  type protocol,
} from "@openai/agents-core";

/**
 * How a call finds its tool: a tool's key also says whether the model loads it
 * through its provider's tool search, so a direct tool and a loadable one may
 * share a name. Tools made with the SDK's `toolNamespace()` aren't supported.
 */
export function functionToolKey(tool: Pick<FunctionTool<any>, "name" | "deferLoading">): string {
  return JSON.stringify([tool.deferLoading === true ? "deferred_top_level" : "bare", tool.name]);
}

/** The key under which a loaded tool replaces an earlier one. Undefined for a tool that nothing replaces. */
export function toolKey(tool: Tool<any>): string | undefined {
  return tool.type === "function" ? functionToolKey(tool) : getToolSearchRuntimeToolKey(tool);
}

export function functionToolsByKey(tools: Tool<any>[]): Map<string, FunctionTool<any>> {
  const byKey = new Map<string, FunctionTool<any>>();
  for (const tool of tools) {
    if (tool.type !== "function") {
      continue;
    }
    const key = functionToolKey(tool);
    if (tool.deferLoading === true && byKey.has(key)) {
      throw new UserError(`Two loadable tools are named ${tool.name}. Give each its own name.`);
    }
    byKey.set(key, tool);
  }
  return byKey;
}

/** A provider names a tool it loaded with a namespace equal to its name, or without one. */
export function findCalledTool(
  { name, namespace }: protocol.FunctionCallItem,
  functionTools: ReadonlyMap<string, FunctionTool<any>>,
): FunctionTool<any> | undefined {
  if (namespace && namespace !== name) {
    return undefined;
  }
  const loadable = functionTools.get(functionToolKey({ name, deferLoading: true }));
  return namespace ? loadable : (functionTools.get(functionToolKey({ name })) ?? loadable);
}

/** A tool as the model provider gets it. */
export function serializeTool(tool: Tool<any>): SerializedTool {
  switch (tool.type) {
    case "function":
      return {
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        strict: tool.strict,
        deferLoading: tool.deferLoading,
        providerData: tool.providerData,
        ...(tool.allowedCallers ? { allowedCallers: tool.allowedCallers } : {}),
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      };
    case "apply_patch":
      return {
        type: "apply_patch",
        name: tool.name,
        ...(tool.allowedCallers ? { allowedCallers: tool.allowedCallers } : {}),
      };
    case "hosted_tool":
      return { type: "hosted_tool", name: tool.name, providerData: tool.providerData };
    default:
      throw new UserError(`Tool ${tool.name} has the type ${tool.type}, which isn't supported.`);
  }
}
