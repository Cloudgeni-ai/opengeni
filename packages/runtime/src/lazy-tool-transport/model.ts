import type {
  Model,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  StreamEvent,
} from "@openai/agents";
import { isRecord } from "@opengeni/contracts/values";
import type { LazyToolRuntime } from "../lazy-tool-transport";
import { beforeModelRequest, modelResponseSettlement } from "../model-call-lifecycle";
import {
  applyPromptEpoch,
  notifyModelRequestCapture,
  streamPreemptibleModelRequest,
} from "../model-request-capture";
import { rememberPreparedModelRequest } from "../prepared-compaction-request";
import { OPENING_TOOL_LOAD_CALL_ID } from "./constants";
import {
  EarlySearchDecisions,
  restoreGenericDispatchHistory,
  restoreGenericSearchResults,
  transformResponseOutput,
} from "./dispatch-history";
import { callId } from "./markers";

function prepareLazyToolRequest(request: ModelRequest, runtime: LazyToolRuntime): ModelRequest {
  const input = restoreGenericSearchResults(request.input);
  return {
    ...request,
    // Restore the exact recorded dispatcher transcript on every provider route.
    input: restoreGenericDispatchHistory(input),
    tools: request.tools.filter((tool) => !runtime.shouldHideSerializedTool(tool)),
  };
}

/** Whether a request starts its turn: nothing but instructions after the last user message. */
export function startsTurn(input: ModelRequest["input"]): boolean {
  if (typeof input === "string") return true;
  const items: unknown[] = input;
  let lastUser = -1;
  items.forEach((item, index) => {
    if (isRecord(item) && item.role === "user") lastUser = index;
  });
  return (
    lastUser >= 0 &&
    items
      .slice(lastUser + 1)
      .every((item) => isRecord(item) && (item.role === "developer" || item.role === "system"))
  );
}

/** Whether the history already holds this session's opening tool load. */
export function holdsOpeningToolLoad(input: ModelRequest["input"]): boolean {
  if (typeof input === "string") return false;
  const items: unknown[] = input;
  return items.some((item) => isRecord(item) && callId(item) === OPENING_TOOL_LOAD_CALL_ID);
}

export class LazyToolModel implements Model {
  constructor(
    private readonly inner: Model,
    private readonly runtime: LazyToolRuntime,
  ) {}

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    this.runtime.beginModelResponse();
    this.runtime.throwIfPreparationFailedAfterEarlyDispatch();
    const opening = await this.openingToolLoad(request);
    if (opening) return opening;
    await beforeModelRequest("model_entry");
    const prepared = await applyPromptEpoch(
      prepareLazyToolRequest(request, this.runtime),
      this.inner,
    );
    await rememberPreparedModelRequest(prepared);
    const settleCapture = notifyModelRequestCapture(prepared);
    let response: ModelResponse;
    try {
      response = await this.inner.getResponse(prepared);
    } finally {
      void settleCapture();
    }
    this.runtime.startPreparation();
    if (responseRequiresToolPreparation(response, this.runtime)) {
      await this.runtime.ensurePrepared();
    }
    this.runtime.noteResponseDispatch(response);
    return {
      ...response,
      output: await transformResponseOutput(response.output, this.runtime, request.signal),
    };
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    this.runtime.beginModelResponse();
    this.runtime.throwIfPreparationFailedAfterEarlyDispatch();
    const opening = await this.openingToolLoad(request);
    if (opening) {
      yield {
        type: "response_done",
        response: {
          id: "opening_tools",
          usage: { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          output: opening.output,
          providerData: opening.providerData,
        },
      } as StreamEvent;
      return;
    }
    await beforeModelRequest("model_entry");
    const prepared = await applyPromptEpoch(
      prepareLazyToolRequest(request, this.runtime),
      this.inner,
    );
    await rememberPreparedModelRequest(prepared);
    const settleCapture = notifyModelRequestCapture(prepared);
    let responseStartedPreparation = false;
    const decided = new EarlySearchDecisions(this.runtime, request.signal);
    try {
      for await (const event of streamPreemptibleModelRequest(prepared, (preemptible) =>
        this.inner.getStreamedResponse(preemptible),
      )) {
        // Some transports synthesize response_started before network I/O. A
        // substantive response is the provider-neutral fallback, not that marker.
        if (!responseStartedPreparation && event.type !== "response_started") {
          responseStartedPreparation = true;
          void settleCapture();
          this.runtime.startPreparation();
        }
        decided.observe(event);
        if (event.type === "response_done") {
          if (responseRequiresToolPreparation(event.response, this.runtime)) {
            await this.runtime.ensurePrepared();
          }
          this.runtime.noteResponseDispatch(event.response);
        }
        const delivered =
          event.type === "response_done"
            ? ({
                ...event,
                response: {
                  ...event.response,
                  output: (await transformResponseOutput(
                    event.response.output as ModelResponse["output"],
                    this.runtime,
                    request.signal,
                    decided,
                  )) as typeof event.response.output,
                },
              } as StreamEvent)
            : event;
        const settlement = modelResponseSettlement(delivered);
        void settlement?.catch(() => undefined);
        yield delivered;
      }
    } finally {
      void settleCapture();
    }
  }

  getRetryAdvice(args: Parameters<NonNullable<Model["getRetryAdvice"]>>[0]) {
    return this.inner.getRetryAdvice?.({
      ...args,
      request: prepareLazyToolRequest(args.request, this.runtime),
    });
  }

  /** The local opening tool load, already through the ordinary search transform. */
  private async openingToolLoad(request: ModelRequest): Promise<ModelResponse | null> {
    if (!this.runtime.hasOpeningToolLoad()) return null;
    const opening = await this.runtime.openingToolLoad(
      prepareLazyToolRequest(request, this.runtime),
    );
    if (!opening) return null;
    return {
      ...opening,
      output: await transformResponseOutput(opening.output, this.runtime, request.signal),
    };
  }
}

function responseRequiresToolPreparation(
  response: { output: ModelResponse["output"] },
  runtime: LazyToolRuntime,
): boolean {
  return response.output.some(
    (item) =>
      isRecord(item) &&
      item.type === "function_call" &&
      typeof item.name === "string" &&
      runtime.requiresPreparationForFunctionCall(item.name),
  );
}

/** Wrap per-run model resolution without changing any provider client or SDK tool object. */
export class LazyToolModelProvider implements ModelProvider {
  constructor(
    private readonly inner: ModelProvider,
    private readonly runtime: LazyToolRuntime,
  ) {}

  async getModel(modelName?: string): Promise<Model> {
    const model = await this.inner.getModel(modelName);
    return this.runtime.wrapModel(model);
  }
}
