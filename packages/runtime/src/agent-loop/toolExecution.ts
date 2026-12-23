import {
  RunToolApprovalItem,
  RunToolCallOutputItem,
  ToolCallError,
  invokeFunctionTool,
  runToolInputGuardrails,
  withFunctionSpan,
  type ApplyPatchResult,
  type FunctionTool,
  type FunctionToolResult,
  type RunItem,
  type protocol,
} from "@openai/agents-core";
import {
  FUNCTION_TOOL_PARSED_INPUT_CALLBACK,
  InvalidToolInputError,
  getFunctionToolQualifiedName,
  getFunctionToolStateKey,
  hasDynamicFunctionToolApprovalPolicy,
  hasInspectableFunctionToolArguments,
  isAbortError,
  isSiblingCancellationSignal,
  isToolTimeoutError,
  isZodObject,
  logToolActionError,
  logger,
  maybeExtractToolOutputCustomData,
  prepareFunctionToolInput,
  setFunctionToolPreparedInput,
  setToolCallParentSpanOnDetails,
  toSmartString,
  type FunctionSpanData,
  type FunctionToolPreparedInput,
  type Span,
  type ToolCallDetails,
} from "@openai/agents-core/internal";
import type { Runner } from "./run";
import { asSdkRunState, type RunState } from "./runState";
import { runWithSiblingCancellation } from "./siblingCancellation";
import type { NextStep } from "./steps";
import {
  convertStructuredToolOutputToInputItem,
  normalizeStructuredToolOutputs,
} from "./toolOutputNormalization";
import type { ApplyPatchCall, FunctionCall } from "./types";

const ABORTED = "aborted";
const REDACTED_TOOL_ERROR_MESSAGE = "Tool execution failed. Error details are redacted.";
const UNREADABLE_ARGUMENTS_MESSAGE =
  "An error occurred while parsing tool arguments. Please try again with valid JSON.";

/** On a `ToolCallError`: the results of the calls that had finished beside the failed one. */
const COMPLETED_PEERS = Symbol.for("opengeni.toolCall.completedPeers");

/**
 * A tool invocation can return `{ [TOOL_CALL_AWAITS_APPROVAL]: request }` when
 * it stopped before finishing and needs a person to approve the same call (for
 * example an MCP server asking a question mid-call). The call then pauses like
 * an approval requested before execution, and the request is kept on the
 * approval item under the same symbol for the host that resumes it.
 */
const TOOL_CALL_AWAITS_APPROVAL = Symbol.for("opengeni.toolCall.awaitsApproval");

type FunctionCallOutcome = FunctionToolResult<any>;

/** The calls of one model response while they run. */
type CallBatch = {
  runner: Runner;
  state: RunState;
  /** Results of the calls that ran to their end, for when another call fails. */
  finished: Map<FunctionCall, RunItem>;
  hasInvalidInput: boolean;
};

type CallInput = {
  /** What an approval policy looks at. */
  args: unknown;
  /** The tool's own reading of the arguments, so that it doesn't parse them again. */
  prepared: FunctionToolPreparedInput | undefined;
  /** Set when the arguments don't match the tool. It never carries the arguments themselves. */
  error: InvalidToolInputError | undefined;
};

export function getToolCallOutputItem(
  toolCall: protocol.FunctionCallItem,
  output: unknown,
): protocol.FunctionCallResultItem {
  const structured = normalizeStructuredToolOutputs(output);
  return {
    ...getToolCallResultIdentity(toolCall),
    status: "completed",
    output: structured
      ? structured.map(convertStructuredToolOutputToInputItem)
      : { type: "text", text: toSmartString(output) },
  };
}

function getToolCallResultIdentity(toolCall: protocol.FunctionCallItem) {
  return {
    type: "function_call_result" as const,
    name: toolCall.name,
    ...(typeof toolCall.namespace === "string" ? { namespace: toolCall.namespace } : {}),
    callId: toolCall.callId,
  };
}

/** Runs the function calls of a model response and returns their results in the same order. */
export async function executeFunctionToolCalls(
  calls: FunctionCall[],
  runner: Runner,
  state: RunState,
  signal: AbortSignal,
): Promise<FunctionCallOutcome[]> {
  const batch: CallBatch = { runner, state, finished: new Map(), hasInvalidInput: false };
  const execute = orderExclusiveCalls(calls, (call, callSignal) =>
    executeFunctionCall(batch, call, callSignal),
  );
  try {
    return await runWithSiblingCancellation(
      calls.map((call) => (callSignal: AbortSignal) => execute(call, callSignal)),
      signal,
    );
  } catch (error) {
    if (isToolTimeoutError(error)) {
      throw error;
    }
    // The state tells the host that this failure belongs to its own run. It
    // stays off when a call's arguments were invalid, since it holds them.
    const holdsInvalidInput = batch.hasInvalidInput || error instanceof InvalidToolInputError;
    const failure = new ToolCallError(
      `Failed to run function tools: ${error}`,
      error as Error,
      holdsInvalidInput ? undefined : asSdkRunState(state),
    );
    if (batch.finished.size > 0 && !holdsInvalidInput && !signal.aborted) {
      Object.defineProperty(failure, COMPLETED_PEERS, {
        value: calls.flatMap((call) => batch.finished.get(call) ?? []),
      });
    }
    throw failure;
  }
}

/**
 * A function tool marked `exclusiveExecution` (for example a file edit) runs in
 * model order: it starts only after every earlier call from the same response
 * has settled, and every later call starts only after it has settled. A tool's
 * `executionOrderKeys` orders only the calls that share a resource: a call
 * starts after the earlier calls of the response whose keys conflict with its
 * own, that is the same key or one key extending the other after a `:` (so
 * `computer` is ordered with `computer:a`, while `computer:a` and `computer:b`
 * stay concurrent). Other calls still run concurrently with each other.
 */
function orderExclusiveCalls(
  calls: FunctionCall[],
  execute: (call: FunctionCall, signal: AbortSignal) => Promise<FunctionCallOutcome>,
): typeof execute {
  const runs = calls.map((call) => ({
    call,
    exclusive: isExclusive(call),
    keys: getOrderKeys(call),
  }));
  if (!runs.some((run) => run.exclusive || run.keys)) {
    return execute;
  }

  const gates = new Map<FunctionCall, Promise<unknown>>();
  const settle = new Map<FunctionCall, () => void>();
  let barrier: Promise<unknown> = Promise.resolve();
  let sinceBarrier: { settled: Promise<void>; keys: readonly string[] | null }[] = [];
  for (const { call, exclusive, keys } of runs) {
    const { promise: settled, resolve } = Promise.withResolvers<void>();
    settle.set(call, resolve);
    if (exclusive) {
      gates.set(call, Promise.all([barrier, ...sinceBarrier.map((earlier) => earlier.settled)]));
      barrier = settled;
      sinceBarrier = [];
      continue;
    }
    const conflicting = sinceBarrier.filter(
      (earlier) => keys && earlier.keys && keysConflict(keys, earlier.keys),
    );
    gates.set(call, Promise.all([barrier, ...conflicting.map((earlier) => earlier.settled)]));
    sinceBarrier.push({ settled, keys });
  }
  return async (call, signal) => {
    try {
      await gates.get(call);
      return await execute(call, signal);
    } finally {
      settle.get(call)?.();
    }
  };
}

function isExclusive({ tool, toolCall }: FunctionCall): boolean {
  return typeof tool.exclusiveExecution === "function"
    ? tool.exclusiveExecution(toolCall) === true
    : tool.exclusiveExecution === true;
}

function getOrderKeys({ tool, toolCall }: FunctionCall): readonly string[] | null {
  const keys = tool.executionOrderKeys?.(toolCall);
  return keys && keys.length > 0 ? keys : null;
}

function keysConflict(left: readonly string[], right: readonly string[]): boolean {
  return left.some((a) =>
    right.some((b) => a === b || a.startsWith(`${b}:`) || b.startsWith(`${a}:`)),
  );
}

async function executeFunctionCall(
  batch: CallBatch,
  call: FunctionCall,
  signal: AbortSignal,
): Promise<FunctionCallOutcome> {
  const { state } = batch;
  if (signal.aborted) {
    return abortedOutcome(call, state);
  }
  const input = readCallInput(call);
  if (input.error) {
    batch.hasInvalidInput = true;
  }

  // A policy that looks at the arguments can't judge what it can't read: a person decides then.
  const unreadable = input.error !== undefined && !input.prepared;
  const dynamicPolicy = hasDynamicFunctionToolApprovalPolicy(call.tool);
  if (!unreadable || dynamicPolicy) {
    const alwaysAsk =
      unreadable ||
      (dynamicPolicy && !input.error && !hasInspectableFunctionToolArguments(input.args));
    const paused = await pauseForApproval(call, input, alwaysAsk, state, signal);
    if (paused) {
      return paused;
    }
    if (signal.aborted) {
      return abortedOutcome(call, state);
    }
  }
  if (unreadable) {
    return reportUnreadableArguments(call, input.error, state);
  }

  try {
    const outcome = await invokeFunctionCall(batch, call, input, signal);
    if (
      !input.error &&
      outcome.runItem instanceof RunToolCallOutputItem &&
      outcome.runItem.executionStatus === "executed"
    ) {
      batch.finished.set(call, outcome.runItem);
    }
    return outcome;
  } catch (error) {
    if (signal.aborted && (error === signal.reason || isAbortError(error))) {
      return abortedOutcome(call, state);
    }
    throw error;
  }
}

function readCallInput({ tool, toolCall }: FunctionCall): CallInput {
  const invalid = () =>
    new InvalidToolInputError(`Invalid input for function tool '${getToolIdentity(tool)}'.`);
  let args: unknown = toolCall.arguments;
  try {
    if (tool.parameters) {
      args = isZodObject(tool.parameters)
        ? tool.parameters.parse(args)
        : JSON.parse(toolCall.arguments);
    }
    const prepared = prepareFunctionToolInput(tool, toolCall.arguments);
    return {
      args,
      prepared,
      error: prepared && !prepared.result.success ? invalid() : undefined,
    };
  } catch {
    logger.debug(`Failed to parse tool arguments for ${getToolIdentity(tool)}`);
    return { args: undefined, prepared: undefined, error: invalid() };
  }
}

/** @returns what the call ends with for now, or undefined when it may run */
async function pauseForApproval(
  call: FunctionCall,
  input: CallInput,
  alwaysAsk: boolean,
  state: RunState,
  signal: AbortSignal,
): Promise<FunctionCallOutcome | undefined> {
  const { tool, toolCall } = call;
  let needsApproval = alwaysAsk;
  if (!needsApproval) {
    try {
      needsApproval = await tool.needsApproval(state._context, input.args as any, toolCall.callId);
    } catch (error) {
      throw input.error ?? error;
    }
  }
  if (signal.aborted) {
    return abortedOutcome(call, state);
  }
  if (!needsApproval) {
    return undefined;
  }
  // Nobody is asked about a call that the tool's own checks refuse.
  const check = await checkInput(call, input, state);
  if (isSiblingCancellationSignal(signal)) {
    return abortedOutcome(call, state);
  }
  return check.type === "reject"
    ? messageOutcome(call, check.message, state)
    : approvalOutcome(call, state);
}

function checkInput({ tool, toolCall }: FunctionCall, input: CallInput, state: RunState) {
  return runToolInputGuardrails({
    guardrails: tool.inputGuardrails ?? [],
    context: state._context,
    agent: state._currentAgent,
    toolCall: getVisibleToolCall(toolCall, input),
  });
}

/** Arguments that don't match the tool stay out of hooks, checks and stored data. */
function getVisibleToolCall(
  toolCall: protocol.FunctionCallItem,
  input: CallInput,
): protocol.FunctionCallItem {
  return input.error
    ? {
        type: "function_call",
        callId: toolCall.callId,
        name: toolCall.name,
        arguments: "",
        ...(toolCall.id ? { id: toolCall.id } : {}),
        ...(toolCall.namespace ? { namespace: toolCall.namespace } : {}),
        ...(toolCall.status ? { status: toolCall.status } : {}),
      }
    : toolCall;
}

function reportUnreadableArguments(
  call: FunctionCall,
  error: InvalidToolInputError | undefined,
  state: RunState,
): Promise<FunctionCallOutcome> {
  const name = getToolIdentity(call.tool);
  return withToolSpan(name, state, async (span) => {
    span.setError({
      message: "Error running tool (non-fatal)",
      data: { tool_name: name, error: String(error) },
    });
    span.spanData.output = UNREADABLE_ARGUMENTS_MESSAGE;
    return messageOutcome(call, UNREADABLE_ARGUMENTS_MESSAGE, state);
  });
}

function invokeFunctionCall(
  { runner, state }: CallBatch,
  call: FunctionCall,
  input: CallInput,
  signal: AbortSignal,
): Promise<FunctionCallOutcome> {
  const { tool, toolCall } = call;
  const agent = state._currentAgent;
  const name = getToolIdentity(tool);
  const hookDetails = { toolCall: getVisibleToolCall(toolCall, input) };
  const emitEnd = (output: string) =>
    runner.emit("agent_tool_end", state._context, agent, tool, output, hookDetails);

  return withToolSpan(name, state, async (span) => {
    span.spanData.input = hookDetails.toolCall.arguments;
    let started = false;
    /** The tool may be at work, so another call's failure decides how this one ends. */
    let invoked = false;
    let abortReported = false;
    const abort = () => {
      if (started) {
        abortReported = true;
        span.spanData.output = ABORTED;
        emitEnd(ABORTED);
      }
      return abortedOutcome(call, state);
    };

    try {
      const check = await checkInput(call, input, state);
      if (signal.aborted) {
        return abort();
      }
      runner.emit("agent_tool_start", state._context, agent, tool, hookDetails);
      started = true;

      let output: unknown;
      let parsedInput = input.args;
      if (check.type === "reject") {
        output = check.message;
      } else {
        const details: ToolCallDetails = {
          ...hookDetails,
          signal,
          ...(tool.customDataExtractor
            ? {
                [FUNCTION_TOOL_PARSED_INPUT_CALLBACK]: (parsed: unknown) => {
                  parsedInput = cloneIfPossible(parsed);
                },
              }
            : {}),
        };
        if (input.prepared) {
          setFunctionToolPreparedInput(details, input.prepared);
        }
        setToolCallParentSpanOnDetails(details, span);
        invoked = true;
        signal.throwIfAborted();
        output = await invokeFunctionTool({
          tool,
          runContext: state._context,
          input: toolCall.arguments,
          details,
        });
        if (isSiblingCancellationSignal(signal)) {
          return abort();
        }
        const awaitedApproval = getAwaitedApproval(output);
        if (awaitedApproval !== undefined) {
          emitEnd("");
          const approval = approvalOutcome(call, state);
          Object.defineProperty(approval.runItem, TOOL_CALL_AWAITS_APPROVAL, {
            value: awaitedApproval,
          });
          return approval;
        }
      }

      const rawItem = getToolCallOutputItem(toolCall, output);
      const customData = tool.customDataExtractor
        ? await maybeExtractToolOutputCustomData(tool.customDataExtractor, {
            runContext: state._context,
            tool,
            toolCall: cloneIfPossible(hookDetails.toolCall),
            input: input.error ? undefined : cloneIfPossible(parsedInput),
            output: cloneIfPossible(output),
            rawItem: cloneIfPossible(rawItem),
          })
        : undefined;
      if (isSiblingCancellationSignal(signal)) {
        return abort();
      }
      const text = toSmartString(output);
      const executionStatus = invoked ? "executed" : undefined;
      invoked = false;
      emitEnd(text);
      span.spanData.output = text;
      return {
        type: "function_output",
        tool,
        output,
        runItem: new RunToolCallOutputItem(rawItem, agent, output, customData, executionStatus),
      };
    } catch (error) {
      if (abortReported) {
        throw error;
      }
      if (invoked && isSiblingCancellationSignal(signal)) {
        return abort();
      }
      const text = input.error ? REDACTED_TOOL_ERROR_MESSAGE : String(error);
      span.setError({ message: "Error running tool", data: { tool_name: name, error: text } });
      emitEnd(text);
      throw input.error && !isToolTimeoutError(error) ? input.error : error;
    }
  });
}

/** Runs the patch calls of a model response one after another: they change the same files. */
export async function executeApplyPatchCalls(
  calls: ApplyPatchCall[],
  runner: Runner,
  state: RunState,
  signal: AbortSignal,
): Promise<RunItem[]> {
  const items: RunItem[] = [];
  for (const call of calls) {
    items.push(
      signal.aborted
        ? new RunToolCallOutputItem(
            {
              type: "apply_patch_call_output",
              callId: call.toolCall.callId,
              status: "failed",
              output: ABORTED,
            },
            state._currentAgent,
            ABORTED,
          )
        : await executeApplyPatchCall(call, runner, state),
    );
  }
  return items;
}

async function executeApplyPatchCall(
  { tool, toolCall }: ApplyPatchCall,
  runner: Runner,
  state: RunState,
): Promise<RunItem> {
  const runContext = state._context;
  const agent = state._currentAgent;
  if (await tool.needsApproval(runContext, toolCall.operation, toolCall.callId)) {
    return new RunToolApprovalItem(toolCall, agent, tool.name);
  }

  return withToolSpan(tool.name, state, async (span) => {
    span.spanData.input = JSON.stringify(toolCall.operation);
    runner.emit("agent_tool_start", runContext, agent, tool, { toolCall });
    let status: "completed" | "failed" = "completed";
    let output = "";
    try {
      const result = await applyPatchOperation(tool, toolCall.operation, runContext);
      status = result?.status ?? status;
      output = result?.output ?? output;
    } catch (error) {
      status = "failed";
      output = getErrorMessage(error);
      span.setError({
        message: "Error running tool",
        data: { tool_name: tool.name, error: output },
      });
      logToolActionError(logger, "Failed to execute apply_patch operation:", error);
    }
    runner.emit("agent_tool_end", runContext, agent, tool, output, { toolCall });
    span.spanData.output = output;
    return new RunToolCallOutputItem(
      {
        type: "apply_patch_call_output",
        callId: toolCall.callId,
        status,
        ...(output ? { output } : {}),
      },
      agent,
      output,
      undefined,
      "executed",
    );
  });
}

async function applyPatchOperation(
  { editor }: ApplyPatchCall["tool"],
  operation: protocol.ApplyPatchCallItem["operation"],
  runContext: RunState["_context"],
): Promise<ApplyPatchResult | void> {
  switch (operation.type) {
    case "create_file":
      return editor.createFile(operation, { runContext });
    case "update_file":
      return editor.updateFile(operation, { runContext });
    case "delete_file":
      return editor.deleteFile(operation, { runContext });
    default:
      throw new Error("Unsupported apply_patch operation");
  }
}

/** @returns the next step the results call for, or undefined when the model's message decides */
export async function checkForFinalOutputFromTools(
  functionResults: FunctionCallOutcome[],
  applyPatchApprovals: RunToolApprovalItem[],
  state: RunState,
): Promise<NextStep | undefined> {
  const interruptions = [
    ...applyPatchApprovals,
    ...functionResults.flatMap(({ runItem }) =>
      runItem instanceof RunToolApprovalItem ? [runItem] : [],
    ),
  ];
  if (interruptions.length > 0) {
    return { type: "next_step_interruption", data: { interruptions } };
  }
  const { toolUseBehavior } = state._currentAgent;
  const incomplete = functionResults.some(
    ({ runItem: { rawItem } }) =>
      rawItem.type === "function_call_result" && rawItem.status === "incomplete",
  );
  if (functionResults.length === 0 || incomplete || typeof toolUseBehavior !== "function") {
    return undefined;
  }
  const outcome = await toolUseBehavior(state._context, functionResults);
  return outcome.isFinalOutput
    ? { type: "next_step_final_output", output: outcome.finalOutput }
    : undefined;
}

function messageOutcome(call: FunctionCall, output: string, state: RunState): FunctionCallOutcome {
  return {
    type: "function_output",
    tool: call.tool,
    output,
    runItem: new RunToolCallOutputItem(
      getToolCallOutputItem(call.toolCall, output),
      state._currentAgent,
      output,
    ),
  };
}

function abortedOutcome({ tool, toolCall }: FunctionCall, state: RunState): FunctionCallOutcome {
  const rawItem: protocol.FunctionCallResultItem = {
    ...getToolCallResultIdentity(toolCall),
    status: "incomplete",
    output: { type: "text", text: ABORTED },
  };
  return {
    type: "function_output",
    tool,
    output: ABORTED,
    runItem: new RunToolCallOutputItem(rawItem, state._currentAgent, ABORTED),
  };
}

function approvalOutcome({ tool, toolCall }: FunctionCall, state: RunState): FunctionCallOutcome {
  return {
    type: "function_approval",
    tool,
    runItem: new RunToolApprovalItem(
      toolCall,
      state._currentAgent,
      getToolIdentity(tool),
      getFunctionToolStateKey(tool),
    ),
  };
}

function getAwaitedApproval(output: unknown): unknown {
  return output !== null && typeof output === "object"
    ? (output as Record<symbol, unknown>)[TOOL_CALL_AWAITS_APPROVAL]
    : undefined;
}

function getToolIdentity(tool: FunctionTool<any>): string {
  return getFunctionToolQualifiedName(tool) ?? tool.name;
}

function withToolSpan<T>(
  name: string,
  state: RunState,
  run: (span: Span<FunctionSpanData>) => Promise<T>,
): Promise<T> {
  return withFunctionSpan(
    run,
    { data: { name } },
    state._currentTurnSpan ?? state._currentAgentSpan,
  );
}

function cloneIfPossible<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.toString();
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
