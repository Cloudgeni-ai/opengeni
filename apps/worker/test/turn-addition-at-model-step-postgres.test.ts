import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { tool, type Model, type ModelRequest } from "@openai/agents";
import { TurnExecutionPolicyV1 } from "@opengeni/contracts";
import * as opengeniDb from "@opengeni/db";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { ScriptedModel, functionCall, assistantMessage } from "@opengeni/testing/scripted-model";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  getActiveSessionHistoryItemsPaged,
  initializeSessionStartAtomically,
  listSessionEvents,
  submitHumanPromptInTransaction,
  withWorkspaceSessionActivityRls,
} from "@opengeni/db";
import { createProductionAgentRuntime, type OpenGeniRuntime } from "@opengeni/runtime";
import { createActivityTestHarness } from "../src/activities";

// A message sent with `add_or_send` to a busy chat joins the running turn at
// its next model-step boundary: the step in flight finishes, the message is
// appended to the history after it, and the same turn continues and answers
// it. Nothing is superseded or cut off. Real worker turn path, real
// PostgreSQL in the production RLS posture, and the real SDK call flow with an
// offline ScriptedModel. No provider, network or paid model.
setDefaultTimeout(120_000);
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("turn-addition-at-model-step");
  if (!acquired) throw new Error("Native PostgreSQL required for turn addition tests");
  shared = acquired;
  app = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await app?.close();
  await shared?.release();
}, 60_000);

async function fixture() {
  const subjectId = `user:turn-addition-at-model-step:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "turn-addition-at-model-step",
    accountExternalId: crypto.randomUUID(),
    accountName: "Steer at model step",
    workspaceExternalSource: "turn-addition-at-model-step",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Steer at model step",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  return { accountId: grant.accountId, workspaceId: grant.workspaceId!, subjectId };
}
type Ctx = Awaited<ReturnType<typeof fixture>>;

async function startSession(ctx: Ctx) {
  const session = await createSession(app.db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    createdBy: { kind: "subject", subjectId: ctx.subjectId },
    initialMessage: "Work through the long task",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(app.db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  return session;
}

async function send(
  ctx: Ctx,
  sessionId: string,
  text: string,
  delivery: "send" | "steer" | "add_or_send" = "send",
) {
  // Core resolves every message's execution policy; here it is the chat's,
  // as the running turn's.
  const [policy] = await shared.admin<Array<{ policy: unknown }>>`
    select metadata -> 'turnExecutionPolicyV1' as policy from session_turns
     where session_id = ${sessionId} order by created_at limit 1`;
  return await withWorkspaceSessionActivityRls(app.db, ctx.workspaceId, (db) =>
    db.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as typeof db, {
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        sessionId,
        subjectId: ctx.subjectId,
        actor: { type: "human", subjectId: ctx.subjectId },
        operationKey: crypto.randomUUID(),
        delivery,
        text,
        resources: [],
        ...(policy?.policy
          ? { turnExecutionPolicy: TurnExecutionPolicyV1.parse(policy.policy) }
          : {}),
        source: "user",
        reasoningEffortFallback: "medium",
      }),
    ),
  );
}

/** Offline runtime: the production SDK call flow over a ScriptedModel plus one local tool. */
function scriptedRuntime(scripted: Model, onTool: () => Promise<void>): OpenGeniRuntime {
  const production = createProductionAgentRuntime({ model: scripted });
  return {
    ...production,
    configure: () => {},
    resolveTurnModel: () => ({
      provider: { id: "test-chat", label: "Offline", kind: "api-key", api: "chat", builtin: false },
      client: {} as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"],
      model: scripted,
      configured: {
        id: "scripted-model",
        label: "Offline",
        providerId: "test-chat",
        providerLabel: "Offline",
        api: "chat",
        contextWindowTokens: 250_000,
        effectiveContextWindowTokens: 250_000,
        autoCompactTokenLimit: 225_000,
        reasoningEffort: false,
        hostedWebSearch: false,
      },
    }),
    buildAgent: (...args) => {
      const agent = production.buildAgent(...args);
      agent.tools.push(
        tool({
          name: "local_fixture",
          description: "Offline step of the long task",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          strict: false,
          execute: async () => {
            await onTool();
            // The tool keeps working after the Steer is admitted: a Steer
            // never cuts off a call in progress.
            await Bun.sleep(50);
            return "step done";
          },
        }),
      );
      return agent;
    },
  };
}

async function runTurn(
  ctx: Ctx,
  sessionId: string,
  runtime: OpenGeniRuntime,
  bus = new MemoryEventBus(),
) {
  const activities = createActivityTestHarness({
    settings: testSettings({
      databaseUrl: shared.appUrl,
      openaiModel: "scripted-model",
      sandboxBackend: "none",
    }),
    db: app.db,
    bus,
    runtime,
  });
  return await activities.runAgentTurn({
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
}

async function events(ctx: Ctx, sessionId: string) {
  return await listSessionEvents(app.db, ctx.workspaceId, sessionId, { after: 0, limit: 500 });
}

async function turns(sessionId: string) {
  return await shared.admin<Array<{ id: string; status: string; source: string; prompt: string }>>`
    select id, status, source, prompt from session_turns
     where session_id = ${sessionId} order by created_at`;
}

async function interruptionCount(sessionId: string) {
  const [row] = await shared.admin<Array<{ count: number }>>`
    select count(*)::int as count from session_attempt_interruptions
     where session_id = ${sessionId}`;
  return row?.count ?? 0;
}

function historyShape(rows: Array<{ item: unknown }>) {
  return rows.flatMap((row) => {
    const item = row.item as {
      type?: string;
      role?: string;
      content?: unknown;
      name?: string;
    };
    // Session context (system/developer messages) is not conversation.
    if (item.role === "system" || item.role === "developer") return [];
    const text = JSON.stringify(item.content ?? "");
    if (item.role === "user") {
      return [
        text.includes("What is the status?")
          ? "user:status"
          : text.includes("Also check the migration")
            ? "user:added"
            : text.includes("Work through the long task")
              ? "user:task"
              : "user:other",
      ];
    }
    if (item.type === "function_call") return [`call:${item.name}`];
    if (item.type === "function_call_result") return ["result"];
    if (item.role === "assistant") return ["assistant"];
    return [`${item.type ?? "item"}:${item.role ?? "none"}`];
  });
}

function userTexts(request: ModelRequest | undefined): string[] {
  const input = Array.isArray(request?.input) ? request.input : [];
  return input.flatMap((item) => {
    const entry = item as { role?: string; content?: unknown };
    return entry.role === "user" ? [JSON.stringify(entry.content ?? "")] : [];
  });
}

test("a message added while a tool runs is read at the next model request by the same turn", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  let added: Awaited<ReturnType<typeof send>> | undefined;
  const scripted = new ScriptedModel([
    { id: `step-1-${session.id}`, output: [functionCall("local_fixture", {}, "call-1")] },
    { id: `answer-${session.id}`, output: [assistantMessage("Done, and the migration is fine.")] },
  ]);
  const runtime = scriptedRuntime(scripted, async () => {
    if (added) return;
    added = await send(ctx, session.id, "Also check the migration", "add_or_send");
  });

  const bus = new MemoryEventBus();
  const result = await runTurn(ctx, session.id, runtime, bus);
  expect(result.status).toBe("idle");
  // One turn, two model requests: the second one already reads the message.
  expect(scripted.calls).toBe(2);
  expect(added!.routing).toBe("queued_for_execution");
  expect(added!.interruptionCount).toBe(0);
  const [firstRequest, secondRequest] = scripted.requests;
  expect(userTexts(firstRequest).some((text) => text.includes("Also check the migration"))).toBe(
    false,
  );
  const lastUser = userTexts(secondRequest).at(-1)!;
  expect(lastUser).toContain("Also check the migration");
  expect(lastUser).toContain(opengeniDb.TURN_ADDITION_MODEL_CONTEXT);
  // Appended after the cached prefix: the first request's input is unchanged
  // at the start of the second.
  const firstInput = Array.isArray(firstRequest?.input) ? firstRequest.input : [];
  const secondInput = Array.isArray(secondRequest?.input) ? secondRequest.input : [];
  expect(JSON.stringify(secondInput.slice(0, firstInput.length))).toBe(JSON.stringify(firstInput));

  const timeline = await events(ctx, session.id);
  expect(timeline.some((event) => event.type === "session.control.steer_requested")).toBe(false);
  expect(await interruptionCount(session.id)).toBe(0);
  const [taskTurn, addedTurn] = await turns(session.id);
  // The running turn was never replaced; it completed and answered.
  expect(taskTurn).toMatchObject({ status: "completed" });
  expect(addedTurn).toMatchObject({ id: added!.turnId, status: "superseded" });
  const superseded = timeline.filter((event) => event.type === "turn.superseded");
  expect(superseded).toHaveLength(1);
  expect(superseded[0]!.turnId).toBe(added!.turnId);
  expect(superseded[0]!.payload).toMatchObject({
    reason: "steer",
    targetTurnId: taskTurn!.id,
    beforeAttempt: true,
  });
  expect(timeline.filter((event) => event.type === "turn.completed")).toHaveLength(1);
  // Live readers hear that the message joined the turn when it happens.
  const live = bus.published.flat();
  const joined = live.find(
    (event) => event.type === "turn.superseded" && event.turnId === added!.turnId,
  );
  expect(joined?.id).toBe(superseded[0]!.id);
  expect(live.indexOf(joined!)).toBeLessThan(
    live.findIndex((event) => event.type === "turn.completed"),
  );
  // The tool in flight finished with its real output.
  const output = timeline.find(
    (event) =>
      event.type === "agent.toolCall.output" && JSON.stringify(event.payload).includes("call-1"),
  );
  expect(JSON.stringify(output?.payload)).toContain("step done");
  const history = await getActiveSessionHistoryItemsPaged(app.db, ctx.workspaceId, session.id);
  expect(historyShape(history)).toEqual([
    "user:task",
    "call:local_fixture",
    "result",
    "user:added",
    "assistant",
  ]);
});

test("a Steer waiting at the same step wins; the added message then runs on its own", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  let sent = false;
  const scripted = new ScriptedModel([
    { id: `step-1-${session.id}`, output: [functionCall("local_fixture", {}, "call-1")] },
    { id: `status-${session.id}`, output: [assistantMessage("Status: step one is done.")] },
    { id: `added-${session.id}`, output: [assistantMessage("The migration is fine.")] },
  ]);
  const runtime = scriptedRuntime(scripted, async () => {
    if (sent) return;
    sent = true;
    await send(ctx, session.id, "Also check the migration", "add_or_send");
    await send(ctx, session.id, "What is the status?", "steer");
  });
  expect((await runTurn(ctx, session.id, runtime)).status).toBe("idle");
  expect(scripted.calls).toBe(1);
  expect((await turns(session.id)).map((turn) => turn.status)).toEqual([
    "superseded",
    "queued",
    "queued",
  ]);
  // The Steer runs first, then the added message as its own turn.
  expect((await runTurn(ctx, session.id, runtime)).status).toBe("idle");
  expect((await runTurn(ctx, session.id, runtime)).status).toBe("idle");
  expect((await turns(session.id)).map((turn) => turn.status)).toEqual([
    "superseded",
    "completed",
    "completed",
  ]);
});

test("a stale read of an added message never keeps the turn from sampling", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  const scripted = new ScriptedModel([
    { id: `step-1-${session.id}`, output: [functionCall("local_fixture", {}, "call-1")] },
    { id: `answer-${session.id}`, output: [assistantMessage("All steps done.")] },
  ]);
  // The unlocked read always sees a message, but none is there to take.
  let reads = 0;
  const read = spyOn(opengeniDb, "hasPendingTurnAdditionForTurn").mockImplementation(async () => {
    reads += 1;
    return true;
  });
  try {
    const result = await runTurn(
      ctx,
      session.id,
      scriptedRuntime(scripted, async () => {}),
    );
    expect(result.status).toBe("idle");
  } finally {
    read.mockRestore();
  }
  expect(scripted.calls).toBe(2);
  // At most one read per model request.
  expect(reads).toBeLessThanOrEqual(2);
  const [taskTurn] = await turns(session.id);
  expect(taskTurn).toMatchObject({ status: "completed" });
});
