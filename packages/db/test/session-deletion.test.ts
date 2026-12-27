import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  applySessionTurnSettlement,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  createWorkspace,
  deleteSessionTreeIfQuiescent,
  deleteWorkspaceIfQuiescent,
  definitivelyDeletedSessions,
  initializeSessionStartAtomically,
  isSessionDefinitivelyDeleted,
  peekSessionWork,
  waitForSessionInputWithEvent,
  withSessionRlsActorContext,
  type Database,
  withWorkspaceRls,
} from "../src/index";
import { createAgentTasks } from "../src/agent-tasks/write";
import { WorkspaceControlBusyError } from "../src/session-control";
import { sql } from "drizzle-orm";
import { createSessionStateActivities } from "../../../apps/worker/src/activities/session-state";
import { createGoalActivities } from "../../../apps/worker/src/activities/goals";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-deletion");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture(initialMessage = "") {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "deletion-test",
    accountExternalId: id,
    accountName: "Deletion test",
    workspaceExternalSource: "deletion-test",
    workspaceExternalId: id,
    workspaceName: "Deletion test",
    subjectId: `subject-${id}`,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId,
    initialMessage,
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  return { grant, workspaceId, session };
}

test("application-role deletion proof distinguishes tenant/actor invisibility and deleted rows", async () => {
  const { grant, workspaceId, session } = await fixture();
  const absentId = crypto.randomUUID();
  expect(
    await isSessionDefinitivelyDeleted(client.db, workspaceId, session.id, grant.accountId),
  ).toBe(false);
  expect(
    await isSessionDefinitivelyDeleted(client.db, workspaceId, absentId, crypto.randomUUID()),
  ).toBe(false);
  expect(
    await withSessionRlsActorContext({ subjectId: "other-human" }, () =>
      isSessionDefinitivelyDeleted(client.db, workspaceId, absentId, grant.accountId),
    ),
  ).toBe(false);
  expect(
    await isSessionDefinitivelyDeleted(client.db, workspaceId, absentId, grant.accountId),
  ).toBe(true);
  expect(
    await isSessionDefinitivelyDeleted(client.db, crypto.randomUUID(), absentId, grant.accountId),
  ).toBe(true);
  const activities = createSessionStateActivities(async () => ({ db: client.db }) as any);
  const input = { workspaceId, sessionId: session.id, observerAccountId: grant.accountId };
  expect(
    await deleteSessionTreeIfQuiescent(client.db, {
      workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
    }),
  ).toMatchObject({ status: "deleted" });
  expect(await activities.peekSessionWork(input)).toEqual({ kind: "unavailable" });
  expect(await activities.peekSessionWork({ ...input, includeDeletion: true })).toEqual({
    kind: "deleted",
  });
  await expect(activities.markSessionIdle(input)).resolves.toBeUndefined();
  await expect(
    activities.markSessionIdle({ workspaceId: crypto.randomUUID(), sessionId: session.id }),
  ).resolves.toBeUndefined();
  const deletedScope = {
    accountId: grant.accountId,
    workspaceId: crypto.randomUUID(),
    sessionId: session.id,
  };
  const goals = createGoalActivities(async () => ({ db: client.db }) as any);
  await expect(
    goals.maybeContinueGoal({ ...deletedScope, workflowId: "deleted" }),
  ).resolves.toEqual({ action: "none" });
  await expect(
    activities.settleSessionInterruptions({
      ...deletedScope,
      workflowId: "deleted",
      attemptId: crypto.randomUUID(),
    }),
  ).resolves.toEqual({ action: "stale" });
  await expect(
    activities.persistSessionAttemptQuiescence({
      ...deletedScope,
      workflowId: "deleted",
      workflowRunId: crypto.randomUUID(),
      activityId: "deleted",
      attemptId: crypto.randomUUID(),
    }),
  ).resolves.toBeUndefined();
}, 60_000);

test("the batched deletion proof agrees with the single-session proof", async () => {
  const { grant, workspaceId, session } = await fixture();
  const other = await fixture();
  const absentId = crypto.randomUUID();
  const absentElsewhere = crypto.randomUUID();
  const goneWorkspaceSession = crypto.randomUUID();
  const wrongAccount = crypto.randomUUID();
  const deleted = await definitivelyDeletedSessions(client.db, [
    { workspaceId, sessionId: session.id, accountId: grant.accountId },
    { workspaceId, sessionId: absentId, accountId: grant.accountId },
    { workspaceId, sessionId: wrongAccount, accountId: crypto.randomUUID() },
    { workspaceId: other.workspaceId, sessionId: other.session.id, accountId: null },
    { workspaceId: other.workspaceId, sessionId: absentElsewhere },
    { workspaceId: crypto.randomUUID(), sessionId: goneWorkspaceSession },
  ]);
  expect([...deleted].sort()).toEqual([absentId, absentElsewhere, goneWorkspaceSession].sort());
  // An actor-scoped context proves nothing, as for one session.
  expect(
    await withSessionRlsActorContext({ subjectId: "other-human" }, () =>
      definitivelyDeletedSessions(client.db, [{ workspaceId, sessionId: absentId }]),
    ),
  ).toEqual(new Set());
  expect(await definitivelyDeletedSessions(client.db, [])).toEqual(new Set());
}, 60_000);

async function settledFixture(waitForInput = false) {
  const scope = await fixture("Complete this turn");
  const { grant, workspaceId, session } = scope;
  await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    clientEventId: `initial:${session.id}`,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("Test turn was not claimed");
  const turn = claimed.turn;
  if (waitForInput) {
    await waitForSessionInputWithEvent(client.db, workspaceId, session.id, {
      reason: "Waiting for test input",
      timeoutSeconds: 600,
      command: {
        accountId: grant.accountId,
        actor: {
          type: "agent_attempt",
          attemptId,
          sessionId: session.id,
          turnId: turn.id,
          executionGeneration: turn.executionGeneration,
        },
        operationKey: crypto.randomUUID(),
      },
    });
  }
  expect(
    await applySessionTurnSettlement(client.db, workspaceId, {
      sessionId: session.id,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { reason: "test" } }],
    }),
  ).toMatchObject({ action: "settled" });
  return { ...scope, turn, attemptId };
}

test("recoverDispatch returns stale after canonical deletion of a durably settled session", async () => {
  const { grant, workspaceId, session, attemptId } = await settledFixture();
  const publish = mock(async () => undefined);
  const activities = createSessionStateActivities(async () => ({ db: client.db }) as any, {
    publishDurableSessionEvents: publish,
  });
  expect(
    await deleteSessionTreeIfQuiescent(client.db, {
      workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
    }),
  ).toMatchObject({ status: "deleted" });
  const input = {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    attemptId,
    timeoutType: "HEARTBEAT" as const,
  };
  // A denied absence proof must keep the original activity failure retryable.
  await expect(
    activities.recoverDispatch({ ...input, accountId: crypto.randomUUID() }),
  ).rejects.toThrow();
  await expect(
    withSessionRlsActorContext({ subjectId: "other-human" }, () =>
      activities.recoverDispatch(input),
    ),
  ).rejects.toThrow();
  await expect(activities.recoverDispatch(input)).resolves.toEqual({ action: "stale" });
  expect(publish).not.toHaveBeenCalled();
}, 60_000);

test("settleSessionInputWait returns stale after canonical workspace deletion between peek and settlement", async () => {
  const { grant, workspaceId, session, turn } = await settledFixture(true);
  // Canonical deletion requires another workspace in the same organization.
  await createWorkspace(client.db, {
    accountId: grant.accountId,
    name: "Surviving test workspace",
  });
  const peek = await peekSessionWork(client.db, workspaceId, session.id, false, grant.accountId);
  expect(peek).toMatchObject({ kind: "input-wait", disposition: "held", waitTurnId: turn.id });
  if (peek.kind !== "input-wait") throw new Error("Missing durable input wait");
  expect(
    await deleteWorkspaceIfQuiescent(client.db, { accountId: grant.accountId, workspaceId }),
  ).toMatchObject({ status: "deleted" });
  const publish = mock(async () => undefined);
  const activities = createSessionStateActivities(async () => ({ db: client.db }) as any, {
    publishDurableSessionEvents: publish,
  });
  await expect(
    activities.settleSessionInputWait({
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      waitTurnId: peek.waitTurnId,
      disposition: peek.disposition,
    }),
  ).resolves.toEqual({ action: "stale" });
  expect(publish).not.toHaveBeenCalled();
}, 60_000);

test("deleting a chat takes it out of its agent tasks, also those the person can't see", async () => {
  const { grant, workspaceId, session } = await fixture();
  const scope = { accountId: grant.accountId, workspaceId };
  const chat = async (subjectId: string) =>
    await createSession(client.db, {
      ...scope,
      subjectId,
      visibility: "workspace_shared",
      initialMessage: "",
      createdBy: { kind: "subject", subjectId },
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
  const other = await chat(grant.subjectId);
  const by = (sessionId: string) => ({ sessionId, turnId: null, subjectId: null, authority: null });
  const run = <T>(act: (tx: Database) => Promise<T>) =>
    withWorkspaceRls(client.db, workspaceId, (tx) => act(tx as unknown as Database));
  const make = async (asker: string, above: string | null, owner: string) => {
    const made = await run((tx) =>
      createAgentTasks(tx, scope, by(asker), above, [{ title: "Task", body: "", owner }]),
    );
    if (!made.ok) throw new Error(made.why);
    return made.tasks[0]!.id;
  };
  // Asked by the chat that goes: kept only while somebody else works on it.
  const wanted = await make(session.id, null, other.id);
  await make(session.id, null, session.id);
  // Asked by the chat that stays: open again for somebody else.
  const handedOut = await make(other.id, null, session.id);

  // A write of agent tasks that isn't finished: the caller tries again.
  let release!: () => void;
  const writing = Promise.withResolvers<void>();
  const held = run(async (tx) => {
    await tx.execute(
      sql`select 1 from agent_task_counters where workspace_id = ${workspaceId} for update`,
    );
    writing.resolve();
    await new Promise<void>((resolve) => (release = resolve));
  });
  await writing.promise;
  const remove = (sessionId: string) =>
    deleteSessionTreeIfQuiescent(client.db, { workspaceId, subjectId: grant.subjectId, sessionId });
  await expect(remove(session.id)).rejects.toThrow(WorkspaceControlBusyError);
  // A chat that no task names doesn't wait for it.
  const unrelated = await chat(grant.subjectId);
  expect(await remove(unrelated.id)).toMatchObject({ status: "deleted" });
  release();
  await held;

  expect(await remove(session.id)).toMatchObject({ status: "deleted" });
  const tasks = () =>
    shared.admin`select id, state, owner_session_id as owner, owner_epoch as epoch
      from agent_tasks where workspace_id = ${workspaceId} order by number`;
  expect([...(await tasks())]).toEqual([
    { id: wanted, state: "open", owner: other.id, epoch: 1 },
    { id: handedOut, state: "open", owner: null, epoch: 1 },
  ]);
  // The last chat leaves nothing behind.
  expect(await remove(other.id)).toMatchObject({ status: "deleted" });
  expect([...(await tasks())]).toEqual([]);
  const [log] = await shared.admin`select count(*)::int as lines from agent_task_log
    where workspace_id = ${workspaceId}`;
  expect(log!.lines).toBe(0);
});
