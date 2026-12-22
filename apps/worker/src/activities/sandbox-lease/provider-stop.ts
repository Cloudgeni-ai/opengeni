import {
  effectiveSandboxDrainProviderSnapshotTimeoutMs,
  sandboxDeadlineMandatoryCaptureLeadMs,
} from "@opengeni/config";
import { type LeaseSnapshot, readLease, readWorkspaceArchiveCapturePreflight } from "@opengeni/db";
import {
  type DockerHostWorkspaceRelease,
  type ProviderWorkspaceCapturePolicy,
  type VerifiedWorkspaceArchivePayload,
  WORKSPACE_SIZE_PROBE_TIMEOUT_SECONDS,
  assertConsistentSandboxProviderIdentity,
  // Normal drain teardown builds the client and resumes the envelope directly:
  // a live box gets its /workspace persisted before termination, while a gone
  // box is typed as provider loss. Stale capture reconciliation separately uses
  // establishSandboxSessionFromEnvelope in strict resume-only mode so it can
  // reuse the runtime's provider-ready proof without ever cold-restoring.
  captureWorkspaceArchiveForStorage,
  createSandboxClientForBackend,
  deserializeSandboxSessionStateEnvelope,
  disposeWorkspaceArchive,
  findRebuildableWorkspacePaths,
  isProviderSandboxNotFoundError,
  isRetiredSandboxBackendError,
  prepareProviderForTeardownAfterCapture,
  probeRemoteWorkspaceSize,
  providerDrainCaptureIsPointInTime,
  providerWorkspaceCapturePolicy,
  resolveModalCheckpointProviderBindingForSession,
  resumeExactSandboxSession,
  sandboxBackendForSdkBackendId,
  terminateManagedSandboxSession,
  terminateModalSandboxById,
  workspaceSizeFromArchiveDescriptor,
} from "@opengeni/runtime/sandbox";
import { randomUUID } from "node:crypto";
import { recordSandboxDockerWorkspaceRelease } from "../../observability-metrics/sandbox-fleet";
import { recordSandboxDrainCaptureFallback } from "../../observability-metrics/sandbox-drains";
import { recordSandboxWorkspaceSnapshotSize } from "../../observability-metrics/sandbox-checkpoints";
import type { startModalTarReader } from "../../sandbox-archive-storage";
import { warnDrainSnapshotFailure } from "../../sandbox-snapshot-diagnostics";
import type { ControlActivityServices as ActivityServices } from "../types";
import {
  SANDBOX_DRAIN_REDUCED_CAPTURE_MAX_BYTES,
  SANDBOX_DRAIN_REDUCED_INLINE_CAPTURE_MAX_BYTES,
  SANDBOX_DRAIN_STOP_LATE_SAVE_SETTLE_MS,
  type SandboxDrainCaptureFallback,
  SandboxProviderCaptureTimeoutError,
  awaitProviderCaptureWithLatePublication,
  markSandboxDrainCaptureFailure,
  sandboxDrainCaptureSettlingInProcess,
  trackSettlingDrainCapture,
} from "./drain-capture";
import { withRetainedProcessProbeTimeout } from "./probe-session";
import type {
  CreateSandboxClientForBackendFn,
  DrainCaptureDisposition,
  DrainSandboxClient,
  PersistArchiveFn,
  PersistableSession,
  ProviderTerminationOutcome,
} from "./types";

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
