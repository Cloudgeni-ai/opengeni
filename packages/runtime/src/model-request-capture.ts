import { rememberPreparedModelRequest } from "./prepared-compaction-request";
import { AnthropicMessagesModel } from "./anthropic-messages";
import { prepareAnthropicSystemSplit } from "./system-prompt-cache-prefix";
import { streamWithPreemption } from "./model-preemption";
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
 * Where an admission check is requested. The model wrapper asks once when the
 * SDK enters a model call (`model_entry`); transport layers ask again right
 * before the wire (`transport`). An entry always revalidates; a transport check
 * may reuse the admission its own call already received.
 */
export type ModelCallAdmissionPoint = "model_entry" | "transport";

/** Awaited producer-side authority, separate from observational request capture. */
export type ModelCallLifecycle = {
  beforeModelRequest?: (point: ModelCallAdmissionPoint) => Promise<void>;
  /** Register before yielding so the next model entry waits for consumer settlement. */
  onModelResponse?: (event: StreamEvent) => Promise<void>;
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
  /** Shared prefix of this agent's own render, before SDK preparation. */
  stableSystemPrefix?: string | undefined;
};
const modelCallLifecycle = new AsyncLocalStorage<ModelCallLifecycle>();

export function withModelCallLifecycle<T>(lifecycle: ModelCallLifecycle, fn: () => T): T {
  return modelCallLifecycle.run(lifecycle, fn);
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
 * The request with its session's prompt epoch applied. Call it after every
 * request filter and before `rememberPreparedModelRequest`, so compaction
 * checkpoints extend exactly the prefix ordinary requests sent.
 */
export async function applyPromptEpoch(request: ModelRequest, model: Model): Promise<ModelRequest> {
  const lifecycle = modelCallLifecycle.getStore();
  if (model instanceof AnthropicMessagesModel) {
    request = prepareAnthropicSystemSplit(
      request,
      model.provider.anthropic?.cacheTtl === "off" ? undefined : lifecycle?.stableSystemPrefix,
    );
  }
  return await resolvePromptEpoch(request, lifecycle?.promptEpoch);
}

/** Stream one model request so that a Steer can preempt it (see streamWithPreemption). */
export function streamPreemptibleModelRequest(
  request: ModelRequest,
  open: (request: ModelRequest) => AsyncIterable<StreamEvent>,
): AsyncIterable<StreamEvent> {
  return streamWithPreemption(request, modelCallLifecycle.getStore()?.modelPreemption?.(), open);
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

/** Observe the final transport bytes, never reconstruct provider serialization.
 * Tee only while an inspector observer exists. Bound diagnostic memory; retain
 * an explicit unavailable receipt instead of a partial or older payload.
 */
export function captureProviderRequestBody(
  provider: string,
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): { init: RequestInit | undefined; captured: Promise<void>; cancel: () => void } {
  const context = modelRequestCapture.getStore();
  const callback = context?.onProviderRequest;
  if (!callback) return { init, captured: Promise.resolve(), cancel: () => {} };
  // Reserve identity at dispatch, not when asynchronous reading finishes.
  const index = context.nextProviderRequestIndex?.();
  const observer = (providerId: string, body: string | null, reason?: string) =>
    callback(providerId, body, reason, index);
  let cancel = () => {};
  let body = init?.body;
  let nextInit = init;
  if (body instanceof ReadableStream) {
    const [sent, inspected] = body.tee();
    nextInit = { ...init, body: sent };
    body = inspected;
  } else if (body == null && input instanceof Request) {
    body = input.clone().body;
  }
  const captured = (async () => {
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
  })().catch(() => undefined); // Inspection cannot change inference.
  return { init: nextInit, captured, cancel: () => cancel() };
}

export async function notifyModelRequestCapture(request: ModelRequest): Promise<void> {
  const capture = modelRequestCapture.getStore();
  if (!capture) return;
  try {
    // Copy the SDK request immediately. This is not the provider wire body.
    // object after we yield to persistence.
    await capture(snapshotModelRequestPrefix(request));
  } catch {
    // Observational. A failure must never change model execution.
  }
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
    void notifyModelRequestCapture(prepared);
    return this.inner.getResponse(prepared);
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    await beforeModelRequest("model_entry");
    const prepared = await applyPromptEpoch(request, this.inner);
    rememberPreparedModelRequest(prepared);
    void notifyModelRequestCapture(prepared);
    for await (const event of streamPreemptibleModelRequest(prepared, (preemptible) =>
      this.inner.getStreamedResponse(preemptible),
    )) {
      const settlement = modelResponseSettlement(event);
      void settlement?.catch(() => undefined);
      yield event;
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
