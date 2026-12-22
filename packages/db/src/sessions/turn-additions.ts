import { omitOutputOnlyHistoryItemFields } from "@opengeni/codex";
import { TimelineAnnotations, messageTimeZoneFromTurnMetadata } from "@opengeni/contracts";
import { and, asc, desc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  retryRlsPersistence,
  withSessionActivityRlsContext,
} from "../database";
import { fromPostgresLosslessText, withLosslessContentWriteVersion } from "../lossless-json";
import { notWaitingForMachineOwnerSql, sessionMachineOwnerSubject } from "../machine-owner-wait";
import { lockTurnAttemptWriteFenceTx } from "../session-attempt-fence";
import {
  TURN_ADDITION_DELIVERY,
  TURN_ADDITION_MODEL_CONTEXT,
  pendingTurnAdditions,
} from "../turn-additions";
import { humanTurnSenderLabel } from "../turn-initiator";
import { durableUserHistoryItem } from "./history";
import type { SessionEventInsertWithPayload } from "./row-types";

/**
 * Whether a Steer is waiting for this session's running turn: a queued prompt
 * marked `delivery: "steer"` (human, API, or a queue row an agent steered) or
 * a pending Agent Steer instruction, or, while the running turn is a run of an
 * automation whose overlap is `steer`, a pending later run of that same
 * automation. Steer admission leaves a live attempt running, and the worker
 * reads this before each model request: a pending Steer is delivered at that
 * model-step boundary by settling the running turn `superseded` (reason
 * `steer`, `atModelStep`), after the completed step's tool calls and results
 * are recorded, so nothing in flight is cut off. The Steer then runs next on
 * the same history.
 *
 * This unlocked read only decides whether that settlement is worth trying.
 * The settlement's `requirePendingSteer` precondition re-checks the same
 * predicate under the session lock, so a Steer withdrawn in between leaves
 * the turn running.
 */
export async function hasPendingSteerForTurn(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<boolean> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await pendingSteerExists(scopedDb, input.workspaceId, input.sessionId, input.turnId),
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
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => (await pendingTurnAdditions(scopedDb, input)).length > 0,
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
 * The first queued Steer message that can take over from this current turn, or
 * null. It counts however it was accepted: while the turn ran, or before the
 * turn was claimed (it then carries no deferral facts). A Steer that waits for
 * the personal machine's owner cannot run, so it must not hand the owner's
 * turn over to it. The model-step handover and the handover of an ownerless
 * wait (`resolveWaitingSteerInTransaction`) both read this.
 */
export async function pendingSteerPromptId(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<string | null> {
  const first = async (runnable: SQL | undefined): Promise<string | null> => {
    const [row] = await db
      .select({ id: schema.sessionTurns.id })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, workspaceId),
          eq(schema.sessionTurns.sessionId, sessionId),
          eq(schema.sessionTurns.status, "queued"),
          ne(schema.sessionTurns.id, turnId),
          sql`${schema.sessionTurns.metadata} ->> 'delivery' = 'steer'`,
          runnable,
        ),
      )
      .orderBy(
        asc(schema.sessionTurns.position),
        asc(schema.sessionTurns.createdAt),
        asc(schema.sessionTurns.id),
      )
      .limit(1);
    return row?.id ?? null;
  };
  const steer = await first(undefined);
  if (steer === null) return null;
  const owner = await sessionMachineOwnerSubject(db, { accountId: null, workspaceId, sessionId });
  return owner === null ? steer : await first(notWaitingForMachineOwnerSql(owner));
}

/** The single predicate for a Steer waiting for a running turn's next model step. */
export async function pendingSteerExists(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<boolean> {
  if ((await pendingSteerPromptId(db, workspaceId, sessionId, turnId)) !== null) return true;
  const [agentSteer] = await db
    .select({ id: schema.sessionSystemUpdates.id })
    .from(schema.sessionSystemUpdates)
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
        eq(schema.sessionSystemUpdates.sessionId, sessionId),
        eq(schema.sessionSystemUpdates.kind, "agent_steer_instruction"),
        eq(schema.sessionSystemUpdates.state, "pending"),
      ),
    )
    .limit(1);
  if (agentSteer) return true;
  return await pendingAutomationSteerExists(db, workspaceId, sessionId, turnId);
}

/**
 * A later run of the automation that owns the running turn waits in the chat,
 * and that automation hands its running turn over (`overlapPolicy: "steer"`).
 * Only the automation's own turn yields: a person's turn, a goal continuation
 * or another automation's run never matches, so they finish first and the run
 * is delivered after them as usual. The waiting run must be deliverable as it
 * stands (dispatched with its accepted execution, the claim's own preclaim
 * rule), so a run the claim would refuse never ends the turn for nothing.
 */
async function pendingAutomationSteerExists(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<boolean> {
  const turns = schema.sessionTurns;
  const runs = schema.scheduledTaskRuns;
  const tasks = schema.scheduledTasks;
  const updates = schema.sessionSystemUpdates;
  const [row] = await rawRows<{ present: number }>(
    db,
    sql`select 1 as present
      from ${turns} running_turn
      join ${runs} running_run
        on running_run.workspace_id = running_turn.workspace_id
        and running_run.id = running_turn.scheduled_task_run_id
      join ${tasks} task
        on task.workspace_id = running_run.workspace_id
        and task.id = running_run.task_id
      where running_turn.workspace_id = ${workspaceId}
        and running_turn.session_id = ${sessionId}
        and running_turn.id = ${turnId}
        and task.overlap_policy = 'steer'
        and task.status = 'active'
        and task.deleted_at is null
        and exists (
          select 1
          from ${updates} waiting
          join ${runs} waiting_run
            on waiting_run.workspace_id = waiting.workspace_id
            and waiting_run.id = waiting.scheduled_task_run_id
          where waiting.workspace_id = running_turn.workspace_id
            and waiting.session_id = running_turn.session_id
            and waiting.kind = 'scheduled_occurrence'
            and waiting.state = 'pending'
            and waiting_run.task_id = task.id
            and waiting_run.id <> running_run.id
            and waiting_run.status = 'dispatched'
            and waiting_run.accepted_execution_snapshot is not null
        )
      limit 1`,
  );
  return row !== undefined;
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
