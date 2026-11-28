import { describe, expect, test } from "bun:test";
import { SseProgressScanner } from "../src/stream-progress";

const encode = (text: string) => new TextEncoder().encode(text);

describe("SseProgressScanner", () => {
  test("status events are not progress whatever the order of their JSON properties", () => {
    const scanner = new SseProgressScanner();
    expect(scanner.push(encode(`data: {"type":"response.in_progress"}\n\n`))).toBe(false);
    expect(
      scanner.push(encode(`data: {"sequence_number":1,"type":"response.in_progress"}\n\n`)),
    ).toBe(false);
    expect(
      scanner.push(
        encode(`data: {"response":{"type":"x","status":"queued"},"type":"response.queued"}\n\n`),
      ),
    ).toBe(false);
  });

  test("the SSE event name marks a status event even when the data does not", () => {
    const scanner = new SseProgressScanner();
    expect(
      scanner.push(encode(`event: response.in_progress\ndata: {"sequence_number":1}\n\n`)),
    ).toBe(false);
    // The name ends with its event; the next event is judged on its own.
    expect(scanner.push(encode(`data: {"sequence_number":2}\n\n`))).toBe(true);
  });

  test("model events are progress, including across chunk boundaries", () => {
    const scanner = new SseProgressScanner();
    expect(scanner.push(encode(`event: response.output_text.delta\ndata: {"seq`))).toBe(false);
    expect(
      scanner.push(encode(`uence_number":3,"type":"response.output_text.delta","delta":"hi"}\n\n`)),
    ).toBe(true);
    expect(scanner.push(encode(`data: {"choices":[{"delta":{"content":"x"}}]}\n\n`))).toBe(true);
    expect(scanner.push(encode(`data: [DONE]\n\n`))).toBe(true);
  });

  test("comments and keepalive pings are not progress", () => {
    const scanner = new SseProgressScanner();
    expect(scanner.push(encode(`: keepalive\n\nevent: ping\ndata: {}\n\n`))).toBe(false);
  });

  test("an event name after the data still marks a keepalive event", () => {
    const scanner = new SseProgressScanner();
    expect(scanner.push(encode(`data: {}\nevent: ping\n\n`))).toBe(false);
    expect(
      scanner.push(encode(`data: {"sequence_number":1}\nevent: response.in_progress\n\n`)),
    ).toBe(false);
  });

  test("a CRLF split across chunks does not end the event early", () => {
    const scanner = new SseProgressScanner();
    expect(scanner.push(encode(`event: ping\r`))).toBe(false);
    expect(scanner.push(encode(`\ndata: {}\r\n\r\n`))).toBe(false);
    expect(scanner.push(encode(`data: {"type":"response.output_text.delta"}\r`))).toBe(false);
    expect(scanner.push(encode(`\n\r\n`))).toBe(true);
  });

  test("the LF of a split CRLF arriving alone does not swallow the next line ending", () => {
    const scanner = new SseProgressScanner();
    expect(scanner.push(encode(`event: ping\r`))).toBe(false);
    expect(scanner.push(encode(`\n`))).toBe(false);
    expect(scanner.push(encode(`data: {}\n`))).toBe(false);
    expect(scanner.push(encode(`\n`))).toBe(false);
    // The ping ended; this event is judged on its own.
    expect(scanner.push(encode(`data: {}\r`))).toBe(false);
    expect(scanner.push(encode(`\n`))).toBe(false);
    expect(scanner.push(encode(`\n`))).toBe(true);
  });

  test("empty data fields cannot grow memory without bound", () => {
    const scanner = new SseProgressScanner();
    for (let index = 0; index < 50; index++) scanner.push(encode("data:\n".repeat(10_000)));
    const internals = scanner as unknown as { dataHead: string; dataTail: string };
    expect(internals.dataHead.length).toBeLessThanOrEqual(64 * 1024);
    expect(internals.dataTail.length).toBeLessThanOrEqual(512);
    expect(scanner.push(encode("\n"))).toBe(false);
  });

  test("a complete status event over 64 KiB is still a status event", () => {
    const big = "x".repeat(100 * 1024);
    const scanner = new SseProgressScanner();
    expect(
      scanner.push(
        encode(`data: {"type":"response.in_progress","response":{"instructions":"${big}"}}\n\n`),
      ),
    ).toBe(false);
    expect(
      scanner.push(
        encode(`data: {"response":{"instructions":"${big}"},"type":"response.in_progress"}\n\n`),
      ),
    ).toBe(false);
    expect(
      scanner.push(encode(`data: {"type":"response.output_item.done","item":"${big}"}\n\n`)),
    ).toBe(true);
  });

  test("a status event over 64 KiB arriving in pieces is not progress", () => {
    const scanner = new SseProgressScanner();
    expect(
      scanner.push(encode(`data: {"type":"response.in_progress","response":{"instructions":"`)),
    ).toBe(false);
    expect(scanner.push(encode("x".repeat(70 * 1024)))).toBe(false);
    expect(scanner.push(encode("x".repeat(70 * 1024)))).toBe(false);
    expect(scanner.push(encode(`"}}\n\n`))).toBe(false);
  });

  test("multi-line data is judged as one event", () => {
    const scanner = new SseProgressScanner();
    expect(
      scanner.push(encode(`data: {"sequence_number":1,\ndata: "type":"response.in_progress"}\n\n`)),
    ).toBe(false);
    expect(scanner.push(encode(`data: {"delta":"a",\ndata: "type":"x.delta"}\n\n`))).toBe(true);
  });

  test("a very long data line counts as progress before it ends", () => {
    const scanner = new SseProgressScanner();
    expect(scanner.push(encode(`data: {"type":"response.output_item.done","x":"`))).toBe(false);
    expect(scanner.push(encode("a".repeat(70 * 1024)))).toBe(true);
    expect(scanner.push(encode(`"}\n\n`))).toBe(true);
  });
});
