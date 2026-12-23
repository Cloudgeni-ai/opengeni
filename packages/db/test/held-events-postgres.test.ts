import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { sql } from "drizzle-orm";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  TurnExecutionPolicyV1,
} from "@opengeni/contracts";
import {
  addSessionSystemUpdateWithSourceMutation,
  appendSessionEvents,
  appendSessionEventsForTurnAttempt,
  applySessionTurnSettlement,
  bindScheduledTaskRunSessionInTransaction,
  bootstrapWorkspace,
  claimEventTriggerDispatch,
  claimSessionWorkForAttempt,
  createDb,
  createEventSource,
  createScheduledTask,
  createScheduledTaskRun,
  createSession,
  deleteSessionTreeIfQuiescent,
  dismissHeldEvents,
  ensureManagedAccessForUser,
  eventOccurrenceProducerKey,
  getEventOccurrenceForRun,
  getOrganizationPrivateSessionSettings,
  getScheduledTargetSessionExecution,
  getScheduledTaskPersonalResourceAuthoritySubject,
  getScheduledTaskRevisionAuthority,
  getScheduledTaskRunAcceptedExecution,
  holdEventForListedCause,
  holdEventOfSelfPausedTask,
  initializeSessionStartAtomically,
  listDueEventTriggerTasks,
  listScheduledTaskBlockerReviews,
  markScheduledTaskRunFailedIfQueued,
  markEventOccurrenceStarted,
  queueEarliestDueInMs,
  recordEventDelivery,
  recordEventOccurrenceStartFailure,
  recordScheduledTaskAdmissionRefusal,
  retryHeldEvents,
  reviewScheduledTaskBlockers,
  runHeldEvents,
  setScheduledTaskEvents,
  settleScheduledTaskRunInTransaction,
  updateOrganizationPrivateSessionSettings,
  updateScheduledTask,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
  type Database,
} from "../src/index";
import { rawRows } from "../src/database";

// An event run that fails before the model answered gives its events back to the
// automation's inbox; one that worked on them has used them up (migration 2131).

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

setDefaultTimeout(60_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("held-events");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Grant = { accountId: string; workspaceId: string; subjectId: string };

async function workspace(onlyMe = false): Promise<Grant> {
  if (onlyMe) return await privateChatWorkspace();
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "held-events",
    accountExternalId: `account-${suffix}`,
    accountName: "Held events",
    workspaceExternalSource: "held-events",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Held events",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
  };
}

/** A workspace whose person may keep chats to themself. */
async function privateChatWorkspace(): Promise<Grant> {
  const userId = `held-events-${crypto.randomUUID()}`;
  const subjectId = `user:${userId}`;
  const context = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Held events owner",
  });
  const grant = context.workspaceGrants.find(
    (candidate) => candidate.workspaceId !== context.defaultWorkspaceId,
  );
  if (!grant?.workspaceId) throw new Error("managed human has no personal workspace");
  const settings = await getOrganizationPrivateSessionSettings(client.db, {
    organizationId: grant.accountId,
    actorSubjectId: subjectId,
  });
  if (!settings.enabled) {
    await updateOrganizationPrivateSessionSettings(client.db, {
      organizationId: grant.accountId,
      actorSubjectId: subjectId,
      enabled: true,
      expectedVersion: settings.version,
      operationId: crypto.randomUUID(),
    });
  }
  return { accountId: grant.accountId, workspaceId: grant.workspaceId, subjectId };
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

function firstModelPolicy() {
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
  });
}

/** One event for the automation, claimed into an occurrence. */
async function takeEvent(grant: Grant, taskId: string, once = false) {
  const { source } = await createEventSource(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    createdBySubjectId: grant.subjectId,
    kind: "webhook",
    adapter: "standard",
    name: "Deploys",
    ownerSubjectId: grant.subjectId,
    visibility: "workspace",
    secretEncrypted: "encrypted-secret",
  });
  await setScheduledTaskEvents(client.db, {
    ...grant,
    taskId,
    triggers: [{ sourceId: source.id, eventTypes: ["*"], conditions: [], includeOwnEvents: false }],
    once,
  });
  await recordEventDelivery(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sourceId: source.id,
    status: "accepted",
    reason: null,
    dedupeKey: `webhook-id:${crypto.randomUUID()}`,
    body: new TextEncoder().encode("{}"),
    bodyBytes: 2,
    bodySha256: "0".repeat(64),
    headers: {},
    events: [
      {
        externalId: null,
        streamKey: "",
        type: "deploy",
        occurredAt: new Date(),
        subject: "deploy-1",
        summary: "deploy happened",
        url: null,
        actor: { kind: "person", name: "Ada" },
        data: {},
        dataTruncated: false,
        gapBefore: false,
      },
    ],
    match: () => true,
    settleMs: 0,
  });
  const { start } = await claimEventTriggerDispatch(client.db, grant.workspaceId, taskId);
  await markEventOccurrenceStarted(client.db, grant.workspaceId, start[0]!.id);
  return start[0]!.id;
}

/** An automation of the chat, one event for it, and the run that takes the event. */
async function admitOccurrence(grant: Grant, sessionId: string, once = false) {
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
  const occurrenceId = await takeEvent(grant, task.id, once);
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
    triggerType: "event",
    producerKey: eventOccurrenceProducerKey(occurrenceId),
    acceptedExecutionSnapshot: {
      version: 1,
      task,
      resolvedModel: targetSessionExecution.model,
      resolvedReasoningEffort: targetSessionExecution.reasoningEffort,
      resolvedLatencyMode: targetSessionExecution.latencyMode,
      turnExecutionPolicy: firstModelPolicy(),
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
  return { task, run, accepted, occurrenceId };
}

/** Hands the admitted occurrence to the chat, as the scheduler does once it can take it. */
async function deliver(
  grant: Grant,
  sessionId: string,
  { task, run, accepted, occurrenceId }: Awaited<ReturnType<typeof admitOccurrence>>,
) {
  const occurrence = (await getEventOccurrenceForRun(client.db, grant.workspaceId, occurrenceId))!;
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
        events: {
          occurrenceId,
          eventCount: occurrence.eventCount,
          gapBefore: occurrence.gapBefore,
          events: occurrence.summaries.map((summary) => ({
            ...summary,
            data: {},
            dataTruncated: false,
          })),
        },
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

type Started = Awaited<ReturnType<typeof startRun>>;

/** The run's turn, claimed by a worker and about to send its first request. */
async function startRun({ once = false, onlyMe = false } = {}) {
  const grant = await workspace(onlyMe);
  const session = await idleChat(grant);
  const admitted = await admitOccurrence(grant, session.id, once);
  await deliver(grant, session.id, admitted);
  const claimed = await claim(grant, session.id);
  expect(claimed.turn.triggerEventId).toBeTruthy();
  if (onlyMe) {
    // Its person made the chat Only me; row security then hides it from others.
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set visibility = 'user_private' where id = ${session.id}`;
      await tx`update session_turn_attempts attempt set authority_visibility = 'user_private',
          authority_owner_organization_membership_id = chat.owner_organization_membership_id
        from sessions chat where chat.id = attempt.session_id and attempt.id = ${claimed.attemptId}`;
    });
    const seenBy = (subjectId: string) =>
      withWorkspaceSubjectRls(client.db, grant.workspaceId, subjectId, (scoped) =>
        rawRows(scoped, sql`select 1 from session_events where session_id = ${session.id} limit 1`),
      );
    expect(await seenBy(grant.subjectId)).toHaveLength(1);
    expect(await seenBy("user:someone-else")).toHaveLength(0);
  }
  return { grant, sessionId: session.id, ...admitted, ...claimed };
}

function settle(started: Started, turnStatus: "failed" | "completed" | "cancelled") {
  return applySessionTurnSettlement(client.db, started.grant.workspaceId, {
    sessionId: started.sessionId,
    turnId: started.turn.id,
    triggerEventId: started.turn.triggerEventId,
    attemptId: started.attemptId,
    turnStatus,
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: `turn.${turnStatus}`, payload: { reason: "test", code: "test_failure" } }],
  });
}

type OutputType =
  | "agent.message.delta"
  | "agent.message.completed"
  | "agent.reasoning.delta"
  | "agent.toolCall.created"
  | "agent.toolCall.output";

/** Agent output as the turn's worker saves it, behind the turn's own fence. */
async function output(
  started: Pick<Started, "grant" | "sessionId" | "turn" | "attemptId">,
  type: OutputType,
) {
  return await appendSessionEventsForTurnAttempt(
    client.db,
    started.grant.workspaceId,
    started.sessionId,
    started.turn.id,
    started.turn.executionGeneration,
    started.attemptId,
    [{ type, payload: { text: "done", callId: "call-1", name: "shell", output: "ok" } }] as never,
  );
}

/**
 * The held events a new attempt may take, as the grant's person sees them,
 * once they are due (which it makes them unless `dueOnly`).
 */
function take(grant: Grant, taskId: string, dueOnly = false, db: Database = client.db) {
  return withWorkspaceSubjectRls(db, grant.workspaceId, grant.subjectId, async (scoped) => {
    if (!dueOnly) {
      await scoped.execute(sql`update scheduled_task_event_inbox set retry_at = now()
        where task_id = ${taskId} and status = 'held'`);
    }
    const rows = await rawRows<{ id: string }>(
      scoped,
      sql`select id from take_held_events(${grant.workspaceId}, ${taskId}) as id`,
    );
    return rows.length;
  });
}

async function facts(grant: Grant, taskId: string) {
  const [row] = await withWorkspaceRls(client.db, grant.workspaceId, (scoped) =>
    rawRows<{
      status: string;
      attempts: number;
      held_reason: string | null;
      retry_in: number | null;
      returned: boolean;
      undecided: boolean;
    }>(
      scoped,
      sql`select inbox.status, inbox.attempts, inbox.held_reason,
          extract(epoch from inbox.retry_at - now())::float8 as retry_in,
          occurrence.returned_at is not null as returned,
          occurrence.undecided_at is not null as undecided
        from scheduled_task_event_inbox inbox
        join scheduled_task_event_occurrences occurrence on occurrence.id = inbox.occurrence_id
        where inbox.task_id = ${taskId}`,
    ),
  );
  return row!;
}

const usedUp = { status: "batched", attempts: 0, returned: false, undecided: false };
const heldOnce = { status: "held", attempts: 1, returned: true, undecided: false };

test("a run that fails before the model answers gives its event back", async () => {
  const started = await startRun();
  // The request went out and was refused: nothing was done yet.
  await appendSessionEvents(client.db, started.grant.workspaceId, started.sessionId, [
    { type: "agent.model.request", turnId: started.turn.id, payload: { phase: "started" } },
  ] as Parameters<typeof appendSessionEvents>[3]);
  await settle(started, "failed");
  const held = await facts(started.grant, started.task.id);
  expect(held).toMatchObject({ ...heldOnce, held_reason: "scheduled_turn_failed" });
  // It left a chat behind, so the next attempt waits ten minutes.
  expect(held.retry_in).toBeGreaterThan(590);
  expect(held.retry_in).toBeLessThanOrEqual(600);
});

test.each<OutputType>([
  "agent.message.delta",
  "agent.message.completed",
  "agent.reasoning.delta",
  "agent.toolCall.created",
  "agent.toolCall.output",
])("a run with %s has used its event up, though it failed", async (type) => {
  const started = await startRun();
  expect((await output(started, type)).accepted).toBe(true);
  await settle(started, "failed");
  expect(await facts(started.grant, started.task.id)).toMatchObject(usedUp);
});

test("a tool call that is closed while the turn ends still counts", async () => {
  const started = await startRun();
  await shared.admin`insert into session_pending_tool_calls (account_id, workspace_id, session_id,
      turn_id, execution_generation, attempt_id, call_id, call_type, call_item, call_item_codec_version)
    values (${started.grant.accountId}, ${started.grant.workspaceId}, ${started.sessionId},
      ${started.turn.id}, ${started.turn.executionGeneration}, ${started.attemptId}, 'call-1',
      'function_call', ${shared.admin.json({ type: "function_call", callId: "call-1", name: "shell", arguments: "{}" })}, 1)`;
  await settle(started, "failed");
  // Nothing but the ending itself recorded it.
  const open = await shared.admin`select 1 from session_pending_tool_calls
    where session_id = ${started.sessionId}`;
  expect(open).toHaveLength(0);
  expect(await facts(started.grant, started.task.id)).toMatchObject(usedUp);
});

test("output being saved wins over the run's end, which waits for it", async () => {
  const started = await startRun();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  let saved!: () => void;
  const written = new Promise<void>((resolve) => (saved = resolve));
  const saving = client.db.transaction(async (tx) => {
    const result = await appendSessionEventsForTurnAttempt(
      tx as unknown as Database,
      started.grant.workspaceId,
      started.sessionId,
      started.turn.id,
      started.turn.executionGeneration,
      started.attemptId,
      [{ type: "agent.message.delta", payload: { text: "I" } }] as never,
    );
    expect(result.accepted).toBe(true);
    saved();
    await hold;
  });
  await written;
  let ended = false;
  const ending = settle(started, "failed").then(() => (ended = true));
  await Bun.sleep(300);
  expect(ended).toBe(false);
  release();
  await Promise.all([saving, ending]);
  expect(await facts(started.grant, started.task.id)).toMatchObject(usedUp);
});

test("nothing can be saved for a turn after its run gave the event back", async () => {
  const started = await startRun();
  await settle(started, "failed");
  expect((await output(started, "agent.message.completed")).accepted).toBe(false);
  expect(await facts(started.grant, started.task.id)).toMatchObject(heldOnce);
});

/** The chat's next turn after the failed run, whose history still holds the event. */
async function nextTurn(started: Started) {
  const later = await admitOccurrence(started.grant, started.sessionId);
  await deliver(started.grant, started.sessionId, later);
  return { ...started, ...later, ...(await claim(started.grant, started.sessionId)) };
}

test("a new attempt may take the event once, and only when it is due", async () => {
  const started = await startRun();
  await settle(started, "failed");
  expect(await take(started.grant, started.task.id, true)).toBe(0);
  await retryNow(started.task.id);
  expect(await take(started.grant, started.task.id, true)).toBe(1);
});

test("an event the old chat worked on later is used up, never tried again", async () => {
  const started = await startRun();
  await settle(started, "failed");
  const next = await nextTurn(started);
  // While that chat works, a new attempt waits.
  expect(await take(started.grant, started.task.id)).toBe(0);
  expect((await facts(started.grant, started.task.id)).status).toBe("held");
  await output(next, "agent.message.completed");
  await settle(next, "completed");
  expect(await take(started.grant, started.task.id)).toBe(0);
  expect(await facts(started.grant, started.task.id)).toMatchObject({
    status: "batched",
    retry_in: null,
    undecided: false,
  });
});

test("every chat an attempt left the event in is checked, not only the last one", async () => {
  const started = await startRun();
  await settle(started, "failed");
  // A second attempt in another chat of the same person failed as well.
  const other = await idleChat(started.grant);
  const [second] = await shared.admin`insert into scheduled_task_event_occurrences
      (account_id, workspace_id, task_id, trigger_ids, event_count, event_ids, events,
        status, started_at, returned_at, session_id, after_sequence)
    select account_id, workspace_id, task_id, trigger_ids, event_count, event_ids, events,
      'started', now(), now(), ${other.id}, 1000000
    from scheduled_task_event_occurrences where id = ${started.occurrenceId} returning id`;
  await shared.admin`update scheduled_task_event_inbox set attempts = 2, occurrence_id = ${second!.id},
    held_occurrence_ids = held_occurrence_ids || ${second!.id}::uuid where task_id = ${started.task.id}`;
  const next = await nextTurn(started);
  await output(next, "agent.message.completed");
  await settle(next, "completed");
  expect(await take(started.grant, started.task.id)).toBe(0);
  expect((await facts(started.grant, started.task.id)).status).toBe("batched");
});

test("continuing the old chat and a new attempt exclude each other", async () => {
  const started = await startRun();
  await settle(started, "failed");
  // Someone holds the old chat to continue it: the attempt doesn't wait, it backs off.
  await shared.admin`update scheduled_task_event_inbox set retry_at = now()
    where task_id = ${started.task.id}`;
  await shared.admin.begin(async (tx) => {
    await tx`update sessions set updated_at = now() where id = ${started.sessionId}`;
    expect(await take(started.grant, started.task.id, true)).toBe(0);
  });
  expect((await facts(started.grant, started.task.id)).retry_in).toBeGreaterThan(590);
  // The attempt has the event first: continuing the chat waits until it is taken.
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  let taken!: () => void;
  const locked = new Promise<void>((resolve) => (taken = resolve));
  const attempt = client.db.transaction(async (tx) => {
    expect(await take(started.grant, started.task.id, false, tx as unknown as Database)).toBe(1);
    taken();
    await hold;
  });
  await locked;
  let continued = false;
  const continuing = shared.admin`update sessions set status = 'queued'
    where id = ${started.sessionId}`.then(() => (continued = true));
  await Bun.sleep(300);
  expect(continued).toBe(false);
  release();
  await Promise.all([attempt, continuing]);
});

test("a run in an Only me chat is judged by what is really in it", async () => {
  const quiet = await startRun({ onlyMe: true });
  await settle(quiet, "failed");
  expect(await facts(quiet.grant, quiet.task.id)).toMatchObject(heldOnce);
  expect(await take(quiet.grant, quiet.task.id)).toBe(1);
  const working = await startRun({ onlyMe: true });
  expect((await output(working, "agent.message.delta")).accepted).toBe(true);
  await settle(working, "failed");
  expect(await facts(working.grant, working.task.id)).toMatchObject(usedUp);
});

test("an Only me chat the caller can't see is undecided, never free to repeat", async () => {
  const started = await startRun({ onlyMe: true });
  await settle(started, "failed");
  const stranger = { ...started.grant, subjectId: `user:stranger-${crypto.randomUUID()}` };
  expect(await take(stranger, started.task.id)).toBe(0);
  expect(await facts(started.grant, started.task.id)).toMatchObject({
    status: "batched",
    undecided: true,
  });
});

/** Deletes the run's chat, which the automation doesn't continue any more. */
async function deleteChat(started: Started) {
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update scheduled_tasks set run_mode = 'new_session_per_run', reusable_session_id = null
      where id = ${started.task.id}`;
  });
  const deleted = await deleteSessionTreeIfQuiescent(client.db, {
    workspaceId: started.grant.workspaceId,
    subjectId: started.grant.subjectId,
    sessionId: started.sessionId,
  });
  expect(deleted.status).toBe("deleted");
}

test("deleting the chat of a used event doesn't give the event back", async () => {
  const started = await startRun();
  await output(started, "agent.message.completed");
  await settle(started, "failed");
  await deleteChat(started);
  expect(await facts(started.grant, started.task.id)).toMatchObject(usedUp);
});

test("a held event whose earlier chat was deleted is used up, and its owner is told once", async () => {
  const started = await startRun();
  await settle(started, "failed");
  expect(await facts(started.grant, started.task.id)).toMatchObject(heldOnce);
  await deleteChat(started);
  expect(await take(started.grant, started.task.id)).toBe(0);
  expect(await facts(started.grant, started.task.id)).toMatchObject({
    status: "batched",
    undecided: true,
  });
  const undecided: Array<number | undefined> = [];
  const review = () =>
    reviewScheduledTaskBlockers(client.db, started.grant.workspaceId, started.task.id, (known) => {
      undecided.push(known.held?.undecided);
      return { kind: "none", reviewedRunId: null, eventsTold: true };
    });
  await review();
  await review();
  expect(undecided).toEqual([1, 0]);
});

test("an attempt that gave its event back can't start a run any more, and one with a run decides itself", async () => {
  const { grant, task, occurrenceId, refuse } = await unstarted();
  const giveBack = async () => {
    const [row] = await withWorkspaceRls(client.db, grant.workspaceId, (scoped) =>
      rawRows<{ returned: number }>(
        scoped,
        sql`select return_unstarted_event_occurrence(
          ${grant.workspaceId}, ${occurrenceId}, 'start_failed') as returned`,
      ),
    );
    return row!.returned;
  };
  expect(await giveBack()).toBe(1);
  expect(await giveBack()).toBe(0);
  await expect(refuse("insufficient_credits", true)).rejects.toThrow();
  expect(await facts(grant, task.id)).toMatchObject({ ...heldOnce, held_reason: "start_failed" });

  const started = await startRun();
  const [row] = await shared.admin`select return_unstarted_event_occurrence(
    ${started.grant.workspaceId}, ${started.occurrenceId}, 'start_failed') as returned`;
  expect(row!.returned).toBe(0);
  expect(await facts(started.grant, started.task.id)).toMatchObject(usedUp);
});

test.each([false, true])(
  "a run the system cancelled because access changed (worked: %p)",
  async (worked) => {
    const started = await startRun();
    if (worked) await output(started, "agent.message.completed");
    await shared.admin`update session_turns set status = 'cancelled', active_attempt_id = null,
        cancelled_by = 'system:authority_changed', cancel_reason = 'authority_changed',
        finished_at = now() where id = ${started.turn.id}`;
    expect(await facts(started.grant, started.task.id)).toMatchObject(
      worked ? usedUp : { ...heldOnce, held_reason: "scheduled_turn_cancelled" },
    );
  },
);

test("other work in a chat the event never reached doesn't use it up", async () => {
  const grant = await workspace();
  const session = await idleChat(grant);
  const { task, run } = await admitOccurrence(grant, session.id);
  // A tool call of that chat's own work is open while the event's run fails to start.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into session_pending_tool_calls (account_id, workspace_id, session_id,
        turn_id, execution_generation, attempt_id, call_id, call_type, call_item, call_item_codec_version)
      select ${grant.accountId}, ${grant.workspaceId}, ${session.id}, turn.id, 1,
        gen_random_uuid(), 'call-1', 'function_call',
        ${tx.json({ type: "function_call", callId: "call-1", name: "shell", arguments: "{}" })}, 1
      from session_turns turn where turn.session_id = ${session.id} limit 1`;
  });
  await markScheduledTaskRunFailedIfQueued(client.db, grant.workspaceId, run.id, "start_failed");
  expect(await facts(grant, task.id)).toMatchObject({ ...heldOnce, held_reason: "start_failed" });
});

test("an event waits while the old chat still follows a goal", async () => {
  const started = await startRun();
  await settle(started, "failed");
  const goal = (status: string) =>
    shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`delete from session_goals where session_id = ${started.sessionId}`;
      await tx`insert into session_goals (account_id, workspace_id, session_id, text, status)
      values (${started.grant.accountId}, ${started.grant.workspaceId}, ${started.sessionId},
        'Keep watching the deploy', ${status})`;
    });
  await goal("active");
  expect(await take(started.grant, started.task.id)).toBe(0);
  expect(await facts(started.grant, started.task.id)).toMatchObject(heldOnce);
  await goal("paused");
  expect(await take(started.grant, started.task.id)).toBe(1);
});

test("the dispatcher sees the owner's Only me chat, so its event is tried again", async () => {
  const started = await startRun({ onlyMe: true });
  await settle(started, "failed");
  await retryNow(started.task.id);
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update scheduled_tasks set owner_subject_id = ${started.grant.subjectId}
      where id = ${started.task.id}`;
  });
  expect((await claimDue(started.grant, started.task.id)).start).toHaveLength(1);
  const [undecided] = await shared.admin`select count(*)::int as total
    from scheduled_task_event_occurrences where task_id = ${started.task.id}
      and undecided_at is not null`;
  expect(undecided!.total).toBe(0);
});

test("a run a person stopped keeps its event", async () => {
  const started = await startRun();
  await settle(started, "cancelled");
  expect(await facts(started.grant, started.task.id)).toMatchObject({
    status: "batched",
    returned: false,
  });
});

/** An event claimed into an occurrence that has no run yet. */
async function unstarted() {
  const grant = await workspace();
  const task = await createScheduledTask(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    name: "On deploy",
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `held-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy: "allow_concurrent",
    agentConfig: { prompt: "Check the deploy", resources: [], tools: [], metadata: {} },
    createdBy: { kind: "service", subjectId: "scheduler" },
    metadata: {},
  });
  const occurrenceId = await takeEvent(grant, task.id);
  const refuse = (reason: string, retryable: boolean) =>
    recordScheduledTaskAdmissionRefusal(client.db, {
      workspaceId: grant.workspaceId,
      taskId: task.id,
      taskAuthorityRevision: task.authorityRevision,
      taskExecutionDigest: task.executionDigest,
      triggerType: "event",
      producerKey: eventOccurrenceProducerKey(occurrenceId),
      reason,
      retryable,
    } as Parameters<typeof recordScheduledTaskAdmissionRefusal>[1]);
  return { grant, task, occurrenceId, refuse };
}

/** The same, with its run refused before a chat exists. */
async function refused(reason: string, retryable: boolean) {
  const { grant, task, refuse } = await unstarted();
  await Promise.all([refuse(reason, retryable), refuse(reason, retryable)]);
  return { grant, task };
}

test.each([
  ["insufficient_credits", true],
  ["scheduled_model_unavailable", false],
])("a run refused before it started (%s) gives its event back once", async (reason, retryable) => {
  const { grant, task } = await refused(reason, retryable);
  const held = await facts(grant, task.id);
  expect(held).toMatchObject({ ...heldOnce, held_reason: reason });
  expect(held.retry_in).toBeGreaterThan(0);
  expect(held.retry_in).toBeLessThanOrEqual(5);
  // The earlier dispatcher never sees it; the due list names it once it's due.
  expect((await claimEventTriggerDispatch(client.db, grant.workspaceId, task.id)).start).toEqual(
    [],
  );
  const listed = async () =>
    (await listDueEventTriggerTasks(client.db, 200)).some((due) => due.taskId === task.id);
  await shared.admin`update scheduled_task_event_settings set dispatch_due_at = null
    where task_id = ${task.id}`;
  expect(await listed()).toBe(false);
  // A dispatcher that starts now sleeps no longer than until the retry.
  await shared.admin`update scheduled_task_event_inbox set retry_at = now() + interval '5 seconds'
    where task_id = ${task.id}`;
  expect(await queueEarliestDueInMs(client.db, "event_trigger")).toBeLessThanOrEqual(5_000);
  await shared.admin`update scheduled_task_event_inbox set retry_at = now()
    where task_id = ${task.id}`;
  expect(await listed()).toBe(true);
});

test("a rule of the automation that leaves an event out keeps it left out", async () => {
  const { grant, task } = await refused("owner_only_event", true);
  expect(await facts(grant, task.id)).toMatchObject({ status: "batched", returned: false });
});

test("nothing retries by itself once the event is a day old", async () => {
  const started = await startRun();
  await shared.admin`update scheduled_task_event_inbox set created_at = now() - interval '23 hours 55 minutes'
    where task_id = ${started.task.id}`;
  await settle(started, "failed");
  expect(await facts(started.grant, started.task.id)).toMatchObject({
    ...heldOnce,
    retry_in: null,
  });
});

test("a run-once automation isn't finished while its event is held", async () => {
  const started = await startRun({ once: true });
  await settle(started, "failed");
  const exhausted = async () => {
    const [row] =
      await shared.admin`select scheduled_task_is_exhausted(${started.task.id}) as done`;
    return row!.done;
  };
  expect(await exhausted()).toBe(false);
  await shared.admin`update scheduled_task_event_inbox set status = 'skipped', retry_at = null
    where task_id = ${started.task.id}`;
  expect(await exhausted()).toBe(true);
});

/** More events for the same automation, each about its own subject, held after one attempt. */
async function moreHeld(taskId: string, count: number) {
  await shared.admin`with one as (
      select * from scheduled_task_event_inbox where task_id = ${taskId} order by id limit 1),
    copied as (
      insert into inbound_events select (jsonb_populate_record(null::inbound_events,
        to_jsonb(event) || jsonb_build_object('id', gen_random_uuid(), 'subject', 'more-' || n,
          'external_id', 'more-' || gen_random_uuid(), 'dedupe_key', 'more-' || gen_random_uuid()))).*
      from one join inbound_events event on event.id = one.event_id
      cross join generate_series(1, ${count}) n
      returning id)
    insert into scheduled_task_event_inbox select (jsonb_populate_record(null::scheduled_task_event_inbox,
      to_jsonb(one) || jsonb_build_object('id', gen_random_uuid(), 'event_id', copied.id))).*
    from one cross join copied`;
}

const retryNow = (taskId: string) => shared.admin`update scheduled_task_event_inbox
  set retry_at = now() where task_id = ${taskId} and status = 'held'`;

const claimDue = (grant: Grant, taskId: string) =>
  claimEventTriggerDispatch(client.db, grant.workspaceId, taskId);

test("two dispatchers at once start one attempt for a held event", async () => {
  const { grant, task } = await refused("insufficient_credits", true);
  await retryNow(task.id);
  const claims = await Promise.all(Array.from({ length: 6 }, () => claimDue(grant, task.id)));
  const started = claims.flatMap((claimed) => claimed.start);
  // One claim takes it; a later one may name the same attempt again, never another.
  expect(new Set(started.map((attempt) => attempt.id)).size).toBe(1);
  const rows = await shared.admin`select 1 from scheduled_task_event_occurrences
    where task_id = ${task.id}`;
  expect(rows).toHaveLength(2);
  expect(await facts(grant, task.id)).toMatchObject({ status: "batched", retry_in: null });
});

test("a new event and a held one go into one run", async () => {
  const { grant, task } = await refused("insufficient_credits", true);
  await moreHeld(task.id, 1);
  await shared.admin`update scheduled_task_event_inbox set status = 'pending', retry_at = null,
      occurrence_id = null, attempts = 0
    where id = (select id from scheduled_task_event_inbox where task_id = ${task.id} limit 1)`;
  await retryNow(task.id);
  const { start } = await claimDue(grant, task.id);
  expect(start).toHaveLength(1);
  const [run] = await shared.admin`select event_count from scheduled_task_event_occurrences
    where id = ${start[0]!.id}`;
  expect(run!.event_count).toBe(2);
});

test("while the automation can't start, one attempt speaks for all its waiting events", async () => {
  const { grant, task } = await refused("insufficient_credits", true);
  await moreHeld(task.id, 9);
  await shared.admin`update scheduled_task_event_settings set run_per_subject = true
    where task_id = ${task.id}`;
  await retryNow(task.id);
  const { start } = await claimDue(grant, task.id);
  expect(start).toHaveLength(1);
  await markEventOccurrenceStarted(client.db, grant.workspaceId, start[0]!.id);
  await recordScheduledTaskAdmissionRefusal(client.db, {
    workspaceId: grant.workspaceId,
    taskId: task.id,
    taskAuthorityRevision: task.authorityRevision,
    taskExecutionDigest: task.executionDigest,
    triggerType: "event",
    producerKey: eventOccurrenceProducerKey(start[0]!.id),
    reason: "insufficient_credits",
    retryable: true,
  });
  // The one that was tried and the nine that weren't share the next time.
  const times = await shared.admin`select count(*)::int as events,
      extract(epoch from max(retry_at) - now())::float8 as latest
    from scheduled_task_event_inbox where task_id = ${task.id} and status = 'held'`;
  expect(times[0]!.events).toBe(10);
  // Nothing is due before it, and the nine wait no longer than the dispatcher's spacing.
  expect(times[0]!.latest).toBeLessThanOrEqual(30);
  expect((await claimDue(grant, task.id)).start).toEqual([]);
});

test("the hour's limit holds held events back until it allows them", async () => {
  const { grant, task } = await refused("insufficient_credits", true);
  await shared.admin`update scheduled_task_event_settings set max_runs_per_hour = 1
    where task_id = ${task.id}`;
  // An attempt refused before a chat doesn't count, a started one does.
  await shared.admin`insert into scheduled_task_event_occurrences (account_id, workspace_id, task_id,
      trigger_ids, event_count, event_ids, events, status, started_at)
    select account_id, workspace_id, task_id, trigger_ids, event_count, event_ids, events,
      'started', now() from scheduled_task_event_occurrences where task_id = ${task.id}`;
  await retryNow(task.id);
  expect((await claimDue(grant, task.id)).start).toEqual([]);
  const held = await facts(grant, task.id);
  expect(held.status).toBe("held");
  expect(held.retry_in).toBeGreaterThan(3_500);
  await shared.admin`update scheduled_task_event_occurrences set created_at = now() - interval '2 hours'
    where task_id = ${task.id} and returned_at is null`;
  await retryNow(task.id);
  expect((await claimDue(grant, task.id)).start).toHaveLength(1);
});

test("a person's pause drops what would retry and keeps what only a person starts", async () => {
  const { grant, task } = await refused("insufficient_credits", true);
  await moreHeld(task.id, 1);
  await retryNow(task.id);
  await shared.admin`update scheduled_task_event_inbox set retry_at = null
    where id = (select id from scheduled_task_event_inbox where task_id = ${task.id} limit 1)`;
  await shared.admin`update scheduled_tasks set status = 'paused' where id = ${task.id}`;
  expect((await claimDue(grant, task.id)).start).toEqual([]);
  const rows = await shared.admin`select status from scheduled_task_event_inbox
    where task_id = ${task.id} order by status`;
  expect(rows.map((row) => row.status)).toEqual(["held", "skipped"]);
});

/** The events' 24 hours are over: only a person starts them now. */
const dayOver = (taskId: string) => shared.admin`update scheduled_task_event_inbox
  set retry_at = null, created_at = now() - interval '25 hours'
  where task_id = ${taskId} and status = 'held'`;

const retryHeld = (grant: Grant, taskId: string, requested: boolean) =>
  withWorkspaceRls(client.db, grant.workspaceId, (scoped) =>
    retryHeldEvents(scoped, { workspaceId: grant.workspaceId, taskId, requested }),
  );

test("a person's Run starts an event once, and it is tried for another day", async () => {
  const started = await startRun();
  await settle(started, "failed");
  await dayOver(started.task.id);
  expect((await claimDue(started.grant, started.task.id)).start).toEqual([]);
  expect(await retryHeld(started.grant, started.task.id, false)).toBe(0);
  expect(await retryHeld(started.grant, started.task.id, true)).toBe(1);
  const claims = await Promise.all(
    Array.from({ length: 4 }, () => claimDue(started.grant, started.task.id)),
  );
  const attempts = new Set(claims.flatMap((claimed) => claimed.start.map((entry) => entry.id)));
  expect(attempts.size).toBe(1);
  // Pressing Run again while that attempt is under way finds nothing to start.
  expect(await retryHeld(started.grant, started.task.id, true)).toBe(0);
  await withWorkspaceRls(client.db, started.grant.workspaceId, (scoped) =>
    scoped.execute(sql`select return_unstarted_event_occurrence(
      ${started.grant.workspaceId}, ${[...attempts][0]!}, 'insufficient_credits')`),
  );
  const again = await facts(started.grant, started.task.id);
  expect(again).toMatchObject({ status: "held", held_reason: "insufficient_credits" });
  expect(again.retry_in).toBeGreaterThan(0);
});

test("an event worked on in its old chat is used up, also when a person presses Run", async () => {
  const started = await startRun();
  await settle(started, "failed");
  const next = await nextTurn(started);
  await output(next, "agent.message.completed");
  await settle(next, "completed");
  await dayOver(started.task.id);
  await retryHeld(started.grant, started.task.id, true);
  expect((await claimDue(started.grant, started.task.id)).start).toEqual([]);
  expect((await facts(started.grant, started.task.id)).status).toBe("batched");
});

test("dismissed events never start", async () => {
  const started = await startRun();
  await settle(started, "failed");
  const { grant, task } = started;
  const dismissed = await withWorkspaceRls(client.db, grant.workspaceId, (scoped) =>
    dismissHeldEvents(scoped, { workspaceId: grant.workspaceId, taskId: task.id }),
  );
  expect(dismissed).toBe(1);
  expect(await retryHeld(grant, task.id, true)).toBe(0);
  expect((await claimDue(grant, task.id)).start).toEqual([]);
  expect((await facts(grant, task.id)).status).toBe("skipped");
});

/** The blocker review pauses the automation, as it does for a cause only a person can fix. */
async function pausesItself(grant: Grant, taskId: string) {
  const { paused } = await reviewScheduledTaskBlockers(
    client.db,
    grant.workspaceId,
    taskId,
    ({ runs }) => ({
      kind: "block",
      state: "paused",
      reason: "insufficient_credits",
      message: "No credits left.",
      blockedRunId: runs[0]!.id,
      blockedSince: runs[0]!.createdAt,
      reviewedRunId: runs[0]!.id,
      notice: null,
    }),
  );
  expect(paused).toBe(true);
}

/** A review that leaves the automation on: it told the owner something, or that is over again. */
async function reviewedOnly(grant: Grant, taskId: string, state: "notified" | "clear") {
  await reviewScheduledTaskBlockers(client.db, grant.workspaceId, taskId, ({ runs }) => ({
    kind: "block",
    state: "notified",
    reason: "insufficient_credits",
    message: "No credits left.",
    blockedRunId: runs[0]!.id,
    blockedSince: runs[0]!.createdAt,
    reviewedRunId: runs[0]!.id,
    notice: null,
  }));
  if (state === "clear")
    await reviewScheduledTaskBlockers(client.db, grant.workspaceId, taskId, ({ runs }) => ({
      kind: "clear",
      reviewedRunId: runs[0]!.id,
    }));
  const [review] = await shared.admin`select state from scheduled_task_blocker_reviews
    where task_id = ${taskId}`;
  expect(review!.state).toBe(state);
}

/** Another event for the automation that no dispatcher has taken yet. */
async function newEvent(taskId: string) {
  const known = await shared.admin`select id from scheduled_task_event_inbox
    where task_id = ${taskId}`;
  await moreHeld(taskId, 1);
  await shared.admin`update scheduled_task_event_inbox set status = 'pending', retry_at = null,
      created_at = now(), occurrence_id = null, attempts = 0, held_reason = null, held_occurrence_ids = null
    where task_id = ${taskId} and id <> all(${known.map((row) => row.id)})`;
  await shared.admin`update scheduled_task_event_settings set dispatch_due_at = now()
    where task_id = ${taskId}`;
}

/** Status, reason and whether it retries, for each of the automation's events. */
const states = async (taskId: string) =>
  (
    await shared.admin`select status, held_reason, retry_at is not null as retries
      from scheduled_task_event_inbox where task_id = ${taskId} order by status, held_reason`
  ).map((row) => [row.status, row.held_reason, row.retries]);

test.each(["itself", "by a person"])(
  "events that wait when the automation is paused %s",
  async (by) => {
    const { grant, task } = await refused("insufficient_credits", true);
    await dayOver(task.id);
    // One event whose attempt couldn't be started, and one still in its quiet period.
    await newEvent(task.id);
    expect((await claimDue(grant, task.id)).start).toHaveLength(1);
    await newEvent(task.id);
    if (by === "itself") await pausesItself(grant, task.id);
    else {
      await reviewedOnly(grant, task.id, "notified");
      await updateScheduledTask(client.db, grant.workspaceId, task.id, { status: "paused" });
    }
    expect((await claimDue(grant, task.id)).start).toEqual([]);
    const waits = ["held", "insufficient_credits", false];
    if (by === "by a person") {
      expect((await states(task.id)).filter(([status]) => status === "held")).toEqual([waits]);
      expect(await retryHeld(grant, task.id, false)).toBe(0);
      return;
    }
    expect(await states(task.id)).toEqual([waits, waits, waits]);
    // Turned on, the two that are new enough go into one run; the old one waits for a person.
    await updateScheduledTask(client.db, grant.workspaceId, task.id, { status: "active" });
    const { start } = await claimDue(grant, task.id);
    expect(start).toHaveLength(1);
    const [run] = await shared.admin`select event_count from scheduled_task_event_occurrences
      where id = ${start[0]!.id}`;
    expect(run!.event_count).toBe(2);
    expect((await states(task.id)).filter(([status]) => status === "held")).toEqual([waits]);
  },
);

test("a run no chat has begun gives its event back when the automation pauses itself", async () => {
  const waiting = async () => {
    const grant = await workspace();
    const session = await idleChat(grant);
    const admitted = await admitOccurrence(grant, session.id);
    await deliver(grant, session.id, admitted);
    return { grant, task: admitted.task };
  };
  const itself = await waiting();
  await pausesItself(itself.grant, itself.task.id);
  expect(await facts(itself.grant, itself.task.id)).toMatchObject({
    ...heldOnce,
    held_reason: "scheduled_task_paused_before_claim",
  });
  // A person's pause drops it, whatever the last review said.
  for (const reviewed of [null, "notified", "clear"] as const) {
    const person = await waiting();
    if (reviewed) await reviewedOnly(person.grant, person.task.id, reviewed);
    await updateScheduledTask(client.db, person.grant.workspaceId, person.task.id, {
      status: "paused",
    });
    expect(await facts(person.grant, person.task.id)).toMatchObject(usedUp);
  }
});

test.each(["scheduled_session_paused", "session_cancelled"])(
  "a run skipped for its chat (%s) keeps its event only when the chat was its own",
  async (error) => {
    for (const mode of ["existing_session", "new_session_per_run"]) {
      const grant = await workspace();
      const session = await idleChat(grant);
      const { task, run } = await admitOccurrence(grant, session.id);
      await shared.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update scheduled_tasks set run_mode = ${mode} where id = ${task.id}`;
      });
      await withWorkspaceRls(client.db, grant.workspaceId, (scoped) =>
        settleScheduledTaskRunInTransaction(scoped, {
          workspaceId: grant.workspaceId,
          runId: run.id,
          sessionId: session.id,
          triggerEventId: null,
          status: "skipped",
          error,
        }),
      );
      expect(await facts(grant, task.id)).toMatchObject(
        mode === "existing_session" ? { ...heldOnce, held_reason: error } : usedUp,
      );
    }
  },
);

test("a failed start whose run was recorded counts as started when the automation pauses itself", async () => {
  const started = await startRun();
  await shared.admin`update scheduled_task_event_occurrences set status = 'pending', started_at = null
    where id = ${started.occurrenceId}`;
  await shared.admin`update scheduled_task_event_settings set dispatch_due_at = now()
    where task_id = ${started.task.id}`;
  await pausesItself(started.grant, started.task.id);
  expect((await claimDue(started.grant, started.task.id)).start).toEqual([]);
  const [row] = await shared.admin`select status, returned_at
    from scheduled_task_event_occurrences where id = ${started.occurrenceId}`;
  expect(row).toMatchObject({ status: "started", returned_at: null });
});

test("an automation that paused itself keeps its events, and turning it on tries them", async () => {
  const { grant, task } = await refused("insufficient_credits", true);
  await retryNow(task.id);
  await pausesItself(grant, task.id);
  expect((await claimDue(grant, task.id)).start).toEqual([]);
  expect(await facts(grant, task.id)).toMatchObject({ status: "held", retry_in: null });
  await updateScheduledTask(client.db, grant.workspaceId, task.id, { status: "active" });
  expect((await claimDue(grant, task.id)).start).toHaveLength(1);
});

test("a listed cause is listed again once somebody edited the automation or asked", async () => {
  const { grant, task } = await refused("insufficient_credits", true);
  const attemptAgain = async () => {
    await retryNow(task.id);
    const { start } = await claimDue(grant, task.id);
    expect(start).toHaveLength(1);
    await markEventOccurrenceStarted(client.db, grant.workspaceId, start[0]!.id);
    return {
      id: start[0]!.id,
      silent: await holdEventForListedCause(client.db, {
        workspaceId: grant.workspaceId,
        taskId: task.id,
        producerKey: eventOccurrenceProducerKey(start[0]!.id),
        reason: "insufficient_credits",
      }),
    };
  };
  const giveBack = (id: string) =>
    withWorkspaceRls(client.db, grant.workspaceId, (scoped) =>
      scoped.execute(sql`select return_unstarted_event_occurrence(
        ${grant.workspaceId}, ${id}, 'insufficient_credits')`),
    );
  expect((await attemptAgain()).silent).toBe(true);
  await retryHeld(grant, task.id, true);
  const asked = await attemptAgain();
  expect(asked.silent).toBe(false);
  await giveBack(asked.id);
  await shared.admin`update scheduled_task_event_inbox set requested_at = null
    where task_id = ${task.id}`;
  expect((await attemptAgain()).silent).toBe(true);
  await shared.admin`update scheduled_tasks set updated_at = now() where id = ${task.id}`;
  expect((await attemptAgain()).silent).toBe(false);
});

test("a cause that goes on after Dismiss, or after a run of another kind, is listed again", async () => {
  const { grant, task } = await refused("insufficient_credits", true);
  const silent = async () => {
    await newEvent(task.id);
    const { start } = await claimDue(grant, task.id);
    const id = start.at(-1)!.id;
    await markEventOccurrenceStarted(client.db, grant.workspaceId, id);
    return await holdEventForListedCause(client.db, {
      workspaceId: grant.workspaceId,
      taskId: task.id,
      producerKey: eventOccurrenceProducerKey(id),
      reason: "insufficient_credits",
    });
  };
  expect(await silent()).toBe(true);
  await dismissHeldEvents(client.db, { workspaceId: grant.workspaceId, taskId: task.id });
  expect(await silent()).toBe(false);
  await shared.admin`update scheduled_task_event_inbox set requested_at = null
    where task_id = ${task.id}`;
  expect(await silent()).toBe(true);
  const chat = await idleChat(grant);
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into scheduled_task_runs select (jsonb_populate_record(null::scheduled_task_runs,
        to_jsonb(run) || jsonb_build_object('id', gen_random_uuid(), 'producer_key', 'later',
          'status', 'succeeded', 'error', null, 'admission_refusal', null,
          'session_id', ${chat.id}::uuid, 'created_at', now()))).*
      from scheduled_task_runs run where run.task_id = ${task.id} limit 1`;
  });
  expect(await silent()).toBe(false);
});

test("a review sees what the owner must be told, and is due until it is told", async () => {
  const { grant, task } = await refused("insufficient_credits", true);
  await moreHeld(task.id, 2);
  await dayOver(task.id);
  const due = async () =>
    (await listScheduledTaskBlockerReviews(client.db, 100)).some((row) => row.id === task.id);
  const seen: unknown[] = [];
  const review = (told: boolean) =>
    reviewScheduledTaskBlockers(client.db, grant.workspaceId, task.id, (known) => {
      seen.push([known.held, known.runs[0]?.gaveBack]);
      return {
        kind: "none",
        reviewedRunId: known.runs[0]!.id,
        ...(told ? { eventsTold: true as const } : {}),
      };
    });
  await review(false);
  expect(await due()).toBe(true);
  await review(true);
  expect(await due()).toBe(false);
  await review(false);
  const held = { retrying: 0, waiting: 3, undecided: 0 };
  expect(seen).toEqual([
    [{ ...held, untold: 3, reason: "insufficient_credits" }, true],
    [{ ...held, untold: 3, reason: "insufficient_credits" }, true],
    [{ ...held, untold: 0, reason: null }, true],
  ]);
});

test("an event nobody can tell the fate of is told once", async () => {
  const started = await startRun({ onlyMe: true });
  await settle(started, "failed");
  const { grant, task } = started;
  await take({ ...grant, subjectId: `user:stranger-${crypto.randomUUID()}` }, task.id);
  const undecided: Array<number | undefined> = [];
  const review = () =>
    reviewScheduledTaskBlockers(client.db, grant.workspaceId, task.id, (known) => {
      undecided.push(known.held?.undecided);
      return { kind: "none", reviewedRunId: null, eventsTold: true };
    });
  await review();
  await review();
  expect(undecided).toEqual([1, 0]);
});

test("a run-once automation that ran out of luck still runs once for its event", async () => {
  const started = await startRun({ once: true });
  await settle(started, "failed");
  await shared.admin`update scheduled_task_event_inbox set retry_at = now()
    where task_id = ${started.task.id}`;
  expect((await claimDue(started.grant, started.task.id)).start).toHaveLength(1);
  await retryNow(started.task.id);
  const [attempts] = await shared.admin`select count(*)::int as total
    from scheduled_task_event_occurrences where task_id = ${started.task.id}`;
  expect(attempts!.total).toBe(2);
});

test("a run-once automation takes every held event into its one run", async () => {
  const { grant, task } = await refused("insufficient_credits", true);
  await moreHeld(task.id, 149);
  await shared.admin`update scheduled_task_event_settings set once = true, armed_at = now()
    where task_id = ${task.id}`;
  // Only one of them is due.
  await shared.admin`update scheduled_task_event_inbox set retry_at = now()
    where id = (select id from scheduled_task_event_inbox where task_id = ${task.id} limit 1)`;
  const { start } = await claimDue(grant, task.id);
  expect(start).toHaveLength(1);
  const [run] = await shared.admin`select event_count from scheduled_task_event_occurrences
    where id = ${start[0]!.id}`;
  expect(run!.event_count).toBe(150);
});

test("a run-once automation's other events wait for its run, and go when it has worked", async () => {
  const started = await startRun({ once: true });
  await moreHeld(started.task.id, 1);
  await shared.admin`update scheduled_task_event_inbox set status = 'held', attempts = 1,
      occurrence_id = null, retry_at = now()
    where task_id = ${started.task.id} and id <> (select id from scheduled_task_event_inbox
      where task_id = ${started.task.id} order by created_at, id limit 1)`;
  const held = async () =>
    (await states(started.task.id)).filter(([status]) => status !== "batched");
  expect((await claimDue(started.grant, started.task.id)).start).toEqual([]);
  expect(await held()).toEqual([["held", null, true]]);
  await output(started, "agent.message.completed");
  await settle(started, "completed");
  await retryNow(started.task.id);
  expect((await claimDue(started.grant, started.task.id)).start).toEqual([]);
  expect(await held()).toEqual([["skipped", null, false]]);
});

test("a person's Run starts what waits, also after a run-once automation ran", async () => {
  const started = await startRun({ once: true });
  await output(started, "agent.message.completed");
  await settle(started, "completed");
  const { grant, task } = started;
  await moreHeld(task.id, 1);
  await shared.admin`update scheduled_task_event_inbox set status = 'held', attempts = 1,
      occurrence_id = null, retry_at = null
    where id = (select id from scheduled_task_event_inbox where task_id = ${task.id} limit 1)`;
  expect((await claimDue(grant, task.id)).start).toEqual([]);
  expect(await runHeldEvents(client.db, { workspaceId: grant.workspaceId, taskId: task.id })).toBe(
    1,
  );
  expect((await claimDue(grant, task.id)).start).toHaveLength(1);
});

/** A run-once automation, one event that came back to it, and its run by hand. */
async function runByHand() {
  const started = await startRun({ once: true });
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update scheduled_task_runs set trigger_type = 'manual', producer_key = 'by-hand'
      where id = ${started.run.id}`;
    await tx`update scheduled_task_event_inbox set status = 'held', attempts = 1,
      occurrence_id = null, retry_at = now() where task_id = ${started.task.id}`;
    await tx`delete from scheduled_task_event_occurrences where id = ${started.occurrenceId}`;
    await tx`update scheduled_task_event_settings set completed_at = null
      where task_id = ${started.task.id}`;
  });
  return started;
}

test.each([
  ["fails before the model answers", false, "failed"],
  ["fails after the model answered", true, "failed"],
  ["is stopped after the model answered", true, "cancelled"],
] as const)("a run-once automation's events when its run by hand %s", async (_, worked, ended) => {
  const started = await runByHand();
  const { grant, task } = started;
  await newEvent(task.id);
  const waiting = () => states(task.id);
  // Nobody knows yet whether that run is the one.
  expect((await claimDue(grant, task.id)).start).toEqual([]);
  expect((await waiting()).map(([status]) => status)).toEqual(["held", "pending"]);
  if (worked) await output(started, "agent.message.completed");
  await settle(started, ended);
  await retryNow(task.id);
  await shared.admin`update scheduled_task_event_settings set dispatch_due_at = now()
    where task_id = ${task.id}`;
  expect((await claimDue(grant, task.id)).start).toHaveLength(worked ? 0 : 1);
  expect((await waiting()).map(([status]) => status)).toEqual(
    worked ? ["skipped", "skipped"] : ["batched", "batched"],
  );
});

test.each(["by hand", "on schedule", "for another event"])(
  "events wait for a person once a run %s has been open for their 24 hours",
  async (started) => {
    const byEvent = started === "for another event";
    const open = byEvent ? await startRun({ once: true }) : await runByHand();
    const { grant, task } = open;
    if (started === "on schedule") {
      await shared.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update scheduled_task_runs set trigger_type = 'scheduled' where id = ${open.run.id}`;
      });
    }
    const ids = async () =>
      (
        await shared.admin`select id from scheduled_task_event_inbox where task_id = ${task.id}
          and status in ('held', 'pending')`
      ).map((row) => row.id);
    await newEvent(task.id);
    if (byEvent) {
      await shared.admin`update scheduled_task_event_inbox set status = 'held', attempts = 1,
        retry_at = now() where task_id = ${task.id} and status = 'pending'`;
    }
    const waiting = await ids();
    expect(waiting).toHaveLength(byEvent ? 1 : 2);
    const due = async () =>
      (await listScheduledTaskBlockerReviews(client.db, 100)).some((row) => row.id === task.id);
    const pass = async () => {
      await shared.admin`update scheduled_task_event_inbox set retry_at = now()
        where task_id = ${task.id} and status = 'held' and retry_at is not null`;
      await shared.admin`update scheduled_task_event_settings set dispatch_due_at = now()
        where task_id = ${task.id}`;
      return (await claimDue(grant, task.id)).start.map((attempt) => attempt.id);
    };
    // Within the 24 hours they wait for the run, and nobody needs to know.
    expect(await pass()).toEqual([]);
    expect(await due()).toBe(false);
    await shared.admin`update scheduled_task_event_inbox set created_at = now() - interval '30 hours'
      where id = any(${waiting})`;
    // A newer run that was refused isn't the one they wait for.
    await recordScheduledTaskAdmissionRefusal(client.db, {
      workspaceId: grant.workspaceId,
      taskId: task.id,
      taskAuthorityRevision: task.authorityRevision,
      taskExecutionDigest: task.executionDigest,
      triggerType: "manual",
      producerKey: `refused-${crypto.randomUUID()}`,
      reason: "insufficient_credits",
      retryable: true,
    });
    const told: unknown[] = [];
    for (let round = 0; round < 4; round += 1) {
      expect(await pass()).toEqual([]);
      if (!(await due())) continue;
      await reviewScheduledTaskBlockers(client.db, grant.workspaceId, task.id, ({ held }) => {
        told.push([held?.untold, held?.reason, held?.openRun?.id]);
        return { kind: "none", reviewedRunId: null, eventsTold: true };
      });
    }
    expect(told).toEqual([[waiting.length, "scheduled_run_still_open", open.run.id]]);
    // The run ends without having worked: a day-old event still starts only when asked.
    await settle(open, "failed");
    if (byEvent) {
      await shared.admin`update scheduled_task_event_inbox set status = 'skipped', retry_at = null
        where task_id = ${task.id} and id <> all(${waiting})`;
    }
    expect(await pass()).toEqual([]);
    expect(await ids()).toHaveLength(waiting.length);
    const scope = { workspaceId: grant.workspaceId, taskId: task.id };
    expect(await runHeldEvents(client.db, scope)).toBe(waiting.length);
    const attempt = await pass();
    expect(attempt).toHaveLength(1);
    // Named again until a worker has it, but never another one.
    expect(await pass()).toEqual(attempt);
  },
);

test("an old event asked for again waits for an open run another 24 hours", async () => {
  const { grant, task } = await runByHand();
  await dayOver(task.id);
  await shared.admin`update scheduled_task_event_inbox set requested_at = now() - interval '1 hour',
    retry_at = now() where task_id = ${task.id}`;
  expect((await claimDue(grant, task.id)).start).toEqual([]);
  expect(await states(task.id)).toEqual([["held", null, true]]);
});

test("a person's Run starts the events that wait for an open run", async () => {
  const { grant, task } = await runByHand();
  await dayOver(task.id);
  await retryNow(task.id);
  expect((await claimDue(grant, task.id)).start).toEqual([]);
  expect(await runHeldEvents(client.db, { workspaceId: grant.workspaceId, taskId: task.id })).toBe(
    1,
  );
  expect((await claimDue(grant, task.id)).start).toHaveLength(1);
});

test("an attempt that found its automation paused gives its event back once that is on again", async () => {
  const { grant, task } = await refused("insufficient_credits", true);
  await newEvent(task.id);
  await retryNow(task.id);
  const { start } = await claimDue(grant, task.id);
  await markEventOccurrenceStarted(client.db, grant.workspaceId, start[0]!.id);
  await pausesItself(grant, task.id);
  await updateScheduledTask(client.db, grant.workspaceId, task.id, { status: "active" });
  const input = {
    workspaceId: grant.workspaceId,
    taskId: task.id,
    producerKey: eventOccurrenceProducerKey(start[0]!.id),
  };
  await holdEventOfSelfPausedTask(client.db, input);
  expect((await states(task.id)).map(([status, , retries]) => [status, retries])).toEqual([
    ["held", true],
    ["held", true],
  ]);
  await holdEventOfSelfPausedTask(client.db, input);
  await retryNow(task.id);
  expect((await claimDue(grant, task.id)).start).toHaveLength(1);
  expect((await claimDue(grant, task.id)).start).toEqual([]);
});

test.each([false, true])(
  "a run by hand that was refused leaves a run-once automation's events alone (paused itself: %p)",
  async (paused) => {
    const { grant, task } = await refused("insufficient_credits", true);
    await shared.admin`update scheduled_task_event_settings set once = true, armed_at = now(),
      completed_at = null where task_id = ${task.id}`;
    await newEvent(task.id);
    await recordScheduledTaskAdmissionRefusal(client.db, {
      workspaceId: grant.workspaceId,
      taskId: task.id,
      taskAuthorityRevision: task.authorityRevision,
      taskExecutionDigest: task.executionDigest,
      triggerType: "manual",
      producerKey: `by-hand-${crypto.randomUUID()}`,
      reason: "insufficient_credits",
      retryable: true,
    });
    await retryNow(task.id);
    if (paused) await pausesItself(grant, task.id);
    expect((await claimDue(grant, task.id)).start).toHaveLength(paused ? 0 : 1);
    expect((await states(task.id)).map(([status]) => status)).toEqual(
      paused ? ["held", "held"] : ["batched", "batched"],
    );
  },
);

test("a run-once automation that has run drops a new event when it pauses itself", async () => {
  const started = await startRun({ once: true });
  await output(started, "agent.message.completed");
  await settle(started, "completed");
  await newEvent(started.task.id);
  await pausesItself(started.grant, started.task.id);
  expect((await claimDue(started.grant, started.task.id)).start).toEqual([]);
  expect((await states(started.task.id)).map(([status]) => status)).toEqual(["batched", "skipped"]);
});

test("a run-once automation's other events also wait for an attempt that has no run yet", async () => {
  const { grant, task } = await unstarted();
  await shared.admin`update scheduled_task_event_settings set once = true, armed_at = (
      select min(created_at) from scheduled_task_event_occurrences where task_id = ${task.id})
    where task_id = ${task.id}`;
  await newEvent(task.id);
  await shared.admin`update scheduled_task_event_inbox set status = 'held', attempts = 1,
      retry_at = now() where task_id = ${task.id} and status = 'pending'`;
  expect((await claimDue(grant, task.id)).start).toEqual([]);
  expect((await states(task.id)).map(([status]) => status)).toEqual(["batched", "held"]);
});

test.each([
  ["Run", runHeldEvents],
  ["Dismiss", dismissHeldEvents],
] as const)("%s waits for the dispatcher to finish with the automation", async (_, act) => {
  const { grant, task } = await refused("insufficient_credits", true);
  let acting!: Promise<number | null>;
  await shared.admin.begin(async (tx) => {
    await tx`select 1 from scheduled_task_event_settings where task_id = ${task.id} for update`;
    acting = act(client.db, { workspaceId: grant.workspaceId, taskId: task.id });
    expect(await Promise.race([acting, Bun.sleep(1_000).then(() => "waited")])).toBe("waited");
  });
  expect(await acting).toBe(1);
});

test("Run, Dismiss, edits and reviews don't deadlock with the dispatchers", async () => {
  const { grant, task } = await refused("insufficient_credits", true);
  await moreHeld(task.id, 59);
  await shared.admin`update scheduled_task_event_settings set run_per_subject = true
    where task_id = ${task.id}`;
  const until = Date.now() + 8_000;
  const errors: unknown[] = [];
  let attempts = 0;
  const keep = (work: () => Promise<unknown>) =>
    (async () => {
      while (Date.now() < until) await work().catch((error) => errors.push(error));
    })();
  const target = { workspaceId: grant.workspaceId, taskId: task.id };
  const dispatcher = async () => {
    for (const { id } of (await claimDue(grant, task.id)).start) {
      attempts += 1;
      await withWorkspaceRls(client.db, grant.workspaceId, (scoped) =>
        scoped.execute(sql`select return_unstarted_event_occurrence(
          ${grant.workspaceId}, ${id}, 'insufficient_credits')`),
      );
    }
  };
  await Promise.all([
    ...Array.from({ length: 4 }, () => keep(dispatcher)),
    ...Array.from({ length: 2 }, () => keep(() => runHeldEvents(client.db, target))),
    keep(() =>
      updateScheduledTask(client.db, grant.workspaceId, task.id, {
        status: "active",
        beforeUpdateCommit: async () => undefined,
      }),
    ),
    keep(() =>
      reviewScheduledTaskBlockers(client.db, grant.workspaceId, task.id, () => ({
        kind: "none",
        reviewedRunId: null,
        eventsTold: true,
      })),
    ),
    keep(async () => {
      await Bun.sleep(700);
      await dismissHeldEvents(client.db, target);
      await shared.admin`update scheduled_task_event_inbox set status = 'held', retry_at = now()
        where task_id = ${task.id} and status = 'skipped'`;
    }),
  ]);
  expect(errors.map(String)).toEqual([]);
  expect(attempts).toBeGreaterThan(0);
}, 60_000);

test("one pass takes at most a hundred events, so it holds their chats briefly", async () => {
  const { grant, task } = await refused("insufficient_credits", true);
  await moreHeld(task.id, 149);
  await retryNow(task.id);
  expect(await take(grant, task.id, true)).toBe(100);
});

test("a dispatcher passes over an event that someone else holds, and takes it later", async () => {
  const { grant, task } = await refused("insufficient_credits", true);
  await moreHeld(task.id, 2);
  await retryNow(task.id);
  let taken: number | "waited" = 0;
  await shared.admin.begin(async (tx) => {
    await tx`select 1 from scheduled_task_event_inbox where task_id = ${task.id}
      order by id limit 1 for update`;
    taken = await Promise.race([
      take(grant, task.id, true),
      Bun.sleep(5_000).then(() => "waited" as const),
    ]);
  });
  expect(taken).toBe(2);
  expect(await take(grant, task.id, true)).toBe(3);
});

test("a run's end doesn't wait for a dispatcher", async () => {
  const started = await startRun();
  // The run exists, though its start was reported as failed.
  await shared.admin`update scheduled_task_event_occurrences set status = 'pending', started_at = null
    where id = ${started.occurrenceId}`;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  let locked!: () => void;
  const holding = new Promise<void>((resolve) => (locked = resolve));
  // A dispatcher on this automation, and a failed start that waits for it.
  const dispatcher = shared.admin.begin(async (tx) => {
    await tx`select 1 from scheduled_task_event_settings where task_id = ${started.task.id} for update`;
    locked();
    await hold;
  });
  await holding;
  const failing = recordEventOccurrenceStartFailure(
    client.db,
    started.grant.workspaceId,
    started.occurrenceId,
    "start failed",
  );
  await Bun.sleep(200);
  await settle(started, "failed");
  expect(await facts(started.grant, started.task.id)).toMatchObject(heldOnce);
  release();
  await Promise.all([dispatcher, failing]);
});
