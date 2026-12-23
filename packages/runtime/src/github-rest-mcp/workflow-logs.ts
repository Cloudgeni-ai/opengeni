import { LOG_SCAN_MAX_BYTES } from "./constants";

export function parseContentRange(
  value: string | null,
): { start: number; end: number; total: number | null } | null {
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/u.exec(value?.trim() ?? "");
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  if (total !== null && (!Number.isSafeInteger(total) || end >= total)) return null;
  return { start, end, total };
}

export function contentRangeTotal(value: string | null): number | null {
  const match = /^bytes \*\/(\d+)$/u.exec(value?.trim() ?? "");
  const total = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(total) ? total : null;
}

/** One ranged response (206) as a log window; a tail starts on a whole line. */
export async function readRangedLogWindow(
  body: ReadableStream<Uint8Array>,
  range: { start: number; end: number; total: number | null },
  options: { tail: boolean; maxBytes: number },
): Promise<{
  text: string;
  startByte: number;
  endByte: number;
  totalBytes: number | null;
  nextOffset: number | null;
}> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let kept = 0;
  const limit = Math.min(options.maxBytes, range.end - range.start + 1);
  try {
    while (kept < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const piece = value.subarray(0, limit - kept);
      chunks.push(piece);
      kept += piece.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  let bytes = new Uint8Array(kept);
  let position = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, position);
    position += chunk.byteLength;
  }
  let startByte = range.start;
  if (options.tail && startByte > 0) {
    const newline = bytes.indexOf(10);
    if (newline >= 0 && newline < bytes.byteLength - 1) {
      bytes = bytes.subarray(newline + 1);
      startByte += newline + 1;
    }
  }
  const endByte = startByte + bytes.byteLength;
  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(bytes),
    startByte,
    endByte,
    totalBytes: range.total,
    nextOffset: range.total === null || endByte < range.total ? endByte : null,
  };
}

/**
 * Keep one window of a streamed log: `maxBytes` from `offset`, or the last
 * `maxBytes` when no offset is given. Stops reading after LOG_SCAN_MAX_BYTES,
 * and keeps what it has when the stream fails part way.
 */
export async function readLogWindow(
  body: ReadableStream<Uint8Array>,
  options: { offset?: number | undefined; maxBytes: number; scanMaxBytes?: number },
): Promise<{
  text: string;
  startByte: number;
  endByte: number;
  /** Null when the log is longer than one read scans. */
  totalBytes: number | null;
  nextOffset: number | null;
}> {
  const scanMax = options.scanMaxBytes ?? LOG_SCAN_MAX_BYTES;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let seen = 0;
  let complete = false;
  const tail = options.offset === undefined;
  const start = options.offset ?? 0;
  try {
    while (true) {
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await reader.read();
      } catch (error) {
        if (seen === 0) throw error;
        break;
      }
      const { done, value } = next;
      if (done) {
        complete = true;
        break;
      }
      const chunkStart = seen;
      seen += value.byteLength;
      if (tail) {
        chunks.push(value);
        kept += value.byteLength;
        while (chunks.length > 1 && kept - chunks[0]!.byteLength >= options.maxBytes) {
          kept -= chunks.shift()!.byteLength;
        }
      } else if (seen > start && kept < options.maxBytes) {
        const from = Math.max(0, start - chunkStart);
        const piece = value.subarray(from, from + options.maxBytes - kept);
        chunks.push(piece);
        kept += piece.byteLength;
      }
      if (!tail && kept >= options.maxBytes) break;
      if (seen >= scanMax) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const joined = new Uint8Array(kept);
  let position = 0;
  for (const chunk of chunks) {
    joined.set(chunk, position);
    position += chunk.byteLength;
  }
  let bytes = joined;
  let startByte = tail ? seen - kept : Math.min(start, seen);
  if (tail && bytes.byteLength > options.maxBytes) {
    const cut = bytes.byteLength - options.maxBytes;
    bytes = bytes.subarray(cut);
    startByte += cut;
  }
  if (tail && startByte > 0) {
    // Start on a whole line.
    const newline = bytes.indexOf(10);
    if (newline >= 0 && newline < bytes.byteLength - 1) {
      bytes = bytes.subarray(newline + 1);
      startByte += newline + 1;
    }
  }
  const endByte = startByte + bytes.byteLength;
  // An offset past what one read scans cannot page forward from here.
  const more = (!complete || endByte < seen) && (tail || endByte > start);
  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(bytes),
    startByte,
    endByte,
    totalBytes: complete ? seen : null,
    nextOffset: more ? endByte : null,
  };
}
