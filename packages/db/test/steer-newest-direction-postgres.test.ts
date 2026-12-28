import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  acceptSessionHumanInputResponse,
  applySessionTurnSettlement,
  armSubscriptionCoreCapacityWait,
  blockSessionWorkBeforeAttemptClaim,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  ensureExternalIdentity,
  failSessionWorkBeforeAttemptClaim,
  getActiveSessionHistoryItems,
  getSessionQueueSnapshot,
  getSessionTurn,
  hasPendingSteerForTurn,
  isSessionEventPersistenceError,
  listOutstandingSessionSystemUpdates,
  mutateSessionControlInTransaction,
  peekSessionWork,
  requestSessionArchive,
  resolveWaitingSteer,
  sessionLatestTurnsForSessions,
  steerAgentSessionInTransaction,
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

async function fixture(beside?: { accountId: string; workspaceId: string; subjectId: string }) {
  const id = crypto.randomUUID();
  const subjectId = beside?.subjectId ?? `user:${id}`;
  const newWorkspace = async () => {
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
    return { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  };
  const scope = beside
    ? { accountId: beside.accountId, workspaceId: beside.workspaceId }
    : await newWorkspace();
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
    options: { model?: string; kind?: Kind; from?: string } = {},
  ) => {
    const sender = options.from ?? subjectId;
    const accepted = await withWorkspaceSessionActivityRls(client.db, scope.workspaceId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          ...inSession,
          subjectId: sender,
          actor: { type: "human", subjectId: sender },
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
  const claim = async (
    trigger: Parameters<typeof claimSessionWorkForAttempt>[2]["trigger"] = { kind: "next" },
  ) => {
    const attemptId = crypto.randomUUID();
    const result = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger,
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
  return { ...inSession, subjectId, shared, send, sendNow, control, claim, settle, run, history };
}

type Chat = Awaited<ReturnType<typeof fixture>>;

/** Another chat's running agent, which Steers `chat` with an instruction. */
async function callerAgent(chat: Chat) {
  const caller = await fixture(chat);
  await caller.send("message-caller", "send");
  const running = (await caller.claim())!;
  return async (instruction: string): Promise<string> => {
    const steered = await withWorkspaceSessionActivityRls(client.db, chat.workspaceId, (db) =>
      db.transaction((tx) =>
        steerAgentSessionInTransaction(tx as unknown as typeof db, {
          accountId: chat.accountId,
          workspaceId: chat.workspaceId,
          targetSessionId: chat.sessionId,
          actor: {
            type: "agent_attempt",
            sessionId: caller.sessionId,
            turnId: running.turn.id,
            attemptId: running.attemptId,
            executionGeneration: running.turn.executionGeneration,
          },
          operationKey: crypto.randomUUID(),
          instruction,
        }),
      ),
    );
    return steered.updateId;
  };
}

type Refusal = Pick<
  Parameters<typeof blockSessionWorkBeforeAttemptClaim>[2],
  "reason" | "sqlState"
>;

/** Another member of the chat's workspace and its organization. */
async function addMember(chat: Chat): Promise<string> {
  const subjectId = `user:${crypto.randomUUID()}`;
  const [personal] = await shared.admin`insert into workspaces (account_id, name)
    values (${chat.accountId}, ${`personal-${subjectId}`}) returning id`;
  await shared.admin`insert into organization_memberships
      (account_id, subject_id, role, status, personal_workspace_id, authorization_revision)
    values (${chat.accountId}, ${subjectId}, 'member', 'active', ${personal!.id}, 1)`;
  await shared.admin`insert into workspace_memberships
      (account_id, workspace_id, subject_id, role, permissions)
    values (${chat.accountId}, ${chat.workspaceId}, ${subjectId}, 'member',
      '["sessions:read","sessions:control"]'::jsonb)`;
  return subjectId;
}

/** Nothing is queued, running or blocked, for any reader that asks. */
async function expectIdle(chat: Chat, latest: { id: string; status: string }) {
  expect(await chat.claim()).toBeNull();
  expect((await peekSessionWork(client.db, chat.workspaceId, chat.sessionId)).kind).not.toBe(
    "runnable",
  );
  const queue = await getSessionQueueSnapshot(client.db, chat.workspaceId, chat.sessionId);
  expect(queue!.items).toEqual([]);
  const latestTurns = await withWorkspaceSessionActivityRls(client.db, chat.workspaceId, (db) =>
    sessionLatestTurnsForSessions(db, chat.workspaceId, [chat.sessionId]),
  );
  expect(latestTurns.get(chat.sessionId)).toMatchObject(latest);
  // Archive asks before it takes along a sub-chat that is still in use. Far
  // enough ahead, a recent message alone no longer counts as in use.
  const parent = await fixture(chat);
  await shared.admin.begin(async (tx) => {
    // A chat's parent is otherwise fixed when it is created.
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set parent_session_id = ${parent.sessionId}
      where id = ${chat.sessionId}`;
  });
  const archived = await requestSessionArchive(
    client.db,
    { ...chat, sessionId: parent.sessionId },
    new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000),
  );
  expect(archived!.sessionIds).toContain(chat.sessionId);
}

const status = async (chat: Chat, turnId: string) =>
  (await getSessionTurn(client.db, chat.workspaceId, turnId))!.status;

/** Makes the database refuse chosen turns' claims, as lost membership or a missing grant does. */
async function refuseClaims(chat: Chat) {
  await shared.admin.unsafe(`
    create table if not exists public.test_refused_turns (turn_id uuid primary key);
    grant select on public.test_refused_turns to public;
    create or replace function public.test_refuse_turn() returns trigger language plpgsql as $$
    begin
      if exists (select 1 from public.test_refused_turns where turn_id = new.turn_id) then
        raise exception 'claim refused' using errcode = '42501';
      end if;
      return new;
    end $$;
    create or replace trigger test_refuse_turn before insert on session_turn_attempts
      for each row execute function public.test_refuse_turn();`);
  /** The claim fails. Returns the worker's record of it, which may repeat. */
  const claimFails = async (
    reason: Refusal = { reason: "database_claim_rejected", sqlState: "42501" },
  ) => {
    const peek = await peekSessionWork(client.db, chat.workspaceId, chat.sessionId, true);
    if (peek.kind !== "runnable" || !peek.admissionFence) throw new Error("Not runnable");
    const fence = peek.admissionFence;
    const failure = await chat.claim().then(
      () => null,
      (error: unknown) => error,
    );
    if (!isSessionEventPersistenceError(failure)) throw new Error("The claim was not refused");
    const turnIds = failure.details.turnIds ?? [];
    const attemptId = crypto.randomUUID();
    return (attempt: string = attemptId) =>
      blockSessionWorkBeforeAttemptClaim(client.db, chat.workspaceId, {
        accountId: chat.accountId,
        sessionId: chat.sessionId,
        workflowId: `session-${chat.sessionId}`,
        attemptId: attempt,
        fence,
        turnIds,
        ...reason,
      });
  };
  return {
    refuse: async (turnId: string) => {
      await shared.admin`insert into public.test_refused_turns values (${turnId})`;
    },
    restore: async () => {
      await shared.admin`delete from public.test_refused_turns`;
    },
    claimFails,
    /** The claim fails, and the worker records the block. */
    claimIsRefused: async (
      reason?: Refusal,
      outcome: "blocked" | "stale" = "blocked",
    ): Promise<void> => {
      expect(await (await claimFails(reason))()).toMatchObject({ action: outcome });
    },
  };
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
    const agentSteer = await callerAgent(chat);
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
    // A new Agent Steer replaces the pending one.
    const newer = await agentSteer("newer instruction");
    expect(await hasPendingSteerForTurn(client.db, scope)).toBe(true);
    expect(await pending()).toEqual([newer]);
  });

  const refusals: Refusal[] = [
    { reason: "initiator_membership_required", sqlState: "OG001" },
    { reason: "personal_resource_grant_required", sqlState: "OG002" },
    { reason: "database_claim_rejected", sqlState: "42501" },
  ];
  test.each(refusals)(
    "a refused older Steer is read before the newer one and never runs ($reason)",
    async (reason) => {
      const chat = await fixture();
      const refusal = await refuseClaims(chat);
      const refused = await chat.send("message-refused", "steer", { model: "old-model" });
      await refusal.refuse(refused);
      await refusal.claimIsRefused(reason);
      // Alone, it is tried again on every explicit recheck.
      await chat.control("resume");
      await refusal.claimIsRefused(reason);
      const newest = await chat.send("message-newest", "steer", { model: "new-model" });
      expect(await chat.run()).toEqual([
        { id: newest, model: "new-model", read: ["message-refused", "message-newest"] },
      ]);
      expect(await status(chat, refused)).toBe("superseded");
      const events = await shared.admin`select payload from session_events
        where turn_id = ${refused} and type = 'turn.superseded'`;
      expect(events).toHaveLength(1);
      expect(events.map((event) => event.payload)).toMatchObject([
        { reason: "steer", targetTurnId: newest, beforeAttempt: true },
      ]);
      // Access returning starts nothing.
      await refusal.restore();
      await chat.control("resume");
      await expectIdle(chat, { id: newest, status: "completed" });
    },
  );

  test("several refused Steers are read in the order given, between the ones that run", async () => {
    const chat = await fixture();
    const refusal = await refuseClaims(chat);
    const refuseNext = async (text: string, kind: Kind) => {
      const turnId = await chat.send(text, "steer", { kind });
      await refusal.refuse(turnId);
      await refusal.claimIsRefused();
      return turnId;
    };
    const refused = [
      await refuseNext("message-one", "voice"),
      await refuseNext("message-two", "typed"),
      await refuseNext("message-three", "voice"),
    ];
    // Given last but one: it is read by the turn after it, not before it.
    const middle = await chat.send("message-four", "steer");
    await chat.sendNow(refused[1]!);
    await shared.admin`update session_turns
      set metadata = metadata || '{"claimRefusal":"refused"}'::jsonb where id = ${refused[1]!}`;
    const newest = await chat.send("message-five", "steer");
    expect(await chat.run()).toEqual([
      {
        id: newest,
        model: "default-model",
        read: ["message-one", "message-three", "message-four", "message-two", "message-five"],
      },
    ]);
    for (const turnId of [...refused, middle])
      expect(await status(chat, turnId)).toBe("superseded");
    await expectIdle(chat, { id: newest, status: "completed" });
  });

  test("another person's refused Steer is read as theirs while they have access", async () => {
    const chat = await fixture();
    const refusal = await refuseClaims(chat);
    const member = await addMember(chat);
    const refused = await chat.send("message-theirs", "steer", { from: member });
    await refusal.refuse(refused);
    await refusal.claimIsRefused(refusals[0]);
    const newest = await chat.send("message-mine", "steer");
    expect(await chat.run()).toEqual([
      { id: newest, model: "default-model", read: ["message-theirs", "message-mine"] },
    ]);
    expect(await status(chat, refused)).toBe("superseded");
    await expectIdle(chat, { id: newest, status: "completed" });
  });

  test.each([
    { newer: "a person's Steer", agent: false },
    { newer: "an Agent Steer", agent: true },
  ])("a refused Steer from someone who left is withdrawn unread by $newer", async ({ agent }) => {
    const chat = await fixture();
    const refusal = await refuseClaims(chat);
    const agentSteer = await callerAgent(chat);
    const member = await addMember(chat);
    const mine = await chat.send("message-mine", "steer");
    await refusal.refuse(mine);
    await refusal.claimIsRefused();
    const theirs = await chat.send("message-theirs", "steer", { from: member });
    await refusal.refuse(theirs);
    await refusal.claimIsRefused();
    await shared.admin`delete from workspace_memberships where subject_id = ${member}`;
    if (agent) await agentSteer("newer instruction");
    else await chat.send("message-newest", "steer");
    const [answered] = await chat.run();
    expect(answered!.read).toEqual(agent ? ["message-mine"] : ["message-mine", "message-newest"]);
    expect(await status(chat, mine)).toBe("superseded");
    expect(await getSessionTurn(client.db, chat.workspaceId, theirs)).toMatchObject({
      status: "cancelled",
      cancelReason: "authority_changed",
    });
    const events = await shared.admin`select payload from session_events
        where turn_id = ${theirs} and type = 'session.queue.changed' order by sequence desc limit 1`;
    expect(events[0]!.payload).toMatchObject({
      operation: "delete",
      turnId: theirs,
      reason: "authority_changed",
    });
    // They come back: nothing runs later.
    await refusal.restore();
    await chat.control("resume");
    await expectIdle(chat, { id: answered!.id, status: "completed" });
  });

  test.each([
    { person: "a product user in their own Personal workspace", personal: true },
    { person: "someone known only from a host's signed token", personal: false },
  ])("a refused Steer from $person is read, not withdrawn", async ({ personal }) => {
    let chat = await fixture();
    let sender = `user:host-${crypto.randomUUID()}`;
    if (personal) {
      const identity = await ensureExternalIdentity(client.db, {
        accountId: chat.accountId,
        externalId: crypto.randomUUID(),
        source: "product",
      });
      sender = identity.subjectId;
      chat = await fixture({
        accountId: chat.accountId,
        workspaceId: identity.personalWorkspaceId,
        subjectId: sender,
      });
    }
    const refusal = await refuseClaims(chat);
    const refused = await chat.send("message-refused", "steer", { from: sender });
    await refusal.refuse(refused);
    await refusal.claimIsRefused();
    const newest = await chat.send("message-newest", "steer", { from: sender });
    expect(await chat.run()).toEqual([
      { id: newest, model: "default-model", read: ["message-refused", "message-newest"] },
    ]);
    expect(await status(chat, refused)).toBe("superseded");
  });

  test("a refused Steer from a suspended product user is withdrawn unread", async () => {
    const chat = await fixture();
    const refusal = await refuseClaims(chat);
    const { subjectId } = await ensureExternalIdentity(client.db, {
      accountId: chat.accountId,
      externalId: crypto.randomUUID(),
      source: "product",
    });
    const refused = await chat.send("message-refused", "steer", { from: subjectId });
    await refusal.refuse(refused);
    await refusal.claimIsRefused();
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update organization_memberships set status = 'suspended'
        where subject_id = ${subjectId}`;
    });
    await chat.send("message-newest", "steer");
    expect((await chat.run()).map((turn) => turn.read)).toEqual([["message-newest"]]);
    expect(await status(chat, refused)).toBe("cancelled");
  });

  test.each(pairs)(
    "a refusal lets a newer Steer already waiting run at once: %s then %s",
    async (older, newer) => {
      const chat = await fixture();
      const refusal = await refuseClaims(chat);
      const refused = await chat.send("message-older", "steer", { kind: older });
      const other = await addMember(chat);
      // Another person's, so that the two are never one claim.
      const newest = await chat.send("message-newer", "steer", { kind: newer, from: other });
      await refusal.refuse(refused);
      await refusal.claimIsRefused(undefined, "stale");
      const session = await shared.admin`select admission_block, status from sessions
        where id = ${chat.sessionId}`;
      expect(session[0]).toMatchObject({ admission_block: null, status: "queued" });
      expect(await chat.run()).toEqual([
        { id: newest, model: "default-model", read: ["message-older", "message-newer"] },
      ]);
      expect(await status(chat, refused)).toBe("superseded");
      await expectIdle(chat, { id: newest, status: "completed" });
    },
  );

  test.each(["one after the other", "at once"])(
    "recording a refusal again, %s, leaves the newer Steer that nobody tried",
    async (order) => {
      const chat = await fixture();
      const refusal = await refuseClaims(chat);
      const refused = await chat.send("message-older", "steer", { kind: "voice" });
      const newest = await chat.send("message-newer", "steer", { kind: "voice" });
      await refusal.refuse(refused);
      const record = await refusal.claimFails();
      // Another claimer that tried the same turn records it too.
      const otherClaimer = await refusal.claimFails();
      const calls = [
        () => record(),
        () => record(),
        () => record(crypto.randomUUID()),
        () => otherClaimer(),
      ];
      const results = order === "at once" ? await Promise.all(calls.map((call) => call())) : [];
      if (order !== "at once") for (const call of calls) results.push(await call());
      expect(results).toEqual(calls.map(() => ({ action: "stale", events: [] })));
      const rows = await shared.admin`select id, status, metadata->>'claimRefusal' as refusal
        from session_turns where session_id = ${chat.sessionId} order by id`;
      expect(new Map(rows.map((row) => [row.id, [row.status, row.refusal]]))).toEqual(
        new Map([
          [refused, ["queued", "refused"]],
          [newest, ["queued", null]],
        ]),
      );
      const session = await shared.admin`select admission_block, status from sessions
        where id = ${chat.sessionId}`;
      expect(session[0]).toMatchObject({ admission_block: null, status: "queued" });
      expect(await chat.run()).toEqual([
        { id: newest, model: "default-model", read: ["message-older", "message-newer"] },
      ]);
      // A late repeat changes nothing either.
      expect((await record()).action).toBe("stale");
      await expectIdle(chat, { id: newest, status: "completed" });
    },
  );

  test("recording a refusal again while an Agent Steer waits leaves that one runnable", async () => {
    const chat = await fixture();
    const refusal = await refuseClaims(chat);
    const agentSteer = await callerAgent(chat);
    const refused = await chat.send("message-older", "steer", { kind: "voice" });
    await refusal.refuse(refused);
    await agentSteer("newer instruction");
    const record = await refusal.claimFails();
    expect((await record()).action).toBe("stale");
    expect((await record()).action).toBe("stale");
    expect((await chat.claim())!.turn.source).toBe("system");
  });

  test("without the turns that failed, as from an earlier release's worker, no Steer is refused", async () => {
    const chat = await fixture();
    const refusal = await refuseClaims(chat);
    const refused = await chat.send("message-older", "steer", { kind: "voice" });
    await refusal.refuse(refused);
    const peek = await peekSessionWork(client.db, chat.workspaceId, chat.sessionId, true);
    if (peek.kind !== "runnable" || !peek.admissionFence) throw new Error("Not runnable");
    const { action } = await blockSessionWorkBeforeAttemptClaim(client.db, chat.workspaceId, {
      accountId: chat.accountId,
      sessionId: chat.sessionId,
      workflowId: `session-${chat.sessionId}`,
      attemptId: crypto.randomUUID(),
      fence: peek.admissionFence,
      reason: "database_claim_rejected",
      sqlState: "42501",
    });
    expect(action).toBe("blocked");
    expect(
      (await getSessionTurn(client.db, chat.workspaceId, refused))!.metadata,
    ).not.toHaveProperty("claimRefusal");
  });

  test("of three Steers waiting together, a refused middle one is read between the others", async () => {
    const chat = await fixture();
    const refusal = await refuseClaims(chat);
    const first = await chat.send("message-one", "steer", { kind: "voice" });
    const refused = await chat.send("message-two", "steer", { kind: "voice" });
    const newest = await chat.send("message-three", "steer", { kind: "voice" });
    await refusal.refuse(refused);
    const running = await chat.claim();
    expect(running!.turn.id).toBe(first);
    expect(await hasPendingSteerForTurn(client.db, { ...chat, turnId: first })).toBe(true);
    await chat.settle(running!, "superseded");
    await refusal.claimIsRefused(undefined, "stale");
    expect(await chat.run()).toEqual([
      {
        id: newest,
        model: "default-model",
        read: ["message-one", "message-two", "message-three"],
      },
    ]);
    await expectIdle(chat, { id: newest, status: "completed" });
  });

  test("a refusal lets an Agent Steer already waiting run, and parks when nothing can", async () => {
    const chat = await fixture();
    const refusal = await refuseClaims(chat);
    const agentSteer = await callerAgent(chat);
    const refused = [
      await chat.send("message-one", "steer", { kind: "voice" }),
      await chat.send("message-two", "steer", { kind: "voice" }),
    ];
    for (const turnId of refused) await refusal.refuse(turnId);
    await refusal.claimIsRefused(undefined, "stale");
    await refusal.claimIsRefused();
    await chat.control("resume");
    await refusal.claimIsRefused();
    const last = await chat.send("message-three", "steer", { kind: "voice" });
    await refusal.refuse(last);
    await agentSteer("newer instruction");
    await refusal.claimIsRefused(undefined, "stale");
    const running = await chat.claim();
    expect(running!.turn.source).toBe("system");
    expect(messages(await chat.history())).toEqual(["message-one", "message-two", "message-three"]);
  });

  test("a claim that fails after writing the refused message leaves nothing behind", async () => {
    const chat = await fixture();
    const refusal = await refuseClaims(chat);
    const refused = await chat.send("message-refused", "steer");
    await refusal.refuse(refused);
    await refusal.claimIsRefused();
    const newest = await chat.send("message-newest", "steer");
    const before = await chat.history();
    // The refused message's history row and receipt come before this row.
    await shared.admin.unsafe(`
      create function public.test_crash_claim() returns trigger language plpgsql as $$
      begin raise exception 'claim crashed' using errcode = 'XX000'; end $$;
      create trigger test_crash_claim before update of active_turn_id on sessions
        for each row when (new.id = '${chat.sessionId}' and new.active_turn_id is not null)
        execute function public.test_crash_claim();`);
    let failure: unknown = null;
    await chat.claim().catch((error: unknown) => {
      failure = error;
    });
    expect(failure).not.toBeNull();
    await shared.admin.unsafe(`drop trigger test_crash_claim on sessions;
      drop function public.test_crash_claim()`);
    expect(await chat.history()).toEqual(before);
    expect(await status(chat, refused)).toBe("queued");
    // The retry reads it once.
    expect(await chat.run()).toEqual([
      { id: newest, model: "default-model", read: ["message-refused", "message-newest"] },
    ]);
    await expectIdle(chat, { id: newest, status: "completed" });
  });

  test("a refused Steer stays refused when the newer one fails before its claim", async () => {
    const chat = await fixture();
    const refusal = await refuseClaims(chat);
    const refused = await chat.send("message-refused", "steer");
    await refusal.refuse(refused);
    await refusal.claimIsRefused();
    const failing = await chat.send("message-failing", "steer");
    expect(
      await failSessionWorkBeforeAttemptClaim(client.db, chat.workspaceId, {
        accountId: chat.accountId,
        sessionId: chat.sessionId,
        workflowId: `session-${chat.sessionId}`,
        trigger: { kind: "next" },
        error: "Agent turn admission failed before attempt claim.",
        admissionFailure: { disposition: "permanent", code: "claim_invariant" },
      }),
    ).toMatchObject({ action: "failed", turnId: failing });
    expect(await status(chat, refused)).toBe("queued");
    expect(messages(await chat.history())).toEqual([]);
    // Nothing newer took effect, so it is next again and runs once it may.
    expect((await peekSessionWork(client.db, chat.workspaceId, chat.sessionId)).kind).toBe(
      "runnable",
    );
    await refusal.restore();
    expect(await chat.run()).toEqual([
      { id: refused, model: "default-model", read: ["message-refused"] },
    ]);
    await expectIdle(chat, { id: refused, status: "completed" });
  });

  test("refused Steers run in the order given once access returns, when nothing newer ran", async () => {
    const chat = await fixture();
    const refusal = await refuseClaims(chat);
    const older = await chat.send("message-older", "steer", { kind: "voice" });
    await refusal.refuse(older);
    await refusal.claimIsRefused();
    const newer = await chat.send("message-newer", "steer", { kind: "voice" });
    await refusal.refuse(newer);
    await refusal.claimIsRefused();
    await refusal.restore();
    await chat.control("resume");
    expect(await chat.run()).toEqual([
      { id: newer, model: "default-model", read: ["message-older", "message-newer"] },
    ]);
  });

  test("a refused Steer yields to a newer Agent Steer", async () => {
    const chat = await fixture();
    const refusal = await refuseClaims(chat);
    const agentSteer = await callerAgent(chat);
    const refused = await chat.send("message-refused", "steer", { kind: "voice" });
    await refusal.refuse(refused);
    await refusal.claimIsRefused();
    await agentSteer("newer instruction");
    const running = await chat.claim();
    expect(running!.turn.source).toBe("system");
    const read = (await chat.history()).map(
      (item) => item.match(/message-refused|newer instruction/)?.[0],
    );
    expect(read).toEqual(["message-refused", "newer instruction"]);
    expect(await status(chat, refused)).toBe("superseded");
    expect(await hasPendingSteerForTurn(client.db, { ...chat, turnId: running!.turn.id })).toBe(
      false,
    );
    await chat.settle(running!, "completed");
    await expectIdle(chat, { id: running!.turn.id, status: "completed" });
  });

  test("a Steer waiting before a question is still waiting after its answer", async () => {
    const chat = await fixture();
    await chat.send("message-working", "send");
    const asking = await chat.claim();
    const turnId = asking!.turn.id;
    const waiting = await chat.send("message-newer", "steer");
    const requestId = crypto.randomUUID();
    await applySessionTurnSettlement(client.db, chat.workspaceId, {
      sessionId: chat.sessionId,
      turnId,
      triggerEventId: asking!.turn.triggerEventId,
      attemptId: asking!.attemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: turnId,
      runState: {
        serializedRunState: JSON.stringify({ version: 1, interrupted: true }),
        pendingApprovals: [],
        humanInputRequests: [
          {
            id: requestId,
            toolCallId: "question-call",
            questions: [
              {
                id: "note",
                kind: "text",
                prompt: "Anything else?",
                options: [],
                required: false,
                allowOther: false,
              },
            ],
            allowSkip: true,
            expiresAt: null,
          },
        ],
      },
      events: [{ type: "session.status.changed", payload: { status: "requires_action" } }],
    });
    // The worker ended before it handed the question over to the Steer.
    const accepted = await acceptSessionHumanInputResponse(client.db, {
      accountId: chat.accountId,
      workspaceId: chat.workspaceId,
      sessionId: chat.sessionId,
      requestId,
      response: { outcome: "answered", answers: [{ questionId: "note", values: ["Go on"] }] },
      respondedBy: chat.subjectId,
    });
    if (accepted.action !== "accepted") throw new Error(`Answer was ${accepted.action}`);
    const [answer] = await shared.admin`select id from session_events
      where session_id = ${chat.sessionId} and type = 'user.humanInputResponse'`;
    const resumed = await chat.claim({ kind: "approval", triggerEventId: answer!.id });
    expect(resumed!.turn.id).toBe(turnId);
    expect(await hasPendingSteerForTurn(client.db, { ...chat, turnId })).toBe(true);
    await chat.settle(resumed!, "superseded");
    expect((await chat.run()).map((turn) => turn.id)).toEqual([waiting]);
  });

  test("a message sent now by an earlier release counts from when it was sent now", async () => {
    const chat = await fixture();
    const promoted = await chat.send("message-queued", "send", { model: "queued-model" });
    await chat.send("message-newer", "steer", { kind: "voice", model: "newer-model" });
    const running = await chat.claim();
    await chat.sendNow(promoted);
    // An earlier release leaves only its `steer_requested` event.
    await shared.admin`update session_turns set metadata = metadata - 'steeredSequence'
      where id = ${promoted}`;
    expect(await hasPendingSteerForTurn(client.db, { ...chat, turnId: running!.turn.id })).toBe(
      true,
    );
    await chat.settle(running!, "superseded");
    expect(await chat.run()).toEqual([
      { id: promoted, model: "queued-model", read: ["message-newer", "message-queued"] },
    ]);
  });
});
