import { sql } from "drizzle-orm";
import {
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
import { sandboxRetainedProcesses } from "./sandbox-leases";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

export const sessionBackgroundCommands = pgTable(
  "session_background_commands",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    provider: text("provider", {
      enum: ["managed", "connected_machine"],
    }).notNull(),
    state: text("state", { enum: ["running", "stopping", "exited", "lost"] })
      .notNull()
      .default("running"),
    retainedProcessId: uuid("retained_process_id"),
    // Exact launch receipt, never inferred from a later turn or session owner.
    launchTurnId: uuid("launch_turn_id"),
    launchAttemptId: uuid("launch_attempt_id"),
    launchExecutionGeneration: integer("launch_execution_generation"),
    controlWorkspaceId: uuid("control_workspace_id"),
    enrollmentId: uuid("enrollment_id"),
    connectionInstanceId: text("connection_instance_id"),
    opId: text("op_id"),
    commandPreview: text("command_preview").notNull().default(""),
    commandText: text("command_text"),
    // Turn shell marker path of an unsupervised managed command, written at
    // adoption so a later stop can signal its process group (migration 1560).
    processGroupMarker: text("process_group_marker"),
    cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
    cancelRequestedBy: text("cancel_requested_by"),
    exitCode: integer("exit_code"),
    settlementReason: text("settlement_reason"),
    runnerFailure:
      jsonb("runner_failure").$type<import("@opengeni/contracts").SessionCommandFailure>(),
    backgroundChildrenStopped: boolean("background_children_stopped").notNull().default(false),
    // Migration 2075: why an internal operation the platform owns runs (a
    // workspace file transfer job). Null for every session background
    // command a model or person started; only those are visible.
    purpose: text("purpose", { enum: ["workspace_transfer"] }),
    // Migration 2075: the last 4096 characters of an internal operation's
    // output (it has no visible output), where an import job prints its
    // receipt. Null for every visible command.
    internalOutputTail: text("internal_output_tail"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    completionObservedAt: timestamp("completion_observed_at", { withTimezone: true }),
    completionNotifiedAt: timestamp("completion_notified_at", { withTimezone: true }),
    reconcileAfter: timestamp("reconcile_after", { withTimezone: true }).notNull().defaultNow(),
    reconcileClaimId: uuid("reconcile_claim_id"),
    reconcileClaimedAt: timestamp("reconcile_claimed_at", {
      withTimezone: true,
    }),
    reconcileAttempts: integer("reconcile_attempts").notNull().default(0),
    lastReconcileOutcome: text("last_reconcile_outcome"),
    reconcileProofOutcome: text("reconcile_proof_outcome", {
      enum: ["exited", "lost"],
    }),
    reconcileProofExitCode: integer("reconcile_proof_exit_code"),
    reconcileProofReason: text("reconcile_proof_reason"),
    reconcileProofObservedAt: timestamp("reconcile_proof_observed_at", {
      withTimezone: true,
    }),
    // Independent output custody. Neither terminal state nor model observation
    // licenses native output collection. Pending releases survive worker loss.
    outputExitSeq: text("output_exit_seq"),
    outputAttachGeneration: text("output_attach_generation"),
    outputConsumedAt: timestamp("output_consumed_at", { withTimezone: true }),
    outputReleaseObservedAt: timestamp("output_release_observed_at", { withTimezone: true }),
    outputUnavailableAt: timestamp("output_unavailable_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "session_background_commands_workspace_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    runnerFailureCheck: check(
      "session_background_commands_runner_failure_check",
      sql`
      ${table.runnerFailure} IS NULL OR (
        ${table.provider} = 'connected_machine'
        AND jsonb_typeof(${table.runnerFailure}) = 'object'
        AND octet_length(${table.runnerFailure}::text) <= 8192
        AND ${table.runnerFailure} ?& ARRAY['code', 'retryable']
        AND jsonb_typeof(${table.runnerFailure} -> 'code') = 'string'
        AND (${table.runnerFailure} ->> 'code') ~ '^[A-Za-z0-9_-]{1,128}$'
        AND ${table.runnerFailure} -> 'retryable' = 'false'::jsonb
        AND (NOT (${table.runnerFailure} ? 'detail') OR jsonb_typeof(${table.runnerFailure} -> 'detail') = 'object')
      )`,
    ),
    workspaceSession: foreignKey({
      name: "session_background_commands_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    controlWorkspaceAccount: foreignKey({
      name: "session_background_commands_control_workspace_fk",
      columns: [table.controlWorkspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("restrict"),
    retainedProcess: foreignKey({
      name: "session_background_commands_process_fk",
      columns: [table.retainedProcessId],
      foreignColumns: [sandboxRetainedProcesses.id],
    }).onDelete("restrict"),
    managedProcess: uniqueIndex("session_background_commands_process_uq")
      .on(table.retainedProcessId)
      .where(sql`${table.retainedProcessId} is not null`),
    connectedOp: uniqueIndex("session_background_commands_connected_op_uq")
      .on(table.controlWorkspaceId, table.enrollmentId, table.connectionInstanceId, table.opId)
      .where(sql`${table.provider} = 'connected_machine'`),
    outputReleasePending: index("session_background_commands_output_release_idx").on(
      table.reconcileAfter,
      table.startedAt,
      table.id,
    ).where(sql`${table.provider} = 'connected_machine' and ${table.state} = 'exited'
        and ${table.outputReleaseObservedAt} is null and ${table.outputUnavailableAt} is null`),
    // Migration 2075 (NOT VALID; enforced for new and changed rows).
    purposeValid: check(
      "session_background_commands_purpose_check",
      sql`${table.purpose} IS NULL OR (${table.purpose} = 'workspace_transfer' AND ${table.provider} = 'connected_machine')`,
    ),
    internalOutputTailValid: check(
      "session_background_commands_internal_output_tail_check",
      sql`${table.internalOutputTail} IS NULL OR (${table.purpose} IS NOT NULL AND char_length(${table.internalOutputTail}) <= 4096)`,
    ),
    outputCustodyValid: check(
      "session_background_commands_output_custody_check",
      sql`(
        ${table.outputExitSeq} is null and ${table.outputAttachGeneration} is null
        and ${table.outputConsumedAt} is null and ${table.outputReleaseObservedAt} is null
        and (${table.outputUnavailableAt} is null or
          (${table.provider} = 'connected_machine' and ${table.state} = 'exited'))
      ) or (
        ${table.provider} = 'connected_machine' and ${table.state} = 'exited'
        and ${table.outputExitSeq} is not null and ${table.outputAttachGeneration} is not null
        and ${table.outputConsumedAt} is not null and ${table.outputUnavailableAt} is null
        and ${table.outputExitSeq} ~ '^[1-9][0-9]{0,19}$'
        and ${table.outputAttachGeneration} ~ '^[1-9][0-9]{0,19}$'
        and ${table.outputExitSeq}::numeric <= 18446744073709551615
        and ${table.outputAttachGeneration}::numeric <= 18446744073709551615
      )`,
    ),
    activeSession: index("session_background_commands_active_session_idx")
      .on(table.workspaceId, table.sessionId, table.state, table.startedAt, table.id)
      .where(sql`${table.state} in ('running', 'stopping')`),
    stopping: index("session_background_commands_stopping_idx")
      .on(table.reconcileAfter, table.cancelRequestedAt, table.id)
      .where(sql`${table.state} in ('running', 'stopping')`),
    launchIdentityValid: check(
      "session_background_commands_launch_identity_check",
      sql`(${table.launchTurnId} is null and ${table.launchAttemptId} is null and ${table.launchExecutionGeneration} is null)
        or (${table.launchTurnId} is not null and ${table.launchAttemptId} is not null
          and ${table.launchExecutionGeneration} is not null and ${table.launchExecutionGeneration} > 0)`,
    ),
    providerValid: check(
      "session_background_commands_provider_check",
      sql`${table.provider} in ('managed', 'connected_machine')`,
    ),
    stateValid: check(
      "session_background_commands_state_check",
      sql`${table.state} in ('running', 'stopping', 'exited', 'lost')`,
    ),
    observationValid: check(
      "session_background_commands_observation_check",
      sql`${table.completionObservedAt} is null or ${table.state} in ('exited', 'lost')`,
    ),
    providerIdentityValid: check(
      "session_background_commands_provider_identity_check",
      sql`(
          ${table.provider} = 'managed'
          and ${table.retainedProcessId} is not null
          and ${table.controlWorkspaceId} is null
          and ${table.enrollmentId} is null
          and ${table.connectionInstanceId} is null
          and ${table.opId} is null
        ) or (
          ${table.provider} = 'connected_machine'
          and ${table.retainedProcessId} is null
          and ${table.controlWorkspaceId} is not null
          and ${table.enrollmentId} is not null
          and ${table.connectionInstanceId} is not null
          and octet_length(${table.connectionInstanceId}) between 1 and 128
          and ${table.opId} is not null
          and octet_length(${table.opId}) between 1 and 256
        )`,
    ),
    lifecycleValid: check(
      "session_background_commands_lifecycle_check",
      sql`(
          ${table.state} = 'running'
          and ${table.cancelRequestedAt} is null
          and ${table.cancelRequestedBy} is null
          and ${table.exitCode} is null
          and ${table.settlementReason} is null
          and ${table.settledAt} is null
        ) or (
          ${table.state} = 'stopping'
          and ${table.cancelRequestedAt} is not null
          and ${table.cancelRequestedBy} is not null
          and octet_length(btrim(${table.cancelRequestedBy})) between 1 and 1024
          and ${table.exitCode} is null
          and ${table.settlementReason} is null
          and ${table.settledAt} is null
        ) or (
          ${table.state} = 'exited'
          and ${table.settledAt} is not null
          and octet_length(btrim(${table.settlementReason})) between 1 and 512
        ) or (
          ${table.state} = 'lost'
          and ${table.exitCode} is null
          and ${table.settledAt} is not null
          and octet_length(btrim(${table.settlementReason})) between 1 and 512
        )`,
    ),
    previewValid: check(
      "session_background_commands_preview_check",
      sql`octet_length(${table.commandPreview}) <= 2048`,
    ),
    reconcileValid: check(
      "session_background_commands_reconcile_check",
      sql`${table.reconcileAttempts} >= 0
        and (
          (${table.reconcileClaimId} is null and ${table.reconcileClaimedAt} is null)
          or (${table.reconcileClaimId} is not null and ${table.reconcileClaimedAt} is not null)
        )
        and (
          ${table.lastReconcileOutcome} is null
          or octet_length(${table.lastReconcileOutcome}) between 1 and 64
        )
        and (
          (
            ${table.reconcileProofOutcome} is null
            and ${table.reconcileProofExitCode} is null
            and ${table.reconcileProofReason} is null
            and ${table.reconcileProofObservedAt} is null
          ) or (
            ${table.reconcileProofOutcome} = 'exited'
            and ${table.reconcileProofExitCode} is not null
            and octet_length(btrim(${table.reconcileProofReason})) between 1 and 512
            and ${table.reconcileProofObservedAt} is not null
          ) or (
            ${table.reconcileProofOutcome} = 'lost'
            and ${table.reconcileProofExitCode} is null
            and octet_length(btrim(${table.reconcileProofReason})) between 1 and 512
            and ${table.reconcileProofObservedAt} is not null
          )
        )`,
    ),
  }),
);
