import { describe, expect, test } from "bun:test";
import { toolResultPictures } from "../src/timeline-model";
import type { ToolCallItem } from "../src/timeline/types";

const receipt = {
  available: true,
  artifactId: "11111111-1111-4111-8111-111111111111",
  kind: "computer_screenshot",
  contentType: "image/png",
  originalBytes: 4,
  sha256: "a".repeat(64),
  dimensions: { width: 2, height: 1 },
  retention: { policy: "session_screenshot", expiresAt: "2026-09-04T00:00:00.000Z" },
};
const expired = { available: false, artifactId: receipt.artifactId, reason: "expired" };
const words = { type: "text", text: "Page title" };

function call(name: string, output: unknown, more: Partial<ToolCallItem> = {}): ToolCallItem {
  return {
    kind: "tool-call",
    id: "tool-1",
    callId: "call-1",
    name,
    arguments: {},
    output,
    status: "complete",
    ...more,
  } as ToolCallItem;
}

describe("the pictures a tool returned", () => {
  test("are taken out of a result that has text too", () => {
    const found = toolResultPictures(call("docs__read_page", { content: [words, receipt] }));
    expect(found.pictures as unknown[]).toEqual([receipt]);
    expect(found.item.output).toEqual({ content: [words] });
  });

  test("leave no output when the result is only the picture, also as JSON text", () => {
    for (const output of [receipt, JSON.stringify(receipt)]) {
      const found = toolResultPictures(call("computer_screenshot", output));
      expect(found.pictures as unknown[]).toEqual([receipt]);
      expect(found.item.output).toBeUndefined();
    }
  });

  test("leave no output when they were all the result held", () => {
    for (const output of [
      { content: [receipt] },
      { content: [receipt, receipt], isError: false },
      JSON.stringify({ content: [receipt] }),
    ])
      expect(toolResultPictures(call("docs__read_page", output)).item.output).toBeUndefined();
    const gone = toolResultPictures(call("computer_screenshot", { content: [expired] }));
    expect(gone.item.output).toBeUndefined();
    // Anything the tool also said stays.
    for (const more of [{ isError: true }, { structuredContent: { page: 2 } }]) {
      const found = toolResultPictures(call("docs__read_page", { content: [receipt], ...more }));
      expect(found.item.output).toEqual({ content: [], ...more });
    }
  });

  test("a screenshot that is no longer kept says so and leaves the rest", () => {
    for (const output of [expired, JSON.stringify(expired)]) {
      const found = toolResultPictures(call("browser_screenshot", output));
      expect(found).toMatchObject({ pictures: [], gone: true });
      expect(found.item.output).toBeUndefined();
    }
    const mixed = toolResultPictures(
      call("x__cua_get_desktop_state", { content: [words, expired] }),
    );
    expect(mixed.gone).toBe(true);
    expect(mixed.item.output).toEqual({ content: [words] });
    const invoked = toolResultPictures(
      call("tool_invoke", expired, { arguments: { name: "x__computer_observe", arguments: {} } }),
    );
    expect(invoked.gone).toBe(true);
  });

  test("another tool's answer about a missing file stays as it is", () => {
    const item = call("files__lookup", expired);
    expect(toolResultPictures(item)).toEqual({ pictures: [], gone: false, item });
  });

  test("a call without pictures, or still running, is unchanged", () => {
    const text = call("exec_command", "done");
    expect(toolResultPictures(text).item).toBe(text);
    const running = call("computer_screenshot", undefined, { status: "running" });
    expect(toolResultPictures(running)).toEqual({ pictures: [], gone: false, item: running });
  });
});
