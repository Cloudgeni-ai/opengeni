import { canonicalizePersistedHistoryItem } from "@opengeni/codex";
import { sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import type { ActiveSessionHistoryFootprint } from "../active-session-history";
import type { Database } from "../database";
import { jsonbNodeCountSql, jsonbPropertyCountSql } from "../jsonb-shape-counts";
import { fromPostgresLosslessJson, withLosslessContentWriteVersion } from "../lossless-json";
import * as schema from "../schema";

/** Conversation items of one turn, with the positions they are to have. */
export type HistoryItemsInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  modelToolOutputTruncationTokens?: number;
  items: Array<{ position: number; item: Record<string, unknown> }>;
};

export type StoredHistoryItem = Pick<
  typeof schema.sessionHistoryItems.$inferSelect,
  "position" | "turnId" | "item" | "itemCodecVersion"
>;

export function insertHistoryItems(tx: Database, input: HistoryItemsInput) {
  return tx.insert(schema.sessionHistoryItems).values(
    withLosslessContentWriteVersion(
      input.items.map((entry) => ({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        position: entry.position,
        // This is the canonical model-memory boundary. The pending-call
        // ledger and audit event may retain their separate raw/preview
        // forms, but conversation truth is always the bounded Codex form
        // without Responses output-only fields such as `status`.
        item: canonicalizePersistedHistoryItem(entry.item, input.modelToolOutputTruncationTokens),
      })),
      "item",
      "itemCodecVersion",
    ),
  );
}

/** What `insertHistoryItems` returns of each row it stored. */
export const insertedHistoryItem = {
  position: schema.sessionHistoryItems.position,
  turnId: schema.sessionHistoryItems.turnId,
  item: schema.sessionHistoryItems.item,
  itemCodecVersion: schema.sessionHistoryItems.itemCodecVersion,
  // Measured exactly as the active-history guard measures:
  // bytes of the ordered JSON text, shape of the jsonb projection
  // the insert trigger maintains.
  jsonBytes: sql<string>`octet_length(${schema.sessionHistoryItems.item}::text)`,
  jsonNodes: jsonbNodeCountSql(sql`session_history_items.item`),
  jsonProperties: jsonbPropertyCountSql(sql`session_history_items.item`),
};

/** What freshly stored items add to the active footprint. */
export function insertedHistoryFootprint(
  inserted: ReadonlyArray<{
    jsonBytes: string | number;
    jsonNodes: string | number;
    jsonProperties: string | number;
  }>,
): ActiveSessionHistoryFootprint {
  return inserted.reduce<ActiveSessionHistoryFootprint>(
    (total, row) => ({
      jsonBytes: total.jsonBytes + Number(row.jsonBytes) + 1,
      rows: total.rows + 1,
      jsonNodes: total.jsonNodes + Number(row.jsonNodes),
      jsonProperties: total.jsonProperties + Number(row.jsonProperties),
    }),
    { jsonBytes: 0, rows: 0, jsonNodes: 0, jsonProperties: 0 },
  );
}

/** Never acknowledge an item as saved when another one holds its position. */
export function assertHistoryItemsStored(
  input: HistoryItemsInput,
  stored: readonly StoredHistoryItem[],
): void {
  const byPosition = new Map(stored.map((row) => [row.position, row]));
  for (const entry of input.items) {
    const row = byPosition.get(entry.position);
    if (
      !row ||
      row.turnId !== input.turnId ||
      !isDeepStrictEqual(
        fromPostgresLosslessJson(row.item, row.itemCodecVersion),
        canonicalizePersistedHistoryItem(entry.item, input.modelToolOutputTruncationTokens),
      )
    ) {
      throw new Error(`Conversation history persistence conflict at position ${entry.position}`);
    }
  }
}
