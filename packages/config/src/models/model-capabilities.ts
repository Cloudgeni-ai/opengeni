import { type CompatibleModelReasoning, vertexAiEndpointOf } from "@opengeni/contracts";
import {
  type ConnectedModelListPrice,
  connectedModelListPriceFields,
} from "../billing/connected-list-prices";
import { configuredAllowedReasoningEfforts } from "../settings/environment-access";
import type { Settings } from "../settings/schema";
import { GPT63_ASTRA_SLUG, isReviewedGptVisionModel } from "./builtin-models";
import type { ModelCapabilitiesV1 } from "./capabilities";
import { normalizeCapabilities } from "./registry-normalization";

export function legacyModelCapabilities(
  settings: Settings,
  input: {
    reasoningEffort: boolean;
    hostedWebSearch: boolean;
    hostedImageGeneration?: boolean;
    vision?: boolean;
  },
): ModelCapabilitiesV1 {
  const reasoningEfforts = input.reasoningEffort ? configuredAllowedReasoningEfforts(settings) : [];
  return normalizeCapabilities({
    reasoning: {
      upstream: input.reasoningEffort ? "supported" : "unknown",
      runnable: input.reasoningEffort,
      efforts: reasoningEfforts,
      defaultEffort: input.reasoningEffort ? settings.openaiReasoningEffort : null,
      required: false,
    },
    functionCalling: { upstream: "unknown", runnable: true },
    structuredOutput: { upstream: "unknown", runnable: false },
    hostedTools: {
      webSearch: {
        upstream: input.hostedWebSearch ? "supported" : "unknown",
        runnable: input.hostedWebSearch,
      },
      xSearch: { upstream: "unknown", runnable: false },
      codeExecution: { upstream: "unknown", runnable: false },
      imageGeneration: {
        upstream: input.hostedImageGeneration ? "supported" : "unknown",
        runnable: input.hostedImageGeneration ?? false,
      },
    },
    inputModalities: input.vision ? ["text", "image"] : ["text"],
    inputFileMediaTypes: [
      "application/json",
      "application/pdf",
      "application/x-yaml",
      "application/yaml",
      "text/*",
    ],
    outputModalities: ["text"],
    transports: {
      sse: { upstream: "unknown", runnable: true },
      responsesWebSocket: { upstream: "unknown", runnable: false },
      realtimeAudio: { upstream: "unknown", runnable: false },
    },
    latencyModes: [{ id: "standard", upstream: "unknown", runnable: true }],
  });
}

/**
 * A model on a customer's own OpenAI or Azure OpenAI route. Its model or
 * deployment name is arbitrary, so nothing is inferred from it: the model
 * takes the reviewed capabilities of the catalogue model it is priced as
 * (an Azure deployment's base model). A reviewed GPT model brings image
 * input, JSON-schema output and reasoning-effort control, which the Responses
 * wire sends natively as `input_image`, `text.format` and `reasoning.effort`,
 * as for the deployment's own GPT models. Without a basis, with an explicit
 * rate instead, or with a basis outside the reviewed families, the
 * conservative text-only declaration stays (reasoning control only where the
 * route declares it, as an organization Azure deployment does).
 */
export function directOpenAIModelCapabilities(
  settings: Settings,
  input: {
    reasoningEffort: boolean;
    price: ConnectedModelListPrice;
    /** The OpenAI API serves this model's audio input (see `directOpenAIAudioInput`). */
    audioInput?: boolean;
  },
): ModelCapabilitiesV1 {
  const basis = connectedModelListPriceFields(input.price).listPricingModelId;
  const reviewed = Boolean(basis && isReviewedGptVisionModel(basis));
  const capabilities = legacyModelCapabilities(settings, {
    reasoningEffort: input.reasoningEffort || reviewed,
    hostedWebSearch: false,
  });
  if (!reviewed) return capabilities;
  return normalizeCapabilities({
    ...capabilities,
    inputModalities: input.audioInput ? ["text", "image", "audio"] : ["text", "image"],
    structuredOutput: { upstream: "supported", runnable: true },
  });
}

/**
 * Measured on the OpenAI API Responses route: gpt-6.3-astra accepts audio
 * input in a message and inside a function call output. Azure deployments
 * are not yet measured. Only recording excerpt tools use this declaration.
 */
export function directOpenAIAudioInput(provider: string, upstreamModelId: string): boolean {
  return provider === "openai" && upstreamModelId === GPT63_ASTRA_SLUG;
}

export function gatewayModelCapabilities(
  settings: Settings,
  input: {
    implicitCaching: boolean;
    vision: boolean;
    inputFileMediaTypes?: string[];
  },
): ModelCapabilitiesV1 {
  const legacy = legacyModelCapabilities(settings, {
    reasoningEffort: true,
    hostedWebSearch: false,
  });
  return normalizeCapabilities({
    ...legacy,
    functionCalling: { upstream: "supported", runnable: true },
    inputModalities: input.vision ? ["text", "image"] : ["text"],
    inputFileMediaTypes: input.inputFileMediaTypes ?? [],
    transports: {
      ...legacy.transports,
      sse: { upstream: "supported", runnable: true },
    },
    promptCaching: input.implicitCaching
      ? { upstream: "supported", runnable: true, mode: "implicit" }
      : { upstream: "unsupported", runnable: false, mode: "none" },
    // Both Gateway products expose one reviewed route policy and no separately
    // billed latency mode.
    latencyModes: [{ id: "standard", upstream: "supported", runnable: true }],
  });
}

/**
 * A model on a workspace's or organization's own OpenAI-compatible endpoint:
 * text in and out with function calling over SSE, the capabilities every
 * such API shares, plus the reasoning levels it declares (read from the
 * endpoint's model listing or set by whoever connected it). Without a
 * declaration it offers no reasoning choice and requests carry no
 * `reasoning_effort`.
 */
export function compatibleModelCapabilities(
  settings: Settings,
  reasoning: CompatibleModelReasoning | null | undefined,
  route?: { baseUrl: string; upstreamModelId: string },
): ModelCapabilitiesV1 {
  const conservative = openRouterCustomModelCapabilities(settings);
  // Gemini on Google's own Vertex AI endpoint is a known model on a known
  // host, unlike an arbitrary server: every Gemini model reads images, and
  // Vertex AI caches a repeated prompt prefix by itself.
  const base =
    route && isVertexAiGeminiRoute(route)
      ? normalizeCapabilities({
          ...conservative,
          inputModalities: ["text", "image"],
          promptCaching: {
            upstream: "supported",
            runnable: true,
            mode: "implicit",
          },
        })
      : conservative;
  if (!reasoning) return base;
  return normalizeCapabilities({
    ...base,
    reasoning: {
      upstream: "supported",
      runnable: true,
      efforts: [...reasoning.efforts],
      defaultEffort: reasoning.defaultEffort,
      required: false,
    },
  });
}

/**
 * The reasoning levels a Gemini model on Vertex AI starts with when the person
 * connecting it gives none. Vertex AI lists no levels, but every Gemini model
 * takes these three as `reasoning_effort`; `minimal` and `xhigh` are refused
 * by some. `medium` is the default Opengeni gives other routes whose levels it
 * cannot read.
 */
export function vertexAiGeminiReasoning(): CompatibleModelReasoning {
  return { efforts: ["low", "medium", "high"], defaultEffort: "medium" };
}

/** Whether a compatible endpoint's model is one of Google's Gemini models on Vertex AI. */
export function isVertexAiGeminiRoute(route: {
  baseUrl: string;
  upstreamModelId: string;
}): boolean {
  return (
    vertexAiEndpointOf(route.baseUrl) !== null && /^google\/gemini-/iu.test(route.upstreamModelId)
  );
}

export function openRouterCustomModelCapabilities(settings: Settings): ModelCapabilitiesV1 {
  const legacy = legacyModelCapabilities(settings, {
    reasoningEffort: false,
    hostedWebSearch: false,
  });
  return normalizeCapabilities({
    ...legacy,
    functionCalling: { upstream: "supported", runnable: true },
    inputModalities: ["text"],
    inputFileMediaTypes: [],
    transports: {
      ...legacy.transports,
      sse: { upstream: "supported", runnable: true },
    },
    promptCaching: { upstream: "unsupported", runnable: false, mode: "none" },
    latencyModes: [{ id: "standard", upstream: "supported", runnable: true }],
  });
}
