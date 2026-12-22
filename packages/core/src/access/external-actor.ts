import type { AccessContext, AccessGrant, Permission, Workspace } from "@opengeni/contracts";
import {
  ExternalActorAttribution,
  type ExternalActorContinuation,
} from "@opengeni/contracts/external-identities";
import {
  StatedExternalMembershipLastAdminError,
  USER_ISOLATION_WORKSPACE_SOURCE_PREFIX,
  applyStatedExternalWorkspaceMembership,
  ensureExternalWorkspaceMemberOnFirstUse,
  getWorkspace,
  getWorkspaceGrant,
  listWorkspacesForSubject,
  nestedPostgresSqlState,
  requireWorkspace,
  withAccountRls,
  withWorkspaceSubjectRls,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { releaseAdmissionBlocksAfterAccessChange } from "../application/admission-release";
import {
  type AccessDeps,
  type AccessGrantAuthorization,
  externalActorContexts,
} from "./access-context";
import { organizationWorkspaceInScope, requireApiKeyDelegationContext } from "./api-key";
import { isVerifiedDelegatedHumanAuthorization } from "./delegated-human";
import { rethrowExternalWorkspaceOperation } from "./external-membership-refusal";
import { hasPermission } from "./permission-checks";

/**
 * Default permissions for a membership created on an external user's first
 * request. Keep equal to `CONVERSATION_PERMISSIONS` in
 * `packages/sdk/src/tenant-workspaces.ts`: conversation use only, no admin.
 */
export const EXTERNAL_FIRST_USE_MEMBER_PERMISSIONS: readonly Permission[] = [
  "workspace:read",
  "sessions:create",
  "sessions:read",
  "sessions:control",
  "files:upload",
  "files:read",
  "mcp_servers:attach",
];

export function attributionForExternalContext(context: AccessContext): ExternalActorAttribution {
  const external = externalActorContexts.get(context);
  if (!external) throw new Error("Verified external context required");
  return ExternalActorAttribution.parse({
    accountId: external.identity.accountId,
    authenticatingApiKeyId: external.keyId,
    externalIdentityId: external.identity.id,
    externalSubjectId: external.identity.subjectId,
    externalAuthorizationRevision: external.identity.authorizationRevision,
    effectiveSubjectId: context.subjectId,
    actingMode: external.linked ? "linked_native" : "external",
    ...(external.linked
      ? { linkId: external.linked.link.id, linkRevision: external.linked.link.revision }
      : {}),
  });
}

export const verifiedExternalAuthorizations = new WeakMap<
  AccessGrantAuthorization,
  {
    grant: AccessGrant;
    workspaceId: string;
    workspaceSettingsCeiling: boolean;
    identityReference: { externalId: string; source: string };
    attribution: ExternalActorAttribution;
  }
>();

/** Creation audit only, never an authentication or delegation token. Metadata
 * claiming to be external is insufficient; the exact resolver proof is needed. */
export function externalAttributionForAuthorization(
  authorization: AccessGrantAuthorization | undefined,
  grant: AccessGrant,
): ExternalActorAttribution | null {
  if (!authorization || authorization.grant !== grant) return null;
  const verified = verifiedExternalAuthorizations.get(authorization);
  if (
    !verified ||
    verified.grant !== grant ||
    verified.workspaceId !== grant.workspaceId ||
    verified.attribution.accountId !== grant.accountId ||
    verified.attribution.effectiveSubjectId !== grant.subjectId
  )
    return null;
  return structuredClone(verified.attribution);
}

export function externalActorContinuationForAuthorization(
  authorization: AccessGrantAuthorization,
): ExternalActorContinuation | null {
  const actor = externalAttributionForAuthorization(authorization, authorization.grant);
  const verified = verifiedExternalAuthorizations.get(authorization);
  return actor && verified ? { actor, identity: { ...verified.identityReference } } : null;
}

/** Dedicated owning-user proof. External/OAuth admission never sets the native
 * cookie stamp. The resource/session layer still checks the exact owner. */
export function hasVerifiedOwningUserAuthorization(
  authorization: AccessGrantAuthorization,
): boolean {
  if (
    !authorization.contextIntegrity ||
    authorization.authenticatedSubjectId !== authorization.grant.subjectId
  )
    return false;
  return (
    authorization.canonicalManagedHumanSession ||
    externalAttributionForAuthorization(authorization, authorization.grant) !== null ||
    isVerifiedDelegatedHumanAuthorization(authorization)
  );
}

/** null means this is not an authenticated external lane; [] means that lane
 * has no readable inventory. Callers must not fall back from [] to service or
 * bare-subject discovery. */
export async function listExternalActorWorkspaces(
  context: AccessContext,
  deps: AccessDeps,
): Promise<Workspace[] | null> {
  const actor = externalActorContexts.get(context);
  if (!actor) return null;
  if (
    !hasPermission(actor.permissions, "workspace:read") ||
    (actor.linked && !hasPermission(actor.linked.link.permissions, "workspace:read"))
  )
    return [];
  const candidates = await withAccountRls(deps.db, actor.identity.accountId, (tx) =>
    listWorkspacesForSubject(tx, context.subjectId),
  );
  const authorized: Workspace[] = [];
  const personal = await withAccountRls(deps.db, actor.identity.accountId, (tx) =>
    requireWorkspace(tx, actor.linked?.personalWorkspaceId ?? actor.identity.personalWorkspaceId),
  );
  if (
    personal.accountId === actor.identity.accountId &&
    personal.kind === "personal" &&
    actor.permissionMode === "legacy" &&
    organizationWorkspaceInScope(actor.workspaceScope, personal.id)
  )
    authorized.push(personal);
  for (const workspace of candidates) {
    if (workspace.accountId !== actor.identity.accountId || workspace.kind !== "shared") continue;
    if (!organizationWorkspaceInScope(actor.workspaceScope, workspace.id)) continue;
    const grant = await withWorkspaceSubjectRls(deps.db, workspace.id, context.subjectId, (tx) =>
      getWorkspaceGrant(tx, context.subjectId, workspace.id),
    );
    if (grant && hasPermission(grant.permissions, "workspace:read")) authorized.push(workspace);
  }
  return authorized;
}

/**
 * Automatic membership for an organization key acting as an external user
 * (`asUser`): the first request to a shared workspace in the key's own
 * organization creates the user's missing membership with
 * {@link EXTERNAL_FIRST_USE_MEMBER_PERMISSIONS}, then the request continues.
 * It is exactly the authority of explicit `addExternalWorkspaceMember`: the
 * calling key must hold `members:manage` (or legacy `workspace:admin`) plus
 * every default permission, with the workspace in its scope, re-checked live
 * under the organization membership fence together with the identity's own
 * active status. Never for linked native identities, service-initiator
 * requests, or any non-key principal (agent attempts, delegated/bearer user
 * tokens, browser sessions), which never reach the external lane; never for
 * Personal or SDK per-user workspaces; never when the request needs a
 * permission outside the defaults. Never changes an existing membership.
 * Returns true only when a membership now exists; any refusal leaves the
 * ordinary 403 in place.
 */
export async function provisionExternalMemberOnFirstUse(
  deps: AccessDeps,
  context: AccessContext,
  external: NonNullable<ReturnType<typeof externalActorContexts.get>>,
  workspaceId: string,
  permission: Permission | undefined,
): Promise<boolean> {
  if (
    !external.firstUseMembership ||
    external.linked ||
    external.revocationWatermark === null ||
    // A request that would 403 on its own permission anyway creates nothing.
    (permission !== undefined && !EXTERNAL_FIRST_USE_MEMBER_PERMISSIONS.includes(permission)) ||
    context.subjectId !== external.identity.subjectId ||
    !hasPermission(external.permissions, "members:manage", external.permissionMode) ||
    EXTERNAL_FIRST_USE_MEMBER_PERMISSIONS.some(
      (required) => !hasPermission(external.permissions, required, external.permissionMode),
    )
  )
    return false;
  const workspace = await getWorkspace(deps.db, workspaceId);
  if (
    !workspace ||
    workspace.kind !== "shared" ||
    workspace.accountId !== external.identity.accountId ||
    // SDK per-user workspaces stay single-user: the SDK adds their owner.
    workspace.externalSource?.startsWith(USER_ISOLATION_WORKSPACE_SOURCE_PREFIX)
  )
    return false;
  try {
    const outcome = await ensureExternalWorkspaceMemberOnFirstUse(
      deps.db,
      {
        organizationId: external.identity.accountId,
        workspaceId,
        actorSubjectId: `api_key:${external.keyId}`,
      },
      {
        subjectId: external.identity.subjectId,
        identity: { source: external.identity.source, externalId: external.identity.externalId },
        permissions: EXTERNAL_FIRST_USE_MEMBER_PERMISSIONS,
        revocationWatermark: external.revocationWatermark,
      },
    );
    if (outcome === "created") {
      // A returning external member's saved messages may wait for this.
      await releaseAdmissionBlocksAfterAccessChange(
        { db: deps.db },
        { accountId: external.identity.accountId, workspaceId, change: "membership" },
      );
    }
    // Removed after this request authenticated: the removal wins.
    return outcome !== "superseded";
  } catch (error) {
    // A changed/revoked key, narrowed policy or workspace scope keeps the
    // ordinary denial. Anything else is an infrastructure failure.
    if (
      (error as { code?: unknown } | null)?.code === "42501" ||
      nestedPostgresSqlState(error) === "42501"
    )
      return false;
    throw error;
  }
}

/**
 * A stated membership delegates exactly what the external-members endpoints
 * let this key delegate, refused with their errors: the key must manage
 * members, stay inside its custom policy (no legacy admin wildcard from a
 * custom policy, no key management from setup keys), and pass the database's
 * grant ceiling (literal `secrets:read`; a key without `workspace:admin`
 * delegates only permissions it holds literally). Checked on every request
 * that states a membership, whether or not the stored grant already matches.
 */
function requireStatedMembershipCeiling(
  context: AccessContext,
  external: NonNullable<ReturnType<typeof externalActorContexts.get>>,
  permissions: Permission[],
): void {
  const key = external.permissions;
  if (
    !(
      key.includes("members:manage") ||
      (external.permissionMode === "legacy" && key.includes("workspace:admin"))
    )
  )
    throw new HTTPException(403, {
      message: "External membership operation requires an organization service key",
    });
  requireApiKeyDelegationContext(context, permissions);
  if (
    (permissions.includes("secrets:read") && !key.includes("secrets:read")) ||
    (!key.includes("workspace:admin") &&
      permissions.some((permission) => !key.includes(permission)))
  )
    rethrowExternalWorkspaceOperation(
      Object.assign(new Error("external grant exceeds service authority"), { code: "42501" }),
    );
}

/**
 * Apply the membership an app stated on this request to the user's grant in
 * `workspaceId` (see `applyStatedExternalWorkspaceMembership`). The hot path
 * writes nothing: the stored grant this resolution already read is compared
 * first, and a write happens only when it differs (then once per workspace
 * and request). Personal workspaces and workspaces that do not admit members
 * (another organization's, SDK per-user) keep their own grant. Returns true
 * when the stored grant must be read again.
 */
export async function applyStatedMembership(
  deps: AccessDeps,
  context: AccessContext,
  external: NonNullable<ReturnType<typeof externalActorContexts.get>>,
  stated: NonNullable<
    NonNullable<ReturnType<typeof externalActorContexts.get>>["statedMembership"]
  >,
  workspaceId: string,
  personal: boolean,
  stored: AccessGrant | null,
): Promise<boolean> {
  requireStatedMembershipCeiling(context, external, stated.permissions);
  if (personal || context.subjectId !== external.identity.subjectId) return false;
  if (
    stored &&
    stored.permissions.length === stated.permissions.length &&
    stored.permissions.every((permission) => stated.permissions.includes(permission))
  )
    return false;
  let pending = stated.applied.get(workspaceId);
  if (!pending) {
    pending = (async () => {
      const workspace = await getWorkspace(deps.db, workspaceId);
      if (
        !workspace ||
        workspace.kind !== "shared" ||
        workspace.accountId !== external.identity.accountId ||
        workspace.externalSource?.startsWith(USER_ISOLATION_WORKSPACE_SOURCE_PREFIX)
      )
        return;
      try {
        const outcome = await applyStatedExternalWorkspaceMembership(
          deps.db,
          {
            organizationId: external.identity.accountId,
            workspaceId,
            actorSubjectId: `api_key:${external.keyId}`,
          },
          {
            identity: external.identity,
            permissions: stated.permissions,
            revocationWatermark: stated.revocationWatermark,
          },
        );
        if (outcome === "created") {
          // The host stated a membership back: saved messages waiting for it start.
          await releaseAdmissionBlocksAfterAccessChange(
            { db: deps.db },
            { accountId: external.identity.accountId, workspaceId, change: "membership" },
          );
        }
      } catch (error) {
        if (error instanceof StatedExternalMembershipLastAdminError)
          throw new HTTPException(409, { message: error.message, cause: error });
        rethrowExternalWorkspaceOperation(error);
      }
    })();
    stated.applied.set(workspaceId, pending);
  }
  await pending;
  return true;
}
