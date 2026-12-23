import { DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS } from "@opengeni/codex";
import { describe, expect, spyOn, test } from "bun:test";
import * as db from "@opengeni/db";
import { prepareRunInput, type OpenGeniRuntime } from "@opengeni/runtime";
import { testSettings } from "@opengeni/testing/settings";
import { createTurnMediaArtifacts } from "../src/activities/agent-turn/media-artifacts";
import { turnInput } from "../src/activities/run-input";

// The retired `earlierTurnToolOutput` workspace setting: callers may still send
// it and stored values stay, but the model's copy of a chat never changes.

const START = Date.parse("2026-12-01T10:00:00.000Z");
const MINUTE = 60_000;
const KB = 1_024;

/** A chat's active rows: each turn a user message, then tool calls and their results. */
function chat(turns: Array<{ at: number; outputs: number[] }>) {
  const rows: Array<Record<string, unknown>> = [];
  turns.forEach((turn, turnIndex) => {
    const turnId = `00000000-0000-4000-8000-${String(turnIndex + 1).padStart(12, "0")}`;
    let at = START + turn.at;
    const row = (item: Record<string, unknown>) => {
      rows.push({
        id: crypto.randomUUID(),
        turnId,
        createdAt: new Date(at),
        position: rows.length,
        providerArtifactInvalidatedAt: null,
        item,
      });
      at += 1_000;
    };
    row({ type: "message", role: "user", content: `Turn ${turnIndex + 1}` });
    turn.outputs.forEach((bytes, index) => {
      const callId = `call-${turnIndex + 1}-${index}`;
      row({ type: "function_call", callId, name: "exec_command", arguments: "{}" });
      row({
        type: "function_call_result",
        callId,
        name: "exec_command",
        status: "completed",
        // A distinct letter per output, so each one is found only whole.
        output: { type: "text", text: "abcdefgh"[turnIndex * 2 + index]!.repeat(bytes) },
      });
    });
  });
  return rows;
}

// Large earlier outputs, then a turn after an idle gap well past any cache
// lifetime: the case the retired setting cleared.
const rows = chat([
  { at: 0, outputs: [40 * KB, 30 * KB] },
  { at: 2 * MINUTE, outputs: [60 * KB] },
  { at: 3 * MINUTE, outputs: [] },
  { at: 3 * MINUTE + 90 * MINUTE, outputs: [] },
]);

async function modelInput(runSettings: Record<string, unknown>) {
  const media = createTurnMediaArtifacts({
    getModelRunSettings: () => ({ ...testSettings(), ...runSettings }),
  } as unknown as Parameters<typeof createTurnMediaArtifacts>[0]);
  media.modelCanReceiveRetainedSessionImages = false;
  const updates = spyOn(db, "listSessionSystemUpdatesForTurn").mockResolvedValue([]);
  const envelope = spyOn(db, "getSandboxSessionEnvelope").mockResolvedValue(null);
  try {
    const prepared = await turnInput(
      {} as db.Database,
      {
        prepareInput: async (agent, request) => await prepareRunInput(agent, request),
      } as OpenGeniRuntime,
      {},
      {
        id: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        sessionId: crypto.randomUUID(),
        sequence: 2,
        type: "user.message",
        payload: { text: "Turn 4" },
        occurredAt: new Date(START + 93 * MINUTE).toISOString(),
      },
      {
        toolOutputTruncationTokens: DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS,
        turnId: rows.at(-1)!.turnId as string,
        providerApi: "responses",
        fileAuthority: { accountId: crypto.randomUUID(), subjectId: null },
        materializeModelHistory: media.materializeScreenshotHistory,
        loadActiveHistory: async () => ({
          items: rows as unknown as db.ActiveSessionHistoryRow[],
          footprint: { jsonBytes: 0, rows: rows.length, jsonNodes: 0, jsonProperties: 0 },
          recovery: null,
        }),
      },
    );
    return JSON.stringify(prepared.input.input);
  } finally {
    updates.mockRestore();
    envelope.mockRestore();
  }
}

describe("the retired earlierTurnToolOutput setting", () => {
  test("earlier turns' outputs reach the model whole after an idle gap", async () => {
    const unset = await modelInput({});
    // The regression guard: #8559 cleared these outputs here, behind a note.
    expect(unset).toContain("a".repeat(40 * KB));
    expect(unset).toContain("b".repeat(30 * KB));
    expect(unset).toContain("c".repeat(60 * KB));
    expect(unset).not.toContain("is left out to save context");
    // A run setting an older worker would have carried changes nothing.
    expect(await modelInput({ earlierTurnToolOutput: "clear" })).toBe(unset);
    expect(await modelInput({ earlierTurnToolOutput: "keep" })).toBe(unset);
  });
});
