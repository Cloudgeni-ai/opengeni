import { type ModelRequest, type ModelResponse, Usage } from "@openai/agents";
import { OpenGeniResponsesModel } from "../model-provider";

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
    let response: ModelResponse | undefined;
    for await (const event of this.getStreamedResponse(request)) {
      if (event.type === "response_done") {
        response = {
          usage: Usage.fromJSON(
            event.response.usage as NonNullable<Parameters<typeof Usage.fromJSON>[0]>,
          ),
          output: event.response.output,
          responseId: event.response.id,
          ...(event.response.requestId ? { requestId: event.response.requestId } : {}),
          ...(event.response.providerData ? { providerData: event.response.providerData } : {}),
        };
      }
    }
    if (!response) throw new Error("Compaction response ended without a terminal response");
    return response;
  }
}
