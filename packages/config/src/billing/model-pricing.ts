import type { Settings } from "../settings/schema";
import { configuredModelPricingSchedules } from "./pricing-schedules";
import type { ModelPricing, ModelPricingScheduleV1 } from "./pricing-schemas";

/** Legacy flat projection: returns the default/below-threshold price. */
export function configuredModelPricing(settings: Settings): Record<string, ModelPricing> {
  return Object.fromEntries(
    Object.entries(configuredModelPricingSchedules(settings)).map(([model, schedule]) => [
      model,
      schedule.default,
    ]),
  );
}

/** Select the per-provider-request price at an exact input-token threshold. */
export function selectModelPricing(
  schedule: ModelPricingScheduleV1,
  inputTokens: number,
): ModelPricing {
  const normalizedInputTokens = Math.max(0, Math.floor(inputTokens));
  let selected = schedule.default;
  for (const tier of schedule.inputTokenTiers ?? []) {
    if (normalizedInputTokens < tier.minimumInputTokens) {
      break;
    }
    selected = tier.pricing;
  }
  return selected;
}
