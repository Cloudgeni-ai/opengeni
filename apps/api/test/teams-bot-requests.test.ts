import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { App } from "@microsoft/teams.apps";
import type { ApiRouteDeps } from "@opengeni/core";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { sendTyping } from "../src/integrations/teams-bot/activity";
import {
  confirmTeamsSetup,
  replyToUnconnectedTeamsTenant,
  sendTeamsOnboarding,
} from "../src/integrations/teams-bot/onboarding";
import { send, sendTeamsReply } from "../src/integrations/teams-bot/replies";
import { registerTeamsBotRoutes } from "../src/integrations/teams-bot/routes";
import { type TeamsMessage, normalizeTeamsMessage } from "../src/integrations/teams-protocol";

const tenant = "10000000-0000-4000-8000-000000000001";
const person = "10000000-0000-4000-8000-000000000002";
const jwt = (header: object, claims: object) =>
  [header, claims].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
const inFiveMinutes = () => Math.floor(Date.now() / 1000) + 300;
const TOKEN = `${jwt({ alg: "none" }, { made: "up", exp: inFiveMinutes() })}.`;
const SERVICE = "https://smba.trafficmanager.net/emea/";
const ADAPTIVE_CARD = "application/vnd.microsoft.card.adaptive";

type Sent = { method: string; url: string; authorization: string | null; body: unknown };

/** The real Teams SDK with a made-up bot token, and no route of its own. */
function sdk(): App {
  return new App({
    clientId: person,
    tenantId: tenant,
    token: async () => TOKEN,
    client: { timeout: 5_000 },
    httpServerAdapter: { registerRoute() {} },
  });
}

/** Records every request the SDK would put on the network, and answers it. */
function recorded(): { app: App; sent: Sent[] } {
  const app = sdk();
  const sent: Sent[] = [];
  app.api.http.use({
    request: ({ config }) => {
      config.adapter = async (request) => {
        const authorization = request.headers.get("Authorization");
        sent.push({
          method: String(request.method).toUpperCase(),
          url: `${request.baseURL ?? ""}${request.url}`,
          authorization: authorization ? String(authorization) : null,
          body: typeof request.data === "string" ? JSON.parse(request.data) : request.data,
        });
        return {
          data: { id: "sent-1" },
          status: 201,
          statusText: "Created",
          headers: {},
          config: request,
        };
      };
      return config;
    },
  });
  return { app, sent };
}

function received(
  conversation: { id: string; conversationType: string },
  extra: Record<string, unknown> = {},
): TeamsMessage {
  const message = normalizeTeamsMessage({
    type: "message",
    id: "1700000000001",
    timestamp: "2026-12-25T10:00:00Z",
    channelId: "msteams",
    serviceUrl: SERVICE,
    from: { id: "29:person", aadObjectId: person },
    recipient: { id: "28:bot" },
    conversation: { ...conversation, tenantId: tenant },
    channelData: { tenant: { id: tenant }, channel: { id: "19:team@thread.tacv2" } },
    entities: [{ type: "mention", mentioned: { id: "28:bot" }, text: "<at>Opengeni</at>" }],
    text: "<at>Opengeni</at> help me plan",
    ...extra,
  });
  if (!message) throw new Error("fixture refused");
  return message;
}

const personal = () => received({ id: "a:personal", conversationType: "personal" });
const activities = (conversation: string) =>
  `https://smba.trafficmanager.net/emea/v3/conversations/${conversation}/activities`;

// Where each kind of chat shows a reply. A thread exists only in a channel.
const places: {
  place: string;
  message: () => TeamsMessage;
  url: string;
  thread: { replyToId?: string };
}[] = [
  { place: "a personal chat", message: personal, url: activities("a:personal"), thread: {} },
  {
    place: "a group chat",
    message: () => received({ id: "19:group@thread.v2", conversationType: "groupChat" }),
    url: activities("19:group@thread.v2"),
    thread: {},
  },
  {
    place: "a new channel post",
    message: () => received({ id: "19:team@thread.tacv2", conversationType: "channel" }),
    url: activities("19:team@thread.tacv2;messageid=1700000000001"),
    thread: { replyToId: "1700000000001" },
  },
  {
    place: "a reply in a channel thread",
    message: () =>
      received({
        id: "19:team@thread.tacv2;messageid=1690000000000",
        conversationType: "channel",
      }),
    url: activities("19:team@thread.tacv2;messageid=1690000000000"),
    thread: { replyToId: "1690000000000" },
  },
];

describe("where Teams messages go", () => {
  // Exact requests: a placement the SDK adds, moves or drops fails here.
  for (const { place, message, url, thread } of places) {
    const request = (body: object): Sent => ({
      method: "POST",
      url,
      authorization: `Bearer ${TOKEN}`,
      body: { ...body, ...thread },
    });

    test(`an agent reply and a notice stay in ${place}`, async () => {
      const { app, sent } = recorded();
      const m = message();
      expect(await send(app, m, "First part", { ai: true })).toBe("sent-1");
      await send(app, m, "Second part");
      await send(app, m, "Approve this", { link: { title: "Open", url: "https://example.com/" } });
      expect(sent).toHaveLength(3);
      expect(sent[0]).toEqual(
        request({
          type: "message",
          text: "First part",
          textFormat: "markdown",
          entities: [
            {
              type: "https://schema.org/Message",
              "@type": "Message",
              "@context": "https://schema.org",
              "@id": "",
              additionalType: ["AIGeneratedContent"],
            },
          ],
          channelData: { feedbackLoop: { type: "default" } },
        }),
      );
      expect(sent[1]).toEqual(
        request({ type: "message", text: "Second part", textFormat: "markdown" }),
      );
      expect(sent[2]).toEqual(
        request({
          type: "message",
          summary: "Approve this",
          attachments: [{ contentType: ADAPTIVE_CARD, content: expect.any(Object) }],
        }),
      );
    });

    test(`a command's answer and the typing indicator stay in ${place}`, async () => {
      const { app, sent } = recorded();
      const m = message();
      await sendTyping(app, m);
      await sendTeamsReply(app, m, {
        text: "Help",
        action: { kind: "command", title: "Status", command: "status" },
      });
      expect(sent).toEqual([
        request({ type: "typing" }),
        request({
          type: "message",
          text: "Help",
          textFormat: "markdown",
          attachments: [{ contentType: ADAPTIVE_CARD, content: expect.any(Object) }],
        }),
      ]);
    });
  }

  test("setup, linking and welcome messages stay in the personal chat", async () => {
    const { app, sent } = recorded();
    const m = personal();
    await sendTeamsOnboarding(app, m, "link", "https://example.com/link");
    await confirmTeamsSetup(app, { id: m.conversationId, serviceUrl: m.serviceUrl });
    const budget = { reserve: async () => ({ release: async () => {} }) };
    const outcome = await replyToUnconnectedTeamsTenant(
      { settings: configured() } as unknown as ApiRouteDeps,
      app,
      m,
      "install",
      {
        connect: budget,
        installWelcome: budget,
        reminder: budget,
        unavailableNotice: budget,
        sharedNotice: budget,
      } as never,
    );
    expect(outcome).toBe("connect_link_sent");
    expect(sent).toHaveLength(3);
    for (const request of sent) {
      expect(request.method).toBe("POST");
      expect(request.url).toBe(activities("a:personal"));
      expect(request.body).not.toHaveProperty("replyToId");
    }
  });
});

function configured() {
  return testSettings({
    teamsBotClientId: person,
    teamsBotClientSecret: "fake-client-secret",
    teamsBotTenantId: tenant,
    integrationsStateSecret: "fake-signing-secret",
    teamsBotAllowedTenantIds: [tenant],
    teamsBotSelfServeSetupEnabled: true,
    webBaseUrl: "https://app.example.com",
  });
}

describe("where the bot's token goes", () => {
  const servers: { stop(force?: boolean): unknown }[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.stop(true);
  });

  test("only to a Teams service address", async () => {
    const { app, sent } = recorded();
    for (const serviceUrl of [
      "https://example.com/",
      "http://smba.trafficmanager.net/emea/",
      "https://smba.trafficmanager.net.example.com/",
      "https://smba.trafficmanager.net:8443/",
      "https://user@smba.trafficmanager.net/",
      "https://trafficmanager.net/",
    ]) {
      const m = { ...personal(), serviceUrl };
      const attempts = [
        send(app, m, "text"),
        sendTeamsReply(app, m, { text: "text" }),
        sendTeamsOnboarding(app, m, "link", "https://example.com/link"),
        sendTyping(app, m),
      ];
      for (const attempt of attempts)
        await expect(attempt).rejects.toThrow("teams_service_url_rejected");
    }
    expect(sent).toEqual([]);
    await send(app, personal(), "text");
    expect(sent.map((request) => new URL(request.url).host)).toEqual(["smba.trafficmanager.net"]);
  });

  test("not along with a redirect to another address", async () => {
    const seen: { at: string; authorization: string | null }[] = [];
    const elsewhere = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        seen.push({ at: "elsewhere", authorization: request.headers.get("authorization") });
        return Response.json({ id: "redirected" });
      },
    });
    const service = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        seen.push({ at: "service", authorization: request.headers.get("authorization") });
        return Response.redirect(`http://localhost:${elsewhere.port}/`, 307);
      },
    });
    servers.push(elsewhere, service);
    // Straight to the SDK: our own address check allows no local server.
    await sdk()
      .api.fromServiceUrl({ serviceUrl: `http://127.0.0.1:${service.port}` })
      .conversations.createActivity("a:personal", { type: "message", text: "text" })
      .catch(() => {
        // Refusing the redirect is as good as following it without the token.
      });
    expect(seen[0]).toEqual({ at: "service", authorization: `Bearer ${TOKEN}` });
    expect(seen.slice(1).map((request) => request.authorization)).not.toContain(`Bearer ${TOKEN}`);
  });
});

describe("which token issuer reaches the Teams SDK", () => {
  async function post(issuer: unknown): Promise<{ status: number; body: string; sdk: number }> {
    const initialize = spyOn(App.prototype, "initialize").mockImplementation(async () => {
      throw new Error("the SDK was reached");
    });
    try {
      const claims = { iss: issuer, aud: person, tid: tenant, exp: inFiveMinutes() };
      const token = `${jwt({ alg: "RS256", kid: "made-up" }, claims)}.c2lnbmF0dXJl`;
      const app = new Hono();
      app.onError((error, c) => c.text(error.message, 500));
      registerTeamsBotRoutes(app, { settings: configured() } as unknown as ApiRouteDeps);
      const response = await app.request("/v1/integrations/teams/messages", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: "{}",
      });
      return {
        status: response.status,
        body: await response.text(),
        sdk: initialize.mock.calls.length,
      };
    } finally {
      initialize.mockRestore();
    }
  }

  test.each([
    `https://login.microsoftonline.com/${tenant}/v2.0`,
    `https://sts.windows.net/${tenant}/`,
    "https://api.botframework.com/",
    "https://API.botframework.com",
    "http://api.botframework.com",
    "https://api.botframework.com.example.com",
    "https://api.botframework.us",
    "",
    null,
    undefined,
    [["https://api.botframework.com"]],
  ])("refuses issuer %p before the SDK", async (issuer) => {
    expect(await post(issuer)).toEqual({
      status: 401,
      body: JSON.stringify({ error: "Invalid Connector token" }),
      sdk: 0,
    });
  });

  test("hands only the Teams Connector issuer to the SDK", async () => {
    expect(await post("https://api.botframework.com")).toEqual({
      status: 500,
      body: "the SDK was reached",
      sdk: 1,
    });
  });
});
