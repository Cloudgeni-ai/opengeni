import type {
  CreateGitHubAppManifestRequest,
  CreateGitHubAppManifestResponse,
  GitHubActionPoliciesResponse,
  GitHubActionPolicyActorState,
  GitHubAppInfo,
  GitHubRepositoriesResponse,
  UpdateGitHubActionPolicyRequest,
} from "../types";
import { FilesApi } from "./files";

/** The workspace's GitHub App: repositories, branches, installations and action policies. @internal */
export class GithubApi extends FilesApi {
  /** GitHub App server configuration plus truthful workspace binding status. */
  async getGitHubApp(
    workspaceId: string,
    options: { returnPath?: string } = {},
  ): Promise<GitHubAppInfo> {
    return await this.requestJson<GitHubAppInfo>(
      "GET",
      `/v1/workspaces/${workspaceId}/github/app`,
      undefined,
      options.returnPath ? { returnPath: options.returnPath } : undefined,
    );
  }

  /** Build the GitHub owner-consent entry URL for fresh workspace-bound state. */
  githubConnectUrl(workspaceId: string, state: string): string {
    return this.url(`/v1/workspaces/${workspaceId}/github/connect`, { state });
  }

  async listGitHubRepositories(workspaceId: string): Promise<GitHubRepositoriesResponse> {
    return await this.requestJson<GitHubRepositoriesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/github/repositories`,
    );
  }

  /** Effective confirmation policy for each GitHub identity available to this caller. */
  async getGitHubActionPolicies(workspaceId: string): Promise<GitHubActionPoliciesResponse> {
    return await this.requestJson<GitHubActionPoliciesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/github/action-policies`,
    );
  }

  /** Change one GitHub action group without broadening review or merge policy. */
  async updateGitHubActionPolicy(
    workspaceId: string,
    request: UpdateGitHubActionPolicyRequest,
  ): Promise<GitHubActionPolicyActorState> {
    return await this.requestJson<GitHubActionPolicyActorState>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/github/action-policies`,
      request,
    );
  }

  /** Re-sync the installation's repository list from GitHub. */
  async syncGitHubRepositories(workspaceId: string): Promise<GitHubRepositoriesResponse> {
    return await this.requestJson<GitHubRepositoriesResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/github/repositories/sync`,
    );
  }

  /** Remove one workspace binding without uninstalling the GitHub App itself. */
  async unlinkGitHubInstallation(workspaceId: string, installationId: number): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/github/installations/${installationId}`,
    );
  }

  /** Build a GitHub App manifest + the GitHub URL to submit it to. */
  async createGitHubAppManifest(
    workspaceId: string,
    request: CreateGitHubAppManifestRequest = {},
  ): Promise<CreateGitHubAppManifestResponse> {
    return await this.requestJson<CreateGitHubAppManifestResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/github/app-manifest`,
      request,
    );
  }
}
