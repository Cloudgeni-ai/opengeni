// opengeni:test-bounds-tolerate-load: the bounds are lengths, statuses and rows read
// Decision cards end to end on real PostgreSQL (docs/decision-cards.md): an
// agent posts with its tool, the person answers over HTTP, and the answer is
// one message in the chat, however often a phone sends it.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  DecisionCardDraft,
  ignoredToolArgumentsNote,
  type Permission,
  type SessionAuthorizationPort,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  sessionListsDecisionCards,
  type SessionWorkflowClient,
  stampDelegatedHumanAuthorization,
} from "@opengeni/core";
import {
  appendSessionEvents,
  applySkillLifecycle,
  applySessionTurnSettlement,
  beginConnectorActionExecution,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  type DbClient,
  ensureCanonicalHumanIdentityForAuthUser,
  getCanonicalHumanExactLoginBindingForAuthUser,
  grantSessionAdminAccess,
  initializeSessionStartAtomically,
  listDecisionCardPlaces,
  listDueDecisionCards,
  listInboxItems,
  listSessionEvents,
  listSkillRecords,
  listStackSkillChanges,
  openConnectorActionWait,
  PERSONAL_WORKSPACE_EXTERNAL_SOURCE,
  prepareConnectorActionApproval,
  readPlacedDecisionCards,
  readSessionParents,
  registerNativePushDevice,
  requestAlertStands,
  requestStillWaits,
  resolveSessionAppActionAuthority,
  revokeSessionAdminAccess,
  saveAgentLearningSettings,
  sessionToolFacts,
  setMemberNotificationsAllowed,
  setStackRequestPriorityInTransaction,
  settleDueDecisionCard,
  synchronizeCanonicalHumanLoginBindings,
  withConnectionCardNotice,
  withWorkspaceSubjectRls,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import * as z from "zod/v4";
import { createApp } from "../src/app";
import { FirstPartyMcpServer } from "../src/mcp/database-tool-failure";
import { registerDecisionCardTool } from "../src/mcp/decision-card-tool";
import { createSessionAdminReach } from "../src/mcp/session-admin-access-tools";

const PERSON: Permission[] = ["workspace:read", "sessions:read", "sessions:control"];
setDefaultTimeout(60_000);

/** Lists the cards whose time has come; a later release grants it (2233). */
const LIST = "opengeni_private.list_due_decision_cards_v1(integer)";

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let app: ReturnType<typeof createApp>;
let deps: ApiRouteDeps;
/** Who is signed in, by cookie. */
const cookies = new Map<string, { authSessionId: string; userId: string }>();

const workflowClient: SessionWorkflowClient = {
  signalUserMessage: async () => {},
  wakeSessionWorkflow: async () => {},
  requestSessionWorkflowWakeDispatch: async () => {},
  signalApprovalDecision: async () => {},
  signalSessionControl: async () => {},
  syncScheduledTask: async () => {},
  deleteScheduledTaskSchedule: async () => {},
  triggerScheduledTask: async () => {},
} as never;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-decision-cards");
  if (!shared) throw new Error("Real PostgreSQL is required");
  await shared.admin.unsafe(`grant execute on function ${LIST} to opengeni_app`);
  client = createDb(shared.appUrl, { max: 8 });
  deps = {
    settings: testSettings({
      databaseUrl: shared.appUrl,
      productAccessMode: "managed",
      sandboxBackend: "none",
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient,
    objectStorage: null,
    githubStateSecret: "decision-cards-test-state",
    documentIndexer: { indexDocument: async () => undefined },
    getDocumentServices: () => {
      throw new Error("not used");
    },
    resumeBoxById: async () => {
      throw new Error("not used");
    },
    managedAuth: {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const login = cookies.get(headers.get("cookie") ?? "");
          return {
            headers: new Headers(),
            response: login && {
              session: { id: login.authSessionId },
              user: {
                id: login.userId,
                email: `${login.userId}@example.test`,
                emailVerified: true,
                name: "Person",
              },
            },
          };
        },
      },
    },
  } as unknown as ApiRouteDeps;
  app = createApp(deps);
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

/** Run with a host that decides which chats may be opened, by what `allows` says. */
async function withHost<T>(
  allows: (input: Parameters<SessionAuthorizationPort["authorizeSession"]>[0]) => boolean,
  run: () => Promise<T>,
): Promise<T> {
  const standalone = { app, deps };
  deps = {
    ...deps,
    sessionAuthorization: {
      authorizeSession: async (input) =>
        allows(input) ? { allowed: true } : { allowed: false, reason: "forbidden" },
      resolveListScope: async () => ({ kind: "all" }),
    },
  };
  app = createApp(deps);
  try {
    return await run();
  } finally {
    ({ app, deps } = standalone);
  }
}

const card = (title: string, change: Record<string, unknown> = {}) => ({
  kind: "decision",
  title,
  body: "The build is green.",
  suggestion: { pick: "Ship it", downside: "No rollback tonight" },
  ifYouWait: "It ships on Monday",
  yesLabel: "Ship it",
  noLabel: "Hold it",
  ...change,
});

/** A person signed in to the app; their subject is also their cookie. */
async function signUp(name: string): Promise<string> {
  const admin = shared!.admin;
  const userId = crypto.randomUUID();
  await admin`insert into auth_users (id, name, email, email_verified)
    values (${userId}, ${name}, ${`${userId}@example.test`}, true)`;
  await admin`insert into auth_identities (id, user_id, provider_id, account_id)
    values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
  const identity = await synchronizeCanonicalHumanLoginBindings(client.db, userId);
  const authSessionId = crypto.randomUUID();
  await admin`insert into auth_sessions (
      id, user_id, token, expires_at, identity_id, identity_revision, auth_revision
    ) values (
      ${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
      ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
    )`;
  cookies.set(`user:${userId}`, { authSessionId, userId });
  return `user:${userId}`;
}

/** A phone of theirs that wants to hear when something needs them. */
async function registerPhone(subjectId: string): Promise<void> {
  const userId = subjectId.slice("user:".length);
  await ensureCanonicalHumanIdentityForAuthUser(client.db, userId);
  const identity = await synchronizeCanonicalHumanLoginBindings(client.db, userId);
  const binding = await getCanonicalHumanExactLoginBindingForAuthUser(client.db, {
    authUserId: userId,
    providerId: "credential",
  });
  const authSessionId = crypto.randomUUID();
  await shared!.admin`insert into auth_sessions (
      id, user_id, token, expires_at, user_agent, identity_id, identity_revision, auth_revision,
      login_binding_id, login_binding_revision
    ) values (
      ${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
      'OpenGeni app (iOS)', ${identity.identityId}, ${identity.identityRevision},
      ${identity.authRevision}, ${binding.id}, ${binding.revision}
    )`;
  await registerNativePushDevice(client.db, {
    authSessionId,
    platform: "ios",
    appId: "ai.opengeni.app",
    environment: "development",
    token: crypto.randomUUID().replaceAll("-", "").repeat(2),
    rules: ["needs_input"],
  });
}

async function team() {
  const admin = shared!.admin;
  const ada = await signUp("Ada");
  const bea = await signUp("Bea");
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('Cards') returning id`;
  const workspace = async (name: string, enabled: boolean, owner?: string) => {
    const [row] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name, settings, external_source, external_id)
      values (${account!.id}, ${name}, ${admin.json({ decisionCardsEnabled: enabled })},
        ${owner ? PERSONAL_WORKSPACE_EXTERNAL_SOURCE : null}, ${owner ? `${account!.id}:${owner}` : null})
      returning id`;
    await admin`insert into workspace_inference_controls (workspace_id, account_id)
      values (${row!.id}, ${account!.id})`;
    return row!.id;
  };
  await admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${account!.id}, 1, ${"3".repeat(64)}, ${"4".repeat(64)}, 'decision-cards-test')
    on conflict do nothing`;
  const accountId = account!.id;
  const main = await workspace("Main", true);
  const second = await workspace("Second", true);
  for (const subjectId of [ada, bea]) {
    const personal = await workspace(`Personal ${subjectId}`, false, subjectId);
    await admin`
      insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
      values (${accountId}, ${subjectId}, 'active', ${personal})`;
    for (const workspaceId of [main, second]) {
      await admin`
        insert into workspace_memberships
          (account_id, workspace_id, subject_id, subject_label, permissions)
        values (${accountId}, ${workspaceId}, ${subjectId},
          ${subjectId === ada ? "Ada" : "Bea"}, ${admin.json(PERSON)})`;
    }
  }

  const grantOf = (subjectId: string, workspaceId: string) => ({
    accountId,
    workspaceId,
    subjectId,
    subjectLabel: subjectId === ada ? "Ada" : "Bea",
    permissions: PERSON,
    principalKind: "human_session" as const,
  });
  const http = async (subjectId: string, method: string, path: string, body?: unknown) => {
    const response = await app.request(path, {
      method,
      headers: { "content-type": "application/json", cookie: subjectId },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null };
  };

  /** A chat of Ada's with its agent at work, and that agent's tool. */
  const agent = async (
    options: { workspaceId?: string; visibility?: "workspace_shared" | "user_private" } = {},
  ) => {
    const workspaceId = options.workspaceId ?? main;
    const scope = { accountId, workspaceId };
    const session = await createSession(client.db, {
      ...scope,
      subjectId: ada,
      visibility: options.visibility ?? "workspace_shared",
      initialMessage: "Work",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: ada, label: "Ada" },
      createdByContext: { label: "Ada" },
    });
    await initializeSessionStartAtomically(client.db, {
      ...scope,
      sessionId: session.id,
      clientEventId: `initial:${session.id}`,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: `dispatch-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`expected a claim, got ${claimed.action}`);
    let replaced = false;
    let handler: (input: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
    registerDecisionCardTool({
      server: {
        registerTool: (_name: string, config: unknown, given: typeof handler) => {
          // As the MCP server does: arguments are checked and defaulted first.
          const schema = z.object((config as { inputSchema: z.ZodRawShape }).inputSchema);
          handler = async (input) => await given(schema.parse(input));
        },
      } as never,
      deps,
      grant: grantOf(ada, workspaceId) as never,
      sessionId: session.id,
      authorize: async () => undefined,
      attempt: () => ({
        ...scope,
        subjectId: ada,
        callerSessionId: session.id,
        callerTurnId: claimed.turn.id,
        callerExecutionGeneration: claimed.turn.executionGeneration,
        callerAttemptId: replaced ? crypto.randomUUID() : attemptId,
      }),
      reach: createSessionAdminReach({
        db: client.db,
        grant: grantOf(ada, workspaceId) as never,
        sessionId: session.id,
        turnId: claimed.turn.id,
        attemptId,
        inWorkspaceOnly: false,
        access: { origin: "http://opengeni.test", dispatch: async (request) => app.fetch(request) },
        authorize: async () => undefined,
      }),
      json: (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] }),
    });
    const tool = async (input: Record<string, unknown>) =>
      JSON.parse((await handler(input)).content[0]!.text) as Record<string, any>;
    const messages = async () =>
      (await listSessionEvents(client.db, workspaceId, session.id, 0, 500)).filter(
        (event) => event.type === "user.message" && event.sequence > 2,
      );
    /** From here on another attempt has taken the turn over. */
    const replace = () => void (replaced = true);
    /** Ada, who started the chat, gives it full access or takes that back. */
    const fullAccess = async (on: boolean, reach: "everywhere" | "workspace" = "everywhere") => {
      const chat = { workspaceId, sessionId: session.id };
      if (!on) return void (await revokeSessionAdminAccess(client.db, { accountId, ...chat }));
      await shared!.admin`
        insert into organization_agent_admin_access
          (account_id, session_admin_access_allowed, updated_by_subject_id)
        values (${accountId}, true, ${ada}) on conflict do nothing`;
      // She sent the turn's message signed in.
      await shared!.admin`
        insert into session_turn_app_action_grants
          (turn_id, account_id, workspace_id, subject_id, changes, permissions)
        values (${claimed.turn.id}, ${accountId}, ${workspaceId}, ${ada}, 'confirm', ${PERSON})
        on conflict do nothing`;
      await grantSessionAdminAccess(client.db, {
        organizationId: accountId,
        ...chat,
        actorSubjectId: ada,
        durationHours: null,
        reach,
      });
    };
    /** Ada allows exactly this call in the chat, and the attempt starts running it. */
    const allow = async (input: Record<string, unknown>) => {
      const identity = {
        ...scope,
        sessionId: session.id,
        turnId: claimed.turn.id,
        attemptId,
        executionGeneration: claimed.turn.executionGeneration,
        initiator: claimed.turn.initiator,
      };
      const call = {
        approvalId: `allow-${crypto.randomUUID()}`,
        connectionId: `session-mcp:opengeni:${"0".repeat(64)}`,
        serverId: "opengeni",
        toolName: "decision_card",
        arguments: input,
        approvalMode: "session_mcp" as const,
        defaultDecision: "ask" as const,
        reviewContext: { kind: "generic" as const, title: "Allow this?" },
      };
      await prepareConnectorActionApproval(client.db, identity, call);
      await shared!.admin`
        update connector_action_requests
        set status = 'approved', decision = 'approve', decision_by_subject_id = ${ada},
          decision_by_kind = 'human', decision_by_signed_in_person = true,
          decision_event_id = (select id from session_events where session_id = ${session.id}
            order by sequence desc limit 1), decided_at = now(), updated_at = now()
        where approval_id = ${call.approvalId}`;
      expect(await beginConnectorActionExecution(client.db, identity, call)).toMatchObject({
        allowed: true,
      });
    };
    /** The agent asks to send an email, which waits without its turn. */
    const waitingEmail = async () => {
      const identity = {
        ...scope,
        sessionId: session.id,
        turnId: claimed.turn.id,
        attemptId,
        executionGeneration: claimed.turn.executionGeneration,
        initiator: claimed.turn.initiator,
      };
      const approvalId = `email-${crypto.randomUUID()}`;
      const held = await prepareConnectorActionApproval(client.db, identity, {
        approvalId,
        connectionId: "session-mcp:gmail:synthetic",
        serverId: "gmail",
        toolName: "send_message",
        arguments: { to: ["anna@example.test"], subject: "Friday", body: "See you Friday." },
        approvalMode: "session_mcp",
      });
      if (!held.managed || !held.requestId) throw new Error("the email was not held");
      const { waits } = await openConnectorActionWait(client.db, identity, held.requestId, {
        id: approvalId,
        name: "gmail__send_message",
        display: { title: "Send an email", toolName: "send_message", connectorName: "Gmail" },
      });
      expect(waits).toBe(true);
      return approvalId;
    };
    /** The turn that runs was started by this person's message. */
    const worksFor = async (subjectId: string) =>
      await shared!.admin.begin(async (sql) => {
        await sql`set local session_replication_role = replica`;
        await sql`update session_turns set initiating_human_subject_id = ${subjectId},
          initiator_subject_id = ${subjectId} where id = ${claimed.turn.id}`;
      });
    /** The turn stops for the person: a question, approvals, or both at once. */
    const pause = async (
      asks: {
        question?: string;
        expiresAt?: Date;
        priority?: { level: 1 | 2 | 3 | 4 | 5; because: string };
        approvals?: string[];
      } = {},
    ) => {
      const questions = [
        {
          id: "box",
          kind: "single_select" as const,
          prompt: asks.question ?? "",
          options: [
            { id: "s", label: "Small box" },
            { id: "l", label: "Large box" },
          ],
          required: true,
          allowOther: true,
        },
      ];
      const request = {
        id: crypto.randomUUID(),
        toolCallId: "call-question",
        questions,
        allowSkip: false,
        expiresAt: asks.expiresAt ?? null,
      };
      const approvals = (asks.approvals ?? []).map((id) => ({ id, name: "send_email" }));
      const settled = await applySessionTurnSettlement(client.db, workspaceId, {
        sessionId: session.id,
        turnId: claimed.turn.id,
        triggerEventId: claimed.turn.triggerEventId,
        attemptId,
        turnStatus: "requires_action",
        sessionStatus: "requires_action",
        activeTurnId: claimed.turn.id,
        runState: {
          serializedRunState: JSON.stringify({ version: 1, interrupted: true }),
          pendingApprovals: approvals,
          humanInputRequests: asks.question ? [{ ...request, priority: asks.priority }] : [],
        },
        events: [
          ...(asks.question
            ? [
                {
                  type: "session.humanInput.requested" as const,
                  payload: {
                    request: {
                      ...request,
                      toolCallId: undefined,
                      expiresAt: request.expiresAt?.toISOString() ?? null,
                    },
                  },
                },
              ]
            : []),
          ...(approvals.length
            ? [{ type: "session.requiresAction" as const, payload: { approvals } }]
            : []),
          { type: "session.status.changed", payload: { status: "requires_action" } },
        ],
      });
      expect(settled.action).toBe("settled");
      return request.id;
    };
    return {
      session,
      workspaceId,
      tool,
      messages,
      pause,
      replace,
      fullAccess,
      allow,
      waitingEmail,
      worksFor,
      turnId: claimed.turn.id,
      attemptId,
    };
  };
  const stack = async (subjectId = ada) => {
    const listed = await http(subjectId, "GET", "/v1/decision-cards");
    expect(listed.status).toBe(200);
    return listed.json.cards as Record<string, any>[];
  };
  /** The stack as a client reads it that shows questions and approvals too. */
  const wholeStack = async (subjectId = ada) => {
    const listed = await http(subjectId, "GET", "/v1/decision-cards?requests=true");
    expect(listed.status).toBe(200);
    return listed.json.cards as Record<string, any>[];
  };
  const answer = async (
    of: { workspaceId: string },
    cardId: string,
    body: Record<string, unknown>,
    subjectId = ada,
  ) =>
    await http(
      subjectId,
      "POST",
      `/v1/workspaces/${of.workspaceId}/decision-cards/${cardId}/answers`,
      { answerId: crypto.randomUUID(), revision: 1, ...body },
    );
  return { accountId, main, second, ada, bea, http, agent, stack, wholeStack, answer };
}

describe("a card from post to answer", () => {
  test("a button press is one message in the chat, sent once or five times", async () => {
    const { agent, stack, answer } = await team();
    const release = await agent();
    const posted = await release.tool({ action: "post", key: "release", card: card("Ship 2.4?") });
    expect(posted).toMatchObject({ ok: true, key: "release", position: 1, phoneAlerted: false });
    expect(await stack()).toEqual([
      expect.objectContaining({ id: posted.cardId, title: "Ship 2.4?", state: "waiting" }),
    ]);
    const body = { answerId: crypto.randomUUID(), answer: "yes", text: "After lunch." };
    const sent = await Promise.all(
      Array.from({ length: 5 }, () => answer(release, posted.cardId, body)),
    );
    expect(sent.map((each) => each.status)).toEqual([200, 200, 200, 200, 200]);
    const messages = await release.messages();
    expect(messages).toHaveLength(1);
    expect(messages[0]!.payload).toMatchObject({ text: "Ship it\n\nAfter lunch." });
    const [settled] = await stack();
    expect(settled).toMatchObject({ state: "with_agent" });
    expect(settled!.answers).toEqual([
      expect.objectContaining({
        id: body.answerId,
        answer: "yes",
        by: expect.objectContaining({ label: "Ada" }),
      }),
    ]);
  });

  test("a second, different answer is refused and shows what was answered", async () => {
    const { agent, answer } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "r", card: card("Ship?") });
    expect((await answer(release, cardId, { answer: "yes" })).status).toBe(200);
    const late = await answer(release, cardId, { answer: "no" });
    expect(late.status).toBe(409);
    expect(late.json).toMatchObject({
      reason: "answered",
      card: { state: "with_agent", answers: [{ said: "Ship it" }] },
    });
    expect(await release.messages()).toHaveLength(1);
  });

  test("an answer to a card that changed meanwhile is refused with the new card", async () => {
    const { agent, answer } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "r", card: card("Ship 2.4?") });
    await release.tool({ action: "post", key: "r", card: card("Ship 2.5?") });
    const late = await answer(release, cardId, { answer: "yes" });
    expect(late.status).toBe(409);
    expect(late.json).toMatchObject({
      reason: "changed",
      card: { title: "Ship 2.5?", revision: 2 },
    });
    expect(await release.messages()).toHaveLength(0);
  });

  test("putting a card away keeps the agent asleep and its place", async () => {
    const { ada, agent, stack, http } = await team();
    const release = await agent();
    const first = await release.tool({ action: "post", key: "a", card: card("A?") });
    await release.tool({ action: "post", key: "b", card: card("B?") });
    const awayUntil = new Date(Date.now() + 86_400_000).toISOString();
    const path = `/v1/workspaces/${release.workspaceId}/decision-cards/${first.cardId}`;
    const away = await http(ada, "PATCH", path, { awayUntil });
    expect(away).toMatchObject({ status: 200, json: { state: "away", awayUntil } });
    expect(await release.messages()).toHaveLength(0);
    await http(ada, "PATCH", path, { awayUntil: null });
    expect((await stack()).map((each) => [each.title, each.state])).toEqual([
      ["A?", "waiting"],
      ["B?", "waiting"],
    ]);
    const past = await http(ada, "PATCH", path, {
      awayUntil: "2020-01-01T00:00:00Z",
    });
    expect(past.status).toBe(422);
  });

  test("a dismissed decision tells the agent it got neither a yes nor a no", async () => {
    const { agent, answer, stack } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "r", card: card("Ship?") });
    const withWords = await answer(release, cardId, { answer: "seen", text: "Hm" });
    expect(withWords.status).toBe(422);
    expect((await answer(release, cardId, { answer: "seen" })).status).toBe(200);
    const messages = await release.messages();
    expect(messages).toHaveLength(1);
    expect(messages[0]!.payload).toMatchObject({ text: "Dismissed" });
    expect(JSON.stringify(messages[0]!.payload)).toContain("neither a yes nor a no");
    expect((await stack())[0]).toMatchObject({
      state: "with_agent",
      answers: [{ answer: "seen", said: "Dismissed" }],
    });
  });

  test("an FYI marked read says nothing to the agent", async () => {
    const { agent, answer, stack } = await team();
    const release = await agent();
    const { cardId } = await release.tool({
      action: "post",
      key: "note",
      card: { kind: "fyi", title: "2.4 is out", body: "No errors so far." },
    });
    expect((await answer(release, cardId, { answer: "seen" })).status).toBe(200);
    expect(await release.messages()).toHaveLength(0);
    expect((await stack())[0]).toMatchObject({ state: "done" });
  });
});

describe("an answer id", () => {
  test("that belongs to another answer is refused, and the card still waits", async () => {
    const { agent, answer, stack } = await team();
    const release = await agent();
    const other = await agent();
    const first = await release.tool({ action: "post", key: "a", card: card("A?") });
    const second = await release.tool({ action: "post", key: "b", card: card("B?") });
    const elsewhere = await other.tool({ action: "post", key: "c", card: card("C?") });
    const note = await release.tool({
      action: "post",
      key: "n",
      card: { kind: "fyi", title: "2.4 is out", body: "" },
    });
    const answerId = crypto.randomUUID();
    expect((await answer(release, first.cardId, { answerId, answer: "yes" })).status).toBe(200);
    for (const [of, cardId, given] of [
      [release, second.cardId, "yes"],
      [other, elsewhere.cardId, "yes"],
      [release, note.cardId, "seen"],
    ] as const) {
      const refused = await answer(of, cardId, { answerId, answer: given });
      expect(refused).toMatchObject({
        status: 409,
        json: { code: "DECISION_CARD_ANSWER_ID_USED" },
      });
    }
    expect((await stack()).map((each) => [each.title, each.state])).toEqual([
      ["B?", "waiting"],
      ["C?", "waiting"],
      ["2.4 is out", "waiting"],
      ["A?", "with_agent"],
    ]);
    expect(await release.messages()).toHaveLength(1);
    expect(await other.messages()).toHaveLength(0);
  });

  test("of an answer they took back is refused, and the card waits again", async () => {
    const { ada, agent, answer, http, stack } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "r", card: card("Ship?") });
    const path = `/v1/workspaces/${release.workspaceId}/sessions/${release.session.id}`;
    const takeBack: Record<string, Record<string, unknown>> = {
      delete: {},
      edit: { expectedDraftRevision: 0, replaceDraft: true },
    };
    for (const [how, body] of Object.entries(takeBack)) {
      const answerId = crypto.randomUUID();
      expect((await answer(release, cardId, { answerId, answer: "yes" })).status).toBe(200);
      expect((await stack())[0]!.state).toBe("with_agent");
      const queue = await http(ada, "GET", `${path}/queue`);
      expect(queue.json.items).toHaveLength(1);
      const [message] = queue.json.items as { id: string; version: number }[];
      const taken = await http(ada, "POST", `${path}/queue/${message!.id}/${how}`, {
        clientEventId: crypto.randomUUID(),
        expectedTurnVersion: message!.version,
        ...body,
      });
      expect([how, taken.status]).toEqual([how, 200]);
      expect(await stack()).toMatchObject([{ state: "waiting", answers: [] }]);
      // A phone that never heard it went through sends it once more.
      expect(await answer(release, cardId, { answerId, answer: "yes" })).toMatchObject({
        status: 409,
        json: { code: "DECISION_CARD_ANSWER_ID_USED" },
      });
      expect(await stack()).toMatchObject([{ state: "waiting", answers: [] }]);
    }
  });

  test("sent five times at once marks an FYI read once", async () => {
    const { agent, answer } = await team();
    const release = await agent();
    const { cardId } = await release.tool({
      action: "post",
      key: "n",
      card: { kind: "fyi", title: "2.4 is out", body: "" },
    });
    const body = { answerId: crypto.randomUUID(), answer: "seen" };
    const sent = await Promise.all(Array.from({ length: 5 }, () => answer(release, cardId, body)));
    expect(sent.map((each) => [each.status, each.json.answers.length])).toEqual(
      Array.from({ length: 5 }, () => [200, 1]),
    );
  });

  test("may carry as much as a message of their own", async () => {
    const { agent, answer } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "r", card: card("Ship?") });
    const text = "w".repeat(20_000);
    const sent = await answer(release, cardId, { answer: "yes", text });
    expect(sent.status).toBe(200);
    expect(sent.json.answers[0].said).toBe(`Ship it\n\n${text}`);
  });
});

describe("who may see and answer", () => {
  test("a host that closes the chat closes its card", async () => {
    const { ada, agent, answer, http, stack } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "r", card: card("Ship?") });
    const note = await release.tool({
      action: "post",
      key: "n",
      card: { kind: "fyi", title: "2.4 is out", body: "" },
    });
    const path = `/v1/workspaces/${release.workspaceId}/decision-cards/${cardId}`;
    await withHost(
      () => false,
      async () => {
        expect(await stack()).toEqual([]);
        const refused = await Promise.all([
          http(ada, "PATCH", path, { awayUntil: new Date(Date.now() + 3_600_000).toISOString() }),
          answer(release, cardId, { answer: "yes" }),
          // One that would be refused with the card in the answer.
          answer(release, cardId, { answer: "yes", revision: 9 }),
          answer(release, note.cardId, { answer: "seen" }),
        ]);
        for (const each of refused) {
          expect(each.status).toBe(404);
          expect(JSON.stringify(each.json)).not.toContain("Ship");
        }
      },
    );
    // Reading the chat isn't yet answering in it.
    await withHost(
      (input) => input.operation === "session.read",
      async () => {
        expect(await stack()).toHaveLength(2);
        expect((await answer(release, cardId, { answer: "yes" })).status).toBe(404);
        expect((await answer(release, note.cardId, { answer: "seen" })).status).toBe(404);
      },
    );
    expect((await stack()).map((each) => each.state)).toEqual(["waiting", "waiting"]);
    expect(await release.messages()).toHaveLength(0);
  });

  test("an agent isn't shown cards of chats its host closes to it", async () => {
    const { second, agent } = await team();
    const open = await agent();
    const closed = await agent();
    const far = await agent({ workspaceId: second });
    await open.tool({ action: "post", key: "o", card: card("Open?") });
    const hidden = await closed.tool({ action: "post", key: "c", card: card("Closed?") });
    await far.tool({ action: "post", key: "f", card: card("Far?") });
    await withHost(
      (input) => input.target.sessionId !== closed.session.id,
      async () => {
        const asks = await agent({ visibility: "user_private" });
        const listed = await asks.tool({ action: "list" });
        expect(listed.stack.map((each: { title: string }) => each.title)).toEqual(["Open?"]);
        // It learns of the closed chat's card that it exists, of another workspace's nothing.
        expect(listed.notShownHere).toBe(1);
        await expect(
          asks.tool({
            action: "answer",
            cardId: hidden.cardId,
            answer: { answer: "yes", theirWords: "Yes" },
          }),
        ).rejects.toThrow("not waiting");
      },
    );
  });

  test("an agent learns nothing of what waits for its person in another workspace", async () => {
    const { ada, second, agent, stack, http } = await team();
    const near = await agent({ visibility: "user_private" });
    const far = await agent({ workspaceId: second, visibility: "user_private" });
    const there = await far.tool({ action: "post", key: "f", card: card("Far?"), priority: 5 });
    const posted = await near.tool({ action: "post", key: "a", card: card("A?") });
    expect(posted).toMatchObject({ position: 1, waiting: 1, priority: 2 });
    const listed = await near.tool({ action: "list" });
    expect(listed.stack.map((each: { title: string }) => each.title)).toEqual(["A?"]);
    expect(JSON.stringify(listed)).not.toContain("Far?");
    expect(listed.notShownHere).toBeUndefined();
    await expect(
      near.tool({
        action: "answer",
        cardId: there.cardId,
        answer: { answer: "yes", theirWords: "Yes" },
      }),
    ).rejects.toThrow("not waiting");
    // An older choice of keeper gives it no more.
    const settings = `/v1/workspaces/${near.workspaceId}/decision-card-settings`;
    const keeper = { workspaceId: near.workspaceId, sessionId: near.session.id };
    expect(await http(ada, "PUT", settings, { keeper })).toMatchObject({ status: 200 });
    expect(await http(ada, "GET", settings)).toMatchObject({ json: { keeper } });
    expect(await near.tool({ action: "list" })).toEqual(listed);
    // The person's own stack has both.
    expect((await stack()).map((each) => each.title)).toEqual(["Far?", "A?"]);
  });

  test("cards of a workspace the person left, or that turned them off, count for nothing", async () => {
    const { ada, second, agent, stack } = await team();
    const near = await agent({ visibility: "user_private" });
    const far = await agent({ workspaceId: second });
    await far.tool({ action: "post", key: "f", card: card("Far?"), priority: 4 });
    await near.tool({ action: "post", key: "n", card: card("Near?") });
    const { admin } = shared!;
    const titles = async () => (await stack()).map((each) => each.title);
    await admin`
      update workspaces set settings = settings - 'decisionCardsEnabled' where id = ${second}`;
    expect(await titles()).toEqual(["Near?"]);
    await admin`
      update workspaces set settings = jsonb_set(settings, '{decisionCardsEnabled}', 'true')
      where id = ${second}`;
    expect(await titles()).toEqual(["Far?", "Near?"]);
    await admin`
      delete from workspace_memberships where workspace_id = ${second} and subject_id = ${ada}`;
    expect(await titles()).toEqual(["Near?"]);
  });

  test("a private chat's card is unknown to everyone else", async () => {
    const { bea, agent, stack, answer } = await team();
    const secret = await agent({ visibility: "user_private" });
    const { cardId } = await secret.tool({ action: "post", key: "s", card: card("Raise?") });
    expect(await stack(bea)).toEqual([]);
    expect((await answer(secret, cardId, { answer: "yes" }, bea)).status).toBe(404);
    await expect(
      secret.tool({ action: "post", key: "s2", card: card("Raise?"), deciders: [bea] }),
    ).rejects.toThrow("can't open this chat");
  });

  test("the list says which chats a card's chat stands under, as far as they may see", async () => {
    const { accountId, ada, agent, bea, http, main, second } = await team();
    await setMemberNotificationsAllowed(client.db, {
      accountId,
      workspaceId: main,
      subjectId: bea,
      allowed: true,
    });
    const [top, middle, low, own, apart] = [
      await agent(),
      await agent(),
      await agent(),
      await agent({ visibility: "user_private" }),
      await agent({ workspaceId: second }),
    ];
    const under = async (child: typeof top, parent: typeof top) =>
      await shared!.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update sessions set parent_session_id = ${parent.session.id},
          root_session_id = ${top.session.id} where id = ${child.session.id}`;
      });
    await under(middle, top);
    await under(low, middle);
    const parents = async (subjectId = ada) =>
      (await http(subjectId, "GET", "/v1/decision-cards?requests=true")).json.sessionParents;
    expect(await parents()).toEqual({});
    await low.tool({ action: "post", key: "a", card: card("Ship it?"), deciders: [ada, bea] });
    await apart.tool({ action: "post", key: "b", card: card("Bill it?") });
    const whole = {
      [low.session.id]: middle.session.id,
      [middle.session.id]: top.session.id,
    };
    expect(await parents()).toEqual(whole);
    // A question too, and nothing twice.
    await middle.pause({ question: "Which box?" });
    expect(await parents()).toEqual(whole);
    // The way up ends at a chat the person can't open.
    await under(middle, own);
    expect(await parents()).toEqual({
      [low.session.id]: middle.session.id,
      [middle.session.id]: own.session.id,
    });
    expect(await parents(bea)).toEqual({ [low.session.id]: middle.session.id });
    // So it does where a host decides who may open it, and neither its own parent
    // nor what is above it is named.
    await under(middle, top);
    const except = (...refused: string[]) =>
      withHost((input) => !refused.includes(input.target.sessionId), parents);
    expect(await except()).toEqual(whole);
    expect(await except(top.session.id)).toEqual({ [low.session.id]: middle.session.id });
    expect(await except(middle.session.id)).toEqual({});
  });

  test("a teammate who isn't asked sees the chat but can't answer its card", async () => {
    const { bea, agent, stack, answer } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "r", card: card("Ship?") });
    expect(await stack(bea)).toEqual([]);
    expect((await answer(release, cardId, { answer: "yes" }, bea)).status).toBe(403);
    expect(await release.messages()).toHaveLength(0);
  });

  test("someone else is asked only when they let other people's agents reach them", async () => {
    const { accountId, main, ada, bea, agent, stack } = await team();
    const release = await agent();
    const ask = () =>
      release.tool({ action: "post", key: "r", card: card("Ship?"), deciders: [ada, bea] });
    await expect(ask()).rejects.toThrow("hasn't allowed other people's agents");
    expect(await stack()).toEqual([]);
    await setMemberNotificationsAllowed(client.db, {
      accountId,
      workspaceId: main,
      subjectId: bea,
      allowed: true,
    });
    await ask();
    expect(await stack(bea)).toMatchObject([{ title: "Ship?", state: "waiting" }]);
  });

  test("a shared chat's agent isn't told of the person's private cards", async () => {
    const { agent } = await team();
    const secret = await agent({ visibility: "user_private" });
    const open = await agent();
    await secret.tool({ action: "post", key: "s", card: card("Raise?") });
    await open.tool({ action: "post", key: "r", card: card("Ship?") });
    const fromShared = await open.tool({ action: "list" });
    expect(fromShared.stack.map((each: { title: string }) => each.title)).toEqual(["Ship?"]);
    expect(fromShared.notShownHere).toBe(1);
    const fromPrivate = await secret.tool({ action: "list" });
    expect(fromPrivate.stack.map((each: { title: string }) => each.title)).toEqual([
      "Raise?",
      "Ship?",
    ]);
  });

  test("a reason written for one person is not told to another", async () => {
    const { ada, bea, agent, stack, accountId, main } = await team();
    await setMemberNotificationsAllowed(client.db, {
      accountId,
      workspaceId: main,
      subjectId: ada,
      allowed: true,
    });
    const [ship, keeper] = [await agent(), await agent()];
    await ship.worksFor(bea);
    const both = { deciders: [ada, bea] };
    const { cardId } = await ship.tool({ action: "post", key: "a", card: card("A?"), ...both });
    const because = "Ada: after her holiday";
    await keeper.tool({ action: "priority", cardId, priority: 1, because });
    const seen = async () => (await ship.tool({ action: "list" })).stack[0];
    expect(await seen()).toMatchObject({ title: "A?", priority: 2 });
    expect(await seen()).not.toHaveProperty("priorityBecause");
    expect((await stack(bea))[0]).toMatchObject({ priority: 2, priorityReason: null });
    await ship.worksFor(ada);
    expect(await seen()).toMatchObject({ title: "A?", priority: 1, priorityBecause: because });
  });

  test("a shared chat's agent isn't told a reason written in a private chat", async () => {
    const { ada, agent, stack } = await team();
    const secret = await agent({ visibility: "user_private" });
    const open = await agent();
    const other = await agent();
    const because = "Ada: we let the supplier go on Friday";
    const change = { action: "priority", priority: 3, because };
    const first = await open.tool({ action: "post", key: "a", card: card("A?") });
    const second = await open.tool({ action: "post", key: "b", card: card("B?") });
    await secret.tool({ ...change, cardId: first.cardId });
    await other.tool({ ...change, cardId: second.cardId });
    const from = async (chat: typeof open) =>
      (await chat.tool({ action: "list" })).stack as Record<string, unknown>[];
    for (const chat of [open, other]) {
      const [a, b] = await from(chat);
      expect(a).toMatchObject({ title: "A?", priority: 3 });
      expect(a).not.toHaveProperty("priorityBecause");
      expect(b).toMatchObject({ title: "B?", priority: 3, priorityBecause: because });
    }
    // Their own chat, and they themselves, read both.
    expect(await from(secret)).toMatchObject([
      { priorityBecause: because },
      { priorityBecause: because },
    ]);
    expect(await stack(ada)).toMatchObject([
      { priorityReason: { because } },
      { priorityReason: { because } },
    ]);
    // Nor one from a shared chat the host closes to its agent.
    await withHost(
      (input) => input.target.sessionId !== other.session.id,
      async () => {
        const [, b] = await from(await agent());
        expect(b).toMatchObject({ title: "B?", priority: 3 });
        expect(b).not.toHaveProperty("priorityBecause");
      },
    );
  });
});

describe("the agent's tool", () => {
  test("posting the same card again changes nothing; an answered one must say what changed", async () => {
    const { agent, stack, answer } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "r", card: card("Ship?") });
    expect(await release.tool({ action: "post", key: "r", card: card("Ship?") })).toMatchObject({
      cardId,
      unchanged: true,
    });
    await answer(release, cardId, { answer: "words", text: "Which version?" });
    await expect(
      release.tool({ action: "post", key: "r", card: card("Ship 2.4?") }),
    ).rejects.toThrow("card.changed");
    await release.tool({
      action: "post",
      key: "r",
      card: card("Ship 2.4?", { changed: "Named the version" }),
    });
    expect((await stack())[0]).toMatchObject({
      state: "waiting",
      revision: 2,
      changed: "Named the version",
      answers: [{ said: "Which version?" }],
    });
  });

  test("one that only words can answer has no yes, for the person, an older app or an agent", async () => {
    const { agent, stack, answer } = await team();
    const release = await agent();
    const asks = card("Which address?", { yesLabel: null });
    const { cardId } = await release.tool({ action: "post", key: "r", card: asks });
    // An older app draws the yes button it knows, and reads why it doesn't count.
    expect((await stack())[0]).toMatchObject({ yesLabel: "Yes", wordsOnly: true });
    expect(await release.tool({ action: "post", key: "r", card: asks })).toMatchObject({
      unchanged: true,
    });
    const refused = await answer(release, cardId, { answer: "yes" });
    expect([refused.status, JSON.stringify(refused.json)]).toEqual([
      422,
      expect.stringContaining("no yes button"),
    ]);
    await expect(
      release.tool({
        action: "answer",
        key: "r",
        answer: { answer: "yes", theirWords: "Storgata 5" },
      }),
    ).rejects.toThrow("no yes button");
    expect((await stack())[0]).toMatchObject({ state: "waiting" });
    const sent = await answer(release, cardId, { answer: "words", text: "Storgata 5" });
    expect(sent.json.answers[0]).toMatchObject({ answer: "words", said: "Storgata 5" });

    // Choices and an FYI have their own button, and a text goes out on a yes.
    const choices = [
      { id: "a", label: "Office" },
      { id: "b", label: "Home" },
    ];
    await release.tool({
      action: "post",
      key: "c",
      card: card("Where to?", { yesLabel: null, choices }),
    });
    expect((await stack()).find((each) => each.title === "Where to?")).toMatchObject({
      wordsOnly: false,
    });
    await expect(
      release.tool({
        action: "post",
        key: "d",
        card: card("Send it?", { yesLabel: null, draft: { text: "Hello" } }),
      }),
    ).rejects.toThrow("yes button");
  });

  test("it takes back an email that waits for them, once", async () => {
    const { ada, agent } = await team();
    await registerPhone(ada);
    const release = await agent();
    const cardId = await release.waitingEmail();
    const pushes = await shared!.admin`
      select payload ->> 'body' as body from opengeni_private.native_push_deliveries
      where payload ->> 'sessionId' = ${release.session.id}`;
    expect(pushes.map(({ body }) => body)).toEqual([
      expect.stringMatching(/^Needs your approval: Send an email/u),
    ]);
    const withdraw = { action: "withdraw", cardId, because: "Anna called" };
    expect(await release.tool(withdraw)).toEqual({ ok: true, cardId, withdrawn: true });
    await expect(release.tool(withdraw)).rejects.toThrow("No undecided email of this chat");
    const events = await shared!.admin`
      select payload from session_events
      where session_id = ${release.session.id} and type = 'session.approval.withdrawn'`;
    expect(events.map(({ payload }) => payload)).toEqual([
      { approvalId: cardId, because: "Anna called" },
    ]);
    const items = await shared!.admin`
      select status from opengeni_private.inbox_items where session_id = ${release.session.id}`;
    expect(items.map(({ status }) => status)).toEqual(["withdrawn"]);
  });

  test("it takes back a waiting email by the id list gave", async () => {
    const { agent } = await team();
    const release = await agent();
    await release.waitingEmail();
    const [item] = await shared!.admin`
      select id from opengeni_private.inbox_items where session_id = ${release.session.id}`;
    const withdraw = { action: "withdraw", cardId: item!.id as string };
    expect(JSON.stringify(await release.tool({ action: "list" }))).toContain(withdraw.cardId);
    expect(await release.tool(withdraw)).toEqual({
      ok: true,
      cardId: withdraw.cardId,
      withdrawn: true,
    });
  });

  test("it says what waiting costs, and the person's own priority stays", async () => {
    const { ada, agent, stack, http } = await team();
    const one = await agent();
    const two = await agent();
    const a = await one.tool({ action: "post", key: "a", card: card("A?") });
    expect(a).toMatchObject({ priority: 2, position: 1 });
    const b = await two.tool({ action: "post", key: "b", card: card("B?"), priority: 3 });
    expect(b).toMatchObject({ priority: 3, position: 1, waiting: 2 });
    const titles = async () => (await stack()).map((each) => each.title);
    expect(await titles()).toEqual(["B?", "A?"]);
    // The same card with another priority is moved, not asked again.
    expect(
      await one.tool({ action: "post", key: "a", card: card("A?"), priority: 4 }),
    ).toMatchObject({ unchanged: true, priority: 4, position: 1 });
    expect(await two.tool({ action: "priority", key: "b", priority: 5 })).toMatchObject({
      ok: true,
      priority: 5,
      position: 1,
    });
    expect((await stack()).map((each) => [each.title, each.revision])).toEqual([
      ["B?", 1],
      ["A?", 1],
    ]);
    // A key is this chat's own.
    await expect(two.tool({ action: "priority", key: "a", priority: 1 })).rejects.toThrow(
      "no card with the key a",
    );

    const path = `/v1/workspaces/${two.workspaceId}/decision-cards/${b.cardId}`;
    expect(await http(ada, "PATCH", path, { priority: 1 })).toMatchObject({
      status: 200,
      json: { priority: 1 },
    });
    expect(await two.tool({ action: "priority", key: "b", priority: 5 })).toMatchObject({
      priority: 1,
      theySetPriority: true,
      position: 2,
    });
    expect((await one.tool({ action: "list" })).stack).toMatchObject([
      { title: "A?", priority: 4 },
      { title: "B?", priority: 1, theySetPriority: true },
    ]);
    for (const priority of [0, 6, 2.5]) {
      expect((await http(ada, "PATCH", path, { priority })).status).toBe(422);
    }
  });

  test("it changes another chat's card for the person, with a reason they see", async () => {
    const { ada, agent, stack, http } = await team();
    const one = await agent();
    const two = await agent();
    const a = await one.tool({ action: "post", key: "a", card: card("A?"), priority: 3 });
    await two.tool({ action: "post", key: "b", card: card("B?") });
    const change = { action: "priority", cardId: a.cardId, priority: 1 };
    await expect(two.tool(change)).rejects.toThrow("needs because");
    const because = "You said: releases can wait until Monday";
    expect(await two.tool({ ...change, because })).toMatchObject({
      ok: true,
      priority: 1,
      position: 2,
      waiting: 2,
    });
    expect(await stack()).toMatchObject([
      { title: "B?", priorityReason: null },
      { title: "A?", priority: 1, priorityReason: { agentSessionId: two.session.id, because } },
    ]);
    // The agent that asked learns it, and repeating its own number changes nothing.
    expect(
      await one.tool({ action: "post", key: "a", card: card("A?"), priority: 3 }),
    ).toMatchObject({ unchanged: true, priority: 1 });
    expect((await one.tool({ action: "list" })).stack).toMatchObject([
      { title: "B?" },
      { title: "A?", priority: 1, priorityBecause: because },
    ]);
    // Its own card needs no reason, by id either.
    expect(await one.tool({ action: "priority", cardId: a.cardId, priority: 4 })).toMatchObject({
      priority: 4,
      position: 1,
    });
    expect((await stack())[0]).toMatchObject({ title: "A?", priorityReason: null });

    const path = `/v1/workspaces/${one.workspaceId}/decision-cards/${a.cardId}`;
    await http(ada, "PATCH", path, { priority: 2 });
    expect(await two.tool({ ...change, because })).toMatchObject({
      priority: 2,
      theySetPriority: true,
    });
    await expect(two.tool({ ...change, because, cardId: crypto.randomUUID() })).rejects.toThrow(
      "not waiting in the stack",
    );
  });

  test("an older client's place becomes the priority it now means", async () => {
    const { ada, agent, stack, http } = await team();
    const release = await agent();
    const a = await release.tool({ action: "post", key: "a", card: card("A?") });
    const b = await release.tool({ action: "post", key: "b", card: card("B?"), priority: 3 });
    const put = (place: unknown) =>
      http(ada, "PATCH", `/v1/workspaces/${release.workspaceId}/decision-cards/${a.cardId}`, {
        place,
      });
    expect((await put("top")).json).toMatchObject({ priority: 5 });
    expect((await stack())[0]!.title).toBe("A?");
    expect((await put("bottom")).json).toMatchObject({ priority: 1 });
    expect((await put({ before: b.cardId })).json).toMatchObject({ priority: 3 });
    expect((await put({ after: crypto.randomUUID() })).status).toBe(422);
  });

  test("it withdraws a card that no longer needs them", async () => {
    const { agent, stack, answer } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "r", card: card("Ship?") });
    expect(await release.tool({ action: "withdraw", key: "r" })).toMatchObject({ withdrawn: true });
    expect((await stack())[0]).toMatchObject({ state: "withdrawn" });
    const late = await answer(release, cardId, { answer: "yes" });
    expect(late).toMatchObject({ status: 409, json: { reason: "withdrawn" } });
  });

  test("it passes on an answer the person gave in another chat", async () => {
    const { agent, stack } = await team();
    const asks = await agent();
    const hears = await agent();
    const { cardId } = await asks.tool({ action: "post", key: "r", card: card("Ship?") });
    expect(
      await hears.tool({
        action: "answer",
        cardId,
        answer: { answer: "yes", theirWords: "Yes, ship the release." },
      }),
    ).toMatchObject({ ok: true, recorded: true });
    const [settled] = await stack();
    expect(settled!.answers).toEqual([
      expect.objectContaining({ agentSessionId: hears.session.id, answer: "yes" }),
    ]);
    // The same question can't be answered twice.
    await expect(
      hears.tool({ action: "answer", cardId, answer: { answer: "no", theirWords: "No" } }),
    ).rejects.toThrow("not waiting");
  });

  test("a picture has to be a published image", async () => {
    const { agent } = await team();
    const release = await agent();
    await expect(
      release.tool({
        action: "post",
        key: "r",
        card: card("Ship?", {
          pictures: [{ fileId: crypto.randomUUID(), shows: "The new screen" }],
        }),
      }),
    ).rejects.toThrow("Publish the image");
  });
});

describe("an answer an agent gave for the person", () => {
  const theirWords = "Yes, ship the release.";

  /** A card that another chat's agent has answered for Ada. */
  async function answeredForAda() {
    const rig = await team();
    const asks = await rig.agent();
    const hears = await rig.agent();
    const { cardId } = await asks.tool({ action: "post", key: "r", card: card("Ship?") });
    await hears.tool({ action: "answer", cardId, answer: { answer: "yes", theirWords } });
    const [settled] = await rig.stack();
    const answerId = settled!.answers[0].id as string;
    const back = (subjectId = rig.ada, of = answerId) =>
      rig.http(
        subjectId,
        "POST",
        `/v1/workspaces/${asks.workspaceId}/decision-cards/${cardId}/answers/${of}/take-back`,
      );
    return { ...rig, asks, hears, cardId, answerId, back };
  }

  test("taken back, once or three times at once: its chat hears it once and the card waits", async () => {
    const { ada, answer, asks, back, cardId, hears, stack } = await answeredForAda();
    expect(await asks.messages()).toHaveLength(0);
    const taken = await Promise.all([back(), back(), back()]);
    expect(taken.map((each) => each.status)).toEqual([200, 200, 200]);
    const messages = await asks.messages();
    expect(messages).toHaveLength(1);
    expect(messages[0]!.payload).toMatchObject({
      text: `Taken back: Ship it\n\n${theirWords}`,
      modelContext: `This message takes back an answer to your decision card "Ship?" (key "r"). An agent recorded ${JSON.stringify(`Ship it\n\n${theirWords}`)} as their answer. Stop anything you are doing because of it. Undo what you did because of it where that is safe, and tell them what stays done. The card waits for them again.`,
    });
    const [waits] = await stack();
    expect(waits).toMatchObject({ id: cardId, state: "waiting", revision: 1 });
    expect(waits!.answers).toEqual([
      expect.objectContaining({
        agentSessionId: hears.session.id,
        by: { subjectId: ada, label: "Ada" },
        takenBackAt: expect.any(String),
      }),
    ]);
    // Every agent that lists it learns that the answer was wrong.
    const said = `Ship it\n\n${theirWords}`;
    expect((await hears.tool({ action: "list" })).stack).toEqual([
      expect.objectContaining({ cardId, theyTookBack: said }),
    ]);
    const { stack: own, yourCards } = await asks.tool({ action: "list" });
    expect(own[0]).toMatchObject({ key: "r", theyTookBack: said });
    expect(yourCards[0].answers).toEqual([expect.objectContaining({ said, takenBack: true })]);
    // Their own answer counts, and is not marked.
    expect((await answer(asks, cardId, { answer: "no" })).status).toBe(200);
    const [settled] = await stack();
    expect(settled!.answers.map((each: { said: string }) => each.said)).toEqual([said, "Hold it"]);
    expect(settled!.answers[1].takenBackAt).toBeNull();
    // Too late to take the first one back again, and nothing changes.
    expect(await back()).toMatchObject({ status: 200, json: { state: "with_agent" } });
    expect(await asks.messages()).toHaveLength(2);
  });

  test("removed from the queue before the agent read it: the answer counts again", async () => {
    const { ada, asks, back, http, stack } = await answeredForAda();
    const path = `/v1/workspaces/${asks.workspaceId}/sessions/${asks.session.id}/queue`;
    const remove: Record<string, Record<string, unknown>> = {
      delete: {},
      edit: { expectedDraftRevision: 0, replaceDraft: true },
    };
    // Each time it can be taken back anew, and its chat hears of that too.
    for (const [how, body] of Object.entries(remove)) {
      expect(await back()).toMatchObject({ status: 200, json: { state: "waiting" } });
      const { items } = (await http(ada, "GET", path)).json as {
        items: { id: string; version: number }[];
      };
      expect(items).toHaveLength(1);
      const removed = await http(ada, "POST", `${path}/${items[0]!.id}/${how}`, {
        clientEventId: crypto.randomUUID(),
        expectedTurnVersion: items[0]!.version,
        ...body,
      });
      expect([how, removed.status]).toEqual([how, 200]);
      expect((await stack())[0]).toMatchObject({
        state: "done",
        answers: [{ takenBackAt: null }],
      });
      expect((await asks.tool({ action: "list" })).stack).toEqual([]);
    }
    expect((await back()).json).toMatchObject({ state: "waiting" });
    expect((await http(ada, "GET", path)).json.items).toHaveLength(1);
  });

  test.each([
    { first: "take back", left: { state: "done", answers: [{ takenBackAt: null }] }, waits: 0 },
    // The agent still hears that the answer was taken back.
    { first: "none", left: { state: "waiting", answers: [{}] }, waits: 1 },
  ])(
    "their own answer after it removed too, $first before it: the card and its chat agree",
    async ({ first, left, waits }) => {
      const { ada, answer, asks, back, cardId, http, stack } = await answeredForAda();
      const path = `/v1/workspaces/${asks.workspaceId}/sessions/${asks.session.id}/queue`;
      const queue = async () =>
        (await http(ada, "GET", path)).json.items as { id: string; version: number }[];
      const remove = async (id: string) => {
        const turn = (await queue()).find((each) => each.id === id);
        const removed = await http(ada, "POST", `${path}/${id}/delete`, {
          clientEventId: crypto.randomUUID(),
          expectedTurnVersion: turn!.version,
        });
        expect(removed.status).toBe(200);
      };
      expect((await back()).status).toBe(200);
      const [takenBack] = await queue();
      expect((await answer(asks, cardId, { answer: "no" })).status).toBe(200);
      const own = (await queue()).find((each) => each.id !== takenBack!.id);
      if (first === "take back") {
        await remove(takenBack!.id);
        expect((await stack())[0]!.answers.map((each: { said: string }) => each.said)).toEqual([
          `Ship it\n\n${theirWords}`,
          "Hold it",
        ]);
      }
      await remove(own!.id);
      const [after] = await stack();
      expect(after).toMatchObject(left);
      expect(after!.answers[0].takenBackAt === null).toBe(first === "take back");
      expect((await asks.tool({ action: "list" })).stack).toHaveLength(waits);
      expect(await queue()).toHaveLength(waits);
    },
  );

  test("the agent may post the card again without saying what changed since then", async () => {
    const { asks, back, stack } = await answeredForAda();
    const again = { action: "post", key: "r", card: card("Ship tonight?") };
    await expect(asks.tool(again)).rejects.toThrow("Say in card.changed");
    await back();
    await asks.tool(again);
    expect((await stack())[0]).toMatchObject({ title: "Ship tonight?", state: "waiting" });
  });

  test("only the person it was given for can take it back, and only one an agent gave", async () => {
    const { agent, answer, asks, back, bea, http, ada, stack } = await answeredForAda();
    expect((await back(bea)).status).toBe(404);
    expect((await back(ada, crypto.randomUUID())).status).toBe(404);
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "own", card: card("Mine?") });
    const answerId = crypto.randomUUID();
    await answer(release, cardId, { answerId, answer: "yes" });
    const own = await http(
      ada,
      "POST",
      `/v1/workspaces/${release.workspaceId}/decision-cards/${cardId}/answers/${answerId}/take-back`,
    );
    expect(own.status).toBe(404);
    // Both still count. No turn is followed for one that came through another chat.
    expect((await stack()).map((each) => each.state)).toEqual(["with_agent", "done"]);
    expect(await release.messages()).toHaveLength(1);
    expect(await asks.messages()).toHaveLength(0);
  });

  test("a card its agent has changed since is shown as it is, and its chat hears nothing", async () => {
    const { asks, back } = await answeredForAda();
    const changed = card("Ship tonight?", { changed: "It has to be tonight" });
    await asks.tool({ action: "post", key: "r", card: changed });
    expect(await back()).toMatchObject({
      status: 409,
      json: { reason: "changed", card: { title: "Ship tonight?", state: "waiting" } },
    });
    expect(await asks.messages()).toHaveLength(0);
  });
});

describe("what the tool returns and refuses", () => {
  test("list stays short however many cards and answers there are, and counts the rest", async () => {
    const { ada, agent, stack } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "r", card: card("Ship?") });
    const { admin } = shared!;
    await admin`
      with copies as (
        insert into decision_cards (
          id, account_id, workspace_id, session_id, card_key, kind, title, content, updated_at)
        select gen_random_uuid(), account_id, workspace_id, session_id, 'copy-' || n, kind,
          repeat('A long question that fills its line. ', 4), content, now() - interval '1 day'
        from decision_cards, generate_series(1, 299) n where id = ${cardId}
        returning id, account_id, workspace_id
      )
      insert into decision_card_places (
        account_id, workspace_id, card_id, subject_id, kind, place)
      select account_id, workspace_id, id, ${ada}, 'decision', 1000 + row_number() over ()
      from copies`;
    await admin`
      insert into decision_card_answers (
        id, account_id, workspace_id, session_id, card_id, card_revision, subject_id, answer, said,
        created_at)
      select gen_random_uuid(), account_id, workspace_id, session_id, id, 1, ${ada}, 'words',
        n || repeat('w', 4000), now() + n * interval '1 second'
      from decision_cards, generate_series(1, 5) n where id = ${cardId}`;
    const listed = await release.tool({ action: "list" });
    expect(listed.stack).toHaveLength(30);
    expect(listed).toMatchObject({ moreBelow: 270, yourOlderCards: 280 });
    expect(listed.yourCards).toHaveLength(20);
    const [mine] = listed.yourCards;
    expect(mine).toMatchObject({ key: "r", earlierAnswers: 3 });
    expect(mine.answers.map((each: { said: string }) => each.said[0])).toEqual(["4", "5"]);
    expect(mine.answers[1]).toMatchObject({ saidShortened: true });
    expect(mine.answers[1].said).toHaveLength(500);
    expect(JSON.stringify(listed).length).toBeLessThan(20_000);
    // The person's own apps still get every card.
    expect(await stack()).toHaveLength(300);
  });

  /** Until this many of the test's connections wait for a lock. */
  const untilWaiting = async (wanted: number): Promise<void> => {
    for (let waiting = 0; waiting < wanted;) {
      await Bun.sleep(50);
      const [row] = await shared!.admin<{ waiting: number }[]>`
        select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`;
      waiting = row!.waiting;
    }
  };

  /** What a call returns, or fails with, when the card settles between its read and its write. */
  const whileSettling = async (
    cardId: string,
    state: "answered" | "withdrawn",
    call: () => Promise<unknown>,
    options: { postedAgain?: boolean } = {},
  ): Promise<unknown> => {
    const settling = await shared!.admin.reserve();
    const posting = await shared!.admin.reserve();
    let result: Promise<unknown>;
    try {
      const answerId = state === "answered" ? crypto.randomUUID() : null;
      await settling`begin`;
      if (answerId)
        await settling`insert into decision_card_answers (
            id, account_id, workspace_id, session_id, card_id, card_revision, subject_id, answer, said)
          select ${answerId}, card.account_id, card.workspace_id, card.session_id, card.id,
            card.revision, place.subject_id, 'yes', 'Ship it'
          from decision_cards card join decision_card_places place on place.card_id = card.id
          where card.id = ${cardId}`;
      await settling`update decision_cards
        set state = ${state}, settled_at = now(), answer_id = ${answerId} where id = ${cardId}`;
      result = call().catch((error) => String(error));
      await untilWaiting(1);
      if (options.postedAgain) {
        // It gets the table when the call has seen the card settled, and before it looks again.
        await posting`begin`;
        const locked = posting`lock table decision_cards in access exclusive mode`.execute();
        await untilWaiting(2);
        await settling`commit`;
        await locked;
        await posting`update decision_cards set state = 'waiting', settled_at = null,
          revision = revision + 1 where id = ${cardId}`;
        await posting`commit`;
      } else await settling`commit`;
    } finally {
      settling.release();
      posting.release();
    }
    return await result;
  };

  test("withdrawing a card that is being answered says so", async () => {
    const { agent } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "r", card: card("Ship?") });
    expect(
      await whileSettling(cardId, "answered", () => release.tool({ action: "withdraw", key: "r" })),
    ).toContain("already answered this card. Read the answer");
  });

  test("withdrawing what another call has just withdrawn is no failure", async () => {
    const { agent } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "r", card: card("Ship?") });
    expect(
      await whileSettling(cardId, "withdrawn", () =>
        release.tool({ action: "withdraw", key: "r" }),
      ),
    ).toEqual({ ok: true, key: "r", state: "withdrawn", withdrawn: false });
  });

  test("withdrawing takes back what another call has just posted again", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "r", card: card("Ship?") });
    const withdraw = () => release.tool({ action: "withdraw", key: "r" });
    expect(await whileSettling(cardId, "withdrawn", withdraw, { postedAgain: true })).toEqual({
      ok: true,
      key: "r",
      withdrawn: true,
    });
    expect((await stack())[0]).toMatchObject({ state: "withdrawn", revision: 2 });
  });

  test("a post never covers an answer they gave at that very moment", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    const post = (change: Record<string, unknown>) => () =>
      release.tool({ action: "post", key: "r", card: card("Ship?", change) });
    const { cardId } = await post({})();
    // Not even with a change to tell of, which was written before the answer.
    for (const change of [{ body: "Tested." }, { changed: "Tested." }]) {
      expect(await whileSettling(cardId, "answered", post(change))).toContain(
        "Someone already answered this card. Read the answer with action list.",
      );
      expect((await stack())[0]).toMatchObject({ body: "The build is green.", revision: 1 });
      await shared!.admin`update decision_cards
        set state = 'waiting', settled_at = null, answer_id = null where id = ${cardId}`;
    }
    // One that a call took back at that moment is posted again.
    await post({ changed: "Tested." })();
    expect(
      await whileSettling(cardId, "withdrawn", post({ changed: "Tested twice." })),
    ).toMatchObject({ ok: true, updated: true });
    expect((await stack())[0]).toMatchObject({ state: "waiting", revision: 3 });
  });

  test("in a shared chat, a card for one person never lands on another person's card", async () => {
    const { ada, bea, agent, answer, stack, accountId, main } = await team();
    await setMemberNotificationsAllowed(client.db, {
      accountId,
      workspaceId: main,
      subjectId: ada,
      allowed: true,
    });
    const report = await agent();
    const post = (title: string, more: Record<string, unknown> = {}) =>
      report.tool({ action: "post", key: "report", card: card(title), ...more });
    const { cardId } = await post("Send Ada's report?");
    await report.worksFor(bea);
    await expect(post("Send Bea's report?")).rejects.toThrow(
      /report is a card for someone else in this chat.*away from the people it asks now/,
    );
    expect(await stack()).toEqual([
      expect.objectContaining({ title: "Send Ada's report?", state: "waiting", revision: 1 }),
    ]);
    expect(await stack(bea)).toEqual([]);
    // Ada's settled card is no place for Bea's question either.
    expect((await answer(report, cardId, { answer: "yes" })).status).toBe(200);
    await expect(post("Send Bea's report?")).rejects.toThrow(/someone else in this chat/);
    // Naming her moves the card to her, as the refusal says.
    await post("Send Bea's report?", {
      card: card("Send Bea's report?", { changed: "It is Bea's now" }),
      deciders: [bea],
    });
    expect((await stack(bea)).map((each) => each.title)).toEqual(["Send Bea's report?"]);
    expect(await stack()).toEqual([]);
    // One that asks them both stays with both.
    await report.tool({ action: "post", key: "both", card: card("Ship?"), deciders: [ada, bea] });
    await report.tool({ action: "post", key: "both", card: card("Ship now?") });
    for (const subjectId of [ada, bea])
      expect((await stack(subjectId)).map((each) => each.title)).toContain("Ship now?");
  });

  test("posts at the same moment with one key all count, on one card", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    for (const round of [1, 2]) {
      await Promise.all(
        [1, 2, 3, 4, 5].map((n) =>
          release.tool({
            action: "post",
            key: "q",
            card: card("Ship?", { body: `${n} of round ${round}` }),
          }),
        ),
      );
      expect(await stack()).toEqual([
        expect.objectContaining({ title: "Ship?", state: "waiting", revision: round * 5 }),
      ]);
    }
  });

  test("an attempt that lost its turn changes nothing", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    await release.tool({ action: "post", key: "a", card: card("A?") });
    await release.tool({ action: "post", key: "b", card: card("B?") });
    const other = await (await agent()).tool({ action: "post", key: "c", card: card("C?") });
    release.replace();
    for (const call of [
      { action: "answer", key: "a", answer: { answer: "yes", theirWords: "Yes" } },
      { action: "priority", key: "b", priority: 5 },
      { action: "priority", cardId: other.cardId, priority: 5, because: "It can't wait" },
      { action: "post", key: "b", card: card("B?"), priority: 5 },
      { action: "post", key: "b", card: card("B, reworded?") },
      { action: "withdraw", key: "a" },
    ]) {
      await expect(release.tool(call)).rejects.toThrow("The calling turn was replaced");
    }
    expect((await stack()).map((each) => [each.title, each.state])).toEqual([
      ["A?", "waiting"],
      ["B?", "waiting"],
      ["C?", "waiting"],
    ]);
  });

  test("a question or approval that waits in the chat is no card, and keeps waiting", async () => {
    const { accountId, ada, agent, answer, http } = await team();
    const release = await agent();
    const asks = await agent();
    const pendingId = crypto.randomUUID();
    const { admin } = shared!;
    await admin`
      insert into session_human_input_requests (
        id, account_id, workspace_id, session_id, turn_id, turn_generation, creation_attempt_id,
        tool_call_id, questions)
      select ${pendingId}, ${accountId}, ${asks.workspaceId}, ${asks.session.id}, ${asks.turnId},
        execution_generation, ${asks.attemptId}, 'call-1', '[]'::jsonb
      from session_turns where id = ${asks.turnId}`;
    for (const by of [release, asks]) {
      await expect(
        by.tool({
          action: "answer",
          cardId: pendingId,
          answer: { answer: "yes", theirWords: "Yes" },
        }),
      ).rejects.toThrow("not waiting");
    }
    expect((await answer(asks, pendingId, { answer: "yes" })).status).toBe(404);
    const path = `/v1/workspaces/${asks.workspaceId}/decision-cards/${pendingId}`;
    expect((await http(ada, "PATCH", path, { awayUntil: null })).status).toBe(404);
    const [request] = await admin`
      select status, response from session_human_input_requests where id = ${pendingId}`;
    expect(request).toEqual({ status: "pending", response: null });
  });

  test("a phone of theirs is said to be alerted only when it is", async () => {
    const { ada, agent } = await team();
    await registerPhone(ada);
    const release = await agent();
    const { admin } = shared!;
    const sync = "opengeni_private.sync_decision_card_pushes_v1(uuid)";
    // Until a later release grants it, no alert goes out, and none is claimed.
    expect(await release.tool({ action: "post", key: "a", card: card("A?") })).toMatchObject({
      position: 1,
      phoneAlerted: false,
    });
    await admin.unsafe(`grant execute on function ${sync} to opengeni_app`);
    try {
      expect(
        await release.tool({ action: "post", key: "b", card: card("B?"), priority: 3 }),
      ).toMatchObject({ position: 1, phoneAlerted: false });
      expect(
        await release.tool({ action: "post", key: "c", card: card("C?"), priority: 4 }),
      ).toMatchObject({ position: 1, phoneAlerted: true });
    } finally {
      await admin.unsafe(`revoke execute on function ${sync} from opengeni_app`);
    }
  });

  test("a priority inside the card counts as one beside it", async () => {
    const { ada, agent, stack } = await team();
    await registerPhone(ada);
    const release = await agent();
    const { admin } = shared!;
    const sync = "opengeni_private.sync_decision_card_pushes_v1(uuid)";
    const post = (key: string, inside: unknown, beside: Record<string, unknown> = {}) =>
      release.tool({
        action: "post",
        key,
        card: card(`${key}?`, { priority: inside }),
        ...beside,
      });
    const pushes = async () =>
      await admin`
      select payload ->> 'title' as title from opengeni_private.native_push_deliveries
      where payload ->> 'sessionId' = ${release.session.id}`;
    await admin.unsafe(`grant execute on function ${sync} to opengeni_app`);
    try {
      const urgent = await post("urgent", 4);
      expect(urgent).toMatchObject({ priority: 4, position: 1, phoneAlerted: true });
      expect([...(await pushes())]).toEqual([{ title: "urgent?" }]);
      // The one beside the card wins, whatever stands inside it.
      expect(await post("beside", 5, { priority: 1 })).toMatchObject({
        priority: 1,
        phoneAlerted: false,
      });
      expect(await post("beside-only", "soon", { priority: 3 })).toMatchObject({ priority: 3 });
      expect(await post("neither", undefined)).toMatchObject({ priority: 2, phoneAlerted: false });
      // The same card again, with only its priority changed.
      expect(await post("neither", 3)).toMatchObject({ unchanged: true, priority: 3 });
      // One that is none is refused, as it is beside the card, and nothing is saved.
      for (const none of [6, 0, 2.5, "4", null]) {
        const wrong = /expected one of 1\|2\|3\|4\|5/u;
        await expect(post("wrong", none)).rejects.toThrow(wrong);
        await expect(post("wrong", undefined, { priority: none })).rejects.toThrow(wrong);
      }
      expect(await pushes()).toHaveLength(1);
    } finally {
      await admin.unsafe(`revoke execute on function ${sync} from opengeni_app`);
    }
    expect((await stack()).map((each) => each.title).sort()).toEqual([
      "beside-only?",
      "beside?",
      "neither?",
      "urgent?",
    ]);
    // It places the card and is no part of what the card says.
    const kept = await admin`
      select content from decision_cards where session_id = ${release.session.id}`;
    expect(kept).toHaveLength(4);
    for (const { content } of kept) expect(content).not.toHaveProperty("priority");
  });

  test("the people named inside the card are asked, as those named beside it", async () => {
    const { accountId, ada, bea, agent, main, stack } = await team();
    await setMemberNotificationsAllowed(client.db, {
      accountId,
      workspaceId: main,
      subjectId: bea,
      allowed: true,
    });
    const release = await agent();
    const post = (key: string, inside: unknown, beside: Record<string, unknown> = {}) =>
      release.tool({
        action: "post",
        key,
        card: card(`${key}?`, { deciders: inside }),
        ...beside,
      });
    const asked = async () =>
      await Promise.all(
        [ada, bea].map(async (each) => (await stack(each)).map(({ title }) => title).sort()),
      );
    await post("hers", [bea]);
    // The ones beside the card win, whatever stands inside it.
    await post("mine", "nobody", { deciders: [ada] });
    expect(await asked()).toEqual([["mine?"], ["hers?"]]);
    // Named again, the card moves; without a name it keeps whom it asks.
    await post("mine", [ada, bea]);
    await post("mine", undefined);
    expect(await asked()).toEqual([["mine?"], ["hers?", "mine?"]]);
    for (const none of [[], "ada", [""], Array(6).fill(ada)]) {
      await expect(post("wrong", none)).rejects.toThrow("card.deciders");
      await expect(post("wrong", undefined, { deciders: none })).rejects.toThrow("deciders");
    }
    await expect(post("wrong", [ada, 7])).rejects.toThrow("card.deciders.1: Invalid input");
    expect(await asked()).toEqual([["mine?"], ["hers?", "mine?"]]);
  });

  /** The tool as agents reach it: its answer to a call, and what is listed. */
  const served = async () => {
    const server = new FirstPartyMcpServer(
      { name: "cards", version: "1" },
      undefined,
      crypto.randomUUID(),
    );
    let input: z.ZodRawShape = {};
    const done = (() => ({ content: [{ type: "text", text: "{}" }] })) as never;
    registerDecisionCardTool({
      server: {
        registerTool: (name: string, config: { inputSchema: z.ZodRawShape }) => {
          input = config.inputSchema;
          server.registerTool(name, config, done);
        },
      },
      deps,
      grant: {},
      sessionId: crypto.randomUUID(),
    } as never);
    const plain = {
      ...input,
      card: DecisionCardDraft.optional().describe(input.card!.description!),
    };
    server.registerTool("plain", { inputSchema: plain }, done);
    const [near, far] = InMemoryTransport.createLinkedPair();
    const reader = new Client({ name: "reader", version: "1" });
    await server.connect(far);
    await reader.connect(near);
    return reader;
  };

  test("agents read the card's own schema, without what else it may hold", async () => {
    const reader = await served();
    const [published, asDrafted] = (await reader.listTools()).tools;
    expect(JSON.stringify(published!.inputSchema)).toBe(JSON.stringify(asDrafted!.inputSchema));
    const properties = published!.inputSchema.properties as Record<string, any>;
    expect(properties.card.properties).toHaveProperty("title");
    for (const inside of ["priority", "deciders"]) {
      expect(properties.card.properties).not.toHaveProperty(inside);
    }
    await reader.close();
  });

  test("a name the card doesn't have is told, by its path", async () => {
    const reader = await served();
    const ignored = async (inside: Record<string, unknown>, beside = {}) => {
      const result = await reader.callTool({
        name: "decision_card",
        arguments: { action: "post", key: "k", card: card("Ship?", inside), ...beside },
      });
      expect(result.content).toEqual([{ type: "text", text: "{}" }]);
      return ignoredToolArgumentsNote(result._meta);
    };
    expect(await ignored({})).toBeNull();
    expect(await ignored({ priority: 4, deciders: ["ada"], facts: [], draft: null })).toBeNull();
    expect(await ignored({ key: "k" })).toBe("Ignored, not arguments of this tool: card.key.");
    const pictureOf = { fileId: crypto.randomUUID(), shows: "The box", alt: "A box" };
    expect(
      await ignored(
        {
          because: "private words",
          suggestion: { pick: "Ship it", risk: "private words" },
          choices: [
            { id: "a", label: "A", hint: "private words" },
            { id: "b", label: "B", hint: "private words", picture: pictureOf },
          ],
        },
        { decideBy: "2030-01-01T00:00:00Z" },
      ),
    ).toBe(
      "Ignored, not arguments of this tool: decideBy, card.suggestion.risk, card.because, card.choices.hint, card.choices.picture.alt.",
    );
    expect(await ignored({ a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, wordsOnly: true })).toBe(
      "Ignored, not arguments of this tool: card.a, card.b, card.c, card.d, card.e and 2 more.",
    );
    await reader.close();
  });
});

describe("a card that says what its agent goes on with", () => {
  const soon = () => new Date(Date.now() + 60 * 60_000).toISOString();
  const boxes = (change: Record<string, unknown> = {}) =>
    card("Which box?", {
      ifYouWait: null,
      yesLabel: undefined,
      noLabel: undefined,
      choices: [
        { id: "s", label: "Small box" },
        { id: "l", label: "Large box" },
      ],
      assume: { pick: "The small box", choiceId: "s", at: soon() },
      ...change,
    });
  test("an agent can suggest the no button by name", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    const post = (change: Record<string, unknown>) =>
      release.tool({ action: "post", key: "ship", card: card("Ship it?", change) });
    await post({ suggestedChoiceId: "no" });
    expect((await stack())[0]).toMatchObject({ suggestedChoiceId: "no", noLabel: "Hold it" });
    // What the card shows anyway, so it isn't worth a refusal.
    await post({ suggestedChoiceId: "yes" });
    await expect(post({ suggestedChoiceId: "no", noLabel: null })).rejects.toThrow(
      "no noLabel to suggest",
    );
    await expect(post({ suggestedChoiceId: "Hold it" })).rejects.toThrow(
      // The error quotes the message as JSON.
      String.raw`not one of the choices, or \"no\" for the no button`,
    );
    await expect(
      release.tool({ action: "post", key: "box", card: boxes({ suggestedChoiceId: "yes" }) }),
    ).rejects.toThrow(/not one of the choices(?!, or)/);
  });

  /** The card's time comes, and the job that closes it runs. */
  const timePasses = async (of: { workspaceId: string; session: { id: string } }, id: string) => {
    await shared!.admin`
      update decision_cards set assume_at = now() - interval '1 second' where id = ${id}`;
    const due = (await listDueDecisionCards(client.db, 100)).filter((each) => each.cardId === id);
    for (const each of due) await settleDueDecisionCard(client.db, each);
    expect(due.map((each) => each.sessionId)).toEqual([of.session.id]);
  };

  test("closes at its time with the app closed; a later answer corrects it in one message", async () => {
    const { ada, agent, stack, answer } = await team();
    const release = await agent();
    const assume = { pick: "The small box", choiceId: "s", at: soon() };
    const { cardId } = await release.tool({
      action: "post",
      key: "box",
      card: boxes({ assume }),
    });
    expect((await stack())[0]).toMatchObject({
      state: "waiting",
      assume,
      assumed: null,
      ifYouWait: null,
    });
    await timePasses(release, cardId);
    expect((await stack())[0]).toMatchObject({
      state: "assumed",
      assumed: { pick: "The small box", choiceId: "s", early: false },
      answers: [],
    });
    // Its agent wakes with the authority of the turn that asked.
    const [told] = await shared!.admin<{ lineage: Record<string, unknown>; summary: string }[]>`
      select lineage, summary from session_system_updates
      where session_id = ${release.session.id} and source_id = ${cardId}`;
    expect(told!.lineage).toMatchObject({ causalTurnId: release.turnId });
    expect(await release.messages()).toHaveLength(0);
    const listed = await release.tool({ action: "list" });
    expect(listed.stack).toEqual([]);
    expect(listed.yourCards[0]).toMatchObject({ state: "assumed", wentWith: "The small box" });

    const corrected = await answer(release, cardId, { answer: "choice", choiceId: "l" }, ada);
    expect(corrected).toMatchObject({
      status: 200,
      json: { state: "with_agent", assumed: { pick: "The small box" } },
    });
    const messages = await release.messages();
    expect(messages).toHaveLength(1);
    expect(messages[0]!.payload).toMatchObject({
      text: "Large box",
      modelContext:
        'This message answers your decision card "Which box?" (key "box"). They answered by picking the choice "l". You had already gone on with this, without an answer: "The small box". Their answer replaces it.',
    });
    // The first answer still wins over the next one.
    expect((await answer(release, cardId, { answer: "choice", choiceId: "s" })).status).toBe(409);
  });

  test("a dismissed card the agent had gone on with leaves that standing", async () => {
    const { agent, answer } = await team();
    const release = await agent();
    const assume = { pick: "The small box", choiceId: "s", at: soon() };
    const { cardId } = await release.tool({
      action: "post",
      key: "box",
      card: boxes({ assume }),
    });
    await timePasses(release, cardId);
    expect((await answer(release, cardId, { answer: "seen" })).status).toBe(200);
    const [message] = await release.messages();
    const { modelContext } = message!.payload as { modelContext: string };
    expect(modelContext).toContain("neither a yes nor a no");
    expect(modelContext).toContain(
      'gone on with this, without an answer: "The small box". That stands.',
    );
    expect(modelContext).not.toContain("Don't do what needed their yes");
  });

  test("what the controls in a card's own HTML say goes along with the answer", async () => {
    const { agent, stack, answer } = await team();
    const sales = await agent();
    const html = '<label>Deposit <input type="range" name="deposit" value="30"></label>';
    const post = (key: string, over: Record<string, unknown>) =>
      sales.tool({ action: "post", key, card: card("How much up front?", over) });
    await expect(post("words", { html, body: "" })).rejects.toThrow("Say in body what html shows");
    const { cardId } = await post("deposit", { html, body: "I suggest 30%." });
    expect((await stack())[0]).toMatchObject({ id: cardId, html, body: "I suggest 30%." });

    const filled = { fields: { deposit: "40", who: ["a", "b"] }, fieldsSaid: "Deposit 40%" };
    const tooMany = Object.fromEntries(Array.from({ length: 61 }, (_, at) => [`f${at}`, "1"]));
    const refused = await answer(sales, cardId, { answer: "yes", fields: tooMany });
    expect(refused.status).toBe(422);
    // Each fits by itself, but not together: said so, and the card still waits.
    const long = { fields: { deposit: "40" }, fieldsSaid: "d".repeat(10_000) };
    const both = await answer(sales, cardId, { answer: "yes", text: "w".repeat(11_000), ...long });
    expect(both.status).toBe(422);
    expect(JSON.stringify(both)).toContain("too long to send");
    expect((await stack())[0]).toMatchObject({ id: cardId, state: "waiting" });
    const given = { answer: "yes", text: "If they sign now.", ...filled };
    expect((await answer(sales, cardId, given)).status).toBe(200);
    const [message] = await sales.messages();
    expect(message!.payload).toMatchObject({
      text: expect.stringMatching(/\n\nDeposit 40%\n\nIf they sign now\.$/u),
      modelContext: expect.stringContaining(
        ' Sent with the answer, as they read it: Deposit 40%. The controls\' values: {"deposit":"40","who":["a","b"]}.',
      ),
    });

    const plain = await post("plain", {});
    expect((await stack()).find((each) => each.id === plain.cardId)).toMatchObject({ html: null });
    expect((await answer(sales, plain.cardId, { answer: "yes", ...filled })).status).toBe(422);
  });

  test("the draft they changed on the card is what the agent gets, beside its own", async () => {
    const { agent, stack, answer } = await team();
    const mail = await agent();
    const draft = { to: "Bea", subject: "The boat", text: "Hello Bea,\n\nit is blue." };
    const { cardId } = await mail.tool({
      action: "post",
      key: "mail",
      card: card("Send it?", { draft }),
    });
    expect((await stack())[0]).toMatchObject({ id: cardId, draft, draftEditable: true });

    const theirs = { ...draft, text: 'Hello Bea,\n\nit is green.\n\n"Ada"' };
    const refused = async (body: Record<string, unknown>, status = 422) => {
      const sent = await answer(mail, cardId, { answer: "yes", ...body });
      expect(sent.status).toBe(status);
      return JSON.stringify(sent.json);
    };
    // Never a version of an older draft, an empty one, or one with other parts.
    expect(await refused({ draft: theirs, revision: 9 }, 409)).toContain("changed");
    await refused({ draft: { ...theirs, text: " \n" } });
    await refused({ draft: { ...theirs, to: "" } });
    await refused({ draft: { ...theirs, text: "x".repeat(8_001) } });
    await refused({ draft: { ...theirs, cc: "Cy" } });
    expect(await refused({ draft: { ...theirs, text: "Hi\u0000" } })).toContain("The message has");
    expect(await refused({ draft: { text: theirs.text } })).toContain("with the parts it has");
    expect(await refused({ answer: "no", draft: theirs })).toContain("goes with a yes");
    expect((await stack())[0]).toMatchObject({ id: cardId, state: "waiting", answers: [] });

    const answerId = crypto.randomUUID();
    const body = { answerId, answer: "yes", text: "Today, please.", draft: theirs };
    // On two devices at once, and again when the first reply was lost.
    const sent = await Promise.all([1, 2, 3].map(() => answer(mail, cardId, body)));
    expect(sent.map((each) => each.status)).toEqual([200, 200, 200]);
    const [settled] = await stack();
    expect(settled).toMatchObject({
      draft,
      answers: [
        { id: answerId, said: expect.stringMatching(/\n\nToday, please\.$/u), draft: theirs },
      ],
    });
    const messages = await mail.messages();
    expect(messages).toHaveLength(1);
    expect(messages[0]!.payload).toMatchObject({
      text: `${settled!.yesLabel}\n\nBea\n\nThe boat\n\n${theirs.text}\n\nToday, please.`,
      modelContext: `This message answers your decision card "Send it?" (key "mail"). They answered with the yes button, "${settled!.yesLabel}". They changed the draft on the card first. This is the version they said yes to: use it exactly as it is, not yours: ${JSON.stringify(theirs)}.`,
    });
    const listed = await mail.tool({ action: "list" });
    expect(listed.yourCards[0].answers).toEqual([
      expect.objectContaining({ draftTheyChanged: theirs }),
    ]);
    // A second device with another version hears what was approved.
    const late = await answer(mail, cardId, { answer: "yes", draft });
    expect(late).toMatchObject({
      status: 409,
      json: { reason: "answered", card: { answers: [{ draft: theirs }] } },
    });
  });

  test("a draft sent back as it was is no change, and words may come with a changed one", async () => {
    const { agent, stack, answer } = await team();
    const mail = await agent();
    const draft = { to: "Bea", subject: "The boat", text: "It is blue." };
    const post = (key: string) =>
      mail.tool({ action: "post", key, card: card("Send it?", { draft }) });
    const same = await post("same");
    const given = { answer: "yes", draft: { ...draft, text: "It is blue.\r\n" } };
    expect((await answer(mail, same.cardId, given)).status).toBe(200);
    const plain = await post("plain");
    expect((await answer(mail, plain.cardId, { answer: "yes" })).status).toBe(200);
    const [first, second] = await mail.messages();
    // What the agent reads is what it read before drafts could be changed.
    expect(first!.payload.text).toBe(second!.payload.text);
    expect(first!.payload.modelContext).toBe(
      String(second!.payload.modelContext).replace('"plain"', '"same"'),
    );
    expect(first!.payload.modelContext).toMatch(
      /^This message answers your decision card "Send it\?" \(key "same"\)\. They answered with the yes button, "[^"]+"\.$/u,
    );
    const answers = (await stack()).flatMap((each) => each.answers);
    expect(answers.map((each) => each.draft)).toEqual([null, null]);

    const words = await post("words");
    const theirs = { ...draft, subject: "", text: "It is green." };
    expect(
      (await answer(mail, words.cardId, { answer: "words", text: "Like this?", draft: theirs }))
        .status,
    ).toBe(200);
    expect((await mail.messages()).at(-1)!.payload).toMatchObject({
      text: "Like this?\n\nBea\n\nIt is green.",
      modelContext: `This message answers your decision card "Send it?" (key "words"). They answered in their own words, without pressing a button. They also changed the draft on the card, which isn't a yes by itself. Their version replaces yours: ${JSON.stringify(theirs)}.`,
    });

    // A choice may be not to send: only what it says is approved.
    const choices = [
      { id: "now", label: "Send it" },
      { id: "no", label: "Don't send it" },
    ];
    const buttons = { yesLabel: undefined, noLabel: undefined, choices };
    const which = await mail.tool({
      action: "post",
      key: "which",
      card: card("Send it?", { draft, ...buttons }),
    });
    const changed = { ...draft, text: "It is red." };
    const chosen = { answer: "choice", choiceId: "no", draft: changed };
    expect((await answer(mail, which.cardId, chosen)).status).toBe(200);
    const { modelContext, text } = (await mail.messages()).at(-1)!.payload;
    expect(text).toBe("Don't send it\n\nBea\n\nThe boat\n\nIt is red.");
    expect(modelContext).toBe(
      `This message answers your decision card "Send it?" (key "which"). They answered by picking the choice "no". They changed the draft on the card first. It isn't a yes to sending by itself: do what their choice says. Where that uses the draft, use their version exactly as it is, not yours: ${JSON.stringify(changed)}.`,
    );

    const none = await mail.tool({ action: "post", key: "none", card: card("Ship it?") });
    expect((await stack()).find((each) => each.id === none.cardId)).toMatchObject({
      draftEditable: false,
    });
    expect((await answer(mail, none.cardId, { answer: "yes", draft })).status).toBe(422);
  });

  test("a time is refused while nothing here can keep it", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    const { admin } = shared!;
    await admin.unsafe(`revoke execute on function ${LIST} from opengeni_app`);
    try {
      await expect(release.tool({ action: "post", key: "box", card: boxes() })).rejects.toThrow(
        "Post it again with assume but without at",
      );
      expect(await stack()).toEqual([]);
      const { cardId } = await release.tool({
        action: "post",
        key: "box",
        card: boxes({ assume: { pick: "The small box" } }),
      });
      expect((await stack())[0]).toMatchObject({ id: cardId, state: "waiting" });
    } finally {
      await admin.unsafe(`grant execute on function ${LIST} to opengeni_app`);
    }
  });

  test("the agent goes on early with something else, and the person can still answer", async () => {
    const { agent, stack, answer } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "box", card: boxes() });
    const chose = { pick: "The large box", choiceId: "l" };
    expect(await release.tool({ action: "withdraw", key: "box", chose })).toEqual({
      ok: true,
      key: "box",
      withdrawn: true,
      wentWith: "The large box",
    });
    expect((await stack())[0]).toMatchObject({
      state: "assumed",
      assumed: { ...chose, early: true },
    });
    const closed = (
      await listSessionEvents(client.db, release.workspaceId, release.session.id, 0, 500)
    )
      .filter((event) => event.type === "session.card.withdrawn")
      .map((event) => event.payload);
    expect(closed).toEqual([{ cardId, title: "Which box?", chose: "The large box" }]);
    // A second call, and the time the card named, find it closed.
    expect(await release.tool({ action: "withdraw", key: "box", because: "Not needed" })).toEqual({
      ok: true,
      key: "box",
      state: "assumed",
      wentWith: "The large box",
      withdrawn: false,
    });
    expect((await answer(release, cardId, { answer: "choice", choiceId: "s" })).status).toBe(200);
  });

  test("the agent goes on early and says why, which the closed card keeps", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "box", card: boxes() });
    const chose = { pick: "The large box", choiceId: "l" };
    const because = "The small one is sold out";
    expect(await release.tool({ action: "withdraw", key: "box", chose, because })).toMatchObject({
      withdrawn: true,
      wentWith: "The large box",
    });
    expect((await stack())[0]).toMatchObject({
      state: "assumed",
      assumed: { ...chose, early: true, because },
    });
    const closed = (
      await listSessionEvents(client.db, release.workspaceId, release.session.id, 0, 500)
    )
      .filter((event) => event.type === "session.card.withdrawn")
      .map((event) => event.payload);
    expect(closed).toEqual([{ cardId, title: "Which box?", chose: "The large box", because }]);
    // Posted again, the card asks afresh, without the old reason.
    await release.tool({ action: "post", key: "box", card: boxes() });
    expect((await stack())[0]).toMatchObject({ state: "waiting", assumed: null });
  });

  test("what they say in the chat afterwards can be recorded on the card", async () => {
    const { ada, bea, agent, stack } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "box", card: boxes() });
    await release.tool({ action: "withdraw", key: "box", chose: { pick: "The small box" } });
    const large = {
      action: "answer",
      key: "box",
      answer: { answer: "choice", choiceId: "l", theirWords: "no, take the large one" },
    };
    // What a teammate says in a shared chat is not the answer of the person it asked.
    await release.worksFor(bea);
    await expect(release.tool(large)).rejects.toThrow("not waiting");
    await release.worksFor(ada);
    await release.tool(large);
    expect((await stack())[0]).toMatchObject({
      id: cardId,
      state: "with_agent",
      assumed: { pick: "The small box" },
      answers: [{ answer: "choice", choiceId: "l", said: "Large box\n\nno, take the large one" }],
    });
    expect(await release.messages()).toHaveLength(0);
  });

  test("an agent's answer taken back leaves what it had gone on with, and no old time", async () => {
    const { agent, http, stack } = await team();
    const release = await agent();
    const hears = await agent();
    const back = (cardId: string, answerId: string) =>
      http(
        hears.session.createdBy!.subjectId!,
        "POST",
        `/v1/workspaces/${release.workspaceId}/decision-cards/${cardId}/answers/${answerId}/take-back`,
      );
    const wrong = { answer: "choice", choiceId: "l", theirWords: "large" };
    const answered = async (key: string) => {
      const posted = await release.tool({ action: "post", key, card: boxes() });
      await hears.tool({ action: "answer", cardId: posted.cardId, answer: wrong });
      const settled = (await stack()).find((each) => each.id === posted.cardId)!;
      return { cardId: posted.cardId as string, answerId: settled.answers[0].id as string };
    };
    // Its time came while the wrong answer stood: it waits, without a time.
    const late = await answered("late");
    await shared!.admin`
      update decision_cards set assume_at = now() - interval '1 second' where id = ${late.cardId}`;
    expect(await back(late.cardId, late.answerId)).toMatchObject({
      status: 200,
      json: { state: "waiting", assume: { pick: "The small box", choiceId: "s" } },
    });
    const [waits] = await stack();
    expect(waits!.assume.at).toBeUndefined();
    expect((await listDueDecisionCards(client.db, 100)).map((each) => each.cardId)).not.toContain(
      late.cardId,
    );
    // Its time hasn't come: it still stands.
    const early = await answered("early");
    const again = await back(early.cardId, early.answerId);
    expect(Date.parse(again.json.assume.at)).toBeGreaterThan(Date.now());
    // The agent had gone on already, so that is what holds again.
    const { cardId } = await release.tool({ action: "post", key: "gone", card: boxes() });
    await release.tool({ action: "withdraw", key: "gone", chose: { pick: "The small box" } });
    await release.tool({ action: "answer", key: "gone", answer: wrong });
    const { answers } = (await stack()).find((each) => each.id === cardId)!;
    const before = (await release.messages()).length;
    expect(await back(cardId, answers[0].id)).toMatchObject({
      status: 200,
      json: { state: "assumed", assumed: { pick: "The small box" } },
    });
    const told = (await release.messages()).slice(before);
    expect(told).toHaveLength(1);
    expect(told[0]!.payload).toMatchObject({
      modelContext: expect.stringMatching(
        /The card is back at what you had gone on with, "The small box"\.$/,
      ),
    });
  });

  test("a reason for taking it back is the person's to read", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    const { cardId } = await release.tool({ action: "post", key: "box", card: boxes() });
    await release.tool({ action: "withdraw", key: "box", because: "The shop closed" });
    expect((await stack())[0]).toMatchObject({
      id: cardId,
      state: "withdrawn",
      withdrawnBecause: "The shop closed",
      assumed: null,
    });
  });

  test("posting it again asks them again; the same card in another time zone changes nothing", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    const at = soon();
    const first = await release.tool({
      action: "post",
      key: "box",
      card: boxes({ assume: { pick: "The small box", at } }),
    });
    const elsewhere = new Date(Date.parse(at) + 2 * 3_600_000).toISOString().replace("Z", "+02:00");
    expect(
      await release.tool({
        action: "post",
        key: "box",
        card: boxes({ assume: { pick: "The small box", at: elsewhere } }),
      }),
    ).toMatchObject({ cardId: first.cardId, unchanged: true });
    await timePasses(release, first.cardId);
    expect(
      await release.tool({
        action: "post",
        key: "box",
        card: boxes({ assume: { pick: "The small box", at } }),
      }),
    ).toMatchObject({ cardId: first.cardId, updated: true, position: 1 });
    expect((await stack())[0]).toMatchObject({ state: "waiting", assumed: null, revision: 2 });
  });

  test("nothing that needs their yes is ever assumed", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    const post = (change: Record<string, unknown>) =>
      release.tool({ action: "post", key: "box", card: boxes(change) });
    const draft = { to: "bea@example.test", text: "Hello" };
    await expect(post({ draft, choices: [] })).rejects.toThrow("never on an assumption");
    await expect(post({ kind: "fyi", choices: [] })).rejects.toThrow("nothing to assume");
    await expect(post({ assume: { pick: "XL", choiceId: "xl" } })).rejects.toThrow(
      "not one of the choices",
    );
    await expect(post({ assume: null })).rejects.toThrow("or what you assume");
    await expect(
      post({ assume: { pick: "The small box", at: "2020-01-01T00:00:00Z" } }),
    ).rejects.toThrow("has passed already");
    expect(await stack()).toEqual([]);

    await release.tool({ action: "post", key: "mail", card: card("Send it?", { draft }) });
    await release.tool({
      action: "post",
      key: "news",
      card: card("News", { kind: "fyi", yesLabel: undefined, noLabel: undefined }),
    });
    await release.tool({ action: "post", key: "box", card: boxes() });
    const withdraw = (key: string, change: Record<string, unknown>) =>
      release.tool({ action: "withdraw", key, ...change });
    const chose = { pick: "Send it" };
    await expect(withdraw("mail", { chose })).rejects.toThrow("only on their yes");
    await expect(withdraw("news", { chose })).rejects.toThrow("asks nothing");
    await expect(withdraw("box", { chose: { pick: "XL", choiceId: "xl" } })).rejects.toThrow(
      "not one of the card's choices",
    );
    // Not with a reason either.
    await expect(withdraw("mail", { chose, because: "It is late" })).rejects.toThrow(
      "only on their yes",
    );
    expect((await stack()).map((each) => each.state)).toEqual(["waiting", "waiting", "waiting"]);
  });
});

describe("questions and approvals in the stack", () => {
  const titles = (cards: Record<string, any>[]) => cards.map((each) => each.title);
  /** Another thing the person's inbox asks of them. */
  const inboxItem = async (
    of: { workspaceId: string; session: { id: string; accountId: string } },
    subjectId: string,
    item: { kind: string; sourceKey: string; title: string },
  ) =>
    await shared!.admin`select opengeni_private.open_inbox_item_v1(
      ${of.session.accountId}::uuid, ${of.workspaceId}::uuid, ${of.session.id}::uuid, ${subjectId},
      ${item.kind}, ${item.sourceKey}, ${item.title}, '', 'normal', '[]'::jsonb)`;

  test("a paused goal can be dismissed from the stack, an agent's card only by an answer", async () => {
    const { ada, agent, http, stack } = await team();
    const [release, paused] = [await agent(), await agent()];
    await inboxItem(paused, ada, { kind: "goal_paused", sourceKey: "goal", title: "Paused" });
    const { cardId } = await release.tool({ action: "post", key: "r", card: card("Ship?") });
    const path = (id: string) => `/v1/workspaces/${release.workspaceId}/decision-cards/${id}`;
    const withRequests = async () =>
      (await http(ada, "GET", "/v1/decision-cards?requests=true")).json.cards as {
        id: string;
        request?: { kind: string };
      }[];
    const goal = (await withRequests()).find((each) => each.request?.kind === "goal_paused")!;
    expect(await http(ada, "PATCH", path(goal.id), { dismissed: true })).toMatchObject({
      status: 200,
      json: { state: "withdrawn" },
    });
    expect((await withRequests()).map((each) => each.id)).toEqual([cardId]);
    expect((await http(ada, "PATCH", path(cardId), { dismissed: true })).status).toBe(422);
    expect((await stack())[0]).toMatchObject({ state: "waiting" });
    expect(await release.messages()).toHaveLength(0);
  });

  test("stand among the cards in one order, only for a client that asks for them", async () => {
    const { ada, agent, stack, wholeStack } = await team();
    const [release, asks, buys] = [await agent(), await agent(), await agent()];
    await release.tool({ action: "post", key: "a", card: card("Today?"), priority: 4 });
    await release.tool({ action: "post", key: "b", card: card("Some day?"), priority: 2 });
    // Older than everything it stands level with, and in no hurry.
    await release.tool({ action: "post", key: "d", card: card("Whenever?"), priority: 3 });
    const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    // Its agent goes on without them before its own deadline and the question's.
    await release.tool({
      action: "post",
      key: "c",
      card: card("Soon?", {
        decideBy: inMinutes(90).toISOString(),
        assume: { pick: "Wait", at: inMinutes(30).toISOString() },
      }),
      priority: 3,
    });
    const expiresAt = inMinutes(60);
    const questionId = await asks.pause({ question: "Which box?", expiresAt });
    await buys.pause({ approvals: ["call-mail"] });
    // An account to connect asks; a plain notice doesn't.
    const blocked = { workspaceId: buys.workspaceId, session: buys.session };
    await inboxItem(blocked, ada, {
      kind: "notification",
      sourceKey: "connection-card:gmail",
      title: "Connect Gmail",
    });
    await inboxItem(blocked, ada, { kind: "notification", sourceKey: "done", title: "Done" });

    expect(titles(await stack())).toEqual(["Today?", "Soon?", "Whenever?", "Some day?"]);
    const all = await wholeStack();
    // The nearest deadline comes first among equals, then what has one.
    expect(titles(all).slice(0, 4)).toEqual(["Today?", "Soon?", "Which box?", "Whenever?"]);
    expect(all.map((each) => [each.priority, each.request?.kind ?? null])).toEqual([
      [4, null],
      [3, null],
      [3, "question"],
      [3, null],
      [3, "approval"],
      [3, "access"],
      [2, null],
    ]);
    expect(all[2]).toMatchObject({
      kind: "decision",
      state: "waiting",
      sessionId: asks.session.id,
      decideBy: expiresAt.toISOString(),
      request: { kind: "question", sourceKey: questionId, round: null },
      answers: [],
    });
    expect(all[4]!.request.sourceKey).toBe("call-mail");
  });

  test("a paused goal is shown unless its chat already asks something", async () => {
    const { ada, agent, wholeStack } = await team();
    const [idle, asks, posts] = [await agent(), await agent(), await agent()];
    for (const each of [idle, asks, posts]) {
      await inboxItem(each, ada, { kind: "goal_paused", sourceKey: "goal", title: "Paused" });
    }
    await asks.pause({ question: "Which box?" });
    await posts.tool({ action: "post", key: "a", card: card("Ship it?") });
    expect((await wholeStack()).map((each) => [each.title, each.sessionId])).toEqual([
      ["Paused", idle.session.id],
      ["Which box?", asks.session.id],
      ["Ship it?", posts.session.id],
    ]);
  });

  test("an agent sees them, and may move one with a reason but never answer it", async () => {
    const { ada, http, second, agent, wholeStack } = await team();
    const elsewhere = await agent({ workspaceId: second });
    await elsewhere.pause({ question: "Which boat?" });
    const [reads, asks, buys, secret] = [
      await agent(),
      await agent(),
      await agent(),
      await agent({ visibility: "user_private" }),
    ];
    const because = "The van leaves at three";
    const questionId = await asks.pause({
      question: "Which box?",
      expiresAt: new Date(Date.now() + 3_600_000),
      priority: { level: 4, because },
    });
    await buys.pause({ approvals: ["call-mail"] });
    await secret.pause({ question: "Which surgeon?" });
    await inboxItem(reads, ada, { kind: "goal_paused", sourceKey: "goal", title: "Paused" });
    await reads.tool({ action: "post", key: "a", card: card("Ship it?"), priority: 2 });
    // The question's own agent chose its priority, and says why.
    expect((await wholeStack())[0]).toMatchObject({
      title: "Which box?",
      priority: 4,
      priorityReason: { agentSessionId: asks.session.id, because },
      request: { sourceKey: questionId },
    });
    const listed = await reads.tool({ action: "list" });
    const [question, approval, own] = listed.stack;
    expect(listed.stack).toHaveLength(3);
    expect(question).toMatchObject({
      kind: "question",
      title: "Which box?",
      priority: 4,
      priorityBecause: because,
      decideBy: expect.any(String),
      chat: expect.anything(),
    });
    expect(approval).toMatchObject({ kind: "approval", priority: 3 });
    expect(own).toMatchObject({ key: "a", kind: "decision", priority: 2 });
    // What waits in a chat others here can't open is only counted.
    expect(JSON.stringify(listed)).not.toContain("surgeon");
    expect(listed.notShownHere).toBe(1);
    const all = await secret.tool({ action: "list" });
    expect(all.stack).toHaveLength(4);
    // The person's own stack has the other workspace; no agent here hears of it.
    expect(JSON.stringify([listed, all])).not.toContain("boat");
    expect((await wholeStack()).map((each) => each.title)).toContain("Which boat?");

    const moved = { action: "priority", cardId: approval.cardId, priority: 5 };
    await expect(reads.tool(moved)).rejects.toThrow("needs because");
    expect(await reads.tool({ ...moved, because: "Said so" })).toMatchObject({
      cardId: approval.cardId,
      priority: 5,
      position: 1,
      waiting: 4,
    });
    expect((await wholeStack())[0]).toMatchObject({
      id: approval.cardId,
      priorityReason: { agentSessionId: reads.session.id, because: "Said so" },
    });
    const answered = { action: "answer", cardId: question.cardId };
    await expect(
      reads.tool({ ...answered, answer: { answer: "words", theirWords: "The small one" } }),
    ).rejects.toThrow("Only the person can answer");
    expect((await wholeStack()).map((each) => each.title)).toContain("Which box?");

    // Theirs stays, whatever an agent says.
    const path = `/v1/workspaces/${buys.workspaceId}/decision-cards/${approval.cardId}`;
    expect((await http(ada, "PATCH", path, { priority: 1 })).status).toBe(200);
    expect(await reads.tool({ ...moved, because: "Again" })).toMatchObject({
      priority: 1,
      theySetPriority: true,
      position: 4,
    });
  });

  test("answered twice at the same moment, one answer counts and nothing is left", async () => {
    const { ada, http, agent, wholeStack } = await team();
    for (let round = 0; round < 5; round += 1) {
      const asks = await agent();
      const requestId = await asks.pause({ question: "Which box?", approvals: ["call-mail"] });
      expect((await wholeStack()).map((each) => each.request.kind).sort()).toEqual([
        "approval",
        "question",
      ]);
      const send = async (event: Record<string, unknown>) =>
        await http(
          ada,
          "POST",
          `/v1/workspaces/${asks.workspaceId}/sessions/${asks.session.id}/events`,
          event,
        );
      const answers = await Promise.all(
        ["s", "l"].map((id) =>
          send({
            type: "user.humanInputResponse",
            payload: {
              requestId,
              response: { outcome: "answered", answers: [{ questionId: "box", values: [id] }] },
            },
          }),
        ),
      );
      // The late one is told what was answered.
      expect(answers.map((each) => each.status).sort()).toEqual([200, 202]);
      expect(answers[0]!.json.payload.response).toEqual(answers[1]!.json.payload.response);
      const decisions = await Promise.all(
        ["approve", "reject"].map((decision) =>
          send({ type: "user.approvalDecision", payload: { approvalId: "call-mail", decision } }),
        ),
      );
      expect(decisions.filter((each) => each.status < 300)).toHaveLength(1);
      const events = await listSessionEvents(client.db, asks.workspaceId, asks.session.id, 0, 500);
      for (const type of ["user.humanInputResponse", "user.approvalDecision"]) {
        expect(events.filter((each) => each.type === type)).toHaveLength(1);
      }
      expect(await wholeStack()).toEqual([]);
    }
  });

  test("a chat that waits to be started shows how its message starts, to the person alone", async () => {
    const { ada, http, agent, wholeStack } = await team();
    const asks = await agent();
    await asks.pause({ approvals: ["call-start"] });
    // Saved by an earlier release, with the title it had then.
    const call = {
      id: "createSession",
      pathParameters: { workspaceId: asks.workspaceId },
      body: { initialMessage: `Sort the garage notes.\n\n${"Then the rest. ".repeat(270)}` },
    };
    await shared!.admin`
      insert into connector_action_requests
        (account_id, workspace_id, session_id, turn_id, creation_attempt_id,
         creation_execution_generation, approval_id, initiator_kind, initiator_subject_id,
         connection_id, server_id, tool_name, action_name, policy_source, policy_decision,
         action_fingerprint, status, review_arguments, review_context)
      select account_id, workspace_id, session_id, turn_id, id, execution_generation,
        'call-start', 'subject', ${ada}, 'session-mcp:opengeni:hash', 'opengeni',
        'admin_action_call', 'admin_action_call', 'default', 'ask', ${"f".repeat(64)}, 'pending',
        ${JSON.stringify(call)}, ${shared!.admin.json({ kind: "generic", title: "An earlier title?" })}
      from session_turn_attempts where turn_id = ${asks.turnId}`;
    const [waiting] = await wholeStack();
    expect(waiting!.body).toMatch(/^Sort the garage notes\. Then the rest\..* (Then|the|rest\.)…$/);
    // Agents read only that something waits.
    const { stack } = await asks.tool({ action: "list" });
    expect(stack).toHaveLength(1);
    expect(JSON.stringify(stack)).not.toContain("garage");

    const chat = `/v1/workspaces/${asks.workspaceId}/sessions/${asks.session.id}`;
    const decided = await http(ada, "POST", `${chat}/events`, {
      type: "user.approvalDecision",
      payload: { approvalId: "call-start", decision: "approve" },
    });
    expect(decided.status).toBeLessThan(300);
    const [saved] = await shared!.admin`
      select status, review_context ->> 'title' as title from connector_action_requests
      where approval_id = 'call-start' and workspace_id = ${asks.workspaceId}`;
    expect(saved).toEqual({ status: "approved", title: "An earlier title?" });
  });

  test("what the person answered themselves stays to look back on, for them alone", async () => {
    const { ada, bea, http, agent } = await team();
    const answered = async (subjectId = ada, query = "?requests=true") =>
      (await http(subjectId, "GET", `/v1/decision-cards${query}`)).json.answered as
        | Record<string, any>[]
        | undefined;
    expect(await answered()).toEqual([]);
    const [asks, buys, other] = [await agent(), await agent(), await agent()];
    const send = async (
      of: { workspaceId: string; session: { id: string } },
      event: Record<string, unknown>,
    ) => {
      const path = `/v1/workspaces/${of.workspaceId}/sessions/${of.session.id}/events`;
      expect((await http(ada, "POST", path, event)).status).toBeLessThan(300);
    };
    const questionId = await asks.pause({ question: "Which box?" });
    await buys.pause({ approvals: ["call-mail"] });
    // A connected app's action, which is where the chat keeps who decided.
    await shared!.admin`
      insert into connector_action_requests
        (account_id, workspace_id, session_id, turn_id, creation_attempt_id,
         creation_execution_generation, approval_id, initiator_kind, initiator_subject_id,
         connection_id, server_id, tool_name, action_name, policy_source, policy_decision,
         action_fingerprint, status, review_context)
      select account_id, workspace_id, session_id, turn_id, id, execution_generation,
        'call-mail', 'subject', ${ada}, 'session-mcp:gmail:hash', 'gmail', 'send_email',
        'send_email', 'default', 'ask', ${"f".repeat(64)}, 'pending',
        ${shared!.admin.json({
          kind: "gmail",
          email: {
            to: "=?UTF-8?B?w4VzZQ==?= Berg <ase@example.test>, Bo <bo@example.test>",
            subject: "Offer for\nthe garage",
          },
        })}
      from session_turn_attempts where turn_id = ${buys.turnId}`;
    expect(await answered()).toEqual([]);
    // The person reads whom it reaches; an agent only that something waits.
    const about = "Send email to Åse Berg and 1 other: Offer for the garage";
    const listed = await http(ada, "GET", "/v1/decision-cards?requests=true");
    expect(titles(listed.json.cards)).toContain(about);
    const { stack } = await asks.tool({ action: "list" });
    expect(titles(stack)).toContain("Send email");
    expect(JSON.stringify(stack)).not.toContain("garage");
    const response = { outcome: "answered", answers: [{ questionId: "box", values: ["l"] }] };
    await send(asks, {
      type: "user.humanInputResponse",
      payload: { requestId: questionId, response },
    });
    await send(buys, {
      type: "user.approvalDecision",
      payload: { approvalId: "call-mail", decision: "approve" },
    });

    const [mail, box, ...rest] = (await answered())!;
    expect(rest).toEqual([]);
    expect(mail).toMatchObject({
      sessionId: buys.session.id,
      kind: "approval",
      sourceKey: "call-mail",
      title: about,
      answer: { decision: "approve" },
    });
    // What they approved in their own version is what stands there.
    const version = {
      to: ["Kari Moe <kari@example.test>"],
      subject: [{ text: "Offer for the cabin" }],
      body: [{ text: "Only for them to read" }],
    };
    await shared!.admin.begin(async (tx) => {
      // The table takes edits with the approval alone.
      await tx`set local session_replication_role = replica`;
      await tx`update connector_action_requests set approved_edits = ${tx.json(version)}
        where approval_id = 'call-mail' and workspace_id = ${buys.workspaceId}`;
    });
    expect((await answered())![0]).toMatchObject({
      title: "Send email to Kari Moe: Offer for the cabin",
      answer: { decision: "approve", edited: true },
    });
    expect(box).toMatchObject({
      workspaceId: asks.workspaceId,
      sessionId: asks.session.id,
      kind: "question",
      sourceKey: questionId,
      title: "Which box?",
      answer: {
        response,
        questions: [
          {
            id: "box",
            kind: "single_select",
            required: true,
            validation: null,
            options: [
              { id: "s", label: "Small box" },
              { id: "l", label: "Large box" },
            ],
          },
        ],
      },
    });
    // An older app isn't told, and a teammate only of what they answered.
    expect(await answered(ada, "")).toBeUndefined();
    expect(await answered(bea)).toEqual([]);

    // What somebody else answered, what ran out, and what is long ago.
    const theirs = await other.pause({ question: "Which day?" });
    await send(other, {
      type: "user.humanInputResponse",
      payload: { requestId: theirs, response },
    });
    expect(await answered()).toHaveLength(3);
    const now = async (set: Record<string, unknown>) => {
      await shared!.admin`update session_human_input_requests set ${shared!.admin(set)}
        where id = ${theirs}`;
      return (await answered())!.length;
    };
    expect(await now({ responded_by: `agent_attempt:${crypto.randomUUID()}` })).toBe(2);
    expect(
      await now({ responded_by: ada, responded_at: new Date(Date.now() - 49 * 3_600_000) }),
    ).toBe(2);
    expect(await now({ responded_at: new Date() })).toBe(3);
    await shared!.admin`update sessions set archived_at = now() where id = ${other.session.id}`;
    expect(await answered()).toHaveLength(2);
  });

  test("the person moves one and puts one away; an agent never undoes that", async () => {
    const { ada, bea, http, agent, wholeStack } = await team();
    const [first, second] = [await agent(), await agent()];
    await first.pause({ question: "First?" });
    const secondId = await second.pause({ question: "Second?" });
    const [, under] = await wholeStack();
    expect(under).toMatchObject({ title: "Second?", priorityReason: null });
    const path = `/v1/workspaces/${second.workspaceId}/decision-cards/${under!.id}`;
    const agentSets = async (priority: 1 | 5, subjectId: string | null = null) =>
      await withWorkspaceSubjectRls(client.db, second.workspaceId, ada, (tx) =>
        setStackRequestPriorityInTransaction(
          tx,
          {
            accountId: second.session.accountId,
            workspaceId: second.workspaceId,
            sessionId: second.session.id,
            kind: "question",
            sourceKey: secondId,
          },
          {
            subjectId,
            priority,
            byPerson: false,
            reason: { agentSessionId: second.session.id, because: "The site is down" },
          },
        ),
      );
    await agentSets(5);
    expect((await wholeStack())[0]).toMatchObject({
      title: "Second?",
      priority: 5,
      priorityReason: { because: "The site is down", agentSessionId: second.session.id },
    });
    expect((await http(ada, "PATCH", path, { priority: 1 })).json).toMatchObject({
      priority: 1,
      priorityReason: null,
      request: { sourceKey: secondId },
    });
    await agentSets(5);
    await agentSets(5, ada);
    expect(titles(await wholeStack())).toEqual(["First?", "Second?"]);

    const awayUntil = new Date(Date.now() + 3_600_000).toISOString();
    expect((await http(ada, "PATCH", path, { awayUntil })).json).toMatchObject({
      state: "away",
      awayUntil,
    });
    expect((await wholeStack())[1]).toMatchObject({ state: "away", awayUntil });
    expect((await http(ada, "PATCH", path, { awayUntil: null })).json).toMatchObject({
      state: "waiting",
      awayUntil: null,
    });
    expect((await second.messages()).length).toBe(0);
    expect((await http(bea, "PATCH", path, { priority: 5 })).status).toBe(404);
    expect(await wholeStack(bea)).toEqual([]);
  });

  test("a chat its host closed or that is archived asks nothing, nor one with cards off", async () => {
    const { ada, http, agent, wholeStack } = await team();
    const asks = await agent();
    await asks.pause({ question: "Which box?" });
    const [asked] = await wholeStack();
    const path = `/v1/workspaces/${asks.workspaceId}/decision-cards/${asked!.id}`;
    await withHost(
      (input) => input.target.sessionId !== asks.session.id,
      async () => {
        expect(await wholeStack()).toEqual([]);
        expect((await http(ada, "PATCH", path, { priority: 5 })).status).toBe(404);
      },
    );
    expect(await wholeStack()).toMatchObject([{ priority: 3 }]);
    const archive = async (at: string | null) => {
      await shared!.admin`update sessions set archived_at = ${at} where id = ${asks.session.id}`;
    };
    await archive(new Date().toISOString());
    expect(await wholeStack()).toEqual([]);
    await archive(null);
    expect(await wholeStack()).toMatchObject([{ priority: 3 }]);
    await shared!.admin`update workspaces set settings = '{"decisionCardsEnabled": false}'::jsonb
      where id = ${asks.workspaceId}`;
    expect(await wholeStack()).toEqual([]);
  });

  test("a phone alerts at 4 and 5, and at 3 while the person is in that chat", async () => {
    const { ada, bea, http, agent } = await team();
    const { admin } = shared!;
    const [asks, buys] = [await agent(), await agent()];
    const requestId = await asks.pause({ question: "Which box?" });
    await buys.pause({ approvals: ["call-a", "call-b"] });
    const alerts = async (of: typeof asks, type: string, subjectId = ada) => {
      const events = await listSessionEvents(client.db, of.workspaceId, of.session.id, 0, 500);
      return await requestAlertStands(client.db, {
        workspaceId: of.workspaceId,
        subjectId,
        sessionId: of.session.id,
        sequence: events.find((event) => event.type === type)!.sequence,
      });
    };
    const question = async (subjectId = ada) =>
      await alerts(asks, "session.humanInput.requested", subjectId);
    const approval = async () => await alerts(buys, "session.requiresAction");
    const rate = async (of: typeof asks, kind: string, sourceKey: string, priority: number) =>
      await admin`insert into decision_request_priorities
          (account_id, workspace_id, session_id, request_kind, source_key, subject_id, priority)
        values (${of.session.accountId}, ${of.workspaceId}, ${of.session.id}, ${kind},
          ${sourceKey}, '', ${priority})
        on conflict (workspace_id, session_id, request_kind, source_key, subject_id)
          do update set priority = excluded.priority`;
    const wroteLast = async (of: typeof asks, minutesAgo: number) =>
      await admin.begin(async (sql) => {
        await sql`set local session_replication_role = replica`;
        await sql`update session_turns
          set created_at = now() - make_interval(mins => ${minutesAgo}::integer)
          where session_id = ${of.session.id}`;
      });

    // They wrote the message this turn answers just now.
    expect([await question(), await question(bea), await approval()]).toEqual([true, false, true]);
    await rate(asks, "question", requestId, 2);
    expect(await question()).toBe(false);
    await wroteLast(asks, 31);
    await wroteLast(buys, 31);
    for (const [priority, alerted] of [
      [3, false],
      [4, true],
      [5, true],
    ] as const) {
      await rate(asks, "question", requestId, priority);
      expect(await question()).toBe(alerted);
    }
    // The most pressing of what the event asks decides.
    expect(await approval()).toBe(false);
    await rate(buys, "approval", "call-b", 4);
    expect(await approval()).toBe(true);
    await rate(buys, "approval", "call-b", 1);

    // A question in a chat that theirs started counts as theirs.
    const main = await agent();
    await admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`update sessions set parent_session_id = ${main.session.id},
        root_session_id = ${main.session.id} where id = ${buys.session.id}`;
    });
    expect(await approval()).toBe(true);
    await wroteLast(main, 31);
    expect(await approval()).toBe(false);

    // Answering and approving count as writing there, in a turn from long ago too.
    const says = async (of: typeof asks, event: Record<string, unknown>) =>
      expect(
        (
          await http(
            ada,
            "POST",
            `/v1/workspaces/${of.workspaceId}/sessions/${of.session.id}/events`,
            event,
          )
        ).status,
      ).toBe(202);
    const longAgo = async (table: "answers" | "decisions") =>
      await admin.begin(async (sql) => {
        await sql`set local session_replication_role = replica`;
        await (table === "answers"
          ? sql`update session_human_input_requests set responded_at = now() - interval '31 minutes'
              where id = ${requestId}`
          : sql`update session_events set occurred_at = now() - interval '31 minutes'
              where session_id = ${buys.session.id} and type = 'user.approvalDecision'`);
      });
    const gmail = {
      key: "connection-card:gmail",
      title: "Connect Gmail",
      body: "",
      urgency: "normal",
    };
    await appendSessionEvents(client.db, asks.workspaceId, asks.session.id, [
      { type: "session.notification.posted", payload: gmail },
      { type: "session.notification.posted", payload: { ...gmail, key: "done", title: "Done" } },
    ]);
    const access = async (key: string) => {
      const events = await listSessionEvents(client.db, asks.workspaceId, asks.session.id, 0, 500);
      return await requestAlertStands(client.db, {
        workspaceId: asks.workspaceId,
        subjectId: ada,
        sessionId: asks.session.id,
        sequence: events.find((event) => (event.payload as { key?: string }).key === key)!.sequence,
      });
    };
    // An account to connect follows the rule; a plain notification alerts as always.
    expect([await access(gmail.key), await access("done")]).toEqual([false, true]);
    await says(asks, {
      type: "user.humanInputResponse",
      payload: {
        requestId,
        response: { outcome: "answered", answers: [{ questionId: "box", values: ["s"] }] },
      },
    });
    expect(await access(gmail.key)).toBe(true);
    // Only their own answer says where they are.
    const answeredBy = async (subjectId: string) =>
      await admin`update session_human_input_requests set responded_by = ${subjectId}
        where id = ${requestId}`;
    await answeredBy(bea);
    expect(await access(gmail.key)).toBe(false);
    await answeredBy(ada);
    expect(await access(gmail.key)).toBe(true);
    await longAgo("answers");
    expect(await access(gmail.key)).toBe(false);
    await says(buys, {
      type: "user.approvalDecision",
      payload: { approvalId: "call-a", decision: "approve" },
    });
    expect(await approval()).toBe(true);
    await longAgo("decisions");
    expect(await approval()).toBe(false);
    // A call Opengeni refused by itself is nobody's decision.
    await appendSessionEvents(client.db, buys.workspaceId, buys.session.id, [
      {
        type: "user.approvalDecision",
        payload: { approvalId: "call-c", decision: "reject", refusal: { code: "gone" } },
      },
    ]);
    expect(await approval()).toBe(false);

    // Without decision cards nothing changes: every one alerts.
    await admin`update workspaces set settings = '{}'::jsonb where id = ${asks.workspaceId}`;
    expect([await question(), await approval()]).toEqual([true, true]);
  });

  test("an account to connect says why the agent asked, or else only that the chat needs it", async () => {
    const { ada, agent, wholeStack } = await team();
    const asks = await agent();
    const post = async (needed: Record<string, unknown>) =>
      await appendSessionEvents(
        client.db,
        asks.workspaceId,
        asks.session.id,
        withConnectionCardNotice([
          {
            type: "tool.auth_needed",
            payload: { serverId: "gmail", providerDomain: "gmailmcp.googleapis.com", ...needed },
          },
        ]),
      );
    const wanted = (rationale: string) => ({
      reason: "missing_connection",
      capability: {
        id: "mcp:gmail",
        name: "Gmail",
        kind: "mcp",
        source: "library",
        action: "connect",
        rationale,
      },
    });
    await post(wanted("Your order receipts are in Gmail."));
    await post({ providerDomain: "linear.app", toolName: "list_issues", reason: "expired" });
    await post({ providerDomain: "notion.com", toolName: "tool", reason: "expired" });
    const said = async () =>
      Object.fromEntries((await wholeStack()).map((each) => [each.title, each.body]));
    expect(await said()).toEqual({
      "Connect Gmail": "Your order receipts are in Gmail.",
      "Reconnect Linear": "The agent needs it for “List issues”, which it tried in this chat.",
      "Reconnect Notion": "Something the agent tried in this chat needs it.",
    });
    // Their own Chrome and computer go by the names they use.
    const own = (more: { purpose?: "chrome"; requestedSandboxId?: string } = {}) => ({
      providerDomain: "opengeni.local",
      reason: "missing_connection",
      ...more,
      capability: {
        ...wanted("The build runs there.").capability,
        id: "api:connected-machine",
        name: "Connected Machine",
        kind: "api",
      },
    });
    await post(own());
    expect((await said())["Connect your computer"]).toBe("The build runs there.");
    // One that is connected waits only for its owner's permission.
    await post(own({ requestedSandboxId: crypto.randomUUID() }));
    expect(Object.keys(await said())).toContain("Let agents use your computer");
    await post(own({ purpose: "chrome" }));
    expect(await said()).toMatchObject({ "Connect your Chrome": "The build runs there." });
    expect(Object.keys(await said()).filter((title) => title.includes("computer"))).toEqual([]);
    // Asked again, the card says the newest reason.
    await post(wanted("The delivery date is in Gmail."));
    expect((await said())["Connect Gmail"]).toBe("The delivery date is in Gmail.");
    // The list outside the stack is as it was.
    const items = await listInboxItems(client.db, {
      accountId: asks.session.accountId,
      subjectId: ada,
    });
    expect(items.map((item) => item.body)).toEqual([
      "The agent is waiting for you in this chat.",
      "The agent is waiting for you in this chat.",
      "The agent is waiting for you in this chat.",
      "The agent is waiting for you in this chat.",
    ]);
  });

  test("a question or approval waits until each thing it asks is answered", async () => {
    const { ada, bea, http, agent } = await team();
    const [asks, buys] = [await agent(), await agent()];
    const requestId = await asks.pause({ question: "Which box?" });
    await buys.pause({ approvals: ["call-a", "call-b"] });
    const waits = async (of: typeof asks, type: string) => {
      const events = await listSessionEvents(client.db, of.workspaceId, of.session.id, 0, 500);
      return await requestStillWaits(client.db, {
        workspaceId: of.workspaceId,
        subjectId: ada,
        sessionId: of.session.id,
        sequence: events.find((event) => event.type === type)!.sequence,
      });
    };
    const question = async () => await waits(asks, "session.humanInput.requested");
    const approval = async () => await waits(buys, "session.requiresAction");
    expect([await question(), await approval()]).toEqual([true, true]);
    const answered = await http(
      ada,
      "POST",
      `/v1/workspaces/${asks.workspaceId}/sessions/${asks.session.id}/events`,
      {
        type: "user.humanInputResponse",
        payload: {
          requestId,
          response: { outcome: "answered", answers: [{ questionId: "box", values: ["s"] }] },
        },
      },
    );
    expect(answered.status).toBe(202);
    expect([await question(), await approval()]).toEqual([false, true]);
    const decide = async (approvalId: string) =>
      await appendSessionEvents(client.db, buys.workspaceId, buys.session.id, [
        { type: "user.approvalDecision", payload: { approvalId, decision: "approve" } },
      ]);
    await decide("call-a");
    expect(await approval()).toBe(true);
    await decide("call-b");
    expect(await approval()).toBe(false);
    // Someone who can't see a private chat learns nothing from it.
    const buysEvents = await listSessionEvents(
      client.db,
      buys.workspaceId,
      buys.session.id,
      0,
      500,
    );
    const paused = {
      workspaceId: buys.workspaceId,
      sessionId: buys.session.id,
      sequence: buysEvents.find((event) => event.type === "session.requiresAction")!.sequence,
    };
    await shared!.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`update sessions set visibility = 'user_private' where id = ${buys.session.id}`;
    });
    expect(await requestStillWaits(client.db, { ...paused, subjectId: bea })).toBe(true);
    expect(await requestStillWaits(client.db, { ...paused, subjectId: ada })).toBe(false);
  });

  test("words with a decline are the person's own only when they are signed in", async () => {
    const { ada, accountId, agent } = await team();
    const buys = await agent();
    await buys.pause({ approvals: ["call-a", "call-b"] });
    const path = `/v1/workspaces/${buys.workspaceId}/sessions/${buys.session.id}/events`;
    const decline = async (approvalId: string, asAda: "signed in" | "with a key") => {
      const body = JSON.stringify({
        type: "user.approvalDecision",
        payload: { approvalId, decision: "reject", message: "Say Thursday.", messageBy: "person" },
      });
      const request = new Request(`http://opengeni.test${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // The body limit otherwise rebuilds the request, without what is stamped on it.
          "content-length": String(Buffer.byteLength(body)),
          ...(asAda === "signed in" ? { cookie: ada } : {}),
        },
        body,
      });
      if (asAda === "with a key") {
        // How a personal key and a connected agent for all workspaces arrive.
        stampDelegatedHumanAuthorization(request, {
          organizationId: accountId,
          subjectId: ada,
          permissions: [...PERSON],
          workspaceScope: { kind: "all" },
        });
      }
      expect((await app.fetch(request)).status).toBe(202);
      const events = await listSessionEvents(client.db, buys.workspaceId, buys.session.id, 0, 500);
      return events
        .filter((event) => event.type === "user.approvalDecision")
        .map((event) => event.payload as Record<string, unknown>)
        .find((payload) => payload.approvalId === approvalId);
    };
    const standalone = { app, deps };
    // Where such a key may confirm changes for its owner too.
    deps = {
      ...deps,
      settings: { ...deps.settings, delegatedSignInAppActionChangesEnabled: true },
    };
    app = createApp(deps);
    try {
      const said = { decision: "reject", message: "Say Thursday." };
      const key = await decline("call-a", "with a key");
      expect(key).toMatchObject(said);
      expect(key).not.toHaveProperty("messageBy");
      expect(await decline("call-b", "signed in")).toMatchObject({ ...said, messageBy: "person" });
    } finally {
      ({ app, deps } = standalone);
    }
  });

  test("one in a chat the person can no longer see isn't listed", async () => {
    const { ada, bea, agent, wholeStack } = await team();
    const asks = await agent();
    const sourceKey = crypto.randomUUID();
    for (const subjectId of [ada, bea]) {
      await inboxItem(asks, subjectId, { kind: "question", sourceKey, title: "Which box?" });
    }
    expect(titles(await wholeStack(bea))).toEqual(["Which box?"]);
    await shared!.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`update sessions set visibility = 'user_private' where id = ${asks.session.id}`;
    });
    expect(await wholeStack(bea)).toEqual([]);
    expect(titles(await wholeStack(ada))).toEqual(["Which box?"]);
  });
});

describe("which chats have the tool", () => {
  test("a person's own chat, not one another agent started, and only with cards on", async () => {
    const { accountId, ada, main, agent } = await team();
    const lead = await agent();
    const worker = await createSession(client.db, {
      accountId,
      workspaceId: main,
      subjectId: ada,
      parentSessionId: lead.session.id,
      initialMessage: "Work",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: ada, label: "Ada" },
      createdByContext: { label: "Ada" },
    });
    const has = async (sessionId: string) =>
      sessionListsDecisionCards(
        await sessionToolFacts(client.db, { accountId, workspaceId: main, sessionId }),
      );
    expect(await has(lead.session.id)).toBe(true);
    expect(await has(worker.id)).toBe(false);
    // It stays that way: which chat started a chat never changes.
    await expect(
      shared!.admin`update sessions set parent_session_id = null where id = ${worker.id}`.execute(),
    ).rejects.toThrow("immutable");
    await shared!.admin`
      update workspaces set settings = settings - 'decisionCardsEnabled' where id = ${main}`;
    expect(await has(lead.session.id)).toBe(false);
  });
});

describe("the workspace setting", () => {
  test("off, the person has no stack", async () => {
    const { ada, main, second, http } = await team();
    await shared!.admin`
      update workspaces set settings = settings - 'decisionCardsEnabled'
      where id in (${main}, ${second})`;
    expect((await http(ada, "GET", "/v1/decision-cards")).json).toEqual({
      enabled: false,
      cards: [],
    });
  });
});

describe("the person's cards in their other workspaces", () => {
  /** A private chat with full access, and cards in two workspaces. */
  const twoWorkspaces = async () => {
    const made = await team();
    const { agent, second } = made;
    const [planner, near, far] = [
      await agent({ visibility: "user_private" }),
      await agent(),
      await agent({ workspaceId: second, visibility: "user_private" }),
    ];
    await planner.fullAccess(true);
    const post = async (from: typeof far, key: string, title: string, priority: number) =>
      (await from.tool({ action: "post", key, card: card(title), priority })).cardId as string;
    const van = await post(near, "van", "Rent the van?", 3);
    const boat = await post(far, "boat", "Paint the boat?", 2);
    const mast = await post(far, "mast", "Fix the mast?", 4);
    return { ...made, planner, near, far, van, boat, mast };
  };

  test("one list from the top, as the person sees it", async () => {
    const { planner, second, far, van, boat, mast, wholeStack } = await twoWorkspaces();
    await far.tool({ action: "priority", key: "mast", priority: 5 });
    const listed = await planner.tool({ action: "list", workspaceId: "all" });
    expect(listed.stack).toEqual([
      expect.objectContaining({ cardId: mast, workspaceId: second, workspace: "Second" }),
      expect.objectContaining({ cardId: van }),
      expect.objectContaining({ cardId: boat, workspaceId: second, priority: 2 }),
    ]);
    expect(listed.stack.map((each: { cardId: string }) => each.cardId)).toEqual(
      (await wholeStack()).map((each) => each.id),
    );
    expect(listed.stack[1]).not.toHaveProperty("workspaceId");
    // One other workspace alone, and this one alone as before.
    const there = await planner.tool({ action: "list", workspaceId: second });
    expect(there.stack.map((each: { cardId: string }) => each.cardId)).toEqual([mast, boat]);
    const here = await planner.tool({ action: "list" });
    expect(here.stack.map((each: { cardId: string }) => each.cardId)).toEqual([van]);
    expect(await planner.tool({ action: "list", workspaceId: planner.workspaceId })).toEqual(here);
  });

  test("moves a card or a question there, with a reason, never over their own choice", async () => {
    const { agent, planner, second, boat, wholeStack, http, ada } = await twoWorkspaces();
    const asks = await agent({ workspaceId: second });
    await asks.pause({ question: "Which sail?" });
    const listed = await planner.tool({ action: "list", workspaceId: second });
    const sail = listed.stack.find((each: { title: string }) => each.title === "Which sail?");
    const move = { action: "priority", workspaceId: second, priority: 5 };
    await expect(planner.tool({ ...move, cardId: boat })).rejects.toThrow("needs because");
    for (const cardId of [boat, sail.cardId]) {
      expect(await planner.tool({ ...move, cardId, because: "Rain on Friday" })).toMatchObject({
        cardId,
        priority: 5,
        waiting: 3,
      });
      expect((await wholeStack()).find((each) => each.id === cardId)).toMatchObject({
        priority: 5,
        priorityReason: { agentSessionId: planner.session.id, because: "Rain on Friday" },
      });
    }
    const path = `/v1/workspaces/${second}/decision-cards/${boat}`;
    expect((await http(ada, "PATCH", path, { priority: 1 })).status).toBe(200);
    expect(await planner.tool({ ...move, cardId: boat, because: "Again" })).toMatchObject({
      priority: 1,
      theySetPriority: true,
    });
  });

  test("passes on their answer there, which they can take back; never to a question", async () => {
    const { agent, ada, planner, second, far, boat, http, stack } = await twoWorkspaces();
    const asks = await agent({ workspaceId: second });
    await asks.pause({ question: "Which sail?" });
    const given = {
      action: "answer",
      workspaceId: second,
      answer: { answer: "yes", theirWords: "Yes, blue" },
    };
    expect(await planner.tool({ ...given, cardId: boat })).toMatchObject({ recorded: true });
    const [message, ...more] = await far.messages();
    expect(more).toEqual([]);
    expect(message!.payload).toMatchObject({ text: "Ship it\n\nYes, blue" });
    // Their words, passed on: that chat's agent gets no more to do as them.
    expect(
      await shared!.admin`select 1 from session_turn_app_action_grants
        where workspace_id = ${second}`,
    ).toHaveLength(0);
    const answered = (await stack()).find((each) => each.id === boat);
    expect(answered).toMatchObject({
      state: "with_agent",
      answers: [{ by: { subjectId: ada }, agentSessionId: planner.session.id }],
    });
    await expect(planner.tool({ ...given, cardId: boat })).rejects.toThrow("not waiting");
    const path = `/v1/workspaces/${second}/decision-cards/${boat}/answers/${answered!.answers[0].id}/take-back`;
    expect((await http(ada, "POST", path)).json).toMatchObject({ state: "waiting" });
    expect(await far.messages()).toHaveLength(2);

    const listed = await planner.tool({ action: "list", workspaceId: second });
    const sail = listed.stack.find((each: { title: string }) => each.title === "Which sail?");
    await expect(planner.tool({ ...given, cardId: sail.cardId })).rejects.toThrow(
      "Only the person can answer",
    );
  });

  test("needs full access from the person the turn works for, in a private chat", async () => {
    const { planner, near, second, boat, bea, far } = await twoWorkspaces();
    const calls = [
      { action: "list", workspaceId: "all" },
      { action: "list", workspaceId: second },
      { action: "priority", workspaceId: second, cardId: boat, priority: 5, because: "Now" },
      {
        action: "answer",
        workspaceId: second,
        cardId: boat,
        answer: { answer: "yes", theirWords: "Yes" },
      },
    ];
    const refused = async (from: typeof planner, why: string) => {
      for (const call of calls) await expect(from.tool(call)).rejects.toThrow(why);
    };
    await near.fullAccess(true);
    await refused(near, "Others can read this chat");
    await near.worksFor(bea);
    await refused(near, "still has full access, but this turn can't use it, so decision_card");
    await planner.fullAccess(false);
    await refused(planner, "no longer has full access, so decision_card reaches only cards");
    expect(await far.messages()).toEqual([]);
  });

  test("with full access in the workspace only, each reach there needs their yes to it", async () => {
    const { planner, second, boat, mast, far } = await twoWorkspaces();
    // Choosing the workspace ends her access everywhere.
    await planner.fullAccess(true, "workspace");
    const list = { action: "list", workspaceId: second };
    const answer = {
      action: "answer",
      workspaceId: second,
      cardId: boat,
      answer: { answer: "yes", theirWords: "Yes, blue" },
    };
    for (const call of [list, { ...list, workspaceId: "all" }, answer])
      await expect(planner.tool(call)).rejects.toThrow("covers changes in this workspace");
    await planner.allow(list);
    expect((await planner.tool(list)).stack.map((each: { cardId: string }) => each.cardId)).toEqual(
      [mast, boat],
    );
    // A yes to reading them is no yes to answering, nor to every workspace's.
    for (const call of [{ ...list, workspaceId: "all" }, answer])
      await expect(planner.tool(call)).rejects.toThrow("covers changes in this workspace");
    expect(await far.messages()).toEqual([]);
    await planner.allow(answer);
    expect(await planner.tool(answer)).toMatchObject({ recorded: true });
    // Here it never asks.
    expect((await planner.tool({ action: "list" })).stack).toHaveLength(1);
  });

  test("an answer passed on gives the other chat none of the person's own access", async () => {
    const { ada, accountId, planner, second, far, boat, wholeStack } = await twoWorkspaces();
    await far.fullAccess(true);
    await far.pause({ approvals: ["call-mail"] });
    const approvals = async () =>
      (await wholeStack()).filter((each) => each.request?.kind === "approval");
    expect(await approvals()).toHaveLength(1);
    const authorityOf = (turnId: string) =>
      resolveSessionAppActionAuthority(client.db, {
        accountId,
        workspaceId: second,
        sessionId: far.session.id,
        turnId,
      });
    // Her own message there could use it.
    expect(await authorityOf(far.turnId)).toEqual({
      kind: "full_access",
      subjectId: ada,
      sentByPerson: true,
    });
    await planner.tool({
      action: "answer",
      workspaceId: second,
      cardId: boat,
      answer: { answer: "yes", theirWords: "Yes, and send the mail" },
    });
    const [turn] = await shared!.admin<{ id: string }[]>`
      select id from session_turns
      where session_id = ${far.session.id} and id <> ${far.turnId}`;
    expect(await authorityOf(turn!.id)).toEqual({
      kind: "unavailable",
      reason: "not_signed_in_person",
    });
    // The approval waits for her, whatever the words say.
    expect(await approvals()).toHaveLength(1);
  });

  test("two chats passing on answers to each other's cards at once both count", async () => {
    const { agent, ada, main, second, stack } = await team();
    for (let round = 0; round < 12; round += 1) {
      const [here, there] = [
        await agent({ visibility: "user_private" }),
        await agent({ workspaceId: second, visibility: "user_private" }),
      ];
      const ids: string[] = [];
      for (const chat of [here, there]) {
        await chat.fullAccess(true);
        ids.push(
          (await chat.tool({ action: "post", key: "k", card: card("Go?") })).cardId as string,
        );
      }
      const pass = (from: typeof here, workspaceId: string, cardId: string) =>
        from.tool({
          action: "answer",
          workspaceId,
          cardId,
          answer: { answer: "yes", theirWords: "Yes" },
        });
      const done = await Promise.allSettled([
        pass(here, second, ids[1]!),
        pass(there, main, ids[0]!),
      ]);
      expect(done.map((each) => (each.status === "rejected" ? String(each.reason) : "ok"))).toEqual(
        ["ok", "ok"],
      );
      const states = (await stack(ada)).filter((each) => ids.includes(each.id));
      expect(states.map((each) => each.state)).toEqual(["with_agent", "with_agent"]);
      expect([(await here.messages()).length, (await there.messages()).length]).toEqual([1, 1]);
    }
  });

  test("their Personal workspace is one of them", async () => {
    const { agent, planner, mast, van, boat, ada, bea, wholeStack } = await twoWorkspaces();
    const admin = shared!.admin;
    const personalOf = async (subjectId: string) => {
      const [row] = await admin<{ id: string }[]>`
        update workspaces set settings = '{"decisionCardsEnabled": true}'
        where id = (select personal_workspace_id from organization_memberships
          where subject_id = ${subjectId}) returning id`;
      return row!.id;
    };
    const [own, beas] = [await personalOf(ada), await personalOf(bea)];
    const home = await agent({ workspaceId: own, visibility: "user_private" });
    const { cardId: rent } = await home.tool({
      action: "post",
      key: "rent",
      card: card("Pay the rent?"),
      priority: 5,
    });
    const ids = async (workspaceId: string) =>
      (await planner.tool({ action: "list", workspaceId })).stack.map(
        (each: { cardId: string }) => each.cardId,
      );
    expect(await ids("all")).toEqual([rent, mast, van, boat]);
    expect(await ids("all")).toEqual((await wholeStack()).map((each) => each.id));
    expect(await ids(own)).toEqual([rent]);
    // Another person's stays theirs, and reads like one that doesn't exist.
    await expect(ids(beas)).rejects.toThrow("There is no workspace with that id");
    const there = { workspaceId: own, cardId: rent };
    expect(
      await planner.tool({ action: "priority", ...there, priority: 1, because: "Paid monthly" }),
    ).toMatchObject({ cardId: rent, priority: 1 });
    expect(
      await planner.tool({
        action: "answer",
        ...there,
        answer: { answer: "yes", theirWords: "Yes, pay it" },
      }),
    ).toMatchObject({ recorded: true });
    expect((await home.messages())[0]!.payload).toMatchObject({ text: "Ship it\n\nYes, pay it" });
  });

  test("where they can only read, cards are listed but not answered", async () => {
    const { planner, second, far, mast, boat, ada } = await twoWorkspaces();
    await shared!.admin`
      update workspace_memberships set permissions = '["workspace:read", "sessions:read"]'
      where workspace_id = ${second} and subject_id = ${ada}`;
    const listed = await planner.tool({ action: "list", workspaceId: second });
    expect(listed.stack.map((each: { cardId: string }) => each.cardId)).toEqual([mast, boat]);
    await expect(
      planner.tool({
        action: "answer",
        workspaceId: second,
        cardId: boat,
        answer: { answer: "yes", theirWords: "Yes" },
      }),
    ).rejects.toThrow("can read that workspace but not write in its chats");
    expect(await far.messages()).toEqual([]);
  });

  test("a call whose turn was taken over changes nothing there", async () => {
    const { planner, second, far, boat, stack } = await twoWorkspaces();
    planner.replace();
    for (const call of [
      { action: "priority", priority: 5, because: "Now" },
      { action: "answer", answer: { answer: "yes", theirWords: "Yes" } },
    ]) {
      await expect(planner.tool({ ...call, workspaceId: second, cardId: boat })).rejects.toThrow(
        "replaced before the card was saved",
      );
    }
    expect(await far.messages()).toEqual([]);
    expect((await stack()).find((each) => each.id === boat)).toMatchObject({
      state: "waiting",
      priority: 2,
      answers: [],
    });
  });

  test("a workspace they left, that has cards off or doesn't exist reads the same", async () => {
    const { planner, second, ada, accountId } = await twoWorkspaces();
    const NONE = "There is no workspace with that id";
    const list = (workspaceId: string) => planner.tool({ action: "list", workspaceId });
    await expect(list(crypto.randomUUID())).rejects.toThrow(NONE);
    const admin = shared!.admin;
    await admin`update workspaces set settings = '{"decisionCardsEnabled": false}' where id = ${second}`;
    await expect(list(second)).rejects.toThrow(NONE);
    expect((await list("all")).stack).toHaveLength(1);
    await admin`update workspaces set settings = '{"decisionCardsEnabled": true}' where id = ${second}`;
    expect((await list("all")).stack).toHaveLength(3);
    await admin`delete from workspace_memberships
      where account_id = ${accountId} and workspace_id = ${second} and subject_id = ${ada}`;
    await expect(list(second)).rejects.toThrow(NONE);
    expect((await list("all")).stack).toHaveLength(1);
  });

  test("a card there is named by its id, and post and withdraw stay in this chat", async () => {
    const { planner, second, boat } = await twoWorkspaces();
    const move = { action: "priority", priority: 5, because: "Now" };
    for (const [call, why] of [
      [{ ...move, workspaceId: second, key: "boat" }, "workspaceId and cardId of one card"],
      [{ ...move, workspaceId: "all", cardId: boat }, "workspaceId and cardId of one card"],
      [{ action: "post", workspaceId: second, key: "k", card: card("Go?") }, "omit workspaceId"],
      [{ action: "withdraw", workspaceId: second, key: "boat" }, "omit workspaceId"],
    ] as const) {
      await expect(planner.tool(call)).rejects.toThrow(why);
    }
  });

  test("content that must stay in EU-only workspaces is left out by name", async () => {
    const { agent, accountId, planner, second, far, van, boat } = await twoWorkspaces();
    const admin = shared!.admin;
    const [third] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name, settings)
      values (${accountId}, 'Third', '{"decisionCardsEnabled": true}') returning id`;
    await admin`insert into workspace_inference_controls (workspace_id, account_id)
      values (${third!.id}, ${accountId})`;
    await admin`insert into workspace_memberships
        (account_id, workspace_id, subject_id, subject_label, permissions)
      select account_id, ${third!.id}, subject_id, subject_label, permissions
      from workspace_memberships where workspace_id = ${second}`;
    const sells = await agent({ workspaceId: third!.id });
    const { cardId: sale } = await sells.tool({ action: "post", key: "s", card: card("Sell?") });
    // The setting covers a whole organization today; the check asks per workspace.
    await admin.unsafe(`
      alter table organization_inference_residency rename to residency_kept;
      create view organization_inference_residency as
        select id as account_id, current_setting('opengeni.workspace_id', true) = '${second}' as eu_only
        from managed_accounts;
      grant select on organization_inference_residency to opengeni_app`);
    try {
      const listed = await planner.tool({ action: "list", workspaceId: "all" });
      expect(listed.stack.map((each: { cardId: string }) => each.cardId)).toEqual([van, sale]);
      expect(listed.leftOut).toEqual({
        workspaces: ["Second"],
        because: expect.stringContaining("Not supported in EU-only workspaces"),
      });
      for (const call of [
        { action: "list" },
        { action: "priority", cardId: boat, priority: 5, because: "Now" },
        { action: "answer", cardId: boat, answer: { answer: "yes", theirWords: "Yes" } },
      ]) {
        await expect(planner.tool({ ...call, workspaceId: second })).rejects.toThrow(
          "Not supported in EU-only workspaces",
        );
      }
      expect(await far.messages()).toEqual([]);
    } finally {
      await admin.unsafe(`
        drop view organization_inference_residency;
        alter table residency_kept rename to organization_inference_residency`);
    }
    const listed = await planner.tool({ action: "list", workspaceId: "all" });
    expect(listed).not.toHaveProperty("leftOut");
    expect(listed.stack).toHaveLength(4);
  });
});

describe("Skill changes in the stack", () => {
  type Team = Awaited<ReturnType<typeof team>>;
  type Chat = Awaited<ReturnType<Team["agent"]>>;
  const files = (body: string) => [
    { path: "SKILL.md", content: `---\nname: packing\ndescription: Packing\n---\n${body}` },
  ];
  /** Ada's workspace asks before an agent's Skill change counts, and she may approve one. */
  const reviewed = async () => {
    const all = await team();
    await saveAgentLearningSettings(
      client.db,
      {
        accountId: all.accountId,
        workspaceId: all.main,
        actor: {
          kind: "human",
          principalKind: "human_session",
          subjectId: all.ada,
          writeScopes: ["workspace"],
          settingsScopes: ["workspace"],
          review: true,
        },
      },
      {
        scope: "workspace",
        operationId: crypto.randomUUID(),
        expectedVersion: 0,
        settings: { knowledge: "automatic", instructions: "review_first", skills: "review_first" },
      },
    );
    const may = async (subjectId: string, permissions: Permission[]) =>
      await shared!.admin`update workspace_memberships
        set permissions = ${shared!.admin.json(permissions)}
        where workspace_id = ${all.main} and subject_id = ${subjectId}`;
    await may(all.ada, [...PERSON, "documents:manage"]);
    const scope = { accountId: all.accountId, workspaceId: all.main };
    const read = async (path: string, subjectId = all.ada) => {
      const listed = await all.http(subjectId, "GET", `/v1/decision-cards${path}`);
      expect(listed.status).toBe(200);
      return listed.json.cards as Record<string, any>[];
    };
    /** As the agent's own tools send it. */
    const byAgent = async (chat: Chat, request: Record<string, unknown>) =>
      await applySkillLifecycle(
        client.db,
        {
          ...scope,
          actor: {
            kind: "agent",
            sessionId: chat.session.id,
            turnId: chat.turnId,
            attemptId: chat.attemptId,
            executionGeneration: 1,
          },
        },
        { operationId: crypto.randomUUID(), reason: "Improve it", ...request },
      );
    const saved = {
      operation: "save",
      expectedRevisionId: null,
      expectedScopeVersion: 1,
      stableKey: "packing",
      files: files("Use small boxes."),
    };
    /** A Skill in use, made by Ada herself. */
    const skill = async (where: "workspace" | "organization" = "workspace") => {
      const skillId = crypto.randomUUID();
      const receipt = await applySkillLifecycle(
        client.db,
        { ...scope, actor: { kind: "human", subjectId: all.ada, principalKind: "human_session" } },
        {
          ...saved,
          operationId: crypto.randomUUID(),
          skillId,
          scope: where,
          stableKey: `packing-${skillId}`,
          reason: "Create",
        },
      );
      expect(receipt.outcome).toBe("applied");
      return { skillId, expectedRevisionId: receipt.revisionId };
    };
    const change = async (
      chat: Chat,
      of: { skillId: string; expectedRevisionId: string | null },
      body: string,
    ) => {
      const receipt = await byAgent(chat, { ...saved, ...of, files: files(body) });
      expect(receipt.outcome).toBe("pending");
      return receipt.revisionId;
    };
    const decide = async (how: "approve" | "reject", asked: Record<string, any>) => {
      const { skillId, sourceOperationId: _source, ...version } = asked.request.skill;
      return await all.http(
        all.ada,
        "POST",
        `/v1/workspaces/${all.main}/skills/content/${skillId}/${how}`,
        { ...version, operationId: crypto.randomUUID(), reason: "From the stack" },
      );
    };
    const changes = async (subjectId = all.ada) =>
      (await read("?requests=true&skillChanges=true", subjectId)).filter(
        (each) => each.request?.kind === "skill_change",
      );
    return { ...all, scope, may, read, byAgent, skill, change, decide, changes };
  };

  test("one waits for whoever it was made for, only in a client that asks for them", async () => {
    const { accountId, ada, bea, agent, change, changes, may, read, skill } = await reviewed();
    const chat = await agent();
    const of = await skill();
    const revisionId = await change(chat, of, "Use large boxes.");
    const [waits, ...others] = await changes();
    expect(others).toEqual([]);
    expect(waits).toMatchObject({
      id: revisionId,
      sessionId: chat.session.id,
      kind: "decision",
      state: "waiting",
      priority: 2,
      title: "Save the changes to “packing”?",
      body: "An agent suggests them. Until you save, agents use the Skill as it is now.",
      request: {
        kind: "skill_change",
        sourceKey: revisionId,
        round: null,
        skill: {
          skillId: of.skillId,
          revisionId,
          expectedRevisionId: of.expectedRevisionId,
          expectedScopeVersion: 1,
        },
      },
    });
    // An app from before them, and one that only asks for cards.
    expect(await read("?requests=true")).toEqual([]);
    expect(await read("")).toEqual([]);
    expect(await read("?skillChanges=true")).toEqual([]);
    // No inbox item, so no alert either, and the agent isn't told of it.
    expect(await listInboxItems(client.db, { accountId, subjectId: ada })).toEqual([]);
    expect((await chat.tool({ action: "list" })).stack).toEqual([]);

    // A teammate who may approve it still isn't the one it was made for.
    await may(bea, [...PERSON, "documents:manage"]);
    expect(await changes(bea)).toEqual([]);
    // Ada may no longer approve one herself.
    await may(ada, PERSON);
    expect(await changes()).toEqual([]);
    await may(ada, [...PERSON, "documents:manage"]);
    expect(await changes()).toHaveLength(1);
    await shared!.admin`update workspaces set settings = '{"decisionCardsEnabled": false}'
      where account_id = ${accountId}`;
    expect(await changes()).toEqual([]);
  });

  test("saved, declined or replaced anywhere, it leaves the stack", async () => {
    const { agent, byAgent, change, changes, decide, skill } = await reviewed();
    const [chat, other] = [await agent(), await agent()];
    const [kept, dropped] = [await skill(), await skill()];
    await change(chat, kept, "Use large boxes.");
    const newer = await change(other, kept, "Use crates.");
    await change(chat, dropped, "Use bags.");
    const both = await changes();
    // Only the newest version of a Skill can be saved.
    expect(both.map((each) => each.sessionId).sort()).toEqual(
      [chat.session.id, other.session.id].sort(),
    );
    const replacing = both.find((each) => each.id === newer)!;
    expect((await decide("approve", replacing)).json).toMatchObject({ outcome: "applied" });
    expect((await changes()).map((each) => each.request.skill.skillId)).toEqual([dropped.skillId]);
    const [declined] = await changes();
    expect((await decide("reject", declined!)).json).toMatchObject({ decision: "rejected" });
    expect(await changes()).toEqual([]);

    // A new Skill, and one an agent wants to delete.
    await change(chat, { skillId: crypto.randomUUID(), expectedRevisionId: null }, "New.");
    await byAgent(chat, {
      operation: "remove",
      skillId: dropped.skillId,
      expectedRevisionId: dropped.expectedRevisionId,
      expectedScopeVersion: 1,
    });
    const last = await changes();
    expect(last.map((each) => each.title).sort()).toEqual([
      "Permanently delete the Skill “packing”?",
      "Save the new Skill “packing”?",
    ]);
    for (const each of last) expect((await decide("approve", each)).status).toBe(200);
    expect(await changes()).toEqual([]);
  });

  test("a Skill that is turned off, moved or replaced asks only what can be answered", async () => {
    const { ada, agent, byAgent, change, changes, decide, http, main, skill } = await reviewed();
    const chat = await agent();
    type Made = Awaited<ReturnType<typeof skill>>;
    const toSkill = async (of: Made, how: string, body: Record<string, unknown>) => {
      const done = await http(
        ada,
        "POST",
        `/v1/workspaces/${main}/preferences/${of.skillId}/${how}`,
        {
          expectedScopeVersion: 1,
          reason: "Tidy up",
          ...body,
        },
      );
      expect(done.status).toBe(200);
    };
    const asItIs = (of: Made) => ({ expectedCurrentRevisionId: of.expectedRevisionId });
    const deletion = async (of: Made) =>
      expect(
        (await byAgent(chat, { operation: "remove", ...of, expectedScopeVersion: 1 })).outcome,
      ).toBe("pending");

    // Turned off: the card says that Save turns it on again.
    const off = await skill();
    await change(chat, off, "Use large boxes.");
    const [before] = await changes();
    await toSkill(off, "deactivate", asItIs(off));
    const [turnedOff] = await changes();
    expect(turnedOff).toMatchObject({
      title: "Save the changes to “packing” and turn it on?",
      body: "An agent suggests them. The Skill is turned off, and no agent uses it until you save.",
      request: { skill: { expectedRevisionId: null } },
    });
    // An answer to the card from before is refused.
    expect((await decide("approve", before!)).status).toBe(409);
    expect((await decide("approve", turnedOff!)).json).toMatchObject({ outcome: "applied" });
    expect(await changes()).toEqual([]);

    // A deletion was suggested for the Skill as it was then.
    const [offLater, moved, replaced, by] = [
      await skill(),
      await skill(),
      await skill(),
      await skill(),
    ];
    for (const each of [offLater, moved]) await deletion(each);
    await change(chat, replaced, "Use bags.");
    expect(await changes()).toHaveLength(3);
    await toSkill(offLater, "deactivate", asItIs(offLater));
    await toSkill(moved, "scope", { scope: "user" });
    await toSkill(replaced, "supersede", {
      ...asItIs(replaced),
      replacementPreferenceId: by.skillId,
    });
    expect(await changes()).toEqual([]);

    // An edit of a Skill that moved can still be answered.
    const kept = await skill();
    await change(chat, kept, "Use crates.");
    await toSkill(kept, "scope", { scope: "user" });
    const [edit] = await changes();
    expect((await decide("approve", edit!)).json).toMatchObject({ outcome: "applied" });
  });

  test("the person moves it and puts it away; a chat that is archived keeps it waiting", async () => {
    const { ada, agent, change, changes, http, main, skill } = await reviewed();
    const chat = await agent();
    const id = await change(chat, await skill(), "Use large boxes.");
    const patch = async (body: unknown, subjectId = ada) =>
      await http(subjectId, "PATCH", `/v1/workspaces/${main}/decision-cards/${id}`, body);
    const awayUntil = new Date(Date.now() + 3_600_000).toISOString();
    expect((await patch({ awayUntil })).json).toMatchObject({ state: "away", priority: 2 });
    expect((await patch({ priority: 4 })).json).toMatchObject({ state: "away", priority: 4 });
    expect((await changes())[0]).toMatchObject({ state: "away", awayUntil, priority: 4 });
    expect((await patch({ awayUntil: null })).json).toMatchObject({
      state: "waiting",
      priority: 4,
    });
    await shared!.admin`update sessions set archived_at = now() where id = ${chat.session.id}`;
    expect(await changes()).toHaveLength(1);
    await change(await agent(), await skill(), "Another.");
    expect((await changes()).map((each) => each.priority)).toEqual([4, 2]);
  });

  test("one for the whole organization is only for its owners and admins", async () => {
    const { accountId, ada, agent, change, changes, may, skill } = await reviewed();
    const role = async (name: string) =>
      await shared!.admin`update organization_memberships set role = ${name}
        where account_id = ${accountId} and subject_id = ${ada}`;
    await role("admin");
    await change(await agent(), await skill("organization"), "Use large boxes.");
    // The organization's Skills don't follow the workspace's permission.
    await may(ada, PERSON);
    expect(await changes()).toHaveLength(1);
    await role("member");
    expect(await changes()).toEqual([]);
  });

  test("one saved through an app action is asked about in its chat too", async () => {
    const { ada, agent, change, changes, scope, skill } = await reviewed();
    const chat = await agent();
    const of = await skill();
    const inChat = async () =>
      (
        await listSkillRecords(
          client.db,
          { ...scope, subjectId: ada as never },
          { sessionId: chat.session.id },
        )
      ).flatMap((each) => each.pendingRevisionIds);
    const receipt = await applySkillLifecycle(
      client.db,
      {
        ...scope,
        actor: {
          kind: "human",
          subjectId: ada,
          principalKind: "human_session",
          sessionId: chat.session.id,
        },
      },
      {
        operation: "save",
        operationId: crypto.randomUUID(),
        ...of,
        expectedScopeVersion: 1,
        scope: "workspace",
        stableKey: "packing",
        files: files("Use crates."),
        reason: "Improve it",
        learningPolicy: "review",
      },
    );
    expect(receipt.outcome).toBe("pending");
    expect((await changes()).map((each) => [each.id, each.sessionId])).toEqual([
      [receipt.revisionId, chat.session.id],
    ]);
    expect(await inChat()).toEqual([receipt.revisionId]);
    // Another chat's newer change takes its place in both.
    const newer = await change(await agent(), of, "Use bags.");
    expect((await changes()).map((each) => each.id)).toEqual([newer]);
    expect(await inChat()).toEqual([]);
  });

  test("it is asked about once, and hides no paused goal", async () => {
    const { accountId, ada, agent, change, changes, main, read, skill } = await reviewed();
    const chat = await agent();
    await shared!.admin`select opengeni_private.open_inbox_item_v1(
      ${accountId}::uuid, ${main}::uuid, ${chat.session.id}::uuid, ${ada},
      'goal_paused', 'goal', 'Paused', '', 'normal', '[]'::jsonb)`;
    const revisionId = await change(chat, await skill(), "Use large boxes.");
    expect(
      (await read("?requests=true&skillChanges=true")).map((each) => each.request.kind),
    ).toEqual(["goal_paused", "skill_change"]);
    // Its agent asks "Save this Skill?" in the chat, and waits for the answer.
    const questionId = await chat.pause({ question: "Save this Skill?" });
    await shared!.admin`update session_human_input_requests
      set questions = jsonb_set(questions, '{0,skillReview}',
        ${shared!.admin.json({ revisionId })}) where id = ${questionId}`;
    expect(await changes()).toEqual([]);
  });

  test("the open apps of whoever it was made for hear of it, and of its end", async () => {
    const { ada, agent, change, changes, decide, main, skill } = await reviewed();
    const chat = await agent();
    const of = await skill();
    const heard: Array<Record<string, unknown>> = [];
    const listening = await shared!.admin.listen("opengeni_session_lists", (payload) => {
      const hint = JSON.parse(payload) as Record<string, unknown>;
      if (hint.inbox && hint.sessionId === null) heard.push(hint);
    });
    const hears = async (count: number) => {
      for (let tries = 0; heard.length < count && tries < 100; tries += 1) await Bun.sleep(20);
      expect(heard).toEqual(
        Array.from({ length: count }, () =>
          expect.objectContaining({ workspaceId: main, subjectId: ada }),
        ),
      );
    };
    try {
      await change(chat, of, "Use large boxes.");
      await hears(1);
      await decide("reject", (await changes())[0]!);
      await hears(2);
    } finally {
      await listening.unlisten();
    }
  });

  test("reading them looks up their own chats and turns, however many the workspace has", async () => {
    const { ada, accountId, agent, answer, change, scope, skill } = await reviewed();
    const admin = shared!.admin;
    /** Finished copies of a row, written without triggers. */
    const fill = async (table: "sessions" | "session_turns", id: string, own: string) => {
      const columns = await admin<{ name: string }[]>`
        select column_name as name from information_schema.columns
        where table_schema = 'public' and table_name = ${table}
          and generation_expression is null and is_identity = 'NO'`;
      const value = (name: string) =>
        name === "id" ? "copy.id" : name === "status" ? own : `source."${name}"`;
      await admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx.unsafe(
          `insert into ${table} (${columns.map(({ name }) => `"${name}"`).join(", ")})
           select ${columns.map(({ name }) => value(name)).join(", ")}
           from ${table} source,
             (select gen_random_uuid() as id from generate_series(1, 3000)) copy
           where source.id = $1::uuid`,
          [id],
        );
      });
    };
    // Before the rows that are looked up, so that a read of the whole table can't end early.
    const other = await agent();
    await fill("sessions", other.session.id, "'idle'");
    await fill("session_turns", other.turnId, "'completed'");
    const chat = await agent();
    await change(chat, await skill(), "Use large boxes.");
    for (const title of ["Ship it?", "Bill it?", "Send it?"]) {
      await chat.tool({ action: "post", key: title, card: card(title) });
    }
    const person = { accountId, subjectId: ada };
    const [answered] = await listDecisionCardPlaces(client.db, person);
    const sent = await answer(chat, answered!.cardId, { answer: "yes" });
    expect(sent.status).toBe(200);
    const [{ turnId } = { turnId: null }] = await admin<{ turnId: string | null }[]>`
      select turn_id as "turnId" from decision_card_answers where card_id = ${answered!.cardId}`;
    expect(turnId).not.toBeNull();
    // The running turn took the answer in, so the answer's own turn never runs.
    await admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update session_turns set status = 'superseded',
        metadata = metadata || ${tx.json({ addToTurnId: chat.turnId })} where id = ${turnId}`;
      await tx`update sessions set parent_session_id = ${other.session.id},
        root_session_id = ${other.session.id} where id = ${chat.session.id}`;
    });
    await admin`analyze sessions, session_turns`;

    // One connection, so that the server counts all of its rows when it is asked to.
    const own = createDb(shared!.appUrl, { max: 1 });
    try {
      const driver = (own.db as unknown as { $client: typeof admin }).$client;
      const rowsRead = async () => {
        await driver.unsafe("select pg_stat_force_next_flush()");
        await driver.unsafe("select 1");
        const [row] = await admin<{ rows: number }[]>`
          select sum(seq_tup_read + idx_tup_fetch)::int as rows from pg_stat_user_tables
          where relname in ('sessions', 'session_turns')`;
        return row!.rows;
      };
      const places = await listDecisionCardPlaces(own.db, person);
      let before = await rowsRead();
      const cards = await readPlacedDecisionCards(own.db, ada, places);
      const forCards = (await rowsRead()) - before;
      expect(cards.map((each) => each.state).sort()).toEqual(["waiting", "waiting", "with_agent"]);
      before = await rowsRead();
      const changes = await listStackSkillChanges(own.db, person, new Set([scope.workspaceId]));
      const forChanges = (await rowsRead()) - before;
      expect(changes.map((each) => each.sessionId)).toEqual([chat.session.id]);
      before = await rowsRead();
      const parents = await readSessionParents(own.db, ada, [...cards, ...changes]);
      const forParents = (await rowsRead()) - before;
      expect(parents).toEqual([
        { workspaceId: scope.workspaceId, id: chat.session.id, sessionId: other.session.id },
      ]);
      expect(forCards).toBeGreaterThan(0);
      expect(forCards).toBeLessThan(100);
      expect(forChanges).toBeGreaterThan(0);
      expect(forChanges).toBeLessThan(100);
      expect(forParents).toBeGreaterThan(0);
      expect(forParents).toBeLessThan(100);
    } finally {
      await own.close();
    }
  });
});
