import { type SQL, and, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { fromPostgresLosslessJson, isStoredVerbatimAsLosslessJsonString } from "../lossless-json";

export type OwedModelUsageSettlement = {
  id: string;
  accountId: string;
  turnId: string | null;
  turnAttemptId: string | null;
  /** A fenced attempt's `turn.event.rejected_late` audit row. */
  rejected: boolean;
  /** The usage event's payload (unwrapped from a rejected audit row). */
  payload: unknown;
};

/**
 * The recorded model responses of a session (optionally one turn or one
 * attempt) whose deferred ledger writes have not finished, in
 * session order. A response's usage event (or, for a fenced attempt, its
 * `turn.event.rejected_late` audit row) records the settlement's charges and
 * the idempotency key of its last ledger write (`completionKey`); a response
 * is owed while no usage or credit ledger row has that key. One query; a
 * settled response costs one index probe per table and no write.
 *
 * The candidates, with their completion keys, are a materialized CTE so the
 * ledger anti-joins compare two plain text columns. Under row-level security
 * PostgreSQL uses a join clause as an index condition only when it is
 * leakproof, and the JSON operators that read the key out of the payload are
 * not: written in the anti-join itself, they turned each probe into a scan of
 * every usage row the tenant can see, with its row policy, per event. Every
 * idle, failure and worker-death boundary and every attempt's first model
 * request runs this read, so its cost must follow the session's own responses,
 * never the size of the ledger.
 */
export async function listOwedModelUsageSettlements(
  db: Database,
  workspaceId: string,
  input: { sessionId: string; turnId?: string; attemptId?: string },
): Promise<OwedModelUsageSettlement[]> {
  return await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    listOwedIn(scopedDb, workspaceId, input),
  );
}

/**
 * What the sweep at the end of a session's work still has to settle: the owed
 * responses recorded since `since` and after `usage_settled_sequence`, the
 * event up to which an earlier sweep found everything settled. `through` is the
 * session's newest event before the list was read. Once every listed response
 * is settled, pass it to `markModelUsageSettled`, and the next sweep reads only
 * what the session records after it.
 */
export async function listModelUsageOwedSinceSettled(
  db: Database,
  workspaceId: string,
  input: { sessionId: string; since: Date },
): Promise<{ owed: OwedModelUsageSettlement[]; through: number }> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    // Read before the list. The transaction that appends an event advances
    // `last_sequence`, so the list sees every event up to it.
    const events = schema.sessionEvents;
    const [cursor] = await scopedDb
      .select({
        through: schema.sessionEventCursors.lastSequence,
        settled: schema.sessionEventCursors.usageSettledSequence,
        // The sequence of the window's earliest event by time, to tell
        // whether the mark is inside the window. Only that: created_at is the
        // start of the transaction that appended an event, which takes its
        // sequence later, under the session's cursor lock. A writer that
        // started first can take the lock second, so events with a lower
        // sequence can still be in the window.
        windowStart: sql<number | null>`(
          select ${events.sequence} from ${events}
          where ${events.workspaceId} = ${workspaceId}::uuid
            and ${events.sessionId} = ${input.sessionId}::uuid
            and ${events.createdAt} >= ${input.since.toISOString()}::timestamptz
          order by ${events.createdAt} limit 1)`,
      })
      .from(schema.sessionEventCursors)
      .where(sessionCursor(workspaceId, input.sessionId))
      .limit(1);
    if (!cursor || cursor.windowStart === null || cursor.settled >= cursor.through) {
      return { owed: [], through: cursor?.through ?? 0 };
    }
    // Read what follows the mark. A mark from before the window (a session's
    // first sweep, a response held it back, or a run of more than a day)
    // would read the session's past, so start at the window's lowest
    // sequence instead, read through the (session, created_at) index: its
    // cost follows the window's events, not the session's history.
    let afterSequence = cursor.settled;
    if (cursor.settled < cursor.windowStart - 1) {
      // Only a plain scan of that index reads the window alone. A plan for an
      // unknown window (a cached generic one) prices it at a third of the
      // session, and a bitmap scan of the session's indexes then reads all
      // of it. Rule bitmap scans out for this read only.
      const [previous] = await rawRows<{ setting: string }>(
        scopedDb,
        sql`select current_setting('enable_bitmapscan') as setting,
            set_config('enable_bitmapscan', 'off', true)`,
      );
      const [first] = await rawRows<{ sequence: number | null }>(
        scopedDb,
        // Ordered by time, so the minimum isn't answered from a sequence
        // index by walking the session's past.
        sql`select min(window_events.sequence)::integer as "sequence" from (
            select ${events.sequence} as sequence from ${events}
            where ${events.workspaceId} = ${workspaceId}::uuid
              and ${events.sessionId} = ${input.sessionId}::uuid
              and ${events.createdAt} >= ${input.since.toISOString()}::timestamptz
            order by ${events.createdAt}
          ) window_events`,
      );
      await scopedDb.execute(
        sql`select set_config('enable_bitmapscan', ${previous?.setting ?? "on"}, true)`,
      );
      if (first && first.sequence !== null)
        afterSequence = Math.max(cursor.settled, first.sequence - 1);
    }
    const owed = await listOwedIn(scopedDb, workspaceId, { ...input, afterSequence });
    return { owed, through: cursor.through };
  });
}

/** Record that no response up to `through` is owed (see `listModelUsageOwedSinceSettled`). */
export async function markModelUsageSettled(
  db: Database,
  workspaceId: string,
  input: { sessionId: string; through: number },
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    await scopedDb
      .update(schema.sessionEventCursors)
      .set({ usageSettledSequence: input.through })
      .where(
        and(
          sessionCursor(workspaceId, input.sessionId),
          lt(schema.sessionEventCursors.usageSettledSequence, input.through),
        ),
      );
  });
}

function sessionCursor(workspaceId: string, sessionId: string) {
  return and(
    eq(schema.sessionEventCursors.workspaceId, workspaceId),
    eq(schema.sessionEventCursors.sessionId, sessionId),
  );
}

async function listOwedIn(
  scopedDb: Database,
  workspaceId: string,
  input: {
    sessionId: string;
    turnId?: string;
    attemptId?: string;
    since?: Date;
    afterSequence?: number;
  },
): Promise<OwedModelUsageSettlement[]> {
  const events = schema.sessionEvents;
  const usagePayload = sql`(case when ${events.type} = 'agent.model.usage' then ${events.payload} else ${events.payload} -> 'rejectedPayload' end)`;
  const completionKey = sql`(${usagePayload} -> 'settlement' -> 'charges' ->> 'completionKey')`;
  const filters: SQL[] = [
    eq(events.workspaceId, workspaceId),
    eq(events.sessionId, input.sessionId),
    // Implied by the branches below, whose JSON operator keeps them from
    // running before the row policy. This plain type test may, so the
    // policy's session lookup runs for these events only, not for every
    // event in the window.
    inArray(events.type, ["agent.model.usage", "turn.event.rejected_late"]),
    or(
      and(eq(events.type, "agent.model.usage"), eq(events.turnAssociation, "current")),
      and(
        eq(events.type, "turn.event.rejected_late"),
        sql`${events.payload} ->> 'rejectedType' = 'agent.model.usage'`,
      ),
    )!,
    sql`${completionKey} is not null`,
  ];
  if (input.turnId) filters.push(eq(events.turnId, input.turnId));
  if (input.attemptId) filters.push(eq(events.turnAttemptId, input.attemptId));
  if (input.afterSequence !== undefined) filters.push(gt(events.sequence, input.afterSequence));
  const rows = await rawRows<{
    id: string;
    accountId: string;
    turnId: string | null;
    turnAttemptId: string | null;
    rejected: boolean;
    payload: unknown;
    payloadCodecVersion: number | null;
  }>(
    scopedDb,
    sql`with candidates as materialized (
          select ${events.id} as id, ${events.accountId} as account_id,
            ${events.turnId} as turn_id, ${events.turnAttemptId} as turn_attempt_id,
            ${events.sequence} as sequence,
            (${events.type} <> 'agent.model.usage') as rejected,
            ${usagePayload} as payload,
            ${events.payloadCodecVersion} as payload_codec_version,
            ${completionKey} as completion_key,
            ${events.createdAt} as created_at
          from ${events}
          where ${and(...filters)}
        )
        select candidates.id::text as "id", candidates.account_id::text as "accountId",
          candidates.turn_id::text as "turnId", candidates.turn_attempt_id::text as "turnAttemptId",
          candidates.rejected as "rejected", candidates.payload as "payload",
          candidates.payload_codec_version as "payloadCodecVersion"
        from candidates
        where not exists (
            select 1 from ${schema.usageEvents}
            where ${schema.usageEvents.idempotencyKey} = candidates.completion_key
          )
          and not exists (
            select 1 from ${schema.creditLedgerEntries}
            where ${schema.creditLedgerEntries.idempotencyKey} = candidates.completion_key
          )
          ${
            // Outside the candidates, or the read may pick the index on
            // (session, created_at) and pass every event of the window.
            input.since
              ? sql`and candidates.created_at >= ${input.since.toISOString()}::timestamptz`
              : sql``
          }
        order by candidates.sequence`,
  );
  // The payload is read through SQL, so restore the logical values here: a
  // source key the codec stored encoded must reach settlement as the
  // original key, or its receipt identity is encoded a second time.
  const decoded = rows.map(({ payloadCodecVersion, ...row }) => ({
    ...row,
    payload: fromPostgresLosslessJson(row.payload, payloadCodecVersion),
  }));
  // Such a key's completion key is encoded in the payload but written to the
  // ledger as given, so the anti-join above cannot see its ledger row.
  // Check those few keys as written.
  const encodedKeys = new Map<(typeof decoded)[number], string>();
  for (const row of decoded) {
    const key = owedCompletionKey(row.payload);
    if (key !== null && !isStoredVerbatimAsLosslessJsonString(key)) encodedKeys.set(row, key);
  }
  if (encodedKeys.size === 0) return decoded;
  const keys = [...new Set(encodedKeys.values())];
  const settled = new Set(
    [
      ...(await scopedDb
        .select({ key: schema.usageEvents.idempotencyKey })
        .from(schema.usageEvents)
        .where(inArray(schema.usageEvents.idempotencyKey, keys))),
      ...(await scopedDb
        .select({ key: schema.creditLedgerEntries.idempotencyKey })
        .from(schema.creditLedgerEntries)
        .where(inArray(schema.creditLedgerEntries.idempotencyKey, keys))),
    ].map((row) => row.key),
  );
  if (settled.size === 0) return decoded;
  // Compare as the database stored both sides.
  const stored = (key: string) => Buffer.from(key, "utf8").toString("utf8");
  const settledStored = new Set([...settled].map(stored));
  return decoded.filter((row) => {
    const key = encodedKeys.get(row);
    return key === undefined || !settledStored.has(stored(key));
  });
}

function owedCompletionKey(payload: unknown): string | null {
  const settlement = (payload as { settlement?: { charges?: { completionKey?: unknown } } } | null)
    ?.settlement;
  const key = settlement?.charges?.completionKey;
  return typeof key === "string" ? key : null;
}
