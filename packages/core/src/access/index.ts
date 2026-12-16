import { resolveFirstPartyDelegationVerificationSecrets, type Settings } from "@opengeni/config";
import {
  ExternalActorSelection,
  ExternalActorAttribution,
  splitExternalIdentityProfile,
  type ExternalActorContinuation,
  type ExternalIdentity,
} from "@opengeni/contracts/external-identities";
import {
  accessContextHasInbox,
  administersWorkspaceThroughOrganization,
  changesOwnWorkspaceAccess,
  verifyDelegatedAccessToken,
  DEVELOPER_SETUP_API_KEY_PRESET,
  normalizePermission,
  organizationAccessPresetPermissions,
  ORGANIZATION_ADMIN_ONLY_PERMISSIONS,
  ORGANIZATION_KEY_ACCOUNT_PERMISSIONS,
  WORKSPACE_KEY_ACCOUNT_LITERAL_PERMISSIONS,
  type AccountGrant,
  type AccessContext,
  type AccessGrant,
  type OrganizationApiKeyAccess,
  OrganizationWorkspaceScope,
  type WorkspaceOrganizationAdministrationInput,
  OPENGENI_USER_ACTIVITY_ACTIVE,
  OPENGENI_USER_ACTIVITY_HEADER,
  Permission,
  type Workspace,
} from "@opengeni/contracts";
import {
  INTEGRATION_SETUP_PERMISSION,
  PERSONAL_INTEGRATION_SETUP_PERMISSION,
  permissionSetCovers,
} from "@opengeni/contracts/personal-integration-setup";
import {
  ORGANIZATION_SUSPENDED_MESSAGE,
  accountPermissionsForOrganizationRole,
  listSelfOrganizationMemberships,
  resolveOrganizationSuspension,
  bootstrapWorkspace,
  ensureManagedAccessForUser,
  getManagedUserProfilesByIds,
  ensureExternalIdentity,
  ensureExternalWorkspaceMemberOnFirstUse,
  applyStatedExternalWorkspaceMembership,
  readExternalWorkspaceRevocationWatermark,
  StatedExternalMembershipLastAdminError,
  USER_ISOLATION_WORKSPACE_SOURCE_PREFIX,
  lockExternalWorkspaceMembershipLifecycle,
  externalIdentityReadGranted,
  lockExternalWorkspaceMembershipLifecycleShared,
  readExternalIdentity,
  rememberEndUserLabel,
  resolveExternalIdentityLink,
  managedPersonalWorkspacePermissions,
  nestedPostgresSqlState,
  withWorkspaceSubjectRls,
  withAccountRls,
  listWorkspacesForSubject,
  findActiveApiKeyByHash,
  entraSsoApiKeyRefusal,
  getWorkspaceGrant,
  subjectHasLiveWorkspaceAuthorityInScope,
  requireWorkspace,
  getWorkspace,
  resolveNamedManagedPersonalWorkspaceGrant,
  externalPersonPersonalWorkspaceId,
  type Database,
} from "@opengeni/db";
import {
  requireLiveAgentAttemptAuthorization,
  SessionAuthorizationDeniedError,
} from "../session-authorization";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { ManagedAuth } from "../managed-auth-type";
import {
  getManagedSession,
  getNativeAppManagedSession,
  NATIVE_APP_CREDENTIAL_PREFIX,
  requestCarriesManagedSignInCookie,
} from "../managed-session";
import type { ManagedAuthSessionAdapter } from "../managed-auth-session-sets";
import type { UserPresenceRecorder } from "../user-presence";
import {
  AuthenticationRequiredRefusal,
  ClassifiedRefusal,
  MissingPermissionRefusal,
} from "./permission-refusal";
import { serviceInitiatorFromHeaders } from "./service-initiator";
import { rethrowExternalWorkspaceOperation } from "./external-membership-refusal";
import { releaseAdmissionBlocksAfterAccessChange } from "../application/admission-release";

export * from "./permission-refusal";
import { sha256Hex } from "@opengeni/contracts/values";

const bearerPrefix = "Bearer ";
const accessContextByRequest = new WeakMap<Request, Promise<AccessContext | null>>();
// Only bounded reads reuse workspace admission. Writers and explicit fresh
// checks must observe authority changes made during their own operation.
// No result survives its Request; permissions are checked at every call site.
const readGrantsByRequest = new WeakMap<
  Request,
  WeakMap<object, Map<string, AccessGrantAuthorization>>
>();
const accessResolvedRequests = new WeakSet<Request>();
// Requests whose resolved credential is an agent attempt's, for error mapping
// that must not reinterpret a failure of any other caller.
const agentAttemptRequests = new WeakSet<Request>();
const developerSetupApiKeyContexts = new WeakSet<AccessContext>();
const developerSetupAuthorizations = new WeakMap<AccessGrantAuthorization, AccessGrant>();
const developerSetupGrants = new WeakSet<AccessGrant>();
// Request-local permission semantics. The durable grant carries permissionMode;
// callers of the existing array API cannot accidentally expand a policy admin.
const explicitPermissionSets = new WeakSet<readonly Permission[]>();
function explicitPermissions(permissions: Permission[]): Permission[] {
  explicitPermissionSets.add(permissions);
  return permissions;
}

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

/** Canonical authentication provenance, including the backing key of asUser. */
export function requireApiKeyManagementContext(context: AccessContext): void {
  if (developerSetupApiKeyContexts.has(context)) {
    throw new HTTPException(403, { message: "Developer setup keys cannot manage API keys" });
  }
}

/** Membership is not an escape hatch for minting durable credentials. */
export function requireApiKeyDelegationContext(
  context: AccessContext,
  permissions: Permission[],
): void {
  const authority = accountScopedApiKeyWorkspaceAuthority(context);
  const external = externalActorContexts.get(context);
  const ceiling = authority ?? external;
  if (ceiling?.permissionMode === "explicit") {
    requirePermissionsWithinCeiling(ceiling.permissions, permissions);
  }
  if (
    ceiling?.permissionMode === "explicit" &&
    permissions.includes("workspace:admin") &&
    organizationAccessPresetPermissions("full").some(
      (permission) =>
        !accountScopedApiKeyWorkspaceExcludedPermissions.has(permission) &&
        !ceilingCovers(ceiling.permissions, permission),
    )
  ) {
    throw new HTTPException(403, {
      message: "cannot delegate a legacy workspace-admin wildcard from a custom policy",
    });
  }
  if (
    (hasPermission(permissions, "api_keys:manage") ||
      hasPermission(permissions, "members:manage")) &&
    developerSetupApiKeyContexts.has(context)
  ) {
    throw new HTTPException(403, {
      message: "Setup credentials cannot delegate API key management",
    });
  }
}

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
const canonicalManagedCookieContexts = new WeakSet<AccessContext>();
/**
 * Grants resolved for a person signed in to Opengeni's own web, desktop or
 * mobile apps (a canonical managed or local human session). Funding origin
 * only (`BillingOrigin` app): never an authorization input.
 */
const appCredentialGrants = new WeakSet<AccessGrant>();

/** Was this exact grant resolved for a person signed in to Opengeni's own apps? */
export function isAppCredentialGrant(grant: AccessGrant): boolean {
  return appCredentialGrants.has(grant);
}

/**
 * Mark the grants of a just-stamped canonical app context (cookie, native app
 * credential or local install) so work they start outside a turn (a model
 * call, dictation, a search) is billed as app use.
 */
function markAppCredentialGrants(context: AccessContext): void {
  for (const grant of context.workspaceGrants) {
    if (
      isCanonicalManagedHumanSession(context, grant) ||
      isCanonicalLocalHumanSession(context, grant)
    ) {
      appCredentialGrants.add(grant);
    }
  }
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
const canonicalLocalHumanContexts = new WeakSet<AccessContext>();

export type DelegatedHumanAuthorization = Readonly<{
  organizationId: string;
  /** Exact native person subject, never an external identity or service. */
  subjectId: string;
  permissions: Permission[];
  workspaceScope: OrganizationWorkspaceScope;
}>;

const delegatedHumanAuthorizationSchema = z.object({
  organizationId: z.string().uuid(),
  subjectId: z
    .string()
    .max(1024)
    .regex(/^user:[^\s\u0000-\u001f\u007f]+$/),
  permissions: z.array(Permission),
  workspaceScope: OrganizationWorkspaceScope,
});

const delegatedHumanRequests = new WeakMap<Request, DelegatedHumanAuthorization>();
const delegatedHumanContexts = new WeakMap<AccessContext, DelegatedHumanAuthorization>();
/**
 * Proofs dispatched for an outside agent (a coding agent connected to the
 * organization MCP server, or a personal API key used there), with the app
 * data reach its connection allows. Grants resolved from such a proof carry
 * {@link OUTSIDE_AGENT_GRANT_METADATA_KEY}.
 */
const outsideAgentProofs = new WeakMap<DelegatedHumanAuthorization, OutsideAgentReach>();

/**
 * What an outside agent may do with app data (read like a viewer, or manage),
 * and the connected agent it is, when it signed in as one (a personal API key
 * has none). Its writes are recorded as that connected agent.
 */
export type OutsideAgentReach = Readonly<{
  appData: "viewer" | "manager";
  connectionId?: string;
}>;

const CONNECTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function frozenReach(reach: OutsideAgentReach): OutsideAgentReach {
  return Object.freeze({
    appData: reach.appData === "manager" ? "manager" : "viewer",
    ...(typeof reach.connectionId === "string" && CONNECTION_ID.test(reach.connectionId)
      ? { connectionId: reach.connectionId.toLowerCase() }
      : {}),
  });
}

/** Grant metadata key naming an outside agent's reach (see {@link outsideAgentReach}). */
export const OUTSIDE_AGENT_GRANT_METADATA_KEY = "outsideAgent";

/**
 * The outside-agent reach a grant was resolved with, or null for every other
 * caller. Set only by the server from a verified OAuth connection; it narrows
 * access, and its `connectionId` names the connected agent as the writer.
 */
export function outsideAgentReach(
  grant: { metadata?: Record<string, unknown> | undefined } | null | undefined,
): OutsideAgentReach | null {
  const value = grant?.metadata?.[OUTSIDE_AGENT_GRANT_METADATA_KEY];
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return frozenReach(value as OutsideAgentReach);
}

function withOutsideAgentMetadata<T extends { metadata?: Record<string, unknown> | undefined }>(
  grant: T,
  proof: DelegatedHumanAuthorization,
): T {
  const reach = outsideAgentProofs.get(proof);
  if (!reach) return grant;
  return {
    ...grant,
    metadata: { ...grant.metadata, [OUTSIDE_AGENT_GRANT_METADATA_KEY]: { ...reach } },
  };
}
/** Exact-workspace proofs for external users (see stampWorkspacePersonAuthorization). */
const workspaceExternalPersonProofs = new WeakSet<DelegatedHumanAuthorization>();
/** The verified Better Auth session (its id and user) behind a canonical managed-cookie context. */
const managedCookieSessions = new WeakMap<
  AccessContext,
  { authUserId: string; authSessionId: string }
>();

type ManagedHumanClient = {
  authUserId: string;
  platform: import("@opengeni/contracts").AiProcessingConsentPlatform;
  authMethod: "cookie" | "native_bearer";
};
const managedHumanClients = new WeakMap<AccessContext, ManagedHumanClient>();

/** Client provenance from the authenticated Better Auth session, not request headers or grants. */
export function managedHumanClientForAccessContext(
  context: AccessContext,
): ManagedHumanClient | null {
  const client = managedHumanClients.get(context);
  return client ? { ...client } : null;
}

function stampManagedHumanClient(
  context: AccessContext,
  authUserId: string,
  session: Record<string, unknown> | undefined,
  authMethod: ManagedHumanClient["authMethod"],
): void {
  if (context.subjectId !== `user:${authUserId}`) return;
  const labels = {
    ios: "iOS",
    android: "Android",
    macos: "macOS",
    windows: "Windows",
    linux: "Linux",
    office: "Office add-in",
  } as const;
  const platform = (Object.keys(labels) as (keyof typeof labels)[]).find((key) => {
    if (session?.nativeAppPlatform != null) return session.nativeAppPlatform === key;
    // During rollout, old API replicas still mint device sessions without a
    // platform field. Read their stored device label, not the incoming UA.
    const prefix = `Opengeni app (${labels[key]}`;
    return (
      typeof session?.userAgent === "string" &&
      (session.userAgent === `${prefix})` || session.userAgent.startsWith(`${prefix}; `))
    );
  });
  managedHumanClients.set(context, { authUserId, platform: platform ?? "web", authMethod });
}

/**
 * The person signed in in this browser session, with the session's id, from
 * how access resolution actually authenticated the request (never from
 * request headers). Null for an approved native app, an agent or API key
 * acting as a person, organization and workspace API keys, services,
 * host-signed delegation, external people and local installs.
 */
export function managedBrowserSessionForAccessContext(
  context: AccessContext,
): { authUserId: string; authSessionId: string } | null {
  if (context.mode !== "managed" || !context.subjectId.startsWith("user:")) return null;
  const session = managedCookieSessions.get(context);
  if (!canonicalManagedCookieContexts.has(context) || !session) return null;
  return { ...session };
}
const delegatedHumanProfileSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string(),
  emailVerified: z.boolean().optional(),
});

export type VerifiedDelegatedHumanContext = Readonly<{
  /** Native identity projection only, never a browser/auth session. Absence of
   * emailVerified means the native lookup did not prove email verification. */
  user: Readonly<z.infer<typeof delegatedHumanProfileSchema>>;
  subjectId: string;
  authorization: DelegatedHumanAuthorization;
  context: AccessContext;
}>;

const delegatedHumanProfiles = new WeakMap<AccessContext, VerifiedDelegatedHumanContext["user"]>();
const verifiedDelegatedHumanAuthorizations = new WeakMap<
  AccessGrantAuthorization,
  {
    proof: DelegatedHumanAuthorization;
    grant: AccessGrant;
    accountGrant: AccountGrant;
  }
>();

/**
 * TRUSTED OAUTH VERIFIED DISPATCH ONLY. Before each stamp the in-process caller
 * must validate the live OAuth grant, revocation, exact native person subject,
 * organization, permission ceilings and workspace scope. This API does not
 * verify OAuth and must NEVER be called with headers, metadata, token claims,
 * a previous request's proof, or other unverified caller input.
 *
 * Stamp the exact raw Request that the actions dispatcher will pass to routes,
 * before any access resolution. Cloning/wrapping a Request does not copy proof.
 * The resolver reloads the real native person's live access on this request
 * (and on fresh reauthorization); no session or cached grant is fabricated or
 * transplanted. This proof never becomes managed-cookie/person-present proof.
 */
export function stampDelegatedHumanAuthorization(
  request: Request,
  input: DelegatedHumanAuthorization,
  options: { outsideAgent?: OutsideAgentReach } = {},
): void {
  if (delegatedHumanRequests.has(request) || accessResolvedRequests.has(request)) {
    throw new HTTPException(403, { message: "request access authorization already resolved" });
  }
  const parsed = delegatedHumanAuthorizationSchema.safeParse(input);
  if (!parsed.success) {
    throw new HTTPException(403, { message: "invalid delegated human authorization" });
  }
  const verified = parsed.data;
  const workspaceScope: DelegatedHumanAuthorization["workspaceScope"] =
    verified.workspaceScope.kind === "all"
      ? { kind: "all" }
      : { kind: "selected", workspaceIds: [...verified.workspaceScope.workspaceIds] };
  if (workspaceScope.kind === "selected") Object.freeze(workspaceScope.workspaceIds);
  Object.freeze(workspaceScope);
  const proof: DelegatedHumanAuthorization = {
    organizationId: verified.organizationId,
    subjectId: verified.subjectId,
    permissions: [...new Set(verified.permissions)],
    workspaceScope,
  };
  Object.freeze(proof.permissions);
  if (options.outsideAgent) outsideAgentProofs.set(proof, frozenReach(options.outsideAgent));
  delegatedHumanRequests.set(request, Object.freeze(proof));
}

/**
 * Verified published-Site dispatch only: the caller has verified the signed
 * gateway, served host and opaque viewer cookie. This is exact-workspace
 * ownership for session routes, not a console login or a generic Site bearer.
 * Native people use the existing delegated-human resolver; external owning
 * users reload their existing membership without provisioning a new identity.
 */
export function stampSiteViewerSessionAuthorization(
  request: Request,
  input: {
    organizationId: string;
    workspaceId: string;
    subjectId: string;
    permissions: Permission[];
  },
): void {
  stampWorkspacePersonAuthorization(request, input);
}

/**
 * TRUSTED VERIFIED DISPATCH ONLY: act as one person in exactly one workspace.
 * The caller has already verified who the person is (a published Site's signed
 * viewer, or the person who sent a chat turn, frozen when it was accepted) and
 * caps the permissions. Native people use the delegated-human resolver limited
 * to that workspace. External users (people of a product that embeds Opengeni)
 * reload their live access to that one workspace, intersected with these
 * permissions, and get no organization-level authority; no identity is
 * provisioned. Never call it with headers, token claims or other unverified input.
 */
export function stampWorkspacePersonAuthorization(
  request: Request,
  input: {
    organizationId: string;
    workspaceId: string;
    subjectId: string;
    permissions: Permission[];
  },
  options: { outsideAgent?: OutsideAgentReach } = {},
): void {
  if (input.subjectId.startsWith("user:")) {
    stampDelegatedHumanAuthorization(
      request,
      {
        ...input,
        workspaceScope: { kind: "selected", workspaceIds: [input.workspaceId] },
      },
      options,
    );
    return;
  }
  if (delegatedHumanRequests.has(request) || accessResolvedRequests.has(request))
    throw new HTTPException(403, { message: "request access authorization already resolved" });
  const parsed = delegatedHumanAuthorizationSchema
    .extend({
      subjectId: z
        .string()
        .max(1024)
        .regex(/^external_user:[^\s\u0000-\u001f\u007f]+$/),
    })
    .parse({ ...input, workspaceScope: { kind: "selected", workspaceIds: [input.workspaceId] } });
  if (parsed.workspaceScope.kind !== "selected") throw new Error("App workspace scope required");
  Object.freeze(parsed.permissions);
  Object.freeze(parsed.workspaceScope.workspaceIds);
  Object.freeze(parsed.workspaceScope);
  const proof = Object.freeze(parsed);
  if (options.outsideAgent) outsideAgentProofs.set(proof, frozenReach(options.outsideAgent));
  workspaceExternalPersonProofs.add(proof);
  delegatedHumanRequests.set(request, proof);
}

/** Token prefix of personal API keys, which act as the person who made them. */
export const PERSONAL_API_KEY_TOKEN_PREFIX = "ogp_";

/**
 * A personal API key acts as its owner. Call once per incoming request, after
 * any middleware that may rebuild the Request and before access resolution:
 * an active personal key stamps this exact raw Request with its owner and
 * access setting, so the request resolves through the same live-access path as
 * a person's signed-in agent (their current membership, role and workspaces,
 * capped by the key) and routes treat it as that person. Anything else is left
 * to the ordinary resolver, which refuses an unknown or revoked key.
 */
export async function stampPersonalApiKeyRequest(
  request: Request,
  deps: Pick<AccessDeps, "db">,
): Promise<boolean> {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith(`${bearerPrefix}${PERSONAL_API_KEY_TOKEN_PREFIX}`)) return false;
  if (
    request.headers.has("x-opengeni-external-actor") ||
    serviceInitiatorFromHeaders(request.headers)
  ) {
    throw new HTTPException(403, {
      message: "A personal API key acts only as the person who created it.",
    });
  }
  const apiKey = await findActiveApiKeyByHash(
    deps.db,
    await sha256Hex(authorization.slice(bearerPrefix.length)),
  );
  if (!apiKey || apiKey.credentialKind !== "personal" || !apiKey.ownerSubjectId) return false;
  // Entra SSO: Microsoft refused the owner at the daily check, or Require SSO
  // covers them and they haven't signed in through it. Their next Microsoft
  // sign-in through the organization restores the key.
  if (apiKey.ownerSubjectId.startsWith("user:")) {
    const refusal = await entraSsoApiKeyRefusal(
      deps.db,
      apiKey.ownerSubjectId.slice("user:".length),
    );
    if (refusal) {
      throw new HTTPException(403, {
        message:
          refusal === "paused"
            ? "This API key is paused because Microsoft no longer confirms its owner. Sign in to Opengeni with Microsoft to restore it."
            : "Your organization requires single sign-on. Sign in to Opengeni with Microsoft to use this API key.",
      });
    }
  }
  // A suspended organization's API keys stop working (its people can still
  // sign in and buy credit).
  await assertOrganizationNotSuspended(deps.db, {
    accountId: apiKey.accountId,
    subjectId: apiKey.ownerSubjectId,
  });
  stampDelegatedHumanAuthorization(request, {
    organizationId: apiKey.accountId,
    subjectId: apiKey.ownerSubjectId,
    permissions: (apiKey.ownerPermissions ?? []).flatMap((permission) => {
      const parsed = Permission.safeParse(permission);
      return parsed.success ? [parsed.data] : [];
    }),
    workspaceScope: apiKey.workspaceScope ?? { kind: "all" },
  });
  return true;
}

/**
 * Refuse a cost path (an API key, a Sites publish, an invitation, an upload)
 * for a suspended organization (resolveOrganizationSuspension) with 403 and a
 * person-facing reason. `subjectId` is the acting person, whose own suspended
 * organizations suspend the ones they run. A failed read admits: suspension is
 * derived from a review decision and must never block a person by accident.
 */
export async function assertOrganizationNotSuspended(
  db: Pick<AccessDeps, "db">["db"],
  input: { accountId: string; subjectId?: string | null },
): Promise<void> {
  let suspended = false;
  try {
    suspended = await resolveOrganizationSuspension(db, input);
  } catch {
    return;
  }
  if (suspended) {
    throw new HTTPException(403, { message: ORGANIZATION_SUSPENDED_MESSAGE });
  }
}

/** Immutable verified dispatch bounds for this exact raw Request, not a grant. */
export function verifiedDelegatedHumanAuthorizationForRequest(
  request: Request,
): DelegatedHumanAuthorization | null {
  return delegatedHumanRequests.get(request) ?? null;
}

/**
 * Resolve the exact verified OAuth-dispatch person and constrained live native
 * access for this raw Request. Unstamped requests (even browser cookies) fail
 * closed; callers must not fall back to a service or subject-shaped identity.
 * Uses the same request-local native resolution as requireAccessContext.
 *
 * No session, session id or managed-cookie proof is created. emailVerified is
 * forwarded only when the native profile lookup supplies it; missing is not
 * verified and must never be filled from OAuth claims, headers or metadata.
 */
export async function requireVerifiedDelegatedHumanContext(
  c: Context,
  deps: AccessDeps,
): Promise<VerifiedDelegatedHumanContext> {
  const authorization = verifiedDelegatedHumanAuthorizationForRequest(c.req.raw);
  if (!authorization) {
    throw new HTTPException(401, { message: "verified delegated human authorization required" });
  }
  const context = await requireAccessContext(c, deps);
  const user = delegatedHumanProfiles.get(context);
  if (delegatedHumanContexts.get(context) !== authorization || !user) {
    throw new HTTPException(403, { message: "delegated native person authority is unavailable" });
  }
  return Object.freeze({ user, subjectId: context.subjectId, authorization, context });
}

/** Exact resolved owning-person authorization; clones and service claims fail.
 * Supplying the raw Request additionally binds proof to that exact dispatch,
 * not another request with the same native person and authorization bounds. */
export function isVerifiedDelegatedHumanAuthorization(
  authorization: AccessGrantAuthorization,
  request?: Request,
): boolean {
  const verified = verifiedDelegatedHumanAuthorizations.get(authorization);
  return Boolean(
    verified &&
    (request === undefined || verified.proof === delegatedHumanRequests.get(request)) &&
    authorization.contextIntegrity &&
    !authorization.canonicalManagedHumanSession &&
    !authorization.canonicalLocalHumanSession &&
    authorization.grant === verified.grant &&
    authorization.accountGrant === verified.accountGrant &&
    authorization.authenticatedSubjectId === verified.proof.subjectId &&
    verified.grant.subjectId === verified.proof.subjectId &&
    verified.grant.accountId === verified.proof.organizationId &&
    delegatedHumanWorkspaceAllowed(verified.proof, verified.grant.workspaceId),
  );
}

function delegatedHumanWorkspaceAllowed(
  proof: DelegatedHumanAuthorization,
  workspaceId: string,
): boolean {
  return (
    proof.workspaceScope.kind === "all" || proof.workspaceScope.workspaceIds.includes(workspaceId)
  );
}

/**
 * The access setting of an agent acting as a person (a connected agent or a
 * personal API key): its literal permissions and workspaces, the ceiling of
 * everything it does. Null when the person acts themselves.
 */
export function delegatedHumanAccessSetting(
  context: AccessContext,
): DelegatedHumanAuthorization | null {
  return delegatedHumanContexts.get(context) ?? null;
}
const externalActorContexts = new WeakMap<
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
function attributionForExternalContext(context: AccessContext): ExternalActorAttribution {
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
const resolvedAccessGrantAuthorizations = new WeakSet<object>();
/** The resolved context behind each authorization, for organization administration. */
const authorizationContexts = new WeakMap<AccessGrantAuthorization, AccessContext>();
const verifiedExternalAuthorizations = new WeakMap<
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
const accountScopedApiKeyContexts = new WeakMap<
  AccessContext,
  Readonly<{
    accountId: string;
    permissions: readonly Permission[];
    workspaceScope: OrganizationWorkspaceScope;
    permissionMode: "legacy" | "explicit";
  }>
>();
const apiKeyServiceContexts = new WeakMap<
  AccessContext,
  Pick<AccessGrant, "serviceInitiator" | "serviceInitiatorContext">
>();
const verifiedOrganizationServiceAuthorizations = new WeakMap<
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

/** Organization powers an organization key holds in its organization grant. */
const accountScopedApiKeyAccountPermissions = new Set<Permission>(
  ORGANIZATION_KEY_ACCOUNT_PERMISSIONS,
);

/**
 * Organization powers: what an agent's token exercises only as far as the
 * person who started its turn holds them in the organization.
 */
const agentOrganizationPowers = new Set<Permission>([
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
const agentWorkspaceOrganizationPowers = new Set<Permission>(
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
async function agentTurnInitiatorOrganizationPermissions(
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
const agentWithheldOrganizationPowers = new WeakMap<AccessContext, ReadonlySet<Permission>>();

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
const accountScopedApiKeyWorkspaceExcludedPermissions = new Set<Permission>([
  "account:read",
  "account:admin",
  "workspace:create",
  "billing:read",
  "billing:manage",
  "usage_allowances:manage",
]);

export type AccountScopedApiKeyWorkspaceAuthority = Readonly<{
  accountId: string;
  permissions: Permission[];
  workspaceScope: OrganizationWorkspaceScope;
  permissionMode: "legacy" | "explicit";
}>;

export function organizationWorkspaceInScope(
  scope: OrganizationWorkspaceScope,
  workspaceId: string,
): boolean {
  return scope.kind === "all" || scope.workspaceIds.includes(workspaceId.toLowerCase());
}

/**
 * Return account-scoped API-key workspace authority only for the exact
 * AccessContext object stamped by successful API-key authentication. Subject
 * shape alone is deliberately insufficient.
 */
export function accountScopedApiKeyWorkspaceAuthority(
  context: AccessContext,
): AccountScopedApiKeyWorkspaceAuthority | null {
  const authority = accountScopedApiKeyContexts.get(context);
  if (!authority) return null;
  const matchingAccountGrants = context.accountGrants.filter(
    (grant) => grant.accountId === authority.accountId && grant.subjectId === context.subjectId,
  );
  if (
    !context.subjectId.startsWith("api_key:") ||
    matchingAccountGrants.length !== 1 ||
    context.defaultAccountId !== authority.accountId ||
    context.defaultWorkspaceId !== null
  ) {
    return null;
  }
  return {
    accountId: authority.accountId,
    permissions:
      authority.permissionMode === "explicit"
        ? explicitPermissions([...authority.permissions])
        : [...authority.permissions],
    workspaceScope: authority.workspaceScope,
    permissionMode: authority.permissionMode,
  };
}

/** Classify stored scopes without changing the legacy full/read permission sets. */
export function organizationApiKeyAccess(permissions: Permission[]): OrganizationApiKeyAccess {
  if (
    permissions.length === DEVELOPER_SETUP_API_KEY_PRESET.permissions.length &&
    DEVELOPER_SETUP_API_KEY_PRESET.permissions.every((permission) =>
      permissions.includes(permission),
    )
  )
    return "developer_setup";
  return permissions.includes("workspace:admin") ? "full" : "read";
}

/**
 * Opaque, request-local proof that the canonical access resolver authorized the
 * exact account administrator named by the stamp. The random id is audit and
 * replay provenance only; object identity is what prevents a caller from
 * manufacturing this proof inside the API process.
 */
export type AccountAdminAuthorizationStamp = Readonly<{
  authorizationId: string;
  accountId: string;
  actorSubjectId: string;
  permission: "account:admin";
}>;

export type AccessDeps = {
  db: Database;
  settings: Settings;
  managedAuth?: ManagedAuth | null;
  managedAuthSessionAdapter?: ManagedAuthSessionAdapter | null;
  /** Analytics only: notes canonical managed-cookie activity, never authority. */
  userPresence?: UserPresenceRecorder | null;
};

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

export async function requireAccessContext(c: Context, deps: AccessDeps): Promise<AccessContext> {
  let pending = accessContextByRequest.get(c.req.raw);
  if (!pending) {
    pending = resolveAccessContext(c, deps);
    accessContextByRequest.set(c.req.raw, pending);
  }
  const context = await pending;
  if (!context) {
    throw await authenticationRequired(c, deps);
  }
  if (context.workspaceGrants.some((grant) => grant.principalKind === "agent_attempt")) {
    agentAttemptRequests.add(c.req.raw);
  }
  return context;
}

/** Whether this request authenticated with an agent attempt's credential. */
export function requestAuthenticatedAsAgentAttempt(request: Request): boolean {
  return agentAttemptRequests.has(request);
}

/**
 * The `user:` person this request's own managed sign-in (the Better Auth
 * browser session, or an approved native app credential) belongs to, or null.
 * Bearer keys, delegated tokens, services and local access name no one here.
 * Never throws: no, expired or unusable credentials mean nobody is signed in.
 */
export async function managedHumanSubjectForRequest(
  c: Context,
  deps: AccessDeps,
): Promise<string | null> {
  try {
    const context = await requireAccessContext(c, deps);
    return canonicalManagedCookieContexts.has(context) && context.subjectId.startsWith("user:")
      ? context.subjectId
      : null;
  } catch {
    return null;
  }
}

/**
 * Why a request resolved to no one: it sent no credential at all, a sign-in
 * cookie or app credential that is no longer valid, or another credential
 * that was not accepted. Reads only what the request sent.
 */
async function authenticationRequired(
  c: Context,
  deps: AccessDeps,
): Promise<AuthenticationRequiredRefusal> {
  const bearer = bearerToken(c);
  if (bearer) {
    return new AuthenticationRequiredRefusal(
      bearer.startsWith(NATIVE_APP_CREDENTIAL_PREFIX) ? "session_expired" : "credential_invalid",
    );
  }
  return new AuthenticationRequiredRefusal(
    (await requestCarriesManagedSignInCookie(c.req.raw, deps.managedAuth))
      ? "session_expired"
      : "session_missing",
  );
}

export async function requireAccessGrant(
  c: Context,
  deps: AccessDeps,
  workspaceId: string,
  permission?: Permission,
): Promise<AccessGrant> {
  return (await requireAccessGrantAuthorization(c, deps, workspaceId, permission)).grant;
}

/**
 * Re-resolve the authenticated principal and its current grants without using
 * the request-local access cache. Long-lived responses use this to ensure a
 * membership suspension or revocation takes effect while the connection is
 * still open.
 */
export async function requireFreshAccessGrant(
  c: Context,
  deps: AccessDeps,
  workspaceId: string,
  permission?: Permission,
): Promise<AccessGrant> {
  readGrantsByRequest.delete(c.req.raw);
  const context = await resolveAccessContext(c, deps);
  if (!context) {
    throw await authenticationRequired(c, deps);
  }
  return (await accessGrantAuthorization(context, deps, workspaceId, permission)).grant;
}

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

export function accessGrantAuthorizationFromContext(
  context: AccessContext,
  grant: AccessGrant,
): AccessGrantAuthorization {
  const matchingAccountGrants = context.accountGrants.filter(
    (candidate) => candidate.accountId === grant.accountId,
  );
  const delegated = grant.metadata?.delegated === true;
  const contextIntegrity =
    context.subjectId === grant.subjectId &&
    context.accountGrants.every((candidate) => candidate.subjectId === context.subjectId) &&
    context.workspaceGrants.every(
      (candidate) =>
        candidate.subjectId === context.subjectId &&
        candidate.principalKind === grant.principalKind &&
        (candidate.metadata?.delegated === true) === delegated &&
        Boolean(candidate.serviceInitiator) === Boolean(grant.serviceInitiator) &&
        Boolean(candidate.serviceInitiatorContext) === Boolean(grant.serviceInitiatorContext) &&
        context.accountGrants.filter(
          (accountGrant) => accountGrant.accountId === candidate.accountId,
        ).length === 1,
    ) &&
    matchingAccountGrants.length === 1 &&
    matchingAccountGrants[0]?.subjectId === context.subjectId;
  const authorization: AccessGrantAuthorization = {
    grant,
    accountGrant: contextIntegrity ? matchingAccountGrants[0]! : null,
    authenticatedSubjectId: context.subjectId,
    contextIntegrity,
    canonicalManagedHumanSession: isCanonicalManagedHumanSession(context, grant),
    canonicalLocalHumanSession: isCanonicalLocalHumanSession(context, grant),
  };
  resolvedAccessGrantAuthorizations.add(authorization);
  authorizationContexts.set(authorization, context);
  if (authorization.canonicalManagedHumanSession || authorization.canonicalLocalHumanSession) {
    appCredentialGrants.add(grant);
  }
  if (contextIntegrity && developerSetupApiKeyContexts.has(context)) {
    developerSetupAuthorizations.set(authorization, grant);
    developerSetupGrants.add(grant);
  }
  if (
    contextIntegrity &&
    accountScopedApiKeyWorkspaceAuthority(context)?.accountId === grant.accountId &&
    grant.principalKind === "api_key"
  ) {
    verifiedOrganizationServiceAuthorizations.set(authorization, grant);
  }
  const external = externalActorContexts.get(context);
  if (external && contextIntegrity && grant.accountId === external.identity.accountId) {
    verifiedExternalAuthorizations.set(authorization, {
      grant,
      workspaceId: grant.workspaceId,
      workspaceSettingsCeiling:
        hasPermission(external.permissions, "workspace:admin") &&
        (!external.linked || hasPermission(external.linked.link.permissions, "workspace:admin")),
      identityReference: {
        externalId: external.identity.externalId,
        source: external.identity.source,
      },
      attribution: attributionForExternalContext(context),
    });
  }
  const delegatedHuman = delegatedHumanContexts.get(context);
  if (
    delegatedHuman &&
    contextIntegrity &&
    context.workspaceGrants.includes(grant) &&
    grant.accountId === delegatedHuman.organizationId &&
    grant.subjectId === delegatedHuman.subjectId &&
    grant.principalKind === "human_session" &&
    !grant.serviceInitiator &&
    !grant.serviceInitiatorContext &&
    delegatedHumanWorkspaceAllowed(delegatedHuman, grant.workspaceId)
  ) {
    verifiedDelegatedHumanAuthorizations.set(authorization, {
      proof: delegatedHuman,
      grant,
      accountGrant: matchingAccountGrants[0]!,
    });
    // Keep the exact proof-bearing value immutable: changing a cookie flag,
    // subject or grant in place must not manufacture browser authentication.
    Object.freeze(authorization);
  }
  return authorization;
}

/**
 * Mint the capability passed to an account-admin database lifecycle.
 *
 * This deliberately accepts every canonical access mode (managed,
 * local/configured, and signed delegation). Organization-membership rows are
 * one possible source of account authority, not the definition of it. A plain
 * object with matching fields is rejected because only values returned by the
 * access resolver are present in `resolvedAccessGrantAuthorizations`.
 */
export function requireAccountAdminAuthorizationStamp(
  authorization: AccessGrantAuthorization,
): AccountAdminAuthorizationStamp {
  const { grant, accountGrant } = authorization;
  if (
    !resolvedAccessGrantAuthorizations.has(authorization) ||
    !authorization.contextIntegrity ||
    authorization.authenticatedSubjectId !== grant.subjectId ||
    accountGrant?.accountId !== grant.accountId ||
    accountGrant.subjectId !== grant.subjectId ||
    !accountGrant.permissions.includes("account:admin")
  ) {
    throw new MissingPermissionRefusal("account:admin");
  }
  return Object.freeze({
    authorizationId: crypto.randomUUID(),
    accountId: grant.accountId,
    actorSubjectId: grant.subjectId,
    permission: "account:admin" as const,
  });
}

/**
 * Organization administration: the organization's owner or one of its admins.
 * It covers the organization's own resources that opt into it: organization
 * Knowledge, documents and Skills, the company profile, the organization
 * session list, and organization vaults (with their provider connections),
 * machines and Sandbox Environments. Billing, roles, ownership and deleting the organization stay
 * with `account:admin`, which only the owner holds.
 *
 * True for a literal `account:admin` grant on this organization (the owner,
 * the single local administrator, an administering organization key), or for
 * a person whose live role in this organization is owner or admin and who
 * authenticated as themselves: the canonical managed cookie (or approved
 * native app), or a verified agent acting as them (connected agent or personal
 * API key) whose access setting literally includes `account:admin`, the same
 * ceiling an owner's agent needs. The role comes from this organization's own
 * grant, so being an admin in one organization grants nothing in another.
 * Agent turns, services and keys never qualify through a role.
 *
 * Organization integrations (webhooks, the credential provider, other people's
 * personal keys and connected agents, except the owner's) and member-level
 * organization API keys and service accounts use it too; owner-level keys and
 * admin service accounts stay with `account:admin`.
 */
export function holdsOrganizationAdministration(
  context: AccessContext,
  organizationId: string,
): boolean {
  const matching = context.accountGrants.filter(
    (candidate) => candidate.accountId === organizationId,
  );
  if (matching.length !== 1) return false;
  const accountGrant = matching[0]!;
  if (accountGrant.subjectId !== context.subjectId) return false;
  if (hasLiteralPermission(accountGrant.permissions, "account:admin")) return true;
  if (accountGrant.role !== "owner" && accountGrant.role !== "admin") return false;
  if (context.mode !== "managed" || !context.subjectId.startsWith("user:")) return false;
  if (canonicalManagedCookieContexts.has(context)) return true;
  const delegated = delegatedHumanContexts.get(context);
  return (
    delegated !== undefined &&
    !workspaceExternalPersonProofs.has(delegated) &&
    delegated.organizationId === organizationId &&
    delegated.subjectId === context.subjectId &&
    hasLiteralPermission(delegated.permissions, "account:admin")
  );
}

/**
 * Whether the organization's owner acts here: signed in as themselves, or
 * through their own personal key or connected agent. It says nothing about
 * that agent's access setting (`delegatedHumanAccessSetting`), which still
 * limits it. Only the resolvers' own contexts count, so a role claimed
 * elsewhere (an agent's token, a key) never does.
 */
export function holdsOrganizationOwnership(
  context: AccessContext,
  organizationId: string,
): boolean {
  const matching = context.accountGrants.filter(
    (candidate) => candidate.accountId === organizationId,
  );
  if (matching.length !== 1) return false;
  const accountGrant = matching[0]!;
  if (accountGrant.subjectId !== context.subjectId || accountGrant.role !== "owner") return false;
  if (context.mode !== "managed" || !context.subjectId.startsWith("user:")) return false;
  if (canonicalManagedCookieContexts.has(context)) return true;
  const delegated = delegatedHumanContexts.get(context);
  return (
    delegated !== undefined &&
    !workspaceExternalPersonProofs.has(delegated) &&
    delegated.organizationId === organizationId &&
    delegated.subjectId === context.subjectId
  );
}

/**
 * Whether this person may hold a Console role as a member of this
 * organization (docs/opengeni-console.md, "Roles"): their live role in it is
 * `member` and they signed in to Opengeni as themselves (the canonical
 * managed browser session or an approved native app credential). Their Console
 * role itself (none, viewer or editor) is stored per organization; this only
 * says the request is theirs. API keys, services, end users, agents and
 * personal keys acting for a member, and people of other organizations never
 * qualify. Owners and admins are covered by
 * {@link holdsOrganizationAdministration} instead.
 */
export function holdsOrganizationMemberConsoleStanding(
  context: AccessContext,
  organizationId: string,
): boolean {
  if (context.mode !== "managed" || !context.subjectId.startsWith("user:")) return false;
  if (!canonicalManagedCookieContexts.has(context)) return false;
  const matching = context.accountGrants.filter(
    (candidate) => candidate.accountId === organizationId,
  );
  if (matching.length !== 1) return false;
  const accountGrant = matching[0]!;
  return accountGrant.subjectId === context.subjectId && accountGrant.role === "member";
}

/**
 * {@link holdsOrganizationAdministration} for a resolved workspace
 * authorization, in that workspace's organization. A literal `account:admin`
 * account grant keeps its existing meaning; the role path needs the exact
 * authorization the resolver produced, with an intact context.
 */
export function authorizationHoldsOrganizationAdministration(
  authorization: AccessGrantAuthorization,
): boolean {
  const { grant, accountGrant } = authorization;
  if (accountGrant?.permissions.includes("account:admin") === true) return true;
  const context = authorizationContexts.get(authorization);
  return Boolean(
    context &&
    resolvedAccessGrantAuthorizations.has(authorization) &&
    authorization.contextIntegrity &&
    authorization.authenticatedSubjectId === grant.subjectId &&
    accountGrant?.accountId === grant.accountId &&
    accountGrant.subjectId === grant.subjectId &&
    holdsOrganizationAdministration(context, grant.accountId),
  );
}

/**
 * Organization-level `permission` behind a workspace request, checked like the
 * organization routes (`authorizeOrgAgentsCaller`): an organization key holding
 * it (directly, or for one of its end users) whose scope includes the
 * workspace, or the organization's owner or an admin. A workspace membership,
 * a workspace key or a role on one workspace never counts.
 *
 * `endUsers: false` refuses an end user acting through the key (the external
 * actor header): use it on routes the session proxy passes through from the
 * browser, where the end user, not the product's server, decides the request.
 * The same key without an actor (the product's server) still counts.
 */
export function authorizationHoldsOrganizationPermission(
  authorization: AccessGrantAuthorization | undefined,
  permission: Permission,
  options: { endUsers?: boolean } = {},
): boolean {
  if (!authorization) return false;
  const { grant } = authorization;
  if (!resolvedAccessGrantAuthorizations.has(authorization) || !authorization.contextIntegrity) {
    return false;
  }
  const context = authorizationContexts.get(authorization);
  if (!context) return false;
  const key = accountScopedApiKeyWorkspaceAuthority(context);
  if (key) {
    return (
      key.accountId === grant.accountId &&
      organizationWorkspaceInScope(key.workspaceScope, grant.workspaceId) &&
      hasPermission(key.permissions, permission, key.permissionMode)
    );
  }
  const external = externalActorContexts.get(context);
  if (external) {
    // `external.permissions` are the organization key's own, never the end
    // user's stated workspace membership.
    return (
      options.endUsers !== false &&
      external.identity.accountId === grant.accountId &&
      organizationWorkspaceInScope(external.workspaceScope, grant.workspaceId) &&
      hasPermission(external.permissions, permission, external.permissionMode)
    );
  }
  return authorizationHoldsOrganizationAdministration(authorization);
}

/**
 * Mint the organization-administration capability passed to database
 * lifecycles (organization document backfills, authority reclassification and
 * their audits). Same opaque stamp as {@link requireAccountAdminAuthorizationStamp}
 * and the same database contract, whose `permission` label stays
 * `account:admin`, but admitted for the organization's owner or admins. Billing
 * and usage allowances keep the owner-only stamp.
 */
export function requireOrganizationAdministrationStamp(
  authorization: AccessGrantAuthorization,
): AccountAdminAuthorizationStamp {
  const { grant, accountGrant } = authorization;
  if (
    !resolvedAccessGrantAuthorizations.has(authorization) ||
    !authorization.contextIntegrity ||
    authorization.authenticatedSubjectId !== grant.subjectId ||
    accountGrant?.accountId !== grant.accountId ||
    accountGrant.subjectId !== grant.subjectId ||
    !authorizationHoldsOrganizationAdministration(authorization)
  ) {
    throw new MissingPermissionRefusal("account:admin");
  }
  return Object.freeze({
    authorizationId: crypto.randomUUID(),
    accountId: grant.accountId,
    actorSubjectId: grant.subjectId,
    permission: "account:admin" as const,
  });
}

/**
 * This request's account:admin proof for one account and subject, or null
 * when the request did not authenticate as an administrator of that account.
 * Uses only the request's already-resolved access context: the canonical
 * resolver's grants (configured key, account-scoped key, signed delegation
 * or a person) decide, never the caller's input. Organization-membership
 * administrators also receive a proof; the database needs it only for
 * administrators without such a membership.
 */
export async function resolveAccountAdminAuthorizationStamp(
  c: Context,
  deps: AccessDeps,
  input: { accountId: string; subjectId: string },
): Promise<AccountAdminAuthorizationStamp | null> {
  let context: AccessContext;
  try {
    context = await requireAccessContext(c, deps);
  } catch (error) {
    if (error instanceof HTTPException) return null;
    throw error;
  }
  if (context.subjectId !== input.subjectId) return null;
  const grant = context.workspaceGrants.find(
    (candidate) => candidate.accountId === input.accountId,
  );
  if (!grant) return null;
  try {
    return requireAccountAdminAuthorizationStamp(
      accessGrantAuthorizationFromContext(context, grant),
    );
  } catch (error) {
    if (error instanceof HTTPException) return null;
    throw error;
  }
}

/**
 * Verify that an access authorization was minted by the canonical request
 * resolver for this exact subject and workspace.
 *
 * This is the protocol-neutral boundary for request-local services that need
 * the authenticated grant rather than a caller-supplied grant-shaped object.
 * Object identity is intentional: matching fields alone are not proof that the
 * request authenticated the named subject.
 */
export function requireResolvedAccessGrantAuthorization(
  authorization: AccessGrantAuthorization,
  workspaceId: string,
): AccessGrant {
  if (!isResolvedAccessGrantAuthorization(authorization, workspaceId)) {
    throw new HTTPException(403, { message: "workspace access authorization is invalid" });
  }
  return authorization.grant;
}

function isResolvedAccessGrantAuthorization(
  authorization: AccessGrantAuthorization,
  workspaceId: string,
): boolean {
  const { grant } = authorization;
  return (
    resolvedAccessGrantAuthorizations.has(authorization) &&
    authorization.contextIntegrity &&
    authorization.authenticatedSubjectId === grant.subjectId &&
    grant.workspaceId === workspaceId
  );
}

/**
 * Resolve the exact built-in single-user local administrator for an account.
 *
 * This is intentionally narrower than checking `context.mode === "local"` or
 * the `dev` subject name. Only the in-process local bootstrap branch can place
 * the resolved context in `canonicalLocalHumanContexts`, so delegated bearer
 * tokens and caller-constructed contexts cannot borrow this authority.
 */
export async function requireCanonicalLocalAccountAdministrator(
  c: Context,
  deps: AccessDeps,
  accountId: string,
): Promise<{ subjectId: string; authorization: AccessGrantAuthorization }> {
  if (c.req.header("authorization")) {
    throw new HTTPException(401, { message: "organization administrator session required" });
  }
  const context = await requireAccessContext(c, deps);
  const grant = context.workspaceGrants.find((candidate) => candidate.accountId === accountId);
  if (!grant) {
    throw new HTTPException(403, {
      message: "local organization administration is not authorized",
    });
  }
  const authorization = accessGrantAuthorizationFromContext(context, grant);
  if (!authorization.canonicalLocalHumanSession) {
    throw new HTTPException(401, { message: "organization administrator session required" });
  }
  requireAccountAdminAuthorizationStamp(authorization);
  return { subjectId: context.subjectId, authorization };
}

export async function requireAccessGrantAuthorization(
  c: Context,
  deps: AccessDeps,
  workspaceId: string,
  permission?: Permission,
): Promise<AccessGrantAuthorization> {
  const context = await requireAccessContext(c, deps);
  if (c.req.method === "GET" || c.req.method === "HEAD") {
    let databases = readGrantsByRequest.get(c.req.raw);
    if (!databases) readGrantsByRequest.set(c.req.raw, (databases = new WeakMap()));
    let grants = databases.get(deps.db);
    if (!grants) databases.set(deps.db, (grants = new Map()));
    let authorization = grants.get(workspaceId);
    if (!authorization) {
      // Keep the first caller's permission for first-use admission: a request
      // outside the default grant must not create a membership as a side effect.
      authorization = await accessGrantAuthorization(context, deps, workspaceId, permission, {
        firstUseMembership: true,
      });
      // Admission is permission-sensitive on first use. Share successes, not
      // pending failures: a denied concurrent check cannot poison an allowed
      // one. HTTP middleware admits before the route's read fan-out.
      grants.set(workspaceId, authorization);
    }
    const required =
      permission ?? (accountScopedApiKeyWorkspaceAuthority(context) ? "workspace:read" : undefined);
    if (required) requirePermission(authorization.grant, required);
    return authorization;
  }
  // Request entry only: a fresh re-check of a live connection never re-creates
  // a membership that was removed while the connection was open.
  return await accessGrantAuthorization(context, deps, workspaceId, permission, {
    firstUseMembership: true,
  });
}

/** The refusal of {@link requireWorkspaceSettingsGrant}, a plain sentence. */
export const WORKSPACE_SETTINGS_REFUSAL =
  "Only a workspace admin, or the owner of a Personal workspace, can do this.";

/**
 * Settings administration is narrower than workspace administration. The
 * verified owning user may configure their Personal workspace, but
 * never acquires the admin wildcard (and its membership/delegation powers).
 * Delegated owners also need workspace:admin in their verified dispatch/key
 * ceiling: a read-only delegation cannot turn ownership into a settings write.
 * Use this boundary for every admin-only workspace surface the owner of a
 * Personal workspace should keep (configuration, instructions, automations,
 * Insights), never for access management (members, keys, delegation).
 */
export async function requireWorkspaceSettingsGrant(
  c: Context,
  deps: AccessDeps,
  workspaceId: string,
): Promise<AccessGrant> {
  const authorization = await requireWorkspaceSettingsAuthorization(c, deps, workspaceId);
  return authorization.grant;
}

/**
 * {@link requireWorkspaceSettingsGrant}, returning the whole authorization for
 * a route that checks more about the request (who sent it, and how) after it.
 */
export async function requireWorkspaceSettingsAuthorization(
  c: Context,
  deps: AccessDeps,
  workspaceId: string,
): Promise<AccessGrantAuthorization> {
  const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
  requireResolvedAccessGrantAuthorization(authorization, workspaceId);
  if (await workspaceSettingsAuthorized(deps, authorization, workspaceId)) return authorization;
  throw new MissingPermissionRefusal("workspace:admin", {
    message: WORKSPACE_SETTINGS_REFUSAL,
  });
}

/**
 * Whether this grant may add integrations to its workspace (Members'
 * `connections:write`, or an integration admin's `capabilities:manage`). See
 * `INTEGRATION_SETUP_PERMISSION` for what that covers and what stays admin.
 */
export function hasIntegrationSetupPermission(
  grant: Pick<AccessGrant, "permissions" | "permissionMode">,
): boolean {
  return (
    hasPermission(grant.permissions, INTEGRATION_SETUP_PERMISSION, grant.permissionMode) ||
    hasPermission(grant.permissions, "capabilities:manage", grant.permissionMode)
  );
}

/** Whether this grant holds integration admin rights (`capabilities:manage`). */
export function hasIntegrationAdminPermission(
  grant: Pick<AccessGrant, "permissions" | "permissionMode">,
): boolean {
  return hasPermission(grant.permissions, "capabilities:manage", grant.permissionMode);
}

/**
 * Whether this grant may remove an integration, plugin or integration source
 * that `installerSubjectId` added. Integration admins remove anything; a
 * member (`connections:write`) removes only what they added themselves. An
 * unknown installer counts as an admin's.
 */
export function canRemoveIntegration(
  grant: Pick<AccessGrant, "permissions" | "permissionMode" | "subjectId">,
  installerSubjectId: string | null | undefined,
): boolean {
  if (hasIntegrationAdminPermission(grant)) return true;
  return (
    hasIntegrationSetupPermission(grant) &&
    typeof installerSubjectId === "string" &&
    installerSubjectId === grant.subjectId
  );
}

/**
 * The access check of every route that adds or removes an integration
 * (plugins, API integrations, custom MCP servers, integration sources):
 * `connections:write` or `capabilities:manage`. The route still keeps what
 * stays admin work (auto-approval, changing what is already on) behind
 * {@link hasIntegrationAdminPermission}.
 */
export async function requireIntegrationSetupAuthorization(
  c: Context,
  deps: AccessDeps,
  workspaceId: string,
): Promise<AccessGrantAuthorization> {
  const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
  requireResolvedAccessGrantAuthorization(authorization, workspaceId);
  if (hasIntegrationSetupPermission(authorization.grant)) return authorization;
  throw new MissingPermissionRefusal(INTEGRATION_SETUP_PERMISSION);
}

/**
 * Whether this request may change `workspaceId`'s settings, the one decision
 * {@link requireWorkspaceSettingsGrant} enforces. An accepted message records
 * the same answer with its turn's app-action access, so the person's own
 * confirmed chat can change what their own request could, and nothing more.
 */
export async function workspaceSettingsAuthorized(
  deps: Pick<AccessDeps, "db">,
  authorization: AccessGrantAuthorization,
  workspaceId: string,
): Promise<boolean> {
  if (!isResolvedAccessGrantAuthorization(authorization, workspaceId)) return false;
  const { grant } = authorization;
  if (hasPermission(grant.permissions, "workspace:admin")) return true;
  const delegatedHuman = verifiedDelegatedHumanAuthorizations.get(authorization);
  const ownerSettingsCeiling =
    authorization.canonicalManagedHumanSession ||
    verifiedExternalAuthorizations.get(authorization)?.workspaceSettingsCeiling === true ||
    (delegatedHuman !== undefined && delegatedHuman.proof.permissions.includes("workspace:admin"));
  return (
    hasVerifiedOwningUserAuthorization(authorization) &&
    ownerSettingsCeiling &&
    hasPermission(grant.permissions, "workspace:read") &&
    (await resolveNamedManagedPersonalWorkspaceGrant(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: authorization.authenticatedSubjectId,
    })) !== null
  );
}

/** The refusal of {@link requireWorkspaceContributorGrant}, a plain sentence. */
export const WORKSPACE_CONTRIBUTOR_REFUSAL =
  "Only people who can start chats here, acting as themselves, can change this.";

/**
 * Ordinary shared content of a workspace that anyone who works there may
 * change for everyone, like a shared Skill or Knowledge entry: its
 * instructions and the review of the agent's proposed changes to them, a
 * shared workspace's name and its custom model entries. Whoever may change
 * the workspace's settings may (see {@link workspaceSettingsAuthorized});
 * otherwise a person of the organization who can start chats here
 * (`sessions:create`), acting as themselves: signed in, or their own chat or
 * connected agent or personal API key acting for them within what they
 * allowed. Agents' own tokens, organization and workspace API keys, services
 * and people from another product keep their own ways in (agent learning for
 * instructions), so `sessions:create` alone never lets them change these.
 */
export async function workspaceContributionAuthorized(
  deps: Pick<AccessDeps, "db">,
  authorization: AccessGrantAuthorization,
  workspaceId: string,
): Promise<boolean> {
  if (await workspaceSettingsAuthorized(deps, authorization, workspaceId)) return true;
  if (!isResolvedAccessGrantAuthorization(authorization, workspaceId)) return false;
  const { grant } = authorization;
  const metadata = grant.metadata ?? {};
  const person =
    authorization.canonicalLocalHumanSession ||
    (grant.subjectId.startsWith("user:") &&
      (authorization.canonicalManagedHumanSession ||
        isVerifiedDelegatedHumanAuthorization(authorization)));
  return (
    person &&
    grant.principalKind === "human_session" &&
    !grant.serviceInitiator &&
    !grant.serviceInitiatorContext &&
    metadata.turnId === undefined &&
    metadata.attemptId === undefined &&
    hasPermission(grant.permissions, "sessions:create", grant.permissionMode)
  );
}

/** Require {@link workspaceContributionAuthorized}. */
export async function requireWorkspaceContributorGrant(
  c: Context,
  deps: AccessDeps,
  workspaceId: string,
): Promise<AccessGrant> {
  // A first-use external membership holds only the defaults, which never pass
  // this rule (people from another product aren't contributors, and the
  // defaults lack workspace:admin), so a refused request creates nothing.
  const authorization = await accessGrantAuthorization(
    await requireAccessContext(c, deps),
    deps,
    workspaceId,
    undefined,
    { firstUseMembership: true, firstUseRequires: "workspace:admin" },
  );
  const grant = requireResolvedAccessGrantAuthorization(authorization, workspaceId);
  if (await workspaceContributionAuthorized(deps, authorization, workspaceId)) return grant;
  throw new MissingPermissionRefusal("sessions:create", {
    message: WORKSPACE_CONTRIBUTOR_REFUSAL,
  });
}

/**
 * Read by the person and, through app actions, by the agent: why a Personal
 * workspace refuses member changes, and, for someone who can create a chat
 * share link here, what works instead.
 */
export const PERSONAL_WORKSPACE_MEMBERS_MESSAGE =
  "Personal workspaces are private to their owner and can't have other members.";
export const PERSONAL_WORKSPACE_MEMBERS_SHARE_MESSAGE =
  "Personal workspaces are private to their owner and can't have other members. To let someone read a chat from here, create a share link for that chat: anyone with the link can read the conversation up to the moment it was shared.";

/**
 * A member change in a Personal workspace can never succeed, for anyone. Say
 * so plainly to someone who can use the workspace, instead of a missing
 * permission that sends them looking for an administrator. Anyone else keeps
 * the original refusal, so this reveals nothing about other workspaces. The
 * share link is suggested only to someone who can create one: a signed-in
 * person, on a server that allows share links.
 */
async function refuseMembersInPersonalWorkspace(
  c: Context,
  deps: AccessDeps,
  workspaceId: string,
): Promise<void> {
  let grant: AccessGrant;
  try {
    grant = await requireAccessGrant(c, deps, workspaceId);
  } catch {
    return;
  }
  const workspace = await getWorkspace(deps.db, workspaceId);
  if (workspace?.kind === "personal") {
    const canShare =
      deps.settings.privacyChatShareLinksAllowed !== false && grant.subjectId.startsWith("user:");
    throw new HTTPException(403, {
      message: canShare
        ? PERSONAL_WORKSPACE_MEMBERS_SHARE_MESSAGE
        : PERSONAL_WORKSPACE_MEMBERS_MESSAGE,
    });
  }
}

/**
 * Authority for a shared workspace's own Members surface (list, candidates,
 * add, change, remove, and requests to join from Slack). A holder of the
 * requested workspace permission keeps the ordinary grant. Otherwise an active
 * organization owner or administrator, authenticated by the canonical managed
 * cookie, manages any shared workspace in their organization exactly as
 * through the organization control plane, with or without an operational
 * membership row there (`administersWorkspaceThroughOrganization`, the rule
 * the apps read too). Every other principal (API keys, delegated bearers,
 * agents, services, local/configured access) and every Personal workspace
 * keeps the original refusal. The member write functions re-derive the
 * organization role under the organization fence; Slack join requests rely on
 * this check alone.
 */
export async function requireWorkspaceMemberManagementAuthority(
  c: Context,
  deps: AccessDeps,
  workspaceId: string,
  permission: "members:manage" | "workspace:read",
): Promise<{ grant: AccessGrant; organizationAdministrator: boolean }> {
  try {
    return {
      grant: await requireAccessGrant(c, deps, workspaceId, permission),
      organizationAdministrator: false,
    };
  } catch (error) {
    if (!(error instanceof HTTPException) || error.status !== 403) throw error;
    if (permission === "members:manage")
      await refuseMembersInPersonalWorkspace(c, deps, workspaceId);
    const administration = await organizationWorkspaceAdministration(c, deps, workspaceId);
    if (!administration || !administersWorkspaceThroughOrganization(administration.rule)) {
      throw error;
    }
    const { context, workspace } = administration;
    return {
      grant: {
        workspaceId,
        accountId: workspace.accountId,
        subjectId: context.subjectId,
        ...(context.subjectLabel ? { subjectLabel: context.subjectLabel } : {}),
        principalKind: "human_session",
        permissions: ["workspace:read", "members:manage"],
      },
      organizationAdministrator: true,
    };
  }
}

/**
 * Whether this request may change its own grant in the workspace
 * (`changesOwnWorkspaceAccess`): an organization owner or admin signed in as
 * themselves, whatever their workspace grant. The database re-derives the
 * organization role under the organization fence before writing.
 */
export async function requestChangesOwnWorkspaceAccess(
  c: Context,
  deps: AccessDeps,
  workspaceId: string,
): Promise<boolean> {
  const administration = await organizationWorkspaceAdministration(c, deps, workspaceId);
  return administration !== null && changesOwnWorkspaceAccess(administration.rule);
}

/**
 * What the shared workspace-management rules read about a person signed in as
 * themselves, or null for anyone else (keys, tokens, agents) or no workspace.
 */
async function organizationWorkspaceAdministration(
  c: Context,
  deps: AccessDeps,
  workspaceId: string,
): Promise<{
  context: AccessContext;
  workspace: Workspace;
  rule: WorkspaceOrganizationAdministrationInput;
} | null> {
  const context = await requireAccessContext(c, deps);
  const signedInPerson =
    canonicalManagedCookieContexts.has(context) && context.subjectId.startsWith("user:");
  if (!signedInPerson) return null;
  const workspace = await getWorkspace(deps.db, workspaceId);
  if (!workspace) return null;
  return {
    context,
    workspace,
    rule: {
      signedInPerson,
      organizationRole: context.accountGrants.find(
        (candidate) =>
          candidate.accountId === workspace.accountId && candidate.subjectId === context.subjectId,
      )?.role,
      workspaceKind: workspace.kind,
    },
  };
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
async function provisionExternalMemberOnFirstUse(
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
async function applyStatedMembership(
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

async function accessGrantAuthorization(
  context: AccessContext,
  deps: AccessDeps,
  workspaceId: string,
  permission?: Permission,
  options: {
    firstUseMembership?: boolean;
    /**
     * What a first-use membership would need for the request to succeed when
     * the route decides after resolving (no `permission`). First use creates
     * nothing unless the defaults include it.
     */
    firstUseRequires?: Permission;
  } = {},
): Promise<AccessGrantAuthorization> {
  // No named-subject or organization-key fallback may widen verified OAuth
  // bounds. These grants came from this resolution's live native access only.
  if (delegatedHumanContexts.has(context)) {
    const grant = context.workspaceGrants.find(
      (candidate) => candidate.workspaceId === workspaceId,
    );
    if (!grant)
      throw new ClassifiedRefusal(
        403,
        "delegated human workspace access denied",
        "delegated_workspace_grant_missing",
      );
    if (permission) requirePermission(grant, permission);
    return accessGrantAuthorizationFromContext(context, grant);
  }
  const external = externalActorContexts.get(context);
  if (external) {
    if (!organizationWorkspaceInScope(external.workspaceScope, workspaceId)) {
      throw new ClassifiedRefusal(
        403,
        "workspace is outside organization key scope",
        "external_workspace_out_of_scope",
      );
    }
    if (external.permissionMode === "explicit") {
      const workspace = await requireWorkspace(deps.db, workspaceId);
      if (workspace.kind !== "shared" || workspace.accountId !== external.identity.accountId)
        throw new ClassifiedRefusal(
          403,
          "organization policy requires a shared workspace",
          "external_shared_workspace_required",
        );
    }
    const personal =
      workspaceId ===
      (external.linked?.personalWorkspaceId ?? external.identity.personalWorkspaceId);
    const membershipGrant = () =>
      withWorkspaceSubjectRls(deps.db, workspaceId, context.subjectId, (tx) =>
        getWorkspaceGrant(tx, context.subjectId, workspaceId, {
          principalKind: "human_session",
        }),
      );
    let grant: AccessGrant | null = personal
      ? {
          accountId: external.identity.accountId,
          workspaceId,
          subjectId: context.subjectId,
          principalKind: "human_session",
          permissions: [...managedPersonalWorkspacePermissions],
        }
      : await membershipGrant();
    const stated = options.firstUseMembership === true ? external.statedMembership : undefined;
    if (stated) {
      // Request entry only, like first use: a fresh re-check of a live
      // connection applies the stored grant.
      if (
        await applyStatedMembership(deps, context, external, stated, workspaceId, personal, grant)
      )
        grant = await membershipGrant();
    } else if (
      !grant &&
      !personal &&
      options.firstUseMembership === true &&
      (await provisionExternalMemberOnFirstUse(
        deps,
        context,
        external,
        workspaceId,
        permission ?? options.firstUseRequires,
      ))
    ) {
      grant = await membershipGrant();
    }
    if (!grant || grant.accountId !== external.identity.accountId) {
      throw new ClassifiedRefusal(
        403,
        "external workspace access denied",
        "external_workspace_grant_missing",
      );
    }
    // Intersect effective permissions using the existing wildcard/literal
    // semantics on each side independently. Never return workspace:admin
    // unless both sides hold it, and never infer literal secrets:read.
    grant.permissions = Permission.options.filter(
      (value) =>
        hasPermission(grant.permissions, value) &&
        hasPermission(external.permissions, value) &&
        (!external.linked || hasPermission(external.linked.link.permissions, value)),
    );
    if (external.permissionMode === "explicit") {
      grant.permissionMode = "explicit";
      explicitPermissions(grant.permissions);
    }
    grant.metadata = {
      ...grant.metadata,
      externalActor: attributionForExternalContext(context),
    };
    if (permission) requirePermission(grant, permission);
    return accessGrantAuthorizationFromContext(context, grant);
  }
  const organizationKey = accountScopedApiKeyWorkspaceAuthority(context);
  if (organizationKey) {
    const workspace = await getWorkspace(deps.db, workspaceId);
    if (!workspace) throw new HTTPException(404, { message: "workspace not found" });
    const outOfScope =
      workspace.accountId !== organizationKey.accountId
        ? "organization_key_other_account"
        : workspace.kind !== "shared"
          ? "organization_key_shared_workspace_required"
          : !organizationWorkspaceInScope(organizationKey.workspaceScope, workspace.id)
            ? "organization_key_workspace_out_of_scope"
            : null;
    if (outOfScope) {
      throw new ClassifiedRefusal(403, "workspace is outside organization key scope", outOfScope);
    }
    const grant: AccessGrant = {
      accountId: workspace.accountId,
      workspaceId,
      subjectId: context.subjectId,
      ...(context.subjectLabel ? { subjectLabel: context.subjectLabel } : {}),
      principalKind: "api_key",
      permissions: organizationKey.permissions,
      permissionMode: organizationKey.permissionMode,
      ...apiKeyServiceContexts.get(context),
    };
    requirePermission(grant, permission ?? "workspace:read");
    return accessGrantAuthorizationFromContext(context, grant);
  }
  const principalKind = hostedHumanSessionPrincipalKind(context);
  let grant =
    context.workspaceGrants.find((candidate) => candidate.workspaceId === workspaceId) ??
    (await getWorkspaceGrant(
      deps.db,
      context.subjectId,
      workspaceId,
      principalKind ? { principalKind } : undefined,
    ));
  if (grant && isDeveloperSetupApiKeyContext(context)) {
    const authority = accountScopedApiKeyWorkspaceAuthority(context);
    const workspace = await requireWorkspace(deps.db, workspaceId);
    if (!authority || workspace.accountId !== authority.accountId || workspace.kind !== "shared") {
      throw new ClassifiedRefusal(
        403,
        "Developer setup requires a shared organization workspace",
        "developer_setup_shared_workspace_required",
      );
    }
    // A persisted creator/membership grant cannot widen the authenticated key
    // ceiling, including literal secret reads and inherited session authority.
    const storedPermissions = grant.permissions;
    grant = {
      ...grant,
      permissions: Permission.options.filter(
        (value) =>
          value !== "api_keys:manage" &&
          !accountScopedApiKeyWorkspaceExcludedPermissions.has(value) &&
          hasPermission(storedPermissions, value) &&
          hasPermission(authority.permissions, value),
      ),
    };
  }
  if (!grant) {
    const workspace = await getWorkspace(deps.db, workspaceId);
    if (!workspace) {
      throw new HTTPException(404, { message: "workspace not found" });
    }
    const authority = accountScopedApiKeyWorkspaceAuthority(context);
    const requiredWorkspacePermission = permission ?? "workspace:read";
    if (
      authority &&
      workspace.accountId === authority.accountId &&
      workspace.kind === "shared" &&
      hasPermission(authority.permissions, requiredWorkspacePermission)
    ) {
      grant = {
        workspaceId: workspace.id,
        accountId: workspace.accountId,
        subjectId: context.subjectId,
        ...(context.subjectLabel ? { subjectLabel: context.subjectLabel } : {}),
        permissions: authority.permissions,
        principalKind: "api_key",
        ...apiKeyServiceContexts.get(context),
      };
    } else {
      // No grant for this subject here, and no organization key that reaches
      // it: a key or person from another workspace, or a removed member.
      throw new ClassifiedRefusal(403, "workspace access denied", "workspace_grant_missing");
    }
  }
  if (permission) {
    requirePermission(grant, permission);
  }
  return accessGrantAuthorizationFromContext(context, grant);
}

/**
 * Did the managed cookie authenticate this exact native person?
 *
 * A managed human's personal workspace holds only its owner's own
 * `workspace_memberships` row (migrations 1159 and 1231), and the runtime's
 * membership readers never count it, so seams that fence on a row must consult
 * the `organization_memberships.personal_workspace_id` pointer instead. A row
 * admits whoever names its subject; the pointer plus this provenance check
 * admits only the verified owner. `AGENTS.md`
 * scopes that exception tightly: it "derives an owner-only personal-workspace
 * grant only for the canonical managed-cookie (Better Auth) session", and
 * "Bearer/delegated principals, API keys, and account or organization
 * administrators receive no personal-workspace access through that exception."
 *
 * This asks about PROVENANCE, not shape. Inspecting a grant's `principalKind`,
 * `metadata.delegated`, or `serviceInitiator` is not sufficient: a delegated
 * bearer chooses every one of those claims inside its own host-signed token and
 * can name any subject, including the owner's. So the answer comes from
 * {@link canonicalManagedCookieContexts}, stamped only where a Better Auth
 * cookie was actually verified.
 *
 * The subject equality is the second half: the exception is OWNER-only, so the
 * grant must belong to the authenticated human itself, not to some other
 * subject reached from an authenticated session. `user:` excludes machine
 * principals, which can never own an organization membership.
 */
function isCanonicalManagedHumanSession(context: AccessContext, grant: AccessGrant): boolean {
  return (
    canonicalManagedCookieContexts.has(context) &&
    grant.subjectId === context.subjectId &&
    grant.subjectId.startsWith("user:")
  );
}

/**
 * The subject whose inbox this request may read, or null when it has none.
 * A signed-in person (`user:`, no key) requires verified managed-human
 * provenance, including approved native app credentials. The local
 * install's human qualifies only when the in-process local bootstrap produced
 * this context (so a delegated bearer naming `dev` cannot borrow it), with the
 * human-session, non-delegated, non-service, keyless shape of
 * {@link accessContextHasInbox}. An agent acting as a person (verified
 * in-process dispatch) reads that person's inbox within its organization and
 * workspaces: the inbox routes check each item's workspace on this context.
 * An external user (`external_user:`) reads their own inbox only through the
 * organization key that resolved them as an external actor, within that
 * organization; a linked native identity acts as its `user:` person, whose
 * inbox is read by signing in to Opengeni, not through a product's key.
 */
export function inboxSubjectForContext(context: AccessContext): string | null {
  if (!accessContextHasInbox(context)) return null;
  if (context.subjectId.startsWith("user:")) {
    return canonicalManagedCookieContexts.has(context) || delegatedHumanContexts.has(context)
      ? context.subjectId
      : null;
  }
  if (context.subjectId.startsWith("external_user:")) {
    const external = externalActorContexts.get(context);
    return external && !external.linked && external.identity.subjectId === context.subjectId
      ? context.subjectId
      : null;
  }
  return canonicalLocalHumanContexts.has(context) &&
    context.workspaceGrants.every((grant) => isCanonicalLocalHumanSession(context, grant))
    ? context.subjectId
    : null;
}

function isCanonicalLocalHumanSession(context: AccessContext, grant: AccessGrant): boolean {
  return (
    canonicalLocalHumanContexts.has(context) &&
    context.mode === "local" &&
    context.subjectId === "dev" &&
    grant.subjectId === context.subjectId &&
    grant.principalKind === "human_session" &&
    grant.metadata?.delegated !== true &&
    !grant.serviceInitiator
  );
}

function hostedHumanSessionPrincipalKind(context: AccessContext): "human_session" | undefined {
  if (context.mode !== "managed" || context.workspaceGrants.length === 0) {
    return undefined;
  }
  return context.workspaceGrants.every(
    (grant) =>
      grant.principalKind === "human_session" &&
      grant.metadata?.delegated !== true &&
      !grant.serviceInitiator,
  )
    ? "human_session"
    : undefined;
}

export function requirePermission(grant: AccessGrant, permission: Permission): void {
  if (grant.permissionMode === "explicit") explicitPermissions(grant.permissions);
  if (!hasPermission(grant.permissions, permission)) {
    throw new MissingPermissionRefusal(permission);
  }
}

/**
 * Require a permission to be present literally on the grant. This deliberately
 * does not expand workspace:admin or deprecated aliases and is reserved for
 * authorities, such as plaintext secret reads, that old broad grants must not
 * acquire implicitly.
 */
export function requireLiteralPermission(grant: AccessGrant, permission: Permission): void {
  if (!hasLiteralPermission(grant.permissions, permission)) {
    throw new MissingPermissionRefusal(permission);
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
    grantsPersonalIntegrationSetup(permissions, permission);
  if (permissionMode === "explicit" || explicitPermissionSets.has(permissions)) return granted;
  // Variable-set metadata, plaintext read, write/rotation, attachment, and
  // runtime use are independent capabilities. Deprecated broad permissions
  // remain parseable but do not imply any of the exact permissions.
  return granted || permissions.includes("workspace:admin");
}

/**
 * `connections:write` (connect accounts, including one's own) includes the
 * narrow personal setup permission, so roles, keys and policies that hold it
 * keep their meaning when a route asks for `connections:personal`.
 */
function grantsPersonalIntegrationSetup(
  permissions: readonly Permission[],
  permission: Permission,
): boolean {
  return (
    permission === PERSONAL_INTEGRATION_SETUP_PERMISSION &&
    permissionSetCovers(permissions, permission)
  );
}

/** A ceiling (organization key policy) covers a requested permission. */
const ceilingCovers = (ceiling: readonly Permission[], permission: Permission): boolean =>
  permissionSetCovers(ceiling, permission);

/**
 * Refuse a delegation that states a permission the ceiling does not hold. A
 * deprecated name keeps its exact meaning here, as it does for every legacy
 * requirement (Q-16), so it is refused even when the ceiling holds its
 * canonical equivalent; the refusal then names that equivalent so the caller
 * can state it instead.
 */
function requirePermissionsWithinCeiling(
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

async function resolveAccessContext(c: Context, deps: AccessDeps): Promise<AccessContext | null> {
  accessResolvedRequests.add(c.req.raw);
  const delegatedHuman = verifiedDelegatedHumanAuthorizationForRequest(c.req.raw);
  if (delegatedHuman) return resolveDelegatedHumanAccessContext(deps, delegatedHuman);
  const service = serviceInitiatorFromHeaders(c.req.raw.headers);
  if (service) {
    if (deps.settings.productAccessMode === "local") {
      throw new HTTPException(422, {
        message: "service initiator headers require an organization or workspace API key",
      });
    }
    const context = await apiKeyAccessContext(c, deps, deps.settings.productAccessMode);
    if (!context) {
      throw new HTTPException(422, {
        message: "service initiator headers require an organization or workspace API key",
      });
    }
    return context;
  }
  if (c.req.header("x-opengeni-external-actor") !== undefined) {
    if (deps.settings.productAccessMode === "local") {
      throw new HTTPException(401, {
        message: "external actors require organization key authentication",
      });
    }
    return apiKeyAccessContext(c, deps, deps.settings.productAccessMode);
  }
  if (deps.settings.productAccessMode === "local") {
    const delegated = await delegatedAccessContext(c, deps, "local");
    if (delegated) {
      return delegated;
    }
    const context = await bootstrapWorkspace(deps.db, {
      accountExternalSource: "opengeni:local",
      accountExternalId: "default",
      accountName: "Local",
      workspaceExternalSource: "opengeni:local",
      workspaceExternalId: "default",
      workspaceName: "Local",
      subjectId: "dev",
      subjectLabel: "Local dev",
    });
    canonicalLocalHumanContexts.add(context);
    markAppCredentialGrants(context);
    return context;
  }

  if (deps.settings.productAccessMode === "configured") {
    const delegated = await delegatedAccessContext(c, deps, "configured");
    if (delegated) {
      return delegated;
    }
    const apiKey = await apiKeyAccessContext(c, deps, "configured");
    if (apiKey) {
      return apiKey;
    }
    if (deps.settings.delegationSecret) {
      return null;
    }
    return await bootstrapWorkspace(deps.db, {
      accountExternalSource: "opengeni:configured",
      accountExternalId: "default",
      accountName: "Configured",
      workspaceExternalSource: "opengeni:configured",
      workspaceExternalId: "default",
      workspaceName: "Configured",
      subjectId: configuredSubject(c),
      subjectLabel: "Configured key",
    });
  }

  const bearer = bearerToken(c);
  if (bearer) {
    if (bearer.startsWith(NATIVE_APP_CREDENTIAL_PREFIX)) {
      // A native app account: the person approved this device from a signed-in
      // browser, so it carries the same human authority as that browser.
      if (!deps.managedAuth) return null;
      const session = await getNativeAppManagedSession(deps.managedAuth, bearer, deps.db, {
        request: c.req.raw,
        appendSetCookie: (cookie) => c.header("set-cookie", cookie, { append: true }),
      });
      if (!session?.user) return null;
      const context = await ensureManagedAccessForUser(deps.db, {
        userId: session.user.id,
        email: session.user.email,
        name: session.user.name,
        emailVerified: session.user.emailVerified,
        provisionFallbackOrganization: false,
        bindPendingInvitations: false,
      });
      canonicalManagedCookieContexts.add(context);
      stampManagedHumanClient(context, session.user.id, session.session, "native_bearer");
      markAppCredentialGrants(context);
      recordUserPresence(c, deps, context.subjectId);
      return context;
    }
    const delegated = await delegatedAccessContext(c, deps, "managed", bearer);
    if (delegated) {
      return delegated;
    }
    const apiKey = await apiKeyAccessContext(c, deps, "managed");
    if (apiKey) {
      return apiKey;
    }
  }

  if (deps.managedAuth) {
    const session = await getManagedSession(c, deps.managedAuth, {
      db: deps.db,
      sessionSetMode: deps.settings.managedAuthSessionSetMode,
      sessionAdapter: deps.managedAuthSessionAdapter,
    });
    if (session?.user) {
      // THE canonical managed-cookie (Better Auth) branch, and the only place
      // that may stamp a context as such. Every `return` above this point leaves
      // its context unstamped, so the owner-only personal-workspace exception
      // fails closed for them without depending on an exclusion list.
      const context = await ensureManagedAccessForUser(deps.db, {
        userId: session.user.id,
        email: session.user.email,
        name: session.user.name,
        emailVerified: session.user.emailVerified,
        provisionFallbackOrganization: false,
        bindPendingInvitations: false,
      });
      canonicalManagedCookieContexts.add(context);
      stampManagedHumanClient(context, session.user.id, session.session, "cookie");
      const authSessionId = (session as { session?: { id?: unknown } }).session?.id;
      const authUserId = (session as { user?: { id?: unknown } }).user?.id;
      if (typeof authSessionId === "string" && typeof authUserId === "string")
        managedCookieSessions.set(context, { authUserId, authSessionId });
      markAppCredentialGrants(context);
      recordUserPresence(c, deps, context.subjectId);
      return context;
    }
  }

  return null;
}

async function resolveDelegatedHumanAccessContext(
  deps: AccessDeps,
  proof: DelegatedHumanAuthorization,
): Promise<AccessContext> {
  if (deps.settings.productAccessMode === "local") {
    throw new HTTPException(403, {
      message: "delegated humans require native organization access",
    });
  }
  if (workspaceExternalPersonProofs.has(proof)) {
    const workspaceId =
      proof.workspaceScope.kind === "selected" && proof.workspaceScope.workspaceIds.length === 1
        ? proof.workspaceScope.workspaceIds[0]
        : null;
    if (!workspaceId)
      throw new HTTPException(403, { message: "this person's workspace is unavailable" });
    const grant = await withWorkspaceSubjectRls(
      deps.db,
      workspaceId,
      proof.subjectId,
      async (tx) => {
        if (
          !(await subjectHasLiveWorkspaceAuthorityInScope(tx, {
            accountId: proof.organizationId,
            workspaceId,
            subjectId: proof.subjectId,
          }))
        )
          return null;
        const membership = await getWorkspaceGrant(tx, proof.subjectId, workspaceId, {
          principalKind: "human_session",
        });
        if (membership) return membership;
        // Otherwise only the person's own workspace, as their active
        // organization membership names it: the same access their own
        // requests get there.
        if (
          (await externalPersonPersonalWorkspaceId(tx, {
            accountId: proof.organizationId,
            subjectId: proof.subjectId,
          })) !== workspaceId
        )
          return null;
        const own: AccessGrant = {
          accountId: proof.organizationId,
          workspaceId,
          subjectId: proof.subjectId,
          principalKind: "human_session",
          permissions: [...managedPersonalWorkspacePermissions],
        };
        return own;
      },
    );
    if (!grant || grant.accountId !== proof.organizationId)
      throw new HTTPException(403, { message: "this person can no longer use this workspace" });
    const bounded = Object.freeze({
      ...withOutsideAgentMetadata(grant, proof),
      permissionMode: "explicit" as const,
      permissions: Object.freeze(
        explicitPermissions(
          Permission.options.filter(
            (permission) =>
              hasPermission(grant.permissions, permission) &&
              hasPermission(proof.permissions, permission, "explicit"),
          ),
        ),
      ) as Permission[],
    });
    const accountGrant = Object.freeze({
      accountId: proof.organizationId,
      subjectId: proof.subjectId,
      permissions: Object.freeze([] as Permission[]) as Permission[],
    });
    const context: AccessContext = Object.freeze({
      mode: "managed",
      subjectId: proof.subjectId,
      accountGrants: Object.freeze([accountGrant]) as AccountGrant[],
      workspaceGrants: Object.freeze([bounded]) as AccessGrant[],
      defaultAccountId: proof.organizationId,
      defaultWorkspaceId: workspaceId,
    });
    delegatedHumanContexts.set(context, proof);
    return context;
  }
  const userId = proof.subjectId.slice("user:".length);
  const profiles = await getManagedUserProfilesByIds(deps.db, [userId]);
  const parsedProfile = delegatedHumanProfileSchema.safeParse(
    profiles.length === 1 && profiles[0]?.id === userId ? profiles[0] : null,
  );
  if (!parsedProfile.success)
    throw new HTTPException(403, { message: "delegated native person is unavailable" });
  const profile = parsedProfile.data;
  const live = await ensureManagedAccessForUser(deps.db, {
    userId: profile.id,
    email: profile.email,
    name: profile.name ?? "",
    provisionFallbackOrganization: false,
    bindPendingInvitations: false,
  });
  const accounts = live.accountGrants.filter((grant) => grant.accountId === proof.organizationId);
  if (
    live.mode !== "managed" ||
    live.subjectId !== proof.subjectId ||
    accounts.length !== 1 ||
    live.accountGrants.some((grant) => grant.subjectId !== proof.subjectId) ||
    live.workspaceGrants.some(
      (grant) =>
        grant.subjectId !== proof.subjectId ||
        grant.principalKind !== "human_session" ||
        grant.metadata?.delegated === true ||
        grant.serviceInitiator ||
        grant.serviceInitiatorContext,
    )
  ) {
    throw new HTTPException(403, { message: "delegated native person authority is unavailable" });
  }
  const verifiedPermissions = [...proof.permissions];
  // The person's own role expands as usual; the connection's access setting is
  // literal, and so is the result: workspace:admin in a Custom setting is never
  // a wildcard for the permissions the person left out.
  const intersectWorkspacePermissions = (permissions: Permission[]) =>
    explicitPermissions(
      Permission.options.filter(
        (permission) =>
          hasPermission(permissions, permission) &&
          hasPermission(verifiedPermissions, permission, "explicit"),
      ),
    );
  const accountGrant: AccountGrant = {
    ...accounts[0]!,
    // Organization/billing authority must be literal on BOTH sides, and so is
    // the result: a workspace:admin entry here never reads as account:admin or
    // billing to a later permission check.
    permissions: explicitPermissions(
      Permission.options.filter(
        (permission) =>
          hasLiteralPermission(accounts[0]!.permissions, permission) &&
          hasLiteralPermission(verifiedPermissions, permission),
      ),
    ),
  };
  const workspaceGrants = live.workspaceGrants
    .filter(
      (grant) =>
        grant.accountId === proof.organizationId &&
        delegatedHumanWorkspaceAllowed(proof, grant.workspaceId),
    )
    .map((grant) => ({
      ...withOutsideAgentMetadata(grant, proof),
      permissions: intersectWorkspacePermissions(grant.permissions),
      permissionMode: "explicit" as const,
    }));
  // Proof-bearing authority cannot be changed in place and then reused as if
  // the resolver had authenticated a different subject, scope or ceiling.
  for (const grant of [accountGrant, ...workspaceGrants]) {
    Object.freeze(grant.permissions);
    Object.freeze(grant);
  }
  const context: AccessContext = {
    mode: "managed",
    subjectId: proof.subjectId,
    ...(live.subjectLabel ? { subjectLabel: live.subjectLabel } : {}),
    accountGrants: [accountGrant],
    workspaceGrants,
    defaultAccountId: proof.organizationId,
    defaultWorkspaceId:
      workspaceGrants.find((grant) => grant.workspaceId === live.defaultWorkspaceId)?.workspaceId ??
      workspaceGrants[0]?.workspaceId ??
      null,
  };
  Object.freeze(context.accountGrants);
  Object.freeze(context.workspaceGrants);
  Object.freeze(context);
  delegatedHumanContexts.set(context, proof);
  delegatedHumanProfiles.set(context, Object.freeze(profile));
  return context;
}

/**
 * Presence counts people, so only the verified managed browser-session branch
 * reports it, and only for a request the console marked as human activity (a
 * visible tab with recent interaction). Each request counts once: an SSE
 * stream's periodic reauthorization reuses its original request.
 */
const presenceRecordedRequests = new WeakSet<Request>();
function recordUserPresence(c: Context, deps: AccessDeps, subjectId: string): void {
  if (!deps.userPresence) return;
  if (c.req.header(OPENGENI_USER_ACTIVITY_HEADER) !== OPENGENI_USER_ACTIVITY_ACTIVE) return;
  if (presenceRecordedRequests.has(c.req.raw)) return;
  presenceRecordedRequests.add(c.req.raw);
  deps.userPresence.touch(subjectId);
}

async function apiKeyAccessContext(
  c: Context,
  deps: AccessDeps,
  mode: "configured" | "managed",
): Promise<AccessContext | null> {
  const bearer = bearerToken(c);
  if (!bearer) {
    return null;
  }
  const apiKey = await findActiveApiKeyByHash(deps.db, await sha256Hex(bearer));
  if (!apiKey) {
    return null;
  }
  // Verified at request entry (stampPersonalApiKeyRequest) and resolved as
  // its owner; reaching here means that step did not run. Never fall back to
  // a key-shaped principal.
  if (apiKey.credentialKind === "personal") {
    throw new HTTPException(401, { message: "personal API key could not be verified" });
  }
  // A suspended organization's API keys stop working.
  await assertOrganizationNotSuspended(deps.db, { accountId: apiKey.accountId });
  const externalHeader = c.req.header("x-opengeni-external-actor");
  const service = serviceInitiatorFromHeaders(c.req.raw.headers);
  if (
    service &&
    apiKey.credentialKind !== "organization" &&
    apiKey.credentialKind !== "workspace"
  ) {
    throw new HTTPException(422, {
      message: "service initiator headers require an organization or workspace API key",
    });
  }
  if (externalHeader !== undefined) {
    if (apiKey.workspaceId !== null || apiKey.credentialKind !== "organization") {
      throw new HTTPException(403, { message: "external actors require an organization key" });
    }
    let selection: ExternalActorSelection;
    try {
      if (externalHeader.length > 16384) throw new Error("oversize");
      selection = ExternalActorSelection.parse(JSON.parse(decodeURIComponent(externalHeader)));
    } catch {
      throw new HTTPException(400, { message: "invalid external actor selection" });
    }
    // Display details (name, email) are never part of the identity.
    const { identity: actorIdentity, profile: actorProfile } = splitExternalIdentityProfile(
      selection.identity,
    );
    const statedPermissions =
      selection.mode === "external" && selection.membership
        ? [...new Set(selection.membership.permissions)].sort()
        : null;
    // Plain external requests may admit the user (first use or a stated
    // membership), so they order themselves against every removal.
    const admits = selection.mode === "external" && !service;
    let identity: ExternalIdentity;
    let revocationWatermark: string | null = null;
    try {
      // A known user reads its identity under the membership fence held
      // shared: ordered against every lifecycle writer and revoke (they hold
      // it exclusively), but not against the organization's other requests,
      // which would otherwise authenticate one at a time. Migration 1343
      // activates the read; retain the prior grant-state fallback for rolling
      // compatibility and first-use provisioning.
      const known = await withAccountRls(deps.db, apiKey.accountId, async (tx) => {
        if (!(await externalIdentityReadGranted(tx))) return null;
        await lockExternalWorkspaceMembershipLifecycleShared(tx, apiKey.accountId);
        const existing = await readExternalIdentity(tx, {
          accountId: apiKey.accountId,
          ...actorIdentity,
        });
        if (!existing) return null;
        // Under the same fence as every revoke: a revoke stamped above this
        // watermark happened after this request authenticated.
        return {
          identity: existing,
          revocationWatermark: admits ? await readExternalWorkspaceRevocationWatermark(tx) : null,
        };
      });
      ({ identity, revocationWatermark } =
        known ??
        (await withAccountRls(deps.db, apiKey.accountId, async (tx) => {
          // First use provisions the identity. Provisioning locks the live
          // membership after its identity lock. Claim the lifecycle prefix
          // first so a membership-fenced session writer can recheck that
          // identity without a lock inversion.
          await lockExternalWorkspaceMembershipLifecycle(tx, apiKey.accountId);
          const ensured = await ensureExternalIdentity(tx, {
            accountId: apiKey.accountId,
            ...actorIdentity,
          });
          return {
            identity: ensured,
            revocationWatermark: admits ? await readExternalWorkspaceRevocationWatermark(tx) : null,
          };
        })));
    } catch (error) {
      if (nestedPostgresSqlState(error) === "42501") {
        throw new HTTPException(403, { message: "external identity is unavailable" });
      }
      throw new HTTPException(503, { message: "external identity authority is unavailable" });
    }
    // Console shows the product's own user id beside the end user's sessions.
    // Display only and best effort: it never delays or fails authentication.
    void rememberEndUserLabel(deps.db, {
      accountId: identity.accountId,
      subjectId: identity.subjectId,
      source: identity.source,
      externalId: identity.externalId,
      ...actorProfile,
    });
    const linked =
      selection.mode === "linked_native"
        ? // Its own transaction, which only reads: the fence held shared
          // orders it against every link and membership change without
          // queueing the organization's other requests behind it.
          await resolveExternalIdentityLink(
            deps.db,
            {
              identity,
              linkId: selection.linkId,
              expectedRevision: selection.expectedLinkRevision,
            },
            { membershipFence: "shared" },
          )
        : null;
    if (selection.mode === "linked_native" && !linked)
      throw new HTTPException(403, { message: "Native identity link is unavailable or changed" });
    const effectiveSubjectId = linked?.link.nativeSubjectId ?? identity.subjectId;
    const context: AccessContext = {
      mode,
      subjectId: effectiveSubjectId,
      accountGrants: [
        { accountId: identity.accountId, subjectId: effectiveSubjectId, permissions: [] },
      ],
      workspaceGrants: [],
      defaultAccountId: identity.accountId,
      defaultWorkspaceId: null,
    };
    externalActorContexts.set(context, {
      identity,
      keyId: apiKey.id,
      permissions:
        apiKey.permissionMode === "explicit"
          ? explicitPermissions([...apiKey.permissions])
          : [...apiKey.permissions],
      workspaceScope: apiKey.workspaceScope ?? { kind: "all" },
      permissionMode: apiKey.permissionMode ?? "legacy",
      ...(linked ? { linked } : {}),
      firstUseMembership: selection.mode !== "linked_native" && !linked && !service,
      revocationWatermark,
      ...(statedPermissions && revocationWatermark !== null && !service
        ? {
            statedMembership: {
              permissions: statedPermissions,
              revocationWatermark,
              applied: new Map<string, Promise<void>>(),
            },
          }
        : {}),
    });
    if (organizationApiKeyAccess(apiKey.permissions) === "developer_setup") {
      developerSetupApiKeyContexts.add(context);
    }
    return context;
  }
  const subjectId = `api_key:${apiKey.id}`;
  const accountPermissions = apiKey.workspaceId
    ? apiKey.permissions.filter(
        (permission) => permission === "billing:read" || permission === "billing:manage",
      )
    : apiKey.permissions.filter((permission) =>
        accountScopedApiKeyAccountPermissions.has(permission),
      );
  const context: AccessContext = {
    mode,
    subjectId,
    subjectLabel: apiKey.name,
    accountGrants: [
      {
        accountId: apiKey.accountId,
        subjectId,
        subjectLabel: apiKey.name,
        permissions: accountPermissions,
      },
    ],
    workspaceGrants: apiKey.workspaceId
      ? [
          {
            workspaceId: apiKey.workspaceId,
            accountId: apiKey.accountId,
            subjectId,
            subjectLabel: apiKey.name,
            permissions: apiKey.permissions,
            principalKind: "api_key",
            ...service,
          },
        ]
      : [],
    defaultAccountId: apiKey.accountId,
    defaultWorkspaceId: apiKey.workspaceId,
  };
  if (service) apiKeyServiceContexts.set(context, service);
  if (
    apiKey.credentialKind === "organization" &&
    organizationApiKeyAccess(apiKey.permissions) === "developer_setup"
  ) {
    developerSetupApiKeyContexts.add(context);
  }
  if (apiKey.workspaceId === null && apiKey.credentialKind === "organization") {
    accountScopedApiKeyContexts.set(
      context,
      Object.freeze({
        accountId: apiKey.accountId,
        workspaceScope: apiKey.workspaceScope ?? { kind: "all" as const },
        permissionMode: apiKey.permissionMode ?? "legacy",
        permissions: Object.freeze(
          apiKey.permissions.filter(
            (permission) => !accountScopedApiKeyWorkspaceExcludedPermissions.has(permission),
          ),
        ),
      }),
    );
  }
  // Report the exact stamped authority consumed by accessGrantAuthorization,
  // rather than re-deriving organization-key permissions from a separate rule.
  // This projection is never an authorization input, and the asUser branch
  // above deliberately omits it instead of advertising the service's authority.
  const authority = accountScopedApiKeyWorkspaceAuthority(context);
  const workspaceGrant =
    apiKey.credentialKind === "workspace" ? context.workspaceGrants[0] : undefined;
  const workspacePermissions = authority?.permissions ?? workspaceGrant?.permissions;
  if (workspacePermissions) {
    context.credential = {
      kind: authority ? "organization_api_key" : "workspace_api_key",
      ...(authority ? { access: organizationApiKeyAccess(apiKey.permissions) } : {}),
      accountId: apiKey.accountId,
      workspaceId: apiKey.workspaceId,
      effectiveWorkspacePermissions: Permission.options.filter(
        (permission) =>
          !(developerSetupApiKeyContexts.has(context) && permission === "api_keys:manage") &&
          !accountScopedApiKeyWorkspaceExcludedPermissions.has(permission) &&
          hasPermission(workspacePermissions, permission),
      ),
      ...(authority ? { policy: apiKey.policy, workspaceScope: authority.workspaceScope } : {}),
      note: authority
        ? `These permissions apply to ${authority.workspaceScope.kind === "all" ? "every" : "selected"} shared workspace${authority.workspaceScope.kind === "all" ? "" : "s"} in this organization, not Personal workspaces. workspaceGrants need not enumerate them; accountGrants report organization-level permissions. asUser requests also require user authority.`
        : "These permissions apply only to the workspace identified by workspaceId; they grant no organization-wide workspace authority.",
    };
  }
  return context;
}

async function delegatedAccessContext(
  c: Context,
  deps: AccessDeps,
  mode: "local" | "configured" | "managed",
  token = bearerToken(c),
): Promise<AccessContext | null> {
  const delegationSecrets = resolveFirstPartyDelegationVerificationSecrets(deps.settings);
  if (!token || delegationSecrets.length === 0) {
    return null;
  }
  const payload = await verifyDelegatedAccessToken(delegationSecrets, token);
  if (!payload) {
    return null;
  }
  const restricted = payload.credentialRestriction === "developer_setup";
  const workspacePermissions = restricted
    ? payload.permissions.filter(isDeveloperSetupDelegatedPermissionAllowed)
    : payload.permissions;
  const workspaceGrant: AccessGrant = {
    workspaceId: payload.workspaceId,
    accountId: payload.accountId,
    subjectId: payload.subjectId,
    ...(payload.subjectLabel ? { subjectLabel: payload.subjectLabel } : {}),
    permissions: workspacePermissions,
    principalKind: payload.principalKind,
    // sessionId is worker-asserted (HMAC-signed token claim), not agent
    // controlled; it scopes session-bound MCP tools such as goal management.
    metadata: {
      delegated: true,
      ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
      ...(payload.firstPartyMcpTools !== undefined
        ? { firstPartyMcpTools: payload.firstPartyMcpTools }
        : {}),
      ...(payload.nestedAgentDepth !== undefined
        ? { nestedAgentDepth: payload.nestedAgentDepth }
        : {}),
      ...(payload.effectiveMaxNestedAgentDepth !== undefined
        ? { effectiveMaxNestedAgentDepth: payload.effectiveMaxNestedAgentDepth }
        : {}),
      // Caller identity: the turn that minted this token. Tools classify the
      // CALLER from this instead of re-reading the live active pointer.
      ...(payload.turnId ? { turnId: payload.turnId } : {}),
      ...(payload.attemptId ? { attemptId: payload.attemptId } : {}),
      ...(payload.executionGeneration ? { executionGeneration: payload.executionGeneration } : {}),
      // The machine running the token holder's process (a `run_on` exec),
      // when it is not the session's active sandbox.
      ...(payload.executionSandboxId ? { executionSandboxId: payload.executionSandboxId } : {}),
    },
    ...(payload.serviceInitiator ? { serviceInitiator: payload.serviceInitiator } : {}),
    ...(payload.serviceInitiatorContext
      ? { serviceInitiatorContext: payload.serviceInitiatorContext }
      : {}),
  };
  // An agent's token never exercises an organization power beyond what the
  // one who started its turn holds in the organization right now, whatever
  // its chat's permissions say. Read only when the token carries one, and
  // only where organizations have members (local and configured access have
  // one built-in person who holds everything). These grants are legacy-mode,
  // where `hasPermission` lets `workspace:admin` cover organization powers:
  // organization checks must stay literal (`includes`) for the cap to hold.
  const initiatorHolds =
    mode === "managed" &&
    payload.principalKind === "agent_attempt" &&
    (restricted ? workspacePermissions : payload.permissions).some((permission) =>
      agentOrganizationPowers.has(permission),
    )
      ? await agentTurnInitiatorOrganizationPermissions(deps, workspaceGrant)
      : null;
  const withinInitiator = (permissions: Permission[], powers: ReadonlySet<Permission>) =>
    initiatorHolds === null
      ? permissions
      : permissions.filter(
          (permission) =>
            !powers.has(permission) ||
            hasLiteralPermission(initiatorHolds, permission) ||
            hasLiteralPermission(initiatorHolds, "account:admin"),
        );
  workspaceGrant.permissions = withinInitiator(
    workspacePermissions,
    agentWorkspaceOrganizationPowers,
  );
  const organizationPermissions = restricted
    ? []
    : withinInitiator(payload.permissions, agentOrganizationPowers);
  const context: AccessContext = {
    mode,
    subjectId: payload.subjectId,
    ...(payload.subjectLabel ? { subjectLabel: payload.subjectLabel } : {}),
    accountGrants: [
      {
        accountId: payload.accountId,
        subjectId: payload.subjectId,
        ...(payload.subjectLabel ? { subjectLabel: payload.subjectLabel } : {}),
        permissions: organizationPermissions,
      },
    ],
    workspaceGrants: [workspaceGrant],
    defaultAccountId: payload.accountId,
    defaultWorkspaceId: payload.workspaceId,
  };
  if (restricted) developerSetupApiKeyContexts.add(context);
  if (initiatorHolds !== null && !restricted) {
    const withheld = payload.permissions.filter(
      (permission) => !organizationPermissions.includes(permission),
    );
    if (withheld.length > 0) agentWithheldOrganizationPowers.set(context, new Set(withheld));
  }
  return context;
}

function configuredSubject(c: Context): string {
  const header = c.req.header("x-opengeni-subject");
  return header && header.trim().length > 0 ? `configured:${header.trim()}` : "configured:key";
}

function bearerToken(c: Context): string | null {
  const authorization = c.req.header("authorization");
  return authorization?.startsWith(bearerPrefix) ? authorization.slice(bearerPrefix.length) : null;
}
