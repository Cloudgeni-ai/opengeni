import type { AccessContext, AccessGrant, Permission } from "@opengeni/contracts";
import {
  type AccessGrantAuthorization,
  accountScopedApiKeyWorkspaceExcludedPermissions,
  developerSetupApiKeyContexts,
} from "./access-context";
import { accountScopedApiKeyWorkspaceAuthority } from "./api-key";

export const developerSetupAuthorizations = new WeakMap<AccessGrantAuthorization, AccessGrant>();

export const developerSetupGrants = new WeakSet<AccessGrant>();

/** Only canonical authentication can prove setup-key provenance. */
export function isDeveloperSetupApiKeyContext(context: AccessContext): boolean {
  return (
    developerSetupApiKeyContexts.has(context) &&
    accountScopedApiKeyWorkspaceAuthority(context) !== null
  );
}

/** Provenance from canonical raw-key or verified restricted-token authentication. */
export function isDeveloperSetupAuthorization(
  authorization: AccessGrantAuthorization | undefined,
): boolean {
  return (
    authorization !== undefined &&
    developerSetupAuthorizations.get(authorization) === authorization.grant
  );
}

/** Exact grant objects resolved under authenticated setup-only provenance. */
export function isDeveloperSetupGrant(grant: AccessGrant): boolean {
  return developerSetupGrants.has(grant);
}

/** Setup-derived credentials cannot carry literal organization or key authority. */
export function isDeveloperSetupDelegatedPermissionAllowed(permission: Permission): boolean {
  return (
    permission !== "secrets:read" &&
    permission !== "api_keys:manage" &&
    !accountScopedApiKeyWorkspaceExcludedPermissions.has(permission)
  );
}
