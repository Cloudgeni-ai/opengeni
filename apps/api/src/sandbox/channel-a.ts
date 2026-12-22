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
  applyGitAuthPointerEnvironment,
  hasGitCredentialRepositorySelection,
  largeSandboxRequest,
  sandboxComputePolicy,
  sandboxLifecycleTransitionWaitMs,
  sandboxWarmRateMicrosPerSecond,
  settingsForSandboxPlanTier,
  settingsForSandboxSize,
  stableSandboxEnvironmentForRun,
  withCurrentSandboxBackend,
} from "@opengeni/config";
import {
  type ChannelAMachineAuthority,
  type RunOnMachine,
  backgroundCommandWakeSender,
  directRequestAbandonCommand,
  directRequestInternalJobCustody,
  getChannelAMachineSandbox,
  grantHasAgentAttemptAuthority,
  managedSessionGroupBackend,
  managedSessionGroupOs,
  providerSettingsForSessionSandboxRuntime,
  relayConfigFromSettings,
  requireLiveAgentAttemptAuthorization,
  resolveChannelAMachineConnection,
  resolveSessionSandboxRuntime,
  wrapChannelABoxWithRouting,
} from "@opengeni/core";
import {
  type Database,
  type LeaseSnapshot,
  SandboxImageConflictError,
  acquireLease,
  failWarmingToCold,
  getLiveEnrollmentConnection,
  getSandboxSessionEnvelope,
  markWarmLeaseInstanceLost,
  readActiveSandbox,
  readLease,
  releaseLeaseHolder,
  signalBackgroundCommandWakes,
  touchLeaseHolder,
  waitWhileLeaseWarming,
  withSandboxProviderReadLock,
} from "@opengeni/db";
import { appendAndPublishEvents } from "@opengeni/events";
import {
  sandboxCaptureWaitMetricObserver,
  sandboxLeaseTelemetryKey,
  sandboxOperationMetricObserver,
} from "@opengeni/observability";
import {
  type ChannelASession,
  type ControllerRequestTracker,
  DIRECT_OPERATION_ABANDONED_SETTLE_CAP_MS,
  type DirectSandboxOperationBudget,
  type EstablishedSandboxSession,
  NO_CODEMODE_TOKEN_FILE,
  NatsControlRpc,
  NatsOpStreamTransport,
  type RoutingSandboxSession,
  SandboxChannelAService,
  SandboxDirectOperationAbandonedError,
  agentErrorToControlError,
  buildSelfhostedBackendSession,
  establishSandboxSessionFromEnvelope,
  gitSessionKey,
  isProviderSandboxNotFoundError,
  offlineAgentError,
  resolveConnectedMachineWorkspaceRoot,
  withCodemodeTokenSession,
  withGitSessionSession,
  withRunCredentialsSession,
} from "@opengeni/runtime/sandbox";
import { HTTPException } from "hono/http-exception";
import { isRetryableControllerTransport } from "../controller-data-plane";
import { ApiHttpError } from "../http/api-error";
import { otherChatRouteRefusal } from "../routes/interaction-placement-message";
import {
  directOperationAbandonedHttpError,
  directOperationBudget,
  operationSignalFor,
  releaseAfterAbandonment,
  releaseAfterAdmittedWorkSettles,
} from "./channel-a/direct-operation-budget";
import { mapChannelAError, observeChannelAOperationFailure } from "./channel-a/errors";
import {
  type EstablishedHandleCacheKind,
  dropEstablishedHandle,
  establishCachedChannelAHandle,
  establishCachedChannelAProcessHandle,
  establishedHandleCacheKey,
  establishedProcessHandleCache,
  establishedReadHandleCache,
  evictAllEstablishedHandles,
  rememberEstablishedHandle,
  runChannelAReadWithFreshHandleRetry,
  shouldEvictChannelAHandleAfterError,
} from "./channel-a/handle-cache";
import type {
  ChannelAContext,
  ChannelAHandle,
  ChannelAOperation,
  ChannelAServices,
} from "./channel-a/types";
import { sandboxActingPerson, sandboxComputeStandingFallbackObserver } from "./compute-bounds";
import { establishApiSandboxSpawner } from "./rematerialize";

export { directOperationDeadlineExtender } from "./channel-a/direct-operation-budget";
export * from "./channel-a/errors";
export {
  type EstablishedHandleCacheKind,
  isChannelAHandleCacheEntryFresh,
  isChannelAProcessHandleCacheEntryFresh,
  establishCachedChannelAHandle,
  runConcurrentChannelAReads,
  runChannelAReadWithFreshHandleRetry,
  shouldEvictChannelAHandleAfterError,
} from "./channel-a/handle-cache";
export * from "./channel-a/types";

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

function evictEstablishedHandle(key: string, cacheKind: EstablishedHandleCacheKind): void {
  if (cacheKind === "read") establishedReadHandleCache.delete(key);
  if (cacheKind === "process") establishedProcessHandleCache.delete(key);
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
      retainInternalJob: directRequestInternalJobCustody(db, {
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
  const observeFailure = (error: unknown): void => {
    observeChannelAOperationFailure(services, {
      workspaceId,
      sandboxGroupId,
      backend: effectiveBackend,
      machineControllerFailures,
      operation,
      durationMs: performance.now() - operationStartedAt,
      error,
      waitSignal: ctx.waitSignal,
    });
  };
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
        backend: effectiveBackend,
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
          retainInternalJob: directRequestInternalJobCustody(db, {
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
      // The managed group owns its own diagnostics from runtime resolution on.
      if (!delegatedToGroup) observeFailure(error);
      throw error instanceof SandboxDirectOperationAbandonedError
        ? directOperationAbandonedHttpError(error, startsNothing)
        : mapChannelAError(error, ctx.waitSignal);
    } finally {
      budget?.dispose();
      await dropEstablishedHandle(established);
    }
  }

  // Resolve the group's runtime before touching its lease. A refusal here is
  // already a group failure, but needs neither lease recovery nor error mapping.
  const sandboxRuntime = await resolveSessionSandboxRuntime(
    db,
    settings,
    session,
    ctx.grant ? { grant: ctx.grant } : { subjectId: ctx.subjectId },
  ).catch((error: unknown) => {
    observeFailure(error);
    throw error;
  });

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
    observeFailure(mappedError);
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
    observeFailure(error);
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
