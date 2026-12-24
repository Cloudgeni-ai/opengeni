import {
  type AccessContext,
  type Permission,
  type Workspace,
  type WorkspaceOrganizationAdministrationInput,
  changesOwnWorkspaceAccess,
} from "@opengeni/contracts";
import { getWorkspace } from "@opengeni/db";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  type AccessDeps,
  type AccessGrantAuthorization,
  authorizationContexts,
  canonicalManagedCookieContexts,
  externalActorContexts,
  resolvedAccessGrantAuthorizations,
} from "./access-context";
import { accountScopedApiKeyWorkspaceAuthority, organizationWorkspaceInScope } from "./api-key";
import { accessGrantAuthorizationFromContext, requireAccessContext } from "./context";
import { delegatedHumanContexts, workspaceExternalPersonProofs } from "./delegated-human";
import { hasLiteralPermission, hasPermission } from "./permission-checks";
import { MissingPermissionRefusal } from "./permission-refusal";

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
export async function organizationWorkspaceAdministration(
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
