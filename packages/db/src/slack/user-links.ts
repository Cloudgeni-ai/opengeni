import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceRls } from "../database";
import type { SlackBotUserLink } from "./interactions";

export async function saveSlackBotUserLink(
  db: Database,
  // The one-time onboarding hint claim is deliberately not writable here: a
  // re-link of the same Slack identity keeps whatever was already shown.
  input: Omit<
    SlackBotUserLink,
    "id" | "createdAt" | "updatedAt" | "firstTaskHintInteractionId" | "updatesMutedAt"
  >,
): Promise<SlackBotUserLink> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .insert(schema.slackBotUserLinks)
      .values(input)
      .onConflictDoUpdate({
        target: [schema.slackBotUserLinks.connectionId, schema.slackBotUserLinks.slackUserId],
        set: {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          slackTeamId: input.slackTeamId,
          subjectId: input.subjectId,
          linkedBySubjectId: input.linkedBySubjectId,
          updatedAt: sql`now()`,
        },
      })
      .returning();
    if (!row) throw new Error("Slack identity link write returned no row");
    return mapSlackBotUserLink(row);
  });
}

export async function getSlackBotUserLink(
  db: Database,
  workspaceId: string,
  connectionId: string,
  slackUserId: string,
): Promise<SlackBotUserLink | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.slackBotUserLinks)
      .where(
        and(
          eq(schema.slackBotUserLinks.workspaceId, workspaceId),
          eq(schema.slackBotUserLinks.connectionId, connectionId),
          eq(schema.slackBotUserLinks.slackUserId, slackUserId),
        ),
      )
      .limit(1);
    return row ? mapSlackBotUserLink(row) : null;
  });
}

export async function deleteSlackBotUserLink(
  db: Database,
  workspaceId: string,
  connectionId: string,
  slackUserId: string,
): Promise<boolean> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .delete(schema.slackBotUserLinks)
      .where(
        and(
          eq(schema.slackBotUserLinks.workspaceId, workspaceId),
          eq(schema.slackBotUserLinks.connectionId, connectionId),
          eq(schema.slackBotUserLinks.slackUserId, slackUserId),
        ),
      )
      .returning({ id: schema.slackBotUserLinks.id });
    return rows.length > 0;
  });
}

function mapSlackBotUserLink(row: typeof schema.slackBotUserLinks.$inferSelect): SlackBotUserLink {
  return row;
}
