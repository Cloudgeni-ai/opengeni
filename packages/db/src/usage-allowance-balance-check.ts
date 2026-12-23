import { sql } from "drizzle-orm";
import { withDatabaseStatementTimeout, type Database } from "./database";

const CHECK = "opengeni_private.check_usage_allowance_balances_v1(integer, integer)";

/** Every balance is compared with the ledger about this often. */
export const USAGE_ALLOWANCE_BALANCE_ROUND_SECONDS = 3_600;

export type UsageAllowanceDrift = {
  workspaceId: string;
  /** Counted minus what the ledger says, in USD micros. */
  usedDriftMicros: number;
  /** Credit taken from grants minus credit counted as taken from grants. */
  grantDriftMicros: number;
};

export type UsageAllowanceBalanceState = {
  /** Workspaces this call compared, and organizations it could not compare. */
  checked: number;
  failed: number;
  /** Workspaces whose balance is wrong now, and by how much in all. */
  drifted: number;
  driftMicros: number;
  /**
   * Seconds since a round last checked every organization without a failure, or
   * since the first round started while none has; null before that.
   */
  roundAgeSeconds: number | null;
  /** Age of the oldest usage still waiting to be counted; 0 with none. */
  oldestPendingSeconds: number;
  /** Workspaces this call saw go wrong, at most 20 for each batch. */
  found: UsageAllowanceDrift[];
};

function rows<T>(result: T[] | { rows: T[] }): T[] {
  return Array.isArray(result) ? result : result.rows;
}

/**
 * Whether this role may run the check. False while its runtime EXECUTE is
 * withheld (DEFERRED_RUNTIME_PRIVATE_ROUTINES) or the routine is absent.
 */
export async function usageAllowanceBalanceCheckAvailable(db: Database): Promise<boolean> {
  const [grant] = rows<{ granted: boolean | null }>(
    await db.execute<{ granted: boolean | null }>(
      sql`select has_function_privilege(to_regprocedure(${CHECK})::oid, 'EXECUTE') as granted`,
    ),
  );
  return grant?.granted === true;
}

/**
 * Compare allowance balances with the credit ledger until the current round is
 * done or the time budget is spent, a batch of organizations in each short
 * transaction, and read the deployment's state. Between rounds it only reads.
 * Concurrent workers never compare the same batch: the one that finds the
 * round held returns the state. It changes no balance.
 */
export async function checkUsageAllowanceBalances(
  db: Database,
  options: { budgetMs?: number; accounts?: number; periodSeconds?: number } = {},
): Promise<UsageAllowanceBalanceState> {
  const deadline = Date.now() + (options.budgetMs ?? 5_000);
  const accounts = options.accounts ?? 100;
  const period = options.periodSeconds ?? USAGE_ALLOWANCE_BALANCE_ROUND_SECONDS;
  let checked = 0;
  let failed = 0;
  const found: UsageAllowanceDrift[] = [];
  for (;;) {
    type Call = Omit<UsageAllowanceBalanceState, "found"> & {
      more: boolean;
      found: UsageAllowanceDrift[];
    };
    const [row] = rows<{ state: Call }>(
      await withDatabaseStatementTimeout(db, 60_000, (bounded) =>
        bounded.execute<{ state: Call }>(
          sql`select opengeni_private.check_usage_allowance_balances_v1(${accounts}::integer, ${period}::integer) as state`,
        ),
      ),
    );
    const state = row!.state;
    checked += state.checked;
    failed += state.failed;
    found.push(...state.found);
    if (state.more && Date.now() < deadline) continue;
    return {
      checked,
      failed,
      drifted: state.drifted,
      driftMicros: state.driftMicros,
      roundAgeSeconds: state.roundAgeSeconds,
      oldestPendingSeconds: state.oldestPendingSeconds,
      found,
    };
  }
}
