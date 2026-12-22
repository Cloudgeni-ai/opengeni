import {
  type WorkspaceArchiveObjectRef,
  parseWorkspaceArchiveObjectRef,
  sameWorkspaceArchiveObject,
  validateWorkspaceArchiveObjectRef,
} from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import * as schema from "../schema";
import { decodeCanonicalBase64 } from "../column-values";
import { type Database, withRlsContext } from "../database";
import { crashedWorkerOrphanAdmissionSql } from "../session-attempt-writers";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { transactionNow } from "../transaction-clock";
import {
  captureRanAroundCommands,
  concurrentCommandAdmission,
  noActiveSupervisedProcesses,
} from "./archive-capture";
import { sha256String } from "./cold-lost-instances";
import {
  archiveOnlyResumeState,
  archiveProjectionFromResumeState,
  parseArchiveRevision,
  pendingFreshWorkspaceRecovery,
  recoveryStateFromLeaseRow,
} from "./lease-rows";
import type { LeaseRow, SandboxArchiveRevision } from "./lease-types";
import { automaticCheckpointMarker } from "./recovery-evidence";
import { LATE_CAPTURE_PUBLICATION_WINDOW_MS } from "./recovery-state";

function publishedWorkspaceArchiveFields(input: {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
  workspaceArchiveMeta: SandboxArchiveRevision;
  workspaceArchive?: string | null;
  workspaceArchiveRef?: WorkspaceArchiveObjectRef | null;
}): {
  workspaceArchive?: string;
  workspaceArchiveRef?: WorkspaceArchiveObjectRef;
} {
  const ref =
    input.workspaceArchiveRef == null
      ? undefined
      : (validateWorkspaceArchiveObjectRef(input.workspaceArchiveRef, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sandboxGroupId: input.sandboxGroupId,
          descriptor: input.workspaceArchiveMeta,
        }) ?? undefined);
  if (input.workspaceArchiveRef != null && !ref) {
    throw new Error(
      "Invalid workspace archive object ref: publication scope or descriptor mismatch",
    );
  }
  const inline =
    typeof input.workspaceArchive === "string" && input.workspaceArchive.length > 0
      ? input.workspaceArchive
      : undefined;
  if (!ref && !inline) {
    throw new Error("workspace archive publication requires inline bytes or an object ref");
  }
  if (inline && ref) {
    const bytes = decodeCanonicalBase64(inline);
    if (!bytes || sha256String(bytes) !== ref.sha256 || bytes.length !== ref.bytes) {
      throw new Error("inline workspace archive and object-storage ref disagree");
    }
  }
  if (ref) return { workspaceArchiveRef: ref };
  if (!inline) {
    throw new Error("workspace archive publication requires inline bytes or an object ref");
  }
  return { workspaceArchive: inline };
}

/** Object-candidate outcome from the publication transaction, independent of
 * lifecycle `wrote`. Absent for inline/provider receipts and pure CAS checks.
 * `unused` is NOT a retirement receipt: only the owner of a fresh candidate with
 * no other publication in flight may use it for immediate cleanup. Exceptions
 * give no disposition (commit may have happened). Legacy/shared keys and evicted
 * refs need durable no-reattachment evidence before deletion. */
export type WorkspaceArchiveCandidateDisposition = "adopted" | "already_referenced" | "unused";

function workspaceArchiveCandidateFields(
  candidate: WorkspaceArchiveObjectRef | undefined,
  lockedResumeState: Record<string, unknown> | null | undefined,
): { candidateDisposition?: WorkspaceArchiveCandidateDisposition } {
  if (!candidate) return {};
  const sessionState = lockedResumeState?.sessionState as Record<string, unknown> | undefined;
  const referenced = [
    sessionState?.workspaceArchiveRef,
    sessionState?.workspaceArchivePrevRef,
  ].some((value) => {
    const ref = parseWorkspaceArchiveObjectRef(value);
    return ref?.key === candidate.key && ref.backend === candidate.backend;
  });
  return { candidateDisposition: referenced ? "already_referenced" : "unused" };
}

export async function persistDrainSnapshot(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    /** Exact source lease identity. Required for cold late-result adoption. */
    expectedLeaseId?: string;
    expectedEpoch: number;
    expectedInstanceId: string;
    expectedWorkspaceGeneration: number;
    captureId: string;
    /** Stable provider-operation lineage across atomic claim replacements. */
    providerRequestId?: string;
  } & (
    | {
        /** Null performs only the epoch/instance/generation CAS check. */
        workspaceArchive: null;
        workspaceArchiveMeta?: never;
        checkpointArtifactId?: never;
        /** A group-end delete without a capture. The CAS additionally requires,
         * under the same row lock, a compute lease whose group end is still
         * requested and that no rotation has claimed since; otherwise the
         * result carries `discardIneligible` and the caller must capture. */
        groupEndDiscard?: true;
      }
    | {
        /** Base64 provider receipt or tar archive from the verified runtime capture.
         *  Omit when `workspaceArchiveRef` locates object-storage bytes. */
        workspaceArchive?: string;
        /** Exact descriptor is mandatory for every new publication. */
        workspaceArchiveMeta: SandboxArchiveRevision;
        revalidatedAt?: string;
        /** Object-storage locator for tar bytes. When set, inline bytes are omitted. */
        workspaceArchiveRef?: WorkspaceArchiveObjectRef | null;
        /** Required for Modal-native descriptors; absent for actual tar archives. */
        checkpointArtifactId?: string | null;
      }
  ),
): Promise<{
  wrote: boolean;
  archiveRevision: string | null;
  candidateDisposition?: WorkspaceArchiveCandidateDisposition;
  /** Set only for `groupEndDiscard`: the exact capture still owns the lease,
   * but it is no longer eligible for a delete without a capture. */
  discardIneligible?: true;
}> {
  const workspaceArchiveMeta =
    input.workspaceArchive === null ? null : parseArchiveRevision(input.workspaceArchiveMeta);
  if (input.workspaceArchive !== null && !workspaceArchiveMeta) {
    throw new Error("Invalid verified workspace archive descriptor");
  }
  const published = input.workspaceArchive === null ? null : publishedWorkspaceArchiveFields(input);
  if (
    workspaceArchiveMeta?.version === 2 &&
    (workspaceArchiveMeta.provider === "modal_snapshot_filesystem" ||
      workspaceArchiveMeta.provider === "modal_snapshot_directory") &&
    !input.checkpointArtifactId
  ) {
    throw new Error("Modal native checkpoint publication requires a registered artifact");
  }
  // withRlsContext already runs `fn` inside ONE transaction with the RLS GUCs set,
  // so the SELECT...FOR UPDATE + UPDATE below are atomic (one snapshot, one lock)
  // WITHOUT an extra nested savepoint — nesting a second transaction here under
  // the RLS-scoped connection wedges the postgres-js client ("Failed query").
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      // Serialize every publication, successor replacement, cold commit and late
      // repair on the one lease row. The mode is decided only after the lock:
      //   1. current draining owner (exact capture or continuous lineage), or
      //   2. exact cold provider-loss receipt left by confirmDrainCold.
      const guard = await scopedDb.execute<
        LeaseRow & {
          prior_archive: string | null;
          prior_archive_prev: string | null;
          current_checkpoint_artifact_id: string | null;
          previous_checkpoint_artifact_id: string | null;
          unsettled_mutation: boolean;
          supervision_safe: boolean;
        }
      >(sql`
        select
          lease.*,
          ${noActiveSupervisedProcesses(sql`lease.id`)} as supervision_safe,
          resume_state #>> '{sessionState,workspaceArchive}' as prior_archive,
          resume_state #>> '{sessionState,workspaceArchivePrev}' as prior_archive_prev,
          exists (
            select 1
            from sandbox_workspace_mutation_admissions as admission
            left join session_turn_attempts as attempt
              on attempt.account_id = admission.account_id
             and attempt.workspace_id = admission.workspace_id
             and attempt.session_id = admission.session_id
             and attempt.turn_id = admission.turn_id
             and attempt.id = admission.attempt_id
             and attempt.execution_generation = admission.execution_generation
             and admission.actor_kind = 'turn'
            where admission.lease_id = lease.id
              -- Only requests on this exact box can race its capture; an open
              -- request left on an older epoch or instance must not refuse
              -- every later publication.
              and admission.lease_epoch = lease.lease_epoch
              and admission.provider_instance_id = lease.instance_id
              and admission.workspace_generation <= ${input.expectedWorkspaceGeneration}
              and admission.settled_at is null
              and not exists(select 1 from sandbox_retained_processes process
                where process.id = any(lease.unobservable_command_drain_ids)
                  and process.parent_admission_id = admission.id and process.lease_id = lease.id)
              and not ${crashedWorkerOrphanAdmissionSql(sql`admission`)}
              and not (admission.id = any(coalesce(lease.deadline_forced_admission_ids, '{}'::uuid[])))
              and (admission.actor_kind <> 'turn' or attempt.quiesced_at is null)
          ) as unsettled_mutation
        from sandbox_leases as lease
        where lease.workspace_id = ${input.workspaceId}
          and lease.sandbox_group_id = ${input.sandboxGroupId}
        for update
      `);
      const row = guard[0];
      const candidateFields = workspaceArchiveCandidateFields(
        published?.workspaceArchiveRef,
        row?.resume_state,
      );
      if (!row || !row.supervision_safe) {
        return {
          wrote: false,
          archiveRevision: null,
          ...candidateFields,
        };
      }
      const sourceLeaseMatches =
        input.expectedLeaseId === undefined || row.id === input.expectedLeaseId;
      const activeLineageMatches =
        row.archive_capture_id === input.captureId ||
        (input.providerRequestId !== undefined &&
          row.archive_capture_provider_request_id === input.providerRequestId);
      const activePublication =
        sourceLeaseMatches &&
        row.liveness === "draining" &&
        (Number(row.refcount) === 0 || Boolean(row.unobservable_command_drain_ids?.length)) &&
        Number(row.lease_epoch) === input.expectedEpoch &&
        row.instance_id === input.expectedInstanceId &&
        Number(row.workspace_generation) === input.expectedWorkspaceGeneration &&
        Number(row.archive_capture_generation) === input.expectedWorkspaceGeneration &&
        row.archive_capture_id !== null &&
        activeLineageMatches &&
        !row.unsettled_mutation;
      const recovery = recoveryStateFromLeaseRow(row);
      const lateReceipt = recovery.lateArchiveCapture;
      const coldLatePublication =
        input.workspaceArchive !== null &&
        input.expectedLeaseId !== undefined &&
        input.providerRequestId !== undefined &&
        row.id === input.expectedLeaseId &&
        row.liveness === "cold" &&
        Number(row.refcount) === 0 &&
        Number(row.lease_epoch) === input.expectedEpoch + 1 &&
        row.instance_id === null &&
        Number(row.workspace_generation) === input.expectedWorkspaceGeneration &&
        row.archive_capture_id === null &&
        recovery.provider.status === "missing" &&
        recovery.provider.instanceId === input.expectedInstanceId &&
        recovery.restore.rematerializationId === null &&
        (recovery.restore.status === "unrecoverable" ||
          recovery.restore.status === "degraded" ||
          recovery.restore.status === "pending") &&
        lateReceipt?.sourceLeaseId === input.expectedLeaseId &&
        lateReceipt.sourceLeaseEpoch === input.expectedEpoch &&
        lateReceipt.sourceInstanceId === input.expectedInstanceId &&
        lateReceipt.sourceWorkspaceGeneration === input.expectedWorkspaceGeneration &&
        lateReceipt.providerRequestId === input.providerRequestId &&
        // Durable publication deadline: automatic recovery decisions wait out
        // this window, so an archive can never land behind one.
        (await transactionNow(scopedDb)).getTime() <
          Date.parse(lateReceipt.recordedAt) + LATE_CAPTURE_PUBLICATION_WINDOW_MS &&
        !pendingFreshWorkspaceRecovery(row.resume_state) &&
        automaticCheckpointMarker(row.resume_state)?.status !== "accepted" &&
        !row.unsettled_mutation;
      if (!activePublication && !coldLatePublication) {
        return { wrote: false, archiveRevision: null, ...candidateFields };
      }
      const priorArchive = row.prior_archive ?? null;
      const priorArchivePrev = row.prior_archive_prev ?? null;
      const priorSessionState =
        row.resume_state?.sessionState && typeof row.resume_state.sessionState === "object"
          ? (row.resume_state.sessionState as Record<string, unknown>)
          : null;
      const priorRef = parseWorkspaceArchiveObjectRef(priorSessionState?.workspaceArchiveRef);
      // null workspaceArchive = pure CAS-check. Keep the drain's exact capture
      // claim intact: it is also the durable teardown claim and must fence new
      // holders until provider termination commits cold or recovery replaces it.
      if (input.workspaceArchive === null) {
        // Discard eligibility is decided here, under the lock that also fences
        // the capture: a rotation or re-arm that committed after the reaper read
        // the lease turns a group-end delete back into a capture.
        if (
          input.groupEndDiscard &&
          !(
            activePublication &&
            row.backend === "compute" &&
            Boolean(row.group_end_requested_at) &&
            // The capture claim stamps its own `teardown_claim` rotation; only
            // an earlier, real rotation needs the capture.
            (!row.rotation_requested_at || row.rotation_reason === "teardown_claim")
          )
        ) {
          return { wrote: false, archiveRevision: null, discardIneligible: true };
        }
        return {
          wrote: true,
          archiveRevision: null,
        };
      }
      if (!published) throw new Error("Missing workspace archive publication fields");
      const priorMeta = parseArchiveRevision(priorSessionState?.workspaceArchiveMeta);
      if (activePublication && row.archive_capture_published_at !== null) {
        // A predecessor and its successor may receive the same provider result.
        // Publication is already durable; treat this as an idempotent ownership
        // gate and hand any distinct unused Modal candidate to GC.
        if ((priorArchive === null && priorRef === null) || priorMeta === null) {
          throw new Error("Published workspace capture has no durable verified archive");
        }
        if (
          input.checkpointArtifactId &&
          input.checkpointArtifactId !== row.current_checkpoint_artifact_id
        ) {
          await scopedDb.execute(sql`
            update sandbox_checkpoint_artifacts artifact set
              state = 'delete_pending', delete_after = now(),
              last_delete_error = 'duplicate_drain_snapshot_result', updated_at = now()
            where artifact.id = ${input.checkpointArtifactId}::uuid
              and artifact.state in ('candidate', 'delete_failed')
              and not exists (
                select 1 from sandbox_leases lease
                where lease.current_checkpoint_artifact_id = artifact.id
                   or lease.previous_checkpoint_artifact_id = artifact.id
              )
          `);
        }
        return { wrote: true, archiveRevision: priorMeta.revision, ...candidateFields };
      }
      const rotation = rotateWorkspaceArchives({
        resumeState: row.resume_state,
        priorCurrentArchive: priorArchive,
        priorPreviousArchive: priorArchivePrev,
      });
      const previousCheckpointArtifactId = previousCheckpointArtifactIdForRotation({
        previousArchive: rotation.previousArchive,
        priorArchive,
        priorArchivePrev,
        currentCheckpointArtifactId: row.current_checkpoint_artifact_id,
        previousCheckpointArtifactId: row.previous_checkpoint_artifact_id,
      });
      const resumeState = coldLatePublication
        ? archiveOnlyResumeState(row, {
            provider: recovery.provider,
            archive: recovery.archive,
            restore: {
              status: "pending",
              rematerializationId: null,
              selectedRevision: workspaceArchiveMeta?.revision ?? null,
              startedAt: null,
              completedAt: null,
            },
            workspace: {
              status: "not_ready",
              verifiedRevision: null,
              verifiedAt: null,
            },
          })
        : row.resume_state;
      const folded = await foldWorkspaceArchiveOntoLease(scopedDb, {
        workspaceId: input.workspaceId,
        sandboxGroupId: input.sandboxGroupId,
        expectedEpoch: input.expectedEpoch,
        expectedInstanceId: input.expectedInstanceId,
        expectedWorkspaceGeneration: input.expectedWorkspaceGeneration,
        captureId: activePublication ? row.archive_capture_id : null,
        ...(coldLatePublication && input.providerRequestId !== undefined
          ? { providerRequestId: input.providerRequestId }
          : {}),
        ...(published.workspaceArchive ? { workspaceArchive: published.workspaceArchive } : {}),
        workspaceArchiveMeta,
        ...(published.workspaceArchiveRef
          ? { workspaceArchiveRef: published.workspaceArchiveRef }
          : {}),
        resumeState,
        livenessGuard: coldLatePublication ? "cold_late" : "draining",
        ...(input.revalidatedAt ? { revalidatedAt: input.revalidatedAt } : {}),
        previousArchive: rotation.previousArchive,
        previousArchiveMeta: rotation.previousArchiveMeta,
        previousArchiveRef: rotation.previousArchiveRef,
        checkpointArtifactId: input.checkpointArtifactId ?? null,
        previousCheckpointArtifactId,
        priorCurrentCheckpointArtifactId: row.current_checkpoint_artifact_id,
        priorPreviousCheckpointArtifactId: row.previous_checkpoint_artifact_id,
      });
      if (!folded) {
        return {
          wrote: false,
          archiveRevision: null,
          ...candidateFields,
        };
      }
      return {
        wrote: true,
        archiveRevision: workspaceArchiveMeta?.revision ?? null,
        ...(published.workspaceArchiveRef ? { candidateDisposition: "adopted" as const } : {}),
      };
    },
  );
}

/**
 * The ONE archive-fold write, shared by the drain seam (persistDrainSnapshot)
 * and the mid-session seam (persistWarmSnapshot) — the two differ only in
 * their CAS guard (draining@refcount0 vs warm) and their read-side semantics.
 *
 * Merges the NEW archive (+ its workspaceArchiveAt timestamp, the throttle
 * baseline for mid-session snapshots) into resume_state.sessionState.
 * jsonb_set's create_missing does NOT create intermediate objects, so a direct
 * set of '{sessionState,workspaceArchive}' is a silent no-op when
 * `sessionState` is absent (a null resume_state, or a legacy flat envelope).
 * Instead: rebuild `sessionState` as (existing sessionState OR '{}') merged
 * (||) with the fold — this CREATES sessionState if absent AND preserves its
 * existing siblings (providerState/manifest/exposedPorts). The archive is
 * bound as a jsonb string scalar (to_jsonb(text)). Re-asserting the caller's
 * CAS guard keeps the write atomic with its FOR UPDATE lock. Archive-slot
 * rotation is computed by rotateWorkspaceArchives before this writer is called,
 * so the warm and drain seams use exactly the same retention policy.
 */
export function rotateWorkspaceArchives(input: {
  resumeState: Record<string, unknown> | null;
  priorCurrentArchive: string | null;
  priorPreviousArchive: string | null;
}): {
  previousArchive: string | null;
  previousArchiveMeta: SandboxArchiveRevision | null;
  previousArchiveRef: WorkspaceArchiveObjectRef | null;
} {
  const sessionState =
    input.resumeState?.sessionState && typeof input.resumeState.sessionState === "object"
      ? (input.resumeState.sessionState as Record<string, unknown>)
      : {};
  const previousMeta = parseArchiveRevision(sessionState.workspaceArchivePrevMeta);
  const previousRef = parseWorkspaceArchiveObjectRef(sessionState.workspaceArchivePrevRef);
  const currentRef = parseWorkspaceArchiveObjectRef(sessionState.workspaceArchiveRef);
  const recovery =
    input.resumeState?.opengeniRecovery && typeof input.resumeState.opengeniRecovery === "object"
      ? (input.resumeState.opengeniRecovery as Record<string, unknown>)
      : {};
  const workspace =
    recovery.workspace && typeof recovery.workspace === "object"
      ? (recovery.workspace as Record<string, unknown>)
      : {};
  const verifiedRevision =
    typeof workspace.verifiedRevision === "string" ? workspace.verifiedRevision : null;
  const preserveVerifiedPrevious =
    (input.priorPreviousArchive !== null || previousRef !== null) &&
    previousMeta !== null &&
    previousMeta.revision === verifiedRevision;

  return preserveVerifiedPrevious
    ? {
        previousArchive: previousRef ? null : input.priorPreviousArchive,
        previousArchiveMeta: previousMeta,
        previousArchiveRef: previousRef,
      }
    : {
        previousArchive: currentRef ? null : input.priorCurrentArchive,
        previousArchiveMeta: parseArchiveRevision(sessionState.workspaceArchiveMeta),
        previousArchiveRef: currentRef,
      };
}

function previousCheckpointArtifactIdForRotation(input: {
  previousArchive: string | null;
  priorArchive: string | null;
  priorArchivePrev: string | null;
  currentCheckpointArtifactId: string | null;
  previousCheckpointArtifactId: string | null;
}): string | null {
  // Object-storage rotation nulls inline bytes when a ref exists. `null === null`
  // must not promote the current Modal checkpoint into the previous slot.
  if (input.previousArchive === null) return null;
  if (input.previousArchive === input.priorArchive) return input.currentCheckpointArtifactId;
  if (input.previousArchive === input.priorArchivePrev) {
    return input.previousCheckpointArtifactId;
  }
  return null;
}

async function foldWorkspaceArchiveOntoLease(
  scopedDb: Database,
  input: {
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
    expectedWorkspaceGeneration: number;
    captureId: string | null;
    providerRequestId?: string | null;
    workspaceArchive?: string;
    workspaceArchiveMeta: SandboxArchiveRevision | null;
    workspaceArchiveRef?: WorkspaceArchiveObjectRef | null;
    resumeState: Record<string, unknown> | null;
    livenessGuard: "draining" | "warm" | "cold_late";
    previousArchive: string | null;
    previousArchiveMeta: SandboxArchiveRevision | null;
    previousArchiveRef?: WorkspaceArchiveObjectRef | null;
    checkpointArtifactId: string | null;
    previousCheckpointArtifactId: string | null;
    priorCurrentCheckpointArtifactId: string | null;
    priorPreviousCheckpointArtifactId: string | null;
    /** The wall-clock (ISO) this archive's capture STARTED. Stamped as
     *  workspaceArchiveAt so warm-snapshot ordering is by capture-initiation, not
     *  land time — a late, older capture is superseded (persistWarmSnapshot's
     *  monotonic guard). Absent (drain) → now(). */
    archiveAtIso?: string;
    revalidatedAt?: string;
  },
): Promise<boolean> {
  const currentLeaseEpoch =
    input.livenessGuard === "cold_late" ? input.expectedEpoch + 1 : input.expectedEpoch;
  const currentInstanceId = input.livenessGuard === "cold_late" ? null : input.expectedInstanceId;
  const livenessGuard =
    input.livenessGuard === "draining"
      ? // A warm claim that ran around commands may predate their last writes;
        // it can never publish the final drain archive. Its release
        // lets the drain recapture the now-quiet box.
        sql`lease.liveness = 'draining' and (lease.refcount = 0 or lease.unobservable_command_drain_ids is not null)
          and not ${captureRanAroundCommands(sql`lease`)}`
      : input.livenessGuard === "warm"
        ? sql`lease.liveness = 'warm'`
        : sql`lease.liveness = 'cold' and lease.refcount = 0 and lease.archive_capture_id is null`;
  const captureGuard =
    input.livenessGuard === "cold_late"
      ? sql`
          lease.resume_state #>> '{opengeniRecovery,lateArchiveCapture,providerRequestId}' =
            ${input.providerRequestId ?? null}
          and lease.resume_state #>> '{opengeniRecovery,lateArchiveCapture,sourceLeaseEpoch}' =
            ${String(input.expectedEpoch)}
          and lease.resume_state #>> '{opengeniRecovery,lateArchiveCapture,sourceInstanceId}' =
            ${input.expectedInstanceId}
          and lease.resume_state #>> '{opengeniRecovery,lateArchiveCapture,sourceWorkspaceGeneration}' =
            ${String(input.expectedWorkspaceGeneration)}
        `
      : sql`
          lease.archive_capture_id = ${input.captureId}::uuid
          and lease.archive_capture_generation = ${input.expectedWorkspaceGeneration}
        `;
  const archiveAtIso =
    input.revalidatedAt ??
    input.workspaceArchiveMeta?.capturedAt ??
    input.archiveAtIso ??
    new Date().toISOString();
  const base = input.resumeState && typeof input.resumeState === "object" ? input.resumeState : {};
  const currentSession =
    base.sessionState && typeof base.sessionState === "object"
      ? (base.sessionState as Record<string, unknown>)
      : {};
  if (input.revalidatedAt) {
    // Reverification advances the recovery clock, not the immutable object
    // identity. Keep both slots and the verified fallback exactly as found;
    // the current locator may only gain the object version it was proved at.
    const ref = parseWorkspaceArchiveObjectRef(currentSession.workspaceArchiveRef);
    if (
      !ref ||
      !input.workspaceArchiveRef ||
      !sameWorkspaceArchiveObject(ref, input.workspaceArchiveRef) ||
      input.workspaceArchiveMeta?.version !== 1 ||
      !isDeepStrictEqual(
        parseArchiveRevision(currentSession.workspaceArchiveMeta),
        input.workspaceArchiveMeta,
      ) ||
      !Number.isFinite(Date.parse(input.revalidatedAt))
    )
      return false;
    input = {
      ...input,
      previousArchive:
        typeof currentSession.workspaceArchivePrev === "string"
          ? currentSession.workspaceArchivePrev
          : null,
      previousArchiveMeta: parseArchiveRevision(currentSession.workspaceArchivePrevMeta),
      previousArchiveRef: parseWorkspaceArchiveObjectRef(currentSession.workspaceArchivePrevRef),
      previousCheckpointArtifactId: input.priorPreviousCheckpointArtifactId,
    };
  }
  const sessionState: Record<string, unknown> = {
    ...currentSession,
    workspaceArchiveAt: archiveAtIso,
  };
  if (input.workspaceArchiveRef) {
    sessionState.workspaceArchiveRef = input.workspaceArchiveRef;
    delete sessionState.workspaceArchive;
  } else if (typeof input.workspaceArchive === "string" && input.workspaceArchive.length > 0) {
    sessionState.workspaceArchive = input.workspaceArchive;
    delete sessionState.workspaceArchiveRef;
  } else {
    throw new Error("workspace archive publication requires inline bytes or an object ref");
  }
  if (input.workspaceArchiveMeta) {
    sessionState.workspaceArchiveMeta = input.workspaceArchiveMeta;
  } else {
    delete sessionState.workspaceArchiveMeta;
  }
  if (input.previousArchive !== null) {
    sessionState.workspaceArchivePrev = input.previousArchive;
  } else {
    delete sessionState.workspaceArchivePrev;
  }
  if (input.previousArchiveMeta !== null) {
    sessionState.workspaceArchivePrevMeta = input.previousArchiveMeta;
  } else {
    delete sessionState.workspaceArchivePrevMeta;
  }
  if (input.previousArchiveRef) {
    sessionState.workspaceArchivePrevRef = input.previousArchiveRef;
  } else {
    delete sessionState.workspaceArchivePrevRef;
  }
  const folded: Record<string, unknown> = { ...base, sessionState };
  const explicitRecovery =
    folded.opengeniRecovery && typeof folded.opengeniRecovery === "object"
      ? (folded.opengeniRecovery as Record<string, unknown>)
      : {};
  folded.opengeniRecovery = {
    ...explicitRecovery,
    archive: archiveProjectionFromResumeState(folded),
  };
  const foldedJson = JSON.stringify(folded);
  const inlineWorkspaceArchive = input.workspaceArchive ?? null;
  // Publication and GC must serialize on the provider-object receipt itself.
  // Merely checking its state in a lease UPDATE subquery permits a write-skew:
  // a concurrent failed callback can mark the object delete_pending after the
  // subquery snapshot but before we promote it. Locking the artifact first makes
  // lease reference + receipt->current one atomic ownership handoff. A provider
  // replay may return the same object to a successor after the predecessor
  // pessimistically handed it to GC; delete_pending/delete_failed are safe to
  // reclaim here because the exact active capture keeps this source receipt out
  // of the GC claim query. `deleting` is never reclaimable.
  if (input.checkpointArtifactId) {
    const candidate = await scopedDb.execute<{ id: string }>(sql`
      select artifact.id
      from sandbox_checkpoint_artifacts artifact
      join sandbox_leases lease on lease.id = artifact.source_lease_id
      where artifact.id = ${input.checkpointArtifactId}::uuid
        and lease.workspace_id = ${input.workspaceId}
        and lease.sandbox_group_id = ${input.sandboxGroupId}
        and lease.lease_epoch = ${currentLeaseEpoch}
        and lease.instance_id is not distinct from ${currentInstanceId}
        and lease.workspace_generation = ${input.expectedWorkspaceGeneration}
        and artifact.account_id = lease.account_id
        and artifact.workspace_id = lease.workspace_id
        and artifact.sandbox_group_id = lease.sandbox_group_id
        and artifact.source_lease_epoch = ${input.expectedEpoch}
        and artifact.source_instance_id = ${input.expectedInstanceId}
        and artifact.source_workspace_generation = lease.workspace_generation
        and artifact.provenance = 'native_capture'
        and artifact.provider_backend = lease.backend
        and artifact.archive_base64 = ${inlineWorkspaceArchive}
        and artifact.descriptor_revision =
          coalesce(${input.workspaceArchiveMeta?.revision ?? null}, '')
        and artifact.state in ('candidate', 'delete_pending', 'delete_failed')
      for update of artifact
    `);
    if (candidate.length !== 1) return false;
  }
  const warmLeaseIdentity = {
    id: sql`lease.id`,
    epoch: sql`lease.lease_epoch`,
    instanceId: sql`lease.instance_id`,
  };
  const rows = await scopedDb.execute<{ id: string }>(sql`
    update sandbox_leases as lease set
      resume_state = ${foldedJson}::jsonb,
      archive_generation = ${input.expectedWorkspaceGeneration},
      current_checkpoint_artifact_id = ${input.checkpointArtifactId}::uuid,
      previous_checkpoint_artifact_id = ${input.previousCheckpointArtifactId}::uuid,
      -- A published save ends any run of drain snapshot failures: the count
      -- means failures of this drain since this box's last successful save
      -- (a re-arm to warm resets it too).
      drain_capture_failures = 0,
      drain_capture_failure_epoch = null,
      drain_capture_first_failed_at = null,
      drain_capture_last_failed_at = null,
      ${
        input.livenessGuard === "warm"
          ? sql`
              workspace_generation = case
                when ${captureRanAroundCommands(sql`lease`)}
                  then lease.workspace_generation + 1
                else lease.workspace_generation
              end,
              -- A capture claimed with no viewer or interaction attached (none
              -- can attach while the claim is held) covers every write they
              -- made before it.
              untracked_writer_since = case
                when ${captureRanAroundCommands(sql`lease`)}
                  then lease.untracked_writer_since
                else null
              end,
              archive_capture_concurrent_capture_id = null,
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
            `
          : input.livenessGuard === "draining"
            ? // A drain claims with no holder at all, so it covers every
              // earlier viewer or interaction write.
              sql`archive_capture_published_at = now(), untracked_writer_since = null,`
            : sql``
      }
      updated_at = now()
    where lease.workspace_id = ${input.workspaceId}
      and lease.sandbox_group_id = ${input.sandboxGroupId}
      and ${livenessGuard}
      and (${noActiveSupervisedProcesses(sql`lease.id`)}${
        // A warm claim that ran around a supervised command publishes one
        // generation behind and leaves the box and command running.
        input.livenessGuard === "warm" ? sql` or ${captureRanAroundCommands(sql`lease`)}` : sql``
      })
      and lease.lease_epoch = ${currentLeaseEpoch}
      and lease.instance_id is not distinct from ${currentInstanceId}
      and lease.workspace_generation = ${input.expectedWorkspaceGeneration}
      and ${captureGuard}
      and (
        ${input.checkpointArtifactId}::uuid is null
        or exists (
          select 1
          from sandbox_checkpoint_artifacts artifact
          where artifact.id = ${input.checkpointArtifactId}::uuid
            and artifact.account_id = lease.account_id
            and artifact.workspace_id = lease.workspace_id
            and artifact.sandbox_group_id = lease.sandbox_group_id
            and artifact.source_lease_id = lease.id
            and artifact.source_lease_epoch = ${input.expectedEpoch}
            and artifact.source_instance_id = ${input.expectedInstanceId}
            and artifact.source_workspace_generation = lease.workspace_generation
            and artifact.provenance = 'native_capture'
            and artifact.archive_base64 = ${inlineWorkspaceArchive}
            and artifact.descriptor_revision =
              coalesce(${input.workspaceArchiveMeta?.revision ?? null}, '')
            and artifact.state in ('candidate', 'delete_pending', 'delete_failed')
        )
      )
      and not exists (
        select 1
        from sandbox_workspace_mutation_admissions as admission
        left join session_turn_attempts as attempt
          on attempt.account_id = admission.account_id
         and attempt.workspace_id = admission.workspace_id
         and attempt.session_id = admission.session_id
         and attempt.turn_id = admission.turn_id
         and attempt.id = admission.attempt_id
         and attempt.execution_generation = admission.execution_generation
         and admission.actor_kind = 'turn'
        where admission.lease_id = lease.id
          and admission.lease_epoch = ${input.expectedEpoch}
          and admission.provider_backend = lease.backend
          and admission.provider_instance_id = ${input.expectedInstanceId}
          and admission.workspace_generation <= ${input.expectedWorkspaceGeneration}
          and admission.settled_at is null
          and not exists(select 1 from sandbox_retained_processes process
            where lease.liveness = 'draining'
              and process.id = any(lease.unobservable_command_drain_ids)
              and process.parent_admission_id = admission.id and process.lease_id = lease.id
              and process.lease_epoch = lease.lease_epoch
              and process.provider_instance_id = lease.instance_id)
          ${
            input.livenessGuard === "warm"
              ? sql`and not ${concurrentCommandAdmission(sql`admission`, warmLeaseIdentity)}`
              : sql``
          }
          and not ${crashedWorkerOrphanAdmissionSql(sql`admission`)}
          and not (admission.id = any(coalesce(lease.deadline_forced_admission_ids, '{}'::uuid[])))
          and (admission.actor_kind <> 'turn' or attempt.quiesced_at is null)
      )
    returning lease.id
  `);
  if (rows.length === 0) return false;

  if (input.checkpointArtifactId) {
    const published = await scopedDb.execute<{ id: string }>(sql`
      update sandbox_checkpoint_artifacts set
        state = 'current', published_at = coalesce(published_at, now()),
        delete_after = null, delete_fence_refusals = 0, last_delete_error = null,
        updated_at = now()
      where id = ${input.checkpointArtifactId}::uuid
        and state in ('candidate', 'delete_pending', 'delete_failed')
      returning id
    `);
    if (published.length !== 1) {
      throw new Error("Checkpoint artifact publication lost its locked candidate");
    }
  }
  if (
    input.previousCheckpointArtifactId &&
    input.previousCheckpointArtifactId !== input.checkpointArtifactId
  ) {
    await scopedDb.execute(sql`
      update sandbox_checkpoint_artifacts set
        state = 'previous', delete_after = null, last_delete_error = null,
        updated_at = now()
      where id = ${input.previousCheckpointArtifactId}::uuid
        and state in ('current', 'previous')
    `);
  }
  const evictedArtifactIds = [
    input.priorCurrentCheckpointArtifactId,
    input.priorPreviousCheckpointArtifactId,
  ].filter(
    (id): id is string =>
      id !== null && id !== input.checkpointArtifactId && id !== input.previousCheckpointArtifactId,
  );
  if (evictedArtifactIds.length > 0) {
    await scopedDb.execute(sql`
      update sandbox_checkpoint_artifacts set
        state = 'delete_pending', delete_after = now(), updated_at = now()
      where id in (${sql.join(
        evictedArtifactIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
        and state in ('current', 'previous', 'candidate', 'delete_failed')
    `);
  }
  return true;
}

/**
 * MID-SESSION /workspace snapshot fold (sandbox-file-persistence). The WARM
 * sibling of persistDrainSnapshot: a turn that HOLDS the live box folds a fresh
 * snapshot onto its own lease without draining anything. Guarded by
 * `liveness='warm' AND lease_epoch=expected` — a drain/re-create that raced in
 * (different liveness or newer epoch) writes ZERO rows → wrote:false, and the
 * caller simply skips (the snapshot belonged to a box the lease no longer
 * tracks). `workspaceArchiveAt` rides the same sessionState merge so the
 * throttle re-check here is ATOMIC with the write — two concurrent holders
 * cannot double-snapshot inside one interval.
 */
export async function persistWarmSnapshot(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
    expectedWorkspaceGeneration: number;
    captureId: string;
    /** base64 of the provider snapshot-ref / tar archive from persistWorkspace().
     *  Omit when `workspaceArchiveRef` locates object-storage bytes. */
    workspaceArchive?: string;
    /** Exact verified archive/tree descriptor produced by the runtime capture. */
    workspaceArchiveMeta: SandboxArchiveRevision;
    /** Object-storage locator for tar bytes. When set, inline bytes are omitted. */
    workspaceArchiveRef?: WorkspaceArchiveObjectRef | null;
    checkpointArtifactId?: string | null;
    /** Snapshots newer than this many ms are kept (throttle); 0 = always write. */
    minIntervalMs: number;
    /** Wall-clock (ms) this capture STARTED. Ordering is by capture-initiation,
     *  NOT land time: a capture that started at or before the archive already on
     *  the lease is SUPERSEDED (a stale heartbeat capture that timed out its wait
     *  and landed late must never overwrite a fresher turn-end snapshot or refresh
     *  the throttle clock). Defaults to Date.now() for legacy callers/tests. */
    capturedAtMs?: number;
    revalidatedAt?: string;
  } & (
    | { sessionId: string; turnId: string; attemptId: string; idleCheckpoint?: never }
    | {
        /** The capture was claimed with `idleCheckpoint`: no turn attempt
         * owns it, and the exact capture claim is the only owner fence. */
        idleCheckpoint: true;
        sessionId?: never;
        turnId?: never;
        attemptId?: never;
      }
  ),
): Promise<{
  wrote: boolean;
  throttled: boolean;
  superseded: boolean;
  archiveRevision: string | null;
  candidateDisposition?: WorkspaceArchiveCandidateDisposition;
}> {
  const capturedAtMs = input.capturedAtMs ?? Date.now();
  const workspaceArchiveMeta = parseArchiveRevision(input.workspaceArchiveMeta);
  if (!workspaceArchiveMeta) {
    throw new Error("Invalid verified workspace archive descriptor");
  }
  const published = publishedWorkspaceArchiveFields(input);
  if (
    workspaceArchiveMeta?.version === 2 &&
    (workspaceArchiveMeta.provider === "modal_snapshot_filesystem" ||
      workspaceArchiveMeta.provider === "modal_snapshot_directory") &&
    !input.checkpointArtifactId
  ) {
    throw new Error("Modal native checkpoint publication requires a registered artifact");
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      // Serialize with control acceptance before touching resume state. Either
      // this exact attempt snapshot commits first, or Pause/Steer commits its
      // interruption first and the late snapshot becomes a no-op. An in-process
      // AbortSignal cannot close this database race.
      await lockWorkspaceInferenceControl(scopedDb, input.workspaceId, "share");
      const turnOwner = input.idleCheckpoint === true ? null : input;
      const [attempt] = !turnOwner
        ? []
        : await scopedDb
            .select({
              accountId: schema.sessionTurnAttempts.accountId,
              state: schema.sessionTurnAttempts.state,
              outcome: schema.sessionTurnAttempts.outcome,
              sandboxGroupId: schema.sessions.sandboxGroupId,
            })
            .from(schema.sessionTurnAttempts)
            .innerJoin(
              schema.sessions,
              and(
                eq(schema.sessions.id, schema.sessionTurnAttempts.sessionId),
                eq(schema.sessions.workspaceId, schema.sessionTurnAttempts.workspaceId),
              ),
            )
            .where(
              and(
                eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
                eq(schema.sessionTurnAttempts.sessionId, turnOwner.sessionId),
                eq(schema.sessionTurnAttempts.turnId, turnOwner.turnId),
                eq(schema.sessionTurnAttempts.id, turnOwner.attemptId),
              ),
            )
            .limit(1);
      const [interruption] =
        attempt && turnOwner
          ? await scopedDb
              .select({ id: schema.sessionAttemptInterruptions.id })
              .from(schema.sessionAttemptInterruptions)
              .where(
                and(
                  eq(schema.sessionAttemptInterruptions.workspaceId, input.workspaceId),
                  eq(schema.sessionAttemptInterruptions.sessionId, turnOwner.sessionId),
                  eq(schema.sessionAttemptInterruptions.attemptId, turnOwner.attemptId),
                ),
              )
              .limit(1)
          : [];
      const attemptMayPersistWorkspace =
        attempt !== undefined &&
        (attempt.state === "claimed" || attempt.state === "running"
          ? attempt.outcome === null
          : attempt.state === "closed" &&
            (attempt.outcome === "completed" ||
              attempt.outcome === "failed" ||
              attempt.outcome === "requires_action"));
      // Even a replay rejected by the attempt/epoch/capture guards may name
      // a committed current or previous object. Inspect those slots under the
      // same lease lock as publication, after the canonical workspace lock.
      // This conveys no retirement or no-future-reattachment authority.
      const candidateLease = published.workspaceArchiveRef
        ? await scopedDb.execute<{ resume_state: Record<string, unknown> | null }>(sql`
            select jsonb_build_object('sessionState', jsonb_build_object(
              'workspaceArchiveRef', resume_state #> '{sessionState,workspaceArchiveRef}',
              'workspaceArchivePrevRef', resume_state #> '{sessionState,workspaceArchivePrevRef}'
            )) as resume_state
            from sandbox_leases
            where workspace_id = ${input.workspaceId}
              and sandbox_group_id = ${input.sandboxGroupId}
            for update
          `)
        : [];
      const candidateFields = workspaceArchiveCandidateFields(
        published.workspaceArchiveRef,
        candidateLease[0]?.resume_state,
      );
      if (
        turnOwner &&
        (!attempt ||
          attempt.accountId !== input.accountId ||
          attempt.sandboxGroupId !== input.sandboxGroupId ||
          interruption ||
          !attemptMayPersistWorkspace)
      ) {
        return {
          wrote: false,
          throttled: false,
          superseded: true,
          archiveRevision: null,
          ...candidateFields,
        };
      }
      const guard = await scopedDb.execute<{
        prior_archive: string | null;
        prior_archive_prev: string | null;
        prior_archive_at: string | null;
        current_checkpoint_artifact_id: string | null;
        previous_checkpoint_artifact_id: string | null;
        archive_generation: number | string | null;
        resume_state: Record<string, unknown> | null;
        liveness: "warm" | "draining" | "cold" | "warming";
      }>(sql`
        select
          resume_state #>> '{sessionState,workspaceArchive}' as prior_archive,
          resume_state #>> '{sessionState,workspaceArchivePrev}' as prior_archive_prev,
          resume_state #>> '{sessionState,workspaceArchiveAt}' as prior_archive_at,
          current_checkpoint_artifact_id,
          previous_checkpoint_artifact_id,
          archive_generation,
          resume_state,
          liveness
        from sandbox_leases as lease
        where lease.workspace_id = ${input.workspaceId}
          and lease.sandbox_group_id = ${input.sandboxGroupId}
          and lease.liveness in ('warm', 'draining')
          and lease.lease_epoch = ${input.expectedEpoch}
          and lease.instance_id = ${input.expectedInstanceId}
          and lease.workspace_generation = ${input.expectedWorkspaceGeneration}
          and lease.archive_capture_id = ${input.captureId}::uuid
          and lease.archive_capture_generation = ${input.expectedWorkspaceGeneration}
          and not exists (
            select 1
            from sandbox_workspace_mutation_admissions as admission
            left join session_turn_attempts as attempt
              on attempt.account_id = admission.account_id
             and attempt.workspace_id = admission.workspace_id
             and attempt.session_id = admission.session_id
             and attempt.turn_id = admission.turn_id
             and attempt.id = admission.attempt_id
             and attempt.execution_generation = admission.execution_generation
             and admission.actor_kind = 'turn'
            where admission.lease_id = lease.id
              and admission.lease_epoch = lease.lease_epoch
              and admission.provider_backend = lease.backend
              and admission.provider_instance_id = lease.instance_id
              and admission.workspace_generation <= ${input.expectedWorkspaceGeneration}
              and admission.settled_at is null
              and not (
                lease.liveness = 'warm'
                and ${concurrentCommandAdmission(sql`admission`, {
                  id: sql`lease.id`,
                  epoch: sql`lease.lease_epoch`,
                  instanceId: sql`lease.instance_id`,
                })}
              )
              and not ${crashedWorkerOrphanAdmissionSql(sql`admission`)}
              and (admission.actor_kind <> 'turn' or attempt.quiesced_at is null)
          )
        for update
      `);
      if (guard.length === 0) {
        return {
          wrote: false,
          throttled: false,
          superseded: false,
          archiveRevision: null,
          ...candidateFields,
        };
      }
      const priorArchive = guard[0]!.prior_archive ?? null;
      const priorArchivePrev = guard[0]!.prior_archive_prev ?? null;
      const priorAtMs = guard[0]!.prior_archive_at
        ? Date.parse(guard[0]!.prior_archive_at)
        : Number.NaN;
      const priorArchiveGeneration =
        guard[0]!.archive_generation === null ? null : Number(guard[0]!.archive_generation);
      const priorArchiveComplete = priorArchiveGeneration === input.expectedWorkspaceGeneration;
      // MONOTONIC guard: a capture whose start is at/before the stored archive's
      // capture is stale (a slower-but-earlier heartbeat capture landing after a
      // fresher turn-end one). No-op — do NOT overwrite and do NOT advance the
      // throttle clock. This is what makes the bounded snapshot wait safe.
      if (priorArchiveComplete && Number.isFinite(priorAtMs) && capturedAtMs <= priorAtMs) {
        return {
          wrote: false,
          throttled: false,
          superseded: true,
          archiveRevision: null,
          ...candidateFields,
        };
      }
      if (
        input.minIntervalMs > 0 &&
        Number.isFinite(priorAtMs) &&
        capturedAtMs - priorAtMs < input.minIntervalMs
      ) {
        return {
          wrote: false,
          throttled: true,
          superseded: false,
          archiveRevision: null,
          ...candidateFields,
        };
      }
      const rotation = rotateWorkspaceArchives({
        resumeState: guard[0]!.resume_state,
        priorCurrentArchive: priorArchive,
        priorPreviousArchive: priorArchivePrev,
      });
      const previousCheckpointArtifactId = previousCheckpointArtifactIdForRotation({
        previousArchive: rotation.previousArchive,
        priorArchive,
        priorArchivePrev,
        currentCheckpointArtifactId: guard[0]!.current_checkpoint_artifact_id,
        previousCheckpointArtifactId: guard[0]!.previous_checkpoint_artifact_id,
      });
      const rowLiveness = guard[0]!.liveness;
      if (rowLiveness !== "warm" && rowLiveness !== "draining") {
        return {
          wrote: false,
          throttled: false,
          superseded: false,
          archiveRevision: null,
          ...candidateFields,
        };
      }
      const livenessGuard: "warm" | "draining" = rowLiveness;
      const folded = await foldWorkspaceArchiveOntoLease(scopedDb, {
        workspaceId: input.workspaceId,
        sandboxGroupId: input.sandboxGroupId,
        expectedEpoch: input.expectedEpoch,
        expectedInstanceId: input.expectedInstanceId,
        expectedWorkspaceGeneration: input.expectedWorkspaceGeneration,
        captureId: input.captureId,
        ...(published.workspaceArchive ? { workspaceArchive: published.workspaceArchive } : {}),
        workspaceArchiveMeta,
        ...(published.workspaceArchiveRef
          ? { workspaceArchiveRef: published.workspaceArchiveRef }
          : {}),
        resumeState: guard[0]!.resume_state,
        livenessGuard,
        previousArchive: rotation.previousArchive,
        previousArchiveMeta: rotation.previousArchiveMeta,
        previousArchiveRef: rotation.previousArchiveRef,
        checkpointArtifactId: input.checkpointArtifactId ?? null,
        previousCheckpointArtifactId,
        priorCurrentCheckpointArtifactId: guard[0]!.current_checkpoint_artifact_id,
        priorPreviousCheckpointArtifactId: guard[0]!.previous_checkpoint_artifact_id,
        archiveAtIso: workspaceArchiveMeta.capturedAt,
        ...(input.revalidatedAt ? { revalidatedAt: input.revalidatedAt } : {}),
      });
      if (!folded) {
        return {
          wrote: false,
          throttled: false,
          superseded: false,
          archiveRevision: null,
          ...candidateFields,
        };
      }
      return {
        wrote: true,
        throttled: false,
        superseded: false,
        archiveRevision: workspaceArchiveMeta.revision,
        ...(published.workspaceArchiveRef ? { candidateDisposition: "adopted" as const } : {}),
      };
    },
  );
}
