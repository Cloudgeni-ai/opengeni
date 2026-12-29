import { z } from "zod";
import type { ModelPricingScheduleV1 } from "../billing/pricing-schemas";
import { memoizedSettingsJson } from "../settings/json-cache";
import type { Settings } from "../settings/schema";
import { isBuiltinDirectOpenAi } from "./builtin-models";
import { GatewayCatalogModel, OpenRouterCatalogModel, OpperCatalogModel } from "./catalog-document";
import type { ConfiguredModel } from "./configured-model";
import { codeModeManagedModels } from "./managed-models";
import {
  OPENROUTER_MODEL_ID_PREFIX,
  OPPER_MODEL_ID_PREFIX,
  WORKSPACE_OPENROUTER_MODEL_ID_PREFIX,
  WORKSPACE_OPPER_MODEL_ID_PREFIX,
} from "./provider-ids";
import { normalizeModelPricingSchedule } from "./registry-normalization";
import {
  OPENGENI_GATEWAY_MODELS,
  OPENGENI_OPENROUTER_MODELS,
  OPENGENI_OPPER_MODELS,
  OPPER_CLAUDE_FAMILY_MAX_OUTPUT_TOKENS,
  REVIEWED_OPPER_MODEL_PRICING,
  isOpperClaudeFamilyModel,
} from "./reviewed-gateway-models";

/**
 * `max_tokens` the Opper Chat adapter sends when a request sets none. Opper's
 * own default is 4,096 output tokens, which hidden reasoning can exhaust before
 * any answer, and Opper rejects (does not clamp) a value above the route's
 * limit. A configured entry's `maxOutputTokens` wins; a Claude-family custom id
 * gets the smallest Claude limit in Opper's catalogue; other ids keep Opper's
 * default.
 */
export function opperMaxOutputTokens(
  settings: Settings,
  upstreamModelId: string,
): number | undefined {
  const configured = configuredOpperCatalogModels(settings).find(
    (model) => model.upstreamModelId === upstreamModelId,
  );
  if (configured?.maxOutputTokens !== undefined) return configured.maxOutputTokens;
  return isOpperClaudeFamilyModel(upstreamModelId)
    ? OPPER_CLAUDE_FAMILY_MAX_OUTPUT_TOKENS
    : undefined;
}

function defaultGatewayCatalogModels(): GatewayCatalogModel[] {
  return [
    {
      ...OPENGENI_GATEWAY_MODELS.deepseek,
      vision: false,
      inputFileMediaTypes: [],
      contextWindowTokens: 1_000_000,
      effectiveContextWindowTokens: 900_000,
      autoCompactTokenLimit: 850_000,
    },
    {
      ...OPENGENI_GATEWAY_MODELS.kimi,
      vision: true,
      inputFileMediaTypes: ["application/pdf"],
      contextWindowTokens: 1_000_000,
      effectiveContextWindowTokens: 900_000,
      autoCompactTokenLimit: 850_000,
    },
  ].map((model) => GatewayCatalogModel.parse(model));
}

function parseGatewayCatalogModels(raw: string): GatewayCatalogModel[] {
  return z.array(GatewayCatalogModel).parse(JSON.parse(raw));
}

export function configuredGatewayCatalogModels(settings: Settings): GatewayCatalogModel[] {
  if (settings.resolvedGatewayModelsJson !== undefined) {
    return memoizedSettingsJson(parseGatewayCatalogModels, settings.resolvedGatewayModelsJson);
  }
  const override = codeModeManagedModels(settings).gatewayModels;
  if (override) return override.map((model) => GatewayCatalogModel.parse(model));
  return defaultGatewayCatalogModels();
}

export function configuredGatewayUpstreamModelIds(settings: Settings): string[] {
  return configuredGatewayCatalogModels(settings).map((model) => model.upstreamModelId);
}

export function configuredGatewayWorkspaceProductModelIds(settings: Settings): string[] {
  return configuredGatewayCatalogModels(settings).map((model) => model.workspaceProductId);
}

export function configuredGatewayOrganizationProductModelIds(settings: Settings): string[] {
  void settings;
  return [];
}

function parseOpenRouterCatalogModels(raw: string): OpenRouterCatalogModel[] {
  return z.array(OpenRouterCatalogModel).parse(JSON.parse(raw));
}

export function configuredOpenRouterCatalogModels(settings: Settings): OpenRouterCatalogModel[] {
  if (settings.resolvedOpenRouterModelsJson !== undefined) {
    return memoizedSettingsJson(
      parseOpenRouterCatalogModels,
      settings.resolvedOpenRouterModelsJson,
    );
  }
  const override = codeModeManagedModels(settings).openrouterModels;
  if (override) return override.map((model) => OpenRouterCatalogModel.parse(model));
  return [...OPENGENI_OPENROUTER_MODELS];
}

function deploymentListsOpenRouterModels(settings: Settings): boolean {
  return (
    settings.resolvedOpenRouterModelsJson !== undefined ||
    codeModeManagedModels(settings).openrouterModels !== undefined
  );
}

/**
 * The models the deployment's own OpenRouter key serves: only those the
 * operator lists. `OPENGENI_OPENROUTER_MODELS` remains the curated list of a
 * workspace's own OpenRouter connection, and keeps older cost policies and
 * notes that name its models valid.
 */
export function managedOpenRouterCatalogModels(settings: Settings): OpenRouterCatalogModel[] {
  return deploymentListsOpenRouterModels(settings)
    ? configuredOpenRouterCatalogModels(settings)
    : [];
}

/** A deployment OpenRouter key whose operator never chose models for it. */
export function openRouterKeyHasNoModelList(settings: Settings): boolean {
  return settings.openrouterApiKey !== undefined && !deploymentListsOpenRouterModels(settings);
}

const REMOVED_OPENROUTER_MODEL_IDS: ReadonlySet<string> = new Set(
  OPENGENI_OPENROUTER_MODELS.flatMap((model) => [
    `${OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`,
    ...model.aliases,
  ]),
);

/** Settings that still name the removed model are ignored instead of stopping the start. */
export function namesRemovedOpenRouterModel(modelId: string): boolean {
  return REMOVED_OPENROUTER_MODEL_IDS.has(modelId);
}

/**
 * Whether an id names the model the deployment's OpenRouter key offered until
 * it was removed. Such an id must not reach OpenAI or Azure instead. A custom
 * OpenAI-compatible base URL without an OpenRouter key always served its own
 * `openrouter/…` ids and still does.
 */
export function isRemovedOpenRouterModelId(settings: Settings, modelId: string): boolean {
  return (
    REMOVED_OPENROUTER_MODEL_IDS.has(modelId) &&
    (settings.openrouterApiKey !== undefined ||
      settings.openaiProvider === "azure" ||
      isBuiltinDirectOpenAi(settings))
  );
}

export function configuredOpenRouterUpstreamModelIds(settings: Settings): string[] {
  return configuredOpenRouterCatalogModels(settings).map((model) => model.upstreamModelId);
}

export function workspaceOpenRouterProductId(modelId: string): string {
  return `${WORKSPACE_OPENROUTER_MODEL_ID_PREFIX}${
    modelId.startsWith(OPENROUTER_MODEL_ID_PREFIX)
      ? modelId.slice(OPENROUTER_MODEL_ID_PREFIX.length)
      : modelId
  }`;
}

export function configuredOpenRouterWorkspaceProductModelIds(settings: Settings): string[] {
  return configuredOpenRouterCatalogModels(settings).flatMap((model) =>
    [model.upstreamModelId, ...model.aliases].map(workspaceOpenRouterProductId),
  );
}

export function configuredOpenRouterOrganizationProductModelIds(settings: Settings): string[] {
  void settings;
  return [];
}

function parseOpperCatalogModels(raw: string): OpperCatalogModel[] {
  return z.array(OpperCatalogModel).parse(JSON.parse(raw));
}

/**
 * Deployment Opper membership. A resolved database catalog document is the
 * sole authority in database mode; OPENGENI_MANAGED_MODELS_JSON `opperModels`
 * is read only in code mode, so it can never bypass the database document;
 * otherwise the reviewed code starter table applies.
 */
export function configuredOpperCatalogModels(settings: Settings): OpperCatalogModel[] {
  if (settings.resolvedOpperModelsJson !== undefined) {
    return memoizedSettingsJson(parseOpperCatalogModels, settings.resolvedOpperModelsJson);
  }
  const override = codeModeManagedModels(settings).opperModels;
  if (override) return override.map((model) => OpperCatalogModel.parse(model));
  return [...OPENGENI_OPPER_MODELS];
}

/** Reviewed code price for one Opper upstream id, if any. */
export function reviewedOpperModelPricing(
  upstreamModelId: string,
): ModelPricingScheduleV1 | undefined {
  const pricing = Object.hasOwn(REVIEWED_OPPER_MODEL_PRICING, upstreamModelId)
    ? REVIEWED_OPPER_MODEL_PRICING[upstreamModelId]
    : undefined;
  return pricing === undefined ? undefined : normalizeModelPricingSchedule(pricing);
}

export function configuredOpperUpstreamModelIds(settings: Settings): string[] {
  return configuredOpperCatalogModels(settings).map((model) => model.upstreamModelId);
}

export function workspaceOpperProductId(modelId: string): string {
  return `${WORKSPACE_OPPER_MODEL_ID_PREFIX}${
    modelId.startsWith(OPPER_MODEL_ID_PREFIX)
      ? modelId.slice(OPPER_MODEL_ID_PREFIX.length)
      : modelId
  }`;
}

export function configuredOpperWorkspaceProductModelIds(settings: Settings): string[] {
  return configuredOpperCatalogModels(settings).flatMap((model) =>
    [model.upstreamModelId, ...model.aliases].map(workspaceOpperProductId),
  );
}

export function configuredOpperOrganizationProductModelIds(settings: Settings): string[] {
  void settings;
  return [];
}

export function gatewayRequestPolicyForUpstreamModel(
  upstreamModelId: string,
  models: readonly GatewayCatalogModel[] = defaultGatewayCatalogModels(),
): ConfiguredModel["requestPolicy"] {
  const model = models.find((candidate) => candidate.upstreamModelId === upstreamModelId);
  if (!model) {
    return undefined;
  }
  return {
    gateway: {
      only: [...model.providers] as [string, ...string[]],
      caching: model.implicitCaching ? "auto" : "none",
    },
  };
}
