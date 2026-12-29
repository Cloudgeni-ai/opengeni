import type { Settings } from "../settings/schema";
import { usableDeploymentSecret } from "../settings/secret-values";
import {
  type SideFeatureResidencySettings,
  type SideFeatureTarget,
  sideFeatureRouteAllowed,
} from "../side-feature-residency";
import { deploymentAzureEntraCredential } from "./azure-identity";

/** The deployment's Jev key, or undefined when it is missing or a placeholder. */
export function usableJevApiKey(settings: Pick<Settings, "jevApiKey">): string | undefined {
  return usableDeploymentSecret(settings.jevApiKey);
}

export type DecisionModelSettings = Pick<
  Settings,
  "decisionModelProvider" | "decisionModelId" | "decisionModelApiKey" | "decisionModelBaseUrl"
> &
  Partial<
    Pick<
      Settings,
      | "decisionModelEndpoint"
      | "decisionModelAuth"
      | "azureTenantId"
      | "azureClientId"
      | "azureFederatedTokenFile"
      | "azureClientSecret"
      | "azureAuthorityHost"
    >
  > &
  SideFeatureResidencySettings;

/**
 * A configured decision model. It signs in with a static key, or with a
 * Microsoft Entra token for the deployment's own identity (an Azure resource
 * serving the openai or openrouter decisions API). `endpoint` is the exact URL
 * an openai or openrouter model posts to; without it the model posts to its
 * base URL plus `/decisions`, or to the provider's official endpoint.
 */
export type DecisionModelConfiguration =
  | {
      provider: "jev" | "openai" | "openrouter";
      model: string;
      apiKey: string;
      baseUrl?: string;
      endpoint?: string;
    }
  | {
      provider: "openai" | "openrouter";
      model: string;
      baseUrl?: string;
      endpoint?: string;
      azureEntra: NonNullable<ReturnType<typeof deploymentAzureEntraCredential>>;
    };

/** Select public-call settings without mutating the agent's decision configuration. */
export function publicDecisionModelSettings(settings: Settings): Settings {
  const explicit =
    settings.publicDecisionModelProvider !== undefined ||
    settings.publicDecisionModelId !== undefined ||
    settings.publicDecisionModelApiKey !== undefined ||
    settings.publicDecisionModelBaseUrl !== undefined ||
    settings.publicDecisionModelEndpoint !== undefined ||
    settings.publicDecisionModelAuth !== undefined;
  if (!explicit) return settings;
  return {
    ...settings,
    decisionModelProvider: settings.publicDecisionModelProvider,
    decisionModelId: settings.publicDecisionModelId,
    decisionModelApiKey: settings.publicDecisionModelApiKey,
    decisionModelBaseUrl: settings.publicDecisionModelBaseUrl,
    decisionModelEndpoint: settings.publicDecisionModelEndpoint,
    decisionModelAuth: settings.publicDecisionModelAuth ?? "api_key",
  };
}

/** The spoken stop's own model, never another category's: unset means unconfigured. */
export function voiceSpokenStopDecisionModelSettings(settings: Settings): Settings {
  return {
    ...settings,
    decisionModelProvider: settings.voiceSpokenStopModelProvider,
    decisionModelId: settings.voiceSpokenStopModelId,
    decisionModelApiKey: settings.voiceSpokenStopModelApiKey,
    decisionModelBaseUrl: settings.voiceSpokenStopModelBaseUrl,
    decisionModelEndpoint: settings.voiceSpokenStopModelEndpoint,
    decisionModelAuth: settings.voiceSpokenStopModelAuth ?? "api_key",
  };
}

/**
 * Whether a live voice in this workspace is muted when the caller asks it to be
 * quiet. The deployment decides first (mode off, no model of its own, or a
 * model that may not run under the residency requirement on `settings`); then an
 * explicit workspace choice wins over the deployment default.
 */
export function voiceSpokenStopEnabled(settings: Settings, workspaceSettings: unknown): boolean {
  if (settings.voiceSpokenStopMode === "off") return false;
  if (!decisionModelConfiguration(voiceSpokenStopDecisionModelSettings(settings))) return false;
  const explicit =
    typeof workspaceSettings === "object" && workspaceSettings !== null
      ? (workspaceSettings as { voiceSpokenStopEnabled?: unknown }).voiceSpokenStopEnabled
      : undefined;
  return typeof explicit === "boolean" ? explicit : settings.voiceSpokenStopMode === "default_on";
}

/**
 * Explicit deployment credentials only. Compatibility is code-search-only.
 * Under EU-only inference a decision model whose route is not EU is not
 * configured at all, so code search and model tool routing are off.
 */
export function decisionModelConfiguration(
  settings: DecisionModelSettings &
    Partial<Pick<Settings, "jevApiKey" | "jevModel" | "jevBaseUrl">>,
  allowLegacyCodeSearch = false,
): DecisionModelConfiguration | undefined {
  const config = unrestrictedDecisionModelConfiguration(settings, allowLegacyCodeSearch);
  return config && sideFeatureRouteAllowed(settings, decisionModelTarget(config))
    ? config
    : undefined;
}

/**
 * The route a decision model sends over. An openai or openrouter model is
 * resolved with the endpoint it calls (the provider's official host without
 * an endpoint or base URL), so a declaration covers only the endpoint it names.
 */
export function decisionModelTarget(config: {
  provider: "jev" | "openai" | "openrouter";
  baseUrl?: string | undefined;
  endpoint?: string | undefined;
}): SideFeatureTarget {
  if (config.provider === "jev") return "decision_model.jev";
  return {
    route: `decision_model.${config.provider}`,
    endpoint:
      config.endpoint ??
      config.baseUrl ??
      (config.provider === "openai"
        ? "https://api.openai.com/v1"
        : "https://openrouter.ai/api/alpha"),
  };
}

/**
 * The side-feature route (with its endpoint) the configured decision model
 * sends over, whether or not it may run under the residency requirement.
 */
export function decisionModelRoute(
  settings: DecisionModelSettings &
    Partial<Pick<Settings, "jevApiKey" | "jevModel" | "jevBaseUrl">>,
  allowLegacyCodeSearch = false,
): SideFeatureTarget | null {
  const config = unrestrictedDecisionModelConfiguration(settings, allowLegacyCodeSearch);
  return config ? decisionModelTarget(config) : null;
}

/**
 * The Azure service that serves a decision model, from the endpoint it posts
 * to: an Azure OpenAI resource (`*.openai.azure.com`,
 * `*.cognitiveservices.azure.com`) or Azure AI Foundry
 * (`*.services.ai.azure.com`). Null elsewhere, where the provider is the
 * API's own. Recorded usage names this; the provider still picks the API.
 */
export function decisionModelAzureService(config: {
  provider: "jev" | "openai" | "openrouter";
  baseUrl?: string | undefined;
  endpoint?: string | undefined;
}): "azure-openai" | "azure-ai-foundry" | null {
  const target = decisionModelTarget(config);
  if (typeof target === "string" || !target.endpoint) return null;
  let host: string;
  try {
    host = new URL(target.endpoint).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host.endsWith(".openai.azure.com") || host.endsWith(".cognitiveservices.azure.com"))
    return "azure-openai";
  if (host.endsWith(".services.ai.azure.com")) return "azure-ai-foundry";
  return null;
}

function unrestrictedDecisionModelConfiguration(
  settings: DecisionModelSettings &
    Partial<Pick<Settings, "jevApiKey" | "jevModel" | "jevBaseUrl">>,
  allowLegacyCodeSearch: boolean,
): DecisionModelConfiguration | undefined {
  const provider = settings.decisionModelProvider;
  // An explicit endpoint is for the HTTP decisions APIs; the Jev client posts
  // to its own path under its base URL.
  if (settings.decisionModelEndpoint !== undefined && provider === "jev") return undefined;
  const location = {
    ...(settings.decisionModelBaseUrl ? { baseUrl: settings.decisionModelBaseUrl } : {}),
    ...(settings.decisionModelEndpoint ? { endpoint: settings.decisionModelEndpoint } : {}),
  };
  if (settings.decisionModelAuth === "deployment_identity") {
    // An Azure resource only: it needs the resource's base URL or endpoint and
    // the deployment identity.
    const azureEntra = deploymentAzureEntraCredential(settings);
    if (
      (provider !== "openai" && provider !== "openrouter") ||
      !settings.decisionModelId ||
      !(location.baseUrl || location.endpoint) ||
      !azureEntra
    )
      return undefined;
    return {
      provider,
      model: settings.decisionModelId,
      ...location,
      azureEntra,
    };
  }
  const explicit =
    provider !== undefined ||
    settings.decisionModelId !== undefined ||
    settings.decisionModelApiKey !== undefined ||
    settings.decisionModelBaseUrl !== undefined ||
    settings.decisionModelEndpoint !== undefined;
  if (explicit) {
    const apiKey = usableDeploymentSecret(settings.decisionModelApiKey);
    if (!provider || !settings.decisionModelId || !apiKey) return undefined;
    return { provider, model: settings.decisionModelId, apiKey, ...location };
  }
  const apiKey = allowLegacyCodeSearch ? usableJevApiKey(settings) : undefined;
  return apiKey
    ? {
        provider: "jev",
        model: settings.jevModel ?? "jev-latest",
        apiKey,
        ...(settings.jevBaseUrl ? { baseUrl: settings.jevBaseUrl } : {}),
      }
    : undefined;
}
