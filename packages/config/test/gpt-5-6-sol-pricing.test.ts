import { describe, expect, test } from "bun:test";
import {
  calculateModelUsageCostBreakdown,
  configuredModelListPricingSchedules,
  configuredModelPricing,
  configuredModels,
  getSettings,
  ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX,
  ORGANIZATION_OPENAI_MODEL_ID_PREFIX,
  servedModelPricingSchedules,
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
