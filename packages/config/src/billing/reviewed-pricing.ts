import { OPENGENI_GATEWAY_MODELS } from "../models/reviewed-gateway-models";
import type { ModelPricingScheduleV1 } from "./pricing-schemas";

/**
 * Built-in Opengeni credit pricing schedules.
 *
 * Rates are provider list prices in USD micros per 1M tokens. Debit applies
 * `marginBps` (500 = +5%) on top. Long-context tiers follow OpenAI's
 * ">272K input tokens" rule (threshold exclusive of 272_000).
 *
 * GPT-5.4 and older families are intentionally omitted — they are no longer
 * offered. Codex / connected-subscription turns use `metering: external`, so
 * this map never debits them, but it does provide their equivalent Opengeni
 * credit price when a matching product model is configured.
 *
 * When adding or changing a billed model, run `bun run check:model-pricing`
 * (see docs/model-providers.md § Price audit). That compares this map to
 * llm-prices.com as a ground-truth canary; it does not generate this table.
 */
export const defaultModelPricing: Record<string, ModelPricingScheduleV1> = {
  // OpenAI Standard, reviewed 2026-12-11 against
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra and /api/docs/pricing.
  // The built-in schedule uses 30-minute cache writes. Above 272K input
  // tokens, the long-context rates apply to the entire request.
  "gpt-6.3-astra": {
    default: {
      inputMicrosPerMillionTokens: 8_000_000,
      cachedInputMicrosPerMillionTokens: 400_000,
      cacheWriteMicrosPerMillionTokens: 10_000_000,
      outputMicrosPerMillionTokens: 40_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 16_000_000,
          cachedInputMicrosPerMillionTokens: 800_000,
          cacheWriteMicrosPerMillionTokens: 20_000_000,
          outputMicrosPerMillionTokens: 60_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  // Reviewed 2026-11-18 against https://developers.openai.com/api/docs/pricing
  // and https://developers.openai.com/api/docs/models/gpt-6.2-astra. Cached
  // input is 5% of input; the cache write is the 30-minute rate (1.25x input).
  // Requests with more than 272K input tokens double input and cache rates and
  // pay 1.5x output for the whole request.
  "gpt-6.2-astra": {
    default: {
      // OpenAI list price: $8 / $0.40 cached / $10 cache write / $40 output.
      inputMicrosPerMillionTokens: 8_000_000,
      cachedInputMicrosPerMillionTokens: 400_000,
      cacheWriteMicrosPerMillionTokens: 10_000_000,
      outputMicrosPerMillionTokens: 40_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 16_000_000,
          cachedInputMicrosPerMillionTokens: 800_000,
          cacheWriteMicrosPerMillionTokens: 20_000_000,
          outputMicrosPerMillionTokens: 60_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  // Reviewed 2026-11-18 against https://developers.openai.com/api/docs/pricing
  // and https://developers.openai.com/api/docs/models/gpt-6.2-sol. Same rates
  // as GPT-6.1 Sol, with the same >272K whole-request schedule.
  "gpt-6.2-sol": {
    default: {
      // OpenAI list price: $2 / $0.10 cached / $2.50 cache write / $10 output.
      inputMicrosPerMillionTokens: 2_000_000,
      cachedInputMicrosPerMillionTokens: 100_000,
      cacheWriteMicrosPerMillionTokens: 2_500_000,
      outputMicrosPerMillionTokens: 10_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 4_000_000,
          cachedInputMicrosPerMillionTokens: 200_000,
          cacheWriteMicrosPerMillionTokens: 5_000_000,
          outputMicrosPerMillionTokens: 15_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  // No longer a default or Codex model (GPT-6.2 Astra replaced it), but still
  // priced: deployments that name it, Azure deployments of it, retained
  // definitions of accepted turns and recorded usage keep a known rate.
  "gpt-6-astra": {
    default: {
      // OpenAI list price: $10 / $1 cached / $12.50 cache write / $50 output.
      inputMicrosPerMillionTokens: 10_000_000,
      cachedInputMicrosPerMillionTokens: 1_000_000,
      cacheWriteMicrosPerMillionTokens: 12_500_000,
      outputMicrosPerMillionTokens: 50_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        // Prompts with more than 272K input tokens use 2x input and 1.5x output.
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 20_000_000,
          cachedInputMicrosPerMillionTokens: 2_000_000,
          cacheWriteMicrosPerMillionTokens: 25_000_000,
          outputMicrosPerMillionTokens: 75_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  "gpt-6-sol": {
    default: {
      // OpenAI list price: $2 / $0.20 cached / $2.50 cache write / $10 output.
      inputMicrosPerMillionTokens: 2_000_000,
      cachedInputMicrosPerMillionTokens: 200_000,
      cacheWriteMicrosPerMillionTokens: 2_500_000,
      outputMicrosPerMillionTokens: 10_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 4_000_000,
          cachedInputMicrosPerMillionTokens: 400_000,
          cacheWriteMicrosPerMillionTokens: 5_000_000,
          outputMicrosPerMillionTokens: 15_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  "gpt-6-luna": {
    default: {
      // OpenAI list price: $0.10 / $0.01 cached / $0.125 cache write / $0.50 output.
      inputMicrosPerMillionTokens: 100_000,
      cachedInputMicrosPerMillionTokens: 10_000,
      cacheWriteMicrosPerMillionTokens: 125_000,
      outputMicrosPerMillionTokens: 500_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 200_000,
          cachedInputMicrosPerMillionTokens: 20_000,
          cacheWriteMicrosPerMillionTokens: 250_000,
          outputMicrosPerMillionTokens: 750_000,
          marginBps: 500,
        },
      },
    ],
  },
  // OpenAI Standard with 30-minute cache writes, reviewed 2026-12-28 against
  // https://developers.openai.com/api/docs/pricing after the promotional rate
  // ended. Azure keeps its own rate: see azureGlobalStandardPricing.
  "gpt-5.6-sol": {
    default: {
      inputMicrosPerMillionTokens: 5_000_000,
      cachedInputMicrosPerMillionTokens: 500_000,
      cacheWriteMicrosPerMillionTokens: 6_250_000,
      outputMicrosPerMillionTokens: 30_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        // OpenAI: prompts with >272K input tokens use the long-context rate.
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 10_000_000,
          cachedInputMicrosPerMillionTokens: 1_000_000,
          cacheWriteMicrosPerMillionTokens: 12_500_000,
          outputMicrosPerMillionTokens: 45_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  "gpt-5.6-terra": {
    default: {
      inputMicrosPerMillionTokens: 2_000_000,
      cachedInputMicrosPerMillionTokens: 200_000,
      cacheWriteMicrosPerMillionTokens: 2_500_000,
      outputMicrosPerMillionTokens: 12_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 4_000_000,
          cachedInputMicrosPerMillionTokens: 400_000,
          cacheWriteMicrosPerMillionTokens: 5_000_000,
          outputMicrosPerMillionTokens: 18_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  "gpt-5.6-luna": {
    default: {
      inputMicrosPerMillionTokens: 200_000,
      cachedInputMicrosPerMillionTokens: 20_000,
      cacheWriteMicrosPerMillionTokens: 250_000,
      outputMicrosPerMillionTokens: 1_200_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 400_000,
          cachedInputMicrosPerMillionTokens: 40_000,
          cacheWriteMicrosPerMillionTokens: 500_000,
          outputMicrosPerMillionTokens: 1_800_000,
          marginBps: 500,
        },
      },
    ],
  },
  // Conservative Vercel AI Gateway fallback prices. Normal managed Gateway
  // billing uses the exact response Gateway `cost` / `inferenceCost` and applies
  // the same margin. These token rates are used only if that
  // metadata is absent. DeepSeek therefore carries the highest approved route
  // (Novita); both approved Kimi routes have the same list price.
  [OPENGENI_GATEWAY_MODELS.deepseek.productId]: {
    default: {
      inputMicrosPerMillionTokens: 140_000,
      cachedInputMicrosPerMillionTokens: 28_000,
      outputMicrosPerMillionTokens: 280_000,
      marginBps: 500,
    },
  },
  [OPENGENI_GATEWAY_MODELS.kimi.productId]: {
    default: {
      inputMicrosPerMillionTokens: 3_000_000,
      cachedInputMicrosPerMillionTokens: 300_000,
      outputMicrosPerMillionTokens: 15_000_000,
      marginBps: 500,
    },
  },
  // Fireworks AI / GLM 5.2 — the first shipped non-OpenAI registry model. A
  // built-in default pricing entry makes managed billing work out of the box
  // for hosts that expose this model via OPENGENI_MODEL_PROVIDERS_JSON without
  // also setting OPENGENI_MODEL_PRICING_JSON.
  "accounts/fireworks/models/glm-5p2": {
    default: {
      inputMicrosPerMillionTokens: 1_400_000,
      cachedInputMicrosPerMillionTokens: 140_000,
      outputMicrosPerMillionTokens: 4_400_000,
      marginBps: 500,
    },
  },
};

/** Reviewed comparison rates only; never debit or execution-definition defaults. */
export const reviewedModelListPricing: Record<string, ModelPricingScheduleV1> = {
  // Reviewed 2026-11-29 against
  // https://developers.openai.com/api/docs/models/text-embedding-3-large and
  // https://developers.openai.com/api/docs/models/text-embedding-3-small.
  // Embeddings bill input tokens only; there is no cache discount or output.
  "text-embedding-3-large": {
    default: {
      inputMicrosPerMillionTokens: 130_000,
      cachedInputMicrosPerMillionTokens: 130_000,
      outputMicrosPerMillionTokens: 0,
      marginBps: 500,
    },
  },
  "text-embedding-3-small": {
    default: {
      inputMicrosPerMillionTokens: 20_000,
      cachedInputMicrosPerMillionTokens: 20_000,
      outputMicrosPerMillionTokens: 0,
      marginBps: 500,
    },
  },
  // Reviewed 2026-10-03 against https://developers.openai.com/api/docs/pricing
  // and https://ai-gateway.vercel.sh/v1/models. GPT-6.1 Sol's cache-read rate
  // is 5% of input, not GPT-6 Sol's 10%. The long-context boundary is >272K.
  "gpt-6.1-sol": {
    default: {
      inputMicrosPerMillionTokens: 2_000_000,
      cachedInputMicrosPerMillionTokens: 100_000,
      cacheWriteMicrosPerMillionTokens: 2_500_000,
      outputMicrosPerMillionTokens: 10_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 4_000_000,
          cachedInputMicrosPerMillionTokens: 200_000,
          cacheWriteMicrosPerMillionTokens: 5_000_000,
          outputMicrosPerMillionTokens: 15_000_000,
          marginBps: 500,
        },
      },
    ],
  },
  // Reviewed 2026-10-27 against https://developers.openai.com/api/docs/pricing
  // and https://openai.com/index/introducing-gpt-6-1-terra/. GPT-6.1 Terra is
  // half of GPT-6.1 Sol: 5% cache reads, 30-minute cache writes at 1.25x
  // input, and the same whole-request >272K schedule (2x input/cache, 1.5x
  // output). OpenAI serves no Ultrafast tier for it.
  "gpt-6.1-terra": {
    default: {
      inputMicrosPerMillionTokens: 1_000_000,
      cachedInputMicrosPerMillionTokens: 50_000,
      cacheWriteMicrosPerMillionTokens: 1_250_000,
      outputMicrosPerMillionTokens: 5_000_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 272_001,
        pricing: {
          inputMicrosPerMillionTokens: 2_000_000,
          cachedInputMicrosPerMillionTokens: 100_000,
          cacheWriteMicrosPerMillionTokens: 2_500_000,
          outputMicrosPerMillionTokens: 7_500_000,
          marginBps: 500,
        },
      },
    ],
  },
  // xAI Standard API list rates, reviewed 2026-10-03:
  // https://docs.x.ai/developers/models/grok-4.5 (and grok-4.6 / grok-4.7).
  // Preserve the native API's established >=200K boundary. Gateway's separately
  // configured >200K schedule is not interchangeable with this native schedule.
  // xAI's automatic caching has no separate cache-write surcharge.
  ...Object.fromEntries(
    (
      [
        ["grok-4.5", 300_000],
        ["grok-4.6", 500_000],
        ["grok-4.7", 500_000],
      ] as const
    ).map(([model, cachedInput]) => [
      model,
      {
        default: {
          inputMicrosPerMillionTokens: 2_000_000,
          cachedInputMicrosPerMillionTokens: cachedInput,
          outputMicrosPerMillionTokens: 6_000_000,
          marginBps: 500,
        },
        inputTokenTiers: [
          {
            minimumInputTokens: 200_000,
            pricing: {
              inputMicrosPerMillionTokens: 4_000_000,
              cachedInputMicrosPerMillionTokens: cachedInput * 2,
              outputMicrosPerMillionTokens: 12_000_000,
              marginBps: 500,
            },
          },
        ],
      },
    ]),
  ),
  // Gemini API Standard paid tier, reviewed 2026-12-17 against
  // https://ai.google.dev/gemini-api/docs/pricing. Output includes thinking
  // tokens; the rate is flat across the whole context window. Gemini 4 only
  // has implicit caching, so there is no cache-write charge.
  "gemini-4-neon": {
    default: {
      inputMicrosPerMillionTokens: 3_000_000,
      cachedInputMicrosPerMillionTokens: 150_000,
      outputMicrosPerMillionTokens: 15_000_000,
      marginBps: 500,
    },
  },
  // Every reviewed native Claude profile. Standard/global prices include
  // 5-minute cache writes; 1-hour native routes are projected separately.
  // https://platform.claude.com/docs/en/about-claude/pricing (2026-10-08).
  // Opus/Sonnet 5.6 and 5.5 cache reads are 5%, unlike the older models' 10%; none of these
  // models has a long-context premium.
  // Fable 5.2: https://platform.claude.com/docs/en/models/fable-5-2/overview
  // (2026-11-09); its cache reads are 2.5% of input.
  ...Object.fromEntries(
    (
      [
        ["claude-fable-5-2", 8_000_000, 200_000, 10_000_000, 40_000_000],
        ["claude-opus-5-6", 4_000_000, 200_000, 5_000_000, 20_000_000],
        ["claude-sonnet-5-6", 2_000_000, 100_000, 2_500_000, 10_000_000],
        ["claude-opus-5-5", 4_000_000, 200_000, 5_000_000, 20_000_000],
        ["claude-sonnet-5-5", 2_000_000, 100_000, 2_500_000, 10_000_000],
        ["claude-opus-5", 5_000_000, 500_000, 6_250_000, 25_000_000],
        ["claude-sonnet-5", 2_000_000, 200_000, 2_500_000, 10_000_000],
        ["claude-opus-4-8", 5_000_000, 500_000, 6_250_000, 25_000_000],
        ["claude-opus-4-7", 5_000_000, 500_000, 6_250_000, 25_000_000],
        ["claude-opus-4-6", 5_000_000, 500_000, 6_250_000, 25_000_000],
        ["claude-sonnet-4-6", 3_000_000, 300_000, 3_750_000, 15_000_000],
        ["claude-haiku-4-5-20251001", 1_000_000, 100_000, 1_250_000, 5_000_000],
      ] as const
    ).map(([model, input, cachedInput, cacheWrite, output]) => [
      model,
      {
        default: {
          inputMicrosPerMillionTokens: input,
          cachedInputMicrosPerMillionTokens: cachedInput,
          cacheWriteMicrosPerMillionTokens: cacheWrite,
          outputMicrosPerMillionTokens: output,
          marginBps: 500,
        },
      },
    ]),
  ),
  // https://platform.claude.com/docs/en/models/haiku-5-5/overview (2026-10-08).
  // The higher rate applies to the WHOLE request strictly above 100,000 input
  // tokens, including cached input. These are comparison prices, not a quota.
  "claude-haiku-5-5": {
    default: {
      inputMicrosPerMillionTokens: 100_000,
      cachedInputMicrosPerMillionTokens: 10_000,
      cacheWriteMicrosPerMillionTokens: 125_000,
      outputMicrosPerMillionTokens: 500_000,
      marginBps: 500,
    },
    inputTokenTiers: [
      {
        minimumInputTokens: 100_001,
        pricing: {
          inputMicrosPerMillionTokens: 500_000,
          cachedInputMicrosPerMillionTokens: 50_000,
          cacheWriteMicrosPerMillionTokens: 625_000,
          outputMicrosPerMillionTokens: 2_500_000,
          marginBps: 500,
        },
      },
    ],
  },
};

// Explicitly priced free variant, not an unknown rate. List-only metadata
// preserves previously accepted free-route execution definitions.
// https://openrouter.ai/api/v1/models, verified 2026-10-03.
export const reviewedFreeOpenRouterListPricing: ModelPricingScheduleV1 = {
  default: {
    inputMicrosPerMillionTokens: 0,
    cachedInputMicrosPerMillionTokens: 0,
    cacheWriteMicrosPerMillionTokens: 0,
    outputMicrosPerMillionTokens: 0,
    marginBps: 500,
  },
};
