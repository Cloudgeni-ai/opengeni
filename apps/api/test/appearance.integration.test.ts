import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  AppearanceResponse,
  DEFAULT_APPEARANCE_SETTINGS,
  DEFAULT_APPEARANCE_THEME,
} from "@opengeni/contracts/appearance";
import {
  createApiKey,
  createDb,
  ensureManagedAccessForUserWithOrganizationMemberships,
  setSubjectRlsContext,
  type Database,
  type DbClient,
} from "@opengeni/db";
import {
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "@opengeni/db/canonical-human-identities";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { createApp } from "../src/app";
import { createManagedAuth } from "../src/auth/managed-auth";
import { createBetterAuthSessionAdapter } from "../src/auth/managed-auth-session-adapter";
import { APPEARANCE_PATH } from "../src/routes/appearance";

const ORIGIN = "http://opengeni.test";
let shared: SharedTestDatabase;
let db: DbClient;

beforeAll(async () => {
  const fixture = await acquireSharedTestDatabase("appearance");
  if (!fixture) throw new Error("Appearance integration requires PostgreSQL");
  shared = fixture;
  db = createDb(shared.appUrl, { max: 6, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await db?.close();
  await shared?.release();
});

function runtime() {
  const settings = testSettings({
    databaseUrl: shared.appUrl,
    productAccessMode: "managed",
    publicBaseUrl: ORIGIN,
    betterAuthSecret: "appearance-test-secret-at-least-32-bytes-long",
  });
  const auth = createManagedAuth(settings, db.db, {
    sender: "auth@example.test",
    idempotency: { scope: "test:appearance", retentionSeconds: 86400 },
    send: async () => ({ status: "sent" as const, providerMessageId: null }),
  })!;
  const adapter = createBetterAuthSessionAdapter(auth, db.db);
  const app = createApp({
    settings,
    db: db.db,
    managedAuth: auth,
    managedAuthSessionAdapter: adapter,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
  return { app, adapter };
}

type Runtime = ReturnType<typeof runtime>;

async function person(rt: Runtime) {
  const userId = crypto.randomUUID();
  const email = `${userId}@example.test`;
  await shared.admin`insert into auth_users(id,name,email,email_verified) values(${userId},'Test Human',${email},true)`;
  await shared.admin`insert into auth_identities(id,user_id,provider_id,account_id,created_at,updated_at) values(${crypto.randomUUID()},${userId},'credential',${userId},now(),now())`;
  const { accessContext } = await ensureManagedAccessForUserWithOrganizationMemberships(db.db, {
    userId,
    email,
    name: "Test Human",
    emailVerified: true,
  });
  await synchronizeCanonicalHumanLoginBindings(db.db, userId);
  const { activeIdentity, loginBindings } = await getCanonicalHumanIdentityProjection(
    db.db,
    userId,
  );
  const binding = loginBindings.find((item) => item.providerId === "credential")!;
  const token = randomBytes(24).toString("hex");
  await shared.admin`insert into auth_sessions(id,user_id,token,expires_at,identity_id,identity_revision,auth_revision,login_binding_id,login_binding_revision)
    values(${crypto.randomUUID()},${userId},${token},now()+interval '1 hour',${activeIdentity.id},${activeIdentity.identityRevision},${activeIdentity.authRevision},${binding.id},${binding.revision})`;
  const cookie = (await rt.adapter.createLegacySelectedSessionCookies({ token } as never))
    .map((value) => value.split(";", 1)[0])
    .join("; ");
  return {
    userId,
    cookie,
    workspaceId: accessContext.defaultWorkspaceId!,
    accountId: accessContext.defaultAccountId!,
  };
}

const sameOrigin = (cookie: string) => ({
  cookie,
  origin: ORIGIN,
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
});

const chosen = {
  ...DEFAULT_APPEARANCE_SETTINGS,
  DEFAULT_APPEARANCE_THEME,
  mode: "dark" as const,
  dark: {
    preset: "slate" as const,
    accent: "#3b82f6" as const,
    background: "#16213e" as const,
    foreground: "default" as const,
  },
  uiFont: "local:Comic Sans MS" as const,
  textSize: "large" as const,
};

test("a person saves their look once and gets it back on every device; others never see it", async () => {
  const rt = runtime();
  const p = await person(rt);
  const other = await person(rt);

  const empty = await rt.app.request(APPEARANCE_PATH, { headers: { cookie: p.cookie } });
  expect(empty.status).toBe(200);
  expect(empty.headers.get("cache-control")).toBe("private, no-store");
  expect(AppearanceResponse.parse(await empty.json())).toEqual({ settings: null, updatedAt: null });

  const saved = await rt.app.request(APPEARANCE_PATH, {
    method: "PUT",
    headers: sameOrigin(p.cookie),
    body: JSON.stringify({ settings: chosen }),
  });
  expect(saved.status).toBe(200);
  const savedBody = AppearanceResponse.parse(await saved.json());
  expect(savedBody.settings).toEqual(chosen);
  expect(savedBody.updatedAt).not.toBeNull();

  // A second device (a fresh request with the same account) reads the same look.
  const read = AppearanceResponse.parse(
    await (await rt.app.request(APPEARANCE_PATH, { headers: { cookie: p.cookie } })).json(),
  );
  expect(read.settings).toEqual(chosen);

  // Saving again replaces the row instead of adding one.
  const reset = await rt.app.request(APPEARANCE_PATH, {
    method: "PUT",
    headers: sameOrigin(p.cookie),
    body: JSON.stringify({ settings: DEFAULT_APPEARANCE_SETTINGS }),
  });
  expect(AppearanceResponse.parse(await reset.json()).settings).toEqual(
    DEFAULT_APPEARANCE_SETTINGS,
  );
  const rows =
    await shared.admin`select settings from user_appearance_preferences where auth_user_id = ${p.userId}`;
  expect(rows).toHaveLength(1);

  const theirs = await rt.app.request(APPEARANCE_PATH, { headers: { cookie: other.cookie } });
  expect(AppearanceResponse.parse(await theirs.json())).toEqual({
    settings: null,
    updatedAt: null,
  });

  // Row-level security: another subject cannot read or overwrite the row directly.
  const visible = await db.db.transaction(async (tx) => {
    await setSubjectRlsContext(tx as unknown as Database, `user:${other.userId}`);
    return await tx.execute(
      sql`select auth_user_id from user_appearance_preferences where auth_user_id = ${p.userId}`,
    );
  });
  expect([...visible]).toHaveLength(0);
});

test("only valid choices are saved, only by the signed-in person, only from the app itself", async () => {
  const rt = runtime();
  const p = await person(rt);
  const put = (headers: Record<string, string>, body: unknown) =>
    rt.app.request(APPEARANCE_PATH, { method: "PUT", headers, body: JSON.stringify(body) });

  expect((await rt.app.request(APPEARANCE_PATH)).status).toBeGreaterThanOrEqual(401);
  // An API key acts for a workspace, not as the person: never their look.
  const key = `ogk_appearance_${crypto.randomUUID().replaceAll("-", "")}`;
  await createApiKey(db.db, {
    accountId: p.accountId,
    workspaceId: p.workspaceId,
    name: "Appearance fixture",
    prefix: key.slice(0, 12),
    keyHash: createHash("sha256").update(key).digest("hex"),
    permissions: ["sessions:create"],
  });
  const api = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  expect((await rt.app.request(APPEARANCE_PATH, { headers: api })).status).toBe(403);
  expect((await put(api, { settings: chosen })).status).toBe(403);
  for (const settings of [
    { ...chosen, dark: { ...chosen.dark, accent: "red; background: url(x)" } },
    { ...chosen, dark: { ...chosen.dark, background: "#FFF" } },
    { ...chosen, dark: { ...chosen.dark, preset: "neon" } },
    { ...chosen, dark: { ...chosen.dark, extra: true } },
    { ...chosen, uiFont: 'local:x"; } body { display: none' },
    { ...chosen, uiFont: "comic" },
    { ...chosen, extra: true },
  ]) {
    expect((await put(sameOrigin(p.cookie), { settings })).status).toBe(400);
  }
  const crossSite = await put(
    { ...sameOrigin(p.cookie), origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    { settings: chosen },
  );
  expect(crossSite.status).toBe(403);
  const [row] =
    await shared.admin`select count(*)::int as count from user_appearance_preferences where auth_user_id = ${p.userId}`;
  expect(row?.count).toBe(0);
});

test("a value saved by another release loads, with unknown choices back to the defaults", async () => {
  const rt = runtime();
  const p = await person(rt);
  await shared.admin`insert into user_appearance_preferences(auth_user_id, settings)
    values(${p.userId}, ${JSON.stringify({ light: { preset: "sand", accent: "#16a34a", background: "lavender" }, uiFont: "comic", future: 1 })}::jsonb)`;
  const body = AppearanceResponse.parse(
    await (await rt.app.request(APPEARANCE_PATH, { headers: { cookie: p.cookie } })).json(),
  );
  expect(body.settings).toEqual({
    ...DEFAULT_APPEARANCE_SETTINGS,
    light: { ...DEFAULT_APPEARANCE_THEME, preset: "sand", accent: "#16a34a" },
  });
});
