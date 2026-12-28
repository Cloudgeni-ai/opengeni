import { describe, expect, test } from "bun:test";
import { assertSafeRelPathOrRoot } from "../src/sandbox/channel-a/workspace-paths";

describe("workspace relative path trimming", () => {
  test("drops trailing slashes and keeps the ones between", () => {
    for (const [input, expected] of [
      ["", ""],
      ["a", "a"],
      ["a/b", "a/b"],
      ["a/b//", "a/b"],
      ["a//b/", "a//b"],
      [" a/ ", " a/ "],
    ] as const) {
      expect(assertSafeRelPathOrRoot(input)).toBe(expected);
    }
  });

  test("trims a long path in time proportional to its length", () => {
    const path = `a${"/".repeat(100_000)}b`;
    const startedAt = performance.now();
    expect(assertSafeRelPathOrRoot(path) === path).toBe(true);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });
});
