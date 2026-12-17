import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  TurnExecutionPolicyV1,
} from "@opengeni/contracts";
import {
  addSessionSystemUpdateWithSourceMutation,
  applySessionTurnSettlement,
  bindScheduledTaskRunSessionInTransaction,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createScheduledTask,
  createScheduledTaskRun,
  createSession,
  getScheduledTargetSessionExecution,
  getScheduledTaskPersonalResourceAuthoritySubject,
  getScheduledTaskRevisionAuthority,
  getScheduledTaskRunAcceptedExecution,
  initializeSessionStartAtomically,
  setSessionModelInTransaction,
  settleScheduledTaskRunInTransaction,
  withWorkspaceSessionActivityRls,
} from "../src/index";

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

type Grant = { accountId: string; workspaceId: string; subjectId: string };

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

function firstModelPolicy(credentialRestriction?: "developer_setup") {
  return TurnExecutionPolicyV1.parse({
    schemaVersion: 1,
    productModelId: "first-model",
    requestedModelId: null,
    modelSource: "session",
    reasoningEffort: "medium",
    reasoningSource: "session",
    latencyMode: "standard",
    latencyModeSource: "session",
    providerId: "scripted-provider",
    upstreamModelId: "first-upstream",
    wireApi: "responses",
    credentialSource: { kind: "deployment", mechanism: "api_key" },
    billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
    definitionVersion: `sha256:${"a".repeat(64)}`,
    ...(credentialRestriction ? { credentialRestriction } : {}),
  });
}

/** Admits one occurrence for the chat on its current settings, as the scheduler does when it fires. */
async function admitOccurrence(
  grant: Grant,
  sessionId: string,
  credentialRestriction?: "developer_setup",
) {
  const task = await createScheduledTask(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    name: "Nightly check-in",
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `chat-model-${crypto.randomUUID()}`,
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
    producerKey: `chat-model-run:${runId}`,
    acceptedExecutionSnapshot: {
      version: 1,
      task,
      resolvedModel: targetSessionExecution.model,
      resolvedReasoningEffort: targetSessionExecution.reasoningEffort,
      resolvedLatencyMode: targetSessionExecution.latencyMode,
      turnExecutionPolicy: firstModelPolicy(credentialRestriction),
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
  return { task, run, accepted };
}

/** Hands the admitted occurrence to the chat, as the scheduler does once it can take it. */
async function deliver(
  grant: Grant,
  sessionId: string,
  { task, run, accepted }: Awaited<ReturnType<typeof admitOccurrence>>,
) {
  const delivered = await addSessionSystemUpdateWithSourceMutation(
    client.db,
    {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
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
        workspaceId: grant.workspaceId,
        runId: run.id,
        sessionId,
        triggerEventId: wakeEventId,
        status: "dispatched",
      });
    },
  );
  if (!delivered.added) throw new Error("scheduled occurrence was not delivered");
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
    const occurrence = await admitOccurrence(grant, chat.id);
    expect(occurrence.accepted.targetSessionExecution).toMatchObject({
      model: "first-model",
      reasoningEffort: "medium",
    });

    await switchModel(grant, chat.id);
    await deliver(grant, chat.id, occurrence);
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
    const occurrence = await admitOccurrence(grant, chat.id, "developer_setup");

    await switchModel(grant, chat.id);
    await deliver(grant, chat.id, occurrence);
    const { turn } = await claim(grant, chat.id);

    expect(turn).toMatchObject({ model: "second-model", reasoningEffort: "high" });
    expect(turn.metadata).not.toHaveProperty("turnExecutionPolicyV1");
    expect(turn.initiatorContext.credentialRestriction).toBe("developer_setup");
  });

  test("delivered on the settings it was admitted with, it keeps its accepted policy", async () => {
    const grant = await workspace();
    const chat = await idleChat(grant);
    const occurrence = await admitOccurrence(grant, chat.id, "developer_setup");

    await deliver(grant, chat.id, occurrence);
    const { turn } = await claim(grant, chat.id);

    expect(turn).toMatchObject({ model: "first-model", reasoningEffort: "medium" });
    expect(turn.metadata.turnExecutionPolicyV1).toEqual(firstModelPolicy("developer_setup"));
  });
});
