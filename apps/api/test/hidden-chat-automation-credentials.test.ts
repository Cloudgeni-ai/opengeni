import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  organizationAccessPresetPermissions,
  WORKSPACE_ADMIN_ROLE_PERMISSIONS,
} from "@opengeni/contracts";
import { stampDelegatedHumanAuthorization, type SessionWorkflowClient } from "@opengeni/core";
import {
  createDb,
  createManagedOrganization,
  createPersonalApiKey,
  createSession,
  createWorkspace,
  withSessionRlsActorContext,
  type DbClient,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

import { createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";

/* An automation in a chat that is Only me to someone else answers its owner
   signed in to the app, through the real app and PostgreSQL. A credential the
   owner gave to something else acts as them elsewhere, but not here. */

const origin = "http://opengeni.test";
let shared: SharedTestDatabase;
let client: DbClient;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("hidden-chat-automation-credentials");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

test("the signed-in owner stops it; their personal key and connected agent can't", async () => {
  await shared.admin`grant execute on function
    opengeni_private.hidden_chat_scheduled_tasks_v1(uuid, uuid, integer),
    opengeni_private.stop_hidden_chat_scheduled_task_v1(uuid, uuid, uuid, text) to opengeni_app`;
  const noop = async () => undefined;
  const app = createApp({
    settings: testSettings({
      databaseUrl: shared.adminUrl,
      productAccessMode: "managed",
      betterAuthSecret: "hidden-chat-automation-secret-32-bytes-long",
      environmentsEncryptionKey: randomBytes(32).toString("base64"),
      publicBaseUrl: origin,
      sandboxBackend: "none",
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {
      syncScheduledTask: noop,
      deleteScheduledTaskSchedule: noop,
    } as unknown as SessionWorkflowClient,
    objectStorage: { bucket: "documents", putObject: noop } as never,
    documentIndexer: { indexDocument: async () => null } as never,
  });

  const email = `ann-${crypto.randomUUID()}@example.test`;
  const password = "password1234";
  const json = { "content-type": "application/json" };
  const post = async (path: string, body: unknown) =>
    await app.request(path, { method: "POST", headers: json, body: JSON.stringify(body) });
  await post("/v1/auth/sign-up/email", { name: "Ann Berg", email, password });
  await settleDeferredManagedAuthEmails();
  await shared.admin`update auth_users set email_verified = true where email = ${email}`;
  const cookie = (
    await post("/v1/auth/sign-in/email", { email, password, rememberMe: true })
  ).headers
    .getSetCookie()
    .find((value) => value.includes("better-auth.session_token="))!
    .split(";", 1)[0]!;
  const [user] = await shared.admin<
    { id: string }[]
  >`select id from auth_users where email = ${email}`;
  const ann = `user:${user!.id}`;
  await createManagedOrganization(client.db, {
    subjectId: ann,
    subjectLabel: email,
    name: "Acme Robotics",
    operationId: crypto.randomUUID(),
  });
  const access = (await (await app.request("/v1/access/me", { headers: { cookie } })).json()) as {
    accountGrants: Array<{ accountId: string }>;
  };
  const accountId = access.accountGrants[0]!.accountId;
  const workspaceId = (await createWorkspace(client.db, { accountId, name: "Team" })).id;
  await shared.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, subject_label, role, permissions)
    values (${accountId}, ${workspaceId}, ${ann}, 'Ann Berg', 'admin',
      ${shared.admin.json([...WORKSPACE_ADMIN_ROLE_PERMISSIONS])})
    on conflict (workspace_id, subject_id) do nothing`;

  const base = `/v1/workspaces/${workspaceId}/scheduled-tasks`;
  type Caller = (method: string, path: string, body?: unknown) => Promise<Response>;
  const signedIn: Caller = async (method, path, body) =>
    await app.request(path, {
      method,
      headers: { ...json, cookie, origin, "sec-fetch-site": "same-origin" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const permissions = organizationAccessPresetPermissions("full");
  const token = `ogp_${crypto.randomUUID()}`;
  await createPersonalApiKey(client.db, {
    accountId,
    ownerSubjectId: ann,
    name: "Ann's key",
    prefix: "test",
    keyHash: createHash("sha256").update(token).digest("hex"),
    access: { preset: "full", permissions, workspaceScope: { kind: "all" } },
  });
  const personalKey: Caller = async (method, path) =>
    await app.request(path, { method, headers: { authorization: `Bearer ${token}` } });
  const connectedAgent: Caller = async (method, path) => {
    const request = new Request(`${origin}${path}`, { method });
    stampDelegatedHumanAuthorization(request, {
      organizationId: accountId,
      subjectId: ann,
      permissions: [...permissions],
      workspaceScope: { kind: "all" },
    });
    return await app.fetch(request);
  };

  const bob = `user:bob-${crypto.randomUUID()}`;
  await shared.admin`
    with home as (
      insert into workspaces (account_id, name) values (${accountId}, 'Bob') returning id
    )
    insert into organization_memberships (account_id, subject_id, status, role, personal_workspace_id)
    select ${accountId}, ${bob}, 'active', 'member', id from home`;
  const chat = await withSessionRlsActorContext({ subjectId: bob }, () =>
    createSession(client.db, {
      accountId,
      workspaceId,
      initialMessage: "Team work",
      resources: [],
      metadata: {},
      visibility: "workspace_shared",
      createdBy: { kind: "subject", subjectId: bob },
      subjectId: bob,
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    }),
  );
  const created = await signedIn("POST", base, {
    name: "Morning check-in",
    schedule: { type: "interval", everySeconds: 3600 },
    prompt: "Check in",
    targetSessionId: chat.id,
  });
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  const listed = async (caller: Caller, path: string) => {
    const response = await caller("GET", path);
    expect(response.status).toBe(200);
    const body = (await response.json()) as
      | Array<{ id: string }>
      | { schedules: Array<{ id: string }> };
    return (Array.isArray(body) ? body : body.schedules).map((row) => row.id);
  };
  // While Ann can see the chat, all of these act for her and list it.
  for (const caller of [signedIn, personalKey, connectedAgent]) {
    expect(await listed(caller, base)).toEqual([id]);
    expect(await listed(caller, `${base}/hidden-chat`)).toEqual([]);
  }
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set visibility = 'user_private', owner_subject_id = ${bob},
      owner_organization_membership_id = (select id from organization_memberships
        where account_id = ${accountId} and subject_id = ${bob}) where id = ${chat.id}`;
  });
  for (const caller of [personalKey, connectedAgent]) {
    expect(await listed(caller, `${base}/hidden-chat`)).toEqual([]);
    expect((await caller("POST", `${base}/hidden-chat/${id}/pause`)).status).toBe(404);
    expect((await caller("DELETE", `${base}/hidden-chat/${id}`)).status).toBe(404);
  }
  expect(await listed(signedIn, base)).toEqual([]);
  expect(await listed(signedIn, `${base}/hidden-chat`)).toEqual([id]);
  expect((await signedIn("POST", `${base}/hidden-chat/${id}/pause`)).status).toBe(200);
  expect((await signedIn("DELETE", `${base}/hidden-chat/${id}`)).status).toBe(200);
  expect(await listed(signedIn, `${base}/hidden-chat`)).toEqual([]);
}, 180_000);
