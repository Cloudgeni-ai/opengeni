import {
  RETIRED_OPENSANDBOX_MAX_TTL_SECONDS,
  type Settings,
  sandboxDeadlineMandatoryCaptureLeadMs,
  sandboxProviderMaxRemainingLifetimeMs,
  sandboxWarmRateMicrosPerSecond,
} from "@opengeni/config";
import { isRetiredSandboxBackend } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { backgroundCommandWakeSender } from "@opengeni/core";
import {
  type LeaseSnapshot,
  type ReapDrainable,
  accrueWarmSeconds,
  appendSessionEventToSandboxGroup,
  claimWorkspaceArchiveCapture,
  confirmDrainCold,
  forceDrainOverLimitViewerOnlyBoxes,
  leaseUsesModalTar,
  markSandboxCheckpointArtifactDeletePending,
  markWarmBillingStopCutoff,
  persistDrainSnapshot,
  readLease,
  readWorkspaceArchiveCapturePreflight,
  registerSandboxCheckpointArtifact,
  releaseWorkspaceArchiveCapture,
  replaceWorkspaceArchiveCaptureAfterProof,
  retiredSandboxBoxMayStillRunWriters,
  rlsContextForWorkspace,
  signalBackgroundCommandWakes,
  workspaceArchiveCaptureDeadlineElapsed,
} from "@opengeni/db";
import { sandboxLeaseTelemetryKey } from "@opengeni/observability";
import {
  type StoredWorkspaceArchive,
  type VerifiedHostWorkspaceArchive,
  type WorkspaceArchiveDescriptor,
  establishSandboxSessionFromEnvelope,
  isProviderSandboxNotFoundError,
  isRetiredSandboxBackendError,
  providerDrainCaptureIsPointInTime,
  providerWorkspaceCapturePolicy,
  type resolveModalCheckpointProviderBindingForSession,
  sandboxBackendForSdkBackendId,
  sandboxCommandExitCode,
  sandboxCommandStillRunning,
  sandboxProviderInstanceIdFromEnvelope,
  verifySandboxExecReadiness,
} from "@opengeni/runtime/sandbox";
import type { ObjectStorage } from "@opengeni/storage";
import {
  type SandboxDrainSkipReason,
  recordSandboxCommandContainment,
  recordSandboxDrainCaptureFailure,
  recordSandboxDrainCaptureFallback,
} from "../../observability-metrics/sandbox-drains";
import { recordCreditMicros } from "../../observability-metrics/model-usage";
import {
  recordSandboxProviderGoneAfterSave,
  recordSandboxProviderMissingBeforeCapture,
} from "../../observability-metrics/sandbox-checkpoints";
import { runtimeMetricsHooksForObservability } from "../../observability-metrics/runtime-hooks";
import {
  createWorkspaceArchiveTransferTally,
  persistWorkspaceArchiveCandidate,
  putVersion1TarArchiveOrInline,
  reportWorkspaceCaptureTransfer,
  startModalTarReader,
  workspaceArchiveSourceReadBytes,
} from "../../sandbox-archive-storage";
import { publishDurableSessionEvents } from "../../session-event-fanout";
import type { ControlActivityServices as ActivityServices } from "../types";
import {
  type SandboxDrainCaptureAttempt,
  SandboxDrainCaptureBackoffError,
  type SandboxDrainCaptureFallback,
  SandboxDrainRecoveryDeferredError,
  sandboxDrainCaptureBackoffRemainingMs,
  sandboxDrainCaptureFallback,
  sandboxDrainCaptureSettlingInProcess,
} from "./drain-capture";
import { RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS } from "./limits";
import type { SandboxDrainSkip } from "./maintenance";
import { verifyDockerDrainCaptureFence } from "./provider-stop";
import {
  SANDBOX_MAINTENANCE_ITEM_CONCURRENCY,
  forEachWithConcurrency,
  wakeSignalWarning,
} from "./sweep-support";
import {
  type DrainCaptureDisposition,
  type DrainableProviderProbeFn,
  type PersistArchiveFn,
  type ProviderTerminationOutcome,
  type TerminateBoxFn,
  leaseHasWarmBillingStopCutoff,
} from "./types";

/**
 * The per-workspace warm-cap + force-drain pass (P2.1). For each workspace with a
 * live warm box, under the usage lock: if it is over its optional warm cap,
 * accelerate only holderless boxes to draining
 * (guarded turn_holders=0 — a paying turn is never killed). Returns the count of
 * viewer-only boxes force-drained. Per-workspace best-effort.
 */
export async function forceDrainOverLimitWorkspaces(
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
export async function retiredBoxMayStillRunWriters(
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

export async function probeDrainableProviderReadiness(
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
export async function terminateDrainableBox(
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
