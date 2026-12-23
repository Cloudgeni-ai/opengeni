import { type SQL, and, asc, desc, eq, gt, lt, lte, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { fromPostgresLosslessJson } from "../lossless-json";
import { liveSessionHistoryItem } from "../session-history-live";

/** What reading a context channel's stored text needs. */
export type ReadableContextChannel = {
  /** Literal content prefix that identifies this channel in stored history. */
  contentPrefix: string;
  read: (item: Record<string, unknown>) => string | null;
  update?: {
    contentPrefix: string;
    read: (item: Record<string, unknown>) => string | null;
    apply: (text: string, update: string) => string | null;
  };
};

/**
 * Developer messages, which hold every context channel. This must stay
 * textually identical to the predicate of session_history_items_developer_idx
 * (migration 2137), which finds a session's few developer messages without
 * reading the rest of its history.
 *
 * The position limits below cannot narrow the read by themselves: `position`
 * is numeric, numeric comparison is not leakproof, and under row security
 * PostgreSQL then checks the policy on every row of the session before it
 * compares positions. A tool call or result is never a message, so its call id
 * rules it out before its content is read.
 */
const developerHistoryItem = sql`${schema.sessionHistoryItems.toolCallId} is null
    and ${schema.sessionHistoryItems.item}->>'type' = 'message'
    and ${schema.sessionHistoryItems.item}->>'role' = 'developer'`;

function channelItem(...contentPrefixes: string[]): SQL | undefined {
  return and(
    developerHistoryItem,
    or(
      ...contentPrefixes.map(
        (prefix) => sql`starts_with(${schema.sessionHistoryItems.item}->>'content', ${prefix})`,
      ),
    ),
  );
}

/**
 * The newest item of a channel and the text the model reads from it: the
 * newest active one, or the turn's frozen one (`frozenId`, active or not).
 * For a channel with update items, the text is the newest full item at or
 * before it with every later update up to it applied, and the item is the
 * newest of either kind.
 */
export async function readSessionContextChannel(
  tx: Database,
  scope: SQL | undefined,
  channel: ReadableContextChannel,
  frozenId: string | undefined,
): Promise<{ previous: { id: string } | undefined; previousText: string | null }> {
  const columns = {
    id: schema.sessionHistoryItems.id,
    position: schema.sessionHistoryItems.position,
    item: schema.sessionHistoryItems.item,
    itemCodecVersion: schema.sessionHistoryItems.itemCodecVersion,
  };
  const decode = (row: { item: unknown; itemCodecVersion: unknown }) =>
    fromPostgresLosslessJson(
      row.item as Record<string, unknown>,
      row.itemCodecVersion as never,
    ) as Record<string, unknown>;
  const update = channel.update;
  if (!update) {
    const [previous] = await tx
      .select(columns)
      .from(schema.sessionHistoryItems)
      .where(
        and(
          scope,
          frozenId !== undefined
            ? eq(schema.sessionHistoryItems.id, frozenId)
            : and(liveSessionHistoryItem(), channelItem(channel.contentPrefix)),
        ),
      )
      .orderBy(desc(schema.sessionHistoryItems.position))
      .limit(1);
    return { previous, previousText: previous ? channel.read(decode(previous)) : null };
  }
  // The newest item of either kind (or the frozen one) bounds the fold.
  const [last] = await tx
    .select(columns)
    .from(schema.sessionHistoryItems)
    .where(
      and(
        scope,
        frozenId !== undefined
          ? eq(schema.sessionHistoryItems.id, frozenId)
          : and(liveSessionHistoryItem(), channelItem(channel.contentPrefix, update.contentPrefix)),
      ),
    )
    .orderBy(desc(schema.sessionHistoryItems.position))
    .limit(1);
  if (!last) return { previous: undefined, previousText: null };
  const lastItem = decode(last);
  const lastFull = channel.read(lastItem);
  if (lastFull !== null) return { previous: last, previousText: lastFull };
  if (update.read(lastItem) === null) return { previous: last, previousText: null };
  // A frozen item may be inactive since a compaction; the items between it
  // and its full item were live together, so read them whatever their flag.
  const live = frozenId === undefined ? liveSessionHistoryItem() : undefined;
  const [full] = await tx
    .select(columns)
    .from(schema.sessionHistoryItems)
    .where(
      and(
        scope,
        live,
        lt(schema.sessionHistoryItems.position, last.position),
        channelItem(channel.contentPrefix),
      ),
    )
    .orderBy(desc(schema.sessionHistoryItems.position))
    .limit(1);
  let text = full ? channel.read(decode(full)) : null;
  if (!full || text === null) return { previous: undefined, previousText: null };
  const updates = await tx
    .select(columns)
    .from(schema.sessionHistoryItems)
    .where(
      and(
        scope,
        live,
        gt(schema.sessionHistoryItems.position, full.position),
        lte(schema.sessionHistoryItems.position, last.position),
        channelItem(update.contentPrefix),
      ),
    )
    .orderBy(asc(schema.sessionHistoryItems.position));
  for (const row of updates) {
    const body = update.read(decode(row));
    if (body !== null) text = update.apply(text, body) ?? text;
  }
  return { previous: last, previousText: text };
}
