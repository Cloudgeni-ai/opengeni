import { describe, expect, test } from "bun:test";
import {
  azureDeploymentPriceBps,
  calculateModelListUsageCostBreakdown,
  calculateModelUsageCostBreakdown,
  configuredModelListPricingSchedules,
  configuredModelPricingSchedules,
  configuredModels,
  defaultModelPricing,
  getSettings,
  modelListPriceKnown,
  organizationConnectedModelListPrice,
  reviewedAzureDataZonePriceBps,
  reviewedModelListPricing,
  servedModelPricingSchedules,
  withOrganizationDirectCatalogProvider,
  ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX,
  ORGANIZATION_OPENAI_MODEL_ID_PREFIX,
  type Settings,
} from "../src";

// The same usage, priced under each Azure deployment type. 100K input of
// which 40K cached, 10K output: below the 272K long-context threshold.
const usage = {
  inputTokens: 100_000,
  outputTokens: 10_000,
  totalTokens: 110_000,
  inputTokensDetails: { cached_tokens: 40_000 },
};
const longUsage = { inputTokens: 300_000, outputTokens: 10_000, totalTokens: 310_000 };

const base = getSettings({ OPENGENI_ENV: "test" });

const evidence = {
  source: "operator_declaration",
  reference: "Azure deployment and its SKU",
  verifiedAt: "2026-12-09",
} as const;
const declarations = {
  global: { geography: "global", deploymentType: "azure_global", regions: [], evidence },
  dataZoneUs: { geography: "us", deploymentType: "azure_data_zone", regions: [], evidence },
  dataZoneEu: {
    geography: "eu",
    deploymentType: "azure_data_zone",
    regions: ["swedencentral"],
    evidence,
  },
  regional: {
    geography: "eu",
    deploymentType: "azure_regional",
    regions: ["swedencentral"],
    evidence,
  },
} as const;

/** A built-in Azure deployment of `model`, declared (or not) with a deployment type. */
function builtinAzure(
  model: string,
  declaration?: (typeof declarations)[keyof typeof declarations],
  extra: Partial<Settings> = {},
): Settings {
  return {
    ...base,
    openaiProvider: "azure",
    azureOpenaiBaseUrl: "https://res.openai.azure.com/openai/v1",
    azureOpenaiApiKey: "azure-key",
    openaiModel: model,
    openaiAllowedModels: model,
    ...(declaration ? { builtinModelResidencyJson: JSON.stringify({ [model]: declaration }) } : {}),
    ...extra,
  };
}

function cost(settings: Settings, model: string, input = usage) {
  return calculateModelUsageCostBreakdown(settings, model, input).providerCostMicros;
}

describe("Azure usage is priced by the deployment type that serves it", () => {
  test("GPT-6.3 Astra does not inherit unverified Microsoft SKU rates", () => {
    const id = "gpt-6.3-astra";
    for (const declaration of Object.values(declarations)) {
      const settings = builtinAzure(id, declaration);
      expect(azureDeploymentPriceBps(id, declaration)).toBeNull();
      expect(servedModelPricingSchedules(settings)[id]).toBeUndefined();
      expect(configuredModelListPricingSchedules(settings)[id]).toBeUndefined();
    }
    expect(servedModelPricingSchedules(builtinAzure(id))[id]).toBeUndefined();
  });

  test("built-in deployments: Global and undeclared at the catalogue rate, Data Zone by zone, Regional unknown", () => {
    const model = "gpt-6.2-sol";
    const global = cost(builtinAzure(model, declarations.global), model);
    // $2 input, $0.10 cached, $10 output per 1M: 60K*2 + 40K*0.1 + 10K*10.
    expect(global).toBe(120_000 + 4_000 + 100_000);
    // The explicit default: an Azure deployment without a declared type is Global Standard.
    expect(cost(builtinAzure(model), model)).toBe(global);
    expect(cost(builtinAzure(model, declarations.dataZoneUs), model)).toBe(
      132_000 + 4_400 + 110_000,
    );
    expect(cost(builtinAzure(model, declarations.dataZoneEu), model)).toBe(
      144_000 + 4_800 + 120_000,
    );
    // Azure publishes no Regional Standard rate for GPT-6 models: no price, not a borrowed one.
    const regional = builtinAzure(model, declarations.regional);
    expect(servedModelPricingSchedules(regional)[model]).toBeUndefined();
    expect(() => cost(regional, model)).toThrow();
  });

  test("the long-context tier and cache writes carry the same uplift", () => {
    const model = "gpt-6.2-sol";
    const eu = servedModelPricingSchedules(builtinAzure(model, declarations.dataZoneEu))[model]!;
    const catalogue = defaultModelPricing[model]!;
    expect(eu.default.cacheWriteMicrosPerMillionTokens).toBe(
      (catalogue.default.cacheWriteMicrosPerMillionTokens! * 12) / 10,
    );
    expect(eu.inputTokenTiers![0]!.pricing.inputMicrosPerMillionTokens).toBe(4_800_000);
    expect(eu.inputTokenTiers![0]!.pricing.outputMicrosPerMillionTokens).toBe(18_000_000);
    expect(cost(builtinAzure(model, declarations.dataZoneEu), model, longUsage)).toBe(
      Math.round(cost(builtinAzure(model, declarations.global), model, longUsage) * 1.2),
    );
  });

  test("GPT-5.6 Data Zone is +10% in both zones", () => {
    const model = "gpt-5.6-sol";
    const global = cost(builtinAzure(model, declarations.global), model);
    expect(cost(builtinAzure(model, declarations.dataZoneUs), model)).toBe(
      Math.round(global * 1.1),
    );
    expect(cost(builtinAzure(model, declarations.dataZoneEu), model)).toBe(
      Math.round(global * 1.1),
    );
  });

  test("an operator's explicit rate is that deployment's price and is never re-priced", () => {
    const model = "gpt-6.2-sol";
    const explicit = {
      [model]: {
        inputMicrosPerMillionTokens: 3_000_000,
        cachedInputMicrosPerMillionTokens: 300_000,
        outputMicrosPerMillionTokens: 12_000_000,
      },
    };
    const settings = builtinAzure(model, declarations.dataZoneEu, {
      modelPricingJson: JSON.stringify(explicit),
    });
    expect(cost(settings, model)).toBe(180_000 + 12_000 + 120_000);
    // A Regional deployment with its own rate is priced, not refused.
    const regional = builtinAzure(model, declarations.regional, {
      modelPricingJson: JSON.stringify(explicit),
    });
    expect(cost(regional, model)).toBe(180_000 + 12_000 + 120_000);
  });

  test("the model's definition keeps its catalogue schedule, so accepted turns are unaffected", () => {
    const model = "gpt-6.2-sol";
    for (const declaration of Object.values(declarations)) {
      const settings = builtinAzure(model, declaration);
      const configured = configuredModels(settings).find((candidate) => candidate.id === model)!;
      expect(configured.pricing).toEqual(defaultModelPricing[model]);
      expect(configuredModelPricingSchedules(settings)[model]).toEqual(defaultModelPricing[model]);
    }
  });

  test("OpenAI's own API is never re-priced, whatever is declared", () => {
    const model = "gpt-6.2-sol";
    const openai = {
      ...base,
      openaiApiKey: "sk-test",
      openaiModel: model,
      openaiAllowedModels: model,
    } satisfies Settings;
    expect(servedModelPricingSchedules(openai)[model]).toEqual(defaultModelPricing[model]);
  });
});

describe("connected Azure deployments are priced by their declared deployment type", () => {
  const endpoint = "https://resource.openai.azure.com/openai/v1";
  function organizationAzure(
    azureDeployment?: "global" | "data_zone_us" | "data_zone_eu" | "regional",
  ): Settings {
    const models = [
      {
        upstreamModelId: "terra-deployment",
        listPricingModelId: "gpt-6.1-terra",
        ...(azureDeployment ? { listPricingAzureDeployment: azureDeployment } : {}),
      },
    ];
    return withOrganizationDirectCatalogProvider(base, "azure_openai", { endpoint, models });
  }
  const id = `${ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX}terra-deployment`;
  const listCost = (settings: Settings) =>
    calculateModelListUsageCostBreakdown(settings, id, usage).providerCostMicros;

  test("the same usage under each deployment type", () => {
    // GPT-6.1 Terra: $1 input, $0.05 cached, $5 output per 1M.
    const global = 60_000 + 2_000 + 50_000;
    expect(listCost(organizationAzure())).toBe(global);
    expect(listCost(organizationAzure("global"))).toBe(global);
    expect(listCost(organizationAzure("data_zone_us"))).toBe(66_000 + 2_200 + 55_000);
    expect(listCost(organizationAzure("data_zone_eu"))).toBe(72_000 + 2_400 + 60_000);
    const regional = organizationAzure("regional");
    expect(configuredModelListPricingSchedules(regional)[id]).toBeUndefined();
    expect(modelListPriceKnown(regional, id)).toBe(false);
  });

  test("administrators see the deployment type and whether it has a known rate", () => {
    for (const [azureDeployment, known] of [
      ["data_zone_eu", true],
      ["regional", false],
    ] as const) {
      expect(
        organizationConnectedModelListPrice(base, "azure_openai", {
          upstreamModelId: "terra-deployment",
          listPricingModelId: "gpt-6.1-terra",
          listPricingAzureDeployment: azureDeployment,
        }),
      ).toEqual({
        listPrice: { basis: "model", modelId: "gpt-6.1-terra", azureDeployment },
        listPriceKnown: known,
      });
    }
  });

  test("an OpenAI connection ignores a deployment type", () => {
    const models = [
      {
        upstreamModelId: "gpt-6.1-terra",
        listPricingModelId: "gpt-6.1-terra",
        listPricingAzureDeployment: "data_zone_eu" as const,
      },
    ];
    const settings = withOrganizationDirectCatalogProvider(base, "openai", { models });
    expect(
      configuredModelListPricingSchedules(settings)[
        `${ORGANIZATION_OPENAI_MODEL_ID_PREFIX}gpt-6.1-terra`
      ],
    ).toEqual(reviewedModelListPricing["gpt-6.1-terra"]);
  });
});

describe("the reviewed Azure deployment-type rates", () => {
  test("every reviewed model has a catalogue rate, and only US and EU zones are listed", () => {
    for (const [model, zones] of Object.entries(reviewedAzureDataZonePriceBps)) {
      expect(defaultModelPricing[model] ?? reviewedModelListPricing[model]).toBeDefined();
      expect(Object.keys(zones).sort()).toEqual(["eu", "us"]);
    }
  });

  test("unverified combinations stay unknown", () => {
    const dataZone = (geography: "us" | "eu" | "other" | "unknown" | "global") =>
      ({ deploymentType: "azure_data_zone", geography }) as const;
    expect(azureDeploymentPriceBps("gpt-6.1-terra", dataZone("other"))).toBeNull();
    expect(azureDeploymentPriceBps("gpt-6.1-terra", dataZone("unknown"))).toBeNull();
    expect(azureDeploymentPriceBps("not-reviewed", dataZone("eu"))).toBeNull();
    expect(
      azureDeploymentPriceBps("gpt-6.1-terra", {
        deploymentType: "azure_regional",
        geography: "eu",
      }),
    ).toBeNull();
    expect(
      azureDeploymentPriceBps("not-reviewed", {
        deploymentType: "azure_global",
        geography: "global",
      }),
    ).toBe(10_000);
  });
});
