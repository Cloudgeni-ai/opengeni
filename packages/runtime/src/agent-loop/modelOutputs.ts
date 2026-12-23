import {
  ModelBehaviorError,
  RunCompactionItem,
  RunMessageOutputItem,
  RunReasoningItem,
  RunToolCallItem,
  RunToolCallOutputItem,
  RunToolSearchCallItem,
  RunToolSearchOutputItem,
  type Agent,
  type ApplyPatchTool,
  type FunctionTool,
  type ModelResponse,
  type RunItem,
  type Tool,
  type protocol,
} from "@openai/agents-core";
import {
  addErrorToCurrentSpan,
  buildFunctionToolLookupMap,
  getToolCallNamespace,
  resolveFunctionToolCall,
  type FunctionToolLookupKey,
} from "@openai/agents-core/internal";
import { assertValidCompactionItems } from "./items";
import type { RunState } from "./runState";
import { executeClientToolSearches, functionToolKey, registerSearchedTools } from "./toolSearch";
import type { ApplyPatchCall, FunctionCall, ProcessedResponse, UnknownFunctionCall } from "./types";

export type ToolNotFoundBehavior = "raise_error" | "return_error_to_model";

/** Finds a tool the model called although the request didn't offer it. */
export type ResolveMissingFunctionTool = (args: {
  /** The called name, with its namespace if it had one. */
  name: string;
  agent: Agent<any, any>;
  toolCall: protocol.FunctionCallItem;
}) => FunctionTool<any> | null | undefined | Promise<FunctionTool<any> | null | undefined>;

function failRun(message: string, data: Record<string, unknown>): never {
  addErrorToCurrentSpan({ message, data });
  throw new ModelBehaviorError(message);
}

/**
 * Sorts a model response into the run items to stream and store, and the calls
 * to execute. Tool searches run here, because later calls may use what they load.
 */
export async function processModelResponse(args: {
  response: ModelResponse;
  tools: Tool<any>[];
  state: RunState;
  toolNotFoundBehavior: ToolNotFoundBehavior | undefined;
  resolveMissingFunctionTool: ResolveMissingFunctionTool | undefined;
}): Promise<ProcessedResponse> {
  const { response, tools, state } = args;
  const agent = state._currentAgent;
  assertValidCompactionItems(response.output);

  const items: RunItem[] = [];
  const functionCalls: FunctionCall[] = [];
  const unknownFunctionCalls: UnknownFunctionCall[] = [];
  const applyPatchCalls: ApplyPatchCall[] = [];
  const functionTools = buildFunctionToolLookupMap(
    tools.filter((tool): tool is FunctionTool<any> => tool.type === "function"),
  );
  const replaceableKeys = new Set(state.getToolSearchRuntimeTools(agent).map(functionToolKey));
  const searchResults = await executeClientToolSearches(response, tools, state);

  for (const output of response.output) {
    switch (output.type) {
      case "message":
        if (output.role === "assistant") {
          items.push(new RunMessageOutputItem(output, agent));
        }
        break;
      case "reasoning":
        items.push(new RunReasoningItem(output, agent));
        break;
      case "compaction":
        items.push(new RunCompactionItem(output, agent));
        break;
      case "tool_search_call": {
        items.push(new RunToolSearchCallItem(output, agent));
        const result = searchResults.get(output);
        if (result) {
          items.push(new RunToolSearchOutputItem(result.output, agent));
          registerSearchedTools({ state, result, functionTools, replaceableKeys });
        }
        break;
      }
      case "tool_search_output":
        items.push(new RunToolSearchOutputItem(output, agent));
        break;
      case "hosted_tool_call":
        items.push(new RunToolCallItem(output, agent));
        break;
      case "shell_call_output":
      case "program_output":
        items.push(new RunToolCallOutputItem(output, agent, output.output));
        break;
      case "apply_patch_call": {
        const tool = tools.find(
          (candidate): candidate is ApplyPatchTool => candidate.type === "apply_patch",
        );
        if (!tool) {
          failRun("Model produced apply_patch action without an apply_patch tool.", {
            agent_name: agent.name,
          });
        }
        items.push(new RunToolCallItem(output, agent));
        applyPatchCalls.push({ toolCall: output, tool });
        break;
      }
      case "function_call": {
        items.push(new RunToolCallItem(output, agent));
        const resolved = await resolveFunctionCall(output, functionTools, agent, args);
        if (typeof resolved === "string") {
          unknownFunctionCalls.push({ toolCall: output, toolName: resolved });
        } else {
          functionCalls.push({ toolCall: output, tool: resolved });
        }
        break;
      }
      case "computer_call":
        failRun("Model produced computer action without a computer tool.", {
          agent_name: agent.name,
        });
        break;
      case "shell_call":
        failRun("Model produced shell action without a shell tool.", { agent_name: agent.name });
        break;
      case "program":
        failRun(
          `Model produced a program item without programmaticToolCallingTool() in Agent (${agent.name}).`,
          { agent_name: agent.name, tool_call_id: output.callId },
        );
    }
  }

  return {
    newItems: items,
    functionCalls,
    unknownFunctionCalls,
    applyPatchCalls,
    hasToolResults:
      functionCalls.length + unknownFunctionCalls.length + applyPatchCalls.length > 0 ||
      searchResults.size > 0,
  };
}

/** @returns the called tool, or the name the model is told doesn't exist */
async function resolveFunctionCall(
  toolCall: protocol.FunctionCallItem,
  functionTools: Map<FunctionToolLookupKey, FunctionTool<any>>,
  agent: Agent<any, any>,
  options: {
    toolNotFoundBehavior: ToolNotFoundBehavior | undefined;
    resolveMissingFunctionTool: ResolveMissingFunctionTool | undefined;
  },
): Promise<FunctionTool<any> | string> {
  const offered = resolveFunctionToolCall(toolCall, functionTools);
  if (offered) {
    return offered;
  }
  const namespace = getToolCallNamespace(toolCall);
  const name =
    namespace && namespace !== toolCall.name ? `${namespace}.${toolCall.name}` : toolCall.name;
  const missing = await options.resolveMissingFunctionTool?.({ name, agent, toolCall });
  if (missing?.type === "function") {
    functionTools.set(functionToolKey(missing), missing);
    const resolved = resolveFunctionToolCall(toolCall, functionTools);
    if (resolved) {
      return resolved;
    }
  }
  if (options.toolNotFoundBehavior !== "return_error_to_model") {
    failRun(`Tool ${name} not found in agent ${agent.name}.`, {
      tool_name: name,
      agent_name: agent.name,
    });
  }
  return name;
}
