import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type {
  ConnectionAccountIntent,
  McpPersonalConnectionDelegation,
  SessionTurnSurface,
} from "@opengeni/contracts";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  activateSessionRealtimeConnectionInTransaction,
  applySessionTurnSettlement,
  appendSessionEvents,
  beginSessionRealtimeInTransaction,
  bootstrapWorkspace,
  claimSessionRealtimeConnectionInTransaction,
  claimSessionWorkForAttempt,
  completeSessionRealtimeConnectionInTransaction,
  createDb,
  createSession,
  deleteSessionQueueItemInTransaction,
  editQueuedTurnInTransaction,
  endSessionRealtimeInTransaction,
  getSession,
  getSessionTurn,
  getSessionTurnConnectionAccountIntent,
  getSessionTurnMcpAccountBindings,
  getSessionTurnSurfaces,
  initializeSessionStartAtomically,
  markSessionAttemptQuiesced,
  materializeGoalContinuation,
  settleSessionAttemptInterruptions,
  steerAgentSessionInTransaction,
  stopSessionWorkstreamInTransaction,
  submitHumanPromptInTransaction,
  syncSessionRealtimeLedgerInTransaction,
  updateSessionCoordinationWithEvent,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "../src";
import { realtimeConnectionFixture } from "./realtime-connection-fixture";

// Which message is a person's latest in a chat. A message's position is its
// place in the queue, so one sent after a machine turn can have a lower one.
// Real PostgreSQL under the restricted runtime role.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("your-github-latest");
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

type Transaction = Parameters<typeof submitHumanPromptInTransaction>[0];
type Scope = { accountId: string; workspaceId: string; subjectId: string };
type GitHub = McpPersonalConnectionDelegation;
type OtherAccounts = Awaited<ReturnType<typeof realtimeConnectionFixture>>;
type Agent = {
  type: "agent_attempt";
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
};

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

async function newWorkspace(): Promise<Scope> {
  const id = crypto.randomUUID();
  const subjectId = `user:${id}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "your-github-latest",
    accountExternalId: id,
    accountName: "Your GitHub",
    workspaceExternalSource: "your-github-latest",
    workspaceExternalId: id,
    workspaceName: "Your GitHub",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  return { accountId: grant.accountId, workspaceId: grant.workspaceId!, subjectId };
}

/** A chat of the person, or one `createdBy` an agent of theirs, which starts with its first message. */
async function openChat(beside?: Scope, createdBy?: { agent: Agent; github: GitHub | null }) {
  const { accountId, workspaceId, subjectId } = beside ?? (await newWorkspace());
  const { id: sessionId } = await createSession(client.db, {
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
    ...(createdBy
      ? {
          parentSessionId: createdBy.agent.sessionId,
          createdByActor: createdBy.agent,
          personalConnectionDelegations: createdBy.github ? [createdBy.github] : [],
        }
      : {}),
  });
  if (createdBy) {
    await initializeSessionStartAtomically(client.db, {
      accountId,
      workspaceId,
      sessionId,
      clientEventId: `initial:${sessionId}`,
      reasoningEffortFallback: "medium",
      createdEventPayload: {},
      surface: "agent",
      goal: { text: "Keep the repository healthy", mutationPolicy: "preserve_intent" },
    });
  }
  const inSession = { accountId, workspaceId, sessionId };
  const transaction = async <T>(run: (tx: Transaction) => Promise<T>): Promise<T> =>
    await withWorkspaceSubjectSessionActivityRls(client.db, workspaceId, subjectId, (db) =>
      db.transaction((tx) => run(tx as unknown as Transaction)),
    );
  const send = async (
    github: GitHub | null,
    options: {
      from?: string;
      as?: Agent;
      delivery?: "send" | "steer";
      source?: "user" | "api";
      surface?: SessionTurnSurface;
      turnMetadata?: Record<string, unknown>;
      expectedDraftRevision?: number;
      other?: OtherAccounts;
      connectionAccountIntent?: ConnectionAccountIntent;
    } = {},
  ): Promise<string> => {
    const { from = subjectId, as, delivery = "send", source = "user", other, ...rest } = options;
    const accepted = await transaction((tx) =>
      submitHumanPromptInTransaction(tx, {
        ...inSession,
        subjectId: from,
        actor: as ?? { type: "human", subjectId: from },
        personalConnectionDelegations: [
          ...(github ? [github] : []),
          ...(other?.personalConnectionDelegations ?? []),
        ],
        ...(other ? { mcpAccountBindings: other.mcpAccountBindings } : {}),
        operationKey: crypto.randomUUID(),
        delivery,
        text: "Look at the repository",
        resources: [],
        reasoningEffortFallback: "medium",
        source,
        ...rest,
      }),
    );
    return accepted.turnId;
  };
  const claim = async (personalGitHubPartialAccess = false) => {
    const attemptId = crypto.randomUUID();
    const workflowRunId = crypto.randomUUID();
    const dispatchId = crypto.randomUUID();
    const result = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId,
      attemptId,
      dispatchId,
      trigger: { kind: "next" },
      personalGitHubPartialAccess,
    });
    if (result.action !== "claimed") throw new Error(`Not claimed: ${result.reason}`);
    // The worker records the start once the turn is admitted.
    await appendSessionEvents(client.db, workspaceId, sessionId, [
      { type: "turn.started", turnId: result.turn.id, payload: {} },
    ]);
    return { turn: result.turn, attemptId, workflowRunId, dispatchId };
  };
  const settle = async ({
    turn,
    attemptId,
  }: Pick<Awaited<ReturnType<typeof claim>>, "turn" | "attemptId">) =>
    expect(
      await applySessionTurnSettlement(client.db, workspaceId, {
        sessionId,
        turnId: turn.id,
        triggerEventId: turn.triggerEventId,
        attemptId,
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        events: [{ type: "turn.completed", payload: {} }],
      }),
    ).toMatchObject({ action: "settled" });
  /** Runs what is next to its end. */
  const run = async (personalGitHubPartialAccess = false) => {
    const claimed = await claim(personalGitHubPartialAccess);
    await settle(claimed);
    return claimed.turn;
  };
  const queued = async (turnId: string) => ({
    ...inSession,
    turnId,
    expectedTurnVersion: (await getSessionTurn(client.db, workspaceId, turnId))!.version,
    operationKey: crypto.randomUUID(),
  });
  const remove = async (turnId: string, by = subjectId) => {
    const command = await queued(turnId);
    await transaction((tx) =>
      deleteSessionQueueItemInTransaction(tx, {
        ...command,
        actor: { type: "human", subjectId: by },
      }),
    );
  };
  /** Takes a waiting message back into the composer, and returns the draft's revision. */
  const edit = async (turnId: string, expectedDraftRevision = 0) => {
    const command = await queued(turnId);
    const edited = await transaction((tx) =>
      editQueuedTurnInTransaction(tx, {
        ...command,
        subjectId,
        expectedDraftRevision,
        replaceDraft: true,
        actor: { type: "human", subjectId },
      }),
    );
    return edited.draft.revision;
  };
  const stop = async () => {
    await transaction((tx) =>
      stopSessionWorkstreamInTransaction(tx, {
        ...inSession,
        actor: { type: "human", subjectId },
        operationKey: crypto.randomUUID(),
      }),
    );
  };
  return { ...inSession, subjectId, transaction, send, claim, settle, run, remove, edit, stop };
}
type Chat = Awaited<ReturnType<typeof openChat>>;

/** Another chat's running agent, started by the same person. */
async function runningAgent(scope: Scope): Promise<Agent> {
  const caller = await openChat(scope);
  await caller.send(null);
  const { turn, attemptId } = await caller.claim();
  return {
    type: "agent_attempt",
    sessionId: caller.sessionId,
    turnId: turn.id,
    attemptId,
    executionGeneration: turn.executionGeneration,
  };
}

/** Such an agent, which Steers `chat`. */
async function callerAgent(chat: Chat) {
  const agent = await runningAgent(chat);
  return async () => {
    await chat.transaction((tx) =>
      steerAgentSessionInTransaction(tx, {
        accountId: chat.accountId,
        workspaceId: chat.workspaceId,
        targetSessionId: chat.sessionId,
        actor: agent,
        operationKey: crypto.randomUUID(),
        instruction: "Check the repository again",
      }),
    );
  };
}

async function addMember(chat: Scope, subjectId = `user:${crypto.randomUUID()}`): Promise<string> {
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

/** Connects the person's GitHub, and returns what they may give with a message. */
async function connectGitHub(chat: Scope, ownerSubjectId: string): Promise<GitHub> {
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
  return {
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
}

/** A chat with a personal repository, and its person's GitHub. */
async function repositoryChat() {
  const chat = await openChat();
  await addMember(chat, chat.subjectId);
  const github = await connectGitHub(chat, chat.subjectId);
  return { github, ...(await withRepository(chat)) };
}

/** A chat an agent created for the person, given `access` with its first message, which ran. */
async function agentCreatedChat(access: "with" | "without") {
  const scope = await newWorkspace();
  await addMember(scope, scope.subjectId);
  const github = await connectGitHub(scope, scope.subjectId);
  const agent = await runningAgent(scope);
  const chat = await openChat(scope, { agent, github: access === "with" ? github : null });
  const made = await withRepository(chat);
  const first = await chat.run();
  expect(first).toMatchObject({
    initiator: { kind: "subject", subjectId: chat.subjectId },
    personalConnectionDelegations: access === "with" ? [github] : [],
  });
  return { github, ...made };
}

async function withRepository(chat: Chat) {
  await shared.admin`update sessions set resources = ${shared.admin.json([repository])}
    where id = ${chat.sessionId}`;
  const steer = await callerAgent(chat);
  /** What a machine turn for the chat's own person runs with. */
  const machineTurn = async (personalGitHubPartialAccess = false) => {
    await steer();
    const turn = await chat.run(personalGitHubPartialAccess);
    expect(turn).toMatchObject({ source: "system", initiatingHumanSubjectId: chat.subjectId });
    return turn.personalConnectionDelegations;
  };
  const message = async (...sent: Parameters<Chat["send"]>) => {
    const turnId = await chat.send(...sent);
    expect((await chat.run()).id).toBe(turnId);
    return turnId;
  };
  /** What the goal's own next turn runs with. */
  const goalTurn = async () => {
    const { accountId, workspaceId, sessionId } = chat;
    expect(
      await materializeGoalContinuation(client.db, {
        accountId,
        workspaceId,
        sessionId,
        workflowId: `session-${sessionId}`,
        budgetBlocked: null,
        policy: {
          model: "default-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          tools: [],
          sandboxBackend: "none",
        },
        prompt: () => "Continue",
      }),
    ).toMatchObject({ action: "continue" });
    const turn = await chat.run();
    expect(turn.initiatingHumanSubjectId).toBe(chat.subjectId);
    return turn.personalConnectionDelegations;
  };
  return { chat, machineTurn, goalTurn, message };
}

const callEnd = {
  source: "api",
  surface: "voice",
  turnMetadata: { realtimeTailFlush: { source: "transcript_tail_flush" } },
} as const;

describe("a machine turn's Your GitHub follows the person's latest message", () => {
  test("given after an earlier machine turn", async () => {
    const { github, machineTurn, message } = await repositoryChat();
    await message(null);
    expect(await machineTurn()).toEqual([]);
    await message(github);
    expect(await machineTurn()).toEqual([github]);
    // A machine turn is not a message, so a second one keeps it too.
    expect(await machineTurn()).toEqual([github]);
  });

  test("left out after an earlier machine turn", async () => {
    const { github, machineTurn, message } = await repositoryChat();
    await message(github);
    expect(await machineTurn()).toEqual([github]);
    await message(null);
    expect(await machineTurn()).toEqual([]);
    expect(await machineTurn()).toEqual([]);
  });

  test("covering one of two repositories, it is kept for that one once the setting is on", async () => {
    const { chat, github, machineTurn, message } = await repositoryChat();
    await message(github);
    const second = {
      ...repository,
      uri: "https://github.com/octocat/second-repository",
      repositoryId: "2",
    };
    await shared.admin`update sessions set resources = ${shared.admin.json([repository, second])}
      where id = ${chat.sessionId}`;
    expect(await machineTurn()).toEqual([]);
    expect(await machineTurn(true)).toEqual([github]);
    // Left out of the latest message, it is not brought back.
    await message(null);
    expect(await machineTurn(true)).toEqual([]);
  });

  test("changed several times without a machine turn between", async () => {
    const { github, machineTurn, message } = await repositoryChat();
    for (const sent of [null, github, null, github, null]) await message(sent);
    expect(await machineTurn()).toEqual([]);
    for (const sent of [github, null, github]) await message(sent);
    expect(await machineTurn()).toEqual([github]);
  });

  test("one still waiting in the queue counts", async () => {
    const { chat, github, machineTurn, message } = await repositoryChat();
    await message(github);
    await chat.send(null);
    expect(await machineTurn()).toEqual([]);
  });

  test("a Steer counts", async () => {
    const { github, machineTurn, message } = await repositoryChat();
    await message(github);
    await machineTurn();
    await message(null, { delivery: "steer" });
    expect(await machineTurn()).toEqual([]);
    await message(github, { delivery: "steer" });
    expect(await machineTurn()).toEqual([github]);
  });

  test("a Steer read together with a newer one counts by when it was sent", async () => {
    const { chat, github, machineTurn } = await repositoryChat();
    await chat.send(github, { delivery: "steer" });
    await chat.send(null, { delivery: "steer" });
    await chat.run();
    expect(await machineTurn()).toEqual([]);
  });

  test.each([
    { source: "api", surface: "api_key" },
    { source: "api", surface: "mcp" },
    { source: "user", surface: "slack" },
    { source: "api", surface: "voice" },
  ] as const)("one sent through $surface counts", async (through) => {
    const { github, machineTurn, message } = await repositoryChat();
    await message(github);
    await machineTurn();
    await message(null, through);
    expect(await machineTurn()).toEqual([]);
    await message(github, through);
    expect(await machineTurn()).toEqual([github]);
  });

  test("one an agent passed on does not count", async () => {
    const { chat, github, machineTurn, message } = await repositoryChat();
    await message(null);
    // Sent from a Site page it is still the agent's, whatever its surface says.
    for (const surface of ["agent", "site"] as const) {
      await message(github, { as: await runningAgent(chat), surface });
      expect(await machineTurn()).toEqual([]);
    }
    await message(github);
    await message(null, { as: await runningAgent(chat), surface: "site" });
    expect(await machineTurn()).toEqual([github]);
  });

  test("one that doesn't say who submitted it gives nothing, unless it is the chat's first", async () => {
    const { chat, github, machineTurn, message } = await repositoryChat();
    const withoutSubmitter = async (turnId: string) => {
      await shared.admin`update session_turns set lineage = '{}'
        where id = ${turnId} and session_id = ${chat.sessionId}`;
    };
    await withoutSubmitter(await message(github));
    expect(await machineTurn()).toEqual([github]);
    await message(null);
    await withoutSubmitter(await message(github));
    expect(await machineTurn()).toEqual([]);
    // It may be the person leaving the access out, so nothing older comes back.
    await message(github);
    await withoutSubmitter(await message(null));
    expect(await machineTurn()).toEqual([]);
    await message(github);
    expect(await machineTurn()).toEqual([github]);
  });

  test("the order is the chat's own, not the servers' clocks", async () => {
    const { chat, github, machineTurn, message } = await repositoryChat();
    const early = await message(github);
    await message(null);
    // The server that took the first message had a clock an hour ahead.
    await shared.admin`update session_turns set created_at = now() + interval '1 hour'
      where id = ${early} and session_id = ${chat.sessionId}`;
    expect(await machineTurn()).toEqual([]);
  });

  test("another person's message changes nothing", async () => {
    const { chat, github, machineTurn, message } = await repositoryChat();
    const other = await addMember(chat);
    const theirs = await connectGitHub(chat, other);
    await message(null);
    await message(theirs, { from: other });
    expect(await machineTurn()).toEqual([]);
    await message(github);
    await message(null, { from: other });
    expect(await machineTurn()).toEqual([github]);
  });

  test("one that ran and was stopped counts", async () => {
    const { chat, github, machineTurn, message } = await repositoryChat();
    await message(null);
    await machineTurn();
    await chat.send(github);
    const stopped = await chat.claim();
    await chat.stop();
    // The interrupted attempt settles its turn, then its activity ends.
    await settleSessionAttemptInterruptions(
      client.db,
      chat.workspaceId,
      chat.sessionId,
      stopped.attemptId,
    );
    await markSessionAttemptQuiesced(client.db, {
      accountId: chat.accountId,
      workspaceId: chat.workspaceId,
      sessionId: chat.sessionId,
      attemptId: stopped.attemptId,
      temporalWorkflowId: `session-${chat.sessionId}`,
      temporalWorkflowRunId: stopped.workflowRunId,
      temporalActivityId: stopped.dispatchId,
    });
    expect(await machineTurn()).toEqual([github]);
  });
});

describe("a chat an agent created", () => {
  test("keeps what its first message was given while the person has not written", async () => {
    const { github, machineTurn, goalTurn } = await agentCreatedChat("with");
    expect(await machineTurn()).toEqual([github]);
    expect(await goalTurn()).toEqual([github]);
    expect(await machineTurn()).toEqual([github]);
  });

  test("gives nothing when its first message had none", async () => {
    const { chat, github, machineTurn, goalTurn, message } = await agentCreatedChat("without");
    await message(github, { as: await runningAgent(chat), surface: "agent" });
    expect(await machineTurn()).toEqual([]);
    expect(await goalTurn()).toEqual([]);
  });

  test("follows the person's own message once they write", async () => {
    const { github, machineTurn, goalTurn, message } = await agentCreatedChat("with");
    await message(null);
    expect(await machineTurn()).toEqual([]);
    expect(await goalTurn()).toEqual([]);
    await message(github);
    expect(await machineTurn()).toEqual([github]);
  });

  test("another person's message there changes nothing", async () => {
    const { chat, github, machineTurn, message } = await agentCreatedChat("with");
    const other = await addMember(chat);
    await message(null, { from: other });
    expect(await machineTurn()).toEqual([github]);
  });
});

describe("a message that never ran", () => {
  test("does not count once the person deleted it", async () => {
    const { chat, github, machineTurn, message } = await repositoryChat();
    await message(null);
    await chat.remove(await chat.send(github));
    expect(await machineTurn()).toEqual([]);
    await message(github);
    await chat.remove(await chat.send(null));
    expect(await machineTurn()).toEqual([github]);
  });

  test("still leaves the access out when someone else deleted it", async () => {
    const { chat, github, machineTurn, message } = await repositoryChat();
    const other = await addMember(chat);
    await message(github);
    await chat.remove(await chat.send(null), other);
    expect(await machineTurn()).toEqual([]);
  });

  test.each(["with", "without"] as const)(
    "gives nothing while it is edited, sent %s access",
    async (sent) => {
      const { chat, github, machineTurn, message } = await repositoryChat();
      await message(github);
      await chat.edit(await chat.send(sent === "with" ? github : null));
      expect(await machineTurn()).toEqual([]);
    },
  );

  test.each(["with", "without"] as const)(
    "counts again as sent after the edit, %s access",
    async (sent) => {
      const { chat, github, machineTurn, message } = await repositoryChat();
      const access = sent === "with" ? github : null;
      await message(sent === "with" ? null : github);
      await machineTurn();
      const revision = await chat.edit(await chat.send(access));
      const replacement = await message(access, { expectedDraftRevision: revision });
      const { lineage } = (await getSessionTurn(client.db, chat.workspaceId, replacement))!;
      expect(lineage).toHaveProperty("editedFromTurnId");
      expect(await machineTurn()).toEqual(access ? [access] : []);
    },
  );

  test("an agent's message the person took over and sent is theirs", async () => {
    const { chat, github, machineTurn, message } = await repositoryChat();
    await message(github);
    const agents = await chat.send(null, { as: await runningAgent(chat), surface: "agent" });
    const revision = await chat.edit(agents);
    await message(null, { surface: "web", expectedDraftRevision: revision });
    expect(await machineTurn()).toEqual([]);
  });

  test("gives nothing after a Stop took it back", async () => {
    const { chat, github, machineTurn, message } = await repositoryChat();
    await message(null);
    await chat.send(github);
    await chat.stop();
    expect(await machineTurn()).toEqual([]);
  });
});

describe("what a voice call leaves when it ends", () => {
  test("keeps the access the message before it gave", async () => {
    const { github, machineTurn, message } = await repositoryChat();
    await message(github);
    await message(github, callEnd);
    expect(await machineTurn()).toEqual([github]);
  });

  test("gives its access where only an agent has written", async () => {
    const { github, machineTurn, message } = await agentCreatedChat("without");
    await message(github, callEnd);
    expect(await machineTurn()).toEqual([github]);
  });

  test("gives its access in a chat without a message", async () => {
    const { github, machineTurn, message } = await repositoryChat();
    await message(github, callEnd);
    expect(await machineTurn()).toEqual([github]);
  });

  test("never brings back what the last message left out", async () => {
    const { github, machineTurn, message } = await repositoryChat();
    await message(github);
    await message(null);
    await message(github, callEnd);
    await message(github, callEnd);
    expect(await machineTurn()).toEqual([]);
  });

  test("leaves the access out when the call had none", async () => {
    const { github, machineTurn, message } = await repositoryChat();
    await message(github);
    await message(null, callEnd);
    expect(await machineTurn()).toEqual([]);
  });
});

const otherAccounts = async (chat: Chat) =>
  await realtimeConnectionFixture(client.db, { ...chat, ownerSubjectId: chat.subjectId });

/** A voice call the chat's person begins with `github`, and other accounts. */
async function startCall(
  chat: Chat,
  github: GitHub | null,
  other?: OtherAccounts,
  connectionAccountIntent?: ConnectionAccountIntent,
) {
  const { accountId, workspaceId, sessionId, subjectId, transaction } = chat;
  const browser = {
    browserInstanceId: `browser-${crypto.randomUUID()}`,
    ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
  };
  const { mode } = await transaction((tx) =>
    beginSessionRealtimeInTransaction(tx, {
      accountId,
      workspaceId,
      sessionId,
      operationId: crypto.randomUUID(),
      ownerSubjectId: subjectId,
      ...browser,
      model: "gpt-live-1-boulder-alpha",
      personalConnectionDelegations: [
        ...(github ? [github] : []),
        ...(other?.personalConnectionDelegations ?? []),
      ],
      ...(other ? { mcpAccountBindings: other.mcpAccountBindings } : {}),
      ...(connectionAccountIntent ? { connectionAccountIntent } : {}),
    }),
  );
  const target = { workspaceId, sessionId, realtimeId: mode.id };
  const proof = {
    ...target,
    ownerSubjectId: subjectId,
    ...browser,
    expectedVersion: mode.version,
  };
  const { connection } = await transaction((tx) =>
    claimSessionRealtimeConnectionInTransaction(tx, {
      ...proof,
      operationId: crypto.randomUUID(),
      expectedConnectionEpoch: 1,
      rotate: false,
      promotionMode: "staged",
    }),
  );
  const { id: connectionId, operationId, connectionEpoch } = connection;
  const connected = { connectionId, operationId, connectionEpoch };
  await transaction((tx) =>
    completeSessionRealtimeConnectionInTransaction(tx, {
      ...target,
      ...connected,
      sdpAnswer: "v=0\r\na=answer:durable\r\n",
    }),
  );
  await transaction((tx) =>
    activateSessionRealtimeConnectionInTransaction(tx, {
      ...proof,
      ...connected,
      expectedConnectionEpoch: mode.connectionEpoch,
    }),
  );
  const sync = async (
    input: Partial<Parameters<typeof syncSessionRealtimeLedgerInTransaction>[1]>,
  ) =>
    await transaction((tx) =>
      syncSessionRealtimeLedgerInTransaction(tx, {
        ...proof,
        connectionId,
        connectionEpoch,
        ...input,
      }),
    );
  await sync({
    providerStarted: { providerSessionId: "provider-session", providerEventId: "started" },
  });
  const request = () => {
    const id = crypto.randomUUID();
    return {
      operationId: id,
      kind: "delegation_call" as const,
      providerEventId: `created-${id}`,
      delegationItemId: `item-${id}`,
      text: `Look at the repository, request ${id}`,
      payload: { offsetMs: 125, inputTranscript: `Request ${id}`, transcriptFenceTurnIds: [] },
    };
  };
  const accept = async (entry = request()) => (await sync({ entries: [entry] })).accepted[0]!;
  /** What a request the person speaks now runs with. */
  const speak = async () => {
    const { entry } = await accept();
    const turn = await chat.run();
    expect(turn.id).toBe(entry.turnId!);
    return turn.personalConnectionDelegations;
  };
  /** Says something no request passed on, and hangs up. What the text left in the chat runs with. */
  const hangUp = async () => {
    const id = crypto.randomUUID();
    await sync({
      entries: [
        {
          operationId: id,
          kind: "user_transcript",
          role: "user",
          providerEventId: `said-${id}`,
          text: "One more thing about the repository",
          payload: { turnId: id },
        },
      ],
    });
    await transaction((tx) =>
      endSessionRealtimeInTransaction(tx, { ...proof, reason: "user_stop" }),
    );
    const turn = await chat.run();
    expect(turn.metadata).toHaveProperty("realtimeTailFlush");
    return turn.personalConnectionDelegations;
  };
  return { request, accept, speak, hangUp };
}

describe("a spoken request", () => {
  test("runs with the access the call began with until the person types", async () => {
    const { chat, github, message } = await repositoryChat();
    await message(null);
    const call = await startCall(chat, github);
    expect(await call.speak()).toEqual([github]);
    expect(await call.hangUp()).toEqual([github]);
  });

  test("leaves out the access a message typed during the call left out", async () => {
    const { chat, github, machineTurn, message } = await repositoryChat();
    await message(github);
    const call = await startCall(chat, github);
    expect(await call.speak()).toEqual([github]);
    await message(null);
    expect(await call.speak()).toEqual([]);
    expect(await machineTurn()).toEqual([]);
    // The request in between is not a choice of its own.
    expect(await call.speak()).toEqual([]);
    expect(await call.hangUp()).toEqual([]);
    expect(await machineTurn()).toEqual([]);
  });

  test("has the access a message typed during the call added", async () => {
    const { chat, github, machineTurn, message } = await repositoryChat();
    await message(null);
    const call = await startCall(chat, null);
    expect(await call.speak()).toEqual([]);
    await message(github);
    expect(await call.speak()).toEqual([github]);
    expect(await machineTurn()).toEqual([github]);
    expect(await call.hangUp()).toEqual([github]);
    expect(await machineTurn()).toEqual([github]);
  });

  test("follows the newest of several, also one still waiting", async () => {
    const { chat, github, message } = await repositoryChat();
    const call = await startCall(chat, github);
    await message(null);
    await message(github);
    expect(await call.speak()).toEqual([github]);
    await chat.send(null);
    expect(await call.speak()).toEqual([]);
  });

  test("does not follow what another person or an agent sent", async () => {
    const { chat, github, message } = await repositoryChat();
    const other = await addMember(chat);
    const call = await startCall(chat, github);
    await message(null, { from: other });
    await message(null, { as: await runningAgent(chat), surface: "site" });
    expect(await call.speak()).toEqual([github]);
  });

  test("does not count a message the person deleted, and gets nothing from one they took back", async () => {
    const { chat, github } = await repositoryChat();
    const call = await startCall(chat, github);
    await chat.remove(await chat.send(null));
    expect(await call.speak()).toEqual([github]);
    await chat.edit(await chat.send(github));
    expect(await call.speak()).toEqual([]);
  });

  test("follows the message's other accounts too, and loses only Your GitHub to one taken back", async () => {
    const { chat, github, message } = await repositoryChat();
    const accounts = await otherAccounts(chat);
    const call = await startCall(chat, github, accounts);
    const connector = accounts.personalConnectionDelegations[0]!;
    expect(await call.speak()).toEqual([github, connector]);
    await chat.edit(await chat.send(null));
    expect(await call.speak()).toEqual([connector]);
    await message(github);
    expect(await call.speak()).toEqual([github]);
    await message(null, { other: accounts });
    const { entry } = await call.accept();
    const spoken = await chat.run();
    expect(spoken).toMatchObject({ id: entry.turnId, personalConnectionDelegations: [connector] });
    const [bindings] = await shared.admin`
      select spoken.mcp_account_bindings = typed.mcp_account_bindings
        and jsonb_array_length(spoken.mcp_account_bindings) = 1 as same
      from session_turns spoken, session_turns typed
      where spoken.id = ${spoken.id} and typed.session_id = spoken.session_id
        and typed.mcp_account_bindings is not null and typed.source = 'user'
      order by typed.created_at desc limit 1`;
    expect(bindings).toEqual({ same: true });
  });

  test.each([
    ["taken back", async (chat: Chat, turnId: string) => void (await chat.edit(turnId))],
    ["stopped", async (chat: Chat) => await chat.stop()],
    [
      "deleted by someone else",
      async (chat: Chat, turnId: string) => await chat.remove(turnId, await addMember(chat)),
    ],
  ])("never gets back what was left out before a message was %s", async (_how, withdraw) => {
    const { chat, github, message } = await repositoryChat();
    const accounts = await otherAccounts(chat);
    const call = await startCall(chat, github, accounts);
    await message(null);
    expect(await call.speak()).toEqual([]);
    await withdraw(chat, await chat.send(null));
    expect(await call.speak()).toEqual([]);
    expect(await call.hangUp()).toEqual([]);
  });

  test("keeps the accounts last sent with when later messages are taken back", async () => {
    const { chat, github, message } = await repositoryChat();
    const started = await otherAccounts(chat);
    const typed = await otherAccounts(chat);
    const call = await startCall(chat, github, started);
    await message(github, { other: typed });
    const expectTyped = async () => {
      const { entry } = await call.accept();
      const spoken = await chat.run();
      expect(spoken).toMatchObject({
        id: entry.turnId,
        personalConnectionDelegations: typed.personalConnectionDelegations,
      });
      const { workspaceId, sessionId } = chat;
      expect(
        await getSessionTurnMcpAccountBindings(client.db, workspaceId, sessionId, spoken.id),
      ).toEqual(typed.mcpAccountBindings);
    };
    const revision = await chat.edit(await chat.send(github, { other: typed }));
    await expectTyped();
    await chat.edit(await chat.send(github, { other: started }), revision);
    await expectTyped();
    expect(await call.hangUp()).toEqual(typed.personalConnectionDelegations);
  });

  test("carries the typed message's account choice, and none once Your GitHub is left out", async () => {
    const { chat, github, message } = await repositoryChat();
    const choice = (connectionId: string): ConnectionAccountIntent => ({
      version: 1,
      principal: { kind: "subject", subjectId: chat.subjectId },
      selections: [{ serverId: "github:personal", connectionId }],
    });
    const started = choice(crypto.randomUUID());
    const typed = choice(crypto.randomUUID());
    const call = await startCall(chat, github, undefined, started);
    const spokenChoice = async () => {
      const { entry } = await call.accept();
      const spoken = await chat.run();
      expect(spoken.id).toBe(entry.turnId!);
      const { workspaceId, sessionId } = chat;
      return await getSessionTurnConnectionAccountIntent(
        client.db,
        workspaceId,
        sessionId,
        spoken.id,
      );
    };
    expect(await spokenChoice()).toEqual(started);
    await message(github, { connectionAccountIntent: typed });
    expect(await spokenChoice()).toEqual(typed);
    await chat.edit(await chat.send(github, { connectionAccountIntent: typed }));
    expect(await spokenChoice()).toBeNull();
  });

  test("does not follow an earlier spoken request that was stopped before it ran", async () => {
    const { chat, github } = await repositoryChat();
    const call = await startCall(chat, github);
    await call.accept();
    await chat.stop();
    expect(await call.speak()).toEqual([github]);
  });

  test("does not follow an earlier spoken request once the typed message is deleted", async () => {
    const { chat, github } = await repositoryChat();
    const call = await startCall(chat, github);
    const typed = await chat.send(null);
    expect(await call.speak()).toEqual([]);
    await chat.remove(typed);
    expect(await call.speak()).toEqual([github]);
  });

  test("follows only what was typed during its own call", async () => {
    const { chat, github, message } = await repositoryChat();
    const earlier = await startCall(chat, github);
    await message(null);
    expect(await earlier.hangUp()).toEqual([]);
    const call = await startCall(chat, github);
    expect(await call.speak()).toEqual([github]);
  });

  test("accepted again after a later message keeps what it was given", async () => {
    const { chat, github } = await repositoryChat();
    const call = await startCall(chat, github);
    const request = call.request();
    const { entry } = await call.accept(request);
    await chat.send(null);
    expect(await call.accept(request)).toMatchObject({
      replay: true,
      entry: { id: entry.id, turnId: entry.turnId },
    });
    const turn = await chat.run();
    expect(turn).toMatchObject({ id: entry.turnId, personalConnectionDelegations: [github] });
  });
});

test("the surface a person reads at is their latest message's, after a machine turn too", async () => {
  const chat = await openChat();
  const steer = await callerAgent(chat);
  await chat.send(null, { surface: "web" });
  await chat.send(null, { surface: "web" });
  await chat.run();
  await chat.run();
  await chat.send(null, { surface: "slack" });
  await chat.run();
  await steer();
  const { id } = await chat.run();
  expect(await getSessionTurnSurfaces(client.db, chat.workspaceId, id)).toMatchObject({
    personSurface: "slack",
  });
});

test("a reply clears who the chat waits on, after a machine turn set it", async () => {
  const chat = await openChat();
  const steer = await callerAgent(chat);
  const waitsOn = async () =>
    (await getSession(client.db, chat.workspaceId, chat.sessionId))!.waitingOn?.person ?? null;
  await chat.send(null);
  await chat.run();
  await steer();
  const asking = await chat.claim();
  await updateSessionCoordinationWithEvent(client.db, {
    workspaceId: chat.workspaceId,
    sessionId: chat.sessionId,
    change: () => ({
      kind: "waiting_on",
      waitingOn: {
        source: "agent",
        person: "Kari",
        subjectId: null,
        reason: "review it",
        since: new Date().toISOString(),
        turnId: asking.turn.id,
      },
    }),
  });
  await chat.settle(asking);
  expect(await waitsOn()).toBe("Kari");
  await chat.send(null);
  await chat.run();
  expect(await waitsOn()).toBeNull();
});
