import type { OrganizationComputeReach } from "@opengeni/contracts";
import type * as schema from "../schema";
import { organizationComputeReach } from "../rigs/rigs";

// ============================================================================
// Bring-your-own-compute (M2): first-class swappable sandboxes + enrollment +
// per-machine metrics + the per-session epoch-fenced active-sandbox pointer
// (migration 0024). All workspace-scoped behind
// the same RLS the lease DAOs use.
// ============================================================================

export type SandboxKind = (typeof schema.sandboxKindValues)[number];

export type EnrollmentExposure = (typeof schema.enrollmentExposureValues)[number];

export type EnrollmentStatus = (typeof schema.enrollmentStatusValues)[number];

export type EnrollmentOs = (typeof schema.enrollmentOsValues)[number];

export type AgentUpdateStatus = (typeof schema.agentUpdateStatusValues)[number];

export type EnrollmentAgentUpdateRecord = {
  operationId: string;
  status: AgentUpdateStatus;
  targetVersion: string;
  expectedBinarySha256: string | null;
  errorCode: string | null;
  blockers?: Array<{ kind: string; count: number }>;
  retryable: boolean;
  rolledBack: boolean;
  connectionInstanceId: string;
  connectionGeneration: number;
  requestedAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type EnrollmentRecord = {
  id: string;
  accountId: string;
  workspaceId: string;
  scope: "organization" | "workspace" | "user";
  generation: number;
  /** "sandbox" is the agent inside one Opengeni compute sandbox, bound to
   * `sandboxGroupId`; such enrollments are never machines. Absent in rows
   * read through the scoped machine listing, which returns machines only. */
  kind?: "machine" | "sandbox";
  sandboxGroupId?: string | null;
  sandboxId?: string | null;
  sandboxName?: string | null;
  /** Null exactly for sandbox enrollments, which hold no credential. */
  pubkey: string | null;
  exposure: EnrollmentExposure;
  hasDisplay: boolean;
  opStream: boolean;
  /** Set when a display exists but capture is not permitted (macOS Screen Recording
   *  not granted); null when capture is permitted or the machine is headless. */
  desktopUnavailableReason: string | null;
  allowScreenControl: boolean;
  operationPolicy: {
    memoryMaxBytes: number | null;
    memoryHighBytes: number | null;
    cpuMaxMillicores: number | null;
    revision: number;
    updatedAt: string | null;
  };
  status: EnrollmentStatus;
  credentialGeneration: number;
  /** Exact live runner instance receiving this machine's control traffic. */
  connectionInstanceId: string | null;
  /** Monotonic authority generation, advanced only when a different runner claims. */
  connectionGeneration: number;
  /** Server-clock expiry for the live runner claim. */
  connectionLeaseExpiresAt: string | null;
  /** Valid competing processes denied while another runner held authority. */
  connectionDuplicateDeniedCount: number;
  connectionDuplicateDeniedAt: string | null;
  os: EnrollmentOs;
  arch: string;
  /** Exact absolute launch root last reported by an authoritative runner Hello. */
  workspaceRoot: string | null;
  lastSeenAt: string | null;
  /** When the machine announced a clean GoingOffline; the liveness derivation reads
   *  an un-cleared marker as offline immediately. NULL ⇒ no goodbye pending. */
  wentOfflineAt: string | null;
  /** The typed reason string of the pending clean going-offline (e.g.
   *  GOING_OFFLINE_REASON_UPDATE); NULL when there is no un-cleared marker. */
  wentOfflineReason: string | null;
  agentVersion: string | null;
  agentBinarySha256: string | null;
  agentUpdateChannel: "stable" | "beta" | null;
  agentCapabilities: Record<string, boolean>;
  agentUpdate: EnrollmentAgentUpdateRecord | null;
  /** When the current run of unsuccessful update attempts first postponed
   * the update for managed browsers in use, or null. A run continues while
   * the latest attempt failed retryably or was postponed. */
  agentUpdateBrowsersWaitSince: string | null;
  /** Attempts of the current run for the current target that failed for a
   * reason other than a busy machine (`update_busy_*`), before the current
   * operation. */
  agentUpdateFailedAttempts: number;
  /** The announced time at which an automatic update closes an older
   * agent's managed browsers, or null. */
  agentUpdateBrowsersCloseAt: string | null;
  createdAt: string;
  revokedAt: string | null;
  updatedAt: string;
  /** Where an organization machine works (migration 1190); null for workspace
   * and personal machines. */
  reach?: OrganizationComputeReach | null;
};

export function mapEnrollment(row: typeof schema.enrollments.$inferSelect): EnrollmentRecord {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    scope: row.authorityScope as EnrollmentRecord["scope"],
    generation: Number(row.generation),
    kind: row.kind === "sandbox" ? "sandbox" : "machine",
    sandboxGroupId: row.sandboxGroupId ?? null,
    sandboxId: null,
    sandboxName: null,
    pubkey: row.pubkey,
    exposure: row.exposure as EnrollmentExposure,
    hasDisplay: row.hasDisplay,
    opStream: row.opStream,
    desktopUnavailableReason: row.desktopUnavailableReason ?? null,
    allowScreenControl: row.allowScreenControl,
    operationPolicy: {
      memoryMaxBytes: row.operationMemoryMaxBytes ?? null,
      memoryHighBytes: row.operationMemoryHighBytes ?? null,
      cpuMaxMillicores: row.operationCpuMaxMillicores ?? null,
      revision: Number(row.operationPolicyRevision),
      updatedAt: row.operationPolicyUpdatedAt?.toISOString() ?? null,
    },
    status: row.status as EnrollmentStatus,
    credentialGeneration: Number(row.credentialGeneration),
    connectionInstanceId: row.connectionInstanceId ?? null,
    connectionGeneration: Number(row.connectionGeneration),
    connectionLeaseExpiresAt: row.connectionLeaseExpiresAt?.toISOString() ?? null,
    connectionDuplicateDeniedCount: Number(row.connectionDuplicateDeniedCount),
    connectionDuplicateDeniedAt: row.connectionDuplicateDeniedAt?.toISOString() ?? null,
    os: row.os as EnrollmentOs,
    arch: row.arch,
    workspaceRoot: row.workspaceRoot ?? null,
    lastSeenAt: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
    wentOfflineAt: row.wentOfflineAt ? row.wentOfflineAt.toISOString() : null,
    wentOfflineReason: row.wentOfflineReason ?? null,
    agentVersion: row.agentVersion ?? null,
    agentBinarySha256: row.agentBinarySha256 ?? null,
    agentUpdateChannel:
      row.agentUpdateChannel === "stable" || row.agentUpdateChannel === "beta"
        ? row.agentUpdateChannel
        : null,
    agentCapabilities: row.agentCapabilities ?? {},
    agentUpdate:
      row.agentUpdateOperationId &&
      row.agentUpdateStatus &&
      row.agentUpdateTargetVersion &&
      row.agentUpdateConnectionInstanceId &&
      row.agentUpdateConnectionGeneration !== null &&
      row.agentUpdateRequestedAt &&
      row.agentUpdateUpdatedAt
        ? {
            operationId: row.agentUpdateOperationId,
            status: row.agentUpdateStatus as AgentUpdateStatus,
            targetVersion: row.agentUpdateTargetVersion,
            expectedBinarySha256: row.agentUpdateExpectedBinarySha256 ?? null,
            errorCode: row.agentUpdateErrorCode ?? null,
            blockers: row.agentUpdateBlockers,
            retryable: row.agentUpdateRetryable,
            rolledBack: row.agentUpdateRolledBack,
            connectionInstanceId: row.agentUpdateConnectionInstanceId,
            connectionGeneration: row.agentUpdateConnectionGeneration,
            requestedAt: row.agentUpdateRequestedAt.toISOString(),
            updatedAt: row.agentUpdateUpdatedAt.toISOString(),
            completedAt: row.agentUpdateCompletedAt?.toISOString() ?? null,
          }
        : null,
    agentUpdateBrowsersWaitSince: row.agentUpdateBrowsersWaitSince?.toISOString() ?? null,
    agentUpdateFailedAttempts: row.agentUpdateFailedAttempts ?? 0,
    agentUpdateBrowsersCloseAt: row.agentUpdateBrowsersCloseAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    updatedAt: row.updatedAt.toISOString(),
    reach: organizationComputeReach(row),
  };
}

export type SandboxRecord = {
  id: string;
  accountId: string;
  workspaceId: string;
  kind: SandboxKind;
  name: string;
  enrollmentId: string | null;
  scope?: "organization" | "workspace" | "user";
  generation?: number;
  createdAt: string;
  updatedAt: string;
};

export function mapSandbox(row: typeof schema.sandboxes.$inferSelect): SandboxRecord {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    kind: row.kind as SandboxKind,
    name: row.name,
    enrollmentId: row.enrollmentId ?? null,
    scope: "workspace",
    generation: 1,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
