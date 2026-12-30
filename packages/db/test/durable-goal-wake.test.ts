// opengeni:test-bounds-tolerate-load: the bounds are bytes, revisions, positions and due times that only get easier to meet later
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  SESSION_GOAL_CONTEXT_LABEL,
  SESSION_GOAL_TEXT_MAX_BYTES,
  type McpPersonalConnectionDelegation,
} from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  addSessionSystemUpdate,
  addSessionSystemUpdateWithSourceMutation,
  armSubscriptionCoreCodexCapacityWait,
  appendSessionEventsForTurnAttempt,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  bindScheduledTaskRunSessionInTransaction,
  claimSessionWorkForAttempt,
  clearSessionGoal,
  createDb,
  createScheduledTask,
  createScheduledTaskRun,
  createSession,
  evaluateGoalContinuation,
  getSessionGoalWithContinuation,
  getSession,
  listSessionsForSubject,
  listSessionDiscoverySummaries,
  getSessionMcpMonitoringSummary,
  getScheduledTargetSessionExecution,
  getScheduledTaskPersonalResourceAuthoritySubject,
  getScheduledTaskRevisionAuthority,
  getScheduledTaskRunAcceptedExecution,
  peekSessionWork,
  requestSessionCompaction,
  settleSessionInputWait,
  settleSessionIdleWithParentOutbox,
  waitForSessionInputWithEvent,
  initializeSessionStartAtomically,
  listOutstandingSessionSystemUpdates,
  listSessionGoalRevisions,
  listSessionSystemUpdatesForTurn,
  materializeGoalContinuation,
  markSessionWorkflowWakeDelivered,
  mutateSessionControlInTransaction,
  projectSessionGoalPromptField,
  recoverSessionDispatch,
  recordSessionGoalProgressWithEvent,
  recordSkippedContextCompaction,
  reconcileSubscriptionCoreCodexCapacityWait,
  sendAgentMessageInTransaction,
  sessionHasWork,
  settleScheduledTaskRunInTransaction,
  setSessionGoalStatusWithEvent,
  GoalStoppedWithFailedChatError,
  steerAgentSessionInTransaction,
  submitHumanPromptInTransaction,
  updateSessionGoalWithEvent,
  upsertSessionGoalWithEvent,
  withWorkspaceSessionActivityRls as withWorkspaceRls,
  withWorkspaceSubjectSessionActivityRls as withWorkspaceSubjectRls,
} from "../src/index";
import { reconcileSessionWorkWith } from "../src/session-work-reconciler";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("durable-goal-wake");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function runningGoalFixture(
  options: {
    withAncestor?: boolean;
    mutationPolicy?: "review_changes" | "preserve_intent" | "autonomous_adaptation";
    personalConnectionDelegations?:
      | McpPersonalConnectionDelegation[]
      | ((subjectId: string) => McpPersonalConnectionDelegation[]);
  } = {},
) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "goal-wake-test",
    accountExternalId: `account-${suffix}`,
    accountName: "Goal wake test",
    workspaceExternalSource: "goal-wake-test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Goal wake test",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const personalConnectionDelegations =
    typeof options.personalConnectionDelegations === "function"
      ? options.personalConnectionDelegations(grant.subjectId)
      : (options.personalConnectionDelegations ?? []);
  if (personalConnectionDelegations.length) {
    await shared.admin`insert into organization_memberships
      (account_id, subject_id, status, personal_workspace_id)
      values (${grant.accountId}, ${grant.subjectId}, 'active', ${grant.workspaceId!})
      on conflict (account_id, subject_id) do nothing`;
    await shared.admin`insert into workspace_memberships (account_id, workspace_id, subject_id)
      values (${grant.accountId}, ${grant.workspaceId!}, ${grant.subjectId})
      on conflict (workspace_id, subject_id) do nothing`;
    for (const connection of personalConnectionDelegations) {
      connection.originWorkspaceId = grant.workspaceId!;
      await shared.admin.begin(async (tx) => {
        await tx`select set_config('opengeni.account_id', ${grant.accountId}, true),
          set_config('opengeni.workspace_id', ${grant.workspaceId!}, true),
          set_config('opengeni.subject_id', ${grant.subjectId}, true)`;
        await tx`insert into connections
          (id, account_id, workspace_id, subject_id, provider_domain, kind, credential_encrypted)
          values (${connection.connectionId}, ${grant.accountId}, ${grant.workspaceId!},
            ${grant.subjectId}, ${connection.providerDomain}, ${connection.kind!}, 'fixture-ciphertext')`;
      });
    }
  }
  const ancestor = options.withAncestor
    ? await createSession(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        initialMessage: "ancestor",
        resources: [],
        tools: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium" as const,
        latencyMode: "standard" as const,
        sandboxBackend: "none",
      })
    : null;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    ...(ancestor ? { parentSessionId: ancestor.id } : {}),
    initialMessage: "start",
    resources: [],
    tools: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
    personalConnectionDelegations,
  });
  const initialized = await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    clientEventId: `initial:${session.id}`,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: {
      text: "Finish the durable wake proof",
      mutationPolicy: options.mutationPolicy ?? "preserve_intent",
    },
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`Initial turn was not claimed`);
  return {
    grant,
    ancestor,
    session,
    initialized,
    turn: claimed.turn,
    attemptId,
  };
}

type GoalFixture = Awaited<ReturnType<typeof runningGoalFixture>>;

function goalCommand(
  ctx: GoalFixture,
  input: {
    attemptId: string;
    executionGeneration: number;
    operationKey: string;
  },
) {
  return {
    accountId: ctx.grant.accountId,
    actor: {
      type: "agent_attempt" as const,
      sessionId: ctx.session.id,
      turnId: ctx.turn.id,
      attemptId: input.attemptId,
      executionGeneration: input.executionGeneration,
    },
    operationKey: input.operationKey,
  };
}

async function beforeLockTimeout<T>(work: Promise<T>): Promise<T> {
  const timeout = Symbol("lock inversion timeout");
  const completed = await Promise.race([work, Bun.sleep(3_000).then(() => timeout)]);
  expect(completed).not.toBe(timeout);
  if (completed === timeout) throw new Error("goal mutation lock inversion timed out");
  return completed as T;
}

async function expectRejectionContaining(
  work: PromiseLike<unknown>,
  expectedMessage: string,
): Promise<void> {
  let rejection: unknown;
  try {
    await work;
  } catch (error) {
    rejection = error;
  }
  expect(rejection).toBeInstanceOf(Error);
  expect((rejection as Error).message).toContain(expectedMessage);
}

async function settleIdle(ctx: GoalFixture) {
  const settled = await applySessionTurnSettlement(client.db, ctx.grant.workspaceId!, {
    sessionId: ctx.session.id,
    turnId: ctx.turn.id,
    triggerEventId: ctx.turn.triggerEventId,
    attemptId: ctx.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: "turn.completed", payload: { reason: "test" } }],
  });
  expect(settled.action).toBe("settled");
}

function materialize(ctx: GoalFixture) {
  return materializeGoalContinuation(client.db, {
    accountId: ctx.grant.accountId,
    workspaceId: ctx.grant.workspaceId!,
    sessionId: ctx.session.id,
    workflowId: `session-${ctx.session.id}`,
    defaultMaxAutoContinuations: null,
    budgetBlocked: null,
    policy: {
      model: "scripted-model",
      reasoningEffort: "low",
      latencyMode: "standard" as const,
      turnExecutionPolicy: {
        schemaVersion: 1,
        productModelId: "scripted-model",
        requestedModelId: null,
        modelSource: "continuation",
        reasoningEffort: "low",
        reasoningSource: "continuation",
        latencyMode: "standard",
        latencyModeSource: "continuation",
        providerId: "scripted-provider",
        upstreamModelId: "scripted-model",
        wireApi: "responses",
        credentialSource: { kind: "deployment", mechanism: "none" },
        billing: { upstreamPayer: "deployment", metering: "external" },
        definitionVersion: `sha256:${"0".repeat(64)}`,
      },
      tools: [],
      sandboxBackend: "none",
    },
    prompt: (goal, count) => `continue ${goal.text} (${count})`,
  });
}

async function counts(ctx: GoalFixture) {
  const [goal] = await shared.admin`
    select auto_continuations, continuation_wake_revision, continuation_observed_revision
    from session_goals
    where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}`;
  const [updates] = await shared.admin`
    select count(*)::int as count from session_system_updates
    where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
      and kind = 'goal_continuation'`;
  const [usage] = await shared.admin`
    select count(*)::int as count from usage_events
    where workspace_id = ${ctx.grant.workspaceId!}
      and idempotency_key like 'agent_run.created:goal:%'`;
  const [events] = await shared.admin`
    select count(*)::int as count from session_events
    where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
      and type = 'goal.continuation'`;
  return {
    autoContinuations: Number(goal!.auto_continuations),
    wakeRevision: Number(goal!.continuation_wake_revision),
    observedRevision: Number(goal!.continuation_observed_revision),
    updates: Number(updates!.count),
    usage: Number(usage!.count),
    events: Number(events!.count),
  };
}

describe("durable active-goal wake", () => {
  test("Resume during accepted work validates its frozen causal human", async () => {
    const ctx = await runningGoalFixture();
    await setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
      status: "paused",
      pausedReason: "api",
      event: { type: "goal.paused", actor: "api", reason: "api" },
    });
    const resumed = await setSessionGoalStatusWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      {
        status: "active",
        beforeResume: async (_tx, _session, causalTurn) => {
          expect(causalTurn).toEqual({
            id: ctx.turn.id,
            initiatingHumanSubjectId: ctx.grant.subjectId,
          });
        },
        event: { type: "goal.resumed", actor: "api" },
      },
    );
    expect(resumed.goal.status).toBe("active");
    expect(resumed.workflowWakeRevision).toBeNull();
  });

  test("Resume validates locked causal work before changing counters, events or wakes", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    await materialize(ctx);
    await setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
      status: "paused",
      rationale: "Selected model unavailable",
      pausedReason: "model_unavailable",
      event: {
        type: "goal.paused",
        actor: "api",
        reason: "model_unavailable",
      },
    });
    const before = await getSessionGoalWithContinuation(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    const readWake = () =>
      shared.admin`select * from session_workflow_wake_outbox where session_id = ${ctx.session.id}`;
    const wakeBefore = await readWake();
    const [sessionBefore] =
      await shared.admin`select last_sequence from session_event_cursors where session_id = ${ctx.session.id}`;
    expect(before?.autoContinuations).toBe(1);
    let validations = 0;
    const validate = async (
      _tx: unknown,
      session: { model: string; latencyMode: string },
      causalTurn: {
        id: string;
        initiatingHumanSubjectId: string | null;
      } | null,
    ) => {
      validations += 1;
      expect(session.model).toBe("scripted-model");
      expect(session.latencyMode).toBe("standard");
      expect(causalTurn).toEqual({
        id: ctx.turn.id,
        initiatingHumanSubjectId: ctx.grant.subjectId,
      });
    };
    await expectRejectionContaining(
      setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
        status: "active",
        beforeResume: async (...args) => {
          await validate(...args);
          throw new Error("Choose an available model before resuming.");
        },
        event: { type: "goal.resumed", actor: "api" },
      }),
      "Choose an available model",
    );
    expect(
      await getSessionGoalWithContinuation(client.db, ctx.grant.workspaceId!, ctx.session.id),
    ).toEqual(before);
    expect(await readWake()).toEqual(wakeBefore);
    const [sessionAfter] =
      await shared.admin`select last_sequence from session_event_cursors where session_id = ${ctx.session.id}`;
    expect(sessionAfter).toEqual(sessionBefore);
    const resumed = await setSessionGoalStatusWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      {
        status: "active",
        beforeResume: validate,
        event: { type: "goal.resumed", actor: "api" },
      },
    );
    expect(resumed.goal.status).toBe("active");
    expect(resumed.goal.autoContinuations).toBe(0);
    expect(resumed.goal.rationale).toBeNull();
    expect(resumed.events.map((event) => event.type)).toEqual(["goal.resumed"]);
    expect(resumed.workflowWakeRevision).not.toBeNull();
    const replay = await setSessionGoalStatusWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      {
        status: "active",
        beforeResume: validate,
        event: { type: "goal.resumed", actor: "api" },
      },
    );
    expect(replay.changed).toBe(false);
    expect(replay.events).toEqual([]);
    expect(validations).toBe(2);
  });

  test("model admission pauses keep their specific cause without spending continuation budget", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    const result = await evaluateGoalContinuation(client.db, {
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      budgetBlocked: "The selected model is unavailable. Choose another model.",
      budgetPausedReason: "model_unavailable",
    });
    expect(result.decision).toBe("paused");
    const goal = await getSessionGoalWithContinuation(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    expect(goal?.pausedReason).toBe("model_unavailable");
    expect(goal?.rationale).toContain("Choose another model");
    expect(goal?.autoContinuations).toBe(0);
  });

  test("agent goal_set rejects live goals and replaces completed goals", async () => {
    const ctx = await runningGoalFixture();
    await expect(
      upsertSessionGoalWithEvent(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
        text: "Agent must not replace this goal",
        createdBy: "agent",
        actor: "agent",
      }),
    ).rejects.toThrow("agent goal_set cannot replace a goal while it is active");
    expect(
      (await getSessionGoalWithContinuation(client.db, ctx.grant.workspaceId!, ctx.session.id))
        ?.text,
    ).toBe("Finish the durable wake proof");

    await setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
      status: "completed",
      evidence: "The original objective is done",
      event: {
        type: "goal.completed",
        evidence: "The original objective is done",
      },
    });
    const replacement = await upsertSessionGoalWithEvent(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      text: "Pursue the next durable objective",
      createdBy: "agent",
      actor: "agent",
    });
    expect(replacement.replaced).toBe(true);
    expect(replacement.goal).toMatchObject({
      status: "active",
      text: "Pursue the next durable objective",
      evidence: null,
      objectiveRevision: 2,
    });
    expect(replacement.events.map((event) => event.type)).toEqual(["goal.set"]);
  });

  test("accepted turns freeze exact goal or no-goal authority and recovery reuses it", async () => {
    const ctx = await runningGoalFixture();
    expect(ctx.turn.goalSnapshot).toMatchObject({
      state: "active",
      text: "Finish the durable wake proof",
      objectiveRevision: 1,
      mutationPolicy: "preserve_intent",
    });
    const initialHistory = await shared.admin<Array<{ item: Record<string, unknown> }>>`
      select item_ordered::jsonb as item from session_history_items
      where workspace_id = ${ctx.grant.workspaceId!}
        and session_id = ${ctx.session.id}
        and turn_id = ${ctx.turn.id}
      order by position`;
    expect(JSON.stringify(initialHistory[0]?.item)).toContain(SESSION_GOAL_CONTEXT_LABEL);
    expect(JSON.stringify(initialHistory[0]?.item)).toContain("Finish the durable wake proof");

    await withWorkspaceSubjectRls(client.db, ctx.grant.workspaceId!, ctx.grant.subjectId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          subjectId: ctx.grant.subjectId,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "additional context that must not redirect the goal",
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
    );
    const current = await getSessionGoalWithContinuation(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    if (!current) throw new Error("goal fixture missing");
    await updateSessionGoalWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
      text: "Redirected after both turns were accepted",
      changeKind: "replacement",
      rationale: "explicit API redirect",
      expectedObjectiveRevision: current.objectiveRevision,
      actor: "api",
    });

    const queued = await shared.admin<Array<{ goal_snapshot: Record<string, unknown> }>>`
      select goal_snapshot from session_turns
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
        and status = 'queued'
      order by position limit 1`;
    expect(queued[0]?.goal_snapshot).toMatchObject({
      state: "active",
      text: "Finish the durable wake proof",
      objectiveRevision: 1,
    });

    expect(
      (
        await recoverSessionDispatch(client.db, ctx.grant.workspaceId!, {
          sessionId: ctx.session.id,
          attemptId: ctx.attemptId,
          timeoutType: "HEARTBEAT",
          maxRedispatches: 3,
        })
      ).action,
    ).toBe("recovering");
    const recovered = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(recovered.action).toBe("claimed");
    if (recovered.action !== "claimed") throw new Error("recovery was not claimed");
    expect(recovered.turn.goalSnapshot).toMatchObject({
      text: "Finish the durable wake proof",
      objectiveRevision: 1,
    });
    const recoveredHistory = await shared.admin<Array<{ item: Record<string, unknown> }>>`
      select item_ordered::jsonb as item from session_history_items
      where workspace_id = ${ctx.grant.workspaceId!}
        and session_id = ${ctx.session.id}
        and turn_id = ${ctx.turn.id}
      order by position`;
    expect(recoveredHistory).toEqual(initialHistory);
  });

  test("a goal created after a no-goal turn is queued cannot leak into that turn", async () => {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "goal-snapshot-test",
      accountExternalId: `account-${suffix}`,
      accountName: "Goal snapshot test",
      workspaceExternalSource: "goal-snapshot-test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Goal snapshot test",
      subjectId: `subject-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "queue without a standing goal",
      resources: [],
      tools: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
    });
    const initialized = await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      clientEventId: `initial:${session.id}`,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    if (!initialized.turn) throw new Error("initial turn missing");
    await upsertSessionGoalWithEvent(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      text: "Created only after acceptance",
      createdBy: "api",
      actor: "api",
    });
    const [row] = await shared.admin<Array<{ goal_snapshot: Record<string, unknown> }>>`
      select goal_snapshot from session_turns where id = ${initialized.turn.id}`;
    expect(row?.goal_snapshot).toMatchObject({ state: "none" });
    const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claimed.action).toBe("claimed");
    if (claimed.action !== "claimed") throw new Error("no-goal turn was not claimed");
    expect(claimed.turn.goalSnapshot).toMatchObject({ state: "none" });
  });

  test("legacy null snapshots reconstruct resumed lifecycle with the prior full objective", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    await setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
      status: "paused",
      rationale: "test pause",
      pausedReason: "api",
      event: { type: "goal.paused", actor: "api", reason: "api" },
    });
    await setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
      status: "active",
      event: { type: "goal.resumed", actor: "api" },
    });
    await withWorkspaceSubjectRls(client.db, ctx.grant.workspaceId!, ctx.grant.subjectId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          subjectId: ctx.grant.subjectId,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "work accepted after resume",
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
    );
    const [queued] = await shared.admin<Array<{ id: string }>>`
      select id from session_turns
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
        and status = 'queued'
      order by created_at desc limit 1`;
    if (!queued) throw new Error("post-resume turn missing");
    await shared.admin`alter table session_turns disable trigger session_turns_goal_snapshot_immutable`;
    try {
      await shared.admin`update session_turns set goal_snapshot = null where id = ${queued.id}`;
    } finally {
      await shared.admin`alter table session_turns enable trigger session_turns_goal_snapshot_immutable`;
    }
    const recovered = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(recovered.action).toBe("claimed");
    if (recovered.action !== "claimed") throw new Error("legacy turn was not reclaimed");
    expect(recovered.turn.goalSnapshot).toMatchObject({
      state: "active",
      text: "Finish the durable wake proof",
      objectiveRevision: 1,
    });
  });

  test("oversized legacy goals remain lifecycle-safe and freeze one bounded exact projection", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    const legacyText = `legacy-${"🙂".repeat(3_000)}`;
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        update session_goals set text = ${legacyText}
        where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}`;
    });

    await setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
      status: "paused",
      rationale: "legacy lifecycle update remains legal",
      pausedReason: "api",
      event: { type: "goal.paused", actor: "api", reason: "api" },
    });
    await setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
      status: "active",
      event: { type: "goal.resumed", actor: "api" },
    });
    await withWorkspaceSubjectRls(client.db, ctx.grant.workspaceId!, ctx.grant.subjectId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          subjectId: ctx.grant.subjectId,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "accept a turn against the legacy goal",
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
    );
    const [queued] = await shared.admin<Array<{ id: string; goal_snapshot: { text: string } }>>`
      select id, goal_snapshot from session_turns
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
        and status = 'queued'
      order by created_at desc limit 1`;
    if (!queued) throw new Error("legacy projection turn missing");
    const expected = projectSessionGoalPromptField(legacyText, SESSION_GOAL_TEXT_MAX_BYTES);
    const [sqlProjection] = await shared.admin<Array<{ value: string }>>`
      select session_goal_prompt_projection(${legacyText}, ${SESSION_GOAL_TEXT_MAX_BYTES}) as value`;
    expect(sqlProjection?.value).toBe(expected);
    expect(queued.goal_snapshot.text).toBe(expected);
    expect(Buffer.byteLength(queued.goal_snapshot.text, "utf8")).toBeLessThanOrEqual(
      SESSION_GOAL_TEXT_MAX_BYTES,
    );
    expect(Buffer.byteLength(queued.goal_snapshot.text, "utf8")).toBeGreaterThan(
      SESSION_GOAL_TEXT_MAX_BYTES - 4,
    );
    expect(queued.goal_snapshot.text).toContain(
      `[truncated; original UTF-8 bytes=${Buffer.byteLength(legacyText, "utf8")}]`,
    );
    const [canonical] = await shared.admin<Array<{ text: string }>>`
      select text from session_goals where session_id = ${ctx.session.id}`;
    expect(canonical?.text).toBe(legacyText);

    const legacyAttemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: legacyAttemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claimed.action).toBe("claimed");
    if (claimed.action !== "claimed") throw new Error("legacy projection turn was not claimed");
    expect(claimed.turn.goalSnapshot).toMatchObject({ text: expected });
    expect(
      (
        await recoverSessionDispatch(client.db, ctx.grant.workspaceId!, {
          sessionId: ctx.session.id,
          attemptId: legacyAttemptId,
          timeoutType: "HEARTBEAT",
          maxRedispatches: 3,
        })
      ).action,
    ).toBe("recovering");
    const recovered = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(recovered.action).toBe("claimed");
    if (recovered.action !== "claimed") throw new Error("legacy projection recovery failed");
    expect(recovered.turn.goalSnapshot).toMatchObject({ text: expected });

    await expectRejectionContaining(
      shared.admin`
        update session_goals set text = ${`${legacyText}x`}
        where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}`,
      "goal text exceeds 8192 UTF-8 bytes",
    );
  });

  test("the message that resumes a paused goal freezes it as active; intent pauses stay paused", async () => {
    // `running`: Steer into the live turn. `requires_action`: Steer into a
    // turn waiting on an approval, which this transaction settles as
    // superseded after it locked the goal row.
    const cases: Array<{
      pausedReason: string;
      delivery: "send" | "steer";
      current?: "running" | "requires_action";
    }> = [
      ...["max_auto_continuations", "continuation_failed", "continuation_failure_limit"].flatMap(
        (pausedReason) => [
          { pausedReason, delivery: "send" as const },
          { pausedReason, delivery: "steer" as const, current: "running" as const },
          { pausedReason, delivery: "steer" as const, current: "requires_action" as const },
        ],
      ),
      { pausedReason: "user_pause", delivery: "send" },
      { pausedReason: "api", delivery: "send" },
      { pausedReason: "agent", delivery: "send" },
    ];
    for (const { pausedReason, delivery, current } of cases) {
      const ctx = await runningGoalFixture();
      if (delivery === "send") await settleIdle(ctx);
      if (current === "requires_action") {
        await shared.admin.begin(async (tx) => {
          await tx`update session_turn_attempts set state = 'closed', outcome = 'requires_action',
            closed_at = now(), quiesced_at = now() where id = ${ctx.attemptId}`;
          await tx`update session_turns set status = 'requires_action', active_attempt_id = null
            where id = ${ctx.turn.id}`;
          await tx`update sessions set status = 'requires_action' where id = ${ctx.session.id}`;
        });
      }
      await setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
        status: "paused",
        rationale: `paused: ${pausedReason}`,
        pausedReason,
        event: { type: "goal.paused", actor: "api", reason: pausedReason },
      });
      const submitted = await withWorkspaceSubjectRls(
        client.db,
        ctx.grant.workspaceId!,
        ctx.grant.subjectId,
        (db) =>
          db.transaction((tx) =>
            submitHumanPromptInTransaction(tx as unknown as typeof db, {
              accountId: ctx.grant.accountId,
              workspaceId: ctx.grant.workspaceId!,
              sessionId: ctx.session.id,
              subjectId: ctx.grant.subjectId,
              actor: { type: "human", subjectId: ctx.grant.subjectId },
              operationKey: crypto.randomUUID(),
              delivery,
              text: "is it done yet?",
              resources: [],
              reasoningEffortFallback: "low",
              source: "user",
            }),
          ),
      );
      const resumes = !["user_pause", "api", "agent"].includes(pausedReason);
      const state = resumes ? "active" : "paused";
      const [turn] = await shared.admin<Array<{ goal_snapshot: Record<string, unknown> }>>`
        select goal_snapshot from session_turns where id = ${submitted.turnId}`;
      expect({ pausedReason, delivery, current, snapshot: turn?.goal_snapshot?.state }).toEqual({
        pausedReason,
        delivery,
        current,
        snapshot: state,
      });
      if (current === "requires_action") {
        const [previous] = await shared.admin<Array<{ status: string }>>`
          select status from session_turns where id = ${ctx.turn.id}`;
        expect(previous?.status).toBe("superseded");
        expect(submitted.events.map((event) => event.type)).toContain("turn.superseded");
      }
      const [goal] = await shared.admin<Array<{ status: string }>>`
        select status from session_goals where session_id = ${ctx.session.id}`;
      expect(goal?.status).toBe(state);
      const types = submitted.events.map((event) => event.type);
      expect(types.filter((type) => type === "goal.resumed")).toHaveLength(resumes ? 1 : 0);
      if (resumes) {
        expect(types.indexOf("goal.resumed")).toBeGreaterThan(types.indexOf("turn.queued"));
        expect(
          submitted.events.find((event) => event.type === "goal.resumed")?.payload,
        ).toMatchObject({
          reason: "external_input",
          cause: { kind: "human_prompt", turnId: submitted.turnId },
        });
      }
    }
  }, 120_000);

  test("API redirect wakes an idle goal while policy-controlled agent changes remain fenced", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    const original = await getSessionGoalWithContinuation(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    if (!original) throw new Error("goal fixture missing");
    const redirected = await upsertSessionGoalWithEvent(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      text: "Explicit human redirect",
      successCriteria: "The redirected objective is pursued",
      mutationPolicy: "review_changes",
      expectedObjectiveRevision: original.objectiveRevision,
      changeKind: "replacement",
      changeRationale: "user changed direction",
      createdBy: "api",
      actor: "api",
    });
    expect(redirected).toMatchObject({
      replaced: true,
      goal: { objectiveRevision: 2, mutationPolicy: "review_changes" },
    });
    expect(redirected.workflowWakeRevision).toBeNumber();
    expect((await materialize(ctx)).action).toBe("continue");

    const attempt = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(attempt.action).toBe("claimed");
    if (attempt.action !== "claimed") throw new Error("redirect wake was not claimable");
    const proposed = await updateSessionGoalWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      {
        text: "Agent replacement awaiting review",
        changeKind: "replacement",
        rationale: "new evidence suggests a different objective",
        expectedObjectiveRevision: redirected.goal.objectiveRevision,
        actor: "agent",
        command: {
          accountId: ctx.grant.accountId,
          actor: {
            type: "agent_attempt",
            sessionId: ctx.session.id,
            turnId: attempt.turn.id,
            attemptId: attempt.turn.activeAttemptId!,
            executionGeneration: attempt.turn.executionGeneration,
          },
          operationKey: crypto.randomUUID(),
        },
      },
    );
    expect(proposed).toMatchObject({
      outcome: "proposed",
      goal: { text: "Explicit human redirect", objectiveRevision: 2 },
    });
    expect(proposed.proposalId).toBeTruthy();
    const revisions = await listSessionGoalRevisions(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    const proposal = revisions.find((revision) => revision.id === proposed.proposalId);
    expect(proposal).toMatchObject({
      disposition: "proposed",
      text: "Agent replacement awaiting review",
      baseObjectiveRevision: 2,
    });
    if (!proposal) throw new Error("persisted proposal missing");
    const applied = await upsertSessionGoalWithEvent(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      text: proposal.text,
      successCriteria: proposal.successCriteria,
      mutationPolicy: proposal.mutationPolicy,
      expectedObjectiveRevision: 2,
      expectedGoalId: proposal.goalId,
      changeKind: proposal.changeKind,
      changeRationale: "user accepted the reviewed proposal",
      sourceProposalId: proposal.id,
      createdBy: "api",
      actor: "api",
    });
    expect(applied.goal).toMatchObject({
      text: "Agent replacement awaiting review",
      objectiveRevision: 3,
    });
    const afterApply = await listSessionGoalRevisions(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    expect(afterApply).toContainEqual(
      expect.objectContaining({
        disposition: "applied",
        resultObjectiveRevision: 3,
        proposalId: proposal.id,
      }),
    );
    expect(afterApply.find((revision) => revision.id === proposal.id)?.disposition).toBe(
      "proposed",
    );
    await expectRejectionContaining(
      shared.admin`update session_goal_revisions set rationale = 'mutated' where id = ${proposal.id}`,
      "session goal revisions are immutable",
    );
    await expectRejectionContaining(
      shared.admin`delete from session_goal_revisions where id = ${proposal.id}`,
      "session goal revisions are immutable",
    );
    await expect(
      upsertSessionGoalWithEvent(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
        text: proposal.text,
        successCriteria: proposal.successCriteria,
        mutationPolicy: proposal.mutationPolicy,
        expectedObjectiveRevision: 2,
        expectedGoalId: proposal.goalId,
        changeKind: proposal.changeKind,
        changeRationale: "stale duplicate apply",
        sourceProposalId: proposal.id,
        createdBy: "api",
        actor: "api",
      }),
    ).rejects.toThrow("expected 2, current 3");
  });

  test("goal progress is idempotent and does not mutate semantic or wake revisions", async () => {
    const ctx = await runningGoalFixture();
    const before = await getSessionGoalWithContinuation(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    if (!before) throw new Error("goal fixture missing");
    const operationKey = crypto.randomUUID();
    const progress = await recordSessionGoalProgressWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      {
        progressNote: "Implemented and verified one concrete slice",
        command: goalCommand(ctx, {
          attemptId: ctx.attemptId,
          executionGeneration: ctx.turn.executionGeneration,
          operationKey,
        }),
      },
    );
    expect(progress).toMatchObject({
      replay: false,
      goal: { version: before.version },
    });
    expect(progress.goal.objectiveRevision).toBe(before.objectiveRevision);
    const replay = await recordSessionGoalProgressWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      {
        progressNote: "Implemented and verified one concrete slice",
        command: goalCommand(ctx, {
          attemptId: ctx.attemptId,
          executionGeneration: ctx.turn.executionGeneration,
          operationKey,
        }),
      },
    );
    expect(replay).toMatchObject({ replay: true, events: [] });
  });

  test("preserve-intent refinements and autonomous adaptations apply without proposal", async () => {
    const ctx = await runningGoalFixture();
    const refined = await updateSessionGoalWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      {
        text: "Finish the durable wake proof with focused verification",
        changeKind: "refinement",
        rationale: "clarifies the unchanged delivery intent",
        expectedObjectiveRevision: 1,
        actor: "agent",
        command: goalCommand(ctx, {
          attemptId: ctx.attemptId,
          executionGeneration: ctx.turn.executionGeneration,
          operationKey: crypto.randomUUID(),
        }),
      },
    );
    expect(refined).toMatchObject({
      outcome: "applied",
      goal: { objectiveRevision: 2 },
    });

    const autonomous = await upsertSessionGoalWithEvent(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      text: refined.goal.text,
      successCriteria: refined.goal.successCriteria,
      mutationPolicy: "autonomous_adaptation",
      expectedObjectiveRevision: 2,
      changeKind: "refinement",
      changeRationale: "user enables autonomous adaptation",
      createdBy: "api",
      actor: "api",
    });
    const adapted = await updateSessionGoalWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      {
        text: "Adapt autonomously to prove the alternate durable wake path",
        changeKind: "adaptation",
        rationale: "the primary path is unavailable and equivalent evidence is available",
        expectedObjectiveRevision: autonomous.goal.objectiveRevision,
        actor: "agent",
        command: goalCommand(ctx, {
          attemptId: ctx.attemptId,
          executionGeneration: ctx.turn.executionGeneration,
          operationKey: crypto.randomUUID(),
        }),
      },
    );
    expect(adapted).toMatchObject({
      outcome: "applied",
      goal: { objectiveRevision: 4 },
    });
  });

  test("goal continuation freezes the exact finished causal turn authority and lineage", async () => {
    const connectionId = crypto.randomUUID();
    const ctx = await runningGoalFixture({
      personalConnectionDelegations: (subjectId) => [
        {
          serverId: "linear",
          connectionId,
          ownerSubjectId: subjectId,
          providerDomain: "linear.app",
          kind: "oauth2",
        },
      ],
    });
    const personalGitHubDelegation: McpPersonalConnectionDelegation = {
      serverId: "github:personal",
      connectionId: crypto.randomUUID(),
      originWorkspaceId: crypto.randomUUID(),
      ownerSubjectId: ctx.grant.subjectId,
      providerDomain: "github.com",
      kind: "oauth2",
      connectionType: "github_personal",
      userDelegation: {
        organizationId: crypto.randomUUID(),
        authorityId: crypto.randomUUID(),
        authorityGeneration: 1,
        workspaceId: crypto.randomUUID(),
        sessionId: null,
        action: "connection.use",
        mode: "always",
        context: "workspace_shared",
        authorityEpoch: null,
        grantId: crypto.randomUUID(),
        grantGeneration: 1,
      },
      personalGitHubRepositorySelection: {
        credentialBindingId: crypto.randomUUID(),
        connectionAuthorityGeneration: 1,
        selectionGeneration: 1,
        repositories: [
          {
            repositoryId: "9007199254740993123",
            fullName: "octocat/private-repository",
            canonicalUrl: "https://github.com/octocat/private-repository",
            ref: "main",
            access: "read",
            selectionGeneration: 1,
          },
        ],
      },
    };
    const delegations = [...ctx.turn.personalConnectionDelegations, personalGitHubDelegation];
    // Simulate the accepted personal-GitHub snapshot and verify that durable
    // same-session work preserves its live-revalidated authority.
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        update session_turns
        set personal_connection_delegations = ${tx.json(delegations)}::jsonb
        where workspace_id = ${ctx.grant.workspaceId!}
          and session_id = ${ctx.session.id}
          and id = ${ctx.turn.id}
      `;
    });
    const successorDelegations = delegations;
    await settleIdle(ctx);

    expect((await materialize(ctx)).action).toBe("continue");
    const [materialized] = await shared.admin<
      Array<{
        personal_connection_delegations: McpPersonalConnectionDelegation[];
        lineage: Record<string, unknown>;
      }>
    >`
      select personal_connection_delegations, lineage
      from session_system_updates
      where workspace_id = ${ctx.grant.workspaceId!}
        and session_id = ${ctx.session.id}
        and kind = 'goal_continuation'
    `;
    expect(materialized?.personal_connection_delegations).toEqual(successorDelegations);
    expect(materialized?.lineage).toMatchObject({ causalTurnId: ctx.turn.id });

    const replacementDelegations: McpPersonalConnectionDelegation[] = [
      {
        ...delegations[0]!,
        connectionId: crypto.randomUUID(),
      },
    ];
    await shared.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${ctx.grant.accountId}, true),
        set_config('opengeni.workspace_id', ${ctx.grant.workspaceId!}, true),
        set_config('opengeni.subject_id', ${ctx.grant.subjectId}, true)`;
      await tx`insert into connections
        (id, account_id, workspace_id, subject_id, provider_domain, kind, credential_encrypted)
        values (${replacementDelegations[0]!.connectionId}, ${ctx.grant.accountId},
          ${ctx.grant.workspaceId!}, ${ctx.grant.subjectId}, 'linear.app', 'oauth2', 'fixture-ciphertext')`;
    });
    await withWorkspaceSubjectRls(client.db, ctx.grant.workspaceId!, ctx.grant.subjectId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          subjectId: ctx.grant.subjectId,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "new unrelated human work",
          resources: [],
          model: "scripted-model",
          reasoningEffort: "low",
          reasoningEffortFallback: "low",
          source: "user",
          personalConnectionDelegations: replacementDelegations,
        }),
      ),
    );
    const [afterUnrelatedTurn] = await shared.admin<
      Array<{
        personal_connection_delegations: McpPersonalConnectionDelegation[];
      }>
    >`
      select personal_connection_delegations
      from session_system_updates
      where workspace_id = ${ctx.grant.workspaceId!}
        and session_id = ${ctx.session.id}
        and kind = 'goal_continuation'
    `;
    expect(afterUnrelatedTurn?.personal_connection_delegations).toEqual(successorDelegations);
  });

  test("terminal settlement atomically arms an admitted-idle goal and its workflow outbox", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);

    expect(await counts(ctx)).toMatchObject({
      wakeRevision: 1,
      observedRevision: 0,
      updates: 0,
      usage: 0,
      events: 0,
    });
    const projection = await getSessionGoalWithContinuation(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    expect(projection?.continuation).toMatchObject({
      state: "scheduled",
      reason: "wake_pending",
      wakeRevision: 1,
      observedRevision: 0,
    });
    const [wake] = await shared.admin`
      select reason, wake_revision, delivered_revision
      from session_workflow_wake_outbox where session_id = ${ctx.session.id}`;
    expect(wake).toMatchObject({ reason: "goal_turn_settled" });
    expect(Number(wake!.wake_revision)).toBeGreaterThan(Number(wake!.delivered_revision));

    // A historical late failure attached to an already-delivered workflow
    // nudge does not describe the still-pending goal obligation.
    await shared.admin`
      update session_workflow_wake_outbox
      set delivered_revision = wake_revision, last_error = 'late duplicate failure'
      where session_id = ${ctx.session.id}`;
    expect(
      (await getSessionGoalWithContinuation(client.db, ctx.grant.workspaceId!, ctx.session.id))
        ?.continuation,
    ).toMatchObject({
      state: "scheduled",
      reason: "wake_pending",
      lastError: null,
    });
  });

  test("bounded terminal settlement can suppress autonomous continuation for an active goal", async () => {
    const ctx = await runningGoalFixture();
    const settled = await applySessionTurnSettlement(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      turnId: ctx.turn.id,
      triggerEventId: ctx.turn.triggerEventId,
      attemptId: ctx.attemptId,
      turnStatus: "failed",
      sessionStatus: "idle",
      activeTurnId: null,
      suppressGoalContinuation: true,
      events: [{ type: "turn.failed", payload: { code: "bounded_terminal_test" } }],
    });

    expect(settled.action).toBe("settled");
    const [suppression] = await shared.admin<
      Array<{ continuation_suppressed_turn_id: string | null }>
    >`
      select continuation_suppressed_turn_id
      from session_goals
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}`;
    expect(suppression?.continuation_suppressed_turn_id).toBe(ctx.turn.id);
    expect(await counts(ctx)).toEqual({
      autoContinuations: 0,
      wakeRevision: 0,
      observedRevision: 0,
      updates: 0,
      usage: 0,
      events: 0,
    });
    expect(
      await evaluateGoalContinuation(client.db, {
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
      }),
    ).toEqual({ decision: "none" });
    expect(await materialize(ctx)).toEqual({ action: "none", events: [] });
    expect(await counts(ctx)).toEqual({
      autoContinuations: 0,
      wakeRevision: 0,
      observedRevision: 0,
      updates: 0,
      usage: 0,
      events: 0,
    });
    expect(
      (await getSessionGoalWithContinuation(client.db, ctx.grant.workspaceId!, ctx.session.id))
        ?.status,
    ).toBe("active");

    await withWorkspaceSubjectRls(client.db, ctx.grant.workspaceId!, ctx.grant.subjectId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          subjectId: ctx.grant.subjectId,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "new work after bounded Codex failover exhaustion",
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
    );
    expect(
      await evaluateGoalContinuation(client.db, {
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
      }),
    ).toEqual({ decision: "queue" });
    expect((await materialize(ctx)).action).toBe("queue");

    const humanAttemptId = crypto.randomUUID();
    const humanClaim = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: humanAttemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(humanClaim.action).toBe("claimed");
    if (humanClaim.action !== "claimed") throw new Error("new human work was not claimed");
    expect(humanClaim.turn.source).toBe("user");
    const humanSettled = await applySessionTurnSettlement(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      turnId: humanClaim.turn.id,
      triggerEventId: humanClaim.turn.triggerEventId,
      attemptId: humanAttemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { reason: "new_external_work" } }],
    });
    expect(humanSettled.action).toBe("settled");
    const [rearmed] = await shared.admin<
      Array<{
        continuation_suppressed_turn_id: string | null;
        continuation_wake_revision: string | number;
      }>
    >`
      select continuation_suppressed_turn_id, continuation_wake_revision
      from session_goals
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}`;
    expect(rearmed?.continuation_suppressed_turn_id).toBeNull();
    expect(Number(rearmed?.continuation_wake_revision)).toBe(1);
    expect((await materialize(ctx)).action).toBe("continue");
  });

  test("concurrent evaluators and a lost COMMIT response materialize one update, event, and usage row", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);

    const firstWave = await Promise.all(Array.from({ length: 8 }, () => materialize(ctx)));
    expect(firstWave.every((result) => result.action === "continue")).toBe(true);
    // The caller loses the successful response and retries the same obligation.
    expect((await materialize(ctx)).action).toBe("continue");
    expect(await counts(ctx)).toEqual({
      autoContinuations: 1,
      wakeRevision: 1,
      observedRevision: 1,
      updates: 1,
      usage: 1,
      events: 1,
    });
    expect(
      (await getSessionGoalWithContinuation(client.db, ctx.grant.workspaceId!, ctx.session.id))
        ?.continuation,
    ).toMatchObject({ state: "scheduled", reason: "continuation_pending" });
  });

  test("quarantines malformed legacy versions and materializes valid work exactly once", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    const [goal] = await shared.admin<{ id: string }[]>`
      select id
      from session_goals
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}`;
    if (!goal) throw new Error("goal fixture was not created");
    const malformedPrefix = `malformed-goal-continuation:${crypto.randomUUID()}:`;
    const malformedCases = [
      { label: "absent", goalVersion: undefined },
      { label: "json-null", goalVersion: null },
      { label: "non-number", goalVersion: "not-an-integer" },
      { label: "non-positive", goalVersion: 0 },
      { label: "mismatched", goalVersion: 2 },
    ] as const;
    for (const malformed of malformedCases) {
      await shared.admin`
        insert into session_system_updates (
          account_id, workspace_id, session_id, kind, source_id,
          dedupe_key, summary, payload
        ) values (
          ${ctx.grant.accountId}, ${ctx.grant.workspaceId!}, ${ctx.session.id},
          'goal_continuation', ${goal.id},
          ${`${malformedPrefix}${malformed.label}`}, 'legacy malformed continuation',
          ${shared.admin.json({
            type: "goal_continuation",
            goalId: goal.id,
            ...(malformed.goalVersion === undefined ? {} : { goalVersion: malformed.goalVersion }),
            prompt: "continue from the legacy obligation",
            policy: {
              model: "scripted-model",
              reasoningEffort: "low",
              tools: [],
              sandboxBackend: "none",
            },
          })}
        )`;
    }

    // The read path ignores the malformed row rather than casting it or
    // reporting a false continuation_pending state.
    expect(
      (await getSessionGoalWithContinuation(client.db, ctx.grant.workspaceId!, ctx.session.id))
        ?.continuation,
    ).toMatchObject({ state: "scheduled", reason: "wake_pending" });

    expect((await materialize(ctx)).action).toBe("continue");
    expect((await materialize(ctx)).action).toBe("continue");

    const quarantined = await shared.admin<
      Array<{
        dedupe_key: string;
        state: string;
        classification: string;
        summary: string;
        payload: Record<string, unknown>;
        lineage: Record<string, unknown>;
        raw_goal_version: string | null;
      }>
    >`
      select dedupe_key, state, classification, summary, payload, lineage,
        payload -> 'quarantine' ->> 'rawGoalVersion' as raw_goal_version
      from session_system_updates
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
        and dedupe_key like ${`${malformedPrefix}%`}
      order by dedupe_key`;
    expect(quarantined).toHaveLength(malformedCases.length);
    expect(
      quarantined.map(({ dedupe_key, raw_goal_version }) => [
        dedupe_key.slice(malformedPrefix.length),
        raw_goal_version,
      ]),
    ).toEqual([
      ["absent", null],
      ["json-null", null],
      ["mismatched", "2"],
      ["non-number", "not-an-integer"],
      ["non-positive", "0"],
    ]);
    for (const row of quarantined) {
      expect(row).toMatchObject({
        state: "failed",
        classification: "failure",
        summary: "Malformed goal continuation quarantined: malformed_goal_version",
        payload: {
          type: "goal_continuation",
          goalId: goal.id,
          goalVersion: 1,
          prompt: "continue from the legacy obligation",
          quarantine: {
            reason: "malformed_goal_version",
            expectedGoalVersion: 1,
          },
        },
        lineage: {
          quarantine: {
            reason: "malformed_goal_version",
            expectedGoalVersion: 1,
          },
        },
      });
    }

    const outstanding = await listOutstandingSessionSystemUpdates(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    expect(outstanding).toHaveLength(1);
    expect(outstanding[0]).toMatchObject({
      state: "pending",
      payload: { type: "goal_continuation", goalId: goal.id, goalVersion: 1 },
    });
    expect(await counts(ctx)).toEqual({
      autoContinuations: 1,
      wakeRevision: 1,
      observedRevision: 1,
      updates: malformedCases.length + 1,
      usage: 1,
      events: 1,
    });
  });

  test("a recovered attempt reconciles an ambiguously committed goal update without overwriting newer truth", async () => {
    const ctx = await runningGoalFixture({
      mutationPolicy: "autonomous_adaptation",
    });
    const firstKey = crypto.randomUUID();
    const secondKey = crypto.randomUUID();

    await expect(
      (async () => {
        await updateSessionGoalWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
          text: "Committed before the caller lost its response",
          progressNote: "first attempt persisted",
          changeKind: "refinement",
          rationale: "preserve the accepted objective while recording recovery evidence",
          expectedObjectiveRevision: 1,
          actor: "agent",
          command: goalCommand(ctx, {
            attemptId: ctx.attemptId,
            executionGeneration: ctx.turn.executionGeneration,
            operationKey: firstKey,
          }),
        });
        throw new Error("simulated caller-visible response loss after commit");
      })(),
    ).rejects.toThrow("simulated caller-visible response loss after commit");

    const recovered = await recoverSessionDispatch(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      attemptId: ctx.attemptId,
      timeoutType: "HEARTBEAT",
      maxRedispatches: 3,
    });
    expect(recovered.action).toBe("recovering");

    const replacementAttemptId = crypto.randomUUID();
    const replacement = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: replacementAttemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(replacement.action).toBe("claimed");
    if (replacement.action !== "claimed") throw new Error("replacement attempt was not claimed");
    expect(replacement.turn.id).toBe(ctx.turn.id);
    expect(replacement.turn.executionGeneration).toBe(ctx.turn.executionGeneration + 1);

    const replayed = await updateSessionGoalWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      {
        text: "Committed before the caller lost its response",
        progressNote: "first attempt persisted",
        changeKind: "refinement",
        rationale: "preserve the accepted objective while recording recovery evidence",
        expectedObjectiveRevision: 1,
        actor: "agent",
        command: goalCommand(ctx, {
          attemptId: replacementAttemptId,
          executionGeneration: replacement.turn.executionGeneration,
          operationKey: firstKey,
        }),
      },
    );
    expect(replayed).toMatchObject({
      replay: true,
      events: [],
      goal: { version: 2 },
    });
    expect(replayed.operationId).toBeTruthy();

    const newer = await updateSessionGoalWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      {
        text: "Newer recovered-attempt direction remains authoritative",
        progressNote: "replacement attempt advanced the goal",
        changeKind: "adaptation",
        rationale: "the recovered attempt received newer authoritative direction",
        expectedObjectiveRevision: 2,
        actor: "agent",
        command: goalCommand(ctx, {
          attemptId: replacementAttemptId,
          executionGeneration: replacement.turn.executionGeneration,
          operationKey: secondKey,
        }),
      },
    );
    expect(newer).toMatchObject({ replay: false, goal: { version: 3 } });
    expect(newer.operationId).not.toBe(replayed.operationId);
    if (!replayed.operationId || !newer.operationId) {
      throw new Error("receipted goal updates must return operation IDs");
    }

    const oldReplay = await updateSessionGoalWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      {
        text: "Committed before the caller lost its response",
        progressNote: "first attempt persisted",
        changeKind: "refinement",
        rationale: "preserve the accepted objective while recording recovery evidence",
        expectedObjectiveRevision: 1,
        actor: "agent",
        command: goalCommand(ctx, {
          attemptId: replacementAttemptId,
          executionGeneration: replacement.turn.executionGeneration,
          operationKey: firstKey,
        }),
      },
    );
    expect(oldReplay).toMatchObject({
      replay: true,
      operationId: replayed.operationId,
      events: [],
      goal: {
        version: 2,
        text: "Committed before the caller lost its response",
      },
    });
    expect(
      (await getSessionGoalWithContinuation(client.db, ctx.grant.workspaceId!, ctx.session.id))
        ?.version,
    ).toBe(3);

    await expect(
      updateSessionGoalWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
        text: "Conflicting reuse must not apply",
        changeKind: "replacement",
        rationale: "exercise conflicting receipt reuse",
        expectedObjectiveRevision: 3,
        actor: "agent",
        command: goalCommand(ctx, {
          attemptId: replacementAttemptId,
          executionGeneration: replacement.turn.executionGeneration,
          operationKey: firstKey,
        }),
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });

    const receipts = await shared.admin<
      Array<{
        id: string;
        operationKey: string;
        actorAttemptId: string;
        goalVersion: number;
      }>
    >`
      select id, operation_key as "operationKey", actor_attempt_id as "actorAttemptId",
             (result ->> 'goalVersion')::int as "goalVersion"
      from session_command_receipts
      where workspace_id = ${ctx.grant.workspaceId!}
        and target_session_id = ${ctx.session.id}
        and action = 'goal.update'
      order by created_at, id`;
    expect([...receipts]).toEqual([
      {
        id: replayed.operationId,
        operationKey: firstKey,
        actorAttemptId: ctx.attemptId,
        goalVersion: 2,
      },
      {
        id: newer.operationId,
        operationKey: secondKey,
        actorAttemptId: replacementAttemptId,
        goalVersion: 3,
      },
    ]);
    const [eventCount] = await shared.admin`
      select count(*)::int as count
      from session_events
      where workspace_id = ${ctx.grant.workspaceId!}
        and session_id = ${ctx.session.id}
        and type = 'goal.updated'`;
    expect(Number(eventCount!.count)).toBe(2);

    const settled = await applySessionTurnSettlement(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      turnId: replacement.turn.id,
      triggerEventId: replacement.turn.triggerEventId,
      attemptId: replacementAttemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { reason: "test" } }],
    });
    expect(settled.action).toBe("settled");
    expect((await materialize(ctx)).action).toBe("continue");
    const [continuation] = await shared.admin<{ payload: { goalVersion?: number } }[]>`
      select payload
      from session_system_updates
      where workspace_id = ${ctx.grant.workspaceId!}
        and session_id = ${ctx.session.id}
        and kind = 'goal_continuation'`;
    expect(continuation?.payload.goalVersion).toBe(3);
  });

  test("projects only a live goal attempt as running while worker recovery is scheduled", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    expect((await materialize(ctx)).action).toBe("continue");
    const [pendingContinuation] = await shared.admin<
      Array<{ summary: string; payload: { prompt?: string } }>
    >`
      select summary, payload from session_system_updates
      where workspace_id = ${ctx.grant.workspaceId!}
        and session_id = ${ctx.session.id}
        and kind = 'goal_continuation'
        and state = 'pending'`;
    expect(pendingContinuation).toMatchObject({
      summary: "Continue active session goal",
      payload: { prompt: "continue Finish the durable wake proof (1)" },
    });

    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claimed.action).toBe("claimed");
    if (claimed.action !== "claimed") throw new Error("goal continuation was not claimed");
    expect(claimed.turn.source).toBe("goal");
    expect(claimed.turn.metadata).toMatchObject({
      turnExecutionPolicyV1: {
        productModelId: "scripted-model",
        providerId: "scripted-provider",
      },
    });
    expect(claimed.turn.initiator).toMatchObject({
      kind: "service",
      subjectId: "goal-continuation",
    });
    expect(claimed.turn.initiatingHumanSubjectId).toBe(ctx.grant.subjectId);
    const continuationHistory = await shared.admin<Array<{ item: Record<string, unknown> }>>`
      select item_ordered::jsonb as item from session_history_items
      where workspace_id = ${ctx.grant.workspaceId!}
        and session_id = ${ctx.session.id}
        and turn_id = ${claimed.turn.id}
      order by position`;
    expect(continuationHistory[0]?.item).toMatchObject({
      type: "message",
      role: "user",
    });
    const continuationModelInput = JSON.stringify(continuationHistory[0]?.item);
    expect(continuationModelInput).toContain(SESSION_GOAL_CONTEXT_LABEL);
    expect(continuationModelInput).toContain("continue Finish the durable wake proof (1)");
    expect(continuationModelInput).not.toContain("[Opengeni internal updates]");
    expect(
      continuationModelInput.match(/continue Finish the durable wake proof \(1\)/g) ?? [],
    ).toHaveLength(1);
    expect(
      (await getSessionGoalWithContinuation(client.db, ctx.grant.workspaceId!, ctx.session.id))
        ?.continuation,
    ).toMatchObject({ state: "running", reason: "goal_turn_running" });

    const recovered = await recoverSessionDispatch(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      attemptId,
      timeoutType: "HEARTBEAT",
      maxRedispatches: 3,
    });
    expect(recovered.action).toBe("recovering");
    expect(
      (await getSessionGoalWithContinuation(client.db, ctx.grant.workspaceId!, ctx.session.id))
        ?.continuation,
    ).toMatchObject({ state: "scheduled", reason: "continuation_pending" });
  });

  test("reserves running for the active goal attempt while human work remains authoritative", async () => {
    const human = await runningGoalFixture();
    expect(
      (await getSessionGoalWithContinuation(client.db, human.grant.workspaceId!, human.session.id))
        ?.continuation,
    ).toMatchObject({ state: "blocked", reason: "human_turn_running" });

    const recovered = await recoverSessionDispatch(client.db, human.grant.workspaceId!, {
      sessionId: human.session.id,
      attemptId: human.attemptId,
      timeoutType: "HEARTBEAT",
      maxRedispatches: 3,
    });
    expect(recovered.action).toBe("recovering");
    expect(
      (await getSessionGoalWithContinuation(client.db, human.grant.workspaceId!, human.session.id))
        ?.continuation,
    ).toMatchObject({ state: "scheduled", reason: "human_work_pending" });

    const goal = await runningGoalFixture();
    await settleIdle(goal);
    expect((await materialize(goal)).action).toBe("continue");
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, goal.grant.workspaceId!, {
      sessionId: goal.session.id,
      workflowId: `session-${goal.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claimed.action).toBe("claimed");
    if (claimed.action !== "claimed") throw new Error("goal continuation was not claimed");
    expect(claimed.turn.source).toBe("goal");

    await withWorkspaceSubjectRls(client.db, goal.grant.workspaceId!, goal.grant.subjectId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: goal.grant.accountId,
          workspaceId: goal.grant.workspaceId!,
          sessionId: goal.session.id,
          subjectId: goal.grant.subjectId,
          actor: { type: "human", subjectId: goal.grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "authoritative next human direction",
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
    );
    const openTurns = await shared.admin<
      Array<{ source: string; status: string; position: number }>
    >`
      select source, status, position
      from session_turns
      where workspace_id = ${goal.grant.workspaceId!} and session_id = ${goal.session.id}
        and status in ('queued', 'running')
      order by position`;
    expect(openTurns.map(({ source, status }) => ({ source, status }))).toEqual([
      { source: "user", status: "queued" },
      { source: "goal", status: "running" },
    ]);
    expect(Number(openTurns[0]!.position)).toBeLessThan(Number(openTurns[1]!.position));
    expect(
      (await getSessionGoalWithContinuation(client.db, goal.grant.workspaceId!, goal.session.id))
        ?.continuation,
    ).toMatchObject({ state: "running", reason: "goal_turn_running" });
  });

  test("keeps unrelated agent-message authority out of the canonical goal continuation", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    expect((await materialize(ctx)).action).toBe("continue");
    const contextUpdate = await addSessionSystemUpdate(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      kind: "agent_message",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: `goal-context-${crypto.randomUUID()}`,
      summary: "New execution evidence",
      payload: {
        type: "agent_message",
        text: "New execution evidence",
        operationId: crypto.randomUUID(),
      },
    });
    if (!contextUpdate.added) throw new Error("context update was not inserted");

    const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claimed.action).toBe("claimed");
    if (claimed.action !== "claimed") throw new Error("goal continuation was not claimed");
    expect(claimed.turn.source).toBe("goal");

    const [history] = await shared.admin<Array<{ item: Record<string, unknown> }>>`
      select item_ordered::jsonb as item from session_history_items
      where workspace_id = ${ctx.grant.workspaceId!}
        and session_id = ${ctx.session.id}
        and turn_id = ${claimed.turn.id}`;
    expect(history?.item).toMatchObject({ type: "message", role: "user" });
    const input = JSON.stringify(history?.item);
    expect(input).not.toContain("New execution evidence");
    const pending = await listOutstandingSessionSystemUpdates(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    expect(pending.map((update) => update.id)).toContain(contextUpdate.update.id);
    expect(input).toContain("continue Finish the durable wake proof (1)");
    expect(input).not.toContain("goal_continuation");
  });

  test("recursive Pause suppresses synthesis and Resume re-arms the same pending revision", async () => {
    const ctx = await runningGoalFixture({ withAncestor: true });
    if (!ctx.ancestor) throw new Error("ancestor fixture was not created");
    await settleIdle(ctx);

    const control = async (sessionId: string, action: "pause" | "resume") =>
      await withWorkspaceRls(client.db, ctx.grant.workspaceId!, (db) =>
        db.transaction((tx) =>
          mutateSessionControlInTransaction(tx as unknown as typeof db, {
            accountId: ctx.grant.accountId,
            workspaceId: ctx.grant.workspaceId!,
            sessionId,
            actor: { type: "human", subjectId: ctx.grant.subjectId },
            operationKey: crypto.randomUUID(),
            action,
          }),
        ),
      );

    await control(ctx.ancestor.id, "pause");
    expect(
      (await getSessionGoalWithContinuation(client.db, ctx.grant.workspaceId!, ctx.session.id))
        ?.continuation,
    ).toMatchObject({
      state: "blocked",
      reason: "workstream_paused",
      wakeRevision: 1,
      observedRevision: 0,
    });
    expect((await materialize(ctx)).action).toBe("none");
    expect(await counts(ctx)).toEqual({
      autoContinuations: 0,
      wakeRevision: 1,
      observedRevision: 0,
      updates: 0,
      usage: 0,
      events: 0,
    });

    await control(ctx.session.id, "resume");
    expect(
      (await getSessionGoalWithContinuation(client.db, ctx.grant.workspaceId!, ctx.session.id))
        ?.continuation,
    ).toMatchObject({
      state: "scheduled",
      reason: "wake_pending",
      wakeRevision: 1,
      observedRevision: 0,
    });
    expect((await materialize(ctx)).action).toBe("continue");
    expect(await counts(ctx)).toEqual({
      autoContinuations: 1,
      wakeRevision: 1,
      observedRevision: 1,
      updates: 1,
      usage: 1,
      events: 1,
    });
  });

  test("a message queued while paused runs before any goal continuation on Resume", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    const control = async (action: "pause" | "resume") =>
      await withWorkspaceRls(client.db, ctx.grant.workspaceId!, (db) =>
        db.transaction((tx) =>
          mutateSessionControlInTransaction(tx as unknown as typeof db, {
            accountId: ctx.grant.accountId,
            workspaceId: ctx.grant.workspaceId!,
            sessionId: ctx.session.id,
            actor: { type: "human", subjectId: ctx.grant.subjectId },
            operationKey: crypto.randomUUID(),
            action,
          }),
        ),
      );

    await control("pause");
    const submitted = await withWorkspaceSubjectRls(
      client.db,
      ctx.grant.workspaceId!,
      ctx.grant.subjectId,
      (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: ctx.grant.accountId,
            workspaceId: ctx.grant.workspaceId!,
            sessionId: ctx.session.id,
            subjectId: ctx.grant.subjectId,
            actor: { type: "human", subjectId: ctx.grant.subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "sent while paused",
            resources: [],
            reasoningEffortFallback: "low",
            source: "user",
          }),
        ),
    );
    expect((await materialize(ctx)).action).toBe("none");
    await control("resume");

    // The resumed workflow evaluates the goal first; the waiting message wins.
    expect((await materialize(ctx)).action).toBe("queue");
    expect(await counts(ctx)).toMatchObject({
      autoContinuations: 0,
      updates: 0,
    });
    const next = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(next.action).toBe("claimed");
    if (next.action !== "claimed") return;
    expect(next.turn.id).toBe(submitted.turn.id);
    expect(next.turn.source).toBe("user");
  });

  test("a shared-core Codex capacity wait blocks synthesis and exposes its durable retry time", async () => {
    const ctx = await runningGoalFixture();
    const goal = await getSessionGoalWithContinuation(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    if (!goal) throw new Error("goal fixture was not created");
    const armed = await armSubscriptionCoreCodexCapacityWait(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      turnId: ctx.turn.id,
      attemptId: ctx.attemptId,
      goalId: goal.id,
      goalVersion: 1,
      waitReason: "all_capacity_exhausted",
      earliestResetAt: new Date(Date.now() + 5 * 60_000),
      failurePayload: {
        error: "all connected Codex subscriptions are unavailable",
        code: "codex_usage_limit_reached",
      },
    });
    expect(armed.action).toBe("waiting");
    if (armed.action !== "waiting") throw new Error("core capacity wait was not armed");

    expect(
      (await getSessionGoalWithContinuation(client.db, ctx.grant.workspaceId!, ctx.session.id))
        ?.continuation,
    ).toMatchObject({
      state: "blocked",
      reason: "provider_backpressure",
      nextAttemptAt: armed.waiter.nextCheckAt.toISOString(),
    });
    expect((await materialize(ctx)).action).toBe("none");
    expect(await counts(ctx)).toEqual({
      autoContinuations: 0,
      wakeRevision: 0,
      observedRevision: 0,
      updates: 0,
      usage: 0,
      events: 0,
    });
    // The parked turn is not claimable while its core waiter exists.
    const claim = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claim).toMatchObject({ action: "unclaimed", reason: "no-work" });
  });

  test("terminal and corrupt idle sessions refuse or repair goal work", async () => {
    const failed = await runningGoalFixture();
    await settleIdle(failed);
    await shared.admin`
      update sessions set status = 'failed'
      where workspace_id = ${failed.grant.workspaceId!} and id = ${failed.session.id}`;
    expect((await materialize(failed)).action).toBe("none");
    expect(await counts(failed)).toMatchObject({
      updates: 0,
      usage: 0,
      events: 0,
    });

    const cancelled = await runningGoalFixture();
    await settleIdle(cancelled);
    await shared.admin`
      update sessions set status = 'cancelled'
      where workspace_id = ${cancelled.grant.workspaceId!} and id = ${cancelled.session.id}`;
    expect(
      (
        await getSessionGoalWithContinuation(
          client.db,
          cancelled.grant.workspaceId!,
          cancelled.session.id,
        )
      )?.continuation,
    ).toMatchObject({ state: "blocked", reason: "session_cancelled" });
    expect((await materialize(cancelled)).action).toBe("none");
    expect(await counts(cancelled)).toMatchObject({
      updates: 0,
      usage: 0,
      events: 0,
    });

    const corrupt = await runningGoalFixture();
    await settleIdle(corrupt);
    await shared.admin`
      update session_goals
      set continuation_observed_revision = continuation_wake_revision
      where workspace_id = ${corrupt.grant.workspaceId!} and session_id = ${corrupt.session.id}`;
    expect(
      (
        await getSessionGoalWithContinuation(
          client.db,
          corrupt.grant.workspaceId!,
          corrupt.session.id,
        )
      )?.continuation,
    ).toMatchObject({
      state: "invariant_broken",
      reason: "missing_obligation",
      wakeRevision: 1,
      observedRevision: 1,
    });
    expect((await materialize(corrupt)).action).toBe("continue");
    expect(await counts(corrupt)).toEqual({
      autoContinuations: 1,
      wakeRevision: 2,
      observedRevision: 2,
      updates: 1,
      usage: 1,
      events: 1,
    });
  });

  const faults = [
    {
      name: "evaluation mutation",
      table: "session_goals",
      timing: "before update",
      condition: "NEW.auto_continuations <> OLD.auto_continuations",
    },
    {
      name: "system update",
      table: "session_system_updates",
      timing: "before insert",
      condition: "NEW.kind = 'goal_continuation'",
    },
    {
      name: "event append",
      table: "session_events",
      timing: "before insert",
      condition: "NEW.type = 'goal.continuation'",
    },
    {
      name: "usage append",
      table: "usage_events",
      timing: "before insert",
      condition: "NEW.idempotency_key like 'agent_run.created:goal:%'",
    },
    {
      name: "goal observation",
      table: "session_goals",
      timing: "before update",
      condition: "NEW.continuation_observed_revision <> OLD.continuation_observed_revision",
    },
    {
      name: "workflow wake enqueue",
      table: "session_workflow_wake_outbox",
      timing: "before update",
      condition: "NEW.reason = 'internal_update_batch'",
    },
  ] as const;

  for (const fault of faults) {
    test(`rolls back the entire obligation at the ${fault.name} boundary`, async () => {
      const ctx = await runningGoalFixture();
      await settleIdle(ctx);
      const suffix = crypto.randomUUID().replaceAll("-", "");
      const functionName = `durable_goal_wake_fault_${suffix}`;
      const triggerName = `durable_goal_wake_fault_${suffix}`;
      await shared.admin.unsafe(`
        create function ${functionName}() returns trigger language plpgsql as $$
        begin
          raise exception 'injected durable goal wake ${fault.name} failure';
        end $$;
        create trigger ${triggerName} ${fault.timing} on ${fault.table}
        for each row when (${fault.condition}) execute function ${functionName}();
      `);
      try {
        await expect(materialize(ctx)).rejects.toThrow();
      } finally {
        await shared.admin.unsafe(`
          drop trigger if exists ${triggerName} on ${fault.table};
          drop function if exists ${functionName}();
        `);
      }
      expect(await counts(ctx)).toEqual({
        autoContinuations: 0,
        wakeRevision: 1,
        observedRevision: 0,
        updates: 0,
        usage: 0,
        events: 0,
      });
      expect((await materialize(ctx)).action).toBe("continue");
      expect(await counts(ctx)).toMatchObject({
        autoContinuations: 1,
        observedRevision: 1,
        updates: 1,
        usage: 1,
        events: 1,
      });
    });
  }

  test("a human Send supersedes a materialized continuation before claim", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    expect((await materialize(ctx)).action).toBe("continue");
    const [pending] = await shared.admin<Array<{ id: string }>>`
      select id from session_system_updates
      where workspace_id = ${ctx.grant.workspaceId!}
        and session_id = ${ctx.session.id}
        and kind = 'goal_continuation'
        and state = 'pending'`;
    if (!pending) throw new Error("materialized continuation missing");
    const submitted = await withWorkspaceSubjectRls(
      client.db,
      ctx.grant.workspaceId!,
      ctx.grant.subjectId,
      (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: ctx.grant.accountId,
            workspaceId: ctx.grant.workspaceId!,
            sessionId: ctx.session.id,
            subjectId: ctx.grant.subjectId,
            actor: { type: "human", subjectId: ctx.grant.subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "human direction wins",
            resources: [],
            reasoningEffortFallback: "low",
            source: "user",
          }),
        ),
    );
    const nextAttemptId = crypto.randomUUID();
    const next = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: nextAttemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(next.action).toBe("claimed");
    if (next.action !== "claimed") return;
    expect(next.turn.source).toBe("user");
    expect(next.turn.id).toBe(submitted.turn.id);
    const [goalTurns] = await shared.admin`
      select count(*)::int as count from session_turns
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
        and source = 'goal'`;
    expect(Number(goalTurns!.count)).toBe(0);
    const [superseded] = await shared.admin<
      Array<{ state: string; delivered_turn_id: string | null }>
    >`
      select state, delivered_turn_id
      from session_system_updates
      where id = ${pending.id}`;
    expect(superseded).toEqual({
      state: "superseded",
      delivered_turn_id: null,
    });
    const [cancelled] = await shared.admin<
      Array<{ turn_id: string | null; turn_attempt_id: string | null }>
    >`
      select turn_id, turn_attempt_id
      from session_events
      where workspace_id = ${ctx.grant.workspaceId!}
        and session_id = ${ctx.session.id}
        and type = 'system.update.cancelled'
        and payload ->> 'reason' = 'superseded_by_authoritative_input'
      order by sequence desc
      limit 1`;
    expect(cancelled).toEqual({
      turn_id: next.turn.id,
      turn_attempt_id: nextAttemptId,
    });
    expect(await counts(ctx)).toMatchObject({ autoContinuations: 0 });
    expect(
      await listSessionSystemUpdatesForTurn(
        client.db,
        ctx.grant.workspaceId!,
        ctx.session.id,
        next.turn.id,
      ),
    ).toEqual([]);
  });

  test("a realtime-delegated human turn supersedes only the pending continuation", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    expect((await materialize(ctx)).action).toBe("continue");
    const [pendingGoal] = await shared.admin<Array<{ id: string }>>`
      select id from session_system_updates
      where workspace_id = ${ctx.grant.workspaceId!}
        and session_id = ${ctx.session.id}
        and kind = 'goal_continuation'
        and state = 'pending'`;
    if (!pendingGoal) throw new Error("materialized continuation missing");
    const other = await addSessionSystemUpdate(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      kind: "agent_message",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: `realtime-context-${crypto.randomUUID()}`,
      summary: "Already projected to realtime",
      payload: {
        type: "agent_message",
        text: "Already projected to realtime",
        operationId: crypto.randomUUID(),
      },
    });
    if (!other.added) throw new Error("context update was not inserted");
    const submitted = await withWorkspaceSubjectRls(
      client.db,
      ctx.grant.workspaceId!,
      ctx.grant.subjectId,
      (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: ctx.grant.accountId,
            workspaceId: ctx.grant.workspaceId!,
            sessionId: ctx.session.id,
            subjectId: ctx.grant.subjectId,
            actor: { type: "human", subjectId: ctx.grant.subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "provider-delegated human direction",
            resources: [],
            reasoningEffortFallback: "low",
            source: "user",
          }),
        ),
    );
    await shared.admin`
      update session_turns
      set metadata = jsonb_build_object(
        'realtimeDelegation', jsonb_build_object(
          'realtimeId', ${crypto.randomUUID()}::text,
          'connectionEpoch', 1,
          'delegationItemId', ${crypto.randomUUID()}::text,
          'ledgerEntryId', ${crypto.randomUUID()}::text
        )
      )
      where id = ${submitted.turn.id}`;

    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claimed).toMatchObject({
      action: "claimed",
      turn: { id: submitted.turn.id },
    });
    const updates = await shared.admin<Array<{ id: string; state: string }>>`
      select id, state from session_system_updates
      where id in (${pendingGoal.id}, ${other.update.id})
      order by id`;
    expect(updates.find((update) => update.id === pendingGoal.id)?.state).toBe("superseded");
    expect(updates.find((update) => update.id === other.update.id)?.state).toBe("pending");
    expect(await counts(ctx)).toMatchObject({ autoContinuations: 0 });
    expect(
      await listSessionSystemUpdatesForTurn(
        client.db,
        ctx.grant.workspaceId!,
        ctx.session.id,
        submitted.turn.id,
      ),
    ).toEqual([]);
  });

  test("a racing Steer supersedes the materialized continuation", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    expect((await materialize(ctx)).action).toBe("continue");

    // PostgreSQL now() is the transaction start timestamp. Model the exact
    // race where Steer starts first, waits on materialization, then commits
    // second with an earlier created_at than the goal update.
    const operationId = crypto.randomUUID();
    await shared.admin`
      insert into session_system_updates (
        account_id, workspace_id, session_id, kind, classification, source_id,
        dedupe_key, summary, payload, lineage, state, created_at
      ) values (
        ${ctx.grant.accountId}, ${ctx.grant.workspaceId!}, ${ctx.session.id},
        'agent_steer_instruction', 'action_required', ${ctx.session.id},
        ${`durable-goal-wake-steer:${operationId}`}, 'operator direction wins',
        ${shared.admin.json({
          type: "agent_steer_instruction",
          instruction: "operator direction wins",
          operationId,
        })},
        ${shared.admin.json({})}, 'pending', now() - interval '1 day'
      )`;

    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claimed.action).toBe("claimed");
    if (claimed.action !== "claimed") throw new Error("coalesced Steer was not claimed");
    expect(claimed.turn.source).toBe("system");
    const delivered = await listSessionSystemUpdatesForTurn(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      claimed.turn.id,
    );
    expect(delivered.map((update) => update.kind)).toEqual(["agent_steer_instruction"]);
    const [superseded] = await shared.admin<Array<{ state: string }>>`
      select state from session_system_updates
      where workspace_id = ${ctx.grant.workspaceId!}
        and session_id = ${ctx.session.id}
        and kind = 'goal_continuation'`;
    expect(superseded?.state).toBe("superseded");
    expect(await counts(ctx)).toMatchObject({
      autoContinuations: 0,
      updates: 1,
      usage: 1,
    });
  });

  test("active-turn event writes and agent goal mutations complete without workspace/session lock inversion", async () => {
    const ctx = await runningGoalFixture();
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const functionName = `durable_goal_wake_slow_event_${suffix}`;
    const triggerName = `durable_goal_wake_slow_event_${suffix}`;
    await shared.admin.unsafe(`
      create function ${functionName}() returns trigger language plpgsql as $$
      begin
        perform pg_sleep(0.35);
        return NEW;
      end $$;
      create trigger ${triggerName} before insert on session_events
      for each row when (NEW.type = 'agent.message.delta') execute function ${functionName}();
    `);
    try {
      const append = appendSessionEventsForTurnAttempt(
        client.db,
        ctx.grant.workspaceId!,
        ctx.session.id,
        ctx.turn.id,
        ctx.turn.executionGeneration,
        ctx.attemptId,
        [
          {
            type: "agent.message.delta",
            payload: { text: "concurrent progress" },
          },
        ],
      );
      await Bun.sleep(50);
      const mutate = updateSessionGoalWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
        progressNote: "still making progress",
        actor: "agent",
        command: goalCommand(ctx, {
          attemptId: ctx.attemptId,
          executionGeneration: ctx.turn.executionGeneration,
          operationKey: crypto.randomUUID(),
        }),
      });
      const completed = await beforeLockTimeout(Promise.all([append, mutate]));
      expect(completed[0].accepted).toBe(true);
      expect(completed[1].events).toHaveLength(1);

      const statusMutation = await setSessionGoalStatusWithEvent(
        client.db,
        ctx.grant.workspaceId!,
        ctx.session.id,
        {
          status: "completed",
          evidence: "concurrent mutation completed",
          event: {
            type: "goal.completed",
            evidence: "concurrent mutation completed",
          },
        },
      );
      expect(statusMutation.changed).toBe(true);
      expect(statusMutation.events).toHaveLength(1);

      const setAppend = appendSessionEventsForTurnAttempt(
        client.db,
        ctx.grant.workspaceId!,
        ctx.session.id,
        ctx.turn.id,
        ctx.turn.executionGeneration,
        ctx.attemptId,
        [
          {
            type: "agent.message.delta",
            payload: { text: "concurrent goal set" },
          },
        ],
      );
      await Bun.sleep(50);
      const [setAppendResult, setMutation] = await beforeLockTimeout(
        Promise.all([
          setAppend,
          upsertSessionGoalWithEvent(client.db, {
            accountId: ctx.grant.accountId,
            workspaceId: ctx.grant.workspaceId!,
            sessionId: ctx.session.id,
            text: "replacement goal after terminal mutation",
            createdBy: "api",
            actor: "api",
          }),
        ]),
      );
      expect(setAppendResult.accepted).toBe(true);
      expect(setMutation.replaced).toBe(true);
      expect(setMutation.events).toHaveLength(1);

      const clearAppend = appendSessionEventsForTurnAttempt(
        client.db,
        ctx.grant.workspaceId!,
        ctx.session.id,
        ctx.turn.id,
        ctx.turn.executionGeneration,
        ctx.attemptId,
        [
          {
            type: "agent.message.delta",
            payload: { text: "concurrent goal clear" },
          },
        ],
      );
      await Bun.sleep(50);
      const [clearAppendResult, clearMutation] = await beforeLockTimeout(
        Promise.all([
          clearAppend,
          clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id),
        ]),
      );
      expect(clearAppendResult.accepted).toBe(true);
      expect(clearMutation.cleared).toBe(true);
      expect(clearMutation.events.map((event) => event.type)).toEqual(["goal.cleared"]);
    } finally {
      await shared.admin.unsafe(`
        drop trigger if exists ${triggerName} on session_events;
        drop function if exists ${functionName}();
      `);
    }
  });
});

describe("session-level wait_for_input", () => {
  async function waitColumns(ctx: GoalFixture) {
    const [row] = await shared.admin<
      Array<{
        input_wait_turn_id: string | null;
        input_wait_until: Date | null;
        input_wait_reason: string | null;
        input_wait_set_at: Date | null;
      }>
    >`
      select input_wait_turn_id, input_wait_until, input_wait_reason, input_wait_set_at
      from sessions
      where workspace_id = ${ctx.grant.workspaceId!} and id = ${ctx.session.id}`;
    return row!;
  }

  async function outboxRow(ctx: GoalFixture) {
    const [row] = await shared.admin<
      Array<{
        reason: string;
        wake_revision: number | string;
        delivered_revision: number | string;
        next_attempt_at: Date;
      }>
    >`
      select reason, wake_revision, delivered_revision, next_attempt_at
      from session_workflow_wake_outbox where session_id = ${ctx.session.id}`;
    return row ?? null;
  }

  function wait(
    ctx: GoalFixture,
    input: { timeoutSeconds: number; reason?: string; operationKey?: string },
  ) {
    return waitForSessionInputWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
      reason: input.reason ?? "waiting for two child sessions to report",
      timeoutSeconds: input.timeoutSeconds,
      command: goalCommand(ctx, {
        attemptId: ctx.attemptId,
        executionGeneration: ctx.turn.executionGeneration,
        operationKey: input.operationKey ?? crypto.randomUUID(),
      }),
    });
  }

  async function addAcceptedScheduledOccurrence(ctx: GoalFixture) {
    const task = await createScheduledTask(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      name: "session wait scheduled wake",
      status: "active",
      schedule: { type: "manual" },
      temporalScheduleId: `session-wait-${crypto.randomUUID()}`,
      runMode: "existing_session",
      overlapPolicy: "allow_concurrent",
      agentConfig: {
        prompt: "Re-check the deployment",
        resources: [],
        tools: [],
        metadata: {},
      },
      createdBy: { kind: "service", subjectId: "scheduler" },
      targetSessionId: ctx.session.id,
      metadata: {},
    });
    const personalResourceAuthoritySubjectId =
      await getScheduledTaskPersonalResourceAuthoritySubject(client.db, {
        accountId: task.accountId,
        workspaceId: task.workspaceId,
        taskId: task.id,
        taskAuthorityRevision: task.authorityRevision,
      });
    const targetSessionExecution = await getScheduledTargetSessionExecution(
      client.db,
      task.workspaceId,
      ctx.session.id,
      personalResourceAuthoritySubjectId,
    );
    if (!targetSessionExecution) throw new Error("scheduled target execution is unavailable");
    const causalHumanAuthority = await getScheduledTaskRevisionAuthority(client.db, {
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      taskId: task.id,
      taskAuthorityRevision: task.authorityRevision,
    });
    const runId = crypto.randomUUID();
    const run = await createScheduledTaskRun(client.db, {
      runId,
      workspaceId: task.workspaceId,
      taskId: task.id,
      taskAuthorityRevision: task.authorityRevision,
      taskExecutionDigest: task.executionDigest,
      triggerType: "scheduled",
      producerKey: `session-wait-run:${runId}`,
      acceptedExecutionSnapshot: {
        version: 1,
        task,
        resolvedModel: targetSessionExecution.model,
        resolvedReasoningEffort: targetSessionExecution.reasoningEffort,
        resolvedLatencyMode: targetSessionExecution.latencyMode,
        resolvedSandboxBackend: targetSessionExecution.sandboxBackend,
        resolvedSandboxOs: targetSessionExecution.sandboxOs,
        resolvedTools: targetSessionExecution.tools,
        resolvedFirstPartyMcpTools: targetSessionExecution.firstPartyMcpTools ?? [
          ...DEFAULT_FIRST_PARTY_MCP_TOOLS,
        ],
        resolvedFirstPartyMcpPermissions: targetSessionExecution.firstPartyMcpPermissions ?? [
          ...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
        ],
        resolvedVariableSet: null,
        resolvedRig: null,
        resolvedSlackBotConnection: null,
        targetSessionExecution,
        generatedSessionBinding: null,
        personalConnectionDelegations: [],
        personalResourceAuthoritySubjectId,
        causalHumanSubjectId:
          personalResourceAuthoritySubjectId ?? causalHumanAuthority?.subjectId ?? null,
        causalHumanAuthority,
        xaiProviderAccountAuthoritySnapshot: { version: 1, scope: "workspace" },
        claudeProviderAccountAuthoritySnapshot: {
          version: 1 as const,
          scope: "workspace" as const,
        },
        claudeAuthoritySubjectId: null,
        xaiAuthoritySubjectId: null,
        connectionAuthoritySubjectId: null,
        triggerInitiator: { kind: "service", subjectId: "scheduler" },
        agentRunUsageIdempotencyKey: null,
        incidentPreflightRequired: false,
        alertOccurrenceLabels: null,
      },
    });
    await bindScheduledTaskRunSessionInTransaction(client.db, {
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      runId: run.id,
      sessionId: ctx.session.id,
    });
    const accepted = await getScheduledTaskRunAcceptedExecution(client.db, {
      workspaceId: task.workspaceId,
      runId: run.id,
    });
    if (!accepted) throw new Error("scheduled run is missing its accepted execution");
    return await addSessionSystemUpdateWithSourceMutation(
      client.db,
      {
        accountId: task.accountId,
        workspaceId: task.workspaceId,
        sessionId: ctx.session.id,
        kind: "scheduled_occurrence",
        classification: "info",
        sourceId: run.id,
        dedupeKey: `scheduled-task-run:${run.id}`,
        summary: task.agentConfig.prompt,
        payload: {
          type: "scheduled_occurrence",
          text: task.agentConfig.prompt,
          scheduledTaskId: task.id,
          scheduledTaskRunId: run.id,
        },
        lineage: {
          scheduledTaskId: task.id,
          scheduledTaskRunId: run.id,
          causalHumanSubjectId: accepted.causalHumanSubjectId,
        },
        personalConnectionDelegations: accepted.personalConnectionDelegations,
        xaiProviderAccountAuthoritySnapshot: accepted.xaiProviderAccountAuthoritySnapshot,
        scheduledTaskRunId: run.id,
      },
      async (tx, wakeEventId) => {
        if (!wakeEventId) throw new Error("scheduled occurrence produced no wake event");
        await settleScheduledTaskRunInTransaction(tx, {
          workspaceId: task.workspaceId,
          runId: run.id,
          sessionId: ctx.session.id,
          triggerEventId: wakeEventId,
          status: "dispatched",
        });
      },
    );
  }

  async function settleClaimedIdle(
    ctx: GoalFixture,
    claimed: { turn: { id: string; triggerEventId: string } },
    attemptId: string,
  ) {
    const settled = await applySessionTurnSettlement(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { reason: "test" } }],
    });
    expect(settled.action).toBe("settled");
  }

  async function terminalOutboxes(ctx: GoalFixture) {
    return await shared.admin`select id from session_system_update_outbox
      where source_session_id = ${ctx.session.id} and kind = 'child_terminal_result'`;
  }

  function submitPrompt(ctx: GoalFixture, source: "user" | "api", text: string) {
    return withWorkspaceSubjectRls(client.db, ctx.grant.workspaceId!, ctx.grant.subjectId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          subjectId: ctx.grant.subjectId,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text,
          resources: [],
          reasoningEffortFallback: "low",
          source,
        }),
      ),
    );
  }

  async function claimNext(ctx: GoalFixture) {
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") {
      throw new Error(`expected a claimable turn, got ${claimed.action}`);
    }
    return { claimed, attemptId };
  }

  async function waitFinishedEvents(ctx: GoalFixture) {
    return await shared.admin<Array<{ payload: Record<string, unknown> }>>`
      select payload from session_events
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
        and type = 'session.wait.finished'
      order by sequence`;
  }

  // The benchmark ordering that lost a child result: the question is queued
  // while the declaring turn is still running, that turn then waits, and the
  // answer turn ends without waiting again.
  async function answerQuestionAfterWait(ctx: GoalFixture, source: "user" | "api") {
    const question = await submitPrompt(ctx, source, "how's it going?");
    const waiting = await wait(ctx, {
      timeoutSeconds: 600,
      reason: "Waiting for the child count",
    });
    await settleIdle(ctx);
    const answer = await claimNext(ctx);
    expect(answer.claimed.turn.id).toBe(question.turn.id);
    expect(answer.claimed.turn.source).toBe(source);
    await settleClaimedIdle(ctx, answer.claimed, answer.attemptId);
    return { ...waiting, answerTurnId: answer.claimed.turn.id };
  }

  // What the deadline wake tells an agent that already answered a person.
  const ANSWERED_TIMEOUT_SUMMARY =
    /^The wait_for_input deadline passed\. A person wrote at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC, and you already answered in a turn that finished at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC; do not repeat that answer\. Recheck only what you were waiting for: Waiting for the child count$/;

  async function expectAnsweredTimeoutInput(ctx: GoalFixture, answerTurnId: string) {
    const updates = await listOutstandingSessionSystemUpdates(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    expect(updates.map((update) => update.kind)).toEqual(["session_wait_timeout"]);
    expect(updates[0]!.summary).toMatch(ANSWERED_TIMEOUT_SUMMARY);
    const [turn] = await shared.admin<Array<{ created_at: Date; finished_at: Date }>>`
      select created_at, finished_at from session_turns where id = ${answerTurnId}`;
    expect(updates[0]!.payload).toMatchObject({
      type: "session_wait_timeout",
      waitTurnId: ctx.turn.id,
      reason: "Waiting for the child count",
      answeredPerson: {
        turnId: answerTurnId,
        messageAt: turn!.created_at.toISOString(),
        finishedAt: turn!.finished_at.toISOString(),
      },
    });
  }

  test.each(["user", "api"] as const)(
    "a person's %s turn that does not re-wait leaves the wait held until its own deadline",
    async (source) => {
      const ctx = await runningGoalFixture({ withAncestor: true });
      await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
      const waiting = await answerQuestionAfterWait(ctx, source);
      expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
        kind: "input-wait",
        disposition: "held",
        waitTurnId: ctx.turn.id,
        deadlineAt: waiting.deadlineAt,
      });
      expect(
        (await getSession(client.db, ctx.grant.workspaceId!, ctx.session.id))?.inputWait,
      ).toEqual({
        deadlineAt: waiting.deadlineAt,
        reason: "Waiting for the child count",
      });
      expect(
        (
          await listSessionsForSubject(client.db, ctx.grant.workspaceId!, {
            subjectId: ctx.grant.subjectId,
          })
        ).sessions.find((row) => row.id === ctx.ancestor!.id)?.treeStats?.waitingDescendants,
      ).toBe(1);
      const settle = (disposition: "held" | "timeout" | "superseded") =>
        settleSessionInputWait(client.db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          waitTurnId: ctx.turn.id,
          disposition,
        });
      // A worker that still believes the person's turn retired the wait is refused.
      expect(await settle("superseded")).toEqual({
        action: "stale",
        events: [],
      });
      expect((await waitColumns(ctx)).input_wait_turn_id).toBe(ctx.turn.id);
      expect((await settle("held")).action).toBe("held");
      expect(await waitFinishedEvents(ctx)).toHaveLength(0);

      await shared.admin`update sessions set input_wait_until = now() - interval '1 second'
        where id = ${ctx.session.id}`;
      expect(
        await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id),
      ).toMatchObject({
        kind: "input-wait",
        disposition: "timeout",
        waitTurnId: ctx.turn.id,
      });
      expect((await settle("timeout")).action).toBe("timeout");
      expect((await waitFinishedEvents(ctx)).map((event) => event.payload.outcome)).toEqual([
        "timeout",
      ]);
      // The deadline still wakes the agent once to recheck, and says that the
      // person was already answered.
      await expectAnsweredTimeoutInput(ctx, waiting.answerTurnId);
    },
  );

  test.each(["user", "api"] as const)(
    "a person's %s answer turn that ends after the deadline still gets one wake, which says the person was answered",
    async (source) => {
      const ctx = await runningGoalFixture();
      await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
      await submitPrompt(ctx, source, "and the result?");
      await wait(ctx, { timeoutSeconds: 600, reason: "Waiting for the child count" });
      await settleIdle(ctx);
      const answer = await claimNext(ctx);
      expect(answer.claimed.turn.source).toBe(source);
      // The deadline passes while the answer turn runs; it ends without
      // waiting again, as the tool contract allows.
      await shared.admin`update sessions set input_wait_until = now() - interval '1 second'
        where id = ${ctx.session.id}`;
      await settleClaimedIdle(ctx, answer.claimed, answer.attemptId);

      expect(
        await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id),
      ).toMatchObject({ kind: "input-wait", disposition: "timeout", waitTurnId: ctx.turn.id });
      const settle = (disposition: "held" | "timeout" | "superseded") =>
        settleSessionInputWait(client.db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          waitTurnId: ctx.turn.id,
          disposition,
        });
      expect((await settle("timeout")).action).toBe("timeout");
      expect((await settle("timeout")).action).toBe("stale");
      await expectAnsweredTimeoutInput(ctx, answer.claimed.turn.id);
      expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
        kind: "runnable",
      });
    },
  );

  test("a child result wakes a goalless root after a person's answer turn ended without re-waiting", async () => {
    const ctx = await runningGoalFixture();
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    const waiting = await answerQuestionAfterWait(ctx, "user");
    const childSessionId = crypto.randomUUID();
    const childResult = await addSessionSystemUpdate(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: childSessionId,
      dedupeKey: `child-completion:${childSessionId}:1`,
      summary: "A worker session you spawned has finished its work and gone idle.",
      payload: {
        type: "child_terminal_result",
        childSessionId,
        status: "idle",
      },
      lineage: {
        parentSessionId: ctx.session.id,
        parentTurnId: ctx.turn.id,
        childSessionId,
      },
    });
    if (!childResult.added) throw new Error("child result was not inserted");
    const wake = (await outboxRow(ctx))!;
    expect(Number(wake.wake_revision)).toBeGreaterThan(Number(wake.delivered_revision));
    expect(
      await markSessionWorkflowWakeDelivered(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
        temporalWorkflowId: `session-${ctx.session.id}`,
        wakeRevision: Number(wake.wake_revision),
      }),
    ).toEqual({
      action: "pending_admission",
      blocker: "pending_machine_input",
    });
    expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
      kind: "runnable",
    });

    const resumed = await claimNext(ctx);
    expect(resumed.claimed.turn.source).toBe("system");
    expect(
      (
        await listSessionSystemUpdatesForTurn(
          client.db,
          ctx.grant.workspaceId!,
          ctx.session.id,
          resumed.claimed.turn.id,
        )
      ).map((update) => update.kind),
    ).toEqual(["child_terminal_result"]);
    await settleClaimedIdle(ctx, resumed.claimed, resumed.attemptId);
    expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
      kind: "input-wait",
      disposition: "superseded",
      waitTurnId: ctx.turn.id,
      deadlineAt: waiting.deadlineAt,
    });
    const superseded = await settleSessionInputWait(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      waitTurnId: ctx.turn.id,
      disposition: "superseded",
    });
    expect(superseded.action).toBe("superseded");
    expect(superseded.events[0]!.payload).toMatchObject({ outcome: "input" });
    expect((await waitColumns(ctx)).input_wait_turn_id).toBeNull();
  });

  test("a child result wakes an idle goalless parent that is not waiting", async () => {
    // An ordinary chat (no goal) that started a worker and promised its result:
    // its turn ended without a held wait, so only the result can wake it.
    const ctx = await runningGoalFixture();
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    await settleClaimedIdle(ctx, ctx, ctx.attemptId);
    const childSessionId = crypto.randomUUID();
    const childResult = await addSessionSystemUpdate(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: childSessionId,
      dedupeKey: `child-completion:${childSessionId}:1`,
      summary: "A worker session you spawned has finished its work and gone idle.",
      payload: {
        type: "child_terminal_result",
        childSessionId,
        status: "idle",
      },
      lineage: {
        parentSessionId: ctx.session.id,
        parentTurnId: ctx.turn.id,
        childSessionId,
      },
    });
    if (!childResult.added) throw new Error("child result was not inserted");
    const wake = (await outboxRow(ctx))!;
    expect(Number(wake.wake_revision)).toBeGreaterThan(Number(wake.delivered_revision));
    const resumed = await claimNext(ctx);
    expect(
      (
        await listSessionSystemUpdatesForTurn(
          client.db,
          ctx.grant.workspaceId!,
          ctx.session.id,
          resumed.claimed.turn.id,
        )
      ).map((update) => update.kind),
    ).toEqual(["child_terminal_result"]);
  }, 180_000);

  async function addPendingChildUpdate(
    ctx: GoalFixture,
    kind: "child_terminal_result" | "child_progress",
  ) {
    const childSessionId = crypto.randomUUID();
    const common = {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      sourceId: childSessionId,
      dedupeKey: `${kind}:${childSessionId}:1`,
      lineage: {
        parentSessionId: ctx.session.id,
        parentTurnId: ctx.turn.id,
        childSessionId,
      },
    };
    const added =
      kind === "child_terminal_result"
        ? await addSessionSystemUpdate(client.db, {
            ...common,
            kind,
            classification: "success",
            summary: "A worker session you spawned has finished its work and gone idle.",
            payload: { type: kind, childSessionId, status: "idle" },
          })
        : await addSessionSystemUpdate(client.db, {
            ...common,
            kind,
            classification: "info",
            summary: "A worker session reported progress.",
            payload: {
              type: kind,
              childSessionId,
              goalId: crypto.randomUUID(),
              objectiveRevision: 1,
              operationId: crypto.randomUUID(),
              progressNote: "half of the rows are counted",
            },
          });
    if (!added.added) throw new Error(`${kind} was not inserted`);
  }

  // The reverse ordering: the awaited child result is already pending when a
  // person's queued turn is claimed, so that turn consumes it as coalesced
  // machine input. It is the input the wait was for, so it retires the wait
  // exactly like a system turn would; otherwise the session would sit
  // "waiting" until the deadline and an active goal would stall behind it.
  test.each(["with a goal", "without a goal"] as const)(
    "a person's turn that consumed the awaited child result retires the wait (%s)",
    async (variant) => {
      const ctx = await runningGoalFixture();
      if (variant === "without a goal") {
        await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
      }
      const waiting = await wait(ctx, { timeoutSeconds: 600 });
      await settleIdle(ctx);
      await addPendingChildUpdate(ctx, "child_terminal_result");
      const question = await submitPrompt(ctx, "user", "is it done yet?");
      const answer = await claimNext(ctx);
      expect(answer.claimed.turn.id).toBe(question.turn.id);
      expect(
        (
          await listSessionSystemUpdatesForTurn(
            client.db,
            ctx.grant.workspaceId!,
            ctx.session.id,
            answer.claimed.turn.id,
          )
        ).map((update) => update.kind),
      ).toEqual(["child_terminal_result"]);
      await settleClaimedIdle(ctx, answer.claimed, answer.attemptId);
      expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
        kind: "input-wait",
        disposition: "superseded",
        waitTurnId: ctx.turn.id,
        deadlineAt: waiting.deadlineAt,
      });
      expect(
        (await getSession(client.db, ctx.grant.workspaceId!, ctx.session.id))?.inputWait,
      ).toBeNull();
      const superseded = await settleSessionInputWait(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
        waitTurnId: ctx.turn.id,
        disposition: "superseded",
      });
      expect(superseded.action).toBe("superseded");
      expect(superseded.events[0]!.payload).toMatchObject({ outcome: "input" });
      if (variant === "with a goal") {
        // The goal continues now instead of stalling behind a spent wait.
        expect((await materialize(ctx)).action).toBe("continue");
      } else {
        expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
          kind: "idle",
        });
      }
    },
  );

  test("a person's turn that consumed only deferred child notices leaves the wait held", async () => {
    const ctx = await runningGoalFixture();
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    const waiting = await wait(ctx, { timeoutSeconds: 600 });
    await settleIdle(ctx);
    await addPendingChildUpdate(ctx, "child_progress");
    await submitPrompt(ctx, "user", "how's it going?");
    const answer = await claimNext(ctx);
    expect(
      (
        await listSessionSystemUpdatesForTurn(
          client.db,
          ctx.grant.workspaceId!,
          ctx.session.id,
          answer.claimed.turn.id,
        )
      ).map((update) => update.kind),
    ).toEqual(["child_progress"]);
    await settleClaimedIdle(ctx, answer.claimed, answer.attemptId);
    expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
      kind: "input-wait",
      disposition: "held",
      waitTurnId: ctx.turn.id,
      deadlineAt: waiting.deadlineAt,
    });
  });

  test.each(["system", "goal"] as const)(
    "a %s turn still supersedes a wait that outlived a person's turn",
    async (kind) => {
      const ctx = await runningGoalFixture();
      if (kind === "system") {
        await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
      }
      const waiting = await answerQuestionAfterWait(ctx, "user");
      expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
        kind: "input-wait",
        disposition: "held",
        waitTurnId: ctx.turn.id,
        deadlineAt: waiting.deadlineAt,
      });
      if (kind === "system") {
        const input = await addSessionSystemUpdate(client.db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          kind: "agent_message",
          classification: "info",
          sourceId: crypto.randomUUID(),
          dedupeKey: `agent-message-${crypto.randomUUID()}`,
          summary: "Peer session finished",
          payload: {
            type: "agent_message",
            text: "Peer session finished: PR opened",
            operationId: crypto.randomUUID(),
          },
        });
        if (!input.added) throw new Error("agent message was not inserted");
      } else {
        expect((await materialize(ctx)).action).toBe("continue");
      }
      const machine = await claimNext(ctx);
      expect(machine.claimed.turn.source).toBe(kind);
      await settleClaimedIdle(ctx, machine.claimed, machine.attemptId);
      expect(
        (await getSession(client.db, ctx.grant.workspaceId!, ctx.session.id))?.inputWait,
      ).toBeNull();
      expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
        kind: "input-wait",
        disposition: "superseded",
        waitTurnId: ctx.turn.id,
        deadlineAt: waiting.deadlineAt,
      });
    },
  );

  test("a person's own re-wait and a manual compaction keep the session waiting", async () => {
    const ctx = await runningGoalFixture();
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    await wait(ctx, { timeoutSeconds: 600 });
    await settleIdle(ctx);
    await submitPrompt(ctx, "user", "keep waiting for the child, please");
    const person = await claimNext(ctx);
    const rewait = await waitForSessionInputWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      {
        reason: "Still waiting for the child",
        timeoutSeconds: 900,
        command: {
          accountId: ctx.grant.accountId,
          actor: {
            type: "agent_attempt",
            sessionId: ctx.session.id,
            turnId: person.claimed.turn.id,
            attemptId: person.attemptId,
            executionGeneration: person.claimed.turn.executionGeneration,
          },
          operationKey: crypto.randomUUID(),
        },
      },
    );
    expect(rewait.waitTurnId).toBe(person.claimed.turn.id);
    await settleClaimedIdle(ctx, person.claimed, person.attemptId);
    const heldPeek = {
      kind: "input-wait" as const,
      disposition: "held" as const,
      waitTurnId: person.claimed.turn.id,
      deadlineAt: rewait.deadlineAt,
    };
    expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual(
      heldPeek,
    );

    // A manual compaction is maintenance a person requested; it carries no input.
    await requestSessionCompaction(client.db, ctx.grant.workspaceId!, ctx.session.id);
    const compaction = await claimNext(ctx);
    expect(compaction.claimed.turn.source).toBe("compaction");
    expect(
      await recordSkippedContextCompaction(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
        turnId: compaction.claimed.turn.id,
        expectedExecutionGeneration: compaction.claimed.turn.executionGeneration,
        expectedAttemptId: compaction.attemptId,
        reason: "replacement_unchanged",
      }),
    ).toMatchObject({ recorded: true });
    await settleClaimedIdle(ctx, compaction.claimed, compaction.attemptId);
    expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual(
      heldPeek,
    );
    expect(
      (await getSession(client.db, ctx.grant.workspaceId!, ctx.session.id))?.inputWait,
    ).toEqual({
      deadlineAt: rewait.deadlineAt,
      reason: "Still waiting for the child",
    });
  });

  // The parent's model read a child's complete answer, as `recordConsumedChildAnswers`
  // records it on the reading turn.
  async function recordAnswerRead(
    turnId: string,
    attemptId: string,
    childSessionId: string,
    sequence: number,
  ) {
    await shared.admin`update session_turns
      set metadata = jsonb_set(metadata, '{consumedChildAnswers}',
        coalesce(metadata -> 'consumedChildAnswers', '[]'::jsonb)
          || (${JSON.stringify([{ childSessionId, sequence, attemptId }])}::text)::jsonb)
      where id = ${turnId}`;
  }

  async function addAnsweredChildResult(
    ctx: GoalFixture,
    childSessionId: string,
    sequence: number,
  ) {
    const added = await addSessionSystemUpdate(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: childSessionId,
      dedupeKey: `child-completion:${childSessionId}:${sequence}`,
      summary: "A worker session you spawned has finished its work and gone idle.",
      payload: {
        type: "child_terminal_result",
        childSessionId,
        status: "idle",
        finalAnswer: {
          sequence,
          text: "42 new users",
          truncated: false,
          totalBytes: 12,
        },
      },
      lineage: {
        parentSessionId: ctx.session.id,
        parentTurnId: ctx.turn.id,
        childSessionId,
      },
    });
    if (!added.added) throw new Error("child result was not inserted");
  }

  async function childResultState(ctx: GoalFixture, childSessionId: string) {
    const [row] = await shared.admin<Array<{ state: string }>>`
      select state from session_system_updates
      where session_id = ${ctx.session.id} and kind = 'child_terminal_result'
        and source_id = ${childSessionId}`;
    return row?.state;
  }

  async function expectWaitRetiredByAnswerRead(ctx: GoalFixture, waiting: { deadlineAt: string }) {
    expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
      kind: "input-wait",
      disposition: "superseded",
      waitTurnId: ctx.turn.id,
      deadlineAt: waiting.deadlineAt,
    });
    expect(
      (await getSession(client.db, ctx.grant.workspaceId!, ctx.session.id))?.inputWait,
    ).toBeNull();
    expect(
      (
        await listSessionsForSubject(client.db, ctx.grant.workspaceId!, {
          subjectId: ctx.grant.subjectId,
        })
      ).sessions.find((row) => row.id === ctx.ancestor!.id)?.treeStats?.waitingDescendants,
    ).toBe(0);
    const settled = await settleSessionInputWait(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      waitTurnId: ctx.turn.id,
      disposition: "superseded",
    });
    expect(settled.action).toBe("superseded");
    expect(settled.events[0]!.payload).toMatchObject({ outcome: "input" });
    expect((await waitColumns(ctx)).input_wait_turn_id).toBeNull();
    expect(
      await listOutstandingSessionSystemUpdates(client.db, ctx.grant.workspaceId!, ctx.session.id),
    ).toEqual([]);
  }

  test("a person's turn that read the child's answer retires the wait when the result arrives already consumed", async () => {
    const ctx = await runningGoalFixture({ withAncestor: true });
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    const childSessionId = crypto.randomUUID();
    await submitPrompt(ctx, "user", "how's it going?");
    const waiting = await wait(ctx, {
      timeoutSeconds: 600,
      reason: "Waiting for the child count",
    });
    await settleIdle(ctx);
    const answer = await claimNext(ctx);
    await recordAnswerRead(answer.claimed.turn.id, answer.attemptId, childSessionId, 7);
    await settleClaimedIdle(ctx, answer.claimed, answer.attemptId);
    expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      kind: "input-wait",
      disposition: "held",
    });

    // The child's idle boundary commits the result seconds after its answer.
    await addAnsweredChildResult(ctx, childSessionId, 7);
    expect(await childResultState(ctx, childSessionId)).toBe("superseded");
    await expectWaitRetiredByAnswerRead(ctx, waiting);
  });

  test("a person's turn that read the child's answer retires the wait when its completion supersedes the pending result", async () => {
    const ctx = await runningGoalFixture({ withAncestor: true });
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    const childSessionId = crypto.randomUUID();
    await submitPrompt(ctx, "user", "how's it going?");
    const waiting = await wait(ctx, {
      timeoutSeconds: 600,
      reason: "Waiting for the child count",
    });
    await settleIdle(ctx);
    const answer = await claimNext(ctx);
    await addAnsweredChildResult(ctx, childSessionId, 7);
    expect(await childResultState(ctx, childSessionId)).toBe("pending");
    await recordAnswerRead(answer.claimed.turn.id, answer.attemptId, childSessionId, 7);
    await settleClaimedIdle(ctx, answer.claimed, answer.attemptId);
    expect(await childResultState(ctx, childSessionId)).toBe("superseded");
    await expectWaitRetiredByAnswerRead(ctx, waiting);
  });

  // The child answered (seq 7) and then finished its goal in a continuation
  // turn (seq 9); its result reports both parts, the answer first.
  async function addContinuedChildResult(ctx: GoalFixture, childSessionId: string) {
    const added = await addSessionSystemUpdate(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: childSessionId,
      dedupeKey: `child-completion:${childSessionId}:9`,
      summary: "A worker session you spawned has finished its work and gone idle.",
      payload: {
        type: "child_terminal_result",
        childSessionId,
        status: "idle",
        finalAnswer: {
          sequence: 7,
          text: "42 new users",
          truncated: false,
          totalBytes: 12,
          goalContinuations: [{ sequence: 9, text: "Confirmed 45 users, goal complete." }],
        },
      },
      lineage: {
        parentSessionId: ctx.session.id,
        parentTurnId: ctx.turn.id,
        childSessionId,
      },
    });
    if (!added.added) throw new Error("child result was not inserted");
  }

  for (const readBeforeWait of [[7], [7, 9]]) {
    const retires = !readBeforeWait.includes(9);
    test(`a person's turn that reads a continued child result ${retires ? "whose continuation is new retires the wait" : "read whole before the wait leaves the wait held"}`, async () => {
      const ctx = await runningGoalFixture({ withAncestor: true });
      await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
      const childSessionId = crypto.randomUUID();
      // The declaring turn read part of the child's output before it waited.
      for (const sequence of readBeforeWait) {
        await recordAnswerRead(ctx.turn.id, ctx.attemptId, childSessionId, sequence);
      }
      await submitPrompt(ctx, "user", "how's it going?");
      const waiting = await wait(ctx, {
        timeoutSeconds: 600,
        reason: "Waiting for the child",
      });
      await settleIdle(ctx);
      const answer = await claimNext(ctx);
      await recordAnswerRead(answer.claimed.turn.id, answer.attemptId, childSessionId, 7);
      await recordAnswerRead(answer.claimed.turn.id, answer.attemptId, childSessionId, 9);
      await settleClaimedIdle(ctx, answer.claimed, answer.attemptId);
      await addContinuedChildResult(ctx, childSessionId);
      expect(await childResultState(ctx, childSessionId)).toBe("superseded");
      if (retires) {
        await expectWaitRetiredByAnswerRead(ctx, waiting);
      } else {
        expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
          kind: "input-wait",
          disposition: "held",
          waitTurnId: ctx.turn.id,
          deadlineAt: waiting.deadlineAt,
        });
      }
    });
  }

  test("re-reading a child answer consumed before the wait leaves the wait held", async () => {
    const ctx = await runningGoalFixture({ withAncestor: true });
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    const earlierChildId = crypto.randomUUID();
    // The declaring turn itself read an earlier child's answer before it waited.
    await recordAnswerRead(ctx.turn.id, ctx.attemptId, earlierChildId, 3);
    await submitPrompt(ctx, "user", "what did the first worker find?");
    const waiting = await wait(ctx, {
      timeoutSeconds: 600,
      reason: "Waiting for the second child",
    });
    await settleIdle(ctx);
    await addAnsweredChildResult(ctx, earlierChildId, 3);
    expect(await childResultState(ctx, earlierChildId)).toBe("superseded");
    const answer = await claimNext(ctx);
    await recordAnswerRead(answer.claimed.turn.id, answer.attemptId, earlierChildId, 3);
    await settleClaimedIdle(ctx, answer.claimed, answer.attemptId);
    expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
      kind: "input-wait",
      disposition: "held",
      waitTurnId: ctx.turn.id,
      deadlineAt: waiting.deadlineAt,
    });
    expect(
      (await getSession(client.db, ctx.grant.workspaceId!, ctx.session.id))?.inputWait,
    ).toEqual({
      deadlineAt: waiting.deadlineAt,
      reason: "Waiting for the second child",
    });
  });

  test("active child goal suppresses idle completion until goal completion, then replays once", async () => {
    const ctx = await runningGoalFixture({ withAncestor: true });
    await settleIdle(ctx);
    for (let replay = 0; replay < 2; replay += 1) {
      expect(
        await settleSessionIdleWithParentOutbox(client.db, ctx.grant.workspaceId!, ctx.session.id),
      ).toMatchObject({ action: "settled", notifyParent: false });
    }
    expect(await terminalOutboxes(ctx)).toHaveLength(0);
    await setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
      status: "completed",
      evidence: "done",
      event: { type: "goal.completed", evidence: "done" },
    });
    for (let replay = 0; replay < 2; replay += 1) {
      expect(
        await settleSessionIdleWithParentOutbox(client.db, ctx.grant.workspaceId!, ctx.session.id),
      ).toMatchObject({ action: "settled", notifyParent: true });
    }
    expect(await terminalOutboxes(ctx)).toHaveLength(1);
  });

  test("goalless child wait and due timeout preserve obligations without terminal callbacks", async () => {
    const ctx = await runningGoalFixture({ withAncestor: true });
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    const waiting = await wait(ctx, { timeoutSeconds: 600 });
    await settleIdle(ctx);
    expect(
      await settleSessionIdleWithParentOutbox(client.db, ctx.grant.workspaceId!, ctx.session.id),
    ).toMatchObject({ action: "settled", notifyParent: false });
    expect(
      await settleSessionInputWait(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
        waitTurnId: ctx.turn.id,
        disposition: "held",
      }),
    ).toMatchObject({ action: "held" });
    expect((await outboxRow(ctx))!.next_attempt_at.getTime()).toBeLessThanOrEqual(
      Date.parse(waiting.deadlineAt),
    );
    await shared.admin`update sessions set input_wait_until = now() - interval '1 second'
      where id = ${ctx.session.id}`;
    expect(
      await settleSessionIdleWithParentOutbox(client.db, ctx.grant.workspaceId!, ctx.session.id),
    ).toMatchObject({ action: "settled", notifyParent: false });
    expect(await terminalOutboxes(ctx)).toHaveLength(0);
    expect(
      await settleSessionInputWait(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
        waitTurnId: ctx.turn.id,
        disposition: "timeout",
      }),
    ).toMatchObject({ action: "timeout" });
    expect(
      (
        await listOutstandingSessionSystemUpdates(client.db, ctx.grant.workspaceId!, ctx.session.id)
      ).some((update) => update.kind === "session_wait_timeout"),
    ).toBe(true);
  });

  test("new input supersedes a goalless wait and actual finished work still notifies once", async () => {
    const ctx = await runningGoalFixture({ withAncestor: true });
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    await wait(ctx, { timeoutSeconds: 600 });
    await settleIdle(ctx);
    await addSessionSystemUpdate(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      kind: "agent_message",
      classification: "info",
      sourceId: "test-source",
      dedupeKey: crypto.randomUUID(),
      summary: "fresh input",
      payload: {
        type: "agent_message",
        text: "fresh input",
        operationId: crypto.randomUUID(),
      },
    });
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claimed.action).toBe("claimed");
    if (claimed.action !== "claimed") throw new Error("fresh input was not claimed");
    await settleClaimedIdle(ctx, claimed, attemptId);
    for (let replay = 0; replay < 2; replay += 1) {
      expect(
        await settleSessionIdleWithParentOutbox(client.db, ctx.grant.workspaceId!, ctx.session.id),
      ).toMatchObject({ action: "settled", notifyParent: true });
    }
    expect(await terminalOutboxes(ctx)).toHaveLength(1);
  });

  test("persists a self-only wait without a goal and re-arms its durable deadline", async () => {
    const ctx = await runningGoalFixture();
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    const operationKey = crypto.randomUUID();
    const waiting = await wait(ctx, { timeoutSeconds: 600, operationKey });
    expect(waiting).toMatchObject({ replay: false, waitTurnId: ctx.turn.id });
    expect(waiting.events.map((event) => event.type)).toEqual(["session.wait.started"]);
    expect(waiting.events[0]!.payload).toMatchObject({
      waitTurnId: ctx.turn.id,
      deadlineAt: waiting.deadlineAt,
      reason: "waiting for two child sessions to report",
      actor: "agent",
    });
    const replay = await wait(ctx, { timeoutSeconds: 600, operationKey });
    expect(replay).toMatchObject({
      replay: true,
      events: [],
      waitTurnId: ctx.turn.id,
      deadlineAt: waiting.deadlineAt,
    });
    expect(await waitColumns(ctx)).toMatchObject({
      input_wait_turn_id: ctx.turn.id,
      input_wait_reason: "waiting for two child sessions to report",
    });

    await settleIdle(ctx);
    expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
      kind: "input-wait",
      disposition: "held",
      waitTurnId: ctx.turn.id,
      deadlineAt: waiting.deadlineAt,
    });
    const maintained = await settleSessionInputWait(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      waitTurnId: ctx.turn.id,
      disposition: "held",
    });
    expect(maintained.action).toBe("held");
    const wake = await outboxRow(ctx);
    expect(wake?.reason).toBe("session_input_wait_deadline");

    await shared.admin`
      update session_workflow_wake_outbox
      set delivered_revision = wake_revision
      where session_id = ${ctx.session.id}`;
    const rearmed = await settleSessionInputWait(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      waitTurnId: ctx.turn.id,
      disposition: "held",
    });
    expect(rearmed.action).toBe("held");
    const refreshedWake = await outboxRow(ctx);
    expect(Number(refreshedWake!.wake_revision)).toBeGreaterThan(
      Number(refreshedWake!.delivered_revision),
    );
    expect(refreshedWake!.next_attempt_at.toISOString()).toBe(waiting.deadlineAt);
  });

  test("fresh same-turn wait operations retain the original deadline and start receipt", async () => {
    const ctx = await runningGoalFixture();
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    const first = await wait(ctx, {
      timeoutSeconds: 600,
      reason: "Original wait",
    });
    const originalColumns = await waitColumns(ctx);
    const originalWake = await outboxRow(ctx);
    const operationKey = crypto.randomUUID();
    const duplicates = await Promise.all([
      wait(ctx, {
        timeoutSeconds: 1800,
        reason: "Changed reason",
        operationKey,
      }),
      wait(ctx, { timeoutSeconds: 3600, reason: "Concurrent wait" }),
    ]);
    for (const duplicate of duplicates) {
      expect(duplicate.deadlineAt).toBe(first.deadlineAt);
      expect(duplicate.events).toEqual([]);
    }
    expect(await waitColumns(ctx)).toEqual(originalColumns);
    expect(await outboxRow(ctx)).toEqual(originalWake);
    const replay = await wait(ctx, {
      timeoutSeconds: 1800,
      reason: "Changed reason",
      operationKey,
    });
    expect(replay.replay).toBe(true);
    expect(replay.deadlineAt).toBe(first.deadlineAt);
    expect(replay.events).toEqual([]);
  });

  test("a stored receipt never answers for a wait its turn no longer holds", async () => {
    const ctx = await runningGoalFixture();
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    const operationKey = crypto.randomUUID();
    await wait(ctx, { timeoutSeconds: 600, operationKey });
    await shared.admin`
      update sessions set input_wait_turn_id = null, input_wait_until = null,
        input_wait_reason = null, input_wait_set_at = null
      where workspace_id = ${ctx.grant.workspaceId!} and id = ${ctx.session.id}`;
    const again = await wait(ctx, { timeoutSeconds: 600, operationKey });
    expect(again).toMatchObject({ replay: false, waitTurnId: ctx.turn.id });
    expect(again.events.map((event) => event.type)).toEqual(["session.wait.started"]);
    expect(await waitColumns(ctx)).toMatchObject({
      input_wait_turn_id: ctx.turn.id,
      input_wait_until: new Date(again.deadlineAt),
    });
    // The renewed wait's own retry replays its receipt.
    expect(await wait(ctx, { timeoutSeconds: 600, operationKey })).toMatchObject({
      replay: true,
      deadlineAt: again.deadlineAt,
    });
    await settleIdle(ctx);
    await shared.admin`
      update sessions set input_wait_turn_id = null, input_wait_until = null,
        input_wait_reason = null, input_wait_set_at = null
      where workspace_id = ${ctx.grant.workspaceId!} and id = ${ctx.session.id}`;
    // A finished turn cannot register one, so its late retry fails.
    await expect(wait(ctx, { timeoutSeconds: 600, operationKey })).rejects.toThrow();
    expect((await waitColumns(ctx)).input_wait_turn_id).toBeNull();
  });

  test("a replacement attempt replays the original wait instead of moving its deadline", async () => {
    const ctx = await runningGoalFixture();
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    const operationKey = crypto.randomUUID();
    const first = await wait(ctx, { timeoutSeconds: 600, operationKey });
    const recovered = await recoverSessionDispatch(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      attemptId: ctx.attemptId,
      timeoutType: "HEARTBEAT",
      maxRedispatches: 3,
    });
    expect(recovered.action).toBe("recovering");
    const replacementAttemptId = crypto.randomUUID();
    const replacement = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: replacementAttemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(replacement.action).toBe("claimed");
    if (replacement.action !== "claimed") return;

    const replay = await waitForSessionInputWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      {
        reason: "waiting for two child sessions to report",
        timeoutSeconds: 600,
        command: {
          accountId: ctx.grant.accountId,
          actor: {
            type: "agent_attempt",
            sessionId: ctx.session.id,
            turnId: replacement.turn.id,
            attemptId: replacementAttemptId,
            executionGeneration: replacement.turn.executionGeneration,
          },
          operationKey,
        },
      },
    );
    expect(replay).toMatchObject({
      replay: true,
      events: [],
      waitTurnId: ctx.turn.id,
      deadlineAt: first.deadlineAt,
    });
    expect((await waitColumns(ctx)).input_wait_until?.toISOString()).toBe(first.deadlineAt);
    const fresh = await waitForSessionInputWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      {
        reason: "Recovered attempt still waiting",
        timeoutSeconds: 3600,
        command: {
          accountId: ctx.grant.accountId,
          actor: {
            type: "agent_attempt",
            sessionId: ctx.session.id,
            turnId: replacement.turn.id,
            attemptId: replacementAttemptId,
            executionGeneration: replacement.turn.executionGeneration,
          },
          operationKey: crypto.randomUUID(),
        },
      },
    );
    expect(fresh.deadlineAt).toBe(first.deadlineAt);
    expect(fresh.events).toEqual([]);
    await expect(wait(ctx, { timeoutSeconds: 3600 })).rejects.toThrow();
    expect((await waitColumns(ctx)).input_wait_until?.toISOString()).toBe(first.deadlineAt);
  });

  test("human and API prompts wake the session before the safety deadline", async () => {
    for (const source of ["user", "api"] as const) {
      const ctx = await runningGoalFixture();
      await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
      await wait(ctx, { timeoutSeconds: 3600 });
      await settleIdle(ctx);
      await withWorkspaceSubjectRls(client.db, ctx.grant.workspaceId!, ctx.grant.subjectId, (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: ctx.grant.accountId,
            workspaceId: ctx.grant.workspaceId!,
            sessionId: ctx.session.id,
            subjectId: ctx.grant.subjectId,
            actor: { type: "human", subjectId: ctx.grant.subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: `new ${source} input`,
            resources: [],
            reasoningEffortFallback: "low",
            source,
          }),
        ),
      );
      expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
        kind: "runnable",
      });
    }
  });

  test("a scheduled occurrence wakes a no-goal session wait", async () => {
    const ctx = await runningGoalFixture();
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    await wait(ctx, { timeoutSeconds: 3600 });
    await settleIdle(ctx);
    const scheduled = await addAcceptedScheduledOccurrence(ctx);
    if (!scheduled.added) throw new Error("scheduled input was not inserted");
    expect(scheduled.workflowWakeRevision).not.toBeNull();
    expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
      kind: "runnable",
    });
  });

  /** One idle session whose schedule fire's wake was lost (delivered to a
   * workflow run that closed without it), optionally weeks before the
   * session-work cutover. */
  async function lostScheduledFire(beforeCutover: boolean, paused = false) {
    const ctx = await runningGoalFixture();
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    await settleIdle(ctx);
    const scheduled = await addAcceptedScheduledOccurrence(ctx);
    if (!scheduled.added) throw new Error("scheduled input was not inserted");
    if (paused) await sessionControl(ctx, "pause");
    // Shift the whole history back, keeping its order.
    const [shifted] = await shared.admin<{ secs: number }[]>`
      select extract(epoch from now() - opengeni_private.session_work_cutover_v1()
        + interval '29 days')::float8 as secs`;
    const secs = beforeCutover ? shifted!.secs : 20 * 60;
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      // After the cutover the session and its fire stay newer than it.
      const created = beforeCutover ? secs : 0;
      await tx`update sessions set created_at = created_at - make_interval(secs => ${created})
        where id = ${ctx.session.id}`;
      await tx`update session_turns set created_at = created_at - make_interval(secs => ${created})
        where session_id = ${ctx.session.id}`;
      await tx`update session_system_updates
        set created_at = created_at - make_interval(secs => ${created})
        where session_id = ${ctx.session.id}`;
      await tx`update session_turn_attempts
        set started_at = started_at - make_interval(secs => ${secs}),
          closed_at = closed_at - make_interval(secs => ${secs}),
          updated_at = updated_at - make_interval(secs => ${secs})
        where session_id = ${ctx.session.id}`;
      await tx`update session_workflow_wake_outbox set delivered_revision = wake_revision,
          updated_at = updated_at - make_interval(secs => ${secs})
        where session_id = ${ctx.session.id}`;
    });
    expect(await sessionHasWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toBe(
      paused ? null : "machine_input",
    );
    const [fire] = await shared.admin<{ run_id: string }[]>`
      select scheduled_task_run_id::text as run_id from session_system_updates
      where id = ${scheduled.update.id}`;
    return { ctx, runId: fire!.run_id };
  }

  async function sessionControl(ctx: GoalFixture, action: "pause" | "resume") {
    await withWorkspaceRls(client.db, ctx.grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          action,
        }),
      ),
    );
  }

  /** One reconciler pass over just this session. */
  async function reconcileOnly(sessionId: string) {
    const only: typeof sessionHasWork = async (db, workspaceId, id) =>
      id === sessionId ? await sessionHasWork(db, workspaceId, id) : null;
    let cursor = null;
    do {
      const lap = await reconcileSessionWorkWith(only, client.db, 100, cursor);
      expect(lap.failed).toBe(0);
      cursor = lap.cursor;
    } while (cursor);
  }

  test("a schedule fire stranded before the session-work cutover is dropped, not run", async () => {
    const { ctx, runId } = await lostScheduledFire(true);
    await reconcileOnly(ctx.session.id);
    const [fire] = await shared.admin<{ state: string }[]>`
      select state from session_system_updates
      where session_id = ${ctx.session.id} and kind = 'scheduled_occurrence'`;
    expect(fire?.state).toBe("superseded");
    const [run] = await shared.admin<{ status: string; error: string | null }[]>`
      select status, error from scheduled_task_runs where id = ${runId}`;
    expect(run).toEqual({ status: "skipped", error: "scheduled_update_superseded" });
    const [wake] = await shared.admin<{ pending: boolean }[]>`
      select wake_revision > delivered_revision as pending
      from session_workflow_wake_outbox where session_id = ${ctx.session.id}`;
    expect(wake?.pending).toBe(false);
    expect(await sessionHasWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toBeNull();
  });

  // Pause holds the fire, so the reconciler has no wake to repair; the
  // cutover still drops it, so Resume does not run a weeks-old fire.
  test("a paused session's schedule fire from before the cutover is dropped, and Resume does not run it", async () => {
    const { ctx, runId } = await lostScheduledFire(true, true);
    await reconcileOnly(ctx.session.id);
    const [fire] = await shared.admin<{ state: string }[]>`
      select state from session_system_updates
      where session_id = ${ctx.session.id} and kind = 'scheduled_occurrence'`;
    expect(fire?.state).toBe("superseded");
    const [run] = await shared.admin<{ status: string; error: string | null }[]>`
      select status, error from scheduled_task_runs where id = ${runId}`;
    expect(run).toEqual({ status: "skipped", error: "scheduled_update_superseded" });
    await sessionControl(ctx, "resume");
    expect(await sessionHasWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toBeNull();
  });

  // The previous release's receipt repair (or this release's own
  // settlement-only wake) may wake a paused session after the cutover. That
  // wake makes the session no longer stranded, but its weeks-old fire is
  // still stale: it is dropped all the same, and Resume does not run it.
  test("a paused session's old schedule fire stays dropped after a settlement-only wake from either release", async () => {
    const { ctx, runId } = await lostScheduledFire(true, true);
    // The wake must be after the cutover and past the reconciler's quiet window.
    const [age] = await shared.admin<{ secs: number }[]>`
      select extract(epoch from now() - opengeni_private.session_work_cutover_v1())::float8 as secs`;
    if (age!.secs < 125) await Bun.sleep((125 - age!.secs) * 1000);
    await shared.admin`update session_workflow_wake_outbox
      set wake_revision = wake_revision + 1, delivered_revision = wake_revision + 1,
        reason = 'quiescence_receipt_repair',
        updated_at = opengeni_private.session_work_cutover_v1() + interval '1 second'
      where session_id = ${ctx.session.id}`;
    await reconcileOnly(ctx.session.id);
    const [fire] = await shared.admin<{ state: string }[]>`
      select state from session_system_updates
      where session_id = ${ctx.session.id} and kind = 'scheduled_occurrence'`;
    expect(fire?.state).toBe("superseded");
    const [run] = await shared.admin<{ status: string; error: string | null }[]>`
      select status, error from scheduled_task_runs where id = ${runId}`;
    expect(run).toEqual({ status: "skipped", error: "scheduled_update_superseded" });
    await sessionControl(ctx, "resume");
    expect(await sessionHasWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toBeNull();
  }, 180_000);

  // A fresh settlement-only wake (from either release) leaves the session
  // not quiet, so no reconciler pass settles it first; the claim itself
  // drops the old fire before admission, so Resume cannot run it.
  test("a claim after Resume drops an old schedule fire that a fresh wake left pending", async () => {
    const { ctx, runId } = await lostScheduledFire(true, true);
    await shared.admin`update session_workflow_wake_outbox
      set wake_revision = wake_revision + 1, delivered_revision = wake_revision + 1,
        reason = 'quiescence_receipt_repair', updated_at = now()
      where session_id = ${ctx.session.id}`;
    await reconcileOnly(ctx.session.id);
    const pendingFire = async () =>
      (
        await shared.admin<{ state: string }[]>`
          select state from session_system_updates
          where session_id = ${ctx.session.id} and kind = 'scheduled_occurrence'`
      )[0]?.state;
    expect(await pendingFire()).toBe("pending");
    await sessionControl(ctx, "resume");
    const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claimed).toEqual({ action: "unclaimed", reason: "no-work" });
    expect(await pendingFire()).toBe("superseded");
    const [run] = await shared.admin<{ status: string; error: string | null }[]>`
      select status, error from scheduled_task_runs where id = ${runId}`;
    expect(run).toEqual({ status: "skipped", error: "scheduled_update_superseded" });
  });

  test("a schedule fire whose wake was lost after the cutover is woken", async () => {
    const { ctx, runId } = await lostScheduledFire(false);
    await reconcileOnly(ctx.session.id);
    const [wake] = await shared.admin<{ pending: boolean; reason: string }[]>`
      select wake_revision > delivered_revision as pending, reason
      from session_workflow_wake_outbox where session_id = ${ctx.session.id}`;
    expect(wake).toEqual({ pending: true, reason: "session_work_reconcile:machine_input" });
    const [run] = await shared.admin<{ status: string }[]>`
      select status from scheduled_task_runs where id = ${runId}`;
    expect(run?.status).toBe("dispatched");
  });

  test.each(["before", "after"] as const)(
    "machine input arriving %s turn settlement supersedes the wait",
    async (timing) => {
      const ctx = await runningGoalFixture();
      await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
      const waiting = await wait(ctx, { timeoutSeconds: 3600 });
      if (timing === "after") await settleIdle(ctx);

      const input = await addSessionSystemUpdate(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
        kind: "agent_message",
        classification: "info",
        sourceId: crypto.randomUUID(),
        dedupeKey: `agent-message-${crypto.randomUUID()}`,
        summary: "Peer session finished",
        payload: {
          type: "agent_message",
          text: "Peer session finished: PR opened",
          operationId: crypto.randomUUID(),
        },
      });
      if (!input.added) throw new Error("agent message was not inserted");
      if (timing === "before") await settleIdle(ctx);
      expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
        kind: "runnable",
      });

      const attemptId = crypto.randomUUID();
      const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
        sessionId: ctx.session.id,
        workflowId: `session-${ctx.session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: `dispatch-${crypto.randomUUID()}`,
        trigger: { kind: "next" },
      });
      expect(claimed.action).toBe("claimed");
      if (claimed.action !== "claimed") return;
      await settleClaimedIdle(ctx, claimed, attemptId);
      // A later completed turn supersedes the wait even before asynchronous cleanup.
      expect(
        (await getSession(client.db, ctx.grant.workspaceId!, ctx.session.id))?.inputWait,
      ).toBeNull();

      expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
        kind: "input-wait",
        disposition: "superseded",
        waitTurnId: ctx.turn.id,
        deadlineAt: waiting.deadlineAt,
      });
      const superseded = await settleSessionInputWait(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
        waitTurnId: ctx.turn.id,
        disposition: "superseded",
      });
      expect(superseded.action).toBe("superseded");
      expect(superseded.events.map((event) => event.type)).toEqual(["session.wait.finished"]);
      expect(superseded.events[0]!.payload).toMatchObject({ outcome: "input" });
      expect((await waitColumns(ctx)).input_wait_turn_id).toBeNull();
    },
  );

  test("public waits and descendant counts follow the exact declaring turn", async () => {
    const ctx = await runningGoalFixture({ withAncestor: true });
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    const waiting = await wait(ctx, {
      timeoutSeconds: 600,
      reason: "Waiting for CI",
    });
    expect(
      (await getSession(client.db, ctx.grant.workspaceId!, ctx.session.id))?.inputWait,
    ).toBeNull();
    await settleIdle(ctx);
    const read = () => getSession(client.db, ctx.grant.workspaceId!, ctx.session.id);
    expect((await read())?.inputWait).toEqual({
      deadlineAt: waiting.deadlineAt,
      reason: "Waiting for CI",
    });
    const rows = (
      await listSessionsForSubject(client.db, ctx.grant.workspaceId!, {
        subjectId: ctx.grant.subjectId,
      })
    ).sessions;
    expect(rows.find((row) => row.id === ctx.session.id)?.inputWait).toEqual(
      (await read())?.inputWait,
    );
    expect(rows.find((row) => row.id === ctx.ancestor!.id)?.treeStats?.waitingDescendants).toBe(1);
    await shared.admin`update sessions set input_wait_until = now() - interval '1 second' where id = ${ctx.session.id}`;
    expect((await read())?.inputWait).not.toBeNull();
    await settleSessionInputWait(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      waitTurnId: ctx.turn.id,
      disposition: "timeout",
    });
    expect((await read())?.inputWait).toBeNull();
    expect(
      (
        await listSessionsForSubject(client.db, ctx.grant.workspaceId!, {
          subjectId: ctx.grant.subjectId,
        })
      ).sessions.find((row) => row.id === ctx.ancestor!.id)?.treeStats?.waitingDescendants,
    ).toBe(0);
  });

  test("deadline settlement queues one typed timeout input in the same transaction", async () => {
    const ctx = await runningGoalFixture();
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    await wait(ctx, { timeoutSeconds: 30, reason: "waiting for CI" });
    await settleIdle(ctx);
    await shared.admin`
      update sessions set input_wait_until = now() - make_interval(secs => 1)
      where workspace_id = ${ctx.grant.workspaceId!} and id = ${ctx.session.id}`;
    const expiredDeadline = (await waitColumns(ctx)).input_wait_until!.toISOString();
    expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toMatchObject({
      kind: "input-wait",
      disposition: "timeout",
      waitTurnId: ctx.turn.id,
    });
    const timedOut = await settleSessionInputWait(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      waitTurnId: ctx.turn.id,
      disposition: "timeout",
    });
    expect(timedOut.action).toBe("timeout");
    expect(timedOut.events.map((event) => event.type)).toEqual([
      "session.wait.finished",
      "system.update.pending",
    ]);
    const updates = await listOutstandingSessionSystemUpdates(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    expect(updates).toHaveLength(1);
    // With no person's turn since the wait began, the input is exactly what
    // it always was.
    expect(updates[0]).toMatchObject({
      kind: "session_wait_timeout",
      summary: "The wait_for_input timeout elapsed without newer input.",
    });
    expect(updates[0]!.payload).toEqual({
      type: "session_wait_timeout",
      waitTurnId: ctx.turn.id,
      deadlineAt: expiredDeadline,
      reason: "waiting for CI",
    });
    expect((await waitColumns(ctx)).input_wait_turn_id).toBeNull();
    expect(await peekSessionWork(client.db, ctx.grant.workspaceId!, ctx.session.id)).toEqual({
      kind: "runnable",
    });
    // A successful signal to a closing workflow must not retire the timeout
    // before a replacement workflow actually claims its durable input.
    const wake = (await outboxRow(ctx))!;
    const receipt = {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      wakeRevision: Number(wake.wake_revision),
    };
    expect(await markSessionWorkflowWakeDelivered(client.db, receipt)).toEqual({
      action: "pending_admission",
      blocker: "pending_machine_input",
    });
    expect(Number((await outboxRow(ctx))!.delivered_revision)).toBeLessThan(receipt.wakeRevision);
    const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: receipt.temporalWorkflowId,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claimed.action).toBe("claimed");
    expect(await markSessionWorkflowWakeDelivered(client.db, receipt)).toEqual({
      action: "acknowledged",
    });
  });

  test("early wakes park at the deadline, due waits retry, and Pause remains authoritative", async () => {
    const ctx = await runningGoalFixture();
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    const waiting = await wait(ctx, { timeoutSeconds: 600 });
    await settleIdle(ctx);
    const wake = (await outboxRow(ctx))!;
    const receipt = {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      temporalWorkflowId: `session-${ctx.session.id}`,
      wakeRevision: Number(wake.wake_revision),
    };
    expect(await markSessionWorkflowWakeDelivered(client.db, receipt)).toEqual({
      action: "acknowledged",
    });
    await settleSessionInputWait(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      waitTurnId: ctx.turn.id,
      disposition: "held",
    });
    const parked = (await outboxRow(ctx))!;
    expect(parked.next_attempt_at.toISOString()).toBe(waiting.deadlineAt);
    expect(Number(parked.wake_revision)).toBeGreaterThan(Number(parked.delivered_revision));
    // The old sender cannot retire the newly armed deadline revision.
    expect(await markSessionWorkflowWakeDelivered(client.db, receipt)).toEqual({
      action: "acknowledged",
    });
    expect(Number((await outboxRow(ctx))!.delivered_revision)).toBeLessThan(
      Number(parked.wake_revision),
    );
    await shared.admin`update sessions set input_wait_until = now() - interval '1 second' where id = ${ctx.session.id}`;
    receipt.wakeRevision = Number(parked.wake_revision);
    expect(await markSessionWorkflowWakeDelivered(client.db, receipt)).toEqual({
      action: "pending_admission",
      blocker: "pending_input_wait",
    });
    await withWorkspaceRls(client.db, ctx.grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    expect(await markSessionWorkflowWakeDelivered(client.db, receipt)).toEqual({
      action: "acknowledged",
    });
    expect(
      (await getSession(client.db, ctx.grant.workspaceId!, ctx.session.id))?.inputWait,
    ).toBeNull();
  });

  test.each([true, false])(
    "a goalless parent is woken by a child result and claims it (waiting: %s)",
    async (holding) => {
      const ctx = await runningGoalFixture();
      await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
      if (holding) await wait(ctx, { timeoutSeconds: 600 });
      await settleIdle(ctx);
      const childSessionId = crypto.randomUUID();
      await addSessionSystemUpdate(client.db, {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
        kind: "child_terminal_result",
        classification: "info",
        sourceId: childSessionId,
        dedupeKey: crypto.randomUUID(),
        summary: "Child finished",
        payload: {
          type: "child_terminal_result",
          childSessionId,
          status: "idle",
        },
        lineage: {
          parentSessionId: ctx.session.id,
          parentTurnId: ctx.turn.id,
          childSessionId,
        },
      });
      const wake = (await outboxRow(ctx))!;
      const receipt = {
        accountId: ctx.grant.accountId,
        workspaceId: ctx.grant.workspaceId!,
        sessionId: ctx.session.id,
        temporalWorkflowId: `session-${ctx.session.id}`,
        wakeRevision: Number(wake.wake_revision),
      };
      expect(await markSessionWorkflowWakeDelivered(client.db, receipt)).toEqual({
        action: "pending_admission",
        blocker: "pending_machine_input",
      });
      {
        const attemptId = crypto.randomUUID();
        const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
          sessionId: ctx.session.id,
          workflowId: receipt.temporalWorkflowId,
          workflowRunId: crypto.randomUUID(),
          attemptId,
          dispatchId: crypto.randomUUID(),
          trigger: { kind: "next" },
        });
        expect(claimed.action).toBe("claimed");
        if (claimed.action !== "claimed") throw new Error("child result not claimed");
        await settleClaimedIdle(ctx, claimed, attemptId);
        expect(
          (await getSession(client.db, ctx.grant.workspaceId!, ctx.session.id))?.inputWait,
        ).toBeNull();
        if (holding) {
          // The read already hides a superseded wait, but its durable
          // settlement still has to run before the transport may ACK.
          expect(await markSessionWorkflowWakeDelivered(client.db, receipt)).toEqual({
            action: "pending_admission",
            blocker: "pending_input_wait",
          });
          const settled = await settleSessionInputWait(client.db, {
            accountId: ctx.grant.accountId,
            workspaceId: ctx.grant.workspaceId!,
            sessionId: ctx.session.id,
            waitTurnId: ctx.turn.id,
            disposition: "superseded",
          });
          expect(settled.action).toBe("superseded");
        }
        expect(await markSessionWorkflowWakeDelivered(client.db, receipt)).toEqual({
          action: "acknowledged",
        });
      }
    },
  );

  test("rejects relative timeouts outside the 30 second to 7 day window", async () => {
    const ctx = await runningGoalFixture();
    await expectRejectionContaining(wait(ctx, { timeoutSeconds: 10 }), "timeoutSeconds");
    await expectRejectionContaining(
      wait(ctx, { timeoutSeconds: 7 * 24 * 60 * 60 + 1 }),
      "timeoutSeconds",
    );
    await expectRejectionContaining(wait(ctx, { timeoutSeconds: 90.5 }), "timeoutSeconds");
    expect((await waitColumns(ctx)).input_wait_turn_id).toBeNull();
  });
});

/** A live peer agent attempt in the same workspace (the production caller shape). */
async function agentCallerIn(ctx: GoalFixture) {
  const session = await createSession(client.db, {
    accountId: ctx.grant.accountId,
    workspaceId: ctx.grant.workspaceId!,
    initialMessage: "caller",
    resources: [],
    tools: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: ctx.grant.subjectId },
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(client.db, {
    accountId: ctx.grant.accountId,
    workspaceId: ctx.grant.workspaceId!,
    sessionId: session.id,
    clientEventId: `initial:${session.id}`,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("caller turn was not claimed");
  return {
    type: "agent_attempt" as const,
    sessionId: session.id,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
}

describe("input-aware continuation cap and idle backoff", () => {
  function materializeWith(
    ctx: GoalFixture,
    overrides: {
      defaultMaxAutoContinuations?: number | null;
      idleBackoff?: { scheduleMs: readonly number[]; maxMs: number } | null;
    } = {},
  ) {
    return materializeGoalContinuation(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      defaultMaxAutoContinuations: overrides.defaultMaxAutoContinuations ?? null,
      budgetBlocked: null,
      ...(overrides.idleBackoff !== undefined ? { idleBackoff: overrides.idleBackoff } : {}),
      policy: {
        model: "scripted-model",
        reasoningEffort: "low",
        latencyMode: "standard" as const,
        tools: [],
        sandboxBackend: "none",
      },
      prompt: (goal, count) => `continue ${goal.text} (${count})`,
    });
  }

  async function goalRow(ctx: GoalFixture) {
    const [row] = await shared.admin<
      Array<{
        status: string;
        paused_reason: string | null;
        auto_continuations: number;
        version: number;
        continuation_wake_revision: number | string;
        continuation_observed_revision: number | string;
        last_continuation_turn_id: string | null;
      }>
    >`
      select status, paused_reason, auto_continuations, version,
             continuation_wake_revision, continuation_observed_revision,
             last_continuation_turn_id
      from session_goals
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}`;
    return {
      ...row!,
      continuation_wake_revision: Number(row!.continuation_wake_revision),
      continuation_observed_revision: Number(row!.continuation_observed_revision),
    };
  }

  async function outboxRow(ctx: GoalFixture) {
    const [row] = await shared.admin<
      Array<{
        reason: string;
        wake_revision: number | string;
        delivered_revision: number | string;
        next_attempt_at: Date;
      }>
    >`
      select reason, wake_revision, delivered_revision, next_attempt_at
      from session_workflow_wake_outbox where session_id = ${ctx.session.id}`;
    return row ?? null;
  }

  async function markOutboxDelivered(ctx: GoalFixture) {
    await shared.admin`
      update session_workflow_wake_outbox
      set delivered_revision = wake_revision
      where session_id = ${ctx.session.id}`;
  }

  async function claimAndSettle(ctx: GoalFixture) {
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claimed.action).toBe("claimed");
    if (claimed.action !== "claimed") throw new Error("turn was not claimed");
    const settled = await applySessionTurnSettlement(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { reason: "test" } }],
    });
    expect(settled.action).toBe("settled");
    const [turn] = await shared.admin<Array<{ finished_at: Date }>>`
      select finished_at from session_turns where id = ${claimed.turn.id}`;
    return { turn: claimed.turn, finishedAt: turn!.finished_at };
  }

  function childResult(ctx: GoalFixture) {
    const childSessionId = crypto.randomUUID();
    return addSessionSystemUpdate(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      kind: "child_terminal_result",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: `child-terminal-${crypto.randomUUID()}`,
      summary: "Child finished",
      payload: {
        type: "child_terminal_result",
        childSessionId,
        status: "idle",
      },
      lineage: {
        parentSessionId: ctx.session.id,
        parentTurnId: ctx.turn.id,
        childSessionId,
      },
    });
  }

  /** Drive the goal to a `max_auto_continuations` pause with cap 1. */
  async function pauseByCap(ctx: GoalFixture) {
    await settleIdle(ctx);
    expect((await materializeWith(ctx, { defaultMaxAutoContinuations: 1 })).action).toBe(
      "continue",
    );
    await claimAndSettle(ctx);
    const paused = await materializeWith(ctx, {
      defaultMaxAutoContinuations: 1,
    });
    expect(paused.action).toBe("paused");
    expect(paused.events.map((event) => event.type)).toEqual(["goal.paused"]);
    expect(await goalRow(ctx)).toMatchObject({
      status: "paused",
      paused_reason: "max_auto_continuations",
      auto_continuations: 1,
    });
    await markOutboxDelivered(ctx);
  }

  test("a goal turn whose batch coalesced external input resets the no-input streak at claim", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    expect((await materializeWith(ctx)).action).toBe("continue");
    expect(await goalRow(ctx)).toMatchObject({ auto_continuations: 1 });
    const result = await childResult(ctx);
    if (!result.added) throw new Error("child result was not inserted");
    // An active goal is never auto-resumed; the arrival only wakes it.
    expect(result.events.map((event) => event.type)).toEqual(["system.update.pending"]);

    const { turn } = await claimAndSettle(ctx);
    expect(turn.source).toBe("goal");
    const delivered = await listSessionSystemUpdatesForTurn(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      turn.id,
    );
    expect(delivered.map((update) => update.kind).sort()).toEqual([
      "child_terminal_result",
      "goal_continuation",
    ]);
    // The claim bound the exact batch: this goal turn consumed external input,
    // so the streak restarts while the continuation pointer still advances.
    expect(await goalRow(ctx)).toMatchObject({
      auto_continuations: 0,
      last_continuation_turn_id: turn.id,
    });

    // A pure continuation keeps the evaluator's count.
    expect((await materializeWith(ctx)).action).toBe("continue");
    const pure = await claimAndSettle(ctx);
    expect(pure.turn.source).toBe("goal");
    expect(await goalRow(ctx)).toMatchObject({
      auto_continuations: 1,
      last_continuation_turn_id: pure.turn.id,
    });
  });

  test("a child result auto-resumes a cap-paused goal and arms the wake", async () => {
    const ctx = await runningGoalFixture();
    await pauseByCap(ctx);
    const before = await goalRow(ctx);

    const result = await childResult(ctx);
    if (!result.added) throw new Error("child result was not inserted");
    expect(result.events.map((event) => event.type)).toEqual([
      "system.update.pending",
      "goal.resumed",
    ]);
    const resumed = result.events[1]!;
    expect(resumed.payload).toMatchObject({
      actor: "system",
      reason: "external_input",
      cause: { kind: "child_terminal_result", updateId: result.update.id },
      version: before.version + 1,
    });
    expect(resumed.sequence).toBe(result.events[0]!.sequence + 1);
    // The late child result revives the parent: same commit resumes the goal
    // and wakes the idle session.
    expect(result.shouldWake).toBe(true);
    expect(result.workflowWakeRevision).not.toBeNull();
    expect(await goalRow(ctx)).toMatchObject({
      status: "active",
      paused_reason: null,
      auto_continuations: 0,
      version: before.version + 1,
      continuation_wake_revision: before.continuation_wake_revision + 1,
      continuation_observed_revision: before.continuation_observed_revision,
      last_continuation_turn_id: null,
    });
    const wake = await outboxRow(ctx);
    expect(Number(wake!.wake_revision)).toBeGreaterThan(Number(wake!.delivered_revision));
    expect(wake!.next_attempt_at.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    // The pending child result is real model input: the next evaluation
    // delivers it instead of synthesizing another continuation.
    expect((await materializeWith(ctx, { defaultMaxAutoContinuations: 1 })).action).toBe("queue");
  });

  test("a human prompt auto-resumes a cap-paused goal in the same commit", async () => {
    const ctx = await runningGoalFixture();
    await pauseByCap(ctx);
    const before = await goalRow(ctx);
    const submitted = await withWorkspaceSubjectRls(
      client.db,
      ctx.grant.workspaceId!,
      ctx.grant.subjectId,
      (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: ctx.grant.accountId,
            workspaceId: ctx.grant.workspaceId!,
            sessionId: ctx.session.id,
            subjectId: ctx.grant.subjectId,
            actor: { type: "human", subjectId: ctx.grant.subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "keep going",
            resources: [],
            reasoningEffortFallback: "low",
            source: "user",
          }),
        ),
    );
    const types = submitted.events.map((event) => event.type);
    expect(types).toContain("goal.resumed");
    expect(types.indexOf("goal.resumed")).toBeGreaterThan(types.indexOf("turn.queued"));
    const resumed = submitted.events.find((event) => event.type === "goal.resumed")!;
    expect(resumed.payload).toMatchObject({
      actor: "system",
      reason: "external_input",
      cause: { kind: "human_prompt", turnId: submitted.turnId },
    });
    expect(await goalRow(ctx)).toMatchObject({
      status: "active",
      paused_reason: null,
      auto_continuations: 0,
      version: before.version + 1,
      continuation_wake_revision: before.continuation_wake_revision + 1,
    });
    // The session sequence advanced past every appended event, so later
    // writers cannot collide with the resume fact.
    const [session] = await shared.admin<Array<{ last_sequence: number | string }>>`
      select last_sequence from session_event_cursors where session_id = ${ctx.session.id}`;
    expect(Number(session!.last_sequence)).toBe(
      Math.max(...submitted.events.map((event) => event.sequence)),
    );
  });

  test("only the continuation ceiling is auto-resumed; intent pauses stay paused", async () => {
    for (const pausedReason of ["user_pause", "api", "limits", "agent"] as const) {
      const ctx = await runningGoalFixture();
      await settleIdle(ctx);
      await setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
        status: "paused",
        rationale: `paused: ${pausedReason}`,
        pausedReason,
        event: { type: "goal.paused", actor: "api", reason: pausedReason },
      });
      const before = await goalRow(ctx);
      const result = await childResult(ctx);
      if (!result.added) throw new Error("child result was not inserted");
      expect(result.events.map((event) => event.type)).toEqual(["system.update.pending"]);
      // A paused goal is settled authority for a late child: no wake.
      expect(result.shouldWake).toBe(false);
      expect(await goalRow(ctx)).toMatchObject({
        status: "paused",
        paused_reason: pausedReason,
        version: before.version,
      });
      const [resumedEvents] = await shared.admin`
        select count(*)::int as count from session_events
        where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
          and type = 'goal.resumed'`;
      expect(Number(resumedEvents!.count)).toBe(0);
    }
  });

  test("consecutive no-input continuations back off, re-arm the delayed wake, and yield to new input", async () => {
    const ctx = await runningGoalFixture();
    // Wide delays so the assertions never race the wall clock in CI.
    const idleBackoff = { scheduleMs: [60_000, 120_000], maxMs: 90_000 };
    await settleIdle(ctx);
    // First continuation after external input (the initial human turn) is immediate.
    expect((await materializeWith(ctx, { idleBackoff })).action).toBe("continue");
    const first = await claimAndSettle(ctx);
    expect(first.turn.source).toBe("goal");
    const armed = await counts(ctx);
    expect(armed).toMatchObject({
      autoContinuations: 1,
      updates: 1,
      usage: 1,
      events: 1,
    });
    expect(armed.wakeRevision).toBeGreaterThan(armed.observedRevision);

    // Second consecutive no-input continuation: deferred 60 s after the first finished.
    const deferred = await materializeWith(ctx, { idleBackoff });
    expect(deferred.action).toBe("deferred");
    if (deferred.action !== "deferred") return;
    expect(deferred.notBefore.getTime()).toBe(first.finishedAt.getTime() + 60_000);
    // Nothing consumed: ledger, updates, usage, and events untouched.
    expect(await counts(ctx)).toEqual(armed);
    let wake = await outboxRow(ctx);
    expect(wake!.reason).toBe("goal_idle_backoff");
    // The settlement wake was still undelivered, so it coalesced with
    // `least(...)`; once delivered, the re-armed row sits exactly at the deadline.
    await markOutboxDelivered(ctx);
    expect((await materializeWith(ctx, { idleBackoff })).action).toBe("deferred");
    wake = await outboxRow(ctx);
    expect(wake!.reason).toBe("goal_idle_backoff");
    expect(Number(wake!.wake_revision)).toBeGreaterThan(Number(wake!.delivered_revision));
    expect(wake!.next_attempt_at.getTime()).toBe(first.finishedAt.getTime() + 60_000);
    expect(await counts(ctx)).toEqual(armed);
    const projection = await getSessionGoalWithContinuation(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
    );
    expect(projection?.continuation).toMatchObject({
      state: "scheduled",
      reason: "backoff_pending",
      wakeRevision: armed.wakeRevision,
      observedRevision: armed.observedRevision,
      nextAttemptAt: new Date(first.finishedAt.getTime() + 60_000).toISOString(),
    });

    // The deadline passes (shift every finished turn into the past together so
    // finish ordering is preserved): the continuation materializes as before.
    await shared.admin`
      update session_turns set finished_at = finished_at - interval '70 seconds'
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
        and finished_at is not null`;
    expect((await materializeWith(ctx, { idleBackoff })).action).toBe("continue");
    const second = await claimAndSettle(ctx);
    expect(await goalRow(ctx)).toMatchObject({
      auto_continuations: 2,
      last_continuation_turn_id: second.turn.id,
    });
    // Third consecutive: schedule says 120 s, the ceiling caps it at 90 s.
    await markOutboxDelivered(ctx);
    const capped = await materializeWith(ctx, { idleBackoff });
    expect(capped.action).toBe("deferred");
    if (capped.action !== "deferred") return;
    expect(capped.notBefore.getTime()).toBe(second.finishedAt.getTime() + 90_000);
    wake = await outboxRow(ctx);
    expect(wake!.next_attempt_at.getTime()).toBe(second.finishedAt.getTime() + 90_000);

    // New input mid-backoff pulls the delayed wake to now and wins the next
    // evaluation as ordinary pending machine input.
    const message = await addSessionSystemUpdate(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      kind: "agent_message",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: `backoff-message-${crypto.randomUUID()}`,
      summary: "Peer update",
      payload: {
        type: "agent_message",
        text: "Peer update",
        operationId: crypto.randomUUID(),
      },
    });
    if (!message.added) throw new Error("agent message was not inserted");
    // It joins the armed backoff revision and still signals the workflow now.
    expect(message.shouldWake).toBe(true);
    expect(message.workflowWakeRevision).toBe(Number(wake!.wake_revision));
    wake = await outboxRow(ctx);
    expect(wake!.next_attempt_at.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    expect(Number(wake!.wake_revision)).toBeGreaterThan(Number(wake!.delivered_revision));
    expect((await materializeWith(ctx, { idleBackoff })).action).toBe("queue");
    // No continuation was materialized while deferred, so the message is
    // delivered on an ordinary system turn. That turn is newer external input:
    // the next evaluation restarts the streak and continues immediately.
    const mixed = await claimAndSettle(ctx);
    expect(mixed.turn.source).toBe("system");
    expect((await materializeWith(ctx, { idleBackoff })).action).toBe("continue");
    expect(await goalRow(ctx)).toMatchObject({ auto_continuations: 1 });
  });

  test("a human turn after a continuation restarts the streak without backoff", async () => {
    const ctx = await runningGoalFixture();
    const idleBackoff = { scheduleMs: [60_000], maxMs: 60_000 };
    await settleIdle(ctx);
    expect((await materializeWith(ctx, { idleBackoff })).action).toBe("continue");
    await claimAndSettle(ctx);
    expect((await materializeWith(ctx, { idleBackoff })).action).toBe("deferred");
    await withWorkspaceSubjectRls(client.db, ctx.grant.workspaceId!, ctx.grant.subjectId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          subjectId: ctx.grant.subjectId,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "human direction",
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
    );
    const human = await claimAndSettle(ctx);
    expect(human.turn.source).toBe("user");
    // Latest finished turn is human work: no pacing, the streak restarts.
    expect((await materializeWith(ctx, { idleBackoff })).action).toBe("continue");
    expect(await goalRow(ctx)).toMatchObject({ auto_continuations: 1 });
  });

  async function eventsById(ctx: GoalFixture, ids: string[]) {
    const rows = await shared.admin<
      Array<{
        type: string;
        payload: Record<string, unknown>;
        sequence: number | string;
      }>
    >`
      select type, payload, sequence from session_events
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
        and id = any(${ids}::uuid[])
      order by sequence asc`;
    return rows.map((row) => ({ ...row, sequence: Number(row.sequence) }));
  }

  test("an Agent message (production producer) auto-resumes a cap-paused goal and wakes it", async () => {
    const ctx = await runningGoalFixture();
    await pauseByCap(ctx);
    const before = await goalRow(ctx);
    const caller = await agentCallerIn(ctx);
    const message = await withWorkspaceRls(client.db, ctx.grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        sendAgentMessageInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          targetSessionId: ctx.session.id,
          actor: caller,
          operationKey: crypto.randomUUID(),
          text: "worker finished the batch",
        }),
      ),
    );
    expect(message.replay).toBe(false);
    const events = await eventsById(ctx, message.eventIds);
    expect(events.map((event) => event.type)).toEqual(["system.update.pending", "goal.resumed"]);
    expect(events[1]!.sequence).toBe(events[0]!.sequence + 1);
    expect(events[1]!.payload).toMatchObject({
      actor: "system",
      reason: "external_input",
      cause: { kind: "agent_message", updateId: message.updateId },
      version: before.version + 1,
    });
    // The same commit resumed the goal and woke the idle session.
    expect(message.shouldSignal).toBe(true);
    expect(message.wakeRevision).not.toBeNull();
    expect(await goalRow(ctx)).toMatchObject({
      status: "active",
      paused_reason: null,
      auto_continuations: 0,
      version: before.version + 1,
      continuation_wake_revision: before.continuation_wake_revision + 1,
      last_continuation_turn_id: null,
    });
    const [session] = await shared.admin<Array<{ last_sequence: number | string }>>`
      select last_sequence from session_event_cursors where session_id = ${ctx.session.id}`;
    expect(Number(session!.last_sequence)).toBe(events[1]!.sequence);
    // The pending message is real model input for the next evaluation.
    expect((await materializeWith(ctx, { defaultMaxAutoContinuations: 1 })).action).toBe("queue");
  });

  test("an Agent Steer (production producer) auto-resumes a cap-paused goal before superseding", async () => {
    const ctx = await runningGoalFixture();
    await pauseByCap(ctx);
    const before = await goalRow(ctx);
    const caller = await agentCallerIn(ctx);
    const steer = await withWorkspaceRls(client.db, ctx.grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        steerAgentSessionInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          targetSessionId: ctx.session.id,
          actor: caller,
          operationKey: crypto.randomUUID(),
          instruction: "Re-check the workers and report",
        }),
      ),
    );
    expect(steer.replay).toBe(false);
    const events = await eventsById(ctx, steer.eventIds);
    const types = events.map((event) => event.type);
    expect(types).toContain("system.update.pending");
    expect(types[types.length - 1]).toBe("goal.resumed");
    expect(events[events.length - 1]!.payload).toMatchObject({
      actor: "system",
      reason: "external_input",
      cause: { kind: "agent_steer_instruction", updateId: steer.updateId },
      version: before.version + 1,
    });
    expect(steer.wakeRevision).toBeGreaterThan(0);
    expect(await goalRow(ctx)).toMatchObject({
      status: "active",
      paused_reason: null,
      auto_continuations: 0,
      version: before.version + 1,
      continuation_wake_revision: before.continuation_wake_revision + 1,
      last_continuation_turn_id: null,
    });
    const [session] = await shared.admin<Array<{ last_sequence: number | string }>>`
      select last_sequence from session_event_cursors where session_id = ${ctx.session.id}`;
    expect(Number(session!.last_sequence)).toBe(events[events.length - 1]!.sequence);
    // The Steer is the authoritative next direction; no continuation is synthesized beside it.
    expect((await materializeWith(ctx, { defaultMaxAutoContinuations: 1 })).action).toBe("queue");
  });
});

describe("a failed automatic goal continuation", () => {
  // The copy the worker's plan-blocked placement failure carries (#8488's loop).
  const REFUSAL =
    "None of the Codex subscriptions available to this turn can run GPT-6 Astra. Choose another model or connect a subscription whose plan includes it.";
  const PAUSED_SUFFIX = " The goal is paused until you send a message or resume it.";
  const PLAN_BLOCKED = {
    error: REFUSAL,
    code: "subscription_account_refused",
    retryable: false,
    refusal: "entitlement",
    model: "codex/gpt-6-astra",
    recovery: "user_message",
  };
  // A failure with no recovery marker at all: it may recover by itself.
  const UNHINTED = {
    error: "The provider is overloaded.",
    code: "provider_overloaded",
  };
  const SESSION_FAILED_RATIONALE =
    "The goal's last automatic turn failed and stopped the chat. Send a message to continue.";
  // What reads show for an active goal whose chat any failure stopped.
  const STOPPED_CHAT_RATIONALE =
    "The chat stopped after a failed turn. Send a message to continue.";
  const LIMIT_RATIONALE =
    "The goal's last 5 automatic turns failed. Send a message or resume the goal to continue.";

  async function claimNext(ctx: GoalFixture) {
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claimed.action).toBe("claimed");
    if (claimed.action !== "claimed") throw new Error("turn was not claimed");
    return { turn: claimed.turn, attemptId };
  }

  /** Exactly what the worker settles for a failure that keeps the session usable. */
  function settleFailed(
    ctx: GoalFixture,
    claimed: { turn: GoalFixture["turn"]; attemptId: string },
    payload: Record<string, unknown> = PLAN_BLOCKED,
    sessionStatus: "idle" | "failed" = "idle",
  ) {
    return applySessionTurnSettlement(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId: claimed.attemptId,
      turnStatus: "failed",
      sessionStatus,
      activeTurnId: null,
      events: [
        { type: "turn.failed", payload },
        { type: "session.status.changed", payload: { status: sessionStatus } },
      ],
    });
  }

  function settleCompleted(
    ctx: GoalFixture,
    claimed: { turn: GoalFixture["turn"]; attemptId: string },
  ) {
    return applySessionTurnSettlement(client.db, ctx.grant.workspaceId!, {
      sessionId: ctx.session.id,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId: claimed.attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { reason: "test" } }],
    });
  }

  /** Materialize, claim and fail one automatic continuation; return its settlement. */
  async function failContinuation(
    ctx: GoalFixture,
    payload: Record<string, unknown> = PLAN_BLOCKED,
    sessionStatus: "idle" | "failed" = "idle",
  ) {
    expect((await materialize(ctx)).action).toBe("continue");
    const continuation = await claimNext(ctx);
    expect(continuation.turn.source).toBe("goal");
    const settled = await settleFailed(ctx, continuation, payload, sessionStatus);
    expect(settled.action).toBe("settled");
    if (settled.action !== "settled") throw new Error("failed continuation did not settle");
    return { settled, continuation };
  }

  function materializeBackoff(ctx: GoalFixture) {
    return materializeGoalContinuation(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      workflowId: `session-${ctx.session.id}`,
      defaultMaxAutoContinuations: null,
      budgetBlocked: null,
      // Production's default pacing: 3 s, 30 s, 2 min, then 5 min.
      idleBackoff: {
        scheduleMs: [3_000, 30_000, 120_000, 300_000],
        maxMs: 600_000,
      },
      policy: {
        model: "scripted-model",
        reasoningEffort: "low",
        latencyMode: "standard" as const,
        tools: [],
        sandboxBackend: "none",
      },
      prompt: (goal, count) => `continue ${goal.text} (${count})`,
    });
  }

  async function goalRow(ctx: GoalFixture) {
    const [row] = await shared.admin<
      Array<{
        status: string;
        paused_reason: string | null;
        rationale: string | null;
        version: number;
        continuation_wake_revision: number | string;
        continuation_observed_revision: number | string;
      }>
    >`
      select status, paused_reason, rationale, version,
             continuation_wake_revision, continuation_observed_revision
      from session_goals
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}`;
    return {
      ...row!,
      continuation_wake_revision: Number(row!.continuation_wake_revision),
      continuation_observed_revision: Number(row!.continuation_observed_revision),
    };
  }

  async function goalPausedEvents(ctx: GoalFixture) {
    return await shared.admin<Array<{ payload: Record<string, unknown> }>>`
      select payload from session_events
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
        and type = 'goal.paused'
      order by sequence`;
  }

  async function failedPayloads(ctx: GoalFixture) {
    const rows = await shared.admin<Array<{ payload: Record<string, unknown> }>>`
      select payload from session_events
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
        and type = 'turn.failed'
      order by sequence`;
    return rows.map((row) => row.payload);
  }

  async function send(ctx: GoalFixture, text: string) {
    await withWorkspaceSubjectRls(client.db, ctx.grant.workspaceId!, ctx.grant.subjectId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          sessionId: ctx.session.id,
          subjectId: ctx.grant.subjectId,
          actor: { type: "human", subjectId: ctx.grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text,
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
    );
  }

  function readGoal(ctx: GoalFixture) {
    return getSessionGoalWithContinuation(client.db, ctx.grant.workspaceId!, ctx.session.id);
  }

  test("a continuation whose failure needs a person pauses its goal once with the failure's copy", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    const { settled } = await failContinuation(ctx);
    // Before this fix the failed continuation armed the next one, which failed
    // the same way, every few minutes, for days.
    const before = await counts(ctx);
    expect(before.wakeRevision).toBe(before.observedRevision);
    expect((await materialize(ctx)).action).toBe("none");
    expect((await materialize(ctx)).action).toBe("none");
    expect(await counts(ctx)).toEqual(before);
    // One notice in the same commit as the failure, with the failure's own copy.
    expect(settled.events.map((event) => event.type)).toEqual([
      "system.update.settled",
      "turn.failed",
      "session.status.changed",
      "goal.paused",
    ]);
    expect(settled.events[1]!.payload).toMatchObject({ recoveryHint: "user" });
    expect(settled.events[3]!.payload).toMatchObject({
      actor: "system",
      reason: "continuation_failed",
      rationale: `${REFUSAL}${PAUSED_SUFFIX}`,
    });
    expect(await goalRow(ctx)).toMatchObject({
      status: "paused",
      paused_reason: "continuation_failed",
      rationale: `${REFUSAL}${PAUSED_SUFFIX}`,
    });
    expect((await readGoal(ctx))?.continuation).toMatchObject({
      state: "inactive",
      reason: "goal_inactive",
    });
  });

  test("any failure marked recovery user_message pauses, not only the plan block", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    const copy = "Context compaction failed: the provider rejected the request.";
    await failContinuation(ctx, {
      error: copy,
      code: "context_compaction_failed",
      retryable: false,
      recovery: "user_message",
      compacted: false,
    });
    expect(await goalRow(ctx)).toMatchObject({
      status: "paused",
      paused_reason: "continuation_failed",
      rationale: `${copy}${PAUSED_SUFFIX}`,
    });
    expect(await goalPausedEvents(ctx)).toHaveLength(1);
    expect((await materialize(ctx)).action).toBe("none");
  });

  test("a person's next message runs and continues the paused goal", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    await failContinuation(ctx);
    const paused = await goalRow(ctx);

    await send(ctx, "Switched the model, try again");
    // The message resumes the goal in the same commit.
    const resumed = await goalRow(ctx);
    expect(resumed).toMatchObject({
      status: "active",
      paused_reason: null,
      rationale: null,
    });
    expect(resumed.version).toBe(paused.version + 1);
    const [resumedEvent] = await shared.admin<Array<{ payload: Record<string, unknown> }>>`
      select payload from session_events
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
        and type = 'goal.resumed'`;
    expect(resumedEvent!.payload).toMatchObject({
      actor: "system",
      reason: "external_input",
      cause: { kind: "human_prompt" },
    });
    // The person's own turn runs; even when it fails the same way, it never pauses the goal.
    const human = await claimNext(ctx);
    expect(human.turn.source).toBe("user");
    expect((await settleFailed(ctx, human)).action).toBe("settled");
    expect(await goalRow(ctx)).toMatchObject({
      status: "active",
      paused_reason: null,
    });
    expect(await goalPausedEvents(ctx)).toHaveLength(1);
    // The goal continues after the person's turn.
    expect((await materialize(ctx)).action).toBe("continue");
  });

  test("resume continues a goal a failure paused", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    await failContinuation(ctx);
    const resumed = await setSessionGoalStatusWithEvent(
      client.db,
      ctx.grant.workspaceId!,
      ctx.session.id,
      { status: "active", event: { type: "goal.resumed", actor: "api" } },
    );
    expect(resumed.goal.status).toBe("active");
    expect((await materialize(ctx)).action).toBe("continue");
  });

  test("automated input such as a child result does not resume a failure pause", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    await failContinuation(ctx);
    const childSessionId = crypto.randomUUID();
    await addSessionSystemUpdate(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      kind: "child_terminal_result",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: `child-terminal-${crypto.randomUUID()}`,
      summary: "Child finished",
      payload: {
        type: "child_terminal_result",
        childSessionId,
        status: "idle",
      },
      lineage: {
        parentSessionId: ctx.session.id,
        parentTurnId: ctx.turn.id,
        childSessionId,
      },
    });
    expect(await goalRow(ctx)).toMatchObject({
      status: "paused",
      paused_reason: "continuation_failed",
    });
  });

  test("a person's own failed message leaves an active goal continuing as before", async () => {
    const ctx = await runningGoalFixture();
    expect(ctx.turn.source).toBe("user");
    expect((await settleFailed(ctx, ctx)).action).toBe("settled");
    const goal = await goalRow(ctx);
    expect(goal).toMatchObject({ status: "active", paused_reason: null });
    expect(goal.continuation_wake_revision).toBeGreaterThan(goal.continuation_observed_revision);
    expect(await goalPausedEvents(ctx)).toHaveLength(0);
    // The hint is still recorded for analytics.
    expect((await failedPayloads(ctx))[0]).toMatchObject({
      recoveryHint: "user",
    });
    expect((await materialize(ctx)).action).toBe("continue");
  });

  test("a goal the person set while the failed continuation ran stays active", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    expect((await materialize(ctx)).action).toBe("continue");
    const continuation = await claimNext(ctx);
    await clearSessionGoal(client.db, ctx.grant.workspaceId!, ctx.session.id);
    const replacement = await upsertSessionGoalWithEvent(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      text: "A different objective",
      createdBy: "api",
      actor: "api",
    });
    expect(replacement.goal.status).toBe("active");
    expect((await settleFailed(ctx, continuation)).action).toBe("settled");
    expect(await goalRow(ctx)).toMatchObject({
      status: "active",
      paused_reason: null,
    });
    expect(await goalPausedEvents(ctx)).toHaveLength(0);
  });

  test("a goal the person paused and resumed while the failed continuation ran stays active", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    expect((await materialize(ctx)).action).toBe("continue");
    const continuation = await claimNext(ctx);
    for (const status of ["paused", "active"] as const) {
      await setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
        status,
        event:
          status === "paused"
            ? { type: "goal.paused", actor: "api", reason: "api" }
            : { type: "goal.resumed", actor: "api" },
      });
    }
    expect((await settleFailed(ctx, continuation)).action).toBe("settled");
    expect(await goalRow(ctx)).toMatchObject({
      status: "active",
      paused_reason: null,
    });
    expect((await goalPausedEvents(ctx)).map((event) => event.payload.actor)).toEqual(["api"]);
  });

  test("replaying a failed continuation's settlement pauses nothing more", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    const { continuation } = await failContinuation(ctx);
    const paused = await goalRow(ctx);
    expect((await settleFailed(ctx, continuation)).action).not.toBe("settled");
    expect(await goalRow(ctx)).toEqual(paused);
    expect(await goalPausedEvents(ctx)).toHaveLength(1);
  });

  test("five failed continuations in a row pause the goal, whatever the code", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    for (let index = 1; index < 5; index += 1) {
      await failContinuation(ctx, UNHINTED);
      expect(await goalRow(ctx)).toMatchObject({
        status: "active",
        paused_reason: null,
      });
    }
    const { settled } = await failContinuation(ctx, UNHINTED);
    expect(settled.events.at(-1)).toMatchObject({
      type: "goal.paused",
      payload: {
        actor: "system",
        reason: "continuation_failure_limit",
        rationale: LIMIT_RATIONALE,
      },
    });
    expect(await goalRow(ctx)).toMatchObject({
      status: "paused",
      paused_reason: "continuation_failure_limit",
      rationale: LIMIT_RATIONALE,
    });
    expect((await failedPayloads(ctx)).map((payload) => payload.recoveryHint)).toEqual(
      Array(5).fill("automatic"),
    );
    expect((await materialize(ctx)).action).toBe("none");

    // Resuming starts a fresh run: one more failure does not pause it again.
    await setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
      status: "active",
      event: { type: "goal.resumed", actor: "api" },
    });
    await failContinuation(ctx, UNHINTED);
    expect(await goalRow(ctx)).toMatchObject({
      status: "active",
      paused_reason: null,
    });
  });

  test("a successful turn resets the failure count", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    for (let index = 0; index < 4; index += 1) await failContinuation(ctx, UNHINTED);
    expect((await materialize(ctx)).action).toBe("continue");
    const success = await claimNext(ctx);
    expect((await settleCompleted(ctx, success)).action).toBe("settled");
    for (let index = 0; index < 4; index += 1) await failContinuation(ctx, UNHINTED);
    expect(await goalRow(ctx)).toMatchObject({
      status: "active",
      paused_reason: null,
    });
    expect(await goalPausedEvents(ctx)).toHaveLength(0);
  });

  test("turns that only waited for capacity or a lease neither count nor break the run", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    const WAITED = [
      {
        error: "A previous attempt of this turn kept holding its Codex account.",
        code: "subscription_lease_busy",
        retryable: false,
        recovery: "user_message",
        recoveryHint: "wait",
      },
      {
        error: "No Codex subscription has capacity for this turn right now.",
        code: "subscription_capacity_unavailable",
        retryable: false,
        recovery: "user_message",
        recoveryHint: "wait",
      },
    ];
    // Six waits in a row never pause the goal.
    for (let index = 0; index < 6; index += 1) {
      await failContinuation(ctx, WAITED[index % 2]!);
    }
    expect(await goalPausedEvents(ctx)).toHaveLength(0);
    // Four failures with waits between them, then a fifth, pause it.
    for (let index = 0; index < 4; index += 1) {
      await failContinuation(ctx, UNHINTED);
      await failContinuation(ctx, WAITED[index % 2]!);
      expect(await goalRow(ctx)).toMatchObject({ status: "active", paused_reason: null });
    }
    await failContinuation(ctx, UNHINTED);
    expect(await goalRow(ctx)).toMatchObject({
      status: "paused",
      paused_reason: "continuation_failure_limit",
    });
    expect(await goalPausedEvents(ctx)).toHaveLength(1);
  });

  test("after a resume, waits from the new run do not complete an older failure run", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    for (let index = 0; index < 5; index += 1) await failContinuation(ctx, UNHINTED);
    expect(await goalRow(ctx)).toMatchObject({ paused_reason: "continuation_failure_limit" });
    await setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
      status: "active",
      event: { type: "goal.resumed", actor: "api" },
    });
    const WAITED = {
      error: "No Codex subscription has capacity for this turn right now.",
      code: "subscription_capacity_unavailable",
      retryable: false,
      recovery: "user_message",
      recoveryHint: "wait",
    };
    for (let index = 0; index < 4; index += 1) await failContinuation(ctx, WAITED);
    await failContinuation(ctx, UNHINTED);
    expect(await goalRow(ctx)).toMatchObject({ status: "active", paused_reason: null });
    expect(await goalPausedEvents(ctx)).toHaveLength(1);
  });

  test("a message sent while the failing continuation runs keeps the goal going", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    expect((await materialize(ctx)).action).toBe("continue");
    const continuation = await claimNext(ctx);
    expect(continuation.turn.source).toBe("goal");
    await send(ctx, "Switch the model and keep going");
    expect((await settleFailed(ctx, continuation, PLAN_BLOCKED)).action).toBe("settled");
    expect(await goalRow(ctx)).toMatchObject({ status: "active", paused_reason: null });
    expect(await goalPausedEvents(ctx)).toHaveLength(0);
    const human = await claimNext(ctx);
    expect(human.turn.source).toBe("user");
    expect((await settleCompleted(ctx, human)).action).toBe("settled");
    expect((await materialize(ctx)).action).toBe("continue");
  });

  test("an Agent message waiting when the continuation fails keeps the goal going", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    expect((await materialize(ctx)).action).toBe("continue");
    const continuation = await claimNext(ctx);
    const caller = await agentCallerIn(ctx);
    await withWorkspaceRls(client.db, ctx.grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        sendAgentMessageInTransaction(tx as unknown as typeof db, {
          accountId: ctx.grant.accountId,
          workspaceId: ctx.grant.workspaceId!,
          targetSessionId: ctx.session.id,
          actor: caller,
          operationKey: crypto.randomUUID(),
          text: "Use the other model",
        }),
      ),
    );
    expect((await settleFailed(ctx, continuation, PLAN_BLOCKED)).action).toBe("settled");
    expect(await goalRow(ctx)).toMatchObject({ status: "active", paused_reason: null });
    expect(await goalPausedEvents(ctx)).toHaveLength(0);
  });

  test("a failure that resets later wakes the goal at its reset time instead of polling", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    const resetsAt = new Date(Date.now() + 2 * 60 * 60_000);
    expect((await materializeBackoff(ctx)).action).toBe("continue");
    const continuation = await claimNext(ctx);
    const settled = await settleFailed(ctx, continuation, {
      error: "Your ChatGPT/Codex subscription usage limit has been reached.",
      code: "codex_usage_limit_reached",
      retryable: false,
      recovery: "user_message",
      resetsAt: resetsAt.toISOString(),
    });
    expect(settled.action).toBe("settled");
    // Not paused: it recovers by itself.
    expect(await goalRow(ctx)).toMatchObject({
      status: "active",
      paused_reason: null,
    });
    expect((await failedPayloads(ctx))[0]).toMatchObject({
      recoveryHint: "reset",
    });
    // Before this fix the next wake came after the 3 s backoff, then every 5 minutes.
    const deferred = await materializeBackoff(ctx);
    expect(deferred.action).toBe("deferred");
    if (deferred.action !== "deferred") return;
    expect(deferred.notBefore.toISOString()).toBe(resetsAt.toISOString());
    await shared.admin`
      update session_workflow_wake_outbox set delivered_revision = wake_revision
      where session_id = ${ctx.session.id}`;
    expect((await materializeBackoff(ctx)).action).toBe("deferred");
    const [wake] = await shared.admin<Array<{ reason: string; next_attempt_at: Date }>>`
      select reason, next_attempt_at from session_workflow_wake_outbox
      where session_id = ${ctx.session.id}`;
    expect(wake).toMatchObject({ reason: "goal_idle_backoff" });
    expect(wake!.next_attempt_at.toISOString()).toBe(resetsAt.toISOString());
    expect((await readGoal(ctx))?.continuation).toMatchObject({
      state: "scheduled",
      reason: "backoff_pending",
      nextAttemptAt: resetsAt.toISOString(),
    });
  });

  test("a continuation that stops the chat pauses its goal; the next message continues it", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    const { settled } = await failContinuation(
      ctx,
      {
        error: "Agent activity failed before it could report a terminal state.",
      },
      "failed",
    );
    expect(settled.events.at(-1)).toMatchObject({
      type: "goal.paused",
      payload: {
        reason: "continuation_failed",
        rationale: SESSION_FAILED_RATIONALE,
      },
    });
    expect(await goalRow(ctx)).toMatchObject({
      status: "paused",
      paused_reason: "continuation_failed",
      rationale: SESSION_FAILED_RATIONALE,
    });
    await send(ctx, "Carry on");
    expect(await goalRow(ctx)).toMatchObject({
      status: "active",
      paused_reason: null,
    });
    const human = await claimNext(ctx);
    expect(human.turn.source).toBe("user");
    expect((await settleCompleted(ctx, human)).action).toBe("settled");
    expect((await materialize(ctx)).action).toBe("continue");
  });

  test("Resume is refused under the lock for a goal whose chat a failure stopped", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    await failContinuation(ctx, { error: "boom" }, "failed");
    const before = await goalRow(ctx);
    expect(before).toMatchObject({ status: "paused", paused_reason: "continuation_failed" });
    // The route's own check ran before the failure settled; the locked
    // transition still refuses.
    await expect(
      setSessionGoalStatusWithEvent(client.db, ctx.grant.workspaceId!, ctx.session.id, {
        status: "active",
        beforeResume: async () => {},
        event: { type: "goal.resumed", actor: "api" },
      }),
    ).rejects.toBeInstanceOf(GoalStoppedWithFailedChatError);
    expect(await goalRow(ctx)).toEqual(before);
    const [resumed] = await shared.admin<Array<{ count: number | string }>>`
      select count(*) as count from session_events
      where workspace_id = ${ctx.grant.workspaceId!} and session_id = ${ctx.session.id}
        and type = 'goal.resumed'`;
    expect(Number(resumed!.count)).toBe(0);
  });

  test("an active goal in a chat a failure stopped reads as paused until the next message", async () => {
    const ctx = await runningGoalFixture();
    // A person's own turn fails the chat (as goals that stopped before this
    // release did): the stored goal stays active.
    expect((await settleFailed(ctx, ctx, { error: "boom" }, "failed")).action).toBe("settled");
    expect(await goalRow(ctx)).toMatchObject({ status: "active" });
    const read = await readGoal(ctx);
    expect(read).toMatchObject({
      status: "paused",
      pausedReason: "continuation_failed",
      rationale: STOPPED_CHAT_RATIONALE,
      continuation: { state: "inactive", reason: "goal_inactive" },
    });
    const listed = await listSessionDiscoverySummaries(client.db, ctx.grant.workspaceId!, {
      subjectId: ctx.grant.subjectId,
      limit: 10,
    });
    expect(listed.sessions.find((row) => row.id === ctx.session.id)?.goal?.status).toBe("paused");
    expect(
      (await getSessionMcpMonitoringSummary(client.db, ctx.grant.workspaceId!, ctx.session.id))
        .goal,
    ).toMatchObject({ status: "paused", pausedReason: "continuation_failed" });
    expect((await materialize(ctx)).action).toBe("none");
    await send(ctx, "Carry on");
    expect((await readGoal(ctx))?.status).toBe("active");
    const human = await claimNext(ctx);
    expect((await settleCompleted(ctx, human)).action).toBe("settled");
    expect((await materialize(ctx)).action).toBe("continue");
  });

  test("a capacity wait on a goal continuation keeps the goal active and resumes the same turn", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    expect((await materialize(ctx)).action).toBe("continue");
    const continuation = await claimNext(ctx);
    expect(continuation.turn.source).toBe("goal");
    const goal = await readGoal(ctx);
    const armed = await armSubscriptionCoreCodexCapacityWait(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      turnId: continuation.turn.id,
      attemptId: continuation.attemptId,
      goalId: goal!.id,
      goalVersion: goal!.version,
      waitReason: "no_eligible_capacity",
      earliestResetAt: new Date(Date.now() + 5 * 60_000),
      failurePayload: {
        error: "No Codex subscription has capacity for this turn right now.",
        code: "subscription_capacity_unavailable",
      },
    });
    expect(armed.action).toBe("waiting");
    if (armed.action !== "waiting") throw new Error("capacity wait was not armed");
    expect(await goalRow(ctx)).toMatchObject({
      status: "active",
      paused_reason: null,
    });
    expect(await goalPausedEvents(ctx)).toHaveLength(0);
    expect((await materialize(ctx)).action).toBe("none");

    const resumed = await reconcileSubscriptionCoreCodexCapacityWait(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.grant.workspaceId!,
      sessionId: ctx.session.id,
      waiterId: armed.waiter.waiterId,
      generation: armed.waiter.generation,
      evaluatedWakeRevision: armed.waiter.wakeRevision,
      evaluation: { kind: "run" },
    });
    expect(resumed.action).toBe("resumed");
    // The same goal turn continues once capacity returns; the goal never paused.
    const again = await claimNext(ctx);
    expect(again.turn.id).toBe(continuation.turn.id);
    expect(await goalRow(ctx)).toMatchObject({
      status: "active",
      paused_reason: null,
    });
    expect(await goalPausedEvents(ctx)).toHaveLength(0);
  });

  test("failures that recover on another account keep the goal continuing", async () => {
    const ctx = await runningGoalFixture();
    await settleIdle(ctx);
    for (const payload of [
      { ...PLAN_BLOCKED, refusal: "sign_in", recoveryHint: "automatic" },
      {
        error: "refused",
        code: "subscription_failover_exhausted",
        recovery: "user_message",
        recoveryHint: "automatic",
      },
      {
        error: "busy",
        code: "subscription_lease_busy",
        recovery: "user_message",
        recoveryHint: "automatic",
      },
    ]) {
      await failContinuation(ctx, payload);
      expect(await goalRow(ctx)).toMatchObject({
        status: "active",
        paused_reason: null,
      });
    }
    expect(await goalPausedEvents(ctx)).toHaveLength(0);
  });
});
