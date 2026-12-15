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
 * when a model writes one as plain text), cut short, without its closing
 * delimiter (`cite` and separators, then a line break), or still streaming at
 * the end of the text. A handle never holds a space or line break, so one that
 * has not closed is over where one follows. Ordinary words such as "cite" and
 * "excited" stay.
 *
 * Model history keeps the handles exactly as the provider wrote them: an
 * earlier model request must keep its bytes, and a Responses connection only
 * continues a response whose output comes back unchanged. Everything else is
 * Opengeni's own record of the message, so the handles leave it where it is
 * written, together with the search's link tracking (`provider-answer-text`).
 * Surfaces that show an answer still remove them with
 * {@link withoutProviderCitationHandles}, for events stored before that.
 * It is its own module so code that only cleans links does not load it.
 */

/**
 * A complete handle. Its references hold no space or line break, so a closing
 * delimiter after one belongs to no handle: it is stray, and the text up to
 * it stays.
 */
const PROVIDER_CITATION_HANDLE =
  /\s*\u{E200}(?:file)?cite(?:\u{E202}[^\s\u{E200}-\u{E202}]*)*\u{E201}/gu;
/**
 * A handle that never closed: `cite` and its references up to the space or
 * line break that ends it, which stays.
 */
const UNCLOSED_PROVIDER_CITATION_HANDLE =
  /[ \t]*\u{E200}(?:file)?cite(?:\u{E202}[^\s\u{E200}-\u{E202}]*)*(?![^\s\u{E200}-\u{E202}])/gu;
/** A handle whose end has not streamed in yet, or never will. */
const UNFINISHED_PROVIDER_CITATION_HANDLE = /\s*\u{E200}[^\u{E201}\s]*$/u;
const PROVIDER_CITATION_DELIMITER = /[\u{E200}-\u{E202}]/gu;
/** `cite` or `filecite` glued to one or more references, which no prose writes. */
const BARE_PROVIDER_CITATION_HANDLE = /[ \t]*(?:file)?cite(?:turn\d+[a-z_]+\d+)+/gu;
// Only this suffix can still become a bare handle. Even a complete reference
// can grow more digits or another `turn…` in the next fragment.
const BARE_TAIL =
  /(?:f|fi|fil|file|filec|fileci|filecit|c|ci|cit|(?:file)?cite(?:turn\d+[a-z_]+\d+)*(?:t|tu|tur|turn(?:\d+[a-z_]*)?)?)$/u;

/** Whether the text may hold a citation handle; a cheap check before rewriting. */
function mayHoldHandle(text: string): boolean {
  return /[\u{E200}-\u{E202}]|cite(?:turn\d)/u.test(text);
}

/**
 * The text without web-search citation handles: complete ones with the space
 * before them, plain-text ones, ones that never closed, one still streaming at
 * the end, and stray delimiters from one cut short. Text without any comes
 * back unchanged.
 */
export function withoutProviderCitationHandles(text: string): string {
  if (!mayHoldHandle(text)) return text;
  const stream = new ProviderCitationHandleStream();
  return stream.push(text) + stream.finish();
}

/**
 * Strip delimited handles before considering the resulting plain text. A
 * stray delimiter can itself split a bare handle.
 */
function removeDelimited(text: string, atEnd: boolean): string {
  if (!text.includes("\uE200")) return text.replace(PROVIDER_CITATION_DELIMITER, "");
  const complete = text.replace(PROVIDER_CITATION_HANDLE, "");
  return (atEnd ? complete.replace(UNFINISHED_PROVIDER_CITATION_HANDLE, "") : complete)
    .replace(UNCLOSED_PROVIDER_CITATION_HANDLE, "")
    .replace(PROVIDER_CITATION_DELIMITER, "");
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
 * shows what follows: an opened handle that has not closed yet and no space or
 * line break has ended, and the spaces or line breaks right before the end,
 * which belong to a handle that may come next. Everything else is released at
 * once. After stripping delimiters, keep only the possible plain-text marker
 * and its leading horizontal space. The completed event supplies the final
 * suffix to append-only clients; standalone users finish the stream directly.
 */
export class ProviderCitationHandleStream {
  #held = "";
  #bare = "";

  /** The part of the text so far that can be shown now, cleaned. */
  push(fragment: string): string {
    const text = this.#held + fragment;
    if (
      !this.#held &&
      !this.#bare &&
      !mayHoldHandle(text) &&
      !/\s$/u.test(text) &&
      !BARE_TAIL.test(text)
    )
      return fragment;
    const split = heldFrom(text);
    this.#held = text.slice(split);
    const plain = this.#bare + removeDelimited(text.slice(0, split), false);
    let start = BARE_TAIL.exec(plain)?.index ?? plain.length;
    while (start > 0 && /[ \t]/u.test(plain[start - 1]!)) start--;
    this.#bare = plain.slice(start);
    return plain.slice(0, start).replace(BARE_PROVIDER_CITATION_HANDLE, "");
  }

  /** Flush prose such as a final “cite”, but not a completed or open handle. */
  finish(): string {
    const rest = this.#bare + removeDelimited(this.#held, true);
    this.#held = this.#bare = "";
    return rest.replace(BARE_PROVIDER_CITATION_HANDLE, "");
  }
}

/**
 * Where the part of the text that must wait for the next fragment starts: an
 * opened handle that has neither closed nor been ended by a space or line
 * break, and the spaces or line breaks before it or at the end.
 */
function heldFrom(text: string): number {
  const open = text.lastIndexOf("\u{E200}");
  let start =
    open > text.lastIndexOf("\u{E201}") &&
    text.length - open <= MAX_HELD_HANDLE_CHARS &&
    !/\s/u.test(text.slice(open))
      ? open
      : text.length;
  while (start > 0 && /\s/u.test(text[start - 1]!)) start -= 1;
  return start;
}
