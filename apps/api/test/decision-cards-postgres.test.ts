// Decision cards end to end on real PostgreSQL (docs/decision-cards.md): an
// agent posts with its tool, the person answers over HTTP, and the answer is
// one message in the chat, however often a phone sends it.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Permission, SessionAuthorizationPort } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  sessionListsDecisionCards,
  type SessionWorkflowClient,
} from "@opengeni/core";
import {
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  type DbClient,
  ensureCanonicalHumanIdentityForAuthUser,
  getCanonicalHumanExactLoginBindingForAuthUser,
  listInboxItems,
  initializeSessionStartAtomically,
  listSessionEvents,
  registerNativePushDevice,
  sessionToolFacts,
  setMemberNotificationsAllowed,
  synchronizeCanonicalHumanLoginBindings,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import * as z from "zod/v4";
import { createApp } from "../src/app";
import { registerDecisionCardTool } from "../src/mcp/decision-card-tool";
import { registerNotificationTools } from "../src/mcp/notification-tools";

const PERSON: Permission[] = ["workspace:read", "sessions:read", "sessions:control"];
setDefaultTimeout(60_000);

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
  const workspace = async (name: string, enabled: boolean) => {
    const [row] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name, settings)
      values (${account!.id}, ${name}, ${admin.json({ decisionCardsEnabled: enabled })})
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
    const personal = await workspace(`Personal ${subjectId}`, false);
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
    options: {
      workspaceId?: string;
      visibility?: "workspace_shared" | "user_private";
    } = {},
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
    type Handler = (input: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
    const handlers = new Map<string, Handler>();
    const surface = {
      server: {
        registerTool: (name: string, config: unknown, given: Handler) => {
          // As the MCP server does: arguments are checked and defaulted first.
          const schema = z.object((config as { inputSchema: z.ZodRawShape }).inputSchema);
          handlers.set(name, async (input) => await given(schema.parse(input)));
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
      json: (value: unknown) => ({
        content: [{ type: "text" as const, text: JSON.stringify(value) }],
      }),
    };
    const cards = registerDecisionCardTool({ ...surface, replacesNotices: true });
    registerNotificationTools({ ...surface, cards: () => cards });
    const call = async (name: string, input: Record<string, unknown>) =>
      JSON.parse((await handlers.get(name)!(input)).content[0]!.text) as Record<string, any>;
    const tool = (input: Record<string, unknown>) => call("decision_card", input);
    const notify = (input: Record<string, unknown>) => call("notify_user", input);
    const messages = async () =>
      (await listSessionEvents(client.db, workspaceId, session.id, 0, 500)).filter(
        (event) => event.type === "user.message" && event.sequence > 2,
      );
    /** From here on another attempt has taken the turn over. */
    const replace = () => void (replaced = true);
    /** The turn that runs was started by this person's message. */
    const worksFor = async (subjectId: string) =>
      await shared!.admin.begin(async (sql) => {
        await sql`set local session_replication_role = replica`;
        await sql`update session_turns set initiating_human_subject_id = ${subjectId},
          initiator_subject_id = ${subjectId} where id = ${claimed.turn.id}`;
      });
    return {
      session,
      workspaceId,
      call,
      tool,
      notify,
      messages,
      replace,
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
  return { accountId, main, second, ada, bea, http, agent, stack, answer };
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
        // Chats of another workspace can't be asked about here, so they stay out too.
        expect(listed.stack.map((each: { title: string }) => each.title)).toEqual(["Open?"]);
        expect(listed.notShownHere).toBe(2);
        await expect(
          asks.tool({
            action: "answer",
            cardId: hidden.cardId,
            answer: { answer: "yes", theirWords: "Yes" },
          }),
        ).rejects.toThrow("not waiting");
        await expect(
          asks.tool({
            action: "post",
            key: "p",
            card: card("P?"),
            place: { before: hidden.cardId },
          }),
        ).rejects.toThrow("not in the stack");
      },
    );
  });

  test("cards of a workspace the person left, or that turned them off, count for nothing", async () => {
    const { ada, main, second, agent } = await team();
    const near = await agent({ visibility: "user_private" });
    const far = await agent({ workspaceId: second });
    await far.tool({ action: "post", key: "f", card: card("Far?") });
    expect(await near.tool({ action: "post", key: "a", card: card("A?") })).toMatchObject({
      position: 2,
      waiting: 2,
    });
    const alone = async (key: string) => {
      const posted = await near.tool({ action: "post", key, card: card(`${key}?`), place: "top" });
      expect(posted.position).toBe(1);
      const listed = await near.tool({ action: "list" });
      expect(listed.stack.map((each: { title: string }) => each.title)).not.toContain("Far?");
      expect(listed.notShownHere).toBeUndefined();
      expect(posted.waiting).toBe(listed.stack.length);
    };
    await shared!.admin`
      update workspaces set settings = settings - 'decisionCardsEnabled' where id = ${second}`;
    await alone("b");
    await shared!.admin`
      update workspaces set settings = jsonb_set(settings, '{decisionCardsEnabled}', 'true')
      where id = ${second}`;
    expect((await near.tool({ action: "list" })).stack).toHaveLength(3);
    await shared!.admin`
      delete from workspace_memberships where workspace_id = ${second} and subject_id = ${ada}`;
    await alone("c");
    expect(main).not.toBe(second);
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

  test("it orders its cards around others; only the chosen keeper moves theirs", async () => {
    const { ada, main, second, agent, stack, http } = await team();
    const one = await agent();
    const two = await agent({ workspaceId: second, visibility: "user_private" });
    const a = await one.tool({ action: "post", key: "a", card: card("A?") });
    const b = await two.tool({
      action: "post",
      key: "b",
      card: card("B?"),
      place: { before: a.cardId },
    });
    expect(b).toMatchObject({ position: 1, waiting: 2 });
    expect((await stack()).map((each) => each.title)).toEqual(["B?", "A?"]);
    const move = { action: "move", cardId: a.cardId, place: "top" };
    await expect(two.tool(move)).rejects.toThrow("Only the agent");
    const kept = await http(ada, "PUT", `/v1/workspaces/${second}/decision-card-settings`, {
      keeper: { workspaceId: second, sessionId: two.session.id },
    });
    expect(kept.status).toBe(200);
    expect(await two.tool(move)).toMatchObject({ ok: true, position: 1 });
    expect((await stack()).map((each) => each.title)).toEqual(["A?", "B?"]);
    expect(main).not.toBe(second);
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

  test("notification_withdraw is done when they read the card at that very moment", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    await release.notify({ title: "Rolling out", key: "r" });
    const [note] = await stack();
    const withdraw = () => release.call("notification_withdraw", { key: "r" });
    expect(await whileSettling(note!.id, "answered", withdraw)).toEqual({ ok: true, key: "r" });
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
    release.replace();
    for (const call of [
      { action: "answer", key: "a", answer: { answer: "yes", theirWords: "Yes" } },
      { action: "move", key: "b", place: "top" },
      { action: "post", key: "b", card: card("B?"), place: "top" },
      { action: "post", key: "b", card: card("B, reworded?") },
      { action: "withdraw", key: "a" },
    ]) {
      await expect(release.tool(call)).rejects.toThrow("The calling turn was replaced");
    }
    expect((await stack()).map((each) => [each.title, each.state])).toEqual([
      ["A?", "waiting"],
      ["B?", "waiting"],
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
        await release.tool({ action: "post", key: "b", card: card("B?"), place: "top" }),
      ).toMatchObject({ position: 1, phoneAlerted: true });
      expect(await release.tool({ action: "post", key: "c", card: card("C?") })).toMatchObject({
        phoneAlerted: false,
      });
    } finally {
      await admin.unsafe(`revoke execute on function ${sync} from opengeni_app`);
    }
  });
});

describe("notify_user in a chat whose cards replace it", () => {
  const inboxOf = async (accountId: string, subjectId: string) =>
    (await listInboxItems(client.db, { accountId, subjectId })).filter(
      (item) => item.kind === "notification",
    );

  test("posts an FYI card with everything the notification said", async () => {
    const { accountId, ada, agent, stack } = await team();
    const release = await agent();
    expect(
      await release.notify({
        title: "2.4 is live",
        subtitle: "Billing service",
        message: "No errors so far.",
        facts: [{ label: "Tests", value: "412 passed" }],
        link: { url: "https://example.test/pr/1", label: "Pull request" },
        key: "release",
      }),
    ).toEqual({
      ok: true,
      key: "release",
      delivered: true,
      note: expect.stringContaining("decision_card"),
      updatedInPlace: false,
    });
    expect(await stack()).toEqual([
      expect.objectContaining({
        kind: "fyi",
        title: "2.4 is live",
        body: "Billing service\n\nNo errors so far.",
        facts: [{ label: "Tests", value: "412 passed" }],
        link: { url: "https://example.test/pr/1", label: "Pull request" },
        state: "waiting",
      }),
    ]);
    // One place to look, not two.
    expect(await inboxOf(accountId, ada)).toEqual([]);
    const own = await release.tool({ action: "list" });
    expect(own.yourCards).toEqual([expect.objectContaining({ key: "release" })]);
  });

  test("the longest notification fits on a card", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    await release.notify({
      title: "t".repeat(80),
      subtitle: "s".repeat(80),
      message: "m".repeat(1_000),
      facts: Array.from({ length: 4 }, () => ({ label: "l".repeat(24), value: "v".repeat(80) })),
      link: { url: "https://example.test/", label: "k".repeat(40) },
      key: "k".repeat(120),
    });
    expect((await stack())[0]!.body).toHaveLength(1_082);
    await expect(
      release.notify({ title: "x", link: { url: "http://example.test/", label: "x" } }),
    ).rejects.toThrow(/Invalid notification \(link/);
  });

  test("the same key updates the card; read and unchanged it stays read, changed it returns", async () => {
    const { agent, answer, stack } = await team();
    const release = await agent();
    const progress = (title: string) => release.notify({ title, key: "p" });
    await progress("7 of 10 done");
    expect(await progress("8 of 10 done")).toMatchObject({ delivered: true, updatedInPlace: true });
    const [note] = await stack();
    expect(note).toMatchObject({ title: "8 of 10 done", revision: 2 });
    expect((await answer(release, note!.id, { answer: "seen", revision: 2 })).status).toBe(200);
    expect(await progress("8 of 10 done")).toMatchObject({
      delivered: false,
      undeliveredReason: "dismissed_unchanged",
    });
    expect((await stack())[0]).toMatchObject({ state: "done", revision: 2 });
    expect(await progress("10 of 10 done")).toMatchObject({ delivered: true });
    expect(await stack()).toEqual([
      expect.objectContaining({ title: "10 of 10 done", state: "waiting" }),
    ]);
  });

  test("a time-sensitive one still notifies them, and takes the card's place", async () => {
    const { accountId, ada, agent, stack } = await team();
    const release = await agent();
    await release.notify({ title: "Rolling out", key: "release" });
    expect(
      await release.notify({ title: "Rollout failed", key: "release", urgency: "time_sensitive" }),
    ).toMatchObject({ ok: true, delivered: true });
    expect(await inboxOf(accountId, ada)).toEqual([
      expect.objectContaining({ title: "Rollout failed", urgency: "time_sensitive" }),
    ]);
    expect((await stack())[0]).toMatchObject({ title: "Rolling out", state: "withdrawn" });
    // What follows under the key changes the notification that is still open.
    await release.notify({ title: "Rolled back", key: "release" });
    expect((await inboxOf(accountId, ada)).map((item) => item.title)).toEqual(["Rolled back"]);
    expect((await stack()).filter((each) => each.state === "waiting")).toEqual([]);
  });

  test("withdrawing takes back the card or the notification, never a decision", async () => {
    const { accountId, ada, agent, stack } = await team();
    const release = await agent();
    await release.notify({ title: "Building", key: "build" });
    await release.notify({ title: "Disk is full", key: "disk", urgency: "time_sensitive" });
    await release.tool({ action: "post", key: "ship", card: card("Ship?") });
    for (const key of ["build", "disk", "ship"])
      expect(await release.call("notification_withdraw", { key })).toEqual({ ok: true, key });
    expect(await inboxOf(accountId, ada)).toEqual([]);
    expect((await stack()).map((each) => [each.title, each.state])).toEqual([
      ["Ship?", "waiting"],
      ["Building", "withdrawn"],
    ]);
  });

  test("it never takes the place of a decision that waits", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    await release.tool({ action: "post", key: "ship", card: card("Ship?") });
    await expect(release.notify({ title: "Shipping", key: "ship" })).rejects.toThrow(
      /ship is your decision card, which still waits/,
    );
    expect(await stack()).toEqual([
      expect.objectContaining({ title: "Ship?", kind: "decision", revision: 1 }),
    ]);
  });

  test("in a shared chat, one person's news never lands on another person's card", async () => {
    const { accountId, ada, bea, agent, answer, stack } = await team();
    const report = await agent();
    const titles = async (subjectId: string) =>
      (await inboxOf(accountId, subjectId)).map((item) => item.title);
    await report.notify({ title: "Ada's report is ready", key: "report" });
    await report.worksFor(bea);
    expect(await report.notify({ title: "Bea's report is ready", key: "report" })).toMatchObject({
      delivered: true,
    });
    expect(await titles(bea)).toEqual(["Bea's report is ready"]);
    // An urgent one of hers takes nothing back from Ada either.
    await report.notify({ title: "Bea's failed", key: "report", urgency: "time_sensitive" });
    expect(await titles(bea)).toEqual(["Bea's failed"]);
    // The card tool says so instead of asking the wrong person.
    const fyi = { kind: "fyi", title: "Bea's news" };
    for (const asked of [fyi, card("Send Bea's report?")])
      await expect(report.tool({ action: "post", key: "report", card: asked })).rejects.toThrow(
        /report is a card for someone else in this chat/,
      );
    const [note, ...others] = await stack();
    expect(others).toEqual([]);
    expect(note).toMatchObject({ title: "Ada's report is ready", state: "waiting", revision: 1 });
    expect(await titles(ada)).toEqual([]);
    expect(await stack(bea)).toEqual([]);
    // Ada has read hers; the same words are still news to Bea.
    expect((await answer(report, note!.id, { answer: "seen" })).status).toBe(200);
    await report.call("notification_withdraw", { key: "report" });
    expect(await titles(bea)).toEqual([]);
    expect(await report.notify({ title: "Ada's report is ready", key: "report" })).toMatchObject({
      delivered: true,
    });
    expect(await titles(bea)).toEqual(["Ada's report is ready"]);
    // A question isn't put to Ada in her place either, though Ada's card is settled.
    const question = { action: "post", key: "report", card: card("Send the report?") };
    await expect(report.tool(question)).rejects.toThrow(/away from the people it asks now/);
    // Naming her is how the agent gives her the card itself.
    await report.tool({
      action: "post",
      key: "report",
      card: { ...fyi, changed: "Bea has her own" },
      deciders: [bea],
    });
    expect((await stack(bea)).map((each) => each.title)).toEqual(["Bea's news"]);
  });

  test("a card that also asks a teammate is not overwritten with one person's news", async () => {
    const { accountId, main, ada, bea, agent, stack } = await team();
    await setMemberNotificationsAllowed(client.db, {
      accountId,
      workspaceId: main,
      subjectId: bea,
      allowed: true,
    });
    const report = await agent();
    const both = { kind: "fyi", title: "For both" };
    await report.tool({ action: "post", key: "news", card: both, deciders: [ada, bea] });
    for (const urgency of ["normal", "time_sensitive"]) {
      expect(await report.notify({ title: "For Ada", key: "news", urgency })).toMatchObject({
        delivered: true,
      });
      expect((await inboxOf(accountId, ada)).map((item) => item.title)).toEqual(["For Ada"]);
    }
    for (const subjectId of [ada, bea])
      expect(await stack(subjectId)).toEqual([
        expect.objectContaining({ title: "For both", state: "waiting", revision: 1 }),
      ]);
  });

  test("a teammate's notification under the same key leaves the person's own card", async () => {
    const { accountId, main, bea, agent, stack } = await team();
    await setMemberNotificationsAllowed(client.db, {
      accountId,
      workspaceId: main,
      subjectId: bea,
      allowed: true,
    });
    const report = await agent();
    await report.notify({ title: "Ada's", key: "news" });
    const mine = [expect.objectContaining({ title: "Ada's", state: "waiting", revision: 1 })];
    await report.notify({ title: "Bea's", key: "news", recipient: "Bea" });
    expect((await inboxOf(accountId, bea)).map((item) => item.title)).toEqual(["Bea's"]);
    expect(await stack()).toEqual(mine);
    await report.call("notification_withdraw", { key: "news", recipient: "Bea" });
    expect(await inboxOf(accountId, bea)).toEqual([]);
    expect(await stack()).toEqual(mine);
  });

  test("notices and withdrawals of one key at the same moment all succeed", async () => {
    const { agent } = await team();
    const release = await agent();
    const calls = Array.from({ length: 24 }, (_, n) =>
      n % 3 === 0
        ? release.call("notification_withdraw", { key: "p" })
        : release.notify({
            title: `Step ${n}`,
            key: "p",
            ...(n % 3 === 1 ? { urgency: "time_sensitive" } : {}),
          }),
    );
    const failed = (await Promise.allSettled(calls)).filter((call) => call.status === "rejected");
    expect(failed).toEqual([]);
  });

  test("calls at the same moment with one key all count, on one card", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    const all = [1, 2, 3, 4, 5];
    for (const round of [0, 1]) {
      const posted = await Promise.all(
        all.map((n) => release.notify({ title: `${n} of round ${round}`, key: "p" })),
      );
      expect(posted.map((each) => each.delivered)).toEqual(all.map(() => true));
      expect(await stack()).toEqual([
        expect.objectContaining({ kind: "fyi", state: "waiting", revision: (round + 1) * 5 }),
      ]);
    }
    await Promise.all(
      all.map((n) =>
        release.tool({ action: "post", key: "q", card: { ...card("Ship?"), body: `${n}` } }),
      ),
    );
    expect((await stack())[0]).toMatchObject({ title: "Ship?", revision: 5 });
  });

  test("a chat its schedule has returned to for months still posts at once", async () => {
    const { accountId, agent, stack } = await team();
    const daily = await agent();
    await shared!.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`insert into scheduled_task_runs (account_id, workspace_id, task_id, session_id,
          trigger_type, status, created_at, producer_key, accepted_execution_snapshot)
        select ${accountId}, ${daily.workspaceId}, ${crypto.randomUUID()}, ${daily.session.id},
          'scheduled', 'dispatched', now() - interval '1 year' + n * interval '10 minutes',
          gen_random_uuid()::text, '{}'::jsonb
        from generate_series(1, 20000) n`;
    });
    await shared!.admin`analyze scheduled_task_runs`;
    const start = performance.now();
    await daily.notify({ title: "Today's report", key: "daily" });
    // It took 24 seconds while every run was compared with every other.
    expect(performance.now() - start).toBeLessThan(5_000);
    // Its own earlier runs never take back what it just posted.
    expect(await stack()).toEqual([
      expect.objectContaining({ title: "Today's report", state: "waiting" }),
    ]);
  });

  test("a teammate is still notified, not given a card of a chat they may not see", async () => {
    const { accountId, main, bea, agent, stack } = await team();
    await setMemberNotificationsAllowed(client.db, {
      accountId,
      workspaceId: main,
      subjectId: bea,
      allowed: true,
    });
    const release = await agent({ visibility: "user_private" });
    await release.notify({ title: "Your review is done", recipient: "Bea" });
    expect((await inboxOf(accountId, bea)).map((item) => item.title)).toEqual([
      "Your review is done",
    ]);
    expect(await stack()).toEqual([]);
    expect(await stack(bea)).toEqual([]);
  });

  test("an attempt that lost its turn posts nothing", async () => {
    const { agent, stack } = await team();
    const release = await agent();
    release.replace();
    await expect(release.notify({ title: "Done" })).rejects.toThrow(/turn was replaced/);
    expect(await stack()).toEqual([]);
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
    expect(
      (
        await sessionToolFacts(client.db, {
          accountId,
          workspaceId: main,
          sessionId: lead.session.id,
        })
      ).createdBy,
    ).toEqual({ kind: "subject", subjectId: ada });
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
