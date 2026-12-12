import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  acceptOrganizationInvitation,
  createDb,
  createOrganizationInvitation,
  createScheduledTask,
  ensureManagedAccessForUserWithOrganizationMemberships,
  upsertWorkspaceMemberAsWorkspaceManager,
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
  return await connectIn(who, who.workspaceId, subjectId, metadata);
}

async function connectIn(
  who: Human,
  workspaceId: string,
  subjectId: string | null,
  metadata: Record<string, unknown>,
) {
  const response = await call(who, "POST", `/v1/workspaces/${workspaceId}/connections`, {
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

async function automation(accountId: string, workspaceId: string, ownerSubjectId: string) {
  return await createScheduledTask(client!.db, {
    accountId,
    workspaceId,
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
    createdBy: { kind: "subject", subjectId: ownerSubjectId },
  } as never);
}

/** Seeded history, oldest first; admission has its own tests. */
async function seedRuns(
  task: { id: string; accountId: string; workspaceId: string },
  statuses: ReadonlyArray<"succeeded" | "failed" | "queued">,
): Promise<string[]> {
  const ids = statuses.map(() => crypto.randomUUID());
  await shared!.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    for (const [index, status] of statuses.entries()) {
      const at = new Date(Date.now() - (statuses.length - index) * 3_600_000).toISOString();
      // A sync run in flight needs no accepted execution; an agent run would.
      await sql`insert into scheduled_task_runs (id, account_id, workspace_id, task_id, status,
          trigger_type, action_kind, fired_at, created_at, completed_at, error)
        values (${ids[index]!}, ${task.accountId}, ${task.workspaceId}, ${task.id}, ${status},
          'scheduled', ${status === "queued" ? "app_sync" : "agent_turn"}, ${at}, ${at},
          ${status === "queued" ? null : at},
          ${status === "failed" ? "scheduled_turn_failed" : null})`;
    }
  });
  return ids;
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

    const task = await automation(owner.accountId, owner.workspaceId, owner.subjectId);
    const [, failedRun] = await seedRuns(task, ["succeeded", "failed"]);
    // Only list pages that show run history ask for it.
    const plain = await call(owner, "GET", `/v1/workspaces/${owner.workspaceId}/scheduled-tasks`);
    expect(plain.status).toBe(200);
    expect(plain.json.find((each: any) => each.id === task.id)).not.toHaveProperty("runSummary");
    const list = await call(
      owner,
      "GET",
      `/v1/workspaces/${owner.workspaceId}/scheduled-tasks?include=runSummary`,
    );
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
    // Projected away from its integration backend: signing in again is not the fix.
    const switched = await connect(owner, owner.subjectId, { email: "cy@contoso.test" });
    await shared!.admin`update connections set status = 'error' where id = ${switched.id}`;
    const after = await counts();
    expect(after.connections).toBe(before.connections + 1);
    expect(after.automations).toBe(before.automations + 1);
    expect(Object.keys(after).sort()).toEqual(["automations", "connections"]);

    // A run in progress doesn't clear the failure before it.
    await seedRuns(task, ["queued"]);
    expect((await counts()).automations).toBe(before.automations + 1);
  });

  test("each person's counts cover only what they can fix, across the organization's workspaces", async () => {
    const created = await call(owner, "POST", "/v1/workspaces", {
      accountId: owner.accountId,
      name: "Team",
    });
    expect(created.status).toBe(201);
    const team = String(created.json.id);
    const rolePermissions = async (role: "member" | "viewer") =>
      (
        await shared!.admin<Array<{ permissions: string[] }>>`
          select opengeni_private.workspace_member_role_permissions(${role}) as permissions`
      )[0]!.permissions;
    const join = async (label: string, role: "member" | "viewer"): Promise<Human> => {
      const person = await signIn(label);
      const invitation = await createOrganizationInvitation(client!.db, {
        organizationId: owner.accountId,
        actorSubjectId: owner.subjectId,
        operationId: crypto.randomUUID(),
        targetSubjectId: person.subjectId,
        targetEmail: signedIn.get(person.cookie)!.email,
        role: "member",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      await acceptOrganizationInvitation(client!.db, {
        organizationId: owner.accountId,
        actorSubjectId: person.subjectId,
        operationId: crypto.randomUUID(),
        invitationId: invitation.id,
        expectedRevision: invitation.revision,
      });
      await upsertWorkspaceMemberAsWorkspaceManager(client!.db, {
        accountId: owner.accountId,
        workspaceId: team,
        actorSubjectId: owner.subjectId,
        targetSubjectId: person.subjectId,
        mode: "add",
        role,
        permissions: (await rolePermissions(role)) as never,
      });
      return { ...person, accountId: owner.accountId, workspaceId: team };
    };
    const colleague = await join("colleague", "member");
    const reader = await join("reader", "viewer");
    const counts = async (who: Human) => {
      const response = await call(who, "GET", `/v1/workspaces/${team}/attention-counts`);
      expect(response.status).toBe(200);
      return response.json as { connections: number; automations: number };
    };
    // The owner's own expired account from their personal workspace counts
    // here too: it is theirs to reconnect wherever they use it.
    const ownerBefore = await counts(owner);
    expect(ownerBefore.connections).toBeGreaterThanOrEqual(1);

    // The colleague's own expired account and failing automation are theirs alone.
    const theirs = await connectIn(colleague, team, colleague.subjectId, {
      email: "dee@contoso.test",
    });
    await shared!.admin`update connections set status = 'needs_reauth' where id = ${theirs.id}`;
    const theirTask = await automation(owner.accountId, team, colleague.subjectId);
    await seedRuns(theirTask, ["failed"]);
    expect(await counts(colleague)).toEqual({ connections: 1, automations: 1 });
    expect(await counts(owner)).toEqual(ownerBefore);

    // A shared one counts for everyone who may manage connections.
    const workspaceWide = await connectIn(owner, team, null, { email: "ops@contoso.test" });
    await shared!
      .admin`update connections set status = 'needs_reauth' where id = ${workspaceWide.id}`;
    expect((await counts(owner)).connections).toBe(ownerBefore.connections + 1);
    expect(await counts(colleague)).toEqual({ connections: 2, automations: 1 });
    // A reader can fix none of it.
    expect(await counts(reader)).toEqual({ connections: 0, automations: 0 });
  });
});
