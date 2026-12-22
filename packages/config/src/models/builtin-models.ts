import {
  CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT,
  CODEX_MODEL_CONTEXT_WINDOW_TOKENS,
  CODEX_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
  CODEX_MODEL_ID_PREFIX,
} from "@opengeni/codex/constants";
import type { z } from "zod";
import type { Settings } from "../settings/schema";
import type {
  BillingAttributionV1,
  CredentialSourceV1,
  ModelCapabilitiesV1,
  ModelLatencyModeV1,
} from "./capabilities";
import type { ConfiguredModel } from "./configured-model";
import { contextInputBudgetTokens } from "./context-limits";
import type { InternalRegistryProvider } from "./provider-registry-schema";
import { normalizeCapabilities } from "./registry-normalization";

/** OpenAI GPT-5.6 Fast mode is 2× Standard list rates (service_tier fast/priority). */
const GPT56_FAST_BILLING_MULTIPLIER_BPS = 20_000;

/**
 * OpenAI Ultrafast is 6× Standard list rates (service_tier ultrafast). Codex
 * subscriptions count it against included limits at 8×; those limits are
 * observed from the provider's own usage readings, not priced here.
 */
const ULTRAFAST_BILLING_MULTIPLIER_BPS = 60_000;

/**
 * OpenAI's GPT-6.2 launch rate: Ultrafast is 3× Standard through 2027-02-28
 * (Pacific time) and 6× from 2027-03-01
 * (https://developers.openai.com/api/docs/pricing). The multiplier is part of
 * the reviewed definition, so it moves to ULTRAFAST_BILLING_MULTIPLIER_BPS in a
 * release before that date, not at runtime.
 */
const GPT62_LAUNCH_ULTRAFAST_BILLING_MULTIPLIER_BPS = 30_000;

/** Upstream slugs OpenAI serves at the Ultrafast tier, with their price multiplier. */
const ULTRAFAST_UPSTREAM_SLUGS: ReadonlyMap<string, number> = new Map([
  ["gpt-6-astra", ULTRAFAST_BILLING_MULTIPLIER_BPS],
  ["gpt-6.1-sol", ULTRAFAST_BILLING_MULTIPLIER_BPS],
  ["gpt-6.2-astra", GPT62_LAUNCH_ULTRAFAST_BILLING_MULTIPLIER_BPS],
  ["gpt-6.2-sol", GPT62_LAUNCH_ULTRAFAST_BILLING_MULTIPLIER_BPS],
]);

/**
 * Ultrafast for a model id (`gpt-6.2-astra` or `codex/gpt-6.2-astra`), when OpenAI
 * serves its slug at that tier. Codex accounts must still advertise the tier:
 * placement serves an Ultrafast turn only from an account whose live model
 * list includes it for that model.
 */
export function ultrafastLatencyModeForModel(modelId: string):
  | {
      id: "ultrafast";
      upstream: "supported";
      runnable: true;
      billingMultiplierBps: number;
    }
  | undefined {
  const slug = modelId.startsWith(CODEX_MODEL_ID_PREFIX)
    ? modelId.slice(CODEX_MODEL_ID_PREFIX.length)
    : modelId;
  const billingMultiplierBps = ULTRAFAST_UPSTREAM_SLUGS.get(slug);
  return billingMultiplierBps !== undefined
    ? {
        id: "ultrafast",
        upstream: "supported",
        runnable: true,
        billingMultiplierBps,
      }
    : undefined;
}

/**
 * Product display label for catalog/picker UI.
 * Same string for OpenAI and Codex copies of a slug (`gpt-5.6-luna` and
 * `codex/gpt-5.6-luna` → `GPT-5.6 Luna`). Curated Grok slugs receive the same
 * product casing; other ids pass through unchanged.
 */
export function productLabelForModelId(modelId: string): string {
  const slug = modelId.startsWith(CODEX_MODEL_ID_PREFIX)
    ? modelId.slice(CODEX_MODEL_ID_PREFIX.length)
    : modelId;
  const grokMatch = /^grok-(\d+(?:\.\d+)?)$/i.exec(slug);
  if (grokMatch) {
    return `Grok ${grokMatch[1]}`;
  }
  const match = /^(gpt-\d+(?:\.\d+)?)(?:-(.+))?$/i.exec(slug);
  if (!match) {
    return slug;
  }
  const family = match[1]!.replace(/^gpt/i, "GPT");
  const rest = match[2];
  if (!rest) {
    return family;
  }
  const suffix = rest
    .split("-")
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
  return suffix.length > 0 ? `${family} ${suffix}` : family;
}

/**
 * Compact product labels without the model family ("6 Luna").
 *
 * @deprecated The catalog no longer derives short labels: a chip showing only
 * "6 Luna" doesn't say which model it is, so model chips fall back to the
 * full `label`. Kept for existing importers of the published package.
 */
export function productShortLabelForModelId(modelId: string): string | null {
  const slug = modelId.startsWith(CODEX_MODEL_ID_PREFIX)
    ? modelId.slice(CODEX_MODEL_ID_PREFIX.length)
    : modelId;
  switch (slug) {
    case "grok-4.7":
      return "4.7";
    case "gpt-5.6-sol":
      return "5.6 Sol";
    case "gpt-5.6-terra":
      return "5.6 Terra";
    case "gpt-5.6-luna":
      return "5.6 Luna";
    case "gpt-6-astra":
      return "6 Astra";
    case "gpt-6-sol":
      return "6 Sol";
    case "gpt-6-luna":
      return "6 Luna";
    case "gpt-6.1-sol":
      return "6.1 Sol";
    case "gpt-6.1-terra":
      return "6.1 Terra";
    case "gpt-6.2-astra":
      return "6.2 Astra";
    case "gpt-6.3-astra":
      return "6.3 Astra";
    case "gpt-6.2-sol":
      return "6.2 Sol";
    default:
      return null;
  }
}

const BUILTIN_GPT56_MODEL_IDS = ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"] as const;

export const GPT63_ASTRA_SLUG = "gpt-6.3-astra";

export const GPT63_ASTRA_PREDECESSOR = "gpt-6.2-astra";

/** Fixed reasoning only; the Codex delegation and Persistent options are not wired here. */
export function gpt63AstraReasoning(
  reasoning: ModelCapabilitiesV1["reasoning"],
): ModelCapabilitiesV1["reasoning"] {
  if (!reasoning.runnable) return reasoning;
  const efforts = reasoning.efforts.filter((effort) => effort !== "none" && effort !== "minimal");
  return {
    ...reasoning,
    efforts: efforts.length ? efforts : ["low"],
    defaultEffort:
      reasoning.defaultEffort && efforts.some((effort) => effort === reasoning.defaultEffort)
        ? reasoning.defaultEffort
        : (efforts[0] ?? "low"),
  };
}

function isBuiltinGpt56ModelId(modelId: string): boolean {
  return (BUILTIN_GPT56_MODEL_IDS as readonly string[]).includes(modelId);
}

// Only these direct OpenAI Astra models have a reviewed 272K standard tier.
// An operator's billing table is not a declaration of a model's input limits.
export function usesAstraContextCap(settings: Settings, modelId: string): boolean {
  return (
    (modelId === GPT63_ASTRA_SLUG ||
      modelId === GPT63_ASTRA_PREDECESSOR ||
      modelId === "gpt-6-astra") &&
    isBuiltinDirectOpenAi(settings) &&
    settings.contextWindowTokens > CODEX_MODEL_CONTEXT_WINDOW_TOKENS
  );
}

export function builtinContextLimitsForModel(
  settings: Settings,
  modelId: string,
): Pick<
  ConfiguredModel,
  "contextWindowTokens" | "effectiveContextWindowTokens" | "autoCompactTokenLimit"
> {
  const limits = uncappedBuiltinContextLimits(settings, modelId);
  if (!usesAstraContextCap(settings, modelId)) return limits;
  const effectiveContextWindowTokens = Math.min(
    limits.effectiveContextWindowTokens ?? contextInputBudgetTokens(settings),
    CODEX_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
  );
  // Do not turn an exhausted operator budget into a positive input allowance.
  if (effectiveContextWindowTokens === 0) return limits;
  return {
    contextWindowTokens: CODEX_MODEL_CONTEXT_WINDOW_TOKENS,
    effectiveContextWindowTokens,
    autoCompactTokenLimit: Math.min(
      effectiveContextWindowTokens,
      CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT,
      settings.contextAutoCompactThresholdTokens ??
        Math.floor(CODEX_MODEL_CONTEXT_WINDOW_TOKENS * settings.contextCompactionThresholdRatio),
    ),
  };
}

export function uncappedBuiltinContextLimits(
  settings: Settings,
  modelId: string,
): Pick<
  ConfiguredModel,
  "contextWindowTokens" | "effectiveContextWindowTokens" | "autoCompactTokenLimit"
> {
  if (isBuiltinGpt56ModelId(modelId)) {
    return {
      contextWindowTokens: CODEX_MODEL_CONTEXT_WINDOW_TOKENS,
      effectiveContextWindowTokens: CODEX_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
      autoCompactTokenLimit: CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT,
    };
  }
  if (modelId === GPT63_ASTRA_SLUG && isBuiltinDirectOpenAi(settings)) {
    const contextWindowTokens = Math.min(settings.contextWindowTokens, 1_050_000);
    // Model docs: 922K input plus 128K output. Do not raise a lower operator limit.
    return {
      contextWindowTokens,
      effectiveContextWindowTokens: Math.min(
        settings.contextEffectiveWindowTokens ?? Infinity,
        contextWindowTokens,
        922_000,
      ),
    };
  }
  return { contextWindowTokens: settings.contextWindowTokens };
}

/** Whether the built-in provider is the public OpenAI API, not Azure or a proxy. */
export function isBuiltinDirectOpenAi(
  settings: Pick<Settings, "openaiProvider" | "openaiBaseUrl">,
): boolean {
  return settings.openaiProvider === "openai" && isDirectOpenAiApiBaseUrl(settings.openaiBaseUrl);
}

export function builtinLatencyModesForModel(
  modelId: string,
  options: { ultrafast: boolean } = { ultrafast: true },
): Array<{
  id: z.infer<typeof ModelLatencyModeV1>;
  upstream: "supported" | "unsupported" | "unknown";
  runnable: boolean;
  billingMultiplierBps?: number;
}> {
  if (
    isBuiltinGpt56ModelId(modelId) ||
    /^gpt-6(?:\.\d+)?-/u.test(modelId) ||
    modelId.startsWith("codex/gpt-5.6-") ||
    /^codex\/gpt-6(?:\.\d+)?-/u.test(modelId)
  ) {
    const ultrafast = options.ultrafast ? ultrafastLatencyModeForModel(modelId) : undefined;
    return [
      { id: "standard", upstream: "supported", runnable: true },
      {
        id: "fast",
        upstream: "supported",
        runnable: true,
        billingMultiplierBps: GPT56_FAST_BILLING_MULTIPLIER_BPS,
      },
      ...(ultrafast ? [ultrafast] : []),
    ];
  }
  return [{ id: "standard", upstream: "unknown", runnable: true }];
}

export function isReviewedGptVisionModel(slug: string): boolean {
  return slug.startsWith("gpt-5.6-") || /^gpt-6(?:\.\d+)?-/u.test(slug);
}

/** Repair missing reviewed capabilities in live/stored Codex definitions.
 * GPT-6 models accept image input and JSON-schema output (`text.format`, as the
 * Codex CLI's `--output-schema` sends it; verified live). GPT-6.3 Astra also
 * takes audio in messages and tool results. Explicit latency and
 * structured-output restrictions and every unrelated catalog field remain
 * authoritative.
 */
export function reviewedCodexCatalogCapabilities(
  slug: string,
  capabilities: ModelCapabilitiesV1,
): ModelCapabilitiesV1 {
  if (!/^gpt-6(?:\.\d+)?-/u.test(slug)) return capabilities;
  const builtin = builtinLatencyModesForModel(`${CODEX_MODEL_ID_PREFIX}${slug}`);
  const added = builtin.filter(
    (mode) =>
      (mode.id === "fast" || mode.id === "ultrafast") &&
      !capabilities.latencyModes.some((existing) => existing.id === mode.id),
  );
  return normalizeCapabilities({
    ...capabilities,
    ...(slug === GPT63_ASTRA_SLUG
      ? { reasoning: gpt63AstraReasoning(capabilities.reasoning) }
      : {}),
    inputModalities: [
      ...new Set([
        ...capabilities.inputModalities,
        "image" as const,
        ...(slug === GPT63_ASTRA_SLUG ? (["audio"] as const) : []),
      ]),
    ],
    structuredOutput:
      capabilities.structuredOutput.upstream === "unknown"
        ? { upstream: "supported", runnable: true }
        : capabilities.structuredOutput,
    latencyModes: [...capabilities.latencyModes, ...added].filter(
      (mode) => slug !== GPT63_ASTRA_SLUG || mode.id !== "ultrafast" || !mode.runnable,
    ),
  });
}

export function builtinPromptCachingForModel(
  modelId: string,
): NonNullable<ModelCapabilitiesV1["promptCaching"]> | undefined {
  const slug = modelId.startsWith(CODEX_MODEL_ID_PREFIX)
    ? modelId.slice(CODEX_MODEL_ID_PREFIX.length)
    : modelId;
  return slug.startsWith("gpt-5.6-") || isBuiltinGpt6CapabilitySlug(slug)
    ? { upstream: "supported", runnable: true, mode: "implicit" }
    : undefined;
}

/**
 * GPT-6, GPT-6.2 and 6.3 Astra slugs that get the built-in prompt-caching and hosted image
 * declarations. GPT-6.1 is deliberately absent: its built-in definitions never
 * carried them, and adding them would change their accepted definitions.
 */
function isBuiltinGpt6CapabilitySlug(slug: string): boolean {
  return slug.startsWith("gpt-6-") || slug.startsWith("gpt-6.2-") || slug === GPT63_ASTRA_SLUG;
}

/** Reviewed direct-OpenAI text models that accept the hosted image tool. */
export function builtinHostedImageGenerationForModel(settings: Settings, modelId: string): boolean {
  return (
    settings.openaiProvider === "openai" &&
    isDirectOpenAiApiBaseUrl(settings.openaiBaseUrl) &&
    (isBuiltinGpt56ModelId(modelId) || isBuiltinGpt6CapabilitySlug(modelId))
  );
}

/** Undefined and the exact public OpenAI v1 endpoint are the same direct route. */
export function isDirectOpenAiApiBaseUrl(baseUrl: string | undefined): boolean {
  if (baseUrl === undefined) return true;
  try {
    const parsed = new URL(baseUrl);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "api.openai.com" &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.search === "" &&
      parsed.hash === "" &&
      parsed.pathname.replace(/\/+$/, "") === "/v1"
    );
  } catch {
    return false;
  }
}

export function registryCredentialSource(provider: InternalRegistryProvider): CredentialSourceV1 {
  switch (provider.kind) {
    case "anonymous":
      return { kind: "deployment", mechanism: "none" };
    case "codex-subscription":
      return { kind: "connected_subscription", provider: "codex" };
    case "xai-subscription":
      return { kind: "connected_subscription", provider: "xai" };
    case "antigravity-subscription":
      return { kind: "connected_subscription", provider: "antigravity" };
    case "claude-subscription-workspace":
    case "claude-subscription-organization":
    case "claude-subscription":
      return { kind: "connected_subscription", provider: "claude" };
    case "vercel-gateway-workspace":
    case "direct-openai-workspace":
    case "direct-azure-workspace":
    case "direct-compatible-workspace":
    case "openrouter-workspace":
    case "opper-workspace":
    case "anthropic-workspace":
      return { kind: "workspace_connection", mechanism: "api_key" };
    case "vercel-gateway-organization":
    case "anthropic-organization":
    case "openrouter-organization":
    case "opper-organization":
    case "direct-openai-organization":
    case "direct-azure-organization":
    case "direct-compatible-organization":
      return { kind: "organization_connection", mechanism: "api_key" };
    case "api-key":
      // Amazon Bedrock signs with the deployment's AWS identity, never a key.
      return provider.bedrock
        ? { kind: "deployment", mechanism: "aws_iam" }
        : { kind: "deployment", mechanism: "api_key" };
    case "vercel-gateway-managed":
    case "openrouter-managed":
    case "opper-managed":
      return { kind: "deployment", mechanism: "api_key" };
    default: {
      const _exhaustive: never = provider.kind;
      return _exhaustive;
    }
  }
}

export function registryBilling(provider: InternalRegistryProvider): BillingAttributionV1 {
  switch (provider.kind) {
    case "anonymous":
    case "openrouter-managed":
      return { upstreamPayer: "deployment", metering: "external" };
    case "codex-subscription":
    case "xai-subscription":
    case "antigravity-subscription":
    case "claude-subscription-workspace":
    case "claude-subscription-organization":
    case "claude-subscription":
      return { upstreamPayer: "connected_subscription", metering: "external" };
    case "vercel-gateway-workspace":
    case "direct-openai-workspace":
    case "direct-azure-workspace":
    case "direct-compatible-workspace":
    case "openrouter-workspace":
    case "opper-workspace":
    case "anthropic-workspace":
      return { upstreamPayer: "workspace", metering: "external" };
    case "vercel-gateway-organization":
    case "anthropic-organization":
    case "openrouter-organization":
    case "opper-organization":
    case "direct-openai-organization":
    case "direct-azure-organization":
    case "direct-compatible-organization":
      return { upstreamPayer: "organization", metering: "external" };
    case "api-key":
    case "vercel-gateway-managed":
    // Paid deployment Opper routes settle through the deployment's Opper
    // account and debit Opengeni credits, like managed AI Gateway.
    case "opper-managed":
      return { upstreamPayer: "deployment", metering: "opengeni_credits" };
    default: {
      const _exhaustive: never = provider.kind;
      return _exhaustive;
    }
  }
}

export function builtinCredentialSource(settings: Settings): CredentialSourceV1 {
  if (settings.openaiProvider === "azure" && !settings.azureOpenaiApiKey) {
    return { kind: "deployment", mechanism: "azure_ad_bearer" };
  }
  return { kind: "deployment", mechanism: "api_key" };
}

/**
 * The built-in provider's stable id: "openai" on the OpenAI platform, "azure"
 * on Azure. Exported because the workspace model-policy gate must attribute
 * the legacy resolveTurnModel-null fallback (which routes to this built-in
 * client) to the SAME identity the router uses — otherwise a policy blocking
 * the built-in could be bypassed through the null-resolution path.
 */
export function builtinProviderId(settings: Pick<Settings, "openaiProvider">): string {
  return settings.openaiProvider === "azure" ? "azure" : "openai";
}

export function builtinProviderLabel(settings: Pick<Settings, "openaiProvider">): string {
  return settings.openaiProvider === "azure" ? "Azure OpenAI" : "OpenAI";
}
