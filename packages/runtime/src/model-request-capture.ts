import { rememberPreparedModelRequest } from "./prepared-compaction-request";
import { AnthropicMessagesModel } from "./anthropic-messages";
import { requestPreparationModel } from "./model-route-fallback";
import { prepareAnthropicSystemSplit } from "./system-prompt-cache-prefix";
import { streamWithPreemption } from "./model-preemption";
import { observeProviderStream } from "./provider-stream-failure";
import { resolvePromptEpoch, type PromptEpochResolver } from "./prompt-epoch";
import { cloneRequestValue } from "./request-clone";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Model, ModelProvider, ModelRequest, StreamEvent } from "@openai/agents";

export type ModelRequestCapture = ((request: ModelRequest) => void | Promise<void>) & {
  nextProviderRequestIndex?: () => number;
  onProviderRequest?: (
    provider: string,
    body: string | null,
    reason?: string,
    index?: number,
  ) => void | Promise<void>;
};
const modelRequestCapture = new AsyncLocalStorage<ModelRequestCapture>();
const captureIndices = new WeakMap<object, number>();
/**
 * Each capture context's model request whose SDK-prefix capture is not
 * delivered yet (see `notifyModelRequestCapture`). Model calls of one agent
 * run one at a time, so a context has at most one.
 */
const pendingPrefixCaptures = new WeakMap<ModelRequestCapture, { request: ModelRequest }>();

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
  onModelRoute?: (route: import("./model-route-fallback").ModelRoute) => void;
};
const modelCallLifecycle = new AsyncLocalStorage<ModelCallLifecycle>();

export function withModelCallLifecycle<T>(lifecycle: ModelCallLifecycle, fn: () => T): T {
  return modelCallLifecycle.run(lifecycle, fn);
}

/** The current run's route observer, bound now (see `onModelRoute`). */
export function modelRouteReporter():
  | ((route: import("./model-route-fallback").ModelRoute) => void)
  | undefined {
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

/**
 * The request with its session's prompt epoch applied. Call it after every
 * request filter and before `rememberPreparedModelRequest`, so compaction
 * checkpoints extend exactly the prefix ordinary requests sent.
 */
export async function applyPromptEpoch(request: ModelRequest, model: Model): Promise<ModelRequest> {
  const lifecycle = modelCallLifecycle.getStore();
  model = requestPreparationModel(model);
  if (model instanceof AnthropicMessagesModel) {
    request = prepareAnthropicSystemSplit(
      request,
      model.provider.anthropic?.cacheTtl === "off" ? undefined : lifecycle?.stableSystemPrefix,
    );
  }
  return await resolvePromptEpoch(request, lifecycle?.promptEpoch, (names) => {
    if (lifecycle) lifecycle.keptTools = names;
  });
}

/** Whether the current run's last request sent `name` without having the tool; bound now. */
export function keptToolLookup(): (name: string) => boolean {
  const lifecycle = modelCallLifecycle.getStore();
  return (name) => lifecycle?.keptTools?.has(name) ?? false;
}

/** Stream one model request so that a Steer can preempt it (see streamWithPreemption). */
export function streamPreemptibleModelRequest(
  request: ModelRequest,
  open: (request: ModelRequest) => AsyncIterable<StreamEvent>,
): AsyncIterable<StreamEvent> {
  // The provider's own stream, so its mid-response failures can be told from
  // ours (see observeProviderStream).
  return streamWithPreemption(
    request,
    modelCallLifecycle.getStore()?.modelPreemption?.(),
    (opened) => observeProviderStream(open(opened), opened.signal),
  );
}

/** The same agent can re-enter runAgentStream after in-activity compaction. */
export function nextModelContextCaptureIndex(agent: object): number {
  const index = (captureIndices.get(agent) ?? 0) + 1;
  captureIndices.set(agent, index);
  return index;
}

export function withModelRequestCapture<T>(
  capture: ModelRequestCapture | undefined,
  fn: () => T,
): T {
  return capture ? modelRequestCapture.run(capture, fn) : fn();
}

type ProviderRequestInspection = {
  init: RequestInit | undefined;
  /**
   * Inspect the body, once; resolves when its observer has, and never rejects.
   * Call it as soon as the request has left (or will not leave), so that
   * parsing a large body never delays the request.
   */
  inspect: () => Promise<void>;
  cancel: () => void;
};

/** Observe the final transport bytes, never reconstruct provider serialization.
 * Tee only while an inspector observer exists. Bound diagnostic memory; retain
 * an explicit unavailable receipt instead of a partial or older payload.
 */
export function captureProviderRequestBody(
  provider: string,
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): ProviderRequestInspection {
  const context = modelRequestCapture.getStore();
  const callback = context?.onProviderRequest;
  if (!callback) return { init, inspect: () => Promise.resolve(), cancel: () => {} };
  // This request's exact wire body supersedes its SDK-prefix capture.
  pendingPrefixCaptures.delete(context);
  // Reserve identity at dispatch, not when asynchronous reading finishes.
  const index = context.nextProviderRequestIndex?.();
  const observer = (providerId: string, body: string | null, reason?: string) =>
    callback(providerId, body, reason, index);
  let cancel = () => {};
  let body = init?.body;
  let nextInit = init;
  if (body instanceof ReadableStream) {
    const [sent, copy] = body.tee();
    nextInit = { ...init, body: sent };
    body = copy;
  } else if (body == null && input instanceof Request) {
    body = input.clone().body;
  }
  const read = async () => {
    const limit = 4 * 1024 * 1024;
    let text: string;
    if (typeof body === "string") {
      if (Buffer.byteLength(body, "utf8") > limit) {
        await observer(provider, null, "Request exceeds the 4 MiB capture limit.");
        return;
      }
      text = body;
    } else if (body instanceof ReadableStream) {
      const reader = body.getReader();
      let cancelled = false;
      cancel = () => {
        cancelled = true;
        void reader.cancel().catch(() => undefined);
      };
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const chunks: string[] = [];
      let bytes = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > limit) {
            void reader.cancel().catch(() => undefined);
            await observer(provider, null, "Request exceeds the 4 MiB capture limit.");
            return;
          }
          chunks.push(decoder.decode(chunk.value, { stream: true }));
        }
        if (cancelled) return;
        chunks.push(decoder.decode());
        text = chunks.join("");
      } catch {
        void reader.cancel().catch(() => undefined);
        if (!cancelled)
          await observer(provider, null, "The provider body could not be read as UTF-8.");
        return;
      } finally {
        signal?.removeEventListener("abort", cancel);
        reader.releaseLock();
        cancel = () => {};
      }
    } else {
      await observer(provider, null, "This transport body cannot be inspected.");
      return;
    }
    await observer(provider, text);
  };
  let inspected: Promise<void> | null = null;
  const inspect = () => (inspected ??= read().catch(() => undefined)); // Inspection cannot change inference.
  // A teed upload is read as it is sent. Reading JSON text parses all of it.
  if (typeof body !== "string") void inspect();
  return { init: nextInit, inspect, cancel: () => cancel() };
}

const settledCapture = async (): Promise<void> => {};

/**
 * Begin the SDK-prefix capture of a model request and return its settlement.
 * The request is copied now, before the caller can change it. The settlement
 * delivers it unless the transport captured this request's provider body
 * since: every observed snapshot replaces the previous one, so a prefix
 * capture followed by the wire body's only wrote a snapshot that was
 * replaced at once, and the content only it named (the SDK's instructions
 * and tools, which a wire capture keeps in its body) was collected and
 * written again on every later request. Settle once the request has been
 * dispatched: at its response or first stream event, or when it fails.
 * Settling again does nothing.
 */
export function notifyModelRequestCapture(request: ModelRequest): () => Promise<void> {
  const capture = modelRequestCapture.getStore();
  if (!capture) return settledCapture;
  // Copy the SDK request immediately. This is not the provider wire body.
  const pending = { request: snapshotModelRequestPrefix(request) };
  pendingPrefixCaptures.set(capture, pending);
  return async () => {
    if (pendingPrefixCaptures.get(capture) !== pending) return;
    pendingPrefixCaptures.delete(capture);
    try {
      await capture(pending.request);
    } catch {
      // Observational. A failure must never change model execution.
    }
  };
}

function snapshotModelRequestPrefix(request: ModelRequest): ModelRequest {
  return {
    ...request,
    tools: cloneRequestValue(request.tools),
  };
}

export class ModelRequestCaptureModel implements Model {
  constructor(private readonly inner: Model) {}

  async getResponse(request: ModelRequest) {
    await beforeModelRequest("model_entry");
    const prepared = await applyPromptEpoch(request, this.inner);
    rememberPreparedModelRequest(prepared);
    const settleCapture = notifyModelRequestCapture(prepared);
    try {
      return await this.inner.getResponse(prepared);
    } finally {
      void settleCapture();
    }
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    await beforeModelRequest("model_entry");
    const prepared = await applyPromptEpoch(request, this.inner);
    rememberPreparedModelRequest(prepared);
    const settleCapture = notifyModelRequestCapture(prepared);
    try {
      for await (const event of streamPreemptibleModelRequest(prepared, (preemptible) =>
        this.inner.getStreamedResponse(preemptible),
      )) {
        // A synthesized response_started can precede network I/O.
        if (event.type !== "response_started") void settleCapture();
        const settlement = modelResponseSettlement(event);
        void settlement?.catch(() => undefined);
        yield event;
      }
    } finally {
      void settleCapture();
    }
  }

  getRetryAdvice(args: Parameters<NonNullable<Model["getRetryAdvice"]>>[0]) {
    return this.inner.getRetryAdvice?.(args);
  }
}

/**
 * Wrap every name-resolved model so Debug capture sees the ModelRequest the
 * provider client actually receives. Opengeni agents almost always set
 * `agent.model` to a string; wrapping only `agent.model` is a no-op there.
 */
export class ModelRequestCaptureProvider implements ModelProvider {
  constructor(private readonly inner: ModelProvider) {}

  async getModel(modelName?: string): Promise<Model> {
    const model = await this.inner.getModel(modelName);
    if (model instanceof ModelRequestCaptureModel) return model;
    return new ModelRequestCaptureModel(model);
  }
}
