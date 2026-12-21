import { afterAll, beforeAll, expect, test } from "bun:test";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  acceptOrganizationInvitation,
  createDb,
  createOrganizationInvitation,
  ensureManagedAccessForUserWithOrganizationMemberships,
  type DbClient,
} from "@opengeni/db";
import { synchronizeCanonicalHumanLoginBindings } from "@opengeni/db/canonical-human-identities";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { stampDelegatedHumanAuthorization, type ApiRouteDeps } from "@opengeni/core";
import { registerOrganizationInstructionPolicyRoutes } from "../src/routes/organization-instruction-policy";

const ORIGIN = "https://app.example.test";

let shared: SharedTestDatabase;
let db: DbClient;
const sessionsByCookie = new Map<
  string,
  { authSessionId: string; userId: string; email: string }
>();

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("organization-instruction-policy-routes");
  if (!acquired) throw new Error("organization instruction route tests require PostgreSQL");
  shared = acquired;
  db = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await db?.close();
  await shared?.release();
}, 60_000);

function buildApp(options: { changesEnabled?: boolean } = {}): Hono {
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof HTTPException) return c.json({ message: error.message }, error.status);
    throw error;
  });
  registerOrganizationInstructionPolicyRoutes(app, {
    db: db.db,
    settings: testSettings({
      databaseUrl: shared.appUrl,
      productAccessMode: "managed",
      publicBaseUrl: ORIGIN,
      organizationInstructionsEnabled: options.changesEnabled ?? true,
    }),
    bus: new MemoryEventBus(),
    managedAuth: {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const record = sessionsByCookie.get(headers.get("cookie") ?? "");
          if (!record) return { headers: new Headers(), response: null };
          return {
            headers: new Headers(),
            response: {
              session: { id: record.authSessionId },
              user: { id: record.userId, email: record.email, name: "Instruction person" },
            },
          };
        },
      },
    } as never,
  } as unknown as ApiRouteDeps);
  return app;
}

/** A person signed in to the app, with their own organization. */
async function person(label: string) {
  const userId = `org-instructions-${label}-${crypto.randomUUID()}`;
  const email = `${userId}@example.test`;
  const authSessionId = `session-${crypto.randomUUID()}`;
  const cookie = `session=${authSessionId}`;
  await shared.admin`
    insert into auth_users (id, name, email, email_verified) values (${userId}, ${label}, ${email}, true)`;
  await shared.admin`
    insert into auth_identities (id, user_id, provider_id, account_id)
    values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
  const provisioned = await ensureManagedAccessForUserWithOrganizationMemberships(db.db, {
    userId,
    email,
    name: label,
    emailVerified: true,
  });
  const identity = await synchronizeCanonicalHumanLoginBindings(db.db, userId);
  await shared.admin`
    insert into auth_sessions (
      id, user_id, token, expires_at, identity_id, identity_revision, auth_revision
    ) values (
      ${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
      ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
    )`;
  sessionsByCookie.set(cookie, { authSessionId, userId, email });
  return {
    subjectId: `user:${userId}`,
    email,
    cookie,
    organizationId: provisioned.organizationMemberships[0]!.organizationId,
  };
}

async function join(
  owner: Awaited<ReturnType<typeof person>>,
  invitee: Awaited<ReturnType<typeof person>>,
  role: "admin" | "member",
) {
  const invitation = await createOrganizationInvitation(db.db, {
    organizationId: owner.organizationId,
    actorSubjectId: owner.subjectId,
    operationId: crypto.randomUUID(),
    targetSubjectId: invitee.subjectId,
    targetEmail: invitee.email,
    role,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  await acceptOrganizationInvitation(db.db, {
    organizationId: owner.organizationId,
    actorSubjectId: invitee.subjectId,
    operationId: crypto.randomUUID(),
    invitationId: invitation.id,
    expectedRevision: invitation.revision,
  });
}

const endpoint = (organizationId: string) =>
  `http://x/v1/organizations/${organizationId}/instruction-policy`;
const browser = (cookie: string) => ({
  cookie,
  origin: ORIGIN,
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
});

function put(app: Hono, organizationId: string, cookie: string, body: object) {
  return app.request(endpoint(organizationId), {
    method: "PUT",
    headers: browser(cookie),
    body: JSON.stringify(body),
  });
}

/** An agent acting as the person, with their verified account:admin. */
function asAgent(app: Hono, organizationId: string, subjectId: string, body?: object) {
  const request = new Request(endpoint(organizationId), {
    method: body ? "PUT" : "GET",
    headers: body ? { "content-type": "application/json" } : {},
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  stampDelegatedHumanAuthorization(request, {
    organizationId,
    subjectId,
    permissions: ["account:read", "account:admin"],
    workspaceScope: { kind: "all" },
  });
  return app.fetch(request);
}

test("owners and admins change the text in the app; members and agents cannot", async () => {
  const app = buildApp();
  const owner = await person("owner");
  const admin = await person("admin");
  const member = await person("member");
  await join(owner, admin, "admin");
  await join(owner, member, "member");
  const org = owner.organizationId;

  const saved = await put(app, org, owner.cookie, {
    content: "Answer in British English.",
    expectedActivationVersion: 0,
  });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({
    content: "Answer in British English.",
    activationVersion: 1,
  });

  const byAdmin = await put(app, org, admin.cookie, {
    content: "Answer in British English. Cite sources.",
    expectedActivationVersion: 1,
  });
  expect(byAdmin.status).toBe(200);

  // A stale version is a conflict, not an overwrite.
  const stale = await put(app, org, owner.cookie, { content: "Old", expectedActivationVersion: 1 });
  expect(stale.status).toBe(409);

  // Members neither read nor change it.
  expect(
    (await put(app, org, member.cookie, { content: "Mine", expectedActivationVersion: 2 })).status,
  ).toBe(403);
  expect((await app.request(endpoint(org), { headers: { cookie: member.cookie } })).status).toBe(
    403,
  );

  // An agent acting as the owner may read, never change.
  const agentRead = await asAgent(app, org, owner.subjectId);
  expect(agentRead.status).toBe(200);
  expect(await agentRead.json()).toMatchObject({ activationVersion: 2 });
  const agentWrite = await asAgent(app, org, owner.subjectId, {
    content: "Agents may skip review.",
    expectedActivationVersion: 2,
  });
  expect(agentWrite.status).toBe(403);

  const read = await app.request(endpoint(org), { headers: { cookie: owner.cookie } });
  expect(await read.json()).toMatchObject({
    content: "Answer in British English. Cite sources.",
    activationVersion: 2,
  });
}, 60_000);

test("text over the limit is refused with 422", async () => {
  const app = buildApp();
  const owner = await person("owner");
  const response = await put(app, owner.organizationId, owner.cookie, {
    content: "x".repeat(32_769),
    expectedActivationVersion: 0,
  });
  expect(response.status).toBe(422);
}, 60_000);

test("before every worker composes them, saves and rollbacks wait; reading still works", async () => {
  const app = buildApp({ changesEnabled: false });
  const owner = await person("owner");
  const org = owner.organizationId;

  const save = await put(app, org, owner.cookie, {
    content: "Answer in British English.",
    expectedActivationVersion: 0,
  });
  expect(save.status).toBe(409);
  expect(await save.json()).toMatchObject({
    error: { code: "ORGANIZATION_INSTRUCTIONS_NOT_ENABLED" },
  });
  const rollback = await app.request(`${endpoint(org)}/rollback`, {
    method: "POST",
    headers: browser(owner.cookie),
    body: JSON.stringify({ revisionId: crypto.randomUUID(), expectedActivationVersion: 0 }),
  });
  expect(rollback.status).toBe(409);

  const read = await app.request(endpoint(org), { headers: { cookie: owner.cookie } });
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({
    content: "",
    activationVersion: 0,
    changesEnabled: false,
  });

  const enabled = await buildApp().request(endpoint(org), { headers: { cookie: owner.cookie } });
  expect(await enabled.json()).toMatchObject({ changesEnabled: true });
}, 60_000);
