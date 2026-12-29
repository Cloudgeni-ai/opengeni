import { expect, test } from "bun:test";
import { TurnExecutionPolicyModelUnavailableError } from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import { loadDirectModelProviderConnection } from "../src";

// A chat on a direct workspace model connection that was since deleted: claim
// refuses with the typed, coded refusal (not a plain Error), so the turn
// records `model_unavailable` instead of an uncoded "Activity task failed".
test("a removed direct model connection refuses as model unavailable", async () => {
  const modelId = "workspace-compatible-00000000-0000-4000-8000-000000000001/my-model";
  let refusal: unknown;
  try {
    // No connections listed: nothing is read from the database.
    await loadDirectModelProviderConnection(
      null as never,
      testSettings(),
      "workspace-1",
      modelId,
      [],
    );
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toBeInstanceOf(TurnExecutionPolicyModelUnavailableError);
  expect(refusal).toMatchObject({
    code: "model_unavailable",
    modelId,
    message: "This model connection is no longer available",
  });
});
