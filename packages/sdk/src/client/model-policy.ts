import type {
  ModelAccountPreferences,
  ModelAccountSettingsOverview,
  OrganizationModelAccountSettings,
  OrganizationModelDefaults,
  SessionModelAccountChoiceResponse,
  SetSessionModelAccountChoiceRequest,
  SetSessionModelAccountChoiceResponse,
  UpdateModelAccountPreferencesRequest,
  UpdateOrganizationModelAccountSettingsRequest,
  UpdateOrganizationModelDefaultsRequest,
  UpdateWorkspaceModelAccessPolicyRequest,
  UpdateWorkspaceModelAccountSettingsRequest,
  WorkspaceModelAccessPolicy,
  WorkspaceModelAccountSettings,
} from "../types";
import { ModelCallsApi } from "./model-calls";

/** Which models a workspace or organization may use, its defaults and account choices. @internal */
export class ModelPolicyApi extends ModelCallsApi {
  /** Read the workspace's hard provider/model allowlist. */
  async getWorkspaceModelAccessPolicy(workspaceId: string): Promise<WorkspaceModelAccessPolicy> {
    return await this.requestJson<WorkspaceModelAccessPolicy>(
      "GET",
      `/v1/workspaces/${workspaceId}/model-policy`,
    );
  }

  /** Remove the workspace's own allowlist so it uses its organization's list as is. */
  async deleteWorkspaceModelAccessPolicy(workspaceId: string): Promise<WorkspaceModelAccessPolicy> {
    return await this.requestJson<WorkspaceModelAccessPolicy>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/model-policy`,
    );
  }

  /** The model defaults every workspace in the organization follows (owners and admins). */
  async getOrganizationModelDefaults(organizationId: string): Promise<OrganizationModelDefaults> {
    return await this.requestJson<OrganizationModelDefaults>(
      "GET",
      `/v1/organizations/${organizationId}/model-defaults`,
    );
  }

  /** Change organization model defaults, field by field (owners and admins). */
  async updateOrganizationModelDefaults(
    organizationId: string,
    request: UpdateOrganizationModelDefaultsRequest,
  ): Promise<OrganizationModelDefaults> {
    return await this.requestJson<OrganizationModelDefaults>(
      "PATCH",
      `/v1/organizations/${organizationId}/model-defaults`,
      request,
    );
  }

  /** Organization model-account settings and locks (owners and admins). */
  async getOrganizationModelAccountSettings(
    organizationId: string,
  ): Promise<OrganizationModelAccountSettings> {
    return await this.requestJson<OrganizationModelAccountSettings>(
      "GET",
      `/v1/organizations/${organizationId}/model-account-settings`,
    );
  }

  /** Change organization model-account settings or locks (owners and admins). */
  async updateOrganizationModelAccountSettings(
    organizationId: string,
    request: UpdateOrganizationModelAccountSettingsRequest,
  ): Promise<OrganizationModelAccountSettings> {
    return await this.requestJson<OrganizationModelAccountSettings>(
      "PATCH",
      `/v1/organizations/${organizationId}/model-account-settings`,
      request,
    );
  }

  /** Every shared workspace's effective model-account settings and their sources (owners and admins). */
  async getModelAccountSettingsOverview(
    organizationId: string,
    options: { after?: string; limit?: number } = {},
  ): Promise<ModelAccountSettingsOverview> {
    const query = new URLSearchParams();
    if (options.after !== undefined) query.set("after", options.after);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    return await this.requestJson<ModelAccountSettingsOverview>(
      "GET",
      `/v1/organizations/${organizationId}/model-account-settings/overview${query.size ? `?${query}` : ""}`,
    );
  }

  /** A workspace's effective model-account settings, sources and overrides. */
  async getWorkspaceModelAccountSettings(
    workspaceId: string,
  ): Promise<WorkspaceModelAccountSettings> {
    return await this.requestJson<WorkspaceModelAccountSettings>(
      "GET",
      `/v1/workspaces/${workspaceId}/model-account-settings`,
    );
  }

  /** Override, or follow again, the organization's unlocked settings (workspace admins). */
  async updateWorkspaceModelAccountSettings(
    workspaceId: string,
    request: UpdateWorkspaceModelAccountSettingsRequest,
  ): Promise<WorkspaceModelAccountSettings> {
    return await this.requestJson<WorkspaceModelAccountSettings>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/model-account-settings`,
      request,
    );
  }

  /** The session's model account, the accounts it may switch to, and the personal settings. */
  async getSessionModelAccount(
    workspaceId: string,
    sessionId: string,
  ): Promise<SessionModelAccountChoiceResponse> {
    return await this.requestJson<SessionModelAccountChoiceResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/sessions/${sessionId}/model-account`,
    );
  }

  /** Choose the session's model account, or `connectionId: null` for automatic selection. */
  async setSessionModelAccount(
    workspaceId: string,
    sessionId: string,
    request: SetSessionModelAccountChoiceRequest,
  ): Promise<SetSessionModelAccountChoiceResponse> {
    return await this.requestJson<SetSessionModelAccountChoiceResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/sessions/${sessionId}/model-account`,
      request,
    );
  }

  /**
   * Your own model-account preferences in an organization. For a person (a
   * signed-in browser, or an agent acting as one); other callers get 404.
   */
  async getModelAccountPreferences(organizationId: string): Promise<ModelAccountPreferences> {
    return await this.requestJson<ModelAccountPreferences>(
      "GET",
      `/v1/organizations/${organizationId}/me/model-account-preferences`,
    );
  }

  /**
   * Change your own personal-fallback opt-in in an organization. Only a person
   * can: a same-origin browser, or an agent acting as one with full access.
   */
  async updateModelAccountPreferences(
    organizationId: string,
    request: UpdateModelAccountPreferencesRequest,
  ): Promise<ModelAccountPreferences> {
    return await this.requestJson<ModelAccountPreferences>(
      "PATCH",
      `/v1/organizations/${organizationId}/me/model-account-preferences`,
      request,
    );
  }

  /** Fully replace the workspace's hard provider/model allowlist. */
  async updateWorkspaceModelAccessPolicy(
    workspaceId: string,
    request: UpdateWorkspaceModelAccessPolicyRequest,
  ): Promise<WorkspaceModelAccessPolicy> {
    return await this.requestJson<WorkspaceModelAccessPolicy>(
      "PUT",
      `/v1/workspaces/${workspaceId}/model-policy`,
      request,
    );
  }
}
