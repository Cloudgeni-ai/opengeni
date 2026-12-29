import { describe, expect, test } from "bun:test";
import { parseArgs } from "./run";

describe("command line", () => {
  test("reads --name value and --name=value alike", () => {
    const spaced = parseArgs(["word", "run", "--budget-usd", "1", "--max-usd", "0.5", "--dry-run"]);
    const joined = parseArgs(["word", "run", "--budget-usd=1", "--max-usd=0.5", "--dry-run"]);
    for (const { positional, flags } of [spaced, joined]) {
      expect(positional).toEqual(["word", "run"]);
      expect(flags.get("budget-usd")).toBe("1");
      expect(flags.get("max-usd")).toBe("0.5");
      expect(flags.get("dry-run")).toBe("true");
    }
    expect(parseArgs(["word", "run", "--dry-run=false"]).flags.get("dry-run")).toBe("false");
  });

  test("refuses an option it does not know, so a misspelled limit never drops", () => {
    expect(() => parseArgs(["word", "run", "--budget=1"])).toThrow(/unknown option --budget/);
    expect(() => parseArgs(["word", "run", "--max-usd"])).toThrow(/--max-usd needs a value/);
    expect(() => parseArgs(["word", "run", "--max-usd="])).toThrow(/needs a value/);
    expect(() => parseArgs(["word", "run", "--max-usd", "--dry-run"])).toThrow(/needs a value/);
    expect(() => parseArgs(["word", "run", "--out", "a", "--out=b"])).toThrow(/twice/);
    expect(() => parseArgs(["word", "run", "--dry-run", "true"])).toThrow(/unexpected argument/);
  });
});
