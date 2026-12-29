import { seedSenderConnections } from "./sender-connection-fixture";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  MODEL_CONTEXT_LABEL,
  renderMessageSentAtForModel,
  type McpPersonalConnectionDelegation,
} from "@opengeni/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  applySessionTurnSettlement,
  addSessionSystemUpdate,
  bootstrapWorkspace,
  blockSessionWorkBeforeAttemptClaim,
  peekSessionWork,
  evaluateSessionControl,
  getSessionGoal,
  claimSessionWorkForAttempt,
  initializeSessionStartAtomically,
  createDb,
  createSession,
  createSessionGoal,
  getActiveSessionHistoryItems,
  getSessionQueueSnapshot,
  getSession,
  getSessionTurn,
  hasPendingSteerForTurn,
  readRunningTurnSignals,
  listOutstandingSessionSystemUpdates,
  listSessionSystemUpdatesForTurn,
  listSessionEventPage,
  searchSessionMessagesForSubject,
  markSessionWorkflowWakeDelivered,
  materializeGoalContinuation,
  mutateSessionControlInTransaction,
  sendAgentMessageInTransaction,
  setSessionGoalStatus,
  setSessionModelInTransaction,
  settleSessionIdleWithParentOutbox,
  steerAgentSessionInTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceSessionActivityRls as withWorkspaceRls,
  withWorkspaceSubjectSessionActivityRls as withWorkspaceSubjectRls,
  withSessionRlsActorContext,
  type SessionCommandActor,
} from "../src/index";
import { nestedPostgresSqlState } from "../src/persistence-errors";
import * as schema from "../src/schema";
import { listSessionEventSlices } from "../src/session-event-slices";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("agent-session-commands");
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
    accountName: "Agent commands",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Agent commands",
    subjectId: `subject-${suffix}`,
  });
  return access.workspaceGrants[0]!;
}

async function makeSession(
  grant: Awaited<ReturnType<typeof fixture>>,
  parentSessionId: string | null = null,
) {
  return await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
    ...(parentSessionId ? { parentSessionId } : {}),
  });
}

async function submit(
  grant: Awaited<ReturnType<typeof fixture>>,
  sessionId: string,
  text: string,
  delivery: "send" | "steer" = "send",
  personalConnectionDelegations: McpPersonalConnectionDelegation[] = [],
) {
  await seedSenderConnections(
    shared.admin,
    { accountId: grant.accountId, workspaceId: grant.workspaceId! },
    personalConnectionDelegations,
  );
  return await withWorkspaceSubjectRls(client.db, grant.workspaceId!, grant.subjectId, (db) =>
    db.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as typeof db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId,
        subjectId: grant.subjectId,
        actor: { type: "human", subjectId: grant.subjectId },
        operationKey: crypto.randomUUID(),
        delivery,
        text,
        resources: [],
        model: "scripted-model",
        reasoningEffort: "low",
        reasoningEffortFallback: "medium",
        source: "user",
        personalConnectionDelegations,
      }),
    ),
  );
}

async function activeAgent(
  grant: Awaited<ReturnType<typeof fixture>>,
  parentSessionId: string | null = null,
  personalConnectionDelegations: McpPersonalConnectionDelegation[] = [],
  origin: "human" | "service" = "human",
) {
  const session = await makeSession(grant, parentSessionId);
  if (origin === "service") {
    await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
      reasoningEffortFallback: "medium",
      createdEventPayload: {},
    });
  } else {
    await submit(grant, session.id, "agent is working", "send", personalConnectionDelegations);
  }
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`Caller was not claimed: ${claim.reason}`);
  const actor: Extract<SessionCommandActor, { type: "agent_attempt" }> = {
    type: "agent_attempt",
    sessionId: session.id,
    turnId: claim.turn.id,
    attemptId,
    executionGeneration: claim.turn.executionGeneration,
  };
  return { session, turn: claim.turn, attemptId, actor };
}

async function handOverAtModelStep(
  grant: Awaited<ReturnType<typeof fixture>>,
  sessionId: string,
  turn: { id: string; triggerEventId: string },
  attemptId: string,
) {
  // The settlement the worker writes when model-call admission finds a
  // waiting Steer at the next model step.
  return await applySessionTurnSettlement(client.db, grant.workspaceId!, {
    sessionId,
    turnId: turn.id,
    triggerEventId: turn.triggerEventId,
    attemptId,
    turnStatus: "superseded",
    sessionStatus: "queued",
    activeTurnId: null,
    requirePendingSteer: true,
    events: [
      { type: "turn.superseded", payload: { reason: "steer", atModelStep: true } },
      { type: "session.status.changed", payload: { status: "queued" } },
    ],
  });
}

async function wakeRow(workspaceId: string, sessionId: string) {
  return await withWorkspaceRls(client.db, workspaceId, async (db) => {
    const [row] = await db
      .select()
      .from(schema.sessionWorkflowWakeOutbox)
      .where(
        and(
          eq(schema.sessionWorkflowWakeOutbox.workspaceId, workspaceId),
          eq(schema.sessionWorkflowWakeOutbox.sessionId, sessionId),
        ),
      )
      .limit(1);
    return row ?? null;
  });
}

describe("attempt-fenced Agent session commands", () => {
  test.each([
    ["human", false],
    ["service", false],
    ["human", true],
    ["service", true],
  ] as const)(
    "same-attempt message and Steer keep one correctly ordered delivery (origin=%s, goal=%s)",
    async (origin, withGoal) => {
      const grant = await fixture();
      const caller = await activeAgent(grant, null, [], origin);
      const target = await makeSession(grant, caller.session.id);
      const workspaceId = grant.workspaceId!;
      if (withGoal) {
        await createSessionGoal(client.db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId: target.id,
          text: "Complete the current task",
          createdBy: "api",
        });
      }
      const message = await withWorkspaceRls(client.db, workspaceId, (db) =>
        db.transaction((tx) =>
          sendAgentMessageInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId,
            targetSessionId: target.id,
            actor: caller.actor,
            operationKey: crypto.randomUUID(),
            text: "Older helper request",
          }),
        ),
      );
      const steer = await withWorkspaceRls(client.db, workspaceId, (db) =>
        db.transaction((tx) =>
          steerAgentSessionInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId,
            targetSessionId: target.id,
            actor: caller.actor,
            operationKey: crypto.randomUUID(),
            instruction: "New helper direction",
          }),
        ),
      );
      const attemptId = crypto.randomUUID();
      const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId: target.id,
        workflowId: `session-${target.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (claim.action !== "claimed") throw new Error(`Not claimed: ${claim.reason}`);
      expect(claim.turn.initiatingHumanSubjectId).toBe(origin === "human" ? grant.subjectId : null);
      expect(claim.turn.goalSnapshot).toMatchObject({ state: withGoal ? "active" : "none" });
      const updates = await listSessionSystemUpdatesForTurn(
        client.db,
        workspaceId,
        target.id,
        claim.turn.id,
      );
      expect(updates.map((update) => update.id)).toEqual([message.updateId, steer.updateId]);
      expect(await listOutstandingSessionSystemUpdates(client.db, workspaceId, target.id)).toEqual(
        [],
      );
      const history = await getActiveSessionHistoryItems(client.db, workspaceId, target.id);
      expect(history).toHaveLength(1);
      expect(updates.every((update) => update.deliveredHistoryItemId === history[0]!.id)).toBe(
        true,
      );
      const modelText = JSON.stringify(history[0]!.item);
      expect(modelText.indexOf("Older helper request")).toBeGreaterThanOrEqual(0);
      expect(modelText.indexOf("New helper direction")).toBeGreaterThan(
        modelText.indexOf("Older helper request"),
      );
      const [event] = await withWorkspaceRls(client.db, workspaceId, (db) =>
        db
          .select({ payload: schema.sessionEvents.payload })
          .from(schema.sessionEvents)
          .where(
            and(
              eq(schema.sessionEvents.sessionId, target.id),
              eq(schema.sessionEvents.turnId, claim.turn.id),
              eq(schema.sessionEvents.type, "system.update.delivered"),
            ),
          ),
      );
      expect(event?.payload).toMatchObject({
        members: [{ id: message.updateId }, { id: steer.updateId }],
      });
      if (!withGoal) {
        await applySessionTurnSettlement(client.db, workspaceId, {
          sessionId: target.id,
          turnId: claim.turn.id,
          triggerEventId: claim.turn.triggerEventId,
          attemptId,
          turnStatus: "completed",
          sessionStatus: "idle",
          activeTurnId: null,
          events: [],
        });
        expect(
          await claimSessionWorkForAttempt(client.db, workspaceId, {
            sessionId: target.id,
            workflowId: `session-${target.id}`,
            workflowRunId: crypto.randomUUID(),
            attemptId: crypto.randomUUID(),
            dispatchId: crypto.randomUUID(),
            trigger: { kind: "next" },
          }),
        ).toEqual({ action: "unclaimed", reason: "no-work" });
      }
    },
  );

  test("Steer does not coalesce another caller's message with the same human and access", async () => {
    const grant = await fixture();
    const caller = await activeAgent(grant);
    const other = await activeAgent(grant);
    const target = await makeSession(grant, caller.session.id);
    const workspaceId = grant.workspaceId!;
    const message = await withWorkspaceRls(client.db, workspaceId, (db) =>
      db.transaction((tx) =>
        sendAgentMessageInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId,
          targetSessionId: target.id,
          actor: other.actor,
          operationKey: crypto.randomUUID(),
          text: "Separate caller request",
        }),
      ),
    );
    const steer = await withWorkspaceRls(client.db, workspaceId, (db) =>
      db.transaction((tx) =>
        steerAgentSessionInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId,
          targetSessionId: target.id,
          actor: caller.actor,
          operationKey: crypto.randomUUID(),
          instruction: "New direction",
        }),
      ),
    );
    const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: target.id,
      workflowId: `session-${target.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error(`Not claimed: ${claim.reason}`);
    expect(
      await listSessionSystemUpdatesForTurn(client.db, workspaceId, target.id, claim.turn.id),
    ).toMatchObject([{ id: steer.updateId }]);
    expect(
      await listOutstandingSessionSystemUpdates(client.db, workspaceId, target.id),
    ).toMatchObject([{ id: message.updateId, state: "pending" }]);
  });

  test("interleaved helper messages and a terminal result share one compatible parent turn", async () => {
    const grant = await fixture();
    const parent = await activeAgent(grant);
    const helpers = [
      await activeAgent(grant, parent.session.id),
      await activeAgent(grant, parent.session.id),
    ];
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: parent.session.id,
      turnId: parent.turn.id,
      triggerEventId: parent.turn.triggerEventId,
      attemptId: parent.attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });
    for (const [index, helper] of helpers.entries()) {
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        sendAgentMessageInTransaction(db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          targetSessionId: parent.session.id,
          actor: helper.actor,
          operationKey: crypto.randomUUID(),
          text: `Helper ${index + 1} update`,
        }),
      );
      if (index === 0) {
        // Model the real child-result outbox producer: copy the spawning
        // parent's frozen v2 value rather than creating a NULL-authority notice.
        const [causalTurn] = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
          db
            .select({ subscriptionAuthority: schema.sessionTurns.subscriptionAuthority })
            .from(schema.sessionTurns)
            .where(eq(schema.sessionTurns.id, parent.turn.id)),
        );
        await addSessionSystemUpdate(client.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: parent.session.id,
          kind: "child_terminal_result",
          classification: "success",
          sourceId: helper.session.id,
          dedupeKey: crypto.randomUUID(),
          summary: "Helper completed",
          subscriptionAuthority: causalTurn!.subscriptionAuthority,
          lineage: {
            parentSessionId: parent.session.id,
            parentTurnId: parent.turn.id,
            childSessionId: helper.session.id,
          },
          payload: {
            type: "child_terminal_result",
            childSessionId: helper.session.id,
            status: "idle",
          },
        });
      }
    }
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: parent.session.id,
      workflowId: `session-${parent.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error(`Not claimed: ${claim.reason}`);
    expect(claim.turn.initiatingHumanSubjectId).toBe(grant.subjectId);
    const updates = await listSessionSystemUpdatesForTurn(
      client.db,
      grant.workspaceId!,
      parent.session.id,
      claim.turn.id,
    );
    expect(updates.map((update) => update.kind)).toEqual([
      "agent_message",
      "child_terminal_result",
      "agent_message",
    ]);
    expect(new Set(updates.map((update) => update.deliveredHistoryItemId)).size).toBe(1);
    expect(updates[0]!.lineage.callerSessionId).toBe(helpers[0]!.session.id);
    expect(updates[2]!.lineage.callerSessionId).toBe(helpers[1]!.session.id);
    expect(
      await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, parent.session.id),
    ).toEqual([]);
  });

  test("model-setting receipt survives caller replacement without undoing a newer choice", async () => {
    const grant = await fixture();
    const workspaceId = grant.workspaceId!;
    const caller = await activeAgent(grant);
    const target = await makeSession(grant);
    const operationKey = crypto.randomUUID();
    const write = (
      actor: SessionCommandActor,
      key = operationKey,
      reasoningEffort: "high" | "low" = "high",
    ) =>
      withWorkspaceRls(client.db, workspaceId, (db) =>
        setSessionModelInTransaction(db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId: target.id,
          actor,
          operationKey: key,
          model: "scripted-model",
          reasoningEffort,
        }),
      );
    const first = await write(caller.actor);
    await write(caller.actor, crypto.randomUUID(), "low");
    await applySessionTurnSettlement(client.db, workspaceId, {
      sessionId: caller.session.id,
      turnId: caller.turn.id,
      triggerEventId: caller.turn.triggerEventId,
      attemptId: caller.attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });
    await expect(write(caller.actor)).rejects.toThrow("no longer owns");
    await submit(grant, caller.session.id, "continue after reconnect");
    const attemptId = crypto.randomUUID();
    const next = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: caller.session.id,
      workflowId: `session-${caller.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (next.action !== "claimed") throw new Error("replacement was not claimed");
    const actor = {
      ...caller.actor,
      turnId: next.turn.id,
      attemptId,
      executionGeneration: next.turn.executionGeneration,
    };
    expect(await write(actor)).toEqual({ ...first, replay: true });
    expect(await getSession(client.db, workspaceId, target.id)).toMatchObject({
      reasoningEffort: "low",
    });
    await expect(write(actor, operationKey, "low")).rejects.toThrow(
      "operation key was already used",
    );
  });

  test("a service-origin message cannot borrow the receiving session creator's human", async () => {
    const grant = await fixture();
    const sender = await makeSession(grant);
    await initializeSessionStartAtomically(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: sender.id,
      reasoningEffortFallback: "medium",
      createdEventPayload: {},
    });
    const attemptId = crypto.randomUUID();
    const source = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: sender.id,
      workflowId: `session-${sender.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (source.action !== "claimed") throw new Error("Service source was not claimed");
    expect(source.turn.initiatingHumanSubjectId).toBeNull();
    const target = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      parentSessionId: sender.id,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: grant.subjectId },
    });
    await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        sendAgentMessageInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          targetSessionId: target.id,
          actor: {
            type: "agent_attempt",
            sessionId: sender.id,
            turnId: source.turn.id,
            attemptId,
            executionGeneration: source.turn.executionGeneration,
          },
          operationKey: crypto.randomUUID(),
          text: "Service work",
        }),
      ),
    );
    const received = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: target.id,
      workflowId: `session-${target.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (received.action !== "claimed") throw new Error("Service message was not claimed");
    expect(received.turn.initiatingHumanSubjectId).toBeNull();
    expect(received.turn.initiator.kind).toBe("service");
  });
  test("ordinary messages retain the initiating human across two hops with no connections", async () => {
    const grant = await fixture();
    const sender = await activeAgent(grant);
    const first = await makeSession(grant, sender.session.id);
    const second = await makeSession(grant, sender.session.id);
    let actor = sender.actor;
    for (const target of [first, second]) {
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db.transaction((tx) =>
          sendAgentMessageInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            targetSessionId: target.id,
            actor,
            operationKey: crypto.randomUUID(),
            text: "Continue delegated work",
          }),
        ),
      );
      const attemptId = crypto.randomUUID();
      const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
        sessionId: target.id,
        workflowId: `session-${target.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (claim.action !== "claimed") throw new Error(`Not claimed: ${claim.reason}`);
      expect(claim.turn.initiatingHumanSubjectId).toBe(grant.subjectId);
      expect(claim.turn.initiator).toMatchObject({ kind: "subject", subjectId: grant.subjectId });
      expect(claim.turn.personalConnectionDelegations).toEqual([]);
      expect(claim.turn.initiatorContext.via).toContainEqual({
        kind: "agent",
        sessionId: actor.sessionId,
        turnId: actor.turnId,
        attemptId: actor.attemptId,
        executionGeneration: actor.executionGeneration,
      });
      actor = {
        type: "agent_attempt",
        sessionId: target.id,
        turnId: claim.turn.id,
        attemptId,
        executionGeneration: claim.turn.executionGeneration,
      };
    }
  });
  test("parent admission recheck preserves independent child control and goal pauses", async () => {
    const grant = await fixture();
    const parent = await makeSession(grant);
    const child = await makeSession(grant, parent.id);
    const workspaceId = grant.workspaceId!;
    await submit(grant, parent.id, "accepted parent work");
    await submit(grant, child.id, "accepted child work");
    const control = (sessionId: string, action: "pause" | "resume") =>
      withWorkspaceRls(client.db, workspaceId, (db) =>
        db.transaction((tx) =>
          mutateSessionControlInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId,
            sessionId,
            actor: { type: "human", subjectId: grant.subjectId },
            operationKey: crypto.randomUUID(),
            action,
          }),
        ),
      );
    const beforeHierarchyChange = await peekSessionWork(client.db, workspaceId, parent.id, true);
    if (beforeHierarchyChange.kind !== "runnable" || !beforeHierarchyChange.admissionFence)
      throw new Error("Missing pre-control fence");
    await control(child.id, "pause");
    expect(
      (
        await blockSessionWorkBeforeAttemptClaim(client.db, workspaceId, {
          accountId: grant.accountId,
          sessionId: parent.id,
          workflowId: `session-${parent.id}`,
          attemptId: crypto.randomUUID(),
          fence: beforeHierarchyChange.admissionFence,
          reason: "database_claim_rejected",
          sqlState: "42501",
        })
      ).action,
    ).toBe("stale");
    await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: parent.id,
      text: "explicitly paused objective",
      createdBy: "api",
    });
    await setSessionGoalStatus(client.db, workspaceId, parent.id, {
      status: "paused",
      rationale: "human decision pending",
    });
    const peek = await peekSessionWork(client.db, workspaceId, parent.id, true);
    if (peek.kind !== "runnable" || !peek.admissionFence) throw new Error("Missing fence");
    expect(
      (
        await blockSessionWorkBeforeAttemptClaim(client.db, workspaceId, {
          accountId: grant.accountId,
          sessionId: parent.id,
          workflowId: `session-${parent.id}`,
          attemptId: crypto.randomUUID(),
          fence: peek.admissionFence,
          reason: "database_claim_rejected",
          sqlState: "42501",
        })
      ).action,
    ).toBe("blocked");
    await control(parent.id, "resume");
    expect((await getSession(client.db, workspaceId, parent.id))?.admissionBlock).toBeNull();
    expect(
      await withWorkspaceRls(client.db, workspaceId, (db) =>
        evaluateSessionControl(db, workspaceId, child.id),
      ),
    ).toMatchObject({ state: "paused" });
    expect(await getSessionGoal(client.db, workspaceId, parent.id)).toMatchObject({
      status: "paused",
    });
  });

  test("agent messages preserve admission blocking; fresh Steer rechecks but receipt replay does not", async () => {
    const grant = await fixture();
    const caller = await activeAgent(grant);
    const target = await makeSession(grant, caller.session.id);
    await submit(grant, target.id, "accepted before admission denial");
    const workspaceId = grant.workspaceId!;
    const park = async () => {
      const peek = await peekSessionWork(client.db, workspaceId, target.id, true);
      if (peek.kind !== "runnable" || !peek.admissionFence) throw new Error("Missing fence");
      expect(
        (
          await blockSessionWorkBeforeAttemptClaim(client.db, workspaceId, {
            accountId: grant.accountId,
            sessionId: target.id,
            workflowId: `session-${target.id}`,
            attemptId: crypto.randomUUID(),
            fence: peek.admissionFence,
            reason: "personal_resource_grant_required",
            sqlState: "OG002",
          })
        ).action,
      ).toBe("blocked");
    };
    await park();
    const wakeBefore = await wakeRow(workspaceId, target.id);
    const message = await withWorkspaceRls(client.db, workspaceId, (db) =>
      db.transaction((tx) =>
        sendAgentMessageInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId,
          targetSessionId: target.id,
          actor: caller.actor,
          operationKey: crypto.randomUUID(),
          text: "durable while blocked",
        }),
      ),
    );
    expect(message.replay).toBe(false);
    expect(await wakeRow(workspaceId, target.id)).toEqual(wakeBefore);
    expect(await getSession(client.db, workspaceId, target.id)).toMatchObject({
      status: "requires_action",
      admissionBlock: { reason: "personal_resource_grant_required" },
    });
    expect(
      (await listOutstandingSessionSystemUpdates(client.db, workspaceId, target.id)).some(
        (update) => update.id === message.updateId,
      ),
    ).toBe(true);
    const operationKey = crypto.randomUUID();
    const steer = () =>
      withWorkspaceRls(client.db, workspaceId, (db) =>
        db.transaction((tx) =>
          steerAgentSessionInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId,
            targetSessionId: target.id,
            actor: caller.actor,
            operationKey,
            instruction: "explicit authorized recheck",
          }),
        ),
      );
    expect((await steer()).replay).toBe(false);
    expect((await getSession(client.db, workspaceId, target.id))?.admissionBlock).toBeNull();
    await park();
    const blocked = await getSession(client.db, workspaceId, target.id);
    const reblockedWake = await wakeRow(workspaceId, target.id);
    expect((await steer()).replay).toBe(true);
    expect((await getSession(client.db, workspaceId, target.id))?.admissionBlock).toEqual(
      blocked?.admissionBlock,
    );
    expect(await wakeRow(workspaceId, target.id)).toEqual(reblockedWake);
  });

  test("Agent Message and Steer freeze caller authority while queue disclosure stays public-safe", async () => {
    const grant = await fixture();
    const connectionId = crypto.randomUUID();
    const delegations: McpPersonalConnectionDelegation[] = [
      {
        serverId: "linear",
        connectionId,
        ownerSubjectId: grant.subjectId,
        providerDomain: "linear.app",
        kind: "oauth2",
      },
    ];
    const caller = await activeAgent(grant, null, delegations);

    const messageTarget = await makeSession(grant, caller.session.id);
    const messageOperationKey = crypto.randomUUID();
    const message = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        sendAgentMessageInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          targetSessionId: messageTarget.id,
          actor: caller.actor,
          operationKey: messageOperationKey,
          text: "Use my delegated Linear connection",
        }),
      ),
    );
    const messageReplay = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        sendAgentMessageInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          targetSessionId: messageTarget.id,
          actor: caller.actor,
          operationKey: messageOperationKey,
          text: "Use my delegated Linear connection",
        }),
      ),
    );
    expect(messageReplay).toMatchObject({ replay: true, updateId: message.updateId });

    const steerTarget = await makeSession(grant, caller.session.id);
    const steerOperationKey = crypto.randomUUID();
    const steer = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        steerAgentSessionInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          targetSessionId: steerTarget.id,
          actor: caller.actor,
          operationKey: steerOperationKey,
          instruction: "Continue with my delegated Linear connection",
        }),
      ),
    );
    const steerReplay = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        steerAgentSessionInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          targetSessionId: steerTarget.id,
          actor: caller.actor,
          operationKey: steerOperationKey,
          instruction: "Continue with my delegated Linear connection",
        }),
      ),
    );
    expect(steerReplay).toMatchObject({ replay: true, updateId: steer.updateId });

    const stored = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({
          id: schema.sessionSystemUpdates.id,
          personalConnectionDelegations: schema.sessionSystemUpdates.personalConnectionDelegations,
        })
        .from(schema.sessionSystemUpdates)
        .where(
          and(
            eq(schema.sessionSystemUpdates.workspaceId, grant.workspaceId!),
            eq(schema.sessionSystemUpdates.sourceId, caller.session.id),
          ),
        )
        .orderBy(asc(schema.sessionSystemUpdates.createdAt), asc(schema.sessionSystemUpdates.id)),
    );
    expect(stored).toEqual([
      { id: message.updateId, personalConnectionDelegations: delegations },
      { id: steer.updateId, personalConnectionDelegations: delegations },
    ]);

    const messageAttemptId = crypto.randomUUID();
    const messageClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: messageTarget.id,
      workflowId: `session-${messageTarget.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: messageAttemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (messageClaim.action !== "claimed") throw new Error("Agent message was not claimed");
    expect(messageClaim.turn.personalConnectionDelegations).toEqual(delegations);

    const snapshot = await getSessionQueueSnapshot(client.db, grant.workspaceId!, messageTarget.id);
    expect(snapshot?.activePersonalConnections).toEqual([
      { serverId: "linear", providerDomain: "linear.app" },
    ]);
    const publicProjection = JSON.stringify(snapshot);
    expect(publicProjection).not.toContain(connectionId);
    expect(publicProjection).not.toContain(grant.subjectId);
  });

  test("the owner's internal-update turn spawns witnessed children only for its own human", async () => {
    const grant = await fixture();
    const parent = await activeAgent(grant);
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: parent.session.id,
      turnId: parent.turn.id,
      triggerEventId: parent.turn.triggerEventId,
      attemptId: parent.attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });
    const update = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: parent.session.id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: crypto.randomUUID(),
      dedupeKey: `service-turn-child:${crypto.randomUUID()}`,
      summary: "Child completed",
      payload: {
        type: "child_terminal_result",
        childSessionId: crypto.randomUUID(),
        status: "idle",
      },
      lineage: {
        parentSessionId: parent.session.id,
        parentTurnId: parent.turn.id,
        childSessionId: crypto.randomUUID(),
      },
    });
    if (!update.added) throw new Error(`child result was not added: ${update.reason}`);
    const attemptId = crypto.randomUUID();
    const serviceClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: parent.session.id,
      workflowId: `session-${parent.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (serviceClaim.action !== "claimed") throw new Error("internal update was not claimed");
    expect(serviceClaim.turn.initiator).toMatchObject({
      kind: "service",
      subjectId: "internal-update",
    });
    expect(serviceClaim.turn.initiatingHumanSubjectId).toBe(grant.subjectId);
    const actor: Extract<SessionCommandActor, { type: "agent_attempt" }> = {
      type: "agent_attempt",
      sessionId: parent.session.id,
      turnId: serviceClaim.turn.id,
      attemptId,
      executionGeneration: serviceClaim.turn.executionGeneration,
    };
    // Production shape: the worker bearer's subject plus the attempt's
    // verified initiating human, as the API installs them.
    const spawn = (initiatingHumanSubjectId: string) =>
      withSessionRlsActorContext(
        { subjectId: "worker:first-party-mcp", initiatingHumanSubjectId },
        () =>
          createSession(client.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            initialMessage: "service-turn child",
            resources: [],
            metadata: {},
            model: "scripted-model",
            reasoningEffort: "medium" as const,
            latencyMode: "standard" as const,
            sandboxBackend: "none",
            parentSessionId: parent.session.id,
            createdByActor: actor,
            subjectId: "worker:first-party-mcp",
          }),
      );
    const child = await spawn(grant.subjectId);
    const [witness] = await shared.admin`select agent_creation_attempt_id,created_by_kind,
      created_by_subject_id from sessions where id=${child.id}`;
    expect(witness).toMatchObject({
      agent_creation_attempt_id: attemptId,
      created_by_kind: "service",
      created_by_subject_id: "internal-update",
    });
    let failure: unknown;
    try {
      await spawn(`subject-other-${crypto.randomUUID()}`);
    } catch (error) {
      failure = error;
    }
    expect(nestedPostgresSqlState(failure)).toBe("42501");
  });

  test("child completion keeps the exact spawning parent-turn authority after the parent moves on", async () => {
    const grant = await fixture();
    const spawningDelegations: McpPersonalConnectionDelegation[] = [
      {
        serverId: "linear",
        connectionId: crypto.randomUUID(),
        ownerSubjectId: grant.subjectId,
        providerDomain: "linear.app",
        kind: "oauth2",
      },
    ];
    const parent = await activeAgent(grant, null, spawningDelegations);
    const child = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "child initial work",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      parentSessionId: parent.session.id,
      createdByActor: parent.actor,
      personalConnectionDelegations: spawningDelegations,
    });
    // This internal create carries no request claims at all (no subject and
    // no agent-attempt RLS actor), so it keeps the ordinary insert path. Its
    // MCP lineage remains valid, but it has no machine-tree creation witness.
    // Real agent requests (including the owner's service-initiated turns)
    // carry the attempt's initiating human and take the atomic seam; see the
    // service-turn witness test above.
    const [machineWitness] = await shared.admin`select agent_creation_attempt_id
      from sessions where id=${child.id}`;
    expect(machineWitness!.agent_creation_attempt_id).toBeNull();

    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: parent.session.id,
      turnId: parent.turn.id,
      triggerEventId: parent.turn.triggerEventId,
      attemptId: parent.attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });
    const laterDelegations: McpPersonalConnectionDelegation[] = [
      {
        serverId: "github",
        connectionId: crypto.randomUUID(),
        ownerSubjectId: grant.subjectId,
        providerDomain: "github.com",
        kind: "oauth2",
      },
    ];
    await submit(grant, parent.session.id, "later unrelated parent work", "send", laterDelegations);
    const laterParentClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: parent.session.id,
      workflowId: `session-${parent.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (laterParentClaim.action !== "claimed") throw new Error("later parent turn was not claimed");
    expect(laterParentClaim.turn.personalConnectionDelegations).toEqual(laterDelegations);

    await submit(grant, child.id, "child work that fails");
    const childAttemptId = crypto.randomUUID();
    const childClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: child.id,
      workflowId: `session-${child.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: childAttemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (childClaim.action !== "claimed") throw new Error("child turn was not claimed");
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: child.id,
      turnId: childClaim.turn.id,
      triggerEventId: childClaim.turn.triggerEventId,
      attemptId: childAttemptId,
      turnStatus: "failed",
      sessionStatus: "failed",
      activeTurnId: null,
      events: [{ type: "turn.failed", payload: { error: "expected test failure" } }],
    });

    const [outbox] = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({
          lineage: schema.sessionSystemUpdateOutbox.lineage,
          personalConnectionDelegations:
            schema.sessionSystemUpdateOutbox.personalConnectionDelegations,
        })
        .from(schema.sessionSystemUpdateOutbox)
        .where(eq(schema.sessionSystemUpdateOutbox.sourceSessionId, child.id)),
    );
    expect(outbox?.personalConnectionDelegations).toEqual(spawningDelegations);
    expect(outbox?.lineage).toMatchObject({
      childSessionId: child.id,
      parentSessionId: parent.session.id,
      parentTurnId: parent.turn.id,
      turnId: childClaim.turn.id,
    });
  });

  test("a late child result wakes a settled no-goal parent and stays pending until claimed", async () => {
    const grant = await fixture();
    const parent = await makeSession(grant);
    await submit(grant, parent.id, "finish parent work");
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: parent.id,
      workflowId: `session-${parent.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("parent turn was not claimed");
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: parent.id,
      turnId: claim.turn.id,
      triggerEventId: claim.turn.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });
    const update = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: parent.id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: crypto.randomUUID(),
      dedupeKey: `late-child:${crypto.randomUUID()}`,
      summary: "Late child completed",
      payload: {
        type: "child_terminal_result",
        childSessionId: crypto.randomUUID(),
        status: "idle",
      },
    });
    if (update.reason === "session_cancelled") {
      throw new Error("settled parent was unexpectedly cancelled");
    }

    expect(update).toMatchObject({ added: true, shouldWake: true });
    expect(await getSession(client.db, grant.workspaceId!, parent.id)).toMatchObject({
      status: "queued",
      activeTurnId: null,
    });
    expect(
      await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, parent.id),
    ).toEqual([expect.objectContaining({ id: update.update.id, state: "pending" })]);
  });

  test("a child result still wakes an idle parent with an active goal", async () => {
    const grant = await fixture();
    const parent = await makeSession(grant);
    await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: parent.id,
      text: "active parent objective",
      createdBy: "api",
    });
    const update = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: parent.id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: crypto.randomUUID(),
      dedupeKey: `active-child:${crypto.randomUUID()}`,
      summary: "Active-goal child completed",
      payload: {
        type: "child_terminal_result",
        childSessionId: crypto.randomUUID(),
        status: "idle",
      },
    });
    expect(update).toMatchObject({ added: true, shouldWake: true });
  });

  test("paused and completed goals cannot be restarted by a child result", async () => {
    const grant = await fixture();
    for (const goalStatus of ["paused", "completed"] as const) {
      const parent = await makeSession(grant);
      await createSessionGoal(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: parent.id,
        text: `${goalStatus} parent objective`,
        createdBy: "api",
      });
      await setSessionGoalStatus(client.db, grant.workspaceId!, parent.id, {
        status: goalStatus,
        ...(goalStatus === "paused"
          ? { rationale: "wait for human direction" }
          : { evidence: "objective already complete" }),
      });
      const update = await addSessionSystemUpdate(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: parent.id,
        kind: "child_terminal_result",
        classification: "success",
        sourceId: crypto.randomUUID(),
        dedupeKey: `${goalStatus}-child:${crypto.randomUUID()}`,
        summary: "Late child completed",
        payload: {
          type: "child_terminal_result",
          childSessionId: crypto.randomUUID(),
          status: "idle",
        },
      });
      expect(update).toMatchObject({ added: true, shouldWake: false });
    }
  });

  test("a failed parent cannot be restarted by a child result", async () => {
    const grant = await fixture();
    const parent = await makeSession(grant);
    await submit(grant, parent.id, "parent turn that fails");
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: parent.id,
      workflowId: `session-${parent.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("parent turn was not claimed");
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: parent.id,
      turnId: claim.turn.id,
      triggerEventId: claim.turn.triggerEventId,
      attemptId,
      turnStatus: "failed",
      sessionStatus: "failed",
      activeTurnId: null,
      events: [{ type: "turn.failed", payload: { error: "expected parent failure" } }],
    });
    const update = await addSessionSystemUpdate(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId: parent.id,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: crypto.randomUUID(),
      dedupeKey: `failed-child:${crypto.randomUUID()}`,
      summary: "Late child completed",
      payload: {
        type: "child_terminal_result",
        childSessionId: crypto.randomUUID(),
        status: "idle",
      },
    });
    expect(update).toMatchObject({ added: true, shouldWake: false });
    expect(await getSession(client.db, grant.workspaceId!, parent.id)).toMatchObject({
      status: "failed",
      activeTurnId: null,
    });
  });

  test("message context is durable, audit-visible, and materialized only in canonical user history", async () => {
    const grant = await fixture();
    const session = await makeSession(grant);
    const instructions = "Current host context: record 42 is selected.";
    const submitted = await withWorkspaceSubjectRls(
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
            actor: { type: "human", subjectId: grant.subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "Use the selected record",
            modelContext: instructions,
            resources: [],
            model: "scripted-model",
            reasoningEffort: "low",
            reasoningEffortFallback: "medium",
            source: "user",
          }),
        ),
    );

    const [turn] = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({
          prompt: schema.sessionTurns.prompt,
          modelContext: schema.sessionTurns.modelContext,
        })
        .from(schema.sessionTurns)
        .where(eq(schema.sessionTurns.id, submitted.turnId)),
    );
    const [event] = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({ payload: schema.sessionEvents.payload })
        .from(schema.sessionEvents)
        .where(eq(schema.sessionEvents.id, submitted.acceptedEventId)),
    );

    expect(turn).toEqual({
      prompt: "Use the selected record",
      modelContext: instructions,
    });
    expect(event?.payload).toMatchObject({
      text: "Use the selected record",
      modelContext: instructions,
    });

    const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claim).toMatchObject({ action: "claimed", turn: { id: submitted.turnId } });
    if (claim.action !== "claimed") throw new Error(`turn was not claimed: ${claim.reason}`);
    expect(claim.turn).not.toHaveProperty("modelContext");

    const history = await getActiveSessionHistoryItems(client.db, grant.workspaceId!, session.id);
    expect(history).toHaveLength(1);
    expect(history[0]?.item).toMatchObject({
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: `${MODEL_CONTEXT_LABEL}\n${instructions}` },
        { type: "input_text", text: renderMessageSentAtForModel(claim.turn.createdAt) },
        { type: "input_text", text: "Use the selected record" },
      ],
    });
  });

  test("Agent Pause may target its parent with a durable receipt", async () => {
    const grant = await fixture();
    const parent = await makeSession(grant);
    const caller = await activeAgent(grant, parent.id);

    const paused = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: parent.id,
          actor: caller.actor,
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    expect(paused.control.state).toBe("paused");
    const rows = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({ id: schema.sessionCommandReceipts.id })
        .from(schema.sessionCommandReceipts)
        .where(eq(schema.sessionCommandReceipts.actorAttemptId, caller.attemptId)),
    );
    expect(rows).toHaveLength(1);
  });

  test("transactional Agent commands allow lateral and skipped-generation targets", async () => {
    const grant = await fixture();
    const parent = await makeSession(grant);
    const caller = await activeAgent(grant, parent.id);
    const sibling = await makeSession(grant, parent.id);
    const child = await makeSession(grant, caller.session.id);
    const grandchild = await makeSession(grant, child.id);

    const upstream = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        sendAgentMessageInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          targetSessionId: parent.id,
          actor: caller.actor,
          operationKey: crypto.randomUUID(),
          text: "direct parent update",
        }),
      ),
    );
    expect(upstream).toMatchObject({ replay: false });

    const lateral = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        sendAgentMessageInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          targetSessionId: sibling.id,
          actor: caller.actor,
          operationKey: crypto.randomUUID(),
          text: "lateral update",
        }),
      ),
    );
    expect(lateral).toMatchObject({ replay: false });

    const skipped = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        sendAgentMessageInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          targetSessionId: grandchild.id,
          actor: caller.actor,
          operationKey: crypto.randomUUID(),
          text: "skipped generation update",
        }),
      ),
    );
    expect(skipped).toMatchObject({ replay: false });

    const controlled = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: child.id,
          actor: caller.actor,
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    expect(controlled.control.state).toBe("paused");

    const pausedParent = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: parent.id,
          actor: caller.actor,
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    expect(pausedParent.control.state).toBe("paused");
  });

  test("Agent message stays pending under Pause and never becomes human queue work", async () => {
    const grant = await fixture();
    const caller = await activeAgent(grant);
    const target = await makeSession(grant, caller.session.id);
    await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: target.id,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    const delivered = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        sendAgentMessageInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          targetSessionId: target.id,
          actor: caller.actor,
          operationKey: crypto.randomUUID(),
          text: "important child information",
        }),
      ),
    );
    expect(delivered).toMatchObject({ effectiveState: "paused", wakeRevision: null });
    expect(
      await listOutstandingSessionSystemUpdates(client.db, grant.workspaceId!, target.id),
    ).toMatchObject([{ kind: "agent_message", state: "pending" }]);
    const queued = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({ id: schema.sessionTurns.id })
        .from(schema.sessionTurns)
        .where(
          and(
            eq(schema.sessionTurns.sessionId, target.id),
            eq(schema.sessionTurns.status, "queued"),
          ),
        ),
    );
    expect(queued).toHaveLength(0);
  });

  test("an interrupted caller cannot publish or counter-control another session", async () => {
    const grant = await fixture();
    const caller = await activeAgent(grant);
    const target = await makeSession(grant, caller.session.id);
    await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: caller.session.id,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    await expect(
      withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db.transaction((tx) =>
          mutateSessionControlInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            sessionId: target.id,
            actor: caller.actor,
            operationKey: crypto.randomUUID(),
            action: "resume",
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "CALLER_INTERRUPTED" });

    await expect(
      withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db.transaction((tx) =>
          sendAgentMessageInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            targetSessionId: target.id,
            actor: caller.actor,
            operationKey: crypto.randomUUID(),
            text: "late zombie result",
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "CALLER_INTERRUPTED" });

    const lateUpdates = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({ id: schema.sessionSystemUpdates.id })
        .from(schema.sessionSystemUpdates)
        .where(eq(schema.sessionSystemUpdates.sessionId, target.id)),
    );
    expect(lateUpdates).toHaveLength(0);
  });

  test("Agent Steer leaves the running attempt working with no visible human queue", async () => {
    const grant = await fixture();
    const caller = await activeAgent(grant);
    const target = await activeAgent(grant, caller.session.id);

    const steered = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        steerAgentSessionInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          targetSessionId: target.session.id,
          actor: caller.actor,
          operationKey: crypto.randomUUID(),
          instruction: "replace the active direction",
        }),
      ),
    );

    expect(steered.interruptionCount).toBe(0);
    expect(
      await getSessionQueueSnapshot(client.db, grant.workspaceId!, target.session.id),
    ).toMatchObject({ items: [], stoppingPreviousAttempt: false });
    expect(
      await hasPendingSteerForTurn(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: target.session.id,
        turnId: target.turn.id,
      }),
    ).toBe(true);
  });

  test("a committed Agent command replays after caller interruption while a new command is rejected", async () => {
    const grant = await fixture();
    const caller = await activeAgent(grant);
    const target = await makeSession(grant, caller.session.id);
    const operationKey = crypto.randomUUID();
    const invoke = (key: string, text: string) =>
      withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db.transaction((tx) =>
          sendAgentMessageInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            targetSessionId: target.id,
            actor: caller.actor,
            operationKey: key,
            text,
          }),
        ),
      );

    const original = await invoke(operationKey, "durable result");
    await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: caller.session.id,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );

    const replay = await invoke(operationKey, "durable result");
    expect(replay).toMatchObject({ replay: true, updateId: original.updateId });
    await expect(invoke(crypto.randomUUID(), "zombie result")).rejects.toMatchObject({
      code: "CALLER_INTERRUPTED",
    });
    expect(
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db
          .select({ id: schema.sessionSystemUpdates.id })
          .from(schema.sessionSystemUpdates)
          .where(eq(schema.sessionSystemUpdates.sessionId, target.id)),
      ),
    ).toHaveLength(1);
  });

  test("idle repeated Agent Steer keeps stale wake acknowledgements outstanding until one newest-direction claim", async () => {
    const grant = await fixture();
    const caller = await activeAgent(grant);
    const target = await makeSession(grant, caller.session.id);
    const steer = (instruction: string) =>
      withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db.transaction((tx) =>
          steerAgentSessionInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            targetSessionId: target.id,
            actor: caller.actor,
            operationKey: crypto.randomUUID(),
            instruction,
          }),
        ),
      );
    const acknowledge = (wakeRevision: number) =>
      markSessionWorkflowWakeDelivered(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: target.id,
        temporalWorkflowId: `session-${target.id}`,
        wakeRevision,
      });

    const first = await steer("first direction must be superseded");
    const firstWakeRevision = first.wakeRevision;
    if (firstWakeRevision === null) throw new Error("Agent Steer did not register a wake");
    expect(await acknowledge(firstWakeRevision)).toEqual({
      action: "pending_admission",
      blocker: "pending_agent_steer",
    });
    // An accepted Temporal signal whose response was lost can be delivered and
    // acknowledged again. Transport duplication still cannot consume DB work.
    expect(await acknowledge(firstWakeRevision)).toEqual({
      action: "pending_admission",
      blocker: "pending_agent_steer",
    });

    const newest = await steer("only this newest direction may run");
    const newestWakeRevision = newest.wakeRevision;
    if (newestWakeRevision === null) throw new Error("Newest Agent Steer did not register a wake");
    expect(newestWakeRevision).toBe(firstWakeRevision + 1);
    expect(await acknowledge(firstWakeRevision)).toEqual({
      action: "pending_admission",
      blocker: "pending_agent_steer",
    });
    expect(await wakeRow(grant.workspaceId!, target.id)).toMatchObject({
      wakeRevision: newestWakeRevision,
      deliveredRevision: 0,
    });

    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: target.id,
      workflowId: `session-${target.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("Newest Agent Steer was not claimed");
    expect(claimed.turn.source).toBe("system");
    expect(
      await listSessionSystemUpdatesForTurn(
        client.db,
        grant.workspaceId!,
        target.id,
        claimed.turn.id,
      ),
    ).toMatchObject([{ id: newest.updateId, kind: "agent_steer_instruction" }]);

    const updates = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({
          id: schema.sessionSystemUpdates.id,
          state: schema.sessionSystemUpdates.state,
          deliveredTurnId: schema.sessionSystemUpdates.deliveredTurnId,
        })
        .from(schema.sessionSystemUpdates)
        .where(eq(schema.sessionSystemUpdates.sessionId, target.id)),
    );
    expect(updates.find((update) => update.id === first.updateId)).toMatchObject({
      state: "superseded",
      deliveredTurnId: null,
    });
    expect(updates.find((update) => update.id === newest.updateId)).toMatchObject({
      state: "delivered",
      deliveredTurnId: claimed.turn.id,
    });

    const duplicateClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: target.id,
      workflowId: `session-${target.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(duplicateClaim).toEqual({ action: "unclaimed", reason: "no-work" });

    // Once the DB claim adopted the newest direction, an old sender may only
    // acknowledge its own revision; it cannot hide the newer wake.
    expect(await acknowledge(firstWakeRevision)).toEqual({ action: "acknowledged" });
    expect(await wakeRow(grant.workspaceId!, target.id)).toMatchObject({
      wakeRevision: newestWakeRevision,
      deliveredRevision: firstWakeRevision,
    });
    expect(await acknowledge(newestWakeRevision)).toEqual({ action: "acknowledged" });
    expect(await wakeRow(grant.workspaceId!, target.id)).toMatchObject({
      wakeRevision: newestWakeRevision,
      deliveredRevision: newestWakeRevision,
    });
    const systemTurns = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db
        .select({ id: schema.sessionTurns.id })
        .from(schema.sessionTurns)
        .where(
          and(
            eq(schema.sessionTurns.sessionId, target.id),
            eq(schema.sessionTurns.source, "system"),
          ),
        ),
    );
    expect(systemTurns).toEqual([{ id: claimed.turn.id }]);
  });

  test("Pause may acknowledge an Agent Steer wake only because Resume commits a fresh admission revision", async () => {
    const grant = await fixture();
    const caller = await activeAgent(grant);
    const target = await makeSession(grant, caller.session.id);
    const steered = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        steerAgentSessionInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          targetSessionId: target.id,
          actor: caller.actor,
          operationKey: crypto.randomUUID(),
          instruction: "preserve this direction across Pause and Resume",
        }),
      ),
    );
    const steeredWakeRevision = steered.wakeRevision;
    if (steeredWakeRevision === null) throw new Error("Agent Steer did not register a wake");
    const paused = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: target.id,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    expect(paused.control.state).toBe("paused");
    expect(
      await markSessionWorkflowWakeDelivered(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: target.id,
        temporalWorkflowId: `session-${target.id}`,
        wakeRevision: steeredWakeRevision,
      }),
    ).toEqual({ action: "acknowledged" });

    const resumed = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: target.id,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "resume",
        }),
      ),
    );
    expect(resumed.control.state).toBe("active");
    expect(resumed.wakeCount).toBe(1);
    const freshWake = await wakeRow(grant.workspaceId!, target.id);
    expect(freshWake).toMatchObject({
      wakeRevision: steeredWakeRevision + 1,
      deliveredRevision: steeredWakeRevision,
      reason: "session_resume",
    });
    expect(
      await markSessionWorkflowWakeDelivered(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: target.id,
        temporalWorkflowId: `session-${target.id}`,
        wakeRevision: freshWake!.wakeRevision,
      }),
    ).toEqual({ action: "pending_admission", blocker: "pending_agent_steer" });

    const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: target.id,
      workflowId: `session-${target.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("Resumed Agent Steer was not claimed");
    expect(
      await listSessionSystemUpdatesForTurn(
        client.db,
        grant.workspaceId!,
        target.id,
        claimed.turn.id,
      ),
    ).toMatchObject([{ id: steered.updateId, state: "delivered" }]);
    expect(
      await markSessionWorkflowWakeDelivered(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: target.id,
        temporalWorkflowId: `session-${target.id}`,
        wakeRevision: freshWake!.wakeRevision,
      }),
    ).toEqual({ action: "acknowledged" });
    expect(await wakeRow(grant.workspaceId!, target.id)).toMatchObject({
      wakeRevision: freshWake!.wakeRevision,
      deliveredRevision: freshWake!.wakeRevision,
    });
  });

  test("Agent Steer waits for the running turn's next model step then runs before an unchanged human queue", async () => {
    const grant = await fixture();
    const caller = await activeAgent(grant);
    const target = await makeSession(grant, caller.session.id);
    const first = await submit(grant, target.id, "currently running");
    const queued = await submit(grant, target.id, "human prompt must stay first in its queue");
    const targetAttemptId = crypto.randomUUID();
    const targetClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: target.id,
      workflowId: `session-${target.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: targetAttemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (targetClaim.action !== "claimed") throw new Error("Target was not claimed");
    expect(targetClaim.turn.id).toBe(first.turnId);
    const queuedOrder = async () =>
      await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db
          .select({ id: schema.sessionTurns.id })
          .from(schema.sessionTurns)
          .where(
            and(
              eq(schema.sessionTurns.sessionId, target.id),
              eq(schema.sessionTurns.status, "queued"),
            ),
          )
          .orderBy(asc(schema.sessionTurns.position)),
      );
    const beforeOrder = await queuedOrder();
    expect(beforeOrder.map((row) => row.id)).toEqual([queued.turnId]);

    const steered = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        steerAgentSessionInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          targetSessionId: target.id,
          actor: caller.actor,
          operationKey: crypto.randomUUID(),
          instruction: "inspect the new evidence before continuing",
        }),
      ),
    );
    if (steered.wakeRevision === null) throw new Error("Agent Steer did not register a wake");
    // The running attempt is not interrupted; it reads the Steer at its next
    // model-call admission.
    expect(steered.interruptionCount).toBe(0);
    expect(await getSessionQueueSnapshot(client.db, grant.workspaceId!, target.id)).toMatchObject({
      stoppingPreviousAttempt: false,
    });
    expect(
      await hasPendingSteerForTurn(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        sessionId: target.id,
        turnId: first.turnId,
      }),
    ).toBe(true);
    expect(
      await readRunningTurnSignals(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        attemptIds: [targetAttemptId],
      }),
    ).toEqual([{ attemptId: targetAttemptId, ended: false, mayHaveSteer: true }]);
    expect(await queuedOrder()).toEqual(beforeOrder);
    const internalClaimInput = {
      sessionId: target.id,
      workflowId: `session-${target.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" as const },
    };
    expect(
      await claimSessionWorkForAttempt(client.db, grant.workspaceId!, internalClaimInput),
    ).toMatchObject({ action: "unclaimed" });

    expect(
      await handOverAtModelStep(grant, target.id, targetClaim.turn, targetAttemptId),
    ).toMatchObject({ action: "settled" });
    expect((await getSessionTurn(client.db, grant.workspaceId!, first.turnId))?.status).toBe(
      "superseded",
    );
    const internalClaim = await claimSessionWorkForAttempt(
      client.db,
      grant.workspaceId!,
      internalClaimInput,
    );
    if (internalClaim.action !== "claimed") throw new Error("Agent Steer was not claimed");
    expect(internalClaim.turn.source).toBe("system");
    expect(
      await listSessionSystemUpdatesForTurn(
        client.db,
        grant.workspaceId!,
        target.id,
        internalClaim.turn.id,
      ),
    ).toMatchObject([{ id: steered.updateId, kind: "agent_steer_instruction" }]);
    await applySessionTurnSettlement(client.db, grant.workspaceId!, {
      sessionId: target.id,
      turnId: internalClaim.turn.id,
      triggerEventId: internalClaim.turn.triggerEventId,
      attemptId: internalClaimInput.attemptId,
      turnStatus: "completed",
      sessionStatus: "queued",
      activeTurnId: null,
      events: [],
    });
    const humanClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId: target.id,
      workflowId: `session-${target.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (humanClaim.action !== "claimed") throw new Error("Human queue did not resume");
    expect(humanClaim.turn.id).toBe(queued.turnId);
  });

  test.each([1, 2])(
    "%i human Steers claim ahead of an older pending Agent Steer and carry it as context",
    async (count) => {
      const grant = await fixture();
      const caller = await activeAgent(grant);
      const target = await makeSession(grant, caller.session.id);
      await submit(grant, target.id, "currently running");
      const targetAttemptId = crypto.randomUUID();
      const targetClaim = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
        sessionId: target.id,
        workflowId: `session-${target.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: targetAttemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (targetClaim.action !== "claimed") throw new Error("Target was not claimed");

      const agentSteer = await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
        db.transaction((tx) =>
          steerAgentSessionInTransaction(tx as unknown as typeof db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            targetSessionId: target.id,
            actor: caller.actor,
            operationKey: crypto.randomUUID(),
            instruction: "inspect the older agent direction",
          }),
        ),
      );
      let humanSteer = await submit(grant, target.id, "the human replacement direction", "steer");
      if (count === 2)
        humanSteer = await submit(grant, target.id, "the final human direction", "steer");

      const visiblePrompts = async () => {
        const options = {
          direction: "after" as const,
          includeTypes: ["user.message"] as const,
          limit: 8,
        };
        const page = await listSessionEventPage(client.db, grant.workspaceId!, target.id, {
          ...options,
          excludeUnclaimedHumanPrompts: true,
        });
        const slices = await listSessionEventSlices(
          client.db,
          grant.workspaceId!,
          target.id,
          options,
        );
        const search = await searchSessionMessagesForSubject(
          client.db,
          grant.workspaceId!,
          {
            sessionId: target.id,
            query: "human",
            limit: 8,
          },
          { subjectId: grant.subjectId },
        );
        return { page, slices, search };
      };
      if (count === 2) {
        const before = await visiblePrompts();
        expect(JSON.stringify(before.page.events)).not.toContain("the human replacement direction");
        expect(JSON.stringify(before.slices.events)).not.toContain(
          "the human replacement direction",
        );
        expect(before.search.matches).toHaveLength(0);
      }

      expect(
        await handOverAtModelStep(grant, target.id, targetClaim.turn, targetAttemptId),
      ).toMatchObject({ action: "settled" });

      const replacement = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
        sessionId: target.id,
        workflowId: `session-${target.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (replacement.action !== "claimed") throw new Error("Human Steer was not claimed");
      expect(replacement.turn.id).toBe(humanSteer.turnId);
      expect(replacement.turn.source).toBe("user");
      expect(
        await listSessionSystemUpdatesForTurn(
          client.db,
          grant.workspaceId!,
          target.id,
          replacement.turn.id,
        ),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: agentSteer.updateId,
            kind: "agent_steer_instruction",
          }),
        ]),
      );
      if (count === 2) {
        // Real admission events remain visible to all conversation readers,
        // including after compaction makes their model history inactive.
        for (const compacted of [false, true]) {
          if (compacted)
            await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
              db
                .update(schema.sessionHistoryItems)
                .set({ active: false })
                .where(
                  and(
                    eq(schema.sessionHistoryItems.workspaceId, grant.workspaceId!),
                    eq(schema.sessionHistoryItems.sessionId, target.id),
                  ),
                ),
            );
          const visible = await visiblePrompts();
          expect(JSON.stringify(visible.page.events)).toContain("the human replacement direction");
          expect(JSON.stringify(visible.slices.events)).toContain(
            "the human replacement direction",
          );
          expect(visible.search.matches).toHaveLength(2);
        }
        // Restore active flags for the existing exact history-order assertions.
        await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
          db
            .update(schema.sessionHistoryItems)
            .set({ active: true })
            .where(
              and(
                eq(schema.sessionHistoryItems.workspaceId, grant.workspaceId!),
                eq(schema.sessionHistoryItems.sessionId, target.id),
              ),
            ),
        );
        const items = await getActiveSessionHistoryItems(client.db, grant.workspaceId!, target.id);
        const history = JSON.stringify(items);
        expect(history.indexOf("the human replacement direction")).toBeLessThan(
          history.indexOf("the final human direction"),
        );
        expect(history.indexOf("the final human direction")).toBeLessThan(
          history.indexOf("inspect the older agent direction"),
        );
        expect(
          items.filter((item) =>
            JSON.stringify(item).includes("inspect the older agent direction"),
          ),
        ).toHaveLength(1);
        // Exercise the actual archive history purge: turns and readable
        // supersession receipts remain, but the history proof disappears.
        await applySessionTurnSettlement(client.db, grant.workspaceId!, {
          sessionId: target.id,
          turnId: replacement.turn.id,
          triggerEventId: replacement.turn.triggerEventId,
          attemptId: replacement.turn.activeAttemptId!,
          turnStatus: "completed",
          sessionStatus: "idle",
          activeTurnId: null,
          events: [],
        });
        await shared.admin`update sessions set content_archive_state='archived',
          content_archive_started_at=now(), content_archived_at=now(),
          content_archive=${shared.admin.json({ sha256: "a".repeat(64) })}
          where workspace_id=${grant.workspaceId!}::uuid and id=${target.id}::uuid`;
        await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
          db.execute(sql`
          select opengeni_private.purge_archived_session_content(
            ${grant.workspaceId!}::uuid, ${target.id}::uuid, 'session_history_items', 100)
        `),
        );
        const [remaining] = await shared.admin`select count(*)::int as n from session_history_items
          where workspace_id=${grant.workspaceId!}::uuid and session_id=${target.id}::uuid
          and turn_id<>${replacement.turn.id}::uuid`;
        expect(remaining!.n).toBe(0);
        const archived = await visiblePrompts();
        expect(JSON.stringify(archived.page.events)).toContain("the human replacement direction");
        expect(JSON.stringify(archived.slices.events)).toContain("the human replacement direction");
        expect(archived.search.matches).toHaveLength(2);
      }
    },
  );
});

describe("machine input after a terminal context compaction failure", () => {
  async function sendMessage(
    grant: Awaited<ReturnType<typeof fixture>>,
    caller: Awaited<ReturnType<typeof activeAgent>>,
    targetSessionId: string,
    text: string,
  ) {
    return await withWorkspaceRls(client.db, grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        sendAgentMessageInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          targetSessionId,
          actor: caller.actor,
          operationKey: crypto.randomUUID(),
          text,
        }),
      ),
    );
  }

  function deliver(
    grant: Awaited<ReturnType<typeof fixture>>,
    sessionId: string,
    wakeRevision: number,
  ) {
    return markSessionWorkflowWakeDelivered(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId,
      temporalWorkflowId: `session-${sessionId}`,
      wakeRevision,
    });
  }

  function claimNext(grant: Awaited<ReturnType<typeof fixture>>, sessionId: string) {
    return claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
  }

  function materialize(grant: Awaited<ReturnType<typeof fixture>>, sessionId: string) {
    return materializeGoalContinuation(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      sessionId,
      workflowId: `session-${sessionId}`,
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

  test("newer agent input wakes a goal session whose last turn failed compaction; held backlog rides along", async () => {
    const grant = await fixture();
    const workspaceId = grant.workspaceId!;
    // Staging shape: a coordinator parent with an active goal and a CI-watch
    // worker that keeps messaging it through session_queue_message.
    const watcher = await activeAgent(grant);
    const parent = await makeSession(grant, watcher.session.id);
    await createSessionGoal(client.db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: parent.id,
      text: "Keep main green",
      createdBy: "api",
    });
    const first = await sendMessage(grant, watcher, parent.id, "CI run 1 failed");
    const failingAttemptId = crypto.randomUUID();
    const failing = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: parent.id,
      workflowId: `session-${parent.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: failingAttemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (failing.action !== "claimed") throw new Error(`Not claimed: ${failing.reason}`);
    // Arrives while the failing attempt runs: never model-visible, pending at
    // the failure, so it saw only the unchanged history and stays held.
    const backlog = await sendMessage(grant, watcher, parent.id, "CI run 2 queued");
    await applySessionTurnSettlement(client.db, workspaceId, {
      sessionId: parent.id,
      turnId: failing.turn.id,
      triggerEventId: failing.turn.triggerEventId,
      attemptId: failingAttemptId,
      turnStatus: "failed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [
        {
          type: "turn.failed",
          payload: {
            error: "compaction summarization failed: provider timeout",
            code: "context_compaction_failed",
            retryable: false,
            recovery: "user_message",
            compacted: false,
          },
        },
      ],
    });
    expect(
      (
        await listSessionSystemUpdatesForTurn(client.db, workspaceId, parent.id, failing.turn.id)
      ).map((update) => update.id),
    ).toEqual([first.updateId]);

    // The held backlog alone neither starts inference nor keeps the wake
    // revision open: the dispatcher must not re-signal a closed workflow
    // forever for input the peek will never admit.
    expect(await peekSessionWork(client.db, workspaceId, parent.id)).toEqual({ kind: "idle" });
    expect(await claimNext(grant, parent.id)).toEqual({ action: "unclaimed", reason: "no-work" });
    expect(await materialize(grant, parent.id)).toMatchObject({ action: "none" });
    const heldWake = await wakeRow(workspaceId, parent.id);
    expect(await deliver(grant, parent.id, heldWake!.wakeRevision)).toEqual({
      action: "acknowledged",
    });

    // Genuinely new machine input is newer truth: it wakes the session once,
    // exactly as its sender's receipt promised.
    const newer = await sendMessage(grant, watcher, parent.id, "CI run 3 failed");
    expect(newer.wakeRevision).not.toBeNull();
    expect(await peekSessionWork(client.db, workspaceId, parent.id)).toEqual({ kind: "runnable" });
    expect(await deliver(grant, parent.id, newer.wakeRevision!)).toEqual({
      action: "pending_admission",
      blocker: "pending_machine_input",
    });
    expect(await materialize(grant, parent.id)).toMatchObject({ action: "queue" });
    expect(await settleSessionIdleWithParentOutbox(client.db, workspaceId, parent.id)).toEqual({
      action: "stale",
      episodeKey: null,
      events: [],
    });
    const retry = await claimNext(grant, parent.id);
    if (retry.action !== "claimed") throw new Error(`Newer input was not claimed: ${retry.reason}`);
    expect(
      (await listSessionSystemUpdatesForTurn(client.db, workspaceId, parent.id, retry.turn.id)).map(
        (update) => update.id,
      ),
    ).toEqual([backlog.updateId, newer.updateId]);
    expect(await listOutstandingSessionSystemUpdates(client.db, workspaceId, parent.id)).toEqual(
      [],
    );
    expect(await deliver(grant, parent.id, newer.wakeRevision!)).toEqual({
      action: "acknowledged",
    });
  });

  test("a repeated compaction failure holds input it already saw and wakes again only for newer input", async () => {
    const grant = await fixture();
    const workspaceId = grant.workspaceId!;
    const watcher = await activeAgent(grant);
    const parent = await makeSession(grant, watcher.session.id);
    async function failNext() {
      const attemptId = crypto.randomUUID();
      const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId: parent.id,
        workflowId: `session-${parent.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (claim.action !== "claimed") throw new Error(`Not claimed: ${claim.reason}`);
      await applySessionTurnSettlement(client.db, workspaceId, {
        sessionId: parent.id,
        turnId: claim.turn.id,
        triggerEventId: claim.turn.triggerEventId,
        attemptId,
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
      return claim.turn;
    }
    await sendMessage(grant, watcher, parent.id, "first");
    await failNext();
    await sendMessage(grant, watcher, parent.id, "second");
    await failNext();
    // No input newer than the latest failure: no autonomous retry loop.
    expect(await peekSessionWork(client.db, workspaceId, parent.id)).toEqual({ kind: "idle" });
    expect(await claimNext(grant, parent.id)).toEqual({ action: "unclaimed", reason: "no-work" });
    await sendMessage(grant, watcher, parent.id, "third");
    expect(await peekSessionWork(client.db, workspaceId, parent.id)).toEqual({ kind: "runnable" });
    expect(await claimNext(grant, parent.id)).toMatchObject({ action: "claimed" });
  });
});
