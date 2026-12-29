import { describe, expect, test } from "bun:test";
import {
  assertTurnExecutionPolicyMatchesConfigV1,
  calculateModelUsageCostBreakdown,
  configuredAllowedModels,
  configuredModelListPricingSchedules,
  configuredModels,
  defaultModelPricing,
  getSettings,
  resolveTurnExecutionPolicyV1,
  selectModelPricing,
  UnsupportedLatencyModeError,
  withCodexCatalogProvider,
} from "../src";

const astra = "gpt-6.3-astra";
const codexAstra = `codex/${astra}`;
const base = getSettings({ OPENGENI_ENV: "test", OPENGENI_CODEX_SUBSCRIPTION_ENABLED: "true" });
const settings = withCodexCatalogProvider(base);

describe("GPT-6.3 Astra", () => {
  test("leads both built-in catalogs without removing GPT-6.2 Astra", () => {
    expect(base.openaiModel).toBe(astra);
    expect(configuredAllowedModels(base)).toEqual([
      astra,
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6-sol",
      "gpt-6-luna",
    ]);
    expect(configuredAllowedModels(settings).filter((id) => id.startsWith("codex/"))).toEqual([
      codexAstra,
      "codex/gpt-6.2-astra",
      "codex/gpt-6.2-sol",
      "codex/gpt-6-sol",
      "codex/gpt-6-luna",
    ]);
  });

  test("leaves explicit, Azure and custom API defaults alone", () => {
    for (const env of [
      {
        OPENGENI_OPENAI_PROVIDER: "azure",
        OPENGENI_AZURE_OPENAI_BASE_URL: "https://fixture.openai.azure.com/openai/v1",
        OPENGENI_AZURE_OPENAI_API_KEY: "fixture",
      },
      { OPENGENI_OPENAI_BASE_URL: "https://compatible.example/v1" },
    ]) {
      const other = getSettings({ OPENGENI_ENV: "test", ...env });
      expect(other.openaiModel).toBe("gpt-6.2-astra");
      expect(configuredAllowedModels(other)).not.toContain(astra);
    }
    const explicit = getSettings({
      OPENGENI_ENV: "test",
      OPENGENI_OPENAI_MODEL: "gpt-6.2-astra",
      OPENGENI_OPENAI_ALLOWED_MODELS: "gpt-6.2-astra",
    });
    expect(configuredAllowedModels(explicit)).toEqual(["gpt-6.2-astra"]);
  });

  test.each([
    // Both Responses routes accept audio in tool results.
    [astra, "openai", 272_000, 258_400, ["text", "image", "audio"]],
    [codexAstra, "codex-subscription", 272_000, 258_400, ["text", "image", "audio"]],
  ] as const)(
    "%s declares its route-specific limits and runnable capabilities",
    (id, providerId, raw, effective, inputModalities) => {
      const model = configuredModels(settings).find((candidate) => candidate.id === id)!;
      expect(model).toMatchObject({
        label: "GPT-6.3 Astra",
        providerId,
        upstreamModelId: astra,
        executionLimits: { contextWindowTokens: raw, effectiveContextWindowTokens: effective },
        capabilities: {
          reasoning: { efforts: ["low", "medium", "high", "xhigh", "max"] },
          inputModalities: [...inputModalities],
          outputModalities: ["text"],
          promptCaching: { upstream: "supported", runnable: true, mode: "implicit" },
        },
      });
      expect(model.capabilities.latencyModes.map((mode) => mode.id)).toEqual(["standard", "fast"]);
      expect(model.capabilities.latencyModes[1]?.billingMultiplierBps).toBe(20_000);
      expect(() =>
        resolveTurnExecutionPolicyV1(settings, {
          modelId: id,
          requestedModelId: id,
          modelSource: "explicit",
          reasoningEffort: "high",
          reasoningSource: "explicit",
          latencyMode: "ultrafast",
          latencyModeSource: "explicit",
        }),
      ).toThrow(UnsupportedLatencyModeError);
    },
  );

  test("Codex turns accepted before audio keep their frozen policy", () => {
    const request = {
      modelId: codexAstra,
      requestedModelId: codexAstra,
      modelSource: "explicit",
      reasoningEffort: "high",
      reasoningSource: "explicit",
      latencyMode: "standard",
      latencyModeSource: "explicit",
    } as const;
    const current = resolveTurnExecutionPolicyV1(settings, request);
    const accepted = {
      ...current,
      definitionVersion: "sha256:f4a601c20d0e7ad8985f29227784268c9c470270befb9e6dcc2aec3212f75ebf",
    };
    expect(current.definitionVersion).not.toBe(accepted.definitionVersion);
    const recovered = assertTurnExecutionPolicyMatchesConfigV1(settings, accepted, request);
    expect(recovered.model.id).toBe(codexAstra);
    expect(recovered.model.definitionVersion).toBe(accepted.definitionVersion);
    expect(recovered.model.capabilities.inputModalities).toEqual(["text", "image"]);
    // Standard-only declarations with and without audio are both valid.
    // Fast being added later must not change the recording tool on recovery.
    for (const audio of [false, true]) {
      const providers = JSON.parse(settings.modelProvidersJson);
      const model = providers
        .find((provider: { id: string }) => provider.id === "codex-subscription")
        .models.find((candidate: { id: string }) => candidate.id === codexAstra);
      model.capabilities.latencyModes = model.capabilities.latencyModes.filter(
        (mode: { id: string }) => mode.id === "standard",
      );
      if (!audio) model.capabilities.inputModalities = ["text", "image"];
      const older = resolveTurnExecutionPolicyV1(
        { ...settings, modelProvidersJson: JSON.stringify(providers) },
        request,
      );
      const resumed = assertTurnExecutionPolicyMatchesConfigV1(settings, older, request);
      expect(resumed.model.capabilities.inputModalities).toEqual(
        model.capabilities.inputModalities,
      );
    }
    const next = assertTurnExecutionPolicyMatchesConfigV1(settings, current, request);
    expect(next.model.capabilities.inputModalities).toContain("audio");
  });

  test("prices Standard at the published rates and Fast at 2×", () => {
    const schedule = defaultModelPricing[astra]!;
    expect(selectModelPricing(schedule, 272_000)).toEqual({
      inputMicrosPerMillionTokens: 8_000_000,
      cachedInputMicrosPerMillionTokens: 400_000,
      cacheWriteMicrosPerMillionTokens: 10_000_000,
      outputMicrosPerMillionTokens: 40_000_000,
      marginBps: 500,
    });
    expect(selectModelPricing(schedule, 272_001)).toEqual({
      inputMicrosPerMillionTokens: 16_000_000,
      cachedInputMicrosPerMillionTokens: 800_000,
      cacheWriteMicrosPerMillionTokens: 20_000_000,
      outputMicrosPerMillionTokens: 60_000_000,
      marginBps: 500,
    });
    expect(configuredModelListPricingSchedules(settings)[codexAstra]).toEqual(schedule);
    const usage = { inputTokens: 272_001, outputTokens: 1_000 };
    const standard = calculateModelUsageCostBreakdown(settings, astra, usage);
    const fast = calculateModelUsageCostBreakdown(settings, astra, usage, { latencyMode: "fast" });
    expect(fast.providerCostMicros).toBe(2 * standard.providerCostMicros);
  });
});
