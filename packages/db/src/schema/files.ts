import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { opengeniPrivateSchema } from "./columns";
import { connections } from "./connections";
import { sessions } from "./sessions";
import { slackInteractions } from "./slack-interactions";
import { workspaces } from "./workspaces";

export const files = pgTable(
  "files",
  {
    privateOwnerSubjectIds: text("private_owner_subject_ids").array().default(sql`CASE
      WHEN nullif(current_setting('opengeni.private_file_owner',true),'') IS NULL THEN NULL
      ELSE ARRAY[current_setting('opengeni.private_file_owner',true)] END`),
    /** The person the file belongs to: only they can share or limit it. */
    ownerSubjectId: text("owner_subject_id").default(sql`coalesce(
      nullif(current_setting('opengeni.private_file_owner',true),''),
      nullif(current_setting('opengeni.initiating_human_subject_id',true),''))`),
    // Migration 1186. An Only me file's other workspaces of the organization
    // where it also works, besides this one and its owner's Personal
    // workspace; null for every workspace (files from before 1186).
    reachWorkspaceIds: uuid("reach_workspace_ids")
      .array()
      .default(sql`'{}'::uuid[]`),
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    // Origin only for personal originals; SQL owns the generated retention FK.
    workspaceId: uuid("workspace_id").notNull(),
    status: text("status").notNull().default("pending_upload"),
    filename: text("filename").notNull(),
    safeFilename: text("safe_filename").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: text("sha256"),
    bucket: text("bucket").notNull(),
    objectKey: text("object_key").notNull(),
    /** An app-shot's capture (AppShotCapture); written with the upload, never changed. */
    appShot: jsonb("app_shot"),
    /** Migration 1940. A pasted text's line count; written with the upload, never changed. */
    pastedTextLines: integer("pasted_text_lines"),
    /**
     * Migration 2057. Set on a file whose only read authority is this chat:
     * a recording excerpt (audio or frames the chat's agent fetched from a
     * call or dictation). Written when the file is created, never changed,
     * and kept after the chat is deleted. No read by file id, listing,
     * attachment, Knowledge source, publication or share serves such a file
     * (`fileReadableById` in TS, `read_through_session_id IS NULL` in SQL);
     * only the chat's retained-artifact routes read it.
     */
    readThroughSessionId: uuid("read_through_session_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceCreated: index("files_workspace_created_idx").on(table.workspaceId, table.createdAt),
    // File lists read one page newest first from each of these (migrations
    // 1409-1412): a workspace's shared files, a person's own files in one
    // workspace, and a person's own files that may reach other workspaces or
    // stay in their own. A private file has one owner (1431).
    sharedCreated: index("files_shared_created_idx")
      .on(table.workspaceId, table.status, table.createdAt, table.id)
      .where(sql`private_owner_subject_ids IS NULL`),
    privateWorkspaceCreated: index("files_private_workspace_created_idx")
      .on(
        table.workspaceId,
        sql`(private_owner_subject_ids[1])`,
        table.status,
        table.createdAt,
        table.id,
      )
      .where(sql`private_owner_subject_ids IS NOT NULL`),
    privateRoamingCreated: index("files_private_roaming_created_idx")
      .on(
        table.accountId,
        sql`(private_owner_subject_ids[1])`,
        table.status,
        table.createdAt,
        table.id,
      )
      .where(
        sql`private_owner_subject_ids IS NOT NULL AND (reach_workspace_ids IS NULL OR cardinality(reach_workspace_ids) > 0)`,
      ),
    privateLocalCreated: index("files_private_local_created_idx")
      .on(
        table.accountId,
        sql`(private_owner_subject_ids[1])`,
        table.status,
        table.createdAt,
        table.id,
      )
      .where(
        sql`private_owner_subject_ids IS NOT NULL AND reach_workspace_ids IS NOT NULL AND cardinality(reach_workspace_ids) = 0`,
      ),
    objectKey: uniqueIndex("files_object_key_idx").on(table.objectKey),
    scopeIdentity: uniqueIndex("files_scope_id_uq").on(
      table.accountId,
      table.workspaceId,
      table.id,
    ),
    status: index("files_status_idx").on(table.status),
  }),
);

/** Immutable publication receipt; content and ownership remain in files. */
export const sandboxFilePublications = opengeniPrivateSchema.table(
  "sandbox_file_publications",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    fileId: uuid("file_id").notNull(),
    sourceSessionId: uuid("source_session_id"),
    publishedAt: timestamp("published_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      name: "sandbox_file_publications_pk",
      columns: [table.accountId, table.workspaceId, table.fileId],
    }),
    file: foreignKey({
      name: "sandbox_file_publications_file_fk",
      columns: [table.accountId, table.workspaceId, table.fileId],
      foreignColumns: [files.accountId, files.workspaceId, files.id],
    }).onDelete("cascade"),
    // SQL owns the composite session FK with column-specific SET NULL.
    session: index("sandbox_file_publications_session_idx").on(
      table.workspaceId,
      table.sourceSessionId,
      table.publishedAt,
      table.fileId,
    ),
  }),
);

/** Shared discovery pins; no content or access authority. SQL owns target validation. */
export const artifactCatalogPins = opengeniPrivateSchema.table(
  "artifact_catalog_pins",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    artifactId: text("artifact_id").notNull(),
    pinnedAt: timestamp("pinned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.accountId, table.workspaceId, table.kind, table.artifactId] }),
  }),
);

/** Source-session upload fence; never stores file bytes or expiring upload URLs. */
export const slackFileUploadOperations = opengeniPrivateSchema.table(
  "slack_file_upload_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    interactionId: uuid("interaction_id").notNull(),
    // Routed interactions may use an installation whose HOME is another workspace.
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    fileId: uuid("file_id").notNull(),
    subjectId: text("subject_id").notNull(),
    operationId: uuid("operation_id").notNull(),
    requestDigest: text("request_digest").notNull(),
    phase: text("phase")
      .$type<
        "pending" | "uploading" | "uploaded" | "completing" | "outcome_unknown" | "completed"
      >()
      .notNull()
      .default("pending"),
    slackFileId: text("slack_file_id"),
    claimHolderId: uuid("claim_holder_id"),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    operation: uniqueIndex("slack_file_upload_operations_workspace_operation_uq").on(
      table.workspaceId,
      table.operationId,
    ),
    session: foreignKey({
      name: "slack_file_upload_operations_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    interaction: foreignKey({
      name: "slack_file_upload_operations_interaction_fk",
      columns: [table.accountId, table.workspaceId, table.interactionId],
      foreignColumns: [
        slackInteractions.accountId,
        slackInteractions.workspaceId,
        slackInteractions.id,
      ],
    }).onDelete("cascade"),
    file: foreignKey({
      name: "slack_file_upload_operations_file_fk",
      columns: [table.accountId, table.workspaceId, table.fileId],
      foreignColumns: [files.accountId, files.workspaceId, files.id],
    }).onDelete("cascade"),
    sessionLookup: index("slack_file_upload_operations_session_idx").on(
      table.workspaceId,
      table.sessionId,
    ),
    bounds: check(
      "slack_file_upload_operations_bounds_check",
      sql`octet_length(${table.subjectId}) between 1 and 1024
        and length(btrim(${table.subjectId})) > 0
        and ${table.requestDigest} ~ '^[a-f0-9]{64}$'
        and (${table.slackFileId} is null or (
          octet_length(${table.slackFileId}) between 1 and 128
          and length(btrim(${table.slackFileId})) > 0
        ))`,
    ),
    state: check(
      "slack_file_upload_operations_state_check",
      sql`${table.phase} in ('pending', 'uploading', 'uploaded', 'completing', 'outcome_unknown', 'completed')
        and ((${table.phase} = 'pending') = (${table.slackFileId} is null))
        and ((${table.claimHolderId} is null) = (${table.claimExpiresAt} is null))
        and (${table.phase} <> 'completed' or ${table.claimHolderId} is null)`,
    ),
  }),
);

export const fileUploads = pgTable(
  "file_uploads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    fileId: uuid("file_id")
      .notNull()
      .references(() => files.id, { onDelete: "cascade" }),
    privateFileOwnerSubjectId: text("private_file_owner_subject_id").default(
      sql`nullif(current_setting('opengeni.private_file_owner',true),'')`,
    ),
    status: text("status").notNull().default("pending"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    // Migration 2075: single or parts; null (before 2075) is a single PUT.
    objectUploadKind: text("object_upload_kind"),
    // Migration 2075: the backend's part upload id (an S3 UploadId).
    objectPartUploadId: text("object_part_upload_id"),
    // Migration 2075: when a verified upload of this plan's bytes finished
    // (only completing it remains); cleared when the upload is planned again.
    objectUploadedAt: timestamp("object_uploaded_at", { withTimezone: true }),
  },
  (table) => ({
    workspace: index("file_uploads_workspace_idx").on(table.workspaceId),
    fileId: index("file_uploads_file_id_idx").on(table.fileId),
    status: index("file_uploads_status_idx").on(table.status),
    // Migration 2075 (NOT VALID; enforced for new and changed rows).
    objectUploadKindValid: check(
      "file_uploads_object_upload_kind_check",
      sql`${table.objectUploadKind} is null or ${table.objectUploadKind} in ('single', 'parts')`,
    ),
    objectPartUploadIdValid: check(
      "file_uploads_object_part_upload_id_check",
      sql`${table.objectPartUploadId} is null or ${table.objectUploadKind} = 'parts'`,
    ),
  }),
);
