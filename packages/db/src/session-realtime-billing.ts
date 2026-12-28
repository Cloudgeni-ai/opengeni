import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";

import type { SessionRealtimeEndReason, SessionRealtimeModel } from "@opengeni/contracts";
import { withRlsContext, withWorkspaceRls, type Database } from "./database";
import { withWorkspaceSessionActivityRls } from "./database/session-activity-rls";
import * as schema from "./schema";

/** One provider connection of a live-voice mode, bounded by server observation. */
export type SessionRealtimeBillableConnection = {
  id: string;
  startedAt: Date;
  observedUntil: Date;
  /** When its row was closed, null while open: decides which connections overlap. */
  closedAt: Date | null;
  /** List price of all its started minutes recorded so far (0 when none). */
  providerCostMicros: number;
  /** List price of its minutes counted without a credit charge so far (0 when none). */
  unbilledCostMicros: number;
};

export type SessionRealtimeBillingFacts = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  realtimeId: string;
  model: SessionRealtimeModel;
  ownerSubjectId: string;
  state: "preparing" | "active" | "ended";
  connections: SessionRealtimeBillableConnection[];
  /**
   * Server-stamped stretches in which the owner reported sharing live video,
   * an open one ending where the server last observed the call.
   */
  videoIntervals: Array<{ from: Date; to: Date }>;
};

/**
 * The last instant the server itself observed the voice owner alive. An
 * explicit owner-proven end is observed at `endedAt`; an expired lease only up
 * to its last heartbeat (late lazy settlement never extends the bill); an
 * active mode up to `now` while its lease runs, and once it has run out
 * without a renewal up to that same last heartbeat.
 */
export function sessionRealtimeObservedUntil(
  mode: {
    state: string;
    endReason: string | null;
    endedAt: Date | null;
    lastHeartbeatAt: Date;
    leaseExpiresAt: Date;
  },
  now: Date,
): Date {
  if (mode.state === "ended") {
    const reason = mode.endReason as SessionRealtimeEndReason | null;
    if (reason !== "lease_expired" && mode.endedAt) return mode.endedAt;
    return mode.lastHeartbeatAt;
  }
  return now < mode.leaseExpiresAt ? now : mode.lastHeartbeatAt;
}

/**
 * Server-observed lifetime of every provider connection that was actually
 * issued (an SDP answer or a minted client secret was returned). Failed or
 * never-completed negotiations issued nothing billable.
 */
export async function loadSessionRealtimeBillingFacts(
  db: Database,
  input: { workspaceId: string; sessionId: string; realtimeId: string; now?: Date },
): Promise<SessionRealtimeBillingFacts | null> {
  const now = input.now ?? new Date();
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [mode] = await scopedDb
      .select()
      .from(schema.sessionRealtimeModes)
      .where(
        and(
          eq(schema.sessionRealtimeModes.workspaceId, input.workspaceId),
          eq(schema.sessionRealtimeModes.sessionId, input.sessionId),
          eq(schema.sessionRealtimeModes.id, input.realtimeId),
        ),
      )
      .limit(1);
    if (!mode) return null;
    const observedUntil = sessionRealtimeObservedUntil(mode, now);
    const rows = await scopedDb
      .select({
        id: schema.sessionRealtimeConnections.id,
        createdAt: schema.sessionRealtimeConnections.createdAt,
        closedAt: schema.sessionRealtimeConnections.closedAt,
        unbilledCostMicros: schema.sessionRealtimeConnections.unbilledCostUsdMicros,
        providerCostMicros: schema.sessionRealtimeConnections.providerCostUsdMicros,
      })
      .from(schema.sessionRealtimeConnections)
      .where(
        and(
          eq(schema.sessionRealtimeConnections.realtimeId, mode.id),
          isNotNull(schema.sessionRealtimeConnections.sdpAnswer),
        ),
      );
    return {
      accountId: mode.accountId,
      workspaceId: mode.workspaceId,
      sessionId: mode.sessionId,
      realtimeId: mode.id,
      model: mode.model as SessionRealtimeModel,
      ownerSubjectId: mode.ownerSubjectId,
      state: mode.state as SessionRealtimeBillingFacts["state"],
      videoIntervals: (mode.videoIntervals ?? []).flatMap((interval) => {
        const from = new Date(interval.from);
        const to = interval.to === null ? observedUntil : new Date(interval.to);
        const end = new Date(Math.min(to.getTime(), observedUntil.getTime()));
        return Number.isNaN(from.getTime()) || Number.isNaN(end.getTime()) || end < from
          ? []
          : [{ from, to: end }];
      }),
      connections: rows
        .map((row) => {
          const closed = row.closedAt ?? observedUntil;
          return {
            id: row.id,
            startedAt: row.createdAt,
            observedUntil: new Date(
              Math.max(
                row.createdAt.getTime(),
                Math.min(closed.getTime(), observedUntil.getTime()),
              ),
            ),
            closedAt: row.closedAt,
            providerCostMicros: row.providerCostMicros ?? 0,
            unbilledCostMicros: row.unbilledCostMicros ?? 0,
          };
        })
        .sort((left, right) => left.startedAt.getTime() - right.startedAt.getTime()),
    };
  });
}

/**
 * Store the list price of the minutes each connection has used without a
 * credit charge. A stored price only grows: a settlement that saw less, or the
 * same, changes nothing. The trigger session_realtime_unbilled_allowance_usage
 * counts each growth toward the workspace's and the call owner's allowance in
 * the same transaction.
 */
export async function recordSessionRealtimeUnbilledCosts(
  db: Database,
  input: SessionRealtimeCosts,
): Promise<void> {
  await raiseConnectionCosts(db, input, "unbilledCostUsdMicros");
}

/**
 * Store what the provider bills for each connection at list price, charged to
 * the caller or not. Like the unbilled price it only grows, but nothing is
 * charged or counted from it.
 */
export async function recordSessionRealtimeProviderCosts(
  db: Database,
  input: SessionRealtimeCosts,
): Promise<void> {
  await raiseConnectionCosts(db, input, "providerCostUsdMicros");
}

type SessionRealtimeCosts = {
  workspaceId: string;
  realtimeId: string;
  costs: readonly { connectionId: string; costMicros: number }[];
};

async function raiseConnectionCosts(
  db: Database,
  input: SessionRealtimeCosts,
  column: "unbilledCostUsdMicros" | "providerCostUsdMicros",
): Promise<void> {
  if (input.costs.length === 0) return;
  await withWorkspaceSessionActivityRls(db, input.workspaceId, async (scopedDb) => {
    const connections = schema.sessionRealtimeConnections;
    // One order for every settlement, so overlapping ones cannot deadlock.
    for (const cost of [...input.costs].sort((left, right) =>
      left.connectionId < right.connectionId ? -1 : 1,
    )) {
      await scopedDb
        .update(connections)
        .set({ [column]: cost.costMicros })
        .where(
          and(
            eq(connections.workspaceId, input.workspaceId),
            eq(connections.realtimeId, input.realtimeId),
            eq(connections.id, cost.connectionId),
            sql`coalesce(${connections[column]}, 0) < ${cost.costMicros}`,
          ),
        );
    }
  });
}

/** Which of these usage idempotency keys are already recorded for the account. */
export async function existingUsageEventIdempotencyKeys(
  db: Database,
  input: { accountId: string; workspaceId: string; keys: readonly string[] },
): Promise<Set<string>> {
  if (input.keys.length === 0) return new Set();
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .select({ key: schema.usageEvents.idempotencyKey })
        .from(schema.usageEvents)
        .where(
          and(
            eq(schema.usageEvents.accountId, input.accountId),
            inArray(schema.usageEvents.idempotencyKey, [...input.keys]),
          ),
        );
      return new Set(rows.map((row) => row.key));
    },
  );
}
