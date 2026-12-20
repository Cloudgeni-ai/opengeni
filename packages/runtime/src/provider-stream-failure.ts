import type { StreamEvent } from "@openai/agents";
import { APIConnectionError, APIError, APIUserAbortError } from "openai";
import { AnthropicRequestError } from "./anthropic-request-error";
import { ResponsesStreamingTerminalError } from "./responses-terminal-error";

/**
 * Errors a model provider's own response stream raised after it had started
 * answering and before its terminal response, each mapped to the provider's
 * own error it carries: the provider failed mid-response (for example an
 * OpenAI-compatible endpoint that answers HTTP 200 and then sends an SSE
 * `error` chunk). Evidence only: it changes no retry or classification by
 * itself.
 */
const providerStreamFailures = new WeakMap<object, object>();

/**
 * The provider's own in-stream error that `error` is or wraps: the OpenAI
 * SDK's error for an in-stream `error` frame (it has no HTTP status), Claude's
 * `event: error` (tagged `streamEvent` by our adapter), or a Responses
 * terminal failure event. An HTTP error response to a fresh request inside
 * the same logical stream (for example a Claude `pause_turn` continuation), a
 * connection failure, and our own adapters' protocol and parsing errors are
 * none of these.
 */
export function providerInStreamError(error: unknown): object | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === "object"; depth += 1) {
    if (current instanceof APIError)
      return current.status === undefined &&
        !(current instanceof APIConnectionError) &&
        !(current instanceof APIUserAbortError)
        ? current
        : undefined;
    if (current instanceof AnthropicRequestError) return current.streamEvent ? current : undefined;
    if (current instanceof ResponsesStreamingTerminalError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Pass a provider model's stream through unchanged, marking the error its own
 * iterator rejects with once it has sent an event other than the
 * `response_started` marker (which some transports synthesize before any
 * network I/O) and before `response_done`, when the error is the provider's
 * own in-stream error (see providerInStreamError). Our handling of the events
 * it yields runs in the consumer and never reaches this catch; an error our
 * model adapter raises, and an aborted request (Stop, Pause, preemption,
 * shutdown), are never marked.
 */
export async function* observeProviderStream(
  stream: AsyncIterable<StreamEvent>,
  signal: AbortSignal | undefined,
): AsyncIterable<StreamEvent> {
  let answering = false;
  let finished = false;
  try {
    for await (const event of stream) {
      if (event.type === "response_done") finished = true;
      else if (event.type !== "response_started") answering = true;
      yield event;
    }
  } catch (error) {
    if (answering && !finished && !signal?.aborted && error !== null && typeof error === "object") {
      const providerError = providerInStreamError(error);
      if (providerError) providerStreamFailures.set(error, providerError);
    }
    throw error;
  }
}

/**
 * For a provider stream's mid-response failure that `error` is or wraps, the
 * provider's own error it carries (whose code and type are the provider's,
 * not a wrapper's); otherwise undefined.
 */
export function providerStreamFailureOf(error: unknown): object | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === "object"; depth += 1) {
    const providerError = providerStreamFailures.get(current);
    if (providerError) return providerError;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Whether `error`, or an error it wraps, is a provider stream's own mid-response failure. */
export function isProviderStreamFailure(error: unknown): boolean {
  return providerStreamFailureOf(error) !== undefined;
}
