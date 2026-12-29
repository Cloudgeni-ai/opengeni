import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import postgres from "postgres";
import {
  createDb,
  saveEntraSsoConnection,
  updateEntraSsoConnection,
  type DbClient,
} from "@opengeni/db";
import {
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "@opengeni/db/canonical-human-identities";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import type { ManagedEmailMessage, ManagedEmailTransport } from "@opengeni/core";
import { isPasskeyOnlyAccountEmail } from "@opengeni/contracts/managed-sign-in-methods";
import { createManagedAuth, hashManagedAuthPassword } from "../src/auth/managed-auth";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";
import { createApp } from "../src/app";
import { createBetterAuthSessionAdapter } from "../src/auth/managed-auth-session-adapter";
import {
  createSoftwarePasskey,
  softwarePasskeyAssertion,
  softwarePasskeyRegistration,
  type SoftwarePasskey,
} from "./helpers/software-passkey";

const ORIGIN = "https://opengeni.test";
let shared: SharedTestDatabase | undefined;
let client: DbClient;
let admin: postgres.Sql;

beforeAll(async () => {
  shared = (await acquireSharedTestDatabase("managed-passkeys")) ?? undefined;
  if (!shared) throw new Error("Managed passkey integration requires PostgreSQL");
  admin = shared.admin;
  client = createDb(shared.appUrl, { max: 8, rlsStrategy: "force" });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

function runtime(overrides: Record<string, unknown> = {}) {
  const messages: ManagedEmailMessage[] = [];
  const transport: ManagedEmailTransport = {
    sender: "auth@example.test",
    idempotency: { scope: "test:passkeys", retentionSeconds: 86400 },
    send: async (message: ManagedEmailMessage) => {
      messages.push(message);
      return { status: "sent" as const, providerMessageId: null };
    },
  };
  const settings = testSettings({
    databaseUrl: shared!.appUrl,
    productAccessMode: "managed",
    managedAuthSessionSetMode: "legacy",
    publicBaseUrl: ORIGIN,
    betterAuthSecret: "managed-passkey-test-secret-at-least-32-bytes",
    managedAuthRequireEmailVerification: false,
    managedAuthPasskeySignUpEnabled: true,
    ...overrides,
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
    workflowClient: { startAccountDeletion: async () => {} } as never,
  });
  return { app, auth, adapter, messages };
}
type Runtime = ReturnType<typeof runtime>;

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return {
    origin: ORIGIN,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
    ...extra,
  };
}

async function post(rt: Runtime, path: string, body: unknown, extra: Record<string, string> = {}) {
  return await rt.app.request(path, {
    method: "POST",
    headers: headers(extra),
    body: JSON.stringify(body),
  });
}

function sessionCookie(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";", 1)[0]!)
    .filter((cookie) => !cookie.endsWith("="))
    .join("; ");
}

async function signUp(rt: Runtime, name = "Passkey Person") {
  const passkey = createSoftwarePasskey();
  const options = await post(rt, "/v1/auth/passkey/sign-up/options", { name });
  expect(options.status).toBe(200);
  const ceremony = (await options.json()) as {
    challengeId: string;
    options: Record<string, unknown>;
  };
  expect(ceremony.options).toMatchObject({
    rp: { id: "opengeni.test", name: "Opengeni" },
    attestation: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  const response = await post(rt, "/v1/auth/passkey/sign-up", {
    challengeId: ceremony.challengeId,
    response: softwarePasskeyRegistration(passkey, ceremony.options, {
      origin: ORIGIN,
      aaguid: "d548826e-79b4-db40-a3d8-11116f7e8349",
      flags: { backedUp: true },
    }),
  });
  return { passkey, response };
}

async function signIn(
  rt: Runtime,
  passkey: SoftwarePasskey,
  input: { flags?: { userVerified?: boolean }; origin?: string; crossOrigin?: boolean } = {},
) {
  const options = await post(rt, "/v1/auth/passkey/sign-in/options", {});
  expect(options.status).toBe(200);
  const ceremony = (await options.json()) as {
    challengeId: string;
    options: Record<string, unknown>;
  };
  const response = await post(rt, "/v1/auth/passkey/sign-in", {
    challengeId: ceremony.challengeId,
    response: softwarePasskeyAssertion(passkey, ceremony.options, {
      origin: input.origin ?? ORIGIN,
      ...(input.flags ? { flags: input.flags } : {}),
      ...(input.crossOrigin ? { crossOrigin: true } : {}),
    }),
  });
  return { ceremony, response };
}

async function methods(rt: Runtime, cookie: string) {
  const response = await rt.app.request("/v1/auth/sign-in-methods", { headers: { cookie } });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    email: string;
    identityId: string;
    identityRevision: number;
    methods: { provider: string; connected: boolean; available: boolean }[];
    passkeys: { id: string; name: string; backedUp: boolean; lastUsedAt: string | null }[];
    passkeysAvailable: boolean;
    canRemovePasskey: boolean;
  };
}

async function passwordFixture(domain = "example.test") {
  const userId = crypto.randomUUID();
  const email = `${userId}@${domain}`;
  await admin`insert into auth_users(id,name,email,email_verified) values(${userId},'Password Person',${email},true)`;
  await admin`insert into auth_identities(id,user_id,provider_id,account_id,password,created_at,updated_at)
    values(${crypto.randomUUID()},${userId},'credential',${userId},${await hashManagedAuthPassword("fixture-password-123")},now(),now())`;
  await synchronizeCanonicalHumanLoginBindings(client.db, userId);
  const projection = await getCanonicalHumanIdentityProjection(client.db, userId);
  const binding = projection.loginBindings.find((b) => b.providerId === "credential")!;
  const token = crypto.randomUUID();
  await admin`insert into auth_sessions(id,user_id,token,expires_at,identity_id,identity_revision,auth_revision,login_binding_id,login_binding_revision)
    values(${crypto.randomUUID()},${userId},${token},now()+interval '1 hour',${projection.activeIdentity.id},${projection.activeIdentity.identityRevision},${projection.activeIdentity.authRevision},${binding.id},${binding.revision})`;
  return { userId, email, token };
}

async function legacyCookie(rt: Runtime, token: string) {
  return (await rt.adapter.createLegacySelectedSessionCookies({ token } as never, null))
    .map((cookie) => cookie.split(";", 1)[0])
    .join("; ");
}

async function addPasskey(rt: Runtime, cookie: string) {
  const before = await methods(rt, cookie);
  const options = await post(rt, "/v1/auth/sign-in-methods/passkey/options", {}, { cookie });
  expect(options.status).toBe(200);
  const ceremony = (await options.json()) as {
    challengeId: string;
    options: Record<string, unknown>;
  };
  const passkey = createSoftwarePasskey();
  const response = await post(
    rt,
    "/v1/auth/sign-in-methods/passkey",
    {
      operationId: crypto.randomUUID(),
      expectedIdentityId: before.identityId,
      expectedIdentityRevision: before.identityRevision,
      challengeId: ceremony.challengeId,
      response: softwarePasskeyRegistration(passkey, ceremony.options, { origin: ORIGIN }),
      name: "Work laptop",
    },
    { cookie },
  );
  return { passkey, response };
}

describe("passkey sign-in and passkey-only accounts", () => {
  test("an address taken off the allowed list gets a typed refusal, not a generic one", async () => {
    const rt = runtime();
    const person = await passwordFixture();
    const { passkey, response } = await addPasskey(rt, await legacyCookie(rt, person.token));
    expect(response.status).toBe(200);

    const restricted = runtime({ allowedUserEmails: ["someone-else@example.test"] });
    const refused = await signIn(restricted, passkey);
    expect(refused.response.status).toBe(403);
    expect(await refused.response.json()).toEqual({
      code: "SIGN_IN_EMAIL_NOT_ALLOWED",
      message: "This email can't sign in here",
    });
    expect(sessionCookie(refused.response)).not.toContain("session_token=");
  }, 60_000);

  test("the client config offers passkeys only on a secure address, and sign-up only when enabled", async () => {
    const config = async (rt: Runtime) =>
      (
        (await (await rt.app.request("/v1/config/client")).json()) as {
          auth: Record<string, unknown>;
        }
      ).auth;
    expect(await config(runtime())).toMatchObject({ passkeySignIn: true, passkeySignUp: true });
    expect(await config(runtime({ managedAuthPasskeySignUpEnabled: false }))).toMatchObject({
      passkeySignIn: true,
      passkeySignUp: false,
    });
    expect(await config(runtime({ allowedUserEmails: ["someone@example.test"] }))).toMatchObject({
      passkeySignIn: true,
      passkeySignUp: false,
    });
    const insecure = runtime({ publicBaseUrl: "http://opengeni.test" });
    expect(await config(insecure)).toMatchObject({ passkeySignIn: false, passkeySignUp: false });
    expect((await post(insecure, "/v1/auth/passkey/sign-in/options", {})).status).toBe(404);
  });

  test("creates an account with only a passkey, signs in with it, and never reuses a ceremony", async () => {
    const rt = runtime();
    const { passkey, response } = await signUp(rt);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ signedIn: true });
    const cookie = sessionCookie(response);
    expect(cookie).toContain("session_token=");

    const account = await methods(rt, cookie);
    expect(isPasskeyOnlyAccountEmail(account.email)).toBe(true);
    expect(account.passkeysAvailable).toBe(true);
    expect(account.passkeys).toHaveLength(1);
    expect(account.passkeys[0]).toMatchObject({ name: "Bitwarden", backedUp: true });
    // The only passkey is the only way in, and an account without an email
    // address can't add a password or a provider account.
    expect(account.canRemovePasskey).toBe(false);
    expect(account.methods.every((method) => !method.available)).toBe(true);
    const [user] = await admin<{ name: string; emailVerified: boolean }[]>`
      select name, email_verified as "emailVerified" from auth_users where email = ${account.email}`;
    expect(user).toEqual({ name: "Passkey Person", emailVerified: true });

    const first = await signIn(rt, passkey);
    expect(first.response.status).toBe(200);
    expect(sessionCookie(first.response)).toContain("session_token=");
    const [stored] = await admin<{ counter: string; lastUsedAt: Date | null }[]>`
      select counter::text, last_used_at as "lastUsedAt" from auth_passkeys where credential_id = ${passkey.credentialId}`;
    expect(stored?.counter).toBe(String(passkey.counter));
    expect(stored?.lastUsedAt).not.toBeNull();

    // The same challenge answers once.
    const replay = await post(rt, "/v1/auth/passkey/sign-in", {
      challengeId: first.ceremony.challengeId,
      response: softwarePasskeyAssertion(passkey, first.ceremony.options, { origin: ORIGIN }),
    });
    expect(replay.status).toBe(422);
    expect(await replay.json()).toMatchObject({ code: "PASSKEY_CEREMONY_EXPIRED" });
  });

  test("refuses foreign origins, unknown passkeys and passkeys without user verification", async () => {
    const rt = runtime();
    const { passkey, response } = await signUp(rt);
    expect(response.status).toBe(200);

    const foreign = await rt.app.request("/v1/auth/passkey/sign-in/options", {
      method: "POST",
      headers: { ...headers(), origin: "https://elsewhere.test" },
      body: "{}",
    });
    expect(foreign.status).toBe(403);

    // A response signed for another origin fails verification.
    const phished = await signIn(rt, passkey, { origin: "https://elsewhere.test" });
    expect(phished.response.status).toBe(422);
    expect(await phished.response.json()).toMatchObject({ code: "PASSKEY_NOT_VERIFIED" });

    // A ceremony another site ran in a frame of this page is refused.
    const framed = await signIn(rt, passkey, { crossOrigin: true });
    expect(framed.response.status).toBe(422);
    expect(await framed.response.json()).toMatchObject({ code: "PASSKEY_NOT_VERIFIED" });
    expect(sessionCookie(framed.response)).toBe("");

    const unverified = await signIn(rt, passkey, { flags: { userVerified: false } });
    expect(unverified.response.status).toBe(422);
    expect(await unverified.response.json()).toMatchObject({ code: "PASSKEY_NOT_VERIFIED" });
    expect(sessionCookie(unverified.response)).toBe("");

    const stranger = await signIn(rt, createSoftwarePasskey());
    expect(stranger.response.status).toBe(422);
    expect(await stranger.response.json()).toMatchObject({ code: "PASSKEY_UNKNOWN_CREDENTIAL" });
  });

  test("sign-up follows the deployment's switches", async () => {
    const disabled = runtime({ managedAuthPasskeySignUpEnabled: false });
    const refused = await post(disabled, "/v1/auth/passkey/sign-up/options", { name: "Nobody" });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "PASSKEY_SIGN_UP_UNAVAILABLE" });

    const paused = runtime({ managedAuthNewSignupsEnabled: false });
    expect(
      (await post(paused, "/v1/auth/passkey/sign-up/options", { name: "Nobody" })).status,
    ).toBe(403);
  });

  test("a password account adds a passkey, signs in with it, and may remove it", async () => {
    const rt = runtime();
    const person = await passwordFixture();
    const cookie = await legacyCookie(rt, person.token);
    const { passkey, response } = await addPasskey(rt, cookie);
    expect(response.status).toBe(200);
    // The first passkey is a new sign-in method: every session ends, and the
    // person is told by email.
    expect(await response.json()).toEqual({ reauthenticationRequired: true, notification: "sent" });
    expect(rt.messages.at(-1)).toMatchObject({ to: person.email, kind: "sign_in_method_changed" });
    expect(rt.messages.at(-1)?.text).toContain("passkey");

    const signedIn = await signIn(rt, passkey);
    expect(signedIn.response.status).toBe(200);
    const fresh = sessionCookie(signedIn.response);
    const account = await methods(rt, fresh);
    expect(account.passkeys).toEqual([
      expect.objectContaining({ name: "Work laptop", backedUp: false }),
    ]);
    expect(account.canRemovePasskey).toBe(true);

    // A second passkey doesn't sign anyone out.
    const second = await addPasskey(rt, fresh);
    expect(await second.response.json()).toMatchObject({ reauthenticationRequired: false });

    const removed = await post(
      rt,
      "/v1/auth/sign-in-methods/passkey/remove",
      {
        operationId: crypto.randomUUID(),
        expectedIdentityId: account.identityId,
        expectedIdentityRevision: account.identityRevision,
        passkeyId: account.passkeys[0]!.id,
      },
      { cookie: fresh },
    );
    expect(removed.status).toBe(200);
    // Sessions don't record which passkey opened them, so removing one ends
    // every session, including the one the removed passkey opened.
    expect(await removed.json()).toMatchObject({ reauthenticationRequired: true });
    const stale = await rt.app.request("/v1/auth/sign-in-methods", { headers: { cookie: fresh } });
    expect(stale.status).toBe(401);
    const [{ sessions }] = await admin<{ sessions: number }[]>`
      select count(*)::int as sessions from auth_sessions where user_id=${person.userId}`;
    expect(sessions).toBe(0);

    const remaining = await signIn(rt, second.passkey);
    expect(remaining.response.status).toBe(200);
    expect((await methods(rt, sessionCookie(remaining.response))).passkeys).toHaveLength(1);
    const gone = await signIn(rt, passkey);
    expect(gone.response.status).toBe(422);
  });

  test("the last passkey of an account without an email address can't be removed", async () => {
    const rt = runtime();
    const { response } = await signUp(rt);
    const cookie = sessionCookie(response);
    const account = await methods(rt, cookie);
    const refused = await post(
      rt,
      "/v1/auth/sign-in-methods/passkey/remove",
      {
        operationId: crypto.randomUUID(),
        expectedIdentityId: account.identityId,
        expectedIdentityRevision: account.identityRevision,
        passkeyId: account.passkeys[0]!.id,
      },
      { cookie },
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "SIGN_IN_METHOD_LAST_USABLE_METHOD" });
    const password = await post(
      rt,
      "/v1/auth/sign-in-methods/password",
      {
        operationId: crypto.randomUUID(),
        expectedIdentityId: account.identityId,
        expectedIdentityRevision: account.identityRevision,
        newPassword: "a-new-password-123",
      },
      { cookie },
    );
    expect(password.status).toBe(409);
    expect(await password.json()).toMatchObject({ code: "SIGN_IN_METHOD_UNAVAILABLE" });
  });

  test("adding a passkey needs a recent sign-in before the browser makes one", async () => {
    const rt = runtime();
    const person = await passwordFixture();
    await admin`update auth_sessions set created_at = now() - interval '10 minutes'
      where token = ${person.token}`;
    const cookie = await legacyCookie(rt, person.token);
    const options = await post(rt, "/v1/auth/sign-in-methods/passkey/options", {}, { cookie });
    expect(options.status).toBe(403);
    expect(await options.json()).toMatchObject({
      code: "SIGN_IN_METHOD_REAUTHENTICATION_REQUIRED",
    });
  });

  test("an account holds at most 25 passkeys, refused before the browser makes another", async () => {
    const rt = runtime();
    const person = await passwordFixture();
    const cookie = await legacyCookie(rt, person.token);
    const { passkey, response } = await addPasskey(rt, cookie);
    expect(response.status).toBe(200);
    // The first passkey ends every session; sign in again with it.
    const fresh = sessionCookie((await signIn(rt, passkey)).response);
    const store = async (count: number) => {
      for (let index = 0; index < count; index++) {
        const id = crypto.randomUUID().replaceAll("-", "");
        await admin`insert into auth_passkeys(user_id,credential_id,public_key,device_type,name,rp_id)
          values(${person.userId},${`credential${id}`},${`publickey${id}`},'singleDevice','Stored','opengeni.test')`;
      }
    };
    // 24 stored: a 25th may still be added, and the database refuses a 26th
    // that started before the limit was reached.
    await store(23);
    const started = await post(
      rt,
      "/v1/auth/sign-in-methods/passkey/options",
      {},
      { cookie: fresh },
    );
    expect(started.status).toBe(200);
    const ceremony = (await started.json()) as {
      challengeId: string;
      options: Record<string, unknown>;
    };
    await store(1);
    const account = await methods(rt, fresh);
    expect(account.passkeys).toHaveLength(25);
    const saved = await post(
      rt,
      "/v1/auth/sign-in-methods/passkey",
      {
        operationId: crypto.randomUUID(),
        expectedIdentityId: account.identityId,
        expectedIdentityRevision: account.identityRevision,
        challengeId: ceremony.challengeId,
        response: softwarePasskeyRegistration(createSoftwarePasskey(), ceremony.options, {
          origin: ORIGIN,
        }),
      },
      { cookie: fresh },
    );
    expect(saved.status).toBe(403);
    expect(await saved.json()).toMatchObject({ code: "SIGN_IN_METHOD_PASSKEY_LIMIT" });

    const refused = await post(
      rt,
      "/v1/auth/sign-in-methods/passkey/options",
      {},
      { cookie: fresh },
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "SIGN_IN_METHOD_PASSKEY_LIMIT" });
  });
});

const APP_REDIRECT = "opengeni://auth/callback";

/** Asks for an app sign-in from this browser session, as the approval page does. */
async function approveApp(rt: Runtime, cookie: string) {
  const codeVerifier = randomBytes(32).toString("base64url");
  const response = await post(
    rt,
    "/v1/native-app/authorize",
    {
      redirectUri: APP_REDIRECT,
      codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
      codeChallengeMethod: "S256",
      platform: "macos",
    },
    { cookie },
  );
  if (response.status !== 200) return { status: response.status, exchange: null };
  const { redirectUrl } = (await response.json()) as { redirectUrl: string };
  const code = new URL(redirectUrl).searchParams.get("code");
  return {
    status: response.status,
    exchange: () =>
      post(rt, "/v1/native-app/token", { code, codeVerifier, redirectUri: APP_REDIRECT }),
  };
}

/** The app's credential, and the cookie its desktop window signs in with. */
async function appSession(rt: Runtime, cookie: string) {
  const exchanged = await (await approveApp(rt, cookie)).exchange!();
  expect(exchanged.status).toBe(200);
  const { accessToken } = (await exchanged.json()) as { accessToken: string };
  const window = await rt.app.request("/v1/native-app/web-session", {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}` },
  });
  expect(window.status).toBe(200);
  return { token: accessToken.replace("ogapp_", ""), window: sessionCookie(window) };
}

/** Someone with a password and a passkey, signed in in this browser with the passkey. */
async function passkeyFixture(rt: Runtime, domain?: string) {
  const person = await passwordFixture(domain);
  const { passkey, response } = await addPasskey(rt, await legacyCookie(rt, person.token));
  expect(response.status).toBe(200);
  const signedIn = await signIn(rt, passkey);
  expect(signedIn.response.status).toBe(200);
  return { ...person, passkey, cookie: sessionCookie(signedIn.response) };
}

async function passwordResetToken(rt: Runtime, email: string) {
  await post(rt, "/v1/auth/request-password-reset", { email });
  // The reset email is sent after the answer.
  await settleDeferredManagedAuthEmails();
  return rt.messages
    .find((message) => message.kind === "password_reset" && message.to === email)!
    .text.match(/reset-password\/([^?\s]+)/u)![1]!;
}

/** Wait until a query like this waits for a lock, or the request has answered. */
async function waitingForLock(query: string, request: Promise<unknown>) {
  const answered = request.then(() => true);
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const waiting = await admin`select 1 from pg_stat_activity
      where datname=current_database() and wait_event_type='Lock' and query ilike ${query}`;
    if (waiting.length > 0 || (await Promise.race([answered, Bun.sleep(10)]))) return;
  }
}

async function appSessions(userId: string) {
  return await admin`select id from auth_sessions
    where user_id=${userId} and native_app_platform is not null`;
}

describe("signing in to the apps from a passkey session", () => {
  test("works, also for an account with only a passkey", async () => {
    const rt = runtime();
    const only = await signUp(rt);
    const both = await passkeyFixture(rt);
    for (const cookie of [sessionCookie(only.response), both.cookie]) {
      const app = await appSession(rt, cookie);
      const [stored] = await admin<{ platform: string; provider: string }[]>`
        select s.native_app_platform as platform, b.provider_id as provider
        from auth_sessions s join canonical_human_login_bindings b on b.id=s.login_binding_id
        where s.token=${app.token}`;
      expect(stored).toEqual({ platform: "macos", provider: "passkey" });
    }
  }, 60_000);

  test("a company sign-in rule that refuses the passkey also refuses the app", async () => {
    const rt = runtime();
    const domain = `${crypto.randomUUID().slice(0, 8)}.example`;
    const person = await passkeyFixture(rt, domain);
    const pending = await approveApp(rt, person.cookie);
    expect(pending.status).toBe(200);
    const [session] = await admin`select * from auth_sessions where user_id=${person.userId}`;

    const owner = await passwordFixture(domain);
    const created = await post(
      rt,
      "/v1/organizations",
      { name: "SSO organization", operationId: crypto.randomUUID() },
      { cookie: await legacyCookie(rt, owner.token) },
    );
    expect(created.status).toBe(201);
    const accountId = ((await created.json()) as { organization: { id: string } }).organization.id;
    await saveEntraSsoConnection(client.db, {
      accountId,
      tenantId: crypto.randomUUID(),
      tenantName: null,
      verifiedDomains: [domain],
      connectedBySubjectId: `user:${owner.userId}`,
      connectedByLabel: null,
    });
    await updateEntraSsoConnection(client.db, accountId, {
      expectedRevision: 1,
      domains: [domain],
      enabled: true,
      requireSso: true,
      emergencyOwnerSubjectId: `user:${owner.userId}`,
    });

    // A code from just before the rule buys nothing.
    const late = await pending.exchange!();
    expect(late.status).toBe(403);
    expect(await late.json()).toMatchObject({ error: "access_denied" });
    // The rule ended the browser session, so it can't approve again.
    expect((await approveApp(rt, person.cookie)).status).toBe(401);
    // Nor does a session the rule missed get the app in.
    await admin`insert into auth_sessions ${admin(session!)}`;
    const missed = await approveApp(rt, person.cookie);
    if (missed.exchange) expect((await missed.exchange()).status).toBe(403);
    expect(await appSessions(person.userId)).toHaveLength(0);
  }, 60_000);

  test("a person taken off the allowed list, or whose passkey or password changed, gets no app session", async () => {
    const rt = runtime();
    const restricted = runtime({ allowedUserEmails: ["someone-else@example.test"] });

    const disallowed = await passkeyFixture(rt);
    const blocked = await approveApp(rt, disallowed.cookie);
    const blockedCode = await approveApp(restricted, disallowed.cookie);
    if (blockedCode.exchange) expect((await blockedCode.exchange()).status).toBe(403);
    expect(blocked.status).toBe(200);

    const removed = await passkeyFixture(rt);
    const pending = await approveApp(rt, removed.cookie);
    const account = await methods(rt, removed.cookie);
    const removal = await post(
      rt,
      "/v1/auth/sign-in-methods/passkey/remove",
      {
        operationId: crypto.randomUUID(),
        expectedIdentityId: account.identityId,
        expectedIdentityRevision: account.identityRevision,
        passkeyId: account.passkeys[0]!.id,
      },
      { cookie: removed.cookie },
    );
    expect(removal.status).toBe(200);
    expect((await pending.exchange!()).status).toBe(403);
    expect((await approveApp(rt, removed.cookie)).status).toBe(401);

    // The same for a password changed since the approval.
    const changed = await passwordFixture();
    const changedCookie = await legacyCookie(rt, changed.token);
    const changedPending = await approveApp(rt, changedCookie);
    const changedAccount = await methods(rt, changedCookie);
    const change = await post(
      rt,
      "/v1/auth/sign-in-methods/password",
      {
        operationId: crypto.randomUUID(),
        expectedIdentityId: changedAccount.identityId,
        expectedIdentityRevision: changedAccount.identityRevision,
        currentPassword: "fixture-password-123",
        newPassword: "fixture-password-456",
      },
      { cookie: changedCookie },
    );
    expect(change.status).toBe(200);
    expect((await changedPending.exchange!()).status).toBe(403);

    const revoked = await passkeyFixture(rt);
    const revokedPending = await approveApp(rt, revoked.cookie);
    await admin`update canonical_human_login_bindings set status='revoked', revoked_at=now()
      where provider_account_id=${revoked.userId} and provider_id='passkey'`;
    expect((await revokedPending.exchange!()).status).toBe(403);
    expect((await approveApp(rt, revoked.cookie)).status).not.toBe(200);

    const expired = await passkeyFixture(rt);
    const expiredCode = await approveApp(rt, expired.cookie);
    await admin`update auth_sessions set expires_at=now()-interval '1 second'
      where user_id=${expired.userId}`;
    expect((await approveApp(rt, expired.cookie)).status).toBe(401);
    await admin`update auth_verifications set expires_at=now()-interval '1 second'
      where value like ${`%${expired.userId}%`}`;
    expect((await expiredCode.exchange!()).status).toBe(400);

    for (const { userId } of [disallowed, removed, changed, revoked, expired]) {
      expect(await appSessions(userId)).toHaveLength(0);
    }
  }, 60_000);

  test("a code ends with the browser session that approved it", async () => {
    const rt = runtime();
    const reset = await passwordFixture();
    const resetPending = await approveApp(rt, await legacyCookie(rt, reset.token));
    const done = await post(rt, "/v1/auth/reset-password", {
      token: await passwordResetToken(rt, reset.email),
      newPassword: "fixture-password-456",
    });
    expect(done.status).toBe(200);
    expect((await resetPending.exchange!()).status).toBe(403);

    const signedOut = await passkeyFixture(rt);
    const signedOutPending = await approveApp(rt, signedOut.cookie);
    expect((await post(rt, "/v1/auth/sign-out", {}, { cookie: signedOut.cookie })).status).toBe(
      200,
    );
    expect((await signedOutPending.exchange!()).status).toBe(403);

    for (const { userId } of [reset, signedOut]) expect(await appSessions(userId)).toHaveLength(0);

    // A code from a server without this check doesn't name the session.
    const older = await passwordFixture();
    const olderCode = await approveApp(rt, await legacyCookie(rt, older.token));
    await admin`update auth_verifications
      set value=((value::jsonb) - 'sourceSessionId')::text
      where value like ${`%${older.userId}%`}`;
    expect((await olderCode.exchange!()).status).toBe(200);
  }, 60_000);

  test("a code exchanged while the approving session is being ended gets no app session", async () => {
    const rt = runtime();
    const person = await passkeyFixture(rt);
    const pending = await approveApp(rt, person.cookie);
    let exchange: Promise<Response> | undefined;
    await admin.begin(async (transaction) => {
      await transaction`delete from auth_sessions where user_id=${person.userId}`;
      exchange = pending.exchange!();
      // Commit only once the exchange has met the uncommitted change, or is done.
      await waitingForLock("%auth_sessions%for share%", exchange);
    });
    expect((await exchange!).status).toBe(403);
    expect(await appSessions(person.userId)).toHaveLength(0);
  }, 60_000);

  test("a password reset leaves no app session behind, however a code exchange lands in it", async () => {
    const rt = runtime();
    const person = await passwordFixture();
    const pending = await approveApp(rt, await legacyCookie(rt, person.token));
    const token = await passwordResetToken(rt, person.email);
    let reset: Promise<Response> | undefined;
    let exchanged = 0;
    // The reset ends the sessions it can see, then waits here for the approving
    // one while the exchange adds another.
    await admin.begin(async (transaction) => {
      await transaction`select 1 from auth_sessions where user_id=${person.userId} for key share`;
      reset = post(rt, "/v1/auth/reset-password", { token, newPassword: "fixture-password-456" });
      await waitingForLock("%delete from%auth_sessions%", reset);
      exchanged = (await pending.exchange!()).status;
    });
    expect((await reset!).status).toBe(200);
    expect(exchanged).toBe(200);
    expect(await appSessions(person.userId)).toHaveLength(0);
  }, 60_000);

  test("a password reset also ends an app session made while it was ending the others", async () => {
    const rt = runtime();
    const person = await passwordFixture();
    const app = await appSession(rt, await legacyCookie(rt, person.token));
    const pending = await approveApp(rt, app.window);
    let exchanged = 0;
    // The delete waits here for the sessions it can see, while the app's own
    // session signs in another app.
    let ending: Promise<unknown> | undefined;
    await admin.begin(async (transaction) => {
      await transaction`select 1 from auth_sessions where user_id=${person.userId} for key share`;
      ending = rt.auth.options.emailAndPassword!.onPasswordReset!({
        user: { id: person.userId },
      } as never);
      await waitingForLock("%delete from%auth_sessions%", ending);
      exchanged = (await pending.exchange!()).status;
    });
    await ending;
    expect(exchanged).toBe(200);
    expect(await appSessions(person.userId)).toHaveLength(0);
  }, 60_000);

  test("a password reset adds a password to an account without one", async () => {
    const rt = runtime();
    const person = await passwordFixture();
    await admin`delete from auth_identities where user_id=${person.userId}`;
    const reset = await post(rt, "/v1/auth/reset-password", {
      token: await passwordResetToken(rt, person.email),
      newPassword: "fixture-password-456",
    });
    expect(reset.status).toBe(200);
    const signedIn = await post(rt, "/v1/auth/sign-in/email", {
      email: person.email,
      password: "fixture-password-456",
    });
    expect(signedIn.status).toBe(200);
  }, 60_000);

  test("deleting an account from a session that has just ended asks to sign in", async () => {
    const rt = runtime();
    const person = await passwordFixture();
    const cookie = await legacyCookie(rt, person.token);
    let deletion: Promise<Response> | undefined;
    await admin.begin(async (transaction) => {
      // The deletion has checked its session when it plans from this table.
      await transaction`lock table organization_user_retention_policies in access exclusive mode`;
      deletion = post(
        rt,
        "/v1/me/account-deletion",
        { confirm: "DELETE", operationId: crypto.randomUUID() },
        { cookie },
      );
      await waitingForLock("%account_deletion%", deletion);
      await admin`delete from auth_sessions where user_id=${person.userId}`;
    });
    expect((await deletion!).status).toBe(401);
  }, 60_000);

  test("signing in, resetting and deleting an account at once never deadlock or leave an app session", async () => {
    const rt = runtime();
    const deadlocks = async () =>
      Number(
        (
          await admin<{ count: string }[]>`select deadlocks::text as count from pg_stat_database
            where datname=current_database()`
        )[0]!.count,
      );
    const before = await deadlocks();
    let failed = false;
    for (let round = 0; round < 12; round += 1) {
      await admin`delete from auth_rate_limits`;
      const person = await passwordFixture();
      const cookie = await legacyCookie(rt, person.token);
      const pending = await approveApp(rt, cookie);
      const token = await passwordResetToken(rt, person.email);
      const old = async () =>
        await post(rt, "/v1/auth/sign-in/email", {
          email: person.email,
          password: "fixture-password-123",
        });
      const [reset, deleted, exchanged, ...signIns] = await Promise.all([
        post(rt, "/v1/auth/reset-password", { token, newPassword: "fixture-password-456" }),
        round % 2 === 0
          ? post(
              rt,
              "/v1/me/account-deletion",
              { confirm: "DELETE", operationId: crypto.randomUUID() },
              { cookie },
            )
          : null,
        pending.exchange!(),
        old(),
        old(),
      ]);
      expect(reset.status).toBeLessThan(500);
      // An account deleted meanwhile refuses the sign-ins in its own way.
      if (deleted) expect([202, 401, 409]).toContain(deleted.status);
      else for (const { status } of [exchanged, ...signIns]) expect(status).toBeLessThan(500);
      failed ||= [deleted, exchanged, ...signIns].some((answer) => (answer?.status ?? 0) >= 500);
      if (reset.status === 200) expect(await appSessions(person.userId)).toHaveLength(0);
    }
    // An idle connection reports a deadlock up to ten seconds later.
    if (failed) await Bun.sleep(11_000);
    expect(await deadlocks()).toBe(before);
  }, 180_000);

  test("an approving session that ends just before the app session exists refuses the code", async () => {
    const rt = runtime();
    const person = await passkeyFixture(rt);
    const pending = await approveApp(rt, person.cookie);
    const { internalAdapter } = await rt.auth.$context;
    const createSession = internalAdapter.createSession;
    let ended = 0;
    internalAdapter.createSession = async (...args) => {
      ended = (await admin`delete from auth_sessions where user_id=${person.userId}`).count;
      return await createSession(...args);
    };
    expect((await pending.exchange!()).status).toBe(403);
    expect(ended).toBe(1);
    expect(await appSessions(person.userId)).toHaveLength(0);
  }, 60_000);

  test("the app session is as recent a sign-in as one approved with a password, and no more", async () => {
    const rt = runtime();
    const passwordOnly = await passwordFixture();
    const people = [
      { userId: passwordOnly.userId, cookie: await legacyCookie(rt, passwordOnly.token) },
      await passkeyFixture(rt),
    ];
    const answers = [];
    for (const { userId, cookie } of people) {
      const app = await appSession(rt, cookie);
      const change = async () =>
        (await post(rt, "/v1/auth/sign-in-methods/passkey/options", {}, { cookie: app.window }))
          .status;
      const fresh = await change();
      await admin`update auth_sessions set created_at=now()-interval '10 minutes'
        where user_id=${userId}`;
      answers.push([fresh, await change()]);
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[1]![1]).toBe(403);
  }, 60_000);
});
