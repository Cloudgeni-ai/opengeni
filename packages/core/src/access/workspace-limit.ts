import type { AccessContext, OrganizationWorkspaceScope } from "@opengeni/contracts";
import {
  type AccessGrantAuthorization,
  authorizationContexts,
  type DelegatedHumanAuthorization,
  externalActorContexts,
} from "./access-context";
import { accountScopedApiKeyWorkspaceAuthority, organizationWorkspaceInScope } from "./api-key";
import { delegatedHumanAccessSetting, inChatPersonProofs } from "./delegated-human";
import { ClassifiedRefusal } from "./permission-refusal";

/* ----------------------------------------------------------------------------
   The workspaces a credential was limited to: an organization key, a personal
   key or a connected agent set to selected workspaces. Workspace grants carry
   that limit already. Organization routes that act on a workspace, or on
   something that reaches workspaces, check it here, because the organization
   grant alone says nothing about it.

   A person signed in as themselves has no limit. Neither does a change a
   person confirms in their own chat: it may be about another workspace they
   administer.
   -------------------------------------------------------------------------- */

const EVERY_WORKSPACE: OrganizationWorkspaceScope = { kind: "all" };

/** The workspaces an agent acting as a person was limited to. */
export function delegatedHumanWorkspaceLimit(
  proof: DelegatedHumanAuthorization | null,
): OrganizationWorkspaceScope {
  return !proof || inChatPersonProofs.has(proof) ? EVERY_WORKSPACE : proof.workspaceScope;
}

/** The workspaces this request's credential was limited to; `all` when it has no limit. */
export function credentialWorkspaceLimit(context: AccessContext): OrganizationWorkspaceScope {
  const setting = delegatedHumanAccessSetting(context);
  if (setting) return delegatedHumanWorkspaceLimit(setting);
  return (
    accountScopedApiKeyWorkspaceAuthority(context)?.workspaceScope ??
    externalActorContexts.get(context)?.workspaceScope ??
    EVERY_WORKSPACE
  );
}

/** The same, for a request already resolved to its workspace grant. */
export function authorizationWorkspaceLimit(
  authorization: AccessGrantAuthorization,
): OrganizationWorkspaceScope {
  const context = authorizationContexts.get(authorization);
  return context ? credentialWorkspaceLimit(context) : EVERY_WORKSPACE;
}

/** Refuse a workspace outside a credential's limit. */
export function requireWorkspaceWithinLimit(
  limit: OrganizationWorkspaceScope,
  workspaceId: string,
): void {
  if (organizationWorkspaceInScope(limit, workspaceId)) return;
  throw new ClassifiedRefusal(
    403,
    "This access is limited to selected workspaces, and this workspace isn't one of them.",
    "credential_workspace_out_of_scope",
  );
}

/**
 * Refuse a credential limited to selected workspaces something that reaches
 * workspaces outside them. `reaches` is where it works; null is every workspace.
 */
export function requireReachWithinLimit(
  limit: OrganizationWorkspaceScope,
  reaches: readonly string[] | null,
  what: string,
): void {
  if (
    limit.kind === "all" ||
    reaches?.every((workspaceId) => organizationWorkspaceInScope(limit, workspaceId))
  )
    return;
  throw new ClassifiedRefusal(
    403,
    `${what} reaches workspaces outside the ones this access is limited to.`,
    "credential_workspace_limited",
  );
}

/**
 * The same for each availability setting given, such as the stored one and the
 * requested one. Personal workspaces are never selected ones.
 */
export function requireAvailabilityWithinLimit(
  limit: OrganizationWorkspaceScope,
  availabilities: ReadonlyArray<{
    allowedWorkspaceIds: readonly string[] | null;
    allowPersonalWorkspaces: boolean;
  }>,
  what: string,
): void {
  for (const availability of availabilities)
    requireReachWithinLimit(
      limit,
      availability.allowPersonalWorkspaces ? null : availability.allowedWorkspaceIds,
      what,
    );
}
