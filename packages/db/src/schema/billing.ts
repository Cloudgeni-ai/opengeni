import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { opengeniPrivateSchema } from "./columns";
import { workspaces } from "./workspaces";

/**
 * The maximum priced cost of a stateless Opengeni-credit model call that is
 * still in its provider request, reserved at admission and deleted when the
 * call settles or fails. An expired hold (its process stopped mid-call) no
 * longer counts.
 */
export const modelCallCreditHolds = pgTable(
  "model_call_credit_holds",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    /** The call's server-generated request id. */
    requestId: uuid("request_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    amountMicros: bigint("amount_micros", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`statement_timestamp()`),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.accountId, table.requestId] }),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
      name: "model_call_credit_holds_workspace_account_fk",
    }).onDelete("cascade"),
    amountValid: check("model_call_credit_holds_amount_chk", sql`${table.amountMicros} > 0`),
    expiryValid: check(
      "model_call_credit_holds_expiry_chk",
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
  }),
);

export const creditLedgerEntries = pgTable(
  "credit_ledger_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, {
      onDelete: "set null",
    }),
    type: text("type").notNull(),
    amountMicros: bigint("amount_micros", { mode: "number" }).notNull(),
    /** Null preserves the unrestricted terms of legacy credits. */
    eligibleModelIds: text("eligible_model_ids").array(),
    currency: text("currency").notNull().default("usd"),
    sourceType: text("source_type"),
    sourceId: text("source_id"),
    // Immutable execution-origin attribution, not an allocated platform charge.
    siteId: uuid("site_id"),
    // Funding origin of a usage debit (`BillingOrigin`). API debits never
    // count against the monthly plan allowance (plan_period_usage). Null is
    // legacy or non-usage and treated as app.
    usageOrigin: text("usage_origin"),
    // Root origin of the work a debit paid for (`BillingCreditSpendSource`)
    // and whether a child session spent it. Stamped by the database on insert
    // (migration 1881), immutable; null on credits and unclassified rows.
    spendSource: text("spend_source"),
    spendWorker: boolean("spend_worker"),
    idempotencyKey: text("idempotency_key").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    idempotency: uniqueIndex("credit_ledger_entries_idempotency_idx").on(table.idempotencyKey),
    idAccount: uniqueIndex("credit_ledger_entries_id_account_idx").on(table.id, table.accountId),
    scopedGrants: index("credit_ledger_scoped_grants_idx")
      .on(table.accountId, table.createdAt, table.id)
      .where(sql`${table.eligibleModelIds} is not null`),
    // Rows that can carry a paid-credit receipt (credit-balances.ts reads
    // paid credit and own-key fee debt from these alone).
    receiptRows: index("credit_ledger_receipt_rows_idx")
      .on(table.accountId, table.createdAt)
      .where(
        sql`${table.amountMicros} > 0 or ${table.type} in ('credit_refund', 'credit_dispute_hold', 'byok_platform_fee')`,
      ),
    scopeValid: check(
      "credit_ledger_scope_valid",
      sql`${table.eligibleModelIds} is null or (
      ${table.type} = 'grant' and ${table.amountMicros} > 0
      and cardinality(${table.eligibleModelIds}) between 1 and 40
      and array_position(${table.eligibleModelIds}, null) is null
      and array_position(${table.eligibleModelIds}, '') is null
    )`,
    ),
    modelDebitPeriod: index("credit_ledger_entries_model_debit_period_idx")
      .on(table.accountId, table.occurredAt, table.workspaceId)
      .where(
        sql`${table.type}='model_usage_debit' and ${table.sourceType}='model_response' and ${table.amountMicros}<0`,
      ),
    modelDebitSource: index("credit_ledger_entries_model_debit_source_idx")
      .on(table.accountId, table.sourceId)
      .where(
        sql`${table.type}='model_usage_debit' and ${table.sourceType}='model_response' and ${table.amountMicros}<0`,
      ),
    // One workspace's model debits in time order (or the account's debits
    // without one), so the charge rollup backfill finds a scope's next range
    // by index probes, however few its debits in a busy account (1976).
    modelDebitWorkspace: index("credit_ledger_entries_model_debit_workspace_idx")
      .on(table.accountId, table.workspaceId, table.occurredAt)
      .where(
        sql`${table.type}='model_usage_debit' and ${table.sourceType}='model_response' and ${table.amountMicros}<0`,
      ),
    accountCreated: index("credit_ledger_entries_account_created_idx").on(
      table.accountId,
      table.createdAt,
    ),
    unclassifiedSpend: index("credit_ledger_unclassified_spend_idx")
      .on(table.accountId, table.workspaceId, table.id)
      .where(sql`${table.spendSource} is null and ${table.amountMicros} < 0`),
    spendSourceValid: check(
      "credit_ledger_spend_source_check",
      sql`${table.spendSource} is null or ${table.spendSource} in ('interactive', 'schedule', 'app', 'other')`,
    ),
  }),
);

export const subscriptionPlanCatalogRevisions = opengeniPrivateSchema.table(
  "subscription_plan_catalog_revisions",
  {
    revision: bigint("revision", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    catalog: jsonb("catalog")
      .$type<import("@opengeni/contracts").SubscriptionPlanCatalog>()
      .notNull(),
    operator: text("operator").notNull(),
    reason: text("reason").notNull(),
    databaseRole: text("database_role")
      .notNull()
      .default(sql`session_user`),
    changedAt: timestamp("changed_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
);

export const billingSubscriptionOperations = pgTable(
  "billing_subscription_operations",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    operationKey: uuid("operation_key").notNull(),
    kind: text("kind").notNull(),
    request: jsonb("request").$type<Record<string, unknown>>().notNull(),
    intent: jsonb("intent").$type<Record<string, unknown>>().notNull(),
    result: jsonb("result").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.accountId, table.operationKey] }),
    pending: uniqueIndex("billing_subscription_operations_pending_idx")
      .on(table.accountId)
      .where(sql`${table.completedAt} is null`),
  }),
);

export const billingAutoTopUpSettings = pgTable("billing_auto_top_up_settings", {
  accountId: uuid("account_id")
    .primaryKey()
    .references(() => managedAccounts.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  thresholdMicros: bigint("threshold_micros", { mode: "number" }).notNull().default(10000000),
  amountMicros: bigint("amount_micros", { mode: "number" }).notNull().default(25000000),
  monthlyCapMicros: bigint("monthly_cap_micros", { mode: "number" }).notNull().default(100000000),
  consentSubject: text("consent_subject"),
  consentVersion: text("consent_version"),
  consentAt: timestamp("consent_at", { withTimezone: true }),
  provider: text("provider"),
  customerId: text("customer_id"),
  paymentMethodId: text("payment_method_id"),
  paymentMethodBrand: text("payment_method_brand"),
  paymentMethodLast4: text("payment_method_last4"),
  setupKey: uuid("setup_key"),
  setupSubject: text("setup_subject"),
  failureReason: text("failure_reason"),
  capRequiredMicros: bigint("cap_required_micros", { mode: "number" }),
  revision: uuid("revision").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .default(sql`clock_timestamp()`),
});

export const billingAutoTopUpMutations = pgTable(
  "billing_auto_top_up_mutations",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    operationKey: uuid("operation_key").notNull(),
    actorSubject: text("actor_subject").notNull(),
    request: jsonb("request").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => ({ pk: primaryKey({ columns: [table.accountId, table.operationKey] }) }),
);

export const billingAutoTopUpOperations = pgTable(
  "billing_auto_top_up_operations",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    operationKey: uuid("operation_key").notNull(),
    state: text("state").notNull().default("pending"),
    reservationMonth: date("reservation_month").notNull(),
    creditMicros: bigint("credit_micros", { mode: "number" }).notNull(),
    chargeMicros: bigint("charge_micros", { mode: "number" }).notNull(),
    intent: jsonb("intent").$type<import("../billing-auto-top-up").AutoTopUpIntent>().notNull(),
    paymentIntentId: text("payment_intent_id").unique(),
    confirmationStartedAt: timestamp("confirmation_started_at", { withTimezone: true }),
    chargedAt: timestamp("charged_at", { withTimezone: true }),
    failureReason: text("failure_reason"),
    notificationDeliveredAt: timestamp("notification_delivered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.accountId, table.operationKey] }),
    pending: uniqueIndex("billing_auto_top_up_one_pending")
      .on(table.accountId)
      .where(sql`${table.state} = 'pending'`),
    month: index("billing_auto_top_up_month").on(table.accountId, table.reservationMonth),
    undelivered: index("billing_auto_top_up_undelivered")
      .on(table.accountId)
      .where(sql`${table.state} <> 'pending' and ${table.notificationDeliveredAt} is null`),
  }),
);

export const organizationPlans = pgTable("organization_plans", {
  accountId: uuid("account_id")
    .primaryKey()
    .references(() => managedAccounts.id, { onDelete: "cascade" }),
  planKey: text("plan_key").notNull(),
  status: text("status").notNull(),
  stripeSubscriptionId: text("stripe_subscription_id").unique(),
  currentPeriodStart: timestamp("current_period_start", { withTimezone: true }),
  currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
  cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .default(sql`clock_timestamp()`),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .default(sql`clock_timestamp()`),
});

export const planCreditPeriods = pgTable(
  "plan_credit_periods",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    planKey: text("plan_key").notNull(),
    catalogRevision: bigint("catalog_revision", { mode: "number" })
      .notNull()
      .references(() => subscriptionPlanCatalogRevisions.revision),
    stripeSubscriptionId: text("stripe_subscription_id"),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    grantedMicros: bigint("granted_micros", { mode: "number" }).notNull(),
    openingDebtMicros: bigint("opening_debt_micros", { mode: "number" }).notNull(),
    grantEntryId: uuid("grant_entry_id").notNull().unique(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    grantedAt: timestamp("granted_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    expiredAt: timestamp("expired_at", { withTimezone: true }),
    expiryEntryId: uuid("expiry_entry_id").unique(),
    usageAtExpiryMicros: bigint("usage_at_expiry_micros", { mode: "number" }),
  },
  (table) => ({
    openingDebt: check(
      "plan_credit_periods_opening_debt_check",
      sql`${table.openingDebtMicros} between 0 and ${table.grantedMicros}`,
    ),
    grant: foreignKey({
      columns: [table.grantEntryId, table.accountId],
      foreignColumns: [creditLedgerEntries.id, creditLedgerEntries.accountId],
    }),
    expiry: foreignKey({
      columns: [table.expiryEntryId, table.accountId],
      foreignColumns: [creditLedgerEntries.id, creditLedgerEntries.accountId],
    }),
    open: uniqueIndex("plan_credit_periods_open_idx")
      .on(table.accountId)
      .where(sql`${table.expiredAt} is null`),
    due: index("plan_credit_periods_due_idx")
      .on(table.periodEnd, table.accountId)
      .where(sql`${table.expiredAt} is null`),
  }),
);

/** One debit can consume several grants; the remainder is paid by general credits. */
export const creditDebitAllocations = pgTable(
  "credit_debit_allocations",
  {
    accountId: uuid("account_id").notNull(),
    debitEntryId: uuid("debit_entry_id").notNull(),
    grantEntryId: uuid("grant_entry_id").notNull(),
    amountMicros: bigint("amount_micros", { mode: "number" }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.debitEntryId, table.grantEntryId] }),
    debit: foreignKey({
      columns: [table.debitEntryId, table.accountId],
      foreignColumns: [creditLedgerEntries.id, creditLedgerEntries.accountId],
    }).onDelete("cascade"),
    grant: foreignKey({
      columns: [table.grantEntryId, table.accountId],
      foreignColumns: [creditLedgerEntries.id, creditLedgerEntries.accountId],
    }).onDelete("cascade"),
    grantIndex: index("credit_debit_allocations_grant_idx").on(table.accountId, table.grantEntryId),
    positive: check("credit_debit_allocations_positive", sql`${table.amountMicros} > 0`),
  }),
);

/** Content-free immutable accepted billing facts; no runtime table privileges. */
export const usageAllowanceAttributionReceipts = opengeniPrivateSchema.table(
  "usage_allowance_attribution_receipts",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sourceKind: text("source_kind")
      .$type<"turn" | "schedule" | "knowledge_query" | "voice_transcription" | "voice_realtime">()
      .notNull(),
    sourceId: text("source_id").notNull(),
    sessionId: uuid("session_id"),
    attribution: jsonb("attribution")
      .$type<import("../credit-debit-attribution").CreditDebitAttribution>()
      .notNull(),
    quantity: bigint("quantity", { mode: "number" }),
    idempotencyKey: text("idempotency_key"),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.accountId, table.workspaceId, table.sourceKind, table.sourceId],
    }),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);

/** EXECUTE-only lifecycle/counter storage; migration 0547 owns FORCE-RLS policy. */
export const workspaceAllowanceClearReceipts = opengeniPrivateSchema.table(
  "workspace_allowance_clear_receipts",
  {
    workspaceId: uuid("workspace_id").notNull(),
    accountId: uuid("account_id").notNull(),
    operationId: text("operation_id").notNull(),
    request: jsonb("request").$type<Record<string, unknown>>().notNull(),
    result: jsonb("result").$type<{ version: number }>().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.workspaceId, table.operationId] }),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);

export const workspaceUsageAllowances = opengeniPrivateSchema.table(
  "workspace_usage_allowances",
  {
    workspaceId: uuid("workspace_id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    config: jsonb("config").$type<import("../usage-allowances").WorkspaceAllowanceConfig>(),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    actorSubjectId: text("actor_subject_id").notNull(),
    actorType: text("actor_type").notNull(),
    activePeriodKey: text("active_period_key"),
    activeStartAt: timestamp("active_start_at", { withTimezone: true }),
    activeEndAt: timestamp("active_end_at", { withTimezone: true }),
    maintenanceNextAt: timestamp("maintenance_next_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    maintenanceCursor: text("maintenance_cursor"),
    maintenanceError: text("maintenance_error"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    maintenanceDue: index("workspace_usage_allowances_maintenance_due")
      .on(table.maintenanceNextAt, table.workspaceId)
      .where(sql`${table.config} is not null`),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);

export const workspaceMemberAllowances = opengeniPrivateSchema.table(
  "workspace_member_allowances",
  {
    workspaceId: uuid("workspace_id").notNull(),
    accountId: uuid("account_id").notNull(),
    subjectId: text("subject_id").notNull(),
    rule: jsonb("rule").$type<import("../usage-allowances").MemberAllowanceRule>(),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    actorSubjectId: text("actor_subject_id").notNull(),
    actorType: text("actor_type").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.workspaceId, table.subjectId] }),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);

export const workspaceAllowanceGrants = opengeniPrivateSchema.table(
  "workspace_allowance_grants",
  {
    workspaceId: uuid("workspace_id").notNull(),
    accountId: uuid("account_id").notNull(),
    operationId: text("operation_id").notNull(),
    credits: bigint("credits", { mode: "number" }).notNull(),
    remaining: bigint("remaining", { mode: "number" }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    actorSubjectId: text("actor_subject_id").notNull(),
    actorType: text("actor_type").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.workspaceId, table.operationId] }),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    fefo: index("workspace_allowance_grants_fefo")
      .on(table.workspaceId, table.expiresAt, table.createdAt, table.operationId)
      .where(sql`${table.remaining} > 0`),
  }),
);

export const workspaceAllowanceCounters = opengeniPrivateSchema.table(
  "workspace_allowance_counters",
  {
    workspaceId: uuid("workspace_id").notNull(),
    accountId: uuid("account_id").notNull(),
    periodKey: text("period_key").notNull(),
    subjectId: text("subject_id").notNull().default(""),
    used: bigint("used", { mode: "number" }).notNull().default(0),
    includedUsed: bigint("included_used", { mode: "number" }).notNull().default(0),
    grantsUsed: bigint("grants_used", { mode: "number" }).notNull().default(0),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.workspaceId, table.periodKey, table.subjectId] }),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);

export const workspaceAllowanceNotifications = opengeniPrivateSchema.table(
  "workspace_allowance_notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    accountId: uuid("account_id").notNull(),
    periodKey: text("period_key").notNull(),
    subjectId: text("subject_id").notNull(),
    threshold: numeric("threshold").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    crossing: uniqueIndex("workspace_allowance_notifications_crossing").on(
      table.workspaceId,
      table.periodKey,
      table.subjectId,
      table.threshold,
    ),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);

export const workspaceAllowancePeriods = opengeniPrivateSchema.table(
  "workspace_allowance_periods",
  {
    workspaceId: uuid("workspace_id").notNull(),
    accountId: uuid("account_id").notNull(),
    periodKey: text("period_key").notNull(),
    config: jsonb("config").$type<import("../usage-allowances").WorkspaceAllowanceConfig>(),
    startAt: timestamp("start_at", { withTimezone: true }),
    endAt: timestamp("end_at", { withTimezone: true }),
    grantsRemaining: bigint("grants_remaining", { mode: "number" }).notNull().default(0),
    grantsSnapshot: jsonb("grants_snapshot").$type<unknown[]>().notNull().default([]),
    memberRules: jsonb("member_rules").$type<Record<string, unknown>>().notNull().default({}),
    memberCount: integer("member_count").notNull().default(0),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.workspaceId, table.periodKey] }),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);

export const workspaceVideoAllowanceAllocations = opengeniPrivateSchema.table(
  "workspace_video_allowance_allocations",
  {
    ledgerId: uuid("ledger_id")
      .primaryKey()
      .references(() => creditLedgerEntries.id, { onDelete: "cascade" }),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    operationId: uuid("operation_id").notNull(),
    periodKey: text("period_key").notNull(),
    humanSubjectId: text("human_subject_id"),
    amount: bigint("amount", { mode: "number" }).notNull(),
    includedUsed: bigint("included_used", { mode: "number" }).notNull(),
    grantsUsed: bigint("grants_used", { mode: "number" }).notNull(),
    grantAllocations: jsonb("grant_allocations")
      .$type<Array<{ operationId: string; credits: number }>>()
      .notNull(),
    reversedByLedgerId: uuid("reversed_by_ledger_id").references(() => creditLedgerEntries.id),
  },
  (table) => ({
    operation: uniqueIndex("workspace_video_allowance_allocations_operation_idx").on(
      table.accountId,
      table.workspaceId,
      table.operationId,
    ),
    refund: uniqueIndex("workspace_video_allowance_allocations_refund_idx")
      .on(table.reversedByLedgerId)
      .where(sql`${table.reversedByLedgerId} is not null`),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);

export const billingCustomers = pgTable(
  "billing_customers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    provider: text("provider").notNull().default("stripe"),
    providerCustomerId: text("provider_customer_id").notNull(),
    email: text("email"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    accountProvider: uniqueIndex("billing_customers_account_provider_idx").on(
      table.accountId,
      table.provider,
    ),
    providerCustomer: uniqueIndex("billing_customers_provider_customer_idx").on(
      table.provider,
      table.providerCustomerId,
    ),
  }),
);

export const stripeWebhookEvents = pgTable("stripe_webhook_events", {
  id: text("id").primaryKey(),
  type: text("type").notNull(),
  livemode: text("livemode").notNull().default("false"),
  payload: jsonb("payload").$type<unknown>().notNull(),
  processedAt: timestamp("processed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Promotion eligibility is separate from account access and paid funding. */
export const promotionDecisions = pgTable("promotion_decisions", {
  accountId: uuid("account_id").primaryKey(),
  decision: text("decision").notNull(),
  revision: bigint("revision", { mode: "number" }).notNull(),
  actor: text("actor").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const promotionEnforcement = pgTable("promotion_enforcement", {
  singleton: boolean("singleton").primaryKey().default(true),
  enabled: boolean("enabled").notNull().default(false),
});
