import { sandboxArchiveCaptureTimeoutMs } from "@opengeni/config";
import { parseWorkspaceArchiveObjectRef } from "@opengeni/contracts";
import {
  claimWorkspaceArchiveCapture,
  leaseMayHaveUntrackedWriters,
  markSandboxCheckpointArtifactDeletePending,
  persistWarmSnapshot,
  readLease,
  registerSandboxCheckpointArtifact,
  reinstateTurnLeaseHolder,
  releaseWorkspaceArchiveCapture,
} from "@opengeni/db";
import { sandboxLeaseTelemetryKey } from "@opengeni/observability";
import {
  type VerifiedWorkspaceArchivePayload,
  WorkspaceArchiveIntegrityError,
  type WorkspaceCaptureSkipReason,
  captureWorkspaceArchiveForStorage,
  describeLegacyNativeSnapshotArchive,
  disposeWorkspaceArchive,
  inlineWorkspaceArchiveForRestore,
  parseWorkspaceArchiveDescriptor,
  providerWorkspaceCapturePolicy,
  resolveModalCheckpointProviderBindingForSession,
  workspaceArchiveObjectRestoresFromSpool,
} from "@opengeni/runtime";
import type { ObjectStorage } from "@opengeni/storage";
import { randomUUID } from "node:crypto";
import {
  createWorkspaceArchiveTransferTally,
  persistWorkspaceArchiveCandidate,
  putVersion1TarArchiveOrInline,
  reportWorkspaceCaptureTransfer,
  startModalTarReader,
  workspaceArchiveSourceReadBytes,
} from "../sandbox-archive-storage";
import { safeSnapshotError } from "../sandbox-snapshot-diagnostics";
import { SnapshotTimeoutError } from "./readiness";
import { type SandboxResumeServices, sandboxLeaseHolderIdForAttempt } from "./services";

async function resolveModalCheckpointBindingBeforeCapture(
  settings: SandboxResumeServices["settings"],
  session: unknown,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<typeof resolveModalCheckpointProviderBindingForSession>>> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("workspace snapshot identity lookup cancelled");
  }
  const pending = resolveModalCheckpointProviderBindingForSession(settings, session);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let cancelListener: (() => void) | undefined;
  try {
    return await Promise.race([
      pending,
      ...(signal
        ? [
            new Promise<never>((_resolve, reject) => {
              cancelListener = () =>
                reject(signal.reason ?? new Error("workspace snapshot identity lookup cancelled"));
              signal.addEventListener("abort", cancelListener, { once: true });
              if (signal.aborted) cancelListener();
            }),
          ]
        : []),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new SnapshotTimeoutError(settings.sandboxSnapshotTimeoutMs)),
          settings.sandboxSnapshotTimeoutMs,
        );
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
    if (cancelListener) signal?.removeEventListener("abort", cancelListener);
  }
}

export function workspaceArchiveFieldsFromEnvelope(
  envelope: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  const sessionState =
    envelope && typeof envelope.sessionState === "object" && envelope.sessionState !== null
      ? (envelope.sessionState as Record<string, unknown>)
      : null;
  const archive = sessionState?.workspaceArchive;
  const archiveRef = parseWorkspaceArchiveObjectRef(sessionState?.workspaceArchiveRef);
  const hasInline = typeof archive === "string" && archive.length > 0;
  if (!hasInline && !archiveRef) {
    return null;
  }
  const previous = sessionState?.workspaceArchivePrev;
  const previousRef = parseWorkspaceArchiveObjectRef(sessionState?.workspaceArchivePrevRef);
  const metadata = sessionState?.workspaceArchiveMeta;
  const previousMetadata = sessionState?.workspaceArchivePrevMeta;
  const capturedAt = sessionState?.workspaceArchiveAt;
  return {
    ...(hasInline && !archiveRef ? { workspaceArchive: archive } : {}),
    ...(archiveRef ? { workspaceArchiveRef: archiveRef } : {}),
    ...(metadata !== undefined ? { workspaceArchiveMeta: metadata } : {}),
    ...(typeof previous === "string" && previous.length > 0 && !previousRef
      ? { workspaceArchivePrev: previous }
      : {}),
    ...(previousRef ? { workspaceArchivePrevRef: previousRef } : {}),
    ...(previousMetadata !== undefined ? { workspaceArchivePrevMeta: previousMetadata } : {}),
    ...(typeof capturedAt === "string" && capturedAt.length > 0
      ? { workspaceArchiveAt: capturedAt }
      : {}),
  };
}

export async function materializeSpawnEnvelopeArchive(
  envelope: unknown,
  objectStorage: ObjectStorage | null | undefined,
): Promise<unknown> {
  if (!envelope || typeof envelope !== "object") return envelope;
  const record = envelope as Record<string, unknown>;
  const sessionState =
    record.sessionState &&
    typeof record.sessionState === "object" &&
    !Array.isArray(record.sessionState)
      ? (record.sessionState as Record<string, unknown>)
      : null;
  if (!sessionState || !parseWorkspaceArchiveObjectRef(sessionState.workspaceArchiveRef)) {
    return envelope;
  }
  if (!objectStorage) {
    throw new WorkspaceArchiveIntegrityError(
      "archive_storage_unavailable",
      "workspace archive object storage is not configured",
      { retryable: true },
    );
  }
  // Cold restore spools portable archives from object storage itself, after
  // verifying them, and streams them into the new box.
  if (workspaceArchiveObjectRestoresFromSpool(sessionState)) return envelope;
  return {
    ...record,
    sessionState: await inlineWorkspaceArchiveForRestore(sessionState, (key) =>
      objectStorage.getObjectBytes(key),
    ),
  };
}

export function legacyNativeArchiveFromEnvelope(
  envelope: Record<string, unknown> | null | undefined,
) {
  const sessionState =
    envelope && typeof envelope.sessionState === "object" && envelope.sessionState !== null
      ? (envelope.sessionState as Record<string, unknown>)
      : null;
  if (!sessionState) return null;
  const existing = parseWorkspaceArchiveDescriptor(sessionState.workspaceArchiveMeta);
  if (existing?.version === 2) return null;
  return describeLegacyNativeSnapshotArchive(
    sessionState.workspaceArchive,
    existing?.version === 1 ? Date.parse(existing.capturedAt) : Date.now(),
  );
}

export type SandboxDeadlineRotationCheckpointResult = {
  /** The exact established epoch still carries a requested rotation and a
   * complete current-generation archive: the turn may abort orderly. */
  checkpointed: boolean;
  /** What the defense-in-depth holder step observed before the capture. */
  holder: Awaited<ReturnType<typeof reinstateTurnLeaseHolder>>["status"];
  lease: Awaited<ReturnType<typeof readLease>>;
};

/**
 * The orderly provider-deadline rotation checkpoint for one running turn. The
 * turn-side lease heartbeat calls this once it observes a rotation-fenced lease
 * at its established epoch/instance; `checkpointed: true` licenses the
 * SandboxDeadlineRotationError abort that hands the same logical turn to the
 * cold successor.
 *
 * Defense in depth: the warm capture claim requires exactly this turn's holder.
 * If that holder was lost while the attempt is still the active writer (a stale
 * release, a reap race), `reinstateTurnLeaseHolder` puts it back under the
 * exact epoch/instance fence before the capture, so a lost holder cannot
 * silently disable the orderly abort and leave the reaper to terminate the box
 * under the running turn. Never captures when the epoch/instance changed.
 */
export async function persistSandboxDeadlineRotationCheckpoint(
  services: SandboxResumeServices,
  ids: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    sandboxGroupId: string;
  },
  session: unknown,
  expected: { leaseEpoch: number; instanceId: string },
  signal?: AbortSignal,
): Promise<SandboxDeadlineRotationCheckpointResult> {
  const { db, settings } = services;
  // A cancelled attempt must never briefly regain its holder: its eager
  // cancellation listener may already have released it, and reinstating here
  // would pin the lease behind an attempt that is being torn down.
  if (signal?.aborted) {
    return { checkpointed: false, holder: "attempt_fenced", lease: null };
  }
  const reinstated = await reinstateTurnLeaseHolder(db, {
    accountId: ids.accountId,
    workspaceId: ids.workspaceId,
    sandboxGroupId: ids.sandboxGroupId,
    sessionId: ids.sessionId,
    attemptId: ids.attemptId,
    expectedEpoch: expected.leaseEpoch,
    expectedInstanceId: expected.instanceId,
    leaseTtlMs: settings.sandboxLeaseTtlMs,
  });
  if (reinstated.status === "reinstated") {
    const message = "sandbox rotation checkpoint reinstated the live turn holder";
    const fields = {
      workspaceId: ids.workspaceId,
      sessionId: ids.sessionId,
      sandboxGroupId: ids.sandboxGroupId,
      leaseEpoch: expected.leaseEpoch,
      liveness: reinstated.lease.liveness,
    };
    if (services.observability) services.observability.warn(message, fields);
    else console.warn(message, fields);
  }
  if (reinstated.status !== "present" && reinstated.status !== "reinstated") {
    return { checkpointed: false, holder: reinstated.status, lease: null };
  }
  await maybePersistWarmWorkspaceSnapshot(
    services,
    ids,
    session,
    expected.leaseEpoch,
    signal,
    true,
  );
  const lease = await readLease(db, ids.workspaceId, ids.sandboxGroupId);
  const checkpointed =
    lease?.leaseEpoch === expected.leaseEpoch &&
    lease.instanceId === expected.instanceId &&
    lease.rotationRequestedAt !== null &&
    lease.archiveComplete &&
    signal?.aborted !== true;
  return { checkpointed, holder: reinstated.status, lease };
}

/**
 * MID-SESSION /workspace snapshot (sandbox-file-persistence). The reaper's
 * drain-persist only protects boxes the reaper itself kills; anything else —
 * Modal's hard creation-time timeout catching a session busy past it, provider
 * OOM/infra death — loses everything since the last clean drain (staging
 * session e644e8a8, 2026-07-06: mid-turn box termination cost an unpushed
 * branch + 2 commits). While a turn HOLDS the live box, this folds a fresh
 * snapshot onto the lease through persistWarmSnapshot (the warm sibling of the
 * drain seam: epoch-fenced CAS + atomic throttle re-check) and GCs the
 * superseded snapshot image, bounding worst-case loss of ANY unclean box death
 * to sandboxSnapshotIntervalMs.
 *
 * Never throws and never blocks turn progress semantics: every failure path
 * returns false (the snapshot is protection, not a turn dependency). No-ops
 * when the interval is 0, the backend has no persistWorkspace (selfhosted =
 * the user's machine IS the persistence), or a snapshot newer than the
 * interval already rides the lease.
 */
export type WarmWorkspaceSnapshotPromise = Promise<boolean> & {
  /** Settles only after any provider capture continuation has published or
   * failed and released its exact workspace-capture admission. */
  readonly settled: Promise<void> & {
    readonly tarProgress?: { readonly startedAt: number; readonly lastWriteAt: number | null };
  };
};

/** Who owns a warm checkpoint: the exact turn attempt holding the box, or
 * (`idleCheckpoint`) the reaper checkpointing a box that no turn holds and
 * viewers, interactions or running background commands keep warm. The idle
 * owner is fenced by its exact capture claim alone. Modal tar allows only
 * interactions, not the full native snapshot writer set. */
export type WarmWorkspaceSnapshotOwner = {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
} & (
  | { sessionId: string; turnId: string; attemptId: string; idleCheckpoint?: never }
  | { idleCheckpoint: true; sessionId?: never; turnId?: never; attemptId?: never }
);

export function maybePersistWarmWorkspaceSnapshot(
  services: SandboxResumeServices,
  ids: WarmWorkspaceSnapshotOwner,
  session: unknown,
  leaseEpoch: number,
  signal?: AbortSignal,
  force = false,
): WarmWorkspaceSnapshotPromise {
  let continuationRegistered = false;
  let resolvePhysicalSettlement: () => void = () => undefined;
  const physicalSettlement = new Promise<void>((resolve) => {
    resolvePhysicalSettlement = resolve;
  });
  // Progress belongs to this exact continuation, not to the turn or to the
  // bounded caller wait. Both heartbeat and turn-end captures are joined.
  const tarProgress = { startedAt: performance.now(), lastWriteAt: null as number | null };
  const result = persistWarmWorkspaceSnapshot(
    services,
    ids,
    session,
    leaseEpoch,
    signal,
    force,
    () => {
      tarProgress.lastWriteAt = performance.now();
    },
    (continuation) => {
      continuationRegistered = true;
      void continuation.then(resolvePhysicalSettlement, resolvePhysicalSettlement);
    },
  );
  void result.then(
    () => {
      if (!continuationRegistered) resolvePhysicalSettlement();
    },
    () => {
      if (!continuationRegistered) resolvePhysicalSettlement();
    },
  );
  return Object.assign(result, { settled: Object.assign(physicalSettlement, { tarProgress }) });
}

async function persistWarmWorkspaceSnapshot(
  services: SandboxResumeServices,
  ids: WarmWorkspaceSnapshotOwner,
  session: unknown,
  leaseEpoch: number,
  signal: AbortSignal | undefined,
  force: boolean,
  onTarWrite: () => void,
  registerOwnedContinuation: (continuation: Promise<void>) => void,
): Promise<boolean> {
  const { db, settings } = services;
  const warnSnapshotFailure = (message: string, error: unknown): void => {
    const fields = {
      ...safeSnapshotError(error),
      sandboxLeaseKey: sandboxLeaseTelemetryKey(ids.workspaceId, ids.sandboxGroupId),
      leaseEpoch,
    };
    try {
      if (services.observability) services.observability.warn(message, fields);
      else console.warn(message, fields);
    } catch {
      // Diagnostics cannot change provider settlement or capture-gate cleanup.
    }
  };
  const reportSkipped = (backend: unknown, reason: WorkspaceCaptureSkipReason): void => {
    try {
      services.sandboxMetrics?.onWorkspaceCaptureSkipped?.({
        backend: typeof backend === "string" ? backend : "unknown",
        reason,
      });
    } catch {
      // Telemetry never changes whether a checkpoint is attempted.
    }
  };
  const intervalMs = settings.sandboxSnapshotIntervalMs;
  if (intervalMs <= 0 && !force) {
    return false;
  }
  const persistable = session as {
    persistWorkspace?: () => Promise<Uint8Array | undefined>;
    persistWorkspaceTar?: () => Promise<Uint8Array | undefined>;
    backendId?: unknown;
    state?: {
      workspacePersistence?: unknown;
      providerState?: { workspacePersistence?: unknown };
    };
  };
  if (
    typeof persistable.persistWorkspace !== "function" &&
    typeof persistable.persistWorkspaceTar !== "function"
  ) {
    console.error("mid-session workspace snapshot skipped (no persist primitive)", {
      backendId: typeof persistable.backendId === "string" ? persistable.backendId : null,
    });
    reportSkipped(persistable.backendId, "no_persist_primitive");
    return false;
  }
  // Filesystem and directory snapshots create retained Images without
  // terminating the source Sandbox. (Modal's termination warning applies to
  // memory snapshots.) They are therefore the preferred warm-checkpoint path:
  // the durable capture gate pauses Opengeni commands while the provider reads
  // the filesystem, then the same live instance continues serving the turn.
  const workspacePersistence =
    persistable.state?.workspacePersistence ??
    persistable.state?.providerState?.workspacePersistence;
  if (signal?.aborted) {
    return false;
  }
  try {
    // Resolve the provider namespace before taking the durable capture gate.
    // This work cannot pause or mutate the box, so keeping it outside the claim
    // minimizes the time that command admission must wait.
    const lease = await readLease(db, ids.workspaceId, ids.sandboxGroupId);
    const canWarmCapture =
      lease?.liveness === "warm" && lease.instanceId !== null && lease.leaseEpoch === leaseEpoch;
    const canForceDrainingCapture =
      force === true &&
      lease?.liveness === "draining" &&
      lease.instanceId !== null &&
      lease.leaseEpoch === leaseEpoch;
    const turnOwner = ids.idleCheckpoint === true ? null : ids;
    if (!lease || (!canWarmCapture && (!canForceDrainingCapture || !turnOwner))) {
      console.error("mid-session workspace snapshot skipped (lease not warm)", {
        sandboxGroupId: ids.sandboxGroupId,
        expectedEpoch: leaseEpoch,
        liveness: lease?.liveness ?? null,
        leaseEpoch: lease?.leaseEpoch ?? null,
        hasInstance: lease?.instanceId !== null && lease?.instanceId !== undefined,
      });
      reportSkipped(lease?.backend ?? persistable.backendId, "lease_not_warm");
      return false;
    }
    // A checkpoint of this exact mutation generation already protects every
    // settled operation admitted so far. Capturing it again cannot improve the
    // recovery point, even when the wall-clock interval has elapsed. An
    // attached viewer or interaction can write without advancing the
    // generation; the claim then decides whether the box is really clean.
    if (lease.archiveComplete && !leaseMayHaveUntrackedWriters(lease)) {
      return false;
    }
    if (lease.instanceId === null) {
      return false;
    }
    const instanceId = lease.instanceId;
    const captureLiveness: "warm" | "draining" = canWarmCapture ? "warm" : "draining";
    const capturePolicy = providerWorkspaceCapturePolicy(lease.backend, session);
    if (!capturePolicy || capturePolicy.liveInstance !== "preserved") {
      console.error("mid-session workspace snapshot skipped (capture policy)", {
        sandboxGroupId: ids.sandboxGroupId,
        backend: lease.backend,
        liveInstance: capturePolicy?.liveInstance ?? null,
      });
      reportSkipped(lease.backend, "capture_policy");
      return false;
    }
    if (!force && capturePolicy.warmCheckpoints === "forced_only") {
      // The provider persists the live sandbox itself: reading it for a
      // periodic recovery point would only cost a capture (and on compute,
      // keep the sandbox awake).
      reportSkipped(lease.backend, "capture_policy");
      return false;
    }
    const nativeModalPersistence =
      workspacePersistence === "snapshot_filesystem" ||
      workspacePersistence === "snapshot_directory";
    const modalTarCapture = lease.backend === "modal" && workspacePersistence === "tar";
    if (!turnOwner && !nativeModalPersistence && !modalTarCapture) {
      reportSkipped(lease.backend, "capture_policy");
      return false;
    }
    const checkpointBinding = nativeModalPersistence
      ? await resolveModalCheckpointBindingBeforeCapture(settings, persistable, signal)
      : null;
    if (signal?.aborted) return false;

    const captureId = randomUUID();
    const captureTimeoutMs = sandboxArchiveCaptureTimeoutMs(settings);
    const claimed = await claimWorkspaceArchiveCapture(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.sandboxGroupId,
      captureId,
      expectedEpoch: leaseEpoch,
      expectedInstanceId: instanceId,
      liveness: captureLiveness,
      captureTimeoutMs,
      minIntervalMs: force ? 0 : intervalMs,
      providerReplaySafe: capturePolicy.takeover === "same_request",
      takeoverSafe: capturePolicy.takeover !== "exclusive",
      // Modal pauses the box for a native snapshot, so the image is one
      // instant even while background commands run.
      pointInTimeCapture: nativeModalPersistence,
      modalTarCapture,
      ...(captureLiveness !== "warm"
        ? {}
        : turnOwner
          ? {
              warmAttempt: {
                sessionId: turnOwner.sessionId,
                turnId: turnOwner.turnId,
                attemptId: turnOwner.attemptId,
                holderId: sandboxLeaseHolderIdForAttempt(turnOwner.attemptId),
              },
            }
          : { idleCheckpoint: true }),
    });
    if (claimed.status !== "claimed") {
      // A scheduled interval not being due is normal, including after a failed
      // attempt. Do not turn every ten-second heartbeat into an error log.
      if (claimed.status === "throttled" || claimed.status === "clean") return false;
      console.error("mid-session workspace snapshot skipped (capture claim)", {
        sandboxGroupId: ids.sandboxGroupId,
        status: claimed.status,
      });
      reportSkipped(lease.backend, claimed.status);
      return false;
    }

    let timeout: ReturnType<typeof setTimeout> | undefined;
    // Stamp WHEN this capture started: persistWarmSnapshot orders warm snapshots
    // by capture-initiation, not land time, so a slower heartbeat capture that
    // started earlier can never overwrite a fresher turn-end capture that landed
    // first (the bounded-wait race Bugbot flagged).
    const capturedAtMs = Date.now();
    const registerCandidate = async (
      archive: VerifiedWorkspaceArchivePayload,
    ): Promise<{ id: string } | null> => {
      if (
        archive.kind === "host_spool" ||
        archive.kind === "stored_object" ||
        archive.descriptor.version !== 2 ||
        (archive.descriptor.provider !== "modal_snapshot_filesystem" &&
          archive.descriptor.provider !== "modal_snapshot_directory")
      ) {
        return null;
      }
      if (!checkpointBinding) {
        throw new Error("Modal native snapshot has no exact session provider identity");
      }
      return await registerSandboxCheckpointArtifact(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.sandboxGroupId,
        sourceLeaseId: claimed.claim.leaseId,
        sourceLeaseEpoch: leaseEpoch,
        sourceInstanceId: instanceId,
        sourceWorkspaceGeneration: claimed.claim.workspaceGeneration,
        providerBindingKey: checkpointBinding.key,
        providerBinding: checkpointBinding.binding,
        workspaceArchive: archive.base64,
        workspaceArchiveMeta: archive.descriptor,
      });
    };

    const abandonCandidate = async (artifactId: string, reason: string): Promise<void> => {
      await markSandboxCheckpointArtifactDeletePending(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        artifactId,
        reason,
      }).catch(() => undefined);
    };
    // A provider-native capture is not cancellable. Keep one owned continuation
    // alive through provider settlement even if this caller's bounded wait or
    // turn signal resolves first. Its finally block is the only normal release
    // of the exact admission gate; a late callback cannot release a successor.
    // A host-backed spool capture reads the workspace locally, so it is
    // stopped at the snapshot timeout instead: its rejection is the physical
    // end of the reads, and holding the write fence for an unbounded local
    // read would turn a slow host into failed workspace writes.
    const captureAbort = new AbortController();
    const captureAbortTimer = setTimeout(
      () => captureAbort.abort(new SnapshotTimeoutError(settings.sandboxSnapshotTimeoutMs)),
      settings.sandboxSnapshotTimeoutMs,
    );
    captureAbortTimer.unref?.();
    const captureAndPublish = (async (): Promise<boolean> => {
      const captureStarted = performance.now();
      let captureOutcome: "completed" | "failed" = "failed";
      let archive: VerifiedWorkspaceArchivePayload | undefined;
      let candidate: { id: string } | null = null;
      let publicationAttempted = false;
      let reader: Awaited<ReturnType<typeof startModalTarReader>> = null;
      const transfer = createWorkspaceArchiveTransferTally();
      try {
        if (modalTarCapture && !force && captureLiveness === "warm") {
          reader = await startModalTarReader(
            db,
            ids.accountId,
            ids.workspaceId,
            claimed.lease,
            captureId,
            session,
            services.objectStorage,
            {
              ...(services.sandboxMetrics ? { metrics: services.sandboxMetrics } : {}),
              tally: transfer,
            },
          );
        }
        archive = await captureWorkspaceArchiveForStorage(
          session,
          capturedAtMs,
          {
            requestId: claimed.claim.providerRequestId,
            strategy: capturePolicy.strategy,
            ...(reader ? { modalTarReader: { ...reader.options, onWrite: onTarWrite } } : {}),
            signal: captureAbort.signal,
          },
          Boolean(services.objectStorage),
        );
        clearTimeout(captureAbortTimer);
        if (reader && !(await reader.current())) return false;
        candidate = await registerCandidate(archive);
        const archiveDescriptor = archive.descriptor;
        const revalidated = archive.kind === "stored_object" ? archive.revalidated : undefined;
        transfer.sourceReadBytes += workspaceArchiveSourceReadBytes(
          "base64" in archive ? archive.base64 : archive,
          archive.descriptor,
        );
        const published = await putVersion1TarArchiveOrInline({
          backend: lease.backend,
          objectStorage: services.objectStorage,
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sandboxGroupId: ids.sandboxGroupId,
          archive,
          ...(services.sandboxMetrics ? { metrics: services.sandboxMetrics } : {}),
          tally: transfer,
        });
        publicationAttempted = true;
        const { wrote } = await persistWorkspaceArchiveCandidate({
          ...(services.objectStorage ? { objectStorage: services.objectStorage } : {}),
          ...(published.workspaceArchiveRef && !revalidated
            ? { ref: published.workspaceArchiveRef }
            : {}),
          persist: () =>
            persistWarmSnapshot(db, {
              accountId: ids.accountId,
              workspaceId: ids.workspaceId,
              ...(turnOwner
                ? {
                    sessionId: turnOwner.sessionId,
                    turnId: turnOwner.turnId,
                    attemptId: turnOwner.attemptId,
                  }
                : { idleCheckpoint: true as const }),
              sandboxGroupId: ids.sandboxGroupId,
              expectedEpoch: leaseEpoch,
              expectedInstanceId: instanceId,
              expectedWorkspaceGeneration: claimed.claim.workspaceGeneration,
              captureId,
              workspaceArchiveMeta: archiveDescriptor,
              ...(revalidated ? { revalidatedAt: revalidated.at } : {}),
              ...published,
              checkpointArtifactId: candidate?.id ?? null,
              minIntervalMs: force ? 0 : intervalMs,
              capturedAtMs,
            }),
        });
        if (!wrote && candidate) {
          await abandonCandidate(candidate.id, "snapshot_publication_fenced");
        }
        if (wrote) captureOutcome = "completed";
        return wrote;
      } catch (error) {
        if (candidate && !publicationAttempted)
          await abandonCandidate(candidate.id, "snapshot_capture_failed");
        throw error;
      } finally {
        clearTimeout(captureAbortTimer);
        await disposeWorkspaceArchive(archive).catch(() => {
          console.warn("workspace archive spool cleanup failed");
        });
        await reader?.finish();
        await releaseWorkspaceArchiveCapture(db, {
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sandboxGroupId: ids.sandboxGroupId,
          captureId,
          expectedEpoch: leaseEpoch,
          expectedInstanceId: instanceId,
        }).catch((error) => {
          captureOutcome = "failed";
          warnSnapshotFailure("mid-session workspace capture gate release failed", error);
        });
        try {
          services.sandboxMetrics?.onWorkspaceCapture?.({
            backend: lease.backend,
            outcome: captureOutcome,
            durationSeconds: Math.max(0, performance.now() - captureStarted) / 1_000,
          });
        } catch {
          // A completed capture and released gate cannot depend on telemetry.
        }
        if (archive) {
          reportWorkspaceCaptureTransfer(
            services.sandboxMetrics,
            { backend: lease.backend, operation: "checkpoint" },
            transfer,
          );
        }
      }
    })();
    const settled = captureAndPublish.then(
      (persisted) => ({ kind: "settled" as const, persisted }),
      (error) => {
        warnSnapshotFailure("mid-session workspace snapshot failed (turn unaffected)", error);
        return { kind: "settled" as const, persisted: false };
      },
    );
    registerOwnedContinuation(settled.then(() => undefined));
    let cancelListener: (() => void) | undefined;
    const outcome = await Promise.race([
      settled,
      ...(signal
        ? [
            new Promise<{ kind: "cancelled" }>((resolve) => {
              cancelListener = () => resolve({ kind: "cancelled" });
              signal.addEventListener("abort", cancelListener, { once: true });
              if (signal.aborted) cancelListener();
            }),
          ]
        : []),
      new Promise<{ kind: "timed_out" }>((resolve) => {
        timeout = setTimeout(
          () => resolve({ kind: "timed_out" }),
          settings.sandboxSnapshotTimeoutMs,
        );
      }),
    ]).finally(() => {
      if (timeout) clearTimeout(timeout);
      if (cancelListener) signal?.removeEventListener("abort", cancelListener);
    });
    // A timed-out/cancelled local waiter deliberately leaves the already-owned
    // provider continuation running; `settled` has both rejection handling and
    // exact claim cleanup, so it cannot leak an unhandled promise or artifact.
    return outcome.kind === "settled" ? outcome.persisted : false;
  } catch (error) {
    // A failed snapshot does not fail the turn. Physical captures can still
    // fence commands until their exact gate settles; the caller timeout is not
    // permission to release that gate. The next eligible tick can retry.
    warnSnapshotFailure("mid-session workspace snapshot failed (turn unaffected)", error);
    return false;
  }
}
