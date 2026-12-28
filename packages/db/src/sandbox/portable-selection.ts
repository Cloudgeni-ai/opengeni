import {
  SandboxRecoveryTarget,
  parseWorkspaceArchiveObjectKey,
  validateWorkspaceArchiveObjectRef,
} from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import * as schema from "../schema";
import type { Database } from "../database";
import { canonicalSessionCommandHash } from "../session-control/command-receipts";
import {
  FRESH_WORKSPACE_RECOVERY_KEY,
  type FreshWorkspaceRecoveryMarker,
  LIVE_CANONICAL_TURN_HOLDER_PREDICATE,
  REPLACEMENT_FAILED_DIAGNOSTIC,
  currentWorkspaceArchiveWasAbandoned,
  pendingFreshWorkspaceRecovery,
  providerLossRecord,
  recoveryStateFromLeaseRow,
} from "./lease-rows";
import type { LeaseRow } from "./lease-types";
import {
  AUTOMATIC_SANDBOX_RECOVERY_SUBJECT,
  FRESH_WORKSPACE_RECOVERY_ACTION,
  SandboxRecoveryConflictError,
  automaticCheckpointMarker,
  freshWorkspaceAuthorizationTx,
  providerLossEvidenceTx,
  recoveryTargetForSession,
  sandboxGroupMembersTx,
} from "./recovery-evidence";

// A copy made concurrently is evidence, not a managed save. The existing
// historical pointer survives every cold reset (including the SQL reaper).
// Tag it so neither a historical UUID nor an automatic decision can consume
// it, even after a failed creation has advanced the epoch.
export const PORTABLE_SELECTION = "sandbox.portable_copy.selected";

export const PORTABLE_PREFIX = "portable:";

export function portableSelectionId(row: LeaseRow): string | null {
  const value = row.resume_state?.opengeniHistoricalArchiveRecoveryId;
  return typeof value === "string" && value.startsWith(PORTABLE_PREFIX)
    ? value.slice(PORTABLE_PREFIX.length)
    : null;
}

const portableDigest = z.string().regex(/^[a-f0-9]{64}$/u);

export const portableScope = z.strictObject({
  accountId: z.uuid(),
  workspaceId: z.uuid(),
  sessionId: z.uuid(),
  subjectId: z.string().trim().min(1).max(512),
});

const portableDecision = portableScope.extend({
  operationId: z.uuid(),
  reason: z.string().trim().min(1).max(2000),
  target: SandboxRecoveryTarget,
  members: z
    .array(
      z.strictObject({
        id: z.uuid(),
        activeEpoch: z.int().nonnegative(),
        authorityEpoch: z.int().positive(),
      }),
    )
    .nonempty(),
});

const portableRequest = portableDecision.extend({
  action: z.literal("select"),
  acceptConcurrentGap: z.literal(true),
  verifiedReadback: z.literal(true),
  compatibleReaders: z.literal(true),
  /** The exact pending automatic empty-workspace decision this selection
   * replaces, from preview. Required while one is pending, absent otherwise. */
  supersedesFreshWorkspaceOperationId: z.uuid().optional(),
  source: z.strictObject({
    leaseId: z.uuid(),
    leaseEpoch: z.int().nonnegative(),
    instanceId: z.string().min(1),
    workspaceGeneration: z.int().nonnegative(),
  }),
  versionTokenSha256: portableDigest,
  ref: z.strictObject({
    schema: z.literal("sandbox_archive_object_v1"),
    key: z.string(),
    backend: z.enum(["azure-blob", "aws-s3", "s3-compatible", "gcs"]),
    bytes: z.int().positive(),
    sha256: portableDigest,
  }),
  descriptor: z.strictObject({
    version: z.literal(1),
    revision: z.string(),
    capturedAt: z.iso.datetime(),
    archiveSha256: portableDigest,
    archiveBytes: z.int().positive(),
    workspace: z.strictObject({
      algorithm: z.literal("sha256"),
      sha256: portableDigest,
      entryCount: z.int().nonnegative(),
      fileCount: z.int().nonnegative(),
      totalFileBytes: z.int().nonnegative(),
    }),
  }),
});

export const portableCommand = z.discriminatedUnion("action", [
  portableRequest,
  portableDecision.extend({
    action: z.literal("withdraw"),
    selectedOperationId: z.uuid(),
    acceptResumeNormalRecovery: z.literal(true),
  }),
]);

type PortableRequest = z.infer<typeof portableRequest>;

export type PortableHydration = Pick<
  PortableRequest,
  "operationId" | "ref" | "descriptor" | "versionTokenSha256"
> & { lostInstanceId: string };

export function requirePortable(value: unknown): asserts value {
  if (!value)
    throw new SandboxRecoveryConflictError(
      "Portable recovery evidence or target changed; preview again",
    );
}

/** A pending empty-workspace decision the system made on its own, which an
 * operator selection of a verified independent copy may replace before any
 * empty box was published. Never a person's explicit decision. */
export async function supersedableFreshWorkspaceRecoveryTx(
  tx: Database,
  row: LeaseRow,
): Promise<FreshWorkspaceRecoveryMarker | null> {
  const marker = pendingFreshWorkspaceRecovery(row.resume_state);
  if (!marker || marker.source === "explicit" || marker.abandonedRevision) return null;
  if ((await freshWorkspaceAuthorizationTx(tx, row))?.operationId !== marker.operationId)
    return null;
  const [audit] = await tx
    .select({ subjectId: schema.auditEvents.subjectId, metadata: schema.auditEvents.metadata })
    .from(schema.auditEvents)
    .where(
      and(
        eq(schema.auditEvents.id, marker.operationId),
        eq(schema.auditEvents.accountId, row.account_id),
        eq(schema.auditEvents.workspaceId, row.workspace_id),
        eq(schema.auditEvents.targetId, row.sandbox_group_id),
        eq(schema.auditEvents.action, FRESH_WORKSPACE_RECOVERY_ACTION),
      ),
    );
  return audit?.subjectId === AUTOMATIC_SANDBOX_RECOVERY_SUBJECT &&
    audit.metadata.reason !== "restore_abandoned"
    ? marker
    : null;
}

export function withoutFreshWorkspaceRecovery(row: LeaseRow): LeaseRow {
  const { [FRESH_WORKSPACE_RECOVERY_KEY]: _, ...resumeState } = row.resume_state ?? {};
  return { ...row, resume_state: resumeState };
}

export function matchesPortableSource(row: LeaseRow, request: PortableRequest): boolean {
  const { source, target, descriptor, ref } = request;
  const recovery = recoveryStateFromLeaseRow(row);
  const loss = providerLossRecord(row.resume_state);
  const prior = recovery.archive.current;
  return (
    row.account_id === request.accountId &&
    row.workspace_id === request.workspaceId &&
    row.backend === "modal" &&
    (row.resume_backend_id ?? row.backend) === "modal" &&
    row.id === target.leaseId &&
    row.sandbox_group_id === target.sandboxGroupId &&
    Number(row.lease_epoch) === target.leaseEpoch &&
    Number(row.workspace_generation) === target.workspaceGeneration &&
    target.archiveGeneration !== null &&
    row.archive_generation !== null &&
    Number(row.archive_generation) === target.archiveGeneration &&
    target.archiveGeneration < target.workspaceGeneration &&
    recovery.archive.status === "available" &&
    prior?.version === 1 &&
    prior.revision === target.revision &&
    !currentWorkspaceArchiveWasAbandoned(row) &&
    !row.current_checkpoint_artifact_id &&
    !row.public_recovery &&
    !recovery.continuity &&
    !row.archive_capture_id &&
    !row.archive_capture_concurrent_capture_id &&
    !row.archive_tar_reader_id &&
    !row.reaper_hold_id &&
    !pendingFreshWorkspaceRecovery(row.resume_state) &&
    !row.resume_state?.opengeniWorkspaceRecoveryRequest &&
    automaticCheckpointMarker(row.resume_state)?.status !== "accepted" &&
    loss?.leaseId === row.id &&
    source.leaseId === row.id &&
    source.instanceId === loss.instanceId &&
    (recovery.provider.status !== "missing" ||
      !recovery.provider.instanceId ||
      recovery.provider.instanceId === source.instanceId) &&
    source.leaseEpoch === loss.lostEpoch &&
    loss.lostEpoch < target.leaseEpoch &&
    source.workspaceGeneration === loss.workspaceGeneration &&
    loss.workspaceGeneration === target.workspaceGeneration &&
    Date.parse(descriptor.capturedAt) > Date.parse(prior.capturedAt) &&
    Date.parse(descriptor.capturedAt) <= Date.parse(loss.observedAt) &&
    !!parseWorkspaceArchiveObjectKey(ref.key)?.uploadId &&
    !!validateWorkspaceArchiveObjectRef(ref, { ...request, sandboxGroupId: row.sandbox_group_id })
  );
}

// A resolved creation may name the lost box or an unpublished replacement
// whose termination was already recorded. Never adopt a different successor.
export function portableCreateSettled(row: LeaseRow, request: PortableRequest) {
  const prior = row.provider_create_attempt;
  const { provider } = recoveryStateFromLeaseRow(row);
  return (
    !prior ||
    (!!prior.instanceId &&
      ((prior.instanceId === request.source.instanceId &&
        prior.leaseEpoch < request.source.leaseEpoch) ||
        (prior.leaseEpoch > request.source.leaseEpoch &&
          prior.leaseEpoch < request.target.leaseEpoch &&
          prior.instanceId === provider.instanceId &&
          provider.diagnostic === REPLACEMENT_FAILED_DIAGNOSTIC)))
  );
}

export async function portableSelection(
  tx: Database,
  row: LeaseRow,
): Promise<PortableRequest | null> {
  const id = portableSelectionId(row);
  if (!id || !z.uuid().safeParse(id).success) return null;
  const [audit] = await tx
    .select()
    .from(schema.auditEvents)
    .where(
      and(
        eq(schema.auditEvents.id, id),
        eq(schema.auditEvents.accountId, row.account_id),
        eq(schema.auditEvents.workspaceId, row.workspace_id),
        eq(schema.auditEvents.action, PORTABLE_SELECTION),
        eq(schema.auditEvents.targetType, "sandbox_group"),
        eq(schema.auditEvents.targetId, row.sandbox_group_id),
      ),
    );
  const parsed = portableRequest.safeParse(audit?.metadata.request);
  if (!audit || !parsed.success) return null;
  const request = parsed.data;
  const recovery = recoveryStateFromLeaseRow(row);
  if (
    request.operationId !== id ||
    request.subjectId !== audit.subjectId ||
    audit.metadata.requestHash !== canonicalSessionCommandHash(request) ||
    !matchesPortableSource(row, request) ||
    (row.resume_state?.opengeniRecovery as Record<string, unknown> | undefined)
      ?.lateArchiveCapture != null ||
    canonicalSessionCommandHash(audit.metadata.loss ?? null) !==
      canonicalSessionCommandHash(providerLossRecord(row.resume_state)) ||
    canonicalSessionCommandHash(audit.metadata.prior ?? null) !==
      canonicalSessionCommandHash(recovery.archive.current)
  )
    return null;
  const members = await sandboxGroupMembersTx(tx, {
    ...request,
    sandboxGroupId: row.sandbox_group_id,
  });
  const session = members.find((m) => m.id === request.sessionId);
  if (
    !session ||
    canonicalSessionCommandHash(members) !== canonicalSessionCommandHash(request.members)
  )
    return null;
  if (row.liveness === "cold") {
    if (
      row.instance_id !== null ||
      Number(row.refcount) !== 0 ||
      !portableCreateSettled(row, request) ||
      !(await providerLossEvidenceTx(tx, row, recovery)) ||
      canonicalSessionCommandHash(request.target) !==
        canonicalSessionCommandHash(recoveryTargetForSession(row, session))
    )
      return null;
  } else {
    if (row.liveness !== "warming" || Number(row.turn_holders) !== 1 || Number(row.refcount) !== 1)
      return null;
    const [holder] = await tx.execute<{ subject_id: string }>(
      sql`select holder.subject_id from sandbox_lease_holders holder
        where holder.lease_id=${row.id} and holder.kind='turn'
          and holder.holder_id like 'turn-attempt:%' and ${LIVE_CANONICAL_TURN_HOLDER_PREDICATE}`,
    );
    if (holder?.subject_id !== session.id) return null;
  }
  return request;
}
