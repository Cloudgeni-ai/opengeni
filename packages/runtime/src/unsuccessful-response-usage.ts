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
const STREAMED_TEXT_MAX_CHARS = 1_000_000;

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
 * call `end` when the stream ends for any reason.
 *
 * - A `failed` or `incomplete` terminal reports the usage it carries.
 * - A stream whose response the provider created that ends without a
 *   terminal (the caller's cancellation, a lost connection, an `error` event,
 *   a failure of the consumer) reports an interruption, unless a Steer
 *   preempted it. One that ends before the provider created its response
 *   (a rejected or rate-limited request) is not billed and reports nothing.
 */
export function responsesStreamUsageObserver(preempted: () => boolean): {
  observe: (event: { type?: unknown; response?: unknown; delta?: unknown }) => Promise<void> | void;
  end: () => Promise<void> | void;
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
    end() {
      if (!report || terminal || ended || !responseId) return;
      ended = true;
      if (preempted()) return;
      return report({ status: "interrupted", responseId, streamedText });
    },
  };
}
