/**
 * History projection revision 1 (packages/contracts/src/prompt-epoch.ts).
 *
 * A prompt epoch records the history projection its requests used, and every
 * request of the epoch must project already-sent history the same way. This
 * pins what revision 1 produces for each provider wire from one stored
 * history, through the worker's own steps (older images left out, the
 * provider projection).
 *
 * When this fails, the change projects items an epoch already sent
 * differently. Add a history projection revision, apply the change only to
 * epochs on that revision or later (`historyProjectionRevisionAtLeast`), and
 * keep this pin for revision 1.
 */
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { CURRENT_HISTORY_PROJECTION_REVISION } from "@opengeni/contracts";
import type { SessionPromptEpoch } from "@opengeni/db";
import { projectHistoryForProvider } from "@opengeni/runtime";
import { replayedToolOutputTruncationTokens } from "../src/activities/agent-turn/prompt-epoch";
import {
  historyImagesToOmitForTurn,
  omitOlderHistoryImages,
} from "../src/activities/retained-screenshots/history-omission";

type Item = Record<string, unknown>;

const turn = (index: number) => `44444444-4444-4444-8444-${String(index).padStart(12, "0")}`;

/** A stored history covering the item kinds a session sends. */
function storedHistory() {
  const rows: Array<{ id: string; turnId: string; createdAt: Date; item: Item }> = [];
  let clock = Date.parse("2026-12-01T10:00:00.000Z");
  const add = (turnIndex: number, item: Item) => {
    rows.push({
      id: `abababab-abab-4bab-8bab-${String(rows.length + 1).padStart(12, "0")}`,
      turnId: turn(turnIndex),
      createdAt: new Date(clock),
      item,
    });
    clock += 60_000;
  };
  for (let index = 1; index <= 3; index++) {
    add(index, {
      type: "message",
      role: "developer",
      content: `<opengeni_skill_catalog>\nIndex ${index}.\n</opengeni_skill_catalog>`,
    });
    add(index, {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: `Question ${index}.` }],
    });
    add(index, {
      type: "reasoning",
      id: `rs_${index}`,
      content: [],
      providerData: { encryptedContent: `encrypted-${index}` },
    });
    add(index, {
      type: "function_call",
      callId: `call-read-${index}`,
      name: "exec_command",
      arguments: JSON.stringify({ cmd: `cat file-${index}` }),
      status: "completed",
    });
    add(index, {
      type: "function_call_result",
      callId: `call-read-${index}`,
      name: "exec_command",
      status: "completed",
      output: { type: "text", text: `line ${index}\n`.repeat(400) },
    });
    for (let shot = 0; shot < 6; shot++) {
      add(index, {
        type: "function_call",
        callId: `call-shot-${index}-${shot}`,
        name: "read_screen",
        arguments: "{}",
        status: "completed",
      });
      add(index, {
        type: "function_call_result",
        callId: `call-shot-${index}-${shot}`,
        name: "read_screen",
        status: "completed",
        output: `data:image/png;base64,${Buffer.from(`shot-${index}-${shot}`).toString("base64")}`,
      });
    }
    add(index, {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: `Answer ${index}.`, annotations: [] }],
    });
    clock += 40 * 60_000;
  }
  return rows;
}

function projected(api: "responses" | "chat" | "anthropic-messages") {
  const rows = storedHistory();
  const history = rows.map((row) => row.item);
  return projectHistoryForProvider(
    omitOlderHistoryImages(history, { omit: historyImagesToOmitForTurn(rows) }),
    api,
  ) as Item[];
}

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

describe("history projection revision 1", () => {
  test("projects items as revision 2 does; only the replayed output limit differs", async () => {
    expect(CURRENT_HISTORY_PROJECTION_REVISION).toBe(2);
    const limit = async (modelLimit: number, historyProjectionRevision: number | null) =>
      await replayedToolOutputTruncationTokens(modelLimit, {
        stored: async () =>
          historyProjectionRevision === null
            ? null
            : ({ historyProjectionRevision } as SessionPromptEpoch),
      });
    expect(await limit(40_000, 1)).toBe(25_000);
    expect(await limit(40_000, 2)).toBe(40_000);
    // No epoch yet: this request starts one on the current revision.
    expect(await limit(40_000, null)).toBe(40_000);
    // At or below the default the two are the same limit.
    expect(await limit(10_000, 1)).toBe(10_000);
    expect(await limit(25_000, 1)).toBe(25_000);
  });

  test("the pinned history exercises the worker's projection steps", () => {
    const text = JSON.stringify(projected("responses"));
    // Older screenshots are left out.
    expect(text.split("data:image/png").length - 1).toBeLessThan(18);
  });

  for (const api of ["responses", "chat", "anthropic-messages"] as const) {
    test(`projects stored history for ${api} as epochs on revision 1 sent it`, () => {
      expect(sha256(projected(api))).toBe(PINNED[api]);
    });
  }
});

const PINNED: Record<"responses" | "chat" | "anthropic-messages", string> = {
  responses: "3adce043bbb69d5c85746723e0fa03a4a252fc9369d8ba6ed73d60bdde25e6ed",
  chat: "176863b03e11baa9d099f7a22cee18c4afae327d6e969ad4eb58b4ad8591ec57",
  "anthropic-messages": "176863b03e11baa9d099f7a22cee18c4afae327d6e969ad4eb58b4ad8591ec57",
};
