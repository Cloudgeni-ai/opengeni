import { describe, expect, test } from "bun:test";
import {
  configuredModels,
  getSettings,
  OPENGENI_GATEWAY_MODELS,
  OPENGENI_OPENROUTER_MODELS,
  ORGANIZATION_GATEWAY_PROVIDER_ID,
  ORGANIZATION_OPENROUTER_PROVIDER_ID,
  WORKSPACE_GATEWAY_PROVIDER_ID,
  WORKSPACE_OPENROUTER_PROVIDER_ID,
  withOrganizationGatewayCatalogProvider,
  withOrganizationOpenRouterCatalogProvider,
  withWorkspaceGatewayCatalogProvider,
  withWorkspaceOpenRouterCatalogProvider,
} from "../src/index";

// An organization's own AI Gateway or OpenRouter connection lists only the
// models the organization added. One that names a route the deployment has
// reviewed is that route: it takes the reviewed definition (capabilities and
// context limits), as an organization Opper id already does, instead of the
// conservative text-only declaration kept for unknown ids.

function base() {
  return getSettings({ OPENGENI_ENV: "test" });
}

function only(settings: ReturnType<typeof base>, providerId: string) {
  const models = configuredModels(settings).filter((model) => model.providerId === providerId);
  expect(models).toHaveLength(1);
  return models[0]!;
}

const limits = (model: ReturnType<typeof only>) => ({
  contextWindowTokens: model.contextWindowTokens,
  effectiveContextWindowTokens: model.effectiveContextWindowTokens,
  autoCompactTokenLimit: model.autoCompactTokenLimit,
});

describe("organization AI Gateway models", () => {
  const kimi = OPENGENI_GATEWAY_MODELS.kimi.upstreamModelId;

  test("a reviewed route keeps its images, files, caching and context limits", () => {
    const organization = only(
      withOrganizationGatewayCatalogProvider(base(), [{ upstreamModelId: kimi }]),
      ORGANIZATION_GATEWAY_PROVIDER_ID,
    );
    const reviewed = configuredModels(withWorkspaceGatewayCatalogProvider(base())).find(
      (model) =>
        model.providerId === WORKSPACE_GATEWAY_PROVIDER_ID && model.upstreamModelId === kimi,
    )!;
    expect(reviewed.capabilities.inputModalities).toContain("image");
    expect(organization.capabilities).toEqual(reviewed.capabilities);
    expect(limits(organization)).toEqual(limits(reviewed));
    expect(organization.label).toBe(reviewed.label);
  });

  test("an unknown id keeps the conservative declaration and its own label", () => {
    const model = only(
      withOrganizationGatewayCatalogProvider(base(), [
        { upstreamModelId: "example/unknown-model", label: "Mine" },
      ]),
      ORGANIZATION_GATEWAY_PROVIDER_ID,
    );
    expect(model.label).toBe("Mine");
    expect(model.capabilities.inputModalities).toEqual(["text"]);
    expect(model.capabilities.inputFileMediaTypes).toEqual([]);
    expect(model.capabilities.promptCaching).toMatchObject({ runnable: false });
  });
});

describe("organization OpenRouter models", () => {
  const reviewedRoute = OPENGENI_OPENROUTER_MODELS[0]!;

  test("a reviewed route keeps its reasoning, structured output and context limits", () => {
    const organization = only(
      withOrganizationOpenRouterCatalogProvider(base(), [
        { upstreamModelId: reviewedRoute.upstreamModelId },
      ]),
      ORGANIZATION_OPENROUTER_PROVIDER_ID,
    );
    const reviewed = configuredModels(withWorkspaceOpenRouterCatalogProvider(base())).find(
      (model) =>
        model.providerId === WORKSPACE_OPENROUTER_PROVIDER_ID &&
        model.upstreamModelId === reviewedRoute.upstreamModelId,
    )!;
    expect(reviewed.capabilities.reasoning.runnable).toBe(true);
    expect(organization.capabilities).toEqual(reviewed.capabilities);
    expect(limits(organization)).toEqual(limits(reviewed));
    expect(organization.label).toBe(reviewed.label);
  });

  test("an unknown id keeps the conservative declaration", () => {
    const model = only(
      withOrganizationOpenRouterCatalogProvider(base(), [
        { upstreamModelId: "example/unknown-model" },
      ]),
      ORGANIZATION_OPENROUTER_PROVIDER_ID,
    );
    expect(model.capabilities.inputModalities).toEqual(["text"]);
    expect(model.capabilities.reasoning.runnable).toBe(false);
    expect(model.capabilities.structuredOutput.runnable).toBe(false);
  });
});
