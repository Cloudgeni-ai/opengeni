import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { TurnExecutionPolicyV1 } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  absorbPendingTurnAdditions,
  appendSessionEvents,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getSession,
  hasPendingSteerForTurn,
  hasPendingTurnAdditionForTurn,
  humanPromptCommandAction,
  moveQueuedTurnInTransaction,
  SessionCommandIdempotencyError,
  steerQueuedTurnInTransaction,
  submitHumanPromptInTransaction,
  TURN_ADDITION_MODEL_CONTEXT,
  withWorkspaceSessionActivityRls as withWorkspaceRls,
  withWorkspaceSubjectSessionActivityRls as withWorkspaceSubjectRls,
} from "../src/index";
import type { SessionCommandActor } from "../src/session-control/types";
import * as schema from "../src/schema";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

// Several tests start a run of chats against one database.
setDefaultTimeout(60_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("turn-additions");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Delivery = "send" | "steer" | "steer_or_send" | "add_or_send";

async function chat() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Turn additions",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Turn additions",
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
  return {
    grant,
    session,
    workspaceId: grant.workspaceId!,
    human: { type: "human" as const, subjectId: grant.subjectId },
  };
}
type Chat = Awaited<ReturnType<typeof chat>>;

const service = (context: Record<string, unknown> = {}): SessionCommandActor => ({
  type: "service",
  subjectId: "cloudgeni-service",
  subjectLabel: "CloudGeni",
  context,
});

async function submit(
  value: Chat,
  delivery: Delivery,
  text: string,
  options: {
    actor?: SessionCommandActor;
    operationKey?: string;
    resources?: Array<{ kind: "file"; fileId: string }>;
    modelContext?: string;
    turnExecutionPolicy?: TurnExecutionPolicyV1;
    billingOrigin?: "app" | "api";
  } = {},
) {
  const actor = options.actor ?? value.human;
  return await withWorkspaceSubjectRls(client.db, value.workspaceId, value.grant.subjectId, (db) =>
    db.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as typeof db, {
        accountId: value.grant.accountId,
        workspaceId: value.workspaceId,
        sessionId: value.session.id,
        subjectId: value.grant.subjectId,
        actor,
        operationKey: options.operationKey ?? crypto.randomUUID(),
        delivery,
        text,
        ...(options.modelContext ? { modelContext: options.modelContext } : {}),
        ...(options.turnExecutionPolicy
          ? { turnExecutionPolicy: options.turnExecutionPolicy }
          : {}),
        ...(options.billingOrigin ? { billingOrigin: options.billingOrigin } : {}),
        resources: options.resources ?? [],
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        reasoningEffortFallback: "medium",
        source: actor.type === "service" ? "api" : "user",
      }),
    ),
  );
}

async function claimNext(
  value: Chat,
  trigger: { kind: "next" } | Record<string, unknown> = { kind: "next" },
) {
  const claimed = await claimSessionWorkForAttempt(client.db, value.workspaceId, {
    sessionId: value.session.id,
    workflowId: `session-${value.session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    trigger: trigger as { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`nothing claimed: ${claimed.reason}`);
  return claimed.turn;
}

/** A chat whose first message (from `actor`) is claimed and running. */
async function runningChat(
  actor?: SessionCommandActor,
  turnExecutionPolicy?: TurnExecutionPolicyV1,
) {
  const value = await chat();
  const first = await submit(value, "send", "review the PR", {
    ...(actor ? { actor } : {}),
    ...(turnExecutionPolicy ? { turnExecutionPolicy } : {}),
  });
  const running = await claimNext(value);
  expect(running.id).toBe(first.turnId);
  return { value, running };
}

const scopeOf = (value: Chat, turnId: string) => ({
  accountId: value.grant.accountId,
  workspaceId: value.workspaceId,
  sessionId: value.session.id,
  turnId,
});

async function turnRow(value: Chat, turnId: string) {
  const [row] = await withWorkspaceRls(client.db, value.workspaceId, (db) =>
    db.select().from(schema.sessionTurns).where(eq(schema.sessionTurns.id, turnId)),
  );
  return row!;
}

async function absorb(
  value: Chat,
  running: { id: string; executionGeneration: number; activeAttemptId: string | null },
) {
  return await absorbPendingTurnAdditions(client.db, {
    ...scopeOf(value, running.id),
    executionGeneration: running.executionGeneration,
    attemptId: running.activeAttemptId!,
  });
}

async function turnEvents(value: Chat, turnId: string) {
  return await withWorkspaceRls(client.db, value.workspaceId, (db) =>
    db
      .select({ type: schema.sessionEvents.type, payload: schema.sessionEvents.payload })
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.sessionId, value.session.id),
          eq(schema.sessionEvents.turnId, turnId),
        ),
      )
      .orderBy(asc(schema.sessionEvents.sequence)),
  );
}

async function historyRows(value: Chat) {
  return await withWorkspaceRls(client.db, value.workspaceId, (db) =>
    db
      .select({
        turnId: schema.sessionHistoryItems.turnId,
        position: schema.sessionHistoryItems.position,
        item: schema.sessionHistoryItems.item,
      })
      .from(schema.sessionHistoryItems)
      .where(eq(schema.sessionHistoryItems.sessionId, value.session.id))
      .orderBy(asc(schema.sessionHistoryItems.position)),
  );
}

describe("add_or_send: a message added to the running turn", () => {
  test("is a Send the running turn reads at its next model step, without being replaced", async () => {
    const { value, running } = await runningChat();
    const added = await submit(value, "add_or_send", "also check the migration", {
      modelContext: "PR #12",
    });
    // Accepted exactly as a Send: its own queued turn, Send's receipt.
    expect(added.routing).toBe("queued_for_execution");
    expect(added.receipt.action).toBe("prompt.send");
    expect(added.turn.id).toBe(added.turnId);
    expect(added.turn.metadata).toMatchObject({ delivery: "add", addToTurnId: running.id });
    expect(added.interruptionCount).toBe(0);
    expect(added.events.map((event) => event.type)).toEqual(["user.message", "turn.queued"]);
    expect(added.accepted.payload).toMatchObject({
      delivery: "send",
      routing: "queued_for_execution",
    });
    // Never a Steer: the running turn keeps going.
    expect(await hasPendingSteerForTurn(client.db, scopeOf(value, running.id))).toBe(false);
    expect(await hasPendingTurnAdditionForTurn(client.db, scopeOf(value, running.id))).toBe(true);
    expect(await getSession(client.db, value.workspaceId, value.session.id)).toMatchObject({
      activeTurnId: running.id,
      status: "running",
    });

    const before = await historyRows(value);
    expect(await absorb(value, running)).toMatchObject({ absorbed: 1, fenced: false });
    const after = await historyRows(value);
    // Appended after everything the turn had: the cached prefix is unchanged.
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after).toHaveLength(before.length + 1);
    const appended = after.at(-1)!;
    expect(appended.turnId).toBe(added.turnId);
    expect(JSON.stringify(appended.item)).toContain("also check the migration");
    expect(JSON.stringify(appended.item)).toContain(TURN_ADDITION_MODEL_CONTEXT);
    expect(JSON.stringify(appended.item)).toContain("PR #12");

    // The message's own turn ends with the merged-message receipt naming the
    // running turn; the running turn is untouched.
    expect(await turnRow(value, added.turnId)).toMatchObject({ status: "superseded" });
    expect(await turnEvents(value, added.turnId)).toEqual([
      expect.objectContaining({ type: "turn.queued" }),
      {
        type: "turn.superseded",
        payload: expect.objectContaining({
          reason: "steer",
          targetTurnId: running.id,
          beforeAttempt: true,
          delivery: "add",
        }),
      },
    ]);
    expect(await turnRow(value, running.id)).toMatchObject({
      status: "running",
      activeAttemptId: running.activeAttemptId,
      executionGeneration: running.executionGeneration,
    });
    expect((await turnEvents(value, running.id)).map((event) => event.type)).not.toContain(
      "turn.superseded",
    );
    expect(await hasPendingTurnAdditionForTurn(client.db, scopeOf(value, running.id))).toBe(false);
    // Taken exactly once.
    expect(await absorb(value, running)).toMatchObject({ absorbed: 0, fenced: false });
  });

  test("several messages in a row are all added, in the order they were sent", async () => {
    const { value, running } = await runningChat();
    const first = await submit(value, "add_or_send", "first update");
    const second = await submit(value, "add_or_send", "second update");
    expect(first.turn.metadata).toMatchObject({ addToTurnId: running.id });
    expect(second.turn.metadata).toMatchObject({ addToTurnId: running.id });
    expect(await absorb(value, running)).toMatchObject({ absorbed: 2, fenced: false });
    const tail = (await historyRows(value)).slice(-2);
    expect(tail.map((row) => row.turnId)).toEqual([first.turnId, second.turnId]);
  });

  test("a service's messages join its running turn whatever their own provenance says", async () => {
    const { value, running } = await runningChat(service({ pullRequest: 1 }));
    const added = await submit(value, "add_or_send", "new PR comment", {
      actor: service({ pullRequest: 1, commentId: 42 }),
    });
    expect(added.turn.metadata).toMatchObject({ delivery: "add", addToTurnId: running.id });
  });

  test("is an ordinary Send when it cannot be read as the running turn's own input", async () => {
    // Nothing running: it starts a turn.
    const idle = await chat();
    const started = await submit(idle, "add_or_send", "hello");
    expect(started.routing).toBe("accepted_for_execution");
    expect(started.turn.metadata).not.toHaveProperty("delivery");

    // Another sender's turn.
    const other = await runningChat();
    const fromService = await submit(other.value, "add_or_send", "from a service", {
      actor: service(),
    });
    expect(fromService.routing).toBe("queued_for_execution");
    expect(fromService.turn.metadata).not.toHaveProperty("addToTurnId");

    // A message that brings resources of its own.
    const withFiles = await runningChat();
    const attached = await submit(withFiles.value, "add_or_send", "see file", {
      resources: [{ kind: "file", fileId: crypto.randomUUID() }],
    });
    expect(attached.turn.metadata).not.toHaveProperty("addToTurnId");

    // A Send already waiting goes first, so the message goes after it.
    const queued = await runningChat();
    await submit(queued.value, "send", "queued first");
    const behind = await submit(queued.value, "add_or_send", "after it");
    expect(behind.turn.metadata).not.toHaveProperty("addToTurnId");
    expect(
      await hasPendingTurnAdditionForTurn(client.db, scopeOf(queued.value, queued.running.id)),
    ).toBe(false);
  });

  test("a turn waiting on an approval keeps it; the message is read once the turn continues", async () => {
    const { value, running } = await runningChat();
    await applySessionTurnSettlement(client.db, value.workspaceId, {
      sessionId: value.session.id,
      turnId: running.id,
      triggerEventId: running.triggerEventId,
      attemptId: running.activeAttemptId!,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: running.id,
      events: [{ type: "session.requiresAction", payload: { approvalId: "approval-call" } }],
    });
    // A person's plain Send would take over this wait (a Steer); add never does.
    const added = await submit(value, "add_or_send", "and the docs");
    expect(added.routing).toBe("queued_for_execution");
    expect(added.turn.metadata).toMatchObject({ delivery: "add", addToTurnId: running.id });
    expect(await turnRow(value, running.id)).toMatchObject({ status: "requires_action" });
    expect(await getSession(client.db, value.workspaceId, value.session.id)).toMatchObject({
      activeTurnId: running.id,
      status: "requires_action",
    });
    expect((await turnEvents(value, running.id)).map((event) => event.type)).not.toContain(
      "session.control.steer_requested",
    );
    const [decision] = await appendSessionEvents(client.db, value.workspaceId, value.session.id, [
      {
        type: "user.approvalDecision",
        turnId: running.id,
        payload: { approvalId: "approval-call", decision: "approve" },
      },
    ]);
    const resumed = await claimNext(value, { kind: "approval", triggerEventId: decision!.id });
    expect(resumed.id).toBe(running.id);
    expect(await absorb(value, resumed)).toMatchObject({ absorbed: 1, fenced: false });
  });

  test("an open question pauses additions; Opengeni's own secret approval card does not", async () => {
    const { value, running } = await runningChat();
    await submit(value, "add_or_send", "an update");
    const insertRequest = (origin: string, toolCallId: string) =>
      withWorkspaceRls(client.db, value.workspaceId, (db) =>
        db
          .insert(schema.sessionHumanInputRequests)
          .values({
            accountId: value.grant.accountId,
            workspaceId: value.workspaceId,
            sessionId: value.session.id,
            turnId: running.id,
            turnGeneration: running.executionGeneration,
            creationAttemptId: running.activeAttemptId!,
            toolCallId,
            origin,
            questions: [{ id: "q", kind: "text", prompt: "?" }] as never,
          })
          .returning({ id: schema.sessionHumanInputRequests.id }),
      );
    await insertRequest("secret_use_approval", "secret-approval:card");
    expect(await hasPendingTurnAdditionForTurn(client.db, scopeOf(value, running.id))).toBe(true);
    const [question] = await insertRequest("tool_call", "question-call");
    expect(await hasPendingTurnAdditionForTurn(client.db, scopeOf(value, running.id))).toBe(false);
    expect(await absorb(value, running)).toMatchObject({ absorbed: 0, fenced: false });
    await withWorkspaceRls(client.db, value.workspaceId, (db) =>
      db
        .update(schema.sessionHumanInputRequests)
        .set({ status: "answered" })
        .where(eq(schema.sessionHumanInputRequests.id, question!.id)),
    );
    expect(await absorb(value, running)).toMatchObject({ absorbed: 1, fenced: false });
  });

  test("the read and the take agree when a Send is moved ahead of the message", async () => {
    const { value, running } = await runningChat();
    const added = await submit(value, "add_or_send", "an update");
    // A Send from someone else waits behind it, then is moved ahead.
    const later = await submit(value, "send", "unrelated", { actor: service() });
    expect(await hasPendingTurnAdditionForTurn(client.db, scopeOf(value, running.id))).toBe(true);
    const session = await getSession(client.db, value.workspaceId, value.session.id);
    await withWorkspaceRls(client.db, value.workspaceId, (db) =>
      db.transaction((tx) =>
        moveQueuedTurnInTransaction(tx as unknown as typeof db, {
          accountId: value.grant.accountId,
          workspaceId: value.workspaceId,
          sessionId: value.session.id,
          turnId: later.turnId,
          beforeTurnId: added.turnId,
          expectedQueueVersion: session!.queueVersion,
          actor: value.human,
          operationKey: crypto.randomUUID(),
        }),
      ),
    );
    expect(await hasPendingTurnAdditionForTurn(client.db, scopeOf(value, running.id))).toBe(false);
    expect(await absorb(value, running)).toMatchObject({ absorbed: 0, fenced: false });
  });

  test("steering the queued message makes it a plain Steer that no longer belongs to the turn", async () => {
    const { value, running } = await runningChat();
    const added = await submit(value, "add_or_send", "do this instead");
    await withWorkspaceRls(client.db, value.workspaceId, (db) =>
      db.transaction((tx) =>
        steerQueuedTurnInTransaction(tx as unknown as typeof db, {
          accountId: value.grant.accountId,
          workspaceId: value.workspaceId,
          sessionId: value.session.id,
          turnId: added.turnId,
          expectedTurnVersion: added.turn.version,
          actor: value.human,
          operationKey: crypto.randomUUID(),
        }),
      ),
    );
    const steered = await turnRow(value, added.turnId);
    expect(steered.metadata).toMatchObject({ delivery: "steer" });
    expect(steered.metadata).not.toHaveProperty("addToTurnId");
    expect(await hasPendingSteerForTurn(client.db, scopeOf(value, running.id))).toBe(true);
    expect(await hasPendingTurnAdditionForTurn(client.db, scopeOf(value, running.id))).toBe(false);
  });

  test("a message the turn never read runs as its own next turn, exactly once", async () => {
    const { value, running } = await runningChat();
    const added = await submit(value, "add_or_send", "an update");
    await applySessionTurnSettlement(client.db, value.workspaceId, {
      sessionId: value.session.id,
      turnId: running.id,
      triggerEventId: running.triggerEventId,
      attemptId: running.activeAttemptId!,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });
    // The ended turn can no longer take it.
    expect(await absorb(value, running)).toMatchObject({ absorbed: 0, fenced: true });
    const next = await claimNext(value);
    expect(next.id).toBe(added.turnId);
    expect(await turnRow(value, added.turnId)).toMatchObject({ status: "running" });
  });

  test("a message never joins a turn that runs with other authority", async () => {
    // The message and the running turn differ in one authority fact at a
    // time; each keeps the message an ordinary Send.
    type Case = {
      label: string;
      first?: SessionCommandActor;
      firstBillingOrigin?: "app" | "api";
      prepare?: (value: Chat, turnId: string) => Promise<unknown>;
      message: (
        value: Chat,
        running: { id: string; activeAttemptId: string | null; executionGeneration: number },
      ) => { actor?: SessionCommandActor; billingOrigin?: "app" | "api" };
    };
    const cases: Case[] = [
      {
        label: "an agent relays the person's message",
        message: (value, running) => ({
          actor: {
            type: "agent_attempt",
            sessionId: value.session.id,
            turnId: running.id,
            attemptId: running.activeAttemptId!,
            executionGeneration: running.executionGeneration,
          },
        }),
      },
      {
        label: "the running turn carries a setup-key restriction",
        first: service({ credentialRestriction: "developer_setup" }),
        message: () => ({ actor: service() }),
      },
      {
        label: "another billing origin",
        firstBillingOrigin: "app",
        message: () => ({ billingOrigin: "api" }),
      },
      {
        label: "an app-action grant only the running turn has",
        prepare: (value, turnId) =>
          shared.admin`insert into session_turn_app_action_grants
            (turn_id, account_id, workspace_id, subject_id, changes, permissions)
            values (${turnId}, ${value.grant.accountId}, ${value.workspaceId},
              ${value.grant.subjectId}, 'confirm', ${["workspace:admin"]})`,
        message: () => ({}),
      },
      {
        label: "link-scoped authority on the running turn",
        // A synthetic acceptance record: only this admin fixture transaction
        // bypasses the triggers; the message is admitted with app permissions.
        prepare: (value, turnId) =>
          shared.admin.begin(async (tx) => {
            await tx`set local session_replication_role = replica`;
            await tx`insert into external_link_turn_authorities
              (turn_id, account_id, workspace_id, session_id, link_id, link_revision,
                canonical_snapshot, source_kind)
              values (${turnId}, ${value.grant.accountId}, ${value.workspaceId},
                ${value.session.id}, ${crypto.randomUUID()}, 1, ${tx.json({})}, 'direct')`;
          }),
        message: () => ({}),
      },
    ];
    for (const entry of cases) {
      const value = await chat();
      await submit(value, "send", "review the PR", {
        ...(entry.first ? { actor: entry.first } : {}),
        ...(entry.firstBillingOrigin ? { billingOrigin: entry.firstBillingOrigin } : {}),
      });
      const running = await claimNext(value);
      await entry.prepare?.(value, running.id);
      const added = await submit(value, "add_or_send", entry.label, entry.message(value, running));
      expect({ label: entry.label, routing: added.routing }).toEqual({
        label: entry.label,
        routing: "queued_for_execution",
      });
      expect({ label: entry.label, metadata: added.turn.metadata }).not.toMatchObject({
        metadata: { addToTurnId: running.id },
      });
      expect(await hasPendingTurnAdditionForTurn(client.db, scopeOf(value, running.id))).toBe(
        false,
      );
    }
  });

  test("the effective model must match; how it was chosen need not", async () => {
    const policy = (productModelId: string, explicit: boolean) =>
      TurnExecutionPolicyV1.parse({
        schemaVersion: 1,
        productModelId,
        requestedModelId: explicit ? productModelId : null,
        modelSource: explicit ? "explicit" : "session",
        reasoningEffort: "high",
        reasoningSource: explicit ? "explicit" : "session",
        providerId: "xai",
        upstreamModelId: productModelId,
        wireApi: "responses",
        credentialSource: { kind: "workspace_connection", mechanism: "api_key" },
        billing: { upstreamPayer: "workspace", metering: "external" },
        definitionVersion: `sha256:${"b".repeat(64)}`,
      });
    const same = await runningChat(undefined, policy("xai/grok-4.5", true));
    const joined = await submit(same.value, "add_or_send", "same model", {
      turnExecutionPolicy: policy("xai/grok-4.5", false),
    });
    expect(joined.turn.metadata).toMatchObject({ addToTurnId: same.running.id });

    const other = await runningChat(undefined, policy("xai/grok-4.5", true));
    const apart = await submit(other.value, "add_or_send", "another model", {
      turnExecutionPolicy: policy("xai/grok-5", true),
    });
    expect(apart.turn.metadata).not.toHaveProperty("addToTurnId");

    const restricted = await runningChat(undefined, policy("xai/grok-4.5", true));
    const setupKey = await submit(restricted.value, "add_or_send", "restricted", {
      turnExecutionPolicy: TurnExecutionPolicyV1.parse({
        ...policy("xai/grok-4.5", true),
        credentialRestriction: "developer_setup",
      }),
    });
    expect(setupKey.turn.metadata).not.toHaveProperty("addToTurnId");
  });

  test("an attempt that lost its fence takes nothing; the message stays waiting", async () => {
    const { value, running } = await runningChat();
    const added = await submit(value, "add_or_send", "an update");
    const before = await historyRows(value);
    for (const stale of [
      { ...running, activeAttemptId: crypto.randomUUID() },
      { ...running, executionGeneration: running.executionGeneration + 1 },
    ]) {
      expect(await absorb(value, stale)).toEqual({ absorbed: 0, fenced: true, eventIds: [] });
    }
    expect(await historyRows(value)).toEqual(before);
    expect(await turnRow(value, added.turnId)).toMatchObject({ status: "queued" });
    expect(await hasPendingTurnAdditionForTurn(client.db, scopeOf(value, running.id))).toBe(true);
    const taken = await absorb(value, running);
    expect(taken).toMatchObject({ absorbed: 1, fenced: false });
    expect(taken.eventIds).toHaveLength(1);
  });

  test("has Send's receipt action, and a retry with the same key replays it", async () => {
    expect(humanPromptCommandAction("add_or_send")).toBe("prompt.send");
    expect(humanPromptCommandAction("steer_or_send")).toBe("prompt.steer");
    const { value, running } = await runningChat();
    const operationKey = crypto.randomUUID();
    const added = await submit(value, "add_or_send", "an update", { operationKey });
    const replay = await submit(value, "add_or_send", "an update", { operationKey });
    expect(replay.replay).toBe(true);
    expect(replay.turnId).toBe(added.turnId);
    expect(replay.routing).toBe("queued_for_execution");
    expect(replay.turn.metadata).toMatchObject({ addToTurnId: running.id });
    // The same key with another delivery is a different request.
    await expect(submit(value, "send", "an update", { operationKey })).rejects.toBeInstanceOf(
      SessionCommandIdempotencyError,
    );
  });
});
