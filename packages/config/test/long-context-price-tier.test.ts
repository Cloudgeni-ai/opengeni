import { describe, expect, test } from "bun:test";
import {
  assertTurnExecutionPolicyMatchesConfigV1,
  configuredModels,
  getSettings,
  resolveTurnExecutionPolicyV1,
  workspaceModelCompactionPolicy,
} from "../src";

describe("built-in windows stay below the long-context price tier", () => {
  test.each([
    "gpt-6.3-astra",
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "gpt-6-astra",
    "gpt-6-sol",
    "gpt-6-luna",
  ])("%s defaults to 272,000 / 258,400 / 244,800", (id) => {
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

  test("a turn accepted before the cap keeps running with the capped limits", () => {
    const settings = getSettings({
      OPENGENI_ENV: "test",
      OPENGENI_OPENAI_API_KEY: "fixture",
      OPENGENI_OPENAI_ALLOWED_MODELS: "gpt-6.2-astra",
    });
    const request = {
      modelId: "gpt-6.2-astra",
      requestedModelId: "gpt-6.2-astra",
      modelSource: "explicit" as const,
      reasoningEffort: "medium" as const,
      reasoningSource: "explicit" as const,
      latencyMode: "standard" as const,
      latencyModeSource: "explicit" as const,
    };
    const current = resolveTurnExecutionPolicyV1(settings, request);
    // The digest the previous release froze for this configuration, with the
    // 1,050,000-token deployment window.
    const accepted = {
      ...current,
      definitionVersion: "sha256:c20bc480f887f5e9808a82893d10ac8483f242a548ea6ad9bb3279d1a65f9849",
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
