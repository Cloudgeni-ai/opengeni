import {
  OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD,
  type SessionEvent,
} from "@opengeni/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { attributionBillingOrigin } from "../billing/credit-debits";
import { getSpendableCreditBalance } from "../credit-balances";
import { type Database, rawRows, withRlsContext, withSessionActivityRlsContext } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { appendSessionEventToSandboxGroup } from "../sessions/event-append";
import { wakeSandboxLifecycleWaitersTx } from "../sessions/turn-metadata";
import type { SessionWorkflowWake } from "../sessions/workflow-wakes";
import { checkWorkspaceAllowance } from "../usage-allowances";
import {
  DEADLINE_COMMAND_CONTAINMENT_REASON,
  IDLE_COMMAND_CONTAINMENT_REASON,
  QUIESCENCE_COMMAND_CONTAINMENT_REASON,
} from "./command-containment";
import {
  REPLACEMENT_FAILED_DIAGNOSTIC,
  dockerContinuityRecoveryFromLeaseRow,
  hasCompleteWorkspaceArchive,
  hasRearmableWorkspace,
  legacyLeaseProviderIdentityConflictsSql,
  legacyLeaseProviderIdentityMatchesSql,
  pendingFreshWorkspaceRecovery,
  providerLossRecordForLostRow,
  providerlessLeaseBackendPredicateSql,
  recoveryResumeState,
  recoveryStateFromLeaseRow,
} from "./lease-rows";
import type {
  AcquireLeaseInput,
  LeaseRow,
  SandboxRecoveryState,
  SandboxRestoreStatus,
} from "./lease-types";
import {
  LOST_PROVIDER_PROCESS_REASON,
  LostProviderCommandSessionsChangedError,
  assertLostProviderCommandSessionsLockedTx,
  lockExactLostProviderWorkspaceBlockersTx,
  lockLostProviderCommandSessionsTx,
  settleExactLostProviderWorkspaceBlockersTx,
  withLostProviderCommandSessionRetry,
} from "./lost-provider-blockers";
import { withCompleteSandboxGroupScope } from "./recovery-evidence";
import {
  SandboxDebitAttributionUnavailableError,
  SandboxPaidComputeAdmissionError,
  warmBillingSnapshot,
} from "./warm-billing";

// §4.7 — explicit re-arm seam (D1). acquireLease already re-arms a draining
// lease inline; this is the standalone version for callers that learn a holder
// is wanted without going through acquireLease first. Expiry is only scan
// eligibility: the durable capture/teardown claim is the point of no return.
export async function reArmDrainingLease(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    leaseTtlMs: number;
    warmBilling?: AcquireLeaseInput["warmBilling"];
  },
): Promise<{ rearmed: boolean }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [lease] = await tx.execute<LeaseRow>(sql`
        select * from sandbox_leases
        where workspace_id = ${input.workspaceId} and sandbox_group_id = ${input.sandboxGroupId}
        for update
      `);
        if (!lease || lease.liveness !== "draining" || !hasRearmableWorkspace(lease)) {
          return { rearmed: false };
        }
        const snapshot = warmBillingSnapshot(lease);
        if (lease.resume_state?.opengeniWarmBilling && !snapshot) {
          throw new Error("sandbox warm billing snapshot is invalid");
        }
        const activeMode = input.warmBilling?.mode ?? snapshot?.mode ?? "usage_only";
        if (
          activeMode === "credits" &&
          (snapshot
            ? snapshot.mode === "credits" && snapshot.rateMicrosPerSecond > 0
            : input.warmBilling?.rateMicrosPerSecond !== undefined &&
              input.warmBilling.rateMicrosPerSecond > 0) &&
          (
            await getSpendableCreditBalance(
              tx,
              input.accountId,
              undefined,
              undefined,
              undefined,
              await attributionBillingOrigin(tx, {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                attribution: snapshot?.attribution ?? null,
              }),
            )
          ).balanceMicros <= 0
        ) {
          throw new SandboxPaidComputeAdmissionError(input.workspaceId, input.sandboxGroupId);
        }
        if (
          activeMode === "credits" &&
          snapshot?.mode === "credits" &&
          snapshot.rateMicrosPerSecond > 0
        ) {
          const attribution = snapshot.attribution ?? { kind: "unknown" as const };
          if (attribution.kind === "unknown") {
            throw new SandboxDebitAttributionUnavailableError(
              input.workspaceId,
              input.sandboxGroupId,
            );
          }
          const refusal = await checkWorkspaceAllowance(tx, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId:
              attribution.kind === "turn" || attribution.kind === "human"
                ? attribution.initiatingHumanSubjectId
                : null,
          });
          if (refusal)
            throw Object.assign(
              new SandboxPaidComputeAdmissionError(input.workspaceId, input.sandboxGroupId),
              refusal,
            );
        }
        const rows = await tx.execute<{ id: string }>(sql`
        update sandbox_leases set
          liveness = 'warm',
          -- Re-armed: whatever group end was requested did not happen.
          group_end_requested_at = null,
          -- The drain ended without a save; its failures do not carry over to
          -- the next drain (see sandboxDrainCaptureFallback).
          drain_capture_failures = 0,
          drain_capture_failure_epoch = null,
          drain_capture_first_failed_at = null,
          drain_capture_last_failed_at = null,
          resume_state = resume_state #- '{opengeniWarmBilling,stopChargeAt}',
          expires_at = now() + (${String(input.leaseTtlMs)} || ' milliseconds')::interval,
          updated_at = now()
        where workspace_id = ${input.workspaceId} and sandbox_group_id = ${input.sandboxGroupId}
          and liveness = 'draining'
          and archive_capture_id is null
          and rotation_requested_at is null
          and (
            (${providerlessLeaseBackendPredicateSql()} and instance_id is null)
            or (
              instance_id is not null
              and
              case
                when coalesce(
                  resume_state ->> ${OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD},
                  ''
                ) <> ''
                then resume_state ->> ${OPENGENI_SANDBOX_PROVIDER_INSTANCE_ID_FIELD} = instance_id
                  and not (${legacyLeaseProviderIdentityConflictsSql()})
                else ${legacyLeaseProviderIdentityMatchesSql()}
                  and not (${legacyLeaseProviderIdentityConflictsSql()})
              end
            )
          )
        returning id
      `);
        return { rearmed: rows.length > 0 };
      }),
  );
}

// §4.8 — the reaper's final teardown commit (D3). Called AFTER the caller issued
// provider stop() on instance_id. The exact capture id is the durable teardown
// claim: holder admission cannot re-arm after that claim is acquired, and a
// recovered/replaced claim makes an older worker's final commit a no-op. The
// liveness/refcount/epoch checks remain defense-in-depth for pre-claim races.
export async function confirmDrainCold(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    /** Exact durable teardown ownership. Omission asserts that no claim exists;
     *  a replaced, newly installed, or expired claim always fences this commit. */
    expectedCaptureId?: string;
    /** Definitive provider NotFound before this drain could capture /workspace.
     *  With no durable archive this must become typed unrecoverable, never a
     *  clean cold lease that can expose an empty replacement. */
    providerMissingBeforeCapture?: boolean;
    /** The backend's bound on how long a box reported missing could still
     * run, when it has one. Recorded as death proof on the loss. */
    providerMaxRemainingLifetimeMs?: number | null;
    /** The idle window named in contained commands' agent notice. */
    idleCommandContainmentMs?: number | undefined;
    /** The reaper stopped the exact provider box (or proved it gone) before
     * this commit. Only then may a crashed worker's orphaned request on it be
     * settled; a selfhosted machine or backend-less lease is never stopped. */
    providerStopped?: boolean;
    /** With `providerMissingBeforeCapture`: the drain stopped the box itself
     * after its saves kept failing. Its failed capture can never publish late. */
    captureAbandoned?: boolean;
    /** With `captureAbandoned`: the `sandbox.box.terminated` record telling
     * the people in the chat which changes were not saved (since the last
     * good save, `unsavedSince`). Appended in the same commit as the loss, so
     * a later restore of exactly that save never announces it again. */
    captureAbandonedNotice?: { unsavedSince: string | null; payload: Record<string, unknown> };
  },
): Promise<{
  wentCold: boolean;
  /** The missing provider was an unpublished warming replacement: its loss
   *  recorded no lost workspace (see `unpublishedWarmingLoss`). */
  unpublishedProviderLost?: boolean;
  backgroundCommandEvents?: SessionEvent[];
  /** Committed wakes of sessions waiting on those commands. */
  backgroundCommandWakes?: SessionWorkflowWake[];
  /** With `captureAbandoned`: a save of this exact claim had published after
   * all, before this commit. It committed an ordinary saved teardown instead:
   * no loss, no notice. Carries the save the box now restores from. */
  capturePublishedBeforeStop?: { archiveRevision: string | null; omittedPaths?: string[] };
}> {
  const backgroundCommandEvents: SessionEvent[] = [];
  const backgroundCommandWakes: SessionWorkflowWake[] = [];
  // Settling a command appends its terminal session event and agent input, so
  // the cold commit runs inside the session activity gate.
  const result = await withLostProviderCommandSessionRetry(async () => {
    backgroundCommandEvents.length = 0;
    backgroundCommandWakes.length = 0;
    return await withSessionActivityRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (tx) => {
        // draining->cold: the box is terminated, so EVERY live-box field is cleared
        // (instance_id / data-plane URLs). resume_state, however, is NOT blindly
        // nulled — if the reaper PERSISTED a /workspace snapshot onto it
        // (persistDrainSnapshot folds the archive at resume_state.sessionState.
        // workspaceArchive BEFORE this CAS, in the SAME sweep), nulling it here would
        // immediately destroy the snapshot the next cold-restore must replay — the
        // file-persistence bug. So we PRESERVE a MINIMAL archive-only envelope
        // `{ backendId, sessionState: { workspaceArchive } }` (dropping the dead box's
        // providerState/sandboxId — the box is gone, resume-by-id would only fail) and
        // KEEP resume_backend_id so cold-restore knows which client to hydrate with.
        // No archive (a non-persisted drain, or a 'none'/tar config that stored none)
        // -> resume_state is nulled as before. The archive then rides the COLD lease's
        // resume_state until the next spawner reads + hydrates it; it is re-superseded
        // (GC'd) on the next drain and finally cleared on workspace teardown.
        const observedRows = await tx.execute<LeaseRow & { reaper_hold_active: boolean }>(sql`
          select *,
            (reaper_hold_id is not null and reaper_hold_until > now())
              as reaper_hold_active
          from sandbox_leases
          where workspace_id = ${input.workspaceId}
            and sandbox_group_id = ${input.sandboxGroupId}
        `);
        const observed = observedRows[0];
        if (
          !observed ||
          observed.liveness !== "draining" ||
          observed.reaper_hold_active ||
          (observed.refcount !== 0 && !observed.unobservable_command_drain_ids?.length) ||
          Number(observed.lease_epoch) !== input.expectedEpoch ||
          observed.archive_capture_id !== (input.expectedCaptureId ?? null)
        ) {
          return { wentCold: false };
        }
        // A save of this exact claim that published before the stop makes this
        // an ordinary saved teardown (decided under the lease lock below). The
        // blocker decisions taken before that lock use the same effective
        // truth, so a stopped box whose save landed keeps its supervised
        // commands to their own supervision, like any saved teardown.
        const observedPublishedBeforeStop =
          input.captureAbandoned === true && observed.archive_capture_published_at !== null;
        const observedProviderMissing =
          input.providerMissingBeforeCapture === true && !observedPublishedBeforeStop;
        // The box is stopped (or proven gone) before this commit, and the cold
        // commit retires its epoch for good. Every open blocker it leaves on
        // that exact box can therefore never progress: a request a crashed
        // worker left behind (the capture ran around it), a request of an
        // attempt that already recorded quiescence, a deadline-forced request,
        // or an unheld process (with its terminals).
        // Settle them all here with the exact provider blockers. Left open on
        // an old epoch they would pin their attempt's quiescence, and with it
        // the session, forever. A selfhosted machine or backend-less lease is
        // never stopped by a drain and keeps its rows. A supervised command
        // settles as lost only with the missing-provider truth (0496), so a
        // stopped box keeps it to its own supervision path.
        const staleBlockers =
          observed.instance_id && (input.providerStopped === true || observedProviderMissing)
            ? await rawRows<{ present: boolean }>(
                tx,
                sql`
                  select (
                    exists (
                      select 1 from sandbox_workspace_mutation_admissions admission
                      where admission.lease_id = ${observed.id}
                        and admission.lease_epoch = ${input.expectedEpoch}
                        and admission.provider_backend = ${observed.backend}
                        and admission.provider_instance_id = ${observed.instance_id}
                        and admission.settled_at is null
                    ) or exists (
                      select 1 from sandbox_pty_sessions pty
                      where pty.lease_id = ${observed.id}
                        and pty.lease_epoch = ${input.expectedEpoch}
                        and pty.provider_backend = ${observed.backend}
                        and pty.provider_instance_id = ${observed.instance_id}
                        and pty.status = 'open'
                    ) or exists (
                      select 1 from sandbox_retained_processes process
                      where process.lease_id = ${observed.id}
                        and process.lease_epoch = ${input.expectedEpoch}
                        and process.provider_backend = ${observed.backend}
                        and process.provider_instance_id = ${observed.instance_id}
                        and process.state = 'active'
                    )
                  ) and (
                    ${observedProviderMissing}
                    or not exists (
                      select 1 from sandbox_retained_processes supervised
                      where supervised.lease_id = ${observed.id}
                        and supervised.lease_epoch = ${input.expectedEpoch}
                        and supervised.provider_backend = ${observed.backend}
                        and supervised.provider_instance_id = ${observed.instance_id}
                        and supervised.state = 'active'
                        and supervised.provider_command ? 'supervision'
                    )
                  ) as present
                `,
              )
            : [];
        const blockerScope =
          (observedProviderMissing ||
            observed.unobservable_command_drain_ids?.length ||
            observed.deadline_forced_admission_ids?.length ||
            staleBlockers[0]?.present === true) &&
          observed.instance_id
            ? {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                leaseId: observed.id,
                sandboxGroupId: input.sandboxGroupId,
                lostEpoch: input.expectedEpoch,
                lostBackend: observed.backend,
                lostInstanceId: observed.instance_id,
              }
            : null;
        // Provider loss settles process/admission/PTY rows before taking the
        // lease lock, matching the canonical session -> blocker -> lease lock
        // order used by retained-process settlement. Revalidate the lease after
        // locking the entire exact provider-owned blocker set.
        // A box the drain stopped itself tells every member session in this
        // commit (below). Appending locks the workspace and those session rows,
        // so take them here, before any blocker or the lease, in the canonical
        // order; the append then finds them already held.
        const abandonedNoticeSessionIds =
          input.captureAbandoned === true && input.captureAbandonedNotice
            ? await withCompleteSandboxGroupScope(tx, async () =>
                (
                  await tx
                    .select({ id: schema.sessions.id })
                    .from(schema.sessions)
                    .where(
                      and(
                        eq(schema.sessions.workspaceId, input.workspaceId),
                        eq(schema.sessions.sandboxGroupId, input.sandboxGroupId),
                      ),
                    )
                    .orderBy(asc(schema.sessions.id))
                ).map((session) => session.id),
              )
            : [];
        let lockedCommandSessions: ReadonlySet<string> = new Set();
        if (blockerScope) {
          lockedCommandSessions =
            abandonedNoticeSessionIds.length > 0
              ? await withCompleteSandboxGroupScope(tx, () =>
                  lockLostProviderCommandSessionsTx(tx, blockerScope, abandonedNoticeSessionIds),
                )
              : await lockLostProviderCommandSessionsTx(tx, blockerScope);
          await lockExactLostProviderWorkspaceBlockersTx(tx, blockerScope);
        } else if (abandonedNoticeSessionIds.length > 0) {
          await withCompleteSandboxGroupScope(tx, () =>
            lockSessionEventWriteRows(tx, {
              workspaceId: input.workspaceId,
              controlLock: "share",
              sessionIds: abandonedNoticeSessionIds,
            }),
          );
        }
        const locked = await tx.execute<LeaseRow & { reaper_hold_active: boolean }>(sql`
          select *,
            (reaper_hold_id is not null and reaper_hold_until > now())
              as reaper_hold_active
          from sandbox_leases
          where workspace_id = ${input.workspaceId}
            and sandbox_group_id = ${input.sandboxGroupId}
          for update
        `);
        const row = locked[0];
        if (
          !row ||
          row.id !== observed.id ||
          row.liveness !== "draining" ||
          row.reaper_hold_active ||
          (row.refcount !== 0 && !row.unobservable_command_drain_ids?.length) ||
          Number(row.lease_epoch) !== input.expectedEpoch ||
          row.archive_capture_id !== (input.expectedCaptureId ?? null) ||
          (blockerScope && row.instance_id !== blockerScope.lostInstanceId) ||
          (blockerScope && row.backend !== blockerScope.lostBackend)
        ) {
          return { wentCold: false };
        }
        // The drain stopped the box because its save had not published, but
        // a slow save of this exact claim can land between that decision and
        // the stop (or report an error after its store committed). The claim
        // is still ours (checked above), so a publication on it is this box's
        // save: commit an ordinary saved teardown. The decision is final here,
        // under the lease lock; nothing can publish on the claim after it.
        const capturePublishedBeforeStop =
          input.captureAbandoned === true && row.archive_capture_published_at !== null;
        if (capturePublishedBeforeStop !== observedPublishedBeforeStop) {
          // The save published between the unlocked read and the lock: the
          // blocker set above was decided on the other outcome. Retry.
          throw new LostProviderCommandSessionsChangedError(
            "drain capture published while the cold commit locked its blockers",
          );
        }
        const providerMissingBeforeCapture =
          input.providerMissingBeforeCapture === true && !capturePublishedBeforeStop;
        const captureAbandoned = input.captureAbandoned === true && !capturePublishedBeforeStop;
        if (blockerScope) {
          // Enrolled commands are contained only when this drain published the
          // current checkpoint before stopping the box; otherwise the truthful
          // reason is provider loss and no saved-workspace claim is made.
          // A pre-0547 enrollment records no reason: settle it as plain loss.
          const reason = row.command_containment_reason;
          const contained =
            !providerMissingBeforeCapture &&
            row.archive_capture_published_at !== null &&
            (reason === IDLE_COMMAND_CONTAINMENT_REASON ||
              reason === DEADLINE_COMMAND_CONTAINMENT_REASON ||
              reason === QUIESCENCE_COMMAND_CONTAINMENT_REASON) &&
            row.unobservable_command_drain_ids?.length
              ? row.unobservable_command_drain_ids
              : [];
          await assertLostProviderCommandSessionsLockedTx(tx, blockerScope, lockedCommandSessions);
          await settleExactLostProviderWorkspaceBlockersTx(tx, blockerScope, {
            containment: {
              processIds: contained,
              reason: typeof reason === "string" ? reason : LOST_PROVIDER_PROCESS_REASON,
            },
            deliverCommandResults: {
              activityTx: tx,
              idleContainmentMinutes:
                input.idleCommandContainmentMs === undefined
                  ? null
                  : Math.max(1, Math.round(input.idleCommandContainmentMs / 60_000)),
              events: backgroundCommandEvents,
              wakes: backgroundCommandWakes,
            },
          });
        }
        const current = recoveryStateFromLeaseRow(row);
        const hasArchive = current.archive.status !== "none";
        const archiveComplete = hasCompleteWorkspaceArchive(row);
        const now = new Date().toISOString();
        // A warming replacement whose creator died (worker shutdown/crash)
        // before commitWarmingToWarm was never published: no holder attached
        // to it and no workspace mutation can be admitted on a non-warm lease.
        // The reaper's warming-death drain (c2) is the only way such a box
        // reaches here. Its disappearance therefore loses nothing beyond what
        // the pre-warming cold row already recorded; mirror failWarmingToCold
        // instead of minting a lost-workspace verdict that would block every
        // later turn of the session. A published box keeps the loss contract.
        const unpublishedWarmingLoss =
          providerMissingBeforeCapture &&
          current.provider.status === "creating" &&
          current.provider.instanceId !== null &&
          current.provider.instanceId === row.instance_id;
        const workspaceLost = providerMissingBeforeCapture && !unpublishedWarmingLoss;
        const lateArchiveCapture =
          workspaceLost &&
          !captureAbandoned &&
          row.archive_capture_id !== null &&
          // A warm claim that ran around commands may predate their writes; a
          // late adoption would publish it as the complete workspace.
          row.archive_capture_concurrent_capture_id !== row.archive_capture_id &&
          row.archive_capture_provider_request_id !== null &&
          row.archive_capture_generation !== null &&
          row.archive_capture_published_at === null &&
          row.instance_id !== null
            ? {
                version: 1 as const,
                captureId: row.archive_capture_id,
                providerRequestId: row.archive_capture_provider_request_id,
                sourceLeaseId: row.id,
                sourceLeaseEpoch: Number(row.lease_epoch),
                sourceInstanceId: row.instance_id,
                sourceWorkspaceGeneration: Number(row.archive_capture_generation),
                recordedAt: now,
              }
            : null;
        // A pending empty-workspace decision whose box drained before warm
        // publication stays a blocked lost workspace, never a clean new lease.
        const freshPending = pendingFreshWorkspaceRecovery(row.resume_state) !== null;
        // A missing Docker container is not a missing workspace: its owned host
        // directory is the durable resource. Keep the same continuity receipt
        // markWarmLeaseInstanceLost keeps, so the elected next owner restarts a
        // container on that exact directory (or reattaches one a false NotFound
        // missed) instead of the lineage being declared lost.
        const continuity = workspaceLost
          ? dockerContinuityRecoveryFromLeaseRow(row, row.instance_id)
          : null;
        const restoreStatus: SandboxRestoreStatus =
          continuity || (current.archive.status === "available" && archiveComplete)
            ? "pending"
            : hasArchive
              ? "degraded"
              : workspaceLost || freshPending
                ? "unrecoverable"
                : "not_required";
        const recovery: SandboxRecoveryState = {
          provider: unpublishedWarmingLoss
            ? {
                // Same shape failWarmingToCold records for a failed replacement:
                // proves nothing about the workspace, never a loss record.
                status: "not_created",
                instanceId: row.instance_id,
                observedAt: now,
                diagnostic: REPLACEMENT_FAILED_DIAGNOSTIC,
              }
            : {
                status: workspaceLost ? "missing" : "not_created",
                instanceId: workspaceLost ? row.instance_id : null,
                observedAt: now,
                ...(workspaceLost
                  ? { diagnostic: "provider_not_found_before_workspace_capture" }
                  : {}),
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
                  failureCode:
                    current.archive.status === "available"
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
                  : restoreStatus === "unrecoverable"
                    ? "unrecoverable"
                    : "unknown",
            verifiedRevision: null,
            verifiedAt: null,
          },
          ...(lateArchiveCapture ? { lateArchiveCapture } : {}),
          ...(continuity ? { continuity } : {}),
        };
        const preserveRecovery =
          hasArchive || restoreStatus === "unrecoverable" || continuity !== null;
        const resumeStateJson = preserveRecovery
          ? JSON.stringify(
              recoveryResumeState(
                row,
                recovery,
                workspaceLost
                  ? {
                      ...providerLossRecordForLostRow(
                        row,
                        "drain_probe",
                        now,
                        input.providerMaxRemainingLifetimeMs,
                      ),
                      ...(captureAbandoned
                        ? {
                            captureAbandoned: true as const,
                            ...(input.captureAbandonedNotice
                              ? { unsavedSince: input.captureAbandonedNotice.unsavedSince }
                              : {}),
                          }
                        : {}),
                    }
                  : undefined,
              ),
            )
          : null;
        // Migration 0184 also enforces exact teardown ownership at the table
        // boundary so a pre-0184 confirm cannot erase a newer worker's claim.
        // Set the receipt transaction-locally only after the locked row passed
        // every CAS guard; the trigger compares it with OLD.archive_capture_id.
        if (input.expectedCaptureId) {
          await tx.execute(
            sql`select set_config('opengeni.sandbox_drain_capture_id', ${input.expectedCaptureId}, true)`,
          );
        }
        const rows = await tx.execute<{ id: string }>(sql`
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
          resume_backend_id = case when ${preserveRecovery} then coalesce(resume_backend_id, backend) else null end,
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
          and liveness = 'draining'
          and refcount = 0
          and lease_epoch = ${input.expectedEpoch}
          and (reaper_hold_id is null or reaper_hold_until <= now())
          and archive_capture_id is not distinct from ${input.expectedCaptureId ?? null}::uuid
        returning id
      `);
        if (rows.length > 0 && workspaceLost) {
          const eventId = crypto.randomUUID();
          await tx.insert(schema.auditEvents).values(
            withLosslessContentWriteVersion(
              {
                id: eventId,
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                subjectId: "opengeni:sandbox-reaper",
                action: "sandbox.provider_missing_before_capture",
                targetType: "sandbox_group",
                targetId: input.sandboxGroupId,
                metadata: {
                  leaseId: row.id,
                  leaseEpoch: input.expectedEpoch,
                  workspaceGeneration: Number(row.workspace_generation),
                  archiveGeneration:
                    row.archive_generation === null ? null : Number(row.archive_generation),
                },
              },
              "metadata",
              "metadataCodecVersion",
            ),
          );
          await tx.execute(sql`select opengeni_private.record_sandbox_recovery_operator_event(
            ${eventId}::uuid, 'provider_missing_before_capture')`);
        }
        if (rows.length > 0 && workspaceLost && captureAbandoned && input.captureAbandonedNotice) {
          const notice = input.captureAbandonedNotice;
          await withCompleteSandboxGroupScope(tx, () =>
            appendSessionEventToSandboxGroup(tx, input.workspaceId, input.sandboxGroupId, {
              type: "sandbox.box.terminated",
              payload: notice.payload,
            }),
          );
        }
        if (rows.length > 0 && row.rotation_requested_at !== null) {
          await wakeSandboxLifecycleWaitersTx(tx, input);
        }
        return {
          wentCold: rows.length > 0,
          ...(rows.length > 0 && unpublishedWarmingLoss ? { unpublishedProviderLost: true } : {}),
          ...(rows.length > 0 && capturePublishedBeforeStop
            ? {
                capturePublishedBeforeStop: {
                  archiveRevision: current.archive.current?.revision ?? null,
                  ...(current.archive.current?.version === 1 &&
                  current.archive.current.omittedPaths?.length
                    ? { omittedPaths: [...current.archive.current.omittedPaths] }
                    : {}),
                },
              }
            : {}),
        };
      },
    );
  });
  return backgroundCommandEvents.length
    ? {
        ...result,
        backgroundCommandEvents,
        ...(backgroundCommandWakes.length ? { backgroundCommandWakes } : {}),
      }
    : result;
}
