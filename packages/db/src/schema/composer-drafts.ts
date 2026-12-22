import type { DraftTimelineAnnotation } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sessionTurns } from "./session-turns";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

// Private, authenticated-subject composer truth. Editing a queued prompt and
// restoring it here is one transaction; human drafts are never agent-visible.
export const composerDrafts = pgTable(
  "composer_drafts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    subjectId: text("subject_id").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull().default(1),
    text: text("text").notNull().default(""),
    annotations: jsonb("annotations").$type<DraftTimelineAnnotation[]>().notNull().default([]),
    resources: jsonb("resources").$type<unknown[]>().notNull().default([]),
    tools: jsonb("tools").$type<unknown[]>().notNull().default([]),
    toolsProvided: boolean("tools_provided").notNull().default(false),
    model: text("model").notNull(),
    reasoningEffort: text("reasoning_effort").notNull(),
    latencyMode: text("latency_mode").notNull().default("standard"),
    /**
     * True while the person has not picked a model in this composer: reads
     * then return the chat's current settings, so a change made elsewhere
     * (for example by the agent) is what the next Send uses. The three
     * columns above keep the settings the draft was last saved with.
     */
    policyFollowsSession: boolean("policy_follows_session").notNull().default(true),
    sourceTurnId: uuid("source_turn_id"),
    sourceTurnVersion: integer("source_turn_version"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "composer_drafts_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSession: foreignKey({
      name: "composer_drafts_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    sourceTurn: foreignKey({
      name: "composer_drafts_source_turn_fk",
      columns: [table.workspaceId, table.sourceTurnId],
      foreignColumns: [sessionTurns.workspaceId, sessionTurns.id],
    }).onDelete("restrict"),
    subjectSession: uniqueIndex("composer_drafts_subject_session_uq").on(
      table.workspaceId,
      table.sessionId,
      table.subjectId,
    ),
    subjectValid: check(
      "composer_drafts_subject_check",
      sql`length(btrim(${table.subjectId})) > 0`,
    ),
    revisionValid: check("composer_drafts_revision_check", sql`${table.revision} >= 1`),
    latencyModeValid: check(
      "composer_drafts_latency_mode_check",
      sql`${table.latencyMode} in ('standard', 'priority', 'fast', 'ultrafast')`,
    ),
  }),
);

// Private pre-session composer truth. It is separate from composerDrafts so
// the established-session table keeps its mandatory session foreign key.
export const newSessionDrafts = pgTable(
  "new_session_drafts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    subjectId: text("subject_id").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull().default(1),
    text: text("text").notNull().default(""),
    resources: jsonb("resources").$type<unknown[]>().notNull().default([]),
    tools: jsonb("tools").$type<unknown[]>().notNull().default([]),
    model: text("model").notNull(),
    reasoningEffort: text("reasoning_effort").notNull(),
    latencyMode: text("latency_mode").notNull().default("standard"),
    sessionOptions: jsonb("session_options").$type<Record<string, unknown>>().notNull().default({}),
    // Project provenance is schema-owned so rolling old Drizzle binaries do
    // not select or overwrite it while updating the public draft columns.
    // A null snapshot means absent/unknown; a non-null snapshot plus a null
    // channel means explicit Default provenance.
    selectedProjectChannelId: uuid("selected_project_channel_id"),
    selectedProjectComputeSnapshot: jsonb("selected_project_compute_snapshot").$type<
      Record<string, unknown>
    >(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "new_session_drafts_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    subjectWorkspace: uniqueIndex("new_session_drafts_subject_workspace_uq").on(
      table.workspaceId,
      table.subjectId,
    ),
    subjectValid: check(
      "new_session_drafts_subject_check",
      sql`length(btrim(${table.subjectId})) > 0`,
    ),
    revisionValid: check("new_session_drafts_revision_check", sql`${table.revision} >= 1`),
    latencyModeValid: check(
      "new_session_drafts_latency_mode_check",
      sql`${table.latencyMode} in ('standard', 'priority', 'fast', 'ultrafast')`,
    ),
    projectProvenanceValid: check(
      "new_session_drafts_project_provenance_check",
      sql`(${table.selectedProjectComputeSnapshot} is null and ${table.selectedProjectChannelId} is null) or jsonb_typeof(${table.selectedProjectComputeSnapshot}) = 'object'`,
    ),
  }),
);
