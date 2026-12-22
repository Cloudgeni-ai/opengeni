import { type SQL, and, eq, gte, inArray, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { fromPostgresLosslessJson, isStoredVerbatimAsLosslessJsonString } from "../lossless-json";

/**
 * The recorded model responses of a session (optionally one turn, one attempt
 * or a recent window) whose deferred ledger writes have not finished, in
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
  input: { sessionId: string; turnId?: string; attemptId?: string; since?: Date },
): Promise<
  Array<{
    id: string;
    accountId: string;
    turnId: string | null;
    turnAttemptId: string | null;
    /** A fenced attempt's `turn.event.rejected_late` audit row. */
    rejected: boolean;
    /** The usage event's payload (unwrapped from a rejected audit row). */
    payload: unknown;
  }>
> {
  const events = schema.sessionEvents;
  const usagePayload = sql`(case when ${events.type} = 'agent.model.usage' then ${events.payload} else ${events.payload} -> 'rejectedPayload' end)`;
  const completionKey = sql`(${usagePayload} -> 'settlement' -> 'charges' ->> 'completionKey')`;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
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
    if (input.since) filters.push(gte(events.createdAt, input.since));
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
            ${completionKey} as completion_key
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
  });
}

function owedCompletionKey(payload: unknown): string | null {
  const settlement = (payload as { settlement?: { charges?: { completionKey?: unknown } } } | null)
    ?.settlement;
  const key = settlement?.charges?.completionKey;
  return typeof key === "string" ? key : null;
}
