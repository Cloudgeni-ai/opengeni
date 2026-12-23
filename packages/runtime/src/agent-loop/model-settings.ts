import {
  Agent,
  getDefaultModelSettings,
  gpt5ReasoningSettingsRequired,
  isGpt5Default,
  type Model,
  type ModelProvider,
  type ModelSettings,
} from "@openai/agents-core";

export type ResolvedModel = {
  model: Model;
  /** The agent names a model itself instead of leaving it to the default. */
  explicitlyModelSet: boolean;
  resolvedModelName: string | undefined;
};

export async function resolveModel(
  agent: Agent<any, any>,
  modelProvider: ModelProvider,
): Promise<ResolvedModel> {
  const selected = agent.model;
  return {
    model: typeof selected === "string" ? await modelProvider.getModel(selected) : selected,
    explicitlyModelSet: selected !== undefined && selected !== Agent.DEFAULT_MODEL_PLACEHOLDER,
    resolvedModelName: typeof selected === "string" ? selected : undefined,
  };
}

function getImplicitModelSettings(resolved: ResolvedModel): ModelSettings {
  if (resolved.resolvedModelName && resolved.resolvedModelName.trim().length > 0) {
    return getDefaultModelSettings(resolved.resolvedModelName);
  }
  return resolved.explicitlyModelSet ? {} : getDefaultModelSettings();
}

/** The agent's own model settings, or the model's defaults when it sets none. */
export function resolveModelSettings(
  agent: Agent<any, any>,
  resolved: ResolvedModel,
): { modelSettings: ModelSettings; reasoningEffortImplicit: boolean } {
  // Left out of the SDK's types, but its own runner asks the same question.
  const explicit = (
    agent as Agent<any, any> & { hasExplicitModelSettings(): boolean }
  ).hasExplicitModelSettings();
  const modelSettings = {
    ...(explicit ? agent.modelSettings : getImplicitModelSettings(resolved)),
  };
  return {
    modelSettings: adjustModelSettingsForNonGPT5RunnerModel(resolved, modelSettings),
    reasoningEffortImplicit: !explicit && modelSettings.reasoning?.effort !== undefined,
  };
}

type Gpt5ProviderData = {
  reasoning?: unknown;
  text?: { verbosity?: unknown };
  reasoning_effort?: unknown;
};

function hasGpt5OnlySettings(settings: ModelSettings): boolean {
  const providerData = settings.providerData as Gpt5ProviderData | undefined;
  return Boolean(
    providerData?.reasoning || providerData?.text?.verbosity || providerData?.reasoning_effort,
  );
}

/**
 * When the default model is a GPT-5 variant, agents may carry GPT-5-specific providerData
 * (e.g., reasoning effort, text verbosity). If a run resolves to a non-GPT-5 model, these
 * GPT-5-only settings are incompatible and are stripped to avoid runtime errors.
 */
function adjustModelSettingsForNonGPT5RunnerModel(
  { model, explicitlyModelSet, resolvedModelName }: ResolvedModel,
  modelSettings: ModelSettings,
): ModelSettings {
  const named = model as { model?: string; name?: string } | undefined;
  const modelName = resolvedModelName ?? named?.model ?? named?.name;
  const isNonGpt5RunnerModel =
    typeof modelName === "string" ? !gpt5ReasoningSettingsRequired(modelName) : true;
  return isGpt5Default() &&
    explicitlyModelSet &&
    isNonGpt5RunnerModel &&
    hasGpt5OnlySettings(modelSettings)
    ? stripGpt5OnlySettings(modelSettings)
    : modelSettings;
}

function stripGpt5OnlySettings(modelSettings: ModelSettings): ModelSettings {
  const stripped: ModelSettings = { ...modelSettings };
  if (modelSettings.providerData) {
    const providerData: Gpt5ProviderData = { ...modelSettings.providerData };
    if (providerData.text && typeof providerData.text === "object") {
      providerData.text = { ...providerData.text };
      delete providerData.text.verbosity;
    }
    delete providerData.reasoning;
    delete providerData.reasoning_effort;
    stripped.providerData = providerData;
  }
  if (modelSettings.reasoning) {
    stripped.reasoning = { ...modelSettings.reasoning };
    delete stripped.reasoning.effort;
    delete stripped.reasoning.summary;
  }
  if (modelSettings.text) {
    stripped.text = { ...modelSettings.text };
    delete stripped.text.verbosity;
  }
  return stripped;
}
