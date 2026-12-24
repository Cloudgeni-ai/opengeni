import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSessionActivityRls } from "../database";
import {
  type TurnAttemptEventFenceResult,
  lockTurnAttemptWriteFenceTx,
} from "../session-attempt-fence";
import { type LaterAnswers, sent } from "../sent-together";

/** Persist socket refusal before HTTP dispatch, under the current attempt fence.
 * Every recovery path and worker replacement then inherits the same turn policy. */
export async function markSessionTurnModelTransportHttpOnly(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    executionGeneration: number;
    attemptId: string;
  },
): Promise<boolean> {
  return await withWorkspaceSessionActivityRls(db, input.workspaceId, async (scopedDb) =>
    scopedDb.transaction(async (tx) => {
      const fence = await lockTurnAttemptWriteFenceTx(tx, { ...input, rowProjection: "event" });
      if (!fence.allowed) return false;
      await tx
        .update(schema.sessionTurns)
        .set({
          metadata: sql`${schema.sessionTurns.metadata} || '{"persistentModelTransportHttpOnly":true}'::jsonb`,
        })
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, input.workspaceId),
            eq(schema.sessionTurns.id, input.turnId),
          ),
        );
      return true;
    }),
  );
}

/**
 * Replace the input-token count for the most recent authoritative terminal
 * response. Null means that response supplied no usable final-call count, so
 * the next turn must not reuse an older response's value for compaction.
 */
export async function setSessionLastInputTokensForTurnAttempt(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    lastInputTokens: number | null;
  },
): Promise<boolean> {
  return await withWorkspaceSessionActivityRls(db, input.workspaceId, async (scopedDb) => {
    return await scopedDb.transaction(async (tx) => {
      const fence = await lockTurnAttemptWriteFenceTx(tx, {
        rowProjection: "event",
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        executionGeneration: input.expectedExecutionGeneration,
        attemptId: input.expectedAttemptId,
      });
      if (!fence.allowed) return false;
      await setSessionLastInputTokensInTransaction(tx, fence, input.lastInputTokens);
      return true;
    });
  });
}

/**
 * The caller owns the exact session/turn/attempt locks through commit. The
 * count is not activity: the response's own events stamp that. Leaving
 * `updated_at` alone keeps every index of this wide row untouched.
 */
export async function setSessionLastInputTokensInTransaction(
  tx: Database,
  fence: Extract<TurnAttemptEventFenceResult, { allowed: true }>,
  lastInputTokens: number | null,
  /** Without it, the answer is read before this returns. */
  later?: LaterAnswers,
): Promise<void> {
  const setting = sent(
    tx
      .update(schema.sessions)
      .set({ lastInputTokens })
      .where(
        and(
          eq(schema.sessions.workspaceId, fence.workspace.id),
          eq(schema.sessions.id, fence.session.id),
        ),
      ),
  );
  if (later) later.unchecked(setting);
  else await setting;
}
