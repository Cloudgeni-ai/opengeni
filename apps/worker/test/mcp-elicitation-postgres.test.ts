import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  acceptSessionApprovalDecision,
  bootstrapWorkspace,
  createDb,
  createSession,
  getActiveSessionHistoryItemsPaged,
  getSession,
  getSessionAttemptActivityRef,
  initializeSessionStartAtomically,
  listInboxItems,
  listSessionEvents,
  SessionApprovalAnswerError,
  upsertConnectorActionPolicy,
} from "@opengeni/db";
import {
  createProductionAgentRuntime,
  prefixedMcpToolName,
  sessionMcpApprovalConnectionId,
  type OpenGeniRuntime,
} from "@opengeni/runtime";
import { createObservability } from "@opengeni/observability";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import {
  startFakeMcpElicitationServer,
  type FakeMcpElicitationServer,
} from "@opengeni/testing/mcp-elicitation-server";
import { ScriptedModel, assistantMessage, functionCall } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createActivityTestHarness } from "../src/activities";
import { openSuffixApprovedCallIds } from "../src/activities/open-suffix-resume";

// An MCP server asks the person mid-call (MCP elicitation, multi round trip:
// forms and confirmations) through the real worker turn path:
// real PostgreSQL in the production posture, the real SDK call flow over an
// offline ScriptedModel, and a real MCP server over HTTP. Every answer comes
// in a later attempt, as it would hours later in an unattended run.
setDefaultTimeout(120_000);
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
let fake: FakeMcpElicitationServer;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("mcp-elicitation-worker");
  if (!acquired) throw new Error("Native PostgreSQL required for MCP elicitation tests");
  shared = acquired;
  app = createDb(shared.appUrl, { searchPath: shared.schema });
  fake = startFakeMcpElicitationServer({ trustedChats: ["family"] });
}, 600_000);

afterAll(async () => {
  await fake?.stop();
  await app?.close();
  await shared?.release();
}, 60_000);

const SEND = prefixedMcpToolName("chat", "send_message");
const BOOK = prefixedMcpToolName("chat", "book_meeting");

async function startSession(message: string) {
  const subjectId = `user:mcp-elicitation:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "mcp-elicitation",
    accountExternalId: crypto.randomUUID(),
    accountName: "MCP elicitation",
    workspaceExternalSource: "mcp-elicitation",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "MCP elicitation",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const ctx = { accountId: grant.accountId, workspaceId: grant.workspaceId!, subjectId };
  const session = await createSession(app.db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    createdBy: { kind: "subject", subjectId },
    initialMessage: message,
    resources: [],
    tools: [{ kind: "mcp", id: "chat" }],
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
  return { ...ctx, sessionId: session.id };
}
type Ctx = Awaited<ReturnType<typeof startSession>>;

function scriptedRuntime(scripted: ScriptedModel): OpenGeniRuntime {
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
  };
}

/** What the workers of this file logged as a warning. */
const warnings: Array<{ message: string; fields: unknown }> = [];

function turnActivities(scripted: ScriptedModel) {
  const observability = createObservability(testSettings(), { component: "worker-turn" });
  observability.warn = (message, fields) => void warnings.push({ message, fields });
  return createActivityTestHarness({
    observability,
    settings: testSettings({
      databaseUrl: shared.appUrl,
      openaiModel: "scripted-model",
      sandboxBackend: "none",
      webSearchEnabled: false,
      mcpServers: [{ id: "chat", name: "Chat", url: fake.url, cacheToolsList: false }],
    }),
    db: app.db,
    bus: new MemoryEventBus(),
    runtime: scriptedRuntime(scripted),
  });
}

/** Each turn attempt gets a fresh harness, as a later worker would. */
async function runTurn(
  ctx: Ctx,
  scripted: ScriptedModel,
  triggerEventId?: string,
  attemptId: string = crypto.randomUUID(),
) {
  return await turnActivities(scripted).runAgentTurn({
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId: ctx.sessionId,
    workflowId: `session-${ctx.sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    trigger: triggerEventId ? { kind: "approval", triggerEventId } : { kind: "next" },
  });
}

async function events(ctx: Ctx) {
  return await listSessionEvents(app.db, ctx.workspaceId, ctx.sessionId, { after: 0, limit: 500 });
}

type Approval = {
  id: string;
  elicitation?: {
    server: string;
    round: number;
    requests: Array<{ id: string; message: string }>;
  };
};

async function latestApprovals(ctx: Ctx): Promise<Approval[]> {
  const requested = (await events(ctx)).filter((event) => event.type === "session.requiresAction");
  return (requested.at(-1)?.payload as { approvals?: Approval[] } | undefined)?.approvals ?? [];
}

async function decide(
  ctx: Ctx,
  payload: {
    approvalId: string;
    decision: "approve" | "reject";
    content?: unknown;
    elicitationRound?: number;
    message?: string;
  },
) {
  const decision = await acceptSessionApprovalDecision(app.db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId: ctx.sessionId,
    subjectId: ctx.subjectId,
    payload,
    clientEventId: crypto.randomUUID(),
  });
  if (decision.action !== "accepted") throw new Error(`decision ${decision.action}`);
  return decision.event;
}

async function toolOutputs(ctx: Ctx, callId: string): Promise<unknown[]> {
  return (await events(ctx))
    .filter(
      (event) =>
        event.type === "agent.toolCall.output" && (event.payload as { id?: string }).id === callId,
    )
    .map((event) => (event.payload as { output: unknown }).output);
}

/** An explicit rule for the chat server's tool, frozen into the next attempt's policy. */
async function setPolicy(ctx: Ctx, toolName: string, policy: "allow" | "ask") {
  await upsertConnectorActionPolicy(app.db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    subjectId: ctx.subjectId,
    connectionId: sessionMcpApprovalConnectionId("chat", fake.url),
    serverId: "chat",
    toolName,
    actionName: toolName,
    policy,
  });
}

/** The call's execute-once ledger record and its audit trail. */
async function ledger(ctx: Ctx, callId: string) {
  const [row] = await shared.admin<
    Array<{ id: string; status: string; decision: string | null; input_round: number }>
  >`
    select id, status, decision, input_round from connector_action_requests
    where session_id = ${ctx.sessionId} and approval_id = ${callId}`;
  if (!row) return { row: undefined, audit: [] as string[], metadata: "" };
  const audit = await shared.admin<Array<{ action: string; metadata: string }>>`
    select action, metadata::text as metadata from audit_events
    where target_id = ${row.id} order by occurred_at, id`;
  return {
    row: { status: row.status, decision: row.decision, inputRound: row.input_round },
    audit: audit.map((entry) => entry.action),
    metadata: audit.map((entry) => entry.metadata).join("\n"),
  };
}

/** What the inbox shows for a paused call. */
async function surfaces(ctx: Ctx, callId: string) {
  const inbox = await listInboxItems(app.db, {
    accountId: ctx.accountId,
    subjectId: ctx.subjectId,
  });
  const item = inbox.find(
    (entry) => entry.sessionId === ctx.sessionId && entry.sourceKey === callId,
  );
  return { item };
}

/** Model history keeps every call paired with exactly one result. */
async function expectPairedHistory(ctx: Ctx) {
  const history = await getActiveSessionHistoryItemsPaged(app.db, ctx.workspaceId, ctx.sessionId);
  const items = history.map((row) => row.item as { type?: string; callId?: string });
  const calls = items.filter((item) => item.type === "function_call").map((item) => item.callId);
  const results = items
    .filter((item) => item.type === "function_call_result")
    .map((item) => item.callId);
  expect(results.sort()).toEqual(calls.sort());
  return JSON.stringify(items);
}

/**
 * An attempt whose first write matching `write` loses its database connection,
 * and what the session workflow does before it starts the next attempt.
 */
async function runTurnLosingConnection(
  ctx: Ctx,
  scripted: ScriptedModel,
  triggerEventId: string,
  write: string,
) {
  const name = `lose_write_${ctx.sessionId.replaceAll("-", "")}`;
  const [event, target] = write.split(/ on /u, 2);
  const table = target!.split(" ", 1)[0];
  await shared.admin.unsafe(`
    create sequence ${name};
    grant usage on sequence ${name} to public;
    create function ${name}() returns trigger language plpgsql as $$
    begin
      if nextval('${name}') = 1 then
        perform pg_terminate_backend(pg_backend_pid());
        perform pg_sleep(1);
      end if;
      return new;
    end $$;
    create trigger ${name} before ${event} on ${target} execute function ${name}();`);
  const attemptId = crypto.randomUUID();
  try {
    const lost = await runTurn(ctx, scripted, triggerEventId, attemptId).then(
      () => undefined,
      (error: unknown) => error as { details?: unknown[] },
    );
    expect(lost?.details?.[0]).toMatchObject({ code: "db_failure" });
    const activities = turnActivities(scripted);
    const identity = {
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      attemptId,
    };
    expect(
      await activities.failSessionAttempt({
        ...identity,
        workflowId: `session-${ctx.sessionId}`,
        postClaimDatabaseRecovery: lost!.details![0] as never,
        trigger: { kind: "approval", triggerEventId },
      }),
    ).toMatchObject({ action: "recovering" });
    const workflowId = `session-${ctx.sessionId}`;
    const ref = await getSessionAttemptActivityRef(app.db, {
      ...identity,
      temporalWorkflowId: workflowId,
    });
    await activities.persistSessionAttemptQuiescence({
      ...identity,
      workflowId,
      workflowRunId: ref!.workflowRunId,
      activityId: ref!.activityId,
    });
  } finally {
    await shared.admin.unsafe(`
      drop trigger ${name} on ${table};
      drop function ${name}();
      drop sequence ${name};`);
  }
}

/** The state of an attempt that stopped right after it recorded the call's start. */
async function recordStartOnly(ctx: Ctx, callId: string) {
  const marked = await shared.admin`
    update session_pending_tool_calls set resume_started_at = now()
    where session_id = ${ctx.sessionId} and call_id = ${callId} and resume_started_at is null
    returning id`;
  expect(marked).toHaveLength(1);
}

test("a send to a trusted chat goes straight through without a pause", async () => {
  const ctx = await startSession("Tell the family hi");
  const callId = `call-${ctx.sessionId}`;
  const sentBefore = fake.sent.length;
  const scripted = new ScriptedModel([
    { output: [functionCall(SEND, { chat: "family", text: "hi" }, callId)] },
    { output: [assistantMessage("Sent.")] },
  ]);
  expect((await runTurn(ctx, scripted)).status).toBe("idle");
  expect(fake.sent.slice(sentBefore)).toEqual([{ chat: "family", text: "hi" }]);
  expect((await events(ctx)).some((event) => event.type === "session.requiresAction")).toBe(false);
  // The model declared it can be asked, but the server did not need to.
  expect(fake.calls.findLast((call) => call.arguments.chat === "family")).toMatchObject({
    declaredElicitation: true,
  });
});

test("a question pauses the call and a later answer sends it exactly once", async () => {
  const ctx = await startSession("Tell the team hi");
  const callId = `call-${ctx.sessionId}`;
  const text = `hi ${ctx.sessionId}`;
  const scripted = new ScriptedModel([
    { output: [functionCall(SEND, { chat: "team", text }, callId)] },
    { output: [assistantMessage("Sent.")] },
  ]);
  expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
  expect(fake.sent.filter((message) => message.text === text)).toEqual([]);
  const [approval] = await latestApprovals(ctx);
  expect(approval).toMatchObject({
    id: callId,
    elicitation: {
      server: "Chat",
      round: 1,
      requests: [{ id: "confirm", message: `Send “${text}” to team?` }],
    },
  });
  expect(JSON.stringify(approval)).not.toContain("requestState");
  expect(await getSession(app.db, ctx.workspaceId, ctx.sessionId)).toMatchObject({
    status: "requires_action",
  });
  // The inbox shows the server's question, not the tool name.
  const waiting = await surfaces(ctx, callId);
  expect(waiting.item).toMatchObject({
    kind: "approval",
    title: `Send “${text}” to team?`,
    serverQuestion: { server: "Chat", kind: "confirm", round: 1 },
  });

  // Approving must name the question it answers, so an approval from a
  // surface that never showed the question cannot answer it.
  await expect(decide(ctx, { approvalId: callId, decision: "approve" })).rejects.toThrow(
    new SessionApprovalAnswerError(
      "Chat asked a question about this call; answer it with elicitationRound 1",
    ),
  );
  // A confirmation has no fields: approving its round answers it.
  const decision = await decide(ctx, {
    approvalId: callId,
    decision: "approve",
    elicitationRound: 1,
  });
  expect(decision.payload).toMatchObject({ content: { confirm: {} }, elicitationRound: 1 });
  // Answered: no open question and no open item.
  expect(await surfaces(ctx, callId)).toEqual({ item: undefined });
  expect((await runTurn(ctx, scripted, decision.id)).status).toBe("idle");
  expect(fake.sent.filter((message) => message.text === text)).toEqual([{ chat: "team", text }]);
  const retry = fake.calls.findLast((call) => call.arguments.text === text);
  expect(retry?.inputResponses).toEqual({ confirm: { action: "accept", content: {} } });
  expect(await toolOutputs(ctx, callId)).toHaveLength(1);
  const history = await expectPairedHistory(ctx);
  expect(history).toContain("Sent to team.");
  // The model saw the call's final result and never the question.
  expect(scripted.calls).toBe(2);
  expect(JSON.stringify(scripted.requests[1]?.input)).toContain("Sent to team.");
  expect(JSON.stringify(scripted.requests[1]?.input)).not.toContain("Send “");
});

test("a form is checked, then a second question in the same call is asked and answered", async () => {
  const ctx = await startSession("Book the planning meeting");
  const callId = `call-${ctx.sessionId}`;
  const topic = `Plan ${ctx.sessionId}`;
  const scripted = new ScriptedModel([
    { output: [functionCall(BOOK, { topic }, callId)] },
    { output: [assistantMessage("Booked.")] },
  ]);
  expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
  expect((await latestApprovals(ctx))[0]?.elicitation?.requests[0]).toMatchObject({
    id: "details",
    message: `Who should come to “${topic}”, and when?`,
  });
  const form = await surfaces(ctx, callId);
  expect(form.item).toMatchObject({
    title: `Who should come to “${topic}”, and when?`,
    serverQuestion: { server: "Chat", kind: "form", round: 1 },
  });

  // A required field without a default must be answered; nothing is recorded.
  await expect(
    decide(ctx, { approvalId: callId, decision: "approve", elicitationRound: 1 }),
  ).rejects.toThrow(new SessionApprovalAnswerError("People is required"));
  await expect(
    decide(ctx, {
      approvalId: callId,
      decision: "approve",
      elicitationRound: 1,
      content: { details: { attendees: 30 } },
    }),
  ).rejects.toThrow("People must be at most 20");
  const first = await decide(ctx, {
    approvalId: callId,
    decision: "approve",
    elicitationRound: 1,
    content: { details: { attendees: 3 } },
  });
  // The recorded answer includes the form's defaults.
  expect(first.payload).toMatchObject({ content: { details: { room: "small", attendees: 3 } } });
  expect((await runTurn(ctx, scripted, first.id)).status).toBe("requires_action");
  expect(fake.booked.filter((booking) => booking.topic === topic)).toEqual([]);
  const [again] = await latestApprovals(ctx);
  expect(again).toMatchObject({
    id: callId,
    elicitation: { round: 2, requests: [{ id: "confirm", message: "Book small room for 3?" }] },
  });
  // The new question reopens the inbox item with it.
  const asked = await surfaces(ctx, callId);
  expect(asked.item).toMatchObject({
    title: "Book small room for 3?",
    serverQuestion: { server: "Chat", kind: "confirm", round: 2 },
  });
  // The model was not asked anything in between.
  expect(scripted.calls).toBe(1);

  // An approval sent for the first question (a stale card, a retried
  // request) cannot answer the new one.
  await expect(
    decide(ctx, { approvalId: callId, decision: "approve", elicitationRound: 1 }),
  ).rejects.toThrow(
    new SessionApprovalAnswerError(
      "Chat has asked a newer question about this call; answer that one",
    ),
  );
  // The answered call is recorded at the round it answered, then waits again.
  expect((await ledger(ctx, callId)).row).toEqual({
    status: "pending",
    decision: null,
    inputRound: 2,
  });
  const second = await decide(ctx, {
    approvalId: callId,
    decision: "approve",
    elicitationRound: 2,
  });
  expect((await runTurn(ctx, scripted, second.id)).status).toBe("idle");
  expect(fake.booked.filter((booking) => booking.topic === topic)).toEqual([
    { topic, room: "small", attendees: 3 },
  ]);
  const calls = fake.callsTo("book_meeting").filter((call) => call.arguments.topic === topic);
  expect(calls.map((call) => Object.keys(call.inputResponses ?? {}))).toEqual([
    [],
    ["details"],
    ["confirm"],
  ]);
  expect(await toolOutputs(ctx, callId)).toHaveLength(1);
  expect(await expectPairedHistory(ctx)).toContain(`Booked “${topic}”.`);
  expect(scripted.calls).toBe(2);
});

test("declining tells the server, which finishes the call without sending", async () => {
  const ctx = await startSession("Tell the team bye");
  const callId = `call-${ctx.sessionId}`;
  const text = `bye ${ctx.sessionId}`;
  const scripted = new ScriptedModel([
    { output: [functionCall(SEND, { chat: "team", text }, callId)] },
    { output: [assistantMessage("Not sent.")] },
  ]);
  expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
  // A decline carries no answer, even if one is sent.
  const decision = await decide(ctx, {
    approvalId: callId,
    decision: "reject",
    content: { confirm: {} },
  });
  expect(decision.payload).not.toHaveProperty("content");
  expect((await runTurn(ctx, scripted, decision.id)).status).toBe("idle");
  expect(fake.sent.filter((message) => message.text === text)).toEqual([]);
  // The retry carries the decline, so the server can clean up and answer.
  const calls = fake.calls.filter((call) => call.arguments.text === text);
  expect(calls.map((call) => call.inputResponses)).toEqual([
    undefined,
    { confirm: { action: "decline" } },
  ]);
  // The model sees the server's own result, then that the person declined.
  const outputs = await toolOutputs(ctx, callId);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toEqual(expect.stringContaining("Not sent."));
  expect(outputs[0]).toEqual(expect.stringMatching(/\n\nThe person declined Chat's question\.$/u));
  expect(await expectPairedHistory(ctx)).toContain("The person declined Chat's question.");
  // The delivered decline is recorded, so no later attempt repeats it.
  const { row, metadata } = await ledger(ctx, callId);
  expect(row).toEqual({ status: "completed", decision: null, inputRound: 1 });
  expect(metadata).toContain("decline_delivery");
});

test("an answered call is not sent again when its result is lost before it is saved", async () => {
  const ctx = await startSession("Tell the team once");
  const callId = `call-${ctx.sessionId}`;
  const text = `once ${ctx.sessionId}`;
  const scripted = new ScriptedModel([
    { output: [functionCall(SEND, { chat: "team", text }, callId)] },
    { output: [assistantMessage("Done.")] },
  ]);
  expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
  // A default Allow keeps no record until its server's question is answered.
  expect((await ledger(ctx, callId)).row).toBeUndefined();
  const decision = await decide(ctx, {
    approvalId: callId,
    decision: "approve",
    elicitationRound: 1,
  });
  await runTurnLosingConnection(
    ctx,
    scripted,
    decision.id,
    `update on session_pending_tool_calls for each row when (
      new.session_id = '${ctx.sessionId}'
      and old.result_item is null and new.result_item is not null
    )`,
  );
  expect(fake.sent.filter((message) => message.text === text)).toHaveLength(1);
  expect((await runTurn(ctx, scripted)).status).toBe("idle");
  expect(fake.sent.filter((message) => message.text === text)).toEqual([{ chat: "team", text }]);
  expect(await toolOutputs(ctx, callId)).toHaveLength(1);
  await expectPairedHistory(ctx);
  expect((await ledger(ctx, callId)).row).toMatchObject({ inputRound: 1 });
});

test("the answer to one question never answers the server's next question", async () => {
  const ctx = await startSession("Book the retro");
  const callId = `call-${ctx.sessionId}`;
  const topic = `Retro ${ctx.sessionId}`;
  const scripted = new ScriptedModel([
    { output: [functionCall(BOOK, { topic }, callId)] },
    { output: [assistantMessage("Booked.")] },
  ]);
  expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
  const first = await decide(ctx, {
    approvalId: callId,
    decision: "approve",
    elicitationRound: 1,
    content: { details: { attendees: 3 } },
  });
  const approvedCalls = async () =>
    await openSuffixApprovedCallIds({ db: app.db, ...ctx, turnId: first.turnId!, trigger: first });
  expect(await approvedCalls()).toEqual([callId]);
  // The worker is lost after it stored the second question, before the pause.
  await runTurnLosingConnection(
    ctx,
    scripted,
    first.id,
    `insert on agent_run_states for each row when (new.session_id = '${ctx.sessionId}')`,
  );
  const calls = () => fake.callsTo("book_meeting").filter((call) => call.arguments.topic === topic);
  expect(calls()).toHaveLength(2);
  expect(await approvedCalls()).toEqual([]);

  // The next attempt asks the second question and answers nothing itself.
  expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
  expect((await latestApprovals(ctx))[0]).toMatchObject({
    id: callId,
    elicitation: { round: 2, requests: [{ message: "Book small room for 3?" }] },
  });
  expect(calls()).toHaveLength(2);
  const second = await decide(ctx, {
    approvalId: callId,
    decision: "approve",
    elicitationRound: 2,
  });
  expect((await runTurn(ctx, scripted, second.id)).status).toBe("idle");
  expect(calls().map((call) => Object.keys(call.inputResponses ?? {}))).toEqual([
    [],
    ["details"],
    ["confirm"],
  ]);
  expect(fake.booked.filter((booking) => booking.topic === topic)).toEqual([
    { topic, room: "small", attendees: 3 },
  ]);
  expect(await expectPairedHistory(ctx)).toContain(`Booked “${topic}”.`);
});

test("an approved action whose worker stopped before it was sent is sent once", async () => {
  const ctx = await startSession("Tell the family we ship");
  await setPolicy(ctx, "send_message", "ask");
  const callId = `call-${ctx.sessionId}`;
  const text = `family ${ctx.sessionId}`;
  const scripted = new ScriptedModel([
    { output: [functionCall(SEND, { chat: "family", text }, callId)] },
    { output: [assistantMessage("Sent.")] },
  ]);
  expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
  const approved = await decide(ctx, { approvalId: callId, decision: "approve" });
  await recordStartOnly(ctx, callId);
  expect((await runTurn(ctx, scripted, approved.id)).status).toBe("idle");
  expect(fake.sent.filter((message) => message.text === text)).toEqual([{ chat: "family", text }]);
  expect(await expectPairedHistory(ctx)).toContain("Sent to family.");
  expect((await ledger(ctx, callId)).row).toMatchObject({ status: "completed" });
});

test("a decline whose worker stopped before the server was told is delivered once", async () => {
  const ctx = await startSession("Tell the team we wait");
  await setPolicy(ctx, "send_message", "allow");
  const callId = `call-${ctx.sessionId}`;
  const text = `wait ${ctx.sessionId}`;
  const scripted = new ScriptedModel([
    { output: [functionCall(SEND, { chat: "team", text }, callId)] },
    { output: [assistantMessage("Not sent.")] },
  ]);
  expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
  const declined = await decide(ctx, { approvalId: callId, decision: "reject" });
  await recordStartOnly(ctx, callId);
  expect((await runTurn(ctx, scripted, declined.id)).status).toBe("idle");
  expect(
    fake.calls.filter((call) => call.arguments.text === text).map((call) => call.inputResponses),
  ).toEqual([undefined, { confirm: { action: "decline" } }]);
  expect(await expectPairedHistory(ctx)).toContain("The person declined Chat's question.");
  expect((await ledger(ctx, callId)).row).toMatchObject({ status: "completed" });
});

test("declining with a message tells the model the person's words", async () => {
  const ctx = await startSession("Tell the team later");
  const callId = `call-${ctx.sessionId}`;
  const text = `later ${ctx.sessionId}`;
  const scripted = new ScriptedModel([
    { output: [functionCall(SEND, { chat: "team", text }, callId)] },
    { output: [assistantMessage("Okay.")] },
  ]);
  expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
  const decision = await decide(ctx, {
    approvalId: callId,
    decision: "reject",
    message: "Not to the team, send it to me.",
  });
  expect((await runTurn(ctx, scripted, decision.id)).status).toBe("idle");
  expect(fake.sent.filter((message) => message.text === text)).toEqual([]);
  expect(await expectPairedHistory(ctx)).toContain(
    "The person declined Chat's question and said: Not to the team, send it to me.",
  );
});

test("a tool set to Ask is approved, then its server's question is answered, and it runs once", async () => {
  const ctx = await startSession("Tell the team we ship today");
  await setPolicy(ctx, "send_message", "ask");
  const callId = `call-${ctx.sessionId}`;
  const text = `ship ${ctx.sessionId}`;
  const scripted = new ScriptedModel([
    { output: [functionCall(SEND, { chat: "team", text }, callId)] },
    { output: [assistantMessage("Sent.")] },
  ]);
  // Opengeni's own approval comes first: the server is not called yet.
  expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
  expect((await latestApprovals(ctx))[0]).not.toHaveProperty("elicitation");
  expect(fake.calls.filter((call) => call.arguments.text === text)).toEqual([]);
  const allowed = await decide(ctx, { approvalId: callId, decision: "approve" });

  // Then the server asks its own question, as a new round of the same record.
  expect((await runTurn(ctx, scripted, allowed.id)).status).toBe("requires_action");
  expect((await latestApprovals(ctx))[0]?.elicitation?.requests[0]?.message).toBe(
    `Send “${text}” to team?`,
  );
  expect((await ledger(ctx, callId)).row).toEqual({
    status: "pending",
    decision: null,
    inputRound: 1,
  });
  const answered = await decide(ctx, {
    approvalId: callId,
    decision: "approve",
    elicitationRound: 1,
  });
  expect((await runTurn(ctx, scripted, answered.id)).status).toBe("idle");

  expect(fake.sent.filter((message) => message.text === text)).toEqual([{ chat: "team", text }]);
  expect(await toolOutputs(ctx, callId)).toHaveLength(1);
  expect(await expectPairedHistory(ctx)).toContain("Sent to team.");
  const { row, audit } = await ledger(ctx, callId);
  expect(row).toEqual({ status: "completed", decision: "approve", inputRound: 1 });
  expect(audit).toEqual([
    "connector.action.approval_requested",
    "connector.action.approval_decided",
    "connector.action.execution_started",
    "connector.action.approval_requested",
    "connector.action.approval_decided",
    "connector.action.execution_started",
    "connector.action.execution_completed",
  ]);
});

test("a managed tool's declined question is delivered to the server exactly once", async () => {
  const ctx = await startSession("Tell the team we slip");
  await setPolicy(ctx, "send_message", "allow");
  const callId = `call-${ctx.sessionId}`;
  const text = `slip ${ctx.sessionId}`;
  const scripted = new ScriptedModel([
    { output: [functionCall(SEND, { chat: "team", text }, callId)] },
    { output: [assistantMessage("Not sent.")] },
  ]);
  expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
  expect((await ledger(ctx, callId)).row).toEqual({
    status: "pending",
    decision: null,
    inputRound: 1,
  });
  const declined = await decide(ctx, { approvalId: callId, decision: "reject" });
  expect((await runTurn(ctx, scripted, declined.id)).status).toBe("idle");
  const calls = fake.calls.filter((call) => call.arguments.text === text);
  expect(calls.map((call) => call.inputResponses)).toEqual([
    undefined,
    { confirm: { action: "decline" } },
  ]);
  expect(fake.sent.filter((message) => message.text === text)).toEqual([]);
  const { row, audit, metadata } = await ledger(ctx, callId);
  // The call completed after the server was told no; the decision stays a rejection.
  expect(row).toEqual({ status: "completed", decision: "reject", inputRound: 1 });
  expect(audit.filter((action) => action === "connector.action.execution_started")).toHaveLength(2);
  expect(metadata).toContain("decline_delivery");
});

test("an answer to a question the server did not ask is refused", async () => {
  const ctx = await startSession("Tell the team something");
  const callId = `call-${ctx.sessionId}`;
  const text = `x ${ctx.sessionId}`;
  const scripted = new ScriptedModel([
    { output: [functionCall(SEND, { chat: "team", text }, callId)] },
    { output: [assistantMessage("Done.")] },
  ]);
  expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
  await expect(
    decide(ctx, {
      approvalId: callId,
      decision: "approve",
      elicitationRound: 1,
      content: { other: {} },
    }),
  ).rejects.toThrow("There is no question other to answer");
});

test("a state-only answer is retried at once, and the question after it pauses", async () => {
  const ctx = await startSession("Warm up");
  const callId = `call-${ctx.sessionId}`;
  const scripted = new ScriptedModel([
    { output: [functionCall(prefixedMcpToolName("chat", "warm_up"), {}, callId)] },
    { output: [assistantMessage("Warm.")] },
  ]);
  expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
  const [approval] = await latestApprovals(ctx);
  expect(approval?.elicitation?.requests).toEqual([
    expect.objectContaining({ id: "go", message: "Go?" }),
  ]);
  const decision = await decide(ctx, {
    approvalId: callId,
    decision: "approve",
    elicitationRound: 1,
  });
  expect((await runTurn(ctx, scripted, decision.id)).status).toBe("idle");
  expect(await expectPairedHistory(ctx)).toContain("Warmed up.");
});

/**
 * Makes saving how this call ended fail, `times` times: by losing the
 * connection inside the transaction, or by an error a repeat cannot help.
 */
async function failSavingOutcome(callId: string, kind: "connection lost" | "refused", times = 1) {
  const name = `outcome_not_saved_${crypto.randomUUID().replaceAll("-", "")}`;
  await shared.admin.unsafe(`
    create sequence ${name} owned by none;
    grant usage on sequence ${name} to public;
    create function ${name}() returns trigger language plpgsql as $$
    begin
      -- A sequence keeps counting when the transaction is lost.
      if nextval(tg_argv[0]::regclass) <= ${times} then
        ${
          kind === "connection lost"
            ? "perform pg_terminate_backend(pg_backend_pid()); perform pg_sleep(1);"
            : "raise exception 'the ledger refused this at db.internal';"
        }
      end if;
      return new;
    end $$;
    grant execute on function ${name}() to public;
    create trigger ${name} before update on connector_action_requests for each row
      when (old.approval_id = '${callId}' and old.status = 'executing')
      execute function ${name}('${name}');`);
  return {
    failures: async () => {
      const [row] = await shared.admin.unsafe(
        `select case when is_called then last_value else 0 end::int as attempts from ${name}`,
      );
      return row?.attempts as number;
    },
    remove: () =>
      shared.admin.unsafe(`
        drop trigger ${name} on connector_action_requests;
        drop function ${name}();
        drop sequence ${name};`),
  };
}

async function sendOnce(chat: "family" | "team", failing: Parameters<typeof failSavingOutcome>[1]) {
  const ctx = await startSession(`Tell the ${chat} hi`);
  await setPolicy(ctx, "send_message", "allow");
  const callId = `call-${ctx.sessionId}`;
  const text = `unsaved ${ctx.sessionId}`;
  const scripted = new ScriptedModel([
    { output: [functionCall(SEND, { chat, text }, callId)] },
    { output: [assistantMessage("Done.")] },
  ]);
  const saving = await failSavingOutcome(callId, failing);
  warnings.length = 0;
  try {
    expect((await runTurn(ctx, scripted)).status).toBe("idle");
    return {
      ctx,
      callId,
      attempts: await saving.failures(),
      sent: fake.sent.filter((message) => message.text === text),
      read: JSON.stringify(scripted.requests[1]?.input),
      row: (await ledger(ctx, callId)).row,
    };
  } finally {
    await saving.remove();
  }
}

test("an outcome whose connection was lost while it was saved is saved again", async () => {
  const { attempts, sent, read, row } = await sendOnce("family", "connection lost");
  expect(attempts).toBe(2);
  expect(sent).toHaveLength(1);
  expect(read).toContain("Sent to family.");
  expect(row).toEqual({ status: "completed", decision: null, inputRound: 0 });
});

test("the agent reads what the server answered when the outcome cannot be saved", async () => {
  const { attempts, sent, read, row } = await sendOnce("family", "refused");
  expect(attempts).toBe(1);
  expect(sent).toHaveLength(1);
  expect(read).toContain("Sent to family.");
  expect(read).not.toContain("try again");
  expect(read).not.toContain("db.internal");
  expect(row?.status).toBe("executing");
  // The operator learns of it, without the error's own text.
  const unsaved = warnings.filter(
    ({ message }) => message === "Connector action outcome was not saved",
  );
  expect(unsaved).toEqual([
    {
      message: "Connector action outcome was not saved",
      fields: {
        requestId: expect.any(String),
        outcome: "completed",
        errorClass: "WorkerOperationError",
        errorCode: "worker_operation_failed",
        origin: "worker",
      },
    },
  ]);
});

test("a question that cannot be saved is not asked, and the agent reads that the outcome is uncertain", async () => {
  const { ctx, callId, sent, read, row } = await sendOnce("team", "refused");
  expect(sent).toEqual([]);
  expect(await latestApprovals(ctx)).toEqual([]);
  expect(await toolOutputs(ctx, callId)).toHaveLength(1);
  expect(read).toContain("The tool outcome is uncertain. Do not retry automatically");
  expect(read).toContain("so they were not asked");
  expect(read).not.toContain("try again");
  expect(read).not.toContain("db.internal");
  expect(row?.status).toBe("executing");
});
