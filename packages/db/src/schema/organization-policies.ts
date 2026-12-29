import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { workspaces } from "./workspaces";

// Per-workspace model/provider availability policy — the HARD blocker deciding
// which providers/models may serve a turn in this workspace AT ALL. NULL columns
// mean unrestricted (today's behavior for every workspace without a row). A
// non-null allowed_providers is a strict allowlist over provider identities
// (the same identities the model router resolves to, with the built-in
// OpenAI/Azure client — including the legacy resolveTurnModel-null fallback —
// mapped to one well-known id); a non-null allowed_models is an additional
// exact-model-id allowlist. Enforced at the API model-choke points (422) and,
// authoritatively, in the worker immediately after turn model resolution: a
// blocked resolution NEVER reaches a model call and NEVER silently remaps.
// This exists so a codex-subscription workspace can be fail-closed to codex —
// a turn can wait/fail loud, but can never fall through to the paid built-in.
export const workspaceModelPolicies = pgTable(
  "workspace_model_policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    allowedProviders: text("allowed_providers").array(),
    allowedModels: text("allowed_models").array(),
    // 1972: a listed model also allows its catalog-declared newer versions on
    // the same route. Null reads as false (exact ids only).
    includeNewerModels: boolean("include_newer_models"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspace: uniqueIndex("workspace_model_policies_workspace_idx").on(table.workspaceId),
  }),
);

// Model defaults every workspace in the organization follows until it sets its
// own: the default model for new work, the model allowlist for workspaces with
// no policy row, and compaction triggers by exact model id. One row per
// organization; absent reads as no defaults.
export const organizationModelDefaults = pgTable("organization_model_defaults", {
  accountId: uuid("account_id")
    .primaryKey()
    .references(() => managedAccounts.id, { onDelete: "cascade" }),
  sessionDefaults: jsonb("session_defaults").$type<{
    model: string;
    reasoningEffort: string;
  } | null>(),
  allowedProviders: text("allowed_providers").array(),
  allowedModels: text("allowed_models").array(),
  // 1972: see workspace_model_policies.include_newer_models.
  includeNewerModels: boolean("include_newer_models"),
  modelCompactionThresholds: jsonb("model_compaction_thresholds")
    .$type<Record<string, number>>()
    .notNull()
    .default({}),
  // Voice settings by realtime model id (0895); a workspace's own win.
  realtimeVoice: jsonb("realtime_voice").$type<Record<string, unknown>>().notNull().default({}),
  // Realtime voice model new voice conversations start with (0903); null is automatic.
  realtimeDefaultModel: text("realtime_default_model"),
  // 1998: model pickers show only the newest version of each model for people
  // without their own choice. Null reads as off. Visibility only.
  newestModelVersionsOnly: boolean("newest_model_versions_only"),
  updatedBySubjectId: text("updated_by_subject_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Whether owners and admins may give an agent session admin access (0691).
export const organizationAgentAdminAccess = pgTable("organization_agent_admin_access", {
  accountId: uuid("account_id")
    .primaryKey()
    .references(() => managedAccounts.id, { onDelete: "cascade" }),
  sessionAdminAccessAllowed: boolean("session_admin_access_allowed").notNull().default(false),
  // 0971: agents in a chat a person started may do app actions for them, each
  // change after they confirm it in the chat. On unless an owner or admin
  // turns it off.
  chatActionsAllowed: boolean("chat_actions_allowed").notNull().default(true),
  updatedBySubjectId: text("updated_by_subject_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// An organization's privacy choices (0723): whether new chats and schedules
// start as Workspace or Only me, and whether admins see that other people's
// Only me schedules exist. No row means Workspace and on.
export const organizationPrivacyPreferences = pgTable("organization_privacy_preferences", {
  accountId: uuid("account_id")
    .primaryKey()
    .references(() => managedAccounts.id, { onDelete: "cascade" }),
  defaultVisibility: text("default_visibility")
    .$type<"workspace_shared" | "user_private">()
    .notNull()
    .default("workspace_shared"),
  // Off: only owners and admins connect new machines of their own (1148).
  membersConnectOwnMachines: boolean("members_connect_own_machines").notNull().default(true),
  adminsSeePrivateSchedules: boolean("admins_see_private_schedules").notNull().default(true),
  personalWorkspacesEnabled: boolean("personal_workspaces_enabled").notNull().default(true),
  // The most each person spends from the organization's credits in their own
  // Personal workspace per calendar month, in USD micros (1147). Null: no limit.
  personalWorkspaceMonthlyCredits: bigint("personal_workspace_monthly_credits", {
    mode: "number",
  }),
  // How usage that spends no credits counts there (2027): "list_price" counts
  // it at list price, null or "ignore" counts only credits.
  personalWorkspaceUnbilledUsage: text("personal_workspace_unbilled_usage").$type<
    "ignore" | "list_price"
  >(),
  updatedBySubjectId: text("updated_by_subject_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// An organization's EU-only inference setting (migration 1060). No row means
// off. The runtime reads it; only update_organization_inference_residency_v1 writes it.
export const organizationInferenceResidency = pgTable("organization_inference_residency", {
  accountId: uuid("account_id")
    .primaryKey()
    .references(() => managedAccounts.id, { onDelete: "cascade" }),
  euOnly: boolean("eu_only").notNull(),
  version: bigint("version", { mode: "number" }).notNull(),
  updatedBySubjectId: text("updated_by_subject_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Append-only history of EU-only inference changes (migration 1060). Each row
// is also the stored result of its operation id. No runtime privileges.
export const organizationInferenceResidencyEvents = pgTable(
  "organization_inference_residency_events",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    id: uuid("id").notNull(),
    actorSubjectId: text("actor_subject_id").notNull(),
    actorKind: text("actor_kind").$type<"browser_person" | "agent" | "api_key">().notNull(),
    requestedEuOnly: boolean("requested_eu_only").notNull(),
    expectedVersion: bigint("expected_version", { mode: "number" }).notNull(),
    previousEuOnly: boolean("previous_eu_only").notNull(),
    resultEuOnly: boolean("result_eu_only").notNull(),
    resultVersion: bigint("result_version", { mode: "number" }).notNull(),
    // Null only for an unchanged request before the first change.
    resultUpdatedAt: timestamp("result_updated_at", { withTimezone: true }),
    changed: boolean("changed").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "organization_inference_residency_events_pkey",
      columns: [table.accountId, table.id],
    }),
    // One version per change; unchanged requests repeat the current version.
    uniqueIndex("organization_inference_residency_events_version_key")
      .on(table.accountId, table.resultVersion)
      .where(sql`${table.changed}`),
  ],
);
