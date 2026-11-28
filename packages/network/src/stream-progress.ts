/**
 * What counts as model progress on an SSE model response stream.
 *
 * Bytes alone do not prove that a generation is advancing: a provider can keep
 * a connection alive with SSE comments, `ping`/`keepalive` events or repeated
 * `response.in_progress` status frames while the generation behind it is
 * wedged. Every transport that bounds a stalled stream by model progress uses
 * this one classifier, so they agree on which frames are only keepalive.
 */

const KEEPALIVE_EVENT_TYPE =
  /^(?:keepalive|keep_alive|keep-alive|ping|heartbeat|response\.in_progress|response\.queued)$/i;
const MAX_PENDING_LINE_CHARS = 64 * 1024;

/** Keepalive and status-only event types that carry no model progress. */
export function isKeepaliveStreamEventType(type: string): boolean {
  return KEEPALIVE_EVENT_TYPE.test(type);
}

/**
 * Incremental SSE classifier: does this chunk complete at least one
 * model-progress event? Like an SSE client, it judges each event when the blank
 * line ends it, with all its fields in any order. Comments, events without
 * data, and keepalive events are not progress. An event is keepalive when its
 * `event:` name or the top-level `type` of its JSON data (in any property
 * order) is a keepalive type. Unknown JSON shapes (e.g. chat completion chunks
 * without a top-level `type`) are progress.
 */
export class SseProgressScanner {
  private readonly decoder = new TextDecoder();
  private pending = "";
  /** The last chunk ended in "\r", so a leading "\n" finishes that line ending. */
  private afterCarriageReturn = false;
  // The event being read; a blank line ends it. Its data is kept bounded: the
  // first MAX_PENDING_LINE_CHARS characters and the last few, enough to read a
  // top-level `type` at either end of a large object.
  private eventName = "";
  private dataHead = "";
  private dataTail = "";
  private dataChars = 0;
  private hasData = false;
  private hasContent = false;

  push(chunk: Uint8Array): boolean {
    let text = this.decoder.decode(chunk, { stream: true });
    // A "\r\n" split across chunks is one line ending, not an extra blank line
    // that would end the event early.
    if (this.afterCarriageReturn && text.startsWith("\n")) {
      text = text.slice(1);
      this.afterCarriageReturn = false;
    }
    if (text.length > 0) this.afterCarriageReturn = text.endsWith("\r");
    // Linear in the chunk: split once and keep only the incomplete tail.
    const lines = (this.pending + text).split(/\r\n|\r|\n/);
    this.pending = lines.pop() ?? "";
    let progress = false;
    for (const line of lines) {
      if (line.length === 0) {
        if (this.dispatch()) progress = true;
      } else {
        this.field(line);
      }
    }
    if (this.pending.length > MAX_PENDING_LINE_CHARS) {
      // A very long data line still arriving: keep its bounded head and tail,
      // and count it as progress now unless it is already known to be a
      // keepalive (a large output item streaming in is progress).
      if (this.pending.startsWith("data:")) {
        this.appendData(fieldValue(this.pending.slice(5)));
        this.pending = "data:";
        const type = leadingType(this.dataHead.trimStart());
        if (
          !isKeepaliveStreamEventType(this.eventName) &&
          (type === undefined || !isKeepaliveStreamEventType(type))
        ) {
          progress = true;
        }
      } else {
        this.pending = "";
      }
    }
    return progress;
  }

  private field(line: string): void {
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const name = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : fieldValue(line.slice(colon + 1));
    if (name === "event") {
      this.eventName = value.trim();
    } else if (name === "data") {
      this.appendData(value);
    }
  }

  /** Add one data field (joined by "\n", as SSE does) within the memory bound. */
  private appendData(value: string): void {
    const piece = this.hasData ? `\n${value}` : value;
    this.hasData = true;
    if (!this.hasContent && value.trim().length > 0) this.hasContent = true;
    this.dataChars += piece.length;
    const room = MAX_PENDING_LINE_CHARS - this.dataHead.length;
    if (room > 0) this.dataHead += piece.slice(0, room);
    if (piece.length > room) {
      this.dataTail = (this.dataTail + piece.slice(-DATA_TAIL_CHARS)).slice(-DATA_TAIL_CHARS);
    }
  }

  /** End the current event: was it model progress? */
  private dispatch(): boolean {
    const { eventName, hasContent, dataTail } = this;
    const truncated = this.dataChars > this.dataHead.length;
    const data = this.dataHead.trim();
    this.eventName = "";
    this.dataHead = "";
    this.dataTail = "";
    this.dataChars = 0;
    this.hasData = false;
    this.hasContent = false;
    if (!hasContent) return false;
    if (eventName && isKeepaliveStreamEventType(eventName)) return false;
    if (!truncated && data === "[DONE]") return true;
    const type = leadingType(data) ?? (truncated ? trailingType(dataTail) : topLevelType(data));
    return type === undefined || !isKeepaliveStreamEventType(type);
  }
}

const DATA_TAIL_CHARS = 512;

/** An SSE field value: one leading space after the colon is not part of it. */
function fieldValue(raw: string): string {
  return raw.startsWith(" ") ? raw.slice(1) : raw;
}

/** The `type` of a JSON object whose first property is `type`. */
function leadingType(data: string): string | undefined {
  return /^\{\s*"type"\s*:\s*"([^"\\]{1,128})"/.exec(data)?.[1];
}

/** The `type` of a large JSON object whose last property is `type`. */
function trailingType(tail: string): string | undefined {
  return /"type"\s*:\s*"([^"\\]{1,128})"\s*\}\s*$/.exec(tail)?.[1];
}

/** The top-level `type` of a JSON object whose `type` is not its first property. */
function topLevelType(data: string): string | undefined {
  if (!data.startsWith("{")) return undefined;
  try {
    const value: unknown = JSON.parse(data);
    if (value === null || typeof value !== "object") return undefined;
    const type = (value as { type?: unknown }).type;
    return typeof type === "string" ? type : undefined;
  } catch {
    return undefined;
  }
}
