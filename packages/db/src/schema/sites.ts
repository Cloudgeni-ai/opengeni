import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { sessions } from "./sessions";
import { workspaceArtifacts } from "./workspace-artifacts";
import { workspaces } from "./workspaces";

export const siteSessionAccess = pgTable(
  "site_session_access",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    siteId: uuid("site_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    ownerSubjectId: text("owner_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.siteId, table.sessionId] }),
    foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.workspaceId, table.siteId],
      foreignColumns: [workspaceArtifacts.workspaceId, workspaceArtifacts.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
  ],
);

/** When each person last opened a Site (migration 0908); personal ordering only. */
export const siteOpens = pgTable(
  "site_opens",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    subjectId: text("subject_id").notNull(),
    siteId: uuid("site_id").notNull(),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.subjectId, table.siteId] }),
    foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.workspaceId, table.siteId],
      foreignColumns: [workspaceArtifacts.workspaceId, workspaceArtifacts.id],
    }).onDelete("cascade"),
    index("site_opens_site_idx").on(table.workspaceId, table.siteId),
  ],
);

/**
 * Each person's sidebar state for a Site row (migration 0949): pinned, or
 * archived (hidden from their sidebar). Personal; grants nothing.
 */
export const siteSidebarStates = pgTable(
  "site_sidebar_states",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    subjectId: text("subject_id").notNull(),
    siteId: uuid("site_id").notNull(),
    pinnedAt: timestamp("pinned_at", { withTimezone: true }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /** This person muted the app's sidebar badge (migration 1728). */
    badgeMutedAt: timestamp("badge_muted_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.subjectId, table.siteId] }),
    foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.workspaceId, table.siteId],
      foreignColumns: [workspaceArtifacts.workspaceId, workspaceArtifacts.id],
    }).onDelete("cascade"),
    index("site_sidebar_states_site_idx").on(table.workspaceId, table.siteId),
  ],
);

/**
 * A Site's project in the sidebar, chosen by a person (migration 1071). Without
 * a row a Site sits in the project of the chat that created it. Shared like a
 * chat's project; a null channel is Default (no project). Grants nothing.
 */
export const siteProjectPlacements = pgTable(
  "site_project_placements",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    siteId: uuid("site_id").notNull(),
    // Composite FK to channels(workspace_id, id) ON DELETE SET NULL (channel_id),
    // owned by the migration.
    channelId: uuid("channel_id"),
    placedBySubjectId: text("placed_by_subject_id").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.siteId] }),
    foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.workspaceId, table.siteId],
      foreignColumns: [workspaceArtifacts.workspaceId, workspaceArtifacts.id],
    }).onDelete("cascade"),
    index("site_project_placements_channel_idx").on(table.workspaceId, table.channelId),
  ],
);

/**
 * "Always allow for this Site" (migration 1031): one person's standing consent
 * for one Site to run one tool on one of their own connections. Personal;
 * consulted only for that Site's calls; never overrides Block and never
 * changes the connection-wide permission.
 */
export const siteToolAllowances = pgTable(
  "site_tool_allowances",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    subjectId: text("subject_id").notNull(),
    siteId: uuid("site_id").notNull(),
    serverId: text("server_id").notNull(),
    toolName: text("tool_name").notNull(),
    connectionId: text("connection_id").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // The verified account the choice was made for (migration 2321); both or neither.
    accountIdentityKey: text("account_identity_key"),
    accountLabelHash: text("account_label_hash"),
  },
  (table) => [
    primaryKey({
      columns: [
        table.workspaceId,
        table.subjectId,
        table.siteId,
        table.serverId,
        table.toolName,
        table.connectionId,
      ],
    }),
    foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.workspaceId, table.siteId],
      foreignColumns: [workspaceArtifacts.workspaceId, workspaceArtifacts.id],
    }).onDelete("cascade"),
    index("site_tool_allowances_site_idx").on(table.workspaceId, table.siteId),
    check(
      "site_tool_allowances_account_check",
      sql`(${table.accountIdentityKey} is null) = (${table.accountLabelHash} is null)
        and (${table.accountIdentityKey} is null or ${table.accountIdentityKey} ~ '^[0-9a-f]{64}$')
        and (${table.accountLabelHash} is null or ${table.accountLabelHash} ~ '^[0-9a-f]{64}$')`,
    ),
  ],
);
