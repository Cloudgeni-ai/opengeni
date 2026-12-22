import type { z } from "zod";
import { parseRequestBody } from "../http/request-body";
import { attachedBrowserUnavailableError, attachedBrowserViewer } from "../attached-browser-viewer";
import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import { computerCursorIdentity } from "./computer-cursor-identity";
import {
  agentCallerSessionId,
  connectedInteractionRouteSession,
} from "../connected-interaction-route";
import {
  sandboxComputePolicy,
  resolveFirstPartyDelegationSecret,
  resolveStreamTokenSecret,
  sandboxWarmRateMicrosPerSecond,
} from "@opengeni/config";
import {
  sandboxActingPerson,
  sandboxComputeRefusal,
  sandboxComputeStandingFallbackObserver,
} from "../sandbox/compute-bounds";
import {
  BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX,
  BROWSER_CONTROL_PORT,
  COMPUTER_CONTROL_WEBSOCKET_PROTOCOL,
  ComputerNativeCommand,
  ComputerNativeCallRequest,
  ComputerActionCommand,
  computerActionSecretTexts,
  ComputerActionRequest,
  ComputerSessionAttachment,
  ComputerSessionAttachmentRequest,
  ComputerSessionHeartbeatResponse,
  ComputerSessionInputPosture,
  ComputerSessionLifecycleRequest,
  ComputerSessionListResponse,
  ComputerSessionMutationResponse,
  ComputerTargetListResponse,
  CreateComputerSessionRequest,
  InteractionActor,
  INTERACTION_PROTOCOL_VERSION,
  type AccessGrant,
  type ComputerSession as ComputerSessionValue,
  type CreateComputerSessionRequest as CreateComputerSessionRequestValue,
  type InteractionPlacement,
  type Session,
  type SessionAuthorizationOperation,
} from "@opengeni/contracts";
import {
  getSessionAuthorityEpoch,
  acquireLease,
  activateComputerSession,
  AttachedBrowserDeviceNotFoundError,
  completeComputerSessionEnd,
  ComputerSessionNotFoundError,
  ComputerSessionOperationConflictError,
  ComputerSessionStateError,
  SandboxPaidComputeAdmissionError,
  dispatchComputerSessionOperation,
  failComputerSessionOperation,
  findComputerSessionControlRecordByOperation,
  getAttachedBrowserDevice,
  getComputerSessionControlRecord,
  getLiveEnrollmentConnection,
  getSession,
  interactionControllerGone,
  listComputerSessions,
  prepareComputerSessionCreate,
  prepareComputerSessionEnd,
  releaseLeaseHolder,
  readLease,
  recordLeaseControllerDataPlaneUrl,
  readActiveSandbox,
  touchComputerSessionController,
  type ComputerSessionControlRecord,
  type EnrollmentRecord,
  type LeaseSnapshot,
} from "@opengeni/db";
import {
  hasPermission,
  requireAccessGrant,
  requireSessionAuthorization,
  withSessionAuthorizationReadReuse,
  relayConfigFromSettings,
  resolveChannelAMachineConnection,
  getChannelAMachineSandbox,
  resolveSessionSandboxRuntime,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  BrowserControlClient,
  BrowserControlProtocolError,
  BrowserControlRequestError,
  BrowserControlServerError,
  BrowserControlServerUnsupportedError,
  BrowserControlTransportError,
  BrowserControlUnsupportedError,
  ComputerFrameEvidenceMismatchError,
  buildSelfhostedBackendSession,
  buildStreamUrl,
  exposedPortEndpointFromUrl,
  mintStreamToken,
  NatsControlRpc,
  NatsOpStreamTransport,
  provisionBrowserControlClient,
  validateComputerControlFrameEvidence,
  renewSandboxProviderExpiration,
  type BrowserControlPlacementSession,
  type ComputerControlFrame,
  type ControllerRequestTracker,
  type ExpectedComputerFrameEvidence,
} from "@opengeni/runtime/sandbox";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  deriveBrowserControllerAdminToken,
  deriveComputerSessionControllerTokens,
  deriveComputerViewGrantToken,
} from "../browser-controller-authority";
import {
  recordSourcePlacementMove,
  retireFormerPlacementControllers,
  retireSourceFormerPlacements,
} from "../former-placement-retirement";
import { connectedMachineComputerAccessError } from "../connected-machine-computer-access";
import {
  captureZoomedComputerFrame,
  parseComputerFrameRegionQuery,
  parseComputerFrameSizeQuery,
  translateZoomedComputerAction,
} from "../computer-frame-zoom";
import {
  controllerCacheAllowsHostFetch,
  controllerCachedUrlIsUsable,
  controllerHasCacheableDataPlane,
  withCachedController,
} from "../controller-data-plane";
import {
  filterInteractionSessionsForGrant,
  parseInteractionSessionListQuery,
} from "../interaction-agent-access";
import { withInteractionHolderHeartbeat } from "../interaction-holder-heartbeat";
import { validateInteractionRequestOrigin } from "../http/cors";
import { requireInteractionAttachmentAccess } from "../http/interaction-attachment";
import { withoutRequestIdleTimeout } from "../http/request-idle-timeout";
import { ApiHttpError } from "../http/api-error";
import {
  interactionActionDeadlineApiError,
  interactionControlApiError,
  interactionControlRequestFor,
  type InteractionControlRequest,
  legacyInteractionCapacityError,
  legacyUnreadableWindowError,
} from "../http/interaction-control-error";
import {
  createInteractionFrameProxyAttachment,
  placementUsesInteractionFrameProxy,
} from "../interaction-frame-proxy";
import {
  observeComputerActionResult,
  observeComputerFrameEvidenceMismatch,
  observeLifecycleControllerFailure,
  observeLifecycleResult,
} from "../interaction-metrics";
import {
  withChannelA,
  withChannelARead,
  type ChannelAHandle,
  type ChannelAOperation,
} from "../sandbox/channel-a";
import { USER_CONTENT_SECURITY_HEADERS } from "../http/user-content";
import {
  activeRouteUnavailableError,
  wrongInteractionPlacementMessage,
  wrongPlacementInsteadOfOffline,
} from "./interaction-placement-message";
import {
  collectStringsDeep,
  resolveInteractionSecretValues,
  type InteractionSecretsPort,
} from "../interaction-secrets";
import { requirePlacementAcceptsSecretValues } from "../interaction-agent-version";

type ComputerPlacement = {
  placement: InteractionPlacement;
  placementInstanceId: string;
  session: BrowserControlPlacementSession;
  lease: LeaseSnapshot | null;
  /** Current placement consent, separate from passive viewing authority. */
  screenControlAllowed?: boolean;
  /** Where an attached device's Chrome profile is stored: its machine's
   *  enrollment workspace, which can be another workspace. */
  attachedDeviceWorkspaceId?: string;
  /** Run each controller request under the API-direct request that reached
   *  this placement (`ChannelAHandle.trackControllerRequest`). */
  trackControllerRequest?: ControllerRequestTracker;
};

/** Bind controller requests to the API-direct request that reached this
 *  placement: refused once it stops, and its holder stays while one is in
 *  flight. */
function controllerRequestTracking(placement: ComputerPlacement): {
  trackRequest?: ControllerRequestTracker;
} {
  return placement.trackControllerRequest ? { trackRequest: placement.trackControllerRequest } : {};
}

type ActiveComputerControllerCallback<T> = (input: {
  client: BrowserControlClient;
  sessionClient: ReturnType<BrowserControlClient["computerSessionClient"]>;
  record: ComputerSessionControlRecord;
  binding: NonNullable<ComputerSessionControlRecord["session"]["controller"]>;
  placement: ComputerPlacement;
}) => Promise<T>;

const MODEL_COMPUTER_FRAME_MAX_BYTES = 256 * 1024;
const MODEL_COMPUTER_FRAME_ATTEMPTS = [
  { format: "jpeg", quality: 55, maxWidth: 1_024, maxHeight: 768 },
  { format: "jpeg", quality: 30, maxWidth: 640, maxHeight: 480 },
] as const;

type ComputerFrameCaptureClient = {
  capture(
    targetId: string,
    options: {
      format?: "jpeg" | "png";
      quality?: number;
      maxWidth?: number;
      maxHeight?: number;
    },
  ): Promise<ComputerControlFrame>;
};

export function validateComputerFrameForApi(
  frame: Pick<ComputerControlFrame, "data" | "mediaType" | "metadataHeader">,
  expected: ExpectedComputerFrameEvidence,
): ComputerControlFrame {
  return validateComputerControlFrameEvidence(frame, expected);
}

export async function captureModelComputerFrame(
  sessionClient: ComputerFrameCaptureClient,
  expected: ExpectedComputerFrameEvidence,
): Promise<ComputerControlFrame> {
  for (const options of MODEL_COMPUTER_FRAME_ATTEMPTS) {
    const captured = validateComputerFrameForApi(
      await sessionClient.capture(expected.targetId, options),
      expected,
    );
    const fitted = await fitModelComputerFrame(captured, expected, options.quality);
    if (fitted) return fitted;
  }
  throw new ApiHttpError(422, {
    code: "limit_exceeded",
    message:
      "This screen image stays too large for the model even after compression. Observe a smaller window instead.",
    retryable: false,
    outcomeUnknown: false,
  });
}

/** Some adapters (for example CUA) only produce PNG, which ignores the JPEG
 * request and can exceed the model bound on photographic content. Re-encode
 * the exact same pixels as JPEG: frame identity and dimensions are unchanged,
 * so pointer coordinates bound to this frame stay valid. */
async function fitModelComputerFrame(
  frame: ComputerControlFrame,
  expected: ExpectedComputerFrameEvidence,
  quality: number,
): Promise<ComputerControlFrame | null> {
  if (frame.data.byteLength <= MODEL_COMPUTER_FRAME_MAX_BYTES) return frame;
  if (frame.mediaType !== "image/png") return null;
  const jpeg = await sharp(frame.data, { limitInputPixels: 4_096 * 4_096, failOn: "error" })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality })
    .toBuffer({ resolveWithObject: true });
  if (
    jpeg.info.width !== frame.metadata.width ||
    jpeg.info.height !== frame.metadata.height ||
    jpeg.data.byteLength > MODEL_COMPUTER_FRAME_MAX_BYTES
  ) {
    return null;
  }
  const data = new Uint8Array(jpeg.data);
  const metadataHeader = Buffer.from(
    JSON.stringify({
      ...frame.metadata,
      mediaType: "image/jpeg",
      sha256: createHash("sha256").update(data).digest("hex"),
    }),
  ).toString("base64url");
  return validateComputerFrameForApi({ data, mediaType: "image/jpeg", metadataHeader }, expected);
}

/** One validated screen frame, served as sandboxed, non-embeddable user content. */
export function computerScreenshotResponse(
  frame: Pick<ComputerControlFrame, "data" | "mediaType" | "metadataHeader">,
): Response {
  // Copy exactly the image bytes: a Node Buffer view may share a larger
  // backing allocation, which `.slice().buffer` would expose whole.
  return new Response(new Uint8Array(frame.data).buffer, {
    status: 200,
    headers: {
      "cache-control": "no-store",
      "content-type": frame.mediaType,
      "x-opengeni-computer-frame": frame.metadataHeader,
      ...USER_CONTENT_SECURITY_HEADERS,
    },
  });
}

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

/** Resolves which machine runs a computer session and reaches its controller there. */
function createComputerPlacements(deps: ApiRouteDeps) {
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
              throw new ComputerSessionStateError("ComputerSession home placement fence changed");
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

type ComputerPlacements = ReturnType<typeof createComputerPlacements>;

/** Runs work against a session's live controller. */
function createActiveComputerControllers(deps: ApiRouteDeps, placements: ComputerPlacements) {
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
        throw new ComputerSessionStateError("ComputerSession is not active");
      }
      const binding = record.session.controller;
      const admitted = await touchComputerSessionController(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        computerSessionId,
        controllerGeneration: binding.controllerGeneration,
      });
      if (!admitted) {
        throw new ComputerSessionStateError("ComputerSession controller authority changed");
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

type ActiveComputerControllers = ReturnType<typeof createActiveComputerControllers>;

function registerComputerCollectionRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: ComputerPlacements,
): void {
  const { withComputerPlacement, cacheComputerControllerPlacement, releaseInteractionHolder } =
    placements;
  app.get("/v1/workspaces/:workspaceId/computer-sessions", async (context) => {
    const workspaceId = context.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:read");
    // Reading a list changes nothing. A Desktop, and a browser that shares its
    // controller, on a machine its chat has moved away from keeps running
    // there, so the chat can move back and continue; only its End retires it.
    const listed = await listComputerSessions(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      ...parseInteractionSessionListQuery(context.req.query()),
    });
    return context.json(
      ComputerSessionListResponse.parse({
        ...listed,
        sessions: await filterInteractionSessionsForGrant(deps, grant, listed.sessions),
      }),
    );
  });

  app.get("/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId", async (context) => {
    const workspaceId = context.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:read");
    const computerSessionId = requireUuidParam(context, "computerSessionId");
    try {
      const record = await getComputerSessionControlRecord(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        computerSessionId,
      });
      await authorizeSourceSession(deps, grant, record.sourceSessionId, "session.read");
      return context.json(record.session);
    } catch (error) {
      throw computerRouteError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/computer-sessions", async (context) => {
    const workspaceId = context.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:control");
    const request = await parseJsonBody(context, CreateComputerSessionRequest);
    const startedAtMs = performance.now();
    await authorizeSourceSession(deps, grant, request.sessionId, "session.control");
    const origin = requestOrigin(context, deps.settings);
    const authority = controllerAuthorityRoot(deps);
    let prepared: Awaited<ReturnType<typeof prepareComputerSessionCreate>> | null = null;

    try {
      const existing = await findComputerSessionControlRecordByOperation(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        operationId: request.operationId,
      });
      if (existing && existing.sourceSessionId !== request.sessionId) {
        throw new ComputerSessionOperationConflictError(
          "ComputerSession create operation belongs to another source session",
        );
      }
      if (existing) assertCreateReplay(request, existing.session);
      prepared = existing
        ? await prepareComputerSessionCreate(
            deps.db,
            computerCreateInput(grant, workspaceId, request, existing.session.placement),
          )
        : null;
      if (prepared && isTerminalOperation(prepared.operation.state)) {
        const parsed = ComputerSessionMutationResponse.parse(prepared);
        observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
        return context.json(parsed, 200);
      }

      const sourceSession = await requireSourceSession(deps, workspaceId, request.sessionId);
      const response = await withComputerPlacement(
        sourceSession,
        grant,
        existing?.session.placement ?? request.placement ?? null,
        existing?.deviceWorkspaceId ?? null,
        existing?.session.controller?.placementInstanceId ?? null,
        "computer.create",
        context.req.raw.signal,
        async (placement) => {
          if (!prepared) {
            prepared = await prepareComputerSessionCreate(
              deps.db,
              computerCreateInput(
                grant,
                workspaceId,
                request,
                placement.placement,
                placement.attachedDeviceWorkspaceId,
              ),
            );
          }
          if (isTerminalOperation(prepared.operation.state)) return prepared;

          const interactionHeld = await ensureInteractionHolder(
            grant,
            sourceSession,
            prepared.session.id,
            placement,
            context.req.raw.signal,
          );
          const record = await ensureDispatchedGeneration(
            grant,
            workspaceId,
            prepared.session.id,
            request.operationId,
            placement.placementInstanceId,
          ).catch(async (error: unknown) => {
            if (interactionHeld) {
              await releaseInteractionHolder(
                grant,
                workspaceId,
                prepared!.session.id,
                placement.placement,
              ).catch(() => undefined);
            }
            throw error;
          });
          const preparedSession = prepared.session;
          const controllerGeneration = requireOperationGeneration(record);
          const adminToken = deriveBrowserControllerAdminToken({
            rootSecret: authority,
            accountId: grant.accountId,
            workspaceId,
            placement: placement.placement,
            placementInstanceId: placement.placementInstanceId,
          });
          const tokens = deriveComputerSessionControllerTokens({
            rootSecret: authority,
            accountId: grant.accountId,
            workspaceId,
            computerSessionId: prepared.session.id,
            placement: placement.placement,
            placementInstanceId: placement.placementInstanceId,
            controllerGeneration,
            tokenGeneration: record.tokenGeneration,
          });
          let physical;
          try {
            // The heartbeat covers everything after dispatch, including
            // provisioning the controller, so a slow machine never lets the
            // transition expire while this request is still working on it.
            physical = await withInteractionHolderHeartbeat(
              deps,
              {
                grant,
                workspaceId,
                sandboxGroupId:
                  placement.placement.kind === "sandbox_group"
                    ? placement.placement.sandboxGroupId
                    : null,
                holderId: interactionHolderId(preparedSession.id),
                operationId: request.operationId,
                resourceId: preparedSession.id,
                controllerGeneration,
              },
              async () =>
                await withComputerCreationController(
                  grant,
                  workspaceId,
                  placement,
                  adminToken,
                  origin,
                  async (client) =>
                    await client.createComputerSession({
                      computerSessionId: preparedSession.id,
                      cursorIdentity: await computerCursorIdentity(deps, grant, sourceSession),
                      controllerGeneration,
                      tokenGeneration: record.tokenGeneration,
                      ...tokens,
                    }),
                ),
            );
            await cacheComputerControllerPlacement(grant, workspaceId, placement).catch(
              () => placement,
            );
          } catch (error) {
            const retryableRequestFailure =
              error instanceof BrowserControlRequestError &&
              error.retryable &&
              error.error.code !== "machine_locked";
            const outcomeUnknown =
              error instanceof BrowserControlProtocolError ||
              error instanceof BrowserControlTransportError ||
              isAbort(error);
            const rethrowAfterFailure =
              error instanceof BrowserControlTransportError ||
              retryableRequestFailure ||
              isAbort(error);
            const failed = await failComputerSessionOperation(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              operationId: request.operationId,
              computerSessionId: preparedSession.id,
              ...(outcomeUnknown ? { state: "outcome_unknown" as const } : {}),
              error: interactionFailure(error),
            });
            if (interactionHeld && !outcomeUnknown) {
              await releaseInteractionHolder(
                grant,
                workspaceId,
                prepared.session.id,
                placement.placement,
              ).catch(() => undefined);
            }
            if (rethrowAfterFailure) throw error;
            observeLifecycleControllerFailure(deps.observability, "computer.create", error);
            return failed;
          }
          // These facts come from the physical adapter after its native helper
          // and seat are live. The API never guesses a platform or display.
          return await activateComputerSession(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            operationId: request.operationId,
            computerSessionId: preparedSession.id,
            controller: {
              controllerId: "opengeni-browserd",
              controllerGeneration,
              placementInstanceId: placement.placementInstanceId,
            },
            platform: physical.platform,
            adapter: physical.adapter,
            seatId: physical.seatId,
            displayId: physical.displayId,
            capabilities: physical.capabilities,
          });
        },
      );
      const parsed = ComputerSessionMutationResponse.parse(response);
      observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
      return context.json(
        parsed,
        parsed.operation.state === "completed" && !parsed.operation.replayed ? 201 : 200,
      );
    } catch (error) {
      if (prepared) {
        // A concurrent dispatch owns its exact binding, even if this request's
        // placement failed. Settle only the still-undispatched create receipt.
        await failComputerSessionOperation(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          operationId: request.operationId,
          computerSessionId: prepared.session.id,
          onlyIfPreparedCreate: true,
          error: interactionFailure(error),
        }).catch(() => undefined);
      }
      throw computerRouteError(error, "open");
    }
  });

  async function withComputerCreationController<T>(
    grant: AccessGrant,
    workspaceId: string,
    placement: ComputerPlacement,
    adminToken: string,
    origin: string | null,
    operation: (client: BrowserControlClient) => Promise<T>,
  ): Promise<T> {
    const cachedUrl = placement.lease?.controllerDataPlaneUrl;
    const sandboxGroupId =
      placement.placement.kind === "sandbox_group" ? placement.placement.sandboxGroupId : null;
    return await withCachedController({
      cachedUrl:
        sandboxGroupId && cachedUrl && controllerCachedUrlIsUsable(cachedUrl) ? cachedUrl : null,
      createCachedClient: (url) =>
        new BrowserControlClient(controllerOnlySession(url), {
          adminToken,
          ...controllerRequestTracking(placement),
        }),
      prepareCachedClient: async (client) => {
        if (origin) await client.addAllowedOrigins([origin]);
      },
      invalidateCachedUrl: async () => {
        if (!sandboxGroupId || !placement.lease) return;
        await recordLeaseControllerDataPlaneUrl(deps.db, {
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
          nativeAuthority: nativeControllerAuthority(workspaceId, placement),
          ...(origin ? { allowedOrigins: [origin] } : {}),
          ...controllerRequestTracking(placement),
        });
        return client;
      },
      use: operation,
    });
  }

  async function ensureInteractionHolder(
    grant: AccessGrant,
    sourceSession: Session,
    computerSessionId: string,
    placement: ComputerPlacement,
    waitSignal: AbortSignal,
  ): Promise<boolean> {
    if (placement.placement.kind !== "sandbox_group") return false;
    if (!placement.lease?.instanceId) {
      throw new ComputerSessionStateError("ComputerSession lease placement is unavailable");
    }
    const sandboxRuntime = await resolveSessionSandboxRuntime(
      deps.db,
      deps.settings,
      sourceSession,
      { grant },
    );
    const acquired = await acquireLease(deps.db, {
      accountId: grant.accountId,
      workspaceId: sourceSession.workspaceId,
      sandboxGroupId: placement.placement.sandboxGroupId,
      kind: "interaction",
      holderId: interactionHolderId(computerSessionId),
      subjectId: sourceSession.id,
      backend: placement.lease.backend,
      warmBilling: {
        mode: deps.settings.sandboxWarmBillingMode,
        rateMicrosPerSecond: sandboxWarmRateMicrosPerSecond(deps.settings, placement.lease.backend),
      },
      os: placement.lease.os,
      image: sandboxRuntime.image,
      imagePolicy: "new_creates_only",
      rigVersionId: sourceSession.rigVersionId,
      leaseTtlMs: deps.settings.sandboxLeaseTtlMs,
      expectedEpoch: placement.lease.leaseEpoch,
      // The plan's compute bounds apply to a computer session's box like any
      // other holder's (a held or denied organization, a spent daily budget).
      computePolicy: sandboxComputePolicy(deps.settings),
      actingSubjectId: sandboxActingPerson(grant.subjectId),
      onComputeStandingFallback: sandboxComputeStandingFallbackObserver(deps.observability),
      waitSignal,
    }).catch((error: unknown) => {
      throw sandboxComputeRefusal(error) ?? error;
    });
    if (acquired.role === "blocked" || acquired.role === "fenced") {
      throw new ComputerSessionStateError("ComputerSession placement is transitioning; retry");
    }
    if (
      acquired.role === "spawner" ||
      acquired.lease.leaseEpoch !== placement.lease.leaseEpoch ||
      acquired.lease.instanceId !== placement.placementInstanceId
    ) {
      await releaseInteractionHolder(
        grant,
        sourceSession.workspaceId,
        computerSessionId,
        placement.placement,
      ).catch(() => undefined);
      throw new ComputerSessionStateError("ComputerSession placement fence changed; retry");
    }
    await renewSandboxProviderExpiration({
      backend: acquired.lease.backend as ApiRouteDeps["settings"]["sandboxBackend"],
      settings: deps.settings,
      instanceId: acquired.lease.instanceId,
    }).catch(() => false);
    return true;
  }

  async function ensureDispatchedGeneration(
    grant: AccessGrant,
    workspaceId: string,
    computerSessionId: string,
    operationId: string,
    placementInstanceId: string,
  ): Promise<ComputerSessionControlRecord> {
    let record = await getComputerSessionControlRecord(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      computerSessionId,
      operationId,
    });
    if (record.operation?.state === "prepared") {
      const controllerGeneration = randomUUID();
      try {
        await dispatchComputerSessionOperation(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          operationId,
          computerSessionId,
          controllerGeneration,
          controller: {
            controllerId: "opengeni-browserd",
            controllerGeneration,
            placementInstanceId,
          },
        });
      } catch (error) {
        if (!(error instanceof ComputerSessionOperationConflictError)) throw error;
      }
      record = await getComputerSessionControlRecord(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        computerSessionId,
        operationId,
      });
    }
    if (record.operation?.state !== "dispatched") {
      throw new ComputerSessionStateError("ComputerSession create operation is not dispatchable");
    }
    if (
      !record.session.controller ||
      record.session.controller.controllerGeneration !== record.operation.controllerGeneration ||
      record.session.controller.placementInstanceId !== placementInstanceId
    ) {
      throw new ComputerSessionOperationConflictError(
        "ComputerSession dispatch controller binding is inconsistent",
      );
    }
    return record;
  }
}

function registerComputerTargetRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: ComputerPlacements,
  controllers: ActiveComputerControllers,
): void {
  const { authorizeHumanFrameInput, routePreamble } = placements;
  const { withActiveComputerController } = controllers;
  app.get(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/input-posture",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:read",
      );
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.read",
        "computer.read",
        async ({ record, binding, placement }) =>
          ComputerSessionInputPosture.parse({
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
            inputAllowed: await authorizeHumanFrameInput(grant, record, placement),
          }),
        false,
      );
      context.header("cache-control", "no-store");
      return context.json(result);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/targets",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:read",
      );
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.read",
        "computer.read",
        async ({ sessionClient, binding }) =>
          ComputerTargetListResponse.parse({
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
            targets: await sessionClient.listTargets(),
          }),
      );
      return context.json(result);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/targets/:targetId/observation",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:read",
      );
      const targetId = requireOpaqueParam(context, "targetId");
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.read",
        "computer.read",
        async ({ sessionClient }) => await sessionClient.observe(targetId),
      );
      return context.json(result);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/targets/:targetId/screenshot",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:read",
      );
      const targetId = requireOpaqueParam(context, "targetId");
      const region = parseComputerFrameRegionQuery(context.req.query("region"));
      const regionFrame = region
        ? parseComputerFrameSizeQuery(context.req.query("regionFrame"))
        : null;
      const frame = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.read",
        "computer.read",
        async ({ sessionClient, binding }) => {
          const expected = {
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
            targetId,
          };
          try {
            return region
              ? await captureZoomedComputerFrame(
                  sessionClient,
                  targetId,
                  region,
                  regionFrame,
                  MODEL_COMPUTER_FRAME_MAX_BYTES,
                  (captured) => validateComputerFrameForApi(captured, expected),
                )
              : await captureModelComputerFrame(sessionClient, expected);
          } catch (error) {
            if (error instanceof ComputerFrameEvidenceMismatchError) {
              observeComputerFrameEvidenceMismatch(deps.observability, error.reason);
            }
            throw error;
          }
        },
      );
      return computerScreenshotResponse(frame);
    },
  );
}

function registerComputerActionRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  options: { interactionSecrets?: InteractionSecretsPort | null },
  placements: ComputerPlacements,
  controllers: ActiveComputerControllers,
): void {
  const { routePreamble } = placements;
  const { withActiveComputerController } = controllers;
  const interactionSecrets = options.interactionSecrets ?? null;

  app.get(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/clipboard",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:read",
      );
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.read",
        "computer.read",
        async ({ sessionClient }) => await sessionClient.readClipboard(),
      );
      return context.json(result);
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/native-calls",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:control",
      );
      if (grant.principalKind === "agent_attempt") {
        const selected = grant.metadata?.firstPartyMcpTools;
        if (!Array.isArray(selected) || !selected.includes("computer_act"))
          throw new HTTPException(403, {
            message: "Computer control is not selected for this attempt",
          });
      }
      const request = await parseJsonBody(context, ComputerNativeCallRequest);
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.control",
        "computer.action",
        async ({ sessionClient, binding, record }) => {
          if (
            record.session.placement.kind === "sandbox_group" &&
            deps.settings.sandboxDesktopInteractive === false &&
            grant.principalKind !== "agent_attempt"
          )
            throw new HTTPException(403, { message: "Human desktop input is disabled" });
          const commandFields = {
            ...request,
            protocolVersion: INTERACTION_PROTOCOL_VERSION,
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
            targetId: null,
            actor: interactionActorForGrant(grant),
          };
          ComputerNativeCommand.parse(commandFields);
          const secretValues = await resolveInteractionSecretValues({
            port: interactionSecrets,
            grant,
            texts: collectStringsDeep(request.arguments),
            use: { surface: "desktop", toolName: request.tool, operationId: request.operationId },
            beforeResolve: requirePlacementAcceptsSecretValues(
              deps.db,
              grant,
              workspaceId,
              record.session.placement,
            ),
          });
          return await sessionClient.nativeCall(
            ComputerNativeCommand.parse({
              ...commandFields,
              ...(secretValues === undefined ? {} : { secretValues }),
            }),
          );
        },
      );
      return context.json(result);
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/actions",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:control",
      );
      const request = await parseJsonBody(context, ComputerActionRequest);
      const startedAtMs = performance.now();
      // The response waits for the whole batch, which may outlast the
      // server's idle timeout.
      const result = await withoutRequestIdleTimeout(
        context,
        async () =>
          await withActiveComputerController(
            context,
            grant,
            workspaceId,
            computerSessionId,
            "session.control",
            "computer.action",
            async ({ sessionClient, binding, record }) => {
              if (
                record.session.placement.kind === "sandbox_group" &&
                deps.settings.sandboxDesktopInteractive === false &&
                grant.principalKind !== "agent_attempt"
              ) {
                throw new HTTPException(403, { message: "Human desktop input is disabled" });
              }
              // A pointer action on a zoomed frame acts on the native frame
              // the zoom was cut from, in that frame's pixels.
              const translated = translateZoomedComputerAction({
                expectedFrameId: request.expectedFrameId,
                action: request.action,
              });
              const commandFields = {
                protocolVersion: INTERACTION_PROTOCOL_VERSION,
                operationId: request.operationId,
                computerSessionId,
                controllerGeneration: binding.controllerGeneration,
                targetId: request.targetId,
                expectedTargetGeneration: request.expectedTargetGeneration,
                expectedObservationId: request.expectedObservationId,
                expectedFrameId: translated.expectedFrameId,
                actor: interactionActorForGrant(grant),
                action: translated.action,
              };
              ComputerActionCommand.parse(commandFields);
              const secretValues = await resolveInteractionSecretValues({
                port: interactionSecrets,
                grant,
                texts: computerActionSecretTexts(request.action),
                use: {
                  surface: "desktop",
                  toolName: "computer_act",
                  operationId: request.operationId,
                },
                beforeResolve: requirePlacementAcceptsSecretValues(
                  deps.db,
                  grant,
                  workspaceId,
                  record.session.placement,
                ),
              });
              return await sessionClient.action(
                ComputerActionCommand.parse({
                  ...commandFields,
                  ...(secretValues === undefined ? {} : { secretValues }),
                }),
              );
            },
          ),
      );
      observeComputerActionResult(deps.observability, startedAtMs, request, result, context);
      return context.json(result);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/operations/:operationId",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:read",
      );
      const operationId = requireUuidParam(context, "operationId");
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.read",
        "computer.read",
        async ({ sessionClient }) => await sessionClient.receipt(operationId),
      );
      return context.json(result);
    },
  );
}

function registerComputerAttachmentRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: ComputerPlacements,
  controllers: ActiveComputerControllers,
): void {
  const { authorizeHumanFrameInput } = placements;
  const { withActiveComputerController } = controllers;
  app.post(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/attachments",
    async (context) => {
      const { workspaceId, grant, origin } = await requireInteractionAttachmentAccess(
        context,
        deps,
      );
      const computerSessionId = requireUuidParam(context, "computerSessionId");
      const request = await parseJsonBody(context, ComputerSessionAttachmentRequest);
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.viewer.read",
        "computer.attach",
        async ({ client, sessionClient, record, binding, placement }) => {
          if (origin) await client.addAllowedOrigins([origin]);
          const reference = {
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
          };
          const target = (await sessionClient.listTargets()).find(
            (candidate) => candidate.id === request.targetId,
          );
          if (!target) {
            throw new BrowserControlRequestError(404, {
              code: "target_not_found",
              message: "computer target does not exist",
              retryable: false,
            });
          }
          if (target.kind === "app") {
            throw new BrowserControlRequestError(409, {
              code: "unsupported",
              message:
                "application targets support semantic control but do not provide a visual stream; select a window or screen",
              retryable: false,
            });
          }
          const grantId = randomUUID();
          const expiresAt = new Date(Date.now() + request.expiresInSeconds * 1_000).toISOString();
          const token = deriveComputerViewGrantToken({
            rootSecret: controllerAuthorityRoot(deps),
            accountId: grant.accountId,
            workspaceId,
            placement: record.session.placement,
            placementInstanceId: placement.placementInstanceId,
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
            tokenGeneration: record.tokenGeneration,
            grantId,
            expiresAt,
          });
          // Keep the old strict-key request. Human input uses canonical
          // actions; this grant authorizes only the frame producer. An older
          // controller's reusable RFB bearer must stay behind the proxy.
          const viewGrant = await client.createComputerViewGrant(reference, {
            grantId,
            token,
            expiresAt,
          });
          const managedLinuxPlacement =
            record.session.placement.kind === "sandbox_group" &&
            record.session.platform === "linux";
          const inputAllowed = await authorizeHumanFrameInput(grant, record, placement);
          const relaySecret = placement.session.openComputerFrames
            ? resolveStreamTokenSecret(deps.settings)
            : null;
          if (placement.session.openComputerFrames && !relaySecret) {
            throw new BrowserControlUnsupportedError(
              "computer frame relay authority is unavailable",
            );
          }
          let relayed = null;
          try {
            relayed = await client.openRelayedComputerFrameStream({
              reference,
              targetId: request.targetId,
              viewToken: token,
              expiresAt,
              ...(request.stream ? { stream: request.stream } : {}),
            });
          } catch (error) {
            const publicFailure = interactionControlApiError(error, "computer", "live_view");
            console.error("computer frame relay open failed", {
              computerSessionId,
              targetId: request.targetId,
              failureCode: publicFailure?.details?.controlFailureCode ?? "unclassified",
              retryable: publicFailure?.retryable ?? false,
              outcomeUnknown: publicFailure?.outcomeUnknown ?? false,
              controlRequestId: publicFailure?.details?.controlRequestId ?? null,
            });
            throw error;
          }
          const stream = relayed
            ? await (async () => {
                // 0281: stamp the authenticated viewer subject and the live
                // session authority epoch into the relay stream token.
                const relayAuthorityEpoch = await getSessionAuthorityEpoch(deps.db, {
                  accountId: grant.accountId,
                  workspaceId,
                  sessionId: record.sourceSessionId,
                });
                if (relayAuthorityEpoch === null) {
                  throw new BrowserControlUnsupportedError(
                    "stream authority is unavailable for this session",
                  );
                }
                // The machine may be enrolled in another workspace than this
                // chat; the token is for its exact relay channel.
                const relayToken = await mintStreamToken(relaySecret!, {
                  workspaceId,
                  relayChannel: {
                    workspaceId: relayed.channel.workspaceId,
                    agentId: relayed.channel.agentId,
                    channelId: relayed.channel.channelId,
                  },
                  sessionId: record.sourceSessionId,
                  viewerId: grantId,
                  leaseEpoch: record.tokenGeneration,
                  port: relayed.channel.port,
                  ttlSeconds: request.expiresInSeconds,
                  subjectId: grant.subjectId,
                  authorityEpoch: relayAuthorityEpoch,
                });
                return {
                  kind: "relay" as const,
                  url: buildStreamUrl(relayed.endpoint),
                  token: relayToken,
                  channel: {
                    channelId: relayed.channel.channelId,
                    workspaceId: relayed.channel.workspaceId,
                    agentId: relayed.channel.agentId,
                    kind: 4 as const,
                    port: relayed.channel.port,
                  },
                };
              })()
            : await (async () => {
                const protocols = [
                  COMPUTER_CONTROL_WEBSOCKET_PROTOCOL,
                  `${BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX}${token}`,
                ];
                const upstreamUrl = await client.computerFrameStreamUrl(
                  reference,
                  request.targetId,
                  request.stream,
                );
                const attachment =
                  (!viewGrant.scopedRfbInput && managedLinuxPlacement) ||
                  placementUsesInteractionFrameProxy(placement.lease?.backend)
                    ? createInteractionFrameProxyAttachment({
                        requestUrl: context.req.url,
                        publicBaseUrl: deps.settings.publicBaseUrl,
                        webBaseUrl: deps.settings.webBaseUrl,
                        forwardedProto: context.req.header("x-forwarded-proto"),
                        forwardedHost:
                          context.req.header("x-forwarded-host") ?? context.req.header("host"),
                        rootSecret: controllerAuthorityRoot(deps),
                        upstreamUrl,
                        upstreamProtocols: protocols,
                        origin,
                        expiresAt,
                      })
                    : { url: upstreamUrl, protocols };
                return { kind: "direct_websocket" as const, ...attachment };
              })();
          return ComputerSessionAttachment.parse({
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
            targetId: request.targetId,
            inputAllowed,
            stream,
            expiresAt,
          });
        },
      );
      return context.json(result, 201);
    },
  );
}

function registerComputerLifecycleRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: ComputerPlacements,
  controllers: ActiveComputerControllers,
): void {
  const { channelServices, withComputerPlacement, releaseInteractionHolder, routePreamble } =
    placements;
  const { withActiveComputerController } = controllers;
  app.post(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/heartbeat",
    async (context) => {
      const { workspaceId, grant, computerSessionId } = await routePreamble(
        context,
        "sessions:read",
      );
      await parseEmptyJsonBody(context);
      const result = await withActiveComputerController(
        context,
        grant,
        workspaceId,
        computerSessionId,
        "session.read",
        "computer.read",
        async ({ sessionClient, binding }) => {
          await sessionClient.heartbeat();
          return ComputerSessionHeartbeatResponse.parse({
            computerSessionId,
            controllerGeneration: binding.controllerGeneration,
            alive: true,
          });
        },
        false,
      );
      return context.json(result);
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/end",
    async (context) => {
      const workspaceId = context.req.param("workspaceId") ?? "";
      const grant = await requireAccessGrant(context, deps, workspaceId, "sessions:control");
      const computerSessionId = requireUuidParam(context, "computerSessionId");
      const request = await parseJsonBody(context, ComputerSessionLifecycleRequest);
      const startedAtMs = performance.now();
      const origin = requestOrigin(context, deps.settings);
      try {
        let before = await getComputerSessionControlRecord(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          computerSessionId,
        });
        await authorizeSourceSession(deps, grant, before.sourceSessionId, "session.control");
        // Still live on a machine its task has since moved away from: record
        // the move now, so the retirement below ends it there in this call.
        if (
          before.session.lifecycle !== "lost" &&
          before.session.controller &&
          before.session.placement.kind === "connected_machine" &&
          (await recordSourcePlacementMove(channelServices, {
            grant,
            sourceSessionId: before.sourceSessionId,
            connectedSandboxId: before.session.placement.sandboxId,
          }))
        ) {
          before = await getComputerSessionControlRecord(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            computerSessionId,
          });
        }
        if (
          before.session.lifecycle === "lost" &&
          before.session.failureCode === "source_placement_changed" &&
          before.session.controller &&
          before.session.placement.kind === "connected_machine"
        ) {
          // The task moved away, so its route no longer reaches the machine
          // this Desktop controller still runs on. Stop it there first; the
          // end below then has no controller left to reach.
          const retirement = await retireFormerPlacementControllers(channelServices, {
            grant,
            sourceSessionId: before.sourceSessionId,
            connectedSandboxId: before.session.placement.sandboxId,
            browserSessionIds: [],
            computerSessionIds: [computerSessionId],
            origin,
            waitSignal: context.req.raw.signal,
          });
          if (retirement.remaining.length > 0) {
            throw new ComputerSessionStateError(
              "This computer session still runs on the Connected Machine its task moved away from, and that machine could not stop it now. Try again when the machine is online.",
            );
          }
          // The machine is reachable again: end anything else this task left
          // on it too, without making this request wait.
          void retireSourceFormerPlacements(channelServices, {
            grant,
            sourceSessionId: before.sourceSessionId,
            origin: null,
          });
        }
        if (before.session.controller) controllerAuthorityRoot(deps);
        const prepared = await prepareComputerSessionEnd(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          computerSessionId,
          operationId: request.operationId,
          actorSubjectId: grant.subjectId,
        });
        if (isTerminalOperation(prepared.operation.state)) {
          if (prepared.operation.state === "completed") {
            await releaseInteractionHolder(
              grant,
              workspaceId,
              computerSessionId,
              before.session.placement,
            ).catch(() => undefined);
          }
          const parsed = ComputerSessionMutationResponse.parse(prepared);
          observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
          return context.json(parsed, 200);
        }

        const record = await getComputerSessionControlRecord(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          computerSessionId,
          operationId: request.operationId,
        });
        const binding = record.session.controller;
        // A computer with no controller, or in a Chrome profile that can never
        // be reached again, ends here; completing under the bound generation
        // fences that controller off.
        if (
          !binding ||
          (record.session.placement?.kind === "attached_device" &&
            (await interactionControllerGone(
              deps.db,
              await attachedBrowserViewer(deps, grant, workspaceId),
              {
                ...record.session.placement,
                deviceWorkspaceId: record.deviceWorkspaceId,
                placementInstanceId: binding.placementInstanceId,
              },
            )))
        ) {
          const completed = await completeComputerSessionEnd(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            operationId: request.operationId,
            computerSessionId,
            expectedControllerGeneration: binding?.controllerGeneration ?? null,
          });
          await releaseInteractionHolder(
            grant,
            workspaceId,
            computerSessionId,
            record.session.placement,
          ).catch(() => undefined);
          const parsed = ComputerSessionMutationResponse.parse(completed);
          observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
          return context.json(parsed, 200);
        }

        const sourceSession = await requireSourceSession(deps, workspaceId, record.sourceSessionId);
        const response = await withComputerPlacement(
          sourceSession,
          grant,
          record.session.placement,
          record.deviceWorkspaceId,
          binding.placementInstanceId,
          "computer.end",
          context.req.raw.signal,
          async (placement) => {
            await dispatchComputerSessionOperation(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              operationId: request.operationId,
              computerSessionId,
              controllerGeneration: binding.controllerGeneration,
            });
            // The heartbeat covers everything after dispatch, including
            // provisioning the controller.
            await withInteractionHolderHeartbeat(
              deps,
              {
                grant,
                workspaceId,
                sandboxGroupId:
                  placement.placement.kind === "sandbox_group"
                    ? placement.placement.sandboxGroupId
                    : null,
                holderId: interactionHolderId(computerSessionId),
                operationId: request.operationId,
                resourceId: computerSessionId,
                controllerGeneration: binding.controllerGeneration,
              },
              async () => {
                const client = await provisionController(grant, record, placement, origin);
                try {
                  await client.endComputerSession(
                    {
                      computerSessionId,
                      controllerGeneration: binding.controllerGeneration,
                    },
                    { removeState: true },
                  );
                } catch (error) {
                  if (!(error instanceof BrowserControlRequestError && error.status === 404)) {
                    throw error;
                  }
                }
              },
            );
            const completed = await completeComputerSessionEnd(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              operationId: request.operationId,
              computerSessionId,
              expectedControllerGeneration: binding.controllerGeneration,
            });
            await releaseInteractionHolder(
              grant,
              workspaceId,
              computerSessionId,
              record.session.placement,
            ).catch(() => undefined);
            return completed;
          },
        );
        const parsed = ComputerSessionMutationResponse.parse(response);
        observeLifecycleResult(deps.observability, startedAtMs, parsed, context);
        return context.json(parsed, 200);
      } catch (error) {
        throw computerRouteError(error);
      }
    },
  );

  async function provisionController(
    grant: AccessGrant,
    record: ComputerSessionControlRecord,
    placement: ComputerPlacement,
    origin: string | null,
  ): Promise<BrowserControlClient> {
    const adminToken = deriveBrowserControllerAdminToken({
      rootSecret: controllerAuthorityRoot(deps),
      accountId: grant.accountId,
      workspaceId: record.session.workspaceId,
      placement: record.session.placement,
      placementInstanceId: placement.placementInstanceId,
    });
    return (
      await provisionBrowserControlClient(placement.session, {
        adminToken,
        nativeAuthority: nativeControllerAuthority(record.session.workspaceId, placement),
        ...(origin ? { allowedOrigins: [origin] } : {}),
        ...controllerRequestTracking(placement),
      })
    ).client;
  }
}

/** Public ComputerSession resource surface. Physical app/window authority stays
 * in the same placement controller used by BrowserSession; this route owns only
 * durable authorization, placement fencing, lifecycle receipts, and routing. */
export function registerComputerSessionRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  options: { interactionSecrets?: InteractionSecretsPort | null } = {},
): void {
  const placements = createComputerPlacements(deps);
  const controllers = createActiveComputerControllers(deps, placements);
  registerComputerCollectionRoutes(app, deps, placements);
  registerComputerTargetRoutes(app, deps, placements, controllers);
  registerComputerActionRoutes(app, deps, options, placements, controllers);
  registerComputerAttachmentRoutes(app, deps, placements, controllers);
  registerComputerLifecycleRoutes(app, deps, placements, controllers);
}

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

function computerCreateInput(
  grant: AccessGrant,
  workspaceId: string,
  request: CreateComputerSessionRequestValue,
  placement: InteractionPlacement,
  attachedDeviceWorkspaceId?: string,
) {
  return {
    accountId: grant.accountId,
    workspaceId,
    operationId: request.operationId,
    associatedSessionId: request.sessionId,
    actorSubjectId: grant.subjectId,
    name: request.name ?? "Computer",
    placement,
    attachedDeviceWorkspaceId: attachedDeviceWorkspaceId ?? null,
  };
}

function assertCreateReplay(
  request: CreateComputerSessionRequestValue,
  session: ComputerSessionValue,
): void {
  if (request.placement && !sameInteractionPlacement(request.placement, session.placement)) {
    throw new ComputerSessionOperationConflictError(
      "ComputerSession create operation is bound to another placement",
    );
  }
}

function sameInteractionPlacement(
  left: InteractionPlacement,
  right: InteractionPlacement,
): boolean {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case "sandbox_group":
      return right.kind === "sandbox_group" && left.sandboxGroupId === right.sandboxGroupId;
    case "connected_machine":
      return right.kind === "connected_machine" && left.sandboxId === right.sandboxId;
    case "attached_device":
      return right.kind === "attached_device" && left.deviceId === right.deviceId;
    case "external_provider":
      return (
        right.kind === "external_provider" &&
        left.providerId === right.providerId &&
        left.placementId === right.placementId
      );
  }
}

function requireOperationGeneration(record: ComputerSessionControlRecord): string {
  const generation = record.operation?.controllerGeneration;
  if (!generation) {
    throw new ComputerSessionStateError("ComputerSession controller fence is absent");
  }
  return generation;
}

function nativeControllerAuthority(
  workspaceId: string,
  placement: ComputerPlacement,
): { scopeId: string; scopeGeneration: string } {
  const placementId =
    placement.placement.kind === "connected_machine"
      ? placement.placement.sandboxId
      : placement.placement.kind === "attached_device"
        ? placement.placement.deviceId
        : placement.placement.kind === "sandbox_group"
          ? placement.placement.sandboxGroupId
          : null;
  if (!placementId) {
    throw new BrowserControlUnsupportedError("computer controller placement is unsupported");
  }
  return {
    scopeId: `${workspaceId}:${placement.placement.kind}:${placementId}`,
    scopeGeneration: placement.placementInstanceId,
  };
}

function interactionHolderId(computerSessionId: string): string {
  return `computer-session:${computerSessionId}`;
}

function controllerAuthorityRoot(deps: ApiRouteDeps): string {
  const root = resolveFirstPartyDelegationSecret(deps.settings);
  if (!root) {
    throw new HTTPException(503, {
      message: "interaction controller authority is not configured",
    });
  }
  return root;
}

async function requireSourceSession(
  deps: ApiRouteDeps,
  workspaceId: string,
  sessionId: string,
): Promise<Session> {
  const session = await getSession(deps.db, workspaceId, sessionId);
  if (!session) throw new ComputerSessionNotFoundError("Associated session not found");
  return session;
}

async function authorizeSourceSession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  operation: SessionAuthorizationOperation,
): Promise<void> {
  try {
    await requireSessionAuthorization(deps, grant, {
      sessionId,
      operation,
      surface: "http",
    });
  } catch (error) {
    if (error instanceof SessionAuthorizationDeniedError) {
      throw new HTTPException(404, {
        message: "session not found",
        cause: error,
      });
    }
    if (error instanceof SessionAuthorizationUnavailableError) {
      throw new HTTPException(503, {
        message: "session authorization is unavailable",
        cause: error,
      });
    }
    throw error;
  }
}

async function parseJsonBody<Schema extends z.ZodType>(
  context: Context,
  schema: Schema,
): Promise<z.output<Schema>> {
  return parseRequestBody(schema, await context.req.json().catch(() => undefined), {
    status: 400,
    message: "invalid request body",
  });
}

async function parseEmptyJsonBody(context: Context): Promise<void> {
  const text = await context.req.text();
  if (!text.trim()) return;
  try {
    const value = JSON.parse(text) as unknown;
    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value) ||
      Object.keys(value).length !== 0
    ) {
      throw new Error("not empty");
    }
  } catch {
    throw new HTTPException(400, { message: "invalid request body" });
  }
}

function requireUuidParam(context: Context, name: string): string {
  const value = context.req.param(name) ?? "";
  if (!isUuid(value)) throw new HTTPException(404, { message: "ComputerSession not found" });
  return value;
}

function requireOpaqueParam(context: Context, name: string): string {
  const value = context.req.param(name) ?? "";
  if (value.length < 1 || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new HTTPException(404, { message: "computer target not found" });
  }
  return value;
}

function requestOrigin(context: Context, settings: ApiRouteDeps["settings"]): string | null {
  return validateInteractionRequestOrigin(context.req.header("origin"), settings);
}

function interactionActorForGrant(grant: AccessGrant): ReturnType<typeof InteractionActor.parse> {
  if (grant.principalKind !== "agent_attempt") {
    return InteractionActor.parse({
      kind: grant.principalKind === "service" ? "system" : "human",
      subjectId: grant.subjectId,
    });
  }
  return InteractionActor.parse({
    kind: "agent",
    subjectId: grant.subjectId,
    sessionId: grant.metadata?.["sessionId"],
    turnId: grant.metadata?.["turnId"],
    attemptId: grant.metadata?.["attemptId"],
    executionGeneration: grant.metadata?.["executionGeneration"],
  });
}

function assertPlacementInstance(expected: string | null, actual: string): void {
  if (expected !== null && expected !== actual) {
    throw new ComputerSessionStateError("ComputerSession placement instance changed");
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

function isTerminalOperation(state: string): boolean {
  return state === "completed" || state === "failed" || state === "outcome_unknown";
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

function interactionFailure(error: unknown) {
  if (error instanceof BrowserControlRequestError) return error.error;
  if (
    error instanceof BrowserControlUnsupportedError ||
    error instanceof BrowserControlServerUnsupportedError
  ) {
    return {
      code: "unsupported" as const,
      message: error.message,
      retryable: false,
    };
  }
  if (error instanceof BrowserControlServerError) {
    return {
      code:
        error.stage === "engine_unavailable"
          ? ("unsupported" as const)
          : ("driver_failed" as const),
      message: error.message,
      retryable: error.stage !== "engine_unavailable",
    };
  }
  return {
    code: "driver_failed" as const,
    message: error instanceof Error ? error.message : "computer controller failed",
    retryable: false,
  };
}

export function computerRouteError(
  error: unknown,
  request: InteractionControlRequest = "request",
): HTTPException {
  const actionDeadline = interactionActionDeadlineApiError(error);
  if (actionDeadline) return actionDeadline;
  const connectedMachineError = interactionControlApiError(error, "computer", request);
  if (connectedMachineError) return connectedMachineError;
  const routeUnavailable = activeRouteUnavailableError(error);
  if (routeUnavailable) return routeUnavailable;
  if (error instanceof HTTPException) return error;
  if (error instanceof SandboxPaidComputeAdmissionError)
    return new HTTPException(402, { message: error.message, cause: error });
  if (error instanceof ComputerSessionNotFoundError) {
    return new HTTPException(404, { message: error.message, cause: error });
  }
  if (error instanceof AttachedBrowserDeviceNotFoundError) {
    return new HTTPException(404, {
      message:
        "No attached device has this ID. To use a connected machine's screen, use placement kind connected_machine with its sandboxId.",
      cause: error,
    });
  }
  if (
    error instanceof ComputerSessionOperationConflictError ||
    error instanceof ComputerSessionStateError
  ) {
    return new HTTPException(409, { message: error.message, cause: error });
  }
  const legacyCapacity = legacyInteractionCapacityError(error, "computer");
  if (legacyCapacity) return legacyCapacity;
  const legacyUnreadableWindow = legacyUnreadableWindowError(error);
  if (legacyUnreadableWindow) return legacyUnreadableWindow;
  if (error instanceof BrowserControlRequestError) {
    return new HTTPException(error.status as ContentfulStatusCode, {
      message: error.error.message,
      cause: error,
    });
  }
  if (error instanceof BrowserControlTransportError) {
    return new HTTPException(503, {
      message: "computer controller is unavailable",
      cause: error,
    });
  }
  if (error instanceof BrowserControlProtocolError) {
    return new HTTPException(502, {
      message: "computer controller response is invalid",
      cause: error,
    });
  }
  if (
    error instanceof BrowserControlUnsupportedError ||
    error instanceof BrowserControlServerUnsupportedError
  ) {
    return new HTTPException(409, { message: error.message, cause: error });
  }
  if (error instanceof BrowserControlServerError) {
    return new HTTPException(error.stage === "engine_unavailable" ? 409 : 503, {
      message:
        error.stage === "engine_unavailable"
          ? "computer adapter is unavailable on this placement"
          : "computer controller could not start",
      cause: error,
    });
  }
  return new HTTPException(500, {
    message: "ComputerSession request failed",
    cause: error,
  });
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  );
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
