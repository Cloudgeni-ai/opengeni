/** Setup writes and row reads for Slack, for tests that check what the product stored. */
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../../src/schema";
import { withWorkspaceRls, type Database } from "../../src/database";
import { type SlackBotUserLink } from "../../src/slack/interactions";

export async function saveSlackBotUserLink(
  db: Database,
  // The one-time onboarding hint claim is deliberately not writable here: a
  // re-link of the same Slack identity keeps whatever was already shown.
  input: Omit<
    SlackBotUserLink,
    "id" | "createdAt" | "updatedAt" | "firstTaskHintInteractionId" | "updatesMutedAt"
  >,
) {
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
    return row;
  });
}

export async function getSlackBotDeleteOperation(
  db: Database,
  workspaceId: string,
  connectionId: string,
  operationId: string,
) {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.slackBotDeleteOperations)
      .where(
        and(
          eq(schema.slackBotDeleteOperations.workspaceId, workspaceId),
          eq(schema.slackBotDeleteOperations.connectionId, connectionId),
          eq(schema.slackBotDeleteOperations.operationId, operationId),
        ),
      )
      .limit(1);
    return row ?? null;
  });
}
