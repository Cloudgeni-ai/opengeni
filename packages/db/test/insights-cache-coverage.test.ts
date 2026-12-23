import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const sourcePath = new URL("../src/insights-model-bundle.ts", import.meta.url);

describe("Insights cache coverage SQL", () => {
  test("counts only calls with both cache-read and input telemetry", async () => {
    const source = await readFile(sourcePath, "utf8");
    const knownCalls = [...source.matchAll(/^.* as cache_known_calls\b.*$/gmu)].map(([line]) =>
      line.trim(),
    );

    // One rule per call, and one sum of it: nothing counts calls another way.
    expect(knownCalls).toEqual([
      "(f.cached_tokens is not null and f.input_tokens is not null)::int as cache_known_calls,",
      "sum(fact.cache_known_calls)::bigint as cache_known_calls,",
    ]);
  });
});
