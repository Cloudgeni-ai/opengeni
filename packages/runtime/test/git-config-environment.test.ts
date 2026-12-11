import { describe, expect, test } from "bun:test";
import { mergeGitConfigEnvironment } from "../src/sandbox";

describe("mergeGitConfigEnvironment", () => {
  test("appends the overlay's entries after the base's", () => {
    expect(
      mergeGitConfigEnvironment(
        { A: "base", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "k0", GIT_CONFIG_VALUE_0: "v0" },
        {
          A: "overlay",
          B: "b",
          GIT_CONFIG_COUNT: "2",
          GIT_CONFIG_KEY_0: "x0",
          GIT_CONFIG_VALUE_0: "",
          GIT_CONFIG_KEY_1: "x1",
          GIT_CONFIG_VALUE_1: "y1",
        },
      ),
    ).toEqual({
      A: "overlay",
      B: "b",
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "k0",
      GIT_CONFIG_VALUE_0: "v0",
      GIT_CONFIG_KEY_1: "x0",
      GIT_CONFIG_VALUE_1: "",
      GIT_CONFIG_KEY_2: "x1",
      GIT_CONFIG_VALUE_2: "y1",
    });
  });

  test("an overlay without Git config is a plain spread", () => {
    const base = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "k", GIT_CONFIG_VALUE_0: "v" };
    expect(mergeGitConfigEnvironment(base, { C: "c" })).toEqual({ ...base, C: "c" });
    expect(mergeGitConfigEnvironment({}, { C: "c" })).toEqual({ C: "c" });
  });

  test("a malformed base count is treated as none", () => {
    expect(
      mergeGitConfigEnvironment(
        { GIT_CONFIG_COUNT: "x" },
        { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "k", GIT_CONFIG_VALUE_0: "v" },
      ),
    ).toEqual({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "k", GIT_CONFIG_VALUE_0: "v" });
  });

  test("GIT_CONFIG_PARAMETERS from both layers are joined, base first", () => {
    expect(
      mergeGitConfigEnvironment(
        { GIT_CONFIG_PARAMETERS: "'a.b=1'" },
        { GIT_CONFIG_PARAMETERS: "'c.d=2'", E: "e" },
      ),
    ).toEqual({ GIT_CONFIG_PARAMETERS: "'a.b=1' 'c.d=2'", E: "e" });
    expect(mergeGitConfigEnvironment({}, { GIT_CONFIG_PARAMETERS: "'c.d=2'" })).toEqual({
      GIT_CONFIG_PARAMETERS: "'c.d=2'",
    });
    expect(mergeGitConfigEnvironment({ GIT_CONFIG_PARAMETERS: "'a.b=1'" }, {})).toEqual({
      GIT_CONFIG_PARAMETERS: "'a.b=1'",
    });
  });
});
