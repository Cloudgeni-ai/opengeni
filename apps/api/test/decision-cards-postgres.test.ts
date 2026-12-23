// Decision cards end to end on real PostgreSQL (docs/decision-cards.md): an
// agent posts with its tool, the person answers over HTTP, and the answer is
// one message in the chat, however often a phone sends it.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Permission } from "@opengeni/contracts";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  type DbClient,
  initializeSessionStartAtomically,
  listSessionEvents,
  synchronizeCanonicalHumanLoginBindings,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import * as z from "zod/v4";
import { createApp } from "../src/app";
import { registerDecisionCardTool } from "../src/mcp/decision-card-tool";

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
        callerAttemptId: attemptId,
      }),
      json: (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] }),
    });
    const tool = async (input: Record<string, unknown>) =>
      JSON.parse((await handler(input)).content[0]!.text) as Record<string, any>;
    const messages = async () =>
      (await listSessionEvents(client.db, workspaceId, session.id, 0, 500)).filter(
        (event) => event.type === "user.message" && event.sequence > 2,
      );
    return { session, workspaceId, tool, messages };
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
    expect(posted).toMatchObject({ ok: true, key: "release", position: 1, phoneAlerted: true });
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

describe("who may see and answer", () => {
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
