import { describe, expect, test } from "bun:test";
import { moduleSource } from "@opengeni/testing/module-source";
import { sdkResponseHasMeaningfulOutput } from "../src/activities/agent-turn/meaningful-output";

const done = (output: unknown) => ({
  type: "raw_model_stream_event",
  data: { type: "response_done", response: { id: "msg_1", output } },
});

describe("model-response progress for the shared capacity breaker", () => {
  test("completed assistant text or a complete function call is real work", () => {
    expect(
      sdkResponseHasMeaningfulOutput(
        done([
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "Done." }],
          },
        ]),
      ),
    ).toBe(true);
    expect(
      sdkResponseHasMeaningfulOutput(
        done([
          {
            type: "function_call",
            callId: "toolu_1",
            name: "read_file",
            arguments: '{"path":"a"}',
            status: "completed",
          },
        ]),
      ),
    ).toBe(true);
  });

  test("reasoning, blank or incomplete text, partial calls and other events are not", () => {
    expect(sdkResponseHasMeaningfulOutput(done([{ type: "reasoning", content: [] }]))).toBe(false);
    expect(
      sdkResponseHasMeaningfulOutput(
        done([
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "  " }],
          },
          {
            type: "message",
            role: "assistant",
            status: "incomplete",
            content: [{ type: "output_text", text: "cut off" }],
          },
          { type: "function_call", callId: "", name: "x", arguments: "{}" },
          { type: "function_call", callId: "toolu_2", name: "x", arguments: "" },
        ]),
      ),
    ).toBe(false);
    expect(sdkResponseHasMeaningfulOutput(done([]))).toBe(false);
    expect(sdkResponseHasMeaningfulOutput({ type: "run_item_stream_event" })).toBe(false);
    expect(sdkResponseHasMeaningfulOutput(null)).toBe(false);
  });

  test("only a core-placed turn's fallback completed event carries the flag", () => {
    const source = moduleSource("apps/worker/src/activities/agent-turn/stream-attempt");
    const normalized = source.replace(/\s+/g, " ");
    expect(normalized).toContain(
      "...(subscriptionCoreTurnOf(providerTurn) ? { meaningfulOutput: sdkResponseHasMeaningfulOutput(event) } : {})",
    );
    // The completed-event builder is always given the streamed provider
    // response: directly, or as captured for its (possibly overlapped)
    // settlement before the stream advances.
    expect(normalized.match(/(?<!function )fallbackProviderCompletionEvents\(([^)]*)\)/g)).toEqual([
      "fallbackProviderCompletionEvents(modelStream, event)",
      "fallbackProviderCompletionEvents(modelStream, sdkEvent)",
    ]);
    expect(normalized).toContain(
      "await settleFallbackProviderCompletion(modelStream, settledEvent, responseResult);",
    );
    expect(normalized.match(/const (?:settledEvent|sdkEvent) = [^;]*;/g)).toEqual([
      "const sdkEvent = next.value;",
      "const settledEvent = sdkEvent;",
    ]);
  });
});
