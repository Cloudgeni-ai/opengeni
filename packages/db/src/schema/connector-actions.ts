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
import { managedAccounts } from "./accounts";
import { type ConnectorActionPolicyDecision, sessionTurnAttempts } from "./session-turns";
import { workspaces } from "./workspaces";

export const connectorActionPolicies = pgTable(
  "connector_action_policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: text("connection_id").notNull(),
    serverId: text("server_id").notNull(),
    toolName: text("tool_name").notNull(),
    actionName: text("action_name").notNull(),
    policy: text("policy").$type<ConnectorActionPolicyDecision>().notNull(),
    version: integer("version").notNull().default(1),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    updatedBySubjectId: text("updated_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "connector_action_policies_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    scope: uniqueIndex("connector_action_policies_scope_uq").on(
      table.workspaceId,
      table.connectionId,
      table.serverId,
      table.toolName,
      table.actionName,
    ),
    workspaceConnection: index("connector_action_policies_workspace_connection_idx").on(
      table.workspaceId,
      table.connectionId,
      table.serverId,
    ),
    policyValid: check(
      "connector_action_policies_policy_chk",
      sql`${table.policy} in ('allow', 'ask', 'block')`,
    ),
    versionValid: check("connector_action_policies_version_chk", sql`${table.version} > 0`),
  }),
);

export const toolGatewayApprovalCapabilities = pgTable(
  "tool_gateway_approval_capabilities",
  {
    tokenHash: text("token_hash").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    subjectId: text("subject_id").notNull(),
    operationId: uuid("operation_id").notNull(),
    bindingVersion: integer("binding_version").notNull().default(1),
    catalogDigest: text("catalog_digest"),
    targetBindingDigest: text("target_binding_digest"),
    serverId: text("server_id").notNull(),
    toolName: text("tool_name").notNull(),
    argumentsDigest: text("arguments_digest").notNull(),
    authorityDigest: text("authority_digest").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "tool_gateway_approval_capabilities_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    operation: uniqueIndex("tool_gateway_approval_capabilities_operation_uq").on(
      table.workspaceId,
      table.subjectId,
      table.operationId,
    ),
    expires: index("tool_gateway_approval_capabilities_expires_idx").on(
      table.expiresAt,
      table.tokenHash,
    ),
    liveSubjectExpiry: index("tool_gateway_approval_capabilities_live_subject_expiry_idx")
      .on(table.workspaceId, table.subjectId, table.expiresAt, table.tokenHash)
      .where(sql`${table.consumedAt} is null`),
    tokenHashValid: check(
      "tool_gateway_approval_capabilities_token_hash_chk",
      sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    catalogDigestValid: check(
      "tool_gateway_approval_capabilities_catalog_digest_chk",
      sql`${table.catalogDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    bindingValid: check(
      "tool_gateway_approval_capabilities_binding_chk",
      sql`(${table.bindingVersion} = 1 and ${table.catalogDigest} is not null and ${table.targetBindingDigest} is null)
        or (${table.bindingVersion} = 2 and ${table.catalogDigest} is null and ${table.targetBindingDigest} is not null and ${table.targetBindingDigest} ~ '^[0-9a-f]{64}$')`,
    ),
    argumentsDigestValid: check(
      "tool_gateway_approval_capabilities_arguments_digest_chk",
      sql`${table.argumentsDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    authorityDigestValid: check(
      "tool_gateway_approval_capabilities_authority_digest_chk",
      sql`${table.authorityDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    subjectValid: check(
      "tool_gateway_approval_capabilities_subject_chk",
      sql`length(btrim(${table.subjectId})) between 1 and 1024`,
    ),
    identityValid: check(
      "tool_gateway_approval_capabilities_identity_chk",
      sql`length(${table.serverId}) between 1 and 256
        and length(${table.toolName}) between 1 and 512`,
    ),
    expiryValid: check(
      "tool_gateway_approval_capabilities_expiry_chk",
      sql`${table.expiresAt} > ${table.createdAt}
        and ${table.expiresAt} <= ${table.createdAt} + interval '10 minutes'`,
    ),
  }),
);

/**
 * Migration 2325: an action whose approval outlives the turn that asked
 * (docs/decision-cards.md, "Approvals and email"), and which later attempt ran
 * it. The action itself stays its `connector_action_requests` row.
 */
export const connectorActionWaits = pgTable(
  "connector_action_waits",
  {
    requestId: uuid("request_id")
      .primaryKey()
      .references(() => connectorActionRequests.id, { onDelete: "cascade" }),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** The chat was stopped or archived, or the agent took the action back. */
    closedAt: timestamp("closed_at", { withTimezone: true }),
    /** Set once, before the provider is called: from then on it never runs again. */
    executionTurnId: uuid("execution_turn_id"),
    executionAttemptId: uuid("execution_attempt_id"),
    executionStartedAt: timestamp("execution_started_at", { withTimezone: true }),
  },
  (table) => [
    index("connector_action_waits_open_idx")
      .on(table.sessionId, table.createdAt)
      .where(sql`${table.closedAt} is null and ${table.executionStartedAt} is null`),
  ],
);

export const connectorActionRequests = pgTable(
  "connector_action_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    creationAttemptId: uuid("creation_attempt_id").notNull(),
    creationExecutionGeneration: integer("creation_execution_generation").notNull(),
    executionAttemptId: uuid("execution_attempt_id"),
    executionAttemptGeneration: integer("execution_attempt_generation"),
    approvalId: text("approval_id").notNull(),
    initiatorKind: text("initiator_kind").$type<"subject" | "service">().notNull(),
    initiatorSubjectId: text("initiator_subject_id").notNull(),
    connectionId: text("connection_id").notNull(),
    connectionVersion: integer("connection_version"),
    serverId: text("server_id").notNull(),
    toolName: text("tool_name").notNull(),
    actionName: text("action_name").notNull(),
    // Attempt-frozen provenance intentionally survives policy deletion.
    policyId: uuid("policy_id"),
    policyVersion: integer("policy_version"),
    policySource: text("policy_source").$type<"explicit" | "default" | "ambiguous">().notNull(),
    policyDecision: text("policy_decision").$type<ConnectorActionPolicyDecision>().notNull(),
    /**
     * The agent and Can use rule that made the call ask or blocked it; null
     * when the connection's own settings decided (`policy_source` stays
     * `default` for an agent rule, as before this column).
     */
    agentRule: jsonb("agent_rule").$type<import("@opengeni/contracts").ToolReviewAgentRule>(),
    actionFingerprint: text("action_fingerprint").notNull(),
    // 2263: what a person changed before approving, and the fingerprint of the
    // agent's own call. Set together; `actionFingerprint` is then the approved
    // version's, so a release that can't run the edits refuses the action.
    approvedEdits:
      jsonb("approved_edits").$type<import("@opengeni/contracts").ToolReviewEditedFields>(),
    callFingerprint: text("call_fingerprint"),
    reviewArguments: text("review_arguments"),
    reviewContext: jsonb("review_context").$type<import("@opengeni/contracts").ToolReviewContext>(),
    status: text("status")
      .$type<
        | "pending"
        | "approved"
        | "rejected"
        | "blocked"
        | "executing"
        | "completed"
        | "failed"
        | "uncertain"
      >()
      .notNull(),
    decision: text("decision").$type<"approve" | "reject">(),
    decisionBySubjectId: text("decision_by_subject_id"),
    // 0971: how the decider reached the card, and whether they were signed in
    // where an app-action change may be confirmed: the app itself, or an embed
    // the deployment opted in (never a key, chat integration or other token).
    decisionByKind: text("decision_by_kind").$type<"human" | "api" | "agent_attempt" | "system">(),
    decisionBySignedInPerson: boolean("decision_by_signed_in_person").notNull().default(false),
    decisionEventId: uuid("decision_event_id"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    executionStartedAt: timestamp("execution_started_at", {
      withTimezone: true,
    }),
    executionFinishedAt: timestamp("execution_finished_at", {
      withTimezone: true,
    }),
    outcome: text("outcome"),
    // 1114: times the provider stopped this call to ask the person (MCP
    // elicitation). Each round has its own decision and single execution.
    inputRound: integer("input_round").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    creationAttempt: foreignKey({
      name: "connector_action_requests_creation_attempt_fk",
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
    executionAttempt: foreignKey({
      name: "connector_action_requests_execution_attempt_fk",
      columns: [
        table.accountId,
        table.workspaceId,
        table.sessionId,
        table.turnId,
        table.executionAttemptId,
      ],
      foreignColumns: [
        sessionTurnAttempts.accountId,
        sessionTurnAttempts.workspaceId,
        sessionTurnAttempts.sessionId,
        sessionTurnAttempts.turnId,
        sessionTurnAttempts.id,
      ],
    }).onDelete("cascade"),
    identity: uniqueIndex("connector_action_requests_identity_uq").on(
      table.workspaceId,
      table.sessionId,
      table.turnId,
      table.approvalId,
    ),
    attemptStatus: index("connector_action_requests_attempt_status_idx").on(
      table.workspaceId,
      table.creationAttemptId,
      table.status,
    ),
    sessionCreated: index("connector_action_requests_session_created_idx").on(
      table.workspaceId,
      table.sessionId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    decidedBy: index("connector_action_requests_decided_by_idx")
      .on(table.workspaceId, table.decisionBySubjectId, table.decidedAt.desc())
      .where(sql`${table.decisionBySubjectId} is not null`),
    policyDecisionValid: check(
      "connector_action_requests_policy_decision_chk",
      sql`${table.policyDecision} in ('allow', 'ask', 'block')`,
    ),
    reviewArgumentsBound: check(
      "connector_review_arguments_bound",
      sql`${table.reviewArguments} is null or octet_length(${table.reviewArguments}) <= 4194304`,
    ),
    reviewContextBound: check(
      "connector_review_context_bound",
      sql`${table.reviewContext} is null or octet_length(${table.reviewContext}::text) <= 4194304`,
    ),
    statusValid: check(
      "connector_action_requests_status_chk",
      sql`${table.status} in (
        'pending', 'approved', 'rejected', 'blocked', 'executing',
        'completed', 'failed', 'uncertain'
      )`,
    ),
  }),
);
