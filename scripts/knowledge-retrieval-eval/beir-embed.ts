/**
 * Filling the BEIR embedding cache within the budget, and the free local
 * embedder.
 *
 * - A paid fill holds the spend ledger's lock from its budget check until
 *   every request it sent has settled, so two runs (of any models) never both
 *   spend against the same remaining budget.
 * - Every request, retries included, holds its estimate on the budget
 *   immediately before it is sent (`SpendGuard`): a request that would cross
 *   the budget is refused. The hold is in the ledger before the request
 *   leaves, so a run killed mid-request still counts it.
 * - Every request goes through the token pacer: the provider's client is
 *   called with `retry: false`, and rate limits, server errors and dropped
 *   connections are retried here, each attempt paced again.
 * - A request's hold is settled with what it cost before its vectors are
 *   written to the cache, so a failed cache write (a full disk) or a response
 *   that fails validation never hides tokens.
 * - When one batch fails, no further request is sent, and the fill returns
 *   (releasing the lock) only after every request already sent has settled.
 */
import type { DocumentEmbedder } from "../../packages/documents/src/index";
import { withEmbeddingUsageSink } from "../../packages/documents/src/embedding-usage";
import {
  checkBudget,
  costUsd,
  RunRefused,
  SpendGuard,
  tokenPacer,
  tokensOf,
  type BudgetDecision,
  type SpendLedger,
} from "./beir-budget";
import { cacheKey, type EmbeddingCache } from "./beir-embedding-cache";

/** Small next to a token's 1, so it barely moves the similarity of two texts. */
const BIAS = 0.01;

/** Where each token lands, nested so every shorter size keeps a part of it. */
const BANDS = [
  [0, 1_024],
  [1_024, 1_536],
  [1_536, 3_072],
] as const;

/**
 * A free local embedder for checking the eval's mechanics. Each token adds a
 * hashed value in each band, so the first 1,024 and 1,536 values (what the
 * shorter runs keep) hold a part of every token. The first value also carries
 * a small fixed bias, so a vector cut to any size is never all zero, even for
 * a text without a token. Its scores say nothing about quality.
 */
export class BandedDeterministicEmbedder implements DocumentEmbedder {
  readonly local = true;
  readonly dimensions = 3_072;
  readonly model = "deterministic-banded-3072";

  async embedMany(texts: string[]): Promise<number[][]> {
    return texts.map(bandedEmbedding);
  }

  async embedQuery(text: string): Promise<number[]> {
    return bandedEmbedding(text);
  }
}

export function bandedEmbedding(text: string): number[] {
  const values = new Array<number>(3_072).fill(0);
  values[0] = BIAS;
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
  for (const token of tokens) {
    let hash = 2166136261;
    for (const char of token) {
      hash ^= char.codePointAt(0) ?? 0;
      hash = Math.imul(hash, 16777619);
    }
    for (const [start, end] of BANDS) values[start + ((hash >>> 0) % (end - start))]! += 1;
  }
  const norm = Math.hypot(...values);
  return values.map((value) => value / norm);
}

export type BatchInput = {
  batch: readonly (readonly [key: string, text: string])[];
  embedder: DocumentEmbedder;
  /** Stores the batch's vectors (the cache). */
  store: (items: { key: string; vector: readonly number[] }[]) => void;
  /** The budget each request holds before it is sent; null for a local embedder. */
  spend: Pick<SpendGuard, "hold"> | null;
  /** Estimated tokens of the batch; 0 for a local embedder. */
  estimateTokens: number;
  /** Waits until the batch fits the token pace. */
  reserve: (tokens: number) => Promise<void>;
  /** True once the run has failed: no further request is sent. */
  stopped?: () => boolean;
  sleep?: (ms: number) => Promise<unknown>;
};

/** Thrown instead of sending once the run has failed elsewhere. */
export class FillStopped extends Error {
  constructor() {
    super("stopped: another batch of this run failed");
  }
}

/**
 * Embeds one batch, retrying rate limits, server errors and dropped
 * connections. Each attempt is paced, then holds its estimate on the budget
 * immediately before it is sent, and settles that hold with what it cost
 * before anything else happens. The vectors are stored last. Returns the
 * dollars settled.
 */
export async function embedBatch(input: BatchInput): Promise<number> {
  const sleep = input.sleep ?? ((ms: number) => Bun.sleep(ms));
  let spent = 0;
  for (let attempt = 0; ; attempt += 1) {
    // Every attempt counts against the pace: a refused request was still sent.
    await input.reserve(input.estimateTokens);
    if (input.stopped?.()) throw new FillStopped();
    // No await between the hold and the send: nothing else can spend in between.
    const hold = input.spend?.hold(input.estimateTokens) ?? null;
    // One entry per provider usage report; null when a response carried no count.
    const reports: (number | null)[] = [];
    let vectors: number[][];
    try {
      vectors = await withEmbeddingUsageSink(
        (usage) => {
          reports.push(usage.inputTokens ?? null);
        },
        // One HTTP request per attempt: the client's own retries would skip the pacer.
        () =>
          input.embedder.embedMany(
            input.batch.map(([, text]) => text),
            { retry: false },
          ),
      );
    } catch (error) {
      const dropped = droppedConnection(error);
      // A dropped connection may have been answered and billed: it settles at the estimate.
      spent += hold?.settle(reports, dropped ? "maybe" : "no") ?? 0;
      const status = (error as { status?: unknown }).status;
      const retryable = dropped || status === 429 || (typeof status === "number" && status >= 500);
      if (!retryable || attempt >= 8) throw error;
      await sleep(Math.min(60_000, 2_000 * 2 ** attempt));
      continue;
    }
    spent += hold?.settle(reports, "yes") ?? 0;
    input.store(input.batch.map(([key], index) => ({ key, vector: vectors[index]! })));
    return spent;
  }
}

/** The OpenAI client's errors for a request whose answer never arrived. */
function droppedConnection(error: unknown): boolean {
  const name = (error as { constructor?: { name?: unknown } } | null)?.constructor?.name;
  return name === "APIConnectionError" || name === "APIConnectionTimeoutError";
}

/**
 * Runs `work` over `items`, at most `limit` at once. On the first failure no
 * further item starts and `stopped()` turns true for work already running;
 * the call settles only after every started item has, then throws that first
 * failure, so nothing is left running behind it.
 */
export async function pool<T>(
  items: readonly T[],
  limit: number,
  work: (item: T, stopped: () => boolean) => Promise<void>,
): Promise<void> {
  let next = 0;
  const failures: unknown[] = [];
  const stopped = () => failures.length > 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (!stopped() && next < items.length) {
        try {
          await work(items[next++]!, stopped);
        } catch (error) {
          failures.push(error);
        }
      }
    }),
  );
  if (failures.length > 0) throw failures[0];
}

/** Texts per embedding request. */
export const BATCH_TEXTS = 64;

/**
 * Splits texts into requests of at most `BATCH_TEXTS` texts and, when
 * `maxTokens` is above 0, at most `maxTokens` estimated tokens, so no request
 * goes over a `--max-tokens-per-minute` cap on its own. A single text over
 * `maxTokens` is refused before anything is sent.
 */
export function packBatches<T extends [string, string]>(
  items: T[],
  maxTokens: number,
  tokens: (text: string) => number = tokensOf,
): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let currentTokens = 0;
  for (const item of items) {
    const size = maxTokens > 0 ? tokens(item[1]) : 0;
    if (maxTokens > 0 && size > maxTokens)
      throw new RunRefused(
        `a text of about ${size} tokens is over --max-tokens-per-minute ${maxTokens}: raise the limit, or leave it at 0 for no pacing`,
      );
    if (current.length === BATCH_TEXTS || (maxTokens > 0 && currentTokens + size > maxTokens)) {
      batches.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(item);
    currentTokens += size;
  }
  if (current.length) batches.push(current);
  return batches;
}

export type FillOptions = {
  /** Embeddings made in this process: no cost, no ledger, no lock. */
  local: boolean;
  /** Dollars per million tokens of the cache's model. */
  pricePerMillion: number;
  budgetUsd: number;
  estimateOnly: boolean;
  embedConcurrency: number;
  maxTokensPerMinute: number;
};

export type FillResult = {
  texts: number;
  uncached: number;
  tokens: number;
  estimateUsd: number;
  spentUsd: number;
  /**
   * Whether the estimate, with what the ledger already holds, fits the budget.
   * Always true for a run that pays nothing (local, or nothing to embed).
   */
  withinBudget: boolean;
};

/** Embeds every text not in the cache, within the budget. */
export async function fillCache(input: {
  texts: AsyncIterable<string[]>;
  cache: EmbeddingCache;
  options: FillOptions;
  ledger: SpendLedger;
  label: string;
  embedder: () => DocumentEmbedder;
  /** Waits between retries. */
  sleep?: (ms: number) => Promise<unknown>;
  /** The token pacer's clock (tests). */
  pacerClock?: Parameters<typeof tokenPacer>[1];
}): Promise<FillResult> {
  const { cache, options, ledger } = input;
  const { local } = options;
  const price = local ? 0 : options.pricePerMillion;
  // First pass: what is missing, and what it costs.
  const missing = new Map<string, string>();
  let texts = 0;
  let tokens = 0;
  for await (const batch of input.texts)
    for (const text of batch) {
      texts += 1;
      const key = cacheKey(cache.model, text);
      if (cache.has(key) || missing.has(key)) continue;
      missing.set(key, text);
      if (!local) tokens += tokensOf(text);
    }
  const estimateUsd = costUsd(tokens, price);
  // Packed before the budget check and the spend lock, so a text no request
  // can carry stops the run before it sends or holds anything.
  const batches = packBatches([...missing.entries()], local ? 0 : options.maxTokensPerMinute);
  const paid = !local && missing.size > 0 && !options.estimateOnly;
  // Held until every request this run sent has settled, so no other run spends meanwhile.
  const spending = paid ? ledger.lockSpending() : null;
  try {
    // Read under the lock: from here only this run writes the ledger.
    const guard = paid
      ? new SpendGuard(ledger, {
          budgetUsd: options.budgetUsd,
          pricePerMillion: price,
          model: cache.model,
          note: input.label,
        })
      : null;
    const spentSoFar = guard?.committedUsd ?? ledger.total();
    // The budget limits paid requests only: local embeddings, or nothing
    // left to embed, cost nothing, so earlier paid spend cannot refuse them.
    const decision =
      local || missing.size === 0
        ? freeRun(spentSoFar, options.budgetUsd, local)
        : checkBudget({ spentUsd: spentSoFar, estimateUsd, budgetUsd: options.budgetUsd });
    console.error(
      `${input.label}: ${texts} texts, ${missing.size} not cached, ${tokens.toLocaleString("en-US")} tokens at $${price}/M. ${decision.message}`,
    );
    if (missing.size === 0 || options.estimateOnly)
      return {
        texts,
        uncached: missing.size,
        tokens,
        estimateUsd,
        spentUsd: 0,
        withinBudget: decision.allowed,
      };
    if (!decision.allowed) throw new RunRefused(decision.message);
    const embedder = input.embedder();
    if (embedder.model !== cache.model)
      throw new Error(
        `the provider embeds with ${embedder.model}, the cache is for ${cache.model}`,
      );
    let spentUsd = 0;
    let done = 0;
    const started = performance.now();
    const reserve = tokenPacer(local ? 0 : options.maxTokensPerMinute, input.pacerClock);
    await pool(batches, options.embedConcurrency, async (batch, stopped) => {
      const estimateTokens = local ? 0 : batch.reduce((sum, [, text]) => sum + tokensOf(text), 0);
      const batchUsd = await embedBatch({
        batch,
        embedder,
        store: (items) => cache.putMany(items),
        spend: guard,
        estimateTokens,
        reserve,
        stopped,
        ...(input.sleep ? { sleep: input.sleep } : {}),
      });
      // Added after the await: `spentUsd += await ...` reads the total before
      // waiting, and a batch finishing meanwhile would be overwritten.
      spentUsd += batchUsd;
      done += batch.length;
      if (done % 6_400 < batch.length || done === missing.size)
        console.error(
          `${input.label}: embedded ${done} of ${missing.size} (${((performance.now() - started) / 1_000).toFixed(0)} s, $${spentUsd.toFixed(2)})`,
        );
    });
    return { texts, uncached: missing.size, tokens, estimateUsd, spentUsd, withinBudget: true };
  } finally {
    spending?.release();
  }
}

/** The budget line of a run that pays for nothing: always allowed, spend reported as it stands. */
function freeRun(spentUsd: number, budgetUsd: number, local: boolean): BudgetDecision {
  const money = (value: number) => `$${value.toFixed(2)}`;
  return {
    allowed: true,
    spentUsd,
    estimateUsd: 0,
    budgetUsd,
    message: `${local ? "Local embeddings" : "Nothing to embed"}, nothing to pay; spent so far ${money(spentUsd)} of the ${money(budgetUsd)} budget.`,
  };
}
