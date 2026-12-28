import type { ModelRequest, ModelResponse } from "@openai/agents";
import { OpenGeniResponsesModel } from "../model-provider";
import { collectStreamedResponse } from "./streamed-response";

/**
 * The public SDK getResponse() method is runner-facing and always opens a
 * tracing span. Compaction is a standalone model call, so use the same SDK
 * request conversion and Responses transport without manufacturing a runner
 * trace solely to satisfy that wrapper.
 */
export class CompactionResponsesModel extends OpenGeniResponsesModel {
  async fetchResponse(request: ModelRequest): Promise<ModelResponse> {
    if (this.provider.kind !== "codex-subscription" && this.provider.kind !== "xai-subscription") {
      return (await this._fetchResponse(request, false)) as unknown as ModelResponse;
    }
    // Connected subscription proxies are streaming-first. Use the SDK's normal
    // streaming adapter so its
    // terminal reducer, output reconstruction, and failure checks remain the
    // single protocol implementation; only collect the final ModelResponse.
    const response = await collectStreamedResponse(this, request);
    if (!response) throw new Error("Compaction response ended without a terminal response");
    return response;
  }
}
