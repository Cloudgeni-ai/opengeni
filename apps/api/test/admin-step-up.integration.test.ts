import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import postgres from "postgres";
import { ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE } from "@opengeni/contracts/managed-sign-in-methods";
import { createDb, type DbClient } from "@opengeni/db";
import {
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "@opengeni/db/canonical-human-identities";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { organizationAccessPresetPermissions } from "@opengeni/contracts";
import { WORKSPACE_ADMIN_ROLE_PERMISSIONS } from "@opengeni/contracts/api-key-delegation";
import { stampDelegatedHumanAuthorization, type ManagedEmailTransport } from "@opengeni/core";
import { createManagedAuth, hashManagedAuthPassword } from "../src/auth/managed-auth";
import { createApp } from "../src/app";
import { matchAdminRoute, recordAdminStepUp } from "../src/auth/admin-step-up";
import { createBetterAuthSessionAdapter } from "../src/auth/managed-auth-session-adapter";
import {
  createSoftwarePasskey,
  softwarePasskeyAssertion,
  softwarePasskeyRegistration,
  type SoftwarePasskey,
} from "./helpers/software-passkey";

const ORIGIN = "https://opengeni.test";
const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
let shared: SharedTestDatabase | undefined;
let client: DbClient;
let admin: postgres.Sql;

beforeAll(async () => {
  shared = (await acquireSharedTestDatabase("admin-step-up")) ?? undefined;
  if (!shared) throw new Error("Admin step-up integration requires PostgreSQL");
  admin = shared.admin;
  client = createDb(shared.appUrl, { max: 8, rlsStrategy: "force" });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

function runtime(mode: "off" | "required" = "required") {
  const transport: ManagedEmailTransport = {
    sender: "auth@example.test",
    idempotency: { scope: "test:admin-step-up", retentionSeconds: 86400 },
    send: async () => ({ status: "sent" as const, providerMessageId: null }),
  };
  const settings = testSettings({
    databaseUrl: shared!.appUrl,
    productAccessMode: "managed",
    managedAuthSessionSetMode: "legacy",
    publicBaseUrl: ORIGIN,
    betterAuthSecret: "admin-step-up-test-secret-at-least-32-bytes-long",
    managedAuthRequireEmailVerification: false,
    managedAuthPasskeySignUpEnabled: true,
    adminPasskeyStepUp: mode,
    integrationsEnabled: true,
    environmentsEncryptionKey: ENCRYPTION_KEY,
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
  return { app, adapter };
}
type Runtime = ReturnType<typeof runtime>;

async function call(
  rt: Runtime,
  method: string,
  path: string,
  cookie: string,
  body: unknown = {},
): Promise<Response> {
  return await rt.app.request(path, {
    method,
    headers: {
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
}

function sessionCookie(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";", 1)[0]!)
    .filter((cookie) => !cookie.endsWith("="))
    .join("; ");
}

async function passkeyPerson(rt: Runtime, name: string) {
  // Every fixture signs up from the same test address; keep the per-address
  // sign-up limit from deciding which later test fails.
  await admin`delete from auth_rate_limits where key like 'passkey-sign-up:%'`;
  const passkey = createSoftwarePasskey();
  const options = await call(rt, "POST", "/v1/auth/passkey/sign-up/options", "", { name });
  expect(options.status).toBe(200);
  const ceremony = (await options.json()) as { challengeId: string; options: never };
  const response = await call(rt, "POST", "/v1/auth/passkey/sign-up", "", {
    challengeId: ceremony.challengeId,
    response: softwarePasskeyRegistration(passkey, ceremony.options, { origin: ORIGIN }),
  });
  expect(response.status).toBe(200);
  const cookie = sessionCookie(response);
  const [user] = await admin<{ id: string }[]>`
    select user_id as id from auth_sessions where token = ${sessionToken(cookie)}`;
  return { passkey, cookie, userId: user!.id };
}

async function passwordPerson(rt: Runtime) {
  const userId = crypto.randomUUID();
  await admin`insert into auth_users(id,name,email,email_verified) values(${userId},'Password Admin',${`${userId}@example.test`},true)`;
  await admin`insert into auth_identities(id,user_id,provider_id,account_id,password,created_at,updated_at)
    values(${crypto.randomUUID()},${userId},'credential',${userId},${await hashManagedAuthPassword("fixture-password-123")},now(),now())`;
  await synchronizeCanonicalHumanLoginBindings(client.db, userId);
  return { userId, cookie: await passwordSession(rt, userId) };
}

/** A new browser session signed in with the person's password (never confirmed). */
async function passwordSession(rt: Runtime, userId: string): Promise<string> {
  const projection = await getCanonicalHumanIdentityProjection(client.db, userId);
  const binding =
    projection.loginBindings.find((b) => b.providerId === "credential") ??
    projection.loginBindings[0]!;
  const token = crypto.randomUUID();
  await admin`insert into auth_sessions(id,user_id,token,expires_at,identity_id,identity_revision,auth_revision,login_binding_id,login_binding_revision)
    values(${crypto.randomUUID()},${userId},${token},now()+interval '1 hour',${projection.activeIdentity.id},${projection.activeIdentity.identityRevision},${projection.activeIdentity.authRevision},${binding.id},${binding.revision})`;
  return (await rt.adapter.createLegacySelectedSessionCookies({ token } as never, null))
    .map((value) => value.split(";", 1)[0])
    .join("; ");
}

type Organization = { id: string; updatedAt: string };

async function createOrganization(
  rt: Runtime,
  cookie: string,
): Promise<Organization & { workspaceId: string }> {
  const response = await call(rt, "POST", "/v1/organizations", cookie, {
    name: "Step-up Org",
    operationId: crypto.randomUUID(),
  });
  expect(response.status).toBe(201);
  const created = (await response.json()) as { organization: Organization; workspaceId: string };
  return { ...created.organization, workspaceId: created.workspaceId };
}

/** Rename the organization; a success moves its updatedAt on. */
async function rename(rt: Runtime, cookie: string, organization: Organization) {
  const response = await call(rt, "PATCH", `/v1/organizations/${organization.id}`, cookie, {
    name: `Renamed ${crypto.randomUUID().slice(0, 6)}`,
    expectedUpdatedAt: organization.updatedAt,
    operationId: crypto.randomUUID(),
  });
  if (response.status === 200) {
    organization.updatedAt = ((await response.clone().json()) as Organization).updatedAt;
  }
  return response;
}

/** Invite someone new to the organization: a change to who has access. */
async function invite(rt: Runtime, cookie: string, organization: Organization) {
  return await call(rt, "POST", `/v1/organizations/${organization.id}/invitations`, cookie, {
    email: `${crypto.randomUUID()}@example.test`,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    operationId: crypto.randomUUID(),
  });
}

/** Every session of the person as if signed in with a password. */
async function unconfirm(userId: string) {
  await admin`update auth_sessions set mfa_verified_at = null where user_id = ${userId}`;
}

function sessionToken(cookie: string): string {
  return decodeURIComponent(/session_token=([^.;]+)/u.exec(cookie)![1]!);
}

async function createPersonalKey(rt: Runtime, cookie: string, organizationId: string) {
  return await call(rt, "POST", `/v1/organizations/${organizationId}/personal-api-keys`, cookie, {
    name: `Key ${crypto.randomUUID().slice(0, 6)}`,
    access: {
      preset: "full",
      permissions: organizationAccessPresetPermissions("full"),
      workspaceScope: { kind: "all" },
    },
  });
}

async function stepUp(rt: Runtime, cookie: string, passkey: SoftwarePasskey) {
  const options = await call(rt, "POST", "/v1/auth/passkey/step-up/options", cookie);
  expect(options.status).toBe(200);
  const ceremony = (await options.json()) as { challengeId: string; options: never };
  return await call(rt, "POST", "/v1/auth/passkey/step-up", cookie, {
    challengeId: ceremony.challengeId,
    response: softwarePasskeyAssertion(passkey, ceremony.options, { origin: ORIGIN }),
  });
}

async function refusal(response: Response) {
  expect(response.status).toBe(403);
  return ((await response.json()) as { error: { details?: Record<string, unknown> } }).error;
}

async function stepUpCode(response: Response): Promise<unknown> {
  if (response.status !== 403) return null;
  return ((await response.json()) as { error: { details?: { code?: unknown } } }).error.details
    ?.code;
}

/** Invite a person to the organization and have them accept. */
async function join(
  rt: Runtime,
  owner: { cookie: string },
  person: { userId: string; cookie: string },
  organizationId: string,
) {
  const invited = await call(
    rt,
    "POST",
    `/v1/organizations/${organizationId}/invitations`,
    owner.cookie,
    {
      email: `${person.userId}@example.test`,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      operationId: crypto.randomUUID(),
    },
  );
  expect(invited.status).toBeLessThan(300);
  const { id } = (await invited.json()) as { id: string };
  const listed = await call(rt, "GET", "/v1/organization-invitations", person.cookie);
  const page = (await listed.json()) as { invitations: { id: string; revision: number }[] };
  const invitation = page.invitations.find((item) => item.id === id)!;
  const accepted = await call(
    rt,
    "POST",
    `/v1/organization-invitations/${invitation.id}/accept`,
    person.cookie,
    { expectedRevision: invitation.revision, operationId: crypto.randomUUID() },
  );
  expect(accepted.status).toBe(200);
}

async function sharedWorkspace(rt: Runtime, cookie: string, organizationId: string) {
  const made = await call(rt, "POST", "/v1/workspaces", cookie, {
    accountId: organizationId,
    name: "Shared",
  });
  expect(made.status, await made.clone().text()).toBeLessThan(300);
  const workspace = (await made.json()) as { id?: string; workspace?: { id: string } };
  return (workspace.workspace?.id ?? workspace.id)!;
}

describe("admin passkey step-up", () => {
  test("a passkey confirms one session for its whole life; sign-out and revocation remove it", async () => {
    const rt = runtime();
    const owner = await passkeyPerson(rt, "Owner");
    const organization = await createOrganization(rt, owner.cookie);
    // Signed in with a passkey: confirmed, with no time limit.
    expect((await invite(rt, owner.cookie, organization)).status).toBeLessThan(300);
    await admin`update auth_sessions set mfa_verified_at = now() - interval '30 days'
      where token = ${sessionToken(owner.cookie)}`;
    expect((await invite(rt, owner.cookie, organization)).status).toBeLessThan(300);

    // A session signed in with a password is asked once.
    await unconfirm(owner.userId);
    const refused = await refusal(await invite(rt, owner.cookie, organization));
    expect(refused.details).toEqual({
      code: ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE,
      passkeyRegistered: true,
    });
    // Settings aren't access: renaming the organization is never asked.
    expect((await rename(rt, owner.cookie, organization)).status).toBe(200);
    // Reads never need it.
    expect(
      (await call(rt, "GET", `/v1/organizations/${organization.id}/members`, owner.cookie)).status,
    ).not.toBe(403);

    const confirmed = await stepUp(rt, owner.cookie, owner.passkey);
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ confirmed: true });
    expect((await invite(rt, owner.cookie, organization)).status).toBeLessThan(300);
    expect((await invite(rt, owner.cookie, organization)).status).toBeLessThan(300);
    // A confirmed owner creates a personal key.
    const key = await createPersonalKey(rt, owner.cookie, organization.id);
    expect(key.status, await key.clone().text()).toBe(201);

    // The mark belongs to that session: the same person's other session is asked.
    const other = await passwordSession(rt, owner.userId);
    expect(await stepUpCode(await invite(rt, other, organization))).toBe(
      ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE,
    );
    // A ceremony started in one session can't confirm another.
    const started = await call(rt, "POST", "/v1/auth/passkey/step-up/options", owner.cookie);
    const ceremony = (await started.json()) as { challengeId: string; options: never };
    const elsewhere = await call(rt, "POST", "/v1/auth/passkey/step-up", other, {
      challengeId: ceremony.challengeId,
      response: softwarePasskeyAssertion(owner.passkey, ceremony.options, { origin: ORIGIN }),
    });
    expect(elsewhere.status).toBe(422);
    expect(await stepUpCode(await invite(rt, other, organization))).toBe(
      ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE,
    );
    // An expired session is never marked.
    await admin`update auth_sessions set expires_at = now() - interval '1 second'
      where token = ${sessionToken(other)}`;
    const [expired] = await admin<{ id: string }[]>`
      select id from auth_sessions where token = ${sessionToken(other)}`;
    expect(
      await recordAdminStepUp({ db: client.db } as never, {
        authUserId: owner.userId,
        authSessionId: expired!.id,
      }),
    ).toBe(false);
    // Signing out deletes the session row, and its mark with it.
    const token = sessionToken(owner.cookie);
    expect(
      await admin`select 1 from auth_sessions where token = ${token} and mfa_verified_at is not null`,
    ).toHaveLength(1);
    const signedOut = await rt.app.request("/v1/auth/sign-out", {
      method: "POST",
      headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", cookie: owner.cookie },
    });
    expect(signedOut.status).toBeLessThan(300);
    const remaining = await admin`select 1 from auth_sessions where token = ${token}`;
    expect(remaining).toHaveLength(0);
    // A revoked (deleted) session can't be marked again.
    await admin`delete from auth_sessions where token = ${sessionToken(other)}`;
    expect((await call(rt, "POST", "/v1/auth/passkey/step-up/options", other)).status).toBe(403);
    expect(
      await admin`select 1 from auth_sessions where user_id = ${owner.userId} and mfa_verified_at is not null`,
    ).toHaveLength(0);
  }, 120_000);

  test("someone else's passkey never confirms for this session", async () => {
    const rt = runtime();
    const owner = await passkeyPerson(rt, "Owner Two");
    const other = await passkeyPerson(rt, "Other");
    const organization = await createOrganization(rt, owner.cookie);
    await unconfirm(owner.userId);
    const options = await call(rt, "POST", "/v1/auth/passkey/step-up/options", owner.cookie);
    const ceremony = (await options.json()) as { challengeId: string; options: never };
    const response = await call(rt, "POST", "/v1/auth/passkey/step-up", owner.cookie, {
      challengeId: ceremony.challengeId,
      response: softwarePasskeyAssertion(other.passkey, ceremony.options, { origin: ORIGIN }),
    });
    expect(response.status).toBe(422);
    await refusal(await invite(rt, owner.cookie, organization));
    // Signed out, nothing can be confirmed.
    expect((await call(rt, "POST", "/v1/auth/passkey/step-up/options", "")).status).toBe(403);
  }, 120_000);

  test("an app that can't show passkey prompts hands its step-up to the person's browser", async () => {
    const rt = runtime();
    const owner = await passkeyPerson(rt, "Desktop Owner");
    const organization = await createOrganization(rt, owner.cookie);
    await unconfirm(owner.userId);
    // The desktop app's window: the same person's own session, not confirmed.
    const appSession = await passwordSession(rt, owner.userId);
    expect(await stepUpCode(await invite(rt, appSession, organization))).toBe(
      ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE,
    );
    const start = async (cookie: string) => {
      const started = await call(rt, "POST", "/v1/auth/passkey/step-up/handoff", cookie);
      expect(started.status, await started.clone().text()).toBe(200);
      const handoff = (await started.json()) as {
        handoffId: string;
        expiresAt: string;
        expiresInSeconds: number;
      };
      expect(handoff.expiresInSeconds).toBeGreaterThan(0);
      return handoff;
    };
    const confirmInBrowser = async (handoffId: string) => {
      const options = await call(rt, "POST", "/v1/auth/passkey/step-up/options", owner.cookie, {
        handoffId,
      });
      expect(options.status, await options.clone().text()).toBe(200);
      const ceremony = (await options.json()) as { challengeId: string; options: never };
      const confirmed = await call(rt, "POST", "/v1/auth/passkey/step-up", owner.cookie, {
        challengeId: ceremony.challengeId,
        response: softwarePasskeyAssertion(owner.passkey, ceremony.options, { origin: ORIGIN }),
      });
      expect(confirmed.status, await confirmed.clone().text()).toBe(200);
      const { code } = (await confirmed.json()) as { code: string };
      expect(code).toMatch(/^\d{6}$/u);
      return code;
    };
    const claim = (cookie: string, handoffId: string, code: string) =>
      call(rt, "POST", `/v1/auth/passkey/step-up/handoff/${handoffId}/claim`, cookie, { code });
    const codeOf = async (response: Response) =>
      ((await response.json()) as { code?: unknown }).code;
    const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

    const { handoffId } = await start(appSession);
    // Someone else can't use it, and nothing is claimable before the passkey.
    const stranger = await passwordPerson(rt);
    const strangerOptions = await call(
      rt,
      "POST",
      "/v1/auth/passkey/step-up/options",
      stranger.cookie,
      { handoffId },
    );
    expect(strangerOptions.status).toBe(403);
    expect(await strangerOptions.json()).toMatchObject({ code: "PASSKEY_HANDOFF_OTHER_ACCOUNT" });
    expect(await codeOf(await claim(appSession, handoffId, "000000"))).toBe(
      "PASSKEY_HANDOFF_NOT_CONFIRMED",
    );

    // The passkey in the browser alone confirms only the browser: whoever
    // holds the app's session also needs the code the browser shows, so a
    // forwarded link can't lend the person's passkey to a stolen session.
    const code = await confirmInBrowser(handoffId);
    expect(await stepUpCode(await invite(rt, appSession, organization))).toBe(
      ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE,
    );
    // Only the session that started it can claim it.
    const otherSession = await passwordSession(rt, owner.userId);
    expect(await codeOf(await claim(otherSession, handoffId, code))).toBe(
      "PASSKEY_HANDOFF_OTHER_SESSION",
    );
    expect(await codeOf(await claim(appSession, handoffId, wrong(code)))).toBe(
      "PASSKEY_HANDOFF_WRONG_CODE",
    );
    const claimed = await claim(appSession, handoffId, code);
    expect(claimed.status, await claimed.clone().text()).toBe(200);
    expect((await invite(rt, appSession, organization)).status).toBeLessThan(300);
    expect(await stepUpCode(await invite(rt, otherSession, organization))).toBe(
      ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE,
    );

    // A handoff is used once.
    expect(await codeOf(await claim(appSession, handoffId, code))).toBe("PASSKEY_HANDOFF_EXPIRED");
    const again = await call(rt, "POST", "/v1/auth/passkey/step-up/options", owner.cookie, {
      handoffId,
    });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "PASSKEY_HANDOFF_EXPIRED" });

    // Guessing the code voids the handoff after a few tries.
    await unconfirm(owner.userId);
    const { handoffId: guessed } = await start(appSession);
    const guessedCode = await confirmInBrowser(guessed);
    for (let attempt = 1; attempt < 5; attempt += 1) {
      expect(await codeOf(await claim(appSession, guessed, wrong(guessedCode)))).toBe(
        "PASSKEY_HANDOFF_WRONG_CODE",
      );
    }
    expect(await codeOf(await claim(appSession, guessed, wrong(guessedCode)))).toBe(
      "PASSKEY_HANDOFF_EXPIRED",
    );
    expect(await codeOf(await claim(appSession, guessed, guessedCode))).toBe(
      "PASSKEY_HANDOFF_EXPIRED",
    );
    expect(await stepUpCode(await invite(rt, appSession, organization))).toBe(
      ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE,
    );

    // An expired handoff can't be confirmed.
    const expiring = await start(appSession);
    // Identifiers are stored hashed; the handoff's own expiry finds its row.
    const expired = await admin`update auth_verifications
      set expires_at = now() - interval '1 second'
      where value like ${`%"expiresAt":"${expiring.expiresAt}"%`}`;
    expect(expired.count).toBe(1);
    const late = await call(rt, "POST", "/v1/auth/passkey/step-up/options", owner.cookie, {
      handoffId: expiring.handoffId,
    });
    expect(await codeOf(late)).toBe("PASSKEY_HANDOFF_EXPIRED");

    // Only from this site; without a passkey there is nothing to hand over;
    // signed out, nothing to start.
    const crossSite = await rt.app.request("/v1/auth/passkey/step-up/handoff", {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
        "content-type": "application/json",
        cookie: appSession,
      },
      body: "{}",
    });
    expect(crossSite.status).toBeGreaterThanOrEqual(400);
    const passwordOnly = await passwordPerson(rt);
    const none = await call(rt, "POST", "/v1/auth/passkey/step-up/handoff", passwordOnly.cookie);
    expect(none.status).toBe(409);
    expect(await none.json()).toMatchObject({ code: "PASSKEY_NONE_REGISTERED" });
    expect((await call(rt, "POST", "/v1/auth/passkey/step-up/handoff", "")).status).toBe(403);
  }, 120_000);

  test("approving an app from a passkey session doesn't confirm the app", async () => {
    const rt = runtime();
    const owner = await passkeyPerson(rt, "App Owner");
    const organization = await createOrganization(rt, owner.cookie);
    // The browser itself is confirmed: the person signed in with the passkey.
    expect((await invite(rt, owner.cookie, organization)).status).toBeLessThan(300);
    const redirectUri = "opengeni://auth/callback";
    const codeVerifier = randomBytes(32).toString("base64url");
    const approved = await call(rt, "POST", "/v1/native-app/authorize", owner.cookie, {
      redirectUri,
      codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
      codeChallengeMethod: "S256",
      platform: "macos",
    });
    expect(approved.status).toBe(200);
    const { redirectUrl } = (await approved.json()) as { redirectUrl: string };
    const exchanged = await call(rt, "POST", "/v1/native-app/token", "", {
      code: new URL(redirectUrl).searchParams.get("code"),
      codeVerifier,
      redirectUri,
    });
    expect(exchanged.status).toBe(200);
    const { accessToken } = (await exchanged.json()) as { accessToken: string };
    const [stored] = await admin<{ confirmedAt: Date | null }[]>`
      select mfa_verified_at as "confirmedAt" from auth_sessions
      where token = ${accessToken.replace("ogapp_", "")}`;
    expect(stored).toEqual({ confirmedAt: null });
    const window = await rt.app.request("/v1/native-app/web-session", {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(window.status).toBe(200);
    expect(await stepUpCode(await invite(rt, sessionCookie(window), organization))).toBe(
      ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE,
    );
  }, 60_000);

  test("an admin without a passkey is told to add one", async () => {
    const rt = runtime();
    const owner = await passwordPerson(rt);
    const organization = await createOrganization(rt, owner.cookie);
    const refused = await refusal(await invite(rt, owner.cookie, organization));
    expect(refused.details).toMatchObject({
      code: ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE,
      passkeyRegistered: false,
    });
    const options = await call(rt, "POST", "/v1/auth/passkey/step-up/options", owner.cookie);
    expect(options.status).toBe(409);
    expect(await options.json()).toMatchObject({ code: "PASSKEY_NONE_REGISTERED" });
  }, 120_000);

  test("an agent acting as the admin acts under their authority and isn't asked", async () => {
    const rt = runtime();
    const owner = await passkeyPerson(rt, "Owner Four");
    const organization = await createOrganization(rt, owner.cookie);
    const body = JSON.stringify({
      email: `${crypto.randomUUID()}@example.test`,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      operationId: crypto.randomUUID(),
    });
    // An exact length, as the in-process dispatcher sends, keeps this Request.
    const request = new Request(`${ORIGIN}/v1/organizations/${organization.id}/invitations`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(body.length) },
      body,
    });
    stampDelegatedHumanAuthorization(request, {
      organizationId: organization.id,
      subjectId: `user:${owner.userId}`,
      permissions: organizationAccessPresetPermissions("full"),
      workspaceScope: { kind: "all" },
    });
    // No session of theirs is confirmed.
    await unconfirm(owner.userId);
    const allowed = await rt.app.fetch(request);
    expect(allowed.status, await allowed.clone().text()).toBeLessThan(300);
  }, 120_000);

  test("a normal member is never asked, and a deployment can leave it off", async () => {
    const rt = runtime();
    const owner = await passkeyPerson(rt, "Owner Three");
    const member = await passwordPerson(rt);
    const organization = await createOrganization(rt, owner.cookie);
    const invited = await call(
      rt,
      "POST",
      `/v1/organizations/${organization.id}/invitations`,
      owner.cookie,
      {
        email: `${member.userId}@example.test`,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        operationId: crypto.randomUUID(),
      },
    );
    expect(invited.status).toBeLessThan(300);
    const { id } = (await invited.json()) as { id: string };
    // Listing binds the invitation to the invitee, which moves its revision on.
    const listed = await call(rt, "GET", "/v1/organization-invitations", member.cookie);
    const page = (await listed.json()) as { invitations: { id: string; revision: number }[] };
    const invitation = page.invitations.find((item) => item.id === id)!;
    const accepted = await call(
      rt,
      "POST",
      `/v1/organization-invitations/${invitation.id}/accept`,
      member.cookie,
      { expectedRevision: invitation.revision, operationId: crypto.randomUUID() },
    );
    expect(accepted.status).toBe(200);
    const memberResponse = await invite(rt, member.cookie, organization);
    expect(memberResponse.status).toBe(403);
    expect(
      ((await memberResponse.json()) as { error: { details?: { code?: unknown } } }).error.details
        ?.code,
    ).not.toBe(ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE);

    // A member's own personal key needs no confirmation either.
    const memberKey = await createPersonalKey(rt, member.cookie, organization.id);
    expect(memberKey.status, await memberKey.clone().text()).toBe(201);

    await unconfirm(owner.userId);
    expect((await invite(runtime("off"), owner.cookie, organization)).status).toBeLessThan(300);
  }, 120_000);

  test("the request's own form can't skip it; personal keys need a confirmed session to create, not to use", async () => {
    const rt = runtime();
    // A password owner is refused too (told to add a passkey), which is all
    // this needs; setup runs where step-up is off.
    const setup = runtime("off");
    const owner = await passwordPerson(rt);
    const organization = await createOrganization(setup, owner.cookie);
    // An owner creating a key that acts as them is asked; where it's off, not.
    const refusedKey = await refusal(await createPersonalKey(rt, owner.cookie, organization.id));
    expect(refusedKey.details).toMatchObject({ code: ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE });
    const key = await createPersonalKey(setup, owner.cookie, organization.id);
    expect(key.status).toBe(201);
    const { token } = (await key.json()) as { token: string };

    const inviteWith = (path: string, headers: Record<string, string>) =>
      rt.app.request(path, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
        body: JSON.stringify({
          email: `${crypto.randomUUID()}@example.test`,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          operationId: crypto.randomUUID(),
        }),
      });
    const invitations = `/v1/organizations/${organization.id}/invitations`;
    // The router decodes the path; the guard matches the same decoded path.
    const escaped = await inviteWith(`/v1/%6Frganizations/${organization.id}/invitations`, {
      cookie: owner.cookie,
      "sec-fetch-site": "same-origin",
    });
    expect(await stepUpCode(escaped)).toBe(ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE);
    // An Authorization header nothing recognises leaves the cookie in charge.
    const strayBearer = await inviteWith(invitations, {
      cookie: owner.cookie,
      "sec-fetch-site": "same-origin",
      authorization: "Bearer not-a-credential",
    });
    expect(await stepUpCode(strayBearer)).toBe(ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE);
    // Once created, a personal API key acts under its owner's authority and
    // isn't asked.
    const personalKey = await inviteWith(invitations, { authorization: `Bearer ${token}` });
    expect(personalKey.status, await personalKey.clone().text()).toBeLessThan(300);
    // Billing and settings aren't access management: never asked.
    const checkout = await rt.app.request(`/v1/billing/checkout?accountId=${organization.id}`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        cookie: owner.cookie,
      },
      body: JSON.stringify({ accountId: organization.id }),
    });
    expect(await stepUpCode(checkout)).not.toBe(ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE);
    expect((await rename(rt, owner.cookie, organization)).status).toBe(200);
  }, 120_000);

  test("shared connections are admin settings; the admin's own are not", async () => {
    const rt = runtime();
    const setup = runtime("off");
    const owner = await passwordPerson(rt);
    const organization = await createOrganization(setup, owner.cookie);
    // A shared workspace (the one made with the organization is the owner's own).
    const workspaceId = await sharedWorkspace(setup, owner.cookie, organization.id);
    const connections = `/v1/workspaces/${workspaceId}/connections`;
    const create = (target: Runtime, ownership?: "personal") =>
      call(target, "POST", connections, owner.cookie, {
        providerDomain: "step-up.example.test",
        kind: "api_key",
        credential: { headers: { "X-Api-Key": "fixture-key" } },
        ...(ownership ? { ownership } : {}),
      });
    const sharedConnection = await create(setup);
    expect(sharedConnection.status, await sharedConnection.clone().text()).toBeLessThan(300);
    const { connection } = (await sharedConnection.json()) as { connection: { id: string } };
    // Shared by default when no ownership is named.
    expect(await stepUpCode(await create(rt))).toBe(ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE);
    expect(
      await stepUpCode(await call(rt, "DELETE", `${connections}/${connection.id}`, owner.cookie)),
    ).toBe(ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE);
    const personal = await create(rt, "personal");
    expect(await stepUpCode(personal)).not.toBe(ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE);
  }, 120_000);

  test("adding, enabling, disabling and removing a capability and its tool permissions are never asked", async () => {
    const rt = runtime();
    const setup = runtime("off");
    const owner = await passwordPerson(rt);
    const organization = await createOrganization(setup, owner.cookie);
    const workspaceId = await sharedWorkspace(setup, owner.cookie, organization.id);
    const capabilities = `/v1/workspaces/${workspaceId}/capabilities`;
    const added = await call(rt, "POST", capabilities, owner.cookie, {
      kind: "mcp",
      name: "Step-up MCP",
      endpointUrl: "https://step-up.example.test/mcp",
    });
    expect(added.status, await added.clone().text()).toBeLessThan(300);
    const { id } = (await added.json()) as { id: string };
    const item = `${capabilities}/${encodeURIComponent(id)}`;
    // Enabling reaches the server itself (none here); only the guard is under test.
    for (const [method, path, body] of [
      ["POST", `${item}/enable`, {}],
      ["PUT", `${item}/tool-permissions`, { tools: {} }],
      ["PATCH", `/v1/workspaces/${workspaceId}/session-mcp-tool-permissions`, {}],
      ["POST", `${item}/disable`, {}],
      ["DELETE", `${item}/installation`, undefined],
    ] as const) {
      const response = await call(rt, method, path, owner.cookie, body);
      expect(await stepUpCode(response), `${method} ${path}`).not.toBe(
        ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE,
      );
      expect(response.status, `${method} ${path}`).not.toBe(403);
    }
  }, 120_000);

  test("a workspace admin is asked in the browser and to create a key, not when using it", async () => {
    const rt = runtime();
    const setup = runtime("off");
    const owner = await passwordPerson(rt);
    const workspaceAdmin = await passwordPerson(rt);
    const organization = await createOrganization(setup, owner.cookie);
    await join(setup, owner, workspaceAdmin, organization.id);
    const workspaceId = await sharedWorkspace(setup, owner.cookie, organization.id);
    const candidates = await call(
      setup,
      "GET",
      `/v1/workspaces/${workspaceId}/member-candidates`,
      owner.cookie,
    );
    const { members } = (await candidates.json()) as {
      members: { organizationMembershipId: string; subjectId: string }[];
    };
    const candidate = members.find(
      (member) => member.subjectId === `user:${workspaceAdmin.userId}`,
    )!;
    const added = await call(setup, "POST", `/v1/workspaces/${workspaceId}/members`, owner.cookie, {
      organizationMembershipId: candidate.organizationMembershipId,
      permissions: [...WORKSPACE_ADMIN_ROLE_PERMISSIONS],
    });
    expect(added.status, await added.clone().text()).toBeLessThan(300);
    const key = await call(
      setup,
      "POST",
      `/v1/organizations/${organization.id}/personal-api-keys`,
      workspaceAdmin.cookie,
      {
        name: "Connections only",
        access: {
          preset: "custom",
          permissions: ["workspace:read", "connections:read", "connections:write"],
          workspaceScope: { kind: "all" },
        },
      },
    );
    expect(key.status, await key.clone().text()).toBe(201);
    const { token } = (await key.json()) as { token: string };
    const body = JSON.stringify({
      providerDomain: "step-up.example.test",
      kind: "api_key",
      credential: { headers: { "X-Api-Key": "fixture-key" } },
    });
    const viaKey = await rt.app.request(`/v1/workspaces/${workspaceId}/connections`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body,
    });
    expect(viaKey.status, await viaKey.clone().text()).toBeLessThan(300);
    // Admin of a shared workspace: creating a key needs a confirmed session.
    expect(
      await stepUpCode(await createPersonalKey(rt, workspaceAdmin.cookie, organization.id)),
    ).toBe(ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE);
    // In their browser they are asked, also with the id written differently.
    for (const id of [workspaceId, workspaceId.toUpperCase(), `{${workspaceId}}`]) {
      const inBrowser = await call(
        rt,
        "POST",
        `/v1/workspaces/${id}/connections`,
        workspaceAdmin.cookie,
        JSON.parse(body),
      );
      expect(await stepUpCode(inBrowser), id).toBe(ADMIN_PASSKEY_STEP_UP_REQUIRED_CODE);
    }
  }, 120_000);

  test("no admin route is answered before the guard runs", () => {
    const { app } = runtime();
    const routes = app.routes as { method: string; path: string; handler: { name?: string } }[];
    const guardAt = routes.findIndex((entry) => entry.handler.name === "adminStepUpMiddleware");
    expect(guardAt).toBeGreaterThan(-1);
    const sample = (path: string) =>
      path.replace(/:[A-Za-z]+(?:\{[^}]*\})?/gu, "5d0f3c1e-2b7a-4c8e-9f61-3a4b5c6d7e8f");
    const early = routes
      .slice(0, guardAt)
      .filter((entry) => entry.method !== "ALL" && !entry.path.endsWith("*"))
      .filter((entry) => matchAdminRoute(entry.method, sample(entry.path)) !== null)
      .map((entry) => `${entry.method} ${entry.path}`);
    expect(early).toEqual([]);
  });
});
