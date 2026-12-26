import {
  type ClaudeProviderAccountAuthoritySnapshotV1,
  type ConnectionAccountIntent,
  type McpConnectionAccountBinding,
  type McpPersonalConnectionDelegation,
  type PersonalResourceAttachmentSummary,
  type SessionGoalSnapshot,
  type SessionMcpApprovalPolicy,
  type SubscriptionPersonalAuthorityV2,
  type TimelineAnnotation,
  type UserResourceDelegation,
  WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  type XaiProviderAccountAuthoritySnapshotV1,
} from "@opengeni/contracts";
import type { ProviderRefusal } from "@opengeni/contracts/provider-refusal";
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
import { losslessCodecVersion, losslessText } from "../lossless-columns";
import { managedAccounts } from "./accounts";
import { bytea } from "./columns";
import { connections } from "./connections";
import { organizationMemberships } from "./organizations";
import {
  organizationUserResourceAuthorities,
  organizationUserResourceGrants,
} from "./resource-authority";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

export type ConnectorActionPolicyDecision = "allow" | "ask" | "block";

export type ConnectorActionPolicySnapshotEntry = {
  id: string;
  connectionId: string;
  serverId: string;
  toolName: string;
  actionName: string;
  policy: ConnectorActionPolicyDecision;
  version: number;
};

// What one turn's message may do through app actions, frozen when the message
// is accepted (0971): who sent it, whether they can confirm changes from where
// they sent it, and at most their own access then. Written once; a turn
// without a row runs no app actions.
export const sessionTurnAppActionGrants = pgTable("session_turn_app_action_grants", {
  turnId: uuid("turn_id")
    .primaryKey()
    .references(() => sessionTurns.id, { onDelete: "cascade" }),
  accountId: uuid("account_id")
    .notNull()
    .references(() => managedAccounts.id, { onDelete: "cascade" }),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  subjectId: text("subject_id").notNull(),
  changes: text("changes").$type<"confirm" | "none">().notNull(),
  permissions: text("permissions").array().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const sessionTurns = pgTable(
  "session_turns",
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
    triggerEventId: uuid("trigger_event_id").notNull(),
    temporalWorkflowId: text("temporal_workflow_id").notNull(),
    status: text("status").notNull(),
    source: text("source").notNull().default("user"),
    // Immutable, content-free product surface the request entered through
    // (`SessionTurnSurface`). Analytics only, never an authorization input.
    // Null is reserved for rolling/legacy writers (migration 0533).
    surface: text("surface"),
    // Immutable funding origin (`BillingOrigin`: app or api), frozen when the
    // turn is accepted and inherited by agent and machine work. Unlike
    // `surface` it decides which credit pays; it never grants access. Null is
    // legacy and billed as app (migration 1128).
    billingOrigin: text("billing_origin"),
    // Immutable user-facing admission intent. Physical execution still uses
    // status=queued until a worker claims the row; this field keeps that
    // implementation queue distinct from prompts genuinely waiting behind
    // other work. Null is reserved for rolling/legacy writers and non-human
    // turns, and is projected conservatively as visible queue work.
    promptRouting: text("prompt_routing"),
    position: bigint("position", { mode: "number" }).notNull(),
    prompt: losslessText("prompt").notNull(),
    promptCodecVersion: losslessCodecVersion("prompt_codec_version"),
    annotations: jsonb("annotations").$type<TimelineAnnotation[]>().notNull().default([]),
    // Application context for this exact user message. It is copied into the
    // canonical user-role history item at claim and omitted from public queue
    // projections; full event/audit data retains it.
    modelContext: text("model_context"),
    resources: jsonb("resources").$type<unknown[]>().notNull().default([]),
    tools: jsonb("tools").$type<unknown[]>().notNull().default([]),
    // false = inherit the durable session policy; true = this turn explicitly
    // replaces it with `tools` after the core subset fence.
    toolsProvided: boolean("tools_provided").notNull().default(false),
    model: text("model").notNull(),
    reasoningEffort: text("reasoning_effort").notNull(),
    // Peer of model + reasoning_effort for Fast/priority inheritance.
    latencyMode: text("latency_mode").notNull().default("standard"),
    sandboxBackend: text("sandbox_backend").notNull(),
    // Per-turn OS override. NULL = inherit the session's sandbox_os. CHECK-
    // constrained to the SandboxOs enum (or NULL) in migration 0018.
    sandboxOs: text("sandbox_os"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    version: integer("version").notNull().default(1),
    executionGeneration: integer("execution_generation").notNull().default(0),
    // Composite FK to session_turn_attempts is installed by migration 0063.
    // It lives in SQL because attempts carry the reciprocal turn FK and because
    // the claim transaction preallocates this ID before inserting the attempt;
    // the SQL constraint is therefore DEFERRABLE INITIALLY DEFERRED.
    activeAttemptId: uuid("active_attempt_id"),
    lineage: jsonb("lineage").$type<Record<string, unknown>>().notNull().default({}),
    // Required immutable authority captured when the turn is accepted. These
    // columns are deliberately outside mutable metadata/lineage.
    initiatorKind: text("initiator_kind").notNull().default("service"),
    initiatorSubjectId: text("initiator_subject_id").notNull().default("unattributed-legacy"),
    initiatorContext: jsonb("initiator_context")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({ backfill: true }),
    // Bounded, immutable causal-human selector for named attempt-bound
    // capabilities. Human turns bind their own subject; trusted continuations
    // and compactions may inherit the causal turn's value while retaining a
    // service initiator. It never authorizes by itself. Null means pure service
    // work has no human-bound authority.
    initiatingHumanSubjectId: text("initiating_human_subject_id"),
    // Exact receiving-session authority copied by an informational inbox turn.
    // Immutable and checked against the session pointer by the database.
    executionContextTurnId: uuid("execution_context_turn_id"),
    // Exact goal authority frozen when the logical turn is accepted. The
    // migration trigger fills this for old and rolling writers; claim only
    // reconstructs legacy nulls from events as-of created_at.
    goalSnapshot: jsonb("goal_snapshot").$type<SessionGoalSnapshot>(),
    // Immutable exact personal MCP authority for this logical turn. Recovery,
    // approval, retries, and Codemode reuse this row; no runtime may infer
    // broader authority from the session creator or mutable session state.
    personalConnectionDelegations: jsonb("personal_connection_delegations")
      .$type<McpPersonalConnectionDelegation[]>()
      .notNull()
      .default([]),
    mcpAccountBindings: jsonb("mcp_account_bindings").$type<McpConnectionAccountBinding[] | null>(),
    // Immutable account intent of this logical turn: whose personal accounts
    // it may use and which accounts a person explicitly picked. Autonomous
    // turns that continue it copy this intent and resolve it again for the
    // same person instead of copying `mcp_account_bindings`. Null marks turns
    // accepted before account intent existed; their continuations copy the
    // exact bindings as before.
    connectionAccountIntent: jsonb(
      "connection_account_intent",
    ).$type<ConnectionAccountIntent | null>(),
    // Credential-free public summary of a turn-bound personal Variable
    // Set/Rig attachment. Exact resource and grant identity lives only in the
    // immutable accepted-work snapshot tables.
    personalResourceAttachmentSummary: jsonb(
      "personal_resource_attachment_summary",
    ).$type<PersonalResourceAttachmentSummary>(),
    // 0 = legacy attempt-selected authority; 1 = immutable logical-turn
    // snapshots. Drained migration 0306 makes every new atomic attachment v1.
    personalResourceProtocolVersion: integer("personal_resource_protocol_version")
      .notNull()
      .default(0),
    // Immutable scheduled occurrence that accepted this logical turn. Null for
    // ordinary human, goal, child, and unrelated internal work.
    scheduledTaskRunId: uuid("scheduled_task_run_id"),
    xaiProviderAccountAuthoritySnapshot: jsonb("xai_provider_account_authority_snapshot")
      .$type<XaiProviderAccountAuthoritySnapshotV1>()
      .notNull()
      .default(WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1),
    claudeProviderAccountAuthoritySnapshot: jsonb("claude_provider_account_authority_snapshot")
      .$type<ClaudeProviderAccountAuthoritySnapshotV1>()
      .notNull()
      .default(WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1),
    // Additive M3 v2 slot. v1 remains the authority source until the drained
    // Codex cutover migration backfills and activates this value.
    subscriptionAuthority: jsonb(
      "subscription_authority",
    ).$type<SubscriptionPersonalAuthorityV2 | null>(),
    cancelledBy: text("cancelled_by"),
    cancelReason: text("cancel_reason"),
    // Leftover unused counter from the removed per-turn Codemode call cap
    // (migrations 0043/0205). New writers do not increment it; do not enforce.
    codemodeCallCount: integer("codemode_call_count").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceIdentity: uniqueIndex("session_turns_workspace_id_idx").on(
      table.workspaceId,
      table.id,
    ),
    // Followed when a chat is deleted (2191-2201).
    activeAttemptLink: index("session_turns_active_attempt_fk_idx")
      .on(table.workspaceId, table.activeAttemptId)
      .where(sql`${table.activeAttemptId} is not null`),
    queue: index("session_turns_workspace_queue_idx").on(
      table.workspaceId,
      table.sessionId,
      table.status,
      table.position,
    ),
    // Next turn position, max(position) + 1, as one backward probe instead of
    // a row-security check of every earlier turn (migration 1355).
    sessionPosition: index("session_turns_session_position_idx").on(
      table.workspaceId,
      table.sessionId,
      table.position,
    ),
    // A session's person/API turns, for the effective-policy fallback after a
    // settings write, without visiting every automated turn (migration 1589).
    sessionPersonApi: index("session_turns_session_person_api_idx")
      .on(table.workspaceId, table.sessionId)
      .where(sql`${table.source} in ('user','api')`),
    oneCurrentInference: uniqueIndex("session_turns_one_current_inference_uq")
      .on(table.workspaceId, table.sessionId)
      .where(sql`${table.status} in ('running','requires_action','recovering','waiting_capacity')`),
    // Agent-monitoring "was this prompt's turn ever claimed" probe
    // (`excludeUnclaimedHumanPromptEventFilter`), migration 0322.
    unclaimedPromptTrigger: index("session_turns_unclaimed_prompt_trigger_idx")
      .on(table.workspaceId, table.sessionId, table.triggerEventId)
      .where(sql`${table.startedAt} is null`),
    // Newest-finished-first walk for the session input-wait deciding turn, so
    // the lateral LIMIT 1 stops at the first match instead of sorting the whole
    // session history (migration 0786).
    finishedOrder: index("session_turns_finished_order_idx")
      .on(
        table.workspaceId,
        table.sessionId,
        table.finishedAt.desc(),
        table.position.desc(),
        table.createdAt.desc(),
      )
      .where(sql`${table.finishedAt} is not null`),
    // Finished turns of a workspace by finish time, for the turn timing
    // profile sweep's recent window (migration 1352).
    workspaceFinished: index("session_turns_workspace_finished_idx")
      .on(table.workspaceId, table.finishedAt)
      .where(sql`${table.finishedAt} is not null`),
    // "Mine" session-list filter (migration 0799): prompts a person sent
    // directly, by sender, so a workstream probe is one index lookup per tree
    // session. Agent-relayed and service turns are excluded by the predicate.
    humanPromptSubject: index("session_turns_human_prompt_subject_idx")
      .on(table.workspaceId, table.initiatorSubjectId, table.sessionId)
      .where(
        sql`${table.initiatorKind} = 'subject' and ${table.source} in ('user', 'api') and ${table.surface} is distinct from 'agent'`,
      ),
    latencyModeValid: check(
      "session_turns_latency_mode_check",
      sql`${table.latencyMode} in ('standard', 'priority', 'fast', 'ultrafast')`,
    ),
    modelContextValid: check(
      "session_turns_model_context_check",
      sql`${table.modelContext} is null
        or opengeni_private.model_context_value_valid(${table.modelContext})`,
    ),
    surfaceValid: check(
      "session_turns_surface_check",
      sql`${table.surface} is null or ${table.surface} in (
        'web', 'slack', 'api_key', 'embedded', 'scheduled', 'agent',
        'voice', 'site', 'automation', 'mcp', 'system'
      )`,
    ),
    // A turn that can still run carries its accepted authority (1941/1942);
    // only settled turns from before v2 authority keep NULL.
    liveSubscriptionAuthority: check(
      "session_turns_live_subscription_authority_check",
      sql`${table.subscriptionAuthority} is not null
        or ${table.status} in ('completed', 'failed', 'cancelled', 'superseded', 'withdrawn_for_edit')`,
    ),
    // The origin and initiator every creation path supplies (1941/1942).
    creationAttribution: check(
      "session_turns_creation_attribution_check",
      sql`${table.source} in ('user', 'scheduled_task', 'api', 'goal', 'system', 'compaction')
        and ${table.initiatorKind} in ('subject', 'service')
        and btrim(${table.initiatorSubjectId}) <> ''
        and jsonb_typeof(${table.initiatorContext}) = 'object'`,
    ),
  }),
);

/** Immutable logical-turn receipt for atomic personal-resource issuance. */
export const turnPersonalResourceAttachmentReceipts = pgTable(
  "turn_personal_resource_attachment_receipts",
  {
    turnId: uuid("turn_id")
      .primaryKey()
      .references(() => sessionTurns.id, { onDelete: "cascade" }),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    initiatingHumanSubjectId: text("initiating_human_subject_id").notNull(),
    ownerOrganizationMembershipId: uuid("owner_organization_membership_id").notNull(),
    membershipAuthorizationRevision: bigint("membership_authorization_revision", {
      mode: "number",
    }).notNull(),
    sessionVisibility: text("session_visibility").notNull(),
    sessionAuthorityEpoch: integer("session_authority_epoch").notNull(),
    grantMode: text("grant_mode").notNull(),
    sharedOutputWarningVersion: integer("shared_output_warning_version").notNull(),
    sharedOutputAcknowledged: boolean("shared_output_acknowledged").notNull(),
    requestDigest: bytea("request_digest").notNull(),
    resourceCount: integer("resource_count").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceTurn: foreignKey({
      name: "turn_personal_resource_attachment_receipts_workspace_turn_fk",
      columns: [table.workspaceId, table.turnId],
      foreignColumns: [sessionTurns.workspaceId, sessionTurns.id],
    }).onDelete("cascade"),
    identity: check(
      "turn_personal_resource_attachment_receipts_identity_chk",
      sql`${table.sessionAuthorityEpoch} > 0
        and octet_length(${table.initiatingHumanSubjectId}) between 1 and 512
        and ${table.membershipAuthorizationRevision} > 0
        and ${table.resourceCount} between 1 and 52
        and ${table.grantMode} in ('once', 'session', 'always')
        and ${table.sessionVisibility} in ('user_private', 'workspace_shared')
        and ${table.sharedOutputWarningVersion} = 1
        and (${table.sessionVisibility} <> 'workspace_shared'
          or ${table.sharedOutputAcknowledged})`,
    ),
  }),
);

/** Exact resource/grant authority frozen on one accepted logical turn. */
export const turnPersonalResourceSnapshots = pgTable(
  "turn_personal_resource_snapshots",
  {
    turnId: uuid("turn_id").notNull(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    resourceKind: text("resource_kind").notNull(),
    resourceId: uuid("resource_id").notNull(),
    resourceVersionId: uuid("resource_version_id"),
    selectionSources: text("selection_sources").array().notNull(),
    action: text("action").notNull(),
    originWorkspaceId: uuid("origin_workspace_id").notNull(),
    ownerOrganizationMembershipId: uuid("owner_organization_membership_id").notNull(),
    membershipAuthorizationRevision: bigint("membership_authorization_revision", {
      mode: "number",
    }).notNull(),
    authorityId: uuid("authority_id").notNull(),
    authorityGeneration: bigint("authority_generation", {
      mode: "number",
    }).notNull(),
    grantId: uuid("grant_id").notNull(),
    grantGeneration: bigint("grant_generation", { mode: "number" }).notNull(),
    grantMode: text("grant_mode").notNull(),
    grantContext: text("grant_context").notNull(),
    grantSessionId: uuid("grant_session_id"),
    grantAuthorityEpoch: integer("grant_authority_epoch"),
    canonicalDelegation: jsonb("canonical_delegation").$type<UserResourceDelegation>().notNull(),
    snapshotDigest: bytea("snapshot_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.turnId, table.resourceKind, table.resourceId],
    }),
    receipt: foreignKey({
      name: "turn_personal_resource_snapshots_receipt_fk",
      columns: [table.turnId],
      foreignColumns: [turnPersonalResourceAttachmentReceipts.turnId],
    }).onDelete("cascade"),
    authority: index("turn_personal_resource_snapshots_authority_idx").on(table.authorityId),
    grant: index("turn_personal_resource_snapshots_grant_idx").on(table.grantId),
    kind: check(
      "turn_personal_resource_snapshots_kind_chk",
      sql`(${table.resourceKind} = 'variable_set'
          and ${table.action} = 'variable_set.use'
          and ${table.resourceVersionId} is null)
        or (${table.resourceKind} = 'rig'
          and ${table.action} = 'rig.use'
          and ${table.resourceVersionId} is not null)
        or (${table.resourceKind} = 'connected_machine'
          and ${table.action} = 'connected_machine.use'
          and ${table.resourceVersionId} is null)`,
    ),
    generations: check(
      "turn_personal_resource_snapshots_generation_chk",
      sql`${table.membershipAuthorizationRevision} > 0
        and ${table.authorityGeneration} > 0
        and ${table.grantGeneration} > 0
        and cardinality(${table.selectionSources}) between 1 and 50`,
    ),
    grantShape: check(
      "turn_personal_resource_snapshots_grant_chk",
      sql`${table.grantMode} in ('once', 'session', 'always')
        and ${table.grantContext} in ('user_private', 'workspace_shared')
        and ((${table.grantMode} = 'always'
            and ${table.grantSessionId} is null
            and ${table.grantAuthorityEpoch} is null)
          or (${table.grantMode} in ('once', 'session')
            and ${table.grantSessionId} = ${table.sessionId}
            and ${table.grantAuthorityEpoch} > 0))`,
    ),
  }),
);

/** One once grant may belong to one accepted logical turn only. */
export const turnPersonalResourceOnceReceipts = pgTable(
  "turn_personal_resource_once_receipts",
  {
    grantId: uuid("grant_id").primaryKey(),
    turnId: uuid("turn_id").notNull(),
    accountId: uuid("account_id").notNull(),
    authorityId: uuid("authority_id").notNull(),
    authorityGeneration: bigint("authority_generation", {
      mode: "number",
    }).notNull(),
    grantGeneration: bigint("grant_generation", { mode: "number" }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    receipt: foreignKey({
      name: "turn_personal_resource_once_receipts_turn_fk",
      columns: [table.turnId],
      foreignColumns: [turnPersonalResourceAttachmentReceipts.turnId],
    }).onDelete("cascade"),
    generations: check(
      "turn_personal_resource_once_receipts_generation_chk",
      sql`${table.authorityGeneration} > 0 and ${table.grantGeneration} > 0`,
    ),
  }),
);

export const sessionTurnAttempts = pgTable(
  "session_turn_attempts",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    executionGeneration: integer("execution_generation").notNull(),
    state: text("state").notNull().default("claimed"),
    outcome: text("outcome"),
    temporalWorkflowId: text("temporal_workflow_id").notNull(),
    temporalWorkflowRunId: text("temporal_workflow_run_id").notNull(),
    temporalActivityId: text("temporal_activity_id").notNull(),
    workerId: text("worker_id"),
    leaseId: text("lease_id"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    verifiedControlRevision: bigint("verified_control_revision", {
      mode: "number",
    }).notNull(),
    // Immutable generic session-tenancy authority admitted with this exact
    // attempt. A later visibility/ownership epoch change fences the attempt;
    // these are snapshots, never live lookups or mutable metadata.
    // Pre-0222 SQL writers may omit these columns; the migration-owned BEFORE
    // INSERT trigger fills them from the exact session row. Current claim
    // writers pass both explicitly, so no client-side default may bypass the
    // trigger and manufacture stale authority.
    authorityEpoch: integer("authority_epoch").notNull(),
    authorityVisibility: text("authority_visibility").notNull(),
    authorityOwnerOrganizationMembershipId: uuid("authority_owner_organization_membership_id"),
    personalResourceProtocolVersion: integer("personal_resource_protocol_version")
      .notNull()
      .default(0),
    // Immutable policy snapshot captured under the session lock at claim.
    mcpApprovalPolicies: jsonb("mcp_approval_policies")
      .$type<Record<string, SessionMcpApprovalPolicy>>()
      .notNull(),
    connectorActionPolicies: jsonb("connector_action_policies")
      .$type<ConnectorActionPolicySnapshotEntry[]>()
      .notNull()
      .default([]),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    // The provider's category and explanation when its safety systems refused
    // this attempt. For people reading the failed chat, so it stays off the
    // `turn.failed` event that agents, webhooks and embeds read.
    providerRefusal: jsonb("provider_refusal").$type<ProviderRefusal>(),
    // The cancelled activity writes this after losing inference, user-visible
    // output, and workspace-persistence authority. Fenced/idempotent cleanup
    // and telemetry may still finish. Temporal activity cancellation or
    // terminalization is transport state only; queue admission and clients use
    // this durable receipt as the physical-quiescence authority.
    quiescedAt: timestamp("quiesced_at", { withTimezone: true }),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "session_turn_attempts_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSession: foreignKey({
      name: "session_turn_attempts_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    workspaceTurn: foreignKey({
      name: "session_turn_attempts_workspace_turn_fk",
      columns: [table.workspaceId, table.turnId],
      foreignColumns: [sessionTurns.workspaceId, sessionTurns.id],
    }).onDelete("restrict"),
    workspaceIdentity: uniqueIndex("session_turn_attempts_workspace_id_uq").on(
      table.workspaceId,
      table.id,
    ),
    ownershipIdentity: uniqueIndex("session_turn_attempts_human_input_owner_uq").on(
      table.accountId,
      table.workspaceId,
      table.sessionId,
      table.turnId,
      table.id,
    ),
    // Followed when a chat is deleted (2191-2201).
    turnLink: index("session_turn_attempts_turn_fk_idx").on(table.workspaceId, table.turnId),
    liveTurn: uniqueIndex("session_turn_attempts_live_turn_uq")
      .on(table.workspaceId, table.turnId)
      .where(sql`${table.state} in ('claimed', 'running')`),
    liveSession: uniqueIndex("session_turn_attempts_live_session_uq")
      .on(table.workspaceId, table.sessionId)
      .where(sql`${table.state} in ('claimed', 'running')`),
    latestSessionAttempt: index("session_turn_attempts_latest_session_idx").on(
      table.workspaceId,
      table.sessionId,
      table.startedAt.desc(),
      table.id.desc(),
    ),
    authorityEpoch: index("session_turn_attempts_authority_epoch_idx").on(
      table.workspaceId,
      table.sessionId,
      table.authorityEpoch,
    ),
    dispatch: uniqueIndex("session_turn_attempts_dispatch_uq").on(
      table.workspaceId,
      table.temporalWorkflowRunId,
      table.temporalActivityId,
    ),
    leaseExpiry: index("session_turn_attempts_lease_expiry_idx")
      .on(table.leaseExpiresAt, table.workspaceId, table.sessionId)
      .where(sql`${table.state} in ('claimed', 'running')`),
    stateValid: check(
      "session_turn_attempts_state_check",
      sql`${table.state} in ('claimed', 'running', 'closed')`,
    ),
    outcomeValid: check(
      "session_turn_attempts_outcome_check",
      sql`${table.outcome} is null or ${table.outcome} in (
        'completed', 'failed', 'cancelled', 'superseded', 'requires_action',
        'waiting_capacity', 'interrupted_recoverable', 'lease_lost_recoverable',
        'pre_cutover_closed'
      )`,
    ),
    closedConsistent: check(
      "session_turn_attempts_closed_check",
      sql`(${table.state} = 'closed' and ${table.outcome} is not null and ${table.closedAt} is not null)
        or (${table.state} <> 'closed' and ${table.outcome} is null and ${table.closedAt} is null)`,
    ),
    authorityEpochValid: check(
      "session_turn_attempts_authority_epoch_check",
      sql`${table.authorityEpoch} is not null
        and ${table.authorityVisibility} is not null
        and ${table.authorityEpoch} > 0`,
    ),
    authorityVisibilityValid: check(
      "session_turn_attempts_authority_visibility_check",
      sql`${table.authorityEpoch} is not null
        and ${table.authorityVisibility} is not null
        and ${table.authorityVisibility} in ('user_private', 'workspace_shared')`,
    ),
    authorityOwnerShape: check(
      "session_turn_attempts_authority_owner_shape_check",
      sql`${table.authorityVisibility} <> 'user_private'
        or ${table.authorityOwnerOrganizationMembershipId} is not null`,
    ),
    authorityOwner: foreignKey({
      name: "session_turn_attempts_authority_owner_fk",
      columns: [table.authorityOwnerOrganizationMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
  }),
);

// Per-turn startup SLO checkpoint ledger (migration 0318). One row per
// (turn, milestone, outcome); the transaction whose
// `insert ... on conflict do nothing returning` returns the row is the
// canonical inserter and the sole metric receipt, so recovery and replay
// conflict without re-reading the turn's session_events. `pre_ledger_history`
// rows seal a turn whose startup predates the ledger.
export const sessionTurnStartupMilestones = pgTable(
  "session_turn_startup_milestones",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    milestone: text("milestone").notNull(),
    outcome: text("outcome").notNull(),
    canonicalSource: text("canonical_source").notNull(),
    eventId: uuid("event_id"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      name: "session_turn_startup_milestones_pkey",
      columns: [table.workspaceId, table.turnId, table.milestone, table.outcome],
    }),
    workspaceAccount: foreignKey({
      name: "session_turn_startup_milestones_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSession: foreignKey({
      name: "session_turn_startup_milestones_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    workspaceTurn: foreignKey({
      name: "session_turn_startup_milestones_workspace_turn_fk",
      columns: [table.workspaceId, table.turnId],
      foreignColumns: [sessionTurns.workspaceId, sessionTurns.id],
    }).onDelete("cascade"),
    workspaceSessionIndex: index("session_turn_startup_milestones_workspace_session_idx").on(
      table.workspaceId,
      table.sessionId,
    ),
    milestoneCheck: check(
      "session_turn_startup_milestones_milestone_chk",
      sql`${table.milestone} in ('queue', 'provider_dispatch', 'first_byte')`,
    ),
    outcomeCheck: check(
      "session_turn_startup_milestones_outcome_chk",
      sql`${table.outcome} in ('completed', 'failed')`,
    ),
    checkpointCheck: check(
      "session_turn_startup_milestones_checkpoint_chk",
      sql`${table.outcome} = 'completed' or ${table.milestone} = 'first_byte'`,
    ),
    canonicalSourceCheck: check(
      "session_turn_startup_milestones_canonical_source_chk",
      sql`(${table.canonicalSource} = 'inserted_event' and ${table.eventId} is not null and ${table.occurredAt} is not null) or (${table.canonicalSource} = 'pre_ledger_history' and ${table.outcome} = 'completed' and ${table.eventId} is null and ${table.occurredAt} is null)`,
    ),
  }),
);

// Credential-free authority captured with the accepted logical turn. Runtime
// credential resolution loads this canonical row by exact turn + tool surface;
// a caller-provided snapshot is never authority.
export const turnConnectionAuthoritySnapshots = pgTable(
  "turn_connection_authority_snapshots",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    serverId: text("server_id").notNull(),
    connectionId: uuid("connection_id").notNull(),
    connectionGeneration: bigint("connection_generation", {
      mode: "number",
    }).notNull(),
    originWorkspaceId: uuid("origin_workspace_id").notNull(),
    providerDomain: text("provider_domain").notNull(),
    connectionKind: text("connection_kind").notNull(),
    authorityScope: text("authority_scope").notNull(),
    authoritySource: text("authority_source").notNull(),
    ownerSubjectId: text("owner_subject_id"),
    ownerOrganizationMembershipId: uuid("owner_organization_membership_id"),
    membershipAuthorizationRevision: bigint("membership_authorization_revision", {
      mode: "number",
    }),
    authorityId: uuid("authority_id"),
    authorityGeneration: bigint("authority_generation", { mode: "number" }),
    grantId: uuid("grant_id"),
    grantGeneration: bigint("grant_generation", { mode: "number" }),
    grantMode: text("grant_mode"),
    grantContext: text("grant_context"),
    grantSessionId: uuid("grant_session_id"),
    grantAuthorityEpoch: integer("grant_authority_epoch"),
    sessionVisibility: text("session_visibility").notNull(),
    sessionAuthorityEpoch: integer("session_authority_epoch").notNull(),
    canonicalSnapshot: jsonb("canonical_snapshot").$type<Record<string, unknown>>().notNull(),
    snapshotDigest: bytea("snapshot_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    identity: primaryKey({ columns: [table.turnId, table.serverId] }),
    turn: foreignKey({
      name: "turn_connection_authority_turn_fk",
      columns: [table.workspaceId, table.turnId],
      foreignColumns: [sessionTurns.workspaceId, sessionTurns.id],
    }).onDelete("cascade"),
    connection: foreignKey({
      name: "turn_connection_authority_connection_fk",
      columns: [table.connectionId],
      foreignColumns: [connections.id],
    }).onDelete("restrict"),
    membership: foreignKey({
      name: "turn_connection_authority_membership_fk",
      columns: [table.ownerOrganizationMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    authority: foreignKey({
      name: "turn_connection_authority_authority_fk",
      columns: [table.authorityId, table.accountId],
      foreignColumns: [
        organizationUserResourceAuthorities.id,
        organizationUserResourceAuthorities.accountId,
      ],
    }).onDelete("restrict"),
    grant: foreignKey({
      name: "turn_connection_authority_grant_fk",
      columns: [table.grantId, table.accountId],
      foreignColumns: [organizationUserResourceGrants.id, organizationUserResourceGrants.accountId],
    }).onDelete("restrict"),
    connectionLookup: index("turn_connection_authority_connection_idx").on(
      table.accountId,
      table.connectionId,
      table.turnId,
      table.serverId,
    ),
    serverValid: check(
      "turn_connection_authority_server_check",
      sql`octet_length(${table.serverId}) between 1 and 256`,
    ),
    generationValid: check(
      "turn_connection_authority_generation_check",
      sql`${table.connectionGeneration} > 0 and ${table.sessionAuthorityEpoch} > 0`,
    ),
  }),
);
