import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getScheduledTaskRunAcceptedExecution,
  initializeSessionStartAtomically,
  setSessionModelInTransaction,
  withWorkspaceSessionActivityRls,
} from "../src/index";
import {
  admitOccurrence,
  deliverOccurrence,
  firstModelPolicy,
  type Grant,
} from "./fixtures/scheduled-occurrence";

// A scheduled occurrence that continues a chat runs on the chat's model
// settings as they are when its turn is created, not as they were when the
// occurrence was admitted (migration 2046).

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

setDefaultTimeout(60_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("scheduled-turn-chat-model");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function workspace(): Promise<Grant> {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "scheduled-turn-chat-model",
    accountExternalId: `account-${suffix}`,
    accountName: "Scheduled turn chat model",
    workspaceExternalSource: "scheduled-turn-chat-model",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Scheduled turn chat model",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
  };
}

async function claim(grant: Grant, sessionId: string) {
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`unexpected claim: ${claimed.action}`);
  return { turn: claimed.turn, attemptId };
}

/** A chat on the first model whose first turn already finished. */
async function idleChat(grant: Grant) {
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "do the work",
    resources: [],
    tools: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    model: "first-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    clientEventId: `initial:${session.id}`,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: null,
  });
  const first = await claim(grant, session.id);
  const settled = await applySessionTurnSettlement(client.db, grant.workspaceId, {
    sessionId: session.id,
    turnId: first.turn.id,
    triggerEventId: first.turn.triggerEventId,
    attemptId: first.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: "turn.completed", payload: { reason: "test" } }],
  });
  if (settled.action !== "settled") throw new Error(`first turn not settled: ${settled.action}`);
  return session;
}

async function switchModel(grant: Grant, sessionId: string) {
  return await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
    db.transaction((tx) =>
      setSessionModelInTransaction(tx as unknown as typeof db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId,
        actor: { type: "human", subjectId: grant.subjectId },
        operationKey: crypto.randomUUID(),
        model: "second-model",
        reasoningEffort: "high",
      }),
    ),
  );
}

describe("a scheduled occurrence that continues a chat", () => {
  test("fired on one model and delivered after a switch, it runs on the new model", async () => {
    const grant = await workspace();
    const chat = await idleChat(grant);
    const occurrence = await admitOccurrence(client.db, grant, chat.id);
    expect(occurrence.accepted.targetSessionExecution).toMatchObject({
      model: "first-model",
      reasoningEffort: "medium",
    });

    await switchModel(grant, chat.id);
    await deliverOccurrence(client.db, grant, chat.id, occurrence);
    const { turn } = await claim(grant, chat.id);

    expect(turn).toMatchObject({
      scheduledTaskRunId: occurrence.run.id,
      model: "second-model",
      reasoningEffort: "high",
      latencyMode: "standard",
    });
    // The first model's policy is not carried over; the worker resolves the
    // turn's own, and no ceiling the occurrence never had is added.
    expect(turn.metadata).not.toHaveProperty("turnExecutionPolicyV1");
    expect(turn.initiatorContext).not.toHaveProperty("credentialRestriction");
    // The accepted occurrence is still exactly what was admitted.
    expect(
      await getScheduledTaskRunAcceptedExecution(client.db, {
        workspaceId: grant.workspaceId,
        runId: occurrence.run.id,
      }),
    ).toEqual(occurrence.accepted);
  });

  test("a caller's credential ceiling on the occurrence survives the switch", async () => {
    const grant = await workspace();
    const chat = await idleChat(grant);
    const occurrence = await admitOccurrence(client.db, grant, chat.id, "developer_setup");

    await switchModel(grant, chat.id);
    await deliverOccurrence(client.db, grant, chat.id, occurrence);
    const { turn } = await claim(grant, chat.id);

    expect(turn).toMatchObject({ model: "second-model", reasoningEffort: "high" });
    expect(turn.metadata).not.toHaveProperty("turnExecutionPolicyV1");
    expect(turn.initiatorContext.credentialRestriction).toBe("developer_setup");
  });

  test("delivered on the settings it was admitted with, it keeps its accepted policy", async () => {
    const grant = await workspace();
    const chat = await idleChat(grant);
    const occurrence = await admitOccurrence(client.db, grant, chat.id, "developer_setup");

    await deliverOccurrence(client.db, grant, chat.id, occurrence);
    const { turn } = await claim(grant, chat.id);

    expect(turn).toMatchObject({ model: "first-model", reasoningEffort: "medium" });
    expect(turn.metadata.turnExecutionPolicyV1).toEqual(firstModelPolicy("developer_setup"));
  });
});
