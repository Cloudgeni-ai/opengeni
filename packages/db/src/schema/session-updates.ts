import {
  type ClaudeProviderAccountAuthoritySnapshotV1,
  type McpConnectionAccountBinding,
  type McpPersonalConnectionDelegation,
  type SubscriptionPersonalAuthorityV2,
  WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  type XaiProviderAccountAuthoritySnapshotV1,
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
import { losslessCodecVersion, losslessJsonb, losslessText } from "../lossless-columns";
import { managedAccounts } from "./accounts";
import { sessionTurns } from "./session-turns";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

export const sessionSystemUpdates = pgTable(
  "session_system_updates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    classification: text("classification").notNull().default("info"),
    sourceId: text("source_id").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    summary: losslessText("summary").notNull(),
    summaryCodecVersion: losslessCodecVersion("summary_codec_version"),
    payload: losslessJsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    payloadCodecVersion: losslessCodecVersion("payload_codec_version"),
    lineage: jsonb("lineage").$type<Record<string, unknown>>().notNull().default({}),
    // Private immutable authority frozen when this machine input is accepted.
    // Public projections intentionally omit connection ids and owner subjects.
    personalConnectionDelegations: jsonb("personal_connection_delegations")
      .$type<McpPersonalConnectionDelegation[]>()
      .notNull()
      .default([]),
    mcpAccountBindings: jsonb("mcp_account_bindings").$type<McpConnectionAccountBinding[] | null>(),
    xaiProviderAccountAuthoritySnapshot: jsonb("xai_provider_account_authority_snapshot")
      .$type<XaiProviderAccountAuthoritySnapshotV1>()
      .notNull()
      .default(WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1),
    claudeProviderAccountAuthoritySnapshot: jsonb("claude_provider_account_authority_snapshot")
      .$type<ClaudeProviderAccountAuthoritySnapshotV1>()
      .notNull()
      .default(WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1),
    // M3 v2 slot (0688): the Codex entry frozen with the update; copied, never
    // recomputed, by the turn that delivers it. NULL before the cutover.
    subscriptionAuthority: jsonb(
      "subscription_authority",
    ).$type<SubscriptionPersonalAuthorityV2 | null>(),
    // Private scheduled-occurrence authority linkage. Public update/event
    // projections intentionally omit this producer identifier.
    scheduledTaskRunId: uuid("scheduled_task_run_id"),
    // pending is visible queue truth; delivered means its exact model-memory
    // batch was durably claimed. Terminal cancellation/supersession is explicit.
    state: text("state").notNull().default("pending"),
    deliveredTurnId: uuid("delivered_turn_id").references(() => sessionTurns.id, {
      onDelete: "set null",
    }),
    // Migration owns the forward FK to session_history_items, declared later.
    // Every member of one claimed batch points at the exact model-memory row.
    deliveredHistoryItemId: uuid("delivered_history_item_id"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // The personal machine's owner let this informational update from someone
    // else's work continue under the owner's receiving context (0916). Set
    // only by continue_session_waiting_work; the producer receipt is unchanged.
    continuedBySubjectId: text("continued_by_subject_id"),
    continuedAt: timestamp("continued_at", { withTimezone: true }),
  },
  (table) => ({
    kindValid: check(
      "system_updates_kind_check",
      sql`${table.kind} in ('scheduled_occurrence', 'goal_continuation', 'agent_message', 'agent_steer_instruction', 'session_wait_timeout', 'background_command_result', 'child_terminal_result', 'media_generation_result', 'child_requires_action', 'child_requires_action_resolved', 'child_paused', 'child_waiting_capacity', 'child_progress', 'secret_use_approval_decided', 'capability_setup_completed')`,
    ),
    payloadKindValid: check(
      "system_updates_payload_kind_check",
      sql`${table.payload} ->> 'type' = ${table.kind}`,
    ),
    stateValid: check(
      "system_updates_state_check",
      sql`${table.state} in ('pending', 'delivered', 'cancelled', 'superseded', 'failed')`,
    ),
    dedupe: uniqueIndex("session_system_updates_dedupe_uq").on(
      table.workspaceId,
      table.sessionId,
      table.dedupeKey,
    ),
    pending: index("session_system_updates_pending_idx").on(
      table.workspaceId,
      table.sessionId,
      table.state,
      table.createdAt,
    ),
    // Producer-side supersession / resolution of one child's pending notices
    // of one kind on the parent (migration 0325).
    pendingKindSource: index("session_system_updates_pending_kind_source_idx")
      .on(table.workspaceId, table.sessionId, table.kind, table.sourceId)
      .where(sql`${table.state} = 'pending'`),
    pendingTerminalRepair: index("session_system_updates_pending_terminal_repair_idx")
      .on(table.workspaceId, table.sessionId, table.sourceId, table.dedupeKey)
      .where(sql`${table.state} = 'pending' and ${table.kind} = 'child_terminal_result'`),
    // "Did this turn consume awaited machine input?" in the session input-wait
    // deciding-turn predicate, probed once per candidate turn (migration 0787).
    deliveredTurn: index("session_system_updates_delivered_turn_idx")
      .on(table.workspaceId, table.deliveredTurnId)
      .where(sql`${table.deliveredTurnId} is not null`),
    // Deleting a history item (archive purge, session deletion) checks the
    // deferred session_system_updates_history_item_fk by delivered_history_item_id
    // alone; without its own index that check scans every workspace's entries.
    deliveredHistoryItem: index("session_system_updates_delivered_history_item_idx")
      .on(table.deliveredHistoryItemId)
      .where(sql`${table.deliveredHistoryItemId} is not null`),
    onePendingSteer: uniqueIndex("session_system_updates_one_pending_steer_idx")
      .on(table.workspaceId, table.sessionId)
      .where(sql`${table.kind} = 'agent_steer_instruction' and ${table.state} = 'pending'`),
    deliveryHistoryValid: check(
      "session_system_updates_delivery_history_check",
      sql`(
        (${table.state} = 'delivered' and ${table.deliveredHistoryItemId} is not null)
        or
        (${table.state} <> 'delivered' and ${table.deliveredHistoryItemId} is null)
      )`,
    ),
  }),
);

/**
 * Durable child-terminal producer outbox. The source terminal transaction
 * inserts this row; fan-in delivery marks it delivered inside
 * addSessionSystemUpdateWithSourceMutation. A bounded reconciler may retry a
 * committed row after any worker/process death without duplicating a member.
 */
export const sessionSystemUpdateOutbox = pgTable(
  "session_system_update_outbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sourceSessionId: uuid("source_session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    targetSessionId: uuid("target_session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    dedupeKey: text("dedupe_key").notNull(),
    kind: text("kind").notNull(),
    classification: text("classification").notNull(),
    sourceId: text("source_id").notNull(),
    summary: losslessText("summary").notNull(),
    summaryCodecVersion: losslessCodecVersion("summary_codec_version"),
    payload: losslessJsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    payloadCodecVersion: losslessCodecVersion("payload_codec_version"),
    lineage: jsonb("lineage").$type<Record<string, unknown>>().notNull().default({}),
    // Exact private authority copied from the causal parent turn in the source
    // terminal transaction. Delivery retries cannot replace this snapshot.
    personalConnectionDelegations: jsonb("personal_connection_delegations")
      .$type<McpPersonalConnectionDelegation[]>()
      .notNull()
      .default([]),
    mcpAccountBindings: jsonb("mcp_account_bindings").$type<McpConnectionAccountBinding[] | null>(),
    xaiProviderAccountAuthoritySnapshot: jsonb("xai_provider_account_authority_snapshot")
      .$type<XaiProviderAccountAuthoritySnapshotV1>()
      .notNull()
      .default(WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1),
    claudeProviderAccountAuthoritySnapshot: jsonb("claude_provider_account_authority_snapshot")
      .$type<ClaudeProviderAccountAuthoritySnapshotV1>()
      .notNull()
      .default(WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1),
    // M3 v2 slot (0688), copied onto the update the outbox row delivers.
    subscriptionAuthority: jsonb(
      "subscription_authority",
    ).$type<SubscriptionPersonalAuthorityV2 | null>(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    updateId: uuid("update_id"),
    lastError: text("last_error"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    kindValid: check(
      "system_update_outbox_kind_check",
      sql`${table.kind} in ('child_terminal_result', 'child_requires_action', 'child_requires_action_resolved', 'child_paused', 'child_waiting_capacity', 'child_progress')`,
    ),
    payloadKindValid: check(
      "system_update_outbox_payload_kind_check",
      sql`${table.payload} ->> 'type' = ${table.kind}`,
    ),
    dedupe: uniqueIndex("session_system_update_outbox_dedupe_uq").on(
      table.workspaceId,
      table.dedupeKey,
    ),
    pending: index("session_system_update_outbox_pending_idx").on(table.status, table.createdAt),
    // Transaction start order is not settlement order. Seek by the numeric
    // idle boundary, excluding failed-turn and pre-claim notices.
    idleEpisode: index("session_system_update_outbox_idle_episode_idx")
      .on(
        table.workspaceId,
        table.sourceSessionId,
        table.targetSessionId,
        sql`(substring(${table.dedupeKey} from '^child-completion:[0-9a-f-]{36}:([0-9]{1,10})$'))::bigint`,
      )
      .where(
        sql`${table.kind} = 'child_terminal_result' AND ${table.dedupeKey} ~ '^child-completion:[0-9a-f-]{36}:[0-9]{1,10}$'`,
      ),
    // The newest terminal notice a child wrote for its parent, which decides
    // whether that child's failure is already the parent agent's (migration 1360).
    childTerminalSource: index("session_system_update_outbox_child_terminal_source_idx")
      .on(
        table.workspaceId,
        table.sourceSessionId,
        table.targetSessionId,
        table.createdAt,
        table.id,
      )
      .where(sql`${table.kind} = 'child_terminal_result'`),
  }),
);

/**
 * Transactional delivery ledger for session-workflow wakeups. Postgres owns
 * work eligibility; Temporal signals are only nudges. One coalescing row per
 * session makes a committed mutation repairable without periodically scanning
 * every session that happens to look runnable.
 */
export const sessionWorkflowWakeOutbox = pgTable(
  "session_workflow_wake_outbox",
  {
    sessionId: uuid("session_id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    temporalWorkflowId: text("temporal_workflow_id").notNull(),
    wakeRevision: bigint("wake_revision", { mode: "number" }).notNull().default(1),
    deliveredRevision: bigint("delivered_revision", { mode: "number" }).notNull().default(0),
    controlRevision: bigint("control_revision", { mode: "number" }).notNull().default(0),
    reason: text("reason").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    revisionValid: check(
      "session_workflow_wake_outbox_revision_check",
      sql`${table.wakeRevision} > 0 and ${table.deliveredRevision} >= 0 and ${table.deliveredRevision} <= ${table.wakeRevision}`,
    ),
    revisionSafe: check(
      "session_workflow_wake_outbox_revision_safe_check",
      sql`${table.wakeRevision} <= 9007199254740991 and ${table.deliveredRevision} <= 9007199254740991`,
    ),
    controlRevisionValid: check(
      "session_workflow_wake_outbox_control_revision_check",
      sql`${table.controlRevision} >= 0 and ${table.controlRevision} <= ${table.wakeRevision} and ${table.controlRevision} <= 9007199254740991`,
    ),
    workspaceAccount: foreignKey({
      name: "session_workflow_wake_outbox_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSessionFk: foreignKey({
      name: "session_workflow_wake_outbox_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    workspaceSession: uniqueIndex("session_workflow_wake_outbox_workspace_session_uq").on(
      table.workspaceId,
      table.sessionId,
    ),
    pending: index("session_workflow_wake_outbox_pending_idx")
      .on(table.nextAttemptAt, table.updatedAt, table.sessionId)
      .where(sql`${table.wakeRevision} > ${table.deliveredRevision}`),
  }),
);
