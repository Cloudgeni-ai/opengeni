import { z } from "zod";
import * as primitives from "../primitives";
import { defineModelContractSchema } from "./capabilities";

export const ModelPricingV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z.object({
    inputMicrosPerMillionTokens: primitives.nonnegativeInteger,
    cachedInputMicrosPerMillionTokens: z.number().int().nonnegative().optional(),
    cacheWriteMicrosPerMillionTokens: z.number().int().nonnegative().optional(),
    outputMicrosPerMillionTokens: primitives.nonnegativeInteger,
    marginBps: z.number().int().min(0).max(100_000).optional(),
  }),
);

export type ModelPricingV1 = z.infer<typeof ModelPricingV1>;

export const ModelPricingScheduleV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z.object({
    default: ModelPricingV1,
    inputTokenTiers: z
      .array(
        z.object({
          minimumInputTokens: primitives.nonnegativeInteger,
          pricing: ModelPricingV1,
        }),
      )
      .optional(),
  }),
);

export type ModelPricingScheduleV1 = z.infer<typeof ModelPricingScheduleV1>;
