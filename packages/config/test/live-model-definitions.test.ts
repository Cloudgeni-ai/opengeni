import { expect, test } from "bun:test";
import {
  applyModelCatalogDocument,
  configuredModelListPricingSchedules,
  configuredModels,
  customModelDefinitionProblems,
  getSettings,
  modelDefinitionProblems,
  modelCatalogStorageDocument,
  ModelDefinitionSchema,
  parseManagedModelsJson,
  parseModelCatalogDocument,
  resolveTurnExecutionPolicyV1,
  validateModelCatalogSettings,
  withClaudeConnectionCatalog,
  withWorkspaceGatewayCatalogProvider,
  withWorkspaceOpperCatalogProvider,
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

test("relabelling or moving the compaction of a compiled Claude model keeps its profile and digest", () => {
  const models = [{ upstreamModelId: "claude-opus-5-5" }];
  const id = "organization-anthropic/claude-opus-5-5";
  const compiled = modelById(claudeCatalog(undefined, models), id);
  for (const definition of [
    { label: "X" },
    { autoCompactTokenLimit: 500_000 },
    { label: "X", autoCompactTokenLimit: 500_000, shortLabel: "X" },
    // The compiled values restated, flags included.
    {
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultReasoningEffort: "medium",
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
      claude: {
        prefixBoundThinking: true,
        progressUpdates: true,
        conversationSystemMessages: true,
      },
    },
  ] as const) {
    const tuned = modelById(
      claudeCatalog(
        { "claude/claude-opus-5-5": definition as ModelDefinitionsMap[string] },
        models,
      ),
      id,
    );
    expect(tuned.claudeProfile).toBeUndefined();
    expect(tuned.definitionVersion).toBe(compiled.definitionVersion);
    if ("autoCompactTokenLimit" in definition) expect(tuned.autoCompactTokenLimit).toBe(500_000);
    if ("label" in definition) expect(tuned.label).toBe("X");
  }
  // A Claude model without a compiled profile keeps its generic behaviour
  // when a definition only relabels it.
  const unknown = modelById(
    claudeCatalog({ [`claude/${LIVE_ONLY}`]: { label: "Nova" } }, [{ upstreamModelId: LIVE_ONLY }]),
    `organization-anthropic/${LIVE_ONLY}`,
  );
  const plain = modelById(
    claudeCatalog(undefined, [{ upstreamModelId: LIVE_ONLY }]),
    `organization-anthropic/${LIVE_ONLY}`,
  );
  expect(unknown.label).toBe("Nova");
  expect(unknown.claudeProfile).toBeUndefined();
  expect(unknown.definitionVersion).toBe(plain.definitionVersion);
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
      scope: "organization",
      providerKind: "anthropic",
      upstreamModelId: LIVE_ONLY,
      definition: { autoCompactTokenLimit: 250_000 },
    }),
  ).toEqual([
    "autoCompactTokenLimit: the automatic compaction limit must be below the context window",
  ]);
  expect(
    customModelDefinitionProblems(settings, {
      scope: "workspace",
      providerKind: "vercel_gateway",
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
  // A catalog write refuses it; boot and catalog reads skip it with a warning.
  expect(() =>
    validateModelCatalogSettings(invalid, process.env, { refuseInvalidModelDefinitions: true }),
  ).toThrow(/Invalid live model definitions/u);
  expect(() => validateModelCatalogSettings(invalid)).not.toThrow();
});

test("a catalog is stored without an empty definitions map, so older releases still read it", () => {
  const legacy = { schemaVersion: 1, builtInModels: ["gpt-5.6-sol"] };
  const parsed = parseModelCatalogDocument(legacy);
  expect(parsed.modelDefinitions).toEqual({});
  const stored = modelCatalogStorageDocument(parsed);
  // Releases before live definitions refuse any key they don't know.
  expect(Object.keys(stored).sort()).toEqual([
    "builtInModels",
    "gatewayModels",
    "modelNotes",
    "openrouterModels",
    "opperModels",
    "registryProviders",
    "schemaVersion",
  ]);
  expect(parseModelCatalogDocument(stored)).toEqual(parsed);

  const defining = parseModelCatalogDocument({
    ...legacy,
    modelDefinitions: { "gpt-5.6-sol": { label: "Sol (live)" } },
  });
  expect(modelCatalogStorageDocument(defining)).toEqual(defining);
});

test("a catalog using no newer feature is stored exactly as the previous release stores it", async () => {
  // Every section filled in, Codex and capabilities included. The expectation
  // is what 21a1ecd0 (the release before live definitions) stores for this
  // input, so a new default anywhere in the document fails here.
  const fixtures = new URL("./fixtures/model-catalog-previous-release/", import.meta.url);
  const input = await Bun.file(new URL("input.json", fixtures)).json();
  const previous = await Bun.file(new URL("stored-by-21a1ecd0.json", fixtures)).json();
  expect(modelCatalogStorageDocument(parseModelCatalogDocument(input))).toEqual(previous);
});

test("boot keeps running when a stored definition stops fitting a compiled profile", () => {
  // Valid on its own; only the compiled 1M window of Opus 5.5 makes the
  // output limit too large. A later release could make a stored definition
  // conflict like this.
  const document = {
    schemaVersion: 1,
    builtInModels: ["gpt-5.6-sol"],
    modelDefinitions: { "claude/claude-opus-5-5": { maxOutputTokens: 1_000_000 } },
  };
  const env = getSettings({ OPENGENI_ENV: "test", OPENGENI_MODEL_CATALOG_SOURCE: "database" });
  const settings = applyModelCatalogDocument(env, document);
  expect(modelDefinitionProblems(settings)).toContain(
    "claude/claude-opus-5-5: maxOutputTokens: the output limit must be below the context window",
  );
  expect(() => validateModelCatalogSettings(settings)).not.toThrow();
  expect(() =>
    validateModelCatalogSettings(settings, process.env, { refuseInvalidModelDefinitions: true }),
  ).toThrow(/claude\/claude-opus-5-5: maxOutputTokens/u);
  // The model runs with its compiled profile.
  const opus = modelById(
    withClaudeConnectionCatalog(settings, {
      anthropic: { active: true, models: [{ upstreamModelId: "claude-opus-5-5" }] },
    }),
    "organization-anthropic/claude-opus-5-5",
  );
  expect(opus.claudeProfile).toBeUndefined();
  expect(opus.definitionVersion).toBe(
    modelById(
      withClaudeConnectionCatalog(env, {
        anthropic: { active: true, models: [{ upstreamModelId: "claude-opus-5-5" }] },
      }),
      "organization-anthropic/claude-opus-5-5",
    ).definitionVersion,
  );
});

test("a tenant definition never turns on a hosted tool the deployment keeps off", () => {
  const id = `organization-anthropic/${LIVE_ONLY}`;
  const withSearch = (webSearchEnabled: boolean, definition?: object) =>
    modelById(
      withClaudeConnectionCatalog(
        {
          ...withDefinitions(base(), { [`claude/${LIVE_ONLY}`]: LIVE_DEFINITION }),
          webSearchEnabled,
        },
        {
          anthropic: {
            active: true,
            models: [{ upstreamModelId: LIVE_ONLY, ...(definition ? { definition } : {}) }],
          },
        },
      ),
      id,
    );
  const off = withSearch(false);
  expect(off.capabilities.hostedTools.webSearch.runnable).toBe(false);
  const declared = (runnable: boolean) => ({
    capabilities: {
      ...off.capabilities,
      hostedTools: {
        ...off.capabilities.hostedTools,
        webSearch: { upstream: "supported", runnable },
        codeExecution: { upstream: "supported", runnable },
        imageGeneration: { upstream: "supported", runnable },
      },
    },
  });
  // Web search off for the deployment: the tenant cannot turn it on.
  const escalated = withSearch(false, declared(true));
  expect(escalated.hostedWebSearch).toBe(false);
  expect(escalated.capabilities.hostedTools.webSearch.runnable).toBe(false);
  expect(escalated.capabilities.hostedTools.codeExecution.runnable).toBe(false);
  expect(escalated.capabilities.hostedTools.imageGeneration.runnable).toBe(false);
  // Its other declarations still apply.
  expect(escalated.capabilities.reasoning.efforts).toEqual(off.capabilities.reasoning.efforts);
  // On for the deployment: the tenant may keep it or turn it off.
  expect(withSearch(true).hostedWebSearch).toBe(true);
  expect(withSearch(true, declared(true)).hostedWebSearch).toBe(true);
  expect(withSearch(true, declared(false)).hostedWebSearch).toBe(false);
});

test("a more specific capability declaration replaces earlier reasoning patches", () => {
  const id = `organization-anthropic/${LIVE_ONLY}`;
  const deployment = modelById(
    claudeCatalog({ [`claude/${LIVE_ONLY}`]: LIVE_DEFINITION }, [{ upstreamModelId: LIVE_ONLY }]),
    id,
  );
  const tenantCapabilities = {
    ...deployment.capabilities,
    reasoning: {
      ...deployment.capabilities.reasoning,
      efforts: ["low", "medium"],
      defaultEffort: "low",
    },
  };
  const tenant = modelById(
    claudeCatalog({ [`claude/${LIVE_ONLY}`]: LIVE_DEFINITION }, [
      { upstreamModelId: LIVE_ONLY, definition: { capabilities: tenantCapabilities } },
    ]),
    id,
  );
  // The catalog's reasoningEfforts/defaultReasoningEffort patch does not
  // override the tenant's own declaration.
  expect(tenant.capabilities.reasoning.efforts).toEqual(["low", "medium"]);
  expect(tenant.capabilities.reasoning.defaultEffort).toBe("low");
  expect(tenant.claudeProfile?.efforts).toEqual(["low", "medium"]);
  expect(tenant.claudeProfile?.defaultEffort).toBe("low");
  // The deployment's other fields still apply.
  expect(tenant.claudeProfile?.maxOutputTokens).toBe(128_000);
  // A patch at the same level as the declaration still applies over it.
  const patched = modelById(
    claudeCatalog({ [`claude/${LIVE_ONLY}`]: LIVE_DEFINITION }, [
      {
        upstreamModelId: LIVE_ONLY,
        definition: { capabilities: tenantCapabilities, defaultReasoningEffort: "medium" },
      },
    ]),
    id,
  );
  expect(patched.capabilities.reasoning.defaultEffort).toBe("medium");
});

test("a custom model's definition is checked as the catalog resolves it", () => {
  // The deployment narrows this product's window; a tenant output limit
  // that fits the compiled or generic window but not this one is refused.
  const settings = withDefinitions(base(), {
    [`workspace-anthropic/${LIVE_ONLY}`]: { contextWindowTokens: 100_000, maxOutputTokens: 20_000 },
  });
  const tenant = { maxOutputTokens: 150_000 };
  expect(
    customModelDefinitionProblems(settings, {
      scope: "workspace",
      providerKind: "anthropic",
      upstreamModelId: LIVE_ONLY,
      definition: tenant,
    }),
  ).toContain("maxOutputTokens: the output limit must be below the context window");
  // The organization's product id carries no such definition.
  expect(
    customModelDefinitionProblems(settings, {
      scope: "organization",
      providerKind: "anthropic",
      upstreamModelId: LIVE_ONLY,
      definition: tenant,
    }),
  ).toEqual([]);
  // Write-time problems are exactly the ones reading skips the definition for.
  for (const providerKind of ["anthropic", "vercel_gateway", "opper"] as const) {
    for (const definition of [
      { label: "Fine" },
      { autoCompactTokenLimit: 90_000_000 },
      { contextWindowTokens: 50_000, autoCompactTokenLimit: 60_000 },
      { maxOutputTokens: 150_000 },
      { reasoningEfforts: ["low"], defaultReasoningEffort: "low" },
    ] as const) {
      const problems = customModelDefinitionProblems(settings, {
        scope: "workspace",
        providerKind,
        upstreamModelId: LIVE_ONLY,
        definition,
      });
      const read = configuredModels(
        providerKind === "anthropic"
          ? withClaudeConnectionCatalog(
              settings,
              {
                anthropic: {
                  active: true,
                  models: [
                    { upstreamModelId: LIVE_ONLY, definition: { ...definition, label: "Applied" } },
                  ],
                },
              },
              "workspace",
            )
          : providerKind === "vercel_gateway"
            ? withWorkspaceGatewayCatalogProvider(settings, [
                { upstreamModelId: LIVE_ONLY, definition: { ...definition, label: "Applied" } },
              ])
            : withWorkspaceOpperCatalogProvider(settings, [
                { upstreamModelId: LIVE_ONLY, definition: { ...definition, label: "Applied" } },
              ]),
      ).find((model) => model.upstreamModelId === LIVE_ONLY && model.id.startsWith("workspace-"));
      expect(read).toBeDefined();
      expect([providerKind, JSON.stringify(definition), problems.length === 0]).toEqual([
        providerKind,
        JSON.stringify(definition),
        read!.label === "Applied",
      ]);
    }
  }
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

test("a new output limit alone keeps a compiled compaction trigger that still fits", () => {
  for (const upstreamModelId of ["claude-opus-5-5", "claude-opus-5-6"]) {
    const id = `organization-anthropic/${upstreamModelId}`;
    const models = [{ upstreamModelId }];
    const compiled = modelById(claudeCatalog(undefined, models), id);
    expect([upstreamModelId, compiled.autoCompactTokenLimit]).toEqual([upstreamModelId, 300_000]);
    const output = modelById(
      claudeCatalog({ [`claude/${upstreamModelId}`]: { maxOutputTokens: 64_000 } }, models),
      id,
    );
    expect([upstreamModelId, output.claudeProfile?.maxOutputTokens]).toEqual([
      upstreamModelId,
      64_000,
    ]);
    expect([upstreamModelId, output.autoCompactTokenLimit]).toEqual([upstreamModelId, 300_000]);
    expect([upstreamModelId, output.claudeProfile?.autoCompactTokenLimit]).toEqual([
      upstreamModelId,
      300_000,
    ]);
    expect([upstreamModelId, output.effectiveContextWindowTokens]).toEqual([
      upstreamModelId,
      1_000_000 - 64_000,
    ]);
    // A new window is a new model shape: the generic trigger for it applies.
    const window = modelById(
      claudeCatalog(
        {
          [`claude/${upstreamModelId}`]: { contextWindowTokens: 200_000, maxOutputTokens: 32_000 },
        },
        models,
      ),
      id,
    );
    expect([upstreamModelId, window.autoCompactTokenLimit]).toEqual([upstreamModelId, 150_000]);
  }
});

test("a tenant write is refused only for problems its own definition adds", () => {
  // The deployment's own entry no longer fits the compiled 1M window; boot
  // only warns about it, and it is not the tenant's to fix.
  const settings = withDefinitions(base(), {
    "claude/claude-opus-5-5": { maxOutputTokens: 1_000_000 },
  });
  const check = (definition: object) =>
    customModelDefinitionProblems(settings, {
      scope: "organization",
      providerKind: "anthropic",
      upstreamModelId: "claude-opus-5-5",
      definition: ModelDefinitionSchema.parse(definition),
    });
  expect(check({ label: "Mine" })).toEqual([]);
  expect(check({ autoCompactTokenLimit: 300_000 })).toEqual([]);
  // A problem the tenant's own definition brings is still refused.
  const added = check({ contextWindowTokens: 40_000 });
  expect(added.length).toBeGreaterThan(0);
  expect(added).not.toContain("maxOutputTokens: the output limit must be below the context window");
  // The deployment-wide check still reports the deployment's own problem.
  expect(modelDefinitionProblems(settings)).toContain(
    "claude/claude-opus-5-5: maxOutputTokens: the output limit must be below the context window",
  );
});

test("code mode refuses invalid definitions at boot; database mode warns", () => {
  const raw = JSON.stringify({
    modelDefinitions: { "claude/claude-opus-5-5": { maxOutputTokens: 1_000_000 } },
  });
  expect(() => getSettings({ OPENGENI_ENV: "test", OPENGENI_MANAGED_MODELS_JSON: raw })).toThrow(
    /Invalid live model definitions: claude\/claude-opus-5-5: maxOutputTokens/u,
  );
  const env = getSettings({ OPENGENI_ENV: "test", OPENGENI_MODEL_CATALOG_SOURCE: "database" });
  const stored = applyModelCatalogDocument(env, {
    schemaVersion: 1,
    builtInModels: ["gpt-5.6-sol"],
    modelDefinitions: { "claude/claude-opus-5-5": { maxOutputTokens: 1_000_000 } },
  });
  expect(() => validateModelCatalogSettings(stored)).not.toThrow();
});
