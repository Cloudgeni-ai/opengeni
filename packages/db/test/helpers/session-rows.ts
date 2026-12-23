/** Setup writes and row reads for sessions, for tests that check what the product stored. */
import {
  SESSION_GOAL_SUCCESS_CRITERIA_MAX_BYTES,
  SESSION_GOAL_TEXT_MAX_BYTES,
  type SessionGoal,
  type SessionGoalMutationPolicy,
} from "@opengeni/contracts";
import { and, desc, eq, sql } from "drizzle-orm";
import * as schema from "../../src/schema";
import { rawRows, withWorkspaceRls, type Database } from "../../src/database";
import { LOSSLESS_CONTENT_CODEC_VERSION } from "../../src/lossless-json";
import { lockSessionEventWriteRows } from "../../src/session-control/write-lock";
import { SESSION_GOAL_SUPPRESSION_CLEARED } from "../../src/session-goal-pacing";
import { SessionRealtimeConflictError } from "../../src/session-realtime";
import {
  SESSION_REALTIME_LEDGER_MAX_TEXT_BYTES,
  assertBoundedString,
  assertConnectionEpoch,
  boundedPayload,
  mapEntry,
} from "../../src/session-realtime-ledger/rows";
import { nextLedgerSequence } from "../../src/session-realtime-ledger/sync";
import {
  type SessionRealtimeLedgerEntry,
  type SessionRealtimeLedgerKind,
} from "../../src/session-realtime-ledger/types";
import { type SessionRecoveryBacklogState } from "../../src/sessions/backlog";
import { assertSessionGoalFieldBytes } from "../../src/sessions/goal-snapshots";
import { mapSessionGoal } from "../../src/sessions/goals";

/**
 * Low-level semantic goal revision. The established lifecycle version still
 * advances so stale continuation updates are cancelled, while the migration
 * trigger advances the separate objective revision. A semantic rewrite does
 * not synthesize or consume another continuation.
 */
export async function updateSessionGoal(
  db: Database,
  workspaceId: string,
  sessionId: string,
  input: {
    text?: string;
    successCriteria?: string | null;
    mutationPolicy?: SessionGoalMutationPolicy;
  },
): Promise<SessionGoal> {
  if (input.text !== undefined) {
    assertSessionGoalFieldBytes(input.text, SESSION_GOAL_TEXT_MAX_BYTES, "goal text");
  }
  if (input.successCriteria !== null && input.successCriteria !== undefined) {
    assertSessionGoalFieldBytes(
      input.successCriteria,
      SESSION_GOAL_SUCCESS_CRITERIA_MAX_BYTES,
      "goal success criteria",
    );
  }
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .update(schema.sessionGoals)
      .set({
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.successCriteria !== undefined ? { successCriteria: input.successCriteria } : {}),
        ...(input.mutationPolicy !== undefined ? { mutationPolicy: input.mutationPolicy } : {}),
        version: sql`${schema.sessionGoals.version} + 1`,
        ...SESSION_GOAL_SUPPRESSION_CLEARED,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.sessionGoals.workspaceId, workspaceId),
          eq(schema.sessionGoals.sessionId, sessionId),
        ),
      )
      .returning();
    if (!row) {
      throw new Error(`Session goal not found: ${sessionId}`);
    }
    return mapSessionGoal(row);
  });
}

export async function getSessionSpawnDenialByIdempotencyKey(
  db: Database,
  workspaceId: string,
  createIdempotencyKey: string,
) {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.sessionSpawnDenials)
      .where(
        and(
          eq(schema.sessionSpawnDenials.workspaceId, workspaceId),
          eq(schema.sessionSpawnDenials.idempotencyKey, createIdempotencyKey),
        ),
      )
      .limit(1);
    return row ?? null;
  });
}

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

export async function appendSessionRealtimeOutboundInTransaction(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    realtimeId: string;
    operationId: string;
    connectionEpoch: number;
    kind: Extract<SessionRealtimeLedgerKind, "delegation_result" | "error">;
    delegationItemId?: string | null;
    text?: string | null;
    payload?: Record<string, unknown>;
    now?: Date;
  },
): Promise<{ entry: SessionRealtimeLedgerEntry; replay: boolean }> {
  assertConnectionEpoch(input.connectionEpoch);
  await lockSessionEventWriteRows(db, {
    rowProjection: "event",
    workspaceId: input.workspaceId,
    controlLock: "share",
    sessionIds: [input.sessionId],
  });
  const [mode] = await db
    .select()
    .from(schema.sessionRealtimeModes)
    .where(
      and(
        eq(schema.sessionRealtimeModes.workspaceId, input.workspaceId),
        eq(schema.sessionRealtimeModes.sessionId, input.sessionId),
        eq(schema.sessionRealtimeModes.id, input.realtimeId),
      ),
    )
    .for("update")
    .limit(1);
  if (
    !mode ||
    mode.state !== "active" ||
    mode.connectionEpoch !== input.connectionEpoch ||
    mode.leaseExpiresAt <= (input.now ?? new Date())
  ) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_CHANGED",
      "Realtime connection changed before outbound delivery",
    );
  }
  const [activeConnection] = await db
    .select({ id: schema.sessionRealtimeConnections.id })
    .from(schema.sessionRealtimeConnections)
    .where(
      and(
        eq(schema.sessionRealtimeConnections.realtimeId, input.realtimeId),
        eq(schema.sessionRealtimeConnections.connectionEpoch, input.connectionEpoch),
        eq(schema.sessionRealtimeConnections.state, "active"),
      ),
    )
    .limit(1);
  if (!activeConnection) {
    throw new SessionRealtimeConflictError(
      "REALTIME_CONNECTION_NOT_FOUND",
      "Active realtime connection not found",
    );
  }
  const [existing] = await db
    .select()
    .from(schema.sessionRealtimeEntries)
    .where(
      and(
        eq(schema.sessionRealtimeEntries.realtimeId, input.realtimeId),
        eq(schema.sessionRealtimeEntries.operationId, input.operationId),
      ),
    )
    .limit(1);
  if (existing) return { entry: mapEntry(existing), replay: true };
  const text = input.text ?? null;
  assertBoundedString(text, SESSION_REALTIME_LEDGER_MAX_TEXT_BYTES, "Realtime text");
  const payload = boundedPayload(input.payload);
  const nextSequence = await nextLedgerSequence(db, input.realtimeId);
  const now = input.now ?? new Date();
  const [entry] = await db
    .insert(schema.sessionRealtimeEntries)
    .values({
      accountId: mode.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      realtimeId: input.realtimeId,
      operationId: input.operationId,
      connectionEpoch: input.connectionEpoch,
      sequence: Number(nextSequence),
      direction: "provider_out",
      kind: input.kind,
      delegationItemId: input.delegationItemId,
      text,
      textCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
      payload,
      payloadCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!entry) throw new Error("Failed to append realtime outbound entry");
  return { entry: mapEntry(entry), replay: false };
}

/** The session's newest saved run state row, or null. */
export async function getLatestRunState(db: Database, workspaceId: string, sessionId: string) {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.agentRunStates)
      .where(
        and(
          eq(schema.agentRunStates.workspaceId, workspaceId),
          eq(schema.agentRunStates.sessionId, sessionId),
        ),
      )
      .orderBy(desc(schema.agentRunStates.createdAt), desc(schema.agentRunStates.stateVersion))
      .limit(1);
    return row ?? null;
  });
}
