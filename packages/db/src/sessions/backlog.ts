import { sql } from "drizzle-orm";
import { type Database, rawRows } from "../database";
import type { SubscriptionCoreWaiterProvider } from "../subscriptions/capacity-wait-vocabulary";

export async function countQueuedTurns(db: Database): Promise<number> {
  const rows = await rawRows<{ count: number | string }>(
    db,
    sql`
    select opengeni_private.count_queued_turns() as count
  `,
  );
  return Number(rows[0]?.count ?? 0);
}

export type SessionRecoveryBacklogState = "quiescence_missing" | "projection_stale";

export async function countSessionRecoveryBacklog(
  db: Database,
): Promise<Record<SessionRecoveryBacklogState, number>> {
  const counts: Record<SessionRecoveryBacklogState, number> = {
    quiescence_missing: 0,
    projection_stale: 0,
  };
  const rows = await rawRows<{
    state: SessionRecoveryBacklogState;
    count: number | string;
  }>(
    db,
    sql`
      select state, count
      from opengeni_private.count_session_recovery_backlog()
    `,
  );
  for (const row of rows) {
    if (row.state in counts) counts[row.state] = Number(row.count);
  }
  return counts;
}

export type SessionRecoveryBacklogStateSummary = {
  /** Every candidate in this state (the same set countSessionRecoveryBacklog counts). */
  count: number;
  /** Candidates still inside the backoff their recovery request recorded. */
  scheduled: number;
  /** How long the single oldest candidate has been past its due time; 0 when none is. */
  oldestOverdueSeconds: number;
};

/**
 * Content-free cross-workspace recovery summary (migration 0633). A recovery
 * is due at its exact attempt's close plus the continueDelayMs recorded on that
 * attempt's turn.recovery.requested event, so a session sleeping in provider
 * Retry-After or connectivity backoff is `scheduled`, not overdue.
 */
export async function summarizeSessionRecoveryBacklog(
  db: Database,
): Promise<Record<SessionRecoveryBacklogState, SessionRecoveryBacklogStateSummary>> {
  const summary: Record<SessionRecoveryBacklogState, SessionRecoveryBacklogStateSummary> = {
    quiescence_missing: { count: 0, scheduled: 0, oldestOverdueSeconds: 0 },
    projection_stale: { count: 0, scheduled: 0, oldestOverdueSeconds: 0 },
  };
  const rows = await rawRows<{
    state: SessionRecoveryBacklogState;
    count: number | string;
    scheduled: number | string;
    oldest_overdue_seconds: number | string;
  }>(
    db,
    sql`
      select state, count, scheduled, oldest_overdue_seconds
      from opengeni_private.summarize_session_recovery_backlog()
    `,
  );
  for (const row of rows) {
    if (!(row.state in summary)) continue;
    summary[row.state] = {
      count: Number(row.count),
      scheduled: Number(row.scheduled),
      oldestOverdueSeconds: Number(row.oldest_overdue_seconds),
    };
  }
  return summary;
}

/** What currently holds a durable queued turn, from its session's own state. */
export const QUEUED_TURN_HOLDS = [
  "ready",
  "behind_active_turn",
  "paused",
  "failed",
  "requires_action",
  "waiting_capacity",
  "cancelled",
] as const;

export type QueuedTurnHold = (typeof QUEUED_TURN_HOLDS)[number];

export type QueuedTurnHoldSummary = {
  count: number;
  /** Age of the oldest queued turn in this class; 0 when the class is empty. */
  oldestAgeSeconds: number;
};

/**
 * Content-free cross-workspace classification of every `status = 'queued'`
 * turn by what holds it (migration 0988). The classes sum to
 * {@link countQueuedTurns}. Only `ready` prompts are waiting for dispatch;
 * the rest wait for a running turn, Resume, a new message, or a person.
 *
 * 0988 created the routine with its runtime EXECUTE withheld; 1274 grants it
 * and readiness requires it.
 */
export async function summarizeQueuedTurnsByHold(
  db: Database,
): Promise<Record<QueuedTurnHold, QueuedTurnHoldSummary>> {
  return (await summarizeTurnHolds(db)).queued;
}

/**
 * The providers whose turns park on the shared subscription core's capacity
 * waiter, in the order {@link summarizeTurnHolds} reports subscription waits.
 */
export const CAPACITY_WAITING_TURN_PROVIDERS = [
  "antigravity",
  "claude",
  "codex",
  "xai",
] as const satisfies readonly SubscriptionCoreWaiterProvider[];

export type CapacityWaitingTurnProvider = (typeof CAPACITY_WAITING_TURN_PROVIDERS)[number];

export type CapacityWaitingTurnSummary = {
  /** Turns parked on this provider's capacity that run as soon as it returns. */
  count: number;
  /** Seconds since the oldest of them parked; 0 when none is parked. */
  oldestAgeSeconds: number;
};

/** The summary's row class for one provider's parked turns (migration 1485). */
const CAPACITY_WAIT_HOLD_PREFIX = "capacity_wait:";

/**
 * Content-free cross-workspace turn hold summary for the control worker, one
 * call to `opengeni_private.summarize_queued_turns_by_hold()`:
 *
 * - `queued`: every `queued` turn by what holds it (0988).
 * - `capacityWaiting`: the turns parked waiting for subscription capacity, by
 *   provider (1485), counted exactly when the capacity reconcile would resume
 *   them once capacity returns (live waiter, not paused or stopped, goal
 *   unchanged). A parked turn is its session's active turn, so the queued
 *   `waiting_capacity` class never counts it: that class is only the prompts
 *   queued behind one. Before 1485 the function returns no such rows and every
 *   provider reads 0.
 */
export async function summarizeTurnHolds(db: Database): Promise<{
  queued: Record<QueuedTurnHold, QueuedTurnHoldSummary>;
  capacityWaiting: Record<CapacityWaitingTurnProvider, CapacityWaitingTurnSummary>;
}> {
  const queued = Object.fromEntries(
    QUEUED_TURN_HOLDS.map((hold) => [hold, { count: 0, oldestAgeSeconds: 0 }]),
  ) as Record<QueuedTurnHold, QueuedTurnHoldSummary>;
  const capacityWaiting = Object.fromEntries(
    CAPACITY_WAITING_TURN_PROVIDERS.map((provider) => [
      provider,
      { count: 0, oldestAgeSeconds: 0 },
    ]),
  ) as Record<CapacityWaitingTurnProvider, CapacityWaitingTurnSummary>;
  const rows = await rawRows<{
    hold: string;
    count: number | string;
    oldest_age_seconds: number | string;
  }>(
    db,
    sql`
      select hold, count, oldest_age_seconds
      from opengeni_private.summarize_queued_turns_by_hold()
    `,
  );
  for (const row of rows) {
    const value = { count: Number(row.count), oldestAgeSeconds: Number(row.oldest_age_seconds) };
    if (row.hold in queued) {
      queued[row.hold as QueuedTurnHold] = value;
    } else if (row.hold.startsWith(CAPACITY_WAIT_HOLD_PREFIX)) {
      const provider = row.hold.slice(CAPACITY_WAIT_HOLD_PREFIX.length);
      if (provider in capacityWaiting) {
        capacityWaiting[provider as CapacityWaitingTurnProvider] = value;
      }
    }
  }
  return { queued, capacityWaiting };
}

/** The parked-turn half of {@link summarizeTurnHolds}. */
export async function summarizeCapacityWaitingTurns(
  db: Database,
): Promise<Record<CapacityWaitingTurnProvider, CapacityWaitingTurnSummary>> {
  return (await summarizeTurnHolds(db)).capacityWaiting;
}

export type ContextCompactionPendingSummary = {
  pendingCount: number;
  oldestStartedAt: Date | null;
};

/**
 * Content-free cross-workspace projection of exact active attempts whose latest
 * automatic compaction landmark is still `started`. The trigger-maintained
 * private ledger survives turn-worker loss without exposing tenant identities.
 */
export async function getContextCompactionPendingSummary(
  db: Database,
): Promise<ContextCompactionPendingSummary> {
  const rows = await rawRows<{
    pending_count: number | string;
    oldest_started_at: Date | string | null;
  }>(
    db,
    sql`
      select pending_count, oldest_started_at
      from opengeni_private.context_compaction_pending_summary()
    `,
  );
  const row = rows[0];
  return {
    pendingCount: Number(row?.pending_count ?? 0),
    oldestStartedAt: row?.oldest_started_at == null ? null : new Date(row.oldest_started_at),
  };
}
