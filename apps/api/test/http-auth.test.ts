import { describe, expect, test } from "bun:test";
import { resolveFirstPartyDelegationSecret } from "@opengeni/config";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { requireAccessKey } from "../src/http/auth";

const accessKey = "configured-deployment-access-key";
const delegationSecret = "independent-first-party-delegation-secret";
const accountId = "00000000-0000-4000-8000-000000000101";
const workspaceId = "00000000-0000-4000-8000-000000000102";
const sessionId = "00000000-0000-4000-8000-000000000103";
const turnId = "00000000-0000-4000-8000-000000000104";
const attemptId = "00000000-0000-4000-8000-000000000105";

function protectedApp(
  options: { delegationSecret?: string; productAccessMode?: "local" | "configured" } = {},
) {
  const app = new Hono();
  app.use(
    "*",
    requireAccessKey(
      testSettings({
        productAccessMode: options.productAccessMode ?? "configured",
        authRequired: true,
        accessKey,
        delegationSecret: options.delegationSecret,
      }),
    ),
  );
  app.get("/protected", (context) => context.json({ ok: true }));
  app.get("/v1/protected", (context) => context.json({ ok: true }));
  return app;
}

async function attemptBearer(secret: string, expiresAt = Math.floor(Date.now() / 1_000) + 3_600) {
  return await signDelegatedAccessToken(secret, {
    accountId,
    workspaceId,
    subjectId: `sandbox:${attemptId}`,
    subjectLabel: "sandbox Codemode",
    permissions: ["codemode:call"],
    sessionId,
    turnId,
    attemptId,
    executionGeneration: 1,
    principalKind: "agent_attempt",
    exp: expiresAt,
  });
}

describe("configured deployment perimeter authentication", () => {
  test("continues to accept the static deployment key in either supported header", async () => {
    const app = protectedApp({ delegationSecret });
    for (const headers of [
      { "x-opengeni-access-key": accessKey },
      { authorization: `Bearer ${accessKey}` },
    ]) {
      expect((await app.request("/protected", { headers })).status).toBe(200);
    }
  });

  test("admits a valid first-party delegated bearer only to product route authorization", async () => {
    const bearer = await attemptBearer(delegationSecret);
    const app = new Hono();
    app.use(
      "*",
      requireAccessKey(
        testSettings({
          productAccessMode: "configured",
          authRequired: true,
          accessKey,
          delegationSecret,
        }),
      ),
    );
    app.get("/v1/workspaces/:workspaceId/protected", (context) => context.json({ ok: true }));
    app.get("/metrics", (context) => context.text("private metrics"));

    const headers = { authorization: `Bearer ${bearer}` };
    expect(
      (
        await app.request(`/v1/workspaces/${workspaceId}/protected`, {
          headers,
        })
      ).status,
    ).toBe(200);
    expect((await app.request("/metrics", { headers })).status).toBe(401);
  });

  test("rejects forged, expired, malformed, and unsigned delegated bearers", async () => {
    const app = protectedApp({ delegationSecret });
    const bearers = await Promise.all([
      attemptBearer("wrong-delegation-secret"),
      attemptBearer(delegationSecret, 1),
      Promise.resolve("ogd_not-a-token"),
      Promise.resolve("unsigned-delegated-value"),
    ]);
    for (const bearer of bearers) {
      const response = await app.request("/v1/protected", {
        headers: { authorization: `Bearer ${bearer}` },
      });
      expect(response.status).toBe(401);
    }
  });

  test("derives delegated signing authority from the configured deployment key when no explicit secret is set", async () => {
    const bearer = await attemptBearer(accessKey);
    const response = await protectedApp().request("/v1/protected", {
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(response.status).toBe(200);
  });

  test("a local-mode shared-key perimeter rejects bearers signed with the built-in local secret", async () => {
    const builtInLocalSecret = resolveFirstPartyDelegationSecret(
      testSettings({ productAccessMode: "local", authRequired: false, environment: "test" }),
    );
    expect(builtInLocalSecret).toBeTruthy();
    const app = protectedApp({ productAccessMode: "local" });
    const forged = await attemptBearer(builtInLocalSecret!);
    const rejected = await app.request("/v1/protected", {
      headers: { authorization: `Bearer ${forged}` },
    });
    expect(rejected.status).toBe(401);
    const signedWithKey = await attemptBearer(accessKey);
    const admitted = await app.request("/v1/protected", {
      headers: { authorization: `Bearer ${signedWithKey}` },
    });
    expect(admitted.status).toBe(200);
    const explicit = protectedApp({ productAccessMode: "local", delegationSecret });
    for (const secret of [builtInLocalSecret!, accessKey]) {
      const response = await explicit.request("/v1/protected", {
        headers: { authorization: `Bearer ${await attemptBearer(secret)}` },
      });
      expect(response.status).toBe(401);
    }
    const response = await explicit.request("/v1/protected", {
      headers: { authorization: `Bearer ${await attemptBearer(delegationSecret)}` },
    });
    expect(response.status).toBe(200);
  });

  test("opens only the enabled OAuth protocol and exact MCP bearer resources", async () => {
    const oauthToken = `ogmcp_at_${"a".repeat(43)}`;
    const enabled = new Hono();
    enabled.use(
      "*",
      requireAccessKey(
        testSettings({
          productAccessMode: "configured",
          authRequired: true,
          accessKey,
          mcpOauthEnabled: true,
          publicBaseUrl: "https://api.example.test",
        }),
      ),
    );
    enabled.all("*", (context) => context.json({ ok: true }));

    for (const path of [
      "/.well-known/oauth-authorization-server",
      `/.well-known/oauth-protected-resource/v1/workspaces/${workspaceId}/mcp`,
      "/oauth/register",
      "/oauth/authorize",
      "/oauth/token",
    ]) {
      expect((await enabled.request(path)).status).toBe(200);
    }
    expect(
      (
        await enabled.request(`/v1/workspaces/${workspaceId}/mcp/docs`, {
          headers: { authorization: `Bearer ${oauthToken}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await enabled.request(`/v1/workspaces/${workspaceId}/tools/catalog`, {
          headers: { authorization: `Bearer ${oauthToken}` },
        })
      ).status,
    ).toBe(401);

    const disabled = protectedApp({ delegationSecret });
    expect((await disabled.request("/oauth/token")).status).toBe(401);
    expect(
      (
        await disabled.request(`/v1/workspaces/${workspaceId}/mcp`, {
          headers: { authorization: `Bearer ${oauthToken}` },
        })
      ).status,
    ).toBe(401);
  });

  test("admits only the Connected Machine's self-authenticating protocol routes", async () => {
    const app = new Hono();
    app.use(
      "*",
      requireAccessKey(
        testSettings({
          productAccessMode: "configured",
          authRequired: true,
          accessKey,
        }),
      ),
    );
    app.all("*", (context) => context.json({ ok: true }));

    for (const path of [
      "/v1/enrollments/token/exchange",
      "/v1/enrollments/device/start",
      "/v1/enrollments/device/poll",
      "/v1/enrollments/renew",
      "/v1/enrollments/remove",
    ]) {
      expect((await app.request(path, { method: "POST" })).status).toBe(200);
      expect((await app.request(path)).status).toBe(401);
    }
    // Human approval and code lookup stay behind the key.
    expect((await app.request("/v1/enrollments/device/lookup", { method: "POST" })).status).toBe(
      401,
    );
    expect(
      (
        await app.request(`/v1/workspaces/${workspaceId}/enrollments/device/approve`, {
          method: "POST",
        })
      ).status,
    ).toBe(401);
  });

  test("opens a bot's signed avatar picture to Slack, for reading only", async () => {
    const app = new Hono();
    app.use(
      "*",
      requireAccessKey(
        testSettings({ productAccessMode: "configured", authRequired: true, accessKey }),
      ),
    );
    app.all("*", (context) => context.json({ ok: true }));
    expect((await app.request("/v1/public/session-avatars/abc.def.png")).status).toBe(200);
    expect(
      (await app.request("/v1/public/session-avatars/abc.def.png", { method: "POST" })).status,
    ).toBe(401);
    expect((await app.request("/v1/public/other")).status).toBe(401);
  });
});
