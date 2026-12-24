import { canonicalizePersistedHistoryItem } from "@opengeni/codex";
import {
  MODEL_ATTACHMENT_CONVERTED_IMAGE_FORMATS,
  MODEL_ATTACHMENT_CONVERTED_IMAGE_FORMATS_FIELD,
  MODEL_ATTACHMENT_IMAGE_MAX_DIMENSION,
  MODEL_ATTACHMENT_IMAGE_MAX_DIMENSION_FIELD,
  MODEL_ATTACHMENT_REFS_FIELD,
  MODEL_TIMELINE_ANNOTATIONS_FIELD,
  type ResourceRef,
  type SessionGoalSnapshot,
  type TimelineAnnotation,
  TimelineAnnotations,
  renderUserMessageContentForModel,
} from "@opengeni/contracts";
import { and, desc, eq, gt, inArray, lt, ne, or, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import * as schema from "../schema";
import type { ActiveSessionHistoryFootprint } from "../active-session-history";
import { type Database, retryRlsPersistence, withWorkspaceRls, readInWorkspace } from "../database";
import { jsonbNodeCountSql, jsonbPropertyCountSql } from "../jsonb-shape-counts";
import { fromPostgresLosslessJson, withLosslessContentWriteVersion } from "../lossless-json";
import {
  type TurnAttemptEventFenceResult,
  lockTurnAttemptWriteFenceTx,
} from "../session-attempt-fence";
import { type LaterAnswers, sent } from "../sent-together";
import { liveSessionHistoryItem } from "../session-history-live";
import { stopHoldSequenceTx } from "../session-input-hold";
import {
  type SessionRealtimeContinuityEntry,
  listSessionRealtimeContinuityEntriesInTransaction,
} from "../session-realtime-context";
import {
  assertPendingToolCallCheckpointScope,
  clearDurablePendingSessionToolCallsInTransaction,
  sendDurablePendingSessionToolCallReads,
} from "./pending-tool-calls";

/** Build the canonical user row with stable attachment refs, never inline bytes. */
export function durableUserHistoryItem(
  prompt: string,
  resources: readonly ResourceRef[],
  annotations: readonly TimelineAnnotation[] = [],
  modelContext?: string | null,
  goalSnapshot?: SessionGoalSnapshot,
  sentAt?: Date | null,
  sender?: string | null,
  timeZone?: string | null,
): Record<string, unknown> {
  const attachmentRefs = resources.filter(
    (resource): resource is Extract<ResourceRef, { kind: "file" }> => resource.kind === "file",
  );
  return {
    type: "message",
    role: "user",
    content: renderUserMessageContentForModel(
      prompt,
      annotations,
      modelContext,
      goalSnapshot,
      sentAt,
      sender,
      timeZone,
    ),
    ...(attachmentRefs.length > 0
      ? {
          [MODEL_ATTACHMENT_REFS_FIELD]: attachmentRefs,
          [MODEL_ATTACHMENT_IMAGE_MAX_DIMENSION_FIELD]: MODEL_ATTACHMENT_IMAGE_MAX_DIMENSION,
          [MODEL_ATTACHMENT_CONVERTED_IMAGE_FORMATS_FIELD]: [
            ...MODEL_ATTACHMENT_CONVERTED_IMAGE_FORMATS,
          ],
        }
      : {}),
    ...(annotations.length > 0
      ? {
          [MODEL_TIMELINE_ANNOTATIONS_FIELD]: TimelineAnnotations.parse(annotations),
        }
      : {}),
  };
}

/**
 * Append conversation items (verbatim SDK AgentInputItems) to the session's
 * history. Idempotent on (workspace, session, position): concurrent or
 * repeated writers (streaming writes + turn-end reconciliation) converge
 * instead of duplicating.
 */
export async function appendSessionHistoryItems(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    modelToolOutputTruncationTokens?: number;
    items: Array<{ position: number; item: Record<string, unknown> }>;
    /** Tool outputs already have durable timeline events; retire their receipts with history. */
    completedToolCallIds?: string[];
    /**
     * Receives the stored footprint of the rows this call inserted, measured by
     * PostgreSQL in the same statement, once the append has committed.
     */
    onAppendedFootprint?: (delta: ActiveSessionHistoryFootprint) => void;
  },
): Promise<boolean> {
  if (input.items.length === 0 && !input.completedToolCallIds?.length) {
    return true;
  }
  let appendedFootprint: ActiveSessionHistoryFootprint | null = null;
  // One idempotent transaction: a deadlock/serialization victim rolled back
  // entirely, so it retries as a unit; it contains no external effect.
  const appended = await retryRlsPersistence(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    { stage: "session_history_append", correlationId: input.expectedAttemptId },
    async (tx) => {
      appendedFootprint = null;
      const allowed = await lockTurnAttemptWriteFenceTx(tx, {
        rowProjection: "event",
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        executionGeneration: input.expectedExecutionGeneration,
        attemptId: input.expectedAttemptId,
      });
      if (!allowed.allowed) return false;
      appendedFootprint = await appendSessionHistoryItemsInTransaction(tx, input, allowed);
      return true;
    },
  );
  // Assigned inside the retried transaction callback; the last attempt wins.
  const delta = appendedFootprint as ActiveSessionHistoryFootprint | null;
  if (appended && delta) input.onAppendedFootprint?.(delta);
  return appended;
}

/** Append under an existing exact-attempt fence; acknowledge the footprint only after commit. */
export async function appendSessionHistoryItemsInTransaction(
  tx: Database,
  input: Omit<Parameters<typeof appendSessionHistoryItems>[1], "onAppendedFootprint">,
  allowed: Extract<TurnAttemptEventFenceResult, { allowed: true }>,
  /** Without it, every answer is read before this returns. */
  later?: LaterAnswers,
): Promise<ActiveSessionHistoryFootprint> {
  assertPendingToolCallCheckpointScope(
    {
      ...input,
      executionGeneration: input.expectedExecutionGeneration,
      attemptId: input.expectedAttemptId,
    },
    allowed,
  );
  const inserting =
    input.items.length === 0
      ? undefined
      : sent(
          tx
            .insert(schema.sessionHistoryItems)
            .values(
              withLosslessContentWriteVersion(
                input.items.map((entry) => ({
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  turnId: input.turnId,
                  position: entry.position,
                  // This is the canonical model-memory boundary. The pending-call
                  // ledger and audit event may retain their separate raw/preview
                  // forms, but conversation truth is always the bounded Codex form
                  // without Responses output-only fields such as `status`.
                  item: canonicalizePersistedHistoryItem(
                    entry.item,
                    input.modelToolOutputTruncationTokens,
                  ),
                })),
                "item",
                "itemCodecVersion",
              ),
            )
            .onConflictDoNothing({
              target: [
                schema.sessionHistoryItems.workspaceId,
                schema.sessionHistoryItems.sessionId,
                schema.sessionHistoryItems.position,
              ],
            })
            .returning({
              position: schema.sessionHistoryItems.position,
              turnId: schema.sessionHistoryItems.turnId,
              item: schema.sessionHistoryItems.item,
              itemCodecVersion: schema.sessionHistoryItems.itemCodecVersion,
              // Measured exactly as the active-history guard measures:
              // bytes of the ordered JSON text, shape of the jsonb projection
              // the insert trigger maintains.
              jsonBytes: sql<string>`octet_length(${schema.sessionHistoryItems.item}::text)`,
              jsonNodes: jsonbNodeCountSql(sql`session_history_items.item`),
              jsonProperties: jsonbPropertyCountSql(sql`session_history_items.item`),
            }),
        );
  const completed = input.completedToolCallIds?.length
    ? {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        executionGeneration: input.expectedExecutionGeneration,
        attemptId: input.expectedAttemptId,
        callIds: input.completedToolCallIds,
      }
    : undefined;
  // Sent behind the insert, so they see its rows.
  const completedReads = completed && sendDurablePendingSessionToolCallReads(tx, completed);
  const inserted = (await inserting) ?? [];
  // Rows skipped by ON CONFLICT were already stored, so only fresh inserts
  // add to the active footprint.
  const appendedFootprint = inserted.reduce<ActiveSessionHistoryFootprint>(
    (total, row) => ({
      jsonBytes: total.jsonBytes + Number(row.jsonBytes) + 1,
      rows: total.rows + 1,
      jsonNodes: total.jsonNodes + Number(row.jsonNodes),
      jsonProperties: total.jsonProperties + Number(row.jsonProperties),
    }),
    { jsonBytes: 0, rows: 0, jsonNodes: 0, jsonProperties: 0 },
  );
  const saved = inserted.map(({ position, turnId, item, itemCodecVersion }) => ({
    position,
    turnId,
    item,
    itemCodecVersion,
  }));
  // A position conflict is idempotent only when the exact conversation
  // item is already there. Never acknowledge a different item as saved.
  // Fresh inserts already return their durable representation. Re-reading
  // numeric positions under RLS can scan the session's history while we
  // hold its write fence, so only fetch rows skipped by ON CONFLICT.
  const insertedPositions = new Set(saved.map((row) => row.position));
  const conflictingPositions = input.items
    .map((entry) => entry.position)
    .filter((position) => !insertedPositions.has(position));
  if (conflictingPositions.length > 0)
    saved.push(
      ...(await tx
        .select({
          position: schema.sessionHistoryItems.position,
          turnId: schema.sessionHistoryItems.turnId,
          item: schema.sessionHistoryItems.item,
          itemCodecVersion: schema.sessionHistoryItems.itemCodecVersion,
        })
        .from(schema.sessionHistoryItems)
        .where(
          and(
            eq(schema.sessionHistoryItems.workspaceId, input.workspaceId),
            eq(schema.sessionHistoryItems.sessionId, input.sessionId),
            inArray(schema.sessionHistoryItems.position, conflictingPositions),
          ),
        )),
    );
  const byPosition = new Map(saved.map((row) => [row.position, row]));
  for (const entry of input.items) {
    const row = byPosition.get(entry.position);
    if (
      !row ||
      row.turnId !== input.turnId ||
      !isDeepStrictEqual(
        fromPostgresLosslessJson(row.item, row.itemCodecVersion),
        canonicalizePersistedHistoryItem(entry.item, input.modelToolOutputTruncationTokens),
      )
    ) {
      throw new Error(`Conversation history persistence conflict at position ${entry.position}`);
    }
  }
  if (completed) {
    await clearDurablePendingSessionToolCallsInTransaction(
      tx,
      completed,
      allowed,
      completedReads,
      later,
    );
  }
  return appendedFootprint;
}

export async function getSessionHistoryItems(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<Array<{ position: number; item: Record<string, unknown> }>> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        position: schema.sessionHistoryItems.position,
        item: schema.sessionHistoryItems.item,
        itemCodecVersion: schema.sessionHistoryItems.itemCodecVersion,
      })
      .from(schema.sessionHistoryItems)
      .where(
        and(
          eq(schema.sessionHistoryItems.workspaceId, workspaceId),
          eq(schema.sessionHistoryItems.sessionId, sessionId),
        ),
      )
      .orderBy(schema.sessionHistoryItems.position);
    return rows.map(({ itemCodecVersion, ...row }) => ({
      ...row,
      item: fromPostgresLosslessJson(row.item, itemCodecVersion),
    }));
  });
}

/**
 * The LIVE conversation-truth read path: only active rows, position-ordered.
 * After a client-side context compaction this returns [retained user messages,
 * active summary]; with no compaction yet it equals
 * getSessionHistoryItems. The model-facing read path uses this so superseded
 * (summarized-away) prefix rows are excluded while the full transcript stays in
 * the table as an audit trail.
 */
export async function getActiveSessionHistoryItems(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<
  Array<{
    id: string;
    position: number;
    item: Record<string, unknown>;
    providerArtifactInvalidatedAt: Date | null;
  }>
> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        id: schema.sessionHistoryItems.id,
        position: schema.sessionHistoryItems.position,
        item: schema.sessionHistoryItems.item,
        itemCodecVersion: schema.sessionHistoryItems.itemCodecVersion,
        providerArtifactInvalidatedAt: schema.sessionHistoryItems.providerArtifactInvalidatedAt,
      })
      .from(schema.sessionHistoryItems)
      .where(
        and(
          eq(schema.sessionHistoryItems.workspaceId, workspaceId),
          eq(schema.sessionHistoryItems.sessionId, sessionId),
          liveSessionHistoryItem(),
        ),
      )
      .orderBy(schema.sessionHistoryItems.position);
    return rows.map(({ itemCodecVersion, ...row }) => ({
      ...row,
      item: fromPostgresLosslessJson(row.item, itemCodecVersion),
    }));
  });
}

/** Bounded finalized voice turns used only to resume a later realtime call. */
export async function getSessionRealtimeContinuityEntries(
  db: Database,
  workspaceId: string,
  sessionId: string,
  maximumEntries = 20,
): Promise<SessionRealtimeContinuityEntry[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [session] = await scopedDb
      .select({ accountId: schema.sessions.accountId })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    if (!session) return [];
    return await listSessionRealtimeContinuityEntriesInTransaction(scopedDb, {
      accountId: session.accountId,
      workspaceId,
      sessionId,
      maximumEntries,
    });
  });
}

/**
 * The session's own agent text a realtime voice speaks for: the agent
 * identity frozen in its agent configuration and the session instructions.
 * Null when the session does not exist.
 */
export async function getSessionRealtimeAgentText(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<{ identity: string | null; instructions: string | null } | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [session] = await scopedDb
      .select({
        instructions: schema.sessions.instructions,
        agentConfig: schema.sessions.agentConfig,
      })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    if (!session) return null;
    const identity = (session.agentConfig as { identity?: unknown } | null)?.identity;
    return {
      identity: typeof identity === "string" ? identity : null,
      instructions: session.instructions ?? null,
    };
  });
}

/**
 * Whether the person stopped the session's work and nothing has started since:
 * the request the history ends with was stopped, not merely left unanswered.
 * The same stop hold that keeps machine input from resuming the work.
 */
export async function isSessionStoppedSinceLastTurn(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  return await withWorkspaceRls(
    db,
    workspaceId,
    async (scopedDb) => (await stopHoldSequenceTx(scopedDb, workspaceId, sessionId)) !== null,
  );
}

/**
 * Count of ACTIVE (live, model-facing) history rows for a session. This is the
 * length of the history the next turn is seeded from — the dual-write slice
 * index — which after a compaction is far smaller than the total persisted-row
 * count (countSessionHistoryItems still includes the superseded prefix).
 */
export async function countActiveSessionHistoryItems(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<number> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        count: sql<number>`count(*)`,
      })
      .from(schema.sessionHistoryItems)
      .where(
        and(
          eq(schema.sessionHistoryItems.workspaceId, workspaceId),
          eq(schema.sessionHistoryItems.sessionId, sessionId),
          liveSessionHistoryItem(),
        ),
      );
    return Number(row?.count ?? 0);
  });
}

/**
 * The next free WHOLE-NUMBER history position for a session: one past the
 * largest existing position (active or superseded), floored so the synthetic
 * summary's fractional half-step never shifts the count. The dual-write
 * watermark uses this to append new rows at fresh absolute positions, decoupled
 * from the in-memory history length (which, after a compaction, is far shorter
 * than the total persisted-row count and so cannot serve as the next position).
 */
export async function nextSessionHistoryPosition(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<number> {
  return await readInWorkspace(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        maxPosition: sql<number | null>`max(${schema.sessionHistoryItems.position})`,
      })
      .from(schema.sessionHistoryItems)
      .where(
        and(
          eq(schema.sessionHistoryItems.workspaceId, workspaceId),
          eq(schema.sessionHistoryItems.sessionId, sessionId),
        ),
      );
    const max = row?.maxPosition;
    return max === null || max === undefined ? 0 : Math.floor(Number(max)) + 1;
  });
}

/**
 * The newest history items one turn recorded, oldest first: at most `limit`,
 * of the given item `types` when set. Reads the turn's tail by position, so it
 * stays cheap however long the session is.
 */
export async function getSessionTurnHistoryTail(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    limit: number;
    types?: readonly string[];
  },
): Promise<Array<Record<string, unknown>>> {
  return (await getSessionTurnHistoryPage(db, input)).map((row) => row.item);
}

/**
 * Like `getSessionTurnHistoryTail`, with each item's position, and only items
 * before `beforePosition` when set: page backwards through a turn's items by
 * passing the oldest position of the previous page.
 */
export async function getSessionTurnHistoryPage(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    limit: number;
    types?: readonly string[];
    beforePosition?: number;
  },
): Promise<Array<{ position: number; item: Record<string, unknown> }>> {
  return await readInWorkspace(db, input.workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        position: schema.sessionHistoryItems.position,
        item: schema.sessionHistoryItems.item,
        itemCodecVersion: schema.sessionHistoryItems.itemCodecVersion,
      })
      .from(schema.sessionHistoryItems)
      .where(
        and(
          eq(schema.sessionHistoryItems.workspaceId, input.workspaceId),
          eq(schema.sessionHistoryItems.sessionId, input.sessionId),
          eq(schema.sessionHistoryItems.turnId, input.turnId),
          ...(input.beforePosition === undefined
            ? []
            : [lt(schema.sessionHistoryItems.position, input.beforePosition)]),
          ...(input.types
            ? [
                or(
                  ...input.types.map(
                    (type) => sql`${schema.sessionHistoryItems.item}->>'type' = ${type}`,
                  ),
                ),
              ]
            : []),
        ),
      )
      .orderBy(desc(schema.sessionHistoryItems.position))
      .limit(Math.max(0, Math.floor(input.limit)));
    return rows.reverse().map((row) => ({
      position: Number(row.position),
      item: fromPostgresLosslessJson(row.item, row.itemCodecVersion) as Record<string, unknown>,
    }));
  });
}

/**
 * How many of the session's newest finished turns other than `excludeTurnId`,
 * in a row, sent an agent message whose `messageId` starts with
 * `messageIdPrefix` and a colon. Reads at most `limit` turns, through the
 * session_events (workspace, turn, type) index.
 */
export async function countLatestTurnsWithMessagePrefix(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    excludeTurnId: string;
    messageIdPrefix: string;
    limit: number;
    /**
     * Count only turns that finished after the session's goal was last set or
     * resumed, so turns from before the current goal (or before a person
     * resumed it) never count toward pausing it.
     */
    sinceGoalActivated?: boolean;
  },
): Promise<number> {
  const limit = Math.max(0, Math.floor(input.limit));
  if (limit === 0) return 0;
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    let finishedAfter: Date | null = null;
    if (input.sinceGoalActivated) {
      const [activation] = await scopedDb
        .select({ createdAt: schema.sessionEvents.createdAt })
        .from(schema.sessionEvents)
        .where(
          and(
            eq(schema.sessionEvents.workspaceId, input.workspaceId),
            eq(schema.sessionEvents.sessionId, input.sessionId),
            inArray(schema.sessionEvents.type, ["goal.set", "goal.resumed"]),
          ),
        )
        .orderBy(desc(schema.sessionEvents.sequence))
        .limit(1);
      // A goal with no activation on record (older rows): count every turn.
      finishedAfter = activation?.createdAt ?? null;
    }
    const turns = await scopedDb
      .select({ id: schema.sessionTurns.id })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, input.workspaceId),
          eq(schema.sessionTurns.sessionId, input.sessionId),
          ne(schema.sessionTurns.id, input.excludeTurnId),
          sql`${schema.sessionTurns.finishedAt} is not null`,
          ...(finishedAfter === null ? [] : [gt(schema.sessionTurns.finishedAt, finishedAfter)]),
        ),
      )
      .orderBy(
        desc(schema.sessionTurns.finishedAt),
        desc(schema.sessionTurns.position),
        desc(schema.sessionTurns.createdAt),
      )
      .limit(limit);
    if (turns.length === 0) return 0;
    const matched = await scopedDb
      .selectDistinct({ turnId: schema.sessionEvents.turnId })
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, input.workspaceId),
          inArray(
            schema.sessionEvents.turnId,
            turns.map((turn) => turn.id),
          ),
          eq(schema.sessionEvents.type, "agent.message.completed"),
          sql`starts_with(${schema.sessionEvents.payload} ->> 'messageId', ${`${input.messageIdPrefix}:`})`,
        ),
      );
    const ids = new Set(matched.map((row) => row.turnId));
    let count = 0;
    for (const turn of turns) {
      if (!ids.has(turn.id)) break;
      count += 1;
    }
    return count;
  });
}

export async function countSessionHistoryItems(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<number> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        count: sql<number>`count(*)`,
      })
      .from(schema.sessionHistoryItems)
      .where(
        and(
          eq(schema.sessionHistoryItems.workspaceId, workspaceId),
          eq(schema.sessionHistoryItems.sessionId, sessionId),
        ),
      );
    return Number(row?.count ?? 0);
  });
}
