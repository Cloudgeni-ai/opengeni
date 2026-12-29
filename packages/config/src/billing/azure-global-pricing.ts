import type { ModelPricingScheduleV1 } from "./pricing-schemas";
import { defaultModelPricing } from "./reviewed-pricing";

/**
 * Azure Global Standard schedules of the built-in models whose Azure rate
 * differs from OpenAI's own. Every other model's Global Standard rate is its
 * `defaultModelPricing` schedule.
 *
 * GPT-5.6 Sol, reviewed 2026-12-28 against the Azure Retail Prices API (see
 * azure-pricing.ts): Azure still lists the rate OpenAI's own API had until its
 * promotion ended.
 */
export const azureGlobalStandardPricing: Readonly<Record<string, ModelPricingScheduleV1>> =
  Object.freeze({
    "gpt-5.6-sol": {
      default: {
        inputMicrosPerMillionTokens: 4_000_000,
        cachedInputMicrosPerMillionTokens: 400_000,
        cacheWriteMicrosPerMillionTokens: 5_000_000,
        outputMicrosPerMillionTokens: 20_000_000,
        marginBps: 500,
      },
      inputTokenTiers: [
        {
          minimumInputTokens: 272_001,
          pricing: {
            inputMicrosPerMillionTokens: 8_000_000,
            cachedInputMicrosPerMillionTokens: 800_000,
            cacheWriteMicrosPerMillionTokens: 10_000_000,
            outputMicrosPerMillionTokens: 30_000_000,
            marginBps: 500,
          },
        },
      ],
    },
  });

/**
 * The Global Standard schedule of an Azure route priced from `modelId`. Only
 * the built-in schedule itself (the same object) is replaced: an operator,
 * registry or live-definition price is that route's own price and is kept,
 * even when its numbers are equal.
 */
export function azureGlobalStandardSchedule(
  modelId: string,
  schedule: ModelPricingScheduleV1,
): ModelPricingScheduleV1 {
  return schedule === defaultModelPricing[modelId]
    ? (azureGlobalStandardPricing[modelId] ?? schedule)
    : schedule;
}
