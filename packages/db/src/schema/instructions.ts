import { sql } from "drizzle-orm";
import {
  boolean,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { workspaces } from "./workspaces";

// Personal instructions (1723): one person's own instruction text per
// workspace. RLS: own subject only.
export const personalInstructionRevisions = pgTable(
  "personal_instruction_revisions",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    subjectId: text("subject_id").notNull(),
    content: text("content").notNull(),
    source: text("source").$type<"human" | "agent" | "undo">().notNull(),
    status: text("status").$type<"applied" | "pending" | "dismissed">().notNull(),
    baseRevisionId: uuid("base_revision_id"),
    sessionId: uuid("session_id"),
    operationId: uuid("operation_id"),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    /** On an Undo: an agent made it for the person. */
    undoneByAgent: boolean("undone_by_agent"),
    /**
     * On an agent's applied change: whether the person accepted it (true) or
     * it applied without them (false). Null when nobody can tell (older rows).
     */
    acceptedByPerson: boolean("accepted_by_person"),
  },
  (table) => [
    index("personal_instruction_revisions_subject_idx").on(
      table.workspaceId,
      table.subjectId,
      table.createdAt.desc(),
    ),
    uniqueIndex("personal_instruction_revisions_operation_idx")
      .on(table.workspaceId, table.subjectId, table.operationId)
      .where(sql`${table.operationId} is not null`),
    foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  ],
);

export const personalInstructionHeads = pgTable(
  "personal_instruction_heads",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    subjectId: text("subject_id").notNull(),
    revisionId: uuid("revision_id")
      .notNull()
      .references(() => personalInstructionRevisions.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.subjectId] }),
    index("personal_instruction_heads_revision_idx").on(table.revisionId),
    foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  ],
);
