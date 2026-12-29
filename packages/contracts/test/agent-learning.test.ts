import { describe, expect, test } from "bun:test";
import { AgentLearningOverrides, DEFAULT_AGENT_LEARNING } from "../src/agent-learning";

describe("agent learning policy", () => {
  test("all unsaved categories are automatic", () => {
    expect(DEFAULT_AGENT_LEARNING).toEqual({
      knowledge: "automatic",
      instructions: "automatic",
      skills: "automatic",
    });
  });

  test("a stored override is a mode; Use default is not one", () => {
    expect(AgentLearningOverrides.parse({ knowledge: "review_first", skills: "off" })).toEqual({
      knowledge: "review_first",
      skills: "off",
    });
    expect(AgentLearningOverrides.safeParse({ knowledge: "inherit" }).success).toBe(false);
  });
});
