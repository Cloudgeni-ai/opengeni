/**
 * What counts as model progress on an SSE model response stream.
 *
 * Events alone do not prove that a generation is advancing: a provider can keep
 * a stream alive with SSE comments, `ping`/`keepalive` events, repeated
 * `response.in_progress` status frames, or structural and unknown events that
 * carry no model output while the generation behind it is wedged. Progress is
 * therefore an allowlist of events that carry model output: a content delta, a
 * finished output item, a partial image, or the end of the response. Every
 * transport that bounds a stalled stream by model progress uses this one
 * classifier, so they agree on what progress is.
 */

// Content deltas in every wire format: Responses (`response.output_text.delta`,
// `response.reasoning_summary_text.delta`, `response.function_call_arguments.delta`,
// `response.custom_tool_call_input.delta`, ...) and Anthropic
// (`content_block_delta`, `message_delta`).
const CONTENT_DELTA_EVENT_TYPE = /(?:^|[._])delta$/i;
const PARTIAL_IMAGE_EVENT_TYPE = /\.partial_image$/i;
const MODEL_OUTPUT_EVENT_TYPES: ReadonlySet<string> = new Set([
  // A finished output item: also the only event of an item without deltas,
  // such as a hosted tool call.
  "response.output_item.done",
  "content_block_stop",
  // The end of the response, in success or failure.
  "response.completed",
  "response.done",
  "response.incomplete",
  "response.failed",
  "response.error",
  "error",
  "message_stop",
]);
const MAX_PENDING_LINE_CHARS = 64 * 1024;
const MAX_EVENT_TYPE_CHARS = 128;

/** Does an event of this type carry model output, and so prove progress? */
export function isModelOutputStreamEventType(type: string): boolean {
  return (
    CONTENT_DELTA_EVENT_TYPE.test(type) ||
    PARTIAL_IMAGE_EVENT_TYPE.test(type) ||
    MODEL_OUTPUT_EVENT_TYPES.has(type)
  );
}

/**
 * What a stream has sent, for the record of a stalled stream: how many events,
 * how many of them were model progress, and the type of the latest one, so a
 * timeout says which events kept the stream alive.
 */
export type SseStreamEvidence = {
  events: number;
  progressEvents: number;
  /** The latest event's type (JSON `type`, else SSE `event:` name); absent when untyped. */
  lastEventType?: string;
};

/** The same evidence with the time since the latest progress, as a timeout records it. */
export type StreamTimeoutEvidence = SseStreamEvidence & {
  /** Milliseconds since the latest model-progress event (or since the stream began). */
  msSinceProgress: number;
};

/** Timeout evidence from a scanner, or null when the stream was not scanned. */
export function streamTimeoutEvidence(
  scanner: SseProgressScanner | null,
  lastProgressAt: number,
  now: number,
): StreamTimeoutEvidence | null {
  if (!scanner) return null;
  return { ...scanner.evidence(), msSinceProgress: Math.max(0, Math.round(now - lastProgressAt)) };
}

/**
 * Incremental SSE classifier: does this chunk complete at least one
 * model-progress event? Like an SSE client, it judges each event when the blank
 * line ends it, with all its fields in any order. Comments and events without
 * data are not progress. An event's type is the top-level `type` of its JSON
 * data (in any property order), else its `event:` name. A typed event is
 * progress only when that type carries model output
 * ({@link isModelOutputStreamEventType}); status, keepalive, structural and
 * unknown types are not. Untyped data (e.g. chat completion chunks, which have
 * no top-level `type`) is progress.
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
  private events = 0;
  private progressEvents = 0;
  private lastEventType: string | undefined;

  /** What the stream has sent so far. */
  evidence(): SseStreamEvidence {
    return {
      events: this.events,
      progressEvents: this.progressEvents,
      ...(this.lastEventType !== undefined ? { lastEventType: this.lastEventType } : {}),
    };
  }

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
      // and count it as progress now when it is model output or not yet typed
      // (a large output item streaming in is progress).
      if (this.pending.startsWith("data:")) {
        this.appendData(fieldValue(this.pending.slice(5)));
        this.pending = "data:";
        const type = leadingType(this.dataHead.trimStart()) ?? (this.eventName || undefined);
        if (type === undefined || isModelOutputStreamEventType(type)) progress = true;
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
    this.events += 1;
    const type =
      !truncated && data === "[DONE]"
        ? "[DONE]"
        : (leadingType(data) ?? (truncated ? trailingType(dataTail) : topLevelType(data))) ||
          eventName ||
          undefined;
    this.lastEventType = type?.slice(0, MAX_EVENT_TYPE_CHARS);
    const progress = type === undefined || type === "[DONE]" || isModelOutputStreamEventType(type);
    if (progress) this.progressEvents += 1;
    return progress;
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
