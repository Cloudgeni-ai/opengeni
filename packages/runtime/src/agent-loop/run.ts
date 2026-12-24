import { EventEmitter } from "node:events";
import {
  MaxTurnsExceededError,
  RunContext,
  UserError,
  getCurrentTraceContext,
  resetCurrentSpan,
  withTrace,
  withTraceContext,
  type Agent,
  type AgentInputItem,
  type CallModelInputFilter,
  type ModelProvider,
  type RunItem,
  type Span,
  type TaskSpanData,
  type Tool,
  type Trace,
  type TurnSpanData,
  type protocol,
} from "@openai/agents-core";
import {
  SandboxAgent,
  SandboxRuntimeManager,
  type SandboxRunConfig,
} from "@openai/agents-core/sandbox";
import { finishWithErrorHandler, type RunErrorHandlers } from "./error-handlers";
import { getTurnInput } from "./items";
import { prepareModelCall, streamModelCall } from "./model-call";
import {
  processModelResponse,
  type ResolveMissingFunctionTool,
  type ToolNotFoundBehavior,
} from "./model-outputs";
import { resolveModel } from "./model-settings";
import { StreamedRunResult } from "./result";
import { RunState, asSdkRunState } from "./run-state";
import { streamRunItems } from "./streaming";
import {
  finishRunnerSpan,
  recordRunnerSpanUsage,
  setRunSpanError,
  startAgentSpan,
  startTaskSpan,
  startTurnSpan,
  type RunnerSpan,
} from "./tracing";
import { wasCutOff } from "./tool-execution";
import { resolveTurnAfterModelResponse, type ToolErrorFormatter } from "./turn-resolution";

const WORKFLOW_NAME = "Agent workflow";
/** The trace id while tracing is off. */
const NO_TRACE_ID = "no-op";

type SandboxRuntimeModel = Parameters<
  SandboxRuntimeManager<any>["prepareAgent"]
>[0]["runConfigModel"];

export type RunOptions = {
  /** The most model calls the run may make; `null` means no limit. */
  maxTurns: number | null;
  /** Changes what a model call sends, without changing the history. */
  callModelInputFilter?: CallModelInputFilter<any> | undefined;
  errorHandlers?: RunErrorHandlers | undefined;
  /** What happens to a call of a tool that doesn't exist. Default: the run fails. */
  toolNotFoundBehavior?: ToolNotFoundBehavior | undefined;
  resolveMissingFunctionTool?: ResolveMissingFunctionTool | undefined;
  /** Awaited after a response's items are streamed and before any of its tools runs. */
  beforeToolExecution?:
    | ((args: { agent: Agent<any, any>; items: RunItem[] }) => Promise<void> | void)
    | undefined;
  /** Where a sandbox agent works. */
  sandbox?: SandboxRunConfig | undefined;
  signal?: AbortSignal | undefined;
};

/** What a runner tells its listeners. */
export type RunEvents = {
  agent_tool_start: [
    context: RunContext<any>,
    agent: Agent<any, any>,
    tool: Tool<any>,
    details: { toolCall: protocol.ToolCallItem },
  ];
  agent_tool_end: [
    context: RunContext<any>,
    agent: Agent<any, any>,
    tool: Tool<any>,
    output: string,
    details: { toolCall: protocol.ToolCallItem },
  ];
  /** The run has its final output. It doesn't come when a run pauses, stops or fails. */
  agent_end: [context: RunContext<any>, agent: Agent<any, any>, output: string];
};

/** One run while its loop works. */
type ActiveRun = {
  agent: Agent<any, any>;
  options: RunOptions;
  state: RunState;
  result: StreamedRunResult;
  sandboxRuntime: SandboxRuntimeManager<any>;
  taskSpan: RunnerSpan<TaskSpanData>;
  turnSpan: RunnerSpan<TurnSpanData> | undefined;
};

/**
 * Runs an agent: calls the model, runs the tools it asks for, and goes on until
 * the model answers, a tool ends the run, or a call needs a person's approval.
 */
export class Runner extends EventEmitter<RunEvents> {
  readonly modelProvider: ModelProvider;
  readonly toolErrorFormatter: ToolErrorFormatter | undefined;

  constructor(config: {
    modelProvider: ModelProvider;
    toolErrorFormatter?: ToolErrorFormatter | undefined;
  }) {
    super();
    this.modelProvider = config.modelProvider;
    this.toolErrorFormatter = config.toolErrorFormatter;
  }

  /** Starts a run. The caller reads its events from the result while the run works. */
  async run(
    agent: Agent<any, any>,
    input: string | AgentInputItem[],
    options: RunOptions,
  ): Promise<StreamedRunResult> {
    assertSupportedAgent(agent);
    const surrounding = getCurrentTraceContext();
    if (surrounding && surrounding.trace.traceId !== NO_TRACE_ID) {
      // The run sets its own current span, which stays its own this way.
      return withTraceContext(surrounding, async () =>
        this.#start(agent, input, options, surrounding.span ?? surrounding.trace),
      );
    }
    return new Promise((resolve, reject) => {
      withTrace(WORKFLOW_NAME, async (trace) => {
        const result = this.#start(agent, input, options, trace);
        resolve(result);
        // The trace ends with the run. The caller gets a failure from the result.
        await result.completed.catch(() => undefined);
      }).catch(reject);
    });
  }

  #start(
    agent: Agent<any, any>,
    input: string | AgentInputItem[],
    options: RunOptions,
    parent: Span<any> | Trace,
  ): StreamedRunResult {
    const state = new RunState(
      new RunContext(),
      typeof input === "string"
        ? [{ type: "message", role: "user", content: input }]
        : input.slice(),
      agent,
      options.maxTurns,
    );
    const taskSpan = startTaskSpan(WORKFLOW_NAME, parent);
    const result = new StreamedRunResult(state, options.signal);
    void this.#runLoop({
      agent,
      options,
      state,
      result,
      sandboxRuntime: new SandboxRuntimeManager({
        startingAgent: agent,
        ...(options.sandbox ? { sandboxConfig: options.sandbox } : {}),
      }),
      taskSpan,
      turnSpan: undefined,
    }).then(
      () => result._done(),
      (error) => result._raiseError(error),
    );
    return result;
  }

  async #runLoop(run: ActiveRun): Promise<void> {
    const { state, result, taskSpan } = run;
    let failed = false;
    try {
      try {
        while (await this.#runTurn(run)) {
          endTurnSpan(run);
        }
      } catch (error) {
        if (!(await finishWithErrorHandler(error, result, run.options.errorHandlers))) {
          throw error;
        }
      }
      if (state._currentStep?.type === "next_step_final_output") {
        endTurnSpan(run);
        this.emit("agent_end", state._context, run.agent, state._currentStep.output);
      }
    } catch (error) {
      failed = true;
      for (const span of [state._currentAgentSpan, run.turnSpan?.span, taskSpan.span]) {
        setRunSpanError(span, error);
      }
      throw error;
    } finally {
      endTurnSpan(run);
      await closeRun(run, failed);
    }
  }

  /**
   * Makes one model call and runs the tools it asks for.
   *
   * @returns whether the run goes on with another model call
   */
  async #runTurn(run: ActiveRun): Promise<boolean> {
    const { agent, options, state, result } = run;
    // A run that is stopped before it began still makes its first call, which ends at once.
    if (result.cancelled && state._currentTurn > 0) {
      return false;
    }
    this.#startTurn(run);

    const sandboxModel = await this.#resolveSandboxModel(agent);
    const { executionAgent, turnInput } = await run.sandboxRuntime.prepareAgent({
      currentAgent: agent,
      turnInput: getTurnInput(state._originalInput, state._generatedItems),
      ...(sandboxModel ? { runConfigModel: sandboxModel } : {}),
      ...(state._currentTurnSpan ? { tracingParent: state._currentTurnSpan } : {}),
    });
    const call = await prepareModelCall({
      runner: this,
      state,
      executionAgent,
      turnInput,
      callModelInputFilter: options.callModelInputFilter,
      signal: result.signal,
    });
    if (result.cancelled && state._currentTurn > 1) {
      return false;
    }

    const response = await streamModelCall(call, result, (usage) => {
      state._context.usage.add(usage);
      recordRunnerSpanUsage([run.taskSpan, run.turnSpan], usage);
    });
    if (!response) {
      return false;
    }
    state._lastTurnResponse = response;

    const processed = await processModelResponse({
      response,
      tools: call.tools,
      state,
      toolNotFoundBehavior: options.toolNotFoundBehavior,
      resolveMissingFunctionTool: options.resolveMissingFunctionTool,
    });
    streamRunItems(result, processed.newItems);
    await options.beforeToolExecution?.({ agent, items: processed.newItems });

    const streamed = new Set(processed.newItems);
    const { newStepItems, nextStep } = await resolveTurnAfterModelResponse(
      processed,
      this,
      state,
      result.signal,
      (item) => {
        streamed.add(item);
        streamRunItems(result, [item]);
      },
    );
    if (newStepItems.some(wasCutOff)) {
      // The run was stopped. A call that was cut off may have taken effect, which only
      // the host can tell the model: it closes the calls from what it has recorded.
      return false;
    }
    streamRunItems(
      result,
      newStepItems.filter((item) => !streamed.has(item)),
    );
    state._generatedItems = [...state._generatedItems, ...newStepItems];
    state._currentStep = nextStep;
    return nextStep.type === "next_step_run_again";
  }

  #startTurn(run: ActiveRun): void {
    const { agent, state } = run;
    state._currentTurn++;
    if (state._maxTurns !== null && state._currentTurn > state._maxTurns) {
      state._currentAgentSpan?.setError({
        message: "Max turns exceeded",
        data: { max_turns: state._maxTurns },
      });
      throw new MaxTurnsExceededError(
        `Max turns (${state._maxTurns}) exceeded`,
        asSdkRunState(state),
      );
    }
    state._currentAgentSpan ??= startAgentSpan(agent, run.taskSpan.span);
    run.turnSpan = startTurnSpan(state._currentTurn, agent.name, state._currentAgentSpan);
    state._currentTurnSpan = run.turnSpan.span;
  }

  /** The model as the agent's sandbox capabilities see it. */
  async #resolveSandboxModel(agent: Agent<any, any>): Promise<SandboxRuntimeModel> {
    if (!(agent instanceof SandboxAgent)) {
      return undefined;
    }
    const { model, resolvedModelName } = await resolveModel(agent, this.modelProvider);
    return resolvedModelName && resolvedModelName.trim().length > 0
      ? { model: resolvedModelName, modelInstance: model }
      : model;
  }
}

function endTurnSpan(run: ActiveRun): void {
  finishRunnerSpan(run.turnSpan);
  run.turnSpan = undefined;
  run.state._currentTurnSpan = undefined;
}

async function closeRun(run: ActiveRun, failed: boolean): Promise<void> {
  const { state, taskSpan } = run;
  const step = state._currentStep?.type;
  // A paused or stopped run goes on in the same sandbox later.
  const goesOnLater =
    step === "next_step_interruption" ||
    (run.result.cancelled && step !== "next_step_final_output" && !failed);
  try {
    await run.sandboxRuntime.cleanup(asSdkRunState(state), {
      preserveOwnedSessions: goesOnLater,
      tracingParent: taskSpan.span,
    });
  } catch (error) {
    setRunSpanError(taskSpan.span, error);
    throw error;
  } finally {
    if (state._currentAgentSpan) {
      state._currentAgentSpan.end();
      resetCurrentSpan();
    }
    finishRunnerSpan(taskSpan);
  }
}

/** Refuses what an `@openai/agents` agent can ask for and this loop doesn't do. */
function assertSupportedAgent(agent: Agent<any, any>): void {
  const unsupported = [
    agent.handoffs.length > 0 && "handoffs",
    agent.inputGuardrails.length > 0 && "input guardrails",
    agent.outputGuardrails.length > 0 && "output guardrails",
    agent.outputType !== "text" && "an output type",
    agent.prompt !== undefined && "a stored prompt",
    typeof agent.toolUseBehavior !== "function" &&
      agent.toolUseBehavior !== "run_llm_again" &&
      "stopping at a tool by name",
    agent.modelSettings.retry !== undefined && "retries of a model call",
    agent.resetToolChoice &&
      (agent.modelSettings.toolChoice ?? "none") !== "none" &&
      "a tool choice that ends after the first tool",
  ].filter((feature) => feature !== false);
  if (unsupported.length > 0) {
    throw new UserError(
      `Agent ${agent.name} uses ${unsupported.join(", ")}, which isn't supported.`,
    );
  }
}
