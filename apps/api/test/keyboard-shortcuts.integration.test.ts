import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { KeyboardShortcutsResponse } from "@opengeni/contracts/keyboard-shortcuts";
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
import { KEYBOARD_SHORTCUTS_PATH } from "../src/routes/keyboard-shortcuts";

const ORIGIN = "http://opengeni.test";
let shared: SharedTestDatabase;
let db: DbClient;

beforeAll(async () => {
  const fixture = await acquireSharedTestDatabase("keyboard-shortcuts");
  if (!fixture) throw new Error("Keyboard shortcut integration requires PostgreSQL");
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
    betterAuthSecret: "shortcuts-test-secret-at-least-32-bytes-long",
  });
  const auth = createManagedAuth(settings, db.db, {
    sender: "auth@example.test",
    idempotency: { scope: "test:keyboard-shortcuts", retentionSeconds: 86400 },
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

const read = async (response: Response) => KeyboardShortcutsResponse.parse(await response.json());

test("a person's shortcuts follow them, one platform at a time; others never see them", async () => {
  const rt = runtime();
  const p = await person(rt);
  const other = await person(rt);
  const get = (cookie: string) => rt.app.request(KEYBOARD_SHORTCUTS_PATH, { headers: { cookie } });
  const put = (body: unknown) =>
    rt.app.request(KEYBOARD_SHORTCUTS_PATH, {
      method: "PUT",
      headers: sameOrigin(p.cookie),
      body: JSON.stringify(body),
    });

  const empty = await get(p.cookie);
  expect(empty.status).toBe(200);
  expect(empty.headers.get("cache-control")).toBe("private, no-store");
  expect(await read(empty)).toEqual({ shortcuts: { mac: {}, other: {} }, updatedAt: null });

  const mac = { "chat.new": [{ code: "Semicolon", mod: true, shift: true, label: "Ø" }] };
  const windows = { "chat.pin": [], "go.inbox": [{ code: "KeyJ", mod: true }] };
  expect((await read(await put({ platform: "mac", shortcuts: mac }))).shortcuts).toEqual({
    mac,
    other: {},
  });
  // A page on Windows that never saw the Mac change leaves it alone.
  await put({ platform: "other", shortcuts: windows });
  const both = await read(await get(p.cookie));
  expect(both.shortcuts).toEqual({ mac, other: windows });
  expect(both.updatedAt).not.toBeNull();

  // Reset all on one platform.
  expect((await read(await put({ platform: "mac", shortcuts: {} }))).shortcuts).toEqual({
    mac: {},
    other: windows,
  });
  const rows =
    await shared.admin`select shortcuts from user_keyboard_shortcuts where auth_user_id = ${p.userId}`;
  expect(rows).toHaveLength(1);

  expect((await read(await get(other.cookie))).updatedAt).toBeNull();
  // Row-level security: another subject cannot read the row directly.
  const visible = await db.db.transaction(async (tx) => {
    await setSubjectRlsContext(tx as unknown as Database, `user:${other.userId}`);
    return await tx.execute(
      sql`select auth_user_id from user_keyboard_shortcuts where auth_user_id = ${p.userId}`,
    );
  });
  expect([...visible]).toHaveLength(0);
});

test("only well-formed keys are saved, only by the signed-in person, only from the app itself", async () => {
  const rt = runtime();
  const p = await person(rt);
  const valid = { platform: "mac", shortcuts: { "chat.new": [{ code: "KeyJ", mod: true }] } };
  const put = (headers: Record<string, string>, body: unknown) =>
    rt.app.request(KEYBOARD_SHORTCUTS_PATH, {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });

  expect((await rt.app.request(KEYBOARD_SHORTCUTS_PATH)).status).toBeGreaterThanOrEqual(401);
  // An API key acts for a workspace, not as the person.
  const key = `ogk_shortcuts_${crypto.randomUUID().replaceAll("-", "")}`;
  await createApiKey(db.db, {
    accountId: p.accountId,
    workspaceId: p.workspaceId,
    name: "Shortcut fixture",
    prefix: key.slice(0, 12),
    keyHash: createHash("sha256").update(key).digest("hex"),
    permissions: ["sessions:create"],
  });
  const api = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  expect((await rt.app.request(KEYBOARD_SHORTCUTS_PATH, { headers: api })).status).toBe(403);
  expect((await put(api, valid)).status).toBe(403);

  const tooMany = Object.fromEntries(Array.from({ length: 65 }, (_, n) => [`action.n${n}`, []]));
  for (const body of [
    { ...valid, platform: "windows" },
    { ...valid, extra: true },
    { platform: "mac", shortcuts: { "<b>": [] } },
    { platform: "mac", shortcuts: { "chat.new": [{ code: "not a code" }] } },
    { platform: "mac", shortcuts: { "chat.new": [{ code: "KeyJ", label: "two" }] } },
    { platform: "mac", shortcuts: { "chat.new": [{ code: "KeyJ", meta: true }] } },
    { platform: "mac", shortcuts: { "chat.new": Array(3).fill({ code: "KeyJ", mod: true }) } },
    { platform: "mac", shortcuts: tooMany },
  ]) {
    expect((await put(sameOrigin(p.cookie), body)).status).toBe(400);
  }
  const crossSite = await put(
    { ...sameOrigin(p.cookie), origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    valid,
  );
  expect(crossSite.status).toBe(403);
  const [row] =
    await shared.admin`select count(*)::int as count from user_keyboard_shortcuts where auth_user_id = ${p.userId}`;
  expect(row?.count).toBe(0);
});

test("the largest allowed change fits, and what another release saved still loads", async () => {
  const rt = runtime();
  const p = await person(rt);
  const largest = Object.fromEntries(
    Array.from({ length: 64 }, (_, n) => [
      `a${String(n).padStart(2, "0")}`.padEnd(64, "x"),
      Array(2).fill({
        code: "K".padEnd(24, "x"),
        mod: true,
        shift: true,
        alt: true,
        control: true,
        label: "Ø",
      }),
    ]),
  );
  for (const platform of ["mac", "other"]) {
    const saved = await rt.app.request(KEYBOARD_SHORTCUTS_PATH, {
      method: "PUT",
      headers: sameOrigin(p.cookie),
      body: JSON.stringify({ platform, shortcuts: largest }),
    });
    expect(saved.status).toBe(200);
  }

  const stored = {
    mac: { "chat.new": [{ code: "KeyJ", mod: true, future: 1 }], "chat.pin": [{ chord: "x" }] },
    future: {},
  };
  await shared.admin`update user_keyboard_shortcuts set shortcuts = ${JSON.stringify(stored)}::text::jsonb where auth_user_id = ${p.userId}`;
  const body = await read(
    await rt.app.request(KEYBOARD_SHORTCUTS_PATH, { headers: { cookie: p.cookie } }),
  );
  expect(body.shortcuts).toEqual({
    mac: { "chat.new": [{ code: "KeyJ", mod: true }] },
    other: {},
  });
});
