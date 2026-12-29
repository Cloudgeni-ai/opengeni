import { bedrockModelsRevision } from "../bedrock";
import { configuredProviders } from "../models/configured-providers";
import { configuredRegistryProviders } from "../models/configured-registry";
import { configuredModelDefinitions } from "../models/live-definitions";
import type { InternalRegistryProvider } from "../models/provider-registry-schema";
import { normalizeModelPricingSchedule } from "../models/registry-normalization";
import { splitCsv, uniqueValues } from "../settings/env-values";
import type { Settings } from "../settings/schema";
import { derivedFromSettings } from "../settings-derived";
import { azureGlobalStandardPricing } from "./azure-global-pricing";
import {
  type ModelPricingScheduleV1,
  type ModelPricingSchedules,
  parseModelPricingJson,
} from "./pricing-schemas";
import { defaultModelPricing } from "./reviewed-pricing";

export function registryModelsById(
  settings: Settings,
): Map<string, InternalRegistryProvider["models"][number]> {
  return new Map(
    configuredRegistryProviders(settings).flatMap((provider) =>
      provider.models.map((model) => [model.id, model] as const),
    ),
  );
}

/**
 * Effective per-model pricing schedules. Merge order (later wins): built-in
 * flat defaults → registry model flat/scheduled pricing → explicit
 * OPENGENI_MODEL_PRICING_JSON. Explicit entries may be legacy flat prices or a
 * complete schedule, and always replace the lower-precedence schedule.
 */
export const configuredModelPricingSchedules: (settings: Settings) => ModelPricingSchedules =
  derivedFromSettings(deriveConfiguredModelPricingSchedules, bedrockModelsRevision);

function deriveConfiguredModelPricingSchedules(
  settings: Settings,
): Record<string, ModelPricingScheduleV1> {
  const defaults = Object.fromEntries(
    Object.entries(defaultModelPricing).map(([model, pricing]) => [
      model,
      normalizeModelPricingSchedule(pricing),
    ]),
  );
  const registry: Record<string, ModelPricingScheduleV1> = {};
  // A live catalog definition's price wins over every other source.
  const live: Record<string, ModelPricingScheduleV1> = {};
  const definitions = configuredModelDefinitions(settings);
  const hasDefinitions = Object.keys(definitions).length > 0;
  for (const provider of configuredRegistryProviders(settings)) {
    for (const model of provider.models) {
      if (model.pricing) {
        registry[model.id] = normalizeModelPricingSchedule(model.pricing);
      }
      // A product-id definition prices that model; a `claude/<upstream>`
      // definition's price is the model's list price on every Claude route
      // (reviewedProviderModelPricing), as a compiled Claude price is.
      const pricing =
        hasDefinitions && Object.hasOwn(definitions, model.id)
          ? definitions[model.id]?.pricing
          : undefined;
      if (pricing) live[model.id] = normalizeModelPricingSchedule(pricing);
    }
  }
  if (hasDefinitions)
    for (const id of uniqueValues([
      settings.openaiModel,
      ...splitCsv(settings.openaiAllowedModels),
    ])) {
      const pricing = Object.hasOwn(definitions, id) ? definitions[id]?.pricing : undefined;
      if (pricing && live[id] === undefined) live[id] = normalizeModelPricingSchedule(pricing);
    }
  const configured = Object.fromEntries(
    Object.entries(parseModelPricingJson(settings.modelPricingJson)).map(([model, pricing]) => [
      model,
      normalizeModelPricingSchedule(pricing),
    ]),
  );
  return {
    ...defaults,
    ...azureServedDefaults(settings),
    ...registry,
    ...configured,
    ...live,
  };
}

/** Azure's own rate for the built-in models an Azure route of this deployment serves. */
function azureServedDefaults(settings: Settings): Record<string, ModelPricingScheduleV1> {
  const providers = configuredProviders(settings);
  const registry = configuredRegistryProviders(settings);
  return Object.fromEntries(
    Object.entries(azureGlobalStandardPricing).filter(([id]) => {
      const owner = registry.find((provider) => provider.models.some((model) => model.id === id));
      const provider = providers.find((candidate) =>
        owner ? candidate.id === owner.id : candidate.builtin,
      );
      return provider?.wireProfile === "azure-openai";
    }),
  );
}
