import { type AccessGrant, administersWorkspaceThroughOrganization } from "@opengeni/contracts";
import { INTEGRATION_SETUP_PERMISSION } from "@opengeni/contracts/personal-integration-setup";
import { getWorkspace, resolveNamedManagedPersonalWorkspaceGrant } from "@opengeni/db";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AccessDeps, AccessGrantAuthorization } from "./access-context";
import {
  accessGrantAuthorization,
  isResolvedAccessGrantAuthorization,
  requireAccessContext,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireResolvedAccessGrantAuthorization,
} from "./context";
import {
  isVerifiedDelegatedHumanAuthorization,
  verifiedDelegatedHumanAuthorizations,
} from "./delegated-human";
import {
  hasVerifiedOwningUserAuthorization,
  verifiedExternalAuthorizations,
} from "./external-actor";
import { organizationWorkspaceAdministration } from "./organization-administration";
import { hasPermission } from "./permission-checks";
import { MissingPermissionRefusal } from "./permission-refusal";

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
