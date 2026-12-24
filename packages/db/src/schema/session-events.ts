import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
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
import { losslessCodecVersion, losslessJsonb } from "../lossless-columns";
import {
  commentaryExclusiveMeaningfulSessionEventSql,
  meaningfulAttentionIndexPredicateSql,
} from "../session-meaningful-events";
import { timeOrderedUuid } from "../time-ordered-uuid";
import { managedAccounts } from "./accounts";
import { opengeniPrivateSchema } from "./columns";
import { sessionTurnAttempts, sessionTurns } from "./session-turns";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

export const sessionEventCursors = pgTable(
  "session_event_cursors",
  {
    sessionId: uuid("session_id")
      .primaryKey()
      .references(() => sessions.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    lastSequence: integer("last_sequence").notNull().default(0),
    lastMeaningfulSequence: integer("last_meaningful_sequence").notNull().default(0),
    revision: bigint("revision", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    // The session's activity (1878): when something last happened in it and
    // the xid of the transaction that did it. Event appends stamp it with the
    // cursor advance; every other session write that sets sessions.updated_at
    // or restamps sessions.activity_xid is copied here by a sessions trigger.
    // Lists, filters and the public updatedAt read it from here. Set for
    // every row since 1878; nullable only because the column was added to
    // existing rows.
    activityAt: timestamp("activity_at", { withTimezone: true }),
    activityXid: customType<{ data: string; driverData: string }>({
      dataType: () => "xid8",
    })("activity_xid"),
    // Migration 1924: sessions.scheduled_task_id of this session (the
    // automation it is a run of), set when the cursor is created and copied
    // by a sessions trigger on every change. Never written directly.
    scheduledTaskId: text("scheduled_task_id"),
    // Migration 2175: the project list this chat shows in (its project, plus
    // its owner when private), or null when no active project list shows it.
    // Kept from sessions by triggers. It only orders reads; access is always
    // decided on the session row. Never written directly.
    projectListKey: text("project_list_key"),
    // Migration 2114: every model response up to this event has its ledger
    // writes (see sessions/model-usage-settlements.ts).
    usageSettledSequence: integer("usage_settled_sequence").notNull().default(0),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "session_event_cursors_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSession: foreignKey({
      name: "session_event_cursors_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    workspaceIdentity: uniqueIndex("session_event_cursors_workspace_session_idx").on(
      table.workspaceId,
      table.sessionId,
    ),
    workspaceActivity: index("session_event_cursors_workspace_activity_idx").on(
      table.workspaceId,
      table.activityXid.desc(),
      table.activityAt.desc(),
      table.sessionId.desc(),
    ),
    workspaceActivityAt: index("session_event_cursors_workspace_activity_at_idx").on(
      table.workspaceId,
      table.activityAt.desc(),
      table.sessionId.desc(),
    ),
    // Migration 1929 (concurrent): runs of one automation, newest activity
    // first. A session list that folds runs in activity order walks each
    // automation's runs here to its first matching run. Runs only, so an
    // ordinary chat's activity write never touches it.
    scheduledTaskActivity: index("session_event_cursors_scheduled_task_activity_idx")
      .on(
        table.workspaceId,
        table.scheduledTaskId,
        table.activityXid.desc(),
        table.activityAt.desc(),
        table.sessionId.desc(),
      )
      .where(sql`${table.scheduledTaskId} is not null`),
    // Migration 2180 (concurrent): one project's chats, newest activity first,
    // ordinary chats apart from each automation's runs.
    projectList: index("session_event_cursors_project_list_idx")
      .on(
        table.workspaceId,
        table.projectListKey,
        table.scheduledTaskId,
        table.activityXid.desc(),
        table.activityAt.desc(),
        table.sessionId.desc(),
      )
      .where(sql`${table.projectListKey} is not null`),
    sequenceValid: check("session_event_cursors_sequence_check", sql`${table.lastSequence} >= 0`),
    meaningfulSequenceValid: check(
      "session_event_cursors_meaningful_sequence_check",
      sql`${table.lastMeaningfulSequence} >= 0 and ${table.lastMeaningfulSequence} <= ${table.lastSequence}`,
    ),
    revisionValid: check("session_event_cursors_revision_check", sql`${table.revision} >= 0`),
  }),
);

export const sessionImportBatches = opengeniPrivateSchema.table(
  "session_import_batches",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    batchId: text("batch_id").notNull(),
    subjectId: text("subject_id").notNull(),
    requestHash: text("request_hash").notNull(),
    eventOffset: integer("event_offset").notNull(),
    eventCount: integer("event_count").notNull(),
    nextOffset: integer("next_offset").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.workspaceId, table.sessionId, table.batchId] }),
    workspaceAccountFk: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSessionFk: foreignKey({
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    batchIdValid: check(
      "session_import_batches_batch_id_check",
      sql`octet_length(${table.batchId}) between 1 and 800`,
    ),
    requestHashValid: check(
      "session_import_batches_request_hash_check",
      sql`${table.requestHash} ~ '^[0-9a-f]{64}$'`,
    ),
    eventOffsetValid: check(
      "session_import_batches_event_offset_check",
      sql`${table.eventOffset} >= 0`,
    ),
    eventCountValid: check(
      "session_import_batches_event_count_check",
      sql`${table.eventCount} between 1 and 100`,
    ),
    nextOffsetValid: check(
      "session_import_batches_next_offset_check",
      sql`${table.nextOffset} = ${table.eventOffset} + ${table.eventCount}`,
    ),
  }),
);

export const sessionEvents = pgTable(
  "session_events",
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
    turnId: uuid("turn_id"),
    turnGeneration: integer("turn_generation"),
    turnAttemptId: uuid("turn_attempt_id"),
    turnAssociation: text("turn_association"),
    duplicateOfEventId: uuid("duplicate_of_event_id"),
    duplicateReason: text("duplicate_reason"),
    sequence: integer("sequence").notNull(),
    type: text("type").notNull(),
    payload: losslessJsonb("payload").$type<unknown>().notNull().default({}),
    payloadCodecVersion: losslessCodecVersion("payload_codec_version"),
    clientEventId: text("client_event_id"),
    producerId: text("producer_id"),
    producerSeq: integer("producer_seq"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Filled by a BEFORE INSERT trigger from payload ->> 'sourceKey' for
    // agent.model.usage rows (migration 0810). Never written by application
    // code; a plain column keeps the usage idempotency lookup indexable under
    // row-level security, where the payload expression index cannot be used.
    usageSourceKey: text("usage_source_key"),
    // Filled by a BEFORE INSERT OR UPDATE OF payload trigger from
    // payload ->> 'name' for agent.toolCall.created rows (migration 0889).
    // Never written by application code. Rows written before 0889 keep NULL;
    // readers fall back to the payload only then, so the presented-tool filter
    // does not detoast every excluded call's arguments.
    toolName: text("tool_name"),
    // The shared metadata trigger also extracts the exact coalesced call ID
    // for created/output rows (0913). NULL retains the legacy payload fallback.
    toolCallId: text("tool_call_id"),
  },
  (table) => ({
    workspaceAttempt: foreignKey({
      name: "session_events_workspace_attempt_fk",
      columns: [table.workspaceId, table.turnAttemptId],
      foreignColumns: [sessionTurnAttempts.workspaceId, sessionTurnAttempts.id],
    }).onDelete("restrict"),
    // A deleted attempt's FK probe has no session_id. Avoid scanning every
    // event in its workspace once for each attempt in the deleted chat.
    attemptReference: index("session_events_workspace_attempt_idx")
      .on(table.workspaceId, table.turnAttemptId)
      .where(sql`${table.turnAttemptId} is not null`),
    sessionSequence: uniqueIndex("session_events_workspace_session_sequence_idx").on(
      table.workspaceId,
      table.sessionId,
      table.sequence,
    ),
    clientEvent: uniqueIndex("session_events_workspace_client_event_idx")
      .on(table.workspaceId, table.sessionId, table.clientEventId)
      .where(sql`${table.clientEventId} is not null`),
    producer: uniqueIndex("session_events_workspace_producer_idx")
      .on(table.workspaceId, table.sessionId, table.producerId, table.producerSeq)
      .where(sql`${table.producerId} is not null and ${table.producerSeq} is not null`),
    sessionCreated: index("session_events_workspace_session_created_idx").on(
      table.workspaceId,
      table.sessionId,
      table.createdAt,
    ),
    sessionTypeSequence: index("session_events_workspace_session_type_sequence_idx").on(
      table.workspaceId,
      table.sessionId,
      table.type,
      table.sequence,
    ),
    toolNamePage: index("session_events_tool_name_page_idx")
      .on(table.workspaceId, table.sessionId, table.toolName, table.sequence)
      .where(
        sql`${table.type} = 'agent.toolCall.created' and ${table.toolName} is not null and octet_length(${table.toolName}) <= 2048`,
      ),
    toolNameFallbackPage: index("session_events_tool_name_fallback_page_idx")
      .on(table.workspaceId, table.sessionId, table.sequence)
      .where(
        sql`${table.type} = 'agent.toolCall.created' and (${table.toolName} is null or octet_length(${table.toolName}) > 2048)`,
      ),
    toolCallPage: index("session_events_tool_call_page_idx")
      .on(table.workspaceId, table.sessionId, table.toolCallId, table.sequence)
      .where(
        sql`${table.type} in ('agent.toolCall.created', 'agent.toolCall.output') and ${table.toolCallId} is not null and octet_length(${table.toolCallId}) <= 2048`,
      ),
    toolCallFallbackPage: index("session_events_tool_call_fallback_page_idx")
      .on(table.workspaceId, table.sessionId, table.sequence)
      .where(
        sql`${table.type} in ('agent.toolCall.created', 'agent.toolCall.output') and (${table.toolCallId} is null or octet_length(${table.toolCallId}) > 2048)`,
      ),
    // Pre-0774 attention probes (task usage-limit stops not yet meaningful)
    // during a rolling deploy. Drop it in a later rolling migration once no
    // pre-0774 API can run.
    meaningfulAttentionWithoutCommentary: index("session_events_meaningful_attention_v2_idx")
      .on(table.workspaceId, table.sessionId, table.sequence)
      .where(commentaryExclusiveMeaningfulSessionEventSql("session_events")),
    meaningfulAttentionWithUsageLimitStops: index("session_events_meaningful_attention_v3_idx")
      .on(table.workspaceId, table.sessionId, table.sequence)
      .where(meaningfulAttentionIndexPredicateSql("session_events")),
    workspaceTurnType: index("session_events_workspace_turn_type_idx")
      .on(table.workspaceId, table.turnId, table.type)
      .where(sql`${table.turnId} is not null`),
    usageSourceKey: index("session_events_usage_source_key_idx")
      .on(table.workspaceId, table.turnId, table.usageSourceKey)
      .where(sql`${table.usageSourceKey} is not null`),
    modelFactPage: index("session_events_model_fact_page_idx")
      .on(table.workspaceId, table.sessionId, table.turnId, table.occurredAt, table.id)
      .where(sql`${table.type} = 'agent.model.usage'`),
    commandOutputPage: index("session_events_command_output_page_idx")
      .on(
        table.workspaceId,
        table.sessionId,
        sql`(${table.payload} ->> 'commandId')`,
        table.sequence,
      )
      .where(sql`${table.type} = 'sandbox.command.output.delta'`),
    // Command output paging under row-level security (migration 0788). Every
    // output chunk's client event id starts with `command-output:<commandId>:`;
    // byte-order text comparisons are leakproof, so a policy-bound reader can
    // bound the scan to one command and the cursor. The JSON key above cannot:
    // `->>` is not leakproof, so policies demote it to a per-row filter.
    commandOutputClient: index("session_events_command_output_client_idx")
      .on(
        table.workspaceId,
        table.sessionId,
        sql`${table.clientEventId} collate "C"`,
        table.sequence,
      )
      .where(sql`${table.type} = 'sandbox.command.output.delta'`),
    monitoringTail: index("session_events_workspace_session_monitoring_tail_idx")
      .on(table.workspaceId, table.sessionId, table.sequence)
      .where(
        sql`${table.type} not in ('agent.message.delta', 'agent.reasoning.delta', 'sandbox.command.output.delta', 'terminal.pty.output.delta')`,
      ),
    // Conversation-first pages (migration 1947, replacing 1944's index). A
    // long agent run is almost all step rows, and the session's sequence
    // index holds them too, so a backward conversation page fetched the heap
    // row of every step it skipped. This index holds only the rows such a page
    // returns (presented calls come from the tool-name index), so a page costs
    // what it returns.
    // Its literal list equals SESSION_EVENT_CONVERSATION_PAGE_INDEX_EXCLUDED_TYPES.
    // The predicate compares under COLLATE "C" so that only a query spelling
    // it the same way can use the index. A plain `type = 'turn.started'`
    // implies `type not in (<steps>)`, and the planner could then walk this
    // index by sequence, filtering type, instead of seeking the type index.
    conversationPage: index("session_events_conversation_page_v2_idx")
      .on(table.workspaceId, table.sessionId, table.sequence)
      .where(
        sql`(${table.type} collate "C") not in ('agent.toolCall.created', 'agent.toolCall.output', 'agent.reasoning.delta', 'sandbox.command.output.delta', 'terminal.pty.output.delta', 'agent.model.request', 'agent.model.usage')`,
      ),
    duplicateOfEvent: index("session_events_duplicate_of_event_idx").on(table.duplicateOfEventId),
    typeBytes: check(
      "session_events_type_bytes_check",
      sql`octet_length(${table.type}) <= 256 and position(E'\n' in ${table.type}) = 0 and position(E'\r' in ${table.type}) = 0`,
    ),
    clientEventIdBytes: check(
      "session_events_client_event_id_bytes_check",
      sql`${table.clientEventId} is null or octet_length(${table.clientEventId}) <= 1024`,
    ),
    producerIdBytes: check(
      "session_events_producer_id_bytes_check",
      sql`${table.producerId} is null or octet_length(${table.producerId}) <= 1024`,
    ),
    turnAssociationBytes: check(
      "session_events_turn_association_bytes_check",
      sql`${table.turnAssociation} is null or octet_length(${table.turnAssociation}) <= 64`,
    ),
    duplicateReasonBytes: check(
      "session_events_duplicate_reason_bytes_check",
      sql`${table.duplicateReason} is null or octet_length(${table.duplicateReason}) <= 4096`,
    ),
  }),
);

/**
 * Where the wall time of one finished logical turn went (migration 1351).
 * Computed from the session event log by a control maintenance sweep after
 * the turn settles, never on the turn's own path. The `*_ms` segments are
 * exclusive and add up to `wall_ms`; `steps` lists model requests, tool
 * calls, sandbox operations and waits with their start, end and duration.
 * Dimensions are frozen copies of the turn row. Rows outlive the turn's raw
 * events (which an idle archive may purge) and go with the turn.
 */
export const turnTimingProfiles = pgTable(
  "turn_timing_profiles",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    version: integer("version").notNull(),
    status: text("status").notNull(),
    model: text("model").notNull(),
    provider: text("provider"),
    reasoningEffort: text("reasoning_effort").notNull(),
    latencyMode: text("latency_mode").notNull(),
    surface: text("surface"),
    source: text("source").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
    wallMs: bigint("wall_ms", { mode: "number" }).notNull(),
    queueMs: bigint("queue_ms", { mode: "number" }).notNull(),
    turnStartMs: bigint("turn_start_ms", { mode: "number" }).notNull(),
    dispatchMs: bigint("dispatch_ms", { mode: "number" }).notNull(),
    modelInferenceMs: bigint("model_inference_ms", { mode: "number" }).notNull(),
    modelProviderOtherMs: bigint("model_provider_other_ms", { mode: "number" }).notNull(),
    modelNetworkMs: bigint("model_network_ms", { mode: "number" }).notNull(),
    modelUnsplitMs: bigint("model_unsplit_ms", { mode: "number" }).notNull(),
    modelStalledMs: bigint("model_stalled_ms", { mode: "number" }).notNull(),
    compactionMs: bigint("compaction_ms", { mode: "number" }).notNull().default(0),
    webSearchMs: bigint("web_search_ms", { mode: "number" }).notNull(),
    mcpToolMs: bigint("mcp_tool_ms", { mode: "number" }).notNull(),
    sandboxToolMs: bigint("sandbox_tool_ms", { mode: "number" }).notNull(),
    ownToolMs: bigint("own_tool_ms", { mode: "number" }).notNull(),
    sandboxSetupMs: bigint("sandbox_setup_ms", { mode: "number" }).notNull(),
    humanWaitMs: bigint("human_wait_ms", { mode: "number" }).notNull(),
    capacityWaitMs: bigint("capacity_wait_ms", { mode: "number" }).notNull(),
    afterModelMs: bigint("after_model_ms", { mode: "number" }).notNull(),
    afterToolMs: bigint("after_tool_ms", { mode: "number" }).notNull(),
    recoveryMs: bigint("recovery_ms", { mode: "number" }).notNull(),
    turnEndMs: bigint("turn_end_ms", { mode: "number" }).notNull(),
    attempts: integer("attempts").notNull(),
    modelRequests: integer("model_requests").notNull(),
    toolCalls: integer("tool_calls").notNull(),
    steps: jsonb("steps").$type<unknown[]>().notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true })
      .notNull()
      .default(sql`statement_timestamp()`),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.workspaceId, table.turnId] }),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
      name: "turn_timing_profiles_workspace_account_fk",
    }).onDelete("cascade"),
    workspaceTurn: foreignKey({
      columns: [table.workspaceId, table.turnId],
      foreignColumns: [sessionTurns.workspaceId, sessionTurns.id],
      name: "turn_timing_profiles_workspace_turn_fk",
    }).onDelete("cascade"),
    workspaceFinished: index("turn_timing_profiles_workspace_finished_idx").on(
      table.workspaceId,
      table.finishedAt,
    ),
    finished: index("turn_timing_profiles_finished_idx").on(table.finishedAt),
    stepsArray: check(
      "turn_timing_profiles_steps_array_chk",
      sql`jsonb_typeof(${table.steps}) = 'array'`,
    ),
  }),
);

/**
 * Durable fanout obligation for the migration-owned automatic-title
 * quarantine event. The deployment-wide workflow-wake dispatcher publishes
 * these exact committed events and marks them delivered; duplicate publication
 * after a process crash is safe because consumers sequence-fence every event.
 */
export const automaticSessionTitleFanoutOutboxV1 = opengeniPrivateSchema.table(
  "automatic_session_title_fanout_outbox_v1",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    eventId: uuid("event_id").notNull(),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    attemptsValid: check("automatic_title_fanout_attempts_chk", sql`${table.attempts} >= 0`),
    workspaceAccount: foreignKey({
      name: "automatic_title_fanout_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSession: foreignKey({
      name: "automatic_title_fanout_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    workspaceEvent: foreignKey({
      name: "automatic_title_fanout_workspace_event_fk",
      columns: [table.workspaceId, table.eventId],
      foreignColumns: [sessionEvents.workspaceId, sessionEvents.id],
    }).onDelete("cascade"),
    event: uniqueIndex("automatic_title_fanout_event_uq").on(table.eventId),
    pending: index("automatic_title_fanout_pending_idx")
      .on(table.createdAt, table.id)
      .where(sql`${table.deliveredAt} is null`),
  }),
);

/**
 * Searchable text of each user and completed assistant message, written only
 * by the invoker-rights AFTER INSERT trigger on session_events (admitted as an
 * exact mirror of a visible message event). Its
 * row-security policies are the search: rows are visible only while the
 * transaction's `opengeni.session_message_search_pattern` matches them (or the
 * text is losslessly encoded), so the trigram index can serve the pattern
 * under FORCE RLS. See docs/session-message-search.md.
 */
export const sessionMessageSearchTexts = pgTable(
  "session_message_search_texts",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    sequence: integer("sequence").notNull(),
    encoded: boolean("encoded").notNull(),
    text: text("text").notNull(),
  },
  (table) => ({
    pk: primaryKey({
      name: "session_message_search_texts_pkey",
      columns: [table.workspaceId, table.sessionId, table.sequence],
    }),
    workspaceEvent: foreignKey({
      name: "session_message_search_texts_event_fk",
      columns: [table.workspaceId, table.sessionId, table.sequence],
      foreignColumns: [sessionEvents.workspaceId, sessionEvents.sessionId, sessionEvents.sequence],
    }).onDelete("cascade"),
    encodedText: index("session_message_search_texts_encoded_idx")
      .on(table.workspaceId)
      .where(sql`${table.encoded}`),
  }),
);
