import {
  OPENAI_CHAT_COMPLETIONS_RAW_MODEL_EVENT_SOURCE,
  OPENAI_RESPONSES_RAW_MODEL_EVENT_SOURCE,
} from "@openai/agents";

/**
 * Stream events that only report a response's lifecycle, before or without
 * any output: the `response_started` marker, and the provider's own opening
 * events forwarded as raw `model` events (Responses `response.created`,
 * `response.in_progress` and `response.queued`; a Chat Completions chunk that
 * carries no content, tool call, reasoning, finish reason or usage, such as
 * the opening `{"role": "assistant", "content": ""}` chunk).
 *
 * A response that has sent only these has produced nothing: a provider that
 * then ends it with a terminal failure refused the request before running
 * it. Every other event counts as output, including events this module does
 * not know, so an unknown event can only keep a request on its route.
 */
export function isLifecycleStreamEvent(event: { type: string }): boolean {
  if (event.type === "response_started") return true;
  if (event.type !== "model") return false;
  const { event: raw, providerData } = event as {
    event?: unknown;
    providerData?: { rawModelEventSource?: unknown } | null;
  };
  if (!raw || typeof raw !== "object") return false;
  const source = providerData?.rawModelEventSource;
  if (source === OPENAI_RESPONSES_RAW_MODEL_EVENT_SOURCE) {
    return RESPONSES_LIFECYCLE_EVENT_TYPES.has((raw as { type?: unknown }).type);
  }
  if (source === OPENAI_CHAT_COMPLETIONS_RAW_MODEL_EVENT_SOURCE) {
    return isLifecycleChatChunk(raw as Record<string, unknown>);
  }
  return false;
}

const RESPONSES_LIFECYCLE_EVENT_TYPES: ReadonlySet<unknown> = new Set([
  "response.created",
  "response.in_progress",
  "response.queued",
]);

/**
 * A Chat Completions chunk is output when it reports usage, or when a choice
 * has a finish reason or any delta field other than `role` with a value
 * (content, refusal, tool calls, reasoning, a provider's own fields). Other
 * chunk fields (id, model, prompt filter results) describe the response, not
 * its output.
 */
function isLifecycleChatChunk(chunk: Record<string, unknown>): boolean {
  if (chunk.usage !== undefined && chunk.usage !== null) return false;
  const choices = chunk.choices;
  if (choices === undefined || choices === null) return true;
  if (!Array.isArray(choices)) return false;
  for (const choice of choices) {
    if (!choice || typeof choice !== "object") return false;
    const { finish_reason: finishReason, delta } = choice as {
      finish_reason?: unknown;
      delta?: unknown;
    };
    if (finishReason !== undefined && finishReason !== null) return false;
    if (delta === undefined || delta === null) continue;
    if (typeof delta !== "object") return false;
    for (const [key, value] of Object.entries(delta)) {
      if (key === "role" || value === undefined || value === null || value === "") continue;
      if (Array.isArray(value) && value.length === 0) continue;
      return false;
    }
  }
  return true;
}
