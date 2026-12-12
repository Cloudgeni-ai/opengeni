import { ExternalActorContinuation } from "@opengeni/contracts/external-identities";
import type { Permission } from "@opengeni/contracts";
import {
  readLiveExternalIdentity,
  resolveExternalIdentityLink,
  getWorkspaceGrant,
  lockActiveExternalOrganizationKeyAuthority,
  getOrganizationApiKey,
  requireWorkspace,
  lockExternalWorkspaceMembershipLifecycleInMode,
  managedPersonalWorkspacePermissions,
  nestedPostgresSqlState,
  withWorkspaceSubjectRls,
  type Database,
  type MembershipFenceMode,
} from "@opengeni/db";
import {
  hasPermission,
  organizationWorkspaceInScope,
  externalActorContinuationForAuthorization,
  type AccessGrantAuthorization,
} from "../access";
import { HTTPException } from "hono/http-exception";

/** Capture verified request authority before asynchronous preflight. Invoke
 * inside the canonical mutation transaction after its lifecycle locks, so a
 * revoked key/generation rolls the write back without changing lock order.
 * `membershipFence` is how the recheck holds the organization-membership
 * fence: exclusive by default; "shared" only for a transaction that already
 * holds it shared and never asks for it exclusively. */
export function externalContinuationCommitAuthorizer(
  authorization: AccessGrantAuthorization | undefined,
  options: { membershipFence?: MembershipFenceMode } = {},
): ((tx: Database) => Promise<void>) | undefined {
  const continuation = authorization
    ? externalActorContinuationForAuthorization(authorization)
    : null;
  if (!continuation || !authorization) return undefined;
  const scope = {
    accountId: authorization.grant.accountId,
    workspaceId: authorization.grant.workspaceId,
    subjectId: authorization.grant.subjectId,
  };
  const permissions = [...authorization.grant.permissions];
  return async (tx) => {
    try {
      await requireExternalContinuationAuthority(tx, continuation, scope, permissions, options);
    } catch (error) {
      const denied =
        nestedPostgresSqlState(error) === "42501" ||
        (error instanceof Error && error.message === "External continuation authority unavailable");
      throw new HTTPException(denied ? 403 : 503, {
        message: denied ? "external authority changed" : "external authority is unavailable",
        cause: error,
      });
    }
  };
}

/** Caller verifies/decrypts its server-minted continuation before invoking.
 * An open transaction retains lifecycle/key/identity locks through persistence.
 * Historical creator audit alone must never enter this path as a credential. */
export async function requireExternalContinuationAuthority(
  tx: Database,
  raw: unknown,
  scope: { accountId: string; workspaceId: string; subjectId: string },
  permission: Permission | readonly Permission[],
  options: { membershipFence?: MembershipFenceMode } = {},
): Promise<void> {
  const { actor, identity: reference } = ExternalActorContinuation.parse(raw);
  const required = typeof permission === "string" ? [permission] : [...permission];
  const membershipFence = options.membershipFence ?? "exclusive";
  const deny = () => {
    throw new Error("External continuation authority unavailable");
  };
  if (actor.accountId !== scope.accountId || actor.effectiveSubjectId !== scope.subjectId) deny();
  await lockExternalWorkspaceMembershipLifecycleInMode(tx, scope.accountId, membershipFence);
  const authority = await lockActiveExternalOrganizationKeyAuthority(
    tx,
    scope.accountId,
    actor.authenticatingApiKeyId,
  );
  const key = authority
    ? await getOrganizationApiKey(tx, scope.accountId, actor.authenticatingApiKeyId)
    : null;
  if (
    !authority ||
    !key ||
    !organizationWorkspaceInScope(key.workspaceScope ?? { kind: "all" }, scope.workspaceId) ||
    required.some((value) => !hasPermission(authority.permissions, value, authority.permissionMode))
  )
    deny();
  if (
    key?.permissionMode === "explicit" &&
    (await requireWorkspace(tx, scope.workspaceId)).kind !== "shared"
  )
    deny();
  const identity = await readLiveExternalIdentity(
    tx,
    { accountId: scope.accountId, ...reference },
    membershipFence,
  );
  if (
    !identity ||
    identity.id !== actor.externalIdentityId ||
    identity.subjectId !== actor.externalSubjectId ||
    identity.authorizationRevision !== actor.externalAuthorizationRevision
  )
    return deny();
  const linked =
    actor.actingMode === "linked_native"
      ? await resolveExternalIdentityLink(
          tx,
          {
            identity,
            linkId: actor.linkId!,
            expectedRevision: actor.linkRevision!,
          },
          { membershipFence },
        )
      : null;
  if (
    actor.actingMode === "linked_native" &&
    (!linked ||
      linked.link.nativeSubjectId !== scope.subjectId ||
      required.some((value) => !hasPermission(linked.link.permissions, value)))
  )
    deny();
  if (actor.actingMode === "external" && scope.subjectId !== identity.subjectId) deny();
  const grant =
    scope.workspaceId === (linked?.personalWorkspaceId ?? identity.personalWorkspaceId)
      ? {
          accountId: identity.accountId,
          permissions: managedPersonalWorkspacePermissions,
        }
      : await withWorkspaceSubjectRls(tx, scope.workspaceId, scope.subjectId, (db) =>
          getWorkspaceGrant(db, scope.subjectId, scope.workspaceId),
        );
  if (
    !grant ||
    grant.accountId !== scope.accountId ||
    required.some((value) => !hasPermission(grant.permissions, value))
  )
    deny();
}
