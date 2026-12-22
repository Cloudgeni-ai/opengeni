import {
  TimelineAnnotations,
  messageTimeZoneFromTurnMetadata,
  type ResourceRef,
  type SessionGoalSnapshot,
} from "@opengeni/contracts";
import { omitOutputOnlyHistoryItemFields } from "@opengeni/codex";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "../database";
import { fromPostgresLosslessText, withLosslessContentWriteVersion } from "../lossless-json";
import { WAITED_FOR_MACHINE_OWNER_MODEL_CONTEXT } from "../machine-owner-wait";
import * as schema from "../schema";
import { VISIBILITY_WORK_CANCEL_REASON } from "../session-visibility-work";
import { humanTurnSenderLabel } from "../turn-initiator";
import { goalSnapshotForAcceptedTurnInTransaction } from "./goal-snapshots";
import { durableUserHistoryItem } from "./history";
import type { SessionEventInsertWithPayload } from "./row-types";
import type { QueuedSessionClaim } from "./system-update-batches";

type Turn = typeof schema.sessionTurns.$inferSelect;
type Session = typeof schema.sessions.$inferSelect;

type PromptHistory = {
  turn: Turn;
  modelContext: string | null;
  goalSnapshot: SessionGoalSnapshot | undefined;
};

/**
 * How the claimed turn reads messages given before it that never run
 * themselves. One that waited for the machine's owner is marked as such; a
 * refused Steer reads like any older Steer.
 */
export async function earlierPromptHistory(
  tx: Database,
  before: QueuedSessionClaim["before"],
): Promise<PromptHistory[]> {
  const entries: PromptHistory[] = [];
  for (const { turn, waitedForMachineOwner } of before) {
    if (waitedForMachineOwner) {
      entries.push({
        turn,
        modelContext: [WAITED_FOR_MACHINE_OWNER_MODEL_CONTEXT, turn.modelContext?.trim()]
          .filter(Boolean)
          .join("\n\n"),
        goalSnapshot: undefined,
      });
      continue;
    }
    entries.push({
      turn,
      modelContext: turn.modelContext,
      goalSnapshot: await goalSnapshotForAcceptedTurnInTransaction(tx, turn),
    });
  }
  return entries;
}

/** Appends these messages to the session's history, in this order. */
export async function insertPromptHistory(
  tx: Database,
  session: Session,
  entries: PromptHistory[],
): Promise<void> {
  if (entries.length === 0) return;
  const [{ historyPosition } = { historyPosition: 0 }] = await tx
    .select({
      historyPosition: sql<number>`coalesce(max(${schema.sessionHistoryItems.position}), -1) + 1`,
    })
    .from(schema.sessionHistoryItems)
    .where(
      and(
        eq(schema.sessionHistoryItems.workspaceId, session.workspaceId),
        eq(schema.sessionHistoryItems.sessionId, session.id),
      ),
    );
  await tx.insert(schema.sessionHistoryItems).values(
    entries.map(({ turn, modelContext, goalSnapshot }, index) =>
      withLosslessContentWriteVersion(
        {
          accountId: session.accountId,
          workspaceId: session.workspaceId,
          sessionId: session.id,
          turnId: turn.id,
          position: Number(historyPosition) + index,
          // Distinguish new attachment rows from the pre-pin history a
          // rolling upgrade has to replay once, without these new rows.
          pastedTextProjection:
            Array.isArray(turn.resources) && turn.resources.length > 0 ? {} : null,
          item: omitOutputOnlyHistoryItemFields(
            durableUserHistoryItem(
              fromPostgresLosslessText(turn.prompt, turn.promptCodecVersion),
              Array.isArray(turn.resources) ? (turn.resources as ResourceRef[]) : [],
              TimelineAnnotations.parse(turn.annotations),
              modelContext,
              goalSnapshot,
              // Acceptance time, not claim time: a queued message keeps the
              // moment the user sent it.
              turn.createdAt,
              humanTurnSenderLabel(turn),
              // The sender's zone frozen in the turn at acceptance.
              messageTimeZoneFromTurnMetadata(turn.metadata),
            ),
          ),
        },
        "item",
        "itemCodecVersion",
      ),
    ),
  );
}

/**
 * Ends the queued messages the claimed turn leaves nothing to run for: the
 * ones it reads are superseded by it, and the ones whose sender lost access are
 * cancelled as a Stop cancels a waiting message it cannot give back. Returns
 * their events; the caller inserts them and advances the queue version.
 */
export async function retireEarlierMessages(
  tx: Database,
  session: Session,
  input: {
    read: Turn[];
    withdrawn: Turn[];
    targetTurnId: string;
    firstSequence: number;
    now: Date;
  },
): Promise<SessionEventInsertWithPayload[]> {
  const end = async (turns: Turn[], set: Partial<typeof schema.sessionTurns.$inferInsert>) => {
    if (turns.length === 0) return;
    await tx
      .update(schema.sessionTurns)
      .set({
        ...set,
        version: sql`${schema.sessionTurns.version} + 1`,
        finishedAt: input.now,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, session.workspaceId),
          inArray(
            schema.sessionTurns.id,
            turns.map((turn) => turn.id),
          ),
        ),
      );
  };
  await end(input.read, { status: "superseded" });
  await end(input.withdrawn, {
    status: "cancelled",
    cancelledBy: `system:${VISIBILITY_WORK_CANCEL_REASON}`,
    cancelReason: VISIBILITY_WORK_CANCEL_REASON,
  });
  const event = (turn: Turn, index: number) => ({
    accountId: session.accountId,
    workspaceId: session.workspaceId,
    sessionId: session.id,
    turnId: turn.id,
    sequence: input.firstSequence + index,
    occurredAt: input.now,
  });
  return [
    ...input.read.map((turn, index) => ({
      ...event(turn, index),
      type: "turn.superseded" as const,
      payload: { reason: "steer", targetTurnId: input.targetTurnId, beforeAttempt: true },
    })),
    ...input.withdrawn.map((turn, index) => ({
      ...event(turn, input.read.length + index),
      type: "session.queue.changed" as const,
      payload: {
        operation: "delete",
        queueVersion: session.queueVersion + 1,
        turnId: turn.id,
        reason: VISIBILITY_WORK_CANCEL_REASON,
      },
    })),
  ];
}
