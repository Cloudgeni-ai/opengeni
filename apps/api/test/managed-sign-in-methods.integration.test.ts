import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import postgres from "postgres";
import { createDb, type DbClient } from "@opengeni/db";
import { migrate } from "@opengeni/db/migrate";
import { provisionRoles } from "@opengeni/db/provision-roles";
import {
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "@opengeni/db/canonical-human-identities";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  createManagedAuth,
  hashManagedAuthPassword as hashPassword,
} from "../src/auth/managed-auth";
import { createApp } from "../src/app";
import { createBetterAuthSessionAdapter } from "../src/auth/managed-auth-session-adapter";
import type { ManagedEmailMessage, ManagedEmailTransport } from "@opengeni/core";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";
import { deliverManagedSignInNotification } from "../src/auth/managed-sign-in-notifications";
import { SesManagedEmailTransport } from "../src/auth/managed-email";
import { assertRuntimeDatabasePosture } from "@opengeni/db";
import {
  bootstrapManagedAuthSessionSet,
  acquireManagedAuthActorMutationLease,
  releaseManagedAuthActorMutationLease,
  getManagedAuthSessionSetSnapshot,
} from "@opengeni/db/managed-auth-session-sets";
import {
  managedAuthSha256,
  managedAuthCsrfHash,
  managedAuthCsrfToken,
  MANAGED_AUTH_SESSION_SET_COOKIE,
} from "@opengeni/core/managed-auth-session-sets";

let shared: SharedTestDatabase | undefined;
let client: DbClient;
let admin: postgres.Sql;
let appSql: postgres.Sql;
let appUrl: string;
const password = "fixture-password-123";

beforeAll(async () => {
  // Explicit loopback-only escape hatch for sandboxes without Docker. The normal
  // CI path remains the shared migrated restricted-role fixture and never skips.
  const local = process.env.OPENGENI_SIGN_IN_TEST_DATABASE_URL;
  if (local) {
    const url = new URL(local);
    if (!["127.0.0.1", "localhost"].includes(url.hostname) || !url.pathname.endsWith("_test"))
      throw new Error("Disposable loopback test database required");
    const ownerUrl = process.env.OPENGENI_SIGN_IN_TEST_OWNER_URL ?? local;
    const owner = new URL(ownerUrl);
    if (
      owner.hostname !== url.hostname ||
      owner.port !== url.port ||
      owner.pathname !== url.pathname
    )
      throw new Error("Migration owner must target the same disposable database");
    await migrate(ownerUrl, undefined, { applicationDatabaseRoles: ["opengeni_app"] });
    await provisionRoles(local, { appPassword: "sign-in-test-app", rlsStrategy: "force" });
    admin = postgres(local, { max: 2 });
    url.username = "opengeni_app";
    url.password = "sign-in-test-app";
    appUrl = url.toString();
  } else {
    shared = (await acquireSharedTestDatabase("managed-sign-in-methods")) ?? undefined;
    if (!shared) throw new Error("Managed sign-in security integration requires PostgreSQL");
    admin = shared.admin;
    appUrl = shared.appUrl;
  }
  client = createDb(appUrl, { max: 8, rlsStrategy: "force" });
  appSql = postgres(appUrl, { max: 4 });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await appSql?.end();
  if (shared) await shared.release();
  else await admin?.end();
}, 180_000);

async function fixture(verified = true, provider = "credential") {
  const userId = crypto.randomUUID(),
    email = `${userId}@example.test`;
  await admin`insert into auth_users(id,name,email,email_verified) values(${userId},'Test Human',${email},${verified})`;
  const hash = provider === "credential" ? await hashPassword(password) : null;
  await admin`insert into auth_identities(id,user_id,provider_id,account_id,password,created_at,updated_at) values(${crypto.randomUUID()},${userId},${provider},${userId},${hash},now(),now())`;
  await synchronizeCanonicalHumanLoginBindings(client.db, userId);
  return { userId, email, ...(await session(userId, provider)) };
}
async function session(userId: string, provider = "credential") {
  const projection = await getCanonicalHumanIdentityProjection(client.db, userId);
  const binding = projection.loginBindings.find(
    (b) => b.providerId === provider && b.status === "active",
  )!;
  const sessionId = crypto.randomUUID(),
    token = crypto.randomUUID();
  await admin`insert into auth_sessions(id,user_id,token,expires_at,identity_id,identity_revision,auth_revision,login_binding_id,login_binding_revision)
    values(${sessionId},${userId},${token},now()+interval '1 hour',${projection.activeIdentity.id},${projection.activeIdentity.identityRevision},${projection.activeIdentity.authRevision},${binding.id},${binding.revision})`;
  return {
    sessionId,
    token,
    identityId: projection.activeIdentity.id,
    revision: projection.activeIdentity.identityRevision,
  };
}
async function mutate(user: Awaited<ReturnType<typeof fixture>>, request: Record<string, unknown>) {
  return appSql`select mutate_managed_sign_in_method(${user.userId},${user.sessionId},${appSql.json({ operationId: crypto.randomUUID(), requestDigest: managedAuthSha256(JSON.stringify(request)), expectedIdentityId: user.identityId, expectedIdentityRevision: user.revision, usableProviders: ["credential", "google", "github"], ...request } as postgres.JSONValue)}::jsonb) result`;
}
function runtime(mode: "legacy" | "dual" | "broker" = "legacy", apple = false) {
  const messages: ManagedEmailMessage[] = [];
  const transport: ManagedEmailTransport = {
    sender: "auth@example.test",
    idempotency: { scope: "test:sign-in-methods", retentionSeconds: 86400 },
    send: async (message: ManagedEmailMessage) => {
      messages.push(message);
      return { status: "sent" as const, providerMessageId: null };
    },
  };
  const settings = testSettings({
    databaseUrl: appUrl,
    productAccessMode: "managed",
    managedAuthSessionSetMode: mode,
    publicBaseUrl: "http://opengeni.test",
    betterAuthSecret: "managed-sign-in-test-secret-at-least-32-bytes",
    managedAuthGoogleClientId: "google-test",
    managedAuthGoogleClientSecret: "google-secret",
    managedAuthGithubClientId: "github-test",
    managedAuthGithubClientSecret: "github-secret",
    ...(apple
      ? {
          managedAuthAppleClientId: "apple-services-id",
          managedAuthAppleTeamId: "apple-team-id",
          managedAuthAppleKeyId: "apple-key-id",
          managedAuthApplePrivateKey: generateKeyPairSync("ec", { namedCurve: "P-256" })
            .privateKey.export({ type: "pkcs8", format: "pem" })
            .toString(),
        }
      : {}),
  });
  const auth = createManagedAuth(settings, client.db, transport)!;
  const adapter = createBetterAuthSessionAdapter(auth, client.db);
  const app = createApp({
    settings,
    db: client.db,
    managedAuth: auth,
    managedAuthSessionAdapter: adapter,
    managedEmailTransport: transport,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
  return { app, auth, adapter, messages, transport };
}
async function cookie(rt: ReturnType<typeof runtime>, token: string) {
  return (await rt.adapter.createLegacySelectedSessionCookies({ token } as never, null))
    .map((c) => c.split(";", 1)[0])
    .join("; ");
}
// The provider's own profile carries the account subject: Google's `sub`,
// GitHub's `id`.
function providerSubject(subject: string) {
  return { sub: subject, id: subject };
}
async function oauth(
  rt: ReturnType<typeof runtime>,
  email: string,
  verified: boolean | undefined,
  provider: "google" | "github",
  accountId = crypto.randomUUID(),
) {
  const context = await rt.auth.$context;
  const configured = context.socialProviders.find((p) => p.id === provider)!;
  configured.validateAuthorizationCode = async () => ({
    accessToken: "test-provider-token",
    tokenType: "Bearer",
  });
  configured.getUserInfo = async () => ({
    user: { name: "Provider Human", email, emailVerified: verified },
    data: providerSubject(accountId),
  });
  const start = await rt.auth.api.signInSocial({
    returnHeaders: true,
    body: {
      provider,
      callbackURL: "http://opengeni.test/?oauth=success",
      errorCallbackURL: "http://opengeni.test/?oauth=error",
      disableRedirect: true,
    },
  });
  const url = new URL(start.response.url!);
  const result = await rt.app.request(
    `/v1/auth/callback/${provider}?state=${url.searchParams.get("state")}&code=simulated-provider-code`,
    {
      headers: {
        cookie: start.headers
          .getSetCookie()
          .map((c) => c.split(";", 1)[0])
          .join("; "),
      },
    },
  );
  return {
    error:
      result.headers.get("location") === "http://opengeni.test/?oauth=success"
        ? null
        : "oauth rejected",
  };
}

describe("managed sign-in methods restricted PostgreSQL and Better Auth", () => {
  test("Apple form_post signs up with the first-consent name and returns without replacing it", async () => {
    const rt = runtime("legacy", true);
    const accountId = crypto.randomUUID();
    const email = `${accountId}@privaterelay.appleid.com`;
    const provider = (await rt.auth.$context).socialProviders.find((p) => p.id === "apple")!;
    // Stand in only for Apple's successful HTTPS token response; use Better
    // Auth's real Apple profile mapping and Opengeni's real callback and DB.
    const jwtPart = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");
    provider.validateAuthorizationCode = async () => ({
      accessToken: "apple-access-fixture",
      refreshToken: "apple-refresh-fixture",
      idToken: `${jwtPart({ alg: "RS256" })}.${jwtPart({ sub: accountId, email, email_verified: "true" })}.fixture`,
      tokenType: "Bearer",
    });
    const signIn = async (firstTime: boolean) => {
      const start = await rt.app.request("/v1/auth/sign-in/social", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://opengeni.test" },
        body: JSON.stringify({
          provider: "apple",
          callbackURL: "http://opengeni.test/native-sign-in",
          disableRedirect: true,
        }),
      });
      expect(start.status).toBe(200);
      const apple = new URL((await start.json()).url);
      expect(apple.origin + apple.pathname).toBe("https://appleid.apple.com/auth/authorize");
      expect(apple.searchParams.get("response_mode")).toBe("form_post");
      expect(apple.searchParams.get("scope")).toBe("email name");
      expect(apple.searchParams.get("redirect_uri")).toBe(
        "http://opengeni.test/v1/auth/callback/apple",
      );
      const form = await rt.app.request("/v1/auth/callback/apple", {
        method: "POST",
        headers: { origin: "https://appleid.apple.com", "sec-fetch-site": "cross-site" },
        body: new URLSearchParams({
          code: "fixture-code",
          state: apple.searchParams.get("state")!,
          ...(firstTime
            ? {
                user: JSON.stringify({
                  name: { firstName: "First", lastName: "Consent" },
                  email: "untrusted@example.test",
                }),
              }
            : {}),
        }),
      });
      expect(form.status).toBe(303);
      expect(form.headers.get("location")).not.toContain("Consent");
      const callback = await rt.app.request(form.headers.get("location")!, {
        headers: {
          cookie: start.headers
            .getSetCookie()
            .map((item) => item.split(";", 1)[0])
            .join("; "),
        },
      });
      expect(callback.headers.get("location")).toBe("http://opengeni.test/native-sign-in");
      return callback.headers
        .getSetCookie()
        .map((item) => item.split(";", 1)[0])
        .join("; ");
    };
    await signIn(true);
    const cookies = await signIn(false);
    const [stored] =
      await admin`select u.name,u.email,b.provider_id,a.refresh_token from auth_users u
      join auth_identities a on a.user_id=u.id
      join canonical_human_login_bindings b on b.provider_account_id=a.account_id and b.provider_id=a.provider_id
      where a.account_id=${accountId}`;
    expect(stored).toMatchObject({ name: "First Consent", email, provider_id: "apple" });
    expect(stored?.refresh_token).toBeString();
    expect(stored?.refresh_token).not.toBe("apple-refresh-fixture");
    const methods = await rt.app.request("/v1/auth/sign-in-methods", {
      headers: { cookie: cookies },
    });
    expect(methods.status).toBe(200);
    expect((await methods.json()).methods).toContainEqual(
      expect.objectContaining({
        provider: "apple",
        connected: true,
        available: true,
        canDisconnect: false,
      }),
    );
  });

  test("callback stale age, revoked proof, wrong state cookie and email mismatch never connect", async () => {
    for (const condition of [
      "stale",
      "revoked",
      "wrong_cookie",
      "email_mismatch",
      "actor_changed",
    ] as const) {
      const user = await fixture();
      const rt = runtime();
      const start = await rt.app.request("/v1/auth/sign-in-methods/connect", {
        method: "POST",
        headers: {
          cookie: await cookie(rt, user.token),
          origin: "http://opengeni.test",
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          operationId: crypto.randomUUID(),
          expectedIdentityId: user.identityId,
          expectedIdentityRevision: user.revision,
          provider: "google",
        }),
      });
      expect(start.status).toBe(200);
      const url = new URL((await start.json()).url);
      const provider = (await rt.auth.$context).socialProviders.find((p) => p.id === "google")!;
      provider.validateAuthorizationCode = async () => ({
        accessToken: "test-provider-token",
        tokenType: "Bearer",
      });
      provider.getUserInfo = async () => ({
        user: {
          name: "Test",
          email: condition === "email_mismatch" ? "different@example.test" : user.email,
          emailVerified: true,
        },
        data: providerSubject(crypto.randomUUID()),
      });
      if (condition === "stale")
        await admin`update auth_sessions set created_at=now()-interval '6 minutes' where id=${user.sessionId}`;
      if (condition === "revoked")
        await admin`delete from auth_sessions where id=${user.sessionId}`;
      const browserCookie =
        condition === "actor_changed"
          ? await cookie(rt, (await fixture()).token)
          : await cookie(rt, user.token);
      const response = await rt.app.request(
        `/v1/auth/callback/google?state=${url.searchParams.get("state")}&code=simulated-provider-code`,
        {
          headers: {
            cookie:
              browserCookie +
              "; " +
              (condition === "wrong_cookie"
                ? "better-auth.state=wrong"
                : start.headers
                    .getSetCookie()
                    .map((c) => c.split(";", 1)[0])
                    .join("; ")),
          },
        },
      );
      expect(response.headers.get("location")).not.toContain("signInMethod=connected");
      expect(
        (
          await admin`select id from auth_identities where user_id=${user.userId} and provider_id='google'`
        ).length,
      ).toBe(0);
    }
  });
  test("configured-off survivors do not count and refreshing does not renew authentication age", async () => {
    const user = await fixture(true, "google");
    const rt = runtime();
    await appSql`insert into auth_identities(id,user_id,provider_id,account_id,created_at,updated_at) values(${crypto.randomUUID()},${user.userId},'github',${crypto.randomUUID()},now(),now())`;
    Object.assign(user, await session(user.userId, "google"));
    await expect(
      mutate(user, { kind: "disconnect", provider: "google", usableProviders: ["google"] }),
    ).rejects.toThrow("SIGN_IN_METHOD_LAST_USABLE_METHOD");
    await admin`update auth_sessions set created_at=now()-interval '6 minutes' where id=${user.sessionId}`;
    await rt.adapter.refreshSelectedSession({ token: user.token } as never);
    const result = await rt.app.request("/v1/auth/sign-in-methods", {
      headers: { cookie: await cookie(rt, user.token) },
    });
    expect(result.status).toBe(200);
    expect((await result.json()).freshAuthenticationRequired).toBe(true);
  });
  test("normalized verified provider email matches without transferring another human", async () => {
    const user = await fixture();
    const rt = runtime();
    expect((await oauth(rt, user.email.toUpperCase(), true, "google")).error).toBeNull();
    expect(
      (
        await admin`select user_id from auth_identities where user_id=${user.userId} and provider_id='google'`
      ).length,
    ).toBe(1);
  });
  test("legacy stale view cannot mutate another human at the same revision", async () => {
    const first = await fixture(),
      second = await fixture();
    const rt = runtime();
    expect(first.revision).toBe(second.revision);
    const view = await rt.app.request("/v1/auth/sign-in-methods", {
      headers: { cookie: await cookie(rt, first.token) },
    });
    const projection = await view.json();
    expect(projection.identityId).toBe(first.identityId);
    const headers = {
      cookie: await cookie(rt, second.token),
      origin: "http://opengeni.test",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    };
    for (const [kind, body] of [
      ["connect", { provider: "google" }],
      ["disconnect", { provider: "google" }],
      ["password", { currentPassword: password, newPassword: "must-not-change-123" }],
    ] as const) {
      const response = await rt.app.request(`/v1/auth/sign-in-methods/${kind}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          operationId: crypto.randomUUID(),
          expectedIdentityId: projection.identityId,
          expectedIdentityRevision: projection.identityRevision,
          ...body,
        }),
      });
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe("SIGN_IN_METHOD_IDENTITY_CHANGED");
    }
    expect(
      (await getCanonicalHumanIdentityProjection(client.db, second.userId)).activeIdentity
        .identityRevision,
    ).toBe(second.revision);
  });
  test("raw mixed-case binding, recovery and ID-token paths cannot bypass product policy", async () => {
    const user = await fixture();
    const rt = runtime();
    const cookies = await cookie(rt, user.token);
    await admin`update auth_sessions set created_at=now()-interval '6 minutes' where id=${user.sessionId}`;
    const headers = {
      cookie: cookies,
      origin: "http://opengeni.test",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    };
    for (const providerId of ["credential", "CREDENTIAL", "Google", "GOOGLE", "GitHub"]) {
      const result = await rt.app.request("/v1/identity/login-bindings", {
        method: "POST",
        headers,
        body: JSON.stringify({
          providerId,
          providerAccountId: user.userId,
          expectedIdentityRevision: user.revision,
          reason: "Bypass attempt",
        }),
      });
      expect(result.status).toBe(403);
    }
    const binding = (await getCanonicalHumanIdentityProjection(client.db, user.userId))
      .loginBindings[0]!;
    for (const suffix of ["recovery", "recovery/complete"]) {
      const result = await rt.app.request(`/v1/identity/login-bindings/${binding.id}/${suffix}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ expectedIdentityRevision: user.revision, reason: "Bypass attempt" }),
      });
      expect(result.status).toBe(403);
    }
    for (const provider of ["google", "github"]) {
      const result = await rt.app.request("/v1/auth/sign-in/social", {
        method: "POST",
        headers,
        body: JSON.stringify({ provider, idToken: { token: "replayed-id-token" } }),
      });
      expect(result.status).toBe(403);
      expect((await result.json()).code).toBe("SIGN_IN_METHOD_OAUTH_REDIRECT_REQUIRED");
    }
    expect(
      (await getCanonicalHumanIdentityProjection(client.db, user.userId)).activeIdentity
        .identityRevision,
    ).toBe(user.revision);
  });

  test("runtime role retains the reviewed FORCE-RLS and no-direct-DML posture", async () => {
    await assertRuntimeDatabasePosture(client.db, { rlsStrategy: "force" });
    await expect(
      (async () => await appSql`select * from managed_sign_in_method_operations`)(),
    ).rejects.toThrow("permission denied");
  });
  test("committed password response replays only for same fresh human and exact payload", async () => {
    const user = await fixture();
    const rt = runtime();
    const request = {
      operationId: crypto.randomUUID(),
      expectedIdentityId: user.identityId,
      expectedIdentityRevision: user.revision,
      currentPassword: password,
      newPassword: "replay-password-123",
    };
    const headers = {
      cookie: await cookie(rt, user.token),
      origin: "http://opengeni.test",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    };
    const first = await rt.app.request("/v1/auth/sign-in-methods/password", {
      method: "POST",
      headers,
      body: JSON.stringify(request),
    });
    expect(first.status).toBe(200);
    const result = await first.json();
    const revision = (await getCanonicalHumanIdentityProjection(client.db, user.userId))
      .activeIdentity.identityRevision;
    Object.assign(user, await session(user.userId));
    headers.cookie = await cookie(rt, user.token);
    const replay = await rt.app.request("/v1/auth/sign-in-methods/password", {
      method: "POST",
      headers,
      body: JSON.stringify(request),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(result);
    expect(
      (await getCanonicalHumanIdentityProjection(client.db, user.userId)).activeIdentity
        .identityRevision,
    ).toBe(revision);
    expect(
      rt.messages.filter(
        (message) => message.idempotencyKey === `sign-in-method:${request.operationId}`,
      ).length,
    ).toBe(1);
    const changed = await rt.app.request("/v1/auth/sign-in-methods/password", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...request, newPassword: "altered-password-123" }),
    });
    expect(changed.status).toBe(409);
    const other = await fixture();
    headers.cookie = await cookie(rt, other.token);
    expect(
      (
        await rt.app.request("/v1/auth/sign-in-methods/password", {
          method: "POST",
          headers,
          body: JSON.stringify(request),
        })
      ).status,
    ).toBe(409);
  });
  test("notification outage retains one durable obligation and retries with exact idempotency key", async () => {
    const user = await fixture();
    const rt = runtime();
    const operationId = crypto.randomUUID();
    const sent: ManagedEmailMessage[] = [];
    rt.transport.send = async (message) => {
      sent.push(message);
      throw new Error("simulated delivery acknowledgement lost");
    };
    const response = await rt.app.request("/v1/auth/sign-in-methods/password", {
      method: "POST",
      headers: {
        cookie: await cookie(rt, user.token),
        origin: "http://opengeni.test",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        operationId,
        expectedIdentityId: user.identityId,
        expectedIdentityRevision: user.revision,
        currentPassword: password,
        newPassword: "notification-password-123",
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      reauthenticationRequired: true,
      notification: "outcome_unknown",
    });
    const [obligation] =
      await admin`select notification_status,request_digest,provider from managed_sign_in_method_operations where operation_id=${operationId}`;
    expect(obligation!.notification_status).toBe("outcome_unknown");
    expect(obligation!.request_digest).not.toContain(password);
    await admin`update managed_sign_in_method_operations set available_at=now()-interval '1 second' where operation_id=${operationId}`;
    rt.transport.send = async (message) => {
      sent.push(message);
      return { status: "sent", providerMessageId: "simulated-provider-deduplicated" };
    };
    expect(await deliverManagedSignInNotification(client.db, rt.transport, operationId)).toBe(
      "sent",
    );
    expect(sent.length).toBe(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(
      (
        await admin`select notification_status from managed_sign_in_method_operations where operation_id=${operationId}`
      )[0]!.notification_status,
    ).toBe("sent");
    await deliverManagedSignInNotification(client.db, rt.transport, operationId);
    expect(sent.length).toBe(2);
  });
  test("a transport without idempotency keys attempts a notice once and never repeats it", async () => {
    const user = await fixture();
    const operationId = crypto.randomUUID();
    const [credential] =
      await admin`select password from auth_identities where user_id=${user.userId} and provider_id='credential'`;
    await mutate(user, {
      kind: "password",
      operationId,
      expectedPasswordHash: credential!.password,
      passwordHash: await hashPassword("unkeyed-password-123"),
    });
    const sent: ManagedEmailMessage[] = [];
    // A transport that cannot send at all leaves the notice for a later provider.
    const nothingConfigured: ManagedEmailTransport = {
      sender: "auth@example.test",
      idempotency: { scope: "opengeni-unconfigured-v1", retentionSeconds: 0 },
      send: async (message) => {
        sent.push(message);
        return { status: "failed", errorClass: "provider_not_configured" };
      },
    };
    expect(await deliverManagedSignInNotification(client.db, nothingConfigured, operationId)).toBe(
      "outcome_unknown",
    );
    expect(sent).toHaveLength(0);
    // Plain SMTP sends, but cannot deduplicate: one attempt, whatever came of it.
    const smtp: ManagedEmailTransport = {
      sender: "auth@example.test",
      idempotency: { scope: "smtp-v1-unkeyed", retentionSeconds: 0, unkeyed: true },
      send: async (message) => {
        sent.push(message);
        return { status: "outcome_unknown", errorClass: "smtp_connection_lost_after_data" };
      },
    };
    expect(await deliverManagedSignInNotification(client.db, smtp, operationId)).toBe(
      "outcome_unknown",
    );
    expect(sent).toHaveLength(1);
    const [obligation] = await admin`
      select notification_status, lease_until, provider_scope,
        retry_until < available_at as window_closes_before_next_claim
      from managed_sign_in_method_operations where operation_id=${operationId}`;
    expect(obligation).toMatchObject({
      notification_status: "outcome_unknown",
      lease_until: null,
      provider_scope: "smtp-v1-unkeyed",
      window_closes_before_next_claim: true,
    });
    // One minute later the notice is due again by its schedule, and stays unclaimed.
    await admin`update managed_sign_in_method_operations set
      available_at=available_at-interval '2 minutes', retry_until=retry_until-interval '2 minutes',
      first_attempt_at=first_attempt_at-interval '2 minutes' where operation_id=${operationId}`;
    smtp.send = async (message) => {
      sent.push(message);
      return { status: "sent", providerMessageId: null };
    };
    expect(await deliverManagedSignInNotification(client.db, smtp, operationId)).toBe(
      "outcome_unknown",
    );
    expect(sent).toHaveLength(1);
  });
  test("an SES notice whose outcome was lost is never sent again", async () => {
    const user = await fixture();
    const rt = runtime();
    const operationId = crypto.randomUUID();
    let calls = 0;
    const ses = new SesManagedEmailTransport(
      {
        send: async () => {
          calls += 1;
          // SES accepted the first send, but its answer never arrived.
          if (calls === 1) throw new Error("simulated acknowledgement lost");
          return { kind: "sent", messageId: "ses-late" };
        },
      },
      rt.transport.sender,
      "eu-west-1",
      undefined,
      { warn: () => undefined, error: () => undefined },
    );
    Object.assign(rt.transport, { idempotency: ses.idempotency });
    rt.transport.send = (message) => ses.send(message);
    const response = await rt.app.request("/v1/auth/sign-in-methods/password", {
      method: "POST",
      headers: {
        cookie: await cookie(rt, user.token),
        origin: "http://opengeni.test",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        operationId,
        expectedIdentityId: user.identityId,
        expectedIdentityRevision: user.revision,
        currentPassword: password,
        newPassword: "ses-notification-password-123",
      }),
    });
    expect(response.status).toBe(200);
    expect((await response.json()).notification).toBe("outcome_unknown");
    expect(calls).toBe(1);
    // The next drain, a minute later, is past SES's window and sends nothing.
    await Bun.sleep(1_100);
    await admin`update managed_sign_in_method_operations set available_at=now()-interval '1 second' where operation_id=${operationId}`;
    expect(await deliverManagedSignInNotification(client.db, rt.transport, operationId)).toBe(
      "outcome_unknown",
    );
    expect(calls).toBe(1);
  });
  test("crash-recovery notification claims reject provider changes and expired idempotency windows", async () => {
    const user = await fixture();
    const operationId = crypto.randomUUID();
    const [credential] =
      await admin`select password from auth_identities where user_id=${user.userId} and provider_id='credential'`;
    await mutate(user, {
      kind: "password",
      operationId,
      expectedPasswordHash: credential!.password,
      passwordHash: await hashPassword("crash-password-123"),
    });
    const [claimed] =
      await appSql`select claim_managed_sign_in_notification(${operationId}::uuid,'auth@example.test','original-provider',600) claim`;
    expect(claimed!.claim.operationId).toBe(operationId);
    await admin`update managed_sign_in_method_operations set lease_until=now()-interval '1 second',available_at=now()-interval '1 second' where operation_id=${operationId}`;
    const [wrongProvider] =
      await appSql`select claim_managed_sign_in_notification(${operationId}::uuid,'auth@example.test','changed-provider',600) claim`;
    expect(wrongProvider!.claim).toBeNull();
    await admin`update managed_sign_in_method_operations set retry_until=now()-interval '1 second' where operation_id=${operationId}`;
    const [expired] =
      await appSql`select claim_managed_sign_in_notification(${operationId}::uuid,'auth@example.test','original-provider',600) claim`;
    expect(expired!.claim).toBeNull();
  });
  test("concurrent removals leave one usable method and a social-only human can set a password", async () => {
    const user = await fixture(true, "google");
    await appSql`insert into auth_identities(id,user_id,provider_id,account_id,created_at,updated_at) values(${crypto.randomUUID()},${user.userId},'github',${crypto.randomUUID()},now(),now())`;
    Object.assign(user, await session(user.userId, "google"));
    const outcomes = await Promise.allSettled([
      mutate(user, { kind: "disconnect", provider: "google" }),
      mutate(user, { kind: "disconnect", provider: "github" }),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled").length).toBe(1);
    const [remaining] =
      await admin`select provider_id from auth_identities where user_id=${user.userId}`;
    expect(remaining).toBeDefined();
    Object.assign(user, await session(user.userId, remaining!.provider_id));
    await mutate(user, {
      kind: "password",
      expectedPasswordHash: null,
      passwordHash: await hashPassword("new-social-password-123"),
    });
    expect(
      (await getCanonicalHumanIdentityProjection(client.db, user.userId)).loginBindings.some(
        (b) => b.providerId === "credential" && b.status === "active",
      ),
    ).toBe(true);
  });
  test("requires BOTH provider and local email verification, without trusted-provider bypass", async () => {
    const rt = runtime();
    for (const provider of ["google", "github"] as const)
      for (const local of [true, false])
        for (const incoming of [true, false, undefined]) {
          const user = await fixture(local);
          const result = await oauth(rt, user.email, incoming, provider);
          expect(result.error === null).toBe(Boolean(local && incoming));
          const accounts =
            await admin`select user_id from auth_identities where user_id=${user.userId} and provider_id=${provider}`;
          expect(accounts.length).toBe(local && incoming ? 1 : 0);
          expect(
            (await admin`select email_verified from auth_users where id=${user.userId}`)[0]!
              .email_verified,
          ).toBe(local);
        }
    expect((await rt.auth.$context).trustedProviders).toEqual([]);
  });
  test("disconnect suppresses implicit relinking and session synchronization never revives revocation", async () => {
    const user = await fixture();
    const rt = runtime();
    expect((await oauth(rt, user.email, true, "google")).error).toBeNull();
    Object.assign(user, await session(user.userId));
    await mutate(user, { kind: "disconnect", provider: "google" });
    expect((await oauth(rt, user.email, true, "google")).error).not.toBeNull();
    await synchronizeCanonicalHumanLoginBindings(client.db, user.userId);
    const projection = await getCanonicalHumanIdentityProjection(client.db, user.userId);
    expect(projection.loginBindings.find((b) => b.providerId === "google")?.status).toBe("revoked");
    expect((await admin`select id from auth_sessions where user_id=${user.userId}`).length).toBe(0);
  });
  test("last usable method and stale authentication are rejected transactionally", async () => {
    const single = await fixture(true, "google");
    await expect(mutate(single, { kind: "disconnect", provider: "google" })).rejects.toThrow(
      "SIGN_IN_METHOD_LAST_USABLE_METHOD",
    );
    await admin`update auth_sessions set created_at=now()-interval '6 minutes' where id=${single.sessionId}`;
    await expect(mutate(single, { kind: "connect", provider: "github" })).rejects.toThrow(
      "SIGN_IN_METHOD_REAUTHENTICATION_REQUIRED",
    );
    expect(
      (await getCanonicalHumanIdentityProjection(client.db, single.userId)).activeIdentity.status,
    ).toBe("active");
  });
  test("password updates fence concurrent old-hash proof and revoke every session", async () => {
    const user = await fixture();
    await session(user.userId);
    const [credential] =
      await admin`select password from auth_identities where user_id=${user.userId} and provider_id='credential'`;
    await expect(
      mutate(user, {
        kind: "password",
        expectedPasswordHash: "stale",
        passwordHash: await hashPassword("replacement-password"),
      }),
    ).rejects.toThrow("SIGN_IN_METHOD_PASSWORD_CHANGED");
    const hash = await hashPassword("replacement-password");
    const outcomes = await Promise.allSettled([
      mutate(user, {
        kind: "password",
        expectedPasswordHash: credential!.password,
        passwordHash: hash,
      }),
      mutate(user, {
        kind: "password",
        expectedPasswordHash: credential!.password,
        passwordHash: hash,
      }),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled").length).toBe(1);
    expect((await admin`select id from auth_sessions where user_id=${user.userId}`).length).toBe(0);
  });
  test("provider account collisions never merge or dispute unrelated humans", async () => {
    const first = await fixture();
    const second = await fixture();
    const account = crypto.randomUUID();
    await appSql`insert into auth_identities(id,user_id,provider_id,account_id,created_at,updated_at) values(${crypto.randomUUID()},${first.userId},'google',${account},now(),now())`;
    await expect(
      (async () =>
        await appSql`insert into auth_identities(id,user_id,provider_id,account_id,created_at,updated_at) values(${crypto.randomUUID()},${second.userId},'google',${account},now(),now())`)(),
    ).rejects.toThrow("SIGN_IN_METHOD_ACCOUNT_COLLISION");
    expect(
      (await getCanonicalHumanIdentityProjection(client.db, first.userId)).activeIdentity.status,
    ).toBe("active");
    expect(
      (await getCanonicalHumanIdentityProjection(client.db, second.userId)).activeIdentity.status,
    ).toBe("active");
  });
  test("personal API lists no tokens, blocks raw provider mutations, checks current password and sends notification", async () => {
    const user = await fixture();
    const rt = runtime();
    const cookies = await cookie(rt, user.token);
    const list = await rt.app.request("/v1/auth/sign-in-methods", { headers: { cookie: cookies } });
    expect(list.status).toBe(200);
    const body = await list.json();
    expect(body.methods.find((m: any) => m.provider === "credential").connected).toBe(true);
    expect(JSON.stringify(body)).not.toContain(user.token);
    const headers = {
      cookie: cookies,
      origin: "http://opengeni.test",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    };
    for (const path of [
      "link-social",
      "unlink-account",
      "set-password",
      "change-password",
      "list-accounts",
    ]) {
      expect(
        (await rt.app.request(`/v1/auth/${path}`, { method: "POST", headers, body: "{}" })).status,
      ).toBe(403);
    }
    const request = {
      operationId: crypto.randomUUID(),
      expectedIdentityId: user.identityId,
      expectedIdentityRevision: user.revision,
      newPassword: "updated-password-123",
    };
    const wrong = await rt.app.request("/v1/auth/sign-in-methods/password", {
      method: "POST",
      headers,
      body: JSON.stringify(request),
    });
    expect(wrong.status).toBe(403);
    const result = await rt.app.request("/v1/auth/sign-in-methods/password", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...request, currentPassword: password }),
    });
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ reauthenticationRequired: true, notification: "sent" });
    expect(rt.messages.filter((m) => m.kind === "sign_in_method_changed").length).toBe(1);
  });
  test("explicit reconnect requires consumed OAuth state and provider proof", async () => {
    const user = await fixture();
    const rt = runtime();
    const providerAccountId = crypto.randomUUID();
    await oauth(rt, user.email, true, "google", providerAccountId);
    Object.assign(user, await session(user.userId));
    await mutate(user, { kind: "disconnect", provider: "google" });
    Object.assign(user, await session(user.userId));
    rt.messages.length = 0;
    const cookies = await cookie(rt, user.token);
    const start = await rt.app.request("/v1/auth/sign-in-methods/connect", {
      method: "POST",
      headers: {
        cookie: cookies,
        origin: "http://opengeni.test",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        provider: "google",
        operationId: crypto.randomUUID(),
        expectedIdentityId: user.identityId,
        expectedIdentityRevision: user.revision,
      }),
    });
    expect(start.status).toBe(200);
    const url = new URL((await start.json()).url);
    const provider = (await rt.auth.$context).socialProviders.find((p) => p.id === "google")!;
    provider.validateAuthorizationCode = async () => ({
      accessToken: "test-provider-token",
      tokenType: "Bearer",
    });
    provider.getUserInfo = async () => ({
      user: { name: "Test", email: user.email, emailVerified: true },
      data: providerSubject(providerAccountId),
    });
    const stateCookies =
      (await cookie(rt, user.token)) +
      "; " +
      start.headers
        .getSetCookie()
        .map((c) => c.split(";", 1)[0])
        .join("; ");
    const callback = `/v1/auth/callback/google?state=${url.searchParams.get("state")}&code=simulated-provider-code`;
    const response = await rt.app.request(callback, { headers: { cookie: stateCookies } });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("signInMethod=connected");
    expect(
      (
        await admin`select id from auth_identities where user_id=${user.userId} and provider_id='google'`
      ).length,
    ).toBe(1);
    const binding = (
      await getCanonicalHumanIdentityProjection(client.db, user.userId)
    ).loginBindings.find((b) => b.providerId === "google");
    expect(binding?.providerAccountId).toBe(providerAccountId);
    expect(binding?.status).toBe("active");
    expect((await admin`select id from auth_sessions where user_id=${user.userId}`).length).toBe(0);
    expect(rt.messages.filter((m) => m.kind === "sign_in_method_changed").length).toBe(1);
    const replay = await rt.app.request(callback, { headers: { cookie: stateCookies } });
    expect(replay.headers.get("location")).not.toContain("signInMethod=connected");
  });
  test("unverified explicit OAuth proof cannot clear suppression", async () => {
    const user = await fixture();
    const rt = runtime();
    await oauth(rt, user.email, true, "github");
    Object.assign(user, await session(user.userId));
    await mutate(user, { kind: "disconnect", provider: "github" });
    Object.assign(user, await session(user.userId));
    const start = await rt.app.request("/v1/auth/sign-in-methods/connect", {
      method: "POST",
      headers: {
        cookie: await cookie(rt, user.token),
        origin: "http://opengeni.test",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        provider: "github",
        operationId: crypto.randomUUID(),
        expectedIdentityId: user.identityId,
        expectedIdentityRevision: user.revision,
      }),
    });
    expect(start.status).toBe(200);
    const url = new URL((await start.json()).url);
    const provider = (await rt.auth.$context).socialProviders.find((p) => p.id === "github")!;
    provider.validateAuthorizationCode = async () => ({
      accessToken: "test-provider-token",
      tokenType: "Bearer",
    });
    provider.getUserInfo = async () => ({
      user: { name: "Test", email: user.email, emailVerified: false },
      data: providerSubject(crypto.randomUUID()),
    });
    const result = await rt.app.request(
      `/v1/auth/callback/github?state=${url.searchParams.get("state")}&code=simulated-provider-code`,
      {
        headers: {
          cookie:
            (await cookie(rt, user.token)) +
            "; " +
            start.headers
              .getSetCookie()
              .map((c) => c.split(";", 1)[0])
              .join("; "),
        },
      },
    );
    expect(result.headers.get("location")).toContain("signInMethod=error");
    expect(
      (
        await admin`select id from auth_identities where user_id=${user.userId} and provider_id='github'`
      ).length,
    ).toBe(0);
    expect(
      (await getCanonicalHumanIdentityProjection(client.db, user.userId)).loginBindings.find(
        (b) => b.providerId === "github",
      )?.status,
    ).toBe("revoked");
  });
  for (const mode of ["dual", "broker"] as const)
    test(`${mode}: selected actor proof, CSRF and session-set invalidation`, async () => {
      const user = await fixture();
      const rt = runtime(mode);
      const authority = crypto.randomUUID() + crypto.randomUUID(),
        authorityHash = managedAuthSha256(authority);
      const projection = await bootstrapManagedAuthSessionSet(client.db, {
        authorityHash,
        csrfHash: managedAuthCsrfHash(authority),
        authSessionId: user.sessionId,
        mode,
        operationId: crypto.randomUUID(),
        requestDigest: managedAuthSha256(crypto.randomUUID()),
        expectedGeneration: "1",
        expectedActorEpoch: "1",
      });
      const headers = {
        cookie: `${MANAGED_AUTH_SESSION_SET_COOKIE}=${authority}`,
        origin: "http://opengeni.test",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        "x-opengeni-actor-epoch": projection.actorEpoch,
        "x-opengeni-session-csrf": managedAuthCsrfToken(
          "managed-sign-in-test-secret-at-least-32-bytes",
          authority,
          projection.generation,
        ),
      };
      const body = JSON.stringify({
        provider: "google",
        operationId: crypto.randomUUID(),
        expectedIdentityId: user.identityId,
        expectedIdentityRevision: user.revision,
      });
      const csrf = await rt.app.request("/v1/auth/sign-in-methods/connect", {
        method: "POST",
        headers: { ...headers, "x-opengeni-session-csrf": "wrong" },
        body,
      });
      expect(csrf.status).toBe(403);
      const start = await rt.app.request("/v1/auth/sign-in-methods/connect", {
        method: "POST",
        headers,
        body,
      });
      expect(start.status).toBe(200);
      const url = new URL((await start.json()).url);
      const provider = (await rt.auth.$context).socialProviders.find((p) => p.id === "google")!;
      provider.validateAuthorizationCode = async () => ({
        accessToken: "test-provider-token",
        tokenType: "Bearer",
      });
      provider.getUserInfo = async () => ({
        user: { name: "Test", email: user.email, emailVerified: true },
        data: providerSubject(crypto.randomUUID()),
      });
      const result = await rt.app.request(
        `/v1/auth/callback/google?state=${url.searchParams.get("state")}&code=simulated-provider-code`,
        {
          headers: {
            cookie: [
              headers.cookie,
              ...start.headers.getSetCookie().map((c) => c.split(";", 1)[0]),
            ].join("; "),
          },
        },
      );
      expect(result.headers.get("location")).toContain("signInMethod=connected");
      const snapshot = await getManagedAuthSessionSetSnapshot(client.db, {
        authorityHash,
        mode,
        readOnly: true,
      });
      expect(snapshot?.projection.slots[0]?.state).toBe("reauth_required");
      expect(snapshot?.projection.actorEpoch).not.toBe(projection.actorEpoch);
    });
  for (const mode of ["dual", "broker"] as const)
    test(`${mode}: approving an app needs the selected account's proof, and the app then works`, async () => {
      const user = await fixture();
      const rt = runtime(mode);
      const authority = crypto.randomUUID() + crypto.randomUUID();
      const projection = await bootstrapManagedAuthSessionSet(client.db, {
        authorityHash: managedAuthSha256(authority),
        csrfHash: managedAuthCsrfHash(authority),
        authSessionId: user.sessionId,
        mode,
        operationId: crypto.randomUUID(),
        requestDigest: managedAuthSha256(crypto.randomUUID()),
        expectedGeneration: "1",
        expectedActorEpoch: "1",
      });
      const page = {
        cookie: `${MANAGED_AUTH_SESSION_SET_COOKIE}=${authority}`,
        origin: "http://opengeni.test",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      };
      const proof = {
        "x-opengeni-actor-epoch": projection.actorEpoch,
        "x-opengeni-session-csrf": managedAuthCsrfToken(
          "managed-sign-in-test-secret-at-least-32-bytes",
          authority,
          projection.generation,
        ),
      };
      const redirectUri = "opengeni://auth/callback";
      const codeVerifier = "v".repeat(64);
      const approve = async (headers: Record<string, string>) =>
        await rt.app.request("/v1/native-app/authorize", {
          method: "POST",
          headers: { ...page, ...headers },
          body: JSON.stringify({
            redirectUri,
            codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
            codeChallengeMethod: "S256",
            platform: "ios",
          }),
        });
      expect((await approve({})).status).toBe(403);
      expect((await approve({ ...proof, "x-opengeni-session-csrf": "wrong" })).status).toBe(403);
      expect((await approve({ ...proof, origin: "https://elsewhere.test" })).status).toBe(403);
      const approved = await approve(proof);
      expect(approved.status).toBe(200);
      const exchanged = await rt.app.request("/v1/native-app/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: new URL((await approved.json()).redirectUrl).searchParams.get("code"),
          codeVerifier,
          redirectUri,
        }),
      });
      expect(exchanged.status).toBe(200);
      const { accessToken } = await exchanged.json();
      const used = await rt.app.request("/v1/access/me", {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      expect(used.status).toBe(200);
    });
  test("an in-flight selected-actor mutation fences an OAuth connect callback", async () => {
    const user = await fixture();
    const rt = runtime("broker");
    const authority = crypto.randomUUID() + crypto.randomUUID(),
      authorityHash = managedAuthSha256(authority);
    const projection = await bootstrapManagedAuthSessionSet(client.db, {
      authorityHash,
      csrfHash: managedAuthCsrfHash(authority),
      authSessionId: user.sessionId,
      mode: "broker",
      operationId: crypto.randomUUID(),
      requestDigest: managedAuthSha256(crypto.randomUUID()),
      expectedGeneration: "1",
      expectedActorEpoch: "1",
    });
    const headers = {
      cookie: `${MANAGED_AUTH_SESSION_SET_COOKIE}=${authority}`,
      origin: "http://opengeni.test",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      "x-opengeni-actor-epoch": projection.actorEpoch,
      "x-opengeni-session-csrf": managedAuthCsrfToken(
        "managed-sign-in-test-secret-at-least-32-bytes",
        authority,
        projection.generation,
      ),
    };
    const start = await rt.app.request("/v1/auth/sign-in-methods/connect", {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "github",
        operationId: crypto.randomUUID(),
        expectedIdentityId: user.identityId,
        expectedIdentityRevision: user.revision,
      }),
    });
    expect(start.status).toBe(200);
    const url = new URL((await start.json()).url);
    const requestId = crypto.randomUUID();
    await acquireManagedAuthActorMutationLease(client.db, {
      authorityHash,
      actorEpoch: projection.actorEpoch,
      requestId,
      leaseSeconds: 30,
    });
    try {
      const provider = (await rt.auth.$context).socialProviders.find((p) => p.id === "github")!;
      provider.validateAuthorizationCode = async () => ({
        accessToken: "test-provider-token",
        tokenType: "Bearer",
      });
      provider.getUserInfo = async () => ({
        user: { name: "Test", email: user.email, emailVerified: true },
        data: providerSubject(crypto.randomUUID()),
      });
      await rt.app.request(
        `/v1/auth/callback/github?state=${url.searchParams.get("state")}&code=simulated-provider-code`,
        {
          headers: {
            cookie: [
              headers.cookie,
              ...start.headers.getSetCookie().map((c) => c.split(";", 1)[0]),
            ].join("; "),
          },
        },
      );
      expect(
        (
          await admin`select id from auth_identities where user_id=${user.userId} and provider_id='github'`
        ).length,
      ).toBe(0);
      expect(
        (await getCanonicalHumanIdentityProjection(client.db, user.userId)).activeIdentity
          .identityRevision,
      ).toBe(user.revision);
    } finally {
      await releaseManagedAuthActorMutationLease(client.db, { authorityHash, requestId });
    }
  });
  test("a reset link is used up only together with the password change", async () => {
    const rt = runtime("broker");
    const user = await fixture();
    const authority = crypto.randomUUID() + crypto.randomUUID(),
      authorityHash = managedAuthSha256(authority);
    const projection = await bootstrapManagedAuthSessionSet(client.db, {
      authorityHash,
      csrfHash: managedAuthCsrfHash(authority),
      authSessionId: user.sessionId,
      mode: "broker",
      operationId: crypto.randomUUID(),
      requestDigest: managedAuthSha256(crypto.randomUUID()),
      expectedGeneration: "1",
      expectedActorEpoch: "1",
    });
    const headers = {
      // The link may be opened in the browser the person is signed in to.
      cookie: `${MANAGED_AUTH_SESSION_SET_COOKIE}=${authority}`,
      origin: "http://opengeni.test",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    };
    await rt.app.request("/v1/auth/request-password-reset", {
      method: "POST",
      headers,
      body: JSON.stringify({ email: user.email }),
    });
    await settleDeferredManagedAuthEmails();
    const token = rt.messages
      .find((message) => message.kind === "password_reset")!
      .text.match(/reset-password\/([^?\s]+)/u)![1]!;
    const reset = async () =>
      await rt.app.request("/v1/auth/reset-password", {
        method: "POST",
        headers,
        body: JSON.stringify({ token, newPassword: "fixture-password-456" }),
      });
    const stored = async () =>
      (
        await admin<{ password: string; sessions: number }[]>`
          select password, (select count(*)::int from auth_sessions where user_id=${user.userId}) as sessions
          from auth_identities where user_id=${user.userId} and provider_id='credential'`
      )[0]!;
    const before = await stored();

    // Another request is still using the person's session.
    const requestId = crypto.randomUUID();
    await acquireManagedAuthActorMutationLease(client.db, {
      authorityHash,
      actorEpoch: projection.actorEpoch,
      requestId,
      leaseSeconds: 30,
    });
    try {
      const refused = await reset();
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: "PASSWORD_RESET_BUSY" });
      expect(await stored()).toEqual(before);
    } finally {
      await releaseManagedAuthActorMutationLease(client.db, { authorityHash, requestId });
    }

    expect((await reset()).status).toBe(200);
    const after = await stored();
    expect(after.password).not.toBe(before.password);
    expect(after.sessions).toBe(0);
    expect((await reset()).status).toBe(400);
  }, 60_000);
});
