import { describe, expect, test } from "bun:test";
import {
  assertTurnExecutionPolicyMatchesConfigV1,
  calculateModelUsageCostBreakdown,
  configuredModelListPricingSchedules,
  configuredModelPricing,
  configuredModels,
  getSettings,
  ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX,
  ORGANIZATION_OPENAI_MODEL_ID_PREFIX,
  resolveTurnExecutionPolicyV1,
  servedModelPricingSchedules,
  TurnExecutionPolicyDefinitionMismatchError,
  withOrganizationDirectCatalogProvider,
  type Settings,
} from "../src";

const id = "gpt-5.6-sol";
const base: Settings = { ...getSettings({ OPENGENI_ENV: "test" }), openaiApiKey: "key" };
const openai: Settings = { ...base, openaiModel: id, openaiAllowedModels: id };
const azure: Settings = {
  ...openai,
  openaiProvider: "azure",
  azureOpenaiBaseUrl: "https://res.openai.azure.com/openai/v1",
  azureOpenaiApiKey: "key",
};
const million = { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 };
const short = { inputTokens: 100_000, outputTokens: 100_000, totalTokens: 200_000 };

const rates = (input: number, cached: number, write: number, output: number) => ({
  inputMicrosPerMillionTokens: input,
  cachedInputMicrosPerMillionTokens: cached,
  cacheWriteMicrosPerMillionTokens: write,
  outputMicrosPerMillionTokens: output,
  marginBps: 500,
});
const openaiSchedule = {
  default: rates(5_000_000, 500_000, 6_250_000, 30_000_000),
  inputTokenTiers: [
    {
      minimumInputTokens: 272_001,
      pricing: rates(10_000_000, 1_000_000, 12_500_000, 45_000_000),
    },
  ],
};
const azureSchedule = {
  default: rates(4_000_000, 400_000, 5_000_000, 20_000_000),
  inputTokenTiers: [
    { minimumInputTokens: 272_001, pricing: rates(8_000_000, 800_000, 10_000_000, 30_000_000) },
  ],
};
const digest = (settings: Settings) =>
  configuredModels(settings).find((model) => model.id === id)!.definitionVersion;

describe("GPT-5.6 Sol", () => {
  test("OpenAI's API is charged at OpenAI's list price", () => {
    expect(servedModelPricingSchedules(openai)[id]).toEqual(openaiSchedule);
    expect(calculateModelUsageCostBreakdown(openai, id, short)).toMatchObject({
      providerCostMicros: 3_500_000,
      creditCostMicros: 3_675_000,
    });
    expect(calculateModelUsageCostBreakdown(openai, id, million).providerCostMicros).toBe(
      10_000_000,
    );
  });

  test("Azure keeps its own list price in every view", () => {
    expect(servedModelPricingSchedules(azure)[id]).toEqual(azureSchedule);
    expect(configuredModelListPricingSchedules(azure)[id]).toEqual(azureSchedule);
    expect(configuredModelPricing(azure)[id]).toEqual(azureSchedule.default);
    expect(configuredModels(azure)[0]!.pricing).toEqual(azureSchedule);
  });

  test("a connected model priced from it follows the provider that serves it", () => {
    const models = [{ upstreamModelId: "sol-deployment", listPricingModelId: id }];
    const onAzure = withOrganizationDirectCatalogProvider(base, "azure_openai", {
      endpoint: "https://res.openai.azure.com/openai/v1",
      models,
    });
    const onOpenai = withOrganizationDirectCatalogProvider(base, "openai", { models });
    expect(
      configuredModelListPricingSchedules(onAzure)[
        `${ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX}sol-deployment`
      ],
    ).toEqual(azureSchedule);
    expect(
      configuredModelListPricingSchedules(onOpenai)[
        `${ORGANIZATION_OPENAI_MODEL_ID_PREFIX}sol-deployment`
      ],
    ).toEqual(openaiSchedule);
  });

  test("an organization's price for the deployment's own Azure model keeps Azure's rate", () => {
    const settings: Settings = {
      ...azure,
      openaiModel: "my-deployment",
      openaiAllowedModels: "my-deployment",
      organizationDeploymentModelListPrices: { "my-deployment": { basis: "model", modelId: id } },
    };
    expect(configuredModelListPricingSchedules(settings)["my-deployment"]).toEqual(azureSchedule);
  });

  test("an operator's own price is unchanged on either provider", () => {
    const own = { [id]: rates(4_000_000, 400_000, 5_000_000, 20_000_000) };
    for (const provider of [openai, azure]) {
      const settings = { ...provider, modelPricingJson: JSON.stringify(own) };
      expect(servedModelPricingSchedules(settings)[id]).toEqual({ default: own[id]! });
    }
  });

  test("a registry provider that calls OpenAI beside a built-in Azure pays OpenAI's price", () => {
    const settings: Settings = {
      ...azure,
      openaiModel: "gpt-6-sol",
      openaiAllowedModels: "gpt-6-sol",
      modelProvidersJson: JSON.stringify([
        {
          id: "direct-openai",
          label: "OpenAI",
          kind: "api-key",
          api: "responses",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "key",
          models: [{ id }],
        },
      ]),
    };
    expect(servedModelPricingSchedules(settings)[id]).toEqual(openaiSchedule);
  });

  // An accepted turn may wait or recover across the upgrade under a definition
  // that is only recomputed when it is checked.
  test("turns accepted under an older definition still run", () => {
    const expected = { modelId: id, reasoningEffort: "medium" as const };
    const accept = (settings: Settings) =>
      resolveTurnExecutionPolicyV1(settings, {
        modelId: id,
        requestedModelId: id,
        modelSource: "explicit",
        reasoningEffort: "medium",
        reasoningSource: "explicit",
      });
    const older = (settings: Settings) => ({
      ...accept(settings),
      definitionVersion: accept({ ...settings, modelToolOutputTruncationTokens: 10_000 })
        .definitionVersion,
    });
    // A provider may know the model by another name.
    const renamed: Settings = {
      ...base,
      openaiModel: "gpt-6-sol",
      openaiAllowedModels: "gpt-6-sol",
      modelProvidersJson: JSON.stringify([
        {
          id: "proxy",
          label: "Proxy",
          kind: "api-key",
          api: "responses",
          baseUrl: "https://proxy.example.test/v1",
          apiKey: "key",
          models: [{ id, upstreamModelId: `openai/${id}` }],
        },
      ]),
    };
    for (const settings of [openai, renamed]) {
      expect(older(settings).definitionVersion).not.toBe(accept(settings).definitionVersion);
      expect(() =>
        assertTurnExecutionPolicyMatchesConfigV1(settings, older(settings), expected),
      ).not.toThrow();
    }

    // An operator's equal price is that operator's own declaration.
    const own = { ...openai, modelPricingJson: JSON.stringify({ [id]: openaiSchedule.default }) };
    expect(() => assertTurnExecutionPolicyMatchesConfigV1(own, older(openai), expected)).toThrow(
      TurnExecutionPolicyDefinitionMismatchError,
    );
  });

  // The digests the previous release computes. Old and new processes accept
  // each other's turns only while these stay equal.
  test("the price change does not change the model definition", () => {
    expect(digest(openai)).toBe(
      "sha256:5ad8203f777b56939db6f8da115fbacb7fc9e0b751beb1f21f8484e30f374299",
    );
    expect(digest(azure)).toBe(
      "sha256:87c325913e15580a75a0659b00d2e136dbfd9ccf19cbba04e6b0a6cdb1bb1cc1",
    );
    const explicit = { [id]: openaiSchedule.default };
    expect(digest({ ...openai, modelPricingJson: JSON.stringify(explicit) })).toBe(
      "sha256:a5c051c4e3c2b894647edb2e4815a10bc2c107f11360f7597ca40ec6fc916740",
    );
  });
});
