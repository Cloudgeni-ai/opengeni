import { isModelCallFetch } from "./model-provider-transport";

import {
  MODEL_TRANSPORT_HEADER,
  parseModelRequestTransport,
  markModelSocketFailure,
} from "@opengeni/network/responses-websocket";
import { SseProgressScanner, type StreamTimeoutEvidence } from "@opengeni/network/stream-progress";

export const MODEL_STREAM_IDLE_TIMEOUT_ERROR_CODE = "opengeni_model_stream_idle_timeout";

/**
 * `bytes`: the provider delivered no response bytes for the window.
 * `progress`: bytes arrived, but no event carrying model output for the window
 * (only SSE comments, keepalive, status, structural or unknown events) - a
 * wedged generation behind a live connection.
 */
export type ModelStreamIdleTimeoutKind = "bytes" | "progress";

/**
 * A generic OpenAI-compatible model response stalled while the consumer was
 * waiting for it. This is provider silence, not a run-length cap: every byte
 * resets the byte window and every model-progress event resets the progress
 * window, and time the consumer spends not reading is never counted.
 */
export class ModelStreamIdleTimeoutError extends Error {
  readonly code = MODEL_STREAM_IDLE_TIMEOUT_ERROR_CODE;
  readonly type = MODEL_STREAM_IDLE_TIMEOUT_ERROR_CODE;
  /**
   * Record-only evidence of what the stream sent before it stalled; the time
   * since progress counts only time the consumer spent waiting.
   */
  streamEvidence?: StreamTimeoutEvidence;

  constructor(
    readonly provider: string,
    readonly kind: ModelStreamIdleTimeoutKind,
    readonly idleTimeoutMs: number,
    readonly bytesObserved: number,
  ) {
    super(
      kind === "bytes"
        ? `Model provider ${provider} sent no response bytes for ${Math.round(idleTimeoutMs / 1_000)}s`
        : `Model provider ${provider} sent only keepalive traffic and no response progress for ${Math.round(idleTimeoutMs / 1_000)}s`,
    );
    this.name = "ModelStreamIdleTimeoutError";
  }
}

export type ModelStreamIdleTimeoutInfo = {
  provider: string | null;
  kind: ModelStreamIdleTimeoutKind | null;
  idleTimeoutMs: number | null;
  bytesObserved: number | null;
  streamEvidence?: StreamTimeoutEvidence;
  message: string;
};

/** Recover the typed idle timeout through SDK/runner `cause` wrappers. */
export function classifyModelStreamIdleTimeoutError(
  error: unknown,
): ModelStreamIdleTimeoutInfo | null {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const value = current as Record<string, unknown>;
    if (
      value.code === MODEL_STREAM_IDLE_TIMEOUT_ERROR_CODE ||
      value.name === "ModelStreamIdleTimeoutError"
    ) {
      return {
        provider: typeof value.provider === "string" ? value.provider : null,
        kind: value.kind === "bytes" || value.kind === "progress" ? value.kind : null,
        idleTimeoutMs: typeof value.idleTimeoutMs === "number" ? value.idleTimeoutMs : null,
        bytesObserved: typeof value.bytesObserved === "number" ? value.bytesObserved : null,
        ...(value.streamEvidence && typeof value.streamEvidence === "object"
          ? { streamEvidence: value.streamEvidence as StreamTimeoutEvidence }
          : {}),
        message: typeof value.message === "string" ? value.message : "Model stream idle timeout",
      };
    }
    current = value.cause;
  }
  return null;
}

export type ModelStreamIdlePolicy = {
  /** Maximum wait for the next response byte. */
  idleTimeoutMs: number;
  /** Maximum wait across events without model output for the next one that has it. */
  progressTimeoutMs: number;
};

function withBodyIdleTimeout(
  response: Response,
  provider: string,
  policy: ModelStreamIdlePolicy,
): Response {
  const reader = response.body!.getReader();
  const scanner = new SseProgressScanner();
  let bytesObserved = 0;
  // Consumer-waiting time accumulated since the last model-progress event.
  let waitedWithoutProgressMs = 0;
  let settled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (settled) return;
        // Arm only while this consumer is actually waiting on the provider.
        // A fresh timer per read leaves no long-lived losing promise reaction.
        const progressRemainingMs = Math.max(1, policy.progressTimeoutMs - waitedWithoutProgressMs);
        const kind: ModelStreamIdleTimeoutKind =
          progressRemainingMs < policy.idleTimeoutMs ? "progress" : "bytes";
        const deadlineMs = kind === "progress" ? progressRemainingMs : policy.idleTimeoutMs;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const startedAt = performance.now();
        const idle = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            const error = new ModelStreamIdleTimeoutError(
              provider,
              kind,
              kind === "progress" ? policy.progressTimeoutMs : policy.idleTimeoutMs,
              bytesObserved,
            );
            error.streamEvidence = {
              ...scanner.evidence(),
              msSinceProgress: Math.round(
                waitedWithoutProgressMs + (performance.now() - startedAt),
              ),
            };
            reject(error);
          }, deadlineMs);
        });
        const read = reader.read();
        // The read may settle after an idle timeout; never leave it unhandled.
        read.catch(() => undefined);
        try {
          const chunk = await Promise.race([read, idle]);
          if (chunk.done) {
            settled = true;
            controller.close();
            return;
          }
          bytesObserved += chunk.value.byteLength;
          if (scanner.push(chunk.value)) {
            waitedWithoutProgressMs = 0;
          } else {
            waitedWithoutProgressMs += performance.now() - startedAt;
          }
          controller.enqueue(chunk.value);
        } catch (error) {
          settled = true;
          if (error instanceof ModelStreamIdleTimeoutError) {
            if (
              parseModelRequestTransport(response.headers.get(MODEL_TRANSPORT_HEADER))?.kind ===
              "websocket"
            )
              markModelSocketFailure(error);
            // Close the wedged upstream connection; the provider cannot resume
            // this response, and recovery issues a fresh request.
            void reader.cancel(error).catch(() => undefined);
          }
          controller.error(error);
        } finally {
          if (timer) clearTimeout(timer);
        }
      },
      async cancel(reason) {
        settled = true;
        await reader.cancel(reason).catch(() => undefined);
      },
    },
    // No read-ahead: pull runs only when the consumer asks for bytes, so a
    // slow consumer never manufactures provider silence.
    { highWaterMark: 0 },
  );
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  const wrapped = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  if (response.url) {
    Object.defineProperty(wrapped, "url", { value: response.url });
  }
  return wrapped;
}

function positiveMs(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Bound provider silence on a generic model response body. Applies only to
 * model-call requests; other requests and bodiless responses pass through.
 */
export function streamIdleTimeoutModelFetch(
  provider: string,
  policy: { idleTimeoutMs?: number | undefined; progressTimeoutMs?: number | undefined },
  inner: typeof fetch,
): typeof fetch {
  const idleTimeoutMs = positiveMs(policy.idleTimeoutMs);
  if (idleTimeoutMs === null) {
    return inner;
  }
  const resolved: ModelStreamIdlePolicy = {
    idleTimeoutMs,
    // The progress bound is never shorter than the byte bound.
    progressTimeoutMs: Math.max(idleTimeoutMs, positiveMs(policy.progressTimeoutMs) ?? Infinity),
  };
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const response = await inner(input, init);
    if (!response.body || !isModelCallFetch(input)) {
      return response;
    }
    return withBodyIdleTimeout(response, provider, resolved);
  }) as typeof fetch;
}
