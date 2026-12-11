// Bundled by openai-websocket-warmup.test.ts with the worker's bundle options:
// prints the SDK request headers the socket warm-up resolves inside a bundle.
import { openAIAgentsRequestHeaders } from "../../src/model-provider-client";

console.log(JSON.stringify(openAIAgentsRequestHeaders()));
