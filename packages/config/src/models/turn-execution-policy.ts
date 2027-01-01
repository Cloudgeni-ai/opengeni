import { ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX } from "@opengeni/antigravity-subscription/constants";
import { CODEX_MODEL_ID_PREFIX, CODEX_PROVIDER_ID } from "@opengeni/codex/constants";
import {
  LatencyMode,
  type TurnExecutionLatencyModeSourceV1,
  type TurnExecutionModelSourceV1,
  TurnExecutionPolicyV1,
  type TurnExecutionReasoningSourceV1,
  TurnServingPolicyV1,
} from "@opengeni/contracts";
import {
  LEGACY_ORGANIZATION_CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  LEGACY_WORKSPACE_CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  isClaudeSubscriptionModelId,
  isClaudeSubscriptionProviderId,
  sameModelId,
} from "@opengeni/contracts/claude-subscription-model-ids";
import { XAI_SUBSCRIPTION_MODEL_ID_PREFIX } from "@opengeni/xai-subscription";
import { memoizedSettingsJson } from "../settings/json-cache";
import type { Settings } from "../settings/schema";
import { canonicalJson } from "./canonical-json";
import type { ConfiguredModel, ResolvedModelProvider } from "./configured-model";
import {
  canonicalizeConfiguredModelId,
  isModelAvailableForNewSelection,
  resolveModelProvider,
} from "./configured-models";
import {
  configuredProviders,
  parseCodexCatalogModels,
  cursorSubscriptionOffersModel,
  withAntigravitySubscriptionCatalogProvider,
  withCursorSubscriptionCatalogProvider,
  withCodexCatalogProvider,
  withXaiSubscriptionCatalogProvider,
} from "./configured-providers";
import {
  acceptedDefinitionVersionMatches,
  configuredModelForAcceptedTurnExecutionPolicy,
  definitionVersionFor,
  matchesUncappedAstraDefinition,
  preLosslessToolOutputDefinition,
} from "./definition-versions";
import { UnsupportedLatencyModeError } from "./latency-modes";
import {
  withOrganizationGatewayCatalogProvider,
  withOrganizationOpenRouterCatalogProvider,
} from "./organization-providers";
import {
  ORGANIZATION_GATEWAY_MODEL_ID_PREFIX,
  ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX,
  ORGANIZATION_OPPER_MODEL_ID_PREFIX,
  WORKSPACE_GATEWAY_MODEL_ID_PREFIX,
  WORKSPACE_OPENROUTER_MODEL_ID_PREFIX,
  WORKSPACE_OPPER_MODEL_ID_PREFIX,
} from "./provider-ids";
import type { RegistryProviderKind } from "./provider-kinds";
import { parseModelProvidersJson } from "./provider-registry-parsing";
import {
  withOrganizationOpperCatalogProvider,
  withWorkspaceGatewayCatalogProvider,
  withWorkspaceOpenRouterCatalogProvider,
  withWorkspaceOpperCatalogProvider,
} from "./workspace-providers";

export function runnableLatencyModesForModel(settings: Settings, modelId: string): LatencyMode[] {
  const resolved = resolveModelProvider(
    settingsForTurnExecutionPolicy(settings, modelId),
    canonicalizeConfiguredModelId(settings, modelId),
  );
  if (!resolved) {
    return ["standard"];
  }
  return resolved.model.capabilities.latencyModes
    .filter((mode) => mode.runnable)
    .map((mode) => LatencyMode.parse(mode.id));
}

function assertLatencyModeRunnable(
  settings: Settings,
  modelId: string,
  latencyMode: LatencyMode,
): void {
  const runnable = runnableLatencyModesForModel(settings, modelId);
  if (!runnable.includes(latencyMode)) {
    throw new UnsupportedLatencyModeError(modelId, latencyMode, runnable);
  }
}

/** Called only with the durable policy installed for a claimed accepted attempt. */
export function settingsForAcceptedSubscriptionTurn(
  settings: Settings,
  policy: TurnExecutionPolicyV1,
  expected: {
    modelId: string;
    reasoningEffort: Settings["openaiReasoningEffort"];
    latencyMode?: LatencyMode;
  },
): Settings {
  const parsed = TurnExecutionPolicyV1.parse(policy);
  if (!parsed.productModelId.startsWith(CODEX_MODEL_ID_PREFIX)) return settings;
  if (!settings.codexSubscriptionEnabled) throw new Error("Codex subscription is disabled");
  const models =
    settings.resolvedCodexModelsJson === undefined
      ? []
      : memoizedSettingsJson(parseCodexCatalogModels, settings.resolvedCodexModelsJson);
  const retained = models.find((model) => model.id === parsed.productModelId && model.retired);
  if (!retained) {
    assertTurnExecutionPolicyMatchesConfigV1(settings, parsed, expected);
    return settings;
  }
  const { retired: _retired, ...model } = retained;
  // Use the existing fixed broker transport. Only this exact definition is added;
  // selection metadata remains retired in the original catalog JSON.
  const withoutCodex = {
    ...settings,
    modelProvidersJson: JSON.stringify(
      parseModelProvidersJson(settings.modelProvidersJson).filter(
        (provider) => provider.id !== CODEX_PROVIDER_ID,
      ),
    ),
  };
  const providerSettings = withCodexCatalogProvider({
    ...withoutCodex,
    resolvedCodexModelsJson: JSON.stringify([model]),
  });
  const retainedProvider = parseModelProvidersJson(providerSettings.modelProvidersJson).find(
    (provider) => provider.id === CODEX_PROVIDER_ID,
  )!;
  const providers = parseModelProvidersJson(settings.modelProvidersJson);
  const current = providers.find((provider) => provider.id === CODEX_PROVIDER_ID);
  const restored = {
    ...settings,
    modelProvidersJson: JSON.stringify([
      ...providers.filter((provider) => provider.id !== CODEX_PROVIDER_ID),
      {
        ...retainedProvider,
        models: [
          ...(current?.models ?? []).filter((candidate) => candidate.id !== model.id),
          model,
        ],
      },
    ]),
  };
  assertTurnExecutionPolicyMatchesConfigV1(restored, parsed, expected);
  return restored;
}

export type ResolveTurnExecutionPolicyV1Input = {
  /** Effective persisted turn model. Aliases are accepted and canonicalized. */
  modelId: string;
  /** Exact caller-supplied input before canonicalization, only for explicit switches. */
  requestedModelId: string | null;
  modelSource: TurnExecutionModelSourceV1;
  reasoningEffort: Settings["openaiReasoningEffort"];
  reasoningSource: TurnExecutionReasoningSourceV1;
  latencyMode?: LatencyMode;
  latencyModeSource?: TurnExecutionLatencyModeSourceV1;
};

export function settingsForTurnExecutionPolicy(settings: Settings, modelId: string): Settings {
  if (
    settings.antigravitySubscriptionEnabled &&
    modelId.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX)
  ) {
    return configuredProviders(settings).some(
      (provider) => provider.kind === "antigravity-subscription",
    )
      ? settings
      : withAntigravitySubscriptionCatalogProvider(settings);
  }
  if (cursorSubscriptionOffersModel(settings, modelId)) {
    return withCursorSubscriptionCatalogProvider(settings, [modelId]);
  }
  if (settings.codexSubscriptionEnabled && modelId.startsWith(CODEX_MODEL_ID_PREFIX)) {
    return withCodexCatalogProvider(settings);
  }
  if (
    settings.supergrokSubscriptionEnabled &&
    modelId.startsWith(XAI_SUBSCRIPTION_MODEL_ID_PREFIX)
  ) {
    return withXaiSubscriptionCatalogProvider(settings);
  }
  if (modelId.startsWith(WORKSPACE_GATEWAY_MODEL_ID_PREFIX)) {
    // API/worker workspace boundaries may already have overlaid durable custom
    // rows and, at execution time, the decrypted workspace key. Re-applying an
    // empty static overlay would silently discard both. Only synthesize the
    // curated fallback when this exact model is not already executable.
    if (resolveModelProvider(settings, modelId)) {
      return settings;
    }
    return withWorkspaceGatewayCatalogProvider(settings);
  }
  if (modelId.startsWith(WORKSPACE_OPENROUTER_MODEL_ID_PREFIX)) {
    if (resolveModelProvider(settings, modelId)) {
      return settings;
    }
    return withWorkspaceOpenRouterCatalogProvider(settings);
  }
  if (modelId.startsWith(ORGANIZATION_GATEWAY_MODEL_ID_PREFIX)) {
    return resolveModelProvider(settings, modelId)
      ? settings
      : withOrganizationGatewayCatalogProvider(settings);
  }
  if (modelId.startsWith(ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX)) {
    return resolveModelProvider(settings, modelId)
      ? settings
      : withOrganizationOpenRouterCatalogProvider(settings);
  }
  if (modelId.startsWith(WORKSPACE_OPPER_MODEL_ID_PREFIX)) {
    return resolveModelProvider(settings, modelId)
      ? settings
      : withWorkspaceOpperCatalogProvider(settings);
  }
  if (modelId.startsWith(ORGANIZATION_OPPER_MODEL_ID_PREFIX)) {
    return resolveModelProvider(settings, modelId)
      ? settings
      : withOrganizationOpperCatalogProvider(settings);
  }
  // Organization OpenAI and Azure OpenAI have no secret-free fallback: each
  // provider exists only with the organization's own curated models, which
  // the workspace boundary overlays. Without them the model stays unresolved.
  return settings;
}

/**
 * Resolve the static catalog identity used by an accepted turn. Subscription
 * overlays contain no account or bearer and do not prove connection readiness;
 * callers must keep their live credential/readiness gate authoritative.
 */
export function resolveModelProviderForTurn(
  settings: Settings,
  modelId: string,
): ReturnType<typeof resolveModelProvider> {
  const catalogSettings = settingsForTurnExecutionPolicy(settings, modelId);
  return resolveModelProvider(
    catalogSettings,
    canonicalizeConfiguredModelId(catalogSettings, modelId),
  );
}

/**
 * True for a provider whose requests carry only the reasoning its model
 * declares: a workspace's or organization's own OpenAI-compatible endpoint, and
 * Bedrock's Chat Completions route. An effort such a model does not offer is
 * fitted when the request is built instead of failing.
 */
export function providerSendsDeclaredReasoning(
  provider: Pick<ResolvedModelProvider, "kind" | "api" | "bedrock">,
): boolean {
  return (
    provider.kind === "direct-compatible-workspace" ||
    provider.kind === "direct-compatible-organization" ||
    (Boolean(provider.bedrock) && provider.api === "chat")
  );
}

/**
 * The requested model cannot start new work: it is retired from new selection
 * or absent from the configured catalog. Callers that own a durable refusal
 * (for example a scheduled occurrence) record it instead of failing blindly.
 * `code` is the stable `turn.failed` code for a turn refused this way; the
 * message text is unchanged, as clients still recognise it.
 */
export class TurnExecutionPolicyModelUnavailableError extends Error {
  readonly code = "model_unavailable";

  constructor(
    message: string,
    /** The refused model, for attribution only (never shown). */
    readonly modelId?: string,
  ) {
    super(message);
    this.name = "TurnExecutionPolicyModelUnavailableError";
  }
}

/**
 * Build a trusted, secret-safe execution policy from the normalized catalog.
 * The Codex overlay here contains static product/provider identity only; it
 * neither proves readiness nor chooses, decrypts, leases, or exposes an account.
 */
export function resolveTurnExecutionPolicyV1(
  settings: Settings,
  input: ResolveTurnExecutionPolicyV1Input,
): TurnExecutionPolicyV1 {
  const catalogSettings = settingsForTurnExecutionPolicy(settings, input.modelId);
  const productModelId = canonicalizeConfiguredModelId(catalogSettings, input.modelId);
  if (!isModelAvailableForNewSelection(catalogSettings, productModelId)) {
    throw new TurnExecutionPolicyModelUnavailableError(
      "Turn execution policy model is retired from new selection",
      input.modelId,
    );
  }
  const resolved = resolveModelProvider(catalogSettings, productModelId);
  if (!resolved) {
    throw new TurnExecutionPolicyModelUnavailableError(
      "Turn execution policy model is not present in the configured catalog",
      input.modelId,
    );
  }
  if (
    input.requestedModelId !== null &&
    canonicalizeConfiguredModelId(catalogSettings, input.requestedModelId) !== productModelId
  ) {
    throw new Error("Turn execution policy requested model does not canonicalize to its product");
  }
  const latencyMode = LatencyMode.parse(input.latencyMode ?? "standard");
  const latencyModeSource = input.latencyModeSource ?? "deployment";
  assertLatencyModeRunnable(catalogSettings, productModelId, latencyMode);
  return TurnExecutionPolicyV1.parse({
    schemaVersion: 1,
    productModelId,
    requestedModelId: input.requestedModelId,
    modelSource: input.modelSource,
    reasoningEffort: input.reasoningEffort,
    reasoningSource: input.reasoningSource,
    latencyMode,
    latencyModeSource,
    providerId: resolved.provider.id,
    upstreamModelId: resolved.model.upstreamModelId,
    wireApi: resolved.model.api,
    credentialSource: resolved.model.credentialSource,
    billing: resolved.model.billing,
    definitionVersion: resolved.model.definitionVersion,
  });
}

/** Explicit accepted execution identity matches, but its definition digest differs. */
export class TurnExecutionPolicyDefinitionMismatchError extends Error {
  readonly code = "turn_execution_policy_definition_mismatch";

  constructor() {
    super("Turn execution policy does not match the current provider definition");
    this.name = "TurnExecutionPolicyDefinitionMismatchError";
  }
}

/**
 * Parse-time validation lives in @opengeni/contracts; this verifier binds a
 * serving snapshot to its executable definition and mapped reasoning. This
 * does not activate placement or replace the immutable accepted-turn policy.
 */
export function assertTurnServingPolicyMatchesConfigV1(
  settings: Settings,
  revision: TurnServingPolicyV1,
  acceptedPolicy: TurnExecutionPolicyV1,
): ReturnType<typeof assertTurnExecutionPolicyMatchesConfigV1> {
  if (!settings.subscriptionCrossProviderFailoverEnabled)
    throw new Error("Subscription model failover is disabled");
  if (TurnExecutionPolicyV1.parse(acceptedPolicy).credentialRestriction !== undefined) {
    throw new Error("Restricted accepted policies cannot switch");
  }
  const { policy } = TurnServingPolicyV1.parse(revision);
  // Verify the SERVING definition and mapped level, never compare with the
  // accepted model or mutate that immutable admission/authority snapshot.
  try {
    return assertTurnExecutionPolicyMatchesConfigV1(settings, policy, {
      modelId: policy.productModelId,
      reasoningEffort: policy.reasoningEffort,
      latencyMode: policy.latencyMode,
    });
  } catch (error) {
    // A missing failover model is not the chat's model leaving the catalog:
    // keep it the plain error, not a `model_unavailable` refusal.
    if (error instanceof TurnExecutionPolicyModelUnavailableError) {
      throw new Error(error.message, { cause: error });
    }
    throw error;
  }
}

/** Bind an accepted snapshot to the current definition and exact turn row.
 * Non-additive executable drift fails before a provider or compaction call.
 */
export function assertTurnExecutionPolicyMatchesConfigV1(
  settings: Settings,
  policy: TurnExecutionPolicyV1,
  expected: {
    modelId: string;
    reasoningEffort: Settings["openaiReasoningEffort"];
    latencyMode?: LatencyMode;
  },
): {
  policy: TurnExecutionPolicyV1;
  provider: ResolvedModelProvider;
  model: ConfiguredModel;
} {
  const parsed = TurnExecutionPolicyV1.parse(policy);
  const catalogSettings = settingsForTurnExecutionPolicy(settings, parsed.productModelId);
  const canonicalExpectedModel = canonicalizeConfiguredModelId(catalogSettings, expected.modelId);
  const expectedLatencyMode = expected.latencyMode ?? parsed.latencyMode;
  // A Claude subscription policy may name its model in any id form (an older
  // or newer release accepted it); every form is the same model.
  const claudeForms =
    isClaudeSubscriptionProviderId(parsed.providerId) &&
    isClaudeSubscriptionModelId(parsed.productModelId);
  const isAcceptedProductModel = (modelId: string) =>
    modelId === parsed.productModelId ||
    (claudeForms && sameModelId(modelId, parsed.productModelId));
  if (
    !isAcceptedProductModel(canonicalExpectedModel) ||
    parsed.reasoningEffort !== expected.reasoningEffort ||
    parsed.latencyMode !== expectedLatencyMode
  ) {
    throw new Error(
      "Turn execution policy does not match the accepted turn model/reasoning/latency",
    );
  }
  const executable = resolveModelProvider(catalogSettings, parsed.productModelId);
  if (!executable) {
    throw new TurnExecutionPolicyModelUnavailableError(
      "Turn execution policy model is no longer configured",
      parsed.productModelId,
    );
  }
  // After the model check: a removed model runs only the standard mode, which
  // would otherwise misreport its removal as an unrunnable latency mode.
  assertLatencyModeRunnable(catalogSettings, parsed.productModelId, parsed.latencyMode);
  if (
    parsed.requestedModelId !== null &&
    !isAcceptedProductModel(canonicalizeConfiguredModelId(catalogSettings, parsed.requestedModelId))
  ) {
    throw new Error("Turn execution policy requested model does not match its product model");
  }
  // The definition the policy froze, in the policy's own id form.
  const resolved = claudeForms
    ? claudeSubscriptionPolicyForm(executable, parsed.productModelId, parsed.providerId)
    : executable;
  // The individual-account cutover corrects subscription accounting labels.
  // Preserve an already accepted legacy policy only if its complete original
  // executable digest matches, accounting for the inline output default rollout.
  const legacyClaudeScope =
    resolved.provider.kind === "claude-subscription-workspace"
      ? "workspace"
      : resolved.provider.kind === "claude-subscription-organization"
        ? "organization"
        : null;
  let legacyOutputDefinition: ConfiguredModel | null | undefined;
  const matchesBeforeOutputLimitRollout = (match: (model: ConfiguredModel) => boolean) => {
    if (legacyOutputDefinition === undefined) {
      legacyOutputDefinition = preLosslessToolOutputDefinition(resolved.model, resolved.provider);
    }
    return legacyOutputDefinition !== null && match(legacyOutputDefinition);
  };
  const matchesLegacyClaudeAccountingDigest = (model: ConfiguredModel) =>
    parsed.definitionVersion ===
    definitionVersionFor(
      {
        ...model,
        credentialSource: parsed.credentialSource,
        billing: parsed.billing,
      },
      resolved.provider,
      { includeAutoCompactTokenLimit: true },
    );
  const legacyClaudeAccountingMatches =
    legacyClaudeScope !== null &&
    parsed.providerId === resolved.provider.id &&
    parsed.upstreamModelId === resolved.model.upstreamModelId &&
    parsed.wireApi === resolved.model.api &&
    canonicalJson(parsed.credentialSource) ===
      canonicalJson({
        kind: `${legacyClaudeScope}_connection`,
        mechanism: "api_key",
      }) &&
    canonicalJson(parsed.billing) ===
      canonicalJson({
        upstreamPayer: legacyClaudeScope,
        metering: "external",
      }) &&
    (matchesLegacyClaudeAccountingDigest(resolved.model) ||
      matchesBeforeOutputLimitRollout(matchesLegacyClaudeAccountingDigest));
  // wireProfile was added to the definition digest after policies already
  // existed in durable in-flight turns. An omitted profile meant exactly
  // "openai", so accept that one legacy digest only; Azure and every other
  // executable-definition change remain fail-closed. A model whose structured
  // output was enabled after acceptance is also checked in its one
  // pre-enablement form.
  const matchesDefinition = (model: ConfiguredModel) =>
    acceptedDefinitionVersionMatches(model, resolved.provider, parsed);
  const definitionVersionMatches =
    matchesDefinition(resolved.model) ||
    matchesUncappedAstraDefinition(catalogSettings, resolved.model, resolved.provider, parsed) ||
    matchesBeforeOutputLimitRollout(matchesDefinition);
  const identityMismatched =
    parsed.providerId !== resolved.provider.id ||
    parsed.upstreamModelId !== resolved.model.upstreamModelId ||
    parsed.wireApi !== resolved.model.api ||
    canonicalJson(parsed.credentialSource) !== canonicalJson(resolved.model.credentialSource) ||
    canonicalJson(parsed.billing) !== canonicalJson(resolved.model.billing);
  // Identity/source changes must never enter a rollout-retry classification,
  // even when their definition digest also differs.
  if (identityMismatched && !legacyClaudeAccountingMatches) {
    throw new Error("Turn execution policy does not match the current provider definition");
  }
  if (!definitionVersionMatches && !legacyClaudeAccountingMatches) {
    throw new TurnExecutionPolicyDefinitionMismatchError();
  }
  const accepted = configuredModelForAcceptedTurnExecutionPolicy(
    resolved.model,
    resolved.provider,
    parsed,
  );
  return {
    policy: parsed,
    provider: executable.provider,
    model:
      resolved === executable
        ? accepted
        : {
            ...accepted,
            id: executable.model.id,
            aliases: executable.model.aliases,
            providerId: executable.model.providerId,
            providerLabel: executable.model.providerLabel,
          },
  };
}

/** The registry kind of each Claude subscription provider id form. */
function claudeSubscriptionProviderKind(providerId: string): RegistryProviderKind {
  return providerId === LEGACY_WORKSPACE_CLAUDE_SUBSCRIPTION_PROVIDER_ID
    ? "claude-subscription-workspace"
    : providerId === LEGACY_ORGANIZATION_CLAUDE_SUBSCRIPTION_PROVIDER_ID
      ? "claude-subscription-organization"
      : "claude-subscription";
}

/**
 * A configured Claude subscription model restated in another id form (the
 * model id, provider id and registry kind an accepted policy names). Every
 * form shares the same executable definition, so a policy accepted under
 * one form verifies against the model configured under another; nothing
 * else of the definition changes.
 */
function claudeSubscriptionPolicyForm(
  resolved: { provider: ResolvedModelProvider; model: ConfiguredModel },
  modelId: string,
  providerId: string,
): { provider: ResolvedModelProvider; model: ConfiguredModel } {
  if (
    !isClaudeSubscriptionProviderId(resolved.provider.id) ||
    (resolved.model.id === modelId && resolved.provider.id === providerId)
  ) {
    return resolved;
  }
  const provider = {
    ...resolved.provider,
    id: providerId,
    kind: claudeSubscriptionProviderKind(providerId),
  };
  const { definitionVersion: _definitionVersion, ...model } = resolved.model;
  const restated = { ...model, id: modelId, providerId, aliases: [] };
  return {
    provider,
    model: {
      ...restated,
      definitionVersion: definitionVersionFor(restated, provider),
    },
  };
}
