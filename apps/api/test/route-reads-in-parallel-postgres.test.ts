// These reads need nothing from each other, so a slow one must not hold the
// others back. Each case locks a table that one read needs and expects another
// read to start anyway. No elapsed-time comparison: on the sequential code the
// second read never starts while the lock is held.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  createDb,
  ensureManagedAccessForUserWithOrganizationMemberships,
  type DbClient,
} from "@opengeni/db";
import { synchronizeCanonicalHumanLoginBindings } from "@opengeni/db/canonical-human-identities";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import type { Hono } from "hono";
import type postgres from "postgres";
import { createApp } from "../src/app";

const pgTest = process.env.OPENGENI_REQUIRE_REAL_DB === "1" ? test : test.skip;
const ORIGIN = "http://opengeni.test";
const statements: string[] = [];
let shared: SharedTestDatabase;
let client: DbClient;
let app: Hono;
let headers: Record<string, string>;
let workspaceId: string;

beforeAll(async () => {
  if (process.env.OPENGENI_REQUIRE_REAL_DB !== "1") return;
  const acquired = await acquireSharedTestDatabase("route-reads-in-parallel");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl);
  const driver = (client.db as unknown as { $client: postgres.Sql }).$client;
  driver.options.debug = (_connection, query) => statements.push(query);
  const userId = `parallel-reads-${crypto.randomUUID()}`;
  const email = `${userId}@example.test`;
  const authSessionId = `session-${crypto.randomUUID()}`;
  await shared.admin`insert into auth_users (id, name, email, email_verified)
    values (${userId}, 'Reader', ${email}, true)`;
  await shared.admin`insert into auth_identities (id, user_id, provider_id, account_id)
    values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
  const access = await ensureManagedAccessForUserWithOrganizationMemberships(client.db, {
    userId,
    email,
    name: "Reader",
    emailVerified: true,
  });
  const [grant] = access.accessContext.workspaceGrants;
  workspaceId = grant!.workspaceId;
  const identity = await synchronizeCanonicalHumanLoginBindings(client.db, userId);
  await shared.admin`insert into auth_sessions
      (id, user_id, token, expires_at, identity_id, identity_revision, auth_revision)
    values (${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
      ${identity!.identityId}, ${identity!.identityRevision}, ${identity!.authRevision})`;
  const noop = async () => undefined;
  app = createApp({
    db: client.db,
    bus: new MemoryEventBus(),
    settings: testSettings({
      productAccessMode: "managed",
      publicBaseUrl: ORIGIN,
      sandboxBackend: "none",
      betterAuthSecret: "parallel-reads-route-secret-at-least-32-bytes",
    }),
    workflowClient: { syncScheduledTask: noop } as unknown as SessionWorkflowClient,
    githubStateSecret: "parallel-reads-state-secret",
    objectStorage: null,
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}) as never,
    managedAuth: {
      api: {
        getSession: async () => ({
          headers: new Headers(),
          response: {
            session: { id: authSessionId },
            user: { id: userId, email, name: "Reader" },
          },
        }),
      },
    } as never,
  } as unknown as ApiRouteDeps) as unknown as Hono;
  headers = { cookie: "session=reader", "content-type": "application/json", origin: ORIGIN };
  for (const name of ["first", "second"]) {
    const created = await app.request(`${ORIGIN}/v1/workspaces/${workspaceId}/scheduled-tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name,
        schedule: { type: "interval", everySeconds: 86_400 },
        agentConfig: { prompt: "hello" },
      }),
    });
    if (created.status !== 201) throw new Error(`Schedule: ${await created.text()}`);
  }
  // Only the second names a connector that is gone, so the two drift differently.
  await shared.admin`update scheduled_tasks
    set agent_config = jsonb_set(agent_config, '{tools}', '[{"kind":"mcp","id":"gone-connector"}]')
    where workspace_id = ${workspaceId} and name = 'second'`;
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

/** Requests `path` while `table` is locked, and waits for `times` statements matching `other`. */
async function startsWhileLocked(path: string, table: string, other: RegExp, times = 1) {
  // Once unlocked, so type discovery and first-use reads are out of the way.
  expect((await app.request(`${ORIGIN}${path}`, { headers })).status).toBe(200);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const holder = shared.admin.begin(async (tx) => {
    await tx.unsafe(`lock table ${table} in access exclusive mode`);
    locked();
    await released;
  });
  await Promise.race([isLocked, holder]);
  statements.length = 0;
  const response = app.request(`${ORIGIN}${path}`, { headers });
  let started = false;
  let waiting = 0;
  try {
    for (let attempt = 0; attempt < 200 && !(started && waiting > 0); attempt += 1) {
      await Bun.sleep(25);
      started = statements.filter((statement) => other.test(statement)).length >= times;
      const [row] = await shared.admin`select count(*)::int as waiting from pg_locks
        where not granted and relation = ${table}::regclass
          and database = (select oid from pg_database where datname = current_database())`;
      waiting = row!.waiting;
    }
  } finally {
    release();
    await holder;
  }
  const settled = await response;
  expect({ waiting: waiting > 0, started }).toEqual({ waiting: true, started: true });
  expect(settled.status).toBe(200);
  return await settled.json();
}

pgTest(
  "the client configuration reads workspace settings beside the model catalog",
  async () => {
    await startsWhileLocked(
      `/v1/config/client?workspaceId=${workspaceId}`,
      "subscription_settings",
      /^select "settings" from "workspaces"/,
    );
  },
  30_000,
);

pgTest(
  "the client configuration reads the EU-only requirement beside the caller's models",
  async () => {
    // Voice input reads the same requirement for itself, hence two.
    await startsWhileLocked(
      `/v1/config/client?workspaceId=${workspaceId}`,
      "workspace_model_policies",
      /organization_inference_residency/,
      2,
    );
  },
  30_000,
);

pgTest(
  "schedules read their blockers beside access drift, and keep both",
  async () => {
    const path = `/v1/workspaces/${workspaceId}/scheduled-tasks`;
    const tasks = (await startsWhileLocked(
      `${path}?include=runSummary`,
      "organization_model_provider_connections",
      /from scheduled_task_blocker_reviews/,
    )) as Record<string, unknown>[];
    expect(tasks.map((task) => task.name).sort()).toEqual(["first", "second"]);
    const unavailable = (name: string) =>
      (
        tasks.find((task) => task.name === name)?.policyDrift as {
          unavailableConnectors: { id: string }[];
        } | null
      )?.unavailableConnectors.map((connector) => connector.id) ?? [];
    expect(unavailable("first")).toEqual([]);
    expect(unavailable("second")).toEqual(["gone-connector"]);
    for (const task of tasks) {
      const alone = (await (
        await app.request(`${ORIGIN}${path}/${task.id}`, { headers })
      ).json()) as Record<string, unknown>;
      expect(task).toHaveProperty("accountPlan");
      expect(task).toHaveProperty("runSummary");
      // The single read still adds these one after the other.
      expect(task).toEqual(alone);
    }
  },
  30_000,
);

pgTest(
  "access is still refused before any of these reads starts",
  async () => {
    const foreign = crypto.randomUUID();
    for (const path of [
      `/v1/config/client?workspaceId=${foreign}`,
      `/v1/workspaces/${foreign}/scheduled-tasks`,
    ]) {
      statements.length = 0;
      const response = await app.request(`${ORIGIN}${path}`, { headers });
      expect([403, 404]).toContain(response.status);
      expect(
        statements.filter((statement) =>
          /subscription_settings|organization_model_provider|scheduled_task|^select "settings" from "workspaces"/.test(
            statement,
          ),
        ),
      ).toEqual([]);
    }
  },
  30_000,
);

pgTest(
  "the inbox reads billing notices beside its entries",
  async () => {
    await startsWhileLocked(
      "/v1/inbox",
      "opengeni_private.inbox_items",
      /from billing_credit_notifications/,
    );
  },
  30_000,
);
