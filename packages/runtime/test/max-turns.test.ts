import { describe, expect, test } from "bun:test";
import { ScriptedModel, functionCall } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { buildOpenGeniAgent, isMaxTurnsExceeded, runAgentStream } from "../src/index";

async function errorOf(model: ScriptedModel): Promise<unknown> {
  const settings = testSettings({
    sandboxBackend: "none",
    webSearchEnabled: false,
    agentMaxModelCallsPerTurn: 2,
  });
  const agent = buildOpenGeniAgent(settings, [], { model });
  try {
    const stream = await runAgentStream(agent, "Keep going", settings);
    for await (const _event of stream) {
      // Only the end of the run matters here.
    }
    await stream.completed;
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("isMaxTurnsExceeded", () => {
  test("recognizes a run that used all its model calls", async () => {
    const model = new ScriptedModel(
      [1, 2, 3].map((call) => ({ output: [functionCall("missing_tool", {}, `call-${call}`)] })),
    );
    const error = await errorOf(model);
    expect(model.calls).toBe(2);
    expect(isMaxTurnsExceeded(error)).toBe(true);
  });

  test("leaves another failure a failure", async () => {
    const failure = new Error("The provider failed");
    const error = await errorOf(new ScriptedModel([{ error: failure }]));
    expect(error).toBe(failure);
    expect(isMaxTurnsExceeded(error)).toBe(false);
  });
});
