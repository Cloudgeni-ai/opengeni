import { seedSenderConnections } from "./sender-connection-fixture";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  renderMessageSentAtForModel,
  UNATTRIBUTED_LEGACY_INITIATOR_SUBJECT_ID,
  type McpConnectionAccountBinding,
} from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  addSessionSystemUpdate,
  addSessionSystemUpdateWithSourceMutation,
  applySessionTurnSettlement,
  bindScheduledTaskRunSessionInTransaction,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createScheduledTask,
  createScheduledTaskRun,
  createSession,
  createSessionGoal,
  createSessionWithIdempotencyKey,
  editQueuedTurnInTransaction,
  frozenInitiatorForCommandActor,
  getNestedAgentDepthDeploymentPolicy,
  grantWorkspaceAccess,
  getScheduledTargetSessionExecution,
  getScheduledTaskPersonalResourceAuthoritySubject,
  getScheduledTaskRevisionAuthority,
  getScheduledTaskRunAcceptedExecution,
  getSessionTurn,
  getSessionTurnPersonalConnectionDelegations,
  initializeSessionStartAtomically,
  listOutstandingSessionSystemUpdates,
  listSessionSystemUpdatesForTurn,
  recordUsageEvent,
  resolveAcceptedConnectionUse,
  saveComposerDraftInTransaction,
  SessionIdConflictError,
  settleScheduledTaskRunInTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceSessionActivityRls as withWorkspaceRls,
  withWorkspaceSubjectSessionActivityRls as withWorkspaceSubjectRls,
} from "../src/index";
import * as schema from "../src/schema";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("turn-initiator");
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
    accountExternalSource: "turn-initiator-test",
    accountExternalId: `account-${suffix}`,
    accountName: "Turn initiator test",
    workspaceExternalSource: "turn-initiator-test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Turn initiator test",
    subjectId: `user:creator-${suffix}`,
    subjectLabel: "Creator",
  });
  return access.workspaceGrants[0]!;
}

async function connectionLineage(
  grant: Awaited<ReturnType<typeof fixture>>,
  selections: Parameters<typeof seedSenderConnections>[2],
) {
  const ownerSubjectId = selections[0]?.ownerSubjectId ?? grant.subjectId;
  const source = await createSession(client.db, {
    ...sessionInput({ ...grant, subjectId: ownerSubjectId }),
    personalConnectionDelegations: selections,
  });
  const started = await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: source.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  if (!started.turn) throw new Error("missing causal fixture turn");
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
    sessionId: source.id,
    workflowId: `session-${source.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error("causal fixture turn was not claimed");
  return {
    connectionAuthoritySubjectId: ownerSubjectId,
    callerSessionId: source.id,
    callerTurnId: started.turn.id,
    callerAttemptId: attemptId,
    callerExecutionGeneration: claim.turn.executionGeneration,
  };
}

function sessionInput(grant: Awaited<ReturnType<typeof fixture>>) {
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    createdBy: {
      kind: "subject" as const,
      subjectId: grant.subjectId,
      ...(grant.subjectLabel ? { label: grant.subjectLabel } : {}),
    },
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
  };
}

/**
 * Scheduled occurrences are only admitted for an accepted run bound to the
 * target session, so a scheduler-initiated turn needs the real task/run
 * protocol instead of a synthetic update row.
 */
async function addAcceptedScheduledOccurrence(
  grant: Awaited<ReturnType<typeof fixture>>,
  sessionId: string,
  service?: { name: string; context: Record<string, string | number | boolean> },
  mcpAccountBindings?: McpConnectionAccountBinding[],
): Promise<{ taskId: string; runId: string }> {
  const task = await createScheduledTask(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    name: "turn initiator scheduled task",
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `turn-initiator-${crypto.randomUUID()}`,
    runMode: "existing_session",
    overlapPolicy: "allow_concurrent",
    agentConfig: { prompt: "Scheduled work", resources: [], tools: [], metadata: {} },
    createdBy: { kind: "service", subjectId: service?.name ?? "scheduler" },
    createdByContext: service?.context ?? {},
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
  const depthPolicy = targetSessionExecution
    ? null
    : await getNestedAgentDepthDeploymentPolicy(client.db);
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
    producerKey: `turn-initiator-run:${runId}`,
    acceptedExecutionSnapshot: {
      version: 1,
      task,
      resolvedModel: targetSessionExecution?.model ?? task.agentConfig.model ?? "scripted-model",
      resolvedReasoningEffort:
        targetSessionExecution?.reasoningEffort ?? task.agentConfig.reasoningEffort ?? "medium",
      resolvedLatencyMode: targetSessionExecution?.latencyMode ?? "standard",
      resolvedSandboxBackend:
        targetSessionExecution?.sandboxBackend ?? task.agentConfig.sandboxBackend ?? "none",
      resolvedSandboxOs: targetSessionExecution?.sandboxOs ?? "linux",
      resolvedTools: targetSessionExecution?.tools ?? task.agentConfig.tools,
      resolvedFirstPartyMcpTools: targetSessionExecution?.firstPartyMcpTools ?? [
        ...DEFAULT_FIRST_PARTY_MCP_TOOLS,
      ],
      resolvedFirstPartyMcpPermissions: targetSessionExecution?.firstPartyMcpPermissions ?? [
        ...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
      ],
      resolvedVariableSet: null,
      resolvedRig: null,
      resolvedSlackBotConnection: null,
      targetSessionExecution,
      generatedSessionBinding: depthPolicy
        ? {
            createIdempotencyKey: `turn-initiator-run:${runId}`,
            effectiveMaxNestedAgentDepth: depthPolicy.maxNestedAgentDepth,
            nestedAgentDepthPolicySource: depthPolicy.policySource,
            codexCompactionMode: "portable",
          }
        : null,
      personalConnectionDelegations: [],
      mcpAccountBindings,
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
  const added = await addSessionSystemUpdateWithSourceMutation(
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
        ...(accepted.resolvedTools.length > 0 ? { tools: accepted.resolvedTools } : {}),
      },
      lineage: {
        scheduledTaskId: task.id,
        scheduledTaskRunId: run.id,
        causalHumanSubjectId: accepted.causalHumanSubjectId,
      },
      personalConnectionDelegations: accepted.personalConnectionDelegations,
      ...(accepted.mcpAccountBindings === undefined
        ? {}
        : { mcpAccountBindings: accepted.mcpAccountBindings }),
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
  if (!added.added) throw new Error("scheduled occurrence was not added");
  return { taskId: task.id, runId: run.id };
}

async function turnSurface(turnId: string): Promise<string | null> {
  const [row] = await shared.admin<Array<{ surface: string | null }>>`
    select surface from session_turns where id = ${turnId}`;
  if (!row) throw new Error(`turn ${turnId} not found`);
  return row.surface;
}

describe("immutable session turn initiators", () => {
  test("scheduled claims deliver saved occurrences in order after their shared account lapses", async () => {
    const grant = await fixture();
    const workspaceId = grant.workspaceId!;
    const { accountId } = grant;
    const session = await createSession(client.db, sessionInput(grant));
    const [connection] = await shared.admin<
      { id: string; authority_generation: string }[]
    >`insert into connections (account_id, workspace_id, provider_domain, kind, credential_encrypted)
      values (${accountId}, ${workspaceId}, 'mail.test', 'oauth2', 'fixture-ciphertext')
      returning id, authority_generation`;
    const binding: McpConnectionAccountBinding = {
      serverId: `account-${"b".repeat(64)}`,
      canonicalServerId: "mail",
      connectionId: connection!.id,
      originWorkspaceId: workspaceId,
      subjectScope: "workspace",
      ownerSubjectId: null,
      accountLabel: "Workspace mail",
      providerDomain: "mail.test",
      kind: "oauth2",
      connectionRef: {
        connectionId: connection!.id,
        providerDomain: "mail.test",
        subjectScope: "workspace",
        kind: "oauth2",
      },
      connectionAuthorityGeneration: Number(connection!.authority_generation),
    };
    const first = await addAcceptedScheduledOccurrence(grant, session.id, undefined, [binding]);
    const second = await addAcceptedScheduledOccurrence(grant, session.id, undefined, [binding]);
    const pending = () => listOutstandingSessionSystemUpdates(client.db, workspaceId, session.id);
    expect((await pending()).map((update) => update.sourceId)).toEqual([first.runId, second.runId]);

    await shared.admin`update connections set status = 'needs_reauth',
      authority_generation = authority_generation + 1 where id = ${binding.connectionId}`;

    // Matching a run's frozen accounts is not enough. The claim must first
    // mark that run's exact occurrence as delivered to the new turn.
    await expect(
      withWorkspaceRls(client.db, workspaceId, async (tx) => {
        await tx.execute(sql`set local opengeni.session_inference_claim = '1'`);
        await tx.execute(sql`
          insert into session_turns (
            id, account_id, workspace_id, session_id, trigger_event_id,
            temporal_workflow_id, status, source, position, prompt, model,
            reasoning_effort, sandbox_backend, scheduled_task_run_id, mcp_account_bindings
          ) select ${crypto.randomUUID()}, account_id, workspace_id, session_id, trigger_event_id,
            ${`session-${session.id}`}, 'running', 'system', 1, '', 'scripted-model',
            'medium', 'none', id, accepted_execution_snapshot -> 'mcpAccountBindings'
          from scheduled_task_runs where id = ${first.runId}`);
      }),
    ).rejects.toMatchObject({
      cause: { code: "42501", message: "MCP workspace account identity changed" },
    });
    expect((await pending()).map((update) => update.sourceId)).toEqual([first.runId, second.runId]);

    for (const [index, occurrence] of [first, second].entries()) {
      // A later reconnection must not lend the new generation to saved work.
      if (index === 1) {
        await shared.admin`update connections set status = 'active' where id = ${binding.connectionId}`;
      }
      const attemptId = crypto.randomUUID();
      const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (claim.action !== "claimed") throw new Error(`Scheduled claim: ${claim.action}`);
      expect(claim.turn.scheduledTaskRunId).toBe(occurrence.runId);
      expect(claim.turn.mcpAccountBindings).toEqual([binding]);
      expect(
        (
          await listSessionSystemUpdatesForTurn(client.db, workspaceId, session.id, claim.turn.id)
        ).map((update) => update.sourceId),
      ).toEqual([occurrence.runId]);
      for (const usePhase of ["credential_resolution", "provider_request"] as const) {
        const use = await resolveAcceptedConnectionUse(client.db, {
          accountId,
          workspaceId,
          sessionId: session.id,
          turnId: claim.turn.id,
          attemptId,
          executionGeneration: claim.turn.executionGeneration,
          physicalRequestId: crypto.randomUUID(),
          usePhase,
          serverId: binding.serverId,
          connectionId: binding.connectionId,
          providerDomain: binding.providerDomain,
          connectionKind: binding.kind,
          subjectScope: "workspace",
        });
        expect(use).toMatchObject({
          status: "denied",
          reason: index === 0 ? "connection_status_inactive" : "connection_generation_changed",
        });
      }
      await applySessionTurnSettlement(client.db, workspaceId, {
        sessionId: session.id,
        turnId: claim.turn.id,
        triggerEventId: claim.turn.triggerEventId,
        attemptId,
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        events: [],
      });
      expect((await pending()).map((update) => update.sourceId)).toEqual(
        index === 0 ? [second.runId] : [],
      );
    }
  });

  test("an accepted legacy schedule keeps scheduler provenance and no human", async () => {
    const grant = await fixture();
    const session = await createSession(client.db, sessionInput(grant));
    const scheduled = await addAcceptedScheduledOccurrence(grant, session.id, {
      name: UNATTRIBUTED_LEGACY_INITIATOR_SUBJECT_ID,
      context: { backfill: true },
    });
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("legacy schedule was not claimed");
    expect(claim.turn.initiator).toEqual({
      kind: "service",
      subjectId: "scheduler",
      label: "OpenGeni scheduler",
    });
    expect(claim.turn.initiatingHumanSubjectId).toBeNull();
    expect(claim.turn.initiatorContext).toMatchObject({ scheduledRunIds: [scheduled.runId] });
    expect(claim.turn.initiatorContext.backfill).toBeUndefined();
    expect(claim.turn.personalConnectionDelegations).toEqual([]);
  });

  test("scheduled occurrences freeze their accepted task's service name and context with no human", async () => {
    const grant = await fixture();
    const session = await createSession(client.db, sessionInput(grant));
    const scheduled = await addAcceptedScheduledOccurrence(grant, session.id, {
      name: "cloudgeni:drift",
      context: { job: "drift-42", automated: true },
    });
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("scheduled service occurrence was not claimed");
    expect(claim.turn.initiator).toEqual({ kind: "service", subjectId: "cloudgeni:drift" });
    expect(claim.turn.initiatorContext).toMatchObject({ job: "drift-42", automated: true });
    expect(claim.turn.initiatingHumanSubjectId).toBeNull();
    expect(claim.turn.scheduledTaskRunId).toBe(scheduled.runId);
  });

  test("uses a caller-preallocated UUID and rejects collisions", async () => {
    const grant = await fixture();
    const requestedSessionId = crypto.randomUUID();
    const first = await createSession(client.db, {
      ...sessionInput(grant),
      requestedSessionId,
    });
    expect(first.id).toBe(requestedSessionId);

    await expect(
      createSession(client.db, {
        ...sessionInput(grant),
        requestedSessionId,
      }),
    ).rejects.toBeInstanceOf(SessionIdConflictError);
  });

  test("requires an idempotency-key replay to retain its preallocated UUID", async () => {
    const grant = await fixture();
    const createIdempotencyKey = crypto.randomUUID();
    const requestedSessionId = crypto.randomUUID();
    const first = await createSessionWithIdempotencyKey(client.db, {
      ...sessionInput(grant),
      createIdempotencyKey,
      requestedSessionId,
    });
    expect(first.session.id).toBe(requestedSessionId);

    const replay = await createSessionWithIdempotencyKey(client.db, {
      ...sessionInput(grant),
      createIdempotencyKey,
      requestedSessionId,
    });
    expect(replay.created).toBe(false);
    expect(replay.session.id).toBe(requestedSessionId);

    await expect(
      createSessionWithIdempotencyKey(client.db, {
        ...sessionInput(grant),
        createIdempotencyKey,
        requestedSessionId: crypto.randomUUID(),
      }),
    ).rejects.toBeInstanceOf(SessionIdConflictError);
  });

  test("classifies a cross-workspace UUID collision without relying on RLS visibility", async () => {
    const owner = await fixture();
    const requester = await fixture();
    const requestedSessionId = crypto.randomUUID();
    await createSessionWithIdempotencyKey(client.db, {
      ...sessionInput(owner),
      createIdempotencyKey: crypto.randomUUID(),
      requestedSessionId,
    });

    await expect(
      createSessionWithIdempotencyKey(client.db, {
        ...sessionInput(requester),
        createIdempotencyKey: crypto.randomUUID(),
        requestedSessionId,
      }),
    ).rejects.toBeInstanceOf(SessionIdConflictError);
  });

  test("initial-turn repair uses the frozen session creator, not the retrying caller", async () => {
    const grant = await fixture();
    const idempotencyKey = crypto.randomUUID();
    const winningDelegations = [
      {
        serverId: "linear",
        connectionId: crypto.randomUUID(),
        ownerSubjectId: grant.subjectId,
        providerDomain: "linear.app",
        kind: "oauth2" as const,
      },
    ];
    await seedSenderConnections(
      shared.admin,
      { accountId: grant.accountId, workspaceId: grant.workspaceId! },
      winningDelegations,
    );
    const first = await createSessionWithIdempotencyKey(client.db, {
      ...sessionInput(grant),
      personalConnectionDelegations: winningDelegations,
      createIdempotencyKey: idempotencyKey,
    });
    expect(first.created).toBe(true);

    const retry = await createSessionWithIdempotencyKey(client.db, {
      ...sessionInput(grant),
      createdBy: { kind: "subject", subjectId: "user:different-retry" },
      personalConnectionDelegations: [
        {
          ...winningDelegations[0]!,
          connectionId: crypto.randomUUID(),
        },
      ],
      createIdempotencyKey: idempotencyKey,
    });
    expect(retry.created).toBe(false);
    expect(retry.session.createdBy).toEqual({
      kind: "subject",
      subjectId: grant.subjectId,
      label: "Creator",
    });

    const started = await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: retry.session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    expect(started.turn?.initiator).toEqual(retry.session.createdBy);
    const userMessageEvent = started.events.find((event) => event.type === "user.message");
    const queuedEvent = started.events.find((event) => event.type === "turn.queued");
    if (!userMessageEvent) throw new Error("missing initial user.message event");
    if (!queuedEvent) throw new Error("missing initial turn.queued event");
    expect((userMessageEvent.payload as Record<string, unknown>).initiator).toEqual(
      retry.session.createdBy,
    );
    expect((queuedEvent.payload as Record<string, unknown>).initiator).toEqual(
      retry.session.createdBy,
    );
    expect(
      await getSessionTurnPersonalConnectionDelegations(
        client.db,
        grant.workspaceId!,
        retry.session.id,
        started.turn!.id,
      ),
    ).toEqual(winningDelegations);
  });

  test("initial-turn repair uses the winning create model context, not the retrying caller", async () => {
    const grant = await fixture();
    const idempotencyKey = crypto.randomUUID();
    const first = await createSessionWithIdempotencyKey(client.db, {
      ...sessionInput(grant),
      initialModelContext: "Use the winning host context.",
      createIdempotencyKey: idempotencyKey,
    });
    expect(first.created).toBe(true);

    const retry = await createSessionWithIdempotencyKey(client.db, {
      ...sessionInput(grant),
      initialModelContext: "This retry must never replace the winner.",
      createIdempotencyKey: idempotencyKey,
    });
    expect(retry.created).toBe(false);

    const started = await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: retry.session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    if (!started.turn) throw new Error("initial turn was not created");
    const [frozenTurn] = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({ modelContext: schema.sessionTurns.modelContext })
        .from(schema.sessionTurns)
        .where(eq(schema.sessionTurns.id, started.turn!.id)),
    );
    expect(frozenTurn?.modelContext).toBe("Use the winning host context.");
    const userMessageEvent = started.events.find((event) => event.type === "user.message");
    if (!userMessageEvent) throw new Error("visible user event was not created");
    expect(userMessageEvent.payload).toMatchObject({
      modelContext: "Use the winning host context.",
    });
  });

  test("Send and Steer capture their actor; another person's queue Edit becomes their own message", async () => {
    const grant = await fixture();
    const session = await createSession(client.db, sessionInput(grant));
    const sender = "user:sender";
    const editor = "user:editor";

    const originalDelegations = [
      {
        serverId: "linear",
        connectionId: crypto.randomUUID(),
        ownerSubjectId: sender,
        providerDomain: "linear.app",
        kind: "oauth2" as const,
      },
    ];
    await seedSenderConnections(
      shared.admin,
      { accountId: grant.accountId, workspaceId: grant.workspaceId! },
      originalDelegations,
    );
    const sent = await withWorkspaceSubjectRls(client.db, grant.workspaceId!, sender, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          subjectId: sender,
          subjectLabel: "Sender",
          actor: { type: "human", subjectId: sender },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "queued work",
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
          personalConnectionDelegations: originalDelegations,
        }),
      ),
    );
    const original = await getSessionTurn(client.db, grant.workspaceId!, sent.turnId);
    expect(original?.initiator).toEqual({
      kind: "subject",
      subjectId: sender,
      label: "Sender",
    });

    const edited = await withWorkspaceSubjectRls(client.db, grant.workspaceId!, editor, (db) =>
      db.transaction((tx) =>
        editQueuedTurnInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          turnId: sent.turnId,
          subjectId: editor,
          expectedTurnVersion: 1,
          expectedDraftRevision: 0,
          replaceDraft: false,
          actor: { type: "human", subjectId: editor },
          operationKey: crypto.randomUUID(),
        }),
      ),
    );
    const savedEdit = await withWorkspaceSubjectRls(client.db, grant.workspaceId!, editor, (db) =>
      db.transaction((tx) =>
        saveComposerDraftInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          subjectId: editor,
          expectedRevision: edited.draft.revision,
          text: "edited queued work",
          resources: [],
          model: "scripted-model",
          reasoningEffort: "low",
          latencyMode: "standard",
        }),
      ),
    );
    const resubmitted = await withWorkspaceSubjectRls(client.db, grant.workspaceId!, editor, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          subjectId: editor,
          subjectLabel: "Editor",
          actor: { type: "human", subjectId: editor },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          expectedDraftRevision: savedEdit.revision,
          text: savedEdit.text,
          resources: [],
          model: "scripted-model",
          reasoningEffort: "low",
          reasoningEffortFallback: "low",
          source: "user",
          personalConnectionDelegations: [],
        }),
      ),
    );
    // The sender's own accounts never run another person's words: the edit
    // is the editor's message, with the editor's accounts (here none).
    expect(
      await getSessionTurnPersonalConnectionDelegations(
        client.db,
        grant.workspaceId!,
        session.id,
        resubmitted.turnId,
      ),
    ).toEqual([]);
    expect(
      (await getSessionTurn(client.db, grant.workspaceId!, resubmitted.turnId))?.initiator,
    ).toEqual({ kind: "subject", subjectId: editor, label: "Editor" });
    // A new acceptance, so it names no edit source to copy (0716).
    expect(
      (await getSessionTurn(client.db, grant.workspaceId!, resubmitted.turnId))?.lineage,
    ).toEqual({ actor: "human" });
    expect((await getSessionTurn(client.db, grant.workspaceId!, sent.turnId))?.lineage).toEqual({
      actor: "human",
    });

    const steerSource = await withWorkspaceSubjectRls(client.db, grant.workspaceId!, sender, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          subjectId: sender,
          subjectLabel: "Sender",
          actor: { type: "human", subjectId: sender },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "draft to steer",
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
    );
    if (!resubmitted.draft) throw new Error("editor composer draft was not rotated after resubmit");
    const editorDraftRevision = resubmitted.draft.revision;
    const steerDraft = await withWorkspaceSubjectRls(client.db, grant.workspaceId!, editor, (db) =>
      db.transaction((tx) =>
        editQueuedTurnInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          turnId: steerSource.turnId,
          subjectId: editor,
          expectedTurnVersion: 1,
          expectedDraftRevision: editorDraftRevision,
          replaceDraft: false,
          actor: { type: "human", subjectId: editor },
          operationKey: crypto.randomUUID(),
        }),
      ),
    );
    const steered = await withWorkspaceSubjectRls(client.db, grant.workspaceId!, editor, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          subjectId: editor,
          subjectLabel: "Editor",
          actor: { type: "human", subjectId: editor },
          operationKey: crypto.randomUUID(),
          delivery: "steer",
          expectedDraftRevision: steerDraft.draft.revision,
          text: steerDraft.draft.text,
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
    );
    expect(
      (await getSessionTurn(client.db, grant.workspaceId!, steered.turnId))?.initiator,
    ).toEqual({ kind: "subject", subjectId: editor, label: "Editor" });
    expect((await getSessionTurn(client.db, grant.workspaceId!, steered.turnId))?.lineage).toEqual({
      actor: "human",
    });
  });

  describe("usage records of a large initiator context", () => {
    const agentHop = () => ({
      kind: "agent",
      sessionId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
    });
    const agentHops = Array.from({ length: 32 }, agentHop);
    const serviceHops = Array.from({ length: 32 }, () => ({
      kind: "service",
      sessionId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      initiator: { kind: "service", subjectId: "internal-update", label: "Internal update" },
      context: { updateIds: [crypto.randomUUID()] },
    }));
    const updateIds = Array.from({ length: 105 }, () => crypto.randomUUID());
    const initiator = { kind: "subject" as const, subjectId: "user:person", label: "Åse Ærlig" };

    async function record(context: Record<string, unknown>, label = initiator.label) {
      const grant = await fixture();
      const idempotencyKey = crypto.randomUUID();
      await recordUsageEvent(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        eventType: "agent_run.created",
        quantity: 1,
        unit: "run",
        initiator: { ...initiator, label },
        initiatorContext: context,
        idempotencyKey,
      });
      const [row] = await shared.admin<
        { initiator_subject_id: string; context: Record<string, any>; bytes: number }[]
      >`
        select initiator_subject_id, initiator_context as context,
          octet_length(initiator_context::text) as bytes
        from usage_events where idempotency_key = ${idempotencyKey}`;
      return row!;
    }

    test("a long agent chain keeps who is responsible, the first hop and the nearest ones", async () => {
      const row = await record({
        credentialRestriction: "developer_setup",
        updateIds: updateIds.slice(0, 1),
        via: agentHops,
      });
      expect(row.initiator_subject_id).toBe(initiator.subjectId);
      expect(row.context).toMatchObject({
        label: initiator.label,
        credentialRestriction: "developer_setup",
        contextTruncated: true,
        viaTruncated: true,
      });
      const via = row.context.via;
      expect(via[0]).toEqual(agentHops[0]);
      expect(via.slice(1)).toEqual(agentHops.slice(-(via.length - 1)));
      // As many hops as fit: one more (199 bytes with its separator) would not.
      expect(row.bytes).toBeGreaterThan(4096 - 200);
    });

    test("hops of internal turns are shortened to who and where", async () => {
      const { context: _first, ...first } = serviceHops[0]!;
      const { context: _last, ...last } = serviceHops.at(-1)!;
      const row = await record({ via: serviceHops });
      expect(row.context.via[0]).toEqual(first);
      expect(row.context.via.at(-1)).toEqual(last);
    });

    test("a large update batch gives way to the whole chain", async () => {
      const row = await record({ updateIds, via: agentHops.slice(0, 5) });
      expect(row.context).toEqual({
        label: initiator.label,
        contextTruncated: true,
        via: agentHops.slice(0, 5),
      });
    });

    test("large host keys give way to the ends of the chain, smaller ones stay", async () => {
      const row = await record({
        occurrenceId: "run-42",
        notes: "x".repeat(3900),
        via: agentHops.slice(0, 3),
      });
      expect(row.context).toEqual({
        label: initiator.label,
        occurrenceId: "run-42",
        contextTruncated: true,
        via: agentHops.slice(0, 3),
      });
    });

    test("numbers count at the length PostgreSQL prints them", async () => {
      // JavaScript writes 1e21 as `1e+21`; jsonb stores and prints all 22 digits.
      const row = await record({ occurrenceId: "run-42", samples: Array(300).fill(1e21) });
      expect(row.context).toEqual({
        label: initiator.label,
        occurrenceId: "run-42",
        contextTruncated: true,
      });
    });

    test("a context with numbers in exponent form is kept whole up to PostgreSQL's own limit", async () => {
      const at = (size: number) => ({
        samples: [1e21, -1.25e25, 1.5e-7, -2.5e-10, 5e-324, 1.7976931348623157e308, 0.5, -3],
        notes: "x".repeat(size),
      });
      const base = await record(at(1));
      expect(base.context).toEqual({ ...at(1), label: initiator.label });
      const whole = await record(at(4096 - base.bytes + 1));
      expect(whole.bytes).toBe(4096);
      expect(whole.context).not.toHaveProperty("contextTruncated");
      const over = await record(at(4096 - base.bytes + 2));
      expect(over.context).toMatchObject({ contextTruncated: true, samples: at(1).samples });
      expect(over.context).not.toHaveProperty("notes");
    });

    test("an oversized host value under a billing key gives way, the others stay", async () => {
      const attribution = { kind: "human", initiatingHumanSubjectId: "user:owner" };
      for (const model of ["x".repeat(4070), Array(300).fill(1e21)]) {
        const row = await record({ model, creditDebitAttribution: attribution, note: "short" });
        expect(row.context).toEqual({
          label: initiator.label,
          creditDebitAttribution: attribution,
          contextTruncated: true,
        });
      }
    });

    test("any label is recorded", async () => {
      const row = await record({ via: agentHops }, "🧱".repeat(3000));
      expect(row.context.label).toBe("🧱".repeat(256));
      expect(row.context.via.length).toBeGreaterThan(2);
    });

    test("a context is kept whole up to PostgreSQL's own limit", async () => {
      const at = (size: number) => ({
        nested: { quote: '"a:b,c"', list: [1, 2, { ø: null }] },
        notes: "x".repeat(size),
      });
      const base = await record(at(1));
      const whole = await record(at(4096 - base.bytes + 1));
      expect(whole.bytes).toBe(4096);
      expect(whole.context).toEqual({ ...at(4096 - base.bytes + 1), label: initiator.label });
      const over = await record(at(4096 - base.bytes + 2));
      expect(over.context).toMatchObject({ contextTruncated: true, nested: at(1).nested });
      expect(over.context).not.toHaveProperty("notes");
    });

    test("a message whose sender has a long chain is accepted; its turn keeps the whole chain", async () => {
      const grant = await fixture();
      const session = await createSession(client.db, sessionInput(grant));
      const sent = await withWorkspaceSubjectRls(
        client.db,
        grant.workspaceId!,
        grant.subjectId,
        (db) =>
          db.transaction((tx) =>
            submitHumanPromptInTransaction(tx as unknown as typeof db, {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId!,
              sessionId: session.id,
              subjectId: grant.subjectId,
              actor: {
                type: "service",
                subjectId: "host:relay",
                subjectLabel: "Relay",
                context: { via: agentHops },
              },
              operationKey: crypto.randomUUID(),
              delivery: "send",
              text: "work",
              resources: [],
              reasoningEffortFallback: "low",
              source: "api",
              recordAgentRunUsage: true,
            }),
          ),
      );
      const turn = await getSessionTurn(client.db, grant.workspaceId!, sent.turnId);
      expect(turn?.initiatorContext.via).toEqual(agentHops);
      const usage = await shared.admin`
        select 1 from usage_events where turn_id = ${sent.turnId} and event_type = 'agent_run.created'`;
      expect(usage).toHaveLength(1);
    });
  });

  test("freezes a trusted service command separately from its authorizing subject", async () => {
    const grant = await fixture();
    const session = await createSession(client.db, sessionInput(grant));
    const authorizationSubject = "host:automation-gateway";

    const submitted = await withWorkspaceSubjectRls(
      client.db,
      grant.workspaceId!,
      authorizationSubject,
      (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sessionId: session.id,
            subjectId: authorizationSubject,
            actor: {
              type: "service",
              subjectId: "external-scheduler",
              subjectLabel: "External scheduler",
              context: {
                occurrenceId: "occurrence-42",
                trigger: "cron",
              },
            },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "Run the scheduled check",
            resources: [],
            reasoningEffortFallback: "low",
            source: "api",
          }),
        ),
    );

    const turn = await getSessionTurn(client.db, grant.workspaceId!, submitted.turnId);
    expect(turn?.initiator).toEqual({
      kind: "service",
      subjectId: "external-scheduler",
      label: "External scheduler",
    });
    expect(turn?.initiatorContext).toEqual({
      occurrenceId: "occurrence-42",
      trigger: "cron",
      label: "External scheduler",
    });
    expect(turn?.initiator.subjectId).not.toBe(authorizationSubject);
    const [stored] =
      await shared.admin`select initiating_human_subject_id from session_turns where id = ${submitted.turnId}`;
    expect(stored?.initiating_human_subject_id).toBeNull();
  });

  test("the database rejects mutation of a persisted initiator", async () => {
    const grant = await fixture();
    const session = await createSession(client.db, sessionInput(grant));
    const started = await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    if (!started.turn) throw new Error("missing initialized turn");
    const startedTurnId = started.turn.id;
    let mutationError: unknown;
    try {
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db
          .update(schema.sessionTurns)
          .set({ initiatorSubjectId: "user:rewritten" })
          .where(eq(schema.sessionTurns.id, startedTurnId)),
      );
    } catch (error) {
      mutationError = error;
    }
    expect(mutationError).toBeInstanceOf(Error);
    expect((mutationError as Error & { cause?: { message?: string } }).cause?.message).toContain(
      "session turn initiator is immutable",
    );
  });

  test("agent work keeps its causal claim separate while service batches stay explicit", async () => {
    const grant = await fixture();
    const sourceSubjectId = `user:steer-caller-${crypto.randomUUID()}`;
    await grantWorkspaceAccess(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      subjectId: sourceSubjectId,
      permissions: ["sessions:create", "sessions:read", "sessions:control"],
    });
    const sourceGrant = {
      ...grant,
      subjectId: sourceSubjectId,
      subjectLabel: "Steer caller",
    };
    const sourceDelegations = [
      {
        serverId: "linear",
        connectionId: crypto.randomUUID(),
        ownerSubjectId: sourceGrant.subjectId,
        providerDomain: "linear.app",
        kind: "oauth2" as const,
      },
    ];
    await seedSenderConnections(
      shared.admin,
      { accountId: grant.accountId, workspaceId: grant.workspaceId! },
      sourceDelegations,
    );
    const source = await createSession(client.db, {
      ...sessionInput(sourceGrant),
      personalConnectionDelegations: sourceDelegations,
    });
    const sourceStart = await initializeSessionStartAtomically(client.db, {
      accountId: sourceGrant.accountId,
      workspaceId: sourceGrant.workspaceId!,
      sessionId: source.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    if (!sourceStart.turn) throw new Error("missing source turn");
    const sourceTurn = sourceStart.turn;
    const callerAttemptId = crypto.randomUUID();
    const inherited = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      frozenInitiatorForCommandActor(db as typeof client.db, grant.workspaceId!, {
        type: "agent_attempt",
        sessionId: source.id,
        turnId: sourceTurn.id,
        attemptId: callerAttemptId,
        executionGeneration: 1,
      }),
    );
    expect(inherited.initiator).toEqual(sourceTurn.initiator);
    expect(inherited.context.via).toEqual([
      {
        kind: "agent",
        sessionId: source.id,
        turnId: sourceTurn.id,
        attemptId: callerAttemptId,
        executionGeneration: 1,
      },
    ]);

    const steeredTarget = await createSession(client.db, sessionInput(grant));
    const targetStart = await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: steeredTarget.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    if (!targetStart.turn) throw new Error("missing target turn");
    const targetAttemptId = crypto.randomUUID();
    const targetClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: steeredTarget.id,
      workflowId: `session-${steeredTarget.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: targetAttemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (targetClaim.action !== "claimed") throw new Error("target turn was not claimed");
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: steeredTarget.id,
      turnId: targetClaim.turn.id,
      triggerEventId: targetClaim.turn.triggerEventId,
      attemptId: targetAttemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });

    const steerUpdate = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: steeredTarget.id,
      kind: "agent_steer_instruction",
      classification: "action_required",
      sourceId: source.id,
      dedupeKey: crypto.randomUUID(),
      summary: "Change direction",
      payload: {
        type: "agent_steer_instruction",
        instruction: "Change direction",
        operationId: crypto.randomUUID(),
      },
      lineage: {
        callerSessionId: source.id,
        callerTurnId: sourceTurn.id,
        callerAttemptId,
        callerExecutionGeneration: 1,
      },
      personalConnectionDelegations: sourceDelegations,
    });
    if (!steerUpdate.added) throw new Error(`failed to add Steer: ${steerUpdate.reason}`);
    const coalescedGoal = await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: steeredTarget.id,
      text: "Goal that must not override Steer",
      createdBy: "api",
    });
    const goalUpdate = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: steeredTarget.id,
      kind: "goal_continuation",
      classification: "info",
      sourceId: coalescedGoal.id,
      dedupeKey: crypto.randomUUID(),
      summary: "Coalesced goal continuation",
      payload: {
        type: "goal_continuation",
        goalId: coalescedGoal.id,
        goalVersion: coalescedGoal.version,
        autoContinuation: 1,
        prompt: "Continue goal",
        policy: { model: "must-not-win-over-steer" },
      },
      lineage: {
        goalId: coalescedGoal.id,
        causalTurnId: targetClaim.turn.id,
      },
      personalConnectionDelegations: [],
    });
    if (!goalUpdate.added) throw new Error(`failed to add goal: ${goalUpdate.reason}`);
    const childUpdate = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: steeredTarget.id,
      kind: "child_terminal_result",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: crypto.randomUUID(),
      summary: "Coalesced machine notice",
      payload: {
        type: "child_terminal_result",
        childSessionId: source.id,
        status: "idle",
      },
      lineage: {
        parentSessionId: steeredTarget.id,
        parentTurnId: targetClaim.turn.id,
        childSessionId: source.id,
      },
      personalConnectionDelegations: [],
    });
    if (!childUpdate.added) throw new Error(`failed to add child result: ${childUpdate.reason}`);
    const steerAttemptId = crypto.randomUUID();
    const steeredClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: steeredTarget.id,
      workflowId: `session-${steeredTarget.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: steerAttemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(steeredClaim.action).toBe("claimed");
    if (steeredClaim.action !== "claimed") throw new Error("Agent Steer was not claimed");
    expect(steeredClaim.turn.initiator).toEqual(sourceTurn.initiator);
    expect(steeredClaim.turn.source).toBe("system");
    expect(steeredClaim.turn.model).toBe("scripted-model");
    expect(steeredClaim.turn.initiatingHumanSubjectId).toBe(sourceGrant.subjectId);
    expect(steeredClaim.turn.personalConnectionDelegations).toEqual(sourceDelegations);
    // Another agent's Steer is a new request that entered through an agent.
    expect(await turnSurface(steeredClaim.turn.id)).toBe("agent");
    expect(
      (
        await listSessionSystemUpdatesForTurn(
          client.db,
          grant.workspaceId!,
          steeredTarget.id,
          steeredClaim.turn.id,
        )
      ).map((update) => update.id),
    ).toEqual([steerUpdate.update.id]);
    expect(
      (
        await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, steeredTarget.id)
      ).map((update) => update.id),
    ).toEqual([childUpdate.update.id]);

    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: steeredTarget.id,
      turnId: steeredClaim.turn.id,
      triggerEventId: steeredClaim.turn.triggerEventId,
      attemptId: steerAttemptId,
      turnStatus: "completed",
      sessionStatus: "queued",
      activeTurnId: null,
      events: [],
    });
    const causalClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: steeredTarget.id,
      workflowId: `session-${steeredTarget.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (causalClaim.action !== "claimed") throw new Error("causal target batch was not claimed");
    expect(causalClaim.turn.initiatingHumanSubjectId).toBe(grant.subjectId);
    expect(causalClaim.turn.model).toBe("scripted-model");
    expect(
      (
        await listSessionSystemUpdatesForTurn(
          client.db,
          grant.workspaceId!,
          steeredTarget.id,
          causalClaim.turn.id,
        )
      ).map((update) => update.id),
    ).toEqual([childUpdate.update.id]);

    const malformedTarget = await createSession(client.db, sessionInput(grant));
    const malformedStart = await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: malformedTarget.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    if (!malformedStart.turn) throw new Error("missing malformed target turn");
    const malformedInitialAttemptId = crypto.randomUUID();
    const malformedInitialClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: malformedTarget.id,
      workflowId: `session-${malformedTarget.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: malformedInitialAttemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (malformedInitialClaim.action !== "claimed") {
      throw new Error("malformed target turn was not claimed");
    }
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: malformedTarget.id,
      turnId: malformedInitialClaim.turn.id,
      triggerEventId: malformedInitialClaim.turn.triggerEventId,
      attemptId: malformedInitialAttemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });
    const malformedSteer = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: malformedTarget.id,
      kind: "agent_steer_instruction",
      classification: "action_required",
      sourceId: source.id,
      dedupeKey: crypto.randomUUID(),
      summary: "Malformed legacy steer",
      payload: {
        type: "agent_steer_instruction",
        instruction: "Malformed legacy steer",
        operationId: crypto.randomUUID(),
      },
      lineage: {
        callerSessionId: source.id,
        callerTurnId: sourceTurn.id,
        // A partial historical tuple must remain isolated and fall back to the
        // service principal instead of borrowing the referenced turn.
      },
    });
    if (!malformedSteer.added) {
      throw new Error(`failed to add malformed Steer: ${malformedSteer.reason}`);
    }
    const malformedChild = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: malformedTarget.id,
      kind: "child_terminal_result",
      classification: "info",
      sourceId: source.id,
      dedupeKey: crypto.randomUUID(),
      summary: "Child result with human authority",
      payload: {
        type: "child_terminal_result",
        childSessionId: source.id,
        status: "idle",
      },
      lineage: {
        parentSessionId: malformedTarget.id,
        parentTurnId: malformedInitialClaim.turn.id,
        childSessionId: source.id,
      },
    });
    if (!malformedChild.added) {
      throw new Error(`failed to add malformed-target child: ${malformedChild.reason}`);
    }
    const malformedClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: malformedTarget.id,
      workflowId: `session-${malformedTarget.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(malformedClaim.action).toBe("claimed");
    if (malformedClaim.action !== "claimed") throw new Error("Malformed Steer was not claimed");
    expect(malformedClaim.turn.initiator).toEqual({
      kind: "service",
      subjectId: "internal-update",
      label: "Opengeni internal update",
    });
    expect(malformedClaim.turn.initiatorContext.provenanceError).toBe(
      "agent_steer_lineage_incomplete",
    );
    expect(malformedClaim.turn.initiatingHumanSubjectId).toBeNull();
    expect(malformedClaim.turn.personalConnectionDelegations).toEqual([]);
    expect(
      (
        await listSessionSystemUpdatesForTurn(
          client.db,
          grant.workspaceId!,
          malformedTarget.id,
          malformedClaim.turn.id,
        )
      ).map((update) => update.id),
    ).toEqual([malformedSteer.update.id]);
    expect(
      (
        await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, malformedTarget.id)
      ).map((update) => update.id),
    ).toEqual([malformedChild.update.id]);

    const scheduledTarget = await createSession(client.db, {
      ...sessionInput(grant),
      createdBy: { kind: "service", subjectId: "scheduler" },
    });
    const { taskId: scheduledTaskId, runId: scheduledRunId } = await addAcceptedScheduledOccurrence(
      grant,
      scheduledTarget.id,
    );
    const scheduledClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: scheduledTarget.id,
      workflowId: `session-${scheduledTarget.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(scheduledClaim.action).toBe("claimed");
    if (scheduledClaim.action !== "claimed") throw new Error("Scheduled turn was not claimed");
    expect(scheduledClaim.turn.initiator).toEqual({
      kind: "service",
      subjectId: "scheduler",
      label: "OpenGeni scheduler",
    });
    expect(scheduledClaim.turn.initiatingHumanSubjectId).toBeNull();
    expect(scheduledClaim.turn.scheduledTaskRunId).toBe(scheduledRunId);
    // A scheduled occurrence keeps origin `system` but records its own surface.
    expect(scheduledClaim.turn.source).toBe("system");
    expect(await turnSurface(scheduledClaim.turn.id)).toBe("scheduled");
    expect(scheduledClaim.turn.initiatorContext.scheduledRunIds).toEqual([scheduledRunId]);
    const [scheduledHistory] = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({ item: schema.sessionHistoryItems.item })
        .from(schema.sessionHistoryItems)
        .where(eq(schema.sessionHistoryItems.turnId, scheduledClaim.turn.id)),
    );
    expect(scheduledHistory?.item).toMatchObject({ type: "message", role: "user" });
    const scheduledHistoryContent = scheduledHistory?.item.content;
    if (typeof scheduledHistoryContent !== "string") {
      throw new Error("Scheduled occurrence history item has no text content");
    }
    expect(scheduledHistoryContent).toContain("[Opengeni scheduled task occurrence]");
    expect(scheduledHistoryContent).toContain(`Scheduled task ID: ${scheduledTaskId}`);
    expect(scheduledHistoryContent).toContain(`Scheduled task run ID: ${scheduledRunId}`);
    expect(scheduledHistoryContent).toContain("Instructions:\nScheduled work");

    const attachedTarget = await createSession(client.db, sessionInput(grant));
    const sender = "user:scheduled-attachment-sender";
    const sent = await withWorkspaceSubjectRls(client.db, grant.workspaceId!, sender, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: attachedTarget.id,
          subjectId: sender,
          subjectLabel: "Scheduled attachment sender",
          actor: { type: "human", subjectId: sender },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "Keep this human task authoritative.",
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
    );
    await addAcceptedScheduledOccurrence(grant, attachedTarget.id);
    const attachedClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: attachedTarget.id,
      workflowId: `session-${attachedTarget.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(attachedClaim.action).toBe("claimed");
    if (attachedClaim.action !== "claimed") {
      throw new Error("Human turn with an attached scheduled occurrence was not claimed");
    }
    expect(attachedClaim.turn.id).toBe(sent.turnId);
    expect(attachedClaim.turn.initiator).toEqual({
      kind: "subject",
      subjectId: sender,
      label: "Scheduled attachment sender",
    });
    expect(attachedClaim.turn.scheduledTaskRunId).toBeNull();
    const attachedHistory = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({ item: schema.sessionHistoryItems.item })
        .from(schema.sessionHistoryItems)
        .where(eq(schema.sessionHistoryItems.turnId, attachedClaim.turn.id))
        .orderBy(schema.sessionHistoryItems.position),
    );
    // A captured schedule keeps its explicit service lane (0608): it never
    // joins the human request and stays pending for its own scheduled turn.
    expect(attachedHistory.map(({ item }) => item.role)).toEqual(["user"]);
    expect(attachedHistory[0]?.item.content).toEqual([
      // The model is told which member sent the human message.
      {
        type: "input_text",
        text: renderMessageSentAtForModel(
          attachedClaim.turn.createdAt,
          "Scheduled attachment sender",
        ),
      },
      { type: "input_text", text: "Keep this human task authoritative." },
    ]);
    const attachedContent = attachedHistory[0]?.item.content as { text: string }[] | undefined;
    expect(String(attachedContent?.[0]?.text)).toEndWith(" by Scheduled attachment sender]");
    expect(
      await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, attachedTarget.id),
    ).toMatchObject([{ state: "pending" }]);

    const mixedTarget = await createSession(client.db, sessionInput(grant));
    const goal = await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: mixedTarget.id,
      text: "Keep going",
      createdBy: "api",
    });
    await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: mixedTarget.id,
      kind: "goal_continuation",
      classification: "info",
      sourceId: goal.id,
      dedupeKey: crypto.randomUUID(),
      summary: "Continue goal",
      payload: {
        type: "goal_continuation",
        goalId: goal.id,
        goalVersion: goal.version,
        autoContinuation: 1,
        prompt: "Continue goal",
        policy: { model: "goal-routed-model", reasoningEffort: "high" },
      },
    });
    await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: mixedTarget.id,
      kind: "agent_message",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: crypto.randomUUID(),
      summary: "Ordinary machine notice",
      payload: {
        type: "agent_message",
        text: "Ordinary machine notice",
        operationId: crypto.randomUUID(),
      },
    });
    const mixedClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: mixedTarget.id,
      workflowId: `session-${mixedTarget.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(mixedClaim.action).toBe("claimed");
    if (mixedClaim.action !== "claimed") throw new Error("Mixed service batch was not claimed");
    expect(mixedClaim.turn.initiator).toEqual({
      kind: "service",
      subjectId: "goal-continuation",
      label: "Opengeni goal continuation",
    });
    // An old message without caller lineage must not borrow the goal's human.
    expect(
      await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, mixedTarget.id),
    ).toMatchObject([{ kind: "agent_message", state: "pending" }]);
    expect(mixedClaim.turn.source).toBe("goal");
    expect(mixedClaim.turn.model).toBe("goal-routed-model");
    expect(mixedClaim.turn.reasoningEffort).toBe("high");
  });

  test("Agent Steer and ordinary machine inputs split when their frozen personal authority differs", async () => {
    const grant = await fixture();
    const steerDelegations = [
      {
        serverId: "linear",
        connectionId: crypto.randomUUID(),
        ownerSubjectId: grant.subjectId,
        providerDomain: "linear.app",
        kind: "oauth2" as const,
      },
    ];
    await seedSenderConnections(
      shared.admin,
      { accountId: grant.accountId, workspaceId: grant.workspaceId! },
      steerDelegations,
    );
    const noticeDelegations = [
      {
        serverId: "github",
        connectionId: crypto.randomUUID(),
        ownerSubjectId: "user:other-authority",
        providerDomain: "github.com",
        kind: "oauth2" as const,
      },
    ];
    await seedSenderConnections(
      shared.admin,
      { accountId: grant.accountId, workspaceId: grant.workspaceId! },
      noticeDelegations,
    );
    const source = await createSession(client.db, {
      ...sessionInput(grant),
      personalConnectionDelegations: steerDelegations,
    });
    const sourceStart = await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: source.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    if (!sourceStart.turn) throw new Error("missing Steer source turn");

    const target = await createSession(client.db, sessionInput(grant));
    const steer = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: target.id,
      kind: "agent_steer_instruction",
      classification: "action_required",
      sourceId: source.id,
      dedupeKey: crypto.randomUUID(),
      summary: "Use the Steer authority",
      payload: {
        type: "agent_steer_instruction",
        instruction: "Use the Steer authority",
        operationId: crypto.randomUUID(),
      },
      lineage: {
        connectionAuthoritySubjectId: grant.subjectId,
        callerSessionId: source.id,
        callerTurnId: sourceStart.turn.id,
        callerAttemptId: crypto.randomUUID(),
        callerExecutionGeneration: sourceStart.turn.executionGeneration,
      },
      personalConnectionDelegations: steerDelegations,
    });
    if (!steer.added) throw new Error(`failed to add Steer: ${steer.reason}`);
    const notice = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: target.id,
      kind: "agent_message",
      classification: "info",
      sourceId: "other-authority-notice",
      dedupeKey: crypto.randomUUID(),
      summary: "Use the notice authority later",
      payload: {
        type: "agent_message",
        text: "Use the notice authority later",
        operationId: crypto.randomUUID(),
      },
      lineage: await connectionLineage(grant, noticeDelegations),
      personalConnectionDelegations: noticeDelegations,
    });
    if (!notice.added) throw new Error(`failed to add notice: ${notice.reason}`);

    const steerAttemptId = crypto.randomUUID();
    const steerClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: target.id,
      workflowId: `session-${target.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: steerAttemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (steerClaim.action !== "claimed") throw new Error("Steer batch was not claimed");
    expect(steerClaim.turn.personalConnectionDelegations).toEqual(steerDelegations);
    expect(
      (
        await listSessionSystemUpdatesForTurn(
          client.db,
          grant.workspaceId!,
          target.id,
          steerClaim.turn.id,
        )
      ).map((update) => update.id),
    ).toEqual([steer.update.id]);
    expect(
      (await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, target.id)).map(
        (update) => update.id,
      ),
    ).toEqual([notice.update.id]);

    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: target.id,
      turnId: steerClaim.turn.id,
      triggerEventId: steerClaim.turn.triggerEventId,
      attemptId: steerAttemptId,
      turnStatus: "completed",
      sessionStatus: "queued",
      activeTurnId: null,
      events: [],
    });

    const noticeClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: target.id,
      workflowId: `session-${target.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (noticeClaim.action !== "claimed") throw new Error("notice batch was not claimed");
    expect(noticeClaim.turn.personalConnectionDelegations).toEqual(noticeDelegations);
    expect(
      (
        await listSessionSystemUpdatesForTurn(
          client.db,
          grant.workspaceId!,
          target.id,
          noticeClaim.turn.id,
        )
      ).map((update) => update.id),
    ).toEqual([notice.update.id]);
  });

  test("ordinary machine inputs batch only across the same frozen personal authority", async () => {
    const grant = await fixture();
    const target = await createSession(client.db, sessionInput(grant));
    const firstDelegations = [
      {
        serverId: "linear",
        connectionId: crypto.randomUUID(),
        ownerSubjectId: grant.subjectId,
        providerDomain: "linear.app",
        kind: "oauth2" as const,
      },
    ];
    await seedSenderConnections(
      shared.admin,
      { accountId: grant.accountId, workspaceId: grant.workspaceId! },
      firstDelegations,
    );
    const secondDelegations = [
      {
        serverId: "github",
        connectionId: crypto.randomUUID(),
        ownerSubjectId: grant.subjectId,
        providerDomain: "github.com",
        kind: "oauth2" as const,
      },
    ];
    await seedSenderConnections(
      shared.admin,
      { accountId: grant.accountId, workspaceId: grant.workspaceId! },
      secondDelegations,
    );
    const lineages = new Map<string, Awaited<ReturnType<typeof connectionLineage>>>();
    const addNotice = async (
      text: string,
      personalConnectionDelegations: typeof firstDelegations,
    ) => {
      const key = JSON.stringify(personalConnectionDelegations);
      let lineage = lineages.get(key);
      if (!lineage) {
        lineage = await connectionLineage(grant, personalConnectionDelegations);
        lineages.set(key, lineage);
      }
      const result = await addSessionSystemUpdate(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: target.id,
        kind: "agent_message",
        classification: "info",
        sourceId: `source-${text}`,
        dedupeKey: crypto.randomUUID(),
        summary: text,
        payload: {
          type: "agent_message",
          text,
          operationId: crypto.randomUUID(),
        },
        lineage,
        personalConnectionDelegations,
      });
      if (!result.added) throw new Error(`failed to add ${text}: ${result.reason}`);
      return result.update.id;
    };

    const firstId = await addNotice("first same-authority notice", firstDelegations);
    const secondId = await addNotice("second same-authority notice", firstDelegations);
    const heldId = await addNotice("different-authority notice", secondDelegations);
    await shared.admin`
      update session_system_updates
      set created_at = case id
        when ${firstId}::uuid then timestamp with time zone '2026-01-01 00:00:01+00'
        when ${secondId}::uuid then timestamp with time zone '2026-01-01 00:00:02+00'
        when ${heldId}::uuid then timestamp with time zone '2026-01-01 00:00:03+00'
        else created_at
      end
      where id in (${firstId}::uuid, ${secondId}::uuid, ${heldId}::uuid)
    `;

    const firstAttemptId = crypto.randomUUID();
    const firstClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: target.id,
      workflowId: `session-${target.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: firstAttemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (firstClaim.action !== "claimed") throw new Error("first authority batch was not claimed");
    expect(firstClaim.turn.personalConnectionDelegations).toEqual(firstDelegations);
    expect(
      (
        await listSessionSystemUpdatesForTurn(
          client.db,
          grant.workspaceId!,
          target.id,
          firstClaim.turn.id,
        )
      ).map((update) => update.id),
    ).toEqual([firstId, secondId]);
    expect(
      (await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, target.id)).map(
        (update) => update.id,
      ),
    ).toEqual([heldId]);

    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: target.id,
      turnId: firstClaim.turn.id,
      triggerEventId: firstClaim.turn.triggerEventId,
      attemptId: firstAttemptId,
      turnStatus: "completed",
      sessionStatus: "queued",
      activeTurnId: null,
      events: [],
    });

    const secondClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: target.id,
      workflowId: `session-${target.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (secondClaim.action !== "claimed") {
      throw new Error("second authority batch was not claimed");
    }
    expect(secondClaim.turn.personalConnectionDelegations).toEqual(secondDelegations);
    expect(
      (
        await listSessionSystemUpdatesForTurn(
          client.db,
          grant.workspaceId!,
          target.id,
          secondClaim.turn.id,
        )
      ).map((update) => update.id),
    ).toEqual([heldId]);
  });
});
