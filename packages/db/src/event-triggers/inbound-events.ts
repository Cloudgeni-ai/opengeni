import type { EventActor, EventSourceKind, InboundEvent } from "@opengeni/contracts";
import { and, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import * as schema from "../schema";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { timestampDate } from "../column-values";

type EventRow = typeof schema.inboundEvents.$inferSelect;

export function encodeEventCursor(at: Date, id: string): string {
  return Buffer.from(`${at.toISOString()}|${id}`, "utf8").toString("base64url");
}

export function decodeEventCursor(cursor: string | null | undefined): Cursor | null {
  if (!cursor) return null;
  const [at, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const date = at ? new Date(at) : null;
  if (
    !date ||
    !Number.isFinite(date.getTime()) ||
    !id ||
    !z.string().uuid().safeParse(id).success
  ) {
    return null;
  }
  return { at: date, id };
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
  const cursor = decodeEventCursor(options.cursor);
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const rows = await scoped
      .select({ event: schema.inboundEvents, sourceKind: schema.eventSources.kind })
      .from(schema.inboundEvents)
      .innerJoin(schema.eventSources, eq(schema.eventSources.id, schema.inboundEvents.sourceId))
      .where(
        and(
          eq(schema.inboundEvents.workspaceId, workspaceId),
          inArray(schema.inboundEvents.sourceId, options.sourceIds),
          ...(cursor
            ? [
                or(
                  lt(schema.inboundEvents.receivedAt, cursor.at),
                  and(
                    eq(schema.inboundEvents.receivedAt, cursor.at),
                    lt(schema.inboundEvents.id, cursor.id),
                  ),
                ),
              ]
            : []),
        ),
      )
      .orderBy(desc(schema.inboundEvents.receivedAt), desc(schema.inboundEvents.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      events: page.map((row) => mapEvent(row.event, row.sourceKind as EventSourceKind)),
      nextCursor:
        rows.length > limit && last
          ? encodeEventCursor(last.event.receivedAt, last.event.id)
          : null,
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

export type Cursor = { at: Date; id: string };
