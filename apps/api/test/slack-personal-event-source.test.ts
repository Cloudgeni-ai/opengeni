import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  OPENGENI_SLACK_BOT_REQUIRED_SCOPES,
  OPENGENI_SLACK_MCP_USER_SCOPES,
} from "@opengeni/contracts";
import {
  forgetSlackPersonalAnswers,
  pumpDueEventSourceFeeds,
  type ApiRouteDeps,
  type SessionWorkflowClient,
} from "@opengeni/core";
import {
  createConnection,
  createDb,
  createOrganizationApiKey,
  createWorkspace,
  encryptEnvironmentValue,
  ensureExternalIdentity,
  type DbClient,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { saveSlackBotUserLink } from "../../../packages/db/test/helpers/slack-rows";
import { createApp, type AppDependencies } from "../src/app";
import { drainSlackInteractionsOnce } from "../src/integrations/slack-interactions/pump";
import { buildOpenGeniMcpServer } from "../src/mcp/server";

/**
 * "Slack (your DMs)" on real PostgreSQL, through the Slack events route. The
 * fake Slack answers each token as Slack does: a direct conversation is shown
 * only to who is in it.
 */

const SLACK_MCP = "https://mcp.slack.com/mcp";
const SIGNING_SECRET = ["slack", "direct", crypto.randomUUID()].join("-");
const APP_ID = "A_OPENGENI";

let shared: SharedTestDatabase;
let db: DbClient;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("slack-personal-events");
  if (!acquired) throw new Error("Slack direct message tests require real PostgreSQL");
  shared = acquired;
  db = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await db?.close();
  await shared?.release();
}, 180_000);
beforeEach(() => forgetSlackPersonalAnswers());

type Conversation = { kind: "im" | "mpim"; members: string[] };

function fakeSlack(teamId: string) {
  const conversations = new Map<string, Conversation>();
  /** Whose token it is. */
  const tokens = new Map<string, string>();
  const failing = new Map<string, string>();
  const people = new Map<string, { name: string; isBot?: boolean }>();
  const calls: Array<{ method: string; as: string; channel: string | null }> = [];
  const posts: Array<{ channel: string | null; text: string | null }> = [];
  let hold: Promise<void> | null = null;
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /u, "") ?? "";
    const as = tokens.get(token) ?? "";
    const method = url.pathname.replace(/^\/api\//u, "");
    const form = new URLSearchParams(String(init?.body ?? ""));
    const channelId = form.get("channel");
    calls.push({ method, as, channel: channelId });
    if (hold) await hold;
    const refuse = (error: string) => Response.json({ ok: false, error });
    if (!as) return refuse("invalid_auth");
    const failure = failing.get(`${method}:${as}`) ?? failing.get(as);
    if (failure) return refuse(failure);
    if (method === "auth.test") return Response.json({ ok: true, team_id: teamId, user_id: as });
    if (method === "conversations.info") {
      const conversation = conversations.get(channelId ?? "");
      if (!conversation?.members.includes(as)) return refuse("channel_not_found");
      return Response.json({
        ok: true,
        channel:
          conversation.kind === "im"
            ? {
                id: channelId,
                is_im: true,
                user: conversation.members.find((member) => member !== as) ?? as,
              }
            : { id: channelId, is_mpim: true, is_member: true },
      });
    }
    if (method === "users.info") {
      const id = form.get("user") ?? "";
      const person = people.get(id);
      return Response.json({
        ok: true,
        user: {
          id,
          team_id: teamId,
          is_bot: person?.isBot === true,
          name: id,
          profile: { display_name: person?.name ?? "" },
        },
      });
    }
    if (method === "conversations.replies" || method === "conversations.history") {
      return Response.json({ ok: true, messages: [], response_metadata: { next_cursor: "" } });
    }
    if (method === "chat.postMessage") {
      posts.push({ channel: channelId, text: form.get("text") });
      return Response.json({ ok: true, channel: channelId, ts: `1800000000.00000${posts.length}` });
    }
    return refuse(`unexpected_${method}`);
  }) as typeof globalThis.fetch;
  return {
    fetch,
    conversations,
    tokens,
    people,
    calls,
    posts,
    /** Refuse a person's or the bot's calls, or one method of theirs; null answers again. */
    fail(who: string, error: string | null) {
      if (error) failing.set(who, error);
      else failing.delete(who);
    },
    /** Hold every answer until the returned function is called. */
    holdAnswers() {
      let release!: () => void;
      hold = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        hold = null;
        release();
      };
    },
  };
}

const PERMISSIONS = [
  "workspace:read",
  "sessions:read",
  "sessions:create",
  "sessions:control",
  "scheduled_tasks:run",
  "scheduled_tasks:manage",
];

async function fixture(options: { withoutBot?: boolean } = {}) {
  const suffix = crypto.randomUUID().slice(0, 8);
  const teamId = `T_${suffix}`;
  const botUserId = `U_BOT_${suffix}`;
  const slack = fakeSlack(teamId);
  const [account] =
    await shared.admin`insert into managed_accounts (name) values ('Slack DM fixture') returning id`;
  const accountId = String(account!.id);
  const workspace = await createWorkspace(db.db, { accountId, name: "Team workspace" });
  const apiToken = crypto.randomUUID();
  await createOrganizationApiKey(db.db, {
    accountId,
    name: "Service fixture",
    prefix: "test",
    keyHash: createHash("sha256").update(apiToken).digest("hex"),
    permissions: [...PERMISSIONS, "workspace:admin", "members:manage", "account:admin"] as never,
  });
  const settings = testSettings({
    productAccessMode: "configured",
    sandboxBackend: "none",
    publicBaseUrl: "https://opengeni.example",
    webBaseUrl: "https://opengeni.example",
    environmentsEncryptionKey: randomBytes(32).toString("base64"),
    eventTriggersEnabled: true,
    slackClientId: `slack-${suffix}`,
    slackSigningSecret: SIGNING_SECRET,
    mcpServers: [
      {
        id: "slack",
        name: "Slack",
        url: SLACK_MCP,
        connectionRef: { providerDomain: "slack.com", kind: "oauth2", subjectScope: "subject" },
      },
    ],
  });
  const key = Buffer.from(settings.environmentsEncryptionKey!, "base64");
  const bus = new MemoryEventBus();
  const noop = async () => undefined;
  const dependencies = {
    db: db.db,
    bus,
    settings,
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      syncScheduledTask: noop,
      deleteScheduledTaskSchedule: noop,
      triggerScheduledTask: noop,
    } as unknown as SessionWorkflowClient,
    managedAuth: null,
    eventSourceFetch: slack.fetch,
    slackFetch: slack.fetch,
  } as unknown as AppDependencies;
  const app = createApp(dependencies);
  const service = { authorization: `Bearer ${apiToken}`, "content-type": "application/json" };
  const person = async (name: string, permissions = PERMISSIONS) => {
    const source = "example:instance";
    const identity = await ensureExternalIdentity(db.db, {
      accountId,
      source,
      externalId: crypto.randomUUID(),
    });
    const added = await app.request(`/v1/workspaces/${workspace.id}/external-members`, {
      method: "POST",
      headers: service,
      body: JSON.stringify({
        identity: { source, externalId: identity.externalId },
        permissions,
        operationId: crypto.randomUUID(),
      }),
    });
    expect(added.status, await added.clone().text()).toBe(200);
    const slackUserId = `U_${name.toUpperCase()}_${suffix}`;
    slack.people.set(slackUserId, { name });
    return {
      subjectId: identity.subjectId,
      slackUserId,
      headers: {
        ...service,
        "x-opengeni-external-actor": encodeURIComponent(
          JSON.stringify({
            mode: "external",
            identity: { source, externalId: identity.externalId },
          }),
        ),
      },
    };
  };
  type Person = Awaited<ReturnType<typeof person>>;
  /** What signing in to Slack stores for a person. */
  const connect = async (who: Person, grantedScopes: readonly string[] | null = null) => {
    const token = `xoxp-${crypto.randomUUID()}`;
    slack.tokens.set(token, who.slackUserId);
    return await createConnection(db.db, {
      accountId,
      workspaceId: workspace.id,
      subjectId: who.subjectId,
      providerDomain: "slack.com",
      kind: "oauth2",
      grantedScopes: [...(grantedScopes ?? OPENGENI_SLACK_MCP_USER_SCOPES)],
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({ access_token: token, token_type: "Bearer", mcp_url: SLACK_MCP }),
      ),
      metadata: {
        mcpUrl: SLACK_MCP,
        slackTeamId: teamId,
        slackUserId: who.slackUserId,
        slackTeamName: "Example team",
      },
      createdBySubjectId: who.subjectId,
    });
  };
  const ada = await person("Ada");
  let botConnectionId: string | null = null;
  if (!options.withoutBot) {
    const botToken = `xoxb-${crypto.randomUUID()}`;
    slack.tokens.set(botToken, botUserId);
    const bot = await createConnection(db.db, {
      accountId,
      workspaceId: workspace.id,
      subjectId: null,
      providerDomain: "slack.com",
      kind: "app_install",
      grantedScopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES],
      verifiedInstallAt: new Date(),
      verifiedInstallVersion: 1,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({ headers: { authorization: `Bearer ${botToken}` } }),
      ),
      metadata: {
        credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
        credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
        slackTeamId: teamId,
        slackTeamName: "Example team",
        botId: `B_${suffix}`,
        botUserId,
        botDisplayName: "Opengeni",
        verifiedAt: new Date().toISOString(),
      },
      createdBySubjectId: ada.subjectId,
    } as Parameters<typeof createConnection>[1]);
    botConnectionId = bot.id;
    await saveSlackBotUserLink(db.db, {
      accountId,
      workspaceId: workspace.id,
      connectionId: bot.id,
      slackTeamId: teamId,
      slackUserId: ada.slackUserId,
      subjectId: ada.subjectId,
      linkedBySubjectId: ada.subjectId,
    });
  }
  const sources = `/v1/workspaces/${workspace.id}/event-sources`;
  const tasks = `/v1/workspaces/${workspace.id}/scheduled-tasks`;
  const json = async (response: Response) => (await response.json()) as Record<string, any>;
  const createSource = async (headers: Record<string, string>) =>
    await app.request(sources, {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "slack_personal" }),
    });
  const createAutomation = async (
    who: Person,
    sourceId: string,
    trigger: Record<string, unknown> = {},
  ) =>
    await app.request(tasks, {
      method: "POST",
      headers: who.headers,
      body: JSON.stringify({
        name: "Handle direct messages",
        schedule: { type: "manual" },
        agentConfig: {
          prompt: "Sort what people write to me",
          resources: [],
          tools: [],
          metadata: {},
          sandboxBackend: "none",
        },
        events: {
          triggers: [{ sourceId, eventTypes: ["message.received", "message.sent"], ...trigger }],
        },
      }),
    });
  /** A connected person whose automation listens to their direct messages. */
  const listen = async (who: Person, trigger: Record<string, unknown> = {}) => {
    await connect(who);
    const created = await createSource(who.headers);
    expect(created.status, await created.clone().text()).toBe(201);
    const { source } = await json(created);
    const automation = await createAutomation(who, source.id, trigger);
    expect(automation.status, await automation.clone().text()).toBe(201);
    return { sourceId: String(source.id), taskId: String((await json(automation)).id) };
  };
  const direct = (...members: string[]) => {
    const id = `D_${crypto.randomUUID().slice(0, 8)}`;
    slack.conversations.set(id, { kind: "im", members });
    return id;
  };
  const group = (...members: string[]) => {
    const id = `G_${crypto.randomUUID().slice(0, 8)}`;
    slack.conversations.set(id, { kind: "mpim", members });
    return id;
  };
  let nextTs = 1;
  /** Slack's callback for a message; `seenBy` is the one installation it names. */
  const callback = (
    channel: string,
    author: string,
    text: string,
    extra: { seenBy?: string; event?: Record<string, unknown>; eventId?: string } = {},
  ) => {
    const seenBy = extra.seenBy ?? author;
    return {
      type: "event_callback",
      team_id: teamId,
      api_app_id: APP_ID,
      event_id: extra.eventId ?? `Ev_${crypto.randomUUID()}`,
      event_time: 1_761_200_000,
      authorizations: [{ team_id: teamId, user_id: seenBy, is_bot: seenBy === botUserId }],
      event: {
        type: "message",
        channel,
        channel_type: slack.conversations.get(channel)?.kind,
        user: author,
        team: teamId,
        text,
        ts: `1761200000.${String(nextTs++).padStart(6, "0")}`,
        ...extra.event,
      },
    };
  };
  /** One callback, as Slack sends it the first time. */
  const postOnce = async (payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload);
    const timestamp = Math.floor(Date.now() / 1_000);
    const signature = `v0=${createHmac("sha256", SIGNING_SECRET)
      .update(`v0:${timestamp}:${body}`)
      .digest("hex")}`;
    const response = await app.request("/v1/integrations/slack/events", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": String(timestamp),
        "x-slack-signature": signature,
      },
      body,
    });
    return response.status;
  };
  /** A callback with the three retries Slack makes when it gets a 503. */
  const post = async (payload: Record<string, unknown>) => {
    let status = await postOnce(payload);
    for (let retry = 0; retry < 3 && status === 503; retry += 1) status = await postOnce(payload);
    return status;
  };
  const say = async (...message: Parameters<typeof callback>) => await post(callback(...message));
  const events = async (who: Person, sourceId: string) =>
    (await json(await app.request(`${sources}/${sourceId}/events`, { headers: who.headers })))
      .events as Array<Record<string, any>>;
  const count = async (query: PromiseLike<readonly Record<string, unknown>[]>) =>
    Number((await query)[0]!.count);
  /** Everything stored about events in this workspace. */
  const stored = async () => ({
    deliveries: await count(shared.admin`select count(*)::int as count from event_deliveries
      where workspace_id = ${workspace.id}`),
    events: await count(shared.admin`select count(*)::int as count from inbound_events
      where workspace_id = ${workspace.id}`),
  });
  /** Everything the bot's conversations did, once they are done. */
  const bot = async () => {
    for (let drained = 0; drained < 20; drained += 1) {
      if (!(await drainSlackInteractionsOnce(dependencies as unknown as ApiRouteDeps))) break;
    }
    const inbox = await shared.admin`select trigger_kind from slack_interaction_inbox
      where workspace_id = ${workspace.id} order by created_at`;
    return {
      inbox: inbox.map((row) => String(row.trigger_kind)),
      chats: await count(shared.admin`select count(*)::int as count from sessions
        where workspace_id = ${workspace.id}`),
      posts: slack.posts.length,
    };
  };
  const pump = async () => {
    await shared.admin`update event_source_feeds
      set next_action_at = now() - interval '1 second', lease_until = null
      where workspace_id = ${workspace.id}`;
    await pumpDueEventSourceFeeds({ db: db.db, settings, bus, fetch: slack.fetch });
  };
  const trigger = async (who: Person, taskId: string) =>
    (await json(await app.request(`${tasks}/${taskId}`, { headers: who.headers }))).events
      .triggers[0] as Record<string, any>;
  return {
    app,
    dependencies,
    slack,
    accountId,
    workspaceId: workspace.id,
    teamId,
    botUserId,
    botConnectionId,
    service,
    person,
    connect,
    ada,
    sources,
    tasks,
    json,
    createSource,
    createAutomation,
    listen,
    direct,
    group,
    callback,
    post,
    postOnce,
    say,
    events,
    stored,
    bot,
    pump,
    trigger,
  };
}

const QUIET_BOT = { inbox: [], chats: 0, posts: 0 };

describe("Slack (your DMs)", () => {
  test("a message between two people gives each listening person their own event, and never reaches the bot", async () => {
    const f = await fixture();
    const grace = await f.person("Grace");
    const ada = await f.listen(f.ada);
    const other = await f.listen(grace);
    const channel = f.direct(f.ada.slackUserId, grace.slackUserId);

    const first = f.callback(channel, grace.slackUserId, "Can you look at the offer?", {
      seenBy: f.ada.slackUserId,
    });
    expect(await f.post(first)).toBe(200);
    // The callback names only the one who wrote it: Slack's own answers decide.
    const reply = f.callback(channel, f.ada.slackUserId, "Yes, today", {
      event: { thread_ts: first.event.ts },
    });
    expect(await f.post(reply)).toBe(200);

    const mine = await f.events(f.ada, ada.sourceId);
    expect(mine.map((event) => event.type)).toEqual(["message.sent", "message.received"]);
    expect(mine[1]).toMatchObject({
      summary: "Slack direct message from Grace: Can you look at the offer?",
      actor: { kind: "person", name: "Grace" },
      data: {
        conversation: { id: channel, type: "direct" },
        user: grace.slackUserId,
        user_name: "Grace",
        text: "Can you look at the offer?",
        in_thread: false,
        ts: first.event.ts,
      },
    });
    expect(mine[0]).toMatchObject({
      data: { to: grace.slackUserId, in_thread: true, thread_ts: first.event.ts },
    });
    expect((await f.events(grace, other.sourceId)).map((event) => event.type)).toEqual([
      "message.received",
      "message.sent",
    ]);
    // No chat, inbox entry, thread context or answer in Slack.
    expect(await f.bot()).toEqual(QUIET_BOT);
  }, 90_000);

  test("people's messages never reach the bot when nobody has the source either", async () => {
    const f = await fixture();
    const channel = f.direct(f.ada.slackUserId, "U_GRACE");
    const group = f.group(f.ada.slackUserId, "U_GRACE", "U_ALAN");
    for (const conversation of [channel, group]) {
      expect(await f.say(conversation, "U_GRACE", "A private plan")).toBe(200);
      // A thread reply, also one that names the bot, which isn't there.
      for (const text of ["And more", `Ask <@${f.botUserId}> about it`]) {
        expect(
          await f.say(conversation, f.ada.slackUserId, text, {
            event: { thread_ts: "1761200000.000001" },
          }),
        ).toBe(200);
      }
    }
    expect(await f.bot()).toEqual(QUIET_BOT);
    expect(await f.stored()).toEqual({ deliveries: 0, events: 0 });
  }, 90_000);

  test("a message to the bot works as before when its writer connected their own account, and is never their event", async () => {
    const f = await fixture();
    await f.listen(f.ada);
    const channel = f.direct(f.ada.slackUserId, f.botUserId);
    // Slack names one installation that can see it: here the person, not the bot.
    expect(await f.say(channel, f.ada.slackUserId, "Summarize the week")).toBe(200);
    const started = await f.bot();
    expect(started).toMatchObject({ inbox: ["dm"], chats: 1 });
    expect(started.posts).toBeGreaterThan(0);
    // The bot's own messages there, and one Slack says the bot can see.
    expect(
      await f.say(channel, f.botUserId, "Here is the week", {
        seenBy: f.ada.slackUserId,
        event: { bot_id: "B_OPENGENI", bot_profile: { app_id: APP_ID } },
      }),
    ).toBe(200);
    expect(await f.say(channel, f.ada.slackUserId, "And last week?", { seenBy: f.botUserId })).toBe(
      200,
    );
    expect((await f.bot()).inbox).toEqual(["dm", "dm"]);
    expect(await f.stored()).toEqual({ deliveries: 0, events: 0 });
  }, 90_000);

  test("while Slack doesn't say whose conversation it is, nothing is done and Slack sends it again", async () => {
    const f = await fixture();
    const { sourceId } = await f.listen(f.ada);
    const toBot = f.callback(
      f.direct(f.ada.slackUserId, f.botUserId),
      f.ada.slackUserId,
      "Summarize the week",
    );
    const toGrace = f.callback(
      f.direct(f.ada.slackUserId, "U_GRACE"),
      f.ada.slackUserId,
      "A private plan",
    );
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (const error of ["internal_error", "service_unavailable", "unknown_error"]) {
        f.slack.fail(f.botUserId, error);
        expect(await f.postOnce(toBot)).toBe(503);
        expect(await f.postOnce(toGrace)).toBe(503);
      }
      f.slack.fail(f.botUserId, null);
      expect(await f.bot()).toEqual(QUIET_BOT);
      expect(await f.stored()).toEqual({ deliveries: 0, events: 0 });
      // Logs say what failed, never the message.
      expect(JSON.stringify(warn.mock.calls)).not.toContain("private plan");
      expect(JSON.stringify(warn.mock.calls)).not.toContain("Summarize");
    } finally {
      warn.mockRestore();
    }
    expect(await f.post(toBot)).toBe(200);
    expect(await f.post(toGrace)).toBe(200);
    expect((await f.bot()).inbox).toEqual(["dm"]);
    expect((await f.events(f.ada, sourceId)).map((event) => event.data.text)).toEqual([
      "A private plan",
    ]);
  }, 90_000);

  test("a slow Slack is answered within its three seconds, and the next try uses the late answer", async () => {
    const f = await fixture();
    const { sourceId } = await f.listen(f.ada);
    const channel = f.direct(f.ada.slackUserId, "U_GRACE");
    // One needs the bot's answer, the other only the owner's own.
    const messages = [
      f.callback(channel, f.ada.slackUserId, "A private plan"),
      f.callback(channel, "U_GRACE", "Agreed", { seenBy: f.ada.slackUserId }),
    ];
    const release = f.slack.holdAnswers();
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (const message of messages) {
        const started = performance.now();
        expect(await f.postOnce(message)).toBe(503);
        // Slack's own limit, which this must stay under.
        expect(performance.now() - started).toBeLessThan(3_000);
      }
    } finally {
      release();
      warn.mockRestore();
    }
    for (const message of messages) expect(await f.post(message)).toBe(200);
    expect((await f.events(f.ada, sourceId)).map((event) => event.type).sort()).toEqual([
      "message.received",
      "message.sent",
    ]);
    expect(await f.bot()).toEqual(QUIET_BOT);
  }, 90_000);

  test("only people in the conversation get it, however it reached Opengeni", async () => {
    const f = await fixture();
    const grace = await f.person("Grace");
    const alan = await f.person("Alan");
    const ada = await f.listen(f.ada);
    // Alan is in the same Slack team and listens to everything he can.
    const outsider = await f.listen(alan);
    const channel = f.direct(f.ada.slackUserId, grace.slackUserId);
    expect(await f.say(channel, grace.slackUserId, "Named")).toBe(200);
    expect(await f.say(channel, grace.slackUserId, "Seen", { seenBy: f.ada.slackUserId })).toBe(
      200,
    );
    const without = f.group(f.ada.slackUserId, grace.slackUserId, "U_EVE");
    expect(await f.say(without, grace.slackUserId, "Group without Alan")).toBe(200);
    const withAlan = f.group(f.ada.slackUserId, grace.slackUserId, alan.slackUserId);
    expect(await f.say(withAlan, grace.slackUserId, "Group with Alan")).toBe(200);

    expect((await f.events(f.ada, ada.sourceId)).map((event) => event.data.text)).toEqual([
      "Group with Alan",
      "Group without Alan",
      "Seen",
      "Named",
    ]);
    const his = await f.events(alan, outsider.sourceId);
    expect(his.map((event) => [event.data.text, event.data.conversation.type])).toEqual([
      ["Group with Alan", "group"],
    ]);
    expect(await f.bot()).toEqual(QUIET_BOT);
  }, 90_000);

  test("a group direct message the bot is in stays the bot's", async () => {
    const f = await fixture();
    await f.listen(f.ada);
    const group = f.group(f.ada.slackUserId, "U_GRACE", f.botUserId);
    expect(
      await f.say(group, f.ada.slackUserId, `<@${f.botUserId}> please sum this up`, {
        event: { thread_ts: "1761200000.000001" },
      }),
    ).toBe(200);
    expect((await f.bot()).inbox).toEqual(["app_mention"]);
    expect(await f.stored()).toEqual({ deliveries: 0, events: 0 });
  }, 90_000);

  test("a message Slack sends several times is one event for each person", async () => {
    const f = await fixture();
    const grace = await f.person("Grace");
    const ada = await f.listen(f.ada);
    const other = await f.listen(grace);
    const channel = f.direct(f.ada.slackUserId, grace.slackUserId);
    const message = f.callback(channel, grace.slackUserId, "Once");
    // The same callback again, at once, and the same message as another event.
    const again = {
      ...message,
      event_id: "Ev_other",
      authorizations: [{ team_id: f.teamId, user_id: f.ada.slackUserId, is_bot: false }],
    };
    expect(await Promise.all([f.post(message), f.post(message), f.post(again)])).toEqual([
      200, 200, 200,
    ]);
    expect(await f.post(message)).toBe(200);
    expect(await f.events(f.ada, ada.sourceId)).toHaveLength(1);
    expect(await f.events(grace, other.sourceId)).toHaveLength(1);
    const queued = await shared.admin`select task_id, count(*)::int as count
      from scheduled_task_event_inbox where workspace_id = ${f.workspaceId} group by task_id`;
    expect(queued.map((row) => row.count)).toEqual([1, 1]);
  }, 90_000);

  test("only what starts an automation is stored: not without one, paused, outside its conditions, edited or deleted", async () => {
    const f = await fixture();
    await f.connect(f.ada);
    const { source } = await f.json(await f.createSource(f.ada.headers));
    const channel = f.direct(f.ada.slackUserId, "U_GRACE");
    const receive = async (text: string, event: Record<string, unknown> = {}) =>
      await f.say(channel, "U_GRACE", text, { seenBy: f.ada.slackUserId, event });
    const nothing = { deliveries: 0, events: 0 };
    expect(await receive("Before any automation")).toBe(200);
    expect(await f.stored()).toEqual(nothing);

    const created = await f.createAutomation(f.ada, source.id, {
      eventTypes: ["message.received"],
      conditions: [{ field: "data.text", op: "contains", value: "offer" }],
    });
    expect(created.status).toBe(201);
    const { id } = await f.json(created);
    expect(await receive("Lunch?")).toBe(200);
    expect(await f.say(channel, f.ada.slackUserId, "My own offer")).toBe(200);
    const inner = { user: "U_GRACE", text: "the offer, edited", ts: "1761200000.000900" };
    expect(await receive("", { subtype: "message_changed", message: inner })).toBe(200);
    expect(await receive("", { subtype: "message_deleted", deleted_ts: "1761200000.000900" })).toBe(
      200,
    );
    expect(await f.stored()).toEqual(nothing);

    expect(await receive("The offer is ready")).toBe(200);
    expect(await f.stored()).toEqual({ deliveries: 1, events: 1 });
    // What is kept is the message, not Slack's envelope.
    const [row] = await shared.admin`select convert_from(body, 'UTF8') as body
      from event_deliveries where workspace_id = ${f.workspaceId}`;
    expect(row!.body).not.toContain("authorizations");

    const paused = await f.app.request(`${f.tasks}/${id}`, {
      method: "PATCH",
      headers: f.ada.headers,
      body: JSON.stringify({ status: "paused" }),
    });
    expect(paused.status).toBe(200);
    expect(await receive("Another offer")).toBe(200);
    expect(await f.stored()).toEqual({ deliveries: 1, events: 1 });
    expect(await f.bot()).toEqual(QUIET_BOT);
  }, 90_000);

  test("apps, Slackbot, notes to oneself and Opengeni's own messages start nothing", async () => {
    const f = await fixture();
    const grace = await f.person("Grace");
    await f.listen(f.ada);
    f.slack.people.set("U_APP", { name: "Calendar", isBot: true });
    const withApp = f.direct(f.ada.slackUserId, "U_APP");
    expect(
      await f.say(withApp, "U_APP", "Meeting soon", {
        seenBy: f.ada.slackUserId,
        event: { bot_id: "B_APP", bot_profile: { app_id: "A_CALENDAR" } },
      }),
    ).toBe(200);
    expect(await f.say(withApp, f.ada.slackUserId, "Snooze")).toBe(200);
    const slackbot = f.direct(f.ada.slackUserId, "USLACKBOT");
    expect(await f.say(slackbot, "USLACKBOT", "Tip", { seenBy: f.ada.slackUserId })).toBe(200);
    expect(await f.say(f.direct(f.ada.slackUserId), f.ada.slackUserId, "Note")).toBe(200);
    // An automation that answers as the person doesn't set off another.
    const channel = f.direct(f.ada.slackUserId, grace.slackUserId);
    for (const author of [f.ada.slackUserId, grace.slackUserId]) {
      expect(
        await f.say(channel, author, "Sent by an automation", {
          event: { bot_id: "B_OPENGENI", app_id: APP_ID },
        }),
      ).toBe(200);
    }
    expect(await f.stored()).toEqual({ deliveries: 0, events: 0 });
    expect(await f.bot()).toEqual(QUIET_BOT);
  }, 90_000);

  test("it is added for the person themselves, listed as ready, and stays private to them", async () => {
    const f = await fixture();
    const admin = await f.person("Admin", [...PERMISSIONS, "workspace:admin"]);
    const ready = async (headers = f.ada.headers) =>
      (await f.json(await f.app.request(`${f.sources}/ready`, { headers }))).sources as Array<{
        key: string;
        kind: string;
        name: string;
      }>;
    const asService = await f.createSource(f.service);
    expect(asService.status).toBe(422);
    const unconnected = await f.createSource(f.ada.headers);
    expect(unconnected.status).toBe(422);
    expect(await unconnected.text()).toContain("Connect your Slack account first");
    expect((await ready()).map((entry) => entry.kind)).toEqual(["workspace"]);

    // Connected, but without access to direct messages.
    const narrow = await f.connect(
      f.ada,
      OPENGENI_SLACK_MCP_USER_SCOPES.filter((scope) => scope !== "mpim:history"),
    );
    expect((await ready()).map((entry) => entry.kind)).toEqual(["workspace"]);
    const refused = await f.createSource(f.ada.headers);
    expect(refused.status).toBe(422);
    expect(await refused.text()).toContain("Reconnect Slack and allow reading");
    await shared.admin`update connections set granted_scopes =
      ${shared.admin.json([...OPENGENI_SLACK_MCP_USER_SCOPES])} where id = ${narrow.id}`;

    const key = `slack-dms:${narrow.id}`;
    expect((await ready()).filter((entry) => entry.kind === "slack_personal")).toEqual([
      { key, kind: "slack_personal", name: "Slack (your DMs)" },
    ]);
    expect((await ready(admin.headers)).map((entry) => entry.kind)).toEqual(["workspace"]);
    expect((await f.createAutomation(admin, key)).status).toBe(422);

    const automation = await f.json(await f.createAutomation(f.ada, key));
    const sourceId = automation.events.triggers[0].sourceId as string;
    const source = await f.json(
      await f.app.request(`${f.sources}/${sourceId}`, { headers: f.ada.headers }),
    );
    expect(source).toMatchObject({
      kind: "slack_personal",
      name: "Slack (your DMs)",
      visibility: "private",
      ownerSubjectId: f.ada.subjectId,
      webhookUrl: null,
    });
    expect((await ready()).map((entry) => entry.kind)).toEqual(["workspace"]);
    expect((await f.json(await f.createSource(f.ada.headers))).source.id).toBe(sourceId);
    const shared_ = await f.app.request(`${f.sources}/${sourceId}`, {
      method: "PATCH",
      headers: f.ada.headers,
      body: JSON.stringify({ visibility: "workspace" }),
    });
    expect(shared_.status).toBe(422);
    expect(await shared_.text()).toContain("your own direct messages");

    const channel = f.direct(f.ada.slackUserId, "U_GRACE");
    expect(await f.say(channel, "U_GRACE", "For Ada only", { seenBy: f.ada.slackUserId })).toBe(
      200,
    );
    const [event] = await f.events(f.ada, sourceId);
    const deliveries = (
      await f.json(
        await f.app.request(`${f.sources}/${sourceId}/deliveries`, { headers: f.ada.headers }),
      )
    ).deliveries as Array<Record<string, any>>;
    expect(deliveries).toHaveLength(1);
    // Not another member, an admin or the organization's own key.
    for (const headers of [admin.headers, f.service]) {
      const list = await f.json(await f.app.request(f.sources, { headers }));
      expect(JSON.stringify(list)).not.toContain(sourceId);
      for (const path of [
        sourceId,
        `${sourceId}/events`,
        `${sourceId}/deliveries`,
        `${sourceId}/event-types`,
        `${sourceId}/deliveries/${deliveries[0]!.id}`,
        `${sourceId}/events/${event!.id}`,
      ]) {
        const response = await f.app.request(`${f.sources}/${path}`, { headers });
        expect([path, response.status]).toEqual([path, 404]);
      }
      const replay = await f.app.request(
        `${f.sources}/${sourceId}/deliveries/${deliveries[0]!.id}/replay`,
        { method: "POST", headers },
      );
      expect(replay.status).toBe(404);
    }
    expect((await f.createAutomation(admin, sourceId)).status).toBe(422);
    // An agent working for someone else can't find it either; the owner's can.
    const tool = async (subjectId: string, args: Record<string, unknown>) => {
      const server = buildOpenGeniMcpServer(f.dependencies as unknown as ApiRouteDeps, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        subjectId,
        permissions: ["scheduled_tasks:manage", "scheduled_tasks:run", "workspace:admin"],
        metadata: {},
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "slack-direct-messages-test", version: "1" });
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const result = await client.callTool({ name: "event_sources_list", arguments: args });
      await Promise.all([client.close(), server.close()]);
      return JSON.stringify(result);
    };
    expect(await tool(f.ada.subjectId, {})).toContain(sourceId);
    expect(await tool(admin.subjectId, {})).not.toContain(sourceId);
    expect(await tool(admin.subjectId, { sourceId })).toContain('"isError":true');

    // The owner can run a stored message again.
    const replay = await f.app.request(
      `${f.sources}/${sourceId}/deliveries/${deliveries[0]!.id}/replay`,
      { method: "POST", headers: f.ada.headers },
    );
    expect(replay.status).toBe(201);
    expect((await f.json(replay)).delivery.eventIds).toHaveLength(1);
  }, 90_000);

  test("a lost connection or missing permission blocks the automation with what to do, until it works again", async () => {
    const f = await fixture();
    const { sourceId, taskId } = await f.listen(f.ada);
    const channel = f.direct(f.ada.slackUserId, "U_GRACE");
    const receive = async (text: string) =>
      await f.say(channel, "U_GRACE", text, { seenBy: f.ada.slackUserId });
    await f.pump();
    expect(await f.trigger(f.ada, taskId)).toMatchObject({ status: "active" });

    f.slack.fail(f.ada.slackUserId, "token_revoked");
    await f.pump();
    expect(await f.trigger(f.ada, taskId)).toMatchObject({
      status: "blocked",
      statusReasonCode: "reconnect",
      statusReason: "Reconnect Slack to keep your direct messages coming",
    });
    f.slack.fail(f.ada.slackUserId, null);
    await f.pump();
    expect(await f.trigger(f.ada, taskId)).toMatchObject({ status: "active", statusReason: null });

    const revoke = async () =>
      await shared.admin`update connections set status = 'revoked'
        where workspace_id = ${f.workspaceId} and subject_id = ${f.ada.subjectId}`;
    // Disconnected: nothing is stored, and Slack isn't asked to send it again.
    await revoke();
    expect(await receive("While disconnected")).toBe(200);
    expect(await f.stored()).toEqual({ deliveries: 0, events: 0 });
    await f.pump();
    expect(await f.trigger(f.ada, taskId)).toMatchObject({
      status: "blocked",
      statusReasonCode: "reconnect",
    });

    // Connected again without access to direct messages.
    await f.connect(f.ada, ["users:read", "channels:read"]);
    await f.pump();
    expect(await f.trigger(f.ada, taskId)).toMatchObject({
      status: "blocked",
      statusReasonCode: "missing_permission",
      statusReason:
        "Slack doesn't let Opengeni read your direct messages. Reconnect Slack and allow it.",
    });
    expect(await receive("Without permission")).toBe(200);
    expect(await f.stored()).toEqual({ deliveries: 0, events: 0 });

    // Connected again with it: a new connection of the same Slack account.
    await revoke();
    await f.connect(f.ada);
    expect(await receive("After reconnecting")).toBe(200);
    await f.pump();
    expect(await f.trigger(f.ada, taskId)).toMatchObject({ status: "active", statusReason: null });
    expect((await f.events(f.ada, sourceId)).map((event) => event.data.text)).toEqual([
      "After reconnecting",
    ]);
  }, 90_000);

  test("someone who left the workspace gets no more events, even with their automation on", async () => {
    const f = await fixture();
    const { taskId } = await f.listen(f.ada);
    const channel = f.direct(f.ada.slackUserId, "U_GRACE");
    const removed = await f.app.request(
      `/v1/workspaces/${f.workspaceId}/members/${encodeURIComponent(f.ada.subjectId)}`,
      { method: "DELETE", headers: f.service },
    );
    expect(removed.status, await removed.clone().text()).toBeLessThan(300);
    await shared.admin`update scheduled_tasks set status = 'active' where id = ${taskId}`;
    expect(await f.say(channel, "U_GRACE", "Too late", { seenBy: f.ada.slackUserId })).toBe(200);
    expect(await f.stored()).toEqual({ deliveries: 0, events: 0 });
  }, 90_000);

  test("without the bot in the Slack workspace, direct messages still reach their owner", async () => {
    const f = await fixture({ withoutBot: true });
    const channel = f.direct(f.ada.slackUserId, "U_GRACE");
    // Nobody listens: refused as before.
    expect(await f.say(channel, "U_GRACE", "Early", { seenBy: f.ada.slackUserId })).toBe(403);
    const { sourceId } = await f.listen(f.ada);
    expect(await f.say(channel, "U_GRACE", "Hello", { seenBy: f.ada.slackUserId })).toBe(200);
    expect(await f.events(f.ada, sourceId)).toHaveLength(1);
  }, 90_000);
});
