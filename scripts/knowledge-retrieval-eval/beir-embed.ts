/**
 * Filling the BEIR embedding cache within the budget, and the free local
 * embedder.
 *
 * - A paid fill holds the spend ledger's lock from its budget check to its
 *   last record, so two runs (of any models) never both pass a check against
 *   the same remaining budget.
 * - Every request goes through the token pacer: the provider's client is
 *   called with `retry: false`, and rate limits, server errors and dropped
 *   connections are retried here, each attempt paced again.
 * - Spend is recorded for every request the provider may have billed, before
 *   its vectors are written to the cache, so a failed cache write (a full
 *   disk) or a response that fails validation never hides tokens.
 */
import type { DocumentEmbedder } from "../../packages/documents/src/index";
import { withEmbeddingUsageSink } from "../../packages/documents/src/embedding-usage";
import {
  checkBudget,
  costUsd,
  countedTokens,
  tokenPacer,
  tokensOf,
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
  ledger: Pick<SpendLedger, "record">;
  /** Estimated tokens of the batch; 0 for a local embedder. */
  estimateTokens: number;
  pricePerMillion: number;
  local: boolean;
  note: string;
  /** Waits until the batch fits the token pace. */
  reserve: (tokens: number) => Promise<void>;
  sleep?: (ms: number) => Promise<unknown>;
};

/**
 * Embeds one batch, retrying rate limits, server errors and dropped
 * connections, records what each attempt may have cost, then stores the
 * vectors. Returns the dollars recorded.
 */
export async function embedBatch(input: BatchInput): Promise<number> {
  const sleep = input.sleep ?? ((ms: number) => Bun.sleep(ms));
  let spent = 0;
  for (let attempt = 0; ; attempt += 1) {
    // Every attempt counts against the pace: a refused request was still sent.
    await input.reserve(input.estimateTokens);
    // One entry per provider usage report; null when a response carried no count.
    const reports: (number | null)[] = [];
    let vectors: number[][] | null = null;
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
      // A dropped connection may have been answered and billed: count the estimate.
      spent += settle(input, reports, dropped ? "maybe" : "no");
      const status = (error as { status?: unknown }).status;
      const retryable = dropped || status === 429 || (typeof status === "number" && status >= 500);
      if (!retryable || attempt >= 8) throw error;
      await sleep(Math.min(60_000, 2_000 * 2 ** attempt));
      continue;
    }
    spent += settle(input, reports, "yes");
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
 * Records one attempt: every usage the provider reported, or the estimate
 * when it answered (or may have) without a count. A refused request that
 * reported nothing was not billed and records nothing.
 */
function settle(
  input: BatchInput,
  reports: (number | null)[],
  answered: "yes" | "maybe" | "no",
): number {
  if (input.local || (reports.length === 0 && answered === "no")) return 0;
  const counted = countedTokens(reports, input.estimateTokens);
  const usd = costUsd(counted.tokens, input.pricePerMillion);
  input.ledger.record({
    model: input.embedder.model,
    tokens: counted.tokens,
    counted: counted.counted,
    usd,
    note: input.note,
  });
  return usd;
}

/** Runs `work` over `items`, at most `limit` at once. */
export async function pool<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await work(items[next++]!);
    }),
  );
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
};

/** Embeds every text not in the cache, within the budget. */
export async function fillCache(input: {
  texts: AsyncIterable<string[]>;
  cache: EmbeddingCache;
  options: FillOptions;
  ledger: SpendLedger;
  label: string;
  embedder: () => DocumentEmbedder;
  sleep?: (ms: number) => Promise<unknown>;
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
  const paid = !local && missing.size > 0 && !options.estimateOnly;
  // Held from the check below to the last record, so no other run spends meanwhile.
  const spending = paid ? ledger.lockSpending() : null;
  try {
    const decision = checkBudget({
      spentUsd: ledger.total(),
      estimateUsd,
      budgetUsd: options.budgetUsd,
    });
    console.error(
      `${input.label}: ${texts} texts, ${missing.size} not cached, ${tokens.toLocaleString("en-US")} tokens at $${price}/M. ${decision.message}`,
    );
    if (missing.size === 0 || options.estimateOnly)
      return { texts, uncached: missing.size, tokens, estimateUsd, spentUsd: 0 };
    if (!decision.allowed) throw new Error(decision.message);
    const embedder = input.embedder();
    if (embedder.model !== cache.model)
      throw new Error(
        `the provider embeds with ${embedder.model}, the cache is for ${cache.model}`,
      );
    const pending = [...missing.entries()];
    const batches: [string, string][][] = [];
    for (let start = 0; start < pending.length; start += 64)
      batches.push(pending.slice(start, start + 64));
    let spentUsd = 0;
    // Estimates of this run's batches that are sent but not yet recorded.
    let inFlightUsd = 0;
    let done = 0;
    const started = performance.now();
    const reserve = tokenPacer(local ? 0 : options.maxTokensPerMinute);
    await pool(batches, options.embedConcurrency, async (batch) => {
      const estimateTokens = local ? 0 : batch.reduce((sum, [, text]) => sum + tokensOf(text), 0);
      const estimate = costUsd(estimateTokens, price);
      const check = checkBudget({
        spentUsd: ledger.total() + inFlightUsd,
        estimateUsd: estimate,
        budgetUsd: options.budgetUsd,
      });
      if (!check.allowed) throw new Error(check.message);
      inFlightUsd += estimate;
      try {
        spentUsd += await embedBatch({
          batch,
          embedder,
          store: (items) => cache.putMany(items),
          ledger,
          estimateTokens,
          pricePerMillion: price,
          local,
          note: input.label,
          reserve,
          ...(input.sleep ? { sleep: input.sleep } : {}),
        });
      } finally {
        inFlightUsd -= estimate;
      }
      done += batch.length;
      if (done % 6_400 < batch.length || done === pending.length)
        console.error(
          `${input.label}: embedded ${done} of ${pending.length} (${((performance.now() - started) / 1_000).toFixed(0)} s, $${spentUsd.toFixed(2)})`,
        );
    });
    return { texts, uncached: missing.size, tokens, estimateUsd, spentUsd };
  } finally {
    spending?.release();
  }
}
