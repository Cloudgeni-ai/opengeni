import { SEEDANCE_2_5_MODEL_ID, type VideoGenerationResolution } from "@opengeni/contracts";
import type { Settings } from "../settings/schema";

/**
 * Exact Opengeni product price frozen before a managed video request starts.
 * Gateway reporting is delayed for asynchronous video, so this deliberately
 * does not masquerade as provider-reported cost.
 */
export function calculateVideoGenerationCreditCostMicros(
  settings: Settings,
  input: {
    modelId: string;
    resolution: VideoGenerationResolution;
    durationSeconds: number;
  },
): number {
  if (input.modelId !== SEEDANCE_2_5_MODEL_ID) {
    throw new Error(`Missing video generation credit pricing for ${input.modelId}`);
  }
  if (!Number.isSafeInteger(input.durationSeconds) || input.durationSeconds < 1) {
    throw new Error("Video generation duration is invalid for credit pricing");
  }
  const rate =
    input.resolution === "480p"
      ? settings.videoGenerationCredit480pMicrosPerSecond
      : settings.videoGenerationCredit720pMicrosPerSecond;
  const cost = rate * input.durationSeconds;
  if (!Number.isSafeInteger(cost) || cost <= 0 || cost > 1_000_000_000) {
    throw new Error("Video generation credit price exceeds the supported range");
  }
  return cost;
}

/**
 * Reviewed Opengeni customer prices (USD micros per generated image) for
 * Gateway image models. GPT Image 2 and GPT-Image-2.6 Sunburst are token-billed
 * by their provider at the same rates; this covers a high-quality 1024x1024
 * output plus its prompt and a few references. Earlier models keep their price
 * so a deployment that pins one stays priced.
 */
export const IMAGE_GENERATION_CREDIT_MICROS_PER_IMAGE: Readonly<Record<string, number>> =
  Object.freeze({
    "openai/gpt-image-2": 250_000,
    "openai/gpt-image-2.6-sunburst": 250_000,
  });

/**
 * Exact Opengeni product price of one credit-funded image from the configured
 * image model, frozen before the provider request starts. Null means the model
 * has no price, so it must not be offered on Opengeni credits.
 */
export function imageGenerationCreditCostMicros(
  settings: Pick<Settings, "imageGenerationModel" | "imageGenerationCreditMicrosPerImage">,
): number | null {
  if (settings.imageGenerationCreditMicrosPerImage !== undefined) {
    return settings.imageGenerationCreditMicrosPerImage;
  }
  return Object.hasOwn(IMAGE_GENERATION_CREDIT_MICROS_PER_IMAGE, settings.imageGenerationModel)
    ? IMAGE_GENERATION_CREDIT_MICROS_PER_IMAGE[settings.imageGenerationModel]!
    : null;
}
