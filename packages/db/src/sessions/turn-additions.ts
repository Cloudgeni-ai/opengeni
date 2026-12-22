import { omitOutputOnlyHistoryItemFields } from "@opengeni/codex";
import { TimelineAnnotations, messageTimeZoneFromTurnMetadata } from "@opengeni/contracts";
import { and, asc, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";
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
import { steerClaimRefusedSql, steerGivenSequenceSql } from "../steer-order";
import { humanTurnSenderLabel } from "../turn-initiator";
import { durableUserHistoryItem } from "./history";
import type { SessionEventInsertWithPayload } from "./row-types";

/**
 * Whether a Steer is waiting for this session's running turn: a queued prompt
 * marked `delivery: "steer"` (human, API, or a queue row an agent steered) or
 * a pending Agent Steer instruction, given after the running turn's own
 * message, or, while the running turn is a run of an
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

/** Sources of a turn that a person's message started. */
const PERSON_TURN_SOURCES = ["user", "api"];

/**
 * When the current turn's own direction was given, or null when any Steer may
 * take over from it: a turn no person's message started (a goal continuation,
 * an automation, an agent message), or one whose time is unknown.
 */
async function currentTurnGivenSequence(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<number | null> {
  const [current] = await db
    .select({ given: steerGivenSequenceSql() })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, sessionId),
        eq(schema.sessionTurns.id, turnId),
        inArray(schema.sessionTurns.source, PERSON_TURN_SOURCES),
      ),
    )
    .limit(1);
  return current?.given == null ? null : Number(current.given);
}

/**
 * The next queued Steer message that can take over from this current turn, or
 * null. The newest direction wins: only a Steer given after the current turn's
 * own message takes over. It counts however it was accepted: while the turn
 * ran, before the turn was claimed (it then carries no deferral facts), or as
 * an older queued message Steered later. A Steer that waits for the personal
 * machine's owner cannot run, so it must not hand the owner's turn over to it.
 * One whose claim was refused comes after every other one.
 * The model-step handover and the handover of an ownerless wait
 * (`resolveWaitingSteerInTransaction`) both read this.
 */
export async function pendingSteerPromptId(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<string | null> {
  const turns = schema.sessionTurns;
  const waiting = await db
    .select({
      id: turns.id,
      refused: sql<boolean>`${steerClaimRefusedSql()}`,
    })
    .from(turns)
    .where(
      and(
        eq(turns.workspaceId, workspaceId),
        eq(turns.sessionId, sessionId),
        eq(turns.status, "queued"),
        ne(turns.id, turnId),
        sql`${turns.metadata} ->> 'delivery' = 'steer'`,
      ),
    )
    .orderBy(asc(turns.position), asc(turns.createdAt), asc(turns.id));
  // Nearly always there is none, and this runs before every model request.
  // Planning the event lookups costs more than running them, so every time
  // needed is read in one plain query.
  if (waiting.length === 0) return null;
  const times = await db
    .select({ id: turns.id, source: turns.source, given: steerGivenSequenceSql() })
    .from(turns)
    .where(
      and(
        eq(turns.workspaceId, workspaceId),
        inArray(turns.id, [turnId, ...waiting.map((row) => row.id)]),
      ),
    );
  const givenAt = new Map(
    times.map((row) => [row.id, row.given === null ? Infinity : Number(row.given)]),
  );
  const own = times.find((row) => row.id === turnId);
  const current =
    own?.given != null && PERSON_TURN_SOURCES.includes(own.source) ? Number(own.given) : -Infinity;
  const given = (row: { id: string }) => givenAt.get(row.id) ?? Infinity;
  const newer = waiting.filter((row) => given(row) > current);
  if (newer.length === 0) return null;
  const owner = await sessionMachineOwnerSubject(db, { accountId: null, workspaceId, sessionId });
  const runnable = new Set(
    (
      await db
        .select({ id: turns.id })
        .from(turns)
        .where(
          and(
            eq(turns.workspaceId, workspaceId),
            inArray(
              turns.id,
              newer.map((row) => row.id),
            ),
            notWaitingForMachineOwnerSql(owner),
          ),
        )
    ).map((row) => row.id),
  );
  const [next] = newer
    .filter((row) => runnable.has(row.id))
    .sort(
      (left, right) =>
        Number(left.refused) - Number(right.refused) ||
        (given(left) === given(right) ? 0 : given(left) - given(right)),
    );
  return next?.id ?? null;
}

/** The chat's pending Agent Steer. There is at most one: a newer one replaces it. */
export async function pendingAgentSteerUpdateId(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<string | null> {
  const updates = schema.sessionSystemUpdates;
  const [pending] = await db
    .select({ id: updates.id })
    .from(updates)
    .where(
      and(
        eq(updates.workspaceId, workspaceId),
        eq(updates.sessionId, sessionId),
        eq(updates.kind, "agent_steer_instruction"),
        eq(updates.state, "pending"),
      ),
    )
    .limit(1);
  return pending?.id ?? null;
}

/**
 * Whether the pending Agent Steer was given after `sequence`. Its own
 * `steer_requested` event says when. Only Steers given since are read, and a
 * newer one always replaces the pending one, so this stays a point lookup
 * however long the chat is.
 */
export async function agentSteerGivenAfter(
  db: Database,
  workspaceId: string,
  sessionId: string,
  updateId: string,
  sequence: number,
): Promise<boolean> {
  const events = schema.sessionEvents;
  const [given] = await db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.workspaceId, workspaceId),
        eq(events.sessionId, sessionId),
        eq(events.type, "session.control.steer_requested"),
        gt(events.sequence, sequence),
        sql`${events.payload} ->> 'targetUpdateId' = ${updateId}`,
      ),
    )
    .limit(1);
  return given !== undefined;
}

/**
 * A pending Agent Steer that takes over from this current turn, or null. One
 * given before the turn's own message can still be pending: a voice delegation
 * takes no session updates in, and neither does a turn whose person did not
 * cause it. The person's newer direction then runs, and the instruction after it.
 */
export async function pendingAgentSteerId(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<string | null> {
  const pending = await pendingAgentSteerUpdateId(db, workspaceId, sessionId);
  if (pending === null) return null;
  const given = await currentTurnGivenSequence(db, workspaceId, sessionId, turnId);
  if (given === null) return pending;
  return (await agentSteerGivenAfter(db, workspaceId, sessionId, pending, given)) ? pending : null;
}

/** The single predicate for a Steer waiting for a running turn's next model step. */
export async function pendingSteerExists(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<boolean> {
  if ((await pendingSteerPromptId(db, workspaceId, sessionId, turnId)) !== null) return true;
  if ((await pendingAgentSteerId(db, workspaceId, sessionId, turnId)) !== null) return true;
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
