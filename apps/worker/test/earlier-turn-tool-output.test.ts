import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  PROMPT_CACHE_IDLE_GAP_MS,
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
  EARLIER_TURN_TOOL_OUTPUT_INLINE_MAX_BYTES,
  clearEarlierTurnToolOutputs,
  clearedToolOutputNote,
  earlierTurnToolOutputsToClear,
  readEarlierTurnToolOutput,
  type EarlierTurnToolOutputRow,
} from "../src/activities/earlier-turn-tool-output";
import { createTurnMediaArtifacts } from "../src/activities/agent-turn/media-artifacts";
import { turnInput } from "../src/activities/run-input";
import { maybeCompactContext } from "../src/activities/context-compaction";

const START = Date.parse("2026-12-01T10:00:00.000Z");
const KB = 1_024;

/** A chat's stored rows: each turn a message, then tool calls and their results. */
function chat(turns: Array<{ at: number; outputs: Array<number | unknown> }>) {
  const rows: EarlierTurnToolOutputRow[] = [];
  turns.forEach((turn, turnIndex) => {
    const turnId = `00000000-0000-4000-8000-${String(turnIndex + 1).padStart(12, "0")}`;
    let at = START + turn.at;
    const row = (item: Record<string, unknown>) => {
      rows.push({ id: crypto.randomUUID(), turnId, createdAt: new Date(at), item });
      at += 1_000;
    };
    row({ type: "message", role: "user", content: `Turn ${turnIndex + 1}` });
    turn.outputs.forEach((output, index) => {
      const callId = `call-${turnIndex + 1}-${index}`;
      row({ type: "function_call", callId, name: "exec_command", arguments: "{}" });
      row({
        type: "function_call_result",
        callId,
        name: "exec_command",
        status: "completed",
        output: typeof output === "number" ? { type: "text", text: "x".repeat(output) } : output,
      });
    });
  });
  return rows;
}

const MINUTE = 60_000;

describe("which earlier turns' outputs a turn clears", () => {
  test("nothing while turns follow closely", () => {
    const rows = chat([
      { at: 0, outputs: [20 * KB, 30 * KB] },
      { at: 2 * MINUTE, outputs: [20 * KB] },
      { at: 4 * MINUTE, outputs: [10 * KB] },
    ]);
    expect(earlierTurnToolOutputsToClear(rows).size).toBe(0);
  });

  test("every earlier turn's larger output at a turn after an idle gap", () => {
    const rows = chat([
      { at: 0, outputs: [20 * KB, 1 * KB] },
      { at: 2 * MINUTE, outputs: [30 * KB] },
      { at: 2 * MINUTE + PROMPT_CACHE_IDLE_GAP_MS + 10_000, outputs: [40 * KB] },
    ]);
    const plan = earlierTurnToolOutputsToClear(rows);
    // The small output stays; the current turn's own output stays.
    expect([...plan.keys()].sort()).toEqual(["call-1-0", "call-2-0"]);
    const result = rows.find((row) => row.item.callId === "call-2-0" && row.item.output)!;
    expect(plan.get("call-2-0")).toEqual({ resultId: result.id, bytes: 30 * KB });
  });

  test("catches up once earlier output piles past the inline budget", () => {
    const quick = (index: number) => ({ at: index * MINUTE, outputs: [40_000] });
    const rows = chat([quick(0), quick(1), quick(2), quick(3), quick(4)]);
    const upTo = (turn: number) => rows.filter((row) => Number(row.turnId!.slice(-1)) <= turn);
    // Turn four starts with 120,000 bytes inline: at the budget, not over it.
    expect(EARLIER_TURN_TOOL_OUTPUT_INLINE_MAX_BYTES).toBe(120_000);
    expect(earlierTurnToolOutputsToClear(upTo(4)).size).toBe(0);
    // Turn five would start with 160,000: everything before it clears.
    expect([...earlierTurnToolOutputsToClear(upTo(5)).keys()]).toEqual([
      "call-1-0",
      "call-2-0",
      "call-3-0",
      "call-4-0",
    ]);
  });

  test("a later turn reproduces an earlier turn's cleared set, so its prefix holds", () => {
    const rows = chat([
      { at: 0, outputs: [20 * KB] },
      { at: 10 * MINUTE, outputs: [20 * KB] },
      { at: 11 * MINUTE, outputs: [20 * KB] },
      { at: 12 * MINUTE, outputs: [20 * KB] },
    ]);
    const upTo = (turn: number) => rows.filter((row) => Number(row.turnId!.slice(-1)) <= turn);
    const second = earlierTurnToolOutputsToClear(upTo(2));
    const third = earlierTurnToolOutputsToClear(upTo(3));
    const fourth = earlierTurnToolOutputsToClear(upTo(4));
    expect([...second.keys()]).toEqual(["call-1-0"]);
    expect(third).toEqual(second);
    expect(fourth).toEqual(second);
    // The model history of turn three is the start of turn four's, byte for byte.
    const view = (plan: typeof second, turn: number) =>
      clearEarlierTurnToolOutputs(
        upTo(turn).map((row) => row.item),
        plan,
      );
    expect(
      JSON.stringify(view(fourth, 4)).startsWith(JSON.stringify(view(third, 3)).slice(0, -1)),
    ).toBe(true);
  });

  test("rows without a timestamp never start a cold turn", () => {
    const rows = chat([
      { at: 0, outputs: [20 * KB] },
      { at: 60 * MINUTE, outputs: [20 * KB] },
    ]).map(({ createdAt: _, ...row }) => row);
    expect(earlierTurnToolOutputsToClear(rows).size).toBe(0);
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
      { at: 30 * MINUTE, outputs: [] },
    ]);
    expect([...earlierTurnToolOutputsToClear(rows).keys()]).toEqual(["call-1-2"]);
  });
});

describe("the model's copy of a cleared output", () => {
  const cleared = { resultId: "11111111-1111-4111-8111-111111111111", bytes: 12_345 };
  const plan = new Map([["call", cleared]]);
  const note = clearedToolOutputNote(cleared);

  test("keeps the output's shape and names the read call", () => {
    const result = (output: unknown) => ({
      type: "function_call_result",
      callId: "call",
      name: "exec_command",
      status: "completed",
      output,
    });
    const [text, string, array, content, wire] = clearEarlierTurnToolOutputs(
      [
        result({ type: "text", text: "long" }),
        result("long"),
        result([{ type: "input_text", text: "long" }]),
        result({ isError: false, content: [{ type: "text", text: "long" }] }),
        { type: "function_call_output", call_id: "call", output: "long" },
      ],
      plan,
    );
    expect(text!.output).toEqual({ type: "text", text: note });
    expect(string!.output).toBe(note);
    expect(array!.output).toEqual([{ type: "input_text", text: note }]);
    expect(content!.output).toEqual({ isError: false, content: [{ type: "text", text: note }] });
    expect(wire!.output).toBe(note);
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
    { at: 40 * MINUTE, outputs: [] },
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
          payload: { text: "Turn 2" },
          occurredAt: "2026-12-01T10:40:00.000Z",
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

  async function session(history: Record<string, unknown>[]) {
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
    const ids = await db.withWorkspaceRls(client.db, workspaceId, async (scoped) =>
      (
        await scoped
          .insert(schema.sessionHistoryItems)
          .values(
            history.map((item, position) => ({
              accountId: grant.accountId,
              workspaceId,
              sessionId: created.id,
              position,
              item,
            })),
          )
          .returning({ id: schema.sessionHistoryItems.id })
      ).map((row) => row.id),
    );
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

  test("compaction projects the turn's history with the same cleared set", async () => {
    const scope = await session(HISTORY);
    const seen: unknown[] = [];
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
          seen.push(options.earlierTurnToolOutputs);
          return items;
        },
        codexCompactionMode: "portable",
        isCodexSubscriptionTurn: false,
      },
    ).catch(() => {});
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]).toBeInstanceOf(Map);
  }, 60_000);
});
