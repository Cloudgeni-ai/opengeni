import { expect, test } from "bun:test";
import { acceptedPolicy, servingRevision } from "../../contracts/test/fixtures/turn-serving-policy";
import {
  assertTurnExecutionPolicyMatchesConfigV1,
  assertTurnServingPolicyMatchesConfigV1,
  configuredModels,
  getSettings,
  resolveTurnExecutionPolicyV1,
  TurnExecutionPolicyModelUnavailableError,
  withCodexCatalogProvider,
} from "../src";

const before = getSettings({
  OPENGENI_ENV: "test",
  OPENGENI_OPENAI_API_KEY: "test",
  OPENGENI_OPENAI_MODEL: "gpt-6.2-sol",
  OPENGENI_OPENAI_ALLOWED_MODELS: "gpt-6.2-sol,gpt-6.2-astra",
});
const after = getSettings({
  OPENGENI_ENV: "test",
  OPENGENI_OPENAI_API_KEY: "test",
  OPENGENI_OPENAI_MODEL: "gpt-6.2-sol",
  OPENGENI_OPENAI_ALLOWED_MODELS: "gpt-6.2-sol",
});

function accept(latencyMode?: "fast") {
  const request = {
    modelId: "gpt-6.2-astra",
    requestedModelId: null,
    modelSource: "session" as const,
    reasoningEffort: "low" as const,
    reasoningSource: "session" as const,
    ...(latencyMode ? { latencyMode, latencyModeSource: "session" as const } : {}),
  };
  const accepted = resolveTurnExecutionPolicyV1(before, request);
  const expected = {
    modelId: request.modelId,
    reasoningEffort: request.reasoningEffort,
    ...(latencyMode ? { latencyMode } : {}),
  };
  expect(() => assertTurnExecutionPolicyMatchesConfigV1(before, accepted, expected)).not.toThrow();
  return { accepted, expected };
}

function refusal(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a refusal");
}

// A turn accepted while its model was configured, claimed after the model left
// the catalog, refuses with the typed, coded error (not a plain Error), so the
// worker records `model_unavailable` on `turn.failed`.
test("a frozen policy whose model was removed refuses as model unavailable", () => {
  for (const latencyMode of [undefined, "fast"] as const) {
    const { accepted, expected } = accept(latencyMode);
    const error = refusal(() =>
      assertTurnExecutionPolicyMatchesConfigV1(after, accepted, expected),
    );
    expect(error).toBeInstanceOf(TurnExecutionPolicyModelUnavailableError);
    expect(error).toMatchObject({
      code: "model_unavailable",
      modelId: accepted.productModelId,
      // Clients already humanize this exact message.
      message: "Turn execution policy model is no longer configured",
    });
  }
});

test("a missing failover serving model stays a plain error", () => {
  // The chat's own model is fine; only the failover candidate is gone.
  const enabled = withCodexCatalogProvider(
    getSettings({
      OPENGENI_ENV: "test",
      OPENGENI_CODEX_SUBSCRIPTION_ENABLED: "true",
      OPENGENI_SUBSCRIPTION_CROSS_PROVIDER_FAILOVER_ENABLED: "true",
    }),
  );
  const model = configuredModels(enabled).find(
    (candidate) => candidate.credentialSource.kind === "connected_subscription",
  )!;
  const revision = servingRevision({
    policy: resolveTurnExecutionPolicyV1(enabled, {
      modelId: model.id,
      requestedModelId: null,
      modelSource: "continuation",
      reasoningEffort: "medium",
      reasoningSource: "continuation",
    }),
  });
  const error = refusal(() =>
    assertTurnServingPolicyMatchesConfigV1(
      enabled,
      { ...revision, policy: { ...revision.policy, productModelId: "missing/model" } },
      acceptedPolicy,
    ),
  );
  expect(error).not.toBeInstanceOf(TurnExecutionPolicyModelUnavailableError);
  expect(error).toMatchObject({ message: "Turn execution policy model is no longer configured" });
});
