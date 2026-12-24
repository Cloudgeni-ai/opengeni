import { describe, expect, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import {
  refreshOAuthConnectionCredential,
  type ConnectionCredentialForBroker,
} from "../src/connection-token-resolver";

const ref = { connectionId: "conn_1", providerDomain: "mcp.example", kind: "oauth2" as const };

async function refresh(answer: Record<string, unknown>, expiresAt: Date | null) {
  const cred: ConnectionCredentialForBroker = {
    id: "conn_1",
    accountId: "acct_1",
    workspaceId: "ws_1",
    subjectId: "user:owner",
    providerDomain: "mcp.example",
    kind: "oauth2",
    status: "active",
    credential: {
      access_token: "access-old",
      refresh_token: "refresh-current",
      token_type: "Bearer",
      token_endpoint: "https://mcp.example/token",
      client_id: "client",
      ...(expiresAt ? { expires_at: expiresAt.toISOString() } : {}),
    },
    grantedScopes: [],
    expiresAt,
    lastRefreshAt: null,
    version: 1,
    metadata: {},
  };
  return await refreshOAuthConnectionCredential(cred, ref, testSettings({}) as Settings, {
    fetchImpl: async () =>
      Response.json({ access_token: "access-new", refresh_token: "refresh-next", ...answer }),
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
}

const past = () => new Date(Date.now() - 60_000);

describe("the expiry recorded after a refresh", () => {
  test("a numeric string is read like a number", async () => {
    const refreshed = await refresh({ expires_in: "3600" }, past());
    const lifetime = refreshed.expiresAt!.getTime() - Date.now();
    expect(lifetime).toBeGreaterThan(3_590_000);
    expect(lifetime).toBeLessThanOrEqual(3_600_000);
    expect(refreshed.credential.expires_at).toBe(refreshed.expiresAt!.toISOString());
  });

  test.each([
    ["no expires_in", {}],
    ["an unusable expires_in", { expires_in: "soon" }],
    ["an unusable expires_at", { expires_at: "soon" }],
  ])("%s never keeps the replaced token's passed expiry", async (_label, answer) => {
    const refreshed = await refresh(answer, past());
    expect(refreshed.expiresAt).toBeNull();
    expect(refreshed.credential).not.toHaveProperty("expires_at");
    expect(refreshed.credential).toMatchObject({
      access_token: "access-new",
      refresh_token: "refresh-next",
    });
  });

  test("an expiry still ahead is kept when the answer names none", async () => {
    const ahead = new Date(Date.now() + 1_800_000);
    const refreshed = await refresh({}, ahead);
    expect(refreshed.expiresAt).toEqual(ahead);
    expect(refreshed.credential.expires_at).toBe(ahead.toISOString());
  });

  test("a lifetime no date can hold still saves the replaced refresh token", async () => {
    const endless = { expires_in: 1e15, refresh_token_expires_in: 1e15 };
    const refreshed = await refresh(endless, past());
    expect(refreshed.expiresAt!.getTime()).toBeGreaterThan(Date.now());
    expect(refreshed.credential.refresh_token).toBe("refresh-next");
  });
});
