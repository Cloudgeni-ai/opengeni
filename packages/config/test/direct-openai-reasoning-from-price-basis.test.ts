import { describe, expect, test } from "bun:test";

import {
  configuredModels,
  getSettings,
  ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX,
  ORGANIZATION_OPENAI_MODEL_ID_PREFIX,
  withDirectModelProviders,
  withOrganizationAzureOpenAICatalogProvider,
  withOrganizationDirectCatalogProvider,
} from "../src";

const ENDPOINT = "https://contoso.openai.azure.com/openai/v1";

function base() {
  return getSettings({ OPENGENI_ENV: "test", OPENGENI_OPENAI_API_KEY: "sk-deployment" });
}

const OWN_RATE = {
  listPricing: {
    inputMicrosPerMillionTokens: 1,
    cachedInputMicrosPerMillionTokens: 1,
    outputMicrosPerMillionTokens: 1,
  },
};

describe("direct OpenAI and Azure models priced as a reviewed GPT model", () => {
  test("an organization OpenAI model takes the reviewed model's reasoning control", () => {
    const settings = base();
    const models = configuredModels(
      withOrganizationDirectCatalogProvider(settings, "openai", {
        models: [
          { upstreamModelId: "ft:gpt-6-luna:acme", listPricingModelId: "gpt-6-luna" },
          { upstreamModelId: "plain" },
          { upstreamModelId: "priced-other", listPricingModelId: "claude-haiku-5-5" },
          { upstreamModelId: "own-rate", ...OWN_RATE },
        ] as never,
      }),
    );
    const reasoning = (model: string) =>
      models.find((candidate) => candidate.id === `${ORGANIZATION_OPENAI_MODEL_ID_PREFIX}${model}`)!
        .capabilities.reasoning;
    const reviewed = reasoning("ft:gpt-6-luna:acme");
    expect(reviewed.runnable).toBe(true);
    expect(reviewed.upstream).toBe("supported");
    expect(reviewed.efforts.length).toBeGreaterThan(0);
    expect(reviewed.defaultEffort).toBe(settings.openaiReasoningEffort);
    // Nothing is inferred from an arbitrary name, a basis outside the reviewed
    // GPT families, or an explicit rate.
    for (const model of ["plain", "priced-other", "own-rate"]) {
      expect(reasoning(model).runnable).toBe(false);
      expect(reasoning(model).efforts).toEqual([]);
    }
  });

  test("an organization Azure deployment keeps its reasoning control with or without a basis", () => {
    const models = configuredModels(
      withOrganizationAzureOpenAICatalogProvider(base(), {
        endpoint: ENDPOINT,
        models: [
          { upstreamModelId: "captions", listPricingModelId: "gpt-6-luna" },
          { upstreamModelId: "plain" },
        ] as never,
      }),
    );
    for (const deployment of ["captions", "plain"]) {
      expect(
        models.find(
          (model) => model.id === `${ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX}${deployment}`,
        )!.capabilities.reasoning.runnable,
      ).toBe(true);
    }
  });

  for (const provider of ["openai", "azure_openai"] as const) {
    test(`a workspace ${provider} key priced as a reviewed GPT model takes its reasoning control`, () => {
      const connectionId = crypto.randomUUID();
      const workspace = (listPrice: { basis: "model"; modelId: string } | null) =>
        configuredModels(
          withDirectModelProviders(base(), [
            {
              id: connectionId,
              version: 1,
              subjectId: null,
              kind: "api_key",
              status: "active",
              providerDomain: provider === "openai" ? "api.openai.com" : "contoso.openai.azure.com",
              metadata: {
                credentialRole: provider === "openai" ? "direct_openai" : "direct_azure_openai",
                directModelProvider: {
                  provider,
                  model: "team-default",
                  ...(provider === "openai" ? {} : { endpoint: ENDPOINT }),
                },
              },
              listPrice,
            },
          ]),
        ).find((model) => model.providerId?.endsWith(connectionId))!.capabilities.reasoning;
      expect(workspace({ basis: "model", modelId: "gpt-6.2-sol" }).runnable).toBe(true);
      expect(workspace(null).runnable).toBe(false);
    });
  }
});
