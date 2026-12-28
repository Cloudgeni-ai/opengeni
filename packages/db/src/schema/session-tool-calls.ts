import type {
  AttemptToolCatalog,
  AttemptToolResult,
  ModelContextSnapshot,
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
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { losslessCodecVersion } from "../lossless-columns";
import { bytea } from "./columns";
import { connectorActionRequests } from "./connector-actions";
import { sessionTurnAttempts } from "./session-turns";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

// First-class ownership for one accepted execution attempt. A workflow may
// preallocate id, but this row is inserted only by the activity transaction
// that actually claims the logical turn and registers its exact dispatch.
// Protected EXECUTE-only ledger. SQL owns live-attempt/principal derivation,
// immutable settlement, bounds, RLS and source ownership constraints.
export const mcpOperations = pgTable(
  "mcp_operations",
  {
    operationId: uuid("operation_id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    sourceTurnId: uuid("source_turn_id").notNull(),
    sourceAttemptId: uuid("source_attempt_id").notNull(),
    sourceExecutionGeneration: integer("source_execution_generation").notNull(),
    sourceCallId: text("source_call_id"),
    principalKind: text("principal_kind").notNull(),
    principalId: text("principal_id").notNull(),
    principalMembershipId: uuid("principal_membership_id"),
    principalMembershipRevision: bigint("principal_membership_revision", { mode: "number" }),
    serverId: text("server_id").notNull(),
    originalTool: text("original_tool").notNull(),
    observerTool: text("observer_tool").notNull(),
    argumentDigest: text("argument_digest").notNull(),
    destinationDigest: text("destination_digest").notNull(),
    authorityDigest: text("authority_digest").notNull(),
    originalOutcome: text("original_outcome").notNull().default("captured"),
    originalResult: jsonb("original_result"),
    originalResultCodecVersion: integer("original_result_codec_version"),
    observationResult: jsonb("observation_result"),
    observationResultCodecVersion: integer("observation_result_codec_version"),
    receiptRevision: text("receipt_revision"),
    receiptDigest: text("receipt_digest"),
    observationClaimId: uuid("observation_claim_id"),
    observationClaimAttemptId: uuid("observation_claim_attempt_id"),
    observationClaimExpiresAt: timestamp("observation_claim_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    observedAt: timestamp("observed_at", { withTimezone: true }),
  },
  (table) => ({
    source: index("mcp_operations_source_idx").on(
      table.workspaceId,
      table.sessionId,
      table.sourceTurnId,
      table.sourceCallId,
    ),
  }),
);

// Immutable executable tool universe admitted to one exact attempt. Model MCP
// and sandbox Codemode use the same digest and opaque identities from this row.
export const sessionAttemptToolCatalogs = pgTable(
  "session_attempt_tool_catalogs",
  {
    attemptId: uuid("attempt_id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    executionGeneration: integer("execution_generation").notNull(),
    catalogVersion: integer("catalog_version").notNull(),
    generation: integer("generation").notNull(),
    digest: text("digest").notNull(),
    catalog: jsonb("catalog").$type<AttemptToolCatalog>().notNull(),
    /** Session content-blob digests for `catalog.entries`; NULL means inline legacy form. */
    contentRefs: jsonb("content_refs").$type<{ v: 1; entries: string[] }>(),
    /**
     * SHA-256 of `content_refs.entries` (migration 2065), derived by a trigger
     * and never written by the application: the session content collector
     * expands one catalog per distinct entry list.
     */
    entrySetDigest: bytea("entry_set_digest"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    attemptOwner: foreignKey({
      name: "session_attempt_tool_catalogs_attempt_owner_fk",
      columns: [table.accountId, table.workspaceId, table.sessionId, table.turnId, table.attemptId],
      foreignColumns: [
        sessionTurnAttempts.accountId,
        sessionTurnAttempts.workspaceId,
        sessionTurnAttempts.sessionId,
        sessionTurnAttempts.turnId,
        sessionTurnAttempts.id,
      ],
    }).onDelete("cascade"),
    sessionTurn: index("session_attempt_tool_catalogs_session_turn_idx").on(
      table.workspaceId,
      table.sessionId,
      table.turnId,
    ),
    exactAuthorityDigest: uniqueIndex(
      "session_attempt_tool_catalogs_exact_authority_digest_uidx",
    ).on(
      table.accountId,
      table.workspaceId,
      table.sessionId,
      table.turnId,
      table.attemptId,
      table.executionGeneration,
      table.digest,
    ),
    versionValid: check(
      "session_attempt_tool_catalogs_version_check",
      sql`${table.catalogVersion} = 1 and ${table.generation} > 0 and ${table.executionGeneration} > 0`,
    ),
    digestValid: check(
      "session_attempt_tool_catalogs_digest_check",
      sql`${table.digest} ~ '^[0-9a-f]{64}$'`,
    ),
    catalogSize: check(
      "session_attempt_tool_catalogs_size_check",
      sql`octet_length(${table.catalog}::text) between 2 and 16777216`,
    ),
    catalogIdentity: check(
      "session_attempt_tool_catalogs_catalog_identity_check",
      sql`jsonb_typeof(${table.catalog}) = 'object'
        and ${table.catalog} ?& array[
          'version', 'accountId', 'workspaceId', 'sessionId', 'turnId',
          'attemptId', 'executionGeneration', 'generation', 'createdAt',
          'digest', 'entries'
        ]::text[]
        and ${table.catalog}->>'accountId' = ${table.accountId}::text
        and ${table.catalog}->>'workspaceId' = ${table.workspaceId}::text
        and ${table.catalog}->>'sessionId' = ${table.sessionId}::text
        and ${table.catalog}->>'turnId' = ${table.turnId}::text
        and ${table.catalog}->>'attemptId' = ${table.attemptId}::text
        and (${table.catalog}->>'executionGeneration')::integer = ${table.executionGeneration}
        and (${table.catalog}->>'version')::integer = ${table.catalogVersion}
        and (${table.catalog}->>'generation')::integer = ${table.generation}
        and ${table.catalog}->>'digest' = ${table.digest}
        and jsonb_typeof(${table.catalog}->'entries') = 'array'
        and jsonb_array_length(${table.catalog}->'entries') <= 4096`,
    ),
  }),
);

export const sessionAttemptModelContextSnapshots = pgTable(
  "session_attempt_model_context_snapshots",
  {
    attemptId: uuid("attempt_id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    executionGeneration: integer("execution_generation").notNull(),
    requestIndex: integer("request_index").notNull(),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull(),
    snapshot: jsonb("snapshot").$type<ModelContextSnapshot>().notNull(),
    /** Session content-blob digests for externalized snapshot values; NULL means inline. */
    contentRefs: jsonb("content_refs").$type<{
      v: 1;
      instructions: string;
      layers: string;
      tools: string;
      skills: string;
      body: string[] | null;
    }>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    attemptOwner: foreignKey({
      name: "session_attempt_model_context_snapshots_attempt_owner_fk",
      columns: [table.accountId, table.workspaceId, table.sessionId, table.turnId, table.attemptId],
      foreignColumns: [
        sessionTurnAttempts.accountId,
        sessionTurnAttempts.workspaceId,
        sessionTurnAttempts.sessionId,
        sessionTurnAttempts.turnId,
        sessionTurnAttempts.id,
      ],
    }).onDelete("cascade"),
    sessionLatest: index("session_attempt_model_context_snapshots_session_idx").on(
      table.workspaceId,
      table.sessionId,
      table.capturedAt.desc(),
    ),
    requestIndexValid: check(
      "session_attempt_model_context_snapshots_request_index_check",
      sql`${table.requestIndex} > 0 and ${table.executionGeneration} > 0`,
    ),
    snapshotSize: check(
      "session_attempt_model_context_snapshots_size_check",
      sql`octet_length(${table.snapshot}::text) between 2 and 16777216`,
    ),
    snapshotIdentity: check(
      "session_attempt_model_context_snapshots_identity_check",
      sql`jsonb_typeof(${table.snapshot}) = 'object'
        and ${table.snapshot} ?& array['version', 'capturedAt', 'source', 'requestIndex', 'instructions', 'layers', 'tools', 'skills', 'tokens']::text[]
        and (${table.snapshot}->>'version')::integer = 1
        and ${table.snapshot}->>'source' = 'model_request'
        and jsonb_typeof(${table.snapshot}->'layers') = 'array'
        and jsonb_typeof(${table.snapshot}->'tools') = 'array'
        and jsonb_typeof(${table.snapshot}->'skills') = 'array'`,
    ),
  }),
);

/**
 * Session-owned content-addressed JSON values (see `session-content-blobs.ts`).
 * A NULL value is a reference: `workspaceContentBlobs` holds the value under
 * the same workspace and digest.
 */
export const sessionContentBlobs = pgTable(
  "session_content_blobs",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    digest: text("digest").notNull(),
    value: jsonb("value").$type<unknown>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      name: "session_content_blobs_pkey",
      columns: [table.workspaceId, table.sessionId, table.digest],
    }),
    sessionOwner: foreignKey({
      name: "session_content_blobs_session_fk",
      columns: [table.sessionId],
      foreignColumns: [sessions.id],
    }).onDelete("cascade"),
    workspaceAccount: foreignKey({
      name: "session_content_blobs_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    sessionCreated: index("session_content_blobs_session_created_idx").on(
      table.sessionId,
      table.createdAt,
    ),
    sharedRef: index("session_content_blobs_shared_ref_idx")
      .on(table.workspaceId, table.digest)
      .where(sql`${table.value} is null`),
    digestValid: check(
      "session_content_blobs_digest_check",
      sql`${table.digest} ~ '^[0-9a-f]{64}$'`,
    ),
  }),
);

/** Content values a workspace's sessions share (migration 1991). */
export const workspaceContentBlobs = pgTable(
  "workspace_content_blobs",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    digest: text("digest").notNull(),
    value: jsonb("value").$type<unknown>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      name: "workspace_content_blobs_pkey",
      columns: [table.workspaceId, table.digest],
    }),
    workspaceAccount: foreignKey({
      name: "workspace_content_blobs_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    digestValid: check(
      "workspace_content_blobs_digest_check",
      sql`${table.digest} ~ '^[0-9a-f]{64}$'`,
    ),
  }),
);

// Durable idempotency and outcome journal for calls made programmatically from
// an attempt's sandbox. The active worker executes these through the exact same
// in-memory AttemptToolEnvironment as model MCP calls.
/** 2292: files in object storage with the answers of a chat's finished code calls. */
export const sessionCodemodeAnswerFiles = pgTable(
  "session_codemode_answer_files",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    objectKey: text("object_key").notNull(),
    bytes: bigint("bytes", { mode: "number" }),
    sha256: text("sha256"),
    answers: integer("answers").notNull().default(0),
    answerChars: bigint("answer_chars", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
    /** Read back from storage and compared with every row it was written from. */
    comparedAt: timestamp("compared_at", { withTimezone: true }),
    /** From then on the answers are only in the file. */
    movedAt: timestamp("moved_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** How long the object outlives this row, once the chat's archive has taken over. */
    keepObjectUntil: timestamp("keep_object_until", { withTimezone: true }),
  },
  (table) => ({
    session: unique("session_codemode_answer_files_session_unique").on(table.sessionId, table.id),
    expires: index("session_codemode_answer_files_expires_idx").on(table.expiresAt),
    keyValid: check(
      "session_codemode_answer_files_key_check",
      sql`octet_length(${table.objectKey}) between 1 and 1024`,
    ),
    comparedValid: check(
      "session_codemode_answer_files_compared_check",
      sql`(${table.comparedAt} is null and ${table.movedAt} is null)
        or (${table.comparedAt} is not null and ${table.bytes} > 0
          and ${table.sha256} ~ '^[0-9a-f]{64}$' and ${table.answers} > 0)`,
    ),
  }),
);

export const sessionAttemptCodemodeCalls = pgTable(
  "session_attempt_codemode_calls",
  {
    operationId: uuid("operation_id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    attemptId: uuid("attempt_id").notNull(),
    executionGeneration: integer("execution_generation").notNull(),
    catalogDigest: text("catalog_digest").notNull(),
    requestDigest: text("request_digest").notNull(),
    durableApproval: boolean("durable_approval").notNull().default(false),
    approvalRequestId: uuid("approval_request_id").references(() => connectorActionRequests.id),
    effectDigest: text("effect_digest"),
    executionAttemptId: uuid("execution_attempt_id"),
    executionAttemptGeneration: integer("execution_attempt_generation"),
    executionCatalogDigest: text("execution_catalog_digest"),
    serverId: text("server_id").notNull(),
    toolName: text("tool_name").notNull(),
    arguments: jsonb("arguments").$type<Record<string, unknown>>().notNull(),
    callerSubjectId: text("caller_subject_id").notNull(),
    /** 1108: the machine the calling code ran on, when it was not the session's
     *  active sandbox (a `run_on` exec). Paths in the call resolve there. */
    callerExecutionSandboxId: uuid("caller_execution_sandbox_id"),
    state: text("state", {
      enum: [
        "queued",
        "waiting_for_approval",
        "running",
        "completed",
        "failed",
        "outcome_unknown",
        "cancelled",
      ],
    })
      .notNull()
      .default("queued"),
    claimId: uuid("claim_id"),
    result: jsonb("result").$type<AttemptToolResult>(),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    outcomeCodecVersion: losslessCodecVersion("outcome_codec_version"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    executionStartedAt: timestamp("execution_started_at", {
      withTimezone: true,
    }),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** 2293: the file that also holds this answer or, once `result` is null, the
     *  only one that does. */
    resultFileId: uuid("result_file_id"),
    /** 2293: when the moved answer was deleted. The rest of the row stays. */
    resultExpiredAt: timestamp("result_expired_at", { withTimezone: true }),
  },
  (table) => ({
    catalog: foreignKey({
      name: "session_attempt_codemode_calls_catalog_fk",
      columns: [
        table.accountId,
        table.workspaceId,
        table.sessionId,
        table.turnId,
        table.attemptId,
        table.executionGeneration,
        table.catalogDigest,
      ],
      foreignColumns: [
        sessionAttemptToolCatalogs.accountId,
        sessionAttemptToolCatalogs.workspaceId,
        sessionAttemptToolCatalogs.sessionId,
        sessionAttemptToolCatalogs.turnId,
        sessionAttemptToolCatalogs.attemptId,
        sessionAttemptToolCatalogs.executionGeneration,
        sessionAttemptToolCatalogs.digest,
      ],
    }).onDelete("cascade"),
    executionCatalog: foreignKey({
      name: "session_codemode_execution_catalog_fk",
      columns: [
        table.accountId,
        table.workspaceId,
        table.sessionId,
        table.turnId,
        table.executionAttemptId,
        table.executionAttemptGeneration,
        table.executionCatalogDigest,
      ],
      foreignColumns: [
        sessionAttemptToolCatalogs.accountId,
        sessionAttemptToolCatalogs.workspaceId,
        sessionAttemptToolCatalogs.sessionId,
        sessionAttemptToolCatalogs.turnId,
        sessionAttemptToolCatalogs.attemptId,
        sessionAttemptToolCatalogs.executionGeneration,
        sessionAttemptToolCatalogs.digest,
      ],
    }).onDelete("cascade"),
    continuationValid: check(
      "session_codemode_continuation_check",
      sql`(
      (${table.executionAttemptId} is null and ${table.executionAttemptGeneration} is null and ${table.executionCatalogDigest} is null)
      or (${table.executionAttemptId} is not null and ${table.executionAttemptGeneration} is not null and ${table.executionAttemptGeneration} > 0 and ${table.executionCatalogDigest} is not null and ${table.executionCatalogDigest} ~ '^[0-9a-f]{64}$')
    ) and (${table.approvalRequestId} is null or (${table.durableApproval} and ${table.effectDigest} is not null and ${table.effectDigest} ~ '^[0-9a-f]{64}$'))`,
    ),
    resultFile: foreignKey({
      name: "session_attempt_codemode_calls_result_file_fk",
      columns: [table.sessionId, table.resultFileId],
      foreignColumns: [sessionCodemodeAnswerFiles.sessionId, sessionCodemodeAnswerFiles.id],
    }),
    resultFileLink: index("session_attempt_codemode_calls_result_file_idx")
      .on(table.sessionId, table.resultFileId)
      .where(sql`${table.resultFileId} is not null`),
    // Answers that can be stored once their turn has ended, oldest first (2294).
    answersToStore: index("session_attempt_codemode_calls_answers_to_store_idx")
      .on(table.completedAt)
      .where(
        sql`${table.state} = 'completed' and ${table.result} is not null and ${table.resultFileId} is null`,
      ),
    // Followed when a chat is deleted (2191-2201).
    approvalRequestLink: index("session_attempt_codemode_calls_approval_request_fk_idx")
      .on(table.approvalRequestId)
      .where(sql`${table.approvalRequestId} is not null`),
    sessionTurn: index("session_attempt_codemode_calls_session_turn_idx").on(
      table.workspaceId,
      table.sessionId,
      table.turnId,
      table.createdAt,
    ),
    activeAttempt: index("session_attempt_codemode_calls_active_attempt_idx")
      .on(table.workspaceId, table.attemptId, table.state)
      .where(sql`${table.state} in ('queued', 'running')`),
    // The per-turn active-operation budget counted at Codemode admission.
    activeTurn: index("session_attempt_codemode_calls_active_turn_idx")
      .on(table.workspaceId, table.turnId)
      .where(sql`${table.state} in ('queued', 'running', 'waiting_for_approval')`),
    generationsValid: check(
      "session_attempt_codemode_calls_generation_check",
      sql`${table.executionGeneration} > 0`,
    ),
    digestsValid: check(
      "session_attempt_codemode_calls_digests_check",
      sql`${table.catalogDigest} ~ '^[0-9a-f]{64}$' and ${table.requestDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    identityValid: check(
      "session_attempt_codemode_calls_identity_check",
      sql`octet_length(${table.serverId}) between 1 and 256
        and octet_length(${table.toolName}) between 1 and 512
        and octet_length(${table.callerSubjectId}) between 1 and 1024`,
    ),
    argumentsSize: check(
      "session_attempt_codemode_calls_arguments_size_check",
      sql`jsonb_typeof(${table.arguments}) = 'object'
        and octet_length(${table.arguments}::text) between 2 and 4194304`,
    ),
    resultSize: check(
      "session_attempt_codemode_calls_result_storage_check",
      sql`${table.result} is null or (
        jsonb_typeof(${table.result}) = 'object'
        and octet_length(${table.result}::text) between 2 and
          case when ${table.outcomeCodecVersion} = 1 then 134217728 else 16777216 end
      )`,
    ),
    lifecycleValid: check(
      "session_attempt_codemode_calls_lifecycle_check",
      sql`(
        ${table.state} in ('queued', 'waiting_for_approval')
        and (${table.state} <> 'waiting_for_approval' or ${table.approvalRequestId} is not null)
        and ${table.claimId} is null
        and ${table.claimedAt} is null
        and ${table.executionStartedAt} is null
        and ${table.claimExpiresAt} is null
        and ${table.completedAt} is null
        and ${table.result} is null
        and ${table.errorCode} is null
        and ${table.errorMessage} is null
      ) or (
        ${table.state} = 'running'
        and ${table.claimId} is not null
        and ${table.claimedAt} is not null
        and ${table.claimExpiresAt} is not null
        and ${table.completedAt} is null
        and ${table.result} is null
        and ${table.errorCode} is null
        and ${table.errorMessage} is null
      ) or (
        ${table.state} = 'completed'
        and ${table.claimId} is not null
        and ${table.claimedAt} is not null
        and ${table.executionStartedAt} is not null
        and ${table.claimExpiresAt} is not null
        and ${table.completedAt} is not null
        and (${table.result} is not null or ${table.resultFileId} is not null
          or ${table.resultExpiredAt} is not null)
        and ${table.errorCode} is null
        and ${table.errorMessage} is null
      ) or (
        ${table.state} = 'failed'
        and ${table.claimId} is not null
        and ${table.claimedAt} is not null
        and ${table.claimExpiresAt} is not null
        and ${table.completedAt} is not null
        and ${table.result} is null
        and ${table.errorCode} is not null
        and ${table.errorMessage} is not null
      ) or (
        ${table.state} = 'outcome_unknown'
        and ${table.claimId} is not null
        and ${table.claimedAt} is not null
        and ${table.executionStartedAt} is not null
        and ${table.claimExpiresAt} is not null
        and ${table.completedAt} is not null
        and ${table.result} is null
        and ${table.errorCode} is not null
        and ${table.errorMessage} is not null
      ) or (
        ${table.state} = 'cancelled'
        and ${table.claimId} is null
        and ${table.claimedAt} is null
        and ${table.executionStartedAt} is null
        and ${table.claimExpiresAt} is null
        and ${table.completedAt} is not null
        and ${table.result} is null
        and ${table.errorCode} is not null
        and ${table.errorMessage} is not null
      )`,
    ),
  }),
);
