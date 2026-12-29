import { sql } from "drizzle-orm";
import { type Database, rawRows } from "../database";

export type TemporalScheduleCleanupClaim = {
  id: string;
  accountId: string;
  workspaceId: string;
  temporalScheduleId: string;
  scheduledTaskId: string | null;
  connectorCleanupSubjectId: string | null;
  connectorCleanupSnapshot: unknown | null;
  connectorCleanupCompletedAt: Date | null;
  claimId: string;
  attemptCount: number;
};

/** Claim a bounded cross-workspace batch after abandoned claims expire. */
export async function claimTemporalScheduleCleanups(
  db: Database,
  input: { claimId: string; limit?: number; claimSeconds?: number },
): Promise<TemporalScheduleCleanupClaim[]> {
  const rows = await rawRows<{
    id: string;
    account_id: string;
    workspace_id: string;
    temporal_schedule_id: string;
    scheduled_task_id: string | null;
    connector_cleanup_subject_id: string | null;
    connector_cleanup_snapshot: unknown | null;
    connector_cleanup_completed_at: Date | null;
    attempt_count: number;
  }>(
    db,
    sql`
      select * from opengeni_private.claim_temporal_schedule_cleanups(
        ${input.claimId}, ${input.limit ?? 32}, ${input.claimSeconds ?? 15}
      )
    `,
  );
  return rows.map((row) => ({
    id: row.id,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    temporalScheduleId: row.temporal_schedule_id,
    scheduledTaskId: row.scheduled_task_id,
    connectorCleanupSubjectId: row.connector_cleanup_subject_id,
    connectorCleanupSnapshot: row.connector_cleanup_snapshot,
    connectorCleanupCompletedAt: row.connector_cleanup_completed_at,
    claimId: input.claimId,
    attemptCount: row.attempt_count,
  }));
}

/**
 * Settle only the exact claimed cleanup. A null error acknowledges the
 * idempotent external deletion and removes the durable receipt; an error
 * releases it with bounded exponential backoff.
 */
export async function settleTemporalScheduleCleanup(
  db: Database,
  input: { id: string; claimId: string; error?: string | null },
): Promise<boolean> {
  const [row] = await rawRows<{ settled: boolean }>(
    db,
    sql`
      select opengeni_private.settle_temporal_schedule_cleanup(
        ${input.id}, ${input.claimId}, ${input.error ?? null}
      ) as settled
    `,
  );
  return row?.settled === true;
}
