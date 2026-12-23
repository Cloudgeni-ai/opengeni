import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  hasPendingSteerForTurn,
  mutateSessionControlInTransaction,
  readRunningTurnSignals,
  submitHumanPromptInTransaction,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectSessionActivityRls,
} from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

setDefaultTimeout(60_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("running-turn-signals");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function workspace() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Running turns",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Running turns",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
  };
}
type Workspace = Awaited<ReturnType<typeof workspace>>;

async function submit(ws: Workspace, sessionId: string, delivery: "send" | "steer", text: string) {
  return await withWorkspaceSubjectSessionActivityRls(
    client.db,
    ws.workspaceId,
    ws.subjectId,
    (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          ...ws,
          sessionId,
          actor: { type: "human", subjectId: ws.subjectId },
          operationKey: crypto.randomUUID(),
          delivery,
          text,
          resources: [],
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          reasoningEffortFallback: "medium",
          source: "user",
        }),
      ),
  );
}

async function runningChat(ws: Workspace) {
  const session = await createSession(client.db, {
    accountId: ws.accountId,
    workspaceId: ws.workspaceId,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await submit(ws, session.id, "send", "review the change");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, ws.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`nothing claimed: ${claimed.reason}`);
  return { sessionId: session.id, attemptId, turn: claimed.turn };
}

async function signals(ws: Workspace, attemptIds: string[]) {
  const rows = await readRunningTurnSignals(client.db, { ...ws, attemptIds });
  return Object.fromEntries(
    rows.map(({ attemptId, ended, mayHaveSteer }) => [attemptId, { ended, mayHaveSteer }]),
  );
}

const steers = (ws: Workspace, chat: { sessionId: string; turn: { id: string } }) =>
  hasPendingSteerForTurn(client.db, { ...ws, sessionId: chat.sessionId, turnId: chat.turn.id });

test("one read tells every running turn of a workspace what waits for it", async () => {
  const ws = await workspace();
  const quiet = await runningChat(ws);
  const queued = await runningChat(ws);
  const steered = await runningChat(ws);
  const paused = await runningChat(ws);
  await submit(ws, queued.sessionId, "send", "afterwards, write it up");
  await submit(ws, steered.sessionId, "steer", "look at the migration first");
  await withWorkspaceSessionActivityRls(client.db, ws.workspaceId, (db) =>
    db.transaction((tx) =>
      mutateSessionControlInTransaction(tx as unknown as typeof db, {
        ...ws,
        sessionId: paused.sessionId,
        actor: { type: "human", subjectId: ws.subjectId },
        operationKey: crypto.randomUUID(),
        action: "pause",
      }),
    ),
  );

  expect(await steers(ws, steered)).toBe(true);
  // A claim that has not committed has no row, and is not reported as ended.
  const unclaimed = crypto.randomUUID();
  expect(
    await signals(ws, [...[quiet, queued, steered, paused].map((c) => c.attemptId), unclaimed]),
  ).toEqual({
    [quiet.attemptId]: { ended: false, mayHaveSteer: false },
    [queued.attemptId]: { ended: false, mayHaveSteer: false },
    [steered.attemptId]: { ended: false, mayHaveSteer: true },
    [paused.attemptId]: { ended: true, mayHaveSteer: false },
  });
  expect(await signals(ws, [])).toEqual({});
});

test("an attempt whose turn was settled has ended", async () => {
  const ws = await workspace();
  const chat = await runningChat(ws);
  expect((await signals(ws, [chat.attemptId]))[chat.attemptId]?.ended).toBe(false);
  await applySessionTurnSettlement(client.db, ws.workspaceId, {
    sessionId: chat.sessionId,
    turnId: chat.turn.id,
    triggerEventId: chat.turn.triggerEventId,
    attemptId: chat.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: "turn.completed", payload: {} }],
  });
  expect((await signals(ws, [chat.attemptId]))[chat.attemptId]?.ended).toBe(true);
});

test("another workspace's turns are never answered for", async () => {
  const mine = await workspace();
  const theirs = await workspace();
  const chat = await runningChat(theirs);
  expect(await signals(theirs, [chat.attemptId])).toHaveProperty(chat.attemptId);
  expect(await signals(mine, [chat.attemptId])).toEqual({});
  expect(
    await readRunningTurnSignals(client.db, {
      accountId: mine.accountId,
      workspaceId: theirs.workspaceId,
      attemptIds: [chat.attemptId],
    }).catch(() => []),
  ).toEqual([]);
});
