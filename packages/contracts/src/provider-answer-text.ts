/**
 * An answer's text without what a hosted web search left in it for its own
 * app: private-use citation handles (`provider-citation-handles`) and the
 * tracking on the links it found (`citation-urls`). Neither means anything to
 * a reader.
 *
 * Session events are Opengeni's own record of an answer, so they carry it
 * without either: a completed message's text and a completed turn's output
 * and reply lose them where events are written
 * ({@link withoutProviderAnswerMarkupInEventPayload}), and streamed message
 * text loses them in the turn's stream ({@link ProviderAnswerMarkupDeltaFilter}).
 * Model history keeps the provider's exact bytes: an earlier model request
 * must keep its bytes, and a Responses connection only continues a response
 * whose output comes back unchanged.
 */

import { ProviderTrackingStream, withoutProviderTrackingInText } from "./citation-urls";
import {
  ProviderCitationHandleStream,
  withoutProviderCitationHandles,
} from "./provider-citation-handles";

/** The text without citation handles and without hosted-search link tracking. */
export function withoutProviderAnswerMarkup(text: string): string {
  return withoutProviderTrackingInText(withoutProviderCitationHandles(text));
}

/** The model-written text fields of the session events that carry an answer. */
const EVENT_TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "agent.message.completed": ["text"],
  "turn.completed": ["output", "reply"],
};

/**
 * A session event's payload with its model-written text cleaned by
 * {@link withoutProviderAnswerMarkup}: a completed message's `text`, a
 * completed turn's `output` and `reply`. Every other event type and field,
 * and a payload with nothing to remove, comes back as the same object.
 */
export function withoutProviderAnswerMarkupInEventPayload<T>(type: string, payload: T): T {
  const fields = EVENT_TEXT_FIELDS[type];
  if (!fields || payload === null || typeof payload !== "object" || Array.isArray(payload))
    return payload;
  const source = payload as Record<string, unknown>;
  let cleaned: Record<string, unknown> | null = null;
  for (const field of fields) {
    const value = source[field];
    if (typeof value !== "string") continue;
    const text = withoutProviderAnswerMarkup(value);
    if (text === value) continue;
    cleaned ??= { ...source };
    cleaned[field] = text;
  }
  return (cleaned ?? payload) as T;
}

/**
 * {@link withoutProviderAnswerMarkup} for one message's text as it streams in
 * fragments. Joined, the released fragments are the cleaned text.
 */
export class ProviderAnswerMarkupStream {
  readonly #handles = new ProviderCitationHandleStream();
  readonly #tracking = new ProviderTrackingStream();

  /** The part of the text so far that can be shown now, cleaned. */
  push(fragment: string): string {
    return this.#tracking.push(this.#handles.push(fragment));
  }
}

type TextEvent = { type: string; payload?: unknown };

/**
 * Cleans a stream's `agent.message.delta` events, one
 * {@link ProviderAnswerMarkupStream} per message. A delta whose text is
 * entirely held back is dropped; one with nothing to remove is kept as the
 * same object. A message's `agent.message.completed` ends its stream. Other
 * events pass through unchanged and in order.
 */
export class ProviderAnswerMarkupDeltaFilter {
  readonly #streams = new Map<string, ProviderAnswerMarkupStream>();

  filter<T extends TextEvent>(events: readonly T[]): T[] {
    const out: T[] = [];
    for (const event of events) {
      if (event.type === "agent.message.completed") {
        this.#streams.delete(messageKey(event.payload));
      } else if (event.type === "agent.message.delta") {
        const payload = event.payload as { text?: unknown } | null | undefined;
        if (typeof payload?.text === "string") {
          const key = messageKey(payload);
          let stream = this.#streams.get(key);
          if (!stream) this.#streams.set(key, (stream = new ProviderAnswerMarkupStream()));
          const text = stream.push(payload.text);
          if (text !== payload.text) {
            if (!text) continue;
            out.push({ ...event, payload: { ...payload, text } } as T);
            continue;
          }
        }
      }
      out.push(event);
    }
    return out;
  }
}

function messageKey(payload: unknown): string {
  const id =
    payload && typeof payload === "object" ? (payload as { messageId?: unknown }).messageId : null;
  return typeof id === "string" ? id : "";
}
