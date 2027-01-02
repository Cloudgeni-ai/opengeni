import { CODEX_PROVIDER_ID } from "@opengeni/codex/constants";
import type { TurnExecutionPolicyV1 } from "@opengeni/contracts";
import { createHash } from "node:crypto";
import type { ModelPricingScheduleV1 } from "../billing/pricing-schemas";
import { defaultModelPricing } from "../billing/reviewed-pricing";
import type { Settings } from "../settings/schema";
import {
  GPT63_ASTRA_SLUG,
  builtinProviderId,
  ultrafastLatencyModeForModel,
  uncappedBuiltinContextLimits,
  usesAstraContextCap,
} from "./builtin-models";
import { canonicalJson } from "./canonical-json";
import type { CapabilityStateV1 } from "./capabilities";
import { claudeProfileDigestInput } from "./claude-models";
import type { ConfiguredModel, ResolvedModelProvider } from "./configured-model";
import { resolvedExecutionLimits } from "./context-limits";
import { CURSOR_CONTEXT_TOKENS } from "./cursor-subscription-ids";
import { residencyIsDeclared } from "./residency";

function staticRequestMetadataForDigest(provider: ResolvedModelProvider): {
  anthropic?: ResolvedModelProvider["anthropic"];
  headers: Array<{
    name: string;
    classification: "public" | "secret";
    value?: string;
  }>;
  query: Array<{
    name: string;
    classification: "public" | "secret";
    value?: string;
  }>;
} {
  const publicHeaders = new Set(provider.publicDefaultHeaderNames ?? []);
  const publicQuery = new Set(provider.publicDefaultQueryNames ?? []);
  return {
    ...(provider.anthropic
      ? {
          // An organization's several API keys are credential material like
          // its single key: which keys it holds, and which still have
          // credits, change while its turns run.
          anthropic: (({
            identity: _identity,
            credentialBinding: _binding,
            apiKeys: _apiKeys,
            ...options
          }) => options)(provider.anthropic),
        }
      : {}),
    headers: Object.entries(provider.defaultHeaders ?? {})
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) =>
        publicHeaders.has(name)
          ? { name, classification: "public" as const, value }
          : { name, classification: "secret" as const },
      ),
    query: Object.entries(provider.defaultQuery ?? {})
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, value]) =>
        publicQuery.has(name)
          ? { name, classification: "public" as const, value }
          : { name, classification: "secret" as const },
      ),
  };
}

/**
 * The schedule a model's digest hashes. A changed built-in list price changes
 * what later usage costs, not what an accepted turn runs, so the digest keeps
 * the schedule it was first published with. Otherwise old and new processes
 * would refuse each other's accepted turns during a rollout or rollback. Only
 * the built-in schedule itself (the same object) is restated; an operator's
 * own price is hashed as declared, whatever its numbers.
 */
function definitionPricing(pricing: ModelPricingScheduleV1): ModelPricingScheduleV1 {
  return pricing === defaultModelPricing["gpt-5.6-sol"] ? GPT56_SOL_DEFINITION_PRICING : pricing;
}

/** GPT-5.6 Sol's built-in schedule until 2026-12-28. Never change it. */
const GPT56_SOL_DEFINITION_PRICING: ModelPricingScheduleV1 = Object.freeze({
  default: {
    inputMicrosPerMillionTokens: 4_000_000,
    cachedInputMicrosPerMillionTokens: 400_000,
    cacheWriteMicrosPerMillionTokens: 5_000_000,
    outputMicrosPerMillionTokens: 20_000_000,
    marginBps: 500,
  },
  inputTokenTiers: [
    {
      minimumInputTokens: 272_001,
      pricing: {
        inputMicrosPerMillionTokens: 8_000_000,
        cachedInputMicrosPerMillionTokens: 800_000,
        cacheWriteMicrosPerMillionTokens: 10_000_000,
        outputMicrosPerMillionTokens: 30_000_000,
        marginBps: 500,
      },
    },
  ],
});

export function definitionVersionFor(
  model: Omit<ConfiguredModel, "definitionVersion">,
  provider: ResolvedModelProvider,
  options: {
    includeWireProfile?: boolean;
    includeAutoCompactTokenLimit?: boolean;
  } = {},
): string {
  const requestMetadata = staticRequestMetadataForDigest(provider);
  const includeWireProfile = options.includeWireProfile ?? true;
  // The automatic-compaction trigger is a context-management default, not
  // executable identity: workspace and organization compaction preferences
  // already replace it live on every attempt of an accepted turn. Freezing
  // it made a changed default strand every in-flight turn of that model.
  // Only the pre-exclusion compatibility digests below still include it.
  const { autoCompactTokenLimit, ...executableLimits } = model.executionLimits;
  const executionLimits = {
    ...executableLimits,
    ...(options.includeAutoCompactTokenLimit ? { autoCompactTokenLimit } : {}),
    // Every Cursor model was first published with one window. The larger ones
    // change when a chat is summarized, not what an accepted turn runs, so the
    // digest keeps the first one: old and new processes would otherwise refuse
    // each other's accepted turns during a rollout or rollback.
    ...(provider.kind === "cursor-subscription" &&
    executableLimits.contextWindowTokens !== CURSOR_CONTEXT_TOKENS
      ? { contextWindowTokens: CURSOR_CONTEXT_TOKENS, effectiveContextWindowTokens: null }
      : {}),
  };
  const digestInput = canonicalJson({
    schemaVersion: model.schemaVersion,
    id: model.id,
    providerId: model.providerId,
    deployment: model.deployment,
    provider: {
      adapterKind: provider.kind,
      wireApi: provider.api,
      ...(includeWireProfile ? { wireProfile: provider.wireProfile } : {}),
      baseUrl: provider.baseUrl ?? null,
      defaultHeaders: requestMetadata.headers,
      defaultQuery: requestMetadata.query,
      ...(requestMetadata.anthropic ? { anthropic: requestMetadata.anthropic } : {}),
    },
    credentialSource: model.credentialSource,
    billing: model.billing,
    executionLimits,
    capabilities: model.capabilities,
    // Workspace-facing free/credits classification is a separate live
    // deployment policy. Operators must drain/fence accepted turns before
    // changing it; it is intentionally not a second executable-definition
    // freeze inside TurnExecutionPolicyV1.
    ...(model.requestPolicy ? { requestPolicy: model.requestPolicy } : {}),
    ...(model.hostedWebSearchContextSize === undefined
      ? {}
      : { hostedWebSearchContextSize: model.hostedWebSearchContextSize }),
    pricing: model.pricing ? definitionPricing(model.pricing) : null,
    // A live Claude profile is executable identity: it changes the request.
    // Only a model a live definition names carries one, so every compiled
    // model keeps its digest. Its compaction trigger stays outside, like the
    // model's own `autoCompactTokenLimit` above.
    ...(model.claudeProfile
      ? { claudeProfile: claudeProfileDigestInput(model.claudeProfile) }
      : {}),
    // Where an operator declares a route processes data is executable
    // identity: moving it fails accepted turns instead of silently moving them.
    // Only what moves processing is hashed, so re-verifying evidence keeps the
    // digest. Built-in rules and unknown records carry no operator claim and
    // stay out, so existing digests are unchanged. Enforcement still checks the
    // live record on every call rather than relying on this digest.
    ...(residencyIsDeclared(model.residency)
      ? {
          residency: {
            geography: model.residency.geography,
            deploymentType: model.residency.deploymentType,
            regions: model.residency.regions,
          },
        }
      : {}),
  });
  return `sha256:${createHash("sha256")
    .update("opengeni:model-definition:v1\n", "utf8")
    .update(digestInput, "utf8")
    .digest("hex")}`;
}

/**
 * The digest a turn accepted before the compaction trigger left the
 * definition carries. It reproduces only the current trigger value, so an
 * accepted turn stays runnable across the release that drops the field, and
 * every other executable field must still match exactly.
 */
function legacyFrozenAutoCompactDefinitionVersionFor(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
): string {
  const { definitionVersion: _definitionVersion, ...modelWithoutVersion } = model;
  return definitionVersionFor(modelWithoutVersion, provider, {
    includeAutoCompactTokenLimit: true,
  });
}

function legacyImplicitOpenAiDefinitionVersionFor(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
): string | null {
  if (provider.wireProfile !== "openai") return null;
  const { definitionVersion: _definitionVersion, ...modelWithoutVersion } = model;
  return definitionVersionFor(modelWithoutVersion, provider, {
    includeWireProfile: false,
    includeAutoCompactTokenLimit: true,
  });
}

function legacyCodexAstraImplicitCachingDefinitionVersionFor(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
): string | null {
  // The GPT-6 rollout only made the already-implicit Codex cache discoverable.
  // Bound this compatibility to that product/transport and exact declaration;
  // never normalize explicit caching, another capability, or another model.
  if (
    model.id !== "codex/gpt-6-astra" ||
    model.upstreamModelId !== "gpt-6-astra" ||
    provider.id !== CODEX_PROVIDER_ID ||
    provider.kind !== "codex-subscription" ||
    provider.api !== "responses" ||
    provider.wireProfile !== "openai" ||
    canonicalJson(model.capabilities.promptCaching) !==
      canonicalJson({ upstream: "supported", runnable: true, mode: "implicit" })
  ) {
    return null;
  }
  const { definitionVersion: _definitionVersion, ...modelWithoutVersion } = model;
  const { promptCaching: _promptCaching, ...capabilities } = model.capabilities;
  // Recompute, rather than allowlisting an incident hash: all other current
  // fields must still reproduce the accepted digest. Do not compose this with
  // the older wire-profile compatibility or rewrite the accepted policy.
  // Ultrafast was declared later; that historical declaration never had it.
  return definitionVersionFor(
    {
      ...modelWithoutVersion,
      capabilities: {
        ...capabilities,
        latencyModes: capabilities.latencyModes.filter((mode) => mode.id !== "ultrafast"),
      },
    },
    provider,
    { includeAutoCompactTokenLimit: true },
  );
}

function matchesAdditiveCapabilityDefinitionVersion(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
  policy: TurnExecutionPolicyV1,
): boolean {
  const { definitionVersion: _definitionVersion, ...modelWithoutVersion } = model;
  const { latencyModes, inputModalities } = model.capabilities;
  // V1 has four unique latency ids and three unique input modalities:
  // at most 15 * 7 subset digests retaining the frozen mode. Reconstruct an
  // exact historical declaration; never ignore the digest or alter existing
  // mode support, runnable state, billing multiplier, or request-tier routing.
  // Every other executable field remains in the digest. Do not compose this
  // with the pre-wire-profile or implicit-caching migration exceptions.
  for (let latencyMask = 1; latencyMask < 1 << latencyModes.length; latencyMask += 1) {
    const retainedModes = latencyModes.filter((_mode, index) => latencyMask & (1 << index));
    if (!retainedModes.some((mode) => mode.id === policy.latencyMode && mode.runnable)) {
      continue;
    }
    for (let inputMask = 1; inputMask < 1 << inputModalities.length; inputMask += 1) {
      const retainedInputs = inputModalities.filter((_modality, index) => inputMask & (1 << index));
      if (
        retainedModes.length === latencyModes.length &&
        retainedInputs.length === inputModalities.length
      ) {
        continue;
      }
      const capabilities = {
        ...model.capabilities,
        latencyModes: retainedModes,
        inputModalities: retainedInputs,
      };
      if (
        matchesCurrentOrPreCompactionExclusionDigest(
          policy,
          { ...modelWithoutVersion, capabilities },
          provider,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * The model as accepted before runnable structured output was declared, or
 * null when it is not declared. Agent turns never request structured output
 * (only stateless single calls do), so enabling it from the exact unknown/off
 * declaration cannot change an accepted turn's execution. Every definition
 * compatibility check also runs against this one historical declaration;
 * every other field still has to reproduce the frozen digest.
 */
function structuredOutputPreEnablementModel(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
): ConfiguredModel | null {
  if (!model.capabilities.structuredOutput.runnable) return null;
  const { definitionVersion: _definitionVersion, ...modelWithoutVersion } = model;
  const historical = {
    ...modelWithoutVersion,
    capabilities: {
      ...model.capabilities,
      structuredOutput: { upstream: "unknown" as const, runnable: false },
    },
  };
  return {
    ...historical,
    definitionVersion: definitionVersionFor(historical, provider),
  };
}

/** Whether a frozen digest matches this model definition or one tolerated historical form of it. */
export function acceptedDefinitionVersionMatches(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
  policy: TurnExecutionPolicyV1,
): boolean {
  if (matchesDefinitionForm(model, provider, policy)) return true;
  const historical = structuredOutputPreEnablementModel(model, provider);
  return historical !== null && matchesDefinitionForm(historical, provider, policy);
}

function matchesDefinitionForm(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
  policy: TurnExecutionPolicyV1,
): boolean {
  return (
    policy.definitionVersion === model.definitionVersion ||
    policy.definitionVersion === legacyFrozenAutoCompactDefinitionVersionFor(model, provider) ||
    policy.definitionVersion === legacyImplicitOpenAiDefinitionVersionFor(model, provider) ||
    policy.definitionVersion ===
      legacyCodexAstraImplicitCachingDefinitionVersionFor(model, provider) ||
    matchesAdditiveCapabilityDefinitionVersion(model, provider, policy) ||
    matchesWebSearchEnablementDefinitionVersion(model, provider, policy) ||
    matchesBuiltinUltrafastRetractionDefinitionVersion(model, provider, policy)
  );
}

/** Reproduce the previous default for digest checks only. The larger inline
 * budget cannot change tool results already bounded and persisted by the old
 * worker. Keep the live limit for new results and require all other fields to
 * match a definition that the previous worker would have accepted. */
export function preLosslessToolOutputDefinition(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
): ConfiguredModel | null {
  // Pin both rollout values; a future default is a separate decision.
  if (model.executionLimits?.toolOutputTruncationTokens !== 25_000) {
    return null;
  }
  const historical = {
    ...model,
    executionLimits: {
      ...model.executionLimits,
      toolOutputTruncationTokens: 10_000,
    },
  };
  return {
    ...historical,
    definitionVersion: definitionVersionFor(historical, provider),
  };
}

/**
 * Only the exact pre-cap Astra digest can resume with the new limits, in the
 * current declaration or in one that lacked capabilities added since (an
 * input modality or latency mode, exactly as matchesAdditiveCapabilityDefinitionVersion
 * reconstructs them), so a capability added after the cap keeps such a turn
 * runnable as it does a capped one.
 */
export function matchesUncappedAstraDefinition(
  settings: Settings,
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
  policy: TurnExecutionPolicyV1,
): boolean {
  if (
    !provider.builtin ||
    provider.id !== builtinProviderId(settings) ||
    model.id !== model.upstreamModelId ||
    !usesAstraContextCap(settings, model.id)
  ) {
    return false;
  }
  const executionLimits = resolvedExecutionLimits(settings, {
    ...uncappedBuiltinContextLimits(settings, model.id),
    toolOutputTruncationTokens: model.executionLimits.toolOutputTruncationTokens ?? undefined,
  });
  const uncapped = { ...model, executionLimits };
  return (
    policy.definitionVersion === definitionVersionFor(uncapped, provider) ||
    matchesAdditiveCapabilityDefinitionVersion(uncapped, provider, policy)
  );
}

/**
 * Built-in models on Azure OpenAI or another base URL declared Ultrafast until
 * it was limited to the direct OpenAI API. A non-Ultrafast turn accepted under
 * that one declaration (the current one plus the Ultrafast mode) keeps
 * running; an Ultrafast turn stays refused, since that route cannot serve it.
 */
function matchesBuiltinUltrafastRetractionDefinitionVersion(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
  policy: TurnExecutionPolicyV1,
): boolean {
  if (!provider.builtin || policy.latencyMode === "ultrafast") return false;
  if (model.capabilities.latencyModes.some((mode) => mode.id === "ultrafast")) return false;
  const ultrafast = ultrafastLatencyModeForModel(model.id);
  if (!ultrafast) return false;
  const { definitionVersion: _definitionVersion, ...modelWithoutVersion } = model;
  return matchesCurrentOrPreCompactionExclusionDigest(
    policy,
    {
      ...modelWithoutVersion,
      // Ultrafast was the last declared mode, after Standard and Fast.
      capabilities: {
        ...model.capabilities,
        latencyModes: [...model.capabilities.latencyModes, ultrafast],
      },
    },
    provider,
  );
}

/**
 * Operator-change compatibility (an added capability or enabled web search)
 * also applies to a turn accepted before the compaction trigger left the
 * digest. This is the same single historical declaration in either digest
 * form, never an additional tolerated change.
 */
function matchesCurrentOrPreCompactionExclusionDigest(
  policy: TurnExecutionPolicyV1,
  model: Omit<ConfiguredModel, "definitionVersion">,
  provider: ResolvedModelProvider,
): boolean {
  return (
    policy.definitionVersion === definitionVersionFor(model, provider) ||
    policy.definitionVersion ===
      definitionVersionFor(model, provider, {
        includeAutoCompactTokenLimit: true,
      })
  );
}

/** The one pre-enablement hosted web-search declaration an operator may upgrade from. */
function webSearchPreEnablementState(): CapabilityStateV1 {
  return { upstream: "unknown", runnable: false };
}

function matchesWebSearchEnablementDefinitionVersion(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
  policy: TurnExecutionPolicyV1,
): boolean {
  // An operator turning on hosted web search for an existing model changes
  // only capabilities.hostedTools.webSearch from the exact unknown/off
  // declaration to a runnable one. Reconstruct that single historical
  // declaration and require every other current field to reproduce the frozen
  // digest; never ignore the digest. Turning web search off, or changing any
  // other capability, still fails closed. Do not compose this with the
  // latency/input-modality subsets or the wire-profile, implicit-caching, or
  // Claude-accounting migration exceptions.
  if (!model.capabilities.hostedTools.webSearch.runnable) return false;
  const { definitionVersion: _definitionVersion, ...modelWithoutVersion } = model;
  const capabilities = {
    ...model.capabilities,
    hostedTools: {
      ...model.capabilities.hostedTools,
      webSearch: webSearchPreEnablementState(),
    },
  };
  return matchesCurrentOrPreCompactionExclusionDigest(
    policy,
    { ...modelWithoutVersion, capabilities },
    provider,
  );
}

/**
 * The executable model an accepted turn runs: the current definition, except
 * that a turn frozen before hosted web search or subscription recording audio
 * was enabled keeps its frozen tool set on every recovery attempt. Only the
 * next accepted logical turn resolves the new tool. Call only with a policy that
 * already passed assertTurnExecutionPolicyMatchesConfigV1.
 */
export function configuredModelForAcceptedTurnExecutionPolicy(
  model: ConfiguredModel,
  provider: ResolvedModelProvider,
  policy: TurnExecutionPolicyV1,
): ConfiguredModel {
  if (policy.definitionVersion === model.definitionVersion) return model;
  // Audio enables a tool, not just a new input format. A worker recovering
  // a pre-upgrade Codex turn must not emit clips an older worker would omit.
  if (
    provider.kind === "codex-subscription" &&
    model.upstreamModelId === GPT63_ASTRA_SLUG &&
    model.capabilities?.inputModalities?.includes("audio")
  ) {
    const capabilities = {
      ...model.capabilities,
      inputModalities: model.capabilities.inputModalities.filter((input) => input !== "audio"),
    };
    // Reuse admission's historical forms: an older turn may also predate
    // Fast, structured output or the larger inline tool-output limit.
    const withoutAudio = {
      ...model,
      capabilities,
      definitionVersion: definitionVersionFor({ ...model, capabilities }, provider),
    };
    const matches = (candidate: ConfiguredModel | null) =>
      candidate !== null && acceptedDefinitionVersionMatches(candidate, provider, policy);
    if (matches(withoutAudio) || matches(preLosslessToolOutputDefinition(withoutAudio, provider))) {
      return { ...withoutAudio, definitionVersion: policy.definitionVersion };
    }
  }
  if (model.capabilities?.hostedTools?.webSearch?.runnable !== true) return model;
  if (!matchesWebSearchEnablementDefinitionVersion(model, provider, policy)) {
    const historical = preLosslessToolOutputDefinition(model, provider);
    if (!historical || !matchesWebSearchEnablementDefinitionVersion(historical, provider, policy)) {
      return model;
    }
  }
  return {
    ...model,
    capabilities: {
      ...model.capabilities,
      hostedTools: {
        ...model.capabilities.hostedTools,
        webSearch: webSearchPreEnablementState(),
      },
    },
    hostedWebSearch: false,
    definitionVersion: policy.definitionVersion,
  };
}
