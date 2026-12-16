import { describe, expect, test } from "bun:test";
import {
  TOOL_CALL_DISPLAY_EVENT_TYPE,
  TOOL_RESULT_DISPLAY_META_KEY,
  TOOL_RESULT_DISPLAY_PROPS_MAX_BYTES,
  parseToolCallDisplayEventPayload,
  parseToolResultDisplay,
  readToolResultDisplay,
  sessionEventWithoutToolResultDisplay,
  toolCallDisplayEventPayload,
  withoutToolResultDisplay,
} from "../src/tool-result-display";

const display = {
  component: "weather-card",
  props: { city: "Oslo", celsius: 4 },
  fallback: { label: "Weather in Oslo", url: "https://example.com/weather/oslo" },
};
const output = {
  content: [{ type: "text", text: "Showed the weather for Oslo." }],
  _meta: { "example/trace": "t-1", [TOOL_RESULT_DISPLAY_META_KEY]: display },
};

describe("reading a display block", () => {
  test("a valid block reads as a detached plain-data copy", () => {
    const read = readToolResultDisplay(output);
    expect(read).toEqual({ kind: "display", display });
    if (read?.kind !== "display") throw new Error("expected a display");
    expect(read.display.props).not.toBe(display.props);
  });

  test("no block, no _meta, or a non-object output reads as nothing", () => {
    expect(readToolResultDisplay({ content: [] })).toBeNull();
    expect(readToolResultDisplay({ _meta: { "example/trace": "t-1" } })).toBeNull();
    expect(readToolResultDisplay("text")).toBeNull();
    expect(readToolResultDisplay(null)).toBeNull();
  });

  test("props are capped with a clear refusal that keeps the fallback", () => {
    const props = { rows: "x".repeat(TOOL_RESULT_DISPLAY_PROPS_MAX_BYTES) };
    expect(parseToolResultDisplay({ ...display, props })).toEqual({
      kind: "refused",
      refusal: {
        reason: "props_too_large",
        component: "weather-card",
        fallback: display.fallback,
        propsBytes: TOOL_RESULT_DISPLAY_PROPS_MAX_BYTES + 11,
      },
    });
    // Exactly at the cap is accepted; multi-byte text counts in UTF-8 bytes.
    const atCap = { rows: "x".repeat(TOOL_RESULT_DISPLAY_PROPS_MAX_BYTES - 11) };
    expect(parseToolResultDisplay({ ...display, props: atCap })?.kind).toBe("display");
    const wide = { rows: "ø".repeat(TOOL_RESULT_DISPLAY_PROPS_MAX_BYTES / 2) };
    expect(parseToolResultDisplay({ ...display, props: wide })?.kind).toBe("refused");
  });

  test("malformed blocks are refused as invalid", () => {
    const invalid = (value: unknown) => parseToolResultDisplay(value);
    for (const value of [
      null,
      "weather-card",
      { props: {} },
      { component: "", props: {} },
      { component: "has spaces", props: {} },
      { component: "<script>", props: {} },
      { component: "weather-card" },
      { component: "weather-card", props: [1, 2] },
      {
        component: "weather-card",
        props: {},
        fallback: { label: "x", url: "javascript:alert(1)" },
      },
      { component: "weather-card", props: {}, fallback: { label: "", url: "https://example.com" } },
    ]) {
      expect(invalid(value)?.kind).toBe("refused");
    }
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(parseToolResultDisplay({ component: "weather-card", props: cyclic })).toEqual({
      kind: "refused",
      refusal: { reason: "invalid", component: "weather-card" },
    });
  });
});

describe("removing a display block", () => {
  test("a result without the block is returned as the same value", () => {
    const plain = { content: [], _meta: { "example/trace": "t-1" } };
    expect(withoutToolResultDisplay(plain)).toBe(plain);
    const bare = { content: [] };
    expect(withoutToolResultDisplay(bare)).toBe(bare);
    expect(withoutToolResultDisplay("text")).toBe("text");
  });

  test("only the block is removed; an emptied _meta is dropped", () => {
    expect(withoutToolResultDisplay(output) as unknown).toEqual({
      content: output.content,
      _meta: { "example/trace": "t-1" },
    });
    expect(
      withoutToolResultDisplay({
        content: [],
        _meta: { [TOOL_RESULT_DISPLAY_META_KEY]: display },
      }) as unknown,
    ).toEqual({ content: [] });
    // The stored output itself is not mutated.
    expect(output._meta[TOOL_RESULT_DISPLAY_META_KEY]).toBe(display);
  });

  test("an agent's read of session events never sees display data", () => {
    const outputEvent = { type: "agent.toolCall.output", payload: { id: "call-1", output } };
    expect(sessionEventWithoutToolResultDisplay(outputEvent)).toEqual({
      type: "agent.toolCall.output",
      payload: { id: "call-1", output: withoutToolResultDisplay(output) },
    });
    const displayEvent = {
      type: TOOL_CALL_DISPLAY_EVENT_TYPE,
      payload: { id: "call-1", display },
    };
    expect(sessionEventWithoutToolResultDisplay(displayEvent) as unknown).toEqual({
      type: TOOL_CALL_DISPLAY_EVENT_TYPE,
      payload: { id: "call-1" },
    });
    const plain = {
      type: "agent.toolCall.output",
      payload: { id: "call-2", output: { content: [] } },
    };
    expect(sessionEventWithoutToolResultDisplay(plain)).toBe(plain);
    const other = { type: "agent.message.completed", payload: { text: "hi" } };
    expect(sessionEventWithoutToolResultDisplay(other)).toBe(other);
  });
});

describe("the display event payload", () => {
  test("is built from the output and round-trips through the reader", () => {
    const payload = toolCallDisplayEventPayload("call-1", output);
    expect(payload).toEqual({ id: "call-1", display });
    expect(parseToolCallDisplayEventPayload(payload)).toEqual(payload);
    expect(toolCallDisplayEventPayload("call-1", { content: [] })).toBeNull();
    expect(toolCallDisplayEventPayload("", output)).toBeNull();
  });

  test("a refusal round-trips; junk is rejected", () => {
    const refused = {
      id: "call-1",
      refused: { reason: "props_too_large", component: "weather-card", propsBytes: 40_000 },
    };
    expect(parseToolCallDisplayEventPayload(refused) as unknown).toEqual(refused);
    expect(parseToolCallDisplayEventPayload({ id: "call-1" })).toBeNull();
    expect(parseToolCallDisplayEventPayload({ display })).toBeNull();
    expect(parseToolCallDisplayEventPayload("x")).toBeNull();
  });
});
