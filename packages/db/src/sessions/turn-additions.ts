import { omitOutputOnlyHistoryItemFields } from "@opengeni/codex";
import { TimelineAnnotations, messageTimeZoneFromTurnMetadata } from "@opengeni/contracts";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  readStartingWith,
  retryRlsPersistence,
  withSessionActivityRlsContext,
} from "../database";
import { fromPostgresLosslessText, withLosslessContentWriteVersion } from "../lossless-json";
import { lockTurnAttemptWriteFenceTx } from "../session-attempt-fence";
import {
  TURN_ADDITION_DELIVERY,
  TURN_ADDITION_MODEL_CONTEXT,
  markedTurnAdditionQuery,
  pendingTurnAdditions,
} from "../turn-additions";
import { humanTurnSenderLabel } from "../turn-initiator";
import { durableUserHistoryItem } from "./history";
import type { SessionEventInsertWithPayload } from "./row-types";
import {
  pendingInterruptingRunUpdateId,
  pendingSteerExists,
  steersInChatQuery,
  waitingSteer,
} from "./pending-steer";

/**
 * Whether a Steer is waiting for this session's running turn: a queued prompt
 * marked `delivery: "steer"` (human, API, or a queue row an agent steered) or
 * a pending Agent Steer instruction, given after the running turn's own
 * message, or a pending automation run: of the automation whose run the turn
 * is, when its overlap is `steer`, or one that interrupts the chat whoever
 * started the turn (`steersAnyTurn`). Steer admission leaves a live attempt running, and the worker
 * reads this before each model request: a pending Steer is delivered at that
 * model-step boundary by settling the running turn `superseded` (reason
 * `steer`, `atModelStep`), after the completed step's tool calls and results
 * are recorded, so nothing in flight is cut off. The Steer then runs next on
 * the same history.
 *
 * This unlocked read only decides whether that settlement is worth trying. An
 * automation run that may interrupt the turn is checked once more on its own,
 * with the locks its claim takes: a run the claim would refuse must not cut a
 * response short.
 * The settlement's `requirePendingSteer` precondition re-checks the same
 * predicate under the session lock, so a Steer withdrawn in between leaves
 * the turn running.
 */
export async function hasPendingSteerForTurn(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<boolean> {
  const { workspaceId, sessionId, turnId } = input;
  const scope = { accountId: input.accountId, workspaceId };
  const waiting = await readStartingWith(
    db,
    scope,
    (scopedDb) => steersInChatQuery(scopedDb, workspaceId, sessionId, turnId),
    async (scopedDb, asked) => await waitingSteer(scopedDb, workspaceId, sessionId, turnId, asked),
    "session-read",
  );
  if (waiting !== "interrupting_run") return waiting !== null;
  return await withSessionActivityRlsContext(
    db,
    scope,
    async (scopedDb) =>
      (await pendingInterruptingRunUpdateId(scopedDb, workspaceId, sessionId, turnId)) !== null,
  );
}

/**
 * Whether a message sent with `add_or_send` waits for this running turn's
 * next model step (`turn-additions.ts`). Separate from the Steer read: a
 * pending addition never cuts a model request short or replaces the turn.
 * This unlocked read uses the same predicate as `absorbPendingTurnAdditions`,
 * so a turn that finds one can take it in.
 */
export async function hasPendingTurnAdditionForTurn(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<boolean> {
  return await readStartingWith(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    (scopedDb) => markedTurnAdditionQuery(scopedDb, input),
    async (scopedDb, marked) =>
      marked.length > 0 && (await pendingTurnAdditions(scopedDb, input)).length > 0,
    "session-read",
  );
}

/**
 * Take the messages waiting to be added to this running turn into its
 * history, at a model-step boundary, under the exact attempt's write fence.
 * Each message is appended after everything the turn already recorded (so
 * the cached prompt prefix is unchanged) with `TURN_ADDITION_MODEL_CONTEXT`,
 * and its own queued turn ends `superseded` with `targetTurnId` naming this
 * turn: the same history rows and receipt a message merged into a turn at
 * claim gets. The running turn is not touched. Returns how many were taken
 * (0 when none waits any more or the attempt lost its fence) and the ids of
 * the events written, for the caller to publish after the commit.
 */
export async function absorbPendingTurnAdditions(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    executionGeneration: number;
    attemptId: string;
  },
): Promise<{ absorbed: number; fenced: boolean; eventIds: string[] }> {
  return await retryRlsPersistence(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    { stage: "turn_addition_absorb", correlationId: input.attemptId },
    async (tx) => {
      const allowed = await lockTurnAttemptWriteFenceTx(tx, {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        executionGeneration: input.executionGeneration,
        attemptId: input.attemptId,
      });
      if (!allowed.allowed) return { absorbed: 0, fenced: true, eventIds: [] };
      if (allowed.turn.status !== "running") return { absorbed: 0, fenced: false, eventIds: [] };
      const session = allowed.session;
      const carriers = await pendingTurnAdditions(tx, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        lock: true,
      });
      if (carriers.length === 0) return { absorbed: 0, fenced: false, eventIds: [] };
      const [historyEnd] = await tx
        .select({
          maxPosition: sql<number | null>`max(${schema.sessionHistoryItems.position})`,
        })
        .from(schema.sessionHistoryItems)
        .where(
          and(
            eq(schema.sessionHistoryItems.workspaceId, input.workspaceId),
            eq(schema.sessionHistoryItems.sessionId, input.sessionId),
          ),
        );
      const firstPosition =
        historyEnd?.maxPosition === null || historyEnd?.maxPosition === undefined
          ? 0
          : Math.floor(Number(historyEnd.maxPosition)) + 1;
      const now = new Date();
      await tx.insert(schema.sessionHistoryItems).values(
        carriers.map((carrier, index) =>
          withLosslessContentWriteVersion(
            {
              accountId: session.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              // The message's own turn owns its row, as for a message merged
              // at claim, so forking at that message keeps working.
              turnId: carrier.id,
              position: firstPosition + index,
              item: omitOutputOnlyHistoryItemFields(
                durableUserHistoryItem(
                  fromPostgresLosslessText(carrier.prompt, carrier.promptCodecVersion),
                  [],
                  TimelineAnnotations.parse(carrier.annotations),
                  [TURN_ADDITION_MODEL_CONTEXT, carrier.modelContext?.trim()]
                    .filter(Boolean)
                    .join("\n\n"),
                  // The running turn already carries the goal; repeating it
                  // per message would only add tokens.
                  undefined,
                  // Acceptance time: the message keeps the moment it was sent.
                  carrier.createdAt,
                  humanTurnSenderLabel(carrier),
                  messageTimeZoneFromTurnMetadata(carrier.metadata),
                ),
              ),
            },
            "item",
            "itemCodecVersion",
          ),
        ),
      );
      await tx
        .update(schema.sessionTurns)
        .set({
          status: "superseded",
          version: sql`${schema.sessionTurns.version} + 1`,
          finishedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, input.workspaceId),
            eq(schema.sessionTurns.sessionId, input.sessionId),
            inArray(
              schema.sessionTurns.id,
              carriers.map((carrier) => carrier.id),
            ),
          ),
        );
      // The receipt of a message merged into another turn before it started
      // (as at claim), so existing readers already show it in place.
      const events: SessionEventInsertWithPayload[] = carriers.map((carrier, index) => ({
        accountId: session.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: carrier.id,
        sequence: session.lastSequence + index + 1,
        type: "turn.superseded",
        payload: {
          reason: "steer",
          targetTurnId: input.turnId,
          beforeAttempt: true,
          delivery: TURN_ADDITION_DELIVERY,
        },
        occurredAt: now,
      }));
      const inserted = await tx
        .insert(schema.sessionEvents)
        .values(withLosslessContentWriteVersion(events, "payload", "payloadCodecVersion"))
        .returning({ id: schema.sessionEvents.id });
      await tx
        .update(schema.sessions)
        .set({
          queueVersion: session.queueVersion + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.sessions.workspaceId, input.workspaceId),
            eq(schema.sessions.id, input.sessionId),
          ),
        );
      return {
        absorbed: carriers.length,
        fenced: false,
        eventIds: inserted.map((row) => row.id),
      };
    },
  );
}

/**
 * Read the durable handoff condition immediately after one exact compaction
 * landmark settles. Steer admission deliberately leaves the active attempt
 * unfenced while its latest compaction event is `started`; the worker calls
 * this at the first safe boundary after `compacted`/`skipped` and supersedes
 * the ordinary turn before another model request can begin.
 *
 * The later terminal settlement remains the authority fence. This read only
 * decides whether that settlement is needed, so a concurrent Pause/Cancel or a
 * Steer admitted after the landmark can still win and make the caller stale.
 */
export async function hasPendingSteerAfterContextCompaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    executionGeneration: number;
    attemptId: string;
  },
): Promise<boolean> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [ownership] = await scopedDb
        .select({
          sessionActiveTurnId: schema.sessions.activeTurnId,
          turnStatus: schema.sessionTurns.status,
          turnSource: schema.sessionTurns.source,
          turnGeneration: schema.sessionTurns.executionGeneration,
          turnActiveAttemptId: schema.sessionTurns.activeAttemptId,
          attemptState: schema.sessionTurnAttempts.state,
          attemptGeneration: schema.sessionTurnAttempts.executionGeneration,
        })
        .from(schema.sessions)
        .innerJoin(
          schema.sessionTurns,
          and(
            eq(schema.sessionTurns.workspaceId, schema.sessions.workspaceId),
            eq(schema.sessionTurns.sessionId, schema.sessions.id),
            eq(schema.sessionTurns.id, input.turnId),
          ),
        )
        .innerJoin(
          schema.sessionTurnAttempts,
          and(
            eq(schema.sessionTurnAttempts.workspaceId, schema.sessionTurns.workspaceId),
            eq(schema.sessionTurnAttempts.turnId, schema.sessionTurns.id),
            eq(schema.sessionTurnAttempts.id, input.attemptId),
          ),
        )
        .where(
          and(
            eq(schema.sessions.accountId, input.accountId),
            eq(schema.sessions.workspaceId, input.workspaceId),
            eq(schema.sessions.id, input.sessionId),
          ),
        )
        .limit(1);
      if (
        !ownership ||
        ownership.sessionActiveTurnId !== input.turnId ||
        ownership.turnStatus !== "running" ||
        ownership.turnSource === "compaction" ||
        ownership.turnGeneration !== input.executionGeneration ||
        ownership.turnActiveAttemptId !== input.attemptId ||
        ownership.attemptGeneration !== input.executionGeneration ||
        !["claimed", "running"].includes(ownership.attemptState)
      ) {
        return false;
      }

      const [latestCompaction] = await scopedDb
        .select({ type: schema.sessionEvents.type })
        .from(schema.sessionEvents)
        .where(
          and(
            eq(schema.sessionEvents.workspaceId, input.workspaceId),
            eq(schema.sessionEvents.sessionId, input.sessionId),
            eq(schema.sessionEvents.turnId, input.turnId),
            eq(schema.sessionEvents.turnGeneration, input.executionGeneration),
            eq(schema.sessionEvents.turnAttemptId, input.attemptId),
            inArray(schema.sessionEvents.type, [
              "session.context.compaction.started",
              "session.context.compacted",
              "session.context.compaction.skipped",
            ]),
          ),
        )
        .orderBy(desc(schema.sessionEvents.sequence), desc(schema.sessionEvents.id))
        .limit(1);
      if (
        latestCompaction?.type !== "session.context.compacted" &&
        latestCompaction?.type !== "session.context.compaction.skipped"
      ) {
        return false;
      }

      return await pendingSteerExists(scopedDb, input.workspaceId, input.sessionId, input.turnId);
    },
  );
}
