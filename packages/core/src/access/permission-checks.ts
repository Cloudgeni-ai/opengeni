import {
  type AccessGrant,
  type Permission,
  WORKSPACE_KEY_ACCOUNT_LITERAL_PERMISSIONS,
  normalizePermission,
  organizationAccessPresetPermissions,
} from "@opengeni/contracts";
import {
  includedByBroaderPermission,
  permissionSetCovers,
} from "@opengeni/contracts/personal-integration-setup";
import { HTTPException } from "hono/http-exception";
import {
  type AccessGrantAuthorization,
  accountScopedApiKeyWorkspaceExcludedPermissions,
  explicitPermissionSets,
  turnPersonLimits,
} from "./access-context";
import { MissingPermissionRefusal, turnPersonRefusalMessage } from "./permission-refusal";

export function explicitPermissions(permissions: Permission[]): Permission[] {
  explicitPermissionSets.add(permissions);
  return permissions;
}

/** Downstream legacy credentials cannot encode a partially selected admin. */
export function requireExplicitPermissionDelegation(
  grant: Pick<AccessGrant, "permissions" | "permissionMode">,
  requested: Permission[],
): void {
  if (grant.permissionMode === "explicit") {
    requirePermissionsWithinCeiling(grant.permissions, requested);
  }
  if (
    grant.permissionMode === "explicit" &&
    requested.includes("workspace:admin") &&
    organizationAccessPresetPermissions("full").some(
      (permission) =>
        !accountScopedApiKeyWorkspaceExcludedPermissions.has(permission) &&
        !ceilingCovers(grant.permissions, permission),
    )
  ) {
    throw new HTTPException(403, {
      message: "cannot delegate a legacy workspace-admin wildcard from a custom policy",
    });
  }
}

/**
 * Organization powers a chat's agent gains. The agent's token reads its
 * permissions as an organization grant too, so whoever gives one must hold it
 * in their own organization grant (or `account:admin`), the rule for
 * workspace keys: a Workspace admin role never covers them. Callers pass only
 * what the chat gains: what it, or a child's parent, already holds literally
 * was checked when it was given. Without a matching authorization nothing is
 * held, so such a caller gives none.
 */
export function requireAgentOrganizationPermissionsHeld(
  authorization: AccessGrantAuthorization | undefined,
  grant: AccessGrant,
  permissions: readonly Permission[],
): void {
  const accountGrant =
    authorization?.grant.workspaceId === grant.workspaceId &&
    authorization.grant.subjectId === grant.subjectId &&
    authorization.accountGrant?.accountId === grant.accountId
      ? authorization.accountGrant
      : null;
  const missing = permissions.filter(
    (permission) =>
      WORKSPACE_KEY_ACCOUNT_LITERAL_PERMISSIONS.includes(permission) &&
      !hasLiteralPermission(accountGrant?.permissions ?? [], permission) &&
      !hasLiteralPermission(accountGrant?.permissions ?? [], "account:admin"),
  );
  if (missing.length > 0)
    throw new HTTPException(403, {
      message: `cannot give an agent organization permissions you don't hold in the organization yourself: ${missing.join(", ")}`,
    });
}

export function requirePermission(grant: AccessGrant, permission: Permission): void {
  if (grant.permissionMode === "explicit") explicitPermissions(grant.permissions);
  if (!hasPermission(grant.permissions, permission)) {
    throw missingGrantPermission(grant, permission);
  }
}

/**
 * Whether the agent's own credential holds this permission and only the limit
 * of the person its turn works for withholds it (`limitGrantToTurnPerson`).
 */
export function withheldFromTurnPerson(grant: AccessGrant, permission: Permission): boolean {
  const own = turnPersonLimits.get(grant)?.own;
  return (
    own !== undefined &&
    hasPermission(own, permission, grant.permissionMode) &&
    !hasPermission(grant.permissions, permission, grant.permissionMode)
  );
}

/**
 * What an agent reads when the limit of its turn's person withholds this
 * permission (`withheldFromTurnPerson`).
 */
export function turnPersonRefusalFor(grant: AccessGrant, permission: Permission): string {
  return turnPersonRefusalMessage(permission, turnPersonLimits.get(grant)?.person.left ?? false);
}

function missingGrantPermission(
  grant: AccessGrant,
  permission: Permission,
): MissingPermissionRefusal {
  return withheldFromTurnPerson(grant, permission)
    ? new MissingPermissionRefusal(permission, { message: turnPersonRefusalFor(grant, permission) })
    : new MissingPermissionRefusal(permission);
}

/**
 * Require a permission to be present literally on the grant. This deliberately
 * does not expand workspace:admin or deprecated aliases and is reserved for
 * authorities, such as plaintext secret reads, that old broad grants must not
 * acquire implicitly.
 */
export function requireLiteralPermission(grant: AccessGrant, permission: Permission): void {
  if (!hasLiteralPermission(grant.permissions, permission)) {
    throw missingGrantPermission(grant, permission);
  }
}

export function hasLiteralPermission(
  permissions: readonly Permission[],
  permission: Permission,
): boolean {
  if (!Array.isArray(permissions)) return false;
  return permissions.includes(permission);
}

/**
 * Held only when listed or by a full organization key: `workspace:admin` alone
 * (a workspace key, the Developer setup preset) never implies them.
 */
const FULL_ORGANIZATION_KEY_ONLY_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>([
  "agents:manage",
  "tool_credentials:write",
]);

/**
 * What marks a `full` organization API key (apps/api routes/api-keys.ts), in
 * both its raw permissions and its account-scoped workspace authority (which
 * drops the account-only ones). The Developer setup preset can't manage keys.
 */
const FULL_ORGANIZATION_KEY_PERMISSIONS: readonly Permission[] = [
  "workspace:admin",
  "api_keys:manage",
];

export function hasPermission(
  permissions: readonly Permission[],
  permission: Permission,
  permissionMode?: AccessGrant["permissionMode"],
): boolean {
  if (!Array.isArray(permissions)) return false;
  if (permission === "secrets:read") {
    return permissions.includes("secrets:read");
  }
  // Console agents' write permissions: listed, or a full organization key
  // (every permission a `full` key is minted with). Legacy `workspace:admin`
  // alone, including the Developer setup preset, never implies them.
  if (FULL_ORGANIZATION_KEY_ONLY_PERMISSIONS.has(permission)) {
    if (permissions.includes(permission)) return true;
    if (permissionMode === "explicit" || explicitPermissionSets.has(permissions)) return false;
    return FULL_ORGANIZATION_KEY_PERMISSIONS.every((held) => permissions.includes(held));
  }
  const granted =
    permissions.includes(permission) ||
    grantsSecretAlias(permissions, permission) ||
    includedByBroaderPermission(permissions, permission);
  if (permissionMode === "explicit" || explicitPermissionSets.has(permissions)) return granted;
  // Variable-set metadata, plaintext read, write/rotation, attachment, and
  // runtime use are independent capabilities. Deprecated broad permissions
  // remain parseable but do not imply any of the exact permissions.
  return granted || permissions.includes("workspace:admin");
}

/** A ceiling (organization key policy) covers a requested permission. */
export const ceilingCovers = (ceiling: readonly Permission[], permission: Permission): boolean =>
  permissionSetCovers(ceiling, permission);

/**
 * Refuse a delegation that states a permission the ceiling does not hold. A
 * deprecated name keeps its exact meaning here, as it does for every legacy
 * requirement (Q-16), so it is refused even when the ceiling holds its
 * canonical equivalent; the refusal then names that equivalent so the caller
 * can state it instead.
 */
export function requirePermissionsWithinCeiling(
  ceiling: readonly Permission[],
  requested: readonly Permission[],
): void {
  const outside = requested.filter((permission) => !ceilingCovers(ceiling, permission));
  if (outside.length === 0) return;
  const deprecated = outside.find((permission) => {
    const canonical = normalizePermission(permission) as Permission;
    return canonical !== permission && ceilingCovers(ceiling, canonical);
  });
  if (deprecated) {
    throw new HTTPException(403, {
      message: `${deprecated} is a deprecated permission name; state ${normalizePermission(deprecated)} instead`,
    });
  }
  throw new HTTPException(403, {
    message: "cannot delegate a permission outside the organization key policy",
  });
}

/**
 * Stored roles and API keys keep their legacy variable-set names (Q-16): a
 * canonical `secrets:*` requirement is met by any granted name that aliases to
 * it. Legacy requirements (the variable-set routes, until they are removed)
 * keep their exact meaning. `secrets:read` is never aliased.
 */
function grantsSecretAlias(permissions: readonly Permission[], permission: Permission): boolean {
  if (normalizePermission(permission) !== permission) return false;
  return permissions.some(
    (granted) => granted !== permission && normalizePermission(granted) === permission,
  );
}
