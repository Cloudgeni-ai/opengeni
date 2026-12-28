import {
  type ClaudeProviderAccountAuthoritySnapshotV1,
  type FirstPartyMcpToolName,
  type McpPersonalConnectionDelegation,
  type Permission,
  type SubscriptionPersonalAuthorityV2,
  type VaultPolicy,
  WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  type XaiProviderAccountAuthoritySnapshotV1,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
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
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

export const scheduledTasks = pgTable(
  "scheduled_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    ownerSubjectId: text("owner_subject_id"),
    // Who can read the schedule (migration 0720): everyone in the workspace, or
    // only its owner. Not execution configuration; excluded from the digest.
    visibility: text("visibility").notNull().default("workspace_shared"),
    status: text("status").notNull().default("active"),
    schedule: jsonb("schedule").$type<unknown>().notNull(),
    temporalScheduleId: text("temporal_schedule_id").notNull(),
    runMode: text("run_mode").notNull().default("new_session_per_run"),
    overlapPolicy: text("overlap_policy").notNull().default("allow_concurrent"),
    action: jsonb("action").$type<unknown>().notNull().default({ kind: "agent_turn" }),
    agentConfig: jsonb("agent_config").$type<unknown>().notNull(),
    // Vault narrowing for every run (0739), applied when the run resolves
    // secret references; `{ mode: "all" }` adds no narrowing.
    vaultPolicy: jsonb("vault_policy").$type<VaultPolicy>().notNull().default({ mode: "all" }),
    createdByKind: text("created_by_kind").notNull().default("service"),
    createdBySubjectId: text("created_by_subject_id").notNull().default("unattributed-legacy"),
    createdByContext: jsonb("created_by_context")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({ backfill: true }),
    // Funding origin of whoever set the task up (`BillingOrigin`), frozen at
    // creation and inherited by every run. Null is legacy and billed as app.
    billingOrigin: text("billing_origin"),
    personalConnectionDelegations: jsonb("personal_connection_delegations")
      .$type<McpPersonalConnectionDelegation[]>()
      .notNull()
      .default([]),
    xaiProviderAccountAuthoritySnapshot: jsonb("xai_provider_account_authority_snapshot")
      .$type<XaiProviderAccountAuthoritySnapshotV1>()
      .notNull()
      .default(WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1),
    claudeProviderAccountAuthoritySnapshot: jsonb("claude_provider_account_authority_snapshot")
      .$type<ClaudeProviderAccountAuthoritySnapshotV1>()
      .notNull()
      .default(WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1),
    // M3 v2 slot (0688): frozen at task creation; a firing copies it (or its
    // current revision authority's value), never recomputes it.
    subscriptionAuthority: jsonb(
      "subscription_authority",
    ).$type<SubscriptionPersonalAuthorityV2 | null>(),
    authorityRevision: bigint("authority_revision", { mode: "number" }).notNull().default(1),
    // The migration-owned BEFORE INSERT/UPDATE trigger replaces this client
    // placeholder with the canonical whole-row execution digest.
    executionDigest: text("execution_digest")
      .notNull()
      .$defaultFn(() => ""),
    reusableSessionId: uuid("reusable_session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),
    // The rig this task's runs ride; the active version is resolved per fire
    // (migration 0047). NULL ⇒ no rig. FK (-> rigs(id) ON DELETE SET NULL) lives
    // in migration 0047 (forward-reference pattern). Consumed in M3.
    rigId: uuid("rig_id"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    // Frozen creator boundary for tasks created by a live agent attempt
    // (migration 0428): generated sessions inherit these instead of the
    // deployment default. NULL for human/API creates.
    creatorFirstPartyMcpTools: jsonb("creator_first_party_mcp_tools").$type<
      FirstPartyMcpToolName[]
    >(),
    creatorFirstPartyMcpPermissions: jsonb("creator_first_party_mcp_permissions").$type<
      Permission[]
    >(),
    creatorSessionPolicy: jsonb("creator_session_policy").$type<{
      agentAccess: string | null;
      scopeSubjectId: string | null;
      memoryScope: string | null;
    }>(),
    // Opt-in at creation (migration 1100): only the frozen creator principal
    // may change, run, resume or delete the task; agent attempts never may.
    // Mutation authority, not execution configuration: excluded from the digest.
    creatorLocked: boolean("creator_locked").notNull().default(false),
    // With overlap_policy 'steer': runs reach the chat at its next model step
    // whoever started its turn (migration 2184). Excluded from the digest.
    steersAnyTurn: boolean("steers_any_turn").notNull().default(false),
    // Changed with a credential limited to selected workspaces (2309). Not part
    // of the execution digest.
    limitedCredential: boolean("limited_credential"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    temporalScheduleId: uniqueIndex("scheduled_tasks_workspace_temporal_schedule_id_idx").on(
      table.workspaceId,
      table.temporalScheduleId,
    ),
    sessionTarget: index("scheduled_tasks_workspace_session_target_idx")
      .on(table.workspaceId, table.reusableSessionId)
      .where(sql`${table.deletedAt} is null`),
    status: index("scheduled_tasks_workspace_status_idx").on(table.workspaceId, table.status),
    // Migration 2062: what a workspace saved since a time (secret_delete's erase).
    updated: index("scheduled_tasks_workspace_updated_idx")
      .on(table.workspaceId, table.updatedAt)
      .where(sql`${table.deletedAt} is null`),
  }),
);

/** Durable latest-state synchronization after schedule retirement. */
export const scheduledTaskScheduleOutbox = pgTable(
  "scheduled_task_schedule_outbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id").notNull().unique(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    temporalScheduleId: text("temporal_schedule_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    /** Migration 2020: the entry id the scheduler permanently rejected (failed while equal to id). */
    rejectedEntryId: uuid("rejected_entry_id"),
  },
  (table) => ({
    due: index("scheduled_task_schedule_outbox_due_idx").on(table.nextAttemptAt, table.id),
  }),
);

/**
 * Migration 0792: one review per schedule of its newest settled scheduled run.
 * A blocked schedule tells its owner once (`notified`) or pauses itself when
 * no later run can start until a person acts (`paused`). Owner-run lifecycle
 * code writes it under the task lock; see `scheduled-task-blockers.ts`.
 */
export const scheduledTaskBlockerReviews = pgTable(
  "scheduled_task_blocker_reviews",
  {
    taskId: uuid("task_id")
      .primaryKey()
      .references(() => scheduledTasks.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    reviewedRunId: uuid("reviewed_run_id"),
    state: text("state").notNull().default("clear"),
    reason: text("reason"),
    message: text("message"),
    blockedRunId: uuid("blocked_run_id"),
    blockedSince: timestamp("blocked_since", { withTimezone: true }),
    noticeSessionId: uuid("notice_session_id"),
    noticeKey: text("notice_key"),
    noticePending: text("notice_pending"),
    noticePayload: jsonb("notice_payload"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspace: index("scheduled_task_blocker_reviews_workspace_idx").on(
      table.workspaceId,
      table.taskId,
    ),
  }),
);

/**
 * Durable ownership of Temporal schedules whose database owner was deleted.
 * No workspace/account foreign key: deletion cleanup survives the cascade.
 * Cross-workspace claim/settlement uses migration-owned lifecycle functions.
 */
export const temporalScheduleCleanupOutbox = pgTable(
  "temporal_schedule_cleanup_outbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    temporalScheduleId: text("temporal_schedule_id").notNull(),
    scheduledTaskId: uuid("scheduled_task_id"),
    connectorCleanupSubjectId: text("connector_cleanup_subject_id"),
    connectorCleanupSnapshot: jsonb("connector_cleanup_snapshot"),
    connectorCleanupCompletedAt: timestamp("connector_cleanup_completed_at", {
      withTimezone: true,
    }),
    claimId: uuid("claim_id"),
    claimUntil: timestamp("claim_until", { withTimezone: true }),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    schedule: uniqueIndex("temporal_schedule_cleanup_outbox_schedule_uq").on(
      table.temporalScheduleId,
    ),
    due: index("temporal_schedule_cleanup_outbox_due_idx").on(
      table.nextAttemptAt,
      table.claimUntil,
      table.id,
    ),
    valid: check(
      "temporal_schedule_cleanup_outbox_valid_chk",
      sql`length(${table.temporalScheduleId}) between 1 and 512
        and ${table.attemptCount} >= 0
        and ((${table.claimId} is null and ${table.claimUntil} is null)
          or (${table.claimId} is not null and ${table.claimUntil} is not null))
        and ((${table.scheduledTaskId} is null and ${table.connectorCleanupSubjectId} is null
              and ${table.connectorCleanupSnapshot} is null)
          or (${table.scheduledTaskId} is not null and ${table.connectorCleanupSubjectId} is not null
              and ${table.connectorCleanupSnapshot} is not null))
        and (${table.connectorCleanupSnapshot} is not null
          or ${table.connectorCleanupCompletedAt} is null)
        and (${table.connectorCleanupSubjectId} is null
          or octet_length(${table.connectorCleanupSubjectId}) between 1 and 4096)
        and (${table.connectorCleanupSnapshot} is null or (
          jsonb_typeof(${table.connectorCleanupSnapshot}) = 'object'
          and ${table.connectorCleanupSnapshot} ?& array[
            'version','taskId','accountId','workspaceId','connectorKind','connectionId',
            'connectionVersion','sourceId','sourceLifecycleGeneration',
            'sourceConfigGeneration','externalSourceId','subjectId'
          ]
          and ${table.connectorCleanupSnapshot} - array[
            'version','taskId','accountId','workspaceId','connectorKind','connectionId',
            'connectionVersion','sourceId','sourceLifecycleGeneration',
            'sourceConfigGeneration','externalSourceId','subjectId'
          ]::text[] = '{}'::jsonb
          and jsonb_typeof(${table.connectorCleanupSnapshot}->'version') = 'number'
          and jsonb_typeof(${table.connectorCleanupSnapshot}->'taskId') = 'string'
          and jsonb_typeof(${table.connectorCleanupSnapshot}->'accountId') = 'string'
          and jsonb_typeof(${table.connectorCleanupSnapshot}->'workspaceId') = 'string'
          and jsonb_typeof(${table.connectorCleanupSnapshot}->'connectorKind') = 'string'
          and jsonb_typeof(${table.connectorCleanupSnapshot}->'connectionId') = 'string'
          and jsonb_typeof(${table.connectorCleanupSnapshot}->'connectionVersion') = 'number'
          and jsonb_typeof(${table.connectorCleanupSnapshot}->'sourceId') = 'string'
          and jsonb_typeof(${table.connectorCleanupSnapshot}->'sourceLifecycleGeneration') = 'number'
          and jsonb_typeof(${table.connectorCleanupSnapshot}->'sourceConfigGeneration') = 'number'
          and jsonb_typeof(${table.connectorCleanupSnapshot}->'externalSourceId') = 'string'
          and jsonb_typeof(${table.connectorCleanupSnapshot}->'subjectId') = 'string'
          and ${table.connectorCleanupSnapshot}->>'version' = '1'
          and ${table.connectorCleanupSnapshot}->>'connectorKind' in ('google_drive','atlassian')
          and ${table.connectorCleanupSnapshot}->>'subjectId' = ${table.connectorCleanupSubjectId}
          and ${table.connectorCleanupSnapshot}->>'taskId' = ${table.scheduledTaskId}::text
          and ${table.connectorCleanupSnapshot}->>'accountId' = ${table.accountId}::text
          and ${table.connectorCleanupSnapshot}->>'workspaceId' = ${table.workspaceId}::text
          and octet_length(${table.connectorCleanupSnapshot}->>'externalSourceId') between 1 and 2048
          and octet_length(${table.connectorCleanupSnapshot}->>'subjectId') between 1 and 4096
          and ${table.connectorCleanupSnapshot}->>'taskId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          and ${table.connectorCleanupSnapshot}->>'accountId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          and ${table.connectorCleanupSnapshot}->>'workspaceId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          and ${table.connectorCleanupSnapshot}->>'connectionId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          and ${table.connectorCleanupSnapshot}->>'sourceId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          and ${table.connectorCleanupSnapshot}->>'connectionVersion' ~ '^[1-9][0-9]*$'
          and ${table.connectorCleanupSnapshot}->>'sourceLifecycleGeneration' ~ '^[1-9][0-9]*$'
          and ${table.connectorCleanupSnapshot}->>'sourceConfigGeneration' ~ '^[1-9][0-9]*$'
          and (${table.connectorCleanupSnapshot}->>'connectionVersion')::numeric <= 9007199254740991
          and (${table.connectorCleanupSnapshot}->>'sourceLifecycleGeneration')::numeric <= 9007199254740991
          and (${table.connectorCleanupSnapshot}->>'sourceConfigGeneration')::numeric <= 9007199254740991
        ))
        and (${table.lastError} is null or length(${table.lastError}) <= 2000)`,
    ),
  }),
);

export const scheduledTaskRuns = pgTable(
  "scheduled_task_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskId: uuid("task_id")
      .notNull()
      .references(() => scheduledTasks.id),
    taskAuthorityRevision: bigint("task_authority_revision", {
      mode: "number",
    }),
    taskExecutionDigest: text("task_execution_digest"),
    status: text("status").notNull().default("queued"),
    triggerType: text("trigger_type").notNull(),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    firedAt: timestamp("fired_at", { withTimezone: true }).notNull().defaultNow(),
    sessionId: uuid("session_id").references(() => sessions.id),
    // The chat this run worked in, once it was deleted (2173). Only the run
    // fence sets it; the chat's deletion record decides who sees the run.
    deletedSessionId: uuid("deleted_session_id"),
    triggerEventId: uuid("trigger_event_id"),
    actionKind: text("action_kind").notNull().default("agent_turn"),
    knowledgeSyncRunId: uuid("knowledge_sync_run_id"),
    knowledgeSummary: jsonb("knowledge_summary").$type<Record<string, unknown>>(),
    // App data sync runs: what the run read and wrote (1520).
    syncSummary: jsonb("sync_summary").$type<Record<string, unknown>>(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    // Stable Temporal producer identity. Activity replay/re-dispatch returns
    // the exact run instead of allocating a second schedule source row.
    producerKey: text("producer_key"),
    // Complete credential-free accepted execution truth. It is private worker
    // authority and never appears in public scheduled-run projections.
    acceptedExecutionSnapshot: jsonb("accepted_execution_snapshot").$type<unknown>(),
    acceptedExecutionDigest: text("accepted_execution_digest"),
    admissionDiagnostic: jsonb("admission_diagnostic").$type<unknown>(),
    admissionRefusal: jsonb("admission_refusal").$type<unknown>(),
    error: text("error"),
    // The failed turn's own failure (its code, and the refusal class and model
    // a subscription refusal names), copied from its turn.failed event when
    // the turn settles the run (2074). Null for other runs and for runs
    // settled before 2074; `error` stays the generic `scheduled_turn_failed`.
    turnFailure: jsonb("turn_failure").$type<unknown>(),
    // Decided once at dispatch for a task that steers any turn (2184); see
    // `ScheduledTaskRunSteerOutcome`. Null for every other run.
    steerOutcome: text("steer_outcome"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    taskCreated: index("scheduled_task_runs_workspace_task_created_idx").on(
      table.workspaceId,
      table.taskId,
      table.createdAt,
    ),
    session: index("scheduled_task_runs_workspace_session_idx").on(
      table.workspaceId,
      table.sessionId,
    ),
    producer: uniqueIndex("scheduled_task_runs_producer_key_uq")
      .on(table.workspaceId, table.producerKey)
      .where(sql`${table.producerKey} is not null`),
  }),
);
