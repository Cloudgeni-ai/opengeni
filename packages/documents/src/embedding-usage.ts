import { AsyncLocalStorage } from "node:async_hooks";

// Kept free of other package imports so callers can report usage without
// loading the whole document service (and its database dependencies).

/** What the provider reported for one embeddings request it answered. */
export type EmbeddingRequestUsage = {
  model: string;
  /** Where the request went; null for an embedder that sends nothing. */
  endpoint: string | null;
  /** Texts in this request (a call is split into requests of at most 64). */
  inputs: number;
  /** Null when the provider sent no usage report. */
  inputTokens: number | null;
  totalTokens: number | null;
};

export type EmbeddingUsageSink = (usage: EmbeddingRequestUsage) => void;

const embeddingUsageSinks = new AsyncLocalStorage<EmbeddingUsageSink>();

/**
 * Report every provider embeddings request made while `fn` runs to `sink`,
 * so the caller that knows who the work is for can record it. Reporting
 * never changes the request or its result; a sink must not throw or block.
 */
export function withEmbeddingUsageSink<T>(sink: EmbeddingUsageSink, fn: () => T): T {
  return embeddingUsageSinks.run(sink, fn);
}

export function reportEmbeddingUsage(usage: EmbeddingRequestUsage): void {
  try {
    embeddingUsageSinks.getStore()?.(usage);
  } catch {
    // Usage reporting never fails an embedding.
  }
}
