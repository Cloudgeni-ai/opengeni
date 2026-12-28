import type postgres from "postgres";
import {
  acceptOrganizationInvitation,
  createOrganizationInvitation,
  ensureManagedAccessForUser,
  listSelfOrganizationMemberships,
  removeWorkspaceMember,
  updateOrganizationMember,
  type DbClient,
} from "../../src";

export type MemberOrganization = Awaited<ReturnType<typeof provisionMemberOrganization>>;

/** An organization with its owner and one member, and a workspace they share. */
export async function provisionMemberOrganization(client: DbClient, admin: postgres.Sql) {
  const ownerId = `teardown-owner-${crypto.randomUUID()}`;
  const targetId = `teardown-target-${crypto.randomUUID()}`;
  const ownerSubject = `user:${ownerId}`;
  const targetSubject = `user:${targetId}`;
  await ensureManagedAccessForUser(client.db, {
    userId: ownerId,
    email: `${ownerId}@example.test`,
    name: ownerId,
  });
  const [owner] = await listSelfOrganizationMemberships(client.db, ownerSubject);
  const organizationId = owner!.organizationId;
  await admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${organizationId}, 1, ${"0".repeat(64)}, ${"1".repeat(64)}, 'database-test')
    on conflict (account_id) do nothing`;
  const invitation = await createOrganizationInvitation(client.db, {
    organizationId,
    actorSubjectId: ownerSubject,
    operationId: crypto.randomUUID(),
    targetSubjectId: targetSubject,
    targetEmail: `${targetId}@example.test`,
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const member = (
    await acceptOrganizationInvitation(client.db, {
      organizationId,
      actorSubjectId: targetSubject,
      operationId: crypto.randomUUID(),
      invitationId: invitation.id,
      expectedRevision: invitation.revision,
    })
  ).membership;
  const workspaceId = crypto.randomUUID();
  await admin`
    insert into workspaces (id, account_id, name, external_source, external_id)
    values (${workspaceId}, ${organizationId}, 'Teardown shared', 'test', ${crypto.randomUUID()})`;
  await admin`
    insert into workspace_inference_controls (account_id, workspace_id)
    values (${organizationId}, ${workspaceId})`;
  await admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    values
      (${organizationId}, ${workspaceId}, ${ownerSubject}, 'owner', '["workspace:admin"]'::jsonb),
      (${organizationId}, ${workspaceId}, ${targetSubject}, 'member', '["sessions:read"]'::jsonb)`;
  return { organizationId, ownerSubject, targetSubject, member, workspaceId };
}

/** The three commands that end a member's work in a shared workspace. */
export const memberTeardowns = {
  "workspace removal": async (client: DbClient, org: MemberOrganization) =>
    await removeWorkspaceMember(client.db, {
      accountId: org.organizationId,
      workspaceId: org.workspaceId,
      actorSubjectId: org.ownerSubject,
      targetSubjectId: org.targetSubject,
    }),
  suspension: async (client: DbClient, org: MemberOrganization) =>
    await transitionMember(client, org, "suspend"),
  offboarding: async (client: DbClient, org: MemberOrganization) =>
    await transitionMember(client, org, "offboard"),
} as const;

async function transitionMember(
  client: DbClient,
  org: MemberOrganization,
  kind: "suspend" | "offboard",
) {
  return await updateOrganizationMember(client.db, {
    organizationId: org.organizationId,
    actorSubjectId: org.ownerSubject,
    operationId: crypto.randomUUID(),
    membershipId: org.member.id,
    transition: {
      kind,
      expectedAuthorizationRevision: org.member.authorizationRevision,
      operationId: crypto.randomUUID(),
    },
  });
}
