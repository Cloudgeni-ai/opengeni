import type { Observability } from "@opengeni/observability";

/** Why a Knowledge indexing pass stopped claiming rounds. */
export const KNOWLEDGE_INDEX_PASS_ENDS = [
  /** A claim found nothing due. */
  "drained",
  /** The pass's time budget ran out with work still due. */
  "budget",
  /** The chunk rate allows no further full request within the pass's time budget. */
  "rate_limit",
  /** A round embedded nothing: every claimed job was waiting or unavailable. */
  "no_progress",
  /** An embedding request failed; the next pass tries again. */
  "provider_failure",
  /** The activity was cancelled: worker shutdown or its timeout. */
  "cancelled",
  /** The pass reached its hard stop, inside the activity timeout, usually mid-round. */
  "hard_stop",
] as const;

export type KnowledgeIndexPassEnd = (typeof KNOWLEDGE_INDEX_PASS_ENDS)[number];

export const KNOWLEDGE_INDEX_JOB_OUTCOMES = [
  "completed",
  "advanced",
  "deferred",
  "unavailable",
  "released",
] as const;

export type KnowledgeIndexJobOutcome = (typeof KNOWLEDGE_INDEX_JOB_OUTCOMES)[number];

const KNOWLEDGE_INDEX_CHUNKS_METRIC = {
  name: "opengeni_knowledge_index_chunks_embedded_total",
  help: "Knowledge chunks embedded and stored in the vector index.",
} as const;

const KNOWLEDGE_INDEX_JOBS_METRIC = {
  name: "opengeni_knowledge_index_jobs_total",
  help: "Knowledge index job claims by what happened to the claim: completed (the entry's index is ready), advanced (a batch was stored and more remains), deferred (waiting for funding, review, a limit, an EU route or a retry), unavailable (the entry no longer needs this index) or released (given back unfinished, due at once, because the pass was cancelled or reached its hard stop).",
} as const;

const KNOWLEDGE_INDEX_PASSES_METRIC = {
  name: "opengeni_knowledge_index_passes_total",
  help: "Knowledge indexing passes by why they stopped: drained (nothing due), budget (time budget spent with work still due), rate_limit (the configured chunk rate allows no further full request within the time budget), no_progress (a round embedded nothing), provider_failure (an embedding request failed), cancelled (worker shutdown or activity timeout) or hard_stop (the pass reached its hard stop, 30 seconds before the activity timeout, usually with a round still sending).",
} as const;

/** The metric surface the Knowledge indexing pass uses. */
export type KnowledgeIndexMetrics = {
  chunksEmbedded(count: number): void;
  jobs(outcome: KnowledgeIndexJobOutcome, count: number): void;
  /** The longest any job of one claim had been due; 0 when nothing was due. */
  oldestDueWait(seconds: number): void;
  passEnded(end: KnowledgeIndexPassEnd): void;
};

/**
 * Content-free Knowledge indexing metrics. Labels are closed sets; no
 * organization, workspace, entry or revision is ever a label, and no text,
 * model name or provider message is recorded.
 */
export function knowledgeIndexMetricsFor(
  observability: Pick<Observability, "incrementCounter" | "setGauge">,
): KnowledgeIndexMetrics {
  return {
    chunksEmbedded: (count) => {
      if (count > 0)
        observability.incrementCounter({ ...KNOWLEDGE_INDEX_CHUNKS_METRIC, amount: count });
    },
    jobs: (outcome, count) => {
      if (count > 0)
        observability.incrementCounter({
          ...KNOWLEDGE_INDEX_JOBS_METRIC,
          labels: { outcome },
          amount: count,
        });
    },
    oldestDueWait: (seconds) =>
      observability.setGauge({
        name: "opengeni_knowledge_index_oldest_due_wait_seconds",
        help: "How long the oldest due Knowledge index job had been due at the latest claim; 0 when that claim found nothing due. Every claim takes the oldest due job, so this is the age of the due backlog while a pass runs. Entries waiting for a rebuild after an embedding model change are not counted.",
        value: Math.max(0, seconds),
      }),
    passEnded: (ended) =>
      observability.incrementCounter({ ...KNOWLEDGE_INDEX_PASSES_METRIC, labels: { ended } }),
  };
}

/** Publish every Knowledge indexing counter at zero, so the first event on a
 * fresh worker is an increase and not a new series. */
export function initializeKnowledgeIndexMetrics(
  observability: Pick<Observability, "incrementCounter">,
): void {
  observability.incrementCounter({ ...KNOWLEDGE_INDEX_CHUNKS_METRIC, amount: 0 });
  for (const outcome of KNOWLEDGE_INDEX_JOB_OUTCOMES) {
    observability.incrementCounter({
      ...KNOWLEDGE_INDEX_JOBS_METRIC,
      labels: { outcome },
      amount: 0,
    });
  }
  for (const ended of KNOWLEDGE_INDEX_PASS_ENDS) {
    observability.incrementCounter({
      ...KNOWLEDGE_INDEX_PASSES_METRIC,
      labels: { ended },
      amount: 0,
    });
  }
}

/**
 * Whether any Knowledge index job is due, from the read-only check the
 * maintenance cadence runs every period. Unlike the pass's own metrics it is
 * refreshed between passes, so due work that no pass is picking up shows. A
 * deployment without an embedding credential never runs the check.
 */
export function recordKnowledgeIndexDueGauge(
  observability: Pick<Observability, "setGauge">,
  due: boolean,
): void {
  observability.setGauge({
    name: "opengeni_knowledge_index_due",
    help: "1 when at least one Knowledge index job was due at the latest maintenance check, otherwise 0. Not a count of due jobs.",
    value: due ? 1 : 0,
  });
}
