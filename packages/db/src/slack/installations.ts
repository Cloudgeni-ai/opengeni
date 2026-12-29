import type { ConnectionStatus, SlackInstallationBinding } from "@opengeni/contracts";
import { asc, desc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";

export type SlackInstallationRoute = {
  accountId: string;
  workspaceId: string;
  connectionId: string;
  botId: string;
  botUserId: string;
};

export class SlackInstallationBindingConflictError extends Error {
  constructor(
    readonly reason:
      | "conflicting_workspace"
      | "conflicting_principal"
      | "legacy_quarantine"
      | "stale_reinstall",
  ) {
    super(
      reason === "legacy_quarantine"
        ? "Slack team has conflicting legacy installations and is quarantined"
        : reason === "stale_reinstall"
          ? "Slack installation changed during reinstall; start again"
          : "Slack team is already bound to a different Opengeni installation",
    );
    this.name = "SlackInstallationBindingConflictError";
  }
}

type SlackInstallationBindingInspection = {
  outcome:
    | "available"
    | "same_binding"
    | "conflicting_workspace"
    | "conflicting_principal"
    | "legacy_quarantine";
  connectionId: string | null;
  connectionVersion: number | null;
};

export async function inspectSlackInstallationBindingInScope(
  db: Database,
  input: { slackTeamId: string; botId: string; botUserId: string },
): Promise<SlackInstallationBindingInspection> {
  const [row] = await db.execute<{
    outcome: SlackInstallationBindingInspection["outcome"];
    connection_id: string | null;
    connection_version: number | string | null;
  }>(
    sql`select * from opengeni_private.inspect_slack_installation_binding(
      ${input.slackTeamId}, ${input.botId}, ${input.botUserId}
    )`,
  );
  if (!row) throw new Error("Slack installation binding inspection returned no row");
  return {
    outcome: row.outcome,
    connectionId: row.connection_id,
    connectionVersion: row.connection_version == null ? null : Number(row.connection_version),
  };
}

export async function listSlackInstallationBindings(
  db: Database,
  input: { accountId: string; workspaceId: string },
): Promise<SlackInstallationBinding[]> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        binding: schema.slackInstallationBindings,
        accountName: schema.managedAccounts.name,
        workspaceName: schema.workspaces.name,
        connectionStatus: schema.connections.status,
        connectionVersion: schema.connections.version,
      })
      .from(schema.slackInstallationBindings)
      .innerJoin(
        schema.managedAccounts,
        eq(schema.managedAccounts.id, schema.slackInstallationBindings.accountId),
      )
      .innerJoin(
        schema.workspaces,
        eq(schema.workspaces.id, schema.slackInstallationBindings.workspaceId),
      )
      .innerJoin(
        schema.connections,
        eq(schema.connections.id, schema.slackInstallationBindings.connectionId),
      )
      .where(eq(schema.slackInstallationBindings.workspaceId, input.workspaceId))
      .orderBy(
        asc(schema.slackInstallationBindings.state),
        desc(schema.slackInstallationBindings.updatedAt),
        desc(schema.slackInstallationBindings.id),
      );
    return rows.map(
      ({ binding, accountName, workspaceName, connectionStatus, connectionVersion }) => ({
        id: binding.id,
        accountId: binding.accountId,
        accountName,
        workspaceId: binding.workspaceId,
        workspaceName,
        connectionId: binding.connectionId,
        connectionStatus: connectionStatus as ConnectionStatus,
        connectionVersion,
        slackTeamId: binding.slackTeamId,
        slackTeamName: binding.slackTeamName,
        botId: binding.botId,
        botUserId: binding.botUserId,
        botDisplayName: binding.botDisplayName as
          | "Opengeni"
          | "Opengeni Staging"
          | "OpenGeni"
          | "OpenGeni Staging",
        state: binding.state,
        quarantineReason: binding.quarantineReason,
        version: binding.version,
        createdAt: binding.createdAt.toISOString(),
        updatedAt: binding.updatedAt.toISOString(),
      }),
    );
  });
}

export type SlackInteractionTriggerKind =
  | "app_mention"
  | "dm"
  | "reaction"
  | "slash_command"
  | "message_shortcut"
  | "thread_reply"
  | "block_action";

export type SlackInteractionInboxEntry = {
  id: string;
  accountId: string;
  workspaceId: string;
  connectionId: string;
  providerEventId: string;
  providerMessageId: string;
  slackTeamId: string;
  slackUserId: string;
  slackChannelId: string;
  slackMessageTs: string;
  slackThreadTs: string | null;
  triggerKind: SlackInteractionTriggerKind;
  text: string;
  hasFiles: boolean;
  status: "pending" | "processing" | "processed" | "failed";
  claimHolderId: string | null;
  claimExpiresAt: Date | null;
  attemptCount: number;
  retryAt: Date | null;
  lastErrorCode: string | null;
  reactionContextCheckpoint: unknown | null;
  /** A request passed on to one exact Slack agent by another chat. */
  targetSlackAgentId?: string | null;
  handoffFromInteractionId?: string | null;
  handoffFromSlackAgentId?: string | null;
  processedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type SlackAppHomeRefresh = {
  id: string;
  accountId: string;
  workspaceId: string;
  connectionId: string;
  slackTeamId: string;
  slackUserId: string;
  providerEventId: string;
  providerViewHash: string | null;
  desiredRevision: number;
  processedRevision: number;
  claimHolderId: string | null;
  claimExpiresAt: Date | null;
  attemptCount: number;
  retryAt: Date | null;
  lastErrorCode: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type SlackInteraction = {
  id: string;
  accountId: string;
  workspaceId: string;
  connectionId: string;
  slackTeamId: string;
  slackChannelId: string;
  slackThreadTs: string;
  routeKey: string;
  triggeringProviderEventId: string;
  initiatingSlackUserId: string | null;
  owningSubjectId: string;
  visibility: "private" | "workspace";
  sessionReservationId: string;
  sessionId: string | null;
  lastDeliveredSessionEventSequence: number;
  deliveryClaimHolderId: string | null;
  deliveryClaimExpiresAt: Date | null;
  deliveryAttemptCount: number;
  deliveryRetryAt: Date | null;
  deliveryLastErrorCode: string | null;
  ackSlackMessageTs: string | null;
  /**
   * Frozen once: whether this interaction's acknowledgement renders the
   * one-time onboarding hint. `null` means the decision is unresolved.
   */
  firstTaskHint: boolean | null;
  /**
   * The routed workspace's name, frozen when the interaction bound.
   *
   * Null means "do not say where this went": either routing is off, or the
   * person had exactly one workspace to begin with, and a constant footer on
   * every message would be noise. It is frozen rather than looked up at post
   * time because a rename between the original post and a reconciliation would
   * make the ledger's byte comparison raise.
   */
  routedWorkspaceLabel: string | null;
  /**
   * One line naming what the bound session started with, frozen when the
   * session bound so an acknowledgement repair renders the same bytes. Null
   * means no line. No longer written; kept so interactions that already posted
   * it re-render identically.
   */
  sessionDefaultsLine: string | null;
  /**
   * The opening sentence of the task's first Slack message, frozen when the
   * session binds so every re-render (repair, Stop/Resume, settle) produces the
   * same bytes for the digest-bound post and update ledgers.
   *
   * Also the message-format discriminator: null means the interaction keeps the
   * format it had before this field existed (Status button, task controls card,
   * and a workspace line on every message).
   */
  startMessageLine: string | null;
  /** The Slack agent this chat was started for. Null for plain Opengeni. */
  slackAgentId: string | null;
  /** The agent whose chat passed this thread on, which it never hands back to. */
  handoffFromSlackAgentId: string | null;
  /** The latest Slack message this chat was given, and who sent it. */
  lastInboundProviderEventId: string | null;
  lastInboundSlackUserId: string | null;
  progressCount: number;
  terminalDeliveryState: "open" | "completed" | "failed" | "cancelled" | "blocked";
  createdAt: Date;
  updatedAt: Date;
};

export type SlackInteractionProgressDelivery = {
  id: string;
  accountId: string;
  workspaceId: string;
  interactionId: string;
  sessionEventSequence: number;
  slot: number;
  operationId: string;
  createdAt: Date;
};

export type SlackInteractionActionKind =
  | "approval_approve"
  | "approval_reject"
  | "human_input_select"
  | "human_input_skip"
  | "session_status"
  | "session_pause"
  | "session_resume"
  | "shared_result_publish";

export type SlackInteractionActionHandle = {
  id: string;
  accountId: string;
  workspaceId: string;
  connectionId: string;
  interactionId: string;
  sessionId: string;
  sessionEventSequence: number;
  actionKind: SlackInteractionActionKind;
  actionKey: string;
  targetId: string | null;
  targetValue: string | null;
  authorizedSubjectId: string;
  authorizedSlackUserId: string;
  messageOperationId: string;
  status: "pending" | "completed" | "stale";
  result: string | null;
  expiresAt: Date;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export async function resolveSlackInstallationRoute(
  db: Database,
  slackTeamId: string,
): Promise<SlackInstallationRoute | null> {
  const rows = await db.execute<{
    account_id: string;
    workspace_id: string;
    connection_id: string;
    bot_id: string;
    bot_user_id: string;
  }>(sql`select * from opengeni_private.resolve_slack_installation(${slackTeamId})`);
  const row = rows[0];
  return row
    ? {
        accountId: row.account_id,
        workspaceId: row.workspace_id,
        connectionId: row.connection_id,
        botId: row.bot_id,
        botUserId: row.bot_user_id,
      }
    : null;
}
