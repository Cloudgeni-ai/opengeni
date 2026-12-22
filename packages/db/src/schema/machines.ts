import { sql } from "drizzle-orm";
import {
  bigint,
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
import { managedAccounts } from "./accounts";
import { organizationUserResourceAuthorities } from "./resource-authority";
import { workspaces } from "./workspaces";

// ============================================================================
// Bring-your-own-compute (M2): first-class swappable sandboxes + enrollment +
// metrics (migration 0024). The session→box
// binding becomes a per-session mutable, epoch-fenced active_sandbox_id pointer
// (declared on sessions above) that the routing proxy resolves PER TOOL CALL.

// The lifecycle/enum domains, exported so the query layer + the migration share
// ONE source of truth for each CHECK.
export const enrollmentExposureValues = ["whole-machine"] as const;

export const enrollmentStatusValues = ["active", "revoked"] as const;

export const enrollmentKindValues = ["machine", "sandbox"] as const;

export const enrollmentOsValues = ["linux", "macos", "windows"] as const;

export const sandboxKindValues = ["modal", "selfhosted"] as const;

export const agentUpdateStatusValues = [
  "requested",
  "accepted",
  "waiting_for_idle",
  "downloading",
  "verifying",
  "applying",
  "restarting",
  "succeeded",
  "failed",
] as const;

// One row per registered machine. The agent's ed25519 PUBLIC key IS the machine
// identity (the NATS control-plane subject the agent subscribes to maps to it).
// exposure is the loudly-consented access mode; has_display/allow_screen_control
// are the desktop/computer-use consent bits (default false — opt-in). status is
// the active|revoked lifecycle; last_seen_at the heartbeat liveness cursor the
// Machines dashboard renders online/reconnecting/offline from.
export const enrollments = pgTable(
  "enrollments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    authorityScope: text("authority_scope").notNull().default("workspace"),
    authorityId: uuid("authority_id"),
    ownerOrganizationMembershipId: uuid("owner_organization_membership_id"),
    originWorkspaceId: uuid("origin_workspace_id"),
    generation: bigint("generation", { mode: "number" }).notNull().default(1),
    // Where an organization machine works besides the workspace it was
    // connected from (migration 1190): every shared workspace (null) or the
    // listed ones, and members' Personal workspaces when the switch is on.
    // Unused for workspace and personal machines.
    allowedWorkspaceIds: uuid("allowed_workspace_ids").array(),
    allowPersonalWorkspaces: boolean("allow_personal_workspaces").notNull().default(true),
    allowManagedWorkspaces: boolean("allow_managed_workspaces").notNull().default(false),
    // 'machine' is a Connected Machine. 'sandbox' is the agent inside one
    // Opengeni compute sandbox (migration 0858): bound to its sandbox group,
    // reached through the agent gateway, with no key or bearer, and never
    // listed, offered, attached or granted as a machine.
    kind: text("kind", { enum: enrollmentKindValues }).notNull().default("machine"),
    sandboxGroupId: uuid("sandbox_group_id"),
    // The highest owner epoch the agent gateway accepted for a sandbox
    // enrollment; null for machines.
    linkEpoch: bigint("link_epoch", { mode: "number" }),
    // The agent's ed25519 public key (the machine identity). Null exactly for
    // sandbox enrollments, which hold no credential.
    pubkey: text("pubkey"),
    exposure: text("exposure", { enum: enrollmentExposureValues })
      .notNull()
      .default("whole-machine"),
    hasDisplay: boolean("has_display").notNull().default(false),
    // Refreshed from every connect Hello (Capabilities.op_stream); false for
    // agents predating the op-stream engine.
    opStream: boolean("op_stream").notNull().default(false),
    // When the machine has a display it CANNOT capture (macOS Screen Recording / TCC
    // not granted), the agent reports has_display=false AND a human, actionable reason
    // here (e.g. "grant Screen Recording in System Settings"). NULL means capture is
    // permitted (has_display=true) or the machine is genuinely headless — the reason
    // distinguishes "display present but capture not granted" from plain "no display"
    // so the Machines dashboard / VM picker can surface the specific hint. Refreshed
    // from every connect Hello alongside has_display.
    desktopUnavailableReason: text("desktop_unavailable_reason"),
    allowScreenControl: boolean("allow_screen_control").notNull().default(false),
    // Optional per-connection command policy. NULL is the unrestricted default.
    // Values remain within JavaScript's exact-integer wire range; local runner and
    // ancestor host policy may only tighten them at execution.
    operationMemoryMaxBytes: bigint("operation_memory_max_bytes", {
      mode: "number",
    }),
    operationMemoryHighBytes: bigint("operation_memory_high_bytes", {
      mode: "number",
    }),
    operationCpuMaxMillicores: bigint("operation_cpu_max_millicores", {
      mode: "number",
    }),
    operationPolicyRevision: integer("operation_policy_revision").notNull().default(0),
    operationPolicyUpdatedAt: timestamp("operation_policy_updated_at", {
      withTimezone: true,
    }),
    status: text("status", { enum: enrollmentStatusValues }).notNull().default("active"),
    // Credential-family fence. Existing rows/migration-era bearers are generation
    // 1; every successful re-enrollment increments this atomically before a new
    // bearer is signed. Auth and self-revoke require an exact row/claim match.
    credentialGeneration: integer("credential_generation").notNull().default(1),
    // One live runner instance owns this enrollment's data-plane address at a
    // time. Auth-callout claims/renews the lease before NATS grants a connection;
    // every operational subject includes the instance id, so an older still-open
    // socket cannot receive work after a successor claims authority.
    connectionInstanceId: text("connection_instance_id"),
    connectionGeneration: integer("connection_generation").notNull().default(0),
    connectionLeaseExpiresAt: timestamp("connection_lease_expires_at", {
      withTimezone: true,
    }),
    // Durable diagnostics for valid cloned credentials / duplicate daemons that
    // were blocked while another process held the live authority lease.
    connectionDuplicateDeniedCount: integer("connection_duplicate_denied_count")
      .notNull()
      .default(0),
    connectionDuplicateDeniedAt: timestamp("connection_duplicate_denied_at", {
      withTimezone: true,
    }),
    os: text("os", { enum: enrollmentOsValues }).notNull().default("linux"),
    arch: text("arch").notNull().default("x86_64"),
    // Exact absolute launch root reported by the authoritative runner Hello.
    // Null means no current runner has supplied a usable root yet.
    workspaceRoot: text("workspace_root"),
    // Heartbeat liveness cursor. Null until the first connect.
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    // Clean going-offline marker (migration 0049). Set when the machine announces a
    // typed GoingOffline (user-stop / self-update / host-shutdown); the liveness
    // derivation reads an un-cleared marker as OFFLINE immediately, regardless of a
    // still-fresh last_seen. Any newer liveness signal (a reconnect Hello or a
    // fresher heartbeat via touchEnrollmentLastSeen) clears BOTH back to NULL. NULL
    // (the default) ⇒ no goodbye pending — today's last_seen-aging behavior.
    wentOfflineAt: timestamp("went_offline_at", { withTimezone: true }),
    wentOfflineReason: text("went_offline_reason"),
    // Exact running build + negotiated capability truth, refreshed from the
    // authoritative process Hello. Null means an older agent has not reported it.
    agentVersion: text("agent_version"),
    agentBinarySha256: text("agent_binary_sha256"),
    agentUpdateChannel: text("agent_update_channel", {
      enum: ["stable", "beta"] as const,
    }),
    agentCapabilities: jsonb("agent_capabilities")
      .$type<Record<string, boolean>>()
      .notNull()
      .default({}),
    // One current/most-recent self-update. The accepting connection coordinates
    // fence every progress write; a successor Hello is the only success signal.
    agentUpdateOperationId: uuid("agent_update_operation_id"),
    agentUpdateStatus: text("agent_update_status", {
      enum: agentUpdateStatusValues,
    }),
    agentUpdateTargetVersion: text("agent_update_target_version"),
    agentUpdateExpectedBinarySha256: text("agent_update_expected_binary_sha256"),
    agentUpdateErrorCode: text("agent_update_error_code"),
    agentUpdateBlockers: jsonb("agent_update_blockers")
      .$type<Array<{ kind: string; count: number }>>()
      .notNull()
      .default([]),
    agentUpdateRetryable: boolean("agent_update_retryable").notNull().default(false),
    agentUpdateRolledBack: boolean("agent_update_rolled_back").notNull().default(false),
    agentUpdateConnectionInstanceId: text("agent_update_connection_instance_id"),
    agentUpdateConnectionGeneration: integer("agent_update_connection_generation"),
    agentUpdateRequestedAt: timestamp("agent_update_requested_at", {
      withTimezone: true,
    }),
    agentUpdateUpdatedAt: timestamp("agent_update_updated_at", {
      withTimezone: true,
    }),
    agentUpdateCompletedAt: timestamp("agent_update_completed_at", {
      withTimezone: true,
    }),
    /** When the current run of unsuccessful updates first postponed the
     * update for managed browsers in use; bounds that wait (migration 1270). */
    agentUpdateBrowsersWaitSince: timestamp("agent_update_browsers_wait_since", {
      withTimezone: true,
    }),
    /** Attempts of the current run for the current target that failed for a
     * reason other than a busy machine, before the current operation.
     * Automatic retries back off from it (migration 1270). */
    agentUpdateFailedAttempts: integer("agent_update_failed_attempts").notNull().default(0),
    /** The announced time at which an automatic update closes an older
     * agent's managed browsers; kept through busy refusals (migration 1270). */
    agentUpdateBrowsersCloseAt: timestamp("agent_update_browsers_close_at", {
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // One enrollment identity per authority boundary and pubkey. Revocation keeps
    // the identity so a re-enroll can reactivate the same durable row.
    workspacePubkey: uniqueIndex("enrollments_workspace_pubkey_idx")
      .on(table.workspaceId, table.pubkey)
      .where(sql`${table.authorityScope} = 'workspace'`),
    organizationPubkey: uniqueIndex("enrollments_organization_pubkey_idx")
      .on(table.accountId, table.pubkey)
      .where(sql`${table.authorityScope} = 'organization'`),
    // A person's machine: one enrollment per workspace it was connected from,
    // and at most one of them live (0996).
    userWorkspacePubkey: uniqueIndex("enrollments_user_workspace_pubkey_idx")
      .on(table.accountId, table.ownerOrganizationMembershipId, table.pubkey, table.workspaceId)
      .where(sql`${table.authorityScope} = 'user'`),
    userActivePubkey: uniqueIndex("enrollments_user_active_pubkey_idx")
      .on(table.accountId, table.ownerOrganizationMembershipId, table.pubkey)
      .where(sql`${table.authorityScope} = 'user' and ${table.status} = 'active'`),
    // List a workspace's ACTIVE machines without scanning revoked rows.
    workspaceStatus: index("enrollments_workspace_status_idx").on(table.workspaceId, table.status),
    sandboxGroup: index("enrollments_sandbox_group_idx")
      .on(table.workspaceId, table.sandboxGroupId)
      .where(sql`${table.kind} = 'sandbox'`),
    kindValid: check("enrollments_kind_check", sql`${table.kind} in ('machine', 'sandbox')`),
    sandboxBinding: check(
      "enrollments_sandbox_binding_check",
      sql`(${table.kind} = 'machine' and ${table.sandboxGroupId} is null
          and ${table.pubkey} is not null and ${table.linkEpoch} is null)
        or (${table.kind} = 'sandbox' and ${table.sandboxGroupId} is not null
          and ${table.pubkey} is null and ${table.authorityScope} = 'workspace')`,
    ),
    authorityShape: check(
      "enrollments_authority_shape_check",
      sql`(
        ${table.authorityScope} in ('organization', 'workspace')
        and ${table.authorityId} is null
        and ${table.ownerOrganizationMembershipId} is null
      ) or (
        ${table.authorityScope} = 'user'
        and ${table.authorityId} is not null
        and ${table.ownerOrganizationMembershipId} is not null
      )`,
    ),
    authorityScopeValid: check(
      "enrollments_authority_scope_check",
      sql`${table.authorityScope} in ('organization', 'workspace', 'user')`,
    ),
    generationPositive: check("enrollments_generation_check", sql`${table.generation} > 0`),
    authority: foreignKey({
      name: "enrollments_authority_fk",
      columns: [table.authorityId, table.accountId, table.ownerOrganizationMembershipId],
      foreignColumns: [
        organizationUserResourceAuthorities.id,
        organizationUserResourceAuthorities.accountId,
        organizationUserResourceAuthorities.organizationMembershipId,
      ],
    }).onDelete("restrict"),
    connectionAuthorityShape: check(
      "enrollments_connection_authority_shape_chk",
      sql`(${table.connectionInstanceId} is null and ${table.connectionLeaseExpiresAt} is null)
        or (${table.connectionInstanceId} is not null
          and length(${table.connectionInstanceId}) between 1 and 128
          and ${table.connectionLeaseExpiresAt} is not null)`,
    ),
    connectionGenerationNonnegative: check(
      "enrollments_connection_generation_chk",
      sql`${table.connectionGeneration} >= 0`,
    ),
    operationMemoryMaxShape: check(
      "enrollments_operation_memory_max_shape_chk",
      sql`${table.operationMemoryMaxBytes} is null or (${table.operationMemoryMaxBytes} > 0 and ${table.operationMemoryMaxBytes} <= 9007199254740991)`,
    ),
    operationMemoryHighShape: check(
      "enrollments_operation_memory_high_shape_chk",
      sql`${table.operationMemoryHighBytes} is null or (${table.operationMemoryHighBytes} > 0 and ${table.operationMemoryHighBytes} <= 9007199254740991)`,
    ),
    operationMemoryOrder: check(
      "enrollments_operation_memory_order_chk",
      sql`${table.operationMemoryMaxBytes} is null or ${table.operationMemoryHighBytes} is null or ${table.operationMemoryHighBytes} <= ${table.operationMemoryMaxBytes}`,
    ),
    operationCpuShape: check(
      "enrollments_operation_cpu_shape_chk",
      sql`${table.operationCpuMaxMillicores} is null or ${table.operationCpuMaxMillicores} between 1 and 4294967295`,
    ),
    operationPolicyRevisionNonnegative: check(
      "enrollments_operation_policy_revision_chk",
      sql`${table.operationPolicyRevision} >= 0`,
    ),
    agentBinarySha256Shape: check(
      "enrollments_agent_binary_sha256_chk",
      sql`${table.agentBinarySha256} is null or ${table.agentBinarySha256} ~ '^[0-9a-f]{64}$'`,
    ),
    agentUpdateChannelShape: check(
      "enrollments_agent_update_channel_chk",
      sql`${table.agentUpdateChannel} is null or ${table.agentUpdateChannel} in ('stable', 'beta')`,
    ),
    agentUpdateExpectedBinarySha256Shape: check(
      "enrollments_agent_update_expected_binary_sha256_chk",
      sql`${table.agentUpdateExpectedBinarySha256} is null or ${table.agentUpdateExpectedBinarySha256} ~ '^[0-9a-f]{64}$'`,
    ),
    agentUpdateStateShape: check(
      "enrollments_agent_update_state_shape_chk",
      sql`(
        (${table.agentUpdateOperationId} is null
          and ${table.agentUpdateStatus} is null
          and ${table.agentUpdateTargetVersion} is null
          and ${table.agentUpdateConnectionInstanceId} is null
          and ${table.agentUpdateConnectionGeneration} is null
          and ${table.agentUpdateRequestedAt} is null
          and ${table.agentUpdateUpdatedAt} is null)
        or
        (${table.agentUpdateOperationId} is not null
          and ${table.agentUpdateStatus} in (
            'requested', 'accepted', 'waiting_for_idle', 'downloading', 'verifying',
            'applying', 'restarting', 'succeeded', 'failed'
          )
          and ${table.agentUpdateTargetVersion} is not null
          and ${table.agentUpdateConnectionInstanceId} is not null
          and ${table.agentUpdateConnectionGeneration} is not null
          and ${table.agentUpdateConnectionGeneration} >= 0
          and ${table.agentUpdateRequestedAt} is not null
          and ${table.agentUpdateUpdatedAt} is not null)
      )`,
    ),
    connectionDuplicateDeniedCountNonnegative: check(
      "enrollments_connection_duplicate_denied_count_chk",
      sql`${table.connectionDuplicateDeniedCount} >= 0`,
    ),
  }),
);

// One durable receipt per workspace-authorized connected-machine removal
// request. The enrollment row remains the lifecycle truth; this table preserves
// the exact idempotency key, request fingerprint, and terminal result so a lost
// response can be replayed without re-running dependency checks or mutating a
// different enrollment that happens to share the same display name.
export const machineRemovalOperationOutcomeValues = [
  "removed",
  "already_removed",
  "blocked",
] as const;

export const machineRemovalOperations = pgTable(
  "machine_removal_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    enrollmentId: uuid("enrollment_id")
      .notNull()
      .references(() => enrollments.id, { onDelete: "restrict" }),
    operationKey: text("operation_key").notNull(),
    requestFingerprint: text("request_fingerprint").notNull(),
    outcome: text("outcome", {
      enum: machineRemovalOperationOutcomeValues,
    }).notNull(),
    result: jsonb("result").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "machine_removal_operations_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceOperation: uniqueIndex("machine_removal_operations_workspace_operation_uq").on(
      table.workspaceId,
      table.operationKey,
    ),
    workspaceIdentity: uniqueIndex("machine_removal_operations_workspace_id_uq").on(
      table.workspaceId,
      table.id,
    ),
    enrollmentTimeline: index("machine_removal_operations_enrollment_created_idx").on(
      table.workspaceId,
      table.enrollmentId,
      table.createdAt,
    ),
    requestFingerprintValid: check(
      "machine_removal_operations_request_fingerprint_chk",
      sql`${table.requestFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    operationKeyValid: check(
      "machine_removal_operations_operation_key_chk",
      sql`length(btrim(${table.operationKey})) between 1 and 200
        and ${table.operationKey} = btrim(${table.operationKey})`,
    ),
  }),
);

// The OAuth 2.0 device-authorization (RFC 8628) PENDING request (M5, migration
// 0025 / enrollment + §18 LOUD consent). An agent's `enroll` starts
// a flow (POST /enrollments/device/start) → one short-TTL, single-use row keyed by
// an opaque `device_code` (the agent polls with) + a short `user_code` (the user
// types at the approve page). The user (workspace-membership / workspace:admin
// gated) approves it (POST /enrollments/device/approve), which records WHO
// (subject + label) consented WHEN (approved_at) to WHAT (whole-machine mandatory +
// screen-control per allow_screen_control) and stamps the resulting enrollment_id /
// sandbox_id. The agent then polls (POST /enrollments/device/poll) and the approved
// row yields the EnrollmentCredentials. State machine: pending → approved | denied;
// a pending row past expires_at is EXPIRED; once the agent has polled an approved
// row its credentials, the row flips to consumed (single-use). NOT a long-lived
// record — a retention sweep prunes terminal rows; the durable identity is the
// `enrollments` row the approve produced.
export const deviceEnrollmentStatusValues = ["pending", "approved", "denied", "consumed"] as const;

export const deviceEnrollmentRequests = pgTable(
  "device_enrollment_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The opaque code the agent polls with (unguessable, single-use). Unique.
    deviceCode: text("device_code").notNull(),
    // The short human-typed code (e.g. "WDJB-MJHT"). Unique among LIVE (pending)
    // rows via a partial unique index so a recycled code never collides with a
    // terminal row.
    userCode: text("user_code").notNull(),
    // The workspace this request was started for (resolved from the deployment-edge
    // request context — the agent presents the access key, the flow binds to the
    // single managed workspace OR a workspace hint). account_id rides along for RLS.
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // The agent's ed25519 public key (the machine identity the enrollment binds to).
    pubkey: text("pubkey").notNull(),
    os: text("os", { enum: enrollmentOsValues }).notNull().default("linux"),
    arch: text("arch").notNull().default("x86_64"),
    machineName: text("machine_name"),
    // The exposure the agent REQUESTED (whole-machine in v1; loudly consented at
    // approve). Mirrors the enrollment column domain.
    requestedExposure: text("requested_exposure", {
      enum: enrollmentExposureValues,
    })
      .notNull()
      .default("whole-machine"),
    // The agent CAN offer a display (a real screen / Xvfb is available) — gates
    // whether screen-control consent is even meaningful. has_display on the
    // resulting enrollment is derived from this.
    canOfferDisplay: boolean("can_offer_display").notNull().default(false),
    // The agent REQUESTS screen control (computer-use). The user's allow_screen_control
    // at approve is the AUTHORITATIVE consent; this is only the agent's request.
    requestsScreenControl: boolean("requests_screen_control").notNull().default(false),
    status: text("status", { enum: deviceEnrollmentStatusValues }).notNull().default("pending"),
    // ── LOUD CONSENT capture (who/when/what), stamped at approve ──────────────
    approvedBySubjectId: text("approved_by_subject_id"),
    approvedBySubjectLabel: text("approved_by_subject_label"),
    // The user's screen-control consent decision (whole-machine is mandatory at
    // approve; screen-control is opt-in per this flag).
    allowScreenControl: boolean("allow_screen_control").notNull().default(false),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    // The enrollment + sandbox the approve produced (acceptance #2: an enrollment
    // row AND a sandbox row appear). Null until approved.
    enrollmentId: uuid("enrollment_id").references(() => enrollments.id, {
      onDelete: "set null",
    }),
    sandboxId: uuid("sandbox_id").references(() => sandboxes.id, {
      onDelete: "set null",
    }),
    // The short-TTL expiry; a pending row past this is EXPIRED on poll.
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // The device_code is the agent's poll key — globally unique + indexed.
    deviceCode: uniqueIndex("device_enrollment_requests_device_code_idx").on(table.deviceCode),
    // The user_code must be unique among LIVE (pending) rows so the approve lookup
    // is unambiguous; a terminal row's code may be recycled.
    userCodePending: uniqueIndex("device_enrollment_requests_user_code_pending_idx")
      .on(table.userCode)
      .where(sql`${table.status} = 'pending'`),
    workspaceCreated: index("device_enrollment_requests_workspace_created_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
    expires: index("device_enrollment_requests_expires_idx").on(table.expiresAt),
  }),
);

// The first-class NAMED sandbox a session's active_sandbox_id points AT. kind
// discriminates the backend the routing proxy resolves to: 'modal' (cloud box,
// NULL enrollment_id) or 'selfhosted' (a user's machine, enrollment_id -> the
// enrollment it lives on). The selfhosted-needs-enrollment invariant is pinned by
// the sandboxes_selfhosted_enrollment_chk CHECK in migration 0024. enrollment_id
// is ON DELETE SET NULL so deleting an enrollment never cascade-kills a sandbox a
// session might still point at (the routing layer surfaces agent_offline instead).
export const sandboxes = pgTable(
  "sandboxes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: sandboxKindValues }).notNull(),
    name: text("name").notNull(),
    enrollmentId: uuid("enrollment_id").references(() => enrollments.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceCreated: index("sandboxes_workspace_created_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
    enrollment: index("sandboxes_enrollment_idx")
      .on(table.enrollmentId)
      .where(sql`${table.enrollmentId} is not null`),
  }),
);

// Last-sample upsert: ONE row per enrollment, overwritten on every sample (the
// PK on enrollment_id is the ON CONFLICT target). The §10.7 signals; nullable
// where a platform/sample may not provide it (no GPU, headless).
export const machineMetricsLatest = pgTable(
  "machine_metrics_latest",
  {
    enrollmentId: uuid("enrollment_id")
      .primaryKey()
      .references(() => enrollments.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    cpuPercent: numeric("cpu_percent").$type<number>(),
    load1: numeric("load1").$type<number>(),
    load5: numeric("load5").$type<number>(),
    load15: numeric("load15").$type<number>(),
    memUsedBytes: bigint("mem_used_bytes", { mode: "number" }),
    memTotalBytes: bigint("mem_total_bytes", { mode: "number" }),
    diskUsedBytes: bigint("disk_used_bytes", { mode: "number" }),
    diskTotalBytes: bigint("disk_total_bytes", { mode: "number" }),
    gpuUtilPercent: numeric("gpu_util_percent").$type<number>(),
    gpuMemUsedBytes: bigint("gpu_mem_used_bytes", { mode: "number" }),
    gpuMemTotalBytes: bigint("gpu_mem_total_bytes", { mode: "number" }),
    contention: numeric("contention").$type<number>(),
    sampledAt: timestamp("sampled_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspace: index("machine_metrics_latest_workspace_idx").on(table.workspaceId),
  }),
);

// Append-only downsampled history (~1/min per enrollment, retained N days). Same
// signal columns as _latest. The (enrollment_id, sampled_at) index serves the
// dashboard time-range read AND the (later) retention sweep.
export const machineMetricsSeries = pgTable(
  "machine_metrics_series",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    enrollmentId: uuid("enrollment_id")
      .notNull()
      .references(() => enrollments.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    cpuPercent: numeric("cpu_percent").$type<number>(),
    load1: numeric("load1").$type<number>(),
    load5: numeric("load5").$type<number>(),
    load15: numeric("load15").$type<number>(),
    memUsedBytes: bigint("mem_used_bytes", { mode: "number" }),
    memTotalBytes: bigint("mem_total_bytes", { mode: "number" }),
    diskUsedBytes: bigint("disk_used_bytes", { mode: "number" }),
    diskTotalBytes: bigint("disk_total_bytes", { mode: "number" }),
    gpuUtilPercent: numeric("gpu_util_percent").$type<number>(),
    gpuMemUsedBytes: bigint("gpu_mem_used_bytes", { mode: "number" }),
    gpuMemTotalBytes: bigint("gpu_mem_total_bytes", { mode: "number" }),
    contention: numeric("contention").$type<number>(),
    sampledAt: timestamp("sampled_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    enrollmentSampled: index("machine_metrics_series_enrollment_sampled_idx").on(
      table.enrollmentId,
      table.sampledAt,
    ),
    sampled: index("machine_metrics_series_sampled_idx").on(table.sampledAt),
  }),
);
