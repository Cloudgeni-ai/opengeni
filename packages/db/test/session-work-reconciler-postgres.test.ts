import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  acceptSessionApprovalDecision,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getSessionAttemptActivityRef,
  initializeSessionStartAtomically,
  markSessionAttemptQuiesced,
  markSessionWorkflowWakeDelivered,
  mutateWorkspaceControlInTransaction,
  peekSessionWork,
  SESSION_WORK_RECONCILE_CLOSE_GRACE_SECONDS,
  SESSION_WORK_RECONCILE_WAKE_QUIET_SECONDS,
  reconcileSessionAttemptQuiescence,
  recoverSessionDispatch,
  reconcileSessionWork,
  requestSessionCompaction,
  requestSessionTurnRecovery,
  saveRunState,
  mutateSessionControlInTransaction,
  sessionHasWork,
  stopExpiredWorkerLoss,
  stopStrandedBeforeCutover,
  WORKER_LOST_STOPPED_ERROR,
  workerLossResumeWindowMs,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectSessionActivityRls,
} from "../src/index";
import { enqueueSessionTurnForTest } from "../src/session-turn-fixtures";
import {
  classifySessionWorkReconcileFailure,
  reconcileSessionWorkWith,
} from "../src/session-work-reconciler";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-work-reconciler");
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
    const lap = await reconcileSessionWork(client.db, 100, cursor);
    expect(lap.failed).toBe(0);
    cursor = lap.cursor;
  } while (cursor);
}

/** Whether the deployment-wide inventory currently discovers this session:
 * this release's session-work inventory, or, with `previousRelease`, what the
 * previous release's call (which does not select it) receives. */
async function discovered(sessionId: string, options: { previousRelease?: boolean } = {}) {
  let after: { workspaceId: string; sessionId: string } | null = null;
  for (;;) {
    const page: { workspaceId: string; sessionId: string } | null = after;
    const rows: { workspace_id: string; session_id: string }[] = await shared.admin.begin(
      async (tx) => {
        if (!options.previousRelease) {
          await tx`select set_config('opengeni.session_work_inventory', 'v2', true)`;
        }
        return await tx<{ workspace_id: string; session_id: string }[]>`
          select workspace_id::text, session_id::text
          from opengeni_private.list_quiescence_receipt_wake_repairs_v1(
            100, ${page?.workspaceId ?? null}::uuid, ${page?.sessionId ?? null}::uuid)
        `;
      },
    );
    if (rows.some((row) => row.session_id === sessionId)) return true;
    if (rows.length < 100) return false;
    const last = rows.at(-1)!;
    after = { workspaceId: last.workspace_id, sessionId: last.session_id };
  }
}

/** What the one definition says this session has to do, or null. */
async function workOf(target: { workspaceId: string; sessionId: string }) {
  return await sessionHasWork(client.db, target.workspaceId, target.sessionId);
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

describe("session-work reconciler", () => {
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
    const hasWork = async (db: Parameters<typeof sessionHasWork>[0], ws: string, id: string) => {
      if (id === failing.sessionId) {
        const driver = Object.assign(new Error(secret), { name: "PostgresError", code: "40P01" });
        throw Object.assign(new Error(secret, { cause: driver }), { name: "DrizzleQueryError" });
      }
      if (id === busy.sessionId) {
        throw Object.assign(new Error(secret), { name: "PostgresError", code: "55P03" });
      }
      return await sessionHasWork(db, ws, id);
    };
    const failures = [];
    let cursor = null;
    do {
      const lap = await reconcileSessionWorkWith(hasWork, client.db, 100, cursor);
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
    expect(classifySessionWorkReconcileFailure(new TypeError("row 42 value"))).toEqual({
      errorName: "TypeError",
      sqlState: null,
      sqlStateClass: null,
    });
    const named = Object.assign(new Error("x"), { name: "name with data@example.com" });
    expect(classifySessionWorkReconcileFailure(named).errorName).toBe("Error");
    expect(classifySessionWorkReconcileFailure({ code: "23505" })).toEqual({
      errorName: "NonError",
      sqlState: "23505",
      sqlStateClass: "23",
    });
    // Node transport codes are not SQLSTATEs, even five-character ones.
    for (const code of ["ECONNRESET", "EPIPE"]) {
      expect(
        classifySessionWorkReconcileFailure(Object.assign(new Error("x"), { code })).sqlState,
      ).toBeNull();
    }
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    expect(classifySessionWorkReconcileFailure(cyclic).sqlState).toBeNull();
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
      reason: "session_work_reconcile:control_settlement",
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
      set updated_at = now() - make_interval(secs => ${SESSION_WORK_RECONCILE_WAKE_QUIET_SECONDS + 5})
      where session_id = ${stranded.sessionId}
    `;
    await repairAll();
    expect((await wakeOf(stranded.sessionId)).pending).toBe(true);
  });

  // The unlocked precheck still takes the shared workspace-control lock. A
  // Pause or Resume holding it exclusively must cost that one session a lap,
  // not stall the deployment-wide reconciler behind it.
  test("a busy workspace-control lock skips its session instead of stalling the lap", async () => {
    const busy = await strandedRecovery({ closedSecondsAgo: 300, wakeDeliveredSecondsAgo: 1_200 });
    const other = await strandedRecovery({ closedSecondsAgo: 300, wakeDeliveredSecondsAgo: 1_200 });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = shared.admin.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${`workspace-control:${busy.workspaceId}`}, 0))`;
      locked();
      await released;
    });
    try {
      await holding;
      const started = Date.now();
      await repairAll();
      expect(Date.now() - started).toBeLessThan(5_000);
      expect((await wakeOf(busy.sessionId)).pending).toBe(false);
      expect((await wakeOf(other.sessionId)).pending).toBe(true);
    } finally {
      release();
      await holder;
    }
    await repairAll();
    expect((await wakeOf(busy.sessionId)).pending).toBe(true);
  });

  // A page probes candidates in cursor order and stops at its limit. Before,
  // every page probed every remaining discovered session and only then kept
  // the first ones, so a sweep of a large backlog probed it once per page.
  test("an inventory page probes only up to its limit", async () => {
    for (let index = 0; index < 40; index += 1) {
      await strandedRecovery({ closedSecondsAgo: 300, wakeDeliveredSecondsAgo: 1_200 });
    }
    const buffers = async (limit: number) => {
      // The fewest of three calls: the first one on a connection also plans.
      let fewest = Number.POSITIVE_INFINITY;
      for (let call = 0; call < 3; call += 1) {
        const [row] = await shared.admin.begin(async (tx) => {
          await tx`select set_config('opengeni.session_work_inventory', 'v2', true)`;
          return await tx.unsafe<
            {
              "QUERY PLAN": {
                Plan: { "Shared Hit Blocks": number; "Shared Read Blocks": number };
              }[];
            }[]
          >(`explain (analyze, buffers, timing off, format json)
            select count(*) from opengeni_private.list_quiescence_receipt_wake_repairs_v1(${limit}, null, null)`);
        });
        const plan = row!["QUERY PLAN"][0]!.Plan;
        fewest = Math.min(fewest, plan["Shared Hit Blocks"] + plan["Shared Read Blocks"]);
      }
      return fewest;
    };
    const one = await buffers(1);
    const forty = await buffers(40);
    // Locally 27 and 300 buffers; before, a one-row page read 300 as well.
    expect({ one, forty, bounded: one * 2 < forty }).toEqual({ one, forty, bounded: true });
  }, 120_000);

  test("inventory and scoped recheck share the exported close grace and quiet window", async () => {
    // apps/worker's recovery-repair alert test bounds these constants against
    // OpenGeniSessionRecoveryBacklogStale; the SQL must honor exactly them.
    const grace = SESSION_WORK_RECONCILE_CLOSE_GRACE_SECONDS;
    const quiet = SESSION_WORK_RECONCILE_WAKE_QUIET_SECONDS;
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
        reason: quiesce
          ? "session_work_reconcile:active_turn"
          : "session_work_reconcile:control_settlement",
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

  // Only this release selects the session-work inventory (by a transaction
  // setting). The previous release's quiescence repair calls the same routine
  // while the deployment rolls and keeps exactly its original candidates.
  test("the previous release's call keeps its original inventory while the deployment rolls", async () => {
    const recovery = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
      quiesce: true,
    });
    const newSession = () =>
      createSession(client.db, {
        accountId: recovery.accountId,
        workspaceId: recovery.workspaceId,
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium" as const,
        latencyMode: "standard" as const,
        sandboxBackend: "none" as const,
        initialMessage: "idle",
      });
    const idle = await newSession();
    await shared.admin`insert into session_goals
      (account_id, workspace_id, session_id, text, status, continuation_wake_revision)
      values (${recovery.accountId}, ${recovery.workspaceId}, ${idle.id}, 'armed', 'active', 1)`;
    const compaction = await newSession();
    await requestSessionCompaction(client.db, recovery.workspaceId, compaction.id);
    await shared.admin`update session_workflow_wake_outbox
      set delivered_revision = wake_revision, updated_at = now() - interval '20 minutes'
      where session_id = ${compaction.id}`;
    expect(await discovered(recovery.sessionId)).toBe(true);
    expect(await discovered(recovery.sessionId, { previousRelease: true })).toBe(true);
    expect(await discovered(compaction.id)).toBe(true);
    expect(await discovered(compaction.id, { previousRelease: true })).toBe(false);
    expect(await discovered(idle.id)).toBe(true);
    expect(await discovered(idle.id, { previousRelease: true })).toBe(false);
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
      reason: "session_work_reconcile:active_turn",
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
      reason: "session_work_reconcile:control_settlement",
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
      reason: "session_work_reconcile:control_settlement",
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
    hasWork: Parameters<typeof reconcileSessionWorkWith>[0] = sessionHasWork,
    processExitDeadlineMs = EXIT_DEADLINE_MS,
  ) {
    let cursor = null;
    let stopped = 0;
    do {
      const lap = await reconcileSessionWorkWith(hasWork, client.db, 100, cursor, {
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
    await enqueueSessionTurnForTest(client.db, {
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
    // The stopped turn is no longer work; the person's message is, so a lost
    // wake for it would be repaired too.
    expect(await workOf(died)).toBe("prompt");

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
    expect(await repairAllExpiring(sessionHasWork, 3_600_000)).toBe(0);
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
    const reconciling = async () => "control_settlement" as const;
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
    const waiting = async () => null;
    expect(await discovered(died.sessionId)).toBe(true);
    let cursor = null;
    do {
      const lap = await reconcileSessionWorkWith(waiting, client.db, 100, cursor);
      expect(lap.failed).toBe(0);
      cursor = lap.cursor;
    } while (cursor);
    expect((await wakeOf(died.sessionId)).pending).toBe(false);
  });

  /** Move a session's whole history to before the session-work cutover (the
   * time the reconciler's migration ran): created, last attempt, every wake
   * and every pending input weeks earlier, as work stranded before the
   * release that ships the reconciler. */
  async function strandBeforeCutover(sessionId: string) {
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set created_at = opengeni_private.session_work_cutover_v1() - interval '30 days'
        where id = ${sessionId}`;
      await tx`update session_turn_attempts
        set started_at = opengeni_private.session_work_cutover_v1() - interval '30 days',
          closed_at = opengeni_private.session_work_cutover_v1() - interval '29 days',
          updated_at = opengeni_private.session_work_cutover_v1() - interval '29 days'
        where session_id = ${sessionId}`;
      await tx`update session_workflow_wake_outbox set delivered_revision = wake_revision,
          updated_at = opengeni_private.session_work_cutover_v1() - interval '29 days'
        where session_id = ${sessionId}`;
      await tx`update session_system_updates
        set created_at = created_at - (now() - opengeni_private.session_work_cutover_v1())
          - interval '29 days'
        where session_id = ${sessionId}`;
      await tx`update session_turns
        set created_at = created_at - (now() - opengeni_private.session_work_cutover_v1())
          - interval '29 days'
        where session_id = ${sessionId}`;
    });
  }

  /** A quiesced interrupted turn parked with an idle projection, as the
   * workflow leaves it: the shape stranded sessions have in production. */
  async function idleRecovery() {
    const stranded = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
      quiesce: true,
    });
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set status = 'idle' where id = ${stranded.sessionId}`;
    });
    return stranded;
  }

  test("a recovery stranded before the cutover is stopped, not resumed; after it, one is woken", async () => {
    const before = await idleRecovery();
    const after = await idleRecovery();
    // A message the person sent while it showed recovering, weeks ago.
    await sendMessage(before);
    await strandBeforeCutover(before.sessionId);
    expect(await workOf(before)).toBe("active_turn");
    expect(await workOf(after)).toBe("active_turn");
    // Only this release's settlement selector returns it: the inventory the
    // previous release's repair calls never does, so it cannot resume it.
    expect(await discovered(before.sessionId)).toBe(false);
    expect(await discovered(before.sessionId, { previousRelease: true })).toBe(false);
    expect(await discovered(after.sessionId, { previousRelease: true })).toBe(true);
    expect(await selectedForSettlement(before.sessionId)).toBe(true);

    await repairAll();
    // Stopped without a wake or an attempt: nothing of it runs on its own.
    expect((await wakeOf(before.sessionId)).pending).toBe(false);
    expect(await attemptCount(before.sessionId)).toBe(1);
    await stoppedAsWorkerLost(before.sessionId);
    // The person's message stays queued, visible and recallable, and is not
    // dispatched: the session is out of discovery until it is woken anew.
    expect(await workOf(before)).toBe("prompt");
    expect(await discovered(before.sessionId)).toBe(false);
    const [queued] = await shared.admin<{ status: string }[]>`
      select status from session_turns where session_id = ${before.sessionId} and prompt = 'keep going'`;
    expect(queued?.status).toBe("queued");
    await repairAll();
    expect((await wakeOf(before.sessionId)).pending).toBe(false);

    // The same stranding after the cutover is woken as before.
    expect(await wakeOf(after.sessionId)).toEqual({
      pending: true,
      reason: "session_work_reconcile:active_turn",
    });

    // A new message is new work: the session is ordinary again, so even a
    // lost wake for it is repaired, and it runs its older message first.
    await sendMessage(before);
    expect(await discovered(before.sessionId)).toBe(true);
    await repairAll();
    expect(await wakeOf(before.sessionId)).toEqual({
      pending: true,
      reason: "session_work_reconcile:prompt",
    });
    const next = await claimNext(before);
    expect(next.action).toBe("claimed");
    if (next.action === "claimed") expect(next.turn.prompt).toBe("keep going");
  });

  /** A turn requiring approval, optionally answered, as the reconciler
   * finds it once its wake was lost. */
  async function approvalTurn(answered: boolean, pausedAgain = false) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Cutover approval",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Cutover approval",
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
      initialMessage: "deploy it",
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
    if (claimed.action !== "claimed") throw new Error("fixture session not claimed");
    expect(
      await saveRunState(client.db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId: session.id,
        turnId: claimed.turn.id,
        expectedExecutionGeneration: claimed.turn.executionGeneration,
        expectedAttemptId: attemptId,
        serializedRunState: JSON.stringify({ history: [], fixture: "stale-approval" }),
        pendingApprovals: [{ id: "stale-approval" }],
      }),
    ).toBe(true);
    await applySessionTurnSettlement(client.db, workspaceId, {
      sessionId: session.id,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: claimed.turn.id,
      events: [{ type: "session.requiresAction", payload: { approvalId: "stale-approval" } }],
    });
    if (!answered) return { workspaceId, sessionId: session.id };
    const decision = await acceptSessionApprovalDecision(client.db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
      payload: { approvalId: "stale-approval", decision: "approve" },
      clientEventId: `approval-${crypto.randomUUID()}`,
    });
    expect(decision.action).toBe("accepted");
    if (pausedAgain) {
      // The answer resumed the turn, and it paused again for a second
      // approval nobody has answered yet.
      if (decision.action !== "accepted") throw new Error("approval not accepted");
      const againAttemptId = crypto.randomUUID();
      const again = await claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: againAttemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "approval", triggerEventId: decision.event.id },
      });
      if (again.action !== "claimed")
        throw new Error(`answered approval not claimed: ${JSON.stringify(again)}`);
      await applySessionTurnSettlement(client.db, workspaceId, {
        sessionId: session.id,
        turnId: again.turn.id,
        triggerEventId: again.turn.triggerEventId,
        attemptId: againAttemptId,
        turnStatus: "requires_action",
        sessionStatus: "requires_action",
        activeTurnId: again.turn.id,
        events: [{ type: "session.requiresAction", payload: { approvalId: "second-approval" } }],
      });
    }
    return { workspaceId, sessionId: session.id };
  }

  // The answer's wake is consumed only when the resume is claimed, so a
  // workflow that closes before claiming it cannot acknowledge it away.
  test("an answered approval's wake is not acknowledged before its resume is claimed", async () => {
    const { workspaceId, sessionId } = await approvalTurn(true);
    const [wake] = await shared.admin<{ account_id: string; wake_revision: number }[]>`
      select account_id::text, wake_revision::int from session_workflow_wake_outbox
      where session_id = ${sessionId}`;
    expect(
      await markSessionWorkflowWakeDelivered(client.db, {
        accountId: wake!.account_id,
        workspaceId,
        sessionId,
        temporalWorkflowId: `session-${sessionId}`,
        wakeRevision: wake!.wake_revision,
      }),
    ).toEqual({ action: "pending_admission", blocker: "pending_approval_response" });
    expect((await wakeOf(sessionId)).pending).toBe(true);
  });

  test("an approval answered before the cutover is stopped, not run", async () => {
    const { workspaceId, sessionId } = await approvalTurn(true);
    const session = { id: sessionId };
    // Answered weeks before the cutover; its wake never reached a workflow.
    await strandBeforeCutover(session.id);
    expect(await workOf({ workspaceId, sessionId: session.id })).toBe("approval");
    expect(await selectedForSettlement(session.id)).toBe(true);

    await repairAll();
    expect((await wakeOf(session.id)).pending).toBe(false);
    expect(await attemptCount(session.id)).toBe(1);
    await stoppedAsWorkerLost(session.id);
    expect(await workOf({ workspaceId, sessionId: session.id })).toBeNull();
    expect(await selectedForSettlement(session.id)).toBe(false);
  });

  // Nothing would run it, so the cutover has nothing to settle: it is never
  // selected, rather than rechecked under the session locks on every lap.
  test("an approval still unanswered at the cutover is not selected, and keeps waiting", async () => {
    const { workspaceId, sessionId } = await approvalTurn(false);
    await strandBeforeCutover(sessionId);
    expect(await workOf({ workspaceId, sessionId })).toBeNull();
    expect(await selectedForSettlement(sessionId)).toBe(false);
    await repairAll();
    expect((await wakeOf(sessionId)).pending).toBe(false);
    expect(await statusOf(sessionId)).toEqual({
      session_status: "requires_action",
      turn_status: "requires_action",
    });
    expect(await expiryMarker(sessionId)).toBeNull();
  });

  test("a second approval still unanswered at the cutover is not cancelled by the first one's answer", async () => {
    const { workspaceId, sessionId } = await approvalTurn(true, true);
    await strandBeforeCutover(sessionId);
    expect(await workOf({ workspaceId, sessionId })).toBeNull();
    expect(await selectedForSettlement(sessionId)).toBe(false);
    await repairAll();
    expect(await statusOf(sessionId)).toEqual({
      session_status: "requires_action",
      turn_status: "requires_action",
    });
    expect(await expiryMarker(sessionId)).toBeNull();
  });

  test("a stop that fails leaves the stranded turn selected, and the next lap stops it", async () => {
    const failing = await idleRecovery();
    await strandBeforeCutover(failing.sessionId);
    expect(await selectedForSettlement(failing.sessionId)).toBe(true);
    // The stop's own transaction hits a lock timeout (or its worker exits).
    const lap = await reconcileSessionWorkWith(
      sessionHasWork,
      client.db,
      100,
      null,
      undefined,
      async () => {
        throw Object.assign(new Error("canceling statement due to lock timeout"), {
          code: "55P03",
        });
      },
    );
    expect(lap.failed).toBe(0);
    // Nothing recorded it as settled: the next lap retries the stop.
    expect(await expiryMarker(failing.sessionId)).toBeNull();
    expect(await selectedForSettlement(failing.sessionId)).toBe(true);
    await repairAll();
    await stoppedAsWorkerLost(failing.sessionId);
    expect(await selectedForSettlement(failing.sessionId)).toBe(false);
  });

  test("a stop declined for a writer its attempt still owes records the marker in that transaction", async () => {
    const owing = await idleRecovery();
    // A sandbox request of the attempt is still unsettled.
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`insert into sandbox_workspace_mutation_admissions (
          id, account_id, workspace_id, lease_id, sandbox_group_id, session_id, actor_kind,
          actor_id, turn_id, attempt_id, execution_generation, holder_kind, holder_id, lease_epoch,
          provider_backend, provider_instance_id, route_kind, route_epoch, workspace_generation,
          operation)
        select gen_random_uuid(), attempt.account_id, attempt.workspace_id, gen_random_uuid(),
          gen_random_uuid(), attempt.session_id, 'turn', attempt.id, attempt.turn_id, attempt.id,
          attempt.execution_generation, 'turn', 'turn:' || attempt.turn_id, 0, 'local',
          'test-instance', 'active', 0, 1, 'terminalExec'
        from session_turn_attempts attempt where attempt.id = ${owing.attemptId}`;
    });
    await strandBeforeCutover(owing.sessionId);
    const [turn] = await shared.admin<{ id: string; generation: number }[]>`
      select turn.id::text, turn.execution_generation::int as generation
      from sessions session join session_turns turn on turn.id = session.active_turn_id
      where session.id = ${owing.sessionId}`;
    expect(
      await stopStrandedBeforeCutover(client.db, {
        accountId: owing.accountId,
        workspaceId: owing.workspaceId,
        sessionId: owing.sessionId,
        workflowId: `session-${owing.sessionId}`,
        turnId: turn!.id,
        executionGeneration: turn!.generation,
        cutoverAt: await cutover(),
        parentSessionId: null,
      }),
    ).toBe(false);
    // Not stopped while the writer is open, but settled for the cutover: the
    // claim stops the marked recovering turn instead of running it.
    expect(await statusOf(owing.sessionId)).toMatchObject({ turn_status: "recovering" });
    const marked = await expiryMarker(owing.sessionId);
    expect(marked?.marker).toEqual({ executionGeneration: marked!.generation });
    expect(await selectedForSettlement(owing.sessionId)).toBe(false);
  });

  test("a turn parked on a live capacity waiter is left to its waiter, and runs when capacity frees", async () => {
    const parked = await idleRecovery();
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update session_turns turn set status = 'waiting_capacity'
        from sessions session
        where session.id = ${parked.sessionId} and turn.id = session.active_turn_id`;
      await tx`update sessions set status = 'waiting_capacity' where id = ${parked.sessionId}`;
      await tx`insert into subscription_capacity_waiters (
          account_id, workspace_id, session_id, turn_id, provider, wait_reason,
          blocked_turn_generation, updated_at)
        select session.account_id, session.workspace_id, session.id, turn.id, 'codex',
          'no_eligible_capacity', turn.execution_generation, now()
        from sessions session join session_turns turn on turn.id = session.active_turn_id
        where session.id = ${parked.sessionId}`;
    });
    await strandBeforeCutover(parked.sessionId);
    expect(await selectedForSettlement(parked.sessionId)).toBe(false);
    await repairAll();
    // Its waiter's own capacity transaction resumes it: no stop, no marker.
    expect(await expiryMarker(parked.sessionId)).toBeNull();
    expect(await statusOf(parked.sessionId)).toEqual({
      session_status: "waiting_capacity",
      turn_status: "waiting_capacity",
    });
    // Capacity frees: the waiter's transaction moves the turn back to
    // recovering (same execution generation) and wakes it; it then runs.
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`delete from subscription_capacity_waiters where session_id = ${parked.sessionId}`;
      await tx`update session_turns turn set status = 'recovering'
        from sessions session
        where session.id = ${parked.sessionId} and turn.id = session.active_turn_id`;
      await tx`update sessions set status = 'recovering' where id = ${parked.sessionId}`;
    });
    expect((await claimNext(parked)).action).toBe("claimed");
  });

  test("a directly paused recovery with an old schedule fire keeps its turn for Resume", async () => {
    const paused = await parkedUnderPause();
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`insert into session_system_updates
          (account_id, workspace_id, session_id, kind, source_id, dedupe_key, summary, payload)
        values (${paused.accountId}, ${paused.workspaceId}, ${paused.sessionId},
          'scheduled_occurrence', 'old-schedule', ${`old-fire-${crypto.randomUUID()}`},
          'Re-check the deployment', '{"type":"scheduled_occurrence"}'::jsonb)`;
    });
    await strandBeforeCutover(paused.sessionId);
    expect(await selectedForSettlement(paused.sessionId)).toBe(true);
    await repairAll();
    const [fire] = await shared.admin<{ state: string }[]>`
      select state from session_system_updates
      where session_id = ${paused.sessionId} and kind = 'scheduled_occurrence'`;
    expect(fire?.state).toBe("superseded");
    // Its Pause is the person's own: Resume continues the turn as before.
    expect(await expiryMarker(paused.sessionId)).toBeNull();
    expect(await selectedForSettlement(paused.sessionId)).toBe(false);
  });

  test("a stranded recovery held by a workspace Pause is marked once, and the claim after Resume stops it", async () => {
    const held = await idleRecovery();
    async function workspaceControl(action: "pause" | "resume") {
      await withWorkspaceSessionActivityRls(client.db, held.workspaceId, (db) =>
        db.transaction((tx) =>
          mutateWorkspaceControlInTransaction(tx as unknown as typeof db, {
            accountId: held.accountId,
            workspaceId: held.workspaceId,
            actor: { type: "human", subjectId: held.subjectId },
            operationKey: crypto.randomUUID(),
            action,
          }),
        ),
      );
    }
    await workspaceControl("pause");
    await strandBeforeCutover(held.sessionId);
    expect(await workOf(held)).toBeNull();
    expect(await selectedForSettlement(held.sessionId)).toBe(true);
    await repairAll();
    // Nothing runs under the Pause, and the marker ends the settlement.
    expect((await wakeOf(held.sessionId)).pending).toBe(false);
    const marked = await expiryMarker(held.sessionId);
    expect(marked?.marker).toEqual({ executionGeneration: marked!.generation });
    expect(await selectedForSettlement(held.sessionId)).toBe(false);
    await repairAll();
    expect(await expiryMarker(held.sessionId)).toEqual(marked);
    // Resume is the person's decision, but it does not run weeks-old work:
    // the claim stops the turn, and the person continues it themselves.
    await workspaceControl("resume");
    expect(await claimNext(held)).toEqual({ action: "unclaimed", reason: "no-work" });
    expect(await attemptCount(held.sessionId)).toBe(1);
    await stoppedAsWorkerLost(held.sessionId);
  });

  test("a stranded parent is stopped before its stranded child", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Cutover family",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Cutover family",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const workspaceId = grant.workspaceId!;
    const base = {
      accountId: grant.accountId,
      workspaceId,
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none" as const,
    };
    async function startAndClaim(sessionId: string) {
      await initializeSessionStartAtomically(client.db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId,
        reasoningEffortFallback: "low",
        createdEventPayload: {},
      });
      const attemptId = crypto.randomUUID();
      const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId,
        workflowId: `session-${sessionId}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (claimed.action !== "claimed") throw new Error("fixture session not claimed");
      return { attemptId, turn: claimed.turn };
    }
    async function interrupt(
      sessionId: string,
      claimed: Awaited<ReturnType<typeof startAndClaim>>,
    ) {
      const recovery = await requestSessionTurnRecovery(client.db, workspaceId, {
        sessionId,
        turnId: claimed.turn.id,
        triggerEventId: claimed.turn.triggerEventId,
        attemptId: claimed.attemptId,
        reason: "worker_shutdown",
      });
      expect(recovery.action).toBe("recovering");
      await markSessionAttemptQuiesced(client.db, {
        workspaceId,
        sessionId,
        attemptId: claimed.attemptId,
        temporalWorkflowId: `session-${sessionId}`,
      });
      await shared.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update sessions set status = 'idle' where id = ${sessionId}`;
      });
      await strandBeforeCutover(sessionId);
    }
    // The settlement selector goes in session order: make the child come
    // first, so the lap meets it before its parent.
    let parent = await createSession(client.db, { ...base, initialMessage: "parent" });
    while (parent.id < "8") {
      parent = await createSession(client.db, { ...base, initialMessage: "parent" });
    }
    const parentClaim = await startAndClaim(parent.id);
    const createChild = () =>
      createSession(client.db, {
        ...base,
        initialMessage: "child",
        parentSessionId: parent.id,
        createdByActor: {
          type: "agent_attempt" as const,
          sessionId: parent.id,
          turnId: parentClaim.turn.id,
          attemptId: parentClaim.attemptId,
          executionGeneration: parentClaim.turn.executionGeneration,
        },
      });
    let child = await createChild();
    for (let tries = 0; child.id > parent.id && tries < 40; tries += 1) child = await createChild();
    expect(child.id < parent.id).toBe(true);
    const childClaim = await startAndClaim(child.id);
    await interrupt(child.id, childClaim);
    await interrupt(parent.id, parentClaim);
    expect(await workOf({ workspaceId, sessionId: parent.id })).toBe("active_turn");
    expect(await workOf({ workspaceId, sessionId: child.id })).toBe("active_turn");

    const stops: string[] = [];
    let cursor: { workspaceId: string; sessionId: string } | null = null;
    do {
      const lap = await reconcileSessionWorkWith(
        sessionHasWork,
        client.db,
        100,
        cursor,
        undefined,
        async (db, stranded) => {
          stops.push(stranded.sessionId);
          return await stopStrandedBeforeCutover(db, stranded);
        },
      );
      expect(lap.failed).toBe(0);
      cursor = lap.cursor;
    } while (cursor);
    expect(stops.filter((id) => id === parent.id || id === child.id)).toEqual([
      parent.id,
      child.id,
    ]);
    await stoppedAsWorkerLost(parent.id);
    await stoppedAsWorkerLost(child.id);
    expect((await wakeOf(parent.id)).pending).toBe(false);
    expect((await wakeOf(child.id)).pending).toBe(false);
  });

  /** Whether the inventory's cutover settlement mode currently returns this session. */
  async function selectedForSettlement(sessionId: string) {
    const rows = await shared.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.session_work_cutover_settlement', 'on', true)`;
      return await tx<{ session_id: string }[]>`
        select session_id::text
        from opengeni_private.list_quiescence_receipt_wake_repairs_v1(100, null, null)`;
    });
    return rows.some((row) => row.session_id === sessionId);
  }

  async function expiryMarker(sessionId: string) {
    const [turn] = await shared.admin<{ marker: unknown; generation: number }[]>`
      select turn.metadata -> 'workerLossResumeExpired' as marker,
        turn.execution_generation::int as generation
      from sessions session join session_turns turn on turn.id = session.active_turn_id
      where session.id = ${sessionId}`;
    return turn!.marker === null ? null : turn!;
  }

  async function cutover(): Promise<Date> {
    const [row] = await shared.admin<{ at: Date }[]>`
      select opengeni_private.session_work_cutover_v1() as at`;
    return new Date(row!.at);
  }

  test("a paused recovery stranded before the cutover is woken only to settle its missing receipt", async () => {
    const paused = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
    });
    await sessionControl(paused, "pause");
    await strandBeforeCutover(paused.sessionId);
    expect(await workOf(paused)).toBe("control_settlement");
    // A wake under Pause settles and runs nothing, in either release.
    expect(await discovered(paused.sessionId)).toBe(true);
    await repairAll();
    expect(await wakeOf(paused.sessionId)).toEqual({
      pending: true,
      reason: "session_work_reconcile:control_settlement",
    });
    // Resume stays the person's decision: the turn is not marked to stop.
    expect(await expiryMarker(paused.sessionId)).toBeNull();
  });

  test("a stranded recovery that still owes its receipt is woken to settle it, and its claim stops it", async () => {
    const owed = await strandedRecovery({ closedSecondsAgo: 300, wakeDeliveredSecondsAgo: 1_200 });
    await strandBeforeCutover(owed.sessionId);
    expect(await workOf(owed)).toBe("control_settlement");
    expect(await discovered(owed.sessionId)).toBe(false);
    expect(await selectedForSettlement(owed.sessionId)).toBe(true);
    await repairAll();
    expect(await wakeOf(owed.sessionId)).toEqual({
      pending: true,
      reason: "session_work_reconcile:control_settlement",
    });
    const marked = await expiryMarker(owed.sessionId);
    expect(marked?.marker).toEqual({ executionGeneration: marked!.generation });
    // Marked once: the selector no longer returns it.
    expect(await selectedForSettlement(owed.sessionId)).toBe(false);
    // The woken workflow settles the receipt; its claim then stops the turn.
    await markSessionAttemptQuiesced(client.db, {
      workspaceId: owed.workspaceId,
      sessionId: owed.sessionId,
      attemptId: owed.attemptId,
      temporalWorkflowId: `session-${owed.sessionId}`,
    });
    expect(await claimNext(owed)).toEqual({ action: "unclaimed", reason: "no-work" });
    expect(await attemptCount(owed.sessionId)).toBe(1);
    await stoppedAsWorkerLost(owed.sessionId);
  });

  test("a stranded recovery owing its receipt with a queued message is marked, not woken", async () => {
    const owed = await strandedRecovery({ closedSecondsAgo: 300, wakeDeliveredSecondsAgo: 1_200 });
    await sendMessage(owed);
    await strandBeforeCutover(owed.sessionId);
    await repairAll();
    // A wake would let the claim loop run the weeks-old message right after
    // the stop; the marker waits for the session's next wake instead.
    expect((await wakeOf(owed.sessionId)).pending).toBe(false);
    const marked = await expiryMarker(owed.sessionId);
    expect(marked?.marker).toEqual({ executionGeneration: marked!.generation });
    // The previous release's repair must not wake it either: its claim would
    // stop the marked turn and then admit the weeks-old message.
    expect(await discovered(owed.sessionId, { previousRelease: true })).toBe(false);
  });

  test("an interrupted attempt's missing receipt is settlement work, even under Pause", async () => {
    const interrupted = await strandedRecovery({
      closedSecondsAgo: 300,
      wakeDeliveredSecondsAgo: 1_200,
    });
    await sessionControl(interrupted, "pause");
    await ageDeliveredWake(interrupted.sessionId);
    expect(await sessionHasWork(client.db, interrupted.workspaceId, interrupted.sessionId)).toBe(
      "control_settlement",
    );
    await repairAll();
    expect(await wakeOf(interrupted.sessionId)).toEqual({
      pending: true,
      reason: "session_work_reconcile:control_settlement",
    });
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
      reason: "session_work_reconcile:active_turn",
    });
  });

  test("ancestor and workspace Pause hold descendants with the override algebra", async () => {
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
    expect(await workOf(child)).toBe("active_turn");
    // A newer ancestor Pause is not defeated by the child's older override.
    await sessionControl({ ...child, sessionId: parent.id }, "pause");
    await ageDeliveredWake(child.sessionId);
    expect(await workOf(child)).toBeNull();
    await repairAll();
    expect((await wakeOf(child.sessionId)).pending).toBe(false);
    await sessionControl({ ...child, sessionId: parent.id }, "resume");
    await ageDeliveredWake(child.sessionId);
    expect(await workOf(child)).toBe("active_turn");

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
    expect(await workOf(child)).toBeNull();
    await repairAll();
    expect((await wakeOf(child.sessionId)).pending).toBe(false);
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
    expect(await workOf(died)).toBeNull();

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
    expect(await workOf(blocked)).toBeNull();
    await repairAll();
    expect((await wakeOf(died.sessionId)).pending).toBe(false);
    expect((await wakeOf(blocked.sessionId)).pending).toBe(false);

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
      expect(await workOf(waiting)).toBeNull();
      // A malformed marker does not block admission, so it is work.
      await shared.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update session_turns set metadata = jsonb_set(metadata, ${[key, "attemptId"]}::text[], '""')
          where id = ${turn!.id}`;
      });
      expect((await peekSessionWork(client.db, waiting.workspaceId, waiting.sessionId)).kind).toBe(
        "runnable",
      );
      expect(await workOf(waiting)).toBe("active_turn");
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

  test("each inventory migration changes only its part and preserves routine authority on replay", async () => {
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
    expect(SESSION_WORK_RECONCILE_WAKE_QUIET_SECONDS).toBe(120);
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
    // The session-work reconciler's inventory then replaces the whole body.
    const drizzle = new URL("../drizzle/", import.meta.url);
    const inventoryFile = (await readdir(drizzle)).filter((name) =>
      name.endsWith("_session_work_inventory.sql"),
    );
    expect(inventoryFile).toHaveLength(1);
    const sessionWorkMigration = await readFile(new URL(inventoryFile[0]!, drizzle), "utf8");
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
      const [sessionWork] = await tx<{ body: string }[]>`
        select prosrc as body from pg_proc
        where oid='opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure`;
      const originalSql = original
        .replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION")
        .replaceAll('"{{schema}}"', schema)
        .replaceAll("{{schema}}", scope!.schema);
      // The body the earlier history ends with, rebuilt by replaying it once;
      // each step is then checked against it below.
      for (const step of [
        originalSql,
        migration,
        quietWindowMigration,
        wakeClaimMigration,
        claimGuardMigration,
        workerDeathMigration,
        qualifiedTypesMigration,
      ]) {
        await tx.unsafe(step);
      }
      const latest = await tx<{ body: string }[]>`
        select prosrc as body from pg_proc
        where oid='opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure`;
      expect(latest[0]!.body).not.toBe(sessionWork!.body);
      // The body each earlier migration's replay is compared with.
      const installed = [{ body: withoutWorkerDeath(withoutQualifiedTypes(latest[0]!.body)) }];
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

      // The session-work inventory then replaces the body, idempotently,
      // keeping the owner, grants, signature and search path.
      for (let replay = 0; replay < 2; replay++) {
        await tx.unsafe(sessionWorkMigration);
        expect(await readPosture()).toEqual(initialPosture);
        const [current] = await tx<{ body: string }[]>`
          select prosrc as body from pg_proc
          where oid='opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure`;
        expect(current!.body).toBe(sessionWork!.body);
        await tx`select * from opengeni_private.list_quiescence_receipt_wake_repairs_v1(100,null,null)`;
      }
    });
  });
});
