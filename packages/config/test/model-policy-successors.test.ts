import { describe, expect, test } from "bun:test";
import {
  applyModelCatalogDocument,
  configuredModels,
  getSettings,
  parseModelCatalogDocument,
  policyPredecessorIdsForModel,
  withCodexCatalogProvider,
} from "../src";

// Catalog-declared newer versions for model policies that include them
// (`policyPredecessorIdsForModel`): read from `supersedes` only, and never
// across a provider route, payer, cost class or residency.

function withEnv<T>(env: NodeJS.ProcessEnv, fn: () => T): T {
  const original = process.env;
  process.env = { OPENGENI_OPENAI_API_KEY: "openai-test-key", ...env };
  try {
    return fn();
  } finally {
    process.env = original;
  }
}

const evidence = {
  source: "operator_declaration",
  reference: "Azure deployment and its SKU",
  verifiedAt: "2026-12-10",
} as const;
const euDataZone = {
  geography: "eu",
  deploymentType: "azure_data_zone",
  regions: ["swedencentral"],
  evidence,
} as const;
const euRegional = { ...euDataZone, deploymentType: "azure_regional" } as const;

function registrySettings(models: readonly Record<string, unknown>[], extra: unknown[] = []) {
  return withEnv(
    {
      OPENGENI_MODEL_PROVIDERS_JSON: JSON.stringify([
        {
          id: "azure-eu",
          api: "responses",
          wireProfile: "azure-openai",
          baseUrl: "https://res.openai.azure.com/openai/v1",
          apiKey: "key",
          residency: euDataZone,
          models,
        },
        ...extra,
      ]),
    },
    () => getSettings(),
  );
}

const codexTemplate = (() => {
  const base = getSettings({
    OPENGENI_MODEL_CATALOG_SOURCE: "code",
    OPENGENI_MODEL_COST_POLICY_JSON: "{}",
    OPENGENI_CODEX_SUBSCRIPTION_ENABLED: "true",
    OPENGENI_OPENAI_MODEL: "codex/gpt-6-sol",
    OPENGENI_OPENAI_ALLOWED_MODELS: "codex/gpt-6-sol",
  });
  const model = configuredModels(withCodexCatalogProvider(base)).find((m) =>
    m.id.startsWith("codex/"),
  )!;
  return {
    capabilities: model.capabilities,
    contextWindowTokens: model.contextWindowTokens,
    effectiveContextWindowTokens: model.effectiveContextWindowTokens,
    autoCompactTokenLimit: model.autoCompactTokenLimit,
    toolOutputTruncationTokens: model.toolOutputTruncationTokens,
  };
})();

const codexModel = (slug: string, extra: Record<string, unknown> = {}) => ({
  id: `codex/${slug}`,
  upstreamModelId: slug,
  ...codexTemplate,
  ...extra,
});

describe("policyPredecessorIdsForModel", () => {
  test("declares GPT-6.3 Astra as a successor only within each built-in route", () => {
    const settings = getSettings({ OPENGENI_ENV: "test" });
    expect(policyPredecessorIdsForModel(settings, "gpt-6.3-astra")).toEqual(["gpt-6.2-astra"]);
    expect(policyPredecessorIdsForModel(settings, "codex/gpt-6.3-astra")).toEqual([
      "codex/gpt-6.2-astra",
    ]);
    expect(policyPredecessorIdsForModel(settings, "gpt-6.2-astra")).toEqual([]);
    const customRoute = { ...settings, openaiBaseUrl: "https://example.com/v1" };
    expect(policyPredecessorIdsForModel(customRoute, "gpt-6.3-astra")).toEqual([]);
    const exactCodex = applyModelCatalogDocument(settings, {
      schemaVersion: 1,
      builtInModels: ["gpt-6-sol"],
      codexModels: [codexModel("gpt-6.3-astra"), codexModel("gpt-6.2-astra")],
    });
    expect(policyPredecessorIdsForModel(exactCodex, "codex/gpt-6.3-astra")).toEqual([]);
  });

  test("a catalog without declarations has no predecessors, so policies stay exact", () => {
    const settings = registrySettings([
      { id: "azure-eu/gpt-6.1-sol", upstreamModelId: "gpt-6.1-sol" },
      { id: "azure-eu/gpt-6.2-sol", upstreamModelId: "gpt-6.2-sol" },
    ]);
    expect(policyPredecessorIdsForModel(settings, "azure-eu/gpt-6.2-sol")).toEqual([]);
    expect(policyPredecessorIdsForModel(settings, "unknown/model")).toEqual([]);
  });

  test("follows declared chains on one route, nearest first, by id, alias or upstream id", () => {
    const settings = registrySettings([
      { id: "azure-eu/gpt-6-sol", upstreamModelId: "gpt-6-sol", aliases: ["sol-6"] },
      { id: "azure-eu/gpt-6.1-sol", upstreamModelId: "gpt-6.1-sol", supersedes: "sol-6" },
      { id: "azure-eu/gpt-6.2-sol", upstreamModelId: "gpt-6.2-sol", supersedes: "gpt-6.1-sol" },
      { id: "azure-eu/gpt-6.2-astra", upstreamModelId: "gpt-6.2-astra" },
    ]);
    expect(policyPredecessorIdsForModel(settings, "azure-eu/gpt-6.2-sol")).toEqual([
      "azure-eu/gpt-6.1-sol",
      "azure-eu/gpt-6-sol",
    ]);
    expect(policyPredecessorIdsForModel(settings, "azure-eu/gpt-6.1-sol")).toEqual([
      "azure-eu/gpt-6-sol",
    ]);
    // Separate families never link.
    expect(policyPredecessorIdsForModel(settings, "azure-eu/gpt-6.2-astra")).toEqual([]);
  });

  test("never crosses a provider route, residency, cost class or payer", () => {
    const settings = registrySettings(
      [
        { id: "azure-eu/gpt-6.1-sol", upstreamModelId: "gpt-6.1-sol" },
        // Same route, another deployment type: a residency change.
        {
          id: "azure-eu/gpt-6.2-sol-regional",
          upstreamModelId: "gpt-6.2-sol-regional",
          residency: euRegional,
          supersedes: "azure-eu/gpt-6.1-sol",
        },
        // Names a model on another provider: not on this route.
        {
          id: "azure-eu/gpt-6.3-sol",
          upstreamModelId: "gpt-6.3-sol",
          supersedes: "azure-global/gpt-6.2-sol",
        },
      ],
      [
        {
          id: "azure-global",
          api: "responses",
          wireProfile: "azure-openai",
          baseUrl: "https://global.openai.azure.com/openai/v1",
          apiKey: "key",
          models: [
            { id: "azure-global/gpt-6.1-sol", upstreamModelId: "gpt-6.1-sol" },
            {
              id: "azure-global/gpt-6.2-sol",
              upstreamModelId: "gpt-6.2-sol",
              // Its own route's older model, but only by an id the other route owns.
              supersedes: "azure-eu/gpt-6.1-sol",
            },
          ],
        },
      ],
    );
    expect(policyPredecessorIdsForModel(settings, "azure-eu/gpt-6.2-sol-regional")).toEqual([]);
    expect(policyPredecessorIdsForModel(settings, "azure-eu/gpt-6.3-sol")).toEqual([]);
    expect(policyPredecessorIdsForModel(settings, "azure-global/gpt-6.2-sol")).toEqual([]);

    // A different cost class on the same route doesn't inherit either.
    const costed = withEnv(
      {
        OPENGENI_MODEL_PROVIDERS_JSON: JSON.stringify([
          {
            id: "azure-eu",
            api: "responses",
            wireProfile: "azure-openai",
            baseUrl: "https://res.openai.azure.com/openai/v1",
            apiKey: "key",
            residency: euDataZone,
            models: [
              { id: "azure-eu/gpt-6.1-sol", upstreamModelId: "gpt-6.1-sol" },
              {
                id: "azure-eu/gpt-6.2-sol",
                upstreamModelId: "gpt-6.2-sol",
                supersedes: "azure-eu/gpt-6.1-sol",
              },
            ],
          },
        ]),
        OPENGENI_MODEL_COST_POLICY_JSON: JSON.stringify({ "azure-eu/gpt-6.1-sol": "free" }),
      },
      () => getSettings(),
    );
    const costs = new Map(configuredModels(costed).map((model) => [model.id, model.cost]));
    expect(costs.get("azure-eu/gpt-6.1-sol")).not.toBe(costs.get("azure-eu/gpt-6.2-sol"));
    expect(policyPredecessorIdsForModel(costed, "azure-eu/gpt-6.2-sol")).toEqual([]);
  });

  test("a catalog resolved again per request reuses the graph built for the same content", () => {
    const settings = registrySettings([
      { id: "azure-eu/gpt-6.1-sol", upstreamModelId: "gpt-6.1-sol" },
      {
        id: "azure-eu/gpt-6.2-sol",
        upstreamModelId: "gpt-6.2-sol",
        supersedes: "azure-eu/gpt-6.1-sol",
      },
    ]);
    expect(policyPredecessorIdsForModel(settings, "azure-eu/gpt-6.2-sol")).toEqual([
      "azure-eu/gpt-6.1-sol",
    ]);
    const started = performance.now();
    for (let index = 0; index < 50; index += 1) {
      expect(policyPredecessorIdsForModel({ ...settings }, "azure-eu/gpt-6.2-sol")).toEqual([
        "azure-eu/gpt-6.1-sol",
      ]);
    }
    // Fifty fresh objects for one catalog cost far less than fifty graph builds.
    expect(performance.now() - started).toBeLessThan(250);
    // Different content builds its own graph.
    const changed = registrySettings([
      { id: "azure-eu/gpt-6.1-sol", upstreamModelId: "gpt-6.1-sol" },
      { id: "azure-eu/gpt-6.2-sol", upstreamModelId: "gpt-6.2-sol" },
    ]);
    expect(policyPredecessorIdsForModel(changed, "azure-eu/gpt-6.2-sol")).toEqual([]);
  });

  test("ignores unknown references and cycles without failing the catalog", () => {
    const settings = registrySettings([
      { id: "azure-eu/a", upstreamModelId: "a", supersedes: "azure-eu/b" },
      { id: "azure-eu/b", upstreamModelId: "b", supersedes: "azure-eu/a" },
      { id: "azure-eu/c", upstreamModelId: "c", supersedes: "azure-eu/missing" },
      { id: "azure-eu/d", upstreamModelId: "d", supersedes: "azure-eu/d" },
      { id: "azure-eu/e", upstreamModelId: "e", supersedes: "azure-eu/a" },
      { id: "azure-eu/f", upstreamModelId: "f", supersedes: "azure-eu/g" },
      { id: "azure-eu/g", upstreamModelId: "g" },
      { id: "azure-eu/h", upstreamModelId: "h", supersedes: "azure-eu/d" },
      { id: "azure-eu/i", upstreamModelId: "i", supersedes: "azure-eu/h" },
    ]);
    // A cycle grants nothing in either direction, nor to a model that leads into it.
    expect(policyPredecessorIdsForModel(settings, "azure-eu/a")).toEqual([]);
    expect(policyPredecessorIdsForModel(settings, "azure-eu/b")).toEqual([]);
    expect(policyPredecessorIdsForModel(settings, "azure-eu/e")).toEqual([]);
    expect(policyPredecessorIdsForModel(settings, "azure-eu/c")).toEqual([]);
    // A self-loop is a cycle too: a model that supersedes it inherits nothing.
    expect(policyPredecessorIdsForModel(settings, "azure-eu/d")).toEqual([]);
    expect(policyPredecessorIdsForModel(settings, "azure-eu/h")).toEqual([]);
    expect(policyPredecessorIdsForModel(settings, "azure-eu/i")).toEqual([]);
    expect(policyPredecessorIdsForModel(settings, "azure-eu/f")).toEqual(["azure-eu/g"]);
  });

  test("a database catalog declares Codex chains that reach retired models", () => {
    const settings = applyModelCatalogDocument(
      withEnv(
        { OPENGENI_MODEL_CATALOG_SOURCE: "database", OPENGENI_CODEX_SUBSCRIPTION_ENABLED: "true" },
        () => getSettings(),
      ),
      parseModelCatalogDocument({
        schemaVersion: 1,
        builtInModels: ["gpt-6-luna"],
        codexModels: [
          codexModel("gpt-6.2-sol", { supersedes: "codex/gpt-6.1-sol" }),
          codexModel("gpt-6.1-sol", { supersedes: "gpt-6-sol", retired: true }),
          codexModel("gpt-6-sol"),
          codexModel("gpt-6-luna"),
        ],
      }),
    );
    expect(policyPredecessorIdsForModel(settings, "codex/gpt-6.2-sol")).toEqual([
      "codex/gpt-6.1-sol",
      "codex/gpt-6-sol",
    ]);
    expect(policyPredecessorIdsForModel(settings, "codex/gpt-6-luna")).toEqual([]);
  });

  test("curated gateway entries declare predecessors by upstream id", () => {
    const settings = applyModelCatalogDocument(
      withEnv(
        { OPENGENI_MODEL_CATALOG_SOURCE: "database", OPENGENI_VERCEL_AI_GATEWAY_API_KEY: "gw" },
        () => getSettings(),
      ),
      parseModelCatalogDocument({
        schemaVersion: 1,
        builtInModels: ["gpt-6-luna"],
        gatewayModels: [
          {
            productId: "gateway/example/model-1",
            workspaceProductId: "workspace-gateway/example/model-1",
            upstreamModelId: "example/model-1",
            label: "Model 1",
            providers: ["example"],
          },
          {
            productId: "gateway/example/model-2",
            workspaceProductId: "workspace-gateway/example/model-2",
            upstreamModelId: "example/model-2",
            label: "Model 2",
            providers: ["example"],
            supersedes: "example/model-1",
          },
        ],
      }),
    );
    const ids = configuredModels(settings).map((model) => model.id);
    const newer = ids.find((id) => id.endsWith("example/model-2"))!;
    const older = ids.find((id) => id.endsWith("example/model-1"))!;
    expect(policyPredecessorIdsForModel(settings, newer)).toEqual([older]);
  });

  test("the declaration is policy metadata only: it never changes executable identity", () => {
    const plain = registrySettings([
      { id: "azure-eu/gpt-6.1-sol", upstreamModelId: "gpt-6.1-sol" },
      { id: "azure-eu/gpt-6.2-sol", upstreamModelId: "gpt-6.2-sol" },
    ]);
    const declared = registrySettings([
      { id: "azure-eu/gpt-6.1-sol", upstreamModelId: "gpt-6.1-sol" },
      { id: "azure-eu/gpt-6.2-sol", upstreamModelId: "gpt-6.2-sol", supersedes: "gpt-6.1-sol" },
    ]);
    const version = (settings: ReturnType<typeof getSettings>) =>
      configuredModels(settings).find((model) => model.id === "azure-eu/gpt-6.2-sol")!
        .definitionVersion;
    expect(version(declared)).toBe(version(plain));
  });
});
