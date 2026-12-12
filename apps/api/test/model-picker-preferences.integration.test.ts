import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { ModelPickerPreferences, WorkspaceModelCatalogResponse } from "@opengeni/contracts";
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
import { MODEL_PICKER_PREFERENCES_PATH } from "../src/routes/model-picker-preferences";

const ORIGIN = "http://opengeni.test";
let shared: SharedTestDatabase;
let db: DbClient;

beforeAll(async () => {
  const fixture = await acquireSharedTestDatabase("model-picker-preferences");
  if (!fixture) throw new Error("Model picker preference integration requires PostgreSQL");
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
    sandboxBackend: "none",
    betterAuthSecret: "model-picker-test-secret-at-least-32-bytes-long",
  });
  const auth = createManagedAuth(settings, db.db, {
    sender: "auth@example.test",
    idempotency: { scope: "test:model-picker", retentionSeconds: 86400 },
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

type Person = Awaited<ReturnType<typeof person>>;

async function save(rt: Runtime, p: Person, newestModelVersionsOnly: boolean | null) {
  const response = await rt.app.request(MODEL_PICKER_PREFERENCES_PATH, {
    method: "PUT",
    headers: sameOrigin(p.cookie),
    body: JSON.stringify({ newestModelVersionsOnly }),
  });
  expect(response.status).toBe(200);
  return ModelPickerPreferences.parse(await response.json());
}

async function organizationDefault(rt: Runtime, p: Person, newestModelVersionsOnly: boolean) {
  const response = await rt.app.request(`/v1/organizations/${p.accountId}/model-defaults`, {
    method: "PATCH",
    headers: sameOrigin(p.cookie),
    body: JSON.stringify({ newestModelVersionsOnly }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

async function catalog(rt: Runtime, p: Person) {
  const response = await rt.app.request(`/v1/workspaces/${p.workspaceId}/model-catalog`, {
    headers: { cookie: p.cookie },
  });
  expect(response.status).toBe(200);
  return WorkspaceModelCatalogResponse.parse(await response.json());
}

test("a person's own choice wins over their organization's default; null follows it", async () => {
  const rt = runtime();
  const p = await person(rt);

  const empty = await rt.app.request(MODEL_PICKER_PREFERENCES_PATH, {
    headers: { cookie: p.cookie },
  });
  expect(empty.status).toBe(200);
  expect(empty.headers.get("cache-control")).toBe("private, no-store");
  expect(ModelPickerPreferences.parse(await empty.json())).toEqual({
    newestModelVersionsOnly: null,
  });
  // Today's pickers by default.
  expect((await catalog(rt, p)).newestModelVersionsOnly).toBe(false);

  const defaults = await organizationDefault(rt, p, true);
  expect(defaults.newestModelVersionsOnly).toBe(true);
  expect((await catalog(rt, p)).newestModelVersionsOnly).toBe(true);

  expect(await save(rt, p, false)).toEqual({ newestModelVersionsOnly: false });
  expect((await catalog(rt, p)).newestModelVersionsOnly).toBe(false);

  await organizationDefault(rt, p, false);
  expect(await save(rt, p, true)).toEqual({ newestModelVersionsOnly: true });
  expect((await catalog(rt, p)).newestModelVersionsOnly).toBe(true);

  expect(await save(rt, p, null)).toEqual({ newestModelVersionsOnly: null });
  expect((await catalog(rt, p)).newestModelVersionsOnly).toBe(false);
  const rows =
    await shared.admin`select count(*)::int as count from user_model_picker_preferences where auth_user_id = ${p.userId}`;
  expect(rows[0]?.count).toBe(1);
});

test("the setting changes no defaults, models or access in the catalog", async () => {
  const rt = runtime();
  const p = await person(rt);
  const off = await catalog(rt, p);
  await organizationDefault(rt, p, true);
  await save(rt, p, true);
  const on = await catalog(rt, p);
  expect(off.newestModelVersionsOnly).toBe(false);
  expect(on.newestModelVersionsOnly).toBe(true);
  const { newestModelVersionsOnly: _off, ...offRest } = off;
  const { newestModelVersionsOnly: _on, ...onRest } = on;
  expect(onRest).toEqual(offRest);
  expect(on.defaultSelection).toEqual(off.defaultSelection);
  expect(off.models.length).toBeGreaterThan(0);
});

test("only the signed-in person reads or saves it, only from the app itself", async () => {
  const rt = runtime();
  const p = await person(rt);
  const other = await person(rt);
  await save(rt, p, true);

  const theirs = await rt.app.request(MODEL_PICKER_PREFERENCES_PATH, {
    headers: { cookie: other.cookie },
  });
  expect(ModelPickerPreferences.parse(await theirs.json())).toEqual({
    newestModelVersionsOnly: null,
  });
  expect((await catalog(rt, other)).newestModelVersionsOnly).toBe(false);

  const visible = await db.db.transaction(async (tx) => {
    await setSubjectRlsContext(tx as unknown as Database, `user:${other.userId}`);
    return await tx.execute(
      sql`select auth_user_id from user_model_picker_preferences where auth_user_id = ${p.userId}`,
    );
  });
  expect([...visible]).toHaveLength(0);

  expect((await rt.app.request(MODEL_PICKER_PREFERENCES_PATH)).status).toBeGreaterThanOrEqual(401);
  const key = `ogk_picker_${crypto.randomUUID().replaceAll("-", "")}`;
  await createApiKey(db.db, {
    accountId: other.accountId,
    workspaceId: other.workspaceId,
    name: "Picker fixture",
    prefix: key.slice(0, 12),
    keyHash: createHash("sha256").update(key).digest("hex"),
    permissions: ["sessions:create"],
  });
  const api = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  expect((await rt.app.request(MODEL_PICKER_PREFERENCES_PATH, { headers: api })).status).toBe(403);
  const put = (headers: Record<string, string>, body: unknown) =>
    rt.app.request(MODEL_PICKER_PREFERENCES_PATH, {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });
  expect((await put(api, { newestModelVersionsOnly: true })).status).toBe(403);
  for (const body of [
    { newestModelVersionsOnly: "yes" },
    {},
    { newestModelVersionsOnly: true, extra: 1 },
  ]) {
    expect((await put(sameOrigin(other.cookie), body)).status).toBe(400);
  }
  const crossSite = await put(
    { ...sameOrigin(other.cookie), origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    { newestModelVersionsOnly: true },
  );
  expect(crossSite.status).toBe(403);
  const [row] =
    await shared.admin`select count(*)::int as count from user_model_picker_preferences where auth_user_id = ${other.userId}`;
  expect(row?.count).toBe(0);
});
