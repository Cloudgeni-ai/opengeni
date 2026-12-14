import { describe, expect, test } from "bun:test";

import {
  applyModelCatalogDocument,
  configuredModels,
  getSettings,
  modelListPriceKnown,
  parseModelCatalogDocument,
  withOrganizationAzureOpenAICatalogProvider,
  withOrganizationDirectCatalogProvider,
} from "../src";

// A valid deployment catalog may name an id inside a tenant overlay's
// namespace (validation reserves only provider ids). Connecting the tenant's
// own model must not then make every model lookup fail.
const transport = { id: "acme", baseUrl: "https://api.acme.example.test/v1" };

function catalog(models: Record<string, unknown>[]) {
  return applyModelCatalogDocument(
    getSettings({
      OPENGENI_ENV: "test",
      OPENGENI_OPENAI_API_KEY: "sk-deployment",
      OPENGENI_MODEL_CATALOG_SOURCE: "database",
      OPENGENI_MODEL_PROVIDERS_JSON: JSON.stringify([
        { ...transport, apiKey: "acme-test-key", models },
      ]),
    }),
    parseModelCatalogDocument({
      schemaVersion: 1,
      builtInModels: ["gpt-6-luna"],
      registryProviders: [{ ...transport, models }],
    }),
  );
}

function owner(models: ReturnType<typeof configuredModels>, input: string) {
  return models.find((model) => model.id === input || model.aliases.includes(input));
}

describe("a tenant overlay owns the ids in its namespace", () => {
  test("a catalog alias in the organization OpenAI namespace yields to the connected model", () => {
    const settings = catalog([
      { id: "acme/gpt-4o", aliases: ["organization-openai/gpt-4o", "gpt-4o-acme"] },
    ]);
    expect(owner(configuredModels(settings), "organization-openai/gpt-4o")?.id).toBe("acme/gpt-4o");

    const connected = withOrganizationDirectCatalogProvider(settings, "openai", {
      models: [{ upstreamModelId: "gpt-4o" }],
    });
    const models = configuredModels(connected);
    expect(owner(models, "organization-openai/gpt-4o")?.providerId).toBe("organization-openai");
    expect(owner(models, "gpt-4o-acme")?.id).toBe("acme/gpt-4o");
    expect(() => modelListPriceKnown(connected, "organization-openai/gpt-4o")).not.toThrow();
  });

  test("a catalog model with an overlay's id yields while the overlay is present", () => {
    const settings = catalog([{ id: "organization-azure-openai/prod" }, { id: "acme/other" }]);
    const connected = withOrganizationAzureOpenAICatalogProvider(settings, {
      endpoint: "https://contoso.openai.azure.com/openai/v1",
      models: [{ upstreamModelId: "prod" }],
    });
    const models = configuredModels(connected);
    expect(owner(models, "organization-azure-openai/prod")?.providerId).toBe(
      "organization-azure-openai",
    );
    expect(owner(models, "acme/other")?.providerId).toBe("acme");
  });

  test("collisions inside the catalog itself still fail", () => {
    expect(() =>
      configuredModels(catalog([{ id: "acme/a" }, { id: "acme/b", aliases: ["acme/a"] }])),
    ).toThrow(/collides with model\/provider/);
  });
});
