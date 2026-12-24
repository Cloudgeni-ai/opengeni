import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { connections } from "./connections";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

export const slackInteractionInbox = pgTable(
  "slack_interaction_inbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    providerEventId: text("provider_event_id").notNull(),
    providerMessageId: text("provider_message_id").notNull(),
    slackTeamId: text("slack_team_id").notNull(),
    slackUserId: text("slack_user_id").notNull(),
    slackChannelId: text("slack_channel_id").notNull(),
    slackMessageTs: text("slack_message_ts").notNull(),
    slackThreadTs: text("slack_thread_ts"),
    triggerKind: text("trigger_kind")
      .$type<
        | "app_mention"
        | "dm"
        | "reaction"
        | "slash_command"
        | "message_shortcut"
        | "thread_reply"
        | "block_action"
      >()
      .notNull(),
    text: text("text").notNull(),
    hasFiles: boolean("has_files").notNull().default(false),
    status: text("status")
      .$type<"pending" | "processing" | "processed" | "failed">()
      .notNull()
      .default("pending"),
    claimHolderId: uuid("claim_holder_id"),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
    attemptCount: integer("attempt_count").notNull().default(0),
    retryAt: timestamp("retry_at", { withTimezone: true }),
    lastErrorCode: text("last_error_code"),
    reactionContextCheckpoint: jsonb("reaction_context_checkpoint").$type<unknown>(),
    // Workspace routing decision, persisted on the claimed row so a retry after
    // a crash re-uses the same decision rather than re-asking. `accountId` and
    // `workspaceId` above stay HOME (the installation's credential tenancy) and
    // stay NOT NULL: `workspace_rls_visible` is strict equality, so a NULL
    // workspace would make an un-routed row invisible to every tenant including
    // its own. NULL `routeState` means "legacy / never routed" and is exactly
    // pre-routing behaviour.
    routeState: text("route_state").$type<"resolved" | "awaiting_choice" | "denied">(),
    // Deliberately no foreign key: an inbox row is short-lived and
    // definer-claimed, so a runtime re-check degrades to "ask again" while an FK
    // would hard-fail on a workspace deleted mid-flight.
    targetAccountId: uuid("target_account_id"),
    targetWorkspaceId: uuid("target_workspace_id"),
    routePromptId: uuid("route_prompt_id"),
    // A request routed to one exact Slack agent: a handoff from another chat.
    // Rechecked when processed, like the target columns above.
    targetSlackAgentId: uuid("target_slack_agent_id"),
    handoffFromInteractionId: uuid("handoff_from_interaction_id"),
    handoffFromSlackAgentId: uuid("handoff_from_slack_agent_id"),
    routePromptExpiresAt: timestamp("route_prompt_expires_at", {
      withTimezone: true,
    }),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    providerEvent: uniqueIndex("slack_interaction_inbox_provider_event_uq").on(
      table.connectionId,
      table.providerEventId,
    ),
    providerMessage: uniqueIndex("slack_interaction_inbox_provider_message_uq").on(
      table.connectionId,
      table.providerMessageId,
    ),
    pending: index("slack_interaction_inbox_pending_idx").on(
      table.status,
      table.retryAt,
      table.createdAt,
      table.id,
    ),
    // Thread-context reads (migration 1013): a mention in a mapped thread
    // attaches the untagged messages recorded since the last invocation.
    threadContext: index("slack_interaction_inbox_thread_context_idx")
      .on(table.connectionId, table.slackChannelId, table.slackThreadTs, table.createdAt.desc())
      .where(sql`${table.slackThreadTs} is not null`),
  }),
);

// Coalesced private App Home refresh authority. One row per installed Slack
// connection/user serializes provider replacement calls while allowing event
// retries and newer opens to converge on the latest requested revision.
export const slackAppHomeRefreshes = pgTable(
  "slack_app_home_refreshes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    slackTeamId: text("slack_team_id").notNull(),
    slackUserId: text("slack_user_id").notNull(),
    providerEventId: text("provider_event_id").notNull(),
    providerViewHash: text("provider_view_hash"),
    desiredRevision: integer("desired_revision").notNull().default(1),
    processedRevision: integer("processed_revision").notNull().default(0),
    claimHolderId: uuid("claim_holder_id"),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
    attemptCount: integer("attempt_count").notNull().default(0),
    retryAt: timestamp("retry_at", { withTimezone: true }),
    lastErrorCode: text("last_error_code"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    connectionUser: uniqueIndex("slack_app_home_refreshes_connection_user_uq").on(
      table.connectionId,
      table.slackUserId,
    ),
    pending: index("slack_app_home_refreshes_pending_idx")
      .on(table.retryAt, table.updatedAt, table.id)
      .where(sql`${table.processedRevision} < ${table.desiredRevision}`),
    workspaceAccount: foreignKey({
      name: "slack_app_home_refreshes_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    bounds: check(
      "slack_app_home_refreshes_bounds_check",
      sql`octet_length(${table.slackTeamId}) between 1 and 64
        and octet_length(${table.slackUserId}) between 1 and 64
        and octet_length(${table.providerEventId}) between 1 and 256
        and (${table.providerViewHash} is null
          or octet_length(${table.providerViewHash}) between 1 and 256)
        and (${table.lastErrorCode} is null
          or octet_length(${table.lastErrorCode}) between 1 and 128)`,
    ),
    revisions: check(
      "slack_app_home_refreshes_revisions_check",
      sql`${table.desiredRevision} > 0
        and ${table.processedRevision} >= 0
        and ${table.processedRevision} <= ${table.desiredRevision}
        and ${table.attemptCount} >= 0`,
    ),
    claim: check(
      "slack_app_home_refreshes_claim_check",
      sql`(${table.claimHolderId} is null) = (${table.claimExpiresAt} is null)`,
    ),
  }),
);

export const slackInteractions = pgTable(
  "slack_interactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    slackTeamId: text("slack_team_id").notNull(),
    slackChannelId: text("slack_channel_id").notNull(),
    slackThreadTs: text("slack_thread_ts").notNull(),
    routeKey: text("route_key").notNull(),
    triggeringProviderEventId: text("triggering_provider_event_id").notNull(),
    initiatingSlackUserId: text("initiating_slack_user_id"),
    owningSubjectId: text("owning_subject_id").notNull(),
    visibility: text("visibility").$type<"private" | "workspace">().notNull(),
    sessionReservationId: uuid("session_reservation_id").notNull().defaultRandom(),
    sessionId: uuid("session_id").references(() => sessions.id, {
      onDelete: "cascade",
    }),
    lastDeliveredSessionEventSequence: integer("last_delivered_session_event_sequence")
      .notNull()
      .default(0),
    deliveryClaimHolderId: uuid("delivery_claim_holder_id"),
    deliveryClaimExpiresAt: timestamp("delivery_claim_expires_at", {
      withTimezone: true,
    }),
    deliveryAttemptCount: integer("delivery_attempt_count").notNull().default(0),
    deliveryRetryAt: timestamp("delivery_retry_at", { withTimezone: true }),
    deliveryLastErrorCode: text("delivery_last_error_code"),
    ackSlackMessageTs: text("ack_slack_message_ts"),
    // Frozen once: whether this interaction's acknowledgement renders the
    // one-time onboarding hint. NULL means the decision has not been resolved.
    firstTaskHint: boolean("first_task_hint"),
    // The routed workspace's display name, frozen when the interaction binds.
    // A live lookup at post time would be wrong: a workspace rename between the
    // original post and a reconciliation makes `reconcilePostMessage`'s
    // byte-compare raise `post_reconciliation_mismatch`. NULL means no
    // per-message workspace line.
    routedWorkspaceLabel: text("routed_workspace_label"),
    // What the bound session started with (connectors, repositories, Sandbox
    // Environment), rendered once when the session binds and shown in the
    // acknowledgement. Frozen for the same byte-compare reason as the label
    // above: the session's tools and resources can change after creation.
    // NULL means no line. No longer written: new tasks do not list what they
    // started with, and older rows keep their line so a repair of an already
    // posted acknowledgement still renders the same bytes.
    sessionDefaultsLine: text("session_defaults_line"),
    // The first message's opening sentence (session link, routed workspace,
    // privacy note), rendered once when the session binds. Frozen for the same
    // byte-compare reason as the label above: the first message is re-rendered
    // on repair, on every Stop/Resume click, and when the task settles. NULL
    // means the interaction keeps the previous message format (bound before
    // this column existed, or by an older image).
    startMessageLine: text("start_message_line"),
    // The Slack agent this chat was started for, frozen when the thread binds.
    // With connection_id, a foreign key to agent_slack_installs (agent_id,
    // connection_id) ON DELETE SET NULL (slack_agent_id) (migration 1384).
    slackAgentId: uuid("slack_agent_id"),
    // The agent whose chat passed this thread on, so it is never handed back.
    handoffFromSlackAgentId: uuid("handoff_from_slack_agent_id"),
    // The latest Slack message this chat was given and who sent it. A message
    // that was itself passed on is never passed on again.
    lastInboundProviderEventId: text("last_inbound_provider_event_id"),
    lastInboundSlackUserId: text("last_inbound_slack_user_id"),
    progressCount: integer("progress_count").notNull().default(0),
    terminalDeliveryState: text("terminal_delivery_state")
      .$type<"open" | "completed" | "failed" | "cancelled" | "blocked">()
      .notNull()
      .default("open"),
    // A wake asked to reopen the delivery while it was open: a run settling at
    // or before this sequence leaves it open for the woken answer.
    deliveryReopenAfterSequence: integer("delivery_reopen_after_sequence"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    route: uniqueIndex("slack_interactions_route_uq").on(table.connectionId, table.routeKey),
    identity: uniqueIndex("slack_interactions_identity_uq").on(
      table.accountId,
      table.workspaceId,
      table.id,
    ),
    workspaceReservation: uniqueIndex("slack_interactions_workspace_reservation_uq").on(
      table.workspaceId,
      table.sessionReservationId,
    ),
    workspaceSession: uniqueIndex("slack_interactions_workspace_session_uq")
      .on(table.workspaceId, table.sessionId)
      .where(sql`${table.sessionId} is not null`),
    slackAgent: index("slack_interactions_slack_agent_idx")
      .on(table.slackAgentId, table.createdAt.desc())
      .where(sql`${table.slackAgentId} is not null`),
    delivery: index("slack_interactions_delivery_idx").on(
      table.terminalDeliveryState,
      table.deliveryRetryAt,
      table.updatedAt,
      table.id,
    ),
  }),
);

export const slackInteractionActionHandles = pgTable(
  "slack_interaction_action_handles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    interactionId: uuid("interaction_id").notNull(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    sessionEventSequence: integer("session_event_sequence").notNull(),
    actionKind: text("action_kind")
      .$type<
        | "approval_approve"
        | "approval_reject"
        | "human_input_select"
        | "human_input_skip"
        | "session_status"
        | "session_pause"
        | "session_resume"
        | "shared_result_publish"
      >()
      .notNull(),
    actionKey: text("action_key").notNull(),
    targetId: text("target_id"),
    targetValue: text("target_value"),
    authorizedSubjectId: text("authorized_subject_id").notNull(),
    authorizedSlackUserId: text("authorized_slack_user_id").notNull(),
    messageOperationId: uuid("message_operation_id").notNull(),
    status: text("status").$type<"pending" | "completed" | "stale">().notNull().default("pending"),
    result: text("result"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    interactionIdentity: foreignKey({
      columns: [table.accountId, table.workspaceId, table.interactionId],
      foreignColumns: [
        slackInteractions.accountId,
        slackInteractions.workspaceId,
        slackInteractions.id,
      ],
      name: "slack_interaction_action_handles_interaction_fk",
    }).onDelete("cascade"),
    identity: uniqueIndex("slack_interaction_action_handles_identity_uq").on(
      table.interactionId,
      table.sessionEventSequence,
      table.actionKey,
    ),
    pending: index("slack_interaction_action_handles_pending_idx").on(
      table.workspaceId,
      table.status,
      table.expiresAt,
      table.id,
    ),
  }),
);

export const slackInteractionProgressDeliveries = pgTable(
  "slack_interaction_progress_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    interactionId: uuid("interaction_id").notNull(),
    sessionEventSequence: integer("session_event_sequence").notNull(),
    slot: integer("slot").notNull(),
    operationId: uuid("operation_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    interactionIdentity: foreignKey({
      columns: [table.accountId, table.workspaceId, table.interactionId],
      foreignColumns: [
        slackInteractions.accountId,
        slackInteractions.workspaceId,
        slackInteractions.id,
      ],
      name: "slack_interaction_progress_deliveries_interaction_fk",
    }).onDelete("cascade"),
    event: uniqueIndex("slack_interaction_progress_deliveries_event_uq").on(
      table.interactionId,
      table.sessionEventSequence,
    ),
    slot: uniqueIndex("slack_interaction_progress_deliveries_slot_uq").on(
      table.interactionId,
      table.slot,
    ),
    operation: uniqueIndex("slack_interaction_progress_deliveries_operation_uq").on(
      table.workspaceId,
      table.operationId,
    ),
  }),
);

// A direct message an agent sent to a person as the Slack bot (migration
// 1922). A HOME row, with the bot connection; the sending chat may live in
// another workspace sharing the bot. The person's name is captured when the
// message is prepared; the conversation and thread once it is posted.
export const slackBotDirectMessages = pgTable(
  "slack_bot_direct_messages",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    messageId: uuid("message_id").primaryKey(),
    sessionWorkspaceId: uuid("session_workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    slackUserId: text("slack_user_id").notNull(),
    slackUserName: text("slack_user_name"),
    slackChannelId: text("slack_channel_id"),
    slackThreadTs: text("slack_thread_ts"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "slack_bot_direct_messages_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    session: foreignKey({
      name: "slack_bot_direct_messages_session_fk",
      columns: [table.sessionWorkspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    thread: index("slack_bot_direct_messages_thread_idx")
      .on(table.connectionId, table.slackChannelId, table.slackThreadTs)
      .where(sql`${table.slackChannelId} is not null`),
    sessionIndex: index("slack_bot_direct_messages_session_idx").on(
      table.sessionWorkspaceId,
      table.sessionId,
    ),
  }),
);

// Durable provider-operation identity for Opengeni Slack bot posts. The
// server-owned durable operation UUID is also Slack's client_msg_id. `pending` is
// safe to send, `provider_started` and `outcome_unknown` require provider read
// reconciliation, and only `completed` may expose the provider result.
export const slackBotPostOperations = pgTable(
  "slack_bot_post_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    operationId: uuid("operation_id").notNull(),
    clientMessageId: uuid("client_message_id").notNull(),
    targetKind: text("target_kind").$type<"channel" | "user">().notNull(),
    targetId: text("target_id").notNull(),
    requestDigest: text("request_digest").notNull(),
    status: text("status")
      .$type<"pending" | "provider_started" | "outcome_unknown" | "completed">()
      .notNull(),
    claimHolderId: uuid("claim_holder_id"),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
    claimMode: text("claim_mode").$type<"send" | "reconcile">(),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastFailureCode: text("last_failure_code"),
    slackChannelId: text("slack_channel_id"),
    slackMessageTimestamp: text("slack_message_timestamp"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceOperation: uniqueIndex("slack_bot_post_operations_workspace_operation_uq").on(
      table.workspaceId,
      table.connectionId,
      table.operationId,
    ),
    workspaceStatus: index("slack_bot_post_operations_workspace_status_idx").on(
      table.workspaceId,
      table.status,
      table.updatedAt,
    ),
    targetKindValid: check(
      "slack_bot_post_operations_target_kind_check",
      sql`${table.targetKind} in ('channel', 'user')`,
    ),
    statusValid: check(
      "slack_bot_post_operations_status_check",
      sql`${table.status} in ('pending', 'provider_started', 'outcome_unknown', 'completed')`,
    ),
    identityValid: check(
      "slack_bot_post_operations_identity_check",
      sql`${table.clientMessageId} = ${table.operationId}
        and length(${table.targetId}) between 1 and 64
        and ${table.requestDigest} ~ '^[0-9a-f]{64}$'
        and ${table.attemptCount} > 0
        and (
          (
            ${table.claimHolderId} is null
            and ${table.claimExpiresAt} is null
            and ${table.claimMode} is null
          )
          or (
            ${table.claimHolderId} is not null
            and ${table.claimExpiresAt} is not null
            and (
              (${table.claimMode} = 'send' and ${table.status} in ('pending', 'provider_started'))
              or (${table.claimMode} = 'reconcile' and ${table.status} = 'outcome_unknown')
            )
          )
        )`,
    ),
    completionValid: check(
      "slack_bot_post_operations_completion_check",
      sql`(
          ${table.status} <> 'completed'
          and ${table.slackChannelId} is null
          and ${table.slackMessageTimestamp} is null
          and ${table.completedAt} is null
        ) or (
          ${table.status} = 'completed'
          and ${table.claimHolderId} is null
          and ${table.claimExpiresAt} is null
          and ${table.slackChannelId} is not null
          and ${table.slackMessageTimestamp} is not null
          and ${table.completedAt} is not null
        )`,
    ),
  }),
);

export const slackBotUpdateOperations = pgTable(
  "slack_bot_update_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    operationId: uuid("operation_id").notNull(),
    slackChannelId: text("slack_channel_id").notNull(),
    slackMessageTimestamp: text("slack_message_timestamp").notNull(),
    requestDigest: text("request_digest").notNull(),
    status: text("status").$type<"provider_started" | "completed">().notNull(),
    claimHolderId: uuid("claim_holder_id"),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastFailureCode: text("last_failure_code"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceOperation: uniqueIndex("slack_bot_update_operations_workspace_operation_uq").on(
      table.workspaceId,
      table.connectionId,
      table.operationId,
    ),
    workspaceStatus: index("slack_bot_update_operations_workspace_status_idx").on(
      table.workspaceId,
      table.status,
      table.updatedAt,
    ),
  }),
);

export const memorySlackPublicationConfigurations = pgTable(
  "memory_slack_publication_configurations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    enabled: boolean("enabled").notNull(),
    connectionId: uuid("connection_id"),
    slackTeamId: text("slack_team_id"),
    slackChannelId: text("slack_channel_id"),
    slackChannelName: text("slack_channel_name"),
    autoImportances: text("auto_importances").array().notNull().default(["major"]),
    reviewImportances: text("review_importances").array().notNull().default(["normal"]),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceRevision: uniqueIndex(
      "memory_slack_publication_configurations_workspace_revision_uq",
    ).on(table.workspaceId, table.revision),
    workspaceCreated: index("memory_slack_publication_configurations_workspace_created_idx").on(
      table.workspaceId,
      table.revision,
    ),
    revisionValid: check(
      "memory_slack_publication_configurations_revision_check",
      sql`${table.revision} > 0`,
    ),
    destinationValid: check(
      "memory_slack_publication_configurations_destination_check",
      sql`not ${table.enabled} or (
        ${table.connectionId} is not null
        and octet_length(${table.slackTeamId}) between 1 and 64
        and octet_length(${table.slackChannelId}) between 1 and 64
      )`,
    ),
    channelNameValid: check(
      "memory_slack_publication_configurations_channel_name_check",
      sql`${table.slackChannelName} is null
        or octet_length(${table.slackChannelName}) between 1 and 256`,
    ),
    policyValid: check(
      "memory_slack_publication_configurations_policy_check",
      sql`${table.autoImportances} <@ array['major', 'normal', 'minor']::text[]
        and ${table.reviewImportances} <@ array['major', 'normal', 'minor']::text[]
        and cardinality(${table.autoImportances}) <= 3
        and cardinality(${table.reviewImportances}) <= 3
        and not (${table.autoImportances} && ${table.reviewImportances})`,
    ),
    actorValid: check(
      "memory_slack_publication_configurations_actor_check",
      sql`octet_length(${table.createdBySubjectId}) between 1 and 1024`,
    ),
  }),
);

export const memorySlackPublications = pgTable(
  "memory_slack_publications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    configurationId: uuid("configuration_id")
      .notNull()
      .references(() => memorySlackPublicationConfigurations.id, {
        onDelete: "restrict",
      }),
    configurationRevision: integer("configuration_revision").notNull(),
    connectionId: uuid("connection_id").notNull(),
    slackTeamId: text("slack_team_id").notNull(),
    slackChannelId: text("slack_channel_id").notNull(),
    sourceType: text("source_type").$type<"workspace_memory" | "durable_learning">().notNull(),
    sourceId: text("source_id").notNull(),
    sourceVersion: text("source_version"),
    sourceIdempotencyKey: text("source_idempotency_key").notNull(),
    projection: jsonb("projection").$type<Record<string, unknown>>().notNull(),
    projectionSha256: text("projection_sha256").notNull(),
    importance: text("importance").$type<"major" | "normal" | "minor">().notNull(),
    deliveryMode: text("delivery_mode").$type<"auto" | "review">().notNull(),
    state: text("state")
      .$type<
        | "review_pending"
        | "queued"
        | "delivering"
        | "retry_wait"
        | "delivered"
        | "rejected"
        | "failed"
        | "cancelled"
      >()
      .notNull(),
    operationId: uuid("operation_id").notNull(),
    initiatorKind: text("initiator_kind").$type<"human" | "agent" | "service">().notNull(),
    initiatorSubjectId: text("initiator_subject_id").notNull(),
    initiatingHumanSubjectId: text("initiating_human_subject_id"),
    sessionId: uuid("session_id"),
    turnId: uuid("turn_id"),
    attemptId: uuid("attempt_id"),
    claimHolderId: uuid("claim_holder_id"),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
    attemptCount: integer("attempt_count").notNull().default(0),
    retryAt: timestamp("retry_at", { withTimezone: true }),
    lastErrorCode: text("last_error_code"),
    slackMessageTimestamp: text("slack_message_timestamp"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    terminalAt: timestamp("terminal_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    source: uniqueIndex("memory_slack_publications_source_uq").on(
      table.workspaceId,
      table.sourceIdempotencyKey,
    ),
    operation: uniqueIndex("memory_slack_publications_operation_uq").on(
      table.workspaceId,
      table.operationId,
    ),
    claim: index("memory_slack_publications_claim_idx").on(
      table.state,
      table.retryAt,
      table.createdAt,
      table.id,
    ),
    workspaceHistory: index("memory_slack_publications_workspace_history_idx").on(
      table.workspaceId,
      table.createdAt,
      table.id,
    ),
    sourceTypeValid: check(
      "memory_slack_publications_source_type_check",
      sql`${table.sourceType} in ('workspace_memory', 'durable_learning')`,
    ),
    sourceValid: check(
      "memory_slack_publications_source_check",
      sql`octet_length(${table.sourceId}) between 1 and 1024
        and (${table.sourceVersion} is null or octet_length(${table.sourceVersion}) between 1 and 512)
        and octet_length(${table.sourceIdempotencyKey}) between 1 and 256`,
    ),
    projectionValid: check(
      "memory_slack_publications_projection_check",
      sql`jsonb_typeof(${table.projection}) = 'object'
        and octet_length(${table.projection}::text) between 2 and 8192
        and ${table.projectionSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    distributionValid: check(
      "memory_slack_publications_distribution_check",
      sql`${table.importance} in ('major', 'normal', 'minor')
        and ${table.deliveryMode} in ('auto', 'review')`,
    ),
    stateValid: check(
      "memory_slack_publications_state_check",
      sql`${table.state} in (
        'review_pending', 'queued', 'delivering', 'retry_wait',
        'delivered', 'rejected', 'failed', 'cancelled'
      )`,
    ),
    destinationValid: check(
      "memory_slack_publications_destination_check",
      sql`${table.configurationRevision} > 0
        and octet_length(${table.slackTeamId}) between 1 and 64
        and octet_length(${table.slackChannelId}) between 1 and 64`,
    ),
    initiatorValid: check(
      "memory_slack_publications_initiator_check",
      sql`${table.initiatorKind} in ('human', 'agent', 'service')
        and octet_length(${table.initiatorSubjectId}) between 1 and 1024
        and (${table.initiatingHumanSubjectId} is null
          or octet_length(${table.initiatingHumanSubjectId}) between 1 and 1024)`,
    ),
    claimValid: check(
      "memory_slack_publications_claim_check",
      sql`(${table.state} = 'delivering'
          and ${table.claimHolderId} is not null
          and ${table.claimExpiresAt} is not null
          and ${table.retryAt} is null)
        or (${table.state} = 'retry_wait'
          and ${table.claimHolderId} is null
          and ${table.claimExpiresAt} is null
          and ${table.retryAt} is not null)
        or (${table.state} not in ('delivering', 'retry_wait')
          and ${table.claimHolderId} is null
          and ${table.claimExpiresAt} is null
          and ${table.retryAt} is null)`,
    ),
    attemptValid: check("memory_slack_publications_attempt_check", sql`${table.attemptCount} >= 0`),
    errorValid: check(
      "memory_slack_publications_error_check",
      sql`${table.lastErrorCode} is null or octet_length(${table.lastErrorCode}) between 1 and 128`,
    ),
  }),
);

export const memorySlackPublicationReceipts = pgTable(
  "memory_slack_publication_receipts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    publicationId: uuid("publication_id")
      .notNull()
      .references(() => memorySlackPublications.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    kind: text("kind")
      .$type<
        | "enqueued"
        | "review_approved"
        | "review_rejected"
        | "delivery_claimed"
        | "retry_scheduled"
        | "delivered"
        | "failed"
        | "cancelled"
        | "manual_retry"
      >()
      .notNull(),
    state: text("state")
      .$type<
        | "review_pending"
        | "queued"
        | "delivering"
        | "retry_wait"
        | "delivered"
        | "rejected"
        | "failed"
        | "cancelled"
      >()
      .notNull(),
    attemptNumber: integer("attempt_number").notNull(),
    actorKind: text("actor_kind").$type<"human" | "agent" | "service">().notNull(),
    actorSubjectId: text("actor_subject_id").notNull(),
    operationId: uuid("operation_id").notNull(),
    errorCode: text("error_code"),
    retryAt: timestamp("retry_at", { withTimezone: true }),
    slackChannelId: text("slack_channel_id"),
    slackMessageTimestamp: text("slack_message_timestamp"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sequenceUnique: uniqueIndex("memory_slack_publication_receipts_sequence_uq").on(
      table.publicationId,
      table.sequence,
    ),
    workspaceHistory: index("memory_slack_publication_receipts_workspace_history_idx").on(
      table.workspaceId,
      table.publicationId,
      table.sequence,
    ),
    kindValid: check(
      "memory_slack_publication_receipts_kind_check",
      sql`${table.kind} in (
        'enqueued', 'review_approved', 'review_rejected', 'delivery_claimed',
        'retry_scheduled', 'delivered', 'failed', 'cancelled', 'manual_retry'
      )`,
    ),
    stateValid: check(
      "memory_slack_publication_receipts_state_check",
      sql`${table.state} in (
        'review_pending', 'queued', 'delivering', 'retry_wait',
        'delivered', 'rejected', 'failed', 'cancelled'
      )`,
    ),
    attemptValid: check(
      "memory_slack_publication_receipts_attempt_check",
      sql`${table.sequence} > 0 and ${table.attemptNumber} >= 0`,
    ),
    actorValid: check(
      "memory_slack_publication_receipts_actor_check",
      sql`${table.actorKind} in ('human', 'agent', 'service')
        and octet_length(${table.actorSubjectId}) between 1 and 1024`,
    ),
    errorValid: check(
      "memory_slack_publication_receipts_error_check",
      sql`${table.errorCode} is null or octet_length(${table.errorCode}) between 1 and 128`,
    ),
    providerValid: check(
      "memory_slack_publication_receipts_provider_check",
      sql`((${table.slackChannelId} is null) = (${table.slackMessageTimestamp} is null))
        and (${table.slackChannelId} is null
          or octet_length(${table.slackChannelId}) between 1 and 64)
        and (${table.slackMessageTimestamp} is null
          or octet_length(${table.slackMessageTimestamp}) between 1 and 64)`,
    ),
  }),
);

// Durable provider-operation identity for Opengeni Slack bot deletions. Slack
// has no client-supplied idempotency key for chat.delete, so an expired
// provider_started claim becomes outcome_unknown and must be reconciled before
// another mutation is admitted.
export const slackBotDeleteOperations = pgTable(
  "slack_bot_delete_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    operationId: uuid("operation_id").notNull(),
    principalType: text("principal_type").$type<"subject" | "service">().notNull(),
    principalId: text("principal_id").notNull(),
    toolName: text("tool_name").notNull(),
    channelId: text("channel_id").notNull(),
    messageTimestamp: text("message_timestamp").notNull(),
    requestDigest: text("request_digest").notNull(),
    status: text("status")
      .$type<"pending" | "provider_started" | "outcome_unknown" | "completed">()
      .notNull(),
    claimHolderId: uuid("claim_holder_id"),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastFailureCode: text("last_failure_code"),
    slackChannelId: text("slack_channel_id"),
    slackMessageTimestamp: text("slack_message_timestamp"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceOperation: uniqueIndex("slack_bot_delete_operations_workspace_operation_uq").on(
      table.workspaceId,
      table.operationId,
    ),
    workspaceStatus: index("slack_bot_delete_operations_workspace_status_idx").on(
      table.workspaceId,
      table.status,
      table.updatedAt,
    ),
    principalValid: check(
      "slack_bot_delete_operations_principal_check",
      sql`${table.principalType} in ('subject', 'service')
        and length(${table.principalId}) between 1 and 512`,
    ),
    identityValid: check(
      "slack_bot_delete_operations_identity_check",
      sql`${table.toolName} = 'slack_bot_delete_message'
        and length(${table.channelId}) between 1 and 64
        and length(${table.messageTimestamp}) between 1 and 64
        and ${table.requestDigest} ~ '^[0-9a-f]{64}$'
        and ${table.attemptCount} > 0
        and ((${table.claimHolderId} is null) = (${table.claimExpiresAt} is null))`,
    ),
    statusValid: check(
      "slack_bot_delete_operations_status_check",
      sql`${table.status} in ('pending', 'provider_started', 'outcome_unknown', 'completed')`,
    ),
    completionValid: check(
      "slack_bot_delete_operations_completion_check",
      sql`(
          ${table.status} <> 'completed'
          and ${table.slackChannelId} is null
          and ${table.slackMessageTimestamp} is null
          and ${table.completedAt} is null
        ) or (
          ${table.status} = 'completed'
          and ${table.claimHolderId} is null
          and ${table.claimExpiresAt} is null
          and ${table.slackChannelId} is not null
          and ${table.slackMessageTimestamp} is not null
          and ${table.completedAt} is not null
        )`,
    ),
  }),
);
