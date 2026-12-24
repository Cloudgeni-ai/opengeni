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
import { organizationMemberships } from "./organizations";

export const organizationUserRetentionPolicies = pgTable(
  "organization_user_retention_policies",
  {
    accountId: uuid("account_id")
      .primaryKey()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    mode: text("mode").notNull().default("retain"),
    retentionDays: integer("retention_days"),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    updatedByMembershipId: uuid("updated_by_membership_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    updater: foreignKey({
      name: "organization_user_retention_policies_updater_fk",
      columns: [table.updatedByMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    modeValid: check(
      "organization_user_retention_policies_mode_check",
      sql`${table.mode} in ('retain', 'delete_after')`,
    ),
    durationValid: check(
      "organization_user_retention_policies_duration_check",
      sql`(${table.mode} = 'retain' and ${table.retentionDays} is null)
        or (
          ${table.mode} = 'delete_after'
          and ${table.retentionDays} is not null
          and ${table.retentionDays} between 30 and 90
        )`,
    ),
    versionValid: check(
      "organization_user_retention_policies_version_check",
      sql`${table.version} > 0`,
    ),
  }),
);

export const organizationUserRetentionDeletions = pgTable(
  "organization_user_retention_deletions",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    membershipId: uuid("membership_id").notNull(),
    retentionUntil: timestamp("retention_until", {
      withTimezone: true,
    }).notNull(),
    state: text("state").notNull().default("claimed"),
    claimOperationId: uuid("claim_operation_id").notNull(),
    claimExpiresAt: timestamp("claim_expires_at", {
      withTimezone: true,
    }).notNull(),
    attemptCount: integer("attempt_count").notNull().default(1),
    databaseResult: jsonb("database_result").$type<Record<string, unknown>>(),
    databaseFinalizedAt: timestamp("database_finalized_at", {
      withTimezone: true,
    }),
    result: jsonb("result").$type<Record<string, unknown>>(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** What the steps of an unfinished deletion have taken so far, by kind. */
    ownContentTaken: jsonb("own_content_taken").$type<Record<string, number>>(),
  },
  (table) => ({
    identity: primaryKey({ columns: [table.accountId, table.membershipId] }),
    operation: uniqueIndex("organization_user_retention_deletions_operation_uq").on(
      table.claimOperationId,
    ),
    claim: index("organization_user_retention_deletions_claim_idx").on(
      table.accountId,
      table.state,
      table.claimExpiresAt,
    ),
    membership: foreignKey({
      name: "organization_user_retention_deletions_membership_fk",
      columns: [table.membershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    stateValid: check(
      "organization_user_retention_deletions_state_check",
      sql`${table.state} in ('claimed', 'failed', 'completed')`,
    ),
    attemptValid: check(
      "organization_user_retention_deletions_attempt_check",
      sql`${table.attemptCount} > 0`,
    ),
    completionValid: check(
      "organization_user_retention_deletions_completion_check",
      sql`(${table.state} = 'completed' and ${table.completedAt} is not null and ${table.result} is not null)
        or (${table.state} <> 'completed' and ${table.completedAt} is null and ${table.result} is null)`,
    ),
    databaseFinalizationValid: check(
      "organization_retention_deletions_db_finalized_chk",
      sql`(${table.databaseFinalizedAt} is null and ${table.databaseResult} is null)
        or (${table.databaseFinalizedAt} is not null and ${table.databaseResult} is not null)`,
    ),
  }),
);

export const organizationUserRetentionObjectObligations = pgTable(
  "organization_user_retention_object_obligations",
  {
    accountId: uuid("account_id").notNull(),
    membershipId: uuid("membership_id").notNull(),
    objectKind: text("object_kind").notNull(),
    sourceId: text("source_id").notNull(),
    objectBucket: text("object_bucket").notNull(),
    objectKey: text("object_key").notNull(),
    preparedOperationId: uuid("prepared_operation_id").notNull(),
    objectKeyHash: text("object_key_hash").notNull(),
    preparedAt: timestamp("prepared_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    identity: primaryKey({
      columns: [
        table.accountId,
        table.membershipId,
        table.objectKind,
        table.sourceId,
        table.objectBucket,
      ],
    }),
    deletion: foreignKey({
      name: "organization_retention_object_obligations_deletion_fk",
      columns: [table.accountId, table.membershipId],
      foreignColumns: [
        organizationUserRetentionDeletions.accountId,
        organizationUserRetentionDeletions.membershipId,
      ],
    }).onDelete("restrict"),
    hashValid: check(
      "organization_user_retention_object_obligations_hash_check",
      sql`${table.objectKeyHash} ~ '^[0-9a-f]{64}$'`,
    ),
    shapeValid: check(
      "organization_user_retention_object_obligations_shape_check",
      sql`${table.objectKind} in (
          'file', 'session_recording', 'browser_state_artifact', 'browser_state_upload',
          'transcription_recording_object', 'video_staging_reference',
          'workspace_artifact_version', 'editable_artifact_blob',
          'workspace_capture_manifest', 'workspace_capture_tree_index',
          'workspace_capture_blob'
        )
        and octet_length(${table.sourceId}) between 1 and 2048
        and octet_length(${table.objectBucket}) between 1 and 1024
        and octet_length(${table.objectKey}) between 1 and 4096`,
    ),
  }),
);

export const organizationUserRetentionObjectDeletionReceipts = pgTable(
  "organization_user_retention_object_deletion_receipts",
  {
    accountId: uuid("account_id").notNull(),
    membershipId: uuid("membership_id").notNull(),
    objectKind: text("object_kind").notNull(),
    sourceId: text("source_id").notNull(),
    objectBucket: text("object_bucket").notNull(),
    operationId: uuid("operation_id").notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    identity: primaryKey({
      columns: [
        table.accountId,
        table.membershipId,
        table.objectKind,
        table.sourceId,
        table.objectBucket,
      ],
    }),
    obligation: foreignKey({
      name: "organization_retention_object_deletions_obligation_fk",
      columns: [
        table.accountId,
        table.membershipId,
        table.objectKind,
        table.sourceId,
        table.objectBucket,
      ],
      foreignColumns: [
        organizationUserRetentionObjectObligations.accountId,
        organizationUserRetentionObjectObligations.membershipId,
        organizationUserRetentionObjectObligations.objectKind,
        organizationUserRetentionObjectObligations.sourceId,
        organizationUserRetentionObjectObligations.objectBucket,
      ],
    }).onDelete("restrict"),
  }),
);

export const organizationUserRetentionDeletionEvents = pgTable(
  "organization_user_retention_deletion_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    membershipId: uuid("membership_id").notNull(),
    operationId: uuid("operation_id").notNull(),
    kind: text("kind").notNull(),
    reasonCode: text("reason_code"),
    result: jsonb("result").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    operationKind: uniqueIndex("organization_user_retention_deletion_events_operation_kind_uq").on(
      table.accountId,
      table.operationId,
      table.kind,
    ),
    membershipCreated: index("organization_retention_events_member_created_idx").on(
      table.accountId,
      table.membershipId,
      table.createdAt,
      table.id,
    ),
    membership: foreignKey({
      name: "organization_user_retention_deletion_events_membership_fk",
      columns: [table.membershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    kindValid: check(
      "organization_user_retention_deletion_events_kind_check",
      sql`${table.kind} in ('claimed', 'failed', 'completed')`,
    ),
    reasonValid: check(
      "organization_user_retention_deletion_events_reason_check",
      sql`${table.reasonCode} is null or ${table.reasonCode} ~ '^[a-z0-9_]{1,64}$'`,
    ),
  }),
);
