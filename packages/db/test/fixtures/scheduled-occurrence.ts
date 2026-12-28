// An automation's run that continues a chat, admitted and delivered as the scheduler does.
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  TurnExecutionPolicyV1,
} from "@opengeni/contracts";
import {
  addSessionSystemUpdateWithSourceMutation,
  bindScheduledTaskRunSessionInTransaction,
  createScheduledTask,
  createScheduledTaskRun,
  getScheduledTargetSessionExecution,
  getScheduledTaskPersonalResourceAuthoritySubject,
  getScheduledTaskRevisionAuthority,
  getScheduledTaskRunAcceptedExecution,
  settleScheduledTaskRunInTransaction,
  type Database,
} from "../../src";

export type Grant = { accountId: string; workspaceId: string; subjectId: string };

export function firstModelPolicy(credentialRestriction?: "developer_setup") {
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
export async function admitOccurrence(
  db: Database,
  grant: Grant,
  sessionId: string,
  credentialRestriction?: "developer_setup",
) {
  const task = await createScheduledTask(db, {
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
    db,
    {
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      taskId: task.id,
      taskAuthorityRevision: task.authorityRevision,
    },
  );
  const targetSessionExecution = await getScheduledTargetSessionExecution(
    db,
    task.workspaceId,
    sessionId,
    personalResourceAuthoritySubjectId,
  );
  if (!targetSessionExecution) throw new Error("scheduled target execution is unavailable");
  const causalHumanAuthority = await getScheduledTaskRevisionAuthority(db, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    taskId: task.id,
    taskAuthorityRevision: task.authorityRevision,
  });
  const runId = crypto.randomUUID();
  const run = await createScheduledTaskRun(db, {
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
  await bindScheduledTaskRunSessionInTransaction(db, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    runId: run.id,
    sessionId,
  });
  const accepted = await getScheduledTaskRunAcceptedExecution(db, {
    workspaceId: task.workspaceId,
    runId: run.id,
  });
  if (!accepted) throw new Error("scheduled run is missing its accepted execution");
  return { task, run, accepted };
}

/** Hands the admitted occurrence to the chat, as the scheduler does once it can take it. */
export async function deliverOccurrence(
  db: Database,
  grant: Grant,
  sessionId: string,
  { task, run, accepted }: Awaited<ReturnType<typeof admitOccurrence>>,
) {
  const delivered = await addSessionSystemUpdateWithSourceMutation(
    db,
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
