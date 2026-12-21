import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportEmbeddingUsage } from "../../packages/documents/src/embedding-usage";
import type { DocumentEmbedder } from "../../packages/documents/src/index";
import { RunRefused, SpendGuard, SpendLedger, tokensOf } from "./beir-budget";
import {
  bandedEmbedding,
  BandedDeterministicEmbedder,
  embedBatch,
  fillCache,
  FillStopped,
  packBatches,
  pool,
  type BatchInput,
  type FillOptions,
} from "./beir-embed";
import { cacheKey, EmbeddingCache, truncateAndNormalize } from "./beir-embedding-cache";

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "beir-embed-test-"));
  directories.push(directory);
  return directory;
}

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

/**
 * One batch with a 40-token estimate against a real ledger. At the default
 * price of one dollar a token, dollars equal tokens.
 */
function run(
  embedder: DocumentEmbedder,
  overrides: Partial<BatchInput> = {},
  terms: { budgetUsd?: number; pricePerMillion?: number } = {},
) {
  const ledger = new SpendLedger(join(scratch(), "spend.jsonl"));
  const spend = new SpendGuard(ledger, {
    budgetUsd: terms.budgetUsd ?? 1_000_000,
    pricePerMillion: terms.pricePerMillion ?? 1_000_000,
    model: "model",
    note: "test",
  });
  const stored: string[] = [];
  const result = embedBatch({
    batch,
    embedder,
    store: (items) => stored.push(...items.map((item) => item.key)),
    spend,
    estimateTokens: 40,
    reserve: async () => undefined,
    sleep: async () => undefined,
    ...overrides,
  });
  /** What each request cost, as settled. */
  const settled = () => ledger.lines().filter((line) => line.settles);
  return { result, ledger, settled, stored };
}

describe("embedding a batch", () => {
  test("holds the estimate before sending, then settles at the provider's count", async () => {
    const atSend: number[] = [];
    const { result, ledger, settled, stored } = run({
      ...stub(25, "answer"),
      async embedMany(texts) {
        // A run killed now would still have counted this request.
        atSend.push(ledger.total());
        return stub(25, "answer").embedMany(texts);
      },
    });
    expect(await result).toBe(25);
    expect(atSend).toEqual([40]);
    expect(settled()).toMatchObject([{ tokens: 25, counted: "provider", usd: 25 }]);
    expect(ledger.lines()).toHaveLength(2);
    expect(ledger.total()).toBe(25);
    expect(stored).toEqual([batch[0][0], batch[1][0]]);
  });

  test("a failed cache write still leaves the billed request in the ledger", async () => {
    const { result, ledger } = run(stub(25, "answer"), {
      store: () => {
        throw new Error("ENOSPC: no space left on device");
      },
    });
    await expect(result).rejects.toThrow(/ENOSPC/);
    expect(ledger.total()).toBe(25);
  });

  test("a response that reported usage and then failed is recorded", async () => {
    const { result, ledger } = run(stub(25, new Error("embedding response has 1 vectors for 2")));
    await expect(result).rejects.toThrow(/vectors/);
    expect(ledger.total()).toBe(25);
  });

  test("an answer without a count records the estimate", async () => {
    const { result, settled } = run(stub(null, "answer"));
    await result;
    expect(settled()).toMatchObject([{ tokens: 40, counted: "estimate" }]);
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
    const { result, settled } = run(refusedOnce, {
      reserve: async () => {
        reservations += 1;
      },
    });
    expect(await result).toBe(25);
    // The client is told not to retry: every request it sends is one the pacer let through.
    expect(sent).toEqual([{ retry: false }, { retry: false }]);
    expect(reservations).toBe(2);
    // The refusal reported no usage, so it was not billed.
    expect(settled().map((line) => line.usd)).toEqual([0, 25]);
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
    const { result, settled, ledger } = run(droppedOnce);
    expect(await result).toBe(65);
    expect(settled()).toMatchObject([
      { tokens: 40, counted: "estimate" },
      { tokens: 25, counted: "provider" },
    ]);
    expect(ledger.total()).toBe(65);
  });

  test("a retry that would cross the cap is refused before it is sent", async () => {
    class APIConnectionError extends Error {}
    let calls = 0;
    const dropping: DocumentEmbedder = {
      ...stub(40, "answer"),
      async embedMany() {
        calls += 1;
        throw new APIConnectionError("socket hang up");
      },
    };
    // A $1 cap and a batch estimated at $1: the dropped first request may have cost
    // that dollar, so a second could only cross the cap.
    const { result, ledger } = run(dropping, {}, { budgetUsd: 1, pricePerMillion: 25_000 });
    await expect(result).rejects.toThrow(/^Refused/);
    expect(calls).toBe(1);
    expect(ledger.total()).toBeCloseTo(1, 9);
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

  test("a stopped run sends nothing", async () => {
    let calls = 0;
    const counting: DocumentEmbedder = {
      ...stub(25, "answer"),
      async embedMany(texts) {
        calls += 1;
        return stub(25, "answer").embedMany(texts);
      },
    };
    const { result, ledger } = run(counting, { stopped: () => true });
    await expect(result).rejects.toBeInstanceOf(FillStopped);
    expect(calls).toBe(0);
    expect(ledger.lines()).toEqual([]);
  });

  test("a local embedder records nothing", async () => {
    const { result, ledger, stored } = run(stub(null, "answer"), {
      spend: null,
      estimateTokens: 0,
    });
    expect(await result).toBe(0);
    expect(ledger.lines()).toEqual([]);
    expect(stored).toHaveLength(2);
  });
});

describe("the worker pool", () => {
  test("after a failure it starts nothing new, and settles only when started work has", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const started: number[] = [];
    let heldFinished = false;
    let settled = false;
    const running = pool([0, 1, 2, 3], 2, async (item, stopped) => {
      started.push(item);
      if (item === 0) {
        await gate;
        heldFinished = true;
        expect(stopped()).toBe(true);
        return;
      }
      throw new Error(`item ${item} failed`);
    }).finally(() => {
      settled = true;
    });
    await Bun.sleep(20);
    expect(settled).toBe(false);
    open();
    await expect(running).rejects.toThrow(/item 1 failed/);
    expect(heldFinished).toBe(true);
    expect(started).toEqual([0, 1]);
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

  test("a failed batch keeps the lock until every request already sent has settled", async () => {
    const root = scratch();
    const cache = new EmbeddingCache(root, "model-a", 4);
    const path = join(root, "spend-ledger.jsonl");
    const ledger = new SpendLedger(path);
    // Three batches of 64; two run at once.
    const words = Array.from({ length: 64 * 3 }, (_, index) => `text ${index}`);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let calls = 0;
    const held = provider("model-a", gate);
    const embedder: DocumentEmbedder = {
      ...held,
      async embedMany(inputs, sendOptions) {
        calls += 1;
        if (calls === 2) throw Object.assign(new Error("bad request"), { status: 400 });
        return held.embedMany(inputs, sendOptions);
      },
    };
    let settled = false;
    try {
      const running = fillCache({
        texts: texts(words),
        cache,
        options: options(1_000_000),
        ledger,
        label: "a",
        embedder: () => embedder,
      }).finally(() => {
        settled = true;
      });
      await Bun.sleep(30);
      // The 400 has happened, but the first request is still out: the run waits for it.
      expect(calls).toBe(2);
      expect(settled).toBe(false);
      expect(() => new SpendLedger(path).lockSpending()).toThrow(/Another run/);
      open();
      await expect(running).rejects.toThrow(/bad request/);
      // The held request settled before the lock was released; the third batch was never sent.
      expect(calls).toBe(2);
      expect(ledger.lines().filter((line) => line.settles)).toHaveLength(2);
      expect(ledger.lines().filter((line) => line.hold)).toHaveLength(2);
      expect(cache.size).toBe(64);
      new SpendLedger(path).lockSpending().release();
    } finally {
      cache.close();
    }
  });

  test("batches finishing together are all in the reported spend, as in the ledger", async () => {
    const root = scratch();
    const cache = new EmbeddingCache(root, "model-a", 4);
    const ledger = new SpendLedger(join(root, "spend-ledger.jsonl"));
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let inFlight = 0;
    let bothSent!: () => void;
    const sent = new Promise<void>((resolve) => (bothSent = resolve));
    try {
      const running = fillCache({
        // Two batches of 64, sent at once and answered together.
        texts: texts(Array.from({ length: 128 }, (_, index) => `text ${index}`)),
        cache,
        options: options(1_000_000),
        ledger,
        label: "a",
        embedder: () =>
          provider("model-a", gate, () => {
            inFlight += 1;
            if (inFlight === 2) bothSent();
          }),
      });
      await sent;
      open();
      const result = await running;
      expect(result.spentUsd).toBeGreaterThan(0);
      expect(result.spentUsd).toBe(ledger.total());
      expect(result.spentUsd).toBe(result.estimateUsd);
    } finally {
      cache.close();
    }
  });

  test("passages and queries in one fill are checked together against the budget", async () => {
    const root = scratch();
    const cache = new EmbeddingCache(root, "model-a", 4);
    const ledger = new SpendLedger(join(root, "spend-ledger.jsonl"));
    // At a dollar a token: passages of $5, queries of $6, a $7 budget.
    const passages = ["one", "two", "three", "four", "five"];
    const queries = ["six", "seven", "eight", "nine", "ten", "zero"];
    expect([...passages, ...queries].map(tokensOf)).toEqual(new Array(11).fill(1));
    const both = () =>
      (async function* () {
        yield passages;
        yield queries;
      })();
    let calls = 0;
    const counting = (): DocumentEmbedder => {
      const inner = provider("model-a");
      return {
        ...inner,
        async embedMany(inputs, sendOptions) {
          calls += 1;
          return inner.embedMany(inputs, sendOptions);
        },
      };
    };
    try {
      const estimate = await fillCache({
        texts: both(),
        cache,
        options: { ...options(7), estimateOnly: true },
        ledger,
        label: "passages and queries",
        embedder: counting,
      });
      expect(estimate.estimateUsd).toBe(11);
      expect(estimate.withinBudget).toBe(false);
      // The paid run is refused before it sends either.
      await expect(
        fillCache({
          texts: both(),
          cache,
          options: options(7),
          ledger,
          label: "passages and queries",
          embedder: counting,
        }),
      ).rejects.toThrow(/^Refused/);
      expect(calls).toBe(0);
      expect(ledger.total()).toBe(0);
    } finally {
      cache.close();
    }
  });

  test("no request goes over --max-tokens-per-minute, retries included", async () => {
    const root = scratch();
    const cache = new EmbeddingCache(root, "model-a", 4);
    const ledger = new SpendLedger(join(root, "spend-ledger.jsonl"));
    // Nineteen texts of 64 tokens: the reviewer's 1,216-token batch.
    const words = Array.from({ length: 19 }, (_, index) => `${index}` + " zero".repeat(63));
    const total = 1_216;
    expect(words.map(tokensOf)).toEqual(new Array(19).fill(64));
    const sent: number[] = [];
    let failOnce = true;
    const clock = {
      time: 0,
      now: () => clock.time,
      sleep: async (ms: number) => (clock.time += ms),
    };
    try {
      const result = await fillCache({
        texts: texts(words),
        cache,
        options: { ...options(100_000), embedConcurrency: 1, maxTokensPerMinute: 1_000 },
        ledger,
        label: "paced",
        sleep: async () => undefined,
        pacerClock: clock,
        embedder: () => {
          const inner = provider("model-a");
          return {
            ...inner,
            async embedMany(inputs, sendOptions) {
              sent.push(inputs.reduce((sum, text) => sum + tokensOf(text), 0));
              if (failOnce) {
                failOnce = false;
                throw Object.assign(new Error("rate limited"), { status: 429 });
              }
              return inner.embedMany(inputs, sendOptions);
            },
          };
        },
      });
      expect(result.uncached).toBe(19);
      // The first batch was sent twice (a 429, then its retry); none over the cap.
      expect(sent.length).toBeGreaterThanOrEqual(3);
      expect(Math.max(...sent)).toBeLessThanOrEqual(1_000);
      expect(sent.slice(1).reduce((sum, size) => sum + size, 0)).toBe(total);
      expect(ledger.total()).toBe(total);
    } finally {
      cache.close();
    }
  });

  test("a text over --max-tokens-per-minute is refused before anything is held or sent", async () => {
    const root = scratch();
    const cache = new EmbeddingCache(root, "model-a", 4);
    const ledger = new SpendLedger(join(root, "spend-ledger.jsonl"));
    const long = Array.from({ length: 80 }, (_, word) => `w${word}`).join(" ");
    let calls = 0;
    try {
      await expect(
        fillCache({
          texts: texts(["short", long]),
          cache,
          options: { ...options(100_000), maxTokensPerMinute: 50 },
          ledger,
          label: "oversized",
          embedder: () => {
            calls += 1;
            return provider("model-a");
          },
        }),
      ).rejects.toThrow(/over --max-tokens-per-minute 50/);
      expect(calls).toBe(0);
      expect(ledger.lines()).toEqual([]);
      // The spend lock was never taken.
      ledger.lockSpending().release();
    } finally {
      cache.close();
    }
  });

  test("paid spend over the budget does not refuse a run that pays nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "beir-fill-test-"));
    directories.push(root);
    const ledger = new SpendLedger(join(root, "spend-ledger.jsonl"));
    ledger.record({
      model: "paid-model",
      tokens: 104,
      counted: "provider",
      usd: 1.04,
      note: "earlier paid run",
    });
    const local = new EmbeddingCache(root, "local-model", 4);
    const paid = new EmbeddingCache(root, "model-a", 4);
    try {
      // Local embeddings: a fill and an estimate both go ahead and record nothing.
      for (const estimateOnly of [false, true]) {
        const result = await fillCache({
          texts: texts(["alpha", "beta"]),
          cache: local,
          options: { ...options(1), local: true, estimateOnly },
          ledger,
          label: "local",
          embedder: () => provider("local-model"),
        });
        expect(result.withinBudget).toBe(true);
        expect(result.spentUsd).toBe(0);
      }
      expect(local.has(cacheKey("local-model", "alpha"))).toBe(true);
      // A paid model with everything cached sends nothing, so it is not refused either.
      paid.putMany([{ key: cacheKey("model-a", "alpha"), vector: [1, 0, 0, 0] }]);
      const cached = await fillCache({
        texts: texts(["alpha"]),
        cache: paid,
        options: options(1),
        ledger,
        label: "cached",
        embedder: () => provider("model-a"),
      });
      expect(cached.withinBudget).toBe(true);
      expect(ledger.total()).toBeCloseTo(1.04, 9);
      // A paid request is still refused once the budget is spent.
      await expect(
        fillCache({
          texts: texts(["gamma"]),
          cache: paid,
          options: options(1),
          ledger,
          label: "paid",
          embedder: () => provider("model-a"),
        }),
      ).rejects.toBeInstanceOf(RunRefused);
      expect(ledger.total()).toBeCloseTo(1.04, 9);
    } finally {
      local.close();
      paid.close();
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

describe("packing requests", () => {
  const items = (count: number) =>
    Array.from(
      { length: count },
      (_, index) => [String(index), `text ${index}`] as [string, string],
    );

  test("at most 64 texts a request, and no token limit at 0", () => {
    expect(packBatches(items(130), 0, () => 1_000_000).map((packed) => packed.length)).toEqual([
      64, 64, 2,
    ]);
  });

  test("at most the token limit a request, in order", () => {
    const batches = packBatches(items(10), 1_000, () => 300);
    expect(batches.map((packed) => packed.length)).toEqual([3, 3, 3, 1]);
    expect(batches.flat()).toEqual(items(10));
    expect(packBatches(items(3), 1_000, () => 1_000).map((packed) => packed.length)).toEqual([
      1, 1, 1,
    ]);
  });

  test("refuses a single text over the limit", () => {
    expect(() => packBatches(items(1), 10, () => 11)).toThrow(RunRefused);
    expect(() => packBatches(items(3), 1_000, (text) => (text === "text 1" ? 1_001 : 1))).toThrow(
      /about 1001 tokens is over --max-tokens-per-minute 1000/,
    );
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
