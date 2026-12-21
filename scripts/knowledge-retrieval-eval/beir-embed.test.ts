import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportEmbeddingUsage } from "../../packages/documents/src/embedding-usage";
import type { DocumentEmbedder } from "../../packages/documents/src/index";
import { SpendLedger, tokensOf, type LedgerLine } from "./beir-budget";
import {
  bandedEmbedding,
  BandedDeterministicEmbedder,
  embedBatch,
  fillCache,
  type BatchInput,
  type FillOptions,
} from "./beir-embed";
import { EmbeddingCache, truncateAndNormalize } from "./beir-embedding-cache";

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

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

  test("a 429 is retried by the harness alone, each attempt paced again", async () => {
    const sent: unknown[] = [];
    const refusedOnce: DocumentEmbedder = {
      ...stub(25, "answer"),
      async embedMany(texts, options) {
        sent.push(options);
        if (sent.length === 1) throw Object.assign(new Error("rate limited"), { status: 429 });
        return stub(25, "answer").embedMany(texts);
      },
    };
    let reservations = 0;
    const { result, lines } = run(refusedOnce, {
      reserve: async () => {
        reservations += 1;
      },
    });
    expect(await result).toBe(25);
    // The client is told not to retry: every request it sends is one the pacer let through.
    expect(sent).toEqual([{ retry: false }, { retry: false }]);
    expect(reservations).toBe(2);
    // The refusal reported no usage, so it was not billed.
    expect(lines.map((line) => line.tokens)).toEqual([25]);
  });

  test("a dropped connection is retried and counted at the estimate", async () => {
    class APIConnectionError extends Error {}
    let calls = 0;
    const droppedOnce: DocumentEmbedder = {
      ...stub(25, "answer"),
      async embedMany(texts) {
        calls += 1;
        if (calls === 1) throw new APIConnectionError("socket hang up");
        return stub(25, "answer").embedMany(texts);
      },
    };
    const { result, lines } = run(droppedOnce);
    expect(await result).toBe(65);
    expect(lines).toMatchObject([
      { tokens: 40, counted: "estimate" },
      { tokens: 25, counted: "provider" },
    ]);
  });

  test("another error is not retried", async () => {
    let calls = 0;
    const failing: DocumentEmbedder = {
      ...stub(25, "answer"),
      async embedMany() {
        calls += 1;
        throw Object.assign(new Error("bad request"), { status: 400 });
      },
    };
    await expect(run(failing).result).rejects.toThrow(/bad request/);
    expect(calls).toBe(1);
  });

  test("a local embedder records nothing", async () => {
    const { result, lines, stored } = run(stub(null, "answer"), { local: true, estimateTokens: 0 });
    expect(await result).toBe(0);
    expect(lines).toEqual([]);
    expect(stored).toHaveLength(2);
  });
});

describe("filling the cache against a shared budget", () => {
  /** A provider that counts exactly the estimate, and can be held mid-request. */
  function provider(model: string, gate?: Promise<void>, started?: () => void): DocumentEmbedder {
    return {
      model,
      dimensions: 4,
      async embedMany(texts) {
        started?.();
        await gate;
        const tokens = texts.reduce((sum, text) => sum + tokensOf(text), 0);
        reportEmbeddingUsage({
          model,
          endpoint: "stub",
          inputs: texts.length,
          inputTokens: tokens,
          totalTokens: tokens,
        });
        return texts.map(() => [1, 0, 0, 0]);
      },
      async embedQuery() {
        return [1, 0, 0, 0];
      },
    };
  }

  // One dollar a token, so each run below costs its token count in dollars.
  const options = (budgetUsd: number): FillOptions => ({
    local: false,
    pricePerMillion: 1_000_000,
    budgetUsd,
    estimateOnly: false,
    embedConcurrency: 2,
    maxTokensPerMinute: 0,
  });
  const texts = (words: string[]) =>
    (async function* () {
      yield words;
    })();

  test("two runs of different models cannot both spend the same remaining budget", async () => {
    const root = mkdtempSync(join(tmpdir(), "beir-fill-test-"));
    directories.push(root);
    const wordsA = ["alpha beta gamma", "delta epsilon"];
    const wordsB = ["zeta eta theta", "iota kappa"];
    const costA = wordsA.reduce((sum, text) => sum + tokensOf(text), 0);
    const costB = wordsB.reduce((sum, text) => sum + tokensOf(text), 0);
    // Room for either run, not both.
    const budget = Math.max(costA, costB) + 1;
    expect(costA + costB).toBeGreaterThan(budget);

    const cacheA = new EmbeddingCache(root, "model-a", 4);
    const cacheB = new EmbeddingCache(root, "model-b", 4);
    const ledgerA = new SpendLedger(join(root, "spend-ledger.jsonl"));
    const ledgerB = new SpendLedger(join(root, "spend-ledger.jsonl"));
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let sent!: () => void;
    const inFlight = new Promise<void>((resolve) => (sent = resolve));
    try {
      const runA = fillCache({
        texts: texts(wordsA),
        cache: cacheA,
        options: options(budget),
        ledger: ledgerA,
        label: "a",
        embedder: () => provider("model-a", gate, sent),
      });
      await inFlight;
      // While A's request is in flight, B is refused before it checks the budget.
      await expect(
        fillCache({
          texts: texts(wordsB),
          cache: cacheB,
          options: options(budget),
          ledger: ledgerB,
          label: "b",
          embedder: () => provider("model-b"),
        }),
      ).rejects.toThrow(/Another run is making paid embedding calls/);
      open();
      expect((await runA).spentUsd).toBe(costA);

      // After A, B sees A's spend and is refused by the budget.
      await expect(
        fillCache({
          texts: texts(wordsB),
          cache: cacheB,
          options: options(budget),
          ledger: ledgerB,
          label: "b",
          embedder: () => provider("model-b"),
        }),
      ).rejects.toThrow(/^Refused/);
      expect(ledgerB.total()).toBe(costA);
      expect(cacheB.size).toBe(0);
    } finally {
      cacheA.close();
      cacheB.close();
    }
  });

  test("a run with nothing to embed takes no lock", async () => {
    const root = mkdtempSync(join(tmpdir(), "beir-fill-test-"));
    directories.push(root);
    const cache = new EmbeddingCache(root, "model-a", 4);
    const ledger = new SpendLedger(join(root, "spend-ledger.jsonl"));
    const held = ledger.lockSpending();
    try {
      const estimate = await fillCache({
        texts: texts(["alpha"]),
        cache,
        options: { ...options(100), estimateOnly: true },
        ledger,
        label: "a",
        embedder: () => provider("model-a"),
      });
      expect(estimate.uncached).toBe(1);
    } finally {
      held.release();
      cache.close();
    }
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
