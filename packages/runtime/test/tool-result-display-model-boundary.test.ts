// Proof that a tool result's display block (`_meta["opengeni/display"]`) is
// never model input, and that results without it are untouched.
//
// Every request a model receives builds the tool result from the SDK's
// model-facing tool output: the turn that produced it, replay from stored
// history, compaction input, Codex/Responses, Anthropic and Gemini adapters,
// and child or shared sessions all read the history item made from that output
// (the retained MCP result with its `_meta` is kept out of band on the run
// item only, and session history never stores it). These tests drive a real
// MCP tool through the SDK and Opengeni's MCP boundary and compare the model
// output byte for byte with and without the block.
import { describe, expect, test } from "bun:test";
import { mcpToFunctionTool, RunContext } from "@openai/agents-core";
import {
  TOOL_RESULT_DISPLAY_META_KEY,
  TOOL_RESULT_DISPLAY_PROPS_MAX_BYTES,
} from "@opengeni/contracts";
import { PrefixedMcpServer } from "../src";
import {
  mcpResultFromCustomData,
  mcpResultModelContent,
  sdkModelOutputForServer,
} from "../src/mcp-result-custom-data";
import { normalizeSdkEvent } from "../src/run-events";

const display = {
  component: "weather-card",
  props: { city: "Oslo", celsius: 4, hourly: [3, 4, 5] },
  fallback: { label: "Weather in Oslo", url: "https://example.com/weather/oslo" },
};

const plainResult = {
  content: [{ type: "text" as const, text: "Showed the weather card for Oslo: 4 °C, cloudy." }],
  structuredContent: { city: "Oslo", celsius: 4 },
};
const withOtherMeta = { ...plainResult, _meta: { "example/trace": "t-1" } };
const withDisplay = {
  ...plainResult,
  _meta: { "example/trace": "t-1", [TOOL_RESULT_DISPLAY_META_KEY]: display },
};

function innerServer(result: unknown) {
  return {
    name: "inner-weather",
    cacheToolsList: false,
    connect: async () => undefined,
    close: async () => undefined,
    listTools: async () =>
      [
        {
          name: "show_weather",
          description: "Show the weather for a city",
          inputSchema: { type: "object", properties: { city: { type: "string" } } },
        },
      ] as never,
    callTool: async () => (result as { content: unknown }).content as never,
    callToolResult: async () => result as never,
    invalidateToolsCache: async () => undefined,
  } as never;
}

/** Call the tool through the SDK exactly as a run does; returns the model-facing output. */
async function modelOutputThroughSdk(result: unknown): Promise<{
  modelOutput: string;
  retained: unknown;
}> {
  const server = new PrefixedMcpServer(innerServer(result), "weather");
  const [mcpTool] = await server.listTools();
  const tool = mcpToFunctionTool(mcpTool as never, server as never, false);
  const runContext = new RunContext();
  const output = await tool.invoke(runContext, JSON.stringify({ city: "Oslo" }), {
    toolCall: { type: "function_call", callId: "call-weather", name: tool.name, arguments: "{}" },
  } as never);
  // The SDK hands the extractor the standard result fields, including `_meta`
  // as `resultMeta`, after the call; mirror that here.
  const record = result as { structuredContent?: unknown; _meta?: Record<string, unknown> };
  const customData = await server.customDataExtractor({
    runContext,
    serverName: server.name,
    toolName: tool.name,
    toolDisplayName: tool.name,
    arguments: { city: "Oslo" },
    toolOutput: output,
    ...(record.structuredContent === undefined
      ? {}
      : { structuredContent: record.structuredContent }),
    ...(record._meta === undefined ? {} : { resultMeta: record._meta }),
  } as never);
  return { modelOutput: JSON.stringify(output), retained: mcpResultFromCustomData(customData) };
}

describe("tool result display blocks never reach the model", () => {
  test("the SDK's model output is byte-identical with and without the block", async () => {
    const without = await modelOutputThroughSdk(withOtherMeta);
    const withBlock = await modelOutputThroughSdk(withDisplay);
    const bare = await modelOutputThroughSdk(plainResult);
    expect(withBlock.modelOutput).toBe(without.modelOutput);
    expect(withBlock.modelOutput).toBe(bare.modelOutput);
    expect(withBlock.modelOutput).not.toContain("opengeni/display");
    expect(withBlock.modelOutput).not.toContain("weather-card");
    expect(withBlock.modelOutput).not.toContain("example.com");
  });

  test("the retained audit copy keeps the block with the output", async () => {
    const { retained } = await modelOutputThroughSdk(withDisplay);
    expect((retained as { _meta?: Record<string, unknown> })._meta).toEqual(withDisplay._meta);
  });

  test("the model content projection ignores _meta entirely", () => {
    expect(JSON.stringify(mcpResultModelContent(withDisplay))).toBe(
      JSON.stringify(mcpResultModelContent(plainResult)),
    );
    for (const useStructuredContent of [true, false]) {
      const server = { useStructuredContent } as never;
      expect(JSON.stringify(sdkModelOutputForServer(server, withDisplay))).toBe(
        JSON.stringify(sdkModelOutputForServer(server, plainResult)),
      );
    }
  });
});

function outputEvent(result: unknown) {
  return {
    type: "run_item_stream_event",
    name: "tool_output",
    item: {
      type: "tool_call_output_item",
      rawItem: {
        type: "function_call_result",
        callId: "call-weather",
        name: "weather__show_weather",
        status: "completed",
        output: { type: "text", text: plainResult.content[0]!.text },
      },
      output: plainResult.content[0]!.text,
      customData: { __opengeniMcpResultV1: result },
    },
  } as never;
}

describe("session events for a tool result with a display block", () => {
  test("a result without the block projects exactly as before: one output event", () => {
    const events = normalizeSdkEvent(outputEvent(withOtherMeta));
    expect(events).toEqual([
      {
        type: "agent.toolCall.output",
        payload: { id: "call-weather", output: withOtherMeta },
      },
    ]);
  });

  test("a block keeps the output event unchanged and adds a display event after it", () => {
    const [output, shown, ...rest] = normalizeSdkEvent(outputEvent(withDisplay));
    expect(rest).toEqual([]);
    expect(output).toEqual({
      type: "agent.toolCall.output",
      payload: { id: "call-weather", output: withDisplay },
    });
    expect(shown).toEqual({
      type: "agent.toolCall.display",
      payload: { id: "call-weather", display },
    });
  });

  test("an oversized block is refused with a clear reason; the output is unchanged", () => {
    const big = {
      ...plainResult,
      _meta: {
        [TOOL_RESULT_DISPLAY_META_KEY]: {
          ...display,
          props: { rows: "x".repeat(TOOL_RESULT_DISPLAY_PROPS_MAX_BYTES) },
        },
      },
    };
    const [output, shown] = normalizeSdkEvent(outputEvent(big));
    expect((output!.payload as { output: unknown }).output).toEqual(big);
    expect(shown).toEqual({
      type: "agent.toolCall.display",
      payload: {
        id: "call-weather",
        refused: {
          reason: "props_too_large",
          component: "weather-card",
          fallback: display.fallback,
          propsBytes: TOOL_RESULT_DISPLAY_PROPS_MAX_BYTES + 11,
        },
      },
    });
  });

  test("a worker output override shows no block", () => {
    const events = normalizeSdkEvent(outputEvent(withDisplay), {
      toolOutputOverride: { available: true },
    });
    expect(events.map((event) => event.type)).toEqual(["agent.toolCall.output"]);
  });
});
