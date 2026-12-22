import {
  backendForNativeSnapshotProvider,
  canonicalModalCheckpointProviderBinding,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { type Database, withRlsContext } from "../database";
import { wakeSandboxLifecycleWaitersTx } from "../sessions/turn-metadata";
import {
  REPLACEMENT_FAILED_DIAGNOSTIC,
  continuityRecoveryFromLeaseRow,
  hasCompleteWorkspaceArchive,
  mapLeaseRow,
  parseArchiveRevision,
  pendingFreshWorkspaceRecovery,
  providerLossRecordWithWorkspaceAbsent,
  recoveryResumeState,
  recoveryStateFromLeaseRow,
  resumeStateWithPreservedArchives,
  resumeStateWithRecovery,
} from "./lease-rows";
import type {
  LeaseRow,
  LeaseSnapshot,
  SandboxNativeSnapshotRevision,
  SandboxRecoveryState,
  SandboxRestoreStatus,
} from "./lease-types";
import { portableSelection, portableSelectionId } from "./portable-selection";
import {
  type BeginSandboxRematerializationResult,
  type SandboxCheckpointRestoreArtifact,
  authorizedHistoricalArchiveGeneration,
  validatedLegacyNativeSnapshotAdoption,
} from "./recovery-state";

/** Records the single cold->warming winner's exact restore attempt. The lease
 * election remains the sole spawner guard; this adds durable selected-revision
 * and progress truth under the same epoch. */
export async function beginSandboxRematerialization(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    rematerializationId: string;
    /** Optional durable per-session fallback envelope. When the lease has no
     *  archive yet, its archive fields are imported under this same row lock so
     *  restoration can never consume bytes that were not durably selected by
     *  the lease attempt. Provider/session state is never imported here. */
    archiveSource?: Record<string, unknown> | null;
    /** One-time adoption of a native provider receipt written before the v2
     * descriptor split. The runtime derives v2 identity from the exact opaque
     * bytes. A metadata-less receipt is accepted only at generation zero; a v1
     * descriptor is accepted only when its byte hash and archive generation are
     * already current. Tar payloads and generation gaps remain ineligible. */
    legacyNativeArchive?: {
      archiveBase64: string;
      descriptor: SandboxNativeSnapshotRevision;
    } | null;
  },
): Promise<BeginSandboxRematerializationResult> {
  const legacyNativeArchive = validatedLegacyNativeSnapshotAdoption(input.legacyNativeArchive);
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const rows = await tx.execute<LeaseRow>(sql`
          select * from sandbox_leases
          where workspace_id = ${input.workspaceId}
            and sandbox_group_id = ${input.sandboxGroupId}
          for update
        `);
        const row = rows[0];
        if (!row || row.liveness !== "warming" || Number(row.lease_epoch) !== input.expectedEpoch) {
          return {
            status: "blocked" as const,
            code: "stale_epoch" as const,
            lease: row ? mapLeaseRow(row) : null,
          };
        }
        // Every member was already told the workspace is empty. No archive,
        // including a per-session legacy fallback, may be restored under it.
        if (pendingFreshWorkspaceRecovery(row.resume_state)) {
          return {
            status: "blocked" as const,
            code: "fresh_workspace_pending" as const,
            lease: mapLeaseRow(row),
          };
        }
        let workingResumeState = row.resume_state;
        let workingRow = row;
        let current = recoveryStateFromLeaseRow(workingRow);
        let importedArchiveGeneration = false;
        if (current.archive.status === "none" && input.archiveSource) {
          const imported = resumeStateWithPreservedArchives(
            workingResumeState,
            input.archiveSource,
          );
          if (imported !== workingResumeState) {
            workingResumeState = imported;
            workingRow = { ...workingRow, resume_state: imported };
            current = recoveryStateFromLeaseRow(workingRow);
            // A session fallback is the last verified archive from before the
            // lease acquired generation-aware ownership. Importing it is the
            // one-time protocol-v2 handoff: bind it to the currently locked
            // workspace generation in the same transaction that selects it.
            // Runtime still verifies the selected receipt/archive according to
            // its kind before the warming lease may commit warm.
            if (current.archive.status === "available" && current.archive.current) {
              workingRow = {
                ...workingRow,
                archive_generation: workingRow.workspace_generation,
              };
              importedArchiveGeneration = true;
            }
          }
        }
        if (legacyNativeArchive) {
          const sessionState =
            workingResumeState?.sessionState && typeof workingResumeState.sessionState === "object"
              ? (workingResumeState.sessionState as Record<string, unknown>)
              : null;
          const descriptor = legacyNativeArchive.descriptor;
          const existingDescriptor = parseArchiveRevision(sessionState?.workspaceArchiveMeta);
          const metadataLessGenerationZero =
            current.archive.status === "unverified" &&
            Number(workingRow.workspace_generation) === 0 &&
            workingRow.archive_generation === null;
          const v1DescriptorAlreadyCurrent =
            existingDescriptor?.version === 1 &&
            existingDescriptor.archiveBytes === descriptor.archiveBytes &&
            existingDescriptor.archiveSha256 === descriptor.archiveSha256 &&
            workingRow.archive_generation !== null &&
            Number(workingRow.archive_generation) === Number(workingRow.workspace_generation);
          if (
            (metadataLessGenerationZero || v1DescriptorAlreadyCurrent) &&
            backendForNativeSnapshotProvider(descriptor.provider) ===
              (workingRow.resume_backend_id ?? workingRow.backend) &&
            sessionState?.workspaceArchive === legacyNativeArchive.archiveBase64
          ) {
            const adoptedSessionState = {
              ...sessionState,
              workspaceArchiveMeta: descriptor,
            };
            workingResumeState = {
              ...(workingResumeState ?? {}),
              sessionState: adoptedSessionState,
            };
            workingRow = {
              ...workingRow,
              resume_state: workingResumeState,
              archive_generation: workingRow.workspace_generation,
            };
            current = recoveryStateFromLeaseRow(workingRow);
            importedArchiveGeneration = true;
          }
        }
        const selection = await portableSelection(tx, workingRow);
        if (
          portableSelectionId(row) !== null &&
          (!selection ||
            legacyNativeArchive ||
            row.instance_id ||
            row.provider_create_attempt?.instanceId === null)
        )
          return {
            status: "blocked" as const,
            code: "attempt_conflict" as const,
            lease: mapLeaseRow(row),
          };
        const portableCopy = selection
          ? {
              operationId: selection.operationId,
              ref: selection.ref,
              descriptor: selection.descriptor,
              versionTokenSha256: selection.versionTokenSha256,
              lostInstanceId: selection.source.instanceId,
            }
          : undefined;
        const historicalGeneration = await authorizedHistoricalArchiveGeneration(tx, workingRow);
        const archiveComplete =
          hasCompleteWorkspaceArchive(workingRow) ||
          historicalGeneration !== null ||
          !!portableCopy;
        if (
          current.archive.status !== "available" ||
          !current.archive.current ||
          !archiveComplete
        ) {
          if (current.archive.status !== "none") {
            const failedAt = new Date().toISOString();
            const failureCode =
              current.archive.status === "available" && !archiveComplete
                ? "archive_generation_mismatch"
                : "archive_unverified";
            const degraded: SandboxRecoveryState = {
              provider: {
                status: "not_created",
                instanceId: null,
                observedAt: failedAt,
              },
              archive: current.archive,
              restore: {
                status: "degraded",
                rematerializationId: null,
                selectedRevision: null,
                startedAt: null,
                completedAt: failedAt,
                failureCode,
                retryable: false,
              },
              workspace: {
                status: "degraded",
                verifiedRevision: null,
                verifiedAt: null,
              },
              ...(current.continuity ? { continuity: current.continuity } : {}),
            };
            const degradedResumeState = resumeStateWithRecovery(workingResumeState, degraded);
            const degradedRows = await tx.execute<LeaseRow>(sql`
              update sandbox_leases set
                resume_state = ${JSON.stringify(degradedResumeState)}::jsonb,
                resume_backend_id = coalesce(resume_backend_id, backend),
                updated_at = now()
              where id = ${row.id}
                and liveness = 'warming'
                and lease_epoch = ${input.expectedEpoch}
              returning *
            `);
            workingRow = degradedRows[0] ?? workingRow;
          }
          return {
            status: "blocked" as const,
            code:
              current.archive.status === "none"
                ? ("archive_unavailable" as const)
                : current.archive.status === "available" && !archiveComplete
                  ? ("archive_generation_mismatch" as const)
                  : ("archive_unverified" as const),
            lease: mapLeaseRow(workingRow),
          };
        }
        let checkpointArtifact: SandboxCheckpointRestoreArtifact | null = null;
        if (workingRow.current_checkpoint_artifact_id !== null) {
          const artifactRows = await tx.execute<{
            id: string;
            account_id: string;
            workspace_id: string;
            sandbox_group_id: string;
            source_lease_id: string;
            source_workspace_generation: number | string | null;
            provenance: "native_capture" | "legacy_provider_adopted";
            provider_backend: string;
            provider_binding_key: string;
            provider_binding: Record<string, unknown>;
            object_kind: string;
            object_id: string;
            archive_base64: string;
            descriptor: unknown;
            descriptor_revision: string;
            state: string;
          }>(sql`
            select id, account_id, workspace_id, sandbox_group_id,
              source_lease_id, source_workspace_generation, provenance, provider_backend,
              provider_binding_key, provider_binding, object_kind, object_id,
              archive_base64, descriptor, descriptor_revision, state
            from sandbox_checkpoint_artifacts
            where id = ${workingRow.current_checkpoint_artifact_id}
            for share
          `);
          const artifact = artifactRows[0];
          const descriptor = parseArchiveRevision(artifact?.descriptor);
          const providerIdentity = canonicalModalCheckpointProviderBinding(
            artifact?.provider_binding,
          );
          const sessionState =
            workingResumeState?.sessionState && typeof workingResumeState.sessionState === "object"
              ? (workingResumeState.sessionState as Record<string, unknown>)
              : null;
          const selected = current.archive.current;
          const expectedObjectKind =
            selected.version === 2 && selected.provider === "modal_snapshot_filesystem"
              ? "modal_filesystem_snapshot"
              : selected.version === 2 && selected.provider === "modal_snapshot_directory"
                ? "modal_directory_snapshot"
                : null;
          const valid =
            artifact !== undefined &&
            selected.version === 2 &&
            descriptor?.version === 2 &&
            expectedObjectKind !== null &&
            artifact.state === "current" &&
            artifact.account_id === input.accountId &&
            artifact.workspace_id === input.workspaceId &&
            artifact.sandbox_group_id === input.sandboxGroupId &&
            artifact.source_lease_id === workingRow.id &&
            ((artifact.provenance === "native_capture" &&
              artifact.source_workspace_generation !== null &&
              Number(artifact.source_workspace_generation) ===
                (historicalGeneration ?? Number(workingRow.workspace_generation))) ||
              (artifact.provenance === "legacy_provider_adopted" &&
                artifact.source_workspace_generation === null)) &&
            artifact.provider_backend === workingRow.backend &&
            artifact.provider_backend === backendForNativeSnapshotProvider(selected.provider) &&
            providerIdentity !== null &&
            providerIdentity.key === artifact.provider_binding_key &&
            artifact.object_kind === expectedObjectKind &&
            artifact.object_id === selected.snapshotId &&
            artifact.archive_base64 === sessionState?.workspaceArchive &&
            artifact.descriptor_revision === selected.revision &&
            descriptor.revision === selected.revision &&
            descriptor.archiveSha256 === selected.archiveSha256 &&
            descriptor.archiveBytes === selected.archiveBytes &&
            descriptor.provider === selected.provider &&
            descriptor.snapshotId === selected.snapshotId &&
            descriptor.workspacePersistence === selected.workspacePersistence;
          if (!valid) {
            const failedAt = new Date().toISOString();
            const degraded: SandboxRecoveryState = {
              provider: {
                status: "not_created",
                instanceId: null,
                observedAt: failedAt,
              },
              archive: current.archive,
              restore: {
                status: "degraded",
                rematerializationId: null,
                selectedRevision: null,
                startedAt: null,
                completedAt: failedAt,
                failureCode: "checkpoint_artifact_invalid",
                retryable: false,
              },
              workspace: {
                status: "degraded",
                verifiedRevision: null,
                verifiedAt: null,
              },
              ...(current.continuity ? { continuity: current.continuity } : {}),
            };
            const degradedRows = await tx.execute<LeaseRow>(sql`
              update sandbox_leases set
                resume_state = ${JSON.stringify(
                  resumeStateWithRecovery(workingResumeState, degraded),
                )}::jsonb,
                resume_backend_id = coalesce(resume_backend_id, backend),
                updated_at = now()
              where id = ${row.id}
                and liveness = 'warming'
                and lease_epoch = ${input.expectedEpoch}
              returning *
            `);
            return {
              status: "blocked" as const,
              code: "checkpoint_artifact_invalid" as const,
              lease: mapLeaseRow(degradedRows[0] ?? workingRow),
            };
          }
          checkpointArtifact = {
            id: artifact.id,
            providerBackend: artifact.provider_backend,
            providerBindingKey: artifact.provider_binding_key,
            providerBinding: providerIdentity.binding,
            objectKind: artifact.object_kind as SandboxCheckpointRestoreArtifact["objectKind"],
            objectId: artifact.object_id,
            descriptorRevision: artifact.descriptor_revision,
          };
        }
        if (
          (current.restore.status === "restoring" || current.restore.status === "verifying") &&
          current.restore.rematerializationId !== input.rematerializationId
        ) {
          return {
            status: "blocked" as const,
            code: "attempt_conflict" as const,
            lease: mapLeaseRow(row),
          };
        }
        if (
          (current.restore.status === "restoring" || current.restore.status === "verifying") &&
          current.restore.rematerializationId === input.rematerializationId
        ) {
          return {
            status: "started" as const,
            lease: mapLeaseRow(row),
            ...(portableCopy ? { portableCopy } : {}),
            checkpointArtifact,
          };
        }
        const startedAt = new Date().toISOString();
        const recovery: SandboxRecoveryState = {
          provider: {
            status: "creating",
            instanceId: null,
            observedAt: startedAt,
          },
          archive: current.archive,
          restore: {
            status: "restoring",
            rematerializationId: input.rematerializationId,
            selectedRevision: portableCopy?.descriptor.revision ?? current.archive.current.revision,
            startedAt,
            completedAt: null,
          },
          workspace: {
            status: "not_ready",
            verifiedRevision: null,
            verifiedAt: null,
          },
          ...(current.continuity ? { continuity: current.continuity } : {}),
        };
        const resumeStateJson = JSON.stringify(
          resumeStateWithRecovery(workingResumeState, recovery),
        );
        const updated = await tx.execute<LeaseRow>(sql`
          update sandbox_leases set
            resume_state = ${resumeStateJson}::jsonb,
            ${importedArchiveGeneration ? sql`archive_generation = workspace_generation,` : sql``}
            updated_at = now()
          where id = ${row.id}
            and liveness = 'warming'
            and lease_epoch = ${input.expectedEpoch}
          returning *
        `);
        return updated[0]
          ? {
              status: "started" as const,
              lease: mapLeaseRow(updated[0]),
              ...(portableCopy ? { portableCopy } : {}),
              checkpointArtifact,
            }
          : {
              status: "blocked" as const,
              code: "stale_epoch" as const,
              lease: null,
            };
      }),
  );
}

export async function markSandboxRestoreVerifying(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    rematerializationId: string;
  },
): Promise<{ wrote: boolean }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb.execute<{ id: string }>(sql`
        update sandbox_leases set
          resume_state = jsonb_set(resume_state, '{opengeniRecovery,restore,status}', '"verifying"'::jsonb),
          updated_at = now()
        where workspace_id = ${input.workspaceId}
          and sandbox_group_id = ${input.sandboxGroupId}
          and liveness = 'warming'
          and lease_epoch = ${input.expectedEpoch}
          and resume_state #>> '{opengeniRecovery,restore,rematerializationId}' = ${input.rematerializationId}
          and resume_state #>> '{opengeniRecovery,restore,status}' = 'restoring'
        returning id
      `);
      return { wrote: rows.length > 0 };
    },
  );
}

export async function failSandboxRematerialization(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    rematerializationId: string;
    failureCode: string;
    retryable: boolean;
    discardContinuity?: boolean;
    /** The continuity restore proved the lost workspace itself is gone (see
     * ProviderDeathProof `workspace_absent`). Implies discardContinuity. */
    providerWorkspaceAbsent?: boolean;
  },
): Promise<{ failed: boolean; lease: LeaseSnapshot | null }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const rows = await tx.execute<LeaseRow>(sql`
          select * from sandbox_leases
          where workspace_id = ${input.workspaceId}
            and sandbox_group_id = ${input.sandboxGroupId}
          for update
        `);
        const row = rows[0];
        if (
          !row ||
          row.provider_create_attempt?.instanceId === null ||
          row.liveness !== "warming" ||
          Number(row.lease_epoch) !== input.expectedEpoch ||
          (
            row.resume_state as {
              opengeniRecovery?: {
                restore?: { rematerializationId?: unknown };
              };
            }
          )?.opengeniRecovery?.restore?.rematerializationId !== input.rematerializationId
        ) {
          return { failed: false, lease: row ? mapLeaseRow(row) : null };
        }
        const current = recoveryStateFromLeaseRow(row);
        const continuity =
          input.retryable && !input.discardContinuity && !input.providerWorkspaceAbsent
            ? continuityRecoveryFromLeaseRow(row)
            : null;
        const terminalStatus: SandboxRestoreStatus = continuity
          ? "pending"
          : input.retryable
            ? "degraded"
            : "unrecoverable";
        const recovery: SandboxRecoveryState = {
          // The failed replacement is not evidence about the lost workspace:
          // loss is recorded only by the loss transitions themselves.
          provider: {
            status: "not_created",
            instanceId: row.instance_id,
            observedAt: new Date().toISOString(),
            diagnostic: REPLACEMENT_FAILED_DIAGNOSTIC,
          },
          archive: current.archive,
          restore: {
            ...current.restore,
            status: terminalStatus,
            completedAt: new Date().toISOString(),
            ...(continuity
              ? {
                  rematerializationId: null,
                  selectedRevision: current.archive.current?.revision ?? null,
                  startedAt: null,
                }
              : {
                  failureCode: input.failureCode.slice(0, 96),
                  retryable: input.retryable,
                }),
          },
          workspace: {
            status: continuity ? "not_ready" : input.retryable ? "degraded" : "unrecoverable",
            verifiedRevision: null,
            verifiedAt: null,
          },
          ...(continuity ? { continuity } : {}),
        };
        const resumeStateJson = JSON.stringify(
          recoveryResumeState(
            row,
            recovery,
            input.providerWorkspaceAbsent
              ? providerLossRecordWithWorkspaceAbsent(row, new Date().toISOString())
              : undefined,
          ),
        );
        const updated = await tx.execute<LeaseRow>(sql`
          update sandbox_leases set
            liveness = 'cold',
            instance_id = null,
            data_plane_url = null,
            terminal_data_plane_url = null,
            controller_data_plane_url = null,
            lease_epoch = lease_epoch + 1,
            reaper_hold_id = null,
            reaper_hold_until = null,
            reaper_hold_reason = null,
            resume_state = ${resumeStateJson}::jsonb,
            provider_created_at = null,
            provider_deadline_at = null,
            rotation_requested_at = null, group_end_requested_at = null, compute_asleep_since = null, compute_handing_off_since = null,
            rotation_reason = null,
            archive_capture_id = null,
            archive_capture_operation_id = null,
            archive_capture_provider_request_id = null,
            archive_capture_provider_replay_safe = false,
            archive_capture_takeover_safe = false,
            archive_capture_attempt = null,
            archive_capture_generation = null,
            archive_capture_started_at = null,
            archive_capture_deadline_at = null,
            archive_capture_published_at = null,
            updated_at = now()
          where id = ${row.id}
            and liveness = 'warming'
            and lease_epoch = ${input.expectedEpoch}
          returning *
        `);
        if (updated[0] && row.rotation_requested_at !== null) {
          await wakeSandboxLifecycleWaitersTx(tx, input);
        }
        return updated[0]
          ? { failed: true, lease: mapLeaseRow(updated[0]) }
          : { failed: false, lease: null };
      }),
  );
}
