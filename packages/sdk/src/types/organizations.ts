import type { Permission } from "./permissions";

export type OrganizationMembershipRole = "owner" | "admin" | "member";

export type WorkspaceMemberRole = "viewer" | "member" | "admin" | "custom";

export type AssignableWorkspaceMemberRole = "viewer" | "member" | "admin";

export type OrganizationUserSetupDelivery = {
  id: string;
  state: "pending" | "sent" | "failed" | "outcome_unknown" | "revoked";
  attemptCount: number;
  revision: number;
  errorClass: string | null;
  retryState: "available" | "reconciliation_required" | "unavailable";
  sentAt: string | null;
  updatedAt: string;
};

export type OrganizationInvitation = {
  id: string;
  organizationId: string;
  organizationName: string | null;
  targetEmail: string;
  targetName: string | null;
  initialWorkspaceIds: string[];
  role: OrganizationMembershipRole;
  status: "pending" | "accepted" | "revoked" | "expired";
  revision: number;
  expiresAt: string;
  acceptedMembershipId: string | null;
  createdAt: string;
  updatedAt: string;
  delivery: OrganizationUserSetupDelivery | null;
};

export type OrganizationMember = {
  id: string;
  organizationId: string;
  subjectId: string;
  name: string | null;
  email: string | null;
  role: OrganizationMembershipRole;
  status: "provisioning" | "active" | "suspended" | "revoked";
  authorizationRevision: number;
  personalWorkspaceId: string | null;
  revokedAt: string | null;
  personalRetentionUntil: string | null;
  createdAt: string;
  updatedAt: string;
};

export type OrganizationAdministrationMemberWorkspaceAccess = {
  workspaceId: string;
  workspaceName: string;
  membershipId: string;
  role: WorkspaceMemberRole;
  updatedAt: string;
};

export type OrganizationAdministrationMember = {
  id: string;
  organizationId: string;
  subjectId: string;
  name: string | null;
  email: string | null;
  role: OrganizationMembershipRole;
  status: "provisioning" | "active" | "suspended" | "revoked";
  authorizationRevision: number;
  /** The member's first shared-workspace grants in name order (at most 50). */
  sharedWorkspaceAccess: OrganizationAdministrationMemberWorkspaceAccess[];
  /** How many shared workspaces the member can use; may exceed the preview. */
  sharedWorkspaceCount: number;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

/**
 * An end user an embedding product manages through the API (`asUser`). Not an
 * organization member: never in the member list, seats or people pickers.
 * Suspend or remove one with `updateOrganizationMember` and its `id`.
 */
export type OrganizationProductUser = {
  /** The organization membership id. */
  id: string;
  organizationId: string;
  subjectId: string;
  /** The product's namespace for its ids (`identity.source`). */
  source: string | null;
  /** The product's own id for the user (`asUser(id)`), when known. */
  externalId: string | null;
  /** The name the product sent; display only. */
  displayName: string | null;
  /** The email the product sent, as given; display only. */
  email: string | null;
  status: "provisioning" | "active" | "suspended";
  authorizationRevision: number;
  /** The first shared-workspace grants in name order (at most 50). */
  sharedWorkspaceAccess: OrganizationAdministrationMemberWorkspaceAccess[];
  /** How many shared workspaces the product user can use; may exceed the preview. */
  sharedWorkspaceCount: number;
  createdAt: string;
  updatedAt: string;
};

/** One page of product users, by source and then name. */
export type ListOrganizationProductUsersResponse = {
  productUsers: OrganizationProductUser[];
  nextCursor: string | null;
  /** Every product user the query matches, across pages. */
  total: number;
};

export type OrganizationSummary = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
};

export type OrganizationWorkspaceAccessMember = {
  membershipId: string;
  organizationMembershipId: string | null;
  subjectId: string;
  name: string | null;
  email: string | null;
  subjectLabel: string | null;
  principalKind: "human" | "service";
  organizationRole: OrganizationMembershipRole | null;
  role: WorkspaceMemberRole;
  permissions: string[];
  createdAt: string;
  updatedAt: string;
};

export type OrganizationWorkspaceAccess = {
  id: string;
  name: string;
  slug: string | null;
  createdAt: string;
  updatedAt: string;
  /** Every access row of the workspace; `members` is one page of them. */
  memberCount: number;
  /** One page of the roster in name order. */
  members: OrganizationWorkspaceAccessMember[];
  /** Pass as `memberCursor` for the roster's next page; null when this page ends it. */
  membersNextCursor: string | null;
};

export type OrganizationAdministrationOverview = {
  organization: OrganizationSummary;
  roles: OrganizationWorkspaceRoleDefinition[];
  /** Every shared workspace in the organization, whatever the page or query. */
  workspaceCount: number;
  /** One page of shared workspaces in name order. */
  workspaces: OrganizationWorkspaceAccess[];
  /** Pass as `cursor` (with the same query) for the next page; null at the end. */
  nextCursor: string | null;
};

export type OrganizationAdministrationOverviewQuery = {
  cursor?: string;
  /** Workspaces per page, 0-200 (default 200); 0 reads only the summary. */
  limit?: number;
  /** Case-insensitive part of a workspace name. */
  query?: string;
  /** Access rows per workspace, 0-200 (default 100). */
  memberLimit?: number;
  /** Only this organization member's access in each roster. */
  organizationMembershipId?: string;
};

export type OrganizationWorkspaceAccessQuery = {
  memberCursor?: string;
  memberLimit?: number;
  organizationMembershipId?: string;
};

export type OrganizationWorkspaceRoleDefinition = {
  role: AssignableWorkspaceMemberRole;
  label: string;
  description: string;
  permissions: Permission[];
};

export type OrganizationPrivateSessionSettings = {
  organizationId: string;
  enabled: boolean;
  available: boolean;
  version: number;
  updatedAt: string;
  changed?: boolean;
};

export type CreateOrganizationWorkspaceRequest = {
  name: string;
  operationId: string;
};

export type UpdateOrganizationWorkspaceRequest = {
  name: string;
  expectedUpdatedAt: string;
  operationId: string;
};

export type PutOrganizationWorkspaceMemberRequest =
  | {
      role: AssignableWorkspaceMemberRole;
      expectedUpdatedAt: string | null;
      operationId: string;
    }
  | {
      role: "custom";
      permissions: Permission[];
      expectedUpdatedAt: string | null;
      operationId: string;
    };

export type RevokeOrganizationWorkspaceMemberRequest = {
  expectedUpdatedAt: string;
  operationId: string;
};

export type RevokeOrganizationWorkspaceMemberResponse = {
  removed: boolean;
  replay: boolean;
};

export type CreateOrganizationRequest = {
  name: string;
  operationId: string;
};

export type CreateOrganizationResponse = {
  organization: OrganizationSummary;
  workspaceId: string;
};

export type CreateAdditionalOrganizationRequest = {
  name: string;
  workspaceName: string;
  operationId: string;
};

export type CreateAdditionalOrganizationResponse = {
  organization: OrganizationSummary;
  workspaceId: string;
  personalWorkspaceId: string;
};

export type UpdateOrganizationNameRequest = {
  name: string;
  expectedUpdatedAt: string;
  operationId: string;
};

export type UpdateOrganizationPrivateSessionSettingsRequest = {
  enabled: boolean;
  expectedVersion: number;
  operationId: string;
};

export type OrganizationRetentionPolicy = {
  organizationId: string;
  mode: "retain" | "delete_after";
  retentionDays: number | null;
  version: number;
  updatedAt: string;
};

export type CreateOrganizationInvitationRequest = {
  email: string;
  name?: string;
  initialWorkspaceIds?: string[];
  role?: OrganizationMembershipRole;
  expiresAt: string;
  operationId: string;
};

export type AcceptOrganizationInvitationRequest = {
  expectedRevision: number;
  operationId: string;
};

export type RevokeOrganizationInvitationRequest = AcceptOrganizationInvitationRequest;

export type PreviewOrganizationUserSetupRequest = { token: string };

export type OrganizationUserSetupPreview =
  | { state: "unavailable" | "expired" | "revoked" | "completed" }
  | {
      state: "pending";
      organizationId: string;
      organizationName: string;
      targetEmail: string;
      targetName: string | null;
      organizationRole: OrganizationMembershipRole;
      sharedWorkspaceAccess: Array<{
        workspaceId: string;
        workspaceName: string;
        role: AssignableWorkspaceMemberRole;
      }>;
      expiresAt: string;
    };

export type RetryOrganizationUserSetupDeliveryRequest = { operationId: string };

export type UpdateOrganizationMemberRequest = {
  kind: "change_role" | "suspend" | "reactivate" | "offboard";
  role?: OrganizationMembershipRole;
  expectedAuthorizationRevision: number;
  operationId: string;
  reason?: string;
};

export type UpdateOrganizationRetentionPolicyRequest = {
  mode: "retain" | "delete_after";
  retentionDays: number | null;
  expectedVersion: number;
  operationId: string;
};

export type ListOrganizationInvitationsPageResponse = {
  invitations: OrganizationInvitation[];
  nextCursor: string | null;
};

export type ListOrganizationMembersResponse = {
  members: OrganizationAdministrationMember[];
};

export type ListOrganizationAdministrationMembersResponse = {
  members: OrganizationAdministrationMember[];
};

/** An active person in the organization, by name only. */
export type OrganizationMemberName = {
  /** The organization membership id. */
  id: string;
  name: string | null;
  you: boolean;
};

/** `available` is false until the deployment's database grants the names list. */
export type ListOrganizationMemberNamesResponse = {
  available: boolean;
  members: OrganizationMemberName[];
};

export type AcceptOrganizationInvitationResponse = {
  invitation: OrganizationInvitation;
  membership: OrganizationMember;
};
