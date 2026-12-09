import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  enqueueSessionTurn,
  getSessionAttemptActivityRef,
  initializeSessionStartAtomically,
  markSessionAttemptQuiesced,
  mutateWorkspaceControlInTransaction,
  peekSessionWork,
  QUIESCENCE_REPAIR_CLOSE_GRACE_SECONDS,
  QUIESCENCE_REPAIR_WAKE_QUIET_SECONDS,
  reconcileSessionAttemptQuiescence,
  reconcileMissingSessionWorkWakes,
  recoverSessionDispatch,
  requestSessionTurnRecovery,
  mutateSessionControlInTransaction,
  stopExpiredWorkerLoss,
  WORKER_LOST_STOPPED_ERROR,
  workerLossResumeWindowMs,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectSessionActivityRls,
} from "../src/index";
import {
  classifyQuiescenceReceiptWakeRepairFailure,
  repairMissingQuiescenceReceiptWakesWith,
  type QuiescenceReceiptWakeRepairCursor,
} from "../src/quiescence-receipt-wake-repair";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("quiescence-receipt-wake-repair");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

/** A recovering session whose interrupted attempt closed `closedSecondsAgo`
 * and whose last workflow wake was delivered `wakeDeliveredSecondsAgo`. */
async function strandedRecovery(input: {
  closedSecondsAgo: number;
  wakeDeliveredSecondsAgo: number;
  quiesce?: boolean;
  /** Close it as a worker death found by the heartbeat timeout instead. */
  workerDeath?: boolean;
}) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Quiescence repair",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Quiescence repair",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId,
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
    initialMessage: "root",
  });
  await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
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
  if (claimed.action !== "claimed") throw new Error(`could not claim fixture: ${claimed.reason}`);
  const recovery = input.workerDeath
    ? await recoverSessionDispatch(client.db, workspaceId, {
        sessionId: session.id,
        attemptId,
        timeoutType: "HEARTBEAT",
        maxRedispatches: 3,
      })
    : await requestSessionTurnRecovery(client.db, workspaceId, {
        sessionId: session.id,
        turnId: claimed.turn.id,
        triggerEventId: claimed.turn.triggerEventId,
        attemptId,
        reason: "worker_shutdown",
      });
  expect(recovery.action).toBe("recovering");
  if (input.quiesce) {
    await markSessionAttemptQuiesced(client.db, {
      workspaceId,
      sessionId: session.id,
      attemptId,
      temporalWorkflowId: `session-${session.id}`,
    });
  }
  // The closing activity died before its receipt; every wake it produced was
  // already delivered to a workflow run that has since closed.
  await shared.admin`
    update session_turn_attempts
    set closed_at = closed_at - make_interval(secs => ${input.closedSecondsAgo})
    where id = ${attemptId}
  `;
  await shared.admin`
    update session_workflow_wake_outbox
    set delivered_revision = wake_revision,
      updated_at = now() - make_interval(secs => ${input.wakeDeliveredSecondsAgo})
    where session_id = ${session.id}
  `;
  return {
    accountId: grant.accountId,
    subjectId: grant.subjectId,
    workspaceId,
    sessionId: session.id,
    attemptId,
  };
}

async function wakeOf(sessionId: string) {
  const [row] = await shared.admin<
    { wake_revision: string; delivered_revision: string; reason: string }[]
  >`
    select wake_revision::text, delivered_revision::text, reason
    from session_workflow_wake_outbox where session_id = ${sessionId}
  `;
  return {
    pending: Number(row!.wake_revision) > Number(row!.delivered_revision),
    reason: row!.reason,
  };
}

async function repairAll() {
  let cursor = null;
  do {
    const lap = await reconcileMissingSessionWorkWakes(client.db, 100, cursor);
    expect(lap.failed).toBe(0);
    cursor = lap.cursor;
  } while (cursor);
}

/** Whether the deployment-wide inventory currently discovers this session. */
async function discovered(sessionId: string) {
  let after: { workspaceId: string; sessionId: string } | null = null;
  for (;;) {
    const rows: { workspace_id: string; session_id: string }[] = await shared.admin`
      select workspace_id::text, session_id::text
      from opengeni_private.list_quiescence_receipt_wake_repairs_v1(
        100, ${after?.workspaceId ?? null}::uuid, ${after?.sessionId ?? null}::uuid)
    `;
    if (rows.some((row) => row.session_id === sessionId)) return true;
    if (rows.length < 100) return false;
    const last = rows.at(-1)!;
    after = { workspaceId: last.workspace_id, sessionId: last.session_id };
  }
}

async function ageDeliveredWake(sessionId: string) {
  await shared.admin`update session_workflow_wake_outbox set delivered_revision = wake_revision,
    updated_at = now() - interval '20 minutes' where session_id = ${sessionId}`;
}

async function sessionControl(
  target: { accountId: string; workspaceId: string; subjectId: string; sessionId: string },
  action: "pause" | "resume",
) {
  await withWorkspaceSubjectSessionActivityRls(
    client.db,
    target.workspaceId,
    target.subjectId,
    (db) =>
      mutateSessionControlInTransaction(db, {
        accountId: target.accountId,
        workspaceId: target.workspaceId,
        sessionId: target.sessionId,
        operationKey: crypto.randomUUID(),
        action,
        actor: { type: "human", subjectId: target.subjectId },
      }),
  );
}

/** Pause has parked the quiesced turn exactly as the workflow does: idle
 * projection, same `recovering` logical turn and active-turn pointer. */
async function parkedUnderPause() {
  const parked = await strandedRecovery({
    closedSecondsAgo: 300,
    wakeDeliveredSecondsAgo: 1_200,
    quiesce: true,
  });
  await sessionControl(parked, "pause");
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set status = 'idle' where id = ${parked.sessionId}`;
  });
  await ageDeliveredWake(parked.sessionId);
  return parked;
}

async function statusOf(sessionId: string) {
  const [row] = await shared.admin<{ session_status: string; turn_status: string }[]>`
    select session.status as session_status, turn.status as turn_status
    from sessions session
    join session_turns turn on turn.id = session.active_turn_id
    where session.id = ${sessionId}
  `;
  return row;
}

describe("missing quiescence-receipt wake repair", () => {
  test("a failed row reports its error class and SQLSTATE, without its message", async () => {
    const failing = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
      quiesce: true,
    });
    const busy = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
      quiesce: true,
    });
    const secret = `customer text ${failing.sessionId}`;
    const peek = async (db: Parameters<typeof peekSessionWork>[0], ws: string, id: string) => {
      if (id === failing.sessionId) {
        const driver = Object.assign(new Error(secret), { name: "PostgresError", code: "40P01" });
        throw Object.assign(new Error(secret, { cause: driver }), { name: "DrizzleQueryError" });
      }
      if (id === busy.sessionId) {
        throw Object.assign(new Error(secret), { name: "PostgresError", code: "55P03" });
      }
      return await peekSessionWork(db, ws, id);
    };
    const failures = [];
    let cursor = null;
    do {
      const lap = await repairMissingQuiescenceReceiptWakesWith(peek, client.db, 100, cursor);
      expect(lap.failed).toBe(lap.failures.length);
      failures.push(...lap.failures);
      cursor = lap.cursor;
    } while (cursor);
    // The lock conflict stays a silent retry; the deadlock is reported once.
    expect(failures).toEqual([
      { errorName: "DrizzleQueryError", sqlState: "40P01", sqlStateClass: "40" },
    ]);
    expect(JSON.stringify(failures)).not.toContain(failing.sessionId);
    expect((await wakeOf(failing.sessionId)).pending).toBe(false);
    expect((await wakeOf(busy.sessionId)).pending).toBe(false);
  });

  test("failure classification keeps only safe names and SQLSTATEs", () => {
    expect(classifyQuiescenceReceiptWakeRepairFailure(new TypeError("row 42 value"))).toEqual({
      errorName: "TypeError",
      sqlState: null,
      sqlStateClass: null,
    });
    const named = Object.assign(new Error("x"), { name: "name with data@example.com" });
    expect(classifyQuiescenceReceiptWakeRepairFailure(named).errorName).toBe("Error");
    expect(classifyQuiescenceReceiptWakeRepairFailure({ code: "23505" })).toEqual({
      errorName: "NonError",
      sqlState: "23505",
      sqlStateClass: "23",
    });
    // Node transport codes are not SQLSTATEs, even five-character ones.
    for (const code of ["ECONNRESET", "EPIPE"]) {
      expect(
        classifyQuiescenceReceiptWakeRepairFailure(Object.assign(new Error("x"), { code }))
          .sqlState,
      ).toBeNull();
    }
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    expect(classifyQuiescenceReceiptWakeRepairFailure(cyclic).sqlState).toBeNull();
  });

  test("a stranded interrupted attempt gets one wake, then is paced", async () => {
    const stranded = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
    });
    expect((await wakeOf(stranded.sessionId)).pending).toBe(false);

    await repairAll();
    expect(await wakeOf(stranded.sessionId)).toEqual({
      pending: true,
      reason: "attempt_quiescence_repair",
    });

    // Delivered just now: the next lap does not wake it again.
    await shared.admin`
      update session_workflow_wake_outbox
      set delivered_revision = wake_revision, updated_at = now()
      where session_id = ${stranded.sessionId}
    `;
    await repairAll();
    expect((await wakeOf(stranded.sessionId)).pending).toBe(false);

    // Still stranded one quiet window later: wake again.
    await shared.admin`
      update session_workflow_wake_outbox
      set updated_at = now() - make_interval(secs => ${QUIESCENCE_REPAIR_WAKE_QUIET_SECONDS + 5})
      where session_id = ${stranded.sessionId}
    `;
    await repairAll();
    expect((await wakeOf(stranded.sessionId)).pending).toBe(true);
  });

  test("inventory and scoped recheck share the exported close grace and quiet window", async () => {
    // apps/worker's recovery-repair alert test bounds these constants against
    // OpenGeniSessionRecoveryBacklogStale; the SQL must honor exactly them.
    const grace = QUIESCENCE_REPAIR_CLOSE_GRACE_SECONDS;
    const quiet = QUIESCENCE_REPAIR_WAKE_QUIET_SECONDS;
    for (const quiesce of [false, true]) {
      const due = await strandedRecovery({
        closedSecondsAgo: grace + 5,
        wakeDeliveredSecondsAgo: quiet + 5,
        quiesce,
      });
      const closedTooRecently = await strandedRecovery({
        closedSecondsAgo: grace - 15,
        wakeDeliveredSecondsAgo: quiet + 5,
        quiesce,
      });
      const wokenTooRecently = await strandedRecovery({
        closedSecondsAgo: grace + 5,
        wakeDeliveredSecondsAgo: quiet - 15,
        quiesce,
      });
      expect(await discovered(due.sessionId)).toBe(true);
      expect(await discovered(closedTooRecently.sessionId)).toBe(false);
      expect(await discovered(wokenTooRecently.sessionId)).toBe(false);
      await repairAll();
      expect(await wakeOf(due.sessionId)).toEqual({
        pending: true,
        reason: quiesce ? "turn_recovery_repair" : "attempt_quiescence_repair",
      });
      expect((await wakeOf(closedTooRecently.sessionId)).pending).toBe(false);
      expect((await wakeOf(wokenTooRecently.sessionId)).pending).toBe(false);
    }
  });

  test("the closing activity's own receipt window is not preempted", async () => {
    const fresh = await strandedRecovery({ closedSecondsAgo: 0, wakeDeliveredSecondsAgo: 1_200 });
    await repairAll();
    expect((await wakeOf(fresh.sessionId)).pending).toBe(false);
  });

  test("a quiesced active recovery is rediscovered, but a recent wake is paced", async () => {
    const quiesced = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
      quiesce: true,
    });
    const recentlyWoken = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 60,
    });
    // Historical projection drift must not hide the logical turn from the
    // bounded inventory; actual admission still owns whether it can execute.
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set status = 'idle' where id = ${quiesced.sessionId}`;
    });
    await repairAll();
    expect(await wakeOf(quiesced.sessionId)).toEqual({
      pending: true,
      reason: "turn_recovery_repair",
    });
    expect((await wakeOf(recentlyWoken.sessionId)).pending).toBe(false);
  });

  test("a paused stale recovering projection is parked once, then left for Resume", async () => {
    const paused = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
      quiesce: true,
    });
    await sessionControl(paused, "pause");
    await ageDeliveredWake(paused.sessionId);
    expect(await statusOf(paused.sessionId)).toEqual({
      session_status: "recovering",
      turn_status: "recovering",
    });
    // The receipt is durable but the projection still says `recovering`: the
    // wake routes the turn through DB-only projection settlement, not admission.
    expect(await discovered(paused.sessionId)).toBe(true);
    await repairAll();
    expect(await wakeOf(paused.sessionId)).toEqual({
      pending: true,
      reason: "turn_recovery_repair",
    });
    const peek = await peekSessionWork(client.db, paused.workspaceId, paused.sessionId);
    expect(peek).toEqual({ kind: "cancellation-wait", attemptId: paused.attemptId });
    const workflowId = `session-${paused.sessionId}`;
    const ref = await getSessionAttemptActivityRef(client.db, {
      accountId: paused.accountId,
      workspaceId: paused.workspaceId,
      sessionId: paused.sessionId,
      attemptId: paused.attemptId,
      temporalWorkflowId: workflowId,
    });
    expect(ref?.quiesced).toBe(true);
    const parked = await reconcileSessionAttemptQuiescence(client.db, {
      accountId: paused.accountId,
      workspaceId: paused.workspaceId,
      sessionId: paused.sessionId,
      attemptId: paused.attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: ref!.workflowRunId,
      temporalActivityId: ref!.activityId,
      activitySettled: true,
    });
    expect(parked.action).toBe("quiesced");
    // Pause preserves the logical turn; only the projection parked.
    expect(await statusOf(paused.sessionId)).toEqual({
      session_status: "idle",
      turn_status: "recovering",
    });
    await ageDeliveredWake(paused.sessionId);
    expect(await discovered(paused.sessionId)).toBe(false);
    await repairAll();
    expect((await wakeOf(paused.sessionId)).pending).toBe(false);
  });

  test("a paused chat whose worker died is parked idle instead of staying recovering", async () => {
    // Its dead worker writes no receipt and left nothing to settle; Pause
    // came after the closure. It used to show `recovering` forever.
    const died = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
      workerDeath: true,
    });
    await sessionControl(died, "pause");
    await ageDeliveredWake(died.sessionId);
    expect(await statusOf(died.sessionId)).toEqual({
      session_status: "recovering",
      turn_status: "recovering",
    });
    expect(await discovered(died.sessionId)).toBe(true);
    await repairAll();
    expect(await wakeOf(died.sessionId)).toEqual({
      pending: true,
      reason: "attempt_quiescence_repair",
    });
    expect(await peekSessionWork(client.db, died.workspaceId, died.sessionId)).toEqual({
      kind: "cancellation-wait",
      attemptId: died.attemptId,
    });
    const workflowId = `session-${died.sessionId}`;
    const ref = await getSessionAttemptActivityRef(client.db, {
      accountId: died.accountId,
      workspaceId: died.workspaceId,
      sessionId: died.sessionId,
      attemptId: died.attemptId,
      temporalWorkflowId: workflowId,
    });
    const parked = await reconcileSessionAttemptQuiescence(client.db, {
      accountId: died.accountId,
      workspaceId: died.workspaceId,
      sessionId: died.sessionId,
      attemptId: died.attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: ref!.workflowRunId,
      temporalActivityId: ref!.activityId,
      activitySettled: true,
    });
    expect(parked.action).toBe("quiesced");
    expect(await statusOf(died.sessionId)).toEqual({
      session_status: "idle",
      turn_status: "recovering",
    });
    await ageDeliveredWake(died.sessionId);
    expect(await discovered(died.sessionId)).toBe(false);

    // Resume runs the same turn again.
    await sessionControl(died, "resume");
    expect((await peekSessionWork(client.db, died.workspaceId, died.sessionId)).kind).toBe(
      "runnable",
    );
  });

  test("an unpaused worker death that was never redispatched is woken again", async () => {
    const died = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
      workerDeath: true,
    });
    expect(await discovered(died.sessionId)).toBe(true);
    await repairAll();
    expect((await wakeOf(died.sessionId)).pending).toBe(true);
    expect((await peekSessionWork(client.db, died.workspaceId, died.sessionId)).kind).toBe(
      "runnable",
    );
  });

  async function claimNext(target: { workspaceId: string; sessionId: string }) {
    return await claimSessionWorkForAttempt(client.db, target.workspaceId, {
      sessionId: target.sessionId,
      workflowId: `session-${target.sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
  }

  async function attemptCount(sessionId: string) {
    const [row] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from session_turn_attempts where session_id = ${sessionId}
    `;
    return row!.count;
  }

  const EXIT_DEADLINE_MS = 115_000;
  const windowSeconds = workerLossResumeWindowMs(EXIT_DEADLINE_MS) / 1000;

  /** One full repair pass with worker-loss expiry, as the maintenance worker runs it. */
  async function repairAllExpiring(
    peek: Parameters<typeof repairMissingQuiescenceReceiptWakesWith>[0] = peekSessionWork,
    processExitDeadlineMs = EXIT_DEADLINE_MS,
  ) {
    let cursor: QuiescenceReceiptWakeRepairCursor | null = null;
    let stopped = 0;
    do {
      const lap: Awaited<ReturnType<typeof reconcileMissingSessionWorkWakes>> =
        peek === peekSessionWork
          ? await reconcileMissingSessionWorkWakes(client.db, 100, cursor, {
              workerProcessExitDeadlineMs: processExitDeadlineMs,
            })
          : await repairMissingQuiescenceReceiptWakesWith(peek, client.db, 100, cursor, {
              processExitDeadlineMs,
              stop: stopExpiredWorkerLoss,
            });
      expect(lap.failed).toBe(0);
      stopped += lap.stopped;
      cursor = lap.cursor;
    } while (cursor);
    return stopped;
  }

  async function stoppedAsWorkerLost(sessionId: string) {
    const [settled] = await shared.admin<
      { session_status: string; active_turn_id: string | null; turn_status: string }[]
    >`
      select session.status as session_status, session.active_turn_id::text,
        turn.status as turn_status
      from sessions session
      join session_turns turn on turn.session_id = session.id
      where session.id = ${sessionId}
      order by turn.created_at
      limit 1
    `;
    expect(settled).toEqual({
      session_status: "failed",
      active_turn_id: null,
      turn_status: "failed",
    });
    const failures = await shared.admin<{ type: string; code: string; error: string }[]>`
      select type, payload->>'code' as code, payload->>'error' as error
      from session_events
      where session_id = ${sessionId}
        and (type = 'turn.failed'
          or (type = 'session.status.changed' and payload->>'status' = 'failed'))
      order by sequence
    `;
    expect(failures.map((row) => ({ ...row }))).toEqual([
      { type: "turn.failed", code: "worker_lost", error: WORKER_LOST_STOPPED_ERROR },
      { type: "session.status.changed", code: "worker_lost", error: WORKER_LOST_STOPPED_ERROR },
    ]);
  }

  async function sendMessage(target: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    sessionId: string;
  }) {
    await enqueueSessionTurn(client.db, {
      accountId: target.accountId,
      workspaceId: target.workspaceId,
      sessionId: target.sessionId,
      triggerEventId: crypto.randomUUID(),
      temporalWorkflowId: `session-${target.sessionId}`,
      source: "user",
      prompt: "keep going",
      resources: [],
      tools: [],
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      metadata: {},
      initiator: { kind: "subject", subjectId: target.subjectId },
    });
  }

  test("a recent worker loss is woken and resumes its unfinished turn", async () => {
    const died = await strandedRecovery({
      closedSecondsAgo: windowSeconds - 60,
      wakeDeliveredSecondsAgo: 1_200,
      workerDeath: true,
    });
    expect(await repairAllExpiring()).toBe(0);
    expect((await wakeOf(died.sessionId)).pending).toBe(true);
    const claimed = await claimNext(died);
    expect(claimed.action).toBe("claimed");
    expect(await attemptCount(died.sessionId)).toBe(2);
  });

  test("a worker loss unresumed past its window stops instead of running again", async () => {
    const died = await strandedRecovery({
      closedSecondsAgo: windowSeconds + 60,
      wakeDeliveredSecondsAgo: 1_200,
      workerDeath: true,
    });
    // A message the person sent while it showed recovering.
    await sendMessage(died);
    await ageDeliveredWake(died.sessionId);
    expect(await repairAllExpiring()).toBeGreaterThanOrEqual(1);
    // Stopped without a wake, so no worker (of any release) can run it.
    expect((await wakeOf(died.sessionId)).pending).toBe(false);
    expect(await attemptCount(died.sessionId)).toBe(1);
    await stoppedAsWorkerLost(died.sessionId);
    expect(await discovered(died.sessionId)).toBe(false);

    // The person's message then runs as a new turn.
    const next = await claimNext(died);
    expect(next.action).toBe("claimed");
    if (next.action === "claimed") expect(next.turn.prompt).toBe("keep going");
  });

  test("a long Pause does not expire a worker loss; Resume continues it", async () => {
    const died = await strandedRecovery({
      closedSecondsAgo: windowSeconds + 60,
      wakeDeliveredSecondsAgo: 1_200,
      workerDeath: true,
    });
    await sessionControl(died, "pause");
    await ageDeliveredWake(died.sessionId);
    expect(await repairAllExpiring()).toBe(0);
    // Woken only to park it idle.
    expect((await wakeOf(died.sessionId)).pending).toBe(true);
    const [marker] = await shared.admin<{ marked: boolean }[]>`
      select metadata ? 'workerLossResumeExpired' as marked
      from session_turns where session_id = ${died.sessionId}`;
    expect(marker!.marked).toBe(false);
    await sessionControl(died, "resume");
    expect((await claimNext(died)).action).toBe("claimed");
  });

  test("the window starts after a long configured worker exit deadline", async () => {
    const died = await strandedRecovery({
      closedSecondsAgo: windowSeconds + 60,
      wakeDeliveredSecondsAgo: 1_200,
      workerDeath: true,
    });
    expect(await repairAllExpiring(peekSessionWork, 3_600_000)).toBe(0);
    expect((await wakeOf(died.sessionId)).pending).toBe(true);
    expect((await claimNext(died)).action).toBe("claimed");
  });

  test("an expired worker loss with open requests is reconciled, then stopped at claim", async () => {
    const died = await strandedRecovery({
      closedSecondsAgo: windowSeconds + 60,
      wakeDeliveredSecondsAgo: 1_200,
      workerDeath: true,
    });
    // Its dead worker's requests still need the woken reconciliation.
    const reconciling = async () => ({ kind: "cancellation-wait" });
    expect(await repairAllExpiring(reconciling)).toBe(0);
    expect((await wakeOf(died.sessionId)).pending).toBe(true);
    expect(await claimNext(died)).toEqual({ action: "unclaimed", reason: "no-work" });
    expect(await attemptCount(died.sessionId)).toBe(1);
    await stoppedAsWorkerLost(died.sessionId);
  });

  test("without expiry the repair still wakes an old worker loss", async () => {
    const died = await strandedRecovery({
      closedSecondsAgo: windowSeconds + 60,
      wakeDeliveredSecondsAgo: 1_200,
      workerDeath: true,
    });
    await repairAll();
    expect((await wakeOf(died.sessionId)).pending).toBe(true);
  });

  test("a worker death waiting on its own blocker is not woken again and again", async () => {
    // The blocker's own clearing wakes it; a repair wake would do nothing.
    const died = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
      workerDeath: true,
    });
    const waiting = async () => ({ kind: "sandbox-lifecycle-wait" });
    expect(await discovered(died.sessionId)).toBe(true);
    let cursor = null;
    do {
      const lap = await repairMissingQuiescenceReceiptWakesWith(waiting, client.db, 100, cursor);
      expect(lap.failed).toBe(0);
      cursor = lap.cursor;
    } while (cursor);
    expect((await wakeOf(died.sessionId)).pending).toBe(false);

    // An interrupted attempt's missing receipt is still reconciled whatever
    // the peek says.
    const interrupted = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
    });
    cursor = null;
    do {
      const lap = await repairMissingQuiescenceReceiptWakesWith(waiting, client.db, 100, cursor);
      expect(lap.failed).toBe(0);
      cursor = lap.cursor;
    } while (cursor);
    expect((await wakeOf(interrupted.sessionId)).pending).toBe(true);
  });

  test("Pause-parked turns leave discovery and return after Resume", async () => {
    const parked = await parkedUnderPause();
    expect(await discovered(parked.sessionId)).toBe(false);
    await repairAll();
    expect((await wakeOf(parked.sessionId)).pending).toBe(false);
    expect(await statusOf(parked.sessionId)).toEqual({
      session_status: "idle",
      turn_status: "recovering",
    });

    // Resume commits its own wake for the preserved turn.
    await sessionControl(parked, "resume");
    expect((await wakeOf(parked.sessionId)).pending).toBe(true);
    expect((await peekSessionWork(client.db, parked.workspaceId, parked.sessionId)).kind).toBe(
      "runnable",
    );
    // If that wake is delivered but lost, ordinary rediscovery repairs it.
    await ageDeliveredWake(parked.sessionId);
    expect(await discovered(parked.sessionId)).toBe(true);
    await repairAll();
    expect(await wakeOf(parked.sessionId)).toEqual({
      pending: true,
      reason: "turn_recovery_repair",
    });
  });

  test("ancestor and workspace Pause park descendants with the override algebra", async () => {
    const child = await parkedUnderPause();
    // Selected Resume on the child advances its subtree override.
    await sessionControl(child, "resume");
    await ageDeliveredWake(child.sessionId);
    const parent = await createSession(client.db, {
      accountId: child.accountId,
      workspaceId: child.workspaceId,
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none" as const,
      initialMessage: "parent",
    });
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set parent_session_id = ${parent.id}, root_session_id = ${parent.id}
        where id = ${child.sessionId}`;
    });
    expect(await discovered(child.sessionId)).toBe(true);
    // A newer ancestor Pause is not defeated by the child's older override.
    await sessionControl({ ...child, sessionId: parent.id }, "pause");
    await ageDeliveredWake(child.sessionId);
    expect(await discovered(child.sessionId)).toBe(false);
    await sessionControl({ ...child, sessionId: parent.id }, "resume");
    await ageDeliveredWake(child.sessionId);
    expect(await discovered(child.sessionId)).toBe(true);

    await withWorkspaceSessionActivityRls(client.db, child.workspaceId, (db) =>
      db.transaction((tx) =>
        mutateWorkspaceControlInTransaction(tx as unknown as typeof db, {
          accountId: child.accountId,
          workspaceId: child.workspaceId,
          actor: { type: "human", subjectId: child.subjectId },
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    await ageDeliveredWake(child.sessionId);
    expect(await discovered(child.sessionId)).toBe(false);
  });

  test("admission blocks and sandbox setup markers are durable waits, not lost wakes", async () => {
    // A worker death without a receipt waits on them the same way.
    const died = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
      workerDeath: true,
    });
    const [diedTurn] = await shared.admin<{ id: string }[]>`
      select active_turn_id::text as id from sessions where id = ${died.sessionId}`;
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update session_turns
        set metadata = coalesce(metadata, '{}'::jsonb) || ${tx.json({
          sandboxSetupOutcomeUnknown: {
            version: 1,
            turnId: diedTurn!.id,
            attemptId: died.attemptId,
            reason: "sandbox_command_start_outcome_unknown",
          },
        })}
        where id = ${diedTurn!.id}`;
    });
    expect((await peekSessionWork(client.db, died.workspaceId, died.sessionId)).kind).toBe(
      "admission-blocked",
    );
    expect(await discovered(died.sessionId)).toBe(false);

    const blocked = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
      quiesce: true,
    });
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set status = 'requires_action', admission_block = ${tx.json({
        reason: "database_claim_rejected",
        sqlState: null,
        retryPolicy: "explicit_recheck",
        blockedAt: new Date().toISOString(),
        attemptId: crypto.randomUUID(),
        fence: { lastSequence: 1, controlVersion: 1 },
        previousStatus: "recovering",
      })} where id = ${blocked.sessionId}`;
    });
    expect(await discovered(blocked.sessionId)).toBe(false);

    const markers = {
      sandboxSetupOutcomeUnknown: (turnId: string, attemptId: string) => ({
        version: 1,
        turnId,
        attemptId,
        reason: "sandbox_command_start_outcome_unknown",
      }),
      sandboxSetupRecoveryExhausted: (turnId: string, attemptId: string) => ({
        version: 1,
        turnId,
        attemptId,
        reason: "sandbox_command_start_recovery_exhausted",
        setupOutcome: "not_started",
        providerRecoveryCount: 5,
      }),
    };
    for (const [key, marker] of Object.entries(markers)) {
      const waiting = await strandedRecovery({
        closedSecondsAgo: 300,
        wakeDeliveredSecondsAgo: 1_200,
        quiesce: true,
      });
      const [turn] = await shared.admin<{ id: string }[]>`
        select active_turn_id::text as id from sessions where id = ${waiting.sessionId}`;
      await shared.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update session_turns
          set metadata = coalesce(metadata, '{}'::jsonb) || ${tx.json({
            [key]: marker(turn!.id, waiting.attemptId),
          })}
          where id = ${turn!.id}`;
      });
      expect((await peekSessionWork(client.db, waiting.workspaceId, waiting.sessionId)).kind).toBe(
        "admission-blocked",
      );
      expect(await discovered(waiting.sessionId)).toBe(false);
      // A malformed marker does not block admission, so it stays discoverable.
      await shared.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update session_turns set metadata = jsonb_set(metadata, ${[key, "attemptId"]}::text[], '""')
          where id = ${turn!.id}`;
      });
      expect((await peekSessionWork(client.db, waiting.workspaceId, waiting.sessionId)).kind).toBe(
        "runnable",
      );
      expect(await discovered(waiting.sessionId)).toBe(true);
    }
  });

  test("the inventory is the dispatcher's private capability", async () => {
    const [posture] = await shared.admin<
      { same_owner: boolean; definer: boolean; public_execute: boolean }[]
    >`
      select repair.proowner = dispatcher.proowner as same_owner,
        repair.prosecdef as definer,
        has_function_privilege('public', repair.oid, 'EXECUTE') as public_execute
      from pg_proc repair, pg_proc dispatcher
      where repair.oid = 'opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure
        and dispatcher.oid = 'opengeni_private.claim_session_workflow_wakes(integer)'::regprocedure
    `;
    expect(posture).toEqual({ same_owner: true, definer: true, public_execute: false });
  });

  test("latest-attempt inventory uses the existing exact ownership key", async () => {
    const waiting = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
      quiesce: true,
    });
    const [definition] = await shared.admin<{ body: string; owner: string }[]>`
      select p.prosrc as body, r.rolname as owner
      from pg_proc p join pg_roles r on r.oid=p.proowner
      where p.oid='opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure`;
    const match = definition!.body.match(/RETURN QUERY\s+([\s\S]*?LIMIT p_limit);/);
    if (!match) throw new Error("Unexpected inventory definition");
    const candidate = match[1]!
      .replace(/\bp_limit\b/g, "$1")
      .replace(/\bp_after_workspace_id\b/g, "$2")
      .replace(/\bp_after_session_id\b/g, "$3");
    const predicate = "latest.account_id = session.account_id AND ";
    expect(candidate.split(predicate)).toHaveLength(2);
    const baseline = candidate.replace(predicate, "");

    // Valid historical identities, inserted administratively to keep fixture
    // setup bounded rather than executing thousands of unrelated agent turns.
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role=replica`;
      await tx`
        with historical_turns as (
          insert into session_turns
          select (jsonb_populate_record(null::session_turns, to_jsonb(seed_turn) ||
            jsonb_build_object('id',gen_random_uuid(),'position',n,
              'status','completed','active_attempt_id',null,'finished_at',now()))).*
          from session_turns seed_turn cross join generate_series(1,1000) n
          where seed_turn.id=(select active_turn_id from sessions where id=${waiting.sessionId})
          returning id
        )
        insert into session_turn_attempts
        select (jsonb_populate_record(null::session_turn_attempts, to_jsonb(seed_attempt) ||
          jsonb_build_object('id',gen_random_uuid(),'turn_id',historical_turns.id,
            'execution_generation',generation,'temporal_workflow_run_id',gen_random_uuid()::text,
            'temporal_activity_id',gen_random_uuid()::text))).*
        from session_turn_attempts seed_attempt cross join historical_turns cross join generate_series(1,10) generation
        where seed_attempt.id=${waiting.attemptId}`;
    });
    await shared.admin`analyze session_turn_attempts`;
    await shared.admin`analyze session_turns`;
    await shared.admin`analyze sessions`;

    const measurements: unknown[] = [];
    await shared.admin.begin(async (tx) => {
      await tx.unsafe(`set local role "${definition!.owner.replaceAll('"', '""')}"`);
      await tx.unsafe(`prepare repair_old(integer,uuid,uuid) as ${baseline}`);
      await tx.unsafe(`prepare repair_new(integer,uuid,uuid) as ${candidate}`);
      for (const mode of ["force_custom_plan", "force_generic_plan"]) {
        await tx.unsafe(`set local plan_cache_mode=${mode}`);
        const before = await tx.unsafe("execute repair_old(100,null,null)");
        const after = await tx.unsafe("execute repair_new(100,null,null)");
        expect(Array.from(after)).toEqual(Array.from(before));
        expect(after.some((row) => row.candidate_session_id === waiting.sessionId)).toBe(true);
        const plans = [];
        for (const side of ["old", "new"]) {
          const [row] = await tx.unsafe(
            `explain (analyze,buffers,format json) execute repair_${side}(100,null,null)`,
          );
          plans.push(row!["QUERY PLAN"][0]);
        }
        type PlanNode = {
          Plans?: PlanNode[];
          "Relation Name"?: string;
          "Index Name"?: string;
          "Index Cond"?: string;
          "Shared Hit Blocks": number;
          "Shared Read Blocks": number;
        };
        const nodes = (plan: PlanNode): PlanNode[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];
        const oldScan = nodes(plans[0].Plan).find(
          (node) => node["Relation Name"] === "session_turn_attempts",
        )!;
        const newScan = nodes(plans[1].Plan).find(
          (node) => node["Relation Name"] === "session_turn_attempts",
        )!;
        expect(newScan["Index Name"]).toBe("session_turn_attempts_human_input_owner_uq");
        expect(newScan["Index Cond"]).toContain("account_id = session.account_id");
        expect(newScan["Index Cond"]).toContain("turn_id = turn.id");
        expect(newScan["Shared Hit Blocks"] + newScan["Shared Read Blocks"]).toBeLessThan(
          (oldScan["Shared Hit Blocks"] + oldScan["Shared Read Blocks"]) / 2,
        );
        measurements.push({
          mode,
          oldScan,
          newScan,
          oldMs: plans[0]["Execution Time"],
          newMs: plans[1]["Execution Time"],
        });
      }
      await tx.unsafe("deallocate repair_old");
      await tx.unsafe("deallocate repair_new");
    });
    if (process.env.OPENGENI_BENCH_RECOVERY_PLAN === "1") console.log(JSON.stringify(measurements));
  }, 60_000);

  test("owner-key, quiet-window, wake-claim and worker-death migrations change only their part and preserve routine authority on replay", async () => {
    const QUIET_WINDOW_1014 = "wake.updated_at < now() - interval '10 minutes'";
    // 1724 adds only worker-death closures: to the recoverable outcomes, and
    // to the pause and blocker filters a quiesced turn already passes.
    const WORKER_DEATH_1724: Array<[string, string]> = [
      [
        "attempt.outcome IN ('interrupted_recoverable', 'lease_lost_recoverable')",
        "attempt.outcome = 'interrupted_recoverable'",
      ],
      [
        "AS quiesced,\n            attempt.outcome = 'lease_lost_recoverable' AS worker_death,\n",
        "AS quiesced,\n",
      ],
      [
        "WHERE (candidate.quiesced OR candidate.worker_death)\n              AND path_row.workspace_id",
        "WHERE candidate.quiesced AND path_row.workspace_id",
      ],
      [
        "OR (candidate.quiesced OR candidate.worker_death) AND EXISTS (",
        "OR candidate.quiesced AND EXISTS (",
      ],
      [
        "        -- A worker death passes the same pause and blocker filters as a\n" +
          "        -- quiesced turn: its wake is useful only to park it under Pause or\n" +
          "        -- to admit it; a blocked one is woken by its blocker's clearing.\n" +
          "        WHERE (NOT candidate.quiesced AND NOT candidate.worker_death)",
        "        WHERE NOT candidate.quiesced",
      ],
    ];
    const withoutWorkerDeath = (body: string) => {
      for (const [added, previous] of WORKER_DEATH_1724) {
        expect(body.split(added)).toHaveLength(2);
        body = body.replace(added, previous);
      }
      expect(body).not.toContain("worker_death");
      return body;
    };
    const QUIET_WINDOW_1239 = "wake.updated_at < now() - interval '2 minutes'";
    // 1677 adds only the call's 'wakes' maintenance claim around the query.
    const WAKE_CLAIM_1677 = [
      "\n    DECLARE capability_id uuid := gen_random_uuid();",
      "\n      INSERT INTO opengeni_private.maintenance_claim_capabilities VALUES" +
        "\n        (capability_id, pg_backend_pid(), pg_current_xact_id(), 'wakes');",
      "\n      DELETE FROM opengeni_private.maintenance_claim_capabilities claim WHERE claim.id = capability_id;",
    ];
    const withoutWakeClaim = (body: string) => {
      for (const line of WAKE_CLAIM_1677) {
        expect(body.split(line)).toHaveLength(2);
        body = body.replace(line, "");
      }
      return body;
    };
    // 1693 then opens that claim only when row security applies to the owner.
    const CLAIM_GUARD_1693: [string, string][] = [
      [
        "\n      IF claim_needed THEN" +
          "\n        INSERT INTO opengeni_private.maintenance_claim_capabilities VALUES" +
          "\n          (capability_id, pg_backend_pid(), pg_current_xact_id(), 'wakes');" +
          "\n      END IF;",
        WAKE_CLAIM_1677[1]!,
      ],
      [
        "\n      IF claim_needed THEN" +
          "\n        DELETE FROM opengeni_private.maintenance_claim_capabilities claim WHERE claim.id = capability_id;" +
          "\n      END IF;",
        WAKE_CLAIM_1677[2]!,
      ],
    ];
    const CLAIM_NEEDED_1693 = /\n {6}claim_needed constant boolean :=[\s\S]*?;(?=\n {4}BEGIN)/;
    const withoutClaimGuard = (body: string) => {
      for (const [guarded, plain] of CLAIM_GUARD_1693) {
        expect(body.split(guarded)).toHaveLength(2);
        body = body.replace(guarded, plain);
      }
      expect(body).toMatch(CLAIM_NEEDED_1693);
      return body.replace(CLAIM_NEEDED_1693, "");
    };
    expect(QUIESCENCE_REPAIR_WAKE_QUIET_SECONDS).toBe(120);
    const baseline = await readFile(
      new URL("../drizzle/0977_baseline_01.sql", import.meta.url),
      "utf8",
    );
    const original = baseline.match(
      /CREATE FUNCTION opengeni_private\.list_quiescence_receipt_wake_repairs_v1\([\s\S]*?\$\$;/,
    )?.[0];
    if (!original) throw new Error("Missing original inventory routine");
    const migration = await readFile(
      new URL("../drizzle/1014_quiescence_repair_attempt_owner_key.sql", import.meta.url),
      "utf8",
    );
    const quietWindowMigration = await readFile(
      new URL("../drizzle/1260_quiescence_repair_wake_quiet_window.sql", import.meta.url),
      "utf8",
    );
    const wakeClaimMigration = await readFile(
      new URL("../drizzle/1677_wake_repair_inventory_owner_rls.sql", import.meta.url),
      "utf8",
    );
    const claimGuardMigration = await readFile(
      new URL("../drizzle/1693_wake_repair_inventory_claim_guard.sql", import.meta.url),
      "utf8",
    );
    const workerDeathMigration = await readFile(
      new URL(
        "../drizzle/1724_meeting_summary_owner_authority_and_worker_death_repair.sql",
        import.meta.url,
      ),
      "utf8",
    );
    // 1867 then names this routine's types by schema, and nothing else.
    const qualifiedTypesMigration = await readFile(
      new URL("../drizzle/1867_owner_definer_bodies_name_types_by_schema.sql", import.meta.url),
      "utf8",
    );
    // 1931 then lists pg_temp last on its search path.
    const pinMigration = await readFile(
      new URL("../drizzle/1931_owner_routines_catalog_path_temp_last.sql", import.meta.url),
      "utf8",
    );
    const QUALIFIED_TYPES_1867 = [
      ...qualifiedTypesMigration.matchAll(
        /^ {4}\['opengeni_private\.list_quiescence_receipt_wake_repairs_v1\(integer,uuid,uuid\)', '([^']+)', '([^']+)', '(\d+)'\],?$/gm,
      ),
    ].map((match) => ({ unqualified: match[1]!, qualified: match[2]!, count: Number(match[3]) }));
    expect(QUALIFIED_TYPES_1867.length).toBeGreaterThan(0);
    const withoutQualifiedTypes = (body: string) => {
      for (const { unqualified, qualified, count } of QUALIFIED_TYPES_1867) {
        expect(body.split(qualified)).toHaveLength(count + 1);
        body = body.replaceAll(qualified, unqualified);
      }
      return body;
    };
    await shared.admin.begin(async (tx) => {
      const [scope] = await tx<{ schema: string }[]>`select current_schema() as schema`;
      const schema = `"${scope!.schema.replaceAll('"', '""')}"`;
      // Replaying a historical CREATE OR REPLACE resets the routine's settings
      // to its search path, dropping 1671's plan reuse setting; authority is
      // the search path among them. That path is exactly `pg_catalog` until
      // 1931 lists pg_temp last on it.
      const readPosture = async () => [
        ...(await tx`
        select proowner, proacl::text, prosecdef, provolatile,
          array(select setting from unnest(proconfig) setting
            where setting like 'search_path=%') as proconfig,
          proargtypes::text, proallargtypes::text, proargmodes, proargnames, prorettype
        from pg_proc where oid='opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure`),
      ];
      const initialPosture = await readPosture();
      expect(initialPosture.map((row) => row.proconfig)).toEqual([
        ["search_path=pg_catalog, pg_temp"],
      ]);
      const replayedPosture = initialPosture.map((row) => ({
        ...row,
        proconfig: ["search_path=pg_catalog"],
      }));
      const latest = await tx<{ body: string }[]>`
        select prosrc as body from pg_proc
        where oid='opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure`;
      // The body each earlier migration's replay is compared with.
      const installed = [{ body: withoutWorkerDeath(withoutQualifiedTypes(latest[0]!.body)) }];
      const originalSql = original
        .replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION")
        .replaceAll('"{{schema}}"', schema)
        .replaceAll("{{schema}}", scope!.schema);
      await tx.unsafe(originalSql);
      const [old] = await tx<{ body: string }[]>`
        select prosrc as body from pg_proc
        where oid='opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure`;
      expect(
        withoutWakeClaim(withoutClaimGuard(installed[0]!.body))
          .replace("latest.account_id = session.account_id AND ", "")
          .replace(QUIET_WINDOW_1239, QUIET_WINDOW_1014)
          .trim(),
      ).toBe(old!.body.trim());
      expect(await readPosture()).toEqual(replayedPosture);
      const oldRows =
        await tx`select * from opengeni_private.list_quiescence_receipt_wake_repairs_v1(100,null,null)`;
      await tx.unsafe(migration);
      expect(await readPosture()).toEqual(replayedPosture);
      expect(
        await tx`select * from opengeni_private.list_quiescence_receipt_wake_repairs_v1(100,null,null)`,
      ).toEqual(oldRows);
      await tx.unsafe(migration);
      expect(await readPosture()).toEqual(replayedPosture);
      expect(
        await tx`select * from opengeni_private.list_quiescence_receipt_wake_repairs_v1(100,null,null)`,
      ).toEqual(oldRows);
      const constraints = await tx`
        select conname, convalidated, condeferrable, pg_get_constraintdef(oid) as definition
        from pg_constraint where conrelid in ('sessions'::regclass, 'session_turn_attempts'::regclass)
          and conname in ('sessions_workspace_account_fk', 'session_turn_attempts_workspace_account_fk')
        order by conname`;
      expect(constraints).toHaveLength(2);
      for (const constraint of constraints) {
        expect(constraint.convalidated).toBe(true);
        expect(constraint.condeferrable).toBe(false);
        expect(constraint.definition).toContain("FOREIGN KEY (workspace_id, account_id)");
        expect(constraint.definition).toContain("REFERENCES workspaces(id, account_id)");
      }

      // 1260 then changes only the quiet window, idempotently, keeping the
      // routine's owner, grants and signature.
      const [ownerKey] = await tx<{ body: string }[]>`
        select prosrc as body from pg_proc
        where oid='opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure`;
      expect(ownerKey!.body.split(QUIET_WINDOW_1014)).toHaveLength(2);
      for (let replay = 0; replay < 2; replay++) {
        await tx.unsafe(quietWindowMigration);
        expect(await readPosture()).toEqual(replayedPosture);
        const [current] = await tx<{ body: string }[]>`
          select prosrc as body from pg_proc
          where oid='opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure`;
        expect(current!.body).toBe(withoutWakeClaim(withoutClaimGuard(installed[0]!.body)));
        expect(current!.body).toBe(ownerKey!.body.replace(QUIET_WINDOW_1014, QUIET_WINDOW_1239));
      }

      // 1677 then adds only the call's maintenance claim, idempotently, with
      // the same answer, owner, grants and signature.
      const quietRows =
        await tx`select * from opengeni_private.list_quiescence_receipt_wake_repairs_v1(100,null,null)`;
      for (let replay = 0; replay < 2; replay++) {
        await tx.unsafe(wakeClaimMigration);
        expect(await readPosture()).toEqual(replayedPosture);
        const [current] = await tx<{ body: string }[]>`
          select prosrc as body from pg_proc
          where oid='opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure`;
        expect(current!.body).toBe(withoutClaimGuard(installed[0]!.body));
        expect(
          await tx`select * from opengeni_private.list_quiescence_receipt_wake_repairs_v1(100,null,null)`,
        ).toEqual(quietRows);
      }

      // 1693 then guards that claim, idempotently, with the same answer,
      // owner, grants and signature.
      for (let replay = 0; replay < 2; replay++) {
        await tx.unsafe(claimGuardMigration);
        expect(await readPosture()).toEqual(replayedPosture);
        const [current] = await tx<{ body: string }[]>`
          select prosrc as body from pg_proc
          where oid='opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure`;
        expect(current!.body).toBe(installed[0]!.body);
        expect(
          await tx`select * from opengeni_private.list_quiescence_receipt_wake_repairs_v1(100,null,null)`,
        ).toEqual(quietRows);
      }

      // 1724 then widens only the outcome filter, idempotently, keeping the
      // owner, grants and signature.
      for (let replay = 0; replay < 2; replay++) {
        await tx.unsafe(workerDeathMigration);
        expect(await readPosture()).toEqual(replayedPosture);
        const [current] = await tx<{ body: string }[]>`
          select prosrc as body from pg_proc
          where oid='opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure`;
        expect(current!.body).toBe(withoutQualifiedTypes(latest[0]!.body));
      }

      // 1867 then names its types by schema, idempotently, keeping the owner,
      // grants, signature and search path.
      for (let replay = 0; replay < 2; replay++) {
        await tx.unsafe(qualifiedTypesMigration);
        expect(await readPosture()).toEqual(replayedPosture);
        const [current] = await tx<{ body: string }[]>`
          select prosrc as body from pg_proc
          where oid='opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure`;
        expect(current!.body).toBe(latest[0]!.body);
      }

      // 1931 then lists pg_temp last on its path, idempotently, and changes
      // nothing else.
      for (let replay = 0; replay < 2; replay++) {
        await tx.unsafe(pinMigration);
        expect(await readPosture()).toEqual(initialPosture);
        const [current] = await tx<{ body: string }[]>`
          select prosrc as body from pg_proc
          where oid='opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure`;
        expect(current!.body).toBe(latest[0]!.body);
      }
    });
  });
});
