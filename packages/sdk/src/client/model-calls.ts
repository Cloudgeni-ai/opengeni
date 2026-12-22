import type {
  DecisionQuestion,
  ModelDecisionRequest,
  ModelDecisionResponse,
  ModelEmbeddingRequest,
  ModelEmbeddingResponse,
} from "@opengeni/contracts";
import { MediaGenerationApi } from "./media-generation";
import type { OpenGeniRequestOptions } from "./options";

/** Direct decisions and embeddings with the deployment's models. @internal */
export class ModelCallsApi extends MediaGenerationApi {
  /** Typed stateless judgments using the deployment's configured decision model. */
  async decide<Q extends Record<string, DecisionQuestion>>(
    workspaceId: string,
    request: ModelDecisionRequest<Q>,
    options?: OpenGeniRequestOptions,
  ): Promise<ModelDecisionResponse<Q>> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/decisions`,
      request,
      {},
      options,
    );
  }

  /**
   * OpenAI-compatible embeddings on an organization OpenAI or Azure OpenAI
   * embedding model (for example `organization-azure-openai/<deployment>`).
   * The answer is the provider's, unchanged: `data[i].embedding` is a float
   * array, or a base64 string with `encoding_format: "base64"`.
   */
  async embed(
    workspaceId: string,
    request: ModelEmbeddingRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ModelEmbeddingResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/embeddings`,
      request,
      {},
      options,
    );
  }
}
