import { describe, expect, test } from "bun:test";
import { needsFinalReply } from "../src/activities/agent-turn/final-reply";

const empty = {
  output: "",
  inputWaitYielded: false,
  interrupted: false,
  maintenance: false,
  toolsExecuted: true,
  completedGoal: false,
};

describe("same-turn final reply handoff", () => {
  test("nudges empty or whitespace-only finals after tools or a completed goal", () => {
    expect(needsFinalReply(empty)).toBe(true);
    expect(needsFinalReply({ ...empty, output: " \n\t" })).toBe(true);
    expect(needsFinalReply({ ...empty, toolsExecuted: false, completedGoal: true })).toBe(true);
  });
  test("asks for a real answer when the only output was a hidden search-record copy", () => {
    const quiet = { ...empty, toolsExecuted: false, completedGoal: false };
    expect(needsFinalReply(quiet)).toBe(false);
    expect(needsFinalReply({ ...quiet, suppressedEcho: true })).toBe(true);
    expect(needsFinalReply({ ...quiet, suppressedEcho: true, inputWaitYielded: true })).toBe(false);
    expect(needsFinalReply({ ...quiet, suppressedEcho: true, maintenance: true })).toBe(false);
  });
  test("asks for a reply when a model response had no text and no tool call", () => {
    // A machine-started turn (a delivered update) has run no tools yet.
    const quiet = { ...empty, toolsExecuted: false, completedGoal: false };
    expect(needsFinalReply({ ...quiet, contentlessResponse: true })).toBe(true);
    expect(needsFinalReply({ ...quiet, contentlessResponse: true, maintenance: true })).toBe(false);
    expect(needsFinalReply({ ...quiet, contentlessResponse: true, inputWaitYielded: true })).toBe(
      false,
    );
  });
  test("preserves deliberate waits, approvals, maintenance, and ordinary answers", () => {
    for (const patch of [
      { inputWaitYielded: true },
      { interrupted: true },
      { maintenance: true },
      { output: "Delivered." },
      { toolsExecuted: false },
      { output: undefined },
    ])
      expect(needsFinalReply({ ...empty, ...patch })).toBe(false);
  });
});
