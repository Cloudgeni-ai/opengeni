import { type ConnectedModelAzureDeployment, directModelConnectionSpec } from "@opengeni/contracts";
import { bedrockModelsRevision } from "../bedrock";
import { DEFAULT_OPENROUTER_MODEL_ID } from "../defaults";
import { builtinProviderId, isDirectOpenAiApiBaseUrl } from "../models/builtin-models";
import type { ConfiguredModel, ResolvedModelProvider } from "../models/configured-model";
import { configuredModels } from "../models/configured-models";
import { configuredProviders } from "../models/configured-providers";
import { configuredRegistryProviders } from "../models/configured-registry";
import { withDirectModelProviders } from "../models/direct-providers";
import {
  configuredGatewayCatalogModels,
  configuredOpperUpstreamModelIds,
  reviewedOpperModelPricing,
} from "../models/gateway-catalogs";
import {
  claudeModelDefinitionKey,
  claudeModelIsDefined,
  configuredModelDefinitions,
} from "../models/live-definitions";
import {
  organizationCompatibleModelId,
  organizationDirectModelIdPrefix,
  withOrganizationCompatibleProviders,
  withOrganizationDirectCatalogProvider,
} from "../models/organization-providers";
import { OPENROUTER_BASE_URL, OPENROUTER_MODEL_ID_PREFIX } from "../models/provider-ids";
import type {
  InternalRegistryProvider,
  RegistryProvider,
} from "../models/provider-registry-schema";
import { normalizeModelPricingSchedule } from "../models/registry-normalization";
import { OPENGENI_GATEWAY_MODELS } from "../models/reviewed-gateway-models";
import type { Settings } from "../settings/schema";
import { derivedFromSettings } from "../settings-derived";
import { azureGlobalStandardSchedule } from "./azure-global-pricing";
import {
  azureDeploymentPriceBps,
  connectedAzureDeploymentType,
  scaledModelPricingSchedule,
} from "./azure-pricing";
import {
  type ConnectedModelListPrice,
  type WorkspaceModelKeyListPrice,
  connectedModelListPriceFields,
} from "./connected-list-prices";
import { configuredModelPricingSchedules, registryModelsById } from "./pricing-schedules";
import {
  type ModelPricing,
  type ModelPricingScheduleV1,
  type ModelPricingSchedules,
  parseModelPricingJson,
} from "./pricing-schemas";
import {
  defaultModelPricing,
  reviewedFreeOpenRouterListPricing,
  reviewedModelListPricing,
} from "./reviewed-pricing";
import { servedModelPricingSchedules, withAzureDeploymentPricing } from "./served-pricing";

/**
 * Insights list-price metadata, including reviewed namespaced provider routes.
 * Kept separate from debit/catalog pricing: adding a comparison must not change
 * an accepted turn's frozen execution-definition hash or payer classification.
 * Inline registry and explicit product-ID prices always win over projections.
 */
export const configuredModelListPricingSchedules: (settings: Settings) => ModelPricingSchedules =
  derivedFromSettings(deriveConfiguredModelListPricingSchedules, bedrockModelsRevision);

function deriveConfiguredModelListPricingSchedules(
  settings: Settings,
): Record<string, ModelPricingScheduleV1> {
  const prices = { ...configuredModelPricingSchedules(settings) };
  const configured = Object.fromEntries(
    Object.entries(parseModelPricingJson(settings.modelPricingJson)).map(([model, pricing]) => [
      model,
      normalizeModelPricingSchedule(pricing),
    ]),
  );
  // Bare new IDs need the actual configured public OpenAI route, not merely a
  // familiar model name. Azure/custom endpoints do not inherit these API rates.
  if (
    settings.openaiProvider === "openai" &&
    isDirectOpenAiApiBaseUrl(settings.openaiBaseUrl ?? "https://api.openai.com/v1")
  ) {
    for (const model of configuredModels(settings)) {
      if (
        model.providerId !== builtinProviderId(settings) ||
        !model.upstreamModelId.startsWith("gpt-") ||
        prices[model.id] !== undefined
      )
        continue;
      const reviewed = reviewedModelListPricing[model.upstreamModelId];
      if (reviewed) prices[model.id] = reviewed;
    }
  }
  for (const provider of configuredRegistryProviders(settings)) {
    for (const model of provider.models) {
      if (prices[model.id] !== undefined) continue;
      const reviewed = reviewedProviderModelPricing(settings, provider, model, configured);
      if (reviewed) prices[model.id] = reviewed;
    }
  }
  // An Azure deployment priced from a catalogue model (a built-in model's
  // default rate, or a connected deployment's base model) is priced by its
  // deployment type. Explicit rates are that deployment's own price.
  const registry = registryModelsById(settings);
  const builtinId = builtinProviderId(settings);
  const served = withAzureDeploymentPricing(settings, prices, (model) => {
    const entry = registry.get(model.id);
    if (configured[model.id] !== undefined || entry?.pricing) return null;
    if (model.providerId !== builtinId) {
      if (!entry || entry.listPricing || !entry.listPricingModelId) return null;
      return configured[entry.listPricingModelId] === undefined
        ? {
            modelId: entry.listPricingModelId,
            azureDeployment: entry.listPricingAzureDeployment,
          }
        : null;
    }
    return defaultModelPricing[model.id] !== undefined ||
      reviewedModelListPricing[model.id] !== undefined
      ? { modelId: model.id }
      : null;
  });
  return withOrganizationDeploymentModelListPrices(settings, served, configured);
}

/** Whether a model is the deployment's own: its built-in route or a deployment registry provider. */
function deploymentConfiguredModel(
  providers: ReadonlyMap<string, ResolvedModelProvider>,
  model: ConfiguredModel,
): ResolvedModelProvider | null {
  const provider = providers.get(model.providerId);
  return provider &&
    (provider.builtin || provider.kind === "api-key" || provider.kind === "anonymous")
    ? provider
    : null;
}

/**
 * An organization's price for the deployment's own models
 * (`organizationDeploymentModelListPrices`) fills only what the deployment
 * leaves unpriced: an operator `OPENGENI_MODEL_PRICING_JSON` entry, a
 * registry rate and a catalogue rate always come first. A base model is
 * priced as for a connected model, an Azure route's at its deployment type;
 * the organization's own rate is never scaled.
 */
function withOrganizationDeploymentModelListPrices(
  settings: Settings,
  schedules: Record<string, ModelPricingScheduleV1>,
  configured: Record<string, ModelPricingScheduleV1>,
): Record<string, ModelPricingScheduleV1> {
  const prices = settings.organizationDeploymentModelListPrices;
  // A Stripe-billed deployment refuses these routes, so a price saved before
  // Stripe was enabled could no longer be removed: it must not apply either.
  if (settings.billingMode === "stripe" || !prices || Object.keys(prices).length === 0)
    return schedules;
  const providers = new Map(
    configuredProviders(settings).map((provider) => [provider.id, provider] as const),
  );
  // A model the deployment charges for (a served, debit price) keeps the
  // provider-cost estimate that price gives it, even without a list rate.
  const charged = servedModelPricingSchedules(settings);
  const result = { ...schedules };
  for (const model of configuredModels(settings)) {
    const price = Object.hasOwn(prices, model.id) ? prices[model.id] : undefined;
    if (!price || result[model.id] !== undefined || charged[model.id] !== undefined) continue;
    const provider = deploymentConfiguredModel(providers, model);
    if (!provider) continue;
    if (price.basis === "custom") {
      result[model.id] = normalizeModelPricingSchedule(price.pricing);
      continue;
    }
    const base = connectedModelBasePricing(price.modelId, configured);
    if (!base) continue;
    // An operator's explicit base rate is a deployment's own price already.
    if (provider.wireProfile !== "azure-openai" || configured[price.modelId] !== undefined) {
      result[model.id] = base;
      continue;
    }
    const bps = azureDeploymentPriceBps(
      price.modelId,
      price.azureDeployment ? connectedAzureDeploymentType(price.azureDeployment) : model.residency,
    );
    if (bps !== null) {
      const globalStandard = azureGlobalStandardSchedule(price.modelId, base);
      result[model.id] = scaledModelPricingSchedule(globalStandard, bps);
    }
  }
  return result;
}

/** The deployment's own model an organization may price, as its administrators see it. */
export type DeploymentModelListPriceTarget = {
  id: string;
  label: string;
  upstreamModelId: string;
  /** Served by Azure OpenAI, so a base-model price may name a deployment type. */
  azureOpenAI: boolean;
  /**
   * The deployment prices it (an operator entry, registry or catalogue
   * rate, as a list or a served price), so an organization's price is never
   * used.
   */
  deploymentPriced: boolean;
};

/**
 * The deployment's own models (its built-in route and deployment registry
 * providers), each with whether the deployment prices it. `settings` is the
 * deployment catalog before any organization or workspace overlay.
 */
export function deploymentModelListPriceTargets(
  settings: Settings,
): DeploymentModelListPriceTarget[] {
  const unpriced = {
    ...settings,
    organizationDeploymentModelListPrices: undefined,
  };
  const schedules = configuredModelListPricingSchedules(unpriced);
  const charged = servedModelPricingSchedules(unpriced);
  const providers = new Map(
    configuredProviders(unpriced).map((provider) => [provider.id, provider] as const),
  );
  const targets: DeploymentModelListPriceTarget[] = [];
  for (const model of configuredModels(unpriced)) {
    const provider = deploymentConfiguredModel(providers, model);
    if (!provider) continue;
    targets.push({
      id: model.id,
      label: model.label,
      upstreamModelId: model.upstreamModelId,
      azureOpenAI: provider.wireProfile === "azure-openai",
      deploymentPriced: schedules[model.id] !== undefined || charged[model.id] !== undefined,
    });
  }
  return targets;
}

/** Whether a deployment model's usage is priced once the organization's `price` applies. */
export function deploymentModelListPriceKnown(
  settings: Settings,
  modelId: string,
  price: WorkspaceModelKeyListPrice | null,
): boolean {
  return deploymentModelListPricesKnown(settings, price ? { [modelId]: price } : {}).has(modelId);
}

/**
 * The models whose usage is priced once all of the organization's `prices`
 * apply, from one pass over the catalog. Each price fills only its own
 * model, so this answers the same as asking model by model.
 */
export function deploymentModelListPricesKnown(
  settings: Settings,
  prices: Readonly<Record<string, WorkspaceModelKeyListPrice>>,
): ReadonlySet<string> {
  const schedules = configuredModelListPricingSchedules({
    ...settings,
    organizationDeploymentModelListPrices:
      Object.keys(prices).length > 0 ? { ...prices } : undefined,
  });
  return new Set(Object.keys(schedules));
}

/**
 * Whether a workspace's own model key's usage gets a list-price estimate,
 * under the same rules as its calls; undefined for any other connection.
 */
export function workspaceModelKeyListPriceKnown(
  settings: Settings,
  connection: Parameters<typeof withDirectModelProviders>[1][number],
): boolean | undefined {
  const spec = directModelConnectionSpec(connection);
  if (!spec) return undefined;
  return modelListPriceKnown(withDirectModelProviders(settings, [connection]), spec.modelId);
}

function connectedModelBasePricing(
  modelId: string,
  configured: Record<string, ModelPricingScheduleV1>,
): ModelPricingScheduleV1 | undefined {
  return configured[modelId] ?? reviewedModelListPricing[modelId] ?? defaultModelPricing[modelId];
}

/**
 * Catalogue models with a known list rate that a connected model can be
 * priced from: the reviewed and built-in rates plus the operator's explicit
 * `OPENGENI_MODEL_PRICING_JSON` entries.
 */
export function connectedModelPriceBasisModelIds(settings: Settings): string[] {
  return [
    ...new Set([
      ...Object.keys(reviewedModelListPricing),
      ...Object.keys(defaultModelPricing),
      ...Object.keys(parseModelPricingJson(settings.modelPricingJson)),
    ]),
  ].sort();
}

/**
 * The priceable catalogue model a provider reported serving, or null. Azure
 * OpenAI answers with a deployment's base model, often with its
 * `-YYYY-MM-DD` snapshot suffix; only that exact form or the exact id
 * matches, never a prefix, label or fuzzy match.
 */
export function connectedModelPriceBasisFromReportedModel(
  settings: Settings,
  reportedModel: unknown,
): string | null {
  if (typeof reportedModel !== "string") return null;
  const ids = new Set(connectedModelPriceBasisModelIds(settings));
  if (ids.has(reportedModel)) return reportedModel;
  const snapshot = /^(.+)-\d{4}-\d{2}-\d{2}$/u.exec(reportedModel);
  return snapshot?.[1] && ids.has(snapshot[1]) ? snapshot[1] : null;
}

/** Whether usage of this configured product model gets a list-price estimate. */
export function modelListPriceKnown(settings: Settings, productModelId: string): boolean {
  return configuredModelListPricingSchedules(settings)[productModelId] !== undefined;
}

/**
 * How an organization's OpenAI model, Azure deployment or OpenAI-compatible
 * endpoint model is priced, for its administrators: the stored price and
 * whether its usage gets an estimate under the same rules as its calls.
 * The route's endpoint does not affect pricing, so a fixed one stands in.
 */
export function organizationConnectedModelListPrice(
  settings: Settings,
  kind: "openai" | "azure_openai" | "openai_compatible",
  model: { upstreamModelId: string } & ConnectedModelListPrice,
): {
  listPrice:
    | {
        basis: "model";
        modelId: string;
        azureDeployment?: ConnectedModelAzureDeployment;
      }
    | { basis: "custom"; pricing: ModelPricing }
    | null;
  listPriceKnown: boolean;
} {
  const stored = connectedModelListPriceFields(model);
  const listPrice = stored.listPricing
    ? { basis: "custom" as const, pricing: stored.listPricing }
    : stored.listPricingModelId
      ? {
          basis: "model" as const,
          modelId: stored.listPricingModelId,
          ...(stored.listPricingAzureDeployment
            ? { azureDeployment: stored.listPricingAzureDeployment }
            : {}),
        }
      : null;
  const entry = { upstreamModelId: model.upstreamModelId, ...stored };
  const endpointId = "00000000-0000-4000-8000-000000000000";
  const overlay =
    kind === "openai_compatible"
      ? withOrganizationCompatibleProviders(settings, [
          {
            id: endpointId,
            baseUrl: "https://endpoint.invalid/v1",
            api: "chat",
            models: [entry],
          },
        ])
      : withOrganizationDirectCatalogProvider(settings, kind, {
          endpoint: "https://resource.openai.azure.com/openai/v1",
          models: [entry],
        });
  const productModelId =
    kind === "openai_compatible"
      ? organizationCompatibleModelId(endpointId, model.upstreamModelId)
      : `${organizationDirectModelIdPrefix(kind)}${model.upstreamModelId}`;
  return {
    listPrice,
    listPriceKnown: modelListPriceKnown(overlay, productModelId),
  };
}

/**
 * A reviewed upstream list rate may also describe a namespaced product route.
 * Never infer a rate by stripping arbitrary prefixes, matching labels, or
 * treating every OpenAI-compatible endpoint as the original provider.
 * This is pricing metadata only: credential selection and payer/metering are
 * still derived exclusively from the accepted execution policy.
 */
function reviewedProviderModelPricing(
  settings: Settings,
  provider: InternalRegistryProvider,
  model: RegistryProvider["models"][number],
  configured: Record<string, ModelPricingScheduleV1>,
): ModelPricingScheduleV1 | undefined {
  // A connected model's own declared price comes first: its explicit rate,
  // else its base model's catalogue rate. Without either it stays unknown
  // unless a reviewed route rule below applies.
  if (model.listPricing) return normalizeModelPricingSchedule(model.listPricing);
  const based = model.listPricingModelId
    ? connectedModelBasePricing(model.listPricingModelId, configured)
    : undefined;
  if (based) return based;
  const upstream = model.upstreamModelId ?? model.id;
  let priceId: string | undefined;
  let nativeClaude = false;
  switch (provider.kind) {
    case "anonymous":
      if (
        provider.baseUrl.replace(/\/$/u, "") === OPENROUTER_BASE_URL &&
        upstream === DEFAULT_OPENROUTER_MODEL_ID.slice(OPENROUTER_MODEL_ID_PREFIX.length)
      ) {
        priceId = DEFAULT_OPENROUTER_MODEL_ID;
      }
      break;
    case "codex-subscription":
      if (upstream.startsWith("gpt-")) priceId = upstream;
      break;
    case "xai-subscription":
      if (upstream.startsWith("grok-")) priceId = upstream;
      break;
    case "cursor-subscription":
      // The engine service always asks for the standard variant; Cursor's own
      // default is a faster one at another price (scripts/local-engines/cursor.ts).
      // Reviewed 2026-12-31 against https://cursor.com/docs/models.
      if (upstream === "composer-2.5")
        return normalizeModelPricingSchedule({
          inputMicrosPerMillionTokens: 500_000,
          cachedInputMicrosPerMillionTokens: 200_000,
          outputMicrosPerMillionTokens: 2_500_000,
        });
      // Other makers' models count against the plan at the maker's own price.
      // Measured 2027-01-01: Cursor's per-run cost equals the list price for
      // GPT-6.3 Astra and Claude Opus 5.6.
      if (upstream.startsWith("gpt-") || upstream.startsWith("grok-")) priceId = upstream;
      else if (claudeModelIsDefined(settings, upstream)) {
        priceId = upstream;
        nativeClaude = true;
      }
      break;
    case "antigravity-subscription":
      // Each Gemini family is one model whose levels are reasoning efforts;
      // the API bills every level at the family's rate. Only reviewed
      // families are priced; the others stay unknown.
      if (upstream === "gemini-4-neon") priceId = upstream;
      break;
    case "anthropic-workspace":
    case "anthropic-organization":
    case "claude-subscription-workspace":
    case "claude-subscription-organization":
    case "claude-subscription":
      if (claudeModelIsDefined(settings, upstream)) {
        priceId = upstream;
        nativeClaude = true;
      }
      break;
    case "direct-openai-workspace":
    case "direct-openai-organization":
      if (isDirectOpenAiApiBaseUrl(provider.baseUrl) && upstream.startsWith("gpt-")) {
        priceId = upstream;
      }
      break;
    case "vercel-gateway-managed":
    case "vercel-gateway-workspace":
    case "vercel-gateway-organization":
      // Only curated, provider-pinned routes use the conservative fallback.
      // Arbitrary Gateway custom models still require exact reported cost or
      // an explicit operator rate, even if their slugs resemble a known model.
      priceId = configuredGatewayCatalogModels(settings).find(
        (candidate) =>
          candidate.upstreamModelId === upstream &&
          Object.values(OPENGENI_GATEWAY_MODELS).some(
            (reviewed) => reviewed.upstreamModelId === candidate.upstreamModelId,
          ),
      )?.productId;
      break;
    case "openrouter-workspace":
    case "openrouter-organization":
    case "openrouter-managed":
      if (upstream === DEFAULT_OPENROUTER_MODEL_ID.slice(OPENROUTER_MODEL_ID_PREFIX.length)) {
        priceId = DEFAULT_OPENROUTER_MODEL_ID;
      }
      break;
    case "opper-managed":
    case "opper-workspace":
    case "opper-organization": {
      // Only reviewed, provider-pinned curated routes carry a static rate.
      // Custom slugs and pools need an explicit operator rate.
      if (!configuredOpperUpstreamModelIds(settings).includes(upstream)) return undefined;
      return reviewedOpperModelPricing(upstream);
    }
    case "api-key":
      // Explicit deployments of the official APIs may use their own product
      // IDs. Custom gateways/proxies and Azure SKUs do not inherit API rates.
      if (isDirectOpenAiApiBaseUrl(provider.baseUrl) && upstream.startsWith("gpt-")) {
        priceId = upstream;
      } else if (provider.baseUrl.replace(/\/$/u, "") === "https://api.x.ai/v1") {
        if (upstream.startsWith("grok-")) priceId = upstream;
      } else if (
        provider.api === "anthropic-messages" &&
        provider.baseUrl.replace(/\/$/u, "") === "https://api.anthropic.com/v1" &&
        claudeModelIsDefined(settings, upstream)
      ) {
        priceId = upstream;
        nativeClaude = true;
      }
      break;
    default:
      return undefined;
  }
  if (!priceId) return undefined;
  // A live `claude/<upstream>` definition's price is that Claude model's list price.
  const definitions = nativeClaude ? configuredModelDefinitions(settings) : {};
  const claudeKey = nativeClaude ? claudeModelDefinitionKey(upstream) : "";
  const livePricing = Object.hasOwn(definitions, claudeKey)
    ? definitions[claudeKey]?.pricing
    : undefined;
  // Explicit upstream overrides retain the existing Codex comparison behavior;
  // a product-ID override or inline registry rate still has higher precedence.
  if (!livePricing && configured[priceId]) return configured[priceId];
  const schedule =
    (livePricing ? normalizeModelPricingSchedule(livePricing) : undefined) ??
    reviewedModelListPricing[priceId] ??
    defaultModelPricing[priceId] ??
    (priceId === DEFAULT_OPENROUTER_MODEL_ID ? reviewedFreeOpenRouterListPricing : undefined);
  if (!schedule) return undefined;
  if (!nativeClaude || provider.anthropic?.cacheTtl !== "1h") return schedule;
  // Anthropic's 1-hour cache writes are 2x base input, rather than 5m's 1.25x.
  const hourCacheWrite = (price: ModelPricing) => ({
    ...price,
    cacheWriteMicrosPerMillionTokens: price.inputMicrosPerMillionTokens * 2,
  });
  return {
    ...schedule,
    default: hourCacheWrite(schedule.default),
    ...(schedule.inputTokenTiers
      ? {
          inputTokenTiers: schedule.inputTokenTiers.map((tier) => ({
            ...tier,
            pricing: hourCacheWrite(tier.pricing),
          })),
        }
      : {}),
  };
}
