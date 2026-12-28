import type {
  ConnectionAccountIntent,
  McpConnectionAccountBinding,
  McpPersonalConnectionDelegation,
} from "@opengeni/contracts";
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
import { losslessCodecVersion, losslessJsonb, losslessText } from "../lossless-columns";
import { sessionTurns } from "./session-turns";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

/** One stretch of live video, in server time; `to` is null while it lasts. */
export type SessionRealtimeVideoInterval = { from: string; to: string | null };

// One temporary realtime owner for an ordinary session. Terminal rows remain
// as lifecycle evidence; the partial unique index admits only one active owner.
export const sessionRealtimeModes = pgTable(
  "session_realtime_modes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    operationId: uuid("operation_id").notNull(),
    ownerSubjectId: text("owner_subject_id").notNull(),
    browserInstanceId: text("browser_instance_id").notNull(),
    ownerKeyHash: text("owner_key_hash").notNull(),
    personalConnectionDelegations: jsonb("personal_connection_delegations")
      .$type<McpPersonalConnectionDelegation[]>()
      .notNull()
      .default([]),
    mcpAccountBindings: jsonb("mcp_account_bindings").$type<McpConnectionAccountBinding[] | null>(),
    model: text("model").notNull(),
    state: text("state").notNull().default("active"),
    // A non-active provider connection prepared for one ringing phone.
    incomingCallId: uuid("incoming_call_id"),
    incomingCallDevice: text("incoming_call_device"),
    // The voice owner's account intent, copied onto every turn this lease admits.
    connectionAccountIntent: jsonb(
      "connection_account_intent",
    ).$type<ConnectionAccountIntent | null>(),
    // A credential limited to selected workspaces started or used this call (2309).
    limitedCredential: boolean("limited_credential"),
    version: integer("version").notNull().default(1),
    connectionEpoch: integer("connection_epoch").notNull().default(1),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
    }).notNull(),
    lastHeartbeatAt: timestamp("last_heartbeat_at", {
      withTimezone: true,
    }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endReason: text("end_reason"),
    // The rolling migration owns this forward reference. End commits at most
    // one canonical transcript-tail Steer and binds its audit projection here.
    contextProjectionId: uuid("context_projection_id"),
    contextProjectedAt: timestamp("context_projected_at", {
      withTimezone: true,
    }),
    // Server times the owner's heartbeats first reported live video on and
    // off (migration 2053). Billing prices overlapping minutes at the video rate.
    videoIntervals: jsonb("video_intervals").$type<SessionRealtimeVideoInterval[] | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "session_realtime_modes_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSession: foreignKey({
      name: "session_realtime_modes_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    operation: uniqueIndex("session_realtime_modes_operation_uq").on(
      table.workspaceId,
      table.sessionId,
      table.operationId,
    ),
    oneActive: uniqueIndex("session_realtime_modes_one_active_uq")
      .on(table.workspaceId, table.sessionId)
      .where(sql`${table.state} = 'active'`),
    activeLease: index("session_realtime_modes_active_lease_idx")
      .on(table.leaseExpiresAt, table.workspaceId, table.sessionId)
      .where(sql`${table.state} = 'active'`),
    incomingCall: index("session_realtime_modes_incoming_call_idx")
      .on(table.incomingCallId)
      .where(sql`${table.incomingCallId} is not null`),
    incomingCallValid: check(
      "session_realtime_modes_incoming_call_check",
      sql`(${table.incomingCallId} is null and ${table.incomingCallDevice} is null and ${table.state} <> 'preparing')
        or (${table.incomingCallId} is not null and ${table.incomingCallDevice} is not null and length(${table.incomingCallDevice}) between 1 and 300)`,
    ),
    stateValid: check(
      "session_realtime_modes_state_check",
      sql`${table.state} in ('preparing', 'active', 'ended')`,
    ),
    modelValid: check(
      "session_realtime_modes_model_check",
      sql`${table.model} in (
        'opengeni-azure/gpt-live-1',
        'opengeni-azure/gpt-live-1.2',
        'gpt-live-1-boulder-alpha',
        'opengeni-openai/gpt-live-1.2',
        'opengeni-openai/gpt-live-1.1',
        'workspace-openai/gpt-live-1.2',
        'workspace-openai/gpt-live-1.1',
        'supergrok/grok-voice-think-fast-2.0',
        'opengeni-gateway/openai/gpt-realtime-2.1',
        'opengeni-gateway/openai/gpt-realtime-mini',
        'opengeni-gateway/xai/grok-voice-think-fast-2.0',
        'workspace-gateway/openai/gpt-realtime-2.1',
        'workspace-gateway/openai/gpt-realtime-mini',
        'workspace-gateway/xai/grok-voice-think-fast-2.0',
        'workspace-elevenlabs/eleven_realtime_v1_max',
        'workspace-elevenlabs/eleven_realtime_v1_mini'
      )`,
    ),
    endReasonValid: check(
      "session_realtime_modes_end_reason_check",
      sql`${table.endReason} is null or ${table.endReason} in ('user_stop', 'browser_unload', 'lease_expired', 'authority_revoked')`,
    ),
    versionValid: check("session_realtime_modes_version_check", sql`${table.version} >= 1`),
    epochValid: check("session_realtime_modes_epoch_check", sql`${table.connectionEpoch} >= 1`),
    ownerSubjectValid: check(
      "session_realtime_modes_owner_subject_check",
      sql`octet_length(${table.ownerSubjectId}) between 1 and 1024`,
    ),
    browserInstanceValid: check(
      "session_realtime_modes_browser_instance_check",
      sql`octet_length(${table.browserInstanceId}) between 1 and 256`,
    ),
    ownerKeyHashValid: check(
      "session_realtime_modes_owner_key_hash_check",
      sql`${table.ownerKeyHash} ~ '^[0-9a-f]{64}$'`,
    ),
    leaseValid: check(
      "session_realtime_modes_lease_check",
      sql`${table.leaseExpiresAt} > ${table.lastHeartbeatAt}`,
    ),
    terminalValid: check(
      "session_realtime_modes_terminal_check",
      sql`(${table.state} in ('preparing', 'active') and ${table.endedAt} is null and ${table.endReason} is null)
        or (${table.state} = 'ended' and ${table.endedAt} is not null and ${table.endReason} is not null)`,
    ),
  }),
);

export const sessionRealtimeConnections = pgTable(
  "session_realtime_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    realtimeId: uuid("realtime_id")
      .notNull()
      .references(() => sessionRealtimeModes.id, { onDelete: "cascade" }),
    operationId: uuid("operation_id").notNull(),
    connectionEpoch: integer("connection_epoch").notNull(),
    startupFenceSequence: integer("startup_fence_sequence").notNull().default(0),
    promotionMode: text("promotion_mode").notNull().default("legacy"),
    state: text("state").notNull().default("negotiating"),
    sdpAnswer: text("sdp_answer"),
    failureCode: text("failure_code"),
    providerSessionId: text("provider_session_id"),
    startupEventId: text("startup_event_id"),
    startupAcknowledgedAt: timestamp("startup_acknowledged_at", {
      withTimezone: true,
    }),
    negotiatedAt: timestamp("negotiated_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    // Migration 2286. List price of the minutes used without a credit charge
    // so far; it only grows, and each growth counts toward usage allowances.
    unbilledCostUsdMicros: bigint("unbilled_cost_usd_micros", { mode: "number" }),
    // Migration 2287. List price of every started minute of this connection,
    // charged to the caller or not; it only grows and nothing charges from it.
    providerCostUsdMicros: bigint("provider_cost_usd_micros", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "session_realtime_connections_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSession: foreignKey({
      name: "session_realtime_connections_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    operation: uniqueIndex("session_realtime_connections_operation_uq").on(
      table.realtimeId,
      table.operationId,
    ),
    epoch: uniqueIndex("session_realtime_connections_epoch_uq").on(
      table.realtimeId,
      table.connectionEpoch,
    ),
    oneActive: uniqueIndex("session_realtime_connections_one_active_uq")
      .on(table.realtimeId)
      .where(
        sql`(${table.promotionMode} = 'legacy' and ${table.state} in ('negotiating', 'ready', 'active'))
          or (${table.promotionMode} = 'staged' and ${table.state} = 'active')`,
      ),
    onePreparing: uniqueIndex("session_realtime_connections_one_preparing_uq")
      .on(table.realtimeId)
      .where(
        sql`(${table.promotionMode} = 'legacy' and ${table.state} in ('negotiating', 'ready', 'active'))
          or (${table.promotionMode} = 'staged' and ${table.state} in ('negotiating', 'ready'))`,
      ),
    epochValid: check(
      "session_realtime_connections_epoch_check",
      sql`${table.connectionEpoch} >= 1`,
    ),
    startupFenceValid: check(
      "session_realtime_connections_startup_fence_check",
      sql`${table.startupFenceSequence} >= 0`,
    ),
    promotionModeValid: check(
      "session_realtime_connections_promotion_mode_check",
      sql`${table.promotionMode} in ('legacy', 'staged')`,
    ),
    stateValid: check(
      "session_realtime_connections_state_check",
      sql`${table.state} in ('negotiating', 'ready', 'active', 'failed', 'closed')`,
    ),
    sdpValid: check(
      "session_realtime_connections_sdp_check",
      sql`${table.sdpAnswer} is null or octet_length(${table.sdpAnswer}) between 1 and 1048576`,
    ),
    failureValid: check(
      "session_realtime_connections_failure_check",
      sql`${table.failureCode} is null or octet_length(${table.failureCode}) between 1 and 128`,
    ),
    providerSessionValid: check(
      "session_realtime_connections_provider_session_check",
      sql`${table.providerSessionId} is null or octet_length(${table.providerSessionId}) between 1 and 1024`,
    ),
    startupEventValid: check(
      "session_realtime_connections_startup_event_check",
      sql`${table.startupEventId} is null or octet_length(${table.startupEventId}) between 1 and 1024`,
    ),
    startupAckValid: check(
      "session_realtime_connections_startup_ack_check",
      sql`(${table.startupAcknowledgedAt} is null and ${table.providerSessionId} is null and ${table.startupEventId} is null)
        or (${table.startupAcknowledgedAt} is not null and ${table.providerSessionId} is not null)`,
    ),
    terminalValid: check(
      "session_realtime_connections_terminal_check",
      sql`(${table.state} = 'negotiating' and ${table.sdpAnswer} is null and ${table.failureCode} is null and ${table.negotiatedAt} is null and ${table.closedAt} is null)
        or (${table.state} = 'ready' and ${table.sdpAnswer} is not null and ${table.failureCode} is null and ${table.negotiatedAt} is not null and ${table.closedAt} is null)
        or (${table.state} = 'active' and ${table.sdpAnswer} is not null and ${table.failureCode} is null and ${table.negotiatedAt} is not null and ${table.closedAt} is null)
        or (${table.state} = 'failed' and ${table.sdpAnswer} is null and ${table.failureCode} is not null and ${table.closedAt} is not null)
        or (${table.state} = 'closed' and ${table.closedAt} is not null)`,
    ),
  }),
);

export const sessionRealtimeEntries = pgTable(
  "session_realtime_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    realtimeId: uuid("realtime_id")
      .notNull()
      .references(() => sessionRealtimeModes.id, { onDelete: "cascade" }),
    operationId: uuid("operation_id").notNull(),
    connectionEpoch: integer("connection_epoch").notNull(),
    sequence: integer("sequence").notNull(),
    direction: text("direction").notNull(),
    kind: text("kind").notNull(),
    role: text("role"),
    providerEventId: text("provider_event_id"),
    delegationItemId: text("delegation_item_id"),
    // The referenced tables are declared later in this schema module; the
    // rolling migration owns all three ON DELETE SET NULL foreign keys.
    sourceUpdateId: uuid("source_update_id"),
    historyItemId: uuid("history_item_id"),
    // The rolling migration owns this ON DELETE SET NULL foreign key because
    // sessionTurns is declared later in this schema module. A non-null value
    // links the accepted provider call and its one terminal outbound
    // result/error to the same ordinary turn. It never denotes a child/fork
    // session.
    turnId: uuid("turn_id"),
    text: losslessText("text"),
    textCodecVersion: losslessCodecVersion("text_codec_version"),
    payload: losslessJsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    payloadCodecVersion: losslessCodecVersion("payload_codec_version"),
    // Application context for an exact provider-in delegation or finalized
    // transcript. It is materialized as ordinary user-role message content.
    modelContext: text("model_context"),
    clientAckedAt: timestamp("client_acked_at", { withTimezone: true }),
    providerAckedAt: timestamp("provider_acked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "session_realtime_entries_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSession: foreignKey({
      name: "session_realtime_entries_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    operation: uniqueIndex("session_realtime_entries_operation_uq").on(
      table.realtimeId,
      table.operationId,
    ),
    sequence: uniqueIndex("session_realtime_entries_sequence_uq").on(
      table.realtimeId,
      table.sequence,
    ),
    sourceUpdate: uniqueIndex("session_realtime_entries_source_update_uq")
      .on(table.realtimeId, table.sourceUpdateId)
      .where(sql`${table.sourceUpdateId} is not null`),
    // Deleting a machine input (archive purge) sets this to null; that check
    // has only source_update_id, which the unique index above does not lead.
    sourceUpdateLookup: index("session_realtime_entries_source_update_idx")
      .on(table.sourceUpdateId)
      .where(sql`${table.sourceUpdateId} is not null`),
    // History deletion's ON DELETE SET NULL check has only history_item_id,
    // not a realtime_id. Avoid a full ledger scan for every archived item.
    historyItem: index("session_realtime_entries_history_item_idx")
      .on(table.historyItemId)
      .where(sql`${table.historyItemId} is not null`),
    delegationTurn: uniqueIndex("session_realtime_entries_delegation_turn_uq")
      .on(table.turnId)
      .where(sql`${table.kind} = 'delegation_call' and ${table.turnId} is not null`),
    delegationTerminal: uniqueIndex("session_realtime_entries_delegation_terminal_uq")
      .on(table.turnId)
      .where(
        sql`${table.direction} = 'provider_out' and ${table.kind} in ('delegation_result', 'error') and ${table.turnId} is not null`,
      ),
    delegationCall: uniqueIndex("session_realtime_entries_delegation_call_uq")
      .on(table.realtimeId, table.delegationItemId)
      .where(sql`${table.kind} = 'delegation_call' and ${table.delegationItemId} is not null`),
    outboundPending: index("session_realtime_entries_outbound_pending_idx")
      .on(table.realtimeId, table.sequence)
      .where(sql`${table.direction} = 'provider_out' and ${table.providerAckedAt} is null`),
    epochValid: check("session_realtime_entries_epoch_check", sql`${table.connectionEpoch} >= 1`),
    sequenceValid: check("session_realtime_entries_sequence_check", sql`${table.sequence} >= 1`),
    directionValid: check(
      "session_realtime_entries_direction_check",
      sql`${table.direction} in ('provider_in', 'provider_out')`,
    ),
    kindValid: check(
      "session_realtime_entries_kind_check",
      sql`${table.kind} in ('user_transcript', 'assistant_transcript', 'delegation_call', 'delegation_progress', 'delegation_result', 'interruption', 'session_update', 'error')`,
    ),
    roleValid: check(
      "session_realtime_entries_role_check",
      sql`${table.role} is null or ${table.role} in ('user', 'assistant')`,
    ),
    providerEventValid: check(
      "session_realtime_entries_provider_event_check",
      sql`${table.providerEventId} is null or octet_length(${table.providerEventId}) between 1 and 1024`,
    ),
    delegationItemValid: check(
      "session_realtime_entries_delegation_item_check",
      sql`${table.delegationItemId} is null or octet_length(${table.delegationItemId}) between 1 and 1024`,
    ),
    turnValid: check(
      "session_realtime_entries_turn_check",
      sql`${table.turnId} is null
        or (${table.kind} = 'delegation_call' and ${table.direction} = 'provider_in')
        or (${table.kind} in ('delegation_progress', 'delegation_result', 'error') and ${table.direction} = 'provider_out')`,
    ),
    transcriptValid: check(
      "session_realtime_entries_transcript_check",
      sql`(${table.kind} = 'user_transcript' and ${table.role} = 'user' and ${table.text} is not null)
        or (${table.kind} = 'assistant_transcript' and ${table.role} = 'assistant' and ${table.text} is not null)
        or (${table.kind} not in ('user_transcript', 'assistant_transcript') and ${table.role} is null)`,
    ),
    modelContextValid: check(
      "session_realtime_entries_model_context_check",
      sql`${table.modelContext} is null
        or (
          ${table.direction} = 'provider_in'
          and ${table.kind} in ('delegation_call', 'user_transcript', 'assistant_transcript')
          and opengeni_private.model_context_value_valid(${table.modelContext})
        )`,
    ),
  }),
);

// One bounded audit/idempotency projection of an ended mode's transcript-tail
// wrapper, bound to the exact ordinary Steer turn that durably carries it.
export const sessionRealtimeContextProjections = pgTable(
  "session_realtime_context_projections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    context: text("context"),
    sourceModeCount: integer("source_mode_count").notNull(),
    sourceEntryCount: integer("source_entry_count").notNull(),
    includedEntryCount: integer("included_entry_count").notNull(),
    omittedEntryCount: integer("omitted_entry_count").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "session_realtime_context_projections_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSession: foreignKey({
      name: "session_realtime_context_projections_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    workspaceTurn: foreignKey({
      name: "session_realtime_context_projections_workspace_turn_fk",
      columns: [table.workspaceId, table.turnId],
      foreignColumns: [sessionTurns.workspaceId, sessionTurns.id],
    }).onDelete("cascade"),
    turn: uniqueIndex("session_realtime_context_projections_turn_uq").on(
      table.workspaceId,
      table.sessionId,
      table.turnId,
    ),
    contextValid: check(
      "session_realtime_context_projections_context_check",
      sql`${table.context} is null or octet_length(${table.context}) between 1 and 65536`,
    ),
    countsValid: check(
      "session_realtime_context_projections_counts_check",
      sql`${table.sourceModeCount} >= 1
        and ${table.sourceEntryCount} >= 0
        and ${table.includedEntryCount} >= 0
        and ${table.omittedEntryCount} >= 0
        and ${table.includedEntryCount} + ${table.omittedEntryCount} = ${table.sourceEntryCount}
        and ((${table.sourceEntryCount} = 0 and ${table.context} is null)
          or (${table.sourceEntryCount} > 0 and ${table.context} is not null))`,
    ),
  }),
);
