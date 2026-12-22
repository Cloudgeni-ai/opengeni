import { index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { losslessCodecVersion, losslessJsonb } from "../lossless-columns";
import { managedAccounts } from "./accounts";
import { workspaces } from "./workspaces";

export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").references(() => managedAccounts.id, {
      onDelete: "set null",
    }),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, {
      onDelete: "set null",
    }),
    subjectId: text("subject_id"),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    metadata: losslessJsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    metadataCodecVersion: losslessCodecVersion("metadata_codec_version"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    accountCreated: index("audit_events_account_created_idx").on(table.accountId, table.occurredAt),
    workspaceCreated: index("audit_events_workspace_created_idx").on(
      table.workspaceId,
      table.occurredAt,
    ),
  }),
);

export const importBatches = pgTable(
  "import_batches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    source: text("source").notNull(),
    snapshotDate: timestamp("snapshot_date", { withTimezone: true }).notNull(),
    snapshotRef: text("snapshot_ref"),
    attributionNote: text("attribution_note").notNull(),
    importedCount: integer("imported_count").notNull().default(0),
    skippedCount: integer("skipped_count").notNull().default(0),
    quarantinedCount: integer("quarantined_count").notNull().default(0),
    logoFailureCount: integer("logo_failure_count").notNull().default(0),
    staleCount: integer("stale_count").notNull().default(0),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sourceSnapshot: index("import_batches_source_snapshot_idx").on(
      table.source,
      table.snapshotDate,
    ),
    createdAt: index("import_batches_created_at_idx").on(table.createdAt),
  }),
);
