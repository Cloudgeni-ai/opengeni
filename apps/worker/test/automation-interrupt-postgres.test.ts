import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  tool,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type StreamEvent,
} from "@openai/agents";
import {
  CreateScheduledTaskRequest,
  HUMAN_INPUT_AGENT_DECIDES_NOTE,
  SCHEDULED_OCCURRENCE_INTERRUPTS_GUIDANCE,
  type AccessGrant,
} from "@opengeni/contracts";
import { createValidatedScheduledTask, eventMatchesTrigger } from "@opengeni/core";
import {
  acceptSessionApprovalDecision,
  acceptSessionHumanInputResponse,
  bootstrapWorkspace,
  claimEventTriggerDispatch,
  claimSessionWorkForAttempt,
  createDb,
  createEventSource,
  createSession,
  decideScheduledTaskRunSteerOutcomeInTransaction,
  eventOccurrenceProducerKey,
  getActiveSessionHistoryItemsPaged,
  getSession,
  initializeSessionStartAtomically,
  listScheduledTaskRuns,
  listSessionEvents,
  markEventOccurrenceStarted,
  mutateSessionControlInTransaction,
  peekSessionWork,
  recordEventDelivery,
  sendAgentMessageInTransaction,
  setScheduledTaskEvents,
  steerAgentSessionInTransaction,
  stopSessionWorkstreamInTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectSessionActivityRls,
  type Database,
  type SessionCommandActor,
} from "@opengeni/db";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql as statement } from "drizzle-orm";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { ScriptedModel, functionCall, assistantMessage } from "@opengeni/testing/scripted-model";
import {
  createProductionAgentRuntime,
  isModelPreempted,
  preemptedResponseDone,
  type OpenGeniRuntime,
} from "@opengeni/runtime";
import {
  APPROVED_NOT_STARTED_TOOL_CALL_RESULT_TEXT,
  UNANSWERED_QUESTION_TOOL_CALL_RESULT_TEXT,
  AWAITING_APPROVAL_NOT_STARTED_TOOL_CALL_RESULT_TEXT,
} from "../../../packages/db/src/session-tool-call-settlement";
import { waitingSteer } from "../../../packages/db/src/sessions/pending-steer";
import { createActivityTestHarness } from "../src/activities";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";

// An automation that interrupts the chat it continues (`steersAnyTurn`)
// reaches it at the next model step whoever started the running turn, the way
// an agent's session_steer does. Real scheduled dispatch and worker turn
// paths, real PostgreSQL in the production RLS posture, an offline model.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
let bus = new MemoryEventBus();
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("automation-interrupt");
  if (!acquired) throw new Error("Native PostgreSQL required for automation interrupt tests");
  shared = acquired;
  // Turns for agent messages hash with pgcrypto, which this posture keeps
  // outside the data schema.
  const [crypto] = await shared.admin<Array<{ schema: string }>>`
    select extnamespace::regnamespace::text as schema from pg_extension where extname = 'pgcrypto'`;
  if (crypto!.schema !== shared.schema)
    await shared.admin.unsafe(`alter extension pgcrypto set schema ${shared.schema}`);
  app = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
beforeEach(() => {
  bus = new MemoryEventBus();
  wakes.length = 0;
});
afterAll(async () => {
  await app?.close();
  await shared?.release();
}, 60_000);

const PROMPT = "Read the new messages and answer them";
/** A failed check inside the tool would only become a tool error; runTurn rethrows it. */
const callbackFailures: unknown[] = [];
/** The chats whose workflow a dispatch woke. */
const wakes: string[] = [];

const settings = () =>
  testSettings({
    databaseUrl: shared.appUrl,
    openaiModel: "scripted-model",
    sandboxBackend: "none",
    eventTriggersEnabled: true,
  });

async function startChat(
  scope: { accountId: string; workspaceId: string; subjectId: string },
  message: string,
  options: { opened: boolean } = { opened: true },
) {
  const session = await createSession(app.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    createdBy: { kind: "subject", subjectId: scope.subjectId },
    initialMessage: message,
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  if (!options.opened) return session.id;
  await initializeSessionStartAtomically(app.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  return session.id;
}

async function fixture(options: { opened: boolean } = { opened: true }) {
  const subjectId = `user:automation-interrupt:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "automation-interrupt",
    accountExternalId: crypto.randomUUID(),
    accountName: "Automation interrupt",
    workspaceExternalSource: "automation-interrupt",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Automation interrupt",
    subjectId,
  });
  const grant: AccessGrant = access.workspaceGrants[0]!;
  const [personal] = await shared.admin<Array<{ id: string }>>`
    insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal') returning id`;
  await shared.admin`insert into organization_memberships
    (account_id, subject_id, status, personal_workspace_id)
    values (${grant.accountId}, ${subjectId}, 'active', ${personal!.id})`;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId!, subjectId };
  return {
    ...scope,
    grant,
    sessionId: await startChat(scope, "Work through the long task", options),
  };
}
type Ctx = Awaited<ReturnType<typeof fixture>>;

async function automation(
  ctx: Ctx,
  options: { interrupts?: boolean; name?: string; prompt?: string } = {},
) {
  return await createValidatedScheduledTask({
    settings: settings(),
    db: app.db,
    objectStorage: null,
    grant: ctx.grant,
    payload: CreateScheduledTaskRequest.parse({
      name: options.name ?? "Answer new messages",
      schedule: { type: "manual" },
      prompt: options.prompt ?? PROMPT,
      targetSessionId: ctx.sessionId,
      overlapPolicy: "steer",
      ...((options.interrupts ?? true) ? { steersAnyTurn: true } : {}),
    }),
  });
}

async function fire(
  ctx: Ctx,
  taskId: string,
  input: { producerKey?: string; triggerType?: "scheduled" | "event" } = {},
) {
  return await createScheduledTaskActivities(
    async () =>
      ({
        settings: settings(),
        db: app.db,
        bus,
        wakeSessionWorkflow: async (wake: { sessionId: string }) => {
          wakes.push(wake.sessionId);
        },
      }) as unknown as ActivityServices,
  ).dispatchScheduledTaskRun({
    workspaceId: ctx.workspaceId,
    taskId,
    triggerType: input.triggerType ?? "scheduled",
    producerKey: input.producerKey ?? `automation-interrupt:${crypto.randomUUID()}`,
  });
}

/** Offline runtime: the production SDK call flow over a scripted model plus two local tools. */
function scriptedRuntime(model: Model, onTool: () => Promise<void> = async () => {}) {
  const production = createProductionAgentRuntime({ model });
  const parameters = {
    type: "object" as const,
    properties: {},
    required: [],
    additionalProperties: false as const,
  };
  return {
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
      agent.tools.push(
        tool({
          name: "local_fixture",
          description: "Offline step of the work",
          parameters,
          strict: false,
          execute: async () => {
            await onTool().catch((error) => callbackFailures.push(error));
            // A handover never cuts off a call in progress.
            await Bun.sleep(50);
            return "step done";
          },
        }),
        tool({
          name: "needs_approval",
          description: "Offline step a person approves",
          parameters,
          strict: false,
          needsApproval: true,
          execute: async () => "approved step done",
        }),
      );
      return agent;
    },
  } satisfies OpenGeniRuntime as OpenGeniRuntime;
}

/** A provider stream that keeps generating until it is cut short. */
class GeneratingModel implements Model {
  requests: Array<{ at: number; input: ModelRequest["input"] }> = [];
  constructor(private readonly whileGenerating: () => Promise<void>) {}
  async getResponse(): Promise<ModelResponse> {
    throw new Error("streamed only");
  }
  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    this.requests.push({ at: performance.now(), input: request.input });
    const usage = { requests: 1, inputTokens: 40, outputTokens: 5, totalTokens: 45 };
    yield { type: "response_started" };
    if (this.requests.length > 1) {
      const output = [assistantMessage("Messages answered.", "msg-answer")];
      yield { type: "response_done", response: { id: "done", output, usage } } as StreamEvent;
      return;
    }
    yield {
      type: "output_text_delta",
      itemId: "msg-cut",
      delta: "Next I wi",
    } as StreamEvent;
    await this.whileGenerating();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the run never cut the stream")), 30_000);
      const stop = () => {
        clearTimeout(timer);
        resolve();
      };
      if (request.signal?.aborted) stop();
      else request.signal?.addEventListener("abort", stop, { once: true });
    });
    if (!isModelPreempted(request.signal)) throw request.signal?.reason;
    yield preemptedResponseDone({ id: "cut", output: [], usage } as never);
  }
}

async function runTurn(ctx: Ctx, runtime: OpenGeniRuntime, answerEventId?: string) {
  const result = await createActivityTestHarness({
    settings: settings(),
    db: app.db,
    bus,
    runtime,
  }).runAgentTurn({
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId: ctx.sessionId,
    workflowId: `session-${ctx.sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    trigger: answerEventId ? { kind: "approval", triggerEventId: answerEventId } : { kind: "next" },
  });
  const failure = callbackFailures.shift();
  if (failure) throw failure;
  return result;
}

async function send(
  ctx: Ctx,
  text: string,
  delivery: "send" | "steer" = "send",
  resources: Parameters<typeof submitHumanPromptInTransaction>[1]["resources"] = [],
) {
  await withWorkspaceSessionActivityRls(app.db, ctx.workspaceId, (db) =>
    db.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as Database, {
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        sessionId: ctx.sessionId,
        subjectId: ctx.subjectId,
        actor: { type: "human", subjectId: ctx.subjectId },
        operationKey: crypto.randomUUID(),
        delivery,
        text,
        resources,
        source: "user",
        reasoningEffortFallback: "medium",
      }),
    ),
  );
}

/** Another agent, working in its own chat, messages this one, or steers it. */
async function messageFromAnotherAgent(ctx: Ctx, delivery: "send" | "steer" = "send") {
  const sessionId = await startChat(ctx, "Help the other agent");
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(app.db, ctx.workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error("the other agent did not start");
  const actor: SessionCommandActor = {
    type: "agent_attempt",
    sessionId,
    turnId: claim.turn.id,
    attemptId,
    executionGeneration: claim.turn.executionGeneration,
  };
  await withWorkspaceSessionActivityRls(app.db, ctx.workspaceId, (db) =>
    db.transaction(async (tx) => {
      const input = {
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        targetSessionId: ctx.sessionId,
        actor,
        operationKey: crypto.randomUUID(),
      };
      const text = "Please check the report";
      if (delivery === "steer")
        await steerAgentSessionInTransaction(tx as never, { ...input, instruction: text });
      else await sendAgentMessageInTransaction(tx as unknown as Database, { ...input, text });
    }),
  );
}

async function turns(ctx: Ctx) {
  return await shared.admin<
    Array<{ id: string; status: string; scheduled_task_run_id: string | null }>
  >`select id, status, scheduled_task_run_id from session_turns
     where session_id = ${ctx.sessionId} order by created_at`;
}

async function runs(ctx: Ctx, taskId: string) {
  return (await listScheduledTaskRuns(app.db, ctx.workspaceId, taskId)).reverse();
}

async function occurrenceStates(ctx: Ctx) {
  const rows = await shared.admin<Array<{ state: string }>>`
    select state from session_system_updates
     where session_id = ${ctx.sessionId} and kind = 'scheduled_occurrence' order by created_at`;
  return rows.map((row) => row.state);
}

async function handovers(ctx: Ctx) {
  return (
    await listSessionEvents(app.db, ctx.workspaceId, ctx.sessionId, { after: 0, limit: 500 })
  ).filter((event) => event.type === "turn.superseded");
}

async function historyShape(ctx: Ctx) {
  const rows = await getActiveSessionHistoryItemsPaged(app.db, ctx.workspaceId, ctx.sessionId);
  return rows.flatMap((row) => {
    const item = row.item as { type?: string; role?: string; content?: unknown; name?: string };
    if (item.role === "system" || item.role === "developer") return [];
    const text = JSON.stringify(item.content ?? "");
    if (item.role === "user")
      return [
        text.includes(PROMPT)
          ? "user:automation"
          : text.includes("Work through the long task")
            ? "user:task"
            : "user:other",
      ];
    if (item.type === "function_call") return [`call:${item.name}`];
    if (item.type === "function_call_result") return ["result"];
    if (item.role === "assistant") return ["assistant"];
    return [`${item.type ?? "item"}:${item.role ?? "none"}`];
  });
}

const say = (text: string) => ({ id: crypto.randomUUID(), output: [assistantMessage(text)] });
const step = (id: string, name = "local_fixture") => ({
  id: crypto.randomUUID(),
  output: [functionCall(name, {}, id)],
});

const askColour = () =>
  functionCall(
    "request_human_input",
    {
      questions: [
        {
          id: "colour",
          kind: "text",
          prompt: "Which colour?",
          label: null,
          helpText: null,
          skillReview: null,
          options: [],
          secret: null,
          required: true,
          confirm: null,
          validation: null,
        },
      ],
      allowSkip: true,
      expiresInSeconds: null,
    },
    "call-question",
  );

/** What the person answers the chat's open question or approval with. */
async function answer(
  ctx: Ctx,
  waitingFor: "a question" | "a question left to the agent" | "an approval",
) {
  const scope = {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId: ctx.sessionId,
    clientEventId: crypto.randomUUID(),
  };
  if (waitingFor === "an approval")
    return (
      await acceptSessionApprovalDecision(app.db, {
        ...scope,
        subjectId: ctx.subjectId,
        payload: { approvalId: "call-approval", decision: "approve" },
      })
    ).action;
  const [question] = await shared.admin<Array<{ id: string }>>`
    select id from session_human_input_requests where session_id = ${ctx.sessionId}`;
  const result = await acceptSessionHumanInputResponse(app.db, {
    ...scope,
    requestId: question!.id,
    respondedBy: ctx.subjectId,
    response:
      waitingFor === "a question"
        ? { outcome: "answered", answers: [{ questionId: "colour", values: ["teal"] }] }
        : { outcome: "skipped", agentDecides: true },
  });
  // A question that was closed first says so, and doesn't use the answer.
  return result.action === "completed" ? result.settledBy : result.action;
}

/** Runs the chat the way its workflow does until nothing is left to start. */
async function drain(ctx: Ctx, runtime: OpenGeniRuntime) {
  for (let turn = 0; turn < 6; turn += 1) {
    const work = await peekSessionWork(app.db, ctx.workspaceId, ctx.sessionId);
    if (work.kind === "approval-pending") await runTurn(ctx, runtime, work.triggerEventId);
    else if (work.kind === "runnable") await runTurn(ctx, runtime);
    else return;
  }
  throw new Error("the chat never came to rest");
}

for (const startedBy of ["a person", "another automation", "an agent"] as const)
  test(`a run takes over at the next model step from a turn started by ${startedBy}, and the tool finishes`, async () => {
    // The agent's message starts the chat's first turn; the others follow one.
    const byAgent = startedBy === "an agent";
    const ctx = await fixture({ opened: !byAgent });
    const opened = startedBy === "another automation";
    const task = await automation(ctx);
    let fired = 0;
    const model = new ScriptedModel([
      ...(opened ? [say("Ready.")] : []),
      step("call-1"),
      say("Messages answered."),
    ]);
    const runtime = scriptedRuntime(model, async () => {
      fired += 1;
      expect((await fire(ctx, task.id)).action).toBe("signal");
    });
    if (byAgent) await messageFromAnotherAgent(ctx);
    if (opened) {
      expect((await runTurn(ctx, runtime)).status).toBe("idle");
      const other = await automation(ctx, { interrupts: false, name: "Post the daily brief" });
      await fire(ctx, other.id);
    }
    expect((await runTurn(ctx, runtime)).status).toBe("idle");
    expect(fired).toBe(1);
    expect(model.calls).toBe(opened ? 2 : 1);
    expect((await handovers(ctx)).map((event) => event.payload)).toEqual([
      expect.objectContaining({ reason: "steer", atModelStep: true }),
    ]);
    expect((await turns(ctx)).at(-1)?.status).toBe("superseded");
    const [run] = await runs(ctx, task.id);
    expect(run).toMatchObject({ status: "dispatched", steerOutcome: "interrupts" });

    expect((await runTurn(ctx, runtime)).status).toBe("idle");
    expect((await turns(ctx)).at(-1)).toMatchObject({
      status: "completed",
      scheduled_task_run_id: run!.id,
    });
    // The finished call and its result stay, and the run follows them.
    expect((await historyShape(ctx)).slice(-4)).toEqual([
      "call:local_fixture",
      "result",
      "user:automation",
      "assistant",
    ]);
  });

test("a run cuts a model response short, and its own turn starts within seconds", async () => {
  const ctx = await fixture();
  const task = await automation(ctx);
  let firedAt = 0;
  const model = new GeneratingModel(async () => {
    firedAt = performance.now();
    // Only the dispatch itself tells the running turn, as in production.
    await fire(ctx, task.id).catch((error) => callbackFailures.push(error));
  });
  const runtime = scriptedRuntime(model);
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect(model.requests).toHaveLength(1);
  expect((await handovers(ctx)).map((event) => event.payload)).toEqual([
    expect.objectContaining({ reason: "steer", atModelStep: true, cutOffText: "Next I wi" }),
  ]);

  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect(model.requests).toHaveLength(2);
  const waited = Math.round(model.requests[1]!.at - firedAt);
  console.info(`[automation-interrupt] event to the run's first model request: ${waited} ms`);
  expect(waited).toBeLessThan(30_000);
  // Nothing already sent changed: the first request is a prefix of the next.
  const [first, second] = model.requests.map((request) => JSON.stringify(request.input));
  expect(second!.startsWith(first!.slice(0, -1))).toBe(true);
  expect(await historyShape(ctx)).toEqual(["user:task", "user:automation", "assistant"]);
});

test("a run replaces a pending approval at once, and the approval can no longer run its call", async () => {
  for (const when of ["while the step before it runs", "after the chat waits"] as const) {
    const ctx = await fixture();
    const task = await automation(ctx);
    const model = new ScriptedModel([
      {
        id: crypto.randomUUID(),
        output: [
          functionCall("local_fixture", {}, "call-1"),
          functionCall("needs_approval", {}, "call-2"),
        ],
      },
      say("Messages answered."),
    ]);
    const during = when === "while the step before it runs";
    const runtime = scriptedRuntime(model, async () => {
      if (during) await fire(ctx, task.id);
    });
    const parked = await runTurn(ctx, runtime);
    expect(parked.status).toBe(during ? "idle" : "requires_action");
    if (!during) {
      expect((await turns(ctx)).at(-1)?.status).toBe("requires_action");
      expect((await fire(ctx, task.id)).action).toBe("signal");
      expect(wakes).toContain(ctx.sessionId);
    }
    expect((await turns(ctx)).at(-1)?.status).toBe("superseded");
    expect((await getSession(app.db, ctx.workspaceId, ctx.sessionId))?.status).not.toBe(
      "requires_action",
    );
    expect((await runTurn(ctx, runtime)).status).toBe("idle");
    // Every call of the interrupted step has a result; the refused one never ran.
    const shape = await historyShape(ctx);
    expect(shape.filter((item) => item.startsWith("call:"))).toHaveLength(2);
    expect(shape.filter((item) => item === "result")).toHaveLength(2);
    expect(JSON.stringify(model.requests)).not.toContain("approved step done");
    expect(shape.slice(-2)).toEqual(["user:automation", "assistant"]);
  }
});

test("two runs close together each interrupt once, and both stay in the chat", async () => {
  const ctx = await fixture();
  const messages = await automation(ctx);
  const alerts = await automation(ctx, { name: "Look at new alerts" });
  const model = new ScriptedModel([step("call-1"), say("Both answered.")]);
  const runtime = scriptedRuntime(model, async () => {
    await Promise.all([fire(ctx, messages.id), fire(ctx, alerts.id)]);
  });
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  for (let turn = 0; turn < 4 && (await occurrenceStates(ctx)).includes("pending"); turn += 1)
    expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect(await occurrenceStates(ctx)).toEqual(["delivered", "delivered"]);
  expect(model.calls).toBe(2);
  // The person's turn is interrupted once, whatever arrived with it.
  const [person, ...own] = await turns(ctx);
  expect(person).toMatchObject({ status: "superseded", scheduled_task_run_id: null });
  expect(own.at(-1)?.status).toBe("completed");
  expect((await handovers(ctx)).filter((event) => event.turnId === person!.id)).toHaveLength(1);
  expect((await historyShape(ctx)).filter((item) => item === "user:automation")).toHaveLength(2);
});

/** What the chat read, told apart by automation: the given prompts, in order. */
async function readInOrder(ctx: Ctx, texts: readonly string[]) {
  const rows = await getActiveSessionHistoryItemsPaged(app.db, ctx.workspaceId, ctx.sessionId);
  return rows.flatMap((row) => {
    const text = JSON.stringify(row.item);
    return texts.filter((candidate) => text.includes(candidate));
  });
}

async function runUntilNothingWaits(ctx: Ctx, runtime: OpenGeniRuntime) {
  for (let turn = 0; turn < 8; turn += 1) {
    const [waiting] = await shared.admin<Array<{ count: number }>>`
      select count(*)::int as count from session_system_updates
       where session_id = ${ctx.sessionId} and state = 'pending'
         and kind in ('scheduled_occurrence', 'agent_message')`;
    if (waiting!.count === 0) return;
    expect((await runTurn(ctx, runtime)).status).toBe("idle");
  }
  throw new Error("something still waits after eight turns");
}

const BRIEF = "Write the daily brief";
const AGENT_MESSAGE = "Please check the report";

test("a run goes ahead of an ordinary run and an agent message that waited before it", async () => {
  for (const when of ["during a turn", "between turns"] as const) {
    const ctx = await fixture();
    const messages = await automation(ctx);
    const brief = await automation(ctx, { interrupts: false, name: "Daily brief", prompt: BRIEF });
    const queue = async () => {
      await fire(ctx, brief.id);
      await messageFromAnotherAgent(ctx);
      await fire(ctx, messages.id);
    };
    const during = when === "during a turn";
    const model = new ScriptedModel([
      during ? step("call-1") : say("Task done."),
      say("One."),
      say("Two."),
      say("Three."),
    ]);
    const runtime = scriptedRuntime(model, queue);
    expect((await runTurn(ctx, runtime)).status).toBe("idle");
    expect(model.calls).toBe(1);
    if (!during) await queue();
    expect(await handovers(ctx)).toHaveLength(during ? 1 : 0);

    // The next turn is the interrupting run's own; the others still arrive.
    expect((await runTurn(ctx, runtime)).status).toBe("idle");
    const [run] = await runs(ctx, messages.id);
    expect((await turns(ctx)).at(-1)).toMatchObject({ scheduled_task_run_id: run!.id });
    const read = [PROMPT, BRIEF, AGENT_MESSAGE];
    expect((await readInOrder(ctx, read))[0]).toBe(PROMPT);
    await runUntilNothingWaits(ctx, runtime);
    expect(await readInOrder(ctx, read)).toEqual(read);
    expect(await occurrenceStates(ctx)).toEqual(["delivered", "delivered"]);
  }
});

const FIRST = "Answer the first message";
const SECOND = "Answer the second message";

test("two runs during one response, or one while the first is taken up, both arrive in order", async () => {
  for (const when of ["one response", "before the claim", "during the claim"] as const) {
    const ctx = await fixture();
    const first = await automation(ctx, { name: "First", prompt: FIRST });
    const second = await automation(ctx, { name: "Second", prompt: SECOND });
    const model = new GeneratingModel(async () => {
      await fire(ctx, first.id).catch((error) => callbackFailures.push(error));
      if (when === "one response")
        await fire(ctx, second.id).catch((error) => callbackFailures.push(error));
    });
    const runtime = scriptedRuntime(model);
    expect((await runTurn(ctx, runtime)).status).toBe("idle");
    expect(model.requests).toHaveLength(1);
    if (when === "before the claim") await fire(ctx, second.id);
    if (when === "during the claim") {
      const [taken] = await Promise.all([runTurn(ctx, runtime), fire(ctx, second.id)]);
      expect(taken.status).toBe("idle");
    }
    await runUntilNothingWaits(ctx, runtime);
    expect(await readInOrder(ctx, [FIRST, SECOND])).toEqual([FIRST, SECOND]);
    expect(await occurrenceStates(ctx)).toEqual(["delivered", "delivered"]);
    const [person] = await turns(ctx);
    expect((await handovers(ctx)).filter((event) => event.turnId === person!.id)).toHaveLength(1);
    // The last request the model got holds both.
    const last = JSON.stringify(model.requests.at(-1)!.input);
    expect(last.indexOf(FIRST)).toBeGreaterThan(0);
    expect(last.indexOf(SECOND)).toBeGreaterThan(last.indexOf(FIRST));
  }
});

test("a run closes a question to a person, like session_steer, and is read next", async () => {
  const ctx = await fixture();
  const task = await automation(ctx);
  const model = new ScriptedModel([
    {
      id: crypto.randomUUID(),
      output: [askColour()],
    },
    say("Messages answered."),
  ]);
  const runtime = scriptedRuntime(model);
  expect((await runTurn(ctx, runtime)).status).toBe("requires_action");
  expect((await fire(ctx, task.id)).action).toBe("signal");
  expect(wakes).toContain(ctx.sessionId);
  const [question] = await shared.admin<Array<{ status: string }>>`
    select status from session_human_input_requests where session_id = ${ctx.sessionId}`;
  expect(question?.status).toBe("cancelled");
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  const input = model.requests.at(-1)!.input as Array<Record<string, unknown>>;
  // The same result a question closed by session_steer gets: nobody answered.
  expect(input.find((item) => item.type === "function_call_result")).toMatchObject({
    callId: "call-question",
    output: { text: UNANSWERED_QUESTION_TOOL_CALL_RESULT_TEXT },
  });
  expect((await historyShape(ctx)).slice(-2)).toEqual(["user:automation", "assistant"]);
});

for (const waitingFor of ["a question", "an approval"] as const)
  test(`an accepted answer to ${waitingFor} is applied before a run, an agent or a person takes over`, async () => {
    const applied = waitingFor === "a question" ? "teal" : "approved step done";
    for (const steeredBy of ["run", "agent", "person"] as const)
      for (const order of ["answer first", "steer first", "at once", "at once"] as const) {
        const ctx = await fixture();
        const task = await automation(ctx);
        const steer = {
          run: { text: PROMPT, give: async () => void (await fire(ctx, task.id)) },
          agent: {
            text: "Please check the report",
            give: async () => await messageFromAnotherAgent(ctx, "steer"),
          },
          person: {
            text: "What is the status?",
            give: async () => await send(ctx, "What is the status?", "steer"),
          },
        }[steeredBy];
        const model = new ScriptedModel([
          {
            id: crypto.randomUUID(),
            output: [
              waitingFor === "a question"
                ? askColour()
                : functionCall("needs_approval", {}, "call-approval"),
            ],
          },
          say("Done."),
        ]);
        const runtime = scriptedRuntime(model);
        expect((await runTurn(ctx, runtime)).status).toBe("requires_action");
        let accepted: string;
        if (order === "at once")
          [accepted] = await Promise.all([answer(ctx, waitingFor), steer.give()]);
        else if (order === "answer first") {
          accepted = await answer(ctx, waitingFor);
          await steer.give();
        } else {
          await steer.give();
          accepted = await answer(ctx, waitingFor);
        }
        const closed = waitingFor === "a question" ? "earlier_response" : "conflict";
        if (order === "at once") expect(["accepted", closed]).toContain(accepted);
        else expect(accepted).toBe(order === "answer first" ? "accepted" : closed);
        await drain(ctx, runtime);
        // One request reads both: the steer took over before the resumed turn's next one.
        expect(model.calls).toBe(2);
        const read = JSON.stringify(model.requests.at(-1)!.input);
        expect(read).toContain(steer.text);
        if (accepted === "accepted") {
          expect(read).not.toContain("outcome is unknown");
          expect(read.indexOf(applied)).toBeGreaterThan(-1);
          expect(read.indexOf(applied)).toBeLessThan(read.lastIndexOf(steer.text));
        } else expect(read).not.toContain(applied);
      }
  });

test("a repeated dispatch of one run never interrupts twice", async () => {
  const ctx = await fixture();
  const task = await automation(ctx);
  const producerKey = `automation-interrupt:${crypto.randomUUID()}`;
  let steps = 0;
  const model = new ScriptedModel([
    step("call-1"),
    // The run's own turn works through a step too, and the dispatch repeats.
    step("call-2"),
    say("Messages answered."),
    step("call-3"),
    say("Follow-up done."),
  ]);
  const runtime = scriptedRuntime(model, async () => {
    steps += 1;
    await fire(ctx, task.id, { producerKey });
    await fire(ctx, task.id, { producerKey });
  });
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  await send(ctx, "And the follow-up?");
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect(steps).toBe(3);
  expect(model.calls).toBe(5);
  expect(await handovers(ctx)).toHaveLength(1);
  expect(await runs(ctx, task.id)).toHaveLength(1);
  expect(await occurrenceStates(ctx)).toEqual(["delivered"]);
});

test("a run whose identity may no longer control the chat waits for the turn, and says so", async () => {
  const ctx = await fixture();
  const task = await automation(ctx);
  await shared.admin`update workspace_memberships
    set permissions = ${shared.admin.json(["workspace:read", "sessions:read", "sessions:create", "scheduled_tasks:manage", "scheduled_tasks:run"])}
    where workspace_id = ${ctx.workspaceId} and subject_id = ${ctx.subjectId}`;
  const model = new ScriptedModel([step("call-1"), say("Task done."), say("Messages answered.")]);
  const runtime = scriptedRuntime(model, async () => {
    expect((await fire(ctx, task.id)).action).toBe("signal");
  });
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect(model.calls).toBe(2);
  expect(await handovers(ctx)).toEqual([]);
  expect((await runs(ctx, task.id))[0]).toMatchObject({ steerOutcome: "waits_no_access" });
  expect(await occurrenceStates(ctx)).toEqual(["pending"]);
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect(await occurrenceStates(ctx)).toEqual(["delivered"]);
});

/** What a dispatch of this run, first or repeated, decides about interrupting the chat. */
const decided = async (ctx: Ctx, runId: string) =>
  await withWorkspaceSessionActivityRls(app.db, ctx.workspaceId, async (db) =>
    decideScheduledTaskRunSteerOutcomeInTransaction(db as unknown as Database, {
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      runId,
      sessionId: ctx.sessionId,
    }),
  );

test("a repeated dispatch reads what was decided for the run, and never decides again", async () => {
  const ctx = await fixture();
  const task = await automation(ctx);
  await fire(ctx, task.id);
  const [run] = await runs(ctx, task.id);
  expect(run).toMatchObject({ steerOutcome: "interrupts" });
  await shared.admin`update workspace_memberships set permissions = '["workspace:read"]'::jsonb
    where workspace_id = ${ctx.workspaceId} and subject_id = ${ctx.subjectId}`;
  expect(await decided(ctx, run!.id)).toBe("interrupts");
  expect((await runs(ctx, task.id))[0]).toMatchObject({ steerOutcome: "interrupts" });
});

test("deciding for a run leaves the rest of the transaction to whoever it acts as", async () => {
  // The decision reads as the automation's owner; what follows must not.
  const ctx = await fixture();
  const task = await automation(ctx);
  await fire(ctx, task.id);
  const [run] = await runs(ctx, task.id);
  await shared.admin`update scheduled_task_runs set steer_outcome = null where id = ${run!.id}`;
  const caller = `user:caller:${crypto.randomUUID()}`;
  const seen = await withWorkspaceSessionActivityRls(app.db, ctx.workspaceId, (db) =>
    db.transaction(async (tx) => {
      await tx.execute(statement`select set_config('opengeni.subject_id', ${caller}, true)`);
      const outcome = await decideScheduledTaskRunSteerOutcomeInTransaction(
        tx as unknown as Database,
        {
          accountId: ctx.accountId,
          workspaceId: ctx.workspaceId,
          runId: run!.id,
          sessionId: ctx.sessionId,
        },
      );
      const [after] = (await tx.execute(
        statement`select current_setting('opengeni.subject_id', true) as subject`,
      )) as unknown as Array<{ subject: string }>;
      return { outcome, subject: after!.subject };
    }),
  );
  expect(seen).toEqual({ outcome: "interrupts", subject: caller });
});

test("a run never ends the turn of a machine's owner when it couldn't start there", async () => {
  // The chat's person works on their own machine. A colleague's run could not
  // start work there, so it must not stop theirs; the person's own run may.
  for (const automationOf of ["a colleague", "the machine's owner"] as const) {
    const ctx = await fixture();
    const subjectId = `user:colleague:${crypto.randomUUID()}`;
    const [personal] = await shared.admin<Array<{ id: string }>>`
      insert into workspaces (account_id, name) values (${ctx.accountId}, 'Colleague') returning id`;
    await shared.admin`insert into organization_memberships
      (account_id, subject_id, status, personal_workspace_id)
      values (${ctx.accountId}, ${subjectId}, 'active', ${personal!.id})`;
    await shared.admin`insert into workspace_memberships
      (account_id, workspace_id, subject_id, role, permissions)
      select account_id, workspace_id, ${subjectId}, role, permissions from workspace_memberships
      where workspace_id = ${ctx.workspaceId} and subject_id = ${ctx.subjectId}`;
    const runsAs: Ctx =
      automationOf === "a colleague"
        ? { ...ctx, subjectId, grant: { ...ctx.grant, subjectId } }
        : ctx;
    const task = await automation(runsAs);
    const model = new ScriptedModel([step("call-1"), say("Task done.")]);
    const runtime = scriptedRuntime(model, async () => {
      await shared.admin.begin(async (sql) => {
        await sql`set local session_replication_role = replica`;
        const [enrollment] = await sql<Array<{ id: string }>>`
          insert into enrollments (account_id, workspace_id, pubkey, authority_scope,
            authority_id, owner_organization_membership_id)
          select ${ctx.accountId}, ${ctx.workspaceId}, ${crypto.randomUUID()}, 'user',
            gen_random_uuid(), id
          from organization_memberships
          where account_id = ${ctx.accountId} and subject_id = ${ctx.subjectId} returning id`;
        const [machine] = await sql<Array<{ id: string }>>`
          insert into sandboxes (account_id, workspace_id, kind, name, enrollment_id)
          values (${ctx.accountId}, ${ctx.workspaceId}, 'selfhosted', 'Laptop', ${enrollment!.id})
          returning id`;
        await sql`update sessions set active_sandbox_id = ${machine!.id}
          where id = ${ctx.sessionId}`;
      });
      await fire(runsAs, task.id);
    });
    expect((await runTurn(ctx, runtime)).status).toBe("idle");
    const waits = automationOf === "a colleague";
    expect((await runs(ctx, task.id))[0]).toMatchObject({
      steerOutcome: waits ? "waits_personal_machine" : "interrupts",
    });
    expect(await handovers(ctx)).toHaveLength(waits ? 0 : 1);
    expect(model.calls).toBe(waits ? 2 : 1);
  }
});

test("turning the option off stops a run that already waits from interrupting", async () => {
  const ctx = await fixture();
  const task = await automation(ctx);
  const model = new ScriptedModel([step("call-1"), say("Task done.")]);
  const runtime = scriptedRuntime(model, async () => {
    await fire(ctx, task.id);
    await shared.admin`update scheduled_tasks set steers_any_turn = false where id = ${task.id}`;
  });
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect(model.calls).toBe(2);
  expect(await handovers(ctx)).toEqual([]);
  expect(await occurrenceStates(ctx)).toEqual(["pending"]);
});

test("a paused chat stays paused: the run is refused as without the option", async () => {
  const ctx = await fixture();
  const task = await automation(ctx);
  await withWorkspaceSubjectSessionActivityRls(app.db, ctx.workspaceId, ctx.subjectId, (db) =>
    mutateSessionControlInTransaction(db, {
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      action: "pause",
      actor: { type: "human", subjectId: ctx.subjectId },
      operationKey: crypto.randomUUID(),
    }),
  );
  expect((await fire(ctx, task.id)).action).toBe("blocked");
  expect(await runs(ctx, task.id)).toEqual([
    expect.objectContaining({ status: "skipped", error: "scheduled_session_paused" }),
  ]);
  expect(await occurrenceStates(ctx)).toEqual([]);
});

/** The chat's turns in the order they started: a run by its automation's name, a message by its text. */
async function turnOrder(ctx: Ctx) {
  const rows = await shared.admin<Array<{ name: string }>>`
    select coalesce(task.name, turn.prompt) as name from session_turns turn
      left join scheduled_task_runs run on run.id = turn.scheduled_task_run_id
      left join scheduled_tasks task on task.id = run.task_id
     where turn.session_id = ${ctx.sessionId} and turn.started_at is not null
     order by turn.started_at`;
  return rows.map((row) => row.name);
}
const TASK = "Work through the long task";
/** The index of the first request the model got with this text in it. */
const firstRead = (model: ScriptedModel, text: string) =>
  model.requests.findIndex((request) => JSON.stringify(request.input).includes(text));

test("runs and queued messages take turns, and each message gets its own", async () => {
  const ctx = await fixture();
  const first = await automation(ctx, { name: "First", prompt: FIRST });
  const second = await automation(ctx, { name: "Second", prompt: SECOND });
  const model = new ScriptedModel([
    step("call-1"),
    ...["One.", "Two.", "Three.", "Four."].map((text) => say(text)),
  ]);
  const runtime = scriptedRuntime(model, async () => {
    await send(ctx, "Also keep notes");
    await fire(ctx, first.id);
    await send(ctx, "And save them");
    await fire(ctx, second.id);
  });
  await drain(ctx, runtime);
  expect(await turnOrder(ctx)).toEqual([
    TASK,
    "First",
    "Also keep notes",
    "Second",
    "And save them",
  ]);
  // Each has exactly one request of its own, so nothing was read by another's turn.
  expect(
    [FIRST, "Also keep notes", SECOND, "And save them"].map((text) => firstRead(model, text)),
  ).toEqual([1, 2, 3, 4]);
  expect((await turns(ctx)).map((row) => row.status)).toEqual([
    "superseded",
    "completed",
    "completed",
    "completed",
    "completed",
  ]);
});

test("a queued message has its turn after one run, however many runs arrive", async () => {
  const ctx = await fixture();
  const task = await automation(ctx);
  const model = new ScriptedModel([
    step("call-1"),
    // A run finishes when a message waits for it, though another run waits too.
    step("call-2"),
    say("First run done."),
    step("call-3"),
    step("call-4"),
    say("Second run done."),
    step("call-5"),
    step("call-6"),
    say("All answered."),
  ]);
  // A new run arrives during each of the first turns, and a person writes in two.
  const messages = new Map([
    [1, "Also keep notes"],
    [4, "And save them"],
  ]);
  let turn = 0;
  const runtime = scriptedRuntime(model, async () => {
    turn += 1;
    const text = messages.get(turn);
    if (text) await send(ctx, text);
    if (turn < 5) await fire(ctx, task.id);
  });
  for (let index = 0; index < 7; index += 1)
    expect((await runTurn(ctx, runtime)).status).toBe("idle");
  const run = "Answer new messages";
  expect(await turnOrder(ctx)).toEqual([
    TASK,
    run,
    "Also keep notes",
    // Two runs wait by now, so the first hands over to the second at once.
    run,
    run,
    "And save them",
    run,
  ]);
  expect(model.calls).toBe(9);
  // A message is read in its own turn, which gets a model step of its own
  // although a run waits, and is interrupted at the next one.
  expect(firstRead(model, "Also keep notes")).toBe(3);
  expect(firstRead(model, "And save them")).toBe(6);
  expect((await turns(ctx)).map((row) => row.status).sort()).toEqual([
    ...Array.from({ length: 3 }, () => "completed"),
    ...Array.from({ length: 4 }, () => "superseded"),
  ]);
  // The interrupted message's work stays, and the run after it is told to finish it.
  const after = JSON.stringify(model.requests[4]!.input);
  expect(after.lastIndexOf(SCHEDULED_OCCURRENCE_INTERRUPTS_GUIDANCE)).toBeGreaterThan(
    after.indexOf("Also keep notes"),
  );
});

test("a run that waits for a person gives way to the next run, also when a message waits", async () => {
  const ctx = await fixture();
  const first = await automation(ctx, { name: "First", prompt: FIRST });
  const second = await automation(ctx, { name: "Second", prompt: SECOND });
  const model = new ScriptedModel([
    say("Done."),
    step("call-1"),
    { id: crypto.randomUUID(), output: [askColour()] },
    say("Noted."),
    say("Second run done."),
  ]);
  // Both arrive while the first run works, so it goes on, and then asks.
  const runtime = scriptedRuntime(model, async () => {
    await send(ctx, "Also keep notes");
    await fire(ctx, second.id);
  });
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  await fire(ctx, first.id);
  // Nobody may ever answer, so the question must not hold the chat.
  await drain(ctx, runtime);
  expect(await turnOrder(ctx)).toEqual([TASK, "First", "Also keep notes", "Second"]);
  expect((await turns(ctx)).map((row) => row.status)).toEqual([
    "completed",
    "superseded",
    "completed",
    "completed",
  ]);
  expect(callResult(model, "call-question")).toContain(UNANSWERED_QUESTION_TOOL_CALL_RESULT_TEXT);
});

test("a message goes first only after a run that interrupts, not after an ordinary one", async () => {
  const ctx = await fixture();
  const ordinary = await automation(ctx, { interrupts: false, name: "Ordinary", prompt: FIRST });
  const task = await automation(ctx);
  const model = new ScriptedModel([
    say("Task done."),
    step("call-1"),
    say("Messages answered."),
    say("Noted."),
  ]);
  const runtime = scriptedRuntime(model, async () => {
    await send(ctx, "Also keep notes");
    await fire(ctx, task.id);
  });
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  await fire(ctx, ordinary.id);
  await drain(ctx, runtime);
  // The ordinary run ended while the message waited, which gives it no turn.
  expect(await turnOrder(ctx)).toEqual([
    TASK,
    "Ordinary",
    "Answer new messages",
    "Also keep notes",
  ]);
});

test("a message that waited for a run and now waits for an approval makes way for the next run", async () => {
  const ctx = await fixture();
  const task = await automation(ctx);
  const model = new ScriptedModel([
    step("call-1"),
    say("One."),
    step("call-2", "needs_approval"),
    say("Two."),
  ]);
  const runtime = scriptedRuntime(model, async () => {
    await send(ctx, "Also keep notes");
    await fire(ctx, task.id);
  });
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect((await runTurn(ctx, runtime)).status).toBe("requires_action");
  await fire(ctx, task.id);
  await drain(ctx, runtime);
  const run = "Answer new messages";
  expect(await turnOrder(ctx)).toEqual([TASK, run, "Also keep notes", run]);
  // In the order they were given: the message came before the first run.
  expect((await turns(ctx)).map((row) => row.status)).toEqual([
    "superseded",
    "superseded",
    "completed",
    "completed",
  ]);
});

test("a message that waited for a run keeps its own file, also when the next run already waits", async () => {
  const ctx = await fixture();
  const task = await automation(ctx);
  const [file] = await shared.admin<Array<{ id: string }>>`
    insert into files (account_id, workspace_id, status, filename, safe_filename, content_type,
      size_bytes, bucket, object_key)
    values (${ctx.accountId}, ${ctx.workspaceId}, 'ready', 'prices.csv', 'prices.csv', 'text/csv',
      12, 'test', ${crypto.randomUUID()}) returning id`;
  const resources = [{ kind: "file" as const, fileId: file!.id }];
  const model = new ScriptedModel([step("call-1"), say("One."), say("Summarized."), say("Two.")]);
  const runtime = scriptedRuntime(model, async () => {
    await send(ctx, "Summarize the attached price list", "send", resources);
    await fire(ctx, task.id);
  });
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  await fire(ctx, task.id);
  await drain(ctx, runtime);
  const run = "Answer new messages";
  expect(await turnOrder(ctx)).toEqual([TASK, run, "Summarize the attached price list", run]);
  const [message] = await shared.admin<Array<{ status: string; resources: unknown }>>`
    select status, resources from session_turns
     where session_id = ${ctx.sessionId} and prompt = 'Summarize the attached price list'`;
  expect(message).toMatchObject({
    status: "completed",
    resources: [expect.objectContaining({ kind: "file", fileId: file!.id })],
  });
  expect(firstRead(model, "Summarize the attached price list")).toBe(2);
});

test("only a run that may interrupt the chat is told to finish what it cut into", async () => {
  for (const interrupts of [true, false]) {
    const ctx = await fixture();
    const task = await automation(ctx, { interrupts });
    const model = new ScriptedModel([say("Task done."), say("Messages answered.")]);
    const runtime = scriptedRuntime(model);
    await drain(ctx, runtime);
    await fire(ctx, task.id);
    await drain(ctx, runtime);
    const read = JSON.stringify(model.requests.at(-1)!.input);
    expect(read).toContain(PROMPT);
    expect(read.includes(SCHEDULED_OCCURRENCE_INTERRUPTS_GUIDANCE)).toBe(interrupts);
  }
});

/** What the workflow does when the claim that resumes the turn is refused, for good or for now. */
async function refuseResume(ctx: Ctx, runtime: OpenGeniRuntime, passes = false) {
  const work = await peekSessionWork(app.db, ctx.workspaceId, ctx.sessionId, true);
  if (work.kind !== "approval-pending") throw new Error(`expected the answer: ${work.kind}`);
  return await createActivityTestHarness({
    settings: settings(),
    db: app.db,
    bus,
    runtime,
  }).failSessionAttempt({
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId: ctx.sessionId,
    workflowId: `session-${ctx.sessionId}`,
    attemptId: crypto.randomUUID(),
    trigger: { kind: "approval", triggerEventId: work.triggerEventId },
    admissionFence: work.admissionFence!,
    admissionWakeRevision: work.admissionWakeRevision!,
    preClaimFailure: passes
      ? { disposition: "retryable", code: "db_lock_not_available" }
      : {
          disposition: "blocked",
          code: "db_permission_denied",
          sqlState: "42501",
          reason: "personal_resource_grant_required",
          retryPolicy: "explicit_recheck",
        },
  });
}

for (const steeredBy of ["run", "agent", "person"] as const)
  test(`an answered question whose turn may no longer resume makes way for a ${steeredBy}'s steer, and the answer stays`, async () => {
    for (const when of ["steer first", "refusal first", "refusal passes"] as const) {
      const ctx = await fixture();
      const task = await automation(ctx);
      const give = async () => {
        if (steeredBy === "run") await fire(ctx, task.id);
        else if (steeredBy === "agent") await messageFromAnotherAgent(ctx, "steer");
        else await send(ctx, "What is the status?", "steer");
      };
      const model = new ScriptedModel([
        { id: crypto.randomUUID(), output: [askColour()] },
        say("Done."),
      ]);
      const runtime = scriptedRuntime(model);
      expect((await runTurn(ctx, runtime)).status).toBe("requires_action");
      expect(await answer(ctx, "a question")).toBe("accepted");
      if (when !== "refusal first") await give();
      const passes = when === "refusal passes";
      const refused = await refuseResume(ctx, runtime, passes);
      const [waiting] = await turns(ctx);
      if (when === "refusal first") {
        expect(refused.action).toBe("blocked");
        expect(waiting!.status).toBe("requires_action");
        await give();
      } else {
        expect(refused.action).not.toBe("blocked");
        expect(waiting!.status).toBe(passes ? "requires_action" : "superseded");
      }
      expect((await getSession(app.db, ctx.workspaceId, ctx.sessionId))?.admissionBlock).toBeNull();
      await drain(ctx, runtime);
      expect((await turns(ctx)).map((row) => row.status)).toEqual(["superseded", "completed"]);
      expect(model.calls).toBe(2);
      const input = model.requests.at(-1)!.input as Array<Record<string, unknown>>;
      const results = input.filter((item) => item.type === "function_call_result");
      expect(results).toHaveLength(1);
      expect(JSON.stringify(results[0])).toContain("teal");
      expect(JSON.stringify(input)).not.toContain("outcome is unknown");
    }
  });

/** What the model read as the result of this call. */
function callResult(model: ScriptedModel, callId: string) {
  const input = model.requests.at(-1)!.input as Array<Record<string, unknown>>;
  const results = input.filter(
    (item) => item.type === "function_call_result" && item.callId === callId,
  );
  expect(results).toHaveLength(1);
  return JSON.stringify(results[0]);
}

test("a question left to the agent says so, whether its turn resumes or a steer replaces it", async () => {
  for (const resumes of [true, false]) {
    const ctx = await fixture();
    const question = askColour();
    const model = new ScriptedModel([
      { id: crypto.randomUUID(), output: [question] },
      say("Teal it is."),
    ]);
    const runtime = scriptedRuntime(model);
    expect((await runTurn(ctx, runtime)).status).toBe("requires_action");
    expect(await answer(ctx, "a question left to the agent")).toBe("accepted");
    if (!resumes) {
      expect((await refuseResume(ctx, runtime)).action).toBe("blocked");
      await send(ctx, "What is the status?", "steer");
    }
    await drain(ctx, runtime);
    expect(model.calls).toBe(2);
    const read = callResult(model, question.callId);
    expect(read).toContain("agentDecides");
    expect(read).toContain(HUMAN_INPUT_AGENT_DECIDES_NOTE);
  }
});

test("a question closed by Stop reads as unanswered, unless it was answered", async () => {
  for (const answered of [false, true]) {
    const ctx = await fixture();
    const model = new ScriptedModel([
      { id: crypto.randomUUID(), output: [askColour()] },
      say("Teal it is."),
    ]);
    const runtime = scriptedRuntime(model);
    expect((await runTurn(ctx, runtime)).status).toBe("requires_action");
    if (answered) expect(await answer(ctx, "a question")).toBe("accepted");
    await withWorkspaceSubjectSessionActivityRls(app.db, ctx.workspaceId, ctx.subjectId, (db) =>
      db.transaction((tx) =>
        stopSessionWorkstreamInTransaction(tx as unknown as Database, {
          accountId: ctx.accountId,
          workspaceId: ctx.workspaceId,
          sessionId: ctx.sessionId,
          actor: { type: "human", subjectId: ctx.subjectId },
          operationKey: crypto.randomUUID(),
        }),
      ),
    );
    await send(ctx, "What is the status?");
    await drain(ctx, runtime);
    const read = callResult(model, "call-question");
    if (answered) expect(read).not.toContain(UNANSWERED_QUESTION_TOOL_CALL_RESULT_TEXT);
    else expect(read).toContain(UNANSWERED_QUESTION_TOOL_CALL_RESULT_TEXT);
  }
});

test("an approved call whose turn could not resume reads as never run once a steer replaces it", async () => {
  const ctx = await fixture();
  const model = new ScriptedModel([
    {
      id: crypto.randomUUID(),
      output: [
        functionCall("needs_approval", {}, "call-approval"),
        functionCall("needs_approval", {}, "call-other"),
      ],
    },
    say("Done."),
  ]);
  const runtime = scriptedRuntime(model);
  expect((await runTurn(ctx, runtime)).status).toBe("requires_action");
  expect(await answer(ctx, "an approval")).toBe("accepted");
  expect((await refuseResume(ctx, runtime)).action).toBe("blocked");
  await send(ctx, "What is the status?", "steer");
  await drain(ctx, runtime);
  expect(JSON.stringify(model.requests.at(-1)!.input)).not.toContain("approved step done");
  expect(callResult(model, "call-approval")).toContain(APPROVED_NOT_STARTED_TOOL_CALL_RESULT_TEXT);
  expect(callResult(model, "call-other")).toContain(
    AWAITING_APPROVAL_NOT_STARTED_TOOL_CALL_RESULT_TEXT,
  );
  const outputs = await shared.admin<Array<{ call: string; outcome: string }>>`
    select payload ->> 'id' as call, payload #>> '{recovery,outcome}' as outcome
      from session_events where session_id = ${ctx.sessionId}
       and type = 'agent.toolCall.output' order by payload ->> 'id'`;
  expect(outputs.map((row) => ({ ...row }))).toEqual([
    { call: "call-approval", outcome: "not_started" },
    { call: "call-other", outcome: "not_started" },
  ]);
});

test("the check before a model request only reads until a run waits", async () => {
  const ctx = await fixture();
  const task = await automation(ctx);
  const model = new ScriptedModel([step("call-1"), say("Messages answered.")]);
  const seen: unknown[] = [];
  const runtime = scriptedRuntime(model, async () => {
    const turnId = (await turns(ctx)).at(-1)!.id;
    const look = async () =>
      await withWorkspaceSessionActivityRls(app.db, ctx.workspaceId, async (db) => {
        await db.execute("set transaction read only");
        return await waitingSteer(
          db as unknown as Database,
          ctx.workspaceId,
          ctx.sessionId,
          turnId,
        );
      });
    seen.push(await look());
    await fire(ctx, task.id);
    seen.push(await look());
  });
  await drain(ctx, runtime);
  expect(seen).toEqual([null, "interrupting_run"]);
});

/** Any change of the chat's tools after the dispatch makes the claim refuse the run. */
const changeChatTools = async (ctx: Ctx) =>
  await shared.admin`update sessions set tool_policy_version = tool_policy_version + 1
    where id = ${ctx.sessionId}`;

test("a run its claim would refuse never ends the turn for nothing", async () => {
  const ctx = await fixture();
  const task = await automation(ctx);
  const model = new ScriptedModel([step("call-1"), say("Task done.")]);
  const runtime = scriptedRuntime(model, async () => {
    await fire(ctx, task.id);
    await changeChatTools(ctx);
  });
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect(model.calls).toBe(2);
  expect(await handovers(ctx)).toEqual([]);
});

test("a run refused after the handover lets the queued messages run", async () => {
  const ctx = await fixture();
  const task = await automation(ctx);
  const model = new ScriptedModel([step("call-1"), say("Noted.")]);
  const runtime = scriptedRuntime(model, async () => {
    await send(ctx, "Also keep notes");
    await fire(ctx, task.id);
  });
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect(await handovers(ctx)).toHaveLength(1);
  await changeChatTools(ctx);
  // The session loop looks for work again after an unclaimed attempt.
  expect((await runTurn(ctx, runtime)).status).toBe("unclaimed");
  expect(await occurrenceStates(ctx)).toEqual(["failed"]);
  expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect((await historyShape(ctx)).slice(2)).toEqual(["result", "user:other", "assistant"]);
});

test("a person's Steer given after the run is read first", async () => {
  const ctx = await fixture();
  const task = await automation(ctx);
  const model = new ScriptedModel([step("call-1"), say("Answered you."), say("Answered them.")]);
  const runtime = scriptedRuntime(model, async () => {
    await fire(ctx, task.id);
    await send(ctx, "What is the status?", "steer");
  });
  for (let turn = 0; turn < 3; turn += 1) expect((await runTurn(ctx, runtime)).status).toBe("idle");
  expect(model.calls).toBe(3);
  expect((await historyShape(ctx)).slice(-4)).toEqual([
    "user:other",
    "assistant",
    "user:automation",
    "assistant",
  ]);
});

test("an event interrupts the chat once, and an event the chat caused itself waits", async () => {
  for (const own of [false, true]) {
    const ctx = await fixture();
    const task = await automation(ctx);
    const { source } = await createEventSource(app.db, {
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      createdBySubjectId: ctx.subjectId,
      kind: own ? "workspace" : "webhook",
      ...(own ? {} : { adapter: "standard" as const, secretEncrypted: "encrypted-secret" }),
      name: "Messages",
      ownerSubjectId: ctx.subjectId,
      visibility: own ? "private" : "workspace",
    } as Parameters<typeof createEventSource>[1]);
    await setScheduledTaskEvents(app.db, {
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      taskId: task.id,
      triggers: [
        { sourceId: source.id, eventTypes: ["message.*"], conditions: [], includeOwnEvents: true },
      ],
    });
    const body = new TextEncoder().encode("{}");
    const deliver = async (id: string, sessionId: string) =>
      await recordEventDelivery(app.db, {
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        sourceId: source.id,
        status: "accepted",
        reason: null,
        dedupeKey: id,
        body,
        bodyBytes: body.byteLength,
        bodySha256: createHash("sha256").update(body).digest("hex"),
        headers: {},
        events: [
          {
            externalId: id,
            streamKey: "",
            type: "message.received",
            occurredAt: new Date(),
            subject: id,
            summary: "A new message arrived",
            url: null,
            actor: { kind: "person", name: "Ada" },
            data: { sessionId, visibility: "workspace" },
            dataTruncated: false,
            gapBefore: false,
          },
        ],
        match: eventMatchesTrigger,
        settleMs: 0,
      });
    let deliveredAt = 0;
    const model = new ScriptedModel([
      step("call-1"),
      ...(own ? [say("Task done.")] : []),
      say("Messages answered."),
    ]);
    const runtime = scriptedRuntime(model, async () => {
      deliveredAt = performance.now();
      // Two events close together arrive in one run, whichever chat a
      // webhook happens to name.
      await deliver(crypto.randomUUID(), ctx.sessionId);
      await deliver(crypto.randomUUID(), ctx.sessionId);
      const { start } = await claimEventTriggerDispatch(app.db, ctx.workspaceId, task.id);
      expect(start).toHaveLength(1);
      await markEventOccurrenceStarted(app.db, ctx.workspaceId, start[0]!.id);
      const producerKey = eventOccurrenceProducerKey(start[0]!.id);
      await fire(ctx, task.id, { triggerType: "event", producerKey });
      expect((await claimEventTriggerDispatch(app.db, ctx.workspaceId, task.id)).start).toEqual([]);
    });
    expect((await runTurn(ctx, runtime)).status).toBe("idle");
    expect(model.calls).toBe(own ? 2 : 1);
    expect(await handovers(ctx)).toHaveLength(own ? 0 : 1);
    expect(await runs(ctx, task.id)).toEqual([
      expect.objectContaining({ steerOutcome: own ? "waits_own_event" : "interrupts" }),
    ]);
    expect((await runTurn(ctx, runtime)).status).toBe("idle");
    if (!own)
      console.info(
        `[automation-interrupt] two events in a tool step to the finished run: ${Math.round(performance.now() - deliveredAt)} ms`,
      );
    expect(await occurrenceStates(ctx)).toEqual(["delivered"]);
    expect(await handovers(ctx)).toHaveLength(own ? 0 : 1);
  }
});
