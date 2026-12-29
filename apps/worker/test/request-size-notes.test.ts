import { describe, expect, test } from "bun:test";
import { ANTHROPIC_REQUEST_MAX_BYTES } from "@opengeni/runtime";
import { sizeCheckpointMaxBytes } from "../src/activities/agent-turn/stream-attempt/request-size";
import {
  historyImageOmission,
  omitOlderHistoryImages,
} from "../src/activities/retained-screenshots/history-omission";
import {
  olderImageRowsToNote,
  unseenImageRowsToNote,
} from "../src/activities/retained-screenshots/request-size-notes";

type Row = Parameters<typeof olderImageRowsToNote>[0][number];
const IMAGE_BYTES = 200_000;

/** One answer that opens pictures, then one result row per entry with that many pictures. */
function step(name: string, results: number[], tool = "view_image"): Row[] {
  const row = (id: string, item: Record<string, unknown>): Row => ({
    id,
    turnId: "turn",
    createdAt: new Date(1_000),
    item,
  });
  const image = { type: "input_image", image: `data:image/png;base64,${"A".repeat(IMAGE_BYTES)}` };
  return [
    ...results.map((_, index) =>
      row(`${name}-call-${index}`, {
        type: "function_call",
        callId: `${name}-${index}`,
        name: tool,
        arguments: JSON.stringify({ path: `/${name}/${index}.png` }),
      }),
    ),
    ...results.map((count, index) =>
      row(`${name}-${index}`, {
        type: "function_call_result",
        callId: `${name}-${index}`,
        output: Array.from({ length: count }, () => image),
      }),
    ),
  ];
}
const ones = (count: number) => Array.from({ length: count }, () => 1);
const refused = (images: number, over: Partial<Record<string, number>> = {}) => ({
  requestSize: {
    requestBytes: images * IMAGE_BYTES + 100_000,
    limitBytes: 24_000_000,
    imageCount: images,
    imageBase64Bytes: images * IMAGE_BYTES,
    systemBytes: 40_000,
    toolsBytes: 60_000,
    ...over,
  },
  rejection: "preflight" as const,
});
const noted = (rows: Row[], ids: string[], imageNote: Row["imageNote"]) =>
  rows.map((row) => (ids.includes(row.id) ? { ...row, imageNote } : row));

describe("older pictures", () => {
  test("go in the rule's batches, oldest first, and never from the newest step", () => {
    const rows = [...step("a", ones(6)), ...step("b", ones(6)), ...step("c", ones(4))];
    expect(olderImageRowsToNote(rows)).toEqual([
      ...ones(6).map((_, index) => `a-${index}`),
      ...ones(4).map((_, index) => `b-${index}`),
    ]);
    expect(olderImageRowsToNote(step("a", ones(100)))).toEqual([]);
  });

  test("all go when a batch would free nothing", () => {
    const rows = [...step("a", ones(4)), ...step("b", ones(100))];
    const all = ones(4).map((_, index) => `a-${index}`);
    expect(olderImageRowsToNote(rows)).toEqual(all);
    expect(olderImageRowsToNote(noted(rows, all, "older"))).toEqual([]);
  });

  test("all go when the turn's own rule already leaves the batch out", () => {
    const turn = (rows: Row[], turnId: string): Row[] => rows.map((row) => ({ ...row, turnId }));
    // The second turn starts with 23 images and leaves out 20 of them itself:
    // as many as a batch would, so noting only those would change nothing.
    const rows = [...turn(step("a", ones(23)), "one"), ...turn(step("b", ones(3)), "two")];
    expect(historyImageOmission(rows, "two").omit).toBe(20);
    const all = olderImageRowsToNote(rows, "two");
    expect(all).toEqual(ones(23).map((_, index) => `a-${index}`));
    expect(olderImageRowsToNote(noted(rows, all, "older"), "two")).toEqual([]);
  });

  test("a message that arrived after the newest step leaves its pictures unseen", () => {
    const steer: Row = {
      id: "steer",
      turnId: "steer",
      item: { type: "message", role: "user", content: "Also look at the roof" },
    };
    expect(olderImageRowsToNote([...step("a", ones(30)), steer])).toEqual([]);
  });

  test("a result with several pictures goes whole, so none of them comes back", () => {
    const rows = [...step("a", [4, 4, 4]), ...step("b", ones(3))];
    // Ten may go; the third result holds the ninth to the twelfth.
    expect(olderImageRowsToNote(rows)).toEqual(["a-0", "a-1", "a-2"]);
    // Three results of eight, twenty left out by the turn's rule, then 60 new ones.
    const turn = (part: Row[], turnId: string): Row[] => part.map((row) => ({ ...row, turnId }));
    const many = [
      ...turn(
        ["a", "b", "c"].flatMap((name) => step(name, [8])),
        "one",
      ),
      ...turn(step("d", ones(60)), "two"),
    ];
    const shown = (part: Row[]) =>
      omitOlderHistoryImages(
        part.map((row) => row.item),
        historyImageOmission(part, "two"),
      ).map((item) =>
        Array.isArray(item.output)
          ? item.output.filter((entry) => (entry as { type: string }).type === "input_image").length
          : 0,
      );
    const before = shown(many);
    const after = shown(noted(many, olderImageRowsToNote(many, "two"), "older"));
    expect(before.some((count) => count > 0 && count < 8 && count !== 1)).toBe(true);
    for (const [index, count] of after.entries()) expect(count).toBeLessThanOrEqual(before[index]!);
    expect(after.reduce((sum, count) => sum + count, 0)).toBe(60);
  });

  test("noted ones are not counted again", () => {
    const rows = [...step("a", ones(10)), ...step("b", ones(10))];
    const first = olderImageRowsToNote(rows);
    expect(first).toHaveLength(10);
    expect(olderImageRowsToNote(noted(rows, first, "older"))).toEqual([]);
  });
});

describe("unseen pictures", () => {
  test("go only when their step alone is over the limit, from the end", () => {
    const fits = step("a", ones(119));
    expect(unseenImageRowsToNote(fits, refused(119), "before_checkpoint")).toEqual([]);
    const over = step("a", ones(125));
    expect(unseenImageRowsToNote(over, refused(125), "before_checkpoint")).toEqual(
      [124, 123, 122, 121, 120, 119].map((index) => `a-${index}`),
    );
  });

  test("an endpoint that refused with 413 gets a checkpoint first", () => {
    const rows = step("a", ones(60));
    const error = { ...refused(60), rejection: "http_413" as const };
    expect(unseenImageRowsToNote(rows, error, "before_checkpoint")).toEqual([]);
    expect(unseenImageRowsToNote(rows, error, "after_checkpoint")).toHaveLength(31);
  });

  test("after a checkpoint at least one more goes, until none is left", () => {
    let rows = step("a", ones(3));
    const small = refused(3, { limitBytes: 900_000 });
    for (const left of [2, 1, 0]) {
      const ids = unseenImageRowsToNote(rows, small, "after_checkpoint");
      expect(ids).toEqual([`a-${left}`]);
      rows = noted(rows, ids, "too_large");
    }
    expect(unseenImageRowsToNote(rows, small, "after_checkpoint")).toEqual([]);
  });
});

test("the summary may fill our own limit, but only half of what an endpoint refused", () => {
  const { requestSize } = refused(130);
  expect(sizeCheckpointMaxBytes({ requestSize, rejection: "preflight" })).toBe(
    ANTHROPIC_REQUEST_MAX_BYTES,
  );
  expect(sizeCheckpointMaxBytes({ requestSize, rejection: "http_413" })).toBe(
    requestSize.requestBytes / 2,
  );
});

test("each note keeps its own text beside the rule that applies at a turn's start", () => {
  let rows = [
    ...step("a", ones(2)),
    ...step("b", ones(2), "browser_screenshot"),
    ...step("c", ones(4)),
  ];
  rows = noted(rows, ["a-0"], "older");
  rows = noted(rows, ["a-1", "b-1"], "too_large");
  const { omit, notes } = historyImageOmission(rows, "turn");
  expect(omit).toBe(0);
  const shown = (extra: number) =>
    omitOlderHistoryImages(
      rows.map((row) => row.item),
      { omit: extra, notes },
    )
      .filter((item) => item.type === "function_call_result")
      .map((item) => {
        const [first] = item.output as Array<{ type: string; text?: string }>;
        return first!.text ?? first!.type;
      });
  expect(shown(0)).toEqual([
    '[An earlier image was omitted from the conversation to save context. To see it again, call view_image with path "/a/0.png"; it shows the file as it is now.]',
    '[The image content of this result was not shown: the request was too large. To see it, call view_image with path "/a/1.png" in a later step; it shows the file as it is now.]',
    "input_image",
    "[The image content of this result was not shown: the request was too large. If you still need it, get it in a later step without repeating an action.]",
    ...ones(4).map(() => "input_image"),
  ]);
  // The rule counts only what is still shown.
  expect(shown(1).filter((text) => text === "input_image")).toHaveLength(4);
  // Even when every remaining image must stay.
  expect(shown(99).filter((text) => text === "input_image")).toHaveLength(3);
});

test("a hidden recording frame says which call shows it, made directly or through tool_invoke", () => {
  const args = { recordingId: "rec-1", at: "12:31" };
  const [direct, invoked] = [
    step("a", ones(1), "recording_frames"),
    step("b", ones(1), "tool_invoke"),
  ];
  direct[0]!.item.arguments = JSON.stringify(args);
  invoked[0]!.item.arguments = JSON.stringify({ name: "recording_frames", arguments: args });
  const rows = noted([...direct, ...invoked], ["a-0", "b-0"], "too_large");
  const texts = omitOlderHistoryImages(
    rows.map((row) => row.item),
    historyImageOmission(rows, "turn"),
  )
    .filter((item) => item.type === "function_call_result")
    .map((item) => (item.output as Array<{ text?: string }>)[0]!.text);
  const expected =
    '[The image content of this result was not shown: the request was too large. To see these frames, call recording_frames with {"recordingId":"rec-1","at":"12:31"} in a later step.]';
  expect(texts).toEqual([expected, expected]);
});
