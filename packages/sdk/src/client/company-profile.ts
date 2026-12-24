import type {
  ActivateCompanyProfileRevisionRequest,
  CompanyProfileAgentPolicy,
  CompanyProfileDiffRequest,
  CompanyProfileDiffResponse,
  CompanyProfileListOptions,
  CompanyProfileListResponse,
  CompanyProfileMutationResponse,
  CompanyProfileRevision,
  RollbackCompanyProfileRequest,
  UpdateCompanyProfileAgentPolicyRequest,
  UpdateCompanyProfileRequest,
} from "../company-profile";
import { ChannelsApi } from "./channels";

/** The company profile, its revisions and the agent policy for it. @internal */
export class CompanyProfileApi extends ChannelsApi {
  /**
   * Read the current organization profile plus immutable revision and activation history.
   *
   * @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead.
   */
  async listCompanyProfile(
    workspaceId: string,
    options: CompanyProfileListOptions = {},
  ): Promise<CompanyProfileListResponse> {
    const params = new URLSearchParams();
    if (options.afterRevision !== undefined)
      params.set("afterRevision", String(options.afterRevision));
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const query = params.toString();
    return await this.requestJson<CompanyProfileListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/company-profile${query ? `?${query}` : ""}`,
    );
  }

  /** @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead. */
  async getCompanyProfileRevision(
    workspaceId: string,
    revisionId: string,
  ): Promise<CompanyProfileRevision> {
    return await this.requestJson<CompanyProfileRevision>(
      "GET",
      `/v1/workspaces/${workspaceId}/company-profile/revisions/${encodeURIComponent(revisionId)}`,
    );
  }

  /** @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead. */
  async getCompanyProfileAgentPolicy(workspaceId: string): Promise<CompanyProfileAgentPolicy> {
    return await this.requestJson<CompanyProfileAgentPolicy>(
      "GET",
      `/v1/workspaces/${workspaceId}/company-profile/agent-policy`,
    );
  }

  /** @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead. */
  async updateCompanyProfileAgentPolicy(
    workspaceId: string,
    request: UpdateCompanyProfileAgentPolicyRequest,
  ): Promise<CompanyProfileAgentPolicy> {
    return await this.requestJson<CompanyProfileAgentPolicy>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/company-profile/agent-policy`,
      request,
    );
  }

  /** @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead. */
  async updateCompanyProfile(
    workspaceId: string,
    request: UpdateCompanyProfileRequest,
  ): Promise<CompanyProfileMutationResponse> {
    return await this.requestJson<CompanyProfileMutationResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/company-profile`,
      request,
    );
  }

  /** @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead. */
  async diffCompanyProfileRevisions(
    workspaceId: string,
    request: CompanyProfileDiffRequest,
  ): Promise<CompanyProfileDiffResponse> {
    const params = new URLSearchParams(request);
    return await this.requestJson<CompanyProfileDiffResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/company-profile/diff?${params}`,
    );
  }

  /** @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead. */
  async activateCompanyProfileRevision(
    workspaceId: string,
    revisionId: string,
    request: ActivateCompanyProfileRevisionRequest,
  ): Promise<CompanyProfileMutationResponse> {
    return await this.requestJson<CompanyProfileMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/company-profile/revisions/${encodeURIComponent(revisionId)}/activate`,
      request,
    );
  }

  /** @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead. */
  async rollbackCompanyProfile(
    workspaceId: string,
    request: RollbackCompanyProfileRequest,
  ): Promise<CompanyProfileMutationResponse> {
    return await this.requestJson<CompanyProfileMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/company-profile/rollback`,
      request,
    );
  }
}
