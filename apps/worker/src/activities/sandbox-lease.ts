// apps/worker/src/activities/sandbox-lease.ts — the sole global lease inventory,
// GC and cost-stop activity set (P1.3 / OD-3).
//
// One scheduled workflow inventories at most the DB reaper's fair 500-row batch,
// then starts one durable child per exact (workspace, group, epoch). Each child
// claims, snapshots and terminates only its own provider box. Temporal's control
// worker bounds real provider concurrency; a slow or dead provider cannot hold
// the global scan or any sibling drain. Activity heartbeats make worker loss
// visible promptly, while the DB capture id remains the authoritative teardown
// fence through provider termination and the final draining->cold commit.
//
// The legacy `reapSandboxLeases` composite remains only as a direct/embedded test
// harness and executes admitted drains concurrently. There is no per-session
// timer, viewer activity, owner task queue, or provider-specific lifecycle path
// in the normal drain state machine.
import {
  sandboxArchiveCaptureTimeoutMs,
  sandboxDeadlineMandatoryCaptureLeadMs,
} from "@opengeni/config";
import { errorMessage } from "@opengeni/contracts/values";
import {
  leaseMayHaveUntrackedWriters,
  leaseUsesModalTar,
  listIdleCheckpointCandidates,
  listSandboxViewerForceDrainWorkspaceIds,
  readLease,
  reapExpiredSessionListSnapshots,
  reapStaleLeaseHoldersGlobal,
  recordIdleCheckpointAttempt,
  releaseSandboxProcessStartReplacementWaiters,
  releaseWorkspaceArchiveCapture,
  requestDueSandboxRotationsGlobal,
  rlsContextForWorkspace,
} from "@opengeni/db";
import { sandboxLeaseTelemetryKey } from "@opengeni/observability";
import {
  createSandboxClientForBackend,
  inspectModalSandboxLifecycle,
  providerWorkspaceCaptureIsPointInTime,
  terminateModalSandboxById,
} from "@opengeni/runtime/sandbox";
import { ApplicationFailure } from "@temporalio/activity";
import { randomUUID } from "node:crypto";
import { markActivityPhase } from "../activity-memory-telemetry";
import { CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES } from "../concurrency";
import {
  recordSandboxCommandContainment,
  recordSandboxDeadlineRotationsRequested,
  recordSandboxDrainSkipped,
  recordSandboxIdleInteractionRelease,
  recordSandboxOrphanSweepFailure,
  recordSandboxOrphansTerminated,
} from "../observability-metrics/sandbox-drains";
import { warnSandboxDrainFailure } from "../retained-process-diagnostics";
import { retireSandboxArchives } from "../sandbox-archive-retirement";
import {
  SANDBOX_REAPER_CHILD_DISPATCH_LIMIT,
  type SandboxDrainActivityInput,
  type SandboxIdleCheckpointActivityInput,
  type SandboxIdleCheckpointPlan,
  type SandboxLeaseSweepMaintenanceInput,
  sandboxDrainTimeoutClass,
  sandboxIdleCheckpointWorkflowId,
} from "../sandbox-reaper-contract";
import { assertSandboxDrainInputTiming, sandboxDrainTiming } from "../sandbox-reaper-timeout";
import { maybePersistWarmWorkspaceSnapshot } from "../sandbox-resume/workspace-snapshot";
import { browserCheckpointPrerequisites } from "./browser-deadline-checkpoint";
import { reconcilePendingParentSystemUpdates } from "./parent-wake";
import { boundComputeBoundedWarmBoxes, observeUnpaidSandboxFleet } from "./sandbox-compute-bounds";
import { forgetColdSandboxesOfArchivedChats } from "./sandbox-lease/archived-chats";
import { gcSandboxCheckpointArtifacts } from "./sandbox-lease/checkpoint-gc";
import { sweepComputeOrphansForConfiguredBackend } from "./sandbox-lease/compute-orphans";
import { reconcileConnectedMachineBackgroundCommands } from "./sandbox-lease/connected-commands";
import { reconcileConnectedCommandOutputReleases } from "./sandbox-lease/connected-outputs";
import {
  forceDrainOverLimitWorkspaces,
  probeDrainableProviderReadiness,
  terminateDrainableBox,
} from "./sandbox-lease/drain-box";
import {
  SANDBOX_DRAIN_CAPTURE_MIN_RETRY_HINT_MS,
  type SandboxDrainCaptureAttempt,
  SandboxDrainCaptureBackoffError,
  SandboxDrainRecoveryDeferredError,
  isSandboxDrainCaptureFailure,
  sandboxDrainActivityAttempt,
  sandboxDrainCaptureBackoffRemainingMs,
  sandboxDrainCaptureId,
} from "./sandbox-lease/drain-capture";
import {
  type EndedEpochProbeBackoff,
  settleEndedEpochBlockers,
} from "./sandbox-lease/ended-epochs";
import { refreshQueueLeaseAndCreditGauges } from "./sandbox-lease/gauges";
import {
  SANDBOX_IDLE_CHECKPOINT_BATCH,
  type SandboxDrainActivityResult,
  type SandboxDrainSkip,
  type SandboxIdleCheckpointActivityResult,
  type SandboxLeaseSweepMaintenanceResult,
  type SandboxLeaseSweepPlan,
  drainClosedComputeOrganizationsBounded,
  resumeIdleCheckpointSessionAtProvider,
} from "./sandbox-lease/maintenance";
import {
  reconcileModalProviderCreates,
  sweepModalOrphansForConfiguredBackend,
} from "./sandbox-lease/modal-orphans";
import { terminateProviderBox } from "./sandbox-lease/provider-stop";
import { probeRetainedProcessAtProvider } from "./sandbox-lease/retained-process-probe";
import { reconcileTerminalRetainedProcesses } from "./sandbox-lease/retained-processes";
import {
  SANDBOX_MAINTENANCE_ITEM_CONCURRENCY,
  startSandboxReaperHeartbeat,
} from "./sandbox-lease/sweep-support";
import type {
  ReapSandboxLeasesResult,
  SandboxLeaseActivityOptions,
  SweepComputeOrphansFn,
  SweepModalOrphansFn,
  TerminateBoxFn,
} from "./sandbox-lease/types";
import { accrueWarmTick } from "./sandbox-lease/warm-metering";
import { boundViewerOnlyWarmBoxes } from "./sandbox-viewer-only-bounds";
import type { ControlActivityServices as ActivityServices } from "./types";

export { sandboxLeaseTelemetryKey } from "@opengeni/observability";
export { replayConnectedCommandOutput } from "@opengeni/runtime/sandbox";
export * from "./sandbox-lease/archived-chats";
export * from "./sandbox-lease/checkpoint-gc";
export {
  COMPUTE_ORPHAN_SWEEP_INTERVAL_MS,
  COMPUTE_ORPHAN_SWEEP_BUDGET_MS,
  COMPUTE_STALE_ENROLLMENT_BUDGET_MS,
  COMPUTE_SWEEP_ITEM_DB_BUDGET_MS,
} from "./sandbox-lease/compute-orphans";
export {
  CONNECTED_COMMAND_STOP_WAKE_WINDOW_MS,
  type ConnectedCommandLossReason,
  reconcileConnectedMachineBackgroundCommands,
  probeConnectedMachineBackgroundCommand,
  connectedCommandProofFromStatus,
  connectedCommandLostReason,
} from "./sandbox-lease/connected-commands";
export * from "./sandbox-lease/connected-outputs";
export { type SandboxDrainReason, sandboxDrainReason } from "./sandbox-lease/drain-box";
export {
  isSandboxDrainCaptureFailure,
  SandboxProviderCaptureTimeoutError,
  awaitProviderCaptureWithLatePublication,
  SANDBOX_DRAIN_REDUCED_CAPTURE_AFTER_FAILURES,
  SANDBOX_DRAIN_REDUCED_CAPTURE_AFTER_FAILING_MS,
  SANDBOX_DRAIN_ABANDON_AFTER_FAILING_MS,
  SANDBOX_DRAIN_REDUCED_CAPTURE_MAX_BYTES,
  SANDBOX_DRAIN_REDUCED_INLINE_CAPTURE_MAX_BYTES,
  type SandboxDrainCaptureFallback,
  sandboxDrainCaptureFallback,
  sandboxDrainCaptureId,
} from "./sandbox-lease/drain-capture";
export type { EndedEpochProbeBackoff } from "./sandbox-lease/ended-epochs";
export {
  RETAINED_PROCESS_RECONCILIATION_LIMIT,
  RETAINED_PROCESS_RECONCILIATION_CLAIM_TTL_MS,
  RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS,
  RETAINED_PROCESS_STOP_SETTLE_WAIT_MS,
  RETAINED_PROCESS_GROUP_TERM_GRACE_MS,
  RETAINED_PROCESS_OUTPUT_DRAIN_MAX_READS,
  RETAINED_PROCESS_OUTPUT_DRAIN_BUDGET_MS,
  RETAINED_PROCESS_OUTPUT_DRAIN_SWEEP_BUDGET_MS,
  RETAINED_PROCESS_OUTPUT_BACKLOG_BYTES,
  RETAINED_PROCESS_BINDING_QUARANTINE_AFTER_ATTEMPTS,
  RETAINED_PROCESS_BINDING_QUARANTINE_RETRY_MS,
  CONNECTED_COMMAND_RECONCILIATION_LIMIT,
  CONNECTED_COMMAND_RECONCILIATION_CLAIM_TTL_MS,
} from "./sandbox-lease/limits";
export {
  type SandboxLeaseSweepPlan,
  type SandboxIdleCheckpointActivityResult,
  type SandboxLeaseSweepMaintenanceResult,
  type SandboxDrainActivityResult,
  resumeIdleCheckpointSessionAtProvider,
  SANDBOX_CLOSED_COMPUTE_DRAIN_BUDGET_MS,
} from "./sandbox-lease/maintenance";
export {
  modalOrphanSweepMayHaveWork,
  reconcileModalProviderCreates,
  modalOrphanTerminationStillEligible,
  countWarmModalLeasesMissingInstance,
  modalOrphanCandidateStillUnowned,
} from "./sandbox-lease/modal-orphans";
export * from "./sandbox-lease/provider-stop";
export * from "./sandbox-lease/retained-process-probe";
export { retainedProcessReconciliationDeferral } from "./sandbox-lease/retained-processes";
export type {
  ReapSandboxLeasesResult,
  PersistArchiveFn,
  ProviderTerminationOutcome,
  DrainCaptureDisposition,
  TerminateBoxFn,
  SweepModalOrphansFn,
  SweepComputeOrphansFn,
  SandboxLeaseActivityOptions,
  ResumeIdleCheckpointSessionFn,
  RetainedProcessProbeResult,
  RetainedProcessProbeFn,
  WorkspaceTransferSettler,
  RetainedProcessDrainBudget,
  HistoricalModalSandboxLifecycleProbeFn,
  DrainableProviderProbeFn,
} from "./sandbox-lease/types";
export { refreshIdleSandboxReaperProjections } from "./sandbox-lease/warm-metering";
export * from "./sandbox-lease/workspace-transfers";

export function createSandboxLeaseActivities(
  services: () => Promise<ActivityServices>,
  options: SandboxLeaseActivityOptions = {},
) {
  const terminateBox: TerminateBoxFn =
    (options.terminateBox
      ? async (...args: Parameters<TerminateBoxFn>) => {
          // The injected test seam represents the stop itself; the real
          // implementation invokes this only after capture has succeeded.
          await args[10]?.();
          return options.terminateBox!(...args);
        }
      : null) ??
    (async (
      settings,
      lease,
      observability,
      persistArchive,
      providerCaptureRequestId,
      captureDisposition,
      capturePolicy,
      diskBackedArchives,
      releaseFailedCapture,
      workspaceId,
      beforeProviderStop,
      beforeWorkspaceCapture,
      drainFallback,
      beginTarRead,
    ) =>
      await terminateProviderBox(
        settings,
        lease,
        observability,
        persistArchive,
        options.createClientForBackend ?? createSandboxClientForBackend,
        terminateModalSandboxById,
        providerCaptureRequestId,
        captureDisposition,
        capturePolicy,
        diskBackedArchives,
        releaseFailedCapture,
        workspaceId,
        beforeProviderStop,
        beforeWorkspaceCapture,
        drainFallback,
        beginTarRead,
      ));
  const sweepModalOrphans: SweepModalOrphansFn =
    options.sweepModalOrphans ?? sweepModalOrphansForConfiguredBackend;
  const sweepComputeOrphanSandboxes: SweepComputeOrphansFn =
    options.sweepComputeOrphans ?? sweepComputeOrphansForConfiguredBackend;
  const probeRetainedProcess = options.probeRetainedProcess ?? probeRetainedProcessAtProvider;
  const probeDrainableProvider = options.probeDrainableProvider ?? probeDrainableProviderReadiness;
  const resumeIdleCheckpointSession =
    options.resumeIdleCheckpointSession ?? resumeIdleCheckpointSessionAtProvider;
  /** Embedded idle checkpoints still running, by exact lease epoch. */
  const embeddedIdleCheckpoints = new Set<string>();
  const endedEpochProbeBackoff: EndedEpochProbeBackoff = new Map();
  async function prepareSandboxLeaseSweep(): Promise<SandboxLeaseSweepPlan> {
    const stopHeartbeat = startSandboxReaperHeartbeat({ phase: "prepare" });
    try {
      const { db, settings, observability, objectStorage } = await services();
      const timing = sandboxDrainTiming(settings);
      const commandContainment = {
        // Browsers and desktops follow the general idle grace: unused for it,
        // they stop holding the box (saved browsers resume on demand).
        // Never under a minute, so a visible live view's 30 s heartbeat
        // always lands inside the window.
        idleInteractionReleaseMs: Math.max(settings.sandboxIdleGraceMs, 60_000),
        idleBrowserCheckpoints: browserCheckpointPrerequisites(settings, objectStorage),
        onIdleInteractionRelease: (
          outcome: Parameters<typeof recordSandboxIdleInteractionRelease>[1],
        ) => recordSandboxIdleInteractionRelease(observability, outcome),
        idleCommandContainmentMs: settings.sandboxIdleCommandContainmentMs,
        deadlineMandatoryCaptureLeadMs: sandboxDeadlineMandatoryCaptureLeadMs(settings),
        onCommandContainment: (outcome: Parameters<typeof recordSandboxCommandContainment>[1]) =>
          recordSandboxCommandContainment(observability, outcome),
        onCommandContainmentError: (error: unknown) => {
          observability.warn("sandbox reaper: retained command containment inspection failed", {
            error: errorMessage(error),
          });
        },
      };
      if (!settings.sandboxOwnershipEnabled) {
        // Turns skip leases when the flag is off, but Computer/Browser attach
        // still acquire them. Leaving drainable rows untouched strands Desktop
        // behind rotation_in_progress forever. Inventory and drain those rows;
        // do not request NEW deadline rotations or meter warm time.
        const drainableInventory = await reapStaleLeaseHoldersGlobal(db, {
          ...commandContainment,
          viewerHolderTtlMs: settings.sandboxViewerHolderTtlMs,
          turnHolderTtlMs: settings.sandboxLeaseTtlMs,
          interactionHolderTtlMs: settings.sandboxInteractionHolderTtlMs,
          idleGraceMs: settings.sandboxIdleGraceMs,
        });
        const drainable = drainableInventory.slice(0, SANDBOX_REAPER_CHILD_DISPATCH_LIMIT);
        return {
          drainable,
          timeoutClass: timing.timeoutClass,
          snapshotTimeoutMs: timing.snapshotTimeoutMs,
          captureTimeoutMs: timing.captureTimeoutMs,
          rotationsRequested: 0,
        };
      }

      // Admit finite-lifetime rotations immediately before inventory. The DB
      // function is bounded and provider-I/O-free; a due zero-holder box becomes
      // draining there and is therefore dispatched in THIS sweep, eliminating
      // the old extra schedule-period availability gap. Failure is isolated: the
      // inventory must still dispatch every row that was already drainable.
      const rotationsRequested = await requestDueSandboxRotationsGlobal(
        db,
        settings.sandboxRotationLeadMs,
        settings.sandboxRotationBatchSize,
      ).catch((error) => {
        observability.warn("sandbox reaper: provider-deadline rotation request failed", {
          error: errorMessage(error),
        });
        return 0;
      });
      recordSandboxDeadlineRotationsRequested(observability, rotationsRequested);

      // Organizations review just held or denied: drain their boxes now so
      // the inventory below dispatches them in this sweep. Bounded, and a
      // failure leaves them to the maintenance pass.
      await drainClosedComputeOrganizationsBounded({ db, settings, observability });

      // Keep the remaining dispatch-critical path to one bounded DB inventory.
      // Billing, reconciliation, provider-orphan cleanup, artifact GC, and gauges
      // run only after every drainable box has its own durable child.
      const drainableInventory = await reapStaleLeaseHoldersGlobal(db, {
        ...commandContainment,
        viewerHolderTtlMs: settings.sandboxViewerHolderTtlMs,
        // Dead-worker turn holders: a live holder is touched every 10s from the
        // moment it is registered (resumeBoxForTurn's holder-liveness loop covers
        // the whole warmup — waitForWarm/establish/display-stack — and the turn
        // heartbeat covers the run), so NO live path is ever silent for more than
        // one tick. The ordinary warm lease TTL is therefore already a generous
        // dead-worker horizon. Canonical holders whose turn is durably closed are
        // removed immediately by the DB function; no path-duration guess belongs
        // in this lifecycle contract.
        turnHolderTtlMs: settings.sandboxLeaseTtlMs,
        interactionHolderTtlMs: settings.sandboxInteractionHolderTtlMs,
        idleGraceMs: settings.sandboxIdleGraceMs,
      });
      const drainable = drainableInventory.slice(0, SANDBOX_REAPER_CHILD_DISPATCH_LIMIT);
      if (drainableInventory.length > drainable.length) {
        observability.info("sandbox reaper: drain inventory continues next sweep", {
          admitted: drainable.length,
          deferred: drainableInventory.length - drainable.length,
        });
      }
      return {
        drainable,
        timeoutClass: timing.timeoutClass,
        snapshotTimeoutMs: timing.snapshotTimeoutMs,
        captureTimeoutMs: timing.captureTimeoutMs,
        rotationsRequested,
      };
    } finally {
      stopHeartbeat();
    }
  }

  /** Inventory for the idle checkpoint sweep. DB only: warm boxes no turn
   * holds, kept warm by viewers, interactions or running background commands,
   * with writes no capture may cover yet and neither a capture attempt nor an
   * idle checkpoint attempt within the snapshot interval.
   * Least recently tried first; the next sweep continues past the batch. */
  async function listIdleSandboxCheckpoints(): Promise<SandboxIdleCheckpointPlan> {
    const stopHeartbeat = startSandboxReaperHeartbeat({ phase: "idle_checkpoint_inventory" });
    try {
      const { db, settings } = await services();
      // The idle capture claims the warm checkpoint budget, not the drain's;
      // freeze the matching activity class with each child.
      const timeoutClass = sandboxDrainTimeoutClass(sandboxArchiveCaptureTimeoutMs(settings));
      if (!settings.sandboxOwnershipEnabled || settings.sandboxSnapshotIntervalMs <= 0) {
        return { targets: [], timeoutClass };
      }
      const rows = await listIdleCheckpointCandidates(db, {
        limit: SANDBOX_IDLE_CHECKPOINT_BATCH,
        intervalMs: settings.sandboxSnapshotIntervalMs,
      });
      return {
        targets: rows.map(({ accountId: _accountId, ...target }) => target),
        timeoutClass,
      };
    } finally {
      stopHeartbeat();
    }
  }

  /** Checkpoint one warm box between turns. Reuses the turn's warm checkpoint
   * path with an idle owner. The claim checks the remaining holders under
   * lock: only interactions for tar, also viewers and active commands for
   * native Modal snapshots. Publish one generation behind the workspace. */
  async function checkpointIdleSandboxLease(
    input: SandboxIdleCheckpointActivityInput,
  ): Promise<SandboxIdleCheckpointActivityResult> {
    const target = input.target;
    const stopHeartbeat = startSandboxReaperHeartbeat({
      phase: "idle_checkpoint",
      workspaceId: target.workspaceId,
      sandboxGroupId: target.sandboxGroupId,
      leaseEpoch: target.leaseEpoch,
      instanceId: target.instanceId,
    });
    try {
      const { db, settings, observability, objectStorage } = await services();
      const fields = {
        sandboxLeaseKey: sandboxLeaseTelemetryKey(target.workspaceId, target.sandboxGroupId),
        leaseEpoch: target.leaseEpoch,
      };
      const skipped = (reason: string): SandboxIdleCheckpointActivityResult => {
        observability.info("sandbox reaper: idle checkpoint skipped", { ...fields, reason });
        return { status: "skipped", reason };
      };
      if (!settings.sandboxOwnershipEnabled || settings.sandboxSnapshotIntervalMs <= 0) {
        return skipped("disabled");
      }
      const lease = await readLease(db, target.workspaceId, target.sandboxGroupId);
      if (
        !lease ||
        lease.liveness !== "warm" ||
        lease.leaseEpoch !== target.leaseEpoch ||
        lease.instanceId !== target.instanceId
      ) {
        return skipped("lease_fenced");
      }
      // A turn's own checkpoints cover a box it holds; a box nothing holds
      // belongs to the idle drain.
      if (lease.turnHolders > 0) return skipped("turn_held");
      if (lease.refcount === 0) return skipped("drain_owned");
      const { accountId } = await rlsContextForWorkspace(db, target.workspaceId);
      // Counted as tried whatever happens next, so a refused or failing box
      // waits a full interval instead of taking a batch slot every sweep.
      const stamped = await recordIdleCheckpointAttempt(db, {
        accountId,
        workspaceId: target.workspaceId,
        sandboxGroupId: target.sandboxGroupId,
        expectedEpoch: target.leaseEpoch,
        expectedInstanceId: target.instanceId,
      });
      if (!stamped) return skipped("lease_fenced");
      if (
        !providerWorkspaceCaptureIsPointInTime(lease.backend, lease.resumeState) &&
        !leaseUsesModalTar(lease.backend, lease.resumeState)
      ) {
        return skipped("capture_policy");
      }
      if (lease.archiveComplete && !leaseMayHaveUntrackedWriters(lease)) return skipped("clean");
      if (lease.archiveCapture) {
        const tookOver = await releaseWorkspaceArchiveCapture(db, {
          accountId,
          workspaceId: target.workspaceId,
          sandboxGroupId: target.sandboxGroupId,
          captureId: lease.archiveCapture.id,
          expectedEpoch: target.leaseEpoch,
          expectedInstanceId: target.instanceId,
          onlyExpiredWarmTakeover: true,
        });
        if (!tookOver) return skipped("capture_in_progress");
        observability.warn("sandbox reaper: released an expired warm capture claim", {
          ...fields,
          captureId: lease.archiveCapture.id,
        });
      }
      let session: unknown;
      try {
        session = await resumeIdleCheckpointSession(settings, lease);
      } catch (error) {
        observability.warn("sandbox reaper: idle checkpoint resume failed", {
          ...fields,
          error: errorMessage(error),
        });
        return skipped("provider_error");
      }
      if (session === null) return skipped("provider_missing");
      const capture = maybePersistWarmWorkspaceSnapshot(
        { db, settings, objectStorage, observability },
        {
          accountId,
          workspaceId: target.workspaceId,
          sandboxGroupId: target.sandboxGroupId,
          idleCheckpoint: true,
        },
        session,
        target.leaseEpoch,
      );
      const persisted = await capture;
      // Return only after the provider capture settled and its exact claim
      // was released, so the activity never outlives its own gate unobserved.
      await capture.settled;
      if (!persisted) return skipped("not_captured");
      observability.info("sandbox reaper: idle checkpoint published", fields);
      return { status: "checkpointed" };
    } finally {
      stopHeartbeat();
    }
  }

  async function drainSandboxLease(
    input: SandboxDrainActivityInput,
  ): Promise<SandboxDrainActivityResult> {
    const stopHeartbeat = startSandboxReaperHeartbeat({
      phase: "drain",
      workspaceId: input.target.workspaceId,
      sandboxGroupId: input.target.sandboxGroupId,
      leaseEpoch: input.target.leaseEpoch,
      instanceId: input.target.instanceId,
    });
    try {
      const { db, settings, observability, objectStorage, bus, wakeSessionWorkflow } =
        await services();
      assertSandboxDrainInputTiming(input);
      const drainSettings =
        settings.sandboxSnapshotTimeoutMs === input.snapshotTimeoutMs
          ? settings
          : { ...settings, sandboxSnapshotTimeoutMs: input.snapshotTimeoutMs };
      const row = input.target;
      const activityAttempt = sandboxDrainActivityAttempt();
      const captureAttempt: SandboxDrainCaptureAttempt = {
        operationId: input.operationId,
        captureId: sandboxDrainCaptureId(input.operationId, activityAttempt),
        attempt: activityAttempt,
        captureTimeoutMs: input.captureTimeoutMs,
      };
      try {
        const skip: SandboxDrainSkip = { reason: null, backend: null };
        const drainedCold = await terminateDrainableBox(
          db,
          drainSettings,
          row,
          observability,
          terminateBox,
          probeDrainableProvider,
          captureAttempt,
          objectStorage,
          bus,
          wakeSessionWorkflow,
          skip,
        );
        if (drainedCold) return { status: "terminated" };
        const reason = skip.reason ?? "lease_changed";
        const backend = skip.backend ?? "unknown";
        observability.info("sandbox reaper: drain skipped", {
          sandboxLeaseKey: sandboxLeaseTelemetryKey(row.workspaceId, row.sandboxGroupId),
          workspaceId: row.workspaceId,
          sandboxGroupId: row.sandboxGroupId,
          leaseEpoch: row.leaseEpoch,
          backend,
          reason,
          ...(skip.blocker ? { blocker: skip.blocker } : {}),
          ...(skip.admissionIds?.length
            ? {
                openRequestCount: skip.admissionIds.length,
                openRequestIds: skip.admissionIds.slice(0, 8).join(","),
              }
            : {}),
        });
        recordSandboxDrainSkipped(observability, { backend, reason });
        return { status: "skipped", reason };
      } catch (error) {
        const lease = await readLease(db, row.workspaceId, row.sandboxGroupId).catch(() => null);
        const details = {
          sandboxLeaseKey: sandboxLeaseTelemetryKey(row.workspaceId, row.sandboxGroupId),
          workspaceId: row.workspaceId,
          sandboxGroupId: row.sandboxGroupId,
          leaseEpoch: row.leaseEpoch,
          backend: lease?.backend ?? "unknown",
          instanceId: lease?.instanceId ?? row.instanceId,
          captureId: lease?.archiveCapture?.id ?? null,
          captureOperationId: lease?.archiveCapture?.operationId ?? input.operationId,
          captureAttempt: lease?.archiveCapture?.attempt ?? activityAttempt,
          timeoutClass: input.timeoutClass,
          error: errorMessage(error),
        };
        if (error instanceof SandboxDrainRecoveryDeferredError) {
          observability.info("sandbox reaper: per-sandbox recovery deferred safely", details);
        } else if (
          error instanceof Error &&
          error.name === "SandboxCheckpointArtifactRegistrationConflictError"
        ) {
          // A takeover's earlier attempt registered the same provider snapshot
          // first and publishes it; this retry then finds the box drained. A
          // conflict that persists still leaves the lease expired-draining,
          // which alerts on its own.
          observability.info(
            "sandbox reaper: drain snapshot already registered by an earlier attempt",
            details,
          );
        } else {
          warnSandboxDrainFailure(observability, error, {
            workspaceId: row.workspaceId,
            sandboxGroupId: row.sandboxGroupId,
            leaseEpoch: row.leaseEpoch,
            backend: details.backend,
          });
        }
        // Turns waiting on the replacement of a box that could not start
        // programs stop with clear copy instead of waiting on saves that keep
        // failing. Only a failed save (or the backoff after one) releases
        // them: a failure after the save (termination, publication) is
        // finished by the next sweep. The box stays draining and fenced; the
        // drain policy is unchanged.
        if (
          isSandboxDrainCaptureFailure(error) ||
          error instanceof SandboxDrainCaptureBackoffError
        ) {
          await releaseSandboxProcessStartReplacementWaiters(db, {
            workspaceId: row.workspaceId,
            sandboxGroupId: row.sandboxGroupId,
            leaseEpoch: row.leaseEpoch,
          }).catch((releaseError) => {
            observability.warn("sandbox reaper: replacement waiters not released", {
              ...details,
              releaseError: errorMessage(releaseError),
            });
          });
        }
        // After a settled snapshot failure, ask Temporal to come back when the
        // backoff ends rather than on its short default schedule. A snapshot
        // still in flight (its claim is held) keeps the short schedule, so a
        // late success is torn down promptly.
        const retryAfterMs =
          error instanceof SandboxDrainCaptureBackoffError
            ? error.retryAfterMs
            : lease && !lease.archiveCapture && lease.leaseEpoch === row.leaseEpoch
              ? sandboxDrainCaptureBackoffRemainingMs(lease, drainSettings)
              : 0;
        if (retryAfterMs > SANDBOX_DRAIN_CAPTURE_MIN_RETRY_HINT_MS) {
          throw ApplicationFailure.create({
            message: errorMessage(error),
            type: error instanceof Error ? error.name : "SandboxDrainFailed",
            ...(error instanceof Error ? { cause: error } : {}),
            nextRetryDelay: retryAfterMs,
          });
        }
        throw error;
      }
    } finally {
      stopHeartbeat();
    }
  }

  async function maintainSandboxLeaseSweep(
    input: SandboxLeaseSweepMaintenanceInput,
  ): Promise<SandboxLeaseSweepMaintenanceResult> {
    const stopHeartbeat = startSandboxReaperHeartbeat({
      phase: "maintain",
      examined: input.examined,
      started: input.started,
    });
    try {
      const service = await services();
      const { db, settings, observability } = service;
      markActivityPhase("parent_updates");
      const parentUpdates = await reconcilePendingParentSystemUpdates(service, 100).catch(
        (error) => {
          observability.warn("system-update outbox reconciliation failed", {
            error: errorMessage(error),
          });
          return { claimed: 0, delivered: 0, failed: 1 };
        },
      );
      markActivityPhase("session_list_snapshots");
      const expiredSessionListSnapshots = await reapExpiredSessionListSnapshots(db, 500).catch(
        (error) => {
          observability.warn("session-list snapshot reconciliation failed", {
            error: errorMessage(error),
          });
          return 0;
        },
      );
      if (expiredSessionListSnapshots > 0) {
        observability.info("expired session-list snapshots reaped", {
          deleted: expiredSessionListSnapshots,
        });
      }
      if (parentUpdates.claimed > 0) {
        observability.info("system-update outbox reconciled", parentUpdates);
      }

      let metered = 0;
      let forceDrained = 0;
      const rotationsRequested = input.rotationsRequested;
      let modalOrphansTerminated = 0;

      // Connected Machine commands are not managed-sandbox lease state. Their
      // immutable launch locators must reconcile even when managed ownership is
      // disabled, otherwise an exact runner exit/loss proof can remain stranded.
      markActivityPhase("connected_commands");
      await reconcileConnectedMachineBackgroundCommands(
        db,
        settings,
        observability,
        service.bus,
        undefined,
        undefined,
        service.wakeSessionWorkflow,
      );
      markActivityPhase("connected_command_output");
      await reconcileConnectedCommandOutputReleases(db, settings, observability, service.bus);

      // Disabling new lease ownership cannot strand a previously dispatched
      // operation. This only attributes a positive receipt; normal draining
      // already runs in both ownership modes.
      markActivityPhase("modal_creates");
      try {
        await reconcileModalProviderCreates(
          db,
          settings,
          observability,
          options.findModalProviderCreateReceipt,
        );
      } catch (error) {
        observability.warn("sandbox reaper: Modal create recovery inventory failed", {
          error: errorMessage(error),
        });
      }

      if (!settings.sandboxOwnershipEnabled) {
        // Inventory remains useful while provider ownership is intentionally
        // disabled, and this scheduled activity is its single projection owner.
        markActivityPhase("gauges");
        await refreshQueueLeaseAndCreditGauges(db, settings, observability);
        return {
          metered,
          forceDrained,
          rotationsRequested,
          modalOrphansTerminated,
        };
      }

      // Warm metering and cost-stop run after current drain children launch.
      // Freshly force-drained billing rows are admission-fenced immediately and
      // receive their own provider child on the next bounded schedule tick.
      markActivityPhase("warm_metering");
      const meterResult = await accrueWarmTick(db, settings, observability);
      metered = meterResult.accrued;
      const forceDrainWorkspaceIds = new Set<string>();
      if (
        settings.sandboxWarmBillingMode === "credits" ||
        settings.sandboxMaxWarmSecondsPerWorkspace > 0
      ) {
        for (const workspaceId of meterResult.workspaceIds) {
          forceDrainWorkspaceIds.add(workspaceId);
        }
      }
      try {
        for (const workspaceId of await listSandboxViewerForceDrainWorkspaceIds(db)) {
          forceDrainWorkspaceIds.add(workspaceId);
        }
      } catch (error) {
        observability.warn("sandbox reaper: viewer force-drain workspace read failed", {
          error: errorMessage(error),
        });
      }
      markActivityPhase("force_drain");
      forceDrained = await forceDrainOverLimitWorkspaces(
        db,
        settings,
        forceDrainWorkspaceIds,
        observability,
      );

      // Boxes kept warm only by open session pages: drain the idle ones and
      // hold each workspace and organization to its viewer-only box limits.
      // Drained boxes get their provider child on a following sweep, as any
      // other drain.
      markActivityPhase("viewer_bounds");
      try {
        const bounds = await boundViewerOnlyWarmBoxes(
          { db, settings, observability },
          meterResult.leases,
          { concurrency: SANDBOX_MAINTENANCE_ITEM_CONCURRENCY },
        );
        forceDrained +=
          bounds.drained.viewer_idle +
          bounds.drained.viewer_workspace_limit +
          bounds.drained.viewer_organization_limit;
      } catch (error) {
        observability.warn("sandbox reaper: viewer-only box bounds failed", {
          error: errorMessage(error),
        });
      }

      // The plan's free-compute bounds over every holder kind: a closed plan,
      // a spent daily box-time budget, or (idleDrainAllHolders) a box no turn
      // holds that nobody used for the idle window, or a box of a young
      // unpaid organization that never started a turn (youngTurnlessBoxSeconds).
      markActivityPhase("compute_bounds");
      try {
        const bounds = await boundComputeBoundedWarmBoxes(
          { db, settings, observability },
          meterResult.leases,
          { concurrency: SANDBOX_MAINTENANCE_ITEM_CONCURRENCY },
        );
        forceDrained +=
          bounds.drained.compute_closed +
          bounds.drained.compute_daily_budget +
          bounds.drained.compute_card_required +
          bounds.drained.compute_idle +
          bounds.drained.compute_turnless;
      } catch (error) {
        observability.warn("sandbox reaper: compute bounds failed", {
          error: errorMessage(error),
        });
      }
      // The unpaid fleet's pressure and box time (fleet limits), recorded for
      // alerting; admission enforces them.
      markActivityPhase("unpaid_fleet");
      try {
        await observeUnpaidSandboxFleet({ db, settings, observability });
      } catch (error) {
        observability.warn("sandbox reaper: unpaid fleet observation failed", {
          error: errorMessage(error),
        });
      }

      // Terminal-owner process reconciliation is ancillary to lease dispatch.
      // Exact provider proof is durably checkpointed before settlement; every
      // ambiguous outcome remains claimed/deferred for another sweep.
      markActivityPhase("retained_processes");
      await reconcileTerminalRetainedProcesses(
        db,
        settings,
        observability,
        probeRetainedProcess,
        options.inspectHistoricalModalSandbox ?? inspectModalSandboxLifecycle,
        service.bus,
        service.wakeSessionWorkflow,
      );

      // A request or PTY left on a Modal box whose lease epoch has ended can
      // never progress once that box is gone; settle it on exact proof.
      markActivityPhase("ended_epoch_blockers");
      await settleEndedEpochBlockers(
        db,
        settings,
        observability,
        options.inspectHistoricalModalSandbox ?? inspectModalSandboxLifecycle,
        endedEpochProbeBackoff,
      );

      markActivityPhase("modal_orphans");
      try {
        modalOrphansTerminated = await sweepModalOrphans(settings, db, observability);
        recordSandboxOrphansTerminated(observability, modalOrphansTerminated);
      } catch (error) {
        recordSandboxOrphanSweepFailure(observability, "modal", error);
        observability.warn("sandbox reaper: Modal orphan sweep failed", {
          error: errorMessage(error),
        });
      }

      markActivityPhase("compute_orphans");
      try {
        recordSandboxOrphansTerminated(
          observability,
          await sweepComputeOrphanSandboxes(settings, db, observability),
        );
      } catch (error) {
        recordSandboxOrphanSweepFailure(observability, "compute", error);
        observability.warn("sandbox reaper: compute orphan sweep failed", {
          error: errorMessage(error),
        });
      }

      // Before the checkpoint GC, so the snapshots of a sandbox forgotten
      // here go in the same pass.
      markActivityPhase("archived_chat_sandboxes");
      await forgetColdSandboxesOfArchivedChats(db, observability).catch((error) => {
        observability.warn("sandbox reaper: archived chats' sandbox sweep failed", {
          error: errorMessage(error),
        });
      });

      markActivityPhase("checkpoint_gc");
      const checkpointGc = await gcSandboxCheckpointArtifacts(db, settings, observability).catch(
        (error) => {
          observability.warn("sandbox reaper: checkpoint artifact GC failed", {
            error: errorMessage(error),
          });
          return { claimed: 0, deleted: 0, failed: 0 };
        },
      );

      // Workspace archive tars nothing references (off unless
      // OPENGENI_SANDBOX_ARCHIVE_RETIREMENT says otherwise). After the
      // archived-chat sweep, so a sandbox forgotten here is seen as such.
      markActivityPhase("archive_retirement");
      const archiveRetirement = await retireSandboxArchives({
        db,
        settings,
        observability,
        objectStorage: service.objectStorage,
      }).catch((error) => {
        observability.warn("sandbox reaper: archive retirement failed", {
          error: errorMessage(error),
        });
        return null;
      });

      markActivityPhase("gauges");
      await refreshQueueLeaseAndCreditGauges(
        db,
        settings,
        observability,
        // The warm leases this sweep already read for metering: the gauges
        // need the same list, so it is not read and held a second time.
        meterResult.leasesRead ? meterResult.leases : undefined,
      );

      if (
        input.examined > 0 ||
        metered > 0 ||
        forceDrained > 0 ||
        modalOrphansTerminated > 0 ||
        rotationsRequested > 0 ||
        checkpointGc.claimed > 0 ||
        (archiveRetirement?.observed.quarantined ?? 0) > 0 ||
        (archiveRetirement?.claimed ?? 0) > 0
      ) {
        observability.info("sandbox reaper dispatched", {
          drainable: input.examined,
          childrenStarted: input.started,
          childrenAlreadyRunning: input.alreadyRunning,
          childrenStartFailed: input.startFailed,
          metered,
          forceDrained,
          modalOrphansTerminated,
          rotationsRequested,
          checkpointArtifactsClaimed: checkpointGc.claimed,
          checkpointArtifactsDeleted: checkpointGc.deleted,
          checkpointArtifactsFailed: checkpointGc.failed,
          archivesQuarantined: archiveRetirement?.observed.quarantined ?? 0,
          archivesClaimed: archiveRetirement?.claimed ?? 0,
          archivesDeleted: archiveRetirement?.deleted ?? 0,
          archivesDeleteFailed: archiveRetirement?.failed ?? 0,
        });
      }

      return {
        metered,
        forceDrained,
        rotationsRequested,
        modalOrphansTerminated,
      };
    } finally {
      stopHeartbeat();
    }
  }

  /** Direct/embedded compatibility harness. Production uses the split Temporal
   * workflow above. The production activity is also the rolling-deploy bridge:
   * its workflow command stays byte-for-byte compatible while this activity
   * starts V2 through the injected client edge. Old workers may still execute
   * the bounded composite during rollout; exact DB claims keep both paths safe. */
  async function reapSandboxLeases(): Promise<ReapSandboxLeasesResult> {
    const service = await services();
    if (service.startSandboxReaperWorkflow) {
      const dispatch = await service.startSandboxReaperWorkflow();
      service.observability.info("sandbox reaper routed to versioned workflow", {
        dispatch,
      });
      return {
        examined: 0,
        terminated: 0,
        skipped: 0,
        metered: 0,
        forceDrained: 0,
        modalOrphansTerminated: 0,
      };
    }

    const plan = await prepareSandboxLeaseSweep();
    const admitted = plan.drainable.slice(0, CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES);
    const outcomes = await Promise.allSettled(
      admitted.map((target) =>
        drainSandboxLease({
          target,
          timeoutClass: plan.timeoutClass,
          snapshotTimeoutMs: plan.snapshotTimeoutMs,
          captureTimeoutMs: plan.captureTimeoutMs,
          operationId: randomUUID(),
        }),
      ),
    );
    // The embedded path has no idle checkpoint sweep workflow; run the same
    // inventory and per-box activity. Captures run detached so a provider
    // snapshot never holds up this sweep's drains; a box whose capture is
    // still running is not started twice. Failure defers to the next sweep.
    try {
      const { targets, timeoutClass } = await listIdleSandboxCheckpoints();
      for (const target of targets) {
        const key = sandboxIdleCheckpointWorkflowId(target);
        if (embeddedIdleCheckpoints.has(key)) continue;
        embeddedIdleCheckpoints.add(key);
        void checkpointIdleSandboxLease({ target, timeoutClass })
          .catch((error: unknown) => {
            service.observability.warn("sandbox reaper: idle checkpoint failed", {
              sandboxLeaseKey: sandboxLeaseTelemetryKey(target.workspaceId, target.sandboxGroupId),
              error: errorMessage(error),
            });
          })
          .finally(() => embeddedIdleCheckpoints.delete(key));
      }
    } catch (error) {
      service.observability.warn("sandbox reaper: idle checkpoint inventory failed", {
        error: errorMessage(error),
      });
    }
    const terminated = outcomes.filter(
      (outcome) => outcome.status === "fulfilled" && outcome.value.status === "terminated",
    ).length;
    const skipped = outcomes.length - terminated;
    const maintenance = await maintainSandboxLeaseSweep({
      examined: admitted.length,
      started: admitted.length,
      alreadyRunning: 0,
      startFailed: 0,
      rotationsRequested: plan.rotationsRequested,
    });
    return {
      examined: admitted.length,
      terminated,
      skipped,
      metered: maintenance.metered,
      forceDrained: maintenance.forceDrained,
      modalOrphansTerminated: maintenance.modalOrphansTerminated,
    };
  }

  return {
    prepareSandboxLeaseSweep,
    drainSandboxLease,
    listIdleSandboxCheckpoints,
    checkpointIdleSandboxLease,
    maintainSandboxLeaseSweep,
    reapSandboxLeases,
  };
}
