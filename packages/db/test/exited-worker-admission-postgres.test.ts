// Regression: a turn worker went away in the middle of a tool call (a restart
// that closed its attempt through a worker-shutdown recovery, or a death the
// heartbeat timeout detected) before its writer drain settled the request it
// had in flight. The request (a file write, a command, owned-box setup)
// stayed open with no holder and no retained process on a box that stays warm,
// so the closed attempt never quiesced and the session never claimed its
// interrupted turn or its pending input. Real PostgreSQL ledger; Temporal's
// activity proof is the `activitySettled` input of the reconcile seam, and the
// worker's process-exit deadline is `workerProcessExitDeadlineMs`.

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { sql } from "drizzle-orm";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  advanceWorkspaceGeneration,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getSessionTurn,
  initializeSessionStartAtomically,
  mutateSessionControlInTransaction,
  peekSessionWork,
  SESSION_WORK_RECONCILE_CLOSE_GRACE_SECONDS,
  reconcileSessionAttemptQuiescence,
  recoverSessionDispatch,
  reconcileSessionWork,
  requestSessionTurnRecovery,
  settleSessionAttemptInterruptions,
  steerQueuedTurnInTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceRls,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectSessionActivityRls,
} from "../src/index";
import { crashedWorkerOrphanAdmissionSql } from "../src/session-attempt-writers";

setDefaultTimeout(30_000);

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("crashed-worker-setup-admission");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Grant = { accountId: string; workspaceId: string; subjectId: string };

async function send(
  grant: Grant,
  sessionId: string,
  text: string,
  requested: "send" | "steer" | "steer_now" = "send",
) {
  const delivery = requested === "steer_now" ? "send" : requested;
  const accepted = await withWorkspaceSubjectSessionActivityRls(
    client.db,
    grant.workspaceId,
    grant.subjectId,
    (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId,
          subjectId: grant.subjectId,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: `${delivery}-${crypto.randomUUID()}`,
          delivery,
          text,
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
  );
  if (requested === "steer_now") {
    const queued = await getSessionTurn(client.db, grant.workspaceId, accepted.turnId);
    if (!queued) throw new Error(`Accepted turn missing: ${accepted.turnId}`);
    await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
      db.transaction((tx) =>
        steerQueuedTurnInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId,
          turnId: queued.id,
          expectedTurnVersion: queued.version,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: `steer-now-${crypto.randomUUID()}`,
          interrupt: true,
        }),
      ),
    );
  }
  return accepted;
}

async function controlSession(grant: Grant, sessionId: string, action: "pause" | "cancel") {
  await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
    db.transaction((tx) =>
      mutateSessionControlInTransaction(tx as unknown as typeof db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId,
        actor: { type: "human", subjectId: grant.subjectId },
        operationKey: crypto.randomUUID(),
        action,
      }),
    ),
  );
}

type Closure =
  | "worker_shutdown"
  | "worker_death"
  | "worker_death_exhausted"
  | "attempt_returned"
  | "attempt_returned_exhausted"
  | "deadline_rotation"
  | "setup_outcome_unknown"
  | "failed"
  | "pause"
  | "steer"
  | "cancel";

// The default turn worker process-exit deadline (force time plus margin).
const EXIT_DEADLINE_MS = 115_000;

/** A turn attempt on a warm compute box started owned-box setup, its attempt
 * was closed by `closure` `closedAgoMs` ago (default: past the exit deadline),
 * and (unless `keepHolder`) its holder is gone. Nothing settled the request. */
async function closedAttempt(
  options: {
    closure?: Closure;
    keepHolder?: boolean;
    operation?: string;
    /** How long before reconciliation the attempt closed. */
    closedAgoMs?: number;
  } = {},
) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Exited worker",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Exited worker",
    subjectId: `subject-${suffix}`,
  });
  const access0 = access.workspaceGrants[0]!;
  const grant: Grant = {
    accountId: access0.accountId,
    workspaceId: access0.workspaceId!,
    subjectId: access0.subjectId,
  };
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "set up the repository",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const workflowId = `session-${session.id}`;
  const workflowRunId = crypto.randomUUID();
  const dispatchId = `dispatch-${crypto.randomUUID()}`;
  const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
    sessionId: session.id,
    workflowId,
    workflowRunId,
    attemptId,
    dispatchId,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`fixture turn not claimed: ${claim.reason}`);
  const holderId = `turn-attempt:${attemptId}`;
  const instanceId = `compute-${crypto.randomUUID()}`;
  const [lease] = await shared.admin<{ id: string }[]>`
    insert into sandbox_leases (account_id, workspace_id, sandbox_group_id, liveness, refcount,
      turn_holders, viewer_holders, instance_id, backend, lease_epoch, resume_backend_id,
      resume_state, expires_at)
    values (${grant.accountId}, ${grant.workspaceId}, ${session.sandboxGroupId}, 'warm', 1, 1, 0,
      ${instanceId}, 'compute', 1, 'compute',
      ${JSON.stringify({ backendId: "compute", sessionState: { providerState: { sandboxId: instanceId } } })}::text::jsonb,
      now() + interval '10 minutes')
    returning id`;
  await shared.admin`insert into sandbox_lease_holders
    (account_id, lease_id, workspace_id, kind, holder_id, subject_id, last_heartbeat_at)
    values (${grant.accountId}, ${lease!.id}, ${grant.workspaceId}, 'turn', ${holderId},
      ${session.id}, now())`;
  const request = await advanceWorkspaceGeneration(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    turnId: claim.turn.id,
    executionGeneration: claim.turn.executionGeneration,
    attemptId,
    holderId,
    sandboxGroupId: session.sandboxGroupId,
    expectedEpoch: 1,
    expectedInstanceId: instanceId,
    operation: options.operation ?? "lazyOwnedSandboxSetup",
    routeKind: "home",
    routeTargetId: null,
    routeEpoch: 0,
  });

  const closure = options.closure ?? "worker_shutdown";
  if (closure === "pause" || closure === "steer" || closure === "cancel") {
    if (closure === "steer") await send(grant, session.id, "do this instead", "steer_now");
    else await controlSession(grant, session.id, closure);
    await settleSessionAttemptInterruptions(client.db, grant.workspaceId, session.id, attemptId);
  } else if (closure === "worker_death" || closure === "worker_death_exhausted") {
    // The workflow's heartbeat-timeout recovery: the worker stopped answering.
    const recovered = await recoverSessionDispatch(client.db, grant.workspaceId, {
      sessionId: session.id,
      attemptId,
      timeoutType: "HEARTBEAT",
      maxRedispatches: closure === "worker_death" ? 3 : 0,
    });
    expect(recovered.action).toBe(closure === "worker_death" ? "recovering" : "exceeded");
  } else if (closure === "attempt_returned" || closure === "attempt_returned_exhausted") {
    // The attempt's activity ended without settling its turn.
    if (closure === "attempt_returned_exhausted")
      await shared.admin`update session_turns set metadata = metadata || jsonb_build_object(
        'returnedAttempts', jsonb_build_object('count', 9, 'executionGeneration',
          ${claim.turn.executionGeneration - 1}::int)) where id = ${claim.turn.id}`;
    const recovered = await recoverSessionDispatch(client.db, grant.workspaceId, {
      sessionId: session.id,
      attemptId,
      timeoutType: "HEARTBEAT",
      maxRedispatches: 3,
      returned: { exitReason: "placement_attempt_fenced" },
    });
    expect(recovered.action).toBe(closure === "attempt_returned" ? "recovering" : "exceeded");
  } else {
    const recovery = await requestSessionTurnRecovery(client.db, grant.workspaceId, {
      sessionId: session.id,
      turnId: claim.turn.id,
      triggerEventId: claim.turn.triggerEventId,
      attemptId,
      reason:
        closure === "setup_outcome_unknown"
          ? "sandbox_command_start_outcome_unknown"
          : closure === "deadline_rotation"
            ? "sandbox_deadline_rotation"
            : "worker_shutdown",
      ...(closure === "setup_outcome_unknown" ? { sandboxSetupOutcomeUnknown: true as const } : {}),
    });
    expect(recovery.action).toBe("recovering");
    // A terminal failure on the same closed shape.
    if (closure === "failed")
      await shared.admin`update session_turn_attempts set outcome = 'failed'
        where id = ${attemptId}`;
  }
  const closedAgoMs = options.closedAgoMs ?? EXIT_DEADLINE_MS + 5_000;
  await shared.admin`update session_turn_attempts
    set closed_at = now() - (${closedAgoMs}::integer * interval '1 millisecond')
    where id = ${attemptId}`;
  if (!options.keepHolder) {
    // The reaper removes a closed attempt's turn holder.
    await shared.admin`delete from sandbox_lease_holders
      where lease_id = ${lease!.id} and holder_id = ${holderId}`;
    await shared.admin`update sandbox_leases set refcount = 0, turn_holders = 0
      where id = ${lease!.id}`;
  }
  /** `exitDeadlineMs: null` omits the deadline input. */
  const reconcile = (activitySettled: boolean, exitDeadlineMs: number | null = EXIT_DEADLINE_MS) =>
    reconcileSessionAttemptQuiescence(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
      activitySettled,
      ...(exitDeadlineMs === null ? {} : { workerProcessExitDeadlineMs: exitDeadlineMs }),
    });
  return {
    grant,
    sessionId: session.id,
    attemptId,
    workflowId,
    requestId: request.id,
    turnId: claim.turn.id,
    reconcile,
  };
}

async function admission(id: string) {
  const [row] = await shared.admin<{ provider_outcome: string | null; settled: boolean }[]>`
    select provider_outcome, settled_at is not null as settled
    from sandbox_workspace_mutation_admissions where id = ${id}`;
  return row!;
}

async function quiesced(attemptId: string) {
  const [row] = await shared.admin<{ quiesced: boolean }[]>`
    select quiesced_at is not null as quiesced from session_turn_attempts where id = ${attemptId}`;
  return row!.quiesced;
}

async function expectPending(fixture: Awaited<ReturnType<typeof closedAttempt>>) {
  expect(await fixture.reconcile(true)).toEqual({ action: "pending", events: [] });
  expect(await admission(fixture.requestId)).toEqual({ provider_outcome: null, settled: false });
  expect(await quiesced(fixture.attemptId)).toBe(false);
}

async function wakeReason(sessionId: string) {
  const [row] = await shared.admin<{ reason: string; pending: boolean }[]>`
    select reason, wake_revision > delivered_revision as pending
    from session_workflow_wake_outbox where session_id = ${sessionId}`;
  return row ?? null;
}

/** The workflow's next claim for the session; the interrupted turn resumes. */
async function claimNext(fixture: Awaited<ReturnType<typeof closedAttempt>>) {
  return await claimSessionWorkForAttempt(client.db, fixture.grant.workspaceId, {
    sessionId: fixture.sessionId,
    workflowId: fixture.workflowId,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
}

describe("a request left by a turn worker that went away", () => {
  test("a file write cut off by a worker restart is settled and the interrupted turn resumes", async () => {
    // The production incident: a restart interrupted an apply_patch file write
    // on a warm compute box; every wake answered `pending` for hours.
    const crashed = await closedAttempt({ operation: "editor.createFile" });
    expect(await peekSessionWork(client.db, crashed.grant.workspaceId, crashed.sessionId)).toEqual({
      kind: "cancellation-wait",
      attemptId: crashed.attemptId,
    });

    expect((await crashed.reconcile(true)).action).toBe("quiesced");
    expect(await admission(crashed.requestId)).toEqual({
      provider_outcome: "rejected",
      settled: true,
    });
    expect(await quiesced(crashed.attemptId)).toBe(true);
    // The receipt's own wake coalesces with the settlement's.
    expect((await wakeReason(crashed.sessionId))?.pending).toBe(true);
    expect(
      (await peekSessionWork(client.db, crashed.grant.workspaceId, crashed.sessionId)).kind,
    ).toBe("runnable");
    const next = await claimNext(crashed);
    expect(next.action).toBe("claimed");
    if (next.action !== "claimed") return;
    expect(next.turn.id).toBe(crashed.turnId);
    expect(next.turn.status).toBe("running");
  });

  for (const operation of [
    "editor.createFile",
    "editor.updateFile",
    "editor.deleteFile",
    "writeFile",
    "materializeEntry",
    "exec",
    "execCommand",
    "writeStdin",
    "cancelExecCommand",
    "desktopInput",
    "lazyOwnedSandboxSetup",
    "eagerOwnedSandboxSetup",
  ]) {
    test(`a ${operation} request is settled after a worker-shutdown closure's exit deadline`, async () => {
      const crashed = await closedAttempt({ operation });
      expect((await crashed.reconcile(true)).action).toBe("quiesced");
      expect(await admission(crashed.requestId)).toEqual({
        provider_outcome: "rejected",
        settled: true,
      });
    });
  }

  for (const closure of ["attempt_returned", "attempt_returned_exhausted"] as const) {
    test(`a request left by an attempt closed as ${closure} is settled after the exit deadline`, async () => {
      await expectPending(await closedAttempt({ closure, closedAgoMs: EXIT_DEADLINE_MS - 30_000 }));
      const returned = await closedAttempt({ closure, operation: "editor.createFile" });
      await returned.reconcile(true);
      expect(await admission(returned.requestId)).toEqual({
        provider_outcome: "rejected",
        settled: true,
      });
    });
  }

  test("a worker death found by the heartbeat timeout settles its request and resumes the turn", async () => {
    const crashed = await closedAttempt({
      closure: "worker_death",
      operation: "editor.createFile",
    });
    expect(await peekSessionWork(client.db, crashed.grant.workspaceId, crashed.sessionId)).toEqual({
      kind: "cancellation-wait",
      attemptId: crashed.attemptId,
    });
    // Without Temporal's proof nothing changes.
    expect(await crashed.reconcile(false)).toEqual({ action: "pending", events: [] });
    expect(await admission(crashed.requestId)).toEqual({ provider_outcome: null, settled: false });

    // With its request settled the worker-death attempt quiesces like a
    // worker-shutdown one, and the wake brings the closing workflow run back.
    expect((await crashed.reconcile(true)).action).toBe("quiesced");
    expect(await admission(crashed.requestId)).toEqual({
      provider_outcome: "rejected",
      settled: true,
    });
    expect(await quiesced(crashed.attemptId)).toBe(true);
    expect((await wakeReason(crashed.sessionId))?.pending).toBe(true);
    expect(
      (await peekSessionWork(client.db, crashed.grant.workspaceId, crashed.sessionId)).kind,
    ).toBe("runnable");
    const next = await claimNext(crashed);
    expect(next.action).toBe("claimed");
    if (next.action !== "claimed") return;
    expect(next.turn.id).toBe(crashed.turnId);
  });

  test("a worker death inside the exit deadline keeps its gate", async () => {
    await expectPending(
      await closedAttempt({
        closure: "worker_death",
        operation: "execCommand",
        closedAgoMs: 5_000,
      }),
    );
  });

  test("a turn failed after repeated worker deaths no longer waits on its request", async () => {
    const crashed = await closedAttempt({
      closure: "worker_death_exhausted",
      operation: "writeFile",
    });
    await crashed.reconcile(true);
    expect(await admission(crashed.requestId)).toEqual({
      provider_outcome: "rejected",
      settled: true,
    });
    expect(
      (await peekSessionWork(client.db, crashed.grant.workspaceId, crashed.sessionId)).kind,
    ).not.toBe("cancellation-wait");
  });

  test("settlement is idempotent and leaves no wake when nothing was left", async () => {
    const crashed = await closedAttempt({ operation: "editor.createFile" });
    expect((await crashed.reconcile(true)).action).toBe("quiesced");
    await shared.admin`delete from session_workflow_wake_outbox where session_id = ${crashed.sessionId}`;
    expect((await crashed.reconcile(true)).action).toBe("quiesced");
    expect(await wakeReason(crashed.sessionId)).toBeNull();
  });
});

/** The worker died with the request open, and the reconciliation right after
 * the heartbeat timeout could not settle it yet (inside the exit deadline);
 * the closing workflow run is gone and every wake was delivered. Now the
 * closure is old enough for the reaper. */
async function strandedWorkerDeath(options: { paused?: boolean } = {}) {
  const crashed = await closedAttempt({
    closure: "worker_death",
    operation: "execCommand",
    closedAgoMs: 5_000,
  });
  expect(await crashed.reconcile(true)).toEqual({
    action: "pending",
    events: [],
  });
  if (options.paused) await controlSession(crashed.grant, crashed.sessionId, "pause");
  await shared.admin`update session_turn_attempts
    set closed_at = now() - make_interval(secs => ${SESSION_WORK_RECONCILE_CLOSE_GRACE_SECONDS + 60})
    where id = ${crashed.attemptId}`;
  await ageWakes(crashed.sessionId);
  return crashed;
}

async function ageWakes(sessionId: string) {
  await shared.admin`update session_workflow_wake_outbox
    set delivered_revision = wake_revision, updated_at = now() - interval '20 minutes'
    where session_id = ${sessionId}`;
}

async function repairWakes() {
  let cursor = null;
  do {
    const lap = await reconcileSessionWork(client.db, 100, cursor);
    expect(lap.failed).toBe(0);
    cursor = lap.cursor;
  } while (cursor);
}

async function statusOf(sessionId: string) {
  const [row] = await shared.admin<{ session: string; turn: string }[]>`
    select session.status as session, turn.status as turn
    from sessions session join session_turns turn on turn.id = session.active_turn_id
    where session.id = ${sessionId}`;
  return row!;
}

describe("a worker death whose request outlived its first reconciliation", () => {
  test("is woken again by the repair, settles its request and resumes the turn", async () => {
    const crashed = await strandedWorkerDeath();
    // It used to stay `recovering` with nothing left to wake it.
    expect(await statusOf(crashed.sessionId)).toEqual({
      session: "recovering",
      turn: "recovering",
    });
    await repairWakes();
    expect((await wakeReason(crashed.sessionId))?.pending).toBe(true);
    expect(await peekSessionWork(client.db, crashed.grant.workspaceId, crashed.sessionId)).toEqual({
      kind: "cancellation-wait",
      attemptId: crashed.attemptId,
    });
    expect((await crashed.reconcile(true)).action).toBe("quiesced");
    expect(await admission(crashed.requestId)).toEqual({
      provider_outcome: "rejected",
      settled: true,
    });
    const next = await claimNext(crashed);
    expect(next.action).toBe("claimed");
    if (next.action !== "claimed") return;
    expect(next.turn.id).toBe(crashed.turnId);
  });

  test("under Pause it is parked idle once settled, and left for Resume", async () => {
    const crashed = await strandedWorkerDeath({ paused: true });
    expect(await statusOf(crashed.sessionId)).toEqual({
      session: "recovering",
      turn: "recovering",
    });
    await repairWakes();
    expect((await wakeReason(crashed.sessionId))?.pending).toBe(true);
    expect(await peekSessionWork(client.db, crashed.grant.workspaceId, crashed.sessionId)).toEqual({
      kind: "cancellation-wait",
      attemptId: crashed.attemptId,
    });
    expect((await crashed.reconcile(true)).action).toBe("quiesced");
    // The chat shows its real state: paused and idle, its turn kept for Resume.
    expect(await statusOf(crashed.sessionId)).toEqual({
      session: "idle",
      turn: "recovering",
    });
    const [parked] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from session_events
      where session_id = ${crashed.sessionId} and type = 'session.status.changed'
        and payload ->> 'reason' = 'paused_recovery_settled'`;
    expect(parked!.count).toBe(1);
    // Nothing wakes it again until Resume.
    await ageWakes(crashed.sessionId);
    await repairWakes();
    expect((await wakeReason(crashed.sessionId))?.pending).toBe(false);
  });
});

describe("owned-box setup left by a crashed worker", () => {
  test("is settled after a worker-shutdown closure's exit deadline, and the session claims its steer", async () => {
    const crashed = await closedAttempt();
    const steer = await send(crashed.grant, crashed.sessionId, "check the build", "steer");

    // The production shape: every wake routes the attempt to quiescence.
    expect(await peekSessionWork(client.db, crashed.grant.workspaceId, crashed.sessionId)).toEqual({
      kind: "cancellation-wait",
      attemptId: crashed.attemptId,
    });
    // Without Temporal's proof nothing changes.
    expect(await crashed.reconcile(false)).toEqual({ action: "pending", events: [] });
    expect(await admission(crashed.requestId)).toEqual({ provider_outcome: null, settled: false });

    const recovered = await crashed.reconcile(true);
    expect(recovered.action).toBe("quiesced");
    expect(await admission(crashed.requestId)).toEqual({
      provider_outcome: "rejected",
      settled: true,
    });
    expect(await quiesced(crashed.attemptId)).toBe(true);
    expect(
      (await peekSessionWork(client.db, crashed.grant.workspaceId, crashed.sessionId)).kind,
    ).toBe("runnable");

    const next = await claimSessionWorkForAttempt(client.db, crashed.grant.workspaceId, {
      sessionId: crashed.sessionId,
      workflowId: crashed.workflowId,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(next.action).toBe("claimed");
    if (next.action !== "claimed") return;
    expect(next.turn.id).toBe(steer.turnId);
    expect(next.turn.status).toBe("running");
  });

  test("a worker-shutdown closure inside the exit deadline keeps its gate (the worker may still run)", async () => {
    await expectPending(await closedAttempt({ closedAgoMs: 5_000 }));
  });

  test("without the exit deadline a worker-shutdown closure keeps its gate", async () => {
    const crashed = await closedAttempt();
    expect(await crashed.reconcile(true, null)).toEqual({ action: "pending", events: [] });
    expect(await admission(crashed.requestId)).toEqual({ provider_outcome: null, settled: false });
  });

  test("a holder that still exists keeps the request open", async () => {
    await expectPending(await closedAttempt({ keepHolder: true }));
  });

  test("the plain crashed-worker predicate for drains and containment is unchanged", async () => {
    const crashed = await closedAttempt();
    const [row] = await withWorkspaceRls(client.db, crashed.grant.workspaceId, (db) =>
      db.execute<{ orphan: boolean }>(sql`
        select ${crashedWorkerOrphanAdmissionSql(sql`admission`)} as orphan
        from sandbox_workspace_mutation_admissions admission
        where admission.id = ${crashed.requestId}`),
    );
    expect(row).toEqual({ orphan: false });
  });

  for (const closure of ["pause", "steer", "cancel", "failed", "deadline_rotation"] as const) {
    test(`a ${closure} closure keeps today's protection`, async () => {
      await expectPending(await closedAttempt({ closure }));
    });
  }

  test("a setup whose Start outcome is recorded unknown still waits for the box to be gone", async () => {
    await expectPending(await closedAttempt({ closure: "setup_outcome_unknown" }));
  });

  for (const closure of ["pause", "steer", "cancel", "failed", "deadline_rotation"] as const) {
    test(`a model command under a ${closure} closure keeps its gate on a live box`, async () => {
      await expectPending(await closedAttempt({ closure, operation: "execCommand" }));
    });
  }
});

// Regression for the orphan decision: a request is orphaned when
// nothing can settle it any more, decided by the database from the write that
// finishes its turn (or loses its attempt's worker), not by a list of attempt
// outcomes. The closures below run through the real writers under the
// application role's row security.
describe("requests nothing can settle are marked by the closing write", () => {
  async function marked(id: string) {
    const [row] = await shared.admin<{ marked: boolean }[]>`
      select orphaned_at is not null as marked
      from sandbox_workspace_mutation_admissions where id = ${id}`;
    return row!.marked;
  }

  async function turnStatus(turnId: string) {
    const [row] = await shared.admin<{ status: string }[]>`
      select status from session_turns where id = ${turnId}`;
    return row!.status;
  }

  async function orphanForContainment(fixture: Awaited<ReturnType<typeof closedAttempt>>) {
    const [row] = await withWorkspaceRls(client.db, fixture.grant.workspaceId, (db) =>
      db.execute<{ orphan: boolean }>(sql`
        select ${crashedWorkerOrphanAdmissionSql(sql`admission`)} as orphan
        from sandbox_workspace_mutation_admissions admission
        where admission.id = ${fixture.requestId}`),
    );
    return row!.orphan;
  }

  for (const [closure, status] of [
    ["cancel", "cancelled"],
    ["steer", "superseded"],
    ["worker_death_exhausted", "failed"],
  ] as const) {
    test(`a turn finished by ${closure} marks its open request in the same write`, async () => {
      const fixture = await closedAttempt({ closure });
      expect(await turnStatus(fixture.turnId)).toBe(status);
      expect(await marked(fixture.requestId)).toBe(true);
      // Holder gone, no retained process, unknown outcome: drains and
      // containment may now work around it. Before, only lease-lost, failed
      // and completed attempts qualified, so a stopped or steered turn's
      // request pinned its box until the provider deadline.
      expect(await orphanForContainment(fixture)).toBe(true);
      expect(await admission(fixture.requestId)).toEqual({
        provider_outcome: null,
        settled: false,
      });
    });
  }

  test("an attempt that lost its worker marks its request while the turn goes on", async () => {
    const fixture = await closedAttempt({ closure: "worker_death" });
    expect(await turnStatus(fixture.turnId)).toBe("recovering");
    expect(await marked(fixture.requestId)).toBe(true);
    expect(await orphanForContainment(fixture)).toBe(true);
  });

  for (const closure of ["pause", "worker_shutdown", "deadline_rotation"] as const) {
    test(`a ${closure} closure leaves the request unmarked while its turn can resume`, async () => {
      const fixture = await closedAttempt({ closure });
      expect(await turnStatus(fixture.turnId)).not.toBeOneOf([
        "completed",
        "failed",
        "cancelled",
        "superseded",
        "withdrawn_for_edit",
      ]);
      expect(await marked(fixture.requestId)).toBe(false);
      expect(await orphanForContainment(fixture)).toBe(false);
    });
  }

  test("a paused turn that is later stopped marks the request it left", async () => {
    const fixture = await closedAttempt({ closure: "pause" });
    expect(await marked(fixture.requestId)).toBe(false);
    // The person stops the paused chat: the turn finishes without resuming.
    await controlSession(fixture.grant, fixture.sessionId, "cancel");
    expect(await turnStatus(fixture.turnId)).toBe("cancelled");
    expect(await marked(fixture.requestId)).toBe(true);
    expect(await orphanForContainment(fixture)).toBe(true);
  });

  test("the database refuses an open, unmarked request of a finished turn", async () => {
    const fixture = await closedAttempt({ closure: "cancel" });
    let refused: unknown = null;
    try {
      await shared.admin`update sandbox_workspace_mutation_admissions
        set orphaned_at = null where id = ${fixture.requestId}`;
    } catch (error) {
      refused = error;
    }
    expect((refused as { code?: string } | null)?.code).toBe("23514");
    expect(await marked(fixture.requestId)).toBe(true);
    // Settling it in the same transaction is fine: the check runs at commit.
    await shared.admin.begin(async (tx) => {
      await tx`update sandbox_workspace_mutation_admissions
        set orphaned_at = null where id = ${fixture.requestId}`;
      await tx`update sandbox_workspace_mutation_admissions
        set provider_outcome = 'rejected', settled_at = now() where id = ${fixture.requestId}`;
    });
    expect(await admission(fixture.requestId)).toEqual({
      provider_outcome: "rejected",
      settled: true,
    });
  });

  test("every turn status is either final (marks requests) or resumable", async () => {
    // A new turn status must be classified here; otherwise a request of a
    // turn ending that way would be left neither marked nor settleable.
    const resumable = ["queued", "running", "requires_action", "recovering", "waiting_capacity"];
    const [constraint] = await shared.admin<{ definition: string }[]>`
      select pg_get_constraintdef(oid) as definition from pg_constraint
      where conname = 'session_turns_status_check'`;
    const statuses = [...constraint!.definition.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]!);
    expect(statuses.length).toBeGreaterThan(0);
    const finalLists = await shared.admin<{ name: string; definition: string }[]>`
      select tgname as name, pg_get_triggerdef(oid) as definition from pg_trigger
      where tgname in ('session_turns_orphan_unsettled_requests', 'session_turns_refuse_unmarked_requests')
      order by tgname`;
    expect(finalLists.map((row) => row.name)).toEqual([
      "session_turns_orphan_unsettled_requests",
      "session_turns_refuse_unmarked_requests",
    ]);
    const finals = finalLists.map((row) =>
      [...row.definition.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]!).sort(),
    );
    expect(finals[0]).toEqual(finals[1]!);
    for (const status of statuses) {
      expect([status, resumable.includes(status) !== finals[0]!.includes(status)]).toEqual([
        status,
        true,
      ]);
    }
  });
});
