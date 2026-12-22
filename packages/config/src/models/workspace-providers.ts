import type { Settings } from "../settings/schema";
import { configuredGatewayCatalogModels } from "./gateway-catalogs";
import {
  gatewayRegistryProvider,
  openRouterRegistryProvider,
  opperRegistryProvider,
} from "./gateway-providers";
import {
  ORGANIZATION_OPPER_PROVIDER_ID,
  WORKSPACE_GATEWAY_PROVIDER_ID,
  WORKSPACE_OPENROUTER_PROVIDER_ID,
  WORKSPACE_OPPER_PROVIDER_ID,
} from "./provider-ids";
import { parseModelProvidersJson } from "./provider-registry-parsing";

/** Static catalog overlay; it contains no concrete workspace credential. */
export function withWorkspaceGatewayCatalogProvider(
  settings: Settings,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson);
  const withoutWorkspace = providers.filter(
    (provider) => provider.id !== WORKSPACE_GATEWAY_PROVIDER_ID,
  );
  const curatedCount = configuredGatewayCatalogModels(settings).length;
  if (curatedCount === 0 && customModels.length === 0) return settings;
  return {
    ...settings,
    modelProvidersJson: JSON.stringify([
      ...withoutWorkspace,
      gatewayRegistryProvider(settings, {
        kind: "vercel-gateway-workspace",
        customModels,
      }),
    ]),
  };
}

/** Runtime overlay after the worker resolves the workspace's encrypted key. */
export function withWorkspaceGatewayCredential(
  settings: Settings,
  apiKey: string,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  if (!apiKey.trim()) {
    throw new Error("workspace AI Gateway credential is empty");
  }
  const catalogSettings = withWorkspaceGatewayCatalogProvider(settings, customModels);
  const providers = parseModelProvidersJson(catalogSettings.modelProvidersJson).map((provider) =>
    provider.id === WORKSPACE_GATEWAY_PROVIDER_ID ? { ...provider, apiKey } : provider,
  );
  return { ...catalogSettings, modelProvidersJson: JSON.stringify(providers) };
}

/** Static OpenRouter catalog overlay; it contains no concrete workspace credential. */
export function withWorkspaceOpenRouterCatalogProvider(
  settings: Settings,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson);
  const withoutWorkspace = providers.filter(
    (provider) => provider.id !== WORKSPACE_OPENROUTER_PROVIDER_ID,
  );
  const provider = openRouterRegistryProvider(settings, {
    kind: "openrouter-workspace",
    customModels,
  });
  if (!provider) return settings;
  return {
    ...settings,
    modelProvidersJson: JSON.stringify([...withoutWorkspace, provider]),
  };
}

/** Runtime overlay after the worker resolves the workspace's encrypted OpenRouter key. */
export function withWorkspaceOpenRouterCredential(
  settings: Settings,
  apiKey: string,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  if (!apiKey.trim()) {
    throw new Error("workspace OpenRouter credential is empty");
  }
  const catalogSettings = withWorkspaceOpenRouterCatalogProvider(settings, customModels);
  const providers = parseModelProvidersJson(catalogSettings.modelProvidersJson).map((provider) =>
    provider.id === WORKSPACE_OPENROUTER_PROVIDER_ID ? { ...provider, apiKey } : provider,
  );
  return { ...catalogSettings, modelProvidersJson: JSON.stringify(providers) };
}

/** Static Opper catalog overlay; it contains no concrete workspace credential. */
export function withWorkspaceOpperCatalogProvider(
  settings: Settings,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson);
  const withoutWorkspace = providers.filter(
    (provider) => provider.id !== WORKSPACE_OPPER_PROVIDER_ID,
  );
  const provider = opperRegistryProvider(settings, {
    kind: "opper-workspace",
    customModels,
  });
  if (!provider) return settings;
  return {
    ...settings,
    modelProvidersJson: JSON.stringify([...withoutWorkspace, provider]),
  };
}

/** Runtime overlay after the worker resolves the workspace's encrypted Opper key. */
export function withWorkspaceOpperCredential(
  settings: Settings,
  apiKey: string,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  if (!apiKey.trim()) {
    throw new Error("workspace Opper credential is empty");
  }
  const catalogSettings = withWorkspaceOpperCatalogProvider(settings, customModels);
  const providers = parseModelProvidersJson(catalogSettings.modelProvidersJson).map((provider) =>
    provider.id === WORKSPACE_OPPER_PROVIDER_ID ? { ...provider, apiKey } : provider,
  );
  return { ...catalogSettings, modelProvidersJson: JSON.stringify(providers) };
}

/** Secret-free organization Opper catalog overlay. */
export function withOrganizationOpperCatalogProvider(
  settings: Settings,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson).filter(
    (provider) => provider.id !== ORGANIZATION_OPPER_PROVIDER_ID,
  );
  const provider = opperRegistryProvider(settings, {
    kind: "opper-organization",
    customModels,
  });
  return provider
    ? {
        ...settings,
        modelProvidersJson: JSON.stringify([...providers, provider]),
      }
    : settings;
}

export function withOrganizationOpperCredential(
  settings: Settings,
  apiKey: string,
  customModels: readonly {
    upstreamModelId: string;
    label?: string | null;
    definition?: unknown;
  }[] = [],
): Settings {
  if (!apiKey.trim()) throw new Error("organization Opper credential is empty");
  const catalog = withOrganizationOpperCatalogProvider(settings, customModels);
  const providers = parseModelProvidersJson(catalog.modelProvidersJson).map((provider) =>
    provider.id === ORGANIZATION_OPPER_PROVIDER_ID ? { ...provider, apiKey } : provider,
  );
  return { ...catalog, modelProvidersJson: JSON.stringify(providers) };
}
