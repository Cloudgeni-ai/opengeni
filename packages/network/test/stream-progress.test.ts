import { describe, expect, test } from "bun:test";
import { isModelOutputStreamEventType, SseProgressScanner } from "../src/stream-progress";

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

  test("structural and unknown events carry no model output and are not progress", () => {
    const scanner = new SseProgressScanner();
    for (const type of [
      "response.created",
      "response.output_item.added",
      "response.content_part.added",
      "response.content_part.done",
      "response.reasoning_summary_part.added",
      "response.reasoning_summary_part.done",
      "codex.rate_limits",
      "response.provider_status",
      "message_start",
      "content_block_start",
    ]) {
      expect(scanner.push(encode(`data: {"type":"${type}","sequence_number":1}\n\n`))).toBe(false);
    }
    // An event name alone types the event too.
    expect(scanner.push(encode(`event: response.output_item.added\ndata: {"x":1}\n\n`))).toBe(
      false,
    );
    expect(scanner.evidence()).toEqual({
      events: 11,
      progressEvents: 0,
      lastEventType: "response.output_item.added",
    });
  });

  test("content deltas, finished items and the end of a response are progress in every wire format", () => {
    for (const type of [
      "response.output_text.delta",
      "response.refusal.delta",
      "response.reasoning_summary_text.delta",
      "response.reasoning_text.delta",
      "response.function_call_arguments.delta",
      "response.custom_tool_call_input.delta",
      "response.image_generation_call.partial_image",
      "response.output_item.done",
      "response.completed",
      "response.incomplete",
      "response.failed",
      "error",
      "content_block_delta",
      "message_delta",
      "content_block_stop",
      "message_stop",
    ]) {
      expect(isModelOutputStreamEventType(type)).toBe(true);
    }
    for (const type of ["response.in_progress", "ping", "keepalive", "deltas", "redelta"]) {
      expect(isModelOutputStreamEventType(type)).toBe(false);
    }
  });

  test("evidence counts events and keeps the latest type, bounded", () => {
    const scanner = new SseProgressScanner();
    scanner.push(encode(`data: {"type":"response.output_text.delta","delta":"a"}\n\n`));
    scanner.push(encode(`: comment\n\ndata: {"type":"response.in_progress"}\n\n`));
    expect(scanner.evidence()).toEqual({
      events: 2,
      progressEvents: 1,
      lastEventType: "response.in_progress",
    });
    // Untyped data (a chat completion chunk) is progress and has no type.
    scanner.push(encode(`data: {"choices":[]}\n\n`));
    expect(scanner.evidence()).toEqual({ events: 3, progressEvents: 2 });
    scanner.push(encode(`event: ${"e".repeat(300)}\ndata: {}\n\n`));
    expect(scanner.evidence().lastEventType).toHaveLength(128);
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
