import type { Settings } from "@opengeni/config";

// Shared with the API, which reports its pool the same way.
export { countUnansweredQueries, observeDatabasePool } from "@opengeni/db";

/**
 * Turn workers keep enough warm connections for one claim's parallel reads.
 *
 * After the claim commits, its reads start together, and those of the same
 * scope share a transaction. They need four connections at once. When the
 * session read is still open while admission reads, they need five, or six
 * while that read ends its shared transaction and reruns in one of its own;
 * six is the most measured for one claim under load. A Codex subscription
 * turn's entitlement read adds one, not measured under load. The rest is spare
 * for turns that start together. A read that finds no idle connection waits
 * for a new one (TLS and login, 50 to 100 ms in production) before its first
 * statement, and those reads are on the path to `turn.started`.
 * test/claim-warm-pool-postgres.test.ts runs a real claim and checks the four
 * and the five.
 */
export const TURN_WORKER_DATABASE_WARM_CONNECTIONS = 8;

export function workerDatabaseWarmConnections(
  role: "control" | "turn",
  settings: Pick<Settings, "workerDatabaseWarmConnections">,
): number {
  return (
    settings.workerDatabaseWarmConnections ??
    (role === "turn" ? TURN_WORKER_DATABASE_WARM_CONNECTIONS : 0)
  );
}
