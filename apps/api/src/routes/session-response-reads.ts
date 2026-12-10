import { isTransactionHandle, prewarmDatabaseConnections, type Database } from "@opengeni/db";

/** Overlap independent response projections on a pool, never on a scoped connection.
 * Drain both readers before returning or failing; no transaction work outlives its owner.
 */
export async function readSessionResponsePair<A, B>(
  db: Database,
  primary: () => Promise<A>,
  additional: () => Promise<B>,
): Promise<[A, B]> {
  if (isTransactionHandle(db)) return [await primary(), await additional()];
  const [first, second] = await Promise.allSettled([
    Promise.resolve().then(primary),
    Promise.resolve().then(additional),
  ]);
  if (first.status === "rejected") throw first.reason;
  if (second.status === "rejected") throw second.reason;
  return [first.value, second.value];
}

/**
 * Pooled connections a session create uses at once at its widest point, the
 * response reads after its commit. A full Session response for a configured
 * agent reads the workspace, its enabled connectors, API integrations and
 * Codex Apps designation, the Codex pointers, the model catalog (two reads),
 * workspace Skills, router history, EU-only residency and the first-request
 * tools revision together: eleven connections on production traces, beside
 * the workflow wake's own transaction. The compact chat response skips the
 * tool catalog and uses up to six, beside the wake. A read added to the
 * response projection belongs in these counts.
 */
export const SESSION_CREATE_RESPONSE_CONNECTIONS = { full: 12, compact: 7 } as const;

/**
 * Before a session is created, have the connections its response reads will
 * use open (see `prewarmDatabaseConnections`). The pool hands a read that
 * finds no idle connection one that is still opening, so on a pool with fewer
 * open connections each further response read waited for a whole connection
 * open (83 to 109 ms on production traces) after the session was already
 * committed. Asked for here, they open while the create itself runs. A pool
 * that already has enough is untouched. The counts are the widest response;
 * one that reads less leaves the difference open until the idle timeout.
 * Never rejects, and changes neither the create nor its response.
 */
export function prewarmSessionCreateResponseReads(db: Database, compact: boolean): Promise<void> {
  return prewarmDatabaseConnections(
    db,
    compact
      ? SESSION_CREATE_RESPONSE_CONNECTIONS.compact
      : SESSION_CREATE_RESPONSE_CONNECTIONS.full,
  );
}
