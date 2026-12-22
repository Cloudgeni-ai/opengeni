import { and, eq, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import type { SlackInteractionInboxEntry, SlackInteractionTriggerKind } from "./installations";
import {
  slackRowBoolean,
  slackRowDate,
  slackRowNullableDate,
  slackRowNullableString,
  slackRowNumber,
  slackRowString,
  slackRowValue,
} from "./row-values";

export async function enqueueSlackInteractionInbox(
  db: Database,
  input: Omit<
    SlackInteractionInboxEntry,
    | "id"
    | "status"
    | "claimHolderId"
    | "claimExpiresAt"
    | "attemptCount"
    | "retryAt"
    | "lastErrorCode"
    | "reactionContextCheckpoint"
    | "processedAt"
    | "createdAt"
    | "updatedAt"
  >,
): Promise<{ inserted: boolean; entry: SlackInteractionInboxEntry }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [created] = await scopedDb
        .insert(schema.slackInteractionInbox)
        .values(input)
        .onConflictDoNothing()
        .returning();
      if (created) return { inserted: true, entry: mapSlackInteractionInbox(created) };
      const [existing] = await scopedDb
        .select()
        .from(schema.slackInteractionInbox)
        .where(
          and(
            eq(schema.slackInteractionInbox.connectionId, input.connectionId),
            or(
              eq(schema.slackInteractionInbox.providerEventId, input.providerEventId),
              eq(schema.slackInteractionInbox.providerMessageId, input.providerMessageId),
            ),
          ),
        )
        .limit(1);
      if (!existing) throw new Error("Slack inbox idempotency conflict could not be resolved");
      return { inserted: false, entry: mapSlackInteractionInbox(existing) };
    },
  );
}

export async function claimSlackInteractionInbox(
  db: Database,
  claimHolderId: string,
  claimLeaseMs: number,
): Promise<SlackInteractionInboxEntry | null> {
  const rows = await db.execute<typeof schema.slackInteractionInbox.$inferSelect>(
    sql`select * from opengeni_private.claim_slack_interaction_inbox(${claimHolderId}::uuid, ${claimLeaseMs})`,
  );
  return rows[0] ? mapSlackInteractionInbox(rows[0]) : null;
}

export async function settleSlackInteractionInbox(
  db: Database,
  input: {
    entry: Pick<SlackInteractionInboxEntry, "id" | "accountId" | "workspaceId">;
    claimHolderId: string;
    outcome: "processed" | "failed";
    errorCode?: string | null;
  },
): Promise<boolean> {
  return await withRlsContext(db, input.entry, async (scopedDb) => {
    const rows = await scopedDb
      .update(schema.slackInteractionInbox)
      .set({
        status: input.outcome,
        claimHolderId: null,
        claimExpiresAt: null,
        retryAt: null,
        reactionContextCheckpoint: null,
        processedAt: sql`now()`,
        lastErrorCode: input.errorCode ?? null,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(schema.slackInteractionInbox.id, input.entry.id),
          eq(schema.slackInteractionInbox.claimHolderId, input.claimHolderId),
          eq(schema.slackInteractionInbox.status, "processing"),
        ),
      )
      .returning({ id: schema.slackInteractionInbox.id });
    return rows.length === 1;
  });
}

export async function saveSlackInteractionInboxReactionCheckpoint(
  db: Database,
  input: {
    entry: Pick<
      SlackInteractionInboxEntry,
      "id" | "accountId" | "workspaceId" | "connectionId" | "providerEventId" | "providerMessageId"
    >;
    claimHolderId: string;
    checkpoint: unknown;
  },
): Promise<boolean> {
  return await withRlsContext(db, input.entry, async (scopedDb) => {
    const rows = await scopedDb
      .update(schema.slackInteractionInbox)
      .set({
        reactionContextCheckpoint: input.checkpoint,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(schema.slackInteractionInbox.id, input.entry.id),
          eq(schema.slackInteractionInbox.accountId, input.entry.accountId),
          eq(schema.slackInteractionInbox.workspaceId, input.entry.workspaceId),
          eq(schema.slackInteractionInbox.connectionId, input.entry.connectionId),
          eq(schema.slackInteractionInbox.providerEventId, input.entry.providerEventId),
          eq(schema.slackInteractionInbox.providerMessageId, input.entry.providerMessageId),
          eq(schema.slackInteractionInbox.triggerKind, "reaction"),
          eq(schema.slackInteractionInbox.claimHolderId, input.claimHolderId),
          eq(schema.slackInteractionInbox.status, "processing"),
        ),
      )
      .returning({ id: schema.slackInteractionInbox.id });
    return rows.length === 1;
  });
}

export async function releaseSlackInteractionInbox(
  db: Database,
  input: {
    entry: Pick<SlackInteractionInboxEntry, "id" | "accountId" | "workspaceId">;
    claimHolderId: string;
    errorCode: string;
    retryAt: Date;
  },
): Promise<boolean> {
  return await withRlsContext(db, input.entry, async (scopedDb) => {
    const rows = await scopedDb
      .update(schema.slackInteractionInbox)
      .set({
        status: "pending",
        claimHolderId: null,
        claimExpiresAt: null,
        retryAt: input.retryAt,
        lastErrorCode: input.errorCode,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(schema.slackInteractionInbox.id, input.entry.id),
          eq(schema.slackInteractionInbox.claimHolderId, input.claimHolderId),
          eq(schema.slackInteractionInbox.status, "processing"),
        ),
      )
      .returning({ id: schema.slackInteractionInbox.id });
    return rows.length === 1;
  });
}

export function mapSlackInteractionInbox(
  row: typeof schema.slackInteractionInbox.$inferSelect | Record<string, unknown>,
): SlackInteractionInboxEntry {
  return {
    id: slackRowString(row, "id", "id"),
    accountId: slackRowString(row, "accountId", "account_id"),
    workspaceId: slackRowString(row, "workspaceId", "workspace_id"),
    connectionId: slackRowString(row, "connectionId", "connection_id"),
    providerEventId: slackRowString(row, "providerEventId", "provider_event_id"),
    providerMessageId: slackRowString(row, "providerMessageId", "provider_message_id"),
    slackTeamId: slackRowString(row, "slackTeamId", "slack_team_id"),
    slackUserId: slackRowString(row, "slackUserId", "slack_user_id"),
    slackChannelId: slackRowString(row, "slackChannelId", "slack_channel_id"),
    slackMessageTs: slackRowString(row, "slackMessageTs", "slack_message_ts"),
    slackThreadTs: slackRowNullableString(row, "slackThreadTs", "slack_thread_ts"),
    triggerKind: slackRowString(row, "triggerKind", "trigger_kind") as SlackInteractionTriggerKind,
    text: slackRowString(row, "text", "text"),
    hasFiles: slackRowBoolean(row, "hasFiles", "has_files"),
    status: slackRowString(row, "status", "status") as SlackInteractionInboxEntry["status"],
    claimHolderId: slackRowNullableString(row, "claimHolderId", "claim_holder_id"),
    claimExpiresAt: slackRowNullableDate(row, "claimExpiresAt", "claim_expires_at"),
    attemptCount: slackRowNumber(row, "attemptCount", "attempt_count"),
    retryAt: slackRowNullableDate(row, "retryAt", "retry_at"),
    lastErrorCode: slackRowNullableString(row, "lastErrorCode", "last_error_code"),
    reactionContextCheckpoint:
      slackRowValue(row, "reactionContextCheckpoint", "reaction_context_checkpoint") ?? null,
    targetSlackAgentId: slackRowNullableString(row, "targetSlackAgentId", "target_slack_agent_id"),
    handoffFromInteractionId: slackRowNullableString(
      row,
      "handoffFromInteractionId",
      "handoff_from_interaction_id",
    ),
    handoffFromSlackAgentId: slackRowNullableString(
      row,
      "handoffFromSlackAgentId",
      "handoff_from_slack_agent_id",
    ),
    processedAt: slackRowNullableDate(row, "processedAt", "processed_at"),
    createdAt: slackRowDate(row, "createdAt", "created_at"),
    updatedAt: slackRowDate(row, "updatedAt", "updated_at"),
  };
}
