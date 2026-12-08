/**
 * Migration 1922: an organization admin can make another person an admin (by
 * invitation or by changing a member's role) and revoke a pending admin
 * invitation. Owners stay owner-made, an admin still cannot act on a person
 * who is already an admin or owner, and an admin's new invitation never
 * replaces a pending owner invitation.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import type { OrganizationMember, OrganizationMembershipRole } from "@opengeni/contracts";
import { sql } from "drizzle-orm";

import {
  acceptOrganizationInvitation,
  createDb,
  createOrganizationInvitation,
  ensureManagedAccessForUser,
  listSelfOrganizationMemberships,
  nestedPostgresSqlState,
  revokeOrganizationInvitation,
  updateOrganizationMember,
} from "../src/index";
import { rawRows, setSubjectRlsContext, withRlsContext } from "../src/database";

setDefaultTimeout(180_000);

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("migration-1922-admins-grant-admin");
  if (!acquired) throw new Error("admin role tests require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Organization = { organizationId: string; owner: string };

async function organization(): Promise<Organization> {
  const userId = `admin-role-owner-${crypto.randomUUID()}`;
  await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Admin role owner",
  });
  const owner = `user:${userId}`;
  const [membership] = await listSelfOrganizationMemberships(client.db, owner);
  return { organizationId: membership!.organizationId, owner };
}

async function invite(
  org: Organization,
  actor: string,
  role: OrganizationMembershipRole,
  subject = `user:admin-role-invitee-${crypto.randomUUID()}`,
) {
  return {
    subject,
    invitation: await createOrganizationInvitation(client.db, {
      organizationId: org.organizationId,
      actorSubjectId: actor,
      operationId: crypto.randomUUID(),
      targetSubjectId: subject,
      targetEmail: `${subject.slice("user:".length)}@example.test`,
      role,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }),
  };
}

/** A person who joined with this role, invited by the owner unless said otherwise. */
async function join(org: Organization, role: OrganizationMembershipRole, actor = org.owner) {
  const { subject, invitation } = await invite(org, actor, role);
  const { membership } = await acceptOrganizationInvitation(client.db, {
    organizationId: org.organizationId,
    actorSubjectId: subject,
    operationId: crypto.randomUUID(),
    invitationId: invitation.id,
    expectedRevision: invitation.revision,
  });
  return { subject, membership };
}

async function changeRole(
  org: Organization,
  actor: string,
  target: OrganizationMember,
  role: OrganizationMembershipRole,
) {
  const operationId = crypto.randomUUID();
  return await updateOrganizationMember(client.db, {
    organizationId: org.organizationId,
    actorSubjectId: actor,
    operationId,
    membershipId: target.id,
    transition: {
      kind: "change_role",
      role,
      expectedAuthorizationRevision: target.authorizationRevision,
      operationId,
    },
  });
}

async function invitationStatus(invitationId: string): Promise<string | undefined> {
  const [row] = await shared.admin<{ status: string }[]>`
    select status from organization_membership_invitations where id = ${invitationId}`;
  return row?.status;
}

/** The membership command's own invite action, which the app no longer calls. */
async function commandInvite(
  org: Organization,
  actor: string,
  role: OrganizationMembershipRole,
  subject: string,
) {
  const command = {
    action: "invite",
    organizationId: org.organizationId,
    actorSubjectId: actor,
    operationId: crypto.randomUUID(),
    targetSubjectId: subject,
    targetEmail: `${subject.slice("user:".length)}@example.test`,
    role,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  return await withRlsContext(
    client.db,
    { accountId: org.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, actor);
      const [row] = await rawRows<{ result: { id: string; role: string } }>(
        scopedDb,
        sql`select organization_membership_command(${JSON.stringify(command)}::jsonb) as result`,
      );
      return row!.result;
    },
  );
}

async function sqlState(work: Promise<unknown>): Promise<string | null> {
  try {
    await work;
  } catch (error) {
    return nestedPostgresSqlState(error);
  }
  return "no error";
}

test("an admin makes a member an admin", async () => {
  const org = await organization();
  const admin = await join(org, "admin");
  const member = await join(org, "member");

  const promoted = await changeRole(org, admin.subject, member.membership, "admin");
  expect(promoted.role).toBe("admin");
  expect(promoted.authorizationRevision).toBe(member.membership.authorizationRevision + 1);
});

test("an admin cannot change, suspend or remove another admin or an owner", async () => {
  const org = await organization();
  const admin = await join(org, "admin");
  const member = await join(org, "member");
  const promoted = await changeRole(org, admin.subject, member.membership, "admin");

  // The admin they just made is out of their reach: only an owner undoes it.
  expect(await sqlState(changeRole(org, admin.subject, promoted, "member"))).toBe("42501");
  for (const kind of ["suspend", "offboard"] as const) {
    const operationId = crypto.randomUUID();
    expect(
      await sqlState(
        updateOrganizationMember(client.db, {
          organizationId: org.organizationId,
          actorSubjectId: admin.subject,
          operationId,
          membershipId: promoted.id,
          transition: {
            kind,
            expectedAuthorizationRevision: promoted.authorizationRevision,
            operationId,
          },
        }),
      ),
    ).toBe("42501");
  }

  const [owner] = await listSelfOrganizationMemberships(client.db, org.owner);
  expect(await sqlState(changeRole(org, admin.subject, owner!, "admin"))).toBe("42501");

  const demoted = await changeRole(org, org.owner, promoted, "member");
  expect(demoted.role).toBe("member");
});

test("an admin cannot make anyone an owner", async () => {
  const org = await organization();
  const admin = await join(org, "admin");
  const member = await join(org, "member");

  expect(await sqlState(changeRole(org, admin.subject, member.membership, "owner"))).toBe("55000");
  expect(await sqlState(invite(org, admin.subject, "owner"))).toBe("22023");
});

test("a member cannot change roles or invite", async () => {
  const org = await organization();
  const member = await join(org, "member");
  const other = await join(org, "member");

  expect(await sqlState(changeRole(org, member.subject, other.membership, "admin"))).toBe("42501");
  expect(await sqlState(invite(org, member.subject, "member"))).toBe("42501");
});

test("an admin invites an admin, who joins as one", async () => {
  const org = await organization();
  const admin = await join(org, "admin");

  const invited = await join(org, "admin", admin.subject);
  expect(invited.membership.role).toBe("admin");
  expect(invited.membership.status).toBe("active");
});

test("an admin revokes a member or admin invitation, never an owner one", async () => {
  const org = await organization();
  const admin = await join(org, "admin");

  for (const role of ["member", "admin"] as const) {
    // Invited by the owner: an admin's reach is by the invited role.
    const { invitation } = await invite(org, org.owner, role);
    const revoked = await revokeOrganizationInvitation(client.db, {
      organizationId: org.organizationId,
      actorSubjectId: admin.subject,
      operationId: crypto.randomUUID(),
      invitationId: invitation.id,
      expectedRevision: invitation.revision,
    });
    expect(revoked.status).toBe("revoked");
  }

  const { invitation } = await invite(org, org.owner, "owner");
  expect(
    await sqlState(
      revokeOrganizationInvitation(client.db, {
        organizationId: org.organizationId,
        actorSubjectId: admin.subject,
        operationId: crypto.randomUUID(),
        invitationId: invitation.id,
        expectedRevision: invitation.revision,
      }),
    ),
  ).toBe("42501");
});

test("an admin's invitation never replaces a pending owner invitation", async () => {
  const org = await organization();
  const admin = await join(org, "admin");
  const pendingOwner = await invite(org, org.owner, "owner");

  for (const role of ["member", "admin"] as const) {
    expect(await sqlState(invite(org, admin.subject, role, pendingOwner.subject))).toBe("42501");
    expect(await sqlState(commandInvite(org, admin.subject, role, pendingOwner.subject))).toBe(
      "42501",
    );
  }
  expect(await invitationStatus(pendingOwner.invitation.id)).toBe("pending");

  // An owner still replaces it, and an admin replaces what is then a member invitation.
  const asMember = await invite(org, org.owner, "member", pendingOwner.subject);
  expect(await invitationStatus(pendingOwner.invitation.id)).toBe("revoked");
  const asAdmin = await invite(org, admin.subject, "admin", pendingOwner.subject);
  expect(await invitationStatus(asMember.invitation.id)).toBe("revoked");
  expect(asAdmin.invitation.role).toBe("admin");
});

test("an admin's invitation replaces an owner invitation that has expired", async () => {
  const org = await organization();
  const admin = await join(org, "admin");

  for (const replace of [invite, commandInvite]) {
    const expired = await invite(org, org.owner, "owner");
    // An expired invitation can no longer be accepted, so nothing is taken away.
    await shared.admin`
      update organization_membership_invitations
      set expires_at = now() - interval '1 minute' where id = ${expired.invitation.id}`;
    await replace(org, admin.subject, "member", expired.subject);
    expect(await invitationStatus(expired.invitation.id)).toBe("revoked");
  }
});
