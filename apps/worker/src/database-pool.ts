import type { Settings } from "@opengeni/config";

// Shared with the API, which reports its pool the same way.
export { observeDatabasePool } from "@opengeni/db";

/**
 * Turn workers keep enough warm connections for one claim's parallel reads.
 *
 * After the claim commits, its reads start together, and those of the same
 * scope share a transaction. They need five connections at once, a Codex
 * subscription turn's entitlement read one more, and the rest is spare for
 * turns that start together. A read that finds no idle connection waits for a
 * new one (TLS and login, 50 to 100 ms in production) before its first
 * statement, and those reads are on the path to `turn.started`.
 * test/claim-warm-pool-postgres.test.ts runs a real claim and checks the
 * number.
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
