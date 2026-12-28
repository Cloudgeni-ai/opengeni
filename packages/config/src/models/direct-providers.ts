import {
  type CompatibleModelAuthHeader,
  compatibleModelDefaultQuery,
  directModelConnectionSpec,
  isDirectModelProviderId,
} from "@opengeni/contracts";
import {
  type WorkspaceModelKeyListPrice,
  connectedModelListPriceFields,
  workspaceModelKeyListPriceFields,
} from "../billing/connected-list-prices";
import type { Settings } from "../settings/schema";
import {
  compatibleModelCapabilities,
  directOpenAIAudioInput,
  directOpenAIModelCapabilities,
} from "./model-capabilities";
import { parseModelProvidersJson } from "./provider-registry-parsing";
import type { RegistryProvider } from "./provider-registry-schema";

/**
 * The registry fields of an own OpenAI-compatible endpoint's request options:
 * the `api-key` header in place of a bearer, and a public `api-version`
 * query parameter on every request. Nothing for an endpoint that set neither.
 */
export function compatibleEndpointRequestOptions(options: {
  authHeader?: CompatibleModelAuthHeader | null | undefined;
  apiVersion?: string | null | undefined;
}): Pick<RegistryProvider, "compatibleAuthHeader" | "defaultQuery" | "publicDefaultQueryNames"> {
  const defaultQuery = compatibleModelDefaultQuery(options.apiVersion);
  return {
    ...(options.authHeader === "api_key_header" ? { compatibleAuthHeader: "api_key_header" } : {}),
    ...(defaultQuery ? { defaultQuery, publicDefaultQueryNames: ["api-version"] } : {}),
  };
}

/**
 * Customer-owned OpenAI, Azure OpenAI and OpenAI-compatible routes, each bound
 * to one immutable workspace connection identity.
 */
export function withDirectModelProviders(
  settings: Settings,
  connections: readonly {
    id: string;
    version: number;
    subjectId: string | null;
    kind: string;
    status: string;
    providerDomain: string;
    metadata: Record<string, unknown>;
    /** What the key's model costs (see `ConnectedModelListPrice`); null when unknown. */
    listPrice?: WorkspaceModelKeyListPrice | null | undefined;
    apiKey?: string;
  }[],
): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson).filter(
    (provider) => !isDirectModelProviderId(provider.id),
  );
  for (const connection of connections) {
    const spec = directModelConnectionSpec(connection);
    if (!spec) continue;
    if (spec.provider === "openai_compatible") {
      // A workspace's own OpenAI-compatible server (see
      // compatibleModelCapabilities). Its requests are DNS-pinned to public
      // addresses by the runtime, unless the deployment allows private
      // network targets.
      providers.push({
        kind: "direct-compatible-workspace",
        id: spec.providerId,
        label: spec.label ?? new URL(spec.baseUrl).hostname,
        api: spec.api ?? "chat",
        wireProfile: "openai",
        baseUrl: spec.baseUrl,
        ...compatibleEndpointRequestOptions(spec),
        ...(connection.apiKey ? { apiKey: connection.apiKey } : {}),
        models: [
          {
            id: spec.modelId,
            upstreamModelId: spec.model,
            label: spec.model,
            capabilities: compatibleModelCapabilities(settings, spec.reasoning, {
              baseUrl: spec.baseUrl,
              upstreamModelId: spec.model,
            }),
            toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
            ...connectedModelListPriceFields(
              workspaceModelKeyListPriceFields(connection.listPrice),
            ),
          },
        ],
      });
      continue;
    }
    providers.push({
      kind: spec.provider === "openai" ? "direct-openai-workspace" : "direct-azure-workspace",
      id: spec.providerId,
      label: spec.provider === "openai" ? "Your OpenAI" : "Your Azure OpenAI",
      api: "responses",
      wireProfile: spec.provider === "openai" ? "openai" : "azure-openai",
      baseUrl: spec.baseUrl,
      ...(connection.apiKey ? { apiKey: connection.apiKey } : {}),
      models: [
        {
          id: spec.modelId,
          upstreamModelId: spec.model,
          label: spec.model,
          capabilities: directOpenAIModelCapabilities(settings, {
            reasoningEffort: false,
            price: workspaceModelKeyListPriceFields(connection.listPrice),
            audioInput: directOpenAIAudioInput(spec.provider, spec.model),
          }),
          toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
          ...connectedModelListPriceFields(workspaceModelKeyListPriceFields(connection.listPrice)),
        },
      ],
    });
  }
  return { ...settings, modelProvidersJson: JSON.stringify(providers) };
}
