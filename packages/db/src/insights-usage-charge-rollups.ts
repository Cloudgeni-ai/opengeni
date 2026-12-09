import { sql } from "drizzle-orm";
import { withDatabaseStatementTimeout, type Database } from "./database";

/**
 * Spend's charge rollups (1952): ledger and call triggers only append to two
 * owner-only queues; this definer folds them into the hourly rollups and
 * backfills scopes that are not ready yet, one short transaction per call.
 */
const MAINTAIN_CHARGE_ROLLUPS =
  "opengeni_private.maintain_insights_usage_charge_rollups_v1(integer)";

/** One call's statement timeout: a fold batch or one backfill step (at most a week and about 50,000 of one scope's debits). */
export const INSIGHTS_USAGE_CHARGE_ROLLUP_CALL_TIMEOUT_MS = 60_000;

function rows<T>(result: T[] | { rows: T[] }): T[] {
  return Array.isArray(result) ? result : result.rows;
}

/**
 * Whether this role may run the maintenance definer. False while its runtime
 * EXECUTE is withheld (DEFERRED_RUNTIME_PRIVATE_ROUTINES) or the routine is
 * absent: a separate statement, because EXECUTE is checked when a statement
 * starts.
 */
export async function insightsUsageChargeRollupMaintenanceAvailable(
  db: Database,
): Promise<boolean> {
  const [grant] = rows<{ granted: boolean | null }>(
    await db.execute<{ granted: boolean | null }>(
      sql`select has_function_privilege(to_regprocedure(${MAINTAIN_CHARGE_ROLLUPS})::oid, 'EXECUTE') as granted`,
    ),
  );
  return grant?.granted === true;
}

/**
 * Fold the charge queues and take backfill steps until the definer reports
 * nothing left or the time budget is spent. Each call is its own transaction,
 * and concurrent workers take different scopes (the definer only try-locks).
 * Returns the calls made and the queue rows and steps they processed.
 */
export async function maintainInsightsUsageChargeRollups(
  db: Database,
  options: { budgetMs?: number; maxRows?: number; now?: () => number } = {},
): Promise<{ calls: number; units: number }> {
  const now = options.now ?? Date.now;
  const deadline = now() + Math.max(0, options.budgetMs ?? 4_000);
  const maxRows = Math.max(1, Math.min(50_000, Math.floor(options.maxRows ?? 5_000)));
  let calls = 0;
  let units = 0;
  do {
    const [result] = rows<{ units: number | string | null }>(
      await withDatabaseStatementTimeout(
        db,
        INSIGHTS_USAGE_CHARGE_ROLLUP_CALL_TIMEOUT_MS,
        (bounded) =>
          bounded.execute<{ units: number | string | null }>(
            sql`select opengeni_private.maintain_insights_usage_charge_rollups_v1(${maxRows}::integer) as units`,
          ),
      ),
    );
    calls += 1;
    const done = Number(result?.units ?? 0);
    if (done <= 0) break;
    units += done;
  } while (now() < deadline);
  return { calls, units };
}
