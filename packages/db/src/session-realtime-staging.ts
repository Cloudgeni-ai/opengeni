import {
  PersonalResourceAttachmentIntent,
  type ConnectionAccountIntent,
  type PersonalResourceAttachmentIntent as PersonalResourceAttachmentIntentValue,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";

import type { Database } from "./database";
import { parseConnectionAccountIntent } from "./mcp-account-bindings";
import * as schema from "./schema";

/**
 * A voice-first chat (`startMode: "realtime"`) is created without a first
 * turn. Its create request is checked like any other, and the creator's
 * account picks and personal-resource attachment are stored on the session
 * as the initial authority a first turn would have carried. Until the chat has
 * a turn, that authority belongs to its first voice work, and only to the
 * person it was frozen for.
 */
async function sessionHasTurn(db: Database, workspaceId: string, sessionId: string) {
  const [turn] = await db
    .select({ id: schema.sessionTurns.id })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, sessionId),
      ),
    )
    .limit(1);
  return turn !== undefined;
}

/**
 * The creator's account picks for a chat that has no turn yet, when `subjectId`
 * is the person they were frozen for. Null otherwise: a later voice call, or
 * anyone else's, freezes their own accounts without these picks.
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
  if (await sessionHasTurn(db, input.workspaceId, input.sessionId)) return null;
  return intent;
}

/**
 * The creator's personal-resource attachment for the chat's first turn when
 * that turn is voice work admitted for the creator. The database function
 * that accepts it applies every check a typed first message gets (initiator,
 * authority epoch, shared-chat acknowledgement, resource ownership).
 */
export async function stagedRealtimePersonalResourceAttachment(
  db: Database,
  input: { workspaceId: string; sessionId: string; ownerSubjectId: string },
): Promise<(PersonalResourceAttachmentIntentValue & { expectedAuthorityEpoch: number }) | null> {
  const [session] = await db
    .select({
      intent: schema.sessions.initialPersonalResourceAttachmentIntent,
      createdByKind: schema.sessions.createdByKind,
      createdBySubjectId: schema.sessions.createdBySubjectId,
      authorityEpoch: schema.sessions.authorityEpoch,
    })
    .from(schema.sessions)
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.id, input.sessionId),
      ),
    )
    .limit(1);
  if (
    !session?.intent ||
    session.createdByKind !== "subject" ||
    session.createdBySubjectId !== input.ownerSubjectId
  ) {
    return null;
  }
  if (await sessionHasTurn(db, input.workspaceId, input.sessionId)) return null;
  return {
    ...PersonalResourceAttachmentIntent.parse(session.intent),
    expectedAuthorityEpoch: session.authorityEpoch,
  };
}
