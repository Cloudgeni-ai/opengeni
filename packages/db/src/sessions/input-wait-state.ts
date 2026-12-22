import {
  SESSION_SYSTEM_UPDATE_WAKE_CLASS,
  type SessionSystemUpdateKind,
  type SessionTurnSource,
  type SessionWaitingOn,
} from "@opengeni/contracts";
import { type SQL, type SQLWrapper, and, desc, eq, isNotNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import { UUID_TEXT_PATTERN_SQL } from "../column-values";
import type { Database } from "../database";
import { sessionInputWaitFacts } from "../session-input-wait-reason";
import { anyOf } from "../sql-arrays";
import type { SessionRow } from "./row-types";
import {
  CODEMODE_CHILD_ANSWER_READS_METADATA_KEY,
  CONSUMED_CHILD_ANSWERS_METADATA_KEY,
} from "./turn-metadata";

/**
 * Turn sources a person starts: a human or API message, or an operator's
 * manual `/compact`. Such a turn brings no machine input the agent is waiting
 * for, so unless it declares its own wait or consumes awaited machine input,
 * it does not retire the held session wait. Every wait reader filters through
 * `sessionInputWaitDecidingTurnSql`.
 */
const SESSION_INPUT_WAIT_PERSON_TURN_SOURCES = [
  "user",
  "api",
  "compaction",
] as const satisfies readonly SessionTurnSource[];

/**
 * Machine input a held wait is waiting for: every `immediate` kind. A person's
 * queued turn claims pending machine input as coalesced context, so a delivered
 * member of one of these kinds makes that turn retire the wait exactly like the
 * system turn it replaced. Deferred child notices never end a wait, so a
 * person's turn that coalesced only those leaves it held.
 */
const SESSION_INPUT_WAIT_RETIRING_UPDATE_KINDS = (
  Object.entries(SESSION_SYSTEM_UPDATE_WAKE_CLASS) as Array<[SessionSystemUpdateKind, string]>
)
  .filter(([, wakeClass]) => wakeClass === "immediate")
  .map(([kind]) => kind);

/**
 * The one predicate for "finished turns that decide the session wait": the
 * declaring turn itself, every turn a person did not start, and a person's turn
 * that consumed awaited machine input. The newest finished turn matching it
 * decides the disposition; if that is not the declaring turn, the wait is
 * superseded. Worker settlement, peek/claim/wake admission, public projections,
 * and descendant counts all use this so they cannot drift apart.
 *
 * A person's turn consumes awaited machine input in two ways: its claim
 * delivered a pending immediate-class update to it, or its model read a
 * child's complete answer (`CONSUMED_CHILD_ANSWERS_METADATA_KEY`, or
 * `CODEMODE_CHILD_ANSWER_READS_METADATA_KEY` for a Codemode read) that is a
 * part of a child result then superseded as `consumed_by_parent_read`: the
 * answer, a goal continuation, or an omitted earlier part (see
 * `childTerminalResultFinalAnswerSequences`). That result never wakes the
 * parent, so without the second rule the wait would stay held until its
 * deadline. A part that a completed attempt had already read by the time the
 * declaring turn finished is not what the wait is for, so re-reading only such
 * parts leaves the wait held; reading a newer continuation of an answer read
 * before the wait still retires it. Turns are compared by `finished_at`, the
 * same order that picks the deciding turn. Only a turn that finished at or
 * after the declaring turn can outrank it, so the read check runs for those
 * alone: every wait reader evaluates this for each finished turn, and checking
 * the whole history would cost a scan of the session per earlier turn.
 */
export function sessionInputWaitDecidingTurnSql(
  turn: {
    id: SQLWrapper;
    source: SQLWrapper;
    workspaceId: SQLWrapper;
    sessionId: SQLWrapper;
    finishedAt: SQLWrapper;
    metadata: SQLWrapper;
  },
  waitTurnId: SQLWrapper | string,
): SQL {
  const consumedAnswersKey = CONSUMED_CHILD_ANSWERS_METADATA_KEY;
  const codemodeReadsKey = CODEMODE_CHILD_ANSWER_READS_METADATA_KEY;
  const consumedAnswers = (metadata: SQLWrapper) =>
    sql`jsonb_array_elements(case when jsonb_typeof(${metadata} -> ${consumedAnswersKey}) = 'array'
      then ${metadata} -> ${consumedAnswersKey} else '[]'::jsonb end
      || case when jsonb_typeof(${metadata} -> ${codemodeReadsKey}) = 'array'
      then ${metadata} -> ${codemodeReadsKey} else '[]'::jsonb end)`;
  // By its unique (workspace, id) key: the declaring turn is this session's.
  const waitDeclaredAt = sql`(select declaring.finished_at from ${schema.sessionTurns} declaring
    where declaring.workspace_id = ${turn.workspaceId} and declaring.id = ${waitTurnId})`;
  return sql`(${turn.id} = ${waitTurnId} or ${turn.source} not in (${sql.join(
    SESSION_INPUT_WAIT_PERSON_TURN_SOURCES.map((source) => sql`${source}`),
    sql`, `,
  )}) or exists (
    select 1 from ${schema.sessionSystemUpdates} consumed
    where consumed.workspace_id = ${turn.workspaceId}
      and consumed.session_id = ${turn.sessionId}
      and consumed.state = 'delivered'
      and consumed.delivered_turn_id = ${turn.id}
      and consumed.kind in (${sql.join(
        SESSION_INPUT_WAIT_RETIRING_UPDATE_KINDS.map((kind) => sql`${kind}`),
        sql`, `,
      )})
  ) or (
    ${turn.finishedAt} >= ${waitDeclaredAt}
    and exists (
      select 1 from ${schema.sessionSystemUpdates} consumed_read
      cross join lateral ${consumedAnswers(turn.metadata)} consumed_answer
      where consumed_read.workspace_id = ${turn.workspaceId}
        and consumed_read.session_id = ${turn.sessionId}
        and consumed_read.state = 'superseded'
        and consumed_read.kind = 'child_terminal_result'
        and consumed_answer ->> 'childSessionId' = consumed_read.payload ->> 'childSessionId'
        and (
          consumed_answer -> 'sequence' = consumed_read.payload -> 'finalAnswer' -> 'sequence'
          or consumed_read.payload -> 'finalAnswer' -> 'goalContinuations'
            @> jsonb_build_array(jsonb_build_object('sequence', consumed_answer -> 'sequence'))
          or consumed_read.payload -> 'finalAnswer' -> 'omittedSequences'
            @> jsonb_build_array(consumed_answer -> 'sequence')
        )
        and not exists (
          select 1 from ${schema.sessionTurns} earlier
          cross join lateral ${consumedAnswers(sql`earlier.metadata`)} earlier_answer
          where earlier.workspace_id = ${turn.workspaceId}
            and earlier.session_id = ${turn.sessionId}
            and earlier.finished_at <= ${waitDeclaredAt}
            and earlier_answer ->> 'childSessionId' = consumed_answer ->> 'childSessionId'
            and earlier_answer -> 'sequence' = consumed_answer -> 'sequence'
            and exists (
              select 1 from ${schema.sessionTurnAttempts} earlier_attempt
              where earlier_attempt.workspace_id = earlier.workspace_id
                and earlier_attempt.id = case when earlier_answer ->> 'attemptId' ~ ${UUID_TEXT_PATTERN_SQL}
                  then (earlier_answer ->> 'attemptId')::uuid end
                and earlier_attempt.session_id = earlier.session_id
                and earlier_attempt.turn_id = earlier.id
                and earlier_attempt.outcome = 'completed'
            )
        )
    )
  ))`;
}

/** One bounded query in the caller's RLS scope; never infer waits from history text. */
export async function withCurrentSessionInputWait<Row extends SessionRow>(
  db: Database,
  workspaceId: string,
  rows: readonly Row[],
): Promise<Row[]> {
  return await withCurrentSessionWaitingOn(
    db,
    workspaceId,
    await withCurrentSessionInputWaitOnly(db, workspaceId, rows),
  );
}

/**
 * Who each chat waits on now. An open question or approval waits on the
 * person its turn works for, with what its card asks of them as the reason;
 * otherwise the agent's own `set_waiting_on` holds while the chat is idle and
 * the turn that said it is still its latest, so a reply, an approval or the
 * agent continuing clears it without a write. Two bounded queries, only for
 * rows that could be waiting.
 */
async function withCurrentSessionWaitingOn<Row extends SessionRow>(
  db: Database,
  workspaceId: string,
  rows: readonly Row[],
): Promise<Row[]> {
  const inputTurnIds = rows
    .filter((row) => row.status === "requires_action" && row.activeTurnId)
    .map((row) => row.activeTurnId!);
  const agentCandidates = rows.filter(
    (row) => row.status === "idle" && !row.activeTurnId && row.waitingOn?.turnId,
  );
  if (inputTurnIds.length === 0 && agentCandidates.length === 0) {
    return rows.map((row) => ({ ...row, currentWaitingOn: null }));
  }
  const inputWaits = await sessionInputWaitFacts(db, workspaceId, inputTurnIds);
  const latestTurnBySession = new Map<string, string>();
  if (agentCandidates.length > 0) {
    const latest = db
      .select({ id: schema.sessionTurns.id })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, workspaceId),
          eq(schema.sessionTurns.sessionId, schema.sessions.id),
        ),
      )
      .orderBy(desc(schema.sessionTurns.position))
      .limit(1)
      .as("latest_waiting_turn");
    const matches = await db
      .select({ id: schema.sessions.id, turnId: latest.id })
      .from(schema.sessions)
      .leftJoinLateral(latest, sql`true`)
      .where(
        and(
          eq(schema.sessions.workspaceId, workspaceId),
          anyOf(
            schema.sessions.id,
            agentCandidates.map((row) => row.id),
          ),
        ),
      );
    for (const match of matches) if (match.turnId) latestTurnBySession.set(match.id, match.turnId);
  }
  return rows.map((row) => ({
    ...row,
    currentWaitingOn: currentSessionWaitingOn(row, {
      initiatorSubjectId: row.activeTurnId
        ? (inputWaits.get(row.activeTurnId)?.subjectId ?? null)
        : null,
      latestTurnId: latestTurnBySession.get(row.id) ?? null,
      inputReason: row.activeTurnId ? (inputWaits.get(row.activeTurnId)?.reason ?? null) : null,
    }),
  }));
}

/**
 * Who one chat waits on, from its row and the facts read for it: the subject
 * its active turn works for, what that turn's open card asks of them, and its
 * latest turn. Exported for tests.
 */
export function currentSessionWaitingOn(
  row: Pick<SessionRow, "status" | "activeTurnId" | "waitingOn" | "updatedAt">,
  facts: {
    initiatorSubjectId: string | null;
    latestTurnId: string | null;
    /** What the open approval or question asks, from its card; null when unknown. */
    inputReason?: string | null | undefined;
  },
): SessionWaitingOn | null {
  if (row.status === "requires_action" && row.activeTurnId) {
    return {
      source: "input",
      person: null,
      subjectId: facts.initiatorSubjectId,
      reason: facts.inputReason ?? null,
      since: row.updatedAt.toISOString(),
    };
  }
  const stored = row.waitingOn;
  if (
    stored?.turnId &&
    row.status === "idle" &&
    !row.activeTurnId &&
    facts.latestTurnId === stored.turnId
  ) {
    const { turnId: _turnId, ...waitingOn } = stored;
    return waitingOn;
  }
  return null;
}

async function withCurrentSessionInputWaitOnly<Row extends SessionRow>(
  db: Database,
  workspaceId: string,
  rows: readonly Row[],
): Promise<Row[]> {
  const candidates = rows.filter(
    (row) =>
      row.status === "idle" && !row.activeTurnId && row.inputWaitTurnId && row.inputWaitUntil,
  );
  if (!candidates.length) return rows.map((row) => ({ ...row, currentInputWait: null }));
  const matches = await currentSessionInputWaitTurnsQuery(
    db,
    workspaceId,
    candidates.map((row) => row.id),
  );
  const byId = new Map(matches.map((row) => [row.id, row.turnId]));
  return rows.map((row) => ({
    ...row,
    currentInputWait:
      row.status === "idle" &&
      !row.activeTurnId &&
      row.inputWaitUntil &&
      row.inputWaitReason &&
      row.inputWaitTurnId &&
      byId.get(row.id) === row.inputWaitTurnId
        ? { deadlineAt: row.inputWaitUntil.toISOString(), reason: row.inputWaitReason }
        : null,
  }));
}

/**
 * Each listed session's newest finished turn that decides its held wait. The
 * lateral walks `session_turns_finished_order_idx` newest-first and stops at
 * the first match, and probes consumed machine input through
 * `session_system_updates_delivered_turn_idx`, so a long session costs about
 * the same as a new one. Call inside the caller's RLS scope.
 */
export function currentSessionInputWaitTurnsQuery(
  db: Database,
  workspaceId: string,
  sessionIds: readonly string[],
) {
  const latest = db
    .select({ id: schema.sessionTurns.id })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, schema.sessions.id),
        isNotNull(schema.sessionTurns.finishedAt),
        sessionInputWaitDecidingTurnSql(schema.sessionTurns, schema.sessions.inputWaitTurnId),
      ),
    )
    .orderBy(
      desc(schema.sessionTurns.finishedAt),
      desc(schema.sessionTurns.position),
      desc(schema.sessionTurns.createdAt),
    )
    .limit(1)
    .as("latest_wait_turn");
  return db
    .select({ id: schema.sessions.id, turnId: latest.id })
    .from(schema.sessions)
    .leftJoinLateral(latest, sql`true`)
    .where(
      and(eq(schema.sessions.workspaceId, workspaceId), anyOf(schema.sessions.id, [...sessionIds])),
    );
}

/**
 * An idle session whose agent waits on a connection card (connect, reconnect
 * or more access) needs the person, as an approval does. Its status stays
 * idle: nothing runs and new messages are admitted as usual.
 */
export function sessionAwaitsConnectionSql(status: SQLWrapper, awaitingSince: SQLWrapper): SQL {
  return sql`(${status} = 'idle' and ${awaitingSince} is not null)`;
}

/**
 * Evaluate the durable session-level wait against the newest finished turn
 * that can decide it (`sessionInputWaitDecidingTurnSql`) and the PostgreSQL
 * clock. A newer finished turn that a person did not start is input that
 * supersedes the declaration. A person's turn that does not wait again leaves
 * the wait held, so a later child result or background command still wakes the
 * agent; the unchanged deadline bounds it.
 */
export async function sessionInputWaitStateTx(
  db: Database,
  workspaceId: string,
  sessionId: string,
  wait: {
    inputWaitTurnId: string | null;
    inputWaitUntil: Date | null;
  },
): Promise<{ disposition: "none" | "held" | "timeout" | "superseded" }> {
  if (!wait.inputWaitTurnId || !wait.inputWaitUntil) {
    return { disposition: "none" };
  }
  const [decidingTurn] = await db
    .select({
      id: schema.sessionTurns.id,
      // now() is stable for this transaction; reading it here retains the
      // deciding-turn snapshot without another round trip for its clock.
      transactionTime: sql<string | Date>`now()`,
    })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, sessionId),
        sql`${schema.sessionTurns.finishedAt} is not null`,
        sessionInputWaitDecidingTurnSql(schema.sessionTurns, wait.inputWaitTurnId),
      ),
    )
    .orderBy(
      desc(schema.sessionTurns.finishedAt),
      desc(schema.sessionTurns.position),
      desc(schema.sessionTurns.createdAt),
    )
    .limit(1);
  if (decidingTurn?.id !== wait.inputWaitTurnId) {
    return { disposition: "superseded" };
  }
  const value = decidingTurn.transactionTime;
  if (value === undefined) throw new Error("Failed to read the transaction clock");
  const dbNow = value instanceof Date ? value : new Date(value);
  return {
    disposition: wait.inputWaitUntil.getTime() <= dbNow.getTime() ? "timeout" : "held",
  };
}
