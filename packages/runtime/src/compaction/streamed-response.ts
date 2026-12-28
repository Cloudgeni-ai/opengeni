import { type Model, type ModelRequest, type ModelResponse, Usage } from "@openai/agents";

/**
 * Send a request as a stream and return its finished response, for a caller
 * that needs only the whole answer. Undefined when the stream ended without a
 * terminal response; a failed stream throws the transport's own error.
 */
export async function collectStreamedResponse(
  model: Pick<Model, "getStreamedResponse">,
  request: ModelRequest,
): Promise<ModelResponse | undefined> {
  let done: ModelResponse | undefined;
  for await (const event of model.getStreamedResponse(request)) {
    if (event.type !== "response_done") continue;
    const { response } = event;
    done = {
      usage: Usage.fromJSON(response.usage as NonNullable<Parameters<typeof Usage.fromJSON>[0]>),
      output: response.output,
      responseId: response.id,
      ...(response.requestId ? { requestId: response.requestId } : {}),
      ...(response.providerData ? { providerData: response.providerData } : {}),
    };
  }
  return done;
}
