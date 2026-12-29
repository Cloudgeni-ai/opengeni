import { rememberPreparedModelRequest } from "./prepared-compaction-request";
import { AnthropicMessagesModel } from "./anthropic-messages";
import { withCutOffToolCallRecovery } from "./cut-off-tool-call";
import { requestPreparationModel } from "./model-route-fallback";
import { prepareAnthropicSystemSplit } from "./system-prompt-cache-prefix";
import { streamWithPreemption } from "./model-preemption";
import { observeProviderStream } from "./provider-stream-failure";
import { resolvePromptEpoch } from "./prompt-epoch";
import {
  beforeModelRequest,
  currentModelCallLifecycle,
  modelResponseSettlement,
} from "./model-call-lifecycle";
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
 * The request with its session's prompt epoch applied. Call it after every
 * request filter and before `rememberPreparedModelRequest`, so compaction
 * checkpoints extend exactly the prefix ordinary requests sent.
 */
export async function applyPromptEpoch(request: ModelRequest, model: Model): Promise<ModelRequest> {
  const lifecycle = currentModelCallLifecycle();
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
  const lifecycle = currentModelCallLifecycle();
  return (name) => lifecycle?.keptTools?.has(name) ?? false;
}

/** Stream one model request so that a Steer can preempt it (see streamWithPreemption). */
export function streamPreemptibleModelRequest(
  request: ModelRequest,
  open: (request: ModelRequest) => AsyncIterable<StreamEvent>,
): AsyncIterable<StreamEvent> {
  const lifecycle = currentModelCallLifecycle();
  // Marked on the request: a model call nested in a tool inherits the
  // lifecycle, but has no tool step to answer a cut-off call.
  const sent = lifecycle?.onCutOffToolCall
    ? withCutOffToolCallRecovery(request, lifecycle.onCutOffToolCall)
    : request;
  // The provider's own stream, so its mid-response failures can be told from
  // ours (see observeProviderStream).
  return streamWithPreemption(sent, lifecycle?.modelPreemption?.(), (opened) =>
    observeProviderStream(open(opened), opened.signal),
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
    await rememberPreparedModelRequest(prepared);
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
    await rememberPreparedModelRequest(prepared);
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
