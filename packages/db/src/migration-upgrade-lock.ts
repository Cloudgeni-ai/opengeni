import type postgres from "postgres";

/** Session advisory lock that serializes the upgrades of one database. Every
 * released migrator takes this key, so it must not change. */
export const UPGRADE_LOCK_KEY = 727458;
const UPGRADE_LOCK_POLL_MS = 1_000;
/** Longer than the documented Helm upgrade timeouts, so a normal long upgrade
 * finishes first; the upgrade Job retries after a wait that ran out. */
const UPGRADE_LOCK_WAIT_MS = 30 * 60_000;

/**
 * Take the upgrade lock, waiting for another upgrade or role provisioning run
 * to finish.
 *
 * The wait polls. A blocking `pg_advisory_lock` keeps its statement's snapshot
 * open, the lock holder's CREATE INDEX CONCURRENTLY waits for that snapshot, and
 * PostgreSQL ends the cycle by failing one of the two upgrades (40P01).
 *
 * The limit covers a poll the database never answers. On failure the caller
 * must close the connection, which also drops a lock granted too late.
 */
export async function acquireUpgradeLock(
  sql: postgres.Sql,
  { waitMs = UPGRADE_LOCK_WAIT_MS, label = "migrate" }: { waitMs?: number; label?: string } = {},
): Promise<void> {
  let expired = false;
  const poll = async (): Promise<void> => {
    let announced = false;
    while (true) {
      const [row] = await sql<{ held: boolean }[]>`
        select pg_catalog.pg_try_advisory_lock(${UPGRADE_LOCK_KEY}) as held`;
      if (row?.held) return;
      if (!announced) {
        // stderr only: release tooling reads stdout receipts.
        console.warn(`[${label}] Waiting for another upgrade of this database to finish.`);
        announced = true;
      }
      await new Promise((resolve) => setTimeout(resolve, UPGRADE_LOCK_POLL_MS));
      if (expired) return;
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      poll(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(
            new Error(
              `Could not take the database upgrade lock within ${waitMs / 1_000} seconds, so this ` +
                "run changed nothing. Another upgrade still holds it, or the database stopped " +
                "answering. Run the upgrade again once the other one has finished. If none is " +
                'running, see "Parallel upgrades" in docs/deployment.md.',
            ),
          );
        }, waitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fail unless this session still holds the upgrade lock. A direct connection
 * keeps it until it closes; a transaction-mode pooler can move the next
 * statement to a server session that never took it.
 */
export async function assertUpgradeLockHeld(sql: postgres.Sql): Promise<void> {
  const [row] = await sql<{ held: boolean }[]>`
    select exists (
      select from pg_catalog.pg_locks
      where locktype = 'advisory' and granted and pid = pg_catalog.pg_backend_pid()
        and database = (select oid from pg_catalog.pg_database
          where datname = pg_catalog.current_database())
        and classid = 0 and objid = ${UPGRADE_LOCK_KEY} and objsubid = 1
    ) as held`;
  if (!row?.held) {
    throw new Error(
      "The upgrade no longer holds the database upgrade lock, so it stopped before the next " +
        "migration. Upgrades cannot run through a transaction-mode pooler. " +
        "Connect directly to PostgreSQL: set OPENGENI_MIGRATIONS_DATABASE_URL, " +
        "or pass a direct URL to runMigrations().",
    );
  }
}
