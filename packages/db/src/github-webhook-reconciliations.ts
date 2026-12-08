import { sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";

// Migration 1915. The GitHub webhook reconciler's position per GitHub App:
// one replica at a time runs a pass (a lease with a claim generation), passes
// are spaced by next_run_at, and settled_before is the time before which
// every delivery GitHub recorded is settled, so a pass reads back only that
// far. Deployment-wide; it holds no workspace data.

export type GitHubWebhookReconciliationClaim = {
  generation: number;
  /** Every delivery GitHub recorded before this is settled; null before the first pass. */
  settledBefore: Date | null;
};

/**
 * Lease the App's next reconciler pass when it is due and no other replica
 * runs one; null otherwise. The first claim for an App creates its row.
 */
export async function claimGitHubWebhookReconciliation(
  db: Database,
  appId: string,
  leaseMs: number,
): Promise<GitHubWebhookReconciliationClaim | null> {
  const lease = sql`now() + make_interval(secs => ${Math.max(1, leaseMs) / 1000}::double precision)`;
  const [row] = await rawRows<{
    claim_generation: string | number;
    settled_before: Date | string | null;
  }>(
    db,
    sql`insert into github_webhook_reconciliations (app_id, lease_until, claim_generation)
      values (${appId}, ${lease}, 1)
      on conflict (app_id) do update
        set lease_until = excluded.lease_until,
          claim_generation = github_webhook_reconciliations.claim_generation + 1,
          updated_at = now()
        where github_webhook_reconciliations.next_run_at <= now()
          and (github_webhook_reconciliations.lease_until is null
            or github_webhook_reconciliations.lease_until <= now())
      returning claim_generation, settled_before`,
  );
  if (!row) return null;
  return {
    generation: Number(row.claim_generation),
    settledBefore:
      row.settled_before === null
        ? null
        : row.settled_before instanceof Date
          ? row.settled_before
          : new Date(row.settled_before),
  };
}

/**
 * End a pass: release the lease, set when the next pass is due and, after a
 * good pass, how far deliveries are settled. A no-op when another replica
 * has claimed the App since.
 */
export async function finishGitHubWebhookReconciliation(
  db: Database,
  appId: string,
  generation: number,
  result: {
    nextRunAt: Date;
    outcome: { kind: "success"; settledBefore: Date } | { kind: "failure"; error: string };
  },
): Promise<boolean> {
  const success = result.outcome.kind === "success";
  const settledBefore =
    result.outcome.kind === "success" ? result.outcome.settledBefore.toISOString() : null;
  const error = result.outcome.kind === "failure" ? result.outcome.error.slice(0, 500) : null;
  const rows = await rawRows<{ app_id: string }>(
    db,
    sql`update github_webhook_reconciliations
      set lease_until = null,
        next_run_at = ${result.nextRunAt.toISOString()}::timestamptz,
        settled_before = case when ${success}
          then ${settledBefore}::timestamptz else settled_before end,
        last_success_at = case when ${success} then now() else last_success_at end,
        last_error = ${error},
        updated_at = now()
      where app_id = ${appId} and claim_generation = ${generation}
      returning app_id`,
  );
  return rows.length > 0;
}
