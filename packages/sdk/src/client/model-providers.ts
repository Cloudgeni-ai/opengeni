import type {
  AddOrganizationAnthropicApiKeyRequest,
  CreateOrganizationCompatibleEndpointModelRequest,
  CreateOrganizationCompatibleEndpointRequest,
  CreateOrganizationProviderCustomModelRequest,
  DeleteOrganizationProviderCustomModelRequest,
  ModelConnectionAccessKind,
  ModelConnectionAccessPolicy,
  ModelConnectionAccessResponse,
  OrganizationAnthropicApiKey,
  OrganizationAnthropicApiKeysResponse,
  OrganizationCompatibleEndpoint,
  OrganizationCompatibleEndpointModel,
  OrganizationCompatibleEndpointsResponse,
  OrganizationDeploymentModel,
  OrganizationDeploymentModelsResponse,
  OrganizationModelProviderConnection,
  OrganizationModelProviderKind,
  OrganizationProviderCustomModel,
  OrganizationProviderCustomModelsResponse,
  ReplaceOrganizationCompatibleEndpointKeyRequest,
  RevokeOrganizationModelProviderConnectionRequest,
  SetOrganizationCompatibleEndpointModelReasoningRequest,
  SetOrganizationCustomModelListPriceRequest,
  SetOrganizationDeploymentModelListPriceRequest,
  UpdateOrganizationAnthropicApiKeyRequest,
  UpsertOrganizationModelProviderConnectionRequest,
} from "../types";
import { ModelPolicyApi } from "./model-policy";

/** Organization model providers, their keys, endpoints and deployments, and access to them. @internal */
export class ModelProvidersApi extends ModelPolicyApi {
  /** Read metadata for one organization-owned model-provider connection. */
  async getOrganizationModelProviderConnection(
    organizationId: string,
    providerKind: OrganizationModelProviderKind,
  ): Promise<OrganizationModelProviderConnection | null> {
    return await this.requestJson<OrganizationModelProviderConnection | null>(
      "GET",
      `/v1/organizations/${organizationId}/model-providers/${providerKind}`,
    );
  }

  /** Connect or rotate one organization-owned provider credential. */
  async upsertOrganizationModelProviderConnection(
    organizationId: string,
    providerKind: OrganizationModelProviderKind,
    request: UpsertOrganizationModelProviderConnectionRequest,
  ): Promise<OrganizationModelProviderConnection> {
    return await this.requestJson<OrganizationModelProviderConnection>(
      "PUT",
      `/v1/organizations/${organizationId}/model-providers/${providerKind}`,
      request,
    );
  }

  /** Revoke one organization-owned provider credential. */
  async revokeOrganizationModelProviderConnection(
    organizationId: string,
    providerKind: OrganizationModelProviderKind,
    request: RevokeOrganizationModelProviderConnectionRequest,
  ): Promise<OrganizationModelProviderConnection> {
    return await this.requestJson<OrganizationModelProviderConnection>(
      "DELETE",
      `/v1/organizations/${organizationId}/model-providers/${providerKind}`,
      request,
    );
  }

  /** List organization-owned exact upstream model slugs. */
  async listOrganizationProviderCustomModels(
    organizationId: string,
    providerKind: OrganizationModelProviderKind,
  ): Promise<OrganizationProviderCustomModelsResponse> {
    return await this.requestJson<OrganizationProviderCustomModelsResponse>(
      "GET",
      `/v1/organizations/${organizationId}/model-providers/${providerKind}/custom-models`,
    );
  }

  /** Add one organization-owned exact upstream model slug. */
  async createOrganizationProviderCustomModel(
    organizationId: string,
    providerKind: OrganizationModelProviderKind,
    request: CreateOrganizationProviderCustomModelRequest,
  ): Promise<OrganizationProviderCustomModel> {
    return await this.requestJson<OrganizationProviderCustomModel>(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/${providerKind}/custom-models`,
      request,
    );
  }

  /** Retire one organization-owned custom model. */
  async deleteOrganizationProviderCustomModel(
    organizationId: string,
    providerKind: OrganizationModelProviderKind,
    customModelId: string,
    request: DeleteOrganizationProviderCustomModelRequest,
  ): Promise<OrganizationProviderCustomModel> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        customModelId,
      )
    ) {
      throw new TypeError("customModelId must be a UUID");
    }
    return await this.requestJson<OrganizationProviderCustomModel>(
      "DELETE",
      `/v1/organizations/${organizationId}/model-providers/${providerKind}/custom-models/${encodeURIComponent(customModelId)}`,
      request,
    );
  }

  /**
   * Set what an organization OpenAI model's or Azure OpenAI deployment's
   * usage costs: the catalogue model it is priced like (an Azure
   * deployment's base model), an explicit rate, or null for unknown.
   */
  async setOrganizationProviderCustomModelListPrice(
    organizationId: string,
    providerKind: "openai" | "azure_openai",
    customModelId: string,
    request: SetOrganizationCustomModelListPriceRequest,
  ): Promise<OrganizationProviderCustomModel> {
    return await this.requestJson<OrganizationProviderCustomModel>(
      "PUT",
      `/v1/organizations/${organizationId}/model-providers/${providerKind}/custom-models/${encodeURIComponent(customModelId)}/list-price`,
      request,
    );
  }

  /**
   * The models this deployment configures itself, each with the price the
   * organization gave it and whether its usage is priced (organization
   * owners and admins).
   */
  async listOrganizationDeploymentModels(
    organizationId: string,
  ): Promise<OrganizationDeploymentModelsResponse> {
    return await this.requestJson<OrganizationDeploymentModelsResponse>(
      "GET",
      `/v1/organizations/${organizationId}/deployment-models`,
    );
  }

  /**
   * Set what the organization's usage of a deployment model costs, while the
   * deployment gives it no price: the catalogue model it is priced like (an
   * Azure deployment's base model), an explicit rate, or null to clear it.
   */
  async setOrganizationDeploymentModelListPrice(
    organizationId: string,
    modelId: string,
    request: SetOrganizationDeploymentModelListPriceRequest,
  ): Promise<OrganizationDeploymentModel> {
    return await this.requestJson<OrganizationDeploymentModel>(
      "PUT",
      `/v1/organizations/${organizationId}/deployment-models/${encodeURIComponent(modelId)}/list-price`,
      request,
    );
  }

  /** List the API keys of the organization's Anthropic API connection (never their values). */
  async listOrganizationAnthropicApiKeys(
    organizationId: string,
  ): Promise<OrganizationAnthropicApiKeysResponse> {
    return await this.requestJson<OrganizationAnthropicApiKeysResponse>(
      "GET",
      `/v1/organizations/${organizationId}/model-providers/anthropic/api-keys`,
    );
  }

  /** Add a further API key to the organization's Anthropic API connection. */
  async addOrganizationAnthropicApiKey(
    organizationId: string,
    request: AddOrganizationAnthropicApiKeyRequest,
  ): Promise<OrganizationAnthropicApiKey> {
    return await this.requestJson<OrganizationAnthropicApiKey>(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/anthropic/api-keys`,
      request,
    );
  }

  /** Rename one further API key of the organization's Anthropic API connection. */
  async updateOrganizationAnthropicApiKey(
    organizationId: string,
    keyId: string,
    request: UpdateOrganizationAnthropicApiKeyRequest,
  ): Promise<OrganizationAnthropicApiKey> {
    return await this.requestJson<OrganizationAnthropicApiKey>(
      "PATCH",
      `/v1/organizations/${organizationId}/model-providers/anthropic/api-keys/${encodeURIComponent(keyId)}`,
      request,
    );
  }

  /** Remove one further API key of the organization's Anthropic API connection. */
  async removeOrganizationAnthropicApiKey(organizationId: string, keyId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/organizations/${organizationId}/model-providers/anthropic/api-keys/${encodeURIComponent(keyId)}`,
    );
  }

  /** Let an API key Anthropic refused for lack of credits serve again. */
  async serveOrganizationAnthropicApiKeyAgain(
    organizationId: string,
    keyId: string,
  ): Promise<OrganizationAnthropicApiKey> {
    return await this.requestJson<OrganizationAnthropicApiKey>(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/anthropic/api-keys/${encodeURIComponent(keyId)}/serve-again`,
    );
  }

  /** List the organization's OpenAI-compatible endpoints and their models. */
  async listOrganizationCompatibleEndpoints(
    organizationId: string,
  ): Promise<OrganizationCompatibleEndpointsResponse> {
    return await this.requestJson<OrganizationCompatibleEndpointsResponse>(
      "GET",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints`,
    );
  }

  /**
   * Connect an OpenAI-compatible endpoint with its first model. `apiKey` is
   * optional: omit it for a server that needs none (Ollama, LM Studio).
   */
  async createOrganizationCompatibleEndpoint(
    organizationId: string,
    request: CreateOrganizationCompatibleEndpointRequest,
  ): Promise<OrganizationCompatibleEndpoint> {
    return await this.requestJson<OrganizationCompatibleEndpoint>(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints`,
      request,
    );
  }

  /**
   * Replace an OpenAI-compatible endpoint's API key, add one to a keyless
   * endpoint, or with an empty key stop sending one.
   */
  async replaceOrganizationCompatibleEndpointKey(
    organizationId: string,
    connectionId: string,
    request: ReplaceOrganizationCompatibleEndpointKeyRequest,
  ): Promise<OrganizationCompatibleEndpoint> {
    return await this.requestJson<OrganizationCompatibleEndpoint>(
      "PUT",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints/${encodeURIComponent(connectionId)}/key`,
      request,
    );
  }

  /** Disconnect an OpenAI-compatible endpoint; its models stop at once. */
  async revokeOrganizationCompatibleEndpoint(
    organizationId: string,
    connectionId: string,
    request: RevokeOrganizationModelProviderConnectionRequest,
  ): Promise<OrganizationCompatibleEndpoint> {
    return await this.requestJson<OrganizationCompatibleEndpoint>(
      "DELETE",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints/${encodeURIComponent(connectionId)}`,
      request,
    );
  }

  /**
   * Add a model to an OpenAI-compatible endpoint. The response also carries
   * the model's `reasoning` levels; list the endpoints to read them typed.
   */
  async createOrganizationCompatibleEndpointModel(
    organizationId: string,
    connectionId: string,
    request: CreateOrganizationCompatibleEndpointModelRequest,
  ): Promise<OrganizationProviderCustomModel> {
    return await this.requestJson<OrganizationProviderCustomModel>(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints/${encodeURIComponent(connectionId)}/models`,
      request,
    );
  }

  /** Set an OpenAI-compatible endpoint model's reasoning levels, or read them again from the endpoint. */
  async setOrganizationCompatibleEndpointModelReasoning(
    organizationId: string,
    connectionId: string,
    customModelId: string,
    request: SetOrganizationCompatibleEndpointModelReasoningRequest,
  ): Promise<OrganizationCompatibleEndpointModel> {
    return await this.requestJson<OrganizationCompatibleEndpointModel>(
      "PUT",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints/${encodeURIComponent(connectionId)}/models/${encodeURIComponent(customModelId)}/reasoning`,
      request,
    );
  }

  /** Set what an OpenAI-compatible endpoint model's usage costs, or null for unknown. */
  async setOrganizationCompatibleEndpointModelListPrice(
    organizationId: string,
    connectionId: string,
    customModelId: string,
    request: SetOrganizationCustomModelListPriceRequest,
  ): Promise<OrganizationCompatibleEndpointModel> {
    return await this.requestJson<OrganizationCompatibleEndpointModel>(
      "PUT",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints/${encodeURIComponent(connectionId)}/models/${encodeURIComponent(customModelId)}/list-price`,
      request,
    );
  }

  /** Remove a model from an OpenAI-compatible endpoint. */
  async deleteOrganizationCompatibleEndpointModel(
    organizationId: string,
    connectionId: string,
    customModelId: string,
    request: DeleteOrganizationProviderCustomModelRequest,
  ): Promise<OrganizationProviderCustomModel> {
    return await this.requestJson<OrganizationProviderCustomModel>(
      "DELETE",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints/${encodeURIComponent(connectionId)}/models/${encodeURIComponent(customModelId)}`,
      request,
    );
  }

  /** Organization subscription management requires an administrator browser session. */
  async getModelConnectionAccess(target: {
    scope: "organizations" | "workspaces";
    scopeId: string;
    kind:
      | "codex"
      | "supergrok"
      | "vercel_gateway"
      | "openrouter"
      | "anthropic"
      | "claude_subscription";
    connectionId: string;
  }): Promise<ModelConnectionAccessResponse>;
  async getModelConnectionAccess(target: {
    scope: "organizations" | "workspaces";
    scopeId: string;
    kind: ModelConnectionAccessKind;
    connectionId: string;
  }): Promise<ModelConnectionAccessResponse>;
  async getModelConnectionAccess(target: {
    scope: "organizations" | "workspaces";
    scopeId: string;
    kind: ModelConnectionAccessKind;
    connectionId: string;
  }): Promise<ModelConnectionAccessResponse> {
    return await this.requestJson(
      "GET",
      `/v1/${target.scope}/${encodeURIComponent(target.scopeId)}/model-connections/${target.kind}/${encodeURIComponent(target.connectionId)}/access`,
    );
  }

  async updateModelConnectionAccess(
    target: {
      scope: "organizations" | "workspaces";
      scopeId: string;
      kind:
        | "codex"
        | "supergrok"
        | "vercel_gateway"
        | "openrouter"
        | "anthropic"
        | "claude_subscription";
      connectionId: string;
    },
    policy: ModelConnectionAccessPolicy,
  ): Promise<ModelConnectionAccessPolicy>;
  async updateModelConnectionAccess(
    target: {
      scope: "organizations" | "workspaces";
      scopeId: string;
      kind: ModelConnectionAccessKind;
      connectionId: string;
    },
    policy: ModelConnectionAccessPolicy,
  ): Promise<ModelConnectionAccessPolicy>;
  async updateModelConnectionAccess(
    target: {
      scope: "organizations" | "workspaces";
      scopeId: string;
      kind: ModelConnectionAccessKind;
      connectionId: string;
    },
    policy: ModelConnectionAccessPolicy,
  ): Promise<ModelConnectionAccessPolicy> {
    return await this.requestJson(
      "PUT",
      `/v1/${target.scope}/${encodeURIComponent(target.scopeId)}/model-connections/${target.kind}/${encodeURIComponent(target.connectionId)}/access`,
      policy,
    );
  }

  /**
   * Stops a workspace from using another workspace's own subscription account
   * that was shared with it. Only the owning workspace or the organization
   * changes the account otherwise. Requires workspace admin.
   */
  async removeModelConnectionFromWorkspace(target: {
    workspaceId: string;
    kind: "codex" | "supergrok" | "claude_subscription";
    connectionId: string;
  }): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${encodeURIComponent(target.workspaceId)}/model-connections/${target.kind}/${encodeURIComponent(target.connectionId)}/access`,
    );
  }
}
