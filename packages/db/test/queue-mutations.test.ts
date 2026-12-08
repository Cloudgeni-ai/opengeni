import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ReasoningEffort, ResourceRef, ToolRef } from "@opengeni/contracts";
import { and, asc, eq, inArray } from "drizzle-orm";
import { readTurnExecutionPolicyV1, TurnExecutionPolicyV1 } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  addSessionSystemUpdate,
  applySessionTurnSettlement,
  appendSessionEvents,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  deleteSessionQueueItemInTransaction,
  editQueuedTurnInTransaction,
  enqueueSessionTurn,
  evaluateSessionControl,
  getComposerDraftInTransaction,
  getScheduledTargetSessionExecution,
  getSessionTurn,
  getSession,
  listSessions,
  listFloorSessions,
  getSessionQueueSnapshot,
  getSessionQueueMonitoringSummary,
  hasPendingSteerForTurn,
  listSessionTurns,
  markSessionAttemptQuiesced,
  moveQueuedTurnInTransaction,
  mutateSessionControlInTransaction,
  peekSessionWork,
  QueueCommandConflictError,
  saveComposerDraftInTransaction,
  setSessionModelInTransaction,
  SessionCommandIdempotencyError,
  SessionControlConflictError,
  settleSessionAttemptInterruptions,
  steerQueuedTurnInTransaction,
  submitHumanPromptInTransaction,
  withEffectiveComposerDraftPolicy,
  withWorkspaceSessionActivityRls as withWorkspaceRls,
  withWorkspaceSubjectSessionActivityRls as withWorkspaceSubjectRls,
} from "../src/index";
import * as schema from "../src/schema";
import {
  withEffectiveSessionPolicy,
  withSessionListModelPolicy,
} from "../src/session-execution-policy";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("queue-mutations");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

// Exercise both readers across the existing edit/delete/Steer/interruption cases.
async function readQueueWithMonitoringParity(...args: Parameters<typeof getSessionQueueSnapshot>) {
  const full = await getSessionQueueSnapshot(...args);
  const summary = await getSessionQueueMonitoringSummary(...args);
  expect(summary).toEqual(
    full
      ? {
          effectiveControl: full.effectiveControl,
          queuedTurns: full.items.length,
          pendingInputs: full.pendingInputs.length,
          stoppingPreviousAttempt: full.stoppingPreviousAttempt,
        }
      : null,
  );
  return full;
}

async function fixture(count = 3) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Queue commands",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Queue commands",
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
  const turns = await withWorkspaceRls(client.db, grant.workspaceId!, async (db) => {
    const rows =
      count === 0
        ? []
        : await db
            .insert(schema.sessionTurns)
            .values(
              Array.from({ length: count }, (_, index) => ({
                accountId: grant.accountId,
                workspaceId: grant.workspaceId!,
                sessionId: session.id,
                triggerEventId: crypto.randomUUID(),
                temporalWorkflowId: `session-${session.id}`,
                status: "queued",
                source: "user",
                promptRouting: "queued_for_execution",
                position: index + 1,
                prompt: `prompt ${index + 1}`,
                resources: index === 1 ? [{ kind: "file" as const, id: crypto.randomUUID() }] : [],
                tools: [],
                model: `model-${index + 1}`,
                reasoningEffort: index === 1 ? "high" : "low",
                sandboxBackend: "none",
                metadata: {},
              })),
            )
            .returning();
    await db
      .update(schema.sessions)
      .set({ queueVersion: 1, queueHeadPosition: 0, queueTailPosition: count, status: "queued" })
      .where(eq(schema.sessions.id, session.id));
    return rows;
  });
  const actor = { type: "human" as const, subjectId: grant.subjectId };
  return { grant, session, turns, actor };
}

async function storedOrder(workspaceId: string, sessionId: string) {
  return await withWorkspaceRls(client.db, workspaceId, (db) =>
    db
      .select({ id: schema.sessionTurns.id, position: schema.sessionTurns.position })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, workspaceId),
          eq(schema.sessionTurns.sessionId, sessionId),
          eq(schema.sessionTurns.status, "queued"),
        ),
      )
      .orderBy(asc(schema.sessionTurns.position)),
  );
}

test("queued support provenance gates previous workers without tainting later owner turns", async () => {
  const { grant, session, actor } = await fixture(0);
  const workspaceId = grant.workspaceId!;
  const scope = {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    subjectId: actor.subjectId,
  };
  const origin = { kind: "host_support" as const, id: "support-0123" };
  const control = (action: "pause" | "resume") =>
    withWorkspaceSubjectRls(client.db, workspaceId, actor.subjectId, (db) =>
      mutateSessionControlInTransaction(db, {
        ...scope,
        actor,
        action,
        operationKey: crypto.randomUUID(),
      }),
    );
  const submit = (text: string, hostSupportOrigin?: typeof origin) =>
    withWorkspaceSubjectRls(client.db, workspaceId, actor.subjectId, (db) =>
      submitHumanPromptInTransaction(db, {
        ...scope,
        actor: { ...actor, ...(hostSupportOrigin ? { hostSupportOrigin } : {}) },
        operationKey: crypto.randomUUID(),
        delivery: "send",
        text,
        resources: [],
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        reasoningEffortFallback: "medium",
        source: "user",
      }),
    );
  const claim = (hostSupportProtocol?: 1) =>
    claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
      ...(hostSupportProtocol ? { hostSupportProtocol } : {}),
    });
  await control("pause");
  const support = await submit("support input", origin);
  await control("resume");
  expect(
    (await storedEvents(workspaceId, [support.acceptedEventId]))[0]?.hostSupportOrigin,
  ).toEqual(origin);
  await expect(claim()).rejects.toMatchObject({
    details: expect.objectContaining({ sqlState: "55000" }),
  });
  const claimed = await claim(1);
  if (claimed.action !== "claimed") throw new Error(`expected support work: ${claimed.reason}`);
  expect(claimed.turn.initiatorContext.hostSupportOrigins).toEqual([origin]);
  const publicTurn = await getSessionTurn(client.db, workspaceId, claimed.turn.id);
  expect(publicTurn?.initiatorContext).not.toHaveProperty("hostSupportOrigins");
  await applySessionTurnSettlement(client.db, workspaceId, {
    sessionId: session.id,
    turnId: claimed.turn.id,
    triggerEventId: claimed.turn.triggerEventId,
    attemptId: claimed.turn.activeAttemptId!,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [],
  });
  await submit("a separate owner input");
  const owner = await claim();
  if (owner.action !== "claimed") throw new Error(`expected owner work: ${owner.reason}`);
  expect(owner.turn.initiatorContext).not.toHaveProperty("hostSupportOrigins");
});

async function storedEvents(workspaceId: string, eventIds: string[]) {
  return await withWorkspaceRls(client.db, workspaceId, (db) =>
    db
      .select({
        id: schema.sessionEvents.id,
        type: schema.sessionEvents.type,
        payload: schema.sessionEvents.payload,
        hostSupportOrigin: schema.sessionEvents.hostSupportOrigin,
      })
      .from(schema.sessionEvents)
      .where(inArray(schema.sessionEvents.id, eventIds)),
  );
}

describe("latest started session policy", () => {
  test("a child-result wake uses the submitted composer's model and reasoning", async () => {
    const value = await fixture(0);
    const workspaceId = value.grant.workspaceId!;
    const scope = {
      accountId: value.grant.accountId,
      workspaceId,
      sessionId: value.session.id,
      subjectId: value.grant.subjectId,
    };
    const desired = {
      model: "chosen-model",
      reasoningEffort: "high" as const,
      latencyMode: "standard" as const,
    };
    await withWorkspaceSubjectRls(client.db, workspaceId, value.grant.subjectId, async (db) => {
      const draft = await saveComposerDraftInTransaction(db, {
        ...scope,
        expectedRevision: 0,
        text: "use this model from now on",
        resources: [],
        ...desired,
      });
      await submitHumanPromptInTransaction(db, {
        ...scope,
        actor: value.actor,
        operationKey: crypto.randomUUID(),
        delivery: "send",
        expectedDraftRevision: draft.revision,
        text: draft.text,
        resources: [],
        reasoningEffortFallback: "medium",
        source: "user",
        ...desired,
      });
    });
    const claim = () =>
      claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId: value.session.id,
        workflowId: `session-${value.session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
    const first = await claim();
    if (first.action !== "claimed") throw new Error("composer turn was not claimed");
    expect(first.turn).toMatchObject(desired);
    await applySessionTurnSettlement(client.db, workspaceId, {
      sessionId: value.session.id,
      turnId: first.turn.id,
      triggerEventId: first.turn.triggerEventId,
      attemptId: first.turn.activeAttemptId!,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });
    const childSessionId = crypto.randomUUID();
    await addSessionSystemUpdate(client.db, {
      ...scope,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: childSessionId,
      dedupeKey: `child:${childSessionId}`,
      summary: "Child completed",
      payload: { type: "child_terminal_result", childSessionId, status: "idle" },
      lineage: {
        parentSessionId: value.session.id,
        parentTurnId: first.turn.id,
        childSessionId,
      },
    });
    const automatic = await claim();
    expect(automatic).toMatchObject({ action: "claimed", turn: { ...desired, source: "system" } });
  });

  for (const delivery of ["send", "steer"] as const) {
    test(`composer ${delivery} atomically saves future defaults without rewriting accepted work`, async () => {
      const value = await fixture(0);
      const workspaceId = value.grant.workspaceId!;
      const scope = {
        accountId: value.grant.accountId,
        workspaceId,
        sessionId: value.session.id,
        subjectId: value.grant.subjectId,
      };
      const submit = (override = {}) =>
        withWorkspaceSubjectRls(client.db, workspaceId, value.grant.subjectId, (db) =>
          submitHumanPromptInTransaction(db, {
            ...scope,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "follow up",
            resources: [],
            reasoningEffortFallback: "medium",
            source: "user",
            ...override,
          }),
        );
      const storedPolicy = async () =>
        (
          await shared.admin`select model, reasoning_effort as "reasoningEffort",
          latency_mode as "latencyMode" from sessions where id = ${value.session.id}`
        )[0];
      const original = {
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
      };
      const old = await submit({ model: "old-model", reasoningEffort: "low" });
      expect(await storedPolicy()).toEqual(original);
      const desired = {
        model: "new-model",
        reasoningEffort: "high" as const,
        latencyMode: "priority" as const,
      };
      const draft = await withWorkspaceSubjectRls(
        client.db,
        workspaceId,
        value.grant.subjectId,
        (db) =>
          saveComposerDraftInTransaction(db, {
            ...scope,
            expectedRevision: 0,
            text: "follow up",
            resources: [],
            ...desired,
          }),
      );
      // Merely choosing a model (autosaving) does not change the chat.
      expect(await storedPolicy()).toEqual(original);
      const request = {
        ...desired,
        delivery,
        operationKey: crypto.randomUUID(),
        expectedDraftRevision: draft.revision,
      };
      expect(await storedPolicy()).toEqual(original);

      const accepted = await submit(request);
      expect(accepted.draft).toMatchObject({ ...desired, text: "" });
      expect(await storedPolicy()).toEqual(desired);
      expect(await getSession(client.db, workspaceId, value.session.id)).toMatchObject(desired);
      expect(await storedEvents(workspaceId, accepted.eventIds)).toContainEqual(
        expect.objectContaining({
          type: "session.model_settings.updated",
          payload: expect.objectContaining({ ...desired, receiptId: accepted.receipt.id }),
        }),
      );
      // An older queued turn can start after the new choice, but cannot undo it.
      await appendSessionEvents(client.db, workspaceId, value.session.id, [
        { type: "turn.started", turnId: old.turnId, payload: {} },
      ]);
      expect(await getSession(client.db, workspaceId, value.session.id)).toMatchObject(desired);
      expect(await getSessionTurn(client.db, workspaceId, old.turnId)).toMatchObject({
        model: "old-model",
        reasoningEffort: "low",
      });
      expect(
        await getScheduledTargetSessionExecution(client.db, workspaceId, value.session.id),
      ).toMatchObject(desired);
      const inherited = await submit();
      expect(await getSessionTurn(client.db, workspaceId, inherited.turnId)).toMatchObject(desired);

      const later = { model: "later-choice", reasoningEffort: "low" as const };
      await withWorkspaceSubjectRls(client.db, workspaceId, value.grant.subjectId, (db) =>
        setSessionModelInTransaction(db, {
          ...scope,
          actor: value.actor,
          operationKey: crypto.randomUUID(),
          ...later,
        }),
      );
      expect(await submit(request)).toMatchObject({ replay: true, turnId: accepted.turnId });
      expect(await storedPolicy()).toMatchObject(later);
      expect(await getSessionTurn(client.db, workspaceId, accepted.turnId)).toMatchObject(desired);
    });
  }

  test("a Send that names no settings leaves the chat's defaults alone, whatever the saved draft holds", async () => {
    const value = await fixture(0);
    const workspaceId = value.grant.workspaceId!;
    const scope = {
      accountId: value.grant.accountId,
      workspaceId,
      sessionId: value.session.id,
      subjectId: value.grant.subjectId,
    };
    const storedPolicy = async () =>
      (
        await shared.admin`select model, reasoning_effort as "reasoningEffort",
        latency_mode as "latencyMode" from sessions where id = ${value.session.id}`
      )[0];
    const original = await storedPolicy();
    // Another device pinned a model in the draft; this one sends without one.
    const draft = await withWorkspaceSubjectRls(
      client.db,
      workspaceId,
      value.grant.subjectId,
      (db) =>
        saveComposerDraftInTransaction(db, {
          ...scope,
          expectedRevision: 0,
          text: "follow up",
          resources: [],
          model: "pinned-elsewhere",
          reasoningEffort: "high",
          latencyMode: "priority",
        }),
    );
    const accepted = await withWorkspaceSubjectRls(
      client.db,
      workspaceId,
      value.grant.subjectId,
      (db) =>
        submitHumanPromptInTransaction(db, {
          ...scope,
          actor: value.actor,
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "follow up",
          resources: [],
          reasoningEffortFallback: "medium",
          source: "user",
          expectedDraftRevision: draft.revision,
        }),
    );
    expect(accepted.draft).toMatchObject({ text: "" });
    expect(await storedPolicy()).toEqual(original);
    expect(await storedEvents(workspaceId, accepted.eventIds)).not.toContainEqual(
      expect.objectContaining({ type: "session.model_settings.updated" }),
    );
  });

  test("a draft without a pick follows the chat, so an agent's model switch survives the next Send", async () => {
    const value = await fixture(0);
    const workspaceId = value.grant.workspaceId!;
    const scope = {
      accountId: value.grant.accountId,
      workspaceId,
      sessionId: value.session.id,
      subjectId: value.grant.subjectId,
    };
    const save = (expectedRevision: number, text: string, pick = {}) =>
      withWorkspaceSubjectRls(client.db, workspaceId, value.grant.subjectId, (db) =>
        saveComposerDraftInTransaction(db, {
          ...scope,
          expectedRevision,
          text,
          resources: [],
          ...pick,
        }),
      );
    const submit = (expectedDraftRevision: number, text: string, pick = {}) =>
      withWorkspaceSubjectRls(client.db, workspaceId, value.grant.subjectId, (db) =>
        submitHumanPromptInTransaction(db, {
          ...scope,
          actor: value.actor,
          operationKey: crypto.randomUUID(),
          delivery: "send",
          expectedDraftRevision,
          text,
          resources: [],
          reasoningEffortFallback: "medium",
          source: "user",
          ...pick,
        }),
      );
    const read = () =>
      withWorkspaceSubjectRls(client.db, workspaceId, value.grant.subjectId, async (db) =>
        withEffectiveComposerDraftPolicy(db, await getComposerDraftInTransaction(db, scope)),
      );
    const storedModel = async () =>
      (await shared.admin`select model from sessions where id = ${value.session.id}`)[0]?.model;

    const typed = await save(0, "first");
    expect(typed).toMatchObject({ policyFollowsSession: true, model: "scripted-model" });
    const first = await submit(typed.revision, "first");
    expect(first.draft).toMatchObject({ policyFollowsSession: true, text: "" });
    // A Send that made no choice leaves the chat's settings alone.
    expect(
      (await storedEvents(workspaceId, first.eventIds)).map((event) => event.type),
    ).not.toContain("session.model_settings.updated");

    // The agent switches the chat's model while the person's draft is open.
    await withWorkspaceRls(client.db, workspaceId, (db) =>
      setSessionModelInTransaction(db, {
        accountId: value.grant.accountId,
        workspaceId,
        sessionId: value.session.id,
        actor: value.actor,
        operationKey: crypto.randomUUID(),
        model: "free-model",
        reasoningEffort: "medium",
      }),
    );
    expect(await read()).toMatchObject({ policyFollowsSession: true, model: "free-model" });
    const next = await save(first.draft!.revision, "second");
    expect(next).toMatchObject({ policyFollowsSession: true, model: "free-model" });
    // A Send that names a model runs that message on it, but a draft that made
    // no pick does not change the chat's settings, so the agent's switch stays.
    const named = await submit(next.revision, "second", { model: "scripted-model" });
    expect(await getSessionTurn(client.db, workspaceId, named.turnId)).toMatchObject({
      model: "scripted-model",
    });
    expect(await storedModel()).toBe("free-model");
    const second = await submit(named.draft!.revision, "second");
    expect(await getSessionTurn(client.db, workspaceId, second.turnId)).toMatchObject({
      model: "free-model",
    });
    expect(await storedModel()).toBe("free-model");

    // A person's pick still wins: it is saved as a pick and becomes the chat's model.
    const picked = await save(second.draft!.revision, "third", {
      model: "picked-model",
      reasoningEffort: "high",
      latencyMode: "standard",
    });
    expect(picked).toMatchObject({ policyFollowsSession: false, model: "picked-model" });
    await withWorkspaceRls(client.db, workspaceId, (db) =>
      setSessionModelInTransaction(db, {
        accountId: value.grant.accountId,
        workspaceId,
        sessionId: value.session.id,
        actor: value.actor,
        operationKey: crypto.randomUUID(),
        model: "free-model-2",
        reasoningEffort: "medium",
      }),
    );
    expect(await read()).toMatchObject({ policyFollowsSession: false, model: "picked-model" });
    const third = await submit(picked.revision, "third", {
      model: "picked-model",
      reasoningEffort: "high",
      latencyMode: "standard",
    });
    expect(await storedModel()).toBe("picked-model");
    expect(third.draft).toMatchObject({ policyFollowsSession: true, model: "picked-model" });
  });

  test("an explicit settings boundary survives older accepted turns starting later", async () => {
    const value = await fixture(0);
    const workspaceId = value.grant.workspaceId!;
    const submit = (override = {}) =>
      withWorkspaceSubjectRls(client.db, workspaceId, value.grant.subjectId, (db) =>
        submitHumanPromptInTransaction(db, {
          accountId: value.grant.accountId,
          workspaceId,
          sessionId: value.session.id,
          subjectId: value.grant.subjectId,
          actor: value.actor,
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "follow up",
          resources: [],
          reasoningEffortFallback: "medium",
          source: "user",
          ...override,
        }),
      );
    const old = await submit({ model: "old-model", reasoningEffort: "low" });
    const desired = { model: "new-model", reasoningEffort: "high", latencyMode: "standard" };
    await withWorkspaceRls(client.db, workspaceId, (db) =>
      setSessionModelInTransaction(db, {
        accountId: value.grant.accountId,
        workspaceId,
        sessionId: value.session.id,
        actor: value.actor,
        operationKey: crypto.randomUUID(),
        model: desired.model,
        reasoningEffort: "high",
      }),
    );
    // The projection may receive a row fetched before a concurrent settings
    // write. It must read stored defaults and the boundary in one snapshot.
    const [projected] = await withWorkspaceRls(client.db, workspaceId, (db) =>
      withEffectiveSessionPolicy(db, workspaceId, [value.session]),
    );
    expect(projected).toMatchObject(desired);
    await appendSessionEvents(client.db, workspaceId, value.session.id, [
      {
        type: "turn.started",
        turnId: old.turnId,
        payload: {},
      },
    ]);
    expect(await getSession(client.db, workspaceId, value.session.id)).toMatchObject(desired);
    const inherited = await submit();
    expect(await getSessionTurn(client.db, workspaceId, inherited.turnId)).toMatchObject(desired);
    expect(
      await getScheduledTargetSessionExecution(client.db, workspaceId, value.session.id),
    ).toMatchObject(desired);
    expect(await getSessionTurn(client.db, workspaceId, old.turnId)).toMatchObject({
      model: "old-model",
      reasoningEffort: "low",
    });
    // Approval resume replaces a turn's trigger, not its original admission.
    const [approval] = await appendSessionEvents(client.db, workspaceId, value.session.id, [
      { type: "user.approvalDecision", payload: { approved: true } },
    ]);
    await withWorkspaceRls(client.db, workspaceId, (db) =>
      db
        .update(schema.sessionTurns)
        .set({ triggerEventId: approval!.id })
        .where(eq(schema.sessionTurns.id, old.turnId)),
    );
    await appendSessionEvents(client.db, workspaceId, value.session.id, [
      { type: "turn.started", turnId: old.turnId, payload: {} },
    ]);
    expect(await getSession(client.db, workspaceId, value.session.id)).toMatchObject(desired);
    const [delivery] = await appendSessionEvents(client.db, workspaceId, value.session.id, [
      {
        type: "system.update.delivered",
        payload: {},
      },
    ]);
    const [automated] = await withWorkspaceRls(client.db, workspaceId, (db) =>
      db
        .insert(schema.sessionTurns)
        .values({
          accountId: value.grant.accountId,
          workspaceId,
          sessionId: value.session.id,
          triggerEventId: delivery!.id,
          temporalWorkflowId: `session-${value.session.id}`,
          status: "completed",
          source: "system",
          position: 100,
          prompt: "automated occurrence",
          model: "occurrence-only",
          reasoningEffort: "low",
          latencyMode: "standard",
          sandboxBackend: "none",
        })
        .returning(),
    );
    await appendSessionEvents(client.db, workspaceId, value.session.id, [
      {
        type: "turn.started",
        turnId: automated!.id,
        payload: {},
      },
    ]);
    expect(await getSession(client.db, workspaceId, value.session.id)).toMatchObject(desired);
    const explicit = { model: "later-choice", reasoningEffort: "medium", latencyMode: "priority" };
    const newer = await submit(explicit);
    // A newly accepted choice still does not change defaults before it starts.
    expect(await getSession(client.db, workspaceId, value.session.id)).toMatchObject(desired);
    await appendSessionEvents(client.db, workspaceId, value.session.id, [
      {
        type: "turn.started",
        turnId: newer.turnId,
        payload: {},
      },
    ]);
    expect(await getSession(client.db, workspaceId, value.session.id)).toMatchObject(explicit);
  });

  test("projects and inherits started policy, preserving explicit and queued policies", async () => {
    const value = await fixture(3);
    const workspaceId = value.grant.workspaceId!;
    const initial = { model: "scripted-model", reasoningEffort: "medium", latencyMode: "standard" };
    expect(await getSession(client.db, workspaceId, value.session.id)).toMatchObject(initial);
    const started = value.turns[0]!;
    await withWorkspaceRls(client.db, workspaceId, async (db) => {
      await db
        .update(schema.sessionTurns)
        .set({ reasoningEffort: "high", latencyMode: "priority" })
        .where(eq(schema.sessionTurns.id, started.id));
      // Admission failure / startedAt alone cannot replace turn.started truth.
      await db
        .update(schema.sessionTurns)
        .set({ startedAt: new Date(), status: "failed" })
        .where(eq(schema.sessionTurns.id, value.turns[2]!.id));
    });
    await appendSessionEvents(client.db, workspaceId, value.session.id, [
      {
        type: "turn.started",
        turnId: started.id,
        payload: {},
      },
    ]);
    const effective = { model: started.model, reasoningEffort: "high", latencyMode: "priority" };
    expect(await getSession(client.db, workspaceId, value.session.id)).toMatchObject(effective);
    expect(
      (await listSessions(client.db, workspaceId)).find((row) => row.id === value.session.id),
    ).toMatchObject(effective);
    expect(
      (await listFloorSessions(client.db, workspaceId)).find((row) => row.id === value.session.id),
    ).toMatchObject({ model: started.model });
    const submit = (override = {}) =>
      withWorkspaceSubjectRls(client.db, workspaceId, value.grant.subjectId, (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId,
            sessionId: value.session.id,
            subjectId: value.grant.subjectId,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "follow up",
            resources: [],
            reasoningEffortFallback: "medium",
            source: "user",
            ...override,
          }),
        ),
      );
    const inherited = await submit();
    expect(await getSessionTurn(client.db, workspaceId, inherited.turnId)).toMatchObject(effective);
    const explicit = { model: "explicit-model", reasoningEffort: "low", latencyMode: "standard" };
    const overridden = await submit(explicit);
    expect(await getSessionTurn(client.db, workspaceId, overridden.turnId)).toMatchObject(explicit);
    expect(await getSessionTurn(client.db, workspaceId, value.turns[1]!.id)).toMatchObject({
      model: value.turns[1]!.model,
    });
    expect(await getSession(client.db, workspaceId, value.session.id)).toMatchObject(effective);
    const stored = await withWorkspaceRls(client.db, workspaceId, (db) =>
      db.select().from(schema.sessions).where(eq(schema.sessions.id, value.session.id)),
    );
    expect(stored[0]).toMatchObject(initial);
  });
});

describe("an accepted Send moves the draft past the revision it went ahead from", () => {
  // A client keeps a Send that got no answer as the draft, naming the
  // revision the Send went ahead from. That write must fail once the Send
  // was accepted, or the sent text would come back as the draft.
  const setup = async () => {
    const value = await fixture(0);
    const workspaceId = value.grant.workspaceId!;
    const scope = {
      accountId: value.grant.accountId,
      workspaceId,
      sessionId: value.session.id,
      subjectId: value.grant.subjectId,
    };
    type ScopedDb = Parameters<typeof submitHumanPromptInTransaction>[0];
    const inRls = <T>(run: (db: ScopedDb) => Promise<T>) =>
      withWorkspaceSubjectRls(client.db, workspaceId, value.grant.subjectId, (db) =>
        db.transaction((tx) => run(tx as unknown as ScopedDb)),
      );
    return {
      save: (expectedRevision: number, text: string) =>
        inRls((db) =>
          saveComposerDraftInTransaction(db, { ...scope, expectedRevision, text, resources: [] }),
        ),
      submit: (expectedDraftRevision: number, text: string) =>
        inRls((db) =>
          submitHumanPromptInTransaction(db, {
            ...scope,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
            delivery: "send",
            expectedDraftRevision,
            text,
            resources: [],
            reasoningEffortFallback: "medium",
            source: "user",
          }),
        ),
      read: () => inRls((db) => getComposerDraftInTransaction(db, scope)),
    };
  };

  test("also when nothing was ever saved", async () => {
    const chat = await setup();
    expect(await chat.read()).toBeNull();
    const sent = await chat.submit(0, "sent before any save");
    expect(sent.draft).toMatchObject({ revision: 1, text: "" });
    await expect(chat.save(0, "sent before any save")).rejects.toMatchObject({
      code: "DRAFT_CHANGED",
    });
    expect(await chat.read()).toMatchObject({ revision: 1, text: "" });
  });

  test("a Send kept as the draft before it lands is cleared when it lands", async () => {
    const chat = await setup();
    expect(await chat.save(0, "kept while unconfirmed")).toMatchObject({ revision: 1 });
    // The Send itself went ahead from revision 0 and lands now.
    const sent = await chat.submit(0, "kept while unconfirmed");
    expect(sent.draft).toMatchObject({ revision: 2, text: "" });
    expect(await chat.read()).toMatchObject({ revision: 2, text: "" });
  });
});

describe("compact list model policy", () => {
  test("names the latest started turn's model unless a settings write is newer", async () => {
    const value = await fixture(0);
    const workspaceId = value.grant.workspaceId!;
    const listPolicy = async () => {
      const [projected] = await withWorkspaceRls(client.db, workspaceId, (db) =>
        withSessionListModelPolicy(db, workspaceId, [value.session]),
      );
      return { model: projected!.model, reasoningEffort: projected!.reasoningEffort };
    };
    const startTurn = async (model: string, reasoningEffort: ReasoningEffort) => {
      const accepted = await withWorkspaceSubjectRls(
        client.db,
        workspaceId,
        value.grant.subjectId,
        (db) =>
          submitHumanPromptInTransaction(db, {
            accountId: value.grant.accountId,
            workspaceId,
            sessionId: value.session.id,
            subjectId: value.grant.subjectId,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "follow up",
            resources: [],
            reasoningEffortFallback: "medium",
            source: "user",
            model,
            reasoningEffort,
          }),
      );
      await appendSessionEvents(client.db, workspaceId, value.session.id, [
        { type: "turn.started", turnId: accepted.turnId, payload: {} },
      ]);
    };

    // Nothing has run yet: the stored creation defaults.
    expect(await listPolicy()).toEqual({ model: "scripted-model", reasoningEffort: "medium" });

    await startTurn("composer-model", "max");
    expect(await listPolicy()).toEqual({ model: "composer-model", reasoningEffort: "max" });

    // An explicit settings change after that turn is the current model.
    await withWorkspaceRls(client.db, workspaceId, (db) =>
      setSessionModelInTransaction(db, {
        accountId: value.grant.accountId,
        workspaceId,
        sessionId: value.session.id,
        actor: value.actor,
        operationKey: crypto.randomUUID(),
        model: "settings-model",
        reasoningEffort: "low",
      }),
    );
    expect(await listPolicy()).toEqual({ model: "settings-model", reasoningEffort: "low" });
    expect(await getSession(client.db, workspaceId, value.session.id)).toMatchObject({
      model: "settings-model",
      reasoningEffort: "low",
    });

    await startTurn("next-model", "high");
    expect(await listPolicy()).toEqual({ model: "next-model", reasoningEffort: "high" });
    // Detail reads agree for ordinary human turns.
    expect(await getSession(client.db, workspaceId, value.session.id)).toMatchObject({
      model: "next-model",
      reasoningEffort: "high",
    });

    // Imported history carries start events without turn rows. The projection
    // probes only the latest start, so it falls back to the stored defaults
    // instead of scanning back for an older start that has a turn row.
    await appendSessionEvents(
      client.db,
      workspaceId,
      value.session.id,
      Array.from({ length: 50 }, () => ({
        type: "turn.started",
        turnId: crypto.randomUUID(),
        payload: {},
      })),
    );
    expect(await listPolicy()).toEqual({ model: "settings-model", reasoningEffort: "low" });
  });
});

describe("steer_or_send: the server chooses Steer or Send with the turn state", () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const submit = async (
    value: Fixture,
    delivery: "send" | "steer" | "steer_or_send",
    text: string,
    operationKey: string = crypto.randomUUID(),
    /** The request fingerprint the API derives from the request, delivery included. */
    boundaryRequestHash?: string,
  ) =>
    await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId: value.grant.workspaceId!,
            sessionId: value.session.id,
            subjectId: value.grant.subjectId,
            actor: value.actor,
            operationKey,
            ...(boundaryRequestHash ? { boundaryRequestHash } : {}),
            delivery,
            text,
            resources: [],
            model: "scripted-model",
            reasoningEffort: "medium",
            latencyMode: "standard",
            reasoningEffortFallback: "medium",
            source: "user",
          }),
        ),
    );
  const claimNext = async (value: Fixture) => {
    const claimed = await claimSessionWorkForAttempt(client.db, value.grant.workspaceId!, {
      sessionId: value.session.id,
      workflowId: `session-${value.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`nothing claimed: ${claimed.reason}`);
    return claimed.turn;
  };
  const acceptedPayload = async (value: Fixture, result: Awaited<ReturnType<typeof submit>>) =>
    (await storedEvents(value.grant.workspaceId!, [result.acceptedEventId]))[0]?.payload;
  const storedTurn = async (value: Fixture, turnId: string) =>
    (
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        db.select().from(schema.sessionTurns).where(eq(schema.sessionTurns.id, turnId)),
      )
    )[0]!;
  const pendingSteerFor = async (value: Fixture, turnId: string) =>
    await hasPendingSteerForTurn(client.db, {
      accountId: value.grant.accountId,
      workspaceId: value.grant.workspaceId!,
      sessionId: value.session.id,
      turnId,
    });
  /** A chat whose first message is accepted and claimed: its turn runs. */
  const runningChat = async () => {
    const value = await fixture(0);
    const first = await submit(value, "steer_or_send", "first message");
    expect(first.routing).toBe("accepted_for_execution");
    expect(await acceptedPayload(value, first)).toMatchObject({
      delivery: "send",
      routing: "accepted_for_execution",
    });
    const running = await claimNext(value);
    expect(running.id).toBe(first.turnId);
    return { value, running };
  };

  test("a follow-up sent while the turn runs reaches it, even from a sender that saw the chat idle", async () => {
    // The race: the turn started seconds ago, but the sender's copy of the
    // session still shows it idle. A client that chose from that copy sent a
    // plain Send, which waits behind the running turn and runs on its own.
    const stale = await runningChat();
    const staleSend = await submit(stale.value, "send", "short follow-up");
    expect(staleSend.routing).toBe("queued_for_execution");
    expect(await pendingSteerFor(stale.value, stale.running.id)).toBe(false);

    // With `steer_or_send` the server decides, under the turn's own locks.
    const { value, running } = await runningChat();
    const followUp = await submit(value, "steer_or_send", "short follow-up");
    expect(followUp.routing).toBe("accepted_for_steering");
    expect(await acceptedPayload(value, followUp)).toMatchObject({
      delivery: "steer",
      routing: "accepted_for_steering",
    });
    expect((await storedTurn(value, followUp.turnId)).metadata).toMatchObject({
      delivery: "steer",
      replacedTurnId: running.id,
      deferredUntilModelStep: true,
      interruptionCount: 0,
    });
    // The running turn keeps going and hands over at its next model step.
    expect(await pendingSteerFor(value, running.id)).toBe(true);
    const session = await getSession(client.db, value.grant.workspaceId!, value.session.id);
    expect(session).toMatchObject({ activeTurnId: running.id, status: "running" });
  });

  test("a follow-up to a turn that is just starting steers it once it starts", async () => {
    const value = await fixture(0);
    const first = await submit(value, "steer_or_send", "first message");
    expect(first.routing).toBe("accepted_for_execution");
    // Accepted, not yet claimed: no turn is current, but one is about to start.
    const followUp = await submit(value, "steer_or_send", "and also this");
    expect(followUp.routing).toBe("accepted_for_steering");
    expect(
      (await storedOrder(value.grant.workspaceId!, value.session.id)).map((row) => row.id),
    ).toEqual([first.turnId, followUp.turnId]);
    const another = await submit(value, "steer_or_send", "one more");
    expect(
      (await storedOrder(value.grant.workspaceId!, value.session.id)).map((row) => row.id),
    ).toEqual([first.turnId, followUp.turnId, another.turnId]);
    // The first message starts first and, finding the Steers pending, hands
    // over before its first model request; they are then read together.
    const started = await claimNext(value);
    expect(started.id).toBe(first.turnId);
    expect(await pendingSteerFor(value, started.id)).toBe(true);
  });

  test("with nothing running it starts a turn, including just after a turn finished", async () => {
    const { value, running } = await runningChat();
    await applySessionTurnSettlement(client.db, value.grant.workspaceId!, {
      sessionId: value.session.id,
      turnId: running.id,
      triggerEventId: running.triggerEventId,
      attemptId: running.activeAttemptId!,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });
    const next = await submit(value, "steer_or_send", "next question");
    expect(next.routing).toBe("accepted_for_execution");
    expect(await acceptedPayload(value, next)).toMatchObject({ delivery: "send" });
    expect((await storedTurn(value, next.turnId)).metadata).not.toHaveProperty("delivery");
  });

  test("a paused chat keeps it waiting, as a Send, and is not resumed", async () => {
    const value = await fixture(0);
    await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId!,
          sessionId: value.session.id,
          actor: value.actor,
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    const waiting = await submit(value, "steer_or_send", "for later");
    expect(waiting.routing).toBe("queued_for_execution");
    expect(waiting.workspaceControlEventId).toBeNull();
    expect(await acceptedPayload(value, waiting)).toMatchObject({ delivery: "send" });
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        evaluateSessionControl(db, value.grant.workspaceId!, value.session.id),
      ),
    ).toMatchObject({ state: "paused" });
  });

  test("an exact retry replays the server's first decision, and another delivery is refused", async () => {
    const { value, running } = await runningChat();
    const operationKey = crypto.randomUUID();
    const fingerprint = (delivery: string) => `prompt-boundary-test:${delivery}:follow-up`;
    const steered = await submit(
      value,
      "steer_or_send",
      "follow-up",
      operationKey,
      fingerprint("steer_or_send"),
    );
    expect(steered).toMatchObject({ routing: "accepted_for_steering", replay: false });
    // The turn finishes before the uncertain client retries: the retry still
    // returns the original Steer instead of deciding again.
    await applySessionTurnSettlement(client.db, value.grant.workspaceId!, {
      sessionId: value.session.id,
      turnId: running.id,
      triggerEventId: running.triggerEventId,
      attemptId: running.activeAttemptId!,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });
    const retried = await submit(
      value,
      "steer_or_send",
      "follow-up",
      operationKey,
      fingerprint("steer_or_send"),
    );
    expect(retried).toMatchObject({
      routing: "accepted_for_steering",
      replay: true,
      turnId: steered.turnId,
      acceptedEventId: steered.acceptedEventId,
    });
    await expect(
      submit(value, "steer", "follow-up", operationKey, fingerprint("steer")),
    ).rejects.toBeInstanceOf(SessionCommandIdempotencyError);
    await expect(
      submit(value, "send", "follow-up", operationKey, fingerprint("send")),
    ).rejects.toBeInstanceOf(SessionCommandIdempotencyError);
  });
});

describe("canonical queue commands", () => {
  test("projects only prompts admitted to wait behind work into the visible queue", async () => {
    const value = await fixture(0);
    const submit = async (text: string, delivery: "send" | "steer") =>
      await withWorkspaceSubjectRls(
        client.db,
        value.grant.workspaceId!,
        value.grant.subjectId,
        (db) =>
          db.transaction((tx) =>
            submitHumanPromptInTransaction(tx as unknown as typeof db, {
              accountId: value.grant.accountId,
              workspaceId: value.grant.workspaceId!,
              sessionId: value.session.id,
              subjectId: value.grant.subjectId,
              actor: value.actor,
              operationKey: crypto.randomUUID(),
              delivery,
              text,
              resources: [],
              model: "scripted-model",
              reasoningEffort: "medium",
              latencyMode: "standard",
              reasoningEffortFallback: "medium",
              source: "user",
            }),
          ),
      );

    const direct = await submit("start now", "send");
    expect(direct.routing).toBe("accepted_for_execution");
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        db
          .select({ promptRouting: schema.sessionTurns.promptRouting })
          .from(schema.sessionTurns)
          .where(eq(schema.sessionTurns.id, direct.turnId)),
      ),
    ).toEqual([{ promptRouting: "accepted_for_execution" }]);
    expect(
      (await readQueueWithMonitoringParity(client.db, value.grant.workspaceId!, value.session.id))
        ?.items,
    ).toEqual([]);

    const waiting = await submit("run second", "send");
    expect(waiting.routing).toBe("queued_for_execution");
    expect(
      (
        await readQueueWithMonitoringParity(client.db, value.grant.workspaceId!, value.session.id)
      )?.items.map((turn) => turn.id),
    ).toEqual([waiting.turnId]);

    const steer = await submit("change direction", "steer");
    expect(steer.routing).toBe("accepted_for_steering");
    expect(
      (
        await readQueueWithMonitoringParity(client.db, value.grant.workspaceId!, value.session.id)
      )?.items.map((turn) => turn.id),
    ).toEqual([waiting.turnId]);
  });

  test("Move rewrites one authoritative order and an exact retry replays", async () => {
    const value = await fixture();
    const operationKey = crypto.randomUUID();
    const command = {
      accountId: value.grant.accountId,
      workspaceId: value.grant.workspaceId!,
      sessionId: value.session.id,
      turnId: value.turns[2]!.id,
      beforeTurnId: value.turns[0]!.id,
      expectedQueueVersion: 1,
      actor: value.actor,
      operationKey,
    };
    const moved = await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db.transaction((tx) => moveQueuedTurnInTransaction(tx as unknown as typeof db, command)),
    );
    expect(moved.queueVersion).toBe(2);
    expect(moved.eventIds).toHaveLength(1);
    expect(await storedEvents(value.grant.workspaceId!, moved.eventIds)).toEqual([
      expect.objectContaining({
        type: "session.queue.changed",
        payload: expect.objectContaining({ operation: "move", queueVersion: 2 }),
      }),
    ]);
    expect(moved.items.map((turn) => turn.id)).toEqual([
      value.turns[2]!.id,
      value.turns[0]!.id,
      value.turns[1]!.id,
    ]);
    expect(await storedOrder(value.grant.workspaceId!, value.session.id)).toEqual([
      { id: value.turns[2]!.id, position: 1 },
      { id: value.turns[0]!.id, position: 2 },
      { id: value.turns[1]!.id, position: 3 },
    ]);

    const replay = await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db.transaction((tx) => moveQueuedTurnInTransaction(tx as unknown as typeof db, command)),
    );
    expect(replay.replay).toBe(true);
    expect(replay.eventIds).toEqual([]);
    expect(replay.receipt.id).toBe(moved.receipt.id);
    await expect(
      withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        db.transaction((tx) =>
          moveQueuedTurnInTransaction(tx as unknown as typeof db, {
            ...command,
            beforeTurnId: null,
          }),
        ),
      ),
    ).rejects.toBeInstanceOf(SessionCommandIdempotencyError);
  });

  test("Delete fences only the target prompt version", async () => {
    const value = await fixture();
    await withWorkspaceRls(client.db, value.grant.workspaceId!, async (db) => {
      await db
        .update(schema.sessions)
        .set({ queueVersion: 9 })
        .where(eq(schema.sessions.id, value.session.id));
    });
    const deleted = await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        deleteSessionQueueItemInTransaction(tx as unknown as typeof db, {
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId!,
          sessionId: value.session.id,
          turnId: value.turns[1]!.id,
          expectedTurnVersion: value.turns[1]!.version,
          actor: value.actor,
          operationKey: crypto.randomUUID(),
        }),
      ),
    );
    expect(deleted.queueVersion).toBe(10);
    expect(deleted.eventIds).toHaveLength(1);
    expect(await storedEvents(value.grant.workspaceId!, deleted.eventIds)).toEqual([
      expect.objectContaining({
        type: "session.queue.changed",
        payload: expect.objectContaining({ operation: "delete", queueVersion: 10 }),
      }),
    ]);
    expect(deleted.items.map((turn) => turn.id)).toEqual([value.turns[0]!.id, value.turns[2]!.id]);
  });

  test("Edit checks one prompt out into a complete private draft atomically", async () => {
    const value = await fixture();
    const edited = await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db.transaction((tx) =>
          editQueuedTurnInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId: value.grant.workspaceId!,
            sessionId: value.session.id,
            turnId: value.turns[1]!.id,
            subjectId: value.grant.subjectId,
            expectedTurnVersion: value.turns[1]!.version,
            expectedDraftRevision: 0,
            replaceDraft: false,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
          }),
        ),
    );
    expect(edited.draft).toMatchObject({
      revision: 1,
      text: "prompt 2",
      resources: value.turns[1]!.resources,
      tools: value.turns[1]!.tools,
      model: "model-2",
      reasoningEffort: "high",
      latencyMode: "standard",
      sourceTurnId: value.turns[1]!.id,
      sourceTurnVersion: value.turns[1]!.version,
    });
    expect(edited.eventIds).toHaveLength(1);
    expect(await storedEvents(value.grant.workspaceId!, edited.eventIds)).toEqual([
      expect.objectContaining({
        type: "session.queue.changed",
        payload: expect.objectContaining({ operation: "edit", queueVersion: 2, draftRevision: 1 }),
      }),
    ]);
    const [withdrawn] = await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db
        .select({ status: schema.sessionTurns.status, reason: schema.sessionTurns.cancelReason })
        .from(schema.sessionTurns)
        .where(eq(schema.sessionTurns.id, value.turns[1]!.id)),
    );
    expect(withdrawn).toEqual({ status: "withdrawn_for_edit", reason: "withdrawn_for_edit" });
  });

  test("Edit cannot turn a queued once-bearing prompt into new work", async () => {
    const value = await fixture();
    const turn = value.turns[1]!;
    await withWorkspaceRls(client.db, value.grant.workspaceId!, async (db) => {
      await db
        .update(schema.sessionTurns)
        .set({
          personalResourceProtocolVersion: 1,
          personalResourceAttachmentSummary: {
            mode: "once",
            context: "user_private",
            resourceCount: 1,
            resourceKinds: ["variable_set"],
            sharedOutputWarningVersion: 1,
          },
        })
        .where(eq(schema.sessionTurns.id, turn.id));
    });

    await expect(
      withWorkspaceSubjectRls(client.db, value.grant.workspaceId!, value.grant.subjectId, (db) =>
        db.transaction((tx) =>
          editQueuedTurnInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId: value.grant.workspaceId!,
            sessionId: value.session.id,
            turnId: turn.id,
            subjectId: value.grant.subjectId,
            expectedTurnVersion: turn.version,
            expectedDraftRevision: 0,
            replaceDraft: false,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "ONCE_ATTACHMENT_IMMUTABLE" });
  });

  test("Edit then Send preserves source model context in full audit data and rejects an override", async () => {
    const value = await fixture();
    const sourceModelContext = "host-only record context: source-42";
    await withWorkspaceRls(client.db, value.grant.workspaceId!, async (db) => {
      await db
        .update(schema.sessionTurns)
        .set({ modelContext: sourceModelContext })
        .where(eq(schema.sessionTurns.id, value.turns[1]!.id));
    });
    const edited = await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db.transaction((tx) =>
          editQueuedTurnInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId: value.grant.workspaceId!,
            sessionId: value.session.id,
            turnId: value.turns[1]!.id,
            subjectId: value.grant.subjectId,
            expectedTurnVersion: value.turns[1]!.version,
            expectedDraftRevision: 0,
            replaceDraft: false,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
          }),
        ),
    );
    const savedEdit = await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db.transaction((tx) =>
          saveComposerDraftInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId: value.grant.workspaceId!,
            sessionId: value.session.id,
            subjectId: value.grant.subjectId,
            expectedRevision: edited.draft.revision,
            text: "edited prompt with replacement content",
            resources: [],
            model: "edited-model",
            reasoningEffort: "medium" as const,
            latencyMode: "standard" as const,
          }),
        ),
    );
    const command = {
      accountId: value.grant.accountId,
      workspaceId: value.grant.workspaceId!,
      sessionId: value.session.id,
      subjectId: value.grant.subjectId,
      actor: value.actor,
      operationKey: crypto.randomUUID(),
      delivery: "send" as const,
      expectedDraftRevision: savedEdit.revision,
      text: savedEdit.text,
      resources: savedEdit.resources as ResourceRef[],
      tools: savedEdit.tools as ToolRef[],
      model: savedEdit.model,
      reasoningEffort: savedEdit.reasoningEffort as ReasoningEffort,
      reasoningEffortFallback: "medium" as const,
      source: "user" as const,
      modelContext: "client must not replace source instructions",
    };
    const submitted = await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db.transaction((tx) => submitHumanPromptInTransaction(tx as unknown as typeof db, command)),
    );
    const [stored] = await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db
        .select({
          modelContext: schema.sessionTurns.modelContext,
          prompt: schema.sessionTurns.prompt,
        })
        .from(schema.sessionTurns)
        .where(eq(schema.sessionTurns.id, submitted.turnId)),
    );
    expect(stored).toEqual({
      modelContext: sourceModelContext,
      prompt: savedEdit.text,
    });

    const publicTurn = await getSessionTurn(client.db, value.grant.workspaceId!, submitted.turnId);
    expect(publicTurn).not.toHaveProperty("modelContext");
    const publicTurns = await listSessionTurns(
      client.db,
      value.grant.workspaceId!,
      value.session.id,
    );
    expect(publicTurns.find((turn) => turn.id === submitted.turnId)).not.toHaveProperty(
      "modelContext",
    );
    const queue = await readQueueWithMonitoringParity(
      client.db,
      value.grant.workspaceId!,
      value.session.id,
    );
    expect(queue?.items.find((turn) => turn.id === submitted.turnId)).not.toHaveProperty(
      "modelContext",
    );
    const events = await storedEvents(value.grant.workspaceId!, submitted.eventIds);
    expect(events.find((event) => event.type === "user.message")?.payload).toMatchObject({
      modelContext: sourceModelContext,
    });

    const replay = await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db.transaction((tx) => submitHumanPromptInTransaction(tx as unknown as typeof db, command)),
    );
    expect(replay).toMatchObject({ replay: true, turnId: submitted.turnId });
  });

  test("an edited source must still be the exact withdrawn revision, while direct Send keeps explicit instructions", async () => {
    const value = await fixture();
    const direct = await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId: value.grant.workspaceId!,
            sessionId: value.session.id,
            subjectId: value.grant.subjectId,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "direct prompt",
            modelContext: "direct explicit context",
            resources: [],
            reasoningEffortFallback: "medium",
            source: "user",
          }),
        ),
    );
    const [directStored] = await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db
        .select({ modelContext: schema.sessionTurns.modelContext })
        .from(schema.sessionTurns)
        .where(eq(schema.sessionTurns.id, direct.turnId)),
    );
    expect(directStored?.modelContext).toBe("direct explicit context");

    const edited = await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db.transaction((tx) =>
          editQueuedTurnInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId: value.grant.workspaceId!,
            sessionId: value.session.id,
            turnId: value.turns[1]!.id,
            subjectId: value.grant.subjectId,
            expectedTurnVersion: value.turns[1]!.version,
            expectedDraftRevision: 0,
            replaceDraft: false,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
          }),
        ),
    );
    await withWorkspaceRls(client.db, value.grant.workspaceId!, async (db) => {
      await db
        .update(schema.sessionTurns)
        .set({ status: "queued" })
        .where(eq(schema.sessionTurns.id, value.turns[1]!.id));
    });
    await expect(
      withWorkspaceSubjectRls(client.db, value.grant.workspaceId!, value.grant.subjectId, (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId: value.grant.workspaceId!,
            sessionId: value.session.id,
            subjectId: value.grant.subjectId,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
            delivery: "send",
            expectedDraftRevision: edited.draft.revision,
            text: edited.draft.text,
            resources: edited.draft.resources as ResourceRef[],
            model: edited.draft.model,
            reasoningEffort: edited.draft.reasoningEffort as ReasoningEffort,
            reasoningEffortFallback: "medium",
            source: "user",
            modelContext: "must be ignored",
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "EDIT_SOURCE_CHANGED" });
    const [draft] = await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db
          .select({ revision: schema.composerDrafts.revision })
          .from(schema.composerDrafts)
          .where(eq(schema.composerDrafts.sessionId, value.session.id)),
    );
    expect(draft?.revision).toBe(edited.draft.revision);
  });

  test("Edit never overwrites a dirty draft without exact replacement consent", async () => {
    const value = await fixture();
    await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db.insert(schema.composerDrafts).values({
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId!,
          sessionId: value.session.id,
          subjectId: value.grant.subjectId,
          revision: 4,
          text: "do not lose me",
          resources: [],
          tools: [],
          model: "model-draft",
          reasoningEffort: "low",
        }),
    );
    await expect(
      withWorkspaceSubjectRls(client.db, value.grant.workspaceId!, value.grant.subjectId, (db) =>
        db.transaction((tx) =>
          editQueuedTurnInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId: value.grant.workspaceId!,
            sessionId: value.session.id,
            turnId: value.turns[0]!.id,
            subjectId: value.grant.subjectId,
            expectedTurnVersion: value.turns[0]!.version,
            expectedDraftRevision: 4,
            replaceDraft: false,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
          }),
        ),
      ),
    ).rejects.toMatchObject({
      code: "DRAFT_NOT_EMPTY",
    } satisfies Partial<QueueCommandConflictError>);
  });

  test("row Steer preserves the prompt identity and blocks replacement claim behind a live owner", async () => {
    const value = await fixture();
    const attemptId = crypto.randomUUID();
    const runningTurn = await withWorkspaceRls(client.db, value.grant.workspaceId!, async (db) => {
      const [turn] = await db
        .insert(schema.sessionTurns)
        .values({
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId!,
          sessionId: value.session.id,
          triggerEventId: crypto.randomUUID(),
          temporalWorkflowId: `session-${value.session.id}`,
          status: "running",
          source: "user",
          position: 99,
          prompt: "current direction",
          resources: [],
          tools: [],
          model: "scripted-model",
          reasoningEffort: "low",
          latencyMode: "standard",
          sandboxBackend: "none",
          executionGeneration: 1,
          activeAttemptId: attemptId,
        })
        .returning();
      const [sessionAuthority] = await db
        .select({
          authorityEpoch: schema.sessions.authorityEpoch,
          authorityVisibility: schema.sessions.visibility,
          authorityOwnerOrganizationMembershipId: schema.sessions.ownerOrganizationMembershipId,
        })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, value.session.id));
      if (!sessionAuthority) throw new Error("Queue test session authority snapshot missing");
      await db
        .update(schema.sessions)
        .set({ activeTurnId: turn!.id, status: "running" })
        .where(eq(schema.sessions.id, value.session.id));
      await db.insert(schema.sessionTurnAttempts).values({
        id: attemptId,
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId!,
        sessionId: value.session.id,
        turnId: turn!.id,
        executionGeneration: 1,
        state: "running",
        temporalWorkflowId: `session-${value.session.id}`,
        temporalWorkflowRunId: `run-${attemptId}`,
        temporalActivityId: `activity-${attemptId}`,
        verifiedControlRevision: 0,
        authorityEpoch: sessionAuthority.authorityEpoch,
        authorityVisibility: sessionAuthority.authorityVisibility,
        authorityOwnerOrganizationMembershipId:
          sessionAuthority.authorityOwnerOrganizationMembershipId,
        mcpApprovalPolicies: {},
      });
      return turn!;
    });

    const target = value.turns[2]!;
    const steerRow = async (expectedTurnVersion: number, interrupt: boolean) =>
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        db.transaction((tx) =>
          steerQueuedTurnInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId: value.grant.workspaceId!,
            sessionId: value.session.id,
            turnId: target.id,
            expectedTurnVersion,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
            ...(interrupt ? { interrupt: true } : {}),
          }),
        ),
      );
    // An ordinary Steer waits for the live owner's next model step: no
    // interruption, the attempt keeps running, and the queue reports it.
    const waiting = await steerRow(target.version, false);
    expect(waiting.interruptionCount).toBe(0);
    expect(waiting.items.map((row) => row.id)).toEqual([
      target.id,
      value.turns[0]!.id,
      value.turns[1]!.id,
    ]);
    expect(waiting.items[0]).toMatchObject({
      id: target.id,
      version: target.version + 1,
      metadata: {
        delivery: "steer",
        replacedTurnId: runningTurn.id,
        replacedAttemptId: attemptId,
        interruptionCount: 0,
        deferredUntilModelStep: true,
      },
    });
    expect(
      await readQueueWithMonitoringParity(client.db, value.grant.workspaceId!, value.session.id),
    ).toMatchObject({
      stoppingPreviousAttempt: false,
    });
    const [noInterruption] = await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db
        .select()
        .from(schema.sessionAttemptInterruptions)
        .where(eq(schema.sessionAttemptInterruptions.attemptId, attemptId)),
    );
    expect(noInterruption).toBeUndefined();

    // "Send now" interrupts the live owner for the waiting Steer.
    const steered = await steerRow(target.version + 1, true);
    expect(steered.items[0]).toMatchObject({
      id: target.id,
      triggerEventId: target.triggerEventId,
      prompt: target.prompt,
      version: target.version + 2,
      metadata: {
        delivery: "steer",
        replacedTurnId: runningTurn.id,
        replacedAttemptId: attemptId,
        interruptionCount: 1,
      },
    });
    expect(steered.items[0]!.metadata).not.toHaveProperty("deferredUntilModelStep");
    expect(steered.interruptionCount).toBe(1);
    expect(steered.eventIds.length).toBeGreaterThan(0);
    const validSteerMetadata = steered.items[0]!.metadata;
    const setTargetMetadata = async (metadata: Record<string, unknown>) => {
      await withWorkspaceRls(client.db, value.grant.workspaceId!, async (db) => {
        await db
          .update(schema.sessionTurns)
          .set({ metadata })
          .where(eq(schema.sessionTurns.id, target.id));
      });
    };
    await setTargetMetadata({
      ...validSteerMetadata,
      replacedAttemptId: crypto.randomUUID(),
    });
    expect(
      await readQueueWithMonitoringParity(client.db, value.grant.workspaceId!, value.session.id),
    ).toMatchObject({ stoppingPreviousAttempt: true });
    await setTargetMetadata({
      ...validSteerMetadata,
      interruptionCount: 0,
    });
    expect(
      await readQueueWithMonitoringParity(client.db, value.grant.workspaceId!, value.session.id),
    ).toMatchObject({ stoppingPreviousAttempt: true });
    await setTargetMetadata(validSteerMetadata);
    const [superseded, interruption, session] = await withWorkspaceRls(
      client.db,
      value.grant.workspaceId!,
      async (db) => {
        const [turn] = await db
          .select()
          .from(schema.sessionTurns)
          .where(eq(schema.sessionTurns.id, runningTurn.id));
        const [request] = await db
          .select()
          .from(schema.sessionAttemptInterruptions)
          .where(eq(schema.sessionAttemptInterruptions.attemptId, attemptId));
        const [sessionRow] = await db
          .select()
          .from(schema.sessions)
          .where(eq(schema.sessions.id, value.session.id));
        return [turn!, request!, sessionRow!] as const;
      },
    );
    expect(superseded).toMatchObject({
      status: "running",
      activeAttemptId: attemptId,
      cancelReason: null,
    });
    expect(interruption).toMatchObject({ kind: "steer", state: "pending", attemptId });
    expect(session).toMatchObject({ activeTurnId: runningTurn.id, status: "running" });

    const replacementClaim = await claimSessionWorkForAttempt(client.db, value.grant.workspaceId!, {
      sessionId: value.session.id,
      workflowId: `session-${value.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(replacementClaim).toEqual({ action: "unclaimed", reason: "control-pending" });
    const lateCompletion = await applySessionTurnSettlement(client.db, value.grant.workspaceId!, {
      sessionId: value.session.id,
      turnId: runningTurn.id,
      triggerEventId: runningTurn.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { mustNotPublish: true } }],
    });
    expect(lateCompletion).toMatchObject({ action: "stale", events: [] });

    const settled = await settleSessionAttemptInterruptions(
      client.db,
      value.grant.workspaceId!,
      value.session.id,
      attemptId,
    );
    expect(settled).toMatchObject({
      action: "continue",
      attemptId,
      turnId: runningTurn.id,
      outcome: "superseded",
    });
    expect(settled.events.map((event) => event.type)).toEqual([
      "turn.superseded",
      "session.status.changed",
    ]);
    expect(await peekSessionWork(client.db, value.grant.workspaceId!, value.session.id)).toEqual({
      kind: "cancellation-wait",
      attemptId,
    });
    const claimBeforeQuiescence = await claimSessionWorkForAttempt(
      client.db,
      value.grant.workspaceId!,
      {
        sessionId: value.session.id,
        workflowId: `session-${value.session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      },
    );
    expect(claimBeforeQuiescence).toEqual({ action: "unclaimed", reason: "control-pending" });
    // The physical fence belongs to the session, not the replacement row. A
    // delete/reorder race must not let the next ordinary prompt start while the
    // predecessor activity is still stopping.
    await withWorkspaceRls(client.db, value.grant.workspaceId!, async (db) => {
      await db
        .update(schema.sessionTurns)
        .set({ status: "withdrawn_for_edit" })
        .where(eq(schema.sessionTurns.id, target.id));
    });
    expect(
      await readQueueWithMonitoringParity(client.db, value.grant.workspaceId!, value.session.id),
    ).toMatchObject({ stoppingPreviousAttempt: true });
    const claimAfterReplacementRemoval = await claimSessionWorkForAttempt(
      client.db,
      value.grant.workspaceId!,
      {
        sessionId: value.session.id,
        workflowId: `session-${value.session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      },
    );
    expect(claimAfterReplacementRemoval).toEqual({
      action: "unclaimed",
      reason: "control-pending",
    });
    await withWorkspaceRls(client.db, value.grant.workspaceId!, async (db) => {
      await db
        .update(schema.sessionTurns)
        .set({ status: "queued" })
        .where(eq(schema.sessionTurns.id, target.id));
    });
    const wakeBeforeQuiescence = await withWorkspaceRls(
      client.db,
      value.grant.workspaceId!,
      async (db) => {
        const [row] = await db
          .select({ wakeRevision: schema.sessionWorkflowWakeOutbox.wakeRevision })
          .from(schema.sessionWorkflowWakeOutbox)
          .where(eq(schema.sessionWorkflowWakeOutbox.sessionId, value.session.id));
        return row?.wakeRevision ?? 0;
      },
    );
    const [quiescenceEvents, concurrentReplay] = await Promise.all([
      markSessionAttemptQuiesced(client.db, {
        workspaceId: value.grant.workspaceId!,
        sessionId: value.session.id,
        attemptId,
        temporalWorkflowId: `session-${value.session.id}`,
      }),
      markSessionAttemptQuiesced(client.db, {
        workspaceId: value.grant.workspaceId!,
        sessionId: value.session.id,
        attemptId,
        temporalWorkflowId: `session-${value.session.id}`,
      }),
    ]);
    expect(concurrentReplay).toEqual(quiescenceEvents);
    const wakeAfterQuiescence = await withWorkspaceRls(
      client.db,
      value.grant.workspaceId!,
      async (db) => {
        const [row] = await db
          .select({ wakeRevision: schema.sessionWorkflowWakeOutbox.wakeRevision })
          .from(schema.sessionWorkflowWakeOutbox)
          .where(eq(schema.sessionWorkflowWakeOutbox.sessionId, value.session.id));
        return row?.wakeRevision ?? 0;
      },
    );
    expect(wakeAfterQuiescence).toBe(wakeBeforeQuiescence + 1);
    expect(
      await markSessionAttemptQuiesced(client.db, {
        workspaceId: value.grant.workspaceId!,
        sessionId: value.session.id,
        attemptId,
        temporalWorkflowId: `session-${value.session.id}`,
      }),
    ).toEqual(quiescenceEvents);
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, async (db) => {
        const [row] = await db
          .select({ wakeRevision: schema.sessionWorkflowWakeOutbox.wakeRevision })
          .from(schema.sessionWorkflowWakeOutbox)
          .where(eq(schema.sessionWorkflowWakeOutbox.sessionId, value.session.id));
        return row?.wakeRevision ?? 0;
      }),
    ).toBe(wakeAfterQuiescence);
    const nextAttemptId = crypto.randomUUID();
    const claimAfterSettlement = await claimSessionWorkForAttempt(
      client.db,
      value.grant.workspaceId!,
      {
        sessionId: value.session.id,
        workflowId: `session-${value.session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: nextAttemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      },
    );
    expect(claimAfterSettlement).toMatchObject({
      action: "claimed",
      turn: { id: target.id, triggerEventId: target.triggerEventId },
    });
    const [closedAttempt, settledInterruption] = await withWorkspaceRls(
      client.db,
      value.grant.workspaceId!,
      async (db) => {
        const [attempt] = await db
          .select()
          .from(schema.sessionTurnAttempts)
          .where(eq(schema.sessionTurnAttempts.id, attemptId));
        const [request] = await db
          .select()
          .from(schema.sessionAttemptInterruptions)
          .where(eq(schema.sessionAttemptInterruptions.attemptId, attemptId));
        return [attempt!, request!] as const;
      },
    );
    expect(closedAttempt).toMatchObject({ state: "closed", outcome: "superseded" });
    expect(settledInterruption).toMatchObject({ state: "settled" });
  });

  test("Send stays queued behind Pause, submits the exact draft, and replays", async () => {
    const value = await fixture();
    const paused = await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId!,
          sessionId: value.session.id,
          actor: value.actor,
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db.insert(schema.composerDrafts).values({
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId!,
          sessionId: value.session.id,
          subjectId: value.grant.subjectId,
          revision: 1,
          text: "resume from draft",
          resources: [],
          tools: [],
          model: "scripted-model",
          reasoningEffort: "low",
          // The person picked this policy, so the draft holds it instead of following the chat.
          policyFollowsSession: false,
        }),
    );
    const operationKey = crypto.randomUUID();
    const command = {
      accountId: value.grant.accountId,
      workspaceId: value.grant.workspaceId!,
      sessionId: value.session.id,
      subjectId: value.grant.subjectId,
      actor: value.actor,
      operationKey,
      delivery: "send" as const,
      controlEtag: paused.control.controlEtag,
      expectedDraftRevision: 1,
      text: "resume from draft",
      resources: [],
      tools: [],
      model: "scripted-model",
      reasoningEffort: "low" as const,
      latencyMode: "standard" as const,
      reasoningEffortFallback: "medium" as const,
      source: "user" as const,
    };
    const submitted = await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db.transaction((tx) => submitHumanPromptInTransaction(tx as unknown as typeof db, command)),
    );
    expect(submitted.replay).toBe(false);
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
        evaluateSessionControl(db, value.grant.workspaceId!, value.session.id),
      ),
    ).toMatchObject({ state: "paused" });
    expect(submitted).toMatchObject({
      routing: "queued_for_execution",
      workspaceControlEventId: null,
    });
    const drafts = await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db
          .select()
          .from(schema.composerDrafts)
          .where(eq(schema.composerDrafts.sessionId, value.session.id)),
    );
    expect(drafts).toMatchObject([
      {
        revision: 2,
        text: "",
        resources: [],
        model: "scripted-model",
        reasoningEffort: "low",
        latencyMode: "standard",
        sourceTurnId: null,
        sourceTurnVersion: null,
      },
    ]);
    expect(submitted.draft).toMatchObject(drafts[0]!);
    expect((await storedOrder(value.grant.workspaceId!, value.session.id)).at(-1)?.id).toBe(
      submitted.turnId,
    );
    const replay = await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db.transaction((tx) => submitHumanPromptInTransaction(tx as unknown as typeof db, command)),
    );
    expect(replay).toMatchObject({ replay: true, turnId: submitted.turnId, draft: drafts[0] });
  });

  for (const attachmentSource of ["chooser", "drop", "paste"] as const) {
    test(`Send admits and replays the ${attachmentSource} bare file draft as its canonical default mount`, async () => {
      const value = await fixture(1);
      const fileId = crypto.randomUUID();
      const bareResource = { kind: "file" as const, fileId };
      const canonicalResource = {
        ...bareResource,
        mountPath: `.opengeni/files/${fileId}`,
      };
      const draft = await withWorkspaceSubjectRls(
        client.db,
        value.grant.workspaceId!,
        value.grant.subjectId,
        (db) =>
          db.transaction((tx) =>
            saveComposerDraftInTransaction(tx as unknown as typeof db, {
              accountId: value.grant.accountId,
              workspaceId: value.grant.workspaceId!,
              sessionId: value.session.id,
              subjectId: value.grant.subjectId,
              expectedRevision: 0,
              text: `${attachmentSource} attachment`,
              resources: [bareResource],
              model: "scripted-model",
              reasoningEffort: "low",
              latencyMode: "standard",
            }),
          ),
      );
      expect(draft.resources).toEqual([canonicalResource]);

      const operationKey = crypto.randomUUID();
      const command = {
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId!,
        sessionId: value.session.id,
        subjectId: value.grant.subjectId,
        actor: value.actor,
        operationKey,
        delivery: "send" as const,
        expectedDraftRevision: draft.revision,
        text: draft.text,
        resources: [canonicalResource],
        model: "scripted-model",
        reasoningEffort: "low" as const,
        reasoningEffortFallback: "medium" as const,
        source: "user" as const,
      };
      const submitted = await withWorkspaceSubjectRls(
        client.db,
        value.grant.workspaceId!,
        value.grant.subjectId,
        (db) =>
          db.transaction((tx) =>
            submitHumanPromptInTransaction(tx as unknown as typeof db, command),
          ),
      );
      expect(submitted.replay).toBe(false);
      expect(
        (await getSessionTurn(client.db, value.grant.workspaceId!, submitted.turnId))?.resources,
      ).toEqual([canonicalResource]);

      const replay = await withWorkspaceSubjectRls(
        client.db,
        value.grant.workspaceId!,
        value.grant.subjectId,
        (db) =>
          db.transaction((tx) =>
            submitHumanPromptInTransaction(tx as unknown as typeof db, {
              ...command,
              resources: [bareResource],
            }),
          ),
      );
      expect(replay).toMatchObject({ replay: true, turnId: submitted.turnId });
    });
  }

  test("Send and Steer admit and replay one reconnected ready file across bare/canonical forms", async () => {
    for (const delivery of ["send", "steer"] as const) {
      const value = await fixture(1);
      const fileId = crypto.randomUUID();
      const bareResource = { kind: "file" as const, fileId };
      const canonicalResource = {
        ...bareResource,
        mountPath: `.opengeni/files/${fileId}`,
      };
      const draft = await withWorkspaceSubjectRls(
        client.db,
        value.grant.workspaceId!,
        value.grant.subjectId,
        (db) =>
          db.transaction((tx) =>
            saveComposerDraftInTransaction(tx as unknown as typeof db, {
              accountId: value.grant.accountId,
              workspaceId: value.grant.workspaceId!,
              sessionId: value.session.id,
              subjectId: value.grant.subjectId,
              expectedRevision: 0,
              text: `inspect the reconnected attachment via ${delivery}`,
              // The durable reload owns the canonical ref while the still-live
              // upload card owns the bare ref for the same finalized file.
              resources: [canonicalResource, bareResource],
              model: "scripted-model",
              reasoningEffort: "low",
              latencyMode: "standard",
            }),
          ),
      );
      expect(draft.resources).toEqual([canonicalResource]);

      const operationKey = crypto.randomUUID();
      const command = {
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId!,
        sessionId: value.session.id,
        subjectId: value.grant.subjectId,
        actor: value.actor,
        operationKey,
        delivery,
        expectedDraftRevision: draft.revision,
        text: draft.text,
        // Core admission has already normalized the command to one ref.
        resources: [canonicalResource],
        model: "scripted-model",
        reasoningEffort: "low" as const,
        reasoningEffortFallback: "medium" as const,
        source: "user" as const,
      };
      const submitted = await withWorkspaceSubjectRls(
        client.db,
        value.grant.workspaceId!,
        value.grant.subjectId,
        (db) =>
          db.transaction((tx) =>
            submitHumanPromptInTransaction(tx as unknown as typeof db, command),
          ),
      );
      expect(submitted.replay).toBe(false);
      expect(
        (await getSessionTurn(client.db, value.grant.workspaceId!, submitted.turnId))?.resources,
      ).toEqual([canonicalResource]);

      const replay = await withWorkspaceSubjectRls(
        client.db,
        value.grant.workspaceId!,
        value.grant.subjectId,
        (db) =>
          db.transaction((tx) =>
            submitHumanPromptInTransaction(tx as unknown as typeof db, {
              ...command,
              resources: [bareResource],
            }),
          ),
      );
      expect(replay).toMatchObject({ replay: true, turnId: submitted.turnId });
    }
  });

  test("Send keeps custom file mounts distinct and sends changed content as typed", async () => {
    const value = await fixture(1);
    const fileId = crypto.randomUUID();
    const customResource = {
      kind: "file" as const,
      fileId,
      mountPath: `evidence/${fileId}`,
    };
    const draft = await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db.transaction((tx) =>
          saveComposerDraftInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId: value.grant.workspaceId!,
            sessionId: value.session.id,
            subjectId: value.grant.subjectId,
            expectedRevision: 0,
            text: "inspect the custom mount",
            resources: [customResource],
            model: "scripted-model",
            reasoningEffort: "low",
            latencyMode: "standard",
          }),
        ),
    );
    const submit = (overrides: { text?: string; resources?: ResourceRef[] }) =>
      withWorkspaceSubjectRls(client.db, value.grant.workspaceId!, value.grant.subjectId, (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId: value.grant.workspaceId!,
            sessionId: value.session.id,
            subjectId: value.grant.subjectId,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
            delivery: "send",
            expectedDraftRevision: draft.revision,
            text: overrides.text ?? draft.text,
            resources: overrides.resources ?? (draft.resources as ResourceRef[]),
            model: "scripted-model",
            reasoningEffort: "low",
            reasoningEffortFallback: "medium",
            source: "user",
          }),
        ),
      );

    // What is in the box is what is sent, even when it differs from the draft.
    for (const changed of [
      {
        resources: [{ kind: "file" as const, fileId, mountPath: `files/${fileId}` }],
      },
      { text: "inspect different content" },
    ]) {
      const sent = await submit(changed);
      expect(sent.replay).toBe(false);
      const turn = await getSessionTurn(client.db, value.grant.workspaceId!, sent.turnId);
      expect(turn?.prompt).toBe("text" in changed ? changed.text : draft.text);
      if ("resources" in changed) expect(turn?.resources).toEqual(changed.resources);
    }
  });

  test("Send stores no private turn tools and never mutates the session policy", async () => {
    const value = await fixture(0);
    const workspaceId = value.grant.workspaceId!;
    const selected = [{ kind: "mcp" as const, id: "cap-docs" }];
    await withWorkspaceRls(client.db, workspaceId, (db) =>
      db
        .update(schema.sessions)
        .set({
          tools: selected,
          toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
        })
        .where(eq(schema.sessions.id, value.session.id)),
    );

    const submitted = await withWorkspaceSubjectRls(
      client.db,
      workspaceId,
      value.grant.subjectId,
      (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId,
            sessionId: value.session.id,
            subjectId: value.grant.subjectId,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "inherits the durable session tools",
            resources: [],
            model: "scripted-model",
            reasoningEffort: "low",
            reasoningEffortFallback: "medium",
            source: "user",
          }),
        ),
    );

    const [turn] = await withWorkspaceRls(client.db, workspaceId, (db) =>
      db
        .select({
          id: schema.sessionTurns.id,
          tools: schema.sessionTurns.tools,
          toolsProvided: schema.sessionTurns.toolsProvided,
        })
        .from(schema.sessionTurns)
        .where(eq(schema.sessionTurns.id, submitted.turnId)),
    );
    expect(turn).toEqual({ id: submitted.turnId, tools: [], toolsProvided: false });

    const [event] = await storedEvents(workspaceId, [submitted.acceptedEventId]);
    expect(Object.hasOwn(event!.payload as object, "tools")).toBe(false);

    const [storedSession] = await withWorkspaceRls(client.db, workspaceId, (db) =>
      db
        .select({ tools: schema.sessions.tools, toolPolicy: schema.sessions.toolPolicy })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, value.session.id)),
    );
    expect(storedSession).toEqual({
      tools: selected,
      toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
    });

    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: value.session.id,
      workflowId: value.session.temporalWorkflowId ?? `session-${value.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`turn was not claimed: ${claimed.action}`);
    expect(claimed.turn.id).toBe(submitted.turnId);
    await applySessionTurnSettlement(client.db, workspaceId, {
      sessionId: value.session.id,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId,
      turnStatus: "running",
      sessionStatus: "running",
      activeTurnId: claimed.turn.id,
      events: [
        {
          type: "turn.started",
          payload: { triggerEventId: claimed.turn.triggerEventId },
        },
      ],
    });
    expect(
      (await getScheduledTargetSessionExecution(client.db, workspaceId, value.session.id))?.tools,
    ).toEqual(selected);
  });

  test("scheduled target preserves an explicit empty turn tool override", async () => {
    const value = await fixture(0);
    const workspaceId = value.grant.workspaceId!;
    const selected = [{ kind: "mcp" as const, id: "cap-docs" }];
    await withWorkspaceRls(client.db, workspaceId, (db) =>
      db
        .update(schema.sessions)
        .set({
          tools: selected,
          toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
        })
        .where(eq(schema.sessions.id, value.session.id)),
    );

    const prompt = "run without session tools";
    const [trigger] = await appendSessionEvents(client.db, workspaceId, value.session.id, [
      { type: "user.message", payload: { text: prompt } },
    ]);
    if (!trigger) throw new Error("explicit-empty turn trigger was not created");
    const enqueued = await enqueueSessionTurn(client.db, {
      accountId: value.grant.accountId,
      workspaceId,
      sessionId: value.session.id,
      triggerEventId: trigger.id,
      temporalWorkflowId: value.session.temporalWorkflowId ?? `session-${value.session.id}`,
      source: "user",
      prompt,
      resources: [],
      tools: [],
      toolsProvided: true,
      model: "scripted-model",
      reasoningEffort: "low",
      latencyMode: "standard",
      sandboxBackend: "none",
      metadata: {},
      initiator: { kind: "subject", subjectId: value.grant.subjectId },
    });

    const turn = await getSessionTurn(client.db, workspaceId, enqueued.id);
    expect(turn).toMatchObject({ tools: [], toolsProvided: true });
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: value.session.id,
      workflowId: value.session.temporalWorkflowId ?? `session-${value.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`turn was not claimed: ${claimed.action}`);
    expect(claimed.turn.id).toBe(enqueued.id);
    await applySessionTurnSettlement(client.db, workspaceId, {
      sessionId: value.session.id,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId,
      turnStatus: "running",
      sessionStatus: "running",
      activeTurnId: claimed.turn.id,
      events: [
        {
          type: "turn.started",
          payload: { triggerEventId: claimed.turn.triggerEventId },
        },
      ],
    });
    expect(
      (await getScheduledTargetSessionExecution(client.db, workspaceId, value.session.id))?.tools,
    ).toEqual([]);
  });

  test("Send and Steer persist canonical execution identity and replay its original evidence", async () => {
    for (const delivery of ["send", "steer"] as const) {
      const value = await fixture();
      const operationKey = crypto.randomUUID();
      const turnExecutionPolicy = TurnExecutionPolicyV1.parse({
        schemaVersion: 1,
        productModelId: "xai/grok-4.5",
        requestedModelId: "grok-4.5",
        modelSource: "explicit",
        reasoningEffort: "high",
        reasoningSource: "explicit",
        providerId: "xai",
        upstreamModelId: "grok-4.5",
        wireApi: "responses",
        credentialSource: { kind: "workspace_connection", mechanism: "api_key" },
        billing: { upstreamPayer: "workspace", metering: "external" },
        definitionVersion: `sha256:${"b".repeat(64)}`,
      });
      const command = {
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId!,
        sessionId: value.session.id,
        subjectId: value.grant.subjectId,
        actor: value.actor,
        operationKey,
        delivery,
        text: `${delivery} with explicit alias`,
        resources: [],
        tools: [],
        // Core canonicalizes the requested alias before this DB transaction;
        // the frozen policy intentionally retains the raw accepted alias.
        model: "xai/grok-4.5",
        reasoningEffort: "high" as const,
        reasoningEffortFallback: "medium" as const,
        turnExecutionPolicy,
        source: "user" as const,
      };
      const submitted = await withWorkspaceSubjectRls(
        client.db,
        value.grant.workspaceId!,
        value.grant.subjectId,
        (db) =>
          db.transaction((tx) =>
            submitHumanPromptInTransaction(tx as unknown as typeof db, command),
          ),
      );
      expect(submitted.replay).toBe(false);

      const [storedTurn, audit] = await withWorkspaceRls(
        client.db,
        value.grant.workspaceId!,
        async (db) => {
          const [turn] = await db
            .select()
            .from(schema.sessionTurns)
            .where(eq(schema.sessionTurns.id, submitted.turnId));
          const [auditRow] = await db
            .select()
            .from(schema.auditEvents)
            .where(eq(schema.auditEvents.targetId, submitted.turnId));
          return [turn!, auditRow!] as const;
        },
      );
      expect(storedTurn).toMatchObject({
        model: "xai/grok-4.5",
        reasoningEffort: "high",
        initiatorKind: "subject",
        initiatorSubjectId: value.grant.subjectId,
        initiatingHumanSubjectId: value.grant.subjectId,
      });
      expect(readTurnExecutionPolicyV1(storedTurn.metadata)).toEqual({
        kind: "valid",
        policy: turnExecutionPolicy,
      });
      const expectedEvidence = expect.objectContaining({
        turnId: submitted.turnId,
        requestedModelId: "grok-4.5",
        effectiveModelId: "xai/grok-4.5",
        modelSource: "explicit",
        effectiveReasoningEffort: "high",
        reasoningSource: "explicit",
        providerId: "xai",
        credentialSourceKind: "workspace_connection",
        credentialSourceMechanism: "api_key",
        billingOwner: "workspace",
        billingMetering: "external",
        definitionVersion: turnExecutionPolicy.definitionVersion,
      });
      expect(audit.metadata).toEqual(expectedEvidence);
      expect(submitted.receipt.result.executionPolicy).toEqual(expectedEvidence);

      const retryPolicy = TurnExecutionPolicyV1.parse({
        ...turnExecutionPolicy,
        definitionVersion: `sha256:${"c".repeat(64)}`,
      });
      const replay = await withWorkspaceSubjectRls(
        client.db,
        value.grant.workspaceId!,
        value.grant.subjectId,
        (db) =>
          db.transaction((tx) =>
            submitHumanPromptInTransaction(tx as unknown as typeof db, {
              ...command,
              turnExecutionPolicy: retryPolicy,
            }),
          ),
      );
      expect(replay).toMatchObject({ replay: true, turnId: submitted.turnId });
      expect(replay.receipt.result.executionPolicy).toEqual(
        submitted.receipt.result.executionPolicy,
      );
      expect(readTurnExecutionPolicyV1(storedTurn.metadata)).toEqual({
        kind: "valid",
        policy: turnExecutionPolicy,
      });
    }
  });

  test("an observing Send loses to an unseen newer Pause without consuming the draft", async () => {
    const value = await fixture();
    const observed = await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      evaluateSessionControl(db, value.grant.workspaceId!, value.session.id),
    );
    await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db.insert(schema.composerDrafts).values({
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId!,
          sessionId: value.session.id,
          subjectId: value.grant.subjectId,
          revision: 1,
          text: "preserve me",
          resources: [],
          model: "scripted-model",
          reasoningEffort: "low",
        }),
    );
    await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId!,
          sessionId: value.session.id,
          actor: value.actor,
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    await expect(
      withWorkspaceSubjectRls(client.db, value.grant.workspaceId!, value.grant.subjectId, (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            accountId: value.grant.accountId,
            workspaceId: value.grant.workspaceId!,
            sessionId: value.session.id,
            subjectId: value.grant.subjectId,
            actor: value.actor,
            operationKey: crypto.randomUUID(),
            delivery: "send",
            controlEtag: observed.controlEtag,
            expectedDraftRevision: 1,
            text: "preserve me",
            resources: [],
            model: "scripted-model",
            reasoningEffort: "low",
            reasoningEffortFallback: "medium",
            source: "user",
          }),
        ),
      ),
    ).rejects.toBeInstanceOf(SessionControlConflictError);
    const [draft] = await withWorkspaceSubjectRls(
      client.db,
      value.grant.workspaceId!,
      value.grant.subjectId,
      (db) =>
        db
          .select()
          .from(schema.composerDrafts)
          .where(eq(schema.composerDrafts.sessionId, value.session.id)),
    );
    expect(draft).toMatchObject({ revision: 1, text: "preserve me" });
  });
});

describe("Steer several waiting prompts together", () => {
  type SessionTurnRow = typeof schema.sessionTurns.$inferSelect;

  async function liveOwner(value: Awaited<ReturnType<typeof fixture>>) {
    const attemptId = crypto.randomUUID();
    await withWorkspaceRls(client.db, value.grant.workspaceId!, async (db) => {
      const [turn] = await db
        .insert(schema.sessionTurns)
        .values({
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId!,
          sessionId: value.session.id,
          triggerEventId: crypto.randomUUID(),
          temporalWorkflowId: `session-${value.session.id}`,
          status: "running",
          source: "user",
          position: 99,
          prompt: "current direction",
          resources: [],
          tools: [],
          model: "scripted-model",
          reasoningEffort: "low",
          latencyMode: "standard",
          sandboxBackend: "none",
          executionGeneration: 1,
          activeAttemptId: attemptId,
        })
        .returning();
      const [authority] = await db
        .select({
          authorityEpoch: schema.sessions.authorityEpoch,
          authorityVisibility: schema.sessions.visibility,
          authorityOwnerOrganizationMembershipId: schema.sessions.ownerOrganizationMembershipId,
        })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, value.session.id));
      await db
        .update(schema.sessions)
        .set({ activeTurnId: turn!.id, status: "running" })
        .where(eq(schema.sessions.id, value.session.id));
      await db.insert(schema.sessionTurnAttempts).values({
        id: attemptId,
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId!,
        sessionId: value.session.id,
        turnId: turn!.id,
        executionGeneration: 1,
        state: "running",
        temporalWorkflowId: `session-${value.session.id}`,
        temporalWorkflowRunId: `run-${attemptId}`,
        temporalActivityId: `activity-${attemptId}`,
        verifiedControlRevision: 0,
        authorityEpoch: authority!.authorityEpoch,
        authorityVisibility: authority!.authorityVisibility,
        authorityOwnerOrganizationMembershipId: authority!.authorityOwnerOrganizationMembershipId,
        mcpApprovalPolicies: {},
      });
    });
    return attemptId;
  }

  const steer = async (
    value: Awaited<ReturnType<typeof fixture>>,
    target: { id: string; version: number },
    together: Array<{ turnId: string; expectedTurnVersion: number }>,
    operationKey: string = crypto.randomUUID(),
  ) =>
    await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        steerQueuedTurnInTransaction(tx as unknown as typeof db, {
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId!,
          sessionId: value.session.id,
          turnId: target.id,
          expectedTurnVersion: target.version,
          actor: value.actor,
          operationKey,
          together,
        }),
      ),
    );

  test("behind a live owner they wait for one handover, in queue order, with no interruption", async () => {
    const value = await fixture(4);
    const attemptId = await liveOwner(value);
    const [p1, p2, p3, p4] = value.turns as [
      SessionTurnRow,
      SessionTurnRow,
      SessionTurnRow,
      SessionTurnRow,
    ];
    // Listed out of order: the queue's order is the delivery order.
    const result = await steer(value, p3, [
      { turnId: p2.id, expectedTurnVersion: p2.version },
      { turnId: p1.id, expectedTurnVersion: p1.version },
    ]);
    expect(result.interruptionCount).toBe(0);
    expect(result.items.map((row) => row.id)).toEqual([p1.id, p2.id, p3.id, p4.id]);
    for (const row of result.items.slice(0, 3)) {
      expect(row.metadata).toMatchObject({
        delivery: "steer",
        interruptionCount: 0,
        deferredUntilModelStep: true,
      });
    }
    expect(result.items[3]!.metadata).not.toHaveProperty("delivery");
    const interruptions = await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db
        .select()
        .from(schema.sessionAttemptInterruptions)
        .where(eq(schema.sessionAttemptInterruptions.attemptId, attemptId)),
    );
    expect(interruptions).toEqual([]);
    const events = await storedEvents(value.grant.workspaceId!, result.eventIds);
    const requested = events
      .filter((event) => event.type === "session.control.steer_requested")
      .map((event) => (event.payload as { targetTurnId: string }).targetTurnId);
    expect(requested.sort()).toEqual([p1.id, p2.id, p3.id].sort());
  });

  test("coalesced support steers retain both origins without stamping the overlapping owner", async () => {
    const { grant, session, actor } = await fixture(0);
    const workspaceId = grant.workspaceId!;
    const scope = { accountId: grant.accountId, workspaceId, sessionId: session.id };
    const submit = (text: string) =>
      withWorkspaceSubjectRls(client.db, workspaceId, actor.subjectId, (db) =>
        submitHumanPromptInTransaction(db, {
          ...scope,
          subjectId: actor.subjectId,
          actor,
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text,
          resources: [],
          reasoningEffortFallback: "medium",
          source: "user",
        }),
      );
    const claim = () =>
      claimSessionWorkForAttempt(client.db, workspaceId, {
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        hostSupportProtocol: 1,
        trigger: { kind: "next" },
      });
    await submit("owner turn already running");
    const owner = await claim();
    if (owner.action !== "claimed") throw new Error("owner did not start");
    await submit("first queued steer");
    await submit("second queued steer");
    const queued = await shared.admin<Array<{ id: string; version: number }>>`
      select id, version from session_turns where session_id = ${session.id}
        and status = 'queued' order by position`;
    expect(queued).toHaveLength(2);
    const origins = queued.map((_turn, i) => ({ kind: "host_support" as const, id: `s${i}` }));
    for (const [index, turn] of queued.entries()) {
      await withWorkspaceSubjectRls(client.db, workspaceId, actor.subjectId, (db) =>
        steerQueuedTurnInTransaction(db, {
          ...scope,
          turnId: turn.id,
          expectedTurnVersion: turn.version,
          actor: { ...actor, hostSupportOrigin: origins[index]! },
          operationKey: crypto.randomUUID(),
        }),
      );
    }
    const [stillOwner] = await shared.admin`select initiator_context from session_turns
      where id = ${owner.turn.id}`;
    expect(stillOwner?.initiator_context).not.toHaveProperty("hostSupportOrigins");
    await applySessionTurnSettlement(client.db, workspaceId, {
      sessionId: session.id,
      turnId: owner.turn.id,
      triggerEventId: owner.turn.triggerEventId,
      attemptId: owner.turn.activeAttemptId!,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });
    const support = await claim();
    expect(support).toMatchObject({
      action: "claimed",
      turn: { initiatorContext: { hostSupportOrigins: expect.arrayContaining(origins) } },
    });
  });

  test("with nothing running they go first, keeping their order", async () => {
    const value = await fixture(3);
    const [p1, p2, p3] = value.turns as [SessionTurnRow, SessionTurnRow, SessionTurnRow];
    const result = await steer(value, p3, [{ turnId: p1.id, expectedTurnVersion: p1.version }]);
    expect(result.items.map((row) => row.id)).toEqual([p1.id, p3.id, p2.id]);
    expect(result.items.slice(0, 2).map((row) => row.metadata.delivery)).toEqual([
      "steer",
      "steer",
    ]);
    expect(
      (await storedOrder(value.grant.workspaceId!, value.session.id)).map((row) => row.id),
    ).toEqual([p1.id, p3.id, p2.id]);
    // The agent takes both in one turn: one handover, not one per message.
    const claimed = await claimSessionWorkForAttempt(client.db, value.grant.workspaceId!, {
      sessionId: value.session.id,
      workflowId: `session-${value.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`nothing claimed: ${claimed.reason}`);
    expect(claimed.turn.id).toBe(p3.id);
    expect(
      (await storedOrder(value.grant.workspaceId!, value.session.id)).map((row) => row.id),
    ).toEqual([p2.id]);
  });

  test("a prompt that already left is skipped, a changed one refuses everything, and a retry replays", async () => {
    const value = await fixture(3);
    const [p1, p2, p3] = value.turns as [SessionTurnRow, SessionTurnRow, SessionTurnRow];
    await expect(
      steer(value, p3, [{ turnId: p1.id, expectedTurnVersion: p1.version + 1 }]),
    ).rejects.toMatchObject({ code: "PROMPT_CHANGED" });
    expect(
      (await storedOrder(value.grant.workspaceId!, value.session.id)).map((row) => row.id),
    ).toEqual([p1.id, p2.id, p3.id]);
    const key = crypto.randomUUID();
    const together = [
      { turnId: crypto.randomUUID(), expectedTurnVersion: 1 },
      { turnId: p2.id, expectedTurnVersion: p2.version },
    ];
    const result = await steer(value, p3, together, key);
    expect(result.items.map((row) => row.id)).toEqual([p2.id, p3.id, p1.id]);
    const replay = await steer(value, p3, together, key);
    expect(replay.replay).toBe(true);
    await expect(
      steer(value, p3, [{ turnId: p1.id, expectedTurnVersion: p1.version }], key),
    ).rejects.toBeInstanceOf(SessionCommandIdempotencyError);
  });

  test("an attachment in the middle splits the claim, and the first part hands over before any inference", async () => {
    // p2 carries a file, so the worker claims p1 alone. p2 and p3 already
    // wait as Steers, so p1 hands over at its first model step, before any
    // request leaves the worker: the agent reads them in one run.
    const value = await fixture(3);
    const [p1, p2, p3] = value.turns as [SessionTurnRow, SessionTurnRow, SessionTurnRow];
    await steer(value, p1, [
      { turnId: p2.id, expectedTurnVersion: p2.version },
      { turnId: p3.id, expectedTurnVersion: p3.version },
    ]);
    const claimed = await claimSessionWorkForAttempt(client.db, value.grant.workspaceId!, {
      sessionId: value.session.id,
      workflowId: `session-${value.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`nothing claimed: ${claimed.reason}`);
    expect(claimed.turn.id).toBe(p1.id);
    expect(
      (await storedOrder(value.grant.workspaceId!, value.session.id)).map((row) => row.id),
    ).toEqual([p2.id, p3.id]);
    expect(
      await hasPendingSteerForTurn(client.db, {
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId!,
        sessionId: value.session.id,
        turnId: p1.id,
      }),
    ).toBe(true);
  });

  test("a target that already started is skipped while the others are steered", async () => {
    const value = await fixture(3);
    const [p1, p2, p3] = value.turns as [SessionTurnRow, SessionTurnRow, SessionTurnRow];
    // The oldest is the target; it left the queue before the command landed.
    await withWorkspaceRls(client.db, value.grant.workspaceId!, (db) =>
      db.transaction((tx) =>
        deleteSessionQueueItemInTransaction(tx as unknown as typeof db, {
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId!,
          sessionId: value.session.id,
          turnId: p1.id,
          expectedTurnVersion: p1.version,
          actor: value.actor,
          operationKey: crypto.randomUUID(),
        }),
      ),
    );
    const started = { id: p1.id, version: p1.version };
    const result = await steer(value, started, [
      { turnId: p3.id, expectedTurnVersion: p3.version },
    ]);
    expect(result.items.map((row) => row.id)).toEqual([p3.id, p2.id]);
    await expect(steer(value, { id: p2.id, version: p2.version + 5 }, [])).rejects.toMatchObject({
      code: "PROMPT_CHANGED",
    });
    await expect(
      steer(value, started, [{ turnId: crypto.randomUUID(), expectedTurnVersion: 1 }]),
    ).rejects.toMatchObject({ code: "QUEUE_PROMPT_STARTED" });
  });
});
