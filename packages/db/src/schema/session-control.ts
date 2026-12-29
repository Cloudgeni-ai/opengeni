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
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sessionTurnAttempts, sessionTurns } from "./session-turns";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

// One mandatory workspace-wide admission barrier. Every inference-admitting
// transaction locks this row before it touches a session; Pause/Resume and
// foreground Send/Steer advance its monotonic revision under FOR UPDATE.
export const workspaceInferenceControls = pgTable(
  "workspace_inference_controls",
  {
    workspaceId: uuid("workspace_id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull().default(0),
    workspaceState: text("workspace_state").notNull().default("active"),
    timerId: uuid("timer_id"),
    timerAction: text("timer_action"),
    timerDueAt: timestamp("timer_due_at", { withTimezone: true }),
    timerPauseForSeconds: integer("timer_pause_for_seconds"),
    timerPauseRevision: bigint("timer_pause_revision", { mode: "number" }),
    workspacePauseRevision: bigint("workspace_pause_revision", {
      mode: "number",
    }),
    reason: text("reason"),
    changedBy: text("changed_by"),
    changedAt: timestamp("changed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "workspace_inference_controls_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    timerDue: index("workspace_pause_timer_due_idx")
      .on(table.timerDueAt, table.workspaceId)
      .where(sql`${table.timerId} is not null`),
    timerShape: check(
      "workspace_pause_timer_shape",
      sql`
      (${table.timerId} is null and ${table.timerAction} is null and ${table.timerDueAt} is null
        and ${table.timerPauseForSeconds} is null and ${table.timerPauseRevision} is null)
      or (${table.timerId} is not null and ${table.timerAction} is not null and ${table.timerDueAt} is not null
        and ((${table.timerAction} = 'pause' and ${table.timerPauseRevision} is null)
          or (${table.timerAction} = 'resume' and ${table.timerPauseRevision} is not null and ${table.timerPauseForSeconds} is null))
        and (${table.timerPauseForSeconds} is null or ${table.timerPauseForSeconds} between 60 and 2592000))
    `,
    ),
    workspaceAccountIdentity: uniqueIndex("workspace_inference_controls_workspace_account_uq").on(
      table.workspaceId,
      table.accountId,
    ),
    stateValid: check(
      "workspace_inference_controls_state_check",
      sql`${table.workspaceState} in ('active', 'paused')`,
    ),
    pauseRevisionConsistent: check(
      "workspace_inference_controls_pause_revision_check",
      sql`(${table.workspaceState} = 'active' and ${table.workspacePauseRevision} is null)
        or (${table.workspaceState} = 'paused' and ${table.workspacePauseRevision} is not null)`,
    ),
    revisionValid: check(
      "workspace_inference_controls_revision_check",
      sql`${table.revision} >= 0 and (${table.workspacePauseRevision} is null or ${table.workspacePauseRevision} <= ${table.revision})`,
    ),
  }),
);

// One durable idempotency/operation record for every queue, control,
// foreground Send/Steer, and Agent MCP mutation. The database migration owns
// the NULLS NOT DISTINCT uniqueness form because Drizzle does not model it.
export const sessionCommandReceipts = pgTable(
  "session_command_receipts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    actorType: text("actor_type").notNull(),
    actorSubjectId: text("actor_subject_id"),
    actorAttemptId: uuid("actor_attempt_id"),
    action: text("action").notNull(),
    targetSessionId: uuid("target_session_id"),
    targetTurnId: uuid("target_turn_id"),
    operationKey: text("operation_key").notNull(),
    canonicalRequestHash: text("canonical_request_hash").notNull(),
    appliedControlRevision: bigint("applied_control_revision", {
      mode: "number",
    }),
    appliedQueueVersion: integer("applied_queue_version"),
    appliedTurnVersion: integer("applied_turn_version"),
    appliedDraftRevision: bigint("applied_draft_revision", { mode: "number" }),
    result: jsonb("result").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "session_command_receipts_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    actorAttempt: foreignKey({
      name: "session_command_receipts_actor_attempt_fk",
      columns: [table.workspaceId, table.actorAttemptId],
      foreignColumns: [sessionTurnAttempts.workspaceId, sessionTurnAttempts.id],
    }).onDelete("restrict"),
    targetSession: foreignKey({
      name: "session_command_receipts_target_session_fk",
      columns: [table.workspaceId, table.targetSessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    targetTurn: foreignKey({
      name: "session_command_receipts_target_turn_fk",
      columns: [table.workspaceId, table.targetTurnId],
      foreignColumns: [sessionTurns.workspaceId, sessionTurns.id],
    }).onDelete("restrict"),
    workspaceIdentity: uniqueIndex("session_command_receipts_workspace_id_uq").on(
      table.workspaceId,
      table.id,
    ),
    // Followed when a chat is deleted (2191-2201).
    actorAttemptLink: index("session_command_receipts_actor_attempt_fk_idx")
      .on(table.workspaceId, table.actorAttemptId)
      .where(sql`${table.actorAttemptId} is not null`),
    targetTurnLink: index("session_command_receipts_target_turn_fk_idx")
      .on(table.workspaceId, table.targetTurnId)
      .where(sql`${table.targetTurnId} is not null`),
    targetCreated: index("session_command_receipts_target_created_idx").on(
      table.workspaceId,
      table.targetSessionId,
      table.createdAt,
    ),
    // Attempt-claim recovery-warning guards probe one action of one session
    // (migration 1356).
    targetAction: index("session_command_receipts_target_action_idx").on(
      table.workspaceId,
      table.targetSessionId,
      table.action,
    ),
    promptActorOperation: index("session_command_receipts_prompt_actor_operation_idx")
      .on(
        table.workspaceId,
        table.actorType,
        table.actorSubjectId,
        table.actorAttemptId,
        table.operationKey,
      )
      .where(sql`${table.action} in ('prompt.send', 'prompt.steer')`),
    goalUpdateOperation: uniqueIndex("session_command_receipts_goal_update_operation_uq")
      .on(table.workspaceId, table.action, table.targetSessionId, table.operationKey)
      .where(sql`${table.action} = 'goal.update'`),
    waitForInputOperation: uniqueIndex("session_command_receipts_wait_for_input_operation_uq")
      .on(table.workspaceId, table.action, table.targetSessionId, table.operationKey)
      .where(sql`${table.action} = 'session.wait_for_input'`),
    actorValid: check(
      "session_command_receipts_actor_check",
      sql`(
        ${table.actorType} = 'agent_attempt'
        and ${table.actorAttemptId} is not null
        and ${table.actorSubjectId} is null
      ) or (
        ${table.actorType} in ('human', 'operator', 'service')
        and ${table.actorSubjectId} is not null
        and ${table.actorAttemptId} is null
      )`,
    ),
  }),
);

// One workspace-scoped durable invalidation per committed control revision.
// This is deliberately separate from conversation/session events: a parent or
// workspace Pause can change thousands of effective projections without
// manufacturing one event (or queue row) per descendant.
export const workspaceControlEvents = pgTable(
  "workspace_control_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    scope: text("scope").notNull(),
    rootSessionId: uuid("root_session_id"),
    action: text("action").notNull(),
    automatic: boolean("automatic").notNull().default(false),
    reason: text("reason"),
    reasonOriginalBytes: integer("reason_original_bytes"),
    actor: text("actor").notNull(),
    // Null is the rolling-upgrade shape for untouched, already-bounded legacy
    // rows. New writes and rewritten poison rows carry exact source byte facts.
    actorOriginalBytes: integer("actor_original_bytes"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "workspace_control_events_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    rootSession: foreignKey({
      name: "workspace_control_events_root_session_fk",
      columns: [table.workspaceId, table.rootSessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    workspaceRevision: uniqueIndex("workspace_control_events_workspace_revision_uq").on(
      table.workspaceId,
      table.revision,
    ),
    revisionValid: check("workspace_control_events_revision_check", sql`${table.revision} > 0`),
    shapeValid: check(
      "workspace_control_events_shape_check",
      sql`(${table.scope} = 'workspace' and ${table.rootSessionId} is null)
        or (${table.scope} = 'session' and ${table.rootSessionId} is not null)`,
    ),
    actionValid: check(
      "workspace_control_events_action_check",
      sql`${table.action} in ('pause', 'resume', 'timer_set', 'timer_cancelled')`,
    ),
  }),
);

// An interruption is an independently durable request against an exact live
// attempt. Multiple Pause/Steer causes coexist; no scalar session field owns
// delivery or settlement.
export const sessionAttemptInterruptions = pgTable(
  "session_attempt_interruptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    operationId: uuid("operation_id").notNull(),
    attemptId: uuid("attempt_id").notNull(),
    kind: text("kind").notNull(),
    controlRevision: bigint("control_revision", { mode: "number" }).notNull(),
    state: text("state").notNull().default("pending"),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    // Monotonic hint maintained by triggers from the attempt's quiesced_at.
    // Indexes the open settlement set only; readers still check the attempt.
    attemptQuiesced: boolean("attempt_quiesced").notNull().default(false),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "session_attempt_interruptions_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSession: foreignKey({
      name: "session_attempt_interruptions_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    operation: foreignKey({
      name: "session_attempt_interruptions_operation_fk",
      columns: [table.workspaceId, table.operationId],
      foreignColumns: [sessionCommandReceipts.workspaceId, sessionCommandReceipts.id],
    }).onDelete("restrict"),
    attempt: foreignKey({
      name: "session_attempt_interruptions_attempt_fk",
      columns: [table.workspaceId, table.attemptId],
      foreignColumns: [sessionTurnAttempts.workspaceId, sessionTurnAttempts.id],
    }).onDelete("restrict"),
    operationAttempt: uniqueIndex("session_attempt_interruptions_operation_attempt_uq").on(
      table.operationId,
      table.attemptId,
    ),
    unsettled: index("session_attempt_interruptions_unsettled_idx")
      .on(table.workspaceId, table.sessionId, table.requestedAt)
      .where(sql`${table.state} in ('pending', 'delivered', 'acknowledged')`),
    openSettlement: index("session_attempt_interruptions_open_settlement_idx")
      .on(table.workspaceId, table.sessionId)
      .where(
        sql`${table.state} in ('pending', 'delivered', 'acknowledged') or not ${table.attemptQuiesced}`,
      ),
    kindValid: check(
      "session_attempt_interruptions_kind_check",
      sql`${table.kind} in ('session_pause', 'workspace_pause', 'steer', 'maintenance', 'authority_change', 'organization_membership_revoked')`,
    ),
    stateValid: check(
      "session_attempt_interruptions_state_check",
      sql`${table.state} in ('pending', 'delivered', 'acknowledged', 'settled', 'rejected_stale')`,
    ),
  }),
);
