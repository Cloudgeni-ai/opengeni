import {
  UserError,
  type FunctionTool,
  type SerializedTool,
  type Tool,
  type protocol,
} from "@openai/agents-core";

/** A provider that loaded a tool itself may name it with a namespace equal to its name. */
export function findCalledTool(
  { name, namespace }: protocol.FunctionCallItem,
  functionTools: ReadonlyMap<string, FunctionTool<any>>,
): FunctionTool<any> | undefined {
  return namespace && namespace !== name ? undefined : functionTools.get(name);
}

/** A tool as the model provider gets it. */
export function serializeTool(tool: Tool<any>): SerializedTool {
  const { outputSchema, allowedCallers } = tool as Partial<FunctionTool<any>>;
  const unsupported = outputSchema ? "an output schema" : allowedCallers && "allowed callers";
  if (unsupported) {
    throw new UserError(`Tool ${tool.name} has ${unsupported}, which isn't supported.`);
  }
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
      };
    case "apply_patch":
      return { type: "apply_patch", name: tool.name };
    case "hosted_tool":
      return { type: "hosted_tool", name: tool.name, providerData: tool.providerData };
    default:
      throw new UserError(`Tool ${tool.name} has the type ${tool.type}, which isn't supported.`);
  }
}
