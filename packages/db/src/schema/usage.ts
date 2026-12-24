import type {
  ModelCallProcessingResidencyV1,
  ModelContextContributionSummary,
  PromptCacheDiagnostics,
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
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { losslessCodecVersion, losslessJsonb } from "../lossless-columns";
import { subscriptionConnections } from "../subscription-core-schema";
import { timeOrderedUuid } from "../time-ordered-uuid";
import { managedAccounts } from "./accounts";
import { workspaces } from "./workspaces";

export const usageEvents = pgTable(
  "usage_events",
  {
    id: uuid("id").primaryKey().defaultRandom().$defaultFn(timeOrderedUuid),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    subjectId: text("subject_id"),
    eventType: text("event_type").notNull(),
    quantity: bigint("quantity", { mode: "number" }).notNull(),
    unit: text("unit").notNull(),
    sourceResourceType: text("source_resource_type"),
    sourceResourceId: text("source_resource_id"),
    // Exact execution source for host usage export. These are deliberately
    // validated soft references rather than cascading foreign keys: usage is
    // an immutable billing/audit fact and must retain its source identity after
    // a session or turn is deleted.
    sessionId: uuid("session_id"),
    turnId: uuid("turn_id"),
    turnAttemptId: uuid("turn_attempt_id"),
    initiatorKind: text("initiator_kind"),
    initiatorSubjectId: text("initiator_subject_id"),
    initiatorContext: jsonb("initiator_context")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    origin: text("origin"),
    idempotencyKey: text("idempotency_key").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
    exportedToBillingAt: timestamp("exported_to_billing_at", {
      withTimezone: true,
    }),
    billingProviderEventId: text("billing_provider_event_id"),
    // Where a model-backed side feature processed this call (geography,
    // deployment type, regions of its route's residency record; never
    // evidence). Null before 1072 and for events that are not such calls.
    processingResidency: jsonb("processing_residency").$type<{
      geography: string;
      deploymentType: string;
      regions: string[];
    }>(),
  },
  (table) => ({
    idempotency: uniqueIndex("usage_events_idempotency_idx").on(table.idempotencyKey),
    workspaceMetric: index("usage_events_workspace_metric_idx").on(
      table.workspaceId,
      table.eventType,
      table.occurredAt,
    ),
    workspaceMetricPage: index("usage_events_workspace_metric_page_idx").on(
      table.workspaceId,
      table.eventType,
      table.occurredAt,
      table.id,
    ),
    workspaceMetricSource: index("usage_events_workspace_metric_source_idx").on(
      table.workspaceId,
      table.eventType,
      table.sourceResourceId,
    ),
    accountMetric: index("usage_events_account_metric_idx").on(
      table.accountId,
      table.eventType,
      table.occurredAt,
    ),
    accountRecent: index("usage_events_account_recent_idx").on(
      table.accountId,
      table.occurredAt.desc(),
      table.recordedAt.desc(),
    ),
    workspaceRecent: index("usage_events_workspace_recent_idx").on(
      table.accountId,
      table.workspaceId,
      table.occurredAt.desc(),
      table.recordedAt.desc(),
    ),
    workspaceSession: index("usage_events_workspace_session_idx").on(
      table.workspaceId,
      table.sessionId,
      table.occurredAt,
    ),
    // A turn's charges, summed onto its terminal event (migrations 1496, 1497).
    workspaceTurn: index("usage_events_workspace_turn_idx")
      .on(table.workspaceId, table.turnId)
      .where(sql`${table.turnId} is not null`),
    contextHierarchy: check(
      "usage_events_context_hierarchy_check",
      sql`(${table.turnId} is null or ${table.sessionId} is not null)
        and (${table.turnAttemptId} is null or ${table.turnId} is not null)`,
    ),
    initiatorConsistent: check(
      "usage_events_initiator_check",
      sql`(${table.initiatorKind} is null and ${table.initiatorSubjectId} is null)
        or (${table.initiatorKind} in ('subject', 'service')
          and ${table.initiatorSubjectId} is not null
          and octet_length(${table.initiatorSubjectId}) between 1 and 1024)`,
    ),
    attributionContextBytes: check(
      "usage_events_initiator_context_bytes_check",
      sql`octet_length(${table.initiatorContext}::text) <= 4096`,
    ),
    originValid: check(
      "usage_events_origin_check",
      sql`${table.origin} is null or ${table.origin} in (
        'user', 'scheduled_task', 'api', 'goal', 'system', 'compaction'
      )`,
    ),
  }),
);

/**
 * Per model-call Insights facts. Additive observability only — never the billing
 * ledger. Written after an authoritative `agent.model.usage` emit.
 */
export const modelCallFactReconciliationProgress = pgTable(
  "model_call_fact_reconciliation_progress",
  {
    workspaceId: uuid("workspace_id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    checkpoint:
      jsonb("checkpoint").$type<import("../model-call-fact-reconciliation").ModelFactCheckpoint>(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    checkpointObject: check(
      "model_call_fact_reconciliation_progress_checkpoint_check",
      sql`${table.checkpoint} is null or jsonb_typeof(${table.checkpoint}) = 'object'`,
    ),
  }),
);

export const modelCallFactReconciliationCandidates = pgTable(
  "model_call_fact_reconciliation_candidates",
  {
    workspaceId: uuid("workspace_id").notNull(),
    accountId: uuid("account_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    sourceKey: text("source_key").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    batchId: uuid("batch_id"),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.workspaceId, table.turnId, table.sourceKey] }),
    ready: index("model_fact_reconciliation_ready_idx")
      .on(table.workspaceId, table.occurredAt, table.turnId, table.sourceKey)
      .where(sql`${table.batchId} is null`),
    batch: index("model_fact_reconciliation_batch_idx").on(table.workspaceId, table.batchId),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);

export const modelCallFacts = pgTable(
  "model_call_facts",
  {
    id: uuid("id").primaryKey().defaultRandom().$defaultFn(timeOrderedUuid),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id").references(() => subscriptionConnections.id, {
      onDelete: "set null",
    }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    turnAttemptId: uuid("turn_attempt_id"),
    sourceKey: text("source_key").notNull(),
    provider: text("provider").notNull(),
    providerApi: text("provider_api").notNull(),
    model: text("model").notNull(),
    billingPath: text("billing_path").notNull(),
    turnSource: text("turn_source"),
    initiatorKind: text("initiator_kind"),
    initiatorSubjectId: text("initiator_subject_id"),
    scheduledTaskId: uuid("scheduled_task_id"),
    // Source-stamped attribution survives session/Site deletion. Not a foreign key.
    siteId: uuid("site_id"),
    inputTokens: bigint("input_tokens", { mode: "number" }),
    outputTokens: bigint("output_tokens", { mode: "number" }),
    cachedTokens: bigint("cached_tokens", { mode: "number" }),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }),
    reasoningTokens: bigint("reasoning_tokens", { mode: "number" }),
    totalTokens: bigint("total_tokens", { mode: "number" }),
    pricedCostMicros: bigint("priced_cost_micros", { mode: "number" }).notNull().default(0),
    estimatedProviderCostMicros: bigint("estimated_provider_cost_micros", {
      mode: "number",
    }),
    equivalentCreditCostMicros: bigint("equivalent_credit_cost_micros", {
      mode: "number",
    }),
    pricingSource: text("pricing_source"),
    listUncachedInputCostMicros: bigint("list_uncached_input_cost_micros", { mode: "number" }),
    listCacheReadCostMicros: bigint("list_cache_read_cost_micros", { mode: "number" }),
    listCacheWriteCostMicros: bigint("list_cache_write_cost_micros", { mode: "number" }),
    listOutputCostMicros: bigint("list_output_cost_micros", { mode: "number" }),
    listCostIsApprox: boolean("list_cost_is_approx"),
    contextContributions:
      jsonb("context_contributions").$type<readonly ModelContextContributionSummary[]>(),
    /**
     * Content-free ModelContextUsageSummary of the call's request, paired with
     * the input tokens the provider reported for it (1943); null for calls of
     * earlier releases and calls without one. Parsed leniently by readers.
     */
    contextSummary: jsonb("context_summary").$type<unknown>(),
    // Worker-measured call timing in milliseconds (see ModelCallTiming); null
    // for calls before 0802 and calls the worker did not stream.
    preDispatchMs: integer("pre_dispatch_ms"),
    timeToFirstTokenMs: integer("time_to_first_token_ms"),
    timeToFirstTextMs: integer("time_to_first_text_ms"),
    durationMs: integer("duration_ms"),
    // Prompt-cache observation and warm-miss classification (see
    // PromptCacheDiagnostics); null before 0979 and for repaired facts.
    promptCacheDiagnostics: jsonb("prompt_cache_diagnostics").$type<PromptCacheDiagnostics>(),
    // Processing residency claim of the route that served the call (see
    // ModelCallProcessingResidencyV1), never evidence; null before 1030.
    processingResidency: jsonb("processing_residency").$type<ModelCallProcessingResidencyV1>(),
    // How a provider response ended that did not complete ('failed',
    // 'incomplete' or 'interrupted'); its usage is recorded. Null for
    // completed calls and calls before 2051.
    responseStatus: text("response_status"),
    // True when the provider reported no usage for a billed call and the
    // tokens are a local estimate; null for reported usage and before 2051.
    usageEstimated: boolean("usage_estimated"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceTurnSource: uniqueIndex("model_call_facts_workspace_turn_source_uq").on(
      table.workspaceId,
      table.turnId,
      table.sourceKey,
    ),
    workspaceOccurred: index("model_call_facts_workspace_occurred_idx").on(
      table.workspaceId,
      table.occurredAt,
    ),
    workspaceProviderModelOccurred: index(
      "model_call_facts_workspace_provider_model_occurred_idx",
    ).on(table.workspaceId, table.provider, table.model, table.occurredAt),
    workspaceSessionOccurred: index("model_call_facts_workspace_session_occurred_idx").on(
      table.workspaceId,
      table.sessionId,
      table.occurredAt,
    ),
    // A chat's previous and first call of one model (2115). In a chat that
    // switched models the index above passes every call of the other models.
    workspaceSessionModelOccurred: index(
      "model_call_facts_workspace_session_model_occurred_idx",
    ).on(table.workspaceId, table.sessionId, table.model, table.occurredAt),
    // Recent calls filtered on a payer the workspace's calls rarely have (1975).
    workspaceBillingOccurred: index("model_call_facts_workspace_billing_occurred_idx").on(
      table.workspaceId,
      table.billingPath,
      table.occurredAt,
    ),
    subscriptionConnectionOccurred: index("model_call_facts_connection_occurred_idx")
      .on(table.accountId, table.connectionId, table.occurredAt)
      .where(sql`${table.connectionId} is not null`),
    workspaceScheduledTaskOccurred: index("model_call_facts_workspace_scheduled_task_occurred_idx")
      .on(table.workspaceId, table.scheduledTaskId, table.occurredAt)
      .where(sql`${table.scheduledTaskId} is not null`),
    workspaceAccount: foreignKey({
      name: "model_call_facts_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    billingPathValid: check(
      "model_call_facts_billing_path_check",
      sql`${table.billingPath} in ('opengeni_credits', 'external')`,
    ),
    pricedCostNonNegative: check(
      "model_call_facts_priced_cost_check",
      sql`${table.pricedCostMicros} >= 0`,
    ),
    estimatedProviderCostValid: check(
      "model_call_facts_estimated_provider_cost_check",
      sql`${table.estimatedProviderCostMicros} is null or ${table.estimatedProviderCostMicros} >= 0`,
    ),
    equivalentCreditCostValid: check(
      "model_call_facts_equivalent_credit_cost_check",
      sql`${table.equivalentCreditCostMicros} is null or (${table.equivalentCreditCostMicros} >= 0 and ${table.estimatedProviderCostMicros} is not null)`,
    ),
    pricingSourceValid: check(
      "model_call_facts_pricing_source_check",
      sql`(${table.estimatedProviderCostMicros} is null and ${table.pricingSource} is null)
        or (${table.estimatedProviderCostMicros} is not null
          and ${table.pricingSource} in ('configured_list_price', 'gateway_reported'))`,
    ),
    listUncachedInputCostValid: check(
      "model_call_facts_list_uncached_input_cost_micros_check",
      sql`${table.listUncachedInputCostMicros} >= 0`,
    ),
    listCacheReadCostValid: check(
      "model_call_facts_list_cache_read_cost_micros_check",
      sql`${table.listCacheReadCostMicros} >= 0`,
    ),
    listCacheWriteCostValid: check(
      "model_call_facts_list_cache_write_cost_micros_check",
      sql`${table.listCacheWriteCostMicros} >= 0`,
    ),
    listOutputCostValid: check(
      "model_call_facts_list_output_cost_micros_check",
      sql`${table.listOutputCostMicros} >= 0`,
    ),
    listClassesValid: check(
      "model_call_facts_list_classes_check",
      sql`
      (${table.listUncachedInputCostMicros} is null and ${table.listCacheReadCostMicros} is null
        and ${table.listCacheWriteCostMicros} is null and ${table.listOutputCostMicros} is null)
      or (${table.estimatedProviderCostMicros} is not null and ${table.listCostIsApprox} is not null
        and ${table.listUncachedInputCostMicros} is not null and ${table.listCacheReadCostMicros} is not null
        and ${table.listCacheWriteCostMicros} is not null and ${table.listOutputCostMicros} is not null
        and ${table.estimatedProviderCostMicros}::numeric = ${table.listUncachedInputCostMicros}::numeric
          + ${table.listCacheReadCostMicros}::numeric + ${table.listCacheWriteCostMicros}::numeric
          + ${table.listOutputCostMicros}::numeric)`,
    ),
    initiatorConsistent: check(
      "model_call_facts_initiator_check",
      sql`(${table.initiatorKind} is null and ${table.initiatorSubjectId} is null)
        or (${table.initiatorKind} in ('subject', 'service')
          and ${table.initiatorSubjectId} is not null
          and octet_length(${table.initiatorSubjectId}) between 1 and 1024)`,
    ),
    sourceKeyBytes: check(
      "model_call_facts_source_key_bytes_check",
      sql`octet_length(${table.sourceKey}) between 1 and 1024`,
    ),
    providerBytes: check(
      "model_call_facts_provider_bytes_check",
      sql`octet_length(${table.provider}) between 1 and 256`,
    ),
    providerApiBytes: check(
      "model_call_facts_provider_api_bytes_check",
      sql`octet_length(${table.providerApi}) between 1 and 256`,
    ),
    modelBytes: check(
      "model_call_facts_model_bytes_check",
      sql`octet_length(${table.model}) between 1 and 512`,
    ),
    contextContributionsValid: check(
      "model_call_facts_context_contributions_check",
      sql`opengeni_private.model_context_contributions_valid(${table.contextContributions})`,
    ),
  }),
);

/** Singleton, migration-installed gate. Standalone defaults keep every kind off. */
export const hostExportConfig = pgTable(
  "host_export_config",
  {
    id: integer("id").primaryKey().default(1),
    sessionEventsEnabled: boolean("session_events_enabled").notNull().default(false),
    usageEventsEnabled: boolean("usage_events_enabled").notNull().default(false),
    lifecycleFactsEnabled: boolean("lifecycle_facts_enabled").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    singleton: check("host_export_config_singleton_check", sql`${table.id} = 1`),
  }),
);

/**
 * Transactional delivery buffer. It intentionally has no tenant/source FKs:
 * a workspace deletion must not erase an already-committed, unacknowledged
 * host fact. Session-event rows retain exact storage bytes while they fit the
 * bounded host wire; larger canonical events carry an explicit content-free
 * projection plus literal-JSON codec truth. Usage payloads remain ordinary JSON.
 */
export const hostExportOutbox = pgTable(
  "host_export_outbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    exportKind: text("export_kind").notNull(),
    exportCursor: bigint("export_cursor", { mode: "bigint" }),
    sourceId: uuid("source_id").notNull(),
    // Null only for `lifecycle_fact` rows (see host_export_outbox_scope_check).
    accountId: uuid("account_id"),
    workspaceId: uuid("workspace_id"),
    sessionId: uuid("session_id"),
    rootSessionId: uuid("root_session_id"),
    turnId: uuid("turn_id"),
    turnGeneration: integer("turn_generation"),
    turnAttemptId: uuid("turn_attempt_id"),
    sessionSequence: integer("session_sequence"),
    clientEventId: text("client_event_id"),
    turnAssociation: text("turn_association"),
    duplicateOfEventId: uuid("duplicate_of_event_id"),
    duplicateReason: text("duplicate_reason"),
    eventType: text("event_type").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    initiator: jsonb("initiator").$type<Record<string, unknown> | null>(),
    initiatorContext: jsonb("initiator_context")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    origin: text("origin"),
    // Content-free analytics dimensions captured with the row (migration 0533).
    surface: text("surface"),
    modelProvider: text("model_provider"),
    toolFamily: text("tool_family"),
    payload: jsonb("payload").$type<unknown>().notNull(),
    payloadCodecVersion: losslessCodecVersion("payload_codec_version"),
    envelopeBytes: integer("envelope_bytes").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    sourceRecordedAt: timestamp("source_recorded_at", {
      withTimezone: true,
    }).notNull(),
    enqueuedAt: timestamp("enqueued_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    kindValid: check(
      "host_export_outbox_kind_check",
      sql`${table.exportKind} in ('session_event', 'usage_event', 'lifecycle_fact')`,
    ),
    scopeValid: check(
      "host_export_outbox_scope_check",
      sql`(${table.exportKind} <> 'lifecycle_fact'
        and ${table.accountId} is not null and ${table.workspaceId} is not null)
        or (${table.exportKind} = 'lifecycle_fact'
          and (${table.workspaceId} is null or ${table.accountId} is not null)
          and ${table.sessionId} is null)`,
    ),
    rootSessionCaptured: check(
      "host_export_outbox_root_session_check",
      sql`${table.sessionId} is null or ${table.rootSessionId} is not null`,
    ),
    sourceUnique: uniqueIndex("host_export_outbox_source_uq").on(table.exportKind, table.sourceId),
    cursorUnique: uniqueIndex("host_export_outbox_cursor_uq")
      .on(table.exportKind, table.exportCursor)
      .where(sql`${table.exportCursor} is not null`),
    unassigned: index("host_export_outbox_unassigned_idx")
      .on(table.exportKind, table.enqueuedAt, table.id)
      .where(sql`${table.exportCursor} is null`),
    unassignedSession: index("host_export_outbox_unassigned_session_idx")
      .on(table.exportKind, table.sessionId, table.sessionSequence)
      .where(sql`${table.exportCursor} is null and ${table.sessionId} is not null`),
    contextBytes: check(
      "host_export_outbox_context_bytes_check",
      sql`octet_length(${table.initiatorContext}::text) <= 4096`,
    ),
    originValid: check(
      "host_export_outbox_origin_check",
      sql`${table.origin} is null or ${table.origin} in (
        'user', 'scheduled_task', 'api', 'goal', 'system', 'compaction'
      )`,
    ),
    analyticsValid: check(
      "host_export_outbox_analytics_check",
      sql`(${table.surface} is null or ${table.surface} in (
        'web', 'slack', 'api_key', 'embedded', 'scheduled', 'agent',
        'voice', 'site', 'automation', 'mcp', 'system'
      ))
      and (${table.modelProvider} is null or ${table.modelProvider} in (
        'openai', 'azure', 'codex-subscription', 'supergrok-subscription',
        'opengeni-gateway', 'workspace-gateway', 'organization-gateway',
        'openrouter', 'workspace-openrouter', 'organization-openrouter',
        'opper', 'workspace-opper', 'organization-opper', 'organization-openai',
        'organization-azure-openai',
        'registry'
      ))
      and (${table.toolFamily} is null or ${table.toolFamily} ~
        '^(custom|integration:[a-z0-9]([a-z0-9.-]{0,150}[a-z0-9])?|[a-z][a-z0-9_]{0,63})$')`,
    ),
  }),
);

export const hostExportCursorState = pgTable(
  "host_export_cursor_state",
  {
    exportKind: text("export_kind").primaryKey(),
    nextCursor: bigint("next_cursor", { mode: "bigint" }).notNull().default(1n),
    prunedThrough: bigint("pruned_through", { mode: "bigint" }).notNull().default(0n),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    kindValid: check(
      "host_export_cursor_state_kind_check",
      sql`${table.exportKind} in ('session_event', 'usage_event', 'lifecycle_fact')`,
    ),
    cursorValid: check(
      "host_export_cursor_state_next_check",
      sql`${table.nextCursor} > 0 and ${table.prunedThrough} >= 0
        and ${table.prunedThrough} < ${table.nextCursor}`,
    ),
  }),
);

/** Named at-least-once consumer checkpoint and one-batch lease. */
export const hostExportConsumers = pgTable(
  "host_export_consumers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    consumerId: text("consumer_id").notNull(),
    exportKind: text("export_kind").notNull(),
    checkpoint: bigint("checkpoint", { mode: "bigint" }).notNull().default(0n),
    enabled: boolean("enabled").notNull().default(true),
    leaseToken: uuid("lease_token"),
    leaseHolderId: text("lease_holder_id"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    leaseFrom: bigint("lease_from", { mode: "bigint" }),
    leaseThrough: bigint("lease_through", { mode: "bigint" }),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    lastError: text("last_error"),
    lastErrorCodecVersion: losslessCodecVersion("last_error_codec_version"),
    lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
    blockedAt: timestamp("blocked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    consumerKind: uniqueIndex("host_export_consumers_kind_id_uq").on(
      table.exportKind,
      table.consumerId,
    ),
    kindValid: check(
      "host_export_consumers_kind_check",
      sql`${table.exportKind} in ('session_event', 'usage_event', 'lifecycle_fact')`,
    ),
    checkpointValid: check("host_export_consumers_checkpoint_check", sql`${table.checkpoint} >= 0`),
    due: index("host_export_consumers_due_idx").on(
      table.enabled,
      table.blockedAt,
      table.nextAttemptAt,
    ),
  }),
);

/** Explicit poison-row disposition; transient failures never write here. */
export const hostExportDeadLetters = pgTable(
  "host_export_dead_letters",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    consumerId: text("consumer_id").notNull(),
    exportKind: text("export_kind").notNull(),
    exportCursor: bigint("export_cursor", { mode: "bigint" }).notNull(),
    sourceId: uuid("source_id").notNull(),
    reason: text("reason").notNull(),
    envelope: losslessJsonb("envelope").$type<Record<string, unknown>>().notNull(),
    envelopeCodecVersion: losslessCodecVersion("envelope_codec_version"),
    eventPayloadCodecVersion: losslessCodecVersion("event_payload_codec_version"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    consumerCursor: uniqueIndex("host_export_dead_letters_consumer_cursor_uq").on(
      table.exportKind,
      table.consumerId,
      table.exportCursor,
    ),
    kindValid: check(
      "host_export_dead_letters_kind_check",
      sql`${table.exportKind} in ('session_event', 'usage_event', 'lifecycle_fact')`,
    ),
    reasonValid: check(
      "host_export_dead_letters_reason_check",
      sql`length(${table.reason}) between 1 and 500`,
    ),
    envelopeBytes: check(
      "host_export_dead_letters_envelope_bytes_check",
      sql`pg_column_size(${table.envelope}) <= 114688`,
    ),
  }),
);
