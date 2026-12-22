import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  SESSION_EVENT_RAW_DELTA_TYPES,
  SESSION_EVENT_PAYLOAD_MAX_BYTES,
  SESSION_GOAL_TEXT_MAX_BYTES,
  TOOL_CALL_OUTPUT_EVENT_MAX_BYTES,
  boundSessionEventPayload,
  renderMessageSentAtForModel,
  sessionEventJsonBytes,
  sessionEventPayloadTruncation,
} from "@opengeni/contracts";
import {
  addSessionSystemUpdate,
  acceptSessionApprovalDecision,
  applyCreditDebitAfterUse,
  applyCreditLedgerEntry,
  applyContextCompaction,
  applySessionTurnSettlement,
  abandonRecordingForTurnAttempt,
  appendSessionEventToSandboxGroup,
  appendSessionEvents,
  appendSessionEventsAndUpdateSession,
  appendSessionHistoryItems,
  armSubscriptionCoreCapacityWait,
  appendSessionEventsForTurnAttempt,
  appendSessionEventsWithLockedSessionUpdate,
  bootstrapWorkspace,
  attachOpenSuffixToPendingToolCalls,
  beginConnectorActionExecution,
  claimSessionWorkForAttempt,
  commitSessionAttemptQuiescence,
  clearDurablePendingSessionToolCalls,
  completeConnectorActionExecution,
  confirmDrainCold,
  claimWorkspaceArchiveCapture,
  releaseWorkspaceArchiveCapture,
  createDb,
  createSession,
  createSessionGoal,
  evaluateSessionControl,
  evaluateSessionControls,
  evaluateSessionDiscoveryControls,
  evaluateGoalContinuation,
  getSessionQueueSnapshot,
  getBillingBalance,
  getActiveSessionHistoryItems,
  hasPendingSteerAfterContextCompaction,
  getSession,
  getSessionGoal,
  getSubscriptionCoreCapacityWaitForSession,
  getSessionSystemUpdateOutboxByDedupeKey,
  getSessionTurn,
  listSessionEventPage,
  listOutstandingSessionSystemUpdates,
  listSessionEvents,
  listTurnApprovalDecisions,
  listSessionDiscoverySummaries,
  listSessionDiscoveryAncestorPaths,
  listSessionSystemUpdatesForTurn,
  listTurnOpenSuffixToolCalls,
  listUsageEvents,
  listWorkspaceControlEvents,
  isSessionCompactionRequested,
  markWarmLeaseInstanceLost,
  markSessionAttemptQuiesced,
  markSessionWorkflowWakeDelivered,
  insertRecording,
  getSessionRecording,
  getLatestRunState,
  peekSessionWork,
  prepareConnectorActionApproval,
  previewConnectorActionApproval,
  recoverSessionDispatch,
  reconcileSessionAttemptQuiescence,
  requestSessionCompaction,
  requestSessionTurnRecovery,
  mutateSessionControlInTransaction,
  mutateWorkspaceControlInTransaction,
  registerPendingSessionToolCall,
  registerSessionTurnAttemptClaim,
  recordPendingSessionToolCallResult,
  recordStartedContextCompaction,
  recordUsageEvent,
  recordSkippedContextCompaction,
  saveRunState,
  setSessionLastInputTokensForTurnAttempt,
  settleSessionIdleWithParentOutbox,
  settleSessionAttemptInterruptions,
  appliedSessionAttemptInterruptionDecision,
  submitHumanPromptInTransaction,
  updateSessionTitle,
  upsertConnectorActionPolicy,
  deleteSessionQueueItemInTransaction,
  steerQueuedTurnInTransaction,
  resolveWaitingSteer,
  withWorkspaceSessionActivityRls,
  withWorkspaceRls,
  withWorkspaceSubjectSessionActivityRls,
} from "../src/index";
import * as schema from "../src/schema";
import * as dbQueries from "../src/index";
import { and, eq, sql } from "drizzle-orm";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { boundModelToolOutputItem, canonicalizePersistedHistoryItem } from "@opengeni/codex";
import postgres from "postgres";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

// This file exercises the real PostgreSQL control plane. Under the repository-wide
// test run, concurrent database suites can legitimately push a case beyond Bun's
// five-second unit default. Keep a finite, file-scoped ceiling so contention cannot
// create a timeout cascade while genuine lock leaks still fail closed.
setDefaultTimeout(30_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-control-plane");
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
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Session control test",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Session control test",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  return { grant, session };
}

async function readSessionActivityRevision(
  workspaceId: string,
  sessionId: string,
): Promise<string> {
  const [row] = await shared.admin<Array<{ revision: string }>>`
    select activity_xid::text as revision
    from sessions
    where workspace_id = ${workspaceId} and id = ${sessionId}`;
  if (!row) throw new Error(`Session activity revision missing: ${sessionId}`);
  return row.revision;
}

async function send(
  grant: { accountId: string; workspaceId: string; subjectId: string },
  sessionId: string,
  text: string,
  requested: "send" | "steer" | "steer_or_send" | "steer_now" = "send",
  model?: string,
  turnMetadata?: Record<string, unknown>,
) {
  // "steer_now" is the explicit "Send now": queue the prompt, then Steer its
  // row with `interrupt` so the live attempt is interrupted immediately
  // instead of at its next model step.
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
          operationKey: `${delivery}-${text}-${crypto.randomUUID()}`,
          delivery,
          text,
          resources: [],
          ...(model ? { model } : {}),
          ...(turnMetadata ? { turnMetadata } : {}),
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
          operationKey: `steer-now-${text}-${crypto.randomUUID()}`,
          interrupt: true,
        }),
      ),
    );
  }
  const turn = await getSessionTurn(client.db, grant.workspaceId, accepted.turnId);
  if (!turn) throw new Error(`Accepted turn missing: ${accepted.turnId}`);
  return { ...accepted, turn };
}

async function controlSession(
  grant: { accountId: string; workspaceId: string; subjectId: string },
  sessionId: string,
  action: "pause" | "resume" | "cancel",
  operationKey = crypto.randomUUID(),
) {
  return await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
    db.transaction((tx) =>
      mutateSessionControlInTransaction(tx as unknown as typeof db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId,
        actor: { type: "human", subjectId: grant.subjectId },
        operationKey,
        action,
      }),
    ),
  );
}

async function controlWorkspace(
  grant: { accountId: string; workspaceId: string; subjectId: string },
  action: "pause" | "resume",
  reason = "test",
) {
  return await withWorkspaceSessionActivityRls(client.db, grant.workspaceId, (db) =>
    db.transaction((tx) =>
      mutateWorkspaceControlInTransaction(tx as unknown as typeof db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        actor: { type: "human", subjectId: grant.subjectId },
        operationKey: crypto.randomUUID(),
        action,
        reason,
      }),
    ),
  );
}

/** A claimed human message renders its frozen acceptance time before the text. */
function acceptedUserContent(text: string, turn: { createdAt: string }) {
  return [
    { type: "input_text", text: renderMessageSentAtForModel(turn.createdAt) },
    { type: "input_text", text },
  ];
}

async function claimTestSessionWork(
  db: Parameters<typeof claimSessionWorkForAttempt>[0],
  workspaceId: string,
  sessionId: string,
  workflowId: string,
  options: {
    attemptId?: string;
    dispatchId?: string;
    workflowRunId?: string;
    trigger?: Parameters<typeof claimSessionWorkForAttempt>[2]["trigger"];
  } = {},
) {
  const result = await claimSessionWorkForAttempt(db, workspaceId, {
    sessionId,
    workflowId,
    workflowRunId: options.workflowRunId ?? crypto.randomUUID(),
    attemptId: options.attemptId ?? crypto.randomUUID(),
    dispatchId: options.dispatchId ?? `dispatch-${crypto.randomUUID()}`,
    trigger: options.trigger ?? { kind: "next" },
  });
  return result.action === "claimed" ? result.turn : null;
}

/** Claims the session's next turn and parks it waiting on its box's rotation,
 * as a turn does that asked to replace a box that cannot start programs. */
async function waitOnBoxRotation(
  grant: { accountId: string; workspaceId: string | null },
  session: { id: string; sandboxGroupId: string },
  leaseEpoch: number,
) {
  const workspaceId = grant.workspaceId!;
  const attemptId = crypto.randomUUID();
  const workflowId = `session-${session.id}`;
  const workflowRunId = crypto.randomUUID();
  const dispatchId = `dispatch-${crypto.randomUUID()}`;
  const turn = await claimTestSessionWork(client.db, workspaceId, session.id, workflowId, {
    attemptId,
    workflowRunId,
    dispatchId,
  });
  if (!turn) throw new Error(`No turn to claim in session ${session.id}`);
  const wait = {
    version: 1 as const,
    sandboxGroupId: session.sandboxGroupId,
    leaseEpoch,
    reason: "rotation_in_progress" as const,
  };
  expect(
    await requestSessionTurnRecovery(client.db, workspaceId, {
      sessionId: session.id,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId,
      reason: "sandbox_lifecycle_transition",
      detail: { sandboxGroupId: session.sandboxGroupId, leaseEpoch },
      sandboxLifecycleWait: wait,
    }),
  ).toMatchObject({ action: "recovering" });
  await markSessionAttemptQuiesced(client.db, {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    attemptId,
    temporalWorkflowId: workflowId,
    temporalWorkflowRunId: workflowRunId,
    temporalActivityId: dispatchId,
  });
  expect(await peekSessionWork(client.db, workspaceId, session.id)).toEqual({
    kind: "sandbox-lifecycle-wait",
    ref: wait,
  });
  return turn;
}

describe("clean session control plane", () => {
  test("history and event appends survive transient connection acquisition failures", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "persist despite connection pressure");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    expect(turn).not.toBeNull();
    const existing = await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id);
    const position = Math.max(-1, ...existing.map((row) => row.position)) + 1;
    for (const [offset, code] of ["53300", "57P03", "ECONNREFUSED", "ECONNRESET"].entries()) {
      let admissions = 0;
      const interrupted = new Proxy(client.db, {
        get(target, property, receiver) {
          if (property !== "transaction") return Reflect.get(target, property, receiver);
          return (...args: Parameters<typeof target.transaction>) => {
            admissions += 1;
            if (admissions === 1)
              return Promise.reject(
                Object.assign(new Error("injected connection failure"), { code }),
              );
            return target.transaction(...args);
          };
        },
      });
      expect(
        await appendSessionHistoryItems(interrupted, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          turnId: turn!.id,
          expectedExecutionGeneration: turn!.executionGeneration,
          expectedAttemptId: attemptId,
          items: [
            {
              position: position + offset,
              item: {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: `saved-${code}` }],
              },
            },
          ],
        }),
      ).toBe(true);
      expect(admissions).toBe(2);
      admissions = 0;
      const result = await appendSessionEventsForTurnAttempt(
        interrupted,
        grant.workspaceId!,
        session.id,
        turn!.id,
        turn!.executionGeneration,
        attemptId,
        [{ type: "agent.reasoning.delta", payload: { delta: `saved-${code}` } }],
      );
      expect(result.accepted).toBe(true);
      expect(admissions).toBe(2);
    }
    const history = await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id);
    expect(history.filter((row) => row.position >= position)).toHaveLength(4);
    const events =
      await shared.admin`select id from session_events where session_id = ${session.id} and type = 'agent.reasoning.delta'`;
    expect(events).toHaveLength(4);
  });

  describe("exact-attempt connector policy replay", () => {
    async function policyAttempt() {
      const { grant, session } = await fixture();
      const { policy } = await upsertConnectorActionPolicy(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        subjectId: grant.subjectId,
        connectionId: `opaque-connection-${crypto.randomUUID()}`,
        serverId: "connector_docs",
        toolName: "perform_action",
        actionName: "write",
        policy: "ask",
      });
      await send(grant, session.id, "reenter with frozen connector policies");
      const claimInput = {
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        dispatchId: `dispatch-${crypto.randomUUID()}`,
        trigger: { kind: "next" as const },
      };
      const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, claimInput);
      if (claimed.action !== "claimed") throw new Error("policy attempt was not claimed");
      const [attempt] = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db
          .select()
          .from(schema.sessionTurnAttempts)
          .where(eq(schema.sessionTurnAttempts.id, claimInput.attemptId)),
      );
      if (!attempt) throw new Error("policy attempt was not persisted");
      const registration: Parameters<typeof registerSessionTurnAttemptClaim>[1] = {
        id: attempt.id,
        accountId: attempt.accountId,
        workspaceId: attempt.workspaceId,
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        executionGeneration: attempt.executionGeneration,
        temporalWorkflowId: attempt.temporalWorkflowId,
        temporalWorkflowRunId: attempt.temporalWorkflowRunId,
        temporalActivityId: attempt.temporalActivityId,
        verifiedControlRevision: attempt.verifiedControlRevision,
        authorityEpoch: attempt.authorityEpoch,
        authorityVisibility: attempt.authorityVisibility as "user_private" | "workspace_shared",
        authorityOwnerOrganizationMembershipId: attempt.authorityOwnerOrganizationMembershipId,
        personalResourceProtocolVersion: attempt.personalResourceProtocolVersion,
        mcpApprovalPolicies: attempt.mcpApprovalPolicies,
        connectorActionPolicies: attempt.connectorActionPolicies,
      };
      const register = (overrides: Partial<typeof registration> = {}) =>
        withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
          db.transaction((tx) =>
            registerSessionTurnAttemptClaim(tx as unknown as typeof db, {
              ...registration,
              ...overrides,
            }),
          ),
        );
      return { grant, session, policy, claimInput, claimed, attempt, registration, register };
    }

    test("reenters the exact attempt after JSONB reorders nonempty connector policy keys", async () => {
      const { grant, policy, claimInput, claimed, attempt } = await policyAttempt();
      // This is the SELECT projection order used by claimSessionWorkForAttempt,
      // not PostgreSQL JSONB's object-key order after the first INSERT.
      const selectedPolicies = [
        {
          id: policy.id,
          connectionId: policy.connectionId,
          serverId: policy.serverId,
          toolName: policy.toolName,
          actionName: policy.actionName,
          policy: policy.policy,
          version: policy.version,
        },
      ];
      expect(attempt.connectorActionPolicies).toEqual(selectedPolicies);
      expect(JSON.stringify(attempt.connectorActionPolicies)).not.toBe(
        JSON.stringify(selectedPolicies),
      );

      const replay = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, claimInput);
      expect(replay).toMatchObject({
        action: "claimed",
        turn: {
          id: claimed.turn.id,
          activeAttemptId: attempt.id,
          executionGeneration: claimed.turn.executionGeneration,
        },
      });
      const attempts = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db
          .select()
          .from(schema.sessionTurnAttempts)
          .where(eq(schema.sessionTurnAttempts.turnId, claimed.turn.id)),
      );
      expect(attempts).toEqual([attempt]);
    });

    test("keeps its frozen connector policies when a policy changes before exact-attempt re-entry", async () => {
      // An approved tool can change connector policies while its attempt runs
      // (an approved GitHub action policy update did). Re-entering that attempt,
      // as attaching pending updates to it does, must keep the snapshot it
      // froze, not refuse it as a different ownership chain.
      const { grant, policy, claimInput, claimed, attempt } = await policyAttempt();
      await upsertConnectorActionPolicy(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        subjectId: grant.subjectId,
        connectionId: policy.connectionId,
        serverId: policy.serverId,
        toolName: policy.toolName,
        actionName: policy.actionName,
        policy: "allow",
      });
      await upsertConnectorActionPolicy(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        subjectId: grant.subjectId,
        connectionId: policy.connectionId,
        serverId: policy.serverId,
        toolName: "github_sensitive_request",
        actionName: "github_sensitive_request",
        policy: "allow",
      });

      const replay = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, claimInput);
      expect(replay).toMatchObject({
        action: "claimed",
        turn: {
          id: claimed.turn.id,
          activeAttemptId: attempt.id,
          executionGeneration: claimed.turn.executionGeneration,
        },
      });
      const attempts = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db
          .select()
          .from(schema.sessionTurnAttempts)
          .where(eq(schema.sessionTurnAttempts.turnId, claimed.turn.id)),
      );
      expect(attempts).toEqual([attempt]);
      expect(attempts[0]!.connectorActionPolicies).toEqual(attempt.connectorActionPolicies);
    });

    test("refuses genuine connector policy field and version changes on exact-attempt replay", async () => {
      const { attempt, register } = await policyAttempt();
      const [policy] = attempt.connectorActionPolicies;
      if (!policy) throw new Error("nonempty policy snapshot required");
      // Start from JSONB's own key order, so the broken order-sensitive
      // comparator cannot accidentally make these negative controls pass.
      expect(await register()).toEqual(attempt);
      const changes: Partial<schema.ConnectorActionPolicySnapshotEntry>[] = [
        { id: crypto.randomUUID() },
        { connectionId: `${policy.connectionId}-other` },
        { serverId: `${policy.serverId}-other` },
        { toolName: `${policy.toolName}-other` },
        { actionName: `${policy.actionName}-other` },
        { policy: "allow" },
        { version: policy.version + 1 },
      ];
      for (const change of changes) {
        await expect(
          register({ connectorActionPolicies: [{ ...policy, ...change }] }),
        ).rejects.toThrow(
          `Attempt ${attempt.id} conflicts with a different or closed ownership chain`,
        );
      }
      await expect(register({ connectorActionPolicies: [] })).rejects.toThrow(
        `Attempt ${attempt.id} conflicts with a different or closed ownership chain`,
      );
      expect(await register()).toEqual(attempt);
    });

    test("refuses different ownership and a closed attempt with identical nonempty policies", async () => {
      const { grant, session, claimed, attempt, registration, register } = await policyAttempt();
      // Use real, visible ownership targets so restrictive INSERT policies do
      // not reject a nonexistent session before the exact-ID conflict check.
      const sibling = await createSession(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        initialMessage: "other ownership target",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      const siblingPrompt = await send(grant, sibling.id, "other turn ownership target");
      expect(await register()).toEqual(attempt);
      const changes: Partial<typeof registration>[] = [
        { sessionId: sibling.id },
        { turnId: siblingPrompt.turn.id },
        { executionGeneration: registration.executionGeneration + 1 },
        { temporalWorkflowId: `${registration.temporalWorkflowId}-other` },
        { temporalWorkflowRunId: crypto.randomUUID() },
        { temporalActivityId: `${registration.temporalActivityId}-other` },
        { authorityEpoch: registration.authorityEpoch + 1 },
        {
          personalResourceProtocolVersion:
            registration.personalResourceProtocolVersion === 1 ? 0 : 1,
        },
      ];
      for (const change of changes) {
        await expect(register(change)).rejects.toThrow(
          `Attempt ${attempt.id} conflicts with a different or closed ownership chain`,
        );
      }
      expect(await register()).toEqual(attempt);

      await applySessionTurnSettlement(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: claimed.turn.id,
        triggerEventId: claimed.turn.triggerEventId,
        attemptId: attempt.id,
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        events: [{ type: "turn.completed", payload: { output: "done" } }],
      });
      await expect(register()).rejects.toThrow(
        `Attempt ${attempt.id} conflicts with a different or closed ownership chain`,
      );
    });
  });

  test("records native tool-search results whose id only survives in provider data", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "find matching tools");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    const callId = "tool-search-provider-id";

    expect(
      await registerPendingSessionToolCall(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        callId,
        callType: "tool_search_call",
        callItem: {
          type: "tool_search_call",
          call_id: callId,
          execution: "client",
          arguments: { query: "matching tools" },
        },
      }),
    ).toEqual({ accepted: true, registered: true });

    const resultItem = {
      type: "tool_search_output",
      tools: [{ name: "matching_tool" }],
      providerData: { call_id: callId },
    };
    expect(
      await recordPendingSessionToolCallResult(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        callId,
        resultItem,
      }),
    ).toEqual({ accepted: true, recorded: true });

    const [pending] = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({ resultItem: schema.sessionPendingToolCalls.resultItem })
        .from(schema.sessionPendingToolCalls)
        .where(eq(schema.sessionPendingToolCalls.callId, callId)),
    );
    expect(pending?.resultItem).toEqual(resultItem);
  });

  test("provider-artifact shape constraints are rolling-safe and enforce new writes", async () => {
    const constraints = await shared.admin<
      Array<{ conname: string; convalidated: boolean }>
    >`SELECT conname, convalidated
      FROM pg_constraint
      WHERE conname IN (
        'session_history_items_provider_artifact_invalidation_shape_chk',
        'agent_run_states_provider_artifact_invalidation_shape_chk'
      )
      ORDER BY conname`;
    expect(constraints.map((row) => ({ ...row }))).toEqual([
      {
        conname: "agent_run_states_provider_artifact_invalidation_shape_chk",
        convalidated: false,
      },
      {
        conname: "session_history_items_provider_artifact_invalidation_shape_chk",
        convalidated: false,
      },
    ]);

    const { grant, session } = await fixture();
    let rejected = false;
    try {
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db.insert(schema.sessionHistoryItems).values({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          position: 0,
          item: { type: "message", role: "user", content: "must reject partial invalidation" },
          providerArtifactInvalidatedAt: new Date(),
        }),
      );
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
  });

  test("provider-artifact rejection atomically invalidates opaque history and recovers the same turn", async () => {
    const { grant, session } = await fixture();
    await send(
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        subjectId: grant.subjectId,
      },
      session.id,
      "provider artifact fixture",
    );
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      session.temporalWorkflowId ?? `session-${session.id}`,
      { attemptId },
    );
    expect(turn).not.toBeNull();
    const existing = await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id);
    const nextPosition = Math.max(-1, ...existing.map((row) => row.position)) + 1;
    expect(
      await appendSessionHistoryItems(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        expectedExecutionGeneration: turn!.executionGeneration,
        expectedAttemptId: attemptId,
        items: [
          {
            position: nextPosition,
            item: {
              type: "reasoning",
              id: "rs_rejected",
              providerData: { encrypted_content: "opaque-rejected" },
              summary: [],
            },
          },
          {
            position: nextPosition + 1,
            item: {
              type: "compaction",
              encrypted_content: "opaque-compaction",
              summary: "durable summary",
            },
          },
          {
            position: nextPosition + 2,
            item: {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "durable answer" }],
            },
          },
        ],
      }),
    ).toBe(true);

    const written = (
      await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)
    ).filter((row) => row.position >= nextPosition);
    const opaqueIds = written
      .filter((row) => row.item.type === "reasoning" || row.item.type === "compaction")
      .map((row) => row.id);
    expect(opaqueIds).toHaveLength(2);

    const recovery = await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      reason: "encrypted_content_rejected",
      providerArtifactInvalidation: {
        historyItemIds: opaqueIds,
        reason: "encrypted_content_rejected",
      },
    });
    expect(recovery).toMatchObject({
      action: "recovering",
      providerArtifactsInvalidated: 2,
    });
    const rows = await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id);
    const inserted = rows.filter((row) => row.position >= nextPosition);
    expect(inserted.map((row) => row.providerArtifactInvalidatedAt !== null)).toEqual([
      true,
      true,
      false,
    ]);
    expect(inserted[2]!.item).toMatchObject({
      type: "message",
      content: [{ text: "durable answer" }],
    });
    expect(
      recovery.action === "recovering"
        ? recovery.events.find((event) => event.type === "turn.recovery.requested")?.payload
        : null,
    ).toMatchObject({ providerArtifactsInvalidated: 2 });
  });

  test("provider-artifact recovery refuses an equivalent retry when no opaque artifact exists", async () => {
    const { grant, session } = await fixture();
    await send(
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        subjectId: grant.subjectId,
      },
      session.id,
      "provider artifact empty fixture",
    );
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      session.temporalWorkflowId ?? `session-${session.id}`,
      { attemptId },
    );
    expect(turn).not.toBeNull();
    const existing = await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id);
    const nextPosition = Math.max(-1, ...existing.map((row) => row.position)) + 1;
    expect(
      await appendSessionHistoryItems(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        expectedExecutionGeneration: turn!.executionGeneration,
        expectedAttemptId: attemptId,
        items: [
          {
            position: nextPosition,
            item: { type: "reasoning", summary: [{ type: "summary_text", text: "plain" }] },
          },
        ],
      }),
    ).toBe(true);
    const nonOpaqueId = (
      await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)
    ).find((row) => row.position === nextPosition)!.id;
    const recovery = await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      reason: "encrypted_content_rejected",
      providerArtifactInvalidation: {
        historyItemIds: [nonOpaqueId],
        reason: "encrypted_content_rejected",
      },
    });
    expect(recovery).toEqual({
      action: "not_recoverable",
      events: [],
      providerArtifactsInvalidated: 0,
    });
    expect((await getSessionTurn(client.db, grant.workspaceId!, turn!.id))?.status).toBe("running");
  });

  test("provider-artifact recovery invalidates the frozen approval state for the same turn", async () => {
    const { grant, session } = await fixture();
    await send(
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        subjectId: grant.subjectId,
      },
      session.id,
      "provider artifact frozen state fixture",
    );
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      session.temporalWorkflowId ?? `session-${session.id}`,
      { attemptId },
    );
    expect(turn).not.toBeNull();
    expect(
      await saveRunState(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        expectedExecutionGeneration: turn!.executionGeneration,
        expectedAttemptId: attemptId,
        serializedRunState: JSON.stringify({
          originalInput: [
            {
              type: "reasoning",
              providerData: { encrypted_content: "opaque-run-state" },
            },
          ],
        }),
        pendingApprovals: [],
      }),
    ).toBe(true);
    const frozen = await getLatestRunState(client.db, grant.workspaceId!, session.id);
    expect(frozen).not.toBeNull();

    const recovery = await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      reason: "encrypted_content_rejected",
      providerArtifactInvalidation: {
        historyItemIds: [],
        runStateId: frozen!.id,
        reason: "encrypted_content_rejected",
      },
    });
    expect(recovery).toMatchObject({
      action: "recovering",
      providerArtifactsInvalidated: 1,
    });
    expect(
      (await getLatestRunState(client.db, grant.workspaceId!, session.id))
        ?.providerArtifactInvalidatedAt,
    ).toBeInstanceOf(Date);
  });

  test("incomplete SDK setup parks the exact turn without a lease deadline or redispatch", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "preserve uncertain setup");
    const attemptId = crypto.randomUUID();
    const workflowId = `session-${session.id}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = `dispatch-${crypto.randomUUID()}`;
    const turn = await claimTestSessionWork(client.db, grant.workspaceId!, session.id, workflowId, {
      attemptId,
      workflowRunId,
      dispatchId,
    });
    expect(turn).not.toBeNull();
    await shared.admin`update session_turns
      set metadata = metadata || jsonb_build_object('providerRecoveryCount', 5)
      where id = ${turn!.id}`;
    expect(
      await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: turn!.id,
        triggerEventId: turn!.triggerEventId,
        attemptId,
        reason: "sandbox_command_start_outcome_unknown",
        sandboxSetupOutcomeUnknown: true,
        detail: { retryable: false, replay: "blocked" },
      }),
    ).toMatchObject({ action: "recovering" });
    await markSessionAttemptQuiesced(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
    });
    const marker = {
      version: 1,
      turnId: turn!.id,
      attemptId,
      reason: "sandbox_command_start_outcome_unknown",
    } as const;
    // No lease at all is not proof that the unwound helper finished. Ordinary
    // wakes and direct claim attempts cannot bypass the durable marker.
    for (let wake = 0; wake < 3; wake++) {
      expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
        kind: "admission-blocked",
        reason: "sandbox_setup_outcome_unknown",
        ref: marker,
      });
      expect(
        await claimTestSessionWork(client.db, grant.workspaceId!, session.id, workflowId),
      ).toBeNull();
    }
    expect(await getSessionTurn(client.db, grant.workspaceId!, turn!.id)).toMatchObject({
      status: "recovering",
      executionGeneration: turn!.executionGeneration,
      activeAttemptId: null,
      metadata: { providerRecoveryCount: 5, sandboxSetupOutcomeUnknown: marker },
    });
    expect(await getSession(client.db, grant.workspaceId!, session.id)).toMatchObject({
      status: "recovering",
      activeTurnId: turn!.id,
    });
  });

  test("proven pre-dispatch exhaustion parks the same turn without resetting or replaying its five-recovery budget", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "preserve exhausted setup");
    const attemptId = crypto.randomUUID();
    const workflowId = `session-${session.id}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = `dispatch-${crypto.randomUUID()}`;
    const turn = await claimTestSessionWork(client.db, grant.workspaceId!, session.id, workflowId, {
      attemptId,
      workflowRunId,
      dispatchId,
    });
    expect(turn).not.toBeNull();
    await shared.admin`update session_turns
      set metadata = metadata || jsonb_build_object('providerRecoveryCount', 5)
      where id = ${turn!.id}`;
    const input = {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      reason: "sandbox_command_start_recovery_exhausted",
      sandboxSetupRecoveryExhausted: true,
    } as const;
    expect(
      await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
        ...input,
        attemptId: crypto.randomUUID(),
      }),
    ).toMatchObject({ action: "stale" });
    for (const invalid of [
      { sandboxSetupOutcomeUnknown: true },
      { providerRecoveryCount: 6 },
      { triggerEventId: crypto.randomUUID() },
    ] as const) {
      await expect(
        requestSessionTurnRecovery(client.db, grant.workspaceId!, { ...input, ...invalid }),
      ).rejects.toThrow("unchanged exhausted recovery budget");
    }
    expect(await getSessionTurn(client.db, grant.workspaceId!, turn!.id)).toMatchObject({
      status: "running",
      activeAttemptId: attemptId,
      metadata: { providerRecoveryCount: 5 },
    });
    expect(await requestSessionTurnRecovery(client.db, grant.workspaceId!, input)).toMatchObject({
      action: "recovering",
    });
    await markSessionAttemptQuiesced(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
    });
    const marker = {
      version: 1,
      turnId: turn!.id,
      attemptId,
      reason: "sandbox_command_start_recovery_exhausted",
      setupOutcome: "not_started",
      providerRecoveryCount: 5,
    } as const;
    for (let wake = 0; wake < 3; wake++) {
      expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
        kind: "admission-blocked",
        reason: "sandbox_setup_recovery_exhausted",
        ref: marker,
      });
      expect(
        await claimTestSessionWork(client.db, grant.workspaceId!, session.id, workflowId),
      ).toBeNull();
    }
    const parked = await getSessionTurn(client.db, grant.workspaceId!, turn!.id);
    expect(parked).toMatchObject({
      status: "recovering",
      executionGeneration: turn!.executionGeneration,
      triggerEventId: turn!.triggerEventId,
      activeAttemptId: null,
      metadata: { providerRecoveryCount: 5, sandboxSetupRecoveryExhausted: marker },
    });
    expect(parked?.metadata).not.toHaveProperty("sandboxSetupOutcomeUnknown");
    expect(await getSession(client.db, grant.workspaceId!, session.id)).toMatchObject({
      status: "recovering",
      activeTurnId: turn!.id,
      admissionBlock: null,
    });
  });

  test.each([0, 4, 6])(
    "setup exhaustion rejects an unexhausted or mismatched durable count %s",
    async (count) => {
      const { grant, session } = await fixture();
      await send(grant, session.id, "no premature exhaustion");
      const attemptId = crypto.randomUUID();
      const turn = await claimTestSessionWork(
        client.db,
        grant.workspaceId!,
        session.id,
        `session-${session.id}`,
        {
          attemptId,
        },
      );
      expect(turn).not.toBeNull();
      await shared.admin`update session_turns
      set metadata = metadata || jsonb_build_object('providerRecoveryCount', ${count}::integer)
      where id = ${turn!.id}`;
      await expect(
        requestSessionTurnRecovery(client.db, grant.workspaceId!, {
          sessionId: session.id,
          turnId: turn!.id,
          triggerEventId: turn!.triggerEventId,
          attemptId,
          reason: "sandbox_command_start_recovery_exhausted",
          sandboxSetupRecoveryExhausted: true,
        }),
      ).rejects.toThrow("unchanged exhausted recovery budget");
      const unchanged = await getSessionTurn(client.db, grant.workspaceId!, turn!.id);
      expect(unchanged).toMatchObject({
        status: "running",
        activeAttemptId: attemptId,
        metadata: { providerRecoveryCount: count },
      });
      expect(unchanged?.metadata).not.toHaveProperty("sandboxSetupRecoveryExhausted");
    },
  );

  test.each(["draining", "warm", "teardown"] as const)(
    "rotation recovery parks until the %s lease transition wakes it",
    async (liveness) => {
      const { grant, session } = await fixture();
      await send(grant, session.id, "wait for the rotating sandbox");
      const attemptId = crypto.randomUUID();
      const workflowId = `session-${session.id}`;
      const workflowRunId = crypto.randomUUID();
      const dispatchId = `dispatch-${crypto.randomUUID()}`;
      const turn = await claimTestSessionWork(
        client.db,
        grant.workspaceId!,
        session.id,
        workflowId,
        {
          attemptId,
          workflowRunId,
          dispatchId,
        },
      );
      expect(turn).not.toBeNull();

      const leaseEpoch = 7;
      await shared.admin`
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        instance_id, backend, lease_epoch, resume_backend_id, resume_state,
        rotation_requested_at, rotation_reason, expires_at
      ) values (
        ${grant.accountId}, ${grant.workspaceId!}, ${session.sandboxGroupId},
        ${liveness === "warm" ? "warm" : "draining"}, 0, 'sb-rotation-wait', 'modal', ${leaseEpoch}, 'modal',
        jsonb_build_object(
          'backendId', 'modal',
          'sessionState', jsonb_build_object(
            'providerState', jsonb_build_object('sandboxId', 'sb-rotation-wait')
          )
        ),
        ${liveness === "teardown" ? null : new Date()}, ${liveness === "teardown" ? null : "provider_deadline"}, now() - interval '1 second'
      )`;

      const captureId = crypto.randomUUID();
      if (liveness === "teardown") {
        expect(
          await claimWorkspaceArchiveCapture(client.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sandboxGroupId: session.sandboxGroupId,
            captureId,
            expectedEpoch: leaseEpoch,
            expectedInstanceId: "sb-rotation-wait",
            liveness: "draining",
            captureTimeoutMs: 60_000,
            minIntervalMs: 0,
          }),
        ).toMatchObject({ status: "claimed" });
      }

      expect(
        await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
          sessionId: session.id,
          turnId: turn!.id,
          triggerEventId: turn!.triggerEventId,
          attemptId,
          reason: "sandbox_deadline_rotation",
          detail: {
            sandboxGroupId: session.sandboxGroupId,
            leaseEpoch,
          },
          sandboxLifecycleWait: {
            version: 1,
            sandboxGroupId: session.sandboxGroupId,
            leaseEpoch,
            reason: "rotation_in_progress",
          },
        }),
      ).toMatchObject({ action: "recovering" });
      await markSessionAttemptQuiesced(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        attemptId,
        temporalWorkflowId: workflowId,
        temporalWorkflowRunId: workflowRunId,
        temporalActivityId: dispatchId,
      });

      expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
        kind: "sandbox-lifecycle-wait",
        ref: {
          version: 1,
          sandboxGroupId: session.sandboxGroupId,
          leaseEpoch,
          reason: "rotation_in_progress",
        },
      });
      expect(
        await claimTestSessionWork(client.db, grant.workspaceId!, session.id, workflowId),
      ).toBeNull();

      const wakeBeforeCold = await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
        const [row] = await db
          .select()
          .from(schema.sessionWorkflowWakeOutbox)
          .where(eq(schema.sessionWorkflowWakeOutbox.sessionId, session.id))
          .limit(1);
        return row!;
      });
      if (liveness === "warm") {
        expect(
          await markWarmLeaseInstanceLost(client.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sandboxGroupId: session.sandboxGroupId,
            expectedEpoch: leaseEpoch,
            expectedInstanceId: "sb-rotation-wait",
          }),
        ).toMatchObject({ status: "marked" });
      } else if (liveness === "teardown") {
        expect(
          await releaseWorkspaceArchiveCapture(client.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sandboxGroupId: session.sandboxGroupId,
            captureId,
            expectedEpoch: leaseEpoch,
            expectedInstanceId: "sb-rotation-wait",
          }),
        ).toBe(true);
      } else {
        expect(
          await confirmDrainCold(client.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sandboxGroupId: session.sandboxGroupId,
            expectedEpoch: leaseEpoch,
          }),
        ).toEqual({ wentCold: true });
      }

      const wakeAfterCold = await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
        const [row] = await db
          .select()
          .from(schema.sessionWorkflowWakeOutbox)
          .where(eq(schema.sessionWorkflowWakeOutbox.sessionId, session.id))
          .limit(1);
        return row!;
      });
      expect(wakeAfterCold.reason).toBe("sandbox_lifecycle_advanced");
      expect(wakeAfterCold.wakeRevision).toBeGreaterThan(wakeBeforeCold.wakeRevision);
      expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
        kind: "runnable",
      });

      const resumed = await claimTestSessionWork(
        client.db,
        grant.workspaceId!,
        session.id,
        workflowId,
      );
      expect(resumed).toMatchObject({
        id: turn!.id,
        status: "running",
        executionGeneration: turn!.executionGeneration + 1,
      });
      expect(resumed?.metadata).not.toHaveProperty("sandboxLifecycleWait");
    },
  );

  test.each(["replaced", "another turn replaced it", "no replacement"] as const)(
    "a drain that cannot save a box that cannot start programs releases the turns waiting on it (%s)",
    async (variant) => {
      // A Modal box lost /bin/sh, so a turn asked to replace it, and this
      // turn waits on the rotation. The drain's save keeps failing (the box
      // stays draining, possibly for hours): no turn may wait on it. An
      // ordinary rotation (no turn asked for a process-start replacement)
      // keeps its waiters.
      const queries = dbQueries as Partial<typeof dbQueries>;
      const readReplacement = queries.readSessionTurnSandboxBoxNotSaved;
      const releaseWaiters = queries.releaseSandboxProcessStartReplacementWaiters;
      expect(typeof readReplacement).toBe("function");
      expect(typeof releaseWaiters).toBe("function");
      if (!readReplacement || !releaseWaiters) return;
      const { grant, session } = await fixture();
      const workspaceId = grant.workspaceId!;
      await send(grant, session.id, "my box lost its shell");
      const attemptId = crypto.randomUUID();
      const workflowId = `session-${session.id}`;
      const workflowRunId = crypto.randomUUID();
      const dispatchId = `dispatch-${crypto.randomUUID()}`;
      const turn = await claimTestSessionWork(client.db, workspaceId, session.id, workflowId, {
        attemptId,
        workflowRunId,
        dispatchId,
      });
      expect(turn).not.toBeNull();
      const leaseEpoch = 7;
      await shared.admin`
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        instance_id, backend, lease_epoch, resume_backend_id, resume_state,
        rotation_requested_at, rotation_reason, expires_at
      ) values (
        ${grant.accountId}, ${workspaceId}, ${session.sandboxGroupId},
        'draining', 0, 'sb-no-shell', 'modal', ${leaseEpoch}, 'modal',
        jsonb_build_object(
          'backendId', 'modal',
          'sessionState', jsonb_build_object(
            'providerState', jsonb_build_object('sandboxId', 'sb-no-shell')
          )
        ),
        now(), 'operator', now() - interval '1 second'
      )`;
      if (variant === "replaced") {
        const appended = await appendSessionEventsForTurnAttempt(
          client.db,
          workspaceId,
          session.id,
          turn!.id,
          turn!.executionGeneration,
          attemptId,
          [
            {
              type: "sandbox.operation.started",
              payload: {
                name: dbQueries.SANDBOX_PROCESS_START_RESTART_OPERATION,
                reason: "process_start_failed",
                sandboxGroupId: session.sandboxGroupId,
                leaseEpoch,
              },
            },
          ],
        );
        expect(appended.accepted).toBe(true);
      }
      if (variant === "another turn replaced it") {
        await appendSessionEvents(client.db, workspaceId, session.id, [
          {
            type: "sandbox.operation.started",
            payload: {
              name: dbQueries.SANDBOX_PROCESS_START_RESTART_OPERATION,
              reason: "process_start_failed",
              sandboxGroupId: session.sandboxGroupId,
              leaseEpoch,
            },
          },
        ]);
      }
      const notSaved = async () =>
        await readReplacement(client.db, workspaceId, { sessionId: session.id, turnId: turn!.id });
      // Nothing failed to save yet: every turn waits for the replacement.
      expect(await notSaved()).toBeNull();
      const wait = {
        version: 1 as const,
        sandboxGroupId: session.sandboxGroupId,
        leaseEpoch,
        reason: "rotation_in_progress" as const,
      };
      expect(
        await requestSessionTurnRecovery(client.db, workspaceId, {
          sessionId: session.id,
          turnId: turn!.id,
          triggerEventId: turn!.triggerEventId,
          attemptId,
          reason: "sandbox_lifecycle_transition",
          detail: { sandboxGroupId: session.sandboxGroupId, leaseEpoch },
          sandboxLifecycleWait: wait,
        }),
      ).toMatchObject({ action: "recovering" });
      await markSessionAttemptQuiesced(client.db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId: session.id,
        attemptId,
        temporalWorkflowId: workflowId,
        temporalWorkflowRunId: workflowRunId,
        temporalActivityId: dispatchId,
      });
      const waiting = { kind: "sandbox-lifecycle-wait" as const, ref: wait };
      expect(await peekSessionWork(client.db, workspaceId, session.id)).toEqual(waiting);
      const wake = async () =>
        await withWorkspaceRls(client.db, workspaceId, async (db) => {
          const [row] = await db
            .select()
            .from(schema.sessionWorkflowWakeOutbox)
            .where(eq(schema.sessionWorkflowWakeOutbox.sessionId, session.id))
            .limit(1);
          return row!;
        });
      const before = await wake();

      // Another box (an older epoch) is not this one.
      expect(
        await releaseWaiters(client.db, {
          workspaceId,
          sandboxGroupId: session.sandboxGroupId,
          leaseEpoch: leaseEpoch - 1,
        }),
      ).toBe(0);
      expect(await peekSessionWork(client.db, workspaceId, session.id)).toEqual(waiting);

      const released = await releaseWaiters(client.db, {
        workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        leaseEpoch,
      });
      // The box itself stays fenced and draining either way.
      const lease = await dbQueries.readLease(client.db, workspaceId, session.sandboxGroupId);
      expect(lease).toMatchObject({ liveness: "draining", leaseEpoch, instanceId: "sb-no-shell" });
      expect(lease?.rotationRequestedAt).not.toBeNull();
      if (variant === "no replacement") {
        expect(released).toBe(0);
        expect(await notSaved()).toBeNull();
        expect(await peekSessionWork(client.db, workspaceId, session.id)).toEqual(waiting);
        expect((await wake()).wakeRevision).toBe(before.wakeRevision);
        return;
      }
      expect(released).toBe(1);
      const after = await wake();
      expect(after.reason).toBe("sandbox_lifecycle_advanced");
      expect(after.wakeRevision).toBeGreaterThan(before.wakeRevision);
      expect(await peekSessionWork(client.db, workspaceId, session.id)).toEqual({
        kind: "runnable",
      });
      // The next failed save finds no one left to release: the released turn
      // is not woken again.
      expect(
        await releaseWaiters(client.db, {
          workspaceId,
          sandboxGroupId: session.sandboxGroupId,
          leaseEpoch,
        }),
      ).toBe(0);
      expect((await wake()).wakeRevision).toBe(after.wakeRevision);
      const next = await claimTestSessionWork(client.db, workspaceId, session.id, workflowId);
      expect(next).toMatchObject({ id: turn!.id, status: "running" });
      expect(next?.metadata).not.toHaveProperty("sandboxLifecycleWait");
      // The released attempt, and a person's later retry of this turn, read
      // the unsaved box and stop with clear copy instead of parking again.
      expect(await notSaved()).toEqual({ sandboxGroupId: session.sandboxGroupId, leaseEpoch });

      // Another session on the same box starts waiting after the first
      // release; the next failed save releases it.
      const sibling = await createSession(client.db, {
        accountId: grant.accountId,
        workspaceId,
        initialMessage: "sibling",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium" as const,
        latencyMode: "standard" as const,
        sandboxBackend: "none",
        sandboxGroupId: session.sandboxGroupId,
      });
      await send(grant, sibling.id, "the sibling runs something");
      const siblingTurn = await waitOnBoxRotation(grant, sibling, leaseEpoch);
      expect(
        await releaseWaiters(client.db, {
          workspaceId,
          sandboxGroupId: session.sandboxGroupId,
          leaseEpoch,
        }),
      ).toBe(1);
      expect(await peekSessionWork(client.db, workspaceId, sibling.id)).toEqual({
        kind: "runnable",
      });
      expect(
        await readReplacement(client.db, workspaceId, {
          sessionId: sibling.id,
          turnId: siblingTurn.id,
        }),
      ).toEqual({ sandboxGroupId: session.sandboxGroupId, leaseEpoch });
      // The first session's turn is not released again.
      expect((await wake()).wakeRevision).toBe(after.wakeRevision);
    },
  );

  test("a release takes the session lock before the turn lock", async () => {
    // Every writer locks a session before its turns. Clearing a turn's wait
    // also locks its session (the turn's archive guard), so a release that
    // locked the turn first deadlocked with a writer that holds the session
    // and then asks for the turn, as turn recovery does.
    const leaseEpoch = 5;
    const { grant, session } = await fixture();
    const workspaceId = grant.workspaceId!;
    await send(grant, session.id, "my box lost its shell");
    await shared.admin`
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        instance_id, backend, lease_epoch, resume_backend_id, resume_state,
        rotation_requested_at, rotation_reason, expires_at
      ) values (
        ${grant.accountId}, ${workspaceId}, ${session.sandboxGroupId},
        'draining', 0, 'sb-lock-order', 'modal', ${leaseEpoch}, 'modal',
        jsonb_build_object(
          'backendId', 'modal',
          'sessionState', jsonb_build_object(
            'providerState', jsonb_build_object('sandboxId', 'sb-lock-order')
          )
        ),
        now(), 'operator', now() - interval '1 second'
      )`;
    const turn = await waitOnBoxRotation(grant, session, leaseEpoch);
    await appendSessionEvents(client.db, workspaceId, session.id, [
      {
        type: "sandbox.operation.started",
        payload: {
          name: dbQueries.SANDBOX_PROCESS_START_RESTART_OPERATION,
          reason: "process_start_failed",
          sandboxGroupId: session.sandboxGroupId,
          leaseEpoch,
        },
      },
    ]);

    const writer = await shared.admin.reserve();
    let open = false;
    try {
      await writer`begin`;
      open = true;
      await writer`select id from sessions where id = ${session.id} for no key update`;
      const [{ pid: writerPid } = { pid: 0 }] = await writer<{ pid: number }[]>`
        select pg_backend_pid() as pid`;
      const release = dbQueries.releaseSandboxProcessStartReplacementWaiters(client.db, {
        workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        leaseEpoch,
      });
      let blocked = false;
      for (let polls = 0; polls < 200 && !blocked; polls += 1) {
        const [row] = await shared.admin<{ waiting: number }[]>`
          select count(*)::int as waiting from pg_stat_activity
          where ${writerPid}::int = any(pg_blocking_pids(pid))`;
        blocked = (row?.waiting ?? 0) > 0;
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(blocked).toBe(true);
      // The writer now asks for the turn. The release must not be holding it.
      const writerGotTurn = await writer`
        select id from session_turns where id = ${turn.id} for update`.then(
        () => true,
        (error: { code?: string }) => {
          if (error?.code === "40P01") return false;
          throw error;
        },
      );
      if (writerGotTurn) await writer`commit`;
      else await writer`rollback`;
      open = false;
      const released = await release.then(
        (count) => count,
        (error: { code?: string; cause?: { code?: string } }) => {
          if (error?.code === "40P01" || error?.cause?.code === "40P01") return "deadlock";
          throw error;
        },
      );
      expect({ writerGotTurn, released }).toEqual({ writerGotTurn: true, released: 1 });
    } finally {
      if (open) await writer`rollback`.catch(() => {});
      writer.release();
    }
  }, 60_000);

  test("a release locks the turns it wakes in turn-id order", async () => {
    // Two sessions share a box that cannot start programs, and both wait on
    // its replacement. Every multi-turn writer locks turns in id order; a
    // release that locked them in scan order could deadlock with another
    // release for the same box or with any such writer. While the
    // lower-id turn is locked elsewhere, the release must hold no lock on the
    // higher-id one.
    const leaseEpoch = 3;
    // Only a scan that meets the higher id first can tell the orders apart,
    // so set up until the waiting turns' natural scan order puts it first.
    // Some plans (a merge join) already scan in id order; after a few tries
    // the last setup is used as is, and the fixed release still passes.
    let setup:
      | {
          workspaceId: string;
          sandboxGroupId: string;
          lower: string;
          higher: string;
        }
      | undefined;
    for (let tries = 0; tries < 8; tries += 1) {
      const { grant, session: first } = await fixture();
      const workspaceId = grant.workspaceId!;
      const second = await createSession(client.db, {
        accountId: grant.accountId,
        workspaceId,
        initialMessage: "second",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium" as const,
        latencyMode: "standard" as const,
        sandboxBackend: "none",
        sandboxGroupId: first.sandboxGroupId,
      });
      await send(grant, first.id, "first waits");
      await send(grant, second.id, "second waits");
      await shared.admin`
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        instance_id, backend, lease_epoch, resume_backend_id, resume_state,
        rotation_requested_at, rotation_reason, expires_at
      ) values (
        ${grant.accountId}, ${workspaceId}, ${first.sandboxGroupId},
        'draining', 0, 'sb-shared-no-shell', 'modal', ${leaseEpoch}, 'modal',
        jsonb_build_object(
          'backendId', 'modal',
          'sessionState', jsonb_build_object(
            'providerState', jsonb_build_object('sandboxId', 'sb-shared-no-shell')
          )
        ),
        now(), 'operator', now() - interval '1 second'
      )`;
      await waitOnBoxRotation(grant, first, leaseEpoch);
      await waitOnBoxRotation(grant, second, leaseEpoch);
      const scanned = await withWorkspaceSessionActivityRls(client.db, workspaceId, async (db) =>
        (
          await db.execute(sql`select turn.id::text as id
            from sessions session
            join session_turns turn
              on turn.workspace_id = session.workspace_id
              and turn.session_id = session.id
              and turn.id = session.active_turn_id
            where session.workspace_id = ${workspaceId}
              and session.sandbox_group_id = ${first.sandboxGroupId}
              and session.status = 'recovering'
              and turn.status = 'recovering'
              and turn.metadata ? 'sandboxLifecycleWait'`)
        ).map((row: unknown) => String((row as { id: string }).id)),
      );
      expect(scanned).toHaveLength(2);
      const [lower, higher] = [...scanned].sort();
      await appendSessionEvents(client.db, workspaceId, first.id, [
        {
          type: "sandbox.operation.started",
          payload: {
            name: dbQueries.SANDBOX_PROCESS_START_RESTART_OPERATION,
            reason: "process_start_failed",
            sandboxGroupId: first.sandboxGroupId,
            leaseEpoch,
          },
        },
      ]);
      setup = {
        workspaceId,
        sandboxGroupId: first.sandboxGroupId,
        lower: lower!,
        higher: higher!,
      };
      if (scanned[0] === higher) break;
    }
    if (!setup) throw new Error("No waiting turns were set up");
    const { workspaceId, sandboxGroupId, lower, higher } = setup;

    const holder = await shared.admin.reserve();
    let open = false;
    try {
      await holder`begin`;
      open = true;
      await holder`select id from session_turns where id = ${lower} for update`;
      const [{ pid: holderPid } = { pid: 0 }] = await holder<{ pid: number }[]>`
        select pg_backend_pid() as pid`;
      const release = dbQueries.releaseSandboxProcessStartReplacementWaiters(client.db, {
        workspaceId,
        sandboxGroupId,
        leaseEpoch,
      });
      // Wait until the release is blocked behind the lower-id turn's lock.
      let blocked = false;
      for (let polls = 0; polls < 200 && !blocked; polls += 1) {
        const [row] = await shared.admin<{ waiting: number }[]>`
          select count(*)::int as waiting from pg_stat_activity
          where ${holderPid}::int = any(pg_blocking_pids(pid))`;
        blocked = (row?.waiting ?? 0) > 0;
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(blocked).toBe(true);
      // The higher-id turn is still free: the release locks in id order.
      const free = await shared.admin`
        select id from session_turns where id = ${higher} for update nowait`.then(
        () => true,
        (error: { code?: string }) => {
          if (error?.code === "55P03") return false;
          throw error;
        },
      );
      await holder`commit`;
      open = false;
      expect(await release).toBe(2);
      expect(free).toBe(true);
    } finally {
      if (open) await holder`rollback`.catch(() => {});
      holder.release();
    }
  }, 180_000);

  test("an accepted Steer outranks retryable recovery for the exact live attempt", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run the predecessor");
    const attemptId = crypto.randomUUID();
    const workflowId = `session-${session.id}`;
    const predecessor = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
      { attemptId },
    );
    expect(predecessor).not.toBeNull();
    const replacement = await send(grant, session.id, "use this direction", "steer_now");

    expect(
      await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: predecessor!.id,
        triggerEventId: predecessor!.triggerEventId,
        attemptId,
        reason: "provider_unavailable",
        detail: { code: "provider_unavailable", retryable: true, continueDelayMs: 2_000 },
      }),
    ).toMatchObject({ action: "stale", events: [] });
    expect((await getSessionTurn(client.db, grant.workspaceId!, predecessor!.id))?.status).toBe(
      "running",
    );
    expect(
      (await listSessionEvents(client.db, grant.workspaceId!, session.id)).some(
        (event) => event.type === "turn.recovery.requested",
      ),
    ).toBe(false);

    const settled = await settleSessionAttemptInterruptions(
      client.db,
      grant.workspaceId!,
      session.id,
      attemptId,
    );
    expect(settled).toMatchObject({ outcome: "superseded" });
    const repairWake = await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      const [row] = await db
        .select()
        .from(schema.sessionWorkflowWakeOutbox)
        .where(eq(schema.sessionWorkflowWakeOutbox.sessionId, session.id))
        .limit(1);
      return row;
    });
    expect(repairWake).toMatchObject({
      controlRevision: repairWake?.wakeRevision,
    });
    expect(repairWake!.wakeRevision).toBeGreaterThan(replacement.wakeRevision);

    // Presentation metadata is intentionally tolerant and must never own the
    // admission fence. The interruption ledger still blocks this claim.
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      const current = await getSessionTurn(client.db, grant.workspaceId!, replacement.turn.id);
      await db
        .update(schema.sessionTurns)
        .set({
          metadata: {
            ...(current?.metadata ?? {}),
            delivery: "steer",
            replacedAttemptId: "malformed",
            interruptionCount: "malformed",
          },
        })
        .where(eq(schema.sessionTurns.id, replacement.turn.id));
    });
    expect(
      await claimTestSessionWork(client.db, grant.workspaceId!, session.id, workflowId),
    ).toBeNull();
    await markSessionAttemptQuiesced(client.db, {
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      attemptId,
      temporalWorkflowId: workflowId,
    });
    const claimed = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
    );
    expect(claimed?.id).toBe(replacement.turn.id);
  });

  test("the decision a settlement applied stays readable for the exact attempt", async () => {
    // A Postgres session loop that re-attaches to a turn after the loop that
    // settled its interruption stopped before cancelling it gets `stale` from
    // its own settlement and must still cancel the turn.
    const { grant, session } = await fixture();
    await send(grant, session.id, "run the predecessor");
    const attemptId = crypto.randomUUID();
    const workflowId = `session-${session.id}`;
    const predecessor = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
      { attemptId },
    );
    expect(predecessor).not.toBeNull();
    await send(grant, session.id, "use this direction", "steer_now");
    // Live: the settlement applies it, not the read.
    expect(
      await appliedSessionAttemptInterruptionDecision(
        client.db,
        grant.workspaceId!,
        session.id,
        attemptId,
      ),
    ).toBeNull();
    expect(
      await settleSessionAttemptInterruptions(client.db, grant.workspaceId!, session.id, attemptId),
    ).toMatchObject({ action: "continue", outcome: "superseded" });

    expect(
      await settleSessionAttemptInterruptions(client.db, grant.workspaceId!, session.id, attemptId),
    ).toMatchObject({ action: "stale", events: [] });
    expect(
      await appliedSessionAttemptInterruptionDecision(
        client.db,
        grant.workspaceId!,
        session.id,
        attemptId,
      ),
    ).toBe("continue");
    expect(
      await appliedSessionAttemptInterruptionDecision(
        client.db,
        grant.workspaceId!,
        session.id,
        crypto.randomUUID(),
      ),
    ).toBeNull();
  });

  test("Steer supersedes an ownerless recovery turn but waits for its physical receipt", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run the predecessor");
    const attemptId = crypto.randomUUID();
    const workflowId = `session-${session.id}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = `dispatch-${crypto.randomUUID()}`;
    const predecessor = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
      { attemptId, workflowRunId, dispatchId },
    );
    expect(predecessor).not.toBeNull();
    expect(
      await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: predecessor!.id,
        triggerEventId: predecessor!.triggerEventId,
        attemptId,
        reason: "provider_unavailable",
        detail: { code: "provider_unavailable", retryable: true, continueDelayMs: 2_000 },
      }),
    ).toMatchObject({ action: "recovering" });

    const replacement = await send(grant, session.id, "change direction now", "steer");
    expect(replacement.interruptionCount).toBe(0);
    expect((await getSessionTurn(client.db, grant.workspaceId!, predecessor!.id))?.status).toBe(
      "superseded",
    );
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "cancellation-wait",
      attemptId,
    });
    expect(
      await reconcileSessionAttemptQuiescence(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        attemptId,
        temporalWorkflowId: workflowId,
        temporalWorkflowRunId: workflowRunId,
        temporalActivityId: dispatchId,
        activitySettled: true,
      }),
    ).toMatchObject({ action: "quiesced" });
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "runnable",
    });
    const claimed = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
    );
    expect(claimed?.id).toBe(replacement.turn.id);
  });

  test("session discovery is compact-by-query and cursor-stable", async () => {
    const { grant, session: first } = await fixture();
    const hugeTitle = "界😀".repeat(100_000);
    const goalChunk = "goal-😀";
    const hugeGoal = goalChunk.repeat(
      Math.floor(SESSION_GOAL_TEXT_MAX_BYTES / Buffer.byteLength(goalChunk, "utf8")),
    );
    const second = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "second",
      resources: [],
      metadata: { mustNeverLeak: "x".repeat(100_000) },
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
    });
    const third = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "third",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      parentSessionId: second.id,
    });
    expect(
      await updateSessionTitle(client.db, {
        workspaceId: grant.workspaceId!,
        sessionId: second.id,
        title: hugeTitle,
        source: "user",
      }),
    ).toMatchObject({ updated: true, title: hugeTitle });
    expect(
      await updateSessionTitle(client.db, {
        workspaceId: grant.workspaceId!,
        sessionId: third.id,
        title: hugeTitle,
        source: "user",
      }),
    ).toMatchObject({ updated: true, title: hugeTitle });
    await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: third.id,
      text: hugeGoal,
      createdBy: "api",
    });
    await controlSession(grant, second.id, "pause");
    await appendSessionEvents(client.db, grant.workspaceId!, second.id, [
      { type: "user.message", payload: { text: "p".repeat(20_000) } },
    ]);

    const all = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
      limit: 3,
      includeLastMessage: true,
    });
    const projectedSecond = all.sessions.find((entry) => entry.id === second.id)!;
    const projectedThird = all.sessions.find((entry) => entry.id === third.id)!;
    expect(projectedSecond.latestMessage?.preview).toHaveLength(600);
    expect(projectedSecond.latestMessage?.previewOriginalChars).toBeGreaterThan(600);
    expect(projectedSecond.latestMessage?.previewOriginalChars).toBe(20_000);
    expect(Array.from(projectedSecond.title!)).toHaveLength(200);
    expect(projectedSecond.titleOriginalChars).toBe(200_000);
    expect(Array.from(projectedThird.goal!.text)).toHaveLength(600);
    expect(projectedThird.goal?.textOriginalChars).toBe(Array.from(hugeGoal).length);
    expect(projectedThird.effectiveControl).toEqual({
      state: "paused",
      primaryBlocker: {
        kind: "session",
        sessionId: second.id,
        displayName: projectedSecond.title!,
        displayNameOriginalChars: 200_000,
      },
      additionalBlockerCount: 0,
    });
    expect(projectedThird.effectiveControl).not.toHaveProperty("blockers");
    expect(projectedThird.effectiveControl).not.toHaveProperty("resumeOptions");
    expect(Buffer.byteLength(JSON.stringify(all), "utf8")).toBeLessThan(10_000);
    expect(JSON.stringify(projectedSecond)).not.toContain("mustNeverLeak");

    const pageOne = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
      limit: 2,
    });
    expect(pageOne).toMatchObject({ total: 3, hasMore: true });
    expect(pageOne.sessions).toHaveLength(2);
    expect(pageOne.sessions.every((entry) => entry.latestMessage === null)).toBeTrue();
    expect(pageOne.nextCursor).toBeTruthy();

    const pageTwo = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
      limit: 2,
      cursor: pageOne.nextCursor!,
    });
    expect(pageTwo.sessions).toHaveLength(1);
    expect(pageTwo.sessions[0]!.latestMessage).toBeNull();
    expect(pageTwo.hasMore).toBe(false);
    expect(new Set([...pageOne.sessions, ...pageTwo.sessions].map((entry) => entry.id))).toEqual(
      new Set([first.id, second.id, third.id]),
    );

    const roots = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
      limit: 10,
      parentSessionId: null,
      subjectId: grant.subjectId,
    });
    expect(roots.total).toBe(2);
    expect(new Set(roots.sessions.map((entry) => entry.id))).toEqual(
      new Set([first.id, second.id]),
    );

    const children = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
      limit: 10,
      parentSessionId: second.id,
      subjectId: grant.subjectId,
    });
    expect(children.total).toBe(1);
    expect(children.sessions[0]).toMatchObject({
      id: third.id,
      parentSessionId: second.id,
    });

    const search = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
      limit: 10,
      query: "goal",
      subjectId: grant.subjectId,
    });
    expect(search.total).toBe(1);
    expect(search.sessions[0]?.id).toBe(third.id);
    expect(search.sessions[0]?.workDiscovery.match).toMatchObject({
      class: "goal",
      field: "goal",
    });
    const promptOnlySearch = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
      limit: 10,
      query: "third",
      subjectId: grant.subjectId,
    });
    expect(promptOnlySearch).toMatchObject({ total: 0, sessions: [] });
    const paths = await listSessionDiscoveryAncestorPaths(client.db, grant.workspaceId!, [
      third.id,
    ]);
    expect(paths.get(third.id)?.map((entry) => entry.id)).toEqual([second.id]);
    const exactOnlyPaths = await listSessionDiscoveryAncestorPaths(
      client.db,
      grant.workspaceId!,
      [third.id],
      { kind: "scoped", rootSessionIds: [], sessionIds: [third.id] },
    );
    expect(exactOnlyPaths.get(third.id)).toBeUndefined();
  });

  test("discovery and monitoring omit a human prompt until its turn is claimed", async () => {
    const { grant, session } = await fixture();
    const workflowId = session.temporalWorkflowId ?? `session-${session.id}`;
    const first = await send(grant, session.id, "already-running orchestrator prompt");
    const firstAttemptId = crypto.randomUUID();
    const runningTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
      { attemptId: firstAttemptId },
    );
    expect(runningTurn?.id).toBe(first.turn.id);
    const started = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      runningTurn!.id,
      runningTurn!.executionGeneration,
      firstAttemptId,
      [
        {
          type: "turn.started",
          payload: { triggerEventId: runningTurn!.triggerEventId },
        },
        { type: "agent.message.completed", payload: { text: "previous claimed response" } },
      ],
    );
    expect(started.accepted).toBe(true);
    const queuedText = "delegate this newly queued issue";
    const accepted = await send(grant, session.id, queuedText);
    expect(accepted.turn).toMatchObject({ status: "queued", startedAt: null });
    const deletedText = "private prompt deleted before any claim";
    const deleted = await send(grant, session.id, deletedText);
    await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        deleteSessionQueueItemInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          turnId: deleted.turn.id,
          expectedTurnVersion: deleted.turn.version,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          reason: "never model input",
        }),
      ),
    );
    expect(await getSessionTurn(client.db, grant.workspaceId!, deleted.turn.id)).toMatchObject({
      status: "cancelled",
      startedAt: null,
    });

    const waiting = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
      limit: 10,
      includeLastMessage: true,
    });
    expect(waiting.sessions.find((entry) => entry.id === session.id)).toMatchObject({
      queuedPromptCount: 1,
      latestMessage: { type: "agent.message.completed", preview: "previous claimed response" },
    });

    const monitoringTail = await listSessionEventPage(client.db, grant.workspaceId!, session.id, {
      direction: "before",
      limit: 50,
      payloadMode: "summary",
      excludeUnclaimedHumanPrompts: true,
    });
    expect(JSON.stringify(monitoringTail.events)).not.toContain(queuedText);
    expect(JSON.stringify(monitoringTail.events)).not.toContain(deletedText);
    const monitoringNewestPrompt = await listSessionEventPage(
      client.db,
      grant.workspaceId!,
      session.id,
      {
        direction: "before",
        limit: 1,
        includeTypes: ["user.message"],
        payloadMode: "summary",
        excludeUnclaimedHumanPrompts: true,
      },
    );
    expect(monitoringNewestPrompt.events.map((event) => event.payload)).toEqual([
      expect.objectContaining({ text: "already-running orchestrator prompt" }),
    ]);

    // Without the agent-monitoring option (REST, SSE replay, forensic reads) the
    // exact stored queue row stays visible at its own sequence.
    const exactTail = await listSessionEventPage(client.db, grant.workspaceId!, session.id, {
      direction: "before",
      limit: 50,
      payloadMode: "summary",
    });
    const queuedRow = exactTail.events.find((event) => event.id === accepted.acceptedEventId);
    expect(queuedRow).toMatchObject({
      type: "user.message",
      payload: expect.objectContaining({ text: queuedText }),
    });
    expect(JSON.stringify(exactTail.events)).toContain(deletedText);
    expect(exactTail.events.filter((event) => event.type === "user.message")).toHaveLength(
      monitoringTail.events.filter((event) => event.type === "user.message").length + 2,
    );
    expect(
      exactTail.events
        .filter((event) => event.type !== "user.message")
        .map((event) => [event.id, event.sequence]),
    ).toEqual(
      monitoringTail.events
        .filter((event) => event.type !== "user.message")
        .map((event) => [event.id, event.sequence]),
    );

    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: runningTurn!.id,
      triggerEventId: runningTurn!.triggerEventId,
      attemptId: firstAttemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { output: "delegated current issue" } }],
    });
    const claimed = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
    );
    expect(claimed?.id).toBe(accepted.turn.id);
    expect(await getSessionTurn(client.db, grant.workspaceId!, claimed!.id)).toMatchObject({
      status: "running",
      startedAt: expect.any(String),
    });

    const claimedNewestPrompt = await listSessionEventPage(
      client.db,
      grant.workspaceId!,
      session.id,
      {
        direction: "before",
        limit: 1,
        includeTypes: ["user.message"],
        payloadMode: "summary",
        excludeUnclaimedHumanPrompts: true,
      },
    );
    expect(claimedNewestPrompt.events).toEqual([
      expect.objectContaining({
        id: accepted.acceptedEventId,
        sequence: queuedRow!.sequence,
        type: "user.message",
        payload: expect.objectContaining({ text: queuedText }),
      }),
    ]);

    // The deleted prompt was never claimed, so it stays hidden even though it is
    // newer than the claimed prompt; the claimed prompt is the latest message.
    const running = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
      limit: 10,
      includeLastMessage: true,
    });
    expect(running.sessions.find((entry) => entry.id === session.id)).toMatchObject({
      queuedPromptCount: 0,
      latestMessage: { type: "user.message", preview: queuedText },
    });
    const claimedTail = await listSessionEventPage(client.db, grant.workspaceId!, session.id, {
      direction: "before",
      limit: 50,
      payloadMode: "summary",
      excludeUnclaimedHumanPrompts: true,
    });
    expect(JSON.stringify(claimedTail.events)).toContain(queuedText);
    expect(JSON.stringify(claimedTail.events)).not.toContain(deletedText);

    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: claimed!.id,
      triggerEventId: claimed!.triggerEventId,
      attemptId: claimed!.activeAttemptId!,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { output: "delegated" } }],
    });
    const completed = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
      limit: 10,
      includeLastMessage: true,
    });
    expect(completed.sessions.find((entry) => entry.id === session.id)).toMatchObject({
      queuedPromptCount: 0,
      latestMessage: { type: "user.message", preview: queuedText },
    });
  });

  test("session discovery preserves exact keysets and hands concurrent changes to the next scan", async () => {
    const { grant, session: first } = await fixture();
    const sessions = [first];
    for (let index = 1; index < 5; index += 1) {
      sessions.push(
        await createSession(client.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          initialMessage: `equal-timestamp-${index}`,
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium" as const,
          latencyMode: "standard" as const,
          sandboxBackend: "none",
        }),
      );
    }
    const exactEqualTimestamp = "2020-01-02T03:04:05.123456Z";
    // One semantic transaction deliberately gives every row the same timestamp
    // and activity revision. The id suffix must still make the keyset exact.
    await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
      db.execute(sql`
        update sessions
        set created_at = ${exactEqualTimestamp}::text::timestamptz,
            updated_at = ${exactEqualTimestamp}::text::timestamptz
        where workspace_id = ${grant.workspaceId!}
      `),
    );
    const equalRevision = await readSessionActivityRevision(grant.workspaceId!, first.id);

    const expectedEqualOrder = sessions
      .map((session) => session.id)
      .sort()
      .reverse();
    const createdIds: string[] = [];
    let createdCursor: Parameters<typeof listSessionDiscoverySummaries>[2]["cursor"];
    do {
      const page = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
        limit: 2,
        orderBy: "createdAt",
        ...(createdCursor ? { cursor: createdCursor } : {}),
      });
      expect(page.orderBy).toBe("createdAt");
      expect(page.sessions.map((session) => session.sortAt)).toEqual(
        page.sessions.map(() => exactEqualTimestamp),
      );
      for (const session of page.sessions) {
        expect(createdIds).not.toContain(session.id);
        createdIds.push(session.id);
      }
      createdCursor = page.nextCursor ?? undefined;
      if (createdCursor) {
        expect(createdCursor.sortAt).toBe(exactEqualTimestamp);
        expect(createdCursor.sortRevision).toBe("0");
        expect(createdCursor.snapshotAt).toBe(page.snapshotAt);
        expect(createdCursor.snapshotRevision).toBe("0");
      }
    } while (createdCursor);
    expect(createdIds).toEqual(expectedEqualOrder);

    const firstUpdatedPage = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
      limit: 2,
      orderBy: "updatedAt",
    });
    expect(firstUpdatedPage.sessions.map((session) => session.id)).toEqual(
      expectedEqualOrder.slice(0, 2),
    );
    expect(firstUpdatedPage.nextCursor?.sortAt).toBe(exactEqualTimestamp);
    expect(firstUpdatedPage.nextCursor?.sortRevision).toBe(equalRevision);
    const movedId = expectedEqualOrder.at(-1)!;
    const newcomer = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "inserted-after-snapshot",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
    });
    await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
      db.execute(sql`
        update sessions
        set updated_at = ${firstUpdatedPage.snapshotAt}::text::timestamptz
          + interval '1 microsecond'
        where workspace_id = ${grant.workspaceId!} and id = ${movedId}
      `),
    );
    await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
      db.execute(sql`
        update sessions
        set updated_at = ${firstUpdatedPage.snapshotAt}::text::timestamptz
          + interval '2 microseconds'
        where workspace_id = ${grant.workspaceId!} and id = ${newcomer.id}
      `),
    );

    const oldTraversalIds = firstUpdatedPage.sessions.map((session) => session.id);
    let oldCursor = firstUpdatedPage.nextCursor ?? undefined;
    while (oldCursor) {
      const page = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
        limit: 2,
        orderBy: "updatedAt",
        cursor: oldCursor,
      });
      expect(page.snapshotAt).toBe(firstUpdatedPage.snapshotAt);
      expect(page.snapshotRevision).toBe(firstUpdatedPage.snapshotRevision);
      for (const session of page.sessions) {
        expect(oldTraversalIds).not.toContain(session.id);
        oldTraversalIds.push(session.id);
      }
      oldCursor = page.nextCursor ?? undefined;
    }
    expect(new Set(oldTraversalIds)).toEqual(
      new Set(expectedEqualOrder.filter((id) => id !== movedId)),
    );
    expect(oldTraversalIds).not.toContain(newcomer.id);

    const changedIds: string[] = [];
    let changedCursor: Parameters<typeof listSessionDiscoverySummaries>[2]["cursor"];
    do {
      const page = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
        limit: 1,
        orderBy: "updatedAt",
        updatedAfter: firstUpdatedPage.updatedThrough!,
        ...(changedCursor ? { cursor: changedCursor } : {}),
      });
      expect(page.updatedAfter).toBe(firstUpdatedPage.updatedThrough);
      for (const session of page.sessions) {
        expect(changedIds).not.toContain(session.id);
        changedIds.push(session.id);
      }
      changedCursor = page.nextCursor ?? undefined;
    } while (changedCursor);
    expect(changedIds).toContain(newcomer.id);
    expect(changedIds).toContain(movedId);
    expect(new Set([...oldTraversalIds, ...changedIds])).toEqual(
      new Set([...expectedEqualOrder, newcomer.id]),
    );
    await expect(
      listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
        limit: 1,
        orderBy: "createdAt",
        updatedAfter: firstUpdatedPage.updatedThrough!,
      }),
    ).rejects.toThrow("updatedAfter requires orderBy=updatedAt");
  });

  test("session discovery cannot lose rows that cross a timestamp cursor below the returned watermark", async () => {
    const { grant, session: newest } = await fixture();
    const second = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "revision-second",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
    });
    const third = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "revision-third",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
    });
    const moved = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "revision-moved",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
    });

    await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
      db.execute(sql`
        update sessions
        set updated_at = case id
              when ${newest.id} then '2020-01-01T00:00:10Z'::timestamptz
              when ${second.id} then '2020-01-01T00:00:09Z'::timestamptz
              when ${third.id} then '2020-01-01T00:00:08Z'::timestamptz
              when ${moved.id} then '2020-01-01T00:00:05Z'::timestamptz
            end
        where workspace_id = ${grant.workspaceId!}
      `),
    );

    const firstPage = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
      limit: 2,
      orderBy: "updatedAt",
    });
    expect(firstPage.sessions.map((session) => session.id)).toEqual([newest.id, second.id]);

    // This is the exact missed-row shape from the independent review: an
    // unvisited 5 moves above the 9 cursor but remains far below the old
    // timestamp watermark. Repeat the same timestamp to prove equal clocks do
    // not collapse two semantic updates into one ordering fact.
    await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
      db.execute(sql`
        update sessions set updated_at = '2020-01-01T00:00:09.5Z'::timestamptz
        where workspace_id = ${grant.workspaceId!} and id = ${moved.id}
      `),
    );
    const firstMoveRevision = await readSessionActivityRevision(grant.workspaceId!, moved.id);
    await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
      db.execute(sql`
        update sessions set updated_at = '2020-01-01T00:00:09.5Z'::timestamptz
        where workspace_id = ${grant.workspaceId!} and id = ${moved.id}
      `),
    );
    const repeatedMoveRevision = await readSessionActivityRevision(grant.workspaceId!, moved.id);
    expect(BigInt(repeatedMoveRevision)).toBeGreaterThan(BigInt(firstMoveRevision));
    await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
      db.execute(sql`
        update sessions set updated_at = '2020-01-01T00:00:09.5Z'::timestamptz
        where workspace_id = ${grant.workspaceId!} and id = ${third.id}
      `),
    );
    const inserted = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "revision-inserted",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
    });
    await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
      db.execute(sql`
        update sessions set updated_at = '2020-01-01T00:00:09.5Z'::timestamptz
        where workspace_id = ${grant.workspaceId!} and id = ${inserted.id}
      `),
    );

    const oldTraversalIds = firstPage.sessions.map((session) => session.id);
    let oldCursor = firstPage.nextCursor ?? undefined;
    while (oldCursor) {
      const page = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
        limit: 2,
        orderBy: "updatedAt",
        cursor: oldCursor,
      });
      oldTraversalIds.push(...page.sessions.map((session) => session.id));
      oldCursor = page.nextCursor ?? undefined;
    }

    const changedIds: string[] = [];
    let changedCursor: Parameters<typeof listSessionDiscoverySummaries>[2]["cursor"];
    do {
      const page = await listSessionDiscoverySummaries(client.db, grant.workspaceId!, {
        limit: 1,
        orderBy: "updatedAt",
        updatedAfter: firstPage.updatedThrough!,
        ...(changedCursor ? { cursor: changedCursor } : {}),
      });
      changedIds.push(...page.sessions.map((session) => session.id));
      changedCursor = page.nextCursor ?? undefined;
    } while (changedCursor);

    const allSeen = [...oldTraversalIds, ...changedIds];
    expect(new Set(allSeen)).toEqual(
      new Set([newest.id, second.id, third.id, moved.id, inserted.id]),
    );
    // xmin polling is at least once; earlier visible sessions may replay.
    for (const id of [third.id, moved.id, inserted.id]) expect(changedIds).toContain(id);
  });

  test("the first-page revision fence is a nonblocking MVCC snapshot", async () => {
    const { grant, session } = await fixture();
    const reader = postgres(shared.adminUrl, { max: 1 });
    let readerTransactionOpen = true;
    await reader.unsafe("begin");
    try {
      const [fence] = await reader<Array<{ revision: string }>>`
        select pg_snapshot_xmin(pg_current_snapshot())::text as revision`;
      expect(fence).toBeDefined();

      // Keeping the reader transaction open must not delay either raw progress
      // or a semantic transaction that advances the workspace activity clock.
      await appendSessionEvents(client.db, grant.workspaceId!, session.id, [
        { type: SESSION_EVENT_RAW_DELTA_TYPES[0], payload: { text: "fragment" } },
      ]);
      await appendSessionEvents(client.db, grant.workspaceId!, session.id, [
        { type: "agent.message.completed", payload: { text: "semantic" } },
      ]);

      const [advanced] = await reader<Array<{ revision: string }>>`
        select pg_snapshot_xmin(pg_current_snapshot())::text as revision`;
      expect(BigInt(advanced!.revision)).toBeGreaterThanOrEqual(BigInt(fence!.revision));

      await reader.unsafe("commit");
      readerTransactionOpen = false;
    } finally {
      if (readerTransactionOpen) {
        await reader.unsafe("rollback").catch(() => undefined);
      }
      await reader.end().catch(() => undefined);
    }
  });

  test("workspace activity counters remain tenant-isolated under forced RLS", async () => {
    const first = await fixture();
    const second = await fixture();
    await listSessionDiscoverySummaries(client.db, first.grant.workspaceId!, {
      limit: 1,
      orderBy: "updatedAt",
    });
    await listSessionDiscoverySummaries(client.db, second.grant.workspaceId!, {
      limit: 1,
      orderBy: "updatedAt",
    });

    const visible = await withWorkspaceRls(client.db, first.grant.workspaceId!, (scopedDb) =>
      scopedDb
        .select({ workspaceId: schema.workspaceSessionActivityRevisions.workspaceId })
        .from(schema.workspaceSessionActivityRevisions),
    );
    expect(visible).toEqual([{ workspaceId: first.grant.workspaceId! }]);
  });

  test("session monitoring traversal uses both composite keyset indexes", async () => {
    const { grant } = await fixture();
    await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
      db.execute(sql`
        insert into sessions (
          account_id, workspace_id, initial_message, resources, tools, metadata,
          model, reasoning_effort, latency_mode, sandbox_backend, sandbox_group_id,
          tool_policy, created_at, updated_at
        )
        select ${grant.accountId}, ${grant.workspaceId!}, 'plan-' || n::text,
          '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, 'scripted-model', 'medium', 'standard', 'none',
          gen_random_uuid(), jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null),
          statement_timestamp() - make_interval(secs => n),
          statement_timestamp() - make_interval(secs => 5001 - n)
        from generate_series(1, 5000) as generated(n)
      `),
    );
    await shared.admin`analyze sessions`;
    const [cursor] = await shared.admin<
      Array<{ id: string; createdAt: Date; updatedAt: Date; activityRevision: string }>
    >`
      select id, created_at as "createdAt", updated_at as "updatedAt",
        activity_xid::text as "activityRevision"
      from sessions where workspace_id = ${grant.workspaceId!}
      order by created_at desc, id desc offset 2500 limit 1`;
    expect(cursor).toBeDefined();
    const plans = await shared.admin.begin(async (transaction) => {
      await transaction`set local enable_seqscan = off`;
      await transaction`set local enable_bitmapscan = off`;
      const created = await transaction`
        explain (format json, costs off)
        select id from sessions
        where workspace_id = ${grant.workspaceId!}
          and created_at <= statement_timestamp()
          and (
            created_at < ${cursor!.createdAt}
            or (created_at = ${cursor!.createdAt} and id < ${cursor!.id})
          )
        order by created_at desc, id desc limit 20`;
      const updated = await transaction`
        explain (format json, costs off)
        select id from sessions
        where workspace_id = ${grant.workspaceId!}
          and activity_xid > '0'::xid8
          and (
            activity_xid < ${cursor!.activityRevision}::text::xid8
            or (
              activity_xid = ${cursor!.activityRevision}::text::xid8
              and (
                updated_at < ${cursor!.updatedAt}
                or (updated_at = ${cursor!.updatedAt} and id < ${cursor!.id})
              )
            )
          )
        order by activity_xid desc, updated_at desc, id desc limit 20`;
      return { created, updated };
    });
    expect(JSON.stringify(plans.created)).toContain("sessions_workspace_created_id_idx");
    expect(JSON.stringify(plans.updated)).toContain("sessions_workspace_activity_xid_idx");
    // Seeding and analyzing the planner fixture takes about 25s on a 4-core CI
    // runner, so the 30s default leaves no headroom.
  }, 90_000);

  test("raw delta writers advance sequence without advancing monitoring activity", async () => {
    const baseline = "2020-01-02T03:04:05.123000Z";
    const rawDeltas = () =>
      SESSION_EVENT_RAW_DELTA_TYPES.map((type, index) => ({
        type,
        payload: { text: `fragment-${index}` },
      }));
    const setBaseline = async (workspaceId: string, sessionId: string) => {
      await withWorkspaceSessionActivityRls(client.db, workspaceId, (db) =>
        db
          .update(schema.sessions)
          .set({ updatedAt: new Date(baseline) })
          .where(
            and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)),
          ),
      );
    };
    const activity = async (workspaceId: string, sessionId: string) => {
      // Monitoring activity lives on the event cursor (1878); the sessions row
      // copies its own activity changes there.
      const [row] = await shared.admin<Array<{ updatedAt: string; activityRevision: string }>>`
        select
          to_char(activity_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "updatedAt",
          activity_xid::text as "activityRevision"
        from session_event_cursors
        where workspace_id = ${workspaceId} and session_id = ${sessionId}`;
      return row!;
    };
    const sequence = async (workspaceId: string, sessionId: string) => {
      const [row] = await shared.admin<Array<{ lastSequence: number }>>`
        select last_sequence as "lastSequence" from session_event_cursors
        where workspace_id = ${workspaceId} and session_id = ${sessionId}`;
      return Number(row!.lastSequence);
    };

    const generic = await fixture();
    await setBaseline(generic.grant.workspaceId!, generic.session.id);
    const genericBefore = await activity(generic.grant.workspaceId!, generic.session.id);
    const genericSequence = await sequence(generic.grant.workspaceId!, generic.session.id);
    await appendSessionEvents(
      client.db,
      generic.grant.workspaceId!,
      generic.session.id,
      rawDeltas(),
    );
    // Like the attempt path below, a generic raw append leaves the session
    // row alone: the cursor alone carries the sequence.
    expect(await activity(generic.grant.workspaceId!, generic.session.id)).toEqual({
      updatedAt: baseline,
      activityRevision: genericBefore.activityRevision,
    });
    expect(
      (await getSession(client.db, generic.grant.workspaceId!, generic.session.id))?.lastSequence,
    ).toBe(genericSequence + SESSION_EVENT_RAW_DELTA_TYPES.length);
    await appendSessionEvents(client.db, generic.grant.workspaceId!, generic.session.id, [
      { type: "agent.message.completed", payload: { text: "semantic" } },
    ]);
    const genericSemantic = await activity(generic.grant.workspaceId!, generic.session.id);
    expect(genericSemantic.updatedAt).not.toBe(baseline);
    expect(BigInt(genericSemantic.activityRevision)).toBeGreaterThan(
      BigInt(genericBefore.activityRevision),
    );

    const attempt = await fixture();
    await send(attempt.grant, attempt.session.id, "attempt activity");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      attempt.grant.workspaceId!,
      attempt.session.id,
      `session-${attempt.session.id}`,
      { attemptId },
    );
    expect(turn).not.toBeNull();
    await setBaseline(attempt.grant.workspaceId!, attempt.session.id);
    const attemptBefore = await activity(attempt.grant.workspaceId!, attempt.session.id);
    const attemptSequence = await sequence(attempt.grant.workspaceId!, attempt.session.id);

    let releaseSessionRow!: () => void;
    let sessionRowLocked!: () => void;
    const sessionRowLockReleased = new Promise<void>((resolve) => {
      releaseSessionRow = resolve;
    });
    const sessionRowLockAcquired = new Promise<void>((resolve) => {
      sessionRowLocked = resolve;
    });
    const sessionRowHolder = shared.admin.begin(async (tx) => {
      await tx`
        select id from sessions
        where workspace_id = ${attempt.grant.workspaceId!}
          and id = ${attempt.session.id}
        for no key update`;
      sessionRowLocked();
      await sessionRowLockReleased;
    });
    await sessionRowLockAcquired;
    const rawAppend = appendSessionEventsForTurnAttempt(
      client.db,
      attempt.grant.workspaceId!,
      attempt.session.id,
      turn!.id,
      turn!.executionGeneration,
      attemptId,
      rawDeltas(),
    );
    let rawResult: Awaited<typeof rawAppend> | null = null;
    try {
      rawResult = await Promise.race([rawAppend, Bun.sleep(1_500).then(() => null)]);
      expect(rawResult).not.toBeNull();
    } finally {
      releaseSessionRow();
      await sessionRowHolder;
      await rawAppend;
    }
    if (!rawResult) throw new Error("raw append waited on sessions FOR NO KEY UPDATE");
    expect(rawResult.accepted).toBeTrue();
    expect(await activity(attempt.grant.workspaceId!, attempt.session.id)).toEqual({
      updatedAt: baseline,
      activityRevision: attemptBefore.activityRevision,
    });
    const [cursorAfterRaw] = await shared.admin<Array<{ lastSequence: number }>>`
      select last_sequence as "lastSequence"
      from session_event_cursors
      where workspace_id = ${attempt.grant.workspaceId!}
        and session_id = ${attempt.session.id}`;
    expect(cursorAfterRaw?.lastSequence).toBe(
      attemptSequence + SESSION_EVENT_RAW_DELTA_TYPES.length,
    );
    expect(
      (await getSession(client.db, attempt.grant.workspaceId!, attempt.session.id))?.lastSequence,
    ).toBe(cursorAfterRaw?.lastSequence);
    await appendSessionEventsForTurnAttempt(
      client.db,
      attempt.grant.workspaceId!,
      attempt.session.id,
      turn!.id,
      turn!.executionGeneration,
      attemptId,
      [{ type: "agent.message.completed", payload: { text: "semantic" } }],
    );
    const attemptSemantic = await activity(attempt.grant.workspaceId!, attempt.session.id);
    const attemptSemanticSequence = await sequence(attempt.grant.workspaceId!, attempt.session.id);
    expect(attemptSemanticSequence).toBe((cursorAfterRaw?.lastSequence ?? 0) + 1);
    expect(attemptSemantic.updatedAt).not.toBe(baseline);
    expect(BigInt(attemptSemantic.activityRevision)).toBeGreaterThan(
      BigInt(attemptBefore.activityRevision),
    );
    const rawAfterSemantic = await appendSessionEventsForTurnAttempt(
      client.db,
      attempt.grant.workspaceId!,
      attempt.session.id,
      turn!.id,
      turn!.executionGeneration,
      attemptId,
      [rawDeltas()[0]!],
    );
    expect(rawAfterSemantic.accepted).toBeTrue();
    expect(await activity(attempt.grant.workspaceId!, attempt.session.id)).toEqual(attemptSemantic);
    expect(
      (await getSession(client.db, attempt.grant.workspaceId!, attempt.session.id))?.lastSequence,
    ).toBe(attemptSemanticSequence + 1);

    const rollback = await fixture();
    await send(rollback.grant, rollback.session.id, "rollback activity");
    const rollbackAttemptId = crypto.randomUUID();
    const rollbackTurn = await claimTestSessionWork(
      client.db,
      rollback.grant.workspaceId!,
      rollback.session.id,
      `session-${rollback.session.id}`,
      { attemptId: rollbackAttemptId },
    );
    expect(rollbackTurn).not.toBeNull();
    await setBaseline(rollback.grant.workspaceId!, rollback.session.id);
    const rollbackBefore = await activity(rollback.grant.workspaceId!, rollback.session.id);
    const rollbackSequence = await sequence(rollback.grant.workspaceId!, rollback.session.id);
    const previousRawLaneSetting = process.env.OPENGENI_SESSION_EVENT_RAW_LANE_ENABLED;
    process.env.OPENGENI_SESSION_EVENT_RAW_LANE_ENABLED = "false";
    try {
      const rollbackResult = await appendSessionEventsForTurnAttempt(
        client.db,
        rollback.grant.workspaceId!,
        rollback.session.id,
        rollbackTurn!.id,
        rollbackTurn!.executionGeneration,
        rollbackAttemptId,
        rawDeltas(),
      );
      expect(rollbackResult.accepted).toBeTrue();
    } finally {
      if (previousRawLaneSetting === undefined) {
        delete process.env.OPENGENI_SESSION_EVENT_RAW_LANE_ENABLED;
      } else {
        process.env.OPENGENI_SESSION_EVENT_RAW_LANE_ENABLED = previousRawLaneSetting;
      }
    }
    expect(await activity(rollback.grant.workspaceId!, rollback.session.id)).toEqual({
      updatedAt: baseline,
      activityRevision: rollbackBefore.activityRevision,
    });
    const [rollbackCursor] = await shared.admin<Array<{ lastSequence: number }>>`
      select last_sequence as "lastSequence"
      from session_event_cursors
      where workspace_id = ${rollback.grant.workspaceId!}
        and session_id = ${rollback.session.id}`;
    expect(rollbackCursor?.lastSequence).toBe(
      rollbackSequence + SESSION_EVENT_RAW_DELTA_TYPES.length,
    );

    const grouped = await fixture();
    await setBaseline(grouped.grant.workspaceId!, grouped.session.id);
    const groupedBefore = await activity(grouped.grant.workspaceId!, grouped.session.id);
    const groupedSequence = await sequence(grouped.grant.workspaceId!, grouped.session.id);
    await appendSessionEventToSandboxGroup(
      client.db,
      grouped.grant.workspaceId!,
      grouped.session.sandboxGroupId,
      rawDeltas()[0]!,
    );
    expect(await activity(grouped.grant.workspaceId!, grouped.session.id)).toEqual({
      updatedAt: baseline,
      activityRevision: groupedBefore.activityRevision,
    });
    await appendSessionEventToSandboxGroup(
      client.db,
      grouped.grant.workspaceId!,
      grouped.session.sandboxGroupId,
      { type: "session.title_set", payload: { title: "semantic group event" } },
    );
    const [groupedCursor] = await shared.admin<Array<{ lastSequence: number }>>`
      select last_sequence as "lastSequence"
      from session_event_cursors
      where workspace_id = ${grouped.grant.workspaceId!}
        and session_id = ${grouped.session.id}`;
    expect(groupedCursor?.lastSequence).toBe(groupedSequence + 2);
    expect((await activity(grouped.grant.workspaceId!, grouped.session.id)).updatedAt).not.toBe(
      baseline,
    );
    expect(
      (await getSession(client.db, grouped.grant.workspaceId!, grouped.session.id))?.lastSequence,
    ).toBe(groupedSequence + 2);

    const updated = await fixture();
    await setBaseline(updated.grant.workspaceId!, updated.session.id);
    const updatedBefore = await activity(updated.grant.workspaceId!, updated.session.id);
    await appendSessionEventsAndUpdateSession(
      client.db,
      updated.grant.workspaceId!,
      updated.session.id,
      [rawDeltas()[0]!],
      {},
    );
    expect(await activity(updated.grant.workspaceId!, updated.session.id)).toEqual({
      updatedAt: baseline,
      activityRevision: updatedBefore.activityRevision,
    });
    await appendSessionEventsAndUpdateSession(
      client.db,
      updated.grant.workspaceId!,
      updated.session.id,
      [rawDeltas()[0]!],
      { metadata: { activity: "explicit mutation" } },
    );
    const updatedSemantic = await activity(updated.grant.workspaceId!, updated.session.id);
    expect(updatedSemantic.updatedAt).not.toBe(baseline);
    expect(BigInt(updatedSemantic.activityRevision)).toBeGreaterThan(
      BigInt(updatedBefore.activityRevision),
    );

    const locked = await fixture();
    await setBaseline(locked.grant.workspaceId!, locked.session.id);
    const lockedBefore = await activity(locked.grant.workspaceId!, locked.session.id);
    await appendSessionEventsWithLockedSessionUpdate(
      client.db,
      locked.grant.workspaceId!,
      locked.session.id,
      () => ({ events: [rawDeltas()[0]!] }),
      { activity: "raw-only" },
    );
    expect(await activity(locked.grant.workspaceId!, locked.session.id)).toEqual({
      updatedAt: baseline,
      activityRevision: lockedBefore.activityRevision,
    });
    await appendSessionEventsWithLockedSessionUpdate(
      client.db,
      locked.grant.workspaceId!,
      locked.session.id,
      () => ({
        events: [rawDeltas()[0]!],
        update: { metadata: { activity: "explicit locked mutation" } },
      }),
      { activity: "semantic" },
    );
    const lockedSemantic = await activity(locked.grant.workspaceId!, locked.session.id);
    expect(lockedSemantic.updatedAt).not.toBe(baseline);
    expect(BigInt(lockedSemantic.activityRevision)).toBeGreaterThan(
      BigInt(lockedBefore.activityRevision),
    );

    const rejected = await fixture();
    await setBaseline(rejected.grant.workspaceId!, rejected.session.id);
    const rejectedBefore = await activity(rejected.grant.workspaceId!, rejected.session.id);
    await expect(
      appendSessionEventsWithLockedSessionUpdate(
        client.db,
        rejected.grant.workspaceId!,
        rejected.session.id,
        () => ({
          events: [{ type: "session.title_set", payload: { title: "semantic" } }],
        }),
        { activity: "raw-only" },
      ),
    ).rejects.toThrow(
      "Raw-only locked session event append cannot contain semantic events or session updates",
    );
    await expect(
      appendSessionEventsWithLockedSessionUpdate(
        client.db,
        rejected.grant.workspaceId!,
        rejected.session.id,
        () => ({
          events: [rawDeltas()[0]!],
          update: { metadata: { activity: "undeclared" } },
        }),
        { activity: "raw-only" },
      ),
    ).rejects.toThrow(
      "Raw-only locked session event append cannot contain semantic events or session updates",
    );
    expect(await activity(rejected.grant.workspaceId!, rejected.session.id)).toEqual(
      rejectedBefore,
    );
  });

  test("history, pending receipt, canonical recovery event, and public preview stay distinct", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "inspect a very large result");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    const historyStart =
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).at(-1)!
        .position + 1;
    const huge = "x".repeat(500_000);
    const structuredOutput: Record<string, unknown> = {
      type: "界😀".repeat(100_000),
      name: "n".repeat(500_000),
      id: "i".repeat(500_000),
      detail: "d".repeat(500_000),
    };
    let structuredCursor = structuredOutput;
    for (let depth = 0; depth < 14; depth += 1) {
      const child: Record<string, unknown> = {};
      structuredCursor.child = child;
      structuredCursor = child;
    }
    structuredCursor.payload = huge;
    const structuredItem = {
      type: "function_call_result",
      callId: "structured-call",
      output: structuredOutput,
    };
    const mixedOutput = Array.from({ length: 360 }, (_, index): Record<string, unknown> => {
      if (index % 3 === 0) return { type: "input_text", text: `text-${index}` };
      if (index % 3 === 1) {
        return { type: "input_image", image: `data:image/png;base64,a${index}` };
      }
      return {
        type: "input_file",
        file: { id: `file_${index}` },
        filename: `${index}.txt`,
      };
    });
    const canonicalMixedItem = {
      type: "function_call_result",
      callId: "canonical-mixed-call",
      status: "completed",
      output: mixedOutput,
    };
    expect(
      await appendSessionHistoryItems(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        expectedExecutionGeneration: turn!.executionGeneration,
        expectedAttemptId: attemptId,
        modelToolOutputTruncationTokens: 100,
        items: [
          {
            position: historyStart + 0,
            item: {
              type: "function_call",
              callId: "canonical-call",
              name: "sessions_list",
              arguments: "{}",
            },
          },
          {
            position: historyStart + 1,
            item: {
              type: "function_call_result",
              callId: "canonical-call",
              output: { type: "text", text: huge },
            },
          },
          { position: historyStart + 2, item: structuredItem },
        ],
      }),
    ).toBe(true);
    expect(
      await appendSessionHistoryItems(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        expectedExecutionGeneration: turn!.executionGeneration,
        expectedAttemptId: attemptId,
        items: [
          {
            position: historyStart + 3,
            item: {
              type: "function_call",
              callId: "canonical-mixed-call",
              name: "mixed_tool",
              arguments: "{}",
              status: "completed",
            },
          },
          { position: historyStart + 4, item: canonicalMixedItem },
        ],
      }),
    ).toBe(true);
    const canonical = (
      await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)
    ).filter((row) => row.position >= historyStart);
    const canonicalText = (canonical[1]!.item.output as { text: string }).text;
    expect(canonicalText).toContain("tokens truncated");
    expect(canonicalText.length).toBeLessThan(1_000);
    expect(canonical[2]!.item).toEqual(boundModelToolOutputItem(structuredItem, 100));
    expect(JSON.stringify(canonical[2]!.item)).toContain(
      "maximum structured tool-output depth exceeded",
    );
    expect(Buffer.byteLength(JSON.stringify(canonical[2]!.item), "utf8")).toBeLessThan(10_000);
    const canonicalMixed = canonical[4]!.item;
    const canonicalMixedOutput = canonicalMixed.output as Array<Record<string, unknown>>;
    expect(canonicalMixed).toEqual(canonicalizePersistedHistoryItem(canonicalMixedItem));
    expect(canonicalMixed).not.toHaveProperty("status");
    expect(canonicalMixedOutput.length).toBeLessThanOrEqual(256);
    expect(
      canonicalMixedOutput.every(
        (part) =>
          part.type === "input_text" || part.type === "input_image" || part.type === "input_file",
      ),
    ).toBe(true);
    expect(canonicalMixedOutput.at(-1)).toEqual({
      type: "input_text",
      text: "[Opengeni omitted 105 structured array items]",
    });
    expect(JSON.stringify(boundModelToolOutputItem(canonicalMixed))).toBe(
      JSON.stringify(canonicalMixed),
    );

    const pendingTextResultItem = {
      type: "function_call_result",
      callId: "pending-call",
      output: { type: "text", text: huge },
    };
    expect(
      await registerPendingSessionToolCall(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        callId: "pending-call",
        callType: "function_call",
        modelToolOutputTruncationTokens: 100,
        callItem: {
          type: "function_call",
          callId: "pending-call",
          name: "raw_tool",
          arguments: "{}",
        },
      }),
    ).toEqual({ accepted: true, registered: true });
    await recordPendingSessionToolCallResult(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
      callId: "pending-call",
      modelToolOutputTruncationTokens: 100,
      resultItem: pendingTextResultItem,
    });
    const pendingRichEventOutput = {
      content: [{ type: "text", text: "model-visible content" }],
      structuredContent: { receiptId: "recovery-receipt-1" },
      isError: false,
      _meta: { providerTrace: "recovery-trace-1" },
      vendorReceipt: { id: "vendor-recovery-1", committed: true },
    };
    expect(
      await registerPendingSessionToolCall(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        callId: "pending-rich-call",
        callType: "function_call",
        callItem: {
          type: "function_call",
          callId: "pending-rich-call",
          name: "rich_tool",
          arguments: "{}",
        },
      }),
    ).toEqual({ accepted: true, registered: true });
    await recordPendingSessionToolCallResult(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
      callId: "pending-rich-call",
      resultItem: {
        type: "function_call_result",
        callId: "pending-rich-call",
        output: { type: "text", text: "model-visible content" },
      },
      eventOutput: pendingRichEventOutput,
    });
    expect(
      await registerPendingSessionToolCall(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        callId: "pending-null-call",
        callType: "function_call",
        callItem: {
          type: "function_call",
          callId: "pending-null-call",
          name: "null_tool",
          arguments: "{}",
        },
      }),
    ).toEqual({ accepted: true, registered: true });
    await recordPendingSessionToolCallResult(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
      callId: "pending-null-call",
      resultItem: {
        type: "function_call_result",
        callId: "pending-null-call",
        output: null,
      },
      eventOutput: null,
    });
    const pendingMixedResultItem = {
      type: "function_call_result",
      callId: "pending-mixed-call",
      status: "completed",
      output: mixedOutput,
    };
    expect(
      await registerPendingSessionToolCall(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        callId: "pending-mixed-call",
        callType: "function_call",
        modelToolOutputTruncationTokens: 100,
        callItem: {
          type: "function_call",
          callId: "pending-mixed-call",
          name: "mixed_tool",
          arguments: "{}",
          status: "completed",
        },
      }),
    ).toEqual({ accepted: true, registered: true });
    await recordPendingSessionToolCallResult(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
      callId: "pending-mixed-call",
      modelToolOutputTruncationTokens: 100,
      resultItem: pendingMixedResultItem,
    });
    const [pending] = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({
          resultItem: schema.sessionPendingToolCalls.resultItem,
          modelToolOutputTruncationTokens:
            schema.sessionPendingToolCalls.modelToolOutputTruncationTokens,
        })
        .from(schema.sessionPendingToolCalls)
        .where(eq(schema.sessionPendingToolCalls.callId, "pending-call")),
    );
    expect(((pending!.resultItem as any).output as { text: string }).text).toBe(huge);
    expect(pending!.modelToolOutputTruncationTokens).toBe(100);
    const [pendingMixed] = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({
          resultItem: schema.sessionPendingToolCalls.resultItem,
          modelToolOutputTruncationTokens:
            schema.sessionPendingToolCalls.modelToolOutputTruncationTokens,
        })
        .from(schema.sessionPendingToolCalls)
        .where(eq(schema.sessionPendingToolCalls.callId, "pending-mixed-call")),
    );
    expect((pendingMixed!.resultItem as { output: unknown[] }).output).toHaveLength(360);
    expect(pendingMixed!.modelToolOutputTruncationTokens).toBe(100);

    const recovery = await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      reason: "worker_shutdown",
    });
    expect(recovery).toMatchObject({ action: "recovering" });
    const recoveredHistory = await getActiveSessionHistoryItems(
      client.db,
      grant.workspaceId!,
      session.id,
    );
    const recoveredResult = recoveredHistory
      .map((row) => row.item)
      .find(
        (item) =>
          item.type === "function_call_result" &&
          (item as { callId?: unknown }).callId === "pending-call",
      ) as { output: { text: string } };
    const expectedRecoveredResult = boundModelToolOutputItem(pendingTextResultItem, 100);
    expect(recoveredResult).toEqual(expectedRecoveredResult);
    expect(JSON.stringify(boundModelToolOutputItem(recoveredResult, 100))).toBe(
      JSON.stringify(recoveredResult),
    );
    const recoveredMixedResult = recoveredHistory
      .map((row) => row.item)
      .find(
        (item) =>
          item.type === "function_call_result" &&
          (item as { callId?: unknown }).callId === "pending-mixed-call",
      ) as { output: Array<Record<string, unknown>> };
    expect(recoveredMixedResult).toEqual(
      canonicalizePersistedHistoryItem(pendingMixedResultItem, 100),
    );
    expect(JSON.stringify(boundModelToolOutputItem(recoveredMixedResult, 100))).toBe(
      JSON.stringify(recoveredMixedResult),
    );
    const recoveryOutput = recovery.events.find(
      (event) =>
        event.type === "agent.toolCall.output" &&
        (event.payload as { id?: unknown }).id === "pending-call",
    )?.payload as { output: { text: string }; truncation: unknown };
    // The recovery audit event is bounded at write; model history and the
    // pending receipt above keep their own exact representations.
    expect(recoveryOutput.output.text).toContain("bytes omitted");
    expect(sessionEventJsonBytes(recoveryOutput)).toBeGreaterThan(SESSION_EVENT_PAYLOAD_MAX_BYTES);
    expect(sessionEventJsonBytes(recoveryOutput)).toBeLessThanOrEqual(
      TOOL_CALL_OUTPUT_EVENT_MAX_BYTES,
    );
    expect(sessionEventPayloadTruncation(recoveryOutput)).toMatchObject({
      truncated: true,
      surface: "durable_audit",
      fullEvidence: { available: false, reason: "not_retained" },
    });
    const recoveryPreview = boundSessionEventPayload(recoveryOutput, {
      surface: "durable_audit",
    });
    expect(recoveryPreview.output.text).toContain("bytes omitted");
    expect(recoveryPreview.output.text.length).toBeLessThan(50_000);
    expect(sessionEventJsonBytes(recoveryPreview)).toBeLessThanOrEqual(
      SESSION_EVENT_PAYLOAD_MAX_BYTES,
    );
    expect(sessionEventPayloadTruncation(recoveryPreview)).toMatchObject({
      truncated: true,
      surface: "durable_audit",
      reason: "payload_bytes_exceeded",
      fullEvidence: { available: false, reason: "not_retained" },
      details: expect.arrayContaining([
        expect.objectContaining({ path: "$.output.text", kind: "string" }),
      ]),
    });
    const mixedRecoveryOutput = recovery.events.find(
      (event) =>
        event.type === "agent.toolCall.output" &&
        (event.payload as { id?: unknown }).id === "pending-mixed-call",
    )?.payload as {
      output: Array<Record<string, unknown>>;
      recovery: { outcome: string };
    };
    expect(mixedRecoveryOutput.output).toEqual(mixedOutput);
    expect(mixedRecoveryOutput.recovery.outcome).toBe("durable_result_found");
    expect(
      recovery.events.find(
        (event) =>
          event.type === "agent.toolCall.output" &&
          (event.payload as { id?: unknown }).id === "pending-rich-call",
      )?.payload,
    ).toMatchObject({
      id: "pending-rich-call",
      output: pendingRichEventOutput,
      recovery: { interrupted: false, outcome: "durable_result_found" },
    });
    const nullRecoveryOutput = recovery.events.find(
      (event) =>
        event.type === "agent.toolCall.output" &&
        (event.payload as { id?: unknown }).id === "pending-null-call",
    )?.payload as { output?: unknown } | undefined;
    if (!nullRecoveryOutput) throw new Error("Missing recovered null tool output event");
    expect(Object.hasOwn(nullRecoveryOutput, "output")).toBe(true);
    expect(nullRecoveryOutput.output).toBeNull();
    expect(sessionEventPayloadTruncation(mixedRecoveryOutput)).toBeNull();
    const mixedRecoveryPreview = boundSessionEventPayload(mixedRecoveryOutput, {
      surface: "durable_audit",
    });
    expect(mixedRecoveryPreview.output.length).toBeLessThan(360);
    expect(sessionEventJsonBytes(mixedRecoveryPreview)).toBeLessThanOrEqual(
      SESSION_EVENT_PAYLOAD_MAX_BYTES,
    );
    expect(sessionEventPayloadTruncation(mixedRecoveryPreview)).toMatchObject({
      truncated: true,
      surface: "durable_audit",
      fullEvidence: { available: false, reason: "not_retained" },
      details: expect.arrayContaining([
        expect.objectContaining({
          path: "$.output",
          kind: "array",
          omittedEntries: expect.any(Number),
        }),
      ]),
    });
    expect(
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db
          .select({ id: schema.sessionPendingToolCalls.id })
          .from(schema.sessionPendingToolCalls)
          .where(eq(schema.sessionPendingToolCalls.sessionId, session.id)),
      ),
    ).toEqual([]);
  });

  test("pending recovery policy fills rolling nulls and rejects conflicting retries", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "recover calls across a rolling worker update");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    const rawText = "界😀".repeat(30_000);
    const baseInput = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
    };
    const policyCall = {
      type: "function_call",
      name: "rolling_policy_tool",
      callId: "rolling-policy-call",
      arguments: "{}",
    };
    expect(
      await registerPendingSessionToolCall(client.db, {
        ...baseInput,
        callId: "rolling-policy-call",
        callType: "function_call",
        callItem: policyCall,
      }),
    ).toEqual({ accepted: true, registered: true });
    expect(
      await registerPendingSessionToolCall(client.db, {
        ...baseInput,
        callId: "rolling-policy-call",
        callType: "function_call",
        callItem: policyCall,
        modelToolOutputTruncationTokens: 100,
      }),
    ).toEqual({ accepted: true, registered: false });
    const policyResult = {
      type: "function_call_result",
      callId: "rolling-policy-call",
      output: { type: "text", text: rawText },
    };
    expect(
      await recordPendingSessionToolCallResult(client.db, {
        ...baseInput,
        callId: "rolling-policy-call",
        modelToolOutputTruncationTokens: 100,
        resultItem: policyResult,
      }),
    ).toEqual({ accepted: true, recorded: true });

    const resultFirstCall = {
      type: "function_call",
      name: "result_first_policy_tool",
      callId: "result-first-policy-call",
      arguments: "{}",
    };
    const resultFirstResult = {
      type: "function_call_result",
      callId: "result-first-policy-call",
      output: { type: "text", text: rawText },
    };
    await registerPendingSessionToolCall(client.db, {
      ...baseInput,
      callId: "result-first-policy-call",
      callType: "function_call",
      callItem: resultFirstCall,
    });
    expect(
      await recordPendingSessionToolCallResult(client.db, {
        ...baseInput,
        callId: "result-first-policy-call",
        resultItem: resultFirstResult,
      }),
    ).toEqual({ accepted: true, recorded: true });
    expect(
      await recordPendingSessionToolCallResult(client.db, {
        ...baseInput,
        callId: "result-first-policy-call",
        modelToolOutputTruncationTokens: 100,
        resultItem: resultFirstResult,
      }),
    ).toEqual({ accepted: true, recorded: false });

    const fallbackCall = {
      type: "function_call",
      name: "fallback_policy_tool",
      callId: "fallback-policy-call",
      arguments: "{}",
    };
    const fallbackResult = {
      type: "function_call_result",
      callId: "fallback-policy-call",
      output: { type: "text", text: rawText },
    };
    await registerPendingSessionToolCall(client.db, {
      ...baseInput,
      callId: "fallback-policy-call",
      callType: "function_call",
      callItem: fallbackCall,
    });
    await recordPendingSessionToolCallResult(client.db, {
      ...baseInput,
      callId: "fallback-policy-call",
      resultItem: fallbackResult,
    });

    await expect(
      registerPendingSessionToolCall(client.db, {
        ...baseInput,
        callId: "rolling-policy-call",
        callType: "function_call",
        callItem: policyCall,
        modelToolOutputTruncationTokens: 200,
      }),
    ).rejects.toThrow("changed model tool-output policy from 100 to 200");
    await expect(
      recordPendingSessionToolCallResult(client.db, {
        ...baseInput,
        callId: "rolling-policy-call",
        modelToolOutputTruncationTokens: 200,
        resultItem: policyResult,
      }),
    ).rejects.toThrow("changed model tool-output policy from 100 to 200");
    expect(
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db
          .select({
            callId: schema.sessionPendingToolCalls.callId,
            policy: schema.sessionPendingToolCalls.modelToolOutputTruncationTokens,
          })
          .from(schema.sessionPendingToolCalls)
          .where(eq(schema.sessionPendingToolCalls.turnId, turn!.id))
          .orderBy(schema.sessionPendingToolCalls.callId),
      ),
    ).toEqual([
      { callId: "fallback-policy-call", policy: null },
      { callId: "result-first-policy-call", policy: 100 },
      { callId: "rolling-policy-call", policy: 100 },
    ]);

    await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      reason: "worker_shutdown",
    });
    const recovered = (
      await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)
    ).map((row) => row.item);
    expect(recovered.find((item) => item.callId === "rolling-policy-call" && item.output)).toEqual(
      boundModelToolOutputItem(policyResult, 100),
    );
    expect(
      recovered.find((item) => item.callId === "result-first-policy-call" && item.output),
    ).toEqual(boundModelToolOutputItem(resultFirstResult, 100));
    expect(recovered.find((item) => item.callId === "fallback-policy-call" && item.output)).toEqual(
      boundModelToolOutputItem(fallbackResult),
    );
  });

  test("bulk control projection accepts an empty session page", async () => {
    const { grant } = await fixture();
    expect(
      await evaluateSessionControls(client.db, grant.workspaceId!, [], {
        lock: "share",
      }),
    ).toEqual(new Map());
  });

  test("bulk control projection reuses shared ancestors without changing per-session truth", async () => {
    const { grant, session: root } = await fixture();
    const child = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "child",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      parentSessionId: root.id,
    });
    await controlSession(grant, root.id, "pause");

    const projected = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      evaluateSessionControls(db, grant.workspaceId!, [root.id, child.id, child.id], {
        lock: "share",
      }),
    );
    expect(projected.size).toBe(2);
    expect(projected.get(root.id)).toEqual(
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        evaluateSessionControl(db, grant.workspaceId!, root.id),
      ),
    );
    expect(projected.get(child.id)).toEqual(
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        evaluateSessionControl(db, grant.workspaceId!, child.id),
      ),
    );
    expect(projected.get(child.id)).toMatchObject({
      state: "paused",
      primaryBlocker: { kind: "session", sessionId: root.id },
    });
  });

  test("settlement projection follows only the requested session subtrees", async () => {
    const { grant, session: root } = await fixture();
    const child = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "child with interrupted attempt",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      parentSessionId: root.id,
    });
    const unrelated = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "unrelated root",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
    });
    await send(grant, child.id, "run until the child is paused");
    const attemptId = crypto.randomUUID();
    const running = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      child.id,
      `session-${child.id}`,
      { attemptId },
    );
    expect(running?.status).toBe("running");
    expect((await controlSession(grant, child.id, "pause")).interruptionCount).toBe(1);

    const projected = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      evaluateSessionControls(db, grant.workspaceId!, [root.id, child.id, unrelated.id], {
        lock: "share",
      }),
    );
    const expectedSettlement = {
      state: "stopping" as const,
      attemptCount: 1,
      interruptionPendingCount: 1,
      quiescencePendingCount: 0,
    };
    expect(projected.get(root.id)?.settlement).toEqual(expectedSettlement);
    expect(projected.get(child.id)?.settlement).toEqual(expectedSettlement);
    expect(projected.get(unrelated.id)?.settlement).toBeNull();
  });

  test("compact discovery control matches full blocker truth across pause overrides", async () => {
    const { grant, session: root } = await fixture();
    const child = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "child",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      parentSessionId: root.id,
    });
    await controlSession(grant, root.id, "pause");
    await controlSession(grant, child.id, "pause");
    await controlWorkspace(grant, "pause", "aggregate parity");

    const expectCompactParity = async (ids: string[]) => {
      const { compact, full } = await withWorkspaceRls(
        client.db,
        grant.workspaceId!,
        async (db) => ({
          compact: await evaluateSessionDiscoveryControls(db, grant.workspaceId!, ids),
          full: await evaluateSessionControls(db, grant.workspaceId!, ids, { lock: "share" }),
        }),
      );
      for (const id of ids) {
        const detailed = full.get(id)!;
        const blocker = detailed.primaryBlocker;
        expect(compact.get(id)).toEqual({
          state: detailed.state,
          primaryBlocker: blocker
            ? {
                kind: blocker.kind,
                ...(blocker.sessionId ? { sessionId: blocker.sessionId } : {}),
                displayName: blocker.displayName,
                displayNameOriginalChars: Array.from(blocker.displayName).length,
              }
            : null,
          additionalBlockerCount: detailed.additionalBlockerCount,
        });
      }
    };

    await expectCompactParity([root.id, child.id]);
    expect(
      (
        await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
          evaluateSessionDiscoveryControls(db, grant.workspaceId!, [child.id]),
        )
      ).get(child.id),
    ).toMatchObject({
      state: "paused",
      primaryBlocker: { kind: "session", sessionId: child.id },
      additionalBlockerCount: 2,
    });

    await controlSession(grant, child.id, "resume");
    await expectCompactParity([root.id, child.id]);
    expect(
      (
        await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
          evaluateSessionDiscoveryControls(db, grant.workspaceId!, [child.id]),
        )
      ).get(child.id),
    ).toEqual({ state: "active", primaryBlocker: null, additionalBlockerCount: 0 });
  });

  test("recovery closes an in-flight tool call with explicit unknown outcome exactly once", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "change the external state");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    expect(
      await registerPendingSessionToolCall(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        callId: "call-interrupted",
        callType: "function_call",
        callItem: {
          type: "function_call",
          name: "mutate_state",
          callId: "call-interrupted",
          status: "in_progress",
          arguments: JSON.stringify({
            token: "model-truth-must-not-be-redacted",
          }),
        },
      }),
    ).toEqual({ accepted: true, registered: true });

    const recovery = await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      reason: "provider_unavailable",
      detail: {
        code: "provider_unavailable",
        retryable: true,
        error: "503 upstream connection termination",
        continueDelayMs: 60_000,
      },
    });
    expect(recovery.action).toBe("recovering");
    expect(recovery.events.map((event) => event.type)).toEqual([
      "agent.toolCall.output",
      "turn.recovery.requested",
      "session.status.changed",
    ]);
    expect(recovery.events[0]).toMatchObject({
      turnId: turn!.id,
      turnGeneration: turn!.executionGeneration,
      turnAttemptId: attemptId,
      payload: {
        id: "call-interrupted",
        recovery: { interrupted: true, outcome: "unknown", reason: "provider_unavailable" },
      },
    });
    expect(recovery.events[1]).toMatchObject({
      type: "turn.recovery.requested",
      payload: {
        reason: "provider_unavailable",
        code: "provider_unavailable",
        retryable: true,
        error: "503 upstream connection termination",
        continueDelayMs: 60_000,
      },
    });
    const history = await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id);
    expect(history.map((row) => row.item)).toEqual([
      {
        type: "message",
        role: "user",
        content: acceptedUserContent("change the external state", turn!),
      },
      {
        type: "function_call",
        name: "mutate_state",
        callId: "call-interrupted",
        arguments: JSON.stringify({
          token: "model-truth-must-not-be-redacted",
        }),
      },
      {
        type: "function_call_result",
        name: "mutate_state",
        callId: "call-interrupted",
        output: {
          type: "text",
          text: expect.stringContaining("side-effect outcome is unknown"),
        },
      },
    ]);
    expect(
      await withWorkspaceRls(client.db, grant.workspaceId!, async (db) =>
        db
          .select()
          .from(schema.sessionPendingToolCalls)
          .where(eq(schema.sessionPendingToolCalls.sessionId, session.id)),
      ),
    ).toHaveLength(0);
    expect(
      await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: turn!.id,
        triggerEventId: turn!.triggerEventId,
        attemptId,
        reason: "worker_shutdown",
      }),
    ).toMatchObject({ action: "stale", events: [] });
  });

  test.each([0, 3])(
    "internal MCP waits preserve the provider budget and clear on model progress (%s)",
    async (count) => {
      const { grant, session } = await fixture();
      await send(grant, session.id, "survive the internal API outage");
      const firstAttemptId = crypto.randomUUID();
      const first = await claimTestSessionWork(
        client.db,
        grant.workspaceId!,
        session.id,
        `session-${session.id}`,
        { attemptId: firstAttemptId },
      );
      if (!first) throw new Error("turn was not claimed");
      await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
        await db.execute(
          sql`update session_turns set metadata = metadata || ${JSON.stringify({
            providerRecoveryCount: count,
            ...(count > 0
              ? {
                  providerRecoveryReason: "provider_overloaded",
                  providerRecoveryStartedAt: new Date(Date.now() - 60_000).toISOString(),
                }
              : {}),
          })}::jsonb where id = ${first.id}::uuid`,
        );
      });
      const recovered = await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: first.id,
        triggerEventId: first.triggerEventId,
        attemptId: firstAttemptId,
        reason: "first_party_mcp_setup_unavailable",
      });
      expect(recovered.action).toBe("recovering");
      const waiting = await getSessionTurn(client.db, grant.workspaceId!, first.id);
      expect(waiting?.metadata.providerRecoveryCount).toBe(count);
      expect(typeof waiting?.metadata.internalMcpSetupWaitStartedAt).toBe("string");
      const nextAttemptId = crypto.randomUUID();
      const next = await claimTestSessionWork(
        client.db,
        grant.workspaceId!,
        session.id,
        `session-${session.id}`,
        { attemptId: nextAttemptId },
      );
      if (!next) throw new Error("turn was not reclaimed");
      expect(next.id).toBe(first.id);
      const completed = await appendSessionEventsForTurnAttempt(
        client.db,
        grant.workspaceId!,
        session.id,
        next.id,
        next.executionGeneration,
        nextAttemptId,
        [{ type: "agent.model.request", payload: { phase: "completed" } }],
      );
      expect(completed.accepted).toBe(true);
      const metadata = (await getSessionTurn(client.db, grant.workspaceId!, first.id))?.metadata;
      expect(metadata).not.toHaveProperty("providerRecoveryCount");
      expect(metadata).not.toHaveProperty("internalMcpSetupWaitStartedAt");
    },
  );

  test("a completed current model request resets only the consecutive provider recovery budget", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "continue through intermittent provider overloads");
    const firstAttemptId = crypto.randomUUID();
    const first = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: firstAttemptId },
    );
    if (!first) throw new Error("provider recovery reset test turn was not claimed");

    expect(
      await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: first.id,
        triggerEventId: first.triggerEventId,
        attemptId: firstAttemptId,
        reason: "provider_unavailable",
        providerRecoveryCount: 4,
        detail: {
          code: "provider_unavailable",
          retryable: true,
          continueDelayMs: 30_000,
          providerRecoveryCount: 4,
        },
      }),
    ).toMatchObject({ action: "recovering" });

    const secondAttemptId = crypto.randomUUID();
    const second = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: secondAttemptId },
    );
    if (!second) throw new Error("provider recovery reset test turn was not reclaimed");
    expect(await getSessionTurn(client.db, grant.workspaceId!, second.id)).toMatchObject({
      metadata: { providerRecoveryCount: 4 },
    });

    const rejectedLateCompletion = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      first.id,
      first.executionGeneration,
      firstAttemptId,
      [{ type: "agent.model.request", payload: { phase: "completed" } }],
    );
    expect(rejectedLateCompletion.accepted).toBe(false);
    expect(await getSessionTurn(client.db, grant.workspaceId!, second.id)).toMatchObject({
      metadata: { providerRecoveryCount: 4 },
    });

    const failedCurrentRequest = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      second.id,
      second.executionGeneration,
      secondAttemptId,
      [{ type: "agent.model.request", payload: { phase: "failed" } }],
    );
    expect(failedCurrentRequest.accepted).toBe(true);
    expect(await getSessionTurn(client.db, grant.workspaceId!, second.id)).toMatchObject({
      metadata: { providerRecoveryCount: 4 },
    });

    const completedCurrentRequest = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      second.id,
      second.executionGeneration,
      secondAttemptId,
      [{ type: "agent.model.request", payload: { phase: "completed" } }],
    );
    expect(completedCurrentRequest.accepted).toBe(true);
    expect(
      (await getSessionTurn(client.db, grant.workspaceId!, second.id))?.metadata,
    ).not.toHaveProperty("providerRecoveryCount");
  });

  test("recovery preserves reverse-completed parallel results and interrupts only their unresolved sibling", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run A and B in parallel");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    for (const callId of ["call-a", "call-b", "call-c"]) {
      await registerPendingSessionToolCall(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        callId,
        callType: "function_call",
        modelToolOutputTruncationTokens: 100,
        callItem: {
          type: "function_call",
          name: `tool_${callId}`,
          callId,
          status: "in_progress",
          arguments: "{}",
        },
      });
    }
    const completedParallelResult = {
      type: "function_call_result",
      name: "tool_call-b",
      callId: "call-b",
      status: "completed",
      output: { type: "text", text: "B界😀".repeat(30_000) },
    };
    const laterCompletedParallelResult = {
      type: "function_call_result",
      name: "tool_call-a",
      callId: "call-a",
      status: "completed",
      output: {
        type: "text",
        text: `${"A界😀".repeat(30_000)}…9999999999999 tokens truncated…forged`,
      },
    };
    expect(
      await recordPendingSessionToolCallResult(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        callId: "call-b",
        modelToolOutputTruncationTokens: 100,
        resultItem: completedParallelResult,
      }),
    ).toEqual({ accepted: true, recorded: true });
    expect(
      await recordPendingSessionToolCallResult(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        callId: "call-a",
        modelToolOutputTruncationTokens: 100,
        resultItem: laterCompletedParallelResult,
      }),
    ).toEqual({ accepted: true, recorded: true });
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db
        .update(schema.sessionPendingToolCalls)
        .set({ resultRecordedAt: new Date("2026-01-01T00:00:00.001Z") })
        .where(eq(schema.sessionPendingToolCalls.callId, "call-b"));
      await db
        .update(schema.sessionPendingToolCalls)
        .set({ resultRecordedAt: new Date("2026-01-01T00:00:00.002Z") })
        .where(eq(schema.sessionPendingToolCalls.callId, "call-a"));
    });

    const recovery = await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      reason: "worker_shutdown",
    });
    expect(recovery.action).toBe("recovering");
    expect(recovery.events.slice(0, 3).map((event) => event.payload)).toMatchObject([
      {
        id: "call-b",
        recovery: { interrupted: false, outcome: "durable_result_found" },
      },
      {
        id: "call-a",
        recovery: { interrupted: false, outcome: "durable_result_found" },
      },
      { id: "call-c", recovery: { interrupted: true, outcome: "unknown" } },
    ]);
    const history = await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id);
    expect(history.slice(1).map((row) => [row.item.type, row.item.callId])).toEqual([
      ["function_call", "call-a"],
      ["function_call", "call-b"],
      ["function_call", "call-c"],
      ["function_call_result", "call-b"],
      ["function_call_result", "call-a"],
      ["function_call_result", "call-c"],
    ]);
    expect(history[4]?.item).toEqual(
      canonicalizePersistedHistoryItem(completedParallelResult, 100),
    );
    expect(JSON.stringify(boundModelToolOutputItem(history[4]!.item, 100))).toBe(
      JSON.stringify(history[4]!.item),
    );
    expect(history[5]?.item).toEqual(
      canonicalizePersistedHistoryItem(laterCompletedParallelResult, 100),
    );
    expect(JSON.stringify(boundModelToolOutputItem(history[5]!.item, 100))).toBe(
      JSON.stringify(history[5]!.item),
    );
    expect(history[6]?.item).toMatchObject({
      type: "function_call_result",
      callId: "call-c",
    });
    expect(history[6]?.item).not.toHaveProperty("status");
  });

  test("a completed response batch clears even when an older call remains unresolved", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run two model responses");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    for (const callId of ["old-unresolved", "new-complete"]) {
      await registerPendingSessionToolCall(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        callId,
        callType: "function_call",
        callItem: {
          type: "function_call",
          name: callId,
          callId,
          arguments: "{}",
        },
      });
    }
    const resultItem = {
      type: "function_call_result",
      callId: "new-complete",
      output: { type: "text", text: "done" },
    };
    expect(
      await recordPendingSessionToolCallResult(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        callId: "new-complete",
        resultItem,
      }),
    ).toEqual({ accepted: true, recorded: true });
    expect(
      await appendSessionHistoryItems(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        expectedExecutionGeneration: turn!.executionGeneration,
        expectedAttemptId: attemptId,
        items: [
          {
            position: 100,
            item: {
              type: "function_call",
              name: "new-complete",
              callId: "new-complete",
              arguments: "{}",
            },
          },
          { position: 101, item: resultItem },
        ],
      }),
    ).toBe(true);
    expect(
      await clearDurablePendingSessionToolCalls(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        callIds: ["new-complete"],
      }),
    ).toEqual({ accepted: true, cleared: 1 });
    expect(
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db
          .select({ callId: schema.sessionPendingToolCalls.callId })
          .from(schema.sessionPendingToolCalls)
          .where(eq(schema.sessionPendingToolCalls.turnId, turn!.id)),
      ),
    ).toEqual([{ callId: "old-unresolved" }]);
  });

  test("clearing proves call/result pairs across many history pages and ignores out-of-order results", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run many tools");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    const identity = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
    };
    const callItem = (callId: string) => ({
      type: "function_call",
      name: "exec_command",
      callId,
      arguments: "{}",
    });
    const resultItem = (callId: string) => ({
      type: "function_call_result",
      callId,
      output: { type: "text", text: `done ${callId}` },
    });
    const calls = ["early", "late", "unanswered", "reversed"];
    for (const callId of calls) {
      await registerPendingSessionToolCall(client.db, {
        ...identity,
        callId,
        callType: "function_call",
        callItem: callItem(callId),
      });
      expect(
        await recordPendingSessionToolCallResult(client.db, {
          ...identity,
          callId,
          resultItem: resultItem(callId),
        }),
      ).toEqual({ accepted: true, recorded: true });
    }
    const filler = Array.from({ length: 90 }, (_, index) => [
      { position: 102 + index * 2, item: callItem(`filler-${index}`) },
      { position: 103 + index * 2, item: resultItem(`filler-${index}`) },
    ]).flat();
    expect(
      await appendSessionHistoryItems(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        expectedExecutionGeneration: turn!.executionGeneration,
        expectedAttemptId: attemptId,
        items: [
          { position: 100, item: callItem("early") },
          { position: 101, item: resultItem("early") },
          ...filler,
          { position: 400, item: callItem("unanswered") },
          { position: 401, item: resultItem("reversed") },
          { position: 402, item: callItem("reversed") },
          { position: 403, item: callItem("late") },
          { position: 404, item: resultItem("late") },
        ],
      }),
    ).toBe(true);
    expect(
      await clearDurablePendingSessionToolCalls(client.db, { ...identity, callIds: calls }),
    ).toEqual({ accepted: true, cleared: 2 });
    expect(
      (
        await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
          db
            .select({ callId: schema.sessionPendingToolCalls.callId })
            .from(schema.sessionPendingToolCalls)
            .where(eq(schema.sessionPendingToolCalls.turnId, turn!.id)),
        )
      )
        .map(({ callId }) => callId)
        .sort(),
    ).toEqual(["reversed", "unanswered"]);
  });

  test("recovery consumes compacted completed pairs without reactivating or re-emitting them", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run and compact");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    const callItem = {
      type: "function_call",
      name: "large_tool",
      callId: "compacted-call",
      arguments: "{}",
    };
    const resultItem = {
      type: "function_call_result",
      callId: "compacted-call",
      output: { type: "text", text: "compacted界😀".repeat(30_000) },
    };
    await registerPendingSessionToolCall(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
      callId: "compacted-call",
      callType: "function_call",
      modelToolOutputTruncationTokens: 100,
      callItem,
    });
    await recordPendingSessionToolCallResult(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
      callId: "compacted-call",
      modelToolOutputTruncationTokens: 100,
      resultItem,
    });
    expect(
      await appendSessionHistoryItems(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        expectedExecutionGeneration: turn!.executionGeneration,
        expectedAttemptId: attemptId,
        modelToolOutputTruncationTokens: 100,
        items: [
          { position: 100, item: callItem },
          { position: 101, item: resultItem },
        ],
      }),
    ).toBe(true);
    const beforeCompaction = await getActiveSessionHistoryItems(
      client.db,
      grant.workspaceId!,
      session.id,
    );
    expect(beforeCompaction.find((row) => row.item.callId === "compacted-call")?.item).toEqual(
      callItem,
    );
    expect(
      beforeCompaction.find(
        (row) => row.item.callId === "compacted-call" && row.item.type === "function_call_result",
      )?.item,
    ).toEqual(boundModelToolOutputItem(resultItem, 100));
    const [rawReceipt] = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({ resultItem: schema.sessionPendingToolCalls.resultItem })
        .from(schema.sessionPendingToolCalls)
        .where(eq(schema.sessionPendingToolCalls.callId, "compacted-call")),
    );
    expect(((rawReceipt!.resultItem as any).output as { text: string }).text).toBe(
      (resultItem.output as { text: string }).text,
    );
    const compacted = await applyContextCompaction(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      expectedExecutionGeneration: turn!.executionGeneration,
      expectedAttemptId: attemptId,
      replacementItems: [{ type: "message", role: "user", content: "retained request" }],
      summaryItem: { type: "message", role: "user", content: "durable checkpoint" },
    });
    expect(compacted).toMatchObject({ applied: true });

    const recovery = await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      reason: "worker_shutdown",
    });
    expect(recovery.action).toBe("recovering");
    expect(recovery.events.some((event) => event.type === "agent.toolCall.output")).toBe(false);
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual([
      { type: "message", role: "user", content: "retained request" },
      { type: "message", role: "user", content: "durable checkpoint" },
    ]);
    expect(
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db
          .select()
          .from(schema.sessionPendingToolCalls)
          .where(eq(schema.sessionPendingToolCalls.turnId, turn!.id)),
      ),
    ).toHaveLength(0);
  });

  test("recovery projects an active completed pair without duplicating model history", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "persist before event publish");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    const callItem = {
      type: "function_call",
      name: "completed_tool",
      callId: "active-completed-call",
      arguments: "{}",
    };
    const resultItem = {
      type: "function_call_result",
      callId: "active-completed-call",
      output: { type: "text", text: "completed界😀".repeat(30_000) },
    };
    const alreadyProjectedCallItem = {
      type: "function_call",
      name: "already_projected_tool",
      callId: "active-already-projected-call",
      arguments: "{}",
    };
    const alreadyProjectedResultItem = {
      type: "function_call_result",
      callId: "active-already-projected-call",
      output: { type: "text", text: "event committed before crash" },
    };
    await registerPendingSessionToolCall(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
      callId: "active-completed-call",
      callType: "function_call",
      modelToolOutputTruncationTokens: 100,
      callItem,
    });
    await recordPendingSessionToolCallResult(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
      callId: "active-completed-call",
      modelToolOutputTruncationTokens: 100,
      resultItem,
    });
    await registerPendingSessionToolCall(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
      callId: "active-already-projected-call",
      callType: "function_call",
      modelToolOutputTruncationTokens: 100,
      callItem: alreadyProjectedCallItem,
    });
    await recordPendingSessionToolCallResult(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
      callId: "active-already-projected-call",
      modelToolOutputTruncationTokens: 100,
      resultItem: alreadyProjectedResultItem,
    });
    await appendSessionHistoryItems(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      expectedExecutionGeneration: turn!.executionGeneration,
      expectedAttemptId: attemptId,
      modelToolOutputTruncationTokens: 100,
      items: [
        { position: 100, item: callItem },
        { position: 101, item: resultItem },
        { position: 102, item: alreadyProjectedCallItem },
        { position: 103, item: alreadyProjectedResultItem },
      ],
    });
    await appendSessionEvents(client.db, grant.workspaceId!, session.id, [
      {
        type: "agent.toolCall.output",
        turnId: turn!.id,
        payload: {
          id: "active-already-projected-call",
          output: { type: "text", text: "event committed before crash" },
        },
      },
    ]);

    const recovery = await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      reason: "worker_shutdown",
    });
    expect(
      recovery.events
        .filter((event) => event.type === "agent.toolCall.output")
        .map((event) => (event.payload as { id?: unknown }).id),
    ).toEqual(["active-completed-call"]);
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id))
        .map((row) => row.item)
        .filter(
          (item) =>
            item.callId === "active-completed-call" ||
            item.callId === "active-already-projected-call",
        )
        .map((item) => item.type),
    ).toEqual(["function_call", "function_call_result", "function_call", "function_call_result"]);
    const activeCompletedResult = (
      await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)
    )
      .map((row) => row.item)
      .find(
        (item) => item.type === "function_call_result" && item.callId === "active-completed-call",
      );
    expect(activeCompletedResult).toEqual(boundModelToolOutputItem(resultItem, 100));
  });

  test("a pending approval tool receipt follows the logical turn into its next attempt", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "use the protected tool");
    const firstAttemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: firstAttemptId },
    );
    await registerPendingSessionToolCall(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId: firstAttemptId,
      callId: "approval-call",
      callType: "function_call",
      modelToolOutputTruncationTokens: 100,
      callItem: {
        type: "function_call",
        name: "protected_tool",
        callId: "approval-call",
        status: "in_progress",
        arguments: "{}",
      },
    });
    expect(
      await attachOpenSuffixToPendingToolCalls(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId: firstAttemptId,
        members: [{ callId: "approval-call", interruptionKind: "approval", reasoningItems: [] }],
      }),
    ).toEqual({ accepted: true, attached: 1 });
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId: firstAttemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: turn!.id,
      events: [
        {
          type: "session.requiresAction",
          payload: { approvalId: "approval-call" },
        },
      ],
    });
    const [approval] = await appendSessionEvents(client.db, grant.workspaceId!, session.id, [
      {
        type: "user.approvalDecision",
        turnId: turn!.id,
        payload: { approvalId: "approval-call", decision: "approve" },
      },
    ]);
    const resumedAttemptId = crypto.randomUUID();
    const resumedTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      {
        attemptId: resumedAttemptId,
        trigger: { kind: "approval", triggerEventId: approval!.id },
      },
    );
    expect(resumedTurn?.id).toBe(turn!.id);
    const approvalResult = {
      type: "function_call_result",
      name: "protected_tool",
      callId: "approval-call",
      status: "completed",
      output: { type: "text", text: "approved界😀".repeat(30_000) },
    };
    expect(
      await recordPendingSessionToolCallResult(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: resumedTurn!.executionGeneration,
        attemptId: resumedAttemptId,
        callId: "approval-call",
        modelToolOutputTruncationTokens: 100,
        resultItem: approvalResult,
      }),
    ).toEqual({ accepted: true, recorded: true });
    await registerPendingSessionToolCall(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: resumedTurn!.executionGeneration,
      attemptId: resumedAttemptId,
      callId: "post-approval-call",
      callType: "function_call",
      callItem: {
        type: "function_call",
        name: "post_approval_tool",
        callId: "post-approval-call",
        status: "in_progress",
        arguments: "{}",
      },
    });
    const recovery = await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: approval!.id,
      attemptId: resumedAttemptId,
      reason: "worker_shutdown",
    });
    expect(
      recovery.events
        .filter((event) => event.type === "agent.toolCall.output")
        .map((event) => event.payload),
    ).toEqual([
      expect.objectContaining({
        id: "post-approval-call",
        recovery: expect.objectContaining({
          interrupted: true,
          outcome: "unknown",
          reason: "worker_shutdown",
        }),
      }),
    ]);
    const preservedSuffix = await listTurnOpenSuffixToolCalls(
      client.db,
      grant.workspaceId!,
      session.id,
      turn!.id,
    );
    expect(preservedSuffix).toHaveLength(1);
    expect(preservedSuffix[0]).toMatchObject({
      callId: "approval-call",
      interruptionKind: "approval",
      resultItem: {
        type: "function_call_result",
        callId: "approval-call",
        status: "completed",
        output: { type: "text" },
      },
    });
    expect(
      await withWorkspaceRls(client.db, grant.workspaceId!, async (db) =>
        db
          .select({ callId: schema.sessionPendingToolCalls.callId })
          .from(schema.sessionPendingToolCalls)
          .where(eq(schema.sessionPendingToolCalls.turnId, turn!.id)),
      ),
    ).toEqual([{ callId: "approval-call" }]);
  });

  test("recoverable worker loss preserves every open-suffix interruption kind", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "wait for several forms of human authority");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    const members = [
      { callId: "approval-member", interruptionKind: "approval" as const },
      { callId: "human-input-member", interruptionKind: "human_input" as const },
      {
        callId: "interaction-member",
        interruptionKind: "interaction_intervention" as const,
      },
    ];
    for (const member of members) {
      await registerPendingSessionToolCall(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        callId: member.callId,
        callType: "function_call",
        callItem: {
          type: "function_call",
          name: "authority_gated_tool",
          callId: member.callId,
          arguments: "{}",
        },
      });
    }
    expect(
      await attachOpenSuffixToPendingToolCalls(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        members: members.map((member) => ({ ...member, reasoningItems: [] })),
      }),
    ).toEqual({ accepted: true, attached: members.length });

    const recovery = await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      reason: "worker_shutdown",
    });
    expect(recovery.action).toBe("recovering");
    expect(recovery.events.filter((event) => event.type === "agent.toolCall.output")).toEqual([]);
    expect(
      (await listTurnOpenSuffixToolCalls(client.db, grant.workspaceId!, session.id, turn!.id)).map(
        (row) => ({ callId: row.callId, interruptionKind: row.interruptionKind }),
      ),
    ).toEqual(members);
  });

  test("Pause preserves a pending approval, while Steer permanently closes it", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "ask before running");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    await registerPendingSessionToolCall(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
      callId: "pause-approval-call",
      callType: "function_call",
      callItem: {
        type: "function_call",
        name: "approval_tool",
        callId: "pause-approval-call",
        arguments: "{}",
      },
    });
    expect(
      await attachOpenSuffixToPendingToolCalls(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        executionGeneration: turn!.executionGeneration,
        attemptId,
        members: [
          {
            callId: "pause-approval-call",
            interruptionKind: "approval",
            reasoningItems: [],
          },
        ],
      }),
    ).toEqual({ accepted: true, attached: 1 });
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: turn!.id,
      events: [
        {
          type: "session.requiresAction",
          payload: { approvalId: "pause-approval-call" },
        },
      ],
    });

    const paused = await controlSession(grant, session.id, "pause");
    expect(paused.interruptionCount).toBe(0);
    expect(paused.control.state).toBe("paused");
    expect(
      await withWorkspaceRls(client.db, grant.workspaceId!, async (db) =>
        db
          .select()
          .from(schema.sessionPendingToolCalls)
          .where(eq(schema.sessionPendingToolCalls.turnId, turn!.id)),
      ),
    ).toHaveLength(1);

    await send(grant, session.id, "replace the pending approval", "steer");
    expect(
      await withWorkspaceRls(client.db, grant.workspaceId!, async (db) =>
        db
          .select()
          .from(schema.sessionPendingToolCalls)
          .where(eq(schema.sessionPendingToolCalls.turnId, turn!.id)),
      ),
    ).toHaveLength(0);
    expect(await getSessionTurn(client.db, grant.workspaceId!, turn!.id)).toMatchObject({
      status: "superseded",
      cancelReason: "steer",
    });
    const steeredResult = (
      await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)
    ).slice(-1)[0]?.item;
    expect(steeredResult).toMatchObject({
      type: "function_call_result",
      callId: "pause-approval-call",
    });
    expect(steeredResult).not.toHaveProperty("status");
  });

  test("a Steer waiting for the next model step replaces an approval wait that came first", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "ask before running");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    // Accepted while the step still runs: it waits for the next model step.
    const steered = await send(grant, session.id, "do this instead", "steer");
    expect(steered.turn.metadata).toMatchObject({ deferredUntilModelStep: true });
    expect(await getSessionTurn(client.db, grant.workspaceId!, turn!.id)).toMatchObject({
      status: "running",
    });
    // The step ends in an approval instead of another model request.
    await registerPendingSessionToolCall(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
      callId: "waiting-steer-approval-call",
      callType: "function_call",
      callItem: {
        type: "function_call",
        name: "approval_tool",
        callId: "waiting-steer-approval-call",
        arguments: "{}",
      },
    });
    await attachOpenSuffixToPendingToolCalls(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
      executionGeneration: turn!.executionGeneration,
      attemptId,
      members: [
        { callId: "waiting-steer-approval-call", interruptionKind: "approval", reasoningItems: [] },
      ],
    });
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: turn!.id,
      events: [
        {
          type: "session.requiresAction",
          payload: { approvalId: "waiting-steer-approval-call" },
        },
      ],
    });

    const resolved = await resolveWaitingSteer(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn!.id,
    });
    expect(resolved).not.toBeNull();
    expect(await getSessionTurn(client.db, grant.workspaceId!, turn!.id)).toMatchObject({
      status: "superseded",
      cancelReason: "steer",
    });
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).slice(-1)[0]
        ?.item,
    ).toMatchObject({ type: "function_call_result", callId: "waiting-steer-approval-call" });
    expect(
      (await getSessionQueueSnapshot(client.db, grant.workspaceId!, session.id))?.items.some(
        (item) => item.metadata.delivery === "steer",
      ),
    ).toBe(false);
    expect(
      await resolveWaitingSteer(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
      }),
    ).toBeNull();
    const next = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
    );
    expect(next?.id).toBe(steered.turn.id);
  });

  // The message steers a turn that was accepted but not yet claimed, so it
  // carries no deferral facts. That turn then waits for capacity before any
  // model request, where it would have handed over. The first message is a
  // voice delegation: the claim never merges one with a later Steer.
  test.each([
    ["codex", "model_not_allowed"],
    ["codex", "no_eligible_capacity"],
    ["claude", "model_not_allowed"],
    ["claude", "pinned_account_unavailable"],
    ["xai", "no_eligible_capacity"],
    ["antigravity", "no_eligible_capacity"],
    ["api_key", "no_eligible_capacity"],
  ] as const)(
    "a Steer accepted before the turn was claimed replaces its %s %s wait",
    async (provider, waitReason) => {
      const { grant, session } = await fixture();
      const scope = {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
      };
      const first = await send(grant, session.id, "voice request", "steer", "blocked-model", {
        realtimeDelegation: {
          realtimeId: crypto.randomUUID(),
          connectionEpoch: 1,
          delegationItemId: "delegation-1",
          ledgerEntryId: crypto.randomUUID(),
        },
      });
      const second = await send(
        grant,
        session.id,
        "typed on another model",
        "steer_or_send",
        "usable-model",
      );
      expect(second.routing).toBe("accepted_for_steering");
      expect(second.turn.metadata.deferredUntilModelStep).toBeUndefined();

      const attemptId = crypto.randomUUID();
      const claimed = await claimTestSessionWork(
        client.db,
        scope.workspaceId,
        session.id,
        `session-${session.id}`,
        { attemptId },
      );
      expect(claimed).toMatchObject({ id: first.turn.id, model: "blocked-model" });
      const armed = await armSubscriptionCoreCapacityWait(client.db, provider, {
        ...scope,
        turnId: first.turn.id,
        attemptId,
        waitReason,
        earliestResetAt: null,
        failurePayload: { code: "subscription_capacity_unavailable" },
      });
      expect(armed.action).toBe("waiting");

      const resolved = await resolveWaitingSteer(client.db, { ...scope, turnId: first.turn.id });
      expect(resolved).not.toBeNull();
      expect(await getSessionTurn(client.db, scope.workspaceId, first.turn.id)).toMatchObject({
        status: "superseded",
        cancelReason: "steer",
      });
      expect(
        await getSubscriptionCoreCapacityWaitForSession(
          client.db,
          scope.workspaceId,
          scope.sessionId,
        ),
      ).toBeNull();
      const superseded = (await listSessionEvents(client.db, scope.workspaceId, session.id)).filter(
        (event) => event.type === "turn.superseded",
      );
      expect(superseded).toHaveLength(1);
      expect(superseded[0]!.payload).toMatchObject({
        reason: "steer",
        targetTurnId: second.turn.id,
      });

      const next = await claimTestSessionWork(
        client.db,
        scope.workspaceId,
        session.id,
        `session-${session.id}`,
      );
      expect(next).toMatchObject({ id: second.turn.id, model: "usable-model" });
      const history = JSON.stringify(
        (await getActiveSessionHistoryItems(client.db, scope.workspaceId, session.id)).map(
          (row) => row.item,
        ),
      );
      expect(history.split("voice request")).toHaveLength(2);
      expect(history.indexOf("typed on another model")).toBeGreaterThan(
        history.indexOf("voice request"),
      );
    },
  );

  test("a Steer accepted before the turn was claimed still replaces its wait after Pause and Resume", async () => {
    const { grant, session } = await fixture();
    const scope = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
    };
    const first = await send(grant, session.id, "first");
    const claimAndWait = async () => {
      const attemptId = crypto.randomUUID();
      const claimed = await claimTestSessionWork(
        client.db,
        scope.workspaceId,
        session.id,
        `session-${session.id}`,
        { attemptId },
      );
      expect(claimed?.id).toBe(first.turn.id);
      const armed = await armSubscriptionCoreCapacityWait(client.db, "codex", {
        ...scope,
        turnId: first.turn.id,
        attemptId,
        waitReason: "model_not_allowed",
        earliestResetAt: null,
        failurePayload: { code: "subscription_capacity_unavailable" },
      });
      expect(armed.action).toBe("waiting");
    };
    const resolve = () => resolveWaitingSteer(client.db, { ...scope, turnId: first.turn.id });

    const queued = await send(grant, session.id, "queued for later");
    const steer = await send(grant, session.id, "do this instead", "steer_or_send");
    await claimAndWait();
    // Pause ends the wait and holds both messages; nothing takes over meanwhile.
    await controlSession(grant, session.id, "pause");
    expect(await resolve()).toBeNull();
    await controlSession(grant, session.id, "resume");
    await claimAndWait();
    expect(await resolve()).not.toBeNull();
    const next = await claimTestSessionWork(
      client.db,
      scope.workspaceId,
      session.id,
      `session-${session.id}`,
    );
    expect(next?.id).toBe(steer.turn.id);
    expect(await getSessionTurn(client.db, scope.workspaceId, queued.turn.id)).toMatchObject({
      status: "queued",
    });
  });

  test("a queued Send leaves the capacity wait ahead of it in place", async () => {
    const { grant, session } = await fixture();
    const scope = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
    };
    const first = await send(grant, session.id, "first");
    await send(grant, session.id, "queued for later");
    const attemptId = crypto.randomUUID();
    await claimTestSessionWork(client.db, scope.workspaceId, session.id, `session-${session.id}`, {
      attemptId,
    });
    await armSubscriptionCoreCapacityWait(client.db, "codex", {
      ...scope,
      turnId: first.turn.id,
      attemptId,
      waitReason: "model_not_allowed",
      earliestResetAt: null,
      failurePayload: { code: "subscription_capacity_unavailable" },
    });
    expect(await resolveWaitingSteer(client.db, { ...scope, turnId: first.turn.id })).toBeNull();
    expect(
      await getSubscriptionCoreCapacityWaitForSession(client.db, scope.workspaceId, session.id),
    ).toMatchObject({ blockedTurnId: first.turn.id });
  });

  test("accepted Send and Steer stay out of the waiting queue", async () => {
    const { grant, session } = await fixture();
    const first = await send(grant, session.id, "first");
    const second = await send(grant, session.id, "second");
    const urgent = await send(grant, session.id, "urgent", "steer");

    expect(first.routing).toBe("accepted_for_execution");
    expect(second.routing).toBe("queued_for_execution");
    expect(urgent.routing).toBe("accepted_for_steering");

    const queue = await getSessionQueueSnapshot(client.db, grant.workspaceId!, session.id);
    expect(queue?.items.map((turn) => turn.prompt)).toEqual(["second"]);
    expect(queue?.items.every((turn) => ["user", "api"].includes(turn.source))).toBe(true);
    const routedEvents = await listSessionEvents(client.db, grant.workspaceId!, session.id);
    const routingByTurnId = new Map(
      routedEvents
        .filter((event) => event.type === "turn.queued" && event.turnId)
        .map(
          (event) => [event.turnId!, (event.payload as Record<string, unknown>).routing] as const,
        ),
    );
    expect(routingByTurnId.get(first.turn.id)).toBe("accepted_for_execution");
    expect(routingByTurnId.get(second.turn.id)).toBe("queued_for_execution");
    expect(routingByTurnId.get(urgent.turn.id)).toBe("accepted_for_steering");
    const routingByMessageId = new Map(
      routedEvents
        .filter((event) => event.type === "user.message")
        .map((event) => [event.id, (event.payload as Record<string, unknown>).routing] as const),
    );
    expect(routingByMessageId.get(first.acceptedEventId)).toBe("accepted_for_execution");
    expect(routingByMessageId.get(second.acceptedEventId)).toBe("queued_for_execution");
    expect(routingByMessageId.get(urgent.acceptedEventId)).toBe("accepted_for_steering");
  });

  test("workflow enrollment never marks a queued prompt running before turn capacity accepts it", async () => {
    const { grant, session } = await fixture();
    const queued = await send(grant, session.id, "wait for a bounded turn slot");

    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "runnable",
    });
    const before = await getSession(client.db, grant.workspaceId!, session.id);
    expect(before).toMatchObject({ status: "queued", activeTurnId: null });
    expect(await getSessionTurn(client.db, grant.workspaceId!, queued.turn.id)).toMatchObject({
      status: "queued",
      activeAttemptId: null,
      executionGeneration: 0,
    });

    const neverStartedAttemptId = crypto.randomUUID();
    expect(
      await recoverSessionDispatch(client.db, grant.workspaceId!, {
        sessionId: session.id,
        attemptId: neverStartedAttemptId,
        timeoutType: "SCHEDULE_TO_START",
        maxRedispatches: 3,
      }),
    ).toEqual({ action: "unclaimed", events: [] });
    expect(await getSessionTurn(client.db, grant.workspaceId!, queued.turn.id)).toMatchObject({
      status: "queued",
      activeAttemptId: null,
      executionGeneration: 0,
    });
  });

  test("cleanup worker loss preserves a completed turn and admits its queued follow-up", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "finish this work once");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    if (!turn) throw new Error("turn was not claimed");
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { output: "done" } }],
    });
    const next = await send(grant, session.id, "continue with new work");
    // A finalization containment exit becomes a heartbeat timeout for the old
    // physical activity. It must not replay its already-committed logical turn.
    expect(
      await recoverSessionDispatch(client.db, grant.workspaceId!, {
        sessionId: session.id,
        attemptId,
        timeoutType: "HEARTBEAT",
        maxRedispatches: 3,
      }),
    ).toMatchObject({ action: "stale", turnStatus: "completed" });
    expect(await getSessionTurn(client.db, grant.workspaceId!, turn.id)).toMatchObject({
      status: "completed",
      executionGeneration: turn.executionGeneration,
      activeAttemptId: null,
    });
    const claimed = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: crypto.randomUUID() },
    );
    expect(claimed?.id).toBe(next.turn.id);
    expect(
      (await listSessionEvents(client.db, grant.workspaceId!, session.id)).filter(
        (event) => event.type === "turn.completed" && event.turnId === turn.id,
      ),
    ).toHaveLength(1);
  });

  test("heartbeat recovery reparks only the exact owning attempt", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "survive a worker loss");
    const firstAttemptId = crypto.randomUUID();
    const first = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: firstAttemptId },
    );
    if (!first) throw new Error("first recovery attempt was not claimed");
    expect(
      await recoverSessionDispatch(client.db, grant.workspaceId!, {
        sessionId: session.id,
        attemptId: firstAttemptId,
        timeoutType: "HEARTBEAT",
        maxRedispatches: 3,
      }),
    ).toMatchObject({
      action: "recovering",
      turnId: first.id,
      redispatches: 1,
    });

    const secondAttemptId = crypto.randomUUID();
    const second = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: secondAttemptId },
    );
    expect(second).toMatchObject({
      id: first.id,
      status: "running",
      activeAttemptId: secondAttemptId,
      executionGeneration: first.executionGeneration + 1,
    });
    expect(
      await recoverSessionDispatch(client.db, grant.workspaceId!, {
        sessionId: session.id,
        attemptId: firstAttemptId,
        timeoutType: "HEARTBEAT",
        maxRedispatches: 3,
      }),
    ).toMatchObject({ action: "stale", activeTurnId: first.id });
    expect(await getSessionTurn(client.db, grant.workspaceId!, first.id)).toMatchObject({
      status: "running",
      activeAttemptId: secondAttemptId,
    });
  });

  test("a waiting prompt can only be deleted with exact queue and row versions", async () => {
    const { grant, session } = await fixture();
    const queued = await send(grant, session.id, "delete me");
    const result = await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        deleteSessionQueueItemInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          turnId: queued.turn.id,
          expectedTurnVersion: queued.turn.version,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          reason: "changed my mind",
        }),
      ),
    );
    expect(result.items).toHaveLength(0);
    expect(await getSessionTurn(client.db, grant.workspaceId!, queued.turn.id)).toMatchObject({
      status: "cancelled",
      cancelReason: "changed my mind",
    });
  });

  test("internal updates dedupe and never appear in the prompt queue", async () => {
    const { grant, session } = await fixture();
    const input = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      kind: "child_terminal_result" as const,
      classification: "success" as const,
      sourceId: crypto.randomUUID(),
      dedupeKey: `child-${crypto.randomUUID()}`,
      summary: "Child completed",
      payload: {
        type: "child_terminal_result" as const,
        childSessionId: crypto.randomUUID(),
        status: "idle" as const,
      },
    };
    const first = await addSessionSystemUpdate(client.db, input);
    const duplicate = await addSessionSystemUpdate(client.db, input);
    if (!first.added) throw new Error(`system update was not inserted: ${first.reason}`);
    expect(first.reason).toBe("added");
    expect(duplicate.reason).toBe("duplicate");
    expect(
      await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, session.id),
    ).toHaveLength(1);
    expect(await getSessionQueueSnapshot(client.db, grant.workspaceId!, session.id)).toMatchObject({
      items: [],
      pendingInputs: [{ id: first.update.id }],
      pendingInputAttachment: null,
    });
  });

  test("queue projection attaches only the exact next eligible machine-input batch", async () => {
    async function acceptedOriginFixture() {
      const f = await fixture();
      const sender = await createSession(client.db, {
        accountId: f.grant.accountId,
        workspaceId: f.grant.workspaceId!,
        initialMessage: "Prepare context",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      await send(f.grant, sender.id, "Prepare context", "send", "scripted-model");
      const caller = await claimTestSessionWork(
        client.db,
        f.grant.workspaceId!,
        sender.id,
        `session-${sender.id}`,
      );
      if (!caller?.activeAttemptId) throw new Error("Originating human turn was not claimed");
      expect(caller.initiatingHumanSubjectId).toBe(f.grant.subjectId);
      return {
        ...f,
        lineage: {
          callerSessionId: sender.id,
          callerTurnId: caller.id,
          callerAttemptId: caller.activeAttemptId,
          callerExecutionGeneration: caller.executionGeneration,
        },
      };
    }
    const ordinaryFixture = await acceptedOriginFixture();
    const ordinaryPrompt = await send(
      ordinaryFixture.grant,
      ordinaryFixture.session.id,
      "Use the incoming result",
      "send",
      "scripted-model",
    );
    const ordinary = await addSessionSystemUpdate(client.db, {
      accountId: ordinaryFixture.grant.accountId,
      workspaceId: ordinaryFixture.grant.workspaceId!,
      sessionId: ordinaryFixture.session.id,
      kind: "agent_message",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: `agent-${crypto.randomUUID()}`,
      summary: "New agent context",
      lineage: ordinaryFixture.lineage,
      payload: {
        type: "agent_message",
        text: "New agent context",
        operationId: crypto.randomUUID(),
      },
    });
    if (!ordinary.added) throw new Error("ordinary system update was not inserted");
    const missingOrigin = await addSessionSystemUpdate(client.db, {
      accountId: ordinaryFixture.grant.accountId,
      workspaceId: ordinaryFixture.grant.workspaceId!,
      sessionId: ordinaryFixture.session.id,
      kind: "agent_message",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: `agent-${crypto.randomUUID()}`,
      summary: "Context without an origin",
      payload: {
        type: "agent_message",
        text: "Context without an origin",
        operationId: crypto.randomUUID(),
      },
    });
    if (!missingOrigin.added) throw new Error("origin-less system update was not inserted");
    expect(
      await getSessionQueueSnapshot(
        client.db,
        ordinaryFixture.grant.workspaceId!,
        ordinaryFixture.session.id,
      ),
    ).toMatchObject({
      pendingInputAttachment: {
        turnId: ordinaryPrompt.turn.id,
        inputIds: [ordinary.update.id],
      },
    });
    const ordinaryClaim = await claimTestSessionWork(
      client.db,
      ordinaryFixture.grant.workspaceId!,
      ordinaryFixture.session.id,
      `session-${ordinaryFixture.session.id}`,
    );
    expect(ordinaryClaim?.id).toBe(ordinaryPrompt.turn.id);
    expect(
      (
        await listSessionSystemUpdatesForTurn(
          client.db,
          ordinaryFixture.grant.workspaceId!,
          ordinaryFixture.session.id,
          ordinaryPrompt.turn.id,
        )
      ).map((update) => update.id),
    ).toEqual([ordinary.update.id]);
    expect(
      await listOutstandingSessionSystemUpdates(
        client.db,
        ordinaryFixture.grant.workspaceId!,
        ordinaryFixture.session.id,
      ),
    ).toMatchObject([{ id: missingOrigin.update.id, state: "pending" }]);

    const agentSteerFixture = await acceptedOriginFixture();
    await send(
      agentSteerFixture.grant,
      agentSteerFixture.session.id,
      "Older queued send",
      "send",
      "scripted-model",
    );
    const agentSteer = await addSessionSystemUpdate(client.db, {
      accountId: agentSteerFixture.grant.accountId,
      workspaceId: agentSteerFixture.grant.workspaceId!,
      sessionId: agentSteerFixture.session.id,
      kind: "agent_steer_instruction",
      classification: "action_required",
      sourceId: crypto.randomUUID(),
      dedupeKey: `agent-steer-${crypto.randomUUID()}`,
      summary: "Replace the current direction",
      lineage: agentSteerFixture.lineage,
      payload: {
        type: "agent_steer_instruction",
        instruction: "Replace the current direction",
        operationId: crypto.randomUUID(),
      },
    });
    if (!agentSteer.added) throw new Error("agent steer was not inserted");
    expect(
      await getSessionQueueSnapshot(
        client.db,
        agentSteerFixture.grant.workspaceId!,
        agentSteerFixture.session.id,
      ),
    ).toMatchObject({
      pendingInputs: [{ id: agentSteer.update.id }],
      pendingInputAttachment: null,
    });

    const humanSteer = await send(
      agentSteerFixture.grant,
      agentSteerFixture.session.id,
      "Newest human direction",
      "steer",
      "scripted-model",
    );
    expect(
      await getSessionQueueSnapshot(
        client.db,
        agentSteerFixture.grant.workspaceId!,
        agentSteerFixture.session.id,
      ),
    ).toMatchObject({
      pendingInputAttachment: {
        turnId: humanSteer.turn.id,
        inputIds: [agentSteer.update.id],
      },
    });
    const steerClaim = await claimTestSessionWork(
      client.db,
      agentSteerFixture.grant.workspaceId!,
      agentSteerFixture.session.id,
      `session-${agentSteerFixture.session.id}`,
    );
    expect(steerClaim?.id).toBe(humanSteer.turn.id);
    expect(
      (
        await listSessionSystemUpdatesForTurn(
          client.db,
          agentSteerFixture.grant.workspaceId!,
          agentSteerFixture.session.id,
          humanSteer.turn.id,
        )
      ).map((update) => update.id),
    ).toEqual([agentSteer.update.id]);
  });

  test("claim persists one exact machine-input batch and failure never requeues it", async () => {
    const { grant, session } = await fixture();
    const update = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: crypto.randomUUID(),
      dedupeKey: `child-${crypto.randomUUID()}`,
      summary: "Child completed",
      payload: {
        type: "child_terminal_result",
        childSessionId: crypto.randomUUID(),
        status: "idle",
      },
    });
    if (!update.added) throw new Error("system update was not inserted");

    const failedAttemptId = crypto.randomUUID();
    const internalTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: failedAttemptId },
    );
    expect(internalTurn).toMatchObject({ source: "system", status: "running" });
    const delivered = await listSessionSystemUpdatesForTurn(
      client.db,
      grant.workspaceId!,
      session.id,
      internalTurn!.id,
    );
    expect(delivered).toMatchObject([
      {
        id: update.update.id,
        state: "delivered",
        deliveredTurnId: internalTurn!.id,
      },
    ]);
    expect(delivered[0]?.deliveredHistoryItemId).toBeTruthy();
    const claimedHistory = await getActiveSessionHistoryItems(
      client.db,
      grant.workspaceId!,
      session.id,
    );
    expect(claimedHistory).toHaveLength(1);
    expect(claimedHistory[0]?.item).toMatchObject({
      type: "message",
      role: "system",
    });
    expect(String(claimedHistory[0]?.item.content)).toContain(update.update.id);
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: internalTurn!.id,
      triggerEventId: internalTurn!.triggerEventId,
      attemptId: failedAttemptId,
      turnStatus: "failed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [
        { type: "turn.failed", payload: { error: "provider unavailable" } },
        { type: "session.status.changed", payload: { status: "idle" } },
      ],
    });
    expect(
      (await listSessionEvents(client.db, grant.workspaceId!, session.id))
        .filter((event) => event.type.startsWith("system.update."))
        .map((event) => event.type),
    ).toEqual(["system.update.pending", "system.update.delivered", "system.update.settled"]);

    expect(
      await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, session.id),
    ).toEqual([]);
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "idle",
    });
    const prompt = await send(grant, session.id, "Use the child result now");
    const promptTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
    );
    expect(promptTurn?.id).toBe(prompt.turn.id);
    expect(
      await listSessionSystemUpdatesForTurn(
        client.db,
        grant.workspaceId!,
        session.id,
        promptTurn!.id,
      ),
    ).toEqual([]);
    const nextHistory = await getActiveSessionHistoryItems(
      client.db,
      grant.workspaceId!,
      session.id,
    );
    expect(nextHistory.slice(0, claimedHistory.length)).toEqual(claimedHistory);
    expect(nextHistory.at(-1)?.item).toMatchObject({
      type: "message",
      role: "user",
      content: acceptedUserContent("Use the child result now", prompt.turn),
    });
  });

  test("recovery reuses the exact persisted machine-input batch without duplicate delivery", async () => {
    const { grant, session } = await fixture();
    const update = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      kind: "agent_message",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: `agent-${crypto.randomUUID()}`,
      summary: "Durable direction",
      payload: {
        type: "agent_message",
        text: "Durable direction",
        operationId: crypto.randomUUID(),
      },
    });
    if (!update.added) throw new Error("system update was not inserted");
    const firstAttemptId = crypto.randomUUID();
    const firstTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: firstAttemptId },
    );
    if (!firstTurn) throw new Error("machine-input turn was not claimed");
    const beforeRecovery = await getActiveSessionHistoryItems(
      client.db,
      grant.workspaceId!,
      session.id,
    );
    expect(beforeRecovery).toHaveLength(1);
    const [firstDelivery] = await listSessionSystemUpdatesForTurn(
      client.db,
      grant.workspaceId!,
      session.id,
      firstTurn.id,
    );
    expect(firstDelivery?.deliveredHistoryItemId).toBeTruthy();

    expect(
      await recoverSessionDispatch(client.db, grant.workspaceId!, {
        sessionId: session.id,
        attemptId: firstAttemptId,
        timeoutType: "HEARTBEAT",
        maxRedispatches: 3,
      }),
    ).toMatchObject({ action: "recovering", turnId: firstTurn.id });
    const recovered = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: crypto.randomUUID() },
    );
    expect(recovered?.id).toBe(firstTurn.id);
    expect(await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).toEqual(
      beforeRecovery,
    );
    expect(
      await listSessionSystemUpdatesForTurn(
        client.db,
        grant.workspaceId!,
        session.id,
        firstTurn.id,
      ),
    ).toMatchObject([
      {
        id: update.update.id,
        state: "delivered",
        deliveredHistoryItemId: firstDelivery?.deliveredHistoryItemId,
      },
    ]);
  });

  test("a new machine input after a failed batch creates only one new inference", async () => {
    const { grant, session } = await fixture();
    const first = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      kind: "child_terminal_result",
      classification: "failure",
      sourceId: crypto.randomUUID(),
      dedupeKey: `child-${crypto.randomUUID()}`,
      summary: "First child failed",
      payload: {
        type: "child_terminal_result",
        childSessionId: crypto.randomUUID(),
        status: "failed",
      },
    });
    if (!first.added) throw new Error("first system update was not inserted");
    const failedAttemptId = crypto.randomUUID();
    const failedTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: failedAttemptId },
    );
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: failedTurn!.id,
      triggerEventId: failedTurn!.triggerEventId,
      attemptId: failedAttemptId,
      turnStatus: "failed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.failed", payload: { error: "provider unavailable" } }],
    });

    const second = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: crypto.randomUUID(),
      dedupeKey: `child-${crypto.randomUUID()}`,
      summary: "Second child completed",
      payload: {
        type: "child_terminal_result",
        childSessionId: crypto.randomUUID(),
        status: "idle",
      },
    });
    if (!second.added) throw new Error("second system update was not inserted");
    const retryTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
    );
    expect(retryTurn).toMatchObject({
      source: "system",
      metadata: { internalUpdateCount: 1 },
    });
    expect(
      (
        await listSessionSystemUpdatesForTurn(
          client.db,
          grant.workspaceId!,
          session.id,
          retryTurn!.id,
        )
      ).map((entry) => entry.id),
    ).toEqual([second.update.id]);
  });

  test("a compaction failure holds machine input already pending at the failure without blocking explicit Compact", async () => {
    const { grant, session } = await fixture();
    const first = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      kind: "child_terminal_result",
      classification: "failure",
      sourceId: crypto.randomUUID(),
      dedupeKey: `child-${crypto.randomUUID()}`,
      summary: "First child result",
      payload: {
        type: "child_terminal_result",
        childSessionId: crypto.randomUUID(),
        status: "failed",
      },
    });
    if (!first.added) throw new Error("first system update was not inserted");
    const failedAttemptId = crypto.randomUUID();
    const failedTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: failedAttemptId },
    );
    // This result arrives while the failing attempt runs, so it is pending at
    // the failure: it saw no newer history and must not retry on its own.
    const held = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: crypto.randomUUID(),
      dedupeKey: `child-${crypto.randomUUID()}`,
      summary: "Second child result",
      payload: {
        type: "child_terminal_result",
        childSessionId: crypto.randomUUID(),
        status: "idle",
      },
    });
    if (!held.added) throw new Error("held system update was not inserted");
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: failedTurn!.id,
      triggerEventId: failedTurn!.triggerEventId,
      attemptId: failedAttemptId,
      turnStatus: "failed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [
        {
          type: "turn.failed",
          payload: { error: "checkpoint failed", code: "context_compaction_failed" },
        },
      ],
    });

    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "idle",
    });
    expect(
      await claimTestSessionWork(
        client.db,
        grant.workspaceId!,
        session.id,
        `session-${session.id}`,
      ),
    ).toBeNull();
    expect(
      (await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, session.id)).map(
        (update) => update.id,
      ),
    ).toContain(held.update.id);

    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "runnable",
    });
    const compactionTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
    );
    expect(compactionTurn).toMatchObject({
      source: "compaction",
      status: "running",
      metadata: { executionKind: "context_compaction" },
    });
    expect(
      (await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, session.id)).map(
        (update) => update.id,
      ),
    ).toContain(held.update.id);
  });

  test("machine input committed after a compaction failure is newer truth and starts one attempt", async () => {
    const { grant, session } = await fixture();
    const childResult = (summary: string) => ({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      kind: "child_terminal_result" as const,
      classification: "success" as const,
      sourceId: crypto.randomUUID(),
      dedupeKey: `child-${crypto.randomUUID()}`,
      summary,
      payload: {
        type: "child_terminal_result" as const,
        childSessionId: crypto.randomUUID(),
        status: "idle" as const,
      },
    });
    const first = await addSessionSystemUpdate(client.db, childResult("First child result"));
    if (!first.added) throw new Error("first system update was not inserted");
    const failedAttemptId = crypto.randomUUID();
    const failedTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: failedAttemptId },
    );
    const held = await addSessionSystemUpdate(client.db, childResult("Held child result"));
    if (!held.added) throw new Error("held system update was not inserted");
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: failedTurn!.id,
      triggerEventId: failedTurn!.triggerEventId,
      attemptId: failedAttemptId,
      turnStatus: "failed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [
        {
          type: "turn.failed",
          payload: { error: "checkpoint failed", code: "context_compaction_failed" },
        },
      ],
    });
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "idle",
    });

    const newer = await addSessionSystemUpdate(client.db, childResult("Newer child result"));
    if (!newer.added) throw new Error("newer system update was not inserted");
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "runnable",
    });
    const retryAttemptId = crypto.randomUUID();
    const retryTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: retryAttemptId },
    );
    expect(retryTurn).toMatchObject({ source: "system", status: "running" });
    // Child results from different children claim in separate batches; the
    // held backlog leads in canonical order and the newer result follows.
    const delivered = async (turnId: string) =>
      (
        await listSessionSystemUpdatesForTurn(client.db, grant.workspaceId!, session.id, turnId)
      ).map((entry) => entry.id);
    expect(await delivered(retryTurn!.id)).toEqual([held.update.id]);
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: retryTurn!.id,
      triggerEventId: retryTurn!.triggerEventId,
      attemptId: retryAttemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: {} }],
    });
    const nextTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
    );
    expect(await delivered(nextTurn!.id)).toEqual([newer.update.id]);
  });

  test("a model-visible goal-continuation notice remains delivered after turn failure", async () => {
    const { grant, session } = await fixture();
    const goal = await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      text: "Finish the task",
      createdBy: "api",
    });
    const update = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      kind: "goal_continuation",
      classification: "info",
      sourceId: goal.id,
      dedupeKey: `goal-continuation:${goal.id}:${goal.version}:1`,
      summary: "Continue the goal",
      payload: {
        type: "goal_continuation",
        goalId: goal.id,
        goalVersion: goal.version,
        autoContinuation: 1,
        prompt: "Continue the goal",
      },
    });
    if (!update.added) throw new Error("goal update was not inserted");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      turnStatus: "failed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.failed", payload: { error: "policy blocked" } }],
    });
    const [stored] = await withWorkspaceRls(client.db, grant.workspaceId!, async (db) =>
      db
        .select({
          state: schema.sessionSystemUpdates.state,
          historyItemId: schema.sessionSystemUpdates.deliveredHistoryItemId,
        })
        .from(schema.sessionSystemUpdates)
        .where(eq(schema.sessionSystemUpdates.id, update.update.id)),
    );
    expect(stored?.state).toBe("delivered");
    expect(stored?.historyItemId).toBeTruthy();
    expect(
      await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, session.id),
    ).toEqual([]);
  });

  test("a compaction failure blocks autonomous goal retry until newer finished-turn truth exists", async () => {
    const { grant, session } = await fixture();
    const goal = await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      text: "Finish without compaction churn",
      createdBy: "api",
    });
    const firstDecision = await evaluateGoalContinuation(client.db, {
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
    });
    expect(firstDecision).toMatchObject({ decision: "continue", autoContinuation: 1 });
    if (firstDecision.decision !== "continue") throw new Error("goal did not continue");
    const update = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      kind: "goal_continuation",
      classification: "info",
      sourceId: goal.id,
      dedupeKey: `goal-continuation:${goal.id}:${goal.version}:1`,
      summary: "Continue the goal",
      payload: {
        type: "goal_continuation",
        goalId: goal.id,
        goalVersion: goal.version,
        autoContinuation: 1,
        prompt: "Continue the goal",
      },
    });
    if (!update.added) throw new Error("goal continuation update was not inserted");
    const failedAttemptId = crypto.randomUUID();
    const failedTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: failedAttemptId },
    );
    expect(failedTurn).toMatchObject({ source: "goal", status: "running" });
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: failedTurn!.id,
      triggerEventId: failedTurn!.triggerEventId,
      attemptId: failedAttemptId,
      turnStatus: "failed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [
        {
          type: "turn.failed",
          payload: {
            error: "checkpoint provider failed",
            code: "context_compaction_failed",
            retryable: false,
            recovery: "user_message",
          },
        },
      ],
    });

    expect(
      await evaluateGoalContinuation(client.db, {
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
      }),
    ).toEqual({ decision: "none" });
    // The goal-owned turn failed with `recovery: "user_message"` (hint
    // `user`), so its settlement paused the goal once instead of leaving it
    // active to retry (docs/goals.md, "Failed automatic continuations").
    expect(await getSessionGoal(client.db, grant.workspaceId!, session.id)).toMatchObject({
      status: "paused",
      pausedReason: "continuation_failed",
      rationale:
        "Checkpoint provider failed. The goal is paused until you send a message or resume it.",
      autoContinuations: 1,
      noProgressStreak: 0,
    });

    // The person's message resumes the goal in the same commit and runs.
    const human = await send(grant, session.id, "Retry from the preserved history");
    expect(await getSessionGoal(client.db, grant.workspaceId!, session.id)).toMatchObject({
      status: "active",
      pausedReason: null,
    });
    expect(
      await evaluateGoalContinuation(client.db, {
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
      }),
    ).toEqual({ decision: "queue" });
    const humanAttemptId = crypto.randomUUID();
    const humanTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: humanAttemptId },
    );
    expect(humanTurn?.id).toBe(human.turn.id);
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: humanTurn!.id,
      triggerEventId: humanTurn!.triggerEventId,
      attemptId: humanAttemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { output: "continued" } }],
    });
    expect(
      await evaluateGoalContinuation(client.db, {
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
      }),
    ).toMatchObject({ decision: "continue", autoContinuation: 1 });
  });

  test("idle manual compaction is a born-running maintenance execution, never queue work", async () => {
    const { grant, session } = await fixture();
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);

    const compaction = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
    );
    expect(compaction).toMatchObject({
      source: "compaction",
      status: "running",
      prompt: "",
      metadata: { executionKind: "context_compaction" },
    });
    expect(
      (await getSessionQueueSnapshot(client.db, grant.workspaceId!, session.id))?.items,
    ).toEqual([]);
  });

  test("waiting prompts beat maintenance compaction, which beats internal updates", async () => {
    const promptCase = await fixture();
    await requestSessionCompaction(client.db, promptCase.grant.workspaceId!, promptCase.session.id);
    const prompt = await send(promptCase.grant, promptCase.session.id, "answer me first");
    const claimedPrompt = await claimTestSessionWork(
      client.db,
      promptCase.grant.workspaceId!,
      promptCase.session.id,
      `session-${promptCase.session.id}`,
    );
    expect(claimedPrompt?.id).toBe(prompt.turn.id);
    expect(claimedPrompt?.source).toBe("user");

    const updateCase = await fixture();
    await addSessionSystemUpdate(client.db, {
      accountId: updateCase.grant.accountId,
      workspaceId: updateCase.grant.workspaceId!,
      sessionId: updateCase.session.id,
      kind: "agent_message",
      classification: "info",
      sourceId: crypto.randomUUID(),
      dedupeKey: `notice-${crypto.randomUUID()}`,
      summary: "background update",
      payload: {
        type: "agent_message",
        text: "background update",
        operationId: crypto.randomUUID(),
      },
    });
    await requestSessionCompaction(client.db, updateCase.grant.workspaceId!, updateCase.session.id);
    const claimedCompaction = await claimTestSessionWork(
      client.db,
      updateCase.grant.workspaceId!,
      updateCase.session.id,
      `session-${updateCase.session.id}`,
    );
    expect(claimedCompaction?.source).toBe("compaction");
    expect(
      await listOutstandingSessionSystemUpdates(
        client.db,
        updateCase.grant.workspaceId!,
        updateCase.session.id,
      ),
    ).toHaveLength(1);
  });

  test("Pause fences an active compaction attempt without consuming its request", async () => {
    const { grant, session } = await fixture();
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const compaction = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );

    const paused = await controlSession(grant, session.id, "pause");
    expect(paused.interruptionCount).toBe(1);
    expect(paused.wakeCount).toBe(1);
    expect(
      await recordSkippedContextCompaction(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: compaction!.id,
        expectedExecutionGeneration: compaction!.executionGeneration,
        expectedAttemptId: attemptId,
        reason: "no_history",
      }),
    ).toMatchObject({ recorded: false, reason: "session_paused" });
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      true,
    );
  });

  test("Steer waits behind maintenance compaction and runs next", async () => {
    const { grant, session } = await fixture();
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const compaction = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );

    const steered = await send(grant, session.id, "use this instead", "steer");
    expect(steered.interruptionCount).toBe(0);
    expect(steered.receipt.result.deferredUntilCompaction).toBe(true);
    expect(steered.routing).toBe("accepted_for_steering");
    expect(await getSessionQueueSnapshot(client.db, grant.workspaceId!, session.id)).toMatchObject({
      stoppingPreviousAttempt: false,
      items: [],
    });
    expect(steered.turn).toMatchObject({
      id: steered.turn.id,
      metadata: {
        delivery: "steer",
        replacedTurnId: null,
        replacedAttemptId: null,
        interruptionCount: 0,
        deferredUntilCompaction: true,
      },
    });
    expect((await getSessionTurn(client.db, grant.workspaceId!, compaction!.id))?.status).toBe(
      "running",
    );
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      true,
    );
    expect(
      await recordSkippedContextCompaction(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: compaction!.id,
        expectedExecutionGeneration: compaction!.executionGeneration,
        expectedAttemptId: attemptId,
        reason: "no_history",
      }),
    ).toMatchObject({
      recorded: true,
      events: [expect.objectContaining({ type: "session.context.compaction.skipped" })],
    });
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      false,
    );
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: compaction!.id,
      triggerEventId: compaction!.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [
        {
          type: "turn.completed",
          payload: { maintenance: "context_compaction", result: "no_history" },
        },
        { type: "session.status.changed", payload: { status: "idle" } },
      ],
    });
    expect(await getSessionTurn(client.db, grant.workspaceId!, compaction!.id)).toMatchObject({
      status: "completed",
    });
    expect(await getSession(client.db, grant.workspaceId!, session.id)).toMatchObject({
      status: "queued",
      activeTurnId: null,
    });
    const next = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
    );
    expect(next?.id).toBe(steered.turn.id);
    expect(next?.source).toBe("user");
  });

  test("Steer lets an in-turn compaction landmark finish before superseding the turn", async () => {
    const { grant, session } = await fixture();
    const goal = await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      text: "Keep working until the human changes direction",
      createdBy: "api",
    });
    const readGoalWakeRevision = async () => {
      const [row] = await withWorkspaceRls(client.db, grant.workspaceId!, async (db) =>
        db
          .select({ revision: schema.sessionGoals.continuationWakeRevision })
          .from(schema.sessionGoals)
          .where(eq(schema.sessionGoals.id, goal.id))
          .limit(1),
      );
      if (!row) throw new Error("Goal wake revision is missing");
      return row.revision;
    };
    const goalWakeRevision = await readGoalWakeRevision();
    await send(grant, session.id, "work from the existing direction");
    const attemptId = crypto.randomUUID();
    const current = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    expect(current).toMatchObject({ source: "user", status: "running" });
    expect(
      await recordStartedContextCompaction(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: current!.id,
        expectedExecutionGeneration: current!.executionGeneration,
        expectedAttemptId: attemptId,
        trigger: "auto",
      }),
    ).toMatchObject({
      recorded: true,
      events: [expect.objectContaining({ type: "session.context.compaction.started" })],
    });

    const steered = await send(grant, session.id, "change direction after the checkpoint", "steer");
    expect(steered).toMatchObject({
      interruptionCount: 0,
      routing: "accepted_for_steering",
    });
    expect(steered.receipt.result.deferredUntilCompaction).toBe(true);
    expect(steered.turn).toMatchObject({
      metadata: {
        delivery: "steer",
        replacedTurnId: current!.id,
        replacedAttemptId: attemptId,
        interruptionCount: 0,
        deferredUntilCompaction: true,
      },
    });
    expect(await getSessionQueueSnapshot(client.db, grant.workspaceId!, session.id)).toMatchObject({
      stoppingPreviousAttempt: false,
      items: [],
    });
    expect(
      await recordSkippedContextCompaction(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: current!.id,
        expectedExecutionGeneration: current!.executionGeneration,
        expectedAttemptId: attemptId,
        reason: "replacement_not_smaller",
        requirePendingRequest: false,
        clearRequestedCompaction: false,
      }),
    ).toMatchObject({
      recorded: true,
      events: [expect.objectContaining({ type: "session.context.compaction.skipped" })],
    });
    expect(
      await hasPendingSteerAfterContextCompaction(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: current!.id,
        executionGeneration: current!.executionGeneration,
        attemptId,
      }),
    ).toBe(true);

    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: current!.id,
      triggerEventId: current!.triggerEventId,
      attemptId,
      turnStatus: "superseded",
      sessionStatus: "queued",
      activeTurnId: null,
      events: [
        {
          type: "turn.superseded",
          payload: { reason: "steer", deferredUntilCompaction: true },
        },
        { type: "session.status.changed", payload: { status: "queued" } },
      ],
    });
    expect(await getSessionTurn(client.db, grant.workspaceId!, current!.id)).toMatchObject({
      status: "superseded",
    });
    expect((await getSessionGoal(client.db, grant.workspaceId!, session.id))?.id).toBe(goal.id);
    expect(await readGoalWakeRevision()).toBe(goalWakeRevision);
    const next = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
    );
    expect(next?.id).toBe(steered.turn.id);
    expect(next?.source).toBe("user");
  });

  test("activity-owned quiescence proof requires the exact persisted Temporal dispatch", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run the predecessor");
    const attemptId = crypto.randomUUID();
    const workflowId = `session-${session.id}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = `dispatch-${crypto.randomUUID()}`;
    const predecessor = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
      { attemptId, workflowRunId, dispatchId },
    );
    expect(predecessor).not.toBeNull();
    const steered = await send(grant, session.id, "replace it", "steer_now");

    await expect(
      markSessionAttemptQuiesced(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        attemptId,
        temporalWorkflowId: workflowId,
        temporalWorkflowRunId: workflowRunId,
        temporalActivityId: `${dispatchId}-wrong`,
        allowUninterrupted: true,
      }),
    ).rejects.toThrow(/without its session ownership/);
    expect(
      (await getSessionQueueSnapshot(client.db, grant.workspaceId!, session.id))
        ?.stoppingPreviousAttempt,
    ).toBe(true);

    const committed = await commitSessionAttemptQuiescence(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
      allowUninterrupted: true,
    });
    expect(committed.events).toEqual([
      expect.objectContaining({
        type: "session.queue.changed",
        turnId: predecessor!.id,
        turnAttemptId: attemptId,
        payload: expect.objectContaining({ operation: "attempt_quiesced", attemptId }),
      }),
    ]);
    expect(committed.workflowWake).toMatchObject({
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      temporalWorkflowId: workflowId,
      interruptionRequested: true,
    });
    expect(committed.workflowWake!.wakeRevision).toBeGreaterThan(steered.wakeRevision);
    expect(
      await commitSessionAttemptQuiescence(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        attemptId,
        temporalWorkflowId: workflowId,
        temporalWorkflowRunId: workflowRunId,
        temporalActivityId: dispatchId,
        allowUninterrupted: true,
      }),
    ).toEqual(committed);
  });

  test("a closed interrupted attempt converges from its fully settled durable writer set", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run the predecessor");
    const attemptId = crypto.randomUUID();
    const workflowId = `session-${session.id}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = `dispatch-${crypto.randomUUID()}`;
    const predecessor = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
      { attemptId, workflowRunId, dispatchId },
    );
    expect(predecessor).not.toBeNull();
    const steered = await send(grant, session.id, "replace the vanished worker", "steer_now");
    await settleSessionAttemptInterruptions(client.db, grant.workspaceId!, session.id, attemptId);
    expect(
      await markSessionWorkflowWakeDelivered(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        temporalWorkflowId: workflowId,
        wakeRevision: steered.wakeRevision,
      }),
    ).toEqual({ action: "pending_admission", blocker: "pending_quiescence" });

    const recovered = await reconcileSessionAttemptQuiescence(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
      activitySettled: true,
    });
    expect(recovered).toMatchObject({
      action: "quiesced",
      events: [
        {
          type: "session.queue.changed",
          turnId: predecessor!.id,
          turnAttemptId: attemptId,
          payload: expect.objectContaining({ operation: "attempt_quiesced", attemptId }),
        },
      ],
    });
    expect(
      await reconcileSessionAttemptQuiescence(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        attemptId,
        temporalWorkflowId: workflowId,
        temporalWorkflowRunId: workflowRunId,
        temporalActivityId: dispatchId,
        activitySettled: true,
      }),
    ).toEqual({ action: "quiesced", events: [] });
  });

  test("a paused session still reconciles its settled attempt quiescence", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run until paused");
    const attemptId = crypto.randomUUID();
    const workflowId = `session-${session.id}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = `dispatch-${crypto.randomUUID()}`;
    const predecessor = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
      { attemptId, workflowRunId, dispatchId },
    );
    expect(predecessor).not.toBeNull();

    await controlSession(grant, session.id, "pause");
    expect(
      await settleSessionAttemptInterruptions(client.db, grant.workspaceId!, session.id, attemptId),
    ).toMatchObject({ action: "paused", attemptId });
    expect(
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        evaluateSessionControl(db, grant.workspaceId!, session.id),
      ),
    ).toMatchObject({
      state: "paused",
      settlement: {
        state: "stopping",
        attemptCount: 1,
        interruptionPendingCount: 0,
        quiescencePendingCount: 1,
      },
    });

    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "cancellation-wait",
      attemptId,
    });
    const beforeNudge = await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      const [wake] = await db
        .select()
        .from(schema.sessionWorkflowWakeOutbox)
        .where(eq(schema.sessionWorkflowWakeOutbox.sessionId, session.id));
      return {
        wake: wake!,
        control: await evaluateSessionControl(db, grant.workspaceId!, session.id),
      };
    });
    const nudgeKey = crypto.randomUUID();
    const nudge = await controlSession(grant, session.id, "pause", nudgeKey);
    expect(nudge.outcome).toBe("unchanged");
    expect(nudge.interruptionCount).toBe(0);
    expect(nudge.wakeCount).toBe(1);
    expect(nudge.control.controlVersion).toBe(beforeNudge.control.controlVersion);
    expect(nudge.control.state).toBe("paused");
    const afterNudge = await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      const [wake] = await db
        .select()
        .from(schema.sessionWorkflowWakeOutbox)
        .where(eq(schema.sessionWorkflowWakeOutbox.sessionId, session.id));
      return wake!;
    });
    expect(afterNudge.wakeRevision).toBeGreaterThan(beforeNudge.wake.wakeRevision);
    const replay = await controlSession(grant, session.id, "pause", nudgeKey);
    expect(replay.outcome).toBe("replayed");
    const replayWake = await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      const [wake] = await db
        .select()
        .from(schema.sessionWorkflowWakeOutbox)
        .where(eq(schema.sessionWorkflowWakeOutbox.sessionId, session.id));
      return wake!;
    });
    expect(replayWake.wakeRevision).toBe(afterNudge.wakeRevision);

    expect(
      await claimTestSessionWork(client.db, grant.workspaceId!, session.id, workflowId),
    ).toBeNull();
    expect(
      await reconcileSessionAttemptQuiescence(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        attemptId,
        temporalWorkflowId: workflowId,
        temporalWorkflowRunId: workflowRunId,
        temporalActivityId: dispatchId,
        activitySettled: true,
      }),
    ).toMatchObject({ action: "quiesced" });
    expect(
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        evaluateSessionControl(db, grant.workspaceId!, session.id),
      ),
    ).toMatchObject({
      state: "paused",
      settlement: null,
    });
    expect(await getSession(client.db, grant.workspaceId!, session.id)).toMatchObject({
      status: "idle",
      activeTurnId: predecessor!.id,
    });
    expect(await getSessionTurn(client.db, grant.workspaceId!, predecessor!.id)).toMatchObject({
      status: "recovering",
      activeAttemptId: null,
    });
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "idle",
    });
    expect(
      await claimTestSessionWork(client.db, grant.workspaceId!, session.id, workflowId),
    ).toBeNull();

    await controlSession(grant, session.id, "resume");
    const resumed = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
    );
    expect(resumed).toMatchObject({
      id: predecessor!.id,
      status: "running",
      executionGeneration: predecessor!.executionGeneration + 1,
    });
  });

  test("paused provider recovery projects its quiesced receipt without an interruption row", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "provider recovery before pause");
    const attemptId = crypto.randomUUID();
    const workflowId = `session-${session.id}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = `dispatch-${crypto.randomUUID()}`;
    const predecessor = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
      { attemptId, workflowRunId, dispatchId },
    );
    expect(predecessor).not.toBeNull();
    expect(
      await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: predecessor!.id,
        triggerEventId: predecessor!.triggerEventId,
        attemptId,
        reason: "provider_unavailable",
        detail: { code: "provider_unavailable", retryable: true, continueDelayMs: 2_000 },
      }),
    ).toMatchObject({ action: "recovering" });
    await markSessionAttemptQuiesced(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
    });
    await controlSession(grant, session.id, "pause");
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      const interruptions = await db
        .select()
        .from(schema.sessionAttemptInterruptions)
        .where(eq(schema.sessionAttemptInterruptions.attemptId, attemptId));
      expect(interruptions).toHaveLength(0);
      await db
        .update(schema.sessions)
        .set({ status: "recovering" })
        .where(eq(schema.sessions.id, session.id));
    });
    const beforeControl = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      evaluateSessionControl(db, grant.workspaceId!, session.id),
    );
    expect(beforeControl.state).toBe("paused");
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "cancellation-wait",
      attemptId,
    });
    const input = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
      activitySettled: true,
    };
    const result = await reconcileSessionAttemptQuiescence(client.db, input);
    expect(result.action).toBe("quiesced");
    expect(result.events.filter((e) => e.type === "session.status.changed")).toHaveLength(1);
    expect(await getSession(client.db, grant.workspaceId!, session.id)).toMatchObject({
      status: "idle",
      activeTurnId: predecessor!.id,
    });
    expect(await getSessionTurn(client.db, grant.workspaceId!, predecessor!.id)).toMatchObject({
      status: "recovering",
      activeAttemptId: null,
    });
    const afterControl = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      evaluateSessionControl(db, grant.workspaceId!, session.id),
    );
    expect(afterControl.controlEtag).toBe(beforeControl.controlEtag);
    expect(afterControl.state).toBe("paused");
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "idle",
    });
    expect(await reconcileSessionAttemptQuiescence(client.db, input)).toEqual({
      action: "quiesced",
      events: [],
    });
    expect(
      await claimTestSessionWork(client.db, grant.workspaceId!, session.id, workflowId),
    ).toBeNull();
  });

  test("an already-quiesced paused recovery repairs its stale public projection", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run until the parked projection is repaired");
    const attemptId = crypto.randomUUID();
    const workflowId = `session-${session.id}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = `dispatch-${crypto.randomUUID()}`;
    const predecessor = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
      { attemptId, workflowRunId, dispatchId },
    );
    expect(predecessor).not.toBeNull();

    await controlSession(grant, session.id, "pause");
    await settleSessionAttemptInterruptions(client.db, grant.workspaceId!, session.id, attemptId);
    await markSessionAttemptQuiesced(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
    });
    expect(await getSession(client.db, grant.workspaceId!, session.id)).toMatchObject({
      status: "idle",
      activeTurnId: predecessor!.id,
    });

    // Recreate the exact pre-fix production shape: the receipt and status event
    // are durable, but the session row still projects recovering.
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db
        .update(schema.sessions)
        .set({ status: "recovering" })
        .where(eq(schema.sessions.id, session.id));
    });
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "cancellation-wait",
      attemptId,
    });
    expect(
      await reconcileSessionAttemptQuiescence(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        attemptId,
        temporalWorkflowId: workflowId,
        temporalWorkflowRunId: workflowRunId,
        temporalActivityId: dispatchId,
        activitySettled: true,
      }),
    ).toMatchObject({ action: "quiesced" });
    expect(await getSession(client.db, grant.workspaceId!, session.id)).toMatchObject({
      status: "idle",
      activeTurnId: predecessor!.id,
    });
    expect(await getSessionTurn(client.db, grant.workspaceId!, predecessor!.id)).toMatchObject({
      status: "recovering",
      activeAttemptId: null,
    });
    expect(
      (await listSessionEvents(client.db, grant.workspaceId!, session.id)).filter(
        (event) => event.clientEventId === `opengeni:paused-recovery-settled:${attemptId}`,
      ),
    ).toHaveLength(1);
  });

  test("quiescence before interruption settlement parks the same paused recovery", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run until the quiescence-first race settles");
    const attemptId = crypto.randomUUID();
    const workflowId = `session-${session.id}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = `dispatch-${crypto.randomUUID()}`;
    const predecessor = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
      { attemptId, workflowRunId, dispatchId },
    );
    expect(predecessor).not.toBeNull();

    await controlSession(grant, session.id, "pause");
    const quiescenceEvents = await markSessionAttemptQuiesced(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
    });
    expect(quiescenceEvents).toEqual([
      expect.objectContaining({
        type: "session.queue.changed",
        clientEventId: `opengeni:attempt-quiesced:${attemptId}`,
      }),
    ]);

    const settlement = await settleSessionAttemptInterruptions(
      client.db,
      grant.workspaceId!,
      session.id,
      attemptId,
    );
    expect(settlement).toMatchObject({ action: "paused", attemptId });
    expect(settlement.events).toContainEqual(
      expect.objectContaining({
        type: "session.status.changed",
        clientEventId: `opengeni:paused-recovery-settled:${attemptId}`,
        payload: expect.objectContaining({ status: "idle", reason: "paused_recovery_settled" }),
      }),
    );
    expect(await getSession(client.db, grant.workspaceId!, session.id)).toMatchObject({
      status: "idle",
      activeTurnId: predecessor!.id,
      effectiveControl: { state: "paused" },
    });
    expect(await getSessionTurn(client.db, grant.workspaceId!, predecessor!.id)).toMatchObject({
      status: "recovering",
      activeAttemptId: null,
    });
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "idle",
    });
    expect(
      (await listSessionEvents(client.db, grant.workspaceId!, session.id)).filter(
        (event) => event.clientEventId === `opengeni:paused-recovery-settled:${attemptId}`,
      ),
    ).toHaveLength(1);
  });

  test("quiescence reconciliation finds an older rejected-stale predecessor", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run the predecessor");
    const attemptId = crypto.randomUUID();
    const workflowId = `session-${session.id}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = `dispatch-${crypto.randomUUID()}`;
    const predecessor = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
      { attemptId, workflowRunId, dispatchId },
    );
    expect(predecessor).not.toBeNull();
    const replacement = await send(grant, session.id, "replace it", "steer_now");
    await settleSessionAttemptInterruptions(client.db, grant.workspaceId!, session.id, attemptId);
    // Temporarily open admission without manufacturing the receipt event that
    // the historical race never wrote. This lets a newer attempt exist before
    // the missing predecessor receipt is reconstructed below.
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db
        .update(schema.sessionTurnAttempts)
        .set({ quiescedAt: new Date() })
        .where(eq(schema.sessionTurnAttempts.id, attemptId));
    });

    const replacementAttemptId = crypto.randomUUID();
    const claimedReplacement = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
      { attemptId: replacementAttemptId },
    );
    expect(claimedReplacement?.id).toBe(replacement.turn.id);
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: claimedReplacement!.id,
      triggerEventId: claimedReplacement!.triggerEventId,
      attemptId: replacementAttemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });

    // Recreate the durable shape left by the historical recovery race after a
    // newer attempt exists. Reconciliation must not inspect only that newest
    // generation and overlook this exact predecessor.
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db
        .update(schema.sessionTurnAttempts)
        .set({ quiescedAt: null })
        .where(eq(schema.sessionTurnAttempts.id, attemptId));
      await db
        .update(schema.sessionAttemptInterruptions)
        .set({ state: "rejected_stale" })
        .where(eq(schema.sessionAttemptInterruptions.attemptId, attemptId));
      await db
        .update(schema.sessionTurns)
        .set({ status: "queued", activeAttemptId: null, finishedAt: null })
        .where(eq(schema.sessionTurns.id, replacement.turn.id));
      await db
        .update(schema.sessions)
        .set({ status: "queued", activeTurnId: null })
        .where(eq(schema.sessions.id, session.id));
    });
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "cancellation-wait",
      attemptId,
    });
    expect(
      (await getSessionQueueSnapshot(client.db, grant.workspaceId!, session.id))
        ?.stoppingPreviousAttempt,
    ).toBe(true);
    expect(
      await reconcileSessionAttemptQuiescence(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        attemptId,
        temporalWorkflowId: workflowId,
        temporalWorkflowRunId: workflowRunId,
        temporalActivityId: dispatchId,
        activitySettled: true,
      }),
    ).toMatchObject({ action: "quiesced" });
  });

  test("graceful worker shutdown waits for quiescence before recovering the same compaction", async () => {
    const { grant, session } = await fixture();
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const workflowId = `session-${session.id}`;
    const workflowRunId = crypto.randomUUID();
    const dispatchId = `dispatch-${crypto.randomUUID()}`;
    const first = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
      { attemptId, workflowRunId, dispatchId },
    );
    expect(
      await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: first!.id,
        triggerEventId: first!.triggerEventId,
        attemptId,
        reason: "worker_shutdown",
      }),
    ).toMatchObject({ action: "recovering" });

    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "cancellation-wait",
      attemptId,
    });
    const quiescence = await reconcileSessionAttemptQuiescence(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      attemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: workflowRunId,
      temporalActivityId: dispatchId,
      activitySettled: true,
    });
    expect(quiescence).toMatchObject({
      action: "quiesced",
      events: [
        expect.objectContaining({
          type: "session.queue.changed",
          turnAttemptId: attemptId,
          payload: expect.objectContaining({ operation: "attempt_quiesced", attemptId }),
        }),
      ],
    });

    const recovered = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
    );
    expect(recovered).toMatchObject({
      id: first!.id,
      source: "compaction",
      status: "running",
      executionGeneration: first!.executionGeneration + 1,
    });
    expect(
      (await getSessionQueueSnapshot(client.db, grant.workspaceId!, session.id))?.items,
    ).toEqual([]);
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      true,
    );
  });

  test("a superseded historical recovery receipt stays off the next prompt's critical path", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run the recoverable turn");
    const workflowId = `session-${session.id}`;
    const predecessorAttemptId = crypto.randomUUID();
    const predecessorRunId = crypto.randomUUID();
    const predecessorActivityId = `dispatch-${crypto.randomUUID()}`;
    const turn = await claimTestSessionWork(client.db, grant.workspaceId!, session.id, workflowId, {
      attemptId: predecessorAttemptId,
      workflowRunId: predecessorRunId,
      dispatchId: predecessorActivityId,
    });
    expect(turn).not.toBeNull();
    await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId: predecessorAttemptId,
      reason: "worker_shutdown",
    });
    await reconcileSessionAttemptQuiescence(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      attemptId: predecessorAttemptId,
      temporalWorkflowId: workflowId,
      temporalWorkflowRunId: predecessorRunId,
      temporalActivityId: predecessorActivityId,
      activitySettled: true,
    });

    const successorAttemptId = crypto.randomUUID();
    const successor = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      workflowId,
      { attemptId: successorAttemptId },
    );
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: successor!.id,
      triggerEventId: successor!.triggerEventId,
      attemptId: successorAttemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });

    // Recreate one of the 1,662 pre-fix historical rows found in production.
    // The later admitted attempt proves this row is historical, not the current
    // replacement boundary. Operator cleanup may still attach the old receipt,
    // but an unrelated user prompt must not replay an unbounded backlog first.
    await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db
        .update(schema.sessionTurnAttempts)
        .set({ quiescedAt: null })
        .where(eq(schema.sessionTurnAttempts.id, predecessorAttemptId));
    });
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "idle",
    });
  });

  test("a prompt queued during compaction makes settlement publish queued, not idle", async () => {
    const { grant, session } = await fixture();
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    const attemptId = crypto.randomUUID();
    const compaction = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    await send(grant, session.id, "wait for compaction");

    const settled = await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: compaction!.id,
      triggerEventId: compaction!.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [
        {
          type: "turn.completed",
          payload: { maintenance: "context_compaction" },
        },
        { type: "session.status.changed", payload: { status: "idle" } },
      ],
    });
    expect(settled).toMatchObject({ action: "settled" });
    if (settled.action === "settled") {
      expect(settled.events.at(-1)).toMatchObject({
        type: "session.status.changed",
        payload: { status: "queued" },
      });
    }
  });

  test("Pause and Resume preserve lifecycle while Cancel is terminal", async () => {
    const { grant, session } = await fixture();
    const before = (await getSession(client.db, grant.workspaceId!, session.id))?.status;
    const paused = await controlSession(grant, session.id, "pause");
    expect(paused.control.state).toBe("paused");
    // Pause is control state only: the lifecycle status (an idle shell since #4330) is unchanged.
    expect((await getSession(client.db, grant.workspaceId!, session.id))?.status).toBe(before!);
    const resumed = await controlSession(grant, session.id, "resume");
    expect(resumed.control.state).toBe("active");
  });

  test("a human Send through Pause remains queued without a Resume invalidation", async () => {
    const { grant, session } = await fixture();
    const paused = await controlWorkspace(grant, "pause", "maintenance");
    const accepted = await send(grant, session.id, "continue through the pause");
    expect(accepted).toMatchObject({
      routing: "queued_for_execution",
      workspaceControlEventId: null,
    });
    const events = await listWorkspaceControlEvents(client.db, grant.workspaceId!, 0, 10);
    expect(events).toEqual([
      expect.objectContaining({
        revision: paused.revision,
        scope: "workspace",
        rootSessionId: null,
        action: "pause",
        automatic: false,
      }),
    ]);
  });

  test("idle settlement cannot cross a session or workspace Pause gate", async () => {
    const sessionPause = await fixture();
    await controlSession(sessionPause.grant, sessionPause.session.id, "pause");
    expect(
      await settleSessionIdleWithParentOutbox(
        client.db,
        sessionPause.grant.workspaceId!,
        sessionPause.session.id,
      ),
    ).toEqual({ action: "stale", episodeKey: null, events: [] });

    const workspacePause = await fixture();
    await controlWorkspace(workspacePause.grant, "pause", "test workspace Pause gate");
    expect(
      await settleSessionIdleWithParentOutbox(
        client.db,
        workspacePause.grant.workspaceId!,
        workspacePause.session.id,
      ),
    ).toEqual({ action: "stale", episodeKey: null, events: [] });
  });

  test("a follow-up committed between turn settlement and idle close fences the parent result", async () => {
    const { grant, session: parent } = await fixture();
    const child = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "idle close race",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      parentSessionId: parent.id,
    });
    await send(grant, child.id, "first episode");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      child.id,
      `session-${child.id}`,
      { attemptId },
    );
    if (!turn) throw new Error("child turn was not claimed");
    expect(
      await applySessionTurnSettlement(client.db, grant.workspaceId!, {
        sessionId: child.id,
        turnId: turn.id,
        triggerEventId: turn.triggerEventId,
        attemptId,
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        events: [],
      }),
    ).toMatchObject({ action: "settled" });

    // This producer wins the DB fence after the workflow's last idle peek.
    // No Temporal grace period or signal is needed to reject stale settlement.
    await send(grant, child.id, "follow-up before close");
    expect(
      await settleSessionIdleWithParentOutbox(client.db, grant.workspaceId!, child.id),
    ).toEqual({ action: "stale", episodeKey: null, events: [] });
    const notices = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({ id: schema.sessionSystemUpdateOutbox.id })
        .from(schema.sessionSystemUpdateOutbox)
        .where(eq(schema.sessionSystemUpdateOutbox.sourceSessionId, child.id)),
    );
    expect(notices).toEqual([]);
    const next = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      child.id,
      `session-${child.id}`,
      { attemptId: crypto.randomUUID() },
    );
    expect(next?.id).toBeTruthy();
    expect(next?.id).not.toBe(turn.id);
  });

  describe("pending machine input at the final idle settlement fence", () => {
    async function idleChild(compactionFailed = false, heldDirection = false) {
      const { grant, session: parent } = await fixture();
      const child = await createSession(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        initialMessage: "machine input close race",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium" as const,
        latencyMode: "standard" as const,
        sandboxBackend: "none",
        parentSessionId: parent.id,
      });
      await send(grant, child.id, "first episode");
      const attemptId = crypto.randomUUID();
      const turn = await claimTestSessionWork(
        client.db,
        grant.workspaceId!,
        child.id,
        `session-${child.id}`,
        { attemptId },
      );
      if (!turn) throw new Error("child turn was not claimed");
      // Input accepted while the failing attempt runs is pending at the
      // failure, so it saw no newer history and stays held.
      const held = heldDirection
        ? await addSessionSystemUpdate(client.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sessionId: child.id,
            classification: "info",
            sourceId: crypto.randomUUID(),
            dedupeKey: `idle-fence-held-${crypto.randomUUID()}`,
            summary: "direction pending at the compaction failure",
            kind: "agent_message",
            payload: { type: "agent_message", text: "continue", operationId: crypto.randomUUID() },
          })
        : null;
      if (held && !held.added) throw new Error("held machine input was not inserted");
      expect(
        await applySessionTurnSettlement(client.db, grant.workspaceId!, {
          sessionId: child.id,
          turnId: turn.id,
          triggerEventId: turn.triggerEventId,
          attemptId,
          turnStatus: compactionFailed ? "failed" : "completed",
          sessionStatus: "idle",
          activeTurnId: null,
          events: compactionFailed
            ? [{ type: "turn.failed", payload: { code: "context_compaction_failed" } }]
            : [],
        }),
      ).toMatchObject({ action: "settled" });
      // Freeze the workflow's last idle observation before the competing
      // producer commits. No timing sleeps or Temporal signal are involved.
      expect(await peekSessionWork(client.db, grant.workspaceId!, child.id)).toEqual({
        kind: "idle",
      });
      const idleNotices = () =>
        withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
          db
            .select({ id: schema.sessionSystemUpdateOutbox.id })
            .from(schema.sessionSystemUpdateOutbox)
            .where(
              and(
                eq(schema.sessionSystemUpdateOutbox.sourceSessionId, child.id),
                eq(schema.sessionSystemUpdateOutbox.kind, "child_terminal_result"),
                sql`${schema.sessionSystemUpdateOutbox.payload} ->> 'status' = 'idle'`,
              ),
            ),
        );
      return { grant, child, idleNotices, heldUpdateId: held?.update.id ?? null };
    }

    test("input already pending at a compaction failure does not hold idle settlement", async () => {
      const { grant, child, idleNotices, heldUpdateId } = await idleChild(true, true);
      // Ordinary input held behind compaction failure is not an autonomous
      // retry; idle settlement must not acquire a new hold for it.
      expect(
        await claimTestSessionWork(client.db, grant.workspaceId!, child.id, `session-${child.id}`, {
          attemptId: crypto.randomUUID(),
        }),
      ).toBeNull();
      expect(
        await settleSessionIdleWithParentOutbox(client.db, grant.workspaceId!, child.id),
      ).toMatchObject({ action: "settled", notifyParent: true });
      expect(await idleNotices()).toHaveLength(1);
      expect(
        (await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, child.id)).map(
          (update) => update.id,
        ),
      ).toContain(heldUpdateId!);
    });

    for (const kind of ["agent_message", "agent_steer_instruction"] as const) {
      for (const compactionFailed of [false, true]) {
        test(`${kind} after final peek ${compactionFailed ? "with" : "without"} compaction failure respects claimability`, async () => {
          const { grant, child, idleNotices } = await idleChild(compactionFailed);
          const operationId = crypto.randomUUID();
          const added = await addSessionSystemUpdate(client.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sessionId: child.id,
            classification: "info",
            sourceId: crypto.randomUUID(),
            dedupeKey: `idle-fence-${operationId}`,
            summary: "accepted direction after final peek",
            ...(kind === "agent_message"
              ? { kind, payload: { type: kind, text: "continue", operationId } }
              : { kind, payload: { type: kind, instruction: "continue", operationId } }),
          });
          if (!added.added) throw new Error("machine input was not inserted");
          const claim = (attemptId = crypto.randomUUID()) =>
            claimTestSessionWork(client.db, grant.workspaceId!, child.id, `session-${child.id}`, {
              attemptId,
            });

          // Input committed after the final peek is newer than any compaction
          // failure, so it reopens the episode exactly like without one.
          expect(
            await settleSessionIdleWithParentOutbox(client.db, grant.workspaceId!, child.id),
          ).toEqual({ action: "stale", episodeKey: null, events: [] });
          expect(await idleNotices()).toEqual([]);
          expect(await getSession(client.db, grant.workspaceId!, child.id)).toMatchObject({
            status: "queued",
          });
          const attemptId = crypto.randomUUID();
          const next = await claim(attemptId);
          if (!next) throw new Error("accepted machine input was not claimed");
          expect(
            (
              await listSessionSystemUpdatesForTurn(
                client.db,
                grant.workspaceId!,
                child.id,
                next.id,
              )
            ).map((update) => update.id),
          ).toEqual([added.update.id]);
          expect(await claim()).toBeNull();
          expect(
            await applySessionTurnSettlement(client.db, grant.workspaceId!, {
              sessionId: child.id,
              turnId: next.id,
              triggerEventId: next.triggerEventId,
              attemptId,
              turnStatus: "completed",
              sessionStatus: "idle",
              activeTurnId: null,
              events: [],
            }),
          ).toMatchObject({ action: "settled" });
          expect(await claim()).toBeNull();
          for (let replay = 0; replay < 2; replay += 1) {
            expect(
              await settleSessionIdleWithParentOutbox(client.db, grant.workspaceId!, child.id),
            ).toMatchObject({ action: "settled", notifyParent: true });
          }
          expect(await idleNotices()).toHaveLength(1);
        });
      }
    }

    // A child_terminal_result now wakes a goalless idle parent (#3439), so it
    // carries a wake obligation and is not in this list.
    for (const kind of ["child_progress", "background_command_result"] as const) {
      test(`${kind} without a wake obligation does not block completed idle`, async () => {
        const { grant, child, idleNotices } = await idleChild();
        const operationId = crypto.randomUUID();
        const added = await addSessionSystemUpdate(client.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: child.id,
          classification: "info",
          sourceId: crypto.randomUUID(),
          dedupeKey: `idle-fence-${operationId}`,
          summary: "retained notice after final peek",
          ...(kind === "child_progress"
            ? {
                kind,
                payload: {
                  type: kind,
                  childSessionId: crypto.randomUUID(),
                  goalId: crypto.randomUUID(),
                  objectiveRevision: 1,
                  operationId,
                  progressNote: "still working",
                },
              }
            : {
                kind,
                payload: {
                  type: kind,
                  commandId: operationId,
                  state: "exited" as const,
                  exitCode: 0,
                  reason: "completed",
                  outputLocator: {
                    eventType: "sandbox.command.output.delta" as const,
                    commandId: operationId,
                  },
                },
              }),
        });
        if (!added.added) throw new Error("retained notice was not inserted");
        expect(added.shouldWake).toBe(false);
        for (let replay = 0; replay < 2; replay += 1) {
          expect(
            await settleSessionIdleWithParentOutbox(client.db, grant.workspaceId!, child.id),
          ).toMatchObject({ action: "settled", notifyParent: true });
        }
        expect(await idleNotices()).toHaveLength(1);
        expect(
          (await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, child.id)).map(
            (update) => update.id,
          ),
        ).toContain(added.update.id);
      });
    }
  });

  test("every child terminal path durably produces one parent update", async () => {
    const { grant, session: parent } = await fixture();
    const createChild = async (label: string) => {
      const child = await createSession(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        initialMessage: label,
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium" as const,
        latencyMode: "standard" as const,
        sandboxBackend: "none",
        parentSessionId: parent.id,
      });
      await send(grant, child.id, label);
      return child;
    };
    const claimChild = async (child: Awaited<ReturnType<typeof createChild>>) => {
      const attemptId = crypto.randomUUID();
      const turn = await claimTestSessionWork(
        client.db,
        grant.workspaceId!,
        child.id,
        `session-${child.id}`,
        { attemptId },
      );
      if (!turn) throw new Error(`child turn was not claimed: ${child.id}`);
      return { attemptId, turn };
    };
    const createIdleReadyChild = async (label: string) => {
      const child = await createChild(label);
      const { attemptId, turn } = await claimChild(child);
      expect(
        await applySessionTurnSettlement(client.db, grant.workspaceId!, {
          sessionId: child.id,
          turnId: turn.id,
          triggerEventId: turn.triggerEventId,
          attemptId,
          turnStatus: "completed",
          sessionStatus: "idle",
          activeTurnId: null,
          events: [],
        }),
      ).toMatchObject({ action: "settled" });
      return child;
    };
    const childOutboxes = async (childSessionId: string) =>
      await withWorkspaceRls(client.db, grant.workspaceId!, async (db) =>
        db
          .select({
            id: schema.sessionSystemUpdateOutbox.id,
            dedupeKey: schema.sessionSystemUpdateOutbox.dedupeKey,
            payload: schema.sessionSystemUpdateOutbox.payload,
            lineage: schema.sessionSystemUpdateOutbox.lineage,
          })
          .from(schema.sessionSystemUpdateOutbox)
          .where(eq(schema.sessionSystemUpdateOutbox.sourceSessionId, childSessionId)),
      );

    const idleChild = await createIdleReadyChild("idle child");
    expect(
      await settleSessionIdleWithParentOutbox(client.db, grant.workspaceId!, idleChild.id),
    ).toMatchObject({ action: "settled" });
    expect(await getSession(client.db, grant.workspaceId!, idleChild.id)).toMatchObject({
      status: "idle",
    });
    expect(await childOutboxes(idleChild.id)).toHaveLength(1);

    const failedChild = await createChild("failed child");
    const { attemptId: failedAttemptId, turn: failedTurn } = await claimChild(failedChild);
    expect(
      await applySessionTurnSettlement(client.db, grant.workspaceId!, {
        sessionId: failedChild.id,
        turnId: failedTurn.id,
        triggerEventId: failedTurn.triggerEventId,
        attemptId: failedAttemptId,
        turnStatus: "failed",
        sessionStatus: "failed",
        activeTurnId: null,
        events: [{ type: "turn.failed", payload: { error: "expected test failure" } }],
      }),
    ).toMatchObject({ action: "settled" });
    expect(await getSession(client.db, grant.workspaceId!, failedChild.id)).toMatchObject({
      status: "failed",
    });
    expect(await childOutboxes(failedChild.id)).toEqual([
      expect.objectContaining({
        dedupeKey: `child-completion:${failedChild.id}:turn:${failedTurn.id}`,
        payload: expect.objectContaining({
          type: "child_terminal_result",
          childSessionId: failedChild.id,
          status: "failed",
          turnId: failedTurn.id,
        }),
        lineage: expect.objectContaining({
          childSessionId: failedChild.id,
          parentSessionId: parent.id,
          turnId: failedTurn.id,
        }),
      }),
    ]);

    const exhaustedChild = await createChild("worker-death child");
    const { attemptId: exhaustedAttemptId, turn: exhaustedTurn } = await claimChild(exhaustedChild);
    const exhausted = await recoverSessionDispatch(client.db, grant.workspaceId!, {
      sessionId: exhaustedChild.id,
      attemptId: exhaustedAttemptId,
      timeoutType: "HEARTBEAT",
      maxRedispatches: 0,
    });
    expect(exhausted).toMatchObject({ action: "exceeded", turnId: exhaustedTurn.id });
    expect(await getSession(client.db, grant.workspaceId!, exhaustedChild.id)).toMatchObject({
      status: "failed",
    });
    expect(await childOutboxes(exhaustedChild.id)).toEqual([
      expect.objectContaining({
        dedupeKey: `child-completion:${exhaustedChild.id}:turn:${exhaustedTurn.id}`,
        payload: expect.objectContaining({ turnId: exhaustedTurn.id }),
        lineage: expect.objectContaining({ turnId: exhaustedTurn.id }),
      }),
    ]);

    const parentPrompt = await send(grant, parent.id, "spawn a child that will be cancelled");
    const parentAttemptId = crypto.randomUUID();
    const parentTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      parent.id,
      `session-${parent.id}`,
      { attemptId: parentAttemptId },
    );
    expect(parentTurn?.id).toBe(parentPrompt.turn.id);
    const cancelledChild = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "cancelled child",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      parentSessionId: parent.id,
      createdByActor: {
        type: "agent_attempt",
        attemptId: parentAttemptId,
        sessionId: parent.id,
        turnId: parentTurn!.id,
        executionGeneration: parentTurn!.executionGeneration,
      },
    });
    await send(grant, cancelledChild.id, "cancelled child");
    expect(await controlSession(grant, cancelledChild.id, "cancel")).toMatchObject({
      cancelledSessionCount: 1,
      cancelledTurnCount: 1,
    });
    const cancellationDedupeKey = `child-completion:${cancelledChild.id}:cancelled`;
    expect(
      await getSessionSystemUpdateOutboxByDedupeKey(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        dedupeKey: cancellationDedupeKey,
      }),
    ).toMatchObject({
      dedupeKey: cancellationDedupeKey,
      classification: "info",
      payload: {
        type: "child_terminal_result",
        childSessionId: cancelledChild.id,
        status: "cancelled",
      },
      lineage: {
        childSessionId: cancelledChild.id,
        parentSessionId: parent.id,
        parentTurnId: parentTurn!.id,
      },
      personalConnectionDelegations: [],
    });
    await controlSession(grant, cancelledChild.id, "cancel");
    expect(await childOutboxes(cancelledChild.id)).toHaveLength(1);
  });

  test("Pause blocks a racing terminal settlement and Resume admits a new attempt of the same turn", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "keep this inference resumable");
    const firstAttemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: firstAttemptId },
    );
    const paused = await controlSession(grant, session.id, "pause");
    expect(paused.interruptionCount).toBe(1);
    expect(
      await applySessionTurnSettlement(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: turn!.id,
        triggerEventId: turn!.triggerEventId,
        attemptId: firstAttemptId,
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        events: [{ type: "turn.completed", payload: { late: true } }],
      }),
    ).toMatchObject({ action: "stale", events: [] });

    const control = await settleSessionAttemptInterruptions(
      client.db,
      grant.workspaceId!,
      session.id,
      firstAttemptId,
    );
    expect(control).toMatchObject({ action: "paused", turnId: turn!.id });
    await markSessionAttemptQuiesced(client.db, {
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      attemptId: firstAttemptId,
      temporalWorkflowId: `session-${session.id}`,
    });
    const resumed = await controlSession(grant, session.id, "resume");
    expect(resumed.wakeCount).toBeGreaterThanOrEqual(1);
    const resumedTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
    );
    expect(resumedTurn).toMatchObject({
      id: turn!.id,
      status: "running",
      executionGeneration: turn!.executionGeneration + 1,
    });
  });

  test("Send stays queued without erasing or bypassing an unsettled Pause interruption", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "running prompt");
    const attemptId = crypto.randomUUID();
    const running = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    expect(running?.status).toBe("running");
    const paused = await controlSession(grant, session.id, "pause");
    expect(paused.interruptionCount).toBe(1);

    await send(grant, session.id, "wait behind pause");

    const [after] = await withWorkspaceRls(
      client.db,
      grant.workspaceId!,
      async (db) =>
        await db
          .select({
            attemptId: schema.sessionAttemptInterruptions.attemptId,
            kind: schema.sessionAttemptInterruptions.kind,
            state: schema.sessionAttemptInterruptions.state,
          })
          .from(schema.sessionAttemptInterruptions)
          .where(
            and(
              eq(schema.sessionAttemptInterruptions.workspaceId, grant.workspaceId!),
              eq(schema.sessionAttemptInterruptions.sessionId, session.id),
              eq(schema.sessionAttemptInterruptions.attemptId, attemptId),
            ),
          ),
    );
    expect(after).toMatchObject({
      attemptId,
      kind: "session_pause",
      state: "pending",
    });
    expect(
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        evaluateSessionControl(db, grant.workspaceId!, session.id),
      ),
    ).toMatchObject({
      state: "paused",
      settlement: {
        state: "stopping",
        attemptCount: 1,
        interruptionPendingCount: 1,
        quiescencePendingCount: 0,
      },
    });
  });

  test("a replaced attempt keeps late evidence but cannot publish it as current truth", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "do work");
    const firstAttemptId = crypto.randomUUID();
    const first = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: firstAttemptId },
    );
    expect(
      await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: first!.id,
        triggerEventId: first!.triggerEventId,
        attemptId: firstAttemptId,
        reason: "worker_shutdown",
      }),
    ).toMatchObject({ action: "recovering" });
    const secondAttemptId = crypto.randomUUID();
    await claimTestSessionWork(client.db, grant.workspaceId!, session.id, `session-${session.id}`, {
      attemptId: secondAttemptId,
    });

    const rejected = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      first!.id,
      first!.executionGeneration,
      firstAttemptId,
      [{ type: "agent.message.completed", payload: { text: "zombie result" } }],
    );
    expect(rejected.accepted).toBe(false);
    expect(rejected.events).toHaveLength(1);
    expect(rejected.events[0]).toMatchObject({
      type: "turn.event.rejected_late",
      turnId: first!.id,
      turnGeneration: first!.executionGeneration,
      turnAttemptId: firstAttemptId,
      turnAssociation: "late_rejected",
      payload: {
        rejectedType: "agent.message.completed",
        rejectedPayload: { text: "zombie result" },
        currentAttemptId: secondAttemptId,
      },
    });
  });

  test("startup milestone receipts follow canonical durable events across recovery and replay", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "measure recovery startup");
    const firstAttemptId = crypto.randomUUID();
    const first = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: firstAttemptId },
    );
    if (!first) throw new Error("startup receipt test turn was not claimed");
    const queuedAt = Date.parse(first.createdAt);
    const started = await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: first.id,
      triggerEventId: first.triggerEventId,
      attemptId: firstAttemptId,
      turnStatus: "running",
      sessionStatus: "running",
      activeTurnId: first.id,
      events: [
        {
          type: "turn.started",
          payload: { triggerEventId: first.triggerEventId },
          occurredAt: new Date(queuedAt + 100),
        },
      ],
    });
    expect(started).toMatchObject({
      action: "settled",
      canonicalStartupMilestones: [{ milestone: "queue", outcome: "completed", durationMs: 100 }],
    });
    const firstProviderAttempt = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      first.id,
      first.executionGeneration,
      firstAttemptId,
      [
        {
          type: "agent.model.request",
          payload: { phase: "started" },
          occurredAt: new Date(queuedAt + 200),
        },
        {
          type: "agent.model.request",
          payload: { phase: "failed" },
          occurredAt: new Date(queuedAt + 225),
        },
      ],
    );
    expect(firstProviderAttempt.canonicalStartupMilestones).toEqual([
      expect.objectContaining({
        milestone: "provider_dispatch",
        outcome: "completed",
        durationMs: 200,
      }),
    ]);

    expect(
      await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: first.id,
        triggerEventId: first.triggerEventId,
        attemptId: firstAttemptId,
        reason: "worker_shutdown",
      }),
    ).toMatchObject({ action: "recovering" });
    const secondAttemptId = crypto.randomUUID();
    const second = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: secondAttemptId },
    );
    if (!second) throw new Error("recovered startup receipt test turn was not claimed");

    const recoveredMilestones = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      second.id,
      second.executionGeneration,
      secondAttemptId,
      [
        {
          type: "agent.model.request",
          payload: { phase: "started" },
          occurredAt: new Date(queuedAt + 250),
        },
        {
          type: "agent.model.request",
          payload: { phase: "first_event" },
          occurredAt: new Date(queuedAt + 400),
        },
      ],
    );
    expect(recoveredMilestones.canonicalStartupMilestones).toEqual([
      expect.objectContaining({
        milestone: "first_byte",
        outcome: "completed",
        durationMs: 400,
      }),
    ]);

    const replay = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      second.id,
      second.executionGeneration,
      secondAttemptId,
      [
        { type: "agent.model.request", payload: { phase: "started" } },
        { type: "agent.model.request", payload: { phase: "first_event" } },
      ],
    );
    expect(replay.canonicalStartupMilestones).toEqual([]);

    const late = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      first.id,
      first.executionGeneration,
      firstAttemptId,
      [{ type: "agent.model.request", payload: { phase: "started" } }],
    );
    expect(late).toMatchObject({ accepted: false, canonicalStartupMilestones: [] });
  });

  test("a terminal failed turn after provider dispatch emits bounded no-first-byte evidence", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "measure provider failure");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    if (!turn) throw new Error("provider failure test turn was not claimed");

    const started = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      turn.id,
      turn.executionGeneration,
      attemptId,
      [{ type: "agent.model.request", payload: { phase: "started" } }],
    );
    expect(started.canonicalStartupMilestones).toEqual([
      expect.objectContaining({ milestone: "provider_dispatch", outcome: "completed" }),
    ]);
    const timedOut = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      turn.id,
      turn.executionGeneration,
      attemptId,
      [{ type: "agent.model.request", payload: { phase: "timed_out" } }],
    );
    expect(timedOut.canonicalStartupMilestones).toEqual([]);
    const failed = await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId,
      turnStatus: "failed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [
        { type: "turn.failed", payload: { error: "provider timed out before first byte" } },
        { type: "session.status.changed", payload: { status: "idle" } },
      ],
    });
    expect(failed).toMatchObject({
      action: "settled",
      canonicalStartupMilestones: [
        expect.objectContaining({ milestone: "first_byte", outcome: "failed" }),
      ],
    });
    const repeated = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      turn.id,
      turn.executionGeneration,
      attemptId,
      [{ type: "turn.failed", payload: { error: "late duplicate failure" } }],
    );
    expect(repeated.accepted).toBe(false);
    expect(repeated.canonicalStartupMilestones).toEqual([]);

    const undispatchedFixture = await fixture();
    await send(
      undispatchedFixture.grant,
      undispatchedFixture.session.id,
      "fail before provider dispatch",
    );
    const undispatchedAttemptId = crypto.randomUUID();
    const undispatchedTurn = await claimTestSessionWork(
      client.db,
      undispatchedFixture.grant.workspaceId!,
      undispatchedFixture.session.id,
      `session-${undispatchedFixture.session.id}`,
      { attemptId: undispatchedAttemptId },
    );
    if (!undispatchedTurn) throw new Error("undispatched failure test turn was not claimed");
    const undispatchedFailure = await applySessionTurnSettlement(
      client.db,
      undispatchedFixture.grant.workspaceId!,
      {
        sessionId: undispatchedFixture.session.id,
        turnId: undispatchedTurn.id,
        triggerEventId: undispatchedTurn.triggerEventId,
        attemptId: undispatchedAttemptId,
        turnStatus: "failed",
        sessionStatus: "idle",
        activeTurnId: null,
        events: [
          { type: "turn.failed", payload: { error: "tool preparation failed" } },
          { type: "session.status.changed", payload: { status: "idle" } },
        ],
      },
    );
    expect(undispatchedFailure).toMatchObject({
      action: "settled",
      canonicalStartupMilestones: [],
    });
  });

  test("a later request failure cannot downgrade a logical turn that produced bytes", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "measure a later provider failure");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    if (!turn) throw new Error("later provider failure test turn was not claimed");

    const firstByte = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      turn.id,
      turn.executionGeneration,
      attemptId,
      [
        {
          type: "agent.model.request",
          payload: { phase: "started", requestId: "request-a", transportAttempt: 1 },
        },
        {
          type: "agent.model.request",
          payload: { phase: "first_byte", requestId: "request-a", transportAttempt: 1 },
        },
      ],
    );
    expect(firstByte.canonicalStartupMilestones).toEqual([
      expect.objectContaining({ milestone: "provider_dispatch", outcome: "completed" }),
      expect.objectContaining({ milestone: "first_byte", outcome: "completed" }),
    ]);
    const laterFailure = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      turn.id,
      turn.executionGeneration,
      attemptId,
      [
        {
          type: "agent.model.request",
          payload: { phase: "started", requestId: "request-b", transportAttempt: 1 },
        },
        {
          type: "agent.model.request",
          payload: { phase: "failed", requestId: "request-b", transportAttempt: 1 },
        },
      ],
    );
    expect(laterFailure.canonicalStartupMilestones).toEqual([]);
    const terminal = await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId,
      turnStatus: "failed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [
        { type: "turn.failed", payload: { error: "later tool-loop request failed" } },
        { type: "session.status.changed", payload: { status: "idle" } },
      ],
    });
    expect(terminal).toMatchObject({ action: "settled", canonicalStartupMilestones: [] });
  });

  test("attempt writes run concurrently across sessions while workspace control stays exclusive", async () => {
    const { grant, session: firstSession } = await fixture();
    const secondSession = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "second session",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
    });
    await send(grant, firstSession.id, "first session work");
    await send(grant, secondSession.id, "second session work");
    const firstAttemptId = crypto.randomUUID();
    const secondAttemptId = crypto.randomUUID();
    const firstTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      firstSession.id,
      `session-${firstSession.id}`,
      { attemptId: firstAttemptId },
    );
    const secondTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      secondSession.id,
      `session-${secondSession.id}`,
      { attemptId: secondAttemptId },
    );
    if (!firstTurn || !secondTurn) throw new Error("both test turns must be running");

    let releaseFirstWrite!: () => void;
    const firstWriteReleased = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    let firstWriteAdmitted!: () => void;
    const firstWriteAdmission = new Promise<void>((resolve) => {
      firstWriteAdmitted = resolve;
    });
    const heldFirstWrite = withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
      await db.transaction(async (tx) => {
        await tx
          .select({ id: schema.workspaces.id })
          .from(schema.workspaces)
          .where(eq(schema.workspaces.id, grant.workspaceId!))
          .for("share")
          .limit(1);
        await tx
          .select({ id: schema.sessions.id })
          .from(schema.sessions)
          .where(eq(schema.sessions.id, firstSession.id))
          .for("update")
          .limit(1);
        await tx
          .select({ id: schema.sessionTurns.id })
          .from(schema.sessionTurns)
          .where(eq(schema.sessionTurns.id, firstTurn.id))
          .for("update")
          .limit(1);
        firstWriteAdmitted();
        await firstWriteReleased;
      });
    });
    await firstWriteAdmission;

    const appendTimedOut = Symbol("append timed out behind another session");
    const secondAppend = appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      secondSession.id,
      secondTurn.id,
      secondTurn.executionGeneration,
      secondAttemptId,
      [{ type: "agent.message.delta", payload: { text: "independent" } }],
    );
    const appendResult = await Promise.race([
      secondAppend,
      Bun.sleep(2_000).then(() => appendTimedOut),
    ]);

    let pauseSettled = false;
    const pause = (async () => {
      const result = await controlWorkspace(grant, "pause", "concurrency test");
      pauseSettled = true;
      return result;
    })();
    await Bun.sleep(100);

    try {
      expect(appendResult).not.toBe(appendTimedOut);
      expect(appendResult).toMatchObject({ accepted: true });
      expect(pauseSettled).toBe(false);
    } finally {
      releaseFirstWrite();
      await heldFirstWrite;
    }
    expect(await pause).toMatchObject({
      workspaceState: "paused",
      revision: 1,
    });
  });

  test("a replaced attempt cannot compact history or overwrite its token signal", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "build it");
    const firstAttemptId = crypto.randomUUID();
    const first = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: firstAttemptId },
    );
    await expect(
      appendSessionHistoryItems(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: first!.id,
        expectedExecutionGeneration: first!.executionGeneration,
        expectedAttemptId: firstAttemptId,
        items: [
          {
            position: 0,
            item: { type: "message", role: "user", content: "original truth" },
          },
        ],
      }),
    ).rejects.toThrow("Conversation history persistence conflict at position 0");
    await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: first!.id,
      triggerEventId: first!.triggerEventId,
      attemptId: firstAttemptId,
      reason: "worker_shutdown",
    });
    const secondAttemptId = crypto.randomUUID();
    const second = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: secondAttemptId },
    );

    const staleCompaction = await applyContextCompaction(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: first!.id,
      expectedExecutionGeneration: first!.executionGeneration,
      expectedAttemptId: firstAttemptId,
      replacementItems: [{ type: "message", role: "user", content: "stale rewrite" }],
      summaryItem: { type: "message", role: "user", content: "stale summary" },
    });
    expect(staleCompaction).toMatchObject({ applied: false });
    expect(
      await setSessionLastInputTokensForTurnAttempt(client.db, {
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: first!.id,
        expectedExecutionGeneration: first!.executionGeneration,
        expectedAttemptId: firstAttemptId,
        lastInputTokens: 1,
      }),
    ).toBe(false);
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual([
      { type: "message", role: "user", content: acceptedUserContent("build it", first!) },
    ]);

    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    expect(
      await setSessionLastInputTokensForTurnAttempt(client.db, {
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: second!.id,
        expectedExecutionGeneration: second!.executionGeneration,
        expectedAttemptId: secondAttemptId,
        lastInputTokens: 999,
      }),
    ).toBe(true);
    expect(
      await setSessionLastInputTokensForTurnAttempt(client.db, {
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: second!.id,
        expectedExecutionGeneration: second!.executionGeneration,
        expectedAttemptId: secondAttemptId,
        lastInputTokens: null,
      }),
    ).toBe(true);
    expect(
      (await getSession(client.db, grant.workspaceId!, session.id))?.lastInputTokens,
    ).toBeNull();
    const currentCompaction = await applyContextCompaction(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: second!.id,
      expectedExecutionGeneration: second!.executionGeneration,
      expectedAttemptId: secondAttemptId,
      replacementItems: [{ type: "message", role: "user", content: "retained request" }],
      summaryItem: {
        type: "message",
        role: "user",
        content: "current summary",
      },
      clearRequestedCompaction: true,
      eventPayload: {
        trigger: "operator",
        estimatedTokensBefore: 100,
        estimatedTokensAfter: 42,
      },
    });
    expect(currentCompaction).toMatchObject({ applied: true });
    if (currentCompaction.applied) {
      expect(currentCompaction.events).toHaveLength(1);
      expect(currentCompaction.events[0]).toMatchObject({
        type: "session.context.compacted",
        turnId: second!.id,
        turnAttemptId: secondAttemptId,
        payload: {
          trigger: "operator",
          estimatedTokensBefore: 100,
          estimatedTokensAfter: 42,
        },
      });
    }
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      false,
    );
    expect(
      (await getSession(client.db, grant.workspaceId!, session.id))?.lastInputTokens,
    ).toBeNull();
    expect(
      (await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id)).map(
        (row) => row.item,
      ),
    ).toEqual([
      { type: "message", role: "user", content: "retained request" },
      { type: "message", role: "user", content: "current summary" },
    ]);
  });

  test("one provider response has one current usage event and auditable duplicates", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "meter one provider response");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    if (!turn) throw new Error("usage test turn was not claimed");
    const sourceKey = `response-${crypto.randomUUID()}`;

    const firstBatch = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      turn.id,
      turn.executionGeneration,
      attemptId,
      [
        { type: "agent.model.usage", payload: { sourceKey, totalTokens: 100 } },
        { type: "agent.model.usage", payload: { sourceKey, totalTokens: 100 } },
      ],
    );
    expect(firstBatch.accepted).toBe(true);
    expect(firstBatch.events).toHaveLength(2);
    expect(firstBatch.events[0]).toMatchObject({
      turnAssociation: "current",
      duplicateOfEventId: null,
      duplicateReason: null,
    });
    expect(firstBatch.events[1]).toMatchObject({
      turnAssociation: "duplicate",
      duplicateOfEventId: firstBatch.events[0]!.id,
      duplicateReason: "duplicate_provider_response_usage",
    });

    const later = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      turn.id,
      turn.executionGeneration,
      attemptId,
      [{ type: "agent.model.usage", payload: { sourceKey, totalTokens: 100 } }],
    );
    expect(later).toMatchObject({
      accepted: true,
      events: [
        {
          turnAssociation: "duplicate",
          duplicateOfEventId: firstBatch.events[0]!.id,
          duplicateReason: "duplicate_provider_response_usage",
        },
      ],
    });

    // The idempotency key is a trigger-filled plain column, so the lookup is
    // index-served under row-level security instead of reading the whole turn.
    const keyed = await shared.admin<Array<{ id: string; usageSourceKey: string | null }>>`
      select id, usage_source_key as "usageSourceKey" from session_events
      where workspace_id = ${grant.workspaceId!} and turn_id = ${turn.id}
        and type = 'agent.model.usage'
      order by sequence`;
    expect(keyed.map((row) => row.usageSourceKey)).toEqual([sourceKey, sourceKey, sourceKey]);
    const [unrelated] = await shared.admin<Array<{ keyed: number; total: number }>>`
      select count(usage_source_key)::int as keyed, count(*)::int as total from session_events
      where workspace_id = ${grant.workspaceId!} and session_id = ${session.id}
        and type <> 'agent.model.usage'`;
    expect(unrelated!.total).toBeGreaterThan(0);
    expect(unrelated!.keyed).toBe(0);
  });

  test("a completed model call keeps usage truth when its attempt is replaced before signals", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "meter this completed call");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );

    await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      reason: "worker_shutdown",
    });

    const sourceKey = `response-${crypto.randomUUID()}`;
    await recordUsageEvent(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      eventType: "model.tokens",
      quantity: 321,
      unit: "tokens",
      sourceResourceType: "model_response",
      sourceResourceId: `${turn!.id}:${sourceKey}`,
      idempotencyKey: `usage:model.tokens:${turn!.id}:${sourceKey}`,
    });
    expect(
      await setSessionLastInputTokensForTurnAttempt(client.db, {
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn!.id,
        expectedExecutionGeneration: turn!.executionGeneration,
        expectedAttemptId: attemptId,
        lastInputTokens: 321,
      }),
    ).toBe(false);
    const rejected = await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      turn!.id,
      turn!.executionGeneration,
      attemptId,
      [{ type: "agent.model.usage", payload: { sourceKey, totalTokens: 321 } }],
    );

    expect(
      (
        await listUsageEvents(client.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
        })
      ).filter((event) => event.idempotencyKey === `usage:model.tokens:${turn!.id}:${sourceKey}`),
    ).toHaveLength(1);
    expect((await getSession(client.db, grant.workspaceId!, session.id))?.lastInputTokens).not.toBe(
      321,
    );
    expect(rejected).toMatchObject({
      accepted: false,
      events: [
        {
          type: "turn.event.rejected_late",
          payload: { rejectedType: "agent.model.usage" },
        },
      ],
    });
  });

  test("model credit debit retries return zero and charge the ledger exactly once", async () => {
    const { grant } = await fixture();
    const before = await getBillingBalance(client.db, grant.accountId);
    await applyCreditLedgerEntry(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      type: "test_credit_grant",
      amountMicros: 1_000,
      idempotencyKey: `grant:${crypto.randomUUID()}`,
    });
    const idempotencyKey = `credit:model_usage_debit:${crypto.randomUUID()}`;
    const input = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      type: "model_usage_debit",
      amountMicros: 400,
      sourceType: "model_response",
      sourceId: crypto.randomUUID(),
      idempotencyKey,
    };

    const first = await applyCreditDebitAfterUse(client.db, input);
    const duplicate = await applyCreditDebitAfterUse(client.db, input);
    expect(first.debitedMicros).toBe(400);
    expect(duplicate.debitedMicros).toBe(0);
    expect(duplicate.balance.balanceMicros).toBe(before.balanceMicros + 600);
    const rows = await withWorkspaceRls(client.db, grant.workspaceId!, async (db) =>
      db
        .select()
        .from(schema.creditLedgerEntries)
        .where(
          and(
            eq(schema.creditLedgerEntries.accountId, grant.accountId),
            eq(schema.creditLedgerEntries.idempotencyKey, idempotencyKey),
          ),
        ),
    );
    expect(rows).toHaveLength(1);
  });

  test("only the current attempt can consume an empty manual compaction request", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "first inference");
    const firstAttemptId = crypto.randomUUID();
    const first = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: firstAttemptId },
    );
    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      true,
    );
    expect(
      await recordSkippedContextCompaction(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: first!.id,
        expectedExecutionGeneration: first!.executionGeneration,
        expectedAttemptId: firstAttemptId,
        reason: "no_history",
      }),
    ).toMatchObject({
      recorded: true,
      events: [expect.objectContaining({ type: "session.context.compaction.skipped" })],
    });
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      false,
    );

    await requestSessionCompaction(client.db, grant.workspaceId!, session.id);
    await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: first!.id,
      triggerEventId: first!.triggerEventId,
      attemptId: firstAttemptId,
      reason: "worker_shutdown",
    });
    const secondAttemptId = crypto.randomUUID();
    await claimTestSessionWork(client.db, grant.workspaceId!, session.id, `session-${session.id}`, {
      attemptId: secondAttemptId,
    });
    expect(
      await recordSkippedContextCompaction(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: first!.id,
        expectedExecutionGeneration: first!.executionGeneration,
        expectedAttemptId: firstAttemptId,
        reason: "no_history",
      }),
    ).toMatchObject({ recorded: false, reason: "generation_changed" });
    expect(await isSessionCompactionRequested(client.db, grant.workspaceId!, session.id)).toBe(
      true,
    );
  });

  test("approval dispatch advances the same turn's recovery trigger", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "use the protected tool");
    const firstAttemptId = crypto.randomUUID();
    const running = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: firstAttemptId },
    );
    expect(
      await applySessionTurnSettlement(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: running!.id,
        triggerEventId: running!.triggerEventId,
        attemptId: firstAttemptId,
        turnStatus: "requires_action",
        sessionStatus: "requires_action",
        activeTurnId: running!.id,
        events: [
          {
            type: "session.requiresAction",
            payload: { approvalId: "approval-1" },
          },
        ],
      }),
    ).toMatchObject({ action: "settled" });
    const [approval] = await appendSessionEvents(client.db, grant.workspaceId!, session.id, [
      {
        type: "user.approvalDecision",
        turnId: running!.id,
        payload: { approvalId: "approval-1", decision: "approve" },
      },
    ]);
    const approvalAttemptId = crypto.randomUUID();
    const approvalTurn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      {
        attemptId: approvalAttemptId,
        trigger: { kind: "approval", triggerEventId: approval!.id },
      },
    );
    expect(approvalTurn?.id).toBe(running!.id);
    expect((await getSessionTurn(client.db, grant.workspaceId!, running!.id))?.triggerEventId).toBe(
      approval!.id,
    );

    expect(
      await requestSessionTurnRecovery(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: running!.id,
        triggerEventId: approval!.id,
        attemptId: approvalAttemptId,
        reason: "worker_shutdown",
      }),
    ).toMatchObject({ action: "recovering" });
    const recovered = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
    );
    expect(recovered?.id).toBe(running!.id);
    expect(recovered?.triggerEventId).toBe(approval!.id);
    expect(recovered?.executionGeneration).toBe(approvalTurn!.executionGeneration + 1);
  });

  test("approval acceptance is single-winner and restores its durable wait after workflow loss", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "wait for approval");
    const firstAttemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: firstAttemptId },
    );
    if (!turn) throw new Error("approval test turn was not claimed");
    expect(
      await saveRunState(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn.id,
        expectedExecutionGeneration: turn.executionGeneration,
        expectedAttemptId: firstAttemptId,
        serializedRunState: JSON.stringify({
          history: [],
          fixture: "approval-race-state",
        }),
        pendingApprovals: [{ id: "approval-race" }],
      }),
    ).toBe(true);
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId: firstAttemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: turn.id,
      events: [
        {
          type: "session.requiresAction",
          payload: { approvalId: "approval-race" },
        },
      ],
    });
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "approval-wait",
    });

    const decisions = await Promise.all([
      acceptSessionApprovalDecision(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        subjectId: grant.subjectId,
        payload: { approvalId: "approval-race", decision: "approve" },
        clientEventId: `approval-a-${crypto.randomUUID()}`,
      }),
      acceptSessionApprovalDecision(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        subjectId: grant.subjectId,
        payload: { approvalId: "approval-race", decision: "reject" },
        clientEventId: `approval-b-${crypto.randomUUID()}`,
      }),
    ]);
    expect(decisions.map((decision) => decision.action).sort()).toEqual(["accepted", "conflict"]);
    const accepted = decisions.find((decision) => decision.action === "accepted");
    if (!accepted || accepted.action !== "accepted") throw new Error("approval had no winner");
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "approval-pending",
      triggerEventId: accepted.event.id,
    });

    const resumedAttemptId = crypto.randomUUID();
    const resumed = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      {
        attemptId: resumedAttemptId,
        trigger: { kind: "approval", triggerEventId: accepted.event.id },
      },
    );
    expect(resumed).toMatchObject({
      id: turn.id,
      status: "running",
      activeAttemptId: resumedAttemptId,
      triggerEventId: accepted.event.id,
      executionGeneration: turn.executionGeneration + 1,
    });
  });

  test("approval admission rejects an id outside the current saved run boundary", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "wait for the exact approval");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    if (!turn) throw new Error("approval identity test turn was not claimed");
    expect(
      await saveRunState(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn.id,
        expectedExecutionGeneration: turn.executionGeneration,
        expectedAttemptId: attemptId,
        serializedRunState: JSON.stringify({
          history: [],
          fixture: "approval-identity-state",
        }),
        pendingApprovals: [{ id: "approval-current" }, { rawItem: { callId: "approval-second" } }],
      }),
    ).toBe(true);
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: turn.id,
      events: [
        {
          type: "session.requiresAction",
          payload: { approvals: [{ id: "approval-current" }] },
        },
      ],
    });

    expect(
      await acceptSessionApprovalDecision(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        subjectId: grant.subjectId,
        payload: { approvalId: "approval-stale", decision: "approve" },
        clientEventId: crypto.randomUUID(),
      }),
    ).toMatchObject({
      action: "conflict",
      sessionStatus: "requires_action",
      reason: "not_pending",
      message: "This approval is no longer waiting for a decision.",
    });

    const accepted = await acceptSessionApprovalDecision(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      subjectId: grant.subjectId,
      payload: { approvalId: "approval-current", decision: "approve" },
      clientEventId: crypto.randomUUID(),
    });
    expect(accepted.action).toBe("accepted");
  });

  test("parallel approvals stay decidable while a sibling decision resumes the turn", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "delete the four connections");
    const firstAttemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId: firstAttemptId },
    );
    if (!turn) throw new Error("parallel approval turn was not claimed");
    const callIds = ["parallel-a", "parallel-b", "parallel-c"];
    const firstAttempt = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn.id,
      executionGeneration: turn.executionGeneration,
      attemptId: firstAttemptId,
    };
    for (const callId of callIds) {
      await registerPendingSessionToolCall(client.db, {
        ...firstAttempt,
        callId,
        callType: "function_call",
        callItem: { type: "function_call", name: "delete_connection", callId, arguments: "{}" },
      });
    }
    expect(
      await attachOpenSuffixToPendingToolCalls(client.db, {
        ...firstAttempt,
        members: callIds.map((callId) => ({
          callId,
          interruptionKind: "approval" as const,
          reasoningItems: [],
        })),
      }),
    ).toEqual({ accepted: true, attached: 3 });
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId: firstAttemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: turn.id,
      runState: {
        serializedRunState: JSON.stringify({ fixture: "parallel-approvals" }),
        pendingApprovals: callIds.map((id) => ({ id })),
      },
      events: [
        {
          type: "session.requiresAction",
          payload: { approvals: callIds.map((id) => ({ id })) },
        },
      ],
    });
    const decide = async (approvalId: string, decision: "approve" | "reject") =>
      await acceptSessionApprovalDecision(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        subjectId: grant.subjectId,
        payload: { approvalId, decision },
        clientEventId: crypto.randomUUID(),
      });

    const first = await decide("parallel-a", "approve");
    if (first.action !== "accepted") throw new Error("first approval was refused");
    // A double click is the same decision: accepted, nothing new recorded.
    const doubleClick = await decide("parallel-a", "approve");
    expect(doubleClick).toMatchObject({ action: "accepted", events: [] });
    if (doubleClick.action !== "accepted") throw new Error("double click was refused");
    expect(doubleClick.event.id).toBe(first.event.id);
    expect(await decide("parallel-a", "reject")).toMatchObject({
      action: "conflict",
      reason: "already_decided",
      message: "This action was already approved.",
    });
    // A sibling decided before the resume starts is applied by that resume.
    const second = await decide("parallel-b", "reject");
    if (second.action !== "accepted") throw new Error("sibling decision was refused");
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "approval-pending",
      triggerEventId: second.event.id,
    });

    const resumedAttemptId = crypto.randomUUID();
    const resumed = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      {
        attemptId: resumedAttemptId,
        trigger: { kind: "approval", triggerEventId: second.event.id },
      },
    );
    expect(resumed).toMatchObject({ id: turn.id, status: "running" });
    expect(
      (
        await listTurnApprovalDecisions(client.db, {
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          turnId: turn.id,
          throughSequence: second.event.sequence,
        })
      ).map((decision) => [decision.approvalId, decision.payload.decision]),
    ).toEqual([
      ["parallel-a", "approve"],
      ["parallel-b", "reject"],
    ]);

    // The person decides the last card while the turn is resuming.
    const whileRunning = await decide("parallel-c", "approve");
    expect(whileRunning.action).toBe("accepted");
    if (whileRunning.action !== "accepted") throw new Error("decision while running was refused");
    const whileRunningAgain = await decide("parallel-c", "approve");
    expect(whileRunningAgain).toMatchObject({ action: "accepted", events: [] });

    const resumedAttempt = {
      ...firstAttempt,
      executionGeneration: resumed!.executionGeneration,
      attemptId: resumedAttemptId,
    };
    for (const callId of ["parallel-a", "parallel-b"]) {
      await recordPendingSessionToolCallResult(client.db, {
        ...resumedAttempt,
        callId,
        resultItem: { type: "function_call_result", callId, output: "done" },
      });
    }
    // A finished call refuses a different decision with a specific reason.
    expect(await decide("parallel-a", "reject")).toMatchObject({
      action: "conflict",
      reason: "already_decided",
    });

    // The resume re-freezes the call it did not apply. Its decision is
    // already recorded, so the person is not asked again: the turn resumes.
    const beforeRefreeze = (await listSessionEvents(client.db, grant.workspaceId!, session.id))
      .length;
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn.id,
      triggerEventId: second.event.id,
      attemptId: resumedAttemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: turn.id,
      runState: {
        serializedRunState: JSON.stringify({ fixture: "parallel-approvals-refreeze" }),
        pendingApprovals: [{ id: "parallel-c" }],
      },
      events: [{ type: "session.requiresAction", payload: { approvals: [{ id: "parallel-c" }] } }],
    });
    const refreezeEvents = (
      await listSessionEvents(client.db, grant.workspaceId!, session.id)
    ).slice(beforeRefreeze);
    expect(refreezeEvents.some((event) => event.type === "session.requiresAction")).toBe(false);
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "approval-pending",
      triggerEventId: whileRunning.event.id,
    });
  });

  test("an approval decision after its turn ended names the reason", async () => {
    const { grant, session } = await fixture();
    expect(
      await acceptSessionApprovalDecision(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        subjectId: grant.subjectId,
        payload: { approvalId: "approval-after-turn", decision: "approve" },
        clientEventId: crypto.randomUUID(),
      }),
    ).toMatchObject({
      action: "conflict",
      reason: "turn_ended",
      message: "This approval closed: the agent's turn ended before it was decided.",
    });
  });

  test("a call id reused by a later turn is decided afresh while that turn resumes", async () => {
    const { grant, session } = await fixture();
    const freeze = async (text: string, callIds: string[]) => {
      await send(grant, session.id, text);
      const attemptId = crypto.randomUUID();
      const turn = await claimTestSessionWork(
        client.db,
        grant.workspaceId!,
        session.id,
        `session-${session.id}`,
        { attemptId },
      );
      if (!turn) throw new Error("approval turn was not claimed");
      const attempt = {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn.id,
        executionGeneration: turn.executionGeneration,
        attemptId,
      };
      for (const callId of callIds) {
        await registerPendingSessionToolCall(client.db, {
          ...attempt,
          callId,
          callType: "function_call",
          callItem: { type: "function_call", name: "delete_connection", callId, arguments: "{}" },
        });
      }
      await attachOpenSuffixToPendingToolCalls(client.db, {
        ...attempt,
        members: callIds.map((callId) => ({
          callId,
          interruptionKind: "approval" as const,
          reasoningItems: [],
        })),
      });
      await applySessionTurnSettlement(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: turn.id,
        triggerEventId: turn.triggerEventId,
        attemptId,
        turnStatus: "requires_action",
        sessionStatus: "requires_action",
        activeTurnId: turn.id,
        runState: {
          serializedRunState: JSON.stringify({ fixture: text }),
          pendingApprovals: callIds.map((id) => ({ id })),
        },
        events: [
          { type: "session.requiresAction", payload: { approvals: callIds.map((id) => ({ id })) } },
        ],
      });
      return { turn, attempt };
    };
    const decide = async (approvalId: string, decision: "approve" | "reject") =>
      await acceptSessionApprovalDecision(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        subjectId: grant.subjectId,
        payload: { approvalId, decision },
        clientEventId: crypto.randomUUID(),
      });
    const resume = async (turnId: string, triggerEventId: string) => {
      const attemptId = crypto.randomUUID();
      const resumed = await claimTestSessionWork(
        client.db,
        grant.workspaceId!,
        session.id,
        `session-${session.id}`,
        { attemptId, trigger: { kind: "approval", triggerEventId } },
      );
      expect(resumed).toMatchObject({ id: turnId, status: "running" });
      return { attemptId, resumed: resumed! };
    };

    // The first turn approves its call_0 and ends.
    const first = await freeze("first", ["call_0"]);
    const approved = await decide("call_0", "approve");
    if (approved.action !== "accepted") throw new Error("first approval was refused");
    const firstResume = await resume(first.turn.id, approved.event.id);
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: first.turn.id,
      triggerEventId: approved.event.id,
      attemptId: firstResume.attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { output: "done" } }],
    });

    // A later turn's provider numbers its calls from call_0 again.
    const second = await freeze("second", ["call_0", "call_1"]);
    const sibling = await decide("call_1", "approve");
    if (sibling.action !== "accepted") throw new Error("sibling approval was refused");
    await resume(second.turn.id, sibling.event.id);
    const reused = await decide("call_0", "reject");
    expect(reused).toMatchObject({ action: "accepted" });
    if (reused.action !== "accepted") throw new Error("reused call id was refused");
    expect(reused.events.length).toBeGreaterThan(0);
    expect(reused.event.turnId).toBe(second.turn.id);
  });

  test("connector policies enforce Allow/Ask/Block with frozen actors, idempotency, and secret-free audit", async () => {
    const { grant, session } = await fixture();
    const connectionId = `opaque-connection-${crypto.randomUUID()}`;
    const serverId = "connector_docs";
    const toolName = "perform_action";
    for (const [actionName, policy] of [
      ["read", "allow"],
      ["write", "ask"],
      ["delete", "block"],
      ["reject", "ask"],
    ] as const) {
      const result = await upsertConnectorActionPolicy(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        subjectId: grant.subjectId,
        connectionId,
        serverId,
        toolName,
        actionName,
        policy,
      });
      expect(result.changed).toBe(true);
    }
    const wildcardToolName = "perform_wildcard_action";
    const wildcardPolicy = await upsertConnectorActionPolicy(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      subjectId: grant.subjectId,
      connectionId,
      serverId,
      toolName: wildcardToolName,
      actionName: "*",
      policy: "block",
    });
    expect(wildcardPolicy.changed).toBe(true);
    const headerConnectionId = `session-mcp:${serverId}:fixture-target`;
    await upsertConnectorActionPolicy(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      subjectId: grant.subjectId,
      connectionId: headerConnectionId,
      serverId,
      toolName: "header_blocked",
      actionName: "*",
      policy: "block",
    });
    await upsertConnectorActionPolicy(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      subjectId: grant.subjectId,
      connectionId: headerConnectionId,
      serverId,
      toolName: "header_allowed",
      actionName: "*",
      policy: "allow",
    });
    await send(grant, session.id, "exercise connector action policies");

    const firstAttemptId = crypto.randomUUID();
    const firstClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId: firstAttemptId,
      trigger: { kind: "next" },
    });
    if (firstClaim.action !== "claimed") throw new Error(`claim failed: ${firstClaim.reason}`);
    const firstIdentity = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: firstClaim.turn.id,
      attemptId: firstAttemptId,
      executionGeneration: firstClaim.turn.executionGeneration,
      initiator: firstClaim.turn.initiator,
    };
    const headerBlockedCall = {
      approvalId: "header-blocked",
      connectionId: headerConnectionId,
      serverId,
      toolName: "header_blocked",
      arguments: {},
      approvalMode: "session_mcp" as const,
    };
    expect(
      await previewConnectorActionApproval(client.db, firstIdentity, headerBlockedCall),
    ).toMatchObject({ managed: true, decision: "block" });
    expect(
      await previewConnectorActionApproval(client.db, firstIdentity, {
        ...headerBlockedCall,
        approvalId: "header-allowed-preview",
        toolName: "header_allowed",
      }),
    ).toMatchObject({ managed: true, decision: "allow" });
    expect(
      await prepareConnectorActionApproval(client.db, firstIdentity, headerBlockedCall),
    ).toMatchObject({ managed: true, decision: "block" });
    expect(
      await beginConnectorActionExecution(client.db, firstIdentity, headerBlockedCall),
    ).toMatchObject({ allowed: false, managed: true, reason: "blocked" });
    expect(
      await prepareConnectorActionApproval(client.db, firstIdentity, {
        ...headerBlockedCall,
        approvalId: "header-allowed",
        toolName: "header_allowed",
      }),
    ).toMatchObject({ managed: true, decision: "allow" });
    const sensitiveFixture = `sensitive-fixture-${crypto.randomUUID()}`;
    const call = (approvalId: string, action: string, value = sensitiveFixture) => ({
      approvalId,
      connectionId,
      serverId,
      toolName,
      actionName: action,
      arguments: { action, payload: value },
    });

    const unmanaged = call("connector-unmanaged", "unmanaged");
    expect(await prepareConnectorActionApproval(client.db, firstIdentity, unmanaged)).toEqual({
      managed: false,
      decision: "unmanaged",
    });
    expect(await beginConnectorActionExecution(client.db, firstIdentity, unmanaged)).toEqual({
      allowed: true,
      managed: false,
    });
    // A recommended Allow with no explicit rule writes no ledger row or audit
    // pair; a recommended Ask still creates its durable pending review.
    const defaultAllow = {
      ...call("connector-default-allow", "unmanaged"),
      defaultDecision: "allow" as const,
    };
    expect(
      await prepareConnectorActionApproval(client.db, firstIdentity, defaultAllow),
    ).toMatchObject({ managed: true, decision: "allow" });
    expect(await beginConnectorActionExecution(client.db, firstIdentity, defaultAllow)).toEqual({
      allowed: true,
      managed: false,
    });
    expect(await beginConnectorActionExecution(client.db, firstIdentity, defaultAllow)).toEqual({
      allowed: true,
      managed: false,
    });
    const defaultAsk = {
      ...call("connector-default-ask", "unmanaged"),
      defaultDecision: "ask" as const,
    };
    expect(await beginConnectorActionExecution(client.db, firstIdentity, defaultAsk)).toMatchObject(
      { allowed: false, managed: true, reason: "approval_required" },
    );
    const capabilityWrite = {
      ...call("connector-capability-write", "unmanaged"),
      approvalMode: "connector_write" as const,
    };
    expect(
      await prepareConnectorActionApproval(client.db, firstIdentity, capabilityWrite),
    ).toMatchObject({ managed: true, decision: "allow" });
    const capabilityWriteAdmission = await beginConnectorActionExecution(
      client.db,
      firstIdentity,
      capabilityWrite,
    );
    expect(capabilityWriteAdmission).toMatchObject({ allowed: true, managed: true });
    if (!capabilityWriteAdmission.allowed || !capabilityWriteAdmission.managed) {
      throw new Error("capability-authorized write was denied");
    }
    await completeConnectorActionExecution(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      requestId: capabilityWriteAdmission.requestId,
      attemptId: firstAttemptId,
      outcome: "completed",
    });
    expect(
      await beginConnectorActionExecution(client.db, firstIdentity, capabilityWrite),
    ).toMatchObject({ allowed: false, reason: "already_executed" });
    const allowCall = call("connector-allow", "read");
    expect(await prepareConnectorActionApproval(client.db, firstIdentity, allowCall)).toMatchObject(
      {
        managed: true,
        decision: "allow",
      },
    );
    const allowAdmission = await beginConnectorActionExecution(client.db, firstIdentity, allowCall);
    expect(allowAdmission).toMatchObject({ allowed: true, managed: true });
    if (!allowAdmission.allowed || !allowAdmission.managed) throw new Error("allow was denied");
    await completeConnectorActionExecution(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      requestId: allowAdmission.requestId,
      attemptId: firstAttemptId,
      outcome: "completed",
    });
    expect(await beginConnectorActionExecution(client.db, firstIdentity, allowCall)).toMatchObject({
      allowed: false,
      reason: "already_executed",
    });

    // A begun action whose provider request never happened settles
    // not_executed (terminal status failed); a same-approval replay is denied
    // with the precise not_executed reason instead of a false unknown outcome.
    const notExecutedCall = call("connector-not-executed", "read");
    const notExecutedAdmission = await beginConnectorActionExecution(
      client.db,
      firstIdentity,
      notExecutedCall,
    );
    expect(notExecutedAdmission).toMatchObject({ allowed: true, managed: true });
    if (!notExecutedAdmission.allowed || !notExecutedAdmission.managed) {
      throw new Error("not-executed fixture was denied");
    }
    await completeConnectorActionExecution(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      requestId: notExecutedAdmission.requestId,
      attemptId: firstAttemptId,
      outcome: "not_executed",
    });
    const [notExecutedRow] = await shared.admin<Array<{ status: string; outcome: string }>>`
      select status, outcome from connector_action_requests
      where id = ${notExecutedAdmission.requestId}`;
    expect(notExecutedRow).toEqual({ status: "failed", outcome: "not_executed" });
    expect(
      await beginConnectorActionExecution(client.db, firstIdentity, notExecutedCall),
    ).toMatchObject({ allowed: false, reason: "not_executed" });

    const askCall = call("connector-ask", "write");
    const askPreparation = await prepareConnectorActionApproval(client.db, firstIdentity, askCall);
    expect(askPreparation).toMatchObject({ managed: true, decision: "ask" });
    expect(
      await saveRunState(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: firstClaim.turn.id,
        expectedExecutionGeneration: firstClaim.turn.executionGeneration,
        expectedAttemptId: firstAttemptId,
        serializedRunState: JSON.stringify({
          history: [],
          fixture: "connector-ask-state",
        }),
        pendingApprovals: [{ id: askCall.approvalId }],
      }),
    ).toBe(true);
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: firstClaim.turn.id,
      triggerEventId: firstClaim.turn.triggerEventId,
      attemptId: firstAttemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: firstClaim.turn.id,
      events: [{ type: "session.requiresAction", payload: { approvalId: askCall.approvalId } }],
    });
    const approver = `approver-${crypto.randomUUID()}`;
    const acceptedAsk = await acceptSessionApprovalDecision(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      subjectId: approver,
      payload: { approvalId: askCall.approvalId, decision: "approve" },
      decidedBySignedInPerson: true,
      clientEventId: crypto.randomUUID(),
    });
    if (acceptedAsk.action !== "accepted") throw new Error("connector Ask was not accepted");

    // Mutate the live policy after approval. The resumed execution must honor
    // the original request snapshot, not re-resolve this new Block decision.
    const changedPolicy = await upsertConnectorActionPolicy(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      subjectId: grant.subjectId,
      connectionId,
      serverId,
      toolName,
      actionName: "write",
      policy: "block",
    });
    expect(changedPolicy.policy.version).toBe(2);

    const secondAttemptId = crypto.randomUUID();
    const secondClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId: secondAttemptId,
      trigger: { kind: "approval", triggerEventId: acceptedAsk.event.id },
    });
    if (secondClaim.action !== "claimed") throw new Error(`resume failed: ${secondClaim.reason}`);
    const secondIdentity = {
      ...firstIdentity,
      attemptId: secondAttemptId,
      executionGeneration: secondClaim.turn.executionGeneration,
      initiator: secondClaim.turn.initiator,
    };
    const askAdmission = await beginConnectorActionExecution(client.db, secondIdentity, askCall);
    expect(askAdmission).toMatchObject({ allowed: true, managed: true });
    if (!askAdmission.allowed || !askAdmission.managed) throw new Error("approved Ask was denied");
    await completeConnectorActionExecution(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      requestId: askAdmission.requestId,
      attemptId: secondAttemptId,
      outcome: "completed",
    });
    await expect(
      beginConnectorActionExecution(
        client.db,
        secondIdentity,
        call(askCall.approvalId, "write", `${sensitiveFixture}-changed`),
      ),
    ).rejects.toThrow(/different immutable inputs/i);

    const blockCall = call("connector-block", "delete");
    expect(
      await prepareConnectorActionApproval(client.db, secondIdentity, blockCall),
    ).toMatchObject({
      managed: true,
      decision: "block",
    });
    expect(await beginConnectorActionExecution(client.db, secondIdentity, blockCall)).toMatchObject(
      {
        allowed: false,
        reason: "blocked",
      },
    );

    const actionLeakMarker = ["Bearer", "review", "marker", crypto.randomUUID()].join("-");
    const requestBodyLeakMarker = `request-body-marker-${crypto.randomUUID()}`;
    const toolResultLeakMarker = `tool-result-marker-${crypto.randomUUID()}`;
    const responseLeakMarker = `response-marker-${crypto.randomUUID()}`;
    const credentialHeaderName = ["auth", "orization"].join("");
    const wildcardBlockCall = {
      approvalId: "connector-wildcard-block",
      connectionId,
      serverId,
      toolName: wildcardToolName,
      arguments: {
        action: actionLeakMarker,
        headers: { [credentialHeaderName]: actionLeakMarker },
        requestBody: { payload: requestBodyLeakMarker },
        toolResult: toolResultLeakMarker,
        response: { sensitive: responseLeakMarker },
      },
    };
    expect(
      await prepareConnectorActionApproval(client.db, secondIdentity, wildcardBlockCall),
    ).toMatchObject({ managed: true, decision: "block" });

    const rejectCall = call("connector-reject", "reject");
    expect(
      await prepareConnectorActionApproval(client.db, secondIdentity, rejectCall),
    ).toMatchObject({
      managed: true,
      decision: "ask",
    });
    expect(
      await saveRunState(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: secondClaim.turn.id,
        expectedExecutionGeneration: secondClaim.turn.executionGeneration,
        expectedAttemptId: secondAttemptId,
        serializedRunState: JSON.stringify({
          history: [],
          fixture: "connector-reject-state",
        }),
        pendingApprovals: [{ id: rejectCall.approvalId }],
      }),
    ).toBe(true);
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: secondClaim.turn.id,
      triggerEventId: secondClaim.turn.triggerEventId,
      attemptId: secondAttemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: secondClaim.turn.id,
      events: [{ type: "session.requiresAction", payload: { approvalId: rejectCall.approvalId } }],
    });
    const rejected = await acceptSessionApprovalDecision(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      subjectId: approver,
      payload: { approvalId: rejectCall.approvalId, decision: "reject" },
      clientEventId: crypto.randomUUID(),
    });
    if (rejected.action !== "accepted") throw new Error("connector rejection was not accepted");
    const thirdAttemptId = crypto.randomUUID();
    const thirdClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId: thirdAttemptId,
      trigger: { kind: "approval", triggerEventId: rejected.event.id },
    });
    if (thirdClaim.action !== "claimed")
      throw new Error(`reject resume failed: ${thirdClaim.reason}`);
    expect(
      await beginConnectorActionExecution(
        client.db,
        {
          ...firstIdentity,
          attemptId: thirdAttemptId,
          executionGeneration: thirdClaim.turn.executionGeneration,
          initiator: thirdClaim.turn.initiator,
        },
        rejectCall,
      ),
    ).toMatchObject({ allowed: false, reason: "rejected" });

    const evidence = await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => ({
      requests: await db
        .select()
        .from(schema.connectorActionRequests)
        .where(eq(schema.connectorActionRequests.sessionId, session.id)),
      audits: await db
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.workspaceId, grant.workspaceId!)),
    }));
    const requestsByApproval = new Map(evidence.requests.map((row) => [row.approvalId, row]));
    expect(requestsByApproval.get(allowCall.approvalId)?.status).toBe("completed");
    expect(requestsByApproval.get(askCall.approvalId)).toMatchObject({
      status: "completed",
      decision: "approve",
      decisionBySubjectId: approver,
      decisionByKind: "human",
      decisionBySignedInPerson: true,
      initiatorKind: firstIdentity.initiator.kind,
      initiatorSubjectId: firstIdentity.initiator.subjectId,
      creationAttemptId: firstAttemptId,
      executionAttemptId: secondAttemptId,
    });
    expect(requestsByApproval.has("connector-default-allow")).toBe(false);
    expect(requestsByApproval.get("connector-default-ask")?.status).toBe("pending");
    expect(requestsByApproval.get(blockCall.approvalId)?.status).toBe("blocked");
    const wildcardRequest = requestsByApproval.get(wildcardBlockCall.approvalId);
    expect(wildcardRequest).toMatchObject({
      status: "blocked",
      toolName: wildcardToolName,
      actionName: "*",
    });
    expect(requestsByApproval.get(rejectCall.approvalId)).toMatchObject({
      status: "rejected",
      decision: "reject",
      decisionBySubjectId: approver,
      decisionBySignedInPerson: false,
      initiatorSubjectId: firstIdentity.initiator.subjectId,
    });
    const connectorAuditActions = evidence.audits
      .filter((row) => row.action.startsWith("connector.action."))
      .map((row) => row.action);
    expect(connectorAuditActions).toContain("connector.action.approval_requested");
    expect(connectorAuditActions).toContain("connector.action.approval_decided");
    expect(connectorAuditActions).toContain("connector.action.blocked");
    expect(connectorAuditActions).toContain("connector.action.execution_started");
    expect(connectorAuditActions).toContain("connector.action.execution_completed");
    // Exact review bytes are protected session data, never audit metadata.
    expect(JSON.stringify(evidence.audits)).not.toContain(sensitiveFixture);
    expect(requestsByApproval.get(askCall.approvalId)?.reviewArguments).toContain(sensitiveFixture);
    expect(requestsByApproval.get(allowCall.approvalId)?.reviewArguments).toBeNull();
    expect(requestsByApproval.get(blockCall.approvalId)?.reviewArguments).toBeNull();
    const wildcardAudits = evidence.audits.filter(
      (row) => row.metadata.requestId === wildcardRequest?.id,
    );
    const wildcardEvidence = JSON.stringify({ request: wildcardRequest, audits: wildcardAudits });
    for (const marker of [
      actionLeakMarker,
      requestBodyLeakMarker,
      toolResultLeakMarker,
      responseLeakMarker,
    ]) {
      expect(wildcardEvidence).not.toContain(marker);
    }
  });

  test("legacy session MCP approval admits one execution and denies an ambiguous replay", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run one approved legacy MCP action");

    const firstAttemptId = crypto.randomUUID();
    const firstClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId: firstAttemptId,
      trigger: { kind: "next" },
    });
    if (firstClaim.action !== "claimed") throw new Error(`claim failed: ${firstClaim.reason}`);
    const firstIdentity = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: firstClaim.turn.id,
      attemptId: firstAttemptId,
      executionGeneration: firstClaim.turn.executionGeneration,
      initiator: firstClaim.turn.initiator,
    };
    const call = {
      approvalId: "legacy-mcp-approved-call",
      connectionId: `session-mcp:legacy:${"a".repeat(64)}`,
      serverId: "legacy",
      toolName: "perform_action",
      arguments: { action: "create_issue", title: "exactly once" },
      approvalMode: "session_mcp" as const,
    };

    expect(await prepareConnectorActionApproval(client.db, firstIdentity, call)).toMatchObject({
      managed: true,
      decision: "ask",
    });
    expect(
      await saveRunState(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: firstClaim.turn.id,
        expectedExecutionGeneration: firstClaim.turn.executionGeneration,
        expectedAttemptId: firstAttemptId,
        serializedRunState: JSON.stringify({
          version: 1,
          kind: "legacy-mcp-approval-state",
        }),
        pendingApprovals: [{ id: call.approvalId }],
      }),
    ).toBe(true);
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: firstClaim.turn.id,
      triggerEventId: firstClaim.turn.triggerEventId,
      attemptId: firstAttemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: firstClaim.turn.id,
      events: [{ type: "session.requiresAction", payload: { approvalId: call.approvalId } }],
    });
    const accepted = await acceptSessionApprovalDecision(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      subjectId: grant.subjectId,
      payload: { approvalId: call.approvalId, decision: "approve" },
      clientEventId: crypto.randomUUID(),
    });
    if (accepted.action !== "accepted") throw new Error("legacy MCP approval was not accepted");

    const resumedAttemptId = crypto.randomUUID();
    const resumedClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId: resumedAttemptId,
      trigger: { kind: "approval", triggerEventId: accepted.event.id },
    });
    if (resumedClaim.action !== "claimed") {
      throw new Error(`approval resume failed: ${resumedClaim.reason}`);
    }
    const resumedIdentity = {
      ...firstIdentity,
      attemptId: resumedAttemptId,
      executionGeneration: resumedClaim.turn.executionGeneration,
      initiator: resumedClaim.turn.initiator,
    };
    expect(await beginConnectorActionExecution(client.db, resumedIdentity, call)).toMatchObject({
      allowed: true,
      managed: true,
    });

    // Planted near-identical negative: a retry at the exact provider-started
    // boundary must become outcome-unknown and never receive execution admission.
    expect(await beginConnectorActionExecution(client.db, resumedIdentity, call)).toMatchObject({
      allowed: false,
      managed: true,
      reason: "uncertain_retry",
    });

    const [request] = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select()
        .from(schema.connectorActionRequests)
        .where(eq(schema.connectorActionRequests.approvalId, call.approvalId)),
    );
    expect(request).toMatchObject({
      status: "uncertain",
      policySource: "default",
      policyDecision: "ask",
      policyId: null,
      actionName: "perform_action",
      executionAttemptId: resumedAttemptId,
      outcome: "retry_after_execution_started",
    });
  });

  // The `session-mcp:` prefix is the store's guarantee that a session-MCP approval
  // never carries a connector connection row's id. A host that registered a local
  // MCP server with its own connection identity used to hand that identity through
  // and hit this refusal at the pause (reported in #2537); the runtime now always
  // sends the synthetic form. The store's invariant stays exactly as strict.
  test("session MCP approval refuses a bare host connection identity and accepts the synthetic form", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run one host-registered MCP action");
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error(`claim failed: ${claim.reason}`);
    const identity = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: claim.turn.id,
      attemptId,
      executionGeneration: claim.turn.executionGeneration,
      initiator: claim.turn.initiator,
    };
    const call = {
      approvalId: "host-registered-mcp-call",
      serverId: "host-pms",
      toolName: "task_create",
      arguments: { title: "exactly once" },
      approvalMode: "session_mcp" as const,
    };
    await expect(
      prepareConnectorActionApproval(client.db, identity, {
        ...call,
        connectionId: `host-attempt:${attemptId}`,
      }),
    ).rejects.toThrow("session MCP approval is missing its synthetic connection identity");
    expect(
      await prepareConnectorActionApproval(client.db, identity, {
        ...call,
        connectionId: `session-mcp:host-pms:${"b".repeat(64)}`,
      }),
    ).toMatchObject({ managed: true, decision: "ask" });
  });

  test("a committed session control command replays before its stale control fence is checked", async () => {
    const { grant, session } = await fixture();
    const before = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      evaluateSessionControl(db, grant.workspaceId!, session.id),
    );
    const operationKey = crypto.randomUUID();
    const mutate = async () =>
      await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
        db.transaction((tx) =>
          mutateSessionControlInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sessionId: session.id,
            actor: { type: "human", subjectId: grant.subjectId },
            operationKey,
            action: "pause",
            reason: "idempotent session retry",
            expectedControlEtag: before.controlEtag,
          }),
        ),
      );

    const first = await mutate();
    expect(first.replay).toBe(false);
    const replay = await mutate();
    expect(replay).toMatchObject({
      replay: true,
      workspaceControlEventId: first.workspaceControlEventId,
      control: { state: "paused" },
    });
    expect(replay.receipt.id).toBe(first.receipt.id);
    expect(await listWorkspaceControlEvents(client.db, grant.workspaceId!, 0, 10)).toHaveLength(1);
  });

  test("terminal cancellation drains a subtree and settles its active attempt as cancelled", async () => {
    const { grant, session } = await fixture();
    const child = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "child initial",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      parentSessionId: session.id,
    });
    const rootPrompt = await send(grant, session.id, "root work");
    const attemptId = crypto.randomUUID();
    const claimed = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    expect(claimed?.id).toBe(rootPrompt.turn.id);
    const childPrompt = await send(grant, child.id, "child queued work");

    const cancelled = await controlSession(grant, session.id, "cancel");
    expect(cancelled).toMatchObject({
      replay: false,
      control: { state: "paused" },
      interruptionCount: 1,
      wakeCount: 2,
      cancelledSessionCount: 2,
      cancelledTurnCount: 2,
    });
    expect(cancelled.affectedSessionEvents.map((entry) => entry.sessionId).sort()).toEqual(
      [session.id, child.id].sort(),
    );
    expect((await getSession(client.db, grant.workspaceId!, session.id))?.status).toBe("cancelled");
    expect((await getSession(client.db, grant.workspaceId!, child.id))?.status).toBe("cancelled");
    expect((await getSessionTurn(client.db, grant.workspaceId!, childPrompt.turn.id))?.status).toBe(
      "cancelled",
    );
    expect((await getSessionQueueSnapshot(client.db, grant.workspaceId!, child.id))?.items).toEqual(
      [],
    );

    await expect(controlSession(grant, child.id, "resume")).rejects.toThrow(
      "Cancelled session subtree cannot accept work",
    );
    await expect(send(grant, child.id, "must stay fenced")).rejects.toThrow(
      "Cancelled session subtree cannot accept work",
    );

    const settled = await settleSessionAttemptInterruptions(
      client.db,
      grant.workspaceId!,
      session.id,
      attemptId,
    );
    expect(settled).toMatchObject({ action: "paused", outcome: "cancelled" });
    expect((await getSessionTurn(client.db, grant.workspaceId!, rootPrompt.turn.id))?.status).toBe(
      "cancelled",
    );
    expect((await getSession(client.db, grant.workspaceId!, session.id))?.status).toBe("cancelled");
  });

  test("terminal cancellation wakes a workflow parked without a live attempt", async () => {
    const { grant, session } = await fixture();
    const prompt = await send(grant, session.id, "wait for approval forever");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    expect(turn?.id).toBe(prompt.turn.id);
    const settlement = await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn!.id,
      triggerEventId: turn!.triggerEventId,
      attemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: turn!.id,
      runState: {
        serializedRunState: JSON.stringify({ version: 1, interrupted: true }),
        pendingApprovals: [{ id: "approval-without-deadline" }],
      },
      events: [
        {
          type: "session.requiresAction",
          payload: { approvalId: "approval-without-deadline" },
        },
      ],
    });
    expect(settlement.action).toBe("settled");
    expect(await peekSessionWork(client.db, grant.workspaceId!, session.id)).toEqual({
      kind: "approval-wait",
    });

    const cancelled = await controlSession(grant, session.id, "cancel");
    expect(cancelled).toMatchObject({
      interruptionCount: 0,
      wakeCount: 1,
      cancelledSessionCount: 1,
      cancelledTurnCount: 1,
    });
    expect((await getSessionTurn(client.db, grant.workspaceId!, turn!.id))?.status).toBe(
      "cancelled",
    );
    expect((await getSession(client.db, grant.workspaceId!, session.id))?.status).toBe("cancelled");
  });

  test("terminal cancellation serializes a concurrent Send behind the terminal fence", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "queued before cancellation");
    let cancellationApplied!: () => void;
    const applied = new Promise<void>((resolve) => {
      cancellationApplied = resolve;
    });
    let releaseCancellation!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseCancellation = resolve;
    });
    const cancelling = withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
      db.transaction(async (tx) => {
        const result = await mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "cancel",
        });
        cancellationApplied();
        await release;
        return result;
      }),
    );
    await applied;

    let sendSettled = false;
    const racingSend = send(grant, session.id, "concurrent send")
      .then(() => {
        sendSettled = true;
        throw new Error("concurrent Send unexpectedly succeeded");
      })
      .catch((error: unknown) => {
        sendSettled = true;
        throw error;
      });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sendSettled).toBe(false);
    releaseCancellation();
    await cancelling;
    await expect(racingSend).rejects.toThrow("Cancelled session subtree cannot accept work");
    expect(
      (await getSessionQueueSnapshot(client.db, grant.workspaceId!, session.id))?.items,
    ).toEqual([]);
  });

  test("terminal cancellation serializes child creation behind the terminal fence", async () => {
    const { grant, session } = await fixture();
    let cancellationApplied!: () => void;
    const applied = new Promise<void>((resolve) => {
      cancellationApplied = resolve;
    });
    let releaseCancellation!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseCancellation = resolve;
    });
    const cancelling = withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
      db.transaction(async (tx) => {
        const result = await mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "cancel",
        });
        cancellationApplied();
        await release;
        return result;
      }),
    );
    await applied;

    let childCreateSettled = false;
    const racingChildCreate = createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "must stay fenced",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      parentSessionId: session.id,
    })
      .then(() => {
        childCreateSettled = true;
        throw new Error("concurrent child creation unexpectedly succeeded");
      })
      .catch((error: unknown) => {
        childCreateSettled = true;
        throw error;
      });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(childCreateSettled).toBe(false);
    releaseCancellation();
    await cancelling;
    await expect(racingChildCreate).rejects.toThrow(
      "Cancelled session subtree cannot create children",
    );
  });

  test("a committed workspace control command replays before its stale revision is checked", async () => {
    const { grant } = await fixture();
    const operationKey = crypto.randomUUID();
    const mutate = async () =>
      await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
        db.transaction((tx) =>
          mutateWorkspaceControlInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            actor: { type: "human", subjectId: grant.subjectId },
            operationKey,
            action: "pause",
            reason: "idempotent workspace retry",
            expectedRevision: 0,
          }),
        ),
      );

    const first = await mutate();
    expect(first).toMatchObject({
      replay: false,
      revision: 1,
      workspaceState: "paused",
    });
    const replay = await mutate();
    expect(replay).toMatchObject({
      replay: true,
      revision: 1,
      workspaceState: "paused",
      workspaceControlEventId: first.workspaceControlEventId,
    });
    expect(replay.receipt.id).toBe(first.receipt.id);
    expect(await listWorkspaceControlEvents(client.db, grant.workspaceId!, 0, 10)).toHaveLength(1);
  });

  test("a selected branch override is invalidated by the next workspace Pause", async () => {
    const { grant, session } = await fixture();
    const paused = await controlWorkspace(grant, "pause", "maintenance");
    const resumed = await controlSession(grant, session.id, "resume");
    expect(resumed.control.state).toBe("active");
    expect(resumed.control.override?.rootSessionId).toBe(session.id);
    const pausedAgain = await controlWorkspace(grant, "pause", "override exceptions");
    expect(pausedAgain.revision).toBe(paused.revision + 2);
    expect(
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        evaluateSessionControl(db, grant.workspaceId!, session.id),
      ),
    ).toMatchObject({
      state: "paused",
      primaryBlocker: { kind: "workspace" },
    });
  });

  test("Resume can run one session inside a paused workspace until the next workspace Pause", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "run only this session");
    const pauseWorkspace = async (reason: string) =>
      await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
        mutateWorkspaceControlInTransaction(db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "pause",
          reason,
        }),
      );
    const paused = await pauseWorkspace("workspace maintenance");
    expect(paused.wakeCount).toBe(0);
    expect(
      await claimTestSessionWork(
        client.db,
        grant.workspaceId!,
        session.id,
        `session-${session.id}`,
      ),
    ).toBeNull();

    const resumed = await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
      mutateSessionControlInTransaction(db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        actor: { type: "human", subjectId: grant.subjectId },
        operationKey: crypto.randomUUID(),
        action: "resume",
      }),
    );
    expect(resumed.wakeCount).toBe(1);
    expect(resumed.control).toMatchObject({
      state: "active",
      override: { rootSessionId: session.id },
    });

    const pausedAgain = await pauseWorkspace("override every explicit session run");
    expect(pausedAgain.revision).toBeGreaterThan(paused.revision);
    expect(
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        evaluateSessionControl(db, grant.workspaceId!, session.id),
      ),
    ).toMatchObject({ state: "paused", primaryBlocker: { kind: "workspace" } });
    expect(
      await claimTestSessionWork(
        client.db,
        grant.workspaceId!,
        session.id,
        `session-${session.id}`,
      ),
    ).toBeNull();

    const [row] = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({ status: schema.sessions.status })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, session.id)),
    );
    expect(row?.status).toBe("queued");
  });

  test("atomically commits an available recording before terminal turn events", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "record this turn");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    if (!turn) throw new Error("recording turn was not claimed");
    const recordingId = crypto.randomUUID();
    await insertRecording(client.db, {
      id: recordingId,
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn.id,
      mode: "on-turn",
      codec: "h264-mp4",
      width: 1280,
      height: 800,
    });

    const settled = await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: session.id,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      recording: {
        action: "available",
        recordingId,
        storageKey: `recordings/${recordingId}.mp4`,
        sizeBytes: 42_000,
        durationSeconds: 3,
        producerId: "recording-test",
        producerSeq: 1,
      },
      events: [{ type: "turn.completed", payload: { output: "done" } }],
    });
    expect(settled).toMatchObject({
      action: "settled",
      recordingMutationApplied: true,
    });
    if (settled.action !== "settled") throw new Error("recording settlement became stale");
    expect(settled.events.map((event) => event.type)).toEqual([
      "recording.available",
      "turn.completed",
    ]);
    expect(settled.events[0]).toMatchObject({
      turnId: turn.id,
      turnGeneration: turn.executionGeneration,
      turnAttemptId: attemptId,
      payload: {
        recordingId,
        storageKey: `recordings/${recordingId}.mp4`,
        sizeBytes: 42_000,
        dimensions: [1280, 800],
      },
    });
    expect(await getSessionRecording(client.db, grant.workspaceId!, recordingId)).toMatchObject({
      state: "available",
      storageKey: `recordings/${recordingId}.mp4`,
      sizeBytes: 42_000,
    });
  });

  test("settles recording failure with turn truth and discards approval-suspension phantoms", async () => {
    const failed = await fixture();
    await send(failed.grant, failed.session.id, "fail recording upload");
    const failedAttemptId = crypto.randomUUID();
    const failedTurn = await claimTestSessionWork(
      client.db,
      failed.grant.workspaceId!,
      failed.session.id,
      `session-${failed.session.id}`,
      { attemptId: failedAttemptId },
    );
    if (!failedTurn) throw new Error("failed-recording turn was not claimed");
    const failedRecordingId = crypto.randomUUID();
    await insertRecording(client.db, {
      id: failedRecordingId,
      accountId: failed.grant.accountId,
      workspaceId: failed.grant.workspaceId!,
      sessionId: failed.session.id,
      turnId: failedTurn.id,
      mode: "on-turn",
      codec: "h264-mp4",
      width: 1280,
      height: 800,
    });
    const failedSettlement = await applySessionTurnSettlement(
      client.db,
      failed.grant.workspaceId!,
      {
        sessionId: failed.session.id,
        turnId: failedTurn.id,
        triggerEventId: failedTurn.triggerEventId,
        attemptId: failedAttemptId,
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        recording: {
          action: "failed",
          recordingId: failedRecordingId,
          reason: "upload-failed",
          detail: "bounded upload timeout",
        },
        events: [{ type: "turn.completed", payload: { output: "done anyway" } }],
      },
    );
    expect(failedSettlement).toMatchObject({
      action: "settled",
      recordingMutationApplied: true,
    });
    if (failedSettlement.action === "settled") {
      expect(failedSettlement.events.map((event) => event.type)).toEqual([
        "recording.failed",
        "turn.completed",
      ]);
    }
    expect(
      await getSessionRecording(client.db, failed.grant.workspaceId!, failedRecordingId),
    ).toMatchObject({ state: "failed", reason: "bounded upload timeout" });

    const approval = await fixture();
    await send(approval.grant, approval.session.id, "request approval without computer use");
    const approvalAttemptId = crypto.randomUUID();
    const approvalTurn = await claimTestSessionWork(
      client.db,
      approval.grant.workspaceId!,
      approval.session.id,
      `session-${approval.session.id}`,
      { attemptId: approvalAttemptId },
    );
    if (!approvalTurn) throw new Error("approval turn was not claimed");
    const discardedRecordingId = crypto.randomUUID();
    await insertRecording(client.db, {
      id: discardedRecordingId,
      accountId: approval.grant.accountId,
      workspaceId: approval.grant.workspaceId!,
      sessionId: approval.session.id,
      turnId: approvalTurn.id,
      mode: "on-turn",
      codec: "h264-mp4",
      width: 1280,
      height: 800,
    });
    const suspended = await applySessionTurnSettlement(client.db, approval.grant.workspaceId!, {
      sessionId: approval.session.id,
      turnId: approvalTurn.id,
      triggerEventId: approvalTurn.triggerEventId,
      attemptId: approvalAttemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: approvalTurn.id,
      recording: { action: "discard", recordingId: discardedRecordingId },
      events: [{ type: "session.requiresAction", payload: { approvals: [] } }],
    });
    expect(suspended).toMatchObject({
      action: "settled",
      recordingMutationApplied: true,
    });
    expect(
      await getSessionRecording(client.db, approval.grant.workspaceId!, discardedRecordingId),
    ).toBe(null);
    if (suspended.action === "settled") {
      expect(suspended.events.map((event) => event.type)).toEqual(["session.requiresAction"]);
    }
  });

  test("a stale attempt cannot mutate recording truth and cleanup requires its exact start receipt", async () => {
    const { grant, session } = await fixture();
    await send(grant, session.id, "race recording settlement");
    const attemptId = crypto.randomUUID();
    const turn = await claimTestSessionWork(
      client.db,
      grant.workspaceId!,
      session.id,
      `session-${session.id}`,
      { attemptId },
    );
    if (!turn) throw new Error("stale-recording turn was not claimed");
    const recordingId = crypto.randomUUID();
    await insertRecording(client.db, {
      id: recordingId,
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn.id,
      mode: "on-turn",
      codec: "h264-mp4",
      width: 1280,
      height: 800,
    });
    const wrongAttemptId = crypto.randomUUID();
    expect(
      await applySessionTurnSettlement(client.db, grant.workspaceId!, {
        sessionId: session.id,
        turnId: turn.id,
        triggerEventId: turn.triggerEventId,
        attemptId: wrongAttemptId,
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        recording: {
          action: "available",
          recordingId,
          storageKey: "recordings/stale.mp4",
          sizeBytes: 1,
          durationSeconds: 1,
        },
        events: [{ type: "turn.completed", payload: {} }],
      }),
    ).toEqual({
      action: "stale",
      events: [],
      turnStatus: "running",
      activeTurnId: turn.id,
    });
    expect(await getSessionRecording(client.db, grant.workspaceId!, recordingId)).toMatchObject({
      state: "recording",
      storageKey: null,
    });
    expect(
      await abandonRecordingForTurnAttempt(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn.id,
        executionGeneration: turn.executionGeneration,
        attemptId: wrongAttemptId,
        recordingId,
        disposition: "failed",
        reason: "wrong owner",
      }),
    ).toBe(false);
    await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      turn.id,
      turn.executionGeneration,
      attemptId,
      [
        {
          type: "recording.started",
          payload: {
            recordingId,
            turnId: turn.id,
            mode: "on-turn",
            codec: "h264-mp4",
            dimensions: [1280, 800],
            framerate: 15,
            startedAt: new Date().toISOString(),
            reason: null,
          },
        },
      ],
    );
    expect(
      await abandonRecordingForTurnAttempt(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn.id,
        executionGeneration: turn.executionGeneration,
        attemptId,
        recordingId,
        disposition: "failed",
        reason: "exact owner cleanup",
      }),
    ).toBe(true);
    expect(await getSessionRecording(client.db, grant.workspaceId!, recordingId)).toMatchObject({
      state: "failed",
      reason: "exact owner cleanup",
    });

    const discardId = crypto.randomUUID();
    await insertRecording(client.db, {
      id: discardId,
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      turnId: turn.id,
      mode: "on-turn",
      codec: "h264-mp4",
      width: 1280,
      height: 800,
    });
    await appendSessionEventsForTurnAttempt(
      client.db,
      grant.workspaceId!,
      session.id,
      turn.id,
      turn.executionGeneration,
      attemptId,
      [
        {
          type: "recording.started",
          payload: {
            recordingId: discardId,
            turnId: turn.id,
            mode: "on-turn",
            codec: "h264-mp4",
            dimensions: [1280, 800],
            framerate: 15,
            startedAt: new Date().toISOString(),
            reason: null,
          },
        },
      ],
    );
    expect(
      await abandonRecordingForTurnAttempt(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: session.id,
        turnId: turn.id,
        executionGeneration: turn.executionGeneration,
        attemptId,
        recordingId: discardId,
        disposition: "discard",
        reason: "no computer use",
      }),
    ).toBe(true);
    expect(await getSessionRecording(client.db, grant.workspaceId!, discardId)).toBeNull();
  });
});
