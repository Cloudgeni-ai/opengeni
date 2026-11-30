import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  getSessionHistoryItems,
  initializeSessionStartAtomically,
  listInstalledAppDuties,
  listSessionEvents,
  getSessionTurn,
  sessionTurnPackageDutyFacts,
} from "@opengeni/db";
import { tool } from "@openai/agents";
import { z } from "zod";
import {
  createProductionAgentRuntime,
  PACKAGE_DUTY_FINISH_MARKER,
  PACKAGE_DUTY_START_MARKER,
} from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { turnContentEvents } from "@opengeni/testing/assertions";
import { assistantMessage, functionCall, ScriptedModel } from "@opengeni/testing/scripted-model";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createActivityTestHarness } from "../src/activities";
import {
  needsPackageDutyFinish,
  preparePackageDutyDelivery,
} from "../src/activities/agent-turn/package-duties";

const DUTIES = [
  {
    id: "show-work",
    collection: "posts",
    key: "s-{rootSessionId}",
    start: "status working, title, summary",
    finish: "status done, title, summary",
  },
];

describe("package duties in the working agent's turn (PostgreSQL)", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("package-duties");
    if (!acquired) throw new Error("Real PostgreSQL is required");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);
  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 60_000);

  async function run(
    steps: ConstructorParameters<typeof ScriptedModel>[0],
    options: { mode?: "off" | "injection" | null; duties?: unknown[]; goal?: boolean } = {},
  ) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "package-duties",
      accountExternalId: suffix,
      accountName: "Duties",
      workspaceExternalSource: "package-duties",
      workspaceExternalId: suffix,
      workspaceName: "Duties",
      subjectId: `user:${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const workspaceId = grant.workspaceId!;
    const mode = options.mode === undefined ? "injection" : options.mode;
    if (mode !== null) {
      await shared.admin`update workspaces set settings = settings || ${shared.admin.json({
        packageDuties: mode,
      })} where id = ${workspaceId}`;
    }
    const appId = crypto.randomUUID();
    await shared.admin`insert into workspace_artifacts
      (id, account_id, workspace_id, slug, title, created_by_subject_id)
      values (${appId}, ${grant.accountId}, ${workspaceId}, ${`board-${suffix}`}, 'Bulletin board', ${grant.subjectId})`;
    await shared.admin`insert into app_package_installs (account_id, workspace_id, artifact_id, duties)
      values (${grant.accountId}, ${workspaceId}, ${appId}, ${shared.admin.json(
        (options.duties ?? DUTIES) as never,
      )})`;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId,
      initialMessage: "Fix the bug.",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: grant.subjectId },
    });
    await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      clientEventId: `initial:${suffix}`,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
      goal: options.goal ? { text: "Fix the bug." } : null,
    });
    const model = new ScriptedModel(steps);
    const production = createProductionAgentRuntime({ model });
    const writes: unknown[] = [];
    const runtime = {
      ...production,
      buildAgent: (...args: Parameters<typeof production.buildAgent>) => {
        const agent = production.buildAgent(...args);
        agent.tools.push(
          tool({
            name: "apply_patch",
            description: "Edit files.",
            parameters: z.object({ patch: z.string() }),
            execute: async () => "Done.",
          }),
          tool({
            name: "opengeni__goal_complete",
            description: "Complete the goal.",
            parameters: z.object({ evidence: z.string(), reply: z.string().nullable() }),
            execute: async () => "Goal completed.",
          }),
          tool({
            name: "read_file",
            description: "Read a file.",
            parameters: z.object({ path: z.string() }),
            execute: async () => "contents",
          }),
          tool({
            name: "opengeni__app_data_write",
            description: "Write app records.",
            parameters: z.object({ siteId: z.string(), operations: z.array(z.any()) }),
            execute: async (written) => {
              writes.push(written);
              return '{"results":[{"ok":true}]}';
            },
          }),
        );
        return agent;
      },
    };
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-model",
        sandboxBackend: "none",
      }),
      db: client.db,
      bus: new MemoryEventBus(),
      runtime,
    });
    const result = await activities.runAgentTurn({
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (result.status === "unclaimed") throw new Error("Expected a claimed turn");
    const history = await getSessionHistoryItems(client.db, workspaceId, session.id);
    return {
      result,
      model,
      writes,
      appId,
      session,
      workspaceId,
      grant,
      turn: await getSessionTurn(client.db, workspaceId, result.turnId),
      historyText: JSON.stringify(history.map((row) => row.item)),
      events: turnContentEvents(await listSessionEvents(client.db, workspaceId, session.id)),
    };
  }

  const dutyFacts = (actual: {
    workspaceId: string;
    session: { id: string };
    result: { turnId: string };
  }) =>
    sessionTurnPackageDutyFacts(client.db, {
      workspaceId: actual.workspaceId,
      sessionId: actual.session.id,
      turnId: actual.result.turnId,
      startMarker: PACKAGE_DUTY_START_MARKER,
      finishMarker: PACKAGE_DUTY_FINISH_MARKER,
    });

  const write = (appId: string) =>
    functionCall("opengeni__app_data_write", {
      siteId: appId,
      operations: [{ op: "put", collection: "posts", key: "k", data: {} }],
    });

  test("a working turn gets the start note on its first change and one finish step", async () => {
    const actual = await run([
      { output: [functionCall("read_file", { path: "a.ts" })] },
      { output: [functionCall("apply_patch", { patch: "*** Update File: a.ts\n" })] },
      { output: [write("app")] },
      { output: [functionCall("apply_patch", { patch: "*** Update File: b.ts\n" })] },
      { outputText: "Fixed the bug in a.ts and b.ts." },
      { output: [write("app")] },
      { outputText: "" },
    ]);
    expect(actual.model.calls).toBe(7);
    expect(actual.turn?.status).toBe("completed");
    const inputs = actual.model.requests.map((request) => JSON.stringify(request.input));
    // Nothing before the first change; the note follows that change's result.
    expect(inputs[1]).not.toContain(PACKAGE_DUTY_START_MARKER);
    expect(inputs[2]).toContain(PACKAGE_DUTY_START_MARKER);
    expect(inputs[2]).toContain(`key s-${actual.session.id}`);
    expect(inputs[2]).toContain('app \\"Bulletin board\\"');
    // Exactly once per turn.
    expect(inputs[4]!.split(PACKAGE_DUTY_START_MARKER).length - 1).toBe(1);
    // The finish note comes only after the final answer, as one runtime message.
    expect(inputs[4]).not.toContain(PACKAGE_DUTY_FINISH_MARKER);
    expect(inputs[5]).toContain(PACKAGE_DUTY_FINISH_MARKER);
    expect(inputs[5]).toContain("files a.ts, b.ts");
    expect(inputs[6]!.split(PACKAGE_DUTY_FINISH_MARKER).length - 1).toBe(1);
    // The turn's answer is the one given before the record, not the short line.
    expect(actual.events.filter((e) => e.type === "turn.completed").map((e) => e.payload)).toEqual([
      { output: "Fixed the bug in a.ts and b.ts." },
    ]);
    expect(actual.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(actual.writes).toHaveLength(2);
    // The answer is the last visible message: the record step adds no text.
    expect(
      actual.events.filter((e) => e.type === "agent.message.completed").map((e) => e.payload.text),
    ).toEqual(["Fixed the bug in a.ts and b.ts."]);
    // A replacement attempt would see both notes given and recover the answer.
    expect(await dutyFacts(actual)).toEqual({
      startDelivered: true,
      finishDelivered: true,
      changed: true,
      answerBeforeFinish: { text: "Fixed the bug in a.ts and b.ts.", unpublished: false },
    });
  }, 90_000);

  test("a goal set without goal_set is claimed on its first change; the finish follows goal_complete", async () => {
    const actual = await run(
      [
        { output: [functionCall("apply_patch", { patch: "*** Update File: a.ts\n" })] },
        {
          output: [
            functionCall("opengeni__goal_complete", { evidence: "Tests pass.", reply: null }),
          ],
        },
        { output: [write("app")] },
        { outputText: "Fixed the bug." },
      ],
      { goal: true },
    );
    expect(actual.model.calls).toBe(4);
    const inputs = actual.model.requests.map((request) => JSON.stringify(request.input));
    expect(inputs[1]).toContain(PACKAGE_DUTY_START_MARKER);
    expect(inputs[2]).toContain(PACKAGE_DUTY_FINISH_MARKER);
    expect(inputs[2]).toContain("Then give your final answer.");
    // No second, Stop-hook style finish message.
    expect(inputs[3]!.split(PACKAGE_DUTY_FINISH_MARKER).length - 1).toBe(1);
    expect(actual.events.filter((e) => e.type === "turn.completed").map((e) => e.payload)).toEqual([
      { output: "Fixed the bug." },
    ]);
  }, 60_000);

  test("new work after the finish note makes the newest answer the turn's output", async () => {
    const actual = await run([
      { output: [functionCall("apply_patch", { patch: "*** Update File: a.ts\n" })] },
      { outputText: "Fixed a.ts." },
      { output: [functionCall("apply_patch", { patch: "*** Update File: b.ts\n" })] },
      { outputText: "Fixed a.ts and also b.ts." },
    ]);
    expect(actual.model.calls).toBe(4);
    expect(
      actual.events.filter((e) => e.type === "turn.completed").map((e) => e.payload.output),
    ).toEqual(["Fixed a.ts and also b.ts."]);
  }, 60_000);

  test("a question-only turn gets no note and no extra step", async () => {
    const actual = await run([
      { output: [functionCall("read_file", { path: "a.ts" })] },
      { outputText: "The bug is in a.ts." },
    ]);
    expect(actual.model.calls).toBe(2);
    expect(actual.historyText).not.toContain(PACKAGE_DUTY_START_MARKER);
    expect(actual.historyText).not.toContain(PACKAGE_DUTY_FINISH_MARKER);
    expect(await dutyFacts(actual)).toEqual({
      startDelivered: false,
      finishDelivered: false,
      changed: false,
      answerBeforeFinish: null,
    });
  }, 60_000);

  test("with the workspace switch off (or unset) nothing is injected", async () => {
    for (const mode of ["off", null] as const) {
      const actual = await run(
        [
          { output: [functionCall("apply_patch", { patch: "*** Update File: a.ts\n" })] },
          { outputText: "Fixed." },
        ],
        { mode },
      );
      expect(actual.model.calls).toBe(2);
      expect(actual.historyText).not.toContain("[Package duty");
    }
  }, 90_000);

  test("an installed app without duties injects nothing", async () => {
    const actual = await run(
      [
        { output: [functionCall("apply_patch", { patch: "*** Update File: a.ts\n" })] },
        { outputText: "Fixed." },
      ],
      { duties: [] },
    );
    expect(actual.model.calls).toBe(2);
    expect(actual.historyText).not.toContain("[Package duty");
  }, 60_000);

  test("an archived or someone else's Only me app is not read", async () => {
    const actual = await run([{ outputText: "Hi." }]);
    const viewer = { subjectId: actual.grant.subjectId };
    expect(await listInstalledAppDuties(client.db, actual.workspaceId, viewer)).toHaveLength(1);
    await shared.admin`update workspace_artifacts set visibility = 'user_private',
      owner_subject_id = 'user:someone-else' where id = ${actual.appId}`;
    expect(await listInstalledAppDuties(client.db, actual.workspaceId, viewer)).toHaveLength(0);
    await shared.admin`update workspace_artifacts set visibility = 'workspace_shared',
      owner_subject_id = null, status = 'archived' where id = ${actual.appId}`;
    expect(await listInstalledAppDuties(client.db, actual.workspaceId, viewer)).toHaveLength(0);
    // A malformed stored duty is dropped, never thrown on in a turn.
    await shared.admin`update workspace_artifacts set status = 'active' where id = ${actual.appId}`;
    await shared.admin`update app_package_installs set duties = ${shared.admin.json([
      { id: "bad", collection: "posts", key: "k", finish: 7 },
      DUTIES[0],
    ] as never)} where artifact_id = ${actual.appId}`;
    const [app] = await listInstalledAppDuties(client.db, actual.workspaceId, viewer);
    expect(app?.duties.map((duty) => duty.id)).toEqual(["show-work"]);
  }, 60_000);
});

describe("package duty gates without a database", () => {
  const unreachable = new Proxy(
    {},
    {
      get() {
        throw new Error("no database read expected");
      },
    },
  ) as never;
  const base = {
    db: unreachable,
    workspaceId: "w",
    sessionId: "s",
    rootSessionId: "s",
    turnId: "t",
    turnSource: "user",
    viewerSubjectId: null,
    webBaseUrl: null,
  };
  test("a worker chat and a maintenance turn get no duties, before any read", async () => {
    expect(await preparePackageDutyDelivery({ ...base, rootSessionId: "root" })).toBeNull();
    expect(await preparePackageDutyDelivery({ ...base, turnSource: "compaction" })).toBeNull();
  });
  test("the finish step needs work, an answer, no wait and no running goal", async () => {
    const { PackageDutyDelivery } = await import("@opengeni/runtime");
    const make = () =>
      new PackageDutyDelivery({
        apps: [{ appId: "a", title: "Board", duties: DUTIES }],
        context: { sessionId: "s", rootSessionId: "s", today: "2026-11-30" },
        goalActiveAtTurnStart: false,
      });
    const ok = {
      finalOutput: "Done.",
      inputWaitYielded: false,
      maintenance: false,
      goalStillActive: false,
    };
    const idle = make();
    expect(needsPackageDutyFinish({ ...ok, delivery: idle })).toBe(false);
    const worked = make();
    worked.noteWork();
    expect(needsPackageDutyFinish({ ...ok, delivery: worked })).toBe(true);
    expect(needsPackageDutyFinish({ ...ok, delivery: worked, finalOutput: " " })).toBe(false);
    expect(needsPackageDutyFinish({ ...ok, delivery: worked, inputWaitYielded: true })).toBe(false);
    expect(needsPackageDutyFinish({ ...ok, delivery: worked, goalStillActive: true })).toBe(false);
    expect(needsPackageDutyFinish({ ...ok, delivery: worked, maintenance: true })).toBe(false);
    worked.markFinishDelivered();
    expect(needsPackageDutyFinish({ ...ok, delivery: worked })).toBe(false);
    expect(needsPackageDutyFinish({ ...ok, delivery: null })).toBe(false);
  });
});

void assistantMessage;
