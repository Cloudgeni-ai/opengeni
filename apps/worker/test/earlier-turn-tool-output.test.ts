import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  resolveWorkspaceAgentHumanInputEnabled,
  resolveWorkspaceEarlierTurnToolOutput,
  UpdateWorkspaceSettingsRequest,
} from "@opengeni/contracts";
import * as db from "@opengeni/db";
import * as schema from "@opengeni/db/schema";
import { prepareRunInput, type OpenGeniRuntime } from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  EARLIER_TURN_TOOL_OUTPUT_IDLE_GAP_MS,
  clearEarlierTurnToolOutputs,
  clearedToolOutputNote,
  effectiveEarlierTurnToolOutput,
  earlierTurnToolOutputsToClear,
  readEarlierTurnToolOutput,
  readStoredOrEarlierTurnToolOutput,
  type EarlierTurnToolOutputRow,
} from "../src/activities/earlier-turn-tool-output";
import { createTurnMediaArtifacts } from "../src/activities/agent-turn/media-artifacts";
import { turnInput } from "../src/activities/run-input";
import { maybeCompactContext } from "../src/activities/context-compaction";

const START = Date.parse("2026-12-01T10:00:00.000Z");
const KB = 1_024;

/** A chat's stored rows: each turn a message, then tool calls and their results. */
function chat(turns: Array<{ at: number; outputs: Array<number | unknown>; tool?: string }>) {
  const rows: EarlierTurnToolOutputRow[] = [];
  turns.forEach((turn, turnIndex) => {
    const turnId = `00000000-0000-4000-8000-${String(turnIndex + 1).padStart(12, "0")}`;
    let at = START + turn.at;
    const row = (item: Record<string, unknown>) => {
      rows.push({ id: crypto.randomUUID(), turnId, createdAt: new Date(at), item });
      at += 1_000;
    };
    row({ type: "message", role: "user", content: `Turn ${turnIndex + 1}` });
    const name = turn.tool ?? "exec_command";
    turn.outputs.forEach((output, index) => {
      const callId = `call-${turnIndex + 1}-${index}`;
      row({ type: "function_call", callId, name, arguments: "{}" });
      row({
        type: "function_call_result",
        callId,
        name,
        status: "completed",
        output: typeof output === "number" ? { type: "text", text: "x".repeat(output) } : output,
      });
    });
  });
  return rows;
}

const MINUTE = 60_000;
const COLD = EARLIER_TURN_TOOL_OUTPUT_IDLE_GAP_MS + 10_000;
const upTo = (rows: EarlierTurnToolOutputRow[], turn: number) =>
  rows.filter((row) => Number(row.turnId!.slice(-2)) <= turn);

describe("which earlier turns' outputs a turn clears", () => {
  test("nothing while turns follow closely, however much piles up", () => {
    // Gaps the provider's cache may still span: a rewrite would cost more than it saves.
    const quick = (index: number) => ({ at: index * 20 * MINUTE, outputs: [60 * KB, 60 * KB] });
    const rows = chat([quick(0), quick(1), quick(2), quick(3), quick(4), quick(5)]);
    expect(EARLIER_TURN_TOOL_OUTPUT_IDLE_GAP_MS).toBe(30 * MINUTE);
    expect(earlierTurnToolOutputsToClear(rows).size).toBe(0);
  });

  test("larger outputs older than the previous turn, at a turn after an idle gap", () => {
    const rows = chat([
      { at: 0, outputs: [20 * KB, 1 * KB] },
      { at: 2 * MINUTE, outputs: [30 * KB] },
      { at: 2 * MINUTE + COLD, outputs: [40 * KB] },
    ]);
    const plan = earlierTurnToolOutputsToClear(rows);
    // The small output stays; the previous and the current turn's outputs stay.
    expect([...plan.keys()]).toEqual(["call-1-0"]);
    const result = rows.find((row) => row.item.callId === "call-1-0" && row.item.output)!;
    expect(plan.get("call-1-0")).toEqual({ resultId: result.id, bytes: 20 * KB });
  });

  test("the turn that just ended stays whole", () => {
    // A Steer or goal continuation right after a heavy turn is a new turn.
    const rows = chat([
      { at: 0, outputs: [60 * KB, 70 * KB] },
      { at: 30_000, outputs: [] },
    ]);
    expect(earlierTurnToolOutputsToClear(rows).size).toBe(0);
    // So is the turn before a long pause.
    const after = chat([
      { at: 0, outputs: [10 * KB] },
      { at: MINUTE, outputs: [200 * KB] },
      { at: MINUTE + COLD, outputs: [] },
    ]);
    expect([...earlierTurnToolOutputsToClear(after).keys()]).toEqual(["call-1-0"]);
  });

  test("a later turn reproduces an earlier turn's cleared set, so its prefix holds", () => {
    const rows = chat([
      { at: 0, outputs: [20 * KB] },
      { at: MINUTE, outputs: [20 * KB] },
      { at: MINUTE + COLD, outputs: [20 * KB] },
      { at: 2 * MINUTE + COLD, outputs: [20 * KB] },
      { at: 3 * MINUTE + COLD, outputs: [20 * KB] },
    ]);
    const third = earlierTurnToolOutputsToClear(upTo(rows, 3));
    const fourth = earlierTurnToolOutputsToClear(upTo(rows, 4));
    const fifth = earlierTurnToolOutputsToClear(upTo(rows, 5));
    expect([...third.keys()]).toEqual(["call-1-0"]);
    expect(fourth).toEqual(third);
    expect(fifth).toEqual(third);
    // The model history of turn four is the start of turn five's, byte for byte.
    const view = (plan: typeof third, turn: number) =>
      clearEarlierTurnToolOutputs(
        upTo(rows, turn).map((row) => row.item),
        plan,
      );
    expect(
      JSON.stringify(view(fifth, 5)).startsWith(JSON.stringify(view(fourth, 4)).slice(0, -1)),
    ).toBe(true);
  });

  test("rows without a timestamp never start a cold turn", () => {
    const rows = chat([
      { at: 0, outputs: [20 * KB] },
      { at: MINUTE, outputs: [20 * KB] },
      { at: 60 * MINUTE, outputs: [] },
    ]).map(({ createdAt: _, ...row }) => row);
    expect(earlierTurnToolOutputsToClear(rows).size).toBe(0);
  });

  test("Skill text and tool-search results always stay", () => {
    const rows = chat([
      { at: 0, outputs: [20 * KB], tool: "skill_read" },
      { at: MINUTE, outputs: [20 * KB], tool: "tool_search" },
      { at: 2 * MINUTE, outputs: [20 * KB], tool: "exec_command" },
      { at: 3 * MINUTE, outputs: [] },
      { at: 3 * MINUTE + COLD, outputs: [] },
    ]);
    expect([...earlierTurnToolOutputsToClear(rows).keys()]).toEqual(["call-3-0"]);
  });

  test("a repeated call id names the first result, the one the history keeps", () => {
    const rows = chat([
      { at: 0, outputs: [20 * KB, 30 * KB] },
      { at: MINUTE, outputs: [] },
      { at: MINUTE + COLD, outputs: [] },
    ]);
    const duplicate = rows.find((row) => row.item.callId === "call-1-1" && row.item.output)!;
    duplicate.item = { ...duplicate.item, callId: "call-1-0" };
    const first = rows.find((row) => row.item.callId === "call-1-0" && row.item.output)!;
    const plan = earlierTurnToolOutputsToClear(rows);
    expect([...plan.entries()]).toEqual([["call-1-0", { resultId: first.id, bytes: 20 * KB }]]);
    const projected = clearEarlierTurnToolOutputs(
      rows.map((row) => row.item),
      plan,
    );
    // Only the first result becomes the note; the history sanitizer drops the second.
    expect(JSON.stringify(projected).split("is left out to save context").length).toBe(2);
  });

  test("a call id a later turn reuses is never cleared", () => {
    // Call ids are unique only within a turn; the later turn's result must stay whole.
    const rows = chat([
      { at: 0, outputs: [20 * KB, 20 * KB] },
      { at: MINUTE, outputs: [] },
      { at: MINUTE + COLD, outputs: [20 * KB] },
    ]);
    const reused = rows.filter((row) => row.item.callId === "call-3-0");
    for (const row of reused) row.item = { ...row.item, callId: "call-1-0" };
    expect([...earlierTurnToolOutputsToClear(rows).keys()]).toEqual(["call-1-1"]);
  });

  test("results with an image or a file are never cleared", () => {
    const rows = chat([
      {
        at: 0,
        outputs: [
          [
            { type: "input_text", text: "y".repeat(10 * KB) },
            { type: "input_image", image: "data:image/png;base64,AAAA" },
          ],
          { type: "file", file: { data: "z".repeat(10 * KB), filename: "a.pdf" } },
          "plain ".repeat(1_000),
        ],
      },
      { at: MINUTE, outputs: [] },
      { at: MINUTE + COLD, outputs: [] },
    ]);
    expect([...earlierTurnToolOutputsToClear(rows).keys()]).toEqual(["call-1-2"]);
  });
});

describe("the model's copy of a cleared output", () => {
  const cleared = { resultId: "11111111-1111-4111-8111-111111111111", bytes: 12_345 };
  const plan = new Map([["call", cleared]]);
  const note = clearedToolOutputNote(cleared);

  test("keeps the output's shape and names the read call", () => {
    const result = (callId: string, output: unknown) => ({
      type: "function_call_result",
      callId,
      name: "exec_command",
      status: "completed",
      output,
    });
    const [text, string, array, content, wire, structured] = clearEarlierTurnToolOutputs(
      [
        result("call", { type: "text", text: "long" }),
        result("call-a", "long"),
        result("call-b", [{ type: "input_text", text: "long" }]),
        result("call-c", { isError: false, content: [{ type: "text", text: "long" }] }),
        { type: "function_call_output", call_id: "call-d", output: "long" },
        result("call-e", {
          content: [{ type: "text", text: "long" }],
          structuredContent: { rows: "long" },
        }),
      ],
      new Map(
        ["call", "call-a", "call-b", "call-c", "call-d", "call-e"].map((id) => [id, cleared]),
      ),
    );
    expect(text!.output).toEqual({ type: "text", text: note });
    expect(string!.output).toBe(note);
    expect(array!.output).toEqual([{ type: "input_text", text: note }]);
    expect(content!.output).toEqual({ isError: false, content: [{ type: "text", text: note }] });
    expect(wire!.output).toBe(note);
    expect(structured!.output).toEqual({ content: [{ type: "text", text: note }] });
    expect(note).toContain(`tool_result_read {"resultId":"${cleared.resultId}"}`);
    expect(note).toContain("12345 bytes");
  });

  test("leaves calls, messages and unplanned results alone", () => {
    const history = [
      { type: "function_call", callId: "call", name: "exec_command", arguments: "{}" },
      { type: "function_call_result", callId: "other", output: "kept" },
      { type: "message", role: "user", content: "hi" },
    ];
    expect(clearEarlierTurnToolOutputs(history, plan)).toBe(history);
  });
});

describe("the workspace setting", () => {
  test("is off unless the workspace or the deployment turns it on", () => {
    expect(resolveWorkspaceEarlierTurnToolOutput({}, "keep")).toBe("keep");
    expect(resolveWorkspaceEarlierTurnToolOutput(null, "keep")).toBe("keep");
    expect(resolveWorkspaceEarlierTurnToolOutput({ earlierTurnToolOutput: null }, "clear")).toBe(
      "clear",
    );
    expect(resolveWorkspaceEarlierTurnToolOutput({ earlierTurnToolOutput: "clear" }, "keep")).toBe(
      "clear",
    );
    expect(resolveWorkspaceEarlierTurnToolOutput({ earlierTurnToolOutput: "keep" }, "clear")).toBe(
      "keep",
    );
  });

  test("an unknown value never fails the rest of the settings", () => {
    const settings = { earlierTurnToolOutput: "summarize", agentHumanInputEnabled: false };
    expect(resolveWorkspaceEarlierTurnToolOutput(settings, "keep")).toBe("keep");
    expect(resolveWorkspaceAgentHumanInputEnabled(settings)).toBe(false);
    const parsed = UpdateWorkspaceSettingsRequest.safeParse({ earlierTurnToolOutput: "clear" });
    expect(parsed.success).toBe(true);
    expect(UpdateWorkspaceSettingsRequest.safeParse({ earlierTurnToolOutput: "x" }).success).toBe(
      false,
    );
  });

  test("an unreadable unrelated setting never changes the workspace's choice", () => {
    const settings = { earlierTurnToolOutput: "keep", maxNestedAgentDepth: "deep" };
    expect(resolveWorkspaceEarlierTurnToolOutput(settings, "clear")).toBe("keep");
  });

  test("clears only in sessions whose every request carries tool_result_read", () => {
    expect(effectiveEarlierTurnToolOutput("clear", 2)).toBe("clear");
    expect(effectiveEarlierTurnToolOutput("clear", 3)).toBe("clear");
    // Older sessions have no reader in every request, so the note's call could fail.
    expect(effectiveEarlierTurnToolOutput("clear", 1)).toBe("keep");
    expect(effectiveEarlierTurnToolOutput("clear", 0)).toBe("keep");
    expect(effectiveEarlierTurnToolOutput("clear", null)).toBe("keep");
    expect(effectiveEarlierTurnToolOutput("keep", 2)).toBe("keep");
  });
});

function media(mode: "keep" | "clear") {
  const artifacts = createTurnMediaArtifacts({
    getModelRunSettings: () => testSettings({ earlierTurnToolOutput: mode }),
  } as unknown as Parameters<typeof createTurnMediaArtifacts>[0]);
  artifacts.modelCanReceiveRetainedSessionImages = false;
  return artifacts;
}

describe("a turn's model input", () => {
  const rows = chat([
    { at: 0, outputs: [20 * KB] },
    { at: MINUTE, outputs: [] },
    { at: MINUTE + COLD, outputs: [] },
  ]).map((row, position) => ({ ...row, position, providerArtifactInvalidatedAt: null }));
  const currentTurn = rows.at(-1)!.turnId!;

  async function input(mode: "keep" | "clear") {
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
          payload: { text: "Turn 3" },
          occurredAt: new Date(START + MINUTE + COLD).toISOString(),
        },
        {
          turnId: currentTurn,
          providerApi: "responses",
          fileAuthority: { accountId: crypto.randomUUID(), subjectId: null },
          materializeModelHistory: media(mode).materializeScreenshotHistory,
          loadActiveHistory: async () => ({
            items: rows as db.ActiveSessionHistoryRow[],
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

  test("clears an earlier turn's output after an idle gap where the workspace opted in", async () => {
    const sent = await input("clear");
    expect(sent).not.toContain("x".repeat(1_000));
    expect(sent).toContain("is left out to save context");
    expect(sent).toContain(rows.find((row) => row.item.output)!.id);
  });

  test("keeps it by default", async () => {
    const sent = await input("keep");
    expect(sent).toContain("x".repeat(20 * KB));
    expect(sent).not.toContain("is left out to save context");
  });
});

describe("compaction and the reader", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof db.createDb>;
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("earlier-turn-tool-output");
    if (!acquired) throw new Error("PostgreSQL test database unavailable");
    shared = acquired;
    client = db.createDb(shared.appUrl);
  }, 180_000);
  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 60_000);

  async function session(history: Record<string, unknown>[], turnStarts: number[] = []) {
    const suffix = crypto.randomUUID();
    const access = await db.bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Earlier output",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Earlier output",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const workspaceId = grant.workspaceId!;
    const created = await db.createSession(client.db, {
      accountId: grant.accountId,
      workspaceId,
      initialMessage: "",
      resources: [],
      metadata: {},
      model: "scripted-compactor",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const ids = await db.withWorkspaceRls(client.db, workspaceId, async (scoped) => {
      // One turn per start time; each history row belongs to the latest turn
      // that started at or before its position (see `turnStarts` per row below).
      const turns = [];
      for (const [position] of turnStarts.entries()) {
        const [turn] = await scoped
          .insert(schema.sessionTurns)
          .values({
            accountId: grant.accountId,
            workspaceId,
            sessionId: created.id,
            triggerEventId: crypto.randomUUID(),
            temporalWorkflowId: `session-${created.id}`,
            status: "completed",
            source: "user",
            prompt: `Turn ${position + 1}`,
            position,
            resources: [],
            tools: [],
            model: "scripted-compactor",
            reasoningEffort: "medium",
            latencyMode: "standard",
            sandboxBackend: "none",
          })
          .returning({ id: schema.sessionTurns.id });
        turns.push(turn!.id);
      }
      let turn = -1;
      return (
        await scoped
          .insert(schema.sessionHistoryItems)
          .values(
            history.map((item, position) => {
              if (turns.length > 0 && item.type === "message" && item.role === "user") turn += 1;
              return {
                accountId: grant.accountId,
                workspaceId,
                sessionId: created.id,
                position,
                item,
                ...(turns.length > 0
                  ? {
                      turnId: turns[turn]!,
                      createdAt: new Date(START + turnStarts[turn]! + position * 1_000),
                    }
                  : {}),
              };
            }),
          )
          .returning({ id: schema.sessionHistoryItems.id })
      ).map((row) => row.id);
    });
    return { accountId: grant.accountId, workspaceId, sessionId: created.id, ids };
  }

  const LONG = "diff --git a/x b/x\n".repeat(500);
  const HISTORY = [
    { type: "message", role: "user", content: "Review it." },
    { type: "function_call", callId: "call-diff", name: "exec_command", arguments: "{}" },
    {
      type: "function_call_result",
      callId: "call-diff",
      name: "exec_command",
      status: "completed",
      output: { type: "text", text: LONG },
    },
  ];

  test("tool_result_read returns a cleared output exactly, only within its own session", async () => {
    const own = await session(HISTORY);
    const other = await session(HISTORY);
    const read = (scope: typeof own, resultId: string) =>
      readEarlierTurnToolOutput(client.db, { ...scope, resultId });
    expect((await read(own, own.ids[2]!))?.toString("utf8")).toBe(LONG);
    // Not a tool result, another session's row, or no row at all.
    expect(await read(own, own.ids[0]!)).toBeNull();
    expect(await read(own, other.ids[2]!)).toBeNull();
    expect(await read(own, crypto.randomUUID())).toBeNull();
  }, 60_000);

  test("tool_result_read falls back from the large-result store to the history row", async () => {
    const own = await session(HISTORY);
    const storedId = crypto.randomUUID();
    const read = readStoredOrEarlierTurnToolOutput(
      async (resultId) => (resultId === storedId ? Buffer.from("stored") : null),
      client.db,
      own,
    );
    expect((await read(storedId))?.toString("utf8")).toBe("stored");
    expect((await read(own.ids[2]!))?.toString("utf8")).toBe(LONG);
    expect(await read(crypto.randomUUID())).toBeNull();
  }, 60_000);

  test("compaction sees the turn's cleared copy, so it reads the same cache", async () => {
    const followUp = (turn: string) => [
      { type: "message", role: "user", content: turn },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] },
    ];
    const scope = await session(
      [...HISTORY, ...followUp("Thanks."), ...followUp("Review it again.")],
      [0, MINUTE, MINUTE + COLD],
    );
    const projected: string[] = [];
    const artifacts = media("clear");
    // Over the threshold, so it projects the history; the unclaimed turn
    // then fences the compaction itself, which this case does not need.
    await maybeCompactContext(
      client.db,
      testSettings({ contextWindowTokens: 250_000 }),
      {
        ...scope,
        turnId: crypto.randomUUID(),
        executionGeneration: 1,
        attemptId: crypto.randomUUID(),
      },
      10_000_000,
      async () => "Reviewed.",
      {
        materializeHistory: async (items, options) => {
          const view = await artifacts.materializeScreenshotHistory(items, options);
          projected.push(JSON.stringify(view));
          return view;
        },
        codexCompactionMode: "portable",
        isCodexSubscriptionTurn: false,
      },
    ).catch((error: unknown) => {
      // Only the expected fence of the unclaimed turn may stop it.
      if (projected.length === 0) throw error;
    });
    expect(projected.length).toBeGreaterThan(0);
    expect(projected[0]).not.toContain(LONG.slice(0, 2_000));
    expect(projected[0]).toContain(`tool_result_read {\\"resultId\\":\\"${scope.ids[2]}\\"}`);
  }, 60_000);
});
