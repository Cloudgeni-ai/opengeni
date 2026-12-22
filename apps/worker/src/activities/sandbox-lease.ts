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
import { warnDrainSnapshotFailure } from "../sandbox-snapshot-diagnostics";
import { maybePersistWarmWorkspaceSnapshot } from "../sandbox-resume";
import { publishDurableSessionEvents } from "../session-event-fanout";
import {
  warnRetainedProcessProofFailure,
  warnRetainedProcessObservationFailure,
  warnRetainedProcessSettlementFailure,
  warnSandboxDrainFailure,
} from "../retained-process-diagnostics";
import { retainedProcessDeadlineRetryMs } from "../retained-process-retry";

import { createHash, randomUUID } from "node:crypto";
import { requestRetainedProcessDeadlineCancellation } from "@opengeni/db/retained-provider-commands";
import type { ProviderCommandPersistence, ProviderCommandSession } from "@opengeni/runtime";
import {
  isProviderCommandObservationUnavailableError,
  isTurnShellMarkerPath,
  processGroupStopCommand,
  PROCESS_GROUP_STOP_EXIT,
} from "@opengeni/runtime";
import { ApplicationFailure, Context } from "@temporalio/activity";
import { OpLostReason, OpState, type OpStatus } from "@opengeni/agent-proto";
import {
  accrueWarmSeconds,
  retainedProviderCommandPersistence,
  adoptLegacyModalCheckpointArtifact,
  confirmDrainCold,
  markWarmLeaseInstanceLost,
  retiredSandboxBoxMayStillRunWriters,
  appendSessionEventToSandboxGroup,
  bindRetainedProcessProviderIdentity,
  claimWorkspaceArchiveCapture,
  computeSandboxNamed,
  endComputeGroupOfArchivedChats,
  forgetColdSandboxOfArchivedChats,
  listColdSandboxesOfArchivedChats,
  computeSandboxOfEnrollment,
  leaseMayHaveUntrackedWriters,
  leaseUsesModalTar,
  releaseWorkspaceArchiveCapture,
  revokeSandboxEnrollment,
  listStaleComputeSandboxEnrollments,
  revokeStaleComputeSandboxEnrollment,
  listIdleCheckpointCandidates,
  recordIdleCheckpointAttempt,
  claimSandboxCheckpointArtifactsForGc,
  claimTerminalRetainedProcesses,
  getEnrollment,
  countActiveRetainedProcessesByOwnerState,
  countSandboxCheckpointArtifactsByState,
  countExpiredDrainingSandboxLeases,
  countQueuedTurns,
  countSandboxLeasesByLiveness,
  deferRetainedProcessReconciliation,
  forceDrainOverLimitViewerOnlyBoxes,
  listCreditBalancesByAccount,
  checkCreditLedgerAccountTotals,
  checkSessionTurnCreditTotals,
  summarizeAutomationInventory,
  summarizeTurnHolds,
  countActiveUsers,
  readCreditGrantTotals,
  readManagedAuthNewSignupsSwitch,
  readVerifiedSignupTrialSwitch,
  listLegacyModalCheckpointSlots,
  listLiveModalSandboxLeaseAttributions,
  listPendingModalProviderCreates,
  claimModalProviderCreateRecovery,
  modalProviderCreateOutlivedProvider,
  settleExpiredModalProviderCreate,
  recordRecoveredModalProviderCreate,
  markWarmBillingStopCutoff,
  listMeterableWarmLeases,
  listAsleepMeteredWarmLeaseGroups,
  countInteractionOnlyWarmLeasesByIdle,
  listSandboxViewerForceDrainWorkspaceIds,
  markSandboxCheckpointArtifactDeletePending,
  persistDrainSnapshot,
  pruneDeletedSandboxCheckpointArtifacts,
  registerSandboxCheckpointArtifact,
  recordRetainedProcessReconciliationProof,
  replaceWorkspaceArchiveCaptureAfterProof,
  listEndedEpochWorkspaceBlockers,
  listEndedEpochSandboxSetupUncertainties,
  reconcileCompletedSandboxSetup,
  readLease,
  releaseSandboxProcessStartReplacementWaiters,
  settleEndedEpochWorkspaceBlockers,
  readWorkspaceArchiveCapturePreflight,
  reapExpiredSessionListSnapshots,
  reapStaleLeaseHoldersGlobal,
  requestDueSandboxRotationsGlobal,
  readSandboxRotationBacklog,
  readSandboxCheckpointStaleness,
  readRecentSandboxRecoveryObservations,
  workspaceArchiveCaptureDeadlineElapsed,
  retainedProcessReconciliationProof,
  retainedProcessSettlementIdentity,
  recoverManagedSessionBackgroundCommand,
  settleCollectedConnectedMachineBackgroundCommand,
  settleSandboxCheckpointArtifactGc,
  rlsContextForWorkspace,
  settleRetainedProcess,
  settleBrowserDownloadSaveFromImport,
  signalBackgroundCommandWakes,
  type MeterableWarmLease,
  type ReapDrainable,
  type RetainedProcessProviderProof,
  type SandboxRetainedProcess,
  type LeaseSnapshot,
} from "@opengeni/db";
import {
  CONNECTED_COMMAND_CLAIM_TTL_MS,
  claimConnectedCommandOutputReleases,
  claimConnectedMachineSessionBackgroundCommands,
  connectedCommandStopMayWake,
  deferConnectedMachineBackgroundCommandReconciliation,
  connectedCommandReconciliationRetryMs,
  getStoppingManagedCommandProcessGroupMarker,
  readWorkspaceTransferCommandOutput,
  recordConnectedCommandOutputConsumption,
  settleConnectedCommandOutputReleaseClaim,
  settleConnectedCommandOutputRetry,
  type ConnectedCommandOutputExpiry,
  type ConnectedMachineBackgroundCommandClaim,
  type ConnectedMachineBackgroundCommandProof,
} from "@opengeni/db/session-background-commands";
import {
  SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS,
  sandboxArchiveCaptureTimeoutMs,
  effectiveSandboxDrainProviderSnapshotTimeoutMs,
  sandboxDeadlineMandatoryCaptureLeadMs,
  sandboxProviderMaxRemainingLifetimeMs,
  sandboxWarmRateMicrosPerSecond,
  RETIRED_OPENSANDBOX_MAX_TTL_SECONDS,
  type Settings,
} from "@opengeni/config";
import { isRetiredSandboxBackend } from "@opengeni/contracts";
import { appendSessionCommandOutput } from "@opengeni/db/session-command-output";
import { captureConnectedCommandOutput } from "../sandbox-routing";
import { sandboxLeaseTelemetryKey } from "@opengeni/observability";
import {
  backgroundCommandWakeSender,
  agentConnectionCurrent,
  connectedRunnerReleaseMode,
  type ConnectedRunnerReleaseMode,
  releaseStoredConnectedCommandOutput,
} from "@opengeni/core";
import {
  // Normal drain teardown builds the client and resumes the envelope directly:
  // a live box gets its /workspace persisted before termination, while a gone
  // box is typed as provider loss. Stale capture reconciliation separately uses
  // establishSandboxSessionFromEnvelope in strict resume-only mode so it can
  // reuse the runtime's provider-ready proof without ever cold-restoring.
  captureWorkspaceArchiveForStorage,
  disposeWorkspaceArchive,
  probeRemoteWorkspaceSize,
  WORKSPACE_SIZE_PROBE_TIMEOUT_SECONDS,
  findRebuildableWorkspacePaths,
  workspaceCaptureStillRunning,
  workspaceSizeFromArchiveDescriptor,
  type VerifiedWorkspaceArchivePayload,
  type StoredWorkspaceArchive,
  type VerifiedHostWorkspaceArchive,
  cancelSelfhostedOp,
  assertConsistentSandboxProviderIdentity,
  createSandboxClientForBackend,
  deleteModalCheckpointSnapshot,
  ModalCheckpointBindingFencedError,
  deserializeSandboxSessionStateEnvelope,
  establishSandboxSessionFromEnvelope,
  inspectModalSandboxLifecycle,
  isExecSessionLostBanner,
  isProviderSandboxNotFoundError,
  isProviderSandboxGoneDuringRoutedOperation,
  NatsControlRpc,
  NatsOpStreamTransport,
  OpStreamExecClient,
  replayConnectedCommandOutput,
  connectedCommandExitProof,
  connectedCommandFailureReason,
  connectedCommandReplayDeadline,
  defaultSelfhostedRetryClock,
  stripExecBanner,
  parseExecBannerExitCode,
  prepareProviderForTeardownAfterCapture,
  providerWorkspaceCapturePolicy,
  providerWorkspaceCaptureIsPointInTime,
  providerDrainCaptureIsPointInTime,
  resolveModalCheckpointProviderBindingForLiveSandbox,
  resolveModalCheckpointProviderBinding,
  findModalProviderCreateReceipt,
  resolveModalCheckpointProviderBindingForSession,
  querySelfhostedOp,
  resumeExactSandboxSession,
  sandboxBackendForSdkBackendId,
  sandboxProviderInstanceIdFromEnvelope,
  sandboxCommandExitCode,
  sandboxCommandStillRunning,
  isRetiredSandboxBackendError,
  SelfhostedControlError,
  subjectFor,
  SUPERVISED_STOP_KILL_AFTER_SECONDS,
  modalAppHasRunningSandboxes,
  sweepModalOrphanSandboxes,
  ComputeControlClient,
  wakeComputeSandboxOnNoResponders,
  isOpTombstone,
  isAgentNotAnswered,
  withoutWaking,
  createComputeOrphanSweepProgress,
  reconcileStaleComputeEnrollments,
  sweepComputeOrphans,
  terminateManagedSandboxSession,
  terminateModalSandboxById,
  verifySandboxExecReadiness,
  parseWorkspaceTransferReceipts,
  workspaceTransferDirectory,
  workspaceTransferRemoveScript,
  workspaceTransferSettleScript,
  type WorkspaceTransferReceipt,
  type DockerHostWorkspaceRelease,
  type ModalOrphanSweepTermination,
  type ModalCheckpointProviderBinding,
  type ProviderWorkspaceCapturePolicy,
  type WorkspaceArchiveDescriptor,
  type ControlRpc,
  type NatsRequestConnection,
} from "@opengeni/runtime/sandbox";
import {
  SANDBOX_REAPER_ACTIVITY_HEARTBEAT_INTERVAL_MS,
  SANDBOX_REAPER_CHILD_DISPATCH_LIMIT,
  type SandboxDrainActivityInput,
  type SandboxLeaseSweepMaintenanceInput,
  sandboxDrainCaptureRetryDelayMs,
  sandboxDrainTimeoutClass,
  sandboxIdleCheckpointWorkflowId,
  type SandboxIdleCheckpointActivityInput,
  type SandboxIdleCheckpointPlan,
} from "../sandbox-reaper-contract";
import { CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES } from "../concurrency";
import { markActivityPhase } from "../activity-memory-telemetry";
import { browserCheckpointPrerequisites } from "./browser-deadline-checkpoint";
import { assertSandboxDrainInputTiming, sandboxDrainTiming } from "../sandbox-reaper-timeout";
import type { ControlActivityServices as ActivityServices } from "./types";
import { boundViewerOnlyWarmBoxes } from "./sandbox-viewer-only-bounds";
import {
  boundComputeBoundedWarmBoxes,
  drainClosedComputeOrganizations,
  observeUnpaidSandboxFleet,
} from "./sandbox-compute-bounds";
import { reconcilePendingParentSystemUpdates } from "./parent-wake";
import {
  recordActiveUserGauges,
  recordCreditBalanceGauges,
  recordCreditLedgerTotalsCheck,
  recordSessionTurnCreditTotalsCheck,
  sampleAccountIds,
  recordCreditGrantGauges,
  recordCreditMicros,
  recordExpiredDrainingSandboxLeaseGauges,
  recordModalProviderCreateRecovery,
  recordSandboxDrainCaptureFailure,
  recordSandboxDrainCaptureFallback,
  recordSandboxDrainSkipped,
  type SandboxDrainSkipReason,
  recordSandboxWorkspaceSnapshotSize,
  recordRetainedProcessInventoryGauges,
  recordRetainedProcessReconciliation,
  recordSandboxCheckpointArtifactGauges,
  recordSandboxCheckpointArtifactOutcome,
  recordSandboxDeadlineRotationsRequested,
  recordSandboxInventoryProjectionFailure,
  recordSandboxInventoryProjectionSuccess,
  type RetainedProcessReconciliationOutcome,
  type SandboxInventoryProjectionDomain,
  recordSandboxLeaseGauges,
  recordModalSandboxInventoryGauges,
  recordInteractionOnlyLeaseGauges,
  recordSandboxOrphansTerminated,
  recordSandboxOrphanSweepFailure,
  recordSandboxCommandContainment,
  recordSandboxIdleInteractionRelease,
  recordSandboxProviderMissingBeforeCapture,
  recordSandboxProviderGoneAfterSave,
  recordSandboxDockerWorkspaceRelease,
  recordSandboxRecoveryObservationGauges,
  recordSandboxRotationBacklogGauges,
  recordSandboxCheckpointStalenessGauges,
  recordQueuedTurnHoldGauges,
  recordAutomationInventoryGauges,
  recordCapacityWaitingTurnGauges,
  recordTurnsQueuedGauge,
  recordVerifiedSignupTrialDeploymentFlagGauge,
  recordManagedAuthNewSignupsSwitchGauge,
  recordVerifiedSignupTrialSwitchGauge,
  runtimeMetricsHooksForObservability,
} from "../observability-metrics";
import type { ObjectStorage } from "@opengeni/storage";
import {
  createWorkspaceArchiveTransferTally,
  persistWorkspaceArchiveCandidate,
  reportWorkspaceCaptureTransfer,
  startModalTarReader,
  putVersion1TarArchiveOrInline,
  workspaceArchiveSourceReadBytes,
} from "../sandbox-archive-storage";
import { retireSandboxArchives } from "../sandbox-archive-retirement";
import { errorMessage } from "@opengeni/contracts/values";

export { sandboxLeaseTelemetryKey } from "@opengeni/observability";

export type ReapSandboxLeasesResult = {
  /** Stale viewer holders + warming-death rows the sweep touched is folded into
   *  the DB pass; here we report the terminate outcomes. */
  examined: number;
  /** Boxes whose provider terminate fired AND whose lease went cold. */
  terminated: number;
  /** Drainable rows skipped because the CAS no longer held (re-armed / newer
   *  epoch / already drained by a concurrent sweep) — provider stop() did NOT
   *  fire. */
  skipped: number;
  /** Warm viewer-only leases that accrued warm-seconds this tick (P2.1). */
  metered: number;
  /** Holderless boxes accelerated to draining by the optional warm cap. */
  forceDrained: number;
  /** Provider-side Modal orphan sandboxes terminated by the defensive sweep. */
  modalOrphansTerminated: number;
};

type CreateSandboxClientForBackendFn = typeof createSandboxClientForBackend;

type DrainSandboxClient = {
  backendId: string;
  resume?: (state: unknown) => Promise<unknown>;
  deserializeSessionState?: (state: Record<string, unknown>) => Promise<unknown>;
  delete?: (state: unknown) => Promise<void>;
  attachWorkspaceForDrain?: (
    state: unknown,
    assertCurrentCapture: () => Promise<{ archivePublished: boolean }>,
  ) => Promise<PersistableSession & { stopForCapture?: () => Promise<void> }>;
};

/**
 * The CAS-write the terminate seam calls to PERSIST the captured /workspace
 * archive onto the lease under the epoch fence, BEFORE the box is terminated
 * (sandbox-file-persistence). The caller (`terminateDrainableBox`) closes over
 * db/accountId/row and delegates to persistDrainSnapshot. Returns:
 * `wrote:false` means the CAS missed (re-armed / newer epoch / vanished). The
 * box is wanted again, so the seam MUST NOT terminate it. Provider-native
 * deletion is owned independently by artifact-ledger GC.
 *
 * Pass null for archiveBase64 to CAS-check WITHOUT writing (re-arm guard for
 * backends with no persistWorkspace — ensures a re-arm during the snapshot window
 * aborts the terminate before client.delete()).
 */
export type PersistArchiveFn = (
  archiveBase64: string | VerifiedHostWorkspaceArchive | StoredWorkspaceArchive | null,
  archiveMetadata?: WorkspaceArchiveDescriptor,
  providerSession?: unknown,
  providerBinding?: Awaited<
    ReturnType<typeof resolveModalCheckpointProviderBindingForSession>
  > | null,
) => Promise<{
  wrote: boolean;
  archiveRevision?: string | null;
}>;

/** An earlier drain attempt already stamped the durable warm-billing stop
 * cutoff (immediately before its provider stop request). */
function leaseHasWarmBillingStopCutoff(lease: { resumeState?: unknown }): boolean {
  const billing = (lease.resumeState as { opengeniWarmBilling?: { stopChargeAt?: unknown } } | null)
    ?.opengeniWarmBilling;
  const cutoff = billing?.stopChargeAt;
  return typeof cutoff === "string" && Number.isFinite(Date.parse(cutoff));
}

export type ProviderTerminationOutcome = {
  /** false means an epoch/refcount CAS proved the box was re-armed, so it was
   *  deliberately left running and the cold commit must not execute. */
  terminated: boolean;
  /** True only when a definitive provider NotFound proved the cloud box had
   *  already vanished before this drain could capture its workspace. */
  providerMissingBeforeCapture: boolean;
  /** A definitive provider NotFound proved the box was already gone before
   *  this drain stopped it, after its workspace was published (or discarded)
   *  by an earlier attempt. Not a workspace loss. Nothing is stopped and no
   *  new stop cutoff is stamped: an earlier attempt's cutoff still bounds the
   *  final charge, and without one nothing after the last meter tick is charged. */
  providerGoneBeforeStop?: boolean;
  /** The drain stopped the box itself after its snapshots kept failing, so
   *  the box's changes since its last save are lost (reported, with
   *  `providerMissingBeforeCapture`, as a loss before capture). */
  captureAbandoned?: boolean;
};

/** `discard`: the group ended (a compute sandbox whose chat or workspace was
 * deleted), so the box is deleted under the same capture fence without
 * capturing a workspace nothing will restore. */
export type DrainCaptureDisposition = "capture_required" | "archive_published" | "discard";

/** The provider-terminate seam. Production wires the real resume-by-id ->
 *  persistWorkspace -> persist-onto-lease (epoch-fenced) -> snapshot-GC ->
 *  provider stop() (`terminateProviderBox`); a unit test injects a spy so the
 *  drain/CAS logic is exercised against a real DB without a live provider box.
 *  Test seams may return the legacy boolean shorthand. Production returns the
 *  typed outcome so the cold commit can distinguish a clean stop from definitive
 *  provider disappearance before capture. */
export type TerminateBoxFn = (
  settings: ActivityServices["settings"],
  lease: NonNullable<Awaited<ReturnType<typeof readLease>>>,
  observability: ActivityServices["observability"],
  persistArchive: PersistArchiveFn,
  providerCaptureRequestId?: string,
  captureDisposition?: DrainCaptureDisposition,
  capturePolicy?: ProviderWorkspaceCapturePolicy | null,
  diskBackedArchives?: boolean,
  releaseFailedCapture?: () => Promise<void>,
  workspaceId?: string,
  beforeProviderStop?: () => Promise<void>,
  beforeWorkspaceCapture?: () => Promise<{ archivePublished: boolean }>,
  drainFallback?: SandboxDrainCaptureFallback | null,
  beginTarRead?: (session: unknown) => ReturnType<typeof startModalTarReader>,
) => Promise<boolean | ProviderTerminationOutcome>;

export type SweepModalOrphansFn = (
  settings: ActivityServices["settings"],
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
) => Promise<number>;

/** Returns how many compute sandboxes it deleted. */
export type SweepComputeOrphansFn = SweepModalOrphansFn;

export type SandboxLeaseActivityOptions = {
  /** Override the provider terminate (tests spy this; defaults to the real
   *  resume-by-id + provider stop()). */
  terminateBox?: TerminateBoxFn;
  /** Override the provider-side Modal orphan sweep (tests spy this; defaults to
   *  Modal list+tag comparison when Modal is configured). */
  sweepModalOrphans?: SweepModalOrphansFn;
  /** Override the compute orphan sweep (defaults to the control service's inventory
   *  against Opengeni's records when compute is configured). */
  sweepComputeOrphans?: SweepComputeOrphansFn;
  /** Only provider discovery is injected; durable recovery remains real. */
  findModalProviderCreateReceipt?: typeof findModalProviderCreateReceipt;
  /** Override only the read-only provider process probe. The canonical DB
   * settlement remains real in tests and production. */
  probeRetainedProcess?: RetainedProcessProbeFn;
  /** Observe a historical Modal box after its lease row has advanced to a
   * successor identity. Lifecycle-only; a live box remains ambiguous. */
  inspectHistoricalModalSandbox?: HistoricalModalSandboxLifecycleProbeFn;
  /** Override the read-only exact-instance readiness probe used before the
   * reaper settles blockers for a provider that has definitively vanished. */
  probeDrainableProvider?: DrainableProviderProbeFn;
  /** Override only the resume-by-id of the box an idle checkpoint captures.
   * Returns the live session, or null when the provider no longer has it. The
   * capture claim, publication and release remain real. */
  resumeIdleCheckpointSession?: ResumeIdleCheckpointSessionFn;
  /** Override only the provider client factory of the default drain. The
   * claim, capture, publication and teardown ordering remain real. */
  createClientForBackend?: CreateSandboxClientForBackendFn;
};

export type ResumeIdleCheckpointSessionFn = (
  settings: ActivityServices["settings"],
  lease: LeaseSnapshot,
) => Promise<unknown | null>;

export type RetainedProcessProbeResult =
  | { status: "proved"; proof: RetainedProcessProviderProof }
  | {
      status: "binding";
      providerBindingKey: string;
      providerBinding: ModalCheckpointProviderBinding;
    }
  | {
      status: "deferred";
      reason:
        | "identity_mismatch"
        | "resume_state_missing"
        | "backend_unsupported"
        | "provider_running"
        | "provider_unknown"
        | "provider_timeout"
        | "provider_error"
        | "provider_binding_missing"
        | "provider_binding_mismatch"
        | "process_observation_unavailable";
      /** A running command whose last read still returned a large backlog. */
      outputBacklog?: boolean;
      /** Private diagnostic input only; never persisted or used as exit proof. */
      failure?: {
        stage: "binding" | "client" | "deserialize" | "resume" | "observation";
        error: unknown;
      };
    };

export type RetainedProcessProbeFn = (
  settings: ActivityServices["settings"],
  lease: LeaseSnapshot,
  process: SandboxRetainedProcess,
  mode?: "observe" | "cancel",
  captureOutput?: (
    result: unknown,
    chunkId: string,
    stream?: "stdout" | "stderr",
    streamFidelity?: "separate" | "merged",
  ) => Promise<void>,
  providerPersistence?: ProviderCommandPersistence,
  drainBudget?: RetainedProcessDrainBudget,
  /** Persisted turn shell marker of an unsupervised stopping command. */
  processGroupMarker?: string | null,
  /** Settles the finished jobs that a `workspace_transfer` process's box
   * still holds, once that process's end is proved on a live box. */
  settleWorkspaceTransfers?: WorkspaceTransferSettler,
) => Promise<RetainedProcessProbeResult>;

/** Finishes what each finished transfer job's receipt reports (a browser
 * download saved into the workspace), and returns the operation ids whose
 * job directory may now be removed from the box. */
export type WorkspaceTransferSettler = (receipts: WorkspaceTransferReceipt[]) => Promise<string[]>;

/** Shared wall-clock bound on output draining within one reconciliation sweep. */
export type RetainedProcessDrainBudget = { until: number };

export type HistoricalModalSandboxLifecycleProbeFn = typeof inspectModalSandboxLifecycle;

export type DrainableProviderProbeFn = (
  settings: ActivityServices["settings"],
  lease: LeaseSnapshot,
) => Promise<"ready" | "missing">;

export const RETAINED_PROCESS_RECONCILIATION_LIMIT = 20;
export const RETAINED_PROCESS_RECONCILIATION_CLAIM_TTL_MS = 5 * 60_000;
export const RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS = 5_000;
/** After a supervised stop, the probe waits this long for the exit, so the
 * stop usually settles in the same reaper pass: the supervisor's KILL
 * escalation plus a margin. */
export const RETAINED_PROCESS_STOP_SETTLE_WAIT_MS =
  SUPERVISED_STOP_KILL_AFTER_SECONDS * 1_000 + 2_000;
/** TERM grace before KILL when the reconciler stops an unsupervised command's
 * process group: the same as a supervised stop. The reconciler runs outside
 * the in-turn control budget, which keeps its own grace short. */
export const RETAINED_PROCESS_GROUP_TERM_GRACE_MS = SUPERVISED_STOP_KILL_AFTER_SECONDS * 1_000;
/** Room for that grace, the KILL polls and the exec round trip. */
const RETAINED_PROCESS_GROUP_STOP_YIELD_MS = RETAINED_PROCESS_GROUP_TERM_GRACE_MS + 3_000;
/** Bounds on reading a command's output backlog: per claim, and across one
 * reconciliation sweep so the reaper activity stays well inside its timeout.
 * Each read returns up to one provider page per stream. */
export const RETAINED_PROCESS_OUTPUT_DRAIN_MAX_READS = 8;
export const RETAINED_PROCESS_OUTPUT_DRAIN_BUDGET_MS = 10_000;
export const RETAINED_PROCESS_OUTPUT_DRAIN_SWEEP_BUDGET_MS = 60_000;
/** A live process whose read returned at least this much output left a backlog
 * behind it. A server or watcher that only trickles output stays on ordinary
 * backoff; a process the provider reports exited is always read to EOF. */
export const RETAINED_PROCESS_OUTPUT_BACKLOG_BYTES = 256 * 1024;
export const RETAINED_PROCESS_BINDING_QUARANTINE_AFTER_ATTEMPTS = 5;
export const RETAINED_PROCESS_BINDING_QUARANTINE_RETRY_MS = 24 * 60 * 60_000;
export const CONNECTED_COMMAND_RECONCILIATION_LIMIT = 20;
export const CONNECTED_COMMAND_RECONCILIATION_CLAIM_TTL_MS = CONNECTED_COMMAND_CLAIM_TTL_MS;
/** How long after a stop was requested the reconciler may wake the compute
 * sandbox to deliver it. A sandbox whose agent works answers the first waking
 * delivery, or one of the few retries a wake refused for a full host or a
 * move gets. Past this window the stop is sent as a no-wake request, even
 * while the sandbox has a holder (a held sandbox may nap): a running
 * sandbox's agent receives it, and a sleeping one is answered at once without
 * waking anything, so a stop whose agent is gone or hung never keeps its
 * sandbox awake on a timer. When its host reports the sandbox awake again,
 * its pending stops become due, so the next pass delivers them while it runs.
 * The command meanwhile stays stopping; while its sandbox sleeps it does not
 * run. A Connected Machine never sleeps, and a no-wake request simply reaches
 * its agent. */
export const CONNECTED_COMMAND_STOP_WAKE_WINDOW_MS = 15 * 60_000;

/** Whether delivering this claimed stop may wake its sandbox: only within
 * {@link CONNECTED_COMMAND_STOP_WAKE_WINDOW_MS} of the stop's request, aged by
 * the database's clock. When that cannot be read, the delivery does not wake
 * (counted as `stop_wake_unreadable`); a later pass reads again. */
async function connectedStopMayWake(
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
  claim: ConnectedMachineBackgroundCommandClaim,
): Promise<boolean> {
  try {
    return await connectedCommandStopMayWake(db, claim, CONNECTED_COMMAND_STOP_WAKE_WINDOW_MS);
  } catch {
    recordConnectedCommandReconciliation(observability, "stop_wake_unreadable");
    return false;
  }
}

const drainCaptureFailures = new WeakSet<object>();

/** Record that this drain failed because the box's workspace could not be saved. */
function markSandboxDrainCaptureFailure(error: unknown): void {
  if (typeof error === "object" && error !== null) drainCaptureFailures.add(error);
}

/**
 * Whether a drain failed because the box's workspace could not be saved (the
 * provider capture rejected or timed out), as opposed to a failure after a
 * save, such as termination or publication.
 */
export function isSandboxDrainCaptureFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && drainCaptureFailures.has(error);
}

export class SandboxProviderCaptureTimeoutError extends Error {
  readonly name = "SandboxProviderCaptureTimeoutError";

  constructor(
    public readonly sandboxGroupId: string,
    public readonly backend: string,
    public readonly timeoutMs: number,
    public readonly leaseEpoch: number,
    public readonly instanceId: string,
  ) {
    super(
      `sandbox ${sandboxGroupId} epoch ${leaseEpoch} ${backend} instance ${instanceId} ` +
        `workspace capture exceeded ${timeoutMs}ms; ` +
        "the exact durable claim remains fenced while its provider response settles",
    );
  }
}

export async function awaitProviderCaptureWithLatePublication<T>(input: {
  capture: Promise<T>;
  timeoutMs: number;
  timeoutError: SandboxProviderCaptureTimeoutError;
  publishLate: (value: T) => Promise<void>;
  observeLateFailure: (error: unknown) => void;
  observeLatePublicationFailure: (error: unknown) => void;
  /** Called once the detached late path has fully settled (after publication
   * or failure handling), never on the in-budget path. */
  onLateSettled?: () => void | Promise<void>;
}): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutError = input.timeoutError;
  try {
    return await Promise.race([
      input.capture,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(timeoutError), input.timeoutMs);
      }),
    ]);
  } catch (error) {
    if (error !== timeoutError) throw error;
    // Promise cancellation is not a generic SandboxSession contract. Keep the
    // exact failed activity's result path alive in-process, but permit only the
    // durable archive publication: never provider teardown or a cold commit from
    // an activity Temporal has already rejected. A replaced claim fences this
    // callback; Modal candidates then flow to artifact-ledger GC.
    const settled = async () => {
      try {
        await input.onLateSettled?.();
      } catch {
        // Settlement bookkeeping cannot surface as an unhandled rejection.
      }
    };
    void input.capture
      .then(input.publishLate, input.observeLateFailure)
      .catch(input.observeLatePublicationFailure)
      .then(settled, settled);
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function startSandboxReaperHeartbeat(details: Record<string, string | number | null>): () => void {
  let context: Context;
  try {
    context = Context.current();
  } catch {
    // Direct unit/embedded harnesses intentionally run without Temporal.
    return () => undefined;
  }
  const heartbeat = (): void => {
    try {
      context.heartbeat({ ...details, heartbeatAt: new Date().toISOString() });
    } catch {
      // Heartbeat can synchronously surface Temporal cancellation. This timer
      // must never turn that into an uncaught process-level exception while an
      // already-issued provider capture/teardown is settling under its durable
      // DB claim. The activity result/cancellation boundary remains Temporal's;
      // claim recovery remains the database's.
    }
  };
  heartbeat();
  const timer = setInterval(heartbeat, SANDBOX_REAPER_ACTIVITY_HEARTBEAT_INTERVAL_MS);
  if ("unref" in timer && typeof timer.unref === "function") timer.unref();
  return () => clearInterval(timer);
}

export type SandboxLeaseSweepPlan = {
  drainable: ReapDrainable[];
  timeoutClass: SandboxDrainActivityInput["timeoutClass"];
  snapshotTimeoutMs: number;
  captureTimeoutMs: number;
  /** Deadline rotations admitted immediately before inventory, so zero-holder
   * boxes enter the same sweep instead of paying another schedule period. */
  rotationsRequested: number;
};

export type SandboxIdleCheckpointActivityResult = {
  status: "checkpointed" | "skipped";
  reason?: string;
};

/** Children per sweep; the next sweep continues with the least recently tried
 * boxes (each box is tried at most once per snapshot interval). Half the
 * lifecycle worker's activity slots, so a burst of captures never queues the
 * drains that stop idle boxes behind it. */
const SANDBOX_IDLE_CHECKPOINT_BATCH = Math.max(
  1,
  Math.floor(CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES / 2),
);

export type SandboxLeaseSweepMaintenanceResult = {
  metered: number;
  forceDrained: number;
  rotationsRequested: number;
  modalOrphansTerminated: number;
};

export type SandboxDrainActivityResult =
  | { status: "terminated" }
  | { status: "skipped"; reason?: SandboxDrainSkipReason };

/** Why `terminateDrainableBox` returned false, filled in before each return. */
type SandboxDrainSkip = {
  reason: SandboxDrainSkipReason | null;
  backend: string | null;
  /** Diagnostic only: what an open-request wait is waiting for. */
  blocker?: "supervised_command" | "open_request" | "retired_backend_box";
  admissionIds?: string[];
};

type SandboxDrainCaptureAttempt = {
  operationId: string;
  captureId: string;
  attempt: number;
  /** Durable child input, frozen when the workflow was created. Never
   * re-derive this from a later deployment's config/formula. */
  captureTimeoutMs: number;
};

class SandboxDrainRecoveryDeferredError extends Error {
  readonly name: string = "SandboxDrainRecoveryDeferredError";
}

/** A full drain snapshot of this lease epoch failed recently: wait out its
 * capped exponential backoff before starting another one. */
class SandboxDrainCaptureBackoffError extends SandboxDrainRecoveryDeferredError {
  override readonly name: string = "SandboxDrainCaptureBackoffError";
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
  }
}

/** Time left in this lease's drain snapshot backoff, or zero. No backoff once
 * the provider deadline is inside the mandatory pre-deadline save window, and
 * none that would run past that window's start: there, waiting would only let
 * the provider end the box uncaptured. */
function sandboxDrainCaptureBackoffRemainingMs(
  lease: Pick<LeaseSnapshot, "drainCaptureFailures" | "providerDeadlineAt">,
  settings: Parameters<typeof sandboxDeadlineMandatoryCaptureLeadMs>[0],
  nowMs = Date.now(),
): number {
  const failures = lease.drainCaptureFailures;
  if (!failures || failures.count <= 0 || !failures.lastFailedAt) return 0;
  const backoffMs = Math.max(
    0,
    failures.lastFailedAt.getTime() + sandboxDrainCaptureRetryDelayMs(failures.count) - nowMs,
  );
  if (!lease.providerDeadlineAt) return backoffMs;
  const windowStartsInMs =
    lease.providerDeadlineAt.getTime() - sandboxDeadlineMandatoryCaptureLeadMs(settings) - nowMs;
  return Math.min(backoffMs, Math.max(0, windowStartsInMs));
}

/** Full drain snapshots of one lease epoch that must fail before the drain
 * tries a reduced save instead. */
export const SANDBOX_DRAIN_REDUCED_CAPTURE_AFTER_FAILURES = 3;
/** Outside the pre-deadline save window, drain snapshots must also have kept
 * failing this long before a reduced save: it gives up rebuildable folders,
 * which a passing provider problem does not justify. */
export const SANDBOX_DRAIN_REDUCED_CAPTURE_AFTER_FAILING_MS = 15 * 60_000;
/** How long a lease epoch's drain snapshots may keep failing before a failed
 * reduced save stops the box instead of retrying. Inside the pre-deadline
 * save window there is no such grace: the provider ends the box soon anyway. */
export const SANDBOX_DRAIN_ABANDON_AFTER_FAILING_MS = 60 * 60_000;
/** Largest workspace (after leaving rebuildable folders out) a reduced save
 * reads into worker memory and uploads to object storage. */
export const SANDBOX_DRAIN_REDUCED_CAPTURE_MAX_BYTES = 256 * 1024 * 1024;
/** Without object storage the reduced save is stored inline in the lease. */
export const SANDBOX_DRAIN_REDUCED_INLINE_CAPTURE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * A drain's bounded answer to Modal native snapshots that keep failing.
 * `reduced`: save a portable archive without rebuildable folders (see
 * `REBUILDABLE_WORKSPACE_DIRECTORY_NAMES`) instead of another full snapshot.
 * `abandonOnFailure`: if that save fails, times out or cannot be stored, stop
 * the box deliberately rather than keep it draining until the provider ends
 * it. `abandonWhenUnavailable`: stop it too when no reduced save can be tried
 * at all; only inside the save window, where the provider ends the box soon
 * anyway. Elsewhere a full snapshot is still the only chance, so it retries.
 */
export type SandboxDrainCaptureFallback = {
  reduced: true;
  abandonOnFailure: boolean;
  abandonWhenUnavailable: boolean;
  /** The provider ends the box soon: a reduced save that is still running
   * when the wait ends also stops it, instead of being left to finish. */
  inSaveWindow: boolean;
};

export function sandboxDrainCaptureFallback(
  lease: Pick<LeaseSnapshot, "drainCaptureFailures" | "providerDeadlineAt">,
  settings: Parameters<typeof sandboxDeadlineMandatoryCaptureLeadMs>[0],
  backend: string,
  nowMs = Date.now(),
): SandboxDrainCaptureFallback | null {
  if (backend !== "modal") return null;
  const failures = lease.drainCaptureFailures;
  const count = failures?.count ?? 0;
  if (count <= 0) return null;
  const inSaveWindow =
    lease.providerDeadlineAt !== null &&
    lease.providerDeadlineAt.getTime() - sandboxDeadlineMandatoryCaptureLeadMs(settings) <= nowMs;
  const failingSinceMs = failures?.firstFailedAt?.getTime();
  const failingForMs = failingSinceMs === undefined ? 0 : nowMs - failingSinceMs;
  if (
    !inSaveWindow &&
    (count < SANDBOX_DRAIN_REDUCED_CAPTURE_AFTER_FAILURES ||
      failingForMs < SANDBOX_DRAIN_REDUCED_CAPTURE_AFTER_FAILING_MS)
  ) {
    return null;
  }
  return {
    reduced: true,
    abandonOnFailure: inSaveWindow || failingForMs >= SANDBOX_DRAIN_ABANDON_AFTER_FAILING_MS,
    abandonWhenUnavailable: inSaveWindow,
    inSaveWindow,
  };
}

/**
 * Drain captures still physically running in this worker, keyed by exact lease
 * epoch and provider instance. A capture that outlives its attempt's budget
 * keeps running and may publish late through its claim's provider-request
 * lineage. A parallel-read provider (Docker, for one) also lets the next
 * attempt replace that unpublished claim at once and start its own full read,
 * so a capture slower than the retry interval used to gain one more concurrent
 * read and host spool per retry. This keeps one physical capture per lease
 * epoch and instance in each worker; the durable claim still decides which
 * archive publishes, and a capture started by another worker (or one that died
 * with its process) is handled by the ordinary claim replacement. An entry
 * older than the longest durable capture window no longer defers, so a
 * provider call that never settles cannot pin the lease to this worker forever.
 */
type SettlingDrainCapture = {
  startedAtMs: number;
  /** The capture itself has rejected (its hard bound expired), so nothing can
   * publish from it, but its tar may still be reading inside the box. */
  remoteOnly: boolean;
};
const settlingDrainCaptures = new Map<string, Set<SettlingDrainCapture>>();

/** How long a drain that stops its box after failed saves waits, after the
 * stop, for a save of the same attempt that outlived its wait to finish
 * storing, so a save landing then is not reported as lost. */
const SANDBOX_DRAIN_STOP_LATE_SAVE_SETTLE_MS = 15_000;

/** Below this, Temporal's own retry schedule is already about as soon. */
const SANDBOX_DRAIN_CAPTURE_MIN_RETRY_HINT_MS = 1_000;

type DrainCaptureIdentity = {
  sandboxGroupId: string;
  leaseEpoch: number;
  instanceId: string | null;
};

function drainCaptureKey(lease: DrainCaptureIdentity & { instanceId: string }): string {
  return JSON.stringify([lease.sandboxGroupId, lease.leaseEpoch, lease.instanceId]);
}

/** `capture` while this worker still runs (or publishes, or removes the spool
 * of) a drain capture of this exact lease epoch and instance; `reduced_tar`
 * while only the box-side tar of a reduced save whose bound expired may still
 * be reading; otherwise null. */
function sandboxDrainCaptureSettlingInProcess(
  lease: DrainCaptureIdentity,
  nowMs = Date.now(),
): "capture" | "reduced_tar" | null {
  if (!lease.instanceId) return null;
  const entries = settlingDrainCaptures.get(
    drainCaptureKey({ ...lease, instanceId: lease.instanceId }),
  );
  let state: "reduced_tar" | null = null;
  for (const entry of entries ?? []) {
    if (nowMs - entry.startedAtMs >= SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS) continue;
    if (!entry.remoteOnly) return "capture";
    state = "reduced_tar";
  }
  return state;
}

/** Tracks one physical capture. The returned release takes the capture's
 * rejection, if any: a reduced save whose bound expired keeps its slot until
 * its tar has returned, so no retry starts a second one next to it. */
function trackSettlingDrainCapture(lease: DrainCaptureIdentity): (error?: unknown) => void {
  if (!lease.instanceId) return () => undefined;
  const key = drainCaptureKey({ ...lease, instanceId: lease.instanceId });
  const entry: SettlingDrainCapture = { startedAtMs: Date.now(), remoteOnly: false };
  const entries = settlingDrainCaptures.get(key) ?? new Set<SettlingDrainCapture>();
  entries.add(entry);
  settlingDrainCaptures.set(key, entries);
  let released = false;
  const release = () => {
    const current = settlingDrainCaptures.get(key);
    current?.delete(entry);
    if (current?.size === 0) settlingDrainCaptures.delete(key);
  };
  return (error?: unknown) => {
    if (released) return;
    released = true;
    const stillRunning = workspaceCaptureStillRunning(error);
    if (!stillRunning) {
      release();
      return;
    }
    entry.remoteOnly = true;
    // A tar that never returns stops deferring at the same bound
    // (sandboxDrainCaptureSettlingInProcess); drop its entry then as well.
    const expiry = setTimeout(
      release,
      Math.max(0, entry.startedAtMs + SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS - Date.now()),
    );
    (expiry as { unref?: () => void }).unref?.();
    const settled = () => {
      clearTimeout(expiry);
      release();
    };
    void stillRunning.then(settled, settled);
  };
}

/** Stable UUID per logical operation + Temporal attempt. Attempt one uses the
 * operation id itself; later attempts are SHA-256-derived UUIDv5-shaped values.
 * This makes the DB receipt idempotent even if an activity delivery is replayed. */
export function sandboxDrainCaptureId(operationId: string, attempt: number): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(operationId)) {
    throw new Error("Sandbox drain operation id is invalid");
  }
  if (!Number.isSafeInteger(attempt) || attempt <= 0) {
    throw new Error("Sandbox drain activity attempt is invalid");
  }
  if (attempt === 1) return operationId.toLowerCase();
  const bytes = createHash("sha256")
    .update(`opengeni:sandbox-drain:${operationId.toLowerCase()}:${attempt}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sandboxDrainActivityAttempt(): number {
  try {
    const attempt = Context.current().info.attempt;
    return Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 1;
  } catch {
    return 1;
  }
}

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

/** Resume the exact warm box by id for an idle checkpoint, with no cold
 * restore and no replacement. Returns null when the provider no longer has
 * it; the ordinary loss paths own that box. The session is not closed: the
 * box keeps running its commands. */
export async function resumeIdleCheckpointSessionAtProvider(
  settings: ActivityServices["settings"],
  lease: LeaseSnapshot,
): Promise<unknown | null> {
  const durableBackendId = (lease.resumeBackendId ?? lease.backend) as string;
  const backend = sandboxBackendForSdkBackendId(durableBackendId) ?? durableBackendId;
  if (backend !== "modal" || !lease.instanceId || !lease.resumeState) {
    throw new Error(`sandbox backend ${backend} has no resumable idle checkpoint box`);
  }
  if (sandboxProviderInstanceIdFromEnvelope(lease.resumeState) !== lease.instanceId) {
    throw new Error("idle checkpoint lease envelope does not name its provider instance");
  }
  const client = createSandboxClientForBackend(backend as never, settings) as
    | RetainedProcessProbeClient
    | undefined;
  if (!client?.resume) {
    throw new Error(`sandbox backend ${backend} cannot resume an idle checkpoint box`);
  }
  try {
    const envelopeSessionState =
      (lease.resumeState as { sessionState?: unknown }).sessionState ?? lease.resumeState;
    const resumedState = await deserializeSandboxSessionStateEnvelope(
      client as never,
      envelopeSessionState,
      lease.instanceId,
    );
    if (resumedState === undefined) {
      throw new Error(`sandbox backend ${backend} returned no resumable provider state`);
    }
    const resumed = await withRetainedProcessProbeTimeout(
      resumeExactSandboxSession(client, backend, resumedState, lease.instanceId),
    );
    return resumed.session;
  } catch (error) {
    if (error === RETAINED_PROCESS_PROBE_TIMEOUT) {
      throw new Error("idle checkpoint provider resume timed out", { cause: error });
    }
    if (isProviderSandboxNotFoundError(client.backendId, error)) return null;
    throw error;
  }
}

const CHECKPOINT_GC_LIMIT = 50;
const CHECKPOINT_GC_CLAIM_TTL_MS = 10 * 60_000;
/** The checkpoint artifact GC claim TTL, which the reaper's work check previews. */
export const SANDBOX_CHECKPOINT_GC_CLAIM_TTL_MS = CHECKPOINT_GC_CLAIM_TTL_MS;
const CHECKPOINT_TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60_000;
const CHECKPOINT_TOMBSTONE_PRUNE_LIMIT = 500;
const SANDBOX_MAINTENANCE_ITEM_CONCURRENCY = 8;

/** The sweep's closed-organization drain may take this long before the
 * inventory goes on without waiting for it (its drains still land). */
export const SANDBOX_CLOSED_COMPUTE_DRAIN_BUDGET_MS = 15_000;

async function drainClosedComputeOrganizationsBounded(
  services: Parameters<typeof drainClosedComputeOrganizations>[0],
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pass = (async () => {
    const leases = await listMeterableWarmLeases(services.db);
    return await drainClosedComputeOrganizations(services, leases, {
      concurrency: SANDBOX_MAINTENANCE_ITEM_CONCURRENCY,
    });
  })().catch((error: unknown) => {
    services.observability.warn("sandbox reaper: closed compute drain failed", {
      error: errorMessage(error),
    });
    return null;
  });
  try {
    await Promise.race([
      pass,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SANDBOX_CLOSED_COMPUTE_DRAIN_BUDGET_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type ConnectedCommandReconciliationOutcome =
  | "claim_failed"
  | "provider_running"
  | "provider_offline"
  | "provider_unanswered"
  | "provider_error"
  | "proof_exited"
  | "proof_lost"
  | "proof_checkpoint_failed"
  | "settled_exited"
  | "settled_lost"
  | "output_unavailable"
  | "output_expired"
  | "output_ack_published"
  | "output_released"
  | "output_runner_reports"
  | "settlement_failed"
  | "defer_failed"
  | "stop_wake_unreadable";

function recordConnectedCommandReconciliation(
  observability: ActivityServices["observability"],
  outcome: ConnectedCommandReconciliationOutcome,
): void {
  observability.incrementCounter({
    name: "opengeni_connected_background_command_reconciliation_total",
    help: "Exact-locator Connected Machine background-command reconciliation outcomes.",
    labels: { outcome },
  });
}

/** Settlement reasons a lost connected command is counted under; anything
 *  else counts as `other`, so the label stays bounded. */
const CONNECTED_COMMAND_LOSS_REASONS = [
  "op_lost_evicted",
  "op_lost_agent_restarted",
  "op_lost_machine_restarted",
  "op_lost_unspecified",
] as const;

export type ConnectedCommandLossReason = (typeof CONNECTED_COMMAND_LOSS_REASONS)[number];

const CONNECTED_COMMAND_LOSS_REASON_SET: ReadonlySet<string> = new Set(
  CONNECTED_COMMAND_LOSS_REASONS,
);

function recordConnectedCommandLoss(
  observability: ActivityServices["observability"],
  reason: string,
): void {
  observability.incrementCounter({
    name: "opengeni_connected_background_command_lost_total",
    help: "Connected Machine background commands settled lost, by why the runner lost them.",
    labels: { reason: CONNECTED_COMMAND_LOSS_REASON_SET.has(reason) ? reason : "other" },
  });
}

/** Why a connected command's runner can never answer for it again. */
type ConnectedRunnerRetirement =
  | "enrollment_revoked"
  | "connection_replaced"
  | "connection_stopped";
type ConnectedRunnerLookups = Map<string, Promise<ConnectedRunnerRetirement | null>>;

/** Offline reasons after which the runner process has exited for good. */
const CONNECTED_RUNNER_STOPPED_REASONS = new Set([
  "GOING_OFFLINE_REASON_USER_STOP",
  "GOING_OFFLINE_REASON_UPDATE",
  "GOING_OFFLINE_REASON_HOST_SHUTDOWN",
]);

/**
 * A connected command's operation lives in the memory of the runner process
 * that launched it and is addressed through that process's connection
 * instance. No responder on that exact address is not proof by itself: the
 * machine may be offline or reconnecting. It is proof once the enrollment
 * also retires that process, by the same rules the running-command claim
 * applies: the enrollment was revoked, a different runner process now holds
 * the connection, or the runner went offline by stopping, updating or shutting
 * down. Anything else, including a failed read, keeps the existing retry. One
 * read per runner address per sweep.
 */
async function connectedCommandRunnerRetirement(
  db: ActivityServices["db"],
  claim: { controlWorkspaceId: string; enrollmentId: string; connectionInstanceId: string },
  error: unknown,
  lookups: ConnectedRunnerLookups,
): Promise<ConnectedRunnerRetirement | null> {
  if (!(error instanceof SelfhostedControlError) || !error.agentOffline || !error.neverSent) {
    return null;
  }
  const key = JSON.stringify([
    claim.controlWorkspaceId,
    claim.enrollmentId,
    claim.connectionInstanceId,
  ]);
  let lookup = lookups.get(key);
  if (!lookup) {
    lookup = (async (): Promise<ConnectedRunnerRetirement | null> => {
      const enrollment = await getEnrollment(db, claim.controlWorkspaceId, claim.enrollmentId);
      if (!enrollment) return null;
      if (enrollment.status === "revoked") return "enrollment_revoked";
      if (enrollment.connectionInstanceId) {
        return enrollment.connectionInstanceId === claim.connectionInstanceId
          ? null
          : "connection_replaced";
      }
      return CONNECTED_RUNNER_STOPPED_REASONS.has(enrollment.wentOfflineReason ?? "")
        ? "connection_stopped"
        : null;
    })().catch(() => null);
    lookups.set(key, lookup);
  }
  return await lookup;
}

async function forEachWithConcurrency<T>(
  values: readonly T[],
  concurrency: number,
  visit: (value: T, index: number) => Promise<void>,
): Promise<void> {
  if (values.length === 0) return;
  const workerCount = Math.min(values.length, Math.max(1, Math.floor(concurrency)));
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < values.length) {
        const index = nextIndex;
        nextIndex += 1;
        await visit(values[index]!, index);
      }
    }),
  );
}

/** Time one pass may spend forgetting archived chats' cold sandboxes. */
const ARCHIVED_CHAT_SANDBOX_SWEEP_BUDGET_MS = 10_000;
const ARCHIVED_CHAT_SANDBOX_SWEEP_PAGE = 100;

/**
 * A stopped sandbox of a backend other than compute (a Modal or Docker box
 * kept as its saved workspace) is kept for the chats that work in it. Once
 * they are all archived (see `forgetColdSandboxOfArchivedChats`) it is
 * forgotten, as deleting those chats does, and the checkpoint GC that runs
 * next deletes its provider snapshots. A compute sandbox is ended by the
 * compute orphan sweep under the same rule. The chats are told on their
 * timeline, and the model on its next turn if one is restored
 * (`sandbox.box.terminated` with `drainReason: "group_end"`). Bounded by
 * time; a pass walks the inventory once in key order.
 */
export async function forgetColdSandboxesOfArchivedChats(
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
  options: { budgetMs?: number; pageSize?: number; now?: () => number } = {},
): Promise<{ examined: number; forgotten: number; failed: number }> {
  const result = { examined: 0, forgotten: 0, failed: 0 };
  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? ARCHIVED_CHAT_SANDBOX_SWEEP_BUDGET_MS);
  const pageSize = options.pageSize ?? ARCHIVED_CHAT_SANDBOX_SWEEP_PAGE;
  let after: { workspaceId: string; sandboxGroupId: string } | null = null;
  while (now() < deadline) {
    const page = await listColdSandboxesOfArchivedChats(db, { after, limit: pageSize });
    for (const candidate of page) {
      if (now() >= deadline) break;
      result.examined += 1;
      after = candidate;
      try {
        if (!(await forgetColdSandboxOfArchivedChats(db, candidate))) continue;
      } catch (error) {
        result.failed += 1;
        observability.warn("sandbox reaper: forgetting an archived chats' sandbox failed", {
          workspaceId: candidate.workspaceId,
          sandboxGroupId: candidate.sandboxGroupId,
          error: errorMessage(error),
        });
        continue;
      }
      result.forgotten += 1;
      observability.info("sandbox reaper: forgot the stopped sandbox of archived chats", {
        workspaceId: candidate.workspaceId,
        sandboxGroupId: candidate.sandboxGroupId,
      });
      // Best-effort: the chats' record of it never affects the outcome.
      try {
        await appendSessionEventToSandboxGroup(
          db,
          candidate.workspaceId,
          candidate.sandboxGroupId,
          {
            type: "sandbox.box.terminated",
            payload: {
              actor: "reaper",
              persisted: false,
              archiveRevision: null,
              instanceId: null,
              providerMissingBeforeCapture: false,
              drainReason: "group_end",
              providerStopped: true,
            },
          },
        );
      } catch (error) {
        observability.warn("sandbox reaper: archived chats' sandbox event write failed", {
          workspaceId: candidate.workspaceId,
          sandboxGroupId: candidate.sandboxGroupId,
          error: errorMessage(error),
        });
      }
    }
    if (page.length < pageSize) break;
  }
  if (result.examined > 0) {
    observability.info("sandbox reaper: archived chats' sandbox sweep completed", result);
  }
  return result;
}

/**
 * A deletion the credential fence refused (the checkpoint's Modal binding is
 * not this deployment's) counts apart from other failures: the settle stops
 * retrying it after a few refusals in a row (delete_fenced, migration 1934).
 */
export function checkpointDeleteFailureOutcome(error: unknown): "delete_refused" | "delete_failed" {
  return error instanceof ModalCheckpointBindingFencedError ? "delete_refused" : "delete_failed";
}

export async function gcSandboxCheckpointArtifacts(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
): Promise<{ claimed: number; deleted: number; failed: number }> {
  // Explicit OPENGENI_MODAL_TOKEN_* settings are optional: the SDK also supports
  // an operator-provisioned Modal profile. Durable artifacts must not become
  // immortal merely because credentials arrive through that supported path.
  const adopted = await adoptLegacyModalCheckpointReceipts(db, settings, observability).catch(
    (error) => {
      observability.warn("sandbox reaper: legacy Modal checkpoint discovery failed", {
        error: errorMessage(error),
      });
      return 0;
    },
  );
  if (adopted > 0) {
    recordSandboxCheckpointArtifactOutcome(observability, "legacy_adopted", adopted);
    observability.info("sandbox reaper: adopted legacy Modal checkpoint receipts", { adopted });
  }
  const claimId = crypto.randomUUID();
  const claims = await claimSandboxCheckpointArtifactsForGc(db, {
    claimId,
    limit: CHECKPOINT_GC_LIMIT,
    claimTtlMs: CHECKPOINT_GC_CLAIM_TTL_MS,
  });
  recordSandboxCheckpointArtifactOutcome(observability, "claimed", claims.length);
  let deleted = 0;
  let failed = 0;
  await forEachWithConcurrency(claims, SANDBOX_MAINTENANCE_ITEM_CONCURRENCY, async (claim) => {
    try {
      if (claim.providerBackend !== "modal") {
        throw new Error(`Unsupported checkpoint provider ${claim.providerBackend}`);
      }
      await deleteModalCheckpointSnapshot(settings, claim.providerBindingKey, claim.objectId);
      const settled = await settleSandboxCheckpointArtifactGc(db, {
        artifactId: claim.id,
        claimId,
        deleted: true,
        retryAfterMs: 1_000,
      });
      if (settled) {
        deleted += 1;
        recordSandboxCheckpointArtifactOutcome(observability, "deleted");
      }
    } catch (error) {
      failed += 1;
      const outcome = checkpointDeleteFailureOutcome(error);
      const retryAfterMs = Math.min(
        6 * 60 * 60_000,
        5_000 * 2 ** Math.min(claim.deleteAttempts, 17),
      );
      await settleSandboxCheckpointArtifactGc(db, {
        artifactId: claim.id,
        claimId,
        deleted: false,
        error: errorMessage(error),
        retryAfterMs,
      }).catch(() => false);
      recordSandboxCheckpointArtifactOutcome(observability, outcome);
      observability.warn("sandbox reaper: checkpoint artifact delete failed", {
        artifactId: claim.id,
        providerBackend: claim.providerBackend,
        objectKind: claim.objectKind,
        attempt: claim.deleteAttempts,
        refused: outcome === "delete_refused",
        error: errorMessage(error),
      });
    }
  });
  const pruned = await pruneDeletedSandboxCheckpointArtifacts(
    db,
    CHECKPOINT_TOMBSTONE_RETENTION_MS,
    CHECKPOINT_TOMBSTONE_PRUNE_LIMIT,
  );
  recordSandboxCheckpointArtifactOutcome(observability, "tombstone_pruned", pruned);
  return { claimed: claims.length, deleted, failed };
}

async function adoptLegacyModalCheckpointReceipts(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
): Promise<number> {
  const slots = await listLegacyModalCheckpointSlots(db, 25);
  if (slots.length === 0) return 0;
  const bindings = new Map<
    string,
    Promise<Awaited<ReturnType<typeof resolveModalCheckpointProviderBindingForLiveSandbox>>>
  >();
  let adopted = 0;
  await forEachWithConcurrency(slots, SANDBOX_MAINTENANCE_ITEM_CONCURRENCY, async (slot) => {
    try {
      let binding = bindings.get(slot.instanceId);
      if (!binding) {
        binding = resolveModalCheckpointProviderBindingForLiveSandbox(settings, slot.instanceId);
        bindings.set(slot.instanceId, binding);
      }
      const resolvedBinding = await binding;
      if (
        await adoptLegacyModalCheckpointArtifact(db, {
          accountId: slot.accountId,
          workspaceId: slot.workspaceId,
          sandboxGroupId: slot.sandboxGroupId,
          leaseId: slot.leaseId,
          leaseEpoch: slot.leaseEpoch,
          workspaceGeneration: slot.workspaceGeneration,
          slot: slot.slot,
          archiveBase64: slot.archiveBase64,
          descriptor: slot.descriptor,
          providerBindingKey: resolvedBinding.key,
          providerBinding: resolvedBinding.binding,
        })
      ) {
        adopted += 1;
      }
    } catch (error) {
      observability.warn("sandbox reaper: legacy Modal checkpoint adoption failed", {
        workspaceId: slot.workspaceId,
        sandboxGroupId: slot.sandboxGroupId,
        slot: slot.slot,
        error: errorMessage(error),
      });
    }
  });
  return adopted;
}

/** When a reaper's terminal output replay stops following its attachment: at
 * most one sweep period, so one slow link cannot hold up the rest of the
 * maintenance pass, and always before its claim can be taken over. */
function reaperReplayDeadline(
  settings: Pick<ActivityServices["settings"], "sandboxLeaseReaperPeriodMs">,
  claimedAtMs: number,
  controlTimeoutMs: number,
): number {
  return Math.min(
    Date.now() + settings.sandboxLeaseReaperPeriodMs,
    connectedCommandReplayDeadline(
      claimedAtMs,
      CONNECTED_COMMAND_RECONCILIATION_CLAIM_TTL_MS,
      controlTimeoutMs,
    ),
  );
}

/** A stop or query that no host receives wakes the compute sandbox it
 * addresses, as any other request to that sandbox does, and is retried at the
 * same locator; a Connected Machine keeps its ordinary offline retry. */
function connectedCommandControlOptions(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  deadlineAtMs: number,
): {
  connectionCurrent: (subject: string) => Promise<boolean>;
  onNoResponders?: (subject: string) => Promise<boolean>;
} {
  // A stop or query addressed to a replaced connection ends at once and never
  // wakes a sandbox: runner retirement settles its command.
  const connectionCurrent = agentConnectionCurrent(db);
  if (!settings.computeApiUrl || !settings.computeApiKey) return { connectionCurrent };
  return {
    connectionCurrent,
    onNoResponders: wakeComputeSandboxOnNoResponders({
      connectionCurrent,
      control: new ComputeControlClient({
        baseUrl: settings.computeApiUrl,
        apiKey: settings.computeApiKey,
        requestTimeoutMs: 10_000,
        maxAttempts: 2,
      }),
      sandboxOf: async (agent) => await computeSandboxOfEnrollment(db, agent, { deadlineAtMs }),
    }),
  };
}

/** Reconcile commands only against the immutable physical locator copied at
 * adoption. A successor enrollment connection is intentionally irrelevant: no
 * query or cancellation is ever rebound to it.
 *
 * Recovering a running command is housekeeping: its query and output replay
 * are always sent without waking, whatever the runner (a Connected Machine's
 * agent simply receives them). When a runner that reports its own operation
 * inventory (every compute agent, and a Connected Machine advertising
 * `op_release`) does not answer, nothing is recorded and the command is left
 * to that runner, which reports the op again in its inventory while it is
 * talking: the command is not claimed again until such a report, a stop or the
 * runner's retirement. A runner that does not report its inventory is asked
 * again on a later pass, as when it is offline. When what the runner reports
 * cannot be read, the command is skipped for this pass with nothing recorded.
 * A stop is the user's own request and is delivered as before; it may wake
 * a compute sandbox only while it is fresh (CONNECTED_COMMAND_STOP_WAKE_WINDOW_MS),
 * and is sent without waking after that, so an agent that never answers it
 * cannot keep its sandbox awake. */
export async function reconcileConnectedMachineBackgroundCommands(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  bus: ActivityServices["bus"],
  controlRpcOverride?: ControlRpc,
  runnerModeOverride?: typeof connectedRunnerReleaseMode,
  wakeSessionWorkflow?: ActivityServices["wakeSessionWorkflow"],
): Promise<void> {
  const wake = backgroundCommandWakeSender(wakeSessionWorkflow);
  const dueBefore = new Date();
  const deadline = Date.now() + settings.sandboxLeaseReaperPeriodMs;
  const offlineConnections = new Set<string>();
  const unansweredConnections = new Set<string>();
  const unreadableConnections = new Set<string>();
  const runnerMode = runnerModeOverride ?? connectedRunnerReleaseMode;
  const runnerModes = new Map<string, Promise<ConnectedRunnerReleaseMode | null>>();
  const firstConnectionProbes = new Map<string, Promise<void>>();
  // Drain the fixed due frontier with the existing concurrency. Yield to the
  // remaining maintenance work each period; retries belong to a later sweep.
  do {
    const claimId = crypto.randomUUID();
    const claimedAtMs = Date.now();
    let claims: ConnectedMachineBackgroundCommandClaim[];
    try {
      claims = await claimConnectedMachineSessionBackgroundCommands(db, {
        claimId,
        dueBefore,
        limit: CONNECTED_COMMAND_RECONCILIATION_LIMIT,
        claimTtlMs: CONNECTED_COMMAND_RECONCILIATION_CLAIM_TTL_MS,
      });
    } catch (error) {
      recordConnectedCommandReconciliation(observability, "claim_failed");
      observability.warn("sandbox reaper: connected-command claim failed", {
        error: errorMessage(error),
      });
      return;
    }

    const controlRpc =
      controlRpcOverride ??
      new NatsControlRpc(
        async (): Promise<NatsRequestConnection | null> => bus.getRequestConnection(),
        connectedCommandControlOptions(db, settings, deadline),
      );
    await forEachWithConcurrency(claims, SANDBOX_MAINTENANCE_ITEM_CONCURRENCY, async (claim) => {
      let proof = claim.proof;
      let outputReplay: Awaited<ReturnType<OpStreamExecClient["readExisting"]>> | null = null;
      const runnerKey = JSON.stringify([
        claim.controlWorkspaceId,
        claim.enrollmentId,
        claim.connectionInstanceId,
      ]);
      // Recovery never wakes; only delivering a fresh stop may.
      const recovery = !proof && claim.state === "running";
      const wakes = !proof && !recovery && (await connectedStopMayWake(db, observability, claim));
      const rpc = wakes ? controlRpc : withoutWaking(controlRpc);
      // Requests that may wake and those that may not observe the connection
      // differently (a sleeping sandbox leaves only the latter unanswered), so
      // each kind shares its own first probe and offline observation in this
      // pass. What is known of the runner itself is shared by both.
      const connectionKey = JSON.stringify([runnerKey, wakes]);
      if (!proof) {
        const firstProbe = firstConnectionProbes.get(connectionKey);
        if (firstProbe) await firstProbe;
        if (unreadableConnections.has(runnerKey)) return;
        if (recovery && unansweredConnections.has(runnerKey)) {
          await deferConnectedCommandClaim(
            db,
            settings,
            observability,
            claim,
            "provider_unanswered",
          );
          return;
        }
        if (offlineConnections.has(connectionKey)) {
          await deferConnectedCommandClaim(db, settings, observability, claim, "provider_offline");
          return;
        }
        // Share only the initial connection observation, never another command's result.
        let finishFirstProbe: (() => void) | undefined;
        if (!firstProbe) {
          firstConnectionProbes.set(
            connectionKey,
            new Promise<void>((resolve) => {
              finishFirstProbe = resolve;
            }),
          );
        }
        try {
          proof = await probeConnectedMachineBackgroundCommand(
            claim,
            rpc,
            Math.min(
              settings.sandboxSelfhostedControlTimeoutMs,
              RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS,
            ),
          );
          // Replay currently retained frames for running as well as completed
          // commands. This is attach-only and leaves final ACK/observation alone.
          if (proof?.outcome !== "lost") {
            if (!bus.getOpStreamConnection)
              throw new Error("Connected command output transport unavailable");
            const client = new OpStreamExecClient({
              workspaceId: claim.controlWorkspaceId,
              agentId: claim.enrollmentId,
              connectionInstanceId: claim.connectionInstanceId,
              epoch: 0,
              controlRpc: rpc,
              rpcSubject: subjectFor(
                claim.controlWorkspaceId,
                claim.enrollmentId,
                claim.connectionInstanceId,
              ),
              transport: new NatsOpStreamTransport(
                async () => bus.getOpStreamConnection?.() ?? null,
              ),
              controlTimeoutMs: Math.min(
                settings.sandboxSelfhostedControlTimeoutMs,
                RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS,
              ),
              retryClock: defaultSelfhostedRetryClock,
              journal: { attachGeneration: () => String(Date.now()), persistSettled: () => {} },
            });
            outputReplay = await replayConnectedCommandOutput(
              client,
              claim.opId,
              Boolean(proof),
              async (frames) => {
                await captureConnectedCommandOutput(db, claim, bus)(claim.commandId, frames);
              },
              reaperReplayDeadline(
                settings,
                claimedAtMs,
                Math.min(
                  settings.sandboxSelfhostedControlTimeoutMs,
                  RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS,
                ),
              ),
            );
          }
          if (!proof) {
            await deferConnectedCommandClaim(
              db,
              settings,
              observability,
              claim,
              "provider_running",
            );
            return;
          }
        } catch (error) {
          if (recovery && isAgentNotAnswered(error)) {
            let mode = runnerModes.get(runnerKey);
            if (!mode) {
              mode = runnerMode(db, claim).catch(() => null);
              runnerModes.set(runnerKey, mode);
            }
            const runner = await mode;
            if (runner === null) {
              // Unknown whether the runner reports its inventory: nothing is
              // recorded, and its commands wait for a later pass.
              unreadableConnections.add(runnerKey);
              return;
            }
            if (runner === "inventory") {
              // Once: the runner's inventory takes over from here.
              unansweredConnections.add(runnerKey);
              await deferConnectedCommandClaim(
                db,
                settings,
                observability,
                claim,
                "provider_unanswered",
              );
              return;
            }
          }
          const offline =
            (recovery && isAgentNotAnswered(error)) ||
            (error instanceof SelfhostedControlError &&
              (error.agentOffline || error.reason === "agent_reconnecting" || error.draining));
          if (offline) offlineConnections.add(connectionKey);
          if (!offline) {
            observability.warn("sandbox reaper: connected-command provider probe failed", {
              commandId: claim.commandId,
              enrollmentId: claim.enrollmentId,
              connectionInstanceId: claim.connectionInstanceId,
              reason: connectedCommandFailureReason(error),
              error: errorMessage(error),
            });
          }
          await deferConnectedCommandClaim(
            db,
            settings,
            observability,
            claim,
            offline ? "provider_offline" : "provider_error",
          );
          return;
        } finally {
          finishFirstProbe?.();
        }
      }

      try {
        const receipt =
          outputReplay?.outputReceipt ??
          (outputReplay?.status === "running" ? outputReplay.terminal?.outputReceipt : undefined);
        const terminal =
          outputReplay?.status === "completed" ? outputReplay : outputReplay?.terminal;
        if (
          terminal &&
          proof.outcome === "exited" &&
          terminal.outcome.response.exitCode !== proof.exitCode
        )
          throw new Error("Connected command replay conflicts with terminal provider proof");
        const settled = await settleCollectedConnectedMachineBackgroundCommand(db, {
          claim,
          proof,
          receipt,
          wake,
          publish: async (events) => {
            try {
              await bus.publish(claim.workspaceId, claim.sessionId, events);
            } catch (error) {
              observability.warn("sandbox reaper: connected-command event fanout failed", {
                commandId: claim.commandId,
                error: errorMessage(error),
              });
            }
          },
        });
        if (settled) {
          recordConnectedCommandReconciliation(observability, `settled_${proof.outcome}`);
          if (proof.outcome === "lost") recordConnectedCommandLoss(observability, proof.reason);
        }
        // An internal transfer job's end finishes what its receipt reports
        // (a browser download saved into the workspace), even when no
        // request reads the job's result.
        await settleConnectedWorkspaceTransfer(db, observability, claim);
        // Stored: release it on the runner now, in one answered exchange. A
        // runner without OpRelease, or a failure, leaves it to the release pass.
        if (receipt && proof.outcome === "exited")
          await releaseStoredConnectedCommandOutput(db, {
            command: claim,
            exitSeq: receipt.exitSeq,
            controlRpc,
            controlTimeoutMs: Math.min(
              settings.sandboxSelfhostedControlTimeoutMs,
              RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS,
            ),
          }).catch(() => undefined);
      } catch (error) {
        recordConnectedCommandReconciliation(observability, "settlement_failed");
        observability.warn("sandbox reaper: connected-command settlement failed", {
          commandId: claim.commandId,
          reason: connectedCommandFailureReason(error),
          error: errorMessage(error),
        });
        await deferConnectedCommandClaim(db, settings, observability, claim, "settlement_failed");
      }
    });
    if (claims.length < CONNECTED_COMMAND_RECONCILIATION_LIMIT) break;
  } while (Date.now() < deadline);
}

export { replayConnectedCommandOutput } from "@opengeni/runtime/sandbox";

/** Drain the durable terminal-output obligation independently of the launching
 * attempt or model completion notice. Existing terminal rows receive no inferred
 * receipt: they must replay and capture all retained bytes before any final ACK. */
export async function reconcileConnectedCommandOutputReleases(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  bus: ActivityServices["bus"],
  controlRpcOverride?: ControlRpc,
): Promise<void> {
  const dueBefore = new Date();
  const deadline = Date.now() + settings.sandboxLeaseReaperPeriodMs;
  const controlRpc =
    controlRpcOverride ?? new NatsControlRpc(async () => bus.getRequestConnection());
  const lookups: ConnectedOutputReleaseLookups = { runners: new Map(), modes: new Map() };
  do {
    let claims: Awaited<ReturnType<typeof claimConnectedCommandOutputReleases>>;
    const claimedAtMs = Date.now();
    try {
      claims = await claimConnectedCommandOutputReleases(db, {
        claimId: crypto.randomUUID(),
        dueBefore,
        limit: CONNECTED_COMMAND_RECONCILIATION_LIMIT,
        claimTtlMs: CONNECTED_COMMAND_RECONCILIATION_CLAIM_TTL_MS,
      });
    } catch (error) {
      recordConnectedCommandReconciliation(observability, "claim_failed");
      observability.warn("sandbox reaper: connected-command output claim failed", {
        error: errorMessage(error),
      });
      return;
    }
    await forEachWithConcurrency(claims, SANDBOX_MAINTENANCE_ITEM_CONCURRENCY, async (claim) =>
      releaseClaimedConnectedCommandOutput(
        { db, settings, observability, bus, controlRpc, lookups, claimedAtMs },
        claim,
      ),
    );
    if (claims.length < CONNECTED_COMMAND_RECONCILIATION_LIMIT) break;
  } while (Date.now() < deadline);
}

type ConnectedOutputReleaseLookups = {
  runners: ConnectedRunnerLookups;
  modes: Map<string, Promise<ConnectedRunnerReleaseMode | null>>;
};

/** When output a runner never handed over stops being retried. A live runner
 * reports the completed operations it still retains, and that report collects
 * their output, so output still uncaptured a day after its command exited,
 * from a runner seen alive at least an hour after the exit, is no longer
 * retained there. A runner that is not seen again keeps it retried, backing
 * off, for a week. */
export const CONNECTED_OUTPUT_CAPTURE_EXPIRY: ConnectedCommandOutputExpiry = {
  afterRunnerSeenMs: 24 * 60 * 60_000,
  runnerSeenMarginMs: 60 * 60_000,
  abandonAfterMs: 7 * 24 * 60 * 60_000,
};

const CONNECTED_OUTPUT_RETRY_MAX_MS = 5 * 60_000;
/** A runner that reports its own inventory collects its output itself while
 * it talks; the database recheck only notices that it retired or that its
 * output expired, so it backs off further. A runner whose mode could not be
 * looked up keeps the ordinary schedule. */
const CONNECTED_OUTPUT_INVENTORY_RECHECK_MAX_MS = 6 * 60 * 60_000;

export function connectedOutputRetryMs(
  settings: Pick<ActivityServices["settings"], "sandboxLeaseReaperPeriodMs">,
  claim: { reconcileAttempts: number },
  maxMs = CONNECTED_OUTPUT_RETRY_MAX_MS,
): number {
  return Math.min(
    maxMs,
    Math.max(settings.sandboxLeaseReaperPeriodMs, 30_000) *
      2 ** Math.min(16, claim.reconcileAttempts - 1),
  );
}

/** Recover one claimed output obligation. A runner that reports its own
 * operation inventory (every compute sandbox agent, and a Connected Machine
 * whose live connection advertised `op_release`) is sent nothing from here:
 * its inventory, answered while it is talking, collects and releases what is
 * left, so this pass never reaches a sleeping sandbox. The obligation is
 * settled here only when that runner is retired (it retains nothing), and is
 * otherwise rechecked later in the database alone. A Connected Machine
 * without the capability keeps the attach and final ACK. */
export async function releaseClaimedConnectedCommandOutput(
  deps: {
    db: ActivityServices["db"];
    settings: ActivityServices["settings"];
    observability: ActivityServices["observability"];
    bus: ActivityServices["bus"];
    controlRpc: ControlRpc;
    lookups?: ConnectedOutputReleaseLookups;
    /** When the claim was taken; now when unknown. */
    claimedAtMs?: number;
  },
  claim: Awaited<ReturnType<typeof claimConnectedCommandOutputReleases>>[number],
): Promise<void> {
  const { db, settings, observability, bus, controlRpc } = deps;
  const claimedAtMs = deps.claimedAtMs ?? Date.now();
  const lookups = deps.lookups ?? { runners: new Map(), modes: new Map() };
  const modeKey = JSON.stringify([
    claim.controlWorkspaceId,
    claim.enrollmentId,
    claim.connectionInstanceId,
  ]);
  let modeLookup = lookups.modes.get(modeKey);
  if (!modeLookup) {
    modeLookup = connectedRunnerReleaseMode(db, claim).catch(() => null);
    lookups.modes.set(modeKey, modeLookup);
  }
  const mode = await modeLookup;
  if (mode !== "legacy") {
    const retired = mode === "retired";
    if (!retired) {
      const recorded = await settleConnectedCommandOutputRetry(db, {
        claim,
        retryAfterMs: connectedOutputRetryMs(
          settings,
          claim,
          mode === null ? CONNECTED_OUTPUT_RETRY_MAX_MS : CONNECTED_OUTPUT_INVENTORY_RECHECK_MAX_MS,
        ),
        uncapturedOutputExpiry: CONNECTED_OUTPUT_CAPTURE_EXPIRY,
      }).catch(() => null);
      recordConnectedCommandReconciliation(
        observability,
        recorded === "unavailable" ? "output_expired" : "output_runner_reports",
      );
      return;
    }
    const outcome = claim.receipt ? "not_retained" : "unavailable";
    await settleConnectedCommandOutputReleaseClaim(db, {
      claim,
      outcome,
      retryAfterMs: 0,
    }).catch(() => false);
    recordConnectedCommandReconciliation(
      observability,
      outcome === "not_retained" ? "output_released" : "output_unavailable",
    );
    return;
  }
  let receipt = claim.receipt;
  try {
    if (!bus.getOpStreamConnection)
      throw new Error("Connected command output transport unavailable");
    const rpcSubject = subjectFor(
      claim.controlWorkspaceId,
      claim.enrollmentId,
      claim.connectionInstanceId,
    );
    const controlTimeoutMs = Math.min(
      settings.sandboxSelfhostedControlTimeoutMs,
      RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS,
    );
    const client = new OpStreamExecClient({
      workspaceId: claim.controlWorkspaceId,
      agentId: claim.enrollmentId,
      connectionInstanceId: claim.connectionInstanceId,
      epoch: 0,
      controlRpc,
      rpcSubject,
      transport: new NatsOpStreamTransport(async () => bus.getOpStreamConnection?.() ?? null),
      controlTimeoutMs,
      retryClock: defaultSelfhostedRetryClock,
      journal: {
        attachGeneration: () => String(Date.now()),
        persistSettled: () => {
          throw new Error("Background output release requires its database receipt");
        },
      },
    });
    if (!receipt) {
      const status = await querySelfhostedOp({
        controlRpc,
        rpcSubject,
        opId: claim.opId,
        controlTimeoutMs,
      });
      // Lost, or cancelled before it ever began (its tombstone): there is
      // no output to read, so none is recorded and nothing is acknowledged.
      if (status.state === OpState.OP_STATE_LOST || isOpTombstone(status, claim.opId)) {
        if (
          !(await settleConnectedCommandOutputReleaseClaim(db, {
            claim,
            outcome: "unavailable",
            retryAfterMs: 0,
          }))
        )
          throw new Error("Connected command output loss no longer owns its exact claim");
        recordConnectedCommandReconciliation(observability, "output_unavailable");
        return;
      }
      if (status.state !== OpState.OP_STATE_COMPLETE)
        throw new Error("Terminal command output returned a live operation");
      const replay = await replayConnectedCommandOutput(
        client,
        claim.opId,
        true,
        async (frames) => captureConnectedCommandOutput(db, claim, bus)(claim.commandId, frames),
        reaperReplayDeadline(settings, claimedAtMs, controlTimeoutMs),
      );
      const terminal = replay.status === "completed" ? replay : replay.terminal;
      receipt =
        replay.outputReceipt ??
        (replay.status === "running" ? replay.terminal?.outputReceipt : undefined) ??
        null;
      if (!terminal || !receipt)
        throw new Error("Connected command output replay has no complete custody receipt");
      await recordConnectedCommandOutputConsumption(db, {
        ...claim,
        receipt,
        exitCode: terminal.outcome.response.exitCode,
      });
    }
    const outcome = await client.releaseCapturedOutput(claim.opId, receipt);
    if (
      !(await settleConnectedCommandOutputReleaseClaim(db, {
        claim,
        outcome,
        // A published final ACK is confirmed by a later look at the runner;
        // one that keeps finding the op retained backs off like a failure.
        retryAfterMs: outcome === "published" ? connectedOutputRetryMs(settings, claim) : 0,
      }))
    )
      throw new Error("Connected command output release no longer owns its exact claim");
    recordConnectedCommandReconciliation(
      observability,
      outcome === "published" ? "output_ack_published" : "output_released",
    );
  } catch (error) {
    const retired = await connectedCommandRunnerRetirement(db, claim, error, lookups.runners);
    // A retired runner retains nothing: captured output is released, and
    // output it never handed over is recorded as missing.
    if (
      retired &&
      (await settleConnectedCommandOutputReleaseClaim(db, {
        claim,
        outcome: receipt ? "not_retained" : "unavailable",
        retryAfterMs: 0,
      }).catch(() => false))
    ) {
      recordConnectedCommandReconciliation(
        observability,
        receipt ? "output_released" : "output_unavailable",
      );
      return;
    }
    const recorded = await settleConnectedCommandOutputRetry(db, {
      claim,
      retryAfterMs: connectedOutputRetryMs(settings, claim),
      uncapturedOutputExpiry: CONNECTED_OUTPUT_CAPTURE_EXPIRY,
    }).catch(() => null);
    if (recorded === "unavailable")
      recordConnectedCommandReconciliation(observability, "output_expired");
    observability.warn(
      recorded === "unavailable"
        ? "sandbox reaper: connected-command output expired uncaptured"
        : "sandbox reaper: connected-command output release deferred",
      {
        commandId: claim.commandId,
        reason: connectedCommandFailureReason(error),
        error: errorMessage(error),
      },
    );
  }
}

export async function probeConnectedMachineBackgroundCommand(
  claim: ConnectedMachineBackgroundCommandClaim,
  controlRpc: ControlRpc,
  controlTimeoutMs: number,
  observedAt = new Date(),
): Promise<ConnectedMachineBackgroundCommandProof | null> {
  const input = {
    controlRpc,
    rpcSubject: subjectFor(
      claim.controlWorkspaceId,
      claim.enrollmentId,
      claim.connectionInstanceId,
    ),
    opId: claim.opId,
    controlTimeoutMs,
  };
  const status =
    claim.state === "stopping" ? await cancelSelfhostedOp(input) : await querySelfhostedOp(input);
  return connectedCommandProofFromStatus(status, observedAt);
}

export function connectedCommandProofFromStatus(
  status: OpStatus,
  observedAt: Date,
): ConnectedMachineBackgroundCommandProof | null {
  switch (status.state) {
    case OpState.OP_STATE_ACCEPTED:
    case OpState.OP_STATE_RUNNING:
      return null;
    case OpState.OP_STATE_COMPLETE: {
      const exit = status.exit;
      if (!exit) {
        throw new Error("Connected command completed without an exit record");
      }
      return connectedCommandExitProof(exit, observedAt);
    }
    case OpState.OP_STATE_LOST:
      return {
        outcome: "lost",
        exitCode: null,
        reason: connectedCommandLostReason(status.lostReason),
        observedAt,
      };
    default:
      throw new Error(`Connected command returned invalid op state ${status.state}`);
  }
}

/** The settlement reason of a connected command its runner reports lost. A
 *  value this release does not know (a newer runner's) is unspecified. */
export function connectedCommandLostReason(lostReason: OpLostReason): ConnectedCommandLossReason {
  switch (lostReason) {
    case OpLostReason.OP_LOST_REASON_EVICTED:
      return "op_lost_evicted";
    case OpLostReason.OP_LOST_REASON_AGENT_RESTARTED:
      return "op_lost_agent_restarted";
    case OpLostReason.OP_LOST_REASON_MACHINE_RESTARTED:
      return "op_lost_machine_restarted";
    default:
      return "op_lost_unspecified";
  }
}

async function deferConnectedCommandClaim(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  claim: ConnectedMachineBackgroundCommandClaim,
  outcome:
    | "provider_running"
    | "provider_offline"
    | "provider_unanswered"
    | "provider_error"
    | "settlement_failed",
): Promise<void> {
  const retryAfterMs = connectedCommandReconciliationRetryMs(
    claim.reconcileAttempts,
    settings.sandboxLeaseReaperPeriodMs,
  );
  try {
    if (
      !(await deferConnectedMachineBackgroundCommandReconciliation(db, {
        claim,
        outcome,
        retryAfterMs,
        // The runner reports the op again; until then nothing is due.
        leaveToRunner: outcome === "provider_unanswered",
      }))
    ) {
      throw new Error("Connected command defer lost its exact claim");
    }
    recordConnectedCommandReconciliation(observability, outcome);
  } catch (error) {
    recordConnectedCommandReconciliation(observability, "defer_failed");
    observability.warn("sandbox reaper: connected-command defer failed", {
      commandId: claim.commandId,
      error: errorMessage(error),
    });
  }
}

/** Tuples listed per sweep (random order, the next sweep lists again) and the
 * share of the reaper tick the probes may use, so the pass never crowds out
 * the orphan sweep and GC after it. A box the provider cannot yet prove gone is
 * re-probed on an exponential backoff instead of on every tick. */
const ENDED_EPOCH_BLOCKER_LIST_LIMIT = 200;
const ENDED_EPOCH_BLOCKER_SWEEP_BUDGET_MS = 60_000;
const ENDED_EPOCH_BLOCKER_BACKOFF_BASE_MS = 5 * 60_000;
const ENDED_EPOCH_BLOCKER_BACKOFF_MAX_MS = 6 * 60 * 60_000;

/** Per worker process: when each historical box may be probed again. */
export type EndedEpochProbeBackoff = Map<string, { failures: number; nextProbeAtMs: number }>;

/**
 * Settle open requests still recorded on a Modal box whose lease
 * epoch has ended (a legacy loss, or a cold commit that left them). Lease
 * succession alone proves nothing about the old box, so each exact tuple is
 * settled only after its historical sandbox is observed terminated. NotFound
 * is ambiguous here (deletion or a rotated Modal credential workspace) and,
 * like a running or unreachable box, keeps the rows for a later probe (with
 * backoff) or an operator.
 *
 * The same observation also ends a turn's wait on sandbox setup whose start
 * outcome is unknown: once the exact box all its setup ran on is terminated,
 * nothing it may have started can still run, so the turn's setup reruns its
 * idempotent preparation (`reconcileCompletedSandboxSetup`). A start that
 * failed before any process was recorded otherwise had nothing to exit and
 * stayed recovering forever.
 */
async function settleEndedEpochBlockers(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  inspectHistoricalModalSandbox: HistoricalModalSandboxLifecycleProbeFn,
  backoff: EndedEpochProbeBackoff,
): Promise<void> {
  // Same scope as the Modal orphan sweep: no Modal API calls from workers of
  // a deployment that never configured Modal.
  if (settings.sandboxBackend !== "modal" && !settings.modalTokenId && !settings.modalTokenSecret) {
    return;
  }
  const startedAtMs = Date.now();
  // One observation per box: several tuples and turns can name the same box.
  const observed = new Map<string, string>();
  const kept: Record<string, number> = {};
  /** The box's status, or null when it is backing off or the budget is spent. */
  async function observe(
    instanceId: string,
    details: Record<string, unknown>,
  ): Promise<string | null> {
    const known = observed.get(instanceId);
    if (known !== undefined) return known;
    const nowMs = Date.now();
    if ((backoff.get(instanceId)?.nextProbeAtMs ?? 0) > nowMs) return null;
    if (nowMs - startedAtMs >= ENDED_EPOCH_BLOCKER_SWEEP_BUDGET_MS) return null;
    let status: string;
    try {
      status = (
        await withRetainedProcessProbeTimeout(
          inspectHistoricalModalSandbox(settings, instanceId, null),
        )
      ).status;
    } catch (error) {
      status = error === RETAINED_PROCESS_PROBE_TIMEOUT ? "provider_timeout" : "error";
      observability.warn("sandbox reaper: ended-epoch box probe failed", {
        ...details,
        error: error === RETAINED_PROCESS_PROBE_TIMEOUT ? "provider_timeout" : errorMessage(error),
      });
    }
    observed.set(instanceId, status);
    if (status === "terminated") {
      backoff.delete(instanceId);
    } else {
      deferEndedEpochProbe(backoff, instanceId);
      kept[status] = (kept[status] ?? 0) + 1;
    }
    return status;
  }

  let tuples: Awaited<ReturnType<typeof listEndedEpochWorkspaceBlockers>>;
  try {
    tuples = await listEndedEpochWorkspaceBlockers(db, { limit: ENDED_EPOCH_BLOCKER_LIST_LIMIT });
  } catch (error) {
    observability.warn("sandbox reaper: ended-epoch blocker inventory failed", {
      error: errorMessage(error),
    });
    tuples = [];
  }
  for (const tuple of tuples) {
    const instanceId = tuple.lostInstanceId;
    const details = {
      workspaceId: tuple.workspaceId,
      sandboxGroupId: tuple.sandboxGroupId,
      lostEpoch: tuple.lostEpoch,
      instanceId,
    };
    try {
      const status = await observe(instanceId, details);
      if (status !== "terminated") continue;
      const settled = await settleEndedEpochWorkspaceBlockers(db, tuple);
      if (settled) {
        observability.info("sandbox reaper: settled blockers of an ended lease epoch", {
          ...details,
          ...settled,
        });
      }
    } catch (error) {
      observability.warn("sandbox reaper: ended-epoch blocker settlement failed", {
        ...details,
        error: errorMessage(error),
      });
    }
  }

  let setups: Awaited<ReturnType<typeof listEndedEpochSandboxSetupUncertainties>>;
  try {
    setups = await listEndedEpochSandboxSetupUncertainties(db, {
      limit: ENDED_EPOCH_BLOCKER_LIST_LIMIT,
    });
  } catch (error) {
    observability.warn("sandbox reaper: ended-epoch setup inventory failed", {
      error: errorMessage(error),
    });
    setups = [];
  }
  for (const setup of setups) {
    const instanceId = setup.box.providerInstanceId;
    // A turn whose reconciliation is refused on a terminated box (for example
    // an ancestor is paused) backs off by turn, so it never re-probes per tick.
    const turnKey = `setup:${setup.turnId}:${setup.attemptId}`;
    if ((backoff.get(turnKey)?.nextProbeAtMs ?? 0) > Date.now()) continue;
    const details = {
      workspaceId: setup.workspaceId,
      sessionId: setup.sessionId,
      turnId: setup.turnId,
      sandboxGroupId: setup.sandboxGroupId,
      lostEpoch: setup.box.leaseEpoch,
      instanceId,
    };
    try {
      const status = await observe(instanceId, details);
      if (status !== "terminated") continue;
      const { reconciled } = await reconcileCompletedSandboxSetup(db, {
        accountId: setup.accountId,
        workspaceId: setup.workspaceId,
        sessionId: setup.sessionId,
        turnId: setup.turnId,
        attemptId: setup.attemptId,
        terminatedBox: setup.box,
      });
      if (reconciled) {
        backoff.delete(turnKey);
        observability.info(
          "sandbox reaper: resumed a turn whose unknown setup ran on a terminated box",
          details,
        );
      } else {
        deferEndedEpochProbe(backoff, turnKey);
      }
    } catch (error) {
      deferEndedEpochProbe(backoff, turnKey);
      observability.warn("sandbox reaper: ended-epoch setup reconciliation failed", {
        ...details,
        error: errorMessage(error),
      });
    }
  }
  if (Object.keys(kept).length) {
    observability.info("sandbox reaper: ended-epoch blockers kept without terminal proof", kept);
  }
}

function deferEndedEpochProbe(backoff: EndedEpochProbeBackoff, key: string): void {
  const failures = (backoff.get(key)?.failures ?? 0) + 1;
  backoff.set(key, {
    failures,
    nextProbeAtMs:
      Date.now() +
      Math.min(
        ENDED_EPOCH_BLOCKER_BACKOFF_MAX_MS,
        ENDED_EPOCH_BLOCKER_BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 16),
      ),
  });
}

/** A failed direct wake falls back to the dispatcher; say so, so a broken
 * signaler does not silently turn every command wake into a 10 s one. */
function wakeSignalWarning(
  observability: ActivityServices["observability"],
  what: string,
): (error: unknown, wake: { sessionId: string; wakeRevision: number }) => void {
  return (error, wake) =>
    observability.warn(`sandbox reaper: ${what} wake signal failed; the dispatcher delivers it`, {
      sessionId: wake.sessionId,
      wakeRevision: wake.wakeRevision,
      error: errorMessage(error),
    });
}

async function reconcileTerminalRetainedProcesses(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  probe: RetainedProcessProbeFn,
  inspectHistoricalModalSandbox: HistoricalModalSandboxLifecycleProbeFn,
  bus: ActivityServices["bus"],
  wakeSessionWorkflow?: ActivityServices["wakeSessionWorkflow"],
): Promise<void> {
  const claimId = crypto.randomUUID();
  let claims: Awaited<ReturnType<typeof claimTerminalRetainedProcesses>>;
  try {
    claims = await claimTerminalRetainedProcesses(db, {
      claimId,
      limit: RETAINED_PROCESS_RECONCILIATION_LIMIT,
      claimTtlMs: RETAINED_PROCESS_RECONCILIATION_CLAIM_TTL_MS,
    });
  } catch (error) {
    recordRetainedProcessReconciliation(observability, "claim_failed");
    observability.warn("sandbox reaper: retained-process claim failed", {
      error: errorMessage(error),
    });
    return;
  }

  const drainBudget: RetainedProcessDrainBudget = {
    until: Date.now() + RETAINED_PROCESS_OUTPUT_DRAIN_SWEEP_BUDGET_MS,
  };
  // Boxes already retired as lost in this batch: their other commands were
  // settled by that same transaction and need no probe of their own.
  const lostBoxes = new Set<string>();
  for (const claim of claims) {
    let process = claim.process;
    if (lostBoxes.has(`${process.leaseId}:${process.leaseEpoch}:${process.providerInstanceId}`))
      continue;
    const expected = retainedProcessSettlementIdentity(process);
    let proof = retainedProcessReconciliationProof(process);
    // The exact current box itself answered NotFound to this probe: that is
    // loss proof for the whole box, not just this command.
    let wholeBoxGone = false;
    const processScope = {
      accountId: process.accountId,
      workspaceId: process.workspaceId,
      sessionId: process.sessionId,
      processId: process.id,
    };
    // Recover a yield whose observation failed before normal receipt adoption.
    // Do this before provider I/O: an unavailable observer must not fence every
    // subsequent turn. Physical retention and unknown outcome stay unchanged.
    if (
      process.ownerActorKind === "turn" &&
      process.providerBackend === "modal" &&
      !proof &&
      !claim.ownerState.startsWith("background_")
    ) {
      try {
        const command = await recoverManagedSessionBackgroundCommand(db, {
          ...processScope,
          expected,
          reconciliationClaimId: claim.claimId,
        });
        if (command) {
          claim.ownerState = `background_${command.state}`;
          recordRetainedProcessReconciliation(observability, "background_recovered");
        }
      } catch (error) {
        observability.warn("sandbox reaper: retained-command background recovery failed", {
          processId: process.id,
          error: errorMessage(error),
        });
      }
    }
    const storedCommandPersistence = retainedProviderCommandPersistence(
      db,
      processScope,
      bus ? (events) => bus.publish(process.workspaceId, process.sessionId, events) : undefined,
    );
    const commandPersistence = {
      ...storedCommandPersistence,
      requestCancellation: async (reason: "provider_deadline" | "explicit_stop") => {
        if (reason === "provider_deadline") {
          await requestRetainedProcessDeadlineCancellation(db, processScope);
          if (!(await storedCommandPersistence.cancellationRequested()))
            throw new Error(
              "Supervised deadline cancellation no longer owns its original rotating lease",
            );
        } else await storedCommandPersistence.requestCancellation(reason);
      },
    };
    if (proof && process.providerBackend === "modal") {
      try {
        const command = await commandPersistence.load();
        if (
          command?.kind === "modal-router-v1" &&
          command.supervision &&
          (!(await commandPersistence.loadSupervisionReceipt()) ||
            ![command.streams.stdout, command.streams.stderr].every(
              (stream) => stream.eof && stream.exitCode === 0,
            ))
        )
          proof = null;
      } catch {
        // An earlier terminal observation cannot make missing control/output
        // proof unreachable. Reprobe the original binding; DB remains the gate.
        proof = null;
      }
    }
    if (!proof) {
      let observation: RetainedProcessProbeResult | null = null;

      // Legacy rows created before provider bindings existed are adoptable only
      // when the exact historical sandbox resolves in the configured Modal
      // namespace. NotFound is ambiguous here: it can mean either deletion or
      // credential rotation, so it never creates ownership or loss proof.
      if (
        process.providerBackend === "modal" &&
        process.routeTargetId === null &&
        !process.providerBindingKey
      ) {
        try {
          const lifecycle = await withRetainedProcessProbeTimeout(
            inspectHistoricalModalSandbox(settings, process.providerInstanceId, null),
          );
          if (lifecycle.status === "not_found") {
            observation = {
              status: "deferred",
              reason: "provider_binding_missing",
            };
          } else {
            process = await bindRetainedProcessProviderIdentity(db, {
              accountId: process.accountId,
              workspaceId: process.workspaceId,
              sessionId: process.sessionId,
              processId: process.id,
              expected,
              claimId: claim.claimId,
              providerBindingKey: lifecycle.providerBindingKey,
              providerBinding: lifecycle.providerBinding,
            });
            recordRetainedProcessReconciliation(observability, "provider_binding_adopted");
            if (lifecycle.status === "terminated") {
              observation = {
                status: "proved",
                proof: {
                  outcome: "lost",
                  exitCode: null,
                  reason: "provider_instance_terminated",
                },
              };
            }
          }
        } catch (error) {
          observation = {
            status: "deferred",
            reason:
              error === RETAINED_PROCESS_PROBE_TIMEOUT ? "provider_timeout" : "provider_error",
          };
        }
      }

      if (
        observation?.status === "deferred" &&
        process.providerBackend === "modal" &&
        !process.providerBindingKey &&
        !process.deadlineCancellationRequestedAt
      ) {
        // An unbound historical command cannot be signalled safely. Still
        // record deadline intent when its lease matches: a failed observer
        // must not block capture until the provider expires.
        try {
          await requestRetainedProcessDeadlineCancellation(db, processScope);
        } catch (error) {
          observability.warn("sandbox reaper: legacy deadline cancellation intent failed", {
            processId: process.id,
            error: errorMessage(error),
          });
        }
      }

      if (observation === null) {
        const lease = await readLease(db, process.workspaceId, process.sandboxGroupId).catch(
          () => null,
        );
        const currentLeaseIdentityMatches =
          Boolean(lease) &&
          lease!.id === process.leaseId &&
          lease!.leaseEpoch === process.leaseEpoch &&
          lease!.backend === process.providerBackend &&
          lease!.instanceId === process.providerInstanceId &&
          process.routeTargetId === null;
        if (!currentLeaseIdentityMatches) {
          // The lease may already be cold or belong to a successor. Its current
          // resume envelope cannot interrogate the historical process, but a
          // bound process can safely inspect the exact old Modal sandbox id.
          if (process.providerBackend !== "modal" || process.routeTargetId !== null) {
            observation = { status: "deferred", reason: "identity_mismatch" };
          } else {
            try {
              const lifecycle = await withRetainedProcessProbeTimeout(
                inspectHistoricalModalSandbox(
                  settings,
                  process.providerInstanceId,
                  process.providerBindingKey,
                ),
              );
              observation =
                lifecycle.status === "not_found"
                  ? {
                      status: "proved",
                      proof: {
                        outcome: "lost",
                        exitCode: null,
                        reason: "provider_instance_not_found",
                      },
                    }
                  : lifecycle.status === "terminated"
                    ? {
                        status: "proved",
                        proof: {
                          outcome: "lost",
                          exitCode: null,
                          reason: "provider_instance_terminated",
                        },
                      }
                    : { status: "deferred", reason: "identity_mismatch" };
            } catch (error) {
              observation = {
                status: "deferred",
                reason:
                  error === RETAINED_PROCESS_PROBE_TIMEOUT ? "provider_timeout" : "provider_error",
              };
            }
          }
        } else if (isRetiredSandboxBackend(process.providerBackend)) {
          // Nothing can reach a box on a removed backend. Its command is lost
          // with the box once the box can no longer be running.
          try {
            const retired = await retiredBoxMayStillRunWriters(db, settings, {
              accountId: process.accountId,
              workspaceId: process.workspaceId,
              sandboxGroupId: process.sandboxGroupId,
              leaseEpoch: process.leaseEpoch,
              instanceId: process.providerInstanceId,
              backend: process.providerBackend,
            });
            wholeBoxGone = !retired.mayStillRun;
            observation = retired.mayStillRun
              ? { status: "deferred", reason: "provider_running" }
              : {
                  status: "proved",
                  proof: { outcome: "lost", exitCode: null, reason: "provider_instance_not_found" },
                };
          } catch (error) {
            observability.warn("sandbox reaper: retired-backend command check failed", {
              processId: process.id,
              providerBackend: process.providerBackend,
              error: errorMessage(error),
            });
            observation = { status: "deferred", reason: "provider_error" };
          }
        } else {
          try {
            const command = await commandPersistence.load();
            const supervised = command?.kind === "modal-router-v1" && Boolean(command.supervision);
            const supervisionMetric = (outcome: string) =>
              observability.incrementCounter({
                name: "opengeni_command_supervision_total",
                help: "Native retained command supervision reconciliation outcomes.",
                labels: { outcome },
              });
            if (
              supervised &&
              (lease!.rotationReason === "provider_deadline" ||
                claim.ownerState === "background_stopping")
            ) {
              await commandPersistence.requestCancellation(
                lease!.rotationReason === "provider_deadline"
                  ? "provider_deadline"
                  : "explicit_stop",
              );
              supervisionMetric("cancellation_intent");
            }
            // An unsupervised stopping command has no supervisor to cancel
            // through. Its persisted wrapper marker lets the cancelling probe
            // signal its process group, instead of only waiting for an exit
            // that a command ignoring INT/TERM may never make.
            const processGroupMarker =
              !supervised && claim.ownerState === "background_stopping"
                ? await getStoppingManagedCommandProcessGroupMarker(db, {
                    accountId: process.accountId,
                    workspaceId: process.workspaceId,
                    sessionId: process.sessionId,
                    retainedProcessId: process.id,
                  }).catch((error: unknown) => {
                    observability.warn(
                      "sandbox reaper: stopping command process-group marker unavailable",
                      { processId: process.id, error: errorMessage(error) },
                    );
                    return null;
                  })
                : null;
            const legacyDeadlineStop =
              lease!.rotationReason === "provider_deadline" &&
              !supervised &&
              !process.deadlineCancellationRequestedAt;
            const probeOutcome = await probe(
              settings,
              lease!,
              process,
              (claim.ownerState === "background_stopping" &&
                !process.deadlineCancellationRequestedAt) ||
                legacyDeadlineStop
                ? "cancel"
                : "observe",
              async (result, chunkId, stream, streamFidelity) => {
                if (
                  typeof result !== "string" ||
                  (!stream && isExecSessionLostBanner(result, process.providerSessionId))
                )
                  return;
                const events = await appendSessionCommandOutput(db, {
                  accountId: process.accountId,
                  workspaceId: process.workspaceId,
                  sessionId: process.sessionId,
                  commandId: process.id,
                  chunkId,
                  stream: stream ?? "stdout",
                  streamFidelity: streamFidelity ?? (stream ? "separate" : "merged"),
                  chunk: stream ? result : stripExecBanner(result),
                });
                if (events.length && bus)
                  await bus
                    .publish(process.workspaceId, process.sessionId, events)
                    .catch(() => undefined);
              },
              commandPersistence,
              drainBudget,
              processGroupMarker,
              process.purpose === "workspace_transfer"
                ? workspaceTransferSaveSettler(db, observability, process.workspaceId)
                : undefined,
            ).then(
              (value) => ({ ok: true as const, value }),
              (error: unknown) => ({ ok: false as const, error }),
            );
            // Legacy PTY input reserves Ctrl-C before the cancellation fence.
            // Non-PTY has no command signal in the Modal SDK: probe it without
            // injecting Ctrl-C as data, then fence and save after the grace.
            if (
              legacyDeadlineStop &&
              !(await requestRetainedProcessDeadlineCancellation(db, processScope))
            )
              throw new Error("Deadline cancellation no longer owns its rotating lease");
            if (!probeOutcome.ok) throw probeOutcome.error;
            observation = probeOutcome.value;
            wholeBoxGone =
              observation.status === "proved" &&
              observation.proof.outcome === "lost" &&
              observation.proof.reason === "provider_instance_not_found";
            if (supervised) {
              supervisionMetric(
                (await commandPersistence.loadSupervisionReceipt())
                  ? "proof_retained"
                  : "proof_missing",
              );
              if (observation.status === "deferred")
                supervisionMetric(
                  observation.reason === "provider_running"
                    ? "checkpoint_blocked"
                    : "provider_failure",
                );
            }
          } catch (error) {
            observability.warn("sandbox reaper: retained-process provider probe failed", {
              processId: process.id,
              providerBackend: process.providerBackend,
              error: errorMessage(error),
            });
            observation = { status: "deferred", reason: "provider_error" };
          }
        }
      }
      if (observation.status === "binding") {
        try {
          process = await bindRetainedProcessProviderIdentity(db, {
            accountId: process.accountId,
            workspaceId: process.workspaceId,
            sessionId: process.sessionId,
            processId: process.id,
            expected,
            claimId: claim.claimId,
            providerBindingKey: observation.providerBindingKey,
            providerBinding: observation.providerBinding,
          });
          recordRetainedProcessReconciliation(observability, "provider_binding_adopted");
          observation = { status: "deferred", reason: "provider_running" };
        } catch (error) {
          observability.warn("sandbox reaper: retained-process binding adoption failed", {
            processId: process.id,
            error: errorMessage(error),
          });
          observation = { status: "deferred", reason: "provider_error" };
        }
      }
      if (observation.status === "deferred") {
        if (observation.failure)
          warnRetainedProcessObservationFailure(observability, observation.failure, process);
        await deferRetainedProcessClaim(
          db,
          settings,
          observability,
          process,
          expected,
          claim.claimId,
          observation.reason,
          observation.outputBacklog === true,
          claim.ownerState === "background_stopping",
        );
        continue;
      }
      try {
        process = await recordRetainedProcessReconciliationProof(db, {
          accountId: process.accountId,
          workspaceId: process.workspaceId,
          sessionId: process.sessionId,
          processId: process.id,
          expected,
          claimId: claim.claimId,
          proof: observation.proof,
        });
        proof = observation.proof;
        recordRetainedProcessReconciliation(observability, `proof_${proof.outcome}`);
      } catch (error) {
        recordRetainedProcessReconciliation(observability, "proof_checkpoint_failed");
        warnRetainedProcessProofFailure(observability, error, process);
        continue;
      }
    }

    if (wholeBoxGone) {
      // Settle every blocker of the exact lost box in one transaction: all its
      // commands, open requests, PTYs and process holders, then cold the lease
      // and wake waiters. Settling one command per probe took a 20-per-sweep
      // queue 11 minutes for 35 commands in staging session 5040c525 and kept
      // the session waiting on a box that was already gone.
      // Commands of this box that a closed turn never adopted get their
      // session background record first, exactly as their own claim would
      // have, so the agent hears about them when the box settles below.
      const boxKey = `${process.leaseId}:${process.leaseEpoch}:${process.providerInstanceId}`;
      for (const other of claims) {
        const sibling = other.process;
        if (
          other === claim ||
          `${sibling.leaseId}:${sibling.leaseEpoch}:${sibling.providerInstanceId}` !== boxKey ||
          sibling.ownerActorKind !== "turn" ||
          sibling.providerBackend !== "modal" ||
          other.ownerState.startsWith("background_") ||
          retainedProcessReconciliationProof(sibling)
        )
          continue;
        try {
          await recoverManagedSessionBackgroundCommand(db, {
            accountId: sibling.accountId,
            workspaceId: sibling.workspaceId,
            sessionId: sibling.sessionId,
            processId: sibling.id,
            expected: retainedProcessSettlementIdentity(sibling),
            reconciliationClaimId: other.claimId,
          });
        } catch (error) {
          observability.warn("sandbox reaper: retained-command background recovery failed", {
            processId: sibling.id,
            error: errorMessage(error),
          });
        }
      }
      try {
        const marked = await markWarmLeaseInstanceLost(db, {
          accountId: process.accountId,
          workspaceId: process.workspaceId,
          sandboxGroupId: process.sandboxGroupId,
          expectedEpoch: process.leaseEpoch,
          expectedInstanceId: process.providerInstanceId,
          expectedBackend: process.providerBackend,
          providerMaxRemainingLifetimeMs: sandboxProviderMaxRemainingLifetimeMs(
            settings,
            process.providerBackend as Settings["sandboxBackend"],
          ),
        });
        if (marked.status === "marked") {
          lostBoxes.add(`${process.leaseId}:${process.leaseEpoch}:${process.providerInstanceId}`);
          recordRetainedProcessReconciliation(observability, "provider_lost_whole_box");
          if (marked.backgroundCommandEvents?.length) {
            await publishDurableSessionEvents(
              bus,
              process.workspaceId,
              marked.backgroundCommandEvents,
              (error) => {
                observability.warn("sandbox reaper: lost-box command event fanout failed", {
                  sandboxGroupId: process.sandboxGroupId,
                  error: errorMessage(error),
                });
              },
            );
          }
          await signalBackgroundCommandWakes(
            marked.backgroundCommandWakes,
            backgroundCommandWakeSender(wakeSessionWorkflow),
            { onError: wakeSignalWarning(observability, "lost-box command") },
          );
          continue;
        }
      } catch (error) {
        observability.warn("sandbox reaper: whole-box loss settlement failed", {
          processId: process.id,
          error: errorMessage(error),
        });
      }
      // Stale (a draining drain or another observer owns the box): fall back
      // to this command's own exact settlement below.
    }
    try {
      const settlement = await settleRetainedProcess(db, {
        accountId: process.accountId,
        workspaceId: process.workspaceId,
        sessionId: process.sessionId,
        processId: process.id,
        expected,
        reconciliationClaimId: claim.claimId,
        outcome: proof.outcome,
        exitCode: proof.exitCode,
        reason: proof.reason,
        idleGraceMs: settings.sandboxIdleGraceMs,
      });
      if (settlement.process.state === "active") {
        throw new Error("Retained-process reconciliation returned an active durable process");
      }
      if (settlement.backgroundCommandEvents.length > 0) {
        try {
          await bus.publish(
            process.workspaceId,
            process.sessionId,
            settlement.backgroundCommandEvents,
          );
        } catch (error) {
          observability.warn("sandbox reaper: retained-command event fanout failed", {
            processId: process.id,
            error: errorMessage(error),
          });
        }
      }
      await signalBackgroundCommandWakes(
        settlement.backgroundCommandWakes,
        backgroundCommandWakeSender(wakeSessionWorkflow),
        { onError: wakeSignalWarning(observability, "retained command") },
      );
      recordRetainedProcessReconciliation(observability, `settled_${proof.outcome}`);
    } catch (error) {
      recordRetainedProcessReconciliation(observability, "settlement_failed");
      warnRetainedProcessSettlementFailure(observability, error, process);
      await deferRetainedProcessClaim(
        db,
        settings,
        observability,
        process,
        expected,
        claim.claimId,
        "settlement_failed",
      );
    }
  }
}

/**
 * When the settled connected command is an internal workspace transfer job,
 * finish what the receipt it printed reports, through the same settlement a
 * request reading the job uses. Its directory on the machine is left to the
 * next request that reads it (the job already removed its signed
 * configuration and partial file); the reaper runs nothing on a person's own
 * machine. Best effort: a failure is logged and the save stays for a read.
 */
export async function settleConnectedWorkspaceTransfer(
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
  claim: Pick<
    ConnectedMachineBackgroundCommandClaim,
    "accountId" | "workspaceId" | "sessionId" | "commandId"
  >,
  settle: WorkspaceTransferSettler = workspaceTransferSaveSettler(
    db,
    observability,
    claim.workspaceId,
  ),
): Promise<void> {
  try {
    const output = await readWorkspaceTransferCommandOutput(db, {
      accountId: claim.accountId,
      workspaceId: claim.workspaceId,
      sessionId: claim.sessionId,
      commandId: claim.commandId,
    });
    if (output === null) return;
    // Only whole lines: a receipt line whose end has not arrived is no receipt.
    const receipts = parseWorkspaceTransferReceipts(output.slice(0, output.lastIndexOf("\n") + 1));
    if (receipts.length > 0) await settle(receipts);
  } catch (error) {
    observability.warn("sandbox reaper: connected workspace transfer settlement failed", {
      commandId: claim.commandId,
      error: errorMessage(error),
    });
  }
}

/**
 * Finishes the browser download saves that finished transfer jobs report,
 * through the same settlement a request that reads the job's result uses, so
 * a save nobody read does not stay dispatched. Returns the operation ids
 * whose job is settled (completed, or recorded as not matching its receipt)
 * and may be removed from the box; a receipt that belongs to no save is left
 * for the request that reads it.
 */
export function workspaceTransferSaveSettler(
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
  workspaceId: string,
): WorkspaceTransferSettler {
  return async (receipts) => {
    const settled: string[] = [];
    for (const receipt of receipts) {
      try {
        const result = await settleBrowserDownloadSaveFromImport(db, {
          workspaceId,
          operationId: receipt.operationId,
          receipt: {
            destinationPathSha256: receipt.destinationPathSha256,
            sizeBytes: receipt.sizeBytes,
            sha256: receipt.sha256,
          },
        });
        if (result.kind !== "not_a_dispatched_save") settled.push(receipt.operationId);
        recordRetainedProcessReconciliation(observability, `workspace_transfer_${result.kind}`);
      } catch (error) {
        observability.warn("sandbox reaper: workspace transfer receipt settlement failed", {
          operationId: receipt.operationId,
          error: errorMessage(error),
        });
      }
    }
    return settled;
  };
}

async function deferRetainedProcessClaim(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  process: SandboxRetainedProcess,
  expected: ReturnType<typeof retainedProcessSettlementIdentity>,
  claimId: string,
  outcome: RetainedProcessDeferralOutcome,
  outputBacklog = false,
  stopping = false,
): Promise<void> {
  const deferral = retainedProcessReconciliationDeferral(
    settings,
    process,
    outcome,
    outputBacklog,
    stopping,
  );
  try {
    // A healthy long-lived command can already be on a five-minute backoff
    // when rotation becomes due. Wake it at the lead boundary, then at the
    // reaper cadence, so observation does not consume the capture window.
    const lease =
      process.providerBackend === "modal" && process.routeTargetId === null
        ? await readLease(db, process.workspaceId, process.sandboxGroupId)
        : null;
    await deferRetainedProcessReconciliation(db, {
      accountId: process.accountId,
      workspaceId: process.workspaceId,
      sessionId: process.sessionId,
      processId: process.id,
      expected,
      claimId,
      outcome: deferral.durableOutcome,
      retryAfterMs: retainedProcessDeadlineRetryMs(process, lease, settings, deferral.retryAfterMs),
    });
    recordRetainedProcessReconciliation(observability, deferral.metricOutcome);
  } catch (error) {
    recordRetainedProcessReconciliation(observability, "defer_failed");
    observability.warn("sandbox reaper: retained-process defer failed", {
      processId: process.id,
      error: errorMessage(error),
    });
  }
}

type RetainedProcessDeferralOutcome =
  | Extract<RetainedProcessProbeResult, { status: "deferred" }>["reason"]
  | "settlement_failed";

export function retainedProcessReconciliationDeferral(
  settings: Pick<ActivityServices["settings"], "sandboxLeaseReaperPeriodMs">,
  process: Pick<SandboxRetainedProcess, "reconcileAttempts">,
  outcome: RetainedProcessDeferralOutcome,
  outputBacklog = false,
  /** A stop was requested: the command is expected to exit within seconds. */
  stopping = false,
): {
  durableOutcome: string;
  metricOutcome: RetainedProcessReconciliationOutcome;
  retryAfterMs: number;
  quarantined: boolean;
} {
  const bindingQuarantine =
    process.reconcileAttempts >= RETAINED_PROCESS_BINDING_QUARANTINE_AFTER_ATTEMPTS &&
    (outcome === "provider_binding_missing" ||
      outcome === "provider_binding_mismatch" ||
      outcome === "process_observation_unavailable");
  if (bindingQuarantine) {
    return {
      durableOutcome: `quarantined_${outcome}`,
      metricOutcome:
        outcome === "provider_binding_missing"
          ? "quarantined_binding_missing"
          : outcome === "provider_binding_mismatch"
            ? "quarantined_binding_mismatch"
            : "quarantined_process_observation_unavailable",
      retryAfterMs: RETAINED_PROCESS_BINDING_QUARANTINE_RETRY_MS,
      quarantined: true,
    };
  }
  const baseRetryMs = Math.max(settings.sandboxLeaseReaperPeriodMs, 30_000);
  // A backlog still being drained is progress, not an unhealthy provider, and
  // a stopped command that has not exited yet will within seconds:
  // come back at the reaper cadence, without backoff.
  const exponent =
    outcome === "provider_running" && (outputBacklog || stopping)
      ? 0
      : Math.min(4, Math.max(0, process.reconcileAttempts - 1));
  const retryAfterMs = Math.min(5 * 60_000, baseRetryMs * 2 ** exponent);
  return {
    durableOutcome: outcome,
    metricOutcome: outcome,
    retryAfterMs,
    quarantined: false,
  };
}

type RetainedProcessProbeClient = {
  backendId: string;
  resume?: (state: unknown) => Promise<unknown>;
  deserializeSessionState?: (state: Record<string, unknown>) => Promise<unknown>;
};

type RetainedProcessProbeSession = ProviderCommandSession & {
  acknowledgeCommandOutput?: (result: string) => Promise<void>;
  execCommand?: (args: {
    cmd: string;
    tty?: boolean;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
  }) => Promise<unknown>;
  writeStdin?: (args: {
    sessionId: number;
    chars: string;
    yieldTimeMs: number;
    maxOutputTokens: number;
  }) => Promise<unknown>;
};

const RETAINED_PROCESS_PROBE_TIMEOUT = Symbol("retained-process-provider-probe-timeout");

/** A command's exit is reported only after both output streams reach EOF, so a
 * finished command with a large backlog looks running until it is read. While a
 * backlog remains, keep reading within the per-claim and per-sweep budgets, so
 * it settles in this claim instead of one page per backoff step. Every page,
 * including `first`, is captured here. */
export async function drainRetainedCommandBacklog(
  session: RetainedProcessProbeSession,
  providerSessionId: number,
  first: unknown,
  capturePage: (value: unknown) => Promise<void>,
  budget?: RetainedProcessDrainBudget,
): Promise<RetainedProcessProbeResult> {
  // Measure before capture: capturing a byte-offset page consumes its receipt.
  let backlog = retainedBacklogRemains(session, first);
  await capturePage(first);
  let observation = classifyRetainedProcessPollResult(first, providerSessionId, session);
  if (typeof session.writeStdin !== "function") return observation;
  const until = Math.min(
    Date.now() + RETAINED_PROCESS_OUTPUT_DRAIN_BUDGET_MS,
    budget?.until ?? Number.POSITIVE_INFINITY,
  );
  for (
    let reads = 0;
    backlog &&
    observation.status === "deferred" &&
    observation.reason === "provider_running" &&
    reads < RETAINED_PROCESS_OUTPUT_DRAIN_MAX_READS &&
    Date.now() < until;
    reads++
  ) {
    let next: unknown;
    try {
      next = await withRetainedProcessProbeTimeout(
        session.writeStdin({
          sessionId: providerSessionId,
          chars: "",
          yieldTimeMs: 1_000,
          maxOutputTokens: 2_000,
        }),
      );
    } catch {
      // The observation already made stays authoritative; the next sweep
      // classifies any provider failure through the ordinary path.
      break;
    }
    backlog = retainedBacklogRemains(session, next);
    await capturePage(next);
    observation = classifyRetainedProcessPollResult(next, providerSessionId, session);
  }
  return backlog && observation.status === "deferred" && observation.reason === "provider_running"
    ? { ...observation, outputBacklog: true }
    : observation;
}

/** Whether a byte-offset page leaves a backlog worth reading now: the provider
 * reports the process exited but its output is not yet read to EOF, or a live
 * process produced a large page. Must run before the page is captured, which
 * consumes its receipt. Supervised commands are left to their proof path. */
function retainedBacklogRemains(session: RetainedProcessProbeSession, result: unknown): boolean {
  const page = session.getProviderCommandOutput?.(result);
  if (!page?.expected || page.command.kind !== "modal-router-v1") return false;
  if (page.command.supervision || page.exitCode !== null) return false;
  if (page.providerExited) return true;
  const { command, expected } = page;
  return (["stdout", "stderr"] as const).some(
    (stream) =>
      command.streams[stream].byteOffset - expected.streams[stream].byteOffset >=
      RETAINED_PROCESS_OUTPUT_BACKLOG_BYTES,
  );
}

async function withRetainedProcessProbeTimeout<T>(promise: Promise<T>, extraMs = 0): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(RETAINED_PROCESS_PROBE_TIMEOUT),
          RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS + extraMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Consumed SDK output cannot be polled again. Retain the receipt across
 * persistence retries in this worker; a worker crash remains unreplayable. */
const pendingRetainedProbeOutput = new Map<string, { result: unknown; chunkId: string }>();

export async function captureRetainedProbeOutput(
  processId: string,
  result: unknown,
  capture: (result: unknown, chunkId: string) => Promise<void>,
): Promise<void> {
  const pending = pendingRetainedProbeOutput.get(processId) ?? {
    result,
    chunkId: crypto.randomUUID(),
  };
  pendingRetainedProbeOutput.set(processId, pending);
  await capture(pending.result, pending.chunkId);
  pendingRetainedProbeOutput.delete(processId);
}

export async function probeRetainedProcessAtProvider(
  settings: ActivityServices["settings"],
  lease: LeaseSnapshot,
  process: SandboxRetainedProcess,
  mode: "observe" | "cancel" = "observe",
  captureOutput?: (
    result: unknown,
    chunkId: string,
    stream?: "stdout" | "stderr",
    streamFidelity?: "separate" | "merged",
  ) => Promise<void>,
  providerPersistence?: ProviderCommandPersistence,
  drainBudget?: RetainedProcessDrainBudget,
  processGroupMarker?: string | null,
  settleWorkspaceTransfers?: WorkspaceTransferSettler,
): Promise<RetainedProcessProbeResult> {
  if (
    lease.id !== process.leaseId ||
    lease.sandboxGroupId !== process.sandboxGroupId ||
    lease.leaseEpoch !== process.leaseEpoch ||
    lease.backend !== process.providerBackend ||
    lease.instanceId !== process.providerInstanceId ||
    !lease.resumeBackendId ||
    sandboxBackendForSdkBackendId(lease.resumeBackendId) !== process.providerBackend ||
    process.routeTargetId !== null
  ) {
    return { status: "deferred", reason: "identity_mismatch" };
  }
  if (!lease.resumeState) {
    return { status: "deferred", reason: "resume_state_missing" };
  }
  const pending = pendingRetainedProbeOutput.get(process.id);
  if (pending) {
    if (!captureOutput) throw new Error("Pending command output requires its persistence callback");
    await captureRetainedProbeOutput(process.id, pending.result, captureOutput);
    const pendingObservation = classifyRetainedProcessPollResult(
      pending.result,
      process.providerSessionId,
    );
    // Capture of a previous page must not consume the only deadline stop
    // attempt. Terminal proof needs no further provider call.
    if (mode !== "cancel" || pendingObservation.status === "proved") return pendingObservation;
  }
  const envelopeBackend = (lease.resumeState as { backendId?: unknown }).backendId;
  if (
    envelopeBackend !== undefined &&
    (typeof envelopeBackend !== "string" ||
      sandboxBackendForSdkBackendId(envelopeBackend) !== process.providerBackend)
  ) {
    return { status: "deferred", reason: "identity_mismatch" };
  }
  if (sandboxProviderInstanceIdFromEnvelope(lease.resumeState) !== process.providerInstanceId) {
    return { status: "deferred", reason: "identity_mismatch" };
  }

  let configuredModalBinding: Awaited<
    ReturnType<typeof resolveModalCheckpointProviderBinding>
  > | null = null;
  if (process.providerBackend === "modal" && process.providerBindingKey) {
    try {
      configuredModalBinding = await withRetainedProcessProbeTimeout(
        resolveModalCheckpointProviderBinding(settings),
      );
    } catch (error) {
      return {
        status: "deferred",
        reason: error === RETAINED_PROCESS_PROBE_TIMEOUT ? "provider_timeout" : "provider_error",
        failure: { stage: "binding", error },
      };
    }
    if (configuredModalBinding.key !== process.providerBindingKey) {
      return { status: "deferred", reason: "provider_binding_mismatch" };
    }
  }

  let client: RetainedProcessProbeClient | undefined;
  try {
    client = createSandboxClientForBackend(process.providerBackend as never, settings) as
      | RetainedProcessProbeClient
      | undefined;
  } catch (error) {
    return { status: "deferred", reason: "provider_error", failure: { stage: "client", error } };
  }
  if (
    !client ||
    sandboxBackendForSdkBackendId(client.backendId) !== process.providerBackend ||
    !client.resume
  ) {
    return { status: "deferred", reason: "backend_unsupported" };
  }
  const envelopeSessionState =
    (lease.resumeState as { sessionState?: unknown }).sessionState ?? lease.resumeState;
  let resumedState: unknown;
  try {
    resumedState = await deserializeSandboxSessionStateEnvelope(
      client as never,
      envelopeSessionState,
      process.providerInstanceId,
    );
  } catch (error) {
    return {
      status: "deferred",
      reason: "provider_error",
      failure: { stage: "deserialize", error },
    };
  }
  if (resumedState === undefined) {
    return { status: "deferred", reason: "resume_state_missing" };
  }

  let session: RetainedProcessProbeSession;
  try {
    const resumed = await withRetainedProcessProbeTimeout(
      resumeExactSandboxSession(
        client,
        process.providerBackend,
        resumedState,
        process.providerInstanceId,
      ),
    );
    session = resumed.session as RetainedProcessProbeSession;
  } catch (error) {
    if (error === RETAINED_PROCESS_PROBE_TIMEOUT) {
      return { status: "deferred", reason: "provider_timeout" };
    }
    if (isProviderSandboxNotFoundError(client.backendId, error)) {
      if (process.providerBackend === "modal" && !process.providerBindingKey) {
        return { status: "deferred", reason: "provider_binding_missing" };
      }
      return {
        status: "proved",
        proof: {
          outcome: "lost",
          exitCode: null,
          reason: "provider_instance_not_found",
        },
      };
    }
    return { status: "deferred", reason: "provider_error", failure: { stage: "resume", error } };
  }
  if (typeof session.writeStdin !== "function") {
    return { status: "deferred", reason: "backend_unsupported" };
  }
  let legacyPty = false;
  if (process.providerBackend === "modal") {
    let liveBinding: Awaited<ReturnType<typeof resolveModalCheckpointProviderBindingForSession>>;
    try {
      liveBinding = await withRetainedProcessProbeTimeout(
        resolveModalCheckpointProviderBindingForSession(settings, session),
      );
    } catch (error) {
      return {
        status: "deferred",
        reason: error === RETAINED_PROCESS_PROBE_TIMEOUT ? "provider_timeout" : "provider_error",
        failure: { stage: "binding", error },
      };
    }
    if (!process.providerBindingKey) {
      return {
        status: "binding",
        providerBindingKey: liveBinding.key,
        providerBinding: liveBinding.binding,
      };
    }
    if (
      liveBinding.key !== process.providerBindingKey ||
      configuredModalBinding?.key !== process.providerBindingKey
    ) {
      return { status: "deferred", reason: "provider_binding_mismatch" };
    }
    // Legacy SDK-local handles cannot be reconstructed. New commands carry
    // an opaque provider locator retained outside the sandbox's authority.
    const command = await providerPersistence?.load();
    if (!command || !providerPersistence || !session.bindProviderCommand)
      return { status: "deferred", reason: "process_observation_unavailable" };
    session.bindProviderCommand(process.providerSessionId, command, providerPersistence);
    legacyPty = command.pty === true;
  }
  const capturePage = async (value: unknown): Promise<void> => {
    if (!captureOutput) {
      if (session.getProviderCommandOutput?.(value))
        throw new Error("Provider command output requires durable capture before settlement");
      return;
    }
    if (session.getProviderCommandOutput?.(value)) {
      if (
        typeof value !== "string" ||
        !session.captureCommandOutput ||
        !(await session.captureCommandOutput(value))
      )
        throw new Error("Byte-offset output requires atomic capture before settlement");
      return;
    }
    await captureRetainedProbeOutput(process.id, value, captureOutput);
    if (typeof value === "string") await session.acknowledgeCommandOutput?.(value);
  };

  let result: unknown;
  try {
    const { supervisedCancelled, readWaitMs } = await stopRetainedProcessBeforeRead(session, {
      mode,
      providerSessionId: process.providerSessionId,
      providerDeadline: lease.rotationReason === "provider_deadline",
      processGroupMarker: processGroupMarker ?? null,
      budgetUntil: drainBudget?.until ?? Infinity,
    });
    result = await withRetainedProcessProbeTimeout(
      session.writeStdin({
        sessionId: process.providerSessionId,
        // Ctrl-C is a signal only through a PTY. For a non-PTY command it is
        // ordinary stdin data and can corrupt the command's input.
        chars:
          mode === "cancel" &&
          !supervisedCancelled &&
          (process.providerBackend !== "modal" || legacyPty)
            ? "\u0003"
            : "",
        yieldTimeMs: readWaitMs,
        maxOutputTokens: 2_000,
      }),
      readWaitMs - 1_000,
    );
  } catch (error) {
    if (error === RETAINED_PROCESS_PROBE_TIMEOUT) {
      return { status: "deferred", reason: "provider_timeout" };
    }
    if (isProviderSandboxGoneDuringRoutedOperation(client.backendId, error)) {
      if (process.providerBackend === "modal" && !process.providerBindingKey) {
        return { status: "deferred", reason: "provider_binding_missing" };
      }
      return {
        status: "proved",
        proof: {
          outcome: "lost",
          exitCode: null,
          reason: "provider_instance_not_found",
        },
      };
    }
    if (isProviderCommandObservationUnavailableError(error)) {
      // A forgotten exec/read failure is not sandbox loss. Keep the writer
      // until exact proof or the existing idle/deadline drain, and preserve
      // this diagnosis instead of repeatedly reporting an opaque provider error.
      return {
        status: "deferred",
        reason: "process_observation_unavailable",
        failure: { stage: "observation", error },
      };
    }
    return {
      status: "deferred",
      reason: "provider_error",
      failure: { stage: "observation", error },
    };
  }
  // Cancellation keeps draining with empty reads too: a stopped command's exit
  // is also reported only after its unread output reaches EOF.
  const observation = await drainRetainedCommandBacklog(
    session,
    process.providerSessionId,
    result,
    capturePage,
    drainBudget,
  );
  // A transfer job's process ended (exited, killed, contained or lost on a
  // box that still answers): finish what its finished jobs report and remove
  // what a job killed outright left behind (its signed configuration and
  // partial file), even when no request ever reads it again.
  if (
    observation.status === "proved" &&
    observation.proof.reason !== "provider_instance_not_found" &&
    process.purpose === "workspace_transfer" &&
    settleWorkspaceTransfers
  )
    await sweepWorkspaceTransferJobs(
      session,
      settleWorkspaceTransfers,
      process.transferPartialPath,
    );
  if (
    observation.status === "deferred" &&
    observation.reason === "provider_running" &&
    lease.rotationRequestedAt !== null &&
    mode !== "cancel" &&
    !process.cancellationRequestedAt &&
    legacyPty &&
    !(await providerPersistence
      ?.load()
      .then((command) => command?.kind === "modal-router-v1" && command.supervision))
  ) {
    // A background PTY cannot outlive the finite provider box. Interrupt only
    // this exact durable provider session after rotation admission is fenced;
    // settlement still requires an exit/loss banner on this or a later sweep.
    try {
      const interrupted = await withRetainedProcessProbeTimeout(
        session.writeStdin({
          sessionId: process.providerSessionId,
          chars: "\u0003",
          yieldTimeMs: 1_000,
          maxOutputTokens: 2_000,
        }),
      );
      await capturePage(interrupted);
      return classifyRetainedProcessPollResult(interrupted, process.providerSessionId, session);
    } catch (error) {
      if (isProviderSandboxGoneDuringRoutedOperation(client.backendId, error)) {
        if (process.providerBackend === "modal" && !process.providerBindingKey) {
          return { status: "deferred", reason: "provider_binding_missing" };
        }
        return {
          status: "proved",
          proof: {
            outcome: "lost",
            exitCode: null,
            reason: "provider_instance_not_found",
          },
        };
      }
      return {
        status: "deferred",
        reason: error === RETAINED_PROCESS_PROBE_TIMEOUT ? "provider_timeout" : "provider_error",
      };
    }
  }
  return observation;
}

/**
 * The stop a probe makes before its provider read, and how long that read may
 * wait for the stopped command to exit. A supervised command is cancelled
 * through its supervisor. An unsupervised one has no supervisor, and a non-PTY
 * command no provider signal, so in `cancel` mode its process group is stopped
 * in the box through the wrapper's persisted marker. Either stop is best
 * effort: the following read remains the only exit proof.
 */
export async function stopRetainedProcessBeforeRead(
  session: Pick<RetainedProcessProbeSession, "cancelSupervisedCommand" | "execCommand">,
  input: {
    mode: "observe" | "cancel";
    providerSessionId: number;
    providerDeadline: boolean;
    processGroupMarker: string | null;
    budgetUntil: number;
  },
): Promise<{ supervisedCancelled: boolean; groupStopped: boolean; readWaitMs: number }> {
  const supervisedCancelled =
    input.mode === "cancel" || input.providerDeadline
      ? ((await session.cancelSupervisedCommand?.(
          input.providerSessionId,
          input.providerDeadline ? "provider_deadline" : "explicit_stop",
        )) ?? false)
      : false;
  // The group stop can take its whole yield; skip it when that would overrun
  // the sweep's budget. The command stays stopping and the next sweep retries.
  const groupStopped =
    input.mode === "cancel" &&
    !supervisedCancelled &&
    input.processGroupMarker &&
    Date.now() + RETAINED_PROCESS_GROUP_STOP_YIELD_MS < input.budgetUntil
      ? await stopRetainedProcessGroup(session, input.processGroupMarker)
      : false;
  // A stopped command takes up to the supervisor's KILL escalation to exit.
  // Wait for it here, within the sweep's budget, so the stop settles now
  // instead of after a backoff; the read returns as soon as it exits.
  const readWaitMs =
    (supervisedCancelled || groupStopped) &&
    Date.now() + RETAINED_PROCESS_STOP_SETTLE_WAIT_MS < input.budgetUntil
      ? RETAINED_PROCESS_STOP_SETTLE_WAIT_MS
      : 1_000;
  return { supervisedCancelled, groupStopped, readWaitMs };
}

/**
 * Run the turn shell's token/PGID-guarded TERM/KILL helper for an unsupervised
 * command's process group, as a separate exec on the same box, with the same
 * TERM grace as a supervised stop. True only when the helper proves the group
 * absent (exit 0). A missing marker (the wrapper already exited, or never
 * recorded its group) is not a stop. Never exit proof: a malformed marker, a
 * missing exec surface, a timeout or any failure returns false, and the
 * caller's provider read still decides settlement.
 */
export async function stopRetainedProcessGroup(
  session: Pick<RetainedProcessProbeSession, "execCommand">,
  processGroupMarker: string,
): Promise<boolean> {
  if (!isTurnShellMarkerPath(processGroupMarker) || typeof session.execCommand !== "function")
    return false;
  try {
    const result = await withRetainedProcessProbeTimeout(
      session.execCommand({
        cmd: processGroupStopCommand(processGroupMarker, {
          termGraceMs: RETAINED_PROCESS_GROUP_TERM_GRACE_MS,
        }),
        tty: false,
        yieldTimeMs: RETAINED_PROCESS_GROUP_STOP_YIELD_MS,
        maxOutputTokens: 128,
      }),
      RETAINED_PROCESS_GROUP_STOP_YIELD_MS,
    );
    const exitCode = typeof result === "string" ? parseExecBannerExitCode(result) : null;
    return exitCode === PROCESS_GROUP_STOP_EXIT.stopped;
  } catch {
    return false;
  }
}

/** How long the in-box transfer sweep (and its follow-up removal) may take. */
const WORKSPACE_TRANSFER_SWEEP_YIELD_MS = 30_000;

/**
 * Run the transfer settle script on a box whose `workspace_transfer` process
 * just ended. It prints the receipt of each finished job and removes, after
 * proving each job's shell is gone, what jobs killed outright left behind (a
 * signed configuration, a partial file); running jobs are left alone. Each
 * receipt goes to `settle`, and the jobs it settled are then removed.
 * `partialPath` is the partial file the settled process's import recorded
 * with its custody: it is removed if that job is gone together with its
 * directory (the box lost its private directory). Best effort: any failure
 * leaves the jobs to the next settlement, the next launch's sweep or a later
 * read.
 */
export async function sweepWorkspaceTransferJobs(
  session: Pick<RetainedProcessProbeSession, "execCommand">,
  settle: WorkspaceTransferSettler,
  partialPath?: string | null,
): Promise<{ receipts: WorkspaceTransferReceipt[]; removed: string[] }> {
  const none = { receipts: [], removed: [] };
  if (typeof session.execCommand !== "function") return none;
  const run = (cmd: string) =>
    withRetainedProcessProbeTimeout(
      session.execCommand!({
        cmd,
        tty: false,
        yieldTimeMs: WORKSPACE_TRANSFER_SWEEP_YIELD_MS,
        maxOutputTokens: 16_000,
      }),
      WORKSPACE_TRANSFER_SWEEP_YIELD_MS + 5_000,
    );
  let receipts: WorkspaceTransferReceipt[];
  try {
    const output = await run(workspaceTransferSettleScript({ partialPath }));
    receipts = typeof output === "string" ? parseWorkspaceTransferReceipts(output) : [];
  } catch {
    return none;
  }
  if (receipts.length === 0) return { receipts, removed: [] };
  let removed: string[] = [];
  try {
    removed = await settle(receipts);
    if (removed.length > 0)
      await run(
        workspaceTransferRemoveScript(
          removed.map((operationId) => workspaceTransferDirectory("import", operationId)),
        ),
      );
  } catch {
    // The receipts stay in the box for the next settlement or read.
  }
  return { receipts, removed };
}

/** Classify only exact SDK control banners. Arbitrary output, malformed text,
 * and a running marker are observations to retry; none is physical exit proof. */
export function classifyRetainedProcessPollResult(
  result: unknown,
  providerSessionId: number,
  source?: object,
): RetainedProcessProbeResult {
  if (typeof result !== "string") {
    return { status: "deferred", reason: "provider_unknown" };
  }
  if (isExecSessionLostBanner(result, providerSessionId, source)) {
    return {
      status: "proved",
      proof: {
        outcome: "lost",
        exitCode: null,
        reason: "provider_session_lost_banner",
      },
    };
  }
  const exitCode = parseExecBannerExitCode(result);
  if (exitCode !== null) {
    return {
      status: "proved",
      proof: { outcome: "exited", exitCode, reason: "provider_exit_banner" },
    };
  }
  return {
    status: "deferred",
    reason: result.includes("Process running with session ID")
      ? "provider_running"
      : "provider_unknown",
  };
}

/**
 * The reaper-tick warm-meter pass (P2.1). Accrues warm-seconds for every WARM
 * viewer-only lease cross-workspace (the list fn excludes turn-held boxes — those
 * meter on the turn heartbeat). Returns the count accrued + the distinct
 * workspaces touched (so the force-drain pass only checks workspaces that have a
 * live warm box, not the whole fleet). Per-row best-effort: one row's metering
 * error must not abort the sweep.
 */
async function accrueWarmTick(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
): Promise<{
  accrued: number;
  workspaceIds: Set<string>;
  leases: MeterableWarmLease[];
  /** Whether `leases` is the complete warm-lease list (its read succeeded). */
  leasesRead: boolean;
}> {
  const workspaceIds = new Set<string>();
  let accrued = 0;
  let leases: MeterableWarmLease[] = [];
  try {
    leases = await listMeterableWarmLeases(db);
  } catch (error) {
    observability.warn("sandbox reaper: warm-lease read failed", {
      error: errorMessage(error),
    });
    return { accrued, workspaceIds, leases, leasesRead: false };
  }
  for (const lease of leases) {
    workspaceIds.add(lease.workspaceId);
  }
  // A sleeping box has nothing to meter until it wakes, yet each accrual
  // locks its lease row and commits. Staging held thousands of sleeping
  // boxes, so this pass committed hundreds of empty transactions a second.
  // One read per workspace finds them; a failed read meters as before.
  const asleep = await asleepMeteredWarmLeases(db, observability, leases);
  const due = leases.filter((lease) => !asleep.has(`${lease.workspaceId}:${lease.sandboxGroupId}`));
  await forEachWithConcurrency(due, SANDBOX_MAINTENANCE_ITEM_CONCURRENCY, async (lease) => {
    try {
      const rate =
        settings.sandboxWarmBillingMode === "usage_only"
          ? 0
          : sandboxWarmRateMicrosPerSecond(settings, lease.backend);
      const result = await accrueWarmSeconds(db, {
        accountId: lease.accountId,
        workspaceId: lease.workspaceId,
        sandboxGroupId: lease.sandboxGroupId,
        expectedEpoch: lease.leaseEpoch,
        warmRateMicrosPerSecond: rate,
        billingMode: settings.sandboxWarmBillingMode,
        subjectId: lease.sandboxGroupId,
      });
      if (result.accrued) {
        accrued += 1;
      }
      if (result.costMicros > 0 && settings.sandboxWarmBillingMode === "credits") {
        recordCreditMicros(observability, "usage", result.costMicros);
      }
    } catch (error) {
      observability.warn("sandbox reaper: warm-seconds accrual failed for lease", {
        workspaceId: lease.workspaceId,
        sandboxGroupId: lease.sandboxGroupId,
        error: errorMessage(error),
      });
    }
  });
  return { accrued, workspaceIds, leases, leasesRead: true };
}

/** `workspaceId:sandboxGroupId` of listed leases whose box sleeps, already metered. */
async function asleepMeteredWarmLeases(
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
  leases: readonly MeterableWarmLease[],
): Promise<Set<string>> {
  const byWorkspace = new Map<string, { accountId: string; sandboxGroupIds: string[] }>();
  for (const lease of leases) {
    const entry = byWorkspace.get(lease.workspaceId) ?? {
      accountId: lease.accountId,
      sandboxGroupIds: [],
    };
    entry.sandboxGroupIds.push(lease.sandboxGroupId);
    byWorkspace.set(lease.workspaceId, entry);
  }
  const asleep = new Set<string>();
  await forEachWithConcurrency(
    [...byWorkspace],
    SANDBOX_MAINTENANCE_ITEM_CONCURRENCY,
    async ([workspaceId, entry]) => {
      try {
        const groups = await listAsleepMeteredWarmLeaseGroups(db, {
          accountId: entry.accountId,
          workspaceId,
          sandboxGroupIds: entry.sandboxGroupIds,
        });
        for (const group of groups) asleep.add(`${workspaceId}:${group}`);
      } catch (error) {
        observability.warn("sandbox reaper: asleep warm-lease read failed", {
          workspaceId,
          error: errorMessage(error),
        });
      }
    },
  );
  return asleep;
}

/**
 * The reaper maintenance pass's read-only projections, for a reaper tick that
 * started no workflow because there was no work. Same gauges, same process:
 * the control worker both runs the cadence and polls the lifecycle queue.
 */
export async function refreshIdleSandboxReaperProjections(input: {
  db: ActivityServices["db"];
  settings: ActivityServices["settings"];
  observability: ActivityServices["observability"];
}): Promise<void> {
  await refreshQueueLeaseAndCreditGauges(input.db, input.settings, input.observability);
}

/**
 * Whether the Modal orphan sweep could act: the deployment uses Modal and its
 * app has an unfinished sandbox. Called only once the database checks found no
 * warm lease, so an empty listing is the sweep's complete, empty inventory and
 * is projected exactly as the sweep would project it.
 */
export async function modalOrphanSweepMayHaveWork(input: {
  settings: ActivityServices["settings"];
  observability: ActivityServices["observability"];
  hasRunningSandboxes?: (settings: ActivityServices["settings"]) => Promise<boolean>;
}): Promise<boolean> {
  const { settings, observability } = input;
  if (!modalOrphanSweepConfigured(settings)) return false;
  if (await (input.hasRunningSandboxes ?? modalAppHasRunningSandboxes)(settings)) return true;
  recordModalSandboxInventoryGauges(observability, {
    running: 0,
    unleased: 0,
    liveLeaseInstancesMissing: 0,
  });
  recordSandboxInventoryProjectionSuccess(observability, "modal_provider");
  return false;
}

function modalOrphanSweepConfigured(settings: ActivityServices["settings"]): boolean {
  return (
    settings.sandboxBackend === "modal" || !!settings.modalTokenId || !!settings.modalTokenSecret
  );
}

async function refreshQueueLeaseAndCreditGauges(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  /** The complete warm-lease list when the caller already read it. */
  warmLeases?: readonly MeterableWarmLease[],
): Promise<void> {
  await Promise.all([
    (async () => {
      try {
        recordTurnsQueuedGauge(observability, await countQueuedTurns(db));
      } catch (error) {
        observability.warn("sandbox reaper: queued-turn gauge refresh failed", {
          error: errorMessage(error),
        });
      }
    })(),
    (async () => {
      try {
        // One summary: the queued-turn hold split and the turns parked
        // waiting for subscription capacity (1485).
        const holds = await summarizeTurnHolds(db);
        recordQueuedTurnHoldGauges(observability, holds.queued);
        recordCapacityWaitingTurnGauges(observability, holds.capacityWaiting);
      } catch (error) {
        observability.warn("sandbox reaper: queued-turn hold gauge refresh failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })(),
    (async () => {
      try {
        // Null until the summary's runtime grant lands (1746): no gauge yet.
        const automations = await summarizeAutomationInventory(db);
        if (automations) recordAutomationInventoryGauges(observability, automations);
      } catch (error) {
        observability.warn("sandbox reaper: automation inventory gauge refresh failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })(),
    refreshSandboxInventoryGauge(observability, "leases", "sandbox-lease", async () => {
      recordSandboxLeaseGauges(observability, await countSandboxLeasesByLiveness(db));
    }),
    refreshSandboxInventoryGauge(
      observability,
      "checkpoint_artifacts",
      "checkpoint-artifact",
      async () => {
        recordSandboxCheckpointArtifactGauges(
          observability,
          await countSandboxCheckpointArtifactsByState(db),
        );
      },
    ),
    refreshSandboxInventoryGauge(
      observability,
      "recovery_observations",
      "recovery-observations",
      async () => {
        recordSandboxRecoveryObservationGauges(
          observability,
          await readRecentSandboxRecoveryObservations(db),
        );
      },
    ),
    refreshSandboxInventoryGauge(
      observability,
      "rotation_backlog",
      "rotation-backlog",
      async () => {
        recordSandboxRotationBacklogGauges(observability, await readSandboxRotationBacklog(db));
      },
    ),
    refreshSandboxInventoryGauge(
      observability,
      "checkpoint_staleness",
      "checkpoint-staleness",
      async () => {
        recordSandboxCheckpointStalenessGauges(
          observability,
          await readSandboxCheckpointStaleness(db),
        );
      },
    ),
    refreshSandboxInventoryGauge(
      observability,
      "retained_processes",
      "retained-process",
      async () => {
        recordRetainedProcessInventoryGauges(
          observability,
          await countActiveRetainedProcessesByOwnerState(db),
        );
      },
    ),
    refreshSandboxInventoryGauge(
      observability,
      "interaction_idle",
      "interaction-only-lease",
      async () => {
        recordInteractionOnlyLeaseGauges(
          observability,
          await countInteractionOnlyWarmLeasesByIdle(
            db,
            warmLeases ?? (await listMeterableWarmLeases(db)),
          ),
        );
      },
    ),
    refreshSandboxInventoryGauge(observability, "expired_drains", "expired-draining", async () => {
      recordExpiredDrainingSandboxLeaseGauges(
        observability,
        await countExpiredDrainingSandboxLeases(db),
      );
    }),
    (async () => {
      let accountIds: string[] = [];
      try {
        const balances = await listCreditBalancesByAccount(db);
        recordCreditBalanceGauges(observability, balances);
        accountIds = balances.map((balance) => balance.accountId);
      } catch (error) {
        observability.warn("sandbox reaper: credit-balance gauge refresh failed", {
          error: errorMessage(error),
        });
      }
      if (accountIds.length === 0) return;
      try {
        // A few random accounts per refresh: their kept ledger totals against
        // a recount, so drift shows up without reading the whole ledger.
        recordCreditLedgerTotalsCheck(
          observability,
          await checkCreditLedgerAccountTotals(db, sampleAccountIds(accountIds, 8)),
        );
      } catch (error) {
        observability.warn("sandbox reaper: credit ledger totals check failed", {
          error: errorMessage(error),
        });
      }
      try {
        // Likewise one bounded turn of a few random accounts: its kept turn
        // credit totals against the terminal trigger's full sum.
        recordSessionTurnCreditTotalsCheck(
          observability,
          await checkSessionTurnCreditTotals(db, sampleAccountIds(accountIds, 4)),
        );
      } catch (error) {
        recordSessionTurnCreditTotalsCheck(observability, null);
        observability.warn("sandbox reaper: session turn credit totals check failed", {
          error: errorMessage(error),
        });
      }
    })(),
    (async () => {
      try {
        recordActiveUserGauges(observability, await countActiveUsers(db));
      } catch (error) {
        observability.warn("sandbox reaper: active-user gauge refresh failed", {
          error: errorMessage(error),
        });
      }
    })(),
    (async () => {
      try {
        recordCreditGrantGauges(observability, await readCreditGrantTotals(db));
      } catch (error) {
        observability.warn("sandbox reaper: credit-grant gauge refresh failed", {
          error: errorMessage(error),
        });
      }
    })(),
    (async () => {
      recordVerifiedSignupTrialDeploymentFlagGauge(
        observability,
        settings.verifiedSignupTrialCreditsEnabled,
      );
      try {
        const trialSwitch = await readVerifiedSignupTrialSwitch(db);
        recordVerifiedSignupTrialSwitchGauge(observability, trialSwitch?.grantsEnabled === true);
      } catch (error) {
        observability.warn("sandbox reaper: trial-credit switch gauge refresh failed", {
          error: errorMessage(error),
        });
      }
    })(),
    (async () => {
      try {
        const signupsSwitch = await readManagedAuthNewSignupsSwitch(db);
        recordManagedAuthNewSignupsSwitchGauge(
          observability,
          signupsSwitch?.signupsEnabled !== false,
        );
      } catch (error) {
        observability.warn("sandbox reaper: new-signups switch gauge refresh failed", {
          error: errorMessage(error),
        });
      }
    })(),
  ]);
}

async function refreshSandboxInventoryGauge(
  observability: ActivityServices["observability"],
  domain: SandboxInventoryProjectionDomain,
  diagnosticName: string,
  refresh: () => Promise<void>,
): Promise<void> {
  try {
    await refresh();
    recordSandboxInventoryProjectionSuccess(observability, domain);
  } catch (error) {
    recordSandboxInventoryProjectionFailure(observability, domain);
    observability.warn(`sandbox reaper: ${diagnosticName} gauge refresh failed`, {
      error: errorMessage(error),
    });
  }
}

/**
 * The per-workspace warm-cap + force-drain pass (P2.1). For each workspace with a
 * live warm box, under the usage lock: if it is over its optional warm cap,
 * accelerate only holderless boxes to draining
 * (guarded turn_holders=0 — a paying turn is never killed). Returns the count of
 * viewer-only boxes force-drained. Per-workspace best-effort.
 */
async function forceDrainOverLimitWorkspaces(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  workspaceIds: Set<string>,
  observability: ActivityServices["observability"],
): Promise<number> {
  const enforceBalance = false;
  const cap = settings.sandboxMaxWarmSecondsPerWorkspace;
  let forceDrained = 0;
  await forEachWithConcurrency(
    [...workspaceIds],
    SANDBOX_MAINTENANCE_ITEM_CONCURRENCY,
    async (workspaceId) => {
      try {
        const result = await forceDrainOverLimitViewerOnlyBoxes(db, {
          workspaceId,
          enforceBalance,
          maxWarmSecondsPerWorkspace: cap,
          idleGraceMs: settings.sandboxIdleGraceMs,
        });
        if (result.overLimit && result.drained.length > 0) {
          forceDrained += result.drained.length;
          observability.info("sandbox reaper: force-drained viewer-only boxes (over limit)", {
            workspaceId,
            reason: result.reason,
            drained: result.drained.length,
          });
        }
      } catch (error) {
        observability.warn("sandbox reaper: force-drain check failed for workspace", {
          workspaceId,
          error: errorMessage(error),
        });
      }
    },
  );
  return forceDrained;
}

export async function reconcileModalProviderCreates(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  discover: typeof findModalProviderCreateReceipt = findModalProviderCreateReceipt,
): Promise<void> {
  if (settings.sandboxBackend !== "modal" && !settings.modalTokenId && !settings.modalTokenSecret)
    return;
  const candidates = await listPendingModalProviderCreates(db);
  await forEachWithConcurrency(candidates, 2, async (candidate) => {
    try {
      const { accountId } = await rlsContextForWorkspace(db, candidate.workspaceId);
      const identity = { ...candidate, accountId };
      const attempt = await claimModalProviderCreateRecovery(db, identity);
      if (!attempt) return;
      // Past the provider's maximum sandbox lifetime nothing from this create
      // can be running, so there is nothing left to discover.
      if (modalProviderCreateOutlivedProvider(attempt)) {
        const settled = await settleExpiredModalProviderCreate(db, { ...identity, attempt });
        if (settled) {
          recordModalProviderCreateRecovery(observability, "settled_expired");
          observability.warn(
            "sandbox reaper: settled a Modal create whose outcome stayed unknown past the provider's maximum sandbox lifetime",
            { ...candidate, operationId: attempt.operationId, startedAt: attempt.startedAt },
          );
        }
        return;
      }
      const instanceId = await discover(settings, attempt);
      if (!instanceId) {
        // Absence never settles an unknown dispatch; only the lifetime above does.
        recordModalProviderCreateRecovery(observability, "unresolved");
        return;
      }
      if (await recordRecoveredModalProviderCreate(db, { ...identity, attempt, instanceId })) {
        recordModalProviderCreateRecovery(observability, "recovered");
        observability.info("sandbox reaper: recovered Modal create receipt", {
          ...candidate,
          operationId: attempt.operationId,
          instanceId,
        });
      }
    } catch (error) {
      recordModalProviderCreateRecovery(observability, "unresolved");
      observability.warn("sandbox reaper: Modal create remains fenced pending discovery", {
        ...candidate,
        error: errorMessage(error),
      });
    }
  });
}

export function modalOrphanTerminationStillEligible(
  latest: Awaited<ReturnType<typeof listLiveModalSandboxLeaseAttributions>>,
  candidate: ModalOrphanSweepTermination,
): boolean {
  // The provider may have accepted a create whose reply has not arrived.
  // Before attribution, neither its ID nor its separately-applied tags are
  // available here. Postpone orphan deletion while any such owner exists;
  // age/absence cannot distinguish its provider from an abandoned one.
  if (latest.some((lease) => lease.liveness === "warming" && lease.instanceId === null)) {
    return false;
  }
  return modalOrphanCandidateStillUnowned(latest, candidate);
}

/** Live leases still WARM on an instance the complete listing did not show.
 * A draining lease legitimately loses its box mid-drain (capture, terminate,
 * then cold), and warming has not published a box yet, so only a warm lease
 * whose exact box is gone is a zombie. */
export function countWarmModalLeasesMissingInstance(
  latest: Awaited<ReturnType<typeof listLiveModalSandboxLeaseAttributions>>,
  missingInstanceIds: string[],
): number {
  return missingInstanceIds.filter((instanceId) =>
    latest.some((lease) => lease.liveness === "warm" && lease.instanceId === instanceId),
  ).length;
}

/** Whether no live lease owns the candidate box by exact instance or by its
 * attribution tags. Unlike termination eligibility this ignores the pending
 * create postponement: a postponed orphan is still running without a lease. */
export function modalOrphanCandidateStillUnowned(
  latest: Awaited<ReturnType<typeof listLiveModalSandboxLeaseAttributions>>,
  candidate: ModalOrphanSweepTermination,
): boolean {
  if (latest.some((lease) => lease.instanceId === candidate.sandboxId)) {
    return false;
  }

  const leaseId = candidate.tags.opengeni_lease_id;
  const workspaceId = candidate.tags.opengeni_workspace_id;
  const sandboxGroupId = candidate.tags.opengeni_sandbox_group_id;
  if (!leaseId || !workspaceId || !sandboxGroupId) {
    return true;
  }
  const activeAttribution = latest.find(
    (lease) =>
      lease.leaseId === leaseId &&
      lease.workspaceId === workspaceId &&
      lease.sandboxGroupId === sandboxGroupId,
  );
  return Boolean(
    !activeAttribution ||
    (activeAttribution.instanceId !== null && activeAttribution.instanceId !== candidate.sandboxId),
  );
}

/** How often one worker lists Opengeni compute for orphans. Orphans are
 * rare (a lost create answer, a failed cleanup, a crash), so a few minutes'
 * delay costs little and keeps the control service's listing off every 30 s maintenance tick. */
export const COMPUTE_ORPHAN_SWEEP_INTERVAL_MS = 5 * 60_000;
let lastComputeOrphanSweepAtMs = Number.NEGATIVE_INFINITY;
/** This worker's traversal of the control service's inventory, carried between passes. */
const computeOrphanSweepProgress = createComputeOrphanSweepProgress();
/** This worker's traversal of the stale-enrollment inventory, likewise. */
const staleComputeEnrollmentProgress = createComputeOrphanSweepProgress();

/** The most one compute orphan sweep may take: the stale-enrollment reconcile,
 * the control service's listing, every database check and revoke (lock waits included)
 * and every delete. It shares a five-minute maintenance activity with the
 * other sweeps; what it does not reach is the next sweep's. */
export const COMPUTE_ORPHAN_SWEEP_BUDGET_MS = 60_000;
/** The part of that budget the stale-enrollment reconcile may use, so the
 * listing sweep always keeps the rest. */
export const COMPUTE_STALE_ENROLLMENT_BUDGET_MS = 15_000;
/** The most one candidate's database work may take (lock waits included), so
 * a stuck one fails and sits out instead of holding a slot for the pass. */
export const COMPUTE_SWEEP_ITEM_DB_BUDGET_MS = 5_000;

/** The activity's cancellation, when this runs inside a Temporal activity. */
function activityCancellationSignal(): AbortSignal | undefined {
  try {
    return Context.current().cancellationSignal;
  } catch {
    return undefined;
  }
}

async function sweepComputeOrphansForConfiguredBackend(
  settings: ActivityServices["settings"],
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
): Promise<number> {
  const nowMs = Date.now();
  if (nowMs - lastComputeOrphanSweepAtMs < COMPUTE_ORPHAN_SWEEP_INTERVAL_MS) return 0;
  lastComputeOrphanSweepAtMs = nowMs;
  const cancellation = activityCancellationSignal();
  const budget = AbortSignal.timeout(COMPUTE_ORPHAN_SWEEP_BUDGET_MS);
  const signal = cancellation ? AbortSignal.any([budget, cancellation]) : budget;
  const bound = { deadlineAtMs: nowMs + COMPUTE_ORPHAN_SWEEP_BUDGET_MS, signal };
  /** One candidate's database work: its own short deadline inside the pass. */
  const itemBound = (outer: { deadlineAtMs: number; signal: AbortSignal }) => ({
    deadlineAtMs: Math.min(outer.deadlineAtMs, Date.now() + COMPUTE_SWEEP_ITEM_DB_BUDGET_MS),
    signal: outer.signal,
  });
  // Enrollments whose sandbox is already gone are not in any listing from the control service:
  // revoke them from Opengeni's own records, whether or not compute is still
  // configured. This uses only part of the budget, so the listing sweep runs too.
  const staleSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(COMPUTE_STALE_ENROLLMENT_BUDGET_MS),
  ]);
  const staleBound = {
    deadlineAtMs: Math.min(bound.deadlineAtMs, nowMs + COMPUTE_STALE_ENROLLMENT_BUDGET_MS),
    signal: staleSignal,
  };
  try {
    const stale = await reconcileStaleComputeEnrollments({
      list: async (after) => await listStaleComputeSandboxEnrollments(db, after, staleBound),
      revoke: async (candidate) =>
        await revokeStaleComputeSandboxEnrollment(db, candidate, itemBound(staleBound)),
      nowMs,
      signal: staleSignal,
      progress: staleComputeEnrollmentProgress,
    });
    for (const revoked of stale.revoked) {
      observability.warn("sandbox reaper: revoked stale compute sandbox enrollment", {
        ...revoked,
      });
    }
    if (stale.failed > 0) {
      observability.warn("sandbox reaper: stale compute enrollment revokes failed", {
        failed: stale.failed,
      });
    }
  } catch (error) {
    observability.warn("sandbox reaper: stale compute enrollment inventory failed", {
      error: errorMessage(error),
    });
  }
  if (!settings.computeApiUrl || !settings.computeApiKey || !settings.computeLinkUrl) return 0;
  if (signal.aborted) return 0;
  const result = await sweepComputeOrphans({
    // Short requests that all end with the budget: an unreachable control service or a
    // stalled delete must not hold up the rest of the maintenance pass.
    control: new ComputeControlClient({
      baseUrl: settings.computeApiUrl,
      apiKey: settings.computeApiKey,
      requestTimeoutMs: 20_000,
      maxAttempts: 2,
      signal,
    }),
    gateway: settings.computeLinkUrl,
    named: async (identity) => await computeSandboxNamed(db, identity, itemBound(bound)),
    // A sandbox every chat of which is archived has no use left: end its
    // group, and the drain deletes it as it does for a deleted chat.
    endIfUnused: async (identity) =>
      await endComputeGroupOfArchivedChats(db, identity, itemBound(bound)),
    revokeEnrollment: async (input) => {
      await revokeSandboxEnrollment(db, input, itemBound(bound));
    },
    nowMs,
    signal,
    progress: computeOrphanSweepProgress,
  });
  for (const deleted of result.deleted) {
    observability.warn("sandbox reaper: deleted compute orphan sandbox", { ...deleted });
  }
  for (const ended of result.ended) {
    observability.info("sandbox reaper: ending the compute sandbox of archived chats", {
      ...ended,
    });
  }
  if (result.examined > 0) {
    observability.info("sandbox reaper: compute orphan sweep completed", {
      examined: result.examined,
      deleted: result.deleted.length,
      ended: result.ended.length,
      failed: result.failed,
      stoppedEarly: signal.aborted,
    });
  }
  return result.deleted.length;
}

async function sweepModalOrphansForConfiguredBackend(
  settings: ActivityServices["settings"],
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
): Promise<number> {
  // Keep the provider-side sweep tightly scoped to deployments that have a Modal
  // app path configured. Local/docker-only workers should not attempt Modal API
  // calls just because modalAppName has a default.
  if (!modalOrphanSweepConfigured(settings)) {
    return 0;
  }
  let liveLeases: Awaited<ReturnType<typeof listLiveModalSandboxLeaseAttributions>>;
  try {
    liveLeases = await listLiveModalSandboxLeaseAttributions(db);
  } catch (error) {
    observability.warn("sandbox reaper: live Modal lease attribution read failed", {
      error: errorMessage(error),
    });
    return 0;
  }

  const result = await sweepModalOrphanSandboxes(settings, liveLeases, {
    revalidateTermination: async (candidate) => {
      const latest = await listLiveModalSandboxLeaseAttributions(db);
      return modalOrphanTerminationStillEligible(latest, candidate);
    },
  });
  // Only a complete listing is an inventory; a pass cut short by the
  // termination budget leaves the previous projection to age out as stale.
  // Re-read durable ownership after the listing so a lease that started or
  // finished while the app was being listed is not reported as a leak.
  if (result.inventory.complete) {
    try {
      const latest = await listLiveModalSandboxLeaseAttributions(db);
      recordModalSandboxInventoryGauges(observability, {
        running: result.inventory.running,
        unleased: result.inventory.unterminated.filter((candidate) =>
          modalOrphanCandidateStillUnowned(latest, candidate),
        ).length,
        liveLeaseInstancesMissing: countWarmModalLeasesMissingInstance(
          latest,
          result.inventory.missingLiveLeaseInstanceIds,
        ),
      });
      recordSandboxInventoryProjectionSuccess(observability, "modal_provider");
    } catch (error) {
      recordSandboxInventoryProjectionFailure(observability, "modal_provider");
      observability.warn("sandbox reaper: Modal inventory ownership re-read failed", {
        error: errorMessage(error),
      });
    }
  }
  for (const terminated of result.terminated) {
    observability.warn("sandbox reaper: terminated Modal orphan sandbox", {
      sandboxId: terminated.sandboxId,
      reason: terminated.reason,
      tags: JSON.stringify(terminated.tags),
    });
  }
  if (result.examined > 0) {
    observability.info("sandbox reaper: Modal orphan sweep completed", {
      examined: result.examined,
      terminated: result.terminated.length,
      skipped: result.skipped,
      appName: settings.modalAppName,
    });
  }
  return result.terminated.length;
}

/**
 * A capture claim whose owning worker disappeared must not fence a workspace
 * forever. The drain reaper reaches this seam only after every holder is gone.
 * It resumes the exact attributed provider without replacement and proves that
 * a no-op command can execute. This distinguishes typed provider loss from a
 * still-addressable instance; it does not prove that an old capture RPC has
 * stopped. The caller applies the provider's durable takeover policy and the
 * claim deadline. Ambiguity preserves the old claim and therefore the files.
 */
/** Whether a box on a removed backend may still be running open work: see
 * retiredSandboxBoxMayStillRunWriters. Bounded by the longest TTL the box
 * could have left after its last renewal by an older version. */
async function retiredBoxMayStillRunWriters(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    leaseEpoch: number;
    instanceId: string;
    backend: string;
  },
): Promise<{ mayStillRun: boolean }> {
  return await retiredSandboxBoxMayStillRunWriters(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sandboxGroupId: input.sandboxGroupId,
    expectedEpoch: input.leaseEpoch,
    expectedInstanceId: input.instanceId,
    maxLifetimeMs:
      sandboxProviderMaxRemainingLifetimeMs(
        settings,
        input.backend as Settings["sandboxBackend"],
      ) ?? RETIRED_OPENSANDBOX_MAX_TTL_SECONDS * 1000,
  });
}

async function probeDrainableProviderReadiness(
  settings: ActivityServices["settings"],
  lease: LeaseSnapshot,
): Promise<"ready" | "missing"> {
  if (!lease.instanceId || !lease.resumeState) {
    throw new Error("Expired workspace capture has no resumable provider identity");
  }
  const durableBackendId = (lease.resumeBackendId ?? lease.backend) as string;
  const backend = sandboxBackendForSdkBackendId(durableBackendId) ?? durableBackendId;
  let established: Awaited<ReturnType<typeof establishSandboxSessionFromEnvelope>>;
  try {
    established = await establishSandboxSessionFromEnvelope(settings, lease.resumeState, {
      sessionId: `sandbox-capture-recovery:${lease.sandboxGroupId}`,
      recovery: "resume-only",
      backendOverride: backend as never,
    });
  } catch (error) {
    // A removed backend's box is treated as missing only here, in the drain,
    // after retiredBoxMayStillRunWriters showed it can no longer run open work.
    if (isProviderSandboxNotFoundError(backend, error) || isRetiredSandboxBackendError(error))
      return "missing";
    throw error;
  }
  if (established.instanceId !== lease.instanceId) {
    throw new Error("Expired workspace capture resumed a different provider instance");
  }
  try {
    if (established.backendId === "modal") {
      await verifySandboxExecReadiness(established, RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS);
      return "ready";
    }
    const session = established.session as {
      exec?: (args: {
        cmd: string;
        yieldTimeMs?: number;
        maxOutputTokens?: number;
      }) => Promise<unknown>;
      execCommand?: (args: {
        cmd: string;
        yieldTimeMs?: number;
        maxOutputTokens?: number;
      }) => Promise<unknown>;
    };
    const run = session.exec ?? session.execCommand;
    if (!run) throw new Error("Expired workspace capture provider has no readiness command");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      run.call(session, {
        cmd: "true",
        yieldTimeMs: 1_000,
        maxOutputTokens: 1_000,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Expired workspace capture readiness probe timed out")),
          RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS,
        );
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (sandboxCommandStillRunning(result) || sandboxCommandExitCode(result) !== 0) {
      throw new Error("Expired workspace capture provider is not command-ready");
    }
    return "ready";
  } catch (error) {
    if (isProviderSandboxNotFoundError(backend, error)) return "missing";
    throw error;
  }
}

export type SandboxDrainReason =
  | "idle"
  | "provider_deadline"
  | "operator"
  | "teardown_claim"
  | "rotation_requested"
  | "group_end";

/** The bounded drain reason carried on `sandbox.box.terminated`: `group_end`
 * for a compute sandbox deleted without a capture because its group ended
 * (nothing was saved, so a chat that goes on starts on a new sandbox), the
 * lease's rotation reason when a rotation was requested, otherwise the
 * ordinary idle drain. A requested rotation without a recorded reason (legacy
 * rows) is reported as `rotation_requested` rather than guessed. */
export function sandboxDrainReason(
  lease: Pick<LeaseSnapshot, "rotationRequestedAt" | "rotationReason">,
  captureDisposition?: DrainCaptureDisposition,
): SandboxDrainReason {
  if (captureDisposition === "discard") return "group_end";
  if (lease.rotationRequestedAt === null) return "idle";
  return lease.rotationReason ?? "rotation_requested";
}

/**
 * Terminate one drainable box by id, then CAS its lease draining->cold under the
 * epoch fence. Returns true when the lease went cold (the box is ours to stop
 * and was stopped), false when a concurrent sweep / re-arm / newer epoch means
 * we must NOT stop it (provider terminate is skipped).
 *
 * The ordering is deliberately receipt-gated on BOTH ends:
 *   - BEFORE provider I/O: re-read the exact draining epoch and acquire/retain
 *     its durable capture/teardown claim. Before that claim an arrival may
 *     re-arm for availability; afterward every arrival waits and cannot race
 *     provider termination.
 *   - AFTER provider terminate: confirmDrainCold commits only the exact current
 *     capture id together with draining->cold. A miss means a recovery attempt
 *     or epoch already replaced this callback; it says nothing about provider
 *     liveness, so only that durable successor may reconcile and commit cold.
 */
async function terminateDrainableBox(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  row: ReapDrainable,
  observability: ActivityServices["observability"],
  terminateBox: TerminateBoxFn,
  probeDrainableProvider: DrainableProviderProbeFn,
  attempt: SandboxDrainCaptureAttempt,
  objectStorage: ObjectStorage | null,
  bus: ActivityServices["bus"] | null = null,
  wakeSessionWorkflow: ActivityServices["wakeSessionWorkflow"] | null = null,
  skip: SandboxDrainSkip = { reason: null, backend: null },
): Promise<boolean> {
  const skipWith = (reason: SandboxDrainSkipReason): false => {
    skip.reason = reason;
    return false;
  };
  // Resolve the account for the RLS-scoped confirmDrainCold (the global sweep
  // returns no account_id; the workspace->account map is the bootstrap read).
  const { accountId } = await rlsContextForWorkspace(db, row.workspaceId);

  // Re-read the lease for the resume envelope AND the pre-terminate CAS guard.
  const lease = await readLease(db, row.workspaceId, row.sandboxGroupId);
  if (!lease) {
    // Lease vanished (cold-reaped by a concurrent sweep). Nothing to stop.
    return skipWith("lease_gone");
  }
  skip.backend = (lease.resumeBackendId ?? lease.backend) as string;
  if (
    lease.liveness !== "draining" ||
    (lease.refcount !== 0 && !lease.unobservableCommandDrainIds?.length) ||
    lease.leaseEpoch !== row.leaseEpoch
  ) {
    // Re-armed (warm again) / a newer epoch / already drained by a concurrent
    // sweep. Skip — provider stop() must fire ONLY past the drain grace at
    // refcount=0 on the box we observed, never while a turn or viewer holds it.
    return skipWith("lease_changed");
  }

  const durableBackendId = (lease.resumeBackendId ?? lease.backend) as string;
  const backend = sandboxBackendForSdkBackendId(durableBackendId) ?? durableBackendId;
  skip.backend = backend;
  const managedProvider = backend !== "none" && backend !== "selfhosted";
  const capturePolicy = providerWorkspaceCapturePolicy(backend, lease.resumeState);
  if (managedProvider && !capturePolicy) {
    throw new Error(`sandbox backend ${backend} declares no workspace capture policy`);
  }
  if (capturePolicy?.liveInstance === "replaced") {
    throw new Error(
      `sandbox backend ${backend} workspace capture would replace the fenced live instance`,
    );
  }

  if (lease.instanceId && isRetiredSandboxBackend(backend)) {
    // Nothing can reach a box on a removed backend, so its absence proves
    // nothing. Its open work is settled only once it can no longer be running.
    const retired = await retiredBoxMayStillRunWriters(db, settings, {
      accountId,
      workspaceId: row.workspaceId,
      sandboxGroupId: row.sandboxGroupId,
      leaseEpoch: lease.leaseEpoch,
      instanceId: lease.instanceId,
      backend,
    });
    if (retired.mayStillRun) {
      skip.blocker = "retired_backend_box";
      return skipWith("mutation_in_progress");
    }
  }

  const captureTimeoutMs = attempt.captureTimeoutMs;
  const settlingInProcess =
    managedProvider && !lease.archiveCapture?.publishedAt
      ? sandboxDrainCaptureSettlingInProcess(lease)
      : null;
  const fallbackBesideRunningTar =
    settlingInProcess === "reduced_tar"
      ? sandboxDrainCaptureFallback(lease, settings, backend)
      : null;
  if (fallbackBesideRunningTar && !fallbackBesideRunningTar.abandonOnFailure) {
    // A reduced save outlived its hard bound and its tar is still reading in
    // the box. One fallback save at a time per lease: wait for it to return
    // rather than start a second tar. A drain that would stop the box after a
    // failed reduced save proceeds and stops it, which also ends the read; a
    // re-armed lease (no failures yet) takes a full snapshot as usual.
    throw new SandboxDrainRecoveryDeferredError(
      `sandbox ${row.sandboxGroupId} epoch ${row.leaseEpoch} still has a reduced workspace save running in this worker`,
    );
  }
  if (settlingInProcess === "capture") {
    // An earlier attempt's capture is still reading, publishing late, or
    // removing its spool in this worker. Leave its claim untouched and do not
    // start a second physical capture of the same workspace; a later retry
    // tears down from its published archive or, if it failed, captures anew.
    // An already published archive still resumes teardown immediately.
    throw new SandboxDrainRecoveryDeferredError(
      `sandbox ${row.sandboxGroupId} epoch ${row.leaseEpoch} still has a workspace capture settling in this worker`,
    );
  }
  let captureClaim:
    | NonNullable<
        Extract<Awaited<ReturnType<typeof claimWorkspaceArchiveCapture>>, { status: "claimed" }>
      >["claim"]
    | null = null;
  // The lease as the fresh capture claim wrote it, under its row lock.
  let captureClaimLease: LeaseSnapshot | null = null;
  let providerMissingBeforeCapture = false;
  let captureDisposition: DrainCaptureDisposition = "capture_required";
  // Set only for a fresh capture claim after repeated failures of this epoch.
  let drainFallback: SandboxDrainCaptureFallback | null = null;
  if (lease.instanceId && managedProvider) {
    if (lease.archiveCapture) {
      const priorCapture = lease.archiveCapture;
      const instanceId = lease.instanceId;
      if (priorCapture.publishedAt) {
        // Publication is an irreversible durable phase transition. The archive
        // already represents this exact fenced generation, so a crash/retry
        // resumes teardown immediately: no deadline wait, provider probe, claim
        // replacement, or duplicate snapshot request.
        captureClaim = {
          ...priorCapture,
          leaseId: lease.id,
          leaseEpoch: lease.leaseEpoch,
          instanceId,
          archiveGeneration: lease.archiveGeneration,
          archiveComplete: lease.archiveComplete,
        };
        captureDisposition = "archive_published";
      } else {
        if (
          priorCapture.operationId === attempt.operationId &&
          priorCapture.attempt >= attempt.attempt
        ) {
          // Never let an accepted duplicate/stale delivery complete the durable
          // child while its exact claim still fences the lease. Throwing asks
          // Temporal for a strictly newer attempt; an actually stale task token is
          // rejected by Temporal and cannot affect the workflow either way.
          throw new SandboxDrainRecoveryDeferredError(
            `sandbox ${row.sandboxGroupId} capture ${priorCapture.id} is owned by attempt ${priorCapture.attempt}`,
          );
        }
        const deadlineExpired = await workspaceArchiveCaptureDeadlineElapsed(db, {
          accountId,
          workspaceId: row.workspaceId,
          sandboxGroupId: row.sandboxGroupId,
          captureId: priorCapture.id,
          expectedEpoch: row.leaseEpoch,
          expectedInstanceId: instanceId,
        });
        const unpublishedWarmingProvider =
          backend === "modal" &&
          !sandboxProviderInstanceIdFromEnvelope(lease.resumeState, backend) &&
          lease.recovery.provider.status === "creating" &&
          lease.recovery.provider.instanceId === instanceId &&
          lease.recovery.workspace.status === "not_ready";
        // Temporal knows that the prior activity attempt is no longer accepted,
        // but it cannot generically cancel provider I/O. Immediate replacement is
        // legal only when BOTH the durable claim and the current adapter declare
        // takeover safety: either the same idempotent request, or an independently
        // repeatable read-only capture. A readiness probe alone never proves an
        // unrelated exclusive snapshot RPC has settled.
        const replace = async () =>
          await replaceWorkspaceArchiveCaptureAfterProof(db, {
            accountId,
            workspaceId: row.workspaceId,
            sandboxGroupId: row.sandboxGroupId,
            priorCaptureId: priorCapture.id,
            captureId: attempt.captureId,
            operationId: attempt.operationId,
            attempt: attempt.attempt,
            expectedEpoch: row.leaseEpoch,
            expectedInstanceId: instanceId,
            captureTimeoutMs,
          });

        // If no durable complete archive exists, replacement is safe only when
        // this exact provider can be recaptured. A typed missing provider before
        // the old deadline may mean the dead worker still holds the sole archive
        // bytes in memory, so preserve its callback until that bounded window.
        const currentTakeoverSafe =
          capturePolicy !== null && capturePolicy.takeover !== "exclusive";
        if (!lease.resumeState) {
          if (unpublishedWarmingProvider && priorCapture.takeoverSafe && currentTakeoverSafe) {
            const replacement = await replace();
            if (!replacement) {
              throw new SandboxDrainRecoveryDeferredError(
                `sandbox ${row.sandboxGroupId} capture ${priorCapture.id} changed during safe warming takeover`,
              );
            }
            captureClaim = replacement;
          } else {
            if (!deadlineExpired) {
              throw new SandboxDrainRecoveryDeferredError(
                `sandbox ${row.sandboxGroupId} capture ${priorCapture.id} is still within its recovery window`,
              );
            }
            if (!unpublishedWarmingProvider) {
              throw new SandboxDrainRecoveryDeferredError(
                `sandbox ${row.sandboxGroupId} capture ${priorCapture.id} has no resumable provider state`,
              );
            }
            // Legacy/unrelated owner on a never-published Modal warming box. Its
            // deadline elapsed and no user-visible workspace ever existed. Fence
            // the old callback before the by-id termination below.
            const replacement = await replace();
            if (!replacement) {
              throw new SandboxDrainRecoveryDeferredError(
                `sandbox ${row.sandboxGroupId} capture ${priorCapture.id} changed during warming takeover`,
              );
            }
            captureClaim = replacement;
          }
        } else if (priorCapture.takeoverSafe && currentTakeoverSafe) {
          // The stable lineage reuses the exact external idempotency key where
          // supported. Parallel-read adapters may instead recapture independently;
          // both cases preserve the addressed instance and cannot overlap writes.
          const replacement = await replace();
          if (!replacement) {
            throw new SandboxDrainRecoveryDeferredError(
              `sandbox ${row.sandboxGroupId} takeover-safe capture ${priorCapture.id} changed during takeover`,
            );
          }
          captureClaim = replacement;
        } else {
          if (!deadlineExpired) {
            throw new SandboxDrainRecoveryDeferredError(
              `sandbox ${row.sandboxGroupId} capture ${priorCapture.id} is still within its recovery window`,
            );
          }
          const providerState = await probeDrainableProvider(settings, lease);
          if (providerState === "missing") {
            // Take over on the DB clock before committing loss. This fences an
            // old teardown callback. Its provider-request lineage remains
            // durable so a verified late archive can still repair the cold row.
            const replacement = await replace();
            if (!replacement) {
              throw new SandboxDrainRecoveryDeferredError(
                `sandbox ${row.sandboxGroupId} capture ${priorCapture.id} changed during missing-provider takeover`,
              );
            }
            providerMissingBeforeCapture = true;
            captureClaim = replacement;
          } else {
            // An exclusive provider operation can outlive both its Temporal
            // activity and its diagnostic deadline. A live command channel says
            // nothing about whether that operation is still reading/pausing the
            // workspace. Keep the durable fence; an operator/provider-specific
            // receipt is required to resolve this deliberately fail-closed case.
            throw new SandboxDrainRecoveryDeferredError(
              `sandbox ${row.sandboxGroupId} exclusive capture ${priorCapture.id} remains ambiguous on a live provider`,
            );
          }
        }
      }
    } else {
      // Back off between full snapshots after settled failures of this epoch
      // instead of starting a new one on every retry.
      const backoffMs = sandboxDrainCaptureBackoffRemainingMs(lease, settings);
      if (backoffMs > 0) {
        throw new SandboxDrainCaptureBackoffError(
          `sandbox ${row.sandboxGroupId} epoch ${row.leaseEpoch} drain snapshot failed ` +
            `${lease.drainCaptureFailures?.count ?? 0} time(s); next attempt in ${backoffMs}ms`,
          backoffMs,
        );
      }
      const claimed = await claimWorkspaceArchiveCapture(db, {
        accountId,
        workspaceId: row.workspaceId,
        sandboxGroupId: row.sandboxGroupId,
        captureId: attempt.captureId,
        operationId: attempt.operationId,
        attempt: attempt.attempt,
        expectedEpoch: row.leaseEpoch,
        expectedInstanceId: lease.instanceId,
        liveness: "draining",
        captureTimeoutMs,
        minIntervalMs: 0,
        // A drain captures a Modal native snapshot of the paused box, or a
        // Docker host workspace after removing the exact container
        // (terminateProviderBox), so it may capture around a request whose
        // owner crashed. It terminates the box right after either way.
        pointInTimeCapture: providerDrainCaptureIsPointInTime(backend, lease.resumeState),
        // A compute sandbox whose group ended is deleted without a capture
        // (below), so a request a dead API process or worker left open on it
        // no longer keeps it running; the claim decides this under its lock.
        groupEndDiscard: backend === "compute",
        deadlineMandatoryCaptureLeadMs: sandboxDeadlineMandatoryCaptureLeadMs(settings),
        // An unknown-outcome setup request of a closed attempt never settles
        // on a live box; after the idle grace it no longer pins the drain.
        abandonedSetupCaptureAfterMs: Math.max(settings.sandboxIdleGraceMs, 60_000),
        providerReplaySafe: capturePolicy?.takeover === "same_request",
        takeoverSafe: capturePolicy !== null && capturePolicy.takeover !== "exclusive",
      });
      if (claimed.status === "claimed") {
        captureClaim = claimed.claim;
        captureClaimLease = claimed.lease;
        // The claim's own read: a re-arm or another worker's failure since the
        // sweep's read decides this attempt.
        drainFallback = sandboxDrainCaptureFallback(claimed.lease, settings, backend);
      } else if (claimed.status === "mutation_in_progress") {
        // An admission is normally authoritative proof that a provider
        // operation may still be running. It cannot, however, pin a draining
        // lease forever after the exact provider has disappeared. Probe the
        // attributed instance without replacement. Only typed NotFound permits
        // the cold commit to reject the exact stale admissions; a live or
        // ambiguous provider remains fenced for a later sweep.
        const providerState = await probeDrainableProvider(settings, lease);
        if (providerState !== "missing") {
          skip.blocker = claimed.blocker;
          if (claimed.admissionIds) skip.admissionIds = claimed.admissionIds;
          return skipWith("mutation_in_progress");
        }
        providerMissingBeforeCapture = true;
      } else if (claimed.status === "capture_in_progress") {
        // A legacy activity or a racing delivery installed the durable claim.
        // Its owner may still complete; this child remains the repair owner if
        // it does not. Completing here would recreate a schedule-sized gap.
        throw new SandboxDrainRecoveryDeferredError(
          `sandbox ${row.sandboxGroupId} acquired a concurrent capture owner`,
        );
      } else {
        return skipWith(claimed.status);
      }
    }
  }

  // A compute sandbox whose group ended (its chat or workspace was deleted) is
  // deleted without a capture: nothing will restore it, and compute's own
  // memory and disk were its persistence. The capture claim above still fences
  // new holders until the cold commit. A rotation always captures. The choice
  // reads the lease the claim itself returned under its row lock (a rotation
  // can commit between the read above and the claim, never after it, since the
  // claim fences every arrival), and the persist CAS below re-checks it under
  // the same lock before anything is deleted. The claim stamps its own
  // `teardown_claim` rotation, which is not a rotation of the workspace.
  // A request whose owner died (an API process during a rollout, a crashed
  // worker) does not hold the delete up: the claim was taken around it, and
  // the cold commit settles it only once the box is gone.
  const dispositionLease = captureClaimLease ?? lease;
  if (
    captureDisposition === "capture_required" &&
    captureClaim &&
    backend === "compute" &&
    dispositionLease.groupEndRequestedAt !== null &&
    (dispositionLease.rotationRequestedAt === null ||
      dispositionLease.rotationReason === "teardown_claim")
  ) {
    captureDisposition = "discard";
  }

  // The epoch-fenced PERSIST-onto-lease CAS the terminate seam calls AFTER it has
  // snapshotted the live box and BEFORE it terminates (sandbox-file-persistence).
  // Same exact lease/capture guard as confirmDrainCold. A stale capture owner or
  // newer epoch writes ZERO rows → wrote:false → the seam leaves the box RUNNING
  // and skips the cold-commit below.
  // `persisted` tracks whether a real archive landed on the lease this drain —
  // the durable sandbox.box.terminated event below carries it, so a "terminated
  // with NOTHING persisted" (box already dead at drain) is visible in the DB.
  let persisted = captureDisposition === "archive_published";
  let archiveRevision: string | null =
    captureDisposition === "archive_published"
      ? (lease.recovery.archive.current?.revision ?? null)
      : null;
  // Folders a reduced save published by this drain left out (by this attempt,
  // or by an earlier one whose late publication this attempt tears down from).
  const publishedArchive =
    captureDisposition === "archive_published" ? lease.recovery.archive.current : null;
  let savedOmittedPaths: string[] | undefined =
    publishedArchive?.version === 1 && publishedArchive.omittedPaths?.length
      ? publishedArchive.omittedPaths
      : undefined;
  // Bytes this drain's capture moves (box read, storage writes and reads),
  // reported once with its publication.
  const captureTransfer = createWorkspaceArchiveTransferTally();
  const persistArchive: PersistArchiveFn = async (
    archiveBase64: string | VerifiedHostWorkspaceArchive | StoredWorkspaceArchive | null,
    archiveMetadata?: WorkspaceArchiveDescriptor,
    _providerSession?: unknown,
    providerBinding?: Awaited<
      ReturnType<typeof resolveModalCheckpointProviderBindingForSession>
    > | null,
  ) => {
    // A live persistable provider must own the exact durable capture claim.
    // Without it we cannot prove that these bytes came from a provider that was
    // admission-fenced for the full pause/capture interval.
    if (!lease.instanceId || !captureClaim) {
      return { wrote: false, archiveRevision: null };
    }
    const archiveMetrics = runtimeMetricsHooksForObservability(observability);
    let checkpointArtifactId: string | null = null;
    if (
      typeof archiveBase64 === "string" &&
      archiveBase64 &&
      archiveMetadata?.version === 2 &&
      (archiveMetadata.provider === "modal_snapshot_filesystem" ||
        archiveMetadata.provider === "modal_snapshot_directory")
    ) {
      if (!providerBinding) {
        throw new Error("Modal native snapshot has no exact session provider identity");
      }
      const candidate = await registerSandboxCheckpointArtifact(db, {
        accountId,
        workspaceId: row.workspaceId,
        sandboxGroupId: row.sandboxGroupId,
        sourceLeaseId: lease.id,
        sourceLeaseEpoch: row.leaseEpoch,
        sourceInstanceId: lease.instanceId,
        sourceWorkspaceGeneration: captureClaim.workspaceGeneration,
        providerBindingKey: providerBinding.key,
        providerBinding: providerBinding.binding,
        workspaceArchive: archiveBase64,
        workspaceArchiveMeta: archiveMetadata,
      });
      checkpointArtifactId = candidate.id;
    }
    const baseInput = {
      accountId,
      workspaceId: row.workspaceId,
      sandboxGroupId: row.sandboxGroupId,
      expectedLeaseId: lease.id,
      expectedEpoch: row.leaseEpoch,
      expectedInstanceId: lease.instanceId,
      expectedWorkspaceGeneration: captureClaim.workspaceGeneration,
      captureId: captureClaim.id,
      providerRequestId: captureClaim.providerRequestId,
    };
    let result: Awaited<ReturnType<typeof persistDrainSnapshot>>;
    if (archiveBase64 === null) {
      const groupEndDiscard = captureDisposition === "discard";
      result = await persistDrainSnapshot(db, {
        ...baseInput,
        workspaceArchive: null,
        ...(groupEndDiscard ? { groupEndDiscard: true as const } : {}),
      });
      if (result.discardIneligible) {
        // A rotation or re-arm landed after the discard was chosen. Give the
        // claim back so the next sweep captures instead of deleting.
        await releaseWorkspaceArchiveCapture(db, {
          accountId,
          workspaceId: row.workspaceId,
          sandboxGroupId: row.sandboxGroupId,
          captureId: captureClaim.id,
          expectedEpoch: row.leaseEpoch,
          expectedInstanceId: lease.instanceId,
        });
        observability.info("sandbox reaper: group-end discard no longer eligible", {
          sandboxGroupId: row.sandboxGroupId,
          leaseEpoch: row.leaseEpoch,
        });
      }
    } else {
      if (!archiveMetadata) {
        throw new Error("Sandbox snapshot publication requires a verified archive descriptor");
      }
      const revalidated =
        typeof archiveBase64 === "object" && archiveBase64.kind === "stored_object"
          ? archiveBase64.revalidated
          : undefined;
      captureTransfer.sourceReadBytes += workspaceArchiveSourceReadBytes(
        archiveBase64,
        archiveMetadata,
      );
      try {
        const published = await putVersion1TarArchiveOrInline({
          backend: lease.backend,
          objectStorage,
          accountId,
          workspaceId: row.workspaceId,
          sandboxGroupId: row.sandboxGroupId,
          archive:
            typeof archiveBase64 === "object"
              ? archiveBase64
              : {
                  bytes: Buffer.from(archiveBase64, "base64"),
                  descriptor: archiveMetadata,
                  base64: archiveBase64,
                },
          metrics: archiveMetrics,
          tally: captureTransfer,
        });
        result = await persistWorkspaceArchiveCandidate({
          objectStorage,
          ...(published.workspaceArchiveRef && !revalidated
            ? { ref: published.workspaceArchiveRef }
            : {}),
          persist: () =>
            persistDrainSnapshot(db, {
              ...baseInput,
              workspaceArchiveMeta: archiveMetadata,
              ...(revalidated ? { revalidatedAt: revalidated.at } : {}),
              ...published,
              ...(checkpointArtifactId ? { checkpointArtifactId } : {}),
            }),
        });
      } finally {
        reportWorkspaceCaptureTransfer(
          archiveMetrics,
          { backend: lease.backend, operation: "drain" },
          captureTransfer,
        );
        observability.info("sandbox reaper: workspace capture transfer", {
          sandboxGroupId: row.sandboxGroupId,
          leaseEpoch: row.leaseEpoch,
          revalidated: Boolean(revalidated),
          ...captureTransfer,
        });
      }
    }
    if (!result.wrote && checkpointArtifactId) {
      await markSandboxCheckpointArtifactDeletePending(db, {
        accountId,
        workspaceId: row.workspaceId,
        artifactId: checkpointArtifactId,
        reason: "drain_snapshot_publication_fenced",
      }).catch(() => undefined);
    }
    if (result.wrote && archiveBase64 !== null) {
      persisted = true;
      archiveRevision = result.archiveRevision;
      savedOmittedPaths =
        archiveMetadata?.version === 1 && archiveMetadata.omittedPaths?.length
          ? archiveMetadata.omittedPaths
          : undefined;
    }
    return result;
  };

  // Resume-by-id -> verified capture -> persist-onto-lease -> provider
  // terminate. Persisting atomically hands any displaced provider snapshot to
  // the provider-bound artifact ledger; its global GC worker owns deletion.
  // Definitive NotFound before capture is a typed loss, not ordinary teardown
  // success: confirmDrainCold preserves any prior archive or marks recovery
  // unrecoverable when none exists. A genuine capture/resume failure leaves the
  // lease draining for a later sweep (NEVER terminate a box whose files we
  // could not capture). A persist CAS miss means the box was re-armed and left
  // running, so the cold commit is skipped.
  // A published capture retry skips persistence. Revalidate legacy containment
  // even on that path: stale enrollment is not native-supervisor exit proof.
  // Typed provider absence is independently fenced by the canonical loss commit.
  if (
    !providerMissingBeforeCapture &&
    backend === "modal" &&
    lease.instanceId &&
    !(await readWorkspaceArchiveCapturePreflight(db, {
      accountId,
      workspaceId: row.workspaceId,
      sandboxGroupId: row.sandboxGroupId,
      expectedEpoch: row.leaseEpoch,
      expectedInstanceId: lease.instanceId,
      liveness: "draining",
    }))
  ) {
    return skipWith("capture_preflight_fenced");
  }
  // Stamp the charge horizon after verified capture and immediately before
  // provider stop. Capture can fail and release its claim, allowing re-arm.
  // A retry after stop success cannot charge post-termination wall time.
  let stopCutoffMarked = false;
  const beforeProviderStop = async (): Promise<void> => {
    const cutoff = await markWarmBillingStopCutoff(db, {
      accountId,
      workspaceId: row.workspaceId,
      sandboxGroupId: row.sandboxGroupId,
      expectedEpoch: row.leaseEpoch,
    });
    if (!cutoff) throw new Error("sandbox stop cutoff was fenced before provider termination");
    stopCutoffMarked = true;
  };
  const termination: ProviderTerminationOutcome | boolean = providerMissingBeforeCapture
    ? { terminated: true, providerMissingBeforeCapture: true }
    : await terminateBox(
        settings,
        lease,
        observability,
        persistArchive,
        captureClaim?.providerRequestId ?? attempt.operationId,
        captureDisposition,
        capturePolicy,
        Boolean(objectStorage),
        async () => {
          if (!captureClaim || !lease.instanceId) return;
          // Releasing a failed capture exists so a waiting turn can re-arm the
          // intact box. When the box is already gone (a capture killed by the
          // provider deadline, for example) there is nothing to re-arm, and
          // the claim is the provider-request lineage that a sibling capture
          // of the same box, still reading in another worker, publishes
          // under. Releasing it there discarded complete captures as fenced
          // and lost the workspace. Keep it: the next sweep commits the loss
          // with the lineage as a late-capture receipt, and the sibling's
          // result publishes or repairs the cold row.
          let providerState: "ready" | "missing" | "unknown" = "unknown";
          try {
            providerState = await probeDrainableProvider(settings, lease);
          } catch {
            // Ambiguous: keep the existing release behaviour.
          }
          if (providerState === "missing") {
            observability.info("sandbox reaper: failed capture keeps its claim for a gone box", {
              sandboxLeaseKey: sandboxLeaseTelemetryKey(row.workspaceId, row.sandboxGroupId),
              backend,
              leaseEpoch: row.leaseEpoch,
            });
            return;
          }
          await releaseWorkspaceArchiveCapture(db, {
            accountId,
            workspaceId: row.workspaceId,
            sandboxGroupId: row.sandboxGroupId,
            captureId: captureClaim.id,
            expectedEpoch: row.leaseEpoch,
            expectedInstanceId: lease.instanceId,
            recordDrainCaptureFailure: true,
            // The count the database stored, so a fenced or no longer
            // draining release observes nothing.
            onDrainCaptureFailureCounted: (consecutiveFailures) =>
              recordSandboxDrainCaptureFailure(observability, { backend, consecutiveFailures }),
          });
        },
        row.workspaceId,
        beforeProviderStop,
        backend === "docker"
          ? async () => {
              if (!captureClaim || !lease.instanceId)
                throw new Error("Docker drain has no current claimed capture");
              return await verifyDockerDrainCaptureFence(db, {
                accountId,
                workspaceId: row.workspaceId,
                sandboxGroupId: row.sandboxGroupId,
                leaseId: lease.id,
                leaseEpoch: row.leaseEpoch,
                instanceId: lease.instanceId,
                workspaceGeneration: captureClaim.workspaceGeneration,
                captureId: captureClaim.id,
                providerRequestId: captureClaim.providerRequestId,
              });
            }
          : undefined,
        drainFallback,
        captureClaim && leaseUsesModalTar(backend, lease.resumeState)
          ? (session) =>
              startModalTarReader(
                db,
                accountId,
                row.workspaceId,
                lease,
                captureClaim!.id,
                session,
                objectStorage,
                {
                  metrics: runtimeMetricsHooksForObservability(observability),
                  tally: captureTransfer,
                },
              )
          : undefined,
      );
  const terminated = typeof termination === "boolean" ? termination : termination.terminated;
  if (!terminated) {
    return skipWith("not_terminated");
  }
  const captureAbandoned =
    typeof termination !== "boolean" && termination.captureAbandoned === true;

  // Self-hosted/none and an unassigned lease have no provider stop callback;
  // finish their usage at logical detach without touching customer compute.
  // A managed instance that was stopped without its callback must fail closed.
  // A box the drain stopped itself after failed saves ran until that stop.
  // A box already gone before an attempt resuming a published (or discarded)
  // teardown was never stopped by it. An earlier attempt usually stamped the
  // stop cutoff right before its unconfirmed stop: charge up to that cutoff,
  // like any stop. Without one, like a loss before capture, its unknown end is
  // not charged. Requiring this attempt's own cutoff threw on every reaper
  // tick and kept the lease draining for good.
  const providerGoneBeforeStop =
    typeof termination !== "boolean" && termination.providerGoneBeforeStop === true;
  const goneWithRecordedCutoff = providerGoneBeforeStop && leaseHasWarmBillingStopCutoff(lease);
  const providerMissingDuringStop =
    providerMissingBeforeCapture ||
    (typeof termination !== "boolean" &&
      ((termination.providerMissingBeforeCapture && !captureAbandoned) ||
        (providerGoneBeforeStop && !goneWithRecordedCutoff)));
  if (!stopCutoffMarked && !providerMissingDuringStop && !goneWithRecordedCutoff) {
    if (managedProvider && lease.instanceId) {
      throw new Error("managed sandbox stopped without a warm usage cutoff");
    }
    await beforeProviderStop();
  }

  // Stop was confirmed but the lease is not cold yet. This final epoch-fenced
  // tick settles the interval since the last heartbeat/reaper sweep, including
  // a box drained before its first periodic tick. If settlement fails, keep
  // the draining receipt for retry instead of silently losing the charge.
  const finalRate =
    settings.sandboxWarmBillingMode === "usage_only"
      ? 0
      : sandboxWarmRateMicrosPerSecond(settings, backend);
  if (!providerMissingDuringStop) {
    const finalTick = await accrueWarmSeconds(db, {
      accountId,
      workspaceId: row.workspaceId,
      sandboxGroupId: row.sandboxGroupId,
      expectedEpoch: row.leaseEpoch,
      warmRateMicrosPerSecond: finalRate,
      billingMode: settings.sandboxWarmBillingMode,
      finalDrain: true,
    });
    if (finalTick.costMicros > 0 && settings.sandboxWarmBillingMode === "credits") {
      recordCreditMicros(observability, "usage", finalTick.costMicros);
    }
  }

  const providerMissing =
    providerMissingBeforeCapture ||
    (typeof termination === "boolean" ? false : termination.providerMissingBeforeCapture);
  // The last good save's time: changes after it were not kept.
  const unsavedSince = captureAbandoned
    ? (lease.recovery.archive.current?.capturedAt ?? null)
    : undefined;
  // Durable termination record (sandbox-file-persistence observability): who
  // ended this box and whether its /workspace was captured first, appended to
  // every session sharing the group's box.
  const terminatedEventPayload = {
    actor: "reaper",
    persisted,
    archiveRevision,
    instanceId: lease.instanceId,
    providerMissingBeforeCapture: providerMissing,
    // Why the box drained: the lease's bounded rotation reason when one
    // was requested (provider deadline, operator/image conflict, teardown
    // claim), otherwise the ordinary idle drain. Additive diagnostic
    // fact; no identifiers beyond the ones already carried above.
    drainReason: sandboxDrainReason(lease, captureDisposition),
    // False when only the lease drained and no box was stopped (a
    // Connected Machine keeps running), so chats aren't told it stopped.
    providerStopped:
      managedProvider && lease.backend !== "selfhosted" && lease.resumeBackendId !== "selfhosted",
    // Shown to the people in the chat: a save without rebuildable
    // folders, or a box stopped after its saves kept failing, with the
    // time of its last good save (changes after it were not kept).
    ...(savedOmittedPaths ? { omittedPaths: savedOmittedPaths } : {}),
    ...(captureAbandoned ? { captureAbandoned: true, unsavedSince } : {}),
  };
  // The authoritative commit clears the durable capture/teardown claim together
  // with draining->cold. Until this succeeds, arrivals remain fenced by that
  // exact claim; a timestamp or a failed provider call can never reopen a box
  // while termination may still be in flight.
  const {
    wentCold,
    unpublishedProviderLost,
    backgroundCommandEvents,
    backgroundCommandWakes,
    capturePublishedBeforeStop,
  } = await confirmDrainCold(db, {
    accountId,
    workspaceId: row.workspaceId,
    sandboxGroupId: row.sandboxGroupId,
    expectedEpoch: row.leaseEpoch,
    ...(captureClaim ? { expectedCaptureId: captureClaim.id } : {}),
    providerMissingBeforeCapture: providerMissing,
    // A box the drain stopped itself tells the people in the chat in the
    // same commit that records the loss, so the later restore can rely on
    // that notice instead of announcing the loss a second time.
    ...(captureAbandoned
      ? {
          captureAbandoned: true,
          captureAbandonedNotice: {
            unsavedSince: unsavedSince ?? null,
            payload: terminatedEventPayload,
          },
        }
      : {}),
    ...(providerMissing
      ? {
          providerMaxRemainingLifetimeMs: sandboxProviderMaxRemainingLifetimeMs(
            settings,
            backend as Settings["sandboxBackend"],
          ),
        }
      : {}),
    idleCommandContainmentMs: settings.sandboxIdleCommandContainmentMs,
    // Mirrors terminateProviderBox: a selfhosted machine is never stopped.
    providerStopped:
      managedProvider && lease.backend !== "selfhosted" && lease.resumeBackendId !== "selfhosted",
  });
  // The command terminal events and agent inputs are already durable in the
  // cold commit; this is only best-effort live fanout.
  await publishDurableSessionEvents(bus, row.workspaceId, backgroundCommandEvents, (error) => {
    observability.warn("sandbox reaper: contained command event fanout failed", {
      sandboxGroupId: row.sandboxGroupId,
      error: errorMessage(error),
    });
  });
  await signalBackgroundCommandWakes(
    backgroundCommandWakes,
    backgroundCommandWakeSender(wakeSessionWorkflow),
    { onError: wakeSignalWarning(observability, "contained command") },
  );
  if (wentCold) {
    if (providerGoneBeforeStop) {
      recordSandboxProviderGoneAfterSave(observability, backend);
    }
    // Only the exact successful cold commit counts provider loss. A missing
    // probe, a stale capture, a failed commit, or a retried child is not another
    // observed loss. Keep this outside the best-effort session event writer.
    // An unpublished warming replacement (its creator died before warm
    // publication) held no workspace; its absence is not a capture loss.
    // A box the drain stopped itself is counted by its fallback metric.
    if (providerMissing && !unpublishedProviderLost && !captureAbandoned) {
      recordSandboxProviderMissingBeforeCapture(observability, backend);
    }
    // A save of this claim that published just before the stop made it an
    // ordinary saved teardown (the cold commit decided that under its lock).
    const abandonedForGood = captureAbandoned && !capturePublishedBeforeStop;
    if (abandonedForGood) {
      recordSandboxDrainCaptureFallback(observability, { backend, outcome: "abandoned" });
      observability.warn(
        "sandbox reaper: drain saves kept failing — stopped the box without a new save",
        {
          sandboxGroupId: row.sandboxGroupId,
          leaseEpoch: row.leaseEpoch,
          backend,
          instanceId: lease.instanceId,
          consecutiveFailures: lease.drainCaptureFailures?.count ?? 0,
          lastSavedAt: unsavedSince ?? null,
        },
      );
    }
    if (lease.unobservableCommandDrainIds?.length) {
      recordSandboxCommandContainment(
        observability,
        providerMissing && !capturePublishedBeforeStop ? "provider_missing" : "contained",
      );
    }
    // Best-effort: attribution must never affect the drain outcome. A box the
    // drain stopped itself already has its record from the cold commit.
    try {
      if (!abandonedForGood) {
        const {
          captureAbandoned: _abandoned,
          unsavedSince: _unsavedSince,
          omittedPaths: _omittedPaths,
          ...savedPayload
        } = terminatedEventPayload as typeof terminatedEventPayload & {
          captureAbandoned?: true;
          unsavedSince?: string | null;
          omittedPaths?: string[];
        };
        await appendSessionEventToSandboxGroup(db, row.workspaceId, row.sandboxGroupId, {
          type: "sandbox.box.terminated",
          payload: capturePublishedBeforeStop
            ? {
                ...savedPayload,
                persisted: true,
                archiveRevision: capturePublishedBeforeStop.archiveRevision,
                providerMissingBeforeCapture: false,
                // The save that landed is the one the chat is told about.
                ...(capturePublishedBeforeStop.omittedPaths
                  ? { omittedPaths: capturePublishedBeforeStop.omittedPaths }
                  : {}),
              }
            : terminatedEventPayload,
        });
      }
    } catch (eventError) {
      observability.warn(
        "sandbox reaper: box-terminated event write failed (drain outcome unaffected)",
        {
          sandboxGroupId: row.sandboxGroupId,
          leaseEpoch: row.leaseEpoch,
          backend: lease.backend,
          instanceId: lease.instanceId,
          error: errorMessage(eventError),
        },
      );
    }
  }
  return wentCold || skipWith("cold_commit_fenced");
}

// The persist-capable slice of a live provider session. persistWorkspace()
// snapshots /workspace (snapshot_filesystem → a Modal snapshot-ref; tar → a tar
// archive) and returns the archive bytes. The session also carries the Modal SDK
// client used to bind the snapshot receipt to the exact provider namespace.
type PersistableSession = {
  state?: { workspacePersistence?: unknown };
  persistWorkspace?: (options?: { requestId: string }) => Promise<Uint8Array | undefined>;
  runPreStopHooks?: () => Promise<void>;
  preStop?: (options?: { reason?: string }) => Promise<void>;
  stop?: (options?: { reason?: string }) => Promise<void>;
  shutdown?: (options?: { reason?: string }) => Promise<void>;
  delete?: (options?: { reason?: string }) => Promise<void>;
  close?: () => Promise<void>;
};

function providerDrainLogIdentity(
  lease: LeaseSnapshot,
  backend: string,
): {
  leaseId: string;
  sandboxGroupId: string;
  leaseEpoch: number;
  backend: string;
  instanceId: string | null;
} {
  return {
    leaseId: lease.id,
    sandboxGroupId: lease.sandboxGroupId,
    leaseEpoch: lease.leaseEpoch,
    backend,
    instanceId: lease.instanceId,
  };
}

/**
 * Resume/attach the box by id, PERSIST its /workspace, fold the snapshot onto the
 * lease under the epoch fence, hand the superseded snapshot to durable GC, THEN
 * terminate. Resumes DIRECTLY (no cold-restore fallback) so a gone box is a clean
 * no-op, never a wasteful create-then-kill:
 *   - build the client for the lease's backend;
 *   - deserialize + resume the envelope (warm reattach by id, R4-safe);
 *   - session.persistWorkspace() -> capture the /workspace archive;
 *   - persistArchive(base64) -> CAS-fold it onto the lease and atomically mark
 *     the displaced artifact delete-pending;
 *   - the provider-bound global GC deletes that object asynchronously;
 *   - terminate the live handle through the standard Agents SDK lifecycle.
 *
 * Returns true when the box was terminated (or was already gone), false when the
 * persist CAS found the lease re-armed and the box was deliberately LEFT RUNNING.
 *
 * Failure discipline (NEVER lose files, NEVER leak a box):
 *   - resume NotFound -> the box is already down; SUCCESS (return true), nothing
 *     to persist, the caller colds the lease.
 *   - a transient/auth/network resume failure on a box that may be ALIVE -> throw
 *     (the caller skips; the lease stays draining for the next sweep).
 *   - a persistWorkspace failure (snapshot timeout / provider error) -> throw
 *     BEFORE any terminate, so the box is NOT torn down with un-captured files;
 *     the next sweep retries, and the provider idle-timeout is the ultimate
 *     backstop. We never terminate a box whose snapshot we could not capture.
 * A provider-backed row with instance_id but no envelope is never guessed away:
 * Modal has an explicit by-id rescue adapter above; every other backend stays
 * draining until its adapter can prove termination. A truly instance-less or
 * `none`-backed row is a no-op.
 */
/** Internal server pre-read fence; not a grant to arbitrary callers. The
 * owning drain already derived account/workspace/group authority and claimed
 * capture through the canonical DB lifecycle. No claim is fabricated here. */
export async function verifyDockerDrainCaptureFence(
  db: ActivityServices["db"],
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    leaseId: string;
    leaseEpoch: number;
    instanceId: string;
    workspaceGeneration: number;
    captureId: string;
    providerRequestId: string;
  },
  readers = { readLease, readWorkspaceArchiveCapturePreflight },
): Promise<{ archivePublished: boolean }> {
  const current = await readers.readLease(db, input.workspaceId, input.sandboxGroupId);
  if (
    !current ||
    current.id !== input.leaseId ||
    current.liveness !== "draining" ||
    current.leaseEpoch !== input.leaseEpoch ||
    current.instanceId !== input.instanceId ||
    current.backend !== "docker" ||
    current.workspaceGeneration !== input.workspaceGeneration ||
    current.archiveCapture?.id !== input.captureId ||
    current.archiveCapture.providerRequestId !== input.providerRequestId ||
    current.archiveCapture.workspaceGeneration !== input.workspaceGeneration
  )
    throw new Error("Docker drain capture lease/epoch/claim changed");
  const preflight = await readers.readWorkspaceArchiveCapturePreflight(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sandboxGroupId: input.sandboxGroupId,
    expectedEpoch: input.leaseEpoch,
    expectedInstanceId: input.instanceId,
    liveness: "draining",
  });
  if (!preflight || preflight.workspaceGeneration !== input.workspaceGeneration)
    throw new Error("Docker drain capture has an active writer or changed generation");
  return {
    archivePublished:
      current.archiveCapture.publishedAt instanceof Date &&
      Number.isFinite(current.archiveCapture.publishedAt.getTime()) &&
      current.archiveComplete === true,
  };
}

function observeDockerWorkspaceRelease(
  observability: ActivityServices["observability"],
  session: unknown,
  logIdentity: ReturnType<typeof providerDrainLogIdentity>,
): void {
  const release = (session as { hostWorkspaceRelease?: DockerHostWorkspaceRelease | null })
    .hostWorkspaceRelease;
  if (!release) return;
  recordSandboxDockerWorkspaceRelease(observability, release.status);
  if (release.status === "retained") {
    observability.warn(
      "sandbox reaper: Docker drain kept its host workspace directory after teardown",
      { ...logIdentity, reason: release.reason },
    );
  }
}

export async function terminateProviderBox(
  settings: ActivityServices["settings"],
  lease: NonNullable<Awaited<ReturnType<typeof readLease>>>,
  observability: ActivityServices["observability"],
  persistArchive: PersistArchiveFn,
  createClientForBackend: CreateSandboxClientForBackendFn = createSandboxClientForBackend,
  terminateModalById: typeof terminateModalSandboxById = terminateModalSandboxById,
  providerCaptureRequestId?: string,
  captureDisposition: DrainCaptureDisposition = "capture_required",
  claimedCapturePolicy?: ProviderWorkspaceCapturePolicy | null,
  diskBackedArchives = false,
  releaseFailedCapture?: () => Promise<void>,
  workspaceId?: string,
  beforeProviderStop?: () => Promise<void>,
  beforeWorkspaceCapture?: () => Promise<{ archivePublished: boolean }>,
  drainFallback?: SandboxDrainCaptureFallback | null,
  beginTarRead?: (session: unknown) => ReturnType<typeof startModalTarReader>,
): Promise<ProviderTerminationOutcome> {
  const durableBackendId = (lease.resumeBackendId ?? lease.backend) as string;
  const backend = sandboxBackendForSdkBackendId(durableBackendId) ?? durableBackendId;
  const logIdentity = providerDrainLogIdentity(lease, backend);
  const warnCaptureFailure = (message: string, error: unknown): void =>
    warnDrainSnapshotFailure(observability, message, error, {
      sandboxGroupId: lease.sandboxGroupId,
      leaseEpoch: lease.leaseEpoch,
      ...(workspaceId ? { workspaceId } : {}),
    });
  const releaseAfterCaptureFailure = async (): Promise<void> => {
    try {
      await releaseFailedCapture?.();
    } catch (error) {
      warnCaptureFailure("sandbox reaper: failed capture claim release failed", error);
    }
  };
  // 'none' / no backend -> nothing to terminate.
  if (!backend || backend === "none") {
    return { terminated: true, providerMissingBeforeCapture: false };
  }

  // CRITICAL SAFETY (bring-your-own-compute): NEVER provider-stop
  // a selfhosted box. The "box" is a user's PHYSICAL machine — you cannot kill it,
  // and a delete()/kill() reaching the agent would be catastrophic. The reaper
  // DRAINS the lease to cold only (refcount→0 → draining → this returns true so
  // the caller's confirmDrainCold flips draining→cold) but issues NO provider stop:
  // no client is built, no resume, no persistWorkspace (the machine IS the
  // persistence — nothing to snapshot), no delete/kill. The session simply detaches;
  // the machine stays up under the agent's own process lifetime (§23.0). Checked on
  // BOTH the lease backend and the resume envelope's backend so neither path leaks.
  if (
    backend === "selfhosted" ||
    lease.backend === "selfhosted" ||
    lease.resumeBackendId === "selfhosted"
  ) {
    observability.info(
      "sandbox reaper: selfhosted lease drained to cold (NEVER provider-stopped — it is the user's machine)",
      {
        ...logIdentity,
      },
    );
    return { terminated: true, providerMissingBeforeCapture: false };
  }

  const durableCapturePolicy =
    claimedCapturePolicy ?? providerWorkspaceCapturePolicy(backend, lease.resumeState);
  if (!durableCapturePolicy) {
    throw new Error(`sandbox backend ${backend} declares no workspace capture policy`);
  }
  if (durableCapturePolicy.liveInstance !== "preserved") {
    throw new Error(
      `sandbox backend ${backend} workspace capture would replace the fenced live instance`,
    );
  }

  const persistedInstanceId = assertConsistentSandboxProviderIdentity(backend, lease.resumeState);
  // `instance_id` is the lease's authoritative provider address. A recovery
  // envelope without it is archive/config state, never permission to target a
  // provider inferred only from stale JSON. Conversely, a provider identity in
  // the envelope with no authoritative lease identity is inconsistent state:
  // fail closed instead of silently leaving a live provider behind while the
  // caller commits the lease cold.
  if (!lease.instanceId) {
    if (lease.providerCreateAttempt?.instanceId === null) {
      throw new Error(
        "provider_create_outcome_unknown: cannot infer termination from missing instance ID",
      );
    }
    if (persistedInstanceId) {
      throw new Error(
        `sandbox backend ${backend} has persisted provider identity ${persistedInstanceId} but no authoritative lease instance; refusing teardown`,
      );
    }
    return { terminated: true, providerMissingBeforeCapture: false };
  }
  if (persistedInstanceId && persistedInstanceId !== lease.instanceId) {
    throw new Error(
      `sandbox backend ${backend} lease instance ${lease.instanceId} does not match persisted provider identity ${persistedInstanceId}; refusing teardown`,
    );
  }

  // A warming-death row can have a provider instance id recorded immediately
  // after create() but no resumable envelope yet. For Modal, instance_id is
  // enough to terminate directly; CAS-check first so a re-arm during the sweep
  // leaves the box running.
  const isUnpublishedWarmingProvider =
    backend === "modal" &&
    !persistedInstanceId &&
    lease.recovery.provider.status === "creating" &&
    lease.recovery.provider.instanceId === lease.instanceId &&
    lease.recovery.workspace.status === "not_ready";
  if (isUnpublishedWarmingProvider) {
    const { wrote } = await persistArchive(null);
    if (!wrote) {
      observability.info(
        "sandbox reaper: Modal lease re-armed before direct terminate — leaving sandbox RUNNING",
        {
          ...logIdentity,
        },
      );
      return { terminated: false, providerMissingBeforeCapture: false };
    }
    try {
      await beforeProviderStop?.();
      await terminateModalById(
        settings,
        lease.instanceId,
        undefined,
        lease.providerCreateAttempt?.providerBindingKey,
      );
    } catch (error) {
      if (!isProviderSandboxNotFoundError("modal", error)) {
        throw error;
      }
      observability.info("sandbox reaper: Modal sandbox already gone during direct terminate", {
        ...logIdentity,
      });
    }
    // This branch is a warming-death box recorded before any resumable envelope
    // was published. It was never a ready workspace, so a missing instance does
    // not imply loss of a previously exposed workspace revision.
    return { terminated: true, providerMissingBeforeCapture: false };
  }

  // resume_state is the folded group box-envelope (the provider sessionState the
  // box was last persisted as). An attributed provider with no envelope may
  // still be live. Only Modal exposes a verified by-id rescue adapter above;
  // never cold another backend merely because generic resume is impossible.
  if (!persistedInstanceId || !lease.resumeState) {
    throw new Error(
      `sandbox backend ${backend} instance ${lease.instanceId} has no resumable provider envelope; refusing unverified teardown`,
    );
  }

  const client = createClientForBackend(backend as never, settings) as
    | DrainSandboxClient
    | undefined;
  if (!client) {
    // 'none' backend resolved to no client.
    return { terminated: true, providerMissingBeforeCapture: false };
  }

  // Resume by id (warm reattach) — NO cold-restore. A NotFound here = the box is
  // already gone; success.
  let session: PersistableSession | undefined;
  let sessionState: Parameters<typeof terminateManagedSandboxSession>[1] | undefined;
  try {
    if (!client.deserializeSessionState || (backend !== "docker" && !client.resume)) {
      // A cloud backend that cannot prove provider state is not safely
      // terminable: treating this as success would cold the lease while the
      // provider may still be live. Leave it draining for a later retry.
      throw new Error(`sandbox backend ${backend} cannot resume a drainable provider box`);
    }
    // resume_state is the lease ENVELOPE: `{ backendId, sessionState: {
    // providerState: { sandboxId, ... }, manifest, ... } }` (the shape
    // serializeEstablishedSandboxEnvelope folds onto the lease). The provider
    // payload deserializeSandboxSessionStateEnvelope re-hydrates is the INNER
    // `sessionState` — pass the WHOLE envelope and it reads `state.providerState`
    // at the top level, finds nothing (providerState is nested under
    // `sessionState`), drops `sandboxId`, and `client.resume(state)` throws
    // "requires a persisted sandboxId". This is exactly what the working
    // resume-by-id paths (establishSandboxSessionFromEnvelope) avoid: they unwrap
    // `envelope.sessionState` first. Mirror that. (`?? lease.resumeState` keeps a
    // legacy flat envelope — providerState at the top — resumable too.)
    const envelopeSessionState =
      (lease.resumeState as { sessionState?: unknown }).sessionState ?? lease.resumeState;
    const resumedState = await deserializeSandboxSessionStateEnvelope(
      client as never,
      envelopeSessionState,
      lease.instanceId,
    );
    if (resumedState === undefined) {
      throw new Error(`sandbox backend ${backend} returned no resumable provider state`);
    }
    if (backend === "docker") {
      if (!client.attachWorkspaceForDrain || !beforeWorkspaceCapture) {
        throw new Error(
          "Docker drain requires a creation-free attachment and current capture fence",
        );
      }
      await beforeWorkspaceCapture();
      const attached = await client.attachWorkspaceForDrain(resumedState, beforeWorkspaceCapture);
      session = attached;
      sessionState = resumedState;
      if (
        captureDisposition === "capture_required" &&
        providerDrainCaptureIsPointInTime(backend, lease.resumeState)
      ) {
        // The capture claim may have run around a request whose owner crashed
        // (a command that may still be writing). Remove the exact container
        // first so the host workspace read is a point-in-time image. The
        // drain terminates the box next anyway, so this is a stop, recorded
        // as one for billing. A capture that fails afterwards leaves the
        // workspace on the host: the durable receipt lets the next drain
        // attempt re-attach to it, and a returning turn restores the lost
        // container on the same workspace.
        if (!attached.stopForCapture) {
          throw new Error("Docker drain attachment cannot stop the container before capture");
        }
        await beforeProviderStop?.();
        await attached.stopForCapture();
      }
    } else {
      const resumed = await resumeExactSandboxSession(
        client,
        backend,
        resumedState,
        lease.instanceId,
      );
      session = resumed.session as PersistableSession;
      sessionState = resumed.sessionState;
    }
  } catch (error) {
    // A removed backend's box counts as gone only in the drain, which reaches
    // here after retiredBoxMayStillRunWriters showed it can no longer run open work.
    if (
      isProviderSandboxNotFoundError(client.backendId, error) ||
      isRetiredSandboxBackendError(error)
    ) {
      if (captureDisposition === "capture_required") {
        observability.info("sandbox reaper: drainable box already gone before workspace capture", {
          ...logIdentity,
        });
        return { terminated: true, providerMissingBeforeCapture: true };
      }
      // A published (or discarded) workspace is not lost with its box.
      observability.info("sandbox reaper: drainable box already gone after its workspace save", {
        ...logIdentity,
        captureDisposition,
      });
      return {
        terminated: true,
        providerMissingBeforeCapture: false,
        providerGoneBeforeStop: true,
      };
    }
    // Re-throw a non-NotFound resume failure so the caller SKIPS (the lease stays
    // draining for the next sweep) — never cold a box we could not prove is gone.
    throw error;
  }

  const liveCapturePolicy = providerWorkspaceCapturePolicy(backend, session);
  if (
    !liveCapturePolicy ||
    liveCapturePolicy.takeover !== durableCapturePolicy.takeover ||
    liveCapturePolicy.strategy !== durableCapturePolicy.strategy ||
    liveCapturePolicy.liveInstance !== durableCapturePolicy.liveInstance
  ) {
    throw new Error(
      `sandbox backend ${backend} live workspace capture policy differs from its durable lease contract`,
    );
  }

  // PERSIST /workspace BEFORE terminating (sandbox-file-persistence). A failure to
  // snapshot must re-throw BEFORE any terminate so files are never lost — the next
  // sweep retries, the provider idle-timeout is the backstop. A NotFound here (the
  // box raced gone between resume and persist) is success: nothing to persist.
  let verifiedArchive: VerifiedWorkspaceArchivePayload | undefined;
  const sessionWorkspacePersistence = (
    session as { state?: { workspacePersistence?: unknown } } | undefined
  )?.state?.workspacePersistence;
  const checkpointBinding =
    captureDisposition === "capture_required" &&
    backend === "modal" &&
    (sessionWorkspacePersistence === "snapshot_filesystem" ||
      sessionWorkspacePersistence === "snapshot_directory")
      ? await withRetainedProcessProbeTimeout(
          resolveModalCheckpointProviderBindingForSession(settings, session),
        )
      : null;
  // Physical capture bookkeeping for this worker: released once the capture
  // and its spool are settled, or by the late path that inherits them.
  let releaseSettlingCapture: (error?: unknown) => Promise<void> = async () => {};
  let reader: Awaited<ReturnType<typeof startModalTarReader>> = null;
  // Workspace size at snapshot time, for metrics only.
  const recordCapturedSize = (
    descriptor: Parameters<typeof workspaceSizeFromArchiveDescriptor>[0],
  ) => {
    const size = workspaceSizeFromArchiveDescriptor(descriptor);
    if (size)
      recordSandboxWorkspaceSnapshotSize(observability, { backend, outcome: "captured", ...size });
  };
  // Provider snapshots carry no tree size, and a failed one is when the size
  // matters most: measure it with one bounded walk in the background, so the
  // drain never waits for it.
  const observeFailedCaptureSize = () => {
    // Inside the pre-deadline save window the next snapshot starts without
    // backoff; a walk then would compete with the last chance to save. Skip
    // one that could still be running when the window opens, too.
    if (
      lease.providerDeadlineAt &&
      lease.providerDeadlineAt.getTime() -
        sandboxDeadlineMandatoryCaptureLeadMs(settings) -
        (WORKSPACE_SIZE_PROBE_TIMEOUT_SECONDS + 10) * 1_000 <=
        Date.now()
    ) {
      return;
    }
    void probeRemoteWorkspaceSize(session)
      .then((size) => {
        if (size) {
          recordSandboxWorkspaceSnapshotSize(observability, {
            backend,
            outcome: "failed",
            ...size,
          });
        }
      })
      .catch(() => undefined);
  };
  // Repeated failed snapshots (DC-G3): a reduced save leaves rebuildable
  // folders out, and when even that fails late in the box's life (or after
  // an hour of failures) the drain stops the box itself instead of letting it
  // drain until the provider kills it. Only Modal native snapshots qualify:
  // they are the snapshots that cannot leave anything out.
  const reducedCaptureDue =
    captureDisposition === "capture_required" &&
    drainFallback?.reduced === true &&
    backend === "modal" &&
    (sessionWorkspacePersistence === "snapshot_filesystem" ||
      sessionWorkspacePersistence === "snapshot_directory");
  let omitPaths: string[] | undefined;
  // Set once a capture that outlived its wait has published under the claim.
  let latePublished = false;
  // The late path's capture rejection, if it rejected.
  let lateFailure: unknown;
  // This attempt's capture outlived its wait; `lateSettled` resolves once its
  // late publication or failure handling has finished.
  let lateSettlementPending = false;
  let markLateSettled: () => void = () => undefined;
  const lateSettled = new Promise<void>((resolve) => {
    markLateSettled = resolve;
  });
  // Set while this attempt stops the box after failed saves. The stop ends a
  // still-running save's read, so its late failure arrives during the stop:
  // that claim belongs to the cold commit then, and releasing it (and counting
  // the failure) would refuse the commit and leave a stopped box draining.
  let stopping = false;
  let lateReleaseDeferred = false;
  const abandonCapture = async (): Promise<ProviderTerminationOutcome> => {
    stopping = true;
    let stopped = false;
    try {
      const outcome = await stopAfterFailedSaves();
      stopped = outcome.terminated;
      return outcome;
    } finally {
      if (!stopped) {
        // No stop to commit: the late failure releases the claim as usual.
        stopping = false;
        if (lateReleaseDeferred) {
          lateReleaseDeferred = false;
          await releaseAfterCaptureFailure();
        }
      }
    }
  };
  const stopAfterFailedSaves = async (): Promise<ProviderTerminationOutcome> => {
    // The claim still fences arrivals; this pure CAS proves it is still ours
    // and the lease was not re-armed before anything is stopped.
    const { wrote } = await persistArchive(null);
    if (!wrote) {
      observability.info(
        "sandbox reaper: lease re-armed before a failed-save stop — leaving box RUNNING",
        { ...logIdentity },
      );
      return { terminated: false, providerMissingBeforeCapture: false };
    }
    if (!session || !sessionState) {
      throw new Error(`sandbox backend ${backend} returned no terminable session state`);
    }
    await beforeProviderStop?.();
    try {
      await terminateManagedSandboxSession(client, sessionState, session);
    } catch (error) {
      if (!isProviderSandboxNotFoundError(client.backendId, error)) throw error;
    }
    // A save of this attempt that outlived its wait may be storing its result
    // right now. The stop ends its read, not its store: let it settle (within
    // a bound) so the outcome checked below is final, never a loss notice
    // written next to a save that lands a moment later. The cold commit
    // re-checks the claim's publication under its lock as well.
    if (lateSettlementPending) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        lateSettled,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, SANDBOX_DRAIN_STOP_LATE_SAVE_SETTLE_MS);
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    if (latePublished) {
      // A reduced save that timed out published late, before the stop: the
      // box was saved after all, so this is an ordinary saved teardown.
      observability.info("sandbox reaper: late reduced save landed before the stop", {
        ...logIdentity,
      });
      return { terminated: true, providerMissingBeforeCapture: false };
    }
    // Counted (and logged) as `abandoned` once the cold commit records the stop.
    return { terminated: true, providerMissingBeforeCapture: true, captureAbandoned: true };
  };
  // A reduced save of this lease that outlived its hard bound may still be
  // reading in the box: never start a second tar next to it.
  const reducedSaveStillRunning =
    reducedCaptureDue && sandboxDrainCaptureSettlingInProcess(lease) === "reduced_tar";
  if (reducedSaveStillRunning) {
    if (drainFallback?.abandonOnFailure) {
      // That save failed (it timed out), and a failed reduced save at this
      // point stops the box; stopping it also ends the read.
      observability.warn(
        "sandbox reaper: reduced drain save timed out and is still reading — stopping the box",
        { ...logIdentity },
      );
      return await abandonCapture();
    }
    // Only a lease whose failures changed after the sweep's read gets here
    // (the sweep defers otherwise): try the full snapshot again rather than a
    // second reduced tar.
  } else if (reducedCaptureDue && session?.persistWorkspace) {
    const found = await findRebuildableWorkspacePaths(session);
    const maxBytes = diskBackedArchives
      ? SANDBOX_DRAIN_REDUCED_CAPTURE_MAX_BYTES
      : SANDBOX_DRAIN_REDUCED_INLINE_CAPTURE_MAX_BYTES;
    if (found && found.paths.length > 0 && found.kept.totalFileBytes <= maxBytes) {
      omitPaths = found.paths;
    } else {
      recordSandboxDrainCaptureFallback(observability, { backend, outcome: "reduced_unavailable" });
      observability.info("sandbox reaper: no reduced drain save possible", {
        ...logIdentity,
        rebuildableFolders: found?.paths.length ?? null,
        keptBytes: found?.kept.totalFileBytes ?? null,
      });
      // Otherwise the drain retries a full snapshot under its backoff: with
      // nothing a reduced save could leave out, stopping the box would only
      // give up the full snapshot's remaining chance before the save window.
      if (drainFallback?.abandonWhenUnavailable) return await abandonCapture();
    }
  }
  try {
    if (captureDisposition === "capture_required" && session?.persistWorkspace) {
      // A reduced save changes the session's exclusion list and may abandon
      // on failure. Keep its original exclusive claim and provider gate.
      reader = omitPaths ? null : ((await beginTarRead?.(session)) ?? null);
      // The durable reader already covers this process. Tracking it twice
      // would also hold back a mandatory rotation after a user re-armed it.
      if (reader) releaseSettlingCapture = reader.finish;
      else {
        const releaseLocal = trackSettlingDrainCapture(lease);
        releaseSettlingCapture = async (error) => releaseLocal(error);
      }
      // The budget bounds only this attempt's wait, never the capture: a slow
      // but finite capture keeps reading and publishes late, and the retry
      // that finds it still settling here defers instead of starting another.
      // The provider's own hard timeout is the separate, longer drain budget:
      // when it equalled the wait, a snapshot slower than the wait was killed
      // by the provider every time and the box could never drain.
      // The capture claim's deadline (wait + settlement grace) therefore no
      // longer bounds the provider operation. That is safe: a retry by another
      // worker takes the claim over with the same provider request id, which
      // Modal treats as the same snapshot, so a late result publishes once.
      const capture = captureWorkspaceArchiveForStorage(
        session,
        Date.now(),
        {
          requestId: providerCaptureRequestId ?? randomUUID(),
          strategy: liveCapturePolicy.strategy,
          ...(reader ? { modalTarReader: reader.options } : {}),
          providerTimeoutMs: effectiveSandboxDrainProviderSnapshotTimeoutMs(
            settings,
            settings.sandboxSnapshotTimeoutMs,
          ),
          ...(omitPaths ? { omitPaths } : {}),
        },
        diskBackedArchives,
      );
      verifiedArchive = await awaitProviderCaptureWithLatePublication({
        capture,
        timeoutMs: settings.sandboxSnapshotTimeoutMs,
        timeoutError: new SandboxProviderCaptureTimeoutError(
          lease.sandboxGroupId,
          backend,
          settings.sandboxSnapshotTimeoutMs,
          lease.leaseEpoch,
          lease.instanceId,
        ),
        publishLate: async (archive) => {
          try {
            if (reader && !(await reader.mayPublishDrain(providerCaptureRequestId))) return;
            const result = await persistArchive(
              "base64" in archive ? archive.base64 : archive,
              archive.descriptor,
              session,
              checkpointBinding,
            );
            // A late capture fenced by a successor is not this box's save.
            if (result.wrote) {
              latePublished = true;
              recordCapturedSize(archive.descriptor);
            }
            if (omitPaths && result.wrote) {
              recordSandboxDrainCaptureFallback(observability, {
                backend,
                outcome: "reduced_saved",
              });
            }
            observability.info(
              result.wrote
                ? "sandbox reaper: late workspace capture published under durable claim"
                : "sandbox reaper: late workspace capture fenced by successor",
              {
                ...logIdentity,
              },
            );
          } catch (error) {
            warnCaptureFailure("sandbox reaper: late workspace capture publication failed", error);
          } finally {
            await disposeWorkspaceArchive(archive);
          }
        },
        observeLatePublicationFailure: (error) => {
          warnCaptureFailure("sandbox reaper: late capture publication cleanup failed", error);
        },
        observeLateFailure: (error) => {
          lateFailure = error;
          // Capture has now rejected and this timed-out path can never reach
          // provider teardown. Release only our unpublished claim so a waiting
          // turn can re-arm the intact live box; stale callbacks are DB-fenced.
          // While this attempt stops the box the claim is the cold commit's.
          if (stopping) lateReleaseDeferred = true;
          else void releaseAfterCaptureFailure();
          if (omitPaths) {
            recordSandboxDrainCaptureFallback(observability, {
              backend,
              outcome: "reduced_failed",
            });
          }
          warnCaptureFailure("sandbox reaper: timed-out provider capture later failed", error);
          // A snapshot slower than the wait is the case the size matters for.
          observeFailedCaptureSize();
        },
        onLateSettled: async () => {
          await releaseSettlingCapture(lateFailure);
          markLateSettled();
        },
      });
      recordCapturedSize(verifiedArchive?.descriptor);
    }
  } catch (error) {
    // Every rejection except the caller's own timeout means the capture has
    // settled; a timed-out capture is released by its late path instead.
    if (!(error instanceof SandboxProviderCaptureTimeoutError)) await releaseSettlingCapture(error);
    else lateSettlementPending = true;
    if (isProviderSandboxNotFoundError(client.backendId, error)) {
      observability.info("sandbox reaper: box gone during workspace capture", {
        ...logIdentity,
      });
      return { terminated: true, providerMissingBeforeCapture: true };
    }
    // A reduced save past its grace that fails stops the box: its last chance
    // is spent, and keeping it draining would only let the provider end it
    // later with the same files unsaved. One still running when the wait ends
    // is left to finish under its own hard bound (it publishes late, or its
    // late failure counts toward the next attempt), except inside the save
    // window, where the provider ends the box soon anyway; stopping the box
    // there also ends the read.
    if (
      omitPaths &&
      drainFallback?.abandonOnFailure &&
      (!(error instanceof SandboxProviderCaptureTimeoutError) || drainFallback.inSaveWindow)
    ) {
      warnCaptureFailure("sandbox reaper: reduced drain save failed — stopping the box", error);
      if (!(error instanceof SandboxProviderCaptureTimeoutError)) {
        recordSandboxDrainCaptureFallback(observability, { backend, outcome: "reduced_failed" });
      }
      // Keep the claim: stopping the box needs its fence, not a re-arm.
      return await abandonCapture();
    }
    warnCaptureFailure(
      "sandbox reaper: persistWorkspace failed — leaving box draining for a retry",
      error,
    );
    // An unresolved timeout is not proof of capture failure: retain the fence
    // until its provider promise settles. A settled failure cannot enter the
    // teardown path below, so its unpublished claim may safely be released.
    if (!(error instanceof SandboxProviderCaptureTimeoutError)) {
      if (omitPaths) {
        recordSandboxDrainCaptureFallback(observability, { backend, outcome: "reduced_failed" });
      }
      await releaseAfterCaptureFailure();
      observeFailedCaptureSize();
    }
    // NEVER terminate a box whose snapshot we could not capture.
    markSandboxDrainCaptureFailure(error);
    throw error;
  }

  // Fold the captured archive onto the lease under the exact capture fence, then
  // GC the superseded snapshot. A CAS miss means this callback no longer owns
  // teardown — DO NOT terminate (the caller skips confirmDrainCold).
  //
  // Ownership guard for the no-archive path: even when persistWorkspace returns
  // no bytes, require the exact capture receipt before delete(). The null-archive
  // path performs that CAS without changing archive bytes; wrote:false aborts.
  if (captureDisposition === "archive_published") {
    observability.info("sandbox reaper: resuming teardown from durable archive publication", {
      ...logIdentity,
    });
  } else if (captureDisposition === "discard") {
    // The group ended: no capture, only the exact capture-claim CAS before the
    // delete. A miss means the lease was re-armed; leave the box running.
    const { wrote } = await persistArchive(null);
    if (!wrote) {
      observability.info(
        "sandbox reaper: lease re-armed before a group-end delete — leaving box RUNNING",
        { ...logIdentity },
      );
      return { terminated: false, providerMissingBeforeCapture: false };
    }
  } else if (verifiedArchive) {
    let wrote: boolean;
    try {
      if (reader && !(await reader.mayPublishDrain(providerCaptureRequestId)))
        return { terminated: false, providerMissingBeforeCapture: false };
      ({ wrote } = await persistArchive(
        "base64" in verifiedArchive ? verifiedArchive.base64 : verifiedArchive,
        verifiedArchive.descriptor,
        session,
        checkpointBinding,
      ));
    } catch (error) {
      // A reduced save that was read but could not be stored is a failed save
      // for the stop decision too.
      if (!omitPaths || !drainFallback?.abandonOnFailure) throw error;
      warnCaptureFailure("sandbox reaper: reduced drain save could not be stored", error);
      recordSandboxDrainCaptureFallback(observability, { backend, outcome: "reduced_failed" });
      // The finally below disposes the archive and releases the settling
      // capture after the stop.
      return await abandonCapture();
    } finally {
      try {
        await disposeWorkspaceArchive(verifiedArchive);
      } finally {
        await releaseSettlingCapture();
      }
    }
    if (!wrote) {
      observability.info(
        "sandbox reaper: lease re-armed during persist — leaving box RUNNING (no terminate)",
        {
          ...logIdentity,
        },
      );
      return { terminated: false, providerMissingBeforeCapture: false };
    }
    if (omitPaths) {
      recordSandboxDrainCaptureFallback(observability, { backend, outcome: "reduced_saved" });
    }
  } else {
    // A resumable cloud box that produces no verified archive cannot be safely
    // deleted: it may contain work newer than the lease's last durable revision.
    // Keep the lease draining and retry instead of knowingly discarding bytes.
    throw new Error(
      `sandbox backend ${backend} produced no verified workspace archive during drain`,
    );
  }

  // Provider terminate through the declared Agents SDK lifecycle. A terminate
  // that fails because the box is already gone is success.
  try {
    if (!session || !sessionState) {
      throw new Error(`sandbox backend ${backend} returned no terminable session state`);
    }
    prepareProviderForTeardownAfterCapture(backend, session);
    await beforeProviderStop?.();
    await terminateManagedSandboxSession(client, sessionState, session);
    if (backend === "docker") observeDockerWorkspaceRelease(observability, session, logIdentity);
    return { terminated: true, providerMissingBeforeCapture: false };
  } catch (error) {
    if (isProviderSandboxNotFoundError(client.backendId, error)) {
      observability.info("sandbox reaper: provider already gone during terminate", {
        ...logIdentity,
      });
      // Capture was already durably folded above, so this is not a
      // missing-before-capture outcome.
      return { terminated: true, providerMissingBeforeCapture: false };
    }
    throw error;
  }
}
