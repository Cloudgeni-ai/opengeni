import {
  decisionModelAzureService,
  decisionModelConfiguration,
  decisionModelTarget,
  sideFeatureTargetRoute,
  type DecisionModelSettings,
  type Settings,
} from "@opengeni/config";
import { createHttpDecisionModel, type DecisionModel } from "@opengeni/decisions";
import { createJevDecisionModel, JevClient } from "@opengeni/jev";
import { withModelProviderConnections } from "@opengeni/network";
import { sharedAzureEntraAccessTokenSource } from "@opengeni/network/azure-entra";
import { sideFeatureRouteFetch, sideFeatureRouteRunnable } from "./inference-residency";

export type WorkerDecisionSettings = DecisionModelSettings &
  Partial<Pick<Settings, "jevApiKey" | "jevBaseUrl" | "jevModel" | "jevRequestTimeoutMs">>;

/**
 * One deployment-owned category, consumed by code search and tool discovery.
 * Under EU-only inference (the settings or the run's context) a decision
 * model whose route is not EU is unavailable, and its transport checks the
 * route again before every request.
 */
export function configuredDecisionModel(
  settings: WorkerDecisionSettings,
  options: {
    allowLegacyCodeSearch?: boolean;
    fetch?: typeof fetch;
  } = {},
):
  | {
      /** The API's provider and the configured model (`openai/<model>`). */
      id: string;
      /**
       * Where the model runs, for recorded usage: the Azure service hosting
       * it, else null (the API's provider is where it runs).
       */
      servedBy: "azure-openai" | "azure-ai-foundry" | null;
      /** `id` named by where the model runs (`azure-openai/<model>` on Azure). */
      servedId: string;
      model: DecisionModel;
    }
  | undefined {
  const config = decisionModelConfiguration(settings, options.allowLegacyCodeSearch);
  if (!config) return undefined;
  const route = decisionModelTarget(config);
  if (!sideFeatureRouteRunnable(settings, route)) return undefined;
  const routeFetch = sideFeatureRouteFetch(
    settings,
    sideFeatureTargetRoute(route),
    options.fetch ?? withModelProviderConnections(globalThis.fetch),
  );
  const model =
    config.provider === "jev"
      ? createJevDecisionModel(
          new JevClient({
            apiKey: config.apiKey,
            model: config.model,
            ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
            ...(settings.jevRequestTimeoutMs !== undefined
              ? { timeoutMs: settings.jevRequestTimeoutMs }
              : {}),
            fetch: routeFetch,
          }),
        )
      : createHttpDecisionModel({
          provider: config.provider,
          model: config.model,
          // A key, or a cached Entra token for the deployment's own identity (Azure).
          apiKey:
            "apiKey" in config
              ? config.apiKey
              : sharedAzureEntraAccessTokenSource(config.azureEntra),
          ...(config.endpoint
            ? { endpoint: config.endpoint }
            : config.baseUrl
              ? { endpoint: `${config.baseUrl.replace(/\/$/, "")}/decisions` }
              : {}),
          fetch: routeFetch,
        });
  const servedBy = decisionModelAzureService(config);
  return {
    id: `${config.provider}/${config.model}`,
    servedBy,
    servedId: `${servedBy ?? config.provider}/${config.model}`,
    model,
  };
}

/** The model id recorded for a decision's usage: where it ran and which model answered. */
export function servedDecisionModelId(
  configured: { servedBy: string | null },
  usage: { provider: string; model: string },
): string {
  return `${configured.servedBy ?? usage.provider}/${usage.model}`;
}
