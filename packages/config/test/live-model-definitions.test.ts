import { expect, test } from "bun:test";
import {
  applyModelCatalogDocument,
  configuredModelListPricingSchedules,
  configuredModels,
  customModelDefinitionProblems,
  getSettings,
  modelDefinitionProblems,
  ModelDefinitionSchema,
  parseManagedModelsJson,
  resolveTurnExecutionPolicyV1,
  validateModelCatalogSettings,
  withClaudeConnectionCatalog,
  type ModelDefinitionsMap,
  type Settings,
} from "../src";

// A Claude model no compiled profile knows: everything comes from live config.
const LIVE_ONLY = "claude-nova-9";
const LIVE_DEFINITION = {
  label: "Claude Nova 9",
  contextWindowTokens: 1_000_000,
  maxOutputTokens: 128_000,
  autoCompactTokenLimit: 600_000,
  reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  defaultReasoningEffort: "high",
  claude: { prefixBoundThinking: true, progressUpdates: true, conversationSystemMessages: true },
  pricing: {
    inputMicrosPerMillionTokens: 5_000_000,
    cachedInputMicrosPerMillionTokens: 500_000,
    cacheWriteMicrosPerMillionTokens: 6_250_000,
    outputMicrosPerMillionTokens: 25_000_000,
  },
} as const;

const base = () =>
  getSettings({ OPENGENI_ENV: "test", OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED: "true" });

function withDefinitions(settings: Settings, definitions: ModelDefinitionsMap): Settings {
  return { ...settings, resolvedModelDefinitionsJson: JSON.stringify(definitions) };
}

function claudeCatalog(
  definitions: ModelDefinitionsMap | undefined,
  models: Array<{ upstreamModelId: string; definition?: unknown }>,
): Settings {
  const settings = definitions === undefined ? base() : withDefinitions(base(), definitions);
  return withClaudeConnectionCatalog(settings, {
    anthropic: { active: true, models },
    claude_subscription: { active: true, models },
  });
}

const modelById = (settings: Settings, id: string) => {
  const model = configuredModels(settings).find((candidate) => candidate.id === id);
  if (!model) throw new Error(`${id} is not configured`);
  return model;
};

test("a Claude model defined only in live config gets its efforts, limits, protocol, label and price", () => {
  const settings = claudeCatalog({ [`claude/${LIVE_ONLY}`]: LIVE_DEFINITION }, [
    { upstreamModelId: LIVE_ONLY },
  ]);
  for (const id of [
    `organization-anthropic/${LIVE_ONLY}`,
    `organization-claude-subscription/${LIVE_ONLY}`,
  ]) {
    const model = modelById(settings, id);
    expect(model.label).toBe("Claude Nova 9");
    expect(model.claudeProfile).toEqual({
      efforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "high",
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
      autoCompactTokenLimit: 600_000,
      prefixBoundThinking: true,
      progressUpdates: true,
      conversationSystemMessages: true,
    });
    expect(model.capabilities.reasoning).toMatchObject({
      runnable: true,
      efforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "high",
    });
    expect(model.reasoningEffort).toBe(true);
    expect(model.executionLimits).toMatchObject({
      contextWindowTokens: 1_000_000,
      effectiveContextWindowTokens: 872_000,
      autoCompactTokenLimit: 600_000,
    });
    const policy = resolveTurnExecutionPolicyV1(settings, {
      modelId: id,
      requestedModelId: id,
      modelSource: "explicit",
      reasoningEffort: "max",
      reasoningSource: "explicit",
    });
    // "max" exists only in the live definition's efforts.
    expect(policy.reasoningEffort).toBe("max");
  }
  // The reviewed list price of every Claude route comes from the definition.
  const listPrices = configuredModelListPricingSchedules(settings);
  expect(listPrices[`organization-anthropic/${LIVE_ONLY}`]?.default).toMatchObject({
    inputMicrosPerMillionTokens: 5_000_000,
    outputMicrosPerMillionTokens: 25_000_000,
  });
});

test("without a live definition an unknown Claude model keeps the generic profile", () => {
  const model = modelById(
    claudeCatalog(undefined, [{ upstreamModelId: LIVE_ONLY }]),
    `organization-anthropic/${LIVE_ONLY}`,
  );
  expect(model.claudeProfile).toBeUndefined();
  expect(model.reasoningEffort).toBe(false);
  expect(model.contextWindowTokens).toBe(200_000);
  expect(model.autoCompactTokenLimit).toBe(150_000);
});

test("existing models are unchanged, digest included, when no definition names them", () => {
  const models = [{ upstreamModelId: "claude-opus-5-5" }, { upstreamModelId: "claude-haiku-5-5" }];
  const before = configuredModels(claudeCatalog(undefined, models));
  const after = configuredModels(
    claudeCatalog(
      { [`claude/${LIVE_ONLY}`]: LIVE_DEFINITION, "unused/model": { label: "x" } },
      models,
    ),
  );
  expect(after).toEqual(before);
  for (const model of before) expect(model.claudeProfile).toBeUndefined();
});

test("a live definition overrides a compiled Claude profile field by field and changes its digest", () => {
  const models = [{ upstreamModelId: "claude-opus-5-5" }];
  const id = "organization-anthropic/claude-opus-5-5";
  const compiled = modelById(claudeCatalog(undefined, models), id);
  const tuned = modelById(
    claudeCatalog(
      {
        "claude/claude-opus-5-5": {
          defaultReasoningEffort: "high",
          claude: { progressUpdates: false },
        },
      },
      models,
    ),
    id,
  );
  expect(tuned.claudeProfile).toMatchObject({
    defaultEffort: "high",
    progressUpdates: false,
    prefixBoundThinking: true,
    conversationSystemMessages: true,
    contextWindowTokens: compiled.contextWindowTokens,
    autoCompactTokenLimit: compiled.autoCompactTokenLimit,
  });
  expect(tuned.contextWindowTokens).toBe(compiled.contextWindowTokens!);
  expect(tuned.autoCompactTokenLimit).toBe(compiled.autoCompactTokenLimit!);
  expect(tuned.definitionVersion).not.toBe(compiled.definitionVersion);
});

test("tuning only the compaction trigger keeps the definition digest", () => {
  const id = `organization-anthropic/${LIVE_ONLY}`;
  const models = [{ upstreamModelId: LIVE_ONLY }];
  const at = (autoCompactTokenLimit: number) =>
    modelById(
      claudeCatalog(
        { [`claude/${LIVE_ONLY}`]: { ...LIVE_DEFINITION, autoCompactTokenLimit } },
        models,
      ),
      id,
    );
  const earlier = at(600_000);
  const later = at(700_000);
  expect(later.autoCompactTokenLimit).toBe(700_000);
  expect(later.claudeProfile?.autoCompactTokenLimit).toBe(700_000);
  // Like a compiled model's own trigger, it stays outside the digest.
  expect(later.definitionVersion).toBe(earlier.definitionVersion);
});

test("a custom model's own definition wins over the deployment's", () => {
  const settings = claudeCatalog({ [`claude/${LIVE_ONLY}`]: LIVE_DEFINITION }, [
    {
      upstreamModelId: LIVE_ONLY,
      definition: { defaultReasoningEffort: "low", label: "Nova (ours)" },
    },
  ]);
  const model = modelById(settings, `organization-anthropic/${LIVE_ONLY}`);
  expect(model.label).toBe("Nova (ours)");
  expect(model.claudeProfile?.defaultEffort).toBe("low");
  expect(model.claudeProfile?.maxOutputTokens).toBe(128_000);
});

test("an invalid definition is refused on write and skipped on read", () => {
  expect(
    ModelDefinitionSchema.safeParse({ contextWindowTokens: 100_000, maxOutputTokens: 100_000 })
      .success,
  ).toBe(false);
  expect(ModelDefinitionSchema.safeParse({ reasoningEfforts: ["turbo"] }).success).toBe(false);
  expect(
    ModelDefinitionSchema.safeParse({ reasoningEfforts: ["low"], defaultReasoningEffort: "high" })
      .success,
  ).toBe(false);
  expect(ModelDefinitionSchema.safeParse({ pricing: {} }).success).toBe(false);
  // Valid on its own, but its 64K output does not fit the compiled 200K
  // window's compaction once combined with a compaction limit at the window.
  const settings = base();
  expect(
    customModelDefinitionProblems(settings, {
      api: "anthropic-messages",
      upstreamModelId: LIVE_ONLY,
      definition: { autoCompactTokenLimit: 250_000 },
    }),
  ).toEqual([
    "autoCompactTokenLimit: the automatic compaction limit must be below the context window",
  ]);
  expect(
    customModelDefinitionProblems(settings, {
      api: "chat",
      upstreamModelId: "some/model",
      definition: { claude: { progressUpdates: true } },
    }),
  ).toEqual(["maxOutputTokens and claude apply only to Claude Messages models"]);
  // A stored definition that no longer fits is skipped, not fatal.
  const read = claudeCatalog(undefined, [
    { upstreamModelId: LIVE_ONLY, definition: { autoCompactTokenLimit: 250_000 } },
  ]);
  expect(modelById(read, `organization-anthropic/${LIVE_ONLY}`).autoCompactTokenLimit).toBe(
    150_000,
  );
  expect(
    modelById(
      claudeCatalog(undefined, [
        { upstreamModelId: LIVE_ONLY, definition: { reasoningEfforts: ["turbo"] } },
      ]),
      `organization-anthropic/${LIVE_ONLY}`,
    ).reasoningEffort,
  ).toBe(false);
});

test("the deployment catalog carries definitions and refuses invalid ones", () => {
  const document = {
    schemaVersion: 1,
    builtInModels: ["gpt-5.6-sol"],
    modelDefinitions: {
      [`claude/${LIVE_ONLY}`]: LIVE_DEFINITION,
      "gpt-5.6-sol": { label: "Sol (live)", autoCompactTokenLimit: 100_000 },
    },
  };
  const env = getSettings({ OPENGENI_ENV: "test", OPENGENI_MODEL_CATALOG_SOURCE: "database" });
  const settings = applyModelCatalogDocument(env, document);
  expect(modelDefinitionProblems(settings)).toEqual([]);
  validateModelCatalogSettings(settings);
  const sol = modelById(settings, "gpt-5.6-sol");
  expect(sol.label).toBe("Sol (live)");
  expect(sol.autoCompactTokenLimit).toBe(100_000);
  const invalid = applyModelCatalogDocument(env, {
    ...document,
    modelDefinitions: {
      [`claude/${LIVE_ONLY}`]: { contextWindowTokens: 40_000 },
    },
  });
  expect(modelDefinitionProblems(invalid)).toEqual([
    `claude/${LIVE_ONLY}: autoCompactTokenLimit: the window leaves no room for automatic compaction; set autoCompactTokenLimit`,
  ]);
  expect(() => validateModelCatalogSettings(invalid)).toThrow(/Invalid live model definitions/u);
});

test("code mode reads definitions from OPENGENI_MANAGED_MODELS_JSON", () => {
  const raw = JSON.stringify({ modelDefinitions: { [`claude/${LIVE_ONLY}`]: LIVE_DEFINITION } });
  expect(parseManagedModelsJson(raw).modelDefinitions?.[`claude/${LIVE_ONLY}`]?.label).toBe(
    "Claude Nova 9",
  );
  const settings = withClaudeConnectionCatalog(
    getSettings({ OPENGENI_ENV: "test", OPENGENI_MANAGED_MODELS_JSON: raw }),
    { anthropic: { active: true, models: [{ upstreamModelId: LIVE_ONLY }] } },
  );
  expect(modelById(settings, `organization-anthropic/${LIVE_ONLY}`).claudeProfile?.efforts).toEqual(
    ["low", "medium", "high", "xhigh", "max"],
  );
});
