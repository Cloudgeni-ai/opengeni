import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as opengeniConfig from "@opengeni/config";
import type { Settings } from "@opengeni/config";
import { resolveCatalogSettings, type ApiRouteDeps } from "@opengeni/core";
import * as opengeniDb from "@opengeni/db";
import { testSettings } from "@opengeni/testing";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";

import * as codexAuthority from "../src/routes/codex/authority";
import { registerOrganizationDeploymentModelPriceRoutes } from "../src/routes/organization-deployment-model-prices";

// A self-hosted deployment serves its Azure OpenAI deployments by name, so
// their usage has no catalogue price. Organization owners and admins list
// those models and price them like a connected model; everyone else is
// refused before anything is read or written.

const ORGANIZATION = "00000000-0000-4000-8000-0000000000a1";
const ADMIN = "user:organization-admin";
const BASE = `/v1/organizations/${ORGANIZATION}/deployment-models`;
const DEPLOYMENT = "reasoning-deployment";

const browser = {
  "content-type": "application/json",
  origin: "https://opengeni.test",
  "sec-fetch-site": "same-origin",
};

describe("organization deployment model price routes", () => {
  const spies: Array<{ mockRestore(): void }> = [];
  let administrator: ReturnType<
    typeof spyOn<typeof codexAuthority, "requireOrganizationCodexHuman">
  >;
  let list: ReturnType<
    typeof spyOn<typeof opengeniDb, "listOrganizationDeploymentModelListPrices">
  >;
  let setPrice: ReturnType<
    typeof spyOn<typeof opengeniDb, "setOrganizationDeploymentModelListPrice">
  >;
  let app: Hono;

  function mount(overrides: Partial<Settings> = {}) {
    const settings = testSettings({
      productAccessMode: "managed",
      publicBaseUrl: "https://opengeni.test",
      openaiProvider: "azure",
      azureOpenaiBaseUrl: "https://res.openai.azure.com/openai/v1",
      azureOpenaiApiKey: "azure-key",
      openaiModel: DEPLOYMENT,
      openaiAllowedModels: `${DEPLOYMENT},gpt-6-astra,team/model`,
      ...overrides,
    });
    app = new Hono();
    app.onError((error) => {
      if (error instanceof HTTPException) return error.getResponse();
      throw error;
    });
    registerOrganizationDeploymentModelPriceRoutes(app, {
      db: {} as opengeniDb.Database,
      settings,
      resolveCatalogSettings: () => resolveCatalogSettings({} as opengeniDb.Database, settings),
    } as unknown as ApiRouteDeps);
  }

  beforeEach(() => {
    administrator = spyOn(codexAuthority, "requireOrganizationCodexHuman").mockResolvedValue({
      subjectId: ADMIN,
      browserSessionHash: "hash",
    } as never);
    list = spyOn(opengeniDb, "listOrganizationDeploymentModelListPrices").mockResolvedValue([]);
    setPrice = spyOn(opengeniDb, "setOrganizationDeploymentModelListPrice").mockImplementation(
      async (_db, input) => ({
        modelId: input.modelId,
        price: input.price,
        version: input.expectedVersion + 1,
        updatedAt: new Date("2026-12-19T00:00:00.000Z"),
      }),
    );
    spies.push(administrator, list, setPrice);
    mount();
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  const setListPrice = async (
    modelId: string,
    listPrice: unknown,
    headers: Record<string, string> = browser,
    expectedVersion = 0,
  ) =>
    await app.request(`${BASE}/${encodeURIComponent(modelId)}/list-price`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ expectedVersion, listPrice }),
    });

  test("lists the deployment's own models with whether their usage is priced", async () => {
    list.mockResolvedValue([
      {
        modelId: DEPLOYMENT,
        price: { basis: "model", modelId: "gpt-6-astra", azureDeployment: "data_zone_eu" },
        version: 3,
        updatedAt: new Date("2026-12-19T00:00:00.000Z"),
      },
    ]);
    const response = await app.request(BASE);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      models: Array<Record<string, unknown>>;
      priceBasisModelIds: string[];
    };
    expect(body.priceBasisModelIds).toContain("gpt-6-astra");
    expect(body.models.find((model) => model.id === DEPLOYMENT)).toMatchObject({
      azureOpenAI: true,
      deploymentPriced: false,
      listPrice: { basis: "model", modelId: "gpt-6-astra", azureDeployment: "data_zone_eu" },
      listPriceKnown: true,
      version: 3,
    });
    expect(body.models.find((model) => model.id === "team/model")).toMatchObject({
      deploymentPriced: false,
      listPrice: null,
      listPriceKnown: false,
      version: 0,
    });
    expect(body.models.find((model) => model.id === "gpt-6-astra")).toMatchObject({
      deploymentPriced: true,
      listPriceKnown: true,
    });
    expect(list.mock.calls[0]![1]).toEqual({ organizationId: ORGANIZATION, actorSubjectId: ADMIN });
  });

  test("a model the deployment charges for with no list rate is reported as priced", async () => {
    // An operator Azure deployment of a catalogue model, list-priced from a
    // base model with no verified Azure rate: its served (debit) price still
    // gives usage an estimate.
    mount({
      openaiAllowedModels: DEPLOYMENT,
      modelProvidersJson: JSON.stringify([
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
    const response = await app.request(BASE);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { models: Array<Record<string, unknown>> };
    expect(body.models.find((model) => model.id === "gpt-6-astra")).toMatchObject({
      deploymentPriced: true,
      listPriceKnown: true,
    });
  });

  test("an administrator prices an unpriced model, a `/` in its id included", async () => {
    const pricing = {
      inputMicrosPerMillionTokens: 2_000_000,
      cacheWriteMicrosPerMillionTokens: 2_500_000,
      outputMicrosPerMillionTokens: 8_000_000,
    };
    const response = await setListPrice("team/model", { basis: "custom", pricing });
    expect(response.status).toBe(200);
    expect(setPrice.mock.calls.at(-1)![1]).toEqual({
      organizationId: ORGANIZATION,
      actorSubjectId: ADMIN,
      modelId: "team/model",
      expectedVersion: 0,
      price: { basis: "custom", pricing },
    });
    expect(await response.json()).toMatchObject({
      id: "team/model",
      listPrice: { basis: "custom", pricing },
      listPriceKnown: true,
      version: 1,
    });
  });

  test("a base model must have a known price and only Azure takes a deployment type", async () => {
    expect((await setListPrice(DEPLOYMENT, { basis: "model", modelId: "no-such" })).status).toBe(
      422,
    );
    mount({ openaiProvider: "openai", openaiBaseUrl: "https://proxy.example.com/v1" });
    expect(
      (
        await setListPrice(DEPLOYMENT, {
          basis: "model",
          modelId: "gpt-6-astra",
          azureDeployment: "global",
        })
      ).status,
    ).toBe(422);
    expect(setPrice).not.toHaveBeenCalled();
  });

  test("a base model whose rate never reaches this Azure deployment is refused", async () => {
    // No verified Azure rate for this base model at the deployment's own
    // type: saving it would leave the model unpriced.
    const response = await setListPrice(DEPLOYMENT, { basis: "model", modelId: "gpt-6.3-astra" });
    expect(response.status).toBe(422);
    expect(await response.text()).toContain("enter the price yourself");
    expect(setPrice).not.toHaveBeenCalled();
    expect(
      (await setListPrice(DEPLOYMENT, { basis: "model", modelId: "gpt-6-astra" })).status,
    ).toBe(200);
  });

  test("a deployment that bills Opengeni credits offers none of this", async () => {
    mount({ billingMode: "stripe" });
    expect((await app.request(BASE)).status).toBe(404);
    const pricing = { inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1 };
    expect((await setListPrice("team/model", { basis: "custom", pricing })).status).toBe(404);
    expect(administrator).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(setPrice).not.toHaveBeenCalled();
  });

  test("the listing resolves the catalog once, however many prices are stored", async () => {
    const pricing = {
      inputMicrosPerMillionTokens: 1_000_000,
      outputMicrosPerMillionTokens: 2_000_000,
    };
    list.mockResolvedValue([
      {
        modelId: DEPLOYMENT,
        price: { basis: "custom", pricing },
        version: 1,
        updatedAt: new Date(),
      },
      {
        modelId: "team/model",
        price: { basis: "custom", pricing },
        version: 2,
        updatedAt: new Date(),
      },
    ]);
    const known = spyOn(opengeniConfig, "deploymentModelListPricesKnown");
    const single = spyOn(opengeniConfig, "deploymentModelListPriceKnown");
    spies.push(known, single);
    const response = await app.request(BASE);
    expect(response.status).toBe(200);
    expect(known).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();
    const body = (await response.json()) as { models: Array<Record<string, unknown>> };
    expect(
      body.models.filter((model) => model.listPriceKnown === true).map((model) => model.id),
    ).toEqual(expect.arrayContaining([DEPLOYMENT, "team/model"]));
  });

  test("a model the deployment prices, or doesn't run, can't be given a price", async () => {
    const pricing = { inputMicrosPerMillionTokens: 1, outputMicrosPerMillionTokens: 1 };
    expect((await setListPrice("gpt-6-astra", { basis: "custom", pricing })).status).toBe(409);
    expect((await setListPrice("not-a-deployment-model", null)).status).toBe(404);
    expect(setPrice).not.toHaveBeenCalled();
    // An organization price the deployment now overrides can still be removed.
    expect((await setListPrice("gpt-6-astra", null, browser, 1)).status).toBe(200);
  });

  test("a stale version is a conflict", async () => {
    setPrice.mockRejectedValue(new opengeniDb.OrganizationModelProviderConflictError());
    expect((await setListPrice(DEPLOYMENT, null, browser, 4)).status).toBe(409);
  });

  test("only organization owners and admins, from the console's own origin", async () => {
    administrator.mockRejectedValue(
      new HTTPException(403, { message: "organization administration is not authorized" }),
    );
    expect((await app.request(BASE)).status).toBe(403);
    expect(
      (
        await setListPrice(DEPLOYMENT, {
          basis: "model",
          modelId: "gpt-6-astra",
        })
      ).status,
    ).toBe(403);
    expect(list).not.toHaveBeenCalled();
    administrator.mockResolvedValue({ subjectId: ADMIN, browserSessionHash: "hash" } as never);
    expect(
      (await setListPrice(DEPLOYMENT, null, { "content-type": "application/json" })).status,
    ).toBe(403);
    expect(setPrice).not.toHaveBeenCalled();
  });
});
