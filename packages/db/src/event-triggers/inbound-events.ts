import type { EventActor, EventSourceKind, InboundEvent } from "@opengeni/contracts";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import * as schema from "../schema";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { timestampDate } from "../column-values";

type EventRow = typeof schema.inboundEvents.$inferSelect;

/** Where a page ended; `at` is a UTC timestamp with every digit the database keeps. */
type EventCursor = { at: string; id: string };

/**
 * The full stored time of a row, for its page's cursor. A `Date` keeps only
 * milliseconds, and rows stored in the same millisecond as a page's last one
 * would never be listed.
 */
export function eventCursorTime(receivedAt: PgColumn): SQL<string> {
  return sql<string>`to_char(${receivedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

export function encodeEventCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id}`, "utf8").toString("base64url");
}

/** Also reads the millisecond cursors that older servers handed out. */
function decodeEventCursor(cursor: string | null | undefined): EventCursor | null {
  if (!cursor) return null;
  const [at, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const date = at ? new Date(at) : null;
  if (
    !at ||
    !date ||
    !Number.isFinite(date.getTime()) ||
    !id ||
    !z.string().uuid().safeParse(id).success
  ) {
    return null;
  }
  const belowMillisecond = /\.\d{3}(\d{3})Z$/u.exec(at)?.[1] ?? "000";
  return { at: date.toISOString().replace("Z", `${belowMillisecond}Z`), id };
}

/** The rows after a cursor, newest first; everything without one. */
export function afterEventCursor(
  receivedAt: PgColumn,
  id: PgColumn,
  encoded: string | null | undefined,
): SQL | undefined {
  const cursor = decodeEventCursor(encoded);
  if (!cursor) return undefined;
  // Bound as text: the driver would round a timestamp parameter to milliseconds.
  return sql`(${receivedAt}, ${id}) < (${cursor.at}::text::timestamptz, ${cursor.id}::uuid)`;
}

function mapEvent(row: EventRow, sourceKind: EventSourceKind): InboundEvent {
  return {
    id: row.id,
    sourceId: row.sourceId,
    sourceKind,
    type: row.type,
    occurredAt: row.occurredAt.toISOString(),
    receivedAt: row.receivedAt.toISOString(),
    subject: row.subject,
    summary: row.summary,
    url: row.url,
    actor: { kind: row.actorKind as EventActor["kind"], name: row.actorName },
    data: row.data,
    dataTruncated: row.dataTruncated,
    gapBefore: row.gapBefore,
  };
}

/** Recent events of the given sources, newest first. */
export async function listInboundEvents(
  db: Database,
  workspaceId: string,
  options: { sourceIds: string[]; limit: number; cursor?: string | null },
): Promise<{ events: InboundEvent[]; nextCursor: string | null }> {
  if (options.sourceIds.length === 0) return { events: [], nextCursor: null };
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit)));
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const rows = await scoped
      .select({
        event: schema.inboundEvents,
        sourceKind: schema.eventSources.kind,
        cursorAt: eventCursorTime(schema.inboundEvents.receivedAt),
      })
      .from(schema.inboundEvents)
      .innerJoin(schema.eventSources, eq(schema.eventSources.id, schema.inboundEvents.sourceId))
      .where(
        and(
          eq(schema.inboundEvents.workspaceId, workspaceId),
          inArray(schema.inboundEvents.sourceId, options.sourceIds),
          afterEventCursor(
            schema.inboundEvents.receivedAt,
            schema.inboundEvents.id,
            options.cursor,
          ),
        ),
      )
      .orderBy(desc(schema.inboundEvents.receivedAt), desc(schema.inboundEvents.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      events: page.map((row) => mapEvent(row.event, row.sourceKind as EventSourceKind)),
      nextCursor:
        rows.length > limit && last ? encodeEventCursor(last.cursorAt, last.event.id) : null,
    };
  });
}

/** The event types a source delivered recently, most frequent first. */
export async function listRecentEventTypes(
  db: Database,
  workspaceId: string,
  sourceId: string,
  limit = 100,
): Promise<Array<{ type: string; count: number; lastReceivedAt: Date }>> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const rows = await rawRows<{
      type: string;
      count: number | string;
      last_received_at: Date | string;
    }>(
      scoped,
      sql`select type, count(*) as count, max(received_at) as last_received_at
        from inbound_events
        where workspace_id = ${workspaceId} and source_id = ${sourceId}
        group by type
        order by count(*) desc, type
        limit ${Math.max(1, Math.min(500, Math.floor(limit)))}`,
    );
    return rows.map((row) => ({
      type: row.type,
      count: Number(row.count),
      lastReceivedAt: timestampDate(row.last_received_at),
    }));
  });
}

/** Events by id, in the order asked; ids that expired or never existed are absent. */
export async function getInboundEvents(
  db: Database,
  workspaceId: string,
  eventIds: string[],
): Promise<InboundEvent[]> {
  if (eventIds.length === 0) return [];
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const rows = await scoped
      .select({ event: schema.inboundEvents, sourceKind: schema.eventSources.kind })
      .from(schema.inboundEvents)
      .innerJoin(schema.eventSources, eq(schema.eventSources.id, schema.inboundEvents.sourceId))
      .where(
        and(
          eq(schema.inboundEvents.workspaceId, workspaceId),
          inArray(schema.inboundEvents.id, eventIds),
        ),
      );
    const byId = new Map(
      rows.map((row) => [row.event.id, mapEvent(row.event, row.sourceKind as EventSourceKind)]),
    );
    return eventIds.flatMap((id) => {
      const event = byId.get(id);
      return event ? [event] : [];
    });
  });
}
