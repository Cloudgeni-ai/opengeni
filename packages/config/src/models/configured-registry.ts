import type { Settings } from "../settings/schema";
import { bedrockRegistryProviders } from "./bedrock-provider";
import { configuredGatewayCatalogModels } from "./gateway-catalogs";
import {
  gatewayRegistryProvider,
  openRouterRegistryProvider,
  opperRegistryProvider,
} from "./gateway-providers";
import { parseModelProvidersJson } from "./provider-registry-parsing";
import {
  type InternalRegistryProvider,
  TENANT_OVERLAY_PROVIDER_KINDS,
} from "./provider-registry-schema";

export function configuredRegistryProviders(settings: Settings): InternalRegistryProvider[] {
  // Bedrock signing is only for the provider OPENGENI_BEDROCK_* configures.
  const providers = parseModelProvidersJson(settings.modelProvidersJson).map(
    ({ bedrock: _bedrock, ...provider }) => provider as InternalRegistryProvider,
  );
  const injected: InternalRegistryProvider[] = providers.filter(
    (provider) =>
      settings.claudeSubscriptionEnabled ||
      !(provider.api === "anthropic-messages" && provider.anthropic?.auth === "oauth"),
  );
  if (settings.vercelAiGatewayApiKey && configuredGatewayCatalogModels(settings).length > 0) {
    injected.push(
      gatewayRegistryProvider(settings, {
        kind: "vercel-gateway-managed",
        apiKey: settings.vercelAiGatewayApiKey,
      }),
    );
  }
  const openrouter = settings.openrouterApiKey
    ? openRouterRegistryProvider(settings, {
        kind: "openrouter-managed",
        apiKey: settings.openrouterApiKey,
      })
    : null;
  if (openrouter) injected.push(openrouter);
  const opper = settings.opperApiKey
    ? opperRegistryProvider(settings, {
        kind: "opper-managed",
        apiKey: settings.opperApiKey,
      })
    : null;
  if (opper) injected.push(opper);
  injected.push(...bedrockRegistryProviders(settings));
  return yieldToTenantOverlays(injected);
}

/**
 * A tenant overlay owns the ids in its provider namespace. Catalog validation
 * reserves only provider ids, so a valid catalog may still name such an id as
 * one of its own models or aliases; while the tenant's connection is present,
 * that catalog model or alias yields to it (for routing and pricing alike)
 * instead of colliding. Registries without an overlay are returned unchanged.
 */
function yieldToTenantOverlays(providers: InternalRegistryProvider[]): InternalRegistryProvider[] {
  const overlayIds = new Set(
    providers
      .filter((provider) => TENANT_OVERLAY_PROVIDER_KINDS.has(provider.kind))
      .flatMap((provider) => provider.models.map((model) => model.id)),
  );
  if (overlayIds.size === 0) return providers;
  return providers.map((provider) =>
    TENANT_OVERLAY_PROVIDER_KINDS.has(provider.kind)
      ? provider
      : {
          ...provider,
          models: provider.models
            .filter((model) => !overlayIds.has(model.id))
            .map((model) =>
              model.aliases?.some((alias) => overlayIds.has(alias))
                ? {
                    ...model,
                    aliases: model.aliases.filter((alias) => !overlayIds.has(alias)),
                  }
                : model,
            ),
        },
  );
}
