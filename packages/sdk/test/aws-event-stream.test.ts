import { describe, expect, test } from "bun:test";
import {
  crc32,
  decodeEventStreamMessages,
  encodeEventStreamMessage,
} from "../src/aws-event-stream";

const bytes = (hex: string) =>
  Uint8Array.from(hex.match(/../gu)!.map((pair) => parseInt(pair, 16)));

describe("AWS event stream", () => {
  test("computes CRC-32 as event-stream frames carry it", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
  });

  test("encodes an empty message and one with a string header", () => {
    // Prelude, headers, payload and CRCs as an independent zlib encoder writes them.
    expect(Buffer.from(encodeEventStreamMessage({}, new Uint8Array(0))).toString("hex")).toBe(
      "000000100000000005c248eb7d98c8ff",
    );
    const message = encodeEventStreamMessage(
      { "content-type": "application/json" },
      new TextEncoder().encode('{"foo":"bar"}'),
    );
    expect(Buffer.from(message).toString("hex")).toBe(
      "0000003d0000002007fd8396" +
        "0c636f6e74656e742d747970650700106170706c69636174696f6e2f6a736f6e" +
        "7b22666f6f223a22626172227d70651433",
    );
  });

  test("decodes what it encodes, frame by frame", () => {
    const audio = encodeEventStreamMessage(
      { ":event-type": "AudioEvent", ":message-type": "event" },
      new Uint8Array([1, 2, 3]),
    );
    const end = encodeEventStreamMessage({ ":message-type": "event" }, new Uint8Array(0));
    const frame = new Uint8Array(audio.length + end.length);
    frame.set(audio);
    frame.set(end, audio.length);
    const messages = decodeEventStreamMessages(frame);
    expect(messages).toHaveLength(2);
    expect(messages[0]!.headers).toEqual({ ":event-type": "AudioEvent", ":message-type": "event" });
    expect([...messages[0]!.payload]).toEqual([1, 2, 3]);
    expect(messages[1]!.payload.length).toBe(0);
  });

  test("reads other header types and stops at a damaged frame", () => {
    // A boolean-true, a byte and an int32 header before a string one.
    const header = (name: string, type: number, value: number[]) => [
      name.length,
      ...new TextEncoder().encode(name),
      type,
      ...value,
    ];
    const headers = Uint8Array.from([
      ...header("t", 0, []),
      ...header("b", 2, [7]),
      ...header("i", 4, [0, 0, 0, 1]),
      ...header("s", 7, [0, 1, 0x78]),
    ]);
    const total = 12 + headers.length + 4;
    const message = new Uint8Array(total);
    const view = new DataView(message.buffer);
    view.setUint32(0, total);
    view.setUint32(4, headers.length);
    view.setUint32(8, crc32(message.subarray(0, 8)));
    message.set(headers, 12);
    view.setUint32(total - 4, crc32(message.subarray(0, total - 4)));
    expect(decodeEventStreamMessages(message)[0]!.headers).toEqual({ t: true, s: "x" });

    const damaged = encodeEventStreamMessage({ ":message-type": "event" }, new Uint8Array([9]));
    const last = damaged.length - 5;
    damaged[last] = damaged[last]! ^ 0xff;
    expect(decodeEventStreamMessages(damaged)).toEqual([]);
    expect(decodeEventStreamMessages(bytes("00000010"))).toEqual([]);
  });

  test("a frame whose checksums hold but whose headers overrun yields nothing", () => {
    // One string header whose value length runs past the headers.
    for (const headers of [
      new Uint8Array([1, 0x61, 7, 0x00, 0x20]),
      // A name longer than the headers.
      new Uint8Array([9, 0x61]),
      // A fixed-size value cut short.
      new Uint8Array([1, 0x61, 4, 0x00]),
    ]) {
      const total = 12 + headers.length + 4;
      const message = new Uint8Array(total);
      const view = new DataView(message.buffer);
      view.setUint32(0, total);
      view.setUint32(4, headers.length);
      view.setUint32(8, crc32(message.subarray(0, 8)));
      message.set(headers, 12);
      view.setUint32(total - 4, crc32(message.subarray(0, total - 4)));
      expect(decodeEventStreamMessages(message)).toEqual([]);
    }
  });
});
