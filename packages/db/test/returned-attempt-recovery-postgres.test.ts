// A turn attempt whose activity returned without settling its turn: no worker
// died, so its recovery spends no worker-death budget, pauses a little longer
// after each such end in a row, and is bounded on its own.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getSessionTurn,
  initializeSessionStartAtomically,
  listSessionEvents,
  peekSessionWork,
  recoverSessionDispatch,
} from "../src/index";
import { RETURNED_ATTEMPT_LIMIT, returnedAttemptRetryMs } from "../src/sessions/turn-recovery";

setDefaultTimeout(60_000);

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("returned-attempt-recovery");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Returned attempt",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Returned attempt",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const accountId = grant.accountId;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "keep going",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(client.db, {
    accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  /** The next attempt, once its pause is over. */
  const claimWhenDue = async () => {
    await shared.admin`update session_turns
      set metadata = jsonb_set(metadata, '{recoveryRetry,notBefore}',
        '"2020-01-01T00:00:00.000Z"'::jsonb)
      where session_id = ${session.id} and metadata ? 'recoveryRetry'`;
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`not claimed: ${claimed.reason}`);
    return { attemptId, turn: claimed.turn };
  };
  const recover = async (attemptId: string, exitReason?: string) =>
    await recoverSessionDispatch(client.db, workspaceId, {
      sessionId: session.id,
      attemptId,
      timeoutType: "HEARTBEAT",
      maxRedispatches: 3,
      ...(exitReason === undefined ? {} : { returned: { exitReason } }),
    });
  return { workspaceId, sessionId: session.id, claimWhenDue, recover };
}

test("returned attempts pause longer each time, spend no worker-death budget and end with a named failure", async () => {
  const f = await fixture();
  const pauses: number[] = [];
  let turnId = "";
  for (let nth = 1; nth < RETURNED_ATTEMPT_LIMIT; nth++) {
    const { attemptId, turn } = await f.claimWhenDue();
    turnId = turn.id;
    const before = Date.now();
    const result = await f.recover(attemptId, "capacity_wait_lease_lost");
    expect(result).toMatchObject({ action: "recovering", turnId, redispatches: nth });
    const event = result.events.find((entry) => entry.type === "turn.recovery.requested")!;
    expect(event.payload).toMatchObject({
      reason: "attempt_returned",
      redispatches: nth,
      exitReason: "capacity_wait_lease_lost",
    });
    const notBefore = Date.parse((event.payload as { retryNotBefore: string }).retryNotBefore);
    // Never earlier than the pause; a loaded machine only makes it later.
    expect(notBefore - before).toBeGreaterThan(returnedAttemptRetryMs(nth) - 500);
    pauses.push(returnedAttemptRetryMs(nth));
    const stored = await getSessionTurn(client.db, f.workspaceId, turnId);
    expect(stored).toMatchObject({ status: "recovering", activeAttemptId: null });
    expect(stored!.metadata).not.toHaveProperty("workerDeathRedispatches");
    // The turn is not started before its pause ends.
    if (nth > 6) {
      const work = await peekSessionWork(client.db, f.workspaceId, f.sessionId);
      expect(work.kind).not.toBe("runnable");
      expect(JSON.stringify(work)).toContain(new Date(notBefore).toISOString());
    }
  }
  expect(pauses).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60].map((seconds) => seconds * 1_000));

  const last = await f.claimWhenDue();
  const failed = await f.recover(last.attemptId, "capacity_wait_lease_lost");
  expect(failed.action).toBe("exceeded");
  const ended = await getSessionTurn(client.db, f.workspaceId, turnId);
  expect(ended).toMatchObject({ status: "failed", activeAttemptId: null });
  // A person's "Try again" of this turn starts with the whole bound.
  expect(ended!.metadata).not.toHaveProperty("returnedAttempts");
  const failure = (await listSessionEvents(client.db, f.workspaceId, f.sessionId)).find(
    (event) => event.type === "turn.failed",
  );
  expect(failure!.payload).toMatchObject({
    code: "attempt_returned_exhausted",
    error:
      "10 attempts in a row ended without finishing this turn (last exit: capacity_wait_lease_lost); giving up.",
    exitReason: "capacity_wait_lease_lost",
  });
});

test("another kind of end in between starts the returned count again, and worker deaths keep their own", async () => {
  const f = await fixture();
  for (let nth = 1; nth <= 2; nth++) {
    const { attemptId } = await f.claimWhenDue();
    expect(await f.recover(attemptId, "placement_attempt_fenced")).toMatchObject({
      redispatches: nth,
    });
  }
  const died = await f.claimWhenDue();
  // The first worker death of this turn, whatever returned before it.
  expect(await f.recover(died.attemptId)).toMatchObject({ action: "recovering", redispatches: 1 });
  const returned = await f.claimWhenDue();
  expect(await f.recover(returned.attemptId, "placement_attempt_fenced")).toMatchObject({
    action: "recovering",
    redispatches: 1,
  });
  expect(
    (await getSessionTurn(client.db, f.workspaceId, returned.turn.id))!.metadata,
  ).toMatchObject({ workerDeathRedispatches: 1 });
});

test("an attempt that no longer owns the turn changes nothing", async () => {
  const f = await fixture();
  const first = await f.claimWhenDue();
  await f.recover(first.attemptId, "placement_attempt_fenced");
  const second = await f.claimWhenDue();
  expect(await f.recover(first.attemptId, "placement_attempt_fenced")).toMatchObject({
    action: "stale",
  });
  expect(await getSessionTurn(client.db, f.workspaceId, second.turn.id)).toMatchObject({
    status: "running",
    activeAttemptId: second.attemptId,
  });
});
