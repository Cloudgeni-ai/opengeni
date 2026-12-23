import { resolveFirstPartyDelegationVerificationSecrets } from "@opengeni/config";
import {
  type AccessContext,
  type AccessGrant,
  OPENGENI_USER_ACTIVITY_ACTIVE,
  OPENGENI_USER_ACTIVITY_HEADER,
  Permission,
  accessContextHasInbox,
  verifyDelegatedAccessToken,
} from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  ensureManagedAccessForUser,
  getWorkspace,
  getWorkspaceGrant,
  managedPersonalWorkspacePermissions,
  requireWorkspace,
  withWorkspaceSubjectRls,
} from "@opengeni/db";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  NATIVE_APP_CREDENTIAL_PREFIX,
  getManagedSession,
  getNativeAppManagedSession,
  requestCarriesManagedSignInCookie,
} from "../managed-session";
import {
  type AccessDeps,
  type AccessGrantAuthorization,
  accessResolvedRequests,
  accountScopedApiKeyWorkspaceExcludedPermissions,
  appCredentialGrants,
  authorizationContexts,
  bearerToken,
  canonicalManagedCookieContexts,
  configuredSubject,
  developerSetupApiKeyContexts,
  externalActorContexts,
  resolvedAccessGrantAuthorizations,
} from "./access-context";
import {
  accountScopedApiKeyWorkspaceAuthority,
  apiKeyAccessContext,
  apiKeyServiceContexts,
  organizationWorkspaceInScope,
} from "./api-key";
import {
  type VerifiedDelegatedHumanContext,
  delegatedHumanContexts,
  delegatedHumanProfiles,
  delegatedHumanWorkspaceAllowed,
  resolveDelegatedHumanAccessContext,
  verifiedDelegatedHumanAuthorizationForRequest,
  verifiedDelegatedHumanAuthorizations,
} from "./delegated-human";
import {
  developerSetupAuthorizations,
  developerSetupGrants,
  isDeveloperSetupApiKeyContext,
  isDeveloperSetupDelegatedPermissionAllowed,
} from "./developer-setup";
import {
  applyStatedMembership,
  attributionForExternalContext,
  provisionExternalMemberOnFirstUse,
  verifiedExternalAuthorizations,
} from "./external-actor";
import { managedCookieSessions, stampManagedHumanClient } from "./managed-human";
import {
  agentOrganizationPowers,
  agentTurnInitiatorOrganizationPermissions,
  agentWithheldOrganizationPowers,
  agentWorkspaceOrganizationPowers,
  verifiedOrganizationServiceAuthorizations,
} from "./organization-permissions";
import {
  explicitPermissions,
  hasLiteralPermission,
  hasPermission,
  requirePermission,
} from "./permission-checks";
import { AuthenticationRequiredRefusal, ClassifiedRefusal } from "./permission-refusal";
import { serviceInitiatorFromHeaders } from "./service-initiator";
import { carryTurnPersonLimit } from "./turn-person";

const accessContextByRequest = new WeakMap<Request, Promise<AccessContext | null>>();

// Only bounded reads reuse workspace admission. Writers and explicit fresh
// checks must observe authority changes made during their own operation.
// No result survives its Request; permissions are checked at every call site.
const readGrantsByRequest = new WeakMap<
  Request,
  WeakMap<object, Map<string, AccessGrantAuthorization>>
>();

// Requests whose resolved credential is an agent attempt's, for error mapping
// that must not reinterpret a failure of any other caller.
const agentAttemptRequests = new WeakSet<Request>();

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

const canonicalLocalHumanContexts = new WeakSet<AccessContext>();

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
  const inWorkspace = (candidate: AccessGrant) => candidate.workspaceId === workspaceId;
  const agent = context.workspaceGrants.find(
    (candidate) => inWorkspace(candidate) && candidate.principalKind === "agent_attempt",
  );
  if (agent) {
    // A fresh copy of an agent's token knows nothing of its turn's person.
    const entered = await accessContextByRequest.get(c.req.raw);
    carryTurnPersonLimit(entered?.workspaceGrants.find(inWorkspace), agent);
  }
  return (await accessGrantAuthorization(context, deps, workspaceId, permission)).grant;
}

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

export function isResolvedAccessGrantAuthorization(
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

export async function accessGrantAuthorization(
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
