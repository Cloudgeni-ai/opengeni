import type { StreamEvent } from "@openai/agents";
import { APIError } from "openai";
import { AnthropicRequestError } from "./anthropic-request-error";
import { modelProviderHttpStatus } from "./model-provider-failure";
import { ResponsesStreamingTerminalError } from "./responses-terminal-error";

/**
 * Errors a model provider's own response stream raised after it had started
 * answering and before its terminal response: the provider failed
 * mid-response (for example an OpenAI-compatible endpoint that answers HTTP
 * 200 and then sends an SSE `error` chunk). Evidence only: it changes no
 * retry or classification by itself.
 */
const providerStreamFailures = new WeakSet<object>();

/**
 * Whether `error` (or an error it wraps) is the provider's own error: the
 * OpenAI SDK's error for a response or an in-stream `error` frame, Claude's
 * `event: error`, or a Responses terminal failure event. Our own adapters'
 * protocol and parsing errors are none of these.
 */
function providerOriginError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === "object"; depth += 1) {
    if (
      current instanceof APIError ||
      current instanceof AnthropicRequestError ||
      current instanceof ResponsesStreamingTerminalError
    )
      return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Pass a provider model's stream through unchanged, marking the error its own
 * iterator rejects with once it has sent an event other than the
 * `response_started` marker (which some transports synthesize before any
 * network I/O) and before `response_done`, when the error is the provider's
 * own (see providerOriginError) and carries no HTTP error status. A status
 * means a fresh request inside the same logical stream failed (for example a
 * Claude `pause_turn` continuation), not the stream that was answering. Our
 * handling of the events it yields runs in the consumer and never reaches
 * this catch; an error our model adapter raises, and an aborted request
 * (Stop, Pause, preemption, shutdown), are never marked.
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
    if (
      answering &&
      !finished &&
      !signal?.aborted &&
      error !== null &&
      typeof error === "object" &&
      providerOriginError(error) &&
      (modelProviderHttpStatus(error) ?? 200) < 400
    )
      providerStreamFailures.add(error);
    throw error;
  }
}

/** The provider stream's own mid-response failure that `error` is or wraps, if any. */
export function providerStreamFailureOf(error: unknown): object | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === "object"; depth += 1) {
    if (providerStreamFailures.has(current)) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Whether `error`, or an error it wraps, is a provider stream's own mid-response failure. */
export function isProviderStreamFailure(error: unknown): boolean {
  return providerStreamFailureOf(error) !== undefined;
}
