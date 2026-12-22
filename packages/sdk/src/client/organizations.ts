import type {
  AcceptOrganizationInvitationRequest,
  AcceptOrganizationInvitationResponse,
  AcceptOrganizationRecoveryCustodyRequest,
  ConfigureOrganizationRecoveryPolicyRequest,
  CreateAdditionalOrganizationRequest,
  CreateAdditionalOrganizationResponse,
  CreateOrganizationInvitationRequest,
  CreateOrganizationRequest,
  CreateOrganizationResponse,
  CreateOrganizationWorkspaceRequest,
  DisableOrganizationRecoveryPolicyRequest,
  ListOrganizationAdministrationMembersResponse,
  ListOrganizationInvitationsPageResponse,
  ListOrganizationMemberNamesResponse,
  ListOrganizationProductUsersResponse,
  OrganizationAdministrationOverview,
  OrganizationAdministrationOverviewQuery,
  OrganizationAgentAdminAccess,
  OrganizationInferenceResidency,
  OrganizationInvitation,
  OrganizationMember,
  OrganizationPrivacySettings,
  OrganizationRecoveryMutationResponse,
  OrganizationRecoveryOperationCommandRequest,
  OrganizationRecoveryOverview,
  OrganizationRetentionPolicy,
  OrganizationSummary,
  OrganizationWorkspaceAccess,
  OrganizationWorkspaceAccessMember,
  OrganizationWorkspaceAccessQuery,
  PutOrganizationWorkspaceMemberRequest,
  RevokeOrganizationInvitationRequest,
  RevokeOrganizationWorkspaceMemberRequest,
  RevokeOrganizationWorkspaceMemberResponse,
  StartOrganizationRecoveryOperationRequest,
  UpdateOrganizationAgentAdminAccessRequest,
  UpdateOrganizationInferenceResidencyRequest,
  UpdateOrganizationMemberRequest,
  UpdateOrganizationNameRequest,
  UpdateOrganizationPrivacySettingsRequest,
  UpdateOrganizationRetentionPolicyRequest,
  UpdateOrganizationWorkspaceRequest,
  UpdateWorkspaceSettingsRequest,
  Workspace,
} from "../types";
import { OrganizationConnectorsApi } from "./organization-connectors";

/** Organization members, workspaces, policies and recovery. @internal */
export class OrganizationsApi extends OrganizationConnectorsApi {
  /** Whether owners and admins may give agent sessions admin access (owners and admins). */
  async getOrganizationAgentAdminAccess(
    organizationId: string,
  ): Promise<OrganizationAgentAdminAccess> {
    return await this.requestJson<OrganizationAgentAdminAccess>(
      "GET",
      `/v1/organizations/${organizationId}/agent-admin-access`,
    );
  }

  /**
   * Allow or stop admin access for agent sessions. Turning it off ends every
   * session's admin access. An owner or admin, in the app.
   */
  async updateOrganizationAgentAdminAccess(
    organizationId: string,
    request: UpdateOrganizationAgentAdminAccessRequest,
  ): Promise<OrganizationAgentAdminAccess> {
    return await this.requestJson<OrganizationAgentAdminAccess>(
      "PATCH",
      `/v1/organizations/${organizationId}/agent-admin-access`,
      request,
    );
  }

  /**
   * The organization's privacy choices: who sees new chats and schedules by
   * default, and whether admins see that other people's Only me schedules
   * exist. `limits` reports what this deployment fixes. An owner or admin.
   */
  async getOrganizationPrivacySettings(
    organizationId: string,
  ): Promise<OrganizationPrivacySettings> {
    return await this.requestJson<OrganizationPrivacySettings>(
      "GET",
      `/v1/organizations/${organizationId}/privacy-settings`,
    );
  }

  /** Change the organization's privacy choices, within the deployment's limits. */
  async updateOrganizationPrivacySettings(
    organizationId: string,
    request: UpdateOrganizationPrivacySettingsRequest,
  ): Promise<OrganizationPrivacySettings> {
    return await this.requestJson<OrganizationPrivacySettings>(
      "PATCH",
      `/v1/organizations/${organizationId}/privacy-settings`,
      request,
    );
  }

  /** The organization's EU-only inference setting. Any member. */
  async getOrganizationInferenceResidency(
    organizationId: string,
  ): Promise<OrganizationInferenceResidency> {
    return await this.requestJson<OrganizationInferenceResidency>(
      "GET",
      `/v1/organizations/${organizationId}/inference-residency`,
    );
  }

  /**
   * Turn EU-only inference on (an owner or admin) or off (an owner or admin in
   * the app in a browser, never an agent or API key).
   */
  async updateOrganizationInferenceResidency(
    organizationId: string,
    request: UpdateOrganizationInferenceResidencyRequest,
  ): Promise<OrganizationInferenceResidency> {
    return await this.requestJson<OrganizationInferenceResidency>(
      "PATCH",
      `/v1/organizations/${organizationId}/inference-residency`,
      request,
    );
  }

  /** Create a new organization owned by the current managed human. */
  async createOrganization(
    request: CreateOrganizationRequest,
  ): Promise<CreateOrganizationResponse> {
    return await this.requestJson<CreateOrganizationResponse>("POST", "/v1/organizations", request);
  }

  /** Create another organization owned by the current managed human. */
  async createAdditionalOrganization(
    request: CreateAdditionalOrganizationRequest,
  ): Promise<CreateAdditionalOrganizationResponse> {
    return await this.requestJson<CreateAdditionalOrganizationResponse>(
      "POST",
      "/v1/organizations/additional",
      request,
    );
  }

  /** Pending and historical invitations addressed to the current managed human. */
  async listOrganizationInvitations(
    options: { cursor?: string; limit?: number } = {},
  ): Promise<ListOrganizationInvitationsPageResponse> {
    const query = new URLSearchParams();
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<ListOrganizationInvitationsPageResponse>(
      "GET",
      `/v1/organization-invitations${suffix}`,
    );
  }

  /** Admin-only deterministic page of invitations for one organization. */
  async listOrganizationInvitationsForOrganization(
    organizationId: string,
    options: { cursor?: string; limit?: number } = {},
  ): Promise<ListOrganizationInvitationsPageResponse> {
    const query = new URLSearchParams();
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<ListOrganizationInvitationsPageResponse>(
      "GET",
      `/v1/organizations/${organizationId}/invitations${suffix}`,
    );
  }

  async createOrganizationInvitation(
    organizationId: string,
    request: CreateOrganizationInvitationRequest,
  ): Promise<OrganizationInvitation> {
    return await this.requestJson<OrganizationInvitation>(
      "POST",
      `/v1/organizations/${organizationId}/invitations`,
      request,
    );
  }

  async acceptOrganizationInvitation(
    invitationId: string,
    request: AcceptOrganizationInvitationRequest,
  ): Promise<AcceptOrganizationInvitationResponse> {
    return await this.requestJson<AcceptOrganizationInvitationResponse>(
      "POST",
      `/v1/organization-invitations/${invitationId}/accept`,
      request,
    );
  }

  async revokeOrganizationInvitation(
    organizationId: string,
    invitationId: string,
    request: RevokeOrganizationInvitationRequest,
  ): Promise<OrganizationInvitation> {
    return await this.requestJson<OrganizationInvitation>(
      "POST",
      `/v1/organizations/${organizationId}/invitations/${invitationId}/revoke`,
      request,
    );
  }

  async listOrganizationAdministrationMembers(
    organizationId: string,
  ): Promise<ListOrganizationAdministrationMembersResponse> {
    return await this.requestJson<ListOrganizationAdministrationMembersResponse>(
      "GET",
      `/v1/organizations/${organizationId}/members`,
    );
  }

  /** @deprecated Use listOrganizationAdministrationMembers for its privacy-safe projection. */
  async listOrganizationMembers(
    organizationId: string,
  ): Promise<ListOrganizationAdministrationMembersResponse> {
    return await this.listOrganizationAdministrationMembers(organizationId);
  }

  /**
   * The end users an embedding product manages through the API (`asUser`),
   * which the member list leaves out: one page by source and then name.
   * Owners and admins only.
   */
  async listOrganizationProductUsers(
    organizationId: string,
    query: { q?: string; cursor?: string; limit?: number } = {},
  ): Promise<ListOrganizationProductUsersResponse> {
    const params = new URLSearchParams();
    if (query.q?.trim()) params.set("q", query.q.trim());
    if (query.cursor) params.set("cursor", query.cursor);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const search = params.toString();
    return await this.requestJson<ListOrganizationProductUsersResponse>(
      "GET",
      `/v1/organizations/${organizationId}/product-users${search ? `?${search}` : ""}`,
    );
  }

  /** Who is in the organization, by name only; any member may read it. */
  async listOrganizationMemberNames(
    organizationId: string,
  ): Promise<ListOrganizationMemberNamesResponse> {
    return await this.requestJson<ListOrganizationMemberNamesResponse>(
      "GET",
      `/v1/organizations/${organizationId}/member-names`,
    );
  }

  /**
   * Canonical organization identity, the role catalog, the number of shared
   * (non-personal) workspaces, and one page of them in name order with one
   * page of each access roster. Pass `nextCursor` back as `cursor` (with the
   * same `query`) for the next page; `limit: 0` reads only the summary.
   */
  async getOrganizationAdministrationOverview(
    organizationId: string,
    options: OrganizationAdministrationOverviewQuery = {},
  ): Promise<OrganizationAdministrationOverview> {
    const query = new URLSearchParams();
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.query) query.set("query", options.query);
    if (options.memberLimit !== undefined) query.set("memberLimit", String(options.memberLimit));
    if (options.organizationMembershipId) {
      query.set("organizationMembershipId", options.organizationMembershipId);
    }
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<OrganizationAdministrationOverview>(
      "GET",
      `/v1/organizations/${organizationId}/overview${suffix}`,
    );
  }

  /**
   * One shared workspace with one page of its access roster. Pass
   * `membersNextCursor` back as `memberCursor` for the roster's next page.
   */
  async getOrganizationWorkspace(
    organizationId: string,
    workspaceId: string,
    options: OrganizationWorkspaceAccessQuery = {},
  ): Promise<OrganizationWorkspaceAccess> {
    const query = new URLSearchParams();
    if (options.memberCursor) query.set("memberCursor", options.memberCursor);
    if (options.memberLimit !== undefined) query.set("memberLimit", String(options.memberLimit));
    if (options.organizationMembershipId) {
      query.set("organizationMembershipId", options.organizationMembershipId);
    }
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<OrganizationWorkspaceAccess>(
      "GET",
      `/v1/organizations/${organizationId}/workspaces/${workspaceId}${suffix}`,
    );
  }

  /** Create a shared workspace and grant its creator explicit workspace-admin access. */
  async createOrganizationWorkspace(
    organizationId: string,
    request: CreateOrganizationWorkspaceRequest,
  ): Promise<OrganizationWorkspaceAccess> {
    return await this.requestJson<OrganizationWorkspaceAccess>(
      "POST",
      `/v1/organizations/${organizationId}/workspaces`,
      request,
    );
  }

  /** Rename one shared workspace under an exact optimistic-concurrency fence. */
  async updateOrganizationWorkspace(
    organizationId: string,
    workspaceId: string,
    request: UpdateOrganizationWorkspaceRequest,
  ): Promise<OrganizationWorkspaceAccess> {
    return await this.requestJson<OrganizationWorkspaceAccess>(
      "PATCH",
      `/v1/organizations/${organizationId}/workspaces/${workspaceId}`,
      request,
    );
  }

  async updateOrganizationWorkspaceSettings(
    organizationId: string,
    workspaceId: string,
    request: UpdateWorkspaceSettingsRequest,
  ): Promise<Workspace> {
    return await this.requestJson<Workspace>(
      "PATCH",
      `/v1/organizations/${organizationId}/workspaces/${workspaceId}/settings`,
      request,
    );
  }

  /**
   * Delete an organization (shared) workspace. Accepts an organization owner
   * session or an organization API key with `workspace:admin` (for tenant
   * offboarding); never deletes a Personal workspace. 409 until quiescent.
   */
  async deleteOrganizationWorkspace(organizationId: string, workspaceId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/organizations/${organizationId}/workspaces/${workspaceId}`,
    );
  }

  async putOrganizationWorkspaceMember(
    organizationId: string,
    workspaceId: string,
    membershipId: string,
    request: PutOrganizationWorkspaceMemberRequest,
  ): Promise<OrganizationWorkspaceAccessMember> {
    return await this.requestJson<OrganizationWorkspaceAccessMember>(
      "PUT",
      `/v1/organizations/${organizationId}/workspaces/${workspaceId}/members/${membershipId}`,
      request,
    );
  }

  async revokeOrganizationWorkspaceMember(
    organizationId: string,
    workspaceId: string,
    membershipId: string,
    request: RevokeOrganizationWorkspaceMemberRequest,
  ): Promise<RevokeOrganizationWorkspaceMemberResponse> {
    return await this.requestJson<RevokeOrganizationWorkspaceMemberResponse>(
      "POST",
      `/v1/organizations/${organizationId}/workspaces/${workspaceId}/members/${membershipId}/revoke`,
      request,
    );
  }

  /** Rename the organization under an exact optimistic-concurrency fence. */
  async updateOrganizationName(
    organizationId: string,
    request: UpdateOrganizationNameRequest,
  ): Promise<OrganizationSummary> {
    return await this.requestJson<OrganizationSummary>(
      "PATCH",
      `/v1/organizations/${organizationId}`,
      request,
    );
  }

  async updateOrganizationMember(
    organizationId: string,
    membershipId: string,
    request: UpdateOrganizationMemberRequest,
  ): Promise<OrganizationMember> {
    return await this.requestJson<OrganizationMember>(
      "PATCH",
      `/v1/organizations/${organizationId}/members/${membershipId}`,
      request,
    );
  }

  async getOrganizationRetentionPolicy(
    organizationId: string,
  ): Promise<OrganizationRetentionPolicy> {
    return await this.requestJson<OrganizationRetentionPolicy>(
      "GET",
      `/v1/organizations/${organizationId}/retention-policy`,
    );
  }

  async updateOrganizationRetentionPolicy(
    organizationId: string,
    request: UpdateOrganizationRetentionPolicyRequest,
  ): Promise<OrganizationRetentionPolicy> {
    return await this.requestJson<OrganizationRetentionPolicy>(
      "PATCH",
      `/v1/organizations/${organizationId}/retention-policy`,
      request,
    );
  }

  async getOrganizationRecovery(organizationId: string): Promise<OrganizationRecoveryOverview> {
    return await this.requestJson<OrganizationRecoveryOverview>(
      "GET",
      `/v1/organizations/${organizationId}/recovery`,
    );
  }

  async configureOrganizationRecoveryPolicy(
    organizationId: string,
    request: ConfigureOrganizationRecoveryPolicyRequest,
  ): Promise<OrganizationRecoveryMutationResponse> {
    return await this.requestJson<OrganizationRecoveryMutationResponse>(
      "PUT",
      `/v1/organizations/${organizationId}/recovery/policy`,
      request,
    );
  }

  async acceptOrganizationRecoveryCustody(
    organizationId: string,
    request: AcceptOrganizationRecoveryCustodyRequest,
  ): Promise<OrganizationRecoveryMutationResponse> {
    return await this.requestJson<OrganizationRecoveryMutationResponse>(
      "POST",
      `/v1/organizations/${organizationId}/recovery/policy/accept`,
      request,
    );
  }

  async disableOrganizationRecoveryPolicy(
    organizationId: string,
    request: DisableOrganizationRecoveryPolicyRequest,
  ): Promise<OrganizationRecoveryMutationResponse> {
    return await this.requestJson<OrganizationRecoveryMutationResponse>(
      "POST",
      `/v1/organizations/${organizationId}/recovery/policy/disable`,
      request,
    );
  }

  async startOrganizationRecoveryOperation(
    organizationId: string,
    request: StartOrganizationRecoveryOperationRequest,
  ): Promise<OrganizationRecoveryMutationResponse> {
    return await this.requestJson<OrganizationRecoveryMutationResponse>(
      "POST",
      `/v1/organizations/${organizationId}/recovery/operations`,
      request,
    );
  }

  async approveOrganizationRecoveryOperation(
    organizationId: string,
    recoveryOperationId: string,
    request: OrganizationRecoveryOperationCommandRequest,
  ): Promise<OrganizationRecoveryMutationResponse> {
    return await this.requestJson<OrganizationRecoveryMutationResponse>(
      "POST",
      `/v1/organizations/${organizationId}/recovery/operations/${recoveryOperationId}/approve`,
      request,
    );
  }

  async cancelOrganizationRecoveryOperation(
    organizationId: string,
    recoveryOperationId: string,
    request: OrganizationRecoveryOperationCommandRequest,
  ): Promise<OrganizationRecoveryMutationResponse> {
    return await this.requestJson<OrganizationRecoveryMutationResponse>(
      "POST",
      `/v1/organizations/${organizationId}/recovery/operations/${recoveryOperationId}/cancel`,
      request,
    );
  }

  async executeOrganizationRecoveryOperation(
    organizationId: string,
    recoveryOperationId: string,
    request: OrganizationRecoveryOperationCommandRequest,
  ): Promise<OrganizationRecoveryMutationResponse> {
    return await this.requestJson<OrganizationRecoveryMutationResponse>(
      "POST",
      `/v1/organizations/${organizationId}/recovery/operations/${recoveryOperationId}/execute`,
      request,
    );
  }
}
