import type { SessionAvatar, SlackUserLinkAccessRequest } from "@opengeni/contracts";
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
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { connections } from "./connections";
import { workspaces } from "./workspaces";

// One durable routing authority per installed Slack team. The active partial
// unique index is the database fence that prevents a team from being routed to
// two Opengeni workspaces. Legacy ambiguous rows are retained as quarantined
// evidence instead of deleting credentials or guessing a winner.
export const slackInstallationBindings = pgTable(
  "slack_installation_bindings",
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
    slackTeamName: text("slack_team_name").notNull(),
    botId: text("bot_id").notNull(),
    botUserId: text("bot_user_id").notNull(),
    botDisplayName: text("bot_display_name").notNull(),
    state: text("state").$type<"active" | "quarantined">().notNull(),
    quarantineReason: text("quarantine_reason"),
    version: integer("version").notNull().default(1),
    createdBySubjectId: text("created_by_subject_id"),
    updatedBySubjectId: text("updated_by_subject_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    connection: uniqueIndex("slack_installation_bindings_connection_uq").on(table.connectionId),
    activeTeam: uniqueIndex("slack_installation_bindings_active_team_uq")
      .on(table.slackTeamId)
      .where(sql`${table.state} = 'active'`),
    workspaceState: index("slack_installation_bindings_workspace_state_idx").on(
      table.workspaceId,
      table.state,
      table.updatedAt,
    ),
    workspaceAccount: foreignKey({
      name: "slack_installation_bindings_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    stateValid: check(
      "slack_installation_bindings_state_check",
      sql`${table.state} in ('active', 'quarantined')`,
    ),
    quarantineConsistent: check(
      "slack_installation_bindings_quarantine_check",
      sql`(${table.state} = 'active' and ${table.quarantineReason} is null)
        or (${table.state} = 'quarantined' and length(btrim(${table.quarantineReason})) > 0)`,
    ),
    identityBounded: check(
      "slack_installation_bindings_identity_check",
      sql`octet_length(${table.slackTeamId}) between 1 and 64
        and octet_length(${table.slackTeamName}) between 1 and 256
        and octet_length(${table.botId}) between 1 and 64
        and octet_length(${table.botUserId}) between 1 and 64
        and ${table.botDisplayName} in ('Opengeni', 'Opengeni Staging', 'OpenGeni', 'OpenGeni Staging')`,
    ),
    versionPositive: check("slack_installation_bindings_version_check", sql`${table.version} > 0`),
  }),
);

/** Per Slack person and agent: the one-time "next time" hint and first use. */
export const slackAgentUserStates = pgTable(
  "slack_agent_user_states",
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
    // With connection_id, a foreign key to agent_slack_installs (agent_id,
    // connection_id) ON DELETE CASCADE (migration 1385).
    slackAgentId: uuid("slack_agent_id").notNull(),
    slackUserId: text("slack_user_id").notNull(),
    hintInteractionId: uuid("hint_interaction_id"),
    /** The open-agent chat that showed this person the visibility notice. */
    openNoticeInteractionId: uuid("open_notice_interaction_id"),
    firstUsedAt: timestamp("first_used_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // 1398: per installation (1440 dropped the per-agent key).
    installUser: uniqueIndex("slack_agent_user_states_install_user_uq").on(
      table.connectionId,
      table.slackAgentId,
      table.slackUserId,
    ),
    workspaceAccount: foreignKey({
      name: "slack_agent_user_states_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    user: index("slack_agent_user_states_user_idx").on(table.connectionId, table.slackUserId),
    bounded: check(
      "slack_agent_user_states_bounds_check",
      sql`octet_length(${table.slackUserId}) between 1 and 64`,
    ),
  }),
);

/** A Slack agent a chat proposed from Slack; a workspace admin confirms it on the card. */
export const slackAgentProposals = pgTable(
  "slack_agent_proposals",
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
    targetAccountId: uuid("target_account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    targetWorkspaceId: uuid("target_workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    proposedBySessionId: uuid("proposed_by_session_id").notNull(),
    proposedBySlackUserId: text("proposed_by_slack_user_id"),
    slackChannelId: text("slack_channel_id").notNull(),
    slackThreadTs: text("slack_thread_ts").notNull(),
    slackMessageTs: text("slack_message_ts"),
    messageOperationId: uuid("message_operation_id").notNull(),
    name: text("name").notNull(),
    nameKey: text("name_key").notNull(),
    description: text("description").notNull(),
    avatar: jsonb("avatar").$type<SessionAvatar>().notNull(),
    instructions: text("instructions").notNull().default(""),
    status: text("status")
      .$type<"pending" | "creating" | "created" | "cancelled">()
      .notNull()
      .default("pending"),
    // With connection_id, a foreign key to agent_slack_installs (agent_id,
    // connection_id) ON DELETE SET NULL (created_slack_agent_id) (migration 1386).
    createdSlackAgentId: uuid("created_slack_agent_id"),
    decidedBySubjectId: text("decided_by_subject_id"),
    decidedBySlackUserId: text("decided_by_slack_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "slack_agent_proposals_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    targetWorkspaceAccount: foreignKey({
      name: "slack_agent_proposals_target_workspace_account_fk",
      columns: [table.targetWorkspaceId, table.targetAccountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspace: index("slack_agent_proposals_workspace_idx").on(table.workspaceId),
    target: index("slack_agent_proposals_target_idx").on(table.targetWorkspaceId),
    createdAgent: index("slack_agent_proposals_created_agent_idx")
      .on(table.createdSlackAgentId)
      .where(sql`${table.createdSlackAgentId} is not null`),
    sameAccount: check(
      "slack_agent_proposals_same_account_check",
      sql`${table.targetAccountId} = ${table.accountId}`,
    ),
    status: check(
      "slack_agent_proposals_status_check",
      sql`${table.status} in ('pending', 'creating', 'created', 'cancelled')`,
    ),
    bounded: check(
      "slack_agent_proposals_bounds_check",
      sql`octet_length(${table.slackTeamId}) between 1 and 64
        and (${table.proposedBySlackUserId} is null or octet_length(${table.proposedBySlackUserId}) between 1 and 64)
        and octet_length(${table.slackChannelId}) between 1 and 64
        and octet_length(${table.slackThreadTs}) between 1 and 64
        and (${table.slackMessageTs} is null or octet_length(${table.slackMessageTs}) between 1 and 64)
        and char_length(btrim(${table.name})) between 1 and 80
        and char_length(${table.nameKey}) between 1 and 80
        and char_length(btrim(${table.description})) between 1 and 200
        and jsonb_typeof(${table.avatar}) = 'object'
        and pg_column_size(${table.avatar}) <= 4096
        and char_length(${table.instructions}) <= 8000
        and (${table.decidedBySubjectId} is null or octet_length(${table.decidedBySubjectId}) between 1 and 1024)
        and (${table.decidedBySlackUserId} is null or octet_length(${table.decidedBySlackUserId}) between 1 and 64)`,
    ),
  }),
);

/** The message an open Ask form came from (message shortcut), until it is submitted. */
export const slackAskForms = pgTable(
  "slack_ask_forms",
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
    slackChannelId: text("slack_channel_id").notNull(),
    slackMessageTs: text("slack_message_ts").notNull(),
    slackThreadTs: text("slack_thread_ts"),
    providerEventId: text("provider_event_id").notNull(),
    messageText: text("message_text").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "slack_ask_forms_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    expiry: index("slack_ask_forms_expiry_idx").on(table.connectionId, table.expiresAt),
    bounded: check(
      "slack_ask_forms_bounds_check",
      sql`octet_length(${table.slackTeamId}) between 1 and 64
        and octet_length(${table.slackUserId}) between 1 and 64
        and octet_length(${table.slackChannelId}) between 1 and 64
        and octet_length(${table.slackMessageTs}) between 1 and 64
        and (${table.slackThreadTs} is null or octet_length(${table.slackThreadTs}) between 1 and 64)
        and octet_length(${table.providerEventId}) between 1 and 300
        and octet_length(${table.messageText}) between 1 and 32000`,
    ),
  }),
);

/** Per Slack installation (HOME tenancy): the organization admin's update-message choices. */
export const slackAgentUpdateSettings = pgTable(
  "slack_agent_update_settings",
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
    updatesEnabled: boolean("updates_enabled").notNull().default(false),
    channelPostsOnly: boolean("channel_posts_only").notNull().default(false),
    /** Where new agents are introduced by default (1235). */
    announcementChannelId: text("announcement_channel_id"),
    updatesEnabledAt: timestamp("updates_enabled_at", { withTimezone: true }),
    updatedBySubjectId: text("updated_by_subject_id"),
    sweepHolder: uuid("sweep_holder"),
    sweepLeaseUntil: timestamp("sweep_lease_until", { withTimezone: true }),
    lastSweptAt: timestamp("last_swept_at", { withTimezone: true }),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    connection: unique("slack_agent_update_settings_connection_uq").on(table.connectionId),
    workspaceAccount: foreignKey({
      name: "slack_agent_update_settings_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    account: index("slack_agent_update_settings_account_idx").on(table.accountId),
    bounded: check(
      "slack_agent_update_settings_bounds_check",
      sql`(${table.updatedBySubjectId} is null or octet_length(${table.updatedBySubjectId}) between 1 and 1024) and ${table.version} > 0`,
    ),
  }),
);

/** Channels a Slack agent's intro was posted in (1235). HOME-owned. */
export const slackAgentIntroPosts = pgTable(
  "slack_agent_intro_posts",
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
    // With connection_id, a foreign key to agent_slack_installs (agent_id,
    // connection_id) ON DELETE CASCADE (migration 1387).
    slackAgentId: uuid("slack_agent_id").notNull(),
    slackChannelId: text("slack_channel_id").notNull(),
    postedBySubjectId: text("posted_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // 1399: per installation (1441 dropped the per-agent key).
    installChannel: uniqueIndex("slack_agent_intro_posts_install_channel_uq").on(
      table.connectionId,
      table.slackAgentId,
      table.slackChannelId,
    ),
    workspaceAccount: foreignKey({
      name: "slack_agent_intro_posts_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    account: index("slack_agent_intro_posts_account_idx").on(table.accountId),
    workspace: index("slack_agent_intro_posts_workspace_idx").on(table.workspaceId),
    connection: index("slack_agent_intro_posts_connection_idx").on(table.connectionId),
    bounded: check(
      "slack_agent_intro_posts_bounds_check",
      sql`octet_length(${table.slackChannelId}) between 1 and 64 and octet_length(${table.postedBySubjectId}) between 1 and 1024`,
    ),
  }),
);

/**
 * A Slack chat suggested asking an agent after answering one Slack message
 * (1235). HOME-owned. Delivery posts it after the answer; its button re-sends
 * that message to the agent for whoever clicks it.
 */
export const slackAgentSuggestions = pgTable(
  "slack_agent_suggestions",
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
    // With connection_id, a foreign key to agent_slack_installs (agent_id,
    // connection_id) ON DELETE CASCADE (migration 1388).
    slackAgentId: uuid("slack_agent_id").notNull(),
    interactionId: uuid("interaction_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    providerEventId: text("provider_event_id").notNull(),
    slackTeamId: text("slack_team_id").notNull(),
    slackUserId: text("slack_user_id").notNull(),
    slackChannelId: text("slack_channel_id").notNull(),
    slackThreadTs: text("slack_thread_ts").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    turn: unique("slack_agent_suggestions_turn_uq").on(table.interactionId, table.turnId),
    workspaceAccount: foreignKey({
      name: "slack_agent_suggestions_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    agent: index("slack_agent_suggestions_agent_idx").on(table.slackAgentId),
    account: index("slack_agent_suggestions_account_idx").on(table.accountId),
    workspace: index("slack_agent_suggestions_workspace_idx").on(table.workspaceId),
    connection: index("slack_agent_suggestions_connection_idx").on(table.connectionId),
    bounded: check(
      "slack_agent_suggestions_bounds_check",
      sql`octet_length(${table.providerEventId}) between 1 and 512 and octet_length(${table.slackTeamId}) between 1 and 64 and octet_length(${table.slackUserId}) between 1 and 64 and octet_length(${table.slackChannelId}) between 1 and 64 and octet_length(${table.slackThreadTs}) between 1 and 64`,
    ),
  }),
);

/** Per Slack person: cached profile facts and which update messages they were sent. */
export const slackAgentUpdateRecipients = pgTable(
  "slack_agent_update_recipients",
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
    slackUserId: text("slack_user_id").notNull(),
    tz: text("tz"),
    tzOffset: integer("tz_offset"),
    profileState: text("profile_state").$type<
      "eligible" | "guest" | "external" | "deactivated" | "bot"
    >(),
    profileCheckedAt: timestamp("profile_checked_at", { withTimezone: true }),
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
    lastKind: text("last_kind").$type<"welcome" | "update" | "dormant">(),
    welcomeSentAt: timestamp("welcome_sent_at", { withTimezone: true }),
    dormantSentAt: timestamp("dormant_sent_at", { withTimezone: true }),
    announcedAgentIds: uuid("announced_agent_ids")
      .array()
      .notNull()
      .default(sql`'{}'`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    user: unique("slack_agent_update_recipients_user_uq").on(table.connectionId, table.slackUserId),
    workspaceAccount: foreignKey({
      name: "slack_agent_update_recipients_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);

/** Each update message: what went to whom, under a deterministic post operation id. */
export const slackAgentUpdateDeliveries = pgTable(
  "slack_agent_update_deliveries",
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
    slackUserId: text("slack_user_id").notNull(),
    kind: text("kind").$type<"welcome" | "update" | "dormant">().notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    operationId: uuid("operation_id").notNull(),
    agentIds: uuid("agent_ids")
      .array()
      .notNull()
      .default(sql`'{}'`),
    text: text("text").notNull(),
    blocks: jsonb("blocks").$type<unknown[]>().notNull(),
    state: text("state").$type<"pending" | "sent" | "failed">().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    slackChannelId: text("slack_channel_id"),
    slackMessageTs: text("slack_message_ts"),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
  },
  (table) => ({
    dedupe: unique("slack_agent_update_deliveries_dedupe_uq").on(
      table.connectionId,
      table.dedupeKey,
    ),
    operation: unique("slack_agent_update_deliveries_operation_uq").on(table.operationId),
    workspaceAccount: foreignKey({
      name: "slack_agent_update_deliveries_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    pending: index("slack_agent_update_deliveries_pending_idx")
      .on(table.connectionId, table.nextAttemptAt)
      .where(sql`state = 'pending'`),
  }),
);

/**
 * Per-channel Slack workspace routing within one organization.
 *
 * HOME tenancy (`accountId`/`workspaceId`) is the installation binding's own
 * workspace: it owns the bot credential every provider call is fenced on. The
 * TARGET (`targetAccountId`/`targetWorkspaceId`) is where the session, its
 * grant, and its events live. `slack_channel_routes_same_account_check` keeps
 * both sides in one organization; cross-organization routing is out of scope.
 *
 * The row is the durable ask-once memory: once a human picks in the Slack
 * picker, or an admin sets it in the web sheet, later messages in that channel
 * never ask again.
 */
export const slackChannelRoutes = pgTable(
  "slack_channel_routes",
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
    targetAccountId: uuid("target_account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    targetWorkspaceId: uuid("target_workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    decidedBySubjectId: text("decided_by_subject_id").notNull(),
    decidedBySlackUserId: text("decided_by_slack_user_id").notNull(),
    source: text("source").$type<"picker" | "admin">().notNull(),
    // Set when the channel's answer is a Slack agent rather than plain Opengeni
    // in the target workspace. The target then equals the agent's own target.
    // With connection_id, a foreign key to agent_slack_installs (agent_id,
    // connection_id) ON DELETE CASCADE (migration 1383).
    slackAgentId: uuid("slack_agent_id"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    channel: unique("slack_channel_routes_channel_uq").on(table.connectionId, table.slackChannelId),
    workspaceAccount: foreignKey({
      name: "slack_channel_routes_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    targetWorkspaceAccount: foreignKey({
      name: "slack_channel_routes_target_workspace_account_fk",
      columns: [table.targetWorkspaceId, table.targetAccountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    target: index("slack_channel_routes_target_idx").on(table.targetWorkspaceId, table.slackTeamId),
    sameAccount: check(
      "slack_channel_routes_same_account_check",
      sql`${table.targetAccountId} = ${table.accountId}`,
    ),
    bounded: check(
      "slack_channel_routes_bounds_check",
      sql`octet_length(${table.slackTeamId}) between 1 and 64
        and octet_length(${table.slackChannelId}) between 1 and 64
        and octet_length(${table.decidedBySubjectId}) between 1 and 1024
        and octet_length(${table.decidedBySlackUserId}) between 1 and 64
        and ${table.source} in ('picker', 'admin')
        and ${table.version} > 0`,
    ),
  }),
);

/**
 * Per-Slack-human direct-message workspace routing, same HOME/TARGET split as
 * {@link slackChannelRoutes}. Absent a row, a DM derives that human's own
 * personal workspace from their active organization membership pointer; the
 * workspace id is never accepted from a Slack payload or from this table.
 */
export const slackUserDmRoutes = pgTable(
  "slack_user_dm_routes",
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
    targetAccountId: uuid("target_account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    targetWorkspaceId: uuid("target_workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    decidedBySubjectId: text("decided_by_subject_id").notNull(),
    decidedBySlackUserId: text("decided_by_slack_user_id").notNull(),
    source: text("source").$type<"picker" | "admin">().notNull(),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    user: unique("slack_user_dm_routes_user_uq").on(table.connectionId, table.slackUserId),
    workspaceAccount: foreignKey({
      name: "slack_user_dm_routes_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    targetWorkspaceAccount: foreignKey({
      name: "slack_user_dm_routes_target_workspace_account_fk",
      columns: [table.targetWorkspaceId, table.targetAccountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    target: index("slack_user_dm_routes_target_idx").on(table.targetWorkspaceId, table.slackTeamId),
    sameAccount: check(
      "slack_user_dm_routes_same_account_check",
      sql`${table.targetAccountId} = ${table.accountId}`,
    ),
    bounded: check(
      "slack_user_dm_routes_bounds_check",
      sql`octet_length(${table.slackTeamId}) between 1 and 64
        and octet_length(${table.slackUserId}) between 1 and 64
        and octet_length(${table.decidedBySubjectId}) between 1 and 1024
        and octet_length(${table.decidedBySlackUserId}) between 1 and 64
        and ${table.source} in ('picker', 'admin')
        and ${table.version} > 0`,
    ),
  }),
);

/**
 * The pending first-use Slack workspace picker.
 *
 * `slack_interaction_action_handles` cannot carry it: that table's `sessionId`
 * is NOT NULL and composite-FK'd to an existing `slack_interactions` row, while
 * a picker exists BEFORE any session.
 *
 * `inboxId` deliberately carries no foreign key. The `awaiting_choice` inbox row
 * is settled `processed` before the human answers - the answer arrives as its
 * own `block_action` inbox row - so this column is provenance, not a live edge.
 *
 * `requestText` mirrors the inbox's exact 12000 byte bound so a prompt can
 * always carry the originating row's text losslessly.
 *
 * `providerEventId` is the ORIGINAL event, and it is PROVENANCE, not the id the
 * answer re-materializes under. Migration 0335's comment claims the answer can
 * re-insert the original event id under the inbox's own
 * `(connection_id, provider_event_id)` dedupe unique; that is wrong, and the
 * migration's bytes are frozen so the claim is corrected here instead. The
 * original inbox row still exists and is settled `processed`, so re-inserting
 * its id conflicts and does nothing, and the chosen workspace would never start
 * any work at all. The answer must enqueue a DERIVED id -
 * `<originalProviderEventId>:route:<promptId>` - which is unique per prompt and
 * still idempotent, so a double-click cannot create two sessions. The
 * `(connection_id, provider_event_id)` unique on this table is what makes
 * Slack's retries of the same event unable to post a second picker.
 */
export const slackRoutePrompts = pgTable(
  "slack_route_prompts",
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
    inboxId: uuid("inbox_id").notNull(),
    slackTeamId: text("slack_team_id").notNull(),
    slackUserId: text("slack_user_id").notNull(),
    slackChannelId: text("slack_channel_id").notNull(),
    slackMessageTs: text("slack_message_ts").notNull(),
    providerEventId: text("provider_event_id").notNull(),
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
    requestText: text("request_text").notNull(),
    hasFiles: boolean("has_files").notNull().default(false),
    slackThreadTs: text("slack_thread_ts"),
    messageOperationId: uuid("message_operation_id").notNull(),
    status: text("status")
      .$type<"pending" | "answered" | "expired" | "cancelled">()
      .notNull()
      .default("pending"),
    answeredTargetAccountId: uuid("answered_target_account_id"),
    answeredTargetWorkspaceId: uuid("answered_target_workspace_id"),
    answeredBySubjectId: text("answered_by_subject_id"),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    inbox: unique("slack_route_prompts_inbox_uq").on(table.connectionId, table.inboxId),
    providerEvent: unique("slack_route_prompts_event_uq").on(
      table.connectionId,
      table.providerEventId,
    ),
    tenantIdentity: unique("slack_route_prompts_identity_uq").on(
      table.accountId,
      table.workspaceId,
      table.id,
    ),
    workspaceAccount: foreignKey({
      name: "slack_route_prompts_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    pending: index("slack_route_prompts_pending_idx")
      .on(table.expiresAt, table.id)
      .where(sql`${table.status} = 'pending'`),
    // One live card per person per conversation. The existing uniques are keyed
    // to the originating event, so they stop Slack's retries of ONE event from
    // posting twice but not two different messages. `slackUserId` is in the key
    // on purpose: a shared channel has many people in it, and asking one of them
    // must not swallow another's request. A direct message is already one
    // channel per person, so the same index covers both surfaces.
    //
    // Expiry is not in the predicate because `now()` is not immutable. A
    // timed-out row is settled `expired` by the writer before it opens a new
    // prompt.
    pendingConversation: uniqueIndex("slack_route_prompts_pending_conversation_uq")
      .on(table.connectionId, table.slackChannelId, table.slackUserId)
      .where(sql`${table.status} = 'pending'`),
    statusValid: check(
      "slack_route_prompts_status_check",
      sql`${table.status} in ('pending', 'answered', 'expired', 'cancelled')`,
    ),
    triggerValid: check(
      "slack_route_prompts_trigger_check",
      sql`${table.triggerKind} in (
        'app_mention', 'dm', 'reaction', 'slash_command',
        'message_shortcut', 'thread_reply', 'block_action'
      )`,
    ),
    answerConsistent: check(
      "slack_route_prompts_answer_check",
      sql`(${table.status} = 'answered') = (${table.answeredTargetWorkspaceId} is not null)
        and (${table.answeredTargetAccountId} is null) = (${table.answeredTargetWorkspaceId} is null)
        and (${table.answeredTargetAccountId} is null
          or ${table.answeredTargetAccountId} = ${table.accountId})
        and (${table.answeredTargetWorkspaceId} is null) = (${table.answeredAt} is null)`,
    ),
    bounded: check(
      "slack_route_prompts_bounds_check",
      sql`octet_length(${table.slackTeamId}) between 1 and 64
        and octet_length(${table.slackUserId}) between 1 and 64
        and octet_length(${table.slackChannelId}) between 1 and 64
        and octet_length(${table.slackMessageTs}) between 1 and 64
        and octet_length(${table.providerEventId}) between 1 and 256
        and octet_length(${table.requestText}) between 1 and 12000
        and (${table.slackThreadTs} is null
          or octet_length(${table.slackThreadTs}) between 1 and 64)
        and (${table.answeredBySubjectId} is null
          or octet_length(${table.answeredBySubjectId}) between 1 and 1024)`,
    ),
  }),
);

/**
 * One row per workspace offered by a {@link slackRoutePrompts} card. The row id
 * is the Slack button `value`, so it must be a UUID: the block-action normalizer
 * already requires that shape, which is why the picker uses buttons rather than
 * a `static_select` (whose `selected_option.value` the normalizer never reads).
 *
 * These rows are a snapshot taken at prompt time and are NEVER authority. The
 * answer path re-authorizes the chosen workspace live.
 */
export const slackRoutePromptOptions = pgTable(
  "slack_route_prompt_options",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    promptId: uuid("prompt_id").notNull(),
    candidateAccountId: uuid("candidate_account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    candidateWorkspaceId: uuid("candidate_workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    candidateLabel: text("candidate_label").notNull(),
    // Set when the option is a Slack agent. Rechecked live when chosen.
    candidateSlackAgentId: uuid("candidate_slack_agent_id"),
    position: integer("position").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "slack_route_prompt_options_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    promptIdentity: foreignKey({
      name: "slack_route_prompt_options_prompt_fk",
      columns: [table.accountId, table.workspaceId, table.promptId],
      foreignColumns: [
        slackRoutePrompts.accountId,
        slackRoutePrompts.workspaceId,
        slackRoutePrompts.id,
      ],
    }).onDelete("cascade"),
    candidateWorkspaceAccount: foreignKey({
      name: "slack_route_prompt_options_candidate_workspace_account_fk",
      columns: [table.candidateWorkspaceId, table.candidateAccountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    // An option is one choice: Opengeni in a workspace, or one Slack agent
    // working there. The same workspace may appear once for each.
    promptChoice: unique("slack_route_prompt_options_prompt_choice_uq")
      .on(table.promptId, table.candidateWorkspaceId, table.candidateSlackAgentId)
      .nullsNotDistinct(),
    promptPosition: unique("slack_route_prompt_options_prompt_position_uq").on(
      table.promptId,
      table.position,
    ),
    sameAccount: check(
      "slack_route_prompt_options_same_account_check",
      sql`${table.candidateAccountId} = ${table.accountId}`,
    ),
    bounded: check(
      "slack_route_prompt_options_bounds_check",
      sql`octet_length(${table.candidateLabel}) between 1 and 128
        and ${table.position} >= 0`,
    ),
  }),
);

export const slackBotUserLinks = pgTable(
  "slack_bot_user_links",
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
    subjectId: text("subject_id").notNull(),
    linkedBySubjectId: text("linked_by_subject_id").notNull(),
    // The exact interaction id that won this identity's one-time onboarding
    // hint. NULL means the hint has not been shown yet.
    firstTaskHintInteractionId: uuid("first_task_hint_interaction_id"),
    // Set when this person muted occasional update messages about new agents.
    updatesMutedAt: timestamp("updates_muted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    connectionUser: uniqueIndex("slack_bot_user_links_connection_user_uq").on(
      table.connectionId,
      table.slackUserId,
    ),
    workspaceSubject: index("slack_bot_user_links_workspace_subject_idx").on(
      table.workspaceId,
      table.subjectId,
    ),
  }),
);

export const slackUserLinkAccessRequests = pgTable(
  "slack_user_link_access_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    tokenDigest: text("token_digest").notNull(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    slackTeamId: text("slack_team_id").notNull(),
    slackUserId: text("slack_user_id").notNull(),
    subjectId: text("subject_id").notNull(),
    subjectLabel: text("subject_label"),
    status: text("status").notNull().default("prepared"),
    version: integer("version").notNull().default(1),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionBySubjectId: text("decision_by_subject_id"),
    approvedRole: text("approved_role"),
    approvedPermissions: jsonb("approved_permissions").$type<string[]>(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "slack_user_link_access_requests_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    tenantIdentity: unique("slack_user_link_access_requests_tenant_uq").on(
      table.id,
      table.workspaceId,
      table.accountId,
    ),
    tokenDigestUnique: uniqueIndex("slack_user_link_access_requests_token_digest_uq").on(
      table.tokenDigest,
    ),
    activePrincipal: uniqueIndex("slack_user_link_access_requests_active_principal_uq")
      .on(table.workspaceId, table.connectionId, table.slackUserId, table.subjectId)
      .where(sql`${table.status} in ('prepared', 'pending')`),
    workspacePending: index("slack_user_link_access_requests_workspace_pending_idx").on(
      table.workspaceId,
      table.status,
      table.expiresAt,
      table.createdAt,
    ),
    subjectLookup: index("slack_user_link_access_requests_subject_idx").on(
      table.workspaceId,
      table.subjectId,
      table.id,
    ),
    identityValid: check(
      "slack_user_link_access_requests_identity_check",
      sql`length(${table.tokenDigest}) = 64
        and ${table.tokenDigest} ~ '^[0-9a-f]{64}$'
        and length(${table.slackTeamId}) between 1 and 64
        and length(${table.slackUserId}) between 1 and 64
        and length(${table.subjectId}) between 1 and 512
        and (${table.subjectLabel} is null or length(${table.subjectLabel}) between 1 and 512)
        and ${table.version} > 0`,
    ),
    statusValid: check(
      "slack_user_link_access_requests_status_check",
      sql`${table.status} in ('prepared', 'pending', 'completed', 'denied', 'cancelled', 'expired')`,
    ),
    lifecycleValid: check(
      "slack_user_link_access_requests_lifecycle_check",
      sql`(${table.status} = 'prepared' and ${table.requestedAt} is null and ${table.decidedAt} is null and ${table.completedAt} is null)
        or (${table.status} = 'pending' and ${table.requestedAt} is not null and ${table.decidedAt} is null and ${table.completedAt} is null)
        or (${table.status} = 'completed' and ${table.completedAt} is not null)
        or (${table.status} in ('denied', 'cancelled', 'expired') and ${table.decidedAt} is not null and ${table.completedAt} is null)`,
    ),
  }),
);

export const slackUserLinkAccessRequestOperations = pgTable(
  "slack_user_link_access_request_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    requestId: uuid("request_id").notNull(),
    actorSubjectId: text("actor_subject_id").notNull(),
    operation: text("operation").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    expectedVersion: integer("expected_version").notNull(),
    resultVersion: integer("result_version").notNull(),
    resultStatus: text("result_status").notNull(),
    result: jsonb("result").$type<SlackUserLinkAccessRequest>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "slack_user_link_access_request_operations_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    requestTenant: foreignKey({
      name: "slack_user_link_access_request_operations_request_tenant_fk",
      columns: [table.requestId, table.workspaceId, table.accountId],
      foreignColumns: [
        slackUserLinkAccessRequests.id,
        slackUserLinkAccessRequests.workspaceId,
        slackUserLinkAccessRequests.accountId,
      ],
    }).onDelete("cascade"),
    idempotency: uniqueIndex("slack_user_link_access_request_operations_idempotency_uq").on(
      table.requestId,
      table.actorSubjectId,
      table.operation,
      table.idempotencyKey,
    ),
    resultVersionUnique: uniqueIndex(
      "slack_user_link_access_request_operations_result_version_uq",
    ).on(table.requestId, table.resultVersion),
    identityValid: check(
      "slack_user_link_access_request_operations_identity_check",
      sql`length(${table.actorSubjectId}) between 1 and 512
        and length(${table.idempotencyKey}) between 1 and 200
        and ${table.idempotencyKey} = btrim(${table.idempotencyKey})
        and length(${table.requestDigest}) = 64
        and ${table.requestDigest} ~ '^[0-9a-f]{64}$'
        and ${table.expectedVersion} > 0
        and ${table.resultVersion} = ${table.expectedVersion} + 1
        and ${table.operation} in ('request', 'cancel', 'approve', 'deny')
        and ${table.resultStatus} in ('pending', 'completed', 'denied', 'cancelled')
        and jsonb_typeof(${table.result}) = 'object'
        and ${table.result} ?& array[
          'id', 'workspaceId', 'workspaceDisplayName', 'subjectLabel', 'status', 'version',
          'expiresAt', 'requestedAt', 'decidedAt', 'completedAt', 'createdAt', 'updatedAt'
        ]
        and ${table.result} - array[
          'id', 'workspaceId', 'workspaceDisplayName', 'subjectLabel', 'status', 'version',
          'expiresAt', 'requestedAt', 'decidedAt', 'completedAt', 'createdAt', 'updatedAt'
        ] = '{}'::jsonb
        and jsonb_typeof(${table.result}->'id') = 'string'
        and jsonb_typeof(${table.result}->'workspaceId') = 'string'
        and jsonb_typeof(${table.result}->'workspaceDisplayName') in ('string', 'null')
        and jsonb_typeof(${table.result}->'subjectLabel') in ('string', 'null')
        and jsonb_typeof(${table.result}->'status') = 'string'
        and jsonb_typeof(${table.result}->'version') = 'number'
        and jsonb_typeof(${table.result}->'expiresAt') = 'string'
        and jsonb_typeof(${table.result}->'requestedAt') in ('string', 'null')
        and jsonb_typeof(${table.result}->'decidedAt') in ('string', 'null')
        and jsonb_typeof(${table.result}->'completedAt') in ('string', 'null')
        and jsonb_typeof(${table.result}->'createdAt') = 'string'
        and jsonb_typeof(${table.result}->'updatedAt') = 'string'
        and ${table.result}->>'id' = ${table.requestId}::text
        and ${table.result}->>'workspaceId' = ${table.workspaceId}::text
        and ${table.result}->>'status' = ${table.resultStatus}
        and ${table.result}->'version' = to_jsonb(${table.resultVersion})`,
    ),
  }),
);
