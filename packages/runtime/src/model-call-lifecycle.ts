import { AsyncLocalStorage } from "node:async_hooks";
import type { StreamEvent } from "@openai/agents";
import type { CutOffToolCallReporter } from "./cut-off-tool-call";
import type { ModelRoute } from "./model-route-fallback";
import type { PromptEpochResolver } from "./prompt-epoch";

/**
 * Where an admission check is requested. The model wrapper asks once when the
 * SDK enters a model call (`model_entry`); transport layers ask again right
 * before the wire (`transport`). An entry always revalidates; a transport check
 * may reuse the admission its own call already received.
 */
export type ModelCallAdmissionPoint = "model_entry" | "transport";

/**
 * A model request the provider bills but whose usage never reaches the run's
 * events, because it fails before its `response_done`. `response` holds the
 * response id and the usage the provider reported, read with
 * `modelResponseUsageFromResponse`: final for `failed` and `incomplete`,
 * partial or absent for `interrupted`.
 */
export type UnsuccessfulModelResponse =
  | {
      status: "failed" | "incomplete";
      response: unknown;
    }
  | {
      /**
       * The provider created the response, but its stream ended before a
       * terminal event: the caller cancelled it, the connection was lost or
       * the stream failed. The provider bills what it processed but did not
       * report all of it, so the host estimates the rest. A request that ended
       * before the provider created its response is not reported. A Steer's
       * preemption is not reported here: its response ends with a preempted
       * `response_done`.
       */
      status: "interrupted";
      /** The provider's response id, from the stream's first event. */
      responseId: string;
      /** Streamed output that `response` does not count, for an estimate. */
      streamedText: string;
      /**
       * Usage the provider reported before the end, if any: Claude reports a
       * request's input when it starts. Without it the input is estimated too.
       */
      response?: unknown;
    };

/** Awaited producer-side authority, separate from observational request capture. */
export type ModelCallLifecycle = {
  beforeModelRequest?: (point: ModelCallAdmissionPoint) => Promise<void>;
  /** Register before yielding so the next model entry waits for consumer settlement. */
  onModelResponse?: (event: StreamEvent) => Promise<void>;
  /**
   * A provider request ended without usage reaching the run (see
   * UnsuccessfulModelResponse). Awaited before the request fails, so the host
   * can record what the provider bills; a rejection is ignored and never
   * changes the request's own outcome.
   */
  onUnsuccessfulModelResponse?: (response: UnsuccessfulModelResponse) => Promise<void>;
  /**
   * Set when this run can answer the tool calls of a response that was cut off,
   * so its model requests recover from one (see `cut-off-tool-call.ts`). Called
   * with what each such response held, never its content. Must not throw.
   */
  onCutOffToolCall?: CutOffToolCallReporter;
  /**
   * Fires when new user input (a Steer) should cut the in-flight model request
   * short. Read once per request, when it starts streaming.
   */
  modelPreemption?: () => AbortSignal | undefined;
  /**
   * The session's prompt epoch (see `prompt-epoch.ts`): every request sends
   * the epoch's system instructions and tool descriptions instead of a fresh
   * render.
   */
  promptEpoch?: PromptEpochResolver;
  /**
   * Set per request: the tools it sends only to keep the prefix, which this
   * run does not have. A call to one is refused (`unavailableToolResult`).
   */
  keptTools?: ReadonlySet<string>;
  /** Shared prefix of this agent's own render, before SDK preparation. */
  stableSystemPrefix?: string | undefined;
  /**
   * Under a route fallback (see `model-route-fallback.ts`), each route a
   * model request is sent on, right before it is sent. The latest one is the
   * route of everything the request reports. Must not throw.
   */
  onModelRoute?: (route: ModelRoute) => void;
};
const modelCallLifecycle = new AsyncLocalStorage<ModelCallLifecycle>();

/** The lifecycle of the run this code runs in, if any. */
export function currentModelCallLifecycle(): ModelCallLifecycle | undefined {
  return modelCallLifecycle.getStore();
}

export function withModelCallLifecycle<T>(lifecycle: ModelCallLifecycle, fn: () => T): T {
  return modelCallLifecycle.run(lifecycle, fn);
}

/** The current run's route observer, bound now (see `onModelRoute`). */
export function modelRouteReporter(): ((route: ModelRoute) => void) | undefined {
  const report = modelCallLifecycle.getStore()?.onModelRoute;
  if (!report) return undefined;
  return (route) => {
    try {
      report(route);
    } catch {
      // Attribution never changes the request's own outcome.
    }
  };
}

/** The current run's cut-off observer, bound now (see `onCutOffToolCall`). */
export function cutOffToolCallReporter(): CutOffToolCallReporter | undefined {
  const report = modelCallLifecycle.getStore()?.onCutOffToolCall;
  if (!report) return undefined;
  return (details) => {
    try {
      report(details);
    } catch {
      // Diagnostics never change the request's own outcome.
    }
  };
}

export async function beforeModelRequest(
  point: ModelCallAdmissionPoint = "transport",
): Promise<void> {
  await modelCallLifecycle.getStore()?.beforeModelRequest?.(point);
}

export function modelResponseSettlement(event: StreamEvent): Promise<void> | undefined {
  if (event.type !== "response_done") return undefined;
  return modelCallLifecycle.getStore()?.onModelResponse?.(event);
}

/**
 * The host's recorder for unsuccessful responses (see
 * `UnsuccessfulModelResponse`), bound now: a stream's cleanup can run outside
 * the request's async context. Its rejections are swallowed: recording never
 * changes the request's own outcome.
 */
export function unsuccessfulModelResponseReporter():
  | ((response: UnsuccessfulModelResponse) => Promise<void>)
  | undefined {
  const report = modelCallLifecycle.getStore()?.onUnsuccessfulModelResponse;
  if (!report) return undefined;
  return (response) =>
    Promise.resolve()
      .then(() => report(response))
      .catch(() => {
        // Recording is best effort; the request's own failure stays authoritative.
      });
}
