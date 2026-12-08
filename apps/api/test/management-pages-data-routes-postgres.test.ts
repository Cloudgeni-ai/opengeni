import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  createDb,
  createScheduledTask,
  ensureManagedAccessForUserWithOrganizationMemberships,
  type DbClient,
} from "@opengeni/db";
import { synchronizeCanonicalHumanLoginBindings } from "@opengeni/db/canonical-human-identities";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { OPENGENI_API_CONTRACT_HEADER, OPENGENI_API_CONTRACT_REVISION } from "@opengeni/contracts";
import type { Hono } from "hono";
import { createApp } from "../src/app";

// What the connections, automations and settings pages read, over real
// PostgreSQL through the full application: who each connection is signed in
// as, each automation's run history, and how many things need the person.

const realDb = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const ORIGIN = "http://opengeni.test";
const settings = testSettings({
  productAccessMode: "managed",
  publicBaseUrl: ORIGIN,
  sandboxBackend: "none",
  integrationsEnabled: true,
  betterAuthSecret: "management-pages-data-secret-at-least-32-bytes",
  environmentsEncryptionKey: randomBytes(32).toString("base64"),
});

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let app: Hono | null = null;
const signedIn = new Map<string, { authSessionId: string; userId: string; email: string }>();

function fullApp(): Hono {
  const noop = async () => undefined;
  return createApp({
    db: client!.db,
    bus: new MemoryEventBus(),
    settings,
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
    githubStateSecret: "management-pages-data-state-secret",
    objectStorage: null,
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}) as never,
    managedAuth: {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const record = signedIn.get(headers.get("cookie") ?? "");
          if (!record) return { headers: new Headers(), response: null };
          return {
            headers: new Headers(),
            response: {
              session: { id: record.authSessionId },
              user: { id: record.userId, email: record.email, name: "Managed human" },
            },
          };
        },
      },
    } as never,
  } as unknown as ApiRouteDeps) as unknown as Hono;
}

type Human = { cookie: string; workspaceId: string; accountId: string; subjectId: string };

async function signIn(label: string): Promise<Human> {
  const userId = `management-data-${label}-${crypto.randomUUID()}`;
  const email = `${userId}@example.test`;
  const authSessionId = `session-${crypto.randomUUID()}`;
  await shared!.admin`insert into auth_users (id, name, email, email_verified)
    values (${userId}, ${label}, ${email}, true)`;
  await shared!.admin`insert into auth_identities (id, user_id, provider_id, account_id)
    values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
  const access = await ensureManagedAccessForUserWithOrganizationMemberships(client!.db, {
    userId,
    email,
    name: label,
    emailVerified: true,
  });
  const identity = await synchronizeCanonicalHumanLoginBindings(client!.db, userId);
  await shared!.admin`insert into auth_sessions (
      id, user_id, token, expires_at, identity_id, identity_revision, auth_revision
    ) values (
      ${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
      ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
    )`;
  const cookie = `session=${authSessionId}`;
  signedIn.set(cookie, { authSessionId, userId, email });
  const grant = access.accessContext.workspaceGrants[0]!;
  return {
    cookie,
    workspaceId: grant.workspaceId!,
    accountId: grant.accountId,
    subjectId: access.accessContext.subjectId,
  };
}

async function call(
  who: Human,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const response = await app!.request(`${ORIGIN}${path}`, {
    method,
    headers: {
      cookie: who.cookie,
      "content-type": "application/json",
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json() };
}

async function connect(who: Human, subjectId: string | null, metadata: Record<string, unknown>) {
  const response = await call(who, "POST", `/v1/workspaces/${who.workspaceId}/connections`, {
    providerDomain: "crm.example.test",
    kind: "api_key",
    subjectId,
    credential: { headers: { Authorization: "Bearer sk-crm-secret-value" } },
    grantedScopes: [],
    metadata,
    operationId: crypto.randomUUID(),
  });
  expect({ status: response.status, body: response.status === 201 ? null : response.json }).toEqual(
    {
      status: 201,
      body: null,
    },
  );
  return response.json.connection as { id: string };
}

let owner: Human;

beforeAll(async () => {
  if (!realDb) return;
  shared = await acquireSharedTestDatabase("api-management-pages-data");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl, { max: 4 });
  app = fullApp();
  owner = await signIn("owner");
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

describe.skipIf(!realDb)("management pages data", () => {
  test("each connection says who it is signed in as, on the list and on its own read", async () => {
    const named = await connect(owner, owner.subjectId, { email: "ana@contoso.test" });
    const anonymous = await connect(owner, null, {});
    const list = await call(owner, "GET", `/v1/workspaces/${owner.workspaceId}/connections`);
    expect(list.status).toBe(200);
    const byId = new Map<string, any>(list.json.connections.map((each: any) => [each.id, each]));
    expect(byId.get(named.id)?.accountLabel).toBe("ana@contoso.test");
    expect(byId.get(anonymous.id)?.accountLabel).toBeNull();
    const one = await call(
      owner,
      "GET",
      `/v1/workspaces/${owner.workspaceId}/connections/${named.id}`,
    );
    expect(one.json.connection.accountLabel).toBe("ana@contoso.test");
    // Never the credential.
    expect(JSON.stringify(list.json)).not.toContain("sk-crm-secret-value");
  });

  test("the automations list carries each one's run history, and the counts say what needs the person", async () => {
    const counts = async () =>
      (await call(owner, "GET", `/v1/workspaces/${owner.workspaceId}/attention-counts`)).json;
    const before = await counts();

    const task = await createScheduledTask(client!.db, {
      accountId: owner.accountId,
      workspaceId: owner.workspaceId,
      name: "Nightly CRM digest",
      status: "active",
      visibility: "workspace_shared",
      schedule: { type: "manual" },
      temporalScheduleId: `management-data-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
      agentConfig: {
        prompt: "Digest",
        resources: [],
        tools: [],
        metadata: {},
        sandboxBackend: "none",
      },
      metadata: {},
      createdBy: { kind: "subject", subjectId: owner.subjectId },
    } as never);
    const failedRun = crypto.randomUUID();
    await shared!.admin.begin(async (sql) => {
      // Seeded history; admission has its own tests.
      await sql`set local session_replication_role = replica`;
      await sql`insert into scheduled_task_runs (id, account_id, workspace_id, task_id, status,
          trigger_type, fired_at, created_at, completed_at, error)
        values
          (${crypto.randomUUID()}, ${owner.accountId}, ${owner.workspaceId}, ${task.id}, 'succeeded',
            'scheduled', now() - interval '2 days', now() - interval '2 days', now() - interval '2 days', null),
          (${failedRun}, ${owner.accountId}, ${owner.workspaceId}, ${task.id}, 'failed',
            'scheduled', now() - interval '1 day', now() - interval '1 day', now() - interval '1 day',
            'scheduled_turn_failed')`;
    });
    const list = await call(owner, "GET", `/v1/workspaces/${owner.workspaceId}/scheduled-tasks`);
    expect(list.status).toBe(200);
    const listed = list.json.find((each: any) => each.id === task.id);
    expect(listed.runSummary).toMatchObject({
      recent: { total: 2, succeeded: 1, failed: 1, skipped: 0 },
      lastRun: { id: failedRun, status: "failed", error: "scheduled_turn_failed" },
      lastFailure: { id: failedRun },
    });
    const one = await call(
      owner,
      "GET",
      `/v1/workspaces/${owner.workspaceId}/scheduled-tasks/${task.id}`,
    );
    expect(one.json.runSummary.lastFailure.id).toBe(failedRun);

    // A connection that stopped working and the failing automation.
    const expired = await connect(owner, owner.subjectId, { email: "bo@contoso.test" });
    await shared!.admin`update connections set status = 'needs_reauth' where id = ${expired.id}`;
    const after = await counts();
    expect(after.connections).toBe(before.connections + 1);
    expect(after.automations).toBe(before.automations + 1);
  });
});
