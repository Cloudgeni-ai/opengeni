/**
 * Embedding one batch for the BEIR cache, and the free local embedder.
 *
 * Spend is recorded for every request the provider answered, before its
 * vectors are written to the cache, so a failed cache write (a full disk) or
 * a response that fails validation never hides tokens that were billed.
 */
import type { DocumentEmbedder } from "../../packages/documents/src/index";
import { withEmbeddingUsageSink } from "../../packages/documents/src/embedding-usage";
import { costUsd, countedTokens, type SpendLedger } from "./beir-budget";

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
 * Embeds one batch, retrying 429 and 5xx, records what each answered request
 * cost, then stores the vectors. Returns the dollars recorded.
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
        () => input.embedder.embedMany(input.batch.map(([, text]) => text)),
      );
    } catch (error) {
      spent += settle(input, reports, false);
      const status = (error as { status?: unknown }).status;
      const retryable = status === 429 || (typeof status === "number" && status >= 500);
      if (!retryable || attempt >= 8) throw error;
      await sleep(Math.min(60_000, 2_000 * 2 ** attempt));
      continue;
    }
    spent += settle(input, reports, true);
    input.store(input.batch.map(([key], index) => ({ key, vector: vectors[index]! })));
    return spent;
  }
}

/**
 * Records one attempt: every usage the provider reported, or the estimate
 * when it answered without a count. A refused request that reported nothing
 * was not billed and records nothing.
 */
function settle(input: BatchInput, reports: (number | null)[], answered: boolean): number {
  if (input.local || (reports.length === 0 && !answered)) return 0;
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
