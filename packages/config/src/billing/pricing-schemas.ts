import { errorMessage } from "@opengeni/contracts/values";
import { z } from "zod";
import { namingSetting } from "../settings/env-values";
import { memoizedSettingsJson } from "../settings/json-cache";

export type ModelPricing = {
  inputMicrosPerMillionTokens: number;
  cachedInputMicrosPerMillionTokens?: number | undefined;
  cacheWriteMicrosPerMillionTokens?: number | undefined;
  outputMicrosPerMillionTokens: number;
  marginBps?: number | undefined;
};

export type ModelPricingScheduleV1 = {
  default: ModelPricing;
  inputTokenTiers?:
    | Array<{
        minimumInputTokens: number;
        pricing: ModelPricing;
      }>
    | undefined;
};

export const ModelPricingSchema = z.object({
  inputMicrosPerMillionTokens: z.number().int().nonnegative(),
  cachedInputMicrosPerMillionTokens: z.number().int().nonnegative().optional(),
  cacheWriteMicrosPerMillionTokens: z.number().int().nonnegative().optional(),
  outputMicrosPerMillionTokens: z.number().int().nonnegative(),
  marginBps: z.number().int().min(0).max(100_000).optional(),
});

export const ModelPricingScheduleSchema = z
  .object({
    default: ModelPricingSchema,
    inputTokenTiers: z
      .array(
        z.object({
          minimumInputTokens: z.number().int().nonnegative(),
          pricing: ModelPricingSchema,
        }),
      )
      .optional(),
  })
  .superRefine((schedule, ctx) => {
    let previous = -1;
    for (const [index, tier] of (schedule.inputTokenTiers ?? []).entries()) {
      if (tier.minimumInputTokens <= previous) {
        ctx.addIssue({
          code: "custom",
          path: ["inputTokenTiers", index, "minimumInputTokens"],
          message: "input-token tier thresholds must be strictly increasing",
        });
      }
      previous = tier.minimumInputTokens;
    }
  });

export function parseModelPricingJson(
  raw: string,
): Record<string, ModelPricing | ModelPricingScheduleV1> {
  return memoizedSettingsJson(parseModelPricingJsonOnce, raw);
}

function parseModelPricingJsonOnce(
  raw: string,
): Record<string, ModelPricing | ModelPricingScheduleV1> {
  if (!raw.trim() || raw.trim() === "{}") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`OPENGENI_MODEL_PRICING_JSON must be valid JSON: ${message}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OPENGENI_MODEL_PRICING_JSON must be a JSON object keyed by model name");
  }
  const out: Record<string, ModelPricing | ModelPricingScheduleV1> = {};
  for (const [model, value] of Object.entries(parsed)) {
    if (!model.trim()) {
      throw new Error("OPENGENI_MODEL_PRICING_JSON contains an empty model name");
    }
    out[model] = namingSetting("OPENGENI_MODEL_PRICING_JSON", () =>
      z.union([ModelPricingSchema, ModelPricingScheduleSchema]).parse(value),
    );
  }
  return out;
}

/** Prices by model id, shared by every caller of the same settings. */
export type ModelPricingSchedules = Readonly<Record<string, ModelPricingScheduleV1>>;
