import {
  CLAUDE_REFUSAL_MESSAGE,
  PROVIDER_SAFETY_REFUSAL_CODE,
} from "@opengeni/contracts/provider-refusal";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1 } from "@opengeni/contracts";
import {
  acceptSessionApprovalDecision,
  acceptSessionHumanInputResponse,
  adoptConnectedMachineSessionBackgroundCommand,
  addSessionSystemUpdate,
  addSessionSystemUpdateWithSourceMutation,
  blockSessionWorkBeforeAttemptClaim,
  applySessionTurnSettlement,
  appendSessionEvents,
  armSubscriptionCoreCapacityWait,
  reconcileSubscriptionCoreCapacityWait,
  bootstrapWorkspace,
  buildChildRequiresActionPayload,
  childRequiresActionSummary,
  setSessionGoalStatus,
  childWaitingCapacityDedupeKey,
  claimPendingSessionSystemUpdateOutbox,
  failSessionWorkBeforeAttemptClaim,
  getSessionGoal,
  childPausedDedupeKey,
  childProgressDedupeKey,
  childRequiresActionDedupeKey,
  childRequiresActionResolvedDedupeKey,
  claimSessionWorkForAttempt,
  configureChildLifecycleNotices,
  createDb,
  createSession,
  sessionTreeStatsForSessions,
  getSessionSystemUpdateOutboxByDedupeKey,
  waitForSessionInputWithEvent,
  initializeSessionStartAtomically,
  listOutstandingSessionSystemUpdates,
  listSessionEntriesForSubject,
  listSessionEvents,
  markSessionSystemUpdateOutboxDeliveredInTransaction,
  markSessionWorkflowWakeDelivered,
  materializeGoalContinuation,
  mutateSessionControlInTransaction,
  peekSessionWork,
  recordSessionGoalProgressWithEvent,
  releaseSessionAdmissionBlocksAfterAccessChange,
  sessionSystemUpdateOutboxKindPayload,
  settleConnectedMachineSessionBackgroundCommand,
  withWorkspaceRls,
  withWorkspaceSessionActivityRls,
  type SessionSystemUpdateOutboxDelivery,
} from "../src/index";
import { enqueueSessionTurnForTest } from "../src/session-turn-fixtures";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

setDefaultTimeout(60_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("child-lifecycle-notices");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
  configureChildLifecycleNotices({ enabled: true });
}, 180_000);

afterAll(async () => {
  configureChildLifecycleNotices({ enabled: false });
  await client?.close();
  await shared?.release();
}, 60_000);

type Grant = { accountId: string; workspaceId: string; subjectId: string };

async function workspace(subjectPrefix = "subject-") {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "child-lifecycle-notices",
    accountExternalId: `account-${suffix}`,
    accountName: "Child lifecycle notices",
    workspaceExternalSource: "child-lifecycle-notices",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Child lifecycle notices",
    subjectId: `${subjectPrefix}${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
  };
}

/** A chat whose first message waits to be claimed. */
async function queueSession(
  grant: Grant,
  input: { parent?: Started; goal?: boolean; message: string },
) {
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    ...(input.parent
      ? {
          parentSessionId: input.parent.session.id,
          createdByActor: {
            type: "agent_attempt" as const,
            attemptId: input.parent.attemptId,
            sessionId: input.parent.session.id,
            turnId: input.parent.turn.id,
            executionGeneration: input.parent.turn.executionGeneration,
          },
        }
      : {}),
    initialMessage: input.message,
    resources: [],
    tools: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    model: "scripted-model",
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
    goal: input.goal
      ? { text: "Orchestrate the workers", mutationPolicy: "preserve_intent" }
      : null,
  });
  return session;
}

async function startSession(grant: Grant, input: Parameters<typeof queueSession>[1]) {
  const session = await queueSession(grant, input);
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("turn was not claimed");
  return { session, turn: claimed.turn, attemptId };
}

type Started = Awaited<ReturnType<typeof startSession>>;

async function startCommand(grant: Grant, started: Started) {
  const command = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: started.session.id,
    commandId: crypto.randomUUID(),
    controlWorkspaceId: grant.workspaceId,
    enrollmentId: crypto.randomUUID(),
    connectionInstanceId: crypto.randomUUID(),
    opId: crypto.randomUUID(),
  };
  await adoptConnectedMachineSessionBackgroundCommand(client.db, {
    ...command,
    turnId: started.turn.id,
    attemptId: started.attemptId,
    executionGeneration: started.turn.executionGeneration,
    command: "printf finished",
  });
  return command;
}

test.each([
  { timing: "before", exitCode: 0 },
  { timing: "after", exitCode: 0 },
  { timing: "before", exitCode: 7 },
  { timing: "after", exitCode: 7 },
  { timing: "before", exitCode: null },
  { timing: "after", exitCode: null },
])(
  "command completion stays durable without waking an idle non-waiting session %j",
  async ({ timing, exitCode }) => {
    const grant = await workspace();
    const started = await startSession(grant, { message: "work" });
    const command = await startCommand(grant, started);
    if (timing === "after") await settleIdle(grant, started);
    const wakeBefore =
      await shared.admin`select wake_revision from session_workflow_wake_outbox where session_id=${started.session.id}`;
    const result = await settleConnectedMachineSessionBackgroundCommand(client.db, {
      ...command,
      outcome: exitCode === null ? "lost" : "exited",
      exitCode,
      reason: exitCode === null ? "provider_lost" : "op_exit",
    });
    expect(result?.command.state).toBe(exitCode === null ? "lost" : "exited");
    const wakeAfter =
      await shared.admin`select wake_revision from session_workflow_wake_outbox where session_id=${started.session.id}`;
    expect([...wakeAfter]).toEqual([...wakeBefore]);
    if (timing === "before") await settleIdle(grant, started);
    const events = await listSessionEvents(client.db, grant.workspaceId, started.session.id);
    expect(events.some((event) => event.type === "session.command.finished")).toBe(true);
    expect(await peekSessionWork(client.db, grant.workspaceId, started.session.id)).toEqual({
      kind: "idle",
    });
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: started.session.id,
      workflowId: `session-${started.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claim.action).toBe("unclaimed");
    expect(wakeBefore[0]).toBeDefined();
    expect(
      await markSessionWorkflowWakeDelivered(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: started.session.id,
        temporalWorkflowId: `session-${started.session.id}`,
        wakeRevision: Number(wakeBefore[0]!.wake_revision),
      }),
    ).toEqual({ action: "acknowledged" });
    const pending = await shared.admin`
    select state from session_system_updates
    where session_id=${started.session.id} and source_id=${command.commandId}`;
    expect(pending).toMatchObject([{ state: "pending" }]);
  },
);

test.each([false, true])(
  "a command backlog beyond the batch limit cannot block a later agent message (incompatible=%s)",
  async (incompatible) => {
    const grant = await workspace();
    const started = await startSession(grant, { message: "start background work" });
    const commands = [];
    for (let i = 0; i < 150; i++) commands.push(await startCommand(grant, started));
    await settleIdle(grant, started);
    for (const command of commands) {
      await settleConnectedMachineSessionBackgroundCommand(client.db, {
        ...command,
        outcome: "exited",
        exitCode: 0,
        reason: "op_exit",
      });
    }
    const message = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: started.session.id,
      kind: "agent_message",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: crypto.randomUUID(),
      summary: "Actionable peer result",
      claudeProviderAccountAuthoritySnapshot: incompatible
        ? { version: 1, scope: "organization" }
        : WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
      payload: {
        type: "agent_message",
        text: "Actionable peer result",
        operationId: crypto.randomUUID(),
      },
    });
    if (!message.added) throw new Error("message was not added");
    const receivingAttemptId = crypto.randomUUID();
    expect(await peekSessionWork(client.db, grant.workspaceId, started.session.id)).toEqual({
      kind: "runnable",
    });
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: started.session.id,
      workflowId: `session-${started.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: receivingAttemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("peer result was not claimed");
    const [delivered] =
      await shared.admin`select state, delivered_turn_id from session_system_updates where id=${message.update.id}`;
    expect(delivered).toMatchObject({ state: "delivered", delivered_turn_id: claim.turn.id });
    await settleIdle(grant, { ...started, turn: claim.turn, attemptId: receivingAttemptId });
    expect(await peekSessionWork(client.db, grant.workspaceId, started.session.id)).toEqual({
      kind: "idle",
    });
    const [remaining] =
      await shared.admin`select count(*)::int as count from session_system_updates where session_id=${started.session.id} and kind='background_command_result' and state='pending'`;
    expect(remaining?.count).toBeGreaterThan(0);
    if (incompatible) expect(remaining?.count).toBe(150);
  },
);

test.each(["before", "during", "after"])(
  "command completion %s wait registration resumes exactly one waiting turn",
  async (timing) => {
    const grant = await workspace();
    const started = await startSession(grant, { message: "work" });
    const command = await startCommand(grant, started);
    const complete = () =>
      settleConnectedMachineSessionBackgroundCommand(client.db, {
        ...command,
        outcome: "exited",
        exitCode: 0,
        reason: "op_exit",
      });
    if (timing === "before") await complete();
    await waitForSessionInputWithEvent(client.db, grant.workspaceId, started.session.id, {
      reason: "waiting for command",
      timeoutSeconds: 600,
      command: {
        accountId: grant.accountId,
        actor: {
          type: "agent_attempt",
          attemptId: started.attemptId,
          sessionId: started.session.id,
          turnId: started.turn.id,
          executionGeneration: started.turn.executionGeneration,
        },
        operationKey: crypto.randomUUID(),
      },
    });
    if (timing === "during") await complete();
    await settleIdle(grant, started);
    if (timing === "after") await complete();
    expect(await peekSessionWork(client.db, grant.workspaceId, started.session.id)).toEqual({
      kind: "runnable",
    });
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: started.session.id,
      workflowId: `session-${started.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claim.action).toBe("claimed");
    const delivered = await shared.admin`
      select state from session_system_updates
      where session_id=${started.session.id} and source_id=${command.commandId}`;
    expect(delivered).toMatchObject([{ state: "delivered" }]);
  },
);

test("command-only claim rechecks wait expiry after peek", async () => {
  const grant = await workspace();
  const started = await startSession(grant, { message: "work" });
  const command = await startCommand(grant, started);
  await waitForSessionInputWithEvent(client.db, grant.workspaceId, started.session.id, {
    reason: "waiting for command",
    timeoutSeconds: 600,
    command: {
      accountId: grant.accountId,
      operationKey: crypto.randomUUID(),
      actor: {
        type: "agent_attempt",
        sessionId: started.session.id,
        turnId: started.turn.id,
        attemptId: started.attemptId,
        executionGeneration: started.turn.executionGeneration,
      },
    },
  });
  await settleIdle(grant, started);
  await settleConnectedMachineSessionBackgroundCommand(client.db, {
    ...command,
    outcome: "exited",
    exitCode: 0,
    reason: "op_exit",
  });
  expect(await peekSessionWork(client.db, grant.workspaceId, started.session.id)).toEqual({
    kind: "runnable",
  });
  await shared.admin`update sessions set input_wait_until=now()-interval '1 second' where id=${started.session.id}`;
  const reopened = createDb(shared.appUrl);
  try {
    const claim = await claimSessionWorkForAttempt(reopened.db, grant.workspaceId, {
      sessionId: started.session.id,
      workflowId: `session-${started.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claim).toMatchObject({ action: "unclaimed", reason: "no-work" });
    expect(await peekSessionWork(reopened.db, grant.workspaceId, started.session.id)).toMatchObject(
      { kind: "input-wait", disposition: "timeout" },
    );
    expect(
      await settleConnectedMachineSessionBackgroundCommand(reopened.db, {
        ...command,
        outcome: "exited",
        exitCode: 0,
        reason: "op_exit",
      }),
    ).toBeNull();
    const rows =
      await shared.admin`select state from session_system_updates where session_id=${started.session.id} and source_id=${command.commandId}`;
    expect([...rows]).toEqual([{ state: "pending" }]);
  } finally {
    await reopened.close();
  }
});

const questions = [
  {
    id: "environment",
    kind: "single_select" as const,
    prompt: "Which environment should I deploy to?",
    options: [
      { id: "staging", label: "Staging" },
      { id: "production", label: "Production" },
    ],
    required: true,
    allowOther: false,
  },
];

async function freezeChild(
  grant: Grant,
  child: Started,
  options: {
    approvals?: unknown[];
    requestId?: string;
    parallelRequestId?: string;
    questions?: unknown[];
  } = {},
) {
  const asked = (options.questions ?? questions) as typeof questions;
  const requestId = options.requestId ?? crypto.randomUUID();
  const parallelRequests = options.parallelRequestId
    ? [
        {
          id: options.parallelRequestId,
          toolCallId: "human-call-2",
          questions: asked,
          allowSkip: false,
          expiresAt: null,
        },
      ]
    : [];
  const settled = await applySessionTurnSettlement(client.db, grant.workspaceId, {
    sessionId: child.session.id,
    turnId: child.turn.id,
    triggerEventId: child.turn.triggerEventId,
    attemptId: child.attemptId,
    turnStatus: "requires_action",
    sessionStatus: "requires_action",
    activeTurnId: child.turn.id,
    runState: {
      serializedRunState: JSON.stringify({ version: 1, interrupted: true }),
      pendingApprovals: options.approvals ?? [],
      humanInputRequests: [
        {
          id: requestId,
          toolCallId: "human-call-1",
          questions: asked,
          allowSkip: false,
          expiresAt: null,
        },
        ...parallelRequests,
      ],
    },
    events: [
      {
        type: "session.humanInput.requested",
        payload: {
          request: { id: requestId, questions: asked, allowSkip: false, expiresAt: null },
        },
      },
      ...parallelRequests.map((request) => ({
        type: "session.humanInput.requested" as const,
        payload: {
          request: { id: request.id, questions: asked, allowSkip: false, expiresAt: null },
        },
      })),
      ...(options.approvals && options.approvals.length > 0
        ? [
            {
              type: "session.requiresAction" as const,
              payload: { approvals: options.approvals },
            },
          ]
        : []),
      { type: "session.status.changed" as const, payload: { status: "requires_action" } },
    ],
  });
  expect(settled.action).toBe("settled");
  return { requestId };
}

async function settleIdle(grant: Grant, started: Started) {
  const settled = await applySessionTurnSettlement(client.db, grant.workspaceId, {
    sessionId: started.session.id,
    turnId: started.turn.id,
    triggerEventId: started.turn.triggerEventId,
    attemptId: started.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: "turn.completed", payload: { reason: "test" } }],
  });
  expect(settled.action).toBe("settled");
}

async function outbox(grant: Grant, dedupeKey: string) {
  return await getSessionSystemUpdateOutboxByDedupeKey(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    dedupeKey,
  });
}

/** What the worker's parent-wake delivery does with one committed outbox row. */
async function deliver(row: SessionSystemUpdateOutboxDelivery) {
  return await addSessionSystemUpdateWithSourceMutation(
    client.db,
    {
      accountId: row.accountId,
      workspaceId: row.workspaceId,
      sessionId: row.targetSessionId,
      ...sessionSystemUpdateOutboxKindPayload(row),
      classification: row.classification,
      sourceId: row.sourceId,
      dedupeKey: row.dedupeKey,
      summary: row.summary,
      lineage: row.lineage,
      personalConnectionDelegations: row.personalConnectionDelegations,
      xaiProviderAccountAuthoritySnapshot: row.xaiProviderAccountAuthoritySnapshot,
    },
    async (tx) => {
      await markSessionSystemUpdateOutboxDeliveredInTransaction(tx, row);
    },
  );
}

async function pause(
  grant: Grant,
  sessionId: string,
  actor: Parameters<typeof mutateSessionControlInTransaction>[1]["actor"],
  reason?: string,
) {
  return await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
    db.transaction((tx) =>
      mutateSessionControlInTransaction(tx as unknown as typeof db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId,
        actor,
        operationKey: crypto.randomUUID(),
        action: "pause",
        ...(reason ? { reason } : {}),
      }),
    ),
  );
}

function materialize(grant: Grant, sessionId: string, cap: number | null = null) {
  return materializeGoalContinuation(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId,
    workflowId: `session-${sessionId}`,
    defaultMaxAutoContinuations: cap,
    budgetBlocked: null,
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

describe("child lifecycle notices", () => {
  test("a requires_action freeze enqueues one bounded child_requires_action row; no parent, no row", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, {
      parent,
      message: "work",
    });
    const root = await startSession(grant, { message: "standalone" });
    const { requestId } = await freezeChild(grant, child, {
      approvals: [{ id: "tool-call-1", rawItem: { name: "write_file", arguments: "secret" } }],
    });
    await freezeChild(grant, root);
    const dedupeKey = childRequiresActionDedupeKey({
      childSessionId: child.session.id,
      turnId: child.turn.id,
      turnGeneration: child.turn.executionGeneration,
    });
    const row = await outbox(grant, dedupeKey);
    expect(row).toMatchObject({
      status: "pending",
      kind: "child_requires_action",
      classification: "action_required",
      sourceSessionId: child.session.id,
      targetSessionId: parent.session.id,
      payload: {
        type: "child_requires_action",
        childSessionId: child.session.id,
        childTurnId: child.turn.id,
        childTurnGeneration: child.turn.executionGeneration,
        truncated: false,
        requests: [
          {
            kind: "human_input",
            requestId,
            questionCount: 1,
            firstQuestion: "Which environment should I deploy to?",
            allowSkip: false,
            expiresAt: null,
          },
          { kind: "approval", approvalId: "tool-call-1", toolName: "write_file" },
        ],
      },
      lineage: {
        childSessionId: child.session.id,
        parentSessionId: parent.session.id,
        parentTurnId: parent.turn.id,
        turnId: child.turn.id,
      },
    });
    expect(JSON.stringify(row!.payload)).not.toContain("secret");
    expect(row!.summary).toContain("needs input");
    expect(row!.summary).toContain("Which environment should I deploy to?");
    // A root session without a parent produces nothing.
    expect(
      await outbox(
        grant,
        childRequiresActionDedupeKey({
          childSessionId: root.session.id,
          turnId: root.turn.id,
          turnGeneration: root.turn.executionGeneration,
        }),
      ),
    ).toBeNull();
  });

  test("a blocking question wakes an idle parent with an active, completed or no goal, never a paused goal", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, {
      parent,
      message: "work",
    });
    await settleIdle(grant, parent);
    await freezeChild(grant, child);
    const row = (await outbox(
      grant,
      childRequiresActionDedupeKey({
        childSessionId: child.session.id,
        turnId: child.turn.id,
        turnGeneration: child.turn.executionGeneration,
      }),
    ))!;
    const delivered = await deliver(row);
    if (delivered.reason !== "added") throw new Error(`unexpected ${delivered.reason}`);
    expect(delivered.added).toBe(true);
    expect(delivered.workflowWakeRevision).not.toBeNull();
    expect(delivered.workflowWakeRevision).not.toBeNull();
    expect(delivered.events.map((event) => event.type)).toEqual(["system.update.pending"]);
    const pending = await listOutstandingSessionSystemUpdates(
      client.db,
      grant.workspaceId,
      parent.session.id,
    );
    expect(pending.map((update) => update.kind)).toEqual(["child_requires_action"]);
    expect((await outbox(grant, row.dedupeKey))!.status).toBe("delivered");
    // Redelivery of the same row is a duplicate, not a second pending input.
    const again = await deliver(row);
    expect(again.reason).toBe("duplicate");

    // A parent with no goal (an ordinary chat that started a worker) is woken
    // by the worker's question, exactly like by its terminal result, so it can
    // answer or tell the person.
    const noGoalParent = await startSession(grant, { message: "no goal" });
    const noGoalChild = await startSession(grant, {
      parent: noGoalParent,
      message: "work",
    });
    await settleIdle(grant, noGoalParent);
    await freezeChild(grant, noGoalChild);
    const woken = await deliver(
      (await outbox(
        grant,
        childRequiresActionDedupeKey({
          childSessionId: noGoalChild.session.id,
          turnId: noGoalChild.turn.id,
          turnGeneration: noGoalChild.turn.executionGeneration,
        }),
      ))!,
    );
    if (woken.reason !== "added") throw new Error(`unexpected ${woken.reason}`);
    expect(woken.shouldWake).toBe(true);
    expect(woken.workflowWakeRevision).not.toBeNull();
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: noGoalParent.session.id,
      workflowId: `session-${noGoalParent.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claim.action).toBe("claimed");
    const [claimedNotice] = await shared.admin`
      select state from session_system_updates
      where session_id=${noGoalParent.session.id} and kind='child_requires_action'`;
    expect(claimedNotice).toMatchObject({ state: "delivered" });

    // A parent whose goal was settled (paused by intent) is not restarted by
    // a late question; the notice stays pending for its next turn.
    const pausedParent = await startSession(grant, { goal: true, message: "paused goal" });
    const pausedChild = await startSession(grant, { parent: pausedParent, message: "work" });
    await settleIdle(grant, pausedParent);
    await setSessionGoalStatus(client.db, grant.workspaceId, pausedParent.session.id, {
      status: "paused",
      rationale: "waiting on the person",
    });
    await freezeChild(grant, pausedChild);
    const quiet = await deliver(
      (await outbox(
        grant,
        childRequiresActionDedupeKey({
          childSessionId: pausedChild.session.id,
          turnId: pausedChild.turn.id,
          turnGeneration: pausedChild.turn.executionGeneration,
        }),
      ))!,
    );
    if (quiet.reason !== "added") throw new Error(`unexpected ${quiet.reason}`);
    expect(quiet.shouldWake).toBe(false);
    expect(quiet.workflowWakeRevision).toBeNull();

    // A parent whose goal is completed still owns the worker: its question
    // wakes the parent so the agent can answer before the person has to,
    // without reopening the goal.
    const completedParent = await startSession(grant, { goal: true, message: "completed goal" });
    const completedChild = await startSession(grant, { parent: completedParent, message: "work" });
    await settleIdle(grant, completedParent);
    await setSessionGoalStatus(client.db, grant.workspaceId, completedParent.session.id, {
      status: "completed",
      evidence: "done",
    });
    await freezeChild(grant, completedChild);
    const answerable = await deliver(
      (await outbox(
        grant,
        childRequiresActionDedupeKey({
          childSessionId: completedChild.session.id,
          turnId: completedChild.turn.id,
          turnGeneration: completedChild.turn.executionGeneration,
        }),
      ))!,
    );
    if (answerable.reason !== "added") throw new Error(`unexpected ${answerable.reason}`);
    expect(answerable.shouldWake).toBe(true);
    expect(answerable.workflowWakeRevision).not.toBeNull();
    expect(answerable.events.map((event) => event.type)).toEqual(["system.update.pending"]);
    const completedClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: completedParent.session.id,
      workflowId: `session-${completedParent.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(completedClaim.action).toBe("claimed");
    const [completedGoal] = await shared.admin`
      select status from session_goals where session_id=${completedParent.session.id}`;
    expect(completedGoal).toMatchObject({ status: "completed" });
  });

  test("a parent busy in a turn gets the child's question at its next turn, with every question", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    const { requestId } = await freezeChild(grant, child);
    const row = (await outbox(
      grant,
      childRequiresActionDedupeKey({
        childSessionId: child.session.id,
        turnId: child.turn.id,
        turnGeneration: child.turn.executionGeneration,
      }),
    ))!;
    // The notice carries the compact questions the parent needs to answer.
    expect(row.payload).toMatchObject({
      requests: [
        {
          kind: "human_input",
          requestId,
          questions: [
            {
              id: "environment",
              kind: "single_select",
              prompt: "Which environment should I deploy to?",
              required: true,
              options: [
                { id: "staging", label: "Staging" },
                { id: "production", label: "Production" },
              ],
            },
          ],
        },
      ],
    });
    const delivered = await deliver(row);
    if (delivered.reason !== "added") throw new Error("notice not added");
    // Mid-turn: no wake now, the input waits for the turn to end.
    expect(delivered.shouldWake).toBe(false);
    await settleIdle(grant, parent);
    expect(await peekSessionWork(client.db, grant.workspaceId, parent.session.id)).toEqual({
      kind: "runnable",
    });
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: parent.session.id,
      workflowId: `session-${parent.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claim.action).toBe("claimed");
    if (claim.action !== "claimed") throw new Error("unreachable");
    const [notice] = await shared.admin`
      select state, delivered_turn_id from session_system_updates
      where session_id=${parent.session.id} and kind='child_requires_action'`;
    expect(notice).toMatchObject({ state: "delivered", delivered_turn_id: claim.turn.id });
  });

  test("a person and the parent agent answering at once: one answer, one resolution notice", async () => {
    for (const round of [0, 1, 2, 3, 4, 5]) {
      const grant = await workspace();
      const parent = await startSession(grant, { goal: true, message: "orchestrate" });
      const child = await startSession(grant, { parent, message: "work" });
      const { requestId } = await freezeChild(grant, child);
      const answer = (who: "human" | "agent") =>
        acceptSessionHumanInputResponse(client.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: child.session.id,
          requestId,
          response: {
            outcome: "answered",
            answers: [
              { questionId: "environment", values: [who === "human" ? "production" : "staging"] },
            ],
          },
          respondedBy: who === "human" ? grant.subjectId : `agent_attempt:${parent.attemptId}`,
          clientEventId: crypto.randomUUID(),
        });
      const order = round % 2 === 0 ? (["human", "agent"] as const) : (["agent", "human"] as const);
      const runs = order.map((who) => answer(who));
      const results = await Promise.all(runs);
      const accepted = results.filter((result) => result.action === "accepted");
      const lost = results.filter((result) => result.action === "completed");
      expect(accepted).toHaveLength(1);
      expect(lost).toHaveLength(1);
      expect(lost[0]).toMatchObject({ settledBy: "earlier_response" });
      if (accepted[0]!.action !== "accepted" || lost[0]!.action !== "completed") {
        throw new Error("unreachable");
      }
      // The loser is handed the winner's event, never a second answer.
      expect(lost[0]!.event.id).toBe(accepted[0]!.event.id);
      const responses = (
        await listSessionEvents(client.db, grant.workspaceId, child.session.id)
      ).filter((event) => event.type === "user.humanInputResponse");
      expect(responses).toHaveLength(1);
      const winner = accepted[0]!.request.respondedBy?.startsWith("agent_attempt:")
        ? "agent_attempt"
        : "human";
      expect(responses[0]!.payload).toMatchObject({ requestId, respondedByKind: winner });
      const resolutions = await shared.admin`
        select payload from session_system_update_outbox
        where source_session_id=${child.session.id} and kind='child_requires_action_resolved'`;
      expect(resolutions).toHaveLength(1);
      expect(resolutions[0]!.payload).toMatchObject({ requestId, respondedByKind: winner });
    }
  });

  test("compact questions give way to the byte bound before whole requests do", () => {
    const many = Array.from({ length: 20 }, (_, index) => ({
      id: `q${index}`,
      kind: "single_select" as const,
      prompt: `Question ${index} ${"x".repeat(400)}`,
      options: Array.from({ length: 20 }, (_unused, option) => ({
        id: `o${option}`,
        label: `Option ${option} ${"y".repeat(100)}`,
      })),
      required: true,
      allowOther: false,
    }));
    const small = [{ ...questions[0]!, id: "env" }];
    const payload = buildChildRequiresActionPayload({
      childSessionId: crypto.randomUUID(),
      childTurnId: crypto.randomUUID(),
      childTurnGeneration: 1,
      humanInputRequests: [
        { id: crypto.randomUUID(), questions: small, allowSkip: false },
        { id: crypto.randomUUID(), questions: many, allowSkip: true },
      ],
      pendingApprovals: [],
    });
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(8 * 1024);
    expect(payload.truncated).toBe(false);
    expect(payload.requests).toHaveLength(2);
    const [first, second] = payload.requests;
    expect(first).toMatchObject({ kind: "human_input", questions: [{ id: "env" }] });
    expect(second).toMatchObject({ kind: "human_input", questionCount: 20 });
    expect(second && "questions" in second ? second.questions : undefined).toBeUndefined();
    expect(childRequiresActionSummary(crypto.randomUUID(), payload)).toContain(
      "read the worker's request_human_input call with session_events",
    );
  });

  test("compact questions never carry a secret spec, and a Skill review is marked human-only", () => {
    const payload = buildChildRequiresActionPayload({
      childSessionId: crypto.randomUUID(),
      childTurnId: crypto.randomUUID(),
      childTurnGeneration: 1,
      humanInputRequests: [
        {
          id: crypto.randomUUID(),
          allowSkip: false,
          questions: [
            {
              id: "github_password",
              kind: "secret",
              prompt: "GitHub password",
              options: [{ id: "never", label: "never copied" }],
              required: true,
              allowOther: false,
              secret: {
                item: "GitHub",
                field: "password",
                fieldKind: "concealed",
                itemType: "login",
                website: "https://github.com",
                username: { prompt: "Email", value: "owner@example.com" },
                looksLike: "ghp_...",
                saveTo: "user",
                allowGenerate: true,
                autocomplete: "current-password",
              },
            },
            {
              id: "skill:review",
              kind: "single_select",
              prompt: "Save this exact Skill revision for this workspace?",
              options: [{ id: "approve", label: "Save" }],
              required: true,
              allowOther: false,
              skillReview: {
                sourceOperationId: crypto.randomUUID(),
                skillId: crypto.randomUUID(),
                revisionId: crypto.randomUUID(),
                expectedRevisionId: null,
                expectedScopeVersion: 1,
              },
            },
          ],
        },
      ],
      pendingApprovals: [],
    });
    const [request] = payload.requests;
    expect(request && "questions" in request ? request.questions : undefined).toEqual([
      {
        id: "github_password",
        kind: "secret",
        prompt: "GitHub password",
        required: true,
        options: [],
      },
      {
        id: "skill:review",
        kind: "single_select",
        prompt: "Save this exact Skill revision for this workspace?",
        required: true,
        options: [{ id: "approve", label: "Save" }],
        humanOnly: true,
      },
    ]);
    const serialized = JSON.stringify(payload);
    for (const leaked of [
      '"secret":',
      '"username":',
      '"website":',
      '"looksLike":',
      "owner@example.com",
      "github.com",
      "skillReview",
      "never copied",
    ]) {
      expect(serialized).not.toContain(leaked);
    }
  });

  test("child_progress is deferred: pending row without a wake, newer note supersedes older", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, {
      parent,
      message: "work",
      goal: true,
    });
    await settleIdle(grant, parent);
    const progress = async (note: string) =>
      await recordSessionGoalProgressWithEvent(client.db, grant.workspaceId, child.session.id, {
        progressNote: note,
        command: {
          accountId: grant.accountId,
          actor: {
            type: "agent_attempt",
            attemptId: child.attemptId,
            sessionId: child.session.id,
            turnId: child.turn.id,
            executionGeneration: child.turn.executionGeneration,
          },
          operationKey: crypto.randomUUID(),
        },
      });
    const first = await progress("one third done");
    const second = await progress("two thirds done");
    const firstRow = (await outbox(
      grant,
      childProgressDedupeKey({ childSessionId: child.session.id, receiptId: first.operationId }),
    ))!;
    const secondRow = (await outbox(
      grant,
      childProgressDedupeKey({ childSessionId: child.session.id, receiptId: second.operationId }),
    ))!;
    expect(firstRow).toMatchObject({
      kind: "child_progress",
      classification: "info",
      payload: { type: "child_progress", progressNote: "one third done" },
    });
    const deliveredFirst = await deliver(firstRow);
    if (deliveredFirst.reason !== "added") throw new Error("first progress not added");
    expect(deliveredFirst.shouldWake).toBe(false);
    expect(deliveredFirst.workflowWakeRevision).toBeNull();
    // Deferred: the parent stays idle (not flipped to queued) and the peek
    // without a hold still reports runnable because a pending row exists.
    expect(await peekSessionWork(client.db, grant.workspaceId, parent.session.id)).toEqual({
      kind: "runnable",
    });
    const deliveredSecond = await deliver(secondRow);
    if (deliveredSecond.reason !== "added") throw new Error("second progress not added");
    expect(deliveredSecond.events.map((event) => event.type)).toEqual([
      "system.update.pending",
      "system.update.cancelled",
    ]);
    expect(deliveredSecond.events[1]!.payload).toMatchObject({
      updateIds: [deliveredFirst.update.id],
      reason: "superseded_by_newer_progress",
      supersededByUpdateId: deliveredSecond.update.id,
    });
    const pending = await listOutstandingSessionSystemUpdates(
      client.db,
      grant.workspaceId,
      parent.session.id,
    );
    expect(pending.map((update) => update.id)).toEqual([deliveredSecond.update.id]);
  });

  test("a resolution supersedes the pending child_requires_action of the same boundary", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, {
      parent,
      message: "work",
    });
    const { requestId } = await freezeChild(grant, child);
    const requiresActionRow = (await outbox(
      grant,
      childRequiresActionDedupeKey({
        childSessionId: child.session.id,
        turnId: child.turn.id,
        turnGeneration: child.turn.executionGeneration,
      }),
    ))!;
    const deliveredRequiresAction = await deliver(requiresActionRow);
    if (deliveredRequiresAction.reason !== "added") throw new Error("notice not added");
    // The parent is mid-turn: the row stays pending and no wake is registered.
    expect(deliveredRequiresAction.shouldWake).toBe(false);

    const answered = await acceptSessionHumanInputResponse(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.session.id,
      requestId,
      response: {
        outcome: "answered",
        answers: [{ questionId: "environment", values: ["staging"] }],
      },
      respondedBy: `agent_attempt:${parent.attemptId}`,
    });
    expect(answered.action).toBe("accepted");
    const resolvedRow = (await outbox(
      grant,
      childRequiresActionResolvedDedupeKey({
        childSessionId: child.session.id,
        turnId: child.turn.id,
        turnGeneration: child.turn.executionGeneration,
        requestId,
        approvalId: null,
      }),
    ))!;
    expect(resolvedRow).toMatchObject({
      kind: "child_requires_action_resolved",
      classification: "info",
      payload: {
        type: "child_requires_action_resolved",
        requestId,
        approvalId: null,
        outcome: "answered",
        respondedByKind: "agent_attempt",
      },
    });
    const deliveredResolved = await deliver(resolvedRow);
    if (deliveredResolved.reason !== "added") throw new Error("resolution not added");
    expect(deliveredResolved.shouldWake).toBe(false);
    expect(deliveredResolved.events.map((event) => event.type)).toEqual([
      "system.update.pending",
      "system.update.cancelled",
    ]);
    expect(deliveredResolved.events[1]!.payload).toMatchObject({
      updateIds: [deliveredRequiresAction.update.id],
      reason: "superseded_by_resolution",
    });
    const pending = await listOutstandingSessionSystemUpdates(
      client.db,
      grant.workspaceId,
      parent.session.id,
    );
    expect(pending.map((update) => update.kind)).toEqual(["child_requires_action_resolved"]);
  });

  test("an answer also settles a notice whose questions were cut away to fit", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    const { requestId } = await freezeChild(grant, child);
    const boundary = {
      childSessionId: child.session.id,
      turnId: child.turn.id,
      turnGeneration: child.turn.executionGeneration,
    };
    const notice = await deliver((await outbox(grant, childRequiresActionDedupeKey(boundary)))!);
    if (notice.reason !== "added") throw new Error("notice not added");
    const cut = await shared.admin`
      update session_system_updates
      set payload = payload || '{"requests": [], "truncated": true}'::jsonb
      where id = ${notice.update.id} returning id`;
    expect(cut).toHaveLength(1);

    await acceptSessionHumanInputResponse(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.session.id,
      requestId,
      response: {
        outcome: "answered",
        answers: [{ questionId: "environment", values: ["staging"] }],
      },
      respondedBy: `agent_attempt:${parent.attemptId}`,
    });
    const key = childRequiresActionResolvedDedupeKey({ ...boundary, requestId, approvalId: null });
    await deliver((await outbox(grant, key))!);
    const pending = await listOutstandingSessionSystemUpdates(
      client.db,
      grant.workspaceId,
      parent.session.id,
    );
    expect(pending.map((update) => update.kind)).toEqual(["child_requires_action_resolved"]);
  });

  test("a question goes past a parent that can't act to the nearest ancestor that can, and its resolution follows", async () => {
    const grant = await workspace();
    const root = await startSession(grant, { goal: true, message: "coordinate" });
    const coordinator = await startSession(grant, { parent: root, message: "coordinate a part" });
    const parent = await startSession(grant, { parent: coordinator, message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    // The parent failed: its agent cannot answer anything now.
    await shared.admin`
      update sessions set status = 'failed', active_turn_id = null
      where id = ${parent.session.id}`;
    const { requestId } = await freezeChild(grant, child);
    const key = childRequiresActionDedupeKey({
      childSessionId: child.session.id,
      turnId: child.turn.id,
      turnGeneration: child.turn.executionGeneration,
    });
    const row = (await outbox(grant, key))!;
    // Only the nearest ancestor that can act gets it, not every ancestor.
    expect(row.targetSessionId).toBe(coordinator.session.id);
    expect(row.sourceSessionId).toBe(child.session.id);
    expect(row.lineage).toMatchObject({
      childSessionId: child.session.id,
      parentSessionId: coordinator.session.id,
      parentTurnId: coordinator.turn.id,
      escalatedFromSessionId: parent.session.id,
    });
    expect(row.summary).toContain(`Its parent session ${parent.session.id} can't act on it`);
    const delivered = await deliver(row);
    if (delivered.reason !== "added") throw new Error(`unexpected ${delivered.reason}`);
    expect(
      (
        await listOutstandingSessionSystemUpdates(
          client.db,
          grant.workspaceId,
          coordinator.session.id,
        )
      ).map((update) => update.kind),
    ).toEqual(["child_requires_action"]);

    // The coordinator answers; the resolution lands where the question did.
    const answered = await acceptSessionHumanInputResponse(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.session.id,
      requestId,
      response: {
        outcome: "answered",
        answers: [{ questionId: "environment", values: ["staging"] }],
      },
      respondedBy: `agent_attempt:${coordinator.attemptId}`,
    });
    expect(answered.action).toBe("accepted");
    const resolved = (await outbox(
      grant,
      childRequiresActionResolvedDedupeKey({
        childSessionId: child.session.id,
        turnId: child.turn.id,
        turnGeneration: child.turn.executionGeneration,
        requestId,
        approvalId: null,
      }),
    ))!;
    expect(resolved.targetSessionId).toBe(coordinator.session.id);
    const deliveredResolved = await deliver(resolved);
    if (deliveredResolved.reason !== "added") throw new Error("resolution not added");
    expect(deliveredResolved.events[1]?.payload).toMatchObject({
      updateIds: [delivered.update.id],
      reason: "superseded_by_resolution",
    });

    // A parent whose agent has no session tools also passes the question on.
    const toolless = await startSession(grant, { parent: root, message: "no session tools" });
    const toollessChild = await startSession(grant, { parent: toolless, message: "work" });
    await shared.admin`
      update sessions set agent_config = case
        when agent_config is null then '{"capabilities":{"subagents":false}}'::jsonb
        else jsonb_set(agent_config, '{capabilities,subagents}', 'false'::jsonb)
      end
      where id = ${toolless.session.id}`;
    await freezeChild(grant, toollessChild);
    const toollessRow = (await outbox(
      grant,
      childRequiresActionDedupeKey({
        childSessionId: toollessChild.session.id,
        turnId: toollessChild.turn.id,
        turnGeneration: toollessChild.turn.executionGeneration,
      }),
    ))!;
    expect(toollessRow.targetSessionId).toBe(root.session.id);

    // Cancelling the child resolves its question where the question landed.
    const toollessRequest = (await outbox(
      grant,
      childRequiresActionDedupeKey({
        childSessionId: toollessChild.session.id,
        turnId: toollessChild.turn.id,
        turnGeneration: toollessChild.turn.executionGeneration,
      }),
    ))!;
    expect(toollessRequest.targetSessionId).toBe(root.session.id);
    await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: toollessChild.session.id,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "cancel",
        }),
      ),
    );
    const [cancelledResolution] = await shared.admin`
      select target_session_id, lineage from session_system_update_outbox
      where source_session_id = ${toollessChild.session.id}
        and kind = 'child_requires_action_resolved'`;
    expect(cancelledResolution).toMatchObject({
      target_session_id: root.session.id,
      lineage: { childSessionId: toollessChild.session.id, parentSessionId: root.session.id },
    });

    // With no ancestor that can act, the question stays with the parent.
    const lone = await startSession(grant, { message: "top level" });
    const loneChild = await startSession(grant, { parent: lone, message: "work" });
    await shared.admin`
      update sessions set status = 'failed', active_turn_id = null where id = ${lone.session.id}`;
    await freezeChild(grant, loneChild);
    expect(
      (await outbox(
        grant,
        childRequiresActionDedupeKey({
          childSessionId: loneChild.session.id,
          turnId: loneChild.turn.id,
          turnGeneration: loneChild.turn.executionGeneration,
        }),
      ))!.targetSessionId,
    ).toBe(lone.session.id);

    // A parent that can act keeps its child's question.
    const able = await startSession(grant, { parent: root, message: "able" });
    const ableChild = await startSession(grant, { parent: able, message: "work" });
    await freezeChild(grant, ableChild);
    const ableRow = (await outbox(
      grant,
      childRequiresActionDedupeKey({
        childSessionId: ableChild.session.id,
        turnId: ableChild.turn.id,
        turnGeneration: ableChild.turn.executionGeneration,
      }),
    ))!;
    expect(ableRow.targetSessionId).toBe(able.session.id);
    expect(ableRow.lineage).not.toHaveProperty("escalatedFromSessionId");
  });

  test("approval decisions and terminal cancellation also resolve, with the parent locked", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const approvalChild = await startSession(grant, {
      parent,
      message: "approval",
    });
    await freezeChild(grant, approvalChild, { approvals: [{ id: "tool-call-9" }] });
    const decided = await acceptSessionApprovalDecision(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: approvalChild.session.id,
      subjectId: grant.subjectId,
      payload: { approvalId: "tool-call-9", decision: "approve" },
    });
    expect(decided.action).toBe("accepted");
    expect(
      await outbox(
        grant,
        childRequiresActionResolvedDedupeKey({
          childSessionId: approvalChild.session.id,
          turnId: approvalChild.turn.id,
          turnGeneration: approvalChild.turn.executionGeneration,
          requestId: null,
          approvalId: "tool-call-9",
        }),
      ),
    ).toMatchObject({
      kind: "child_requires_action_resolved",
      payload: { approvalId: "tool-call-9", outcome: "approved", respondedByKind: "human" },
    });

    const cancelledChild = await startSession(grant, {
      parent,
      message: "cancel me",
    });
    const { requestId } = await freezeChild(grant, cancelledChild);
    await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: cancelledChild.session.id,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "cancel",
        }),
      ),
    );
    expect(
      await outbox(
        grant,
        childRequiresActionResolvedDedupeKey({
          childSessionId: cancelledChild.session.id,
          turnId: cancelledChild.turn.id,
          turnGeneration: cancelledChild.turn.executionGeneration,
          requestId,
          approvalId: null,
        }),
      ),
    ).toMatchObject({
      kind: "child_requires_action_resolved",
      payload: { requestId, outcome: "cancelled", respondedByKind: "system" },
    });
    expect(
      await outbox(grant, `child-completion:${cancelledChild.session.id}:cancelled`),
    ).toMatchObject({ kind: "child_terminal_result" });
  });

  test("cancelling a chat with an undelivered update and an unanswered tool call writes events in order and ends its input wait", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await freezeChild(grant, child);
    const json = shared.admin.json;
    const updateId = crypto.randomUUID();
    const call = { type: "function_call", callId: "call-1", name: "exec_command", arguments: "{}" };
    // Fixture only: an update still waiting for the chat and a tool call of
    // the frozen turn that never got its result.
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`insert into session_system_updates
        (id, account_id, workspace_id, session_id, kind, source_id, dedupe_key, summary, payload, state)
        values (${updateId}, ${grant.accountId}, ${grant.workspaceId}, ${child.session.id},
          'agent_message', ${updateId}, ${updateId}, 'update', ${json({ type: "agent_message" })},
          'pending')`;
      await sql`insert into session_pending_tool_calls
        (account_id, workspace_id, session_id, turn_id, execution_generation, attempt_id, call_id,
          call_type, call_item, call_item_ordered)
        values (${grant.accountId}, ${grant.workspaceId}, ${child.session.id}, ${child.turn.id},
          ${child.turn.executionGeneration}, ${child.attemptId}, 'call-1', 'function_call',
          ${json(call)}, ${JSON.stringify(call)})`;
      // An input wait an earlier turn set, which nothing will settle once
      // the chat is cancelled.
      await sql`update sessions set input_wait_turn_id = ${child.turn.id},
          input_wait_until = now() - interval '1 day', input_wait_reason = 'Waiting for CI',
          input_wait_set_at = now() - interval '2 days'
        where id = ${child.session.id}`;
    });
    const [before] = await shared.admin<{ last: number }[]>`
      select last_sequence as last from session_event_cursors where session_id = ${child.session.id}`;

    await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: child.session.id,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "cancel",
        }),
      ),
    );

    const written = await shared.admin<{ sequence: number; type: string }[]>`
      select sequence, type from session_events
      where session_id = ${child.session.id} and sequence > ${before!.last} order by sequence`;
    expect(written.map((event) => event.sequence)).toEqual(
      written.map((_, index) => before!.last + 1 + index),
    );
    const types = written.map((event) => event.type);
    expect(types).toContain("system.update.cancelled");
    expect(types).toContain("turn.cancelled");
    expect(types.indexOf("agent.toolCall.output")).toBeGreaterThanOrEqual(0);
    expect(types.indexOf("agent.toolCall.output")).toBeLessThan(types.indexOf("turn.cancelled"));
    const [session] = await shared.admin<{ status: string; waiting: boolean }[]>`
      select status, input_wait_until is not null as waiting from sessions
      where id = ${child.session.id}`;
    expect(session).toEqual({ status: "cancelled", waiting: false });
  });

  test("direct human pause notifies the parent; the parent's own attempt or an ancestor pause does not", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, {
      parent,
      message: "work",
    });
    const human = await pause(
      grant,
      child.session.id,
      { type: "human", subjectId: grant.subjectId },
      "needs a human look",
    );
    expect(
      await outbox(
        grant,
        childPausedDedupeKey({ childSessionId: child.session.id, receiptId: human.receipt.id }),
      ),
    ).toMatchObject({
      kind: "child_paused",
      classification: "action_required",
      payload: {
        type: "child_paused",
        actorKind: "human",
        reason: "needs a human look",
        operationId: human.receipt.id,
      },
    });

    // The parent's own live attempt pausing its child already knows: no notice.
    const second = await startSession(grant, {
      parent,
      message: "work two",
    });
    const byParent = await pause(grant, second.session.id, {
      type: "agent_attempt",
      attemptId: parent.attemptId,
      sessionId: parent.session.id,
      turnId: parent.turn.id,
      executionGeneration: parent.turn.executionGeneration,
    });
    expect(
      await outbox(
        grant,
        childPausedDedupeKey({ childSessionId: second.session.id, receiptId: byParent.receipt.id }),
      ),
    ).toBeNull();

    // Pausing the parent recursively holds its children but is a notice for
    // nobody: the parent has no parent, and the children were not targeted.
    const third = await startSession(grant, {
      parent,
      message: "work three",
    });
    const ancestor = await pause(grant, parent.session.id, {
      type: "human",
      subjectId: grant.subjectId,
    });
    expect(
      await outbox(
        grant,
        childPausedDedupeKey({ childSessionId: third.session.id, receiptId: ancestor.receipt.id }),
      ),
    ).toBeNull();
  });

  test("a no-goal session wait is ended only by immediate-class child input", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: false, message: "orchestrate" });
    const child = await startSession(grant, {
      parent,
      message: "work",
      goal: true,
    });
    const waiting = await waitForSessionInputWithEvent(
      client.db,
      grant.workspaceId,
      parent.session.id,
      {
        reason: "waiting for the worker",
        timeoutSeconds: 600,
        command: {
          accountId: grant.accountId,
          actor: {
            type: "agent_attempt",
            attemptId: parent.attemptId,
            sessionId: parent.session.id,
            turnId: parent.turn.id,
            executionGeneration: parent.turn.executionGeneration,
          },
          operationKey: crypto.randomUUID(),
        },
      },
    );
    await settleIdle(grant, parent);
    expect(await peekSessionWork(client.db, grant.workspaceId, parent.session.id)).toEqual({
      kind: "input-wait",
      disposition: "held",
      waitTurnId: parent.turn.id,
      deadlineAt: waiting.deadlineAt,
    });

    // A deferred child_progress leaves the hold in place.
    const progress = await recordSessionGoalProgressWithEvent(
      client.db,
      grant.workspaceId,
      child.session.id,
      {
        progressNote: "still working",
        command: {
          accountId: grant.accountId,
          actor: {
            type: "agent_attempt",
            attemptId: child.attemptId,
            sessionId: child.session.id,
            turnId: child.turn.id,
            executionGeneration: child.turn.executionGeneration,
          },
          operationKey: crypto.randomUUID(),
        },
      },
    );
    await deliver(
      (await outbox(
        grant,
        childProgressDedupeKey({
          childSessionId: child.session.id,
          receiptId: progress.operationId,
        }),
      ))!,
    );
    expect(await peekSessionWork(client.db, grant.workspaceId, parent.session.id)).toEqual({
      kind: "input-wait",
      disposition: "held",
      waitTurnId: parent.turn.id,
      deadlineAt: waiting.deadlineAt,
    });

    // An immediate child_requires_action ends it: the parent becomes runnable.
    await freezeChild(grant, child);
    const delivered = await deliver(
      (await outbox(
        grant,
        childRequiresActionDedupeKey({
          childSessionId: child.session.id,
          turnId: child.turn.id,
          turnGeneration: child.turn.executionGeneration,
        }),
      ))!,
    );
    if (delivered.reason !== "added") throw new Error("notice not added");
    expect(delivered.workflowWakeRevision).not.toBeNull();
    expect(await peekSessionWork(client.db, grant.workspaceId, parent.session.id)).toEqual({
      kind: "runnable",
    });
    const events = await listSessionEvents(client.db, grant.workspaceId, parent.session.id);
    expect(events.filter((event) => event.type === "system.update.pending")).toHaveLength(2);
  });

  test("a long subscription capacity wait tells the parent at once, with its reset time", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const codexChild = await startSession(grant, { parent, message: "codex work" });
    const resetsAt = new Date(Date.now() + 4 * 24 * 60 * 60_000);
    const codex = await armSubscriptionCoreCapacityWait(client.db, "codex", {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: codexChild.session.id,
      turnId: codexChild.turn.id,
      attemptId: codexChild.attemptId,
      waitReason: "no_eligible_capacity",
      earliestResetAt: resetsAt,
      failurePayload: { error: "all connected Codex subscriptions are unavailable" },
    });
    if (codex.action !== "waiting") throw new Error(`codex wait not armed: ${codex.action}`);
    const codexNotice = await outbox(
      grant,
      childWaitingCapacityDedupeKey({
        childSessionId: codexChild.session.id,
        waiterId: codex.waiter.waiterId,
      }),
    );
    expect(codexNotice).toMatchObject({
      kind: "child_waiting_capacity",
      classification: "info",
      targetSessionId: parent.session.id,
      payload: {
        type: "child_waiting_capacity",
        childSessionId: codexChild.session.id,
        childTurnId: codexChild.turn.id,
        provider: "codex",
        nextCheckAt: codex.waiter.nextCheckAt.toISOString(),
        resetsAt: resetsAt.toISOString(),
      },
    });
    expect(codexNotice!.summary).toContain(
      `until about ${resetsAt.toISOString().slice(0, 16).replace("T", " ")} UTC`,
    );
    expect(codexNotice!.summary).toContain("session_set_model");
    // A worker's wait does not also notify the person: the parent handles it.
    expect(
      (await listSessionEvents(client.db, grant.workspaceId, codexChild.session.id)).some(
        (event) => event.type === "session.notification.posted",
      ),
    ).toBe(false);

    const claudeChild = await startSession(grant, { parent, message: "claude work" });
    const claude = await armSubscriptionCoreCapacityWait(client.db, "claude", {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: claudeChild.session.id,
      turnId: claudeChild.turn.id,
      attemptId: claudeChild.attemptId,
      waitReason: "capacity",
      earliestResetAt: null,
      failurePayload: { error: "all connected Claude subscriptions are unavailable" },
    });
    if (claude.action !== "waiting") throw new Error(`claude wait not armed: ${claude.action}`);
    expect(
      await outbox(
        grant,
        childWaitingCapacityDedupeKey({
          childSessionId: claudeChild.session.id,
          waiterId: claude.waiter.waiterId,
        }),
      ),
    ).toMatchObject({
      kind: "child_waiting_capacity",
      payload: { provider: "claude", childTurnId: claudeChild.turn.id },
    });

    // A wait that ends within minutes resumes by itself and stays quiet.
    const shortChild = await startSession(grant, { parent, message: "short wait" });
    const short = await armSubscriptionCoreCapacityWait(client.db, "codex", {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: shortChild.session.id,
      turnId: shortChild.turn.id,
      attemptId: shortChild.attemptId,
      waitReason: "no_eligible_capacity",
      earliestResetAt: new Date(Date.now() + 5 * 60_000),
      failurePayload: { error: "all connected Codex subscriptions are unavailable" },
    });
    if (short.action !== "waiting") throw new Error(`short wait not armed: ${short.action}`);
    expect(
      await outbox(
        grant,
        childWaitingCapacityDedupeKey({
          childSessionId: shortChild.session.id,
          waiterId: short.waiter.waiterId,
        }),
      ),
    ).toBeNull();

    // Immediate: it wakes the orchestrating parent instead of riding its next claim.
    await settleIdle(grant, parent);
    const delivered = await deliver(codexNotice!);
    if (delivered.reason !== "added") throw new Error("capacity notice not added");
    expect(delivered.workflowWakeRevision).not.toBeNull();
    expect(await peekSessionWork(client.db, grant.workspaceId, parent.session.id)).toEqual({
      kind: "runnable",
    });

    // A later check finds the reset later than the parent was told (its time
    // passed without capacity, or a longer limit binds): the parent gets a
    // second notice naming the reset that now holds, and the worker's
    // timeline a waiting event; the person still gets nothing.
    const laterReset = new Date(resetsAt.getTime() + 2 * 24 * 60 * 60_000);
    const reconcileCodex = (earliestResetAt: Date | null, healthRetryAt: Date | null = null) =>
      reconcileSubscriptionCoreCapacityWait(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: codexChild.session.id,
        waiterId: codex.waiter.waiterId,
        generation: codex.waiter.generation,
        evaluatedWakeRevision: codex.waiter.wakeRevision,
        evaluation: {
          kind: "wait",
          waitReason: "no_eligible_capacity",
          earliestResetAt,
          healthRetryAt,
        },
      });
    const restated = await reconcileCodex(laterReset);
    expect(restated.action).toBe("waiting");
    expect(restated.events.map((event) => event.type)).toEqual(["codex.capacity.waiting"]);
    expect(restated.events[0]!.payload).toMatchObject({
      earliestResetAt: laterReset.toISOString(),
    });
    // Keyed by the waiting event it came with, like every restatement.
    const restatedNotice = await outbox(
      grant,
      childWaitingCapacityDedupeKey({
        childSessionId: codexChild.session.id,
        waiterId: codex.waiter.waiterId,
        restatedReasonSequence: restated.events[0]!.sequence,
      }),
    );
    expect(restatedNotice).toMatchObject({
      kind: "child_waiting_capacity",
      targetSessionId: parent.session.id,
      payload: { resetsAt: laterReset.toISOString() },
    });
    expect(restatedNotice!.summary).toContain(
      `until about ${laterReset.toISOString().slice(0, 16).replace("T", " ")} UTC`,
    );
    // Unchanged or sooner: nothing more is said.
    expect((await reconcileCodex(laterReset)).events).toEqual([]);
    expect((await reconcileCodex(resetsAt)).events).toEqual([]);
    // A health-retry time that moves later while the told time still lies
    // ahead does not wake the parent at every check.
    const laterRetry = new Date(laterReset.getTime() + 60 * 60_000);
    expect((await reconcileCodex(null, laterRetry)).events).toEqual([]);
    expect(await parentCapacityNotices(grant, codexChild.session.id)).toHaveLength(2);
    expect(
      (await listSessionEvents(client.db, grant.workspaceId, codexChild.session.id)).some(
        (event) => event.type === "session.notification.posted",
      ),
    ).toBe(false);
  });

  /** Every capacity notice a worker's parent was sent, oldest first. */
  async function parentCapacityNotices(grant: Grant, childSessionId: string) {
    const rows = await shared.admin`
      select dedupe_key from session_system_update_outbox
      where source_session_id = ${childSessionId} and kind = 'child_waiting_capacity'
      order by created_at, dedupe_key`;
    return await Promise.all(
      rows.map(async (row) => (await outbox(grant, row.dedupe_key as string))!),
    );
  }

  async function waitingEvents(grant: Grant, childSessionId: string) {
    return (await listSessionEvents(client.db, grant.workspaceId, childSessionId)).filter(
      (event) => event.type === "codex.capacity.waiting",
    );
  }

  const minute = 60_000;
  const utc = (at: Date) => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;

  test("a worker's parent hears a capacity wait again only when what it can act on changes, never for a moving recheck time", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "codex work" });
    const t0 = new Date();
    const at = (minutes: number) => new Date(t0.getTime() + minutes * minute);
    const armed = await armSubscriptionCoreCapacityWait(client.db, "codex", {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.session.id,
      turnId: child.turn.id,
      attemptId: child.attemptId,
      waitReason: "model_not_allowed",
      earliestResetAt: null,
      // A model list's expiry: when the wait is looked at again, no reset.
      healthRetryAt: at(5),
      now: t0,
      failurePayload: { error: "this model is not allowed here" },
    });
    if (armed.action !== "waiting") throw new Error(`wait not armed: ${armed.action}`);
    const [armNotice] = await parentCapacityNotices(grant, child.session.id);
    // The parent learns the wait is about the model, and how to end it.
    expect(armNotice!.summary).toBe(
      `Worker ${child.session.id} is blocked. This model is not allowed for the Codex subscriptions available here. This turn continues if that changes. To continue on a different model, use session_set_model; its waiting turn then continues on that model.`,
    );
    expect(armNotice!.payload).toMatchObject({ resetsAt: null });

    let checks = 0;
    const check = async (
      waitReason: string,
      earliestResetAt: Date | null,
      healthRetryAt: Date | null,
      minutes: number,
    ) => {
      checks += 1;
      const noticesBefore = (await parentCapacityNotices(grant, child.session.id)).length;
      const result = await reconcileSubscriptionCoreCapacityWait(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: child.session.id,
        waiterId: armed.waiter.waiterId,
        generation: armed.waiter.generation,
        evaluatedWakeRevision: armed.waiter.wakeRevision,
        evaluation: { kind: "wait", waitReason, earliestResetAt, healthRetryAt },
        now: at(minutes),
      });
      expect(result.action).toBe("waiting");
      const notices = await parentCapacityNotices(grant, child.session.id);
      return {
        events: result.events.map((event) => event.type),
        notices: notices.slice(noticesBefore),
      };
    };
    const quiet = { events: [], notices: [] };

    // Recheck times that move at every check tell no one anything.
    for (const minutes of [10, 25, 40, 55]) {
      expect(await check("model_not_allowed", null, at(minutes + 5), minutes)).toEqual(quiet);
    }

    // A changed reason, now with a real reset: told once, with that reset.
    const reset = at(180);
    const reasonChanged = await check("no_eligible_capacity", reset, at(80), 60);
    expect(reasonChanged.events).toEqual(["codex.capacity.waiting"]);
    expect(reasonChanged.notices).toHaveLength(1);
    expect(reasonChanged.notices[0]!.dedupeKey).toContain(":reason:");
    expect(reasonChanged.notices[0]!.summary).toContain(`until about ${utc(reset)}`);
    // A quarantine retry that moves while the reset stands: quiet.
    for (const minutes of [75, 90, 105]) {
      expect(await check("no_eligible_capacity", reset, at(minutes + 20), minutes)).toEqual(quiet);
    }

    // A reset that binds later is told; an earlier one, or none found while
    // the told reset still lies ahead, is not.
    const laterReset = at(240);
    const later = await check("no_eligible_capacity", laterReset, at(140), 120);
    expect(later.events).toEqual(["codex.capacity.waiting"]);
    expect(later.notices.map((notice) => notice.summary)).toEqual([
      expect.stringContaining(`until about ${utc(laterReset)}`),
    ]);
    expect(await check("no_eligible_capacity", reset, at(155), 135)).toEqual(quiet);
    expect(await check("no_eligible_capacity", null, at(170), 150)).toEqual(quiet);

    // The told reset passes without capacity: told once that no reset is
    // known, even though the next recheck is due within minutes.
    const passed = await check("no_eligible_capacity", null, at(250), 245);
    expect(passed.events).toEqual(["codex.capacity.waiting"]);
    expect(passed.notices.map((notice) => notice.summary)).toEqual([
      expect.stringContaining("and no reset time is known"),
    ]);
    for (const minutes of [260, 275, 290]) {
      expect(await check("no_eligible_capacity", null, at(minutes + 5), minutes)).toEqual(quiet);
    }

    // A wait that now needs the person (the sign-in was lost): told once.
    const relogin = await check("codex_relogin_required", null, at(320), 300);
    expect(relogin.events).toEqual(["codex.capacity.waiting"]);
    expect(relogin.notices).toHaveLength(1);
    expect(relogin.notices[0]!.summary).toContain(`Worker ${child.session.id} is blocked.`);
    expect(await check("codex_relogin_required", null, at(335), 315)).toEqual(quiet);
    // A wait only a person can end tells agents no reset, as it tells the
    // person none: a reset found for it neither wakes the parent nor, once
    // it passes, says that no reset time is known.
    expect(await check("codex_relogin_required", at(400), at(360), 330)).toEqual(quiet);
    expect(await check("codex_relogin_required", null, at(420), 405)).toEqual(quiet);

    // A reason change that reads the same to the parent (both are a busy
    // pool to it) adds a waiting event to the timeline but wakes no one.
    const busy = await check("no_eligible_capacity", null, at(440), 420);
    expect(busy.events).toEqual(["codex.capacity.waiting"]);
    expect(busy.notices).toHaveLength(1);
    for (const [reason, minutes] of [
      ["compaction_provider_locked", 435],
      ["no_eligible_capacity", 450],
      ["compaction_provider_locked", 465],
    ] as const) {
      const sameText = await check(reason, null, at(minutes + 20), minutes);
      expect(sameText.events).toEqual(["codex.capacity.waiting"]);
      expect(sameText.notices).toEqual([]);
    }

    // Nothing reached the person: the parent handles its worker's wait.
    expect(checks).toBe(23);
    expect(await parentCapacityNotices(grant, child.session.id)).toHaveLength(6);
    expect(
      (await listSessionEvents(client.db, grant.workspaceId, child.session.id)).some(
        (event) => event.type === "session.notification.posted",
      ),
    ).toBe(false);
  });

  test("a reset that becomes unknown again later in the same wait tells the parent again", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "codex work" });
    const t0 = new Date();
    const at = (minutes: number) => new Date(t0.getTime() + minutes * minute);
    const firstReset = at(60);
    const armed = await armSubscriptionCoreCapacityWait(client.db, "codex", {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.session.id,
      turnId: child.turn.id,
      attemptId: child.attemptId,
      waitReason: "no_eligible_capacity",
      earliestResetAt: firstReset,
      now: t0,
      failurePayload: { error: "no Codex subscription can serve this turn" },
    });
    if (armed.action !== "waiting") throw new Error(`wait not armed: ${armed.action}`);
    const check = async (earliestResetAt: Date | null, minutes: number) => {
      const result = await reconcileSubscriptionCoreCapacityWait(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: child.session.id,
        waiterId: armed.waiter.waiterId,
        generation: armed.waiter.generation,
        evaluatedWakeRevision: armed.waiter.wakeRevision,
        evaluation: {
          kind: "wait",
          waitReason: "no_eligible_capacity",
          earliestResetAt,
          healthRetryAt: null,
        },
        now: at(minutes),
      });
      expect(result.action).toBe("waiting");
      return result.events.map((event) => event.type);
    };
    const unknownReset = "and no reset time is known";
    // The first reset passes without capacity: no reset time is known.
    expect(await check(null, 65)).toEqual(["codex.capacity.waiting"]);
    // A second reset becomes known, then passes too.
    const secondReset = at(180);
    expect(await check(secondReset, 90)).toEqual(["codex.capacity.waiting"]);
    expect(await check(null, 185)).toEqual(["codex.capacity.waiting"]);
    expect(await check(null, 200)).toEqual([]);
    // Each restatement is its own notice: the second "no reset time is
    // known" is not dropped as a duplicate of the first, so the parent no
    // longer believes the worker resumes around the second reset.
    const summaries = (await parentCapacityNotices(grant, child.session.id)).map(
      (notice) => notice.summary,
    );
    expect(summaries).toEqual([
      expect.stringContaining(`until about ${utc(firstReset)}`),
      expect.stringContaining(unknownReset),
      expect.stringContaining(`until about ${utc(secondReset)}`),
      expect.stringContaining(unknownReset),
    ]);
    const waiting = await waitingEvents(grant, child.session.id);
    expect(waiting).toHaveLength(4);
    const notices = await parentCapacityNotices(grant, child.session.id);
    // Every restatement is keyed by the waiting event it appended.
    for (const index of [1, 2, 3]) {
      expect(notices[index]!.dedupeKey).toEndWith(`:reason:${waiting[index]!.sequence}`);
    }
  });

  test("a wait that starts short, then has no known reset, then a reset that passes, tells the parent each time", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "codex work" });
    const t0 = new Date();
    const at = (minutes: number) => new Date(t0.getTime() + minutes * minute);
    // Capacity is expected back within minutes: the parent is not told yet.
    const armed = await armSubscriptionCoreCapacityWait(client.db, "codex", {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.session.id,
      turnId: child.turn.id,
      attemptId: child.attemptId,
      waitReason: "no_eligible_capacity",
      earliestResetAt: at(5),
      now: t0,
      failurePayload: { error: "no Codex subscription can serve this turn" },
    });
    if (armed.action !== "waiting") throw new Error(`wait not armed: ${armed.action}`);
    expect(await parentCapacityNotices(grant, child.session.id)).toEqual([]);
    const check = async (earliestResetAt: Date | null, minutes: number) => {
      const result = await reconcileSubscriptionCoreCapacityWait(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: child.session.id,
        waiterId: armed.waiter.waiterId,
        generation: armed.waiter.generation,
        evaluatedWakeRevision: armed.waiter.wakeRevision,
        evaluation: {
          kind: "wait",
          waitReason: "no_eligible_capacity",
          earliestResetAt,
          healthRetryAt: null,
        },
        now: at(minutes),
      });
      expect(result.action).toBe("waiting");
      return result.events.map((event) => event.type);
    };
    // It became long with no reset known, then a reset became known and passed.
    const reset = at(120);
    expect(await check(null, 6)).toEqual(["codex.capacity.waiting"]);
    expect(await check(reset, 30)).toEqual(["codex.capacity.waiting"]);
    expect(await check(null, 125)).toEqual(["codex.capacity.waiting"]);
    expect(await check(null, 140)).toEqual([]);
    expect(
      (await parentCapacityNotices(grant, child.session.id)).map((notice) => notice.summary),
    ).toEqual([
      expect.stringContaining("and no reset time is known"),
      expect.stringContaining(`until about ${utc(reset)}`),
      expect.stringContaining("and no reset time is known"),
    ]);
  });

  test("over six hours of rechecks, a waiting worker wakes its parent only when its wait changes", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const simulate = async (input: {
      waitReason: string;
      /** A real reset, relative to the start, in minutes. */
      resetAfterMinutes: number | null;
      /** How far ahead each check's recheck time lies, in minutes. */
      recheckMinutes: number;
    }) => {
      const child = await startSession(grant, { parent, message: "codex work" });
      const t0 = new Date();
      const end = t0.getTime() + 6 * 60 * minute;
      const reset =
        input.resetAfterMinutes === null
          ? null
          : new Date(t0.getTime() + input.resetAfterMinutes * minute);
      const realReset = (now: Date) => (reset && reset.getTime() > now.getTime() ? reset : null);
      const recheck = (now: Date) => new Date(now.getTime() + input.recheckMinutes * minute);
      const armed = await armSubscriptionCoreCapacityWait(client.db, "codex", {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: child.session.id,
        turnId: child.turn.id,
        attemptId: child.attemptId,
        waitReason: input.waitReason,
        earliestResetAt: realReset(t0),
        healthRetryAt: recheck(t0),
        now: t0,
        failurePayload: { error: "no Codex subscription can serve this turn" },
      });
      if (armed.action !== "waiting") throw new Error(`wait not armed: ${armed.action}`);
      let waiter = armed.waiter;
      let checks = 0;
      // The waiter's own schedule decides when it is looked at again.
      for (let now = waiter.nextCheckAt; now.getTime() < end; now = waiter.nextCheckAt) {
        const result = await reconcileSubscriptionCoreCapacityWait(client.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: child.session.id,
          waiterId: waiter.waiterId,
          generation: waiter.generation,
          evaluatedWakeRevision: waiter.wakeRevision,
          evaluation: {
            kind: "wait",
            waitReason: input.waitReason,
            earliestResetAt: realReset(now),
            healthRetryAt: recheck(now),
          },
          now,
        });
        if (result.action !== "waiting") throw new Error(`wait ended: ${result.action}`);
        if (result.waiter.nextCheckAt.getTime() <= now.getTime()) {
          throw new Error("the waiter's next check did not move forward");
        }
        waiter = result.waiter;
        checks += 1;
      }
      return {
        checks,
        parentNotices: (await parentCapacityNotices(grant, child.session.id)).length,
        waitingEvents: (await waitingEvents(grant, child.session.id)).length,
      };
    };

    // A model this workspace does not allow: only a person's change ends it.
    const modelNotAllowed = await simulate({
      waitReason: "model_not_allowed",
      resetAfterMinutes: null,
      recheckMinutes: 5,
    });
    expect(modelNotAllowed.checks).toBeGreaterThan(20);
    expect(modelNotAllowed).toMatchObject({ parentNotices: 1, waitingEvents: 1 });

    // A usage window that resets after two hours, with a quarantined account
    // retried every 20 minutes: told when armed, and once when the reset
    // passes without capacity.
    const resetPasses = await simulate({
      waitReason: "no_eligible_capacity",
      resetAfterMinutes: 120,
      recheckMinutes: 20,
    });
    expect(resetPasses.checks).toBeGreaterThan(20);
    expect(resetPasses).toMatchObject({ parentNotices: 2, waitingEvents: 2 });
  });

  test("a worker waiting on its pinned account tells the parent to return it to automatic account choice", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "claude work" });
    const resetsAt = new Date(Date.now() + 4 * 86_400_000);
    const armed = await armSubscriptionCoreCapacityWait(client.db, "claude", {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.session.id,
      turnId: child.turn.id,
      attemptId: child.attemptId,
      waitReason: "pinned_account_unavailable",
      waitAccount: { label: "“Team Max”", personal: false },
      earliestResetAt: resetsAt,
      failurePayload: {},
    });
    if (armed.action !== "waiting") throw new Error("expected a parked child");
    const notice = await outbox(
      grant,
      childWaitingCapacityDedupeKey({
        childSessionId: child.session.id,
        waiterId: armed.waiter.waiterId,
      }),
    );
    const reset = `${resetsAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
    expect(notice?.summary).toBe(
      `Worker ${child.session.id} is blocked. This chat is pinned to the Claude account “Team Max”, which has no capacity right now. It continues by itself when that account has room again, or sooner on another account once the chat is switched back to automatic account choice. That account is expected to have room again around ${reset}. To switch the worker back to automatic account choice, call the setSessionModelAccount action for it with connectionId null and provider claude; its waiting turn then continues on another account.`,
    );
    expect(notice?.summary).not.toContain("session_set_model");
  });

  test("a changed Codex blocker appends a new parent notice without rewriting the first", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "codex work" });
    const armed = await armSubscriptionCoreCapacityWait(client.db, "codex", {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.session.id,
      turnId: child.turn.id,
      attemptId: child.attemptId,
      waitReason: "codex_plan_no_capacity",
      earliestResetAt: null,
      failurePayload: {},
    });
    if (armed.action !== "waiting") throw new Error("expected a parked child");
    const base = { childSessionId: child.session.id, waiterId: armed.waiter.waiterId };
    const originalKey = childWaitingCapacityDedupeKey(base);
    const original = await outbox(grant, originalKey);
    expect(original?.summary).toContain("don’t provide Codex capacity for this model");
    expect(original?.summary).not.toContain("resumes by itself");

    const reevaluate = () =>
      reconcileSubscriptionCoreCapacityWait(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: child.session.id,
        waiterId: armed.waiter.waiterId,
        generation: armed.waiter.generation,
        evaluatedWakeRevision: armed.waiter.wakeRevision,
        evaluation: {
          kind: "wait",
          waitReason: "codex_relogin_required",
          waitAccount: { label: "“Primary”", personal: false },
          earliestResetAt: null,
          healthRetryAt: null,
        },
      });
    const changed = await reevaluate();
    expect(changed.events).toHaveLength(1);
    const nextKey = childWaitingCapacityDedupeKey({
      ...base,
      restatedReasonSequence: changed.events[0]!.sequence,
    });
    const next = await outbox(grant, nextKey);
    expect(next?.summary).toContain(
      "account “Primary” needs a new sign-in. An admin must reconnect it.",
    );
    expect(next?.summary).not.toContain("resumes by itself");
    expect((await outbox(grant, originalKey))?.summary).toBe(original?.summary);
    expect((await reevaluate()).events).toEqual([]);
  });

  test("a child_requires_action auto-resumes a cap-paused parent goal and wakes it", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleIdle(grant, parent);
    expect((await materialize(grant, parent.session.id, 1)).action).toBe("continue");
    const goalAttemptId = crypto.randomUUID();
    const goalClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: parent.session.id,
      workflowId: `session-${parent.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: goalAttemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    if (goalClaim.action !== "claimed") throw new Error("goal turn was not claimed");
    await settleIdle(grant, {
      session: parent.session,
      turn: goalClaim.turn,
      attemptId: goalAttemptId,
    });
    const paused = await materialize(grant, parent.session.id, 1);
    expect(paused.action).toBe("paused");
    expect(await getSessionGoal(client.db, grant.workspaceId, parent.session.id)).toMatchObject({
      status: "paused",
      pausedReason: "max_auto_continuations",
    });

    await freezeChild(grant, child);
    const delivered = await deliver(
      (await outbox(
        grant,
        childRequiresActionDedupeKey({
          childSessionId: child.session.id,
          turnId: child.turn.id,
          turnGeneration: child.turn.executionGeneration,
        }),
      ))!,
    );
    if (delivered.reason !== "added") throw new Error("notice not added");
    expect(delivered.events.map((event) => event.type)).toEqual([
      "system.update.pending",
      "goal.resumed",
    ]);
    expect(delivered.events[1]!.payload).toMatchObject({
      actor: "system",
      reason: "external_input",
      cause: { kind: "child_requires_action", updateId: delivered.update.id },
    });
    expect(delivered.workflowWakeRevision).not.toBeNull();
    expect(await getSessionGoal(client.db, grant.workspaceId, parent.session.id)).toMatchObject({
      status: "active",
    });
  });

  test("a delivered child_terminal_result supersedes progress but not a blocked-on-input notice", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work", goal: true });
    const progress = await recordSessionGoalProgressWithEvent(
      client.db,
      grant.workspaceId,
      child.session.id,
      {
        progressNote: "almost there",
        command: {
          accountId: grant.accountId,
          actor: {
            type: "agent_attempt",
            attemptId: child.attemptId,
            sessionId: child.session.id,
            turnId: child.turn.id,
            executionGeneration: child.turn.executionGeneration,
          },
          operationKey: crypto.randomUUID(),
        },
      },
    );
    const progressDelivered = await deliver(
      (await outbox(
        grant,
        childProgressDedupeKey({
          childSessionId: child.session.id,
          receiptId: progress.operationId,
        }),
      ))!,
    );
    if (progressDelivered.reason !== "added") throw new Error("progress not added");
    await freezeChild(grant, child);
    const blocked = await deliver(
      (await outbox(
        grant,
        childRequiresActionDedupeKey({
          childSessionId: child.session.id,
          turnId: child.turn.id,
          turnGeneration: child.turn.executionGeneration,
        }),
      ))!,
    );
    if (blocked.reason !== "added") throw new Error("notice not added");
    // Terminal delivery is unordered against notice creation (a stale idle
    // result may arrive late through the reaper), so it supersedes only the
    // progress/capacity notices; the blocked-on-input notice is superseded by
    // the exact (child, turn, generation) resolution every terminal path emits.
    const terminal = await addSessionSystemUpdateWithSourceMutation(
      client.db,
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: parent.session.id,
        kind: "child_terminal_result",
        classification: "failure",
        sourceId: child.session.id,
        dedupeKey: `child-completion:${child.session.id}:turn:${child.turn.id}`,
        summary: "Child session failed",
        payload: {
          type: "child_terminal_result",
          childSessionId: child.session.id,
          status: "failed",
        },
      },
      async () => undefined,
    );
    if (terminal.reason !== "added") throw new Error("terminal result not added");
    expect(terminal.events.map((event) => event.type)).toEqual([
      "system.update.pending",
      "system.update.cancelled",
    ]);
    expect(terminal.events[1]!.payload).toMatchObject({
      updateIds: [progressDelivered.update.id],
      reason: "superseded_by_terminal",
    });
    expect(
      (
        await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId, parent.session.id)
      ).map((update) => update.id),
    ).toEqual([blocked.update.id, terminal.update.id]);
  });

  test("system resolutions keep their responder kind and pre-claim failure resolves leftovers", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const approvalChild = await startSession(grant, { parent, message: "approval" });
    await freezeChild(grant, approvalChild, { approvals: [{ id: "tool-call-x" }] });
    const decided = await acceptSessionApprovalDecision(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: approvalChild.session.id,
      subjectId: "system:expired",
      respondedByKind: "system",
      payload: { approvalId: "tool-call-x", decision: "reject" },
    });
    expect(decided.action).toBe("accepted");
    expect(
      await outbox(
        grant,
        childRequiresActionResolvedDedupeKey({
          childSessionId: approvalChild.session.id,
          turnId: approvalChild.turn.id,
          turnGeneration: approvalChild.turn.executionGeneration,
          requestId: null,
          approvalId: "tool-call-x",
        }),
      ),
    ).toMatchObject({ payload: { outcome: "rejected", respondedByKind: "system" } });

    const child = await startSession(grant, { parent, message: "two requests" });
    const parallelRequestId = crypto.randomUUID();
    const { requestId } = await freezeChild(grant, child, { parallelRequestId });
    const answered = await acceptSessionHumanInputResponse(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.session.id,
      requestId,
      response: {
        outcome: "answered",
        answers: [{ questionId: "environment", values: ["staging"] }],
      },
      respondedBy: grant.subjectId,
      respondedByKind: "api",
    });
    if (answered.action !== "accepted") throw new Error("answer was not accepted");
    expect(
      await outbox(
        grant,
        childRequiresActionResolvedDedupeKey({
          childSessionId: child.session.id,
          turnId: child.turn.id,
          turnGeneration: child.turn.executionGeneration,
          requestId,
          approvalId: null,
        }),
      ),
    ).toMatchObject({ payload: { outcome: "answered", respondedByKind: "api" } });
    // The approval-trigger admission fails permanently before any attempt
    // claims it: the leftover parallel request is cancelled and resolved.
    const failed = await failSessionWorkBeforeAttemptClaim(client.db, grant.workspaceId, {
      accountId: grant.accountId,
      sessionId: child.session.id,
      workflowId: `session-${child.session.id}`,
      trigger: { kind: "approval", triggerEventId: answered.event.id },
      error: "permanent admission failure",
    });
    expect(failed.action).toBe("failed");
    expect(failed.events).toContainEqual(
      expect.objectContaining({
        type: "user.humanInputResponse",
        payload: {
          requestId: parallelRequestId,
          response: { outcome: "cancelled" },
        },
      }),
    );
    expect(
      await outbox(
        grant,
        childRequiresActionResolvedDedupeKey({
          childSessionId: child.session.id,
          turnId: child.turn.id,
          turnGeneration: child.turn.executionGeneration,
          requestId: parallelRequestId,
          approvalId: null,
        }),
      ),
    ).toMatchObject({
      payload: { requestId: parallelRequestId, outcome: "cancelled", respondedByKind: "system" },
    });
    const replayed = await acceptSessionHumanInputResponse(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.session.id,
      requestId: parallelRequestId,
      response: { outcome: "skipped" },
      respondedBy: grant.subjectId,
    });
    expect(replayed).toMatchObject({
      action: "completed",
      request: { status: "cancelled", response: { outcome: "cancelled" } },
      events: [],
      workflowWakeRevision: null,
    });
  });

  test("an unparseable pending row is failed visibly at claim and a poison outbox row is dead-lettered", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work", goal: true });
    await settleIdle(grant, parent);
    const bogusId = crypto.randomUUID();
    await shared.admin`
      insert into session_system_updates
        (id, account_id, workspace_id, session_id, kind, classification, source_id, dedupe_key, summary, payload)
      values
        (${bogusId}, ${grant.accountId}, ${grant.workspaceId}, ${parent.session.id}, 'child_progress',
         'info', ${child.session.id}, ${`bogus:${bogusId}`}, 'payload from a newer image', '{"type":"child_progress"}'::jsonb)`;
    const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: parent.session.id,
      workflowId: `session-${parent.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    expect(claimed.action).not.toBe("claimed");
    const [row] = await shared.admin<Array<{ state: string }>>`
      select state from session_system_updates where id = ${bogusId}`;
    expect(row?.state).toBe("failed");
    const events = await listSessionEvents(client.db, grant.workspaceId, parent.session.id);
    expect(
      events.some(
        (event) =>
          event.type === "system.update.cancelled" &&
          (event.payload as { reason?: string }).reason === "unrecognized_kind" &&
          ((event.payload as { updateIds?: string[] }).updateIds ?? []).includes(bogusId),
      ),
    ).toBe(true);

    const poisonId = crypto.randomUUID();
    await shared.admin`
      insert into session_system_update_outbox
        (id, account_id, workspace_id, source_session_id, target_session_id, dedupe_key, kind, classification, source_id, summary, payload)
      values
        (${poisonId}, ${grant.accountId}, ${grant.workspaceId}, ${child.session.id}, ${parent.session.id},
         ${`poison:${poisonId}`}, 'child_progress', 'info', ${child.session.id}, 'poison', '{"type":"child_progress"}'::jsonb)`;
    const progress = await recordSessionGoalProgressWithEvent(
      client.db,
      grant.workspaceId,
      child.session.id,
      {
        progressNote: "valid neighbour",
        command: {
          accountId: grant.accountId,
          actor: {
            type: "agent_attempt",
            attemptId: child.attemptId,
            sessionId: child.session.id,
            turnId: child.turn.id,
            executionGeneration: child.turn.executionGeneration,
          },
          operationKey: crypto.randomUUID(),
        },
      },
    );
    const validKey = childProgressDedupeKey({
      childSessionId: child.session.id,
      receiptId: progress.operationId,
    });
    const claimedOutbox = await claimPendingSessionSystemUpdateOutbox(client.db, 1_000);
    expect(claimedOutbox.some((delivery) => delivery.dedupeKey === validKey)).toBe(true);
    expect(claimedOutbox.some((delivery) => delivery.id === poisonId)).toBe(false);
    const [poison] = await shared.admin<Array<{ status: string; last_error: string | null }>>`
      select status, last_error from session_system_update_outbox where id = ${poisonId}`;
    expect(poison).toMatchObject({ status: "failed" });
    expect(poison?.last_error).toContain("unrecognized outbox row");
  });

  test("the rollout flag also gates progress, capacity, cancel, and terminal producers", async () => {
    configureChildLifecycleNotices({ enabled: false });
    try {
      const grant = await workspace();
      const parent = await startSession(grant, { goal: true, message: "orchestrate" });
      const child = await startSession(grant, { parent, message: "work", goal: true });
      const progress = await recordSessionGoalProgressWithEvent(
        client.db,
        grant.workspaceId,
        child.session.id,
        {
          progressNote: "quiet",
          command: {
            accountId: grant.accountId,
            actor: {
              type: "agent_attempt",
              attemptId: child.attemptId,
              sessionId: child.session.id,
              turnId: child.turn.id,
              executionGeneration: child.turn.executionGeneration,
            },
            operationKey: crypto.randomUUID(),
          },
        },
      );
      expect(
        await outbox(
          grant,
          childProgressDedupeKey({
            childSessionId: child.session.id,
            receiptId: progress.operationId,
          }),
        ),
      ).toBeNull();
      const codex = await armSubscriptionCoreCapacityWait(client.db, "codex", {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: child.session.id,
        turnId: child.turn.id,
        attemptId: child.attemptId,
        waitReason: "capacity",
        earliestResetAt: null,
        failurePayload: { error: "unavailable" },
      });
      if (codex.action !== "waiting") throw new Error("codex wait not armed");
      expect(
        await outbox(
          grant,
          childWaitingCapacityDedupeKey({
            childSessionId: child.session.id,
            waiterId: codex.waiter.waiterId,
          }),
        ),
      ).toBeNull();
      const cancelled = await startSession(grant, { parent, message: "cancel me" });
      const { requestId } = await freezeChild(grant, cancelled);
      await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
        db.transaction((tx) =>
          mutateSessionControlInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            sessionId: cancelled.session.id,
            actor: { type: "human", subjectId: grant.subjectId },
            operationKey: crypto.randomUUID(),
            action: "cancel",
          }),
        ),
      );
      expect(
        await outbox(
          grant,
          childRequiresActionResolvedDedupeKey({
            childSessionId: cancelled.session.id,
            turnId: cancelled.turn.id,
            turnGeneration: cancelled.turn.executionGeneration,
            requestId,
            approvalId: null,
          }),
        ),
      ).toBeNull();
      // Terminal results are not gated: the pre-existing child_terminal_result
      // still reaches the parent.
      expect(
        await outbox(grant, `child-completion:${cancelled.session.id}:cancelled`),
      ).toMatchObject({ kind: "child_terminal_result" });
      const failing = await startSession(grant, { parent, message: "fail me" });
      const settled = await applySessionTurnSettlement(client.db, grant.workspaceId, {
        sessionId: failing.session.id,
        turnId: failing.turn.id,
        triggerEventId: failing.turn.triggerEventId,
        attemptId: failing.attemptId,
        turnStatus: "failed",
        sessionStatus: "failed",
        activeTurnId: null,
        events: [
          { type: "turn.failed", payload: { error: "boom" } },
          { type: "session.status.changed", payload: { status: "failed" } },
        ],
      });
      expect(settled.action).toBe("settled");
      expect(
        await outbox(grant, `child-completion:${failing.session.id}:turn:${failing.turn.id}`),
      ).toMatchObject({ kind: "child_terminal_result", payload: { status: "failed" } });
    } finally {
      configureChildLifecycleNotices({ enabled: true });
    }
  });

  test.each([
    [
      "Claude refused",
      { code: PROVIDER_SAFETY_REFUSAL_CODE, error: CLAUDE_REFUSAL_MESSAGE, retryable: false },
      "Claude refused this worker's request. Its finished work is still in its chat. Another try there is often refused too: narrow the task, or give what remains to a new worker.",
    ],
    [
      "another provider refused",
      { code: PROVIDER_SAFETY_REFUSAL_CODE, error: "The model provider blocked this request." },
      "Child session failed; inspect the durable child timeline.",
    ],
    [
      "something else failed",
      { error: "boom" },
      "Child session failed; inspect the durable child timeline.",
    ],
  ])("the notice of a failed worker when %s", async (_, failure, summary) => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "lead" });
    const child = await startSession(grant, { parent, message: "work" });
    await applySessionTurnSettlement(client.db, grant.workspaceId, {
      sessionId: child.session.id,
      turnId: child.turn.id,
      triggerEventId: child.turn.triggerEventId,
      attemptId: child.attemptId,
      turnStatus: "failed",
      sessionStatus: "failed",
      activeTurnId: null,
      events: [
        { type: "turn.failed", payload: failure },
        { type: "session.status.changed", payload: { status: "failed" } },
      ],
    });
    const notice = await outbox(
      grant,
      `child-completion:${child.session.id}:turn:${child.turn.id}`,
    );
    expect(notice).toMatchObject({ classification: "failure", summary });
    expect(notice!.payload).toMatchObject({
      type: "child_terminal_result",
      childSessionId: child.session.id,
      status: "failed",
      turnId: child.turn.id,
      childEventEvidence: [{ type: "turn.failed", payload: failure }],
    });
  });

  test("the rollout flag gates every producer", async () => {
    configureChildLifecycleNotices({ enabled: false });
    try {
      const grant = await workspace();
      const parent = await startSession(grant, { goal: true, message: "orchestrate" });
      const child = await startSession(grant, {
        parent,
        message: "work",
      });
      const { requestId } = await freezeChild(grant, child);
      expect(
        await outbox(
          grant,
          childRequiresActionDedupeKey({
            childSessionId: child.session.id,
            turnId: child.turn.id,
            turnGeneration: child.turn.executionGeneration,
          }),
        ),
      ).toBeNull();
      const answered = await acceptSessionHumanInputResponse(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: child.session.id,
        requestId,
        response: {
          outcome: "answered",
          answers: [{ questionId: "environment", values: ["staging"] }],
        },
        respondedBy: grant.subjectId,
      });
      expect(answered.action).toBe("accepted");
      expect(
        await outbox(
          grant,
          childRequiresActionResolvedDedupeKey({
            childSessionId: child.session.id,
            turnId: child.turn.id,
            turnGeneration: child.turn.executionGeneration,
            requestId,
            approvalId: null,
          }),
        ),
      ).toBeNull();
      const paused = await pause(grant, child.session.id, {
        type: "human",
        subjectId: grant.subjectId,
      });
      expect(
        await outbox(
          grant,
          childPausedDedupeKey({ childSessionId: child.session.id, receiptId: paused.receipt.id }),
        ),
      ).toBeNull();
    } finally {
      configureChildLifecycleNotices({ enabled: true });
    }
  });
});

describe("a worker that can't start", () => {
  type Reason = Parameters<typeof blockSessionWorkBeforeAttemptClaim>[2]["reason"];
  /** What the workflow does when a claim is refused for good. */
  async function refuse(
    grant: Grant,
    sessionId: string,
    reason: Reason = "initiator_membership_required",
    turnIds?: string[],
    action: "blocked" | "stale" = "blocked",
  ) {
    const peek = await peekSessionWork(client.db, grant.workspaceId, sessionId, true);
    if (!("admissionFence" in peek) || !peek.admissionFence) throw new Error("nothing to claim");
    const blocked = await blockSessionWorkBeforeAttemptClaim(client.db, grant.workspaceId, {
      accountId: grant.accountId,
      sessionId,
      workflowId: `session-${sessionId}`,
      attemptId: crypto.randomUUID(),
      fence: peek.admissionFence,
      reason,
      sqlState: "42501",
      ...(turnIds ? { turnIds } : {}),
    });
    expect(blocked.action).toBe(action);
    return blocked.parentNoticeKey ?? null;
  }
  const queueMessage = (
    grant: Grant,
    sessionId: string,
    prompt: string,
    options: { placement?: "head"; metadata?: Record<string, unknown> } = {},
  ) =>
    enqueueSessionTurnForTest(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId,
      triggerEventId: crypto.randomUUID(),
      temporalWorkflowId: `session-${sessionId}`,
      source: "user",
      prompt,
      resources: [],
      tools: [],
      model: "scripted-model",
      reasoningEffort: "medium",
      sandboxBackend: "none",
      metadata: {},
      initiator: { kind: "subject", subjectId: grant.subjectId },
      ...options,
    });
  const refusedMessage = async (grant: Grant, key: string | null) =>
    ((await outbox(grant, key!))!.payload as { childTurnId: string }).childTurnId;
  const queuedIds = async (sessionId: string) =>
    (
      await shared.admin<{ id: string }[]>`
        select id from session_turns where session_id = ${sessionId} and status = 'queued'
        order by position`
    ).map((row) => row.id);
  const accessBack = (grant: Grant) =>
    releaseSessionAdmissionBlocksAfterAccessChange(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      change: "membership",
    });
  async function claim(grant: Grant, session: Started["session"]): Promise<Started> {
    const peek = await peekSessionWork(client.db, grant.workspaceId, session.id);
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger:
        peek.kind === "approval-pending"
          ? { kind: "approval", triggerEventId: peek.triggerEventId }
          : { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("turn was not claimed");
    return { session, turn: claimed.turn, attemptId };
  }
  const notices = async (sessionId: string) => [
    ...(await shared.admin<{ dedupe_key: string; summary: string }[]>`
      select dedupe_key, summary from session_system_update_outbox
      where source_session_id = ${sessionId} order by created_at`),
  ];

  test.each([
    [
      "initiator_membership_required",
      "the person its message was sent for no longer has access to this workspace. A workspace admin can restore their access, and the worker then starts by itself.",
    ],
    [
      "personal_resource_grant_required",
      "it needs a person's approval to use a personal machine or another personal resource. They can give it in the worker's chat, and the worker then starts by itself.",
    ],
    [
      "database_claim_rejected",
      "the server refused its message. The worker's chat says more, and a person can try again there.",
    ],
  ] as const)("%s: its waiting parent is told once, and wakes", async (reason, why) => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "lead" });
    const child = await queueSession(grant, { parent, message: "work" });
    await waitForSessionInputWithEvent(client.db, grant.workspaceId, parent.session.id, {
      reason: "waiting for the worker",
      timeoutSeconds: 600,
      command: {
        accountId: grant.accountId,
        operationKey: crypto.randomUUID(),
        actor: {
          type: "agent_attempt",
          sessionId: parent.session.id,
          turnId: parent.turn.id,
          attemptId: parent.attemptId,
          executionGeneration: parent.turn.executionGeneration,
        },
      },
    });
    await settleIdle(grant, parent);
    expect((await peekSessionWork(client.db, grant.workspaceId, parent.session.id)).kind).not.toBe(
      "runnable",
    );

    const key = await refuse(grant, child.id, reason);
    const [notice, ...more] = await notices(child.id);
    expect(more).toEqual([]);
    expect(notice!.dedupe_key).toBe(key!);
    expect(notice!.summary).toBe(
      `Worker ${child.id} can't start: ${why} No result comes until then.`,
    );
    const row = (await outbox(grant, notice!.dedupe_key))!;
    expect(row).toMatchObject({
      kind: "child_requires_action",
      classification: "action_required",
      targetSessionId: parent.session.id,
      payload: {
        type: "child_requires_action",
        childSessionId: child.id,
        requests: [],
        truncated: false,
      },
    });
    await deliver(row);
    expect((await peekSessionWork(client.db, grant.workspaceId, parent.session.id)).kind).toBe(
      "runnable",
    );

    // An access change lets it try again, and it is refused again: no news.
    if (reason !== "initiator_membership_required") return;
    const { released } = await accessBack(grant);
    expect(released.map(({ sessionId }) => sessionId)).toEqual([child.id]);
    expect(await refuse(grant, child.id, reason)).toBeNull();
    expect(await notices(child.id)).toHaveLength(1);
    // Another cause is.
    await accessBack(grant);
    await refuse(grant, child.id, "personal_resource_grant_required");
    expect(await notices(child.id)).toHaveLength(2);
  });

  test("a follow-up refused after its first message ran is news again", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "lead" });
    const child = await queueSession(grant, { parent, message: "work" });
    const first = await refuse(grant, child.id);
    await accessBack(grant);
    await settleIdle(grant, await claim(grant, child));

    // The follow-up has no message of its own yet, so the notice names the last one that ran.
    const added = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.id,
      kind: "agent_message",
      classification: "info",
      sourceId: parent.session.id,
      dedupeKey: crypto.randomUUID(),
      summary: "One more thing",
      claudeProviderAccountAuthoritySnapshot:
        WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
      payload: { type: "agent_message", text: "One more thing", operationId: crypto.randomUUID() },
    });
    expect(added.added).toBe(true);
    await queueMessage(grant, child.id, "not tried");
    const second = await refuse(grant, child.id, undefined, []);
    expect(second).not.toBe(first);
    expect(await refusedMessage(grant, second)).toBe(await refusedMessage(grant, first));
    // Tried again in vain before it starts: still one.
    await accessBack(grant);
    expect(await refuse(grant, child.id, undefined, [])).toBeNull();
  });

  test("an answered question whose answer can't go on is told, and so is the message after it", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "lead" });
    const child = await startSession(grant, { parent, message: "work" });
    const { requestId } = await freezeChild(grant, child);
    const waiting = await queueMessage(grant, child.session.id, "and this");
    const answered = await acceptSessionHumanInputResponse(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.session.id,
      requestId,
      response: {
        outcome: "answered",
        answers: [{ questionId: "environment", values: ["staging"] }],
      },
      respondedBy: grant.subjectId,
    });
    expect(answered.action).toBe("accepted");

    const key = (await refuse(grant, child.session.id))!;
    const blocked = (await outbox(grant, key))!;
    expect(blocked.payload).toMatchObject({ childTurnId: child.turn.id });
    // The answer reaches the parent after the block: it settles the question alone.
    const question = (await outbox(
      grant,
      childRequiresActionDedupeKey({
        childSessionId: child.session.id,
        turnId: child.turn.id,
        turnGeneration: child.turn.executionGeneration,
      }),
    ))!;
    const resolved = (await outbox(
      grant,
      childRequiresActionResolvedDedupeKey({
        childSessionId: child.session.id,
        turnId: child.turn.id,
        turnGeneration: child.turn.executionGeneration,
        requestId,
        approvalId: null,
      }),
    ))!;
    for (const row of [question, blocked, resolved]) await deliver(row);
    const states = await shared.admin<{ dedupe_key: string; state: string }[]>`
      select dedupe_key, state from session_system_updates
      where session_id = ${parent.session.id}`;
    expect(Object.fromEntries(states.map((row) => [row.dedupe_key, row.state]))).toEqual({
      [question.dedupeKey]: "superseded",
      [blocked.dedupeKey]: "pending",
      [resolved.dedupeKey]: "pending",
    });

    await accessBack(grant);
    await settleIdle(grant, await claim(grant, child.session));
    const later = (await refuse(grant, child.session.id, undefined, [waiting.id]))!;
    expect((await outbox(grant, later))!.payload).toMatchObject({ childTurnId: waiting.id });
  });

  test("the notice names the refused message, and none is sent while another may start", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "lead" });
    const child = await queueSession(grant, { parent, message: "work" });
    const steer = (prompt: string) =>
      queueMessage(grant, child.id, prompt, {
        placement: "head",
        metadata: { delivery: "steer" },
      });
    const older = await steer("do this");
    const newer = await steer("no, do that");
    expect((await queuedIds(child.id)).slice(0, 2)).toEqual([newer.id, older.id]);
    // One Steer was refused, but the other wasn't tried yet.
    expect(await refuse(grant, child.id, undefined, [newer.id], "stale")).toBeNull();
    expect(await notices(child.id)).toEqual([]);
    const key = await refuse(grant, child.id, undefined, [older.id]);
    expect(await refusedMessage(grant, key)).toBe(older.id);
  });

  test("of several messages refused together the next one is named, and a later one is news", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "lead" });
    const child = await queueSession(grant, { parent, message: "work" });
    await queueMessage(grant, child.id, "and this");
    const together = await queuedIds(child.id);
    const key = await refuse(grant, child.id, undefined, together);
    expect(await refusedMessage(grant, key)).toBe(together[0]!);
    await accessBack(grant);
    await settleIdle(grant, await claim(grant, child));

    expect(await queuedIds(child.id)).toEqual([together[1]!]);
    const later = await refuse(grant, child.id, undefined, [together[1]!]);
    expect(await refusedMessage(grant, later)).toBe(together[1]!);
  });

  test("a parent that can't act passes it on, and is locked while the child is blocked", async () => {
    const grant = await workspace();
    const lead = await startSession(grant, { message: "lead" });
    const parent = await startSession(grant, { parent: lead, message: "orchestrate" });
    const child = await queueSession(grant, { parent, message: "work" });
    await shared.admin`
      update sessions set status = 'failed', active_turn_id = null
      where id = ${parent.session.id}`;
    let blocked = false;
    const refused = await shared.admin.begin(async (tx) => {
      // The parent as somebody else changes it: a foreign key alone wouldn't wait.
      await tx`select 1 from sessions where id = ${parent.session.id} for no key update`;
      const pending = refuse(grant, child.id).finally(() => (blocked = true));
      await Bun.sleep(300);
      expect(blocked).toBe(false);
      return { pending };
    });
    const row = (await outbox(grant, (await refused.pending)!))!;
    expect(row.targetSessionId).toBe(lead.session.id);
    expect(row.lineage).toMatchObject({ escalatedFromSessionId: parent.session.id });
    expect(row.summary).toEndWith(
      `Its parent session ${parent.session.id} can't act on it, so it came to you.`,
    );
  });

  test("a chat nobody started from another has nobody to tell", async () => {
    const grant = await workspace();
    const alone = await queueSession(grant, { message: "work" });
    await refuse(grant, alone.id, "initiator_membership_required");
    expect(await notices(alone.id)).toEqual([]);
  });

  test("the rollout flag holds the notice back, never the block", async () => {
    const grant = await workspace();
    const parent = await startSession(grant, { message: "lead" });
    const child = await queueSession(grant, { parent, message: "work" });
    configureChildLifecycleNotices({ enabled: false });
    try {
      await refuse(grant, child.id, "initiator_membership_required");
    } finally {
      configureChildLifecycleNotices({ enabled: true });
    }
    expect(await notices(child.id)).toEqual([]);
    expect((await peekSessionWork(client.db, grant.workspaceId, child.id)).kind).toBe(
      "admission-blocked",
    );
  });
});

describe("a sub-agent's question goes to the agent that started it first", () => {
  async function held(childSessionId: string) {
    const rows = await shared.admin<Array<{ held: boolean }>>`
      select held_for_agent as held from session_human_input_requests
      where session_id = ${childSessionId}::uuid`;
    return rows.map((row) => row.held);
  }

  async function inboxQuestions(childSessionId: string) {
    const rows = await shared.admin<Array<{ status: string }>>`
      select status from opengeni_private.inbox_items
      where session_id = ${childSessionId}::uuid and kind = 'question'`;
    return rows.map((row) => row.status);
  }

  async function attention(grant: Grant, rootId: string) {
    const stats = await withWorkspaceRls(client.db, grant.workspaceId, (scoped) =>
      sessionTreeStatsForSessions(scoped, grant.workspaceId, [rootId]),
    );
    const waiting = Number(stats.get(rootId)?.attentionDescendants ?? 0);
    // The rail counts the tree once, whether or not this person pinned it.
    for (const pinned of [true, false]) {
      await shared.admin`
        insert into session_pins(account_id, workspace_id, subject_id, session_id, pinned, pinned_at)
        values (${grant.accountId}, ${grant.workspaceId}, ${grant.subjectId}, ${rootId}::uuid,
          ${pinned}, ${pinned ? new Date() : null})
        on conflict (workspace_id, subject_id, session_id)
          do update set pinned = excluded.pinned, pinned_at = excluded.pinned_at`;
      const page = await listSessionEntriesForSubject(client.db, grant.workspaceId, {
        subjectId: grant.subjectId,
        parentSessionId: null,
        includeTotals: true,
        limit: 1,
      });
      expect(page.totals?.needsYouCount).toBe(Math.min(waiting, 1));
    }
    return waiting;
  }

  test("an agent-started worker's question reaches its agent, and the person only after that agent's turn ends without an answer", async () => {
    const grant = await workspace("user:");
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await freezeChild(grant, child);

    // With the agent: no inbox card, not counted as needing the person.
    expect(await held(child.session.id)).toEqual([true]);
    expect(await inboxQuestions(child.session.id)).toEqual([]);
    expect(await attention(grant, parent.session.id)).toBe(0);

    const row = (await outbox(
      grant,
      childRequiresActionDedupeKey({
        childSessionId: child.session.id,
        turnId: child.turn.id,
        turnGeneration: child.turn.executionGeneration,
      }),
    ))!;
    const delivered = await deliver(row);
    if (delivered.reason !== "added") throw new Error("notice not added");
    // The parent's current turn ends before it sees the notice: still held.
    await settleIdle(grant, parent);
    expect(await held(child.session.id)).toEqual([true]);
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: parent.session.id,
      workflowId: `session-${parent.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("parent turn not claimed");
    expect(await attention(grant, parent.session.id)).toBe(0);

    // The turn that received it ends with the question open: the person gets it.
    await settleIdle(grant, { session: parent.session, turn: claim.turn, attemptId });
    expect(await held(child.session.id)).toEqual([false]);
    expect(await inboxQuestions(child.session.id)).toEqual(["open"]);
    expect(await attention(grant, parent.session.id)).toBe(1);
  });

  test("a question the agent answers never reaches the person", async () => {
    const grant = await workspace("user:");
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    const { requestId } = await freezeChild(grant, child);
    const row = (await outbox(
      grant,
      childRequiresActionDedupeKey({
        childSessionId: child.session.id,
        turnId: child.turn.id,
        turnGeneration: child.turn.executionGeneration,
      }),
    ))!;
    const delivered = await deliver(row);
    if (delivered.reason !== "added") throw new Error("notice not added");
    await settleIdle(grant, parent);
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: parent.session.id,
      workflowId: `session-${parent.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("parent turn not claimed");
    const answered = await acceptSessionHumanInputResponse(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: child.session.id,
      requestId,
      response: {
        outcome: "answered",
        answers: [{ questionId: "environment", values: ["staging"] }],
      },
      respondedBy: `agent_attempt:${attemptId}`,
      clientEventId: crypto.randomUUID(),
    });
    expect(answered.action).toBe("accepted");
    await settleIdle(grant, { session: parent.session, turn: claim.turn, attemptId });
    expect(await inboxQuestions(child.session.id)).toEqual([]);
  });

  test("a question reaches the person when its agent fails before answering", async () => {
    const grant = await workspace("user:");
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await freezeChild(grant, child);
    const row = (await outbox(
      grant,
      childRequiresActionDedupeKey({
        childSessionId: child.session.id,
        turnId: child.turn.id,
        turnGeneration: child.turn.executionGeneration,
      }),
    ))!;
    const delivered = await deliver(row);
    if (delivered.reason !== "added") throw new Error("notice not added");
    expect(await held(child.session.id)).toEqual([true]);
    const settled = await applySessionTurnSettlement(client.db, grant.workspaceId, {
      sessionId: parent.session.id,
      turnId: parent.turn.id,
      triggerEventId: parent.turn.triggerEventId,
      attemptId: parent.attemptId,
      turnStatus: "failed",
      sessionStatus: "failed",
      activeTurnId: null,
      events: [
        { type: "turn.failed", payload: { error: "boom" } },
        { type: "session.status.changed", payload: { status: "failed" } },
      ],
    });
    expect(settled.action).toBe("settled");
    expect(await held(child.session.id)).toEqual([false]);
    expect(await inboxQuestions(child.session.id)).toEqual(["open"]);
  });

  test("a held question reaches the person once the same sub-agent's pause asks the person too", async () => {
    const grant = await workspace("user:");
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await freezeChild(grant, child);
    expect(await held(child.session.id)).toEqual([true]);
    await appendSessionEvents(client.db, grant.workspaceId, child.session.id, [
      {
        type: "session.requiresAction",
        turnId: child.turn.id,
        payload: { approvals: [{ id: "tool-call-2", rawItem: { name: "write_file" } }] },
      },
    ]);
    expect(await held(child.session.id)).toEqual([false]);
    expect(await inboxQuestions(child.session.id)).toEqual(["open"]);
  });

  test("a question left open when its sub-agent paused again is announced again, and reaches the person when its agent leaves it", async () => {
    const grant = await workspace("user:");
    const parent = await startSession(grant, { message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    const openRequestId = crypto.randomUUID();
    const { requestId } = await freezeChild(grant, child, { parallelRequestId: openRequestId });
    const notice = async (turnGeneration: number) =>
      await outbox(
        grant,
        childRequiresActionDedupeKey({
          childSessionId: child.session.id,
          turnId: child.turn.id,
          turnGeneration,
        }),
      );
    const nextParentTurn = async (): Promise<Started> => {
      const attemptId = crypto.randomUUID();
      const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
        sessionId: parent.session.id,
        workflowId: `session-${parent.session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (claim.action !== "claimed") throw new Error("parent turn not claimed");
      return { session: parent.session, turn: claim.turn, attemptId };
    };
    const answer = async (id: string, respondedBy: string) =>
      await acceptSessionHumanInputResponse(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: child.session.id,
        requestId: id,
        response: {
          outcome: "answered",
          answers: [{ questionId: "environment", values: ["staging"] }],
        },
        respondedBy,
        clientEventId: crypto.randomUUID(),
      });

    const first = await deliver((await notice(child.turn.executionGeneration))!);
    if (first.reason !== "added") throw new Error("notice not added");
    await settleIdle(grant, parent);
    const answering = await nextParentTurn();
    const answered = await answer(requestId, `agent_attempt:${answering.attemptId}`);
    if (answered.action !== "accepted") throw new Error(`first answer: ${answered.action}`);

    // The sub-agent resumes with that answer and pauses on the other question,
    // which the resume does not list.
    const attemptId = crypto.randomUUID();
    const resumed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: child.session.id,
      workflowId: `session-${child.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "approval", triggerEventId: answered.event.id },
    });
    if (resumed.action !== "claimed") throw new Error("sub-agent turn not claimed");
    const paused = await applySessionTurnSettlement(client.db, grant.workspaceId, {
      sessionId: child.session.id,
      turnId: resumed.turn.id,
      triggerEventId: resumed.turn.triggerEventId,
      attemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: resumed.turn.id,
      runState: { serializedRunState: "{}", pendingApprovals: [] },
      events: [{ type: "session.status.changed", payload: { status: "requires_action" } }],
    });
    expect(paused.action).toBe("settled");

    // The agent hears about this pause too, and still has the question first.
    await settleIdle(grant, answering);
    const again = await notice(resumed.turn.executionGeneration);
    expect(JSON.stringify(again?.payload)).toContain(openRequestId);
    expect(await inboxQuestions(child.session.id)).toEqual([]);
    const second = await deliver(again!);
    if (second.reason !== "added") throw new Error("second notice not added");
    const leaving = await nextParentTurn();
    expect(await inboxQuestions(child.session.id)).toEqual([]);

    await settleIdle(grant, leaving);
    expect(await inboxQuestions(child.session.id)).toEqual(["open"]);
    expect(await attention(grant, parent.session.id)).toBe(1);
    expect(await answer(openRequestId, grant.subjectId)).toMatchObject({ action: "accepted" });
  });

  test("a question only a person can answer, or an approval, reaches the person at once", async () => {
    const grant = await workspace("user:");
    const parent = await startSession(grant, { message: "orchestrate" });
    const secretChild = await startSession(grant, { parent, message: "sign in" });
    await freezeChild(grant, secretChild, {
      questions: [
        {
          id: "github_password",
          kind: "secret",
          prompt: "GitHub password",
          options: [],
          required: true,
          allowOther: false,
          secret: {
            item: "GitHub",
            field: "password",
            fieldKind: "concealed",
            itemType: "login",
            website: "https://github.com",
            username: null,
            looksLike: null,
            saveTo: "user",
            allowGenerate: false,
            autocomplete: "current-password",
          },
        },
      ],
    });
    const approvalChild = await startSession(grant, { parent, message: "write" });
    await freezeChild(grant, approvalChild, {
      approvals: [{ id: "tool-call-1", rawItem: { name: "write_file", arguments: "{}" } }],
    });
    for (const child of [secretChild, approvalChild]) {
      expect(await held(child.session.id)).toEqual([false]);
      expect(await inboxQuestions(child.session.id)).toEqual(["open"]);
    }
    expect(await attention(grant, parent.session.id)).toBe(2);
  });

  test("a root session's question, with no agent above it, reaches the person at once", async () => {
    const grant = await workspace("user:");
    const root = await startSession(grant, { message: "standalone" });
    await freezeChild(grant, root);
    expect(await held(root.session.id)).toEqual([false]);
    expect(await inboxQuestions(root.session.id)).toEqual(["open"]);
  });

  test("a question whose agent won't wake (its goal is paused) reaches the person", async () => {
    const grant = await workspace("user:");
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await settleIdle(grant, parent);
    await setSessionGoalStatus(client.db, grant.workspaceId, parent.session.id, {
      status: "paused",
      rationale: "waiting on the person",
    });
    await freezeChild(grant, child);
    const delivered = await deliver(
      (await outbox(
        grant,
        childRequiresActionDedupeKey({
          childSessionId: child.session.id,
          turnId: child.turn.id,
          turnGeneration: child.turn.executionGeneration,
        }),
      ))!,
    );
    if (delivered.reason !== "added") throw new Error("notice not added");
    // The paused parent is not woken, so no agent turn will ever see it.
    expect(delivered.shouldWake).toBe(false);
    expect(await held(child.session.id)).toEqual([false]);
    expect(await inboxQuestions(child.session.id)).toEqual(["open"]);
    expect(await attention(grant, parent.session.id)).toBe(1);
  });

  test("a question delivered while its agent is busy, which then pauses its goal, is seen by its next turn and then reaches the person", async () => {
    const grant = await workspace("user:");
    const parent = await startSession(grant, { goal: true, message: "orchestrate" });
    const child = await startSession(grant, { parent, message: "work" });
    await freezeChild(grant, child);
    const delivered = await deliver(
      (await outbox(
        grant,
        childRequiresActionDedupeKey({
          childSessionId: child.session.id,
          turnId: child.turn.id,
          turnGeneration: child.turn.executionGeneration,
        }),
      ))!,
    );
    if (delivered.reason !== "added") throw new Error("notice not added");
    // Busy: the running turn may still see it, so it stays with the agent.
    expect(delivered.shouldWake).toBe(false);
    expect(await held(child.session.id)).toEqual([true]);
    // That turn pauses its goal and ends before draining the notice.
    await setSessionGoalStatus(client.db, grant.workspaceId, parent.session.id, {
      status: "paused",
      rationale: "waiting on the person",
    });
    await settleIdle(grant, parent);
    // The session workflow peeks again after every turn: the pending notice
    // is work despite the paused goal, so the agent gets another turn.
    expect(await held(child.session.id)).toEqual([true]);
    expect(await peekSessionWork(client.db, grant.workspaceId, parent.session.id)).toEqual({
      kind: "runnable",
    });
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: parent.session.id,
      workflowId: `session-${parent.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("parent turn not claimed");
    expect(await inboxQuestions(child.session.id)).toEqual([]);
    // That turn ends without answering: the person gets the question.
    await settleIdle(grant, { session: parent.session, turn: claim.turn, attemptId });
    expect(await held(child.session.id)).toEqual([false]);
    expect(await inboxQuestions(child.session.id)).toEqual(["open"]);
    expect(await attention(grant, parent.session.id)).toBe(1);
  });
});
