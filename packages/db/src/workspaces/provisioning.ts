import {
  type AccessContext,
  type AccessGrant,
  type ManagedOrganizationMembershipProjection,
  OrganizationMember,
  type OrganizationMember as OrganizationMemberType,
  type Permission,
} from "@opengeni/contracts";
import { accountContactEmail } from "@opengeni/contracts/passkey-only-account";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, setRlsContext, setSubjectRlsContext } from "../database";
import { transactionStartingWith } from "../database/transaction-starting-with";
import { ensureManagedHumanPersonalWorkspace } from "../managed-human-provisioning";
import { assertActiveManagedHumanOrganizationMembership } from "../organization-membership-lifecycle";
import {
  accountPermissionsForOrganizationRole,
  allAccountPermissions,
} from "../organization-role-permissions";
import {
  joinedWorkspaceIsNotPersonal,
  membershipOutsidePersonalWorkspace,
} from "../personal-workspace-membership";
import { managedPersonalWorkspacePermissions } from "../personal-workspace-permissions";
import { sent } from "../sent-together";
import { normalizeWorkspaceMembershipPermissions } from "../workspace-membership-permissions";
import { allWorkspacePermissions } from "./authority";

export type BootstrapWorkspaceInput = {
  accountExternalSource: string;
  accountExternalId: string;
  accountName: string;
  workspaceExternalSource: string;
  workspaceExternalId: string;
  workspaceName: string;
  subjectId: string;
  subjectLabel?: string;
  accountPermissions?: Permission[];
  workspacePermissions?: Permission[];
};

function samePermissionSet(left: unknown, right: readonly Permission[]): boolean {
  if (!Array.isArray(left) || left.length !== right.length) return false;
  const normalized = normalizeWorkspaceMembershipPermissions(left);
  return (
    normalized.length === left.length &&
    right.every((permission) => normalized.includes(permission))
  );
}

export async function bootstrapWorkspace(
  db: Database,
  input: BootstrapWorkspaceInput,
): Promise<AccessContext> {
  return await db.transaction(async (tx) => {
    let [account] = await tx
      .select()
      .from(schema.managedAccounts)
      .where(
        and(
          eq(schema.managedAccounts.externalSource, input.accountExternalSource),
          eq(schema.managedAccounts.externalId, input.accountExternalId),
        ),
      )
      .limit(1);
    if (!account) {
      [account] = await tx
        .insert(schema.managedAccounts)
        .values({
          name: input.accountName,
          externalSource: input.accountExternalSource,
          externalId: input.accountExternalId,
        })
        .onConflictDoUpdate({
          target: [schema.managedAccounts.externalSource, schema.managedAccounts.externalId],
          set: {
            name: input.accountName,
            updatedAt: new Date(),
          },
        })
        .returning();
    } else if (account.name !== input.accountName) {
      [account] = await tx
        .update(schema.managedAccounts)
        .set({ name: input.accountName, updatedAt: new Date() })
        .where(eq(schema.managedAccounts.id, account.id))
        .returning();
    }
    if (!account) {
      throw new Error("Failed to bootstrap account");
    }
    let [workspace] = await tx
      .select()
      .from(schema.workspaces)
      .where(
        and(
          eq(schema.workspaces.externalSource, input.workspaceExternalSource),
          eq(schema.workspaces.externalId, input.workspaceExternalId),
          eq(schema.workspaces.accountId, account.id),
        ),
      )
      .limit(1);
    if (!workspace) {
      [workspace] = await tx
        .insert(schema.workspaces)
        .values({
          accountId: account.id,
          name: input.workspaceName,
          externalSource: input.workspaceExternalSource,
          externalId: input.workspaceExternalId,
        })
        .onConflictDoUpdate({
          target: [
            schema.workspaces.accountId,
            schema.workspaces.externalSource,
            schema.workspaces.externalId,
          ],
          set: {
            name: input.workspaceName,
            updatedAt: new Date(),
          },
        })
        .returning();
    } else if (workspace.name !== input.workspaceName) {
      [workspace] = await tx
        .update(schema.workspaces)
        .set({ name: input.workspaceName, updatedAt: new Date() })
        .where(eq(schema.workspaces.id, workspace.id))
        .returning();
    }
    if (!workspace) {
      throw new Error("Failed to bootstrap workspace");
    }
    await setRlsContext(tx as unknown as Database, {
      accountId: workspace.accountId,
      workspaceId: workspace.id,
    });
    const [workspaceControl] = await tx
      .select({ workspaceId: schema.workspaceInferenceControls.workspaceId })
      .from(schema.workspaceInferenceControls)
      .where(eq(schema.workspaceInferenceControls.workspaceId, workspace.id))
      .limit(1);
    if (!workspaceControl) {
      await tx
        .insert(schema.workspaceInferenceControls)
        .values({ workspaceId: workspace.id, accountId: workspace.accountId })
        .onConflictDoNothing();
    }
    const workspacePermissions = input.workspacePermissions ?? allWorkspacePermissions;
    const [membership] = await tx
      .select()
      .from(schema.workspaceMemberships)
      .where(
        and(
          eq(schema.workspaceMemberships.workspaceId, workspace.id),
          eq(schema.workspaceMemberships.subjectId, input.subjectId),
        ),
      )
      .limit(1);
    const subjectLabel = input.subjectLabel ?? null;
    if (!membership) {
      await tx
        .insert(schema.workspaceMemberships)
        .values({
          accountId: account.id,
          workspaceId: workspace.id,
          subjectId: input.subjectId,
          subjectLabel,
          role: "owner",
          permissions: workspacePermissions,
        })
        .onConflictDoUpdate({
          target: [schema.workspaceMemberships.subjectId, schema.workspaceMemberships.workspaceId],
          set: {
            subjectLabel,
            role: "owner",
            permissions: workspacePermissions,
            updatedAt: new Date(),
          },
        });
    } else if (
      membership.accountId !== account.id ||
      membership.subjectLabel !== subjectLabel ||
      membership.role !== "owner" ||
      !samePermissionSet(membership.permissions, workspacePermissions)
    ) {
      await tx
        .update(schema.workspaceMemberships)
        .set({
          accountId: account.id,
          subjectLabel,
          role: "owner",
          permissions: workspacePermissions,
          updatedAt: new Date(),
        })
        .where(eq(schema.workspaceMemberships.id, membership.id));
    }
    if (
      input.accountExternalSource === "opengeni:local" &&
      input.accountExternalId === "default" &&
      input.subjectId === "dev"
    ) {
      await setRlsContext(tx as unknown as Database, {
        accountId: account.id,
        workspaceId: null,
      });
      await setSubjectRlsContext(tx as unknown as Database, input.subjectId);
      await ensureManagedHumanPersonalWorkspace(tx as unknown as Database, {
        accountId: account.id,
        subjectId: input.subjectId,
      });
    }
    // Access refreshes must retain workspaces created or granted after the
    // default workspace. Restore account-scoped RLS before listing them.
    await setRlsContext(tx as unknown as Database, {
      accountId: workspace.accountId,
      workspaceId: null,
    });
    const memberships = await tx
      .select({
        membership: schema.workspaceMemberships,
        workspace: schema.workspaces,
      })
      .from(schema.workspaceMemberships)
      .innerJoin(
        schema.workspaces,
        eq(schema.workspaceMemberships.workspaceId, schema.workspaces.id),
      )
      .where(
        and(
          eq(schema.workspaceMemberships.subjectId, input.subjectId),
          joinedWorkspaceIsNotPersonal(),
        ),
      )
      .orderBy(desc(schema.workspaces.createdAt));
    return {
      mode: input.accountExternalSource === "opengeni:local" ? "local" : "configured",
      subjectId: input.subjectId,
      ...(input.subjectLabel ? { subjectLabel: input.subjectLabel } : {}),
      accountGrants: [
        {
          accountId: account.id,
          subjectId: input.subjectId,
          ...(input.subjectLabel ? { subjectLabel: input.subjectLabel } : {}),
          role: "owner",
          permissions: input.accountPermissions ?? allAccountPermissions,
          // Same shape as managed grants, so clients show the organization's
          // real name instead of an id fragment.
          metadata: { accountName: account.name },
        },
      ],
      workspaceGrants: memberships.map((row) => ({
        workspaceId: row.workspace.id,
        accountId: row.workspace.accountId,
        subjectId: input.subjectId,
        ...(input.subjectLabel ? { subjectLabel: input.subjectLabel } : {}),
        permissions: normalizeWorkspaceMembershipPermissions(row.membership.permissions),
        ...(input.accountExternalSource === "opengeni:local"
          ? { principalKind: "human_session" as const }
          : input.accountExternalSource === "opengeni:configured"
            ? { principalKind: "configured_key" as const }
            : {}),
      })),
      defaultAccountId: account.id,
      defaultWorkspaceId: workspace.id,
    };
  });
}

export async function ensureManagedAccessForUser(
  db: Database,
  input: {
    userId: string;
    email: string;
    name: string;
    emailVerified?: boolean;
    provisionFallbackOrganization?: boolean;
    bindPendingInvitations?: boolean;
  },
): Promise<AccessContext> {
  return (await ensureManagedAccessForUserWithOrganizationMemberships(db, input)).accessContext;
}

export type ManagedAccessProvisioningResult = {
  accessContext: AccessContext;
  organizationMemberships: ManagedOrganizationMembershipProjection[];
};

async function projectManagedOrganizationAccess(
  db: Database,
  input: {
    subjectId: string;
    subjectLabel: string;
    organizationMemberships: OrganizationMemberType[];
    userId: string;
  },
): Promise<ManagedAccessProvisioningResult> {
  const activeOrganizationMemberships = input.organizationMemberships.flatMap(
    (organizationMembership) =>
      organizationMembership.status === "active" &&
      organizationMembership.personalWorkspaceId !== null
        ? [
            {
              ...organizationMembership,
              status: "active" as const,
              personalWorkspaceId: organizationMembership.personalWorkspaceId,
            },
          ]
        : [],
  );
  if (activeOrganizationMemberships.length === 0) {
    const organizationId = input.organizationMemberships[0]?.organizationId;
    if (organizationId) {
      await setRlsContext(db, { accountId: organizationId, workspaceId: null });
      await assertActiveManagedHumanOrganizationMembership(db, {
        accountId: organizationId,
        subjectId: input.subjectId,
      });
    }
    throw new Error("Inactive managed organization unexpectedly passed active membership");
  }

  const defaultAccountId = activeOrganizationMemberships[0]!.organizationId;
  const finalAccountId = activeOrganizationMemberships.at(-1)!.organizationId;
  // The authority tables below are non-RLS: every join is explicitly limited to
  // the subject and the active organization ids just returned by the canonical
  // membership helper. The default organization's account-scoped privacy row
  // (0918: Personal workspaces off lands people in a shared workspace) rides
  // in the same read under that organization's scope.
  const scoped = sent(setRlsContext(db, { accountId: defaultAccountId, workspaceId: null }));
  const read = db
    .select({
      accountId: schema.managedAccounts.id,
      accountName: schema.managedAccounts.name,
      workspaceId: schema.workspaces.id,
      permissions: schema.workspaceMemberships.permissions,
      defaultPersonalWorkspacesEnabled: sql<boolean | null>`(
        select privacy.personal_workspaces_enabled
        from ${schema.organizationPrivacyPreferences} privacy
        where privacy.account_id = ${defaultAccountId}::uuid
      )`,
      preferredDefaultWorkspaceId: sql<string | null>`(
        select legacy.id from ${schema.workspaces} legacy
        join ${schema.managedAccounts} fallback on fallback.id = legacy.account_id
        where fallback.id = ${defaultAccountId}::uuid
          and fallback.external_source = 'better-auth:user'
          and fallback.external_id = ${input.userId}
          and legacy.external_source = 'better-auth:user'
          and legacy.external_id = ${`${input.userId}:default`}
        limit 1
      )`,
    })
    .from(schema.managedAccounts)
    .leftJoin(
      schema.workspaceMemberships,
      and(
        eq(schema.workspaceMemberships.accountId, schema.managedAccounts.id),
        eq(schema.workspaceMemberships.subjectId, input.subjectId),
        // The Personal grant below comes from the pointer, never a row there.
        membershipOutsidePersonalWorkspace(),
      ),
    )
    .leftJoin(
      schema.workspaces,
      and(
        eq(schema.workspaceMemberships.workspaceId, schema.workspaces.id),
        eq(schema.workspaceMemberships.accountId, schema.workspaces.accountId),
      ),
    )
    .where(
      inArray(
        schema.managedAccounts.id,
        activeOrganizationMemberships.map((row) => row.organizationId),
      ),
    )
    .orderBy(desc(schema.workspaces.createdAt));
  const grants = sent(read);
  // Preserve the final scope of the old per-organization loop.
  const finalScope =
    finalAccountId === defaultAccountId
      ? undefined
      : sent(setRlsContext(db, { accountId: finalAccountId, workspaceId: null }));
  await scoped;
  const rows = await grants;
  await finalScope;
  const defaultPersonalWorkspacesEnabled = rows[0]?.defaultPersonalWorkspacesEnabled ?? true;
  const workspaceGrants: AccessGrant[] = [];
  for (const organizationMembership of activeOrganizationMemberships) {
    workspaceGrants.push(
      ...rows
        .filter(
          (row) =>
            row.accountId === organizationMembership.organizationId && row.workspaceId !== null,
        )
        .map((row) => ({
          workspaceId: row.workspaceId!,
          accountId: row.accountId,
          subjectId: input.subjectId,
          subjectLabel: input.subjectLabel,
          permissions: normalizeWorkspaceMembershipPermissions(row.permissions),
          principalKind: "human_session" as const,
        })),
    );
  }
  for (const organizationMembership of activeOrganizationMemberships) {
    if (
      !workspaceGrants.some(
        (grant) => grant.workspaceId === organizationMembership.personalWorkspaceId,
      )
    ) {
      workspaceGrants.push({
        workspaceId: organizationMembership.personalWorkspaceId,
        accountId: organizationMembership.organizationId,
        subjectId: input.subjectId,
        subjectLabel: input.subjectLabel,
        permissions: managedPersonalWorkspacePermissions,
        principalKind: "human_session",
      });
    }
  }
  const organizationNameById = new Map(rows.map((row) => [row.accountId, row.accountName]));
  const defaultPersonalWorkspaceId = activeOrganizationMemberships[0]!.personalWorkspaceId;
  // Rows are newest first, so the last shared grant is the organization's oldest.
  const defaultSharedWorkspaceId = defaultPersonalWorkspacesEnabled
    ? undefined
    : [...workspaceGrants]
        .reverse()
        .find(
          (grant) =>
            grant.accountId === defaultAccountId &&
            grant.workspaceId !== defaultPersonalWorkspaceId,
        )?.workspaceId;
  const defaultWorkspaceId =
    workspaceGrants.find(
      (grant) =>
        grant.accountId === defaultAccountId &&
        grant.workspaceId === rows[0]?.preferredDefaultWorkspaceId,
    )?.workspaceId ??
    defaultSharedWorkspaceId ??
    defaultPersonalWorkspaceId;
  return {
    accessContext: {
      mode: "managed",
      subjectId: input.subjectId,
      subjectLabel: input.subjectLabel,
      accountGrants: activeOrganizationMemberships.map((organizationMembership) => ({
        accountId: organizationMembership.organizationId,
        subjectId: input.subjectId,
        subjectLabel: input.subjectLabel,
        role: organizationMembership.role,
        permissions: accountPermissionsForOrganizationRole(organizationMembership.role),
        metadata: {
          accountName: organizationNameById.get(organizationMembership.organizationId) ?? null,
        },
      })),
      workspaceGrants,
      defaultAccountId,
      defaultWorkspaceId,
    },
    organizationMemberships: activeOrganizationMemberships.map((organizationMembership) => ({
      id: organizationMembership.id,
      organizationId: organizationMembership.organizationId,
      status: "active" as const,
      personalWorkspaceId: organizationMembership.personalWorkspaceId,
    })),
  };
}

export async function ensureManagedAccessForUserWithOrganizationMemberships(
  db: Database,
  input: {
    userId: string;
    email: string;
    name: string;
    emailVerified?: boolean;
    provisionFallbackOrganization?: boolean;
    bindPendingInvitations?: boolean;
  },
): Promise<ManagedAccessProvisioningResult> {
  const subjectId = `user:${input.userId}`;
  const subjectLabel = accountContactEmail(input.email) || input.name;
  const bindsPendingInvitations =
    input.emailVerified === true && input.bindPendingInvitations !== false;
  const readOrganizationMemberships = (scoped: Database) =>
    sent(
      rawRows<{ result: unknown }>(
        scoped,
        sql`select list_self_organization_memberships(${subjectId}) as result`,
      ),
    );
  // The subject's scope leaves with BEGIN, and the read of the memberships right
  // behind it. An invitation is bound, which writes, only once BEGIN succeeded.
  const enterSubjectScope = async (scoped: Database) => {
    const scope = sent(setSubjectRlsContext(scoped, subjectId));
    const memberships = bindsPendingInvitations ? undefined : readOrganizationMemberships(scoped);
    await scope;
    return await memberships;
  };
  return await transactionStartingWith(db, enterSubjectScope, async (tx, alreadyRead) => {
    if (bindsPendingInvitations) {
      await rawRows(
        tx,
        sql`select bind_pending_organization_invitations_for_verified_email(
          ${subjectId}::text, ${input.email}::text
        )`,
      );
    }
    const [existingOrganizationMembershipResult] =
      alreadyRead ?? (await readOrganizationMemberships(tx));
    const existingOrganizationMemberships = OrganizationMember.array().parse(
      existingOrganizationMembershipResult?.result ?? [],
    );
    if (existingOrganizationMemberships.some((membership) => membership.status === "active")) {
      return await projectManagedOrganizationAccess(tx, {
        subjectId,
        subjectLabel,
        organizationMemberships: existingOrganizationMemberships,
        userId: input.userId,
      });
    }
    if (
      existingOrganizationMemberships.some(
        (membership) => membership.status === "suspended" || membership.status === "revoked",
      )
    ) {
      return {
        accessContext: {
          mode: "managed",
          subjectId,
          subjectLabel,
          accountGrants: [],
          workspaceGrants: [],
          defaultAccountId: null,
          defaultWorkspaceId: null,
        },
        organizationMemberships: [],
      };
    }
    const [pendingInvitationResult] = await rawRows<{ result: boolean }>(
      tx,
      sql`select has_pending_organization_invitation_for_subject(
        ${subjectId}::text
      ) as result`,
    );
    if (pendingInvitationResult?.result === true) {
      return {
        accessContext: {
          mode: "managed",
          subjectId,
          subjectLabel,
          accountGrants: [],
          workspaceGrants: [],
          defaultAccountId: null,
          defaultWorkspaceId: null,
        },
        organizationMemberships: [],
      };
    }
    if (input.provisionFallbackOrganization === false) {
      return {
        accessContext: {
          mode: "managed",
          subjectId,
          subjectLabel,
          accountGrants: [],
          workspaceGrants: [],
          defaultAccountId: null,
          defaultWorkspaceId: null,
        },
        organizationMemberships: [],
      };
    }
    const accountName = input.name || input.email;
    let [account] = await tx
      .select()
      .from(schema.managedAccounts)
      .where(
        and(
          eq(schema.managedAccounts.externalSource, "better-auth:user"),
          eq(schema.managedAccounts.externalId, input.userId),
        ),
      )
      .limit(1);
    if (!account) {
      [account] = await tx
        .insert(schema.managedAccounts)
        .values({
          name: accountName,
          externalSource: "better-auth:user",
          externalId: input.userId,
        })
        .onConflictDoUpdate({
          target: [schema.managedAccounts.externalSource, schema.managedAccounts.externalId],
          // The insert race may converge here, but later access refreshes must
          // never turn one-shot signup intent into an organization rename.
          set: { updatedAt: new Date() },
        })
        .returning();
    }
    if (!account) {
      throw new Error("Failed to ensure managed account");
    }
    await setRlsContext(tx as unknown as Database, {
      accountId: account.id,
      workspaceId: null,
    });
    await setSubjectRlsContext(tx as unknown as Database, subjectId);
    let [defaultWorkspace] = await tx
      .select()
      .from(schema.workspaces)
      .where(
        and(
          eq(schema.workspaces.externalSource, "better-auth:user"),
          eq(schema.workspaces.externalId, `${input.userId}:default`),
          eq(schema.workspaces.accountId, account.id),
        ),
      )
      .limit(1);
    if (!defaultWorkspace) {
      [defaultWorkspace] = await tx
        .insert(schema.workspaces)
        .values({
          accountId: account.id,
          name: "Default workspace",
          slug: "default",
          externalSource: "better-auth:user",
          externalId: `${input.userId}:default`,
        })
        .onConflictDoUpdate({
          target: [
            schema.workspaces.accountId,
            schema.workspaces.externalSource,
            schema.workspaces.externalId,
          ],
          // Preserve a later administrator rename on legacy fallback workspaces.
          set: { updatedAt: new Date() },
        })
        .returning();
    }
    if (!defaultWorkspace) {
      throw new Error("Failed to ensure default workspace");
    }
    await setRlsContext(tx as unknown as Database, {
      accountId: defaultWorkspace.accountId,
      workspaceId: defaultWorkspace.id,
    });
    const [workspaceControl] = await tx
      .select({ workspaceId: schema.workspaceInferenceControls.workspaceId })
      .from(schema.workspaceInferenceControls)
      .where(eq(schema.workspaceInferenceControls.workspaceId, defaultWorkspace.id))
      .limit(1);
    if (!workspaceControl) {
      await tx
        .insert(schema.workspaceInferenceControls)
        .values({
          workspaceId: defaultWorkspace.id,
          accountId: defaultWorkspace.accountId,
        })
        .onConflictDoNothing();
    }
    // The remainder lists every membership in the account, so restore account-
    // scoped RLS after the exact-workspace control-row insert.
    await setRlsContext(tx as unknown as Database, {
      accountId: defaultWorkspace.accountId,
      workspaceId: null,
    });
    const [membership] = await tx
      .select()
      .from(schema.workspaceMemberships)
      .where(
        and(
          eq(schema.workspaceMemberships.workspaceId, defaultWorkspace.id),
          eq(schema.workspaceMemberships.subjectId, subjectId),
        ),
      )
      .limit(1);
    if (!membership) {
      await tx
        .insert(schema.workspaceMemberships)
        .values({
          accountId: account.id,
          workspaceId: defaultWorkspace.id,
          subjectId,
          subjectLabel,
          role: "owner",
          permissions: allWorkspacePermissions,
        })
        .onConflictDoUpdate({
          target: [schema.workspaceMemberships.subjectId, schema.workspaceMemberships.workspaceId],
          set: {
            subjectLabel,
            role: "owner",
            permissions: allWorkspacePermissions,
            updatedAt: new Date(),
          },
        });
    } else if (
      membership.accountId !== account.id ||
      membership.subjectLabel !== subjectLabel ||
      membership.role !== "owner" ||
      !samePermissionSet(membership.permissions, allWorkspacePermissions)
    ) {
      await tx
        .update(schema.workspaceMemberships)
        .set({
          accountId: account.id,
          subjectLabel,
          role: "owner",
          permissions: allWorkspacePermissions,
          updatedAt: new Date(),
        })
        .where(eq(schema.workspaceMemberships.id, membership.id));
    }

    await ensureManagedHumanPersonalWorkspace(tx as unknown as Database, {
      accountId: account.id,
      subjectId,
    });

    // Keep persisted legacy grants first so defaultWorkspaceId and callers that
    // still select the first grant preserve the existing default workspace.
    // The personal grant is derived only after the lifecycle capability returns
    // the exact active membership pointer; no workspace_memberships row is
    // created, so no administrator or secondary principal gains ambient access.
    await setRlsContext(tx as unknown as Database, {
      accountId: account.id,
      workspaceId: null,
    });
    await setSubjectRlsContext(tx as unknown as Database, subjectId);
    const memberships = await tx
      .select({
        membership: schema.workspaceMemberships,
        workspace: schema.workspaces,
      })
      .from(schema.workspaceMemberships)
      .innerJoin(
        schema.workspaces,
        eq(schema.workspaceMemberships.workspaceId, schema.workspaces.id),
      )
      .where(
        and(
          eq(schema.workspaceMemberships.subjectId, subjectId),
          eq(schema.workspaceMemberships.accountId, account.id),
          eq(schema.workspaces.accountId, account.id),
          joinedWorkspaceIsNotPersonal(),
        ),
      )
      .orderBy(desc(schema.workspaces.createdAt));
    const workspaceGrants: AccessGrant[] = memberships.map((row) => ({
      workspaceId: row.workspace.id,
      accountId: row.workspace.accountId,
      subjectId,
      subjectLabel,
      permissions: normalizeWorkspaceMembershipPermissions(row.membership.permissions),
      principalKind: "human_session",
    }));
    const [organizationMembershipResult] = await rawRows<{ result: unknown }>(
      tx,
      sql`select list_self_organization_memberships(${subjectId}) as result`,
    );
    const projectedOrganizationMemberships = OrganizationMember.array().parse(
      organizationMembershipResult?.result ?? [],
    );
    const inactiveOrganizationIds = new Set(
      projectedOrganizationMemberships
        .filter((organizationMembership) => organizationMembership.status !== "active")
        .map((organizationMembership) => organizationMembership.organizationId),
    );
    for (let index = workspaceGrants.length - 1; index >= 0; index -= 1) {
      if (inactiveOrganizationIds.has(workspaceGrants[index]!.accountId)) {
        workspaceGrants.splice(index, 1);
      }
    }
    const activeOrganizationMemberships = projectedOrganizationMemberships.flatMap(
      (organizationMembership) =>
        organizationMembership.status === "active" &&
        organizationMembership.personalWorkspaceId !== null
          ? [
              {
                ...organizationMembership,
                status: "active" as const,
                personalWorkspaceId: organizationMembership.personalWorkspaceId,
              },
            ]
          : [],
    );
    for (const organizationMembership of activeOrganizationMemberships) {
      if (organizationMembership.organizationId === account.id) continue;
      await setRlsContext(tx as unknown as Database, {
        accountId: organizationMembership.organizationId,
        workspaceId: null,
      });
      const persistedOrganizationMemberships = await tx
        .select({
          membership: schema.workspaceMemberships,
          workspace: schema.workspaces,
        })
        .from(schema.workspaceMemberships)
        .innerJoin(
          schema.workspaces,
          eq(schema.workspaceMemberships.workspaceId, schema.workspaces.id),
        )
        .where(
          and(
            eq(schema.workspaceMemberships.subjectId, subjectId),
            eq(schema.workspaceMemberships.accountId, organizationMembership.organizationId),
            eq(schema.workspaces.accountId, organizationMembership.organizationId),
            joinedWorkspaceIsNotPersonal(),
          ),
        )
        .orderBy(desc(schema.workspaces.createdAt));
      for (const row of persistedOrganizationMemberships) {
        if (workspaceGrants.some((grant) => grant.workspaceId === row.workspace.id)) continue;
        workspaceGrants.push({
          workspaceId: row.workspace.id,
          accountId: row.workspace.accountId,
          subjectId,
          subjectLabel,
          permissions: normalizeWorkspaceMembershipPermissions(row.membership.permissions),
          principalKind: "human_session",
        });
      }
    }
    for (const organizationMembership of activeOrganizationMemberships) {
      if (
        !workspaceGrants.some(
          (grant) => grant.workspaceId === organizationMembership.personalWorkspaceId,
        )
      ) {
        workspaceGrants.push({
          workspaceId: organizationMembership.personalWorkspaceId,
          accountId: organizationMembership.organizationId,
          subjectId,
          subjectLabel,
          permissions: managedPersonalWorkspacePermissions,
          principalKind: "human_session",
        });
      }
    }
    const organizationAccounts = await tx
      .select({
        id: schema.managedAccounts.id,
        name: schema.managedAccounts.name,
      })
      .from(schema.managedAccounts)
      .where(
        inArray(
          schema.managedAccounts.id,
          activeOrganizationMemberships.map((activeMembership) => activeMembership.organizationId),
        ),
      );
    const organizationNameById = new Map(
      organizationAccounts.map((organization) => [organization.id, organization.name]),
    );
    return {
      accessContext: {
        mode: "managed",
        subjectId,
        subjectLabel,
        accountGrants: activeOrganizationMemberships.map((organizationMembership) => ({
          accountId: organizationMembership.organizationId,
          subjectId,
          subjectLabel,
          role: organizationMembership.role,
          permissions: accountPermissionsForOrganizationRole(organizationMembership.role),
          metadata: {
            accountName: organizationNameById.get(organizationMembership.organizationId) ?? null,
          },
        })),
        workspaceGrants,
        defaultAccountId: account.id,
        defaultWorkspaceId: defaultWorkspace.id,
      },
      organizationMemberships: activeOrganizationMemberships.map((organizationMembership) => ({
        id: organizationMembership.id,
        organizationId: organizationMembership.organizationId,
        status: "active" as const,
        personalWorkspaceId: organizationMembership.personalWorkspaceId,
      })),
    };
  });
}
