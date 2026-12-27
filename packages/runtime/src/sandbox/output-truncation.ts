import { truncateOutput as sdkTruncateOutput } from "@openai/agents-core/sandbox/internal";

/**
 * Linear-time `truncateOutput`, byte-identical to the SDK's
 * (`@openai/agents-core` dist/sandbox/shared/output).
 *
 * The SDK version builds a new `TextEncoder` and encodes every character of
 * the output inside a `for...of` loop, so a 10 MB `cat` spent seconds of worker
 * CPU on the path from the sandbox to the model. This keeps the exact same
 * result (same budgets, markers, line count, lone-surrogate and BOM handling
 * of the SDK's encode/decode round trip) with one pass for the byte length and
 * line count and scans bounded by the kept head and tail.
 *
 * `OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION=1` switches back to the SDK
 * implementation (rollback switch).
 */

const APPROX_BYTES_PER_TOKEN = 4;
const PRESERVED_LEADING_NOTICE = /^\[\.\.\.\d+ characters truncated from process output\.\.\.\]\n/u;

export type TruncatedOutput = { text: string; originalTokenCount?: number };

export function truncateOutput(output: string, maxOutputTokens?: number | null): TruncatedOutput {
  if (process.env.OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION === "1") {
    return sdkTruncateOutput(output, maxOutputTokens ?? undefined);
  }
  return fastTruncateOutput(output, maxOutputTokens);
}

export function fastTruncateOutput(
  output: string,
  maxOutputTokens?: number | null,
): TruncatedOutput {
  if (maxOutputTokens == null) {
    return { text: output };
  }
  const maxBytes = Math.max(0, maxOutputTokens) * APPROX_BYTES_PER_TOKEN;
  // Tool schemas only allow whole token counts; anything else (NaN) keeps the
  // SDK's exact behavior rather than this byte arithmetic.
  if (!Number.isFinite(maxBytes)) {
    return sdkTruncateOutput(output, maxOutputTokens);
  }
  // Cheap exits: UTF-8 is at most 3 bytes per UTF-16 code unit.
  if (output.length * 3 <= maxBytes) {
    return { text: output };
  }
  const outputBytes = utf8ByteLength(output);
  if (outputBytes <= maxBytes) {
    return { text: output };
  }
  return truncateMeasured(output, maxBytes, outputBytes, countLineBreaks(output) + 1);
}

/** Shorten an output of `outputBytes` (over `maxBytes`) and `totalLines`.
 *  `output` may leave out part of its middle, as long as the head and tail it
 *  keeps each hold more than `maxBytes` UTF-16 units: the scans below never
 *  reach past them. */
function truncateMeasured(
  output: string,
  maxBytes: number,
  outputBytes: number,
  totalLines: number,
): TruncatedOutput {
  const originalTokenCount = approximateTokenCountFromBytes(outputBytes);
  const fullMarker = formatTruncationMarker(originalTokenCount);
  let lineCountPrefix = `Total output lines: ${totalLines}\n\n`;
  let preservedNotice = PRESERVED_LEADING_NOTICE.exec(output)?.[0] ?? "";
  const bodyStart = preservedNotice.length;
  // The notice is ASCII, so its byte length is its length.
  if (preservedNotice.length > maxBytes) {
    preservedNotice = "";
  }
  const markerBytes = utf8ByteLength(fullMarker);
  if (lineCountPrefix.length + preservedNotice.length + markerBytes > maxBytes) {
    lineCountPrefix = "";
  }
  const prefixBytes = lineCountPrefix.length + preservedNotice.length;
  if (prefixBytes + markerBytes > maxBytes) {
    return {
      text: `${lineCountPrefix}${preservedNotice}${truncateUtf8(fullMarker, maxBytes - prefixBytes)}`,
      originalTokenCount,
    };
  }
  const bodyBudget = maxBytes - prefixBytes - markerBytes;
  // The body byte length is the output minus the (ASCII) notice, which was
  // matched on the original output even when it is dropped from the text.
  const truncatedBody = truncateWithByteBudget(
    output,
    bodyStart,
    outputBytes - bodyStart,
    bodyBudget,
  );
  const retainedBytes = preservedNotice.length + truncatedBody.retainedBytes;
  const marker = formatTruncationMarker(
    approximateTokenCountFromBytes(outputBytes - retainedBytes),
  );
  return {
    text: `${lineCountPrefix}${preservedNotice}${truncatedBody.prefix}${marker}${truncatedBody.suffix}`,
    originalTokenCount,
  };
}

/** Units kept beyond the shown size, for a leading truncation notice. */
const BOUNDED_OUTPUT_MARGIN_UNITS = 4_096;
/** The tail is cut back once it is this much longer than what must be kept, or
 *  as much again when more is kept, so a long output is not copied for each
 *  of its pieces. */
const BOUNDED_OUTPUT_TAIL_SLACK_UNITS = 64 * 1024;

/**
 * How many UTF-16 units a `BoundedOutput` must keep at each end so that
 * `truncateBoundedOutput(output, maxOutputTokens)` equals `truncateOutput` of
 * the whole output. `undefined` when only the whole output will do: nothing is
 * to be cut, or the SDK's own implementation is switched on.
 */
export function boundedOutputUnits(maxOutputTokens?: number | null): number | undefined {
  if (maxOutputTokens == null || process.env.OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION === "1") {
    return undefined;
  }
  const maxBytes = Math.max(0, maxOutputTokens) * APPROX_BYTES_PER_TOKEN;
  return Number.isFinite(maxBytes) ? Math.ceil(maxBytes) + BOUNDED_OUTPUT_MARGIN_UNITS : undefined;
}

/**
 * A command's output while it streams in: its first and last `keepUnits`
 * UTF-16 units and the exact size and line count of everything, so what it
 * costs to hold does not grow with what the command prints. An output that
 * fits is kept whole. Pieces must not split a surrogate pair (a `TextDecoder`
 * never does).
 */
export class BoundedOutput {
  private head = "";
  private tail = "";
  private leftOut = false;
  private units = 0;
  private bytes = 0;
  private lineBreaks = 0;
  private endsWithCarriageReturn = false;
  private onlyWhitespace = true;

  constructor(private readonly keepUnits: number) {}

  append(piece: string): void {
    if (!piece) return;
    this.bytes += utf8ByteLength(piece);
    // A CR LF split over two pieces is one line break.
    this.lineBreaks +=
      countLineBreaks(piece) -
      (this.endsWithCarriageReturn && piece.charCodeAt(0) === 0x0a ? 1 : 0);
    this.endsWithCarriageReturn = piece.charCodeAt(piece.length - 1) === 0x0d;
    this.onlyWhitespace &&= !/\S/.test(piece);
    this.units += piece.length;
    const toHead = Math.min(piece.length, this.keepUnits - this.head.length);
    if (toHead > 0) this.head += toHead === piece.length ? piece : piece.slice(0, toHead);
    if (toHead < piece.length) this.appendTail(toHead > 0 ? piece.slice(toHead) : piece);
  }

  private appendTail(piece: string): void {
    this.tail += piece;
    const slack = Math.max(this.keepUnits, BOUNDED_OUTPUT_TAIL_SLACK_UNITS);
    if (this.tail.length <= this.keepUnits + slack) return;
    this.tail = this.tail.slice(this.tail.length - this.keepUnits);
    this.leftOut = true;
  }

  /** The part of the output that is held: all of it, unless `omitted`. */
  get text(): string {
    return this.head + this.tail;
  }

  /** Some of the middle is no longer held. */
  get omitted(): boolean {
    return this.leftOut;
  }

  get length(): number {
    return this.units;
  }

  get byteLength(): number {
    return this.bytes;
  }

  get lineCount(): number {
    return this.units === 0 ? 0 : this.lineBreaks + 1;
  }

  get blank(): boolean {
    return this.onlyWhitespace;
  }

  clone(): BoundedOutput {
    return Object.assign(new BoundedOutput(this.keepUnits), this);
  }

  /** This output, a line feed, then `next`, which keeps the same amount. */
  joinedWith(next: BoundedOutput): BoundedOutput {
    const joined = this.clone();
    joined.append("\n");
    if (!next.leftOut) {
      // In one piece: the cut between head and tail may be inside a pair.
      joined.append(next.text);
      return joined;
    }
    joined.head += next.head.slice(0, Math.max(0, joined.keepUnits - joined.head.length));
    joined.tail = next.tail;
    joined.leftOut = true;
    joined.units += next.units;
    joined.bytes += next.bytes;
    joined.lineBreaks += next.lineBreaks;
    joined.endsWithCarriageReturn = next.endsWithCarriageReturn;
    joined.onlyWhitespace &&= next.onlyWhitespace;
    return joined;
  }
}

/** `truncateOutput` of the whole output, from what a `BoundedOutput` made with
 *  `boundedOutputUnits(maxOutputTokens)` holds of it. */
export function truncateBoundedOutput(
  output: BoundedOutput,
  maxOutputTokens?: number | null,
): TruncatedOutput {
  if (!output.omitted) return truncateOutput(output.text, maxOutputTokens);
  return truncateMeasured(
    output.text,
    Math.max(0, maxOutputTokens ?? 0) * APPROX_BYTES_PER_TOKEN,
    output.byteLength,
    output.lineCount,
  );
}

/** Head and tail of `output.slice(start)` within `maxBytes`, cut on code point
 *  boundaries exactly where the SDK cuts them. */
function truncateWithByteBudget(
  output: string,
  start: number,
  totalBytes: number,
  maxBytes: number,
): { prefix: string; suffix: string; retainedBytes: number } {
  const leftBudget = Math.floor(maxBytes / 2);
  const rightBudget = maxBytes - leftBudget;
  const tailStartTarget = Math.max(0, totalBytes - rightBudget);

  // Head: the longest run of whole code points within leftBudget.
  let prefixEnd = 0;
  let prefixIndex = start;
  while (prefixIndex < output.length) {
    const units = codePointUnits(output, prefixIndex);
    const bytes = codePointBytes(output, prefixIndex, units);
    if (prefixEnd + bytes > leftBudget) {
      break;
    }
    prefixEnd += bytes;
    prefixIndex += units;
  }

  // Tail: the first code point boundary at or after both the head end and
  // the tail target (the end of the body counts as a boundary).
  const suffixTarget = Math.max(prefixEnd, tailStartTarget);
  let suffixStart = totalBytes;
  let suffixIndex = output.length;
  while (suffixIndex > prefixIndex) {
    const units = previousCodePointUnits(output, suffixIndex, prefixIndex);
    const bytes = codePointBytes(output, suffixIndex - units, units);
    if (suffixStart - bytes < suffixTarget) {
      break;
    }
    suffixStart -= bytes;
    suffixIndex -= units;
  }

  return {
    prefix: decodedSlice(output, start, prefixIndex),
    suffix: decodedSlice(output, suffixIndex, output.length),
    retainedBytes: prefixEnd + totalBytes - suffixStart,
  };
}

/** `new TextDecoder().decode(new TextEncoder().encode(slice))`: lone
 *  surrogates become U+FFFD and one leading BOM is dropped. */
function decodedSlice(output: string, start: number, end: number): string {
  if (start >= end) {
    return "";
  }
  let slice = output.slice(start, end);
  slice = toWellFormed(slice);
  return slice.charCodeAt(0) === 0xfeff ? slice.slice(1) : slice;
}

function toWellFormed(value: string): string {
  const native = (value as { toWellFormed?: () => string }).toWellFormed;
  if (typeof native === "function") {
    return native.call(value);
  }
  return value.replace(
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
    "\ufffd",
  );
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** UTF-16 units of the code point starting at `index` (as `for...of` splits). */
function codePointUnits(value: string, index: number): number {
  return isHighSurrogate(value.charCodeAt(index)) &&
    index + 1 < value.length &&
    isLowSurrogate(value.charCodeAt(index + 1))
    ? 2
    : 1;
}

/** UTF-16 units of the code point ending at `end`, not reaching before `floor`.
 *  UTF-16 segmentation is unambiguous, so this matches the forward split. */
function previousCodePointUnits(value: string, end: number, floor: number): number {
  return end - 2 >= floor &&
    isLowSurrogate(value.charCodeAt(end - 1)) &&
    isHighSurrogate(value.charCodeAt(end - 2))
    ? 2
    : 1;
}

/** UTF-8 bytes of a code point; lone surrogates encode as U+FFFD (3 bytes). */
function codePointBytes(value: string, index: number, units: number): number {
  if (units === 2) {
    return 4;
  }
  const code = value.charCodeAt(index);
  return code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
}

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  const length = value.length;
  for (let index = 0; index < length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (
      isHighSurrogate(code) &&
      index + 1 < length &&
      isLowSurrogate(value.charCodeAt(index + 1))
    ) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** `output.split(/\r\n|\r|\n/).length - 1` without building the array. */
function countLineBreaks(output: string): number {
  let breaks = 0;
  const length = output.length;
  for (let index = 0; index < length; index += 1) {
    const code = output.charCodeAt(index);
    if (code === 0x0a) {
      breaks += 1;
    } else if (code === 0x0d) {
      breaks += 1;
      if (output.charCodeAt(index + 1) === 0x0a) {
        index += 1;
      }
    }
  }
  return breaks;
}

function truncateUtf8(output: string, maxBytes: number): string {
  let byteIndex = 0;
  let stringIndex = 0;
  while (stringIndex < output.length) {
    const units = codePointUnits(output, stringIndex);
    const bytes = codePointBytes(output, stringIndex, units);
    if (byteIndex + bytes > maxBytes) {
      break;
    }
    byteIndex += bytes;
    stringIndex += units;
  }
  return output.slice(0, stringIndex);
}

function formatTruncationMarker(tokens: number): string {
  return `...${tokens} tokens truncated...`;
}

function approximateTokenCountFromBytes(bytes: number): number {
  return bytes <= 0 ? 0 : Math.ceil(bytes / APPROX_BYTES_PER_TOKEN);
}
