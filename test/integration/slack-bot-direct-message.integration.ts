// Slack bot direct messages end to end: real PostgreSQL and NATS, the API
// served over HTTP, a fake Slack Web API served over HTTP, a chat started by a
// workspace API key (no person behind the turn), and the worker's real turn
// activity with a scripted model calling the first-party MCP tools.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import postgres from "postgres";
import type { AgentOutputItem } from "@openai/agents";
import type { Settings } from "@opengeni/config";
import { sha256Hex } from "@opengeni/contracts/values";
import {
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  OPENGENI_SLACK_BOT_REQUESTED_SCOPES,
  signDelegatedAccessToken,
} from "@opengeni/contracts";
import {
  createApiKey,
  createDb,
  createWorkspace,
  grantWorkspaceAccess,
  listSessionEvents,
} from "@opengeni/db";
import { createNatsEventBus, type EventBus } from "@opengeni/events";
import { createProductionAgentRuntime } from "@opengeni/runtime";
import {
  ScriptedModel,
  functionCall,
  type ScriptedModelStep,
} from "@opengeni/testing/scripted-model";
import { startTestServices, type TestServices } from "@opengeni/testing/compose";
import { testSettings } from "@opengeni/testing/settings";
import { createActivityTestHarness as createWorkerActivities } from "../../apps/worker/src/activities";
import { createApp, type SessionWorkflowClient } from "../../apps/api/src/app";
import type { ApiRouteDeps } from "@opengeni/core";
import { drainSlackInteractionsOnce } from "../../apps/api/src/integrations/slack-interactions/pump";
import { slackBotDirectMessageOperationId } from "../../apps/api/src/integrations/slack-bot/posting";
import { saveSlackBotUserLink } from "../../packages/db/test/helpers/slack-rows";

const noopWorkflowClient: SessionWorkflowClient = {
  signalUserMessage: async () => undefined,
  wakeSessionWorkflow: async () => undefined,
  requestSessionWorkflowWakeDispatch: async () => undefined,
  signalApprovalDecision: async () => undefined,
  signalSessionControl: async () => undefined,
  syncScheduledTask: async () => undefined,
  deleteScheduledTaskSchedule: async () => undefined,
  triggerScheduledTask: async () => undefined,
};

const TEAM = "T0E2ETEAM";
const BOT_USER = "U0E2EBOT1";
const MEMBER = "U0E2EMEMB";
const EXTERNAL = "U0E2EXTRN";
const DIRECT = "D0E2EDIRC";
const SIGNING = "slack-dm-e2e-signing-material";
const DELEGATION = "slack-dm-e2e-delegation";

type Post = { channel: string; clientMessageId: string; text: string; ts: string };

/** A scripted Slack Web API over HTTP: what the bot is allowed to see and do. */
function startFakeSlack() {
  const calls: string[] = [];
  const posts: Post[] = [];
  const person = (id: string, teamId: string) => ({
    id,
    team_id: teamId,
    is_bot: false,
    deleted: false,
    profile: { display_name: id, team: teamId },
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const method = url.pathname.replace(/^\/api\//, "");
      const params = new URLSearchParams(await request.text());
      calls.push(method);
      switch (method) {
        case "oauth.v2.access":
          return Response.json({
            ok: true,
            access_token: ["xoxb", "e2e", "not-a-real-credential"].join("-"),
            app_id: "A0E2EAPP1",
          });
        case "auth.test":
          return Response.json(
            { ok: true, team_id: TEAM, team: "E2E", user_id: BOT_USER, bot_id: "B0E2EBOT1" },
            { headers: { "x-oauth-scopes": params.get("__scopes") ?? scopes() } },
          );
        case "users.info": {
          const id = params.get("user") ?? "";
          if (id === MEMBER) return Response.json({ ok: true, user: person(MEMBER, TEAM) });
          if (id === EXTERNAL) {
            return Response.json({ ok: true, user: person(EXTERNAL, "T0ELSEWHR") });
          }
          return Response.json({
            ok: true,
            user: {
              id: BOT_USER,
              team_id: TEAM,
              is_bot: true,
              deleted: false,
              profile: { display_name: "Opengeni", real_name: "Opengeni", api_app_id: "A0E2EAPP1" },
            },
          });
        }
        case "conversations.open":
          return Response.json({ ok: true, channel: { id: DIRECT } });
        case "conversations.info": {
          const channel = params.get("channel") ?? "";
          // Slack names conversations, not people, here.
          if (/^[UW]/.test(channel))
            return Response.json({ ok: false, error: "channel_not_found" });
          return Response.json({
            ok: true,
            channel: {
              id: channel,
              is_im: channel.startsWith("D"),
              is_member: true,
              user: MEMBER,
              is_archived: false,
              is_shared: false,
              is_ext_shared: false,
              is_org_shared: false,
            },
          });
        }
        case "conversations.history":
        case "conversations.replies": {
          const channel = params.get("channel") ?? "";
          return Response.json({
            ok: true,
            messages: posts
              .filter((post) => post.channel === channel)
              .map((post) => ({
                ts: post.ts,
                bot_id: "B0E2EBOT1",
                text: post.text,
                client_msg_id: post.clientMessageId,
              })),
            response_metadata: { next_cursor: "" },
          });
        }
        case "chat.postMessage": {
          const post = {
            channel: params.get("channel") ?? "",
            clientMessageId: params.get("client_msg_id") ?? "",
            text: params.get("text") ?? "",
            ts: `17650000${posts.length + 10}.000100`,
          };
          posts.push(post);
          return Response.json({ ok: true, channel: post.channel, ts: post.ts });
        }
        default:
          return Response.json({ ok: false, error: "unknown_method" });
      }
    },
  });
  let scopeList = "";
  const scopes = () => scopeList;
  let postsSeen = 0;
  /** Forwards Slack Web API calls to the fake; the first post's response is lost after commit. */
  const slackFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const original = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const target = new URL(original.pathname + original.search, `http://127.0.0.1:${server.port}`);
    const response = await fetch(target, init);
    if (original.pathname === "/api/chat.postMessage" && postsSeen++ === 0) {
      throw new Error("Slack response lost after the post was committed");
    }
    return response;
  }) as typeof globalThis.fetch;
  return {
    calls,
    posts,
    slackFetch,
    setScopes: (list: readonly string[]) => {
      scopeList = list.join(",");
    },
    stop: () => server.stop(true),
  };
}

describe("Slack bot direct messages end to end", () => {
  let services: TestServices;
  let dbClient: ReturnType<typeof createDb>;
  let admin: ReturnType<typeof postgres>;
  let bus: EventBus;
  let settings: Settings;
  let server: ReturnType<typeof Bun.serve>;
  let slack: ReturnType<typeof startFakeSlack>;
  let accountId: string;
  let workspaceId: string;
  let apiKey: string;
  let routeDeps: ApiRouteDeps;

  beforeAll(async () => {
    services = await startTestServices({ temporal: false });
    await services.migrate();
    dbClient = createDb(services.runtimeDatabaseUrl);
    admin = postgres(services.databaseUrl, { max: 2 });
    bus = await createNatsEventBus(services.natsUrl);
    slack = startFakeSlack();
    const [account] = await admin<{ id: string }[]>`
      insert into managed_accounts (name) values ('Slack DM e2e') returning id`;
    accountId = account!.id;
    workspaceId = (await createWorkspace(dbClient.db, { accountId, name: "Slack DM e2e" })).id;
    settings = testSettings({
      databaseUrl: services.runtimeDatabaseUrl,
      natsUrl: services.natsUrl,
      productAccessMode: "managed",
      delegationSecret: DELEGATION,
      sandboxBackend: "none",
      environmentsEncryptionKey: Buffer.alloc(32, 9).toString("base64"),
      publicBaseUrl: "https://app.example.test",
      webBaseUrl: "https://app.example.test",
      integrationsStateSecret: "slack-dm-e2e-state",
      slackClientId: "slack-dm-e2e-client",
      slackClientSecret: "slack-dm-e2e-secret",
      slackSigningSecret: SIGNING,
      slackAccessMode: "full",
    }) as Settings;
    const app = createApp({
      settings,
      db: dbClient.db,
      bus,
      workflowClient: noopWorkflowClient,
      slackFetch: slack.slackFetch,
    } as never);
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
    const mcpUrl = `http://127.0.0.1:${server.port}/v1/workspaces/{workspaceId}/mcp`;
    // The API and the worker share these settings: the worker reaches the
    // first-party MCP on the served API.
    Object.assign(settings, {
      opengeniMcpInternalUrl: mcpUrl,
      mcpServers: [
        {
          id: "opengeni",
          name: "Opengeni",
          url: mcpUrl,
          timeoutMs: undefined,
          cacheToolsList: false,
        },
      ],
    });
    routeDeps = {
      settings,
      db: dbClient.db,
      bus,
      slackFetch: slack.slackFetch,
      workflowClient: noopWorkflowClient,
      objectStorage: null,
    } as unknown as ApiRouteDeps;

    // A person installs the bot once, through the ordinary OAuth routes.
    const installerPermissions = [
      "connections:read",
      "connections:write",
      "capabilities:manage",
    ] as const;
    await grantWorkspaceAccess(dbClient.db, {
      accountId,
      workspaceId,
      subjectId: "user:installer",
      role: "admin",
      permissions: [...installerPermissions],
    });
    const installer = `Bearer ${await signDelegatedAccessToken(DELEGATION, {
      accountId,
      workspaceId,
      subjectId: "user:installer",
      permissions: [...installerPermissions],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 3_600,
    })}`;
    slack.setScopes(OPENGENI_SLACK_BOT_REQUESTED_SCOPES);
    const install = await fetch(
      `http://127.0.0.1:${server.port}/v1/workspaces/${workspaceId}/connections/slack-bot/install`,
      {
        method: "POST",
        headers: { authorization: installer, "content-type": "application/json" },
        body: "{}",
      },
    );
    expect(install.status).toBe(200);
    const state = new URL(
      ((await install.json()) as { authorizationUrl: string }).authorizationUrl,
    ).searchParams.get("state");
    const callback = await fetch(
      `http://127.0.0.1:${server.port}/v1/integrations/slack/callback?code=e2e&state=${encodeURIComponent(state!)}`,
      { redirect: "manual" },
    );
    console.log("[slack-dm-e2e] callback", callback.status, callback.headers.get("location"));
    expect(callback.status).toBeLessThan(400);

    // The chat is started by a workspace API key: no person is behind its turns.
    apiKey = `ogk_${crypto.randomUUID().replaceAll("-", "")}`;
    await createApiKey(dbClient.db, {
      accountId,
      workspaceId,
      name: "Nightly monitor",
      prefix: apiKey.slice(0, 14),
      keyHash: await sha256Hex(apiKey),
      permissions: ["sessions:create", "sessions:read", "connections:read"],
    });
  }, 240_000);

  afterAll(async () => {
    server?.stop(true);
    slack?.stop();
    await bus?.close();
    await dbClient?.close();
    await admin?.end();
    await services?.down();
  }, 120_000);

  function toolOutput(model: ScriptedModel, callId: string): string {
    const input = (model.requests.at(-1) as { input?: unknown })?.input;
    const items = Array.isArray(input) ? (input as Array<Record<string, unknown>>) : [];
    const item = items.find(
      (candidate) => candidate.type === "function_call_result" && candidate.callId === callId,
    );
    return JSON.stringify(item?.output ?? null);
  }

  test("an automated chat DMs a person once, refuses an outsider, and their reply reaches the chat", async () => {
    const created = await fetch(
      `http://127.0.0.1:${server.port}/v1/workspaces/${workspaceId}/sessions`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          initialMessage: "Tell the on-call engineer the nightly import failed.",
          model: "scripted-model",
          tools: [{ kind: "mcp", id: "opengeni" }],
          // Reading the person's reply thread back is an explicit choice.
          firstPartyMcpTools: [...DEFAULT_FIRST_PARTY_MCP_TOOLS, "slack_bot_thread_replies"],
        }),
      },
    );
    const createdBody = (await created.json()) as { id: string };
    expect({ status: created.status, body: createdBody }).toMatchObject({ status: 202 });
    const sessionId = createdBody.id;

    let messageId = "";
    const steps: ScriptedModelStep[] = [
      {
        output: [
          functionCall(
            "opengeni__slack_bot_prepare_message",
            { channelId: EXTERNAL, text: "The nightly import failed." },
            "prepare-outsider",
          ),
        ],
      },
      {
        output: [
          functionCall(
            "opengeni__slack_bot_prepare_message",
            { channelId: MEMBER, text: "The nightly import failed." },
            "prepare-member",
          ),
        ],
      },
    ];
    const model = new ScriptedModel(steps);
    // Later steps use the server-issued messageId the model just saw.
    const send = (callId: string): ScriptedModelStep => {
      if (!messageId) {
        messageId =
          /messageId[^0-9a-f]*([0-9a-f]{8}-[0-9a-f-]{27})/.exec(
            toolOutput(model, "prepare-member"),
          )?.[1] ?? "";
      }
      return {
        output: [
          functionCall("opengeni__slack_bot_send_prepared_message", { messageId }, callId),
        ] as AgentOutputItem[],
      };
    };
    Object.defineProperty(steps, 2, { get: () => send("send-1"), enumerable: true });
    Object.defineProperty(steps, 3, { get: () => send("send-2"), enumerable: true });
    Object.defineProperty(steps, 4, { get: () => send("send-3"), enumerable: true });
    steps[5] = { outputText: "Told them." };

    const runtime = createProductionAgentRuntime({ model });
    runtime.generateSessionTitle = async () => ({ title: null, usage: null });
    const activities = createWorkerActivities({ settings, db: dbClient.db, bus, runtime });
    const result = await activities.runAgentTurn({
      attemptId: crypto.randomUUID(),
      accountId,
      workspaceId,
      sessionId,
      trigger: { kind: "next" },
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
    });
    const events = await listSessionEvents(dbClient.db, workspaceId, sessionId, 0, 500);
    // The chat's own record of each tool call, as the person would see it.
    for (const event of events.filter((candidate) => candidate.type === "agent.toolCall.output")) {
      console.log(`[slack-dm-e2e] ${JSON.stringify(event.payload).slice(0, 600)}`);
    }
    console.log(`[slack-dm-e2e] Slack Web API calls: ${slack.calls.join(", ")}`);
    expect(result.status).toBe("idle");
    expect(model.calls).toBe(6);

    // The outsider is refused. Preparing never opens a conversation: only the
    // first send and its retry open the member's DM; the replay reads the ledger.
    expect(toolOutput(model, "prepare-outsider")).toContain(
      "is not a member of this Slack workspace",
    );
    expect(slack.calls.filter((method) => method === "conversations.open")).toHaveLength(2);
    // The member's DM: one post, linked to the sending chat.
    expect(messageId).toMatch(/^[0-9a-f-]{36}$/);
    expect(slack.posts).toEqual([
      {
        channel: DIRECT,
        clientMessageId: slackBotDirectMessageOperationId(messageId),
        text: `The nightly import failed.\n\n<https://app.example.test/workspaces/${workspaceId}/sessions/${sessionId}|Open in Opengeni>`,
        ts: expect.any(String),
      },
    ]);
    expect(slack.calls.filter((method) => method === "chat.postMessage")).toHaveLength(1);
    // The lost first response, the retry that finds the post, and the replay.
    expect(toolOutput(model, "send-3")).toContain("alreadySent");
    // The DM's own conversation id never reaches the model.
    for (const callId of ["prepare-member", "send-1", "send-2", "send-3"]) {
      expect(toolOutput(model, callId)).not.toContain(DIRECT);
    }
    expect(toolOutput(model, "prepare-member")).toContain(MEMBER);

    // The person replies in the DM's thread. They are a linked workspace
    // member, so the reply reaches the chat that sent the DM as a new message;
    // nothing new is posted or started. Reading the thread back below needs
    // this person to be allowed to view connections.
    await grantWorkspaceAccess(dbClient.db, {
      accountId,
      workspaceId,
      subjectId: "user:on-call",
      permissions: ["sessions:create", "sessions:read", "sessions:control", "connections:read"],
    });
    const [botConnection] = await admin<{ id: string }[]>`
      select id from connections
      where workspace_id = ${workspaceId} and provider_domain = 'slack.com'
      order by created_at desc limit 1`;
    await saveSlackBotUserLink(dbClient.db, {
      accountId,
      workspaceId,
      connectionId: botConnection!.id,
      slackTeamId: TEAM,
      slackUserId: MEMBER,
      subjectId: "user:on-call",
      linkedBySubjectId: "user:on-call",
    });
    const sessionsBefore = await admin<{ count: number }[]>`
      select count(*)::int as count from sessions where workspace_id = ${workspaceId}`;
    const body = JSON.stringify({
      type: "event_callback",
      team_id: TEAM,
      event_id: `Ev${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
      event: {
        type: "message",
        channel: DIRECT,
        channel_type: "im",
        user: MEMBER,
        text: "On it, which import?",
        ts: "1765009999.000200",
        thread_ts: slack.posts[0]!.ts,
        team: TEAM,
      },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = `v0=${createHmac("sha256", SIGNING).update(`v0:${timestamp}:${body}`).digest("hex")}`;
    const reply = await fetch(`http://127.0.0.1:${server.port}/v1/integrations/slack/events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": String(timestamp),
        "x-slack-signature": signature,
      },
      body,
    });
    expect(reply.status).toBe(200);
    const [inbox] = await admin<{ count: number }[]>`
      select count(*)::int as count from slack_interaction_inbox where slack_channel_id = ${DIRECT}`;
    console.log("[slack-dm-e2e] reply inbox rows", inbox!.count);
    // The reply is accepted and processed, not dropped at intake.
    expect(inbox!.count).toBeGreaterThanOrEqual(1);
    let drained = 0;
    while (drained < 10 && (await drainSlackInteractionsOnce(routeDeps))) drained += 1;
    console.log("[slack-dm-e2e] drained", drained);
    expect(drained).toBeGreaterThan(0);
    const sessionsAfter = await admin<{ count: number }[]>`
      select count(*)::int as count from sessions where workspace_id = ${workspaceId}`;
    expect(sessionsAfter[0]!.count).toBe(sessionsBefore[0]!.count);
    const replies = (await listSessionEvents(dbClient.db, workspaceId, sessionId, 0, 500)).filter(
      (event) =>
        event.type === "user.message" &&
        (event.payload as { text?: string }).text === "On it, which import?",
    );
    console.log(`[slack-dm-e2e] reply in chat: ${JSON.stringify(replies[0]?.payload ?? null)}`);
    expect(replies).toHaveLength(1);
    const replyContext = (replies[0]!.payload as { modelContext?: string }).modelContext ?? "";
    expect(replyContext).toContain(MEMBER);
    expect(replyContext).toContain(slack.posts[0]!.ts);
    expect(replyContext).not.toContain(DIRECT);
    expect(slack.posts).toHaveLength(1);

    // The chat reads the thread back by the person's id, as it knows them;
    // the result names the person and never the DM's conversation id.
    const readModel = new ScriptedModel([
      {
        output: [
          functionCall(
            "opengeni__slack_bot_thread_replies",
            { channelId: MEMBER, threadTimestamp: slack.posts[0]!.ts },
            "read-thread",
          ),
        ],
      },
      { outputText: "They asked which import." },
    ]);
    const readRuntime = createProductionAgentRuntime({ model: readModel });
    readRuntime.generateSessionTitle = async () => ({ title: null, usage: null });
    const readTurn = await createWorkerActivities({
      settings,
      db: dbClient.db,
      bus,
      runtime: readRuntime,
    }).runAgentTurn({
      attemptId: crypto.randomUUID(),
      accountId,
      workspaceId,
      sessionId,
      trigger: { kind: "next" },
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
    });
    const thread = toolOutput(readModel, "read-thread");
    console.log(`[slack-dm-e2e] thread read back: ${thread.slice(0, 600)}`);
    expect(readTurn.status).toBe("idle");
    expect(readModel.calls).toBe(2);
    expect(thread).toContain(MEMBER);
    expect(thread).toContain("The nightly import failed.");
    expect(thread).not.toContain(DIRECT);
    expect(slack.calls).toContain("conversations.replies");
  }, 240_000);
});
