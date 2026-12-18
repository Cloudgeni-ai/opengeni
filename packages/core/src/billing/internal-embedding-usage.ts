import { randomUUID } from "node:crypto";
import type { Settings } from "@opengeni/config";
import type { InternalModelCallPurpose } from "@opengeni/contracts";
import type { Database, UsageEventProcessingResidency } from "@opengeni/db";
import {
  withEmbeddingUsageSink,
  type EmbeddingRequestUsage,
} from "@opengeni/documents/embedding-usage";
import { normalizeModelCallUsage } from "@opengeni/runtime";
import { recordInternalModelUsage } from "./model-usage-settlement";

/** Who Opengeni's own embedding requests are for, and why it made them. */
export type InternalEmbeddingUsageScope = {
  db: Database;
  settings: Settings;
  accountId: string;
  workspaceId: string;
  purpose: InternalModelCallPurpose;
  /** Where the embedder processes texts (its route's residency claim). */
  processingResidency?: UsageEventProcessingResidency | null | undefined;
  /** A record that could not be written; the embedding itself is unaffected. */
  onError?: (error: unknown) => void;
};

/**
 * One `model.cost` reporting marker for one embeddings request the provider
 * answered, under a fresh source id: a retried or repeated request is a
 * separate provider request and is recorded separately, never merged.
 */
export async function recordInternalEmbeddingRequest(
  scope: Omit<InternalEmbeddingUsageScope, "onError">,
  usage: EmbeddingRequestUsage,
): Promise<void> {
  await recordInternalModelUsage(scope.settings, scope.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    sourceId: `model_call:${randomUUID()}`,
    model: usage.model,
    statelessKind: "embedding",
    statelessPurpose: scope.purpose,
    ...(scope.processingResidency ? { processingResidency: scope.processingResidency } : {}),
    normalizedUsage:
      usage.inputTokens === null && usage.totalTokens === null
        ? null
        : normalizeModelCallUsage({
            ...(usage.inputTokens !== null ? { inputTokens: usage.inputTokens } : {}),
            outputTokens: 0,
            ...(usage.totalTokens !== null ? { totalTokens: usage.totalTokens } : {}),
          }),
  });
}

/**
 * A sink for `withEmbeddingUsageSink` that records each request off the
 * request path: an embedding never waits for, or fails because of, its
 * usage record. `settled` resolves once every record started so far has been
 * written or reported to `onError`.
 */
export function internalEmbeddingUsageSink(scope: InternalEmbeddingUsageScope): {
  sink: (usage: EmbeddingRequestUsage) => void;
  settled: () => Promise<void>;
} {
  const pending = new Set<Promise<void>>();
  return {
    sink: (usage) => {
      const write: Promise<void> = recordInternalEmbeddingRequest(scope, usage)
        .catch((error: unknown) => {
          try {
            scope.onError?.(error);
          } catch {
            // Reporting a lost record never fails the embedding.
          }
        })
        .finally(() => pending.delete(write));
      pending.add(write);
    },
    settled: async () => {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}

/** Run `fn`, recording every embeddings request the document embedder makes inside it. */
export function withInternalEmbeddingUsage<T>(scope: InternalEmbeddingUsageScope, fn: () => T): T {
  return withEmbeddingUsageSink(internalEmbeddingUsageSink(scope).sink, fn);
}
