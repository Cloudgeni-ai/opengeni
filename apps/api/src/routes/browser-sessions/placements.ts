import {
  type AccessGrant,
  BROWSER_CONTROL_PORT,
  type BrowserSession as BrowserSessionValue,
  type InteractionPlacement,
  type Session,
} from "@opengeni/contracts";
import { type ApiRouteDeps, relayConfigFromSettings, requireAccessGrant } from "@opengeni/core";
import {
  type BrowserSessionControlRecord,
  BrowserSessionStateError,
  getAttachedBrowserDevice,
  getComputerSessionControlRecord,
  getLiveEnrollmentConnection,
  getSession,
  readActiveSandbox,
  readLease,
  recordLeaseControllerDataPlaneUrl,
} from "@opengeni/db";
import {
  BrowserControlClient,
  type BrowserControlPlacementSession,
  BrowserControlRequestError,
  BrowserControlUnsupportedError,
  NatsControlRpc,
  NatsOpStreamTransport,
  type PlacementBrowserTransport,
  buildSelfhostedBackendSession,
  buildStreamUrl,
  exposedPortEndpointFromUrl,
  provisionBrowserControlClient,
} from "@opengeni/runtime/sandbox";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  attachedBrowserUnavailableError,
  attachedBrowserViewer,
} from "../../attached-browser-viewer";
import { deriveComputerSessionControllerTokens } from "../../browser-controller-authority";
import {
  controllerCacheAllowsHostFetch,
  controllerCachedUrlIsUsable,
  controllerHasCacheableDataPlane,
  withCachedController,
} from "../../controller-data-plane";
import type { InteractionSecretsPort } from "../../interaction-secrets";
import { type ChannelAOperation } from "../../sandbox/channel-a/types";
import { withChannelA, withChannelARead } from "../../sandbox/channel-a";
import { computerCursorIdentity } from "../computer-cursor-identity";
import {
  wrongInteractionPlacementMessage,
  wrongPlacementInsteadOfOffline,
} from "../interaction-placement-message";
import {
  type BrowserHoldCaller,
  type BrowserPlacement,
  browserAuthorityRoot,
  nativeBrowserControllerAuthority,
  placementClientOptions,
  requireUuidParam,
  sameInteractionPlacement,
} from "./requests";

function controllerOnlySession(url: string): BrowserControlPlacementSession {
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

export async function withBrowserCreationController<T>(
  routeDeps: ApiRouteDeps,
  grant: AccessGrant,
  workspaceId: string,
  placement: BrowserPlacement,
  adminToken: string,
  origin: string | null,
  operation: (client: BrowserControlClient) => Promise<T>,
): Promise<T> {
  const sandboxGroupId = placement.controllerHostSandboxGroupId;
  const cachedUrl = placement.lease?.controllerDataPlaneUrl;
  return await withCachedController({
    cachedUrl:
      sandboxGroupId && cachedUrl && controllerCachedUrlIsUsable(cachedUrl) ? cachedUrl : null,
    createCachedClient: (url) =>
      new BrowserControlClient(controllerOnlySession(url), {
        adminToken,
        ...placementClientOptions(placement),
      }),
    prepareCachedClient: async (client) => {
      if (origin) await client.addAllowedOrigins([origin]);
    },
    invalidateCachedUrl: async () => {
      if (!sandboxGroupId || !placement.lease) return;
      await recordLeaseControllerDataPlaneUrl(routeDeps.db, {
        accountId: grant.accountId,
        workspaceId,
        sandboxGroupId,
        expectedEpoch: placement.lease.leaseEpoch,
        expectedInstanceId: placement.placementInstanceId,
        controllerDataPlaneUrl: null,
      });
    },
    provisionClient: async () => {
      const { client } = await provisionBrowserControlClient(placement.session, {
        adminToken,
        nativeAuthority: nativeBrowserControllerAuthority(workspaceId, placement),
        ...(origin ? { allowedOrigins: [origin] } : {}),
        ...placementClientOptions(placement),
      });
      return client;
    },
    use: operation,
  });
}

/** Resolves which machine runs a browser session and reaches its controller there. */
export function createBrowserPlacements(
  deps: ApiRouteDeps,
  options: { interactionSecrets?: InteractionSecretsPort | null },
) {
  const interactionSecrets = options.interactionSecrets ?? null;

  const channelServices = {
    db: deps.db,
    settings: deps.settings,
    bus: deps.bus,
    objectStorage: deps.objectStorage,
    observability: deps.observability,
  };

  async function withBrowserPlacement<T>(
    sourceSession: Session,
    /** A request's grant, or a renewal reaching the controller as a person. */
    caller: AccessGrant | (BrowserHoldCaller & { subjectId: string }),
    expectedPlacement: InteractionPlacement | null,
    /** An existing session's attached profile workspace, which pins the
     *  profile copy its controller check uses. */
    expectedDeviceWorkspaceId: string | null,
    expectedPlacementInstanceId: string | null,
    operation: ChannelAOperation,
    waitSignal: AbortSignal,
    callback: (placement: BrowserPlacement) => Promise<T>,
    allowOperationReplay = true,
  ): Promise<T> {
    if (expectedPlacement?.kind === "attached_device") {
      waitSignal.throwIfAborted();
      // A renewal is the control plane's own best-effort keepalive, which no
      // agent or person waits on; a browser it cannot reach just keeps its
      // plain idle release. Only refusals someone sees count as unavailable.
      const unavailable = (reason: AttachedBrowserUnavailableReason) => {
        if (!("hold" in caller)) recordAttachedBrowserUnavailable(deps.observability, reason);
      };
      // Personal machines are controlled only for their owner, as everywhere else.
      const viewer =
        "hold" in caller
          ? {
              accountId: caller.accountId,
              workspaceId: sourceSession.workspaceId,
              subjectId: caller.subjectId,
            }
          : await attachedBrowserViewer(deps, caller, sourceSession.workspaceId);
      const device = await getAttachedBrowserDevice(deps.db, {
        ...viewer,
        deviceId: expectedPlacement.deviceId,
        deviceWorkspaceId: expectedDeviceWorkspaceId,
      });
      if (device.state !== "connected") {
        unavailable("disconnected");
        throw attachedBrowserUnavailableError("disconnected");
      }
      const enrollment = await getLiveEnrollmentConnection(deps.db, viewer, device.enrollmentId);
      if (!enrollment || enrollment.status !== "active" || !enrollment.connectionInstanceId) {
        unavailable("machine_unavailable");
        throw attachedBrowserUnavailableError("machine_unavailable");
      }
      if (!enrollment.workspaceRoot) {
        unavailable("no_workspace_root");
        throw new BrowserSessionStateError(
          "Attached browser machine has not reported an absolute workspace root",
        );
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
        // Browser-profile generation is the physical controller fence. Epoch 0
        // deliberately addresses the enrollment itself rather than borrowing an
        // unrelated session routing epoch.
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
        fileFetchSupported: enrollment.agentCapabilities.fileFetch === true,
        fileSendSupported: enrollment.agentCapabilities.fileSend === true,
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
        controllerHostSandboxGroupId: null,
        placementInstanceId,
        session: built.session as unknown as BrowserControlPlacementSession,
        lease: null,
        transport: {
          kind: "attached_chrome",
          deviceId: device.id,
          connectionGeneration: placementInstanceId,
          browserName: device.browserName,
          browserVersion: device.browserVersion,
        },
        attachedDeviceWorkspaceId: device.workspaceId,
      });
    }
    const runWithChannelA =
      operation === "browser.read" ||
      operation === "browser.action" ||
      operation === "browser.control" ||
      operation === "browser.attach" ||
      operation === "browser.hold"
        ? withChannelARead
        : withChannelA;
    try {
      return await runWithChannelA(
        channelServices,
        {
          accountId: caller.accountId,
          workspaceId: sourceSession.workspaceId,
          session: sourceSession,
          subjectId: caller.subjectId,
          grant: "hold" in caller ? undefined : caller,
          waitSignal,
          operation,
          retryControllerTransport: operation === "browser.read" || operation === "browser.action",
          allowOperationReplay,
          ...(expectedPlacement?.kind === "sandbox_group" ? { managedHome: true } : {}),
          // A browser opens on its chat's machine, then stays reachable there.
          ...(expectedPlacement?.kind === "connected_machine" && operation !== "browser.create"
            ? { machineSandboxId: expectedPlacement.sandboxId }
            : {}),
          ...(expectedPlacementInstanceId &&
          (expectedPlacement?.kind === "sandbox_group" ||
            expectedPlacement?.kind === "external_provider")
            ? { retainedInstanceId: expectedPlacementInstanceId }
            : {}),
        },
        async (handle) => {
          if (expectedPlacement?.kind === "sandbox_group") {
            if (
              sourceSession.sandboxGroupId !== expectedPlacement.sandboxGroupId ||
              !handle.lease?.instanceId
            ) {
              throw new BrowserSessionStateError("BrowserSession home placement is unavailable");
            }
            assertPlacementInstance(expectedPlacementInstanceId, handle.lease.instanceId);
            return await callback({
              placement: expectedPlacement,
              controllerHostSandboxGroupId: expectedPlacement.sandboxGroupId,
              placementInstanceId: handle.lease.instanceId,
              session: handle.homeSession,
              lease: handle.lease,
              transport: { kind: "managed" },
              extendDeadline: handle.extendDeadline,
              trackControllerRequest: handle.trackControllerRequest,
            });
          }

          if (expectedPlacement?.kind === "external_provider") {
            if (!handle.lease?.instanceId) {
              throw new BrowserSessionStateError(
                "Remote BrowserSession controller placement is unavailable",
              );
            }
            assertPlacementInstance(expectedPlacementInstanceId, handle.lease.instanceId);
            return await callback({
              placement: expectedPlacement,
              controllerHostSandboxGroupId: sourceSession.sandboxGroupId,
              placementInstanceId: handle.lease.instanceId,
              session: handle.homeSession,
              lease: handle.lease,
              transport: externalBrowserTransport(deps, expectedPlacement),
              extendDeadline: handle.extendDeadline,
              trackControllerRequest: handle.trackControllerRequest,
            });
          }

          const resolved = await handle.routingSession.prime();
          if (expectedPlacement?.kind === "connected_machine") {
            if (
              resolved.kind !== "selfhosted" ||
              resolved.sandboxId !== expectedPlacement.sandboxId
            ) {
              if (operation === "browser.create") {
                throw new HTTPException(422, {
                  message: wrongInteractionPlacementMessage(expectedPlacement.sandboxId),
                });
              }
              throw new BrowserSessionStateError("BrowserSession machine is unavailable");
            }
            const placementInstanceId = resolved.providerInstanceId ?? expectedPlacement.sandboxId;
            assertPlacementInstance(expectedPlacementInstanceId, placementInstanceId);
            return await callback({
              placement: expectedPlacement,
              controllerHostSandboxGroupId: null,
              placementInstanceId,
              session: resolved.session as unknown as BrowserControlPlacementSession,
              lease: null,
              transport: { kind: "managed" },
              extendDeadline: handle.extendDeadline,
              trackControllerRequest: handle.trackMachineControllerRequest,
            });
          }
          if (resolved.sandboxId === null) {
            if (!handle.lease?.instanceId) {
              throw new BrowserSessionStateError("BrowserSession home placement is unavailable");
            }
            if (
              resolved.providerInstanceId &&
              resolved.providerInstanceId !== handle.lease.instanceId
            ) {
              throw new BrowserSessionStateError("BrowserSession home placement fence changed", {
                rejectionReason: "controller_stale",
              });
            }
            return await callback({
              placement: {
                kind: "sandbox_group",
                sandboxGroupId: sourceSession.sandboxGroupId,
              },
              controllerHostSandboxGroupId: sourceSession.sandboxGroupId,
              placementInstanceId: handle.lease.instanceId,
              session: handle.homeSession,
              lease: handle.lease,
              transport: { kind: "managed" },
              extendDeadline: handle.extendDeadline,
              trackControllerRequest: handle.trackControllerRequest,
            });
          }
          if (resolved.kind === "selfhosted") {
            const placement = {
              kind: "connected_machine" as const,
              sandboxId: resolved.sandboxId,
            };
            return await callback({
              placement,
              controllerHostSandboxGroupId: null,
              placementInstanceId: resolved.providerInstanceId ?? resolved.sandboxId,
              session: resolved.session as unknown as BrowserControlPlacementSession,
              lease: null,
              transport: { kind: "managed" },
              extendDeadline: handle.extendDeadline,
              trackControllerRequest: handle.trackMachineControllerRequest,
            });
          }
          throw new BrowserControlUnsupportedError(
            "browser creation on a non-home provider sandbox is not supported",
          );
        },
      );
    } catch (error) {
      if (operation !== "browser.create" || expectedPlacement?.kind !== "connected_machine")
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

  async function browserRoutePreamble(
    context: Context,
    permission: "sessions:read" | "sessions:control" | "stream:view",
  ): Promise<{
    workspaceId: string;
    grant: AccessGrant;
    browserSessionId: string;
  }> {
    const workspaceId = context.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(context, deps, workspaceId, permission);
    return {
      workspaceId,
      grant,
      browserSessionId: requireUuidParam(context, "browserSessionId"),
    };
  }

  async function cachedBrowserPlacement(
    record: BrowserSessionControlRecord,
  ): Promise<BrowserPlacement | null> {
    const binding = record.session.controller;
    const sandboxGroupId = record.controllerHostSandboxGroupId;
    if (!binding || !sandboxGroupId) return null;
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
      controllerHostSandboxGroupId: sandboxGroupId,
      placementInstanceId: binding.placementInstanceId,
      session: controllerOnlySession(lease.controllerDataPlaneUrl),
      lease,
      transport:
        record.session.placement.kind === "external_provider"
          ? externalBrowserTransport(deps, record.session.placement)
          : { kind: "managed" },
    };
  }

  async function cacheBrowserControllerPlacement(
    grant: AccessGrant,
    workspaceId: string,
    placement: BrowserPlacement,
  ): Promise<BrowserPlacement> {
    const sandboxGroupId = placement.controllerHostSandboxGroupId;
    if (
      !sandboxGroupId ||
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
      sandboxGroupId,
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

  return {
    interactionSecrets,
    channelServices,
    withBrowserPlacement,
    browserRoutePreamble,
    cachedBrowserPlacement,
    cacheBrowserControllerPlacement,
  };
}

export type BrowserPlacements = ReturnType<typeof createBrowserPlacements>;

function externalBrowserTransport(
  deps: ApiRouteDeps,
  placement: Extract<InteractionPlacement, { kind: "external_provider" }>,
): PlacementBrowserTransport {
  if (placement.placementId !== "default") {
    throw new BrowserControlUnsupportedError(
      "only the configured default external browser placement is available",
    );
  }
  if (placement.providerId === "browserbase") {
    if (!deps.settings.browserbaseApiKey) {
      throw new HTTPException(503, {
        message: "Browserbase browser placement is not configured",
      });
    }
    return {
      kind: "external_provider",
      providerId: "browserbase",
      placementId: placement.placementId,
      authority: { apiKey: deps.settings.browserbaseApiKey },
    };
  }
  if (placement.providerId === "kernel") {
    if (!deps.settings.kernelApiKey) {
      throw new HTTPException(503, {
        message: "Kernel browser placement is not configured",
      });
    }
    return {
      kind: "external_provider",
      providerId: "kernel",
      placementId: placement.placementId,
      authority: {
        apiKey: deps.settings.kernelApiKey,
        ...(deps.settings.kernelEndpoint ? { endpoint: deps.settings.kernelEndpoint } : {}),
      },
      timeoutSeconds: deps.settings.kernelBrowserTimeoutSeconds,
      stealth: deps.settings.kernelBrowserStealth,
    };
  }
  throw new BrowserControlUnsupportedError(
    `external browser provider ${placement.providerId} is not supported`,
  );
}

export async function ensureLinkedComputerController(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  browser: BrowserSessionValue,
  placement: BrowserPlacement,
  client: BrowserControlClient,
): Promise<{ computerSessionId: string; controllerGeneration: string } | null> {
  if (!browser.linkedComputerSessionId) return null;
  const record = await getComputerSessionControlRecord(deps.db, {
    accountId: grant.accountId,
    workspaceId: browser.workspaceId,
    computerSessionId: browser.linkedComputerSessionId,
  });
  if (
    record.session.lifecycle !== "active" ||
    !record.session.controller ||
    !sameInteractionPlacement(record.session.placement, browser.placement) ||
    record.session.controller.placementInstanceId !== placement.placementInstanceId
  ) {
    throw new BrowserSessionStateError(
      "Linked ComputerSession is not active on the browser placement",
    );
  }
  const reference = {
    computerSessionId: record.session.id,
    controllerGeneration: record.session.controller.controllerGeneration,
  };
  const tokens = deriveComputerSessionControllerTokens({
    rootSecret: browserAuthorityRoot(deps),
    accountId: grant.accountId,
    workspaceId: browser.workspaceId,
    placement: record.session.placement,
    placementInstanceId: placement.placementInstanceId,
    computerSessionId: record.session.id,
    controllerGeneration: record.session.controller.controllerGeneration,
    tokenGeneration: record.tokenGeneration,
  });
  const sessionClient = client.computerSessionClient({ reference, ...tokens });
  try {
    await sessionClient.heartbeat();
  } catch (error) {
    if (!isMissingLinkedComputerControllerSession(error)) throw error;
    await client.createComputerSession({
      cursorIdentity: await computerCursorIdentity(
        deps,
        grant,
        await getSession(deps.db, browser.workspaceId, record.sourceSessionId).then((session) => {
          if (!session) throw new BrowserSessionStateError("Associated session not found");
          return session;
        }),
      ),
      ...reference,
      tokenGeneration: record.tokenGeneration,
      ...tokens,
    });
  }
  return reference;
}

function isMissingLinkedComputerControllerSession(error: unknown): boolean {
  if (!(error instanceof BrowserControlRequestError)) return false;
  if (error.status === 401 && error.error.code === "permission_denied") return true;
  return (
    error.status === 404 &&
    error.error.code === "resource_not_found" &&
    ["computer session not found", "computer session is not active"].includes(error.error.message)
  );
}

function assertPlacementInstance(expected: string | null, actual: string): void {
  if (expected !== null && expected !== actual) {
    throw new BrowserSessionStateError("BrowserSession placement instance changed", {
      rejectionReason: "controller_stale",
    });
  }
}

/** End keeps the original controller token fence so a later Chrome generation
 *  can still dispose the stale browserd session. */
function attachedEndPlacementInstanceId(
  operation: ChannelAOperation,
  expectedPlacementInstanceId: string | null,
  liveGeneration: string,
): string {
  if (operation === "browser.end" && expectedPlacementInstanceId) {
    return expectedPlacementInstanceId;
  }
  assertPlacementInstance(expectedPlacementInstanceId, liveGeneration);
  return liveGeneration;
}

type AttachedBrowserUnavailableReason =
  | "disconnected"
  | "machine_unavailable"
  | "no_workspace_root";

/** A user's own attached browser could not be reached for an operation an
 *  agent or person asked for. */
function recordAttachedBrowserUnavailable(
  observability: ApiRouteDeps["observability"],
  reason: AttachedBrowserUnavailableReason,
): void {
  try {
    observability?.incrementCounter({
      name: "opengeni_attached_browser_unavailable_total",
      help: "Browser operations refused because the user's attached browser (or its machine) was unreachable, by closed reason.",
      labels: { reason },
    });
  } catch {
    // Telemetry never changes the refusal.
  }
}
