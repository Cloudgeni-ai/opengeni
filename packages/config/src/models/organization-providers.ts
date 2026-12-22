import type { CompatibleModelAuthHeader, CompatibleModelReasoning } from "@opengeni/contracts";
import {
  type ConnectedModelListPrice,
  connectedModelListPriceFields,
} from "../billing/connected-list-prices";
import type { Settings } from "../settings/schema";
import { azureOpenAIDeploymentIdentityAvailable } from "./azure-identity";
import { compatibleEndpointRequestOptions } from "./direct-providers";
import { gatewayRegistryProvider, openRouterRegistryProvider } from "./gateway-providers";
import { storedModelDefinition } from "./live-definitions";
import {
  compatibleModelCapabilities,
  directOpenAIAudioInput,
  directOpenAIModelCapabilities,
} from "./model-capabilities";
import {
  ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX,
  ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
  ORGANIZATION_COMPATIBLE_PROVIDER_ID_PREFIX,
  ORGANIZATION_GATEWAY_PROVIDER_ID,
  ORGANIZATION_OPENAI_MODEL_ID_PREFIX,
  ORGANIZATION_OPENAI_PROVIDER_ID,
  ORGANIZATION_OPENROUTER_PROVIDER_ID,
} from "./provider-ids";
import { parseModelProvidersJson } from "./provider-registry-parsing";
import {
  AzureEntraProviderCredential,
  type InternalRegistryProvider,
  type RegistryProvider,
} from "./provider-registry-schema";

/** The organization's own OpenAI or Azure OpenAI key (a direct, non-gateway route). */
export type OrganizationDirectModelProvider = "openai" | "azure_openai";

const ORGANIZATION_DIRECT_ROUTES = {
  openai: {
    kind: "direct-openai-organization",
    id: ORGANIZATION_OPENAI_PROVIDER_ID,
    prefix: ORGANIZATION_OPENAI_MODEL_ID_PREFIX,
    label: "Organization OpenAI",
    wireProfile: "openai",
  },
  azure_openai: {
    kind: "direct-azure-organization",
    id: ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
    prefix: ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX,
    label: "Organization Azure OpenAI",
    wireProfile: "azure-openai",
  },
} as const;

/** The organization direct route a product model id belongs to, if any. */
export function organizationDirectModelProviderOf(
  modelId: string | null | undefined,
): OrganizationDirectModelProvider | null {
  if (modelId?.startsWith(ORGANIZATION_OPENAI_MODEL_ID_PREFIX)) return "openai";
  if (modelId?.startsWith(ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX)) return "azure_openai";
  return null;
}

export function organizationDirectModelIdPrefix(provider: OrganizationDirectModelProvider): string {
  return ORGANIZATION_DIRECT_ROUTES[provider].prefix;
}

/**
 * One organization-owned OpenAI or Azure OpenAI route with its curated models.
 * A custom model's `upstreamModelId` is the exact OpenAI model or Azure
 * deployment name. Capabilities match the workspace direct routes (see
 * `directOpenAIModelCapabilities`): Responses with ordinary function tools,
 * image input and structured output only from a reviewed price basis, and no
 * hosted web search inferred for an arbitrary model or deployment name.
 */
function organizationDirectRegistryProvider(
  settings: Settings,
  provider: OrganizationDirectModelProvider,
  input: {
    endpoint?: string | null | undefined;
    models: readonly ({
      upstreamModelId: string;
      label?: string | null;
      kind?: OrganizationCustomModelKind;
      definition?: unknown;
    } & ConnectedModelListPrice)[];
    apiKey?: string;
    azureEntra?: AzureEntraProviderCredential;
    /**
     * The kind of model the route serves: chat models (the default) for
     * agents and chat completions, or `embedding` models for the embeddings
     * endpoint only.
     */
    purpose?: OrganizationCustomModelKind;
  },
): InternalRegistryProvider | null {
  const route = ORGANIZATION_DIRECT_ROUTES[provider];
  const baseUrl =
    provider === "openai"
      ? "https://api.openai.com/v1"
      : input.endpoint
        ? organizationAzureOpenAIBaseUrl(input.endpoint)
        : null;
  if (!baseUrl) return null;
  const seen = new Set<string>();
  const models: RegistryProvider["models"] = [];
  const purpose = input.purpose ?? "chat";
  for (const model of input.models) {
    if ((model.kind ?? "chat") !== purpose) continue;
    if (seen.has(model.upstreamModelId)) continue;
    seen.add(model.upstreamModelId);
    const definition = storedModelDefinition(
      model.definition,
      `${route.prefix}${model.upstreamModelId}`,
    );
    models.push({
      id: `${route.prefix}${model.upstreamModelId}`,
      upstreamModelId: model.upstreamModelId,
      ...(definition ? { definition } : {}),
      aliases: [],
      label: model.label?.trim() || model.upstreamModelId,
      capabilities: directOpenAIModelCapabilities(settings, {
        reasoningEffort: provider === "azure_openai",
        price: model,
        audioInput: directOpenAIAudioInput(provider, model.upstreamModelId),
      }),
      toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
      ...connectedModelListPriceFields(model),
    });
  }
  if (models.length === 0) return null;
  return {
    kind: route.kind,
    id: route.id,
    label: route.label,
    api: "responses",
    wireProfile: route.wireProfile,
    baseUrl,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    ...(input.azureEntra && provider === "azure_openai" ? { azureEntra: input.azureEntra } : {}),
    models,
  };
}

/**
 * The official `https://<resource>.openai.azure.com/openai/v1` base for a
 * stored organization endpoint, or null for anything else. The API validates
 * the endpoint on write; this keeps a malformed persisted value from routing.
 */
function organizationAzureOpenAIBaseUrl(endpoint: string): string | null {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash ||
    !/^[a-z0-9-]+\.openai\.azure\.com$/i.test(url.hostname) ||
    !["", "/", "/openai/v1", "/openai/v1/"].includes(url.pathname)
  )
    return null;
  return `${url.origin}/openai/v1`;
}

function withOrganizationDirectProvider(
  settings: Settings,
  provider: OrganizationDirectModelProvider,
  overlay: InternalRegistryProvider | null,
): Settings {
  if (!overlay) return settings;
  const providers = parseModelProvidersJson(settings.modelProvidersJson).filter(
    (candidate) => candidate.id !== ORGANIZATION_DIRECT_ROUTES[provider].id,
  );
  return {
    ...settings,
    modelProvidersJson: JSON.stringify([...providers, overlay]),
  };
}

/** What an organization custom model serves: chat (agents, chat completions) or embeddings. */
export type OrganizationCustomModelKind = "chat" | "embedding";

/**
 * Runtime overlay for the embeddings endpoint: the organization OpenAI or
 * Azure OpenAI route with only its embedding models, signed in with the
 * organization's key or Azure's Microsoft Entra ID sign-in. Pricing and
 * funding come from the same configured-model fields as its chat models. A
 * route without a usable credential keeps none and fails closed at the call.
 */
export function withOrganizationDirectEmbeddingProvider(
  settings: Settings,
  provider: OrganizationDirectModelProvider,
  input: {
    endpoint?: string | null | undefined;
    models: readonly ({
      upstreamModelId: string;
      label?: string | null;
      kind?: OrganizationCustomModelKind;
      definition?: unknown;
    } & ConnectedModelListPrice)[];
    apiKey?: string;
    azureEntra?: AzureEntraProviderCredential;
  },
): Settings {
  const azureEntra =
    input.azureEntra && provider === "azure_openai"
      ? AzureEntraProviderCredential.parse(input.azureEntra)
      : undefined;
  return withOrganizationDirectProvider(
    settings,
    provider,
    organizationDirectRegistryProvider(settings, provider, {
      endpoint: input.endpoint,
      models: input.models,
      purpose: "embedding",
      ...(input.apiKey?.trim() ? { apiKey: input.apiKey } : {}),
      ...(azureEntra &&
      (azureEntra.source === "client_secret" || azureOpenAIDeploymentIdentityAvailable(settings))
        ? { azureEntra }
        : {}),
    }),
  );
}

/** Secret-free organization OpenAI or Azure OpenAI catalog overlay (models, and Azure's endpoint). */
export function withOrganizationDirectCatalogProvider(
  settings: Settings,
  provider: OrganizationDirectModelProvider,
  input: {
    endpoint?: string | null | undefined;
    models: readonly { upstreamModelId: string; label?: string | null; definition?: unknown }[];
  },
): Settings {
  return withOrganizationDirectProvider(
    settings,
    provider,
    organizationDirectRegistryProvider(settings, provider, input),
  );
}

/** Runtime overlay after the worker resolves the organization's encrypted key. */
export function withOrganizationDirectCredential(
  settings: Settings,
  provider: OrganizationDirectModelProvider,
  apiKey: string,
  input: {
    endpoint?: string | null | undefined;
    models: readonly { upstreamModelId: string; label?: string | null; definition?: unknown }[];
  },
): Settings {
  if (!apiKey.trim()) throw new Error(`organization ${provider} credential is empty`);
  return withOrganizationDirectProvider(
    settings,
    provider,
    organizationDirectRegistryProvider(settings, provider, {
      ...input,
      apiKey,
    }),
  );
}

/** Secret-free organization Azure OpenAI catalog overlay (endpoint + deployments). */
export function withOrganizationAzureOpenAICatalogProvider(
  settings: Settings,
  input: {
    endpoint: string | null | undefined;
    models: readonly { upstreamModelId: string; label?: string | null; definition?: unknown }[];
  },
): Settings {
  return withOrganizationDirectCatalogProvider(settings, "azure_openai", input);
}

/** Runtime overlay after the worker resolves the organization's encrypted Azure key. */
export function withOrganizationAzureOpenAICredential(
  settings: Settings,
  apiKey: string,
  input: {
    endpoint: string | null | undefined;
    models: readonly { upstreamModelId: string; label?: string | null; definition?: unknown }[];
  },
): Settings {
  return withOrganizationDirectCredential(settings, "azure_openai", apiKey, input);
}

/**
 * Runtime overlay for an organization Azure OpenAI connection that signs in
 * with Microsoft Entra ID. Deployment identity is installed only when the
 * operator enabled it and configured the identity; otherwise the route keeps
 * no credential and fails closed like a revoked connection.
 */
export function withOrganizationAzureOpenAIEntraCredential(
  settings: Settings,
  azureEntra: AzureEntraProviderCredential,
  input: {
    endpoint: string | null | undefined;
    models: readonly { upstreamModelId: string; label?: string | null; definition?: unknown }[];
  },
): Settings {
  const credential = AzureEntraProviderCredential.parse(azureEntra);
  return withOrganizationDirectProvider(
    settings,
    "azure_openai",
    organizationDirectRegistryProvider(settings, "azure_openai", {
      ...input,
      ...(credential.source === "client_secret" || azureOpenAIDeploymentIdentityAvailable(settings)
        ? { azureEntra: credential }
        : {}),
    }),
  );
}

const ORGANIZATION_COMPATIBLE_ID =
  /^organization-compatible-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/;

/** The registry provider id of one organization OpenAI-compatible endpoint. */
export function organizationCompatibleProviderId(connectionId: string): string {
  return `${ORGANIZATION_COMPATIBLE_PROVIDER_ID_PREFIX}${connectionId}`;
}

/** The product model id of a model served by one organization OpenAI-compatible endpoint. */
export function organizationCompatibleModelId(
  connectionId: string,
  upstreamModelId: string,
): string {
  return `${organizationCompatibleProviderId(connectionId)}/${upstreamModelId}`;
}

/**
 * The endpoint connection a product model id or provider id names, when it
 * belongs to an organization OpenAI-compatible endpoint.
 */
export function organizationCompatibleConnectionIdOf(id: string | null | undefined): string | null {
  return (id && ORGANIZATION_COMPATIBLE_ID.exec(id)?.[1]) || null;
}

/** One organization OpenAI-compatible endpoint, as the catalog and runtime overlay it. */
export type OrganizationCompatibleEndpointOverlay = {
  id: string;
  baseUrl: string;
  api: "chat" | "responses";
  label?: string | null;
  models: readonly ({
    upstreamModelId: string;
    label?: string | null;
    reasoning?: CompatibleModelReasoning | null;
  } & ConnectedModelListPrice)[];
  /** How requests carry the key; omitted means a bearer. */
  authHeader?: CompatibleModelAuthHeader | null;
  /** The `api-version` query parameter every request carries. */
  apiVersion?: string | null;
  /** Present only at execution, after the worker decrypts the endpoint's key. */
  apiKey?: string;
};

/**
 * The organization's own OpenAI-compatible endpoints a workspace can use,
 * replacing any earlier overlay of them, with the capabilities of
 * {@link compatibleModelCapabilities}; the runtime DNS-pins their requests to
 * public addresses. An endpoint without models adds nothing.
 */
export function withOrganizationCompatibleProviders(
  settings: Settings,
  endpoints: readonly OrganizationCompatibleEndpointOverlay[],
): Settings {
  const existing = parseModelProvidersJson(settings.modelProvidersJson);
  const providers = existing.filter(
    (provider) => !provider.id.startsWith(ORGANIZATION_COMPATIBLE_PROVIDER_ID_PREFIX),
  );
  if (providers.length === existing.length && endpoints.length === 0) return settings;
  for (const endpoint of endpoints) {
    const seen = new Set<string>();
    const models: RegistryProvider["models"] = [];
    for (const model of endpoint.models) {
      if (seen.has(model.upstreamModelId)) continue;
      seen.add(model.upstreamModelId);
      models.push({
        id: organizationCompatibleModelId(endpoint.id, model.upstreamModelId),
        upstreamModelId: model.upstreamModelId,
        aliases: [],
        label: model.label?.trim() || model.upstreamModelId,
        capabilities: compatibleModelCapabilities(settings, model.reasoning, {
          baseUrl: endpoint.baseUrl,
          upstreamModelId: model.upstreamModelId,
        }),
        toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
        ...connectedModelListPriceFields(model),
      });
    }
    if (models.length === 0) continue;
    let hostname: string;
    try {
      hostname = new URL(endpoint.baseUrl).hostname;
    } catch {
      continue;
    }
    providers.push({
      kind: "direct-compatible-organization",
      id: organizationCompatibleProviderId(endpoint.id),
      label: endpoint.label?.trim() || hostname,
      api: endpoint.api,
      wireProfile: "openai",
      baseUrl: endpoint.baseUrl,
      ...compatibleEndpointRequestOptions(endpoint),
      ...(endpoint.apiKey ? { apiKey: endpoint.apiKey } : {}),
      models,
    });
  }
  return { ...settings, modelProvidersJson: JSON.stringify(providers) };
}

/** Secret-free organization Vercel AI Gateway catalog overlay. */
export function withOrganizationGatewayCatalogProvider(
  settings: Settings,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  if (customModels.length === 0) return settings;
  const providers = parseModelProvidersJson(settings.modelProvidersJson).filter(
    (provider) => provider.id !== ORGANIZATION_GATEWAY_PROVIDER_ID,
  );
  const provider = gatewayRegistryProvider(settings, {
    kind: "vercel-gateway-organization",
    customModels,
  });
  return {
    ...settings,
    modelProvidersJson: JSON.stringify([...providers, provider]),
  };
}

export function withOrganizationGatewayCredential(
  settings: Settings,
  apiKey: string,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  if (!apiKey.trim()) throw new Error("organization AI Gateway credential is empty");
  const catalog = withOrganizationGatewayCatalogProvider(settings, customModels);
  const providers = parseModelProvidersJson(catalog.modelProvidersJson).map((provider) =>
    provider.id === ORGANIZATION_GATEWAY_PROVIDER_ID ? { ...provider, apiKey } : provider,
  );
  return { ...catalog, modelProvidersJson: JSON.stringify(providers) };
}

/** Secret-free organization OpenRouter catalog overlay. */
export function withOrganizationOpenRouterCatalogProvider(
  settings: Settings,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson).filter(
    (provider) => provider.id !== ORGANIZATION_OPENROUTER_PROVIDER_ID,
  );
  const provider = openRouterRegistryProvider(settings, {
    kind: "openrouter-organization",
    customModels,
  });
  return provider
    ? {
        ...settings,
        modelProvidersJson: JSON.stringify([...providers, provider]),
      }
    : settings;
}

export function withOrganizationOpenRouterCredential(
  settings: Settings,
  apiKey: string,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  if (!apiKey.trim()) throw new Error("organization OpenRouter credential is empty");
  const catalog = withOrganizationOpenRouterCatalogProvider(settings, customModels);
  const providers = parseModelProvidersJson(catalog.modelProvidersJson).map((provider) =>
    provider.id === ORGANIZATION_OPENROUTER_PROVIDER_ID ? { ...provider, apiKey } : provider,
  );
  return { ...catalog, modelProvidersJson: JSON.stringify(providers) };
}
