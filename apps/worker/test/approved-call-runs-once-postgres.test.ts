import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { tool } from "@openai/agents";
import { asyncLocalStorage, CancelledFailure, Context } from "@temporalio/activity";
import {
  acceptSessionApprovalDecision,
  bootstrapWorkspace,
  createDb,
  createSession,
  getActiveSessionHistoryItemsPaged,
  initializeSessionStartAtomically,
  listSessionEvents,
} from "@opengeni/db";
import { createProductionAgentRuntime, type OpenGeniRuntime } from "@opengeni/runtime";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { ScriptedModel, assistantMessage, functionCall } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createActivityTestHarness } from "../src/activities";

// A deploy stops the worker while a call that a person approved is running.
// The call may have taken effect, so the next attempt must not run it again.
// Real worker turn path and real PostgreSQL; the tool counts its runs.
setDefaultTimeout(120_000);
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("approved-call-runs-once");
  if (!acquired) throw new Error("Native PostgreSQL required for approved call tests");
  shared = acquired;
  app = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);

afterAll(async () => {
  await app?.close();
  await shared?.release();
}, 60_000);

const CUT_OFF_RESULT =
  "Tool execution was interrupted by the end of an earlier attempt before its result was durably recorded. " +
  "The side-effect outcome is unknown; inspect actual state before repeating the call.";
const CUT_OFF_EVENT =
  "Tool execution was interrupted by the end of an earlier attempt; its side-effect outcome is unknown.";

/** An MCP server's question in the middle of a call, as its result carries it. */
const question = (round: number) => ({
  [Symbol.for("opengeni.toolCall.awaitsApproval")]: {
    server: "Files",
    round,
    requests: [
      {
        id: "ok",
        message: `Question ${round}?`,
        requestedSchema: { type: "object", properties: {} },
      },
    ],
    requestState: `state-${round}`,
  },
});

type ScriptedTool = { needsApproval?: boolean; run: (callId: string) => unknown };

/** One chat whose worker can be replaced while one of its tools runs. */
async function startChat(calls: string[], tools: Record<string, ScriptedTool>) {
  const subjectId = `user:approved-call:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "approved-call",
    accountExternalId: crypto.randomUUID(),
    accountName: "Approved call",
    workspaceExternalSource: "approved-call",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Approved call",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const session = await createSession(app.db, {
    ...scope,
    createdBy: { kind: "subject", subjectId },
    initialMessage: "Send the email",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const sessionId = session.id;
  await initializeSessionStartAtomically(app.db, {
    ...scope,
    sessionId,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  const model = new ScriptedModel([
    { output: calls.map((name) => functionCall(name, {}, `call-${name}`)) },
    { output: [assistantMessage("Done.")] },
  ]);
  const production = createProductionAgentRuntime({ model });
  const runtime: OpenGeniRuntime = {
    ...production,
    configure: () => {},
    resolveTurnModel: () => ({
      provider: { id: "test-chat", label: "Offline", kind: "api-key", api: "chat", builtin: false },
      client: {} as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"],
      model,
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
      for (const [name, scripted] of Object.entries(tools)) {
        agent.tools.push(
          tool({
            name,
            description: `Scripted ${name}`,
            parameters: {
              type: "object",
              properties: {},
              required: [],
              additionalProperties: true,
            },
            strict: false,
            ...(scripted.needsApproval ? { needsApproval: true } : {}),
            execute: async (_input, _context, details) =>
              await scripted.run(details!.toolCall!.callId),
          }),
        );
      }
      return agent;
    },
  };
  let worker = new AbortController();
  /** Every attempt gets a fresh harness, as a replacement worker would. */
  const turn = async (triggerEventId?: string) => {
    worker = new AbortController();
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-model",
        sandboxBackend: "none",
        webSearchEnabled: false,
      }),
      db: app.db,
      bus: new MemoryEventBus(),
      runtime,
    });
    const result = await asyncLocalStorage.run(activityContext(worker.signal), () =>
      activities.runAgentTurn({
        ...scope,
        sessionId,
        workflowId: `session-${sessionId}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        trigger: triggerEventId ? { kind: "approval", triggerEventId } : { kind: "next" },
      }),
    );
    return result.status;
  };
  const decide = async (
    name: string,
    answer: { decision: "approve" | "reject"; elicitationRound?: number },
  ) => {
    const accepted = await acceptSessionApprovalDecision(app.db, {
      ...scope,
      sessionId,
      subjectId,
      payload: { approvalId: `call-${name}`, ...answer },
    });
    if (accepted.action !== "accepted") throw new Error(`decision ${accepted.action}`);
    return accepted.event.id;
  };
  /** What the agent read, and what the chat shows, for one call. */
  const outcome = async (name: string) => {
    const callId = `call-${name}`;
    const history = await getActiveSessionHistoryItemsPaged(app.db, scope.workspaceId, sessionId);
    const items = history.map((row) => row.item as Record<string, unknown>);
    const events = await listSessionEvents(app.db, scope.workspaceId, sessionId, {
      after: 0,
      limit: 500,
    });
    return {
      history: items
        .filter((item) => item.callId === callId)
        .map((item) => [item.type, (item.output as { text?: string } | undefined)?.text]),
      events: events
        .filter((event) => event.type === "agent.toolCall.output")
        .map((event) => event.payload as { id: string; output: unknown; recovery?: unknown })
        .filter((payload) => payload.id === callId)
        .map(({ output, recovery }) => ({ output, recovery })),
    };
  };
  return {
    model,
    turn,
    decide,
    outcome,
    /** What Temporal does to a running turn when its worker shuts down. */
    stopWorker: () => worker.abort(new CancelledFailure("WORKER_SHUTDOWN")),
  };
}

function activityContext(signal: AbortSignal): Context {
  const cancelled = new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  cancelled.catch(() => undefined);
  const info = {
    activityId: "1",
    activityType: "runAgentTurn",
    attempt: 1,
    heartbeatTimeoutMs: 120_000,
    isLocal: false,
    taskQueue: "turns",
  };
  const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, log() {} };
  return new Context(
    info as never,
    cancelled,
    signal,
    () => undefined,
    undefined,
    log as never,
    undefined as never,
    {} as never,
  );
}

const never = () => new Promise<never>(() => undefined);
const cutOff = {
  history: [
    ["function_call", undefined],
    ["function_call_result", CUT_OFF_RESULT],
  ],
  events: [
    {
      output: { isError: true, content: [{ type: "text", text: CUT_OFF_EVENT }] },
      recovery: {
        interrupted: true,
        outcome: "unknown",
        reason: "the end of an earlier attempt",
        unsupportedCallShape: false,
      },
    },
  ],
};

test("an approved call that ran when its worker stopped is not run again", async () => {
  const runs: string[] = [];
  const chat = await startChat(["send", "label"], {
    send: {
      needsApproval: true,
      run: async (callId) => {
        runs.push(callId);
        chat.stopWorker();
        return await never();
      },
    },
    label: {
      needsApproval: true,
      run: (callId) => {
        runs.push(callId);
        return "labelled";
      },
    },
  });
  expect(await chat.turn()).toBe("requires_action");
  await chat.decide("send", { decision: "approve" });
  // Both decisions are in before the resume, which runs the calls in order.
  const last = await chat.decide("label", { decision: "approve" });
  expect(await chat.turn(last)).toBe("recovering");
  expect(runs).toEqual(["call-send"]);

  expect(await chat.turn()).toBe("idle");
  // The call that had started is left alone; the one that had not still runs.
  expect(runs).toEqual(["call-send", "call-label"]);
  expect(await chat.outcome("send")).toEqual(cutOff);
  expect((await chat.outcome("label")).events).toEqual([
    { output: "labelled", recovery: undefined },
  ]);
  expect(chat.model.calls).toBe(2);
  expect(JSON.stringify(chat.model.requests[1]!.input)).toContain(CUT_OFF_RESULT);
});

test("a started call stays unknown when its tool is gone from the next attempt", async () => {
  const tools: Record<string, ScriptedTool> = {
    send: {
      needsApproval: true,
      run: async () => {
        chat.stopWorker();
        return await never();
      },
    },
  };
  const chat = await startChat(["send"], tools);
  expect(await chat.turn()).toBe("requires_action");
  expect(await chat.turn(await chat.decide("send", { decision: "approve" }))).toBe("recovering");
  delete tools.send;
  expect(await chat.turn()).toBe("idle");
  expect(await chat.outcome("send")).toEqual(cutOff);
});

test.each(["approve", "reject"] as const)(
  "a call that got its server's question answered (%s) is not run again",
  async (decision) => {
    let runs = 0;
    const chat = await startChat(["overwrite"], {
      overwrite: {
        run: async () => {
          runs += 1;
          // Two questions: answering the first one is a finished run of its own.
          if (runs <= 2) return question(runs);
          chat.stopWorker();
          return await never();
        },
      },
    });
    expect(await chat.turn()).toBe("requires_action");
    const first = await chat.decide("overwrite", { decision: "approve", elicitationRound: 1 });
    expect(await chat.turn(first)).toBe("requires_action");
    const second = await chat.decide("overwrite", { decision, elicitationRound: 2 });
    expect(await chat.turn(second)).toBe("recovering");
    expect(runs).toBe(3);

    expect(await chat.turn()).toBe("idle");
    expect(runs).toBe(3);
    expect(await chat.outcome("overwrite")).toEqual(cutOff);
  },
);

test("a refused call never starts, so a stopped worker changes nothing", async () => {
  let runs = 0;
  const chat = await startChat(["send"], {
    send: {
      needsApproval: true,
      run: () => {
        runs += 1;
      },
    },
  });
  expect(await chat.turn()).toBe("requires_action");
  const refused = await chat.decide("send", { decision: "reject" });
  expect(await chat.turn(refused)).toBe("idle");
  expect(runs).toBe(0);
  expect((await chat.outcome("send")).history.at(-1)).toEqual([
    "function_call_result",
    "Tool approval was rejected. This proposed tool call was not executed.",
  ]);
});
