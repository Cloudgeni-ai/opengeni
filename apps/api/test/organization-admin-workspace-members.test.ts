import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ApiRouteDeps } from "@opengeni/core";
const PERSONAL_WORKSPACE_MEMBERS_MESSAGE =
  "Personal workspaces are private to their owner and can't have other members.";
const PERSONAL_WORKSPACE_MEMBERS_SHARE_MESSAGE = `${PERSONAL_WORKSPACE_MEMBERS_MESSAGE} To let someone read a chat from here, create a share link for that chat: anyone with the link can read the conversation up to the moment it was shared.`;
import {
  createDb,
  ensureManagedAccessForUserWithOrganizationMemberships,
  ensureWorkspaceByExternalIdentity,
  listSelfOrganizationMemberships,
  nestedPostgresSqlState,
  upsertWorkspaceMemberAsWorkspaceManager,
  type DbClient,
} from "@opengeni/db";
import { synchronizeCanonicalHumanLoginBindings } from "@opengeni/db/canonical-human-identities";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { organizationApiKeyPermissions } from "../src/routes/api-keys";
import { registerWorkspaceRoutes } from "../src/routes/workspaces";
import { sha256Hex } from "@opengeni/contracts/values";

// The workspace Members surface (`/v1/workspaces/:id/members*`) admits an
// active organization owner or admin for any shared workspace in their
// organization, with or without their own workspace grant, exactly like the
// organization control plane. Ordinary members still need members:manage on
// their own grant; Personal workspaces, other organizations, and organization
// API keys are unchanged.

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let app: Hono | null = null;
/** The same routes on a server that turned chat share links off. */
let noShareLinksApp: Hono | null = null;
const sessions = new Map<string, { sessionId: string; email: string; name: string }>();
const createdUsers: string[] = [];
const createdAccounts: string[] = [];

type Human = { userId: string; subject: string; cookie: string };

async function signedInHuman(label: string): Promise<Human> {
  const userId = `${label}-${crypto.randomUUID()}`;
  const email = `${userId}@example.test`;
  createdUsers.push(userId);
  await shared!.admin`
    insert into auth_users (id, name, email, email_verified)
    values (${userId}, ${label}, ${email}, true)`;
  await shared!.admin`
    insert into auth_identities (id, user_id, provider_id, account_id)
    values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
  const identity = await synchronizeCanonicalHumanLoginBindings(client!.db, userId);
  const sessionId = `session-${crypto.randomUUID()}`;
  await shared!.admin`
    insert into auth_sessions (
      id, user_id, token, expires_at, identity_id, identity_revision, auth_revision
    ) values (
      ${sessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
      ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
    )`;
  sessions.set(userId, { sessionId, email, name: label });
  return { userId, subject: `user:${userId}`, cookie: `session=${userId}` };
}

/** A human who owns a fresh organization (and its Personal workspace). */
async function organizationOwner(label: string) {
  const human = await signedInHuman(label);
  const session = sessions.get(human.userId)!;
  await ensureManagedAccessForUserWithOrganizationMemberships(client!.db, {
    userId: human.userId,
    email: session.email,
    name: label,
    emailVerified: true,
  });
  const [membership] = await listSelfOrganizationMemberships(client!.db, human.subject);
  createdAccounts.push(membership!.organizationId);
  return {
    ...human,
    organizationId: membership!.organizationId,
    membershipId: membership!.id,
    personalWorkspaceId: membership!.personalWorkspaceId!,
  };
}

/** A signed-in human joined to `organizationId` with an organization role. */
async function organizationMember(organizationId: string, role: "admin" | "member") {
  const human = await signedInHuman(role);
  const membershipId = crypto.randomUUID();
  const personalWorkspaceId = crypto.randomUUID();
  await shared!.admin`
    insert into workspaces (id, account_id, name)
    values (${personalWorkspaceId}, ${organizationId}, 'Personal')`;
  await shared!.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${personalWorkspaceId}, ${organizationId})`;
  await shared!.admin`
    insert into organization_memberships (
      id, account_id, subject_id, role, status, personal_workspace_id
    ) values (
      ${membershipId}, ${organizationId}, ${human.subject}, ${role}, 'active',
      ${personalWorkspaceId}
    )`;
  return { ...human, membershipId, personalWorkspaceId };
}

async function tenantWorkspace(organizationId: string): Promise<string> {
  const { workspace } = await ensureWorkspaceByExternalIdentity(client!.db, {
    accountId: organizationId,
    externalSource: "tenant",
    externalId: `tenant-${crypto.randomUUID()}`,
    name: "Embedded tenant",
  });
  return workspace.id;
}

async function giveWorkspaceRow(
  organizationId: string,
  workspaceId: string,
  subject: string,
  permissions: string[],
) {
  await shared!.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    values (${organizationId}, ${workspaceId}, ${subject}, 'member', ${shared!.admin.json(permissions)})`;
}

function request(
  cookieOrBearer: string,
  method: string,
  path: string,
  body?: unknown,
  target: Hono | null = app,
): Promise<Response> {
  const auth = cookieOrBearer.startsWith("Bearer ")
    ? { authorization: cookieOrBearer }
    : { cookie: cookieOrBearer };
  return Promise.resolve(
    target!.request(`http://x${path}`, {
      method,
      headers: { ...auth, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-organization-admin-workspace-members");
  if (!shared) {
    if (requireRealDatabase) throw new Error("PostgreSQL is required");
    return;
  }
  client = createDb(shared.appUrl);
  const db = client.db;
  const routes = (settings: ReturnType<typeof testSettings>) => {
    const routed = new Hono();
    registerWorkspaceRoutes(routed, {
      db,
      settings,
      managedAuth: {
        api: {
          getSession: async (input: { headers: Headers }) => {
            const userId = /session=([^;]+)/.exec(input.headers.get("cookie") ?? "")?.[1];
            const session = userId ? sessions.get(userId) : undefined;
            return session
              ? {
                  headers: new Headers(),
                  response: {
                    session: { id: session.sessionId },
                    user: { id: userId, email: session.email, name: session.name },
                  },
                }
              : { headers: new Headers(), response: null };
          },
        },
      } as never,
      schedulePromptPostCommit: () => undefined,
    } as ApiRouteDeps);
    return routed;
  };
  app = routes(testSettings({ productAccessMode: "managed" }));
  noShareLinksApp = routes(
    testSettings({ productAccessMode: "managed", privacyChatShareLinksAllowed: false }),
  );
}, 180_000);

afterAll(async () => {
  if (shared) {
    for (const accountId of createdAccounts) {
      await shared.admin`delete from managed_accounts where id = ${accountId}`.catch(
        () => undefined,
      );
    }
    for (const userId of createdUsers) {
      await shared.admin`delete from auth_users where id = ${userId}`.catch(() => undefined);
    }
  }
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

describe("workspace Members surface under organization authority", () => {
  test("an owner without a workspace grant lists, adds, changes, and removes members", async () => {
    if (!shared || !client || !app) return;
    const owner = await organizationOwner("Owner");
    const target = await organizationMember(owner.organizationId, "member");
    const tenant = await tenantWorkspace(owner.organizationId);
    const base = `/v1/workspaces/${tenant}`;

    const roster = await request(owner.cookie, "GET", `${base}/members`);
    expect(roster.status).toBe(200);

    const candidates = await request(owner.cookie, "GET", `${base}/member-candidates`);
    expect(candidates.status).toBe(200);
    const candidateBody = (await candidates.json()) as {
      members: Array<{ organizationMembershipId: string; subjectId: string }>;
    };
    expect(candidateBody.members.map((member) => member.subjectId)).toEqual(
      expect.arrayContaining([owner.subject, target.subject]),
    );

    const added = await request(owner.cookie, "POST", `${base}/members`, {
      organizationMembershipId: target.membershipId,
      role: "member",
      permissions: ["workspace:read", "sessions:read"],
    });
    expect(added.status).toBe(201);
    expect(await added.json()).toMatchObject({ subjectId: target.subject });

    const changed = await request(
      owner.cookie,
      "PATCH",
      `${base}/members/${encodeURIComponent(target.subject)}`,
      { role: "admin", permissions: ["workspace:admin"] },
    );
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ permissions: ["workspace:admin"] });

    // This surface keeps its don't-orphan guards for everyone: the only
    // administering member can be neither removed nor demoted here.
    const lastAdmin = await request(
      owner.cookie,
      "DELETE",
      `${base}/members/${encodeURIComponent(target.subject)}`,
    );
    expect(lastAdmin.status).toBe(409);
    const demoted = await request(
      owner.cookie,
      "PATCH",
      `${base}/members/${encodeURIComponent(target.subject)}`,
      { role: "member", permissions: ["workspace:read"] },
    );
    expect(demoted.status).toBe(409);

    const second = await organizationMember(owner.organizationId, "member");
    expect(
      (
        await request(owner.cookie, "POST", `${base}/members`, {
          organizationMembershipId: second.membershipId,
          permissions: ["workspace:read"],
        })
      ).status,
    ).toBe(201);
    const removed = await request(
      owner.cookie,
      "DELETE",
      `${base}/members/${encodeURIComponent(second.subject)}`,
    );
    expect(removed.status).toBe(204);
    const remaining = await shared.admin<Array<{ subjectId: string }>>`
      select subject_id as "subjectId" from workspace_memberships where workspace_id = ${tenant}`;
    expect(remaining.map((row) => row.subjectId)).toEqual([target.subject]);
  }, 180_000);

  test("an organization admin with only a viewer grant manages members too", async () => {
    if (!shared || !client || !app) return;
    const owner = await organizationOwner("Owner");
    const admin = await organizationMember(owner.organizationId, "admin");
    const target = await organizationMember(owner.organizationId, "member");
    const tenant = await tenantWorkspace(owner.organizationId);
    await giveWorkspaceRow(owner.organizationId, tenant, admin.subject, ["workspace:read"]);

    const candidates = await request(
      admin.cookie,
      "GET",
      `/v1/workspaces/${tenant}/member-candidates`,
    );
    expect(candidates.status).toBe(200);
    const added = await request(admin.cookie, "POST", `/v1/workspaces/${tenant}/members`, {
      organizationMembershipId: target.membershipId,
      permissions: ["workspace:read"],
    });
    expect(added.status).toBe(201);
  }, 180_000);

  test("an ordinary member still needs members:manage on their own grant", async () => {
    if (!shared || !client || !app) return;
    const owner = await organizationOwner("Owner");
    const member = await organizationMember(owner.organizationId, "member");
    const target = await organizationMember(owner.organizationId, "member");
    const tenant = await tenantWorkspace(owner.organizationId);
    const base = `/v1/workspaces/${tenant}`;

    expect((await request(member.cookie, "GET", `${base}/member-candidates`)).status).toBe(403);
    await giveWorkspaceRow(owner.organizationId, tenant, member.subject, ["workspace:read"]);
    expect((await request(member.cookie, "GET", `${base}/member-candidates`)).status).toBe(403);
    expect(
      (
        await request(member.cookie, "POST", `${base}/members`, {
          organizationMembershipId: target.membershipId,
          permissions: ["workspace:read"],
        })
      ).status,
    ).toBe(403);
  }, 180_000);

  test("an organization admin who is a plain member changes their own role like anyone else's", async () => {
    if (!shared || !client || !app) return;
    const owner = await organizationOwner("Owner");
    const admin = await organizationMember(owner.organizationId, "admin");
    const tenant = await tenantWorkspace(owner.organizationId);
    const self = `/v1/workspaces/${tenant}/members/${encodeURIComponent(admin.subject)}`;
    await giveWorkspaceRow(owner.organizationId, tenant, admin.subject, [
      "workspace:read",
      "sessions:create",
    ]);

    const promoted = await request(admin.cookie, "PATCH", self, {
      role: "admin",
      permissions: ["workspace:read", "workspace:admin"],
    });
    expect(promoted.status).toBe(200);
    expect(await promoted.json()).toMatchObject({
      subjectId: admin.subject,
      role: "admin",
      permissions: ["workspace:read", "workspace:admin"],
    });

    // The workspace still keeps someone who manages people: as its only
    // admin, they can't step down until there is another.
    const alone = await request(admin.cookie, "PATCH", self, {
      role: "member",
      permissions: ["workspace:read"],
    });
    expect(alone.status).toBe(409);
    expect(await alone.text()).toContain("at least one administrator");

    const colleague = await organizationMember(owner.organizationId, "member");
    await giveWorkspaceRow(owner.organizationId, tenant, colleague.subject, ["workspace:admin"]);
    const steppedDown = await request(admin.cookie, "PATCH", self, {
      role: "member",
      permissions: ["workspace:read"],
    });
    expect(steppedDown.status).toBe(200);
    expect(await steppedDown.json()).toMatchObject({ permissions: ["workspace:read"] });

    // Removing yourself still goes through another admin.
    expect((await request(admin.cookie, "DELETE", self)).status).toBe(409);
  }, 180_000);

  test("someone who manages people only through their workspace grant can't change their own role", async () => {
    if (!shared || !client || !app) return;
    const owner = await organizationOwner("Owner");
    const manager = await organizationMember(owner.organizationId, "member");
    const colleague = await organizationMember(owner.organizationId, "member");
    const tenant = await tenantWorkspace(owner.organizationId);
    await giveWorkspaceRow(owner.organizationId, tenant, manager.subject, ["workspace:admin"]);
    await giveWorkspaceRow(owner.organizationId, tenant, colleague.subject, ["workspace:admin"]);

    const own = await request(
      manager.cookie,
      "PATCH",
      `/v1/workspaces/${tenant}/members/${encodeURIComponent(manager.subject)}`,
      { role: "member", permissions: ["workspace:read"] },
    );
    expect(own.status).toBe(409);
    expect(await own.text()).toBe("you cannot change your own workspace access");
    const [row] = await shared.admin<Array<{ permissions: string[] }>>`
      select permissions from workspace_memberships
      where workspace_id = ${tenant} and subject_id = ${manager.subject}`;
    expect(row?.permissions).toEqual(["workspace:admin"]);

    // Others' roles are theirs to change.
    const other = await request(
      manager.cookie,
      "PATCH",
      `/v1/workspaces/${tenant}/members/${encodeURIComponent(colleague.subject)}`,
      { role: "member", permissions: ["workspace:read"] },
    );
    expect(other.status).toBe(200);
  }, 180_000);

  test("the database re-checks the organization role before anyone changes their own grant", async () => {
    if (!shared || !client || !app) return;
    const owner = await organizationOwner("Owner");
    const manager = await organizationMember(owner.organizationId, "member");
    const colleague = await organizationMember(owner.organizationId, "member");
    const tenant = await tenantWorkspace(owner.organizationId);
    await giveWorkspaceRow(owner.organizationId, tenant, manager.subject, ["workspace:admin"]);
    await giveWorkspaceRow(owner.organizationId, tenant, colleague.subject, ["workspace:admin"]);
    const selfUpdate = (selfAsOrganizationAdministrator: boolean) =>
      upsertWorkspaceMemberAsWorkspaceManager(client!.db, {
        accountId: owner.organizationId,
        workspaceId: tenant,
        actorSubjectId: manager.subject,
        targetSubjectId: manager.subject,
        mode: "update",
        selfAsOrganizationAdministrator,
        role: "member",
        permissions: ["workspace:read"],
      });
    await expect(selfUpdate(false)).rejects.toMatchObject({
      code: "WORKSPACE_MEMBER_SELF_UPDATE",
    });
    // Claiming organization authority doesn't make it so.
    const refused = await selfUpdate(true).then(
      () => null,
      (error: unknown) => error,
    );
    expect(nestedPostgresSqlState(refused)).toBe("42501");
    const [row] = await shared.admin<Array<{ permissions: string[] }>>`
      select permissions from workspace_memberships
      where workspace_id = ${tenant} and subject_id = ${manager.subject}`;
    expect(row?.permissions).toEqual(["workspace:admin"]);
  }, 180_000);

  test("another organization's owner, Personal workspaces, and organization keys stay refused", async () => {
    if (!shared || !client || !app) return;
    const owner = await organizationOwner("Owner");
    const member = await organizationMember(owner.organizationId, "member");
    const foreign = await organizationOwner("Foreign owner");
    const tenant = await tenantWorkspace(owner.organizationId);

    expect(
      (await request(foreign.cookie, "GET", `/v1/workspaces/${tenant}/member-candidates`)).status,
    ).toBe(403);
    expect(
      (
        await request(foreign.cookie, "POST", `/v1/workspaces/${tenant}/members`, {
          organizationMembershipId: member.membershipId,
          permissions: ["workspace:read"],
        })
      ).status,
    ).toBe(403);

    // The owner's own Personal workspace says why, and what works instead,
    // rather than a missing permission that sends them to an administrator.
    for (const [method, path] of [
      ["GET", "member-candidates"],
      ["POST", "members"],
    ] as const) {
      const own = await request(
        owner.cookie,
        method,
        `/v1/workspaces/${owner.personalWorkspaceId}/${path}`,
        method === "POST"
          ? { organizationMembershipId: member.membershipId, permissions: ["workspace:read"] }
          : undefined,
      );
      expect(own.status).toBe(403);
      expect(await own.text()).toBe(PERSONAL_WORKSPACE_MEMBERS_SHARE_MESSAGE);
    }
    // A server without share links doesn't suggest one: the plain reason only.
    const withoutLinks = await request(
      owner.cookie,
      "GET",
      `/v1/workspaces/${owner.personalWorkspaceId}/member-candidates`,
      undefined,
      noShareLinksApp,
    );
    expect(withoutLinks.status).toBe(403);
    expect(await withoutLinks.text()).toBe(PERSONAL_WORKSPACE_MEMBERS_MESSAGE);
    // Someone else's Personal workspace keeps the plain refusal and reveals nothing.
    const foreignPersonal = await request(
      foreign.cookie,
      "GET",
      `/v1/workspaces/${owner.personalWorkspaceId}/member-candidates`,
    );
    expect(foreignPersonal.status).toBe(403);
    expect(await foreignPersonal.text()).not.toContain("Personal workspaces");

    for (const personal of [owner.personalWorkspaceId, member.personalWorkspaceId]) {
      expect(
        (await request(owner.cookie, "GET", `/v1/workspaces/${personal}/member-candidates`)).status,
      ).toBe(403);
      expect(
        (
          await request(owner.cookie, "POST", `/v1/workspaces/${personal}/members`, {
            organizationMembershipId: member.membershipId,
            permissions: ["workspace:read"],
          })
        ).status,
      ).toBe(403);
    }

    // An organization key keeps its existing answer: it cannot manage humans.
    const token = `ogk_${crypto.randomUUID().replaceAll("-", "")}`;
    await shared.admin`
      insert into api_keys (account_id, workspace_id, name, prefix, key_hash, permissions)
      values (
        ${owner.organizationId}, null, 'Organization key', ${token.slice(0, 14)},
        ${await sha256Hex(token)}, ${shared.admin.json(organizationApiKeyPermissions)}::jsonb
      )`;
    const keyCandidates = await request(
      `Bearer ${token}`,
      "GET",
      `/v1/workspaces/${tenant}/member-candidates`,
    );
    expect(keyCandidates.status).toBe(403);
    const keyAdd = await request(`Bearer ${token}`, "POST", `/v1/workspaces/${tenant}/members`, {
      organizationMembershipId: member.membershipId,
      permissions: ["workspace:read"],
    });
    expect(keyAdd.status).toBe(403);
    const [rows] = await shared.admin<Array<{ count: number }>>`
      select count(*)::int as count from workspace_memberships where workspace_id = ${tenant}`;
    expect(rows?.count).toBe(0);
  }, 180_000);
});
