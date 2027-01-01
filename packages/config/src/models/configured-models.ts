import { CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX } from "./cursor-subscription-ids";
import { ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX } from "@opengeni/antigravity-subscription/constants";
import { CODEX_MODEL_ID_PREFIX } from "@opengeni/codex/constants";
import { XAI_SUBSCRIPTION_MODEL_ID_PREFIX } from "@opengeni/xai-subscription";
import { BEDROCK_MODEL_ID_PREFIX, bedrockModelsRevision } from "../bedrock";
import { configuredModelPricingSchedules } from "../billing/pricing-schedules";
import { defaultModelPricing } from "../billing/reviewed-pricing";
import { splitCsv, uniqueValues } from "../settings/env-values";
import { copyPlainData, memoizedSettingsJson } from "../settings/json-cache";
import type { Settings } from "../settings/schema";
import { derivedFromSettings } from "../settings-derived";
import {
  GPT63_ASTRA_SLUG,
  builtinContextLimitsForModel,
  builtinHostedImageGenerationForModel,
  builtinLatencyModesForModel,
  builtinPromptCachingForModel,
  builtinProviderId,
  builtinProviderLabel,
  gpt63AstraReasoning,
  isBuiltinDirectOpenAi,
  isReviewedGptVisionModel,
  productLabelForModelId,
} from "./builtin-models";
import type { CredentialSourceV1 } from "./capabilities";
import type { ConfiguredModel, ResolvedModelProvider } from "./configured-model";
import { configuredProviders, parseCodexCatalogModels } from "./configured-providers";
import { configuredRegistryProviders } from "./configured-registry";
import { resolvedExecutionLimits } from "./context-limits";
import type { ConfiguredModelCostClass } from "./cost-classes";
import { configuredModelCostPolicy } from "./cost-policy";
import { definitionVersionFor } from "./definition-versions";
import {
  configuredGatewayCatalogModels,
  gatewayRequestPolicyForUpstreamModel,
  isRemovedOpenRouterModelId,
} from "./gateway-catalogs";
import { applyLiveModelDefinition } from "./live-definitions";
import { legacyModelCapabilities } from "./model-capabilities";
import { normalizeCapabilities } from "./registry-normalization";
import { builtinModelResidency, registryModelResidency } from "./residency";

export function configuredModelInputIdentities(settings: Settings): string[] {
  return configuredModels(settings).flatMap((model) => [model.id, ...model.aliases]);
}

function configuredCostForModel(
  settings: Settings,
  productModelId: string,
  credentialSource: CredentialSourceV1,
): ConfiguredModelCostClass {
  if (credentialSource.kind === "workspace_connection") return "workspace";
  if (credentialSource.kind === "organization_connection") return "organization";
  if (credentialSource.kind === "connected_subscription") return "subscription";
  return configuredModelCostPolicy(settings)[productModelId] ?? "credits";
}

function finalizeConfiguredModel(
  settings: Settings,
  provider: ResolvedModelProvider,
  input: Omit<ConfiguredModel, "schemaVersion" | "definitionVersion" | "executionLimits" | "cost">,
): ConfiguredModel {
  const requestPolicy =
    provider.kind === "vercel-gateway-managed" ||
    provider.kind === "vercel-gateway-workspace" ||
    provider.kind === "vercel-gateway-organization"
      ? gatewayRequestPolicyForUpstreamModel(
          input.upstreamModelId,
          configuredGatewayCatalogModels(settings),
        )
      : undefined;
  const modelWithoutVersion: Omit<ConfiguredModel, "definitionVersion"> = {
    schemaVersion: 1,
    ...input,
    cost: configuredCostForModel(settings, input.id, input.credentialSource),
    ...(requestPolicy ? { requestPolicy } : {}),
    executionLimits: resolvedExecutionLimits(settings, input),
  };
  return {
    ...modelWithoutVersion,
    definitionVersion: definitionVersionFor(modelWithoutVersion, provider),
  };
}

function assertUniqueModelIdentities(models: ConfiguredModel[]): void {
  const canonicalOwners = new Map<string, string>();
  for (const model of models) {
    const previous = canonicalOwners.get(model.id);
    if (previous !== undefined) {
      throw new Error(
        `OPENGENI_MODEL_PROVIDERS_JSON model id ${JSON.stringify(model.id)} is declared by both ${previous} and ${model.providerId}`,
      );
    }
    canonicalOwners.set(model.id, model.providerId);
  }

  const acceptedInputs = new Map(canonicalOwners);
  for (const model of models) {
    const ownAliases = new Set<string>();
    for (const alias of model.aliases) {
      if (ownAliases.has(alias)) {
        throw new Error(
          `OPENGENI_MODEL_PROVIDERS_JSON model ${JSON.stringify(model.id)} contains duplicate alias ${JSON.stringify(alias)}`,
        );
      }
      ownAliases.add(alias);
      const previous = acceptedInputs.get(alias);
      if (previous !== undefined) {
        throw new Error(
          `OPENGENI_MODEL_PROVIDERS_JSON alias ${JSON.stringify(alias)} for model ${JSON.stringify(model.id)} collides with model/provider ${previous}`,
        );
      }
      acceptedInputs.set(alias, model.id);
    }
  }
}

/**
 * Every model a client may use, the built-in provider's models first
 * (configuredAllowedModels-from-openai, mapped to "responses" with
 * hostedWebSearch/contextWindow/reasoningEffort from the flat settings), then
 * each registry provider's models (label→id, hostedWebSearch/reasoningEffort
 * default false), with the default model moved first. An id declared by two
 * providers is an error (assertUniqueModelIdentities), never a silent choice.
 */
export const configuredModels: (settings: Settings) => readonly ConfiguredModel[] =
  derivedFromSettings(deriveConfiguredModels, bedrockModelsRevision);

/** Builds the catalog anew; `configuredModels` shares one result per settings. */
export function deriveConfiguredModels(settings: Settings): ConfiguredModel[] {
  const builtinId = builtinProviderId(settings);
  const builtinLabel = builtinProviderLabel(settings);
  const providers = configuredProviders(settings);
  const providerById = new Map(providers.map((provider) => [provider.id, provider]));
  const pricingSchedules = configuredModelPricingSchedules(settings);
  // The built-in (OpenAI/Azure) provider must NEVER claim a registry-namespaced
  // model id. The worker overwrites settings.openaiModel with the turn's model
  // (apps/worker agent-turn runSettings) — including a `codex/<slug>` id, or a
  // registry id like "accounts/fireworks/models/glm-5p2" — so without this
  // filter the built-in allow-list would emit a `{ id, providerId: <azure> }`
  // entry for it. When the registry or codex-subscription provider also
  // declares the id, that duplicate makes assertUniqueModelIdentities below
  // fail with "declared by both"; when no other provider declares it, the
  // built-in entry would ship the id to Azure as a deployment name (opaque
  // DeploymentNotFound 404). A `<provider>/<model>`-namespaced id (it
  // contains "/") that a registry actually owns is never a valid Azure/OpenAI
  // deployment name, and a `codex/`-prefixed id never is either — exclude both
  // from the built-in list. A BARE id a registry redeclares (e.g. "gpt-5.6-sol")
  // is left in place, and assertUniqueModelIdentities below then fails loud
  // ("declared by both") instead of silently choosing an owner. When
  // a codex/ id has NO codex provider injected (no active subscription) it then
  // resolves to nothing and getModel fails loud with
  // CodexSubscriptionUnavailableError instead of mis-routing to Azure.
  const parsedRegistry = configuredRegistryProviders(settings);
  const registryOwnedIds = new Set(
    parsedRegistry.flatMap((provider) => provider.models.map((model) => model.id)),
  );
  const registryAliases = new Set(
    parsedRegistry.flatMap((provider) => provider.models.flatMap((model) => model.aliases ?? [])),
  );
  const isRegistryNamespaced = (id: string): boolean =>
    id.startsWith(CODEX_MODEL_ID_PREFIX) ||
    id.startsWith(XAI_SUBSCRIPTION_MODEL_ID_PREFIX) ||
    id.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX) ||
    id.startsWith(CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX) ||
    // `bedrock/` ids belong to Bedrock (or a registry provider that lists
    // them); the built-in OpenAI provider never claims one.
    id.startsWith(BEDROCK_MODEL_ID_PREFIX) ||
    isRemovedOpenRouterModelId(settings, id) ||
    registryAliases.has(id) ||
    (id.includes("/") && registryOwnedIds.has(id));
  const builtinProvider = providerById.get(builtinId);
  if (!builtinProvider) {
    throw new Error(`Built-in model provider ${builtinId} is not configured`);
  }
  const out: ConfiguredModel[] = uniqueValues([
    settings.openaiModel,
    ...splitCsv(settings.openaiAllowedModels),
  ])
    .filter((id) => !isRegistryNamespaced(id))
    .map((id) => {
      const capabilities = {
        ...legacyModelCapabilities(settings, {
          reasoningEffort: true,
          hostedWebSearch: settings.webSearchEnabled,
          hostedImageGeneration: builtinHostedImageGenerationForModel(settings, id),
          vision: isReviewedGptVisionModel(id),
        }),
        ...(builtinPromptCachingForModel(id)
          ? { promptCaching: builtinPromptCachingForModel(id)! }
          : {}),
        latencyModes: builtinLatencyModesForModel(id, {
          ultrafast: isBuiltinDirectOpenAi(settings),
        }),
      };
      if (id === GPT63_ASTRA_SLUG && isBuiltinDirectOpenAi(settings)) {
        capabilities.reasoning = gpt63AstraReasoning(capabilities.reasoning);
        capabilities.structuredOutput = {
          upstream: "supported",
          runnable: true,
        };
        // Measured on the OpenAI API Responses route: audio input is accepted
        // in a message and inside a function call output. Only recording
        // excerpt tools use this declaration.
        capabilities.inputModalities = normalizeCapabilities({
          ...capabilities,
          inputModalities: [...capabilities.inputModalities, "audio"],
        }).inputModalities;
      }
      return finalizeConfiguredModel(
        settings,
        builtinProvider,
        applyLiveModelDefinition(
          settings,
          {
            id,
            aliases: [],
            label: productLabelForModelId(id),
            providerId: builtinId,
            providerLabel: builtinLabel,
            api: "responses" as const,
            upstreamModelId: id,
            deployment: { upstreamModelId: id, wireApi: "responses" },
            credentialSource: builtinProvider.credentialSource,
            billing: builtinProvider.billing,
            residency: builtinModelResidency(settings, id),
            capabilities,
            ...(pricingSchedules[id] === undefined ? {} : { pricing: pricingSchedules[id] }),
            ...builtinContextLimitsForModel(settings, id),
            toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
            reasoningEffort: capabilities.reasoning.runnable,
            hostedWebSearch: capabilities.hostedTools.webSearch.runnable,
          },
          {},
        ),
      );
    });
  for (const provider of parsedRegistry) {
    const providerLabel = provider.label ?? provider.id;
    const resolvedProvider = providerById.get(provider.id);
    if (!resolvedProvider) {
      throw new Error(`Registry model provider ${provider.id} is not configured`);
    }
    for (const model of provider.models) {
      const capabilities = model.capabilities
        ? normalizeCapabilities(model.capabilities)
        : legacyModelCapabilities(settings, {
            reasoningEffort: model.reasoningEffort ?? false,
            hostedWebSearch: model.hostedWebSearch ?? false,
          });
      const upstreamModelId = model.upstreamModelId ?? model.id;
      out.push(
        finalizeConfiguredModel(
          settings,
          resolvedProvider,
          applyLiveModelDefinition(
            settings,
            {
              id: model.id,
              aliases: [...(model.aliases ?? [])],
              label: model.label ?? productLabelForModelId(model.id),
              ...(model.logoUrl ? { logoUrl: model.logoUrl } : {}),
              ...(model.shortLabel ? { shortLabel: model.shortLabel } : {}),
              providerId: provider.id,
              providerLabel,
              api: provider.api,
              upstreamModelId,
              deployment: { upstreamModelId, wireApi: provider.api },
              credentialSource: resolvedProvider.credentialSource,
              billing: resolvedProvider.billing,
              residency: registryModelResidency(provider, {
                ...model,
                upstreamModelId,
              }),
              capabilities,
              ...(pricingSchedules[model.id] === undefined
                ? {}
                : { pricing: pricingSchedules[model.id] }),
              ...(model.contextWindowTokens === undefined
                ? {}
                : { contextWindowTokens: model.contextWindowTokens }),
              ...(model.effectiveContextWindowTokens === undefined
                ? {}
                : {
                    effectiveContextWindowTokens: model.effectiveContextWindowTokens,
                  }),
              ...(model.autoCompactTokenLimit === undefined
                ? {}
                : { autoCompactTokenLimit: model.autoCompactTokenLimit }),
              ...(model.toolOutputTruncationTokens === undefined
                ? {}
                : {
                    toolOutputTruncationTokens: model.toolOutputTruncationTokens,
                  }),
              reasoningEffort: capabilities.reasoning.runnable,
              hostedWebSearch: capabilities.hostedTools.webSearch.runnable,
              ...(model.hostedWebSearchContextSize === undefined
                ? {}
                : {
                    hostedWebSearchContextSize: model.hostedWebSearchContextSize,
                  }),
            },
            {
              maxOutputTokens: model.maxOutputTokens,
              claude: model.claude,
              definition: model.definition,
            },
          ),
        ),
      );
    }
  }
  assertUniqueModelIdentities(out);
  const defaultIndex = out.findIndex(
    (model) => model.id === settings.openaiModel || model.aliases.includes(settings.openaiModel),
  );
  return defaultIndex > 0
    ? [out[defaultIndex]!, ...out.slice(0, defaultIndex), ...out.slice(defaultIndex + 1)]
    : out;
}

/** Resolve a known canonical id or alias. Unknown strings are returned unchanged. */
export function canonicalizeConfiguredModelId(settings: Settings, modelId: string): string {
  const models = configuredModels(settings);
  const canonical = models.find((model) => model.id === modelId);
  if (canonical) {
    return canonical.id;
  }
  return models.find((model) => model.aliases.includes(modelId))?.id ?? modelId;
}

/**
 * Allowed model ids in selection order. Reimplemented on top of
 * configuredModels so it is the union of the built-in allow-list and every
 * registry provider's ids, de-duplicated. INVARIANT (existing callers + tests
 * depend on it): settings.openaiModel is always first, then the rest of the
 * openai allow-list, then registry ids.
 */
export function configuredAllowedModels(settings: Settings): string[] {
  return configuredModels(settings)
    .filter((model) => isModelAvailableForNewSelection(settings, model.id))
    .map((model) => model.id);
}

/** Retirement is selection metadata, never provider authority or executable identity. */
export function isModelAvailableForNewSelection(settings: Settings, modelId: string): boolean {
  if (!modelId.startsWith(CODEX_MODEL_ID_PREFIX) || settings.resolvedCodexModelsJson === undefined)
    return true;
  const models = memoizedSettingsJson(parseCodexCatalogModels, settings.resolvedCodexModelsJson);
  // A redirected id is an alias of its successor, so it follows that model.
  const model =
    models.find((candidate) => candidate.id === modelId) ??
    models.find((candidate) => candidate.aliases?.includes(modelId));
  return model !== undefined && !model.retired;
}

/**
 * Resolve a model string to the provider that serves it and its configured
 * shape. Returns undefined when the id is not exposed (built-in allow-list nor
 * any registry provider), so the runtime can fall back to the legacy global
 * client path.
 */
export function resolveModelProvider(
  settings: Settings,
  modelId: string,
): { provider: ResolvedModelProvider; model: ConfiguredModel } | undefined {
  // Canonical ids take precedence over aliases.
  const models = configuredModels(settings);
  const model =
    models.find((candidate) => candidate.id === modelId) ??
    models.find((candidate) => candidate.aliases.includes(modelId));
  if (!model) {
    return undefined;
  }
  const provider = configuredProviders(settings).find(
    (candidate) => candidate.id === model.providerId,
  );
  if (!provider) {
    return undefined;
  }
  // The catalog is shared; the caller gets a model of its own. Only a built-in
  // price stays the same object: that is how `definitionPricing` tells it from
  // an operator's equal price when an older definition is recomputed.
  const shared = new Map<object, unknown>();
  if (model.pricing && Object.values(defaultModelPricing).includes(model.pricing))
    shared.set(model.pricing, model.pricing);
  return { provider, model: copyPlainData(model, shared, false) as ConfiguredModel };
}
