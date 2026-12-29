/**
 * Retrieval metrics for the BEIR eval, as BEIR reports them: recall@k,
 * nDCG@10 (graded relevance, linear gain, log2 discount, as trec_eval's
 * ndcg_cut) and MRR@10. Pure: a ranked list of document ids in, numbers out.
 */

/** query id -> document id -> relevance grade (above 0 is relevant). */
export type Qrels = Map<string, Map<string, number>>;

function relevantIds(judged: ReadonlyMap<string, number>): string[] {
  return [...judged].filter(([, grade]) => grade > 0).map(([id]) => id);
}

/** The ranked ids with repeats removed, keeping each id's first place. */
export function dedupeRanking(ranked: readonly string[]): string[] {
  return [...new Set(ranked)];
}

/** Share of the relevant documents found in the top k. */
export function recallAt(
  ranked: readonly string[],
  judged: ReadonlyMap<string, number>,
  k: number,
): number {
  const relevant = relevantIds(judged);
  if (relevant.length === 0) return 0;
  const top = new Set(dedupeRanking(ranked).slice(0, k));
  return relevant.filter((id) => top.has(id)).length / relevant.length;
}

export function ndcgAt(
  ranked: readonly string[],
  judged: ReadonlyMap<string, number>,
  k: number,
): number {
  const dcg = dedupeRanking(ranked)
    .slice(0, k)
    .reduce((sum, id, index) => sum + Math.max(0, judged.get(id) ?? 0) / Math.log2(index + 2), 0);
  const ideal = [...judged.values()]
    .filter((grade) => grade > 0)
    .sort((left, right) => right - left)
    .slice(0, k)
    .reduce((sum, grade, index) => sum + grade / Math.log2(index + 2), 0);
  return ideal === 0 ? 0 : dcg / ideal;
}

/** 1 / rank of the first relevant document in the top k, or 0. */
export function reciprocalRankAt(
  ranked: readonly string[],
  judged: ReadonlyMap<string, number>,
  k: number,
): number {
  const index = dedupeRanking(ranked)
    .slice(0, k)
    .findIndex((id) => (judged.get(id) ?? 0) > 0);
  return index < 0 ? 0 : 1 / (index + 1);
}

export type QueryMetrics = {
  recallAt5: number;
  recallAt10: number;
  ndcgAt10: number;
  mrrAt10: number;
};

export function queryMetrics(
  ranked: readonly string[],
  judged: ReadonlyMap<string, number>,
): QueryMetrics {
  return {
    recallAt5: recallAt(ranked, judged, 5),
    recallAt10: recallAt(ranked, judged, 10),
    ndcgAt10: ndcgAt(ranked, judged, 10),
    mrrAt10: reciprocalRankAt(ranked, judged, 10),
  };
}

export function meanMetrics(all: readonly QueryMetrics[]): QueryMetrics {
  const mean = (pick: (metrics: QueryMetrics) => number) =>
    all.length === 0 ? 0 : all.reduce((sum, metrics) => sum + pick(metrics), 0) / all.length;
  return {
    recallAt5: mean((metrics) => metrics.recallAt5),
    recallAt10: mean((metrics) => metrics.recallAt10),
    ndcgAt10: mean((metrics) => metrics.ndcgAt10),
    mrrAt10: mean((metrics) => metrics.mrrAt10),
  };
}

/**
 * Exact nearest neighbours by cosine similarity: for each query, the `k`
 * documents whose best chunk is most similar. Vectors must be unit length.
 * A reference for the real read path, not a stand-in for it.
 */
export class ExactTopK {
  private readonly best: { id: string; score: number }[][];
  private readonly seen: Map<string, number>[];

  constructor(
    private readonly queries: readonly Float32Array[],
    private readonly k: number,
  ) {
    this.best = queries.map(() => []);
    this.seen = queries.map(() => new Map());
  }

  /** Offers one chunk of document `id`. */
  add(id: string, vector: Float32Array): void {
    for (let query = 0; query < this.queries.length; query += 1) {
      const q = this.queries[query]!;
      let score = 0;
      for (let index = 0; index < q.length; index += 1) score += q[index]! * vector[index]!;
      const list = this.best[query]!;
      const seen = this.seen[query]!;
      const previous = seen.get(id);
      if (previous !== undefined) {
        if (score <= previous) continue;
        const at = list.findIndex((item) => item.id === id);
        if (at >= 0) list.splice(at, 1);
      } else if (list.length >= this.k && score <= list.at(-1)!.score) continue;
      seen.set(id, score);
      let at = list.length;
      while (at > 0 && list[at - 1]!.score < score) at -= 1;
      list.splice(at, 0, { id, score });
      if (list.length > this.k) {
        const dropped = list.pop()!;
        seen.delete(dropped.id);
      }
    }
  }

  ranked(query: number): string[] {
    return this.best[query]!.map((item) => item.id);
  }
}
