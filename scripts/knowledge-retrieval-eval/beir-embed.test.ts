import { describe, expect, test } from "bun:test";
import { reportEmbeddingUsage } from "../../packages/documents/src/embedding-usage";
import type { DocumentEmbedder } from "../../packages/documents/src/index";
import type { LedgerLine } from "./beir-budget";
import {
  bandedEmbedding,
  BandedDeterministicEmbedder,
  embedBatch,
  type BatchInput,
} from "./beir-embed";
import { truncateAndNormalize } from "./beir-embedding-cache";

const batch = [
  ["a".repeat(64), "first text"],
  ["b".repeat(64), "second text"],
] as const;

/** A provider stub: reports `inputTokens` for its request, then answers or throws. */
function stub(inputTokens: number | null, outcome: "answer" | Error): DocumentEmbedder {
  return {
    model: "model",
    dimensions: 2,
    async embedMany(texts) {
      reportEmbeddingUsage({
        model: "model",
        endpoint: "stub",
        inputs: texts.length,
        inputTokens,
        totalTokens: inputTokens,
      });
      if (outcome instanceof Error) throw outcome;
      return texts.map(() => [1, 0]);
    },
    async embedQuery() {
      return [1, 0];
    },
  };
}

function run(embedder: DocumentEmbedder, overrides: Partial<BatchInput> = {}) {
  const lines: Omit<LedgerLine, "at">[] = [];
  const stored: string[] = [];
  const result = embedBatch({
    batch,
    embedder,
    store: (items) => stored.push(...items.map((item) => item.key)),
    ledger: { record: (line) => lines.push(line) },
    estimateTokens: 40,
    pricePerMillion: 1_000_000,
    local: false,
    note: "test",
    reserve: async () => undefined,
    sleep: async () => undefined,
    ...overrides,
  });
  return { result, lines, stored };
}

describe("embedding a batch", () => {
  test("records the provider's count, then stores the vectors", async () => {
    const { result, lines, stored } = run(stub(25, "answer"));
    expect(await result).toBe(25);
    expect(lines).toEqual([
      { model: "model", tokens: 25, counted: "provider", usd: 25, note: "test" },
    ]);
    expect(stored).toEqual([batch[0][0], batch[1][0]]);
  });

  test("a failed cache write still leaves the billed request in the ledger", async () => {
    const { result, lines } = run(stub(25, "answer"), {
      store: () => {
        throw new Error("ENOSPC: no space left on device");
      },
    });
    await expect(result).rejects.toThrow(/ENOSPC/);
    expect(lines.map((line) => line.tokens)).toEqual([25]);
  });

  test("a response that reported usage and then failed is recorded", async () => {
    const { result, lines } = run(stub(25, new Error("embedding response has 1 vectors for 2")));
    await expect(result).rejects.toThrow(/vectors/);
    expect(lines.map((line) => line.tokens)).toEqual([25]);
  });

  test("an answer without a count records the estimate", async () => {
    const { result, lines } = run(stub(null, "answer"));
    await result;
    expect(lines).toMatchObject([{ tokens: 40, counted: "estimate" }]);
  });

  test("a refused request that reported nothing records nothing and is retried", async () => {
    let calls = 0;
    const refusedOnce: DocumentEmbedder = {
      ...stub(25, "answer"),
      async embedMany(texts) {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error("rate limited"), { status: 429 });
        return stub(25, "answer").embedMany(texts);
      },
    };
    const { result, lines } = run(refusedOnce);
    expect(await result).toBe(25);
    expect(calls).toBe(2);
    expect(lines.map((line) => line.tokens)).toEqual([25]);
  });

  test("a local embedder records nothing", async () => {
    const { result, lines, stored } = run(stub(null, "answer"), { local: true, estimateTokens: 0 });
    expect(await result).toBe(0);
    expect(lines).toEqual([]);
    expect(stored).toHaveLength(2);
  });
});

describe("the banded deterministic embedder", () => {
  test("a one-word query is nonzero at every size", async () => {
    const embedder = new BandedDeterministicEmbedder();
    for (const query of ["Small", "passage?", "x", "Small passage?", "?", ""]) {
      const [full] = await embedder.embedMany([query]);
      expect(full).toHaveLength(3_072);
      for (const dimensions of [3_072, 1_536, 1_024, 512, 2, 1])
        expect(() => truncateAndNormalize(full!, dimensions)).not.toThrow();
      // The first value is positive, so every size from 1 to 3,072 keeps a nonzero part.
      expect(full![0]).toBeGreaterThan(0);
    }
  });

  test("is unit length and the same for the same text", () => {
    const vector = bandedEmbedding("deterministic text");
    expect(Math.hypot(...vector)).toBeCloseTo(1, 6);
    expect(bandedEmbedding("deterministic text")).toEqual(vector);
    expect(bandedEmbedding("other text")).not.toEqual(vector);
  });
});
