import {
  type ChildLifecycleSystemUpdateKind,
  SessionSystemUpdatePayload,
  childTerminalResultFinalAnswerSequences,
  isChildLifecycleSystemUpdateKind,
} from "@opengeni/contracts";
import { and, asc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import * as schema from "../schema";
import {
  historicalChildReadItems,
  historicalChildReadMatches,
  logicalChildReadEvent,
} from "../child-read-reconciliation";
import { UUID_PATTERN, UUID_TEXT_PATTERN_SQL } from "../column-values";
import {
  type Database,
  rawRows,
  withSessionActivityRlsContext,
  withWorkspaceRls,
} from "../database";
import { fromPostgresLosslessJson } from "../lossless-json";
import { nestedPostgresSqlState } from "../persistence-errors";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { workspaceControlRequestLockTimeoutMs } from "../session-control/workspace-lock";
import {
  completeMeaningfulSessionEventSql,
  meaningfulSessionEventSql,
} from "../session-meaningful-events";
import { withTemporarySubjectRls } from "../subscriptions/model-restrictions";
import { STORED_PAYLOAD_KEY } from "./stored-payload";
import { terminalTurnContentPayload } from "../turn-credit-usage";
import {
  accountIdInRlsScope,
  subjectHasLiveWorkspaceAuthorityInScope,
} from "../workspace-authority";
import { POSTGRES_INT_MAX } from "./event-projection";
import { sessionPersonalStateLockKey } from "./personal-state";
import {
  CODEMODE_CHILD_ANSWER_READS_METADATA_KEY,
  CONSUMED_CHILD_ANSWERS_METADATA_KEY,
} from "./turn-metadata";

/**
 * Every child lifecycle payload carries the same `childSessionId`. Deriving the
 * set from `CHILD_LIFECYCLE_SYSTEM_UPDATE_KINDS` keeps that a compiler fact: a
 * seventh kind without the field stops compiling here instead of silently
 * dropping out of the read-fence advance.
 */
type ChildLifecycleSystemUpdatePayload = Extract<
  SessionSystemUpdatePayload,
  { type: ChildLifecycleSystemUpdateKind }
>;

function isChildLifecycleSystemUpdatePayload(
  payload: SessionSystemUpdatePayload,
): payload is ChildLifecycleSystemUpdatePayload {
  return isChildLifecycleSystemUpdateKind(payload.type);
}

/**
 * The child sessions a delivered machine-input batch reports on, deduped in
 * first-delivery order. Keyed on the child lifecycle kind set and never on an
 * orchestrator/goal shape. Callers pass the payloads the delivery loop already
 * validated, so no row is parsed twice.
 */
export function consumedChildLifecycleSessionIds(
  updates: ReadonlyArray<typeof schema.sessionSystemUpdates.$inferSelect>,
  payloadsById: ReadonlyMap<string, SessionSystemUpdatePayload>,
): ConsumedChildEvidence[] {
  const children: ConsumedChildEvidence[] = [];
  for (const update of updates) {
    if (!isChildLifecycleSystemUpdateKind(update.kind)) continue;
    const payload = payloadsById.get(update.id);
    // The row's kind and its payload discriminator are written together; narrow
    // on the discriminator so the shared field access is typed rather than cast.
    if (!payload || !isChildLifecycleSystemUpdatePayload(payload)) continue;
    // An untruncated final answer, and each goal continuation after it, is
    // exact content of one child answer event; claim still verifies every part
    // against its retained event before acknowledging.
    if (payload.type === "child_terminal_result") {
      const answer = payload.finalAnswer;
      if (answer && answer.truncated === false) {
        for (const part of [answer, ...(answer.goalContinuations ?? [])]) {
          if (part.sequence <= 0 || part.sequence > POSTGRES_INT_MAX) continue;
          children.push({
            sessionId: payload.childSessionId,
            sequence: part.sequence,
            type: "turn.completed",
            payload: { output: part.text },
          });
        }
      }
    }
    const evidence = payload.childEventEvidence;
    if (!Array.isArray(evidence) || evidence.length > 32) continue;
    for (const event of evidence) {
      if (
        event &&
        typeof event === "object" &&
        Number.isSafeInteger(event.sequence) &&
        event.sequence > 0 &&
        event.sequence <= POSTGRES_INT_MAX &&
        typeof event.type === "string" &&
        "payload" in event
      ) {
        children.push({
          sessionId: payload.childSessionId,
          sequence: event.sequence,
          type: event.type,
          payload: event.payload,
        });
      }
    }
  }
  return children;
}

export type ConsumedChildEvidence = {
  sessionId: string;
  sequence: number;
  type: string;
  payload: unknown;
};

/**
 * Acknowledge every child whose lifecycle notice this claim just turned into
 * durable model input, for the receiving turn's frozen initiating human only.
 *
 * Only complete immutable event evidence carried in the claimed payload counts.
 * A terminal status alone does not prove that the parent saw the child's answer.
 * Pure service turns and legacy notices without content evidence write nothing.
 * A complete final answer is a cumulative read watermark. Other evidence advances
 * only a contiguous meaningful prefix. The shared writer preserves newer
 * personal attention mutations, and never reads the child's current raw cursor
 * as consumption evidence. Failed/requires_action lifecycle indicators remain.
 *
 * This deliberately does NOT touch `attention_version`. That revision exists
 * only to order explicit human attention mutations against each other, and this
 * writer publishes no event, NATS invalidation, or sequence advance a browser
 * could learn from - bumping it would silently invalidate the version the rail
 * holds and turn the human's next mark-read click into a 409.
 *
 * Lock discipline: the claim transaction already owns the canonical workspace →
 * session → turn → attempt prefix for the PARENT.
 *
 * - It takes the `session-personal-state` fence with
 *   `pg_try_advisory_xact_lock_shared` and SKIPS the acknowledgment when the
 *   fence is unavailable. Membership removal (migration 0278) takes that fence
 *   EXCLUSIVELY and BEFORE the workspace/session prefix, so blocking on it here
 *   would invert the canonical order; a non-blocking probe cannot. Honouring the
 *   fence is what keeps this from being the "racing pin writer recreates personal
 *   rows after cleanup" hole 0278 exists to close, and losing the probe is a
 *   clean no-op rather than a partial write - the child simply stays unread,
 *   which is today's behaviour. Shared rather than exclusive because
 *   `listSessionsForSubject` holds the shared counterpart for its whole
 *   rail-list transaction; see the acquisition site for why exclusive would drop
 *   acknowledgments exactly when the human is watching the rail.
 * - It takes no child turn/attempt lock and no explicit child session lock.
 *   `session_pins` does carry two foreign keys to `sessions`, so each inserted
 *   row does take `FOR KEY SHARE` on the child's session row. That is safe
 *   rather than an inversion: `FOR KEY SHARE` conflicts only with `FOR UPDATE`,
 *   and every canonical session writer takes `FOR NO KEY UPDATE`, which is
 *   compatible with it.
 * - One statement inserts every child in `ORDER BY id`, matching the UUID lock
 *   ordering the rest of this file uses and the index order migration 0278
 *   deletes in, so the two cannot deadlock against each other.
 *
 * The upsert is monotone: the conflict path re-reads the committed row under its
 * own row lock and refuses to move a fence backward.
 *
 * Current authority is rechecked inside the advisory fence, so historical replay
 * after membership removal cannot recreate deleted personal state. Frozen turn
 * provenance identifies the human; the canonical live-authority resolver only
 * checks that human's still-active shared membership or exact Personal pointer,
 * and is not used to authorize a caller or grant access. No creator fallback or
 * request-derived human is accepted. Both RLS policies on `session_pins` still apply through the
 * temporary subject scope, and the insert is additionally fenced on
 * `parent_session_id`, so a payload field can never decide whose personal state
 * is mutated on an unrelated session.
 */
export async function acknowledgeConsumedChildLifecycleNotices(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    subjectId: string | null;
    childSessionIds: readonly ConsumedChildEvidence[];
  },
): Promise<void> {
  const subjectId = input.subjectId?.trim();
  if (!subjectId || input.childSessionIds.length === 0) return;
  // Payloads are evidence, not authority. Verify every complete snapshot against
  // its immutable child event before accepting the claimed model-input receipt.
  const proven = new Map<string, number[]>();
  const grouped = new Map<string, ConsumedChildEvidence[]>();
  for (const evidence of input.childSessionIds) {
    const group = grouped.get(evidence.sessionId) ?? [];
    group.push(evidence);
    grouped.set(evidence.sessionId, group);
  }
  for (const [childId, evidence] of grouped) {
    const events = await tx
      .select({
        sequence: schema.sessionEvents.sequence,
        type: schema.sessionEvents.type,
        payload: schema.sessionEvents.payload,
        payloadCodecVersion: schema.sessionEvents.payloadCodecVersion,
      })
      .from(schema.sessionEvents)
      .innerJoin(
        schema.sessions,
        and(
          eq(schema.sessions.workspaceId, schema.sessionEvents.workspaceId),
          eq(schema.sessions.id, schema.sessionEvents.sessionId),
          eq(schema.sessions.parentSessionId, input.sessionId),
        ),
      )
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, input.workspaceId),
          eq(schema.sessionEvents.sessionId, childId),
          inArray(schema.sessionEvents.sequence, [
            ...new Set(evidence.map((event) => event.sequence)),
          ]),
        ),
      );
    const bySequence = new Map(
      events.map((event) => [event.sequence, logicalChildReadEvent(event)]),
    );
    const sequences = evidence
      .filter((proof) => {
        const event = bySequence.get(proof.sequence);
        // A final answer quotes the event's content, not the `usage` written
        // with it; a bounded evidence copy carries `usage` on both sides.
        return (
          event?.type === proof.type &&
          isDeepStrictEqual(
            terminalTurnContentPayload(event.type, event.payload),
            terminalTurnContentPayload(proof.type, proof.payload),
          )
        );
      })
      .map((event) => event.sequence);
    if (sequences.length > 0) proven.set(childId, sequences);
  }
  await acknowledgeConsumedChildSequencesInTransaction(tx, {
    ...input,
    children: [...proven].map(([sessionId, sequences]) => ({ sessionId, sequences })),
  });
}

/** Internal read receipt. Call only after the complete bounded response has been
 * constructed and the exact caller attempt's frozen human reauthorized. */
export async function acknowledgeConsumedChildEvents(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    subjectId: string | null;
    children: readonly { sessionId: string; sequences: readonly number[] }[];
  },
): Promise<void> {
  await withWorkspaceRls(db, input.workspaceId, async (tx) => {
    await acknowledgeConsumedChildSequencesInTransaction(tx, input);
  });
}

const CONSUMED_CHILD_ANSWERS_MAX = 64;

const CONSUMED_CHILD_ANSWERS_TURN_WINDOW = 16;

/** The model call ids a read record keeps; longer ids are not recorded. */
const CONSUMED_CHILD_ANSWER_CALL_ID_MAX_LENGTH = 512;

type ConsumedChildAnswerEntry = {
  childSessionId: string;
  sequence: number;
  attemptId: string;
  /** The model's call id of the read whose output carried the answer. */
  callId?: string;
};

function consumedChildAnswerEntries(
  metadata: unknown,
  key: string = CONSUMED_CHILD_ANSWERS_METADATA_KEY,
): ConsumedChildAnswerEntry[] {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return [];
  const entries = (metadata as Record<string, unknown>)[key];
  if (!Array.isArray(entries)) return [];
  return entries.filter(
    (entry): entry is ConsumedChildAnswerEntry =>
      entry !== null &&
      typeof entry === "object" &&
      typeof entry.childSessionId === "string" &&
      typeof entry.attemptId === "string" &&
      Number.isSafeInteger(entry.sequence),
  );
}

/** Every child answer an idle success `child_terminal_result` reports on, or
 * null when it carries no final answer. */
function childTerminalResultAnswerParts(
  payload: unknown,
): { childSessionId: string; sequences: number[] } | null {
  const parsed = SessionSystemUpdatePayload.safeParse(payload);
  if (
    !parsed.success ||
    parsed.data.type !== "child_terminal_result" ||
    parsed.data.status !== "idle" ||
    !parsed.data.finalAnswer
  ) {
    return null;
  }
  return {
    childSessionId: parsed.data.childSessionId,
    sequences: childTerminalResultFinalAnswerSequences(parsed.data.finalAnswer),
  };
}

/**
 * The child answers the parent's model received whole, per child. A record
 * counts when its recording attempt completed its turn: the tool output that
 * carried the answer is then durable parent history. The parent's newest
 * completed turns hold such records (a child commits its result seconds after
 * the answer); a record outside that window, like a lost one, only means the
 * result is delivered normally. `attempt` also counts the records one exact
 * attempt made on its own turn: its caller proves that attempt is live, or has
 * just completed its turn in the same transaction.
 *
 * A turn can outlive the attempt that read: a provider interruption, worker
 * restart or Retry continues the same turn in a new attempt, which resumes
 * from the turn's durable history. A record by such an earlier attempt counts
 * once that history holds the read's own tool result (by the model's call id):
 * every later attempt of the turn received it. Without that result in history,
 * a record of an attempt that failed, was interrupted, or was replaced proves
 * nothing.
 *
 * A Codemode read (`CODEMODE_CHILD_ANSWER_READS_METADATA_KEY`) never counts by
 * its attempt: the script that made it may have returned only a summary. It
 * counts when a tool result in the same turn's durable history holds the
 * child's whole answer as a JSON string value, as the model received it: once
 * escaped (the read's own JSON, for example after `jq -r '.content[0].text'`)
 * or twice (the tool result as `ogtool call` prints it). Text that only
 * contains the answer, or an answer printed some other way, proves nothing and
 * the result is delivered normally.
 */
async function consumedChildAnswerSequencesTx(
  tx: Database,
  input: {
    workspaceId: string;
    parentSessionId: string;
    childSessionIds: readonly string[];
    attempt?: { turnId: string; attemptId: string };
  },
): Promise<Map<string, Set<number>>> {
  const consumed = new Map<string, Set<number>>();
  const childSessionIds = [...new Set(input.childSessionIds)].filter((id) => UUID_PATTERN.test(id));
  if (childSessionIds.length === 0) return consumed;
  const attempt =
    input.attempt &&
    UUID_PATTERN.test(input.attempt.turnId) &&
    UUID_PATTERN.test(input.attempt.attemptId)
      ? input.attempt
      : null;
  const key = CONSUMED_CHILD_ANSWERS_METADATA_KEY;
  const codemodeKey = CODEMODE_CHILD_ANSWER_READS_METADATA_KEY;
  const turns = sql`(select recent.id, recent.metadata from session_turns recent
          where recent.workspace_id = ${input.workspaceId}::uuid
            and recent.session_id = ${input.parentSessionId}::uuid
            and recent.status = 'completed'
          order by recent.position desc limit ${CONSUMED_CHILD_ANSWERS_TURN_WINDOW})
        ${
          attempt
            ? sql`union
        (select own.id, own.metadata from session_turns own
          where own.workspace_id = ${input.workspaceId}::uuid
            and own.session_id = ${input.parentSessionId}::uuid
            and own.id = ${attempt.turnId}::uuid)`
            : sql``
        }`;
  const childSessionIdList = sql.join(
    childSessionIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const rows = await rawRows<{ childSessionId: string; sequence: string | number }>(
    tx,
    sql`with turn as (${turns})
      select entry ->> 'childSessionId' as "childSessionId",
        (entry ->> 'sequence')::numeric as sequence
      from turn
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(turn.metadata -> ${key}) = 'array'
          then turn.metadata -> ${key} else '[]'::jsonb end
      ) as entry
      join session_turn_attempts attempt
        on attempt.workspace_id = ${input.workspaceId}::uuid
          and attempt.session_id = ${input.parentSessionId}::uuid
          and attempt.turn_id = turn.id
          and attempt.id = case when entry ->> 'attemptId' ~ ${UUID_TEXT_PATTERN_SQL}
            then (entry ->> 'attemptId')::uuid end
      where entry ->> 'childSessionId' in (${childSessionIdList})
        and jsonb_typeof(entry -> 'sequence') = 'number'
        and (attempt.outcome = 'completed'${
          attempt
            ? sql` or (turn.id = ${attempt.turnId}::uuid and attempt.id = ${attempt.attemptId}::uuid)`
            : sql``
        }
          or (jsonb_typeof(entry -> 'callId') = 'string' and exists (
            select 1 from session_history_items carried
            where carried.workspace_id = ${input.workspaceId}::uuid
              and carried.session_id = ${input.parentSessionId}::uuid
              and carried.turn_id = turn.id
              and carried.item_ordered ->> 'type' = 'function_call_result'
              and carried.item_ordered ->> 'callId' = entry ->> 'callId')))
      union all
      select entry ->> 'childSessionId' as "childSessionId",
        (entry ->> 'sequence')::numeric as sequence
      from turn
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(turn.metadata -> ${codemodeKey}) = 'array'
          then turn.metadata -> ${codemodeKey} else '[]'::jsonb end
      ) as entry
      -- Bind the validated identity before probing the event index. Without
      -- these fences, RLS can leave the identity as a join filter after a
      -- workspace-wide scan of completed turns.
      join lateral (
        select answer.payload from session_events answer
        where answer.workspace_id = ${input.workspaceId}::uuid
          and answer.session_id = (select case when entry ->> 'childSessionId' ~ ${UUID_TEXT_PATTERN_SQL}
            then (entry ->> 'childSessionId')::uuid end offset 0)
          and answer.sequence = (select case when entry ->> 'sequence' ~ '^[0-9]{1,9}$'
            then (entry ->> 'sequence')::integer end offset 0)
          and answer.type = 'turn.completed'
          and jsonb_typeof(answer.payload -> 'output') = 'string'
          and answer.payload ->> 'output' <> ''
        offset 0
      ) answer on true
      -- The answer as a JSON string value, escaped once more for each layer
      -- of JSON it can sit in inside a stored tool result.
      cross join lateral (select to_json(to_json(answer.payload ->> 'output')::text)::text
        as quoted) once_quoted
      cross join lateral (select substr(once_quoted.quoted, 2, length(once_quoted.quoted) - 2)
        as text) escaped_once
      cross join lateral (select substr(to_json(escaped_once.text)::text, 2,
        length(to_json(escaped_once.text)::text) - 2) as text) escaped_twice
      where entry ->> 'childSessionId' in (${childSessionIdList})
        and exists (
          select 1 from session_history_items carried
          where carried.workspace_id = ${input.workspaceId}::uuid
            and carried.session_id = ${input.parentSessionId}::uuid
            and carried.turn_id = turn.id
            and carried.item_ordered ->> 'type' = 'function_call_result'
            and (strpos(carried.item_ordered::text, escaped_once.text) > 0
              or strpos(carried.item_ordered::text, escaped_twice.text) > 0))`,
  );
  for (const row of rows) {
    const sequences = consumed.get(row.childSessionId) ?? new Set<number>();
    sequences.add(Number(row.sequence));
    consumed.set(row.childSessionId, sequences);
  }
  return consumed;
}

function childResultConsumed(
  parts: { childSessionId: string; sequences: readonly number[] },
  consumed: ReadonlyMap<string, ReadonlySet<number>>,
): boolean {
  const sequences = consumed.get(parts.childSessionId);
  return sequences !== undefined && parts.sequences.every((sequence) => sequences.has(sequence));
}

/**
 * Whether the parent's model already received every part of this successful
 * idle child result (the answer and each goal continuation it reports on)
 * whole, through a read by an attempt that completed its turn. Such a result is
 * inserted already consumed. A result that arrives while the reading attempt
 * still runs is inserted pending; that attempt's completion supersedes it.
 */
export async function childTerminalResultConsumedByParentReadTx(
  tx: Database,
  input: { workspaceId: string; parentSessionId: string; payload: unknown },
): Promise<boolean> {
  const parts = childTerminalResultAnswerParts(input.payload);
  if (!parts) return false;
  return childResultConsumed(
    parts,
    await consumedChildAnswerSequencesTx(tx, {
      workspaceId: input.workspaceId,
      parentSessionId: input.parentSessionId,
      childSessionIds: [parts.childSessionId],
    }),
  );
}

/** Ids of this parent's pending idle child results its model already received
 * whole (see `consumedChildAnswerSequencesTx`). */
export async function pendingChildResultsConsumedTx(
  tx: Database,
  input: {
    workspaceId: string;
    parentSessionId: string;
    attempt?: { turnId: string; attemptId: string };
  },
): Promise<string[]> {
  const pending = await tx
    .select({
      id: schema.sessionSystemUpdates.id,
      payload: schema.sessionSystemUpdates.payload,
      payloadCodecVersion: schema.sessionSystemUpdates.payloadCodecVersion,
    })
    .from(schema.sessionSystemUpdates)
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
        eq(schema.sessionSystemUpdates.sessionId, input.parentSessionId),
        eq(schema.sessionSystemUpdates.kind, "child_terminal_result"),
        eq(schema.sessionSystemUpdates.state, "pending"),
        eq(schema.sessionSystemUpdates.classification, "success"),
      ),
    );
  const candidates = pending.flatMap((row) => {
    const parts = childTerminalResultAnswerParts(
      fromPostgresLosslessJson(row.payload, row.payloadCodecVersion),
    );
    return parts ? [{ id: row.id, parts }] : [];
  });
  if (candidates.length === 0) return [];
  const consumed = await consumedChildAnswerSequencesTx(tx, {
    workspaceId: input.workspaceId,
    parentSessionId: input.parentSessionId,
    childSessionIds: candidates.map((candidate) => candidate.parts.childSessionId),
    ...(input.attempt ? { attempt: input.attempt } : {}),
  });
  return candidates
    .filter((candidate) => childResultConsumed(candidate.parts, consumed))
    .map((candidate) => candidate.id)
    .sort();
}

/**
 * Inside the successful completion settlement of a turn that recorded a
 * consumed child answer, by this attempt or an earlier attempt of the same
 * turn: supersede each still-pending idle child result the parent's model has
 * now received whole, before the next claim could start an inference that only
 * repeats it. The tool output that carried each answer is durable history once
 * the attempt completes (see `consumedChildAnswerSequencesTx`). The canonical
 * row stays as audit truth; the caller appends the `system.update.cancelled`
 * event.
 */
export async function supersedeChildResultsConsumedByCompletedAttemptTx(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    turnMetadata: unknown;
  },
): Promise<string[]> {
  if (
    consumedChildAnswerEntries(input.turnMetadata).length === 0 &&
    consumedChildAnswerEntries(input.turnMetadata, CODEMODE_CHILD_ANSWER_READS_METADATA_KEY)
      .length === 0
  )
    return [];
  const consumed = await pendingChildResultsConsumedTx(tx, {
    workspaceId: input.workspaceId,
    parentSessionId: input.sessionId,
    attempt: { turnId: input.turnId, attemptId: input.attemptId },
  });
  if (consumed.length === 0) return [];
  await tx
    .update(schema.sessionSystemUpdates)
    .set({ state: "superseded" })
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
        eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
        eq(schema.sessionSystemUpdates.state, "pending"),
        inArray(schema.sessionSystemUpdates.id, consumed),
      ),
    );
  return consumed;
}

/**
 * The parent's exact live attempt has just returned a direct child's complete
 * final answer to its model from a read tool. Record each such result-bearing
 * answer on the reading turn (`CONSUMED_CHILD_ANSWERS_METADATA_KEY`). Nothing
 * is superseded here: the tool output is not durable parent history until the
 * attempt completes its turn. That completion supersedes each still-pending
 * idle result whose every part was received, and a result that arrives after
 * it is inserted already consumed. A read by an attempt that then fails, is
 * interrupted, or is replaced suppresses nothing.
 *
 * The caller proves the read returned whole content to the model; this proves
 * the attempt is still the session's current one and that each sequence is a
 * direct child's result-bearing answer. A read whose answers this attempt
 * already recorded writes nothing. `callId` is the model's id for the reading
 * tool call; it lets a later attempt of the same turn, resuming from the
 * turn's durable history, prove it holds the read's output too. Metadata
 * writes take the canonical session prefix: the archive guard on a turn UPDATE
 * also locks its session, so taking only the turn first would invert
 * claim/settlement and parallel tool writers. It is best effort: a busy
 * ownership row skips it and the result is then delivered normally.
 *
 * `via: "codemode"` records a read a Codemode client of the attempt made
 * (`CODEMODE_CHILD_ANSWER_READS_METADATA_KEY`). The caller cannot prove that
 * output reached the model, so such a record counts only when the turn's
 * durable history shows it did (see `consumedChildAnswerSequencesTx`).
 */
export async function recordConsumedChildAnswers(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
    callId?: string;
    via?: "model" | "codemode";
    children: readonly { sessionId: string; sequences: readonly number[] }[];
  },
): Promise<{ recorded: number }> {
  const metadataKey =
    input.via === "codemode"
      ? CODEMODE_CHILD_ANSWER_READS_METADATA_KEY
      : CONSUMED_CHILD_ANSWERS_METADATA_KEY;
  const callId =
    input.via !== "codemode" &&
    typeof input.callId === "string" &&
    input.callId.length > 0 &&
    input.callId.length <= CONSUMED_CHILD_ANSWER_CALL_ID_MAX_LENGTH
      ? input.callId
      : undefined;
  const children = input.children
    .map((child) => ({
      sessionId: child.sessionId,
      sequences: [
        ...new Set(
          child.sequences.filter(
            (value) => Number.isSafeInteger(value) && value > 0 && value <= POSTGRES_INT_MAX,
          ),
        ),
      ],
    }))
    .filter((child) => UUID_PATTERN.test(child.sessionId) && child.sequences.length > 0);
  if (
    children.length === 0 ||
    !UUID_PATTERN.test(input.sessionId) ||
    !UUID_PATTERN.test(input.turnId) ||
    !UUID_PATTERN.test(input.attemptId)
  ) {
    return { recorded: 0 };
  }
  // Most complete reads return no child answer, and a repeated read returns
  // one this attempt already recorded. Decide both without any lock.
  const probe = await withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const answers = await tx
      .select({
        sessionId: schema.sessionEvents.sessionId,
        sequence: schema.sessionEvents.sequence,
      })
      .from(schema.sessionEvents)
      .innerJoin(
        schema.sessions,
        and(
          eq(schema.sessions.workspaceId, schema.sessionEvents.workspaceId),
          eq(schema.sessions.id, schema.sessionEvents.sessionId),
          eq(schema.sessions.parentSessionId, input.sessionId),
        ),
      )
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, input.workspaceId),
          inArray(
            schema.sessionEvents.sessionId,
            children.map((child) => child.sessionId),
          ),
          eq(schema.sessionEvents.type, "turn.completed"),
          inArray(schema.sessionEvents.sequence, [
            ...new Set(children.flatMap((child) => child.sequences)),
          ]),
          // Only a returned result-bearing answer proves consumption; a
          // commentary message or goal fact read alongside it does not.
          completeMeaningfulSessionEventSql("session_events"),
        ),
      );
    const [turn] = await tx
      .select({ metadata: schema.sessionTurns.metadata })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, input.workspaceId),
          eq(schema.sessionTurns.sessionId, input.sessionId),
          eq(schema.sessionTurns.id, input.turnId),
        ),
      )
      .limit(1);
    return { answers, metadata: turn?.metadata };
  });
  const readByChild = new Map(children.map((child) => [child.sessionId, child.sequences]));
  const unrecorded = (metadata: unknown) => {
    const recorded = consumedChildAnswerEntries(metadata, metadataKey);
    return probe.answers
      .map((answer) => ({ childSessionId: answer.sessionId, sequence: Number(answer.sequence) }))
      .filter(
        (answer) =>
          readByChild.get(answer.childSessionId)?.includes(answer.sequence) === true &&
          !recorded.some(
            (entry) =>
              entry.attemptId === input.attemptId &&
              entry.childSessionId === answer.childSessionId &&
              entry.sequence === answer.sequence,
          ),
      );
  };
  if (unrecorded(probe.metadata).length === 0) return { recorded: 0 };
  try {
    return await withSessionActivityRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (scopedDb) =>
        await scopedDb.transaction(async (tx) => {
          // A request-scoped writer never waits long on the ownership rows.
          await tx.execute(
            sql`select set_config('lock_timeout', ${`${Math.max(1, workspaceControlRequestLockTimeoutMs())}ms`}, true)`,
          );
          // 0560's BEFORE UPDATE archive guard takes the session NO KEY UPDATE
          // lock after PostgreSQL has locked the turn. Own that prefix first,
          // including the cursor, to avoid session <-> turn inversion against
          // pending results, event appends, system-update claim and settlement.
          const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
            workspaceId: input.workspaceId,
            controlLock: "none",
            sessionIds: [input.sessionId],
            turnIds: [input.turnId],
            attemptIds: [input.attemptId],
          });
          const turn = locks.turns[0];
          if (!turn || turn.accountId !== input.accountId || turn.sessionId !== input.sessionId)
            return { recorded: 0 };
          const [current] = await tx
            .select({ id: schema.sessionTurnAttempts.id })
            .from(schema.sessionTurnAttempts)
            .innerJoin(
              schema.sessions,
              and(
                eq(schema.sessions.workspaceId, schema.sessionTurnAttempts.workspaceId),
                eq(schema.sessions.id, schema.sessionTurnAttempts.sessionId),
                eq(schema.sessions.activeTurnId, input.turnId),
              ),
            )
            .where(
              and(
                eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
                eq(schema.sessionTurnAttempts.sessionId, input.sessionId),
                eq(schema.sessionTurnAttempts.turnId, input.turnId),
                eq(schema.sessionTurnAttempts.id, input.attemptId),
                eq(schema.sessionTurnAttempts.executionGeneration, input.executionGeneration),
                inArray(schema.sessionTurnAttempts.state, ["claimed", "running"]),
              ),
            )
            .limit(1);
          if (!current) return { recorded: 0 };
          const newlyRecorded = unrecorded(turn.metadata).map((answer) => ({
            ...answer,
            attemptId: input.attemptId,
            ...(callId ? { callId } : {}),
          }));
          if (newlyRecorded.length === 0) return { recorded: 0 };
          // Under the turn row lock: only this key changes, the rest of the
          // turn metadata stays exactly as committed.
          const entries = [
            ...consumedChildAnswerEntries(turn.metadata, metadataKey),
            ...newlyRecorded,
          ].slice(-CONSUMED_CHILD_ANSWERS_MAX);
          await tx
            .update(schema.sessionTurns)
            .set({
              metadata: sql`jsonb_set(coalesce(${schema.sessionTurns.metadata}, '{}'::jsonb), ${`{${metadataKey}}`}::text[], ${JSON.stringify(entries)}::jsonb)`,
            })
            .where(
              and(
                eq(schema.sessionTurns.workspaceId, input.workspaceId),
                eq(schema.sessionTurns.sessionId, input.sessionId),
                eq(schema.sessionTurns.id, input.turnId),
              ),
            );
          return { recorded: newlyRecorded.length };
        }),
    );
  } catch (error) {
    if (nestedPostgresSqlState(error) === "55P03") return { recorded: 0 };
    throw error;
  }
}

/** Bounded operator reconciliation, dry-run by default. No timestamps, session
 * creator or latest human are evidence of consumption. Unrecognized historical
 * providers/Codemode layouts remain untouched rather than guessed. */
export async function reconcileHistoricalChildReadAcknowledgments(
  db: Database,
  input: {
    workspaceId: string;
    parentSessionId: string;
    afterSequence?: number;
    limit?: number;
    apply?: boolean;
  },
): Promise<{
  scanned: number;
  provenEvents: number;
  unsupportedReceipts: number;
  nextAfter: number;
  hasMore: boolean;
  applied: boolean;
}> {
  const limit = Math.max(1, Math.min(100, input.limit ?? 50));
  return await withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const outputs = await tx
      .select()
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, input.workspaceId),
          eq(schema.sessionEvents.sessionId, input.parentSessionId),
          eq(schema.sessionEvents.type, "agent.toolCall.output"),
          gt(schema.sessionEvents.sequence, input.afterSequence ?? 0),
          isNull(schema.sessionEvents.duplicateOfEventId),
          eq(schema.sessionEvents.turnAssociation, "current"),
          sql`octet_length(${schema.sessionEvents.payload}::text) <= 262144`,
        ),
      )
      .orderBy(asc(schema.sessionEvents.sequence))
      .limit(limit + 1);
    let provenEvents = 0;
    let unsupportedReceipts = 0;
    for (const output of outputs.slice(0, limit)) {
      // One whose content is in storage counts as unsupported, and stays there.
      const stored = STORED_PAYLOAD_KEY in ((output.payload ?? {}) as object);
      const payload = stored
        ? null
        : (logicalChildReadEvent(output).payload as Record<string, unknown> | null);
      if (!output.turnId || !payload || typeof payload.id !== "string" || payload.truncation) {
        unsupportedReceipts += 1;
        continue;
      }
      const [turn] = await tx
        .select()
        .from(schema.sessionTurns)
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, input.workspaceId),
            eq(schema.sessionTurns.sessionId, input.parentSessionId),
            eq(schema.sessionTurns.id, output.turnId),
          ),
        )
        .limit(1);
      const subjectId =
        turn?.initiatingHumanSubjectId ??
        (turn?.initiatorKind === "subject" ? turn.initiatorSubjectId : null);
      if (!subjectId) {
        unsupportedReceipts += 1;
        continue;
      }
      const calls = await tx
        .select()
        .from(schema.sessionEvents)
        .where(
          and(
            eq(schema.sessionEvents.workspaceId, input.workspaceId),
            eq(schema.sessionEvents.sessionId, input.parentSessionId),
            eq(schema.sessionEvents.turnId, output.turnId),
            eq(schema.sessionEvents.type, "agent.toolCall.created"),
            eq(schema.sessionEvents.turnAssociation, "current"),
            isNull(schema.sessionEvents.duplicateOfEventId),
            lt(schema.sessionEvents.sequence, output.sequence),
            sql`${schema.sessionEvents.payload} ->> 'id' = ${payload.id}`,
            sql`octet_length(${schema.sessionEvents.payload}::text) <= 16384`,
          ),
        )
        .limit(2);
      if (calls.length !== 1 || STORED_PAYLOAD_KEY in ((calls[0]!.payload ?? {}) as object)) {
        unsupportedReceipts += 1;
        continue;
      }
      const call = logicalChildReadEvent(calls[0]!).payload as Record<string, unknown>;
      const candidates = historicalChildReadItems(call.name, call.arguments, payload.output);
      const proven: ConsumedChildEvidence[] = [];
      for (const candidate of candidates.slice(0, 100)) {
        if (
          !UUID_PATTERN.test(candidate.sessionId) ||
          !Number.isSafeInteger(candidate.item.sequence) ||
          (candidate.item.sequence as number) < 1 ||
          (candidate.item.sequence as number) > POSTGRES_INT_MAX
        )
          continue;
        const [source] = await tx
          .select({ event: schema.sessionEvents })
          .from(schema.sessionEvents)
          .innerJoin(
            schema.sessions,
            and(
              eq(schema.sessions.workspaceId, schema.sessionEvents.workspaceId),
              eq(schema.sessions.id, schema.sessionEvents.sessionId),
              eq(schema.sessions.parentSessionId, input.parentSessionId),
            ),
          )
          .where(
            and(
              eq(schema.sessionEvents.workspaceId, input.workspaceId),
              eq(schema.sessionEvents.sessionId, candidate.sessionId),
              eq(schema.sessionEvents.sequence, candidate.item.sequence as number),
              completeMeaningfulSessionEventSql("session_events"),
              sql`octet_length(${schema.sessionEvents.payload}::text) <= 262144`,
            ),
          )
          .limit(1);
        if (!source) continue;
        const logicalEvent = logicalChildReadEvent(source.event);
        if (!historicalChildReadMatches(candidate, logicalEvent)) continue;
        proven.push({
          sessionId: candidate.sessionId,
          sequence: source.event.sequence,
          type: source.event.type,
          payload: logicalEvent.payload,
        });
      }
      if (proven.length === 0) unsupportedReceipts += 1;
      provenEvents += proven.length;
      if (input.apply && proven.length > 0) {
        await acknowledgeConsumedChildLifecycleNotices(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.parentSessionId,
          subjectId,
          childSessionIds: proven,
        });
      }
    }
    return {
      scanned: Math.min(limit, outputs.length),
      provenEvents,
      unsupportedReceipts,
      nextAfter: outputs[Math.min(limit, outputs.length) - 1]?.sequence ?? input.afterSequence ?? 0,
      hasMore: outputs.length > limit,
      applied: input.apply === true,
    };
  });
}

async function acknowledgeConsumedChildSequencesInTransaction(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    subjectId: string | null;
    children: readonly { sessionId: string; sequences: readonly number[] }[];
  },
): Promise<void> {
  const subjectId = input.subjectId?.trim();
  if (!subjectId || input.children.length === 0) return;
  // SHARED, not exclusive. `listSessionsForSubject` holds the shared counterpart
  // of this fence for its whole rail-list transaction, and that list refreshes on
  // focus, online, and visibilitychange. An exclusive probe fails against a held
  // shared lock, so it would drop acknowledgments precisely while the human is
  // looking at the rail, and because `child_terminal_result` is typically a
  // child's LAST notice, a drop there leaves exactly the permanent blue dot this
  // exists to remove. Shared still conflicts with membership removal's exclusive
  // hold, which is the invariant the fence is here for, and acknowledgment
  // writers need no mutual exclusion against each other: the upsert is monotone
  // and row-locked.
  const [fence] = await rawRows<{ acquired: boolean }>(
    tx,
    sql`select pg_try_advisory_xact_lock_shared(
      hashtextextended(${sessionPersonalStateLockKey(input.workspaceId, subjectId)}, 0)
    ) as acquired`,
  );
  if (!fence?.acquired) return;
  const pins = schema.sessionPins;
  const sessions = schema.sessions;
  await withTemporarySubjectRls(tx, subjectId, async () => {
    if (
      !(await subjectHasLiveWorkspaceAuthorityInScope(tx, {
        accountId: await accountIdInRlsScope(tx),
        workspaceId: input.workspaceId,
        subjectId,
      }))
    )
      return;
    // Stable UUID order preserves the personal-row lock order. A complete final
    // answer summarizes earlier work; nonfinal filtered reads cannot skip holes.
    for (const child of [...input.children].sort((a, b) =>
      a.sessionId.localeCompare(b.sessionId),
    )) {
      const requested = [
        ...new Set(
          child.sequences.filter(
            (value) => Number.isSafeInteger(value) && value > 0 && value <= POSTGRES_INT_MAX,
          ),
        ),
      ];
      if (requested.length === 0) continue;
      const events = await tx
        .select({ sequence: schema.sessionEvents.sequence, type: schema.sessionEvents.type })
        .from(schema.sessionEvents)
        .where(
          and(
            eq(schema.sessionEvents.workspaceId, input.workspaceId),
            eq(schema.sessionEvents.sessionId, child.sessionId),
            inArray(schema.sessionEvents.sequence, requested),
            completeMeaningfulSessionEventSql("session_events"),
          ),
        );
      const sequences = events.map((event) => event.sequence);
      if (sequences.length === 0) continue; // status-only reads do not acknowledge
      const through = Math.max(...sequences);
      const finalThrough = Math.max(
        0,
        ...events.filter((event) => event.type === "turn.completed").map((event) => event.sequence),
      );
      await tx.execute(sql`
      insert into ${pins} (
        account_id, workspace_id, subject_id, session_id,
        pinned, pinned_at, version,
        acknowledged_sequence, actively_working, attention_version,
        archived, archived_at, archive_version
      )
      select
        ${sessions.accountId}, ${sessions.workspaceId}, ${subjectId}, ${sessions.id},
        -- An acknowledgment is not a pin and not an archive. Both domains stay
        -- at the absent-row projection so a concurrent pin/archive writer
        -- holding that projection stays valid.
        false, null, 0,
        least(${through}, coalesce((
          select min(unseen.sequence) - 1 from session_events unseen
          where unseen.workspace_id = ${sessions.workspaceId} and unseen.session_id = ${sessions.id}
            and unseen.sequence > greatest(
              coalesce(personal.acknowledged_sequence, 0),
              coalesce(personal.manually_unread_through, 0), ${finalThrough})
            and unseen.sequence <= ${through}
            and ${meaningfulSessionEventSql("unseen")}
            and unseen.sequence not in (${sql.join(
              sequences.map((sequence) => sql`${sequence}`),
              sql`, `,
            )})
        ), ${through})), false, 0,
        false, null, 0
      from ${sessions}
      left join ${pins} personal on personal.workspace_id = ${sessions.workspaceId}
        and personal.session_id = ${sessions.id} and personal.subject_id = ${subjectId}
      where ${and(
        eq(sessions.workspaceId, input.workspaceId),
        eq(sessions.parentSessionId, input.sessionId),
        eq(sessions.id, child.sessionId),
      )}
        and (personal.manually_unread_through is null or ${through} > personal.manually_unread_through)
      order by ${sessions.id}
      on conflict (subject_id, workspace_id, session_id) do update
        set acknowledged_sequence = excluded.acknowledged_sequence,
            manually_unread_through = null
        where ${pins.acknowledgedSequence} < excluded.acknowledged_sequence
          and (${pins.manuallyUnreadThrough} is null or excluded.acknowledged_sequence > ${pins.manuallyUnreadThrough})
    `);
    }
  });
}
