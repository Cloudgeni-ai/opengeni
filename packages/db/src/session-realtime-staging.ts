import { type ConnectionAccountIntent } from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";

import type { Database } from "./database";
import { parseConnectionAccountIntent } from "./mcp-account-bindings";
import * as schema from "./schema";

/**
 * The creator's account picks for a voice-first chat (`startMode:
 * "realtime"`) that has no turn yet, when `subjectId` is the person they were
 * frozen for. Its create request checked them like any other and stored them
 * on the session as the authority a first turn would have carried. Null
 * otherwise: a later voice call, or anyone else's, freezes their own accounts
 * without these picks.
 */
export async function stagedRealtimeConnectionAccountIntent(
  db: Database,
  input: { workspaceId: string; sessionId: string; subjectId: string },
): Promise<ConnectionAccountIntent | null> {
  const [session] = await db
    .select({ intent: schema.sessions.initialConnectionAccountIntent })
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.id, input.sessionId),
      ),
    )
    .limit(1);
  const intent = parseConnectionAccountIntent(session?.intent ?? null);
  if (
    !intent ||
    intent.principal.kind !== "subject" ||
    intent.principal.subjectId !== input.subjectId ||
    intent.selections.length === 0
  ) {
    return null;
  }
  const [turn] = await db
    .select({ id: schema.sessionTurns.id })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
      ),
    )
    .limit(1);
  return turn ? null : intent;
}
