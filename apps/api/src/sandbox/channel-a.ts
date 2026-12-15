// apps/api/src/sandbox/channel-a.ts — the API-DIRECT Channel-A seam (P4.4).
//
// The structured services (FileSystem / Git / Terminal) are SYNCHRONOUS point
// queries served client -> API -> box IN-PROCESS. Each call:
//
// For a provider-backed home it acquires an exact direct-request lease holder,
// resumes the box by id, and releases the holder after the operation. For a
// Connected Machine home it follows the durable active pointer directly and
// uses its NATS request/reply control channel; it creates no phantom cloud lease.
// Both paths build one SandboxChannelAService, run the operation, and return the
// result inline.
//
// NO Temporal or worker RPC sits in this path. Provider-backed reads remain
// process-local; Connected Machine operations necessarily ride NATS. Side-effect
// notifications (fs.changed/git.changed/terminal.pty.*) ride A1.
//
// IMPORT DISCIPLINE: sandbox symbols come ONLY from @opengeni/runtime/sandbox
// (the agent-loop-free leaf) — enforced by sandbox-access-import-guard.test.ts.

import {
  sandboxComputePolicy,
  applyGitAuthPointerEnvironment,
  hasGitCredentialRepositorySelection,
  sandboxLifecycleTransitionWaitMs,
  settingsForSandboxPlanTier,
  settingsForSandboxSize,
  largeSandboxRequest,
  sandboxWarmRateMicrosPerSecond,
  stableSandboxEnvironmentForRun,
  withCurrentSandboxBackend,
  type Settings,
} from "@opengeni/config";
import {
  sandboxActingPerson,
  sandboxComputeRefusal,
  sandboxComputeStandingFallbackObserver,
} from "./compute-bounds";
import type { AccessGrant, Session } from "@opengeni/contracts";
import {
  acquireLease,
  failWarmingToCold,
  signalBackgroundCommandWakes,
  getLiveEnrollmentConnection,
  getSandboxSessionEnvelope,
  touchLeaseHolder,
  markWarmLeaseInstanceLost,
  readActiveSandbox,
  readLease,
  releaseLeaseHolder,
  SandboxImageConflictError,
  SandboxProviderReadLockUnavailableError,
  SandboxRigConflictError,
  SandboxPaidComputeAdmissionError,
  SandboxOrganizationBoxLimitError,
  waitWhileLeaseWarming,
  withSandboxProviderReadLock,
  type Database,
  type EnrollmentRecord,
  type LeaseSnapshot,
} from "@opengeni/db";
import { appendAndPublishEvents, type EventBus } from "@opengeni/events";
import {
  errorCauseAttributes,
  recordTenancyCompatibilityLaneUse,
  sandboxLeaseTelemetryKey,
  sandboxOperationMetricObserver,
  sandboxCaptureWaitMetricObserver,
  type Observability,
} from "@opengeni/observability";
import { HTTPException } from "hono/http-exception";
import { ApiHttpError } from "../http/api-error";
import { isRetryableControllerTransport } from "../controller-data-plane";
import type { ObjectStorage } from "@opengeni/storage";

import {
  buildSelfhostedBackendSession,
  DIRECT_OPERATION_ABANDONED_SETTLE_CAP_MS,
  DirectSandboxOperationBudget,
  WORKSPACE_TRANSFER_DEADLINE_MARGIN_MS,
  establishSandboxSessionFromEnvelope,
  isProviderSandboxNotFoundError,
  SandboxChannelAService,
  SandboxDirectOperationAbandonedError,
  NatsControlRpc,
  NatsOpStreamTransport,
  SandboxResumeIdentityMismatchError,
  SandboxResumeIdentityUnavailableError,
  RoutingActiveRouteChangedError,
  RoutingMutationOutputRejectedError,
  RoutingWorkspaceRootChangedError,
  SelfhostedWorkspaceRootChangedError,
  ChannelAConflictError,
  ChannelAFileSystemRouteChangedError,
  ChannelANotFoundError,
  ChannelAUnsupportedError,
  ChannelAUnavailableError,
  SynchronousCommandOutcomeUnknownError,
  ChannelAValidationError,
  BrowserControlRequestError,
  BrowserControlTransportError,
  SelfhostedControlError,
  agentErrorToControlError,
  NO_CODEMODE_TOKEN_FILE,
  offlineAgentError,
  resolveConnectedMachineWorkspaceRoot,
  gitSessionKey,
  withCodemodeTokenSession,
  withGitSessionSession,
  withRunCredentialsSession,
  type ChannelASession,
  type ControllerRequestTracker,
  type EstablishedSandboxSession,
  type RoutingSandboxSession,
} from "@opengeni/runtime/sandbox";
import {
  grantHasAgentAttemptAuthority,
  managedSessionGroupBackend,
  managedSessionGroupOs,
  providerSettingsForSessionSandboxRuntime,
  relayConfigFromSettings,
  requireLiveAgentAttemptAuthorization,
  resolveChannelAMachineConnection,
  directRequestAbandonCommand,
  getChannelAMachineSandbox,
  resolveSessionSandboxRuntime,
  wrapChannelABoxWithRouting,
  backgroundCommandWakeSender,
  type BackgroundCommandWakeSignal,
  type ChannelAMachineAuthority,
  type RunOnMachine,
} from "@opengeni/core";
import { establishApiSandboxSpawner } from "./rematerialize";
import { otherChatRouteRefusal } from "../routes/interaction-placement-message";

export type ChannelAServices = {
  db: Database;
  settings: Settings;
  bus: EventBus;
  /** Restores a parked sandbox's workspace archive when this operation starts it
   * again; required so no route can forget it. */
  objectStorage: ObjectStorage | null | undefined;
  observability?: Observability | undefined;
  /** Wakes a session waiting on a background command a request settles.
   * Absent: the periodic wake dispatcher delivers the committed wake. */
  wakeSessionWorkflow?: BackgroundCommandWakeSignal | null | undefined;
};

export type ChannelAOperation =
  | "fs.list"
  | "fs.list-batch"
  | "fs.read"
  | "artifact.publish"
  | "fs.write"
  | "fs.delete"
  | "fs.move"
  | "fs.mkdir"
  | "git.status"
  | "git.diff"
  | "git.read-batch"
  | "git.log"
  | "git.show"
  | "terminal.exec"
  | "terminal.pty.open"
  | "terminal.pty.write"
  | "terminal.pty.resize"
  | "terminal.pty.close"
  | "browser.create"
  | "browser.resume"
  | "browser.suspend"
  | "browser.end"
  | "browser.read"
  | "browser.action"
  | "browser.control"
  | "browser.download.save"
  | "browser.recording.save"
  | "browser.attach"
  /** The control plane renewing an agent-held browser's idle hold. It has no
   * request grant: it reaches the controller as the person who most recently
   * started a turn of the holding session, with that person's own machine
   * access, and only keeps what already runs (see `channelAMachineAuthority`). */
  | "browser.hold"
  | "computer.create"
  | "computer.end"
  | "computer.read"
  | "computer.action"
  | "computer.control"
  | "computer.attach";

export type ChannelAContext = {
  accountId: string;
  workspaceId: string;
  session: Session;
  // The principal that drives the op (for emit attribution + pty opened_by).
  subjectId: string;
  /** The authenticated route grant, when one drives the op. It resolves the
   *  session's Sandbox Environment for an agent attempt as its initiating human. */
  grant?: AccessGrant | undefined;
  /** Cancel lifecycle waiting when the originating HTTP request disconnects. */
  waitSignal?: AbortSignal | undefined;
  /** Bounded route identity for metrics and safe operator diagnostics. */
  operation?: ChannelAOperation | undefined;
  /** The callback is an interaction-controller read or an exactly-once action.
   * A controller transport failure may therefore rebuild the exact fenced
   * provider handle and replay the request. Tab/lifecycle mutations that lack
   * a controller operation id must never opt into this recovery. */
  retryControllerTransport?: boolean | undefined;
  /** Ephemeral browser callbacks must never replay after an ambiguous result. */
  allowOperationReplay?: boolean | undefined;
  /** Exact existing interaction provider; may not spawn/rotate on image drift. */
  retainedInstanceId?: string | undefined;
  /** The callback addresses the session's own managed group box (a browser or
   * desktop placed there), not its current route. A machine-home session then
   * reaches that box even while it routes to a Connected Machine, exactly as
   * it does when no machine is selected. */
  managedHome?: boolean | undefined;
};

export type ChannelAOperationFailureReason =
  | "request_cancelled"
  | "provider_read_busy"
  | "provider_unavailable"
  | "operation_deadline"
  | "lifecycle_conflict"
  | "request_rejected"
  | "unexpected";

export type ChannelAOperationFailureDiagnostic = {
  reason: ChannelAOperationFailureReason;
  status: number;
  errorCode:
    | "sandbox_channel_a_cancelled"
    | "sandbox_channel_a_provider_busy"
    | "sandbox_channel_a_provider_unavailable"
    | "sandbox_channel_a_lifecycle_conflict"
    | "sandbox_channel_a_operation_deadline"
    | "sandbox_channel_a_operation_failed";
};

// The live op surface handed to a route's callback: the service + the live lease
// (for the pty exec-session epoch fence + revision seeding).
export type ChannelAHandle = {
  service: SandboxChannelAService;
  /** Connected Machine homes deliberately have no cloud lease. Durable PTYs
   * require a real home-provider lease and reject this null case. */
  lease: LeaseSnapshot | null;
  /** Exact placement-home session established under this request's lease or
   * Connected Machine fence. Unlike routingSession, this never follows a later
   * active-sandbox pointer and is safe for placement-bound controllers. */
  homeSession: ChannelASession;
  routingSession: RoutingSandboxSession;
  /** Whose access this request uses to reach a Connected Machine: the person
   * who started an agent's turn, or the calling person. Routes that look up
   * the routed machine again must use it rather than the raw caller grant. */
  machineAuthority: () => Promise<ChannelAMachineAuthority>;
  /** For a machine-home request, the Connected Machine and live runner this
   * request was pinned to under `machineAuthority`. The routing session fails
   * rather than follow a changed pointer, so a route that resolved this same
   * sandbox can use it instead of looking the machine up again. */
  pinnedMachine: {
    sandboxId: string;
    sandboxWorkspaceId: string;
    enrollment: EnrollmentRecord;
  } | null;
  requestId: string;
  /** Keep this request's hard deadline at least this far away, for a bounded
   * step with its own longer limit (a browser state transfer). Never shortens
   * it. */
  extendDeadline: (minimumRemainingMs: number) => void;
  /** Run one Browser or Computer controller request for this request: refused
   * once it is stopped, and counted as in flight so its holder stays while
   * the controller may still be acting; each dispatch it makes is rechecked. */
  trackControllerRequest: ControllerRequestTracker;
  /** Same budget and checkpoints, with machine attribution for this controller's errors. */
  trackMachineControllerRequest: ControllerRequestTracker;
};

/** Only the controller that actually refused a request can identify its backend.
 * The active pointer may not own the controller, and a later handle refresh or
 * home-provider retry can fail independently. Keep error identity request-local. */
export function machineControllerTracker(
  track: ControllerRequestTracker,
  failures: WeakSet<Error>,
): ControllerRequestTracker {
  return async (request) =>
    await track(async (checkpoint) => {
      try {
        return await request(checkpoint);
      } catch (error) {
        if (error instanceof Error && !(error instanceof SandboxDirectOperationAbandonedError)) {
          failures.add(error);
        }
        throw error;
      }
    });
}

/**
 * Provider handles are lightweight references to a lease-owned sandbox, but
 * reconstructing one is not free: Modal resume-by-id plus its first command can
 * dominate a small Git/files read. Workspace panels issue several independent
 * Channel-A requests together, so reuse the exact fenced handle briefly instead
 * of making every request reattach to the same warm instance.
 *
 * The key includes the session, lease epoch, and immutable provider instance id.
 * A rotation can therefore never inherit an old handle. Entries are bounded and
 * expire opportunistically; eviction only drops local references and never
 * terminates the lease-owned sandbox.
 */
// Read/viewer handles and process-capable handles deliberately have separate
// caches. The pinned Modal patch rotates a handle's command-router transport in
// place, while a typed read failure below still gets one fresh-handle fallback.
// Periodically rebuilding a healthy hot read handle would add multi-second
// stalls, so both caches keep the pre-existing five-minute IDLE lifetime.
//
// Modal and Unix/Docker SDK sessions retain yielded exec/PTY process objects in
// a process-local map; rebuilding the wrapper cannot reconstruct those objects
// from the numeric provider session id. Reads therefore never enter or evict
// the process cache merely to refresh their own transport.
const CHANNEL_A_READ_HANDLE_CACHE_IDLE_TTL_MS = 5 * 60_000;
const CHANNEL_A_PROCESS_HANDLE_CACHE_IDLE_TTL_MS = 5 * 60_000;
const CHANNEL_A_HANDLE_CACHE_MAX_ENTRIES = 64;
type CachedReadHandle = {
  promise: Promise<EstablishedSandboxSession>;
  lastUsedAtMonotonicMs: number;
};
type CachedProcessHandle = {
  promise: Promise<EstablishedSandboxSession>;
  lastUsedAtMonotonicMs: number;
};
export type EstablishedHandleCacheKind = "read" | "process" | "none";
const establishedReadHandleCache = new Map<string, CachedReadHandle>();
const establishedProcessHandleCache = new Map<string, CachedProcessHandle>();

function establishedHandleCacheKey(
  workspaceId: string,
  sessionId: string,
  lease: LeaseSnapshot,
): string {
  return [workspaceId, sessionId, lease.leaseEpoch, lease.instanceId ?? ""].join("\u0000");
}

export function isChannelAHandleCacheEntryFresh(
  lastUsedAtMonotonicMs: number,
  nowMonotonicMs: number,
  idleTtlMs = CHANNEL_A_READ_HANDLE_CACHE_IDLE_TTL_MS,
): boolean {
  return nowMonotonicMs - lastUsedAtMonotonicMs < idleTtlMs;
}

export function isChannelAProcessHandleCacheEntryFresh(
  lastUsedAtMonotonicMs: number,
  nowMonotonicMs: number,
  idleTtlMs = CHANNEL_A_PROCESS_HANDLE_CACHE_IDLE_TTL_MS,
): boolean {
  return nowMonotonicMs - lastUsedAtMonotonicMs < idleTtlMs;
}

function pruneEstablishedReadHandleCache(nowMonotonicMs: number): void {
  for (const [key, entry] of establishedReadHandleCache) {
    if (!isChannelAHandleCacheEntryFresh(entry.lastUsedAtMonotonicMs, nowMonotonicMs)) {
      establishedReadHandleCache.delete(key);
    }
  }
}

function pruneEstablishedProcessHandleCache(nowMonotonicMs: number): void {
  for (const [key, entry] of establishedProcessHandleCache) {
    if (!isChannelAProcessHandleCacheEntryFresh(entry.lastUsedAtMonotonicMs, nowMonotonicMs)) {
      establishedProcessHandleCache.delete(key);
    }
  }
}

function enforceEstablishedHandleCacheSize<T>(cache: Map<string, T>): void {
  while (cache.size > CHANNEL_A_HANDLE_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value as string | undefined;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

async function establishCachedReadHandle(
  key: string,
  establish: () => Promise<EstablishedSandboxSession>,
): Promise<EstablishedSandboxSession> {
  const now = performance.now();
  pruneEstablishedReadHandleCache(now);
  const cached = establishedReadHandleCache.get(key);
  if (cached) {
    cached.lastUsedAtMonotonicMs = now;
    // Refresh insertion order so the bounded map evicts the least-recently used
    // exact lease identity first.
    establishedReadHandleCache.delete(key);
    establishedReadHandleCache.set(key, cached);
    return await cached.promise;
  }

  const promise = establish();
  const entry: CachedReadHandle = { promise, lastUsedAtMonotonicMs: now };
  establishedReadHandleCache.set(key, entry);
  enforceEstablishedHandleCacheSize(establishedReadHandleCache);
  try {
    return await promise;
  } catch (error) {
    if (establishedReadHandleCache.get(key) === entry) establishedReadHandleCache.delete(key);
    throw error;
  }
}

async function establishCachedProcessHandle(
  key: string,
  establish: () => Promise<EstablishedSandboxSession>,
): Promise<EstablishedSandboxSession> {
  const now = performance.now();
  pruneEstablishedProcessHandleCache(now);
  const cached = establishedProcessHandleCache.get(key);
  if (cached) {
    cached.lastUsedAtMonotonicMs = now;
    establishedProcessHandleCache.delete(key);
    establishedProcessHandleCache.set(key, cached);
    return await cached.promise;
  }

  const promise = establish();
  const entry: CachedProcessHandle = { promise, lastUsedAtMonotonicMs: now };
  establishedProcessHandleCache.set(key, entry);
  enforceEstablishedHandleCacheSize(establishedProcessHandleCache);
  try {
    return await promise;
  } catch (error) {
    if (establishedProcessHandleCache.get(key) === entry) {
      establishedProcessHandleCache.delete(key);
    }
    throw error;
  }
}

/** Reuse the exact lease-fenced provider handle across API-direct surfaces.
 * Stream capability negotiation and the first Files/Changes reads commonly run
 * back-to-back; sharing this handle avoids paying the same Modal resume twice. */
export async function establishCachedChannelAHandle(
  workspaceId: string,
  sessionId: string,
  lease: LeaseSnapshot,
  establish: () => Promise<EstablishedSandboxSession>,
): Promise<EstablishedSandboxSession> {
  return await establishCachedReadHandle(
    establishedHandleCacheKey(workspaceId, sessionId, lease),
    establish,
  );
}

async function establishCachedChannelAProcessHandle(
  workspaceId: string,
  sessionId: string,
  lease: LeaseSnapshot,
  establish: () => Promise<EstablishedSandboxSession>,
): Promise<EstablishedSandboxSession> {
  return await establishCachedProcessHandle(
    establishedHandleCacheKey(workspaceId, sessionId, lease),
    establish,
  );
}

/**
 * Run independent, side-effect-free Channel-A reads concurrently without
 * releasing the direct-request holder while sibling provider commands are
 * still settling. A typed temporary-unavailable failure is retried exactly
 * once after every first attempt has settled; validation, conflict, not-found,
 * and unknown failures are never replayed.
 */
export async function runConcurrentChannelAReads<T>(
  operations: readonly (() => Promise<T>)[],
): Promise<T[]> {
  const values = new Array<T>(operations.length);
  const first = await Promise.allSettled(
    operations.map((operation) => Promise.resolve().then(operation)),
  );
  const retryIndexes: number[] = [];

  for (const [index, result] of first.entries()) {
    if (result.status === "fulfilled") {
      values[index] = result.value;
      continue;
    }
    if (!(result.reason instanceof ChannelAUnavailableError)) {
      throw result.reason;
    }
    retryIndexes.push(index);
  }

  if (retryIndexes.length === 0) return values;

  const retried = await Promise.allSettled(
    retryIndexes.map((index) => Promise.resolve().then(operations[index]!)),
  );
  for (const [retryIndex, result] of retried.entries()) {
    if (result.status === "rejected") throw result.reason;
    values[retryIndexes[retryIndex]!] = result.value;
  }
  return values;
}

type ChannelAReadRecoveryOptions = {
  /** Modal may expose one more stale command-router route after the first
   * successful handle rebuild. Keep this closed and statically bounded. */
  maxFreshHandleRetries?: 1 | 2;
  /** Explicit opt-out overrides every transport/provider retry classification. */
  allowOperationReplay?: boolean | undefined;
  /** Never start another provider attempt after the originating request ends. */
  waitSignal?: AbortSignal | undefined;
  /** Additional callback-specific failure that is safe to replay. */
  retryableError?: ((error: unknown) => boolean) | undefined;
};

/** Retry a side-effect-free Channel-A read only after the caller has discarded
 * and freshly re-established its provider handle. The ordinary provider-neutral
 * contract allows one retry; Modal opts into one additional rebuild because a
 * command-router rollover can outlive the first replacement handle. Provider
 * commands are never replayed for validation/conflict/unknown errors, mutation
 * routes never call this helper, and request cancellation stops recovery before
 * another provider command begins. */
export async function runChannelAReadWithFreshHandleRetry<T>(
  run: () => Promise<T>,
  refreshHandle: (attempt: 1 | 2) => Promise<void>,
  options: ChannelAReadRecoveryOptions = {},
): Promise<T> {
  const maxFreshHandleRetries = options.maxFreshHandleRetries ?? 1;
  for (let retries = 0; ; retries += 1) {
    options.waitSignal?.throwIfAborted();
    try {
      return await run();
    } catch (error) {
      const retryable =
        error instanceof ChannelAUnavailableError || options.retryableError?.(error) === true;
      if (
        options.allowOperationReplay === false ||
        !retryable ||
        retries >= maxFreshHandleRetries
      ) {
        throw error;
      }
      options.waitSignal?.throwIfAborted();
      const attempt = retries === 0 ? 1 : 2;
      await refreshHandle(attempt);
    }
  }
}

export function shouldEvictChannelAHandleAfterError(
  error: unknown,
  cacheKind: EstablishedHandleCacheKind,
): boolean {
  return (
    cacheKind === "read" &&
    (error instanceof ChannelAUnavailableError ||
      isRetryableControllerTransport(error) ||
      (error instanceof SandboxDirectOperationAbandonedError &&
        error.reason === "provider_failures"))
  );
}

function evictEstablishedHandle(key: string, cacheKind: EstablishedHandleCacheKind): void {
  if (cacheKind === "read") establishedReadHandleCache.delete(key);
  if (cacheKind === "process") establishedProcessHandleCache.delete(key);
}

function evictAllEstablishedHandles(key: string): void {
  establishedReadHandleCache.delete(key);
  establishedProcessHandleCache.delete(key);
}

function rememberEstablishedHandle(
  key: string,
  established: EstablishedSandboxSession,
  cacheKind: Exclude<EstablishedHandleCacheKind, "none">,
): void {
  const now = performance.now();
  if (cacheKind === "read") {
    pruneEstablishedReadHandleCache(now);
    establishedReadHandleCache.delete(key);
    establishedReadHandleCache.set(key, {
      promise: Promise.resolve(established),
      lastUsedAtMonotonicMs: now,
    });
    enforceEstablishedHandleCacheSize(establishedReadHandleCache);
    return;
  }
  pruneEstablishedProcessHandleCache(now);
  establishedProcessHandleCache.delete(key);
  establishedProcessHandleCache.set(key, {
    promise: Promise.resolve(established),
    lastUsedAtMonotonicMs: now,
  });
  enforceEstablishedHandleCacheSize(establishedProcessHandleCache);
}

/**
 * Run a Channel-A op against a live box, API-direct. Acquires an exact direct holder
 * (warming the box when cold), resumes by id, builds the service, runs `fn`, and
 * ALWAYS releases the holder + drops the handle in `finally`. Maps the service's
 * typed errors to HTTP status (the route never sees a raw ChannelA*Error).
 *
 * Gated behind sandboxOwnershipEnabled at the route (the lease is dormant
 * otherwise). A `backend:none` session has no box -> 409 before touching it.
 */
export async function withChannelA<T>(
  services: ChannelAServices,
  ctx: ChannelAContext,
  fn: (handle: ChannelAHandle) => Promise<T>,
): Promise<T> {
  return await withChannelAOperation(services, ctx, false, fn);
}

/** Read-only API-direct seam. Separate requests for the same exact live Modal
 * instance are serialized across API replicas; each request's batched reads
 * remain concurrent behind that one distributed boundary. A typed temporary
 * provider-channel failure gets one retry only after rebuilding the exact
 * lease-fenced handle. */
export async function withChannelARead<T>(
  services: ChannelAServices,
  ctx: ChannelAContext,
  fn: (handle: ChannelAHandle) => Promise<T>,
): Promise<T> {
  return await withChannelAOperation(services, ctx, true, fn);
}

/**
 * Reach the Connected Machine a browser or Desktop controller was started on
 * after the task that started it moved elsewhere, only to end that
 * controller. The task no longer routes there, so normal Channel-A routing
 * cannot reach it, yet its processes keep running on that machine until they
 * are ended. Ending needs the same access as any end (see
 * `channelAMachineAuthority`): the owner's access to the machine, not a
 * per-chat permission. The session addresses the enrollment itself (epoch 0),
 * never the task's current route. Returns `reached: false` when that access
 * no longer reaches a live machine; nothing is attempted then.
 */
export async function withFormerConnectedMachine<T>(
  services: ChannelAServices,
  ctx: ChannelAContext & { operation: "browser.end" | "computer.end" },
  sandboxId: string,
  fn: (session: ChannelASession) => Promise<T>,
): Promise<{ reached: true; value: T } | { reached: false }> {
  const { db, settings, bus } = services;
  const authority = await channelAMachineAuthority(db, ctx);
  const sandbox = await getChannelAMachineSandbox(
    db,
    { accountId: ctx.accountId, workspaceId: ctx.workspaceId, sessionId: ctx.session.id },
    authority,
    sandboxId,
  );
  if (sandbox?.kind !== "selfhosted" || !sandbox.enrollmentId) return { reached: false };
  const enrollment = await resolveChannelAMachineConnection(
    db,
    {
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: ctx.session.id,
      machineWorkspaceId: sandbox.workspaceId,
      enrollmentId: sandbox.enrollmentId,
    },
    authority,
  );
  if (
    !enrollment ||
    enrollment.status !== "active" ||
    !enrollment.connectionInstanceId ||
    !enrollment.workspaceRoot
  ) {
    return { reached: false };
  }
  ctx.waitSignal?.throwIfAborted();
  const built = await buildSelfhostedBackendSession({
    workspaceId: sandbox.workspaceId,
    agentId: sandbox.enrollmentId,
    connectionInstanceId: enrollment.connectionInstanceId,
    workspaceRoot: enrollment.workspaceRoot,
    relay: relayConfigFromSettings(settings),
    controlRpcFactory: () => new NatsControlRpc(async () => bus.getRequestConnection()),
    // The controller generation is the physical fence. Epoch 0 addresses the
    // enrollment itself instead of the task's (changed) routing epoch.
    epoch: 0,
    timeoutMs: settings.sandboxSelfhostedControlTimeoutMs,
    execTimeoutMs: settings.sandboxSelfhostedExecTimeoutMs,
    operationResourcePolicy: enrollment.operationPolicy,
    operationResourcePolicySupported: enrollment.agentCapabilities.operationResourcePolicy === true,
    operationCpuQuotaSupported: enrollment.agentCapabilities.operationCpuQuota === true,
    transactionalFsWriteSupported: enrollment.agentCapabilities.transactionalFsWrite === true,
    transactionalFsWriteMachineSupported:
      enrollment.agentCapabilities.transactionalFsWriteMachine === true,
    browserControlHttpSupported: enrollment.agentCapabilities.browserControlHttp === true,
    runAsSupported: enrollment.agentCapabilities.runAs === true,
    ...(enrollment.opStream === true && bus.getOpStreamConnection
      ? {
          opStream: {
            transport: new NatsOpStreamTransport(async () => bus.getOpStreamConnection?.() ?? null),
            ...(enrollment.agentCapabilities.opRelease === true
              ? { outputReleaseSupported: true }
              : {}),
            connectionGeneration: String(enrollment.connectionGeneration),
          },
        }
      : {}),
  });
  return { reached: true, value: await fn(built.session as ChannelASession) };
}

/**
 * Run a file operation on the machine a `run_on` exec's code runs on, for a
 * tool call that code made through Codemode (its token names the machine).
 * The caller resolves the machine with `resolveRunOnMachine`, the same access
 * check every run_on op makes. Like run_on, this addresses the machine's
 * enrollment itself (epoch 0) and never follows or changes the session's
 * active sandbox, so a path resolves where the calling code runs.
 */
export async function withRunOnMachine<T>(
  services: ChannelAServices,
  ctx: ChannelAContext,
  machine: RunOnMachine,
  fn: (handle: { service: SandboxChannelAService; lease: null }) => Promise<T>,
): Promise<T> {
  const { db, settings, bus } = services;
  const { sandbox, enrollment } = machine;
  try {
    ctx.waitSignal?.throwIfAborted();
    const built = await buildSelfhostedBackendSession({
      workspaceId: sandbox.workspaceId,
      agentId: sandbox.enrollmentId,
      connectionInstanceId: enrollment.connectionInstanceId,
      workspaceRoot: enrollment.workspaceRoot,
      relay: relayConfigFromSettings(settings),
      controlRpcFactory: () => new NatsControlRpc(async () => bus.getRequestConnection()),
      epoch: 0,
      timeoutMs: settings.sandboxSelfhostedControlTimeoutMs,
      execTimeoutMs: settings.sandboxSelfhostedExecTimeoutMs,
      operationResourcePolicy: enrollment.operationPolicy,
      operationResourcePolicySupported:
        enrollment.agentCapabilities.operationResourcePolicy === true,
      operationCpuQuotaSupported: enrollment.agentCapabilities.operationCpuQuota === true,
      transactionalFsWriteSupported: enrollment.agentCapabilities.transactionalFsWrite === true,
      transactionalFsWriteMachineSupported:
        enrollment.agentCapabilities.transactionalFsWriteMachine === true,
      browserControlHttpSupported: enrollment.agentCapabilities.browserControlHttp === true,
      runAsSupported: enrollment.agentCapabilities.runAs === true,
      abandonCommand: directRequestAbandonCommand(db, {
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        sessionId: ctx.session.id,
      }),
    });
    const service = new SandboxChannelAService({
      session: built.session as ChannelASession,
      workspaceRoot: enrollment.workspaceRoot,
      leaseEpoch: 0,
      providerPathMode: "workspace-relative",
      fileReadScope: "machine",
      emit: async (events) => {
        await appendAndPublishEvents(
          db,
          bus,
          ctx.workspaceId,
          ctx.session.id,
          events.map((e) => ({ type: e.type as never, payload: e.payload })),
        );
      },
    });
    return await fn({ service, lease: null });
  } catch (error) {
    throw mapChannelAError(error, ctx.waitSignal);
  }
}

/**
 * Whose access this request uses to reach a Connected Machine. A person uses
 * their own. An agent acts for the person who started its turn (as swap and
 * run_on do), so the machines that person can use stay usable from browser,
 * computer, file and terminal requests; a personal machine also needs the
 * attempt's own per-chat permission, checked by the connection resolver.
 *
 * Ending a browser or computer is the exception: it only stops what Opengeni
 * already started there and runs nothing new, so it needs the owner's access
 * but not the per-chat permission. Otherwise a browser opened by a chat that
 * has since gone idle, or ended from another chat, could never be stopped and
 * would keep its processes alive on the person's machine.
 *
 * Renewing a browser's idle hold (`browser.hold`) has no grant at all: the
 * control plane sends it after the agent's attempt may have ended, as the
 * person who started that session's latest turn, so it uses that person's own
 * access. It only keeps a running browser from its idle release.
 */
async function channelAMachineAuthority(
  db: Database,
  ctx: ChannelAContext,
): Promise<ChannelAMachineAuthority> {
  const grant = ctx.grant;
  const callerSessionId = grant?.metadata?.["sessionId"];
  if (!grant || !grantHasAgentAttemptAuthority(grant) || typeof callerSessionId !== "string") {
    return { subjectId: ctx.subjectId, personalMachineAttempt: null };
  }
  const actor = await requireLiveAgentAttemptAuthorization(db, grant, callerSessionId);
  return {
    subjectId: actor.initiatingHumanSubjectId,
    ownerCleanup: ctx.operation === "browser.end" || ctx.operation === "computer.end",
    personalMachineAttempt: {
      turnId: actor.turnId,
      attemptId: actor.attemptId,
      executionGeneration: actor.executionGeneration,
    },
  };
}

/** How often a direct operation that is still running reports itself. */
const DIRECT_OPERATION_SLOW_REPORT_MS = 60_000;

/** Bound one direct operation: it gives up after repeated provider failures
 * or at the deployment's hard deadline, and says so in a metric and a log. */
function directOperationBudget(
  services: ChannelAServices,
  attributes: {
    workspaceId: string;
    sessionId: string;
    sandboxGroupId: string | null;
    backend: string;
    operation: string;
    holderId: string;
  },
  establishmentAllowanceMs?: number,
): DirectSandboxOperationBudget {
  return new DirectSandboxOperationBudget({
    deadlineMs: services.settings.sandboxDirectOperationDeadlineMs,
    failureWindowMs: services.settings.sandboxDirectOperationFailureWindowMs,
    ...(establishmentAllowanceMs !== undefined ? { establishmentAllowanceMs } : {}),
    onAbandon: (error) => {
      const observability = services.observability;
      if (!observability) return;
      try {
        observability.incrementCounter({
          name: "opengeni_sandbox_direct_operation_abandoned_total",
          help: "API-direct sandbox operations stopped after repeated provider failures or their hard deadline.",
          labels: {
            backend: attributes.backend,
            operation: attributes.operation,
            reason: error.reason,
          },
        });
      } catch {
        // Metrics never change whether the operation stops.
      }
      try {
        observability.warn("sandbox direct operation abandoned", {
          ...attributes,
          reason: error.reason,
          lastFailedOperation: error.lastFailedOperation,
          consecutiveFailures: error.consecutiveFailures,
          elapsedMs: error.elapsedMs,
          deadlineMs: error.deadlineMs,
        });
      } catch {
        // Logs never change whether the operation stops.
      }
    },
  });
}

/**
 * Release a direct holder whose operation answered while work it admitted was
 * still in flight. A provider call or write may still be running, and
 * releasing settles every unsettled admission of the holder as rejected, so
 * keep the holder (and its heartbeat) until the work settles. If it never
 * does, stop the heartbeat without releasing: the holder TTL reaper then
 * removes it as after a crashed pod, leaving the admission unsettled as a
 * fence.
 */
/** How long a stopped request's answer waits for its holder release. A
 * release blocked on the lease row (or failing) finishes, or is left to the
 * holder TTL, in the background; it never delays or replaces the answer. */
const ABANDONED_RELEASE_WAIT_MS = 2_000;

/** Release a stopped request's holder without letting the release delay its
 * answer past {@link ABANDONED_RELEASE_WAIT_MS} or replace it with an error. */
async function releaseAfterAbandonment(
  services: ChannelAServices,
  input: {
    release: () => Promise<void>;
    dropHandle: () => Promise<void>;
    attributes: Record<string, string | null>;
  },
): Promise<void> {
  const released = input
    .release()
    .catch(() => {
      try {
        services.observability?.warn(
          "sandbox direct operation holder release failed; leaving its holder to expire",
          input.attributes,
        );
      } catch {
        // Logs never change the answer.
      }
    })
    .then(async () => await input.dropHandle().catch(() => undefined));
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    released,
    new Promise<void>((resolve) => {
      waitTimer = setTimeout(resolve, ABANDONED_RELEASE_WAIT_MS);
      (waitTimer as { unref?: () => void }).unref?.();
    }),
  ]);
  clearTimeout(waitTimer);
}

function releaseAfterAdmittedWorkSettles(
  services: ChannelAServices,
  input: {
    unsettled: Promise<void>;
    capMs: number;
    stopHeartbeat: () => void;
    release: () => Promise<void>;
    dropHandle: () => Promise<void>;
    attributes: Record<string, string | null>;
  },
): void {
  let capTimer: ReturnType<typeof setTimeout> | undefined;
  const capped = new Promise<"capped">((resolve) => {
    capTimer = setTimeout(() => resolve("capped"), input.capMs);
    (capTimer as { unref?: () => void }).unref?.();
  });
  void Promise.race([input.unsettled.then(() => "settled" as const), capped])
    .then(async (outcome) => {
      clearTimeout(capTimer);
      input.stopHeartbeat();
      if (outcome === "settled") {
        await input.release().catch(() => undefined);
      } else {
        try {
          services.observability?.warn(
            "sandbox direct operation work did not settle; leaving its holder to expire",
            input.attributes,
          );
        } catch {
          // Logs never change the release.
        }
      }
      await input.dropHandle().catch(() => undefined);
    })
    .catch(() => undefined);
}

/** The request's own cancellation combined with its budget's abandonment. */
function operationSignalFor(
  waitSignal: AbortSignal | undefined,
  budget: DirectSandboxOperationBudget,
): AbortSignal {
  return waitSignal ? AbortSignal.any([waitSignal, budget.signal]) : budget.signal;
}

/** Browser and Computer operations that go through the read seam but act on
 * the page or screen, or mint a viewer grant (attach): a stopped one may have
 * acted, so it is not safe to repeat automatically. */
const ACTING_READ_OPERATIONS: ReadonlySet<string> = new Set<ChannelAOperation>([
  "browser.action",
  "browser.control",
  "browser.attach",
  "computer.action",
  "computer.control",
  "computer.attach",
]);

/** For a browser control client reached through an API-direct request: keep
 * the request's deadline above a long controller request (a browser state
 * transfer), with the same margin as file transfers. */
export function directOperationDeadlineExtender(
  extendDeadline: (minimumRemainingMs: number) => void,
): (timeoutMs: number) => void {
  return (timeoutMs) => extendDeadline(timeoutMs + WORKSPACE_TRANSFER_DEADLINE_MARGIN_MS);
}

/** The HTTP answer for an operation its budget stopped. A read started nothing
 * and can simply be tried again; a mutation may have run, so its caller must
 * check the result before repeating it. */
function directOperationAbandonedHttpError(
  error: SandboxDirectOperationAbandonedError,
  startsNothing: boolean,
): ApiHttpError {
  const readOnly = startsNothing;
  const stopped =
    error.reason === "deadline"
      ? `The sandbox operation reached its ${formatDirectOperationLimit(error.deadlineMs)} limit and was stopped.`
      : "The sandbox stopped responding, so the operation was stopped.";
  return new ApiHttpError(503, {
    code: "upstream_unavailable",
    message: readOnly
      ? `${stopped} Try again shortly.`
      : `${stopped} It may have made changes or left a command running; check before you repeat it.`,
    retryable: readOnly,
    ...(readOnly ? {} : { outcomeUnknown: true }),
    details: {
      code: "sandbox_direct_operation_abandoned",
      reason: error.reason,
    },
  });
}

function formatDirectOperationLimit(milliseconds: number): string {
  if (milliseconds < 120_000) {
    const seconds = Math.max(1, Math.ceil(milliseconds / 1_000));
    return `${seconds}-second`;
  }
  return `${Math.ceil(milliseconds / 60_000)}-minute`;
}

/** How often a request that joined a box still starting reads its lease while
 * most starts finish; after that quick window it reads every
 * {@link WARMING_POLL_MAX_INTERVAL_MS}. */
export const WARMING_POLL_INTERVAL_MS = 250;
export const WARMING_POLL_MAX_INTERVAL_MS = 1_000;

async function withChannelAOperation<T>(
  services: ChannelAServices,
  ctx: ChannelAContext,
  readOnly: boolean,
  fn: (handle: ChannelAHandle) => Promise<T>,
): Promise<T> {
  const { db, settings, bus } = services;
  const onSandboxOperation = services.observability
    ? sandboxOperationMetricObserver(services.observability)
    : undefined;
  const onSandboxCaptureWait = services.observability
    ? sandboxCaptureWaitMetricObserver(services.observability)
    : undefined;
  const { accountId, workspaceId, session } = ctx;
  // A session stored on a removed backend (OpenSandbox) is served on this
  // deployment's backend, where its saved /workspace is restored.
  const currentSession = withCurrentSandboxBackend(settings, session);
  if (currentSession !== session) {
    return await withChannelAOperation(services, { ...ctx, session: currentSession }, readOnly, fn);
  }

  const sandboxGroupId = session.sandboxGroupId;
  const requestId = crypto.randomUUID();
  const holderId = `direct:${requestId}`;
  const operationStartedAt = performance.now();
  const operation = ctx.operation ?? (readOnly ? "read" : "mutation");
  // A read that cannot act: if it is stopped, it simply can be tried again.
  const startsNothing = readOnly && !ACTING_READ_OPERATIONS.has(operation);
  const leaseTtlMs = settings.sandboxLeaseTtlMs;
  let machineAuthorityResult: Promise<ChannelAMachineAuthority> | undefined;
  const machineAuthority = (): Promise<ChannelAMachineAuthority> =>
    (machineAuthorityResult ??= channelAMachineAuthority(db, ctx));

  // The STABLE run-environment used by both a cloud home and a machine home.
  // Its Codemode pointer is replaced below by one naming no bearer. Constants
  // only: user secrets are resolved per command (W1), never seeded here.
  // `none` describes only the durable home. A session without a home sandbox
  // that attached a Connected Machine runs its turns there (the worker gives
  // such a turn the effective selfhosted backend), so its direct operations,
  // such as opening a computer or browser on that machine, follow the same
  // active pointer.
  const machineOnlyHome = session.sandboxBackend === "none";
  if (machineOnlyHome && !(await readActiveSandbox(db, workspaceId, session.id))?.activeSandboxId) {
    throw new HTTPException(409, { message: "sandbox not available" });
  }
  const effectiveBackend = machineOnlyHome ? "selfhosted" : session.sandboxBackend;
  const settingsForSession =
    effectiveBackend !== settings.sandboxBackend
      ? { ...settings, sandboxBackend: effectiveBackend }
      : settings;
  const environment = stableSandboxEnvironmentForRun(settingsForSession, { workspaceId });
  if (hasGitCredentialRepositorySelection(session.resources)) {
    applyGitAuthPointerEnvironment(environment);
  }

  const machineControllerFailures = new WeakSet<Error>();
  const runEstablished = async (
    budget: DirectSandboxOperationBudget,
    routed: EstablishedSandboxSession,
    lease: LeaseSnapshot | null,
    homeSession: ChannelASession,
    pinnedMachine: ChannelAHandle["pinnedMachine"] = null,
  ): Promise<T> => {
    const emit = async (events: { type: string; payload: unknown }[]): Promise<void> => {
      await appendAndPublishEvents(
        db,
        bus,
        workspaceId,
        session.id,
        events.map((e) => ({ type: e.type as never, payload: e.payload })),
      );
    };
    const routingSession = routed.session as RoutingSandboxSession;
    const credentialSession = withRunCredentialsSession(routingSession as object, session.id);
    // A person's file, Git and terminal operations are no agent attempt: their
    // commands carry no Codemode bearer, exactly like the box's terminal
    // server. Agent bearers belong to the attempt that started a command.
    const tokenScopedSession = environment.OPENGENI_CODEMODE_TOKEN_FILE
      ? withCodemodeTokenSession(credentialSession, NO_CODEMODE_TOKEN_FILE)
      : credentialSession;
    const fileSystemAuthority = await routingSession.fileSystemAuthority();
    // On a managed box several chats can share, this chat's commands use its
    // own Git credential directory (pass, broker routes and gh selection).
    const scopedSession =
      fileSystemAuthority.backendKind === "selfhosted"
        ? tokenScopedSession
        : withGitSessionSession(tokenScopedSession, gitSessionKey(session.id));
    const fileSystemEpoch =
      fileSystemAuthority.backendKind === "selfhosted"
        ? fileSystemAuthority.activeEpoch
        : (lease?.leaseEpoch ?? fileSystemAuthority.activeEpoch);
    const service = new SandboxChannelAService({
      session: scopedSession as ChannelASession,
      workspaceRoot: fileSystemAuthority.root,
      leaseEpoch: fileSystemEpoch,
      ...(fileSystemAuthority.backendKind === "selfhosted"
        ? { providerPathMode: "workspace-relative" as const, fileReadScope: "machine" as const }
        : {}),
      emit,
      abandonSignal: budget.signal,
      extendDeadline: budget.extendDeadline,
    });
    const result = await fn({
      service,
      lease,
      homeSession,
      routingSession,
      machineAuthority,
      pinnedMachine,
      requestId,
      extendDeadline: budget.extendDeadline,
      trackControllerRequest: budget.trackControllerRequest,
      trackMachineControllerRequest: machineControllerTracker(
        budget.trackControllerRequest,
        machineControllerFailures,
      ),
    });
    // The direct request has accepted the result in memory. Finalize every
    // Connected Machine backend the routing proxy reached so a mid-request
    // route transition cannot leave completed output retained until TTL.
    await routingSession.finalizeOpStreamOps().catch(() => undefined);
    return result;
  };

  // A machine-targeted top-level session has an honest selfhosted HOME label.
  // It has no cloud provider box and therefore must not acquire or establish a
  // phantom home lease before following its active machine pointer.
  if (effectiveBackend === "selfhosted") {
    let established: EstablishedSandboxSession | undefined;
    let budget: DirectSandboxOperationBudget | undefined;
    let delegatedToGroup = false;
    try {
      ctx.waitSignal?.throwIfAborted();
      const pointer = await readActiveSandbox(db, workspaceId, session.id);
      if (!pointer?.activeSandboxId || (ctx.managedHome === true && !machineOnlyHome)) {
        if (machineOnlyHome) {
          throw new HTTPException(409, { message: "sandbox not available" });
        }
        // A machine-home session with no selected machine uses the deployment's
        // managed group box, exactly like the worker turn path. A request for a
        // controller placed on that box goes there even while a machine is
        // selected. Keep the durable home label honest; only this request's
        // effective backend changes.
        const groupBackend = managedSessionGroupBackend(
          settings.sandboxBackend,
          session.sandboxBackend,
        );
        if (groupBackend) {
          delegatedToGroup = true;
          return await withChannelAOperation(
            services,
            {
              ...ctx,
              session: {
                ...session,
                sandboxBackend: groupBackend,
                sandboxOs: managedSessionGroupOs(session.sandboxBackend, session.sandboxOs),
              },
            },
            readOnly,
            fn,
          );
        }
        throw new HTTPException(409, {
          message: "machine-home session has no active Connected Machine or managed sandbox",
        });
      }
      const activeSandboxId = pointer.activeSandboxId;
      const machineBudget = (budget = directOperationBudget(services, {
        workspaceId,
        sessionId: session.id,
        sandboxGroupId,
        backend: session.sandboxBackend,
        operation,
        holderId,
      }));
      // Waits that are not provider calls stop with the request too.
      const machineOperationSignal = operationSignalFor(ctx.waitSignal, machineBudget);
      return await machineBudget.run(async () => {
        const requestMachineAuthority = await machineAuthority();
        const sandbox = await getChannelAMachineSandbox(
          db,
          { accountId: ctx.accountId, workspaceId, sessionId: session.id },
          requestMachineAuthority,
          activeSandboxId,
        );
        if (sandbox?.kind !== "selfhosted" || !sandbox.enrollmentId) {
          throw new HTTPException(409, {
            message: "machine-home session points to an unavailable Connected Machine",
          });
        }
        const originWorkspaceId = sandbox.workspaceId;
        const enrollment = await resolveChannelAMachineConnection(
          db,
          {
            accountId,
            workspaceId,
            sessionId: session.id,
            machineWorkspaceId: originWorkspaceId,
            enrollmentId: sandbox.enrollmentId,
          },
          requestMachineAuthority,
        );
        if (!enrollment?.connectionInstanceId) {
          // An agent whose request reaches this machine through another chat's
          // route is refused there, not offline.
          const enrollmentId = sandbox.enrollmentId;
          const refusal = await otherChatRouteRefusal({
            callerSessionId: ctx.grant?.metadata?.["sessionId"],
            routeSessionId: session.id,
            agentAttempt: requestMachineAuthority.personalMachineAttempt !== null,
            machineSandboxId: activeSandboxId,
            machineConnected: async () =>
              Boolean(
                (await getLiveEnrollmentConnection(db, originWorkspaceId, enrollmentId))
                  ?.connectionInstanceId,
              ),
          });
          if (refusal) throw refusal;
          // Preserve causal machine liveness through Channel-A. Generic callers
          // retain the established 409 mapping below; Browser/Computer callers can
          // project the same bounded `agent_offline` contract as control RPC.
          throw agentErrorToControlError(
            offlineAgentError("Connected Machine has no live runner connection", true),
          );
        }
        if (!enrollment.workspaceRoot) {
          throw new HTTPException(409, {
            message:
              "Connected Machine has not reported an absolute workspace root; reconnect it with a current agent",
          });
        }
        const built = await buildSelfhostedBackendSession({
          workspaceId: originWorkspaceId,
          agentId: sandbox.enrollmentId,
          connectionInstanceId: enrollment.connectionInstanceId,
          workspaceRoot: resolveConnectedMachineWorkspaceRoot(
            enrollment.workspaceRoot,
            pointer.workingDir,
          ),
          relay: relayConfigFromSettings(settings),
          controlRpcFactory: () => new NatsControlRpc(async () => bus.getRequestConnection()),
          epoch: pointer.activeEpoch,
          environment,
          timeoutMs: settings.sandboxSelfhostedControlTimeoutMs,
          execTimeoutMs: settings.sandboxSelfhostedExecTimeoutMs,
          operationResourcePolicy: enrollment.operationPolicy,
          operationResourcePolicySupported:
            enrollment.agentCapabilities.operationResourcePolicy === true,
          operationCpuQuotaSupported: enrollment.agentCapabilities.operationCpuQuota === true,
          transactionalFsWriteSupported: enrollment.agentCapabilities.transactionalFsWrite === true,
          transactionalFsWriteMachineSupported:
            enrollment.agentCapabilities.transactionalFsWriteMachine === true,
          browserControlHttpSupported: enrollment.agentCapabilities.browserControlHttp === true,
          runAsSupported: enrollment.agentCapabilities.runAs === true,
          abandonCommand: directRequestAbandonCommand(db, {
            accountId,
            workspaceId,
            sessionId: session.id,
          }),
          ...(enrollment?.opStream === true && bus.getOpStreamConnection
            ? {
                opStream: {
                  transport: new NatsOpStreamTransport(
                    async () => bus.getOpStreamConnection?.() ?? null,
                  ),
                  ...(enrollment.agentCapabilities.opRelease === true
                    ? { outputReleaseSupported: true }
                    : {}),
                  connectionGeneration: String(enrollment.connectionGeneration),
                },
              }
            : {}),
        });
        established = {
          client: built.client,
          session: built.session,
          sessionState: { agentId: sandbox.enrollmentId },
          instanceId: sandbox.enrollmentId,
          backendId: "selfhosted",
        };
        const routed = wrapChannelABoxWithRouting(
          {
            db,
            settings,
            bus,
            ...(onSandboxOperation ? { onSandboxOperation } : {}),
            ...(onSandboxCaptureWait ? { onSandboxCaptureWait } : {}),
            waitSignal: machineOperationSignal,
            admitProviderCall: machineBudget.admitProviderCall,
            trackWorkspaceMutation: machineBudget.trackWorkspaceMutation,
            wakeSessionWorkflow: services.wakeSessionWorkflow,
          },
          {
            accountId,
            workspaceId,
            sessionId: session.id,
            resourceSubjectId: ctx.subjectId,
            machineAuthority,
            pinnedSelfhosted: {
              sandboxId: sandbox.id,
              epoch: pointer.activeEpoch,
            },
            directRequest: { requestId, holderId },
          },
          established,
        );
        return await runEstablished(
          machineBudget,
          routed,
          null,
          established.session as ChannelASession,
          {
            sandboxId: sandbox.id,
            sandboxWorkspaceId: originWorkspaceId,
            enrollment,
          },
        );
      });
    } catch (error) {
      // The managed group's own operation already recorded its failure.
      if (!delegatedToGroup) {
        observeChannelAOperationFailure(services, {
          workspaceId,
          sandboxGroupId,
          backend: effectiveBackend,
          operation,
          durationMs: performance.now() - operationStartedAt,
          error,
          waitSignal: ctx.waitSignal,
        });
      }
      throw error instanceof SandboxDirectOperationAbandonedError
        ? directOperationAbandonedHttpError(error, startsNothing)
        : mapChannelAError(error, ctx.waitSignal);
    } finally {
      budget?.dispose();
      await dropEstablishedHandle(established);
    }
  }

  // One session has one logical runtime across turns and every API-direct
  // surface. Without this, Terminal/Files/Browser/Computer/viewers could rearm

  // deployment image for the same durable sandbox group.
  const sandboxRuntime = await resolveSessionSandboxRuntime(
    db,
    settings,
    session,
    ctx.grant ? { grant: ctx.grant } : { subjectId: ctx.subjectId },
  );

  const release = async (): Promise<void> => {
    await releaseLeaseHolder(db, {
      accountId,
      workspaceId,
      sandboxGroupId,
      kind: "direct",
      holderId,
      idleGraceMs: settings.sandboxIdleGraceMs,
    });
  };

  // Acquire exact request authority; the cold->warming CAS spawns the box when
  // cold. This wait is request-abort aware and must pass through the same typed
  // cancellation/diagnostic seam as provider execution below.
  let acquired: Awaited<ReturnType<typeof acquireLease>>;
  let acquisitionMayHaveCommitted = false;
  try {
    ctx.waitSignal?.throwIfAborted();
    acquisitionMayHaveCommitted = true;
    acquired = await acquireLease(db, {
      accountId,
      workspaceId,
      sandboxGroupId,
      kind: "direct",
      holderId,
      subjectId: session.id,
      backend: session.sandboxBackend,
      warmBilling: {
        mode: settings.sandboxWarmBillingMode,
        rateMicrosPerSecond: sandboxWarmRateMicrosPerSecond(settings, session.sandboxBackend),
      },
      os: session.sandboxOs,
      image: sandboxRuntime.image,
      imagePolicy: "new_creates_only",
      ...(ctx.retainedInstanceId ? { retainedInstanceId: ctx.retainedInstanceId } : {}),
      rigVersionId: session.rigVersionId,
      leaseTtlMs,
      warmingLeaseTtlMs: settings.sandboxWarmingTimeoutMs,
      captureWaitMs: sandboxLifecycleTransitionWaitMs(settings),
      // A direct operation that would start a new box counts against the
      // organization's running-box limit (429 at the limit).
      computePolicy: sandboxComputePolicy(settings),
      // The person behind the operation (an agent attempt's initiating
      // human): their other organizations count toward the per-person bounds.
      actingSubjectId: sandboxActingPerson((await machineAuthority()).subjectId),
      onComputeStandingFallback: sandboxComputeStandingFallbackObserver(services.observability),
      ...(ctx.waitSignal ? { waitSignal: ctx.waitSignal } : {}),
      // A new box is large only where offered and below the organization's
      // large-box cap, decided under the organization lock.
      ...largeSandboxRequest(settings, session),
    });
    // Close the commit/abort race before any provider handle is established.
    // The catch below drops an exact holder committed just before disconnect.
    ctx.waitSignal?.throwIfAborted();

    if (acquired.role === "blocked") {
      throw new HTTPException(409, {
        message: `sandbox recovery ${acquired.lease.recovery.restore.status} at epoch ${acquired.lease.leaseEpoch}`,
      });
    }
    if (acquired.role === "fenced") {
      throw new HTTPException(409, {
        message:
          acquired.reason === "superseded"
            ? `sandbox lease superseded (epoch ${acquired.lease.leaseEpoch}); retry`
            : `sandbox lifecycle transition in progress (${acquired.reason}, epoch ${acquired.lease.leaseEpoch}, backend ${acquired.lease.backend}, instance ${acquired.lease.instanceId ?? "none"}); retry`,
      });
    }
  } catch (error) {
    let mappedError: unknown = error;
    if (error instanceof SandboxImageConflictError) {
      // A durable Browser/Computer holder can outlive its provider container.
      // Runtime drift is checked before a new direct holder is admitted, so a
      // dead old container would otherwise strand the lease behind a permanent
      // conflict. Probe the exact old identity without replacement; only an
      // authoritative provider-missing result may retire it and unblock the
      // next request's cold successor election.
      const live = await readLease(db, workspaceId, sandboxGroupId).catch(() => null);
      if (live?.liveness === "warm" && live.instanceId !== null && live.resumeState !== null) {
        let probe: EstablishedSandboxSession | undefined;
        try {
          probe = await establishSandboxSessionFromEnvelope(
            sandboxRuntime.settings,
            live.resumeState,
            {
              sessionId: session.id,
              recovery: "resume-only",
              backendOverride: session.sandboxBackend,
              environment,
            },
          );
        } catch (probeError) {
          if (isProviderSandboxNotFoundError(session.sandboxBackend, probeError)) {
            const marked = await markWarmLeaseInstanceLost(db, {
              accountId,
              workspaceId,
              sandboxGroupId,
              expectedEpoch: live.leaseEpoch,
              expectedInstanceId: live.instanceId,
            }).catch(() => null);
            if (marked?.status === "marked") {
              await appendAndPublishEvents(db, bus, workspaceId, session.id, [
                {
                  type: "sandbox.box.lost",
                  payload: { sandboxId: live.instanceId },
                },
              ]).catch(() => undefined);
              await signalBackgroundCommandWakes(
                marked.backgroundCommandWakes,
                backgroundCommandWakeSender(services.wakeSessionWorkflow),
              );
              mappedError = new ApiHttpError(409, {
                code: "conflict",
                message: "sandbox instance was lost; retry to restore it",
                retryable: true,
              });
            }
          }
        } finally {
          await dropEstablishedHandle(probe);
        }
      }
    }
    // Release is idempotent. If acquisition committed before the request was
    // cancelled, this removes that exact direct holder; a transient DB failure
    // must not overwrite the original structural error (holder TTL is the final
    // cleanup fence).
    if (acquisitionMayHaveCommitted) await release().catch(() => undefined);
    observeChannelAOperationFailure(services, {
      workspaceId,
      sandboxGroupId,
      backend: session.sandboxBackend,
      operation,
      durationMs: performance.now() - operationStartedAt,
      error: mappedError,
      waitSignal: ctx.waitSignal,
    });
    throw mapChannelAError(mappedError, ctx.waitSignal);
  }

  // Keep the exact direct-request owner visible for the full operation. A
  // yielded command is also tracked by a non-TTL process holder, but the
  // retained-process reconciler must not poll that provider session while this
  // request is still its active owner. Stale direct holders remain crash-
  // recoverable through the ordinary holder TTL reaper.
  // A request that holds its sandbox for minutes keeps the chat from being
  // deleted, so say which operation it is while it lasts.
  let nextSlowReportMs = DIRECT_OPERATION_SLOW_REPORT_MS;
  const directHolderHeartbeat = setInterval(() => {
    void touchLeaseHolder(db, {
      accountId,
      workspaceId,
      sandboxGroupId,
      kind: "direct",
      holderId,
    }).catch(() => undefined);
    const elapsedMs = performance.now() - operationStartedAt;
    if (elapsedMs >= nextSlowReportMs) {
      nextSlowReportMs = elapsedMs + DIRECT_OPERATION_SLOW_REPORT_MS;
      services.observability?.warn("sandbox direct operation still running", {
        workspaceId,
        sessionId: session.id,
        sandboxGroupId,
        backend: session.sandboxBackend,
        operation,
        holderId,
        elapsedMs: Math.round(elapsedMs),
      });
    }
  }, 10_000);
  directHolderHeartbeat.unref?.();
  // From here on the request holds the sandbox, so it must end: after repeated
  // provider failures or at the hard deadline it stops, and `finally` below
  // releases its holder so durable reconciliation can take over its processes.
  // The deadline starts with the provider work; joining a box that is still
  // starting has its own warming limit, which the provisional deadline adds.
  const budget = directOperationBudget(
    services,
    {
      workspaceId,
      sessionId: session.id,
      sandboxGroupId,
      backend: session.sandboxBackend,
      operation,
      holderId,
    },
    settings.sandboxWarmingTimeoutMs,
  );
  // Waits that are not provider calls (a box still starting, a capture gate,
  // the Modal read lock, a handle refresh) stop with the request too. Request
  // cancellation keeps its own 499 mapping through `ctx.waitSignal`.
  const operationSignal = operationSignalFor(ctx.waitSignal, budget);

  let established: EstablishedSandboxSession | undefined;
  let leaseSnapshot: LeaseSnapshot = acquired.lease;
  let establishedCacheKey: string | null = null;
  let establishedCacheKind: EstablishedHandleCacheKind = "none";
  const requestedCacheKind: Exclude<EstablishedHandleCacheKind, "none"> = readOnly
    ? "read"
    : "process";

  const establishAttachedLiveHandle = async (
    live: LeaseSnapshot,
    cacheKind: EstablishedHandleCacheKind,
  ): Promise<{ established: EstablishedSandboxSession; cacheKey: string }> => {
    const cacheKey = establishedHandleCacheKey(workspaceId, session.id, live);
    const establish = () =>
      establishSandboxSessionFromEnvelope(sandboxRuntime.settings, live.resumeState, {
        sessionId: session.id,
        recovery: "resume-only",
        backendOverride: session.sandboxBackend,
        environment,
      });
    try {
      const attached =
        cacheKind === "read"
          ? await establishCachedChannelAHandle(workspaceId, session.id, live, establish)
          : cacheKind === "process"
            ? await establishCachedChannelAProcessHandle(workspaceId, session.id, live, establish)
            : await establish();
      return { established: attached, cacheKey };
    } catch (error) {
      if (!isProviderSandboxNotFoundError(session.sandboxBackend, error)) throw error;
      // The exact provider instance is definitively gone, so neither a read nor
      // a process wrapper for that lease identity may survive locally.
      evictAllEstablishedHandles(cacheKey);
      const marked = await markWarmLeaseInstanceLost(db, {
        accountId,
        workspaceId,
        sandboxGroupId,
        expectedEpoch: live.leaseEpoch,
        expectedInstanceId: live.instanceId!,
      });
      if (marked.status === "marked") {
        await appendAndPublishEvents(db, bus, workspaceId, session.id, [
          {
            type: "sandbox.box.lost",
            payload: { sandboxId: live.instanceId },
          },
        ]).finally(() =>
          signalBackgroundCommandWakes(
            marked.backgroundCommandWakes,
            backgroundCommandWakeSender(services.wakeSessionWorkflow),
          ),
        );
      }
      throw new ApiHttpError(409, {
        code: "conflict",
        message: `sandbox instance was lost; retry to restore it`,
        retryable: true,
      });
    }
  };

  try {
    return await budget.run(async () => {
      const envelope = await getSandboxSessionEnvelope(db, workspaceId, session.id);
      if (acquired.role === "spawner") {
        // We won the cold->warming CAS: establish the box from the envelope, then
        // commit warm. The established handle IS our live handle for the op.
        const expectedEpoch = acquired.lease.leaseEpoch;
        let spawnStarted = false;
        // Prefer the COLD lease's preserved resume_state when it carries a persisted
        // /workspace snapshot (confirmDrainCold keeps a minimal archive-only envelope
        // across draining->cold for exactly this re-warm). establishSandboxSessionFromEnvelope
        // cold-creates a fresh box and replays the archive via hydrateWorkspace, so
        // /workspace survives the box churn (sandbox-file-persistence). No archive ->
        // the bare session envelope (a never-warmed cold start). The order matters:
        // resume_state is the lease's authoritative box descriptor; the session
        // `_sandbox` envelope is only the per-session fallback.
        try {
          const providerSettings = await providerSettingsForSessionSandboxRuntime(
            sandboxRuntime,
            session.sandboxBackend,
          );
          // A request stopped while it looked these up never starts the box
          // (it may already have answered and released its holder); one that
          // started it keeps its holder until the start settles.
          const result = await budget.trackEstablishment(async () => {
            spawnStarted = true;
            return await establishApiSandboxSpawner({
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
              dataPlaneUrl: acquired.lease.dataPlaneUrl,
              ...(services.objectStorage !== undefined
                ? { objectStorage: services.objectStorage }
                : {}),
            });
          });
          established = result.established;
          leaseSnapshot = result.lease;
          establishedCacheKey = establishedHandleCacheKey(workspaceId, session.id, leaseSnapshot);
          establishedCacheKind = requestedCacheKind;
          rememberEstablishedHandle(establishedCacheKey, established, establishedCacheKind);
        } catch (error) {
          if (error instanceof SandboxDirectOperationAbandonedError && !spawnStarted) {
            // Nothing was started: hand the starting lease straight back.
            await failWarmingToCold(db, {
              accountId,
              workspaceId,
              sandboxGroupId,
              expectedEpoch,
            }).catch(() => undefined);
            throw error;
          }
          throw new HTTPException(409, {
            message: `sandbox not available (${error instanceof Error ? error.message : "spawn failed"})`,
          });
        }
      } else {
        // ATTACHED / REARMED: read the lease to get the authoritative
        // resume_state, then resume by id for this op. A request can join a box
        // another holder is still starting, as a fresh chat's first Browser or
        // Computer open does while its first turn brings the sandbox up: it
        // waits for that start, as a turn joining it does.
        let live = await readLease(db, workspaceId, sandboxGroupId);
        let expectedEpoch = acquired.lease.leaseEpoch;
        if (live?.liveness === "warming" && live.leaseEpoch === expectedEpoch) {
          live = await waitWhileLeaseWarming(db, workspaceId, sandboxGroupId, {
            timeoutMs: settings.sandboxWarmingTimeoutMs,
            pollMs: WARMING_POLL_INTERVAL_MS,
            maxPollMs: WARMING_POLL_MAX_INTERVAL_MS,
            signal: operationSignal,
          });
          // The spawner's commit to warm raises the epoch by one: that box is
          // the one this request joined.
          expectedEpoch += 1;
        }
        if (
          !live ||
          live.liveness !== "warm" ||
          live.leaseEpoch !== expectedEpoch ||
          live.instanceId === null
        ) {
          throw new HTTPException(409, {
            message: `sandbox lease is not attachable; retry`,
          });
        }
        leaseSnapshot = live;
        const attachedLease = live;
        const attached = await budget.trackEstablishment(
          async () => await establishAttachedLiveHandle(attachedLease, requestedCacheKind),
        );
        established = attached.established;
        establishedCacheKey = attached.cacheKey;
        establishedCacheKind = requestedCacheKind;
      }

      budget.startDeadline();
      const runProviderOperation = async (): Promise<T> => {
        // Route every call through the same proxy, even when hot-swap is disabled:
        // routing may be dormant, but its direct mutation admission is mandatory for
        // every persistable provider write.
        const routed = wrapChannelABoxWithRouting(
          {
            db,
            settings,
            bus,
            ...(onSandboxOperation ? { onSandboxOperation } : {}),
            ...(onSandboxCaptureWait ? { onSandboxCaptureWait } : {}),
            waitSignal: operationSignal,
            admitProviderCall: budget.admitProviderCall,
            trackWorkspaceMutation: budget.trackWorkspaceMutation,
            wakeSessionWorkflow: services.wakeSessionWorkflow,
          },
          {
            accountId,
            workspaceId,
            sessionId: session.id,
            resourceSubjectId: ctx.subjectId,
            machineAuthority,
            homeLease: {
              sandboxGroupId,
              leaseEpoch: leaseSnapshot.leaseEpoch,
              instanceId: leaseSnapshot.instanceId!,
              backend: session.sandboxBackend,
            },
            directRequest: { requestId, holderId },
          },
          established!,
        );
        const run = async () =>
          await runEstablished(
            budget,
            routed,
            leaseSnapshot,
            established!.session as ChannelASession,
          );
        return readOnly && session.sandboxBackend === "modal"
          ? await withSandboxProviderReadLock(
              db,
              {
                workspaceId,
                sandboxGroupId,
                leaseEpoch: leaseSnapshot.leaseEpoch,
                instanceId: leaseSnapshot.instanceId!,
              },
              operationSignal,
              run,
            )
          : await run();
      };

      // A failed attempt leaves the advisory-lock transaction before refresh;
      // the retry acquires a new transaction/lock against the same fenced lease.
      return readOnly
        ? await runChannelAReadWithFreshHandleRetry(
            runProviderOperation,
            async (attempt) => {
              const refreshStartedAt = performance.now();
              const observeRefresh = (outcome: "ok" | "failed"): void => {
                if (!services.observability) return;
                const attributes = {
                  sandboxLeaseKey: sandboxLeaseTelemetryKey(workspaceId, sandboxGroupId),
                  backend: session.sandboxBackend,
                  reason: "provider_handle_unavailable",
                  outcome,
                  attempt,
                  durationMs: Math.max(0, Math.round(performance.now() - refreshStartedAt)),
                };
                try {
                  services.observability.incrementCounter({
                    name: "opengeni_channel_a_handle_refresh_total",
                    help: "Channel-A provider handles rebuilt after a typed temporary-unavailable read.",
                    labels: { backend: session.sandboxBackend, outcome },
                  });
                } catch {
                  // Metrics can never alter lease or provider authority.
                }
                try {
                  if (outcome === "ok") {
                    services.observability.info(
                      "Channel-A provider handle refresh completed",
                      attributes,
                    );
                  } else {
                    services.observability.warn(
                      "Channel-A provider handle refresh failed",
                      attributes,
                    );
                  }
                } catch {
                  // Logs can never alter lease or provider authority.
                }
              };
              try {
                // Never build or cache a new provider handle for a request
                // that has already answered.
                operationSignal.throwIfAborted();
                if (establishedCacheKey) {
                  evictEstablishedHandle(establishedCacheKey, establishedCacheKind);
                }
                await dropEstablishedHandle(established);
                // This request still owns its direct holder, so the exact live identity
                // should be stable. Revalidate it before rebuilding the provider handle.
                const live = await readLease(db, workspaceId, sandboxGroupId);
                operationSignal.throwIfAborted();
                if (
                  !live ||
                  live.liveness !== "warm" ||
                  live.leaseEpoch !== leaseSnapshot.leaseEpoch ||
                  live.instanceId !== leaseSnapshot.instanceId
                ) {
                  throw new HTTPException(409, {
                    message: `sandbox lease changed while refreshing its provider handle; retry`,
                  });
                }
                // Tracked like the initial attach: refused once the request
                // stopped, and its holder stays while a resume still runs.
                const refreshed = await budget.trackEstablishment(
                  async () => await establishAttachedLiveHandle(live, "none"),
                );
                if (operationSignal.aborted) {
                  // The request answered while the handle was being rebuilt:
                  // never publish it.
                  await dropEstablishedHandle(refreshed.established);
                  operationSignal.throwIfAborted();
                }
                established = refreshed.established;
                establishedCacheKey = refreshed.cacheKey;
                establishedCacheKind = "read";
                leaseSnapshot = live;
                rememberEstablishedHandle(refreshed.cacheKey, refreshed.established, "read");
                observeRefresh("ok");
              } catch (error) {
                observeRefresh("failed");
                throw error;
              }
            },
            {
              maxFreshHandleRetries: session.sandboxBackend === "modal" ? 2 : 1,
              allowOperationReplay: ctx.allowOperationReplay,
              waitSignal: operationSignal,
              ...(ctx.retryControllerTransport
                ? { retryableError: isRetryableControllerTransport }
                : {}),
            },
          )
        : await runProviderOperation();
    });
  } catch (error) {
    // A read wrapper carries no yielded process state and is safe to discard.
    // A mutation/terminal wrapper may own the SDK's only local process object;
    // retain it after an ambiguous transport failure so a later control call
    // can use the in-place provider transport recovery without losing the PTY.
    if (establishedCacheKey && shouldEvictChannelAHandleAfterError(error, establishedCacheKind)) {
      evictEstablishedHandle(establishedCacheKey, establishedCacheKind);
    }
    observeChannelAOperationFailure(services, {
      workspaceId,
      sandboxGroupId,
      backend: session.sandboxBackend,
      machineControllerFailures,
      operation,
      durationMs: performance.now() - operationStartedAt,
      error,
      waitSignal: ctx.waitSignal,
    });
    throw error instanceof SandboxDirectOperationAbandonedError
      ? directOperationAbandonedHttpError(error, startsNothing)
      : mapChannelAError(error, ctx.waitSignal);
  } finally {
    budget.dispose();
    const unsettled = budget.unsettledOperation;
    if (unsettled) {
      // The request answers now, but a provider call it admitted may still be
      // running: keep the holder until that settles.
      releaseAfterAdmittedWorkSettles(services, {
        unsettled,
        // As long again as the operation's own limit, at most the fixed cap.
        capMs: Math.min(
          DIRECT_OPERATION_ABANDONED_SETTLE_CAP_MS,
          budget.abandoned?.deadlineMs ?? DIRECT_OPERATION_ABANDONED_SETTLE_CAP_MS,
        ),
        stopHeartbeat: () => clearInterval(directHolderHeartbeat),
        release,
        dropHandle: async () => await dropEstablishedHandle(established),
        attributes: {
          workspaceId,
          sessionId: session.id,
          sandboxGroupId,
          backend: session.sandboxBackend,
          operation,
          holderId,
        },
      });
    } else if (budget.abandoned) {
      // A stopped request answers on time: its release (which waits for the
      // lease row) is bounded, and a failed one is left to the holder TTL.
      clearInterval(directHolderHeartbeat);
      await releaseAfterAbandonment(services, {
        release,
        dropHandle: async () => await dropEstablishedHandle(established),
        attributes: {
          workspaceId,
          sessionId: session.id,
          sandboxGroupId,
          backend: session.sandboxBackend,
          operation,
          holderId,
        },
      });
    } else {
      clearInterval(directHolderHeartbeat);
      await release();
      await dropEstablishedHandle(established);
    }
  }
}

/** Map the service's typed errors to HTTP status (the §5.3 matrix). Re-throws an
 *  already-HTTPException unchanged. */
export function mapChannelAError(error: unknown, waitSignal?: AbortSignal): unknown {
  if (error instanceof HTTPException) return error;
  if (error instanceof SandboxPaidComputeAdmissionError)
    return new HTTPException(402, { message: error.message, cause: error });
  if (error instanceof SandboxOrganizationBoxLimitError) return sandboxComputeRefusal(error);
  if (isChannelARequestCancellation(error, waitSignal))
    return new HTTPException(499 as never, {
      message: "request cancelled",
      cause: error,
    });
  if (
    error instanceof SandboxResumeIdentityMismatchError ||
    error instanceof SandboxResumeIdentityUnavailableError
  )
    return new HTTPException(409, { message: error.message });
  if (error instanceof RoutingMutationOutputRejectedError) {
    const revoked = error.reasonCode === "authority_revoked";
    return new ApiHttpError(revoked ? 403 : 409, {
      code: revoked ? "forbidden" : "conflict",
      message: error.message,
      retryable: false,
      outcomeUnknown: false,
      details: {
        code: error.code,
        reasonCode: error.reasonCode,
        physicalOutcome: "resolved",
      },
    });
  }
  if (
    error instanceof RoutingActiveRouteChangedError ||
    error instanceof RoutingWorkspaceRootChangedError ||
    error instanceof SelfhostedWorkspaceRootChangedError ||
    error instanceof ChannelAFileSystemRouteChangedError
  )
    return new ApiHttpError(409, {
      code: "conflict",
      message: error.message,
      retryable: true,
    });
  if (error instanceof SandboxProviderReadLockUnavailableError)
    return new HTTPException(503, { message: error.message });
  // Without the caller's read/write kind, answer as for a mutation: never
  // invite an automatic repeat of work that may have run.
  if (error instanceof SandboxDirectOperationAbandonedError)
    return directOperationAbandonedHttpError(error, false);
  if (error instanceof SandboxImageConflictError || error instanceof SandboxRigConflictError)
    return new ApiHttpError(409, {
      code: "conflict",
      message: "sandbox runtime changed while this session still has active operations; retry",
      retryable: true,
    });
  if (error instanceof SelfhostedControlError && error.agentOffline)
    return new HTTPException(409, { message: error.message, cause: error });
  if (error instanceof SelfhostedControlError && error.payloadTooLarge) {
    const outbound = error.detail.direction === "request";
    // Project only the bounded direction. Native free-form diagnostics can
    // contain file contents or private paths. A large reply is not evidence
    // that the operation failed before execution, and must not invite replay.
    return new ApiHttpError(outbound ? 413 : 502, {
      code: "limit_exceeded",
      message: outbound
        ? "The request exceeds the connected machine's per-message size limit. Large file content requires a machine that supports bounded file transfers."
        : "The connected machine's reply exceeds its per-message size limit. The operation may have completed; inspect its result before repeating it. Read large files in bounded ranges.",
      retryable: false,
      details: {
        code: "machine_transport_payload_too_large",
        direction: outbound ? "request" : "response",
      },
    });
  }
  if (error instanceof ChannelAUnavailableError)
    return new HTTPException(503, { message: error.message });
  if (error instanceof SynchronousCommandOutcomeUnknownError)
    return new HTTPException(409, { message: error.message });
  if (error instanceof ChannelAValidationError)
    return new HTTPException(400, { message: error.message });
  if (error instanceof ChannelANotFoundError)
    return new HTTPException(404, { message: error.message });
  if (error instanceof ChannelAConflictError)
    return new HTTPException(409, { message: error.message });
  if (error instanceof ChannelAUnsupportedError)
    return new HTTPException(409, { message: error.message });
  const authorityFence = workspaceMutationAuthorityFenceCode(error);
  // A revoked grant is an authorization outcome, not a server fault; an
  // unattributed pre-0277 writer is a conflict the caller resolves by starting
  // fresh work. Both must be visible instead of surfacing as a 500.
  if (authorityFence === "authority_revoked")
    return new HTTPException(403, { message: (error as Error).message });
  if (authorityFence === "authority_unattributed")
    return new HTTPException(409, { message: (error as Error).message });
  return error;
}

/** Structural check: the fence type lives in `@opengeni/db` and is raised deep
 * inside admission, so match it the same way the worker does. */
function workspaceMutationAuthorityFenceCode(error: unknown): string | null {
  if (
    !(error instanceof Error) ||
    (error.name !== "SandboxWorkspaceMutationFencedError" &&
      error.name !== "SandboxRetainedProcessPromotionFencedError")
  ) {
    return null;
  }
  const code = (error as Error & { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

export function isChannelARequestCancellation(error: unknown, waitSignal?: AbortSignal): boolean {
  if (waitSignal?.aborted !== true) return false;
  const isSignalReason = waitSignal.reason !== undefined && error === waitSignal.reason;
  const isAbortError =
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError");
  return isSignalReason || isAbortError;
}

/** Structural classification only: exact provider exception text, codes, URLs,
 * and identifiers never cross the telemetry boundary. */
export function channelAOperationFailureDiagnostic(
  error: unknown,
  waitSignal?: AbortSignal,
): ChannelAOperationFailureDiagnostic {
  if (isChannelARequestCancellation(error, waitSignal)) {
    return {
      reason: "request_cancelled",
      status: 499,
      errorCode: "sandbox_channel_a_cancelled",
    };
  }
  if (error instanceof RoutingMutationOutputRejectedError) {
    return {
      reason: "request_rejected",
      status: error.reasonCode === "authority_revoked" ? 403 : 409,
      errorCode: "sandbox_channel_a_operation_failed",
    };
  }
  // Compute admission refusals (insufficient credits as 402, the organization's
  // running-box limit as 403 or 429) are deliberate answers, not server faults.
  // Report the status the route returns so the log and metric match the response.
  if (
    error instanceof SandboxPaidComputeAdmissionError ||
    error instanceof SandboxOrganizationBoxLimitError
  ) {
    const mapped = mapChannelAError(error, waitSignal);
    return {
      reason: "request_rejected",
      status: mapped instanceof HTTPException ? mapped.status : 500,
      errorCode: "sandbox_channel_a_operation_failed",
    };
  }
  if (error instanceof SandboxProviderReadLockUnavailableError) {
    return {
      reason: "provider_read_busy",
      status: 503,
      errorCode: "sandbox_channel_a_provider_busy",
    };
  }
  if (error instanceof SelfhostedControlError && error.payloadTooLarge) {
    return {
      reason: error.detail.direction === "request" ? "request_rejected" : "provider_unavailable",
      status: error.detail.direction === "request" ? 413 : 502,
      errorCode: "sandbox_channel_a_operation_failed",
    };
  }
  if (error instanceof SandboxImageConflictError || error instanceof SandboxRigConflictError) {
    return {
      reason: "lifecycle_conflict",
      status: 409,
      errorCode: "sandbox_channel_a_lifecycle_conflict",
    };
  }
  if (error instanceof ChannelAUnavailableError || error instanceof BrowserControlTransportError) {
    return {
      reason: "provider_unavailable",
      status: 503,
      errorCode: "sandbox_channel_a_provider_unavailable",
    };
  }
  if (error instanceof SandboxDirectOperationAbandonedError) {
    // A deadline on a healthy provider is no provider outage.
    return error.reason === "deadline"
      ? {
          reason: "operation_deadline",
          status: 503,
          errorCode: "sandbox_channel_a_operation_deadline",
        }
      : {
          reason: "provider_unavailable",
          status: 503,
          errorCode: "sandbox_channel_a_provider_unavailable",
        };
  }
  if (
    error instanceof SandboxResumeIdentityMismatchError ||
    error instanceof SandboxResumeIdentityUnavailableError ||
    error instanceof RoutingActiveRouteChangedError ||
    error instanceof RoutingWorkspaceRootChangedError ||
    error instanceof SelfhostedWorkspaceRootChangedError ||
    error instanceof ChannelAFileSystemRouteChangedError ||
    (error instanceof HTTPException && error.status === 409)
  ) {
    return {
      reason: "lifecycle_conflict",
      status: 409,
      errorCode: "sandbox_channel_a_lifecycle_conflict",
    };
  }
  if (
    error instanceof ChannelAValidationError ||
    error instanceof ChannelANotFoundError ||
    error instanceof ChannelAConflictError ||
    error instanceof ChannelAUnsupportedError
  ) {
    const mapped = mapChannelAError(error, waitSignal);
    return {
      reason: "request_rejected",
      status: mapped instanceof HTTPException ? mapped.status : 500,
      errorCode: "sandbox_channel_a_operation_failed",
    };
  }
  if (error instanceof HTTPException) {
    return {
      reason: error.status >= 500 ? "unexpected" : "request_rejected",
      status: error.status,
      errorCode: "sandbox_channel_a_operation_failed",
    };
  }
  // A browser or computer controller that refuses a request (a stale target,
  // an ended session) answers with its own 4xx, and the route returns exactly
  // that status. Count it as the rejection it is, not as an unexpected 500.
  if (error instanceof BrowserControlRequestError) {
    return {
      reason: error.status >= 500 ? "unexpected" : "request_rejected",
      status: error.status,
      errorCode: "sandbox_channel_a_operation_failed",
    };
  }
  // An authority fence is a deliberate rejection, not a fault: keep it out of
  // the unexpected-failure signal that operators page on.
  const authorityFence = workspaceMutationAuthorityFenceCode(error);
  if (authorityFence === "authority_revoked" || authorityFence === "authority_unattributed") {
    return {
      reason: "request_rejected",
      status: authorityFence === "authority_revoked" ? 403 : 409,
      errorCode: "sandbox_channel_a_operation_failed",
    };
  }
  return {
    reason: "unexpected",
    status: 500,
    errorCode: "sandbox_channel_a_operation_failed",
  };
}

/** Exported for the telemetry contract tests; not a route surface. */
export function observeChannelAOperationFailure(
  services: ChannelAServices,
  input: {
    workspaceId: string;
    sandboxGroupId: string;
    backend: string;
    machineControllerFailures?: WeakSet<Error>;
    operation: string;
    durationMs: number;
    error: unknown;
    waitSignal?: AbortSignal | undefined;
  },
): void {
  if (!services.observability) return;
  // A writer with no recorded authority is a compatibility lane, not a fault:
  // count the lane itself so an operator can see whether it is still live,
  // separately from the structural failure signal operators page on below.
  // Lane name only - never the workspace, sandbox group, backend, or operation.
  if (workspaceMutationAuthorityFenceCode(input.error) === "authority_unattributed") {
    recordTenancyCompatibilityLaneUse(services.observability, "workspace_writer_unattributed");
  }
  const diagnostic = channelAOperationFailureDiagnostic(input.error, input.waitSignal);
  // The opaque key still identifies the holder's home group, not a machine.
  const backend =
    input.error instanceof Error && input.machineControllerFailures?.has(input.error)
      ? "selfhosted"
      : input.backend;
  const attributes = {
    sandboxLeaseKey: sandboxLeaseTelemetryKey(input.workspaceId, input.sandboxGroupId),
    backend,
    op: input.operation,
    outcome: "failed",
    reason: diagnostic.reason,
    status: diagnostic.status,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    errorClass: "SandboxChannelAOperationError",
    errorCode: diagnostic.errorCode,
    origin: "api",
    // Which component refused it (controller, machine, database), as reviewed
    // closed values only; "unexpected" alone cannot be diagnosed after the fact.
    ...errorCauseAttributes(input.error),
  } as const;
  try {
    services.observability.incrementCounter({
      name: "opengeni_channel_a_operation_failures_total",
      help: "Channel-A failures by bounded operation and structural reason.",
      labels: {
        backend,
        op: input.operation,
        reason: diagnostic.reason,
        status: String(diagnostic.status),
      },
    });
  } catch {
    // Metrics can never alter request or lease settlement.
  }
  try {
    if (diagnostic.reason === "request_cancelled") {
      services.observability.info("Channel-A request cancelled", attributes);
    } else if (diagnostic.reason === "request_rejected") {
      services.observability.debug("Channel-A request rejected", attributes);
    } else {
      services.observability.warn("Channel-A operation failed", attributes);
    }
  } catch {
    // Logs can never alter request or lease settlement.
  }
}

// Drop a transiently-established, NON-OWNED handle WITHOUT terminating the box.
// The box is owned by the LEASE (resumed by id); this handle is incidental.
//
// CRITICAL (deployed-integration bug, prove-it D2): a provider session's
// `close()` is NOT a neutral local-resource free — Modal's session.close() calls
// sandbox.terminate(), KILLING THE BOX. Calling it after each Channel-A op
// destroyed the box mid-flight, so a subsequent fs.read/git/exec hit a different
// (cold-restored) box and 404'd. We DO NOT close the session; only the reaper
// (provider stop at refcount 0) terminates a box.
async function dropEstablishedHandle(
  established: EstablishedSandboxSession | undefined,
): Promise<void> {
  // No-op beyond dropping the reference: the lease owns lifecycle, the reaper
  // owns teardown. Never session.close()/terminate() a non-owned handle here.
  void established;
}
