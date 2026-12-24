import type { Settings } from "@opengeni/config";
import {
  type AccessContext,
  type AccessGrant,
  type AccountGrant,
  ORGANIZATION_KEY_ACCOUNT_PERMISSIONS,
  type OrganizationWorkspaceScope,
  type Permission,
} from "@opengeni/contracts";
import type { ExternalIdentity } from "@opengeni/contracts/external-identities";
import type { Database, resolveExternalIdentityLink } from "@opengeni/db";
import type { Context } from "hono";
import type { ManagedAuthSessionAdapter } from "../managed-auth-session-sets";
import type { ManagedAuth } from "../managed-auth-type";
import type { UserPresenceRecorder } from "../user-presence";

export const bearerPrefix = "Bearer ";

export const accessResolvedRequests = new WeakSet<Request>();

/**
 * The person an agent's turn works for, with what their membership of this
 * workspace lets them do right now: nothing once they have `left` it.
 */
export type TurnPerson = {
  subjectId: string;
  permissions: readonly Permission[];
  left: boolean;
};

/**
 * Agent grants limited to what their turn's person may do
 * (`limitGrantToTurnPerson`), with what the agent's own credential holds.
 */
export const turnPersonLimits = new WeakMap<
  AccessGrant,
  { own: Permission[]; person: TurnPerson }
>();

export const developerSetupApiKeyContexts = new WeakSet<AccessContext>();

// Request-local permission semantics. The durable grant carries permissionMode;
// callers of the existing array API cannot accidentally expand a policy admin.
export const explicitPermissionSets = new WeakSet<readonly Permission[]>();

/**
 * Contexts that were authenticated by a verified canonical managed cookie
 * (Better Auth session), stamped at the single branch of
 * {@link resolveAccessContext} that performs that verification.
 *
 * This is provenance — HOW the request authenticated — not a shape check on a
 * value. It cannot be forged by a token claim, and it FAILS CLOSED by default:
 * membership is only ever added at that one branch, so every other path
 * (delegated bearer, API key, local bootstrap, configured key, and any path
 * added later) is absent from the set without anyone maintaining a list. A
 * request that never resolves an access context has no context to test at all.
 *
 * Keyed on the resolved `AccessContext` object identity, deliberately NOT on
 * the `Request`: a reused, wrapped, or retried request object can therefore
 * never carry a stale positive into a differently-authenticated resolution, and
 * the non-cached `requireFreshAccessGrant` path is stamped correctly too. Each
 * resolution produces a fresh context object, so the mark travels with exactly
 * the value the cookie branch produced.
 */
export const canonicalManagedCookieContexts = new WeakSet<AccessContext>();

/**
 * Grants resolved for a person signed in to Opengeni's own web, desktop or
 * mobile apps (a canonical managed or local human session). Funding origin
 * only (`BillingOrigin` app): never an authorization input.
 */
export const appCredentialGrants = new WeakSet<AccessGrant>();

/** Was this exact grant resolved for a person signed in to Opengeni's own apps? */
export function isAppCredentialGrant(grant: AccessGrant): boolean {
  return appCredentialGrants.has(grant);
}

export type DelegatedHumanAuthorization = Readonly<{
  organizationId: string;
  /** Exact native person subject, never an external identity or service. */
  subjectId: string;
  permissions: Permission[];
  workspaceScope: OrganizationWorkspaceScope;
}>;

export const externalActorContexts = new WeakMap<
  AccessContext,
  {
    identity: ExternalIdentity;
    keyId: string;
    permissions: Permission[];
    workspaceScope: OrganizationWorkspaceScope;
    permissionMode: "legacy" | "explicit";
    linked?: NonNullable<Awaited<ReturnType<typeof resolveExternalIdentityLink>>>;
    /**
     * Plain external mode (no native link, no service-initiator attribution):
     * the only lane where a missing shared-workspace membership may be created
     * on first use. See {@link provisionExternalMemberOnFirstUse}.
     */
    firstUseMembership: boolean;
    /**
     * The revocation sequence read under the organization membership fence
     * when this request authenticated (plain external mode only). A removal
     * stamped above it happened after the request authenticated, so neither
     * first use nor a stated membership may re-create the member.
     */
    revocationWatermark: string | null;
    /**
     * The membership the app stated on this request (plain external mode
     * only), with the revocation watermark read under the organization
     * membership fence when the request authenticated. See
     * {@link applyStatedMembership}.
     */
    statedMembership?: {
      permissions: Permission[];
      revocationWatermark: string;
      /** Workspaces already reconciled by this request. */
      applied: Map<string, Promise<void>>;
    };
  }
>();

export const resolvedAccessGrantAuthorizations = new WeakSet<object>();

/** The resolved context behind each authorization, for organization administration. */
export const authorizationContexts = new WeakMap<AccessGrantAuthorization, AccessContext>();

export const accountScopedApiKeyContexts = new WeakMap<
  AccessContext,
  Readonly<{
    accountId: string;
    permissions: readonly Permission[];
    workspaceScope: OrganizationWorkspaceScope;
    permissionMode: "legacy" | "explicit";
  }>
>();

/** Organization powers an organization key holds in its organization grant. */
export const accountScopedApiKeyAccountPermissions = new Set<Permission>(
  ORGANIZATION_KEY_ACCOUNT_PERMISSIONS,
);

export const accountScopedApiKeyWorkspaceExcludedPermissions = new Set<Permission>([
  "account:read",
  "account:admin",
  "workspace:create",
  "billing:read",
  "billing:manage",
  "usage_allowances:manage",
]);

export type AccessDeps = {
  db: Database;
  settings: Settings;
  managedAuth?: ManagedAuth | null;
  managedAuthSessionAdapter?: ManagedAuthSessionAdapter | null;
  /** Analytics only: notes canonical managed-cookie activity, never authority. */
  userPresence?: UserPresenceRecorder | null;
};

export type AccessGrantAuthorization = {
  grant: AccessGrant;
  accountGrant: AccountGrant | null;
  authenticatedSubjectId: string;
  contextIntegrity: boolean;
  /**
   * Did this request authenticate as the canonical managed-cookie (Better Auth)
   * session that OWNS this grant's subject? Cookie/person-present ceremonies
   * retain this strict gate; owning-user boundaries use
   * `hasVerifiedOwningUserAuthorization` instead.
   * False for every bearer, API-key, delegated, service, local, and configured
   * principal, and for any future path that does not verify a cookie.
   */
  canonicalManagedHumanSession: boolean;
  /** Exact in-process single-user local bootstrap, never a delegated bearer. */
  canonicalLocalHumanSession: boolean;
};

export function configuredSubject(c: Context): string {
  const header = c.req.header("x-opengeni-subject");
  return header && header.trim().length > 0 ? `configured:${header.trim()}` : "configured:key";
}

export function bearerToken(c: Context): string | null {
  const authorization = c.req.header("authorization");
  return authorization?.startsWith(bearerPrefix) ? authorization.slice(bearerPrefix.length) : null;
}
