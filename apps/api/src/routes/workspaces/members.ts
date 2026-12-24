import {
  AddWorkspaceMemberRequest,
  ListWorkspaceMemberCandidatesResponse,
  ListWorkspaceMembersResponse,
  UpdateWorkspaceMemberRequest,
  WorkspaceMember,
  type WorkspaceMember as WorkspaceMemberValue,
  type WorkspaceMemberCandidate,
} from "@opengeni/contracts";
import { accountContactEmail } from "@opengeni/contracts/passkey-only-account";
import {
  type ApiRouteDeps,
  assertWorkspaceMemberRemovable,
  assertWorkspaceMemberUpdateAllowed,
  releaseAdmissionBlocksAfterAccessChange,
  requestChangesOwnWorkspaceAccess,
  requireAccessContext,
  requireApiKeyDelegationContext,
  requireExplicitPermissionDelegation,
  requireWorkspaceMemberManagementAuthority,
} from "@opengeni/core";
import {
  getManagedUserProfilesByIds,
  listWorkspaceMemberManagementCandidates,
  listWorkspaceMembers,
  nestedPostgresSqlState,
  normalizeWorkspaceMembershipPermissions,
  removeWorkspaceMember,
  upsertWorkspaceMemberAsWorkspaceManager,
} from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { parseRequestJson } from "../../http/request-body";

type WorkspaceMemberProjectionInput = Omit<WorkspaceMemberValue, "permissions"> & {
  permissions: unknown;
};

/**
 * Keep the roster readable across stored-permission contract changes. Unknown
 * values are never re-authorized: they are omitted from the public projection,
 * while every currently recognized permission is preserved in stored order.
 */
export function workspaceMembersResponse(members: readonly WorkspaceMemberProjectionInput[]) {
  return ListWorkspaceMembersResponse.parse({
    members: members.map((member) => ({
      ...member,
      permissions: normalizeWorkspaceMembershipPermissions(member.permissions),
    })),
  });
}

export function registerWorkspaceMemberRoutes(app: Hono, deps: ApiRouteDeps): void {
  // --- Members ("People with access") ---------------------------------------

  app.get("/v1/workspaces/:workspaceId/members", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireWorkspaceMemberManagementAuthority(c, deps, workspaceId, "workspace:read");
    const members = await listWorkspacePeople(deps, workspaceId);
    return c.json(workspaceMembersResponse(members));
  });

  app.get("/v1/workspaces/:workspaceId/member-candidates", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const { grant } = await requireWorkspaceMemberManagementAuthority(
      c,
      deps,
      workspaceId,
      "members:manage",
    );
    try {
      return c.json(
        ListWorkspaceMemberCandidatesResponse.parse({
          members: await listWorkspaceMemberManagementCandidates(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            actorSubjectId: grant.subjectId,
          }),
        }),
      );
    } catch (error) {
      rethrowWorkspaceMemberCandidateError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/members", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const { grant } = await requireWorkspaceMemberManagementAuthority(
      c,
      deps,
      workspaceId,
      "members:manage",
    );
    const payload = await parseRequestJson(c, AddWorkspaceMemberRequest);
    requireApiKeyDelegationContext(await requireAccessContext(c, deps), payload.permissions);
    requireExplicitPermissionDelegation(grant, payload.permissions);
    let candidates: WorkspaceMemberCandidate[];
    try {
      candidates = await listWorkspaceMemberManagementCandidates(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        actorSubjectId: grant.subjectId,
      });
    } catch (error) {
      rethrowWorkspaceMemberCandidateError(error);
    }
    const candidate = candidates.find(
      (entry) => entry.organizationMembershipId === payload.organizationMembershipId,
    );
    if (!candidate) {
      throw new HTTPException(404, {
        message: "this organization member is not available to add",
      });
    }
    const subjectId = candidate.subjectId;
    const existing = await listWorkspaceMembers(deps.db, workspaceId);
    if (existing.some((member) => member.subjectId === subjectId)) {
      throw new HTTPException(409, {
        message: "this person already has access to the workspace",
      });
    }
    try {
      await upsertWorkspaceMemberAsWorkspaceManager(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        actorSubjectId: grant.subjectId,
        targetSubjectId: subjectId,
        mode: "add",
        subjectLabel: candidate.name?.trim() || accountContactEmail(candidate.email) || subjectId,
        role: payload.role ?? "member",
        permissions: payload.permissions,
      });
    } catch (error) {
      rethrowWorkspaceMemberCandidateError(error);
    }
    // Restored access lets that person's saved messages start by themselves.
    await releaseAdmissionBlocksAfterAccessChange(
      {
        db: deps.db,
        requestSessionWorkflowWakeDispatch: () =>
          deps.workflowClient.requestSessionWorkflowWakeDispatch(),
      },
      { accountId: grant.accountId, workspaceId, change: "membership" },
    );
    const members = await listWorkspacePeople(deps, workspaceId);
    const member = members.find((addedMember) => addedMember.subjectId === subjectId);
    if (!member) {
      throw new HTTPException(500, { message: "failed to add member" });
    }
    return c.json(WorkspaceMember.parse(member), 201);
  });

  app.patch("/v1/workspaces/:workspaceId/members/:subjectId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const { grant } = await requireWorkspaceMemberManagementAuthority(
      c,
      deps,
      workspaceId,
      "members:manage",
    );
    const subjectId = decodeURIComponent(c.req.param("subjectId"));
    const payload = await parseRequestJson(c, UpdateWorkspaceMemberRequest);
    requireApiKeyDelegationContext(await requireAccessContext(c, deps), payload.permissions);
    requireExplicitPermissionDelegation(grant, payload.permissions);
    const existing = await listWorkspacePeople(deps, workspaceId);
    const current = existing.find((member) => member.subjectId === subjectId);
    if (!current) {
      throw new HTTPException(404, { message: "member not found" });
    }
    // An organization owner or admin changes their own grant like anyone
    // else's: their organization role keeps them in control.
    const changesOwnAccess =
      subjectId === grant.subjectId &&
      (await requestChangesOwnWorkspaceAccess(c, deps, workspaceId));
    assertWorkspaceMemberUpdateAllowed({
      members: existing,
      subjectId,
      callerSubjectId: grant.subjectId,
      nextPermissions: payload.permissions,
      callerChangesOwnAccess: changesOwnAccess,
    });
    try {
      await upsertWorkspaceMemberAsWorkspaceManager(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        actorSubjectId: grant.subjectId,
        targetSubjectId: subjectId,
        mode: "update",
        ...(changesOwnAccess ? { selfAsOrganizationAdministrator: true } : {}),
        ...(current.subjectLabel ? { subjectLabel: current.subjectLabel } : {}),
        role: payload.role ?? current.role,
        permissions: payload.permissions,
      });
    } catch (error) {
      rethrowWorkspaceMemberCandidateError(error);
    }
    // Restored access lets that person's saved messages start by themselves.
    await releaseAdmissionBlocksAfterAccessChange(
      {
        db: deps.db,
        requestSessionWorkflowWakeDispatch: () =>
          deps.workflowClient.requestSessionWorkflowWakeDispatch(),
      },
      { accountId: grant.accountId, workspaceId, change: "membership" },
    );
    const members = await listWorkspacePeople(deps, workspaceId);
    const member = members.find((candidate) => candidate.subjectId === subjectId);
    if (!member) {
      throw new HTTPException(500, { message: "failed to update member" });
    }
    return c.json(WorkspaceMember.parse(member));
  });

  app.delete("/v1/workspaces/:workspaceId/members/:subjectId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const { grant, organizationAdministrator } = await requireWorkspaceMemberManagementAuthority(
      c,
      deps,
      workspaceId,
      "members:manage",
    );
    const subjectId = decodeURIComponent(c.req.param("subjectId"));
    const members = await listWorkspaceMembers(deps.db, workspaceId);
    // Never remove yourself, and never remove the last administering member.
    // The fenced removal command re-enforces both guards fail-closed.
    assertWorkspaceMemberRemovable({
      members,
      subjectId,
      callerSubjectId: grant.subjectId,
    });
    await removeWorkspaceMember(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      actorSubjectId: grant.subjectId,
      targetSubjectId: subjectId,
      // An organization owner/admin acting without their own workspace grant
      // proves that authority through the organization capability instead.
      ...(organizationAdministrator
        ? { requireOrganizationSharedWorkspaceAdministration: true }
        : {}),
    });
    return c.body(null, 204);
  });
}

async function listWorkspacePeople(
  deps: ApiRouteDeps,
  workspaceId: string,
): Promise<WorkspaceMemberValue[]> {
  const members = await listWorkspaceMembers(deps.db, workspaceId);
  const userIds = members.flatMap((member) =>
    member.subjectId.startsWith("user:") ? [member.subjectId.slice("user:".length)] : [],
  );
  const profiles = await getManagedUserProfilesByIds(deps.db, userIds);
  const profileBySubject = new Map(
    profiles.map((profile) => [`user:${profile.id}`, profile.name?.trim() || profile.email]),
  );
  return members.map((member) => ({
    ...member,
    subjectLabel: profileBySubject.get(member.subjectId) ?? member.subjectLabel,
  }));
}

function rethrowWorkspaceMemberCandidateError(error: unknown): never {
  const managementCode =
    error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (managementCode === "WORKSPACE_MEMBER_ALREADY_EXISTS") {
    throw new HTTPException(409, {
      message: "this person already has access to the workspace",
    });
  }
  if (managementCode === "WORKSPACE_MEMBER_NOT_FOUND") {
    throw new HTTPException(404, { message: "member not found" });
  }
  if (managementCode === "WORKSPACE_MEMBER_SELF_UPDATE") {
    throw new HTTPException(409, {
      message: "you cannot change your own workspace access",
    });
  }
  if (managementCode === "WORKSPACE_MEMBER_LAST_ADMIN") {
    throw new HTTPException(409, {
      message: "the workspace must keep at least one administrator",
    });
  }
  const sqlState = nestedPostgresSqlState(error);
  if (sqlState === "P0002") {
    throw new HTTPException(404, { message: "workspace not found" });
  }
  if (sqlState === "42501") {
    throw new HTTPException(403, {
      message: "workspace member management is not allowed",
    });
  }
  if (sqlState === "54000") {
    throw new HTTPException(409, {
      message: "this organization has too many members to show here",
    });
  }
  throw error;
}
