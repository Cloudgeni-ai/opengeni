import type {
  OrganizationAccessPolicy,
  OrganizationApiKeyAccess,
  OrganizationWorkspaceScope,
} from "./api-keys";
import type { Permission } from "./permissions";
import type { ServiceTurnInitiator, ServiceTurnInitiatorContext } from "./session-turns";

export type ProductAccessMode = "local" | "configured" | "managed";

export type AccountRole = "owner" | "admin" | "member";

export type AccessPrincipalKind =
  | "human_session"
  | "agent_attempt"
  | "service"
  | "api_key"
  | "configured_key";

export type AccountGrant = {
  accountId: string;
  subjectId: string;
  subjectLabel?: string | undefined;
  role?: AccountRole | undefined;
  permissions: Permission[];
  metadata?: Record<string, unknown> | undefined;
};

export type AccessGrant = {
  workspaceId: string;
  accountId: string;
  subjectId: string;
  subjectLabel?: string | undefined;
  permissions: Permission[];
  /** Explicit policies never expand `workspace:admin` into unselected permissions. */
  permissionMode?: "legacy" | "explicit" | undefined;
  principalKind?: AccessPrincipalKind | undefined;
  metadata?: Record<string, unknown> | undefined;
  serviceInitiator?: ServiceTurnInitiator | undefined;
  serviceInitiatorContext?: ServiceTurnInitiatorContext | undefined;
};

/**
 * Authority of a directly used organization or workspace API key, separate
 * from the caller's account and workspace grants. Full organization keys can
 * provision shared workspaces, external members, and sessions through `asUser`;
 * those user requests additionally need the user's live membership.
 * Organization-key scope excludes Personal workspaces. Neither key kind bypasses
 * session visibility or the explicit `secrets:read` permission requirement.
 */
export type AccessCredential = {
  kind: "organization_api_key" | "workspace_api_key";
  /** Organization keys only; omitted for workspace keys. */
  access?: OrganizationApiKeyAccess | undefined;
  /** The key's organization id. */
  accountId: string;
  /** Null for an organization key; `workspaceScope` selects shared workspaces, never Personal. */
  workspaceId: string | null;
  /**
   * Effective workspace permissions, with admin expansion only for legacy keys. Excludes
   * account-only permissions and includes `secrets:read` only when explicitly
   * granted. Explicit policies grant exactly their selected permissions.
   */
  effectiveWorkspacePermissions: Permission[];
  /** Organization keys only; the preset label never adds permissions. */
  policy?: OrganizationAccessPolicy | undefined;
  /** Organization keys only; omitted on older servers. */
  workspaceScope?: OrganizationWorkspaceScope | undefined;
  /** Plain-language explanation of the key's scope and limits. */
  note: string;
};

/** Caller identity, grants, defaults, and optional direct API-key authority. */
export type AccessContext = {
  mode: ProductAccessMode;
  subjectId: string;
  subjectLabel?: string | undefined;
  accountGrants: AccountGrant[];
  workspaceGrants: AccessGrant[];
  defaultAccountId: string | null;
  defaultWorkspaceId: string | null;
  /**
   * Direct API-key authority; omitted for `asUser`/external actors, humans,
   * delegated tokens, other caller contexts, and older servers. Existing grants
   * are unchanged. Full organization keys can provision shared workspaces,
   * external members, and `asUser` sessions; user requests still need live
   * membership. Organization-key scope excludes Personal workspaces. Neither key
   * kind bypasses session visibility or the explicit `secrets:read` requirement.
   */
  credential?: AccessCredential | undefined;
};

export type ManagedOrganizationMembership = {
  id: string;
  organizationId: string;
  status: "active";
  personalWorkspaceId: string;
  /**
   * False when the organization turned Personal workspaces off: the person no
   * longer sees or starts new work there. Absent means on.
   */
  personalWorkspacesEnabled?: boolean | undefined;
  /**
   * The person's current answer to "How do you want to use Opengeni?" for
   * this organization: get help with everyday things, add agents to a product,
   * or run agents in the cloud. Absent when the server keeps no answer for them.
   */
  signupUseCase?: "everyday" | "embed" | "cloud" | undefined;
};

export type ListManagedOrganizationMembershipsResponse = {
  memberships: ManagedOrganizationMembership[];
};
