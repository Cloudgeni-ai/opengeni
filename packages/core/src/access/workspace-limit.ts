import type { AccessContext, OrganizationWorkspaceScope } from "@opengeni/contracts";
import { type DelegatedHumanAuthorization, externalActorContexts } from "./access-context";
import { accountScopedApiKeyWorkspaceAuthority, organizationWorkspaceInScope } from "./api-key";
import { delegatedHumanAccessSetting, inChatPersonProofs } from "./delegated-human";
import { ClassifiedRefusal } from "./permission-refusal";

/* ----------------------------------------------------------------------------
   The workspaces a credential was limited to: an organization key, a personal
   key or a connected agent set to selected workspaces. Workspace grants carry
   that limit already. Organization routes that act on a workspace, or on
   something that reaches workspaces, check it here, because the organization
   grant alone says nothing about it.

   A person signed in as themselves has no limit. Neither does what a person
   does from their own chat: they confirm each change there, and it may be
   about another workspace they administer.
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
