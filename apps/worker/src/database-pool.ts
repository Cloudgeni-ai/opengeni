import type { Settings } from "@opengeni/config";

// Shared with the API, which reports its pool the same way.
export { observeDatabasePool } from "@opengeni/db";

/**
 * Turn workers keep enough warm connections for one claim's parallel reads.
 *
 * After the claim commits, its reads start together, each in its own
 * transaction on its own connection: the connected-apps designation, the
 * session, the capability settings (which run two list reads at once), the
 * provider inputs, the turn's execution policy and its trigger. That is seven
 * connections; a Codex subscription turn's entitlement read is the eighth. A
 * read that finds no idle connection waits for a new one (TLS and login, 50 to
 * 100 ms in production) before its first statement, and the policy read is on
 * the path to `turn.started`. test/claim-warm-pool-postgres.test.ts runs a
 * real claim against a pool of this size.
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
