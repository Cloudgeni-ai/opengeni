import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { UpdateExternalIdentityMembershipRequest } from "@opengeni/contracts/external-identities";
import { updateOrganizationMember } from "@opengeni/db";
import {
  accountScopedApiKeyWorkspaceAuthority,
  requireAccessContext,
  type AccessDeps,
} from "../access";
import { requireReachWithinLimit } from "../access/workspace-limit";
import { releaseMembershipBlocksInOrganization } from "./admission-release";

/** Host service administration is separate from asUser and native-cookie
 * administration. The database rechecks the live key and exact external target
 * under the canonical organization lifecycle fences, including receipt replay. */
export async function updateExternalIdentityMembershipForRequest(
  context: Context,
  deps: AccessDeps,
  organizationId: string,
  membershipId: string,
  input: unknown,
) {
  const access = await requireAccessContext(context, deps);
  const service = accountScopedApiKeyWorkspaceAuthority(access);
  // The workspace projection deliberately excludes account:admin. Its opaque
  // proof establishes service provenance; the exact account grant supplies
  // this account-level permission, independently rechecked by the database.
  const account = access.accountGrants.find(
    (grant) => grant.accountId === organizationId && grant.subjectId === access.subjectId,
  );
  if (
    !service ||
    service.accountId !== organizationId ||
    !account?.permissions.includes("account:admin")
  ) {
    throw new HTTPException(403, {
      message: "external identity administration requires an organization service key",
    });
  }
  // Their membership covers the whole organization, not one workspace.
  requireReachWithinLimit(service.workspaceScope, null, "Organization membership");
  const parsed = UpdateExternalIdentityMembershipRequest.safeParse(input);
  if (!parsed.success)
    throw new HTTPException(422, { message: "invalid external identity transition" });
  const member = await updateOrganizationMember(deps.db, {
    organizationId,
    membershipId,
    actorSubjectId: access.subjectId,
    operationId: parsed.data.operationId,
    transition: parsed.data,
  });
  if (parsed.data.kind === "reactivate") {
    // Reactivated by the host: their saved messages start by themselves.
    await releaseMembershipBlocksInOrganization(
      { db: deps.db },
      { accountId: organizationId, personalWorkspaceId: member.personalWorkspaceId },
    );
  }
  return member;
}
