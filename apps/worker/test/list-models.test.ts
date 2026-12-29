import { describe, expect, test } from "bun:test";
import { createAttemptToolEnvironment } from "@opengeni/codemode";
import {
  applyModelCatalogDocument,
  configuredModels,
  DEFAULT_OPENROUTER_MODEL_ID,
  OPENGENI_OPENROUTER_MODELS,
  withCodexCatalogProvider,
} from "@opengeni/config";
import { resolveWorkspaceModelSelection } from "@opengeni/core";
import { testSettings } from "@opengeni/testing/settings";
import {
  LIST_MODELS_TOOL_NAME,
  createListModelsAttemptToolDefinition,
  renderListModels,
} from "../src/activities/agent-turn/list-models";

describe("list_models", () => {
  test("live availability keeps unsupported configured models out of agent recommendations", () => {
    const base = testSettings({ codexSubscriptionEnabled: true });
    const capabilities = configuredModels(withCodexCatalogProvider(base))[0]!.capabilities;
    const settings = applyModelCatalogDocument(base, {
      schemaVersion: 1,
      builtInModels: ["gpt-6-sol"],
      codexModels: [
        {
          id: "codex/gpt-6.1-sol",
          upstreamModelId: "gpt-6.1-sol",
          label: "GPT-6.1 Sol",
          capabilities,
        },
        { id: "codex/gpt-6-sol", upstreamModelId: "gpt-6-sol", label: "GPT-6 Sol", capabilities },
      ],
    });
    const observations = Object.fromEntries(
      configuredModels(withCodexCatalogProvider(settings))
        .filter((model) => model.id.startsWith("codex/"))
        .map((model) => [
          model.definitionVersion,
          {
            status:
              model.id === "codex/gpt-6-sol" ? ("available" as const) : ("unavailable" as const),
            reason: model.id === "codex/gpt-6-sol" ? null : ("not_entitled" as const),
            checkedAt: new Date().toISOString(),
          },
        ]),
    );
    const rendered = renderListModels({
      currentModelId: "codex/gpt-6-sol",
      modelNotes: {},
      selections: resolveWorkspaceModelSelection({
        settings,
        policy: null,
        codexSubscriptionActive: true,
        observations,
      }),
    });
    expect(rendered).toContain("codex/gpt-6-sol | GPT-6 Sol");
    expect(rendered).not.toContain("gpt-6.1-sol");
  });

  test("renders the current model and selectable picker order with cost and optional notes", () => {
    const settings = testSettings({
      openrouterApiKey: "openrouter-test-key",
      resolvedOpenRouterModelsJson: JSON.stringify(OPENGENI_OPENROUTER_MODELS),
      modelCostPolicyJson: JSON.stringify({
        [DEFAULT_OPENROUTER_MODEL_ID]: "free",
        "gpt-5.6-luna": "credits",
      }),
      modelNotesJson: JSON.stringify({
        [DEFAULT_OPENROUTER_MODEL_ID]: "Good for bounded tool-driven work.",
      }),
    });
    const selections = resolveWorkspaceModelSelection({
      settings,
      policy: {
        allowedProviders: null,
        allowedModels: ["gpt-5.6-luna", DEFAULT_OPENROUTER_MODEL_ID],
      },
      codexSubscriptionActive: false,
    });

    expect(
      renderListModels({
        currentModelId: "gpt-5.6-sol",
        selections: [...selections].reverse(),
        modelNotes: JSON.parse(settings.modelNotesJson),
      }),
    ).toBe(
      [
        "Current: gpt-5.6-sol",
        "- gpt-5.6-luna | GPT-5.6 Luna | credits",
        `- ${DEFAULT_OPENROUTER_MODEL_ID} | Nemotron 3 Ultra | free | Good for bounded tool-driven work.`,
      ].join("\n"),
    );
  });

  test("reports an empty selectable set without inventing model metadata", () => {
    const selections = resolveWorkspaceModelSelection({
      settings: testSettings(),
      policy: { allowedProviders: null, allowedModels: [] },
      codexSubscriptionActive: false,
    });
    expect(
      renderListModels({
        currentModelId: "gpt-5.6-sol",
        selections,
        modelNotes: {},
      }),
    ).toBe("Current: gpt-5.6-sol\nNo models are available in this workspace.");
  });

  test("names what differs when two routes of a model share a name", () => {
    const euDataZone = {
      geography: "eu",
      deploymentType: "azure_data_zone",
      regions: ["swedencentral"],
      evidence: {
        source: "operator_declaration",
        reference: "Data zone deployment",
        verifiedAt: "2026-10-26",
      },
    };
    const route = (id: string, residency?: unknown) => ({
      id,
      api: "responses",
      wireProfile: "azure-openai",
      baseUrl: `https://${id}.openai.azure.com/openai/v1`,
      apiKey: "key",
      ...(residency === undefined ? {} : { residency }),
      models: [{ id: `${id}/gpt-6.1-sol`, upstreamModelId: "gpt-6.1-sol", label: "GPT-6.1 Sol" }],
    });
    const settings = testSettings({
      modelProvidersJson: JSON.stringify([route("azure-sol"), route("azure-eu", euDataZone)]),
      modelCostPolicyJson: JSON.stringify({
        "azure-sol/gpt-6.1-sol": "credits",
        "azure-eu/gpt-6.1-sol": "credits",
      }),
    });
    const selections = resolveWorkspaceModelSelection({
      settings,
      policy: {
        allowedProviders: null,
        allowedModels: ["azure-sol/gpt-6.1-sol", "azure-eu/gpt-6.1-sol"],
      },
      codexSubscriptionActive: false,
    });
    expect(renderListModels({ currentModelId: null, selections, modelNotes: {} })).toBe(
      [
        "- azure-sol/gpt-6.1-sol | GPT-6.1 Sol | credits",
        "- azure-eu/gpt-6.1-sol | GPT-6.1 Sol (EU) | credits",
      ].join("\n"),
    );
  });

  test("lists workspace OpenRouter custom models only when that workspace connection is ready", () => {
    const customModels = [
      { upstreamModelId: "anthropic/claude-sonnet-4.6", label: "Workspace Claude" },
    ];
    const connected = resolveWorkspaceModelSelection({
      settings: testSettings(),
      policy: null,
      codexSubscriptionActive: false,
      workspaceOpenRouterConnectionActive: true,
      workspaceOpenRouterCustomModels: customModels,
    });
    const disconnected = resolveWorkspaceModelSelection({
      settings: testSettings(),
      policy: null,
      codexSubscriptionActive: false,
      workspaceOpenRouterConnectionActive: false,
      workspaceOpenRouterCustomModels: customModels,
    });
    const modelId = "workspace-openrouter/anthropic/claude-sonnet-4.6";

    expect(connected.find((entry) => entry.model.id === modelId)).toMatchObject({
      model: {
        label: "Workspace Claude",
        cost: "workspace",
        billing: { upstreamPayer: "workspace", metering: "external" },
      },
      credentialReadiness: { status: "ready" },
      availability: { selectable: true },
    });
    expect(disconnected.find((entry) => entry.model.id === modelId)).toMatchObject({
      credentialReadiness: { status: "not_ready", reason: "needs_reauth" },
      availability: { selectable: false, reason: "needs_reauth" },
    });
  });

  test("lists organization custom models only when the inherited connection is ready", () => {
    const customModels = [
      { upstreamModelId: "anthropic/claude-sonnet-4.6", label: "Organization Claude" },
    ];
    const connected = resolveWorkspaceModelSelection({
      settings: testSettings(),
      policy: null,
      codexSubscriptionActive: false,
      organizationOpenRouterConnectionActive: true,
      organizationOpenRouterCustomModels: customModels,
    });
    const disconnected = resolveWorkspaceModelSelection({
      settings: testSettings(),
      policy: null,
      codexSubscriptionActive: false,
      organizationOpenRouterConnectionActive: false,
      organizationOpenRouterCustomModels: customModels,
    });
    const modelId = "organization-openrouter/anthropic/claude-sonnet-4.6";

    expect(connected.find((entry) => entry.model.id === modelId)).toMatchObject({
      model: {
        label: "Organization Claude",
        cost: "organization",
        billing: { upstreamPayer: "organization", metering: "external" },
      },
      credentialReadiness: { status: "ready" },
      availability: { selectable: true },
    });
    expect(disconnected.find((entry) => entry.model.id === modelId)).toMatchObject({
      credentialReadiness: { status: "not_ready", reason: "needs_reauth" },
      availability: { selectable: false, reason: "needs_reauth" },
    });
  });

  test("keeps every rendered field on one unambiguous line", () => {
    const selection = resolveWorkspaceModelSelection({
      settings: testSettings(),
      policy: { allowedProviders: null, allowedModels: ["gpt-5.6-luna"] },
      codexSubscriptionActive: false,
    }).find((candidate) => candidate.model.id === "gpt-5.6-luna");
    expect(selection).toBeDefined();
    const unsafeId = "bad|model\nnext";
    expect(
      renderListModels({
        currentModelId: "current\nmodel",
        selections: [
          {
            ...selection!,
            model: { ...selection!.model, id: unsafeId, label: "Bad|label\nnext" },
          },
        ],
        modelNotes: { [unsafeId]: "Bad|note\nnext" },
      }),
    ).toBe("Current: current model\n- bad model next | Bad label next | credits | Bad note next");
  });

  test("uses an empty strict schema and rejects extra arguments", async () => {
    const definition = createListModelsAttemptToolDefinition({
      currentModelId: null,
      load: async () => ({ selections: [], modelNotes: {} }),
    });
    expect(definition.modelName).toBe("list_models");
    expect(definition.inputSchema).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    expect(definition.outputSchema).toBeUndefined();
    await expect((definition.execute as any)({ extra: true }, {})).rejects.toThrow(
      "list_models accepts no arguments",
    );
    const environment = createAttemptToolEnvironment({
      scope: {
        accountId: "11111111-1111-4111-8111-111111111111",
        workspaceId: "22222222-2222-4222-8222-222222222222",
        sessionId: "33333333-3333-4333-8333-333333333333",
        turnId: "44444444-4444-4444-8444-444444444444",
        attemptId: "55555555-5555-4555-8555-555555555555",
        executionGeneration: 1,
      },
      generation: 1,
      definitions: [definition],
    });
    const output = await environment.callModel({
      modelName: LIST_MODELS_TOOL_NAME,
      arguments: {},
      subjectId: "agent:test",
    });
    expect(output).toEqual({
      isError: false,
      content: [{ type: "text", text: "No models are available in this workspace." }],
    });
  });

  test("keeps the tool JSON schema stable when deployment notes change", () => {
    const withoutNotes = createListModelsAttemptToolDefinition({
      currentModelId: "gpt-5.6-sol",
      load: async () => ({ selections: [], modelNotes: {} }),
    });
    const withNotes = createListModelsAttemptToolDefinition({
      currentModelId: "gpt-5.6-sol",
      load: async () => ({
        selections: [],
        modelNotes: { "gpt-5.6-sol": "Changed deployment guidance." },
      }),
    });
    expect(withNotes.inputSchema).toEqual(withoutNotes.inputSchema);
  });
});
