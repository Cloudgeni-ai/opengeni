import type {
  LeaseSnapshot,
  RetainedProcessProviderProof,
  SandboxRetainedProcess,
  readLease,
} from "@opengeni/db";
import type { ProviderCommandPersistence } from "@opengeni/runtime";
import type {
  ModalCheckpointProviderBinding,
  ProviderWorkspaceCapturePolicy,
  StoredWorkspaceArchive,
  VerifiedHostWorkspaceArchive,
  WorkspaceArchiveDescriptor,
  WorkspaceTransferReceipt,
  createSandboxClientForBackend,
  findModalProviderCreateReceipt,
  inspectModalSandboxLifecycle,
  resolveModalCheckpointProviderBindingForSession,
} from "@opengeni/runtime/sandbox";
import type { startModalTarReader } from "../../sandbox-archive-storage";
import type { ControlActivityServices as ActivityServices } from "../types";
import type { SandboxDrainCaptureFallback } from "./drain-capture";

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

export type CreateSandboxClientForBackendFn = typeof createSandboxClientForBackend;

export type DrainSandboxClient = {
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
export function leaseHasWarmBillingStopCutoff(lease: { resumeState?: unknown }): boolean {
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

// The persist-capable slice of a live provider session. persistWorkspace()
// snapshots /workspace (snapshot_filesystem → a Modal snapshot-ref; tar → a tar
// archive) and returns the archive bytes. The session also carries the Modal SDK
// client used to bind the snapshot receipt to the exact provider namespace.
export type PersistableSession = {
  state?: { workspacePersistence?: unknown };
  persistWorkspace?: (options?: { requestId: string }) => Promise<Uint8Array | undefined>;
  runPreStopHooks?: () => Promise<void>;
  preStop?: (options?: { reason?: string }) => Promise<void>;
  stop?: (options?: { reason?: string }) => Promise<void>;
  shutdown?: (options?: { reason?: string }) => Promise<void>;
  delete?: (options?: { reason?: string }) => Promise<void>;
  close?: () => Promise<void>;
};
