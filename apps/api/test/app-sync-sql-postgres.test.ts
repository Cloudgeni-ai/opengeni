/**
 * App data syncs into a Site SQL table, on PostgreSQL as the restricted
 * application role, with Site SQL served by the real gateway Worker's
 * `SiteDatabase` Durable Object in workerd (Miniflare). The connected tool
 * is a fake.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  AccessGrant,
  AppServerGatewayRunRequest,
  AppServerGatewayRunResult,
} from "@opengeni/contracts";
import type { Settings } from "@opengeni/config";
import type { ObjectStorageDependency, SessionWorkflowClient } from "@opengeni/core";
import {
  createDb,
  createOrganizationApiKey,
  createWorkspace,
  ensureExternalIdentity,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp, type AppDependencies } from "../src/app";
import { runAppSyncNow } from "../src/app-sync/run";
import { type AppSyncDeps, type AppSyncToolCaller } from "../src/app-sync/context";
import type { AppServerDeps } from "../src/app-server/context";
import { siteSqlTransport } from "../src/site-sql/access";
import { holdRowLocks, waitForBlockedSessions } from "./helpers/row-lock";

const SECRET = "app-sync-sql-gateway-secret-0123456789abcdef";
const ORIGIN = "https://internal.sites.test";
const GATEWAY_DIR = resolve(import.meta.dir, "../../site-gateway");
const SQL_SETTINGS: Partial<Settings> = {
  sitesCloudflareStorageEnabled: true,
  sitesGatewayInternalOrigin: ORIGIN,
  sitesGatewaySecret: SECRET,
};

let shared: SharedTestDatabase;
let db: DbClient;
let mf: { dispatchFetch: Function; dispose(): Promise<void>; ready: Promise<unknown> } | null =
  null;
let buildDir = "";

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("app-sync-sql");
  if (!acquired) throw new Error("App sync SQL tests require real PostgreSQL");
  shared = acquired;
  db = createDb(shared.appUrl);
  buildDir = mkdtempSync(join(tmpdir(), "app-sync-sql-test-"));
  const build = await Bun.build({
    entrypoints: [join(GATEWAY_DIR, "src/index.ts")],
    outdir: buildDir,
    target: "browser",
    format: "esm",
    naming: "worker.js",
  });
  if (!build.success) throw new AggregateError(build.logs, "Worker build failed");
  const { Miniflare } = await import(Bun.resolveSync("miniflare", GATEWAY_DIR));
  mf = new Miniflare({
    modules: true,
    scriptPath: join(buildDir, "worker.js"),
    modulesRoot: buildDir,
    compatibilityDate: "2026-07-01",
    bindings: {
      SITES_DOMAIN: "sites.test",
      API_ORIGIN: "http://127.0.0.1:18787",
      APP_ORIGIN: "https://app.test",
      GATEWAY_SECRET: SECRET,
      ENVIRONMENT: "test",
    },
    durableObjects: { SITE_DB: { className: "SiteDatabase", useSQLite: true } },
  });
  await mf!.ready;
  siteSqlTransport.fetch = async (input, init) =>
    (await mf!.dispatchFetch(input, {
      ...init,
      signal: undefined,
      headers: { ...(init.headers as Record<string, string>), "MF-Original-URL": input },
    })) as unknown as Response;
}, 180_000);

afterAll(async () => {
  await mf?.dispose();
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
  await db?.close();
  await shared?.release();
});

const noop = async () => undefined;
const PERMISSIONS = [
  "workspace:read",
  "sessions:read",
  "artifacts:read",
  "artifacts:publish",
  "scheduled_tasks:manage",
  "scheduled_tasks:run",
] as const;

/** Object storage in memory, enough to publish a version with server code. */
function memoryStorage() {
  const objects = new Map<string, Uint8Array>();
  const url = (key: string) => `https://storage.example.test/${key}`;
  const storage = {
    maxSinglePutSizeBytes: 5_000_000_000,
    headObject: async (key: string) => {
      const bytes = objects.get(key);
      return bytes ? { ContentLength: bytes.length, VersionToken: "v" } : null;
    },
    getObjectRange: async (input: { key: string; start: number; endInclusive: number }) => {
      const bytes = objects.get(input.key);
      return bytes
        ? { bytes: bytes.slice(input.start, input.endInclusive + 1), versionToken: "v" }
        : null;
    },
    putObject: async (input: { key: string; body: Uint8Array }) => {
      objects.set(input.key, input.body.slice());
    },
    putObjectStreamIfAbsent: async (input: { key: string; chunks: AsyncIterable<Uint8Array> }) => {
      if (objects.has(input.key)) return false;
      const parts: Uint8Array[] = [];
      for await (const part of input.chunks) parts.push(part);
      objects.set(input.key, Buffer.concat(parts));
      return true;
    },
    getObjectBytes: async (key: string) => {
      const bytes = objects.get(key);
      return bytes ? { bytes, contentType: "application/octet-stream" } : null;
    },
    createGetUrl: async (input: { key: string }) => ({
      url: url(input.key),
      expiresAt: new Date(Date.now() + 60_000),
    }),
    createPutUrl: async (input: { key: string }) => ({
      url: url(input.key),
      expiresAt: new Date(Date.now() + 60_000),
      requiredHeaders: {},
    }),
    deleteObject: async (key: string) => {
      objects.delete(key);
    },
  };
  return {
    storage: storage as unknown as ObjectStorageDependency,
    put: (putUrl: string, body: string) =>
      objects.set(new URL(putUrl).pathname.slice(1), new TextEncoder().encode(body)),
  };
}

async function fixture(
  overrides: Partial<Settings> = SQL_SETTINGS,
  objectStorage?: ObjectStorageDependency,
) {
  const [account] =
    await shared.admin`insert into managed_accounts (name) values ('App sync SQL fixture') returning id`;
  const accountId = String(account!.id);
  const workspace = await createWorkspace(db.db, { accountId, name: "Team workspace" });
  const token = crypto.randomUUID();
  await createOrganizationApiKey(db.db, {
    accountId,
    name: "Service fixture",
    prefix: "test",
    keyHash: createHash("sha256").update(token).digest("hex"),
    permissions: [...PERMISSIONS, "workspace:admin", "members:manage", "account:admin"],
  });
  const deps = {
    db: db.db,
    bus: new MemoryEventBus(),
    settings: testSettings({
      productAccessMode: "configured",
      sandboxBackend: "none",
      // The fake orders tool, configured for the workspace (site-tool-data.ts).
      mcpServers: [{ id: "orders-server", name: "Orders", url: "https://orders.example/mcp" }],
      ...overrides,
    }),
    objectStorage:
      objectStorage ??
      ({
        maxSinglePutSizeBytes: 5_000_000_000,
        putObject: noop,
        headObject: async () => null,
        getObjectBytes: async () => null,
        deleteObject: noop,
      } as unknown as ObjectStorageDependency),
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      syncScheduledTask: noop,
      deleteScheduledTaskSchedule: noop,
      triggerScheduledTask: noop,
    } as unknown as SessionWorkflowClient,
    managedAuth: null,
  } as unknown as AppDependencies;
  const app = createApp(deps);
  const source = "example:instance";
  const service = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const identity = await ensureExternalIdentity(db.db, {
    accountId,
    source,
    externalId: crypto.randomUUID(),
  });
  const added = await app.request(`/v1/workspaces/${workspace.id}/external-members`, {
    method: "POST",
    headers: service,
    body: JSON.stringify({
      identity: { source, externalId: identity.externalId },
      permissions: PERMISSIONS,
      operationId: crypto.randomUUID(),
    }),
  });
  expect(added.status, await added.clone().text()).toBe(200);
  const grant: AccessGrant = {
    accountId,
    workspaceId: workspace.id,
    subjectId: identity.subjectId,
    permissions: [...PERMISSIONS] as AccessGrant["permissions"],
    principalKind: "human_session",
  };
  const headers = {
    ...service,
    "x-opengeni-external-actor": encodeURIComponent(
      JSON.stringify({ mode: "external", identity: { source, externalId: identity.externalId } }),
    ),
  };
  await shared.admin`insert into session_tenancy_activations (account_id, activation_version, inventory_digest, parity_digest, activated_by)
    values (${accountId}, 1, ${"1".repeat(64)}, ${"2".repeat(64)}, 'app-sync-sql-test')`;
  const base = `/v1/workspaces/${workspace.id}/published-artifacts`;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await app.request(`${base}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: response.status, json, text };
  };
  const published = await call("POST", "", {
    title: "Orders",
    html: "<!doctype html><h1>Orders</h1>",
    idempotencyKey: crypto.randomUUID(),
    visibility: "workspace",
  });
  expect(published.status, published.text).toBe(201);
  return {
    deps: deps as AppDependencies & AppSyncDeps,
    grant,
    call,
    siteId: String(published.json.artifact.id),
    versionId: String(published.json.version.id),
  };
}

function fakeTool(answer: () => unknown) {
  let calls = 0;
  const callTool: AppSyncToolCaller = async () => {
    calls += 1;
    return { content: [{ type: "text", text: JSON.stringify(answer()) }] } as never;
  };
  return { callTool, calls: () => calls };
}

const tool = { serverId: "orders-server", toolName: "list_orders" };

test("a shared sync upserts rows into an SQL table by key, and removeMissing deletes its rows", async () => {
  const f = await fixture();
  const base = `/${f.siteId}`;
  expect((await f.call("PUT", `${base}/sql/settings`, { enabled: true })).status).toBe(200);
  const migrated = await f.call("POST", `${base}/sql/migrations`, {
    name: "create_orders",
    sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, customer TEXT, total REAL, tags TEXT, note TEXT);",
  });
  expect(migrated.status, migrated.text).toBe(201);
  const query = await f.call("PUT", `${base}/sql/queries/list_orders`, {
    sql: "SELECT id, customer, total, tags, note FROM orders ORDER BY id",
    audience: "signed_in",
  });
  expect(query.status, query.text).toBeLessThan(300);
  // A row the app wrote itself keeps its own columns and is never removed by the sync.
  expect(
    (
      await f.call("POST", `${base}/sql/execute`, {
        sql: "INSERT INTO orders (id, customer, note) VALUES ('manual', 'Me', 'mine')",
      })
    ).status,
  ).toBe(200);

  let items: unknown[] = [
    { id: "o-1", customer: { name: "Ada" }, total: 10, tags: ["new"] },
    { id: "o-2", customer: { name: "Grace" }, total: 5, tags: [] },
  ];
  const fake = fakeTool(() => ({ items }));
  const target = {
    table: "orders",
    keyColumn: "id",
    columns: { customer: "customer.name", total: "total", tags: "tags" },
  };
  const created = await f.call("POST", `${base}/syncs`, {
    name: "Orders",
    target,
    tool,
    recordsPath: "items",
    key: "id",
    removeMissing: true,
    schedule: { type: "manual" },
  });
  expect(created.status, created.text).toBe(201);
  expect(created.json).toMatchObject({ target, collection: "orders", removeMissing: true });
  const syncId = String(created.json.id);

  const first = await runAppSyncNow(f.deps, f.grant, f.siteId, syncId, fake.callTool);
  expect(first.lastRun).toMatchObject({
    status: "succeeded",
    summary: { received: 2, written: 2, removed: 0 },
  });
  const rows = async () =>
    (await f.call("POST", `${base}/sql/queries/list_orders`, {})).json.rows as unknown[];
  expect(await rows()).toEqual([
    { id: "manual", customer: "Me", total: null, tags: null, note: "mine" },
    { id: "o-1", customer: "Ada", total: 10, tags: '["new"]', note: null },
    { id: "o-2", customer: "Grace", total: 5, tags: "[]", note: null },
  ]);

  // Updated in place by key; o-2 is gone from the tool, so it is removed.
  items = [{ id: "o-1", customer: { name: "Ada L." }, total: 12, tags: ["new"] }];
  const second = await runAppSyncNow(f.deps, f.grant, f.siteId, syncId, fake.callTool);
  expect(second.lastRun.summary).toMatchObject({ written: 1, removed: 1 });
  expect(await rows()).toEqual([
    { id: "manual", customer: "Me", total: null, tags: null, note: "mine" },
    { id: "o-1", customer: "Ada L.", total: 12, tags: '["new"]', note: null },
  ]);

  // The sync shows the table on the app's own status.
  const status = await f.call("GET", `${base}/data/syncs`);
  expect(status.json.syncs[0]).toMatchObject({ collection: "orders", table: "orders" });

  // A row the app changed after the sync wrote it is kept when the tool stops
  // returning it; a row still as the sync wrote it is removed.
  items = [
    { id: "o-1", customer: { name: "Ada L." }, total: 12, tags: ["new"] },
    { id: "o-3", customer: { name: "Alan" }, total: 7, tags: [] },
  ];
  await runAppSyncNow(f.deps, f.grant, f.siteId, syncId, fake.callTool);
  expect(
    (
      await f.call("POST", `${base}/sql/execute`, {
        sql: "UPDATE orders SET customer = 'Ada Lovelace' WHERE id = 'o-1'",
      })
    ).status,
  ).toBe(200);
  items = [{ id: "o-4", customer: { name: "Edsger" }, total: 1, tags: [] }];
  const third = await runAppSyncNow(f.deps, f.grant, f.siteId, syncId, fake.callTool);
  expect(third.lastRun.summary).toMatchObject({ written: 1, removed: 1 });
  expect(((await rows()) as Array<{ id: string }>).map((row) => row.id)).toEqual([
    "manual",
    "o-1",
    "o-4",
  ]);
});

test("a table sync needs a members-only database, checked when it writes", async () => {
  const f = await fixture();
  const base = `/${f.siteId}`;
  const settings = (body: Record<string, unknown>) => f.call("PUT", `${base}/sql/settings`, body);
  expect((await settings({ enabled: true, audience: "app" })).json.audience).toBe("app");
  await f.call("POST", `${base}/sql/migrations`, {
    name: "create_orders",
    sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, total REAL);",
  });
  const body = {
    name: "Orders",
    target: { table: "orders", keyColumn: "id", columns: { total: "total" } },
    tool,
    key: "id",
    schedule: { type: "manual" },
  };
  // Saving a shared sync into a database set for everyone the app reaches is
  // refused; settings that name no audience keep that choice.
  const refused = await f.call("POST", `${base}/syncs`, body);
  expect(refused.status, refused.text).toBe(422);
  expect(refused.text).toContain("members");
  expect((await settings({ enabled: true })).json.audience).toBe("app");
  expect((await f.call("POST", `${base}/syncs`, body)).status).toBe(422);
  expect(await storedAudience(f.siteId)).toBe("app");

  const members = await settings({ enabled: true, audience: "members" });
  expect(members.status, members.text).toBe(200);
  expect(members.json).toMatchObject({ enabled: true, audience: "members" });
  const created = await f.call("POST", `${base}/syncs`, body);
  expect(created.status, created.text).toBe(201);
  const syncId = String(created.json.id);

  // Widened while it holds no rows (allowed), the run itself refuses to write.
  expect((await settings({ enabled: true, audience: "app" })).status).toBe(200);
  const fake = fakeTool(() => [{ id: "o-1", total: 3 }]);
  const blocked = await runAppSyncNow(f.deps, f.grant, f.siteId, syncId, fake.callTool);
  expect(blocked.lastRun.status, JSON.stringify(blocked.lastRun)).toBe("failed");
  expect(JSON.stringify(blocked.lastRun)).toContain("members");

  expect((await settings({ enabled: true, audience: "members" })).status).toBe(200);
  const run = await runAppSyncNow(f.deps, f.grant, f.siteId, syncId, fake.callTool);
  expect(run.lastRun.status, JSON.stringify(run.lastRun)).toBe("succeeded");
  // The release before audiences restricts it by its own mark during a rollout.
  const marks = await shared.admin<{ target: string; marker: boolean }[]>`
    select target, (connector = 'vault' and route = 'members') as marker
    from site_tool_data_sources where site_id = ${f.siteId} order by 2, 1`;
  expect(marks).toEqual([
    { target: "sql", marker: false },
    { target: "sql", marker: true },
  ]);

  // A database whose tables hold rows doesn't widen.
  const widened = await settings({ enabled: true, audience: "app" });
  expect(widened.status, widened.text).toBe(409);
  expect(widened.text).toContain("audience_locked");
  // The route keeps enabled required.
  expect((await settings({ audience: "members" })).status).toBe(422);
});

/** A members-only database with an empty orders table and a shared sync into it. */
async function membersTableSync() {
  const f = await fixture();
  const base = `/${f.siteId}`;
  const settings = (body: Record<string, unknown>) => f.call("PUT", `${base}/sql/settings`, body);
  expect((await settings({ enabled: true, audience: "members" })).status).toBe(200);
  await f.call("POST", `${base}/sql/migrations`, {
    name: "create_orders",
    sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, total REAL);",
  });
  const created = await f.call("POST", `${base}/syncs`, {
    name: "Orders",
    target: { table: "orders", keyColumn: "id", columns: { total: "total" } },
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(created.status, created.text).toBe(201);
  const audience = async () =>
    (
      await shared.admin<{ audience: string }[]>`
        select audience from site_sql_databases where site_id = ${f.siteId}`
    )[0]?.audience;
  return { f, base, settings, syncId: String(created.json.id), audience };
}

/** The app database's stored audience: null while none was ever chosen. */
async function storedAudience(siteId: string): Promise<string | null | undefined> {
  const [row] = await shared.admin<{ audience: string | null }[]>`
    select audience from site_sql_databases where site_id = ${siteId}`;
  return row?.audience;
}

test("a table sync into a database whose audience was never set: saving narrows nothing, its first run makes it members-only", async () => {
  const f = await fixture();
  const base = `/${f.siteId}`;
  // Turned on by a client that sends no audience: none is chosen.
  const enabled = await f.call("PUT", `${base}/sql/settings`, { enabled: true });
  expect(enabled.status, enabled.text).toBe(200);
  expect(enabled.json).not.toHaveProperty("audience");
  await f.call("POST", `${base}/sql/migrations`, {
    name: "create_orders",
    sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, total REAL);",
  });
  // Rows written before any sync stay, and become members-only with it.
  const before = await f.call("POST", `${base}/sql/execute`, {
    sql: "INSERT INTO orders (id, total) VALUES ('earlier', 1)",
  });
  expect(before.status, before.text).toBe(200);
  const body = {
    name: "Orders",
    target: { table: "orders", keyColumn: "id", columns: { total: "total" } },
    tool,
    key: "id",
    schedule: { type: "manual" },
  };
  const created = await f.call("POST", `${base}/syncs`, body);
  expect(created.status, created.text).toBe(201);
  const syncId = String(created.json.id);
  // A failed change of the sync narrows nothing either.
  const failed = await f.call("PATCH", `${base}/syncs/${syncId}`, {
    target: { table: "orders", keyColumn: "id", columns: { total: "total" } },
    schedule: { type: "interval", everySeconds: 60 },
  });
  expect(failed.status, failed.text).toBe(422);
  expect(await storedAudience(f.siteId)).toBeNull();
  const markers = async () =>
    (
      await shared.admin<{ count: number }[]>`
        select count(*)::int as count from site_tool_data_sources
        where site_id = ${f.siteId} and target = 'sql' and connector = 'vault' and route = 'members'`
    )[0]?.count;
  expect(await markers()).toBe(0);

  const run = await runAppSyncNow(
    f.deps,
    f.grant,
    f.siteId,
    syncId,
    fakeTool(() => [{ id: "o-1", total: 3 }]).callTool,
  );
  expect(run.lastRun.status, JSON.stringify(run.lastRun)).toBe("succeeded");
  expect(await storedAudience(f.siteId)).toBe("members");
  expect(await markers()).toBe(1);
  const described = await f.call("GET", `${base}/sql`);
  expect(described.json.audience).toBe("members");
  const rows = await f.call("POST", `${base}/sql/execute`, {
    sql: "SELECT id FROM orders ORDER BY id",
  });
  expect(rows.json.rows).toEqual([{ id: "earlier" }, { id: "o-1" }]);
  // Holding rows, it can't be widened back.
  const widened = await f.call("PUT", `${base}/sql/settings`, { enabled: true, audience: "app" });
  expect(widened.status, widened.text).toBe(409);
});

test("a manager who widens an empty database while its table sync reads keeps the widening; the run stores nothing", async () => {
  const { f, base, settings, syncId, audience } = await membersTableSync();
  let widened: Awaited<ReturnType<typeof settings>> | null = null;
  const callTool: AppSyncToolCaller = async () => {
    widened = await settings({ enabled: true, audience: "app" });
    return {
      content: [{ type: "text", text: JSON.stringify([{ id: "o-1", total: 3 }]) }],
    } as never;
  };
  const run = await runAppSyncNow(f.deps, f.grant, f.siteId, syncId, callTool);
  expect(widened!.status, widened!.text).toBe(200);
  expect(run.lastRun.status, JSON.stringify(run.lastRun)).toBe("failed");
  expect(JSON.stringify(run.lastRun)).toContain("isn't for workspace members only");
  expect(await audience()).toBe("app");
  const rows = await f.call("POST", `${base}/sql/execute`, { sql: "SELECT id FROM orders" });
  expect(rows.status, rows.text).toBe(200);
  expect(rows.json.rows).toEqual([]);
  // The manager's choice holds: they can narrow and widen it again.
  expect((await settings({ enabled: true, audience: "members" })).status).toBe(200);
  expect((await settings({ enabled: true, audience: "app" })).status).toBe(200);
});

test("a widening that lands while a table sync's change or deletion keeps its mark stays widened", async () => {
  const { f, base, settings, syncId, audience } = await membersTableSync();
  // An earlier change kept the sync's mark on the (members-only) database.
  const renamed = await f.call("PATCH", `${base}/syncs/${syncId}`, { name: "Orders 1" });
  expect(renamed.status, renamed.text).toBe(200);
  const race = async (change: () => Promise<{ status: number; text: string }>) => {
    const lock = await holdRowLocks(
      shared.adminUrl,
      (tx) => tx`select 1 from site_tool_data_sources
        where site_id = ${f.siteId} and target = 'sql'
          and not (connector = 'vault' and route = 'members')
        for update`,
    );
    expect(lock.rows).toHaveLength(1);
    const changing = change();
    await waitForBlockedSessions(shared.admin, 1);
    let settled = false;
    const widening = settings({ enabled: true, audience: "app" }).finally(() => {
      settled = true;
    });
    await waitForBlockedSessions(shared.admin, 2, () => settled);
    await lock.release();
    const [changed, widened] = await Promise.all([changing, widening]);
    expect(changed.status, changed.text).toBe(200);
    expect(widened.status, widened.text).toBe(200);
    expect(await audience()).toBe("app");
  };
  await race(() => f.call("PATCH", `${base}/syncs/${syncId}`, { name: "Orders 2" }));
  expect((await settings({ enabled: true, audience: "members" })).status).toBe(200);
  await race(() => f.call("DELETE", `${base}/syncs/${syncId}`));
}, 60_000);

test("SQL settings change enabled and audience together, or neither", async () => {
  const stored = async (siteId: string) =>
    await shared.admin<{ enabled: boolean; audience: string }[]>`
      select enabled, audience from site_sql_databases where site_id = ${siteId}`;

  // Creation refused (no SQL gateway on this deployment): no database row at all.
  const bare = await fixture({});
  const refusedCreate = await bare.call("PUT", `/${bare.siteId}/sql/settings`, {
    enabled: true,
    audience: "members",
  });
  expect(refusedCreate.status, refusedCreate.text).toBeGreaterThanOrEqual(400);
  expect(await stored(bare.siteId)).toEqual([]);

  // Created with both at once.
  const f = await fixture();
  const base = `/${f.siteId}`;
  const settings = (body: Record<string, unknown>) => f.call("PUT", `${base}/sql/settings`, body);
  expect(await stored(f.siteId)).toEqual([]);
  expect((await settings({ enabled: true, audience: "members" })).status).toBe(200);
  expect(await stored(f.siteId)).toEqual([{ enabled: true, audience: "members" }]);
  expect(
    (
      await f.call("POST", `${base}/sql/migrations`, {
        name: "create_orders",
        sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, total REAL);",
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await f.call("POST", `${base}/sql/execute`, {
        sql: "INSERT INTO orders (id, total) VALUES ('o-1', 3)",
      })
    ).status,
  ).toBe(200);

  // Turned off, it keeps its rows and its audience.
  expect((await settings({ enabled: false, audience: "members" })).status).toBe(200);
  expect(await stored(f.siteId)).toEqual([{ enabled: false, audience: "members" }]);

  // Turning it on while widening a database that holds rows is refused, and
  // neither setting changes.
  const widened = await settings({ enabled: true, audience: "app" });
  expect(widened.status, widened.text).toBe(409);
  expect(widened.text).toContain("audience_locked");
  expect(await stored(f.siteId)).toEqual([{ enabled: false, audience: "members" }]);

  // A widening the gateway can't check (unreachable) changes neither either.
  const fetchBefore = siteSqlTransport.fetch;
  siteSqlTransport.fetch = async () => {
    throw new Error("gateway unreachable");
  };
  try {
    const unchecked = await settings({ enabled: true, audience: "app" });
    expect(unchecked.status, unchecked.text).toBeGreaterThanOrEqual(500);
  } finally {
    siteSqlTransport.fetch = fetchBefore;
  }
  expect(await stored(f.siteId)).toEqual([{ enabled: false, audience: "members" }]);

  // Turning it on alone keeps the audience.
  expect((await settings({ enabled: true })).status).toBe(200);
  expect(await stored(f.siteId)).toEqual([{ enabled: true, audience: "members" }]);
});

test("a sync of server code without tools or secrets fills a table for everyone the app reaches", async () => {
  const memory = memoryStorage();
  const f = await fixture(
    { ...SQL_SETTINGS, sitesServerCodeEnabled: true, sitesDomain: "sites.test" },
    memory.storage,
  );
  const base = `/${f.siteId}`;
  // No audience chosen: read as app, so it is left out.
  expect((await f.call("PUT", `${base}/sql/settings`, { enabled: true })).json).not.toHaveProperty(
    "audience",
  );
  expect(
    (
      await f.call("POST", `${base}/sql/migrations`, {
        name: "create_snapshots",
        sql: "CREATE TABLE snapshots (run_id TEXT PRIMARY KEY, status INTEGER, body TEXT);",
      })
    ).status,
  ).toBe(201);
  // Plain code: no tools, no vault secrets.
  const upload = await f.call("POST", "/uploads");
  expect(upload.status, upload.text).toBe(200);
  memory.put(upload.json.html.putUrl, "<!doctype html><h1>Rates</h1>");
  memory.put(
    upload.json.server.putUrl,
    JSON.stringify({
      main: "index.js",
      files: [{ path: "index.js", content: "export default { fetch: () => Response.json([]) };" }],
    }),
  );
  const published = await f.call("POST", `${base}/versions`, {
    uploadId: upload.json.uploadId,
    expectedCurrentVersionId: f.versionId,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(published.status, published.text).toBeLessThan(300);
  // The gateway's isolate answers with today's rates.
  let runs = 0;
  (f.deps as unknown as AppServerDeps).appServerGatewayFetch = async (_url, init) => {
    runs += 1;
    const run = JSON.parse(String(init.body)) as AppServerGatewayRunRequest;
    return Response.json({
      status: 200,
      headers: [["content-type", "application/json"]],
      bodyBase64: Buffer.from(
        JSON.stringify([
          { id: "nok", rate: 1 },
          { id: "eur", rate: 11.5 },
        ]),
      ).toString("base64"),
      logs: "",
      error: null,
      runId: run.context.runId,
    } as unknown as AppServerGatewayRunResult);
  };
  const created = await f.call("POST", `${base}/syncs`, {
    name: "Rates",
    target: {
      table: "snapshots",
      keyColumn: "run_id",
      columns: { status: "status", body: "body" },
    },
    tool: { serverId: "opengeni", toolName: "app_server_run" },
    arguments: { path: "/rates" },
    recordsPath: "response",
    key: "runId",
    schedule: { type: "manual" },
  });
  // Into a database for everyone the app reaches: the code reaches no shared account.
  expect(created.status, created.text).toBe(201);
  const ran = await runAppSyncNow(f.deps, f.grant, f.siteId, String(created.json.id));
  expect(ran.lastRun.status, JSON.stringify(ran.lastRun)).toBe("succeeded");
  expect(runs).toBe(1);
  const rows = await f.call("POST", `${base}/sql/execute`, {
    sql: "SELECT run_id, status, body FROM snapshots",
  });
  expect(rows.status, rows.text).toBe(200);
  // One row for the run: its status and the code's answer.
  expect(rows.json.rows).toHaveLength(1);
  expect(rows.json.rows[0].status).toBe(200);
  expect(JSON.parse(rows.json.rows[0].body)).toEqual([
    { id: "nok", rate: 1 },
    { id: "eur", rate: 11.5 },
  ]);
  // Plain code's answers leave no restriction for the previous release, and
  // the database stays for everyone.
  const marks = await shared.admin<{ target: string }[]>`
    select target from site_tool_data_sources where site_id = ${f.siteId}`;
  expect(marks).toEqual([]);
  const [database] = await shared.admin<{ audience: string | null }[]>`
    select audience from site_sql_databases where site_id = ${f.siteId}`;
  expect(database?.audience).toBeNull();
});

test("a table sync must be shared and needs a key column the table has", async () => {
  const f = await fixture();
  const base = `/${f.siteId}`;
  expect((await f.call("PUT", `${base}/sql/settings`, { enabled: true })).status).toBe(200);
  await f.call("POST", `${base}/sql/migrations`, {
    name: "create_orders",
    sql: "CREATE TABLE orders (id TEXT PRIMARY KEY, total REAL);",
  });
  const body = {
    name: "Orders",
    target: { table: "orders", keyColumn: "id", columns: { total: "total" } },
    tool,
    key: "id",
    schedule: { type: "manual" },
  };
  const personal = await f.call("POST", `${base}/syncs`, { ...body, mode: "personal" });
  expect(personal.status).toBe(422);
  const both = await f.call("POST", `${base}/syncs`, { ...body, collection: "other" });
  expect(both.status).toBe(422);
  // A key column that isn't unique fails the run readably instead of adding duplicates.
  const wrongKey = await f.call("POST", `${base}/syncs`, {
    ...body,
    target: { table: "orders", keyColumn: "total", columns: { id: "id" } },
  });
  expect(wrongKey.status, wrongKey.text).toBe(201);
  const run = await runAppSyncNow(
    f.deps,
    f.grant,
    f.siteId,
    String(wrongKey.json.id),
    fakeTool(() => [{ id: "a", total: 1 }]).callTool,
  );
  expect(run.lastRun.status).toBe("failed");
  expect(run.lastRun.error).toBeTruthy();
});

test("without app SQL a table sync is refused readably", async () => {
  const f = await fixture({});
  const refused = await f.call("POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    target: { table: "orders", keyColumn: "id", columns: { total: "total" } },
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(refused.status).toBeGreaterThanOrEqual(400);
  expect(refused.json.error.message).toContain("no app SQL");
});
