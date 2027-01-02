import { claudeNativeModelProfile } from "./claude-models";
import {
  CURSOR_CONTEXT_TOKENS,
  CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX,
  CURSOR_SUBSCRIPTION_PROVIDER_ID,
  cursorModelTakesEffort,
  isCursorSubscriptionModelId,
  newestCursorModelsFirst,
} from "./cursor-subscription-ids";
import { humanizeModelSlug } from "@opengeni/contracts/model-display";
import {
  ANTIGRAVITY_BASE_URL,
  ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX,
  ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
} from "@opengeni/antigravity-subscription/constants";
import {
  antigravityAllowedSlugs,
  antigravityModelFamilies,
  antigravityProductModelIds,
} from "@opengeni/antigravity-subscription/models";
import { CODEX_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS } from "@opengeni/codex";
import {
  CODEX_FALLBACK_MODEL_SLUGS,
  CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT,
  CODEX_MODEL_CONTEXT_WINDOW_TOKENS,
  CODEX_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
  CODEX_MODEL_ID_PREFIX,
  CODEX_PROVIDER_BASE_URL,
  CODEX_PROVIDER_ID,
} from "@opengeni/codex/constants";
import {
  XAI_SUBSCRIPTION_MODEL_AUTO_COMPACT_TOKEN_LIMIT,
  XAI_SUBSCRIPTION_MODEL_CONTEXT_WINDOW_TOKENS,
  XAI_SUBSCRIPTION_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
  XAI_SUBSCRIPTION_MODEL_ID_PREFIX,
  XAI_SUBSCRIPTION_MODEL_SLUGS,
  XAI_SUBSCRIPTION_PROVIDER_ID,
  XAI_SUBSCRIPTION_PROXY_BASE_URL,
} from "@opengeni/xai-subscription";
import { z } from "zod";
import { namingSetting } from "../settings/env-values";
import { memoizedSettingsJson } from "../settings/json-cache";
import type { Settings } from "../settings/schema";
import { usableDeploymentSecret } from "../settings/secret-values";
import {
  GPT63_ASTRA_PREDECESSOR,
  GPT63_ASTRA_SLUG,
  builtinCredentialSource,
  builtinLatencyModesForModel,
  builtinPromptCachingForModel,
  builtinProviderId,
  builtinProviderLabel,
  isReviewedGptVisionModel,
  productLabelForModelId,
  registryBilling,
  registryCredentialSource,
  reviewedCodexCatalogCapabilities,
} from "./builtin-models";
import { CodexCatalogModelSchema } from "./catalog-document";
import type { ResolvedModelProvider } from "./configured-model";
import { configuredRegistryProviders } from "./configured-registry";
import { legacyModelCapabilities } from "./model-capabilities";
import { parseModelProvidersJson } from "./provider-registry-parsing";
import type { RegistryProvider } from "./provider-registry-schema";
import { normalizeRegistryBaseUrl, resolveProviderApiKey } from "./registry-normalization";

/**
 * Every provider a client may route to: the built-in OpenAI/Azure provider
 * first (id "openai"/"azure", always "responses"), then each registry provider
 * in declaration order. Client-construction inputs are filled from
 * the existing flat openai/azure settings for the built-in, and from the
 * registry entry for the rest. Registry ids may not collide with the built-in
 * id — validateSettings rejects that at boot.
 */
export function configuredProviders(
  settings: Settings,
  source: NodeJS.ProcessEnv = process.env,
): ResolvedModelProvider[] {
  const credentialSource = builtinCredentialSource(settings);
  const builtin: ResolvedModelProvider = {
    id: builtinProviderId(settings),
    label: builtinProviderLabel(settings),
    kind: "api-key",
    api: "responses",
    wireProfile: settings.openaiProvider === "azure" ? "azure-openai" : "openai",
    builtin: true,
    credentialSource,
    billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
  };
  if (settings.openaiProvider === "azure") {
    const baseUrl = settings.azureOpenaiBaseUrl ?? settings.azureOpenaiEndpoint;
    builtin.baseUrl = baseUrl ? normalizeRegistryBaseUrl(baseUrl, builtin.id) : undefined;
    builtin.apiKey =
      usableDeploymentSecret(settings.azureOpenaiApiKey) ?? settings.azureOpenaiAdToken;
  } else {
    builtin.baseUrl = settings.openaiBaseUrl
      ? namingSetting("OPENGENI_OPENAI_BASE_URL or OPENAI_BASE_URL", () =>
          normalizeRegistryBaseUrl(settings.openaiBaseUrl!, builtin.id),
        )
      : undefined;
    builtin.apiKey = usableDeploymentSecret(settings.openaiApiKey);
  }
  const registry = configuredRegistryProviders(settings).map((provider): ResolvedModelProvider => ({
    id: provider.id,
    label: provider.label ?? provider.id,
    kind: provider.kind,
    api: provider.api,
    anthropic: provider.anthropic,
    ...(provider.bedrock ? { bedrock: provider.bedrock } : {}),
    wireProfile: provider.wireProfile,
    builtin: false,
    baseUrl: provider.baseUrl,
    apiKey: resolveProviderApiKey(provider, source),
    ...(provider.azureEntra ? { azureEntra: provider.azureEntra } : {}),
    ...(provider.compatibleAuthHeader
      ? { compatibleAuthHeader: provider.compatibleAuthHeader }
      : {}),
    defaultQuery: provider.defaultQuery,
    defaultHeaders: provider.defaultHeaders,
    publicDefaultQueryNames: provider.publicDefaultQueryNames,
    publicDefaultHeaderNames: provider.publicDefaultHeaderNames,
    ...(provider.streamIdleTimeoutMs !== undefined
      ? { streamIdleTimeoutMs: provider.streamIdleTimeoutMs }
      : {}),
    ...(provider.streamProgressTimeoutMs !== undefined
      ? { streamProgressTimeoutMs: provider.streamProgressTimeoutMs }
      : {}),
    credentialSource: registryCredentialSource(provider),
    billing: registryBilling(provider),
  }));
  return [builtin, ...registry];
}

export function parseCodexCatalogModels(raw: string): z.infer<typeof CodexCatalogModelSchema>[] {
  return z.array(CodexCatalogModelSchema).parse(JSON.parse(raw));
}

/**
 * Pure catalog overlay for a workspace whose existing Codex connection seam
 * reports ready. This describes product/provider identity only; it does not
 * select, lease, refresh, or expose a concrete credential; those runtime
 * operations remain owned by the credential allocator.
 */
/** Exact upstream slugs of the active Codex catalog (or the built-in fallback list). */
export function codexUpstreamModelSlugs(settings: Settings): string[] {
  if (settings.resolvedCodexModelsJson === undefined) return [...CODEX_FALLBACK_MODEL_SLUGS];
  return memoizedSettingsJson(parseCodexCatalogModels, settings.resolvedCodexModelsJson)
    .filter((model) => !model.retired)
    .map((model) => model.upstreamModelId);
}

export function withCodexCatalogProvider(settings: Settings): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson);
  if (providers.some((provider) => provider.id === CODEX_PROVIDER_ID)) {
    return settings;
  }
  const catalogModels =
    settings.resolvedCodexModelsJson === undefined
      ? undefined
      : memoizedSettingsJson(parseCodexCatalogModels, settings.resolvedCodexModelsJson)
          .filter((model) => !model.retired)
          .map(({ retired: _retired, ...model }) => model);
  if (catalogModels?.length === 0) return settings;
  const provider: RegistryProvider = {
    kind: "codex-subscription",
    id: CODEX_PROVIDER_ID,
    label: "Codex (ChatGPT subscription)",
    api: "responses",
    wireProfile: "openai",
    baseUrl: CODEX_PROVIDER_BASE_URL,
    models:
      catalogModels ??
      CODEX_FALLBACK_MODEL_SLUGS.map((slug) => {
        const capabilities = reviewedCodexCatalogCapabilities(slug, {
          ...legacyModelCapabilities(settings, {
            reasoningEffort: true,
            hostedWebSearch: true,
            vision: isReviewedGptVisionModel(slug),
          }),
          ...(builtinPromptCachingForModel(`${CODEX_MODEL_ID_PREFIX}${slug}`)
            ? {
                promptCaching: builtinPromptCachingForModel(`${CODEX_MODEL_ID_PREFIX}${slug}`)!,
              }
            : {}),
          latencyModes: builtinLatencyModesForModel(`${CODEX_MODEL_ID_PREFIX}${slug}`),
        });
        return {
          id: `${CODEX_MODEL_ID_PREFIX}${slug}`,
          upstreamModelId: slug,
          label: productLabelForModelId(slug),
          ...(slug === GPT63_ASTRA_SLUG
            ? {
                supersedes: `${CODEX_MODEL_ID_PREFIX}${GPT63_ASTRA_PREDECESSOR}`,
              }
            : {}),
          reasoningEffort: true,
          // The ChatGPT/Codex Responses backend accepts the native web_search
          // hosted tool (unlike hosted apply_patch/computer transports). Declaring
          // this here makes provider resolution truthful; the worker still applies
          // the durable session/turn policy gate before attaching it.
          hostedWebSearch: true,
          capabilities,
          contextWindowTokens: CODEX_MODEL_CONTEXT_WINDOW_TOKENS,
          effectiveContextWindowTokens: CODEX_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
          autoCompactTokenLimit: CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT,
          // Codex models show tool output inline up to the deployment policy
          // like every other model; larger results are stored and read by
          // offset. Never below the 10k-token policy their history was
          // bounded under, so replayed items are never cut further.
          toolOutputTruncationTokens: Math.max(
            settings.modelToolOutputTruncationTokens,
            CODEX_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS,
          ),
        };
      }),
  };
  return {
    ...settings,
    modelProvidersJson: JSON.stringify([...providers, provider]),
  };
}

/**
 * Static SuperGrok product catalogue, matching the Codex subscription seam.
 * The overlay never contains a concrete account id or bearer; selection and
 * per-turn credential freeze remain worker/DB responsibilities.
 */
export function withXaiSubscriptionCatalogProvider(settings: Settings): Settings {
  const providers = parseModelProvidersJson(settings.modelProvidersJson);
  if (providers.some((provider) => provider.id === XAI_SUBSCRIPTION_PROVIDER_ID)) {
    return settings;
  }
  const provider: RegistryProvider = {
    kind: "xai-subscription",
    id: XAI_SUBSCRIPTION_PROVIDER_ID,
    label: "SuperGrok (xAI subscription)",
    api: "responses",
    wireProfile: "openai",
    baseUrl: XAI_SUBSCRIPTION_PROXY_BASE_URL,
    models: XAI_SUBSCRIPTION_MODEL_SLUGS.map((slug) => {
      const capabilities = legacyModelCapabilities(settings, {
        reasoningEffort: true,
        hostedWebSearch: true,
        vision: true,
      });
      capabilities.reasoning.efforts = ["low", "medium", "high", "xhigh"];
      capabilities.reasoning.defaultEffort = "high";
      capabilities.latencyModes = [
        { id: "standard", upstream: "supported", runnable: true },
        { id: "fast", upstream: "supported", runnable: true },
      ];
      capabilities.hostedTools.xSearch = {
        upstream: "supported",
        runnable: true,
      };
      capabilities.hostedTools.imageGeneration = {
        upstream: "supported",
        runnable: true,
      };
      return {
        id: `${XAI_SUBSCRIPTION_MODEL_ID_PREFIX}${slug}`,
        upstreamModelId: slug,
        label: productLabelForModelId(slug),
        reasoningEffort: true,
        hostedWebSearch: true,
        capabilities,
        contextWindowTokens: XAI_SUBSCRIPTION_MODEL_CONTEXT_WINDOW_TOKENS,
        effectiveContextWindowTokens: XAI_SUBSCRIPTION_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
        autoCompactTokenLimit: XAI_SUBSCRIPTION_MODEL_AUTO_COMPACT_TOKEN_LIMIT,
        toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
      };
    }),
  };
  return {
    ...settings,
    modelProvidersJson: JSON.stringify([...providers, provider]),
  };
}

/**
 * Whether a model id names a model this deployment offers through Google
 * Antigravity: a family's product id, or one level's id as earlier releases
 * stored it (an alias of its family).
 */
export function antigravitySubscriptionOffersModel(
  settings: Pick<Settings, "antigravitySubscriptionEnabled" | "antigravitySubscriptionModels">,
  modelId: string,
): boolean {
  if (!settings.antigravitySubscriptionEnabled) return false;
  const slugs = settings.antigravitySubscriptionModels;
  return (
    slugs.some((slug) => `${ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX}${slug}` === modelId) ||
    antigravityProductModelIds(slugs).includes(modelId)
  );
}

/**
 * Overlay only reviewed product IDs. The caller further restricts these to the
 * signed-in account's models. Each Gemini family the configured CLI slugs name
 * is one model whose levels are its reasoning efforts (`gemini-4-neon-low` …
 * `-xhigh` is `antigravity/gemini-4-neon` at low … xhigh), as the CLI's own
 * `--model`/`--effort` pair; the per-level ids earlier releases stored stay
 * accepted as its aliases.
 */
export function withAntigravitySubscriptionCatalogProvider(
  settings: Settings,
  modelIds?: readonly string[],
): Settings {
  if (!settings.antigravitySubscriptionEnabled) return settings;
  const slugs =
    modelIds === undefined
      ? settings.antigravitySubscriptionModels
      : antigravityAllowedSlugs(settings.antigravitySubscriptionModels, modelIds);
  const families = antigravityModelFamilies(slugs);
  const providers = parseModelProvidersJson(settings.modelProvidersJson).filter(
    (p) => p.id !== ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
  );
  if (families.length !== 0) {
    const provider: RegistryProvider = {
      id: ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID,
      kind: "antigravity-subscription",
      label: "Google Antigravity",
      api: "chat",
      wireProfile: "openai",
      baseUrl: ANTIGRAVITY_BASE_URL,
      models: families.map(({ family, levels, defaultLevel }) => {
        const leveled = levels.length > 0;
        const capabilities = legacyModelCapabilities(settings, {
          reasoningEffort: leveled,
          hostedWebSearch: false,
          vision: true,
        });
        if (leveled) {
          capabilities.reasoning.efforts = levels;
          capabilities.reasoning.defaultEffort = defaultLevel;
        }
        const id = `${ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX}${family}`;
        return {
          id,
          upstreamModelId: family,
          label: productLabelForModelId(family),
          ...(leveled ? { aliases: levels.map((level) => `${id}-${level}`) } : {}),
          reasoningEffort: leveled,
          hostedWebSearch: false,
          capabilities,
          // Discovery supplies model ids, not reviewed context budgets. Use
          // the normal deployment limits rather than guessing from the slug.
          toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
        };
      }),
    };
    providers.push(provider);
  }
  return {
    ...settings,
    antigravitySubscriptionModels: slugs,
    modelProvidersJson: JSON.stringify(providers),
  };
}

/** Whether this person may run Claude models through Claude Code here. */
export function claudeCodeEnabledFor(
  settings: Pick<Settings, "claudeCodeEngineEnabled" | "claudeCodeEngineUserIds">,
  subjectId: string | null | undefined,
): boolean {
  if (!settings.claudeCodeEngineEnabled) return false;
  const only = settings.claudeCodeEngineUserIds;
  return !only || only.some((id) => subjectId === `user:${id}`);
}

/** Whether this person may use Cursor accounts here. */
export function cursorSubscriptionEnabledFor(
  settings: Pick<Settings, "cursorSubscriptionEnabled" | "cursorSubscriptionUserIds">,
  subjectId: string | null | undefined,
): boolean {
  if (!settings.cursorSubscriptionEnabled) return false;
  const only = settings.cursorSubscriptionUserIds;
  return !only || only.some((id) => subjectId === `user:${id}`);
}

/** Whether this deployment can run a model id on someone's own Cursor account. */
export function cursorSubscriptionOffersModel(
  settings: Pick<Settings, "cursorSubscriptionEnabled">,
  modelId: string,
): boolean {
  return settings.cursorSubscriptionEnabled && isCursorSubscriptionModelId(modelId);
}

/** Overlay exactly the Cursor models named here: the account's own, or the turn's. */
export function withCursorSubscriptionCatalogProvider(
  settings: Settings,
  modelIds: readonly string[],
): Settings {
  if (!settings.cursorSubscriptionEnabled || !settings.localEnginesUrl) return settings;
  const ids = newestCursorModelsFirst(modelIds.filter(isCursorSubscriptionModelId));
  const providers = parseModelProvidersJson(settings.modelProvidersJson).filter(
    (p) => p.id !== CURSOR_SUBSCRIPTION_PROVIDER_ID,
  );
  if (ids.length !== 0) {
    const provider: RegistryProvider = {
      id: CURSOR_SUBSCRIPTION_PROVIDER_ID,
      kind: "cursor-subscription",
      label: "Cursor",
      api: "chat",
      wireProfile: "openai",
      baseUrl: settings.localEnginesUrl,
      models: ids.map((id) => {
        const upstreamModelId = id.slice(CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX.length);
        const leveled = cursorModelTakesEffort(id);
        const capabilities = legacyModelCapabilities(settings, {
          reasoningEffort: leveled,
          hostedWebSearch: false,
          vision: true,
        });
        if (leveled) {
          // The levels Cursor lists for these models, and its default.
          capabilities.reasoning.efforts = ["low", "medium", "high", "xhigh"];
          capabilities.reasoning.defaultEffort = "high";
        }
        return {
          id,
          upstreamModelId,
          // The same models also run on other plans, so the name says whose software this is.
          label: `${humanizeModelSlug(upstreamModelId)} · Cursor`,
          reasoningEffort: leveled,
          hostedWebSearch: false,
          capabilities,
          ...cursorContextLimits(upstreamModelId),
          toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
        };
      }),
    };
    providers.push(provider);
  }
  return { ...settings, modelProvidersJson: JSON.stringify(providers) };
}

/** The limits these models have on their makers' own subscriptions. The engine
 * service asks Cursor for a context at least this large, since Cursor's software
 * summarizes by itself when its context fills up. */
function cursorContextLimits(upstreamModelId: string) {
  const claude = claudeNativeModelProfile(upstreamModelId);
  if (claude)
    return {
      contextWindowTokens: claude.contextWindowTokens,
      effectiveContextWindowTokens: claude.contextWindowTokens - claude.maxOutputTokens,
      ...(claude.autoCompactTokenLimit === undefined
        ? {}
        : { autoCompactTokenLimit: claude.autoCompactTokenLimit }),
    };
  if (upstreamModelId === GPT63_ASTRA_SLUG)
    return {
      contextWindowTokens: CODEX_MODEL_CONTEXT_WINDOW_TOKENS,
      effectiveContextWindowTokens: CODEX_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
      autoCompactTokenLimit: CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT,
    };
  return { contextWindowTokens: CURSOR_CONTEXT_TOKENS };
}
