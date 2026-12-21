import { describe, expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import {
  automaticCompactionMinimumNewHistoryTokens,
  buildSummaryItem,
  CompactionNeededError,
  contextRobustnessFilterForSettings,
  estimateTokens,
  historyTokensSinceCheckpoint,
  isContextCheckpointItem,
  type AutomaticCompactionOptions,
  type CompactionItem,
} from "../src";

const user = (text: string): CompactionItem => ({ type: "message", role: "user", content: text });
const assistant = (text: string): CompactionItem => ({
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text }],
});
const toolResult = (callId: string, output: string): CompactionItem => ({
  type: "function_call_result",
  callId,
  name: "work",
  status: "completed",
  output,
});

describe("history since the newest checkpoint", () => {
  test("counts only what a new checkpoint could replace", () => {
    const summary = buildSummaryItem("Earlier work is summarized here.");
    const after = [assistant("next step"), toolResult("call-1", "result ".repeat(50))];
    expect(historyTokensSinceCheckpoint([user("request"), summary, ...after])).toBe(
      estimateTokens(after),
    );
    // Without a checkpoint, all of the history is replaceable.
    const plain = [user("request"), ...after];
    expect(historyTokensSinceCheckpoint(plain)).toBe(estimateTokens(plain));
  });

  test("recognizes a summary whose marker field was dropped on the way to a request", () => {
    const { opengeni_context_summary: _marker, ...wire } = buildSummaryItem("Summary.") as Record<
      string,
      unknown
    >;
    expect(isContextCheckpointItem(wire)).toBe(true);
    expect(
      isContextCheckpointItem({
        ...wire,
        content: [{ type: "input_text", text: (wire as { content: string }).content }],
      }),
    ).toBe(true);
    expect(isContextCheckpointItem(user("Summary."))).toBe(false);
    expect(isContextCheckpointItem({ type: "compaction", encrypted_content: "opaque" })).toBe(true);
  });

  test("the minimum is the summary budget of the model's window", () => {
    expect(automaticCompactionMinimumNewHistoryTokens(1_000_000)).toBe(20_000);
    expect(automaticCompactionMinimumNewHistoryTokens(32_000)).toBe(8_000);
  });
});

describe("per-request automatic token threshold", () => {
  const settings = testSettings({
    contextWindowTokens: 1_000_000,
    contextAutoCompactThresholdTokens: 95_000,
  });
  const minimum = automaticCompactionMinimumNewHistoryTokens(settings.contextWindowTokens);

  /**
   * One stream: an unanchored first request, then a provider response that
   * reports a request above the trigger, then the next request.
   */
  async function secondRequest(
    history: CompactionItem[],
    automaticCompaction?: AutomaticCompactionOptions,
  ) {
    let reported: { revision: number; totalTokens: number } | null = null;
    const guard = contextRobustnessFilterForSettings(settings, {
      throwOnCompactionNeeded: true,
      contextCompactionSignal: () => reported,
      ...(automaticCompaction ? { automaticCompaction } : {}),
    });
    const first = [user("request"), buildSummaryItem("Earlier work.")];
    await guard({ modelData: { input: first as never, instructions: "" }, agent: {} as never });
    reported = { revision: 1, totalTokens: 100_000 };
    return await guard({
      modelData: { input: [...first, ...history] as never, instructions: "" },
      agent: {} as never,
    });
  }

  test("a request over the trigger with little new history is sent without a checkpoint", async () => {
    const checks: boolean[] = [];
    await expect(
      secondRequest([assistant("step"), toolResult("call-1", "small result")], {
        onThresholdChecked: (deferred) => checks.push(deferred),
      }),
    ).resolves.toBeDefined();
    expect(checks).toEqual([true]);
  });

  test("enough new history since the checkpoint asks for one", async () => {
    const checks: boolean[] = [];
    const large = [assistant("step"), toolResult("call-1", "x".repeat(minimum * 4 + 400))];
    const error = await secondRequest(large, {
      onThresholdChecked: (deferred) => checks.push(deferred),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CompactionNeededError);
    expect((error as CompactionNeededError).newHistoryTokens).toBeGreaterThanOrEqual(minimum);
    expect(checks).toEqual([false]);
  });

  test("after a checkpoint that could not help, it waits for the minimum beyond that point", async () => {
    const large = [assistant("step"), toolResult("call-1", "x".repeat(minimum * 4 + 400))];
    const measured = estimateTokens(large);
    await expect(
      secondRequest(large, { declinedAtNewHistoryTokens: () => measured }),
    ).resolves.toBeDefined();
    const larger = [...large, toolResult("call-2", "y".repeat(minimum * 4 + 400))];
    await expect(
      secondRequest(larger, { declinedAtNewHistoryTokens: () => measured }),
    ).rejects.toBeInstanceOf(CompactionNeededError);
  });
});
