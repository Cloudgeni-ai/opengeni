import {
  canonicalModalCheckpointProviderBinding,
  decodeNativeSnapshotRef,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { decodeCanonicalBase64 } from "../column-values";
import { type Database, rawRows, withRlsContext } from "../database";
import { parseArchiveRevision } from "./lease-rows";
import type { SandboxArchiveRevision, SandboxNativeSnapshotRevision } from "./lease-types";
import { stableJson } from "@opengeni/contracts/values";

export type SandboxCheckpointArtifactState =
  | "candidate"
  | "current"
  | "previous"
  | "delete_pending"
  | "deleting"
  | "delete_failed"
  | "delete_fenced"
  | "delete_reserved"
  | "deleted";

export type SandboxCheckpointArtifactRegistration = {
  id: string;
  state: SandboxCheckpointArtifactState;
  objectId: string;
};

export class SandboxCheckpointArtifactRegistrationConflictError extends Error {
  readonly name = "SandboxCheckpointArtifactRegistrationConflictError";
}

function validatedModalCheckpoint(input: {
  workspaceArchive: string;
  workspaceArchiveMeta: SandboxArchiveRevision;
}): {
  bytes: Uint8Array;
  descriptor: SandboxNativeSnapshotRevision;
  objectKind: "modal_filesystem_snapshot" | "modal_directory_snapshot";
} {
  const descriptor = parseArchiveRevision(input.workspaceArchiveMeta);
  if (
    descriptor?.version !== 2 ||
    (descriptor.provider !== "modal_snapshot_filesystem" &&
      descriptor.provider !== "modal_snapshot_directory")
  ) {
    throw new Error("Checkpoint artifact registration requires a verified Modal snapshot");
  }
  const bytes = decodeCanonicalBase64(input.workspaceArchive);
  if (!bytes) {
    throw new Error("Checkpoint artifact archive is not canonical base64");
  }
  const native = decodeNativeSnapshotRef(bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (
    !native ||
    native.provider !== descriptor.provider ||
    native.snapshotId !== descriptor.snapshotId ||
    native.workspacePersistence !== descriptor.workspacePersistence ||
    descriptor.archiveBytes !== bytes.length ||
    descriptor.archiveSha256 !== sha256
  ) {
    throw new Error("Checkpoint artifact receipt does not match its verified descriptor");
  }
  return {
    bytes,
    descriptor,
    objectKind:
      descriptor.provider === "modal_snapshot_filesystem"
        ? "modal_filesystem_snapshot"
        : "modal_directory_snapshot",
  };
}

/**
 * Register the provider object immediately after snapshot creation returns,
 * before trying to publish it onto a lease. A failed/superseded publication can
 * therefore durably hand the object to GC instead of leaking it.
 */
export async function registerSandboxCheckpointArtifact(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    sourceLeaseId: string;
    sourceLeaseEpoch: number;
    sourceInstanceId: string;
    sourceWorkspaceGeneration: number;
    providerBindingKey: string;
    providerBinding: Record<string, unknown>;
    workspaceArchive: string;
    workspaceArchiveMeta: SandboxArchiveRevision;
    /**
     * Workspace checkpoints are identified by their exact capture source.
     * Provider-image builds instead use a provider-owned idempotency key: a
     * retry may run from a successor verifier lease but must converge on the
     * same exact immutable object. The first source remains immutable
     * provenance; only a byte-identical object in the same tenant/group may be
     * reused.
     */
    registrationIdentity?: "capture" | "provider_object";
  },
): Promise<SandboxCheckpointArtifactRegistration> {
  const verified = validatedModalCheckpoint(input);
  const providerIdentity = canonicalModalCheckpointProviderBinding(input.providerBinding);
  if (!providerIdentity || providerIdentity.key !== input.providerBindingKey) {
    throw new Error("Modal checkpoint provider binding key is invalid");
  }
  // The provider object already exists. Retry this idempotent transaction so
  // an unknown commit outcome is reconciled by reading the immutable row on the
  // next attempt. A true identity collision is authoritative and never retried.
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await withRlsContext(
        db,
        { accountId: input.accountId, workspaceId: input.workspaceId },
        async (scopedDb) => {
          const inserted = await scopedDb.execute<{
            id: string;
            state: SandboxCheckpointArtifactState;
            object_id: string;
          }>(sql`
        insert into sandbox_checkpoint_artifacts (
          account_id, workspace_id, sandbox_group_id, source_lease_id,
          source_lease_epoch, source_instance_id, source_workspace_generation,
          provenance, provider_backend, provider_binding_key, provider_binding,
          object_kind, object_id, archive_base64, archive_sha256, archive_bytes,
          descriptor, descriptor_revision
        ) values (
          ${input.accountId}, ${input.workspaceId}, ${input.sandboxGroupId},
          ${input.sourceLeaseId}, ${input.sourceLeaseEpoch}, ${input.sourceInstanceId},
          ${input.sourceWorkspaceGeneration}, 'native_capture', 'modal', ${providerIdentity.key},
          ${JSON.stringify(providerIdentity.binding)}::jsonb, ${verified.objectKind},
          ${verified.descriptor.snapshotId}, ${input.workspaceArchive},
          ${verified.descriptor.archiveSha256}, ${verified.bytes.length},
          ${JSON.stringify(verified.descriptor)}::jsonb, ${verified.descriptor.revision}
        )
        on conflict (provider_backend, provider_binding_key, object_id)
          do nothing
        returning id, state, object_id
      `);
          const row =
            inserted[0] ??
            (
              await scopedDb.execute<{
                id: string;
                state: SandboxCheckpointArtifactState;
                object_id: string;
                account_id: string;
                workspace_id: string;
                sandbox_group_id: string;
                source_lease_id: string;
                source_lease_epoch: number | string;
                source_instance_id: string | null;
                source_workspace_generation: number | string | null;
                provenance: string;
                archive_base64: string;
                archive_sha256: string;
                descriptor: unknown;
                descriptor_revision: string;
                object_kind: string;
                provider_binding: unknown;
              }>(sql`
            select id, state, object_id, account_id, workspace_id,
              sandbox_group_id, source_lease_id, source_lease_epoch,
              source_instance_id, source_workspace_generation, provenance,
              archive_base64, archive_sha256, descriptor, descriptor_revision,
              object_kind, provider_binding
            from sandbox_checkpoint_artifacts
            where provider_backend = 'modal'
              and provider_binding_key = ${providerIdentity.key}
              and object_id = ${verified.descriptor.snapshotId}
            limit 1
            for update
          `)
            )[0];
          const existingProviderObjectMatches =
            row &&
            "account_id" in row &&
            row.account_id === input.accountId &&
            row.workspace_id === input.workspaceId &&
            row.sandbox_group_id === input.sandboxGroupId &&
            row.provenance === "native_capture" &&
            row.archive_base64 === input.workspaceArchive &&
            row.archive_sha256 === verified.descriptor.archiveSha256 &&
            row.object_kind === verified.objectKind &&
            canonicalModalCheckpointProviderBinding(row.provider_binding)?.key ===
              providerIdentity.key;
          const existingCaptureObjectMatches =
            existingProviderObjectMatches &&
            stableJson(row.descriptor) === stableJson(verified.descriptor) &&
            row.descriptor_revision === verified.descriptor.revision;
          const existingCaptureMatches =
            existingCaptureObjectMatches &&
            row.source_lease_id === input.sourceLeaseId &&
            Number(row.source_lease_epoch) === input.sourceLeaseEpoch &&
            row.source_instance_id === input.sourceInstanceId &&
            row.source_workspace_generation !== null &&
            Number(row.source_workspace_generation) === input.sourceWorkspaceGeneration;
          if (
            !row ||
            ("account_id" in row &&
              (input.registrationIdentity === "provider_object"
                ? !existingProviderObjectMatches
                : !existingCaptureMatches))
          ) {
            throw new SandboxCheckpointArtifactRegistrationConflictError(
              "Modal checkpoint object identity collision",
            );
          }
          if (row.state === "deleted") {
            throw new SandboxCheckpointArtifactRegistrationConflictError(
              "Modal checkpoint object was already deleted",
            );
          }
          if (
            input.registrationIdentity === "provider_object" &&
            (row.state === "delete_fenced" || row.state === "delete_reserved")
          ) {
            // A fenced or reserved checkpoint leaves that state only through
            // the owner's resolve routine, so an object an operator is
            // deleting can never be revived into a live checkpoint. The owner
            // requeues a fenced one when this deployment owns the binding
            // again.
            throw new SandboxCheckpointArtifactRegistrationConflictError(
              "Modal checkpoint object is fenced until its owner resolves it",
            );
          }
          if (
            input.registrationIdentity === "provider_object" &&
            (row.state === "delete_pending" || row.state === "delete_failed")
          ) {
            await scopedDb.execute(sql`
              update sandbox_checkpoint_artifacts set
                state = 'candidate',
                delete_after = null,
                delete_claim_id = null,
                delete_claimed_at = null,
                delete_fence_refusals = 0,
                last_delete_error = null,
                updated_at = now()
              where id = ${row.id}
                and state in ('delete_pending', 'delete_failed')
            `);
            return { id: row.id, state: "candidate", objectId: row.object_id };
          }
          return { id: row.id, state: row.state, objectId: row.object_id };
        },
      );
    } catch (error) {
      if (error instanceof SandboxCheckpointArtifactRegistrationConflictError) {
        throw error;
      }
      lastError = error;
    }
  }
  throw lastError;
}

/** Hand an unpublished candidate to asynchronous GC. Referenced artifacts are
 * protected both here and by the global claim function. */
export async function markSandboxCheckpointArtifactDeletePending(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    artifactId: string;
    reason?: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb.execute<{ id: string }>(sql`
        update sandbox_checkpoint_artifacts artifact set
          state = 'delete_pending',
          delete_after = now(),
          last_delete_error = ${input.reason?.slice(0, 4000) ?? null},
          updated_at = now()
        where artifact.id = ${input.artifactId}
          and artifact.state in ('candidate', 'delete_failed')
          and not exists (
            select 1 from sandbox_leases lease
            where lease.current_checkpoint_artifact_id = artifact.id
               or lease.previous_checkpoint_artifact_id = artifact.id
          )
          and not exists (
            select 1
            from rig_versions version
            cross join lateral jsonb_each(version.provider_images) provider_image
            where version.workspace_id = ${input.workspaceId}
              and provider_image.value ->> 'artifactId' = artifact.id::text
              and provider_image.value ->> 'status' = 'ready'
          )
          and not exists (
            select 1
            from rig_changes change
            join rig_versions base
              on base.id = change.base_version_id
             and base.workspace_id = change.workspace_id
             and base.active = true
            where change.workspace_id = ${input.workspaceId}
              and change.status in ('verifying', 'proposed')
              and change.verification #>> '{providerImage,artifactId}' = artifact.id::text
              and change.verification #>> '{providerImage,status}' = 'ready'
          )
        returning artifact.id
      `);
      return rows.length > 0;
    },
  );
}

export type SandboxCheckpointArtifactGcClaim = {
  id: string;
  providerBackend: string;
  providerBindingKey: string;
  providerBinding: Record<string, unknown>;
  objectKind: "modal_filesystem_snapshot" | "modal_directory_snapshot";
  objectId: string;
  deleteAttempts: number;
};

export async function claimSandboxCheckpointArtifactsForGc(
  db: Database,
  input: { claimId: string; limit: number; claimTtlMs: number },
): Promise<SandboxCheckpointArtifactGcClaim[]> {
  const rows = await rawRows<{
    id: string;
    provider_backend: string;
    provider_binding_key: string;
    provider_binding: Record<string, unknown>;
    object_kind: "modal_filesystem_snapshot" | "modal_directory_snapshot";
    object_id: string;
    delete_attempts: number | string;
  }>(
    db,
    sql`select * from opengeni_private.claim_sandbox_checkpoint_artifacts(
      ${input.claimId}::uuid, ${input.limit}, ${input.claimTtlMs}
    )`,
  );
  return rows.map((row) => ({
    id: row.id,
    providerBackend: row.provider_backend,
    providerBindingKey: row.provider_binding_key,
    providerBinding: row.provider_binding,
    objectKind: row.object_kind,
    objectId: row.object_id,
    deleteAttempts: Number(row.delete_attempts),
  }));
}

export async function settleSandboxCheckpointArtifactGc(
  db: Database,
  input: {
    artifactId: string;
    claimId: string;
    deleted: boolean;
    error?: string | null;
    retryAfterMs: number;
  },
): Promise<boolean> {
  const rows = await rawRows<{ settled: boolean }>(
    db,
    sql`select opengeni_private.settle_sandbox_checkpoint_artifact(
      ${input.artifactId}::uuid, ${input.claimId}::uuid, ${input.deleted},
      ${input.error?.slice(0, 4000) ?? null}, ${input.retryAfterMs}
    ) as settled`,
  );
  return rows[0]?.settled === true;
}

export async function pruneDeletedSandboxCheckpointArtifacts(
  db: Database,
  retentionMs: number,
  limit: number,
): Promise<number> {
  const rows = await rawRows<{ pruned: number | string }>(
    db,
    sql`select opengeni_private.prune_deleted_sandbox_checkpoint_artifacts(
      ${retentionMs}, ${limit}
    ) as pruned`,
  );
  return Number(rows[0]?.pruned ?? 0);
}

export async function requestDueSandboxRotationsGlobal(
  db: Database,
  leadMs: number,
  limit: number,
): Promise<number> {
  const rows = await rawRows<{ requested: number | string }>(
    db,
    sql`select opengeni_private.request_due_sandbox_rotations(
      ${leadMs}, ${limit}
    ) as requested`,
  );
  return Number(rows[0]?.requested ?? 0);
}

export const SANDBOX_CHECKPOINT_ARTIFACT_STATES = [
  "candidate",
  "current",
  "previous",
  "delete_pending",
  "deleting",
  "delete_failed",
  "delete_fenced",
  "delete_reserved",
  "deleted",
] as const satisfies readonly SandboxCheckpointArtifactState[];

export async function countSandboxCheckpointArtifactsByState(
  db: Database,
): Promise<Record<SandboxCheckpointArtifactState, number>> {
  const counts = Object.fromEntries(
    SANDBOX_CHECKPOINT_ARTIFACT_STATES.map((state) => [state, 0]),
  ) as Record<SandboxCheckpointArtifactState, number>;
  const rows = await rawRows<{ state: string; count: number | string }>(
    db,
    sql`select state, count
        from opengeni_private.sandbox_checkpoint_artifact_inventory()`,
  );
  for (const row of rows) {
    if ((SANDBOX_CHECKPOINT_ARTIFACT_STATES as readonly string[]).includes(row.state)) {
      counts[row.state as SandboxCheckpointArtifactState] = Number(row.count);
    }
  }
  return counts;
}

export type SandboxRotationBacklog = {
  requested: number;
  overdue: number;
  turnBlocked: number;
  directBlocked: number;
  processBlocked: number;
  interactionBlocked: number;
};

export async function readSandboxRotationBacklog(db: Database): Promise<SandboxRotationBacklog> {
  const rows = await rawRows<{
    requested: number | string;
    overdue: number | string;
    turn_blocked: number | string;
    direct_blocked: number | string;
    process_blocked: number | string;
    interaction_blocked: number | string;
  }>(
    db,
    sql`select backlog.*,
          opengeni_private.sandbox_rotation_interaction_blocked() as interaction_blocked
        from opengeni_private.sandbox_rotation_backlog() backlog`,
  );
  const row = rows[0];
  return {
    requested: Number(row?.requested ?? 0),
    overdue: Number(row?.overdue ?? 0),
    turnBlocked: Number(row?.turn_blocked ?? 0),
    directBlocked: Number(row?.direct_blocked ?? 0),
    processBlocked: Number(row?.process_blocked ?? 0),
    interactionBlocked: Number(row?.interaction_blocked ?? 0),
  };
}

export type SandboxCheckpointStaleness = {
  /** Live Modal boxes holding a write their last checkpoint did not capture. */
  dirty: number;
  stale4h: number;
  stale12h: number;
  /** Age of the oldest such write (clamped to box creation), seconds. */
  maxAgeSeconds: number;
};

/** Content-free fleet signal: how long live boxes have held unsaved changes. */
export async function readSandboxCheckpointStaleness(
  db: Database,
): Promise<SandboxCheckpointStaleness> {
  const [row] = await rawRows<{
    dirty: number | string;
    stale_4h: number | string;
    stale_12h: number | string;
    max_age_seconds: number | string;
  }>(db, sql`select * from opengeni_private.sandbox_checkpoint_staleness()`);
  return {
    dirty: Number(row?.dirty ?? 0),
    stale4h: Number(row?.stale_4h ?? 0),
    stale12h: Number(row?.stale_12h ?? 0),
    maxAgeSeconds: Number(row?.max_age_seconds ?? 0),
  };
}

/** Content-free, cross-workspace operator signal reconstructed from committed
 * audit receipts. Unlike process-local counters, a worker crash after commit
 * cannot erase this short-lived warning window. */
export async function readRecentSandboxRecoveryObservations(db: Database): Promise<{
  providerLosses: number;
  fallbackSelections: number;
  freshWorkspaceSelections: number;
}> {
  const [row] = await rawRows<{
    provider_losses: number | string;
    fallback_selections: number | string;
    fresh_workspace_selections?: number | string;
  }>(db, sql`select * from opengeni_private.sandbox_recovery_observations()`);
  return {
    providerLosses: Number(row?.provider_losses ?? 0),
    fallbackSelections: Number(row?.fallback_selections ?? 0),
    freshWorkspaceSelections: Number(row?.fresh_workspace_selections ?? 0),
  };
}

export type LegacyModalCheckpointSlot = {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
  leaseId: string;
  leaseEpoch: number;
  instanceId: string;
  workspaceGeneration: number;
  slot: "current" | "previous";
  archiveBase64: string;
  descriptor: SandboxNativeSnapshotRevision;
};

export async function listLegacyModalCheckpointSlots(
  db: Database,
  limit = 100,
): Promise<LegacyModalCheckpointSlot[]> {
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    sandbox_group_id: string;
    lease_id: string;
    lease_epoch: number | string;
    instance_id: string;
    workspace_generation: number | string;
    slot: "current" | "previous";
    archive_base64: string;
    descriptor: unknown;
  }>(db, sql`select * from opengeni_private.list_legacy_modal_checkpoint_slots(${limit})`);
  return rows.flatMap((row) => {
    const descriptor = parseArchiveRevision(row.descriptor);
    return descriptor?.version === 2
      ? [
          {
            accountId: row.account_id,
            workspaceId: row.workspace_id,
            sandboxGroupId: row.sandbox_group_id,
            leaseId: row.lease_id,
            leaseEpoch: Number(row.lease_epoch),
            instanceId: row.instance_id,
            workspaceGeneration: Number(row.workspace_generation),
            slot: row.slot,
            archiveBase64: row.archive_base64,
            descriptor,
          },
        ]
      : [];
  });
}

export type LegacyModalCheckpointAdoptionTarget = Omit<LegacyModalCheckpointSlot, "instanceId"> & {
  providerBindingKey: string;
  providerBinding: Record<string, unknown>;
  /** A cold restore may adopt only while this exact rematerialization still
   * owns the warming lease. Live-lease migration leaves this unset. */
  rematerializationId?: string;
};

/** Atomically register and attach an exact historical Modal archive slot.
 *
 * Legacy receipts have no trustworthy capture-instance or capture-generation
 * metadata, so their immutable row records typed unknown provenance instead of
 * inventing those values. The lease lock, object insert, slot reference, and
 * artifact state transition commit together: a fenced adoption can never leave
 * an unreferenced candidate that GC might delete while the legacy slot still
 * depends on that provider object. */
export async function adoptLegacyModalCheckpointArtifact(
  db: Database,
  input: LegacyModalCheckpointAdoptionTarget,
): Promise<boolean> {
  const verified = validatedModalCheckpoint({
    workspaceArchive: input.archiveBase64,
    workspaceArchiveMeta: input.descriptor,
  });
  const providerIdentity = canonicalModalCheckpointProviderBinding(input.providerBinding);
  if (!providerIdentity || providerIdentity.key !== input.providerBindingKey) {
    throw new Error("Modal checkpoint provider binding key is invalid");
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const leaseRows = await scopedDb.execute<{
        id: string;
        current_checkpoint_artifact_id: string | null;
        previous_checkpoint_artifact_id: string | null;
      }>(sql`
        select lease.id, lease.current_checkpoint_artifact_id,
          lease.previous_checkpoint_artifact_id
        from sandbox_leases lease
        where lease.id = ${input.leaseId}::uuid
          and lease.account_id = ${input.accountId}::uuid
          and lease.workspace_id = ${input.workspaceId}::uuid
          and lease.sandbox_group_id = ${input.sandboxGroupId}::uuid
          and lease.lease_epoch = ${input.leaseEpoch}
          and lease.workspace_generation = ${input.workspaceGeneration}
          and lease.backend = 'modal'
          and lease.liveness in ('warming', 'warm', 'draining')
          ${
            input.rematerializationId
              ? sql`and lease.liveness = 'warming'
                    and lease.resume_state #>> '{opengeniRecovery,restore,rematerializationId}' =
                      ${input.rematerializationId}
                    and lease.resume_state #>> '{opengeniRecovery,restore,status}' in
                      ('restoring', 'verifying')`
              : sql``
          }
          and ${
            input.slot === "current"
              ? sql`lease.archive_generation = lease.workspace_generation
                    and lease.resume_state #>> '{sessionState,workspaceArchive}' =
                      ${input.archiveBase64}
                    and lease.resume_state #> '{sessionState,workspaceArchiveMeta}' =
                      ${JSON.stringify(input.descriptor)}::jsonb`
              : sql`lease.resume_state #>> '{sessionState,workspaceArchivePrev}' =
                      ${input.archiveBase64}
                    and lease.resume_state #> '{sessionState,workspaceArchivePrevMeta}' =
                      ${JSON.stringify(input.descriptor)}::jsonb`
          }
        for update
      `);
      const lease = leaseRows[0];
      if (!lease) return false;
      const existingReference =
        input.slot === "current"
          ? lease.current_checkpoint_artifact_id
          : lease.previous_checkpoint_artifact_id;
      if (existingReference !== null) {
        const exact = await scopedDb.execute<{ id: string }>(sql`
          select artifact.id
          from sandbox_checkpoint_artifacts artifact
          where artifact.id = ${existingReference}::uuid
            and artifact.account_id = ${input.accountId}::uuid
            and artifact.workspace_id = ${input.workspaceId}::uuid
            and artifact.sandbox_group_id = ${input.sandboxGroupId}::uuid
            and artifact.source_lease_id = ${input.leaseId}::uuid
            and artifact.source_lease_epoch = ${input.leaseEpoch}
            and artifact.source_instance_id is null
            and artifact.source_workspace_generation is null
            and artifact.provenance = 'legacy_provider_adopted'
            and artifact.provider_backend = 'modal'
            and artifact.provider_binding_key = ${providerIdentity.key}
            and artifact.object_kind = ${verified.objectKind}
            and artifact.object_id = ${verified.descriptor.snapshotId}
            and artifact.archive_base64 = ${input.archiveBase64}
            and artifact.archive_sha256 = ${verified.descriptor.archiveSha256}
            and artifact.descriptor = ${JSON.stringify(verified.descriptor)}::jsonb
            and artifact.descriptor_revision = ${verified.descriptor.revision}
            and artifact.state = ${input.slot}
        `);
        return exact.length === 1;
      }

      const inserted = await scopedDb.execute<{
        id: string;
        state: SandboxCheckpointArtifactState;
      }>(sql`
        insert into sandbox_checkpoint_artifacts (
          account_id, workspace_id, sandbox_group_id, source_lease_id,
          source_lease_epoch, source_instance_id, source_workspace_generation,
          provenance, provider_backend, provider_binding_key, provider_binding,
          object_kind, object_id, archive_base64, archive_sha256, archive_bytes,
          descriptor, descriptor_revision
        ) values (
          ${input.accountId}, ${input.workspaceId}, ${input.sandboxGroupId},
          ${input.leaseId}, ${input.leaseEpoch}, null, null,
          'legacy_provider_adopted', 'modal', ${providerIdentity.key},
          ${JSON.stringify(providerIdentity.binding)}::jsonb, ${verified.objectKind},
          ${verified.descriptor.snapshotId}, ${input.archiveBase64},
          ${verified.descriptor.archiveSha256}, ${verified.bytes.length},
          ${JSON.stringify(verified.descriptor)}::jsonb, ${verified.descriptor.revision}
        )
        on conflict (provider_backend, provider_binding_key, object_id)
          do nothing
        returning id, state
      `);

      const artifact =
        inserted[0] ??
        (
          await scopedDb.execute<{
            id: string;
            state: SandboxCheckpointArtifactState;
            account_id: string;
            workspace_id: string;
            sandbox_group_id: string;
            source_lease_id: string;
            source_lease_epoch: number | string;
            source_instance_id: string | null;
            source_workspace_generation: number | string | null;
            provenance: string;
            archive_base64: string;
            archive_sha256: string;
            descriptor: unknown;
            descriptor_revision: string;
            object_kind: string;
          }>(sql`
            select id, state, account_id, workspace_id, sandbox_group_id,
              source_lease_id, source_lease_epoch, source_instance_id,
              source_workspace_generation, provenance, archive_base64,
              archive_sha256, descriptor, descriptor_revision, object_kind
            from sandbox_checkpoint_artifacts
            where provider_backend = 'modal'
              and provider_binding_key = ${providerIdentity.key}
              and object_id = ${verified.descriptor.snapshotId}
            limit 1
            for update
          `)
        )[0];
      const exactExisting =
        artifact !== undefined &&
        (!("account_id" in artifact) ||
          (artifact.account_id === input.accountId &&
            artifact.workspace_id === input.workspaceId &&
            artifact.sandbox_group_id === input.sandboxGroupId &&
            artifact.source_lease_id === input.leaseId &&
            Number(artifact.source_lease_epoch) === input.leaseEpoch &&
            artifact.source_instance_id === null &&
            artifact.source_workspace_generation === null &&
            artifact.provenance === "legacy_provider_adopted" &&
            artifact.archive_base64 === input.archiveBase64 &&
            artifact.archive_sha256 === verified.descriptor.archiveSha256 &&
            stableJson(artifact.descriptor) === stableJson(verified.descriptor) &&
            artifact.descriptor_revision === verified.descriptor.revision &&
            artifact.object_kind === verified.objectKind));
      if (!artifact || !exactExisting || artifact.state === "deleted") {
        throw new SandboxCheckpointArtifactRegistrationConflictError(
          "Modal checkpoint object identity collision",
        );
      }

      if (artifact.state !== "candidate") {
        throw new SandboxCheckpointArtifactRegistrationConflictError(
          "Legacy Modal checkpoint is already owned by another archive slot",
        );
      }

      const published = await scopedDb.execute<{ id: string }>(sql`
        update sandbox_checkpoint_artifacts set
          state = ${input.slot}, published_at = coalesce(published_at, now()),
          delete_after = null, last_delete_error = null, updated_at = now()
        where id = ${artifact.id}::uuid and state = 'candidate'
        returning id
      `);
      if (published.length !== 1) {
        throw new Error("Legacy Modal checkpoint adoption lost its locked provider object");
      }
      const attached = await scopedDb.execute<{ id: string }>(sql`
        update sandbox_leases lease set
          ${
            input.slot === "current"
              ? sql`current_checkpoint_artifact_id = ${artifact.id}::uuid`
              : sql`previous_checkpoint_artifact_id = ${artifact.id}::uuid`
          },
          updated_at = now()
        where lease.id = ${input.leaseId}::uuid
          and ${
            input.slot === "current"
              ? sql`lease.current_checkpoint_artifact_id is null`
              : sql`lease.previous_checkpoint_artifact_id is null`
          }
        returning lease.id
      `);
      if (attached.length !== 1) {
        throw new Error("Legacy Modal checkpoint adoption lost its locked archive slot");
      }
      return true;
    },
  );
}
