import { deploymentAzureEntraCredential } from "../models/azure-identity";
import {
  AZURE_LIVE_1_2_REALTIME_MODEL_ID,
  AZURE_LIVE_REALTIME_MODEL_ID,
} from "../realtime-voice-pricing";
import type { Settings } from "../settings/schema";

/** GPT Live on the deployment's own Azure resource, one entry per version. */
export const AZURE_LIVE_REALTIME_MODELS = [
  {
    id: AZURE_LIVE_REALTIME_MODEL_ID,
    label: "GPT Live 1",
    residencyRoute: "realtime_voice.azure_live",
  },
  {
    id: AZURE_LIVE_1_2_REALTIME_MODEL_ID,
    label: "GPT Live 1.2",
    residencyRoute: "realtime_voice.azure_live_1_2",
  },
] as const;

export type AzureLiveRealtimeModelId = (typeof AZURE_LIVE_REALTIME_MODELS)[number]["id"];

export function isAzureLiveRealtimeModel(model: string): model is AzureLiveRealtimeModelId {
  return AZURE_LIVE_REALTIME_MODELS.some((candidate) => candidate.id === model);
}

export type AzureLiveSettings = Pick<
  Settings,
  | "azureLiveEndpoint"
  | "azureLiveApiKey"
  | "azureLiveDeployment"
  | "azureLive12Deployment"
  | "azureTenantId"
  | "azureClientId"
  | "azureFederatedTokenFile"
  | "azureClientSecret"
  | "azureAuthorityHost"
>;

export type AzureLiveAuth =
  | { kind: "api_key"; apiKey: string }
  | {
      kind: "entra";
      credential: NonNullable<ReturnType<typeof deploymentAzureEntraCredential>>;
    };

/**
 * How this deployment signs in to its Azure voice resource: the resource's key
 * when one is set, otherwise the deployment's own Microsoft Entra identity.
 * Null means hosted Azure voice is not set up. The one rule every caller uses.
 */
export function azureLiveAuth(settings: AzureLiveSettings): AzureLiveAuth | null {
  if (!settings.azureLiveEndpoint) return null;
  if (settings.azureLiveApiKey?.trim())
    return { kind: "api_key", apiKey: settings.azureLiveApiKey };
  const credential = deploymentAzureEntraCredential(settings);
  return credential ? { kind: "entra", credential } : null;
}

/**
 * The Azure deployment that serves a model, or null when the operator doesn't
 * offer that version. GPT Live 1 is served by `azureLiveDeployment`; its
 * default name applies only while no 1.2 deployment is named, so a deployment
 * that has just 1.2 doesn't also list a version it can't reach.
 */
function azureLiveDeploymentName(
  settings: Pick<Settings, "azureLiveDeployment" | "azureLive12Deployment">,
  model: AzureLiveRealtimeModelId,
): string | null {
  if (model === AZURE_LIVE_1_2_REALTIME_MODEL_ID) return settings.azureLive12Deployment ?? null;
  return settings.azureLiveDeployment ?? (settings.azureLive12Deployment ? null : "gpt-live-1");
}

/** Whether this deployment can sign in to Azure voice and names a deployment for the model. */
export function azureLiveModelConfigured(
  settings: AzureLiveSettings,
  model: AzureLiveRealtimeModelId,
): boolean {
  return azureLiveAuth(settings) !== null && azureLiveDeploymentName(settings, model) !== null;
}

/** The Azure voice models this deployment is set up to offer. */
export function configuredAzureLiveModels(settings: AzureLiveSettings): AzureLiveRealtimeModelId[] {
  return AZURE_LIVE_REALTIME_MODELS.map((model) => model.id).filter((model) =>
    azureLiveModelConfigured(settings, model),
  );
}

/** Where a model's calls go: its residency route, the resource and the deployment it names. */
export function azureLiveRoute(
  settings: Pick<Settings, "azureLiveEndpoint" | "azureLiveDeployment" | "azureLive12Deployment">,
  model: AzureLiveRealtimeModelId,
) {
  return {
    route: AZURE_LIVE_REALTIME_MODELS.find((candidate) => candidate.id === model)!.residencyRoute,
    endpoint: settings.azureLiveEndpoint,
    deployment: azureLiveDeploymentName(settings, model),
  };
}
