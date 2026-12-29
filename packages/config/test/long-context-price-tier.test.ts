import { describe, expect, test } from "bun:test";
import {
  assertTurnExecutionPolicyMatchesConfigV1,
  configuredModels,
  getSettings,
  resolveTurnExecutionPolicyV1,
  workspaceModelCompactionPolicy,
} from "../src";

describe("the public OpenAI Astra default stays below the long-context price tier", () => {
  test.each(["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-astra"])(
    "%s defaults to 272,000 / 258,400 / 244,800",
    (id) => {
      const settings = getSettings({ OPENGENI_ENV: "test", OPENGENI_OPENAI_ALLOWED_MODELS: id });
      const model = configuredModels(settings).find((candidate) => candidate.id === id)!;
      expect(model.executionLimits).toMatchObject({
        contextWindowTokens: 272_000,
        effectiveContextWindowTokens: 258_400,
        autoCompactTokenLimit: 244_800,
      });
      const policy = workspaceModelCompactionPolicy(settings, model, {});
      expect(policy.effectiveTokens).toBe(244_800);
      expect(policy.maximumTokens).toBeLessThan(272_001);
      expect(model.pricing?.inputTokenTiers?.[0]?.minimumInputTokens).toBe(272_001);
    },
  );

  test.each(["gpt-6.2-sol", "gpt-6-sol", "gpt-6-luna"])("%s keeps its previous budget", (id) => {
    const settings = getSettings({ OPENGENI_ENV: "test", OPENGENI_OPENAI_ALLOWED_MODELS: id });
    const model = configuredModels(settings).find((candidate) => candidate.id === id)!;
    expect(model.executionLimits.contextWindowTokens).toBe(1_050_000);
    expect(workspaceModelCompactionPolicy(settings, model, {}).effectiveTokens).toBe(922_000);
  });

  test("Azure and compatible endpoints retain their configured windows", () => {
    for (const env of [
      {
        OPENGENI_OPENAI_PROVIDER: "azure",
        OPENGENI_AZURE_OPENAI_API_KEY: "fixture",
        OPENGENI_AZURE_OPENAI_BASE_URL: "https://fixture.openai.azure.com/openai/v1",
      },
      { OPENGENI_OPENAI_BASE_URL: "https://compatible.example/v1" },
    ]) {
      const settings = getSettings({
        OPENGENI_ENV: "test",
        OPENGENI_CONTEXT_WINDOW_TOKENS: "500000",
        ...env,
      });
      const model = configuredModels(settings).find(
        (candidate) => candidate.id === "gpt-6.2-astra",
      )!;
      expect(model.executionLimits.contextWindowTokens).toBe(500_000);
    }
  });

  test.each(["gpt-6.3-astra", "gpt-6.2-astra"])(
    "%s respects earlier compaction and smaller effective budgets",
    (id) => {
      const settings = getSettings({
        OPENGENI_ENV: "test",
        OPENGENI_CONTEXT_AUTO_COMPACT_THRESHOLD_TOKENS: "100000",
        OPENGENI_CONTEXT_EFFECTIVE_WINDOW_TOKENS: "160000",
      });
      const model = configuredModels(settings).find((candidate) => candidate.id === id)!;
      expect(model.executionLimits.effectiveContextWindowTokens).toBe(160_000);
      expect(workspaceModelCompactionPolicy(settings, model, {}).effectiveTokens).toBe(100_000);
      const ratio = getSettings({
        OPENGENI_ENV: "test",
        OPENGENI_COMPACTION_THRESHOLD_RATIO: "0.5",
      });
      const byRatio = configuredModels(ratio).find((candidate) => candidate.id === id)!;
      expect(workspaceModelCompactionPolicy(ratio, byRatio, {}).effectiveTokens).toBe(136_000);
    },
  );

  test("the cap cannot raise the previous window minus its reserved output", () => {
    const settings = getSettings({
      OPENGENI_ENV: "test",
      OPENGENI_CONTEXT_WINDOW_TOKENS: "300000",
    });
    const model = configuredModels(settings).find((candidate) => candidate.id === "gpt-6.2-astra")!;
    expect(model.executionLimits.effectiveContextWindowTokens).toBe(172_000);
    expect(workspaceModelCompactionPolicy(settings, model, {}).effectiveTokens).toBe(172_000);
  });

  test("a lower operator window is left as it is", () => {
    const settings = getSettings({
      OPENGENI_ENV: "test",
      OPENGENI_OPENAI_ALLOWED_MODELS: "gpt-6.2-astra",
      OPENGENI_CONTEXT_WINDOW_TOKENS: "200000",
    });
    const model = configuredModels(settings).find((candidate) => candidate.id === "gpt-6.2-astra")!;
    expect(model.executionLimits.contextWindowTokens).toBe(200_000);
    expect(model.executionLimits.effectiveContextWindowTokens ?? null).toBeNull();
  });

  test.each([
    ["gpt-6.3-astra", "sha256:96b0c685b48b6013cfe3c28e81bdbb6db7d0001bea23f05e6423594c09917edc"],
    ["gpt-6.2-astra", "sha256:c20bc480f887f5e9808a82893d10ac8483f242a548ea6ad9bb3279d1a65f9849"],
    ["gpt-6-astra", "sha256:63eaa377ebca1765aa612d7e0cd5022a41ee0e35a62b6f5bd3097d5e049178b3"],
  ] as const)("%s accepted before the cap keeps running with the capped limits", (id, digest) => {
    const settings = getSettings({
      OPENGENI_ENV: "test",
      OPENGENI_OPENAI_API_KEY: "fixture",
      OPENGENI_OPENAI_ALLOWED_MODELS: id,
    });
    const request = {
      modelId: id,
      requestedModelId: id,
      modelSource: "explicit" as const,
      reasoningEffort: "medium" as const,
      reasoningSource: "explicit" as const,
      latencyMode: "standard" as const,
      latencyModeSource: "explicit" as const,
    };
    const current = resolveTurnExecutionPolicyV1(settings, request);
    // The digest the previous release froze for this configuration, with the
    // 1,050,000-token deployment window (and, for gpt-6.3-astra, before it
    // declared audio input).
    const accepted = {
      ...current,
      definitionVersion: digest,
    };
    expect(accepted.definitionVersion).not.toBe(current.definitionVersion);
    const verified = assertTurnExecutionPolicyMatchesConfigV1(settings, accepted, request);
    expect(verified.model.executionLimits.contextWindowTokens).toBe(272_000);
    expect(() =>
      assertTurnExecutionPolicyMatchesConfigV1(
        settings,
        { ...accepted, definitionVersion: `sha256:${"0".repeat(64)}` },
        request,
      ),
    ).toThrow();
  });
});
