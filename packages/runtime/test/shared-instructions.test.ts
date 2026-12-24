import { expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import { buildOpenGeniAgent, persistentAgentInstructionInspectionFor } from "../src/index";

const instructionsOf = (sessionInstructions: string) =>
  persistentAgentInstructionInspectionFor(
    buildOpenGeniAgent(testSettings({ sandboxBackend: "none" }), [], { sessionInstructions }),
  );

test("turns with the same instructions hold one copy of them", () => {
  const first = instructionsOf("Answer in one sentence.");
  expect(first.composed).toContain("Answer in one sentence.");
  expect(instructionsOf("Answer in one sentence.")).toBe(first);
  const other = instructionsOf("Answer in two sentences.");
  expect(other).not.toBe(first);
  expect(other.composed).toContain("Answer in two sentences.");
  expect(other.composed).not.toContain("Answer in one sentence.");
  // Shared by every turn, so none may change it.
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen(first.layers[0])).toBe(true);
});
