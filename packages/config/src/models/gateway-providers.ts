import type { Settings } from "../settings/schema";
import { VERCEL_AI_GATEWAY_BASE_URL } from "./connection-roles";
import {
  configuredGatewayCatalogModels,
  configuredOpenRouterCatalogModels,
  managedOpenRouterCatalogModels,
  configuredOpperCatalogModels,
  reviewedOpperModelPricing,
  workspaceOpenRouterProductId,
  workspaceOpperProductId,
} from "./gateway-catalogs";
import { storedModelDefinition } from "./live-definitions";
import { gatewayModelCapabilities, openRouterCustomModelCapabilities } from "./model-capabilities";
import {
  OPENGENI_GATEWAY_PROVIDER_ID,
  OPENROUTER_BASE_URL,
  OPENROUTER_MODEL_ID_PREFIX,
  OPENROUTER_PROVIDER_ID,
  OPPER_BASE_URL,
  OPPER_MODEL_ID_PREFIX,
  OPPER_PROVIDER_ID,
  ORGANIZATION_GATEWAY_MODEL_ID_PREFIX,
  ORGANIZATION_GATEWAY_PROVIDER_ID,
  ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX,
  ORGANIZATION_OPENROUTER_PROVIDER_ID,
  ORGANIZATION_OPPER_MODEL_ID_PREFIX,
  ORGANIZATION_OPPER_PROVIDER_ID,
  WORKSPACE_GATEWAY_MODEL_ID_PREFIX,
  WORKSPACE_GATEWAY_PROVIDER_ID,
  WORKSPACE_OPENROUTER_MODEL_ID_PREFIX,
  WORKSPACE_OPENROUTER_PROVIDER_ID,
  WORKSPACE_OPPER_MODEL_ID_PREFIX,
  WORKSPACE_OPPER_PROVIDER_ID,
} from "./provider-ids";
import { parseModelProvidersJson } from "./provider-registry-parsing";
import type { InternalRegistryProvider, RegistryProvider } from "./provider-registry-schema";
import {
  OPPER_STREAM_PROGRESS_TIMEOUT_MS,
  opperCustomModelCapabilities,
} from "./reviewed-gateway-models";

export function gatewayRegistryProvider(
  settings: Settings,
  input:
    | { kind: "vercel-gateway-managed"; apiKey: string }
    | {
        kind: "vercel-gateway-workspace" | "vercel-gateway-organization";
        apiKey?: string;
        customModels?: readonly {
          upstreamModelId: string;
          label?: string | null;
          definition?: unknown;
        }[];
      },
): InternalRegistryProvider {
  const workspace = input.kind === "vercel-gateway-workspace";
  const organization = input.kind === "vercel-gateway-organization";
  const scoped = workspace || organization;
  const curated = organization ? [] : configuredGatewayCatalogModels(settings);
  const upstreamIds = new Set(curated.map((model) => model.upstreamModelId));
  const productIds = new Set(
    parseModelProvidersJson(settings.modelProvidersJson)
      .filter(
        (provider) =>
          provider.id !== WORKSPACE_GATEWAY_PROVIDER_ID &&
          provider.id !== ORGANIZATION_GATEWAY_PROVIDER_ID,
      )
      .flatMap((provider) =>
        provider.models.flatMap((model) => [model.id, ...(model.aliases ?? [])]),
      ),
  );
  const models = curated.map((model) => {
    const id = workspace
      ? model.workspaceProductId
      : organization
        ? `${ORGANIZATION_GATEWAY_MODEL_ID_PREFIX}${model.upstreamModelId}`
        : model.productId;
    productIds.add(id);
    return {
      id,
      upstreamModelId: model.upstreamModelId,
      label: model.label,
      ...(model.shortLabel ? { shortLabel: model.shortLabel } : {}),
      ...(model.logoUrl ? { logoUrl: model.logoUrl } : {}),
      ...(model.supersedes ? { supersedes: model.supersedes } : {}),
      capabilities: gatewayModelCapabilities(settings, {
        implicitCaching: model.implicitCaching,
        vision: model.vision,
        inputFileMediaTypes: model.inputFileMediaTypes,
      }),
      contextWindowTokens: model.contextWindowTokens,
      effectiveContextWindowTokens: model.effectiveContextWindowTokens,
      autoCompactTokenLimit: model.autoCompactTokenLimit,
      toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
      ...(model.pricing === undefined ? {} : { pricing: model.pricing }),
    };
  });
  if (scoped) {
    // An organization custom id that names a configured deployment route
    // inherits that reviewed definition (capabilities and limits), as an
    // organization Opper id does; the workspace rail already lists those
    // routes as curated products. Any other id keeps the conservative
    // declaration.
    const configuredByUpstream = new Map(
      configuredGatewayCatalogModels(settings).map((model) => [model.upstreamModelId, model]),
    );
    for (const custom of input.customModels ?? []) {
      const productId = `${workspace ? WORKSPACE_GATEWAY_MODEL_ID_PREFIX : ORGANIZATION_GATEWAY_MODEL_ID_PREFIX}${custom.upstreamModelId}`;
      // Deployment membership wins over an older or concurrently-created
      // workspace row with the same upstream identity or generated product id.
      // This keeps runtime routing deterministic and prevents a legacy/admin
      // row from making the entire workspace catalog fail uniqueness checks.
      if (upstreamIds.has(custom.upstreamModelId) || productIds.has(productId)) continue;
      upstreamIds.add(custom.upstreamModelId);
      productIds.add(productId);
      const reviewed = configuredByUpstream.get(custom.upstreamModelId);
      const definition = storedModelDefinition(custom.definition, productId);
      models.push({
        id: productId,
        upstreamModelId: custom.upstreamModelId,
        ...(definition ? { definition } : {}),
        label: custom.label?.trim() || reviewed?.label || custom.upstreamModelId,
        ...(reviewed?.shortLabel && !custom.label?.trim()
          ? { shortLabel: reviewed.shortLabel }
          : {}),
        ...(reviewed?.logoUrl ? { logoUrl: reviewed.logoUrl } : {}),
        capabilities: gatewayModelCapabilities(settings, {
          implicitCaching: reviewed?.implicitCaching ?? false,
          vision: reviewed?.vision ?? false,
          inputFileMediaTypes: reviewed?.inputFileMediaTypes ?? [],
        }),
        contextWindowTokens: reviewed?.contextWindowTokens ?? 1_000_000,
        effectiveContextWindowTokens: reviewed?.effectiveContextWindowTokens ?? 900_000,
        autoCompactTokenLimit: reviewed?.autoCompactTokenLimit ?? 850_000,
        toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
      });
    }
  }
  return {
    kind: input.kind,
    id: workspace
      ? WORKSPACE_GATEWAY_PROVIDER_ID
      : organization
        ? ORGANIZATION_GATEWAY_PROVIDER_ID
        : OPENGENI_GATEWAY_PROVIDER_ID,
    label: workspace ? "Your Gateway" : organization ? "Organization Gateway" : "Opengeni",
    // Responses preserves vision, reasoning items, and provider-native usage.
    // Model-specific compatibility stays at the reviewed request fence rather
    // than downgrading the whole provider wire.
    api: "responses",
    wireProfile: "openai",
    baseUrl: VERCEL_AI_GATEWAY_BASE_URL,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    models,
  };
}

export function openRouterRegistryProvider(
  settings: Settings,
  input:
    | { kind: "openrouter-managed"; apiKey: string }
    | {
        kind: "openrouter-workspace" | "openrouter-organization";
        apiKey?: string;
        customModels?: readonly {
          upstreamModelId: string;
          label?: string | null;
          definition?: unknown;
        }[];
      },
): InternalRegistryProvider | null {
  const workspace = input.kind === "openrouter-workspace";
  const organization = input.kind === "openrouter-organization";
  const scoped = workspace || organization;
  const curated = organization
    ? []
    : workspace
      ? configuredOpenRouterCatalogModels(settings)
      : managedOpenRouterCatalogModels(settings);
  const upstreamIds = new Set(curated.map((model) => model.upstreamModelId));
  const productIds = new Set(
    parseModelProvidersJson(settings.modelProvidersJson)
      .filter(
        (provider) =>
          provider.id !== WORKSPACE_OPENROUTER_PROVIDER_ID &&
          provider.id !== ORGANIZATION_OPENROUTER_PROVIDER_ID,
      )
      .flatMap((provider) =>
        provider.models.flatMap((model) => [model.id, ...(model.aliases ?? [])]),
      ),
  );
  const models: RegistryProvider["models"] = curated.map((model) => {
    const id = workspace
      ? workspaceOpenRouterProductId(model.upstreamModelId)
      : organization
        ? `${ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`
        : `${OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`;
    const aliases = workspace
      ? model.aliases.map(workspaceOpenRouterProductId)
      : organization
        ? model.aliases.map((alias) => `${ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX}${alias}`)
        : model.aliases;
    productIds.add(id);
    for (const alias of aliases) productIds.add(alias);
    return {
      id,
      upstreamModelId: model.upstreamModelId,
      aliases,
      label: model.label,
      ...(model.shortLabel ? { shortLabel: model.shortLabel } : {}),
      ...(model.logoUrl ? { logoUrl: model.logoUrl } : {}),
      ...(model.supersedes ? { supersedes: model.supersedes } : {}),
      capabilities: model.capabilities,
      ...(model.contextWindowTokens === undefined
        ? {}
        : { contextWindowTokens: model.contextWindowTokens }),
      ...(model.effectiveContextWindowTokens === undefined
        ? {}
        : { effectiveContextWindowTokens: model.effectiveContextWindowTokens }),
      ...(model.autoCompactTokenLimit === undefined
        ? {}
        : { autoCompactTokenLimit: model.autoCompactTokenLimit }),
      toolOutputTruncationTokens:
        model.toolOutputTruncationTokens ?? settings.modelToolOutputTruncationTokens,
    };
  });
  if (scoped) {
    // As for AI Gateway above: an organization custom id that names a
    // configured route inherits that reviewed definition.
    const configuredByUpstream = new Map(
      configuredOpenRouterCatalogModels(settings).map((model) => [model.upstreamModelId, model]),
    );
    for (const custom of input.customModels ?? []) {
      const productId = `${workspace ? WORKSPACE_OPENROUTER_MODEL_ID_PREFIX : ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX}${custom.upstreamModelId}`;
      if (upstreamIds.has(custom.upstreamModelId) || productIds.has(productId)) continue;
      upstreamIds.add(custom.upstreamModelId);
      productIds.add(productId);
      const reviewed = configuredByUpstream.get(custom.upstreamModelId);
      const definition = storedModelDefinition(custom.definition, productId);
      models.push({
        id: productId,
        upstreamModelId: custom.upstreamModelId,
        ...(definition ? { definition } : {}),
        aliases: [],
        label: custom.label?.trim() || reviewed?.label || custom.upstreamModelId,
        ...(reviewed?.shortLabel && !custom.label?.trim()
          ? { shortLabel: reviewed.shortLabel }
          : {}),
        ...(reviewed?.logoUrl ? { logoUrl: reviewed.logoUrl } : {}),
        capabilities: reviewed?.capabilities ?? openRouterCustomModelCapabilities(settings),
        ...(reviewed?.contextWindowTokens === undefined
          ? {}
          : { contextWindowTokens: reviewed.contextWindowTokens }),
        ...(reviewed?.effectiveContextWindowTokens === undefined
          ? {}
          : {
              effectiveContextWindowTokens: reviewed.effectiveContextWindowTokens,
            }),
        ...(reviewed?.autoCompactTokenLimit === undefined
          ? {}
          : { autoCompactTokenLimit: reviewed.autoCompactTokenLimit }),
        toolOutputTruncationTokens:
          reviewed?.toolOutputTruncationTokens ?? settings.modelToolOutputTruncationTokens,
      });
    }
  }
  if (models.length === 0) return null;
  const defaultHeaders: Record<string, string> = {
    "x-title": "Opengeni",
    ...(settings.publicBaseUrl ? { "http-referer": settings.publicBaseUrl } : {}),
  };
  return {
    kind: input.kind,
    id: workspace
      ? WORKSPACE_OPENROUTER_PROVIDER_ID
      : organization
        ? ORGANIZATION_OPENROUTER_PROVIDER_ID
        : OPENROUTER_PROVIDER_ID,
    label: workspace ? "Your OpenRouter" : organization ? "Organization OpenRouter" : "OpenRouter",
    api: "chat",
    wireProfile: "openai",
    baseUrl: OPENROUTER_BASE_URL,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    defaultHeaders,
    publicDefaultHeaderNames: Object.keys(defaultHeaders),
    models,
  };
}

export function opperRegistryProvider(
  settings: Settings,
  input:
    | { kind: "opper-managed"; apiKey: string }
    | {
        kind: "opper-workspace" | "opper-organization";
        apiKey?: string;
        customModels?: readonly {
          upstreamModelId: string;
          label?: string | null;
          definition?: unknown;
        }[];
      },
): InternalRegistryProvider | null {
  const workspace = input.kind === "opper-workspace";
  const organization = input.kind === "opper-organization";
  const scoped = workspace || organization;
  const curated = organization ? [] : configuredOpperCatalogModels(settings);
  const upstreamIds = new Set(curated.map((model) => model.upstreamModelId));
  const productIds = new Set(
    parseModelProvidersJson(settings.modelProvidersJson)
      .filter(
        (provider) =>
          provider.id !== WORKSPACE_OPPER_PROVIDER_ID &&
          provider.id !== ORGANIZATION_OPPER_PROVIDER_ID,
      )
      .flatMap((provider) =>
        provider.models.flatMap((model) => [model.id, ...(model.aliases ?? [])]),
      ),
  );
  const models: RegistryProvider["models"] = curated.map((model) => {
    const id = workspace
      ? workspaceOpperProductId(model.upstreamModelId)
      : `${OPPER_MODEL_ID_PREFIX}${model.upstreamModelId}`;
    const aliases = workspace ? model.aliases.map(workspaceOpperProductId) : model.aliases;
    productIds.add(id);
    for (const alias of aliases) productIds.add(alias);
    return {
      id,
      upstreamModelId: model.upstreamModelId,
      aliases,
      label: model.label,
      ...(model.shortLabel ? { shortLabel: model.shortLabel } : {}),
      ...(model.logoUrl ? { logoUrl: model.logoUrl } : {}),
      ...(model.supersedes ? { supersedes: model.supersedes } : {}),
      capabilities: model.capabilities,
      ...(model.contextWindowTokens === undefined
        ? {}
        : { contextWindowTokens: model.contextWindowTokens }),
      ...(model.effectiveContextWindowTokens === undefined
        ? {}
        : { effectiveContextWindowTokens: model.effectiveContextWindowTokens }),
      ...(model.autoCompactTokenLimit === undefined
        ? {}
        : { autoCompactTokenLimit: model.autoCompactTokenLimit }),
      toolOutputTruncationTokens:
        model.toolOutputTruncationTokens ?? settings.modelToolOutputTruncationTokens,
      // Price authority is the reviewed code snapshot (or a code-defined
      // entry's own reviewed rate), never a database catalog document.
      ...(() => {
        const pricing = model.pricing ?? reviewedOpperModelPricing(model.upstreamModelId);
        return pricing === undefined ? {} : { pricing };
      })(),
    };
  });
  if (scoped) {
    // An organization custom id that names a configured deployment route
    // inherits that reviewed definition (capabilities and limits); the
    // workspace rail already lists those routes as curated products.
    const configuredByUpstream = new Map(
      configuredOpperCatalogModels(settings).map((model) => [model.upstreamModelId, model]),
    );
    for (const custom of input.customModels ?? []) {
      const productId = `${workspace ? WORKSPACE_OPPER_MODEL_ID_PREFIX : ORGANIZATION_OPPER_MODEL_ID_PREFIX}${custom.upstreamModelId}`;
      // Deployment membership wins over a workspace row with the same identity.
      if (upstreamIds.has(custom.upstreamModelId) || productIds.has(productId)) continue;
      upstreamIds.add(custom.upstreamModelId);
      productIds.add(productId);
      const reviewed = configuredByUpstream.get(custom.upstreamModelId);
      const definition = storedModelDefinition(custom.definition, productId);
      models.push({
        id: productId,
        upstreamModelId: custom.upstreamModelId,
        ...(definition ? { definition } : {}),
        aliases: [],
        label: custom.label?.trim() || reviewed?.label || custom.upstreamModelId,
        ...(reviewed?.shortLabel && !custom.label?.trim()
          ? { shortLabel: reviewed.shortLabel }
          : {}),
        capabilities:
          reviewed?.capabilities ?? opperCustomModelCapabilities(custom.upstreamModelId),
        ...(reviewed?.contextWindowTokens === undefined
          ? {}
          : { contextWindowTokens: reviewed.contextWindowTokens }),
        ...(reviewed?.effectiveContextWindowTokens === undefined
          ? {}
          : {
              effectiveContextWindowTokens: reviewed.effectiveContextWindowTokens,
            }),
        ...(reviewed?.autoCompactTokenLimit === undefined
          ? {}
          : { autoCompactTokenLimit: reviewed.autoCompactTokenLimit }),
        toolOutputTruncationTokens:
          reviewed?.toolOutputTruncationTokens ?? settings.modelToolOutputTruncationTokens,
      });
    }
  }
  if (models.length === 0) return null;
  return {
    kind: input.kind,
    id: workspace
      ? WORKSPACE_OPPER_PROVIDER_ID
      : organization
        ? ORGANIZATION_OPPER_PROVIDER_ID
        : OPPER_PROVIDER_ID,
    label: workspace ? "Your Opper" : organization ? "Organization Opper" : "Opper",
    api: "chat",
    wireProfile: "openai",
    baseUrl: OPPER_BASE_URL,
    // Opper streams only SSE keepalives while a route thinks with hidden
    // reasoning (Claude via Bedrock returns no reasoning deltas). A live
    // `max`-effort Opus 5.5 request sent keepalives and no model progress for
    // more than 10 minutes, so the deployment 10-minute progress bound would
    // abort and replay legitimate thinking. The byte-silence bound still
    // catches a dead connection.
    streamProgressTimeoutMs: OPPER_STREAM_PROGRESS_TIMEOUT_MS,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    models,
  };
}
