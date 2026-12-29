import type {
  ConnectionMetadata,
  ConnectionResponse,
  CreateWorkspaceGatewayCustomModelRequest,
  CreateWorkspaceOpenRouterCustomModelRequest,
  CreateWorkspaceOpperCustomModelRequest,
  DeleteWorkspaceGatewayCustomModelRequest,
  DeleteWorkspaceOpenRouterCustomModelRequest,
  DeleteWorkspaceOpperCustomModelRequest,
  ModelPriceBasisModelsResponse,
  SetWorkspaceModelKeyListPriceRequest,
  WorkspaceGatewayCustomModel,
  WorkspaceGatewayCustomModelsResponse,
  WorkspaceModelCatalogResponse,
  WorkspaceOpenRouterCustomModel,
  WorkspaceOpenRouterCustomModelsResponse,
  WorkspaceOpperCustomModel,
  WorkspaceOpperCustomModelsResponse,
} from "../types";
import { ModelProvidersApi } from "./model-providers";
import type { OpenGeniRequestOptions } from "./options";

/** The model catalog and custom models. @internal */
export class ModelsApi extends ModelProvidersApi {
  /** Authenticated model definitions plus workspace-specific selectability. */
  async getWorkspaceModelCatalog(
    workspaceId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<WorkspaceModelCatalogResponse> {
    return await this.requestJson<WorkspaceModelCatalogResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/model-catalog`,
      undefined,
      {},
      options,
    );
  }

  /** List workspace-owned unpinned Vercel AI Gateway model slugs. */
  async listWorkspaceGatewayCustomModels(
    workspaceId: string,
  ): Promise<WorkspaceGatewayCustomModelsResponse> {
    return await this.requestJson<WorkspaceGatewayCustomModelsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/gateway-custom-models`,
    );
  }

  /** Add one exact upstream Vercel AI Gateway slug. */
  async createWorkspaceGatewayCustomModel(
    workspaceId: string,
    request: CreateWorkspaceGatewayCustomModelRequest,
  ): Promise<WorkspaceGatewayCustomModel> {
    return await this.requestJson<WorkspaceGatewayCustomModel>(
      "POST",
      `/v1/workspaces/${workspaceId}/gateway-custom-models`,
      request,
    );
  }

  /** Remove one workspace custom Gateway model by its stable row id. */
  async deleteWorkspaceGatewayCustomModel(
    workspaceId: string,
    customModelId: string,
    request: DeleteWorkspaceGatewayCustomModelRequest,
  ): Promise<void> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        customModelId,
      )
    ) {
      throw new TypeError("customModelId must be a UUID");
    }
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/gateway-custom-models/${encodeURIComponent(customModelId)}`,
      request,
    );
  }

  /** List workspace-owned unpinned OpenRouter model slugs. */
  async listWorkspaceOpenRouterCustomModels(
    workspaceId: string,
  ): Promise<WorkspaceOpenRouterCustomModelsResponse> {
    return await this.requestJson<WorkspaceOpenRouterCustomModelsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/openrouter-custom-models`,
    );
  }

  /** Add one exact upstream OpenRouter slug. */
  async createWorkspaceOpenRouterCustomModel(
    workspaceId: string,
    request: CreateWorkspaceOpenRouterCustomModelRequest,
  ): Promise<WorkspaceOpenRouterCustomModel> {
    return await this.requestJson<WorkspaceOpenRouterCustomModel>(
      "POST",
      `/v1/workspaces/${workspaceId}/openrouter-custom-models`,
      request,
    );
  }

  /** Remove one workspace custom OpenRouter model by its stable row id. */
  async deleteWorkspaceOpenRouterCustomModel(
    workspaceId: string,
    customModelId: string,
    request: DeleteWorkspaceOpenRouterCustomModelRequest,
  ): Promise<void> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        customModelId,
      )
    ) {
      throw new TypeError("customModelId must be a UUID");
    }
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/openrouter-custom-models/${encodeURIComponent(customModelId)}`,
      request,
    );
  }

  /** List workspace-owned exact Opper model ids (pools or provider/model routes). */
  async listWorkspaceOpperCustomModels(
    workspaceId: string,
  ): Promise<WorkspaceOpperCustomModelsResponse> {
    return await this.requestJson<WorkspaceOpperCustomModelsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/opper-custom-models`,
    );
  }

  /** Add one exact upstream Opper model id. */
  async createWorkspaceOpperCustomModel(
    workspaceId: string,
    request: CreateWorkspaceOpperCustomModelRequest,
  ): Promise<WorkspaceOpperCustomModel> {
    return await this.requestJson<WorkspaceOpperCustomModel>(
      "POST",
      `/v1/workspaces/${workspaceId}/opper-custom-models`,
      request,
    );
  }

  /** Remove one workspace custom Opper model by its stable row id. */
  async deleteWorkspaceOpperCustomModel(
    workspaceId: string,
    customModelId: string,
    request: DeleteWorkspaceOpperCustomModelRequest,
  ): Promise<void> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        customModelId,
      )
    ) {
      throw new TypeError("customModelId must be a UUID");
    }
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/opper-custom-models/${encodeURIComponent(customModelId)}`,
      request,
    );
  }

  /** List workspace-owned Claude model slugs. */
  async listWorkspaceClaudeCustomModels(
    workspaceId: string,
    providerKind: "anthropic" | "claude_subscription",
  ): Promise<WorkspaceGatewayCustomModelsResponse> {
    return await this.requestJson<WorkspaceGatewayCustomModelsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/model-providers/${providerKind}/custom-models`,
    );
  }

  /** Add an immutable workspace-owned Claude model generation. */
  async createWorkspaceClaudeCustomModel(
    workspaceId: string,
    providerKind: "anthropic" | "claude_subscription",
    request: CreateWorkspaceGatewayCustomModelRequest,
  ): Promise<WorkspaceGatewayCustomModel> {
    return await this.requestJson<WorkspaceGatewayCustomModel>(
      "POST",
      `/v1/workspaces/${workspaceId}/model-providers/${providerKind}/custom-models`,
      request,
    );
  }

  /** Retire a workspace-owned Claude model generation. */
  async deleteWorkspaceClaudeCustomModel(
    workspaceId: string,
    providerKind: "anthropic" | "claude_subscription",
    customModelId: string,
    request: DeleteWorkspaceGatewayCustomModelRequest,
  ): Promise<void> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        customModelId,
      )
    )
      throw new TypeError("customModelId must be a UUID");
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/model-providers/${providerKind}/custom-models/${encodeURIComponent(customModelId)}`,
      request,
    );
  }

  /**
   * Set what a workspace's own OpenAI, Azure OpenAI or OpenAI-compatible
   * model key's model costs: the catalogue model it is priced like (an Azure
   * deployment's base model), an explicit rate, or null for unknown.
   */
  async setWorkspaceModelKeyListPrice(
    workspaceId: string,
    connectionId: string,
    request: SetWorkspaceModelKeyListPriceRequest,
  ): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}/list-price`,
      request,
    );
    return response.connection;
  }

  /** Catalogue models with a known list rate that a workspace model key can be priced like. */
  async listModelPriceBasisModels(workspaceId: string): Promise<ModelPriceBasisModelsResponse> {
    return await this.requestJson<ModelPriceBasisModelsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/model-price-basis-models`,
    );
  }
}
