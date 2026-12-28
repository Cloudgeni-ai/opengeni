import {
  type AccessContext,
  type AccessGrant,
  ORGANIZATION_ADMIN_ONLY_PERMISSIONS,
  ORGANIZATION_KEY_ACCOUNT_PERMISSIONS,
  type Permission,
  WORKSPACE_KEY_ACCOUNT_LITERAL_PERMISSIONS,
} from "@opengeni/contracts";
import {
  accountPermissionsForOrganizationRole,
  listSelfOrganizationMemberships,
} from "@opengeni/db";
import {
  SessionAuthorizationDeniedError,
  requireLiveAgentAttemptAuthorization,
} from "../session-authorization";
import type { AccessDeps, AccessGrantAuthorization } from "./access-context";
import { MissingPermissionRefusal } from "./permission-refusal";

export const verifiedOrganizationServiceAuthorizations = new WeakMap<
  AccessGrantAuthorization,
  AccessGrant
>();

/** Request-local organization service-key proof, not a principal-kind claim. */
export function isVerifiedOrganizationServiceAuthorization(
  authorization: AccessGrantAuthorization,
): boolean {
  return (
    verifiedOrganizationServiceAuthorizations.has(authorization) &&
    verifiedOrganizationServiceAuthorizations.get(authorization) === authorization.grant
  );
}

/**
 * Organization powers: what an agent's token exercises only as far as the
 * person who started its turn holds them in the organization.
 */
export const agentOrganizationPowers = new Set<Permission>([
  ...ORGANIZATION_KEY_ACCOUNT_PERMISSIONS,
  ...ORGANIZATION_ADMIN_ONLY_PERMISSIONS,
]);

/**
 * The same, in the agent's workspace grant: the organization-only ones, which
 * mean nothing for a workspace. `api_keys:manage`, `members:manage` and
 * `usage_allowances:manage` stay there, where they mean the workspace's own
 * keys and members, which a Workspace admin gives (no usage-allowance route
 * accepts an agent).
 */
export const agentWorkspaceOrganizationPowers = new Set<Permission>(
  WORKSPACE_KEY_ACCOUNT_LITERAL_PERMISSIONS,
);

/**
 * What the one who started an agent's turn holds in the organization right
 * now: only a person (including the one a scheduled run acts for) counts.
 * Turns a key starts record it as a `service` initiator, the same shape as a
 * service name a key caller merely asserts, so neither is read as an identity
 * and such a turn holds nothing; so does a token without a live turn, a stale
 * attempt, or a person who isn't an active member.
 */
export async function agentTurnInitiatorOrganizationPermissions(
  deps: AccessDeps,
  grant: AccessGrant,
): Promise<readonly Permission[]> {
  const sessionId = grant.metadata?.["sessionId"];
  if (typeof sessionId !== "string") return [];
  let subjectId: string | null;
  try {
    const actor = await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId);
    // Already `initiator.subjectId` only for `kind: "subject"` initiators.
    subjectId = actor.initiatingHumanSubjectId;
  } catch (error) {
    // Only a finished or replaced turn holds nothing; a failed read surfaces.
    if (error instanceof SessionAuthorizationDeniedError) return [];
    throw error;
  }
  if (!subjectId) return [];
  if (subjectId.startsWith("user:")) {
    const membership = (await listSelfOrganizationMemberships(deps.db, subjectId)).find(
      (candidate) => candidate.organizationId === grant.accountId && candidate.status === "active",
    );
    return membership ? accountPermissionsForOrganizationRole(membership.role) : [];
  }
  return [];
}

/** Organization powers an agent token carried that its turn's initiator lacks. */
export const agentWithheldOrganizationPowers = new WeakMap<
  AccessContext,
  ReadonlySet<Permission>
>();

/**
 * The refusal for an organization permission `context` lacks. When an agent
 * token carried it (or `account:admin`) and its turn's initiator doesn't hold
 * it, the message says so, since the agent's chat still lists it.
 */
export function organizationPermissionRefusal(
  context: AccessContext,
  permission: Permission,
): MissingPermissionRefusal {
  const withheld = agentWithheldOrganizationPowers.get(context);
  return withheld?.has(permission) || withheld?.has("account:admin")
    ? new MissingPermissionRefusal(permission, {
        message: `This agent can't use ${permission} in the organization: whoever started its turn doesn't hold it there, or the turn has ended.`,
      })
    : new MissingPermissionRefusal(permission);
}
