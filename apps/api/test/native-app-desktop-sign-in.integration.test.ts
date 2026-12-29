import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import postgres from "postgres";
import { createDb, type DbClient } from "@opengeni/db";
import {
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "@opengeni/db/canonical-human-identities";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createManagedAuth } from "../src/auth/managed-auth";
import { createApp } from "../src/app";
import { createBetterAuthSessionAdapter } from "../src/auth/managed-auth-session-adapter";
import { nativeAppSessionUserAgent } from "../src/routes/native-app-auth";

// Desktop sign-in: the system browser approves the device, the app redeems the
// code, then signs its own web window in with that same device session.

let shared: SharedTestDatabase | undefined;
let client: DbClient;
let admin: postgres.Sql;
const ORIGIN = "http://opengeni.test";

beforeAll(async () => {
  shared = (await acquireSharedTestDatabase("native-app-desktop-sign-in")) ?? undefined;
  if (!shared) throw new Error("Native desktop sign-in integration requires PostgreSQL");
  admin = shared.admin;
  client = createDb(shared.appUrl, { max: 8, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

function runtime(
  mode: "legacy" | "dual" | "broker" = "legacy",
  allowedUserEmails?: string[],
  push: Partial<Parameters<typeof testSettings>[0]> = {},
  db: DbClient["db"] = client.db,
) {
  const settings = testSettings({
    databaseUrl: shared!.appUrl,
    productAccessMode: "managed",
    managedAuthSessionSetMode: mode,
    publicBaseUrl: ORIGIN,
    betterAuthSecret: "native-desktop-sign-in-test-secret-at-least-32-bytes",
    ...(allowedUserEmails ? { allowedUserEmails } : {}),
    ...push,
  });
  const auth = createManagedAuth(settings, db, {
    sender: "auth@example.test",
    idempotency: { scope: "test:native-desktop", retentionSeconds: 86400 },
    send: async () => ({ status: "sent" as const, providerMessageId: null }),
  })!;
  const adapter = createBetterAuthSessionAdapter(auth, db);
  const app = createApp({
    settings,
    db,
    managedAuth: auth,
    managedAuthSessionAdapter: adapter,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
  return { app, adapter };
}

async function signedInBrowser(rt: ReturnType<typeof runtime>) {
  const userId = crypto.randomUUID();
  await admin`insert into auth_users(id,name,email,email_verified) values(${userId},'Desk Human',${`${userId}@example.test`},true)`;
  await admin`insert into auth_identities(id,user_id,provider_id,account_id,password,created_at,updated_at) values(${crypto.randomUUID()},${userId},'credential',${userId},null,now(),now())`;
  await synchronizeCanonicalHumanLoginBindings(client.db, userId);
  const projection = await getCanonicalHumanIdentityProjection(client.db, userId);
  const binding = projection.loginBindings.find((b) => b.providerId === "credential")!;
  const token = randomBytes(24).toString("hex");
  await admin`insert into auth_sessions(id,user_id,token,expires_at,identity_id,identity_revision,auth_revision,login_binding_id,login_binding_revision)
    values(${crypto.randomUUID()},${userId},${token},now()+interval '1 hour',${projection.activeIdentity.id},${projection.activeIdentity.identityRevision},${projection.activeIdentity.authRevision},${binding.id},${binding.revision})`;
  const cookie = (await rt.adapter.createLegacySelectedSessionCookies({ token } as never, null))
    .map((value) => value.split(";", 1)[0])
    .join("; ");
  return { userId, cookie };
}

async function desktopAuthorization(rt: ReturnType<typeof runtime>, browserCookie: string) {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = await rt.app.request("/v1/native-app/authorize", {
    method: "POST",
    headers: {
      cookie: browserCookie,
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      redirectUri: "opengeni://auth/callback",
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
      platform: "macos",
      deviceName: "Studio Mac",
    }),
  });
  expect(authorize.status).toBe(200);
  const { redirectUrl } = (await authorize.json()) as { redirectUrl: string };
  const code = new URL(redirectUrl).searchParams.get("code")!;
  return { code, verifier };
}

function redeemDesktopCode(
  rt: ReturnType<typeof runtime>,
  { code, verifier }: { code: string; verifier: string },
) {
  return rt.app.request("/v1/native-app/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, codeVerifier: verifier, redirectUri: "opengeni://auth/callback" }),
  });
}

async function desktopCredential(rt: ReturnType<typeof runtime>, browserCookie: string) {
  const token = await redeemDesktopCode(rt, await desktopAuthorization(rt, browserCookie));
  expect(token.status).toBe(200);
  return ((await token.json()) as { accessToken: string }).accessToken;
}

function cookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .filter((value) => !value.endsWith("="))
    .join("; ");
}

describe("desktop app sign-in", () => {
  test("a desktop device session signs its own web window in and labels the device", async () => {
    const rt = runtime();
    const browser = await signedInBrowser(rt);
    const credential = await desktopCredential(rt, browser.cookie);
    expect(credential.startsWith("ogapp_")).toBe(true);

    const handoff = await rt.app.request("/v1/native-app/web-session", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}` },
    });
    expect(handoff.status).toBe(200);
    const windowCookie = cookieHeader(handoff);
    expect(windowCookie).toContain(encodeURIComponent(credential.slice("ogapp_".length)));
    for (const value of handoff.headers.getSetCookie().filter((c) => !c.includes("=;"))) {
      expect(value).toContain("HttpOnly");
    }

    // The window's cookie is the device session itself.
    const [row] = await admin<{ userAgent: string; userId: string }[]>`
      select user_agent as "userAgent", user_id as "userId" from auth_sessions
      where token = ${credential.slice("ogapp_".length)}`;
    expect(row?.userId).toBe(browser.userId);
    expect(row?.userAgent).toBe(nativeAppSessionUserAgent("macos", "Studio Mac"));

    // Signing the device out ends the window's session too.
    const signOut = await rt.app.request("/v1/native-app/sign-out", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(signOut.status).toBe(200);
    const again = await rt.app.request("/v1/native-app/web-session", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}` },
    });
    expect(again.status).toBe(401);
  }, 120_000);

  const signOut = (rt: ReturnType<typeof runtime>, credential: string) =>
    rt.app.request("/v1/native-app/sign-out", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: "{}",
    });
  const deviceSessions = async (credential: string) =>
    (await admin`select 1 from auth_sessions where token = ${credential.slice("ogapp_".length)}`)
      .length;

  test("signing a device out ends its session although the person lost access, and may be repeated", async () => {
    const open = runtime();
    const browser = await signedInBrowser(open);
    const credential = await desktopCredential(open, browser.cookie);
    const other = await desktopCredential(open, browser.cookie);
    const restricted = runtime("legacy", ["someone-else@example.test"]);
    expect((await signOut(restricted, credential)).status).toBe(200);
    expect(await deviceSessions(credential)).toBe(0);
    expect(await deviceSessions(other)).toBe(1);
    expect((await signOut(restricted, credential)).status).toBe(200);
  }, 120_000);

  test("a sign-out the database couldn't carry out isn't reported as done", async () => {
    const rt = runtime();
    const browser = await signedInBrowser(rt);
    const credential = await desktopCredential(rt, browser.cookie);
    const closed = createDb(shared!.appUrl, { max: 1, rlsStrategy: "force" });
    await closed.close();
    const refused = await signOut(runtime("legacy", undefined, {}, closed.db), credential);
    expect(refused.status).toBeGreaterThanOrEqual(500);
    expect(await deviceSessions(credential)).toBe(1);
    expect((await signOut(rt, credential)).status).toBe(200);
    expect(await deviceSessions(credential)).toBe(0);
  }, 120_000);

  test("only a device credential can mint the window cookie", async () => {
    const rt = runtime();
    const browser = await signedInBrowser(rt);
    const ambient = await rt.app.request("/v1/native-app/web-session", {
      method: "POST",
      headers: { cookie: browser.cookie },
    });
    expect(ambient.status).toBe(401);
    expect(ambient.headers.getSetCookie()).toEqual([]);
    const forged = await rt.app.request("/v1/native-app/web-session", {
      method: "POST",
      headers: { authorization: `Bearer ogapp_${"a".repeat(32)}` },
    });
    expect(forged.status).toBe(401);
    expect(forged.headers.getSetCookie()).toEqual([]);
  }, 120_000);

  test("an address taken off the allowed list before the code is redeemed is denied, not a server error", async () => {
    const open = runtime();
    const browser = await signedInBrowser(open);
    const authorization = await desktopAuthorization(open, browser.cookie);
    const restricted = runtime("legacy", ["someone-else@example.test"]);
    const token = await redeemDesktopCode(restricted, authorization);
    expect(token.status).toBe(403);
    expect(await token.json()).toEqual({ error: "access_denied" });
  }, 120_000);

  test("broker deployments refuse the legacy window cookie", async () => {
    const legacy = runtime();
    const browser = await signedInBrowser(legacy);
    const credential = await desktopCredential(legacy, browser.cookie);
    const response = await runtime("broker").app.request("/v1/native-app/web-session", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}` },
    });
    expect(response.status).toBe(409);
    expect(response.headers.getSetCookie()).toEqual([]);
  }, 120_000);

  test("names every desktop platform", () => {
    expect(nativeAppSessionUserAgent("windows", null)).toBe("Opengeni app (Windows)");
    expect(nativeAppSessionUserAgent("linux", "Box")).toBe("Opengeni app (Linux; Box)");
    expect(nativeAppSessionUserAgent("ios", null)).toBe("Opengeni app (iOS)");
  });

  test("push registration a deployment can't deliver says why, and a deliverable one is kept", async () => {
    const apns = {
      apnsKeyId: "ABCDE12345",
      apnsTeamId: "TEAM123456",
      apnsPrivateKey: "-----BEGIN PRIVATE KEY-----\\nkey\\n-----END PRIVATE KEY-----",
    };
    const register = (rt: ReturnType<typeof runtime>, credential: string, appId: string) =>
      rt.app.request("/v1/native-app/push-device", {
        method: "PUT",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({
          platform: "ios",
          appId,
          environment: "production",
          token: "a1".repeat(32),
          rules: ["needs_input", "failed", "agent"],
          voipToken: "b2".repeat(32),
        }),
      });
    const refusal = async (response: Response) => {
      expect(response.status).toBe(409);
      const { error } = (await response.json()) as {
        error: { code: string; message: string; retryable: boolean; details?: { code?: string } };
      };
      expect(error.code).toBe("conflict");
      expect(error.retryable).toBe(false);
      expect(error.details?.code).toBe("native_push_unavailable");
      return error.message;
    };

    // A build whose bundle ID the deployment doesn't list (iPhone, 12 Nov 2026).
    const listed = runtime("legacy", undefined, { nativeAppIds: ["ai.opengeni.app"], ...apns });
    const browser = await signedInBrowser(listed);
    const credential = await desktopCredential(listed, browser.cookie);
    expect(await refusal(await register(listed, credential, "com.example.opengeni"))).toBe(
      'This server doesn\'t send notifications to the app "com.example.opengeni".',
    );

    // A listed app on a deployment without APNs credentials would never get a push.
    const noApns = runtime("legacy", undefined, { nativeAppIds: ["ai.opengeni.app"] });
    expect(await refusal(await register(noApns, credential, "ai.opengeni.app"))).toBe(
      "This server isn't set up to send iOS notifications.",
    );
    const none = await noApns.app.request("/v1/native-app/push-device", {
      headers: { authorization: `Bearer ${credential}` },
    });
    expect(((await none.json()) as { device: unknown }).device).toBeNull();

    const kept = await register(listed, credential, "ai.opengeni.app");
    expect(kept.status).toBe(200);
    const { device } = (await kept.json()) as {
      device: { appId: string; rules: string[] };
    };
    expect(device.appId).toBe("ai.opengeni.app");
    expect([...device.rules].sort()).toEqual(["agent", "failed", "needs_input"]);
  }, 120_000);

  test("the app's own requests renew its window's sign-in cookie with the device session", async () => {
    const rt = runtime();
    const browser = await signedInBrowser(rt);
    const credential = await desktopCredential(rt, browser.cookie);
    const token = credential.slice("ogapp_".length);
    const handoff = await rt.app.request("/v1/native-app/web-session", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}` },
    });
    expect(handoff.status).toBe(200);
    const windowCookie = cookieHeader(handoff);
    const dueForRenewal = () =>
      admin`update auth_sessions set expires_at = now() + interval '5 days' where token = ${token}`;
    const renewedCookies = (response: Response) =>
      response.headers.getSetCookie().filter((value) => value.includes(encodeURIComponent(token)));

    // Not due: nothing to renew, so no cookie goes back.
    const fresh = await rt.app.request("/v1/access/me", {
      headers: { authorization: `Bearer ${credential}`, cookie: windowCookie },
    });
    expect(fresh.status).toBe(200);
    expect(fresh.headers.getSetCookie()).toEqual([]);

    // Due, and the request holds the window's cookie of this same session:
    // the renewal refreshes that cookie for the full session lifetime.
    await dueForRenewal();
    const renewed = await rt.app.request("/v1/access/me", {
      headers: { authorization: `Bearer ${credential}`, cookie: windowCookie },
    });
    expect(renewed.status).toBe(200);
    const [renewedCookie] = renewedCookies(renewed);
    expect(renewedCookie).toContain("HttpOnly");
    expect(renewedCookie).toContain("Max-Age=604800");
    const [row] = await admin<{ days: number }[]>`
      select extract(epoch from expires_at - now()) / 86400 as days from auth_sessions where token = ${token}`;
    expect(Number(row?.days)).toBeGreaterThan(6.9);

    // Without that cookie (or with another session's) the renewal still
    // happens but sets no cookie.
    await dueForRenewal();
    const bare = await rt.app.request("/v1/access/me", {
      headers: { authorization: `Bearer ${credential}` },
    });
    expect(bare.status).toBe(200);
    expect(renewedCookies(bare)).toEqual([]);
    await dueForRenewal();
    const otherSession = await rt.app.request("/v1/access/me", {
      headers: { authorization: `Bearer ${credential}`, cookie: browser.cookie },
    });
    expect(otherSession.status).toBe(200);
    expect(otherSession.headers.getSetCookie()).toEqual([]);
  }, 120_000);

  test("a lapsed sign-in is refused as expired and a missing one as missing", async () => {
    const rt = runtime();
    const browser = await signedInBrowser(rt);
    const credential = await desktopCredential(rt, browser.cookie);
    const handoff = await rt.app.request("/v1/native-app/web-session", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}` },
    });
    const windowCookie = cookieHeader(handoff);
    const signedIn = await rt.app.request("/v1/access/me", { headers: { cookie: windowCookie } });
    expect(signedIn.status).toBe(200);

    await admin`delete from auth_sessions where token = ${credential.slice("ogapp_".length)}`;
    const refusal = async (headers: Record<string, string>) => {
      const response = await rt.app.request("/v1/access/me", { headers });
      expect(response.status).toBe(401);
      const body = (await response.json()) as {
        error: { code: string; details?: { code?: string } };
      };
      expect(body.error.code).toBe("unauthenticated");
      return body.error.details?.code;
    };
    expect(await refusal({ cookie: windowCookie })).toBe("session_expired");
    expect(await refusal({ authorization: `Bearer ${credential}` })).toBe("session_expired");
    expect(await refusal({})).toBe("session_missing");
    expect(await refusal({ cookie: "unrelated=1" })).toBe("session_missing");
    expect(await refusal({ authorization: "Bearer not-a-known-key" })).toBe("credential_invalid");
  }, 120_000);
});

// The Excel add-in on desktop Office signs in through the system browser and a
// relay: the pane holds the verifier, the browser approves with the pane's
// confirmation code, the pane takes the code once and redeems it.
describe("relayed sign-in", () => {
  const CALLBACK = `${ORIGIN}/office/auth-callback.html`;
  const json = (body: unknown, headers: Record<string, string> = {}) => ({
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const browserHeaders = (cookie: string) => ({
    cookie,
    origin: ORIGIN,
    "sec-fetch-site": "same-origin",
  });

  test("the browser's approval signs the pane in once, only with its verifier and code", async () => {
    const rt = runtime();
    const browser = await signedInBrowser(rt);
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const created = await rt.app.request(
      "/v1/native-app/relays",
      json({
        redirectUri: CALLBACK,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        platform: "office",
        deviceName: "Excel",
      }),
    );
    expect(created.status).toBe(200);
    const relay = (await created.json()) as { relayId: string; confirmationCode: string };
    const poll = async (codeVerifier = verifier) =>
      (await (
        await rt.app.request(
          "/v1/native-app/relays/poll",
          json({ relayId: relay.relayId, codeVerifier }),
        )
      ).json()) as { status: string; code?: string };
    expect(await poll()).toEqual({ status: "pending" });

    const approve = (confirmationCode: string, cookie = browser.cookie) =>
      rt.app.request(
        "/v1/native-app/relays/approve",
        json({ relayId: relay.relayId, confirmationCode }, browserHeaders(cookie)),
      );
    // Signed out, nothing is approved; a wrong code is refused.
    expect([401, 403]).toContain((await approve(relay.confirmationCode, "")).status);
    const wrong = relay.confirmationCode === "AAAAAA" ? "BBBBBB" : "AAAAAA";
    expect((await approve(wrong)).status).toBe(400);
    expect(await poll()).toEqual({ status: "pending" });

    expect((await approve(relay.confirmationCode.toLowerCase())).status).toBe(200);
    expect((await approve(relay.confirmationCode)).status).toBe(410);
    expect(await poll(randomBytes(48).toString("base64url"))).toEqual({ status: "gone" });
    const approved = await poll();
    expect(approved.status).toBe("approved");
    expect(await poll()).toEqual({ status: "gone" });

    const redeem = (codeVerifier: string) =>
      rt.app.request(
        "/v1/native-app/token",
        json({ code: approved.code, codeVerifier, redirectUri: CALLBACK }),
      );
    expect((await redeem(randomBytes(48).toString("base64url"))).status).toBe(400);
    // The wrong verifier above used the code up: codes are single-use.
    expect((await redeem(verifier)).status).toBe(400);
  }, 120_000);

  test("the code redeems for the add-in's own device session", async () => {
    const rt = runtime();
    const browser = await signedInBrowser(rt);
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const relay = (await (
      await rt.app.request(
        "/v1/native-app/relays",
        json({
          redirectUri: CALLBACK,
          codeChallenge: challenge,
          codeChallengeMethod: "S256",
          platform: "office",
          deviceName: "Excel",
        }),
      )
    ).json()) as { relayId: string; confirmationCode: string };
    await rt.app.request(
      "/v1/native-app/relays/approve",
      json(
        { relayId: relay.relayId, confirmationCode: relay.confirmationCode },
        browserHeaders(browser.cookie),
      ),
    );
    const { code } = (await (
      await rt.app.request(
        "/v1/native-app/relays/poll",
        json({ relayId: relay.relayId, codeVerifier: verifier }),
      )
    ).json()) as { code: string };
    const token = await rt.app.request(
      "/v1/native-app/token",
      json({ code, codeVerifier: verifier, redirectUri: CALLBACK }),
    );
    expect(token.status).toBe(200);
    const { accessToken } = (await token.json()) as { accessToken: string };
    expect(accessToken.startsWith("ogapp_")).toBe(true);
    const [session] = await admin<{ userAgent: string }[]>`
      select user_agent as "userAgent" from auth_sessions
      where user_id = ${browser.userId} and user_agent like 'Opengeni app%'`;
    expect(session?.userAgent).toBe(nativeAppSessionUserAgent("office", "Excel"));
  }, 120_000);
});
