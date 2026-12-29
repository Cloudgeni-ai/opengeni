import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database, SessionActivityDatabase } from "../database";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import type { QueuedTurnRow } from "./types";

export async function loadQueuedTurns(
  db: Database,
  workspaceId: string,
  sessionId: string,
  lock = false,
): Promise<QueuedTurnRow[]> {
  const query = db
    .select()
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, sessionId),
        eq(schema.sessionTurns.status, "queued"),
        inArray(schema.sessionTurns.source, ["user", "api"]),
      ),
    )
    .orderBy(
      asc(schema.sessionTurns.position),
      asc(schema.sessionTurns.createdAt),
      asc(schema.sessionTurns.id),
    );
  const rows = await query;
  if (!lock || rows.length === 0) return rows;
  const locks = await lockSessionEventWriteRows(db, {
    workspaceId,
    controlLock: "already_locked",
    workspaceLock: "already_locked",
    turnIds: rows.map((row) => row.id),
  });
  const byId = new Map(locks.turns.map((row) => [row.id, row]));
  return rows.map((row) => byId.get(row.id)).filter((row): row is QueuedTurnRow => Boolean(row));
}

/**
 * Queue order for a `steer_or_send` message that steers a turn about to start
 * (accepted, not yet claimed). It goes right behind that turn and the Steers
 * already waiting for it, in the order they were sent, and ahead of later
 * Sends. The starting turn claims first and, finding this Steer pending,
 * hands over to it before its first model request, so the agent reads both
 * messages together; a leading Steer is claimed together with it.
 */
export function steerStartingTurnOrder(
  target: QueuedTurnRow,
  others: QueuedTurnRow[],
  machineOwner: string | null,
): QueuedTurnRow[] {
  // Messages waiting for a personal machine's owner never start by themselves
  // (`machine-owner-wait.ts`), so the starting turn is the first other row.
  const waits = (row: QueuedTurnRow): boolean => {
    if (machineOwner === null || row.startedAt !== null) return false;
    const causal =
      row.initiatingHumanSubjectId?.trim() ||
      (row.initiatorKind === "subject" ? row.initiatorSubjectId?.trim() : "") ||
      null;
    return causal !== machineOwner;
  };
  const starting = others.findIndex((row) => !waits(row));
  let behind = starting < 0 ? others.length : starting + 1;
  while (behind < others.length) {
    const row = others[behind]!;
    const metadata = row.metadata as Record<string, unknown> | null;
    if (metadata?.delivery !== "steer" || waits(row)) break;
    behind += 1;
  }
  return [...others.slice(0, behind), target, ...others.slice(behind)];
}

export async function normalizeQueuePositions(
  db: SessionActivityDatabase,
  workspaceId: string,
  sessionId: string,
  orderedIds: string[],
): Promise<void> {
  if (orderedIds.length > 0) {
    const orderedValues = sql.join(
      orderedIds.map((id, index) => sql`(${id}::uuid, ${index + 1}::bigint)`),
      sql`, `,
    );
    await db.execute(sql`
      with ordered(id, position) as (values ${orderedValues})
      update ${schema.sessionTurns} turn
      set position = ordered.position, updated_at = now()
      from ordered
      where turn.workspace_id = ${workspaceId}
        and turn.session_id = ${sessionId}
        and turn.id = ordered.id
        and turn.status = 'queued'
    `);
  }
  await db
    .update(schema.sessions)
    .set({
      queueHeadPosition: 0,
      queueTailPosition: orderedIds.length,
      updatedAt: new Date(),
    })
    .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)));
}
