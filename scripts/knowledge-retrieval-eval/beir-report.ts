/** The Markdown report of a BEIR run (report.md). */
import type { summarizeLatencies } from "../operator/bench-knowledge-scale-shape";
import type { DatasetName } from "./beir-datasets";
import type { QueryMetrics } from "./beir-metrics";

export type ModeRun = {
  dataset: DatasetName;
  corpus: number;
  dimensions: number | null;
  mode: "keyword" | "vector" | "hybrid" | "exact";
  queries: number;
  metrics: QueryMetrics;
  latency?: ReturnType<typeof summarizeLatencies> | undefined;
  timeouts: number;
  /** Searches the product answered in another mode than asked (hybrid or vector as keyword). */
  fallbacks: number;
  modelHasRelevant?: number;
  modelHalfShown?: number;
  meanModelShownShare?: number;
  meanFullShownShare?: number;
};

export function beirReport(
  run: {
    dataset: string;
    queries: number;
    commit: string | null;
    ranAt: string;
    limit: number;
    embeddingModel: string;
    embeddings: string;
    spend: { ledgerTotalUsd: number };
  },
  loads: Record<string, unknown>[],
  runs: ModeRun[],
): string {
  const percent = (value: number | undefined) =>
    value === undefined ? "" : `${(value * 100).toFixed(1)}%`;
  const out = [
    `# BEIR ${run.dataset}: Knowledge search quality`,
    "",
    `${run.queries} test queries, top ${run.limit}, ${run.embeddingModel}, commit ${run.commit}, ${run.ranAt}. Spend ledger total $${run.spend.ledgerTotalUsd.toFixed(2)}.`,
    "",
    ...(run.embeddings === "deterministic"
      ? [
          "Deterministic token-hash vectors: the vector, hybrid and exact rows check the mechanics only and say nothing about quality.",
          "",
        ]
      : []),
    "| Corpus | Dims | Search | Recall@5 | Recall@10 | nDCG@10 | MRR@10 | p50 ms | p95 ms | Timeouts | Keyword fallbacks | Relevant in model copy | Model copy shows half of it | Mean shown, model copy | Mean shown, full response |",
    "| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const item of runs)
    out.push(
      `| ${item.corpus} | ${item.dimensions ?? "-"} | ${item.mode} | ${percent(item.metrics.recallAt5)} | ${percent(item.metrics.recallAt10)} | ${item.metrics.ndcgAt10.toFixed(3)} | ${item.metrics.mrrAt10.toFixed(3)} | ${item.latency?.p50Ms ?? "-"} | ${item.latency?.p95Ms ?? "-"} | ${item.mode === "exact" ? "-" : item.timeouts} | ${item.mode === "exact" || item.mode === "keyword" ? "-" : item.fallbacks} | ${percent(item.modelHasRelevant)} | ${percent(item.modelHalfShown)} | ${percent(item.meanModelShownShare)} | ${percent(item.meanFullShownShare)} |`,
    );
  out.push(
    "",
    "| Corpus | Dims | Saved | Save s | Index s | Chunks | Vector table |",
    "| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const load of loads)
    out.push(
      `| ${load.corpus} | ${load.dimensions} | ${load.savedEntries} | ${load.saveSeconds} | ${load.indexSeconds} | ${load.chunks} | ${((load.vectorTableBytes as number) / 1e9).toFixed(2)} GB |`,
    );
  out.push(
    "",
    "`exact` is a reference computed in memory from the cached vectors (best chunk per passage by cosine similarity), not the product's read path. Keyword fallbacks: searches asked for in this mode that the product answered with keyword search instead; the row's metrics include them.",
  );
  return out.join("\n");
}
