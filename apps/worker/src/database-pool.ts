import type { Settings } from "@opengeni/config";
import type { DatabasePoolObserver } from "@opengeni/db";

type PoolMetrics = {
  incrementCounter(input: { name: string; help?: string; labels?: Record<string, string> }): void;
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

/** Turn workers keep enough warm connections for one claim's parallel reads. */
export const TURN_WORKER_DATABASE_WARM_CONNECTIONS = 4;

export function workerDatabaseWarmConnections(
  role: "control" | "turn",
  settings: Pick<Settings, "workerDatabaseWarmConnections">,
): number {
  return (
    settings.workerDatabaseWarmConnections ??
    (role === "turn" ? TURN_WORKER_DATABASE_WARM_CONNECTIONS : 0)
  );
}

/** Pool wait and connection churn, so a slow first query can be attributed. */
export function observeDatabasePool(metrics: PoolMetrics, pool: string): DatabasePoolObserver {
  return (observation) => {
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
    metrics.observeHistogram({
      name: "opengeni_database_pool_transaction_admission_seconds",
      help: "Time from starting a top-level transaction to its callback: pool wait, any connection open, and BEGIN.",
      labels: { pool, outcome: observation.outcome },
      value: observation.durationMs / 1_000,
      buckets: POOL_SECONDS_BUCKETS,
    });
  };
}
