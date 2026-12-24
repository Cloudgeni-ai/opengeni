import { chatReasoning, primaryChatChoice } from "./chat-reasoning";
import {
  unsuccessfulModelResponseReporter,
  type UnsuccessfulModelResponse,
} from "./model-request-capture";

type Reporter = (response: UnsuccessfulModelResponse) => Promise<void>;

/** Terminal events that end a Responses request with the provider's final usage. */
const USAGE_TERMINALS = new Set([
  "response.completed",
  "response.done",
  "response.failed",
  "response.incomplete",
]);

/** Bound on the streamed output kept for an interrupted call's estimate. */
export const STREAMED_TEXT_MAX_CHARS = 1_000_000;

function unsuccessfulTerminal(
  type: unknown,
  response: unknown,
): Extract<UnsuccessfulModelResponse, { status: "failed" | "incomplete" }> | null {
  const value = response as { status?: unknown; usage?: unknown } | null | undefined;
  if (!value || typeof value !== "object" || !value.usage) return null;
  const status =
    type === "response.failed" || value.status === "failed"
      ? "failed"
      : type === "response.incomplete" || value.status === "incomplete"
        ? "incomplete"
        : null;
  return status ? { status, response } : null;
}

/**
 * The failed or incomplete response a subscription transport ended the stream
 * with. It throws that terminal event instead of yielding it, and carries the
 * response's id, status and usage on the error as `terminalResponse`.
 */
function raisedTerminal(error: unknown) {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
    const { terminalResponse, cause } = current as { terminalResponse?: unknown; cause?: unknown };
    if (terminalResponse) return unsuccessfulTerminal(undefined, terminalResponse);
    current = cause;
  }
  return null;
}

/**
 * Report a non-streamed Responses result that ended failed or incomplete with
 * usage. The SDK rejects such a result right after it is returned.
 */
export async function reportUnsuccessfulResponse(response: unknown): Promise<void> {
  const unsuccessful = unsuccessfulTerminal(undefined, response);
  if (unsuccessful) await unsuccessfulModelResponseReporter()?.(unsuccessful);
}

/**
 * Watch one accepted Responses stream for usage the provider bills but the
 * turn would never see. Create it where the request is sent (in its async
 * context); `observe` every wire event before it is classified or yielded and
 * call `end` when the stream ends for any reason, with the error it threw.
 *
 * - A `failed` or `incomplete` terminal reports the usage it carries, whether
 *   the transport yields the event or throws it (see raisedTerminal).
 * - A stream whose response the provider created that ends without a
 *   terminal (the caller's cancellation, a lost connection, an `error` event,
 *   a failure of the consumer) reports an interruption, unless a Steer
 *   preempted it. One that ends before the provider created its response
 *   (a rejected or rate-limited request) is not billed and reports nothing.
 */
export function responsesStreamUsageObserver(preempted: () => boolean): {
  observe: (event: { type?: unknown; response?: unknown; delta?: unknown }) => Promise<void> | void;
  end: (error?: unknown) => Promise<void> | void;
} {
  const report: Reporter | undefined = unsuccessfulModelResponseReporter();
  let terminal = false;
  let ended = false;
  let responseId: string | undefined;
  let streamedText = "";
  return {
    observe(event) {
      if (!report || terminal) return;
      const type = event.type;
      if (typeof type !== "string") return;
      if (!responseId) {
        const id = (event.response as { id?: unknown } | null | undefined)?.id;
        if (typeof id === "string" && id) responseId = id;
      }
      if (type.endsWith(".delta") && typeof event.delta === "string") {
        if (streamedText.length < STREAMED_TEXT_MAX_CHARS) streamedText += event.delta;
        return;
      }
      if (!USAGE_TERMINALS.has(type)) return;
      terminal = true;
      const unsuccessful = unsuccessfulTerminal(type, event.response);
      if (unsuccessful) return report(unsuccessful);
    },
    end(error) {
      if (!report || terminal || ended) return;
      ended = true;
      const raised = raisedTerminal(error);
      if (raised) return report(raised);
      if (!responseId) return;
      if (preempted()) return;
      return report({ status: "interrupted", responseId, streamedText });
    },
  };
}

/** The SDK's stand-in for a chunk without an id; it identifies no response. */
const SDK_PLACEHOLDER_RESPONSE_ID = "FAKE_ID";

function chatResponseId(value: unknown): string | undefined {
  const id = (value as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" && id && id !== SDK_PLACEHOLDER_RESPONSE_ID ? id : undefined;
}

function hasChatUsage(usage: unknown): boolean {
  const prompt = (usage as { prompt_tokens?: unknown } | null | undefined)?.prompt_tokens;
  return typeof prompt === "number" && prompt > 0;
}

function chatDeltaText(chunk: unknown): string {
  const delta = primaryChatChoice(chunk)?.delta as
    | { content?: unknown; tool_calls?: unknown }
    | null
    | undefined;
  let text = typeof delta?.content === "string" ? delta.content : "";
  text += chatReasoning(delta)?.text ?? "";
  for (const call of Array.isArray(delta?.tool_calls) ? delta.tool_calls : []) {
    const input = (call as { function?: { arguments?: unknown } } | null)?.function?.arguments;
    if (typeof input === "string") text += input;
  }
  return text;
}

/** Report a non-streamed Chat completion with usage that the run cannot use. */
export async function reportFailedChatCompletion(
  completion: unknown,
  response: (id: string, usage: unknown) => unknown,
): Promise<void> {
  const id = chatResponseId(completion);
  const usage = (completion as { usage?: unknown } | null | undefined)?.usage;
  if (!id || !hasChatUsage(usage)) return;
  await unsuccessfulModelResponseReporter()?.({ status: "failed", response: response(id, usage) });
}

/**
 * The same watch for one Chat Completions stream: `observe` every chunk, call
 * `complete` when its finished response is released and `end` when the stream
 * ends for any reason. Chat reports usage near the end of the stream (some
 * providers with every chunk), so an interrupted one may carry it or not.
 * `response` gives a reported usage the shape a finished response has.
 */
export function chatStreamUsageObserver(input: {
  preempted: () => boolean;
  response: (id: string, usage: unknown) => unknown;
}): {
  observe: (chunk: unknown) => void;
  complete: () => void;
  end: (outcome: { ambiguous: boolean }) => Promise<void> | void;
} {
  const report: Reporter | undefined = unsuccessfulModelResponseReporter();
  let ended = false;
  let responseId: string | undefined;
  let usage: unknown;
  let streamedText = "";
  return {
    observe(chunk) {
      if (!report || ended) return;
      responseId ??= chatResponseId(chunk);
      if (streamedText.length < STREAMED_TEXT_MAX_CHARS) streamedText += chatDeltaText(chunk);
      const reported = (chunk as { usage?: unknown } | null | undefined)?.usage;
      if (hasChatUsage(reported)) {
        usage = reported;
        streamedText = "";
      }
    },
    complete() {
      ended = true;
    },
    end({ ambiguous }) {
      if (!report || ended || !responseId) return;
      ended = true;
      if (input.preempted()) return;
      const response = usage ? input.response(responseId, usage) : undefined;
      if (ambiguous && response) return report({ status: "failed", response });
      return report({
        status: "interrupted",
        responseId,
        streamedText,
        ...(response ? { response } : {}),
      });
    },
  };
}
