import { describe, expect, test } from "bun:test";
import { realtimeModelCapabilities } from "@opengeni/config";
import { AZURE_LIVE_MODEL_ID } from "../src/azure-live";
import {
  azureLiveEndpointProfile,
  createGptLiveWebrtcSession,
  openAiLiveEndpointProfile,
} from "../src/gpt-live";
import {
  gptLiveConnectionsUrl,
  gptLiveSessionFingerprint,
  INSTANT_CONNECT_RATE_LIMIT,
  instantConnectTicketCodec,
  prepareGptLiveConnection,
  prepareInstantConnectTicket,
  observeInstantConnect,
  redeemInstantConnectTicket,
  type InstantConnectBinding,
} from "../src/gpt-live-instant-connect";
import { createConnectionRateLimiter } from "../src/mcp/connection-rate-limit";

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);

const profile = (region: "us" | "eu" = "us") =>
  openAiLiveEndpointProfile({
    apiKey: "sk-synthetic",
    region,
    model: "gpt-live-1.2",
    capabilities: realtimeModelCapabilities("opengeni-openai/gpt-live-1.2"),
  });

const binding: InstantConnectBinding = {
  accountId: "account-1",
  workspaceId: "workspace-1",
  sessionId: "session-1",
  subjectId: "user-1",
  model: "opengeni-openai/gpt-live-1.2",
  url: "https://api.openai.com/v1/live/sessions",
};

const session = { model: "gpt-live-1.2", instructions: "Be brief." };

function recordingFetch(
  respond: (url: string) => Response = () =>
    Response.json(
      { id: "conn_1", expires_at: NOW / 1000 + 18_000, transport: { sdp: "prepared answer" } },
      { status: 201 },
    ),
) {
  const requests: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: String(url),
      method: init?.method ?? "GET",
      body: JSON.parse(String(init?.body)),
    });
    return respond(String(url));
  }) as typeof fetch;
  return { requests, fetch: impl };
}

describe("Instant Connect routes", () => {
  test("only the OpenAI API's default host prepares connections", () => {
    expect(gptLiveConnectionsUrl(profile("us"))).toBe("https://api.openai.com/v1/live/connections");
    expect(gptLiveConnectionsUrl(profile("eu"))).toBeNull();
    expect(profile("eu").capabilities.preNegotiatedDataChannel).toBe(false);
    const azure = azureLiveEndpointProfile({
      endpoint: "https://voice.example.test",
      apiKey: "k",
      deployment: "d",
      capabilities: realtimeModelCapabilities(AZURE_LIVE_MODEL_ID),
    });
    expect(gptLiveConnectionsUrl(azure)).toBeNull();
  });

  test("a pre-negotiated channel id goes in the body, and only where the route takes one", async () => {
    const recorded = recordingFetch(() =>
      Response.json({ session: { id: "s" }, transport: { sdp: "answer" } }),
    );
    await createGptLiveWebrtcSession({
      profile: profile("us"),
      session,
      sdp: "offer",
      dataChannelId: 4,
      fetch: recorded.fetch,
    });
    expect(recorded.requests[0]?.url).toBe("https://api.openai.com/v1/live/sessions");
    expect(recorded.requests[0]?.body.transport).toEqual({ type: "webrtc", sdp: "offer", dcid: 4 });
    for (const other of [
      profile("eu"),
      azureLiveEndpointProfile({
        endpoint: "https://voice.example.test",
        apiKey: "k",
        deployment: "d",
        capabilities: realtimeModelCapabilities(AZURE_LIVE_MODEL_ID),
      }),
    ]) {
      const error = await createGptLiveWebrtcSession({
        profile: other,
        session,
        sdp: "offer",
        dataChannelId: 4,
        fetch: recorded.fetch,
      }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ reason: "invalid_request" });
    }
    expect(recorded.requests).toHaveLength(1);
  });
});

describe("preparing a connection", () => {
  test("creates with the session for automatic startup, then refreshes by id", async () => {
    const recorded = recordingFetch();
    const created = await prepareGptLiveConnection({
      profile: profile(),
      session,
      sdp: "offer",
      dataChannelId: 4,
      fetch: recorded.fetch,
    });
    expect(created).toEqual({ id: "conn_1", expiresAt: NOW + 18_000_000, sdp: "prepared answer" });
    await prepareGptLiveConnection({
      profile: profile(),
      session,
      sdp: "offer",
      ticketId: "conn_1",
      fetch: recorded.fetch,
    });
    expect(recorded.requests.map((request) => [request.method, request.url])).toEqual([
      ["POST", "https://api.openai.com/v1/live/connections"],
      ["POST", "https://api.openai.com/v1/live/connections/conn_1"],
    ]);
    expect(recorded.requests[0]?.body).toEqual({
      session,
      transport: { type: "webrtc", sdp: "offer", dcid: 4 },
    });
  });

  test("refuses routes without Instant Connect and keeps provider errors generic", async () => {
    const recorded = recordingFetch();
    await expect(
      prepareGptLiveConnection({
        profile: profile("eu"),
        session,
        sdp: "o",
        fetch: recorded.fetch,
      }),
    ).rejects.toMatchObject({ reason: "invalid_request" });
    expect(recorded.requests).toHaveLength(0);
    const failing = recordingFetch(
      () => new Response("upstream says sk-synthetic", { status: 400 }),
    );
    const error = await prepareGptLiveConnection({
      profile: profile(),
      session,
      sdp: "o",
      fetch: failing.fetch,
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ reason: "provider_error", providerStatus: 400 });
    expect(JSON.stringify(error)).not.toContain("sk-synthetic");
    expect(String((error as Error).message)).not.toContain("sk-synthetic");
  });
});

describe("connection tickets", () => {
  const codec = instantConnectTicketCodec(["secret-a"], binding);

  async function prepared(dataChannelId?: number) {
    return prepareInstantConnectTicket({
      codec,
      profile: profile(),
      session,
      sdp: "offer",
      dataChannelId,
      fetch: recordingFetch().fetch,
    });
  }

  test("the answer is sealed: the ticket never shows it and opens only for its binding", async () => {
    const { ticket, expiresAt } = await prepared(4);
    expect(expiresAt.getTime()).toBe(NOW + 18_000_000);
    expect(ticket).not.toContain("prepared");
    expect(Buffer.from(ticket, "base64url").toString("latin1")).not.toContain("prepared answer");
    expect(codec.open(ticket)).toMatchObject({ id: "conn_1", answer: "prepared answer" });
    for (const change of [
      { subjectId: "user-2" },
      { sessionId: "session-2" },
      { workspaceId: "workspace-2" },
      { model: "opengeni-openai/gpt-live-1.1" },
    ]) {
      expect(
        instantConnectTicketCodec(["secret-a"], { ...binding, ...change }).open(ticket),
      ).toBeNull();
    }
    expect(instantConnectTicketCodec(["secret-b"], binding).open(ticket)).toBeNull();
    // A retiring secret still opens tickets sealed under it.
    expect(
      instantConnectTicketCodec(["secret-b", "secret-a"], binding).open(ticket),
    ).not.toBeNull();
    // One changed bit, wherever it is. (Writing fixed characters over the end
    // now and then writes what was already there.)
    const sealed = Buffer.from(ticket, "base64url");
    for (const index of [0, sealed.length >> 1, sealed.length - 1]) {
      const altered = Buffer.from(sealed);
      altered[index]! ^= 1;
      expect(codec.open(altered.toString("base64url"))).toBeNull();
    }
    expect(codec.open("not a ticket!")).toBeNull();
  });

  test("a refresh must be for the same offer", async () => {
    const { ticket } = await prepared();
    const recorded = recordingFetch();
    await prepareInstantConnectTicket({
      codec,
      profile: profile(),
      session,
      sdp: "offer",
      ticket,
      fetch: recorded.fetch,
    });
    expect(recorded.requests[0]?.url).toBe("https://api.openai.com/v1/live/connections/conn_1");
    await expect(
      prepareInstantConnectTicket({
        codec,
        profile: profile(),
        session,
        sdp: "another offer",
        ticket,
        fetch: recorded.fetch,
      }),
    ).rejects.toMatchObject({ reason: "invalid_request" });
    expect(recorded.requests).toHaveLength(1);
  });

  test("starting with a matching ticket makes no provider request", async () => {
    const { ticket } = await prepared(4);
    const recorded = recordingFetch();
    const answer = await redeemInstantConnectTicket({
      codec,
      ticket,
      profile: profile(),
      session: { instructions: "Be brief.", model: "gpt-live-1.2" },
      sdp: "offer",
      dataChannelId: 4,
      now: NOW + 60_000,
      fetch: recorded.fetch,
    });
    expect(answer).toEqual({ answer: "prepared answer", refreshed: false });
    expect(recorded.requests).toHaveLength(0);
  });

  test("a changed session refreshes the connection with the current session", async () => {
    const { ticket } = await prepared();
    const recorded = recordingFetch(() =>
      Response.json(
        { id: "conn_2", expires_at: NOW / 1000 + 18_000, transport: { sdp: "replacement" } },
        { status: 201 },
      ),
    );
    const current = { ...session, instructions: "The conversation moved on." };
    const answer = await redeemInstantConnectTicket({
      codec,
      ticket,
      profile: profile(),
      session: current,
      sdp: "offer",
      now: NOW,
      fetch: recorded.fetch,
    });
    expect(answer).toEqual({ answer: "replacement", refreshed: true });
    expect(recorded.requests).toHaveLength(1);
    expect(recorded.requests[0]?.url).toBe("https://api.openai.com/v1/live/connections/conn_1");
    expect(recorded.requests[0]?.body.session).toEqual(current);
    expect(gptLiveSessionFingerprint(current)).not.toBe(gptLiveSessionFingerprint(session));
  });

  test("an expiring, mismatched or unrefreshable ticket leaves the call to negotiate as usual", async () => {
    const { ticket } = await prepared(4);
    const base = { codec, ticket, profile: profile(), session, sdp: "offer", dataChannelId: 4 };
    const none = recordingFetch();
    expect(
      await redeemInstantConnectTicket({
        ...base,
        now: NOW + 18_000_000 - 10_000,
        fetch: none.fetch,
      }),
    ).toBeNull();
    expect(
      await redeemInstantConnectTicket({
        ...base,
        sdp: "another offer",
        now: NOW,
        fetch: none.fetch,
      }),
    ).toBeNull();
    expect(
      await redeemInstantConnectTicket({
        ...base,
        dataChannelId: undefined,
        now: NOW,
        fetch: none.fetch,
      }),
    ).toBeNull();
    expect(
      await redeemInstantConnectTicket({ ...base, codec: null, now: NOW, fetch: none.fetch }),
    ).toBeNull();
    expect(none.requests).toHaveLength(0);
    const gone = recordingFetch(() => new Response("gone", { status: 404 }));
    expect(
      await redeemInstantConnectTicket({
        ...base,
        session: { ...session, instructions: "changed" },
        now: NOW,
        fetch: gone.fetch,
      }),
    ).toBeNull();
    expect(gone.requests).toHaveLength(1);
  });

  test("the fingerprint ignores key order and undefined fields", () => {
    expect(gptLiveSessionFingerprint({ a: 1, b: { c: [1, 2], d: undefined } })).toBe(
      gptLiveSessionFingerprint({ b: { c: [1, 2] }, a: 1 }),
    );
    expect(gptLiveSessionFingerprint({ a: [1, 2] })).not.toBe(
      gptLiveSessionFingerprint({ a: [2, 1] }),
    );
  });

  test("ticket events are counted by event, and telemetry failures never change a call", () => {
    const counted: Array<{ name: string; labels?: Record<string, string> }> = [];
    observeInstantConnect(
      { incrementCounter: (counter) => void counted.push(counter) },
      "prepared",
    );
    observeInstantConnect(
      { incrementCounter: (counter) => void counted.push(counter) },
      "not_used",
    );
    expect(counted.map((counter) => [counter.name, counter.labels?.event])).toEqual([
      ["opengeni_realtime_connection_tickets_total", "prepared"],
      ["opengeni_realtime_connection_tickets_total", "not_used"],
    ]);
    expect(() =>
      observeInstantConnect(
        {
          incrementCounter: () => {
            throw new Error("exporter down");
          },
        },
        "used",
      ),
    ).not.toThrow();
    expect(() => observeInstantConnect(null, "used")).not.toThrow();
  });

  test("preparation allows a burst per caller, then about one every six seconds", () => {
    let at = NOW;
    const limiter = createConnectionRateLimiter({ ...INSTANT_CONNECT_RATE_LIMIT, now: () => at });
    for (let index = 0; index < INSTANT_CONNECT_RATE_LIMIT.capacity; index += 1) {
      expect(limiter.admit("account-1:user-1")).toBe(0);
    }
    expect(limiter.admit("account-1:user-1")).toBe(6);
    expect(limiter.admit("account-1:user-2")).toBe(0);
    at += 6_000;
    expect(limiter.admit("account-1:user-1")).toBe(0);
  });
});
