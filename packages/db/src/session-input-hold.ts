import { and, inArray, sql, type SQL } from "drizzle-orm";
import type { SessionSystemUpdateKind } from "@opengeni/contracts";
import type { Database } from "./database";
import {
  compactionFailureHoldSequenceTx,
  systemUpdatePendingAfterSequenceSql,
} from "./compaction-failure-hold";
import * as schema from "./schema";

/**
 * The reason a person's Stop records: on the turns it cancels (`turn.cancelled`)
 * and on the `session.status.changed` events that mark the Stop in each chat
 * it reached. That marker starts the stop hold below.
 */
export const SESSION_STOPPED_REASON = "stopped";

/**
 * Machine input that is new intent rather than a consequence of the stopped
 * work: another agent writing to the chat, a schedule firing, or a goal the
 * person (or an agent with authority) resumed after the Stop paused it. Only
 * these may start a turn while a stop hold applies, and only when they
 * arrived after the Stop.
 */
export const STOP_HOLD_NEW_INTENT_KINDS = [
  "agent_message",
  "agent_steer_instruction",
  "scheduled_occurrence",
  "goal_continuation",
] as const satisfies readonly SessionSystemUpdateKind[];

const STOP_HOLD_NEW_INTENT_KIND_SET: ReadonlySet<string> = new Set(STOP_HOLD_NEW_INTENT_KINDS);

export function isStopHoldNewIntentKind(kind: string): boolean {
  return STOP_HOLD_NEW_INTENT_KIND_SET.has(kind);
}

/**
 * Why an idle session's pending machine input may not start a turn by itself.
 *
 * - `stop`: a person stopped the chat. Nothing the stopped work leaves behind
 *   (a child's result, a finished command, an approval answered late) starts
 *   a turn; it rides along with the next turn. Only a new message or new
 *   intent committed after the Stop (`STOP_HOLD_NEW_INTENT_KINDS`) runs. The
 *   Stop cancels Agent Steers, goal continuations and wait timeouts that were
 *   already pending, so a pending Agent Steer is always new intent and lifts
 *   either hold.
 * - `compaction_failure`: see `compactionFailureHoldSequenceTx`. Any input
 *   committed after the failure is new truth.
 *
 * `sequence` is the session event that bounds the hold: only input whose
 * `system.update.pending` event is newer may run.
 */
export type SessionInputHold = {
  kind: "stop" | "compaction_failure";
  sequence: number;
};

/**
 * The stop hold: the newest Stop after the newest `turn.started`. A Stop
 * fences the attempts it interrupts, so a stopped turn never records its
 * start afterwards; the next turn to start (a new message, a schedule, another
 * agent) ends the hold. A later Stop moves the hold forward, so new intent
 * that arrived between two Stops and had not started a turn yet is held by
 * the second one. Only the Stop command's own marker (it carries the Stop's
 * `operationId`) moves it: the interrupted attempt's settlement records a
 * `stopped` status too, and new intent sent before that settlement still
 * runs. Both reads use the (workspace, session, type, sequence) index, and
 * the marker scan is bounded by the newest start. Keep that bound a bare
 * subquery: under row-level security only a leakproof condition may reach an
 * index, and `coalesce(<subquery>, 0)` is not one, which made this read every
 * status event the chat ever recorded. Sequences are allocated under the
 * session row lock every writer takes, so the comparison is exact commit
 * order.
 */
export async function stopHoldSequenceTx(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<number | null> {
  const [row] = await db.execute<{ sequence: number | string | null }>(sql`
    select coalesce(
      max(marker.sequence) filter (where marker.payload ->> 'operationId' is not null),
      min(marker.sequence)
    ) as sequence
    from ${schema.sessionEvents} marker
    where marker.workspace_id = ${workspaceId}
      and marker.session_id = ${sessionId}
      and marker.type = 'session.status.changed'
      and marker.sequence > (
        select coalesce(max(started.sequence), 0)
        from ${schema.sessionEvents} started
        where started.workspace_id = ${workspaceId}
          and started.session_id = ${sessionId}
          and started.type = 'turn.started'
      )
      and marker.payload ->> 'reason' = ${SESSION_STOPPED_REASON}
  `);
  return row?.sequence === null || row?.sequence === undefined ? null : Number(row.sequence);
}

/** The hold that applies to this session's pending machine input, if any. A
 * stop hold wins: it is stricter, and a compaction failure after it would
 * need a started turn, which ends the stop hold. */
export async function sessionInputHoldTx(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionInputHold | null> {
  const stop = await stopHoldSequenceTx(db, workspaceId, sessionId);
  if (stop !== null) return { kind: "stop", sequence: stop };
  const compaction = await compactionFailureHoldSequenceTx(db, workspaceId, sessionId);
  return compaction === null ? null : { kind: "compaction_failure", sequence: compaction };
}

/**
 * Correlated predicate over `session_system_updates`: the row may run despite
 * `hold`. It arrived after the hold began and, for a stop hold, is new intent.
 */
export function systemUpdatePastHoldSql(
  db: Database,
  workspaceId: string,
  sessionId: string,
  hold: SessionInputHold,
): SQL {
  const after = systemUpdatePendingAfterSequenceSql(db, workspaceId, sessionId, hold.sequence);
  if (hold.kind !== "stop") return after;
  return and(after, inArray(schema.sessionSystemUpdates.kind, [...STOP_HOLD_NEW_INTENT_KINDS]))!;
}
