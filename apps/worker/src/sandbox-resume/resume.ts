import {
  type Settings,
  effectiveSandboxLifecycle,
  largeSandboxRequest,
  sandboxComputePolicy,
  sandboxLifecycleTransitionWaitMs,
  sandboxProviderMaxRemainingLifetimeMs,
  sandboxWarmRateMicrosPerSecond,
  settingsForSandboxPlanTier,
  settingsForSandboxSize,
} from "@opengeni/config";
import { errorMessage } from "@opengeni/contracts/values";
import { backgroundCommandWakeSender } from "@opengeni/core";
import {
  type BeginSandboxRematerializationResult,
  SandboxLeaseRecoveryBlockedError,
  SandboxLeaseSupersededError,
  SandboxLeaseTransitionError,
  acquireLease,
  adoptLegacyModalCheckpointArtifact,
  beginModalProviderCreate,
  beginSandboxRematerialization,
  commitWarmingToWarm,
  failSandboxRematerialization,
  failWarmingToCold,
  getSandboxSessionEnvelope,
  heartbeatLeaseHolderStatus,
  markSandboxRestoreVerifying,
  markWarmLeaseInstanceLost,
  readLease,
  recordWarmingSandboxCreated,
  releaseLeaseHolder,
  sessionHoldsFreshWorkspaceRecovery,
  signalBackgroundCommandWakes,
  touchLeaseHolder,
  waitWhileLeaseWarming,
} from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import {
  type EstablishedSandboxSession,
  MODAL_EXEC_READINESS_TIMEOUT_MS,
  SandboxProviderContinuityUnavailableError,
  SandboxProviderWorkspaceAbsentError,
  type WorkspaceArchiveDescriptor,
  WorkspaceArchiveIntegrityError,
  establishSandboxSessionFromEnvelope,
  establishedSandboxSizeBilling,
  isProviderSandboxNotFoundError,
  modalSessionMatchesCheckpointProviderBinding,
  renewSandboxProviderExpiration,
  requirePersistableReplacementSandboxEnvelope,
  resolveModalCheckpointProviderBindingForSession,
  serializeReplacementSandboxEnvelope,
  tagModalSandbox,
  withoutSandboxProviderIdentity,
  workspaceArchiveDownloadTemporaryDirectory,
  workspaceTarStreamSession,
} from "@opengeni/runtime";
import { WorkspaceArchiveStorageError, downloadWorkspaceArchiveSpool } from "@opengeni/storage";
import { workspaceArchiveTransferAccount } from "../sandbox-archive-storage";
import { publishDurableSessionEvents } from "../session-event-fanout";
import { retainsHolderForWarmCapture } from "../warm-capture-holder";
import {
  SandboxExecReadinessTimeoutError,
  SandboxLeaseInstanceLostError,
  WARMING_POLL_INTERVAL_MS,
  createFreshSandboxReadinessReplacementBudget,
  disposedUnreadyFreshSandboxErrors,
  freshSandboxReadinessReplacementDelayMs,
  isReplaceableFreshSandboxReadinessTimeout,
  recordFreshSandboxReadinessReplacement,
  recordSandboxWarmingTimeout,
  sandboxProvisionStageError,
  sleepUnlessCancelled,
  terminateEstablishedSandbox,
  waitForSandboxExecReadiness,
} from "./readiness";
import {
  type ResumeBoxIds,
  type ResumedTurnSandbox,
  type SandboxResumeServices,
  type TurnSandboxLeaseHolderId,
  bindComputeTurn,
  isRetryableDegradedRestore,
} from "./services";
import {
  legacyNativeArchiveFromEnvelope,
  materializeSpawnEnvelopeArchive,
  workspaceArchiveFieldsFromEnvelope,
} from "./workspace-snapshot";

/**
 * Resume the one box for a single turn (or any worker-side resume op). Returns
 * the live non-owned session + the fence epoch + a release fn. The CALLER owns
 * the lifecycle: inject non-owned, run, then `await release()` and drop the
 * handle in `finally`.
 *
 * holderId is the globally unique durable turn-attempt id. It must not be a
 * Temporal activity id, because activity ids are only workflow-local and
 * collide when sibling sessions share one sandbox group.
 *
 * A freshly created box that misses its bounded command-readiness budget is
 * replaced at most once per turn attempt (the budget is shared by every call
 * the turn's provisioner makes). The first establish has already terminated that exact
 * unpublished box, rolled its exact warming epoch back to cold (advancing the
 * epoch), and released its holder, so the replacement is an ordinary new
 * admission: it re-runs the cold->warming CAS, persists its own provider
 * instance before readiness, and may instead attach to a sibling that won the
 * CAS first. Nothing model- or tool-visible ran on the discarded box, so no
 * side effect is replayed. A second readiness timeout fails the turn exactly
 * as before; attached/resumed boxes and unconfirmed terminations never
 * replace.
 */
export async function resumeBoxForTurn(
  services: SandboxResumeServices,
  ids: ResumeBoxIds,
  kind: "turn",
  holderId: TurnSandboxLeaseHolderId,
): Promise<ResumedTurnSandbox> {
  try {
    return await resumeBoxForTurnOnce(services, ids, kind, holderId);
  } catch (error) {
    if (!isReplaceableFreshSandboxReadinessTimeout(error)) throw error;
    const readiness = error as SandboxExecReadinessTimeoutError;
    const warn = (message: string, fields: Parameters<Observability["warn"]>[1]) => {
      if (services.observability) services.observability.warn(message, fields);
      else console.warn(message, fields);
    };
    const identity = {
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      sandboxGroupId: ids.sandboxGroupId,
      backend: readiness.backend,
      instanceId: readiness.instanceId,
      readinessTimeoutMs: readiness.timeoutMs,
    };
    const budget =
      services.freshSandboxReadinessReplacementBudget ??
      createFreshSandboxReadinessReplacementBudget();
    if (budget.remaining <= 0) {
      recordFreshSandboxReadinessReplacement(
        services.sandboxMetrics,
        readiness.backend,
        "budget_spent",
      );
      warn(
        "sandbox command-readiness timed out on a fresh box; this turn attempt already used its replacement",
        identity,
      );
      throw error;
    }
    budget.remaining -= 1;
    const delayMs = await (
      services.freshSandboxReadinessReplacementDelayMs ?? freshSandboxReadinessReplacementDelayMs
    )();
    warn("sandbox command-readiness timed out on a fresh box; replacing it once after jitter", {
      ...identity,
      replacementDelayMs: delayMs,
    });
    if (!(await sleepUnlessCancelled(delayMs, services.cancellationSignal))) {
      // Cancellation owns the turn boundary; surface the original typed
      // readiness failure rather than starting a replacement.
      recordFreshSandboxReadinessReplacement(
        services.sandboxMetrics,
        readiness.backend,
        "cancelled",
      );
      throw error;
    }
    try {
      const replaced = await resumeBoxForTurnOnce(services, ids, kind, holderId);
      recordFreshSandboxReadinessReplacement(
        services.sandboxMetrics,
        readiness.backend,
        "replaced",
      );
      return replaced;
    } catch (replacementError) {
      recordFreshSandboxReadinessReplacement(
        services.sandboxMetrics,
        readiness.backend,
        services.cancellationSignal?.aborted
          ? "cancelled"
          : replacementError instanceof SandboxExecReadinessTimeoutError
            ? "failed_again"
            : "replacement_failed",
      );
      throw replacementError;
    }
  }
}

async function resumeBoxForTurnOnce(
  services: SandboxResumeServices,
  ids: ResumeBoxIds,
  kind: "turn",
  holderId: TurnSandboxLeaseHolderId,
): Promise<ResumedTurnSandbox> {
  const { db, settings } = services;
  const os = ids.os ?? "linux";
  const leaseTtlMs = settings.sandboxLeaseTtlMs;
  const cancellationSignal = services.cancellationSignal;

  // The release closure is created eagerly so the caller can always release in
  // finally, even if establish/commit throws after the holder was registered.
  // It is also bound directly to the logical attempt signal: an uninterruptible
  // provider promise must never keep its private warmup timer and holder alive
  // after Temporal has abandoned the activity.
  let releaseStarted = false;
  let holderRelease: Promise<void> | null = null;
  let quiescedRelease: Promise<void> | null = null;
  let holderLivenessTimer: ReturnType<typeof setInterval> | undefined;
  let cancellationListener: (() => void) | undefined;
  const release = (options?: { workspaceWritersQuiesced?: boolean }): Promise<void> => {
    const writersQuiesced = options?.workspaceWritersQuiesced === true;
    // First invocation synchronously closes every in-memory liveness source.
    // A later quiesced invocation is still allowed to enter the DB: cancellation
    // commonly wins this race and drops the holder before the physical writer
    // drain can prove that abandoned turn admissions are safe to settle.
    if (!releaseStarted) {
      releaseStarted = true;
      if (cancellationListener) {
        cancellationSignal?.removeEventListener("abort", cancellationListener);
        cancellationListener = undefined;
      }
      if (holderLivenessTimer) {
        clearInterval(holderLivenessTimer);
        holderLivenessTimer = undefined;
      }
    }
    const persistRelease = async (workspaceWritersQuiesced: boolean): Promise<void> => {
      await releaseLeaseHolder(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.sandboxGroupId,
        kind,
        holderId,
        idleGraceMs: settings.sandboxIdleGraceMs,
        ...(workspaceWritersQuiesced ? { workspaceWritersQuiesced: true } : {}),
      });
    };
    if (writersQuiesced) {
      if (!quiescedRelease) {
        // Serialize behind an eager cancellation release when one exists. Its
        // failure is intentionally swallowed only as a predecessor: this exact
        // idempotent proof-bearing call retries both holder deletion and
        // admission settlement in one transaction.
        const predecessor = holderRelease;
        const attempt = (predecessor ? predecessor.catch(() => undefined) : Promise.resolve()).then(
          async () => await persistRelease(true),
        );
        const tracked = attempt.catch((error) => {
          if (quiescedRelease === tracked) quiescedRelease = null;
          throw error;
        });
        quiescedRelease = tracked;
        holderRelease = tracked;
      }
      return quiescedRelease;
    }
    if (!holderRelease) {
      const attempt = persistRelease(false);
      const tracked = attempt.catch((error) => {
        if (holderRelease === tracked) holderRelease = null;
        throw error;
      });
      holderRelease = tracked;
    }
    return holderRelease;
  };
  const cancellationError = (): Error =>
    cancellationSignal?.reason instanceof Error
      ? cancellationSignal.reason
      : new Error("Sandbox resume was cancelled with its owning turn attempt");
  const throwIfReleasedOrCancelled = (): void => {
    if (releaseStarted || cancellationSignal?.aborted) {
      throw cancellationError();
    }
  };

  const acquired = await acquireLease(db, {
    accountId: ids.accountId,
    workspaceId: ids.workspaceId,
    sandboxGroupId: ids.sandboxGroupId,
    kind,
    holderId,
    subjectId: ids.sessionId,
    backend: ids.backend,
    warmBilling: {
      mode: settings.sandboxWarmBillingMode,
      rateMicrosPerSecond: sandboxWarmRateMicrosPerSecond(settings, ids.backend),
    },
    os,
    // IMAGE IS SHARED STATE (B3): thread the resolved image so the lease stamps it +
    // conflicts on a live box already running a different required image. A
    // SandboxImageConflictError propagates while another holder is active; a
    // solo change requests a capture-and-drain rotation and this attempt retries
    // after the cold successor can safely stamp the new image.
    ...(ids.image ? { image: ids.image } : {}),
    ...(ids.imagePolicy ? { imagePolicy: ids.imagePolicy } : {}),
    // RIG IS SHARED STATE (M3): thread the frozen rig version so the lease stamps it
    // + conflicts on a live box under a different rig. A SandboxRigConflictError
    // propagates while another holder is active; a solo change uses the same
    // durable capture-and-drain rotation as an image change.
    ...(ids.rigVersionId ? { rigVersionId: ids.rigVersionId } : {}),
    leaseTtlMs,
    warmingLeaseTtlMs: settings.sandboxLeaseWarmingTtlMs,
    captureWaitMs: sandboxLifecycleTransitionWaitMs(settings),
    // A new box counts against the organization's running-box limit for its
    // plan; at the limit the turn parks (organization_sandbox_capacity).
    computePolicy: sandboxComputePolicy(settings),
    // The person who started the turn: their other organizations count
    // toward the per-person bounds.
    ...(ids.actingSubjectId ? { actingSubjectId: ids.actingSubjectId } : {}),
    // A failed standing read fails open to the organization's own bounds.
    onComputeStandingFallback: (error, part) =>
      services.observability?.warn("sandbox compute standing read failed; admission fell back", {
        part,
        error: errorMessage(error),
      }),
    ...(cancellationSignal ? { waitSignal: cancellationSignal } : {}),
    // A new box is large only where offered and below the organization's
    // large-box cap, decided under the organization lock.
    ...largeSandboxRequest(settings, { sandboxBackend: ids.backend, sandboxSize: ids.sandboxSize }),
  });

  if (cancellationSignal) {
    cancellationListener = () => {
      // release() flips `releaseStarted` and clears the timer synchronously
      // before its first await. This eager form deliberately carries no writer-
      // quiescence proof; the outer turn supplies that second stage after its
      // physical drain. The detached rejection handler is intentional: the
      // outer turn owns diagnostics, while this listener owns leak prevention.
      void release().catch(() => undefined);
    };
    cancellationSignal.addEventListener("abort", cancellationListener, { once: true });
  }
  if (cancellationSignal?.aborted) {
    await release();
    throw cancellationError();
  }

  // HOLDER-LIVENESS loop: refresh OUR holder every 10s from registration.
  // registered until release. The dead-worker turn-holder reap judges liveness
  // by last_heartbeat_at, and the full turn heartbeat (heartbeatLeaseHolderStatus in
  // agent-turn) only starts AFTER this function returns — while waitForWarm and
  // establish/cold-restore can legitimately run for many minutes in here,
  // COMPOUNDING past any fixed reap horizon. With this
  // loop no live holder is ever silent for more than one tick, so the reap
  // horizon is pure defense-in-depth, not a tuned guess about path lengths.
  // The elected spawner also heartbeats the short rolling warming lease; this
  // makes warming expiry a crash detector rather than a fixed upper bound on a
  // legitimate provider create/restore. A warming waiter only touches its own
  // holder so it cannot keep a dead spawner's lease alive. Once the box is warm,
  // every owner uses the normal epoch-fenced lease heartbeat.
  let holderLeaseHeartbeat: { expectedEpoch: number; leaseTtlMs: number } | null =
    acquired.role === "spawner"
      ? {
          expectedEpoch: acquired.lease.leaseEpoch,
          leaseTtlMs: settings.sandboxLeaseWarmingTtlMs,
        }
      : (acquired.role === "attached" || acquired.role === "rearmed") &&
          acquired.lease.liveness === "warm"
        ? { expectedEpoch: acquired.lease.leaseEpoch, leaseTtlMs }
        : null;
  let providerRenewalTarget: { backend: Settings["sandboxBackend"]; instanceId: string } | null =
    acquired.lease.liveness === "warm" && acquired.lease.instanceId
      ? {
          backend: ids.backend,
          instanceId: acquired.lease.instanceId,
        }
      : null;
  let providerRenewedAtMs = Date.now();
  let providerRenewalInFlight: Promise<void> | null = null;
  const maybeRenewProviderExpiration = async (force = false): Promise<void> => {
    const target = providerRenewalTarget;
    if (!target || providerRenewalInFlight) return;
    const ttlSeconds = effectiveSandboxLifecycle(settings, target.backend).renewableTtlSeconds;
    if (ttlSeconds === null) return;
    const intervalMs = Math.max(10_000, Math.floor((ttlSeconds * 1000) / 3));
    if (!force && Date.now() - providerRenewedAtMs < intervalMs) return;
    providerRenewalInFlight = renewSandboxProviderExpiration({
      backend: target.backend,
      settings,
      instanceId: target.instanceId,
      ...(services.sandboxMetrics ? { metrics: services.sandboxMetrics } : {}),
    })
      .then(() => {
        providerRenewedAtMs = Date.now();
      })
      .finally(() => {
        providerRenewalInFlight = null;
      });
    await providerRenewalInFlight;
  };
  // Release ONLY on holder death. `heartbeatLeaseHolderStatus` separates "this
  // holder is gone / its attempt is no longer the active writer" from "the lease
  // could not be extended" (rotation requested, draining, another epoch). The
  // second is NOT a reason to release: once a provider-deadline rotation is
  // requested the turn-side heartbeat immediately preempts the attempt, whose
  // finalizer retains this holder until every attempt-owned writer is physically
  // drained. Dropping it here would let the reaper capture or terminate while a
  // provider operation may still be mutating /workspace. Both loops therefore
  // converge on "holder alive -> never release"; finalization performs the
  // proof-bearing release.
  const releaseDeadHolder = async (reason: string): Promise<void> => {
    // Logical closure deliberately fences heartbeat authority. It is not proof
    // that the already-admitted capture has physically settled: the finalizer
    // owns that wait and the original deadline bounds dead-worker recovery.
    // Match the reaper's retention rule without touching holder/lease TTLs.
    if (reason === "holder_gone" && kind === "turn" && holderLeaseHeartbeat) {
      const expectedEpoch = holderLeaseHeartbeat.expectedEpoch;
      const lease = await readLease(db, ids.workspaceId, ids.sandboxGroupId);
      if (retainsHolderForWarmCapture(lease, expectedEpoch)) return;
    }
    const message = "sandbox resume holder released: holder no longer live";
    const fields = {
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      sandboxGroupId: ids.sandboxGroupId,
      holderKind: kind,
      reason,
    };
    if (services.observability) services.observability.warn(message, fields);
    else console.warn(message, fields);
    void release().catch(() => undefined);
  };
  holderLivenessTimer = setInterval(() => {
    const heartbeat = holderLeaseHeartbeat;
    if (heartbeat) {
      void heartbeatLeaseHolderStatus(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.sandboxGroupId,
        kind,
        holderId,
        expectedEpoch: heartbeat.expectedEpoch,
        leaseTtlMs: heartbeat.leaseTtlMs,
        billingMode: services.settings.sandboxWarmBillingMode,
      })
        .then(async (status) => {
          if (heartbeat !== holderLeaseHeartbeat) return;
          if (!status.holderAlive) {
            // Reaped, released, or its exact attempt is no longer the active
            // writer. Stop this otherwise-unbounded provider operation and
            // idempotently drop any remaining holder state.
            await releaseDeadHolder(status.fence);
            return;
          }
          if (status.fence === "epoch") {
            // The lease epoch never regresses: a newer epoch means the box this
            // holder was registered against is definitively superseded (lost
            // instance replaced, re-established by a later turn). The holder
            // row is stale authority for an instance that no longer exists;
            // drop it promptly instead of pinning a successor's lease.
            await releaseDeadHolder(status.fence);
            return;
          }
          // The box is still serving this live holder: keep the provider TTL
          // renewed while the lease is ours (extended, or only rotation-fenced at
          // the same epoch). A liveness fence (draining at our epoch) means the
          // reaper now governs the instance; keep the holder but leave its
          // expiry alone.
          if (status.leaseExtended || status.fence === "rotation_requested") {
            void maybeRenewProviderExpiration().catch(() => undefined);
          }
        })
        .catch(() => undefined);
      return;
    }
    void touchLeaseHolder(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.sandboxGroupId,
      kind,
      holderId,
    })
      .then(async (touched) => {
        if (heartbeat !== holderLeaseHeartbeat) return;
        // A canonical turn holder is rejected once its exact attempt is no
        // longer the active writer (touch is attempt-fenced only; it never
        // consults lease authority, so false here always means holder death).
        if (!touched) {
          await releaseDeadHolder("holder_gone");
          return;
        }
        void maybeRenewProviderExpiration().catch(() => undefined);
      })
      .catch(() => undefined);
  }, services.holderLivenessIntervalMs ?? 10_000);
  if ("unref" in holderLivenessTimer && typeof holderLivenessTimer.unref === "function") {
    holderLivenessTimer.unref();
  }

  // FENCED: a newer epoch exists (a later turn re-established the box). Back off;
  // NEVER create(). Release our (just-registered) holder so we don't pin a stale
  // lease, then surface the supersession.
  if (acquired.role === "blocked") {
    await release();
    throw new SandboxLeaseRecoveryBlockedError(
      ids.sandboxGroupId,
      acquired.lease.leaseEpoch,
      acquired.code,
      acquired.lease.recovery,
    );
  }
  if (acquired.role === "fenced") {
    await release();
    if (acquired.reason !== "superseded") {
      throw new SandboxLeaseTransitionError(
        ids.sandboxGroupId,
        acquired.lease.leaseEpoch,
        acquired.reason,
        acquired.lease.backend,
        acquired.lease.instanceId,
        acquired.lease.liveness,
        acquired.organizationBoxLimit,
      );
    }
    throw new SandboxLeaseSupersededError(ids.sandboxGroupId, acquired.lease.leaseEpoch, {
      backend: acquired.lease.backend,
      instanceId: acquired.lease.instanceId,
      liveness: acquired.lease.liveness,
    });
  }

  // SPAWNER: we won the cold->warming CAS. Establish (cold-restore/create),
  // then commit warm (lease_epoch++). Optional desktop setup is lazy.
  if (acquired.role === "spawner") {
    const expectedEpoch = acquired.lease.leaseEpoch;
    let createdEstablished: EstablishedSandboxSession | null = null;
    // Set once commitWarmingToWarm publishes this box. From then on the box is
    // the group's shared, attachable workspace: a later cancellation (Pause,
    // Steer, worker shutdown) only drops this attempt's holder. Terminating it
    // here would hand the next attempt a warm lease naming a dead box, whose
    // exact-id resume then records a lost workspace that never lost anything.
    let published = false;
    let providerCreateOperationId: string | undefined;
    let providerCreateBindingKey: string | undefined;
    let portable: Extract<
      BeginSandboxRematerializationResult,
      { status: "started" }
    >["portableCopy"];
    let rematerialization: {
      id: string;
      selectedRevision: string;
      workspaceGeneration: number;
      providerBindingKey: string | null;
      legacyCheckpoint: NonNullable<ReturnType<typeof legacyNativeArchiveFromEnvelope>> | null;
      legacyProviderBinding: Awaited<
        ReturnType<typeof resolveModalCheckpointProviderBindingForSession>
      > | null;
    } | null = null;
    try {
      // An audited decision to continue a definitively lost workspace on a new
      // EMPTY box: hydrate nothing (not even a per-session legacy archive) and
      // resume no prior provider identity. Every group member was already told
      // the workspace is empty; the DB accepts only this exact publication.
      const freshWorkspaceRecoveryId = acquired.lease.freshWorkspaceRecoveryId ?? null;
      const envelope = freshWorkspaceRecoveryId
        ? null
        : await getSandboxSessionEnvelope(db, ids.workspaceId, ids.sessionId);
      // The lease is authoritative. A legacy per-session fallback archive may
      // only be used after beginSandboxRematerialization imports its archive
      // fields under the warming-row lock and records one selected revision.
      // Select the fallback only when the lease has no archive truth at all. A
      // lease-carried unverified/invalid archive must fail closed rather than
      // silently substituting another revision.
      // Backstop: a session already told its workspace is empty never gets a
      // legacy per-session archive back, even if the lease marker was lost.
      const legacyFallbackRefused =
        !freshWorkspaceRecoveryId &&
        acquired.lease.recovery.archive.status === "none" &&
        workspaceArchiveFieldsFromEnvelope(envelope) !== null &&
        (await sessionHoldsFreshWorkspaceRecovery(db, ids.workspaceId, ids.sessionId));
      const fallbackArchiveEnvelope =
        !freshWorkspaceRecoveryId &&
        !legacyFallbackRefused &&
        acquired.lease.recovery.archive.status === "none" &&
        workspaceArchiveFieldsFromEnvelope(envelope) !== null
          ? withoutSandboxProviderIdentity(envelope)
          : null;
      let spawnEnvelope = freshWorkspaceRecoveryId
        ? null
        : legacyFallbackRefused
          ? (acquired.lease.resumeState ?? null)
          : (fallbackArchiveEnvelope ?? acquired.lease.resumeState ?? envelope);
      const archiveSource =
        acquired.lease.recovery.archive.status === "none"
          ? fallbackArchiveEnvelope
          : acquired.lease.resumeState;
      const continuityRecovery = acquired.lease.recovery.continuity;
      // A fresh-workspace spawn is deliberately archive-free; commitWarmingToWarm
      // verifies the exact decision before publication.
      if (
        !freshWorkspaceRecoveryId &&
        ((acquired.lease.recovery.archive.status === "available" &&
          (acquired.lease.archiveComplete ||
            acquired.lease.historicalRecoveryAuthorized === true)) ||
          (acquired.lease.recovery.archive.status === "none" &&
            workspaceArchiveFieldsFromEnvelope(archiveSource) !== null))
      ) {
        const rematerializationId = crypto.randomUUID();
        const legacyNativeArchive = legacyNativeArchiveFromEnvelope(archiveSource);
        const begun = await beginSandboxRematerialization(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sandboxGroupId: ids.sandboxGroupId,
          expectedEpoch,
          rematerializationId,
          archiveSource,
          legacyNativeArchive,
        });
        if (begun.status !== "started") {
          if (begun.code === "stale_epoch" || begun.code === "attempt_conflict") {
            throw new SandboxLeaseSupersededError(
              ids.sandboxGroupId,
              begun.lease?.leaseEpoch ?? expectedEpoch,
            );
          }
          throw new SandboxLeaseRecoveryBlockedError(
            ids.sandboxGroupId,
            begun.lease?.leaseEpoch ?? expectedEpoch,
            begun.code === "archive_unverified" ? "restore_degraded" : "restore_unrecoverable",
            begun.lease?.recovery ?? acquired.lease.recovery,
          );
        }
        spawnEnvelope = begun.lease.resumeState ?? spawnEnvelope;
        portable = begun.portableCopy;
        const selectedRevision = begun.lease.recovery.restore.selectedRevision;
        if (!selectedRevision) {
          throw new WorkspaceArchiveIntegrityError(
            "archive_metadata_invalid",
            "sandbox rematerialization selected no durable archive revision",
          );
        }
        rematerialization = {
          id: rematerializationId,
          selectedRevision,
          workspaceGeneration: begun.lease.workspaceGeneration,
          providerBindingKey: begun.checkpointArtifact?.providerBindingKey ?? null,
          legacyCheckpoint: begun.checkpointArtifact === null ? legacyNativeArchive : null,
          legacyProviderBinding: null,
        };
      } else if (
        !freshWorkspaceRecoveryId &&
        acquired.lease.recovery.archive.status !== "none" &&
        !continuityRecovery
      ) {
        throw new SandboxLeaseRecoveryBlockedError(
          ids.sandboxGroupId,
          expectedEpoch,
          "restore_degraded",
          acquired.lease.recovery,
        );
      }
      // Prefer the COLD lease's preserved resume_state when it carries a persisted
      // /workspace snapshot (confirmDrainCold keeps a minimal archive-only envelope
      // across draining->cold for exactly this re-warm). establishSandboxSessionFromEnvelope
      // cold-creates a fresh box and replays the archive via hydrateWorkspace, so
      // /workspace survives box churn (sandbox-file-persistence). No archive ->
      // the bare session envelope (a never-warmed cold start). Mirrors channel-a.ts's
      // spawner branch: the lease's resume_state is authoritative; the session
      // `_sandbox` envelope is the per-session fallback. Without this a turn-first
      // re-warm after a drain->cold would ignore the archive and start an EMPTY box.
      const providerCreateStartedAt = new Date();
      const persistArchiveSource =
        spawnEnvelope && typeof spawnEnvelope === "object"
          ? (spawnEnvelope as Record<string, unknown>)
          : null;
      const hydrateEnvelopeRaw = await materializeSpawnEnvelopeArchive(
        // Never serialize an independent recovery copy into managed CURRENT.
        portable
          ? {
              backendId: "modal",
              sessionState: {
                workspaceArchiveRef: portable.ref,
                workspaceArchiveMeta: portable.descriptor,
              },
            }
          : persistArchiveSource,
        services.objectStorage,
      );
      const hydrateEnvelope =
        hydrateEnvelopeRaw && typeof hydrateEnvelopeRaw === "object"
          ? (hydrateEnvelopeRaw as Record<string, unknown>)
          : null;
      // A Free or unpaid organization's box gets the unpaid resource ceilings;
      // a session that asked for the large size gets it when its admission
      // granted it (offered, and below the organization's large-box cap).
      const boxSettings = settingsForSandboxSize(
        settingsForSandboxPlanTier(settings, acquired.sandboxPlanTier, {
          paidHistory: acquired.sandboxPaidHistory,
        }),
        acquired.sandboxSize,
      );
      const established = await establishSandboxSessionFromEnvelope(boxSettings, hydrateEnvelope, {
        sessionId: ids.sessionId,
        recovery: "create-or-restore",
        ...(services.objectStorage
          ? {
              loadHostWorkspaceArchive: async (ref) => {
                const restored = workspaceArchiveTransferAccount({
                  storageBackend: services.objectStorage!.backend,
                  metrics: services.sandboxMetrics,
                });
                try {
                  if (
                    portable &&
                    (services.objectStorage!.backend !== portable.ref.backend ||
                      ref.key !== portable.ref.key)
                  )
                    throw new WorkspaceArchiveIntegrityError(
                      "archive_metadata_invalid",
                      "Workspace archive storage identity changed",
                    );
                  return await downloadWorkspaceArchiveSpool(
                    services.objectStorage!,
                    ref.key,
                    { bytes: ref.bytes, sha256: ref.sha256 },
                    {
                      temporaryDirectory: workspaceArchiveDownloadTemporaryDirectory,
                      ...(portable ? { versionTokenSha256: portable.versionTokenSha256 } : {}),
                      onTransfer: ({ bytes }) => restored.add("restore", bytes),
                    },
                  );
                } catch (error) {
                  if (error instanceof WorkspaceArchiveStorageError) {
                    throw new WorkspaceArchiveIntegrityError(error.code, error.message, {
                      retryable: error.retryable,
                      cause: error,
                    });
                  }
                  throw error;
                } finally {
                  restored.flush();
                }
              },
            }
          : {}),
        backendOverride: ids.backend as never,
        admission: acquired.createAdmission,
        ...(ids.environment ? { environment: ids.environment } : {}),
        ...(services.sandboxMetrics ? { metrics: services.sandboxMetrics } : {}),
        ...(services.logicalFallbackSettings
          ? { logicalFallbackSettings: services.logicalFallbackSettings }
          : {}),
        onBeforeSandboxCreate: async (createSettings, intent, providerContext) => {
          if (ids.backend !== "modal") return;
          if (!intent || !providerContext)
            throw new Error("Modal create requires the provider dispatch boundary");
          throwIfReleasedOrCancelled();
          const binding = await resolveModalCheckpointProviderBindingForSession(
            createSettings,
            providerContext,
          );
          const operationId = intent.operationId;
          await beginModalProviderCreate(db, {
            accountId: ids.accountId,
            workspaceId: ids.workspaceId,
            sandboxGroupId: ids.sandboxGroupId,
            expectedEpoch,
            operationId,
            providerBindingKey: binding.key,
            rematerializationId: rematerialization?.id ?? null,
            selectedRevision: rematerialization?.selectedRevision ?? null,
            imageId: intent.imageId,
            imageRef: createSettings.modalImageRef ?? null,
            appId: intent.appId,
            providerName: intent.name,
            requestSha256: intent.requestSha256,
          });
          providerCreateOperationId = operationId;
          providerCreateBindingKey = binding.key;
        },
        onSandboxCreated: async (created) => {
          createdEstablished = created;
          providerRenewalTarget = {
            backend: ids.backend,
            instanceId: created.instanceId,
          };
          providerRenewedAtMs = Date.now();
          if (
            providerCreateBindingKey &&
            !(await modalSessionMatchesCheckpointProviderBinding(
              settings,
              created.session,
              providerCreateBindingKey,
            ))
          ) {
            throw new Error("Modal creation receipt crossed the fenced provider namespace");
          }
          if (
            rematerialization &&
            (rematerialization.providerBindingKey || rematerialization.legacyCheckpoint)
          ) {
            if (created.backendId !== "modal") {
              throw new WorkspaceArchiveIntegrityError(
                "native_snapshot_reference_invalid",
                "Modal checkpoint restore resolved a non-Modal sandbox backend",
              );
            }
            if (rematerialization.providerBindingKey) {
              if (
                !(await modalSessionMatchesCheckpointProviderBinding(
                  settings,
                  created.session,
                  rematerialization.providerBindingKey,
                ))
              ) {
                throw new WorkspaceArchiveIntegrityError(
                  "native_snapshot_reference_invalid",
                  "Modal checkpoint restore refused because the authenticated provider workspace changed",
                );
              }
            } else {
              const resolved = await resolveModalCheckpointProviderBindingForSession(
                settings,
                created.session,
              );
              if (
                rematerialization.legacyProviderBinding &&
                rematerialization.legacyProviderBinding.key !== resolved.key
              ) {
                throw new WorkspaceArchiveIntegrityError(
                  "native_snapshot_reference_invalid",
                  "Legacy Modal checkpoint restore crossed authenticated provider workspaces",
                );
              }
              rematerialization.legacyProviderBinding = resolved;
            }
          }
          const resumeEnvelope = requirePersistableReplacementSandboxEnvelope(
            await serializeReplacementSandboxEnvelope(created, persistArchiveSource),
            created.backendId,
          );
          const recorded = await recordWarmingSandboxCreated(db, {
            accountId: ids.accountId,
            workspaceId: ids.workspaceId,
            sandboxGroupId: ids.sandboxGroupId,
            expectedEpoch,
            rematerializationId: rematerialization?.id ?? null,
            ...(providerCreateOperationId ? { providerCreateOperationId } : {}),
            ...(created.providerContinuity
              ? { continuityRecovery: created.providerContinuity }
              : {}),
            instanceId: created.instanceId,
            resumeBackendId: created.backendId,
            resumeState: resumeEnvelope,
            ...(created.backendId === "modal"
              ? {
                  providerCreatedAt: providerCreateStartedAt,
                  providerDeadlineAt: new Date(
                    providerCreateStartedAt.getTime() + settings.modalTimeoutSeconds * 1000,
                  ),
                }
              : {}),
            leaseTtlMs,
            // Keep the warming budget after create(): manifest setup and
            // commitWarmingToWarm still run, and can exceed the 90s turn TTL.
            warmingLeaseTtlMs: settings.sandboxLeaseWarmingTtlMs,
          });
          if (!recorded.recorded) {
            throw new SandboxLeaseSupersededError(ids.sandboxGroupId, expectedEpoch);
          }
          // Require the real create receipt before the runtime can start tar
          // extraction. Never fall back to buffering an entire operator copy.
          if (
            portable &&
            (created.backendId !== "modal" ||
              !providerCreateOperationId ||
              created.instanceId === portable.lostInstanceId ||
              !workspaceTarStreamSession(created.session))
          )
            throw new WorkspaceArchiveIntegrityError(
              "archive_hydration_failed",
              "A new streaming Modal destination is required",
            );
          if (created.backendId === "modal") {
            await tagModalSandbox(settings, created.instanceId, {
              leaseId: acquired.lease.id,
              workspaceId: ids.workspaceId,
              sandboxGroupId: ids.sandboxGroupId,
            }).catch(() => undefined);
          }
          throwIfReleasedOrCancelled();
        },
        onWorkspaceRestoreVerifying: async (descriptor: WorkspaceArchiveDescriptor) => {
          if (!rematerialization || descriptor.revision !== rematerialization.selectedRevision) {
            throw new WorkspaceArchiveIntegrityError(
              "archive_metadata_invalid",
              `hydrated archive revision ${descriptor.revision} does not match the selected rematerialization revision`,
            );
          }
          if (rematerialization.legacyCheckpoint) {
            const binding = rematerialization.legacyProviderBinding;
            if (!binding) {
              throw new WorkspaceArchiveIntegrityError(
                "native_snapshot_reference_invalid",
                "Legacy Modal checkpoint restore produced no authenticated provider identity",
              );
            }
            const adopted = await adoptLegacyModalCheckpointArtifact(db, {
              accountId: ids.accountId,
              workspaceId: ids.workspaceId,
              sandboxGroupId: ids.sandboxGroupId,
              leaseId: acquired.lease.id,
              leaseEpoch: expectedEpoch,
              workspaceGeneration: rematerialization.workspaceGeneration,
              slot: "current",
              archiveBase64: rematerialization.legacyCheckpoint.archiveBase64,
              descriptor: rematerialization.legacyCheckpoint.descriptor,
              providerBindingKey: binding.key,
              providerBinding: binding.binding,
              rematerializationId: rematerialization.id,
            });
            if (!adopted) {
              throw new SandboxLeaseSupersededError(ids.sandboxGroupId, expectedEpoch);
            }
            rematerialization.providerBindingKey = binding.key;
          }
          const verifying = await markSandboxRestoreVerifying(db, {
            accountId: ids.accountId,
            workspaceId: ids.workspaceId,
            sandboxGroupId: ids.sandboxGroupId,
            expectedEpoch,
            rematerializationId: rematerialization.id,
          });
          if (!verifying.wrote) {
            throw new SandboxLeaseSupersededError(ids.sandboxGroupId, expectedEpoch);
          }
        },
      });
      createdEstablished = established;
      throwIfReleasedOrCancelled();
      // A sandbox handle is not sufficient evidence that an asynchronous
      // provider's command router is live. Do not publish a warm lease until
      // one bounded no-op exec works.
      // On timeout the catch below terminates the box and rolls warming -> cold;
      // resumeBoxForTurn may then replace a proven-terminated fresh box once.
      if (services.verifySpawnedSandboxReadiness) {
        await services.verifySpawnedSandboxReadiness(established, {
          sandboxGroupId: ids.sandboxGroupId,
        });
      } else {
        await waitForSandboxExecReadiness(
          established,
          MODAL_EXEC_READINESS_TIMEOUT_MS,
          {
            sandboxGroupId: ids.sandboxGroupId,
          },
          cancellationSignal,
        );
      }
      await maybeRenewProviderExpiration(true);
      throwIfReleasedOrCancelled();
      // Fold the LIVE box into a re-resumable envelope and persist it as the
      // lease's resume_state — exactly like the API-direct paths (channel-a.ts /
      // viewer.ts). Without this the turn committed the ORIGINAL session manifest
      // as resume_state, so every LATER op off this lease (Channel-A fs/git/
      // terminal, the desktop viewer, the reaper) cold-restored a FRESH rival box
      // and never saw the turn's live box. Historical state may contribute only
      // durable archive pointers: if live serialization fails, publishing its
      // dead provider identity would pair the replacement instance with the box
      // that initiated recovery.
      // A successful cold hydrate has already proved this archive usable and the
      // replacement box now contains its files. Keep the current + fallback
      // archive pointers on the committed live envelope until a later warm
      // snapshot replaces them. Without this merge, serialization publishes only
      // the new provider id; a second provider loss before the snapshot cadence
      // fires would otherwise make truthful recovery impossible. Failed hydrate
      // attempts terminate the replacement and fail closed; they never publish a
      // clean or mixed workspace.
      const resumeEnvelope = requirePersistableReplacementSandboxEnvelope(
        await serializeReplacementSandboxEnvelope(established, persistArchiveSource),
        established.backendId,
      );
      throwIfReleasedOrCancelled();
      if (
        rematerialization &&
        !established.providerContinuity &&
        established.restoredArchive?.revision !== rematerialization.selectedRevision
      ) {
        throw new WorkspaceArchiveIntegrityError(
          "workspace_fingerprint_mismatch",
          "sandbox restore completed without the exact selected durable archive revision",
        );
      }
      const committed = await commitWarmingToWarm(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.sandboxGroupId,
        expectedEpoch,
        instanceId: established.instanceId,
        // Viewer attach resolves and records the tunnel URL lazily. A headless
        // turn must not touch the optional desktop data plane.
        dataPlaneUrl: null,
        resumeBackendId: established.backendId,
        resumeState: resumeEnvelope,
        // Prices the box's warm time for the size it actually has.
        sandboxSize: establishedSandboxSizeBilling(boxSettings, established),
        ...(freshWorkspaceRecoveryId
          ? { freshWorkspace: { operationId: freshWorkspaceRecoveryId } }
          : established.providerContinuity
            ? { continuityRecovery: established.providerContinuity }
            : rematerialization
              ? {
                  rematerialization: {
                    id: rematerialization.id,
                    verifiedRevision: rematerialization.selectedRevision,
                    ...(portable ? { portableOperationId: portable.operationId } : {}),
                  },
                }
              : {}),
        leaseTtlMs,
      });
      if (!committed.committed || !committed.lease) {
        // A reaper reset our warming row (we were too slow) or a sibling
        // re-established and bumped the epoch. Drop the handle; release our
        // holder; surface supersession. This spawner created the box, so stop it
        // before retrying to avoid an untracked running sandbox.
        const terminated = await terminateEstablishedSandbox(established);
        if (terminated && rematerialization && !established.providerContinuity) {
          await failSandboxRematerialization(db, {
            accountId: ids.accountId,
            workspaceId: ids.workspaceId,
            sandboxGroupId: ids.sandboxGroupId,
            expectedEpoch,
            rematerializationId: rematerialization.id,
            failureCode: committed.reason ?? "warm_commit_rejected",
            retryable: false,
          });
        } else if (terminated) {
          await failWarmingToCold(db, {
            accountId: ids.accountId,
            workspaceId: ids.workspaceId,
            sandboxGroupId: ids.sandboxGroupId,
            expectedEpoch,
          });
        }
        await release();
        throw new SandboxLeaseSupersededError(ids.sandboxGroupId, expectedEpoch);
      }
      published = true;
      holderLeaseHeartbeat = {
        expectedEpoch: committed.lease.leaseEpoch,
        leaseTtlMs,
      };
      await services.onSpawnedSandboxPublished?.();
      throwIfReleasedOrCancelled();
      return {
        established: bindComputeTurn(established, services.computeTurn),
        leaseEpoch: committed.lease.leaseEpoch,
        release,
      };
    } catch (error) {
      if (published) {
        // The published warm box stays for the replacement attempt to resume
        // by exact provider id; ordinary idle drain owns its capture/teardown.
        await release();
        throw error;
      }
      if (error instanceof SandboxLeaseSupersededError) {
        await terminateEstablishedSandbox(createdEstablished);
        await release();
        throw error;
      }
      const terminated = await terminateEstablishedSandbox(createdEstablished);
      // Caught spawn failure: if the just-created sandbox was actually stopped,
      // roll the warming row back to cold so a queued turn can re-acquire and
      // re-spawn. If termination itself failed, keep the recorded instance_id on
      // the warming row; the lease TTL/reaper and Modal orphan sweep are the
      // tracked backstops, and we must not erase the only provider pointer.
      if (terminated) {
        const continuityUnavailable = error instanceof SandboxProviderContinuityUnavailableError;
        // Only proof that the workspace itself is gone ends its lineage as a
        // loss; otherwise the receipt is retired for an archive restore.
        const workspaceAbsent = error instanceof SandboxProviderWorkspaceAbsentError;
        if (rematerialization && !createdEstablished?.providerContinuity) {
          await failSandboxRematerialization(db, {
            accountId: ids.accountId,
            workspaceId: ids.workspaceId,
            sandboxGroupId: ids.sandboxGroupId,
            expectedEpoch,
            rematerializationId: rematerialization.id,
            failureCode: continuityUnavailable
              ? "provider_continuity_unavailable"
              : error instanceof WorkspaceArchiveIntegrityError
                ? error.code
                : "sandbox_rematerialization_failed",
            retryable: continuityUnavailable
              ? error.retryable
              : error instanceof WorkspaceArchiveIntegrityError
                ? error.retryable
                : true,
            ...(continuityUnavailable ? { discardContinuity: true } : {}),
            ...(workspaceAbsent ? { providerWorkspaceAbsent: true } : {}),
          });
        } else {
          await failWarmingToCold(db, {
            accountId: ids.accountId,
            workspaceId: ids.workspaceId,
            sandboxGroupId: ids.sandboxGroupId,
            expectedEpoch,
            ...(continuityUnavailable ? { discardContinuity: true } : {}),
            ...(workspaceAbsent ? { providerWorkspaceAbsent: true } : {}),
          });
        }
      }
      await release();
      recordSandboxWarmingTimeout(services.sandboxMetrics, error);
      if (
        terminated &&
        createdEstablished &&
        error instanceof SandboxExecReadinessTimeoutError &&
        error.instanceId === createdEstablished.instanceId &&
        (createdEstablished.origin === "created" || createdEstablished.origin === "restored") &&
        !createdEstablished.providerContinuity
      ) {
        disposedUnreadyFreshSandboxErrors.add(error);
      }
      throw sandboxProvisionStageError(rematerialization ? "archive_recovery" : "create", error);
    }
  }

  // ATTACHED / REARMED: the box is live (or a sibling is warming it). Resume it
  // BY ID off the committed lease envelope. For an 'attached'-to-warming lease we
  // first wait for the spawner to commit warm, bounded by the explicit warming
  // budget. A cold reset means the spawner died; recover the same turn instead
  // of trying to enter the spawner create path from the attached branch.
  try {
    let leaseEpoch = acquired.lease.leaseEpoch;
    if (acquired.lease.liveness === "warming") {
      leaseEpoch = (await waitForWarm(services, ids)).leaseEpoch;
      holderLeaseHeartbeat = { expectedEpoch: leaseEpoch, leaseTtlMs };
    }
    throwIfReleasedOrCancelled();

    // Prefer the lease's resume_state (the LIVE box the spawner committed) so we
    // re-attach to the SAME box by id, not cold-restore the original session
    // manifest into a rival. Fall back to the session envelope only when the
    // lease carries no resume_state (matches channel-a.ts's attached branch).
    const live = await readLease(db, ids.workspaceId, ids.sandboxGroupId);
    if (
      !live ||
      live.liveness !== "warm" ||
      live.leaseEpoch !== leaseEpoch ||
      live.instanceId === null
    ) {
      throw new SandboxLeaseSupersededError(ids.sandboxGroupId, live?.leaseEpoch ?? leaseEpoch);
    }
    let established: EstablishedSandboxSession;
    try {
      const establish = services.establishAttachedSandbox ?? establishSandboxSessionFromEnvelope;
      established = await establish(settings, live.resumeState, {
        sessionId: ids.sessionId,
        recovery: "resume-only",
        backendOverride: ids.backend as never,
        ...(ids.environment ? { environment: ids.environment } : {}),
        ...(services.sandboxMetrics ? { metrics: services.sandboxMetrics } : {}),
      });
      throwIfReleasedOrCancelled();
      // A durable `warm` row is an ownership assertion, not provider liveness.
      // A provider may have ended the exact box while Opengeni was idle. Prove
      // the command router before handing the session to the
      // agent so terminal evidence enters the atomic warm->cold recovery path
      // below instead of surfacing inside a model-visible tool call.
      if (services.verifyAttachedSandboxReadiness) {
        await services.verifyAttachedSandboxReadiness(established);
      } else {
        await waitForSandboxExecReadiness(
          established,
          MODAL_EXEC_READINESS_TIMEOUT_MS,
          {
            sandboxGroupId: ids.sandboxGroupId,
          },
          cancellationSignal,
        );
      }
      providerRenewalTarget = {
        backend: ids.backend,
        instanceId: established.instanceId,
      };
      await maybeRenewProviderExpiration(true);
      throwIfReleasedOrCancelled();
    } catch (error) {
      if (!isProviderSandboxNotFoundError(ids.backend, error)) {
        throw sandboxProvisionStageError("resume", error);
      }
      const marked = await markWarmLeaseInstanceLost(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.sandboxGroupId,
        expectedEpoch: leaseEpoch,
        expectedInstanceId: live.instanceId,
        expectedBackend: ids.backend,
        providerMaxRemainingLifetimeMs: sandboxProviderMaxRemainingLifetimeMs(
          settings,
          ids.backend as Settings["sandboxBackend"],
        ),
      });
      if (marked.status === "marked") {
        await publishDurableSessionEvents(
          services.bus,
          ids.workspaceId,
          marked.backgroundCommandEvents,
        );
        await services.onSandboxLost?.({
          sandboxGroupId: ids.sandboxGroupId,
          instanceId: live.instanceId,
          leaseEpoch: marked.lease.leaseEpoch,
        });
        await signalBackgroundCommandWakes(
          marked.backgroundCommandWakes,
          backgroundCommandWakeSender(services.wakeSessionWorkflow),
        );
        throw new SandboxLeaseInstanceLostError(
          ids.sandboxGroupId,
          marked.lease.leaseEpoch,
          live.instanceId,
        );
      }
      throw new SandboxLeaseSupersededError(
        ids.sandboxGroupId,
        marked.lease?.leaseEpoch ?? leaseEpoch,
      );
    }
    throwIfReleasedOrCancelled();
    return {
      established: bindComputeTurn(established, services.computeTurn),
      leaseEpoch,
      release,
    };
  } catch (error) {
    await release();
    recordSandboxWarmingTimeout(services.sandboxMetrics, error);
    throw error;
  }
}

/**
 * Poll a warming lease until the spawner commits warm. If the warming row is
 * reset to cold (the spawner died and the reaper reset it), surface supersession
 * so the turn is re-dispatched and can enter the normal spawner branch from
 * acquireLease. Bounded by OPENGENI_SANDBOX_WARMING_TIMEOUT_MS, not the lease TTL.
 */
async function waitForWarm(
  services: SandboxResumeServices,
  ids: ResumeBoxIds,
): Promise<{ leaseEpoch: number }> {
  const { db, settings } = services;
  let lease: Awaited<ReturnType<typeof waitWhileLeaseWarming>>;
  try {
    // A cancelled waiter owns no box and must not keep polling for up to the
    // warming budget: its activity finalizer joins this exact promise.
    lease = await waitWhileLeaseWarming(db, ids.workspaceId, ids.sandboxGroupId, {
      timeoutMs: settings.sandboxWarmingTimeoutMs,
      pollMs: WARMING_POLL_INTERVAL_MS,
      signal: services.cancellationSignal,
    });
  } catch (error) {
    if (!services.cancellationSignal?.aborted) throw error;
    throw services.cancellationSignal.reason instanceof Error
      ? services.cancellationSignal.reason
      : new Error("Sandbox warming wait was cancelled with its owning turn attempt");
  }
  if (!lease) {
    // Lease vanished (cold-reaped). Re-dispatch from scratch.
    throw new SandboxLeaseSupersededError(ids.sandboxGroupId, 0);
  }
  if (lease.liveness === "warm") {
    return { leaseEpoch: lease.leaseEpoch };
  }
  if (lease.liveness === "draining") {
    // The warming attempt either failed into drain or committed+released before
    // this waiter observed it. Re-dispatch so acquireLease can re-arm or spawn
    // through the normal path.
    throw new SandboxLeaseSupersededError(ids.sandboxGroupId, lease.leaseEpoch);
  }
  if (lease.liveness === "cold") {
    if (isRetryableDegradedRestore(lease.recovery.restore)) {
      // The elected spawner hit a transient archive verification failure.
      // Re-enter admission so one caller can become the next fenced spawner;
      // the archive remains authoritative and must not become terminal.
      throw new SandboxLeaseSupersededError(ids.sandboxGroupId, lease.leaseEpoch);
    }
    if (
      lease.recovery.restore.status === "degraded" ||
      lease.recovery.restore.status === "unrecoverable"
    ) {
      throw new SandboxLeaseRecoveryBlockedError(
        ids.sandboxGroupId,
        lease.leaseEpoch,
        lease.recovery.restore.status === "degraded" ? "restore_degraded" : "restore_unrecoverable",
        lease.recovery,
      );
    }
    // The spawner died; re-dispatch so the normal acquireLease path can win
    // cold->warming and run the full spawner branch.
    throw new SandboxLeaseSupersededError(ids.sandboxGroupId, lease.leaseEpoch);
  }
  // The wait budget bounds this activity, not the elected creator's work.
  // Large verified restores can exceed it while the creator keeps its warming
  // lease alive. Yield to same-turn lifecycle recovery without replacing that
  // box. Only the creator renews warming expiry; an abandoned owner still goes
  // through the normal reaper and epoch fence on the next admission.
  throw new SandboxLeaseTransitionError(
    ids.sandboxGroupId,
    lease.leaseEpoch,
    "provider_recovery_in_progress",
    lease.backend,
    lease.instanceId,
    lease.liveness,
  );
}
