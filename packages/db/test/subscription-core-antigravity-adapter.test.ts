import { describe, expect, test } from "bun:test";
import {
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
  antigravityOAuthClientId: "operator-web-client",
  antigravityOAuthClientSecret: "operator-secret",
  antigravityOAuthRedirectUri: "https://app.example.test/v1/antigravity/connect/callback",
};
const current = {
  accessToken: "access-token",
  refreshToken: "refresh-token",
  projectId: "existing-project",
};
const normal = [
  { access_token: "access-token", refresh_token: "refresh-token", expires_in: 3600 },
  { sub: "user", email: "owner@example.test", email_verified: true },
  { cloudaicompanionProject: { id: "existing-project" } },
  { models: { "gemini-3-pro": {} } },
];

describe("operator OAuth and verified Antigravity entitlement", () => {
  test("disabled or incomplete settings cannot mint an authorization URL or exchange a code", async () => {
    let calls = 0;
    for (const override of [
      { antigravitySubscriptionEnabled: false },
      { antigravityOAuthClientId: "" },
      { antigravityOAuthClientSecret: "" },
      { antigravityOAuthRedirectUri: "" },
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
  test("fails closed on incomplete identity, project, entitlement or offline authorization", async () => {
    for (const [index, replacement] of [
      [0, { ...normal[0], refresh_token: null }],
      [1, { ...normal[1], email_verified: false }],
      [2, { currentTier: { id: "free" }, allowedTiers: [{ id: "paid" }] }],
      [2, { cloudaicompanionProject: "../invented" }],
      [3, { models: { "gemini-other": {} } }],
      [3, { models: { "gemini-3-pro": { disabled: true } } }],
      [3, { models: { "gemini-3-pro": { isCreditOnly: true } } }],
      [3, { models: { "gemini-3-pro": null } }],
    ] as const) {
      let calls = 0;
      await expect(
        exchangeAntigravityCode(settings, { code: "code", verifier: "verifier" }, async () => {
          const position = calls++;
          return Response.json(position === index ? replacement : normal[position]);
        }),
      ).rejects.toThrow("Google Antigravity sign-in is unavailable.");
      expect(calls).toBe(index + 1);
    }
    let position = 0;
    const result = await exchangeAntigravityCode(
      settings,
      { code: "code", verifier: "verifier" },
      async () => Response.json(normal[position++]),
    );
    expect(result.tokens).toEqual(current);
    expect(result.modelIds).toEqual(["antigravity/gemini-3-pro"]);
    expect(antigravityVerifiedModelIds({})).toEqual([]);
    expect(
      antigravityVerifiedModelIds({
        modelIds: [null, "other/model", "antigravity/claude", "antigravity/gemini-3-pro"],
      }),
    ).toEqual(result.modelIds);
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
    const rotated = await refreshAntigravityTokens(settings, current, async () =>
      Response.json({ access_token: "new-token", expires_in: 3600 }),
    );
    expect(rotated.credential).toEqual({ ...current, accessToken: "new-token" });
  });
});
