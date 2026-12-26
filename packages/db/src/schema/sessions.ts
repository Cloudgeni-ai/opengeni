import {
  type ClaudeProviderAccountAuthoritySnapshotV1,
  type ConnectionAccountIntent,
  type FirstPartyMcpToolName,
  type McpConnectionAccountBinding,
  type McpPersonalConnectionDelegation,
  type McpServerConnectionRef,
  type PersonalResourceAttachmentIntent,
  type ResolvedAgentConfig,
  type SessionAvatar,
  type SessionEventPayloadTruncation,
  type SessionLink,
  type SessionMcpApprovalPolicy,
  type SessionRemovedRepository,
  type SessionToolPolicy,
  type SessionWaitingOn,
  type VaultPolicy,
  WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  type XaiProviderAccountAuthoritySnapshotV1,
} from "@opengeni/contracts";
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
import { losslessCodecVersion, losslessText } from "../lossless-columns";
import type { StoredSessionAdmissionBlock } from "../session-admission-block";
import { managedAccounts } from "./accounts";
import { organizationMemberships } from "./organizations";
import { workspaces } from "./workspaces";

/** Who asked for a pending context compaction (`sessions.compact_request_trigger`). */
export type CompactRequestTrigger = "operator" | "proactive";

/**
 * A pending tool call's output as its agent.toolCall.output event carries it,
 * bounded on write like the event itself; `truncation` is present only when
 * the bound omitted part of the value.
 */
export type PendingToolCallEventOutput = {
  value: unknown;
  truncation?: SessionEventPayloadTruncation;
};

// A session an owner or admin gave admin access; the row ends when it is removed.
export const sessionAdminAccess = pgTable(
  "session_admin_access",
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
    grantedBySubjectId: text("granted_by_subject_id").notNull(),
    grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
    // When admin access ends by itself (0719); null means no time limit.
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (table) => [index("session_admin_access_account_idx").on(table.accountId)],
);

// A session whose agent makes changes in its own workspace as the person who
// gave it (2282). Its own table: the release before reads every row above as
// full access everywhere.
export const sessionWorkspaceAccess = pgTable(
  "session_workspace_access",
  {
    sessionId: uuid("session_id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    grantedBySubjectId: text("granted_by_subject_id").notNull(),
    grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
    // When it ends by itself; null means no time limit.
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (table) => [
    index("session_workspace_access_account_idx").on(table.accountId),
    foreignKey({
      name: "session_workspace_access_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    foreignKey({
      name: "session_workspace_access_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
  ],
);

// People whose new sessions in a workspace start with full access in it (2283).
export const sessionWorkspaceAccessDefaults = pgTable(
  "session_workspace_access_defaults",
  {
    workspaceId: uuid("workspace_id").notNull(),
    subjectId: text("subject_id").notNull(),
    accountId: uuid("account_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "session_workspace_access_defaults_pkey",
      columns: [table.workspaceId, table.subjectId],
    }),
    index("session_workspace_access_defaults_account_idx").on(table.accountId),
    foreignKey({
      name: "session_workspace_access_defaults_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  ],
);

// One allocation serialization row per organization, workspace, or exact user pool.

// Workspace-shared channels organize root sessions ("workstreams") by work
// type in the rail. Pure organizational metadata: filing a session into a
// channel never affects execution, authority, memory, or history.
export const channels = pgTable(
  "channels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    // The project's avatar (1100), the same shape and bounds as a chat's.
    // Display metadata for people only.
    avatar: jsonb("avatar").$type<SessionAvatar>(),
    pinned: boolean("pinned").notNull().default(false),
    // Explicit user order within the pinned and unpinned project groups.
    sortOrder: integer("sort_order").notNull().default(0),
    // Who sees it (1161): the workspace, or only its owner ("Only me"), like
    // a chat. An Only me project holds only its owner's Only me chats and
    // Sites; the migration owns the rule and the per-audience name indexes.
    visibility: text("visibility")
      .$type<"workspace_shared" | "user_private">()
      .notNull()
      .default("workspace_shared"),
    ownerSubjectId: text("owner_subject_id"),
    // Attribution string: 'user:<subject>' | 'session:<id>' | 'system'.
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // The migration owns the case-insensitive lower(name) uniqueness.
    workspaceIdentity: uniqueIndex("channels_workspace_id_uq").on(table.workspaceId, table.id),
  }),
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("queued"),
    initialMessage: losslessText("initial_message").notNull(),
    initialMessageCodecVersion: losslessCodecVersion("initial_message_codec_version"),
    // Model-visible application context frozen with the winning create. The
    // initial turn copies it into the canonical user message so an idempotent
    // repair cannot adopt a retrying caller's different message context.
    initialModelContext: text("initial_model_context"),
    title: text("title"),
    titleSource: text("title_source"),
    // Display metadata shown with the title (1008): a one-line description and
    // an avatar. Never part of the model's context; copied by forks.
    description: text("description"),
    avatar: jsonb("avatar").$type<SessionAvatar>(),
    // Who the chat waits on, as the agent said (1521). `turnId` is the turn
    // that said it: the wait shows only while that turn is the chat's latest
    // and the chat is idle, so a reply or a new turn clears it.
    waitingOn: jsonb("waiting_on").$type<SessionWaitingOn & { turnId: string | null }>(),
    // The chat's Linked items (1521). NULL means none. Bounded by the contract.
    links: jsonb("links").$type<SessionLink[]>(),
    // Per-session agent persona/system instructions supplied at create (the
    // per-agent-type prompt lever for embedding hosts). NULL ⇒ the session
    // carried none, so the composed agent instructions are byte-identical to a
    // workspace-only persona (no backfill, no behavior change for existing rows).
    // Composed system-level AFTER the workspace agentInstructions; never emitted
    // as a timeline event.
    instructions: text("instructions"),
    // Which vaults the agent may resolve secret references from (0739). The
    // effective policy is this intersected with the parent session's and the
    // agent config's; `{ mode: "all" }` adds no narrowing.
    vaultPolicy: jsonb("vault_policy").$type<VaultPolicy>().notNull().default({ mode: "all" }),
    // Immutable normalized prompt-policy role. This is deliberately separate
    // from workspace membership roles and memory selectors. Existing rows keep
    // NULL and use the bounded metadata.role compatibility fallback at the
    // attempt-snapshot boundary.
    policyRole: text("policy_role"),
    admissionBlock: jsonb("admission_block").$type<StoredSessionAdmissionBlock>(),
    // Immutable timeline-only import identity, never inferred from metadata or
    // a user's mutable session archive preference.
    importedArchiveImportId: text("imported_archive_import_id"),
    importedArchiveImportedAt: timestamp("imported_archive_imported_at", { withTimezone: true }),
    importedArchiveRequestHash: text("imported_archive_request_hash"),
    importedArchiveSubjectId: text("imported_archive_subject_id"),
    importedArchiveNextOffset: integer("imported_archive_next_offset"),
    /** Never move this session's content to the idle-session archive. */
    keepLive: boolean("keep_live").notNull().default(false),
    /** Changeable unattended setting (migration 1111); null defers to the create option. */
    unattendedSetting: text("unattended_setting").$type<
      "unattended" | "attended" | "unattended_by_default"
    >(),
    /**
     * Set once at create when the setting starts the chat unattended
     * (migration 1111); never updated, so the instructions and tools follow
     * how the chat started. Null when it did not.
     */
    startedUnattended: boolean("started_unattended"),
    /** Idle-session archive lifecycle: null (live), archiving, or archived (read-only). */
    contentArchiveState: text("content_archive_state").$type<"archiving" | "archived">(),
    contentArchiveStartedAt: timestamp("content_archive_started_at", { withTimezone: true }),
    contentArchivedAt: timestamp("content_archived_at", { withTimezone: true }),
    /** Archive plan while archiving; verified manifest once archived. */
    contentArchive: jsonb("content_archive").$type<Record<string, unknown>>(),
    contentArchivePurgedAt: timestamp("content_archive_purged_at", { withTimezone: true }),
    /**
     * When the chat was archived for everyone (migration 1213). Its content
     * moves to long-term storage once nothing runs in it; null while live, and
     * on chats the idle archiver stored before this column existed.
     */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /** Who archived the chat; null when the idle archiver did. */
    archiveRequestedBy: text("archive_requested_by"),
    /**
     * When someone last asked to restore the chat's stored content (migration
     * 1261). A stored chat with this set is waiting to be restored; once live
     * again it marks the restore, which counts as activity for the idle period.
     */
    contentRestoreRequestedAt: timestamp("content_restore_requested_at", { withTimezone: true }),
    resources: jsonb("resources").$type<unknown[]>().notNull().default([]),
    // Repositories a person removed from the session (migration 1140); see
    // SessionRemovedRepository. Read with parseSessionRemovedRepositories.
    removedRepositories: jsonb("removed_repositories")
      .$type<SessionRemovedRepository[]>()
      .notNull()
      .default([]),
    // `skills` (the Skill folders the session carries itself) is deliberately
    // not part of this row model; see `sessionSkillColumns` below.
    tools: jsonb("tools").$type<unknown[]>().notNull().default([]),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    // The workspace persona this chat's system prompt is built from, pinned by
    // its first turn (session-prompt-persona.ts); null until then.
    promptWorkspacePersona: jsonb("prompt_workspace_persona").$type<{
      identity: string | null;
      template: string | null;
    } | null>(),
    // Frozen creator fact. This is used for creation attribution and for the
    // idempotent first-turn repair only; later turns capture their own actor.
    createdByKind: text("created_by_kind").notNull().default("service"),
    createdBySubjectId: text("created_by_subject_id").notNull().default("unattributed-legacy"),
    createdByContext: jsonb("created_by_context")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({ backfill: true }),
    // Generic tenancy metadata is additive foundation only. Existing rows are
    // explicitly workspace-shared and have no owner membership, so absent
    // fields can never manufacture user authority.
    ownerOrganizationMembershipId: uuid("owner_organization_membership_id"),
    ownerSubjectId: text("owner_subject_id"),
    visibility: text("visibility").notNull().default("workspace_shared"),
    // Immutable server-derived Site audience. Independent of mutable metadata,
    // reservations, and native member ownership; descendants inherit the binding.
    siteId: uuid("site_id"),
    siteAccessRootId: uuid("site_access_root_id"),
    siteViewerPrincipal: text("site_viewer_principal"),
    siteOwnerSubjectId: text("site_owner_subject_id"),
    createRequestedVisibility: text("create_requested_visibility")
      .notNull()
      .default("workspace_shared"),
    authorityEpoch: integer("authority_epoch").notNull().default(1),
    // Old accepted epochs remain valid across sharing, never across revocation.
    executionAuthorityEpoch: integer("execution_authority_epoch").notNull().default(1),
    // Agent-access scope (migration 0427). Declares how far a live attempt on
    // this session may reach across the workspace and how far peers may reach
    // into it. 'workspace' is the pre-0426 behaviour; 'user' limits reach to
    // sessions carrying the same end-user label; 'session' limits it to the
    // own root tree. Enforced only in the core session-authorization seam.
    agentAccess: text("agent_access").notNull().default("workspace"),
    // Canonical authenticated user for the frozen cross-session agent scope.
    // Independent of per-turn initiating users and historical external labels.
    scopeSubjectId: text("scope_subject_id"),
    // Opaque end-user label (both set or both null). This is a product label
    // used for scoping and filtering, never a subject and never authority.
    endUserSource: text("end_user_source"),
    endUserId: text("end_user_id"),
    // Typed Workspace Memory selector this session's agent reads and writes:
    // 'workspace' | 'user' (end_user:v1:<tuple hash>) | 'session' (root tree) |
    // 'off' (no Memory tools). Frozen at create like the columns above.
    memoryScope: text("memory_scope").notNull().default("workspace"),
    // Independent-copy provenance. A destination may use either visibility and
    // may live in another workspace in the same organization; no live process,
    // credential, grant, or delegation is represented by these facts.
    forkedFromSessionId: uuid("forked_from_session_id"),
    forkedFromAuthorityEpoch: integer("forked_from_authority_epoch"),
    forkedFromVisibility: text("forked_from_visibility"),
    forkedAt: timestamp("forked_at", { withTimezone: true }),
    forkedByOrganizationMembershipId: uuid("forked_by_organization_membership_id"),
    model: text("model").notNull(),
    // Immutable session-default execution policy. Follow-up composer drafts and
    // accepted turns are separate authorities and never mutate these columns.
    reasoningEffort: text("reasoning_effort").notNull(),
    latencyMode: text("latency_mode").notNull(),
    sandboxBackend: text("sandbox_backend").notNull(),
    // The OS this session's box runs. Defaults to 'linux' (today's only OS, so
    // every existing + new row is a behavior-preserving no-op). CHECK-constrained
    // to the SandboxOs enum (linux|macos|windows) in migration 0018.
    sandboxOs: text("sandbox_os").notNull().default("linux"),
    // NULL: the standard size. 'large': the session asked for the larger
    // sandbox, and so does every session sharing its box (1952).
    sandboxSize: text("sandbox_size"),
    // The shared-sandbox group this session's box belongs to. Defaults to the
    // session's OWN id (a singleton group: group === session — today's 1:1
    // behavior). When spawned shared via session_create, set to the PARENT's
    // sandboxGroupId so both run in ONE box. Immutable once set. NOT an FK (the
    // value is this row's id or an ancestor session's id in the same workspace;
    // the live lease row, not a sandbox_groups table, materializes the group).
    // The app generates the uuid and uses it for both id and sandbox_group_id in
    // one insert — it cannot SQL-default to id (id is defaultRandom()).
    sandboxGroupId: uuid("sandbox_group_id").notNull(),
    // The first-class swappable-sandbox POINTER (bring-your-own-compute M2).
    // NULL == "use the session's own group sandbox" (the
    // backward-compat default — every existing/new row is a behavior-preserving
    // no-op). The routing proxy re-reads (active_sandbox_id, active_epoch) PER
    // TOOL CALL to make a Modal<->selfhosted hot-swap seamless. The FK
    // (-> sandboxes(id) ON DELETE SET NULL — a deleted sandbox degrades the
    // pointer to the group default, never dangles) lives in migration 0024, NOT a
    // Drizzle .references() — exactly like parentSessionId below, so the const
    // ordering imposes no forward-reference.
    activeSandboxId: uuid("active_sandbox_id"),
    // The SECOND epoch ABOVE sandbox_leases.lease_epoch, bumped on every swap; an
    // in-flight op fenced by a stale active_epoch retries against the new active
    // sandbox. integer (NOT bigint) — the lease-epoch spike: int8 reads back as a
    // JS string and breaks the strict fence; int4 returns a number.
    activeEpoch: integer("active_epoch").notNull().default(0),
    // The session's effective absolute Connected Machine root. New attaches
    // resolve an optional relative request against the persisted Hello root and
    // write the result through the epoch-fenced setActiveSandbox CAS. Legacy
    // rows may still be null/relative and are resolved at establishment.
    workingDir: text("working_dir"),
    // The rig this session rides + the exact rig version frozen at create time
    // (migration 0047). NULL ⇒ the session rides no rig (today's behavior). FKs
    // (-> rigs(id)/rig_versions(id) ON DELETE SET NULL) live in migration 0047,
    // not Drizzle .references(), because those tables are declared later in this
    // file (forward-reference pattern, same as activeSandboxId). Consumed in M3.
    rigId: uuid("rig_id"),
    rigVersionId: uuid("rig_version_id"),
    // Workspace channel this session is filed under (rail organization only;
    // the rail groups a tree by its ROOT session's channel). Null = unfiled
    // (inbox). ON DELETE SET NULL detaches sessions when a channel is removed.
    channelId: uuid("channel_id").references(() => channels.id, {
      onDelete: "set null",
    }),
    // Non-default first-party MCP token permissions (manager-style sessions);
    // null means the fixed worker default set in @opengeni/runtime.
    firstPartyMcpPermissions: jsonb("first_party_mcp_permissions").$type<string[]>(),
    // Exact model-visible first-party tool selection. All catalogued tools are
    // selected by default; [] intentionally selects no broad-server tools.
    firstPartyMcpTools: jsonb("first_party_mcp_tools").$type<FirstPartyMcpToolName[]>().notNull(),
    // Initial-command staging only. initializeSessionStartAtomically copies
    // this immutable snapshot onto the first turn so create repair survives a
    // crash between the session insert and first-turn transaction. Runtime
    // credential authority must never read this session field.
    initialPersonalConnectionDelegations: jsonb("initial_personal_connection_delegations")
      .$type<McpPersonalConnectionDelegation[]>()
      .notNull()
      .default([]),
    initialMcpAccountBindings: jsonb("initial_mcp_account_bindings").$type<
      McpConnectionAccountBinding[] | null
    >(),
    // Initial-command staging only, copied onto the first turn with the
    // bindings above: the creating person's account intent. Null is reserved
    // for writers that predate account intent.
    initialConnectionAccountIntent: jsonb(
      "initial_connection_account_intent",
    ).$type<ConnectionAccountIntent | null>(),
    // Initial accepted-work staging only. The initializer consumes this inside
    // the same transaction that inserts the first logical turn and grant
    // snapshots; runtime never authorizes from the session field.
    initialPersonalResourceAttachmentIntent: jsonb(
      "initial_personal_resource_attachment_intent",
    ).$type<PersonalResourceAttachmentIntent>(),
    initialXaiProviderAccountAuthoritySnapshot: jsonb(
      "initial_xai_provider_account_authority_snapshot",
    )
      .$type<XaiProviderAccountAuthoritySnapshotV1>()
      .notNull()
      .default(WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1),
    initialClaudeProviderAccountAuthoritySnapshot: jsonb(
      "initial_claude_provider_account_authority_snapshot",
    )
      .$type<ClaudeProviderAccountAuthoritySnapshotV1>()
      .notNull()
      .default(WORKSPACE_CLAUDE_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1),
    // Durable tool-policy origin. Migration 0136 removes the old null/legacy
    // representation so every session has one explicit policy mode.
    toolPolicy: jsonb("tool_policy").$type<SessionToolPolicy>().notNull(),
    // Optimistic-concurrency fence for durable session tool-policy writes.
    toolPolicyVersion: integer("tool_policy_version").notNull().default(1),
    mcpApprovalPolicies: jsonb("mcp_approval_policies")
      .$type<Record<string, SessionMcpApprovalPolicy>>()
      .notNull()
      .default({}),
    // The manager session that spawned this one via session_create. Set only
    // when the creating grant carried a worker-signed sessionId claim (a session
    // spawning a worker); null for direct API creates and scheduled-task runs.
    // When set, this worker's terminal-for-now transitions wake the parent so a
    // manager can orchestrate workers without busy-polling. The migration-owned
    // self-reference uses ON DELETE CASCADE so the explicit quiescent root-tree
    // deletion lifecycle removes the complete hierarchy atomically.
    parentSessionId: uuid("parent_session_id"),
    // Exact parent turn whose worker-signed attempt created this child. This is
    // private immutable authority lineage: child completion copies personal MCP
    // authority from that turn, never from whichever parent turn ran most
    // recently. Null for top-level and legacy child sessions.
    parentTurnId: uuid("parent_turn_id"),
    // Workspace-scoped CREATE idempotency key. NULL means the create carried no
    // key (each such create is independent). When set, the partial unique index
    // below collapses concurrent/retried creates with the same key in the same
    // workspace to a single session row — the dedup that closes the
    // double-submit/double-dispatch stuck-queued bug.
    createIdempotencyKey: text("create_idempotency_key"),
    // Immutable creation-time hierarchy and policy snapshot. These values are
    // populated by the database admission boundary and never re-derived from
    // a live workspace setting for an existing session.
    rootSessionId: uuid("root_session_id").notNull(),
    nestedAgentDepth: integer("nested_agent_depth").notNull(),
    maxNestedAgentDepthOverride: integer("max_nested_agent_depth_override"),
    effectiveMaxNestedAgentDepth: integer("effective_max_nested_agent_depth").notNull(),
    nestedAgentDepthPolicySource: text("nested_agent_depth_policy_source").notNull(),
    nestedAgentDepthPolicySessionId: uuid("nested_agent_depth_policy_session_id"),
    temporalWorkflowId: text("temporal_workflow_id"),
    activeTurnId: uuid("active_turn_id"),
    // Server-owned accepted request governing informational agent input.
    // Advances when a new user/API turn starts, never when it queues.
    executionContextTurnId: uuid("execution_context_turn_id"),
    // Session-scoped out-of-turn wait (`wait_for_input`). The exact declaring
    // turn and absolute deadline are durable PostgreSQL authority; workflow
    // signals and timers only nudge reevaluation. A newer finished turn or a
    // terminal timeout input retires all four fields together.
    inputWaitTurnId: uuid("input_wait_turn_id"),
    inputWaitUntil: timestamp("input_wait_until", { withTimezone: true }),
    inputWaitReason: text("input_wait_reason"),
    inputWaitSetAt: timestamp("input_wait_set_at", { withTimezone: true }),
    // Open connection-card notices the agent waits on (migration 1546): their
    // keys and when the oldest was posted. Both null when none is open.
    // Maintained only by the session_events trigger.
    awaitingConnectionSince: timestamp("awaiting_connection_since", { withTimezone: true }),
    awaitingConnectionKeys: text("awaiting_connection_keys").array(),
    // Actual input tokens reported for the latest authoritative ordinary model
    // call. Compaction/context clearing invalidates it to null; local history
    // estimates must never be stored here.
    lastInputTokens: integer("last_input_tokens"),
    // Operator /compact request flag. The API sets
    // it true; the worker honors it BEFORE the next turn's model call by forcing
    // a compaction, then clears it. A durable flag (not a transient signal) so
    // the trigger survives a worker restart and converges before the next turn.
    compactRequested: boolean("compact_requested").notNull().default(false),
    // Who asked for the pending request (migration 1102): 'operator' for
    // /compact, 'proactive' for the worker's idle checkpoint after a turn that
    // reached the automatic threshold. NULL (older writers) reads as operator.
    // Meaningful only while compactRequested is true.
    compactRequestTrigger: text("compact_request_trigger").$type<CompactRequestTrigger>(),
    queueVersion: integer("queue_version").notNull().default(0),
    queueHeadPosition: bigint("queue_head_position", { mode: "number" }).notNull().default(0),
    queueTailPosition: bigint("queue_tail_position", { mode: "number" }).notNull().default(0),
    directControlState: text("direct_control_state").notNull().default("active"),
    directPauseRevision: bigint("direct_pause_revision", { mode: "number" }),
    subtreeRunOverrideRevision: bigint("subtree_run_override_revision", {
      mode: "number",
    }),
    controlVersion: bigint("control_version", { mode: "number" }).notNull().default(0),
    directControlReason: text("direct_control_reason"),
    directControlChangedBy: text("direct_control_changed_by"),
    directControlChangedAt: timestamp("direct_control_changed_at", {
      withTimezone: true,
    }),
    // Frozen at create: remote_v2 (Codex remote compaction + Codex-only models)
    // or portable (plaintext compaction + free provider switching). Existing
    // rows backfill to portable. CHECK lives in the migration.
    codexCompactionMode: text("codex_compaction_mode").notNull().default("portable"),
    // Frozen at create (migration 0520): whether the optional Jev-backed
    // code_search tool is offered. NULL, as on every older row, means off.
    codeSearchEnabled: boolean("code_search_enabled"),
    // Frozen agent configuration (migration 0559); NULL means a legacy
    // session. Mid-session updates share the tool_policy_version CAS.
    agentConfig: jsonb("agent_config").$type<ResolvedAgentConfig>(),
    // Migration 1244: the agent (agents.id) this chat was started for. No
    // foreign key; recheck the agent on use. Set once from NULL, never
    // changed (sessions_agent_id_immutable); forks copy it, child workers
    // never set it. Unrelated to agentConfig and agentAccess.
    agentId: uuid("agent_id"),
    // The agent revision whose Instructions are in this chat's system prompt.
    // NULL is a legacy chat (instructions already in `instructions`): never
    // add the agent layer to it.
    agentPromptRevision: integer("agent_prompt_revision"),
    // Migration 1924: the automation this chat is a run of, derived by the
    // sessions_scheduled_task_id trigger from metadata.scheduledTaskId when
    // the scheduler started the chat (its creator provenance names the same
    // automation), on every insert and on every update of those columns.
    // Never written directly. A plain
    // column so lookups by automation are leakproof index conditions under
    // row-level security, which `metadata ->> ...` is not.
    scheduledTaskId: text("scheduled_task_id"),
    // Migration 1505: the organization agent version this chat runs (with
    // agentId), the version whose Instructions are in its system prompt (NULL:
    // no agent layer, a worker without shared Instructions) and what the chat
    // changed from the version ({setting: {agent, chat}}). NULL for every
    // other chat.
    agentVersion: integer("agent_version"),
    agentPromptVersion: integer("agent_prompt_version"),
    agentOverrides:
      jsonb("agent_overrides").$type<Record<string, { agent: unknown; chat: unknown }>>(),
    // Migration 1124: hosted web-search records reach the model as runtime
    // input instead of assistant messages. Set once by a worker, never reset.
    searchRecordsAsInput: boolean("search_records_as_input").notNull().default(false),
    // Migration 1513: which base runtime tools every request carries
    // (CURRENT_FIRST_REQUEST_TOOLS_REVISION in @opengeni/contracts). Every
    // older row is 0. A new row starts NULL and its first turn attempt sets it
    // once, before any model request; forks copy their source's value.
    firstRequestToolsRevision: integer("first_request_tools_revision"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    // Top-level xid, assigned by a BEFORE trigger in the original row write.
    // Strings preserve all 64 bits; raw event-only writes do not stamp activity.
    activityXid: customType<{ data: string; driverData: string }>({
      dataType: () => "xid8",
    })("activity_xid")
      .notNull()
      .default(sql`'0'::xid8`),
  },
  (table) => ({
    reasoningEffortValid: check(
      "sessions_reasoning_effort_check",
      sql`${table.reasoningEffort} in ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')`,
    ),
    latencyModeValid: check(
      "sessions_latency_mode_check",
      sql`${table.latencyMode} in ('standard', 'priority', 'fast', 'ultrafast')`,
    ),
    accountIdentity: uniqueIndex("sessions_id_account_idx").on(table.id, table.accountId),
    workspaceIdentity: uniqueIndex("sessions_workspace_id_idx").on(table.workspaceId, table.id),
    // Followed when a chat is deleted (2191-2201).
    depthPolicySessionLink: index("sessions_depth_policy_session_fk_idx")
      .on(table.workspaceId, table.nestedAgentDepthPolicySessionId)
      .where(sql`${table.nestedAgentDepthPolicySessionId} is not null`),
    forkedFromLink: index("sessions_forked_from_fk_idx")
      .on(table.forkedFromSessionId, table.accountId)
      .where(sql`${table.forkedFromSessionId} is not null`),
    workspaceImportedArchive: uniqueIndex("sessions_workspace_imported_archive_idx")
      .on(table.workspaceId, table.importedArchiveImportId)
      .where(sql`${table.importedArchiveImportId} is not null`),
    importedArchiveIdentity: check(
      "sessions_imported_archive_identity_check",
      sql`
      (${table.importedArchiveImportId} is null and ${table.importedArchiveImportedAt} is null
        and ${table.importedArchiveRequestHash} is null and ${table.importedArchiveSubjectId} is null
        and ${table.importedArchiveNextOffset} is null)
      or (${table.importedArchiveImportId} is not null and octet_length(${table.importedArchiveImportId}) between 1 and 800
        and ${table.importedArchiveImportedAt} is not null and ${table.importedArchiveRequestHash} is not null
        and ${table.importedArchiveRequestHash} ~ '^[0-9a-f]{64}$' and ${table.importedArchiveSubjectId} is not null
        and ${table.importedArchiveNextOffset} is not null and ${table.importedArchiveNextOffset} >= 0)`,
    ),
    contentArchiveState: check(
      "sessions_content_archive_state_check",
      sql`
      (${table.contentArchiveState} is null and ${table.contentArchiveStartedAt} is null
        and ${table.contentArchivedAt} is null and ${table.contentArchive} is null
        and ${table.contentArchivePurgedAt} is null)
      or (${table.contentArchiveState} = 'archiving' and ${table.contentArchiveStartedAt} is not null
        and ${table.contentArchivedAt} is null and jsonb_typeof(${table.contentArchive}) = 'object'
        and ${table.contentArchivePurgedAt} is null)
      or (${table.contentArchiveState} = 'archived' and ${table.contentArchiveStartedAt} is not null
        and ${table.contentArchivedAt} is not null and jsonb_typeof(${table.contentArchive}) = 'object'
        and ${table.contentArchive} ? 'sha256')`,
    ),
    contentArchiveSize: check(
      "sessions_content_archive_size_check",
      sql`${table.contentArchive} is null or octet_length(${table.contentArchive}::text) <= 65536`,
    ),
    contentArchiveStateIndex: index("sessions_content_archive_state_idx")
      .on(table.contentArchiveState, table.contentArchiveStartedAt)
      .where(sql`${table.contentArchiveState} is not null`),
    // The idle archive lists live chats in this order and stops at its limit.
    // Stored chats are not in it, so it stays small and changes only when a chat
    // is created, archived or stored, not on ordinary activity.
    archiveCandidates: index("sessions_archive_candidates_idx")
      .on(table.archivedAt, table.createdAt, table.id)
      .where(sql`${table.contentArchiveState} is null`),
    // The session-work reconciler's inventory finds requested compactions and
    // open input waits through this; both are rare at any moment.
    pendingSessionWork: index("sessions_pending_session_work_idx")
      .on(table.workspaceId, table.id)
      .where(sql`${table.compactRequested} or ${table.inputWaitTurnId} is not null`),
    importedArchiveInert: check(
      "sessions_imported_archive_inert_check",
      sql`
      ${table.importedArchiveImportId} is null or
      (${table.status} = 'idle' and ${table.activeTurnId} is null and ${table.temporalWorkflowId} is null and ${table.parentSessionId} is null)`,
    ),
    workspaceCreated: index("sessions_workspace_created_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
    // Model-facing monitoring pages use exact (timestamp,id) keysets. Pages in
    // activity order read session_event_cursors instead.
    //
    // Keep updated_at, activity_xid, status, active_turn_id and
    // last_input_tokens out of every index here, also out of its condition
    // (2145, 2209 to 2212). A turn changes them many times, and PostgreSQL can only
    // update the row in place, without an entry in every index of the table,
    // while no index contains a changed column. New pages keep a quarter free
    // for those updates (fillfactor 75).
    workspaceCreatedId: index("sessions_workspace_created_id_idx").on(
      table.workspaceId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    workspaceCreator: index("sessions_workspace_creator_idx").on(
      table.workspaceId,
      table.createdByKind,
      table.createdBySubjectId,
    ),
    ownerOrganizationMembership: foreignKey({
      name: "sessions_owner_organization_membership_fk",
      columns: [table.ownerOrganizationMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    forkedFromSession: foreignKey({
      name: "sessions_forked_from_session_account_fk",
      columns: [table.forkedFromSessionId, table.accountId],
      foreignColumns: [table.id, table.accountId],
    }).onDelete("restrict"),
    forkedByOrganizationMembership: foreignKey({
      name: "sessions_forked_by_organization_membership_fk",
      columns: [table.forkedByOrganizationMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    visibilityValid: check(
      "sessions_visibility_check",
      sql`${table.visibility} in ('user_private', 'workspace_shared')`,
    ),
    privateOwnerValid: check(
      "sessions_private_owner_check",
      sql`${table.visibility} <> 'user_private' or ${table.ownerOrganizationMembershipId} is not null`,
    ),
    authorityEpochValid: check("sessions_authority_epoch_check", sql`${table.authorityEpoch} > 0`),
    forkProvenanceValid: check(
      "sessions_fork_provenance_check",
      sql`(
          ${table.forkedFromSessionId} is null
          and ${table.forkedFromAuthorityEpoch} is null
          and ${table.forkedFromVisibility} is null
          and ${table.forkedAt} is null
          and ${table.forkedByOrganizationMembershipId} is null
        ) or (
          ${table.forkedFromSessionId} is not null
          and ${table.forkedFromAuthorityEpoch} is not null
          and ${table.forkedFromAuthorityEpoch} > 0
          and ${table.forkedFromVisibility} in ('user_private', 'workspace_shared')
          and ${table.forkedAt} is not null
          and ${table.forkedByOrganizationMembershipId} is not null
        )`,
    ),
    parent: index("sessions_parent_idx").on(table.workspaceId, table.parentSessionId),
    // Routing index: resolve session_id -> sandbox_group_id at every lease entry
    // point and enumerate all sessions in a group for attribution/disclosure.
    sandboxGroup: index("sessions_sandbox_group_idx").on(table.workspaceId, table.sandboxGroupId),
    // Partial unique index: one session per (workspace, create_idempotency_key)
    // when a key is present. The boundary trigger reserves the cross-outcome
    // winner before this source row commits; a losing source insert is
    // suppressed and the domain layer replays the durable winner.
    createIdempotency: uniqueIndex("sessions_workspace_create_idempotency_idx")
      .on(table.workspaceId, table.createIdempotencyKey)
      .where(sql`${table.createIdempotencyKey} is not null`),
    rootDepth: index("sessions_workspace_root_depth_idx").on(
      table.workspaceId,
      table.rootSessionId,
      table.nestedAgentDepth,
    ),
    // Migration 1245 (concurrent): an agent's chats, newest first.
    agent: index("sessions_agent_idx")
      .on(table.workspaceId, table.agentId, table.createdAt.desc())
      .where(sql`${table.agentId} is not null`),
    // Migration 1928 (concurrent): runs of one automation, newest first, for
    // folds in creation order and for reading one automation's runs. Folds in
    // activity order walk runs on the event cursor row instead
    // (session_event_cursors_scheduled_task_activity_idx).
    scheduledTaskCreated: index("sessions_scheduled_task_created_idx")
      .on(table.workspaceId, table.scheduledTaskId, table.createdAt.desc(), table.id.desc())
      .where(sql`${table.scheduledTaskId} is not null`),
    // Migration 2012 (concurrent): automation runs filed in a project, so a
    // folded project page finds its runs without reading the project's chats.
    channelScheduledTask: index("sessions_channel_scheduled_task_idx")
      .on(table.workspaceId, table.channelId, table.scheduledTaskId)
      .where(sql`${table.channelId} is not null and ${table.scheduledTaskId} is not null`),
    // Migration 1244 (NOT VALID; enforced for new and changed rows).
    agentPromptRevisionValid: check(
      "sessions_agent_prompt_revision_check",
      sql`${table.agentPromptRevision} is null
        or (${table.agentPromptRevision} > 0 and ${table.agentId} is not null)`,
    ),
    initialModelContextValid: check(
      "sessions_initial_model_context_check",
      sql`${table.initialModelContext} is null
        or opengeni_private.model_context_value_valid(${table.initialModelContext})`,
    ),
    inputWaitValid: check(
      "sessions_input_wait_check",
      sql`(
          ${table.inputWaitTurnId} is null
          and ${table.inputWaitUntil} is null
          and ${table.inputWaitReason} is null
          and ${table.inputWaitSetAt} is null
        ) or (
          ${table.inputWaitTurnId} is not null
          and ${table.inputWaitUntil} is not null
          and ${table.inputWaitReason} is not null
          and octet_length(btrim(${table.inputWaitReason})) between 1 and 2048
          and ${table.inputWaitSetAt} is not null
        )`,
    ),
  }),
);

/**
 * The Skill columns of `sessions`: the Skill folders a session carries itself
 * (every file's content, often hundreds of kilobytes) are stored once per
 * workspace in `session_skill_sets`, and `skill_set_digest` names the set a
 * session carries (NULL: none, or a row written before migration 1860 whose
 * folders are still inline in `skills`). Children and repeated chats with the
 * same folders share one set. See `session-skill-sets.ts` and
 * docs/session-storage-lifecycle.md, "Session Skill sets".
 *
 * These columns are not part of the `sessions` row model above, so ordinary
 * row reads, `RETURNING` clauses and the per-event session row locks never
 * select them. Read the folders only where they are used (see
 * `sessionRowWithSkillsColumns` and `readSessionSkills`), and write them only
 * through `storeSessionSkills`.
 */
export const sessionSkillColumns = pgTable("sessions", {
  id: uuid("id").primaryKey(),
  accountId: uuid("account_id").notNull(),
  workspaceId: uuid("workspace_id").notNull(),
  skills: jsonb("skills").$type<unknown[]>().notNull().default([]),
  skillSetDigest: text("skill_set_digest"),
});

/**
 * One workspace's distinct session Skill folders, keyed by the SHA-256 of the
 * array's jsonb text (migration 1860). Rows are immutable; a set leaves when
 * the last session naming it is deleted or moves to other folders, or with
 * its workspace.
 */
export const sessionSkillSets = pgTable(
  "session_skill_sets",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    digest: text("digest").notNull(),
    skills: jsonb("skills").$type<unknown[]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      name: "session_skill_sets_pkey",
      columns: [table.workspaceId, table.digest],
    }),
    workspaceAccount: foreignKey({
      name: "session_skill_sets_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    digestValid: check("session_skill_sets_digest_check", sql`${table.digest} ~ '^[0-9a-f]{64}$'`),
  }),
);

/**
 * Sessions a workspace deleted: ids, root and audience, no content. A model
 * call that settles after its chat was deleted still records its usage
 * against the deleted session (1871_deleted_session_usage_identity).
 */
export const deletedSessions = pgTable(
  "deleted_sessions",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    rootSessionId: uuid("root_session_id").notNull(),
    visibility: text("visibility").notNull(),
    ownerOrganizationMembershipId: uuid("owner_organization_membership_id"),
    ownerSubjectId: text("owner_subject_id"),
    siteId: uuid("site_id"),
    siteAccessRootId: uuid("site_access_root_id"),
    siteViewerPrincipal: text("site_viewer_principal"),
    siteOwnerSubjectId: text("site_owner_subject_id"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      name: "deleted_sessions_pkey",
      columns: [table.workspaceId, table.sessionId],
    }),
    workspaceAccount: foreignKey({
      name: "deleted_sessions_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);

/**
 * Turns of deleted sessions, with the funding origin and initiating person
 * they were admitted with, so a late charge is billed as the live turn would
 * have been (1871_deleted_session_usage_identity).
 */
export const deletedSessionTurns = pgTable(
  "deleted_session_turns",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    billingOrigin: text("billing_origin"),
    initiatingHumanSubjectId: text("initiating_human_subject_id"),
  },
  (table) => ({
    pk: primaryKey({
      name: "deleted_session_turns_pkey",
      columns: [table.workspaceId, table.turnId],
    }),
    session: foreignKey({
      name: "deleted_session_turns_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [deletedSessions.workspaceId, deletedSessions.sessionId],
    }).onDelete("cascade"),
    sessionIdx: index("deleted_session_turns_session_idx").on(table.workspaceId, table.sessionId),
  }),
);

/**
 * Keyed fingerprints of saved secrets a session resolved (migration 1921),
 * never a value: a 128-bit HMAC of each value and of its encoded forms, and
 * its length, anchor and tail hash sealed with AES-256-GCM, both keyed from
 * the server key (`key_id` names which). Command output and tool results
 * replace matches with `[redacted secret: label]` (docs/secrets.md, "Secret
 * values in tool output"). Rows are immutable and leave with their session.
 */
export const sessionSecretRedactions = pgTable(
  "session_secret_redactions",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    mac: text("mac").notNull(),
    keyId: text("key_id").notNull(),
    sealed: text("sealed").notNull(),
    label: text("label").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      name: "session_secret_redactions_pkey",
      columns: [table.workspaceId, table.sessionId, table.mac],
    }),
    workspaceAccount: foreignKey({
      name: "session_secret_redactions_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    session: foreignKey({
      name: "session_secret_redactions_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    macValid: check("session_secret_redactions_mac_check", sql`${table.mac} ~ '^[0-9a-f]{32}$'`),
    keyIdValid: check(
      "session_secret_redactions_key_id_check",
      sql`${table.keyId} ~ '^[0-9a-f]{16}$'`,
    ),
    sealedValid: check(
      "session_secret_redactions_sealed_check",
      sql`char_length(${table.sealed}) BETWEEN 1 AND 256`,
    ),
    labelValid: check(
      "session_secret_redactions_label_check",
      sql`char_length(${table.label}) BETWEEN 1 AND 512`,
    ),
  }),
);

// A denied session create is durable evidence, not a mutable session/resource
// artifact. It has its own workspace-scoped idempotency key so retries replay
// the same denial without creating a session or billing/run rows.
export const sessionSpawnDenials = pgTable(
  "session_spawn_denials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    parentSessionId: uuid("parent_session_id"),
    rootSessionId: uuid("root_session_id"),
    currentDepth: integer("current_depth").notNull(),
    attemptedDepth: bigint("attempted_depth", { mode: "number" }).notNull(),
    effectiveMaxNestedAgentDepth: integer("effective_max_nested_agent_depth").notNull(),
    requestedMaxNestedAgentDepthOverride: integer("requested_max_nested_agent_depth_override"),
    policySource: text("policy_source").notNull(),
    policySessionId: uuid("policy_session_id"),
    subjectId: text("subject_id"),
    code: text("code").notNull(),
    idempotencyKey: text("idempotency_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceIdentity: uniqueIndex("session_spawn_denials_workspace_id_uq").on(
      table.workspaceId,
      table.id,
    ),
    workspaceCreated: index("session_spawn_denials_workspace_created_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
    parent: index("session_spawn_denials_parent_idx").on(
      table.workspaceId,
      table.parentSessionId,
      table.createdAt,
    ),
    idempotency: uniqueIndex("session_spawn_denials_workspace_idempotency_idx")
      .on(table.workspaceId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} is not null`),
    workspaceAccount: foreignKey({
      name: "session_spawn_denials_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);

// Per-authenticated-subject session organization and follow-up state. This is
// deliberately a relation instead of session columns: one member's pin,
// acknowledgment, or actively-working label must never affect another member,
// and a session's own activity timestamps must remain agent/runtime truth.
// `subjectId` is the trusted AccessGrant
// subject, which is text because configured/delegated principals are not always
// UUIDs. The account/workspace pair carries the standard forced-RLS boundary.
export const sessionPins = pgTable(
  "session_pins",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    subjectId: text("subject_id").notNull(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    // Keep an unpinned tombstone (pinned=false, pinned_at=null) rather than
    // deleting it. That preserves a monotonic version and prevents an ABA race:
    // a stale client that saw pin version 1 cannot silently overwrite a later
    // unpin+re-pin that would otherwise recreate version 1.
    pinned: boolean("pinned").notNull().default(true),
    pinnedAt: timestamp("pinned_at", { withTimezone: true }).defaultNow(),
    version: integer("version").notNull().default(1),
    // Compare the meaningful event frontier, not the raw durable cursor.
    // Merely opening a route never changes this per-subject fence.
    acknowledgedSequence: integer("acknowledged_sequence").notNull().default(0),
    // A replay at/before this raw event position cannot consume explicit intent.
    // A genuinely newer proven read, or an explicit mark-read, removes it.
    manuallyUnreadThrough: integer("manually_unread_through"),
    activelyWorking: boolean("actively_working").notNull().default(false),
    attentionVersion: integer("attention_version").notNull().default(0),
    archived: boolean("archived").notNull().default(false),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    archiveVersion: integer("archive_version").notNull().default(0),
  },
  (table) => ({
    subjectNonempty: check(
      "session_pins_subject_nonempty",
      sql`length(btrim(${table.subjectId})) > 0`,
    ),
    versionNonnegative: check("session_pins_version_nonnegative", sql`${table.version} >= 0`),
    acknowledgedSequenceFloor: check(
      "session_pins_acknowledged_sequence_floor",
      sql`${table.acknowledgedSequence} >= -1`,
    ),
    attentionVersionNonnegative: check(
      "session_pins_attention_version_nonnegative",
      sql`${table.attentionVersion} >= 0`,
    ),
    archiveVersionNonnegative: check(
      "session_pins_archive_version_nonnegative",
      sql`${table.archiveVersion} >= 0`,
    ),
    archiveStateConsistent: check(
      "session_pins_archive_state_consistent",
      sql`((${table.archived}) and (${table.archivedAt}) is not null) or ((not ${table.archived}) and (${table.archivedAt}) is null)`,
    ),
    stateConsistent: check(
      "session_pins_state_consistent",
      sql`((${table.pinned}) and (${table.pinnedAt}) is not null) or ((not ${table.pinned}) and (${table.pinnedAt}) is null)`,
    ),
    workspaceAccount: foreignKey({
      name: "session_pins_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSession: foreignKey({
      name: "session_pins_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    subjectSession: uniqueIndex("session_pins_subject_workspace_session_idx").on(
      table.subjectId,
      table.workspaceId,
      table.sessionId,
    ),
    sessionSubject: index("session_pins_session_subject_idx").on(table.sessionId, table.subjectId),
    subjectPinned: index("session_pins_workspace_subject_pinned_idx").on(
      table.workspaceId,
      table.subjectId,
      table.pinned,
      table.pinnedAt.desc(),
      table.sessionId.desc(),
    ),
    subjectArchived: index("session_pins_workspace_subject_archived_idx").on(
      table.workspaceId,
      table.subjectId,
      table.archived,
      table.archivedAt.desc(),
      table.sessionId.desc(),
    ),
  }),
);

// Rolling-compatibility storage for pre-keyset session-list cursors. New page
// one reads freeze the committed workspace activity revision in an opaque
// updated_at/id keyset and create no row here. Old API replicas and cursors may
// retain an already-ordered id array for its short TTL, so current replicas keep
// reading, visibility-stripping, member-cleaning, and reaping those rows until
// the compatibility table is retired by a later migration.
export const sessionListSnapshots = pgTable(
  "session_list_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    subjectId: text("subject_id").notNull(),
    parentSessionFilter: text("parent_session_filter").notNull().default("all"),
    search: text("search"),
    archiveMode: text("archive_mode").$type<"active" | "archived">().notNull().default("active"),
    ordinarySessionIds: uuid("ordinary_session_ids")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "session_list_snapshots_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    subjectNonempty: check(
      "session_list_snapshots_subject_nonempty",
      sql`length(btrim(${table.subjectId})) > 0`,
    ),
    parentFilterValid: check(
      "session_list_snapshots_parent_filter_valid",
      sql`${table.parentSessionFilter} = 'all' or ${table.parentSessionFilter} = 'null' or ${table.parentSessionFilter} ~ '^[0-9a-fA-F-]{36}$'`,
    ),
    searchLength: check(
      "session_list_snapshots_search_length",
      sql`${table.search} is null or length(${table.search}) <= 200`,
    ),
    archiveModeValid: check(
      "session_list_snapshots_archive_mode_valid",
      sql`${table.archiveMode} in ('active', 'archived')`,
    ),
    workspaceExpiry: index("session_list_snapshots_workspace_expiry_idx").on(
      table.workspaceId,
      table.subjectId,
      table.expiresAt,
    ),
    expiryReaper: index("session_list_snapshots_expiry_reaper_idx").on(table.expiresAt, table.id),
  }),
);

export const sessionMcpServers = pgTable(
  "session_mcp_servers",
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
    serverId: text("server_id").notNull(),
    name: text("name"),
    url: text("url").notNull(),
    allowedTools: jsonb("allowed_tools").$type<string[]>(),
    timeoutMs: integer("timeout_ms"),
    cacheToolsList: boolean("cache_tools_list").notNull().default(false),
    // Human-approval policy: `true` = every tool requires approval, a string[] of
    // UNPREFIXED tool names = only those require it, null/absent = auto-run.
    requireApproval: jsonb("require_approval").$type<boolean | string[]>(),
    // Non-secret pointer resolved at request time by the standalone broker or
    // an embedding host. Unlike headersEncrypted, this is safe to project.
    connectionRef: jsonb("connection_ref").$type<McpServerConnectionRef>(),
    // Map of header name -> AES-GCM ciphertext. Values are decrypted only by the
    // worker's run-preparation path and never returned by API helpers.
    headersEncrypted: jsonb("headers_encrypted")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    credentialVersion: integer("credential_version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sessionServer: uniqueIndex("session_mcp_servers_session_server_idx").on(
      table.workspaceId,
      table.sessionId,
      table.serverId,
    ),
    session: index("session_mcp_servers_session_idx").on(table.workspaceId, table.sessionId),
  }),
);
