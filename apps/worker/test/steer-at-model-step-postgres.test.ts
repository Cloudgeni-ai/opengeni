import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import {
  tool,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type StreamEvent,
} from "@openai/agents";
import * as opengeniDb from "@opengeni/db";
import * as opengeniEvents from "@opengeni/events";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { ScriptedModel, functionCall, assistantMessage } from "@opengeni/testing/scripted-model";
import {
  acceptSessionApprovalDecision,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getActiveSessionHistoryItemsPaged,
  initializeSessionStartAtomically,
  listSessionEvents,
  steerQueuedTurnInTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceSessionActivityRls,
} from "@opengeni/db";
import {
  createProductionAgentRuntime,
  isModelPreempted,
  preemptedResponseDone,
  type OpenGeniRuntime,
} from "@opengeni/runtime";
import { recordModelTransportStarted } from "../../../packages/runtime/src/model-preparation-diagnostics";
import { OpenGeniChatCompletionsModel } from "../../../packages/runtime/src/model-provider-routing";
import { ReplayableJsonOpenAI } from "../../../packages/runtime/src/replayable-json-body";
import { bridge } from "../../../scripts/local-engines/bridge";
import type { Factory, Payload } from "../../../scripts/local-engines/protocol";
import { randomBytes } from "node:crypto";
import { createActivityTestHarness } from "../src/activities";
import { parkProviderCapacityTurn } from "../src/activities/agent-turn/subscription-core-capacity";
import { CODEX_CORE_WAIT_BINDING } from "../src/activities/subscription-core-codex-wait-binding";

// A Steer to a busy chat is read at the running turn's next model-step
// boundary: the current step's tool calls finish, nothing in flight is cut
// off, and the Steer runs next on the same history. A queued Send keeps its
// meaning and waits for the whole turn. Real worker turn path, real
// PostgreSQL in the production RLS posture, and the real SDK call flow with an
// offline ScriptedModel. No provider, network or paid model.
setDefaultTimeout(120_000);
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("steer-at-model-step");
  if (!acquired) throw new Error("Native PostgreSQL required for Steer at model step tests");
  shared = acquired;
  app = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await app?.close();
  await shared?.release();
}, 60_000);

async function fixture() {
  const subjectId = `user:steer-at-model-step:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "steer-at-model-step",
    accountExternalId: crypto.randomUUID(),
    accountName: "Steer at model step",
    workspaceExternalSource: "steer-at-model-step",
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
  delivery: "send" | "steer" | "steer_or_send" = "send",
) {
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
          : text.includes("Also keep notes")
            ? "user:notes"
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

test("a Steer sent while a tool runs is read before the next model request, and the tool finishes", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  let steered = false;
  const scripted = new ScriptedModel([
    { id: `step-1-${session.id}`, output: [functionCall("local_fixture", {}, "call-1")] },
    // Without the boundary handover the running turn would spend this
    // response (and every later step) before the Steer is read.
    { id: `answer-${session.id}`, output: [assistantMessage("Status: step one is done.")] },
  ]);
  const runtime = scriptedRuntime(scripted, async () => {
    if (steered) return;
    steered = true;
    // The person steers while the tool step runs.
    const accepted = await send(ctx, session.id, "What is the status?", "steer");
    // The live attempt is not interrupted; nothing is stopping.
    expect(accepted.interruptionCount).toBe(0);
  });

  const first = await runTurn(ctx, session.id, runtime);
  expect(first.status).toBe("idle");
  // The running turn handed over before its second model request.
  expect(scripted.calls).toBe(1);
  expect(await interruptionCount(session.id)).toBe(0);
  const afterFirst = await events(ctx, session.id);
  const requested = afterFirst.filter((event) => event.type === "session.control.steer_requested");
  expect(requested).toHaveLength(1);
  expect(requested[0]!.payload).toMatchObject({ stopping: false, deferredUntilModelStep: true });
  const superseded = afterFirst.filter((event) => event.type === "turn.superseded");
  expect(superseded).toHaveLength(1);
  expect(superseded[0]!.payload).toMatchObject({ reason: "steer", atModelStep: true });
  expect(afterFirst.some((event) => event.type === "turn.failed")).toBe(false);
  // The tool call in flight was not cut off: its real output was recorded.
  const output = afterFirst.find(
    (event) =>
      event.type === "agent.toolCall.output" && JSON.stringify(event.payload).includes("call-1"),
  );
  expect(JSON.stringify(output?.payload)).toContain("step done");
  const [taskTurn, steerTurn] = await turns(session.id);
  expect(taskTurn).toMatchObject({ status: "superseded" });
  expect(steerTurn).toMatchObject({ status: "queued", source: "user" });

  // The Steer runs next on the unchanged history: the earlier step's call and
  // result stay where they were and the message is appended after them.
  const second = await runTurn(ctx, session.id, runtime);
  expect(second.status).toBe("idle");
  expect(scripted.calls).toBe(2);
  const [, answered] = await turns(session.id);
  expect(answered).toMatchObject({ status: "completed" });
  const history = await getActiveSessionHistoryItemsPaged(app.db, ctx.workspaceId, session.id);
  expect(historyShape(history)).toEqual([
    "user:task",
    "call:local_fixture",
    "result",
    "user:status",
    "assistant",
  ]);
});

test("a queued Send keeps waiting for the whole running turn", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  let sent = false;
  const scripted = new ScriptedModel([
    { id: `step-1-${session.id}`, output: [functionCall("local_fixture", {}, "call-1")] },
    { id: `step-2-${session.id}`, output: [functionCall("local_fixture", {}, "call-2")] },
    { id: `answer-${session.id}`, output: [assistantMessage("All steps done.")] },
    { id: `status-${session.id}`, output: [assistantMessage("Status: all done.")] },
  ]);
  const runtime = scriptedRuntime(scripted, async () => {
    if (sent) return;
    sent = true;
    await send(ctx, session.id, "What is the status?");
  });
  const first = await runTurn(ctx, session.id, runtime);
  expect(first.status).toBe("idle");
  // The whole turn ran; the queued message did not cut in.
  expect(scripted.calls).toBe(3);
  const timeline = await events(ctx, session.id);
  expect(timeline.some((event) => event.type === "turn.superseded")).toBe(false);
  const [taskTurn, statusTurn] = await turns(session.id);
  expect(taskTurn).toMatchObject({ status: "completed" });
  expect(statusTurn).toMatchObject({ status: "queued" });
});

test("a Steer withdrawn before the handover commits leaves the turn working", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  const scripted = new ScriptedModel([
    { id: `step-1-${session.id}`, output: [functionCall("local_fixture", {}, "call-1")] },
    { id: `answer-${session.id}`, output: [assistantMessage("All steps done.")] },
  ]);
  // The unlocked read sees a Steer, but none is waiting when the settlement
  // re-checks under the session lock (it was withdrawn or claimed between).
  let phantomReads = 0;
  const read = spyOn(opengeniDb, "hasPendingSteerForTurn").mockImplementation(async () => {
    if (scripted.calls !== 1 || phantomReads > 0) return false;
    phantomReads += 1;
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
  expect(phantomReads).toBe(1);
  expect(scripted.calls).toBe(2);
  const timeline = await events(ctx, session.id);
  expect(timeline.some((event) => event.type === "turn.superseded")).toBe(false);
  expect(timeline.filter((event) => event.type === "turn.completed")).toHaveLength(1);
  const [taskTurn] = await turns(session.id);
  expect(taskTurn).toMatchObject({ status: "completed" });
  const history = await getActiveSessionHistoryItemsPaged(app.db, ctx.workspaceId, session.id);
  expect(historyShape(history)).toEqual(["user:task", "call:local_fixture", "result", "assistant"]);
});

/** One step that runs a tool, during which the person steers, and asks for an approval. */
function approvalStepRuntime(
  ctx: Ctx,
  sessionId: string,
  onApproved: () => void | Promise<void> = () => {},
  options: { approvals?: 1 | 2; steerDuringStep?: boolean } = {},
): OpenGeniRuntime {
  const scripted = new ScriptedModel([
    {
      id: `step-1-${sessionId}`,
      output: [
        functionCall("local_fixture", {}, "call-1"),
        functionCall("needs_approval", {}, "call-2"),
        ...(options.approvals === 2 ? [functionCall("needs_approval", {}, "call-3")] : []),
      ],
    },
    { id: `answer-${sessionId}`, output: [assistantMessage("Status: started.")] },
  ]);
  const base = scriptedRuntime(scripted, async () => {
    if (options.steerDuringStep !== false)
      await send(ctx, sessionId, "What is the status?", "steer");
  });
  return {
    ...base,
    buildAgent: (...args) => {
      const agent = base.buildAgent(...args);
      agent.tools.push(
        tool({
          name: "needs_approval",
          description: "Offline step a person approves",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          strict: false,
          needsApproval: true,
          execute: async () => {
            await onApproved();
            return "approved step done";
          },
        }),
      );
      return agent;
    },
  };
}

test("a Steer waiting when a step asks for approval still takes over after the database connection drops", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  const runtime = approvalStepRuntime(ctx, session.id);
  const resolve = opengeniDb.resolveWaitingSteer;
  let attempts = 0;
  const dropped = spyOn(opengeniDb, "resolveWaitingSteer").mockImplementation(
    async (...args: Parameters<typeof resolve>) => {
      attempts += 1;
      if (attempts === 1)
        throw Object.assign(new Error("terminating connection due to administrator command"), {
          code: "57P01",
        });
      return await resolve(...args);
    },
  );
  try {
    const result = await runTurn(ctx, session.id, runtime);
    expect(result.status).toBe("idle");
  } finally {
    dropped.mockRestore();
  }
  expect(attempts).toBe(2);
  const [taskTurn, steerTurn] = await turns(session.id);
  expect(taskTurn).toMatchObject({ status: "superseded" });
  expect(steerTurn).toMatchObject({ status: "queued", source: "user" });
});

test.each(["the worker dies", "the activity fails"] as const)(
  "a Steer waiting when a step asks for approval still takes over when %s before the handover",
  async (ending) => {
    const ctx = await fixture();
    const session = await startSession(ctx);
    const runtime = approvalStepRuntime(ctx, session.id);
    // The approval is committed and the attempt ends right after it.
    const ended = spyOn(opengeniDb, "resolveWaitingSteer").mockImplementation(async () => {
      throw new Error("attempt ended");
    });
    try {
      // The workflow answers this with the same recovery step as a dead worker.
      expect((await runTurn(ctx, session.id, runtime)).status).toBe("cancelled");
    } finally {
      ended.mockRestore();
    }
    const [waitingTurn] = await turns(session.id);
    expect(waitingTurn).toMatchObject({ status: "requires_action" });
    const [attempt] = await shared.admin<Array<{ id: string }>>`
      select id from session_turn_attempts where session_id = ${session.id}`;
    const activities = createActivityTestHarness({
      settings: testSettings({ databaseUrl: shared.appUrl, sandboxBackend: "none" }),
      db: app.db,
      bus: new MemoryEventBus(),
      runtime,
    });
    const target = {
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: session.id,
      attemptId: attempt!.id,
    };
    // Both answer "stale", as before, and running one again changes nothing.
    for (let run = 0; run < 2; run += 1) {
      const recovered =
        ending === "the worker dies"
          ? await activities.recoverDispatch({ ...target, timeoutType: "HEARTBEAT" })
          : await activities.failSessionAttempt({
              ...target,
              workflowId: `session-${session.id}`,
              trigger: { kind: "next" },
              error: "attempt ended",
            });
      expect(recovered.action).toBe("stale");
    }
    const [taskTurn, steerTurn] = await turns(session.id);
    expect(taskTurn).toMatchObject({ status: "superseded" });
    expect(steerTurn).toMatchObject({ status: "queued", source: "user" });
    const superseded = (await events(ctx, session.id)).filter(
      (event) => event.type === "turn.superseded",
    );
    expect(superseded).toHaveLength(1);
  },
);

test.each(["the worker dies", "the activity fails"] as const)(
  "an approval given before recovery still runs its tool when %s before the handover, then the Steer takes over",
  async (ending) => {
    const ctx = await fixture();
    const session = await startSession(ctx);
    let approvedRuns = 0;
    const runtime = approvalStepRuntime(ctx, session.id, () => {
      approvedRuns += 1;
    });
    const ended = spyOn(opengeniDb, "resolveWaitingSteer").mockImplementation(async () => {
      throw new Error("attempt ended");
    });
    try {
      expect((await runTurn(ctx, session.id, runtime)).status).toBe("cancelled");
    } finally {
      ended.mockRestore();
    }
    // The person approves while nobody has noticed yet that the worker is gone.
    const requested = (await events(ctx, session.id)).find(
      (event) => event.type === "session.requiresAction",
    );
    const approvalId = (requested!.payload as { approvals: Array<{ id: string }> }).approvals[0]!
      .id;
    const decision = await acceptSessionApprovalDecision(app.db, {
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: session.id,
      subjectId: ctx.subjectId,
      payload: { approvalId, decision: "approve" },
      clientEventId: crypto.randomUUID(),
    });
    if (decision.action !== "accepted") throw new Error(`decision ${decision.action}`);
    const [attempt] = await shared.admin<Array<{ id: string }>>`
      select id from session_turn_attempts where session_id = ${session.id}`;
    const activities = createActivityTestHarness({
      settings: testSettings({ databaseUrl: shared.appUrl, sandboxBackend: "none" }),
      db: app.db,
      bus: new MemoryEventBus(),
      runtime,
    });
    const target = {
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: session.id,
      attemptId: attempt!.id,
    };
    const recovered =
      ending === "the worker dies"
        ? await activities.recoverDispatch({ ...target, timeoutType: "HEARTBEAT" })
        : await activities.failSessionAttempt({
            ...target,
            workflowId: `session-${session.id}`,
            trigger: { kind: "next" },
            error: "attempt ended",
          });
    expect(recovered.action).toBe("stale");
    expect((await turns(session.id)).map((turn) => turn.status)).toEqual([
      "requires_action",
      "queued",
    ]);

    await activities.runAgentTurn({
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "approval", triggerEventId: decision.event.id },
    });
    expect(approvedRuns).toBe(1);
    expect((await runTurn(ctx, session.id, runtime)).status).toBe("idle");
    expect(approvedRuns).toBe(1);
    expect((await turns(session.id)).map((turn) => turn.status)).toEqual([
      "superseded",
      "completed",
    ]);
    const history = await getActiveSessionHistoryItemsPaged(app.db, ctx.workspaceId, session.id);
    expect(historyShape(history)).toEqual([
      "user:task",
      "call:local_fixture",
      "result",
      "call:needs_approval",
      "result",
      "user:status",
      "assistant",
    ]);
  },
);

test.each(["before the worker is lost", "while the approved tool runs"] as const)(
  "a Steer sent %s takes over when only one of two approvals is answered",
  async (sent) => {
    const ctx = await fixture();
    const session = await startSession(ctx);
    const steerDuringStep = sent === "before the worker is lost";
    let approvedRuns = 0;
    const runtime = approvalStepRuntime(
      ctx,
      session.id,
      async () => {
        approvedRuns += 1;
        if (!steerDuringStep) await send(ctx, session.id, "What is the status?", "steer");
      },
      { approvals: 2, steerDuringStep },
    );
    const ended = steerDuringStep
      ? spyOn(opengeniDb, "resolveWaitingSteer").mockImplementation(async () => {
          throw new Error("attempt ended");
        })
      : null;
    try {
      await runTurn(ctx, session.id, runtime);
    } finally {
      ended?.mockRestore();
    }
    const requested = (await events(ctx, session.id)).find(
      (event) => event.type === "session.requiresAction",
    );
    const { approvals } = requested!.payload as { approvals: Array<{ id: string }> };
    expect(approvals).toHaveLength(2);
    const decision = await acceptSessionApprovalDecision(app.db, {
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: session.id,
      subjectId: ctx.subjectId,
      payload: { approvalId: approvals[0]!.id, decision: "approve" },
      clientEventId: crypto.randomUUID(),
    });
    if (decision.action !== "accepted") throw new Error(`decision ${decision.action}`);
    const activities = createActivityTestHarness({
      settings: testSettings({ databaseUrl: shared.appUrl, sandboxBackend: "none" }),
      db: app.db,
      bus: new MemoryEventBus(),
      runtime,
    });
    const resumed = await activities.runAgentTurn({
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "approval", triggerEventId: decision.event.id },
    });
    expect(resumed.status).toBe("idle");
    expect((await turns(session.id)).map((turn) => turn.status)).toEqual(["superseded", "queued"]);
    expect((await runTurn(ctx, session.id, runtime)).status).toBe("idle");
    // The answered call ran once and the unanswered one never did.
    expect(approvedRuns).toBe(1);
    expect((await turns(session.id)).map((turn) => turn.status)).toEqual([
      "superseded",
      "completed",
    ]);
  },
);

test("a handover after parallel tool calls keeps every call and result, even with slow persistence", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  let steered = false;
  const scripted = new ScriptedModel([
    {
      id: `step-1-${session.id}`,
      output: [
        functionCall("local_fixture", {}, "call-1"),
        functionCall("local_fixture", {}, "call-2"),
      ],
    },
    { id: `answer-${session.id}`, output: [assistantMessage("Status: both steps are done.")] },
  ]);
  const runtime = scriptedRuntime(scripted, async () => {
    if (steered) return;
    steered = true;
    await send(ctx, session.id, "What is the status?", "steer");
  });
  // The stream consumer lags behind the SDK: the next model call is admitted
  // while the completed step's tool events are still queued for it.
  const append = opengeniDb.appendSessionHistoryItems;
  const slowAppend = spyOn(opengeniDb, "appendSessionHistoryItems").mockImplementation(
    async (...args: Parameters<typeof append>) => {
      await Bun.sleep(150);
      return await append(...args);
    },
  );
  try {
    const first = await runTurn(ctx, session.id, runtime);
    expect(first.status).toBe("idle");
  } finally {
    slowAppend.mockRestore();
  }
  expect(scripted.calls).toBe(1);
  const timeline = await events(ctx, session.id);
  expect(timeline.filter((event) => event.type === "turn.superseded")).toHaveLength(1);
  // Both calls and both outputs reached the live timeline, not only history.
  const callIds = (type: string) =>
    ["call-1", "call-2"].filter((id) =>
      timeline.some(
        (event) => event.type === type && JSON.stringify(event.payload).includes(`"${id}"`),
      ),
    );
  expect(callIds("agent.toolCall.created")).toEqual(["call-1", "call-2"]);
  expect(callIds("agent.toolCall.output")).toEqual(["call-1", "call-2"]);
  const history = await getActiveSessionHistoryItemsPaged(app.db, ctx.workspaceId, session.id);
  expect(historyShape(history)).toEqual([
    "user:task",
    "call:local_fixture",
    "call:local_fixture",
    "result",
    "result",
  ]);
});

test.each(["new", "queued"] as const)(
  "two %s Steers share one replacement attempt",
  async (mode) => {
    const ctx = await fixture();
    const session = await startSession(ctx);
    let steered = false;
    const scripted = new ScriptedModel([
      { id: `step-1-${session.id}`, output: [functionCall("local_fixture", {}, "call-1")] },
      { id: `answer-${session.id}`, output: [assistantMessage("Status, and noted.")] },
    ]);
    const runtime = scriptedRuntime(scripted, async () => {
      if (steered) return;
      steered = true;
      for (const text of ["What is the status?", "Also keep notes"]) {
        const accepted = await send(ctx, session.id, text, mode === "new" ? "steer" : "send");
        if (mode === "queued") {
          const [queued] = await shared.admin<Array<{ version: number }>>`
          select version from session_turns where id = ${accepted.turnId}`;
          await withWorkspaceSessionActivityRls(app.db, ctx.workspaceId, (db) =>
            db.transaction((tx) =>
              steerQueuedTurnInTransaction(tx as unknown as typeof db, {
                accountId: ctx.accountId,
                workspaceId: ctx.workspaceId,
                sessionId: session.id,
                turnId: accepted.turnId,
                expectedTurnVersion: queued!.version,
                actor: { type: "human", subjectId: ctx.subjectId },
                operationKey: crypto.randomUUID(),
              }),
            ),
          );
        }
      }
    });

    expect((await runTurn(ctx, session.id, runtime)).status).toBe("idle");
    expect(scripted.calls).toBe(1);
    // One claim consumes the waiting Steer prefix. The earlier prompt keeps its
    // own history item without paying for an empty worker attempt.
    expect((await runTurn(ctx, session.id, runtime)).status).toBe("idle");
    expect(scripted.calls).toBe(2);
    expect((await turns(session.id)).map((turn) => turn.status)).toEqual([
      "superseded",
      "superseded",
      "completed",
    ]);
    const history = await getActiveSessionHistoryItemsPaged(app.db, ctx.workspaceId, session.id);
    expect(historyShape(history)).toEqual([
      "user:task",
      "call:local_fixture",
      "result",
      "user:status",
      "user:notes",
      "assistant",
    ]);
    const [attempts] = await shared.admin<Array<{ count: number }>>`
    select count(*)::int as count from session_turn_attempts where session_id = ${session.id}`;
    expect(attempts?.count).toBe(2);
  },
);

test("an API caller's interrupt on a waiting Steer still stops the running attempt", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  let steered = false;
  const scripted = new ScriptedModel([
    { id: `step-1-${session.id}`, output: [functionCall("local_fixture", {}, "call-1")] },
    { id: `answer-${session.id}`, output: [assistantMessage("Status: step one is done.")] },
  ]);
  const runtime = scriptedRuntime(scripted, async () => {
    if (steered) return;
    steered = true;
    const accepted = await send(ctx, session.id, "What is the status?", "steer");
    const [steerTurn] = await shared.admin<Array<{ version: number }>>`
      select version from session_turns where id = ${accepted.turnId}`;
    const now = await withWorkspaceSessionActivityRls(app.db, ctx.workspaceId, (db) =>
      db.transaction((tx) =>
        steerQueuedTurnInTransaction(tx as unknown as typeof db, {
          accountId: ctx.accountId,
          workspaceId: ctx.workspaceId,
          sessionId: session.id,
          turnId: accepted.turnId,
          expectedTurnVersion: steerTurn!.version,
          actor: { type: "human", subjectId: ctx.subjectId },
          operationKey: crypto.randomUUID(),
          interrupt: true,
        }),
      ),
    );
    expect(now.interruptionCount).toBe(1);
  });
  // The interrupted attempt is fenced at once instead of finishing its step.
  const fenced = await runTurn(ctx, session.id, runtime).then(
    () => null,
    (error: unknown) => error,
  );
  expect(String((fenced as Error | null)?.message)).toContain("TURN_ATTEMPT_FENCED");
  expect(scripted.calls).toBe(1);
  expect(await interruptionCount(session.id)).toBe(1);
  const timeline = await events(ctx, session.id);
  const requested = timeline.filter((event) => event.type === "session.control.steer_requested");
  expect(requested.map((event) => (event.payload as { stopping?: boolean }).stopping)).toEqual([
    false,
    true,
  ]);
});

/** Publish the session's events after `after` to the live bus, as the API does. */
async function publishSince(ctx: Ctx, sessionId: string, bus: MemoryEventBus, after: number) {
  const fresh = (await events(ctx, sessionId)).filter((event) => event.sequence > after);
  await bus.publish(ctx.workspaceId, sessionId, fresh);
}

/**
 * A provider stream that keeps generating until it is cut short. Like the
 * real Responses and Claude transports, it ends a preempted request with the
 * output items it had already completed.
 */
class StreamingModel implements Model {
  calls = 0;
  requests: ModelRequest[] = [];
  preemptedAt: number[] = [];
  constructor(
    private readonly script: (call: number) => {
      completed: ModelResponse["output"];
      cutOff?: { itemId: string; text: string; unstarted?: ModelResponse["output"] };
      onStreaming?: () => Promise<void>;
    },
  ) {}
  async getResponse(): Promise<ModelResponse> {
    throw new Error("streamed only");
  }
  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    this.requests.push(request);
    const call = this.calls++;
    const step = this.script(call);
    yield { type: "response_started" };
    for (const item of step.completed) {
      const message = item as { type?: string; id?: string; content?: Array<{ text?: string }> };
      if (message.type === "message")
        yield {
          type: "output_text_delta",
          itemId: message.id,
          delta: message.content?.[0]?.text ?? "",
        } as StreamEvent;
    }
    if (step.cutOff) {
      yield {
        type: "output_text_delta",
        itemId: step.cutOff.itemId,
        delta: step.cutOff.text,
      } as StreamEvent;
      await step.onStreaming?.();
      // Keep generating until the request is cut short.
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("the Steer never cut the stream")), 30_000);
        const stop = () => {
          clearTimeout(timer);
          resolve();
        };
        if (request.signal?.aborted) stop();
        else request.signal?.addEventListener("abort", stop, { once: true });
      });
      if (!isModelPreempted(request.signal)) throw request.signal?.reason;
      this.preemptedAt.push(call);
      yield preemptedResponseDone({
        id: `cut-${call}`,
        output: [...step.completed, ...(step.cutOff.unstarted ?? [])],
        usage: { requests: 1, inputTokens: 40, outputTokens: 0, totalTokens: 40 },
      } as never);
      return;
    }
    yield {
      type: "response_done",
      response: {
        id: `done-${call}`,
        output: step.completed,
        usage: { requests: 1, inputTokens: 40, outputTokens: 5, totalTokens: 45 },
      },
    } as StreamEvent;
  }
}

test("a local engine Steer interrupts streaming, persists the handover and consumes the new direction once", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  const bus = new MemoryEventBus();
  const requests: Payload[] = [];
  let stopped = false;
  const key = randomBytes(32).toString("hex");
  const factory: Factory = () => ({
    async send(input, _, signal, observe) {
      requests.push(input);
      if (requests.length === 1) {
        const stop = Promise.withResolvers<void>();
        signal.addEventListener(
          "abort",
          () => {
            stopped = true;
            stop.resolve();
          },
          { once: true },
        );
        observe?.({ text: "Unfinished answer" });
        const before = (await events(ctx, session.id)).at(-1)?.sequence ?? 0;
        await send(ctx, session.id, "What is the status?", "steer");
        await publishSince(ctx, session.id, bus, before);
        await stop.promise;
        throw new Error("cancelled");
      }
      return {
        text: "Status: stopped.",
        usage: { input: 100, read: 65, write: 32, oneHour: 32, fiveMinute: 0, output: 8 },
      };
    },
    close() {},
  });
  const server = bridge(key, new Map([["fixture", factory]]));
  try {
    const baseURL = await server.listen(0);
    const client = new ReplayableJsonOpenAI({ apiKey: key, baseURL, maxRetries: 0 });
    const model = new OpenGeniChatCompletionsModel(client, "fixture");
    const runtime = scriptedRuntime(model, async () => {
      throw Error("unexpected tool");
    });
    const build = runtime.buildAgent;
    runtime.buildAgent = (...args) => {
      const agent = build(...args);
      agent.modelSettings = { ...agent.modelSettings, providerData: { prompt_cache_key: key } };
      return agent;
    };
    expect((await runTurn(ctx, session.id, runtime, bus)).status).toBe("idle");
    expect((await runTurn(ctx, session.id, runtime, bus)).status).toBe("idle");
    expect(stopped).toBe(true);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1])).toContain("What is the status?");
    expect(JSON.stringify(requests[1])).not.toContain("Unfinished answer");
    expect((await turns(session.id)).map((t) => t.status)).toEqual(["superseded", "completed"]);
    const timeline = await events(ctx, session.id);
    expect(timeline.filter((e) => e.type === "turn.superseded").map((e) => e.payload)).toEqual([
      expect.objectContaining({ reason: "steer", cutOffText: "Unfinished answer" }),
    ]);
    expect(
      historyShape(await getActiveSessionHistoryItemsPaged(app.db, ctx.workspaceId, session.id)),
    ).toEqual(["user:task", "user:status", "assistant"]);
  } finally {
    server.close();
  }
});

test("a Steer while the model is still generating cuts that request short and keeps what finished", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  const bus = new MemoryEventBus();
  let steeredAt = 0;
  const model = new StreamingModel((call) =>
    call === 0
      ? {
          completed: [assistantMessage("Checking the logs.", "msg-done")],
          cutOff: {
            itemId: "msg-cut",
            text: "Next I wi",
            // A call the cut-off answer had not finished: it never ran.
            unstarted: [functionCall("local_fixture", {}, "call-unstarted")],
          },
          onStreaming: async () => {
            const before = (await events(ctx, session.id)).at(-1)?.sequence ?? 0;
            await send(ctx, session.id, "What is the status?", "steer");
            steeredAt = Date.now();
            await publishSince(ctx, session.id, bus, before);
          },
        }
      : { completed: [assistantMessage("Status: the logs are clean.", "msg-answer")] },
  );
  let toolRuns = 0;
  const runtime = scriptedRuntime(model, async () => {
    toolRuns += 1;
  });

  const first = await runTurn(ctx, session.id, runtime, bus);
  expect(first.status).toBe("idle");
  // The live notice reached the stream within moments, not at a step boundary.
  expect(model.preemptedAt).toEqual([0]);
  expect(model.calls).toBe(1);
  expect(Date.now() - steeredAt).toBeLessThan(10_000);
  expect(toolRuns).toBe(0);
  expect(await interruptionCount(session.id)).toBe(0);
  const timeline = await events(ctx, session.id);
  expect(timeline.some((event) => event.type === "turn.failed")).toBe(false);
  const superseded = timeline.filter((event) => event.type === "turn.superseded");
  expect(superseded).toHaveLength(1);
  expect(superseded[0]!.payload).toMatchObject({
    reason: "steer",
    atModelStep: true,
    cutOffText: "Next I wi",
  });
  // The finished message stays, as a progress note; the call never started.
  const completed = timeline.filter((event) => event.type === "agent.message.completed");
  expect(completed.map((event) => event.payload)).toEqual([
    expect.objectContaining({ text: "Checking the logs.", phase: "commentary" }),
  ]);
  expect(timeline.some((event) => event.type === "agent.toolCall.created")).toBe(false);

  // The Steer runs next on the unchanged history plus the kept message.
  const second = await runTurn(ctx, session.id, runtime, bus);
  expect(second.status).toBe("idle");
  expect(model.calls).toBe(2);
  const nextInput = JSON.stringify(model.requests[1]!.input);
  expect(nextInput).toContain("Checking the logs.");
  expect(nextInput).toContain("What is the status?");
  expect(nextInput).not.toContain("Next I wi");
  expect(nextInput).not.toContain("call-unstarted");
  // Earlier history is a prefix of the next request: nothing was rewritten.
  const firstInput = JSON.stringify(model.requests[0]!.input);
  expect(nextInput.startsWith(firstInput.slice(0, -1))).toBe(true);
  const history = await getActiveSessionHistoryItemsPaged(app.db, ctx.workspaceId, session.id);
  expect(historyShape(history)).toEqual(["user:task", "assistant", "user:status", "assistant"]);
  expect((await turns(session.id)).map((turn) => turn.status)).toEqual(["superseded", "completed"]);
});

test("several quick Steers while the model generates are read in order by one request", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  const bus = new MemoryEventBus();
  const model = new StreamingModel((call) =>
    call === 0
      ? {
          completed: [],
          cutOff: { itemId: "msg-cut", text: "Let me" },
          onStreaming: async () => {
            const before = (await events(ctx, session.id)).at(-1)?.sequence ?? 0;
            await send(ctx, session.id, "What is the status?", "steer");
            await publishSince(ctx, session.id, bus, before);
            const middle = (await events(ctx, session.id)).at(-1)?.sequence ?? 0;
            await send(ctx, session.id, "Also keep notes", "steer");
            await publishSince(ctx, session.id, bus, middle);
          },
        }
      : { completed: [assistantMessage("Status, and noted.", "msg-answer")] },
  );
  const runtime = scriptedRuntime(model, async () => {});
  expect((await runTurn(ctx, session.id, runtime, bus)).status).toBe("idle");
  // One cut request, however many Steers arrived while it streamed.
  expect(model.preemptedAt).toEqual([0]);
  // Both waiting messages reach the model in one replacement attempt.
  expect((await runTurn(ctx, session.id, runtime, bus)).status).toBe("idle");
  expect(model.calls).toBe(2);
  const history = await getActiveSessionHistoryItemsPaged(app.db, ctx.workspaceId, session.id);
  expect(historyShape(history)).toEqual(["user:task", "user:status", "user:notes", "assistant"]);
  const superseded = (await events(ctx, session.id)).filter(
    (event) => event.type === "turn.superseded",
  );
  expect(superseded[0]!.payload).toMatchObject({ cutOffText: "Let me" });
  expect(await interruptionCount(session.id)).toBe(0);
});

/** A provider transport: the request's start and first byte are audited like a real one's. */
class TransportStreamingModel extends StreamingModel {
  override async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    await recordModelTransportStarted();
    yield* super.getStreamedResponse(request);
  }
}

test("a Steer that cuts a request short before the worker has read its start still hands over", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  const bus = new MemoryEventBus();
  const model = new TransportStreamingModel((call) =>
    call === 0
      ? {
          // Cut short before any output finished: the response has no items.
          completed: [],
          cutOff: { itemId: "msg-cut", text: "Let me" },
          onStreaming: async () => {
            const before = (await events(ctx, session.id)).at(-1)?.sequence ?? 0;
            await send(ctx, session.id, "What is the status?", "steer");
            await publishSince(ctx, session.id, bus, before);
          },
        }
      : { completed: [assistantMessage("Status: just started.", "msg-answer")] },
  );
  // The worker is still recording the first request's first byte (an awaited
  // write on the turn's first request) when the cut-off response arrives, so
  // the SDK handles that response and asks for its next model call before the
  // worker reads the response at all.
  const append = opengeniEvents.appendAndPublishTurnEventsFenced;
  const slowFirstByte = spyOn(
    opengeniEvents,
    "appendAndPublishTurnEventsFenced",
  ).mockImplementation(async (...args: Parameters<typeof append>) => {
    const firstByte = args[7].some(
      (event) =>
        event.type === "agent.model.request" &&
        (event.payload as { phase?: string }).phase === "first_byte",
    );
    if (firstByte) {
      while (model.preemptedAt.length === 0) await Bun.sleep(5);
      await Bun.sleep(200);
    }
    return await append(...args);
  });
  let result: Awaited<ReturnType<typeof runTurn>>;
  try {
    result = await Promise.race([
      runTurn(
        ctx,
        session.id,
        scriptedRuntime(model, async () => {}),
        bus,
      ),
      Bun.sleep(20_000).then(() => {
        throw new Error("the turn wedged after the Steer cut its request short");
      }),
    ]);
  } finally {
    slowFirstByte.mockRestore();
  }
  expect(result.status).toBe("idle");
  expect(model.preemptedAt).toEqual([0]);
  expect(model.calls).toBe(1);
  const timeline = await events(ctx, session.id);
  expect(timeline.some((event) => event.type === "turn.failed")).toBe(false);
  const superseded = timeline.filter((event) => event.type === "turn.superseded");
  expect(superseded).toHaveLength(1);
  expect(superseded[0]!.payload).toMatchObject({ reason: "steer", atModelStep: true });
  // The cut request's audit and usage were recorded with the turn.
  const phases = timeline
    .filter((event) => event.type === "agent.model.request")
    .map((event) => (event.payload as { phase?: string }).phase);
  expect(phases).toEqual(["started", "first_byte", "completed"]);
  expect(timeline.some((event) => event.type === "agent.model.usage")).toBe(true);
  expect((await turns(session.id)).map((turn) => turn.status)).toEqual(["superseded", "queued"]);
});

test("a Steer the watch notices while the step's own read is stale still hands over at that step", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  const bus = new MemoryEventBus();
  const scripted = new ScriptedModel([
    { id: `step-1-${session.id}`, output: [functionCall("local_fixture", {}, "call-1")] },
    // Spent only when the stale read re-arms the watch: this request would go
    // out unpreemptible and the Steer would wait for the step after it.
    { id: `step-2-${session.id}`, output: [functionCall("local_fixture", {}, "call-2")] },
    { id: `answer-${session.id}`, output: [assistantMessage("Status: step one is done.")] },
  ]);
  let toolDone = false;
  let staleReadUsed = false;
  let watchSaw!: () => void;
  const watchSawSteer = new Promise<void>((resolve) => {
    watchSaw = resolve;
  });
  const real = opengeniDb.hasPendingSteerForTurn;
  const read = spyOn(opengeniDb, "hasPendingSteerForTurn").mockImplementation(
    async (...args: Parameters<typeof real>) => {
      if (toolDone && !staleReadUsed) {
        staleReadUsed = true;
        // The next step's admission reads first; its slower sibling checks
        // keep it open while the person steers and the watch notices.
        const before = await real(...args);
        const after = (await events(ctx, session.id)).at(-1)?.sequence ?? 0;
        await send(ctx, session.id, "What is the status?", "steer");
        await publishSince(ctx, session.id, bus, after);
        await watchSawSteer;
        return before;
      }
      const pending = await real(...args);
      if (pending) watchSaw();
      return pending;
    },
  );
  const runtime = scriptedRuntime(scripted, async () => {
    toolDone = true;
  });
  const startedAt = Date.now();
  try {
    expect((await runTurn(ctx, session.id, runtime, bus)).status).toBe("idle");
  } finally {
    read.mockRestore();
  }
  expect(staleReadUsed).toBe(true);
  // The turn handed over before its second model request, within moments.
  expect(scripted.calls).toBe(1);
  expect(Date.now() - startedAt).toBeLessThan(10_000);
  const timeline = await events(ctx, session.id);
  const superseded = timeline.filter((event) => event.type === "turn.superseded");
  expect(superseded).toHaveLength(1);
  expect(superseded[0]!.payload).toMatchObject({ reason: "steer", atModelStep: true });
  expect(timeline.some((event) => JSON.stringify(event.payload).includes("call-2"))).toBe(false);
  expect((await turns(session.id)).map((turn) => turn.status)).toEqual(["superseded", "queued"]);
});

test("a message sent before a turn was claimed takes over when that turn parks for capacity", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  // Accepted while the first message is still queued: it steers that turn.
  const accepted = await send(ctx, session.id, "What is the status?", "steer_or_send");
  expect(accepted.routing).toBe("accepted_for_steering");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(app.db, ctx.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`Claim: ${claimed.reason}`);
  expect(claimed.turn.id).not.toBe(accepted.turnId);

  const bus = new MemoryEventBus();
  const parked = await parkProviderCapacityTurn(
    {
      input: {
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        sessionId: session.id,
        attemptId,
      },
      db: app.db,
      bus,
      control: { activityStatus: "running", turnMetricOutcome: null, activityError: null },
      attempt: { turnId: claimed.turn.id, executionGeneration: claimed.turn.executionGeneration },
      observability: { info: () => undefined, warn: () => undefined },
      claimedResult: (value: Record<string, unknown>) => value,
    } as unknown as Parameters<typeof parkProviderCapacityTurn>[0],
    { reason: "model_not_allowed", earliestResetAt: null, healthRetryAt: null },
    CODEX_CORE_WAIT_BINDING,
    { code: "subscription_capacity_unavailable" },
  );
  expect(parked.exit).toMatchObject({ status: "idle" });
  expect((await turns(session.id)).map((turn) => turn.status)).toEqual(["superseded", "queued"]);

  // It runs at once, after the first message in the same history.
  const scripted = new ScriptedModel([
    { id: `answer-${session.id}`, output: [assistantMessage("Status: started.")] },
  ]);
  expect(
    (
      await runTurn(
        ctx,
        session.id,
        scriptedRuntime(scripted, async () => {}),
      )
    ).status,
  ).toBe("idle");
  expect((await turns(session.id)).map((turn) => turn.status)).toEqual(["superseded", "completed"]);
  const history = await getActiveSessionHistoryItemsPaged(app.db, ctx.workspaceId, session.id);
  expect(historyShape(history)).toEqual(["user:task", "user:status", "assistant"]);
});
