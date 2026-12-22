import {
  ListWorkspaceMemberCandidatesResponse,
  type Permission,
  type Workspace,
  type WorkspaceMember,
  WorkspaceMember as WorkspaceMemberContract,
  type WorkspaceMemberCandidate,
  grantManagesWorkspaceMembers,
} from "@opengeni/contracts";
import { asc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  setSubjectRlsContext,
  withRlsContext,
  withWorkspaceSubjectRls,
} from "../database";
import { grantWorkspaceAccess } from "../workspace-membership-access";
import { normalizeWorkspaceMembershipPermissions } from "../workspace-membership-permissions";
import { updateWorkspace, updateWorkspaceSettings } from "./settings";

export class WorkspaceMemberManagementError extends Error {
  constructor(
    readonly code:
      | "WORKSPACE_MEMBER_ALREADY_EXISTS"
      | "WORKSPACE_MEMBER_NOT_FOUND"
      | "WORKSPACE_MEMBER_SELF_UPDATE"
      | "WORKSPACE_MEMBER_LAST_ADMIN",
  ) {
    super(code);
    this.name = "WorkspaceMemberManagementError";
  }
}

/**
 * Add or update one human workspace member under the same organization fence
 * used by suspension, offboarding, organization-level grants, and removals.
 * The SECURITY DEFINER candidate check runs after the fence is held, so a
 * concurrent lifecycle transition cannot invalidate authority between the
 * check and the membership write.
 *
 * Changing your own grant is refused unless `selfAsOrganizationAdministrator`
 * is set and the actor is, under that same fence, an active owner or admin of
 * the organization (`changesOwnWorkspaceAccess`). The last member who manages
 * people stays one either way.
 */
export async function upsertWorkspaceMemberAsWorkspaceManager(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    actorSubjectId: string;
    targetSubjectId: string;
    mode: "add" | "update";
    selfAsOrganizationAdministrator?: boolean;
    subjectLabel?: string;
    role: string;
    permissions: Permission[];
  },
): Promise<void> {
  await db.transaction(async (txRaw) => {
    const tx = txRaw as unknown as Database;
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(
        ${`organization-membership:${input.accountId}`}, 0
      ))`,
    );
    await assertWorkspaceMemberManagementCandidate(tx, input);
    if (input.targetSubjectId === input.actorSubjectId) {
      if (input.mode !== "update" || !input.selfAsOrganizationAdministrator) {
        throw new WorkspaceMemberManagementError("WORKSPACE_MEMBER_SELF_UPDATE");
      }
      // Re-derives the organization role under the fence held above (42501
      // when it was lost in the meantime).
      await withOrganizationSharedWorkspaceAdministration(
        tx,
        {
          organizationId: input.accountId,
          workspaceId: input.workspaceId,
          actorSubjectId: input.actorSubjectId,
        },
        async () => undefined,
      );
    }
    if (!input.targetSubjectId.startsWith("user:")) {
      throw new WorkspaceMemberManagementError("WORKSPACE_MEMBER_NOT_FOUND");
    }

    const roster = await tx
      .select({
        subjectId: schema.workspaceMemberships.subjectId,
        permissions: schema.workspaceMemberships.permissions,
      })
      .from(schema.workspaceMemberships)
      .where(eq(schema.workspaceMemberships.workspaceId, input.workspaceId))
      .orderBy(asc(schema.workspaceMemberships.id))
      .for("update");
    const target = roster.find((member) => member.subjectId === input.targetSubjectId);
    if (input.mode === "add" && target) {
      throw new WorkspaceMemberManagementError("WORKSPACE_MEMBER_ALREADY_EXISTS");
    }
    if (input.mode === "update" && !target) {
      throw new WorkspaceMemberManagementError("WORKSPACE_MEMBER_NOT_FOUND");
    }
    const administers = (permissions: unknown): boolean =>
      grantManagesWorkspaceMembers(normalizeWorkspaceMembershipPermissions(permissions));
    if (
      target &&
      administers(target.permissions) &&
      !administers(input.permissions) &&
      !roster.some(
        (member) => member.subjectId !== input.targetSubjectId && administers(member.permissions),
      )
    ) {
      throw new WorkspaceMemberManagementError("WORKSPACE_MEMBER_LAST_ADMIN");
    }

    await grantWorkspaceAccess(tx, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      subjectId: input.targetSubjectId,
      ...(input.subjectLabel !== undefined ? { subjectLabel: input.subjectLabel } : {}),
      role: input.role,
      permissions: input.permissions,
    });
  });
}

/** Prove workspace-scoped management and same-organization active membership. */
export async function assertWorkspaceMemberManagementCandidate(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    actorSubjectId: string;
    targetSubjectId: string;
  },
): Promise<void> {
  await withWorkspaceSubjectRls(db, input.workspaceId, input.actorSubjectId, async (scopedDb) => {
    await scopedDb.execute(sql`select assert_workspace_member_management_candidate(
        ${input.accountId}::uuid,
        ${input.workspaceId}::uuid,
        ${input.actorSubjectId},
        ${input.targetSubjectId}
      )`);
  });
}

/** List active same-organization humans who do not already have workspace access. */
export async function listWorkspaceMemberManagementCandidates(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    actorSubjectId: string;
  },
): Promise<WorkspaceMemberCandidate[]> {
  return await withWorkspaceSubjectRls(
    db,
    input.workspaceId,
    input.actorSubjectId,
    async (scopedDb) => {
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select list_workspace_member_management_candidates(
          ${input.accountId}::uuid,
          ${input.workspaceId}::uuid,
          ${input.actorSubjectId}
        ) as result`,
      );
      return ListWorkspaceMemberCandidatesResponse.parse({
        members: row?.result ?? [],
      }).members;
    },
  );
}

async function withOrganizationSharedWorkspaceAdministration<T>(
  db: Database,
  input: {
    organizationId: string;
    workspaceId: string;
    actorSubjectId: string;
  },
  operation: (scopedDb: Database) => Promise<T>,
): Promise<T> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      await scopedDb.execute(sql`select assert_organization_shared_workspace_administrator(
        ${input.organizationId}::uuid,
        ${input.workspaceId}::uuid,
        ${input.actorSubjectId}
      )`);
      return await operation(scopedDb);
    },
  );
}

/**
 * Organization control-plane metadata update for one shared workspace. This
 * capability never creates a workspace membership or an operational grant for
 * the actor; the database excludes every Personal workspace before mutation.
 */
export async function updateOrganizationSharedWorkspace(
  db: Database,
  input: {
    organizationId: string;
    workspaceId: string;
    actorSubjectId: string;
    name?: string;
    slug?: string | null;
    agentInstructions?: string | null;
  },
): Promise<Workspace> {
  return await withOrganizationSharedWorkspaceAdministration(
    db,
    input,
    async (scopedDb) =>
      await updateWorkspace(scopedDb, input.workspaceId, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.slug !== undefined ? { slug: input.slug } : {}),
        ...(input.agentInstructions !== undefined
          ? { agentInstructions: input.agentInstructions }
          : {}),
      }),
  );
}

/** Same authority as metadata administration, preserving the canonical
 * workspace-settings merge and inference-control lock path. */
export async function updateOrganizationSharedWorkspaceSettings(
  db: Database,
  input: {
    organizationId: string;
    workspaceId: string;
    actorSubjectId: string;
    patch: Record<string, unknown>;
  },
): Promise<Workspace> {
  return await withOrganizationSharedWorkspaceAdministration(
    db,
    input,
    async (scopedDb) => await updateWorkspaceSettings(scopedDb, input.workspaceId, input.patch),
  );
}

/** Assign or update one active organization member in one shared workspace. */
export async function upsertOrganizationSharedWorkspaceMember(
  db: Database,
  input: {
    organizationId: string;
    workspaceId: string;
    actorSubjectId: string;
    targetOrganizationMembershipId: string;
    subjectLabel?: string | null;
    role?: string;
    permissions: Permission[];
    requireExisting: boolean;
  },
): Promise<WorkspaceMember> {
  return await withRlsContext(
    db,
    { accountId: input.organizationId, workspaceId: null },
    async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, input.actorSubjectId);
      const [row] = await rawRows<{ result: unknown }>(
        scopedDb,
        sql`select upsert_organization_shared_workspace_member(
          ${input.organizationId}::uuid,
          ${input.workspaceId}::uuid,
          ${input.actorSubjectId},
          ${input.targetOrganizationMembershipId}::uuid,
          ${input.subjectLabel ?? null},
          ${input.role ?? null},
          ${JSON.stringify(input.permissions)}::jsonb,
          ${input.requireExisting}
        ) as result`,
      );
      return WorkspaceMemberContract.parse(row?.result);
    },
  );
}
