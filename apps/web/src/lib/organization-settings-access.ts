// Which organization settings pages a person can use. One rule, shared by the
// organization settings route (what it renders) and the settings rail (which
// organization pages it lists), so the rail never offers a page the route
// would refuse.
import {
  ORGANIZATION_ADMIN_SECTIONS,
  type OrganizationAdminSection,
} from "@opengeni/react/app/lib/organization-admin";
import { hasAccountPermission } from "@opengeni/react/app/lib/permissions";
import {
  administersOrganization,
  canAdministerOrganization,
} from "@opengeni/react/app/lib/workspaces";
import type {
  AccessContext,
  ClientConfig,
  OrganizationMembershipRole,
} from "@opengeni/react/app/types";

export type OrganizationSettingsAccess = {
  actorRole: OrganizationMembershipRole | null;
  /** The single local user, who administers the built-in organization. */
  singleUser: boolean;
  /** A signed-in person (Better Auth cookie), not a key or a service. */
  managedHumanSession: boolean;
  /** A session that may administer an organization: a person or the single local user. */
  organizationAdministratorSession: boolean;
  /** An owner or admin in an administrator session. */
  administrator: boolean;
  /**
   * Administers the organization's subscription accounts (Codex, SuperGrok,
   * Claude): an owner or admin, or any account administrator such as the
   * deployment's access key or a service with account:admin. The API and the
   * database accept the same set.
   */
  modelsAdministrator: boolean;
  /**
   * Shared workspaces in this organization the person administers. A workspace
   * admin who isn't an organization admin manages those workspaces' models.
   */
  administeredWorkspaceIds: readonly string[];
  canReadBilling: boolean;
  canManageBilling: boolean;
  /** Recurring card charges require the directly signed-in organization owner. */
  canManageAutomaticTopUp: boolean;
  canManageOrganizationKnowledge: boolean;
  canManageCompanyProfileAgentPolicy: boolean;
  /**
   * Organization API keys and service accounts: a literal `api_keys:manage`
   * (the owner), or an organization admin who manages only member-level ones.
   */
  canManageOrganizationApiKeys: boolean;
  /** Keys and service accounts that manage people, keys or billing: the owner only. */
  canManageOwnerLevelApiKeys: boolean;
  /**
   * Organization webhooks and the credential provider: the owner or an admin
   * signed in as themselves (or the single local user), as the server allows.
   */
  canManageOrganizationIntegrations: boolean;
  /** Only a literal `account:admin` (the owner) makes a service account an admin. */
  canMakeServiceAccountAdmin: boolean;
  /** Pages this person can use. The rest are hidden. */
  visibleSections: ReadonlySet<OrganizationAdminSection>;
};

export function organizationSettingsAccess(input: {
  accessContext: AccessContext;
  clientConfig: Pick<ClientConfig, "productAccessMode"> & {
    auth: Pick<ClientConfig["auth"], "mode">;
  };
  accountId: string;
}): OrganizationSettingsAccess {
  const { accessContext, accountId } = input;
  const canManageBilling = hasAccountPermission(accessContext, accountId, "billing:manage");
  const canReadBilling =
    canManageBilling || hasAccountPermission(accessContext, accountId, "billing:read");
  // Organization Knowledge and the company profile: the owner or an admin.
  const canManageOrganizationKnowledge = canAdministerOrganization(input);
  const accountGrant =
    accessContext.accountGrants.find((grant) => grant.accountId === accountId) ?? null;
  const canManageCompanyProfileAgentPolicy =
    canManageOrganizationKnowledge &&
    (accountGrant?.role === "owner" || accountGrant?.role === "admin");
  const canManageOwnerLevelApiKeys = hasAccountPermission(
    accessContext,
    accountId,
    "api_keys:manage",
  );
  const actorRole: OrganizationMembershipRole | null =
    accountGrant?.role === "owner" ||
    accountGrant?.role === "admin" ||
    accountGrant?.role === "member"
      ? accountGrant.role
      : null;
  const singleUser = input.clientConfig.productAccessMode === "local";
  const managedHumanSession = input.clientConfig.auth.mode === "managedSession";
  const canManageAutomaticTopUp =
    canManageBilling &&
    managedHumanSession &&
    actorRole === "owner" &&
    accessContext.subjectId.startsWith("user:");
  const organizationAdministratorSession = managedHumanSession || singleUser;
  const canManageOrganizationIntegrations =
    organizationAdministratorSession && canAdministerOrganization(input);
  const canManageOrganizationApiKeys =
    canManageOwnerLevelApiKeys || canManageOrganizationIntegrations;
  const canMakeServiceAccountAdmin =
    organizationAdministratorSession &&
    hasAccountPermission(accessContext, accountId, "account:admin");
  // The one rule the rail's picker also uses to tell administrators from a key that creates by name.
  const administrator = administersOrganization(input);
  // Subscription accounts keep their own rule: an owner-or-admin session or a
  // literal account:admin grant (a key or service), not organization Knowledge's.
  const modelsAdministrator =
    administrator || hasAccountPermission(accessContext, accountId, "account:admin");
  const administeredWorkspaceIds = accessContext.workspaceGrants
    .filter(
      (grant) =>
        grant.accountId === accountId &&
        grant.subjectId === accessContext.subjectId &&
        grant.permissions.includes("workspace:admin"),
    )
    .map((grant) => grant.workspaceId);

  // General holds the organization identity every agent knows, so everyone
  // sees it; owners and admins also rename the organization there.
  const visible = new Set<OrganizationAdminSection>(["general"]);
  if (administrator) {
    if (managedHumanSession && !singleUser) visible.add("people");
    visible.add("workspaces");
    visible.add("shared");
    visible.add("integrations");
  }
  // Every signed-in member sees who is in the organization, by name only;
  // owners and admins manage people on the same page.
  if (
    managedHumanSession &&
    !singleUser &&
    actorRole === "member" &&
    accessContext.subjectId.startsWith("user:")
  ) {
    visible.add("people");
  }
  // Every model setting lives on Organization > Models: owners and admins manage
  // all of it, an account administrator without a person (a key or service)
  // the organization's subscription accounts, workspace admins the workspaces
  // they administer, and every signed-in member their own Personal workspace
  // (each membership has one).
  if (
    modelsAdministrator ||
    (organizationAdministratorSession && administeredWorkspaceIds.length > 0) ||
    (managedHumanSession && !singleUser && actorRole !== null)
  ) {
    visible.add("models");
  }
  if (canReadBilling) {
    visible.add("insights");
    visible.add("billing");
  }
  if (canManageOrganizationApiKeys) visible.add("developer");
  // Connected agents belong to the people who connect them: every signed-in
  // member of a managed organization connects and manages their own.
  if (
    managedHumanSession &&
    input.clientConfig.productAccessMode === "managed" &&
    accessContext.subjectId.startsWith("user:") &&
    actorRole !== null
  ) {
    visible.add("agents");
  }
  // Recovery contacts are members, not only owners and admins: they accept
  // and approve recovery on this page, so every managed person can reach it.
  if (administrator || (managedHumanSession && !singleUser)) visible.add("security");

  return {
    actorRole,
    singleUser,
    managedHumanSession,
    organizationAdministratorSession,
    administrator,
    modelsAdministrator,
    administeredWorkspaceIds,
    canReadBilling,
    canManageBilling,
    canManageAutomaticTopUp,
    canManageOrganizationKnowledge,
    canManageCompanyProfileAgentPolicy,
    canManageOrganizationApiKeys,
    canManageOwnerLevelApiKeys,
    canManageOrganizationIntegrations,
    canMakeServiceAccountAdmin,
    visibleSections: visible,
  };
}

/**
 * The page a request lands on: the one asked for when visible, else the first
 * visible page. The organization identity is part of General, so its older
 * address opens General.
 */
export function resolveOrganizationSettingsSection(
  requested: OrganizationAdminSection | null | undefined,
  visibleSections: ReadonlySet<OrganizationAdminSection>,
): OrganizationAdminSection {
  const asked = requested === "identity" ? "general" : requested;
  return asked && visibleSections.has(asked)
    ? asked
    : (ORGANIZATION_ADMIN_SECTIONS.find((each) => visibleSections.has(each)) ?? "general");
}
