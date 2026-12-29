import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ScheduledTaskAgentConfig, type AccessGrant } from "@opengeni/contracts";
import {
  eventMatchesTrigger,
  grantFromLimitedCredential,
  ScheduledTaskScheduleRefusedError,
  ScheduledTaskScheduleUnavailableError,
  workspaceActivityEvent,
  type ObjectStorageDependency,
  type SessionWorkflowClient,
} from "@opengeni/core";
import { APP_PACKAGE_SYNC_HOOKS } from "../src/app-sync/package-hooks";
import {
  claimAppSyncRun,
  claimEventSourceFeed,
  claimEventTriggerDispatch,
  createDb,
  createEventSource,
  createOrganizationApiKey,
  createScheduledTask,
  DatabaseTransactionError,
  createScheduledTaskRun,
  createSession,
  EVENT_AUTOMATION_MAX_CHAIN_DEPTH,
  finishAppSyncRun,
  SiteDataError,
  createWorkspace,
  deleteEventSource,
  enqueueAppSyncRun,
  ensureExternalIdentity,
  eventOccurrenceProducerKey,
  getScheduledTask,
  listScheduledTaskRuns,
  markEventOccurrenceStarted,
  markSiteToolData,
  recordEventDelivery,
  updateScheduledTask,
  withWorkspaceRls,
  type DbClient,
} from "@opengeni/db";
import { insertSessionTurnRowForTest } from "@opengeni/db/session-turn-fixtures";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { HTTPException } from "hono/http-exception";
import postgres from "postgres";
import { sql as dbSql } from "drizzle-orm";
import { createApp, type AppDependencies } from "../src/app";
import {
  readSiteToolAccountInventory,
  type SiteToolAccountInventory,
} from "../src/site-tool-routing";
import {
  appSyncStatusForSite,
  createAppSync,
  createAppSyncFromDefinition,
  listAppSyncDefinitions,
  updateAppSync,
} from "../src/app-sync/manage";
import { drainAppSyncRuns, runAppSyncNow } from "../src/app-sync/run";
import { type AppSyncDeps, type AppSyncToolCaller } from "../src/app-sync/context";
import { setAppSyncOptIn } from "../src/app-sync/opt-in";
import { readSiteSharedSyncTools } from "../src/workspace-tool-target";
import {
  keepSyncToolDataMarked,
  markToolData,
  markToolDataBeforeSyncWrite,
} from "../src/site-tool-data";
import { setSiteDataCollectionAudience } from "../src/site-data/operations";
import { holdRowLocks, waitForBlockedSessions } from "./helpers/row-lock";

// App data sync against PostgreSQL as the restricted application role. The
// connected tool is a fake; everything else (automations, run history, Site
// Data writes and access rules) is real. No session or model is involved.
let shared: SharedTestDatabase;
let db: DbClient;
/** Superuser writer for fixture rows built by hand. */
let adminDb: DbClient;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("app-sync");
  if (!acquired) throw new Error("App sync tests require real PostgreSQL");
  shared = acquired;
  db = createDb(shared.appUrl);
  adminDb = createDb(shared.adminUrl, { max: 1 });
}, 180_000);
afterAll(async () => {
  await adminDb?.close();
  await db?.close();
  await shared?.release();
});

const noop = async () => undefined;
const managerPermissions = [
  "workspace:read",
  "sessions:read",
  "sessions:create",
  "artifacts:read",
  "artifacts:publish",
  "scheduled_tasks:manage",
  "scheduled_tasks:run",
] as const;
const viewerPermissions = ["workspace:read", "sessions:read", "artifacts:read"] as const;

function memoryObjectStorage() {
  const objects = new Map<string, Uint8Array>();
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
      return bytes ? { bytes, contentType: "text/html" } : null;
    },
    createGetUrl: async (input: { key: string; responseContentDisposition?: string }) => ({
      url: `https://storage.example.test/${input.key}${input.responseContentDisposition ? "?download=1" : ""}`,
      expiresAt: new Date(Date.now() + 60_000),
    }),
    createPutUrl: async (input: { key: string }) => ({
      url: `https://storage.example.test/${input.key}`,
      expiresAt: new Date(Date.now() + 60_000),
      requiredHeaders: {},
    }),
    deleteObject: async (key: string) => {
      objects.delete(key);
    },
  };
  return { storage: storage as unknown as ObjectStorageDependency, objects };
}

type Who = { subjectId: string; grant: AccessGrant; headers: Record<string, string> };

async function fixture() {
  const inventory: { current: AppSyncDeps["appSyncToolInventory"] } = { current: undefined };
  const [account] =
    await shared.admin`insert into managed_accounts (name) values ('App sync fixture') returning id`;
  const accountId = String(account!.id);
  const workspace = await createWorkspace(db.db, { accountId, name: "Team workspace" });
  const token = crypto.randomUUID();
  await createOrganizationApiKey(db.db, {
    accountId,
    name: "Service fixture",
    prefix: "test",
    keyHash: createHash("sha256").update(token).digest("hex"),
    permissions: [
      "workspace:read",
      "workspace:admin",
      "members:manage",
      "sessions:read",
      "sessions:create",
      "artifacts:read",
      "artifacts:publish",
      "scheduled_tasks:manage",
      "scheduled_tasks:run",
      "account:admin",
    ],
  });
  const settings = testSettings({
    productAccessMode: "configured",
    sandboxBackend: "none",
    // The fake orders tool, configured for the workspace: readers of what a
    // shared sync stored must be able to use it (site-tool-data.ts).
    mcpServers: [{ id: "orders-server", name: "Orders", url: "https://orders.example/mcp" }],
  });
  const deps = {
    db: db.db,
    bus: new MemoryEventBus(),
    settings,
    objectStorage: memoryObjectStorage().storage,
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
    // Tests give people connector accounts through `inventories` below.
    appSyncToolInventory: (routeDeps: never, grant: AccessGrant) =>
      (inventory.current ?? readSiteToolAccountInventory)(routeDeps, grant),
  } as unknown as AppDependencies;
  const app = createApp(deps);
  const source = "example:instance";
  const service = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const person = async (permissions: readonly string[]): Promise<Who> => {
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
        permissions,
        operationId: crypto.randomUUID(),
      }),
    });
    expect(added.status, await added.clone().text()).toBe(200);
    return {
      subjectId: identity.subjectId,
      grant: {
        accountId,
        workspaceId: workspace.id,
        subjectId: identity.subjectId,
        permissions: [...permissions] as AccessGrant["permissions"],
        principalKind: "human_session",
      },
      headers: {
        ...service,
        "x-opengeni-external-actor": encodeURIComponent(
          JSON.stringify({
            mode: "external",
            identity: { source, externalId: identity.externalId },
          }),
        ),
      },
    };
  };
  const owner = await person(managerPermissions);
  const alice = await person(viewerPermissions);
  const bob = await person(viewerPermissions);
  const teammate = await person(managerPermissions);
  await shared.admin`insert into session_tenancy_activations (account_id, activation_version, inventory_digest, parity_digest, activated_by)
    values (${accountId}, 1, ${"1".repeat(64)}, ${"2".repeat(64)}, 'app-sync-test')`;
  const base = `/v1/workspaces/${workspace.id}/published-artifacts`;
  const request = async (who: Who, method: string, path: string, body?: unknown) => {
    const response = await app.request(`${base}${path}`, {
      method,
      headers: who.headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: response.status, json };
  };
  const published = await request(owner, "POST", "", {
    title: "Orders",
    html: "<!doctype html><h1>Orders</h1>",
    idempotencyKey: crypto.randomUUID(),
    visibility: "workspace",
  });
  expect(published.status, JSON.stringify(published.json)).toBe(201);
  const siteId = String(published.json.artifact.id);
  const versionId = String(published.json.version.id);
  return {
    app,
    deps: deps as AppDependencies & AppSyncDeps,
    accountId,
    workspace,
    owner,
    alice,
    bob,
    teammate,
    siteId,
    versionId,
    request,
    inventory,
  };
}

const tool = { serverId: "orders-server", toolName: "list_orders" };

/** A fake connected tool: answers per calling person, records every call. */
function fakeTool(answer: (subjectId: string, args: Record<string, unknown>) => unknown) {
  const calls: Array<{ subjectId: string; args: Record<string, unknown> }> = [];
  const callTool: AppSyncToolCaller = async ({ grant, arguments: args }) => {
    calls.push({ subjectId: grant.subjectId, args });
    const value = answer(grant.subjectId, args);
    if (value instanceof Error) throw value;
    return { content: [{ type: "text", text: JSON.stringify(value) }] } as never;
  };
  return { callTool, calls };
}

test("a shared sync upserts kept fields by key, with no session, and reports its last run", async () => {
  const f = await fixture();
  const defined = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  expect(defined.status, JSON.stringify(defined.json)).toBe(201);

  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    arguments: { status: "open" },
    recordsPath: "data.items",
    key: "id",
    fields: ["id", "total", "customer.name"],
    schedule: { type: "interval", everySeconds: 3600 },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  expect(created.json).toMatchObject({ mode: "shared", ownerSubjectId: f.owner.subjectId });

  // Too frequent schedules are refused readably.
  const tooOften = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    schedule: { type: "interval", everySeconds: 60 },
  });
  expect(tooOften.status).toBe(422);
  // Viewers can't manage syncs.
  expect((await f.request(f.alice, "GET", `/${f.siteId}/syncs`)).status).toBe(403);

  let total = 10;
  const fake = fakeTool(() => ({
    data: {
      items: [
        { id: "o-1", total, secret: "drop me", customer: { name: "Ada", email: "a@example.com" } },
        { id: 2, total: 5, customer: { name: "Grace" } },
        { total: 1 },
      ],
    },
  }));
  const first = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(first.lastRun).toMatchObject({
    status: "succeeded",
    error: null,
    summary: { received: 3, written: 2, skipped: 1, truncated: false, people: null },
  });
  expect(fake.calls).toEqual([{ subjectId: f.owner.subjectId, args: { status: "open" } }]);

  total = 42;
  const second = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(second.lastRun.status).toBe("succeeded");

  // A viewer reads the shared records: updated in place, only kept fields.
  const read = await f.request(f.alice, "POST", `/${f.siteId}/data/query`, {
    collection: "orders",
  });
  expect(read.status, JSON.stringify(read.json)).toBe(200);
  const records = (read.json.records as Array<{ key: string; data: unknown; owner: string }>)
    .map((record) => ({ key: record.key, data: record.data }))
    .sort((a, b) => a.key.localeCompare(b.key));
  expect(records).toEqual([
    { key: "2", data: { id: 2, total: 5, customer: { name: "Grace" } } },
    { key: "o-1", data: { id: "o-1", total: 42, customer: { name: "Ada" } } },
  ]);

  // Run history: ordinary automation runs, no session (no model run).
  const runs = await listScheduledTaskRuns(f.deps.db, f.workspace.id, syncId);
  expect(runs).toHaveLength(2);
  for (const run of runs) {
    expect(run.actionKind).toBe("app_sync");
    expect(run.sessionId ?? null).toBeNull();
    expect(run.status).toBe("succeeded");
    expect(run.syncSummary?.written).toBe(2);
  }

  // The App reads its last sync time and result.
  const status = await f.request(f.alice, "GET", `/${f.siteId}/data/syncs`);
  expect(status.status, JSON.stringify(status.json)).toBe(200);
  expect(status.json.syncs).toHaveLength(1);
  expect(status.json.syncs[0]).toMatchObject({
    id: syncId,
    collection: "orders",
    mode: "shared",
    active: true,
    optedIn: null,
    lastRun: { status: "succeeded", error: null },
  });
  expect(typeof status.json.syncs[0].lastRun.at).toBe("string");
});

test("a sync a limited credential made, changed or started keeps that limit on what it writes", async () => {
  const f = await fixture();
  const signedIn = f.owner.grant;
  const limited: AccessGrant = { ...signedIn, metadata: { limitedCredential: true } };
  const defined = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  expect(defined.status, JSON.stringify(defined.json)).toBe(201);
  await shared.admin`insert into workspace_webhooks (account_id, workspace_id, url, secret_encrypted, event_types)
    values (${f.accountId}, ${f.workspace.id}, 'https://example.test', 'sealed', array['app.record.added'])`;
  const make = async (grant: AccessGrant) =>
    (
      await createAppSync(f.deps, grant, f.siteId, {
        name: "Orders",
        collection: "orders",
        tool,
        key: "id",
        schedule: { type: "interval", everySeconds: 900 },
      })
    ).id;
  const change = async (grant: AccessGrant, syncId: string, patch: Record<string, unknown>) =>
    await updateAppSync(f.deps, grant, f.siteId, syncId, patch);
  /** The mark on the event of the one new record a run writes. */
  const markOf = async (start: (callTool: AppSyncToolCaller) => Promise<unknown>) => {
    const key = crypto.randomUUID();
    await start(fakeTool(() => ({ items: [{ id: key }] })).callTool);
    const facts = await shared.admin<{ limited_credential: boolean | null }[]>`
      select limited_credential from workspace_activity_events
      where workspace_id = ${f.workspace.id} and data->>'recordKey' = ${key}`;
    expect(facts).toHaveLength(1);
    return facts[0]!.limited_credential;
  };
  const onTime = (syncId: string, limitedCredential?: boolean) =>
    markOf(async (callTool) => {
      const run = await createScheduledTaskRun(f.deps.db, {
        workspaceId: f.workspace.id,
        taskId: syncId,
        triggerType: "scheduled",
        producerKey: `test:${crypto.randomUUID()}`,
      });
      await enqueueAppSyncRun(f.deps.db, {
        accountId: f.accountId,
        workspaceId: f.workspace.id,
        taskId: syncId,
        runId: run.id,
        ...(limitedCredential === undefined ? {} : { limitedCredential }),
      });
      await drainAppSyncRuns(f.deps, { limit: 50, callTool });
    });
  const now = (syncId: string, grant: AccessGrant) =>
    markOf((callTool) => runAppSyncNow(f.deps, grant, f.siteId, syncId, callTool));

  const plain = await make(signedIn);
  expect(await onTime(plain)).toBeNull();
  expect(await now(plain, signedIn)).toBeNull();
  // The limit of one run doesn't stay with the sync.
  expect(await now(plain, limited)).toBe(true);
  expect(await onTime(plain, true)).toBe(true);
  expect(await onTime(plain)).toBeNull();
  // Only pausing changes nothing it does.
  await change(limited, plain, { status: "paused" });
  await change(signedIn, plain, { status: "active" });
  expect(await onTime(plain)).toBeNull();
  await change(limited, plain, { name: "Shop orders" });
  expect(await onTime(plain)).toBe(true);
  await change(signedIn, plain, { name: "Orders" });
  expect(await onTime(plain)).toBe(true);
  expect(await onTime(await make(limited))).toBe(true);

  // Someone else pausing it takes it over, so later runs use their accounts.
  const taken = await make(signedIn);
  await change({ ...f.teammate.grant, metadata: { limitedCredential: true } }, taken, {
    status: "paused",
  });
  await updateScheduledTask(f.deps.db, f.workspace.id, taken, { status: "active" });
  expect(await onTime(taken)).toBe(true);
}, 60_000);

test("opting in to a personal sync with a limited credential limits only that person's part", async () => {
  const f = await fixture();
  const limited: AccessGrant = { ...f.alice.grant, metadata: { limitedCredential: true } };
  const defined = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/my-tasks`, {
    accessMode: "per_viewer",
  });
  expect(defined.status, JSON.stringify(defined.json)).toBe(201);
  await shared.admin`insert into workspace_webhooks (account_id, workspace_id, url, secret_encrypted, event_types)
    values (${f.accountId}, ${f.workspace.id}, 'https://example.test', 'sealed', array['app.record.added'])`;
  const { id: syncId } = await createAppSync(f.deps, f.owner.grant, f.siteId, {
    name: "My tasks",
    collection: "my-tasks",
    mode: "personal",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  const opt = (grant: AccessGrant, optedIn: boolean) =>
    setAppSyncOptIn(f.deps, grant, f.siteId, syncId, optedIn);
  /** Each person's part of one run: the tool call's limit and the mark on the event of its record. */
  const marks = async () => {
    const keys = new Map<string, string>();
    const calls = new Map<string, boolean>();
    const ran = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, async ({ grant }) => {
      const key = crypto.randomUUID();
      keys.set(grant.subjectId, key);
      calls.set(grant.subjectId, grantFromLimitedCredential(grant));
      return { content: [{ type: "text", text: JSON.stringify([{ id: key }]) }] } as never;
    });
    expect(ran.lastRun).toMatchObject({ status: "succeeded" });
    const of = async (who: Who) => {
      const facts = await shared.admin<{ limited_credential: boolean | null }[]>`
        select limited_credential from workspace_activity_events
        where workspace_id = ${f.workspace.id} and data->>'recordKey' = ${keys.get(who.subjectId)!}`;
      expect(facts).toHaveLength(1);
      const event = facts[0]!.limited_credential;
      expect(calls.get(who.subjectId)).toBe(event === true);
      return event;
    };
    return { alice: await of(f.alice), bob: await of(f.bob) };
  };

  await opt(limited, true);
  await opt(f.bob.grant, true);
  expect(await marks()).toEqual({ alice: true, bob: null });
  // It stays until they opt out.
  await opt(f.alice.grant, true);
  expect(await marks()).toEqual({ alice: true, bob: null });
  await opt(f.alice.grant, false);
  await opt(f.alice.grant, true);
  expect(await marks()).toEqual({ alice: null, bob: null });
}, 60_000);

test("a failing tool fails the run in history and shows as the App's last sync error", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, { accessMode: "shared" });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);

  // A tool that asks first can't be approved in an unattended run.
  const asking = fakeTool(
    () => new HTTPException(409, { message: "tool_gateway_approval_required" }),
  );
  const approval = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, asking.callTool);
  expect(approval.lastRun.status).toBe("failed");
  expect(approval.lastRun.error).toContain("asks for approval");

  // A tool error result fails it too, with the tool's own message.
  const erroring: AppSyncToolCaller = async () =>
    ({ isError: true, content: [{ type: "text", text: "rate limited" }] }) as never;
  const failed = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, erroring);
  expect(failed.lastRun).toMatchObject({ status: "failed" });
  expect(failed.lastRun.error).toContain("rate limited");

  const runs = await listScheduledTaskRuns(f.deps.db, f.workspace.id, syncId);
  expect(runs.map((run) => run.status)).toEqual(["failed", "failed"]);
  expect(runs.some((run) => (run.error ?? "").includes("rate limited"))).toBe(true);

  const status = await f.request(f.alice, "GET", `/${f.siteId}/data/syncs`);
  expect(status.json.syncs[0].lastRun).toMatchObject({ status: "failed" });
  expect(status.json.syncs[0].lastRun.error).toContain("rate limited");
  const listed = await f.request(f.owner, "GET", `/${f.siteId}/syncs`);
  expect(listed.json.syncs[0].lastRun.error).toContain("rate limited");

  // Somebody outside the workspace learns that it failed, not what the tool said.
  const published = async (access: "member" | "invited" | "user" | "guest") => {
    const { syncs } = await appSyncStatusForSite(
      f.deps,
      {
        kind: "published_viewer",
        accountId: f.accountId,
        workspaceId: f.workspace.id,
        site: {
          id: f.siteId,
          title: "Orders",
          status: "active",
          visibility: "workspace",
          ownerSubjectId: f.owner.subjectId,
          createdBySubjectId: f.owner.subjectId,
        },
        principal: access === "guest" ? "guest:visitor" : `user:${f.alice.subjectId}`,
        guest: access === "guest",
        access,
      },
      f.siteId,
    );
    return syncs[0]!.lastRun;
  };
  expect((await published("member"))?.error).toContain("rate limited");
  for (const access of ["invited", "user", "guest"] as const)
    expect(await published(access)).toMatchObject({
      status: "failed",
      error: "The last run failed",
    });
  // An error or a record holding a NUL character, which the database can't
  // store, still settles the run with a reason.
  const nulError: AppSyncToolCaller = async () =>
    ({ isError: true, content: [{ type: "text", text: "bad\u0000 gateway" }] }) as never;
  const settled = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, nulError);
  expect(settled.lastRun).toMatchObject({ status: "failed" });
  const recorded = await f.request(f.owner, "GET", `/${f.siteId}/syncs`);
  expect(recorded.json.syncs[0].lastRun.error).toContain("bad gateway");
  const nulRecord = fakeTool(() => [{ id: "o-1", note: "a\u0000b" }]);
  const refused = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, nulRecord.callTool);
  expect(refused.lastRun).toMatchObject({ status: "failed" });
  expect(refused.lastRun.error).toContain("NUL character");
});

test("a run the database fails records a plain error, never the SQL or the records' values", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, { accessMode: "shared" });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  // The record write fails in the database, as a real failure would.
  const name = `fail_records_${f.workspace.id.replaceAll("-", "")}`;
  await shared.admin.unsafe(
    `create function ${name}() returns trigger language plpgsql security definer as $$
      begin raise exception 'injected record write failure'; end $$`,
  );
  await shared.admin.unsafe(
    `create trigger ${name} before insert or update on site_data_records for each row
      when (new.workspace_id = '${f.workspace.id}') execute function ${name}()`,
  );
  const marker = `tool-data-${crypto.randomUUID()}`;
  const logged: unknown[] = [];
  const deps = {
    ...f.deps,
    observability: {
      ...f.deps.observability,
      warn: (...args: unknown[]) => void logged.push(args),
    },
  } as typeof f.deps;
  try {
    const fake = fakeTool(() => [{ id: "o-1", note: marker }]);
    const run = await runAppSyncNow(deps, f.owner.grant, f.siteId, syncId, fake.callTool);
    expect(run.lastRun.status).toBe("failed");
    expect(run.lastRun.error).toBe("The sync stopped on a database error. Try again later.");
  } finally {
    await shared.admin.unsafe(`drop trigger ${name} on site_data_records`);
    await shared.admin.unsafe(`drop function ${name}()`);
  }
  // Stored and shown without the SQL or values; the log keeps the database's own message.
  const runs = await listScheduledTaskRuns(f.deps.db, f.workspace.id, syncId);
  expect(runs.map((run) => run.status)).toEqual(["failed"]);
  const status = await f.request(f.alice, "GET", `/${f.siteId}/data/syncs`);
  for (const shown of [JSON.stringify(runs), JSON.stringify(status.json)]) {
    expect(shown).not.toContain(marker);
    expect(shown).not.toContain("site_data_records");
  }
  expect(JSON.stringify(logged)).toContain("injected record write failure");
  expect(JSON.stringify(logged)).not.toContain(marker);

  // A transaction that failed to get a connection or commit reads the same.
  const lost = fakeTool(
    () =>
      new DatabaseTransactionError(
        "settlement",
        Object.assign(new Error("terminating connection due to administrator command"), {
          name: "PostgresError",
          code: "57P01",
        }),
      ),
  );
  const again = await runAppSyncNow(deps, f.owner.grant, f.siteId, syncId, lost.callTool);
  expect(again.lastRun.error).toBe("The sync stopped on a database error. Try again later.");
  expect(JSON.stringify(logged.at(-1))).toContain("terminating connection");
});

test("a personal sync fills only the opted-in person's own records", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/my-tasks`, {
    accessMode: "per_viewer",
    privateRecords: true,
  });
  // A shared sync can't fill a per_viewer collection.
  const wrongMode = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Tasks",
    collection: "my-tasks",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(wrongMode.status).toBe(422);
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "My tasks",
    collection: "my-tasks",
    mode: "personal",
    tool,
    key: "id",
    schedule: { type: "calendar", hour: 7, minute: 0, timeZone: "Europe/Oslo" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);

  const optIn = await f.request(f.alice, "PUT", `/${f.siteId}/syncs/${syncId}/subscription`);
  expect(optIn.status, JSON.stringify(optIn.json)).toBe(200);
  expect(optIn.json).toEqual({ syncId, optedIn: true, account: null });

  const fake = fakeTool((subjectId) => [{ id: "t-1", title: `task of ${subjectId}` }]);
  const run = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(run.lastRun).toMatchObject({
    status: "succeeded",
    summary: { written: 1, people: { total: 1, failed: 0 } },
  });
  // The tool ran as Alice only, never as the owner or Bob.
  expect(fake.calls.map((call) => call.subjectId)).toEqual([f.alice.subjectId]);

  const mine = await f.request(f.alice, "POST", `/${f.siteId}/data/query`, {
    collection: "my-tasks",
  });
  expect(mine.json.records).toHaveLength(1);
  expect(mine.json.records[0]).toMatchObject({
    key: "t-1",
    owner: `user:${f.alice.subjectId}`,
    data: { title: `task of ${f.alice.subjectId}` },
  });
  for (const other of [f.bob, f.owner]) {
    const theirs = await f.request(other, "POST", `/${f.siteId}/data/query`, {
      collection: "my-tasks",
    });
    expect(theirs.json.records).toEqual([]);
  }

  // Each viewer sees their own opt-in and last run.
  const aliceStatus = await f.request(f.alice, "GET", `/${f.siteId}/data/syncs`);
  expect(aliceStatus.json.syncs[0]).toMatchObject({
    mode: "personal",
    optedIn: true,
    lastRun: { status: "succeeded" },
  });
  const bobStatus = await f.request(f.bob, "GET", `/${f.siteId}/data/syncs`);
  expect(bobStatus.json.syncs[0]).toMatchObject({ optedIn: false, lastRun: null });

  // Opting out stops further runs for that person.
  const optOut = await f.request(f.alice, "DELETE", `/${f.siteId}/syncs/${syncId}/subscription`);
  expect(optOut.json).toEqual({ syncId, optedIn: false, account: null });
  await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(fake.calls).toHaveLength(1);
});

test("a paused sync runs when someone runs it now, and its schedule stays off", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "interval", everySeconds: 900 },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  const paused = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    status: "paused",
  });
  expect(paused.status, JSON.stringify(paused.json)).toBe(200);
  expect((await getScheduledTask(f.deps.db, f.workspace.id, syncId))?.status).toBe("paused");

  // Trying a sync out before turning it on: run now works while it is paused.
  const fake = fakeTool(() => ({ items: [{ id: "a" }, { id: "b" }] }));
  const run = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(run.lastRun).toMatchObject({ status: "succeeded", error: null, summary: { written: 2 } });
  expect(fake.calls).toHaveLength(1);
  const [settled] = await listScheduledTaskRuns(f.deps.db, f.workspace.id, syncId);
  expect(settled).toMatchObject({ status: "succeeded", triggerType: "manual" });
  expect((await getScheduledTask(f.deps.db, f.workspace.id, syncId))?.status).toBe("paused");

  // Before it is turned on, only its owner can run it: another manager can't
  // run it on the owner's connection, and nothing is recorded.
  const notOwner = await runAppSyncNow(
    f.deps,
    f.teammate.grant,
    f.siteId,
    syncId,
    fake.callTool,
  ).catch((error: unknown) => error);
  expect(notOwner).toBeInstanceOf(SiteDataError);
  expect(notOwner).toMatchObject({
    code: "conflict",
    details: { reason: "paused_sync_owner_only" },
  });
  const viaApi = await f.request(f.teammate, "POST", `/${f.siteId}/syncs/${syncId}/run`, {});
  expect(viaApi.status, JSON.stringify(viaApi.json)).toBe(409);
  expect(fake.calls).toHaveLength(1);
  expect(await listScheduledTaskRuns(f.deps.db, f.workspace.id, syncId)).toHaveLength(1);

  // An installed sync arrives paused and can be tried the same way.
  const [definition] = await listAppSyncDefinitions(f.deps, f.owner.grant, f.siteId);
  const installed = await createAppSyncFromDefinition(f.deps, f.owner.grant, f.siteId, {
    ...definition!,
    name: "Orders (installed)",
  });
  expect(installed.status).toBe("paused");
  const tried = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, installed.id, fake.callTool);
  expect(tried.lastRun.status).toBe("succeeded");

  // The paused schedule itself still can't start a run, and a deleted sync
  // can't be run at all.
  for (const triggerType of ["scheduled", "event"] as const) {
    const refused = await createScheduledTaskRun(f.deps.db, {
      workspaceId: f.workspace.id,
      taskId: syncId,
      triggerType,
      producerKey: `test-fire:${crypto.randomUUID()}`,
    }).catch((error: unknown) => error);
    expect(refusalMessage(refused)).toContain("lifecycle changed during admission");
  }
  const removed = await f.request(f.owner, "DELETE", `/${f.siteId}/syncs/${syncId}`);
  expect(removed.status, JSON.stringify(removed.json)).toBe(200);
  const gone = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool).catch(
    (error: unknown) => error,
  );
  expect(gone).toBeInstanceOf(SiteDataError);
  expect(fake.calls).toHaveLength(2);
  expect(await listScheduledTaskRuns(f.deps.db, f.workspace.id, syncId)).toHaveLength(1);

  // A paused automation's agent still can't be started by a manual run row.
  const automation = await createScheduledTask(f.deps.db, {
    accountId: f.accountId,
    workspaceId: f.workspace.id,
    name: "Paused automation",
    status: "paused",
    schedule: { type: "manual" },
    temporalScheduleId: `paused-automation-${crypto.randomUUID()}`,
    runMode: "new_session",
    overlapPolicy: "skip",
    agentConfig: { prompt: "Check", resources: [], tools: [], metadata: {} },
    createdBy: { kind: "service", subjectId: "scheduler" },
    metadata: {},
  });
  const manualRun = (taskId: string, actionKind: "agent_turn" | "app_sync") =>
    withWorkspaceRls(f.deps.db, f.workspace.id, (tx) =>
      tx.execute(dbSql`insert into scheduled_task_runs
        (account_id, workspace_id, task_id, trigger_type, status, action_kind, accepted_execution_snapshot)
        values (${f.accountId}::uuid, ${f.workspace.id}::uuid, ${taskId}::uuid,
          'manual', 'queued', ${actionKind}, '{}'::jsonb)`),
    ).catch((error: unknown) => error);
  expect(refusalMessage(await manualRun(automation.id, "agent_turn"))).toContain(
    "lifecycle changed during admission",
  );
  // Only an app sync's own manual run skips the paused check: not a run of
  // another kind on a paused task, and not a run of a deleted sync.
  expect(refusalMessage(await manualRun(automation.id, "app_sync"))).toContain(
    "lifecycle changed during admission",
  );
  expect(refusalMessage(await manualRun(syncId, "app_sync"))).toContain(
    "lifecycle changed during admission",
  );
});

function refusalMessage(error: unknown): string {
  const refusal = error as { message?: string; cause?: { message?: string } } | undefined;
  return `${refusal?.message} ${refusal?.cause?.message}`;
}

test("queued runs from the worker execute; syncs export and install paused", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "interval", everySeconds: 900 },
  });
  const syncId = String(created.json.id);

  // What the worker does for a scheduled fire: a run plus a queue entry.
  const run = await createScheduledTaskRun(f.deps.db, {
    workspaceId: f.workspace.id,
    taskId: syncId,
    triggerType: "schedule",
    producerKey: `test-fire:${crypto.randomUUID()}`,
  });
  await enqueueAppSyncRun(f.deps.db, {
    accountId: f.accountId,
    workspaceId: f.workspace.id,
    taskId: syncId,
    runId: run.id,
  });
  const fake = fakeTool(() => ({ items: [{ id: "a" }, { id: "b" }] }));
  let drained = 0;
  for (let pass = 0; pass < 5 && drained === 0; pass += 1)
    drained = (await drainAppSyncRuns(f.deps, { limit: 50, callTool: fake.callTool })).claimed;
  expect(drained).toBeGreaterThan(0);
  const [settled] = await listScheduledTaskRuns(f.deps.db, f.workspace.id, syncId);
  expect(settled).toMatchObject({ id: run.id, status: "succeeded", actionKind: "app_sync" });
  expect(settled!.syncSummary?.written).toBe(2);
  // A drained run is not executed twice.
  await drainAppSyncRuns(f.deps, { limit: 50, callTool: fake.callTool });
  expect(fake.calls).toHaveLength(1);

  const definitions = await listAppSyncDefinitions(f.deps, f.owner.grant, f.siteId);
  expect(definitions).toEqual([
    expect.objectContaining({
      name: "Orders",
      collection: "orders",
      mode: "shared",
      tool,
      key: "id",
      schedule: expect.objectContaining({ type: "interval", everySeconds: 900 }),
    }),
  ]);
  const installed = await createAppSyncFromDefinition(
    f.deps,
    f.owner.grant,
    f.siteId,
    definitions[0]!,
  );
  expect(installed.status).toBe("paused");
  expect((await getScheduledTask(f.deps.db, f.workspace.id, installed.id))?.status).toBe("paused");

  const removed = await f.request(f.owner, "DELETE", `/${f.siteId}/syncs/${syncId}`);
  expect(removed.status, JSON.stringify(removed.json)).toBe(200);
  const listed = await f.request(f.owner, "GET", `/${f.siteId}/syncs`);
  expect(listed.json.syncs.map((sync: { id: string }) => sync.id)).toEqual([installed.id]);

  // App packages carry syncs through the same definitions. A replayed
  // install finds the sync by name instead of creating it twice, and a
  // definition this deployment can't read is reported, not fatal.
  const exported = await APP_PACKAGE_SYNC_HOOKS.list({
    deps: f.deps,
    grant: f.owner.grant,
    appId: f.siteId,
  });
  expect(exported).toEqual([expect.objectContaining({ name: "Orders" })]);
  const replayed = await APP_PACKAGE_SYNC_HOOKS.createPaused({
    deps: f.deps,
    grant: f.owner.grant,
    appId: f.siteId,
    syncs: [
      ...exported,
      { name: "Broken" },
      {
        ...exported[0]!,
        name: "Monthly orders",
        schedule: { type: "calendar", timeZone: "UTC", hour: 6, minute: 0, daysOfMonth: [1] },
      },
    ],
    installKey: crypto.randomUUID(),
  });
  expect(replayed.created).toEqual(["Orders"]);
  expect(replayed.notCreated).toEqual([
    { name: "Broken", reason: "This sync isn't in a format this deployment knows" },
    // A rule of ours it breaks is named, so the installer knows what to fix.
    {
      name: "Monthly orders",
      reason:
        "schedule.daysOfMonth: Schedules can't run on days of the month yet, so daysOfMonth can't be saved. Use daysOfWeek for a weekly schedule, or an interval.",
    },
  ]);
  const after = await f.request(f.owner, "GET", `/${f.siteId}/syncs`);
  expect(after.json.syncs).toHaveLength(1);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A connector with accounts ("orders"), and which accounts each person has. */
function inventories(
  f: Fixture,
  accounts: Record<string, Array<{ serverId: string; shared?: boolean }>>,
) {
  f.inventory.current = async (_deps, grant): Promise<SiteToolAccountInventory> => ({
    canonical: new Map([
      ["orders", { capabilityId: null, name: "Orders", providerDomain: "orders.example" }],
    ]),
    plain: new Set(),
    accounts: (accounts[grant.subjectId] ?? []).map((account) => ({
      serverId: account.serverId,
      canonicalServerId: "orders",
      connector: "Orders",
      account: `${account.serverId}@example.com`,
      connectionId: crypto.randomUUID(),
      ...(account.shared ? { shared: true } : {}),
    })),
  });
}

async function syncRuns(f: Fixture, syncId: string) {
  return await shared.admin<Array<{ status: string; chain_depth: number; error: string | null }>>`
    select status, chain_depth, error from scheduled_task_runs
    where workspace_id = ${f.workspace.id} and task_id = ${syncId} order by created_at, id`;
}

test("an automation woken by a sync's changes can't loop through app_sync_run past the chain limit", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  const syncId = String(created.json.id);
  // Someone listens for App changes, so they are recorded with their depth.
  await shared.admin`insert into workspace_webhooks (account_id, workspace_id, url, secret_encrypted, event_types)
    values (${f.accountId}, ${f.workspace.id}, 'https://example.test', 'sealed', array['app.record.added'])`;
  let next = 0;
  const fake = fakeTool(() => [{ id: `order-${(next += 1)}` }]);

  // Automation A, which an `app.record.added` event wakes. Its runs are
  // made the way the event dispatcher makes them: one deeper than the event.
  const automationId = crypto.randomUUID();
  await createScheduledTask(f.deps.db, {
    id: automationId,
    accountId: f.accountId,
    workspaceId: f.workspace.id,
    name: "React to new orders",
    status: "active",
    visibility: "workspace_shared",
    schedule: { type: "manual" },
    temporalScheduleId: `scheduled-task-${automationId}`,
    runMode: "new_session_per_run",
    overlapPolicy: "skip",
    action: { kind: "agent_turn" },
    agentConfig: ScheduledTaskAgentConfig.parse({ prompt: "Refresh the orders" }),
    createdBy: { kind: "subject", subjectId: f.owner.subjectId },
    metadata: {},
  } as never);
  const automationAgent = async (depth: number): Promise<AccessGrant> => {
    const run = { id: crypto.randomUUID() };
    const session = await createSession(db.db, {
      accountId: f.accountId,
      workspaceId: f.workspace.id,
      initialMessage: "Refresh the orders",
      resources: [],
      tools: [],
      metadata: { scheduledTaskRunId: run.id },
      model: "gpt-5.6-sol",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    } as never);
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`insert into scheduled_task_runs (id, task_id, trigger_type, status, account_id,
          workspace_id, session_id, fired_at, chain_depth)
        values (${run.id}, ${automationId}, 'event', 'running', ${f.accountId}, ${f.workspace.id},
          ${session.id}, now(), ${depth})`;
    });
    // The turn the automation's run started (fixture rows, so database
    // guards for real dispatch are bypassed).
    const turn = await adminDb.db.transaction(async (tx) => {
      await tx.execute(dbSql`set local session_replication_role = replica`);
      const now = new Date();
      return await insertSessionTurnRowForTest(tx, {
        turn: {
          accountId: f.accountId,
          workspaceId: f.workspace.id,
          sessionId: session.id,
          triggerEventId: crypto.randomUUID(),
          temporalWorkflowId: `app-sync-loop-${crypto.randomUUID()}`,
          status: "running",
          position: 0,
          prompt: "Refresh the orders",
          model: "gpt-5.6-sol",
          reasoningEffort: "medium",
          sandboxBackend: "none",
          executionGeneration: 1,
          createdAt: now,
          updatedAt: now,
        },
        initiator: { kind: "subject", subjectId: f.owner.subjectId },
        initiatorContext: { accepted: true },
        initiatingHumanSubjectId: null,
        scheduledTaskRunId: run.id,
      });
    });
    const attemptId = crypto.randomUUID();
    await shared.admin.begin(async (tx) => {
      await tx`UPDATE sessions SET active_turn_id = ${turn.id} WHERE id = ${session.id}`;
      await tx`UPDATE session_turns SET active_attempt_id = ${attemptId} WHERE id = ${turn.id}`;
      await tx`
        INSERT INTO session_turn_attempts (
          id, account_id, workspace_id, session_id, turn_id, execution_generation,
          state, temporal_workflow_id, temporal_workflow_run_id, temporal_activity_id,
          verified_control_revision, mcp_approval_policies
        ) VALUES (
          ${attemptId}, ${f.accountId}, ${f.workspace.id}, ${session.id}, ${turn.id}, 1,
          'running', 'app-sync-wf', ${`run-${attemptId}`}, ${`activity-${attemptId}`}, 0, '{}'::jsonb
        )`;
    });
    return {
      accountId: f.accountId,
      workspaceId: f.workspace.id,
      subjectId: "worker:first-party-mcp",
      permissions: ["artifacts:read", "artifacts:publish", "scheduled_tasks:run"],
      principalKind: "agent_attempt",
      metadata: { sessionId: session.id, turnId: turn.id, attemptId, executionGeneration: 1 },
    };
  };
  const newestEventDepth = async () => {
    const [row] = await shared.admin<
      {
        id: string;
        chain_depth: number;
        automation_id: string | null;
        automation_run_id: string | null;
        subject_id: string | null;
        data: Record<string, unknown>;
      }[]
    >`
      select id, chain_depth, automation_id, automation_run_id, subject_id, data
      from workspace_activity_events
      where workspace_id = ${f.workspace.id} and type = 'app.record.added'
      order by created_at desc, id desc limit 1`;
    // A sync runs no model, so its writes aren't Opengeni's own: a trigger
    // with default settings still hears them.
    expect(row?.automation_run_id).toBeNull();
    const event = workspaceActivityEvent(
      {
        id: row!.id,
        type: "app.record.added",
        occurredAt: new Date().toISOString(),
        sessionId: null,
        turnId: null,
        subjectId: row!.subject_id,
        automationId: row!.automation_id,
        automationRunId: row!.automation_run_id,
        chainDepth: Number(row!.chain_depth),
        data: row!.data,
        chatTitle: null,
        automationName: null,
        subjectLabel: null,
        url: null,
        appId: f.siteId,
      },
      null,
    );
    expect(
      eventMatchesTrigger(event, {
        eventTypes: ["app.record.added"],
        conditions: [],
        includeOwnEvents: false,
      }),
    ).toBe(true);
    return Number(row!.chain_depth);
  };

  // A person runs the sync: a chain of depth 1.
  await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  const depths = [await newestEventDepth()];
  // The dispatcher wakes A for events below the limit; A runs the sync again.
  for (let guard = 0; guard < 10 && depths.at(-1)! < EVENT_AUTOMATION_MAX_CHAIN_DEPTH; guard += 1) {
    const agent = await automationAgent(depths.at(-1)! + 1);
    const result = await runAppSyncNow(f.deps, agent, f.siteId, syncId, fake.callTool);
    expect(result.lastRun.status).toBe("succeeded");
    depths.push(await newestEventDepth());
  }
  expect(depths).toEqual([1, 3]);
  expect((await syncRuns(f, syncId)).map((run) => run.chain_depth)).toEqual([1, 3]);

  // An automation already at the limit can't run the sync at all.
  const deep = await automationAgent(EVENT_AUTOMATION_MAX_CHAIN_DEPTH);
  const refused = await runAppSyncNow(f.deps, deep, f.siteId, syncId, fake.callTool).catch(
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(SiteDataError);
  expect((refused as SiteDataError).message).toContain("loop");
  expect(fake.calls).toHaveLength(2);
});

test("a long run renews its lease, and a run that overlaps another is skipped", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/mine`, {
    accessMode: "per_viewer",
    privateRecords: true,
  });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Mine",
    collection: "mine",
    mode: "personal",
    tool,
    key: "id",
    schedule: { type: "interval", everySeconds: 3600 },
  });
  const syncId = String(created.json.id);
  for (const who of [f.alice, f.bob])
    expect((await f.request(who, "PUT", `/${f.siteId}/syncs/${syncId}/subscription`)).status).toBe(
      200,
    );
  const lease = async () => {
    const [row] = await shared.admin<{ live: boolean }[]>`
      select lease_until > now() + interval '60 seconds' as live from app_sync_queue
      where task_id = ${syncId}`;
    return row?.live ?? null;
  };
  let otherExecutor = -1;
  let renewedBeforeSecondPerson: boolean | null = null;
  const fake = fakeTool((subjectId) => {
    if (subjectId === f.alice.subjectId) return [{ id: "a" }];
    return [{ id: "b" }];
  });
  const callTool: AppSyncToolCaller = async (input) => {
    if (input.grant.subjectId === f.alice.subjectId)
      // The first person's call outlives the lease.
      await shared.admin`update app_sync_queue set lease_until = now() - interval '1 second'
        where task_id = ${syncId}`;
    else {
      renewedBeforeSecondPerson = await lease();
      // Another executor finds nothing to take over.
      otherExecutor = (await drainAppSyncRuns(f.deps, { limit: 50, callTool: fake.callTool }))
        .claimed;
    }
    return await fake.callTool(input);
  };
  const run = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, callTool);
  expect(run.lastRun).toMatchObject({
    status: "succeeded",
    summary: { written: 2, people: { total: 2, failed: 0 } },
  });
  expect(renewedBeforeSecondPerson).toBe(true);
  expect(otherExecutor).toBe(0);

  // Overlap: one run is in progress (claimed), a second one waits.
  const enqueue = async () => {
    const queued = await createScheduledTaskRun(f.deps.db, {
      workspaceId: f.workspace.id,
      taskId: syncId,
      triggerType: "scheduled",
      producerKey: `overlap:${crypto.randomUUID()}`,
    });
    await enqueueAppSyncRun(f.deps.db, {
      accountId: f.accountId,
      workspaceId: f.workspace.id,
      taskId: syncId,
      runId: queued.id,
    });
    return queued.id;
  };
  const first = await enqueue();
  const inProgress = await claimAppSyncRun(f.deps.db, {
    workspaceId: f.workspace.id,
    runId: first,
  });
  expect(inProgress?.overlapping).toBe(false);
  // Queue ids are listed across workspaces only outside any workspace
  // context; inside another workspace's context none of them are visible.
  const appRole = postgres(shared.appUrl, { max: 1 });
  try {
    const seen = await appRole.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${crypto.randomUUID()}, true),
        set_config('opengeni.workspace_id', ${crypto.randomUUID()}, true)`;
      return await tx`select run_id from app_sync_queue`;
    });
    expect(seen).toHaveLength(0);
    const outside = await appRole`select run_id from app_sync_queue where run_id = ${first}`;
    expect(outside).toHaveLength(1);
  } finally {
    await appRole.end();
  }
  const second = await enqueue();
  const before = fake.calls.length;
  expect((await drainAppSyncRuns(f.deps, { limit: 50, callTool: fake.callTool })).claimed).toBe(1);
  expect(fake.calls).toHaveLength(before);
  const [skipped] = await listScheduledTaskRuns(f.deps.db, f.workspace.id, syncId).then((runs) =>
    runs.filter((item) => item.id === second),
  );
  expect(skipped).toMatchObject({ status: "skipped" });
  expect(skipped!.error).toContain("still in progress");
  await finishAppSyncRun(f.deps.db, {
    workspaceId: f.workspace.id,
    runId: first,
    status: "succeeded",
    error: null,
    summary: null,
  });
});

test("changing what a personal sync runs clears its opt-ins", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/mine`, {
    accessMode: "per_viewer",
  });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Mine",
    collection: "mine",
    mode: "personal",
    tool,
    arguments: { status: "open" },
    key: "id",
    schedule: { type: "manual" },
  });
  const syncId = String(created.json.id);
  await f.request(f.alice, "PUT", `/${f.siteId}/syncs/${syncId}/subscription`);
  const optedIn = async () =>
    (await f.request(f.alice, "GET", `/${f.siteId}/data/syncs`)).json.syncs[0].optedIn;
  expect(await optedIn()).toBe(true);

  // Renaming or rescheduling keeps consent; same arguments in another order too.
  const renamed = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    name: "My open orders",
    arguments: { status: "open" },
    schedule: { type: "interval", everySeconds: 3600 },
  });
  expect(renamed.status, JSON.stringify(renamed.json)).toBe(200);
  expect(await optedIn()).toBe(true);

  // Ending the opt-ins is part of the change: when it fails, nothing is saved.
  const trigger = `keep_opt_ins_${f.workspace.id.replaceAll("-", "")}`;
  await shared.admin.unsafe(
    `create function ${trigger}() returns trigger language plpgsql security definer as $$
      begin raise exception 'injected opt-in failure'; end $$`,
  );
  await shared.admin.unsafe(
    `create trigger ${trigger} before delete on app_sync_subscriptions for each row
      when (old.workspace_id = '${f.workspace.id}') execute function ${trigger}()`,
  );
  try {
    const failed = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
      arguments: { status: "all" },
    });
    expect(failed.status).toBeGreaterThanOrEqual(500);
  } finally {
    await shared.admin.unsafe(`drop trigger ${trigger} on app_sync_subscriptions`);
    await shared.admin.unsafe(`drop function ${trigger}()`);
  }
  const kept = await f.request(f.owner, "GET", `/${f.siteId}/syncs`);
  expect(kept.json.syncs[0].arguments).toEqual({ status: "open" });
  expect(await optedIn()).toBe(true);

  // New arguments: people opt in again.
  const changed = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    arguments: { status: "all" },
  });
  expect(changed.status).toBe(200);
  expect(changed.json.subscribers).toBe(0);
  expect(await optedIn()).toBe(false);

  // So does a new tool.
  await f.request(f.alice, "PUT", `/${f.siteId}/syncs/${syncId}/subscription`);
  await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    tool: { serverId: "orders-server", toolName: "list_all_orders" },
  });
  expect(await optedIn()).toBe(false);

  // And new paging, which fills in arguments of its own. Saving it unchanged keeps consent.
  await f.request(f.alice, "PUT", `/${f.siteId}/syncs/${syncId}/subscription`);
  expect(await optedIn()).toBe(true);
  const page = async (body: Record<string, unknown>) => {
    const paged = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, body);
    expect(paged.status, JSON.stringify(paged.json)).toBe(200);
    return await optedIn();
  };
  const paging = { mode: "cursor", cursorPath: "next", cursorArgument: "after" };
  expect(await page({ paging })).toBe(false);
  await f.request(f.alice, "PUT", `/${f.siteId}/syncs/${syncId}/subscription`);
  expect(await page({ paging })).toBe(true);
  expect(await page({ name: "My orders" })).toBe(true);
  expect(await page({ paging: null })).toBe(false);
});

test("each person's run uses their own account, and a new owner's shared sync uses theirs", async () => {
  const f = await fixture();
  inventories(f, {
    [f.owner.subjectId]: [{ serverId: "account-owner" }],
    [f.teammate.subjectId]: [{ serverId: "account-teammate" }],
    [f.alice.subjectId]: [{ serverId: "account-alice-2" }, { serverId: "account-alice" }],
    [f.bob.subjectId]: [{ serverId: "account-workspace", shared: true }],
  });
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/mine`, {
    accessMode: "per_viewer",
    privateRecords: true,
  });
  const ownRoute = { serverId: "account-owner", toolName: "list_orders" };
  const sharedSync = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool: ownRoute,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(sharedSync.status, JSON.stringify(sharedSync.json)).toBe(201);
  const sharedId = String(sharedSync.json.id);
  const fake = fakeTool(() => [{ id: "x" }]);
  const identities: Array<{ subjectId: string; serverId: string }> = [];
  const callTool: AppSyncToolCaller = async (input) => {
    identities.push({ subjectId: input.grant.subjectId, serverId: input.identity.serverId });
    return await fake.callTool(input);
  };
  await runAppSyncNow(f.deps, f.owner.grant, f.siteId, sharedId, callTool);
  expect(identities.at(-1)).toEqual({ subjectId: f.owner.subjectId, serverId: "account-owner" });

  // Another manager saves it: they own it, on their own account.
  const taken = await f.request(f.teammate, "PATCH", `/${f.siteId}/syncs/${sharedId}`, {
    name: "Team orders",
  });
  expect(taken.status, JSON.stringify(taken.json)).toBe(200);
  expect(taken.json).toMatchObject({
    ownerSubjectId: f.teammate.subjectId,
    tool: { serverId: "account-teammate", toolName: "list_orders" },
  });
  await runAppSyncNow(f.deps, f.teammate.grant, f.siteId, sharedId, callTool);
  expect(identities.at(-1)).toEqual({
    subjectId: f.teammate.subjectId,
    serverId: "account-teammate",
  });

  // Personal: Alice's own account; Bob has only the workspace's shared one.
  const personal = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Mine",
    collection: "mine",
    mode: "personal",
    tool: ownRoute,
    key: "id",
    schedule: { type: "manual" },
  });
  const personalId = String(personal.json.id);
  // Alice has two accounts. Opting in without choosing works as before (her
  // first own account) and lists them; she can pick one, and it is kept.
  const unchosen = await f.request(f.alice, "PUT", `/${f.siteId}/syncs/${personalId}/subscription`);
  expect(unchosen.status, JSON.stringify(unchosen.json)).toBe(200);
  expect(unchosen.json).toMatchObject({ syncId: personalId, optedIn: true, account: null });
  expect(unchosen.json.accounts.map((choice: { id: string }) => choice.id).sort()).toEqual([
    "account-alice",
    "account-alice-2",
  ]);
  await runAppSyncNow(f.deps, f.owner.grant, f.siteId, personalId, callTool);
  expect(identities.at(-1)).toEqual({ subjectId: f.alice.subjectId, serverId: "account-alice-2" });
  const chosen = await f.request(f.alice, "PUT", `/${f.siteId}/syncs/${personalId}/subscription`, {
    account: "account-alice",
  });
  expect(chosen.json).toEqual({ syncId: personalId, optedIn: true, account: "account-alice" });
  await runAppSyncNow(f.deps, f.owner.grant, f.siteId, personalId, callTool);
  expect(identities.at(-1)).toEqual({ subjectId: f.alice.subjectId, serverId: "account-alice" });
  // Opting in again without an account keeps her choice, and back to the other.
  const again = await f.request(f.alice, "PUT", `/${f.siteId}/syncs/${personalId}/subscription`);
  expect(again.json).toMatchObject({ optedIn: true, account: "account-alice" });
  await f.request(f.alice, "PUT", `/${f.siteId}/syncs/${personalId}/subscription`, {
    account: "account-alice-2",
  });
  const foreign = await f.request(f.bob, "PUT", `/${f.siteId}/syncs/${personalId}/subscription`, {
    account: "account-alice",
  });
  expect(foreign.status).toBe(422);
  await f.request(f.bob, "PUT", `/${f.siteId}/syncs/${personalId}/subscription`);
  const run = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, personalId, callTool);
  expect(identities.at(-1)).toEqual({ subjectId: f.alice.subjectId, serverId: "account-alice-2" });
  expect(identities.some((item) => item.subjectId === f.bob.subjectId)).toBe(false);
  expect(run.lastRun.summary?.people).toEqual({ total: 2, failed: 1 });
  const bobStatus = await f.request(f.bob, "GET", `/${f.siteId}/data/syncs`);
  const bobSync = bobStatus.json.syncs.find((sync: { id: string }) => sync.id === personalId);
  expect(bobSync.lastRun.error).toContain("your own account");
});

test("a shared sync runs on the workspace's shared service connection", async () => {
  // An API-key connector connected once for the workspace with a shared key
  // from a vault (docs/secrets.md): the owner has no account of their own.
  const f = await fixture();
  inventories(f, { [f.owner.subjectId]: [{ serverId: "account-workspace", shared: true }] });
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool: { serverId: "orders", toolName: "list_orders" },
    key: "id",
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const fake = fakeTool(() => [{ id: "1" }]);
  const served: string[] = [];
  const run = await runAppSyncNow(
    f.deps,
    f.owner.grant,
    f.siteId,
    String(created.json.id),
    async (input) => {
      served.push(input.identity.serverId);
      return await fake.callTool(input);
    },
  );
  expect(served).toEqual(["account-workspace"]);
  expect(run.lastRun.status).toBe("succeeded");
  // The connect card reads the shared sync's tool to offer a shared key for it.
  expect(await readSiteSharedSyncTools(f.deps.db, f.owner.grant, f.siteId)).toContainEqual({
    serverId: "orders",
    toolName: "list_orders",
  });
});

test("an exported sync runs on the installer's own account in another workspace", async () => {
  const author = await fixture();
  inventories(author, { [author.owner.subjectId]: [{ serverId: "account-author" }] });
  await author.request(author.owner, "PUT", `/${author.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const created = await author.request(author.owner, "POST", `/${author.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool: { serverId: "account-author", toolName: "list_orders" },
    key: "id",
    schedule: { type: "interval", everySeconds: 3600 },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const exported = await APP_PACKAGE_SYNC_HOOKS.list({
    deps: author.deps,
    grant: author.owner.grant,
    appId: author.siteId,
  });
  // The connector travels, not the author's account.
  expect(exported).toEqual([
    expect.objectContaining({ tool: { serverId: "orders", toolName: "list_orders" } }),
  ]);

  const installer = await fixture();
  inventories(installer, { [installer.owner.subjectId]: [{ serverId: "account-installer" }] });
  await installer.request(installer.owner, "PUT", `/${installer.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const installed = await APP_PACKAGE_SYNC_HOOKS.createPaused({
    deps: installer.deps,
    grant: installer.owner.grant,
    appId: installer.siteId,
    syncs: exported,
    installKey: crypto.randomUUID(),
  });
  expect(installed).toEqual({ created: ["Orders"], notCreated: [] });
  const [sync] = (await installer.request(installer.owner, "GET", `/${installer.siteId}/syncs`))
    .json.syncs;
  expect(sync).toMatchObject({
    status: "paused",
    tool: { serverId: "account-installer", toolName: "list_orders" },
  });
  // The installer turns it on and it runs on their account.
  const resumed = await installer.request(
    installer.owner,
    "PATCH",
    `/${installer.siteId}/syncs/${sync.id}`,
    { status: "active" },
  );
  expect(resumed.status, JSON.stringify(resumed.json)).toBe(200);
  const used: string[] = [];
  const fake = fakeTool(() => [{ id: "o-1", total: 3 }]);
  const run = await runAppSyncNow(
    installer.deps,
    installer.owner.grant,
    installer.siteId,
    String(sync.id),
    async (input) => {
      used.push(input.identity.serverId);
      return await fake.callTool(input);
    },
  );
  expect(run.lastRun).toMatchObject({ status: "succeeded", summary: { written: 1 } });
  expect(used).toEqual(["account-installer"]);
  const records = await installer.request(
    installer.owner,
    "POST",
    `/${installer.siteId}/data/query`,
    {
      collection: "orders",
    },
  );
  expect(records.json.records).toEqual([
    expect.objectContaining({ key: "o-1", data: { id: "o-1", total: 3 } }),
  ]);
});

test("a shared sync's stored data stays restricted after it moves, until a manager resets it", async () => {
  const f = await fixture();
  for (const name of ["orders", "archive"])
    expect(
      (
        await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/${name}`, {
          accessMode: "shared_read",
        })
      ).status,
    ).toBe(201);
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  const fake = fakeTool(() => [{ id: "o-1", total: 3 }]);
  const run = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(run.lastRun.status, JSON.stringify(run.lastRun)).toBe("succeeded");

  // Alice can't use the orders tool; the owner can.
  inventories(f, { [f.owner.subjectId]: [{ serverId: "orders-server" }] });
  const read = async (who: typeof f.alice) =>
    (await f.request(who, "POST", `/${f.siteId}/data/query`, { collection: "orders" })).status;
  expect(await read(f.alice)).toBe(403);
  expect(await read(f.owner)).toBe(200);

  // The sync now fills another collection: what it stored here stays restricted.
  const moved = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    collection: "archive",
  });
  expect(moved.status, JSON.stringify(moved.json)).toBe(200);
  expect(await read(f.alice)).toBe(403);
  // And after the sync is deleted.
  expect((await f.request(f.owner, "DELETE", `/${f.siteId}/syncs/${syncId}`)).status).toBe(200);
  expect(await read(f.alice)).toBe(403);

  const resetOrders = async () => {
    const reset = await f.request(f.owner, "POST", `/${f.siteId}/data/collections/orders/reset`, {
      confirm: true,
    });
    expect(reset.status, JSON.stringify(reset.json)).toBe(200);
  };
  // A reset right after a write may race it, so marks from just before it stay.
  await resetOrders();
  expect(await read(f.alice)).toBe(403);

  // Later, a manager resets the data: nothing from the tool is left, so the mark goes.
  await shared.admin`update site_tool_data_sources set created_at = created_at - interval '5 minutes'
    where site_id = ${f.siteId}`;
  // Tombstones are immutable; age this one past its trigger for the test.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update scheduled_tasks set deleted_at = deleted_at - interval '5 minutes'
      where id = ${syncId}`;
  });
  await resetOrders();
  expect(await read(f.alice)).toBe(200);
  // The collection the sync moved to stays marked.
  expect(
    (await f.request(f.alice, "POST", `/${f.siteId}/data/query`, { collection: "archive" })).status,
  ).toBe(403);

  // New shared data after the reset marks it again.
  const again = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders again",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(again.status, JSON.stringify(again.json)).toBe(201);
  const rerun = await runAppSyncNow(
    f.deps,
    f.owner.grant,
    f.siteId,
    String(again.json.id),
    fake.callTool,
  );
  expect(rerun.lastRun.status, JSON.stringify(rerun.lastRun)).toBe("succeeded");
  expect(await read(f.alice)).toBe(403);
});

test("a sync run still writing when a manager resets the data marks each page it writes", async () => {
  const f = await fixture();
  for (const name of ["orders", "archive"])
    await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/${name}`, {
      accessMode: "shared_read",
    });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    recordsPath: "items",
    key: "id",
    paging: { mode: "cursor", cursorPath: "next", cursorArgument: "after" },
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  inventories(f, { [f.owner.subjectId]: [{ serverId: "orders-server" }] });
  const read = async () =>
    (await f.request(f.alice, "POST", `/${f.siteId}/data/query`, { collection: "orders" })).status;
  // Between its pages, the sync is pointed elsewhere and a manager resets
  // the data long after the run marked it: the old mark is gone.
  const callTool: AppSyncToolCaller = async ({ arguments: args }) => {
    if (args.after === "p2") {
      const moved = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
        collection: "archive",
      });
      expect(moved.status, JSON.stringify(moved.json)).toBe(200);
      await shared.admin`update site_tool_data_sources set created_at = created_at - interval '5 minutes'
        where site_id = ${f.siteId}`;
      const reset = await f.request(f.owner, "POST", `/${f.siteId}/data/collections/orders/reset`, {
        confirm: true,
      });
      expect(reset.status, JSON.stringify(reset.json)).toBe(200);
      expect(await read()).toBe(200);
      return {
        content: [{ type: "text", text: JSON.stringify({ items: [{ id: "b" }], next: null }) }],
      } as never;
    }
    return {
      content: [{ type: "text", text: JSON.stringify({ items: [{ id: "a" }], next: "p2" }) }],
    } as never;
  };
  const run = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, callTool);
  expect(run.lastRun.status, JSON.stringify(run.lastRun)).toBe("succeeded");
  // The page it wrote after the reset marked the collection again.
  expect(await read()).toBe(403);
});

test("a writer's mark right before a reset stays, even when the target was marked long before", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  inventories(f, { [f.owner.subjectId]: [{ serverId: "orders-server" }] });
  const scope = { accountId: f.accountId, workspaceId: f.workspace.id };
  const source = {
    target: "collection:orders",
    connector: "orders",
    route: "orders-server",
    shared: true,
  };
  const read = async () =>
    (await f.request(f.alice, "POST", `/${f.siteId}/data/query`, { collection: "orders" })).status;
  // Server code that reaches a shared account wrote here long ago (the
  // write path, markToolData).
  await markToolData({ db: db.db }, scope, f.siteId, [source]);
  await shared.admin`update site_tool_data_sources set created_at = created_at - interval '5 minutes'
    where site_id = ${f.siteId}`;
  expect(await read()).toBe(403);
  // It marks again right before its next write; a manager resets the data
  // before that write lands. The write's mark must survive the reset.
  await markToolData({ db: db.db }, scope, f.siteId, [source]);
  const reset = await f.request(f.owner, "POST", `/${f.siteId}/data/collections/orders/reset`, {
    confirm: true,
  });
  expect(reset.status, JSON.stringify(reset.json)).toBe(200);
  expect(await read()).toBe(403);
});

test("a shared-account mark raises the shared flag of an existing mark and nothing lowers it", async () => {
  const f = await fixture();
  const scope = { accountId: f.accountId, workspaceId: f.workspace.id };
  // A sync edit keeps marking only a members-only target; its marker row is not a mark.
  const defined = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
    audience: "members",
  });
  expect(defined.status, JSON.stringify(defined.json)).toBe(201);
  const marks = async () =>
    await shared.admin<{ connector: string; route: string; shared: boolean }[]>`
      select connector, route, shared from site_tool_data_sources where site_id = ${f.siteId}
        and not (connector = 'vault' and route = 'members')`;
  // A sync edit keeps its target marked first, without knowing the route is
  // a shared account.
  await keepSyncToolDataMarked({ db: db.db }, scope, f.siteId, {
    mode: "shared",
    collection: "orders",
    tool: { serverId: "orders-server", toolName: "list_orders" },
  });
  const [kept] = await marks();
  expect(kept).toMatchObject({ route: "orders-server", shared: false });
  const source = {
    target: "collection:orders",
    connector: kept!.connector,
    route: kept!.route,
    shared: true,
  };
  // A shared-account write to the same target raises the flag.
  await markToolData({ db: db.db }, scope, f.siteId, [source]);
  expect((await marks()).map((mark) => mark.shared)).toEqual([true]);
  // Neither a later sync edit nor a non-shared write lowers it.
  await keepSyncToolDataMarked({ db: db.db }, scope, f.siteId, {
    mode: "shared",
    collection: "orders",
    tool: { serverId: "orders-server", toolName: "list_orders" },
  });
  await markToolData({ db: db.db }, scope, f.siteId, [{ ...source, shared: false }]);
  expect((await marks()).map((mark) => mark.shared)).toEqual([true]);
  // A sync edit after an older non-shared mark raises it too.
  await shared.admin`update site_tool_data_sources set shared = false where site_id = ${f.siteId}`;
  await markSiteToolData(db.db, scope, f.siteId, [source]);
  expect((await marks()).map((mark) => mark.shared)).toEqual([true]);
});

test("editing a shared sync keeps its old target's mark time, so a reset right after lifts it", async () => {
  const f = await fixture();
  for (const name of ["orders", "archive"])
    await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/${name}`, {
      accessMode: "shared_read",
    });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  const run = await runAppSyncNow(
    f.deps,
    f.owner.grant,
    f.siteId,
    syncId,
    fakeTool(() => [{ id: "o-1", total: 3 }]).callTool,
  );
  expect(run.lastRun.status, JSON.stringify(run.lastRun)).toBe("succeeded");
  inventories(f, { [f.owner.subjectId]: [{ serverId: "orders-server" }] });
  const read = async (collection: string) =>
    (await f.request(f.alice, "POST", `/${f.siteId}/data/query`, { collection })).status;
  expect(await read("orders")).toBe(403);
  // The sync last wrote long ago; now a manager points it elsewhere. That
  // edit keeps the old target marked, but is not a write: the mark keeps its
  // time.
  await shared.admin`update site_tool_data_sources set created_at = created_at - interval '5 minutes'
    where site_id = ${f.siteId}`;
  const moved = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    collection: "archive",
  });
  expect(moved.status, JSON.stringify(moved.json)).toBe(200);
  expect(await read("orders")).toBe(403);
  // A reset within the minute after the edit removes what the sync stored,
  // so the restriction lifts; the sync's new target stays restricted.
  const reset = await f.request(f.owner, "POST", `/${f.siteId}/data/collections/orders/reset`, {
    confirm: true,
  });
  expect(reset.status, JSON.stringify(reset.json)).toBe(200);
  expect(await read("orders")).toBe(200);
  expect(await read("archive")).toBe(403);
});

test("a shared sync fills only a members-only collection, checked when it writes", async () => {
  const f = await fixture();
  const define = (audience?: "app" | "members") =>
    f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
      accessMode: "shared_read",
      ...(audience ? { audience } : {}),
    });
  expect((await define("app")).status).toBe(201);
  const sync = {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "manual" },
  };
  // Saving a shared sync into a collection set for everyone the app reaches
  // is refused, and the manager's choice stays.
  const refused = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, sync);
  expect(refused.status, JSON.stringify(refused.json)).toBe(422);
  expect(JSON.stringify(refused.json)).toContain("set for everyone the app reaches (app)");
  // A definition that names no audience keeps the chosen one.
  expect((await define()).json.audience).toBe("app");
  expect((await f.request(f.owner, "POST", `/${f.siteId}/syncs`, sync)).status).toBe(422);
  expect(await collectionAudience(f.siteId, "orders")).toBe("app");

  expect((await define("members")).status).toBe(200);
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, sync);
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);

  // Widened while still empty (allowed), the run itself refuses to write.
  expect((await define("app")).status).toBe(200);
  const fake = fakeTool(() => [{ id: "o-1", total: 3 }]);
  const blocked = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(blocked.lastRun.status, JSON.stringify(blocked.lastRun)).toBe("failed");
  expect(JSON.stringify(blocked.lastRun)).toContain("members");
  const read = async (who: typeof f.alice) =>
    await f.request(who, "POST", `/${f.siteId}/data/query`, { collection: "orders" });
  expect((await read(f.owner)).json.records).toEqual([]);

  expect((await define("members")).status).toBe(200);
  const run = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(run.lastRun.status, JSON.stringify(run.lastRun)).toBe("succeeded");
  // The release before audiences restricts it by its own mark during a rollout.
  // Its members-only marker stays beside the sync's mark.
  const marks = await shared.admin<{ target: string; marker: boolean }[]>`
    select target, (connector = 'vault' and route = 'members') as marker
    from site_tool_data_sources where site_id = ${f.siteId} order by 2, 1`;
  expect(marks).toEqual([
    { target: "collection:orders", marker: false },
    { target: "collection:orders", marker: true },
  ]);

  // Members only is an extra limit: a member who can't use the orders tool
  // still doesn't see what it fetched; one who can does.
  inventories(f, { [f.owner.subjectId]: [{ serverId: "orders-server" }] });
  expect((await read(f.alice)).status).toBe(403);
  inventories(f, {
    [f.owner.subjectId]: [{ serverId: "orders-server" }],
    [f.alice.subjectId]: [{ serverId: "orders-server" }],
  });
  const alice = await read(f.alice);
  expect(alice.status, JSON.stringify(alice.json)).toBe(200);
  expect(alice.json.records).toHaveLength(1);

  // It can't be widened while it holds records, even after the sync is gone.
  expect((await f.request(f.owner, "DELETE", `/${f.siteId}/syncs/${syncId}`)).status).toBe(200);
  const widened = await define("app");
  expect(widened.status, JSON.stringify(widened.json)).toBe(409);
  expect(JSON.stringify(widened.json)).toContain("audience_locked");
  // A manager resets the data; then it widens.
  const reset = await f.request(f.owner, "POST", `/${f.siteId}/data/collections/orders/reset`, {
    confirm: true,
  });
  expect(reset.status, JSON.stringify(reset.json)).toBe(200);
  expect((await define("app")).status).toBe(200);
});

/** A collection's stored audience: null while none was ever chosen. */
async function collectionAudience(
  siteId: string,
  name: string,
): Promise<string | null | undefined> {
  const [row] = await shared.admin<{ audience: string | null }[]>`
    select audience from site_data_collections where site_id = ${siteId} and name = ${name}`;
  return row?.audience;
}

/** A target's members-only markers (migration 2088), which the release before audiences reads. */
async function markerCount(siteId: string, target: string): Promise<number> {
  const [row] = await shared.admin<{ count: number }[]>`
    select count(*)::int as count from site_tool_data_sources
    where site_id = ${siteId} and target = ${target} and connector = 'vault' and route = 'members'`;
  return row?.count ?? 0;
}

test("a shared sync into a collection whose audience was never set: saving narrows nothing, its first run makes it members-only", async () => {
  const f = await fixture();
  // Guests' and people's records written before any sync stay; the sync's
  // first run makes them members-only too, as its marks restricted them before.
  const defined = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared",
  });
  expect(defined.status, JSON.stringify(defined.json)).toBe(201);
  expect(defined.json).not.toHaveProperty("audience");
  const written = await f.request(f.alice, "POST", `/${f.siteId}/data/write`, {
    operations: [
      { op: "put", collection: "orders", key: "earlier", data: { id: "earlier", total: 1 } },
    ],
  });
  expect(written.status, JSON.stringify(written.json)).toBe(200);
  const read = async (who: typeof f.alice) =>
    await f.request(who, "POST", `/${f.siteId}/data/query`, { collection: "orders" });
  expect((await read(f.alice)).status).toBe(200);
  // Alice has no account of the sync's connector.
  inventories(f, { [f.owner.subjectId]: [{ serverId: "orders-server" }] });

  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  // The save chose nothing: the collection has no audience and no marker yet.
  // The saved sync already limits reads to members who may use its connector.
  expect(await collectionAudience(f.siteId, "orders")).toBeNull();
  expect(await markerCount(f.siteId, "collection:orders")).toBe(0);
  expect((await read(f.alice)).status).toBe(403);
  inventories(f, {
    [f.owner.subjectId]: [{ serverId: "orders-server" }],
    [f.alice.subjectId]: [{ serverId: "orders-server" }],
  });
  expect((await read(f.alice)).status).toBe(200);

  const run = await runAppSyncNow(
    f.deps,
    f.owner.grant,
    f.siteId,
    syncId,
    fakeTool(() => [{ id: "o-1", total: 3 }]).callTool,
  );
  expect(run.lastRun.status, JSON.stringify(run.lastRun)).toBe("succeeded");
  expect(await collectionAudience(f.siteId, "orders")).toBe("members");
  expect(await markerCount(f.siteId, "collection:orders")).toBe(1);
  const described = await f.request(f.owner, "GET", `/${f.siteId}/data`);
  expect(
    described.json.collections.find((c: { name: string }) => c.name === "orders").audience,
  ).toBe("members");
  // A member who may use the connector reads both records; one who can't, none.
  const alice = await read(f.alice);
  expect(alice.status, JSON.stringify(alice.json)).toBe(200);
  expect(alice.json.records).toHaveLength(2);
  inventories(f, { [f.owner.subjectId]: [{ serverId: "orders-server" }] });
  expect((await read(f.alice)).status).toBe(403);
});

test("saves that fail narrow nothing; a sync the scheduler only couldn't reach yet stays saved", async () => {
  const f = await fixture();
  for (const name of ["orders", "archive"]) {
    const defined = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/${name}`, {
      accessMode: "shared_read",
    });
    expect(defined.status, JSON.stringify(defined.json)).toBe(201);
  }
  const body = (collection: string, schedule: Record<string, unknown>) => ({
    name: "Orders",
    collection,
    tool,
    key: "id",
    schedule,
  });
  const unchanged = async () => {
    expect(await collectionAudience(f.siteId, "orders")).toBeNull();
    expect(await markerCount(f.siteId, "collection:orders")).toBe(0);
  };
  // An invalid schedule is refused before anything is written.
  const invalid = await f.request(
    f.owner,
    "POST",
    `/${f.siteId}/syncs`,
    body("orders", { type: "interval", everySeconds: 60 }),
  );
  expect(invalid.status, JSON.stringify(invalid.json)).toBe(422);
  await unchanged();

  // The scheduler refuses the new schedule after the task was stored: the
  // task is removed again, and the collection is as it was.
  const workflow = f.deps.workflowClient as unknown as {
    syncScheduledTask: (input: {
      onFailure?: (tx: never, error: unknown) => Promise<Error | null>;
    }) => Promise<void>;
  };
  const original = workflow.syncScheduledTask;
  const failWith = (error: Error) => {
    workflow.syncScheduledTask = async ({ onFailure }) => {
      const rejected = await db.db.transaction(
        async (tx) => (await onFailure?.(tx as never, error)) ?? null,
      );
      if (rejected) throw rejected;
    };
  };
  const hourly = { type: "interval", everySeconds: 3600 };
  try {
    failWith(new ScheduledTaskScheduleRefusedError(new Error("too many schedules")));
    const refused = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, body("orders", hourly));
    expect(refused.status, JSON.stringify(refused.json)).toBeGreaterThanOrEqual(400);
    expect((await f.request(f.owner, "GET", `/${f.siteId}/syncs`)).json.syncs).toEqual([]);
    await unchanged();

    // A retarget the scheduler refuses is undone, and neither target narrows.
    workflow.syncScheduledTask = original;
    const saved = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, body("archive", hourly));
    expect(saved.status, JSON.stringify(saved.json)).toBe(201);
    failWith(new ScheduledTaskScheduleRefusedError(new Error("too many schedules")));
    const retarget = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${saved.json.id}`, {
      collection: "orders",
      schedule: { type: "interval", everySeconds: 7200 },
    });
    expect(retarget.status, JSON.stringify(retarget.json)).toBeGreaterThanOrEqual(400);
    const [kept] = (await f.request(f.owner, "GET", `/${f.siteId}/syncs`)).json.syncs;
    expect(kept.collection).toBe("archive");
    await unchanged();
    expect(await collectionAudience(f.siteId, "archive")).toBeNull();

    // Only unreachable: the sync stays saved (the scheduler catches up), and
    // its first run, not the save, makes its collection members-only.
    failWith(new ScheduledTaskScheduleUnavailableError(new Error("connection refused")));
    const pending = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, body("orders", hourly));
    expect(pending.status, JSON.stringify(pending.json)).toBe(201);
    await unchanged();
    workflow.syncScheduledTask = original;
    const run = await runAppSyncNow(
      f.deps,
      f.owner.grant,
      f.siteId,
      String(pending.json.id),
      fakeTool(() => [{ id: "o-1" }]).callTool,
    );
    expect(run.lastRun.status, JSON.stringify(run.lastRun)).toBe("succeeded");
    expect(await collectionAudience(f.siteId, "orders")).toBe("members");
  } finally {
    workflow.syncScheduledTask = original;
  }
});

test("a sync an older release saved or retargeted into a collection never set runs, and its run makes it members-only", async () => {
  const f = await fixture();
  for (const name of ["orders", "legacy"])
    await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/${name}`, {
      accessMode: "shared_read",
    });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  // An older pod retargets it as it saved syncs: the definition only.
  await shared.admin`update scheduled_tasks
    set action = jsonb_set(action, '{collection}', '"legacy"')
    where id = ${syncId}`;
  expect(await collectionAudience(f.siteId, "legacy")).toBeNull();
  const run = await runAppSyncNow(
    f.deps,
    f.owner.grant,
    f.siteId,
    syncId,
    fakeTool(() => [{ id: "l-1" }]).callTool,
  );
  expect(run.lastRun.status, JSON.stringify(run.lastRun)).toBe("succeeded");
  expect(await collectionAudience(f.siteId, "legacy")).toBe("members");
  expect(await markerCount(f.siteId, "collection:legacy")).toBe(1);
  // The collection the newer save pointed at, never filled, chose nothing.
  expect(await collectionAudience(f.siteId, "orders")).toBeNull();

  // An older pod's own run marks without looking at audiences; migration
  // 2088's trigger makes a collection never set members-only before it writes.
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/older`, {
    accessMode: "shared_read",
  });
  await markSiteToolData(db.db, { accountId: f.accountId, workspaceId: f.workspace.id }, f.siteId, [
    { target: "collection:older", connector: "orders", route: "orders-server", shared: true },
  ]);
  expect(await collectionAudience(f.siteId, "older")).toBe("members");
});

test("a widening that races a shared sync's first run into a collection never set holds; nothing is stored", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  const stored = async () =>
    (
      await shared.admin<{ audience: string | null; record_count: number }[]>`
        select audience, record_count::int as record_count from site_data_collections
        where site_id = ${f.siteId} and name = 'orders'`
    )[0];

  // The run's first mark and a manager's explicit app both wait on the
  // collection's row; whichever goes first, the manager's choice holds.
  const lock = await holdRowLocks(
    shared.adminUrl,
    (tx) => tx`select 1 from site_data_collections
      where site_id = ${f.siteId} and name = 'orders' for update`,
  );
  expect(lock.rows).toHaveLength(1);
  const running = runAppSyncNow(
    f.deps,
    f.owner.grant,
    f.siteId,
    syncId,
    fakeTool(() => [{ id: "o-1" }]).callTool,
  );
  await waitForBlockedSessions(shared.admin, 1);
  let settled = false;
  const widening = f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
    audience: "app",
  });
  void widening.finally(() => {
    settled = true;
  });
  await waitForBlockedSessions(shared.admin, 2, () => settled);
  await lock.release();
  const [run, widened] = await Promise.all([running, widening]);
  expect(widened.status, JSON.stringify(widened.json)).toBe(200);
  expect(run.lastRun.status, JSON.stringify(run.lastRun)).toBe("failed");
  expect(await stored()).toEqual({ audience: "app", record_count: 0 });
  // An explicit app is never narrowed by a later run either.
  const again = await runAppSyncNow(
    f.deps,
    f.owner.grant,
    f.siteId,
    syncId,
    fakeTool(() => [{ id: "o-1" }]).callTool,
  );
  expect(again.lastRun.status, JSON.stringify(again.lastRun)).toBe("failed");
  expect(await stored()).toEqual({ audience: "app", record_count: 0 });
}, 60_000);

test("a manager's edit that waits on a first run's claim of a collection never set keeps it members-only", async () => {
  const f = await fixture();
  const scope = { accountId: f.accountId, workspaceId: f.workspace.id };
  type Edit = { status: number; json: any };
  // Each edit reaches the collection while a run's claim (this release's
  // first-run claim, or the previous release's mark and its trigger) holds
  // the collection's row; it then sees the claim, never the value before it.
  const edits: Record<string, (name: string) => Promise<Edit>> = {
    "a definition that leaves out the audience": (name) =>
      f.request(f.owner, "PUT", `/${f.siteId}/data/collections/${name}`, { accessMode: "shared" }),
    "a definition for everyone": (name) =>
      f.request(f.owner, "PUT", `/${f.siteId}/data/collections/${name}`, {
        accessMode: "shared",
        audience: "app",
      }),
    "app_data_set_audience for everyone": async (name) => {
      try {
        const set = await setSiteDataCollectionAudience(
          f.deps,
          f.owner.grant,
          f.siteId,
          name,
          "app",
        );
        return { status: 200, json: set };
      } catch (error) {
        if (!(error instanceof SiteDataError) || error.code !== "conflict") throw error;
        return { status: 409, json: { message: error.message, details: error.details } };
      }
    },
  };
  const claims: Record<string, (name: string) => Promise<() => Promise<void>>> = {
    "this release's first run": async (name) => {
      let commit!: () => void;
      const committed = new Promise<void>((resolve) => {
        commit = resolve;
      });
      let claimed!: () => void;
      const held = new Promise<void>((resolve) => {
        claimed = resolve;
      });
      const done = db.db.transaction(async (tx) => {
        await markToolDataBeforeSyncWrite({ db: tx as never }, scope, f.siteId, [
          {
            target: `collection:${name}`,
            connector: "orders-server",
            route: "orders-server",
            shared: true,
          },
        ]);
        claimed();
        await committed;
      });
      await held;
      return async () => {
        commit();
        await done;
      };
    },
    "the previous release's mark": async (name) => {
      const lock = await holdRowLocks(
        shared.adminUrl,
        (tx) => tx`insert into site_tool_data_sources
            (account_id, workspace_id, site_id, target, connector, route, shared)
          values (${f.accountId}, ${f.workspace.id}, ${f.siteId}, ${`collection:${name}`},
            'orders', 'orders-server', true)
          returning target`,
      );
      return lock.release;
    },
  };
  let n = 0;
  for (const [claimName, claim] of Object.entries(claims))
    for (const [editName, edit] of Object.entries(edits)) {
      const name = `orders${(n += 1)}`;
      const defined = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/${name}`, {
        accessMode: "shared",
      });
      expect(defined.status, JSON.stringify(defined.json)).toBe(201);
      const written = await f.request(f.alice, "POST", `/${f.siteId}/data/write`, {
        operations: [{ op: "put", collection: name, key: "earlier", data: { id: "earlier" } }],
      });
      expect(written.status, JSON.stringify(written.json)).toBe(200);
      expect(await collectionAudience(f.siteId, name)).toBeNull();

      const release = await claim(name);
      let settled = false;
      const editing = edit(name);
      void editing.finally(() => {
        settled = true;
      });
      await waitForBlockedSessions(shared.admin, 1, () => settled);
      const label = `${claimName}, ${editName}`;
      expect(settled, label).toBe(false);
      await release();
      const result = await editing;
      // Kept members-only: the definition keeps it, a widening with a record is refused.
      if (editName === "a definition that leaves out the audience")
        expect(result.status, `${label}: ${JSON.stringify(result.json)}`).toBe(200);
      else {
        expect(result.status, `${label}: ${JSON.stringify(result.json)}`).toBe(409);
        expect(JSON.stringify(result.json), label).toContain("audience_locked");
      }
      expect(await collectionAudience(f.siteId, name), label).toBe("members");
      expect(await markerCount(f.siteId, `collection:${name}`), label).toBe(1);
    }
}, 60_000);

test("a manager who widens a collection never set while its shared sync reads keeps the widening", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  let widened: { status: number; json: any } | null = null;
  const callTool: AppSyncToolCaller = async () => {
    widened = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
      accessMode: "shared_read",
      audience: "app",
    });
    return { content: [{ type: "text", text: JSON.stringify([{ id: "one" }]) }] } as never;
  };
  const run = await runAppSyncNow(
    f.deps,
    f.owner.grant,
    f.siteId,
    String(created.json.id),
    callTool,
  );
  expect(widened!.status, JSON.stringify(widened!.json)).toBe(200);
  expect(run.lastRun.status, JSON.stringify(run.lastRun)).toBe("failed");
  expect(await collectionAudience(f.siteId, "orders")).toBe("app");
  // Saving it again into that collection is refused now: app was chosen.
  const patched = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${created.json.id}`, {
    collection: "orders",
  });
  expect(patched.status, JSON.stringify(patched.json)).toBe(422);
  expect(await collectionAudience(f.siteId, "orders")).toBe("app");
});

test("a target a manager widened while empty stays widened when its shared sync changes or goes; one holding data stays marked", async () => {
  const f = await fixture();
  for (const name of ["orders", "archive"])
    await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/${name}`, {
      accessMode: "shared_read",
      audience: "members",
    });
  const save = async (name: string, collection: string) => {
    const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
      name,
      collection,
      tool,
      key: "id",
      schedule: { type: "manual" },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    return String(created.json.id);
  };
  const audienceOf = async (collection: string) =>
    (await f.request(f.owner, "GET", `/${f.siteId}/data`)).json.collections.find(
      (c: any) => c.name === collection,
    ).audience;
  const marks = async (target: string) =>
    (
      await shared.admin<{ connector: string }[]>`
        select connector from site_tool_data_sources
        where site_id = ${f.siteId} and target = ${target}
          and not (connector = 'vault' and route = 'members')`
    ).map((row) => row.connector);

  // An empty target, widened on purpose: changing the sync's name, then
  // deleting it, leaves it for everyone the app reaches.
  const empty = await save("Orders", "orders");
  const widened = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
    audience: "app",
  });
  expect(widened.status, JSON.stringify(widened.json)).toBe(200);
  const renamed = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${empty}`, {
    name: "Orders again",
  });
  expect(renamed.status, JSON.stringify(renamed.json)).toBe(200);
  expect(await audienceOf("orders")).toBe("app");
  expect((await f.request(f.owner, "DELETE", `/${f.siteId}/syncs/${empty}`)).status).toBe(200);
  expect(await audienceOf("orders")).toBe("app");
  expect(await marks("collection:orders")).toEqual([]);

  // A members-only target holding the sync's data keeps its mark through a
  // change and the sync's deletion, so every release keeps restricting it.
  const filled = await save("Archive", "archive");
  const run = await runAppSyncNow(
    f.deps,
    f.owner.grant,
    f.siteId,
    filled,
    fakeTool(() => [{ id: "a-1" }]).callTool,
  );
  expect(run.lastRun.status, JSON.stringify(run.lastRun)).toBe("succeeded");
  await shared.admin`delete from site_tool_data_sources
    where site_id = ${f.siteId} and target = 'collection:archive'
      and not (connector = 'vault' and route = 'members')`;
  const changed = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${filled}`, {
    name: "Archive again",
  });
  expect(changed.status, JSON.stringify(changed.json)).toBe(200);
  expect(await marks("collection:archive")).toEqual(["orders-server"]);
  await shared.admin`delete from site_tool_data_sources
    where site_id = ${f.siteId} and target = 'collection:archive'
      and not (connector = 'vault' and route = 'members')`;
  expect((await f.request(f.owner, "DELETE", `/${f.siteId}/syncs/${filled}`)).status).toBe(200);
  expect(await marks("collection:archive")).toEqual(["orders-server"]);
  expect(await audienceOf("archive")).toBe("members");
});

test("a manager who widens an empty target while its shared sync reads keeps the widening; the run stores nothing", async () => {
  const f = await fixture();
  const define = (audience: "app" | "members") =>
    f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
      accessMode: "shared_read",
      audience,
    });
  expect((await define("members")).status).toBe(201);
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  // The manager widens the still-empty collection while the tool is answering.
  let widened: Awaited<ReturnType<typeof define>> | null = null;
  const callTool: AppSyncToolCaller = async () => {
    widened = await define("app");
    return { content: [{ type: "text", text: JSON.stringify([{ id: "one" }]) }] } as never;
  };
  const run = await runAppSyncNow(
    f.deps,
    f.owner.grant,
    f.siteId,
    String(created.json.id),
    callTool,
  );
  expect(widened!.status, JSON.stringify(widened!.json)).toBe(200);
  // The page is refused, not stored after narrowing the collection back.
  expect(run.lastRun.status, JSON.stringify(run.lastRun)).toBe("failed");
  expect(JSON.stringify(run.lastRun)).toContain("isn't for workspace members only");
  const [collection] = await shared.admin<{ audience: string; record_count: number }[]>`
    select audience, record_count::int as record_count from site_data_collections
    where site_id = ${f.siteId} and name = 'orders'`;
  expect(collection).toEqual({ audience: "app", record_count: 0 });
  // The manager's choice holds: they can narrow and widen it again.
  expect((await define("members")).status).toBe(200);
  expect((await define("app")).status).toBe(200);
});

test("a widening that lands while a shared sync's change or deletion keeps its mark stays widened", async () => {
  const f = await fixture();
  const define = (audience: "app" | "members") =>
    f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
      accessMode: "shared_read",
      audience,
    });
  expect((await define("members")).status).toBe(201);
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  // An earlier change kept the sync's mark on its (members-only) collection.
  const renamed = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    name: "Orders 1",
  });
  expect(renamed.status, JSON.stringify(renamed.json)).toBe(200);
  const audience = async () =>
    (
      await shared.admin<{ audience: string }[]>`
        select audience from site_data_collections where site_id = ${f.siteId} and name = 'orders'`
    )[0]?.audience;

  // The change (or deletion) waits at that mark while the manager widens.
  const race = async (change: () => Promise<{ status: number; json: any }>) => {
    const lock = await holdRowLocks(
      shared.adminUrl,
      (tx) => tx`select 1 from site_tool_data_sources
        where site_id = ${f.siteId} and target = 'collection:orders'
          and not (connector = 'vault' and route = 'members')
        for update`,
    );
    expect(lock.rows).toHaveLength(1);
    const changing = change();
    await waitForBlockedSessions(shared.admin, 1);
    let settled = false;
    const widening = define("app").finally(() => {
      settled = true;
    });
    // The widening waits for the change's lock on the collection (or, before
    // the fix, lands while the change waits).
    await waitForBlockedSessions(shared.admin, 2, () => settled);
    await lock.release();
    const [changed, widened] = await Promise.all([changing, widening]);
    expect(changed.status, JSON.stringify(changed.json)).toBe(200);
    expect(widened.status, JSON.stringify(widened.json)).toBe(200);
    expect(await audience()).toBe("app");
  };
  await race(() =>
    f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, { name: "Orders 2" }),
  );
  expect((await define("members")).status).toBe(200);
  await race(() => f.request(f.owner, "DELETE", `/${f.siteId}/syncs/${syncId}`));
}, 60_000);

test("a personal sync's own records don't need a members-only collection", async () => {
  const f = await fixture();
  const defined = await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/mine`, {
    accessMode: "per_viewer",
  });
  expect(defined.status, JSON.stringify(defined.json)).toBe(201);
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "My orders",
    collection: "mine",
    tool,
    key: "id",
    mode: "personal",
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
});

test("an archived App's syncs stop", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    schedule: { type: "manual" },
  });
  const archived = await f.request(f.owner, "PATCH", `/${f.siteId}/status`, {
    status: "archived",
    expectedCurrentVersionId: f.versionId,
    reason: "done",
    idempotencyKey: crypto.randomUUID(),
  });
  expect(archived.status, JSON.stringify(archived.json)).toBe(200);
  const fake = fakeTool(() => [{ id: "x" }]);
  const run = await runAppSyncNow(
    f.deps,
    f.owner.grant,
    f.siteId,
    String(created.json.id),
    fake.callTool,
  );
  expect(run.lastRun.status).toBe("failed");
  expect(run.lastRun.error).toContain("archived");
  expect(fake.calls).toHaveLength(0);
});

test("app upgrades add new syncs paused and change existing ones in place", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const make = async (who: Who, name: string) => {
    const created = await f.request(who, "POST", `/${f.siteId}/syncs`, {
      name,
      collection: "orders",
      tool,
      key: "id",
      schedule: { type: "interval", everySeconds: 3600 },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    return created.json as { id: string; status: string };
  };
  const orders = await make(f.owner, "Orders");
  await make(f.teammate, "Theirs");
  await make(f.owner, "Kept");
  const definitions = await listAppSyncDefinitions(f.deps, f.owner.grant, f.siteId);
  const packaged = definitions
    .filter((sync) => sync.name !== "Kept")
    .map((sync) => ({ ...sync, schedule: { type: "interval", everySeconds: 7200 } }));
  packaged.push({ ...definitions[0]!, name: "New orders" });
  const input = { deps: f.deps, grant: f.owner.grant, appId: f.siteId, syncs: packaged as never };
  const plan = await APP_PACKAGE_SYNC_HOOKS.planUpgrade!(input);
  expect(plan).toMatchObject({
    added: ["New orders"],
    changed: expect.arrayContaining(["Orders", "Theirs"]),
    unchanged: [],
    kept: ["Kept"],
  });
  // Someone else's sync stays theirs and unchanged.
  expect(plan.problems).toEqual([expect.objectContaining({ name: "Theirs" })]);

  const applied = await APP_PACKAGE_SYNC_HOOKS.applyUpgrade!({ ...input, upgradeKey: "k" });
  expect(applied.upgraded.sort()).toEqual(["New orders", "Orders"]);
  const listed = (await f.request(f.owner, "GET", `/${f.siteId}/syncs`)).json.syncs as Array<{
    id: string;
    name: string;
    status: string;
    ownerSubjectId: string;
    schedule: { everySeconds?: number };
  }>;
  const byName = new Map(listed.map((sync) => [sync.name, sync]));
  expect(byName.get("Orders")).toMatchObject({
    id: orders.id,
    status: orders.status,
    ownerSubjectId: f.owner.subjectId,
    schedule: expect.objectContaining({ everySeconds: 7200 }),
  });
  expect(byName.get("Theirs")).toMatchObject({
    ownerSubjectId: f.teammate.subjectId,
    schedule: expect.objectContaining({ everySeconds: 3600 }),
  });
  expect(byName.get("New orders")?.status).toBe("paused");
  expect(byName.get("Kept")).toBeDefined();

  // A retry finds it done; someone who doesn't manage the app changes nothing.
  const again = await APP_PACKAGE_SYNC_HOOKS.planUpgrade!(input);
  expect(again.added).toEqual([]);
  expect(again.changed).toEqual(["Theirs"]);
  await expect(
    APP_PACKAGE_SYNC_HOOKS.applyUpgrade!({ ...input, grant: f.alice.grant, upgradeKey: "k" }),
  ).rejects.toThrow();
});

// --- round two: paging, bounds, removeMissing, leases, accounts, opt-in, events ---

async function readKeys(f: Fixture, who: Who, collection: string): Promise<string[]> {
  const read = await f.request(who, "POST", `/${f.siteId}/data/query`, { collection });
  expect(read.status, JSON.stringify(read.json)).toBe(200);
  return (read.json.records as Array<{ key: string }>).map((record) => record.key).sort();
}

test("a sync pages through the tool by cursor or page number, within its bounds", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const pages: Record<string, { items: Array<{ id: string }>; next: string | null }> = {
    start: { items: [{ id: "a" }, { id: "b" }], next: "c2" },
    c2: { items: [{ id: "c" }], next: "c3" },
    c3: { items: [{ id: "d" }], next: null },
  };
  const fake = fakeTool((_subject, args) => pages[String(args.after ?? "start")]);
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    arguments: { status: "open" },
    recordsPath: "items",
    key: "id",
    paging: { mode: "cursor", cursorPath: "next", cursorArgument: "after" },
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  expect(created.json.paging).toEqual({
    mode: "cursor",
    cursorPath: "next",
    cursorArgument: "after",
  });
  const syncId = String(created.json.id);
  const run = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(run.lastRun).toMatchObject({
    status: "succeeded",
    summary: { received: 4, written: 4, pages: 3, truncated: false, removed: 0 },
  });
  // Each call carries the fixed arguments and the cursor of the page before.
  expect(fake.calls.map((call) => call.args)).toEqual([
    { status: "open" },
    { status: "open", after: "c2" },
    { status: "open", after: "c3" },
  ]);
  expect(await readKeys(f, f.owner, "orders")).toEqual(["a", "b", "c", "d"]);

  // At most maxPages pages: the run says it was cut short.
  await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    paging: { mode: "cursor", cursorPath: "next", cursorArgument: "after", maxPages: 2 },
  });
  const capped = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(capped.lastRun.summary).toMatchObject({ pages: 2, received: 3, truncated: true });

  // At most maxRecords records per run.
  await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    paging: { mode: "cursor", cursorPath: "next", cursorArgument: "after" },
    maxRecords: 2,
  });
  fake.calls.length = 0;
  const limited = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(limited.lastRun.summary).toMatchObject({ received: 2, written: 2, truncated: true });
  expect(fake.calls).toHaveLength(1);

  // Page numbers: count up from firstPage until a page brings nothing new.
  const numbered = fakeTool((_subject, args) => {
    const page = Number(args.page);
    return page <= 3 ? [{ id: `p${page}` }] : [];
  });
  await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    recordsPath: null,
    paging: { mode: "page", pageArgument: "page" },
    maxRecords: null,
  });
  const byPage = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, numbered.callTool);
  expect(byPage.lastRun.summary).toMatchObject({ received: 3, pages: 4, truncated: false });
  expect(numbered.calls.map((call) => call.args.page)).toEqual([1, 2, 3, 4]);

  // A cursor that comes back again stops the run as cut short, not a loop.
  const stuck = fakeTool(() => ({ items: [{ id: "a" }], next: "same" }));
  await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    recordsPath: "items",
    paging: { mode: "cursor", cursorPath: "next", cursorArgument: "after" },
  });
  const looped = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, stuck.callTool);
  expect(looped.lastRun.summary?.truncated).toBe(true);
  expect(stuck.calls.length).toBeLessThanOrEqual(3);
});

test("removeMissing deletes only what this sync wrote, and only after a complete run", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  let items: Array<{ id: string } | Error> = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const fake = fakeTool((_subject, args) => {
    const page = Number(args.page ?? 1);
    const value = items[page - 1];
    if (value instanceof Error) return value;
    return value ? [value] : [];
  });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    paging: { mode: "page", pageArgument: "page" },
    removeMissing: true,
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  expect(created.json.removeMissing).toBe(true);
  const syncId = String(created.json.id);
  // A record someone else wrote is never the sync's to remove.
  const manual = await f.request(f.owner, "POST", `/${f.siteId}/data/write`, {
    operations: [{ op: "put", collection: "orders", key: "manual", data: { id: "manual" } }],
  });
  expect(manual.status, JSON.stringify(manual.json)).toBe(200);
  await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(await readKeys(f, f.owner, "orders")).toEqual(["a", "b", "c", "manual"]);

  // "b" is gone from the tool: a complete run removes it and says so.
  items = [{ id: "a" }, { id: "c" }];
  const removed = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(removed.lastRun.summary).toMatchObject({ removed: 1, truncated: false });
  expect(await readKeys(f, f.owner, "orders")).toEqual(["a", "c", "manual"]);

  // A run cut short (maxPages) removes nothing.
  items = [{ id: "a" }, { id: "x" }];
  await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    paging: { mode: "page", pageArgument: "page", maxPages: 1 },
  });
  const short = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(short.lastRun.summary).toMatchObject({ truncated: true, removed: 0 });
  expect(await readKeys(f, f.owner, "orders")).toEqual(["a", "c", "manual"]);

  // A failed run removes nothing either, though its first page was written.
  items = [{ id: "a" }, new Error("The orders service is down")];
  await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    paging: { mode: "page", pageArgument: "page" },
  });
  const failed = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(failed.lastRun.status).toBe("failed");
  expect(failed.lastRun.summary).toMatchObject({ removed: 0, written: 1 });
  expect(await readKeys(f, f.owner, "orders")).toEqual(["a", "c", "manual"]);

  // An empty answer, or one with items it can't key (an error body, a
  // renamed key field), never empties the collection.
  items = [];
  const empty = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(empty.lastRun.summary).toMatchObject({ removed: 0 });
  items = [{ id: "a" }, { error: "rate limited" } as unknown as { id: string }];
  const unkeyed = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(unkeyed.lastRun.summary).toMatchObject({ removed: 0, skipped: 1 });
  expect(await readKeys(f, f.owner, "orders")).toEqual(["a", "c", "manual"]);

  // A record someone changed after the sync wrote it (a person, the app or a
  // webhook) is theirs now: it stays when the tool stops returning it.
  const edited = await f.request(f.owner, "POST", `/${f.siteId}/data/write`, {
    operations: [{ op: "put", collection: "orders", key: "c", data: { id: "c", note: "mine" } }],
  });
  expect(edited.status, JSON.stringify(edited.json)).toBe(200);
  items = [{ id: "x" }];
  const kept = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(kept.lastRun.summary).toMatchObject({ removed: 1 });
  expect(await readKeys(f, f.owner, "orders")).toEqual(["c", "manual", "x"]);
});

test("removeMissing in a personal sync removes only that person's own records", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/mine`, {
    accessMode: "per_viewer",
    privateRecords: true,
  });
  const lists: Record<string, string[]> = {
    [f.alice.subjectId]: ["a1", "a2"],
    [f.bob.subjectId]: ["b1", "b2"],
  };
  const fake = fakeTool((subject) => (lists[subject] ?? []).map((id) => ({ id })));
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Mine",
    collection: "mine",
    mode: "personal",
    tool,
    key: "id",
    removeMissing: true,
    schedule: { type: "manual" },
  });
  const syncId = String(created.json.id);
  for (const who of [f.alice, f.bob])
    await f.request(who, "PUT", `/${f.siteId}/syncs/${syncId}/subscription`);
  await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  lists[f.alice.subjectId] = ["a1"];
  const run = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(run.lastRun.summary).toMatchObject({ removed: 1 });
  expect(await readKeys(f, f.alice, "mine")).toEqual(["a1"]);
  expect(await readKeys(f, f.bob, "mine")).toEqual(["b1", "b2"]);
});

test("a run that loses its lease stops calling and writing; the new holder settles it", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    paging: { mode: "page", pageArgument: "page" },
    schedule: { type: "manual" },
  });
  const syncId = String(created.json.id);
  const run = await createScheduledTaskRun(f.deps.db, {
    workspaceId: f.workspace.id,
    taskId: syncId,
    triggerType: "manual",
    producerKey: `lease:${crypto.randomUUID()}`,
  });
  await enqueueAppSyncRun(f.deps.db, {
    accountId: f.accountId,
    workspaceId: f.workspace.id,
    taskId: syncId,
    runId: run.id,
  });
  const fake = fakeTool((_subject, args) => [{ id: `p${String(args.page)}` }]);
  let taken: { lease_token: string; attempts: number } | undefined;
  const callTool: AppSyncToolCaller = async (input) => {
    const answer = await fake.callTool(input);
    // While the first call runs, its lease ends and another executor claims the run.
    [taken] = await shared.admin<{ lease_token: string; attempts: number }[]>`
      update app_sync_queue set lease_token = gen_random_uuid(), attempts = attempts + 1,
        lease_until = now() + interval '5 minutes'
      where run_id = ${run.id} returning lease_token, attempts`;
    return answer;
  };
  const drained = await drainAppSyncRuns(f.deps, { limit: 50, callTool });
  expect(drained.claimed).toBe(0);
  // One call, nothing written after the lease was lost, and the run is not settled.
  expect(fake.calls).toHaveLength(1);
  expect(await readKeys(f, f.owner, "orders")).toEqual([]);
  const [open] = await syncRuns(f, syncId);
  expect(open?.status).not.toBe("succeeded");
  expect(open?.status).not.toBe("failed");
  // The run's current holder settles it; the stale lease can't.
  expect(
    await finishAppSyncRun(f.deps.db, {
      workspaceId: f.workspace.id,
      runId: run.id,
      status: "succeeded",
      error: null,
      summary: null,
      lease: { leaseToken: crypto.randomUUID(), attempts: taken!.attempts },
    }),
  ).toBe(false);
  expect(
    await finishAppSyncRun(f.deps.db, {
      workspaceId: f.workspace.id,
      runId: run.id,
      status: "succeeded",
      error: null,
      summary: null,
      lease: { leaseToken: taken!.lease_token, attempts: taken!.attempts },
    }),
  ).toBe(true);
  expect((await syncRuns(f, syncId))[0]?.status).toBe("succeeded");
});

test("a run whose account changes between two pages fails and removes nothing", async () => {
  const f = await fixture();
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool,
    key: "id",
    paging: { mode: "page", pageArgument: "page" },
    removeMissing: true,
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBeLessThan(300);
  const syncId = String(created.json.id);
  // Which account answers each call; the tool caller itself is tested in
  // workspace-tool-gateway-reconnect-postgres.test.ts.
  let accounts: string[] = [];
  let ids: Record<number, string[]> = { 1: ["a"], 2: ["b"] };
  const callTool: AppSyncToolCaller = async ({ arguments: args, account }) => {
    const current = accounts.shift() ?? "first";
    if (account!.used !== undefined && account!.used !== current) throw new Error("changed");
    account!.used = current;
    const records = (ids[Number(args.page)] ?? []).map((id) => ({ id }));
    return { content: [{ type: "text", text: JSON.stringify(records) }] };
  };
  const run = async () =>
    (await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, callTool)).lastRun;
  expect(await run()).toMatchObject({ status: "succeeded" });
  expect(await readKeys(f, f.owner, "orders")).toEqual(["a", "b"]);
  // The second page would come from another account.
  ids = { 1: ["a"], 2: ["c"] };
  accounts = ["first", "second"];
  expect(await run()).toMatchObject({ status: "failed", error: "changed" });
  expect(await readKeys(f, f.owner, "orders")).toEqual(["a", "b"]);
  // A new run reads everything with the new account.
  accounts = ["second", "second", "second"];
  expect(await run()).toMatchObject({ status: "succeeded" });
  expect(await readKeys(f, f.owner, "orders")).toEqual(["a", "c"]);
});

test("a shared sync's owner picks one of several accounts; every run checks it is still theirs", async () => {
  const f = await fixture();
  inventories(f, {
    [f.owner.subjectId]: [{ serverId: "account-owner" }, { serverId: "account-owner-2" }],
  });
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const body = {
    name: "Orders",
    collection: "orders",
    tool: { serverId: "orders", toolName: "list_orders" },
    key: "id",
    schedule: { type: "manual" },
  };
  const servers: string[] = [];
  const fake = fakeTool(() => [{ id: "x" }]);
  const callTool: AppSyncToolCaller = async (input) => {
    servers.push(input.identity.serverId);
    return await fake.callTool(input);
  };
  // Without a choice it saves as before: the owner's first own account, and
  // the stored action keeps the previous shape (no ownerAccount).
  const unchosen = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, body);
  expect(unchosen.status, JSON.stringify(unchosen.json)).toBe(201);
  expect(unchosen.json.account).toBeNull();
  await runAppSyncNow(f.deps, f.owner.grant, f.siteId, String(unchosen.json.id), callTool);
  expect(servers).toEqual(["account-owner"]);
  expect(await storedActionKeys(f, String(unchosen.json.id))).toEqual(PREVIOUS_ACTION_KEYS);

  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    ...body,
    name: "Orders 2",
    account: "account-owner-2",
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  expect(created.json.account).toBe("account-owner-2");
  const syncId = String(created.json.id);
  await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, callTool);
  expect(servers).toEqual(["account-owner", "account-owner-2"]);
  // The owner's later edits, even of the tool, keep their choice while it is theirs.
  const edited = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    tool: { serverId: "orders", toolName: "list_orders" },
    schedule: { type: "manual" },
  });
  expect(edited.status, JSON.stringify(edited.json)).toBe(200);
  expect(edited.json.account).toBe("account-owner-2");
  servers.length = 0;

  // The chosen account is disconnected: the run fails readably, on no other account.
  inventories(f, { [f.owner.subjectId]: [{ serverId: "account-owner" }] });
  const gone = await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, callTool);
  expect(gone.lastRun.status).toBe("failed");
  expect(gone.lastRun.error).toMatch(/account/i);
  expect(servers).toEqual([]);
});

/** The fields of a stored sync action before round two (b38f3336). */
const PREVIOUS_ACTION_KEYS = [
  "arguments",
  "collection",
  "connectorTool",
  "declaredTools",
  "fields",
  "key",
  "kind",
  "mode",
  "ownerSubjectId",
  "recordsPath",
  "siteId",
  "tool",
];

async function storedActionKeys(f: Fixture, syncId: string): Promise<string[]> {
  const task = await getScheduledTask(f.deps.db, f.workspace.id, syncId);
  return Object.keys((task?.action ?? {}) as Record<string, unknown>).sort();
}

test("with a workspace shared key and an own account, a shared sync runs on the own one", async () => {
  const f = await fixture();
  inventories(f, {
    [f.owner.subjectId]: [
      { serverId: "account-workspace", shared: true },
      { serverId: "account-owner" },
    ],
  });
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Orders",
    collection: "orders",
    tool: { serverId: "orders", toolName: "list_orders" },
    key: "id",
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  expect(created.json.account).toBeNull();
  expect(await storedActionKeys(f, String(created.json.id))).toEqual(PREVIOUS_ACTION_KEYS);
  const served: string[] = [];
  const fake = fakeTool(() => [{ id: "1" }]);
  const callTool: AppSyncToolCaller = async (input) => {
    served.push(input.identity.serverId);
    return await fake.callTool(input);
  };
  await runAppSyncNow(f.deps, f.owner.grant, f.siteId, String(created.json.id), callTool);
  expect(served).toEqual(["account-owner"]);
  // The shared key is a choice too.
  const onShared = await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${created.json.id}`, {
    account: "account-workspace",
  });
  expect(onShared.status, JSON.stringify(onShared.json)).toBe(200);
  await runAppSyncNow(f.deps, f.owner.grant, f.siteId, String(created.json.id), callTool);
  expect(served).toEqual(["account-owner", "account-workspace"]);
});

test("install and upgrade work when the installer has several accounts", async () => {
  const f = await fixture();
  inventories(f, {
    [f.owner.subjectId]: [{ serverId: "account-owner" }, { serverId: "account-owner-2" }],
  });
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/orders`, {
    accessMode: "shared_read",
  });
  const definition = {
    name: "Orders",
    collection: "orders",
    tool: { serverId: "orders", toolName: "list_orders" },
    key: "id",
    schedule: { type: "manual" as const },
  };
  const input = {
    deps: f.deps,
    grant: f.owner.grant,
    appId: f.siteId,
    syncs: [definition] as never,
  };
  const installed = await APP_PACKAGE_SYNC_HOOKS.createPaused({ ...input, installKey: "i" });
  expect(installed).toEqual({ created: ["Orders"], notCreated: [] });
  const listed = (await f.request(f.owner, "GET", `/${f.siteId}/syncs`)).json.syncs as Array<{
    id: string;
    status: string;
  }>;
  expect(listed).toHaveLength(1);
  expect(listed[0]!.status).toBe("paused");
  const syncId = listed[0]!.id;
  // The owner picks an account; an upgrade that changes the tool keeps it.
  await f.request(f.owner, "PATCH", `/${f.siteId}/syncs/${syncId}`, {
    account: "account-owner-2",
  });
  const upgraded = await APP_PACKAGE_SYNC_HOOKS.applyUpgrade!({
    ...input,
    syncs: [{ ...definition, tool: { serverId: "orders", toolName: "list_orders_v2" } }] as never,
    upgradeKey: "k",
  });
  expect(upgraded).toEqual({ upgraded: ["Orders"], notUpgraded: [] });
  const after = (await f.request(f.owner, "GET", `/${f.siteId}/syncs`)).json.syncs.find(
    (sync: { id: string }) => sync.id === syncId,
  );
  expect(after).toMatchObject({
    account: "account-owner-2",
    tool: { serverId: "account-owner-2", toolName: "list_orders_v2" },
  });
});

test("the opt-in review names the tool, accounts and collection, and a framed opt-in is refused", async () => {
  const f = await fixture();
  inventories(f, {
    [f.alice.subjectId]: [{ serverId: "account-alice" }, { serverId: "account-alice-2" }],
  });
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/mine`, {
    accessMode: "per_viewer",
    privateRecords: true,
  });
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Mine",
    collection: "mine",
    mode: "personal",
    tool: { serverId: "orders", toolName: "list_orders" },
    key: "id",
    schedule: { type: "manual" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  const review = await f.request(f.alice, "GET", `/${f.siteId}/syncs/${syncId}/opt-in`);
  expect(review.status, JSON.stringify(review.json)).toBe(200);
  expect(review.json).toMatchObject({
    syncId,
    name: "Mine",
    mode: "personal",
    collection: "mine",
    tool: { toolName: "list_orders", connector: "Orders" },
    account: null,
    optedIn: false,
    blocked: null,
  });
  expect(review.json.accounts.map((choice: { id: string }) => choice.id).sort()).toEqual([
    "account-alice",
    "account-alice-2",
  ]);
  // From inside the app's frame neither the review nor the opt-in answers.
  const framed = { ...f.alice, headers: { ...f.alice.headers, "x-opengeni-site-id": f.siteId } };
  const framedReview = await f.request(framed, "GET", `/${f.siteId}/syncs/${syncId}/opt-in`);
  expect([403, 404]).toContain(framedReview.status);
  const framedJoin = await f.request(framed, "PUT", `/${f.siteId}/syncs/${syncId}/subscription`, {
    account: "account-alice",
  });
  expect([403, 404]).toContain(framedJoin.status);
  expect(
    (await f.request(f.alice, "GET", `/${f.siteId}/syncs/${syncId}/opt-in`)).json.optedIn,
  ).toBe(false);
  // From Opengeni, with the chosen account.
  const joined = await f.request(f.alice, "PUT", `/${f.siteId}/syncs/${syncId}/subscription`, {
    account: "account-alice",
  });
  expect(joined.json).toEqual({ syncId, optedIn: true, account: "account-alice" });
  const after = await f.request(f.alice, "GET", `/${f.siteId}/syncs/${syncId}/opt-in`);
  expect(after.json).toMatchObject({ optedIn: true, account: "account-alice" });
});

test("a sync hears its owner's own event sources; a personal run from one is only for its owner", async () => {
  const f = await fixture();
  inventories(f, {
    [f.owner.subjectId]: [{ serverId: "account-owner" }],
    [f.alice.subjectId]: [{ serverId: "account-alice" }],
  });
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/mine`, {
    accessMode: "per_viewer",
    privateRecords: true,
  });
  const source = async (owner: Who, visibility: "private" | "workspace") =>
    (
      await createEventSource(f.deps.db, {
        accountId: f.accountId,
        workspaceId: f.workspace.id,
        createdBySubjectId: owner.subjectId,
        kind: "webhook",
        adapter: "standard",
        name: `Deploys ${visibility}`,
        ownerSubjectId: owner.subjectId,
        visibility,
        secretEncrypted: "encrypted-secret",
      })
    ).source;
  const ownerPrivate = await source(f.owner, "private");
  const alicePrivate = await source(f.alice, "private");
  const body = (sourceId: string) => ({
    name: "Mine",
    collection: "mine",
    mode: "personal",
    tool: { serverId: "orders", toolName: "list_orders" },
    key: "id",
    schedule: { type: "manual" },
    events: { triggers: [{ sourceId, eventTypes: ["deploy.finished"] }] },
  });
  // Someone else's private source can't start the owner's sync.
  const refused = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, body(alicePrivate.id));
  expect(refused.status, JSON.stringify(refused.json)).toBeGreaterThanOrEqual(400);
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, body(ownerPrivate.id));
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const syncId = String(created.json.id);
  for (const who of [f.owner, f.alice])
    expect((await f.request(who, "PUT", `/${f.siteId}/syncs/${syncId}/subscription`)).status).toBe(
      200,
    );

  const payload = new TextEncoder().encode("{}");
  const delivered = await recordEventDelivery(f.deps.db, {
    accountId: f.accountId,
    workspaceId: f.workspace.id,
    sourceId: ownerPrivate.id,
    status: "accepted",
    reason: null,
    dedupeKey: `webhook-id:${crypto.randomUUID()}`,
    body: payload,
    bodyBytes: payload.byteLength,
    bodySha256: createHash("sha256").update(payload).digest("hex"),
    headers: {},
    events: [
      {
        externalId: null,
        streamKey: "",
        type: "deploy.finished",
        occurredAt: new Date(),
        subject: "deploy-1",
        summary: "Deploy finished",
        url: null,
        actor: { kind: "person", name: "Ada" },
        data: { id: "deploy-1" },
        dataTruncated: false,
        gapBefore: false,
      },
    ],
    match: (candidate, trigger) => trigger.eventTypes.includes(candidate.type),
    settleMs: 0,
  });
  // The owner's private source reaches the sync.
  expect(delivered.matchedTaskIds).toContain(syncId);
  const dispatch = await claimEventTriggerDispatch(f.deps.db, f.workspace.id, syncId);
  expect(dispatch.start).toHaveLength(1);
  const run = await createScheduledTaskRun(f.deps.db, {
    workspaceId: f.workspace.id,
    taskId: syncId,
    triggerType: "event",
    producerKey: eventOccurrenceProducerKey(dispatch.start[0]!.id),
  });
  await enqueueAppSyncRun(f.deps.db, {
    accountId: f.accountId,
    workspaceId: f.workspace.id,
    taskId: syncId,
    runId: run.id,
  });
  const fake = fakeTool((subject) => [{ id: subject.slice(-6) }]);
  await drainAppSyncRuns(f.deps, { limit: 50, callTool: fake.callTool });
  // Only the person whose source fired runs.
  expect(fake.calls.map((call) => call.subjectId)).toEqual([f.owner.subjectId]);

  // A manual run is for everyone opted in.
  await runAppSyncNow(f.deps, f.owner.grant, f.siteId, syncId, fake.callTool);
  expect(new Set(fake.calls.slice(1).map((call) => call.subjectId))).toEqual(
    new Set([f.owner.subjectId, f.alice.subjectId]),
  );
});

test("a personal sync's trigger on the owner's Gmail also hears each subscriber's own Gmail, only for them", async () => {
  const f = await fixture();
  inventories(f, {
    [f.owner.subjectId]: [{ serverId: "account-owner" }],
    [f.alice.subjectId]: [{ serverId: "account-alice" }],
    [f.bob.subjectId]: [{ serverId: "account-bob" }],
  });
  for (const [name, accessMode] of [
    ["mine", "per_viewer"],
    ["team", "shared_read"],
  ] as const)
    await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/${name}`, { accessMode });
  const gmail = async (who: Who) =>
    (
      await createEventSource(f.deps.db, {
        accountId: f.accountId,
        workspaceId: f.workspace.id,
        createdBySubjectId: who.subjectId,
        kind: "gmail",
        name: "Gmail",
        ownerSubjectId: who.subjectId,
        visibility: "private",
        externalKey: `email:${who.subjectId}@example.test`,
      })
    ).source;
  const [ownerMail, aliceMail, bobMail] = [
    await gmail(f.owner),
    await gmail(f.alice),
    await gmail(f.bob),
  ];
  const save = async (mode: "personal" | "shared", collection: string) => {
    const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
      name: `Mail ${mode}`,
      collection,
      mode,
      tool: { serverId: "orders", toolName: "list_orders" },
      key: "id",
      schedule: { type: "manual" },
      events: { triggers: [{ sourceId: ownerMail.id, eventTypes: ["message.received"] }] },
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    return String(created.json.id);
  };
  const personal = await save("personal", "mine");
  const sharedSync = await save("shared", "team");
  // Alice opts in; Bob doesn't.
  expect(
    (await f.request(f.alice, "PUT", `/${f.siteId}/syncs/${personal}/subscription`)).status,
  ).toBe(200);

  // Alice's own Gmail is now read for the sync; Bob's isn't.
  const wanted = async (sourceId: string) =>
    (await claimEventSourceFeed(f.deps.db, f.workspace.id, sourceId, 1_000))?.wanted ?? null;
  expect(await wanted(aliceMail.id)).toBe(true);
  expect(await wanted(bobMail.id)).toBe(false);

  const deliver = async (sourceId: string) => {
    const payload = new TextEncoder().encode(crypto.randomUUID());
    return await recordEventDelivery(f.deps.db, {
      accountId: f.accountId,
      workspaceId: f.workspace.id,
      sourceId,
      status: "accepted",
      reason: null,
      dedupeKey: `gmail:${crypto.randomUUID()}`,
      body: payload,
      bodyBytes: payload.byteLength,
      bodySha256: createHash("sha256").update(payload).digest("hex"),
      headers: {},
      events: [
        {
          externalId: crypto.randomUUID(),
          streamKey: "",
          type: "message.received",
          occurredAt: new Date(),
          subject: "Hello",
          summary: "Hello",
          url: null,
          actor: { kind: "person", name: "Ada" },
          data: {},
          dataTruncated: false,
          gapBefore: false,
        },
      ],
      match: (candidate, trigger) => trigger.eventTypes.includes(candidate.type),
      settleMs: 0,
    });
  };
  // Bob isn't opted in: his mail starts nothing. A shared sync never hears a subscriber.
  expect((await deliver(bobMail.id)).matchedTaskIds).toEqual([]);
  const fromAlice = await deliver(aliceMail.id);
  expect(fromAlice.matchedTaskIds).toEqual([personal]);
  expect(fromAlice.matchedTaskIds).not.toContain(sharedSync);

  const dispatch = await claimEventTriggerDispatch(f.deps.db, f.workspace.id, personal);
  expect(dispatch.start).toHaveLength(1);
  const run = await createScheduledTaskRun(f.deps.db, {
    workspaceId: f.workspace.id,
    taskId: personal,
    triggerType: "event",
    producerKey: eventOccurrenceProducerKey(dispatch.start[0]!.id),
  });
  await enqueueAppSyncRun(f.deps.db, {
    accountId: f.accountId,
    workspaceId: f.workspace.id,
    taskId: personal,
    runId: run.id,
  });
  const fake = fakeTool((subject) => [{ id: subject.slice(-6) }]);
  await drainAppSyncRuns(f.deps, { limit: 50, callTool: fake.callTool });
  // The run is only for Alice, on her own account, although the owner's trigger fired it.
  expect(fake.calls.map((call) => call.subjectId)).toEqual([f.alice.subjectId]);

  // Opted out, her mail no longer starts it.
  expect(
    (await f.request(f.alice, "DELETE", `/${f.siteId}/syncs/${personal}/subscription`)).status,
  ).toBe(200);
  expect((await deliver(aliceMail.id)).matchedTaskIds).toEqual([]);
});

test("subscriber events stay private on the run, every batched event counts, and a lost source runs for nobody", async () => {
  const f = await fixture();
  inventories(f, {
    [f.owner.subjectId]: [{ serverId: "account-owner" }],
    [f.alice.subjectId]: [{ serverId: "account-alice" }],
    [f.bob.subjectId]: [{ serverId: "account-bob" }],
  });
  await f.request(f.owner, "PUT", `/${f.siteId}/data/collections/mine`, {
    accessMode: "per_viewer",
  });
  const gmail = async (who: Who) =>
    (
      await createEventSource(f.deps.db, {
        accountId: f.accountId,
        workspaceId: f.workspace.id,
        createdBySubjectId: who.subjectId,
        kind: "gmail",
        name: "Gmail",
        ownerSubjectId: who.subjectId,
        visibility: "private",
        externalKey: `email:${who.subjectId}@example.test`,
      })
    ).source;
  const [ownerMail, aliceMail, bobMail] = [
    await gmail(f.owner),
    await gmail(f.alice),
    await gmail(f.bob),
  ];
  const created = await f.request(f.owner, "POST", `/${f.siteId}/syncs`, {
    name: "Mail",
    collection: "mine",
    mode: "personal",
    tool: { serverId: "orders", toolName: "list_orders" },
    key: "id",
    schedule: { type: "manual" },
    events: { triggers: [{ sourceId: ownerMail.id, eventTypes: ["message.received"] }] },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const sync = String(created.json.id);
  for (const who of [f.alice, f.bob])
    expect((await f.request(who, "PUT", `/${f.siteId}/syncs/${sync}/subscription`)).status).toBe(
      200,
    );

  const deliver = async (sourceId: string, count: number, subject: string, ago = 0) => {
    const payload = new TextEncoder().encode(crypto.randomUUID());
    await recordEventDelivery(f.deps.db, {
      accountId: f.accountId,
      workspaceId: f.workspace.id,
      sourceId,
      status: "accepted",
      reason: null,
      dedupeKey: `gmail:${crypto.randomUUID()}`,
      body: payload,
      bodyBytes: payload.byteLength,
      bodySha256: createHash("sha256").update(payload).digest("hex"),
      headers: {},
      events: Array.from({ length: count }, (_, index) => ({
        externalId: crypto.randomUUID(),
        streamKey: "",
        type: "message.received",
        occurredAt: new Date(Date.now() - ago + index),
        subject,
        summary: `${subject} body`,
        url: "https://mail.example.test/message",
        actor: { kind: "person" as const, name: "Doctor" },
        data: {},
        dataTruncated: false,
        gapBefore: false,
      })),
      match: (candidate, trigger) => trigger.eventTypes.includes(candidate.type),
      settleMs: 0,
    });
  };
  const runOnce = async () => {
    const dispatch = await claimEventTriggerDispatch(f.deps.db, f.workspace.id, sync);
    expect(dispatch.start).toHaveLength(1);
    const run = await createScheduledTaskRun(f.deps.db, {
      workspaceId: f.workspace.id,
      taskId: sync,
      triggerType: "event",
      producerKey: eventOccurrenceProducerKey(dispatch.start[0]!.id),
    });
    await markEventOccurrenceStarted(f.deps.db, f.workspace.id, dispatch.start[0]!.id);
    await enqueueAppSyncRun(f.deps.db, {
      accountId: f.accountId,
      workspaceId: f.workspace.id,
      taskId: sync,
      runId: run.id,
    });
    const fake = fakeTool((subject) => [{ id: subject.slice(-6) }]);
    await drainAppSyncRuns(f.deps, { limit: 50, callTool: fake.callTool });
    return fake.calls.map((call) => call.subjectId).sort();
  };

  // 1. The owner's event keeps its text on the run; Alice's keeps only which event it was.
  await deliver(ownerMail.id, 1, "Owner note", 60_000);
  await deliver(aliceMail.id, 1, "Your test results");
  expect(await runOnce()).toEqual([f.alice.subjectId]);
  const runs = await f.app.request(
    `/v1/workspaces/${f.workspace.id}/scheduled-tasks/${sync}/runs`,
    { headers: f.teammate.headers },
  );
  expect(runs.status).toBe(200);
  const history = await runs.text();
  expect(history).toContain("Owner note");
  expect(history).not.toContain("Your test results");
  expect(history).toContain(aliceMail.id);
  const kept = (
    JSON.parse(history) as Array<{
      eventOccurrence: { events: Array<Record<string, unknown>> };
    }>
  ).flatMap((entry) => entry.eventOccurrence.events);
  expect(kept.find((event) => event.sourceId === aliceMail.id)).toMatchObject({
    subject: null,
    summary: "",
    url: null,
    actor: { kind: "unknown", name: null },
  });

  // 2. Past the 50 events a run keeps, Alice's and Bob's events still run for them.
  await deliver(ownerMail.id, 50, "Owner note", 60_000);
  await deliver(aliceMail.id, 1, "Alice");
  await deliver(bobMail.id, 1, "Bob");
  expect(await runOnce()).toEqual([f.alice.subjectId, f.bob.subjectId].sort());

  // 3. A source gone before the run starts it for nobody, never for every subscriber.
  await deliver(aliceMail.id, 1, "Alice again");
  const dispatch = await claimEventTriggerDispatch(f.deps.db, f.workspace.id, sync);
  expect(dispatch.start).toHaveLength(1);
  expect((await deleteEventSource(f.deps.db, f.workspace.id, aliceMail.id)).kind).toBe("deleted");
  const run = await createScheduledTaskRun(f.deps.db, {
    workspaceId: f.workspace.id,
    taskId: sync,
    triggerType: "event",
    producerKey: eventOccurrenceProducerKey(dispatch.start[0]!.id),
  });
  await enqueueAppSyncRun(f.deps.db, {
    accountId: f.accountId,
    workspaceId: f.workspace.id,
    taskId: sync,
    runId: run.id,
  });
  const fake = fakeTool((subject) => [{ id: subject.slice(-6) }]);
  await drainAppSyncRuns(f.deps, { limit: 50, callTool: fake.callTool });
  expect(fake.calls).toEqual([]);
});
