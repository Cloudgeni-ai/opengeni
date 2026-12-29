import { afterAll, beforeAll, expect, test } from "bun:test";
import { SessionSystemUpdatePayload, VIDEO_GENERATION_SCHEMA_VERSION } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  createSessionGoal,
  getActiveSessionHistoryItems,
  materializeGoalContinuation,
  settleConnectedMachineSessionBackgroundCommand,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "../src";
import {
  LOSSLESS_CONTENT_CODEC_VERSION,
  toPostgresLosslessJson,
  toPostgresLosslessText,
} from "../src/lossless-json";
import { appendSessionCommandOutput } from "../src/session-command-output";
import { internalUpdateEventMember } from "../src/sessions/system-update-batches";

/**
 * Text PostgreSQL cannot hold as it is, such as a NUL, is stored in a longer
 * form. Everything a claim does has to read the text, never that form.
 */
let shared: SharedTestDatabase;
let client: DbClient;
let accountId: string;
let workspaceId: string;
let subjectId: string;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("claim-encoded-update");
  if (!acquired) throw new Error("Encoded update claim tests require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 6 });
  const suffix = crypto.randomUUID();
  subjectId = `user:${suffix}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Encoded updates",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Encoded updates",
    subjectId,
  });
  ({ accountId, workspaceId } = access.workspaceGrants[0]!);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

/** A chat whose last turn has ended, by default in a wait that is still held. */
async function idleChat({ waits = true } = {}) {
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "",
    createdBy: { kind: "subject", subjectId },
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const turnId = crypto.randomUUID();
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into session_turns
      (id, account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
       status, source, position, prompt, model, reasoning_effort, latency_mode,
       sandbox_backend, resources, tools, metadata, started_at, finished_at)
      values (${turnId}, ${accountId}, ${workspaceId}, ${session.id}, ${crypto.randomUUID()},
        ${`session-${session.id}`}, 'completed', 'user', 1, 'turn', 'test-model', 'medium',
        'standard', 'none', '[]', '[]', '{}', now() - interval '2 seconds',
        now() - interval '1 second')`;
    await tx`update sessions set status='idle', active_turn_id=null,
      temporal_workflow_id=${`session-${session.id}`} where id=${session.id}`;
    if (waits)
      await tx`update sessions set input_wait_turn_id=${turnId},
        input_wait_until=now()+interval '1 hour', input_wait_reason='the command',
        input_wait_set_at=now() where id=${session.id}`;
  });
  return { accountId, workspaceId, sessionId: session.id };
}
type Chat = Awaited<ReturnType<typeof idleChat>>;

/** `launch` is the turn that started the command. */
async function settledCommand(chat: Chat, output: string, launch: Record<string, unknown> = {}) {
  const commandId = crypto.randomUUID();
  const enrollmentId = crypto.randomUUID();
  await shared.admin`insert into session_background_commands ${shared.admin({
    id: commandId,
    account_id: chat.accountId,
    workspace_id: chat.workspaceId,
    session_id: chat.sessionId,
    provider: "connected_machine",
    state: "running",
    control_workspace_id: chat.workspaceId,
    enrollment_id: enrollmentId,
    connection_instance_id: "launch",
    op_id: commandId,
    ...launch,
  })}`;
  await appendSessionCommandOutput(client.db, {
    ...chat,
    commandId,
    chunkId: crypto.randomUUID(),
    stream: "stdout",
    chunk: output,
  });
  await settleConnectedMachineSessionBackgroundCommand(client.db, {
    ...chat,
    commandId,
    controlWorkspaceId: chat.workspaceId,
    enrollmentId,
    connectionInstanceId: "launch",
    opId: commandId,
    outcome: "exited",
    exitCode: 0,
    reason: "test_exit",
  });
}

const claimWith = (chat: Chat, attemptId: string) =>
  claimSessionWorkForAttempt(client.db, chat.workspaceId, {
    sessionId: chat.sessionId,
    workflowId: `session-${chat.sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
const claim = async (chat: Chat) => (await claimWith(chat, crypto.randomUUID())).action;

/** Runs a person's message to its end, and answers with the turn it ran in. */
async function finishedTurn(chat: Chat) {
  await send(chat, "Start both commands");
  const attemptId = crypto.randomUUID();
  const claimed = await claimWith(chat, attemptId);
  if (claimed.action !== "claimed") throw new Error("The message was not claimed");
  const { turn } = claimed;
  expect(
    await applySessionTurnSettlement(client.db, workspaceId, {
      sessionId: chat.sessionId,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { output: "Started" } }],
    }),
  ).toMatchObject({ action: "settled" });
  return {
    launch_turn_id: turn.id,
    launch_attempt_id: attemptId,
    launch_execution_generation: turn.executionGeneration,
  };
}

const send = (chat: Chat, text: string) =>
  withWorkspaceSubjectSessionActivityRls(client.db, workspaceId, subjectId, (db) =>
    db.transaction((tx) =>
      submitHumanPromptInTransaction(
        tx as unknown as Parameters<typeof submitHumanPromptInTransaction>[0],
        {
          ...chat,
          subjectId,
          actor: { type: "human", subjectId },
          personalConnectionDelegations: [],
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text,
          resources: [],
          reasoningEffortFallback: "medium",
          source: "user",
        },
      ),
    ),
  );

async function continueGoal(chat: Chat, prompt: string) {
  await createSessionGoal(client.db, { ...chat, text: "Finish the job", createdBy: "api" });
  expect(
    await materializeGoalContinuation(client.db, {
      ...chat,
      workflowId: `session-${chat.sessionId}`,
      budgetBlocked: null,
      policy: {
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        tools: [],
        sandboxBackend: "none",
      },
      prompt: () => prompt,
    }),
  ).toMatchObject({ action: "continue" });
}

const updates = (chat: Chat) =>
  shared.admin<{ state: string; payload: Record<string, unknown> }[]>`
    select state, payload from session_system_updates
    where session_id = ${chat.sessionId} order by created_at, id`;
const states = async (chat: Chat) => (await updates(chat)).map(({ state }) => state);

/** Everything the next request to the model is built from. */
const history = async (chat: Chat) =>
  JSON.stringify(
    (await getActiveSessionHistoryItems(client.db, workspaceId, chat.sessionId)).map(
      ({ item }) => item,
    ),
  );
const quoted = (text: string) => JSON.stringify(text).slice(1, -1);

// Within the 16 KiB a result may have, and beyond it in the stored form.
const longOutput = `start\n${"0123456789abcde\n".repeat(480)}\u0000end\n`;

test("a long command result with a NUL starts the waiting chat, whole and as it was", async () => {
  const chat = await idleChat();
  await settledCommand(chat, longOutput);
  const stored = (await updates(chat))[0]!.payload;
  // The premise: what is stored would not pass as a result, and the text does.
  const passes = (output: unknown) =>
    SessionSystemUpdatePayload.safeParse({ ...stored, output }).success;
  expect(passes(stored.output)).toBe(false);
  expect(passes(longOutput)).toBe(true);

  expect(await claim(chat)).toBe("claimed");
  expect(await states(chat)).toEqual(["delivered"]);
  const items = await history(chat);
  expect(items.includes(quoted(quoted(longOutput)))).toBe(true);
  expect(items.includes("opengeni_lossless")).toBe(false);
}, 60_000);

test("another result and a person's message arrive with such a result beside them", async () => {
  const chat = await idleChat({ waits: false });
  const launch = await finishedTurn(chat);
  await settledCommand(chat, longOutput, launch);
  await settledCommand(chat, "an ordinary result\n", launch);
  await send(chat, "How did it go?");
  expect(await claim(chat)).toBe("claimed");
  expect(await states(chat)).toEqual(["delivered", "delivered"]);
  const items = await history(chat);
  for (const text of [quoted(quoted(longOutput)), "an ordinary result", "How did it go?"])
    expect(items.includes(text)).toBe(true);
}, 60_000);

test("a goal continuation with a NUL reaches the model as it was written", async () => {
  const chat = await idleChat({ waits: false });
  await continueGoal(chat, "Go on\u0000 with it");
  expect(await claim(chat)).toBe("claimed");
  expect(await states(chat)).toEqual(["delivered"]);
  const items = await history(chat);
  expect(items).toContain(quoted("Go on\u0000 with it"));
  expect(items).not.toContain("opengeni_lossless");
}, 60_000);

test("a goal continuation nobody can read does not hold up a person's message", async () => {
  const chat = await idleChat({ waits: false });
  await continueGoal(chat, "Go on");
  await shared.admin`update session_system_updates set payload = payload - 'prompt'
    where session_id = ${chat.sessionId}`;
  await send(chat, "Something else");
  expect(await claim(chat)).toBe("claimed");
  expect(await states(chat)).toEqual(["superseded"]);
}, 60_000);

test("the timeline shows an update's text, not its stored form", () => {
  const member = (kind: string, payload: Record<string, unknown>) =>
    internalUpdateEventMember({
      id: crypto.randomUUID(),
      kind,
      classification: "failure",
      sourceId: "source",
      summary: toPostgresLosslessText("Stopped\u0000 early"),
      summaryCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
      payload: toPostgresLosslessJson(payload),
      payloadCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
      lineage: {},
    } as unknown as Parameters<typeof internalUpdateEventMember>[0]);
  expect(member("agent_message", {}).summary).toBe("Stopped\u0000 early");

  const failed = {
    type: "media_generation_result",
    schemaVersion: VIDEO_GENERATION_SCHEMA_VERSION,
    status: "provider_failed",
    operationId: crypto.randomUUID(),
    boundedPublicReason: `The provider said:\u0000 ${"no ".repeat(300)}`,
  };
  expect(member("media_generation_result", failed)).toMatchObject({ result: failed });
});
