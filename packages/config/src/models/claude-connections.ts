import {
  CLAUDE_CODE_MODEL_SEGMENT,
  LEGACY_ORGANIZATION_CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  LEGACY_WORKSPACE_CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  claudeSubscriptionModelIdForms,
  claudeSubscriptionUpstreamModelId,
  isClaudeSubscriptionProviderId,
} from "@opengeni/contracts/claude-subscription-model-ids";
import type { Settings } from "../settings/schema";
import {
  CLAUDE_CONNECTION_KINDS,
  type ClaudeConnectionKind,
  claudeModelLabel,
  claudeNativeModelProfile,
} from "./claude-models";
import { claudeAutoCompactDefault, storedModelDefinition } from "./live-definitions";
import { legacyModelCapabilities } from "./model-capabilities";
import type { ModelDefinition } from "./model-definitions";
import { parseModelProvidersJson } from "./provider-registry-parsing";
import { ClaudeSubscriptionCredential, type RegistryProvider } from "./provider-registry-schema";

/** A native Claude Messages model: limits, thinking and caching from its profile. */
export function nativeClaudeModelDefinition(
  settings: Settings,
  input: {
    id: string;
    upstreamModelId: string;
    label: string;
    hostedWebSearch: boolean;
    definition?: ModelDefinition | null | undefined;
  },
): RegistryProvider["models"][number] {
  const profile = claudeNativeModelProfile(input.upstreamModelId);
  const adaptiveThinking = Boolean(profile?.efforts.length);
  const contextWindowTokens = profile?.contextWindowTokens ?? 200_000;
  const outputReserve = profile?.maxOutputTokens ?? 32_000;
  return {
    contextWindowTokens,
    effectiveContextWindowTokens: contextWindowTokens - outputReserve,
    autoCompactTokenLimit:
      profile?.autoCompactTokenLimit ??
      claudeAutoCompactDefault(contextWindowTokens, outputReserve),
    id: input.id,
    upstreamModelId: input.upstreamModelId,
    label: input.label,
    reasoningEffort: adaptiveThinking,
    hostedWebSearch: input.hostedWebSearch,
    ...(input.definition ? { definition: input.definition } : {}),
    capabilities: {
      ...legacyModelCapabilities(settings, {
        reasoningEffort: adaptiveThinking,
        hostedWebSearch: input.hostedWebSearch,
        vision: true,
      }),
      inputFileMediaTypes: [],
      reasoning: {
        upstream: adaptiveThinking ? "supported" : "unknown",
        runnable: adaptiveThinking,
        efforts: [...(profile?.efforts ?? [])],
        defaultEffort: profile?.defaultEffort ?? null,
        required: false,
      },
      functionCalling: { upstream: "supported", runnable: true },
      promptCaching: {
        upstream: "supported",
        runnable: true,
        mode: "automatic",
      },
    },
  };
}

/**
 * Models a new Claude connection offers without anyone adding them. Seeded
 * once per scope and connection kind, only when that scope never configured
 * Claude models; a removed model stays removed.
 */
export const CLAUDE_DEFAULT_CONNECTION_MODEL_IDS = [
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-haiku-5-5",
] as const;

export function claudeProviderId(
  kind: ClaudeConnectionKind,
  scope: "workspace" | "organization" = "organization",
): string {
  return `${scope}-${kind === "anthropic" ? "anthropic" : "claude-subscription"}`;
}

export type ClaudeConnectionCatalog = Partial<
  Record<
    ClaudeConnectionKind,
    {
      active?: boolean;
      models: readonly {
        upstreamModelId: string;
        label?: string | null;
        /** The custom model's own live definition (`ModelDefinitionSchema`). */
        definition?: unknown;
      }[];
    }
  >
>;

export function withClaudeConnectionCatalog(
  settings: Settings,
  connections: ClaudeConnectionCatalog,
  scope: "workspace" | "organization" = "organization",
): Settings {
  let providers = parseModelProvidersJson(settings.modelProvidersJson);
  for (const kind of CLAUDE_CONNECTION_KINDS) {
    if (kind === "claude_subscription" && !settings.claudeSubscriptionEnabled) {
      providers = providers.filter((provider) => provider.id !== claudeProviderId(kind, scope));
      continue;
    }
    const connection = connections[kind];
    if (!connection) continue;
    const id = claudeProviderId(kind, scope);
    providers = providers.filter((provider) => provider.id !== id);
    if (!connection.models.length) continue;
    providers.push({
      id,
      label: kind === "anthropic" ? "Anthropic API" : "Claude subscription",
      kind: kind === "anthropic" ? `anthropic-${scope}` : `claude-subscription-${scope}`,
      api: "anthropic-messages",
      wireProfile: "openai",
      baseUrl: "https://api.anthropic.com/v1",
      anthropic: {
        auth: kind === "anthropic" ? "api-key" : "oauth",
        cacheTtl: "5m",
        maxOutputTokens: 128000,
        streamIdleTimeoutMs: 600000,
      },
      models: connection.models.flatMap((model) => {
        const own = nativeClaudeModelDefinition(settings, {
          id: id + "/" + model.upstreamModelId,
          upstreamModelId: model.upstreamModelId,
          label: model.label ?? claudeModelLabel(model.upstreamModelId),
          // Claude's server-side web search runs on every Claude route (API
          // key and subscription) under the deployment's web search switch.
          hostedWebSearch: settings.webSearchEnabled,
          definition: storedModelDefinition(model.definition, id + "/" + model.upstreamModelId),
        });
        if (
          kind !== "claude_subscription" ||
          !settings.claudeCodeEngineEnabled ||
          // Claude Code shortens these chats itself, long before Opengeni would.
          /^claude-(?:opus|sonnet)-4-6(?:-|$)/u.test(model.upstreamModelId)
        )
          return [own];
        return [
          own,
          // Claude Code searches the web with a tool of its own, which is off:
          // every tool of the chat is Opengeni's.
          nativeClaudeModelDefinition(settings, {
            id: `${id}/${CLAUDE_CODE_MODEL_SEGMENT}${model.upstreamModelId}`,
            upstreamModelId: model.upstreamModelId,
            label: `${own.label} · Claude Code`,
            hostedWebSearch: false,
            definition: storedModelDefinition(model.definition, own.id),
          }),
        ];
      }),
    });
  }
  return {
    ...settings,
    modelProvidersJson: JSON.stringify(withClaudeSubscriptionModelAliases(providers)),
  };
}

/**
 * Every id form of one Claude subscription model names one configured model
 * (docs/design/subscription-model-ids-without-pools.md): the workspace
 * list's model when the workspace list defines that upstream model, else the
 * organization list's. That model accepts the canonical `claude/<upstream>`
 * id and any legacy form no configured model owns, so a stored id in any
 * form resolves wherever the model is offered. Recomputed whenever a Claude
 * list changes, so the result does not depend on overlay order.
 */
function withClaudeSubscriptionModelAliases<
  Provider extends {
    id: string;
    models: Array<{ id: string; aliases?: string[] | undefined }>;
  },
>(providers: Provider[]): Provider[] {
  const claudeProviders = providers.filter((provider) =>
    isClaudeSubscriptionProviderId(provider.id),
  );
  if (claudeProviders.length === 0) return providers;
  const ownedIds = new Set(
    claudeProviders.flatMap((provider) => provider.models.map((model) => model.id)),
  );
  const workspaceUpstreams = new Set(
    claudeProviders
      .filter((provider) => provider.id === LEGACY_WORKSPACE_CLAUDE_SUBSCRIPTION_PROVIDER_ID)
      .flatMap((provider) =>
        provider.models.map((model) => claudeSubscriptionUpstreamModelId(model.id)),
      ),
  );
  return providers.map((provider) =>
    isClaudeSubscriptionProviderId(provider.id)
      ? {
          ...provider,
          models: provider.models.map((model) => {
            const upstream = claudeSubscriptionUpstreamModelId(model.id);
            const own =
              upstream !== null &&
              (provider.id !== LEGACY_ORGANIZATION_CLAUDE_SUBSCRIPTION_PROVIDER_ID ||
                !workspaceUpstreams.has(upstream));
            return {
              ...model,
              aliases: own
                ? claudeSubscriptionModelIdForms(model.id).filter((id) => !ownedIds.has(id))
                : [],
            };
          }),
        }
      : provider,
  );
}

export function withClaudeConnectionCredential(
  settings: Settings,
  kind: ClaudeConnectionKind,
  credential: string,
  scope: "workspace" | "organization" = "organization",
  credentialBinding?: { connectionId: string; credentialVersion: number },
): Settings {
  if (kind === "claude_subscription" && !settings.claudeSubscriptionEnabled)
    throw new Error("Claude subscriptions are not enabled on this deployment");
  if (!credential.trim()) throw new Error("Claude credential is empty");
  const bundle =
    kind === "claude_subscription" && credential.trim().startsWith("{")
      ? ClaudeSubscriptionCredential.parse(JSON.parse(credential))
      : null;
  return {
    ...settings,
    modelProvidersJson: JSON.stringify(
      parseModelProvidersJson(settings.modelProvidersJson).map((provider) =>
        provider.id === claudeProviderId(kind, scope)
          ? {
              ...provider,
              apiKey: bundle?.token ?? credential,
              ...(kind === "claude_subscription" && provider.anthropic
                ? {
                    anthropic: {
                      ...provider.anthropic,
                      identity: bundle?.identity,
                      credentialBinding: credentialBinding
                        ? {
                            connectionId: credentialBinding.connectionId,
                            credentialVersion: credentialBinding.credentialVersion,
                          }
                        : undefined,
                    },
                  }
                : {}),
            }
          : provider,
      ),
    ),
  };
}

/**
 * Give the organization's Anthropic API provider (`organization-anthropic`)
 * its several API keys: the keys that still have credits, its own key
 * first. Only that provider ever gets them, never a Claude subscription
 * provider. An empty list means every key is out of credits, and its
 * requests then fail without sending.
 */
export function withOrganizationAnthropicApiKeys(
  settings: Settings,
  keys: readonly { id: string; apiKey: string }[],
): Settings {
  const providerId = claudeProviderId("anthropic", "organization");
  return {
    ...settings,
    modelProvidersJson: JSON.stringify(
      parseModelProvidersJson(settings.modelProvidersJson).map((provider) =>
        provider.id === providerId && provider.anthropic
          ? {
              ...provider,
              anthropic: {
                ...provider.anthropic,
                apiKeys: keys.map((key) => ({
                  id: key.id,
                  apiKey: key.apiKey,
                })),
              },
            }
          : provider,
      ),
    ),
  };
}
