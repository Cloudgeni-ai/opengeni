import { CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX } from "./cursor-subscription-ids";
import { ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX } from "@opengeni/antigravity-subscription/constants";
import {
  BEDROCK_CHAT_PROVIDER_ID,
  BEDROCK_MODEL_ID_PREFIX,
  BEDROCK_PROVIDER_ID,
  bedrockProductModelId,
  bedrockRouteScope,
} from "../bedrock";
import { servedModelPricingSchedules } from "../billing/served-pricing";
import { splitCsv } from "../settings/env-values";
import { memoizedSettingsJson } from "../settings/json-cache";
import type { Settings } from "../settings/schema";
import { builtinProviderId } from "./builtin-models";
import type { ConfiguredModel } from "./configured-model";
import { canonicalizeConfiguredModelId, configuredModels } from "./configured-models";
import { opperCredentialProblem } from "./connection-roles";
import { parseCodexCatalogModels } from "./configured-providers";
import { configuredModelCostPolicy, configuredModelNotes } from "./cost-policy";
import { modelDefinitionProblems } from "./definition-problems";
import {
  configuredGatewayCatalogModels,
  configuredOpenRouterCatalogModels,
  configuredOpperCatalogModels,
  isRemovedOpenRouterModelId,
  namesRemovedOpenRouterModel,
  openRouterKeyHasNoModelList,
} from "./gateway-catalogs";
import { configuredModelDefinitions } from "./live-definitions";
import {
  OPENROUTER_MODEL_ID_PREFIX,
  OPPER_MODEL_ID_PREFIX,
  RESERVED_MODEL_PROVIDER_IDS,
  WORKSPACE_OPENROUTER_MODEL_ID_PREFIX,
  WORKSPACE_OPPER_MODEL_ID_PREFIX,
} from "./provider-ids";
import { parseModelProvidersJson } from "./provider-registry-parsing";
import { TENANT_OVERLAY_PROVIDER_KINDS } from "./provider-registry-schema";
import { resolveProviderApiKey } from "./registry-normalization";
import { settingsForTurnExecutionPolicy } from "./turn-execution-policy";

const warnedRemovedOpenRouterModel = new Set<string>();

/** Validation also runs on catalog reads, so each problem is logged once. */
function warnRemovedOpenRouterModelOnce(message: string): void {
  if (warnedRemovedOpenRouterModel.has(message)) return;
  warnedRemovedOpenRouterModel.add(message);
  console.warn(message);
}

/** Validate one fully resolved, secret-bearing executable catalog. */
export function validateModelCatalogSettings(
  settings: Settings,
  source: NodeJS.ProcessEnv = process.env,
  options: {
    /**
     * Refuse a catalog whose live model definitions have problems. Catalog
     * writes (`model-catalog:upsert`) set it. It defaults to true in code
     * mode, whose definitions come from this deploy's environment, and to
     * false in database mode, so a stored definition that a later release
     * stops accepting is skipped with a warning instead of stopping boot.
     */
    refuseInvalidModelDefinitions?: boolean;
  } = {},
): readonly ConfiguredModel[] {
  const costPolicy = configuredModelCostPolicy(settings);
  const notes = configuredModelNotes(settings);
  const registryProviders = parseModelProvidersJson(settings.modelProvidersJson);
  const builtinId = builtinProviderId(settings);
  // A Bedrock application profile chosen as a default or allowed model must
  // name its base, so it is offered even before (or without) discovery.
  const chosen = new Set([settings.openaiModel, ...splitCsv(settings.openaiAllowedModels)]);
  for (const entry of splitCsv(settings.bedrockModels ?? "")) {
    const id = entry.startsWith(BEDROCK_MODEL_ID_PREFIX)
      ? entry.slice(BEDROCK_MODEL_ID_PREFIX.length)
      : entry;
    if (
      settings.bedrockRegion &&
      !id.includes("=") &&
      bedrockRouteScope(id) === "application" &&
      chosen.has(bedrockProductModelId(id))
    )
      throw new Error(
        `OPENGENI_BEDROCK_MODELS: ${id} is a default or allowed model; name the model it copies as ${id}=<profile id> (docs/amazon-bedrock.md)`,
      );
  }
  const opperKeyProblem =
    settings.opperApiKey === undefined ? null : opperCredentialProblem(settings.opperApiKey);
  if (opperKeyProblem) {
    throw new Error(`OPENGENI_OPPER_API_KEY: ${opperKeyProblem}`);
  }
  const providerIds = new Set<string>();
  for (const provider of registryProviders) {
    if (
      TENANT_OVERLAY_PROVIDER_KINDS.has(provider.kind) ||
      provider.kind === "vercel-gateway-managed" ||
      provider.kind === "claude-subscription" ||
      provider.kind === "xai-subscription" ||
      provider.kind === "antigravity-subscription" ||
      provider.kind === "cursor-subscription"
    ) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON provider kind ${provider.kind} is reserved for a reviewed Opengeni credential broker`,
      );
    }
    if (
      provider.models.some((model) =>
        [model.id, ...(model.aliases ?? [])].some((id) =>
          id.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX),
        ),
      )
    ) {
      throw new Error(
        "The antigravity/ model prefix is reserved for Google Antigravity subscriptions",
      );
    }
    if (
      provider.models.some((model) =>
        [model.id, ...(model.aliases ?? [])].some((id) =>
          id.startsWith(CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX),
        ),
      )
    ) {
      throw new Error("The cursor/ model prefix is reserved for Cursor subscriptions");
    }
    if (RESERVED_MODEL_PROVIDER_IDS.has(provider.id)) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON provider id ${provider.id} is reserved for a reviewed Opengeni provider`,
      );
    }
    if (
      (provider.id === BEDROCK_PROVIDER_ID || provider.id === BEDROCK_CHAT_PROVIDER_ID) &&
      settings.bedrockRegion
    ) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON provider id ${provider.id} is used by Amazon Bedrock while OPENGENI_BEDROCK_REGION is set`,
      );
    }
    if (provider.bedrock) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON provider ${provider.id}: Amazon Bedrock is configured with OPENGENI_BEDROCK_* (docs/amazon-bedrock.md)`,
      );
    }
    if (provider.id === builtinId) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON provider id ${provider.id} collides with the built-in provider id`,
      );
    }
    if (providerIds.has(provider.id)) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON contains duplicate provider id ${provider.id}`,
      );
    }
    providerIds.add(provider.id);
    if (
      provider.kind !== "codex-subscription" &&
      provider.kind !== "anonymous" &&
      !resolveProviderApiKey(provider, source)
    ) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON provider ${provider.id} requires a resolvable API key (set apiKey or apiKeyEnv)`,
      );
    }
  }
  // Materialize the normalized catalog at boot so canonical product ids,
  // aliases, definition digests, and capability/pricing normalization are
  // validated even when managed billing is disabled.
  const models = configuredModels(settings);
  // Reading skips an invalid live definition with a warning (the compiled
  // one stays). A catalog write that carries one is refused, and so is
  // OPENGENI_MANAGED_MODELS_JSON in code mode: the operator wrote it for
  // this deploy. A stored database catalog only warns at boot.
  const refuseInvalidModelDefinitions =
    options.refuseInvalidModelDefinitions ?? settings.modelCatalogSource === "code";
  const definedLive =
    Object.keys(configuredModelDefinitions(settings)).length > 0 ||
    registryProviders.some((provider) =>
      provider.models.some(
        (model) => model.maxOutputTokens !== undefined || model.claude !== undefined,
      ),
    );
  if (refuseInvalidModelDefinitions && definedLive) {
    const definitionProblems = modelDefinitionProblems(settings);
    if (definitionProblems.length > 0)
      throw new Error(`Invalid live model definitions: ${definitionProblems.join("; ")}`);
  }
  const defaultCatalogSettings = settingsForTurnExecutionPolicy(settings, settings.openaiModel);
  const policy = settings.creditPromotionPolicy;
  const promotionalModelIds = new Set([
    ...(policy.defaultModelIds ?? []),
    ...(policy.signupModelIds ?? []),
    ...Object.values(policy.offers).flatMap((offer) => offer.eligibleModelIds ?? []),
  ]);
  for (const modelId of promotionalModelIds) {
    if (namesRemovedOpenRouterModel(modelId) && !models.some((model) => model.id === modelId)) {
      warnRemovedOpenRouterModelOnce(
        `OPENGENI_CREDIT_PROMOTION_POLICY_JSON names ${modelId}, which is no longer included in Opengeni. Remove it from the policy.`,
      );
      continue;
    }
    if (!models.some((model) => model.id === modelId && model.cost === "credits")) {
      throw new Error(
        `Promotional credit model ${modelId} must be a canonical credits-billed model in the catalog`,
      );
    }
  }
  const defaultCatalogModels =
    defaultCatalogSettings === settings ? models : configuredModels(defaultCatalogSettings);
  const defaultModelId = canonicalizeConfiguredModelId(
    defaultCatalogSettings,
    settings.openaiModel,
  );
  if (openRouterKeyHasNoModelList(settings)) {
    warnRemovedOpenRouterModelOnce(
      "OPENGENI_OPENROUTER_API_KEY offers no models: Opengeni no longer includes a free OpenRouter model. Chats need another model provider, such as OPENGENI_OPENAI_API_KEY or your own OpenRouter models with their cost policy (docs/model-providers.md).",
    );
  }
  if (!defaultCatalogModels.some((model) => model.id === defaultModelId)) {
    // An upgrade removed this default, so the deployment still starts: chats
    // use another model, or are refused until the operator configures one.
    if (isRemovedOpenRouterModelId(settings, settings.openaiModel)) {
      warnRemovedOpenRouterModelOnce(
        `The default model ${settings.openaiModel} is no longer included in Opengeni. Add a model provider and set OPENGENI_OPENAI_MODEL to one of its models (docs/model-providers.md).`,
      );
    } else if (models.length === 0 && defaultCatalogModels.length === 0) {
      throw new Error("The resolved model catalog contains no executable models");
    } else {
      throw new Error(
        `The default model ${settings.openaiModel} is not executable in the resolved model catalog`,
      );
    }
  }
  // An operator-set credits default must name a credits-billed model in the
  // env catalog; a typo would otherwise fall back silently to the first
  // selectable credits model. Only an explicit value in code catalog mode is
  // checked: the built-in gpt-6-luna may be absent from a custom catalog, and
  // a database catalog is edited independently of this env value, so both keep
  // the documented fallback (docs/model-providers.md) instead of failing
  // every catalog read.
  const explicitCreditsDefault = source.OPENGENI_CREDITS_DEFAULT_MODEL?.trim();
  if (
    explicitCreditsDefault &&
    settings.modelCatalogSource === "code" &&
    settings.billingMode === "stripe"
  ) {
    const creditsDefaultId = canonicalizeConfiguredModelId(settings, settings.creditsDefaultModel);
    const creditsDefault = models.find((model) => model.id === creditsDefaultId);
    if (!creditsDefault && namesRemovedOpenRouterModel(creditsDefaultId)) {
      warnRemovedOpenRouterModelOnce(
        `OPENGENI_CREDITS_DEFAULT_MODEL ${settings.creditsDefaultModel} is no longer included in Opengeni, so another credits model is used. Set it to a model you offer.`,
      );
    } else if (creditsDefault?.cost !== "credits") {
      throw new Error(
        `OPENGENI_CREDITS_DEFAULT_MODEL ${settings.creditsDefaultModel} is not a credits-billed model in the resolved model catalog`,
      );
    }
  }

  const deploymentProductIds = new Set(
    models.filter((model) => model.credentialSource.kind === "deployment").map((model) => model.id),
  );
  const noteProductIds = new Set(models.map((model) => model.id));
  if (settings.resolvedCodexModelsJson !== undefined) {
    for (const model of memoizedSettingsJson(
      parseCodexCatalogModels,
      settings.resolvedCodexModelsJson,
    )) {
      noteProductIds.add(model.id);
    }
  }
  for (const model of configuredGatewayCatalogModels(settings)) {
    deploymentProductIds.add(model.productId);
    noteProductIds.add(model.productId);
    noteProductIds.add(model.workspaceProductId);
  }
  for (const model of configuredOpenRouterCatalogModels(settings)) {
    const productId = `${OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`;
    deploymentProductIds.add(productId);
    noteProductIds.add(productId);
    noteProductIds.add(`${WORKSPACE_OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`);
  }
  for (const model of configuredOpperCatalogModels(settings)) {
    const productId = `${OPPER_MODEL_ID_PREFIX}${model.upstreamModelId}`;
    deploymentProductIds.add(productId);
    noteProductIds.add(productId);
    noteProductIds.add(`${WORKSPACE_OPPER_MODEL_ID_PREFIX}${model.upstreamModelId}`);
  }
  if (settings.modelCatalogSource === "code") {
    for (const productId of Object.keys(costPolicy)) {
      if (!deploymentProductIds.has(productId) && !namesRemovedOpenRouterModel(productId)) {
        throw new Error(
          `OPENGENI_MODEL_COST_POLICY_JSON references unknown deployment model ${productId}`,
        );
      }
    }
  }
  for (const productId of Object.keys(notes)) {
    if (!noteProductIds.has(productId) && !namesRemovedOpenRouterModel(productId)) {
      throw new Error(`OPENGENI_MODEL_NOTES_JSON references unknown catalog model ${productId}`);
    }
  }

  if (settings.billingMode === "stripe" || settings.usageLimitsMode === "managed") {
    // Charged at the served price: an Azure deployment whose deployment-type
    // price is not verified needs an explicit rate rather than a guessed one.
    const pricing = servedModelPricingSchedules(settings);
    const missing = models
      .filter((model) => model.cost === "credits" && !pricing[model.id])
      .map((model) => model.id);
    if (missing.length > 0) {
      throw new Error(
        `Missing model pricing for managed billing model(s): ${missing.join(", ")}. Set OPENGENI_MODEL_PRICING_JSON (an Azure Regional, or Data Zone outside the US and EU, deployment has no reviewed rate).`,
      );
    }
  }
  return models;
}
