import {
  type AccessGrant,
  BROWSER_CONTROL_PORT,
  type InteractionPlacement,
  type Session,
  type SessionAuthorizationOperation,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  getChannelAMachineSandbox,
  hasPermission,
  relayConfigFromSettings,
  requireAccessGrant,
  requireSessionAuthorization,
  resolveChannelAMachineConnection,
  withSessionAuthorizationReadReuse,
} from "@opengeni/core";
import {
  type ComputerSessionControlRecord,
  ComputerSessionStateError,
  type EnrollmentRecord,
  getAttachedBrowserDevice,
  getComputerSessionControlRecord,
  getLiveEnrollmentConnection,
  readActiveSandbox,
  readLease,
  recordLeaseControllerDataPlaneUrl,
  releaseLeaseHolder,
  touchComputerSessionController,
} from "@opengeni/db";
import {
  BrowserControlClient,
  type BrowserControlPlacementSession,
  BrowserControlRequestError,
  BrowserControlTransportError,
  BrowserControlUnsupportedError,
  NatsControlRpc,
  NatsOpStreamTransport,
  buildSelfhostedBackendSession,
  buildStreamUrl,
  exposedPortEndpointFromUrl,
} from "@opengeni/runtime/sandbox";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  attachedBrowserUnavailableError,
  attachedBrowserViewer,
} from "../../attached-browser-viewer";
import {
  deriveBrowserControllerAdminToken,
  deriveComputerSessionControllerTokens,
} from "../../browser-controller-authority";
import {
  agentCallerSessionId,
  connectedInteractionRouteSession,
} from "../../connected-interaction-route";
import { connectedMachineComputerAccessError } from "../../connected-machine-computer-access";
import {
  controllerCacheAllowsHostFetch,
  controllerCachedUrlIsUsable,
  controllerHasCacheableDataPlane,
} from "../../controller-data-plane";
import { ApiHttpError } from "../../http/api-error";
import { interactionControlRequestFor } from "../../http/interaction-control-error";
import { type ChannelAHandle, type ChannelAOperation } from "../../sandbox/channel-a/types";
import { withChannelA, withChannelARead } from "../../sandbox/channel-a";
import { computerCursorIdentity } from "../computer-cursor-identity";
import {
  wrongInteractionPlacementMessage,
  wrongPlacementInsteadOfOffline,
} from "../interaction-placement-message";
import {
  type ComputerPlacement,
  authorizeSourceSession,
  computerRouteError,
  controllerAuthorityRoot,
  controllerRequestTracking,
  interactionHolderId,
  nativeControllerAuthority,
  requireSourceSession,
  requireUuidParam,
} from "./requests";

type ActiveComputerControllerCallback<T> = (input: {
  client: BrowserControlClient;
  sessionClient: ReturnType<BrowserControlClient["computerSessionClient"]>;
  record: ComputerSessionControlRecord;
  binding: NonNullable<ComputerSessionControlRecord["session"]["controller"]>;
  placement: ComputerPlacement;
}) => Promise<T>;

export function controllerOnlySession(url: string): BrowserControlPlacementSession {
  const endpoint = exposedPortEndpointFromUrl(url);
  return {
    resolveExposedPort: async (port: number) => {
      if (port !== BROWSER_CONTROL_PORT) {
        throw new BrowserControlUnsupportedError(`cached controller cannot expose port ${port}`);
      }
      return endpoint;
    },
  };
}

/** Resolves which machine runs a computer session and reaches its controller there. */
export function createComputerPlacements(deps: ApiRouteDeps) {
  const channelServices = {
    db: deps.db,
    settings: deps.settings,
    bus: deps.bus,
    objectStorage: deps.objectStorage,
    observability: deps.observability,
  };

  async function authorizeHumanFrameInput(
    grant: AccessGrant,
    record: ComputerSessionControlRecord,
    placement: ComputerPlacement,
  ): Promise<boolean> {
    if (
      ((record.session.placement.kind === "connected_machine" ||
        record.session.placement.kind === "attached_device") &&
        placement.screenControlAllowed !== true) ||
      (record.session.placement.kind === "sandbox_group" &&
        deps.settings.sandboxDesktopInteractive === false) ||
      grant.principalKind === "agent_attempt" ||
      !hasPermission(grant.permissions, "sessions:control")
    )
      return false;
    try {
      await requireSessionAuthorization(deps, grant, {
        sessionId: record.sourceSessionId,
        operation: "session.control",
        surface: "http",
      });
      return true;
    } catch (error) {
      // Input availability cannot invalidate an independently authorized view.
      // Every action reauthorizes the live source instead of trusting this hint.
      if (
        error instanceof SessionAuthorizationDeniedError ||
        error instanceof SessionAuthorizationUnavailableError
      )
        return false;
      throw error;
    }
  }

  async function routedMachineConnection(
    handle: ChannelAHandle,
    grant: AccessGrant,
    sourceSession: Session,
    sandboxId: string,
  ): Promise<EnrollmentRecord | null> {
    const machineAuthority = await handle.machineAuthority();
    const sandbox = await getChannelAMachineSandbox(
      deps.db,
      {
        accountId: grant.accountId,
        workspaceId: sourceSession.workspaceId,
        sessionId: sourceSession.id,
      },
      machineAuthority,
      sandboxId,
    );
    if (sandbox?.kind !== "selfhosted" || !sandbox.enrollmentId) {
      throw new ComputerSessionStateError("Connected Machine placement is unavailable");
    }
    return await resolveChannelAMachineConnection(
      deps.db,
      {
        accountId: grant.accountId,
        workspaceId: sourceSession.workspaceId,
        sessionId: sourceSession.id,
        machineWorkspaceId: sandbox.workspaceId,
        enrollmentId: sandbox.enrollmentId,
      },
      machineAuthority,
    );
  }

  async function withComputerPlacement<T>(
    sourceSession: Session,
    grant: AccessGrant,
    expectedPlacement: InteractionPlacement | null,
    /** An existing session's attached profile workspace, which pins the
     *  profile copy its controller check uses. */
    expectedDeviceWorkspaceId: string | null,
    expectedPlacementInstanceId: string | null,
    operation: ChannelAOperation,
    waitSignal: AbortSignal,
    callback: (placement: ComputerPlacement) => Promise<T>,
  ): Promise<T> {
    if (expectedPlacement?.kind === "external_provider") {
      throw new BrowserControlUnsupportedError(
        `computer placement ${expectedPlacement.kind} is not executable`,
      );
    }
    if (expectedPlacement?.kind === "attached_device") {
      waitSignal.throwIfAborted();
      // Personal machines are controlled only for their owner, as everywhere else.
      const viewer = await attachedBrowserViewer(deps, grant, sourceSession.workspaceId);
      const device = await getAttachedBrowserDevice(deps.db, {
        ...viewer,
        deviceId: expectedPlacement.deviceId,
        deviceWorkspaceId: expectedDeviceWorkspaceId,
      });
      if (device.state !== "connected") {
        throw attachedBrowserUnavailableError("disconnected");
      }
      const enrollment = await getLiveEnrollmentConnection(deps.db, viewer, device.enrollmentId);
      if (!enrollment || enrollment.status !== "active" || !enrollment.connectionInstanceId) {
        throw attachedBrowserUnavailableError("machine_unavailable");
      }
      if (!enrollment.workspaceRoot) {
        throw new ComputerSessionStateError(
          "Attached browser machine has not reported an absolute workspace root",
        );
      }
      if (operation !== "computer.end") {
        await assertConnectedMachineComputerAccess(enrollment, operation);
      }
      const placementInstanceId = attachedEndPlacementInstanceId(
        operation,
        expectedPlacementInstanceId,
        device.connectionGeneration,
      );
      const built = await buildSelfhostedBackendSession({
        workspaceId: sourceSession.workspaceId,
        // Addressed where the machine is enrolled, which can be another
        // workspace its owner allowed it in.
        controlWorkspaceId: enrollment.workspaceId,
        agentId: device.enrollmentId,
        connectionInstanceId: enrollment.connectionInstanceId,
        workspaceRoot: enrollment.workspaceRoot,
        relay: relayConfigFromSettings(deps.settings),
        controlRpcFactory: () => new NatsControlRpc(async () => deps.bus.getRequestConnection()),
        epoch: 0,
        timeoutMs: deps.settings.sandboxSelfhostedControlTimeoutMs,
        execTimeoutMs: deps.settings.sandboxSelfhostedExecTimeoutMs,
        operationResourcePolicy: enrollment.operationPolicy,
        operationResourcePolicySupported:
          enrollment.agentCapabilities.operationResourcePolicy === true,
        operationCpuQuotaSupported: enrollment.agentCapabilities.operationCpuQuota === true,
        transactionalFsWriteSupported: enrollment.agentCapabilities.transactionalFsWrite === true,
        transactionalFsWriteMachineSupported:
          enrollment.agentCapabilities.transactionalFsWriteMachine === true,
        browserControlHttpSupported: enrollment.agentCapabilities.browserControlHttp === true,
        runAsSupported: enrollment.agentCapabilities.runAs === true,
        ...(enrollment.opStream === true && deps.bus.getOpStreamConnection
          ? {
              opStream: {
                transport: new NatsOpStreamTransport(
                  async () => deps.bus.getOpStreamConnection?.() ?? null,
                ),
                ...(enrollment.agentCapabilities.opRelease === true
                  ? { outputReleaseSupported: true }
                  : {}),
                connectionGeneration: String(enrollment.connectionGeneration),
              },
            }
          : {}),
      });
      waitSignal.throwIfAborted();
      return await callback({
        placement: expectedPlacement,
        placementInstanceId,
        session: built.session as unknown as BrowserControlPlacementSession,
        lease: null,
        screenControlAllowed: enrollment.allowScreenControl === true,
        attachedDeviceWorkspaceId: device.workspaceId,
      });
    }
    const runWithChannelA =
      operation === "computer.read" ||
      operation === "computer.action" ||
      operation === "computer.control" ||
      operation === "computer.attach"
        ? withChannelARead
        : withChannelA;
    try {
      return await runWithChannelA(
        channelServices,
        {
          accountId: grant.accountId,
          workspaceId: sourceSession.workspaceId,
          session: sourceSession,
          subjectId: grant.subjectId,
          grant,
          waitSignal,
          operation,
          retryControllerTransport:
            operation === "computer.read" || operation === "computer.action",
          ...(expectedPlacement?.kind === "sandbox_group" ? { managedHome: true } : {}),
          ...(expectedPlacementInstanceId && expectedPlacement?.kind === "sandbox_group"
            ? { retainedInstanceId: expectedPlacementInstanceId }
            : {}),
        },
        async (handle) => {
          if (expectedPlacement?.kind === "sandbox_group") {
            if (
              sourceSession.sandboxGroupId !== expectedPlacement.sandboxGroupId ||
              !handle.lease?.instanceId
            ) {
              throw new ComputerSessionStateError("ComputerSession home placement is unavailable");
            }
            assertPlacementInstance(expectedPlacementInstanceId, handle.lease.instanceId);
            return await callback({
              placement: expectedPlacement,
              placementInstanceId: handle.lease.instanceId,
              session: handle.homeSession,
              lease: handle.lease,
              trackControllerRequest: handle.trackControllerRequest,
            });
          }

          const resolved = await handle.routingSession.prime();
          // A request for another machine than the one this chat is routed to
          // says so, before anything about the routed machine's own desktop.
          if (expectedPlacement?.kind === "connected_machine") {
            if (
              resolved.kind !== "selfhosted" ||
              resolved.sandboxId !== expectedPlacement.sandboxId
            ) {
              if (operation === "computer.create") {
                throw new HTTPException(422, {
                  message: wrongInteractionPlacementMessage(expectedPlacement.sandboxId),
                });
              }
              throw sourcePlacementElsewhereApiError(
                "computer_session",
                expectedPlacement.sandboxId,
              );
            }
          }
          let screenControlAllowed = false;
          if (
            operation !== "computer.end" &&
            resolved.kind === "selfhosted" &&
            resolved.sandboxId
          ) {
            // The request already resolved this machine's live runner when it
            // pinned the route; otherwise look the routed machine up as the
            // routing did: an agent acts for the person who started its turn, so
            // a personal (Only me) machine stays reachable, subject to that
            // attempt's per-chat permission.
            const enrollment =
              handle.pinnedMachine?.sandboxId === resolved.sandboxId
                ? handle.pinnedMachine.enrollment
                : await routedMachineConnection(handle, grant, sourceSession, resolved.sandboxId);
            if (!enrollment?.connectionInstanceId) {
              throw new ComputerSessionStateError("Connected Machine is unavailable");
            }
            await assertConnectedMachineComputerAccess(enrollment, operation, async () => {
              const sandbox = await getChannelAMachineSandbox(
                deps.db,
                {
                  accountId: grant.accountId,
                  workspaceId: sourceSession.workspaceId,
                  sessionId: sourceSession.id,
                },
                await handle.machineAuthority(),
                resolved.sandboxId!,
              );
              return sandbox?.name ?? null;
            });
            screenControlAllowed = enrollment.allowScreenControl === true;
          }
          if (expectedPlacement?.kind === "connected_machine") {
            const placementInstanceId = resolved.providerInstanceId ?? expectedPlacement.sandboxId;
            assertPlacementInstance(expectedPlacementInstanceId, placementInstanceId);
            return await callback({
              placement: expectedPlacement,
              placementInstanceId,
              session: resolved.session as unknown as BrowserControlPlacementSession,
              lease: null,
              trackControllerRequest: handle.trackMachineControllerRequest,
              screenControlAllowed,
            });
          }
          if (resolved.sandboxId === null) {
            if (!handle.lease?.instanceId) {
              throw new ComputerSessionStateError("ComputerSession home placement is unavailable");
            }
            if (
              resolved.providerInstanceId &&
              resolved.providerInstanceId !== handle.lease.instanceId
            ) {
              throw new ComputerSessionStateError("ComputerSession home placement fence changed", {
                rejectionReason: "controller_stale",
              });
            }
            return await callback({
              placement: {
                kind: "sandbox_group",
                sandboxGroupId: sourceSession.sandboxGroupId,
              },
              placementInstanceId: handle.lease.instanceId,
              session: handle.homeSession,
              lease: handle.lease,
              trackControllerRequest: handle.trackControllerRequest,
            });
          }
          if (resolved.kind === "selfhosted") {
            return await callback({
              placement: {
                kind: "connected_machine",
                sandboxId: resolved.sandboxId,
              },
              placementInstanceId: resolved.providerInstanceId ?? resolved.sandboxId,
              session: resolved.session as unknown as BrowserControlPlacementSession,
              lease: null,
              trackControllerRequest: handle.trackMachineControllerRequest,
              screenControlAllowed,
            });
          }
          throw new BrowserControlUnsupportedError(
            "computer creation on a non-home provider sandbox is not supported",
          );
        },
      );
    } catch (error) {
      if (operation !== "computer.create" || expectedPlacement?.kind !== "connected_machine")
        throw error;
      throw await wrongPlacementInsteadOfOffline(
        error,
        expectedPlacement.sandboxId,
        async () =>
          (await readActiveSandbox(deps.db, sourceSession.workspaceId, sourceSession.id))
            ?.activeSandboxId ?? null,
      );
    }
  }

  async function cachedComputerPlacement(
    record: ComputerSessionControlRecord,
  ): Promise<ComputerPlacement | null> {
    const binding = record.session.controller;
    if (!binding || record.session.placement.kind !== "sandbox_group") return null;
    const sandboxGroupId = record.session.placement.sandboxGroupId;
    const lease = await readLease(deps.db, record.session.workspaceId, sandboxGroupId);
    if (
      !lease ||
      (lease.liveness !== "warm" && lease.liveness !== "draining") ||
      lease.instanceId !== binding.placementInstanceId ||
      !lease.controllerDataPlaneUrl ||
      !controllerCachedUrlIsUsable(lease.controllerDataPlaneUrl)
    ) {
      return null;
    }
    return {
      placement: record.session.placement,
      placementInstanceId: binding.placementInstanceId,
      session: controllerOnlySession(lease.controllerDataPlaneUrl),
      lease,
    };
  }

  async function cacheComputerControllerPlacement(
    grant: AccessGrant,
    workspaceId: string,
    placement: ComputerPlacement,
  ): Promise<ComputerPlacement> {
    if (
      placement.placement.kind !== "sandbox_group" ||
      !placement.lease?.instanceId ||
      !controllerHasCacheableDataPlane(placement.session)
    ) {
      return placement;
    }
    const endpoint = await placement.session.resolveExposedPort(BROWSER_CONTROL_PORT);
    const url = buildStreamUrl(endpoint);
    if (!controllerCachedUrlIsUsable(url)) return placement;
    const lease = await recordLeaseControllerDataPlaneUrl(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      sandboxGroupId: placement.placement.sandboxGroupId,
      expectedEpoch: placement.lease.leaseEpoch,
      expectedInstanceId: placement.lease.instanceId,
      controllerDataPlaneUrl: url,
    });
    if (!lease) return placement;
    if (!controllerCacheAllowsHostFetch(url)) {
      return { ...placement, lease };
    }
    return { ...placement, session: controllerOnlySession(url), lease };
  }

  async function releaseInteractionHolder(
    grant: AccessGrant,
    workspaceId: string,
    computerSessionId: string,
    placement: InteractionPlacement,
  ): Promise<void> {
    if (placement.kind !== "sandbox_group") return;
    await releaseLeaseHolder(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      sandboxGroupId: placement.sandboxGroupId,
      kind: "interaction",
      holderId: interactionHolderId(computerSessionId),
      idleGraceMs: deps.settings.sandboxIdleGraceMs,
    });
  }

  async function routePreamble(
    context: Context,
    permission: "sessions:read" | "sessions:control" | "stream:view",
  ): Promise<{
    workspaceId: string;
    grant: AccessGrant;
    computerSessionId: string;
  }> {
    const workspaceId = context.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(context, deps, workspaceId, permission);
    return {
      workspaceId,
      grant,
      computerSessionId: requireUuidParam(context, "computerSessionId"),
    };
  }

  return {
    channelServices,
    authorizeHumanFrameInput,
    withComputerPlacement,
    cachedComputerPlacement,
    cacheComputerControllerPlacement,
    releaseInteractionHolder,
    routePreamble,
  };
}

export type ComputerPlacements = ReturnType<typeof createComputerPlacements>;

/** Runs work against a session's live controller. */
export function createActiveComputerControllers(
  deps: ApiRouteDeps,
  placements: ComputerPlacements,
) {
  const { withComputerPlacement, cachedComputerPlacement, cacheComputerControllerPlacement } =
    placements;
  async function withActiveComputerController<T>(
    context: Context,
    grant: AccessGrant,
    workspaceId: string,
    computerSessionId: string,
    authorizationOperation: SessionAuthorizationOperation,
    channelOperation: ChannelAOperation,
    callback: ActiveComputerControllerCallback<T>,
    recoverMissing = true,
  ): Promise<T> {
    // The source-session check and the machine-route check that follows it
    // prove the same live agent attempt; they share those reads. Everything
    // from the controller call onward reads fresh.
    return await withSessionAuthorizationReadReuse((authorizationReads) =>
      withActiveComputerControllerReads(
        context,
        grant,
        workspaceId,
        computerSessionId,
        authorizationOperation,
        channelOperation,
        callback,
        recoverMissing,
        authorizationReads,
      ),
    );
  }

  async function withActiveComputerControllerReads<T>(
    context: Context,
    grant: AccessGrant,
    workspaceId: string,
    computerSessionId: string,
    authorizationOperation: SessionAuthorizationOperation,
    channelOperation: ChannelAOperation,
    callback: ActiveComputerControllerCallback<T>,
    recoverMissing: boolean,
    authorizationReads: { handOffToToolDispatch(): void },
  ): Promise<T> {
    try {
      const record = await getComputerSessionControlRecord(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        computerSessionId,
      });
      // Only a cached managed controller can skip the source session; read it
      // alongside authorization otherwise. A denial still wins.
      const sourceSessionNeeded = record.session.placement?.kind !== "sandbox_group";
      const [authorized, sourceRead] = await Promise.allSettled([
        authorizeSourceSession(deps, grant, record.sourceSessionId, authorizationOperation),
        sourceSessionNeeded
          ? requireSourceSession(deps, workspaceId, record.sourceSessionId)
          : Promise.resolve(null),
      ]);
      if (authorized.status === "rejected") throw authorized.reason;
      if (sourceRead.status === "rejected") throw sourceRead.reason;
      let sourceSession: Session | null = sourceRead.value;
      if (record.session.placement?.kind === "connected_machine") {
        const machineId = record.session.placement.sandboxId;
        // Another agent chat that works on the Desktop's machine (a child
        // given the Desktop by its parent, say) reaches it by its own route,
        // even while the chat that opened it works there too.
        const callerId = agentCallerSessionId(grant);
        const caller =
          callerId !== null && callerId !== record.sourceSessionId
            ? await requireSourceSession(deps, workspaceId, callerId)
            : null;
        const routed = connectedInteractionRouteSession(machineId, sourceSession, caller);
        if (!routed) {
          throw sourcePlacementElsewhereApiError(
            "computer_session",
            record.session.placement.sandboxId,
          );
        }
        if (routed !== sourceSession) {
          await authorizeSourceSession(deps, grant, routed.id, authorizationOperation);
          sourceSession = routed;
        }
      }
      if (record.session.lifecycle !== "active" || !record.session.controller) {
        throw new ComputerSessionStateError("ComputerSession is not active", {
          rejectionReason: "computer_session_not_active",
        });
      }
      const binding = record.session.controller;
      const admitted = await touchComputerSessionController(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        computerSessionId,
        controllerGeneration: binding.controllerGeneration,
      });
      if (!admitted) {
        throw new ComputerSessionStateError("ComputerSession controller authority changed", {
          rejectionReason: "controller_stale",
        });
      }
      const run = async (placement: ComputerPlacement): Promise<T> => {
        authorizationReads.handOffToToolDispatch();
        // The active controller binding is the provisioning fence. Live
        // input connects to it directly instead of re-ensuring the sidecar.
        const client = connectController(grant, record, placement);
        const tokens = deriveComputerSessionControllerTokens({
          rootSecret: controllerAuthorityRoot(deps),
          accountId: grant.accountId,
          workspaceId,
          placement: record.session.placement,
          placementInstanceId: placement.placementInstanceId,
          computerSessionId,
          controllerGeneration: binding.controllerGeneration,
          tokenGeneration: record.tokenGeneration,
        });
        const controller = {
          client,
          sessionClient: client.computerSessionClient({
            reference: {
              computerSessionId,
              controllerGeneration: binding.controllerGeneration,
            },
            ...tokens,
          }),
          record,
          binding,
          placement,
        };
        let result: T;
        try {
          result = await callback(controller);
        } catch (error) {
          if (!recoverMissing || !isMissingComputerControllerSession(error)) throw error;
          await client.createComputerSession({
            computerSessionId,
            cursorIdentity: await computerCursorIdentity(
              deps,
              grant,
              sourceSession ??
                (await requireSourceSession(deps, workspaceId, record.sourceSessionId)),
            ),
            controllerGeneration: binding.controllerGeneration,
            tokenGeneration: record.tokenGeneration,
            ...tokens,
          });
          result = await callback(controller);
        }
        return result;
      };
      const cached = await cachedComputerPlacement(record);
      if (cached) {
        try {
          return await run(cached);
        } catch (error) {
          const safelyReplayable =
            channelOperation === "computer.read" || channelOperation === "computer.action";
          if (
            !safelyReplayable ||
            (!(error instanceof BrowserControlTransportError) &&
              !(error instanceof BrowserControlRequestError && error.retryable))
          ) {
            throw error;
          }
          await recordLeaseControllerDataPlaneUrl(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            sandboxGroupId: cached.lease!.sandboxGroupId,
            expectedEpoch: cached.lease!.leaseEpoch,
            expectedInstanceId: cached.placementInstanceId,
            controllerDataPlaneUrl: null,
          }).catch(() => null);
        }
      }

      sourceSession ??= await requireSourceSession(deps, workspaceId, record.sourceSessionId);
      return await withComputerPlacement(
        sourceSession,
        grant,
        record.session.placement,
        record.deviceWorkspaceId,
        binding.placementInstanceId,
        channelOperation,
        context.req.raw.signal,
        async (placement) =>
          await run(
            await cacheComputerControllerPlacement(grant, workspaceId, placement).catch(
              () => placement,
            ),
          ),
      );
    } catch (error) {
      throw computerRouteError(error, interactionControlRequestFor(channelOperation));
    }
  }

  function connectController(
    grant: AccessGrant,
    record: ComputerSessionControlRecord,
    placement: ComputerPlacement,
  ): BrowserControlClient {
    return new BrowserControlClient(placement.session, {
      adminToken: deriveBrowserControllerAdminToken({
        rootSecret: controllerAuthorityRoot(deps),
        accountId: grant.accountId,
        workspaceId: record.session.workspaceId,
        placement: record.session.placement,
        placementInstanceId: placement.placementInstanceId,
      }),
      nativeAuthority: nativeControllerAuthority(record.session.workspaceId, placement),
      ...controllerRequestTracking(placement),
    });
  }

  return { withActiveComputerController };
}

export type ActiveComputerControllers = ReturnType<typeof createActiveComputerControllers>;

function sourcePlacementElsewhereApiError(
  interactionResource: "computer_session",
  connectedSandboxId: string,
): ApiHttpError {
  return new ApiHttpError(409, {
    code: "conflict",
    message: `This Desktop runs on Connected Machine ${connectedSandboxId}, and this task now runs on another machine. It is kept running there: move this task back to that machine to use it, or open a Desktop here.`,
    retryable: false,
    outcomeUnknown: false,
    details: {
      interactionResource,
      interactionFailureCode: "source_placement_elsewhere",
      connectedSandboxId,
    },
  });
}

function assertPlacementInstance(expected: string | null, actual: string): void {
  if (expected !== null && expected !== actual) {
    throw new ComputerSessionStateError("ComputerSession placement instance changed", {
      rejectionReason: "controller_stale",
    });
  }
}

/** End must still reach the live agent with the session's original token
 *  fence. A later Chrome generation must not block ScreenCaptureKit teardown. */
function attachedEndPlacementInstanceId(
  operation: ChannelAOperation,
  expectedPlacementInstanceId: string | null,
  liveGeneration: string,
): string {
  if (operation === "computer.end" && expectedPlacementInstanceId) {
    return expectedPlacementInstanceId;
  }
  assertPlacementInstance(expectedPlacementInstanceId, liveGeneration);
  return liveGeneration;
}

async function assertConnectedMachineComputerAccess(
  enrollment: {
    hasDisplay: boolean;
    desktopUnavailableReason: string | null;
    allowScreenControl: boolean;
    os?: string | null;
  },
  operation: ChannelAOperation,
  /** The checked machine's name, read only when access fails. */
  machineName: () => Promise<string | null> = async () => null,
): Promise<void> {
  const requiresControl = operation === "computer.action" || operation === "computer.control";
  if (!connectedMachineComputerAccessError(enrollment, requiresControl)) return;
  const name = await machineName().catch(() => null);
  const error = connectedMachineComputerAccessError(enrollment, requiresControl, name);
  if (!error) return;
  if (error.status === 403) {
    throw new HTTPException(403, { message: error.message, cause: error });
  }
  throw new ComputerSessionStateError(error.message);
}

function isMissingComputerControllerSession(error: unknown): boolean {
  if (!(error instanceof BrowserControlRequestError)) return false;
  if (error.status === 401 && error.error.code === "permission_denied") return true;
  return (
    error.status === 404 &&
    error.error.code === "resource_not_found" &&
    ["computer session not found", "computer session is not active"].includes(error.error.message)
  );
}
