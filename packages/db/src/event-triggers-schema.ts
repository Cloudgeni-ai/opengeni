import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// Migration 0929: event sources, deliveries, normalized events and the event
// triggers of automations (scheduled tasks). Foreign keys to accounts,
// workspaces and scheduled tasks live in the migration.

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType() {
    return "bytea";
  },
});

export const eventSources = pgTable(
  "event_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    kind: text("kind").notNull(),
    adapter: text("adapter"),
    // Migration 0987: how a custom webhook reads its app's deliveries.
    webhookFormat: jsonb("webhook_format"),
    name: text("name").notNull(),
    ownerSubjectId: text("owner_subject_id"),
    visibility: text("visibility").notNull().default("private"),
    status: text("status").notNull().default("active"),
    statusReason: text("status_reason"),
    // Migration 0960: the reason as a code clients word, and what the app said.
    statusReasonCode: text("status_reason_code"),
    statusReasonDetail: text("status_reason_detail"),
    secretEncrypted: text("secret_encrypted"),
    // Migration 1128: 'api' once an API caller set or received the signing
    // secret, or named a workspace MCP source's URL (`BillingOrigin`); its
    // deliveries are then API use. Never turned back; null means only the
    // app has held it.
    secretBillingOrigin: text("secret_billing_origin"),
    // Migration 2311: a credential limited to selected workspaces set or
    // received the secret (or the format or URL); null means none did.
    secretLimitedCredential: boolean("secret_limited_credential"),
    externalKey: text("external_key"),
    mcpServerId: text("mcp_server_id"),
    // Migration 1103: a workspace MCP source listens to this URL, signed in
    // by the workspace credential provider; null for a connector source.
    mcpServerUrl: text("mcp_server_url"),
    connectionId: uuid("connection_id"),
    lastDeliveryAt: timestamp("last_delivery_at", { withTimezone: true }),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceId: uniqueIndex("event_sources_workspace_id_uq").on(table.workspaceId, table.id),
  }),
);

/**
 * Credential-free routing from a webhook URL (its random route id), a GitHub
 * App installation or a Slack team (for "Slack (your DMs)") to a source. No
 * tenant RLS: intake finds the workspace here. So it holds no provider
 * identity: a GitHub route's external key is a keyed hash of the installation
 * (githubInstallationRouteKey), a Slack one's of the team
 * (slackPersonalTeamRouteKey).
 */
export const eventIngressRoutes = pgTable(
  "event_ingress_routes",
  {
    routeId: uuid("route_id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => eventSources.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    externalKey: text("external_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    source: index("event_ingress_routes_source_idx").on(table.sourceId),
    external: index("event_ingress_routes_external_idx")
      .on(table.kind, table.externalKey)
      .where(sql`${table.externalKey} is not null`),
  }),
);

export const eventDeliveries = pgTable(
  "event_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => eventSources.id, { onDelete: "cascade" }),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    status: text("status").notNull(),
    reason: text("reason"),
    dedupeKey: text("dedupe_key").notNull(),
    body: bytea("body"),
    bodyBytes: integer("body_bytes").notNull(),
    bodySha256: text("body_sha256").notNull(),
    headers: jsonb("headers").$type<Record<string, string>>().notNull().default({}),
    eventCount: integer("event_count").notNull().default(0),
    duplicateCount: integer("duplicate_count").notNull().default(0),
    lastDuplicateAt: timestamp("last_duplicate_at", { withTimezone: true }),
    replayOfDeliveryId: uuid("replay_of_delivery_id"),
    // Migration 0932: the MCP subscription stream a delivery arrived on.
    streamKey: text("stream_key").notNull().default(""),
    // Migration 2311: sent, replayed or signed with a limited credential.
    limitedCredential: boolean("limited_credential"),
  },
  (table) => ({
    dedupe: uniqueIndex("event_deliveries_dedupe_uq")
      .on(table.sourceId, table.dedupeKey)
      .where(sql`${table.replayOfDeliveryId} is null`),
    sourceReceived: index("event_deliveries_source_received_idx").on(
      table.workspaceId,
      table.sourceId,
      table.receivedAt,
      table.id,
    ),
  }),
);

export const inboundEvents = pgTable(
  "inbound_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => eventSources.id, { onDelete: "cascade" }),
    deliveryId: uuid("delivery_id").references(() => eventDeliveries.id, {
      onDelete: "set null",
    }),
    externalId: text("external_id"),
    streamKey: text("stream_key").notNull().default(""),
    type: text("type").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    subject: text("subject"),
    summary: text("summary").notNull(),
    url: text("url"),
    actorKind: text("actor_kind").notNull().default("unknown"),
    actorName: text("actor_name"),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    dataTruncated: boolean("data_truncated").notNull().default(false),
    gapBefore: boolean("gap_before").notNull().default(false),
    // Migration 1105: 0, or the chain depth of the automation run that caused it.
    chainDepth: smallint("chain_depth").notNull().default(0),
    // Migration 2313: a credential limited to selected workspaces caused it.
    limitedCredential: boolean("limited_credential"),
  },
  (table) => ({
    external: uniqueIndex("inbound_events_external_uq")
      .on(table.sourceId, table.streamKey, table.externalId)
      .where(sql`${table.externalId} is not null`),
    sourceReceived: index("inbound_events_source_received_idx").on(
      table.workspaceId,
      table.sourceId,
      table.receivedAt,
      table.id,
    ),
  }),
);

export const eventTriggers = pgTable(
  "event_triggers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    taskId: uuid("task_id").notNull(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => eventSources.id, { onDelete: "cascade" }),
    position: smallint("position").notNull(),
    eventTypes: text("event_types").array().notNull(),
    conditions: jsonb("conditions").$type<unknown[]>().notNull().default([]),
    includeOwnEvents: boolean("include_own_events").notNull().default(false),
    arguments: jsonb("arguments").$type<Record<string, unknown> | null>(),
    // Migration 0932: the MCP subscription stream the trigger listens on.
    streamKey: text("stream_key").notNull().default(""),
    status: text("status").notNull().default("active"),
    statusReason: text("status_reason"),
    // Migration 0960: the reason as a code clients word, and what the app said.
    statusReasonCode: text("status_reason_code"),
    statusReasonDetail: text("status_reason_detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    position: unique("event_triggers_position_uq").on(table.taskId, table.position),
  }),
);

export const scheduledTaskEventSettings = pgTable("scheduled_task_event_settings", {
  taskId: uuid("task_id").primaryKey(),
  accountId: uuid("account_id").notNull(),
  workspaceId: uuid("workspace_id").notNull(),
  maxRunsPerHour: integer("max_runs_per_hour").notNull().default(30),
  once: boolean("once").notNull().default(false),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  armedAt: timestamp("armed_at", { withTimezone: true }).notNull().defaultNow(),
  dispatchDueAt: timestamp("dispatch_due_at", { withTimezone: true }),
  // Migration 1916: when a claim's runs must have started by, else it is claimed again.
  dispatchStartDeadlineAt: timestamp("dispatch_start_deadline_at", { withTimezone: true }),
  throttledSince: timestamp("throttled_since", { withTimezone: true }),
  throttleNotified: boolean("throttle_notified").notNull().default(false),
  // Migration 1873: one run per subject, and a quiet period before each run.
  runPerSubject: boolean("run_per_subject").notNull().default(false),
  quietSeconds: integer("quiet_seconds"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Migration 1105: what happens in Opengeni itself (chats finishing, failing,
// waiting; usage thresholds), written by database triggers and kept 24 hours
// for the "This workspace" feed. Row security decides who sees each fact.
export const workspaceActivityEvents = pgTable(
  "workspace_activity_events",
  {
    workspaceId: uuid("workspace_id").notNull(),
    id: uuid("id").notNull(),
    accountId: uuid("account_id").notNull(),
    type: text("type").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    sessionId: uuid("session_id"),
    turnId: uuid("turn_id"),
    subjectId: text("subject_id"),
    automationId: uuid("automation_id"),
    automationRunId: uuid("automation_run_id"),
    chainDepth: smallint("chain_depth").notNull().default(0),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Migration 1912: the writing transaction, the feed's commit-safe position.
    writerXactId: bigint("writer_xact_id", { mode: "bigint" }).default(
      sql`(pg_current_xact_id()::text)::bigint`,
    ),
    // Migration 2313: a credential limited to selected workspaces caused it.
    limitedCredential: boolean("limited_credential"),
  },
  (table) => ({
    feed: index("workspace_activity_events_feed_idx").on(
      table.workspaceId,
      table.createdAt,
      table.id,
    ),
    // The feed's page order (writer first, facts without one first).
    writerXact: index("workspace_activity_events_writer_xact_idx").on(
      table.workspaceId,
      table.writerXactId.asc().nullsFirst(),
      table.createdAt,
      table.id,
    ),
  }),
);

export const scheduledTaskEventOccurrences = pgTable("scheduled_task_event_occurrences", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountId: uuid("account_id").notNull(),
  workspaceId: uuid("workspace_id").notNull(),
  taskId: uuid("task_id").notNull(),
  triggerIds: uuid("trigger_ids").array().notNull(),
  eventCount: integer("event_count").notNull(),
  eventIds: uuid("event_ids").array().notNull(),
  events: jsonb("events").$type<unknown[]>().notNull(),
  gapBefore: boolean("gap_before").notNull().default(false),
  status: text("status").notNull().default("pending"),
  startAttempts: integer("start_attempts").notNull().default(0),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  // Migration 2127: the attempt gave its events back; the chat it left them
  // in, from which event of that chat on agent output counts as work on them,
  // and whether that could no longer be told.
  returnedAt: timestamp("returned_at", { withTimezone: true }),
  sessionId: uuid("session_id"),
  afterSequence: integer("after_sequence"),
  undecidedAt: timestamp("undecided_at", { withTimezone: true }),
});

export const scheduledTaskEventInbox = pgTable(
  "scheduled_task_event_inbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    taskId: uuid("task_id").notNull(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => inboundEvents.id, { onDelete: "cascade" }),
    triggerIds: uuid("trigger_ids").array().notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    status: text("status").notNull().default("pending"),
    occurrenceId: uuid("occurrence_id").references(() => scheduledTaskEventOccurrences.id, {
      onDelete: "set null",
    }),
    // Migration 2127: status `held` is an event an attempt gave back before
    // work began; retried at `retryAt`, or only by a person when null.
    retryAt: timestamp("retry_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    heldReason: text("held_reason"),
    heldOccurrenceIds: uuid("held_occurrence_ids").array(),
  },
  (table) => ({
    event: unique("scheduled_task_event_inbox_event_uq").on(table.taskId, table.eventId),
  }),
);

// Migration 0932: one MCP Events subscription per (source, event name,
// canonical arguments) that runnable automations want.
export const mcpEventSubscriptions = pgTable(
  "mcp_event_subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => eventSources.id, { onDelete: "cascade" }),
    streamKey: text("stream_key").notNull(),
    eventName: text("event_name").notNull(),
    arguments: jsonb("arguments").$type<Record<string, unknown>>().notNull().default({}),
    mode: text("mode"),
    // Migration 1296: why the subscription polls, and since when.
    pollReason: text("poll_reason"),
    pollReasonAt: timestamp("poll_reason_at", { withTimezone: true }),
    cursor: text("cursor"),
    gapPending: boolean("gap_pending").notNull().default(false),
    routeId: uuid("route_id"),
    secretEncrypted: text("secret_encrypted"),
    serverSubscriptionId: text("server_subscription_id"),
    refreshBefore: timestamp("refresh_before", { withTimezone: true }),
    nextActionAt: timestamp("next_action_at", { withTimezone: true }).notNull().defaultNow(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    // Migration 1910: counted up by every claim; a step writes only under the latest.
    claimGeneration: bigint("claim_generation", { mode: "number" }).notNull().default(0),
    failures: integer("failures").notNull().default(0),
    failingSince: timestamp("failing_since", { withTimezone: true }),
    lastError: text("last_error"),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    stream: unique("mcp_event_subscriptions_stream_uq").on(table.sourceId, table.streamKey),
    route: uniqueIndex("mcp_event_subscriptions_route_id_key").on(table.routeId),
  }),
);

// Migration 0935: the reading position of a source whose events Opengeni
// reads from the app's change history (Gmail), one per source.
export const eventSourceFeeds = pgTable("event_source_feeds", {
  sourceId: uuid("source_id").primaryKey(),
  accountId: uuid("account_id").notNull(),
  workspaceId: uuid("workspace_id").notNull(),
  cursor: text("cursor"),
  gapPending: boolean("gap_pending").notNull().default(false),
  nextActionAt: timestamp("next_action_at", { withTimezone: true }).notNull().defaultNow(),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  // Migration 1909: counted up by every claim; a read writes only under the latest.
  claimGeneration: bigint("claim_generation", { mode: "number" }).notNull().default(0),
  failures: integer("failures").notNull().default(0),
  failingSince: timestamp("failing_since", { withTimezone: true }),
  lastError: text("last_error"),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Migration 1915: how far the GitHub webhook reconciler has settled the
// App's failed deliveries, one row per App, deployment-wide.
export const githubWebhookReconciliations = pgTable("github_webhook_reconciliations", {
  appId: text("app_id").primaryKey(),
  nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull().defaultNow(),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  claimGeneration: bigint("claim_generation", { mode: "number" }).notNull().default(0),
  settledBefore: timestamp("settled_before", { withTimezone: true }),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  lastError: text("last_error"),
  // Migration 2011's scanned_through_at, scan_cursor, scan_top_at and
  // scan_failures (attempt ids rounded past 2^53) are still in the table but
  // unused since 2023, so they are not declared; a later release drops them.
  // Migration 2023: the scan position and how far back the first scan reads.
  redeliveryScanFrom: timestamp("redelivery_scan_from", { withTimezone: true }),
  redeliveryScannedThroughAt: timestamp("redelivery_scanned_through_at", { withTimezone: true }),
  redeliveryScanCursor: text("redelivery_scan_cursor"),
  redeliveryScanTopAt: timestamp("redelivery_scan_top_at", { withTimezone: true }),
  redeliveryScanFailures: integer("redelivery_scan_failures").notNull().default(0),
  redeliverySettledBefore: timestamp("redelivery_settled_before", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Migration 2011's github_webhook_delivery_states (attempt ids rounded past
// 2^53) is unused since 2023 and not declared. Readiness lets it be absent
// (RETIRING_FEATURE_TABLES), so a later release can drop it.

// Migration 2023: per delivery that failed or was redelivered, what the
// GitHub webhook reconciler has read of its attempts, with exact attempt
// ids, deployment-wide.
export const githubWebhookRedeliveryStates = pgTable(
  "github_webhook_redelivery_states",
  {
    appId: text("app_id").notNull(),
    guid: text("guid").notNull(),
    firstAt: timestamp("first_at", { withTimezone: true }).notNull(),
    // GitHub's attempt ids are past 2^53, where a JavaScript number rounds them.
    latestAttemptId: bigint("latest_attempt_id", { mode: "bigint" }).notNull(),
    latestAt: timestamp("latest_at", { withTimezone: true }).notNull(),
    latestStatus: integer("latest_status").notNull(),
    settled: boolean("settled").notNull().default(false),
    awaitingFirstAttempt: boolean("awaiting_first_attempt").notNull().default(false),
    redeliveries: integer("redeliveries").notNull().default(0),
    refusals: integer("refusals").notNull().default(0),
    lastRequestedAt: timestamp("last_requested_at", { withTimezone: true }),
    // Migration 2123: what GitHub's delivery list says the delivery was; null
    // when not known (rows from before, or a replica of the release before).
    event: text("event"),
    installationId: bigint("installation_id", { mode: "number" }),
    repositoryId: bigint("repository_id", { mode: "number" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      name: "github_webhook_redelivery_states_pkey",
      columns: [table.appId, table.guid],
    }),
    latest: index("github_webhook_redelivery_states_latest_idx").on(table.appId, table.latestAt),
  }),
);

// Migration 2112: verified GitHub App deliveries the API acknowledged before
// it recorded them, until it does (or, once given up, dead_at), deployment-
// wide. One row per X-GitHub-Delivery.
export const githubWebhookIntake = pgTable(
  "github_webhook_intake",
  {
    deliveryId: text("delivery_id").notNull().primaryKey(),
    installationId: bigint("installation_id", { mode: "number" }).notNull(),
    event: text("event").notNull(),
    body: bytea("body").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    deadAt: timestamp("dead_at", { withTimezone: true }),
  },
  (table) => ({
    turn: index("github_webhook_intake_turn_idx")
      .on(table.installationId, table.availableAt)
      .where(sql`dead_at IS NULL`),
    dead: index("github_webhook_intake_dead_idx")
      .on(table.deadAt)
      .where(sql`dead_at IS NOT NULL`),
  }),
);
