import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  createDb,
  createSession,
  getSessionGoal,
  getSessionHistoryItems,
  getSessionTurn,
  initializeSessionStartAtomically,
  listSessionEvents,
  setSessionGoalStatusWithEvent,
  withSessionRlsActorContext,
} from "@opengeni/db";
import { enqueueSessionTurnForTest } from "@opengeni/db/session-turn-fixtures";
import { CONTINUATION_FAILED_GOAL_PAUSED_REASON } from "@opengeni/contracts";
import {
  createProductionAgentRuntime,
  prepareAgentTools,
  SAME_TOOL_FAILURE_LIMIT,
  TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS,
} from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { turnContentEvents } from "@opengeni/testing/assertions";
import { assistantMessage, functionCall, ScriptedModel } from "@opengeni/testing/scripted-model";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createActivityTestHarness } from "../src/activities";
import { TOOL_FAILURE_STOP_MESSAGE_ID } from "../src/activities/agent-turn/input-wait-reply";

// A turn whose tool calls keep failing, through the production worker turn
// (real PostgreSQL): the harness ends it with its own notice as the final
// answer and the model gets no further request. The active goal keeps going
// on its paced continuations, and pauses only after
// TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS stopped turns in a row. A turn whose
// failures are followed by a success runs to the model's own answer.

const FIRST_PARTY_URL = "http://127.0.0.1:8000/v1/workspaces/{workspaceId}/mcp";
const NOTICE =
  "Opengeni stopped this turn because the model kept calling the sandbox file publish tool and it failed 10 times in a row.";

describe("repeated failing tool calls stop the turn (production worker, PostgreSQL)", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("tool-failure-stop");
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
    publish: (call: number) => unknown,
  ) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "tool-failure-stop",
      accountExternalId: suffix,
      accountName: "Tool failure stop",
      workspaceExternalSource: "tool-failure-stop",
      workspaceExternalId: suffix,
      workspaceName: "Tool failure stop",
      subjectId: `user:${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const workspaceId = grant.workspaceId!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId,
      initialMessage: "Publish the report.",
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
      goal: { text: "Complete the request in this session's first message." },
    });
    let publishes = 0;
    let reads = 0;
    const mcpFetchImpl = async (_url: unknown, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const request = JSON.parse(String(init.body));
      if (request.id === undefined) return new Response(null, { status: 202 });
      let result: unknown;
      if (request.method === "initialize") {
        result = {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "first-party-fake", version: "1" },
        };
      } else if (request.method === "tools/list") {
        result = {
          tools: [
            {
              name: "sandbox_file_publish",
              inputSchema: {
                type: "object",
                properties: { path: { type: "string" } },
                required: ["path"],
              },
            },
            { name: "command_read", inputSchema: { type: "object", properties: {} } },
          ],
        };
      } else if (request.method === "tools/call") {
        if (request.params.name === "command_read") {
          reads += 1;
          result = { content: [{ type: "text", text: `state: running, read ${reads}` }] };
        } else {
          publishes += 1;
          result = publish(publishes);
        }
      } else {
        throw new Error(`unexpected MCP method ${request.method}`);
      }
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    };
    const model = new ScriptedModel(steps);
    const production = createProductionAgentRuntime({ model });
    const runtime = {
      ...production,
      generateSessionTitle: undefined,
      prepareTools: async (...args: Parameters<typeof prepareAgentTools>) =>
        await prepareAgentTools(args[0], args[1], {
          ...args[2],
          mcpFetchImpl: mcpFetchImpl as never,
        }),
    };
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-model",
        sandboxBackend: "none",
        lazyToolSearchEnabled: false,
        integrationsAllowPrivateNetworkTargets: true,
        mcpServers: [{ id: "opengeni", url: FIRST_PARTY_URL, cacheToolsList: false }],
      }),
      db: client.db,
      bus: new MemoryEventBus(),
      runtime,
    });
    const attempt = async () => {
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
      return {
        result,
        model,
        publishes,
        turn: await getSessionTurn(client.db, workspaceId, result.turnId),
        goal: await getSessionGoal(client.db, workspaceId, session.id),
        events: turnContentEvents(await listSessionEvents(client.db, workspaceId, session.id)),
        history: (await getSessionHistoryItems(client.db, workspaceId, session.id)).map(
          (row) => row.item,
        ),
      };
    };
    // Another message from the person, as a new turn of the same session.
    const next = async () => {
      const [trigger] = await appendSessionEvents(client.db, workspaceId, session.id, [
        { type: "user.message", payload: { text: "Try again." } },
      ]);
      await withSessionRlsActorContext({ subjectId: grant.subjectId }, () =>
        enqueueSessionTurnForTest(client.db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId: session.id,
          triggerEventId: trigger!.id,
          temporalWorkflowId: `session-${session.id}`,
          source: "user",
          prompt: "Try again.",
          resources: [],
          tools: [],
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          metadata: {},
          initiator: { kind: "subject", subjectId: grant.subjectId },
        }),
      );
      return await attempt();
    };
    // A person pauses the goal and resumes it.
    const pauseAndResumeGoal = async () => {
      await setSessionGoalStatusWithEvent(client.db, workspaceId, session.id, {
        status: "paused",
        pausedReason: "user_pause",
        event: { type: "goal.paused", actor: "api", reason: "user_pause" },
      });
      await setSessionGoalStatusWithEvent(client.db, workspaceId, session.id, {
        status: "active",
        event: { type: "goal.resumed", actor: "api" },
      });
    };
    return { ...(await attempt()), retry: attempt, next, pauseAndResumeGoal };
  }

  const failed = () => ({
    content: [{ type: "text", text: "File not found: ''" }],
    isError: true,
  });

  const publishSteps = (count: number, prefix: string) =>
    Array.from({ length: count }, (_, index) => ({
      output: [
        functionCall(
          "opengeni__sandbox_file_publish",
          { path: `r${index}.md` },
          `${prefix}${index}`,
        ),
      ],
    }));

  test("the harness's notice is the turn's answer and the goal keeps going", async () => {
    const actual = await run(
      [
        ...publishSteps(SAME_TOOL_FAILURE_LIMIT, "c"),
        { error: new Error("a stopped turn must never request another model step") },
      ],
      failed,
    );
    expect(actual.model.calls).toBe(SAME_TOOL_FAILURE_LIMIT);
    expect(actual.publishes).toBe(SAME_TOOL_FAILURE_LIMIT);
    expect(actual.turn?.status).toBe("completed");
    const messages = actual.events.filter((event) => event.type === "agent.message.completed");
    expect(messages.map((event) => event.payload)).toEqual([
      {
        text: NOTICE,
        messageId: expect.stringMatching(new RegExp(`^${TOOL_FAILURE_STOP_MESSAGE_ID}:`)),
        phase: "final_answer",
      },
    ]);
    expect(
      actual.events.filter((event) => event.type === "turn.completed").map((e) => e.payload),
    ).toEqual([{ output: NOTICE }]);
    // One stop (a short outage of one tool, say) does not pause the goal.
    expect(actual.goal?.status).toBe("active");
    expect(actual.events.filter((event) => event.type === "goal.paused")).toEqual([]);
    // The notice ends the turn in history too, so the next turn's model sees it.
    expect(actual.history.at(-1)).toMatchObject({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: NOTICE }],
    });
  }, 60_000);

  test(`the goal pauses after ${TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS} stopped turns in a row`, async () => {
    const turns = TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS;
    const actual = await run(
      Array.from({ length: turns }, (_, turn) => publishSteps(SAME_TOOL_FAILURE_LIMIT, `t${turn}-`))
        .flat()
        .concat([{ error: new Error("a stopped turn must never request another model step") }]),
      failed,
    );
    expect(actual.goal?.status).toBe("active");
    let latest = actual;
    for (let turn = 1; turn < turns; turn += 1) {
      latest = {
        ...(await actual.next()),
        retry: actual.retry,
        next: actual.next,
        pauseAndResumeGoal: actual.pauseAndResumeGoal,
      };
      expect(latest.turn?.status).toBe("completed");
      expect(latest.result.turnId).not.toBe(actual.result.turnId);
      expect(latest.goal?.status).toBe(turn === turns - 1 ? "paused" : "active");
    }
    expect(latest.model.calls).toBe(turns * SAME_TOOL_FAILURE_LIMIT);
    expect(latest.goal?.pausedReason).toBe(CONTINUATION_FAILED_GOAL_PAUSED_REASON);
    expect(latest.goal?.rationale).toStartWith(NOTICE);
    const paused = latest.events.filter((event) => event.type === "goal.paused");
    expect(paused.map((event) => (event.payload as { actor?: string }).actor)).toEqual(["system"]);
  }, 120_000);

  test("a turn that ends normally restarts the count", async () => {
    // Stopped, answered, stopped, stopped: three stops, but not in a row.
    const actual = await run(
      [
        ...publishSteps(SAME_TOOL_FAILURE_LIMIT, "a"),
        { output: [assistantMessage("Nothing to publish.")] },
        ...publishSteps(SAME_TOOL_FAILURE_LIMIT, "b"),
        ...publishSteps(SAME_TOOL_FAILURE_LIMIT, "c"),
        { error: new Error("a stopped turn must never request another model step") },
      ],
      failed,
    );
    const answered = await actual.next();
    expect(answered.turn?.status).toBe("completed");
    expect(answered.goal?.status).toBe("active");
    await actual.next();
    const stopped = await actual.next();
    expect(stopped.turn?.status).toBe("completed");
    expect(stopped.model.calls).toBe(3 * SAME_TOOL_FAILURE_LIMIT + 1);
    expect(stopped.goal?.status).toBe("active");
  }, 120_000);

  // Regression (round-2 review): turns stopped before the goal was last
  // resumed counted toward pausing it, so it paused on its first stop after.
  test("stopped turns before the goal was resumed don't count toward pausing it", async () => {
    const turns = TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS;
    const actual = await run(
      Array.from({ length: turns }, (_, turn) => publishSteps(SAME_TOOL_FAILURE_LIMIT, `r${turn}-`))
        .flat()
        .concat([{ error: new Error("a stopped turn must never request another model step") }]),
      failed,
    );
    for (let turn = 1; turn < turns - 1; turn += 1) await actual.next();
    await actual.pauseAndResumeGoal();
    const stopped = await actual.next();
    expect(stopped.turn?.status).toBe("completed");
    expect(stopped.model.calls).toBe(turns * SAME_TOOL_FAILURE_LIMIT);
    expect(stopped.goal?.status).toBe("active");
  }, 120_000);

  test("a replacement attempt keeps the failed calls its predecessor made", async () => {
    const firstAttemptFailures = 6;
    const publishStep = (index: number) => ({
      output: [
        functionCall("opengeni__sandbox_file_publish", { path: `r${index}.md` }, `c${index}`),
      ],
    });
    const actual = await run(
      [
        ...Array.from({ length: firstAttemptFailures }, (_, index) => publishStep(index)),
        { error: Object.assign(new Error("Service unavailable"), { status: 503 }) },
        ...Array.from({ length: SAME_TOOL_FAILURE_LIMIT - firstAttemptFailures }, (_, index) =>
          publishStep(firstAttemptFailures + index),
        ),
        { error: new Error("a stopped turn must never request another model step") },
      ],
      failed,
    );
    expect(actual.result.status).toBe("recovering");
    const retried = await actual.retry();
    expect(retried.result.turnId).toBe(actual.result.turnId);
    expect(retried.turn?.executionGeneration).toBe(2);
    expect(retried.turn?.status).toBe("completed");
    expect(retried.publishes).toBe(SAME_TOOL_FAILURE_LIMIT);
    expect(retried.model.calls).toBe(SAME_TOOL_FAILURE_LIMIT + 1);
    expect(
      retried.events.filter((event) => event.type === "turn.completed").map((e) => e.payload),
    ).toEqual([{ output: NOTICE }]);
    expect(retried.goal?.status).toBe("active");
  }, 60_000);

  test("a replacement attempt keeps responses with parallel failed calls", async () => {
    const firstAttemptResponses = SAME_TOOL_FAILURE_LIMIT - 1;
    // Three parallel failing publishes per response: more rows than responses.
    const parallelStep = (round: number) => ({
      output: [0, 1, 2].map((index) =>
        functionCall(
          "opengeni__sandbox_file_publish",
          { path: `r${round}-${index}.md` },
          `c${round}-${index}`,
        ),
      ),
    });
    const actual = await run(
      [
        ...Array.from({ length: firstAttemptResponses }, (_, round) => parallelStep(round)),
        { error: Object.assign(new Error("Service unavailable"), { status: 503 }) },
        parallelStep(firstAttemptResponses),
        { error: new Error("a stopped turn must never request another model step") },
      ],
      failed,
    );
    expect(actual.result.status).toBe("recovering");
    const retried = await actual.retry();
    expect(retried.result.turnId).toBe(actual.result.turnId);
    expect(retried.turn?.status).toBe("completed");
    expect(retried.publishes).toBe(3 * SAME_TOOL_FAILURE_LIMIT);
    expect(retried.model.calls).toBe(SAME_TOOL_FAILURE_LIMIT + 1);
    expect(
      retried.events.filter((event) => event.type === "turn.completed").map((e) => e.payload),
    ).toEqual([{ output: NOTICE }]);
  }, 60_000);

  test("polling and failures followed by a success run to the model's own answer", async () => {
    const actual = await run(
      [
        ...Array.from({ length: 15 }, (_, index) => ({
          output: [functionCall("opengeni__command_read", {}, `poll${index}`)],
        })),
        ...Array.from({ length: SAME_TOOL_FAILURE_LIMIT }, (_, index) => ({
          output: [
            functionCall("opengeni__sandbox_file_publish", { path: `r${index}.md` }, `p${index}`),
          ],
        })),
        { output: [assistantMessage("Published the report.")] },
      ],
      (call) =>
        call < SAME_TOOL_FAILURE_LIMIT
          ? failed()
          : { content: [{ type: "text", text: "Published." }] },
    );
    expect(actual.model.calls).toBe(15 + SAME_TOOL_FAILURE_LIMIT + 1);
    expect(actual.turn?.status).toBe("completed");
    expect(
      actual.events.filter((event) => event.type === "turn.completed").map((e) => e.payload),
    ).toEqual([{ output: "Published the report." }]);
    expect(actual.goal?.status).toBe("active");
  }, 60_000);
});
