import { describe, expect, test } from "bun:test";

import {
  configuredModelListPricingSchedules,
  configuredModelPricingSchedules,
  configuredModels,
  deploymentModelListPriceKnown,
  deploymentModelListPricesKnown,
  deploymentModelListPriceTargets,
  getSettings,
  modelListPriceKnown,
  ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX,
  servedModelPricingSchedules,
  withOrganizationDirectCatalogProvider,
  type Settings,
  type WorkspaceModelKeyListPrice,
} from "../src";

// A self-hosted deployment names its Azure OpenAI deployments in
// OPENGENI_OPENAI_ALLOWED_MODELS; their ids match no catalogue rate, so their
// usage is unpriced. An organization's price for such a model fills only that
// gap: an operator OPENGENI_MODEL_PRICING_JSON entry or a catalogue rate
// always wins, it never prices a debit, and it changes no model definition.

const DEPLOYMENT = "reasoning-deployment";
const CUSTOM = {
  inputMicrosPerMillionTokens: 3_000_000,
  cachedInputMicrosPerMillionTokens: 300_000,
  cacheWriteMicrosPerMillionTokens: 3_750_000,
  outputMicrosPerMillionTokens: 15_000_000,
};
const base = getSettings({ OPENGENI_ENV: "test" });

/** A deployment serving its own Azure OpenAI deployments by name. */
function selfHostedAzure(extra: Partial<Settings> = {}): Settings {
  return {
    ...base,
    openaiProvider: "azure",
    azureOpenaiBaseUrl: "https://res.openai.azure.com/openai/v1",
    azureOpenaiApiKey: "azure-key",
    openaiModel: DEPLOYMENT,
    openaiAllowedModels: `${DEPLOYMENT},gpt-6-astra`,
    ...extra,
  };
}

function priced(settings: Settings, prices: Record<string, WorkspaceModelKeyListPrice>): Settings {
  return { ...settings, organizationDeploymentModelListPrices: prices };
}

describe("an organization's price for a deployment model", () => {
  test("a deployment name matching no catalogue rate is listed as unpriced", () => {
    const settings = selfHostedAzure();
    expect(modelListPriceKnown(settings, DEPLOYMENT)).toBe(false);
    const targets = deploymentModelListPriceTargets(settings);
    expect(targets.find((model) => model.id === DEPLOYMENT)).toEqual({
      id: DEPLOYMENT,
      label: expect.any(String),
      upstreamModelId: DEPLOYMENT,
      azureOpenAI: true,
      deploymentPriced: false,
    });
    expect(targets.find((model) => model.id === "gpt-6-astra")?.deploymentPriced).toBe(true);
  });

  test("its own rate prices usage estimates only, never a debit", () => {
    const settings = priced(selfHostedAzure(), {
      [DEPLOYMENT]: { basis: "custom", pricing: CUSTOM },
    });
    expect(configuredModelListPricingSchedules(settings)[DEPLOYMENT]?.default).toEqual(CUSTOM);
    expect(modelListPriceKnown(settings, DEPLOYMENT)).toBe(true);
    // Debit and served prices are untouched: a credit-charging model still
    // needs an operator price.
    expect(configuredModelPricingSchedules(settings)[DEPLOYMENT]).toBeUndefined();
    expect(servedModelPricingSchedules(settings)[DEPLOYMENT]).toBeUndefined();
    // Nor is it part of the model's definition, so accepted turns keep running.
    const version = (candidate: Settings) =>
      configuredModels(candidate).find((model) => model.id === DEPLOYMENT)?.definitionVersion;
    expect(version(settings)).toBe(version(selfHostedAzure()));
  });

  test("a base model is priced like a connected Azure deployment of it, at its deployment type", () => {
    const connected = (azureDeployment?: "data_zone_eu") =>
      configuredModelListPricingSchedules(
        withOrganizationDirectCatalogProvider(base, "azure_openai", {
          endpoint: "https://res.openai.azure.com/openai/v1",
          models: [
            {
              upstreamModelId: "connected",
              listPricingModelId: "gpt-6-astra",
              ...(azureDeployment ? { listPricingAzureDeployment: azureDeployment } : {}),
            } as { upstreamModelId: string },
          ],
        }),
      )[`${ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX}connected`];
    const global = priced(selfHostedAzure(), {
      [DEPLOYMENT]: { basis: "model", modelId: "gpt-6-astra" },
    });
    expect(connected()).toBeDefined();
    expect(configuredModelListPricingSchedules(global)[DEPLOYMENT]).toEqual(connected()!);
    const dataZone = priced(selfHostedAzure(), {
      [DEPLOYMENT]: { basis: "model", modelId: "gpt-6-astra", azureDeployment: "data_zone_eu" },
    });
    expect(configuredModelListPricingSchedules(dataZone)[DEPLOYMENT]).toEqual(
      connected("data_zone_eu")!,
    );
    expect(configuredModelListPricingSchedules(dataZone)[DEPLOYMENT]).not.toEqual(connected()!);
    // A base model without a known rate leaves the model unpriced.
    expect(
      deploymentModelListPriceKnown(selfHostedAzure(), DEPLOYMENT, {
        basis: "model",
        modelId: "no-such-model",
      }),
    ).toBe(false);
  });

  test("an operator OPENGENI_MODEL_PRICING_JSON entry by deployment name comes first", () => {
    const operator = {
      inputMicrosPerMillionTokens: 1_000_000,
      outputMicrosPerMillionTokens: 2_000_000,
    };
    const settings = selfHostedAzure({
      modelPricingJson: JSON.stringify({ [DEPLOYMENT]: operator }),
    });
    expect(
      deploymentModelListPriceTargets(settings).find((model) => model.id === DEPLOYMENT)
        ?.deploymentPriced,
    ).toBe(true);
    const withOrganization = priced(settings, {
      [DEPLOYMENT]: { basis: "custom", pricing: CUSTOM },
    });
    expect(
      configuredModelListPricingSchedules(withOrganization)[DEPLOYMENT]?.default,
    ).toMatchObject(operator);
  });

  test("a catalogue rate comes first too", () => {
    const settings = selfHostedAzure();
    const catalogue = configuredModelListPricingSchedules(settings)["gpt-6-astra"];
    expect(catalogue).toBeDefined();
    expect(
      configuredModelListPricingSchedules(
        priced(settings, { "gpt-6-astra": { basis: "custom", pricing: CUSTOM } }),
      )["gpt-6-astra"],
    ).toEqual(catalogue!);
  });

  test("a model the deployment charges for keeps its served price, even with no list rate", () => {
    // An operator Azure deployment of a catalogue model, list-priced from a
    // base model with no verified Azure rate: it has a served (debit) price
    // but no list rate. The organization's price must not stand in for the
    // provider-cost estimate the served price gives it.
    const settings = getSettings({
      OPENGENI_ENV: "test",
      OPENGENI_MODEL_PROVIDERS_JSON: JSON.stringify([
        {
          id: "operator-azure",
          api: "responses",
          wireProfile: "azure-openai",
          baseUrl: "https://res.openai.azure.com/openai/v1",
          apiKey: "azure-key",
          models: [{ id: "gpt-6-astra", listPricingModelId: "gpt-6.3-astra" }],
        },
      ]),
    });
    expect(servedModelPricingSchedules(settings)["gpt-6-astra"]).toBeDefined();
    expect(configuredModelListPricingSchedules(settings)["gpt-6-astra"]).toBeUndefined();
    expect(
      deploymentModelListPriceTargets(settings).find((model) => model.id === "gpt-6-astra")
        ?.deploymentPriced,
    ).toBe(true);
    expect(
      configuredModelListPricingSchedules(
        priced(settings, { "gpt-6-astra": { basis: "custom", pricing: CUSTOM } }),
      )["gpt-6-astra"],
    ).toBeUndefined();
  });

  test("a saved price stops applying once the deployment bills through Stripe", () => {
    const prices = { [DEPLOYMENT]: { basis: "custom", pricing: CUSTOM } } as const;
    expect(
      configuredModelListPricingSchedules(priced(selfHostedAzure(), prices))[DEPLOYMENT],
    ).toBeDefined();
    const stripe = priced(selfHostedAzure({ billingMode: "stripe" }), prices);
    expect(configuredModelListPricingSchedules(stripe)[DEPLOYMENT]).toBeUndefined();
    expect(modelListPriceKnown(stripe, DEPLOYMENT)).toBe(false);
  });

  test("every stored price is resolved in one pass, the same as one at a time", () => {
    const settings = selfHostedAzure({ openaiAllowedModels: `${DEPLOYMENT},other,gpt-6-astra` });
    const prices: Record<string, WorkspaceModelKeyListPrice> = {
      [DEPLOYMENT]: { basis: "custom", pricing: CUSTOM },
      other: { basis: "model", modelId: "gpt-6.3-astra" },
    };
    const known = deploymentModelListPricesKnown(settings, prices);
    for (const [id, price] of Object.entries(prices))
      expect(known.has(id)).toBe(deploymentModelListPriceKnown(settings, id, price));
    expect(known.has(DEPLOYMENT)).toBe(true);
    expect(known.has("other")).toBe(false);
  });

  test("it never prices a model the organization or a workspace connected", () => {
    const connected = withOrganizationDirectCatalogProvider(selfHostedAzure(), "azure_openai", {
      endpoint: "https://res.openai.azure.com/openai/v1",
      models: [{ upstreamModelId: "org-deployment" }],
    });
    const id = `${ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX}org-deployment`;
    expect(modelListPriceKnown(connected, id)).toBe(false);
    expect(
      modelListPriceKnown(priced(connected, { [id]: { basis: "custom", pricing: CUSTOM } }), id),
    ).toBe(false);
    expect(deploymentModelListPriceTargets(connected).map((model) => model.id)).not.toContain(id);
  });
});
