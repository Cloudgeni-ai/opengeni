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
import { managedAccounts } from "./accounts";
import { fileUploads, files } from "./files";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

/** Permanent generated-image correlation; canonical bytes stay in `files`. */
export const generatedImageArtifacts = pgTable(
  "generated_image_artifacts",
  {
    artifactId: uuid("artifact_id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),
    // Turn/attempt foreign keys are installed by the migration; those tables
    // are declared later in this monolithic schema module.
    turnId: uuid("turn_id"),
    attemptId: uuid("attempt_id"),
    uploadId: uuid("upload_id").references(() => fileUploads.id, {
      onDelete: "set null",
    }),
    settlementKey: text("settlement_key").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    sourceStrategy: text("source_strategy").$type<"native_hosted" | "provider_adapter">().notNull(),
    providerId: text("provider_id").notNull(),
    providerBindingHash: text("provider_binding_hash").notNull(),
    providerItemId: text("provider_item_id"),
    status: text("status").$type<"pending" | "ready">().notNull().default("pending"),
    mediaType: text("media_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    sandboxPath: text("sandbox_path").notNull(),
    readyAt: timestamp("ready_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    settlementKey: uniqueIndex("generated_image_artifacts_settlement_key_uq").on(
      table.workspaceId,
      table.settlementKey,
    ),
    sessionCreated: index("generated_image_artifacts_session_created_idx").on(
      table.workspaceId,
      table.sessionId,
      table.createdAt,
      table.artifactId,
    ),
    providerItem: uniqueIndex("generated_image_artifacts_provider_item_uq")
      .on(table.workspaceId, table.providerId, table.providerBindingHash, table.providerItemId)
      .where(sql`${table.providerItemId} is not null`),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
      name: "generated_image_artifacts_workspace_account_fk",
    }).onDelete("cascade"),
    workspaceFile: foreignKey({
      columns: [table.workspaceId, table.artifactId],
      foreignColumns: [files.workspaceId, files.id],
      name: "generated_image_artifacts_workspace_file_fk",
    }).onDelete("cascade"),
    sourceStrategyValid: check(
      "generated_image_artifacts_source_strategy_chk",
      sql`${table.sourceStrategy} in ('native_hosted', 'provider_adapter')`,
    ),
    sourceShapeValid: check(
      "generated_image_artifacts_source_shape_chk",
      sql`(${table.sourceStrategy} = 'native_hosted' and ${table.providerItemId} is not null)
        or (${table.sourceStrategy} = 'provider_adapter' and ${table.providerItemId} is null)`,
    ),
    statusValid: check(
      "generated_image_artifacts_status_chk",
      sql`${table.status} in ('pending', 'ready')`,
    ),
    readyShapeValid: check(
      "generated_image_artifacts_ready_shape_chk",
      sql`(${table.status} = 'ready') = (${table.readyAt} is not null)`,
    ),
    mediaTypeValid: check(
      "generated_image_artifacts_media_type_chk",
      sql`${table.mediaType} in ('image/png', 'image/jpeg', 'image/webp')`,
    ),
    sizeValid: check(
      "generated_image_artifacts_size_chk",
      sql`${table.sizeBytes} > 0 and ${table.sizeBytes} <= 67108864`,
    ),
    sha256Valid: check(
      "generated_image_artifacts_sha256_chk",
      sql`${table.sha256} ~ '^[0-9a-f]{64}$'`,
    ),
    bindingHashValid: check(
      "generated_image_artifacts_binding_hash_chk",
      sql`${table.providerBindingHash} ~ '^[0-9a-f]{64}$'`,
    ),
    identityBoundsValid: check(
      "generated_image_artifacts_identity_bounds_chk",
      sql`${table.settlementKey} ~ '^[0-9a-f]{64}$'
        and octet_length(${table.toolCallId}) between 1 and 512
        and octet_length(${table.providerId}) between 1 and 128
        and (${table.providerItemId} is null or octet_length(${table.providerItemId}) between 1 and 512)
        and (${table.lastError} is null or octet_length(${table.lastError}) <= 16384)`,
    ),
    dimensionsValid: check(
      "generated_image_artifacts_dimensions_chk",
      sql`${table.width} between 1 and 16384 and ${table.height} between 1 and 16384 and (${table.width}::bigint * ${table.height}::bigint) <= 67108864`,
    ),
    sandboxPathValid: check(
      "generated_image_artifacts_sandbox_path_chk",
      sql`${table.sandboxPath} ~ '^/workspace/generated-images/generated-image-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.(png|jpg|webp)$'`,
    ),
  }),
);

/** Paid non-native generation admission; prevents ambiguous automatic replay. */
export const imageGenerationOperations = pgTable(
  "image_generation_operations",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").references(() => sessions.id, {
      onDelete: "cascade",
    }),
    turnId: uuid("turn_id"),
    attemptId: uuid("attempt_id"),
    operationKey: text("operation_key").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    providerId: text("provider_id").notNull(),
    providerBindingHash: text("provider_binding_hash").notNull(),
    modelId: text("model_id").notNull(),
    requestDigest: text("request_digest").notNull(),
    expectedArtifactId: uuid("expected_artifact_id").notNull(),
    status: text("status")
      .$type<
        "prepared" | "provider_started" | "completed" | "outcome_unknown" | "retention_failed"
      >()
      .notNull()
      .default("prepared"),
    /** Opengeni-credit price frozen at admission; zero when credits do not fund it. */
    pricedCostMicros: bigint("priced_cost_micros", { mode: "number" }).notNull().default(0),
    /** A priced operation is debited exactly once, when its image is delivered. */
    creditState: text("credit_state")
      .$type<"not_applicable" | "pending" | "debited">()
      .notNull()
      .default("not_applicable"),
    /** The turn's canonical chat model whose plan and trial grants may pay. */
    creditUsageModelId: text("credit_usage_model_id"),
    providerStartedAt: timestamp("provider_started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    operationKey: uniqueIndex("image_generation_operations_operation_key_uq").on(
      table.workspaceId,
      table.operationKey,
    ),
    sessionCreated: index("image_generation_operations_session_created_idx").on(
      table.workspaceId,
      table.sessionId,
      table.createdAt,
      table.id,
    ),
    creditHold: index("image_generation_operations_credit_hold_idx")
      .on(table.workspaceId, table.providerStartedAt)
      .where(sql`${table.creditState} = 'pending' and ${table.status} = 'provider_started'`),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
      name: "image_generation_operations_workspace_account_fk",
    }).onDelete("cascade"),
    statusValid: check(
      "image_generation_operations_status_chk",
      sql`${table.status} in ('prepared', 'provider_started', 'completed', 'outcome_unknown', 'retention_failed')`,
    ),
    digestValid: check(
      "image_generation_operations_digest_chk",
      sql`${table.operationKey} ~ '^[0-9a-f]{64}$'
        and ${table.providerBindingHash} ~ '^[0-9a-f]{64}$'
        and ${table.requestDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    identityBoundsValid: check(
      "image_generation_operations_identity_bounds_chk",
      sql`octet_length(${table.toolCallId}) between 1 and 512
        and octet_length(${table.providerId}) between 1 and 128
        and octet_length(${table.modelId}) between 1 and 256
        and (${table.lastError} is null or octet_length(${table.lastError}) <= 16384)`,
    ),
    stateValid: check(
      "image_generation_operations_state_chk",
      sql`(${table.status} = 'prepared' and ${table.providerStartedAt} is null and ${table.completedAt} is null)
        or (${table.status} in ('provider_started', 'outcome_unknown', 'retention_failed') and ${table.providerStartedAt} is not null and ${table.completedAt} is null)
        or (${table.status} = 'completed' and ${table.providerStartedAt} is not null and ${table.completedAt} is not null)`,
    ),
    creditValid: check(
      "image_generation_operations_credit_chk",
      sql`(${table.pricedCostMicros} = 0 and ${table.creditState} = 'not_applicable'
          and ${table.creditUsageModelId} is null)
        or (${table.pricedCostMicros} between 1 and 1000000000
          and (${table.creditUsageModelId} is null
            or octet_length(${table.creditUsageModelId}) between 1 and 256)
          and ((${table.creditState} = 'pending' and ${table.status} <> 'completed')
            or (${table.creditState} = 'debited' and ${table.status} = 'completed')))`,
    ),
  }),
);

/** Workspace policy for provider-neutral video generation. Disabled by default. */
export const workspaceVideoGenerationPolicies = pgTable(
  "workspace_video_generation_policies",
  {
    workspaceId: uuid("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    revision: bigint("revision", { mode: "number" }).notNull().default(0),
    fundingSource: text("funding_source").notNull().default("workspace_gateway"),
    enabledModelIds: jsonb("enabled_model_ids").$type<string[]>().notNull().default([]),
    defaultModelId: text("default_model_id"),
    updatedBySubjectId: text("updated_by_subject_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "workspace_video_generation_policies_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    revisionValid: check(
      "workspace_video_generation_policies_revision_chk",
      sql`${table.revision} between 0 and 9007199254740991`,
    ),
    modelsValid: check(
      "workspace_video_generation_policies_models_chk",
      sql`jsonb_typeof(${table.enabledModelIds}) = 'array'
        and jsonb_array_length(${table.enabledModelIds}) <= 16
        and (${table.defaultModelId} is null or ${table.enabledModelIds} ? ${table.defaultModelId})`,
    ),
    fundingSourceValid: check(
      "workspace_video_generation_policies_funding_source_chk",
      sql`${table.fundingSource} in ('opengeni_credits', 'workspace_gateway', 'supergrok_subscription')`,
    ),
  }),
);

/** Exact pending/ready accounting for permanent generated-video files. */
export const workspaceVideoGenerationQuotas = pgTable(
  "workspace_video_generation_quotas",
  {
    workspaceId: uuid("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    reservedBytes: bigint("reserved_bytes", { mode: "number" }).notNull().default(0),
    readyBytes: bigint("ready_bytes", { mode: "number" }).notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "workspace_video_generation_quotas_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    nonnegative: check(
      "workspace_video_generation_quotas_nonnegative_chk",
      sql`${table.reservedBytes} >= 0 and ${table.readyBytes} >= 0`,
    ),
  }),
);

/**
 * Paid asynchronous provider operation. This aggregate owns recovery; the
 * originating session is nullable provenance and never owns its lifecycle.
 */
export const videoGenerationOperations = pgTable(
  "video_generation_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    privateFileOwnerSubjectId: text("private_file_owner_subject_id").default(
      sql`nullif(current_setting('opengeni.private_file_owner',true),'')`,
    ),
    sessionId: uuid("session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),
    turnId: uuid("turn_id"),
    attemptId: uuid("attempt_id"),
    toolCallId: text("tool_call_id").notNull(),
    admissionKey: text("admission_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    promptDigest: text("prompt_digest").notNull(),
    requestEncrypted: text("request_encrypted"),
    modelId: text("model_id").notNull(),
    sourceMode: text("source_mode").notNull(),
    capabilityRevision: text("capability_revision").notNull(),
    fundingSource: text("funding_source").notNull().default("workspace_gateway"),
    pricedCostMicros: bigint("priced_cost_micros", { mode: "number" }).notNull().default(0),
    creditState: text("credit_state").notNull().default("not_applicable"),
    connectionId: uuid("connection_id"),
    credentialVersion: integer("credential_version").notNull(),
    credentialEncrypted: text("credential_encrypted"),
    providerIdempotencyKey: text("provider_idempotency_key").notNull(),
    providerJobId: text("provider_job_id"),
    /** Exact provider start body, encrypted before the first network byte. */
    providerRequestEncrypted: text("provider_request_encrypted"),
    /** Bearer URLs inside the frozen body are unusable after this instant. */
    providerRequestExpiresAt: timestamp("provider_request_expires_at", {
      withTimezone: true,
    }),
    expectedArtifactId: uuid("expected_artifact_id").notNull(),
    expectedFileId: uuid("expected_file_id").notNull(),
    reservedBytes: bigint("reserved_bytes", { mode: "number" }).notNull(),
    quotaState: text("quota_state").notNull().default("reserved"),
    status: text("status").notNull().default("preparing"),
    admissionOutputState: text("admission_output_state").notNull().default("pending"),
    terminalUpdateState: text("terminal_update_state").notNull().default("ineligible"),
    terminalUpdateId: uuid("terminal_update_id"),
    reconcileRevision: bigint("reconcile_revision", { mode: "number" }).notNull().default(0),
    reconcileLeaseOwner: text("reconcile_lease_owner"),
    reconcileLeaseExpiresAt: timestamp("reconcile_lease_expires_at", {
      withTimezone: true,
    }),
    nextReconcileAt: timestamp("next_reconcile_at", { withTimezone: true }),
    providerRequestSentAt: timestamp("provider_request_sent_at", {
      withTimezone: true,
    }),
    providerStartedAt: timestamp("provider_started_at", { withTimezone: true }),
    recoveryDeadlineAt: timestamp("recovery_deadline_at", {
      withTimezone: true,
    }).notNull(),
    terminalAt: timestamp("terminal_at", { withTimezone: true }),
    privateDataEraseAfter: timestamp("private_data_erase_after", {
      withTimezone: true,
    }),
    boundedPublicReason: text("bounded_public_reason"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    admission: uniqueIndex("video_generation_operations_admission_uq").on(
      table.workspaceId,
      table.admissionKey,
    ),
    expectedArtifact: uniqueIndex("video_generation_operations_expected_artifact_uq").on(
      table.workspaceId,
      table.expectedArtifactId,
    ),
    expectedFile: uniqueIndex("video_generation_operations_expected_file_uq").on(
      table.workspaceId,
      table.expectedFileId,
    ),
    due: index("video_generation_operations_due_idx").on(
      table.status,
      table.nextReconcileAt,
      table.id,
    ),
    workspaceCreated: index("video_generation_operations_workspace_created_idx").on(
      table.workspaceId,
      table.createdAt,
      table.id,
    ),
    workspaceAccount: foreignKey({
      name: "video_generation_operations_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    hashesValid: check(
      "video_generation_operations_hashes_chk",
      sql`${table.admissionKey} ~ '^[0-9a-f]{64}$'
        and ${table.requestDigest} ~ '^[0-9a-f]{64}$'
        and ${table.promptDigest} ~ '^[0-9a-f]{64}$'
        and ${table.capabilityRevision} ~ '^[0-9a-f]{64}$'`,
    ),
    shapeValid: check(
      "video_generation_operations_shape_chk",
      sql`octet_length(${table.toolCallId}) between 1 and 512
        and octet_length(${table.modelId}) between 1 and 256
        and octet_length(${table.providerIdempotencyKey}) between 1 and 128
        and ${table.sourceMode} in ('text','first_frame','first_and_last_frames','image_reference','video_reference')
        and ${table.reservedBytes} > 0 and ${table.reservedBytes} <= 536870912
        and (${table.boundedPublicReason} is null or octet_length(${table.boundedPublicReason}) <= 4000)
        and (${table.lastError} is null or octet_length(${table.lastError}) <= 16384)`,
    ),
    stateValid: check(
      "video_generation_operations_state_chk",
      sql`${table.status} in ('preparing','prepared','accepted','submission_uncertain','provider_started','retaining','completed','provider_failed','cancelled_before_submit','outcome_unknown','retention_failed')
        and ${table.admissionOutputState} in ('pending','recorded')
        and ${table.terminalUpdateState} in ('ineligible','pending','leased','delivered','suppressed')
        and ${table.quotaState} in ('reserved','ready','released')
        and ((${table.terminalAt} is not null) = (${table.status} in ('completed','provider_failed','cancelled_before_submit','outcome_unknown','retention_failed')))
        and (${table.status} <> 'submission_uncertain' or (${table.providerRequestEncrypted} is not null and ${table.providerRequestExpiresAt} is not null))
        and (${table.providerRequestEncrypted} is null or ${table.status} = 'submission_uncertain')
        and (${table.status} not in ('provider_started','retaining','completed','retention_failed') or ${table.providerJobId} is not null)
        and (${table.providerJobId} is null or ${table.status} in ('provider_started','retaining','completed','provider_failed','retention_failed'))`,
    ),
    fundingStateValid: check(
      "video_generation_operations_funding_state_chk",
      sql`(${table.fundingSource} = 'workspace_gateway'
          and ${table.connectionId} is not null
          and ${table.pricedCostMicros} = 0
          and ${table.creditState} = 'not_applicable')
        or (${table.fundingSource} = 'opengeni_credits'
          and ${table.connectionId} is null
          and ((${table.pricedCostMicros} = 0 and ${table.creditState} = 'not_applicable')
            or (${table.pricedCostMicros} > 0
              and ((${table.status} in ('provider_failed','cancelled_before_submit','outcome_unknown','retention_failed')
                    and ${table.creditState} = 'refunded')
                or (${table.status} not in ('provider_failed','cancelled_before_submit','outcome_unknown','retention_failed')
                    and ${table.creditState} = 'debited'))))
        or (${table.fundingSource} = 'supergrok_subscription'
          and ${table.connectionId} is null
          and ${table.pricedCostMicros} = 0
          and ${table.creditState} = 'not_applicable'))`,
    ),
    fundingValuesValid: check(
      "video_generation_operations_funding_values_chk",
      sql`${table.fundingSource} in ('opengeni_credits','workspace_gateway','supergrok_subscription')
        and ${table.pricedCostMicros} between 0 and 1000000000
        and ${table.creditState} in ('not_applicable','debited','refunded')`,
    ),
  }),
);

/** Immutable operation reference snapshots; provider-facing URLs never persist here. */
export const videoGenerationReferences = pgTable(
  "video_generation_references",
  {
    operationId: uuid("operation_id")
      .notNull()
      .references(() => videoGenerationOperations.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    role: text("role").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    stagingObjectKey: text("staging_object_key"),
    grantExpiresAt: timestamp("grant_expires_at", { withTimezone: true }),
    cleanupAfter: timestamp("cleanup_after", { withTimezone: true }),
    cleanedAt: timestamp("cleaned_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      name: "video_generation_references_pk",
      columns: [table.operationId, table.ordinal],
    }),
    workspaceAccount: foreignKey({
      name: "video_generation_references_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    hashValid: check(
      "video_generation_references_hash_chk",
      sql`${table.sha256} ~ '^[0-9a-f]{64}$'`,
    ),
    boundsValid: check(
      "video_generation_references_bounds_chk",
      sql`${table.ordinal} between 0 and 1
        and ${table.role} in ('first_frame','last_frame','image_reference','video_reference')
        and octet_length(${table.contentType}) between 3 and 128
        and ${table.sizeBytes} > 0 and ${table.sizeBytes} <= 209715200`,
    ),
  }),
);

/** Permanent generated-video product; canonical bytes remain a separate File. */
export const generatedVideoArtifacts = pgTable(
  "generated_video_artifacts",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    primaryFileId: uuid("primary_file_id")
      .notNull()
      .references(() => files.id, { onDelete: "restrict" }),
    operationId: uuid("operation_id")
      .notNull()
      .references(() => videoGenerationOperations.id, { onDelete: "restrict" }),
    sessionId: uuid("session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),
    turnId: uuid("turn_id"),
    attemptId: uuid("attempt_id"),
    modelId: text("model_id").notNull(),
    sourceMode: text("source_mode").notNull(),
    promptDigest: text("prompt_digest").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    durationMillis: integer("duration_millis").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    fpsMilli: integer("fps_milli").notNull(),
    videoCodec: text("video_codec").notNull(),
    audioCodec: text("audio_codec"),
    hasAudio: boolean("has_audio").notNull(),
    sandboxFilename: text("sandbox_filename").notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    readyAt: timestamp("ready_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceFile: uniqueIndex("generated_video_artifacts_workspace_file_uq").on(
      table.workspaceId,
      table.primaryFileId,
    ),
    workspaceOperation: uniqueIndex("generated_video_artifacts_workspace_operation_uq").on(
      table.workspaceId,
      table.operationId,
    ),
    sessionCreated: index("generated_video_artifacts_session_created_idx").on(
      table.workspaceId,
      table.sessionId,
      table.createdAt,
      table.id,
    ),
    workspaceAccount: foreignKey({
      name: "generated_video_artifacts_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceFileScope: foreignKey({
      name: "generated_video_artifacts_workspace_file_scope_fk",
      columns: [table.accountId, table.workspaceId, table.primaryFileId],
      foreignColumns: [files.accountId, files.workspaceId, files.id],
    }).onDelete("restrict"),
    valuesValid: check(
      "generated_video_artifacts_values_chk",
      sql`${table.contentType} = 'video/mp4'
        and ${table.sizeBytes} > 0 and ${table.sizeBytes} <= 536870912
        and ${table.sha256} ~ '^[0-9a-f]{64}$'
        and ${table.promptDigest} ~ '^[0-9a-f]{64}$'
        and ${table.durationMillis} between 1 and 120000
        and ${table.width} between 1 and 8192
        and ${table.height} between 1 and 8192
        and ${table.fpsMilli} between 1 and 120000
        and ${table.videoCodec} = 'h264'
        and ((${table.hasAudio} and ${table.audioCodec} = 'aac') or (not ${table.hasAudio} and ${table.audioCodec} is null))
        and ${table.sandboxFilename} = 'generated-video-' || ${table.id}::text || '.mp4'`,
    ),
  }),
);

/** Exact pending/ready byte accounting for retained computer screenshots. */
export const workspaceScreenshotQuotas = pgTable(
  "workspace_screenshot_quotas",
  {
    workspaceId: uuid("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    reservedBytes: bigint("reserved_bytes", { mode: "number" }).notNull().default(0),
    readyBytes: bigint("ready_bytes", { mode: "number" }).notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
      name: "workspace_screenshot_quotas_workspace_account_fk",
    }).onDelete("cascade"),
    nonnegative: check(
      "workspace_screenshot_quotas_nonnegative_chk",
      sql`${table.reservedBytes} >= 0 and ${table.readyBytes} >= 0`,
    ),
  }),
);

/** Provider-neutral screenshot lifecycle; canonical bytes stay in `files` storage. */
export const retainedScreenshotArtifacts = pgTable(
  "retained_screenshot_artifacts",
  {
    // The composite file FK is RESTRICT in migration 0176: only the retained
    // screenshot lifecycle may remove its backing file after provider cleanup.
    artifactId: uuid("artifact_id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    privateFileOwnerSubjectId: text("private_file_owner_subject_id").default(
      sql`nullif(current_setting('opengeni.private_file_owner',true),'')`,
    ),
    sessionId: uuid("session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),
    // Turn/attempt foreign keys are installed by migrations 0140/0176.
    // Those tables are declared later in this monolithic schema module, so
    // referencing them here would create an eager initialization cycle.
    turnId: uuid("turn_id"),
    attemptId: uuid("attempt_id"),
    settlementKey: text("settlement_key").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    toolOutputId: text("tool_output_id").notNull(),
    status: text("status")
      .$type<
        | "pending"
        | "reconciling"
        | "ready"
        | "cleanup_queued"
        | "cleanup_pending"
        | "failed"
        | "expired"
        | "deleted"
      >()
      .notNull()
      .default("pending"),
    quotaState: text("quota_state")
      .$type<"reserved" | "ready" | "released">()
      .notNull()
      .default("reserved"),
    mediaType: text("media_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    // Migration 2057: null for audio (recording excerpts).
    width: integer("width"),
    height: integer("height"),
    // Migration 2057: a recording excerpt's is the workspace's audio
    // retention from when it was cut, or null to keep it with its chat until
    // the chat is deleted; the reaper may only expire it earlier. Screenshots
    // keep a fixed expiry.
    retentionExpiresAt: timestamp("retention_expires_at", {
      withTimezone: true,
    }),
    readyAt: timestamp("ready_at", { withTimezone: true }),
    cleanupReason: text("cleanup_reason"),
    lastError: text("last_error"),
    maintenanceClaimId: uuid("maintenance_claim_id"),
    maintenanceClaimedAt: timestamp("maintenance_claimed_at", {
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    settlementKey: uniqueIndex("retained_screenshot_artifacts_settlement_key_uq").on(
      table.settlementKey,
    ),
    sessionCreated: index("retained_screenshot_artifacts_session_created_idx").on(
      table.workspaceId,
      table.sessionId,
      table.createdAt,
      table.artifactId,
    ),
    // Followed when a chat is deleted (2191-2201).
    attemptLink: index("retained_screenshot_artifacts_attempt_fk_idx")
      .on(table.attemptId)
      .where(sql`${table.attemptId} is not null`),
    readyExpiry: index("retained_screenshot_artifacts_ready_expiry_idx")
      .on(table.retentionExpiresAt, table.artifactId)
      .where(sql`${table.status} = 'ready'`),
    // Migration 2166: the order in which images leave a full workspace.
    workspaceLeaving: index("retained_screenshot_artifacts_workspace_leaving_idx")
      .on(
        table.workspaceId,
        sql`(coalesce(${table.retentionExpiresAt}, (coalesce(${table.readyAt}, ${table.createdAt}) at time zone 'UTC' + interval '30 days') at time zone 'UTC'))`,
        table.artifactId,
      )
      .where(sql`${table.status} = 'ready'`),
    pendingReconcile: index("retained_screenshot_artifacts_pending_reconcile_idx")
      .on(table.updatedAt, table.artifactId)
      .where(
        sql`${table.status} in ('pending', 'reconciling', 'cleanup_queued', 'cleanup_pending')`,
      ),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
      name: "retained_screenshot_artifacts_workspace_account_fk",
    }).onDelete("cascade"),
    workspaceFile: foreignKey({
      columns: [table.workspaceId, table.artifactId],
      foreignColumns: [files.workspaceId, files.id],
      name: "retained_screenshot_artifacts_workspace_file_fk",
    }).onDelete("restrict"),
    statusValid: check(
      "retained_screenshot_artifacts_status_chk",
      sql`${table.status} in ('pending', 'reconciling', 'ready', 'cleanup_queued', 'cleanup_pending', 'failed', 'expired', 'deleted')`,
    ),
    quotaStateValid: check(
      "retained_screenshot_artifacts_quota_state_chk",
      sql`${table.quotaState} in ('reserved', 'ready', 'released')`,
    ),
    statusQuotaValid: check(
      "retained_screenshot_artifacts_status_quota_chk",
      sql`(${table.status} in ('pending', 'reconciling') and ${table.quotaState} = 'reserved')
        or (${table.status} = 'ready' and ${table.quotaState} = 'ready')
        or (${table.status} in ('cleanup_queued', 'cleanup_pending') and ${table.quotaState} in ('reserved', 'ready'))
        or (${table.status} in ('failed', 'expired', 'deleted') and ${table.quotaState} = 'released')`,
    ),
    claimShapeValid: check(
      "retained_screenshot_artifacts_claim_shape_chk",
      sql`(${table.status} in ('reconciling', 'cleanup_pending')
          and ${table.maintenanceClaimId} is not null
          and ${table.maintenanceClaimedAt} is not null)
        or (${table.status} not in ('reconciling', 'cleanup_pending')
          and ${table.maintenanceClaimId} is null
          and ${table.maintenanceClaimedAt} is null)`,
    ),
    dimensionsValid: check(
      "retained_screenshot_artifacts_dimensions_chk",
      sql`(${table.mediaType} like 'image/%' and ${table.width} between 1 and 16384 and ${table.height} between 1 and 16384 and (${table.width}::bigint * ${table.height}::bigint) <= 67108864) or (${table.mediaType} like 'audio/%' and ${table.width} is null and ${table.height} is null)`,
    ),
    mediaTypeValid: check(
      "retained_screenshot_artifacts_media_type_v3_chk",
      sql`${table.mediaType} in ('image/png', 'image/jpeg', 'image/webp', 'audio/mpeg', 'audio/wav')`,
    ),
  }),
);
