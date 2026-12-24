import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Model } from "@openai/agents-core";
import { Runner } from "../../../packages/runtime/test/support/agent-loop";
import {
  withWorkspaceGatewayCredential,
  workspaceCreditSwitchAllows,
  type Settings,
} from "@opengeni/config";
import * as db from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { buildOpenGeniAgent, prepareAgentTools, type BuildAgentOptions } from "@opengeni/runtime";
import { functionCall, ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { buildTurnAgent, type BuildTurnAgentDeps } from "../src/activities/agent-turn/agent-build";
import { plainAgentBuildReads } from "./fixtures/early-answers";
import {
  hostedToolsBillCreditsForTurn,
  openAiHostedImageProviderBindingForTurn,
} from "../src/activities/agent-turn/tool-policy";
import { createTurnContext } from "../src/activities/agent-turn/turn-context";
import * as gatewayImages from "../src/activities/gateway-image-generation";
import { managedImageGenerationCredential } from "../src/activities/gateway-image-generation";
import type { GeneratedImageReceipt } from "../src/activities/generated-images";

const restores: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  while (restores.length > 0) restores.pop()!.mockRestore();
});

const MANAGED_KEY = "vck_managed_deployment";
const billed = { billingMode: "stripe", vercelAiGatewayApiKey: MANAGED_KEY } as const;

// Execute the production builder for an ordinary credit-funded turn (a
// deployment model on a non-OpenAI-direct route) and capture the image option
// it hands to the runtime.
async function creditTurnImageGeneration(input: {
  settings: Partial<Settings>;
  workspaceCreditModelsAllowed?: boolean;
  capabilitySettings?: (settings: Settings) => Settings;
  model?: Model;
  /** Turn facts governance resolved (model, hosted image binding, billing). */
  overrides?: Partial<BuildTurnAgentDeps>;
}) {
  const settings: Settings = testSettings({
    sandboxBackend: "none",
    webSearchEnabled: false,
    ...input.settings,
  });
  const capabilitySettings = input.capabilitySettings?.(settings) ?? settings;
  const context = createTurnContext({ settings, cancellationRequestedAt: null });
  context.eventing.preparedTools = await prepareAgentTools(settings, [], {
    accountId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    sessionId: "33333333-3333-4333-8333-333333333333",
    turnId: "44444444-4444-4444-8444-444444444444",
    attemptId: "55555555-5555-4555-8555-555555555555",
    executionGeneration: 1,
    credentialSubjectId: null,
  });
  restores.push(
    spyOn(db, "getSandboxRecoveryDiscontinuity").mockResolvedValue(null),
    spyOn(db, "getWorkspaceVideoGenerationPolicy").mockResolvedValue({
      schemaVersion: 1,
      revision: 0,
      fundingSource: "opengeni_credits",
      enabledModelIds: [],
      defaultModelId: null,
    }),
    spyOn(db, "ensureSessionTurnContextSnapshots").mockImplementation(async (_db, value) => ({
      skillCatalog: value.catalog,
      governance: value.governance,
      layout: value.layout,
    })),
  );
  const remembered: GeneratedImageReceipt[] = [];
  const options: Array<BuildAgentOptions | undefined> = [];
  const deps: Partial<BuildTurnAgentDeps> = {
    ...context,
    input: {
      accountId: "account",
      workspaceId: "workspace",
      sessionId: "session",
      attemptId: "attempt",
      workflowId: "workflow",
      workflowRunId: "workflow-run",
      trigger: { kind: "next" },
    },
    db: {} as BuildTurnAgentDeps["db"],
    turnStartReads: plainAgentBuildReads(),
    runtime: {
      buildAgent: (runSettings: Settings, resources, buildOptions) => {
        options.push(buildOptions);
        return buildOpenGeniAgent(runSettings, resources, {
          ...buildOptions,
          model: input.model ?? new ScriptedModel("done"),
        });
      },
    } as BuildTurnAgentDeps["runtime"],
    observability: createObservability(settings, { component: "worker" }),
    objectStorage: {} as NonNullable<BuildTurnAgentDeps["objectStorage"]>,
    media: {
      rememberGeneratedImageCreatedThisTurn: (receipt: GeneratedImageReceipt) => {
        remembered.push(receipt);
      },
      materializeGeneratedImage: async () => true,
    } as unknown as BuildTurnAgentDeps["media"],
    turn: {
      id: "turn",
      executionGeneration: 1,
      reasoningEffort: "low",
    } as BuildTurnAgentDeps["turn"],
    session: { id: "session" } as BuildTurnAgentDeps["session"],
    runSettings: settings,
    capabilitySettings,
    mcpServers: [],
    skillCatalog: [],
    turnExecutionPolicy: {
      providerId: "azure",
      latencyMode: "standard",
      productModelId: "gpt-6-sol",
    } as BuildTurnAgentDeps["turnExecutionPolicy"],
    resolvedModel: {
      provider: { kind: "azure", id: "azure", api: "responses", builtin: true },
      configured: { id: "gpt-6-sol", capabilities: { reasoning: { runnable: false } } },
    } as unknown as BuildTurnAgentDeps["resolvedModel"],
    codexContext: null as unknown as BuildTurnAgentDeps["codexContext"],
    nativeImageProviderBinding: null,
    workspaceCreditModelsAllowed: input.workspaceCreditModelsAllowed ?? true,
    runtimeResources: [],
    sandboxEnvironment: {},
    sandboxArtifactRuntime: { available: false, environment: {} },
    fileResourceDownloads: [],
    attemptConnectorActionBindings: [],
    modelInputPolicy: { inputFileMediaTypes: [], supportsImageInput: true },
    preparationIndependentToolNames: [],
    groupBoxBackend: "none",
    postToolPreparationStartedAt: performance.now(),
    trigger: { type: "user.message", payload: {} } as BuildTurnAgentDeps["trigger"],
    ...input.overrides,
  };
  (deps as { leases?: unknown }).leases = {
    codex: { generation: null },
    xai: { generation: null },
  };
  const { agent } = await buildTurnAgent(deps as BuildTurnAgentDeps);
  expect(options).toHaveLength(1);
  return { imageGeneration: options[0]?.imageGeneration, remembered, agent };
}

function fakeReceipt(): GeneratedImageReceipt {
  return { type: "generated_image" } as unknown as GeneratedImageReceipt;
}

// The body the image gateway sends when the deployment's provider account has
// no credit left, through the real adapter so the error is the one production
// sees.
async function providerError(status: number, message: string) {
  return await gatewayImages
    .generateGatewayImage({
      apiKey: MANAGED_KEY,
      modelId: "openai/gpt-image-2",
      prompt: "A cat",
      toolCallId: "call-provider",
      fetch: async () =>
        new Response(JSON.stringify({ error: { message, type: "insufficient_funds" } }), {
          status,
        }),
    })
    .then(
      () => {
        throw new Error("expected a provider failure");
      },
      (error: unknown) => error as gatewayImages.GatewayImageApiError,
    );
}

const OUT_OF_CREDIT =
  "Insufficient funds. Please add credits to your account to continue using AI services. Visit https://billing.example.com/top-up to top up your credits.";

describe("credit-funded image generation tool selection", () => {
  test("a credit turn gets the image tool on the deployment's managed key and frozen price", async () => {
    const execute = spyOn(gatewayImages, "executeGatewayImageGeneration").mockResolvedValue(
      fakeReceipt(),
    );
    restores.push(execute);
    const { imageGeneration, remembered } = await creditTurnImageGeneration({ settings: billed });
    expect(imageGeneration).toMatchObject({ kind: "provider_adapter" });
    if (imageGeneration?.kind !== "provider_adapter") throw new Error("no adapter");

    const receipt = await imageGeneration.execute(
      { prompt: "A cat wearing a birthday hat", references: [] },
      { toolCallId: "call-cat" },
    );
    expect(receipt).toEqual(fakeReceipt());
    expect(remembered).toEqual([fakeReceipt()]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]![0]).toMatchObject({
      apiKey: MANAGED_KEY,
      modelId: "openai/gpt-image-2",
      pricedCostMicros: 250_000,
      // Plan and trial grants covering the turn's chat model may pay.
      creditUsageModelId: "gpt-6-sol",
      prompt: "A cat wearing a birthday hat",
      toolCallId: "call-cat",
      turnId: "turn",
    });
  });

  test("a refused image is a plain result the agent can relay, not a failed turn", async () => {
    restores.push(
      spyOn(gatewayImages, "executeGatewayImageGeneration").mockRejectedValue(
        new db.ImageGenerationCreditError(),
      ),
    );
    const { imageGeneration, remembered } = await creditTurnImageGeneration({ settings: billed });
    if (imageGeneration?.kind !== "provider_adapter") throw new Error("no adapter");
    const result = await imageGeneration.execute(
      { prompt: "A cat wearing a birthday hat", references: [] },
      { toolCallId: "call-refused" },
    );
    expect(result).toEqual({
      isError: true,
      status: "rejected",
      code: "insufficient_credits",
      message: "this workspace doesn't have enough Opengeni credits left for it",
      content: [
        {
          type: "text",
          text: "This image can't be paid for: this workspace doesn't have enough Opengeni credits left for it.",
        },
      ],
    });
    expect(remembered).toEqual([]);

    // Anything else still fails loudly.
    restores.push(
      spyOn(gatewayImages, "executeGatewayImageGeneration").mockRejectedValue(
        new Error("provider exploded"),
      ),
    );
    await expect(
      imageGeneration.execute({ prompt: "Another", references: [] }, { toolCallId: "call-2" }),
    ).rejects.toThrow("provider exploded");
  });

  test("an image provider out of credit is the tool's own error and the turn continues", async () => {
    const failure = await providerError(402, OUT_OF_CREDIT);
    restores.push(spyOn(gatewayImages, "executeGatewayImageGeneration").mockRejectedValue(failure));
    const model = new ScriptedModel([
      { output: [functionCall("generate_image", { prompt: "A cat", references: [] }, "call-1")] },
      { outputText: "I can't make pictures right now." },
    ]);
    const { agent, remembered } = await creditTurnImageGeneration({ settings: billed, model });

    const result = await new Runner().run(agent, "Make a picture of a cat with a birthday cake");

    expect(result.finalOutput).toBe("I can't make pictures right now.");
    expect(model.calls).toBe(2);
    const toolOutput = JSON.stringify(model.requests[1]!.input);
    expect(toolOutput).toContain(
      "Image generation isn't available right now, so no image was made.",
    );
    // Provider account details and billing links never reach the agent.
    expect(toolOutput).not.toContain("billing.example.com");
    expect(toolOutput).not.toContain("Insufficient funds");
    expect(remembered).toEqual([]);
  });

  test("a provider failure is reported to the operator without its account text reaching the agent", async () => {
    const failure = await providerError(402, OUT_OF_CREDIT);
    restores.push(spyOn(gatewayImages, "executeGatewayImageGeneration").mockRejectedValue(failure));
    const { imageGeneration } = await creditTurnImageGeneration({ settings: billed });
    if (imageGeneration?.kind !== "provider_adapter") throw new Error("no adapter");
    const warnings: unknown[] = [];
    const report = spyOn(gatewayImages, "reportImageGenerationProviderFailure").mockImplementation(
      (_observability, input) => {
        warnings.push(input);
      },
    );
    restores.push(report);
    const result = await imageGeneration.execute(
      { prompt: "A cat", references: [] },
      { toolCallId: "call-402" },
    );
    expect(result).toEqual({
      isError: true,
      status: "rejected",
      code: "image_provider_unavailable",
      message: "Image generation isn't available right now, so no image was made.",
      content: [
        { type: "text", text: "Image generation isn't available right now, so no image was made." },
      ],
    });
    expect(warnings).toEqual([
      expect.objectContaining({
        error: failure,
        modelId: "openai/gpt-image-2",
        funding: "opengeni_credits",
      }),
    ]);
  });

  test("an operator can turn credit-funded images off", async () => {
    const { imageGeneration } = await creditTurnImageGeneration({
      settings: { ...billed, imageGenerationOpengeniCreditsEnabled: false },
    });
    expect(imageGeneration).toBeUndefined();
  });

  test("a workspace that turned Opengeni credits off is not offered credit-funded images", async () => {
    const { imageGeneration } = await creditTurnImageGeneration({
      settings: billed,
      workspaceCreditModelsAllowed: workspaceCreditSwitchAllows(
        { billingMode: "stripe", usageLimitsMode: "none" },
        false,
      ),
    });
    expect(imageGeneration).toBeUndefined();
  });

  test("a deployment that bills no credits ignores a saved credits-off switch for images", async () => {
    // The settings page hides the switch there, so it must not keep blocking
    // the deployment-funded image tool.
    const unbilled = {
      billingMode: "disabled",
      usageLimitsMode: "none",
      vercelAiGatewayApiKey: MANAGED_KEY,
    } as const;
    const { imageGeneration } = await creditTurnImageGeneration({
      settings: unbilled,
      workspaceCreditModelsAllowed: workspaceCreditSwitchAllows(unbilled, false),
    });
    expect(imageGeneration?.kind).toBe("provider_adapter");
  });

  test("a billed deployment without a priced image model offers no image tool", async () => {
    const { imageGeneration } = await creditTurnImageGeneration({
      settings: { ...billed, imageGenerationModel: "example/unpriced-image-model" },
    });
    expect(imageGeneration).toBeUndefined();
  });

  test("a deployment without a managed Gateway key offers no credit-funded image tool", async () => {
    const { imageGeneration } = await creditTurnImageGeneration({
      settings: { billingMode: "stripe" },
    });
    expect(imageGeneration).toBeUndefined();
  });

  test("the workspace's own Gateway key still pays first and is never charged credits", async () => {
    const execute = spyOn(gatewayImages, "executeGatewayImageGeneration").mockResolvedValue(
      fakeReceipt(),
    );
    restores.push(execute);
    const { imageGeneration } = await creditTurnImageGeneration({
      settings: billed,
      // The workspace key also applies when the workspace turned credits off.
      workspaceCreditModelsAllowed: false,
      capabilitySettings: (settings) => withWorkspaceGatewayCredential(settings, "vck_workspace"),
    });
    if (imageGeneration?.kind !== "provider_adapter") throw new Error("no adapter");
    await imageGeneration.execute({ prompt: "A logo", references: [] }, { toolCallId: "call-1" });
    const call = execute.mock.calls[0]![0];
    expect(call.apiKey).toBe("vck_workspace");
    expect(call).not.toHaveProperty("pricedCostMicros");
    expect(call).not.toHaveProperty("creditUsageModelId");
  });
});

describe("managed image generation credential", () => {
  const base = {
    vercelAiGatewayApiKey: MANAGED_KEY,
    imageGenerationModel: "openai/gpt-image-2",
    imageGenerationOpengeniCreditsEnabled: true,
    imageGenerationCreditMicrosPerImage: undefined,
    billingMode: "stripe",
    usageLimitsMode: "none",
  } as const;

  test("prices the configured model where credits are billed or metered", () => {
    expect(managedImageGenerationCredential(base)).toEqual({
      apiKey: MANAGED_KEY,
      modelId: "openai/gpt-image-2",
      pricedCostMicros: 250_000,
    });
    expect(
      managedImageGenerationCredential({
        ...base,
        billingMode: "disabled",
        usageLimitsMode: "managed",
        imageGenerationCreditMicrosPerImage: 400_000,
      })?.pricedCostMicros,
    ).toBe(400_000);
  });

  test("funds images at no charge where the deployment does not bill credits", () => {
    expect(
      managedImageGenerationCredential({
        ...base,
        billingMode: "disabled",
        imageGenerationModel: "example/unpriced-image-model",
      })?.pricedCostMicros,
    ).toBe(0);
  });

  test("fails closed without a managed key or a price for a billed model", () => {
    expect(
      managedImageGenerationCredential({ ...base, vercelAiGatewayApiKey: undefined }),
    ).toBeNull();
    expect(managedImageGenerationCredential({ ...base, vercelAiGatewayApiKey: "  " })).toBeNull();
    expect(
      managedImageGenerationCredential({
        ...base,
        imageGenerationModel: "example/unpriced-image-model",
      }),
    ).toBeNull();
    expect(
      managedImageGenerationCredential({ ...base, imageGenerationOpengeniCreditsEnabled: false }),
    ).toBeNull();
  });
});

describe("provider-hosted tools on a turn Opengeni pays for", () => {
  // An OpenAI model on the deployment's own key with hosted search and hosted
  // image generation, on a deployment with a search provider and the managed
  // Gateway image credential.
  const settings = {
    ...billed,
    webSearchEnabled: true,
    webSearchProvider: "exa",
    webSearchApiKey: "exa-key",
    openaiProvider: "openai",
    openaiApiKey: "sk-deployment-test",
    openaiBaseUrl: undefined,
  } as Partial<Settings>;
  const openAiDirect = {
    provider: {
      kind: "openai",
      id: "openai",
      api: "responses",
      builtin: true,
      baseUrl: "https://api.openai.com/v1",
    },
    configured: {
      id: "gpt-6-sol",
      hostedWebSearch: true,
      capabilities: {
        reasoning: { runnable: false },
        hostedTools: { imageGeneration: { runnable: true } },
      },
    },
  } as unknown as BuildTurnAgentDeps["resolvedModel"];

  // What governance resolves for the turn, then the agent the worker builds.
  async function builtTools(chargesOpenGeniCredits: boolean, overrides: Partial<Settings> = {}) {
    const full = testSettings({ sandboxBackend: "none", ...settings, ...overrides });
    const hostedToolsBillCredits = hostedToolsBillCreditsForTurn(full, {
      accountId: "11111111-1111-4111-8111-111111111111",
      chargesOpenGeniCredits,
    });
    const { agent, imageGeneration } = await creditTurnImageGeneration({
      settings: { ...settings, ...overrides },
      overrides: {
        resolvedModel: openAiDirect,
        hostedToolsBillCredits,
        nativeImageProviderBinding: openAiHostedImageProviderBindingForTurn(
          full,
          openAiDirect as Parameters<typeof openAiHostedImageProviderBindingForTurn>[1],
          hostedToolsBillCredits,
        ),
      },
    });
    return {
      names: (agent as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name),
      imageGeneration: imageGeneration?.kind,
    };
  }

  test("a credit-billed turn gets no hosted web search or hosted image generation", async () => {
    const billedTurn = await builtTools(true);
    expect(billedTurn.names).not.toContain("web_search");
    expect(billedTurn.names).not.toContain("image_generation");
    // The priced Gateway image tool instead.
    expect(billedTurn.imageGeneration).toBe("provider_adapter");
    expect(billedTurn.names).toContain("generate_image");
  });

  test("other turns, and every turn when the operator turned it off, keep both hosted tools", async () => {
    for (const turn of [
      // The user's own key or subscription, or a free model.
      await builtTools(false),
      await builtTools(true, { paidHostedToolsCreditBilling: false }),
    ]) {
      expect(turn.names).toContain("web_search");
      expect(turn.names).toContain("image_generation");
      expect(turn.imageGeneration).toBe("native_hosted");
    }
  });
});
