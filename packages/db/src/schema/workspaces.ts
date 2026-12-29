import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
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

export const workspaces = pgTable(
  "workspaces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug"),
    externalSource: text("external_source"),
    externalId: text("external_id"),
    // White-label agent persona template override. NULL means the deployment
    // default (OPENGENI_AGENT_INSTRUCTIONS_TEMPLATE / DEFAULT_AGENT_INSTRUCTIONS).
    agentInstructions: text("agent_instructions"),
    // Growth-ready per-workspace settings bag (migration 0045). Migration 0393
    // makes Memory enabled by default; explicit false remains authoritative.
    settings: jsonb("settings")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({ memoryEnabled: true }),
    // The workspace's default rig (migration 0047). NULL ⇒ no default; sessions
    // created without an explicit rig ride no rig (today's behavior exactly). FK
    // (-> rigs(id) ON DELETE SET NULL) lives in migration 0047, not a Drizzle
    // .references(), because `rigs` is declared later in this file (same
    // forward-reference pattern as sessions.activeSandboxId). Consumed in M3.
    defaultRigId: uuid("default_rig_id"),
    // Workspace-wide viewer admission intent set by the warm-meter reaper when
    // managed credits or the monthly warm allowance are exhausted. It is
    // deliberately independent of a lease so a dashboard cannot re-arm a
    // draining box or spawn a cold successor before a fresh limit evaluation
    // clears the gate.
    sandboxViewerForceDrainReason: text("sandbox_viewer_force_drain_reason", {
      enum: ["balance", "warm_cap"],
    }),
    sandboxViewerForceDrainRequestedAt: timestamp("sandbox_viewer_force_drain_requested_at", {
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    account: index("workspaces_account_idx").on(table.accountId),
    accountCreated: index("workspaces_account_created_idx").on(
      table.accountId,
      table.createdAt,
      table.id,
    ),
    accountSlug: uniqueIndex("workspaces_account_slug_idx")
      .on(table.accountId, table.slug)
      .where(sql`${table.slug} is not null`),
    external: uniqueIndex("workspaces_external_idx").on(
      table.accountId,
      table.externalSource,
      table.externalId,
    ),
    sandboxViewerForceDrain: index("workspaces_sandbox_viewer_force_drain_idx")
      .on(table.id)
      .where(sql`${table.sandboxViewerForceDrainReason} is not null`),
    sandboxViewerForceDrainValid: check(
      "workspaces_sandbox_viewer_force_drain_check",
      sql`(
          ${table.sandboxViewerForceDrainReason} is null
          and ${table.sandboxViewerForceDrainRequestedAt} is null
        ) or (
          ${table.sandboxViewerForceDrainReason} in ('balance', 'warm_cap')
          and ${table.sandboxViewerForceDrainRequestedAt} is not null
        )`,
    ),
  }),
);

/**
 * "Your default machine" (migration 1090): one person's own placement for the
 * new chats they start in one workspace, ahead of the workspace default.
 * Personal (RLS: own subject only). Session creation revalidates it on every
 * use and falls back to the workspace default when it is no longer usable.
 */
export const workspaceMemberExecutionDefaults = pgTable(
  "workspace_member_execution_defaults",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    subjectId: text("subject_id").notNull(),
    target: jsonb("target").$type<Record<string, unknown>>().notNull(),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.subjectId] }),
    foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  ],
);

// One target-schema-local deployment fallback. The migration runner reconciles
// this singleton from OPENGENI_MAX_NESTED_AGENT_DEPTH; session admission locks
// and reads it through the SECURITY DEFINER capability installed by the
// boundary migration so the application role cannot mutate policy authority.
export const nestedAgentDepthConfiguration = pgTable(
  "nested_agent_depth_configuration",
  {
    singleton: boolean("singleton").primaryKey().notNull().default(true),
    maxNestedAgentDepth: integer("max_nested_agent_depth").notNull(),
    policySource: text("policy_source").$type<"deployment" | "default">().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    singletonOnly: check(
      "nested_agent_depth_configuration_singleton_check",
      sql`${table.singleton}`,
    ),
    maxValid: check(
      "nested_agent_depth_configuration_max_check",
      sql`${table.maxNestedAgentDepth} >= 0`,
    ),
    sourceValid: check(
      "nested_agent_depth_configuration_source_check",
      sql`${table.policySource} in ('deployment', 'default')`,
    ),
  }),
);

// Legacy rolling-compatibility shape, not the activity clock for new readers or
// writers. Retain until old binaries and SQL lifecycle finalizers are retired.
export const workspaceSessionActivityRevisions = pgTable(
  "workspace_session_activity_revisions",
  {
    workspaceId: uuid("workspace_id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull().default(0),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "workspace_session_activity_revisions_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    revisionValid: check(
      "workspace_session_activity_revisions_revision_check",
      sql`${table.revision} >= 0`,
    ),
  }),
);
