import type { ConnectedModelAzureDeployment, ModelResidencyV1 } from "@opengeni/contracts";
import { GPT63_ASTRA_SLUG } from "../models/builtin-models";
import type { Settings } from "../settings/schema";
import {
  type ModelPricing,
  type ModelPricingScheduleV1,
  parseModelPricingJson,
} from "./pricing-schemas";

/**
 * Azure list prices of the Standard deployment types, relative to Global
 * Standard, in basis points, by base model and data zone. Global Standard is
 * the catalogue rate (the same rate as the OpenAI API list price) for every
 * model listed here, except those in `azureGlobalStandardPricing`, which has
 * Azure's own Global Standard rate.
 *
 * Reviewed 2026-12-09 against the Azure Retail Prices API
 * (https://prices.azure.com/api/retail/prices, serviceName 'Foundry Models',
 * products "Azure OpenAI GPT6", "Azure OpenAI GPT5" and "Azure OpenAI
 * Embedding"; the same meters as
 * https://azure.microsoft.com/pricing/details/cognitive-services/openai-service/).
 * Every Standard "DZ" meter is its "Gl" meter times the factor below, for
 * input, cached input, cache writes and output alike, in both the short and
 * long context tiers. The US data zone is +10% for every model. The EU data
 * zone is +20% for the GPT-6 family and +10% for GPT-5.6 and the embedding
 * models.
 *
 * Not listed means not verified, and an unverified price stays unknown
 * rather than borrowing another one:
 * - Regional Standard: Azure publishes no Regional meter for these chat
 *   models, and the embedding models' Regional price differs by region.
 * - Data zones other than the US and the EU (the residency record has no
 *   finer geography than `other`).
 */
const AZURE_GPT6_DATA_ZONE_BPS = Object.freeze({ us: 11_000, eu: 12_000 });

const AZURE_DATA_ZONE_TEN_PERCENT_BPS = Object.freeze({
  us: 11_000,
  eu: 11_000,
});

export const reviewedAzureDataZonePriceBps: Readonly<
  Record<string, Readonly<Partial<Record<"us" | "eu", number>>>>
> = Object.freeze({
  "gpt-6-astra": AZURE_GPT6_DATA_ZONE_BPS,
  "gpt-6-luna": AZURE_GPT6_DATA_ZONE_BPS,
  "gpt-6-sol": AZURE_GPT6_DATA_ZONE_BPS,
  "gpt-6.1-sol": AZURE_GPT6_DATA_ZONE_BPS,
  "gpt-6.1-terra": AZURE_GPT6_DATA_ZONE_BPS,
  "gpt-6.2-astra": AZURE_GPT6_DATA_ZONE_BPS,
  "gpt-6.2-sol": AZURE_GPT6_DATA_ZONE_BPS,
  "gpt-5.6-luna": AZURE_DATA_ZONE_TEN_PERCENT_BPS,
  "gpt-5.6-sol": AZURE_DATA_ZONE_TEN_PERCENT_BPS,
  "gpt-5.6-terra": AZURE_DATA_ZONE_TEN_PERCENT_BPS,
  "text-embedding-3-large": AZURE_DATA_ZONE_TEN_PERCENT_BPS,
  "text-embedding-3-small": AZURE_DATA_ZONE_TEN_PERCENT_BPS,
});

/**
 * The price of an Azure deployment of `baseModelId` relative to its Global
 * Standard rate, in basis points, from the deployment type its
 * residency record declares; null when that price is not verified.
 *
 * The default is explicit: an Azure deployment that declares no deployment
 * type (`unknown`) is priced as Global Standard, the deployment type Azure
 * creates by default and its lowest Standard rate. Declare the type
 * (`OPENGENI_BUILTIN_MODEL_RESIDENCY_JSON` for built-in models, the
 * provider's or model's `residency` for registry providers) to price a Data
 * Zone or Regional deployment by its own rate.
 */
export function azureDeploymentPriceBps(
  baseModelId: string,
  residency: Pick<ModelResidencyV1, "deploymentType" | "geography">,
): number | null {
  // The public OpenAI rate is verified, but no Microsoft SKU rate is reviewed.
  // Do not assume even Global Standard matches; an explicit price still wins.
  if (baseModelId === GPT63_ASTRA_SLUG) return null;
  switch (residency.deploymentType) {
    case "azure_global":
    case "unknown":
      return 10_000;
    case "azure_data_zone": {
      const zone =
        residency.geography === "us" || residency.geography === "eu" ? residency.geography : null;
      return zone ? (reviewedAzureDataZonePriceBps[baseModelId]?.[zone] ?? null) : null;
    }
    default:
      // Regional Standard, and any non-Azure type on an Azure route.
      return null;
  }
}

function scaledModelPricing(pricing: ModelPricing, bps: number): ModelPricing {
  const scale = (micros: number) => Math.round((micros * bps) / 10_000);
  return {
    ...pricing,
    inputMicrosPerMillionTokens: scale(pricing.inputMicrosPerMillionTokens),
    ...(pricing.cachedInputMicrosPerMillionTokens === undefined
      ? {}
      : {
          cachedInputMicrosPerMillionTokens: scale(pricing.cachedInputMicrosPerMillionTokens),
        }),
    ...(pricing.cacheWriteMicrosPerMillionTokens === undefined
      ? {}
      : {
          cacheWriteMicrosPerMillionTokens: scale(pricing.cacheWriteMicrosPerMillionTokens),
        }),
    outputMicrosPerMillionTokens: scale(pricing.outputMicrosPerMillionTokens),
  };
}

/** A connected deployment's declared type, in the residency record's terms. */
export function connectedAzureDeploymentType(
  deployment: ConnectedModelAzureDeployment,
): Pick<ModelResidencyV1, "deploymentType" | "geography"> {
  switch (deployment) {
    case "global":
      return { deploymentType: "azure_global", geography: "global" };
    case "data_zone_us":
      return { deploymentType: "azure_data_zone", geography: "us" };
    case "data_zone_eu":
      return { deploymentType: "azure_data_zone", geography: "eu" };
    case "regional":
      return { deploymentType: "azure_regional", geography: "unknown" };
  }
}

/**
 * Whether an Azure deployment priced from `modelId` under `deployment` has a
 * known rate: the operator's own explicit rate for that model, or a reviewed
 * Azure price for that deployment type.
 */
export function connectedAzureDeploymentPriceKnown(
  settings: Settings,
  modelId: string,
  deployment: ConnectedModelAzureDeployment,
): boolean {
  if (parseModelPricingJson(settings.modelPricingJson)[modelId] !== undefined) return true;
  return azureDeploymentPriceBps(modelId, connectedAzureDeploymentType(deployment)) !== null;
}

export type AzureCatalogueBasis = {
  /** The catalogue model whose Global Standard rate the model's rate is. */
  modelId: string;
  /** A connected deployment's own declared type, which wins over residency. */
  azureDeployment?: ConnectedModelAzureDeployment | null | undefined;
};

export function scaledModelPricingSchedule(
  schedule: ModelPricingScheduleV1,
  bps: number,
): ModelPricingScheduleV1 {
  if (bps === 10_000) return schedule;
  return {
    ...schedule,
    default: scaledModelPricing(schedule.default, bps),
    ...(schedule.inputTokenTiers
      ? {
          inputTokenTiers: schedule.inputTokenTiers.map((tier) => ({
            ...tier,
            pricing: scaledModelPricing(tier.pricing, bps),
          })),
        }
      : {}),
  };
}
