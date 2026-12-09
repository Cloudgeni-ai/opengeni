/**
 * Web-search citation handles a model leaves in its answer text.
 *
 * OpenAI models that search the web through a Codex or ChatGPT subscription
 * write citations as private-use handles: U+E200, `cite` or `filecite`, one
 * or more U+E202-separated references such as `turn0search3` or
 * `turn2view0`, then U+E201. ChatGPT resolves them against search metadata
 * its own app receives; the responses Opengeni gets carry no table that maps
 * a reference to a page (no URL annotations, and the search calls hold no
 * reference ids), so a handle names nothing a reader can open. Shown as
 * written, the delimiters render as boxes or vanish and the reader sees
 * `citeturn0search3` in the middle of a sentence.
 *
 * A handle also arrives without its delimiters (`citeturn0search3turn1view0`,
 * when a model writes one as plain text), cut short, or still streaming at the
 * end of the text. Ordinary words such as "cite" and "excited" stay.
 *
 * Model history keeps the handles exactly as the provider wrote them: an
 * earlier model request must keep its bytes, and a Responses connection only
 * continues a response whose output comes back unchanged. Everything else is
 * Opengeni's own record of the message, so the handles leave it where it is
 * written: a session event's model-written text
 * ({@link withoutProviderCitationHandlesInEventPayload}) and the text a stream
 * delivers in fragments ({@link ProviderCitationHandleDeltaFilter}). Surfaces
 * that show an answer still remove them with
 * {@link withoutProviderCitationHandles}, for events stored before that.
 * It is its own module so code that only cleans links does not load it.
 */

const PROVIDER_CITATION_HANDLE =
  /\s*\u{E200}(?:file)?cite(?:\u{E202}[^\u{E200}-\u{E202}]*)*\u{E201}/gu;
/** A handle whose end has not streamed in yet, or never will. */
const UNFINISHED_PROVIDER_CITATION_HANDLE = /\s*\u{E200}[^\u{E201}\s]*$/u;
const PROVIDER_CITATION_DELIMITER = /[\u{E200}-\u{E202}]/gu;
/** `cite` or `filecite` glued to one or more references, which no prose writes. */
const BARE_PROVIDER_CITATION_HANDLE = /[ \t]*(?:file)?cite(?:turn\d+[a-z_]+\d+)+/gu;

/** Whether the text may hold a citation handle; a cheap check before rewriting. */
function mayHoldHandle(text: string): boolean {
  return /[\u{E200}-\u{E202}]|cite(?:turn\d)/u.test(text);
}

/**
 * The text without web-search citation handles: complete ones with the space
 * before them, plain-text ones, one still streaming at the end, and stray
 * delimiters from one cut short. Text without any comes back unchanged.
 */
export function withoutProviderCitationHandles(text: string): string {
  if (!mayHoldHandle(text)) return text;
  return removeHandles(text, true);
}

/**
 * Complete handles, plain-text ones and stray delimiters removed, and with
 * `atEnd` one still being written at the end too.
 */
function removeHandles(text: string, atEnd: boolean): string {
  const complete = text.replace(PROVIDER_CITATION_HANDLE, "");
  return (atEnd ? complete.replace(UNFINISHED_PROVIDER_CITATION_HANDLE, "") : complete)
    .replace(PROVIDER_CITATION_DELIMITER, "")
    .replace(BARE_PROVIDER_CITATION_HANDLE, "");
}

/** The model-written text fields of the session events that carry an answer. */
const EVENT_TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "agent.message.completed": ["text"],
  "turn.completed": ["output", "reply"],
};

/**
 * A session event's payload without citation handles in its model-written
 * text: a completed message's `text`, a completed turn's `output` and
 * `reply`. Every other event type and field, and a payload with nothing to
 * remove, comes back as the same object.
 */
export function withoutProviderCitationHandlesInEventPayload<T>(type: string, payload: T): T {
  const fields = EVENT_TEXT_FIELDS[type];
  if (!fields || payload === null || typeof payload !== "object" || Array.isArray(payload))
    return payload;
  const source = payload as Record<string, unknown>;
  let cleaned: Record<string, unknown> | null = null;
  for (const field of fields) {
    const value = source[field];
    if (typeof value !== "string") continue;
    const text = withoutProviderCitationHandles(value);
    if (text === value) continue;
    cleaned ??= { ...source };
    cleaned[field] = text;
  }
  return (cleaned ?? payload) as T;
}

/**
 * A handle is a few dozen characters. An opening delimiter with no end after
 * this many is not a handle being written, and is not held back any longer.
 */
const MAX_HELD_HANDLE_CHARS = 512;

/**
 * Citation handles removed from one message's text as it streams in
 * fragments. A handle can be split across fragments, so the end of the text
 * that could still become part of one is held back until the next fragment
 * shows what follows: an opened handle that has not closed yet, and the spaces
 * or line breaks right before the end, which belong to a handle that may come
 * next. Everything else is released at once. Joined, the released fragments
 * are the message without its handles; whatever is still held when the
 * message completes is dropped, because the completed text replaces it.
 */
export class ProviderCitationHandleStream {
  #held = "";

  /** The part of the text so far that can be shown now, cleaned. */
  push(fragment: string): string {
    const text = this.#held + fragment;
    if (!this.#held && !mayHoldHandle(text) && !/\s$/u.test(text)) return fragment;
    const split = heldFrom(text);
    this.#held = text.slice(split);
    // What is released never ends in a handle still being written.
    return removeHandles(text.slice(0, split), false);
  }
}

/** Where the part of the text that must wait for the next fragment starts. */
function heldFrom(text: string): number {
  const open = text.lastIndexOf("\u{E200}");
  let start =
    open > text.lastIndexOf("\u{E201}") && text.length - open <= MAX_HELD_HANDLE_CHARS
      ? open
      : text.length;
  while (start > 0 && /\s/u.test(text[start - 1]!)) start -= 1;
  return start;
}

type TextEvent = { type: string; payload?: unknown };

/**
 * Removes citation handles from a stream's `agent.message.delta` events, one
 * {@link ProviderCitationHandleStream} per message. A delta whose text is
 * entirely held back is dropped; one with nothing to remove is kept as the
 * same object. A message's `agent.message.completed` ends its stream. Other
 * events pass through unchanged and in order.
 */
export class ProviderCitationHandleDeltaFilter {
  readonly #streams = new Map<string, ProviderCitationHandleStream>();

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
          if (!stream) this.#streams.set(key, (stream = new ProviderCitationHandleStream()));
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
