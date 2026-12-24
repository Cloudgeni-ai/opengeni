// apps/api/src/sandbox/viewer.ts — the API-DIRECT viewer-holder lifecycle (P1.4).
//
// A viewer (a human watching a session's box) acquires a `viewer` holder on the
// GROUP lease so the box stays warm WHILE WATCHED — liveness = turn OR viewer
// (the §C group-refcount win). All IN-PROCESS: the API runs the cold->warming
// CAS as a Postgres txn it owns, resumes the box BY ID via the leaf
// (@opengeni/runtime/sandbox), and never signals Temporal or a worker.
//
//   attach  -> acquireLease(kind:'viewer') under FOR UPDATE + cold->warming CAS.
//              spawner role  -> establish the box in-process + commitWarmingToWarm.
//              attached/rearmed -> the holder alone keeps the box warm.
//              lifecycle claim -> wait for settlement; true epoch supersession
//              -> release + surface a 409.
//   heartbeat -> heartbeatLeaseHolderStatus (epoch-fenced) refreshes the holder TTL.
//   detach  -> releaseLeaseHolder (idempotent); the reaper (P1.3) stop()s the
//              box at refcount 0 past the drain grace.
//
// The desktop pixel tunnel-URL mint + the un-redacted acknowledgment + the
// scoped token are P3/P4. Here we surface only the holder lifecycle + the
// lease's recorded data_plane_url (null until P4 mints it).

import { createHash } from "node:crypto";
import {
  sandboxComputePolicy,
  applyGitAuthPointerEnvironment,
  hasGitCredentialRepositorySelection,
  resolveStreamTokenSecret,
  settingsForSandboxPlanTier,
  settingsForSandboxSize,
  largeSandboxRequest,
  sandboxLifecycleTransitionWaitMs,
  sandboxWarmRateMicrosPerSecond,
  stableSandboxEnvironmentForRun,
  withCurrentSandboxBackend,
} from "@opengeni/config";
import type { SandboxComputePolicy, SandboxPlanLimit, Settings } from "@opengeni/config";
import {
  type AccessGrant,
  type RenewViewerStreamsResponse,
  type Session,
  type StreamUrlRotatedPayload,
} from "@opengeni/contracts";
import {
  acquireLease,
  getLiveEnrollmentConnection,
  getSandbox,
  getSandboxSessionEnvelope,
  heartbeatSessionViewerHolderStatus,
  leaseWarmingPollDelayMs,
  markSandboxProviderReady,
  markWarmLeaseInstanceLost,
  readLease,
  recordLeaseDataPlaneUrl,
  recordLeaseTerminalDataPlaneUrl,
  releaseLeaseHolder,
  SandboxLeaseSupersededError,
  SandboxViewerAdmissionBlockedError,
  SandboxViewerBoxLimitError,
  SandboxOrganizationBoxLimitError,
  SandboxPaidComputeAdmissionError,
  type Database,
  type LeaseHolderHeartbeatStatus,
  type LeaseSnapshot,
  type SandboxRecord,
  getSessionAuthorityEpoch,
  namedSubjectHasLiveWorkspaceAuthority,
} from "@opengeni/db";
import {
  appendAndPublishEvents,
  publishDurableEventsBySession,
  type EventBus,
} from "@opengeni/events";
import { HTTPException } from "hono/http-exception";
import type { ObjectStorage } from "@opengeni/storage";

// The leaf — agent-loop-free. apps/api imports sandbox symbols ONLY from here
// (enforced by sandbox-access-import-guard.test.ts).
import {
  DESKTOP_STREAM_PORT,
  ensureDisplayStack,
  ensureTerminalServer,
  establishSandboxSessionFromEnvelope,
  isProviderSandboxNotFoundError,
  exposeStreamPort,
  mintStreamToken,
  STREAM_TOKEN_DEFAULT_TTL_SECONDS,
  verifyStreamToken,
  desktopCapableBackend,
  NatsControlRpc,
  SandboxResumeIdentityMismatchError,
  SandboxResumeIdentityUnavailableError,
  SelfhostedSandboxClient,
  TERMINAL_STREAM_PORT,
  DisplayStackUnsupportedError,
  TerminalServerUnsupportedError,
  usesAgentTransport,
  verifySandboxExecReadiness,
  StreamPortUnavailableError,
  renewSandboxProviderExpiration,
  type ControlRpc,
  type EstablishedSandboxSession,
  type NatsRequestConnection,
} from "@opengeni/runtime/sandbox";
import {
  managedSessionGroupBackend,
  managedSessionGroupOs,
  providerSettingsForSessionSandboxRuntime,
  relayConfigFromSettings,
  resolveSessionSandboxRuntime,
  verifiedDelegatedHumanAuthorizationForRequest,
} from "@opengeni/core";
import { establishApiSandboxSpawner } from "./rematerialize";
import { ApiHttpError } from "../http/api-error";
import {
  RUNNING_LIMIT_RETRY_AFTER_SECONDS,
  sandboxComputeRefusalRetryAfterSeconds,
} from "./compute-bounds";
import { establishCachedChannelAHandle } from "./channel-a/handle-cache";
import { errorMessage } from "@opengeni/contracts/values";

/** The minimal services a viewer op needs: the DB + settings (lease cadence +
 *  the sandbox client construction the leaf reads from settings). The bus is
 *  optional — only the rotation path (emitting stream.url.rotated to OTHER
 *  viewers) needs it. */
export type ViewerServices = {
  db: Database;
  settings: Settings;
  bus?: EventBus;
  objectStorage?: ObjectStorage | null;
  /** Provider-establish dependency used by API-direct readiness and stream
   *  operations. Production uses the runtime leaf; isolated tests may supply a
   *  deterministic provider without replacing a process-global module. */
  establishSandboxSession?: typeof establishSandboxSessionFromEnvelope;
};

/** A coherent snapshot the routes echo back: the holder id (the viewer's fence-
 *  carrying handle), the lease liveness/epoch, and the recorded data-plane URL
 *  (null until P4 mints the desktop tunnel). */
export type ViewerAttachResult = {
  viewerId: string;
  liveness: LeaseSnapshot["liveness"];
  leaseEpoch: number;
  workspaceGeneration: number | null;
  archiveGeneration: number | null;
  archiveComplete: boolean;
  sandboxGroupId: string;
  // The viewer heartbeat cadence the client must beat at to keep the holder
  // alive (shorter than the viewer-holder TTL the reaper enforces).
  viewerHeartbeatIntervalMs: number;
  // How long a viewer may go without reporting interaction before a box held
  // only by viewers may be drained (null: the idle drain is off).
  viewerIdleDrainMs: number | null;
  // The desktop pixel tunnel URL the viewer connects to directly. Null in P1.4
  // (the mint is P4); surfaced here so the shape is stable.
  dataPlaneUrl: string | null;
};

/**
 * The STABLE run-scoped sandbox environment a COLD box must be created with so
 * that — whether the box is first warmed by an API-direct ATTACH (here) or by the
 * worker TURN — its manifest environment matches the environment the agent later
 * declares for a turn. Without this, an attach-warmed box was created with the
 * BASE allowlist env only (establishSandboxSessionFromEnvelope's
 * collectSandboxEnvironment default), so the next turn's fuller env (git identity
 * + workspace environment + HOME) was missing from the box for its whole life (a
 * live box keeps the environment it was created with). The SDK used to refuse the
 * turn over that difference; Opengeni's agents-core patch now keeps the live
 * box's environment instead, so the parity below is what gives the box the
 * turn's environment.
 *
 * Mirrors the worker turn's STABLE env (config.stableSandboxEnvironmentForRun +
 * the session's attached, decrypted workspace environment + — for a repo-attached
 * session — the stable git-auth POINTERS the turn declares since the token-broker:
 * GIT_ASKPASS / GIT_TERMINAL_PROMPT / bot identity). The pointers carry NO rotating
 * value (the token lives in the box FILE the clone hook seeds), so they are
 * attach-reproducible; omitting them cold-created a box whose env lacked keys the
 * next repo turn's manifest declares whenever a viewer attach (an open session
 * page) won the cold-create race against the first turn.
 */
export async function sessionAttachEnvironment(
  services: ViewerServices,
  workspaceId: string,
  session: Session,
  /** The authenticated route subject driving this attach (0282); recorded on
   *  the materialization audit fact. Null records the legacy service sentinel. */
  attachSubjectId: string | null,
): Promise<Record<string, string>> {
  // The manifest carries deployment constants only (W1): user secrets are
  // resolved per command from `{{secret:…}}` references, never seeded here.
  void attachSubjectId;
  // Build the env with the SESSION's backend, not the deployment default: the
  // stable base is backend-aware (HOME = the descriptor workspaceRoot, and the
  // git token-file/askpass pointers derive from HOME), the box is established
  // with `backendOverride: session.sandboxBackend`, and the worker turn builds
  // the same env from runSettings.sandboxBackend = the session's backend. An
  // attach env keyed off the deployment default would cold-create e.g. an e2b
  // session's box with /workspace-rooted values while its turn declares
  // /home/user ones — the same guard-killed first turn all over again.
  const settingsForSession =
    session.sandboxBackend !== services.settings.sandboxBackend
      ? { ...services.settings, sandboxBackend: session.sandboxBackend }
      : services.settings;
  const environment = stableSandboxEnvironmentForRun(settingsForSession, { workspaceId });
  if (hasGitCredentialRepositorySelection(session.resources)) {
    applyGitAuthPointerEnvironment(environment);
  }
  return environment;
}

/** How often an attach that joined a box still starting reads its lease while
 * most starts finish; after that quick window it reads at the maximum. */
export const VIEWER_WARMING_POLL_INITIAL_MS = 100;
export const VIEWER_WARMING_POLL_MAX_MS = 1_000;

/** Sleep `ms`, ending early with the abort reason when `signal` aborts. */
async function viewerWarmingDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Acquire a `viewer` holder on the group lease, spinning up the box IN-PROCESS
 * when cold. Mirrors the worker's resumeBoxForTurn spawner/attached branches,
 * but with kind:'viewer' and run by the API process — no Temporal, no worker.
 *
 * `viewerId` is the unique-per-connection holder id (a uuid the client carries
 * through heartbeats + detach); generated when absent.
 */
export async function attachViewer(
  services: ViewerServices,
  input: {
    accountId: string;
    workspaceId: string;
    session: Session;
    viewerId?: string;
    /** The authenticated subject attaching this viewer (0281): recorded on
     *  the holder row together with the live session authority epoch. */
    viewerSubjectId?: string;
    /** The authenticated route grant, when one drives the attach. It resolves
     *  the session's Sandbox Environment for an agent attempt as its
     *  initiating human. */
    grant?: AccessGrant;
    /** Cancel lifecycle waiting when the originating HTTP request disconnects. */
    waitSignal?: AbortSignal;
    /** A hold its route owner releases when one operation completes (fleet
     * readiness), not a watching viewer. It cannot keep a box warm on its own,
     * so the viewer-only box limit does not apply. */
    operationScoped?: boolean;
    /** How long ago the attaching page last saw user interaction, when the
     * client reports it. A person-facing attach (not operation-scoped) to a
     * box stopped because its page went unused is refused unless this shows
     * interaction since, or the session was used again. */
    interactionAgeMs?: number;
  },
): Promise<ViewerAttachResult> {
  const { db, settings } = services;
  // A session stored on a removed backend (OpenSandbox) attaches on this
  // deployment's backend, where its saved /workspace is restored.
  const currentSession = withCurrentSandboxBackend(settings, input.session);
  if (currentSession !== input.session) {
    return await attachViewer(services, { ...input, session: currentSession });
  }
  const { accountId, workspaceId } = input;
  const groupBackend = managedSessionGroupBackend(
    settings.sandboxBackend,
    input.session.sandboxBackend,
  );
  if (!groupBackend) {
    throw new HTTPException(409, {
      message: "session has no managed sandbox group to attach",
    });
  }
  const session =
    groupBackend === input.session.sandboxBackend
      ? input.session
      : {
          ...input.session,
          sandboxBackend: groupBackend,
          sandboxOs: managedSessionGroupOs(input.session.sandboxBackend, input.session.sandboxOs),
        };
  const viewerId = input.viewerId ?? crypto.randomUUID();
  const attachSubjectId = claimableSubjectId(input.viewerSubjectId ?? null);
  const attachAuthorityEpoch = attachSubjectId
    ? await getSessionAuthorityEpoch(db, { accountId, workspaceId, sessionId: session.id })
    : null;
  const leaseTtlMs = settings.sandboxLeaseTtlMs;
  const sandboxGroupId = session.sandboxGroupId;
  const sandboxRuntime = await resolveSessionSandboxRuntime(
    db,
    settings,
    session,
    input.grant ? { grant: input.grant } : { subjectId: attachSubjectId },
  );

  const release = async (): Promise<void> => {
    await releaseLeaseHolder(db, {
      accountId,
      workspaceId,
      sandboxGroupId,
      kind: "viewer",
      holderId: viewerId,
      idleGraceMs: settings.sandboxIdleGraceMs,
    });
  };

  let acquired: Awaited<ReturnType<typeof acquireLease>>;
  try {
    acquired = await acquireLease(db, {
      accountId,
      workspaceId,
      sandboxGroupId,
      kind: "viewer",
      holderId: viewerId,
      subjectId: session.id,
      ...(attachSubjectId ? { viewerSubjectId: attachSubjectId } : {}),
      ...(attachAuthorityEpoch !== null ? { viewerAuthorityEpoch: attachAuthorityEpoch } : {}),
      backend: session.sandboxBackend,
      warmBilling: {
        mode: settings.sandboxWarmBillingMode,
        rateMicrosPerSecond: sandboxWarmRateMicrosPerSecond(settings, session.sandboxBackend),
      },
      os: session.sandboxOs,
      image: sandboxRuntime.image,
      imagePolicy: "new_creates_only",
      rigVersionId: session.rigVersionId,
      leaseTtlMs,
      warmingLeaseTtlMs: settings.sandboxWarmingTimeoutMs,
      captureWaitMs: sandboxLifecycleTransitionWaitMs(settings),
      viewerOnlyBoxLimit: input.operationScoped
        ? 0
        : settings.sandboxMaxViewerOnlyBoxesPerWorkspace,
      // Operation-scoped holds still count toward and respect the running-box
      // limit; only the viewer-only limits exempt them.
      computePolicy: input.operationScoped
        ? runningLimitsOnly(sandboxComputePolicy(settings))
        : sandboxComputePolicy(settings),
      ...(input.waitSignal ? { waitSignal: input.waitSignal } : {}),
      // A new box is large only where offered and below the organization's
      // large-box cap, decided under the organization lock.
      ...largeSandboxRequest(settings, session),
      ...(!input.operationScoped && settings.sandboxViewerIdleDrainMs > 0
        ? { viewerIdleReattachRefusalMs: settings.sandboxViewerIdleDrainMs }
        : {}),
      ...(input.interactionAgeMs !== undefined
        ? { viewerInteractionAgeMs: input.interactionAgeMs }
        : {}),
    });
  } catch (error) {
    throw viewerAdmissionRefusal(error) ?? error;
  }

  // FENCED: a newer epoch re-established the box. Release our just-registered
  // holder and surface a 409 — the client re-reads capabilities and re-attaches.
  if (acquired.role === "blocked") {
    await release();
    throw new HTTPException(409, {
      message: `sandbox recovery ${acquired.lease.recovery.restore.status} at epoch ${acquired.lease.leaseEpoch}`,
    });
  }
  if (acquired.role === "fenced") {
    await release();
    throw new HTTPException(409, {
      message:
        acquired.reason === "superseded"
          ? `sandbox lease superseded (epoch ${acquired.lease.leaseEpoch}); re-read capabilities and re-attach`
          : `sandbox lifecycle transition in progress (${acquired.reason}, epoch ${acquired.lease.leaseEpoch}, backend ${acquired.lease.backend}, instance ${acquired.lease.instanceId ?? "none"}); retry`,
    });
  }

  // SPAWNER: we won the cold->warming CAS. Establish the box in-process from the
  // session's persisted envelope (warm reattach by id, or cold-restore on a
  // provider NotFound), then commit warm (the lease_epoch++ fence + fold the
  // resume envelope onto the lease). A held in-memory handle is dropped after
  // commit — the lease owns lifecycle, not this handle (non-owned by id).
  if (acquired.role === "spawner") {
    const expectedEpoch = acquired.lease.leaseEpoch;
    let established: EstablishedSandboxSession | undefined;
    try {
      const envelope = await getSandboxSessionEnvelope(db, workspaceId, session.id);
      // Create a cold box with the SAME stable run-environment the worker turn
      // will declare (config base + git identity + decrypted workspace env + HOME)
      // so the box carries the environment the next turn's manifest declares (a
      // live box keeps the environment it was created with).
      const environment = await sessionAttachEnvironment(
        services,
        workspaceId,
        session,
        input.viewerSubjectId ?? null,
      );
      const providerSettings = await providerSettingsForSessionSandboxRuntime(
        sandboxRuntime,
        session.sandboxBackend,
      );
      // Prefer the COLD lease's preserved resume_state when it carries a persisted
      // /workspace snapshot (confirmDrainCold keeps a minimal archive-only envelope
      // across draining->cold). establishSandboxSessionFromEnvelope cold-creates a
      // fresh box and replays the archive via hydrateWorkspace, so /workspace
      // survives the box churn (sandbox-file-persistence). No archive -> the bare
      // session envelope (a never-warmed cold start).
      const result = await establishApiSandboxSpawner({
        db,
        // A Free or unpaid organization's box gets the unpaid ceilings; a
        // session that asked for the large size gets it when its admission
        // granted it (offered, and below the organization's large-box cap).
        settings: settingsForSandboxSize(
          settingsForSandboxPlanTier(providerSettings, acquired.sandboxPlanTier, {
            paidHistory: acquired.sandboxPaidHistory,
          }),
          acquired.sandboxSize,
        ),
        accountId,
        workspaceId,
        sandboxGroupId,
        sessionId: session.id,
        backend: session.sandboxBackend,
        environment,
        expectedEpoch,
        acquiredLease: acquired.lease,
        createAdmission: acquired.createAdmission,
        fallbackEnvelope: envelope,
        dataPlaneUrl: null,
        ...(services.objectStorage !== undefined ? { objectStorage: services.objectStorage } : {}),
      });
      established = result.established;
      return {
        viewerId,
        liveness: result.lease.liveness,
        leaseEpoch: result.lease.leaseEpoch,
        workspaceGeneration: result.lease.workspaceGeneration,
        archiveGeneration: result.lease.archiveGeneration,
        archiveComplete: result.lease.archiveComplete,
        sandboxGroupId,
        viewerHeartbeatIntervalMs: viewerHeartbeatIntervalMs(settings),
        viewerIdleDrainMs: viewerIdleDrainMs(settings),
        dataPlaneUrl: result.lease.dataPlaneUrl,
      };
    } catch (error) {
      if (error instanceof SandboxLeaseSupersededError) {
        throw new HTTPException(409, {
          message: `sandbox lease superseded (epoch ${error.leaseEpoch}); re-read capabilities and re-attach`,
        });
      }
      // The shared API spawner helper already terminated any unpublished box
      // and durably recorded the epoch-fenced failure state.
      await release();
      // Mirror the Channel-A spawner (channel-a.ts): a provider/config failure to
      // bring up the cold box is a client-actionable 409 ("sandbox not available;
      // re-attach to retry"), NOT a raw 500 — the warming row was just rolled back
      // to cold, so a re-attach re-acquires and re-spawns. Preserve an already-typed
      // HTTPException unchanged.
      if (error instanceof HTTPException) throw error;
      throw new HTTPException(409, {
        message: `sandbox not available (${error instanceof Error ? error.message : "spawn failed"})`,
      });
    } finally {
      // Drop the in-process handle: the API resumed BY ID for the cold-spawn,
      // it does NOT own the box. The lease's refcount (this viewer holder) keeps
      // it warm; the reaper stops it at refcount 0.
      await dropEstablishedHandle(established);
    }
  }

  // ATTACHED / REARMED: a lease row is not provider/readiness evidence. Wait for
  // a sibling spawner if necessary, then resume the exact instance and pass the
  // same bounded command probe used by every create path. A provider NotFound
  // retires this exact epoch and returns 409; it never becomes a false-success
  // viewer attachment.
  try {
    const deadline = Date.now() + settings.sandboxWarmingTimeoutMs;
    const waitStartedAt = Date.now();
    let live = acquired.lease;
    // Wait for the sibling spawner: read quickly while most starts finish, then
    // back off, and stop when the request that asked has gone (its holder is
    // released below).
    while (live.liveness === "warming" && Date.now() < deadline) {
      await viewerWarmingDelay(
        Math.min(
          leaseWarmingPollDelayMs(
            Date.now() - waitStartedAt,
            VIEWER_WARMING_POLL_INITIAL_MS,
            VIEWER_WARMING_POLL_MAX_MS,
          ),
          Math.max(0, deadline - Date.now()),
        ),
        input.waitSignal,
      );
      const refreshed = await readLease(db, workspaceId, sandboxGroupId);
      if (!refreshed) break;
      live = refreshed;
    }
    if (
      live.liveness !== "warm" ||
      live.instanceId === null ||
      live.recovery.workspace.status === "degraded" ||
      live.recovery.workspace.status === "unrecoverable"
    ) {
      throw new HTTPException(409, {
        message: `sandbox is ${live.recovery.restore.status} at epoch ${live.leaseEpoch}`,
      });
    }
    const environment = await sessionAttachEnvironment(
      services,
      workspaceId,
      session,
      input.viewerSubjectId ?? null,
    );
    let observed: EstablishedSandboxSession | undefined;
    try {
      const establish = services.establishSandboxSession ?? establishSandboxSessionFromEnvelope;
      observed = await establish(sandboxRuntime.settings, live.resumeState, {
        sessionId: session.id,
        recovery: "resume-only",
        backendOverride: session.sandboxBackend,
        environment,
      });
      await verifySandboxExecReadiness(observed);
    } catch (error) {
      if (
        await retireMissingWarmLease(
          services,
          { accountId, workspaceId, session, lease: live },
          error,
        )
      ) {
        throw new HTTPException(409, {
          message: `sandbox instance was lost; retry to restore it`,
        });
      }
      if (
        error instanceof SandboxResumeIdentityMismatchError ||
        error instanceof SandboxResumeIdentityUnavailableError
      ) {
        throw new HTTPException(409, { message: error.message });
      }
      throw error;
    } finally {
      await dropEstablishedHandle(observed);
    }
    const ready = await markSandboxProviderReady(db, {
      accountId,
      workspaceId,
      sandboxGroupId,
      expectedEpoch: live.leaseEpoch,
      expectedInstanceId: live.instanceId,
    });
    if (!ready.wrote || !ready.lease) {
      throw new HTTPException(409, {
        message: `sandbox lease superseded during readiness verification; retry`,
      });
    }
    return {
      viewerId,
      liveness: ready.lease.liveness,
      leaseEpoch: ready.lease.leaseEpoch,
      workspaceGeneration: ready.lease.workspaceGeneration,
      archiveGeneration: ready.lease.archiveGeneration,
      archiveComplete: ready.lease.archiveComplete,
      sandboxGroupId,
      viewerHeartbeatIntervalMs: viewerHeartbeatIntervalMs(settings),
      viewerIdleDrainMs: viewerIdleDrainMs(settings),
      dataPlaneUrl: ready.lease.dataPlaneUrl,
    };
  } catch (error) {
    await release();
    throw error;
  }
}

export type SessionGroupReadinessHold = {
  lease: LeaseSnapshot;
  /** Idempotently release the viewer holder after route publication settles. */
  release: () => Promise<void>;
};

/** Readiness callback for fleet attach/swap. It acquires one disposable viewer
 * holder through the same provider-verifying path as the UI and RETURNS that
 * holder to the swap owner. The holder must remain live until route publication
 * settles, otherwise the reaper can drain the just-verified target between the
 * readiness probe and the route CAS. A first 409 may have fenced a missing warm
 * provider; one bounded retry lets the normal cold->warming election rematerialize
 * it. */
export async function ensureSessionGroupReady(
  services: ViewerServices,
  input: {
    accountId: string;
    workspaceId: string;
    session: Session;
    /** The authenticated subject driving the fleet attach/swap (0282): recorded
     *  on the viewer holder and the materialization audit fact. Omitting it
     *  records the explicit service sentinel, so forward the route subject. */
    subjectId?: string | null;
  },
): Promise<SessionGroupReadinessHold> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let release: (() => Promise<void>) | undefined;
    try {
      const attached = await attachViewer(services, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        session: input.session,
        ...(input.subjectId ? { viewerSubjectId: input.subjectId } : {}),
        operationScoped: true,
      });
      let releasePromise: Promise<void> | undefined;
      release = () =>
        (releasePromise ??= detachViewer(services, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sandboxGroupId: attached.sandboxGroupId,
          viewerId: attached.viewerId,
        }).then(() => undefined));
      const lease = await readLease(services.db, input.workspaceId, attached.sandboxGroupId);
      if (
        lease?.liveness === "warm" &&
        lease.recovery.provider.status === "exists" &&
        lease.recovery.workspace.status === "ready"
      ) {
        return { lease, release };
      }
      lastError = new Error("sandbox did not reach verified workspace readiness");
    } catch (error) {
      lastError = error;
      if (release) await release().catch(() => undefined);
      if (!release && (!(error instanceof HTTPException) || error.status !== 409)) break;
      continue;
    }
    if (release) await release().catch(() => undefined);
  }
  throw lastError ?? new Error("sandbox readiness could not be established");
}

/**
 * Refresh a viewer holder's TTL (the app-level viewer heartbeat). The session's
 * sandbox group is resolved in the heartbeat's own transaction, so a live
 * heartbeat is one transaction. Epoch-fenced: a stale-epoch heartbeat (a box
 * re-established under a newer epoch) returns false and the client must
 * re-attach. Returns whether the holder is still live, or null when the
 * session is not visible in the workspace.
 */
export async function heartbeatSessionViewer(
  services: ViewerServices,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    viewerId: string;
    expectedEpoch: number;
    /** How long ago the viewer last saw real user interaction, when the
     * client reports it. Recorded for the viewer-only idle drain. */
    interactionAgeMs?: number;
  },
): Promise<boolean | null> {
  const resolved = await heartbeatSessionViewerHolderStatus(services.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    holderId: input.viewerId,
    leaseTtlMs: services.settings.sandboxLeaseTtlMs,
    expectedEpoch: input.expectedEpoch,
    billingMode: services.settings.sandboxWarmBillingMode,
    ...(input.interactionAgeMs !== undefined ? { interactionAgeMs: input.interactionAgeMs } : {}),
  });
  if (!resolved) return null;
  return await finishViewerHeartbeat(
    services,
    { ...input, sandboxGroupId: resolved.sandboxGroupId },
    resolved.status,
  );
}

async function finishViewerHeartbeat(
  services: ViewerServices,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    viewerId: string;
    expectedEpoch: number;
  },
  status: LeaseHolderHeartbeatStatus,
): Promise<boolean> {
  // An exhausted monthly warm allowance ends a viewer-only hold: release this
  // viewer so the box can drain. Its re-attach meets the warm-cap gate.
  if (status.fence === "viewer_allowance_exhausted") {
    await releaseLeaseHolder(services.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sandboxGroupId: input.sandboxGroupId,
      kind: "viewer",
      holderId: input.viewerId,
      idleGraceMs: services.settings.sandboxIdleGraceMs,
    });
    return false;
  }
  // A funding fence stops renewing paid provider time, but the holder is
  // deliberately kept alive while the viewer winds down or adds funds. Other
  // fences (epoch/rotation/drain) still require the client to re-attach.
  if (!status.leaseExtended) return status.holderAlive && status.fence === "funding";
  // The extending write reports the renewed lease; read it only when it did not.
  const lease =
    status.renewed ?? (await readLease(services.db, input.workspaceId, input.sandboxGroupId));
  if (lease?.liveness === "warm" && lease.leaseEpoch === input.expectedEpoch && lease.instanceId) {
    await renewSandboxProviderExpiration({
      backend: lease.backend as Settings["sandboxBackend"],
      settings: services.settings,
      instanceId: lease.instanceId,
    }).catch(() => false);
  }
  return true;
}

/**
 * Release a viewer holder (the client disconnected). Idempotent: a double
 * detach (or a detach after the reaper already TTL-reaped the holder) is a
 * no-op. The box drains/stops only when no turn AND no viewer holds it.
 */
export async function detachViewer(
  services: ViewerServices,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    viewerId: string;
  },
): Promise<{ liveness: LeaseSnapshot["liveness"]; refcount: number } | null> {
  return await releaseLeaseHolder(services.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sandboxGroupId: input.sandboxGroupId,
    kind: "viewer",
    holderId: input.viewerId,
    idleGraceMs: services.settings.sandboxIdleGraceMs,
  });
}

/** Non-locking lease snapshot for the capability-negotiation read. */
export async function readGroupLease(
  services: ViewerServices,
  input: { workspaceId: string; sandboxGroupId: string },
): Promise<LeaseSnapshot | null> {
  return await readLease(services.db, input.workspaceId, input.sandboxGroupId);
}

// The viewer heartbeat cadence: half the viewer-holder TTL, floored at 5s, so a
// single missed beat never reaps a live viewer (two beats fit inside the TTL).
export function viewerHeartbeatIntervalMs(settings: Settings): number {
  return Math.max(5_000, Math.floor(settings.sandboxViewerHolderTtlMs / 2));
}

// The viewer idle-drain window echoed to clients (null when disabled), so a
// page that the server released while its person was away waits for them to
// come back before re-attaching instead of re-warming the box at once.
export function viewerIdleDrainMs(settings: Settings): number | null {
  return settings.sandboxViewerIdleDrainMs > 0 ? settings.sandboxViewerIdleDrainMs : null;
}

// Drop a transiently-established, NON-OWNED handle. The box is owned by the LEASE
// (resumed by id), not by this in-process handle, so we MUST NOT terminate it on
// drop — we only release the local reference and let GC reclaim the client's
// transport. This mirrors the worker's resume-by-id path (sandbox-resume.ts),
// which injects the session NON-OWNED and never closes it.
//
// CRITICAL (deployed-integration bug, prove-it D1/D2/D5): a provider session's
// `close()` is NOT a neutral "free local resources" call. For Modal,
// `ModalSandboxSession.close()` calls `sandbox.terminate()` — it KILLS THE BOX.
// Calling it here terminated the very box the lease had just committed warm, so
// every viewer attach / Channel-A op spawned a box and immediately destroyed it
// (the lease showed warm while Modal showed the box gone; reads 404'd against a
// fresh box). We therefore DO NOT call session.close()/shutdown()/delete() — the
// reaper (provider stop at refcount 0) is the ONLY sanctioned box terminator.
async function dropEstablishedHandle(
  established: EstablishedSandboxSession | undefined,
): Promise<void> {
  // Intentionally a no-op beyond dropping the reference: terminating the box here
  // is wrong (see above). The lease owns lifecycle; the reaper owns teardown.
  void established;
}

/** A stream resolver is an attached observer, never a box creator. If its
 * resume-only call proves the exact warm provider instance gone, retire that
 * epoch atomically so the next ordinary attach elects one replacement owner. */
async function retireMissingWarmLease(
  services: ViewerServices,
  input: {
    accountId: string;
    workspaceId: string;
    session: Session;
    lease: LeaseSnapshot;
  },
  error: unknown,
): Promise<boolean> {
  if (
    input.lease.instanceId === null ||
    !isProviderSandboxNotFoundError(input.session.sandboxBackend, error)
  ) {
    return false;
  }
  const marked = await markWarmLeaseInstanceLost(services.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sandboxGroupId: input.session.sandboxGroupId,
    expectedEpoch: input.lease.leaseEpoch,
    expectedInstanceId: input.lease.instanceId,
  });
  if (marked.status === "marked" && services.bus) {
    await publishDurableEventsBySession(
      services.bus,
      input.workspaceId,
      marked.backgroundCommandEvents,
    );
    await appendAndPublishEvents(services.db, services.bus, input.workspaceId, input.session.id, [
      {
        type: "sandbox.box.lost",
        payload: { sandboxId: input.lease.instanceId },
      },
    ]);
  }
  return true;
}

// ============================================================================
// P4.2 — the pixel DATA PLANE, served API-DIRECT.
//
// mintDesktopStream resumes the WARM box BY ID in-process, idempotently ensures
// the display stack, resolves the provider's scoped tunnel for port 6080, mints
// the scoped per-viewer stream token, records the resolved URL on the lease under
// the epoch fence, and (on a box rollover — a lease_epoch advance vs what the
// caller last saw) emits a `stream.url.rotated` Channel-A event so OTHER
// connected viewers reconnect. NO Temporal, NO worker, NO NATS req/reply: the API
// process holds the live handle for the duration of the call and drops it on
// return (the lease, not this handle, owns the box).
//
// Rotation is EVENT-DRIVEN, not a timer: the URL only changes when the box is
// re-keyed (Modal 24h ceiling / death → re-establish under a new epoch). The
// requester always gets the fresh cell as the HTTP response; the rotation event
// is the out-of-band signal to the OTHER viewers of the same session.
// ============================================================================

/**
 * The desktop WIRE transport for the session's ACTIVE sandbox — the single
 * invariant that keeps the advertised transport in lockstep with where
 * mintDesktopStream routed the pixels. It MUST be derived from the ACTIVE sandbox
 * (not the session's HOME backend that negotiateCapabilities keys on): a selfhosted
 * machine serves the RELAY framebuffer (PNG-per-frame → "relay-frames"/"frames",
 * view-only in v1), and a Modal group box serves noVNC/RFB over the 6080 tunnel
 * (→ "vnc-ws"/"novnc", take-control unless the deployment disabled it). Advertising
 * relay-frames for a Modal box (the swap-away case) hands the client a dead relay
 * socket → "desktop stream closed before it opened"; the reverse hands a machine's
 * relay URL to the noVNC renderer. `selfhostedActive` == (activeSandboxId set AND the
 * active sandbox kind is "selfhosted") — EXACTLY mintDesktopStream's routing predicate.
 */
export function resolveActiveDesktopTransport(
  selfhostedActive: boolean,
  interactive: boolean,
): {
  transport: "relay-frames" | "vnc-ws";
  client: "frames" | "novnc";
  mode: "read-only" | "interactive";
} {
  if (selfhostedActive) {
    return { transport: "relay-frames", client: "frames", mode: "read-only" };
  }
  return {
    transport: "vnc-ws",
    client: "novnc",
    mode: interactive ? "interactive" : "read-only",
  };
}

/** The minted pixel cell the handshake/attach folds into the DesktopStream
 *  capability. Null when degraded (no secret, headless backend, display-stack
 *  failure, provider tunnel failure) — degradation is a value, never a throw. */
export type DesktopStreamMint = {
  url: string;
  token: string;
  expiresAt: string;
  resolution: [number, number];
  leaseEpoch: number;
};

/** A subject claim must satisfy the StreamTokenPayload bounds and the 0281
 *  holder CHECK (non-blank, <= 512). An out-of-bounds subject (possible only
 *  from a host-signed delegated token) is omitted from the claims rather than
 *  turning the mint into a 500. */
function claimableSubjectId(subjectId: string | null): string | null {
  if (!subjectId) return null;
  const trimmed = subjectId.trim();
  return trimmed.length >= 1 && subjectId.length <= 512 ? subjectId : null;
}

/**
 * Resolve the viewer-facing authority claims stamped into a scoped stream
 * token and recorded on the viewer holder (0281): the authenticated viewer
 * subject and the session's LIVE authority epoch. Re-verifies a human
 * (`user:`) subject's current workspace authority at mint time through the
 * same model the route-time access builder uses - a membership row with an
 * active owning organization membership, or an active organization
 * membership's personal-workspace pointer - so a viewer whose authority was
 * revoked since the route authorized them degrades to null (transport:null)
 * instead of receiving a fresh token. Delegated token-borne grants
 * (`subjectDelegated`) are authorized by their signed token, not by rows this
 * check can see; they keep their route authorization, as do API-key and
 * service principals. Identity and epoch only - never a secret value.
 */
async function resolveViewerAuthorityClaims(
  db: ViewerServices["db"],
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    subjectId: string | null;
    subjectDelegated?: boolean;
  },
): Promise<{ subjectId?: string; authorityEpoch: number } | null> {
  const authorityEpoch = await getSessionAuthorityEpoch(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
  });
  if (authorityEpoch === null) {
    return null;
  }
  if (input.subjectId?.startsWith("user:") && input.subjectDelegated !== true) {
    const live = await namedSubjectHasLiveWorkspaceAuthority(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      subjectId: input.subjectId,
    });
    if (!live) {
      return null;
    }
  }
  const subjectId = claimableSubjectId(input.subjectId);
  return {
    ...(subjectId ? { subjectId } : {}),
    authorityEpoch,
  };
}

export type MintDesktopStreamInput = {
  /** The client renews its token on the open relay connection. */
  renewsStreamTokens?: boolean;
  accountId: string;
  workspaceId: string;
  resourceSubjectId?: string;
  /** True when the route grant is a signed delegated token (metadata.delegated):
   *  its authority is the token, not membership rows, so the mint-time
   *  live-authority recheck does not apply. */
  resourceSubjectDelegated?: boolean;
  session: Session;
  /** The viewer holder id the scoped token is minted for. */
  viewerId: string;
  /** The live lease (must be holder-confirmed warm). A selfhosted-active
   *  session may have no Modal group lease; omit and the selfhosted branch handles it. */
  lease?: LeaseSnapshot;
  /** The epoch the CALLER last observed the URL minted under. When the live
   *  lease epoch is greater, the box rolled over → emit stream.url.rotated to the
   *  other viewers. Omit on a first mint (no prior URL to rotate from). */
  previousEpoch?: number;
  /** Test seam: override how the box is re-established by id. Defaults to the
   *  real leaf `establishSandboxSessionFromEnvelope`. Production NEVER passes
   *  this; it exists so a real-lease integration test can inject a fake provider
   *  session carrying `resolveExposedPort` without a live cloud box. */
  establish?: (envelope: Record<string, unknown> | null) => Promise<EstablishedSandboxSession>;
  /** Test seam: inject a fake relay-resolving session for the selfhosted-active
   *  branch. Production NEVER passes this. */
  resolveSelfhostedSession?: (
    sandbox: SandboxRecord,
  ) => Promise<{ resolveExposedPort?: (port: number) => Promise<unknown> }>;
};

/**
 * Mint (or re-mint) the desktop pixel cell for a viewer against a WARM box,
 * IN-PROCESS. Returns the minted cell, or null when the desktop tier degrades
 * (no resolvable stream-token secret, a headless backend, a display-stack
 * failure, or a provider-tunnel failure) — the caller surfaces transport:null,
 * never an exception to the user.
 *
 * Idempotent display-stack + resolveExposedPort are safe to call N times. The
 * resolved URL is recorded on the lease (data_plane_url) under the epoch fence; a
 * stale-epoch write (the box re-established under a newer epoch mid-call) is a
 * no-op and the mint returns null rather than disclosing a capability for the
 * superseded provider epoch.
 */
export async function mintDesktopStream(
  services: ViewerServices,
  input: MintDesktopStreamInput,
): Promise<DesktopStreamMint | null> {
  const { db, settings, bus } = services;
  const currentSession = withCurrentSandboxBackend(settings, input.session);
  if (currentSession !== input.session) {
    return await mintDesktopStream(services, { ...input, session: currentSession });
  }
  const { accountId, workspaceId, session } = input;
  const lease = input.lease;
  // The scoped token's viewerId must be a UUID (StreamTokenPayload). The GET caps
  // handshake passes grant.subjectId, which is a non-UUID for an API-key principal
  // ("configured:key") — coerce it to a deterministic UUID so the mint never 500s
  // (caps-500 fix). A managed-session subject (already a UUID) is unchanged.
  const viewerId = viewerIdAsUuid(input.viewerId);

  // GATE 1: a desktop tier that is off, headless, or lacks a stream-token secret
  // cannot mint a live URL. (The handshake's negotiateCapabilities already
  // reports the typed reason; here we just refuse to mint.)
  if (!settings.sandboxDesktopEnabled) {
    return null;
  }
  if (!desktopCapableBackend(session.sandboxBackend)) {
    return null;
  }
  const secret = resolveStreamTokenSecret(settings);
  if (!secret) {
    return null;
  }

  // 0281: the viewer's authority claims. A missing epoch (session not
  // visible) or a removed human membership degrades the mint instead of
  // issuing a fresh token.
  const viewerAuthority = await resolveViewerAuthorityClaims(db, {
    accountId,
    workspaceId,
    sessionId: session.id,
    subjectId: input.resourceSubjectId ?? null,
    ...(input.resourceSubjectDelegated !== undefined
      ? { subjectDelegated: input.resourceSubjectDelegated }
      : {}),
  });
  if (!viewerAuthority) {
    return null;
  }

  // SELFHOSTED ACTIVE: when the session's active sandbox is a selfhosted machine,
  // route to the relay (NOT the Modal group-box path — it would resume the wrong
  // box and return a Modal URL). No Modal lease required.
  if (session.activeSandboxId) {
    const active = await getSandbox(
      db,
      input.resourceSubjectId
        ? { accountId, workspaceId, subjectId: input.resourceSubjectId }
        : workspaceId,
      session.activeSandboxId,
    );
    if (active?.kind === "selfhosted") {
      const m = await tryMintActiveSelfhostedStream(
        services,
        {
          session,
          viewerId: input.viewerId,
          workspaceId: active.workspaceId,
          ...(input.resourceSubjectId ? { resourceSubjectId: input.resourceSubjectId } : {}),
          port: DESKTOP_STREAM_PORT,
          sandbox: active,
          viewerAuthority,
          ...(input.renewsStreamTokens ? { renewsStreamTokens: true } : {}),
        },
        input.resolveSelfhostedSession,
      );
      // mintSelfhostedStream returns no resolution; the desktop cell needs it.
      return m
        ? {
            url: m.url,
            token: m.token,
            expiresAt: m.expiresAt,
            resolution: defaultResolution(settings),
            leaseEpoch: m.leaseEpoch,
          }
        : null;
    }
    // A Modal swap target (or unknown) falls through to the existing group-box path.
  }

  // GATE 2: the box must be live (the handshake never spins one up — a cold box
  // returns lease_cold; the viewer-attach path warms it first, then mints).
  if (!lease || lease.liveness !== "warm") {
    return null;
  }

  // Resume the LIVE box by id from the authoritative lease descriptor. An
  // attached stream resolver has no creation authority and never substitutes a
  // per-session envelope for missing lease state.
  const envelope = lease.resumeState;
  let established: EstablishedSandboxSession | undefined;
  try {
    // On a cold-restore (the lease's box is gone) this create() must carry the
    // SAME stable run-env the turn declares, so the box carries the turn's env.
    const environment = await sessionAttachEnvironment(
      services,
      workspaceId,
      session,
      input.resourceSubjectId ?? null,
    );
    try {
      const establish = () =>
        (services.establishSandboxSession ?? establishSandboxSessionFromEnvelope)(
          settings,
          envelope,
          {
            sessionId: session.id,
            recovery: "resume-only",
            backendOverride: session.sandboxBackend,
            environment,
          },
        );
      established = input.establish
        ? await input.establish(envelope)
        : services.establishSandboxSession
          ? await establish()
          : await establishCachedChannelAHandle(workspaceId, session.id, lease, establish);
    } catch (error) {
      await retireMissingWarmLease(services, { accountId, workspaceId, session, lease }, error);
      return null;
    }

    // A compute sandbox's agent owns its display and serves the framebuffer
    // over the relay, fenced by the lease epoch. Nothing runs over exec.
    if (usesAgentTransport(established.backendId)) {
      const relayed = await mintSelfhostedStream(services, {
        workspaceId,
        sessionId: session.id,
        viewerId: input.viewerId,
        activeEpoch: lease.leaseEpoch,
        viewerAuthority,
        ...(input.renewsStreamTokens ? { renewsStreamTokens: true } : {}),
        port: DESKTOP_STREAM_PORT,
        session: established.session as RelayResolvableSession,
      });
      return relayed ? { ...relayed, resolution: defaultResolution(settings) } : null;
    }

    // Idempotent display stack (flock-guarded; a no-op when already up). A box
    // that genuinely can't run the stack degrades to transport:null, not a throw.
    try {
      await ensureDisplayStack(established.session, {
        telemetryContext: {
          callerKind: "viewer",
          ...(lease.instanceId ? { sandboxId: lease.instanceId } : {}),
          leaseEpoch: lease.leaseEpoch,
        },
      });
    } catch (error) {
      if (error instanceof DisplayStackUnsupportedError) {
        return null;
      }
      throw error;
    }

    // Resolve the provider tunnel + mint the scoped token, IN-PROCESS.
    let exposed: Awaited<ReturnType<typeof exposeStreamPort>>;
    try {
      exposed = await exposeStreamPort(established.session, {
        workspaceId,
        sessionId: session.id,
        viewerId,
        leaseEpoch: lease.leaseEpoch,
        streamTokenSecret: secret,
        resolution: defaultResolution(settings),
        ...viewerAuthority,
      });
    } catch (error) {
      // A transient/headless provider failure degrades the desktop cell.
      if (error instanceof StreamPortUnavailableError) {
        return null;
      }
      throw error;
    }

    // Record the resolved URL on the lease under the epoch fence (rotation +
    // disclosure). A fence miss means this capability belongs to a stale
    // provider epoch; never return it to the caller.
    const recorded = await recordLeaseDataPlaneUrl(db, {
      accountId,
      workspaceId,
      sandboxGroupId: session.sandboxGroupId,
      expectedEpoch: lease.leaseEpoch,
      dataPlaneUrl: exposed.url,
    });
    if (!recorded) {
      return null;
    }

    const mint: DesktopStreamMint = {
      url: exposed.url,
      token: exposed.token,
      expiresAt: exposed.expiresAt,
      resolution: exposed.resolution,
      leaseEpoch: lease.leaseEpoch,
    };

    // ROLLOVER ROTATION (event-driven): when the live epoch advanced past what
    // the caller last saw, the box was re-keyed → the OLD data-plane URL is
    // stale. Emit stream.url.rotated so OTHER connected viewers hot-swap their
    // noVNC socket. The requester already has the fresh cell as its response, so
    // this is purely the out-of-band signal to the rest. Best-effort: a publish
    // failure must never fail the mint.
    if (bus && input.previousEpoch !== undefined && lease.leaseEpoch > input.previousEpoch) {
      const payload: StreamUrlRotatedPayload = {
        url: exposed.url,
        token: exposed.token,
        expiresAt: exposed.expiresAt,
        leaseEpoch: lease.leaseEpoch,
        transport: "vnc-ws",
        viewerId,
      };
      try {
        await appendAndPublishEvents(db, bus, workspaceId, session.id, [
          { type: "stream.url.rotated", payload },
        ]);
      } catch {
        // The durable SSE spine retries; a dropped publish here is not fatal.
      }
    }

    return mint;
  } catch {
    // Any other failure (resume error, exec error) degrades the desktop cell to
    // transport:null rather than failing the whole handshake — Channel-A still
    // works. The capability resolver reports the desktop as available; the live
    // URL is simply absent until the next op succeeds.
    return null;
  } finally {
    await dropEstablishedHandle(established);
  }
}

// ============================================================================
// P5.t — the REAL PTY terminal DATA PLANE, served API-DIRECT.
//
// mintTerminalStream is the EXACT terminal twin of mintDesktopStream: it resumes
// the WARM box BY ID in-process, idempotently ensures the ttyd PTY-over-websocket
// server (ensureTerminalServer), resolves the provider's scoped tunnel for port
// 7681 (a SEPARATE tunnel from the 6080 desktop noVNC → a different URL), mints
// the scoped per-viewer stream token, and records the resolved URL on the lease's
// terminal_data_plane_url column under the epoch fence. Every mint re-establishes
// provider/readiness state; the cached URL is never used as a blind fast path.
//
// It does NOT require the desktop to be on — it gates on the separate
// sandboxTerminalEnabled toggle. Degradation (no secret, headless backend, ttyd
// failure, provider tunnel failure) returns null → the Terminal cell falls back
// to the read-only sse-events firehose (a value, never a throw).
// ============================================================================

/** The minted terminal cell the handshake/attach folds into the Terminal
 *  capability (pty-ws). Null when degraded — the caller surfaces transport
 *  "sse-events" (the read-only firehose), never an exception. */
export type TerminalStreamMint = {
  url: string;
  token: string;
  expiresAt: string;
  leaseEpoch: number;
  transport: "pty-ws" | "relay-pty";
};

type SelfhostedStreamMint = Omit<TerminalStreamMint, "transport">;

export type MintTerminalStreamInput = {
  /** The client renews its token on the open relay connection. */
  renewsStreamTokens?: boolean;
  accountId: string;
  workspaceId: string;
  resourceSubjectId?: string;
  /** See MintDesktopStreamInput.resourceSubjectDelegated. */
  resourceSubjectDelegated?: boolean;
  session: Session;
  /** The viewer holder / principal id the scoped token is minted for. */
  viewerId: string;
  /** True when the route verified `terminal:attach` for this viewer: the token
   *  then claims `control`, so the relay forwards its keystrokes to the PTY.
   *  Omitted or false mints a watch-only (`view`) token. Independent of the
   *  desktop stream-control setting. */
  terminalInput?: boolean;
  /** The live lease (must be holder-confirmed warm). A selfhosted-active
   *  session may have no Modal group lease; omit and the selfhosted branch handles it. */
  lease?: LeaseSnapshot;
  /** Test seam: override how the box is re-established by id (see
   *  MintDesktopStreamInput.establish). Production NEVER passes this. */
  establish?: (envelope: Record<string, unknown> | null) => Promise<EstablishedSandboxSession>;
  /** Test seam: inject a fake relay-resolving session for the selfhosted-active
   *  branch. Production NEVER passes this. */
  resolveSelfhostedSession?: (
    sandbox: SandboxRecord,
  ) => Promise<{ resolveExposedPort?: (port: number) => Promise<unknown> }>;
};

/**
 * Mint (or re-mint) the REAL PTY (ttyd pty-ws) terminal cell for a viewer against
 * a WARM box, IN-PROCESS. Returns the minted cell, or null when the terminal tier
 * degrades (terminal off, no resolvable stream-token secret, a headless backend,
 * a ttyd-launch failure, or a provider-tunnel failure) — the caller surfaces the
 * sse-events firehose, never an exception to the user. Mirrors mintDesktopStream.
 */
export async function mintTerminalStream(
  services: ViewerServices,
  input: MintTerminalStreamInput,
): Promise<TerminalStreamMint | null> {
  const { db, settings } = services;
  const currentSession = withCurrentSandboxBackend(settings, input.session);
  if (currentSession !== input.session) {
    return await mintTerminalStream(services, { ...input, session: currentSession });
  }
  const { accountId, workspaceId, session } = input;
  const lease = input.lease;
  // Same caps-500 fix as the desktop mint: coerce a non-UUID principal id
  // (grant.subjectId = "configured:key" for an API key) to a deterministic UUID
  // so StreamTokenPayload.parse never throws an uncaught 500.
  const viewerId = viewerIdAsUuid(input.viewerId);
  const mode = input.terminalInput === true ? "control" : "view";

  // GATE 1: the terminal pty-ws plane requires the toggle ON, a real-PTY backend
  // (desktop-capable images bake ttyd), and a resolvable stream-token secret.
  if (!settings.sandboxTerminalEnabled) {
    return null;
  }
  if (!desktopCapableBackend(session.sandboxBackend)) {
    return null;
  }
  const secret = resolveStreamTokenSecret(settings);
  if (!secret) {
    return null;
  }

  // 0281: the viewer's authority claims. A missing epoch (session not
  // visible) or a removed human membership degrades the mint instead of
  // issuing a fresh token.
  const viewerAuthority = await resolveViewerAuthorityClaims(db, {
    accountId,
    workspaceId,
    sessionId: session.id,
    subjectId: input.resourceSubjectId ?? null,
    ...(input.resourceSubjectDelegated !== undefined
      ? { subjectDelegated: input.resourceSubjectDelegated }
      : {}),
  });
  if (!viewerAuthority) {
    return null;
  }

  // SELFHOSTED ACTIVE: when the session's active sandbox is a selfhosted machine,
  // route to the relay. NEVER fall through to the Modal group-box path (it would
  // resume the wrong box / return a Modal URL).
  if (session.activeSandboxId) {
    const active = await getSandbox(
      db,
      input.resourceSubjectId
        ? { accountId, workspaceId, subjectId: input.resourceSubjectId }
        : workspaceId,
      session.activeSandboxId,
    );
    if (active?.kind === "selfhosted") {
      const stream = await tryMintActiveSelfhostedStream(
        services,
        {
          session,
          viewerId: input.viewerId,
          workspaceId: active.workspaceId,
          ...(input.resourceSubjectId ? { resourceSubjectId: input.resourceSubjectId } : {}),
          port: TERMINAL_STREAM_PORT,
          mode,
          sandbox: active,
          viewerAuthority,
          ...(input.renewsStreamTokens ? { renewsStreamTokens: true } : {}),
        },
        input.resolveSelfhostedSession,
      );
      return stream ? { ...stream, transport: "relay-pty" } : null;
    }
    // A Modal swap target (or unknown) falls through to the existing group-box path
    // (unchanged — Modal swap-target streaming is out of scope for this fix).
  }

  // GATE 2: the box must be live (the handshake never spins one up).
  if (!lease || lease.liveness !== "warm") {
    return null;
  }

  // Resume the LIVE box by id (lease.resume_state authoritative), ensure ttyd, and
  // resolve the 7681 tunnel + mint the scoped token, IN-PROCESS.
  const envelope = lease.resumeState;
  let established: EstablishedSandboxSession | undefined;
  try {
    // On a cold-restore this create() must carry the SAME stable run-env the turn
    // declares, so the box carries the turn's env.
    const environment = await sessionAttachEnvironment(
      services,
      workspaceId,
      session,
      input.resourceSubjectId ?? null,
    );
    try {
      const establish = () =>
        (services.establishSandboxSession ?? establishSandboxSessionFromEnvelope)(
          settings,
          envelope,
          {
            sessionId: session.id,
            recovery: "resume-only",
            backendOverride: session.sandboxBackend,
            environment,
          },
        );
      established = input.establish
        ? await input.establish(envelope)
        : services.establishSandboxSession
          ? await establish()
          : await establishCachedChannelAHandle(workspaceId, session.id, lease, establish);
    } catch (error) {
      await retireMissingWarmLease(services, { accountId, workspaceId, session, lease }, error);
      return null;
    }

    // A compute sandbox's agent serves its terminal as a relay PTY, fenced by
    // the lease epoch. Nothing runs over exec.
    if (usesAgentTransport(established.backendId)) {
      const relayed = await mintSelfhostedStream(services, {
        workspaceId,
        sessionId: session.id,
        viewerId: input.viewerId,
        activeEpoch: lease.leaseEpoch,
        viewerAuthority,
        ...(input.renewsStreamTokens ? { renewsStreamTokens: true } : {}),
        port: TERMINAL_STREAM_PORT,
        mode,
        session: established.session as RelayResolvableSession,
      });
      return relayed ? { ...relayed, transport: "relay-pty" } : null;
    }

    // Idempotent ttyd launch (flock-guarded; a no-op when already up). A box that
    // genuinely can't run it degrades to the sse-events firehose, not a throw.
    try {
      await ensureTerminalServer(established.session, {
        port: TERMINAL_STREAM_PORT,
      });
    } catch (error) {
      if (error instanceof TerminalServerUnsupportedError) {
        return null;
      }
      throw error;
    }

    // Resolve the provider tunnel for 7681 + mint the scoped token, IN-PROCESS.
    // exposeStreamPort is port-agnostic; it returns transport "vnc-ws"/client
    // "novnc" tags we ignore for the terminal (the contract carries pty-ws) — we
    // use only its url/token/expiresAt.
    let exposed: Awaited<ReturnType<typeof exposeStreamPort>>;
    try {
      exposed = await exposeStreamPort(established.session, {
        workspaceId,
        sessionId: session.id,
        viewerId,
        leaseEpoch: lease.leaseEpoch,
        streamTokenSecret: secret,
        port: TERMINAL_STREAM_PORT,
        mode,
        ...viewerAuthority,
      });
    } catch (error) {
      if (error instanceof StreamPortUnavailableError) {
        return null;
      }
      throw error;
    }

    // Record the resolved terminal URL on the lease under the epoch fence. A
    // fence miss means this capability belongs to a stale provider epoch; never
    // return it to the caller.
    const recorded = await recordLeaseTerminalDataPlaneUrl(db, {
      accountId,
      workspaceId,
      sandboxGroupId: session.sandboxGroupId,
      expectedEpoch: lease.leaseEpoch,
      terminalDataPlaneUrl: exposed.url,
    });
    if (!recorded) {
      return null;
    }

    return {
      url: exposed.url,
      token: exposed.token,
      expiresAt: exposed.expiresAt,
      leaseEpoch: lease.leaseEpoch,
      transport: "pty-ws",
    };
  } catch {
    // Any other failure degrades the terminal pty-ws cell to the sse-events
    // firehose rather than failing the whole handshake.
    return null;
  } finally {
    await dropEstablishedHandle(established);
  }
}

// ============================================================================
// M8b — the SELFHOSTED relay stream cell.
//
// When the session's ACTIVE sandbox is a selfhosted machine (a swap target, or the
// session's own selfhosted group box), the desktop/terminal stream does NOT ride a
// Modal provider tunnel — it rides the `opengeni-relay` edge. The selfhosted
// session's `resolveExposedPort(port)` returns the relay URL SHAPE (host/port/tls/
// path + the `ws=&agent=&port=&channel=` routing query), and exposeStreamPort mints
// the scoped `ogs_` token. The CRITICAL M8b seam: the token is fenced by the swap
// `active_epoch` (NOT the Modal lease epoch), so the relay's stale-viewer fence
// rejects a viewer whose token predates a swap-away — it cannot reach a machine the
// session swapped off of. control ops are already active-epoch-fenced (the routing
// proxy); this closes the STREAM side.
// ============================================================================

// Build a ControlRpc backed by the NATS events bus (mirrors fleet.ts:controlRpc).
function controlRpc(bus: EventBus | undefined): ControlRpc {
  return new NatsControlRpc(async (): Promise<NatsRequestConnection | null> => {
    if (!bus) {
      return null;
    }
    return bus.getRequestConnection();
  });
}

/**
 * Mint the relay stream cell against the session's ACTIVE selfhosted machine,
 * fenced by active_epoch. Returns null (degrade, never throw) when the active
 * sandbox is not selfhosted, the agent is offline, or the relay channel can't be
 * ensured. `sandbox` is passed in already-fetched to avoid a duplicate getSandbox.
 */
async function tryMintActiveSelfhostedStream(
  services: ViewerServices,
  input: {
    session: Session;
    viewerId: string;
    workspaceId: string;
    resourceSubjectId?: string;
    port: number;
    /** Input authority the route granted; defaults to watch-only. */
    mode?: "view" | "control";
    sandbox: SandboxRecord;
    /** 0281 viewer authority claims stamped into the relay stream token. */
    viewerAuthority?: { subjectId?: string; authorityEpoch: number };
    renewsStreamTokens?: boolean;
  },
  // optional test seam (mirrors the existing `establish?` seam pattern): inject a
  // fake relay-resolving session; production NEVER passes it.
  resolveSelfhostedSession?: (
    sandbox: SandboxRecord,
  ) => Promise<{ resolveExposedPort?: (port: number) => Promise<unknown> }>,
): Promise<SelfhostedStreamMint | null> {
  const { settings, bus } = services;
  const { session, workspaceId, port, sandbox } = input;
  if (!sandbox.enrollmentId) {
    return null;
  }
  // The relay needs NATS; degrade to null without a bus.
  if (!bus && !resolveSelfhostedSession) {
    return null;
  }
  let shSession: { resolveExposedPort?: (port: number) => Promise<unknown> };
  try {
    if (resolveSelfhostedSession) {
      shSession = await resolveSelfhostedSession(sandbox);
    } else {
      const enrollment = await getLiveEnrollmentConnection(
        services.db,
        input.resourceSubjectId
          ? {
              accountId: input.session.accountId,
              workspaceId: input.session.workspaceId,
              subjectId: input.resourceSubjectId,
            }
          : workspaceId,
        sandbox.enrollmentId,
      );
      if (!enrollment?.connectionInstanceId) return null;
      if (!enrollment.workspaceRoot) return null;
      const client = new SelfhostedSandboxClient({
        workspaceId,
        // Addressed where the machine is enrolled (it can serve other workspaces).
        controlWorkspaceId: enrollment.workspaceId,
        workspaceRoot: enrollment.workspaceRoot,
        relay: relayConfigFromSettings(settings),
        controlRpcFactory: () => controlRpc(bus),
        agentId: sandbox.enrollmentId,
        connectionInstanceId: enrollment.connectionInstanceId,
        epoch: session.activeEpoch,
        // Stream authority rotates; terminal process identity does not.
        terminalScopeId: session.id,
      });
      shSession = await client.resume({ agentId: sandbox.enrollmentId });
    }
  } catch (error) {
    console.warn(
      `[tryMintActiveSelfhostedStream] resume failed for agent=${sandbox.enrollmentId} ` +
        `port=${input.port} epoch=${session.activeEpoch}: ` +
        `${errorMessage(error)}`,
    );
    return null;
  }
  return mintSelfhostedStream(services, {
    workspaceId,
    sessionId: session.id,
    viewerId: input.viewerId,
    activeEpoch: session.activeEpoch,
    ...(input.viewerAuthority ? { viewerAuthority: input.viewerAuthority } : {}),
    port,
    ...(input.renewsStreamTokens ? { renewsStreamTokens: true } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
    session: shSession,
  });
}

/** The structural slice of a selfhosted session the relay stream mint needs. */
type RelayResolvableSession = {
  resolveExposedPort?: (port: number) => Promise<unknown>;
};

export type MintSelfhostedStreamInput = {
  /** The client renews its token on the open relay connection. */
  renewsStreamTokens?: boolean;
  workspaceId: string;
  sessionId: string;
  /** The viewer holder / principal id the scoped token is minted for. */
  viewerId: string;
  /** The swap fence: the session's `active_epoch`. The minted `ogs_` token carries
   *  THIS as its leaseEpoch claim so the relay rejects a stale-epoch (swapped-away)
   *  viewer. */
  activeEpoch: number;
  /** 0281 viewer authority claims stamped into the relay stream token. */
  viewerAuthority?: { subjectId?: string; authorityEpoch: number };
  /** The exposed stream port (6080 desktop / 7681 terminal). */
  port: number;
  /** Input authority the route granted (the relay forwards viewer input only
   *  for `control`). Defaults to watch-only `view`. */
  mode?: "view" | "control";
  /** The resolvable selfhosted session (the routing proxy resolves the active
   *  selfhosted backend; its `resolveExposedPort` returns the relay endpoint). */
  session: RelayResolvableSession;
};

/**
 * Mint the selfhosted relay stream cell for a viewer against the session's ACTIVE
 * selfhosted machine, IN-PROCESS. Resolves the relay endpoint via the selfhosted
 * session's `resolveExposedPort` and mints the scoped `ogs_` token FENCED BY THE
 * SWAP `active_epoch`. Returns null when the stream tier degrades (no stream-token
 * secret, the agent is offline / cannot ensure a channel) — the caller surfaces
 * transport:null, never an exception.
 *
 * The token is RECORDED against the viewer holder by the caller and is NEVER a URL
 * query param (the relay validates the in-band token); the relay's stale-viewer
 * fence uses the token's leaseEpoch claim (== activeEpoch here).
 */
export async function mintSelfhostedStream(
  services: ViewerServices,
  input: MintSelfhostedStreamInput,
): Promise<SelfhostedStreamMint | null> {
  const { settings } = services;
  const secret = resolveStreamTokenSecret(settings);
  if (!secret) {
    return null;
  }
  const viewerId = viewerIdAsUuid(input.viewerId);
  if (typeof input.session?.resolveExposedPort !== "function") {
    return null;
  }
  try {
    // exposeStreamPort threads the epoch we pass into the `ogs_` token's leaseEpoch
    // claim. For selfhosted we pass the swap active_epoch — THE fence the relay
    // enforces so a swapped-away viewer is rejected.
    const exposed = await exposeStreamPort(input.session, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      viewerId,
      leaseEpoch: input.activeEpoch,
      streamTokenSecret: secret,
      port: input.port,
      mode: input.mode ?? "view",
      ...(input.viewerAuthority ?? {}),
      ...(input.renewsStreamTokens ? { renews: true } : {}),
    });
    return {
      url: exposed.url,
      token: exposed.token,
      expiresAt: exposed.expiresAt,
      leaseEpoch: input.activeEpoch,
    };
  } catch (error) {
    // A headless / offline / channel-ensure failure degrades the cell to
    // transport:null rather than throwing (mirrors the Modal mint paths). The
    // mint degrades SILENTLY to the client, so log WHY here — otherwise a relay
    // ensure failure (agent display probe, producer dial) is invisible.
    console.warn(
      `[mintSelfhostedStream] relay stream mint degraded to transport:null ` +
        `(session=${input.sessionId} port=${input.port} epoch=${input.activeEpoch}): ` +
        `${errorMessage(error)}`,
    );
    if (error instanceof StreamPortUnavailableError) {
      return null;
    }
    return null;
  }
}

export type RenewViewerStreamsInput = {
  accountId: string;
  workspaceId: string;
  session: Session;
  viewerId: string;
  subjectId: string;
  /** See MintDesktopStreamInput.resourceSubjectDelegated. */
  subjectDelegated: boolean;
  /** The desktop token the viewer holds. */
  streamToken?: string | undefined;
  /** The terminal token the viewer holds. */
  terminalToken?: string | undefined;
};

/**
 * New tokens for the relay streams a viewer has open, without a request to the
 * machine. The caller has already run the route's plane checks. The held tokens name
 * the channels; everything that may have changed since they were signed is read
 * again. Throws 409 when a stream has to be opened anew (its token is not this
 * viewer's or has expired, or the session moved to another box or machine), 403 when
 * the viewer lost access, and a retryable 503 while the machine is not connected.
 */
export async function renewViewerStreams(
  services: ViewerServices,
  input: RenewViewerStreamsInput,
): Promise<RenewViewerStreamsResponse> {
  const { db, settings } = services;
  const { accountId, workspaceId, subjectId } = input;
  const session = withCurrentSandboxBackend(settings, input.session);
  const secret = resolveStreamTokenSecret(settings);
  if (!secret || !desktopCapableBackend(session.sandboxBackend)) throw streamEnded();

  const viewerId = viewerIdAsUuid(input.viewerId);
  const openChannel = async (token: string, port: number) => {
    const claims = await verifyStreamToken(secret, token);
    if (
      !claims?.agentId ||
      !claims.channelId ||
      claims.port !== port ||
      claims.sessionId !== session.id ||
      claims.viewerId !== viewerId ||
      claims.subjectId !== (claimableSubjectId(subjectId) ?? undefined)
    ) {
      throw streamEnded();
    }
    return {
      port,
      leaseEpoch: claims.leaseEpoch,
      relayChannel: {
        workspaceId: claims.workspaceId,
        agentId: claims.agentId,
        channelId: claims.channelId,
      },
    };
  };
  const desktop =
    input.streamToken === undefined
      ? null
      : await openChannel(input.streamToken, DESKTOP_STREAM_PORT);
  const terminal =
    input.terminalToken === undefined
      ? null
      : await openChannel(input.terminalToken, TERMINAL_STREAM_PORT);
  if (
    (desktop && !settings.sandboxDesktopEnabled) ||
    (terminal && !settings.sandboxTerminalEnabled)
  ) {
    throw streamEnded();
  }
  const channels = [desktop, terminal].filter((channel) => channel !== null);

  const viewerAuthority = await resolveViewerAuthorityClaims(db, {
    accountId,
    workspaceId,
    sessionId: session.id,
    subjectId,
    subjectDelegated: input.subjectDelegated,
  });
  if (!viewerAuthority) {
    throw new HTTPException(403, { message: "not permitted to view this session's sandbox" });
  }

  // The same target the streams were opened on: the session's active machine, or the
  // group's box (whose epoch changes with every new box).
  const access = { accountId, workspaceId, subjectId };
  const active = session.activeSandboxId
    ? await getSandbox(db, access, session.activeSandboxId)
    : null;
  if (active?.kind === "selfhosted") {
    if (
      !active.enrollmentId ||
      channels.some(
        (channel) =>
          channel.leaseEpoch !== session.activeEpoch ||
          channel.relayChannel.agentId !== active.enrollmentId,
      )
    ) {
      throw streamEnded();
    }
    const connection = await getLiveEnrollmentConnection(db, access, active.enrollmentId);
    if (!connection?.connectionInstanceId) {
      throw new ApiHttpError(503, {
        code: "upstream_unavailable",
        message: "the machine is not connected right now; retry",
        retryable: true,
      });
    }
    if (channels.some((channel) => channel.relayChannel.workspaceId !== connection.workspaceId)) {
      throw streamEnded();
    }
  } else {
    const lease = await readLease(db, workspaceId, session.sandboxGroupId);
    if (
      lease?.liveness !== "warm" ||
      channels.some(
        (channel) =>
          channel.leaseEpoch !== lease.leaseEpoch ||
          channel.relayChannel.workspaceId !== workspaceId,
      )
    ) {
      throw streamEnded();
    }
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiresAt = new Date((nowSeconds + STREAM_TOKEN_DEFAULT_TTL_SECONDS) * 1000).toISOString();
  const sign = async (channel: (typeof channels)[number], mode: "view" | "control") =>
    await mintStreamToken(secret, {
      ...channel,
      ...viewerAuthority,
      workspaceId,
      sessionId: session.id,
      viewerId,
      mode,
      nowSeconds,
      renews: true,
    });
  return {
    streamToken: desktop ? await sign(desktop, "view") : null,
    streamExpiresAt: desktop ? expiresAt : null,
    // The route required terminal:attach, which is the grant to type.
    terminalToken: terminal ? await sign(terminal, "control") : null,
    terminalExpiresAt: terminal ? expiresAt : null,
  };
}

function streamEnded(): HTTPException {
  return new HTTPException(409, { message: "the stream has to be opened again" });
}

// The framebuffer geometry from settings (streamResolutionWidth/Height; default
// 1280x800, the spike's proven geometry).
function defaultResolution(settings: Settings): [number, number] {
  return [settings.streamResolutionWidth, settings.streamResolutionHeight];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Coerce a viewer/principal id into a valid UUID for the scoped stream-token
 * payload (StreamTokenPayload.viewerId is z.string().uuid()).
 *
 * The GET stream-capabilities handshake mints a token scoped to the CALLING
 * PRINCIPAL — grant.subjectId — which for an API-key principal is a NON-UUID like
 * "configured:key". Passing that straight to the stream-token payload parser threw a ZodError in
 * StreamTokenPayload.parse, which escaped as an uncaught 500 (caps-500 bug). The
 * browser's managed-session subject IS a UUID and is returned unchanged, so it is
 * unaffected. A non-UUID principal is mapped to a DETERMINISTIC v5-shaped UUID
 * (SHA-256 of the raw id, RFC-4122 version/variant bits set) so the same
 * principal always mints the same viewerId (stable scoping; idempotent re-mint).
 */
function viewerIdAsUuid(rawViewerId: string): string {
  if (UUID_RE.test(rawViewerId)) {
    return rawViewerId;
  }
  const hex = createHash("sha256").update(`opengeni:stream-viewer:${rawViewerId}`).digest("hex");
  // Shape the first 16 bytes as a version-5 UUID (deterministic, name-based).
  const b = hex.slice(0, 32).split("");
  b[12] = "5"; // version 5
  const variantNibble = (parseInt(b[16]!, 16) & 0x3) | 0x8; // RFC-4122 variant (8-b)
  b[16] = variantNibble.toString(16);
  const s = b.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

function viewerBoxLimitMessage(error: SandboxViewerBoxLimitError): string {
  const action = "close one or start a task in this chat";
  if (error.limit === 0) {
    return "this account cannot keep computers running without a task; start a task in this chat";
  }
  switch (error.scope) {
    case "organization":
      return `your organization already keeps ${error.limit} computers running with no task; ${action}`;
    case "member":
      return `you already keep ${error.limit} computers running with no task; ${action}`;
    default:
      return `this workspace already keeps ${error.limit} computers running with no task; ${action}`;
  }
}

/** `policy` without the viewer-only plan limits. */
function runningLimitsOnly(policy: SandboxComputePolicy): SandboxComputePolicy {
  const planLimits: Readonly<Record<string, SandboxPlanLimit>> = Object.fromEntries(
    Object.entries(policy.planLimits).map(([tier, limit]) => {
      // Every bound but the viewer-only ones: running boxes, per person,
      // daily box time and a closed tier still apply.
      const {
        viewerOnlyBoxesPerOrganization: _organization,
        viewerOnlyBoxesPerMember: _member,
        ...rest
      } = limit;
      return [tier, rest];
    }),
  );
  return { ...policy, planLimits };
}

/**
 * Viewer interaction a client reports (`lastInteractionAgeMs`) may extend a
 * viewer-only hold past the idle window (docs/run-lifecycle.md, "Boxes held
 * only by viewers"). Only a person's own interactive session can report it:
 * an API key (workspace, organization or personal), a delegated or service
 * principal or an agent reports nothing a person did, so its viewer is bounded
 * by the activity the server observes. The field is ignored, never refused.
 */
export function viewerInteractionAgeFor(
  request: Request,
  grant: AccessGrant,
  lastInteractionAgeMs: number | undefined,
): { interactionAgeMs: number } | Record<string, never> {
  if (lastInteractionAgeMs === undefined) return {};
  if (
    grant.principalKind !== "human_session" ||
    grant.metadata?.delegated === true ||
    grant.serviceInitiator ||
    verifiedDelegatedHumanAuthorizationForRequest(request) !== null
  ) {
    return {};
  }
  return { interactionAgeMs: lastInteractionAgeMs };
}

/** Why a viewer attach was refused with 429, in `error.details.viewerRefusal`:
 * clients branch on it, never on the message. */
export type ViewerRefusalReason = "viewer_idle" | "computer_limit" | "warm_allowance";

/**
 * The HTTP answer to a viewer attach refused at admission, or null for any
 * other error. 429 is the client's existing "viewer cap reached" signal: the
 * surface degrades instead of retrying into the limit. A refusal a wait can
 * lift (a computer slot frees when a task finishes or an idle box drains) is
 * retryable and names when; one only the person can lift (a card, an
 * exhausted monthly warm allowance, an idle page) names no retry time.
 */
export function viewerAdmissionRefusal(error: unknown): HTTPException | null {
  if (error instanceof SandboxViewerBoxLimitError) {
    return viewerRefusal(
      viewerBoxLimitMessage(error),
      "computer_limit",
      error.limit === 0 ? undefined : { retryAfterSeconds: RUNNING_LIMIT_RETRY_AFTER_SECONDS },
    );
  }
  if (error instanceof SandboxOrganizationBoxLimitError) {
    const retryAfterSeconds = sandboxComputeRefusalRetryAfterSeconds(error);
    return viewerRefusal(error.message, "computer_limit", {
      ...(error.reason === "card_required" ? { code: error.code } : {}),
      ...(retryAfterSeconds !== null ? { retryAfterSeconds } : {}),
    });
  }
  if (error instanceof SandboxPaidComputeAdmissionError) {
    return new HTTPException(402, { message: error.message, cause: error });
  }
  if (error instanceof SandboxViewerAdmissionBlockedError) {
    if (error.reason === "balance") {
      return new HTTPException(402, {
        message: "insufficient workspace credits for an idle sandbox viewer",
        cause: error,
      });
    }
    // The warm allowance is monthly: no near retry time would be honest.
    return error.reason === "viewer_idle"
      ? viewerRefusal(
          "the sandbox was stopped because its page went unused; interact with the page to resume it",
          "viewer_idle",
        )
      : viewerRefusal("workspace sandbox warm allowance exhausted", "warm_allowance");
  }
  return null;
}

function viewerRefusal(
  message: string,
  reason: ViewerRefusalReason,
  extra?: { code?: string; retryAfterSeconds?: number },
): ApiHttpError {
  // `details.retryAfterSeconds` is also sent as `Retry-After`, so a client that
  // retries a refusal a wait can lift backs off instead of hammering it. Such a
  // refusal is retryable, as the sandbox route's compute refusal is.
  return new ApiHttpError(429, {
    code: "limit_exceeded",
    message,
    retryable: extra?.retryAfterSeconds !== undefined,
    outcomeUnknown: false,
    details: { viewerRefusal: reason, ...extra },
  });
}
