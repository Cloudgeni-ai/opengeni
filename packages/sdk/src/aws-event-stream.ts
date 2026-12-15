/**
 * The AWS event-stream message format (application/vnd.amazon.eventstream),
 * which Amazon Transcribe's streaming WebSocket API speaks: a prelude (total
 * length, headers length, prelude CRC32), headers, a payload and a CRC32 of
 * the whole message, all big-endian. Only what a live transcript needs.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE 802.3), as event-stream frames carry it. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const STRING_HEADER = 7;

/** One message with string headers. */
export function encodeEventStreamMessage(
  headers: Readonly<Record<string, string>>,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const encoded = Object.entries(headers).map(([name, value]) => ({
    name: encoder.encode(name),
    value: encoder.encode(value),
  }));
  const headersLength = encoded.reduce(
    (sum, header) => sum + 1 + header.name.length + 1 + 2 + header.value.length,
    0,
  );
  const totalLength = 12 + headersLength + payload.length + 4;
  const message = new Uint8Array(totalLength);
  const view = new DataView(message.buffer);
  view.setUint32(0, totalLength);
  view.setUint32(4, headersLength);
  view.setUint32(8, crc32(message.subarray(0, 8)));
  let offset = 12;
  for (const { name, value } of encoded) {
    message[offset++] = name.length;
    message.set(name, offset);
    offset += name.length;
    message[offset++] = STRING_HEADER;
    view.setUint16(offset, value.length);
    offset += 2;
    message.set(value, offset);
    offset += value.length;
  }
  message.set(payload, offset);
  offset += payload.length;
  view.setUint32(offset, crc32(message.subarray(0, offset)));
  return message;
}

export type EventStreamMessage = {
  /** String and boolean headers; other header types are skipped. */
  headers: Record<string, string | boolean>;
  payload: Uint8Array;
};

/** Byte lengths of fixed-size header values, by type. */
const FIXED_HEADER_LENGTHS: Record<number, number> = {
  0: 0,
  1: 0,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  8: 8,
  9: 16,
};

/**
 * The messages in one received frame, in order. A frame whose lengths or
 * checksums don't add up yields what came before it and nothing more.
 */
export function decodeEventStreamMessages(frame: Uint8Array): EventStreamMessage[] {
  const messages: EventStreamMessage[] = [];
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  let start = 0;
  while (frame.length - start >= 16) {
    const totalLength = view.getUint32(start);
    const headersLength = view.getUint32(start + 4);
    if (totalLength < 16 || start + totalLength > frame.length || headersLength > totalLength - 16)
      break;
    if (view.getUint32(start + 8) !== crc32(frame.subarray(start, start + 8))) break;
    const end = start + totalLength;
    if (view.getUint32(end - 4) !== crc32(frame.subarray(start, end - 4))) break;
    const headers: Record<string, string | boolean> = {};
    let offset = start + 12;
    const headersEnd = offset + headersLength;
    let intact = true;
    while (offset < headersEnd) {
      const nameLength = frame[offset++]!;
      // A header that runs past the headers is damaged, whatever its checksums say.
      if (offset + nameLength + 1 > headersEnd) {
        intact = false;
        break;
      }
      const name = decoder.decode(frame.subarray(offset, offset + nameLength));
      offset += nameLength;
      const type = frame[offset++]!;
      if (type === 6 || type === STRING_HEADER) {
        if (offset + 2 > headersEnd) {
          intact = false;
          break;
        }
        const length = view.getUint16(offset);
        offset += 2;
        if (offset + length > headersEnd) {
          intact = false;
          break;
        }
        if (type === STRING_HEADER) {
          headers[name] = decoder.decode(frame.subarray(offset, offset + length));
        }
        offset += length;
      } else if (
        type in FIXED_HEADER_LENGTHS &&
        offset + FIXED_HEADER_LENGTHS[type]! <= headersEnd
      ) {
        if (type === 0 || type === 1) headers[name] = type === 0;
        offset += FIXED_HEADER_LENGTHS[type]!;
      } else {
        intact = false;
        break;
      }
    }
    if (!intact || offset !== headersEnd) break;
    messages.push({ headers, payload: frame.slice(headersEnd, end - 4) });
    start = end;
  }
  return messages;
}
