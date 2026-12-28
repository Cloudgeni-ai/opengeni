import type {
  AppServerManifest,
  SessionAvatar,
  SiteAssetManifest,
  ToolGatewayIdentity,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  bigint,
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
import { workspaces } from "./workspaces";

// A single generic workspace-published surface. Presentation labels such as
// app, page, gallery, or document are intentionally not persisted as types.
export const workspaceArtifacts = pgTable(
  "workspace_artifacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    status: text("status").$type<"active" | "archived">().notNull().default("active"),
    // The FK to workspace_artifact_versions is installed by migration after
    // that table exists. Keeping this pointer here makes reads inexpensive.
    currentVersionId: uuid("current_version_id"),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    // Who can see the Site (migration 0737), like a chat or a schedule: the
    // whole workspace (`workspace_shared`) or only its owner (`user_private`).
    // The owner is the person it was published for and never changes; only
    // they can change the audience. An Only me Site needs an owner.
    visibility: text("visibility")
      .$type<"workspace_shared" | "user_private">()
      .notNull()
      .default("workspace_shared"),
    ownerSubjectId: text("owner_subject_id"),
    // Migration 1548: the app package it was installed or last upgraded from.
    packageId: uuid("package_id"),
    // Migration 2270: how the app looks where it is listed, as for a chat.
    avatar: jsonb("avatar").$type<SessionAvatar>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "workspace_artifacts_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSlug: uniqueIndex("workspace_artifacts_workspace_slug_uq").on(
      table.workspaceId,
      table.slug,
    ),
    workspaceId: uniqueIndex("workspace_artifacts_workspace_id_uq").on(table.workspaceId, table.id),
    list: index("workspace_artifacts_list_idx").on(table.workspaceId, table.updatedAt),
    statusList: index("workspace_artifacts_status_list_idx").on(
      table.workspaceId,
      table.status,
      table.updatedAt,
    ),
    visibilityValid: check(
      "workspace_artifacts_visibility_check",
      sql`${table.visibility} in ('workspace_shared', 'user_private') and (${table.visibility} = 'workspace_shared' or ${table.ownerSubjectId} is not null)`,
    ),
  }),
);

export const workspaceArtifactUploads = pgTable(
  "workspace_artifact_uploads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    status: text("status")
      .$type<"pending" | "published" | "expired">()
      .notNull()
      .default("pending"),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    index("workspace_artifact_uploads_expiry_idx")
      .on(table.workspaceId, table.expiresAt)
      .where(sql`${table.status} <> 'published'`),
    check(
      "workspace_artifact_uploads_status_check",
      sql`${table.status} in ('pending', 'published', 'expired')`,
    ),
  ],
);

export const workspaceArtifactVersions = pgTable(
  "workspace_artifact_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    artifactId: uuid("artifact_id").notNull(),
    revision: integer("revision").notNull(),
    contentKey: text("content_key").notNull(),
    contentType: text("content_type").$type<"text/html">().notNull().default("text/html"),
    contentSha256: text("content_sha256"),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sourceKey: text("source_key"),
    sourceSha256: text("source_sha256"),
    sourceSizeBytes: bigint("source_size_bytes", { mode: "number" }),
    requestedTools: jsonb("requested_tools").$type<ToolGatewayIdentity[]>().notNull().default([]),
    /** Asset files of a multi-file build (migration 1522); null for a single-file app. */
    assetManifest: jsonb("asset_manifest").$type<SiteAssetManifest>(),
    /** App server code of this version (migration 1554); null without server code. */
    serverManifest: jsonb("server_manifest").$type<AppServerManifest>(),
    operationKey: text("operation_key").notNull(),
    sourceSessionId: uuid("source_session_id"),
    sourceTurnId: uuid("source_turn_id"),
    sourceAttemptId: uuid("source_attempt_id"),
    sourceExecutionGeneration: integer("source_execution_generation"),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "workspace_artifact_versions_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    artifact: foreignKey({
      name: "workspace_artifact_versions_artifact_fk",
      columns: [table.workspaceId, table.artifactId],
      foreignColumns: [workspaceArtifacts.workspaceId, workspaceArtifacts.id],
    }).onDelete("cascade"),
    workspaceId: uniqueIndex("workspace_artifact_versions_workspace_id_uq").on(
      table.workspaceId,
      table.id,
    ),
    revision: uniqueIndex("workspace_artifact_versions_revision_uq").on(
      table.workspaceId,
      table.artifactId,
      table.revision,
    ),
    operation: uniqueIndex("workspace_artifact_versions_operation_uq").on(
      table.workspaceId,
      table.operationKey,
    ),
    provenance: check(
      "workspace_artifact_versions_provenance_chk",
      sql`(
        ${table.sourceSessionId} is null
        and ${table.sourceTurnId} is null
        and ${table.sourceAttemptId} is null
        and ${table.sourceExecutionGeneration} is null
      ) or (
        ${table.sourceSessionId} is not null
        and ${table.sourceTurnId} is not null
        and ${table.sourceAttemptId} is not null
        and ${table.sourceExecutionGeneration} > 0
      )`,
    ),
  }),
);

export const workspaceArtifactEvents = pgTable(
  "workspace_artifact_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    artifactId: uuid("artifact_id").notNull(),
    type: text("type").$type<"published" | "rolled_back" | "archived" | "restored">().notNull(),
    fromVersionId: uuid("from_version_id"),
    toVersionId: uuid("to_version_id").notNull(),
    operationKey: text("operation_key").notNull(),
    requestDigest: text("request_digest"),
    requestInput: jsonb("request_input").$type<Record<string, unknown>>(),
    sourceSessionId: uuid("source_session_id"),
    sourceTurnId: uuid("source_turn_id"),
    sourceAttemptId: uuid("source_attempt_id"),
    sourceExecutionGeneration: integer("source_execution_generation"),
    actorSubjectId: text("actor_subject_id").notNull(),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "workspace_artifact_events_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    artifact: foreignKey({
      name: "workspace_artifact_events_artifact_fk",
      columns: [table.workspaceId, table.artifactId],
      foreignColumns: [workspaceArtifacts.workspaceId, workspaceArtifacts.id],
    }).onDelete("cascade"),
    operation: uniqueIndex("workspace_artifact_events_operation_uq").on(
      table.workspaceId,
      table.operationKey,
    ),
    list: index("workspace_artifact_events_list_idx").on(
      table.workspaceId,
      table.artifactId,
      table.createdAt,
    ),
    provenance: check(
      "workspace_artifact_events_provenance_chk",
      sql`(
        ${table.sourceSessionId} is null
        and ${table.sourceTurnId} is null
        and ${table.sourceAttemptId} is null
        and ${table.sourceExecutionGeneration} is null
      ) or (
        ${table.sourceSessionId} is not null
        and ${table.sourceTurnId} is not null
        and ${table.sourceAttemptId} is not null
        and ${table.sourceExecutionGeneration} > 0
      )`,
    ),
  }),
);
