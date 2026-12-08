/**
 * History projection revision 1 (packages/contracts/src/prompt-epoch.ts).
 *
 * A prompt epoch records the history projection its requests used, and every
 * request of the epoch must project already-sent history the same way. This
 * pins what revision 1 produces for each provider wire from one stored
 * history, through the worker's own steps (older images left out, earlier
 * turns' tool output cleared, the provider projection).
 *
 * When this fails, the change projects items an epoch already sent
 * differently. Add a history projection revision, apply the change only to
 * epochs on that revision or later (`historyProjectionRevisionAtLeast`), and
 * keep this pin for revision 1.
 */
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { CURRENT_HISTORY_PROJECTION_REVISION } from "@opengeni/contracts";
import { projectHistoryForProvider } from "@opengeni/runtime";
import {
  historyImagesToOmitForTurn,
  omitOlderHistoryImages,
} from "../src/activities/retained-screenshots";
import {
  clearEarlierTurnToolOutputs,
  earlierTurnToolOutputsToClear,
} from "../src/activities/earlier-turn-tool-output";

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
  const providerHistory = projectHistoryForProvider(
    omitOlderHistoryImages(history, { omit: historyImagesToOmitForTurn(rows) }),
    api,
  ) as Item[];
  return clearEarlierTurnToolOutputs(providerHistory, earlierTurnToolOutputsToClear(rows));
}

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

describe("history projection revision 1", () => {
  test("is the current revision", () => {
    expect(CURRENT_HISTORY_PROJECTION_REVISION).toBe(1);
  });

  test("the pinned history exercises the worker's projection steps", () => {
    const text = JSON.stringify(projected("responses"));
    // Earlier turns' tool output is cleared and older screenshots left out.
    expect(text).toContain("is left out to save context");
    expect(text.split("data:image/png").length - 1).toBeLessThan(18);
  });

  for (const api of ["responses", "chat", "anthropic-messages"] as const) {
    test(`projects stored history for ${api} as epochs on revision 1 sent it`, () => {
      expect(sha256(projected(api))).toBe(PINNED[api]);
    });
  }
});

const PINNED: Record<"responses" | "chat" | "anthropic-messages", string> = {
  responses: "4ef3acf6cb331e4ffc22ce0cedea823c0dbfbc6606640d94c2bb89163da1ea44",
  chat: "6abe0cbfb5f819c68037267a44f3d7d459e7f34a460987bbf483aa221561865c",
  "anthropic-messages": "6abe0cbfb5f819c68037267a44f3d7d459e7f34a460987bbf483aa221561865c",
};
