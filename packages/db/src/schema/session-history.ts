import type { HumanInputQuestion, HumanInputResponse } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  losslessCodecVersion,
  losslessJsonb,
  losslessOrderedJson,
  losslessText,
} from "../lossless-columns";
import { timeOrderedUuid } from "../time-ordered-uuid";
import { managedAccounts } from "./accounts";
import { sessionTurnAttempts, sessionTurns } from "./session-turns";
import { type PendingToolCallEventOutput, sessions } from "./sessions";
import { workspaces } from "./workspaces";

export const agentRunStates = pgTable("agent_run_states", {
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
  turnId: uuid("turn_id").references(() => sessionTurns.id, {
    onDelete: "set null",
  }),
  stateVersion: integer("state_version").notNull(),
  serializedRunState: losslessText("serialized_run_state").notNull(),
  serializedRunStateCodecVersion: losslessCodecVersion("serialized_run_state_codec_version"),
  pendingApprovals: losslessJsonb("pending_approvals").$type<unknown[]>().notNull().default([]),
  pendingApprovalsCodecVersion: losslessCodecVersion("pending_approvals_codec_version"),
  // Exact provider rejection marks the latest current-turn receipt only when it
  // was part of the rejected request. The serialized receipt remains durable;
  // recovery builds a temporary view without unusable opaque artifacts.
  providerArtifactInvalidatedAt: timestamp("provider_artifact_invalidated_at", {
    withTimezone: true,
  }),
  providerArtifactInvalidationReason: text("provider_artifact_invalidation_reason"),
  providerArtifactInvalidatedByAttemptId: uuid("provider_artifact_invalidated_by_attempt_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// Durable structured human-input requests. The creation attempt is immutable
// provenance; legitimate resume attempts are newer owners of the SAME logical
// turn. Settlement therefore fences on the active session/turn plus the
// request's turn generation, never on creationAttemptId.
export const sessionHumanInputRequests = pgTable(
  "session_human_input_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    turnGeneration: integer("turn_generation").notNull(),
    creationAttemptId: uuid("creation_attempt_id").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    /**
     * `tool_call`: asked by the agent's `request_human_input`; its turn waits
     * and ends with it. `secret_use_approval` (0961): Opengeni's own card for
     * a blocked secret use (`tool_call_id` is `secret-approval:<approval>`);
     * the turn does not wait, and the card outlives the turn until answered.
     */
    origin: text("origin").notNull().default("tool_call"),
    status: text("status").notNull().default("pending"),
    questions: jsonb("questions").$type<HumanInputQuestion[]>().notNull(),
    allowSkip: boolean("allow_skip").notNull().default(false),
    response: jsonb("response").$type<HumanInputResponse>(),
    respondedBy: text("responded_by"),
    skillReviewHumanAuthorized: boolean("skill_review_human_authorized").notNull().default(false),
    /** With the agent that started this sub-agent, not yet the person (1553). */
    heldForAgent: boolean("held_for_agent").notNull().default(false),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    /** The answer now being saved in a connected vault, and until when it counts (2236). */
    savingAnswerId: uuid("saving_answer_id"),
    savingAnswerUntil: timestamp("saving_answer_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    creationAttemptOwner: foreignKey({
      name: "session_human_input_requests_creation_attempt_fk",
      columns: [
        table.accountId,
        table.workspaceId,
        table.sessionId,
        table.turnId,
        table.creationAttemptId,
      ],
      foreignColumns: [
        sessionTurnAttempts.accountId,
        sessionTurnAttempts.workspaceId,
        sessionTurnAttempts.sessionId,
        sessionTurnAttempts.turnId,
        sessionTurnAttempts.id,
      ],
    }).onDelete("cascade"),
    toolCall: uniqueIndex("session_human_input_requests_tool_call_uq").on(
      table.workspaceId,
      table.sessionId,
      table.turnId,
      table.toolCallId,
    ),
    pendingSession: index("session_human_input_requests_pending_session_idx")
      .on(table.workspaceId, table.sessionId, table.createdAt, table.id)
      .where(sql`${table.status} = 'pending'`),
    pendingExpiry: index("session_human_input_requests_pending_expiry_idx")
      .on(table.expiresAt, table.id)
      .where(sql`${table.status} = 'pending' and ${table.expiresAt} is not null`),
    answeredBy: index("session_human_input_requests_answered_by_idx")
      .on(table.workspaceId, table.respondedBy, table.respondedAt.desc())
      .where(sql`${table.status} in ('answered', 'skipped')`),
    status: check(
      "session_human_input_requests_status_check",
      sql`${table.status} in ('pending','answered','skipped','expired','cancelled')`,
    ),
    origin: check(
      "session_human_input_requests_origin_check",
      sql`${table.origin} in ('tool_call','secret_use_approval')`,
    ),
    generation: check(
      "session_human_input_requests_generation_check",
      sql`${table.turnGeneration} > 0`,
    ),
    toolCallBytes: check(
      "session_human_input_requests_tool_call_bytes_check",
      sql`octet_length(${table.toolCallId}) between 1 and 1024`,
    ),
    questionsBytes: check(
      "session_human_input_requests_questions_bytes_check",
      sql`octet_length(${table.questions}::text) <= 49152`,
    ),
    responseBytes: check(
      "session_human_input_requests_response_bytes_check",
      sql`${table.response} is null or octet_length(${table.response}::text) <= 49152`,
    ),
    actorBytes: check(
      "session_human_input_requests_actor_bytes_check",
      sql`${table.respondedBy} is null or octet_length(${table.respondedBy}) <= 1024`,
    ),
  }),
);

// Conversation truth: ordered, verbatim SDK input items (issue #35). The
// model-facing memory store — exact and replay-ready. session_events is also
// exact canonical Opengeni data; transport projections must not rewrite it.
export const sessionHistoryItems = pgTable(
  "session_history_items",
  {
    id: uuid("id").primaryKey().defaultRandom().$defaultFn(timeOrderedUuid),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: uuid("turn_id").references(() => sessionTurns.id, {
      onDelete: "set null",
    }),
    // Numeric (not integer) so the synthetic compaction-summary row can be
    // inserted at a FRACTIONAL position (boundaryPosition - 0.5) that sorts ahead
    // of the kept tail without colliding with — and thus overwriting — the real
    // prefix row at boundaryPosition - 1. Normally-appended rows keep whole-number
    // positions; only the summary uses the half-step. `mode: "number"` maps the
    // postgres.js string back to a JS number so every reader stays numeric.
    position: numeric("position", { mode: "number" }).notNull(),
    item: losslessOrderedJson("item_ordered").$type<Record<string, unknown>>().notNull(),
    itemCodecVersion: losslessCodecVersion("item_codec_version"),
    // Migration 2303: the file in object storage that alone holds this item.
    // `item` then keeps only what identifies it. Never on a live row.
    itemFileId: uuid("item_file_id"),
    pastedTextProjection:
      jsonb("pasted_text_projection").$type<Record<string, "inline" | "receipt" | "file">>(),
    // This tool result's images are sent as a note: `older` ones were swapped
    // to make room, `too_large` ones were not shown yet. The item itself
    // is unchanged. Null: shown, or left to the rule a turn applies at its start.
    imageNote: text("image_note").$type<"older" | "too_large">(),
    // Live-row flag for client-side context compaction. The read path selects
    // only active rows; a compaction supersedes the summarized prefix (sets this
    // false — never deletes, so the full transcript stays as an audit trail) and
    // inserts ONE synthetic active summary row at the boundary. Defaults true so
    // every existing and normally-appended row is live.
    active: boolean("active").notNull().default(true),
    // An exact provider 400 can prove that the request's active opaque artifact
    // set is no longer usable. Keep each canonical item immutable, but record the
    // attempt-fenced rejection on the exact candidate row IDs so later model
    // reads build a temporary projection. No FK: the receipt must outlive
    // operational attempt retention.
    providerArtifactInvalidatedAt: timestamp("provider_artifact_invalidated_at", {
      withTimezone: true,
    }),
    providerArtifactInvalidationReason: text("provider_artifact_invalidation_reason"),
    providerArtifactInvalidatedByAttemptId: uuid("provider_artifact_invalidated_by_attempt_id"),
    // Migration 1979: the call ID of a tool call or result row (the stored
    // string of callId, call_id, providerData.callId, providerData.call_id or
    // id, in that order), else NULL. The
    // session_history_items_tool_call_id trigger derives it on every write;
    // no writer sets it. Receipt proofs look calls up by it instead of reading
    // the turn.
    toolCallId: text("tool_call_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    positionIdx: uniqueIndex("session_history_items_position_idx").on(
      table.workspaceId,
      table.sessionId,
      table.position,
    ),
    // Receipt proofs page newest-first within one turn, not the whole session.
    turnPositionIdx: index("session_history_items_turn_position_idx")
      .on(table.turnId, table.position)
      .where(sql`${table.turnId} IS NOT NULL`),
    scopeTurnPositionIdx: index("session_history_items_scope_turn_position_idx")
      .on(table.workspaceId, table.sessionId, table.turnId, table.position)
      .where(sql`${table.turnId} IS NOT NULL`),
    // Migration 1980: receipt proofs find one turn's rows for given calls.
    scopeTurnToolCallIdx: index("session_history_items_scope_turn_tool_call_idx")
      .on(table.workspaceId, table.sessionId, table.turnId, table.toolCallId)
      .where(sql`${table.toolCallId} IS NOT NULL`),
    // Migration 2139: context channels are developer messages; a chat has few
    // of them among many rows (sessions/context-channel-read.ts).
    developerIdx: index("session_history_items_developer_idx")
      .on(table.workspaceId, table.sessionId, table.position)
      .where(
        sql`${table.toolCallId} IS NULL AND ${table.item}->>'type' = 'message' AND ${table.item}->>'role' = 'developer'`,
      ),
  }),
);

// Turn-lineage ledger for a tool call that the SDK emitted but has not yet
// produced a durably reconciled result. The raw call item is model-facing truth
// (not a transport projection). The attempt/generation identify
// where the call originated, but the receipt survives an approval resume into a
// newer attempt of the same logical turn. Turn-ending transactions
// consume these rows atomically and append a valid interrupted result so a
// recovered model sees an explicit unknown outcome instead of a silently
// dropped call.
export const sessionPendingToolCalls = pgTable(
  "session_pending_tool_calls",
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
    turnId: uuid("turn_id")
      .notNull()
      .references(() => sessionTurns.id, { onDelete: "cascade" }),
    executionGeneration: integer("execution_generation").notNull(),
    attemptId: uuid("attempt_id").notNull(),
    callId: text("call_id").notNull(),
    callType: text("call_type").notNull(),
    callItem: losslessOrderedJson("call_item_ordered").$type<Record<string, unknown>>().notNull(),
    callItemCodecVersion: losslessCodecVersion("call_item_codec_version"),
    interruptionKind: text("interruption_kind"),
    tiedReasoningItems: losslessOrderedJson("tied_reasoning_items_ordered")
      .$type<Array<Record<string, unknown>>>()
      .notNull()
      .default([]),
    tiedReasoningItemsCodecVersion: losslessCodecVersion("tied_reasoning_items_codec_version"),
    modelToolOutputTruncationTokens: integer("model_tool_output_truncation_tokens"),
    resultItem: losslessOrderedJson("result_item_ordered").$type<Record<string, unknown>>(),
    resultItemCodecVersion: losslessCodecVersion("result_item_codec_version"),
    eventOutput: losslessJsonb("event_output").$type<PendingToolCallEventOutput>(),
    eventOutputCodecVersion: losslessCodecVersion("event_output_codec_version"),
    resultRecordedAt: timestamp("result_recorded_at", { withTimezone: true }),
    /** Private state of an MCP server question that paused this call; never in events. */
    mcpInputRequest: jsonb("mcp_input_request").$type<Record<string, unknown>>(),
    /** When a resume started the paused call, set before it runs: it never starts again. */
    resumeStartedAt: timestamp("resume_started_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAttempt: foreignKey({
      name: "pending_tool_calls_workspace_attempt_fk",
      columns: [table.workspaceId, table.attemptId],
      foreignColumns: [sessionTurnAttempts.workspaceId, sessionTurnAttempts.id],
    }).onDelete("restrict"),
    turnCall: uniqueIndex("session_pending_tool_calls_turn_call_idx").on(
      table.workspaceId,
      table.turnId,
      table.callId,
    ),
    sessionTurn: index("session_pending_tool_calls_session_turn_idx").on(
      table.workspaceId,
      table.sessionId,
      table.turnId,
    ),
    interruptionKindValid: check(
      "session_pending_tool_calls_interruption_kind_chk",
      sql`${table.interruptionKind} is null or ${table.interruptionKind} in ('human_input', 'approval', 'interaction_intervention')`,
    ),
    tiedReasoningItemsArray: check(
      "session_pending_tool_calls_tied_reasoning_items_chk",
      sql`jsonb_typeof(${table.tiedReasoningItems}) = 'array'`,
    ),
  }),
);
