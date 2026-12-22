import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import {
  WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
} from "@opengeni/contracts";
import {
  addSessionSystemUpdateWithSourceMutation,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getOrCreateSessionSystemUpdateOutbox,
  initializeSessionStartAtomically,
  listSessionSystemUpdatesForTurn,
  markSessionSystemUpdateOutboxDeliveredInTransaction,
  markSessionWorkflowWakeDelivered,
  mutateSessionControlInTransaction,
  reconcileSessionWork,
  requestSessionCompaction,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import { enqueueSessionTurnForTest } from "@opengeni/db/session-turn-fixtures";
import type { EventBus } from "@opengeni/events";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  reconcilePendingSessionWorkflowWakes,
  repairMissedSessionWorkflowWakes,
  type NotifyServices,
} from "../src/activities/parent-wake";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-work-reconcile");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture(options: { ancestor?: boolean } = {}) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "session-work-reconcile",
    accountExternalId: suffix,
    accountName: "Session work reconcile",
    workspaceExternalSource: "session-work-reconcile",
    workspaceExternalId: suffix,
    workspaceName: "Session work reconcile",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const input = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "delegate a task",
    resources: [],
    tools: [],
    metadata: {},
    createdBy: { kind: "subject" as const, subjectId: grant.subjectId },
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  };
  async function startSession(sessionId: string) {
    await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId,
      clientEventId: `initial:${sessionId}`,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("fixture session not claimed");
    return { claimed, attemptId };
  }
  async function finishSession(
    sessionId: string,
    started: Awaited<ReturnType<typeof startSession>>,
  ) {
    expect(
      await applySessionTurnSettlement(client.db, grant.workspaceId!, {
        sessionId,
        turnId: started.claimed.turn.id,
        triggerEventId: started.claimed.turn.triggerEventId,
        attemptId: started.attemptId,
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        events: [{ type: "turn.completed", payload: { reason: "test" } }],
      }),
    ).toMatchObject({ action: "settled" });
  }
  const ancestor = options.ancestor ? await createSession(client.db, input) : null;
  const ancestorStarted = ancestor ? await startSession(ancestor.id) : null;
  const parent = await createSession(client.db, {
    ...input,
    ...(ancestor && ancestorStarted
      ? {
          parentSessionId: ancestor.id,
          createdByActor: {
            type: "agent_attempt" as const,
            sessionId: ancestor.id,
            turnId: ancestorStarted.claimed.turn.id,
            attemptId: ancestorStarted.attemptId,
            executionGeneration: ancestorStarted.claimed.turn.executionGeneration,
          },
        }
      : {}),
  });
  const started = await startSession(parent.id);
  const { claimed, attemptId } = started;
  const child = await createSession(client.db, {
    ...input,
    initialMessage: "child task",
    parentSessionId: parent.id,
    createdByActor: {
      type: "agent_attempt" as const,
      sessionId: parent.id,
      turnId: claimed.turn.id,
      attemptId,
      executionGeneration: claimed.turn.executionGeneration,
    },
  });
  await finishSession(parent.id, started);
  if (ancestor && ancestorStarted) await finishSession(ancestor.id, ancestorStarted);
  await shared.admin`update session_workflow_wake_outbox
    set delivered_revision = wake_revision where session_id = ${parent.id}`;
  return { grant, parent, child, ancestor };
}

async function pendingResult(ctx: Awaited<ReturnType<typeof fixture>>, suffix = "terminal") {
  const input = {
    accountId: ctx.grant.accountId,
    workspaceId: ctx.grant.workspaceId!,
    sourceSessionId: ctx.child.id,
    targetSessionId: ctx.parent.id,
    kind: "child_terminal_result" as const,
    classification: "success" as const,
    sourceId: ctx.child.id,
    dedupeKey: `child-completion:${ctx.child.id}:${suffix}`,
    summary: "Child finished",
    payload: {
      type: "child_terminal_result" as const,
      childSessionId: ctx.child.id,
      status: "idle" as const,
    },
    lineage: { parentSessionId: ctx.parent.id, childSessionId: ctx.child.id },
    personalConnectionDelegations: [],
    mcpAccountBindings: null,
    xaiProviderAccountAuthoritySnapshot: WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
    claudeProviderAccountAuthoritySnapshot: WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  };
  const outbox = await getOrCreateSessionSystemUpdateOutbox(client.db, input);
  const result = await addSessionSystemUpdateWithSourceMutation(
    client.db,
    {
      ...input,
      sessionId: ctx.parent.id,
    },
    (tx) => markSessionSystemUpdateOutboxDeliveredInTransaction(tx, outbox),
  );
  if (result.reason !== "added") throw new Error("result not added");
  // The accepted result is pending, but its wake was lost: the wake ledger is
  // fully acknowledged and no goal or input hold remains.
  await shared.admin`update sessions set status = 'idle' where id = ${ctx.parent.id}`;
  await loseWake(ctx.parent.id);
  return result.update.id;
}

/** The session's wakes were all delivered to a workflow run that has since
 * closed without acting on them, longer ago than the reconciler's quiet
 * window, and its latest attempt closed before the close grace. */
async function loseWake(sessionId: string) {
  await shared.admin`update session_workflow_wake_outbox
    set delivered_revision = wake_revision, updated_at = now() - interval '20 minutes'
    where session_id = ${sessionId}`;
  await shared.admin`update session_turn_attempts
    set closed_at = closed_at - interval '10 minutes', updated_at = updated_at - interval '10 minutes'
    where session_id = ${sessionId}`;
}

/** Mark the parent's newest finished turn as a terminal compaction failure,
 * sequenced after everything already appended to the session. */
async function appendCompactionFailure(sessionId: string) {
  await shared.admin`
    with target as (
      select session.account_id, session.workspace_id, session.id as session_id,
        session.last_sequence + 1 as sequence,
        (select turn.id from session_turns turn
          where turn.session_id = session.id and turn.finished_at is not null
          order by turn.finished_at desc, turn.position desc, turn.created_at desc limit 1) as turn_id
      from sessions session where session.id = ${sessionId}
    ), appended as (
      insert into session_events (account_id, workspace_id, session_id, turn_id, sequence, type, payload)
      select account_id, workspace_id, session_id, turn_id, sequence, 'turn.failed',
        '{"code":"context_compaction_failed","retryable":false}'::jsonb
      from target returning session_id, sequence
    )
    update sessions set last_sequence = appended.sequence
    from appended where sessions.id = appended.session_id`;
}

function services(
  signals: Array<{ sessionId: string; wakeRevision: number }>,
  errors: unknown[] = [],
): NotifyServices {
  return {
    db: client.db,
    bus: { publish: async () => undefined } as unknown as EventBus,
    settings: {} as Settings,
    observability: {
      info: () => undefined,
      error: (message: string, attributes: unknown) => errors.push({ message, attributes }),
    } as unknown as NotifyServices["observability"],
    wakeSessionWorkflow: async (wake) => {
      signals.push(wake);
      return markSessionWorkflowWakeDelivered(client.db, {
        ...wake,
        temporalWorkflowId: wake.workflowId,
      });
    },
  };
}

/**
 * One repair and delivery pass that must wake `sessionId` exactly once. The
 * pass logs its errors instead of throwing them, and leaves a session whose
 * lock is busy to the next pass without counting it, so a missed wake reports
 * what the pass did: `inventory.registered` 0 without errors means the session
 * was not listed, not quiet or its lock was busy; a pending wake row that was
 * not claimed means it was not due yet by the database clock, or was locked.
 */
async function expectOnePassWakes(
  sessionId: string,
  signals: Array<{ sessionId: string; wakeRevision: number }>,
) {
  const errors: unknown[] = [];
  const svc = services(signals, errors);
  let inventory: unknown = null;
  await repairMissedSessionWorkflowWakes(svc, 100, {
    reconcileSessionWork: async (...args) => {
      const result = await reconcileSessionWork(...args);
      inventory = result;
      return result;
    },
  });
  const delivery = await reconcilePendingSessionWorkflowWakes(svc, 1000);
  const woken = signals.filter((wake) => wake.sessionId === sessionId);
  if (woken.length !== 1) {
    const testClock = new Date().toISOString();
    const [wake] = await shared.admin`
      select clock_timestamp() as database_clock, wake_revision::int, delivered_revision::int,
        next_attempt_at, updated_at, attempts, reason
      from session_workflow_wake_outbox where session_id = ${sessionId}`;
    throw new Error(
      `Expected one wake, got ${woken.length}: ${JSON.stringify(
        { errors, inventory, delivery, wake, testClock },
        null,
        2,
      )}`,
    );
  }
}

async function wakeRow(sessionId: string) {
  const [row] = await shared.admin<Array<{ wake_revision: number; delivered_revision: number }>>`
    select wake_revision::int, delivered_revision::int
    from session_workflow_wake_outbox where session_id = ${sessionId}`;
  return row!;
}

async function pauseTarget(ctx: Awaited<ReturnType<typeof fixture>>, sessionId: string) {
  await withWorkspaceSubjectSessionActivityRls(
    client.db,
    ctx.grant.workspaceId!,
    ctx.grant.subjectId,
    (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
  );
  // The historical Pause transport is settled separately from repair debt.
  await shared.admin`update session_workflow_wake_outbox set delivered_revision = wake_revision
    where workspace_id = ${ctx.grant.workspaceId!}`;
}

test("a no-goal child result behind a fully ACKed ended-wait wake is repaired", async () => {
  const ctx = await fixture();
  const updateId = await pendingResult(ctx);
  const before = await wakeRow(ctx.parent.id);
  const signals: Array<{ sessionId: string; wakeRevision: number }> = [];
  await expectOnePassWakes(ctx.parent.id, signals);
  expect(await wakeRow(ctx.parent.id)).toEqual({
    wake_revision: before.wake_revision + 1,
    delivered_revision: before.delivered_revision,
  });
  const [parent] = await shared.admin`select status, active_turn_id, input_wait_turn_id
    from sessions where id = ${ctx.parent.id}`;
  expect(parent).toEqual({ status: "queued", active_turn_id: null, input_wait_turn_id: null });
  // Transport acceptance cannot retire this repaired revision before claim.
  expect(
    await markSessionWorkflowWakeDelivered(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.parent.id,
      temporalWorkflowId: `session-${ctx.parent.id}`,
      wakeRevision: before.wake_revision + 1,
    }),
  ).toEqual({ action: "pending_admission", blocker: "pending_machine_input" });
  const svc = services(signals);
  await repairMissedSessionWorkflowWakes(svc);
  await reconcilePendingSessionWorkflowWakes(svc, 1000);
  expect((await wakeRow(ctx.parent.id)).wake_revision).toBe(before.wake_revision + 1);
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
    sessionId: ctx.parent.id,
    workflowId: `session-${ctx.parent.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("repaired input was not claimed");
  const batch = await listSessionSystemUpdatesForTurn(
    client.db,
    ctx.grant.workspaceId!,
    ctx.parent.id,
    claimed.turn.id,
  );
  expect(batch.map((update) => update.id)).toContain(updateId);
});

test("multiple already-pending child results coalesce into one repair revision", async () => {
  const ctx = await fixture();
  await pendingResult(ctx, "one");
  await pendingResult(ctx, "two");
  const before = await wakeRow(ctx.parent.id);
  const signals: Array<{ sessionId: string; wakeRevision: number }> = [];
  await expectOnePassWakes(ctx.parent.id, signals);
  expect((await wakeRow(ctx.parent.id)).wake_revision).toBe(before.wake_revision + 1);
});

// A pending input's authenticity (its delegation link, lineage, authority
// snapshot and tenant) is decided by its producer and by the claim that
// delivers it, not by wake repair: an accepted pending input is delivered by
// the next claim whatever woke it. Repair only decides whether the session has
// work, by the producers' own wake policy.
for (const scenario of [
  "paused",
  "ancestor_paused",
  "failed",
  "cancelled",
  "superseded",
  "nonterminal",
  "completed_goal",
  "paused_goal",
  "compaction_failure_hold",
] as const) {
  test(`repair preserves ${scenario} exclusion`, async () => {
    const ctx = await fixture({ ancestor: scenario === "ancestor_paused" });
    const updateId = await pendingResult(ctx);
    if (scenario === "paused") {
      await pauseTarget(ctx, ctx.parent.id);
    } else if (scenario === "ancestor_paused") {
      // A genuine immutable delegation chain, not a rewritten lineage row.
      await pauseTarget(ctx, ctx.ancestor!.id);
    } else if (scenario === "failed" || scenario === "cancelled") {
      await shared.admin`update sessions set status = ${scenario} where id = ${ctx.parent.id}`;
    } else if (scenario === "superseded") {
      await shared.admin`update session_system_updates set state = 'superseded' where id = ${updateId}`;
    } else if (scenario === "nonterminal") {
      await shared.admin`update session_system_updates set kind = 'child_progress',
        payload = jsonb_set(payload, '{type}', '"child_progress"'::jsonb) where id = ${updateId}`;
    } else if (scenario === "compaction_failure_hold") {
      // The parent's newest finished turn failed compaction after this result
      // was already pending: the result is held until newer truth arrives, so
      // a repaired wake would only re-signal a workflow with nothing to claim.
      await appendCompactionFailure(ctx.parent.id);
    } else {
      await shared.admin`insert into session_goals (account_id, workspace_id, session_id, text, status)
        values (${ctx.grant.accountId}, ${ctx.grant.workspaceId!}, ${ctx.parent.id}, 'settled goal',
          ${scenario === "completed_goal" ? "completed" : "paused"})`;
    }
    // Whatever wake the scenario's own transaction committed was lost too.
    await loseWake(ctx.parent.id);
    const before = await wakeRow(ctx.parent.id);
    const signals: Array<{ sessionId: string; wakeRevision: number }> = [];
    await repairMissedSessionWorkflowWakes(services(signals));
    await reconcilePendingSessionWorkflowWakes(services(signals), 1000);
    expect(signals.some((wake) => wake.sessionId === ctx.parent.id)).toBe(false);
    expect(await wakeRow(ctx.parent.id)).toEqual(before);
  });
}

test("a child result newer than a compaction failure still repairs the parent wake", async () => {
  const ctx = await fixture();
  // The failure precedes the result, so the result is new truth, not held input.
  await appendCompactionFailure(ctx.parent.id);
  const updateId = await pendingResult(ctx);
  const before = await wakeRow(ctx.parent.id);
  const signals: Array<{ sessionId: string; wakeRevision: number }> = [];
  await expectOnePassWakes(ctx.parent.id, signals);
  expect((await wakeRow(ctx.parent.id)).wake_revision).toBe(before.wake_revision + 1);
  const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
    sessionId: ctx.parent.id,
    workflowId: `session-${ctx.parent.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("newer result was not claimed");
  const batch = await listSessionSystemUpdatesForTurn(
    client.db,
    ctx.grant.workspaceId!,
    ctx.parent.id,
    claimed.turn.id,
  );
  expect(batch.map((update) => update.id)).toContain(updateId);
});

/** One maintenance pass: reconcile, then deliver what it registered. */
async function reconcileOnce(sessionId: string) {
  const before = await wakeRow(sessionId);
  const signals: Array<{ sessionId: string; wakeRevision: number }> = [];
  await repairMissedSessionWorkflowWakes(services(signals));
  await reconcilePendingSessionWorkflowWakes(services(signals), 1000);
  return {
    signalled: signals.filter((wake) => wake.sessionId === sessionId).length,
    revisions: (await wakeRow(sessionId)).wake_revision - before.wake_revision,
  };
}

async function claimNext(ctx: Awaited<ReturnType<typeof fixture>>) {
  return await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
    sessionId: ctx.parent.id,
    workflowId: `session-${ctx.parent.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
}

// Lost wakes for work no special-case scanner covered: each is repaired by the
// one reconciler because the session has work by the one definition.
test("a queued prompt whose wake was lost is woken and runs", async () => {
  const ctx = await fixture();
  await enqueueSessionTurnForTest(client.db, {
    accountId: ctx.grant.accountId,
    workspaceId: ctx.grant.workspaceId!,
    sessionId: ctx.parent.id,
    triggerEventId: crypto.randomUUID(),
    temporalWorkflowId: `session-${ctx.parent.id}`,
    source: "user",
    prompt: "next message",
    resources: [],
    tools: [],
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    metadata: {},
    initiator: { kind: "subject", subjectId: ctx.grant.subjectId },
  });
  await loseWake(ctx.parent.id);
  expect(await reconcileOnce(ctx.parent.id)).toEqual({ signalled: 1, revisions: 1 });
  // Once woken, it is paced: no second wake while the first is recent.
  expect(await reconcileOnce(ctx.parent.id)).toEqual({ signalled: 0, revisions: 0 });
  const claimed = await claimNext(ctx);
  if (claimed.action !== "claimed") throw new Error("repaired prompt was not claimed");
  expect(claimed.turn.prompt).toBe("next message");
});

test("a requested compaction whose wake was lost is woken", async () => {
  const ctx = await fixture();
  await requestSessionCompaction(client.db, ctx.grant.workspaceId!, ctx.parent.id);
  await loseWake(ctx.parent.id);
  expect(await reconcileOnce(ctx.parent.id)).toEqual({ signalled: 1, revisions: 1 });
});

test("a wait_for_input whose deadline passed is woken once its timer's wake is lost", async () => {
  const ctx = await fixture();
  await declareInputWait(ctx.parent.id, "-5 minutes");
  await loseWake(ctx.parent.id);
  expect(await reconcileOnce(ctx.parent.id)).toEqual({ signalled: 1, revisions: 1 });
});

test("a held wait_for_input is a durable wait, not lost work", async () => {
  const ctx = await fixture();
  await declareInputWait(ctx.parent.id, "1 hour");
  await loseWake(ctx.parent.id);
  expect(await reconcileOnce(ctx.parent.id)).toEqual({ signalled: 0, revisions: 0 });
});

// A pending input the wake policy holds (here a child result behind a
// completed goal) makes the peek say runnable; the expired wait is still work
// of its own and must not be hidden behind that input.
test("a wait_for_input whose deadline passed is woken behind a held machine input", async () => {
  const ctx = await fixture();
  await shared.admin`insert into session_goals (account_id, workspace_id, session_id, text, status)
    values (${ctx.grant.accountId}, ${ctx.grant.workspaceId!}, ${ctx.parent.id}, 'settled goal', 'completed')`;
  await pendingResult(ctx);
  await declareInputWait(ctx.parent.id, "-5 minutes");
  await loseWake(ctx.parent.id);
  expect(await reconcileOnce(ctx.parent.id)).toEqual({ signalled: 1, revisions: 1 });
  const [wake] = await shared.admin<Array<{ reason: string }>>`
    select reason from session_workflow_wake_outbox where session_id = ${ctx.parent.id}`;
  expect(wake!.reason).toBe("session_work_reconcile:input_wait");
});

// The old child-result scanner also required every attempt to be quiesced,
// which admission never required: a closed attempt without its receipt does
// not hold a child result the claim admits, so the result is still work.
test("a closed unquiesced attempt does not hold a child result admission accepts", async () => {
  const ctx = await fixture();
  const updateId = await pendingResult(ctx);
  await shared.admin`update session_turn_attempts set quiesced_at = null, outcome = 'interrupted_recoverable'
    where session_id = ${ctx.parent.id}`;
  await loseWake(ctx.parent.id);
  expect(await reconcileOnce(ctx.parent.id)).toEqual({ signalled: 1, revisions: 1 });
  const [wake] = await shared.admin<Array<{ reason: string }>>`
    select reason from session_workflow_wake_outbox where session_id = ${ctx.parent.id}`;
  expect(wake!.reason).toBe("session_work_reconcile:machine_input");
  const claimed = await claimNext(ctx);
  if (claimed.action !== "claimed") throw new Error("repaired result was not claimed");
  const batch = await listSessionSystemUpdatesForTurn(
    client.db,
    ctx.grant.workspaceId!,
    ctx.parent.id,
    claimed.turn.id,
  );
  expect(batch.map((update) => update.id)).toContain(updateId);
});

/** The session's last finished turn declared `wait_for_input` until now + `offset`. */
async function declareInputWait(sessionId: string, offset: string) {
  await shared.admin`update sessions set
    input_wait_turn_id = (select turn.id from session_turns turn where turn.session_id = sessions.id
      and turn.finished_at is not null order by turn.finished_at desc limit 1),
    input_wait_until = now() + ${offset}::interval,
    input_wait_reason = 'waiting for a build',
    input_wait_set_at = now() - interval '10 minutes'
    where id = ${sessionId}`;
}

test("a child result for a parent with an active goal is repaired", async () => {
  const ctx = await fixture();
  await shared.admin`insert into session_goals (account_id, workspace_id, session_id, text, status)
    values (${ctx.grant.accountId}, ${ctx.grant.workspaceId!}, ${ctx.parent.id}, 'open goal', 'active')`;
  const updateId = await pendingResult(ctx);
  expect(await reconcileOnce(ctx.parent.id)).toEqual({ signalled: 1, revisions: 1 });
  const claimed = await claimNext(ctx);
  if (claimed.action !== "claimed") throw new Error("repaired result was not claimed");
  const batch = await listSessionSystemUpdatesForTurn(
    client.db,
    ctx.grant.workspaceId!,
    ctx.parent.id,
    claimed.turn.id,
  );
  expect(batch.map((update) => update.id)).toContain(updateId);
});

test("an idle session without work is never woken", async () => {
  const ctx = await fixture();
  await loseWake(ctx.parent.id);
  expect(await reconcileOnce(ctx.parent.id)).toEqual({ signalled: 0, revisions: 0 });
});

async function armGoal(ctx: Awaited<ReturnType<typeof fixture>>) {
  await shared.admin`insert into session_goals
    (account_id, workspace_id, session_id, text, status, continuation_wake_revision)
    values (${ctx.grant.accountId}, ${ctx.grant.workspaceId!}, ${ctx.parent.id}, 'armed', 'active', 1)`;
}

async function turnCount(sessionId: string) {
  const [row] = await shared.admin<Array<{ turns: number }>>`
    select count(*)::int as turns from session_turns where session_id = ${sessionId}`;
  return row!.turns;
}

// An armed goal continuation is the workflow's own work: its wake
// materializes the continuation. The reconciler wakes it and creates nothing.
test("an armed goal continuation whose wake was lost is woken without materializing a turn", async () => {
  const ctx = await fixture();
  await armGoal(ctx);
  await loseWake(ctx.parent.id);
  const turns = await turnCount(ctx.parent.id);
  expect(await reconcileOnce(ctx.parent.id)).toEqual({ signalled: 1, revisions: 1 });
  const [wake] = await shared.admin<Array<{ reason: string; pending: boolean }>>`
    select reason, wake_revision > delivered_revision as pending
    from session_workflow_wake_outbox where session_id = ${ctx.parent.id}`;
  // A transport ACK is not consumption: the wake stays pending until the
  // workflow observes the continuation.
  expect(wake).toEqual({ reason: "session_work_reconcile:goal_continuation", pending: true });
  expect((await reconcileOnce(ctx.parent.id)).revisions).toBe(0);
  expect(await turnCount(ctx.parent.id)).toBe(turns);
  expect(
    await shared.admin`select continuation_observed_revision::int as seen
      from session_goals where session_id = ${ctx.parent.id}`,
  ).toEqual([{ seen: 0 }]);
});

test("a lost goal backoff wake is restored at its original deadline", async () => {
  const ctx = await fixture();
  await armGoal(ctx);
  await loseWake(ctx.parent.id);
  const [scheduled] = await shared.admin<Array<{ next_attempt_at: Date; wake_revision: number }>>`
    update session_workflow_wake_outbox set reason = 'goal_idle_backoff',
      next_attempt_at = now() + interval '1 hour'
    where session_id = ${ctx.parent.id}
    returning next_attempt_at, wake_revision::int`;
  await repairMissedSessionWorkflowWakes(services([]));
  const [repaired] = await shared.admin`select reason, next_attempt_at, wake_revision::int,
      wake_revision > delivered_revision as pending
    from session_workflow_wake_outbox where session_id = ${ctx.parent.id}`;
  expect(repaired).toEqual({
    reason: "goal_idle_backoff",
    next_attempt_at: scheduled!.next_attempt_at,
    wake_revision: scheduled!.wake_revision + 1,
    pending: true,
  });
});

// Each of these makes the goal materializer decline without observing the
// continuation; the obligation's own unblocking wakes it.
for (const hold of ["held_wait", "codex_failover_exhausted", "paused"] as const) {
  test(`an armed goal continuation is not woken while ${hold.replaceAll("_", " ")}`, async () => {
    const ctx = await fixture();
    await armGoal(ctx);
    if (hold === "held_wait") await declareInputWait(ctx.parent.id, "1 hour");
    if (hold === "codex_failover_exhausted") {
      await shared.admin`update session_goals set continuation_suppressed_turn_id = (
          select turn.id from session_turns turn where turn.session_id = ${ctx.parent.id}
            and turn.finished_at is not null order by turn.finished_at desc limit 1)
        where session_id = ${ctx.parent.id}`;
    }
    if (hold === "paused") await pauseTarget(ctx, ctx.parent.id);
    await loseWake(ctx.parent.id);
    expect(await reconcileOnce(ctx.parent.id)).toEqual({ signalled: 0, revisions: 0 });
  });
}

// The wake was acknowledged while durable work remained: the reconciler
// re-arms it without creating a turn or consuming the input itself.
test("re-arms an acknowledged wake for a runnable prompt without inventing another turn", async () => {
  const { child, grant } = await fixture();
  const { turn } = await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: child.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  await loseWake(child.id);
  const turns = await turnCount(child.id);
  expect(await reconcileOnce(child.id)).toEqual({ signalled: 1, revisions: 1 });
  expect(await turnCount(child.id)).toBe(turns);
  const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
    sessionId: child.id,
    workflowId: `session-${child.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  expect(claimed).toMatchObject({ action: "claimed", turn: { id: turn.id } });
});

test("content-free discovery inherits only the existing wake dispatcher owner and runtime ACL", async () => {
  const [posture] = await shared.admin`
    select repair.proowner = wake.proowner as same_owner, repair.prosecdef as definer,
      repair.proconfig = array['search_path=pg_catalog, pg_temp', 'plan_cache_mode=force_generic_plan']::text[]
        as safe_path,
      has_function_privilege('opengeni_app', repair.oid, 'EXECUTE') as app_execute,
      exists (select 1 from aclexplode(coalesce(repair.proacl, acldefault('f', repair.proowner))) acl
        where acl.grantee = 0 and acl.privilege_type = 'EXECUTE') as public_execute
    from pg_proc repair, pg_proc wake
    where repair.oid = 'opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)'::regprocedure
      and wake.oid = 'opengeni_private.claim_session_workflow_wakes(integer)'::regprocedure`;
  expect(posture).toEqual({
    same_owner: true,
    definer: true,
    safe_path: true,
    app_execute: true,
    public_execute: false,
  });
});
