import { bigint, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

// Organization instructions (migration 2054). Foreign keys, checks, RLS and the
// immutability and snapshot-fill triggers live in the SQL migration.

export const organizationInstructionPolicyRevisions = pgTable(
  "organization_instruction_policy_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    content: text("content").notNull(),
    contentHash: text("content_hash").notNull(),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
);

export const organizationInstructionPolicyHeads = pgTable("organization_instruction_policy_heads", {
  accountId: uuid("account_id").primaryKey(),
  revisionId: uuid("revision_id").notNull(),
  revision: bigint("revision", { mode: "number" }).notNull(),
  contentHash: text("content_hash").notNull(),
  activationVersion: bigint("activation_version", { mode: "number" }).notNull(),
  activatedBySubjectId: text("activated_by_subject_id").notNull(),
  activatedAt: timestamp("activated_at", { withTimezone: true }).notNull(),
});

export const organizationInstructionPolicyActivationEvents = pgTable(
  "organization_instruction_policy_activation_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    type: text("type").notNull().$type<"activate" | "rollback">(),
    revisionId: uuid("revision_id").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    contentHash: text("content_hash").notNull(),
    previousRevisionId: uuid("previous_revision_id"),
    activationVersion: bigint("activation_version", { mode: "number" }).notNull(),
    actorSubjectId: text("actor_subject_id").notNull(),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
);

export const organizationInstructionPolicySnapshots = pgTable(
  "organization_instruction_policy_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    attemptId: uuid("attempt_id").notNull(),
    executionGeneration: integer("execution_generation").notNull(),
    revisionId: uuid("revision_id"),
    revision: bigint("revision", { mode: "number" }),
    contentHash: text("content_hash"),
    activationVersion: bigint("activation_version", { mode: "number" }),
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
);
