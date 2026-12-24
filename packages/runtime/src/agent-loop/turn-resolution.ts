import {
  ModelRefusalError,
  RunMessageOutputItem,
  RunToolApprovalItem,
  RunToolCallOutputItem,
  type RunItem,
} from "@openai/agents-core";
import { logToolActionWarning } from "@openai/agents-core/utils/internal";
import { logger } from "./logger";
import type { Runner } from "./run";
import { asSdkRunState, type RunState } from "./run-state";
import type { NextStep, SingleStepResult } from "./steps";
import {
  checkForFinalOutputFromTools,
  executeApplyPatchCalls,
  executeFunctionToolCalls,
  getToolCallOutputItem,
} from "./tool-execution";
import type { ProcessedResponse, UnknownFunctionCall } from "./types";

/** Words the result the model gets for a call to a tool that doesn't exist. */
export type ToolErrorFormatter = (args: {
  kind: "tool_not_found";
  toolName: string;
  callId: string;
  defaultMessage: string;
}) => string | undefined | Promise<string | undefined>;

async function getToolNotFoundMessage(
  { toolCall, toolName }: UnknownFunctionCall,
  toolErrorFormatter: ToolErrorFormatter | undefined,
): Promise<string> {
  const defaultMessage = `Tool '${toolName}' not found.`;
  try {
    const formatted = await toolErrorFormatter?.({
      kind: "tool_not_found",
      toolName,
      callId: toolCall.callId,
      defaultMessage,
    });
    return formatted ?? defaultMessage;
  } catch (error) {
    logToolActionWarning(
      logger,
      "toolErrorFormatter threw while formatting tool not found:",
      error,
    );
    return defaultMessage;
  }
}

/** Runs the calls of a model response and decides how the run goes on. */
export async function resolveTurnAfterModelResponse(
  processedResponse: ProcessedResponse,
  runner: Runner,
  state: RunState,
  signal: AbortSignal,
  onResult: (item: RunItem) => void,
): Promise<SingleStepResult> {
  const agent = state._currentAgent;
  const newStepItems: RunItem[] = [...processedResponse.newItems];

  const functionResults = await executeFunctionToolCalls(
    processedResponse.functionCalls,
    runner,
    state,
    signal,
    onResult,
  );
  const applyPatchResults = await executeApplyPatchCalls(
    processedResponse.applyPatchCalls,
    runner,
    state,
    signal,
  );

  const approvalCallIds = new Set<string>();
  const append = (item: RunItem) => {
    // Two calls with the same id ask for one approval.
    if (item instanceof RunToolApprovalItem && "callId" in item.rawItem) {
      const key = `${item.rawItem.type}:${item.rawItem.callId}`;
      if (approvalCallIds.has(key)) {
        return;
      }
      approvalCallIds.add(key);
    }
    newStepItems.push(item);
  };
  for (const result of functionResults) {
    append(result.runItem);
  }
  for (const call of processedResponse.unknownFunctionCalls) {
    const message = await getToolNotFoundMessage(call, runner.toolErrorFormatter);
    append(
      new RunToolCallOutputItem(getToolCallOutputItem(call.toolCall, message), agent, message),
    );
  }
  applyPatchResults.forEach(append);

  const nextStep =
    (await checkForFinalOutputFromTools(
      functionResults,
      applyPatchResults.filter((item) => item instanceof RunToolApprovalItem),
      state,
    )) ?? getNextStepFromMessages(processedResponse, state);
  return { newStepItems, nextStep };
}

function getNextStepFromMessages(processedResponse: ProcessedResponse, state: RunState): NextStep {
  const runAgain: NextStep = { type: "next_step_run_again" };
  // A message beside tool calls is not the answer: the model has yet to see their results.
  if (processedResponse.hasToolResults) {
    return runAgain;
  }
  const lastMessage = processedResponse.newItems
    .filter((item) => item instanceof RunMessageOutputItem)
    .at(-1);
  if (!lastMessage) {
    return runAgain;
  }
  const { content } = lastMessage.rawItem;
  const texts = content.flatMap((part) => (part.type === "output_text" ? [part.text] : []));
  if (texts.length > 0) {
    return { type: "next_step_final_output", output: texts.join("") };
  }
  const refusal = content
    .flatMap((part) => (part.type === "refusal" ? [part.refusal] : []))
    .join("");
  if (refusal) {
    throw new ModelRefusalError(refusal, asSdkRunState(state));
  }
  return runAgain;
}
