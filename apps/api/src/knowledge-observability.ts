import type { KnowledgeEntryListResponse } from "@opengeni/contracts";
import {
  KnowledgeVectorCreditsDisabledError,
  KnowledgeVectorFundingError,
  KnowledgeVectorQueryRejectedError,
} from "@opengeni/core";
import type { Observability } from "@opengeni/observability";
import { z } from "zod";

/** `mcp`: a Knowledge tool on either first-party server. `http`: the REST routes. */
export type KnowledgeSurface = "mcp" | "http";
export type KnowledgeSearchResultBucket = "0" | "1-4" | "5+";
export type KnowledgeSearchFailureReason = "refused" | "invalid_request" | "error";

/** The registry methods Knowledge telemetry needs; the full interface satisfies it. */
export type KnowledgeMetricsSink = Pick<Observability, "incrementCounter" | "observeHistogram">;

// The top buckets cover hybrid search over tens of thousands of entries, which
// takes more than ten seconds (docs/benchmarks/knowledge-search-scale.md).
const SEARCH_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 40];

const SEARCHES_METRIC = {
  name: "opengeni_knowledge_searches_total",
  help: "Completed Knowledge searches by surface, mode actually used, keyword-fallback reason, and result-count bucket.",
} as const;
const SEARCH_DURATION_METRIC = {
  name: "opengeni_knowledge_search_duration_seconds",
  help: "Completed Knowledge search duration in seconds by surface and mode actually used.",
} as const;
const SEARCH_FAILURES_METRIC = {
  name: "opengeni_knowledge_search_failures_total",
  help: "Knowledge searches that started and returned no result page, by surface and bounded reason.",
} as const;
const READS_METRIC = {
  name: "opengeni_knowledge_reads_total",
  help: "Knowledge entry reads that were answered, by surface and whether the entry was found.",
} as const;

export function knowledgeSearchResultBucket(count: number): KnowledgeSearchResultBucket {
  if (!(count >= 1)) return "0";
  return count < 5 ? "1-4" : "5+";
}

/**
 * Only a search that started reaches this. Input the HTTP parser or the MCP
 * input schema rejects never starts one, so `invalid_request` here is the one
 * validation the search itself performs: a cursor that is malformed or belongs
 * to a different search.
 */
function searchFailureReason(error: unknown): KnowledgeSearchFailureReason {
  if (
    error instanceof KnowledgeVectorFundingError ||
    error instanceof KnowledgeVectorCreditsDisabledError ||
    error instanceof KnowledgeVectorQueryRejectedError
  )
    return "refused";
  // Not `instanceof Error`: a ZodError constructed directly, as the cursor
  // check does, is not an Error instance.
  return error instanceof z.ZodError ? "invalid_request" : "error";
}

function isolate(
  observability: KnowledgeMetricsSink | null | undefined,
  observer: "knowledge_search" | "knowledge_read",
  record: (sink: KnowledgeMetricsSink) => void,
): void {
  if (!observability) return;
  try {
    record(observability);
  } catch {
    try {
      observability.incrementCounter({
        name: "opengeni_observability_observer_errors_total",
        help: "Observability observer failures isolated from product execution.",
        labels: { observer },
      });
    } catch {
      // The metrics registry itself is unhealthy. Knowledge remains authoritative.
    }
  }
}

/**
 * Low-cardinality telemetry for one Knowledge search. Only closed enums leave
 * this function: tenant, workspace, entry and revision ids, titles, excerpts
 * and the query text are excluded by construction.
 *
 * A request without query text is a listing, not a search, and is not counted.
 * Callers invoke this after request validation and access checks, so a request
 * refused before the search starts is not counted either.
 * The search result, and any error it throws, pass through unchanged; a metrics
 * failure never changes either.
 */
export async function observeKnowledgeSearch<T extends KnowledgeEntryListResponse>(
  observability: KnowledgeMetricsSink | null | undefined,
  surface: KnowledgeSurface,
  request: { query?: string | undefined },
  search: () => Promise<T>,
): Promise<T> {
  if (!observability || !request.query) return search();
  const startedAt = performance.now();
  let result: T;
  try {
    result = await search();
  } catch (error) {
    isolate(observability, "knowledge_search", (sink) =>
      sink.incrementCounter({
        ...SEARCH_FAILURES_METRIC,
        labels: { surface, reason: searchFailureReason(error) },
      }),
    );
    throw error;
  }
  const durationSeconds = Math.max(0, performance.now() - startedAt) / 1_000;
  isolate(observability, "knowledge_search", (sink) => {
    const mode = result.searchMode ?? "keyword";
    sink.incrementCounter({
      ...SEARCHES_METRIC,
      labels: {
        surface,
        mode,
        fallback_reason: result.fallbackReason ?? "none",
        results: knowledgeSearchResultBucket(result.entries.length),
      },
    });
    sink.observeHistogram({
      ...SEARCH_DURATION_METRIC,
      labels: { surface, mode },
      buckets: SEARCH_DURATION_BUCKETS,
      value: durationSeconds,
    });
  });
  return result;
}

/**
 * One `knowledge_get` (or REST entry read) that was answered: the entry, or
 * that there is no such entry for this caller. Call it with `true` only after
 * every check that can still refuse the read.
 */
export function observeKnowledgeRead(
  observability: KnowledgeMetricsSink | null | undefined,
  surface: KnowledgeSurface,
  found: boolean,
): void {
  isolate(observability, "knowledge_read", (sink) =>
    sink.incrementCounter({
      ...READS_METRIC,
      labels: { surface, outcome: found ? "found" : "not_found" },
    }),
  );
}
