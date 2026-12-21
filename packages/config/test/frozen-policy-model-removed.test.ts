import { expect, test } from "bun:test";
import {
  assertTurnExecutionPolicyMatchesConfigV1,
  getSettings,
  resolveTurnExecutionPolicyV1,
  TurnExecutionPolicyModelUnavailableError,
} from "../src";

// A turn accepted while its model was configured, claimed after the model left
// the catalog, refuses with the typed, coded error (not a plain Error), so the
// worker records `model_unavailable` on `turn.failed`.
test("a frozen policy whose model was removed refuses as model unavailable", () => {
  const request = {
    modelId: "gpt-6.2-astra",
    requestedModelId: null,
    modelSource: "session" as const,
    reasoningEffort: "low" as const,
    reasoningSource: "session" as const,
  };
  const before = getSettings({
    OPENGENI_ENV: "test",
    OPENGENI_OPENAI_API_KEY: "test",
    OPENGENI_OPENAI_MODEL: "gpt-6.2-sol",
    OPENGENI_OPENAI_ALLOWED_MODELS: "gpt-6.2-sol,gpt-6.2-astra",
  });
  const accepted = resolveTurnExecutionPolicyV1(before, request);
  const after = getSettings({
    OPENGENI_ENV: "test",
    OPENGENI_OPENAI_API_KEY: "test",
    OPENGENI_OPENAI_MODEL: "gpt-6.2-sol",
    OPENGENI_OPENAI_ALLOWED_MODELS: "gpt-6.2-sol",
  });
  const expected = { modelId: request.modelId, reasoningEffort: request.reasoningEffort };
  expect(() => assertTurnExecutionPolicyMatchesConfigV1(before, accepted, expected)).not.toThrow();

  let refusal: unknown;
  try {
    assertTurnExecutionPolicyMatchesConfigV1(after, accepted, expected);
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toBeInstanceOf(TurnExecutionPolicyModelUnavailableError);
  expect(refusal).toMatchObject({
    code: "model_unavailable",
    modelId: accepted.productModelId,
    // Clients already humanize this exact message.
    message: "Turn execution policy model is no longer configured",
  });
});
