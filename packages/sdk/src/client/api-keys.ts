import type {
  ApiKey,
  CreateApiKeyRequest,
  CreateApiKeyResponse,
  CreateOrganizationApiKeyRequest,
  CreateOrganizationServiceAccountRequest,
  CreatePersonalApiKeyRequest,
  CreatePersonalApiKeyResponse,
  ListApiKeysResponse,
  ListOrganizationServiceAccountsResponse,
  ListPersonalApiKeysResponse,
  OrganizationServiceAccount,
  UpdateOrganizationServiceAccountRequest,
} from "../types";
import { AgentsApi } from "./agents";

/** Workspace, organization and personal API keys, and organization service accounts. @internal */
export class ApiKeysApi extends AgentsApi {
  async listApiKeys(workspaceId: string): Promise<ApiKey[]> {
    const response = await this.requestJson<ListApiKeysResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/api-keys`,
    );
    return response.apiKeys;
  }

  /** The returned `token` is shown once; only its prefix is stored. */
  async createApiKey(
    workspaceId: string,
    request: CreateApiKeyRequest,
  ): Promise<CreateApiKeyResponse> {
    return await this.requestJson<CreateApiKeyResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/api-keys`,
      request,
    );
  }

  /** Revoke an API key. Returns the revoked key. */
  async deleteApiKey(workspaceId: string, apiKeyId: string): Promise<ApiKey> {
    return await this.requestJson<ApiKey>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/api-keys/${apiKeyId}`,
    );
  }

  async listOrganizationApiKeys(organizationId: string): Promise<ApiKey[]> {
    const response = await this.requestJson<ListApiKeysResponse>(
      "GET",
      `/v1/organizations/${organizationId}/api-keys`,
    );
    return response.apiKeys;
  }

  /**
   * The returned `token` is shown once; only its prefix is stored. The key
   * can't get permissions the caller doesn't hold wherever it reaches (403
   * naming them); the owner and organization keys keep their own limits.
   */
  async createOrganizationApiKey(
    organizationId: string,
    request: CreateOrganizationApiKeyRequest,
  ): Promise<CreateApiKeyResponse> {
    return await this.requestJson<CreateApiKeyResponse>(
      "POST",
      `/v1/organizations/${organizationId}/api-keys`,
      request,
    );
  }

  /** Revoke an organization-scoped API key. Returns the revoked key. */
  async deleteOrganizationApiKey(organizationId: string, apiKeyId: string): Promise<ApiKey> {
    return await this.requestJson<ApiKey>(
      "DELETE",
      `/v1/organizations/${organizationId}/api-keys/${apiKeyId}`,
    );
  }

  /**
   * Keys that act as the person who created them, with their live access in
   * this organization capped by each key's access setting. Everyone sees their
   * own; owners and admins see everyone's.
   */
  async listPersonalApiKeys(organizationId: string): Promise<ListPersonalApiKeysResponse> {
    return await this.requestJson<ListPersonalApiKeysResponse>(
      "GET",
      `/v1/organizations/${organizationId}/personal-api-keys`,
    );
  }

  /** Create a key that acts as you. The token is returned once. */
  async createPersonalApiKey(
    organizationId: string,
    request: CreatePersonalApiKeyRequest,
  ): Promise<CreatePersonalApiKeyResponse> {
    return await this.requestJson<CreatePersonalApiKeyResponse>(
      "POST",
      `/v1/organizations/${organizationId}/personal-api-keys`,
      request,
    );
  }

  /** Revoke a personal key: its next request is refused. Its person, or an admin. */
  async revokePersonalApiKey(organizationId: string, apiKeyId: string): Promise<void> {
    // JSON even without fields: the route admits browsers only as same-origin JSON.
    await this.requestVoid(
      "DELETE",
      `/v1/organizations/${organizationId}/personal-api-keys/${apiKeyId}`,
      {},
    );
  }

  /** Service accounts: organization identities with no person behind them. */
  async listOrganizationServiceAccounts(
    organizationId: string,
  ): Promise<ListOrganizationServiceAccountsResponse> {
    return await this.requestJson<ListOrganizationServiceAccountsResponse>(
      "GET",
      `/v1/organizations/${organizationId}/service-accounts`,
    );
  }

  async getOrganizationServiceAccount(
    organizationId: string,
    serviceAccountId: string,
  ): Promise<OrganizationServiceAccount> {
    return await this.requestJson<OrganizationServiceAccount>(
      "GET",
      `/v1/organizations/${organizationId}/service-accounts/${serviceAccountId}`,
    );
  }

  /** Create a service account; give it keys with `createOrganizationApiKey({ serviceAccountId })`. */
  async createOrganizationServiceAccount(
    organizationId: string,
    request: CreateOrganizationServiceAccountRequest,
  ): Promise<OrganizationServiceAccount> {
    return await this.requestJson<OrganizationServiceAccount>(
      "POST",
      `/v1/organizations/${organizationId}/service-accounts`,
      request,
    );
  }

  /** Rename it or change its role; making it a member narrows its keys at once. */
  async updateOrganizationServiceAccount(
    organizationId: string,
    serviceAccountId: string,
    request: UpdateOrganizationServiceAccountRequest,
  ): Promise<OrganizationServiceAccount> {
    return await this.requestJson<OrganizationServiceAccount>(
      "PATCH",
      `/v1/organizations/${organizationId}/service-accounts/${serviceAccountId}`,
      request,
    );
  }

  /** Delete a service account; every key it holds is revoked at once. */
  async deleteOrganizationServiceAccount(
    organizationId: string,
    serviceAccountId: string,
  ): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/organizations/${organizationId}/service-accounts/${serviceAccountId}`,
    );
  }
}
