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

/**
 * Turn workers keep a connection for four hours instead of the ten minutes of
 * every other pool.
 *
 * Ten minutes is about as long as a turn worker's connection needs to plan each
 * statement often enough for PostgreSQL to keep the plan, so planning was the
 * larger part of a turn's database time. What a turn runs is a closed set of
 * statements (lists are sent as one array, see `anyOf` in `@opengeni/db`), so a
 * backend stops growing once it has them all, at 110 to 140 MB. See
 * docs/deployment.md, "Budget PostgreSQL memory per connection", for the figures.
 * The limit itself stays: it bounds what rare statements and a changing catalog
 * add, and settings of the role (`ALTER ROLE ... SET`) reach only new
 * connections.
 */
export const TURN_WORKER_DATABASE_MAX_LIFETIME_SECONDS = 4 * 60 * 60;

/** The configured lifetime applies to every role; without one only the turn worker has its own. */
export function workerDatabaseMaxLifetime(
  role: "control" | "turn",
  settings: Pick<Settings, "databasePoolMaxLifetimeSeconds">,
): { maxLifetimeSeconds?: number } {
  const seconds =
    settings.databasePoolMaxLifetimeSeconds ??
    (role === "turn" ? TURN_WORKER_DATABASE_MAX_LIFETIME_SECONDS : undefined);
  return seconds === undefined ? {} : { maxLifetimeSeconds: seconds };
}
