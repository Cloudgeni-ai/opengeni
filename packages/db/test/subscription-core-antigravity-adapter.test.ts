import { describe, expect, test } from "bun:test";
import {
  decodeSubscriptionCoreAntigravityQuota,
  antigravityVerifiedModelIds,
  subscriptionCoreAntigravityProvider,
} from "../src/subscription-core-antigravity-adapter";
import {
  AntigravityReloginRequired,
  antigravityAuthorizationUrl,
  exchangeAntigravityCode,
  refreshAntigravityTokens,
  type AntigravitySettings,
} from "../src/subscription-core-antigravity-oauth";

const settings: AntigravitySettings = {
  antigravitySubscriptionEnabled: true,
  antigravitySubscriptionModels: ["gemini-3-pro"],
  antigravityOAuthClientId: "operator-client",
  antigravityOAuthClientSecret: "operator-secret",
  antigravityOAuthRedirectUri: "https://auth.example.test/oauth-callback",
  antigravityClientVersion: "1.2.3",
  antigravityClientBuild: "1000000001",
};
const current = {
  accessToken: "token-service-2",
  refreshToken: "refresh-token",
  projectId: "shared-project",
};
const AUTH = "https://www.googleapis.com/auth/";
const ACCOUNT_SCOPE = [
  "cloud-platform",
  "userinfo.email",
  "userinfo.profile",
  "cclog",
  "experimentsandconfigs",
];

type Call = { url: string; method: string; headers: Headers; body: string };
function fixture(override: Record<number, unknown> = {}) {
  const calls: Call[] = [];
  const normal: unknown[] = [
    { access_token: "token-grant", refresh_token: "refresh-token", expires_in: 3599 },
    { access_token: "token-account", expires_in: 3599, token_type: "Bearer" },
    { access_token: "token-service-1", expires_in: 3599, token_type: "Bearer" },
    { id: "1234", email: "owner@example.test", verified_email: true },
    {},
    { cloudaicompanionProject: "shared-project", currentTier: { id: "free-tier" } },
    { access_token: "token-service-2", expires_in: 3599, token_type: "Bearer" },
    {
      cloudaicompanionProject: "shared-project",
      currentTier: { id: "free-tier" },
      paidTier: { id: "paid-tier" },
    },
    { models: { "gemini-3-pro": { model: "MODEL_PLACEHOLDER_M1" } } },
  ];
  const send = async (url: string, init: RequestInit) => {
    const index = calls.length;
    calls.push({
      url,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: String(init.body ?? ""),
    });
    return Response.json(index in override ? override[index] : normal[index]);
  };
  return { calls, send };
}

describe("operator OAuth and verified Antigravity entitlement", () => {
  test("disabled or incomplete settings cannot mint an authorization URL or exchange a code", async () => {
    let calls = 0;
    for (const override of [
      { antigravitySubscriptionEnabled: false },
      { antigravityOAuthClientId: "" },
      { antigravityOAuthClientSecret: "" },
      { antigravityOAuthRedirectUri: "" },
      { antigravityClientVersion: "" },
      { antigravityClientBuild: "not-a-number" },
      { antigravitySubscriptionModels: [] },
    ]) {
      const unavailable = { ...settings, ...override };
      expect(() => antigravityAuthorizationUrl(unavailable, "state", "challenge")).toThrow();
      await expect(
        exchangeAntigravityCode(unavailable, { code: "code", verifier: "verifier" }, async () => {
          calls++;
          return Response.json({});
        }),
      ).rejects.toThrow();
    }
    expect(calls).toBe(0);
  });

  test("the consent page asks for the one flexible-api scope, keys in the CLI's order", () => {
    const url = new URL(
      antigravityAuthorizationUrl(settings, "state-22-characters-x", "challenge"),
    );
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/auth");
    expect([...url.searchParams.keys()]).toEqual([
      "access_type",
      "client_id",
      "code_challenge",
      "code_challenge_method",
      "prompt",
      "redirect_uri",
      "response_type",
      "scope",
      "state",
    ]);
    expect(url.searchParams.get("scope")).toBe(`${AUTH}flexible-api`);
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("redirect_uri")).toBe("https://auth.example.test/oauth-callback");
  });

  test("sign-in makes the CLI's calls in its order with its tokens, headers and forms", async () => {
    const { calls, send } = fixture();
    const result = await exchangeAntigravityCode(
      settings,
      { code: "code", verifier: "verifier" },
      send,
    );
    expect(
      calls.map((call) => `${call.method} ${new URL(call.url).host}${new URL(call.url).pathname}`),
    ).toEqual([
      "POST oauth2.googleapis.com/token",
      "POST oauth2.googleapis.com/token",
      "POST oauth2.googleapis.com/token",
      "GET www.googleapis.com/oauth2/v2/userinfo",
      "GET businessaicode.googleapis.com/v1beta:fetchLicenses",
      "POST daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
      "POST oauth2.googleapis.com/token",
      "POST daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
      "POST daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
    ]);
    const form = (call: Call) => new URLSearchParams(call.body);
    // Code grant: Go's url.Values order (sorted keys), form encoding, Go's User-Agent.
    expect([...form(calls[0]!).keys()]).toEqual([
      "client_id",
      "client_secret",
      "code",
      "code_verifier",
      "grant_type",
      "redirect_uri",
    ]);
    for (const index of [0, 1, 2, 6]) {
      expect(calls[index]!.headers.get("user-agent")).toBe("Go-http-client/1.1");
      expect(calls[index]!.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    }
    // Refresh grants name their audience's scopes; the second adds the AI Code scope.
    const account = form(calls[1]!).get("scope")!.split(" ");
    const service = form(calls[2]!).get("scope")!.split(" ");
    expect([...form(calls[1]!).keys()]).toEqual([
      "client_id",
      "client_secret",
      "grant_type",
      "refresh_token",
      "scope",
    ]);
    expect(account).toEqual(ACCOUNT_SCOPE.map((name) => AUTH + name));
    expect(service).toEqual([...account, `${AUTH}aicode`]);
    expect(form(calls[6]!).get("scope")).toBe(form(calls[2]!).get("scope"));
    // The account-level token reads the profile and licenses; the service token does the rest.
    expect(calls[3]!.headers.get("authorization")).toBe("Bearer token-account");
    expect(calls[3]!.headers.get("user-agent")).toBe("Go-http-client/1.1");
    expect(calls[4]!.headers.get("authorization")).toBe("Bearer token-account");
    expect(calls[5]!.headers.get("authorization")).toBe("Bearer token-service-1");
    expect(calls[7]!.headers.get("authorization")).toBe("Bearer token-service-2");
    expect(calls[8]!.headers.get("authorization")).toBe("Bearer token-service-2");
    for (const index of [4, 5, 7, 8]) {
      expect(calls[index]!.headers.get("user-agent")).toMatch(
        /^antigravity\/cli\/1\.2\.3 \(aidev_client; os_type=\w+; arch=\w+; cl=1000000001\)$/u,
      );
      expect(calls[index]!.headers.get("x-aicode-account-track")).toBe("consumer");
    }
    expect(JSON.parse(calls[5]!.body)).toEqual({ metadata: { ideType: "ANTIGRAVITY" } });
    expect(JSON.parse(calls[8]!.body)).toEqual({ project: "shared-project" });
    expect(result).toMatchObject({
      tokens: current,
      subject: "1234",
      email: "owner@example.test",
      plan: "paid-tier",
      modelIds: ["antigravity/gemini-3-pro"],
    });
  });

  test("fails closed on incomplete identity, project, entitlement or offline authorization", async () => {
    for (const [index, replacement] of [
      [0, { access_token: "token-grant", expires_in: 3599 }],
      [3, { id: "1234", email: "owner@example.test", verified_email: false }],
      [3, { email: "owner@example.test", verified_email: true }],
      [7, { currentTier: { id: "free" }, allowedTiers: [{ id: "paid" }] }],
      [7, { cloudaicompanionProject: "../invented" }],
      [8, { models: { "gemini-other": {} } }],
      [8, { models: { "gemini-3-pro": { disabled: true } } }],
      [8, { models: { "gemini-3-pro": { isCreditOnly: true } } }],
      [8, { models: { "gemini-3-pro": null } }],
    ] as const) {
      const { calls, send } = fixture({ [index]: replacement });
      await expect(
        exchangeAntigravityCode(settings, { code: "code", verifier: "verifier" }, send),
      ).rejects.toThrow("Google Antigravity sign-in is unavailable.");
      expect(calls.length).toBe(index + 1);
    }
    expect(antigravityVerifiedModelIds({})).toEqual([]);
    expect(
      antigravityVerifiedModelIds({
        modelIds: [null, "other/model", "antigravity/claude", "antigravity/gemini-3-pro"],
      }),
    ).toEqual(["antigravity/gemini-3-pro"]);
    // A verified thinking level also admits its model family, as one picker model.
    expect(antigravityVerifiedModelIds({ modelIds: ["antigravity/gemini-4-neon-high"] })).toEqual([
      "antigravity/gemini-4-neon-high",
      "antigravity/gemini-4-neon",
    ]);
  });

  test("the Gemini quota summary becomes shared 5-hour and weekly usage windows", () => {
    const reset = (offset: number) => new Date(1_800_000_000_000 + offset).toISOString();
    const summary = (fiveHour: number, weekly: number) => ({
      groups: [
        {
          buckets: [
            { bucketId: "gemini-weekly", remainingFraction: weekly, resetTime: reset(7_200_000) },
            { bucketId: "gemini-5h", remainingFraction: fiveHour, resetTime: reset(3_600_000) },
            { bucketId: "3p-weekly", remainingFraction: 0, resetTime: reset(1) },
          ],
        },
      ],
    });
    const decode = (response: unknown) =>
      decodeSubscriptionCoreAntigravityQuota({ response, observedAt: 5, refreshGeneration: 7 });
    expect(decode(summary(0.5, 0.95))).toMatchObject({
      windows: [
        { id: "five_hour", usedPercent: 50, status: "ok" },
        { id: "seven_day", usedPercent: 5, status: "ok" },
      ],
      exhaustedUntil: null,
      exhaustedKind: null,
      observedAt: 5,
      observedRefreshGeneration: 7,
      source: "usage_endpoint",
    });
    // Both spent: exhausted until the later reset; one near its limit warns.
    expect(decode(summary(0, 0))).toMatchObject({
      exhaustedUntil: Date.parse(reset(7_200_000)),
      exhaustedKind: "quota",
    });
    expect(decode(summary(0.05, 1))!.windows[0]!.status).toBe("warning");
    expect(decode({ groups: [] })).toBeNull();
    expect(decode(null)).toBeNull();
  });

  test("a license lookup that fails does not stop sign-in", async () => {
    const { send } = fixture();
    let index = 0;
    const result = await exchangeAntigravityCode(
      settings,
      { code: "code", verifier: "verifier" },
      async (url, init) => {
        const answer = await send(url, init);
        return index++ === 4 ? new Response("denied", { status: 403 }) : answer;
      },
    );
    expect(result.email).toBe("owner@example.test");
  });

  test("credit routes are absent; malformed secrets, revoked and transient responses are distinguished without echoing credentials", async () => {
    const { adapter } = subscriptionCoreAntigravityProvider(settings);
    expect(adapter.capabilities).toMatchObject({
      extraCredits: false,
      resetCredits: false,
      fundsMedia: false,
    });
    expect(adapter.cacheFacts.kind).toBe("conservative_idle_cutoff");
    expect(adapter.credential.decode(adapter.credential.encode(current))).toEqual(current);
    expect(() => adapter.credential.decode("invalid-secret")).toThrow(
      "Reconnect your Google Antigravity account.",
    );
    await expect(
      refreshAntigravityTokens(settings, current, async () =>
        Response.json({ error: "invalid_grant" }, { status: 400 }),
      ),
    ).rejects.toBeInstanceOf(AntigravityReloginRequired);
    await expect(
      refreshAntigravityTokens(settings, current, async () => {
        throw new Error("unredacted-secret");
      }),
    ).rejects.toThrow("Google Antigravity sign-in is unavailable.");
    const bodies: string[] = [];
    const rotated = await refreshAntigravityTokens(settings, current, async (_url, init) => {
      bodies.push(String(init.body));
      return Response.json({ access_token: "new-token", expires_in: 3600 });
    });
    expect(rotated.credential).toEqual({ ...current, accessToken: "new-token" });
    // A steady-state refresh asks for the service audience's scopes, as sign-in did.
    expect(new URLSearchParams(bodies[0]).get("scope")!.split(" ").at(-1)).toBe(`${AUTH}aicode`);
  });
});
