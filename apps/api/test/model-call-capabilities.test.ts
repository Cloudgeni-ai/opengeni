import { describe, expect, test } from "bun:test";
import {
  configuredModels,
  getSettings,
  ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX,
  withOrganizationAzureOpenAICatalogProvider,
  type ConfiguredModel,
} from "@opengeni/config";
import { ModelCallError } from "@opengeni/core";
import {
  assertModelSupportsRequest,
  singleModelCallCapabilities,
} from "../src/model-calls/service";

const IMAGE = {
  messages: [
    {
      role: "user" as const,
      content: [
        { type: "text" as const, text: "Caption this." },
        { type: "image" as const, url: "data:image/png;base64,AAAA" },
      ],
    },
  ],
};
const STRUCTURED = {
  messages: [{ role: "user" as const, content: "Extract." }],
  outputFormat: {
    type: "json_schema" as const,
    name: "rows",
    schema: { type: "object" },
    strict: true,
  },
};

function refusal(run: () => void): string | null {
  try {
    run();
    return null;
  } catch (error) {
    if (error instanceof ModelCallError) return error.code ?? "refused";
    throw error;
  }
}

function organizationAzureModels(): ConfiguredModel[] {
  const settings = withOrganizationAzureOpenAICatalogProvider(
    getSettings({ OPENGENI_ENV: "test", OPENGENI_OPENAI_API_KEY: "sk-deployment" }),
    {
      endpoint: "https://contoso.openai.azure.com/openai/v1",
      models: [
        { upstreamModelId: "priced", listPricingModelId: "gpt-6-luna" },
        { upstreamModelId: "unpriced" },
      ] as never,
    },
  );
  return configuredModels(settings).filter((model) =>
    model.id.startsWith(ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX),
  );
}

describe("the models list and single-call enforcement agree", () => {
  const models = organizationAzureModels();

  test("covers an organization Azure deployment with and without a price basis", () => {
    expect(models.map((model) => model.upstreamModelId).sort()).toEqual(["priced", "unpriced"]);
  });

  for (const deployment of ["priced", "unpriced"]) {
    test(`organization Azure deployment ${deployment}`, () => {
      const model = models.find((candidate) => candidate.upstreamModelId === deployment)!;
      const listed = singleModelCallCapabilities(model);
      expect(listed.inputModalities).toEqual([...model.capabilities.inputModalities]);
      expect(refusal(() => assertModelSupportsRequest(model, IMAGE))).toBe(
        listed.inputModalities.includes("image") ? null : "unsupported_content",
      );
      expect(refusal(() => assertModelSupportsRequest(model, STRUCTURED))).toBe(
        listed.structuredOutput ? null : "unsupported_parameter",
      );
    });
  }

  test("a model without image input or structured output is listed and refused that way", () => {
    const model = models.find((candidate) => candidate.upstreamModelId === "unpriced")!;
    expect(singleModelCallCapabilities(model)).toEqual({
      inputModalities: ["text"],
      structuredOutput: false,
    });
  });
});
