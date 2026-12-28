/**
 * How the migrator acquires table locks for an ordinary (one-transaction)
 * migration file. Pure data, shared by the runner and the online-safety guard.
 *
 * Every attempt but the last waits at most ORDINARY_MIGRATION_LOCK_TIMEOUT for
 * each lock, so traffic queued behind a waiting ACCESS EXCLUSIVE request
 * stalls no longer than that. A file that gives up on a lock
 * (lock_not_available) or is chosen as a deadlock victim (deadlock_detected)
 * rolled back entirely, ledger row included, so the runner pauses briefly and
 * runs it again, like the in-file loops of 1624 and 1807. The last attempt,
 * the ORDINARY_MIGRATION_LOCK_ATTEMPTS-th or the first to start
 * ORDINARY_MIGRATION_LOCK_RETRY_MS or more after the first, waits up to
 * ORDINARY_MIGRATION_FINAL_LOCK_TIMEOUT, the single wait the runner allowed
 * before retries, so a lock holder that outlasts the short attempts fails the
 * file no sooner than it used to. A body may still SET LOCAL its own
 * lock_timeout (on hot tables the guard accepts at most
 * HOT_TABLE_MAX_LOCK_TIMEOUT_MS); it then gets that one wait after a lock
 * timeout, since rerunning would multiply how long it stalls traffic, and is
 * still rerun after a deadlock.
 */
export const ORDINARY_MIGRATION_LOCK_TIMEOUT = "300ms";
export const ORDINARY_MIGRATION_FINAL_LOCK_TIMEOUT = "5s";
export const ORDINARY_MIGRATION_LOCK_ATTEMPTS = 30;
export const ORDINARY_MIGRATION_LOCK_RETRY_MS = 20_000;
export const HOT_TABLE_MAX_LOCK_TIMEOUT_MS = 5_000;

/**
 * Shipped files that take a weak lock on a hot table and later a stronger one
 * on the same table (for example a foreign key, SHARE ROW EXCLUSIVE, then a
 * policy, ACCESS EXCLUSIVE). While such a file waits for the stronger lock it
 * already blocks writers, and an application transaction that has read the
 * table and then writes it closes a cycle: PostgreSQL aborts one of them, the
 * migration or the application's write. Shipped bytes are frozen, so the
 * runner takes ACCESS EXCLUSIVE on these tables, in this order, as the file's
 * first statement. The file then waits for its strongest lock holding nothing
 * those transactions need, and every later lock on the table is already held.
 * New files order their own statements instead (guard rule
 * hot-table-lock-upgrade); never add a file here that has not shipped.
 */
export const LOCK_FIRST_MIGRATIONS: Readonly<Record<string, readonly string[]>> = {
  // The session_opening_search FK (SHARE ROW EXCLUSIVE on sessions), then two
  // owner policies on sessions (ACCESS EXCLUSIVE).
  "1890_session_opening_search.sql": ["sessions"],
  // DROP TRIGGER IF EXISTS (no lock: the trigger is new), CREATE TRIGGER
  // (SHARE ROW EXCLUSIVE), then ALTER TABLE (ACCESS EXCLUSIVE).
  "1941_session_turn_live_subscription_authority.sql": ["session_turns"],
};
