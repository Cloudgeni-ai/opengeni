import type { CommandSupervisionReceipt, SandboxProviderCommand } from "@opengeni/contracts";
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
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { losslessCodecVersion, losslessJsonb } from "../lossless-columns";
import { managedAccounts } from "./accounts";
import { organizationMemberships } from "./organizations";
import { sessionTurnAttempts, sessionTurns } from "./session-turns";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

// Sandbox recovery descriptor, decoupled from the RunState blob: the small
// versioned envelope (provider handle / snapshot ref / manifest) needed to
// reattach, restore, or rebuild the session's sandbox on its next turn.
export const sandboxSessionEnvelopes = pgTable(
  "sandbox_session_envelopes",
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
    envelope: losslessJsonb("envelope").$type<Record<string, unknown>>().notNull(),
    envelopeCodecVersion: losslessCodecVersion("envelope_codec_version"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sessionIdx: uniqueIndex("sandbox_session_envelopes_session_idx").on(
      table.workspaceId,
      table.sessionId,
    ),
  }),
);

export const sandboxCheckpointArtifactStateValues = [
  "candidate",
  "current",
  "previous",
  "delete_pending",
  "deleting",
  "delete_failed",
  "delete_fenced",
  "delete_reserved",
  "deleted",
] as const;

/**
 * Durable ownership ledger for provider-native workspace checkpoints. These
 * rows intentionally have no cascading parent FK: a workspace/lease can vanish
 * before the provider object is deleted, and global GC still needs the exact
 * non-secret provider binding and object id after that deletion.
 */
export const sandboxCheckpointArtifacts = pgTable(
  "sandbox_checkpoint_artifacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sandboxGroupId: uuid("sandbox_group_id").notNull(),
    sourceLeaseId: uuid("source_lease_id").notNull(),
    sourceLeaseEpoch: integer("source_lease_epoch").notNull(),
    sourceInstanceId: text("source_instance_id"),
    sourceWorkspaceGeneration: integer("source_workspace_generation"),
    provenance: text("provenance", {
      enum: ["native_capture", "legacy_provider_adopted"],
    }).notNull(),
    providerBackend: text("provider_backend").notNull(),
    providerBindingKey: text("provider_binding_key").notNull(),
    providerBinding: jsonb("provider_binding").$type<Record<string, unknown>>().notNull(),
    objectKind: text("object_kind", {
      enum: ["modal_filesystem_snapshot", "modal_directory_snapshot"],
    }).notNull(),
    objectId: text("object_id").notNull(),
    archiveBase64: text("archive_base64").notNull(),
    archiveSha256: text("archive_sha256").notNull(),
    archiveBytes: integer("archive_bytes").notNull(),
    descriptor: jsonb("descriptor").$type<Record<string, unknown>>().notNull(),
    descriptorRevision: text("descriptor_revision").notNull(),
    state: text("state", { enum: sandboxCheckpointArtifactStateValues })
      .notNull()
      .default("candidate"),
    deleteAfter: timestamp("delete_after", { withTimezone: true }),
    deleteAttempts: integer("delete_attempts").notNull().default(0),
    /** Consecutive deletions the credential fence refused (migration 1934). */
    deleteFenceRefusals: integer("delete_fence_refusals").notNull().default(0),
    /** The operator's reservation of a delete_reserved artifact (migration 1934). */
    deleteReservation: uuid("delete_reservation"),
    deleteClaimId: uuid("delete_claim_id"),
    deleteClaimedAt: timestamp("delete_claimed_at", { withTimezone: true }),
    lastDeleteError: text("last_delete_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    providerObject: uniqueIndex("sandbox_checkpoint_artifacts_provider_object_uq").on(
      table.providerBackend,
      table.providerBindingKey,
      table.objectId,
    ),
    gc: index("sandbox_checkpoint_artifacts_gc_idx")
      .on(table.deleteAfter, table.createdAt, table.id)
      .where(
        sql`${table.state} in (
          'candidate', 'current', 'previous',
          'delete_pending', 'delete_failed', 'deleting'
        )`,
      ),
    source: index("sandbox_checkpoint_artifacts_source_idx").on(
      table.workspaceId,
      table.sandboxGroupId,
      table.sourceLeaseId,
    ),
    // Tombstone prune walk (1585).
    state: index("sandbox_checkpoint_artifacts_state_idx").on(
      table.state,
      table.deletedAt,
      table.id,
    ),
    sourceValid: check(
      "sandbox_checkpoint_artifacts_source_check",
      sql`${table.sourceLeaseEpoch} >= 0
        and (
          (
            ${table.provenance} = 'native_capture'
            and ${table.sourceWorkspaceGeneration} is not null
            and ${table.sourceWorkspaceGeneration} >= 0
            and ${table.sourceInstanceId} is not null
            and octet_length(${table.sourceInstanceId}) between 1 and 512
          )
          or (
            ${table.provenance} = 'legacy_provider_adopted'
            and ${table.sourceWorkspaceGeneration} is null
            and ${table.sourceInstanceId} is null
          )
        )`,
    ),
    providerValid: check(
      "sandbox_checkpoint_artifacts_provider_check",
      sql`${table.providerBackend} = 'modal'
        and octet_length(${table.providerBindingKey}) between 1 and 1024
        and jsonb_typeof(${table.providerBinding}) = 'object'
        and ${table.providerBindingKey}::jsonb = ${table.providerBinding}
        and ${table.objectKind} in ('modal_filesystem_snapshot', 'modal_directory_snapshot')
        and octet_length(${table.objectId}) between 1 and 1024`,
    ),
    archiveValid: check(
      "sandbox_checkpoint_artifacts_archive_check",
      sql`${table.archiveBytes} > 0
        and octet_length(${table.archiveBase64}) > 0
        and ${table.archiveSha256} ~ '^[0-9a-f]{64}$'
        and jsonb_typeof(${table.descriptor}) = 'object'
        and octet_length(${table.descriptorRevision}) between 1 and 256`,
    ),
    stateValid: check(
      "sandbox_checkpoint_artifacts_state_check",
      sql`${table.state} in (
        'candidate', 'current', 'previous', 'delete_pending',
        'deleting', 'delete_failed', 'delete_fenced', 'delete_reserved', 'deleted'
      )`,
    ),
    deleteClaimValid: check(
      "sandbox_checkpoint_artifacts_delete_claim_check",
      sql`(${table.state} = 'deleting'
          and ${table.deleteClaimId} is not null
          and ${table.deleteClaimedAt} is not null)
        or (${table.state} <> 'deleting'
          and ${table.deleteClaimId} is null
          and ${table.deleteClaimedAt} is null)`,
    ),
  }),
);

// The 4 liveness states of the singleton lease. Exported so the query layer and
// the stateless resume-by-id path share one source of truth for the domain.
export const sandboxLeaseLivenessValues = ["cold", "warming", "warm", "draining"] as const;

// One row per GROUP: the SOLE enforcer of the strict-singleton-box invariant.
// uniqueIndex(workspaceId, sandboxGroupId) + SELECT…FOR UPDATE + cold->warming
// CAS + integer lease_epoch fence. Re-keyed to sandboxGroupId from the start
// (addendum B.2) so today's 1:1 world (sandboxGroupId == session id, set in
// 0018) is a behavior-preserving no-op. Mirrors the account/workspace FK chain
// of sandboxSessionEnvelopes; sandboxGroupId is a BARE uuid (NOT an FK — the
// value is a session id or an ancestor's, and an FK would let a founder's
// deletion cascade-kill a box still in use by a spawned session).
export const sandboxLeases = pgTable(
  "sandbox_leases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sandboxGroupId: uuid("sandbox_group_id").notNull(),
    publicRecovery: jsonb("public_recovery").$type<Record<string, unknown>>(),
    providerCreateAttempt: jsonb("provider_create_attempt").$type<Record<string, unknown>>(),
    providerCreateRecoveryAfter: timestamp("provider_create_recovery_after", {
      withTimezone: true,
    }),

    unobservableCommandDrainIds: uuid("unobservable_command_drain_ids").array(),
    unobservableCommandCheckedAt: timestamp("unobservable_command_checked_at", {
      withTimezone: true,
    }),
    // Stamped by a database trigger (0547) whenever the holder counters change,
    // for every writer generation. Idle command containment measures holder
    // release from this durable fact.
    holdersChangedAt: timestamp("holders_changed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Why an enrolled drain contains its commands (0547); cleared with the
    // enrollment. Null for a pre-0547 enrollment: settle with neutral wording.
    commandContainmentReason: text("command_containment_reason", {
      enum: ["idle_containment", "provider_deadline_containment", "quiescence_containment"],
    }),
    liveness: text("liveness", { enum: sandboxLeaseLivenessValues }).notNull().default("cold"),
    refcount: integer("refcount").notNull().default(0),
    turnHolders: integer("turn_holders").notNull().default(0),
    viewerHolders: integer("viewer_holders").notNull().default(0),
    // Admission elected this box for an unpaid organization (unpaid tier, no
    // paid history): it counts toward the fleet limits (1486).
    computeUnpaid: boolean("compute_unpaid"),

    instanceId: text("instance_id"),
    backend: text("backend").notNull(),
    os: text("os").notNull().default("linux"),
    // The container IMAGE the group box runs (Modal image ref / docker image). A shared
    // box is SHARED STATE: all its sessions run the SAME filesystem, so they must run the
    // same image. This column stamps the image the live box was created with; a resume
    // whose resolved image DIFFERS is a conflict (B3): a solo holder requests a
    // capture-and-drain rotation; N-holders are rejected (SandboxImageConflictError). Nullable — a
    // legacy/cold row reads NULL = "image unknown", which never conflicts.
    image: text("image"),
    // The frozen rig version the live box was created under (M3). Like `image`,
    // this is SHARED STATE: all the box's sessions run the same rig-baked setup,
    // so a resume resolving a DIFFERENT rig_version_id conflicts (a solo holder
    // requests capture-and-drain rotation; N-holders throw SandboxRigConflictError).
    // Nullable — a legacy/cold row or a rig-less session reads NULL = "rig
    // unknown", which never conflicts. No FK (symmetric with sandbox_group_id's
    // bare-uuid rationale: this lease outlives no single rig_versions row's RLS).
    rigVersionId: uuid("rig_version_id"),
    dataPlaneUrl: text("data_plane_url"),
    // The REAL PTY terminal (ttyd pty-ws) rides a SEPARATE provider tunnel (7681)
    // from the desktop noVNC (6080), so its resolved URL is cached independently.
    // Recorded under the epoch fence by recordLeaseTerminalDataPlaneUrl; reset to
    // null on every box re-key (warm-commit / fail / drain), symmetric with
    // data_plane_url.
    terminalDataPlaneUrl: text("terminal_data_plane_url"),

    // Cached browserd HTTP/WebSocket tunnel (7682). Controller requests use
    // this epoch-fenced endpoint directly after the first provider resolution;
    // provider-handle coordination remains limited to lifecycle/provisioning.
    controllerDataPlaneUrl: text("controller_data_plane_url"),

    // integer (NOT bigint): the lease-epoch spike proved a raw int8 read returns a
    // JS STRING from postgres-js, breaking the strict epoch-fence comparison (it
    // was always-true → every turn fenced); int4 returns a JS number, the fix.
    // Epochs never approach 2^31, so the narrower type loses nothing.
    leaseEpoch: integer("lease_epoch").notNull().default(0),

    // Monotonic mutation intent for the live workspace. Every acknowledged
    // filesystem-writing operation advances this under the exact lease epoch +
    // provider-instance fence BEFORE it reaches the provider. A verified
    // archive fold copies the exact captured value into archive_generation in
    // the same row update; equality is the only durable completeness proof.
    workspaceGeneration: integer("workspace_generation").notNull().default(0),
    archiveGeneration: integer("archive_generation"),
    // Provider-native capture may pause the live box. The exact claim is
    // acquired before provider I/O and cleared only after that capture settles;
    // new holders and workspace mutations fence on it. operation_id is the
    // stable logical request across Temporal retries, while capture_id + attempt
    // identify the one callback currently allowed to publish/terminate. The SQL
    // constraint also requires the claimed generation to remain current, so an
    // unaware writer cannot advance generation through an active capture.
    archiveCaptureId: uuid("archive_capture_id"),
    archiveTarReaderId: uuid("archive_tar_reader_id"),
    archiveTarReaderEpoch: integer("archive_tar_reader_epoch"),
    archiveTarReaderUntil: timestamp("archive_tar_reader_until", { withTimezone: true }),
    archiveCaptureOperationId: uuid("archive_capture_operation_id"),
    archiveCaptureProviderRequestId: uuid("archive_capture_provider_request_id"),
    // True only when the provider contract guarantees that reusing
    // archiveCaptureProviderRequestId resumes the same physical capture. This is
    // deliberately explicit rather than inferred from backend/id equality so a
    // rolling old worker can never be mistaken for an idempotent caller.
    archiveCaptureProviderReplaySafe: boolean("archive_capture_provider_replay_safe")
      .notNull()
      .default(false),
    // Provider-neutral takeover proof. True means the registered adapter has
    // proven either same-request idempotency or an independently repeatable,
    // read-only capture. It is distinct from providerReplaySafe so portable tar
    // can recover immediately without pretending it resumes one provider RPC.
    archiveCaptureTakeoverSafe: boolean("archive_capture_takeover_safe").notNull().default(false),
    archiveCaptureAttempt: integer("archive_capture_attempt"),
    // Periodic capture cadence survives a failed claim's release and worker
    // restarts. This is not evidence that a recovery archive was published.
    archiveCaptureLastAttemptAt: timestamp("archive_capture_last_attempt_at", {
      withTimezone: true,
    }),
    // Consecutive settled drain snapshot failures of one lease epoch (migration
    // 1253). Valid only while drain_capture_failure_epoch equals lease_epoch,
    // so a new box starts from zero without every epoch writer resetting it.
    // Drives the drain retry backoff and the snapshot-failure alerts.
    drainCaptureFailures: integer("drain_capture_failures").notNull().default(0),
    drainCaptureFailureEpoch: integer("drain_capture_failure_epoch"),
    drainCaptureFirstFailedAt: timestamp("drain_capture_first_failed_at", {
      withTimezone: true,
    }),
    drainCaptureLastFailedAt: timestamp("drain_capture_last_failed_at", {
      withTimezone: true,
    }),
    // The reaper's idle checkpoint sweep last tried this box, whatever the
    // outcome, so refused or failing boxes yield the batch to others.
    idleCheckpointAttemptedAt: timestamp("idle_checkpoint_attempted_at", {
      withTimezone: true,
    }),
    // Earliest attach of a viewer or interaction (writers that bypass
    // generation admissions) not yet covered by a capture claimed with none
    // attached. Cleared by such a capture and when the lease epoch changes.
    untrackedWriterSince: timestamp("untracked_writer_since", {
      withTimezone: true,
    }),
    archiveCaptureGeneration: integer("archive_capture_generation"),
    archiveCaptureStartedAt: timestamp("archive_capture_started_at", {
      withTimezone: true,
    }),
    archiveCaptureDeadlineAt: timestamp("archive_capture_deadline_at", {
      withTimezone: true,
    }),
    // Set atomically with a verified draining archive publication. Once set,
    // the exact claim is an irreversible teardown receipt: a recovered worker
    // skips recapture and resumes provider termination. Warm capture clears its
    // claim in the publication write and therefore never retains this marker.
    archiveCapturePublishedAt: timestamp("archive_capture_published_at", {
      withTimezone: true,
    }),
    // The exact warm capture claim that ran around active background commands
    // (migration 0659). Equal to archive_capture_id only for that claim.
    archiveCaptureConcurrentCaptureId: uuid("archive_capture_concurrent_capture_id"),
    // Exact admissions a mandatory pre-deadline save may capture around and
    // settle after termination (migration 0676).
    deadlineForcedAdmissionIds: uuid("deadline_forced_admission_ids").array(),
    // Bounded operator preservation gate. Unlike rotation/capture, this blocks
    // only reaper teardown: a user may still re-arm a resumable draining lease.
    // The exact id makes renewal/release ownership explicit and race-safe.
    reaperHoldId: uuid("reaper_hold_id"),
    reaperHoldUntil: timestamp("reaper_hold_until", { withTimezone: true }),
    reaperHoldReason: text("reaper_hold_reason"),

    // The group box-envelope (the "envelope split" Critical): the small recovery
    // descriptor to resume()-by-id the group's box without a per-session join.
    resumeBackendId: text("resume_backend_id"),
    resumeState: jsonb("resume_state").$type<Record<string, unknown>>(),

    // Warm-time billing cursor: last_meter_at = accrual cursor; last_meter_tick =
    // idempotency tick (warm_seconds accrued idempotent on
    // (sandbox_group_id, lease_epoch, last_meter_tick) in P2.1).
    lastMeterAt: timestamp("last_meter_at", { withTimezone: true }),
    lastMeterTick: integer("last_meter_tick").notNull().default(0),

    providerCreatedAt: timestamp("provider_created_at", { withTimezone: true }),
    providerDeadlineAt: timestamp("provider_deadline_at", {
      withTimezone: true,
    }),
    rotationRequestedAt: timestamp("rotation_requested_at", {
      withTimezone: true,
    }),
    rotationReason: text("rotation_reason", {
      enum: ["provider_deadline", "operator", "teardown_claim"],
    }),
    // The reaper released this box's viewers because nobody used the page for
    // the viewer idle window (1477). A viewer attach that reports no newer
    // interaction is refused until a person or a turn uses the session again.
    viewerIdleDrainedAt: timestamp("viewer_idle_drained_at", { withTimezone: true }),
    // A chat or workspace deletion ended this compute lease's group: its
    // sandbox is deleted without a workspace capture (0861).
    groupEndRequestedAt: timestamp("group_end_requested_at", { withTimezone: true }),
    // The agent gateway reported the current compute sandbox asleep since then;
    // warm time does not accrue while it sleeps (0861).
    computeAsleepSince: timestamp("compute_asleep_since", { withTimezone: true }),
    // The agent gateway reported the current compute sandbox's host handing
    // it off since then; it may refuse wakes for a short while (1281).
    computeHandingOffSince: timestamp("compute_handing_off_since", { withTimezone: true }),
    // The SQL migration owns the two DEFERRABLE foreign keys and deferred
    // scope/state constraint triggers. Drizzle does not model deferrability, so
    // these remain bare UUIDs here rather than generating a stricter wrong FK.
    currentCheckpointArtifactId: uuid("current_checkpoint_artifact_id"),
    previousCheckpointArtifactId: uuid("previous_checkpoint_artifact_id"),

    // Durable single-flight for immutable machine setup (currently exact rig
    // setup only). Per-turn credentials, repositories, files, and cloud login
    // deliberately remain outside this lease-scoped receipt.
    sharedPreparationLeaseEpoch: integer("shared_preparation_lease_epoch"),
    sharedPreparationInstanceId: text("shared_preparation_instance_id"),
    sharedPreparationSpecHash: text("shared_preparation_spec_hash"),
    sharedPreparationStatus: text("shared_preparation_status", {
      enum: ["running", "completed", "failed"],
    }),
    sharedPreparationClaimId: uuid("shared_preparation_claim_id"),
    sharedPreparationOwnerAttemptId: uuid("shared_preparation_owner_attempt_id"),
    sharedPreparationAttempt: integer("shared_preparation_attempt"),
    sharedPreparationRevision: integer("shared_preparation_revision").notNull().default(0),
    sharedPreparationStartedAt: timestamp("shared_preparation_started_at", {
      withTimezone: true,
    }),
    sharedPreparationDeadlineAt: timestamp("shared_preparation_deadline_at", {
      withTimezone: true,
    }),
    sharedPreparationSettledAt: timestamp("shared_preparation_settled_at", {
      withTimezone: true,
    }),

    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    groupIdx: uniqueIndex("sandbox_leases_group_idx").on(table.workspaceId, table.sandboxGroupId),
    scopedId: uniqueIndex("sandbox_leases_scoped_id_uq").on(
      table.accountId,
      table.workspaceId,
      table.sandboxGroupId,
      table.id,
    ),
    accountWorkspaceId: uniqueIndex("sandbox_leases_account_workspace_id_uq").on(
      table.accountId,
      table.workspaceId,
      table.id,
    ),
    reaperIdx: index("sandbox_leases_reaper_idx")
      .on(table.expiresAt)
      .where(sql`${table.liveness} in ('warming','warm','draining')`),
    expiredDrainingInventory: index("sandbox_leases_expired_draining_inventory_idx")
      .on(table.expiresAt, table.backend)
      .where(sql`${table.liveness} = 'draining'`),
    providerDeadline: index("sandbox_leases_provider_deadline_idx")
      .on(table.providerDeadlineAt, table.id)
      .where(
        sql`${table.backend} = 'modal'
          and ${table.liveness} in ('warming', 'warm')
          and ${table.rotationRequestedAt} is null`,
      ),
    // Checkpoint GC and the artifact reference validator probe these (1583, 1584).
    currentCheckpoint: index("sandbox_leases_current_checkpoint_idx")
      .on(table.currentCheckpointArtifactId)
      .where(sql`${table.currentCheckpointArtifactId} is not null`),
    previousCheckpoint: index("sandbox_leases_previous_checkpoint_idx")
      .on(table.previousCheckpointArtifactId)
      .where(sql`${table.previousCheckpointArtifactId} is not null`),
    workspaceGenerationValid: check(
      "sandbox_leases_workspace_generation_check",
      sql`${table.workspaceGeneration} >= 0`,
    ),
    archiveGenerationValid: check(
      "sandbox_leases_archive_generation_check",
      sql`${table.archiveGeneration} is null
        or (${table.archiveGeneration} >= 0
          and ${table.archiveGeneration} <= ${table.workspaceGeneration})`,
    ),
    archiveCaptureValid: check(
      "sandbox_leases_archive_capture_check",
      sql`(
          ${table.archiveCaptureId} is null
          and ${table.archiveCaptureOperationId} is null
          and ${table.archiveCaptureProviderRequestId} is null
          and ${table.archiveCaptureProviderReplaySafe} = false
          and ${table.archiveCaptureTakeoverSafe} = false
          and ${table.archiveCaptureAttempt} is null
          and ${table.archiveCaptureGeneration} is null
          and ${table.archiveCaptureStartedAt} is null
          and ${table.archiveCaptureDeadlineAt} is null
          and ${table.archiveCapturePublishedAt} is null
        ) or (
          ${table.archiveCaptureId} is not null
          and ${table.archiveCaptureOperationId} is not null
          and ${table.archiveCaptureProviderRequestId} is not null
          and (
            ${table.archiveCaptureProviderReplaySafe} = false
            or ${table.archiveCaptureTakeoverSafe} = true
          )
          and ${table.archiveCaptureAttempt} is not null
          and ${table.archiveCaptureAttempt} > 0
          and ${table.archiveCaptureGeneration} is not null
          and ${table.archiveCaptureGeneration} = ${table.workspaceGeneration}
          and ${table.archiveCaptureStartedAt} is not null
          and ${table.archiveCaptureDeadlineAt} is not null
          and ${table.archiveCaptureDeadlineAt} > ${table.archiveCaptureStartedAt}
          and (
            ${table.archiveCapturePublishedAt} is null
            or ${table.liveness} = 'draining'
          )
        )`,
    ),
    archiveCaptureDeadline: index("sandbox_leases_archive_capture_deadline_idx")
      .on(table.archiveCaptureDeadlineAt, table.id)
      .where(sql`${table.archiveCaptureId} is not null`),
    reaperHoldValid: check(
      "sandbox_leases_reaper_hold_check",
      sql`(
          ${table.reaperHoldId} is null
          and ${table.reaperHoldUntil} is null
          and ${table.reaperHoldReason} is null
        ) or (
          ${table.reaperHoldId} is not null
          and ${table.reaperHoldUntil} is not null
          and ${table.reaperHoldReason} is not null
          and length(${table.reaperHoldReason}) between 1 and 500
        )`,
    ),
    providerDeadlineValid: check(
      "sandbox_leases_provider_deadline_check",
      sql`(${table.providerCreatedAt} is null and ${table.providerDeadlineAt} is null)
        or (${table.providerCreatedAt} is not null
          and ${table.providerDeadlineAt} is not null
          and ${table.providerDeadlineAt} > ${table.providerCreatedAt})`,
    ),
    rotationValid: check(
      "sandbox_leases_rotation_check",
      sql`(${table.rotationRequestedAt} is null and ${table.rotationReason} is null)
        or (${table.rotationRequestedAt} is not null
          and ${table.rotationReason} is not null
          and ${table.rotationReason} in ('provider_deadline', 'operator', 'teardown_claim'))`,
    ),
    checkpointDistinct: check(
      "sandbox_leases_checkpoint_distinct_check",
      sql`${table.currentCheckpointArtifactId} is null
        or ${table.previousCheckpointArtifactId} is null
        or ${table.currentCheckpointArtifactId} <> ${table.previousCheckpointArtifactId}`,
    ),
  }),
);

// N rows per group: one per live holder. Makes release idempotent
// (delete-my-row, never blind decrement) and lets the reaper recompute refcount.
export const sandboxLeaseHolders = pgTable(
  "sandbox_lease_holders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    leaseId: uuid("lease_id")
      .notNull()
      .references(() => sandboxLeases.id, { onDelete: "cascade" }),
    kind: text("kind", {
      enum: ["turn", "viewer", "direct", "process", "interaction"],
    }).notNull(),
    holderId: text("holder_id").notNull(),
    // The attributing session within the (possibly shared) group.
    subjectId: uuid("subject_id"),
    // Viewer holders only (0281): the authenticated viewer subject and the
    // session authority epoch observed at attach - identities and epochs
    // only, mirrored into the scoped stream token's claims.
    viewerSubjectId: text("viewer_subject_id"),
    viewerAuthorityEpoch: integer("viewer_authority_epoch"),
    lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true }).notNull().defaultNow(),
    // Viewer holders only (1476): the last real user interaction the viewer
    // reported on a heartbeat. Null when never reported (older clients).
    lastInteractionAt: timestamp("last_interaction_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    leaseScope: foreignKey({
      name: "sandbox_lease_holders_lease_scope_fk",
      columns: [table.accountId, table.workspaceId, table.leaseId],
      foreignColumns: [sandboxLeases.accountId, sandboxLeases.workspaceId, sandboxLeases.id],
    }).onDelete("cascade"),
    holderIdx: uniqueIndex("sandbox_lease_holders_holder_idx").on(
      table.leaseId,
      table.kind,
      table.holderId,
    ),
    staleIdx: index("sandbox_lease_holders_stale_idx").on(table.kind, table.lastHeartbeatAt),
    leaseIdx: index("sandbox_lease_holders_lease_idx").on(table.leaseId),
  }),
);

export const sandboxWorkspaceMutationActorKindValues = ["turn", "direct", "process"] as const;

export const sandboxWorkspaceMutationHolderKindValues = ["turn", "direct", "process"] as const;

// The causal principal behind an admitted workspace writer. `subject`/`service`
// are the canonical `session_turns` initiator vocabulary; `legacy_unattributed`
// exists only for rows written before migration 0277 recorded any authority.
export const sandboxWorkspaceMutationInitiatorKindValues = [
  "subject",
  "service",
  "legacy_unattributed",
] as const;

// Durable admission ledger for every provider operation that may mutate a
// persistable /workspace. The row is inserted atomically with the lease's
// workspace_generation increment before the provider is invoked, then marked
// physically settled after the provider promise resolves OR rejects. Capture
// remains blocked by an unsettled direct/process row. A turn row may cease
// blocking only after its exact attempt carries the authoritative quiesced_at
// receipt. Yielded provider processes remain retained/unsettled until exact
// exit or loss proof settles their parent admission.
export const sandboxWorkspaceMutationAdmissions = pgTable(
  "sandbox_workspace_mutation_admissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    leaseId: uuid("lease_id")
      .notNull()
      .references(() => sandboxLeases.id, { onDelete: "cascade" }),
    sandboxGroupId: uuid("sandbox_group_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    actorKind: text("actor_kind", {
      enum: sandboxWorkspaceMutationActorKindValues,
    }).notNull(),
    actorId: uuid("actor_id").notNull(),
    // Exact turn authority is present only for actor_kind='turn'. Direct HTTP
    // requests and retained processes never invent a turn or quiescence owner.
    turnId: uuid("turn_id"),
    attemptId: uuid("attempt_id"),
    executionGeneration: integer("execution_generation"),
    holderKind: text("holder_kind", {
      enum: sandboxWorkspaceMutationHolderKindValues,
    }).notNull(),
    holderId: text("holder_id").notNull(),
    leaseEpoch: integer("lease_epoch").notNull(),
    providerBackend: text("provider_backend").notNull(),
    providerInstanceId: text("provider_instance_id").notNull(),
    routeKind: text("route_kind", { enum: ["home", "active"] }).notNull(),
    // null route target means the persistable home/group provider. A non-null
    // target is pinned together with the active pointer epoch observed when the
    // operation was admitted.
    routeTargetId: uuid("route_target_id"),
    routeEpoch: integer("route_epoch").notNull(),
    workspaceGeneration: integer("workspace_generation").notNull(),
    operation: text("operation").notNull(),
    // Exact authority admitted with this operation (migration 0277). Identities
    // and epochs only, never a secret value. `legacy_unattributed` marks a
    // pre-0277 `direct`/`process` row whose authority was never recorded; a
    // post-0277 writer never produces it and new admission refuses it.
    initiatorKind: text("initiator_kind", {
      enum: sandboxWorkspaceMutationInitiatorKindValues,
    })
      .notNull()
      .default("legacy_unattributed"),
    initiatorSubjectId: text("initiator_subject_id").notNull().default("unattributed-legacy"),
    initiatingHumanSubjectId: text("initiating_human_subject_id"),
    // The grant identity that authorized the causal human, plus the
    // authorization revision observed at admission. The revision is audit
    // evidence: a role change is not a revocation and must not fence a writer.
    initiatorOrganizationMembershipId: uuid("initiator_organization_membership_id"),
    initiatorAuthorizationRevision: bigint("initiator_authorization_revision", {
      mode: "number",
    }),
    // Session tenancy authority observed when the operation was admitted; the
    // same triple `session_turn_attempts` freezes for a turn.
    authorityEpoch: integer("authority_epoch"),
    authorityVisibility: text("authority_visibility", {
      enum: ["user_private", "workspace_shared"],
    }),
    authorityOwnerOrganizationMembershipId: uuid("authority_owner_organization_membership_id"),
    providerOutcome: text("provider_outcome", {
      enum: ["resolved", "rejected", "retained"],
    }),
    admittedAt: timestamp("admitted_at", { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    // When nothing could settle this open turn request any more: its turn
    // finished, or its attempt closed lease_lost_recoverable. The database sets
    // it in that same transaction and refuses an open, unmarked request of a
    // finished turn at commit (migration 1899).
    orphanedAt: timestamp("orphaned_at", { withTimezone: true }),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "sandbox_workspace_mutation_admissions_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSession: foreignKey({
      name: "sandbox_workspace_mutation_admissions_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("restrict"),
    workspaceTurn: foreignKey({
      name: "sandbox_workspace_mutation_admissions_workspace_turn_fk",
      columns: [table.workspaceId, table.turnId],
      foreignColumns: [sessionTurns.workspaceId, sessionTurns.id],
    }).onDelete("restrict"),
    workspaceAttempt: foreignKey({
      name: "sandbox_workspace_mutation_admissions_workspace_attempt_fk",
      columns: [table.workspaceId, table.attemptId],
      foreignColumns: [sessionTurnAttempts.workspaceId, sessionTurnAttempts.id],
    }).onDelete("restrict"),
    leaseGeneration: uniqueIndex("sandbox_workspace_mutation_admissions_lease_generation_uq").on(
      table.leaseId,
      table.workspaceGeneration,
    ),
    scopedId: uniqueIndex("sandbox_workspace_mutation_admissions_scoped_id_uq").on(
      table.accountId,
      table.workspaceId,
      table.sessionId,
      table.leaseId,
      table.id,
    ),
    blocking: index("sandbox_workspace_mutation_admissions_blocking_idx")
      .on(table.leaseId, table.workspaceGeneration)
      .where(sql`${table.settledAt} is null`),
    // Session-wide pending-writer checks start from this (normally empty) set
    // instead of probing every attempt the session ever ran (migration 0879).
    unsettledSession: index("sandbox_workspace_mutation_admissions_unsettled_session_idx")
      .on(table.workspaceId, table.sessionId)
      .where(sql`${table.settledAt} is null`),
    // A lease's open requests for the lost-provider session lookup (1696).
    // Without it a generic plan read every settled request of the lease
    // through the scoped id index (39k rows on the busiest production lease).
    unsettledLease: index("sandbox_workspace_mutation_admissions_unsettled_lease_idx")
      .on(table.accountId, table.workspaceId, table.leaseId)
      .where(sql`${table.settledAt} is null`),
    // Followed when a chat is deleted (2191-2201).
    turnLink: index("sandbox_workspace_mutation_admissions_turn_fk_idx")
      .on(table.workspaceId, table.turnId)
      .where(sql`${table.turnId} is not null`),
    attempt: index("sandbox_workspace_mutation_admissions_attempt_idx").on(
      table.workspaceId,
      table.attemptId,
    ),
    actor: index("sandbox_workspace_mutation_admissions_actor_idx").on(
      table.workspaceId,
      table.actorKind,
      table.actorId,
    ),
    initiatorMembership: foreignKey({
      name: "sandbox_workspace_mutation_admissions_initiator_membership_fk",
      columns: [table.initiatorOrganizationMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    authorityOwnerMembership: foreignKey({
      name: "sandbox_workspace_mutation_admissions_authority_owner_fk",
      columns: [table.authorityOwnerOrganizationMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    initiator: index("sandbox_workspace_mutation_admissions_initiator_idx")
      .on(table.accountId, table.initiatorOrganizationMembershipId)
      .where(sql`${table.settledAt} is null`),
    initiatorValid: check(
      "sandbox_workspace_mutation_admissions_initiator_check",
      sql`(
          ${table.initiatorKind} = 'legacy_unattributed'
          and ${table.initiatorSubjectId} = 'unattributed-legacy'
          and ${table.initiatingHumanSubjectId} is null
          and ${table.initiatorOrganizationMembershipId} is null
          and ${table.initiatorAuthorizationRevision} is null
        ) or (
          ${table.initiatorKind} in ('subject', 'service')
          and length(btrim(${table.initiatorSubjectId})) between 1 and 1024
          and ${table.initiatorSubjectId} <> 'unattributed-legacy'
          and (
            ${table.initiatingHumanSubjectId} is null
            or length(btrim(${table.initiatingHumanSubjectId})) between 1 and 1024
          )
          and (
            ${table.initiatorOrganizationMembershipId} is null
            or ${table.initiatingHumanSubjectId} is not null
          )
          and (
            ${table.initiatorAuthorizationRevision} is null
            or (
              ${table.initiatorAuthorizationRevision} > 0
              and ${table.initiatorOrganizationMembershipId} is not null
            )
          )
        )`,
    ),
    tenancyValid: check(
      "sandbox_workspace_mutation_admissions_tenancy_check",
      sql`(
          ${table.authorityEpoch} is null
          and ${table.authorityVisibility} is null
          and ${table.authorityOwnerOrganizationMembershipId} is null
        ) or (
          ${table.authorityEpoch} is not null
          and ${table.authorityVisibility} is not null
          and ${table.authorityEpoch} > 0
          and ${table.authorityVisibility} in ('user_private', 'workspace_shared')
          and (
            ${table.authorityVisibility} <> 'user_private'
            or ${table.authorityOwnerOrganizationMembershipId} is not null
          )
        )`,
    ),
    generationValid: check(
      "sandbox_workspace_mutation_admissions_generation_check",
      sql`${table.workspaceGeneration} > 0
        and ${table.leaseEpoch} >= 0
        and ${table.routeEpoch} >= 0
        and (${table.executionGeneration} is null or ${table.executionGeneration} > 0)`,
    ),
    actorValid: check(
      "sandbox_workspace_mutation_admissions_actor_check",
      sql`(
          ${table.actorKind} = 'turn'
          and ${table.actorId} = ${table.attemptId}
          and ${table.turnId} is not null
          and ${table.attemptId} is not null
          and ${table.executionGeneration} is not null
          and ${table.holderKind} = 'turn'
        ) or (
          ${table.actorKind} = 'direct'
          and ${table.turnId} is null
          and ${table.attemptId} is null
          and ${table.executionGeneration} is null
          and ${table.holderKind} = 'direct'
        ) or (
          ${table.actorKind} = 'process'
          and ${table.turnId} is null
          and ${table.attemptId} is null
          and ${table.executionGeneration} is null
          and ${table.holderKind} = 'process'
        )`,
    ),
    routeValid: check(
      "sandbox_workspace_mutation_admissions_route_check",
      sql`${table.actorKind} in ('turn', 'direct', 'process')
        and ${table.holderKind} in ('turn', 'direct', 'process')
        and octet_length(${table.holderId}) between 1 and 256
        and octet_length(${table.providerBackend}) between 1 and 64
        and octet_length(${table.providerInstanceId}) between 1 and 512
        and ${table.routeKind} in ('home', 'active')
        and (${table.routeKind} = 'active' or ${table.routeTargetId} is null)`,
    ),
    operationValid: check(
      "sandbox_workspace_mutation_admissions_operation_check",
      sql`octet_length(${table.operation}) between 1 and 128`,
    ),
    outcomeValid: check(
      "sandbox_workspace_mutation_admissions_outcome_check",
      sql`${table.providerOutcome} is null or ${table.providerOutcome} in ('resolved', 'rejected', 'retained')`,
    ),
    settlementConsistent: check(
      "sandbox_workspace_mutation_admissions_settlement_check",
      sql`(${table.providerOutcome} is null and ${table.settledAt} is null)
        or (${table.providerOutcome} = 'retained' and ${table.settledAt} is null)
        or (${table.providerOutcome} in ('resolved', 'rejected') and ${table.settledAt} is not null)`,
    ),
  }),
);

export const sandboxRetainedProcessStateValues = ["active", "exited", "lost"] as const;

// A yielded exec is not merely a numeric provider session id: it is a durable
// continuation of the exact admitted mutation and owns a non-TTL process lease
// holder until exit/loss is proven. Every later model-facing stdin write gets a
// distinct actor_kind='process' admission tied back to this identity. Control
// polling may use the pinned provider route without creating a new generation.
export const sandboxRetainedProcesses = pgTable(
  "sandbox_retained_processes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    leaseId: uuid("lease_id").notNull(),
    sandboxGroupId: uuid("sandbox_group_id").notNull(),
    parentAdmissionId: uuid("parent_admission_id").notNull(),
    holderId: text("holder_id").notNull(),
    ownerActorKind: text("owner_actor_kind", {
      enum: ["turn", "direct"],
    }).notNull(),
    ownerActorId: uuid("owner_actor_id").notNull(),
    ownerTurnId: uuid("owner_turn_id"),
    ownerAttemptId: uuid("owner_attempt_id"),
    ownerExecutionGeneration: integer("owner_execution_generation"),
    leaseEpoch: integer("lease_epoch").notNull(),
    providerBackend: text("provider_backend").notNull(),
    providerInstanceId: text("provider_instance_id").notNull(),
    // Provider object ids are namespace-scoped. New Modal processes bind the
    // exact authenticated workspace before execution; legacy rows remain null
    // until a positive lookup proves which namespace owns the historical box.
    providerBindingKey: text("provider_binding_key"),
    providerBinding: jsonb("provider_binding").$type<Record<string, unknown>>(),
    routeKind: text("route_kind", { enum: ["home", "active"] }).notNull(),
    routeTargetId: uuid("route_target_id"),
    routeEpoch: integer("route_epoch").notNull(),
    providerSessionId: integer("provider_session_id").notNull(),
    providerCommand: jsonb("provider_command").$type<SandboxProviderCommand>(),
    supervisionRetentionXid: customType<{ data: string }>({
      dataType: () => "xid8",
    })("supervision_retention_xid").default(sql`pg_current_xact_id()`),
    supervisionReceipt: jsonb("supervision_receipt").$type<CommandSupervisionReceipt>(),
    supervisionOutputCaptured: boolean("supervision_output_captured").notNull().default(false),
    cancellationRequestedAt: timestamp("cancellation_requested_at", { withTimezone: true }),
    cancellationReason: text("cancellation_reason"),
    deadlineCancellationRequestedAt: timestamp("deadline_cancellation_requested_at", {
      withTimezone: true,
    }),
    providerCommandInputIndex: bigint("provider_command_input_index", { mode: "number" })
      .notNull()
      .default(0),
    // Authority frozen when the process was retained (migration 0277). A
    // `legacy_unattributed` process keeps running; only its next workspace
    // mutation is refused, because nothing may invent an owner for it.
    initiatorKind: text("initiator_kind", {
      enum: sandboxWorkspaceMutationInitiatorKindValues,
    })
      .notNull()
      .default("legacy_unattributed"),
    initiatorSubjectId: text("initiator_subject_id").notNull().default("unattributed-legacy"),
    initiatingHumanSubjectId: text("initiating_human_subject_id"),
    initiatorOrganizationMembershipId: uuid("initiator_organization_membership_id"),
    initiatorAuthorizationRevision: bigint("initiator_authorization_revision", {
      mode: "number",
    }),
    authorityEpoch: integer("authority_epoch"),
    authorityVisibility: text("authority_visibility", {
      enum: ["user_private", "workspace_shared"],
    }),
    authorityOwnerOrganizationMembershipId: uuid("authority_owner_organization_membership_id"),
    state: text("state", { enum: sandboxRetainedProcessStateValues }).notNull().default("active"),
    exitCode: integer("exit_code"),
    settlementReason: text("settlement_reason"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    // Coordination state for bounded terminal-owner reconciliation. While a
    // claim is live, reconcileAfter is its expiry; otherwise it is the next
    // retry time. Becoming due only licenses an exact provider probe and is
    // never exit/loss proof.
    reconcileAfter: timestamp("reconcile_after", { withTimezone: true }).notNull().defaultNow(),
    reconcileClaimId: uuid("reconcile_claim_id"),
    reconcileClaimedAt: timestamp("reconcile_claimed_at", {
      withTimezone: true,
    }),
    reconcileAttempts: integer("reconcile_attempts").notNull().default(0),
    lastReconcileOutcome: text("last_reconcile_outcome"),
    reconcileProofOutcome: text("reconcile_proof_outcome", {
      enum: ["exited", "lost"],
    }),
    reconcileProofExitCode: integer("reconcile_proof_exit_code"),
    reconcileProofReason: text("reconcile_proof_reason"),
    reconcileProofObservedAt: timestamp("reconcile_proof_observed_at", {
      withTimezone: true,
    }),
    // The oldest reconciler that can reach this process (migration 0840).
    // Docker and local commands under the in-sandbox supervisor are 2: a
    // worker built before that supervisor would look for them in its own
    // memory and settle a live command as lost, so its claim skips them.
    reconcilerVersion: smallint("reconciler_version").notNull().default(1),
    // Migration 2075: why an internal process the platform owns runs (a
    // workspace file transfer job, which the reconciler settles by sweeping
    // the box). Null for every other retained process.
    purpose: text("purpose", { enum: ["workspace_transfer"] }),
    // Migration 2075: a workspace import job's partial file (an absolute
    // path in the box), which the reconciler removes if the job is lost with
    // its private directory. Null for every other retained process.
    transferPartialPath: text("transfer_partial_path"),
  },
  (table) => ({
    // Migration 2075 (NOT VALID; enforced for new and changed rows).
    purposeValid: check(
      "sandbox_retained_processes_purpose_check",
      sql`${table.purpose} IS NULL OR ${table.purpose} = 'workspace_transfer'`,
    ),
    transferPartialPathValid: check(
      "sandbox_retained_processes_transfer_partial_path_check",
      sql`${table.transferPartialPath} IS NULL OR (${table.purpose} = 'workspace_transfer' AND char_length(${table.transferPartialPath}) <= 8192)`,
    ),
    workspaceAccount: foreignKey({
      name: "sandbox_retained_processes_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSession: foreignKey({
      name: "sandbox_retained_processes_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("restrict"),
    parentAdmissionScope: foreignKey({
      name: "sandbox_retained_processes_parent_admission_scope_fk",
      columns: [
        table.accountId,
        table.workspaceId,
        table.sessionId,
        table.leaseId,
        table.parentAdmissionId,
      ],
      foreignColumns: [
        sandboxWorkspaceMutationAdmissions.accountId,
        sandboxWorkspaceMutationAdmissions.workspaceId,
        sandboxWorkspaceMutationAdmissions.sessionId,
        sandboxWorkspaceMutationAdmissions.leaseId,
        sandboxWorkspaceMutationAdmissions.id,
      ],
    }).onDelete("restrict"),
    scopedId: uniqueIndex("sandbox_retained_processes_scoped_id_uq").on(
      table.accountId,
      table.workspaceId,
      table.sessionId,
      table.leaseId,
      table.id,
    ),
    parentAdmission: uniqueIndex("sandbox_retained_processes_parent_admission_uq").on(
      table.parentAdmissionId,
    ),
    liveProviderSession: uniqueIndex("sandbox_retained_processes_live_provider_session_uq")
      .on(
        table.leaseId,
        table.leaseEpoch,
        table.providerInstanceId,
        table.routeEpoch,
        table.providerSessionId,
      )
      .where(sql`${table.state} = 'active'`),
    providerCommandValid: check(
      "sandbox_retained_processes_provider_command_chk",
      sql`${table.providerCommand} IS NULL OR ((
        ${table.providerBackend} = 'modal'
        AND jsonb_typeof(${table.providerCommand}) = 'object'
        AND ${table.providerCommand}->>'kind' IN ('modal-control-v1', 'modal-router-v1')
        AND ${table.providerCommand}->>'sandboxId' = ${table.providerInstanceId}
        AND length(${table.providerCommand}->>'taskId') > 0
        AND length(${table.providerCommand}->>'execId') > 0
      ) IS TRUE)`,
    ),
    providerInputIndexValid: check(
      "sandbox_retained_processes_provider_input_index_chk",
      sql`${table.providerCommandInputIndex} BETWEEN 0 AND 9007199254740991`,
    ),
    holder: uniqueIndex("sandbox_retained_processes_holder_uq").on(table.leaseId, table.holderId),
    active: index("sandbox_retained_processes_active_idx")
      .on(table.workspaceId, table.sessionId, table.startedAt)
      .where(sql`${table.state} = 'active'`),
    reconcileDue: index("sandbox_retained_processes_reconcile_due_idx")
      .on(table.reconcileAfter, table.startedAt, table.id)
      .where(sql`${table.state} = 'active'`),
    activeInventory: index("sandbox_retained_processes_active_inventory_idx")
      .on(table.ownerActorKind, table.workspaceId, table.ownerTurnId, table.ownerAttemptId)
      .where(sql`${table.state} = 'active'`),
    initiatorMembership: foreignKey({
      name: "sandbox_retained_processes_initiator_membership_fk",
      columns: [table.initiatorOrganizationMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    authorityOwnerMembership: foreignKey({
      name: "sandbox_retained_processes_authority_owner_fk",
      columns: [table.authorityOwnerOrganizationMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    initiator: index("sandbox_retained_processes_initiator_idx")
      .on(table.accountId, table.initiatorOrganizationMembershipId)
      .where(sql`${table.state} = 'active'`),
    initiatingHuman: index("sandbox_retained_processes_initiating_human_idx")
      .on(table.accountId, table.initiatingHumanSubjectId)
      .where(sql`${table.state} = 'active'`),
    initiatorValid: check(
      "sandbox_retained_processes_initiator_check",
      sql`(
          ${table.initiatorKind} = 'legacy_unattributed'
          and ${table.initiatorSubjectId} = 'unattributed-legacy'
          and ${table.initiatingHumanSubjectId} is null
          and ${table.initiatorOrganizationMembershipId} is null
          and ${table.initiatorAuthorizationRevision} is null
        ) or (
          ${table.initiatorKind} in ('subject', 'service')
          and length(btrim(${table.initiatorSubjectId})) between 1 and 1024
          and ${table.initiatorSubjectId} <> 'unattributed-legacy'
          and (
            ${table.initiatingHumanSubjectId} is null
            or length(btrim(${table.initiatingHumanSubjectId})) between 1 and 1024
          )
          and (
            ${table.initiatorOrganizationMembershipId} is null
            or ${table.initiatingHumanSubjectId} is not null
          )
          and (
            ${table.initiatorAuthorizationRevision} is null
            or (
              ${table.initiatorAuthorizationRevision} > 0
              and ${table.initiatorOrganizationMembershipId} is not null
            )
          )
        )`,
    ),
    tenancyValid: check(
      "sandbox_retained_processes_tenancy_check",
      sql`(
          ${table.authorityEpoch} is null
          and ${table.authorityVisibility} is null
          and ${table.authorityOwnerOrganizationMembershipId} is null
        ) or (
          ${table.authorityEpoch} is not null
          and ${table.authorityVisibility} is not null
          and ${table.authorityEpoch} > 0
          and ${table.authorityVisibility} in ('user_private', 'workspace_shared')
          and (
            ${table.authorityVisibility} <> 'user_private'
            or ${table.authorityOwnerOrganizationMembershipId} is not null
          )
        )`,
    ),
    identityValid: check(
      "sandbox_retained_processes_identity_check",
      sql`${table.leaseEpoch} >= 0
        and ${table.routeEpoch} >= 0
        and ${table.providerSessionId} > 0
        and octet_length(${table.holderId}) between 1 and 256
        and octet_length(${table.providerBackend}) between 1 and 64
        and octet_length(${table.providerInstanceId}) between 1 and 512
        and (${table.routeKind} = 'active' or ${table.routeTargetId} is null)`,
    ),
    ownerValid: check(
      "sandbox_retained_processes_owner_check",
      sql`(
          ${table.ownerActorKind} = 'turn'
          and ${table.ownerActorId} = ${table.ownerAttemptId}
          and ${table.ownerTurnId} is not null
          and ${table.ownerAttemptId} is not null
          and ${table.ownerExecutionGeneration} > 0
        ) or (
          ${table.ownerActorKind} = 'direct'
          and ${table.ownerTurnId} is null
          and ${table.ownerAttemptId} is null
          and ${table.ownerExecutionGeneration} is null
        )`,
    ),
    settlementValid: check(
      "sandbox_retained_processes_settlement_check",
      sql`(${table.state} = 'active' and ${table.settledAt} is null and ${table.exitCode} is null)
        or (${table.state} = 'exited' and ${table.settledAt} is not null)
        or (${table.state} = 'lost' and ${table.settledAt} is not null and ${table.exitCode} is null)`,
    ),
    reasonValid: check(
      "sandbox_retained_processes_reason_check",
      sql`${table.settlementReason} is null
        or octet_length(${table.settlementReason}) between 1 and 512`,
    ),
    providerBindingValid: check(
      "sandbox_retained_processes_provider_binding_check",
      sql`(
          ${table.providerBindingKey} is null
          and ${table.providerBinding} is null
        ) or (
          ${table.providerBackend} = 'modal'
          and octet_length(${table.providerBindingKey}) between 1 and 1024
          and jsonb_typeof(${table.providerBinding}) = 'object'
          and ${table.providerBindingKey}::jsonb = ${table.providerBinding}
          and ${table.providerBindingKey} = format(
            '{"version":1,"serverUrl":%s,"workspaceName":%s,"environment":%s}',
            to_jsonb(${table.providerBinding} ->> 'serverUrl')::text,
            to_jsonb(${table.providerBinding} ->> 'workspaceName')::text,
            to_jsonb(${table.providerBinding} ->> 'environment')::text
          )
          and ${table.providerBinding} = jsonb_build_object(
            'version', 1,
            'serverUrl', ${table.providerBinding} ->> 'serverUrl',
            'workspaceName', ${table.providerBinding} ->> 'workspaceName',
            'environment', ${table.providerBinding} ->> 'environment'
          )
          and coalesce(octet_length(${table.providerBinding} ->> 'serverUrl'), 0) > 0
          and coalesce(octet_length(${table.providerBinding} ->> 'workspaceName'), 0) > 0
          and ${table.providerBinding} ->> 'environment' is not null
        )`,
    ),
    reconcileClaimValid: check(
      "sandbox_retained_processes_reconcile_claim_check",
      sql`(${table.reconcileClaimId} is null and ${table.reconcileClaimedAt} is null)
        or (${table.reconcileClaimId} is not null and ${table.reconcileClaimedAt} is not null)`,
    ),
    reconcileAttemptsValid: check(
      "sandbox_retained_processes_reconcile_attempts_check",
      sql`${table.reconcileAttempts} >= 0`,
    ),
    reconcileOutcomeValid: check(
      "sandbox_retained_processes_reconcile_outcome_check",
      sql`${table.lastReconcileOutcome} is null
        or octet_length(${table.lastReconcileOutcome}) between 1 and 64`,
    ),
    reconcileProofValid: check(
      "sandbox_retained_processes_reconcile_proof_check",
      sql`(
          ${table.reconcileProofOutcome} is null
          and ${table.reconcileProofExitCode} is null
          and ${table.reconcileProofReason} is null
          and ${table.reconcileProofObservedAt} is null
        ) or (
          ${table.reconcileProofOutcome} = 'exited'
          and ${table.reconcileProofExitCode} is not null
          and ${table.reconcileProofReason} = 'provider_exit_banner'
          and ${table.reconcileProofObservedAt} is not null
        ) or (
          ${table.reconcileProofOutcome} = 'lost'
          and ${table.reconcileProofExitCode} is null
          and ${table.reconcileProofReason} in (
            'provider_session_lost_banner', 'provider_instance_not_found',
            'provider_instance_terminated'
          )
          and ${table.reconcileProofObservedAt} is not null
        )`,
    ),
  }),
);
