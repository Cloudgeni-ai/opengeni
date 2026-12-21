import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  readTurnExecutionPolicyV1,
  TurnExecutionPolicyV1,
} from "@opengeni/contracts";
import {
  addSessionSystemUpdateWithSourceMutation,
  applySessionTurnSettlement,
  armSubscriptionCoreCapacityWait,
  bindScheduledTaskRunSessionInTransaction,
  bootstrapWorkspace,
  capacityWaitNotificationKey,
  claimSessionWorkForAttempt,
  configureChildLifecycleNotices,
  createDb,
  createScheduledTask,
  createScheduledTaskRun,
  createSession,
  createSessionGoal,
  evaluateGoalContinuation,
  getScheduledTargetSessionExecution,
  getScheduledTaskPersonalResourceAuthoritySubject,
  getScheduledTaskRevisionAuthority,
  getScheduledTaskRunAcceptedExecution,
  getSession,
  getSessionTurn,
  getSubscriptionCoreCapacityWaitForSession,
  initializeSessionStartAtomically,
  listSessionEvents,
  mutateSessionControlInTransaction,
  mutateWorkspaceControlInTransaction,
  reconcileSubscriptionCoreCapacityWait,
  setSessionModelInTransaction,
  settleScheduledTaskRunInTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectSessionActivityRls,
} from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

setDefaultTimeout(60_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("capacity-wait-release");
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

const FOUR_DAYS_MS = 4 * 24 * 60 * 60_000;

async function workspace(): Promise<Grant> {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "capacity-wait-release",
    accountExternalId: `account-${suffix}`,
    accountName: "Capacity wait release",
    workspaceExternalSource: "capacity-wait-release",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Capacity wait release",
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
  return { claimed, attemptId };
}

/** A top-level chat whose first turn is parked on Codex capacity four days out. */
async function waitingChat(grant: Grant, provider: "codex" | "api_key" = "codex") {
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "do the work",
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
    goal: null,
  });
  const { claimed, attemptId } = await claim(grant, session.id);
  if (claimed.action !== "claimed") throw new Error("turn was not claimed");
  const resetsAt = new Date(Date.now() + FOUR_DAYS_MS);
  const armed = await armSubscriptionCoreCapacityWait(client.db, provider, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    turnId: claimed.turn.id,
    attemptId,
    waitReason: provider === "api_key" ? "api_key_credits_exhausted" : "no_eligible_capacity",
    earliestResetAt: provider === "api_key" ? null : resetsAt,
    failurePayload: { error: "No Codex subscription has capacity for this turn right now." },
  });
  if (armed.action !== "waiting") throw new Error(`wait not armed: ${armed.action}`);
  return { session, turn: claimed.turn, waiter: armed.waiter, resetsAt };
}

function newModelPolicy() {
  return TurnExecutionPolicyV1.parse({
    schemaVersion: 1,
    productModelId: "other-model",
    requestedModelId: "other-model",
    modelSource: "explicit",
    reasoningEffort: "high",
    reasoningSource: "explicit",
    latencyMode: "standard",
    latencyModeSource: "session",
    providerId: "scripted-provider",
    upstreamModelId: "other-upstream",
    wireApi: "responses",
    credentialSource: { kind: "deployment", mechanism: "api_key" },
    billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
    definitionVersion: `sha256:${"b".repeat(64)}`,
  });
}

async function switchModel(grant: Grant, sessionId: string, turnId: string) {
  return await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
    db.transaction((tx) =>
      setSessionModelInTransaction(tx as unknown as typeof db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId,
        actor: { type: "human", subjectId: grant.subjectId },
        operationKey: crypto.randomUUID(),
        model: "other-model",
        reasoningEffort: "high",
        capacityRelease: { turnId, executionPolicy: newModelPolicy() },
      }),
    ),
  );
}

async function control(grant: Grant, sessionId: string, action: "pause" | "resume") {
  return await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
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

async function workspaceControl(grant: Grant, action: "pause" | "resume") {
  return await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
    db.transaction((tx) =>
      mutateWorkspaceControlInTransaction(tx as unknown as typeof db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        actor: { type: "human", subjectId: grant.subjectId },
        operationKey: crypto.randomUUID(),
        action,
      }),
    ),
  );
}

/** The run after Resume finds no capacity again and parks the same turn. */
async function rearm(grant: Grant, chat: Awaited<ReturnType<typeof waitingChat>>) {
  const { claimed, attemptId } = await claim(grant, chat.session.id);
  if (claimed.action !== "claimed") throw new Error(`not claimed: ${claimed.action}`);
  expect(claimed.turn.id).toBe(chat.turn.id);
  const armed = await armSubscriptionCoreCapacityWait(client.db, "codex", {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: chat.session.id,
    turnId: chat.turn.id,
    attemptId,
    waitReason: "no_eligible_capacity",
    earliestResetAt: chat.resetsAt,
    failurePayload: { error: "No Codex subscription has capacity for this turn right now." },
  });
  expect(armed.action).toBe("waiting");
}

/** The person's capacity-wait notices for this chat, in order: posted or withdrawn. */
async function notices(grant: Grant, chat: Awaited<ReturnType<typeof waitingChat>>) {
  const key = capacityWaitNotificationKey(chat.turn.id);
  return (await eventsOf(grant, chat.session.id))
    .filter(
      (event) =>
        (event.type === "session.notification.posted" ||
          event.type === "session.notification.withdrawn") &&
        (event.payload as { key?: string }).key === key,
    )
    .map((event) => event.type.replace("session.notification.", ""));
}

/** What the workflow's capacity sleep does when it wakes: reconcile its waiter. */
async function reconcile(
  grant: Grant,
  chat: Awaited<ReturnType<typeof waitingChat>>,
): Promise<string> {
  const result = await reconcileSubscriptionCoreCapacityWait(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: chat.session.id,
    waiterId: chat.waiter.waiterId,
    generation: chat.waiter.generation,
    evaluatedWakeRevision: chat.waiter.wakeRevision,
    evaluation: {
      kind: "wait",
      waitReason: "no_eligible_capacity",
      earliestResetAt: chat.resetsAt,
      healthRetryAt: null,
    },
  });
  return result.action;
}

async function eventsOf(grant: Grant, sessionId: string) {
  return await listSessionEvents(client.db, grant.workspaceId, sessionId);
}

/** Delivers one accepted, dispatched scheduled occurrence into an idle chat. */
async function deliverScheduledOccurrence(grant: Grant, sessionId: string) {
  const task = await createScheduledTask(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    name: "Nightly check-in",
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `capacity-wait-${crypto.randomUUID()}`,
    runMode: "existing_session",
    overlapPolicy: "allow_concurrent",
    agentConfig: { prompt: "Check in on the work", resources: [], tools: [], metadata: {} },
    createdBy: { kind: "service", subjectId: "scheduler" },
    targetSessionId: sessionId,
    metadata: {},
  });
  const personalResourceAuthoritySubjectId = await getScheduledTaskPersonalResourceAuthoritySubject(
    client.db,
    {
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      taskId: task.id,
      taskAuthorityRevision: task.authorityRevision,
    },
  );
  const targetSessionExecution = await getScheduledTargetSessionExecution(
    client.db,
    task.workspaceId,
    sessionId,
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
    producerKey: `capacity-wait-run:${runId}`,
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
      claudeProviderAccountAuthoritySnapshot: { version: 1 as const, scope: "workspace" as const },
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
    sessionId,
  });
  const accepted = await getScheduledTaskRunAcceptedExecution(client.db, {
    workspaceId: task.workspaceId,
    runId: run.id,
  });
  if (!accepted) throw new Error("scheduled run is missing its accepted execution");
  const delivered = await addSessionSystemUpdateWithSourceMutation(
    client.db,
    {
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      sessionId,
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
        sessionId,
        triggerEventId: wakeEventId,
        status: "dispatched",
      });
    },
  );
  if (!delivered.added) throw new Error("scheduled occurrence was not delivered");
  return run.id;
}

/**
 * A chat whose first turn finished, then a scheduled occurrence ran in it and
 * parked on an exhausted API-key route: the production case.
 */
async function scheduledWaitingChat(grant: Grant) {
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "do the work",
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
    goal: null,
  });
  const first = await claim(grant, session.id);
  if (first.claimed.action !== "claimed") throw new Error("first turn was not claimed");
  const settled = await applySessionTurnSettlement(client.db, grant.workspaceId, {
    sessionId: session.id,
    turnId: first.claimed.turn.id,
    triggerEventId: first.claimed.turn.triggerEventId,
    attemptId: first.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: "turn.completed", payload: { reason: "test" } }],
  });
  if (settled.action !== "settled") throw new Error(`first turn not settled: ${settled.action}`);
  const runId = await deliverScheduledOccurrence(grant, session.id);
  const { claimed, attemptId } = await claim(grant, session.id);
  if (claimed.action !== "claimed") throw new Error("scheduled turn was not claimed");
  expect(claimed.turn.scheduledTaskRunId).toBe(runId);
  const armed = await armSubscriptionCoreCapacityWait(client.db, "api_key", {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    turnId: claimed.turn.id,
    attemptId,
    waitReason: "api_key_credits_exhausted",
    earliestResetAt: null,
    failurePayload: { error: "The API key has no credits left." },
  });
  if (armed.action !== "waiting") throw new Error(`wait not armed: ${armed.action}`);
  return { session, turn: claimed.turn, waiter: armed.waiter, runId };
}

async function scheduledRun(runId: string) {
  const [run] = await shared.admin<Array<{ status: string; error: string | null }>>`
    select status, error from scheduled_task_runs where id = ${runId}`;
  return run;
}

describe("long subscription capacity waits", () => {
  test("a top-level chat's person is notified at once with the reset time", async () => {
    const grant = await workspace();
    const chat = await waitingChat(grant);
    const posted = (await eventsOf(grant, chat.session.id)).find(
      (event) => event.type === "session.notification.posted",
    );
    expect(posted?.turnId).toBe(chat.turn.id);
    const payload = posted?.payload as { key: string; title: string; body: string };
    expect(payload.key).toBe(capacityWaitNotificationKey(chat.turn.id));
    expect(payload.title).toBe("Chat waiting for Codex capacity");
    expect(payload.body).toContain(
      `answered as soon as one has room, expected around ${chat.resetsAt.toISOString().slice(0, 16).replace("T", " ")} UTC`,
    );
    expect(payload.body).toContain("switch the chat to another model");
  });

  test("switching the chat's model releases the waiting turn onto the new model", async () => {
    const grant = await workspace();
    const chat = await waitingChat(grant);
    const switched = await switchModel(grant, chat.session.id, chat.turn.id);
    expect(switched.releasedCapacityWaitTurnId).toBe(chat.turn.id);

    // The waiter is gone: the workflow's capacity sleep finds nothing to wait for.
    expect(await reconcile(grant, chat)).toBe("stale");
    const turn = await getSessionTurn(client.db, grant.workspaceId, chat.turn.id);
    expect(turn?.status).toBe("recovering");
    expect(turn?.model).toBe("other-model");
    expect((await getSession(client.db, grant.workspaceId, chat.session.id))?.status).toBe(
      "recovering",
    );
    const types = (await eventsOf(grant, chat.session.id)).map((event) => event.type);
    expect(types).toContain("session.model_settings.updated");
    expect(types).toContain("turn.recovery.requested");
    expect(types).toContain("session.notification.withdrawn");

    // The same logical turn runs next, on the new model.
    const { claimed } = await claim(grant, chat.session.id);
    if (claimed.action !== "claimed") throw new Error(`not claimed: ${claimed.action}`);
    expect(claimed.turn.id).toBe(chat.turn.id);
    expect(claimed.turn.model).toBe("other-model");
    expect(
      readTurnExecutionPolicyV1(
        (await getSessionTurn(client.db, grant.workspaceId, chat.turn.id))?.metadata,
      ),
    ).toMatchObject({ kind: "valid", policy: { productModelId: "other-model" } });
  });

  test("switching an exhausted API-key route releases its exact turn before the timer", async () => {
    const grant = await workspace();
    const chat = await waitingChat(grant, "api_key");
    const switched = await switchModel(grant, chat.session.id, chat.turn.id);
    expect(switched.releasedCapacityWaitTurnId).toBe(chat.turn.id);
    expect(
      await getSubscriptionCoreCapacityWaitForSession(
        client.db,
        grant.workspaceId,
        chat.session.id,
      ),
    ).toBeNull();
    expect(await notices(grant, chat)).toEqual(["posted", "withdrawn"]);
    const { claimed } = await claim(grant, chat.session.id);
    if (claimed.action !== "claimed") throw new Error(`not claimed: ${claimed.action}`);
    expect(claimed.turn).toMatchObject({ id: chat.turn.id, model: "other-model" });
  });

  test("Pause stops the waiting turn; Resume continues it, on a model switched meanwhile", async () => {
    const grant = await workspace();
    const chat = await waitingChat(grant);
    const paused = await control(grant, chat.session.id, "pause");
    expect(paused.outcome).toBe("changed");
    expect(
      paused.affectedSessionEvents.find((entry) => entry.sessionId === chat.session.id)?.eventIds
        .length,
    ).toBeGreaterThan(1);

    expect(await reconcile(grant, chat)).toBe("stale");
    expect((await getSessionTurn(client.db, grant.workspaceId, chat.turn.id))?.status).toBe(
      "recovering",
    );
    const session = await getSession(client.db, grant.workspaceId, chat.session.id);
    expect(session?.status).toBe("idle");
    expect(session?.activeTurnId).toBe(chat.turn.id);
    const recovery = (await eventsOf(grant, chat.session.id)).find(
      (event) => event.type === "turn.recovery.requested",
    );
    expect(recovery?.payload).toMatchObject({
      reason: "session_pause",
      capacityWaitReleased: true,
    });
    // Nothing runs while paused.
    expect((await claim(grant, chat.session.id)).claimed.action).not.toBe("claimed");

    // A model switch while paused moves the stopped turn too, without running it.
    const switched = await switchModel(grant, chat.session.id, chat.turn.id);
    expect(switched.releasedCapacityWaitTurnId).toBe(chat.turn.id);
    expect((await getSession(client.db, grant.workspaceId, chat.session.id))?.status).toBe("idle");
    expect((await claim(grant, chat.session.id)).claimed.action).not.toBe("claimed");

    await control(grant, chat.session.id, "resume");
    const { claimed } = await claim(grant, chat.session.id);
    if (claimed.action !== "claimed") throw new Error(`not claimed: ${claimed.action}`);
    expect(claimed.turn.id).toBe(chat.turn.id);
    expect(claimed.turn.model).toBe("other-model");
  });

  test("Pause withdraws the person's notice; Resume announces a wait that still holds", async () => {
    const grant = await workspace();
    const chat = await waitingChat(grant);
    expect(await notices(grant, chat)).toEqual(["posted"]);

    await control(grant, chat.session.id, "pause");
    expect(await notices(grant, chat)).toEqual(["posted", "withdrawn"]);

    await control(grant, chat.session.id, "resume");
    await rearm(grant, chat);
    expect(await notices(grant, chat)).toEqual(["posted", "withdrawn", "posted"]);
  });

  test("pausing the whole workspace stops the wait and withdraws the notice too", async () => {
    const grant = await workspace();
    const chat = await waitingChat(grant);

    const paused = await workspaceControl(grant, "pause");
    expect(paused.outcome).toBe("changed");
    expect(paused.affectedSessionEvents.map((entry) => entry.sessionId)).toEqual([chat.session.id]);
    expect(await notices(grant, chat)).toEqual(["posted", "withdrawn"]);
    // The waiter is gone, so nothing will claim the paused turn when capacity returns.
    expect(await reconcile(grant, chat)).toBe("stale");
    expect((await getSessionTurn(client.db, grant.workspaceId, chat.turn.id))?.status).toBe(
      "recovering",
    );
    expect((await getSession(client.db, grant.workspaceId, chat.session.id))?.status).toBe("idle");
    expect((await claim(grant, chat.session.id)).claimed.action).not.toBe("claimed");
    // Pausing again changes nothing more.
    expect((await workspaceControl(grant, "pause")).outcome).toBe("unchanged");

    await workspaceControl(grant, "resume");
    await rearm(grant, chat);
    expect(await notices(grant, chat)).toEqual(["posted", "withdrawn", "posted"]);
  });
});

describe("a scheduled occurrence waiting for capacity", () => {
  test("switching the chat's model saves it, ends the occurrence, and frees the chat", async () => {
    const grant = await workspace();
    const chat = await scheduledWaitingChat(grant);

    const switched = await switchModel(grant, chat.session.id, chat.turn.id);
    // The occurrence's accepted execution is frozen, so it does not continue
    // on the new model and is not reported as continuing.
    expect(switched.releasedCapacityWaitTurnId).toBeNull();
    expect(switched.model).toBe("other-model");
    const session = await getSession(client.db, grant.workspaceId, chat.session.id);
    expect(session).toMatchObject({ model: "other-model", status: "idle", activeTurnId: null });

    const turn = await getSessionTurn(client.db, grant.workspaceId, chat.turn.id);
    expect(turn).toMatchObject({ status: "superseded", model: "scripted-model" });
    expect(await scheduledRun(chat.runId)).toEqual({
      status: "skipped",
      error: "scheduled_turn_superseded",
    });
    expect(
      await getSubscriptionCoreCapacityWaitForSession(
        client.db,
        grant.workspaceId,
        chat.session.id,
      ),
    ).toBeNull();
    const events = await eventsOf(grant, chat.session.id);
    expect(events.find((event) => event.type === "turn.superseded")?.payload).toMatchObject({
      reason: "model_switch",
      scheduledTaskRunId: chat.runId,
      model: "other-model",
    });
    const key = capacityWaitNotificationKey(chat.turn.id);
    expect(
      events.some(
        (event) =>
          event.type === "session.notification.withdrawn" &&
          (event.payload as { key?: string }).key === key,
      ),
    ).toBe(true);
    const [wake] = await shared.admin<Array<{ pending: boolean }>>`
      select wake_revision > delivered_revision as pending
      from session_workflow_wake_outbox where session_id = ${chat.session.id}`;
    expect(wake?.pending).toBe(true);

    // The chat goes on with its next turn, on the new model.
    await withWorkspaceSubjectSessionActivityRls(
      client.db,
      grant.workspaceId,
      grant.subjectId,
      (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            sessionId: chat.session.id,
            subjectId: grant.subjectId,
            actor: { type: "human", subjectId: grant.subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "carry on",
            resources: [],
            reasoningEffortFallback: "low",
            source: "user",
          }),
        ),
    );
    const { claimed } = await claim(grant, chat.session.id);
    if (claimed.action !== "claimed") throw new Error(`not claimed: ${claimed.action}`);
    expect(claimed.turn.model).toBe("other-model");
    expect(claimed.turn.scheduledTaskRunId).toBeNull();
  });

  test("a scheduled turn Pause already released is ended by a model switch too", async () => {
    const grant = await workspace();
    const chat = await scheduledWaitingChat(grant);
    await control(grant, chat.session.id, "pause");
    expect((await getSessionTurn(client.db, grant.workspaceId, chat.turn.id))?.status).toBe(
      "recovering",
    );

    const switched = await switchModel(grant, chat.session.id, chat.turn.id);
    expect(switched.releasedCapacityWaitTurnId).toBeNull();
    expect(await getSessionTurn(client.db, grant.workspaceId, chat.turn.id)).toMatchObject({
      status: "superseded",
      model: "scripted-model",
    });
    expect(await getSession(client.db, grant.workspaceId, chat.session.id)).toMatchObject({
      model: "other-model",
      status: "idle",
      activeTurnId: null,
    });
    expect((await scheduledRun(chat.runId))?.status).toBe("skipped");
    // Nothing runs while paused, and nothing is left to resume.
    expect((await claim(grant, chat.session.id)).claimed.action).not.toBe("claimed");
    await control(grant, chat.session.id, "resume");
    expect((await claim(grant, chat.session.id)).claimed.action).not.toBe("claimed");
  });

  test("a chat with an active goal goes on with its goal at once", async () => {
    const grant = await workspace();
    const chat = await scheduledWaitingChat(grant);
    await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: chat.session.id,
      text: "Keep the model library current",
      createdBy: "api",
    });
    await switchModel(grant, chat.session.id, chat.turn.id);
    const decision = await evaluateGoalContinuation(client.db, {
      workspaceId: grant.workspaceId,
      sessionId: chat.session.id,
    });
    expect(decision.decision).toBe("continue");
  });
});
