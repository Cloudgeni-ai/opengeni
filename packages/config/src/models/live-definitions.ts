import { errorMessage } from "@opengeni/contracts/values";
import { bedrockClaudeBaseModelId } from "../bedrock";
import type { Settings } from "../settings/schema";
import {
  type ClaudeNativeModelProfile,
  GENERIC_CLAUDE_MODEL_PROFILE,
  claudeNativeModelProfile,
  definesClaudeRequest,
  sameClaudeRequestProfile,
} from "./claude-models";
import type { ConfiguredModel } from "./configured-model";
import { parseManagedModelsJson } from "./managed-models";
import {
  CLAUDE_MODEL_DEFINITION_KEY_PREFIX,
  type CatalogModelDefinition,
  type ClaudeModelProtocol,
  type ModelDefinition,
  ModelDefinitionSchema,
  type ModelDefinitionsMap,
  ModelDefinitionsMapSchema,
  modelDefinitionShapeProblems,
} from "./model-definitions";
import type { ModelProviderApi } from "./provider-kinds";
import { normalizeCapabilities } from "./registry-normalization";

/** The automatic compaction limit of a Claude model that sets none. */
export function claudeAutoCompactDefault(
  contextWindowTokens: number,
  maxOutputTokens: number,
): number {
  return contextWindowTokens >= 1_000_000
    ? Math.floor(contextWindowTokens * 0.8)
    : Math.min(150_000, contextWindowTokens - maxOutputTokens - 18_000);
}

/** The `modelDefinitions` key that defines a Claude upstream model on every Claude route. */
export function claudeModelDefinitionKey(upstreamModelId: string): string {
  return `${CLAUDE_MODEL_DEFINITION_KEY_PREFIX}${bedrockClaudeBaseModelId(upstreamModelId) ?? upstreamModelId}`;
}

const parsedModelDefinitions = new Map<string, ModelDefinitionsMap>();

/**
 * The deployment's live model definitions: the catalog document's
 * `modelDefinitions` in database mode, else OPENGENI_MANAGED_MODELS_JSON's in
 * code mode. Empty when neither sets any.
 */
export function configuredModelDefinitions(
  settings: Pick<
    Settings,
    "resolvedModelDefinitionsJson" | "modelCatalogSource" | "managedModelsJson"
  >,
): ModelDefinitionsMap {
  const raw = settings.resolvedModelDefinitionsJson;
  if (raw === undefined) {
    if (settings.modelCatalogSource !== "code" || !settings.managedModelsJson?.trim()) return {};
    return parseManagedModelsJson(settings.managedModelsJson).modelDefinitions ?? {};
  }
  const cached = parsedModelDefinitions.get(raw);
  if (cached) return cached;
  const parsed = ModelDefinitionsMapSchema.parse(JSON.parse(raw));
  if (parsedModelDefinitions.size > 16) parsedModelDefinitions.clear();
  parsedModelDefinitions.set(raw, parsed);
  return parsed;
}

/**
 * Later definitions win field by field; `claude` features merge one level
 * deep. A later complete `capabilities` declaration also replaces earlier
 * `reasoningEfforts`/`defaultReasoningEffort` patches: a patch applies to the
 * capabilities declared at its own level or below, never over a more
 * specific declaration.
 */
function mergeModelDefinitions(
  definitions: ReadonlyArray<CatalogModelDefinition | undefined>,
): CatalogModelDefinition | undefined {
  let merged: CatalogModelDefinition | undefined;
  for (const definition of definitions) {
    if (!definition || Object.keys(definition).length === 0) continue;
    let earlier = merged;
    if (definition.capabilities !== undefined && earlier) {
      const {
        reasoningEfforts: _replacedEfforts,
        defaultReasoningEffort: _replacedDefault,
        ...rest
      } = earlier;
      earlier = rest;
    }
    const claude =
      earlier?.claude || definition.claude
        ? { ...earlier?.claude, ...definition.claude }
        : undefined;
    merged = { ...earlier, ...definition, ...(claude ? { claude } : {}) };
  }
  return merged;
}

/**
 * The live definition of one configured model, most specific last: its
 * registry entry's own Claude fields, the deployment's `claude/<upstream>`
 * entry (Claude routes only), the deployment's product-id entry, and the
 * tenant's own custom-model definition. Undefined when nothing live names
 * the model, which keeps it exactly as its compiled definition.
 */
export function liveModelDefinitionFor(
  settings: Settings,
  model: {
    api: ModelProviderApi;
    id: string;
    upstreamModelId: string;
    maxOutputTokens?: number | undefined;
    claude?: ClaudeModelProtocol | undefined;
    definition?: ModelDefinition | undefined;
  },
): CatalogModelDefinition | undefined {
  const definitions = configuredModelDefinitions(settings);
  const entry = (key: string) => (Object.hasOwn(definitions, key) ? definitions[key] : undefined);
  const claudeKey =
    model.api === "anthropic-messages" ? claudeModelDefinitionKey(model.upstreamModelId) : null;
  return mergeModelDefinitions([
    model.maxOutputTokens !== undefined || model.claude !== undefined
      ? {
          ...(model.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: model.maxOutputTokens }),
          ...(model.claude === undefined ? {} : { claude: model.claude }),
        }
      : undefined,
    claudeKey === null ? undefined : entry(claudeKey),
    claudeKey === model.id ? undefined : entry(model.id),
    model.definition,
  ]);
}

/** Whether a Claude upstream model has a compiled profile or a deployment definition. */
export function claudeModelIsDefined(
  settings: Pick<
    Settings,
    "resolvedModelDefinitionsJson" | "modelCatalogSource" | "managedModelsJson"
  >,
  upstreamModelId: string,
): boolean {
  if (claudeNativeModelProfile(upstreamModelId)) return true;
  return Object.hasOwn(
    configuredModelDefinitions(settings),
    claudeModelDefinitionKey(upstreamModelId),
  );
}

type ConfiguredModelInput = Omit<
  ConfiguredModel,
  "schemaVersion" | "definitionVersion" | "executionLimits" | "cost"
>;

/**
 * A configured model with its live definition applied, and the definition's
 * problems. A Claude Messages model gets its complete resolved profile
 * (`claudeProfile`): the live fields over its compiled profile (or the
 * generic one), and its limits and reasoning capability derived from that
 * profile as for a compiled model. Any other model takes the fields as given.
 */
type LiveDefinableModel = Pick<
  ConfiguredModelInput,
  | "id"
  | "api"
  | "upstreamModelId"
  | "label"
  | "capabilities"
  | "contextWindowTokens"
  | "effectiveContextWindowTokens"
  | "autoCompactTokenLimit"
  | "reasoningEffort"
  | "hostedWebSearch"
>;

function withLiveModelDefinition<Model extends LiveDefinableModel>(
  model: Model,
  live: CatalogModelDefinition,
): {
  model: Model & { claudeProfile?: ClaudeNativeModelProfile };
  problems: string[];
} {
  const problems: string[] = [];
  const claude = model.api === "anthropic-messages";
  if (!claude && (live.maxOutputTokens !== undefined || live.claude !== undefined))
    problems.push("maxOutputTokens and claude apply only to Claude Messages models");
  let capabilities = live.capabilities ?? model.capabilities;
  const reasoningPatched =
    live.reasoningEfforts !== undefined || live.defaultReasoningEffort !== undefined;
  let limits: Pick<
    LiveDefinableModel,
    "contextWindowTokens" | "effectiveContextWindowTokens" | "autoCompactTokenLimit"
  > = {
    contextWindowTokens: live.contextWindowTokens ?? model.contextWindowTokens,
    effectiveContextWindowTokens:
      live.effectiveContextWindowTokens ?? model.effectiveContextWindowTokens,
    autoCompactTokenLimit: live.autoCompactTokenLimit ?? model.autoCompactTokenLimit,
  };
  let claudeProfile: ClaudeNativeModelProfile | undefined;
  if (claude) {
    const compiled = claudeNativeModelProfile(model.upstreamModelId);
    const base = compiled ?? GENERIC_CLAUDE_MODEL_PROFILE;
    const efforts =
      live.reasoningEfforts ??
      (live.capabilities
        ? live.capabilities.reasoning.runnable
          ? live.capabilities.reasoning.efforts
          : []
        : base.efforts);
    const baseDefault = live.capabilities
      ? live.capabilities.reasoning.defaultEffort
      : base.defaultEffort;
    const defaultEffort =
      live.defaultReasoningEffort !== undefined
        ? live.defaultReasoningEffort
        : baseDefault !== null && efforts.includes(baseDefault)
          ? baseDefault
          : null;
    const contextWindowTokens = live.contextWindowTokens ?? base.contextWindowTokens;
    const maxOutputTokens = live.maxOutputTokens ?? base.maxOutputTokens;
    // The compiled trigger holds while the window is the compiled one and
    // the trigger still fits below the window minus the output limit; a
    // changed output limit alone doesn't move it to the generic default.
    const autoCompactTokenLimit =
      live.autoCompactTokenLimit ??
      (contextWindowTokens === base.contextWindowTokens &&
      base.autoCompactTokenLimit !== undefined &&
      base.autoCompactTokenLimit < contextWindowTokens - maxOutputTokens
        ? base.autoCompactTokenLimit
        : claudeAutoCompactDefault(contextWindowTokens, maxOutputTokens));
    const resolved: ClaudeNativeModelProfile = {
      efforts: [...efforts],
      defaultEffort,
      contextWindowTokens,
      maxOutputTokens,
      autoCompactTokenLimit,
      prefixBoundThinking: live.claude?.prefixBoundThinking ?? base.prefixBoundThinking ?? false,
      progressUpdates: live.claude?.progressUpdates ?? base.progressUpdates ?? false,
      conversationSystemMessages:
        live.claude?.conversationSystemMessages ?? base.conversationSystemMessages ?? false,
    };
    // Only a profile that changes the request becomes the model's own. A
    // definition that relabels a compiled model or moves its compaction
    // trigger keeps the compiled profile, its request bytes and its digest;
    // one that sets nothing executable on a model without a compiled profile
    // keeps it as it was.
    const changesRequest = compiled
      ? !sameClaudeRequestProfile(resolved, compiled)
      : definesClaudeRequest(live);
    if (changesRequest) {
      claudeProfile = resolved;
      capabilities = {
        ...capabilities,
        reasoning: {
          ...capabilities.reasoning,
          upstream: efforts.length > 0 ? "supported" : "unknown",
          runnable: efforts.length > 0,
          efforts: [...efforts],
          defaultEffort,
          required: capabilities.reasoning.required && efforts.length > 0,
        },
      };
      limits = {
        contextWindowTokens,
        effectiveContextWindowTokens:
          live.effectiveContextWindowTokens ?? contextWindowTokens - maxOutputTokens,
        autoCompactTokenLimit,
      };
    }
  } else if (reasoningPatched) {
    const efforts = live.reasoningEfforts ?? capabilities.reasoning.efforts;
    const current = capabilities.reasoning.defaultEffort;
    const defaultEffort =
      live.defaultReasoningEffort !== undefined
        ? live.defaultReasoningEffort
        : current !== null && efforts.includes(current)
          ? current
          : null;
    capabilities = {
      ...capabilities,
      reasoning: {
        ...capabilities.reasoning,
        upstream: efforts.length > 0 ? "supported" : capabilities.reasoning.upstream,
        runnable: efforts.length > 0,
        efforts: [...efforts],
        defaultEffort,
        required: capabilities.reasoning.required && efforts.length > 0,
      },
    };
  }
  try {
    capabilities = normalizeCapabilities(capabilities);
  } catch (error) {
    problems.push(`capabilities are invalid: ${errorMessage(error)}`);
  }
  for (const problem of modelDefinitionShapeProblems({
    ...limits,
    ...(claudeProfile ? { maxOutputTokens: claudeProfile.maxOutputTokens } : {}),
  }))
    problems.push(`${problem.path}: ${problem.message}`);
  if (limits.autoCompactTokenLimit !== undefined && limits.autoCompactTokenLimit < 1)
    problems.push(
      "autoCompactTokenLimit: the window leaves no room for automatic compaction; set autoCompactTokenLimit",
    );
  if (limits.effectiveContextWindowTokens !== undefined && limits.effectiveContextWindowTokens < 1)
    problems.push("effectiveContextWindowTokens: the output limit leaves no input window");
  return {
    model: {
      ...model,
      ...(live.label === undefined ? {} : { label: live.label }),
      ...(live.shortLabel === undefined ? {} : { shortLabel: live.shortLabel }),
      ...(live.logoUrl === undefined ? {} : { logoUrl: live.logoUrl }),
      capabilities,
      ...limits,
      ...(live.toolOutputTruncationTokens === undefined
        ? {}
        : { toolOutputTruncationTokens: live.toolOutputTruncationTokens }),
      reasoningEffort: capabilities.reasoning.runnable,
      hostedWebSearch: capabilities.hostedTools.webSearch.runnable,
      ...(claudeProfile ? { claudeProfile } : {}),
    },
    problems,
  };
}

const warnedModelDefinitions = new Set<string>();

/**
 * Apply a model's live definition, if any. A definition with problems is
 * left out (the compiled definition stays) and logged once: a stored
 * definition must never break the catalog or a turn. Writes refuse such
 * definitions before they are stored (`modelDefinitionProblems`).
 */
export function applyLiveModelDefinition(
  settings: Settings,
  model: ConfiguredModelInput,
  sources: {
    maxOutputTokens?: number | undefined;
    claude?: ClaudeModelProtocol | undefined;
    definition?: ModelDefinition | undefined;
  },
): ConfiguredModelInput {
  const live = liveModelDefinitionFor(settings, { ...model, ...sources });
  if (!live) return model;
  const applied = withLiveModelDefinition(model, live);
  if (applied.problems.length === 0)
    return sources.definition?.capabilities
      ? withinOperatorHostedTools(
          settings,
          model,
          { maxOutputTokens: sources.maxOutputTokens, claude: sources.claude },
          applied.model,
        )
      : applied.model;
  if (liveDefinitionProblemSink) {
    liveDefinitionProblemSink.push(...applied.problems.map((problem) => `${model.id}: ${problem}`));
    return model;
  }
  const message = `live definition of model ${model.id} is ignored: ${applied.problems.join("; ")}`;
  if (!warnedModelDefinitions.has(message)) {
    if (warnedModelDefinitions.size > 256) warnedModelDefinitions.clear();
    warnedModelDefinitions.add(message);
    console.warn(message);
  }
  return model;
}

/**
 * A tenant's own capability declaration never makes a hosted tool (web or X
 * search, code execution, image generation) runnable where the deployment's
 * definition of the same model does not: those follow deployment switches
 * such as OPENGENI_WEB_SEARCH_ENABLED. It may only turn them off.
 */
function withinOperatorHostedTools(
  settings: Settings,
  model: ConfiguredModelInput,
  sources: {
    maxOutputTokens?: number | undefined;
    claude?: ClaudeModelProtocol | undefined;
  },
  applied: ConfiguredModelInput,
): ConfiguredModelInput {
  const operatorLive = liveModelDefinitionFor(settings, { ...model, ...sources });
  const operator = operatorLive ? withLiveModelDefinition(model, operatorLive) : undefined;
  const ceiling = (operator && operator.problems.length === 0 ? operator.model : model).capabilities
    .hostedTools;
  const within = <State extends { runnable: boolean }>(state: State, allowed: boolean): State =>
    state.runnable && !allowed ? { ...state, runnable: false } : state;
  const hostedTools = applied.capabilities.hostedTools;
  const capabilities = {
    ...applied.capabilities,
    hostedTools: {
      ...hostedTools,
      webSearch: within(hostedTools.webSearch, ceiling.webSearch.runnable),
      xSearch: within(hostedTools.xSearch, ceiling.xSearch.runnable),
      codeExecution: within(hostedTools.codeExecution, ceiling.codeExecution.runnable),
      imageGeneration: within(hostedTools.imageGeneration, ceiling.imageGeneration.runnable),
    },
  };
  return {
    ...applied,
    capabilities,
    hostedWebSearch: capabilities.hostedTools.webSearch.runnable,
  };
}

/** While set, `applyLiveModelDefinition` collects problems here instead of logging them. */
let liveDefinitionProblemSink: string[] | null = null;

/** Runs `read` and returns its result with the live definition problems it met. */
export function collectingLiveDefinitionProblems<Result>(read: () => Result): {
  result: Result;
  problems: string[];
} {
  const problems: string[] = [];
  const previous = liveDefinitionProblemSink;
  liveDefinitionProblemSink = problems;
  try {
    return { result: read(), problems };
  } finally {
    liveDefinitionProblemSink = previous;
  }
}

/**
 * A custom model's stored definition, or undefined. A stored value that no
 * longer parses is left out with a warning instead of failing the catalog;
 * writes validate definitions before they are stored.
 */
export function storedModelDefinition(
  value: unknown,
  modelId: string,
): ModelDefinition | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = ModelDefinitionSchema.safeParse(value);
  if (parsed.success) return Object.keys(parsed.data).length > 0 ? parsed.data : undefined;
  const message = `stored definition of model ${modelId} is ignored: ${parsed.error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ")}`;
  if (!warnedModelDefinitions.has(message)) {
    if (warnedModelDefinitions.size > 256) warnedModelDefinitions.clear();
    warnedModelDefinitions.add(message);
    console.warn(message);
  }
  return undefined;
}
