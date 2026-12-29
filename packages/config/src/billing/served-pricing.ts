import { bedrockModelsRevision } from "../bedrock";
import type { ConfiguredModel } from "../models/configured-model";
import { configuredModels } from "../models/configured-models";
import { configuredProviders } from "../models/configured-providers";
import type { Settings } from "../settings/schema";
import { derivedFromSettings } from "../settings-derived";
import { azureGlobalStandardSchedule } from "./azure-global-pricing";
import {
  type AzureCatalogueBasis,
  azureDeploymentPriceBps,
  connectedAzureDeploymentType,
  scaledModelPricingSchedule,
} from "./azure-pricing";
import { configuredModelPricingSchedules, registryModelsById } from "./pricing-schedules";
import {
  type ModelPricingScheduleV1,
  type ModelPricingSchedules,
  parseModelPricingJson,
} from "./pricing-schemas";
import { defaultModelPricing } from "./reviewed-pricing";

/**
 * Re-prices the Azure-served models of `schedules` whose rate is a catalogue
 * model's Global Standard rate at the rate of the deployment type that serves
 * them. `catalogueBasis` names the catalogue model a model's rate came from,
 * or null when the rate is the operator's or admin's own (an explicit rate
 * already is that deployment's price and is never changed). A model whose
 * deployment-type price is not verified loses its rate: its usage has no
 * estimate instead of the wrong one.
 *
 * Pricing only. A built-in model's definition keeps its catalogue schedule;
 * the deployment type that changes the price is already part of a declared
 * model's definition version, so accepted turns keep running unchanged.
 */
export function withAzureDeploymentPricing(
  settings: Settings,
  schedules: ModelPricingSchedules,
  catalogueBasis: (model: ConfiguredModel) => AzureCatalogueBasis | null,
): Record<string, ModelPricingScheduleV1> {
  const azureProviders = new Set(
    configuredProviders(settings)
      .filter((provider) => provider.wireProfile === "azure-openai")
      .map((provider) => provider.id),
  );
  if (azureProviders.size === 0) return { ...schedules };
  const served = { ...schedules };
  for (const model of configuredModels(settings)) {
    if (!azureProviders.has(model.providerId)) continue;
    const schedule = served[model.id];
    const basis = schedule ? catalogueBasis(model) : null;
    if (!schedule || basis === null) continue;
    const bps = azureDeploymentPriceBps(
      basis.modelId,
      basis.azureDeployment ? connectedAzureDeploymentType(basis.azureDeployment) : model.residency,
    );
    if (bps === null) delete served[model.id];
    else {
      const globalStandard = azureGlobalStandardSchedule(basis.modelId, schedule);
      served[model.id] = scaledModelPricingSchedule(globalStandard, bps);
    }
  }
  return served;
}

/**
 * The pricing schedules usage is charged and estimated with: the configured
 * schedules, with every Azure deployment priced by its deployment type (see
 * `azureDeploymentPriceBps`). `configuredModelPricingSchedules` stays the
 * catalogue/definition view.
 */
export const servedModelPricingSchedules: (settings: Settings) => ModelPricingSchedules =
  derivedFromSettings(deriveServedModelPricingSchedules, bedrockModelsRevision);

function deriveServedModelPricingSchedules(
  settings: Settings,
): Record<string, ModelPricingScheduleV1> {
  const schedules = configuredModelPricingSchedules(settings);
  const explicit = parseModelPricingJson(settings.modelPricingJson);
  const registry = registryModelsById(settings);
  return withAzureDeploymentPricing(settings, schedules, (model) => {
    if (explicit[model.id] !== undefined || registry.get(model.id)?.pricing) return null;
    return defaultModelPricing[model.id] !== undefined ? { modelId: model.id } : null;
  });
}
