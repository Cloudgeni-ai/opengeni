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
  // The event being read; a blank line ends it.
  private eventName = "";
  private data: string[] = [];
  private dataChars = 0;
  private hasData = false;
  private oversized = false;

  push(chunk: Uint8Array): boolean {
    let text = this.decoder.decode(chunk, { stream: true });
    // A "\r\n" split across chunks is one line ending, not an extra blank line
    // that would end the event early.
    if (this.afterCarriageReturn && text.startsWith("\n")) text = text.slice(1);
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
      // A very long single data line (large output item) is itself progress.
      if (this.pending.startsWith("data:")) {
        this.hasData = true;
        this.oversized = true;
        if (!isKeepaliveStreamEventType(this.eventName)) progress = true;
        this.pending = "data:";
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
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (name === "event") {
      this.eventName = value.trim();
    } else if (name === "data") {
      this.hasData = true;
      if (this.oversized) return;
      this.dataChars += value.length;
      if (this.dataChars > MAX_PENDING_LINE_CHARS) {
        this.oversized = true;
        this.data = [];
      } else {
        this.data.push(value);
      }
    }
  }

  /** End the current event: was it model progress? */
  private dispatch(): boolean {
    const { eventName, hasData, oversized } = this;
    const data = this.data.join("\n").trim();
    this.eventName = "";
    this.data = [];
    this.dataChars = 0;
    this.hasData = false;
    this.oversized = false;
    if (!hasData) return false;
    if (eventName && isKeepaliveStreamEventType(eventName)) return false;
    if (oversized) return true;
    if (data.length === 0) return false;
    if (data === "[DONE]") return true;
    const type = /^\{\s*"type"\s*:\s*"([^"\\]{1,128})"/.exec(data)?.[1] ?? topLevelType(data);
    return type === undefined || !isKeepaliveStreamEventType(type);
  }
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
