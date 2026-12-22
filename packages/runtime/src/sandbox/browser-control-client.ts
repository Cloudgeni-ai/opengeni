import type { StreamChannel } from "@opengeni/agent-proto";
import {
  BROWSER_SESSION_NO_OBSERVATION_PARAMETER,
  BrowserObservation,
  ComputerSessionCapabilities,
  ComputerTarget,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import { randomUUID } from "node:crypto";
import { BrowserControlSessionClient } from "./browser-control-client/browser-session";
import {
  boundedBytes,
  browserStateObjectKey,
  browserStateRestoreRequest,
  browserStateUploadGrant,
  exactBytes,
  parseStateCaptureReceipt,
} from "./browser-control-client/browser-state";
import { ComputerControlSessionClient } from "./browser-control-client/computer-session";
import {
  BROWSER_CONTROL_ADMIN_TOKEN_FILE,
  BROWSER_STATE_TRANSFER_TIMEOUT_MS,
  COMMAND_OK,
  nativeControllerPorts,
} from "./browser-control-client/constants";
import {
  creationDisplay,
  creationNotice,
  creationTargets,
  parseComputerReference,
  parseReference,
  placementBrowserNetworkRoute,
  placementBrowserTransport,
} from "./browser-control-client/creation";
import {
  BrowserControlProtocolError,
  BrowserControlRequestError,
  BrowserControlUnsupportedError,
  isLegacyRouteMiss,
} from "./browser-control-client/errors";
import { joinControllerPath } from "./browser-control-client/exposed-controller";
import {
  requirePlacementProvisioningSurface,
  runBestEffort,
  runChecked,
  writePrivateFile,
} from "./browser-control-client/private-files";
import { BrowserControlRequests, nativeControllerKey } from "./browser-control-client/requests";
import { shellQuote } from "./browser-control-client/shell";
import {
  type BrowserControlPlacementSession,
  type BrowserViewGrant,
  type CapturePlacementBrowserStateInput,
  type ComputerViewGrant,
  type CreatePlacementBrowserSessionInput,
  type CreatePlacementComputerSessionInput,
  type PlacementBrowserSession,
  type PlacementBrowserSessionReference,
  type PlacementBrowserStateCaptureReceipt,
  type PlacementBrowserWorkingCopyAdoption,
  type PlacementBrowserWorkingCopyAuthority,
  type PlacementBrowserWorkingCopyInspection,
  type PlacementComputerSession,
  type PlacementComputerSessionReference,
  type ProvisionBrowserControlClientInput,
  type ProvisionBrowserControlClientResult,
  checkControllerDispatch,
  controllerDispatchCheckpoint,
} from "./browser-control-client/types";
import {
  absolutePrivatePath,
  boundedInteger,
  boundedPort,
  boundedUrl,
  frameStreamUrlWithOptions,
  normalizeOrigin,
  positiveSafeInteger,
  requireGeneration,
  requireOpaqueId,
  requireToken,
  requireUuid,
  sha256,
  timestamp,
} from "./browser-control-client/value-checks";
import {
  parseWorkingCopyAdoption,
  parseWorkingCopyInspection,
  workingCopyAuthorityBody,
} from "./browser-control-client/working-copies";
import { ensureBrowserControlServer } from "./browser-control-server";
import { type ExposedPortEndpoint, buildStreamUrl } from "./stream-port";

export * from "./browser-control-client/browser-session";
export * from "./browser-control-client/computer-session";
export { BROWSER_CONTROL_ADMIN_TOKEN_FILE } from "./browser-control-client/constants";
export {
  BrowserControlTransportError,
  BrowserControlActionDeadlineError,
  BrowserControlProtocolError,
  BrowserControlDeadlineError,
  ComputerFrameEvidenceMismatchError,
  BrowserControlRequestError,
  isMissingBrowserControllerSession,
  type BrowserControlActionReceipt,
  BrowserControlUnsupportedError,
} from "./browser-control-client/errors";
export {
  validateComputerControlFrameEvidence,
  decodeComputerControlFrameMetadataHeader,
} from "./browser-control-client/frames";
export { privateFileDecoderCommand } from "./browser-control-client/private-files";
export * from "./browser-control-client/schemas";
export {
  type BrowserControlPlacementSession,
  type ComputerControlFrame,
  type BrowserControlFrame,
  type BrowserControlScreenshotOptions,
  type ComputerControlFrameMetadata,
  type ComputerFrameEvidenceMismatchReason,
  type ExpectedComputerFrameEvidence,
  type PlacementBrowserSessionReference,
  type PlacementBrowserSession,
  type PlacementComputerSessionReference,
  type PlacementComputerSession,
  type CreatePlacementComputerSessionInput,
  type CreatePlacementBrowserSessionInput,
  type PlacementBrowserNetworkRoute,
  type PlacementBrowserTransport,
  type BrowserViewGrant,
  type ComputerViewGrant,
  type BrowserStateUploadGrant,
  type BrowserStateDownloadGrant,
  type RestorePlacementBrowserStateInput,
  type CapturePlacementBrowserStateInput,
  type PlacementBrowserStateCaptureReceipt,
  type PlacementBrowserWorkingCopyAuthority,
  BROWSER_WORKING_COPY_REFUSALS,
  type PlacementBrowserWorkingCopyRefusal,
  BROWSER_WORKING_COPY_ADOPTION_PHASES,
  type PlacementBrowserWorkingCopyAdoptionPhase,
  type PlacementBrowserWorkingCopyAdoption,
  type PlacementBrowserWorkingCopyInspection,
  type ControllerRequestTracker,
  type ProvisionBrowserControlClientInput,
  type ProvisionBrowserControlClientResult,
} from "./browser-control-client/types";
export type { BrowserObservationNoticeRequest } from "./browser-control-client/value-checks";

/** Install one placement-stable admin credential and start the pinned
 * controller. With `trackRequest`, provisioning runs as one tracked request
 * that checks before each step it dispatches. */
export async function provisionBrowserControlClient(
  session: BrowserControlPlacementSession,
  input: ProvisionBrowserControlClientInput,
): Promise<ProvisionBrowserControlClientResult> {
  const track = input.trackRequest;
  if (!track) return await provisionBrowserControlClientSteps(session, input);
  return await track(
    async (checkpoint) =>
      await controllerDispatchCheckpoint.run(
        checkpoint,
        async () => await provisionBrowserControlClientSteps(session, input),
      ),
  );
}

async function provisionBrowserControlClientSteps(
  session: BrowserControlPlacementSession,
  input: ProvisionBrowserControlClientInput,
): Promise<ProvisionBrowserControlClientResult> {
  requirePlacementProvisioningSurface(session);
  const adminToken = requireToken(input.adminToken, "browser controller admin token");
  if (session.ensureBrowserControl) {
    if (!input.nativeAuthority) {
      throw new BrowserControlProtocolError(
        "connected browser placement is missing its controller authority scope",
      );
    }
    checkControllerDispatch();
    const ensured = await session.ensureBrowserControl({
      scopeId: input.nativeAuthority.scopeId,
      scopeGeneration: input.nativeAuthority.scopeGeneration,
      adminToken,
      allowedOrigins: [...(input.allowedOrigins ?? [])],
    });
    const port = boundedPort(ensured.port);
    nativeControllerPorts.set(nativeControllerKey(input.nativeAuthority), port);
    return {
      client: new BrowserControlClient(session, {
        adminToken,
        port,
        nativeAuthority: input.nativeAuthority,
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        ...(input.beforeLongRequest ? { beforeLongRequest: input.beforeLongRequest } : {}),
        ...(input.trackRequest ? { trackRequest: input.trackRequest } : {}),
      }),
      server: { port, marker: `agent:${ensured.sidecarGeneration}` },
    };
  }
  const adminTokenFile = absolutePrivatePath(
    input.adminTokenFile ?? BROWSER_CONTROL_ADMIN_TOKEN_FILE,
    "browser controller admin token file",
  );
  const temporaryTokenFile = `${adminTokenFile}.new.${randomUUID()}`;
  const parent = adminTokenFile.slice(0, adminTokenFile.lastIndexOf("/")) || "/";
  try {
    checkControllerDispatch();
    await runChecked(
      session,
      `umask 077; install -d -m 0700 -- ${shellQuote(parent)}; printf '%s\\n' ${shellQuote(COMMAND_OK)}`,
      input.timeoutMs,
    );
    checkControllerDispatch();
    await writePrivateFile(
      session,
      {
        path: temporaryTokenFile,
        content: `${adminToken}\n`,
        createParents: false,
      },
      input.timeoutMs,
    );
    checkControllerDispatch();
    await runChecked(
      session,
      `chmod 0600 -- ${shellQuote(temporaryTokenFile)}; mv -f -- ${shellQuote(temporaryTokenFile)} ${shellQuote(adminTokenFile)}; printf '%s\\n' ${shellQuote(COMMAND_OK)}`,
      input.timeoutMs,
    );
    checkControllerDispatch();
    const server = await ensureBrowserControlServer(session, {
      adminTokenFile,
      ...(input.allowedOrigins ? { allowedOrigins: input.allowedOrigins } : {}),
      ...(input.port === undefined ? {} : { port: input.port }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    });
    const client = new BrowserControlClient(session, {
      adminToken,
      port: server.port,
      ...(input.nativeAuthority ? { nativeAuthority: input.nativeAuthority } : {}),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.beforeLongRequest ? { beforeLongRequest: input.beforeLongRequest } : {}),
      ...(input.trackRequest ? { trackRequest: input.trackRequest } : {}),
    });
    if (input.allowedOrigins && input.allowedOrigins.length > 0) {
      await client.addAllowedOrigins(input.allowedOrigins);
    }
    return { client, server };
  } finally {
    await runBestEffort(session, `rm -f -- ${shellQuote(temporaryTokenFile)}`);
    await session.finalizeOpStreamOps?.().catch(() => undefined);
  }
}

export class BrowserControlClient extends BrowserControlRequests {
  async addAllowedOrigins(origins: readonly string[]): Promise<readonly string[]> {
    if (origins.length === 0 || origins.length > 64) {
      throw new RangeError("browser controller origin list size is invalid");
    }
    const normalized = origins.map(normalizeOrigin);
    const data = await this.requestJson({
      method: "PUT",
      path: "/v1/origins",
      token: this.adminToken,
      body: { origins: normalized },
    });
    if (!isRecord(data) || !Array.isArray(data.origins)) {
      throw new BrowserControlProtocolError("browser controller returned malformed origins");
    }
    return data.origins.map((origin) => normalizeOrigin(origin));
  }

  async createSession(input: CreatePlacementBrowserSessionInput): Promise<PlacementBrowserSession> {
    const reference = parseReference(input);
    if (
      input.recoverExistingWorkingDirectory !== undefined &&
      (input.recoverExistingWorkingDirectory !== true ||
        input.restore ||
        input.initialUrl !== undefined)
    ) {
      throw new BrowserControlProtocolError(
        "working directory recovery cannot restore or navigate",
      );
    }
    const restore = input.restore ? browserStateRestoreRequest(input.restore) : null;
    let data: unknown;
    try {
      data = await this.requestJson({
        method: "POST",
        path: `/v1/browser-sessions?${BROWSER_SESSION_NO_OBSERVATION_PARAMETER}=1`,
        token: this.adminToken,
        body: {
          ...reference,
          tokenGeneration: positiveSafeInteger(input.tokenGeneration, "token generation"),
          controlToken: requireToken(input.controlToken, "browser control token"),
          viewToken: requireToken(input.viewToken, "browser view token"),
          headed: input.headed,
          ...(input.recoverExistingWorkingDirectory
            ? { recoverExistingWorkingDirectory: true }
            : {}),
          ...(input.initialUrl === undefined ? {} : { initialUrl: boundedUrl(input.initialUrl) }),
          ...(input.transport ? { transport: placementBrowserTransport(input.transport) } : {}),
          ...(input.linkedComputer
            ? { linkedComputer: parseComputerReference(input.linkedComputer) }
            : {}),
          ...(input.networkRoute
            ? { networkRoute: placementBrowserNetworkRoute(input.networkRoute) }
            : {}),
          ...(restore ? { restore: restore.wire } : {}),
        },
        ...(restore ? { timeoutMs: BROWSER_STATE_TRANSFER_TIMEOUT_MS } : {}),
      });
    } finally {
      restore?.dataKey.fill(0);
      restore?.aad.fill(0);
    }
    if (!isRecord(data)) {
      throw new BrowserControlProtocolError("browser controller returned malformed session data");
    }
    const returnedReference = parseReference(data);
    if (
      returnedReference.browserSessionId !== reference.browserSessionId ||
      returnedReference.controllerGeneration !== reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError("browser controller returned another session binding");
    }
    return {
      ...returnedReference,
      observation: data.observation === null ? null : BrowserObservation.parse(data.observation),
      ...creationTargets(data.targets, returnedReference),
      ...creationNotice(data.notice),
      ...creationDisplay(data.display),
    };
  }

  async createComputerSession(
    input: CreatePlacementComputerSessionInput,
  ): Promise<PlacementComputerSession> {
    const reference = parseComputerReference(input);
    const request = {
      method: "POST",
      path: "/v1/computer-sessions",
      token: this.adminToken,
      body: {
        ...reference,
        tokenGeneration: positiveSafeInteger(input.tokenGeneration, "token generation"),
        controlToken: requireToken(input.controlToken, "computer control token"),
        viewToken: requireToken(input.viewToken, "computer view token"),
        ...(input.cursorIdentity ? { cursorIdentity: input.cursorIdentity } : {}),
      },
    } as const;
    let data: unknown;
    try {
      data = await this.requestJson(request);
    } catch (error) {
      // Older agents reject the new field in their request parser, before
      // creating a session. Only this exact, definite pre-dispatch rejection
      // permits a metadata-free retry; never replay an uncertain create.
      if (
        !input.cursorIdentity ||
        !(error instanceof BrowserControlRequestError) ||
        error.status !== 400 ||
        error.error.code !== "invalid_action" ||
        error.error.message !== "request contains unknown fields"
      )
        throw error;
      const { cursorIdentity: _identity, ...body } = request.body;
      data = await this.requestJson({ ...request, body });
    }
    if (!isRecord(data) || !Array.isArray(data.targets)) {
      throw new BrowserControlProtocolError(
        "interaction controller returned malformed computer session data",
      );
    }
    const returned = parseComputerReference(data);
    if (
      returned.computerSessionId !== reference.computerSessionId ||
      returned.controllerGeneration !== reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError(
        "interaction controller returned another computer session binding",
      );
    }
    const platform = data.platform;
    if (platform !== "linux" && platform !== "macos" && platform !== "windows") {
      throw new BrowserControlProtocolError(
        "interaction controller returned an invalid computer platform",
      );
    }
    return {
      ...returned,
      platform,
      adapter: requireOpaqueId(data.adapter, "computer adapter"),
      seatId: requireOpaqueId(data.seatId, "computer seat id"),
      displayId: requireOpaqueId(data.displayId, "computer display id"),
      capabilities: ComputerSessionCapabilities.parse(data.capabilities),
      targets: data.targets.map((target) => ComputerTarget.parse(target)),
    };
  }

  async endSession(
    reference: PlacementBrowserSessionReference,
    options: {
      removeState: boolean;
      discardWorkingRuntime?: boolean;
      setAsideInterruptedLaunch?: boolean;
    },
  ): Promise<void> {
    const binding = parseReference(reference);
    const data = await this.requestJson({
      method: "POST",
      path: `/v1/browser-sessions/${binding.browserSessionId}/end`,
      token: this.adminToken,
      body: {
        controllerGeneration: binding.controllerGeneration,
        removeState: options.removeState,
        // Older controllers reject unknown keys, so send it only when set.
        ...(options.discardWorkingRuntime ? { discardWorkingRuntime: true } : {}),
        ...(options.setAsideInterruptedLaunch ? { setAsideInterruptedLaunch: true } : {}),
      },
    });
    if (!isRecord(data) || data.ended !== true) {
      throw new BrowserControlProtocolError("browser controller returned malformed end receipt");
    }
  }

  /**
   * Tells the controller that the agent session using this browser is still
   * working or deliberately waiting, so its idle release keeps the browser
   * running at least until `until` (capped by the controller; a hold only
   * extends). Advisory: it never launches, recovers or counts as a use of the
   * browser. Returns whether the controller holds the browser; false when it
   * no longer runs this exact generation or predates holds (an older agent or
   * controller image, which keeps its plain idle release).
   */
  async holdForWait(reference: PlacementBrowserSessionReference, until: Date): Promise<boolean> {
    const binding = parseReference(reference);
    // A compute lease and its agent subscription can both survive a nap.
    // Ask the host at delivery, not a cached observation of the box's power.
    const noWake = this.session.backendId === "compute";
    let data: unknown;
    try {
      data = await this.requestJson({
        noWake,
        method: "POST",
        path: `/v1/browser-sessions/${binding.browserSessionId}/wait-hold`,
        token: this.adminToken,
        body: {
          controllerGeneration: binding.controllerGeneration,
          until: until.toISOString(),
        },
      });
    } catch (error) {
      if (isLegacyRouteMiss(error)) return false;
      throw error;
    }
    if (noWake && data === undefined) return false;
    if (!isRecord(data) || typeof data.held !== "boolean") {
      throw new BrowserControlProtocolError(
        "browser controller returned malformed wait hold receipt",
      );
    }
    return data.held;
  }

  async endComputerSession(
    reference: PlacementComputerSessionReference,
    options: { removeState: boolean },
  ): Promise<void> {
    const binding = parseComputerReference(reference);
    const data = await this.requestJson({
      method: "POST",
      path: `/v1/computer-sessions/${binding.computerSessionId}/end`,
      token: this.adminToken,
      body: {
        controllerGeneration: binding.controllerGeneration,
        removeState: options.removeState,
      },
    });
    if (!isRecord(data) || data.ended !== true) {
      throw new BrowserControlProtocolError(
        "interaction controller returned malformed computer end receipt",
      );
    }
  }

  async createViewGrant(
    reference: PlacementBrowserSessionReference,
    input: { grantId: string; token: string; expiresAt: string },
  ): Promise<BrowserViewGrant> {
    const binding = parseReference(reference);
    const grantId = requireUuid(input.grantId, "view grant id");
    const expiresAt = timestamp(input.expiresAt, "view grant expiry");
    const data = await this.requestJson({
      method: "POST",
      path: `/v1/browser-sessions/${binding.browserSessionId}/view-grants`,
      token: this.adminToken,
      body: {
        grantId,
        controllerGeneration: binding.controllerGeneration,
        token: requireToken(input.token, "view grant token"),
        expiresAt,
      },
    });
    if (!isRecord(data) || data.grantId !== grantId || data.expiresAt !== expiresAt) {
      throw new BrowserControlProtocolError("browser controller returned malformed view grant");
    }
    if (data.fencedInputBatches !== undefined && data.fencedInputBatches !== true) {
      throw new BrowserControlProtocolError(
        "browser controller returned invalid input batching capability",
      );
    }
    if (data.focusedInputObservations !== undefined && data.focusedInputObservations !== true) {
      throw new BrowserControlProtocolError(
        "browser controller returned invalid focused input capability",
      );
    }
    return {
      grantId,
      expiresAt,
      ...(data.fencedInputBatches === true ? { fencedInputBatches: true } : {}),
      ...(data.focusedInputObservations === true ? { focusedInputObservations: true } : {}),
    };
  }

  async createComputerViewGrant(
    reference: PlacementComputerSessionReference,
    input: {
      grantId: string;
      token: string;
      expiresAt: string;
      rfbScope?: { targetId: string; targetGeneration: string; inputAllowed: boolean };
    },
  ): Promise<ComputerViewGrant> {
    const binding = parseComputerReference(reference);
    const grantId = requireUuid(input.grantId, "computer view grant id");
    const expiresAt = timestamp(input.expiresAt, "computer view grant expiry");
    const data = await this.requestJson({
      method: "POST",
      path: `/v1/computer-sessions/${binding.computerSessionId}/view-grants`,
      token: this.adminToken,
      body: {
        grantId,
        controllerGeneration: binding.controllerGeneration,
        token: requireToken(input.token, "computer view grant token"),
        expiresAt,
        ...(input.rfbScope
          ? {
              targetId: requireOpaqueId(input.rfbScope.targetId, "RFB target id"),
              targetGeneration: requireGeneration(input.rfbScope.targetGeneration),
              inputAllowed: input.rfbScope.inputAllowed,
            }
          : {}),
      },
    });
    if (!isRecord(data) || data.grantId !== grantId || data.expiresAt !== expiresAt) {
      throw new BrowserControlProtocolError(
        "interaction controller returned malformed computer view grant",
      );
    }
    if (data.scopedRfbInput !== undefined && typeof data.scopedRfbInput !== "boolean") {
      throw new BrowserControlProtocolError(
        "interaction controller returned invalid RFB scope capability",
      );
    }
    if (
      input.rfbScope &&
      (data.scopedRfbInput !== true ||
        data.targetId !== input.rfbScope.targetId ||
        data.targetGeneration !== input.rfbScope.targetGeneration ||
        data.inputAllowed !== input.rfbScope.inputAllowed)
    ) {
      throw new BrowserControlProtocolError(
        "interaction controller did not bind the requested RFB scope",
      );
    }
    return { grantId, expiresAt, scopedRfbInput: data.scopedRfbInput === true };
  }

  /** Quiesce one exact controller, upload its encrypted working profile, and
   * return only integrity/compatibility metadata. Secret authority is carried
   * in a private placement request file and never returned by browserd. */
  async captureState(
    input: CapturePlacementBrowserStateInput,
  ): Promise<PlacementBrowserStateCaptureReceipt> {
    const reference = parseReference(input);
    const operationId = requireUuid(input.operationId, "browser state operation id");
    const objectKey = browserStateObjectKey(input.objectKey);
    const dataKey = exactBytes(input.dataKey, 32, "browser state data key");
    const aad = boundedBytes(input.aad, 1, 16 * 1024, "browser state associated data");
    const upload = browserStateUploadGrant(input.upload);
    const data = await this.requestJson({
      method: "POST",
      path: `/v1/browser-sessions/${reference.browserSessionId}/state-captures`,
      token: this.adminToken,
      body: {
        operationId,
        controllerGeneration: reference.controllerGeneration,
        objectKey,
        afterCapture: input.afterCapture,
        dataKeyBase64: Buffer.from(dataKey).toString("base64"),
        aadBase64: Buffer.from(aad).toString("base64"),
        upload,
      },
      timeoutMs: BROWSER_STATE_TRANSFER_TIMEOUT_MS,
    });
    const receipt = parseStateCaptureReceipt(data);
    if (
      receipt.operationId !== operationId ||
      receipt.browserSessionId !== reference.browserSessionId ||
      receipt.controllerGeneration !== reference.controllerGeneration ||
      receipt.objectKey !== objectKey
    ) {
      throw new BrowserControlProtocolError(
        "browser controller returned another state-capture binding",
      );
    }
    return receipt;
  }

  /** Read-only evidence about a preserved working copy whose controller
   * memory was lost: the exact digest of its bytes and whether it can be
   * adopted. Hashing a large profile can take minutes. */
  async inspectWorkingCopy(
    input: PlacementBrowserWorkingCopyAuthority,
  ): Promise<PlacementBrowserWorkingCopyInspection> {
    const reference = parseReference(input);
    const data = await this.requestJson({
      method: "POST",
      path: `/v1/browser-sessions/${reference.browserSessionId}/working-copy/inspection`,
      token: this.adminToken,
      body: workingCopyAuthorityBody(reference, input),
      timeoutMs: BROWSER_STATE_TRANSFER_TIMEOUT_MS,
    });
    return parseWorkingCopyInspection(data, reference);
  }

  /** Adopt the exact inspected bytes of a preserved working copy. A lost reply
   * is checked with {@link workingCopyAdoption}. Sending the same operation id
   * again never repeats a side effect: it only settles what that operation
   * already did, under the authority that approved it. */
  async adoptWorkingCopy(
    input: PlacementBrowserWorkingCopyAuthority & { operationId: string; manifestDigest: string },
  ): Promise<PlacementBrowserWorkingCopyAdoption> {
    const reference = parseReference(input);
    const operationId = requireUuid(input.operationId, "working copy adoption id");
    const data = await this.requestJson({
      method: "POST",
      path: `/v1/browser-sessions/${reference.browserSessionId}/working-copy/adoptions`,
      token: this.adminToken,
      body: {
        ...workingCopyAuthorityBody(reference, input),
        operationId,
        manifestDigest: sha256(input.manifestDigest, "working copy manifest digest"),
      },
      timeoutMs: BROWSER_STATE_TRANSFER_TIMEOUT_MS,
    });
    const adoption = parseWorkingCopyAdoption(data, reference, "current");
    if (adoption.operationId !== operationId) {
      throw new BrowserControlProtocolError("browser controller returned another adoption");
    }
    return adoption;
  }

  /** The recorded state of one adoption, read without changing it. */
  async workingCopyAdoption(
    reference: PlacementBrowserSessionReference,
    operationId: string,
  ): Promise<{ inFlight: boolean; adoption: PlacementBrowserWorkingCopyAdoption | null }> {
    const binding = parseReference(reference);
    const id = requireUuid(operationId, "working copy adoption id");
    const data = await this.requestJson({
      method: "GET",
      path: `/v1/browser-sessions/${binding.browserSessionId}/working-copy/adoptions/${id}`,
      token: this.adminToken,
    });
    if (!isRecord(data) || typeof data.inFlight !== "boolean") {
      throw new BrowserControlProtocolError(
        "browser controller returned malformed adoption status",
      );
    }
    const adoption =
      data.adoption === null ? null : parseWorkingCopyAdoption(data.adoption, binding, "recorded");
    if (adoption && adoption.operationId !== id) {
      throw new BrowserControlProtocolError("browser controller returned another adoption");
    }
    return { inFlight: data.inFlight, adoption };
  }

  /** Revert one unfinished adoption under the browser's current authority:
   * its own directory goes back to the live path and the staged copy is
   * kept. Retrying the same revert finishes one that stopped part way. */
  async revertWorkingCopyAdoption(
    input: PlacementBrowserWorkingCopyAuthority & { operationId: string },
  ): Promise<{ inFlight: boolean; adoption: PlacementBrowserWorkingCopyAdoption | null }> {
    const reference = parseReference(input);
    const id = requireUuid(input.operationId, "working copy adoption id");
    const data = await this.requestJson({
      method: "POST",
      path: `/v1/browser-sessions/${reference.browserSessionId}/working-copy/adoptions/${id}/revert`,
      token: this.adminToken,
      body: workingCopyAuthorityBody(reference, input),
      timeoutMs: BROWSER_STATE_TRANSFER_TIMEOUT_MS,
    });
    if (!isRecord(data) || typeof data.inFlight !== "boolean") {
      throw new BrowserControlProtocolError("browser controller returned malformed revert status");
    }
    const adoption =
      data.adoption === null
        ? null
        : parseWorkingCopyAdoption(data.adoption, reference, "recorded");
    if (adoption && adoption.operationId !== id) {
      throw new BrowserControlProtocolError("browser controller returned another adoption");
    }
    return { inFlight: data.inFlight, adoption };
  }

  sessionClient(input: {
    reference: PlacementBrowserSessionReference;
    controlToken: string;
    viewToken: string;
  }): BrowserControlSessionClient {
    return new BrowserControlSessionClient(this, input);
  }

  computerSessionClient(input: {
    reference: PlacementComputerSessionReference;
    controlToken: string;
    viewToken: string;
  }): ComputerControlSessionClient {
    return new ComputerControlSessionClient(this, input);
  }

  async frameStreamUrl(
    reference: PlacementBrowserSessionReference,
    targetId: string,
    stream: {
      format?: "jpeg" | "png" | undefined;
      quality?: number | undefined;
      maxWidth?: number | undefined;
      maxHeight?: number | undefined;
      everyNthFrame?: number | undefined;
    } = {},
  ): Promise<string> {
    const binding = parseReference(reference);
    if (!this.session.resolveExposedPort) {
      throw new BrowserControlUnsupportedError(
        "browser placement cannot expose its live-frame port",
      );
    }
    const endpoint = await this.session.resolveExposedPort(this.port);
    const path = joinControllerPath(
      endpoint.path,
      `/v1/browser-sessions/${binding.browserSessionId}/targets/${encodeURIComponent(requireOpaqueId(targetId, "target id"))}/frames`,
    );
    return frameStreamUrlWithOptions(buildStreamUrl({ ...endpoint, path }), stream);
  }

  async computerFrameStreamUrl(
    reference: PlacementComputerSessionReference,
    targetId: string,
    stream: {
      format?: "jpeg" | "png" | undefined;
      quality?: number | undefined;
      maxWidth?: number | undefined;
      maxHeight?: number | undefined;
      everyNthFrame?: number | undefined;
    } = {},
  ): Promise<string> {
    const binding = parseComputerReference(reference);
    if (!this.session.resolveExposedPort) {
      throw new BrowserControlUnsupportedError(
        "computer placement cannot expose its live-frame port",
      );
    }
    const endpoint = await this.session.resolveExposedPort(this.port);
    const path = joinControllerPath(
      endpoint.path,
      `/v1/computer-sessions/${binding.computerSessionId}/targets/${encodeURIComponent(requireOpaqueId(targetId, "computer target id"))}/frames`,
    );
    return frameStreamUrlWithOptions(buildStreamUrl({ ...endpoint, path }), stream);
  }

  async computerRfbStreamUrl(
    reference: PlacementComputerSessionReference,
    targetId: string,
  ): Promise<string> {
    const binding = parseComputerReference(reference);
    if (!this.session.resolveExposedPort) {
      throw new BrowserControlUnsupportedError(
        "computer placement cannot expose its live RFB port",
      );
    }
    const endpoint = await this.session.resolveExposedPort(this.port);
    const path = joinControllerPath(
      endpoint.path,
      `/v1/computer-sessions/${binding.computerSessionId}/targets/${encodeURIComponent(requireOpaqueId(targetId, "computer target id"))}/rfb`,
    );
    return buildStreamUrl({ ...endpoint, path });
  }

  /** Open the browser frame source through the connected-machine relay adapter.
   * Returns null on image-backed placements, which expose browserd directly. */
  async openRelayedFrameStream(input: {
    reference: PlacementBrowserSessionReference;
    targetId: string;
    viewToken: string;
    expiresAt: string;
    stream?: {
      format?: "jpeg" | "png" | undefined;
      quality?: number | undefined;
      maxWidth?: number | undefined;
      maxHeight?: number | undefined;
      everyNthFrame?: number | undefined;
    };
  }): Promise<{
    channel: StreamChannel;
    endpoint: ExposedPortEndpoint;
  } | null> {
    if (!this.session.openBrowserFrames) return null;
    if (!this.nativeAuthority) {
      throw new BrowserControlProtocolError(
        "connected browser placement is missing its controller authority scope",
      );
    }
    const reference = parseReference(input.reference);
    const expiresAtMs = Date.parse(input.expiresAt);
    if (!Number.isSafeInteger(expiresAtMs)) {
      throw new BrowserControlProtocolError("browser view grant expiry is invalid");
    }
    const stream = input.stream ?? {};
    return await this.session.openBrowserFrames({
      scopeId: this.nativeAuthority.scopeId,
      scopeGeneration: this.nativeAuthority.scopeGeneration,
      browserSessionId: reference.browserSessionId,
      controllerGeneration: reference.controllerGeneration,
      targetId: requireOpaqueId(input.targetId, "target id"),
      viewToken: requireToken(input.viewToken, "browser view grant"),
      expiresAtMs: String(expiresAtMs),
      format: stream.format ?? "jpeg",
      quality: boundedInteger(stream.quality ?? 70, 1, 100, "browser frame quality"),
      maxWidth: boundedInteger(stream.maxWidth ?? 1_440, 1, 4_096, "browser frame width"),
      maxHeight: boundedInteger(stream.maxHeight ?? 900, 1, 4_096, "browser frame height"),
      everyNthFrame: boundedInteger(
        stream.everyNthFrame ?? 1,
        1,
        60,
        "browser frame sampling interval",
      ),
    });
  }

  /** Open a ComputerSession frame source through the connected-machine relay.
   * Image-backed placements return null and expose browserd directly. */
  async openRelayedComputerFrameStream(input: {
    reference: PlacementComputerSessionReference;
    targetId: string;
    viewToken: string;
    expiresAt: string;
    stream?: {
      format?: "jpeg" | "png" | undefined;
      quality?: number | undefined;
      maxWidth?: number | undefined;
      maxHeight?: number | undefined;
      everyNthFrame?: number | undefined;
    };
  }): Promise<{
    channel: StreamChannel;
    endpoint: ExposedPortEndpoint;
  } | null> {
    if (!this.session.openComputerFrames) return null;
    if (!this.nativeAuthority) {
      throw new BrowserControlProtocolError(
        "connected computer placement is missing its controller authority scope",
      );
    }
    const reference = parseComputerReference(input.reference);
    const expiresAtMs = Date.parse(input.expiresAt);
    if (!Number.isSafeInteger(expiresAtMs)) {
      throw new BrowserControlProtocolError("computer view grant expiry is invalid");
    }
    const stream = input.stream ?? {};
    return await this.session.openComputerFrames({
      scopeId: this.nativeAuthority.scopeId,
      scopeGeneration: this.nativeAuthority.scopeGeneration,
      computerSessionId: reference.computerSessionId,
      controllerGeneration: reference.controllerGeneration,
      targetId: requireOpaqueId(input.targetId, "computer target id"),
      viewToken: requireToken(input.viewToken, "computer view grant"),
      expiresAtMs: String(expiresAtMs),
      format: stream.format ?? "jpeg",
      quality: boundedInteger(stream.quality ?? 70, 1, 100, "computer frame quality"),
      maxWidth: boundedInteger(stream.maxWidth ?? 4_096, 1, 4_096, "computer frame width"),
      maxHeight: boundedInteger(stream.maxHeight ?? 4_096, 1, 4_096, "computer frame height"),
      everyNthFrame: boundedInteger(
        stream.everyNthFrame ?? 1,
        1,
        60,
        "computer frame sampling interval",
      ),
    });
  }
}
