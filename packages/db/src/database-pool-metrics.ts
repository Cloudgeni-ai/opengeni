import type { DatabasePoolObserver } from "./database";

/** The metrics sink a pool observer reports to (an `Observability`). */
export type DatabasePoolMetrics = {
  incrementCounter(input: { name: string; help?: string; labels?: Record<string, string> }): void;
  /** Absent → no waiting gauge. */
  incrementGauge?(input: {
    name: string;
    help?: string;
    labels?: Record<string, string>;
    amount?: number;
  }): void;
  observeHistogram(input: {
    name: string;
    help?: string;
    labels?: Record<string, string>;
    value: number;
    buckets?: number[];
  }): void;
};

/** Connection opens include TLS and login; admission includes BEGIN. */
const POOL_SECONDS_BUCKETS = [
  0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

/**
 * Pool wait and connection churn, so a slow first query can be attributed
 * and a pool that is running out of connections shows before requests fail.
 * `pool` names the process's pool (`api`, `worker`). The waiting gauge counts
 * transactions that asked for a connection and have none yet: unlike the
 * admission histogram, it keeps reporting a pool that admits nothing at all.
 */
export function observeDatabasePool(
  metrics: DatabasePoolMetrics,
  pool: string,
): DatabasePoolObserver {
  const waiting = (amount: number) =>
    metrics.incrementGauge?.({
      name: "opengeni_database_pool_transactions_waiting",
      help: "Top-level transactions waiting for a pool connection (including BEGIN).",
      labels: { pool },
      amount,
    });
  return (observation) => {
    if (observation.kind === "transaction_waiting") {
      waiting(1);
      return;
    }
    if (observation.kind === "connection_opened") {
      metrics.incrementCounter({
        name: "opengeni_database_pool_connections_opened_total",
        help: "Physical database connections the pool opened (after login).",
        labels: { pool },
      });
      metrics.observeHistogram({
        name: "opengeni_database_pool_connection_open_seconds",
        help: "Time to open one physical database connection, including TLS and login.",
        labels: { pool },
        value: observation.durationMs / 1_000,
        buckets: POOL_SECONDS_BUCKETS,
      });
      return;
    }
    waiting(-1);
    metrics.observeHistogram({
      name: "opengeni_database_pool_transaction_admission_seconds",
      help: "Time from starting a top-level transaction to its callback: pool wait, any connection open, and BEGIN.",
      labels: { pool, outcome: observation.outcome },
      value: observation.durationMs / 1_000,
      buckets: POOL_SECONDS_BUCKETS,
    });
  };
}
