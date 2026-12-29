import { EU_AWS_REGIONS, type ModelResidencyDeclaration } from "@opengeni/contracts";
import type { z } from "zod";
import {
  BEDROCK_CHAT_PROVIDER_ID,
  BEDROCK_MODEL_ID_PREFIX,
  BEDROCK_PROVIDER_ID,
  bedrockApplicationProfileBase,
  bedrockChatModelProfile,
  bedrockClaudeBaseModelId,
  bedrockDiscoveredModels,
  bedrockPriceMultiplier,
  bedrockProductModelId,
  bedrockProfileGeo,
  bedrockRouteScope,
  setBedrockConfiguredApplicationProfiles,
} from "../bedrock";
import type { ModelPricing, ModelPricingScheduleV1 } from "../billing/pricing-schemas";
import { reviewedModelListPricing } from "../billing/reviewed-pricing";
import { splitCsv } from "../settings/env-values";
import type { Settings } from "../settings/schema";
import { ModelCapabilitiesV1Schema } from "./capabilities";
import { nativeClaudeModelDefinition } from "./claude-connections";
import { configuredModelDefinitions } from "./live-definitions";
import { CLAUDE_MODEL_DEFINITION_KEY_PREFIX, type ModelDefinitionsMap } from "./model-definitions";
import type { InternalRegistryProvider, RegistryProvider } from "./provider-registry-schema";
import { normalizeModelPricingSchedule } from "./registry-normalization";

const BEDROCK_GEO_LABELS: Record<string, string> = {
  eu: "EU",
  us: "US",
  "us-gov": "US GovCloud",
  apac: "APAC",
  au: "Australia",
  jp: "Japan",
  ca: "Canada",
};

/** Where a Bedrock route processes data, from AWS's documented profile scopes. */
function bedrockModelResidency(
  upstreamModelId: string,
  region: string,
): z.output<typeof ModelResidencyDeclaration> | undefined {
  const base = bedrockApplicationProfileBase(upstreamModelId) ?? upstreamModelId;
  const scope = bedrockRouteScope(base);
  const evidence = {
    source: "provider_documentation" as const,
    reference: "https://docs.aws.amazon.com/bedrock/latest/userguide/cross-region-inference.html",
    verifiedAt: "2026-11-22",
  };
  if (scope === "global")
    return {
      geography: "global",
      deploymentType: "bedrock_global_profile",
      regions: [],
      evidence,
    };
  // An application profile is identified by an ARN, so EU rules that read the
  // profile prefix cannot confirm it: it stays unknown unless it is global.
  if (base !== upstreamModelId) return undefined;
  if (scope === "geo") {
    const geo = bedrockProfileGeo(base);
    return {
      geography: geo === "eu" ? "eu" : geo === "us" || geo === "us-gov" ? "us" : "other",
      deploymentType: "bedrock_geo_profile",
      // The EU profile routes among AWS's EU regions only.
      regions: geo === "eu" ? [...EU_AWS_REGIONS] : [],
      evidence,
    };
  }
  if (scope === "regional")
    return {
      geography: region.startsWith("eu-") ? "eu" : region.startsWith("us-") ? "us" : "other",
      deploymentType: "bedrock_regional",
      regions: [region],
      evidence,
    };
  return undefined;
}

function scaledPricing(price: ModelPricing, factor: number): ModelPricing {
  const scale = (value: number | undefined) =>
    value === undefined ? undefined : Math.round(value * factor);
  return {
    ...price,
    inputMicrosPerMillionTokens: scale(price.inputMicrosPerMillionTokens)!,
    outputMicrosPerMillionTokens: scale(price.outputMicrosPerMillionTokens)!,
    ...(price.cachedInputMicrosPerMillionTokens === undefined
      ? {}
      : {
          cachedInputMicrosPerMillionTokens: scale(price.cachedInputMicrosPerMillionTokens),
        }),
    ...(price.cacheWriteMicrosPerMillionTokens === undefined
      ? {}
      : {
          cacheWriteMicrosPerMillionTokens: scale(price.cacheWriteMicrosPerMillionTokens),
        }),
  };
}

/**
 * Bedrock's price for a route: for Claude, Anthropic's list price at the
 * route's multiplier; for a Chat Completions model, its model card price at
 * the same multiplier.
 */
export function bedrockModelPricing(
  upstreamModelId: string,
  /** The deployment's live definitions: a `claude/<base>` price replaces the compiled one. */
  definitions: ModelDefinitionsMap = {},
): ModelPricingScheduleV1 | undefined {
  const chat = bedrockChatModelProfile(upstreamModelId);
  if (chat) {
    const micros = (usd: number) => Math.round(usd * 1_000_000);
    return {
      default: scaledPricing(
        {
          inputMicrosPerMillionTokens: micros(chat.price.input),
          cachedInputMicrosPerMillionTokens: micros(chat.price.cacheRead),
          cacheWriteMicrosPerMillionTokens: micros(chat.price.cacheWrite),
          outputMicrosPerMillionTokens: micros(chat.price.output),
          marginBps: 500,
        },
        bedrockPriceMultiplier(upstreamModelId) ?? 1,
      ),
    };
  }
  const base = bedrockClaudeBaseModelId(upstreamModelId);
  const factor = bedrockPriceMultiplier(upstreamModelId);
  const claudeKey = base === undefined ? undefined : `${CLAUDE_MODEL_DEFINITION_KEY_PREFIX}${base}`;
  const livePricing =
    claudeKey !== undefined && Object.hasOwn(definitions, claudeKey)
      ? definitions[claudeKey]?.pricing
      : undefined;
  const schedule = livePricing
    ? normalizeModelPricingSchedule(livePricing)
    : base === undefined
      ? undefined
      : reviewedModelListPricing[base];
  if (!schedule || factor === undefined) return undefined;
  return {
    ...schedule,
    default: scaledPricing(schedule.default, factor),
    ...(schedule.inputTokenTiers
      ? {
          inputTokenTiers: schedule.inputTokenTiers.map((tier) => ({
            ...tier,
            pricing: scaledPricing(tier.pricing, factor),
          })),
        }
      : {}),
  };
}

/**
 * The Amazon Bedrock providers (docs/amazon-bedrock.md), signed with the
 * deployment's AWS identity: native Claude Messages, and OpenAI Chat
 * Completions for the other reviewed models (`BEDROCK_CHAT_MODELS`). Their
 * models are the configured ids, the ids the account offers (discovery) and
 * a `bedrock/` default model, each priced and placed from its profile.
 * When OPENGENI_OPENAI_ALLOWED_MODELS names a `bedrock/` model, it bounds
 * what discovery adds: only discovered models it names are offered, and
 * discovery otherwise only supplies application profile names and bases.
 */
export function bedrockRegistryProviders(settings: Settings): InternalRegistryProvider[] {
  const region = settings.bedrockRegion;
  if (!region) return [];
  const endpoint = (
    settings.bedrockEndpointUrl ?? `https://bedrock-runtime.${region}.amazonaws.com`
  ).replace(/\/+$/u, "");
  const names = new Map<string, string | undefined>();
  const configuredBases = new Map<string, string>();
  for (const entry of splitCsv(settings.bedrockModels ?? "")) {
    const [rawId, base] = entry.split("=", 2).map((part) => part.trim());
    const id = rawId!.startsWith(BEDROCK_MODEL_ID_PREFIX)
      ? rawId!.slice(BEDROCK_MODEL_ID_PREFIX.length)
      : rawId!;
    if (base) configuredBases.set(id, base);
    names.set(id, undefined);
  }
  setBedrockConfiguredApplicationProfiles(configuredBases);
  const allowed = splitCsv(settings.openaiAllowedModels);
  const allowedBedrock = new Set(
    [settings.openaiModel, ...allowed].filter((id) => id.startsWith(BEDROCK_MODEL_ID_PREFIX)),
  );
  const discoveryBounded = allowed.some((id) => id.startsWith(BEDROCK_MODEL_ID_PREFIX));
  for (const model of bedrockDiscoveredModels()) {
    if (
      discoveryBounded &&
      !names.has(model.upstreamModelId) &&
      !allowedBedrock.has(bedrockProductModelId(model.upstreamModelId))
    )
      continue;
    if (!names.get(model.upstreamModelId)) names.set(model.upstreamModelId, model.name);
  }
  // A default or allowed `bedrock/<profile id>` model works without listing it.
  for (const id of allowedBedrock) {
    const upstream = id.startsWith(BEDROCK_MODEL_ID_PREFIX)
      ? id.slice(BEDROCK_MODEL_ID_PREFIX.length)
      : "";
    if (upstream && !upstream.includes("/") && !names.has(upstream)) names.set(upstream, undefined);
  }
  const models: RegistryProvider["models"] = [];
  const chatModels: RegistryProvider["models"] = [];
  for (const [upstreamModelId, name] of names) {
    const chat = bedrockChatModelProfile(upstreamModelId);
    if (chat) {
      const geo = bedrockProfileGeo(upstreamModelId);
      const pricing = bedrockModelPricing(upstreamModelId);
      const residency = bedrockModelResidency(upstreamModelId, region);
      chatModels.push({
        ...bedrockChatModelDefinition(settings, chat),
        id: bedrockProductModelId(upstreamModelId),
        upstreamModelId,
        label: `${chat.label} (${geo ? (BEDROCK_GEO_LABELS[geo] ?? geo) : "Global"})`,
        ...(pricing ? { pricing } : {}),
        ...(residency ? { residency } : {}),
      });
      continue;
    }
    const base = bedrockClaudeBaseModelId(upstreamModelId);
    // Claude runs on the Messages route. An application profile is offered
    // once its base model is known, so it is priced and placed.
    if (base === undefined) continue;
    const scope = bedrockRouteScope(upstreamModelId);
    // `claude-opus-4-6` → "Claude Opus 4.6"; a trailing date is left out.
    const baseLabel = base
      ? base
          .replace(/-\d{8}$/u, "")
          .replace(/^claude-([a-z]+)-(\d+)(?:-(\d+))?$/u, (_, family: string, major, minor) =>
            [
              "Claude",
              family[0]!.toUpperCase() + family.slice(1),
              minor ? `${major}.${minor}` : major,
            ].join(" "),
          )
      : "Claude";
    const geo = bedrockProfileGeo(upstreamModelId);
    const label =
      scope === "application"
        ? name
          ? `${name} (${baseLabel})`
          : `${baseLabel} (application profile)`
        : scope === "global"
          ? `${baseLabel} (Global)`
          : scope === "geo"
            ? `${baseLabel} (${(geo && BEDROCK_GEO_LABELS[geo]) ?? geo})`
            : `${baseLabel} (${region})`;
    const pricing = bedrockModelPricing(upstreamModelId, configuredModelDefinitions(settings));
    const residency = bedrockModelResidency(upstreamModelId, region);
    models.push({
      ...nativeClaudeModelDefinition(settings, {
        id: bedrockProductModelId(upstreamModelId),
        upstreamModelId,
        label,
        // Anthropic's server-side web search is not available on Bedrock;
        // Opengeni's own web search tool still is.
        hostedWebSearch: false,
      }),
      ...(pricing ? { pricing } : {}),
      ...(residency ? { residency } : {}),
    });
  }
  const bedrock = {
    region,
    ...(settings.bedrockAttributionRoleArn
      ? { attributionRoleArn: settings.bedrockAttributionRoleArn }
      : {}),
  };
  const providers: InternalRegistryProvider[] = [];
  if (models.length)
    providers.push({
      id: BEDROCK_PROVIDER_ID,
      label: "Amazon Bedrock",
      kind: "api-key",
      api: "anthropic-messages",
      wireProfile: "openai",
      baseUrl: `${endpoint}/anthropic/v1`,
      anthropic: {
        auth: "api-key",
        cacheTtl: "5m",
        maxOutputTokens: 128000,
        streamIdleTimeoutMs: 600000,
      },
      bedrock,
      models,
    } as InternalRegistryProvider);
  // The other reviewed models: the same signing and identity, Chat Completions.
  if (chatModels.length)
    providers.push({
      id: BEDROCK_CHAT_PROVIDER_ID,
      label: "Amazon Bedrock",
      kind: "api-key",
      api: "chat",
      wireProfile: "openai",
      baseUrl: `${endpoint}/openai/v1`,
      bedrock,
      models: chatModels,
    } as InternalRegistryProvider);
  return providers;
}

/** A Bedrock Chat Completions model: limits, reasoning and caching from its model card. */
function bedrockChatModelDefinition(
  settings: Settings,
  profile: NonNullable<ReturnType<typeof bedrockChatModelProfile>>,
): Omit<RegistryProvider["models"][number], "id" | "upstreamModelId" | "label"> {
  const reasoning = profile.efforts.length > 0;
  return {
    contextWindowTokens: profile.contextWindowTokens,
    effectiveContextWindowTokens: profile.contextWindowTokens - profile.maxOutputTokens,
    autoCompactTokenLimit:
      profile.contextWindowTokens >= 1_000_000
        ? 800_000
        : Math.min(150_000, profile.contextWindowTokens - profile.maxOutputTokens - 18_000),
    reasoningEffort: reasoning,
    hostedWebSearch: false,
    toolOutputTruncationTokens: settings.modelToolOutputTruncationTokens,
    capabilities: ModelCapabilitiesV1Schema.parse({
      reasoning: {
        upstream: reasoning ? "supported" : "unknown",
        runnable: reasoning,
        efforts: [...profile.efforts],
        defaultEffort: profile.defaultEffort,
        required: profile.reasoningRequired,
      },
      functionCalling: { upstream: "supported", runnable: true },
      structuredOutput: {
        upstream: profile.structuredOutput ? "supported" : "unknown",
        runnable: profile.structuredOutput,
      },
      hostedTools: {
        webSearch: { upstream: "unsupported", runnable: false },
        xSearch: { upstream: "unsupported", runnable: false },
        codeExecution: { upstream: "unsupported", runnable: false },
        imageGeneration: { upstream: "unsupported", runnable: false },
      },
      inputModalities: ["text"],
      inputFileMediaTypes: [],
      outputModalities: ["text"],
      transports: {
        sse: { upstream: "supported", runnable: true },
        responsesWebSocket: { upstream: "unsupported", runnable: false },
        realtimeAudio: { upstream: "unsupported", runnable: false },
      },
      // Opengeni marks the stable prefix with explicit cache breakpoints.
      promptCaching: {
        upstream: "supported",
        runnable: true,
        mode: "automatic",
      },
      latencyModes: [{ id: "standard", upstream: "supported", runnable: true }],
    }),
  };
}
