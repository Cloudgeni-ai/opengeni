import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  acceptOrganizationInvitation,
  createDb,
  createOrganizationInvitation,
  createWorkspace,
  ensureManagedAccessForUserWithOrganizationMemberships,
  listSelfOrganizationMemberships,
  type DbClient,
} from "@opengeni/db";
import { synchronizeCanonicalHumanLoginBindings } from "@opengeni/db/canonical-human-identities";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { Hono } from "hono";
import { registerOrganizationMembershipRoutes } from "../src/routes/organization-memberships";

// An organization owner changes a shared workspace's settings here, and never a
// member's Personal workspace, whether or not row security binds the owner of
// the database.
const INSTRUCTIONS = "Only for the member.";
let database: RestrictedRuntimeTestDatabase;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase(
    "api-organization-workspace-settings",
    "public",
  );
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  database = acquired;
}, 300_000);

afterAll(async () => {
  await database?.release();
}, 180_000);

async function person(client: DbClient, name: string) {
  const userId = `workspace-settings-${name}-${crypto.randomUUID()}`;
  const email = `${userId}@example.test`;
  const sessionId = `session-${crypto.randomUUID()}`;
  await database.admin`insert into auth_users (id, name, email, email_verified)
    values (${userId}, ${name}, ${email}, true)`;
  await ensureManagedAccessForUserWithOrganizationMemberships(client.db, {
    userId,
    email,
    name,
    emailVerified: true,
  });
  await database.admin`insert into auth_identities (id, user_id, provider_id, account_id)
    values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
  const identity = await synchronizeCanonicalHumanLoginBindings(client.db, userId);
  await database.admin`insert into auth_sessions (
      id, user_id, token, expires_at, identity_id, identity_revision, auth_revision
    ) values (
      ${sessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
      ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
    )`;
  return { userId, email, name, sessionId, subjectId: `user:${userId}` };
}

describe.each(["bypassrls", "nobypassrls"] as const)("with a %s database owner", (posture) => {
  let client: DbClient;

  beforeAll(async () => {
    await database.admin.unsafe(`alter role "${database.ownerRole}" ${posture}`);
    // New connections: a cached plan keeps the posture it was made under.
    client = createDb(database.appUrl, { max: 3 });
  });

  afterAll(async () => {
    await client?.close();
    await database.admin.unsafe(`alter role "${database.ownerRole}" nobypassrls`);
  });

  test("changes a shared workspace and refuses a member's Personal one", async () => {
    const owner = await person(client, "owner");
    const member = await person(client, "member");
    const app = new Hono();
    registerOrganizationMembershipRoutes(app, {
      db: client.db,
      settings: testSettings({ productAccessMode: "managed" }),
      managedAuth: {
        api: {
          getSession: async () => ({
            headers: new Headers(),
            response: {
              session: { id: owner.sessionId },
              user: {
                id: owner.userId,
                email: owner.email,
                name: owner.name,
                emailVerified: true,
              },
            },
          }),
        },
      },
    } as unknown as ApiRouteDeps);

    const [own] = await listSelfOrganizationMemberships(client.db, owner.subjectId);
    const organizationId = own!.organizationId;
    const invitation = await createOrganizationInvitation(client.db, {
      organizationId,
      actorSubjectId: owner.subjectId,
      operationId: crypto.randomUUID(),
      targetSubjectId: member.subjectId,
      targetEmail: member.email,
      role: "member",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const { membership } = await acceptOrganizationInvitation(client.db, {
      organizationId,
      actorSubjectId: member.subjectId,
      operationId: crypto.randomUUID(),
      invitationId: invitation.id,
      expectedRevision: invitation.revision,
    });
    const [row] = await database.admin<{ id: string }[]>`
      select personal_workspace_id as id from organization_memberships
      where id = ${membership.id}`;
    const personal = row!.id;
    await database.admin`update workspaces
      set settings = settings || ${database.admin.json({ agentInstructions: INSTRUCTIONS })}
      where id = ${personal}`;
    const shared = await createWorkspace(client.db, { accountId: organizationId, name: "Shared" });

    const patch = async (workspaceId: string, body: Record<string, unknown>) => {
      const response = await app.request(
        `/v1/organizations/${organizationId}/workspaces/${workspaceId}/settings`,
        {
          method: "PATCH",
          headers: { cookie: "session=owner", "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      return { status: response.status, text: await response.text() };
    };
    const stored = async (workspaceId: string) =>
      (
        await database.admin<{ settings: Record<string, unknown> }[]>`
          select settings from workspaces where id = ${workspaceId}`
      )[0]!.settings;

    const before = await stored(personal);
    expect(before.agentInstructions).toBe(INSTRUCTIONS);
    // The answer to a change is the workspace with its settings, so a change of
    // nothing would read them.
    for (const body of [{}, { agentInstructions: "Changed." }]) {
      const answer = await patch(personal, body);
      expect(answer.status).toBe(404);
      expect(answer.text).not.toContain(INSTRUCTIONS);
    }
    expect(await stored(personal)).toEqual(before);

    const changed = await patch(shared.id, { agentInstructions: "For everyone." });
    expect(changed.status).toBe(200);
    expect(JSON.parse(changed.text).settings.agentInstructions).toBe("For everyone.");
    expect((await stored(shared.id)).agentInstructions).toBe("For everyone.");
  }, 60_000);
});
