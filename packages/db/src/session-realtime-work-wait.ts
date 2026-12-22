import { and, asc, desc, eq, gt, inArray, or, sql, type SQL } from "drizzle-orm";

import {
  capacityWaitAgentNoticeNeedsRestating,
  capacityWaitToldReset,
} from "./capacity-wait-attention";
import { rawRows, type Database } from "./database";
import { fromPostgresLosslessJson, LOSSLESS_CONTENT_CODEC_VERSION } from "./lossless-json";
import * as schema from "./schema";
import { projectSessionAdmissionBlock } from "./session-admission-block";
import { evaluateSessionWriteAdmissionControl } from "./session-control";
import {
  REALTIME_PAUSED_WORDING,
  realtimeAdmissionWaitWording,
  realtimeCapacityWaitWording,
  realtimeVoiceMayNameModel,
  renderRealtimeWorkContinued,
  renderRealtimeWorkWaitEnded,
  renderRealtimeWorkWaiting,
  type SessionRealtimeWorkEnding,
} from "./session-realtime-work-wording";
import { readSubscriptionCoreWaiterInTransaction } from "./subscriptions/capacity-waits";

/**
 * What a live voice conversation is told while the session's work cannot run.
 *
 * The voice hands work to the session and otherwise hears only notes, results
 * and messages. Work that waits for capacity produces none of them, so the
 * voice assumed it was running and told the person so. Each browser sync
 * therefore compares the session's present wait with the last wait notice in
 * this call's own ledger and appends a notice only when they differ. Deriving
 * both sides from durable state covers a wait that began before the call and a
 * reconnect, needs no hook in the wait's own machinery, and reaches every
 * voice provider through the ordinary outbound delivery.
 */
export const SESSION_REALTIME_WORK_WAIT_SOURCE = "work_wait";

/**
 * A released turn is claimed before its placement is known to hold, and a
 * false release parks it again within seconds. Running this long is running.
 */
const CONTINUED_AFTER_RUNNING_MS = 5_000;

const UNDECIDED_TURN_STATUSES = ["queued", "recovering", "waiting_capacity"];

type PresentWait = {
  turnId: string;
  /** Changes exactly when the voice must be told a different cause. */
  cause: string;
  model: string | null;
  reason: string;
  resetsAt: Date | null;
  modelSwitchHelps: boolean;
};

type ToldNotice = {
  sequence: number;
  connectionEpoch: number;
  providerAckedAt: Date | null;
  /** `settled`: a waiting notice whose turn's own result already reached the voice. */
  state: "waiting" | "continued" | "ended" | "settled";
  turnId: string;
  cause: string;
  resetsAt: string | null;
};

type Scope = { workspaceId: string; sessionId: string };

type TurnState = { id: string; status: string; model: string };

/** The session's admission block and active turn, in one read. */
async function sessionWork(db: Database, input: Scope) {
  const [session] = await db
    .select({
      admissionBlock: schema.sessions.admissionBlock,
      activeTurn: {
        id: schema.sessionTurns.id,
        status: schema.sessionTurns.status,
        model: schema.sessionTurns.model,
      },
    })
    .from(schema.sessions)
    .leftJoin(
      schema.sessionTurns,
      and(
        eq(schema.sessionTurns.workspaceId, schema.sessions.workspaceId),
        eq(schema.sessionTurns.id, schema.sessions.activeTurnId),
      ),
    )
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.id, input.sessionId),
      ),
    )
    .limit(1);
  return session ?? null;
}

type SessionWork = NonNullable<Awaited<ReturnType<typeof sessionWork>>>;

async function readTurn(db: Database, input: Scope, turnId: string): Promise<TurnState | null> {
  const [turn] = await db
    .select({
      id: schema.sessionTurns.id,
      status: schema.sessionTurns.status,
      model: schema.sessionTurns.model,
    })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
        eq(schema.sessionTurns.id, turnId),
      ),
    )
    .limit(1);
  return turn ?? null;
}

async function nextQueuedTurn(db: Database, input: Scope): Promise<TurnState | null> {
  const [turn] = await db
    .select({
      id: schema.sessionTurns.id,
      status: schema.sessionTurns.status,
      model: schema.sessionTurns.model,
    })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
        eq(schema.sessionTurns.status, "queued"),
      ),
    )
    .orderBy(asc(schema.sessionTurns.position), asc(schema.sessionTurns.createdAt))
    .limit(1);
  return turn ?? null;
}

/** Work a pause holds: the turn it stopped, or the next one that cannot start. */
async function heldWork(db: Database, input: Scope, session: SessionWork) {
  const active = session.activeTurn;
  if (!active) return await nextQueuedTurn(db, input);
  return UNDECIDED_TURN_STATUSES.includes(active.status) ? active : null;
}

async function presentWait(
  db: Database,
  input: Scope,
  session: SessionWork,
  paused: boolean,
  now: Date,
): Promise<PresentWait | null> {
  if (paused) {
    // Whatever else the work waits for, nothing continues before a resume.
    const turn = await heldWork(db, input, session);
    return turn && { ...REALTIME_PAUSED_WORDING, turnId: turn.id, model: null, resetsAt: null };
  }
  const block = projectSessionAdmissionBlock(session.admissionBlock);
  if (block) {
    const turn = await nextQueuedTurn(db, input);
    if (!turn) return null;
    const wording = realtimeAdmissionWaitWording(
      block.reason,
      await realtimeVoiceMayNameModel(db, input),
    );
    return {
      ...wording,
      turnId: turn.id,
      model: wording.named ? turn.model : null,
      resetsAt: null,
    };
  }
  const turn = session.activeTurn;
  if (turn?.status !== "waiting_capacity") return null;
  const waiter = await readSubscriptionCoreWaiterInTransaction(db, input);
  // Live means the waiter's turn is still the session's active, waiting turn.
  if (!waiter?.blockedTurnLive) return null;
  const resetsAt = capacityWaitToldReset(waiter.waitReason, waiter.earliestResetAt, now);
  const wording = realtimeCapacityWaitWording(
    { provider: waiter.provider, waitReason: waiter.waitReason, resetsAt },
    await realtimeVoiceMayNameModel(db, input),
  );
  return { ...wording, turnId: turn.id, model: wording.named ? turn.model : null, resetsAt };
}

/**
 * Numbered, so the unique operation index finds a call's notices without
 * reading its ledger. The call's client chooses the operation ids of its own
 * entries, so one of these ids can hold a client entry: it is skipped, never
 * read as a notice.
 */
function noticeOperationId(realtimeId: string, ordinal: number | SQL): SQL<string> {
  return sql<string>`md5(${realtimeId}::text || ':work_wait:' || (${ordinal})::int::text)::uuid`;
}

/** The last notice this call was given, and the first notice id still free. */
async function lastTold(
  db: Database,
  realtimeId: string,
): Promise<{ told: ToldNotice | null; nextOrdinal: number }> {
  const entries = schema.sessionRealtimeEntries;
  const at = (ordinal: number | SQL) => sql`${entries.realtimeId} = ${realtimeId}::uuid
      and ${entries.operationId} = ${noticeOperationId(realtimeId, ordinal)}`;
  const notice = sql`${entries.direction} = 'provider_out' and ${entries.kind} = 'session_update'`;
  const [found] = await rawRows<{ taken: number | string | null; told: number | string | null }>(
    db,
    sql`with recursive taken(ordinal, notice) as (
        select 1, ${notice} from ${entries} where ${at(1)}
        union all
        select taken.ordinal + 1, ${notice}
        from taken join ${entries} on ${at(sql`taken.ordinal + 1`)}
      )
      select max(ordinal) as taken, max(ordinal) filter (where notice) as told from taken`,
  );
  const nextOrdinal = Number(found?.taken ?? 0) + 1;
  const ordinal = Number(found?.told ?? 0);
  if (ordinal === 0) return { told: null, nextOrdinal };
  const [row] = await db
    .select({
      sequence: entries.sequence,
      connectionEpoch: entries.connectionEpoch,
      providerAckedAt: entries.providerAckedAt,
      payload: entries.payload,
      payloadCodecVersion: entries.payloadCodecVersion,
    })
    .from(entries)
    .where(at(ordinal))
    .limit(1);
  if (!row) return { told: null, nextOrdinal };
  const { workWait } = fromPostgresLosslessJson(row.payload, row.payloadCodecVersion) as {
    workWait: Pick<ToldNotice, "state" | "turnId" | "cause" | "resetsAt">;
  };
  return { told: { ...row, ...workWait }, nextOrdinal };
}

/** Bookkeeping only: the notice's text stays as it was sent. */
async function settleNotice(db: Database, realtimeId: string, told: ToldNotice): Promise<void> {
  await db
    .update(schema.sessionRealtimeEntries)
    .set({
      payload: sql`jsonb_set(${schema.sessionRealtimeEntries.payload}, '{workWait,state}', '"settled"')`,
    })
    .where(
      and(
        eq(schema.sessionRealtimeEntries.realtimeId, realtimeId),
        eq(schema.sessionRealtimeEntries.sequence, told.sequence),
      ),
    );
}

/** Whether this call already carries how the turn ended, after the wait notice. */
async function endReachedVoice(
  db: Database,
  realtimeId: string,
  told: ToldNotice,
): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.sessionRealtimeEntries.id })
    .from(schema.sessionRealtimeEntries)
    .where(
      and(
        eq(schema.sessionRealtimeEntries.realtimeId, realtimeId),
        eq(schema.sessionRealtimeEntries.direction, "provider_out"),
        gt(schema.sessionRealtimeEntries.sequence, told.sequence),
        or(
          and(
            eq(schema.sessionRealtimeEntries.turnId, told.turnId),
            inArray(schema.sessionRealtimeEntries.kind, ["delegation_result", "error"]),
          ),
          sql`(${schema.sessionRealtimeEntries.payload} ->> 'source' = 'assistant_terminal'
            and ${schema.sessionRealtimeEntries.payload} ->> 'sourceTurnId' = ${told.turnId})`,
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}

async function isSettledRunning(
  db: Database,
  input: Scope,
  turn: TurnState,
  now: Date,
): Promise<boolean> {
  if (turn.status !== "running") return false;
  const [attempt] = await db
    .select({ startedAt: schema.sessionTurnAttempts.startedAt })
    .from(schema.sessionTurnAttempts)
    .where(
      and(
        eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
        eq(schema.sessionTurnAttempts.sessionId, input.sessionId),
        eq(schema.sessionTurnAttempts.turnId, turn.id),
      ),
    )
    .orderBy(desc(schema.sessionTurnAttempts.startedAt))
    .limit(1);
  return (
    attempt !== undefined &&
    now.getTime() - attempt.startedAt.getTime() >= CONTINUED_AFTER_RUNNING_MS
  );
}

/** How a told wait stands now that the session no longer waits; null while that is undecided. */
async function waitOutcome(
  db: Database,
  input: Scope & { realtimeId: string },
  session: SessionWork,
  told: ToldNotice,
  now: Date,
): Promise<"continued" | "settled" | SessionRealtimeWorkEnding | null> {
  const turn = await readTurn(db, input, told.turnId);
  // The voice hears a question or approval as such; it is not running either.
  if (turn?.status === "requires_action") return "settled";
  if (turn && UNDECIDED_TURN_STATUSES.includes(turn.status)) return null;
  if (turn?.status === "running") {
    return (await isSettledRunning(db, input, turn, now)) ? "continued" : null;
  }
  if (await endReachedVoice(db, input.realtimeId, told)) return "settled";
  const next = session.activeTurn ?? (await nextQueuedTurn(db, input));
  if (!next || next.id === told.turnId) return "ended";
  if (next.status === "requires_action") return "settled";
  return (await isSettledRunning(db, input, next, now)) ? "replaced_and_running" : null;
}

/**
 * Append the wait notice this voice conversation is missing, if any. Call it
 * inside the sync transaction, which holds the session row and the call's
 * sequence, after the batch's own delegations are admitted.
 */
export async function materializeRealtimeWorkWait(
  db: Database,
  input: Scope & {
    accountId: string;
    realtimeId: string;
    connectionEpoch: number;
    /** When this connection's provider session started; null before it has. */
    providerStartedAt: Date | null;
    /** Whether the chat was paused when this sync began: only then is it read again. */
    mayBePaused: boolean;
    allocateSequence: () => number;
    now: Date;
  },
): Promise<void> {
  if (!input.providerStartedAt) return;
  const { now } = input;
  const session = await sessionWork(db, input);
  if (!session) return;
  // A delegation in this sync resumes the branch, so the pause is read after it.
  const paused =
    input.mayBePaused &&
    (
      await evaluateSessionWriteAdmissionControl(db, input.workspaceId, input.sessionId, {
        lock: "none",
      })
    ).state === "paused";
  const [wait, { told, nextOrdinal }] = [
    await presentWait(db, input, session, paused, now),
    await lastTold(db, input.realtimeId),
  ];

  let notice: {
    state: ToldNotice["state"];
    turnId: string;
    cause: string;
    resetsAt: Date | null;
    text: string;
    speakable: boolean;
  } | null = null;
  if (wait) {
    const known =
      told?.state === "waiting" && told.turnId === wait.turnId && told.cause === wait.cause;
    // An unacknowledged notice is redelivered as it is. One an earlier
    // connection took is unknown to this provider session.
    const lostWithConnection =
      known &&
      told.providerAckedAt !== null &&
      told.connectionEpoch < input.connectionEpoch &&
      told.providerAckedAt.getTime() <= input.providerStartedAt.getTime();
    const resetChanged =
      known &&
      capacityWaitAgentNoticeNeedsRestating(
        { key: told.turnId, resetsAt: told.resetsAt },
        wait.resetsAt,
        now,
      );
    // A pause of a wait the person already heard about is not news to say.
    const quiet = known || (paused && told?.state === "waiting" && told.turnId === wait.turnId);
    if (!known || lostWithConnection || resetChanged) {
      notice = {
        ...wait,
        state: "waiting",
        text: renderRealtimeWorkWaiting({ ...wait, restated: quiet }),
        speakable: !quiet,
      };
    }
  } else if (told?.state === "waiting") {
    const decided = await waitOutcome(db, input, session, told, now);
    // A turn that a pause is still stopping is not running again.
    const outcome =
      paused && (decided === "continued" || decided === "replaced_and_running") ? null : decided;
    if (outcome === "settled") {
      await settleNotice(db, input.realtimeId, told);
    } else if (outcome) {
      notice = {
        state: outcome === "continued" ? "continued" : "ended",
        turnId: told.turnId,
        cause: told.cause,
        resetsAt: null,
        text:
          outcome === "continued"
            ? renderRealtimeWorkContinued()
            : renderRealtimeWorkWaitEnded(outcome),
        speakable: outcome === "continued",
      };
    }
  }
  if (!notice) return;
  await db.insert(schema.sessionRealtimeEntries).values({
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    realtimeId: input.realtimeId,
    operationId: noticeOperationId(input.realtimeId, nextOrdinal),
    connectionEpoch: input.connectionEpoch,
    sequence: input.allocateSequence(),
    direction: "provider_out",
    kind: "session_update",
    text: notice.text,
    textCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
    payload: {
      source: SESSION_REALTIME_WORK_WAIT_SOURCE,
      channel: notice.speakable ? "speakable" : null,
      sourceTurnId: notice.turnId,
      workWait: {
        state: notice.state,
        turnId: notice.turnId,
        cause: notice.cause,
        resetsAt: notice.resetsAt?.toISOString() ?? null,
      },
    },
    payloadCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
    createdAt: now,
    updatedAt: now,
  });
}
