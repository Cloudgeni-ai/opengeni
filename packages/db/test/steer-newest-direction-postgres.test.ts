import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  addSessionSystemUpdate,
  applySessionTurnSettlement,
  armSubscriptionCoreCapacityWait,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getActiveSessionHistoryItems,
  getSessionTurn,
  hasPendingSteerForTurn,
  listOutstandingSessionSystemUpdates,
  mutateSessionControlInTransaction,
  resolveWaitingSteer,
  steerQueuedTurnInTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceSessionActivityRls,
  type DbClient,
} from "../src";

// Of several Steers, the newest one given decides what the agent does next. An
// earlier one is read before it, in the same history, and never starts work of
// its own afterwards. Real PostgreSQL under the restricted runtime role.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("steer-newest-direction");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Kind = "typed" | "voice";

async function fixture() {
  const id = crypto.randomUUID();
  const subjectId = `user:${id}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "steer-newest",
    accountExternalId: id,
    accountName: "Newest Steer",
    workspaceExternalSource: "steer-newest",
    workspaceExternalId: id,
    workspaceName: "Newest Steer",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const session = await createSession(client.db, {
    ...scope,
    initialMessage: "initial",
    createdBy: { kind: "subject", subjectId },
    resources: [],
    metadata: {},
    model: "default-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const sessionId = session.id;
  const inSession = { ...scope, sessionId };
  const actor = { type: "human" as const, subjectId };

  const send = async (
    text: string,
    delivery: "send" | "steer" | "steer_or_send",
    options: { model?: string; kind?: Kind } = {},
  ) => {
    const accepted = await withWorkspaceSessionActivityRls(client.db, scope.workspaceId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          ...inSession,
          subjectId,
          actor,
          operationKey: crypto.randomUUID(),
          delivery,
          text,
          resources: [],
          ...(options.model ? { model: options.model } : {}),
          ...(options.kind === "voice"
            ? {
                turnMetadata: {
                  realtimeDelegation: {
                    realtimeId: crypto.randomUUID(),
                    connectionEpoch: 1,
                    delegationItemId: `delegation-${text}`,
                    ledgerEntryId: crypto.randomUUID(),
                  },
                },
              }
            : {}),
          reasoningEffortFallback: "medium",
          source: options.kind === "voice" ? "api" : "user",
        }),
      ),
    );
    return accepted.turnId;
  };
  const sendNow = async (turnId: string) => {
    const turn = await getSessionTurn(client.db, scope.workspaceId, turnId);
    await withWorkspaceSessionActivityRls(client.db, scope.workspaceId, (db) =>
      db.transaction((tx) =>
        steerQueuedTurnInTransaction(tx as unknown as typeof db, {
          ...inSession,
          turnId,
          expectedTurnVersion: turn!.version,
          actor,
          operationKey: crypto.randomUUID(),
        }),
      ),
    );
  };
  const control = async (action: "pause" | "resume") =>
    await withWorkspaceSessionActivityRls(client.db, scope.workspaceId, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as typeof db, {
          ...inSession,
          action,
          actor,
          operationKey: crypto.randomUUID(),
        }),
      ),
    );
  const claim = async () => {
    const attemptId = crypto.randomUUID();
    const result = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    return result.action === "claimed" ? { turn: result.turn, attemptId } : null;
  };
  type Claimed = NonNullable<Awaited<ReturnType<typeof claim>>>;
  const settle = async (claimed: Claimed, status: "superseded" | "completed") =>
    await applySessionTurnSettlement(client.db, scope.workspaceId, {
      sessionId,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId: claimed.attemptId,
      turnStatus: status,
      sessionStatus: status === "superseded" ? "queued" : "idle",
      activeTurnId: null,
      ...(status === "superseded" ? { requirePendingSteer: true } : {}),
      events:
        status === "superseded"
          ? [{ type: "turn.superseded", payload: { reason: "steer", atModelStep: true } }]
          : [{ type: "turn.completed", payload: {} }],
    });
  const history = async () =>
    (await getActiveSessionHistoryItems(client.db, scope.workspaceId, sessionId)).map((row) =>
      JSON.stringify(row.item),
    );
  /**
   * Works the queue as the worker does: a claimed turn that finds a Steer
   * pending hands over before its first model request, any other one answers.
   * With `blockedModel`, a turn on that model reaches a capacity wait instead.
   * Returns the turns that answered, with the messages their request read.
   */
  const run = async (options: { blockedModel?: string } = {}) => {
    const answered: Array<{ id: string; model: string; read: string[] }> = [];
    for (let step = 0; step < 10; step += 1) {
      const before = await history();
      const claimed = await claim();
      if (!claimed) return answered;
      const after = await history();
      // Nothing an earlier request sent is rewritten.
      expect(after.slice(0, before.length)).toEqual(before);
      const turnId = claimed.turn.id;
      if (claimed.turn.model === options.blockedModel) {
        await armSubscriptionCoreCapacityWait(client.db, "codex", {
          ...inSession,
          turnId,
          attemptId: claimed.attemptId,
          waitReason: "model_not_allowed",
          earliestResetAt: null,
          failurePayload: { code: "subscription_capacity_unavailable" },
        });
        if (!(await resolveWaitingSteer(client.db, { ...inSession, turnId })))
          throw new Error(`Stuck on ${claimed.turn.model}`);
        continue;
      }
      if (await hasPendingSteerForTurn(client.db, { ...inSession, turnId })) {
        expect(await settle(claimed, "superseded")).toMatchObject({ action: "settled" });
        continue;
      }
      expect(await settle(claimed, "superseded")).toMatchObject({
        action: "pending_steer_withdrawn",
      });
      await settle(claimed, "completed");
      answered.push({ id: turnId, model: claimed.turn.model, read: messages(after) });
    }
    throw new Error("The queue never drained");
  };
  return { ...inSession, shared, send, sendNow, control, claim, settle, run, history };
}

/** The fixture's messages, in history order. */
function messages(items: string[]): string[] {
  return items.flatMap((item) => item.match(/message-[a-z]+/g) ?? []);
}

describe("the newest Steer decides", () => {
  const pairs: Array<[Kind, Kind]> = [
    ["typed", "typed"],
    ["voice", "voice"],
    ["typed", "voice"],
    ["voice", "typed"],
  ];
  for (const delivery of ["steer", "steer_or_send"] as const) {
    test.each(pairs)(`%s then %s across a model change (${delivery})`, async (older, newer) => {
      const chat = await fixture();
      await chat.send("message-older", "steer", { model: "blocked-model", kind: older });
      const newest = await chat.send("message-newer", delivery, {
        model: "usable-model",
        kind: newer,
      });
      expect(await chat.run({ blockedModel: "blocked-model" })).toEqual([
        { id: newest, model: "usable-model", read: ["message-older", "message-newer"] },
      ]);
    });
  }

  test("three Steers of mixed kinds are read in order and only the last answers", async () => {
    const chat = await fixture();
    await chat.send("message-one", "steer", { kind: "voice", model: "model-one" });
    await chat.send("message-two", "steer", { model: "model-two" });
    const last = await chat.send("message-three", "steer", { kind: "voice", model: "model-three" });
    const later = await chat.send("message-later", "send");
    expect(await chat.run()).toEqual([
      { id: last, model: "model-three", read: ["message-one", "message-two", "message-three"] },
      // An ordinary queued Send keeps its own turn, after every Steer.
      {
        id: later,
        model: expect.any(String),
        read: ["message-one", "message-two", "message-three", "message-later"],
      },
    ]);
  });

  test.each(["typed", "voice"] as const)(
    "an older queued message Steered last takes over from a newer %s Steer",
    async (kind) => {
      const chat = await fixture();
      const promoted = await chat.send("message-queued", "send", { model: "queued-model" });
      await chat.send("message-newer", "steer", { kind, model: "newer-model" });
      await chat.sendNow(promoted);
      expect(await chat.run()).toEqual([
        { id: promoted, model: "queued-model", read: ["message-newer", "message-queued"] },
      ]);
    },
  );

  test("an older queued message Steered while a newer Steer runs takes over from it", async () => {
    const chat = await fixture();
    const promoted = await chat.send("message-queued", "send", { model: "queued-model" });
    await chat.send("message-newer", "steer", { kind: "voice", model: "newer-model" });
    const running = await chat.claim();
    const scope = { ...chat, turnId: running!.turn.id };
    expect(await hasPendingSteerForTurn(client.db, scope)).toBe(false);
    await chat.sendNow(promoted);
    expect(await hasPendingSteerForTurn(client.db, scope)).toBe(true);
    await chat.settle(running!, "superseded");
    expect(await chat.run()).toEqual([
      { id: promoted, model: "queued-model", read: ["message-newer", "message-queued"] },
    ]);
  });

  test.each(pairs)(
    "Pause and Resume keep the newest direction: %s then %s",
    async (older, newer) => {
      const chat = await fixture();
      await chat.send("message-older", "steer", { model: "blocked-model", kind: older });
      const newest = await chat.send("message-newer", "steer", {
        model: "usable-model",
        kind: newer,
      });
      await chat.control("pause");
      expect(await chat.claim()).toBeNull();
      await chat.control("resume");
      expect(await chat.run({ blockedModel: "blocked-model" })).toEqual([
        { id: newest, model: "usable-model", read: ["message-older", "message-newer"] },
      ]);
    },
  );

  test("a Steer older than the running direction does not take over from it", async () => {
    const chat = await fixture();
    const older = await chat.send("message-older", "steer", { kind: "voice" });
    const newer = await chat.send("message-newer", "steer", { kind: "voice" });
    // As a release that claimed by queue position left it: the newer runs first.
    await shared.admin`update session_turns set status = 'cancelled' where id = ${older}`;
    const running = await chat.claim();
    expect(running!.turn.id).toBe(newer);
    await shared.admin`update session_turns set status = 'queued' where id = ${older}`;
    expect(await hasPendingSteerForTurn(client.db, { ...chat, turnId: newer })).toBe(false);
    await chat.settle(running!, "completed");
    // It is still delivered.
    expect((await chat.run()).map((turn) => turn.id)).toEqual([older]);
  });

  // A voice delegation takes no session updates in, so an Agent Steer given
  // before it is still pending while it runs.
  test("an Agent Steer takes over from a voice request only when it is the newer one", async () => {
    const chat = await fixture();
    const agentSteer = async (instruction: string) => {
      const added = await addSessionSystemUpdate(client.db, {
        accountId: chat.accountId,
        workspaceId: chat.workspaceId,
        sessionId: chat.sessionId,
        kind: "agent_steer_instruction",
        classification: "action_required",
        sourceId: crypto.randomUUID(),
        dedupeKey: `agent-steer:${crypto.randomUUID()}`,
        summary: instruction,
        payload: {
          type: "agent_steer_instruction",
          instruction,
          operationId: crypto.randomUUID(),
        },
      });
      if (!added.added) throw new Error("Agent Steer was not added");
      return added.update.id;
    };
    const pending = async () =>
      (await listOutstandingSessionSystemUpdates(client.db, chat.workspaceId, chat.sessionId)).map(
        (update) => update.id,
      );

    const older = await agentSteer("older instruction");
    await chat.send("message-voice", "steer", { kind: "voice" });
    const running = await chat.claim();
    const scope = { ...chat, turnId: running!.turn.id };
    expect(await hasPendingSteerForTurn(client.db, scope)).toBe(false);
    // Not taken in and not lost.
    expect(await pending()).toEqual([older]);
    // A new Agent Steer replaces the pending one, as `steerAgentSession` does.
    await shared.admin`update session_system_updates set state = 'superseded' where id = ${older}`;
    const newer = await agentSteer("newer instruction");
    expect(await hasPendingSteerForTurn(client.db, scope)).toBe(true);
    expect(await pending()).toEqual([newer]);
  });
});
