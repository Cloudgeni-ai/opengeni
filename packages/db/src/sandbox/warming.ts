import type { SandboxProviderContinuityRecovery } from "@opengeni/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { readInRlsContext, type Database, withRlsContext } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { appendSessionEventToSandboxGroup } from "../sessions/event-append";
import { wakeSandboxLifecycleWaitersTx } from "../sessions/turn-metadata";
import {
  FRESH_WORKSPACE_RECOVERY_KEY,
  type FreshWorkspaceRecoveryMarker,
  PROVIDER_LOSS_KEY,
  type ProviderLossRecord,
  REPLACEMENT_FAILED_DIAGNOSTIC,
  archiveProjectionFromResumeState,
  continuityRecoveryEquals,
  continuityRecoveryFromLeaseRow,
  dockerContinuityRecoveryFromLeaseRow,
  hasCompleteWorkspaceArchive,
  mapLeaseRow,
  pendingFreshWorkspaceRecovery,
  providerLossRecord,
  providerLossRecordWithWorkspaceAbsent,
  recoveryResumeState,
  recoveryStateFromLeaseRow,
  resumeStateWithPreservedArchives,
  resumeStateWithRecovery,
} from "./lease-rows";
import type {
  LeaseRow,
  LeaseSnapshot,
  SandboxRecoveryState,
  SandboxRestoreStatus,
} from "./lease-types";
import { lockPortableGroup } from "./portable-recovery";
import { portableSelection, portableSelectionId } from "./portable-selection";
import { automaticCheckpointMarker, withCompleteSandboxGroupScope } from "./recovery-evidence";
import {
  authorizedFreshWorkspaceRecoveryId,
  authorizedHistoricalArchiveGeneration,
} from "./recovery-state";
import { type EstablishedSandboxSizeBilling, warmBillingForSandboxSize } from "./warm-billing";

export async function markSandboxProviderReady(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
  },
): Promise<{ wrote: boolean; lease: LeaseSnapshot | null }> {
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
          row.liveness !== "warm" ||
          Number(row.lease_epoch) !== input.expectedEpoch ||
          row.instance_id !== input.expectedInstanceId
        ) {
          return { wrote: false, lease: row ? mapLeaseRow(row) : null };
        }
        const current = recoveryStateFromLeaseRow(row);
        const observedAt = new Date().toISOString();
        const recovery: SandboxRecoveryState = {
          ...current,
          provider: {
            status: "exists",
            instanceId: row.instance_id,
            observedAt,
          },
          restore:
            current.restore.status === "ready"
              ? current.restore
              : {
                  status: "not_required",
                  rematerializationId: null,
                  selectedRevision: null,
                  startedAt: null,
                  completedAt: observedAt,
                },
          workspace:
            current.restore.status === "ready"
              ? current.workspace
              : {
                  status: "ready",
                  verifiedRevision: null,
                  verifiedAt: observedAt,
                },
        };
        const resumeStateJson = JSON.stringify(resumeStateWithRecovery(row.resume_state, recovery));
        const updated = await tx.execute<LeaseRow>(sql`
          update sandbox_leases set resume_state = ${resumeStateJson}::jsonb, updated_at = now()
          where id = ${row.id}
            and liveness = 'warm'
            and lease_epoch = ${input.expectedEpoch}
            and instance_id = ${input.expectedInstanceId}
          returning *
        `);
        return updated[0]
          ? { wrote: true, lease: mapLeaseRow(updated[0]) }
          : { wrote: false, lease: null };
      }),
  );
}

// §4.2 — the warming publication lease_epoch++ site. Loss, failed restore, and
// drain transitions also advance the epoch under their own exact predicates.
// CAS on (warming AND lease_epoch=expected) and fold the group box envelope
// (resume_backend_id/resume_state) onto the lease.
export async function commitWarmingToWarm(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number; // the epoch the spawner observed at cold->warming
    instanceId: string;
    dataPlaneUrl?: string | null; // event-driven resolveExposedPort result, any worker
    resumeBackendId?: string | null;
    resumeState?: Record<string, unknown> | null;
    /** Required when the warming lease carries a selected durable archive.
     *  The warm transition is rejected unless this exact attempt is in the
     *  verifying state for this exact revision. */
    rematerialization?: {
      id: string;
      verifiedRevision: string;
      portableOperationId?: string;
    };
    /** Exact durable same-workspace receipt returned by the elected provider
     * continuity recovery. Mutually exclusive with archive hydration. */
    continuityRecovery?: SandboxProviderContinuityRecovery;
    /** The exact audited empty-workspace decision this archive-free box
     * fulfils. Required while such a decision is pending; exclusive with
     * archive hydration and provider continuity. */
    freshWorkspace?: { operationId: string };
    /** The size of the box this spawner established. Prices the admitted
     * warm-billing snapshot for it (warmBillingForSandboxSize); omitted
     * keeps the snapshot as admitted. */
    sandboxSize?: EstablishedSandboxSizeBilling;
    leaseTtlMs: number;
  },
): Promise<{
  committed: boolean;
  lease: LeaseSnapshot | null;
  reason?:
    | "stale_epoch"
    | "rematerialization_required"
    | "rematerialization_mismatch"
    | "recovery_mode_conflict"
    | "continuity_mismatch"
    | "archive_revision_mismatch"
    | "archive_generation_mismatch"
    | "fresh_workspace_required"
    | "fresh_workspace_mismatch";
}> {
  const portableId = input.rematerialization?.portableOperationId;
  const result = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const members = portableId ? await lockPortableGroup(tx, input) : null;
        const rows = await tx.execute<LeaseRow>(sql`
          select * from sandbox_leases
          where workspace_id = ${input.workspaceId}
            and sandbox_group_id = ${input.sandboxGroupId}
          for update
        `);
        const row = rows[0];
        if (!row || row.liveness !== "warming" || Number(row.lease_epoch) !== input.expectedEpoch) {
          return {
            committed: false,
            lease: row ? mapLeaseRow(row) : null,
            reason: "stale_epoch" as const,
          };
        }

        const current = recoveryStateFromLeaseRow(row);
        const rematerialization = input.rematerialization;
        const continuityRecovery = input.continuityRecovery;
        const freshWorkspace = input.freshWorkspace;
        if (
          (rematerialization && continuityRecovery) ||
          (freshWorkspace && (rematerialization || continuityRecovery))
        ) {
          return {
            committed: false,
            lease: mapLeaseRow(row),
            reason: "recovery_mode_conflict" as const,
          };
        }
        const pendingFresh = pendingFreshWorkspaceRecovery(row.resume_state);
        if (pendingFresh && !freshWorkspace) {
          // Every group member was already told this workspace is empty.
          return {
            committed: false,
            lease: mapLeaseRow(row),
            reason: "fresh_workspace_required" as const,
          };
        }
        if (
          freshWorkspace &&
          (!pendingFresh ||
            pendingFresh.operationId !== freshWorkspace.operationId ||
            (await authorizedFreshWorkspaceRecoveryId(tx, row)) !== freshWorkspace.operationId ||
            current.restore.status === "restoring" ||
            current.restore.status === "verifying")
        ) {
          return {
            committed: false,
            lease: mapLeaseRow(row),
            reason: "fresh_workspace_mismatch" as const,
          };
        }
        if (continuityRecovery) {
          const adoptedState = dockerContinuityRecoveryFromLeaseRow(row, input.instanceId);
          if (
            !continuityRecoveryEquals(current.continuity, continuityRecovery) ||
            !continuityRecoveryEquals(adoptedState, continuityRecovery, false)
          ) {
            return {
              committed: false,
              lease: mapLeaseRow(row),
              reason: "continuity_mismatch" as const,
            };
          }
        }
        if (current.continuity && !continuityRecovery && !rematerialization && !freshWorkspace) {
          return {
            committed: false,
            lease: mapLeaseRow(row),
            reason: "continuity_mismatch" as const,
          };
        }
        if (
          current.archive.status === "available" &&
          !rematerialization &&
          !continuityRecovery &&
          !freshWorkspace
        ) {
          return {
            committed: false,
            lease: mapLeaseRow(row),
            reason: "rematerialization_required" as const,
          };
        }
        if (
          rematerialization &&
          (current.restore.status !== "verifying" ||
            current.restore.rematerializationId !== rematerialization.id ||
            current.restore.selectedRevision !== rematerialization.verifiedRevision)
        ) {
          return {
            committed: false,
            lease: mapLeaseRow(row),
            reason: "rematerialization_mismatch" as const,
          };
        }
        const copy = portableId ? await portableSelection(tx, row) : null;
        if (portableId || portableSelectionId(row) !== null) {
          const intent = row.provider_create_attempt;
          if (
            !copy ||
            copy.operationId !== portableId ||
            !rematerialization ||
            !members?.every(
              (s) =>
                s.sandboxBackend === "modal" &&
                (!s.activeSandboxId || s.activeSandboxId === row.sandbox_group_id),
            ) ||
            row.instance_id !== input.instanceId ||
            input.instanceId === copy.source.instanceId ||
            input.resumeBackendId !== "modal" ||
            intent?.instanceId !== input.instanceId ||
            intent.leaseEpoch !== input.expectedEpoch ||
            intent.rematerializationId !== rematerialization.id ||
            intent.selectedRevision !== copy.descriptor.revision
          )
            return {
              committed: false,
              lease: mapLeaseRow(row),
              reason: "rematerialization_mismatch" as const,
            };
        }
        if (
          rematerialization &&
          (copy?.descriptor.revision ?? current.archive.current?.revision) !==
            rematerialization.verifiedRevision
        ) {
          return {
            committed: false,
            lease: mapLeaseRow(row),
            reason: "archive_revision_mismatch" as const,
          };
        }
        if (
          rematerialization &&
          !copy &&
          !hasCompleteWorkspaceArchive(row) &&
          (await authorizedHistoricalArchiveGeneration(tx, row)) === null
        ) {
          return {
            committed: false,
            lease: mapLeaseRow(row),
            reason: "archive_generation_mismatch" as const,
          };
        }

        // Warm-time billing and stop cutoffs share the database clock, even
        // when the worker host's wall clock differs from PostgreSQL's.
        const [warmClock] = await tx.execute<{ completed_at: Date | string }>(sql`
          select clock_timestamp() as completed_at
        `);
        if (!warmClock) throw new Error("sandbox warm-transition clock unavailable");
        const completedAt = new Date(warmClock.completed_at).toISOString();
        const recovery: SandboxRecoveryState = rematerialization
          ? {
              provider: {
                status: "exists",
                instanceId: input.instanceId,
                observedAt: completedAt,
              },
              archive: current.archive,
              restore: {
                status: "ready",
                rematerializationId: rematerialization.id,
                selectedRevision: rematerialization.verifiedRevision,
                startedAt: current.restore.startedAt,
                completedAt,
              },
              workspace: {
                status: "ready",
                verifiedRevision: rematerialization.verifiedRevision,
                verifiedAt: completedAt,
              },
            }
          : {
              provider: {
                status: "exists",
                instanceId: input.instanceId,
                observedAt: completedAt,
              },
              archive: archiveProjectionFromResumeState(input.resumeState ?? null),
              restore: {
                status: "not_required",
                rematerializationId: null,
                selectedRevision: null,
                startedAt: null,
                completedAt,
              },
              workspace: {
                status: "ready",
                verifiedRevision: null,
                verifiedAt: completedAt,
              },
            };
        const withArchives = resumeStateWithPreservedArchives(
          input.resumeState ?? null,
          row.resume_state,
        );
        const automatic = row.resume_state?.opengeniAutomaticCheckpointRecovery;
        const automaticVerified =
          rematerialization !== null &&
          row.public_recovery === null &&
          automatic !== null &&
          typeof automatic === "object" &&
          (automatic as Record<string, unknown>).status === "accepted" &&
          (automatic as Record<string, unknown>).operationId ===
            row.resume_state?.opengeniHistoricalArchiveRecoveryId;
        // The model learned of the older snapshot from its receipt when the
        // restore was authorized. The people in the group are told once, after
        // this commit, when that restore is verified, so a restore that fails,
        // retries or ends on an empty workspace never claims their files came
        // back. Only an archive restore qualifies, never an empty workspace or
        // same-box continuity. A box the drain stopped after failed saves
        // already told them, when it stopped, which files were not saved.
        const loss = row.resume_state?.[PROVIDER_LOSS_KEY] as ProviderLossRecord | undefined;
        const restoredFrom =
          automaticVerified &&
          rematerialization !== undefined &&
          !freshWorkspace &&
          !continuityRecovery
            ? (automatic as Record<string, unknown>).capturedAt
            : undefined;
        const restoredNotice =
          typeof restoredFrom === "string" && !stopNoticeNamedSave(loss, restoredFrom)
            ? {
                operationId: (automatic as Record<string, unknown>).operationId,
                mode: "checkpoint" as const,
                capturedAt: restoredFrom,
              }
            : null;
        const completedResumeState = resumeStateWithRecovery(
          {
            ...(withArchives ?? {}),
            ...(row.resume_state?.opengeniWarmBilling
              ? {
                  opengeniWarmBilling: warmBillingForSandboxSize(
                    row.resume_state.opengeniWarmBilling,
                    input.sandboxSize,
                  ),
                }
              : {}),
            ...(automaticVerified
              ? {
                  opengeniAutomaticCheckpointRecovery: {
                    ...(automatic as Record<string, unknown>),
                    status: "verified",
                    // Durable until the notice is written: a failed write is
                    // retried (`deliverPendingSandboxRestoreNotice`) and the
                    // write clears it, so the notice lands exactly once.
                    ...(restoredNotice ? { noticePending: true } : {}),
                  },
                }
              : {}),
          },
          recovery,
        );
        if (automaticVerified) delete completedResumeState.opengeniHistoricalArchiveRecoveryId;
        if (copy) {
          delete completedResumeState.opengeniHistoricalArchiveRecoveryId;
          await tx.insert(schema.auditEvents).values(
            withLosslessContentWriteVersion(
              {
                id: crypto.randomUUID(),
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                subjectId: copy.subjectId,
                action: "sandbox.portable_copy.verified",
                targetType: "sandbox_group",
                targetId: input.sandboxGroupId,
                metadata: {
                  version: 1,
                  operationId: copy.operationId,
                  rematerializationId: rematerialization!.id,
                  instanceId: input.instanceId,
                  revision: copy.descriptor.revision,
                  workspaceGeneration: copy.target.workspaceGeneration + 1,
                  concurrent: true,
                },
              },
              "metadata",
              "metadataCodecVersion",
            ),
          );
        }
        // A verified warm box ends the lost lineage; its loss evidence cannot
        // describe any later loss of this new provider object.
        delete completedResumeState[PROVIDER_LOSS_KEY];
        if (freshWorkspace && pendingFresh) {
          // The lost workspace's archive fields and checkpoint references stay
          // for forensics until ordinary capture rotation supersedes them. Any
          // failed or stale earlier restore decision is retired so a later loss
          // of this new workspace can be recovered again.
          completedResumeState[FRESH_WORKSPACE_RECOVERY_KEY] = {
            ...pendingFresh,
            status: "verified",
            verifiedAt: completedAt,
          } satisfies FreshWorkspaceRecoveryMarker;
          delete completedResumeState.opengeniHistoricalArchiveRecoveryId;
          if (automaticCheckpointMarker(completedResumeState)?.status !== "accepted")
            delete completedResumeState.opengeniAutomaticCheckpointRecovery;
        }
        const resumeStateJson = JSON.stringify(completedResumeState);
        const updated = await tx.execute<LeaseRow>(sql`
          update sandbox_leases set
            liveness          = 'warm',
            public_recovery = case when public_recovery->>'status' = 'accepted'
              then jsonb_set(jsonb_set(public_recovery, '{status}', '"verified"'::jsonb), '{verifiedAt}', ${JSON.stringify(completedAt)}::jsonb)
              else public_recovery end,
            instance_id       = ${input.instanceId},
            data_plane_url    = ${input.dataPlaneUrl ?? null},
            terminal_data_plane_url = null,
            controller_data_plane_url = null,
            resume_backend_id = ${input.resumeBackendId ?? null},
            resume_state      = ${resumeStateJson}::jsonb,
            -- An imported or explicitly empty filesystem is a new generation,
            -- even before its first command. Its retained old archive must not
            -- become a current recovery source if this replacement is lost.
            workspace_generation = workspace_generation + ${copy || (freshWorkspace && pendingFresh?.source === "explicit") ? 1 : 0},
            lease_epoch       = lease_epoch + 1,
            reaper_hold_id    = null,
            reaper_hold_until = null,
            reaper_hold_reason = null,
            expires_at        = now() + (${String(input.leaseTtlMs)} || ' milliseconds')::interval,
            updated_at        = now()
          where id = ${row.id}
            and liveness = 'warming'
            and lease_epoch = ${input.expectedEpoch}
          returning *
        `);
        if (!updated[0]) {
          return {
            committed: false,
            lease: null,
            reason: "stale_epoch" as const,
          };
        }
        return { committed: true, lease: mapLeaseRow(updated[0]), restoredNotice };
      }),
    undefined,
    portableId ? "none" : "shared",
  );
  const { restoredNotice, ...outcome } = result as typeof result & {
    restoredNotice?: Record<string, unknown> | null;
  };
  if (outcome.committed && restoredNotice) {
    // Its own transaction, after the commit: appending locks every member's
    // session row, and this commit already holds the lease row, which
    // recovery authorization takes after its own session row. The verified
    // restore must never be undone for a notice: a failed write leaves the
    // durable pending flag, and the next turn delivers it.
    try {
      await deliverPendingSandboxRestoreNotice(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sandboxGroupId: input.sandboxGroupId,
      });
    } catch (error) {
      console.warn("sandbox restore: older-save notice write failed; retried on the next turn", {
        sandboxGroupId: input.sandboxGroupId,
        operationId: restoredNotice.operationId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return outcome;
}

/**
 * Writes the "files were restored from an older save" notice of a verified
 * automatic restore to every chat sharing the box, exactly once. The warm
 * commit records it as pending on the lease's recovery marker; this appends
 * it and clears that flag in one transaction (sessions locked before the
 * lease, the canonical order), so concurrent or repeated calls write it once.
 * Called right after the commit and again at each turn start, so a write that
 * failed is retried rather than lost. Returns whether this call wrote it.
 */
export async function deliverPendingSandboxRestoreNotice(
  db: Database,
  input: { accountId: string; workspaceId: string } & (
    | { sandboxGroupId: string; sessionId?: undefined }
    | { sessionId: string; sandboxGroupId?: undefined }
  ),
): Promise<boolean> {
  const pendingIn = (resumeState: Record<string, unknown> | null | undefined) => {
    const marker = resumeState?.opengeniAutomaticCheckpointRecovery as
      | Record<string, unknown>
      | undefined;
    return marker &&
      typeof marker === "object" &&
      marker.status === "verified" &&
      marker.noticePending === true &&
      typeof marker.operationId === "string" &&
      typeof marker.capturedAt === "string"
      ? { operationId: marker.operationId, capturedAt: marker.capturedAt }
      : null;
  };
  // Every turn start asks for its own chat and a notice is hardly ever
  // pending, so a plain read answers first; the delivery below reads it again
  // under its locks.
  const { sessionId } = input;
  if (sessionId !== undefined) {
    const [lease] = await readInRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (scopedDb) =>
        await scopedDb.execute<{ marker: unknown }>(sql`
          select lease.resume_state->'opengeniAutomaticCheckpointRecovery' as marker
          from sandbox_leases lease
          join sessions session
            on session.workspace_id = lease.workspace_id
           and session.sandbox_group_id = lease.sandbox_group_id
          where session.workspace_id = ${input.workspaceId} and session.id = ${sessionId}
          limit 1
        `),
    );
    if (!lease || !pendingIn({ opengeniAutomaticCheckpointRecovery: lease.marker })) return false;
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        // Best-effort at turn start and after a restore: never queue behind a
        // long lock; a pending notice stays pending for the next delivery.
        await tx.execute(sql`set local lock_timeout = '5s'`);
        return await withCompleteSandboxGroupScope(tx, async () => {
          const observed = await tx.execute<{
            id: string;
            sandbox_group_id: string;
            resume_state: Record<string, unknown> | null;
          }>(
            input.sandboxGroupId !== undefined
              ? sql`select id, sandbox_group_id, resume_state from sandbox_leases
                  where workspace_id = ${input.workspaceId}
                    and sandbox_group_id = ${input.sandboxGroupId}`
              : sql`select lease.id, lease.sandbox_group_id, lease.resume_state
                  from sandbox_leases lease
                  join sessions session
                    on session.workspace_id = lease.workspace_id
                   and session.sandbox_group_id = lease.sandbox_group_id
                  where session.workspace_id = ${input.workspaceId}
                    and session.id = ${input.sessionId}
                  limit 1`,
          );
          const lease = observed[0];
          if (!lease || !pendingIn(lease.resume_state)) return false;
          const sessionIds = (
            await tx
              .select({ id: schema.sessions.id })
              .from(schema.sessions)
              .where(
                and(
                  eq(schema.sessions.workspaceId, input.workspaceId),
                  eq(schema.sessions.sandboxGroupId, lease.sandbox_group_id),
                ),
              )
              .orderBy(asc(schema.sessions.id))
          ).map((session) => session.id);
          await lockSessionEventWriteRows(tx, {
            rowProjection: "event",
            workspaceId: input.workspaceId,
            controlLock: "none",
            sessionIds,
          });
          const locked = await tx.execute<{ resume_state: Record<string, unknown> | null }>(sql`
            select resume_state from sandbox_leases where id = ${lease.id} for update
          `);
          const pending = pendingIn(locked[0]?.resume_state);
          if (!pending) return false;
          await appendSessionEventToSandboxGroup(tx, input.workspaceId, lease.sandbox_group_id, {
            type: "sandbox.recovery.selected",
            payload: {
              operationId: pending.operationId,
              mode: "checkpoint",
              capturedAt: pending.capturedAt,
            },
          });
          await tx.execute(sql`
            update sandbox_leases
            set resume_state = resume_state #- '{opengeniAutomaticCheckpointRecovery,noticePending}',
                updated_at = now()
            where id = ${lease.id}
          `);
          return true;
        });
      }),
  );
}

/** The drain's stop notice already told the people in the chat that changes
 * after exactly this save were not kept. A restore of any other save, or a
 * loss without that notice, is announced on its own. */
function stopNoticeNamedSave(
  loss: ProviderLossRecord | undefined,
  restoredCapturedAt: string,
): boolean {
  if (loss?.captureAbandoned !== true || typeof loss.unsavedSince !== "string") return false;
  const named = Date.parse(loss.unsavedSince);
  return Number.isFinite(named) && named === Date.parse(restoredCapturedAt);
}

// §4.2a — leak-proof create attribution. The spawner calls this immediately
// after the provider create returns, before display/readiness/setup work. It
// intentionally does NOT bump lease_epoch or mark the lease warm; it only makes
// the just-created provider id durable while the row is still warming so a
// failure/reaper/provider-side sweep can identify and stop it.
export async function recordWarmingSandboxCreated(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    providerCreateOperationId?: string;
    /** Exact restore attempt elected before provider create. Null for a fresh
     *  archive-less create. Provider attribution is accepted only while the
     *  warming row still carries this same attempt as well as this epoch. */
    rematerializationId?: string | null;
    continuityRecovery?: SandboxProviderContinuityRecovery;
    instanceId: string;
    resumeBackendId?: string | null;
    resumeState?: Record<string, unknown> | null;
    /** Conservative provider-call start, not callback completion. Required as
     * a pair for finite-lifetime providers such as Modal. */
    providerCreatedAt?: Date | null;
    providerDeadlineAt?: Date | null;
    leaseTtlMs: number;
    /** The still-WARMING lease must keep the warming budget after create() returns:
     *  provider manifest hydration and commitWarmingToWarm can exceed the 90s turn
     *  TTL and trip the warming-death (c2) drain now that instance_id is set.
     *  Desktop/display work is not part of warming; it is initialized lazily by
     *  viewer attach or actual computer-use. Defaults to leaseTtlMs for callers. */
    warmingLeaseTtlMs?: number;
  },
): Promise<{ recorded: boolean; lease: LeaseSnapshot | null }> {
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
          return { recorded: false, lease: row ? mapLeaseRow(row) : null };
        }
        const now = new Date().toISOString();
        const current = recoveryStateFromLeaseRow(row);
        const createAttempt =
          row.provider_create_attempt?.leaseEpoch === input.expectedEpoch
            ? row.provider_create_attempt
            : null;
        if (
          createAttempt &&
          (createAttempt.leaseEpoch !== input.expectedEpoch ||
            createAttempt.operationId !== input.providerCreateOperationId ||
            (createAttempt.instanceId !== null && createAttempt.instanceId !== input.instanceId))
        ) {
          return { recorded: false, lease: mapLeaseRow(row) };
        }
        if (current.restore.rematerializationId !== (input.rematerializationId ?? null)) {
          return { recorded: false, lease: mapLeaseRow(row) };
        }
        if (portableSelectionId(row) !== null) {
          const selection = await portableSelection(tx, row);
          if (
            !selection ||
            !createAttempt ||
            !input.rematerializationId ||
            row.instance_id !== null ||
            createAttempt.instanceId !== null ||
            input.instanceId === selection.source.instanceId ||
            input.resumeBackendId !== "modal" ||
            createAttempt.rematerializationId !== input.rematerializationId ||
            createAttempt.selectedRevision !== selection.descriptor.revision
          )
            return { recorded: false, lease: mapLeaseRow(row) };
        }
        if (input.continuityRecovery) {
          const candidateRow: LeaseRow = {
            ...row,
            instance_id: input.instanceId,
            resume_backend_id: input.resumeBackendId ?? row.resume_backend_id,
            resume_state: input.resumeState ?? row.resume_state,
          };
          const adoptedState = dockerContinuityRecoveryFromLeaseRow(candidateRow, input.instanceId);
          if (
            !continuityRecoveryEquals(current.continuity, input.continuityRecovery) ||
            !continuityRecoveryEquals(adoptedState, input.continuityRecovery, false)
          ) {
            return { recorded: false, lease: mapLeaseRow(row) };
          }
        } else if (current.continuity) {
          // A normal fresh create/archive restore superseded the continuity
          // candidate. Never carry its authorization onto a different workspace.
          delete current.continuity;
        }
        const recovery: SandboxRecoveryState = {
          ...current,
          provider: {
            status: "creating",
            instanceId: input.instanceId,
            observedAt: now,
          },
          workspace: {
            ...current.workspace,
            status: "not_ready",
            verifiedRevision: null,
            verifiedAt: null,
          },
        };
        const withArchives = resumeStateWithPreservedArchives(
          input.resumeState ?? null,
          row.resume_state,
        );
        const resumeStateJson = JSON.stringify(
          resumeStateWithRecovery(
            {
              ...(withArchives ?? {}),
              ...(row.resume_state?.opengeniWarmBilling
                ? { opengeniWarmBilling: row.resume_state.opengeniWarmBilling }
                : {}),
            },
            recovery,
          ),
        );
        const warmingTtlMs = input.warmingLeaseTtlMs ?? input.leaseTtlMs;
        const providerCreatedAt = input.providerCreatedAt ?? null;
        const providerDeadlineAt = input.providerDeadlineAt ?? null;
        if ((providerCreatedAt === null) !== (providerDeadlineAt === null)) {
          throw new Error("Provider creation and deadline timestamps must be supplied together");
        }
        if (
          providerCreatedAt &&
          providerDeadlineAt &&
          providerDeadlineAt.getTime() <= providerCreatedAt.getTime()
        ) {
          throw new Error("Provider deadline must be later than provider creation");
        }
        const updated = await tx.execute<LeaseRow>(sql`
          update sandbox_leases set
            instance_id       = ${input.instanceId},
            provider_create_attempt = ${
              createAttempt
                ? JSON.stringify({ ...createAttempt, instanceId: input.instanceId })
                : null
            }::jsonb,
            resume_backend_id = ${input.resumeBackendId ?? null},
            resume_state      = ${resumeStateJson}::jsonb,
            provider_created_at = ${providerCreatedAt?.toISOString() ?? null}::timestamptz,
            provider_deadline_at = ${providerDeadlineAt?.toISOString() ?? null}::timestamptz,
            rotation_requested_at = null, group_end_requested_at = null, compute_asleep_since = null, compute_handing_off_since = null,
            rotation_reason = null,
            expires_at        = now() + (${String(warmingTtlMs)} || ' milliseconds')::interval,
            updated_at        = now()
          where id = ${row.id}
            and liveness = 'warming'
            and lease_epoch = ${input.expectedEpoch}
          returning *
        `);
        if (updated[0] && row.rotation_requested_at !== null) {
          await wakeSandboxLifecycleWaitersTx(tx, input);
        }
        return updated[0]
          ? { recorded: true, lease: mapLeaseRow(updated[0]) }
          : { recorded: false, lease: null };
      }),
  );
}

export type LostProviderWorkspaceSettlement = {
  processesLost: number;
  admissionsRejected: number;
  ptysClosed: number;
  processHoldersDeleted: number;
};

// §4.3 — caught spawn failure: warming -> cold (W3). Holders are intentionally
// left intact — the arrival that triggered the spawn still wants a box, so the
// next acquireLease re-CAS cold->warming.
//
// ARCHIVE PRESERVATION (sandbox-file-persistence): when the cold lease that was
// selected for re-warm carried a persisted /workspace archive on its resume_state
// (an archive-only envelope `{ backendId, sessionState: { workspaceArchive } }`
// placed there by a prior drain), the spawn failed BEFORE commitWarmingToWarm,
// so the LIVE box envelope was never folded onto resume_state. The warming row
// still holds the ORIGINAL archive-only envelope. Nulling resume_state here would
// destroy the snapshot the NEXT re-warm must replay — the same file-persistence
// bug confirmDrainCold guards against. So we PRESERVE a minimal archive-only
// envelope across this failure rollback (same shape confirmDrainCold keeps) and
// retain resume_backend_id. No archive on the warming row (a never-persisted cold
// start) -> resume_state is nulled as before.
export async function failWarmingToCold(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    discardContinuity?: boolean;
    /** The continuity restore proved the lost workspace itself is gone (see
     * ProviderDeathProof `workspace_absent`). Implies discardContinuity. */
    providerWorkspaceAbsent?: boolean;
  },
): Promise<void> {
  await withRlsContext(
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
          return;
        }
        if (row.provider_create_attempt?.instanceId === null) return;
        const current = recoveryStateFromLeaseRow(row);
        const hasArchive = current.archive.status !== "none";
        const continuity =
          input.discardContinuity || input.providerWorkspaceAbsent
            ? null
            : continuityRecoveryFromLeaseRow(row);
        // A pending empty-workspace decision must survive a failed empty create;
        // otherwise a null envelope would look like an ordinary new lease. So
        // must the evidence of a lost workspace: dropping it would let the next
        // owner publish an empty box as if nothing had ever been there.
        const freshPending = pendingFreshWorkspaceRecovery(row.resume_state) !== null;
        const carriedLoss = providerLossRecord(row.resume_state);
        const hasRecovery =
          hasArchive ||
          continuity !== null ||
          freshPending ||
          carriedLoss !== null ||
          input.providerWorkspaceAbsent === true;
        const archiveComplete = hasCompleteWorkspaceArchive(row);
        // beginSandboxRematerialization already proved this exact registered
        // checkpoint unusable in this warming epoch. Keep that terminal truth
        // instead of re-deriving a pending restore that would fail every turn.
        const artifactInvalid =
          hasArchive &&
          current.restore.status === "degraded" &&
          current.restore.failureCode === "checkpoint_artifact_invalid";
        const now = new Date().toISOString();
        const restoreStatus: SandboxRestoreStatus = artifactInvalid
          ? "degraded"
          : continuity || (current.archive.status === "available" && archiveComplete)
            ? "pending"
            : hasArchive
              ? "degraded"
              : "unrecoverable";
        const recovery: SandboxRecoveryState = {
          // A failed replacement box proves nothing about the lost workspace;
          // durable loss evidence is carried separately, never minted here.
          provider: {
            status: "not_created",
            instanceId: row.instance_id,
            observedAt: now,
            diagnostic: REPLACEMENT_FAILED_DIAGNOSTIC,
          },
          archive: current.archive,
          restore: {
            status: restoreStatus,
            rematerializationId: null,
            selectedRevision: current.archive.current?.revision ?? null,
            startedAt: null,
            completedAt: now,
            ...(restoreStatus === "degraded"
              ? {
                  failureCode: artifactInvalid
                    ? "checkpoint_artifact_invalid"
                    : current.archive.status === "available"
                      ? "archive_generation_mismatch"
                      : "archive_unverified",
                  retryable: false,
                }
              : restoreStatus === "unrecoverable"
                ? { failureCode: "archive_unavailable", retryable: false }
                : {}),
          },
          workspace: {
            status:
              restoreStatus === "pending"
                ? "not_ready"
                : restoreStatus === "degraded"
                  ? "degraded"
                  : "unrecoverable",
            verifiedRevision: null,
            verifiedAt: null,
          },
          ...(continuity ? { continuity } : {}),
        };
        const resumeStateJson = hasRecovery
          ? JSON.stringify(
              recoveryResumeState(
                row,
                recovery,
                input.providerWorkspaceAbsent
                  ? providerLossRecordWithWorkspaceAbsent(row, now)
                  : undefined,
              ),
            )
          : null;
        await tx.execute(sql`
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
            resume_backend_id = case when ${hasRecovery} then coalesce(resume_backend_id, backend) else null end,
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
        `);
        if (row.rotation_requested_at !== null) {
          await wakeSandboxLifecycleWaitersTx(tx, input);
        }
      }),
  );
}
