import {
  ModelBehaviorError,
  RunRawModelStreamEvent,
  Usage,
  protocol,
  type AgentInputItem,
  type CallModelInputFilter,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type Span,
  type Tool,
} from "@openai/agents-core";
import { isAbortError } from "@openai/agents-core/internal";
import { applyCallModelInputFilter } from "./conversation";
import { assertValidCompactionItems } from "./items";
import { prepareAgentTools } from "./modelPreparation";
import { resolveModel, resolveModelSettings } from "./modelSettings";
import type { StreamedRunResult } from "./result";
import type { Runner } from "./run";
import type { RunState } from "./runState";

export type ModelCall = {
  model: Model;
  request: ModelRequest & {
    /** Read by the SDK's model clients. */
    _internal: {
      reasoningEffortImplicit: boolean;
      tracingParent: Span<any> | undefined;
      toolNameCollisionPolicy: "warn";
    };
  };
  /** The offered tools, to find the ones the response calls. */
  tools: Tool<any>[];
};

export async function prepareModelCall(args: {
  runner: Runner;
  state: RunState;
  /** The current agent, bound to its sandbox. */
  executionAgent: RunState["_currentAgent"];
  turnInput: AgentInputItem[];
  callModelInputFilter: CallModelInputFilter<any> | undefined;
  signal: AbortSignal;
}): Promise<ModelCall> {
  const { state, executionAgent } = args;
  const { tools, serializedTools, toolsExplicitlyProvided } = await prepareAgentTools(
    state,
    executionAgent,
  );
  const resolved = await resolveModel(executionAgent, args.runner.modelProvider);
  const { modelSettings, reasoningEffortImplicit } = resolveModelSettings(executionAgent, resolved);
  const { input, instructions } = await applyCallModelInputFilter(
    state._currentAgent,
    args.callModelInputFilter,
    state._context,
    args.turnInput,
    await executionAgent.getSystemPrompt(state._context),
  );
  return {
    model: resolved.model,
    tools,
    request: {
      ...(instructions === undefined ? {} : { systemInstructions: instructions }),
      ...(resolved.explicitlyModelSet ? { overridePromptModel: true } : {}),
      input,
      modelSettings,
      _internal: {
        reasoningEffortImplicit,
        tracingParent: state._currentTurnSpan ?? state._currentAgentSpan,
        toolNameCollisionPolicy: "warn",
      },
      tools: serializedTools,
      toolsExplicitlyProvided,
      handoffs: [],
      outputType: "text",
      tracing: true,
      signal: args.signal,
    },
  };
}

/**
 * Sends a model call and streams its events.
 *
 * @returns the complete response, or undefined when the run was stopped
 */
export async function streamModelCall(
  { model, request }: ModelCall,
  result: StreamedRunResult,
  onUsage: (usage: Usage) => void,
): Promise<ModelResponse | undefined> {
  let response: ModelResponse | undefined;
  try {
    for await (const event of model.getStreamedResponse(request)) {
      if (event.type === "response_done") {
        assertValidCompactionItems(event.response.output);
        const completed = protocol.StreamEventResponseCompleted.parse(event).response;
        const usage = new Usage(completed.usage as ConstructorParameters<typeof Usage>[0]);
        response = {
          usage,
          output: completed.output,
          responseId: completed.id,
          requestId: completed.requestId,
        } as ModelResponse;
        onUsage(usage);
      }
      if (result.cancelled) {
        return undefined;
      }
      result._addItem(new RunRawModelStreamEvent(event));
    }
  } catch (error) {
    if (isAbortError(error)) {
      return undefined;
    }
    throw error;
  }
  if (result.cancelled) {
    return undefined;
  }
  if (!response) {
    throw new ModelBehaviorError("Model did not produce a final response!");
  }
  return response;
}
