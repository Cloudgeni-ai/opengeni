import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { McpPersonalConnectionDelegation } from "@opengeni/contracts";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  applySessionTurnSettlement,
  beginSessionRealtimeInTransaction,
  blockSessionWorkBeforeAttemptClaim,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getSessionQueueSnapshot,
  getSessionTurn,
  isSessionEventPersistenceError,
  peekSessionWork,
  steerAgentSessionInTransaction,
  stopSessionWorkstreamInTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceSessionActivityRls,
  type DbClient,
} from "../src";

// What a claim decides besides which work runs next: whose GitHub access a
// machine turn keeps, which holds an Agent Steer passes, and the event numbers
// and queue version it leaves behind. Real PostgreSQL under the restricted
// runtime role.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("claim-decision");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  // The harness installs pgcrypto in public. Accepting a person's connection
  // resolves its digest in the product schema.
  await shared.admin.unsafe(`alter extension pgcrypto set schema ${shared.schema}`);
  client = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Scope = { accountId: string; workspaceId: string; subjectId: string };
type Transaction = Parameters<typeof submitHumanPromptInTransaction>[0];

async function newWorkspace(): Promise<Scope> {
  const id = crypto.randomUUID();
  const subjectId = `user:${id}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "claim-decision",
    accountExternalId: id,
    accountName: "Claim decision",
    workspaceExternalSource: "claim-decision",
    workspaceExternalId: id,
    workspaceName: "Claim decision",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  return { accountId: grant.accountId, workspaceId: grant.workspaceId!, subjectId };
}

async function fixture(beside?: Scope) {
  const { accountId, workspaceId, subjectId } = beside ?? (await newWorkspace());
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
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
  const inSession = { accountId, workspaceId, sessionId };
  const transaction = async <T>(run: (tx: Transaction) => Promise<T>): Promise<T> =>
    await withWorkspaceSessionActivityRls(client.db, workspaceId, (db) =>
      db.transaction((tx) => run(tx as unknown as Transaction)),
    );

  const send = async (
    text: string,
    delivery: "send" | "steer" = "send",
    from: { subjectId: string; github?: McpPersonalConnectionDelegation } = { subjectId },
  ) => {
    const accepted = await transaction((tx) =>
      submitHumanPromptInTransaction(tx, {
        ...inSession,
        subjectId: from.subjectId,
        actor: { type: "human", subjectId: from.subjectId },
        personalConnectionDelegations: from.github ? [from.github] : [],
        operationKey: crypto.randomUUID(),
        delivery,
        text,
        resources: [],
        reasoningEffortFallback: "medium",
        source: "user",
      }),
    );
    return accepted.turnId;
  };
  const attempt = async () => {
    const attemptId = crypto.randomUUID();
    const result = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    return { result, attemptId };
  };
  const claim = async () => {
    const { result, attemptId } = await attempt();
    if (result.action !== "claimed") throw new Error(`Not claimed: ${result.reason}`);
    return { turn: result.turn, attemptId };
  };
  const settle = async (
    claimed: Awaited<ReturnType<typeof claim>>,
    failure?: { error: string; code: string },
  ) =>
    expect(
      await applySessionTurnSettlement(client.db, workspaceId, {
        sessionId,
        turnId: claimed.turn.id,
        triggerEventId: claimed.turn.triggerEventId,
        attemptId: claimed.attemptId,
        turnStatus: failure ? "failed" : "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        events: [
          failure
            ? { type: "turn.failed", payload: failure }
            : { type: "turn.completed", payload: {} },
        ],
      }),
    ).toMatchObject({ action: "settled" });
  const stop = async () =>
    await transaction((tx) =>
      stopSessionWorkstreamInTransaction(tx, {
        ...inSession,
        actor: { type: "human", subjectId },
        operationKey: crypto.randomUUID(),
      }),
    );
  const queueVersion = async () =>
    (await getSessionQueueSnapshot(client.db, workspaceId, sessionId))!.version;
  return {
    ...inSession,
    subjectId,
    transaction,
    send,
    attempt,
    claim,
    settle,
    stop,
    queueVersion,
  };
}

type Chat = Awaited<ReturnType<typeof fixture>>;

/** Another chat's running agent, started by the same person, which Steers `chat`. */
async function callerAgent(chat: Chat) {
  const caller = await fixture(chat);
  await caller.send("Work on it");
  const running = await caller.claim();
  return async (instruction: string): Promise<string> => {
    const steered = await chat.transaction((tx) =>
      steerAgentSessionInTransaction(tx, {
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
    );
    return steered.updateId;
  };
}

/** Makes a person an ordinary member of the chat's organization and workspace. */
async function addMember(chat: Chat, subjectId = `user:${crypto.randomUUID()}`): Promise<string> {
  const [personal] = await shared.admin`insert into workspaces (account_id, name)
    values (${chat.accountId}, ${`personal-${subjectId}`}) returning id`;
  await shared.admin`insert into organization_memberships
      (account_id, subject_id, role, status, personal_workspace_id, authorization_revision)
    values (${chat.accountId}, ${subjectId}, 'member', 'active', ${personal!.id}, 1)`;
  await shared.admin`insert into workspace_memberships
      (account_id, workspace_id, subject_id, role, permissions)
    values (${chat.accountId}, ${chat.workspaceId}, ${subjectId}, 'member',
      '["sessions:read","sessions:control"]'::jsonb)
    on conflict (workspace_id, subject_id) do nothing`;
  return subjectId;
}

/** The Steer's state and the turn that read it. */
async function steerState(updateId: string) {
  const [row] = await shared.admin<{ state: string; turn_id: string | null }[]>`
    select state, delivered_turn_id as turn_id from session_system_updates where id = ${updateId}`;
  return row!;
}

/** Starts a voice call whose lease ran out without a hang-up. */
async function abandonedCall(chat: Chat) {
  await chat.transaction((tx) =>
    beginSessionRealtimeInTransaction(tx, {
      accountId: chat.accountId,
      workspaceId: chat.workspaceId,
      sessionId: chat.sessionId,
      operationId: crypto.randomUUID(),
      ownerSubjectId: chat.subjectId,
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: "gpt-live-1-boulder-alpha",
      now: new Date(Date.now() - 60 * 60 * 1_000),
    }),
  );
}

describe("a machine turn's Your GitHub", () => {
  const repository = {
    kind: "repository",
    provider: "github",
    connectionType: "github_personal",
    uri: "https://github.com/octocat/private-repository",
    ref: "main",
    access: "read",
    repositoryId: "1",
    credentialBindingId: crypto.randomUUID(),
  };

  /** Connects the person's GitHub, and returns what they may give with a message. */
  async function yourGitHub(chat: Chat, ownerSubjectId: string) {
    const connectionId = crypto.randomUUID();
    await shared.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${chat.accountId}, true),
        set_config('opengeni.workspace_id', ${chat.workspaceId}, true),
        set_config('opengeni.subject_id', ${ownerSubjectId}, true)`;
      await tx`insert into connections
        (id, account_id, workspace_id, subject_id, provider_domain, kind, credential_encrypted)
        values (${connectionId}, ${chat.accountId}, ${chat.workspaceId}, ${ownerSubjectId},
          'github.com', 'oauth2', 'test-only')`;
    });
    const delegation: McpPersonalConnectionDelegation = {
      serverId: "github:personal",
      connectionId,
      originWorkspaceId: chat.workspaceId,
      ownerSubjectId,
      providerDomain: "github.com",
      kind: "oauth2",
      connectionType: "github_personal",
      personalGitHubRepositorySelection: {
        credentialBindingId: repository.credentialBindingId,
        connectionAuthorityGeneration: 1,
        selectionGeneration: 1,
        repositories: [
          {
            repositoryId: repository.repositoryId,
            fullName: "octocat/private-repository",
            canonicalUrl: repository.uri,
            ref: repository.ref,
            access: "read",
            selectionGeneration: 1,
          },
        ],
      },
    };
    return delegation;
  }

  /** A chat with a personal repository. */
  async function personalRepositoryChat() {
    const chat = await fixture();
    await addMember(chat, chat.subjectId);
    await shared.admin`update sessions set resources = ${shared.admin.json([repository])}
      where id = ${chat.sessionId}`;
    /** A person's finished message, sent with or without their Your GitHub. */
    const message = async (subjectId: string, github?: McpPersonalConnectionDelegation) => {
      const turnId = await chat.send("Look at the repository", "send", {
        subjectId,
        ...(github ? { github } : {}),
      });
      const claimed = await chat.claim();
      expect(claimed.turn.id).toBe(turnId);
      expect(claimed.turn.personalConnectionDelegations).toEqual(github ? [github] : []);
      await chat.settle(claimed);
    };
    /** What the turn of an Agent Steer sent for the chat's own person runs with. */
    const steeredAccess = async () => {
      await (
        await callerAgent(chat)
      )("Check the repository again");
      const { turn } = await chat.claim();
      expect(turn).toMatchObject({
        source: "system",
        initiatingHumanSubjectId: chat.subjectId,
      });
      return turn.personalConnectionDelegations;
    };
    return { chat, message, steeredAccess };
  }

  test("is what the same person gave the chat with their message", async () => {
    const { chat, message, steeredAccess } = await personalRepositoryChat();
    const own = await yourGitHub(chat, chat.subjectId);
    await message(chat.subjectId, own);
    expect(await steeredAccess()).toEqual([own]);
  });

  test("is still their own after another person's message", async () => {
    const { chat, message, steeredAccess } = await personalRepositoryChat();
    const own = await yourGitHub(chat, chat.subjectId);
    await message(chat.subjectId, own);
    const other = await addMember(chat);
    await message(other, await yourGitHub(chat, other));
    expect(await steeredAccess()).toEqual([own]);
  });

  test("is never taken from another person's message", async () => {
    const { chat, message, steeredAccess } = await personalRepositoryChat();
    await message(chat.subjectId);
    const other = await addMember(chat);
    await message(other, await yourGitHub(chat, other));
    expect(await steeredAccess()).toEqual([]);
  });
});

describe("an Agent Steer and a hold", () => {
  test("a Steer already waiting when compaction fails still runs", async () => {
    const chat = await fixture();
    const agentSteer = await callerAgent(chat);
    await chat.send("Start");
    const failing = await chat.claim();
    const steer = await agentSteer("Do this instead");
    await chat.settle(failing, {
      error: "checkpoint failed",
      code: "context_compaction_failed",
    });
    expect((await steerState(steer)).state).toBe("pending");
    const { turn } = await chat.claim();
    expect(turn.source).toBe("system");
    expect(await steerState(steer)).toEqual({ state: "delivered", turn_id: turn.id });
  });

  test("a Stop withdraws a waiting Steer, and one given after the Stop runs", async () => {
    const chat = await fixture();
    const agentSteer = await callerAgent(chat);
    const waiting = await agentSteer("Do this");
    await chat.stop();
    expect((await steerState(waiting)).state).toBe("cancelled");
    expect((await chat.attempt()).result).toEqual({ action: "unclaimed", reason: "no-work" });
    const later = await agentSteer("Do this instead");
    const { turn } = await chat.claim();
    expect(await steerState(later)).toEqual({ state: "delivered", turn_id: turn.id });
    expect((await steerState(waiting)).state).toBe("cancelled");
  });
});

test("a claim that ends an abandoned voice call numbers its events after the call's end", async () => {
  const chat = await fixture();
  await abandonedCall(chat);
  // Two older Steers, so that the claim writes several events at once.
  await chat.send("First", "steer");
  await chat.send("Second", "steer");
  const newest = await chat.send("Third", "steer");
  const { turn } = await chat.claim();
  expect(turn.id).toBe(newest);
  const events = await shared.admin<{ sequence: number; type: string }[]>`
    select sequence::int, type from session_events
    where session_id = ${chat.sessionId} order by sequence`;
  expect(events.map((event) => event.sequence)).toEqual(events.map((_, index) => index + 1));
  const types = events.map((event) => event.type);
  expect(types.slice(types.indexOf("session.realtime.ended"))).toEqual([
    "session.realtime.ended",
    "turn.superseded",
    "turn.superseded",
  ]);
  const [session] = await shared.admin`
    select session.status, session.active_turn_id, cursor.last_sequence::int
    from sessions session join session_event_cursors cursor on cursor.session_id = session.id
    where session.id = ${chat.sessionId}`;
  expect(session).toEqual({
    status: "running",
    active_turn_id: newest,
    last_sequence: events.length,
  });
  const [call] = await shared.admin`
    select state, end_reason from session_realtime_modes where session_id = ${chat.sessionId}`;
  expect(call).toEqual({ state: "ended", end_reason: "lease_expired" });
});

test("a retry refused before it picks a message reports none", async () => {
  const chat = await fixture();
  await abandonedCall(chat);
  const turnId = await chat.send("Start");
  // The first try picks the message and hits a serialization failure. The
  // second is refused while it ends the abandoned call, before it picks one.
  // Sequences keep counting when a transaction rolls back.
  await shared.admin.unsafe(`
    create sequence public.test_claim_tries;
    create function public.test_fail_first_try() returns trigger language plpgsql as $$
    begin
      if new.session_id = '${chat.sessionId}' then
        raise exception 'first try' using errcode = '40001';
      end if;
      return new;
    end $$;
    create trigger test_fail_first_try before insert on session_turn_attempts
      for each row execute function public.test_fail_first_try();
    create function public.test_refuse_second_try() returns trigger language plpgsql
    security definer as $$
    begin
      if new.session_id = '${chat.sessionId}' and new.type = 'session.realtime.ended'
        and nextval('public.test_claim_tries') > 1 then
        raise exception 'second try' using errcode = '42501';
      end if;
      return new;
    end $$;
    create trigger test_refuse_second_try before insert on session_events
      for each row execute function public.test_refuse_second_try();`);
  const failure = await chat.attempt().then(
    () => null,
    (error: unknown) => error,
  );
  if (!isSessionEventPersistenceError(failure)) throw new Error("The claim was not refused");
  expect(failure.details).toMatchObject({ sqlState: "42501", attempts: 2, turnIds: [] });
  expect((await getSessionTurn(client.db, chat.workspaceId, turnId))!.status).toBe("queued");
});

describe("the queue version", () => {
  test("rises by one when a queued message is claimed", async () => {
    const chat = await fixture();
    await chat.send("Start");
    const before = await chat.queueVersion();
    await chat.claim();
    expect(await chat.queueVersion()).toBe(before + 1);
  });

  test("rises by one when a machine turn takes over older Steers", async () => {
    const chat = await fixture();
    const agentSteer = await callerAgent(chat);
    const older = await chat.send("Older", "steer");
    // A Steer whose claim was refused yields to the newer Agent Steer.
    const peek = await peekSessionWork(client.db, chat.workspaceId, chat.sessionId, true);
    if (peek.kind !== "runnable" || !peek.admissionFence) throw new Error("Not runnable");
    expect(
      await blockSessionWorkBeforeAttemptClaim(client.db, chat.workspaceId, {
        accountId: chat.accountId,
        sessionId: chat.sessionId,
        workflowId: `session-${chat.sessionId}`,
        attemptId: crypto.randomUUID(),
        fence: peek.admissionFence,
        turnIds: [older],
        reason: "database_claim_rejected",
        sqlState: "42501",
      }),
    ).toMatchObject({ action: "blocked" });
    await agentSteer("Newer");
    const before = await chat.queueVersion();
    const { turn } = await chat.claim();
    expect(turn.source).toBe("system");
    expect((await getSessionTurn(client.db, chat.workspaceId, older))!.status).toBe("superseded");
    expect(await chat.queueVersion()).toBe(before + 1);
  });

  test("stays when a machine turn leaves the queue alone", async () => {
    const chat = await fixture();
    await (
      await callerAgent(chat)
    )("Check it");
    const before = await chat.queueVersion();
    await chat.claim();
    expect(await chat.queueVersion()).toBe(before);
  });
});
