import type { ModelPricing, ModelPricingScheduleV1 } from "../billing/pricing-schemas";
import {
  type CapabilitySupportV1,
  type ModelCapabilitiesV1,
  ModelCapabilitiesV1Schema,
} from "./capabilities";
import { OpenRouterCatalogModel, OpperCatalogModel } from "./catalog-document";
import { OPUS_5_5_AUTO_COMPACT_TOKEN_LIMIT } from "./claude-models";
import { WORKSPACE_GATEWAY_MODEL_ID_PREFIX } from "./provider-ids";

export const OPENGENI_GATEWAY_MODELS = {
  deepseek: {
    productId: "deepseek-v4-flash-0731",
    workspaceProductId: `${WORKSPACE_GATEWAY_MODEL_ID_PREFIX}deepseek-v4-flash-0731`,
    upstreamModelId: "deepseek/deepseek-v4-flash-0731",
    label: "DeepSeek V4 Flash 0731",
    shortLabel: "DeepSeek V4 Flash",
    providers: ["baseten", "novita", "deepinfra"],
    implicitCaching: true,
  },
  kimi: {
    productId: "kimi-k3",
    workspaceProductId: `${WORKSPACE_GATEWAY_MODEL_ID_PREFIX}kimi-k3`,
    upstreamModelId: "moonshotai/kimi-k3",
    label: "Kimi K3",
    shortLabel: "Kimi K3",
    providers: ["baseten", "fireworks"],
    implicitCaching: true,
  },
} as const;

/**
 * Curated models of a workspace's own OpenRouter connection. The deployment's
 * OpenRouter key serves only the operator's own list
 * (`managedOpenRouterCatalogModels`).
 */
export const OPENGENI_OPENROUTER_MODELS: readonly OpenRouterCatalogModel[] = [
  OpenRouterCatalogModel.parse({
    upstreamModelId: "nvidia/nemotron-3-ultra-550b-a55b:free",
    label: "Nemotron 3 Ultra",
    shortLabel: "Nemotron 3 Ultra",
    // OpenRouter retired the free Nemotron 3 Super (it answers 404), so
    // settings and workspace connections that name it use its successor.
    aliases: ["openrouter/nvidia/nemotron-3-super-120b-a12b:free"],
    capabilities: {
      reasoning: {
        upstream: "supported",
        // OpenRouter /api/v1/models advertises low and medium for this route.
        runnable: true,
        efforts: ["low", "medium"],
        defaultEffort: "medium",
        required: false,
      },
      functionCalling: { upstream: "supported", runnable: true },
      structuredOutput: { upstream: "supported", runnable: true },
      hostedTools: {
        webSearch: { upstream: "unknown", runnable: false },
        xSearch: { upstream: "unknown", runnable: false },
        codeExecution: { upstream: "unknown", runnable: false },
        imageGeneration: { upstream: "unknown", runnable: false },
      },
      inputModalities: ["text"],
      inputFileMediaTypes: [],
      outputModalities: ["text"],
      transports: {
        sse: { upstream: "supported", runnable: true },
        responsesWebSocket: { upstream: "unknown", runnable: false },
        realtimeAudio: { upstream: "unsupported", runnable: false },
      },
      latencyModes: [{ id: "standard", upstream: "unknown", runnable: true }],
    },
    contextWindowTokens: 262_144,
    effectiveContextWindowTokens: 235_929,
    autoCompactTokenLimit: 220_000,
  }),
];

/** Shared Opper Chat capability envelope. Opper accepts every
 * `reasoning_effort` value on every probed route (it ignores values a route
 * does not support rather than failing), so the declared vocabulary is a
 * product choice, never a request-validity guarantee. */
function opperCapabilities(input: {
  reasoning: Pick<
    ModelCapabilitiesV1["reasoning"],
    "upstream" | "runnable" | "efforts" | "defaultEffort"
  >;
  structuredOutput: CapabilitySupportV1;
  image: boolean;
  inputFileMediaTypes: string[];
}): ModelCapabilitiesV1 {
  return ModelCapabilitiesV1Schema.parse({
    reasoning: { ...input.reasoning, required: false },
    // Opengeni sends ordinary OpenAI-compatible Chat function tools.
    functionCalling: { upstream: "supported", runnable: true },
    structuredOutput: {
      upstream: input.structuredOutput,
      runnable: input.structuredOutput === "supported",
    },
    hostedTools: {
      webSearch: { upstream: "unknown", runnable: false },
      xSearch: { upstream: "unknown", runnable: false },
      codeExecution: { upstream: "unknown", runnable: false },
      imageGeneration: { upstream: "unknown", runnable: false },
    },
    inputModalities: input.image ? ["text", "image"] : ["text"],
    inputFileMediaTypes: input.inputFileMediaTypes,
    outputModalities: ["text"],
    transports: {
      sse: { upstream: "supported", runnable: true },
      responsesWebSocket: { upstream: "unsupported", runnable: false },
      realtimeAudio: { upstream: "unsupported", runnable: false },
    },
    promptCaching: { upstream: "unknown", runnable: false, mode: "none" },
    latencyModes: [{ id: "standard", upstream: "supported", runnable: true }],
  });
}

export const OPENGENI_OPPER_MODELS: readonly OpperCatalogModel[] = [
  OpperCatalogModel.parse({
    upstreamModelId: "aws/claude-opus-5-5",
    label: "Claude Opus 5.5",
    shortLabel: "Opus 5.5",
    aliases: [],
    capabilities: opperCapabilities({
      // Opper lists `reasoning.supported` low..max with no default for this
      // route; `reasoning_effort` measurably changes hidden thinking length.
      // Default medium matches the native Claude Opus 5.5 profile.
      reasoning: {
        upstream: "supported",
        runnable: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
      },
      // The route lists text/vision/tools/pdf/reasoning, not structured_output.
      structuredOutput: "unknown",
      image: true,
      inputFileMediaTypes: ["application/pdf"],
    }),
    contextWindowTokens: 1_000_000,
    // 1,000,000 minus Opper's 128,000 max output tokens.
    effectiveContextWindowTokens: 872_000,
    // Same product default as the native Claude Opus 5.5 profile.
    autoCompactTokenLimit: OPUS_5_5_AUTO_COMPACT_TOKEN_LIMIT,
    maxOutputTokens: 128_000,
    pricing: {
      // Opper list: $4.40 input / $0.22 cached input / $5.50 5-minute cache
      // write / $22.00 output per 1M (Bedrock EU regional rate).
      inputMicrosPerMillionTokens: 4_400_000,
      cachedInputMicrosPerMillionTokens: 220_000,
      cacheWriteMicrosPerMillionTokens: 5_500_000,
      outputMicrosPerMillionTokens: 22_000_000,
      marginBps: 500,
    },
  }),
];

/**
 * Reviewed Opper list prices for routes a host may add through
 * OPENGENI_OPPER_MODELS_JSON or the catalog document without its own
 * OPENGENI_MODEL_PRICING_JSON entry. Price only: membership, labels,
 * capabilities and limits always come from configuration.
 */
export const REVIEWED_OPPER_MODEL_PRICING: Readonly<
  Record<string, ModelPricing | ModelPricingScheduleV1>
> = {
  ...Object.fromEntries(
    OPENGENI_OPPER_MODELS.flatMap((model) =>
      model.pricing ? [[model.upstreamModelId, model.pricing] as const] : [],
    ),
  ),
  // Reviewed 2026-10-05: $0.825 input / $0.0825 cached input / $4.125 output.
  "vertexai/gemini-3.8-flash-eu": {
    inputMicrosPerMillionTokens: 825_000,
    cachedInputMicrosPerMillionTokens: 82_500,
    outputMicrosPerMillionTokens: 4_125_000,
    marginBps: 500,
  },
  // Reviewed 2026-10-05: $3.30 input / $0.33 cached / $4.125 cache write / $16.50 output.
  "aws/claude-sonnet-4-6-eu": {
    inputMicrosPerMillionTokens: 3_300_000,
    cachedInputMicrosPerMillionTokens: 330_000,
    cacheWriteMicrosPerMillionTokens: 4_125_000,
    outputMicrosPerMillionTokens: 16_500_000,
    marginBps: 500,
  },
};

/** Keepalive-only progress bound for Opper streams: room for a full 128,000-
 * token hidden-reasoning response at roughly 35 tokens per second. */
export const OPPER_STREAM_PROGRESS_TIMEOUT_MS = 60 * 60_000;

/** Opper's smallest advertised `max_output_tokens` across every Claude route
 * in its 2026-10-05 catalogue (all 70 routes are 64,000 or more). */
export const OPPER_CLAUDE_FAMILY_MAX_OUTPUT_TOKENS = 64_000;

export function isOpperClaudeFamilyModel(upstreamModelId: string): boolean {
  return /(?:^|[/.])claude-/iu.test(upstreamModelId);
}

function isOpperGeminiFamilyModel(upstreamModelId: string): boolean {
  return /(?:^|[/.])gemini-/iu.test(upstreamModelId);
}

/**
 * Capability envelope for a workspace/organization custom Opper id that is not
 * in the configured deployment list. Deterministic and offline (the API and
 * worker must derive the same frozen definition, so no live `GET /models`):
 * - reasoning is runnable with low/medium/high, because Opper accepts any
 *   effort on every probed route and ignores one a route does not support;
 * - image input is on for the Claude and Gemini families, where every route
 *   in Opper's catalogue lists vision; other families stay text-only;
 * - typed file input stays off (Opengeni sends documents to the sandbox).
 */
export function opperCustomModelCapabilities(upstreamModelId: string): ModelCapabilitiesV1 {
  return opperCapabilities({
    reasoning: {
      upstream: "unknown",
      runnable: true,
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
    },
    structuredOutput: "unknown",
    image: isOpperClaudeFamilyModel(upstreamModelId) || isOpperGeminiFamilyModel(upstreamModelId),
    inputFileMediaTypes: [],
  });
}
