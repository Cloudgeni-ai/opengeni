import {
  ComputerNativeCommand,
  ComputerNativeReceipt,
  ComputerOperationReceipt,
  parseInteractionFailureReason,
  parseInteractionDriverDiagnostic,
  type InteractionDriverDiagnostic,
  type InteractionFailureReason,
} from "@opengeni/contracts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { posix as posixPath } from "node:path";
import { parseBrowserFrameMetadata, type BrowserFrameMetadata } from "@opengeni/sdk";
import { z } from "zod";
import { olderBrowserControllerMessage } from "./browser-controller-compatibility";
import {
  BROWSER_ACTION_RECEIPT_FAILURE_REASON_PARAMETER,
  BROWSER_ACTION_RECEIPT_NOTES_PARAMETER,
  BROWSER_ACTION_RECEIPT_NOTES_VERSION,
  BROWSER_ACTION_RECEIPT_TARGETS_PARAMETER,
  BROWSER_OBSERVATION_NOTICES_PARAMETER,
  BROWSER_SESSION_NO_OBSERVATION_PARAMETER,
  BROWSER_CONTROL_MAX_JSON_BYTES,
  BROWSER_CONTROL_PORT,
  COMPUTER_ACTION_RECEIPT_STAND_INS_PARAMETER,
  COMPUTER_ACTION_RECEIPT_UNCONFIRMED_INPUT_PARAMETER,
  COMPUTER_ACTION_RECEIPT_VALUE_COMMIT_PARAMETER,
  BROWSER_CONTROL_PROTOCOL_VERSION,
  BROWSER_PROFILE_ARTIFACT_FORMAT,
  BROWSER_STATE_ARTIFACT_CONTENT_TYPE,
  INTERACTION_ACTION_DEADLINE_MAX_MS,
  INTERACTION_REQUEST_TIMEOUT_MS,
  browserActionDeadlineMs,
  computerActionDeadlineMs,
  type BrowserActionDeadlineOptions,
  BrowserActionCommand,
  BrowserActionReceipt,
  BrowserClipboard,
  BrowserDiagnosticBatch,
  BrowserDownload,
  BrowserDownloadExportReceipt,
  BrowserDownloadUploadRequest,
  BrowserDownloadUploadStatus,
  BrowserRecordingExportReceipt,
  BrowserRecordingExportRequest,
  BrowserRecordingStartRequest,
  BrowserRecordingSummary,
  BrowserRecordingUploadRequest,
  BrowserRecordingUploadStatus,
  BrowserDownloadExportRequest,
  BrowserDownloadListResponse,
  BrowserDomReadRequest,
  BrowserDomReadResponse,
  BrowserExternalAuthCommand,
  BrowserExternalAuthResult,
  BrowserObservation,
  BrowserRevisionMaterialization,
  BrowserTarget,
  BrowserTargetListResponse,
  BrowserTargetState,
  BrowserWorkspaceFileStageRequest,
  BrowserWorkspaceFileStagingRequest,
  BrowserWorkspaceFileStagingStatus,
  BrowserWorkspaceFileStageResponse,
  BrowserPasskeySyncRequest,
  BrowserPasskeySyncResponse,
  ComputerActionCommand,
  ComputerActionReceipt,
  ComputerClipboard,
  ComputerObservation,
  COMPUTER_SCREENSHOT_MAX_BYTES,
  ComputerSessionCapabilities,
  ComputerTarget,
  InteractionError,
  NetworkRouteConsistency,
  type BrowserActionCommand as BrowserActionCommandValue,
  type BrowserActionReceipt as BrowserActionReceiptValue,
  type BrowserClipboard as BrowserClipboardValue,
  type BrowserDiagnosticBatch as BrowserDiagnosticBatchValue,
  type BrowserDownload as BrowserDownloadValue,
  type BrowserDownloadExportReceipt as BrowserDownloadExportReceiptValue,
  type BrowserDownloadUploadRequest as BrowserDownloadUploadRequestValue,
  type BrowserDownloadUploadStatus as BrowserDownloadUploadStatusValue,
  type BrowserRecordingExportReceipt as BrowserRecordingExportReceiptValue,
  type BrowserRecordingExportRequest as BrowserRecordingExportRequestValue,
  type BrowserRecordingSummary as BrowserRecordingSummaryValue,
  type BrowserRecordingUploadRequest as BrowserRecordingUploadRequestValue,
  type BrowserRecordingUploadStatus as BrowserRecordingUploadStatusValue,
  type BrowserDownloadExportRequest as BrowserDownloadExportRequestValue,
  type BrowserDownloadListResponse as BrowserDownloadListResponseValue,
  type BrowserDomReadRequest as BrowserDomReadRequestValue,
  type BrowserDomReadResponse as BrowserDomReadResponseValue,
  type BrowserExternalAuthCommand as BrowserExternalAuthCommandValue,
  type BrowserExternalAuthResult as BrowserExternalAuthResultValue,
  type BrowserDiagnosticKind,
  type BrowserTargetListResponse as BrowserTargetListResponseValue,
  type BrowserObservation as BrowserObservationValue,
  type BrowserRevisionMaterialization as BrowserRevisionMaterializationValue,
  type BrowserTarget as BrowserTargetValue,
  type BrowserTargetState as BrowserTargetStateValue,
  type BrowserWorkspaceFileStageRequest as BrowserWorkspaceFileStageRequestValue,
  type BrowserWorkspaceFileStagingStatus as BrowserWorkspaceFileStagingStatusValue,
  type BrowserWorkspaceFileStageResponse as BrowserWorkspaceFileStageResponseValue,
  type BrowserPasskeySyncRequest as BrowserPasskeySyncRequestValue,
  type BrowserPasskeySyncResponse as BrowserPasskeySyncResponseValue,
  type ComputerActionCommand as ComputerActionCommandValue,
  type ComputerActionReceipt as ComputerActionReceiptValue,
  type ComputerClipboard as ComputerClipboardValue,
  type ComputerObservation as ComputerObservationValue,
  type ComputerSessionCapabilities as ComputerSessionCapabilitiesValue,
  type ComputerTarget as ComputerTargetValue,
  type InteractionError as InteractionErrorValue,
  type NetworkRouteConsistency as NetworkRouteConsistencyValue,
} from "@opengeni/contracts";
import type {
  BrowserControlEnsureRequest,
  BrowserControlEnsureResponse,
  BrowserFramesOpenRequest,
  ComputerFramesOpenRequest,
  StreamChannel,
} from "@opengeni/agent-proto";
import {
  ensureBrowserControlServer,
  type EnsureBrowserControlServerResult,
} from "./browser-control-server";
import { parseExecResponseBanner } from "./exec-banner";
import { boundedStdinReadToFile, stdinStagingDirectory } from "./bounded-stdin-read";
import { controllerStreamRequest, parseControllerStreamResponse } from "./browser-control-stream";
import type { BrowserControlHttpCall, BrowserControlHttpOutcome } from "./browser-control-http";
import { isAgentNotAnswered } from "./selfhosted/control-rpc";
import {
  buildStreamUrl,
  exposedPortAllowsHostFetch,
  joinExposedPortPath,
  StreamPortUnavailableError,
  type ExposedPortEndpoint,
} from "./stream-port";
import { isRecord } from "@opengeni/contracts/values";

const CLIENT_ROOT = "/tmp/opengeni-private/browser-control-client";
const MANAGED_PLACEMENT_CONTROLLER_WORKDIR = "/workspace";
const NATIVE_PLACEMENT_CONTROLLER_WORKDIR = "/tmp";
export const BROWSER_CONTROL_ADMIN_TOKEN_FILE = "/tmp/opengeni-browserd/authority/admin-token";

const nonNegative = z.number().finite().nonnegative();
const shortText = z.string().max(256);

/** A browser controller's report on its live frame streams (diagnostics). */
export const BrowserFrameHealth = z.object({
  browserSessionId: z.string(),
  controllerGeneration: z.string(),
  windowParking: z
    .object({
      holders: nonNegative,
      parkedWindows: nonNegative,
      mayHaveParkedWindows: z.boolean(),
      renderingSuspended: z.boolean(),
    })
    .nullable(),
  streams: z
    .array(
      z.object({
        targetId: shortText,
        subscribers: nonNegative,
        sequence: nonNegative,
        ageMs: nonNegative,
        sinceLastFrameMs: nonNegative.nullable(),
        seeded: z.boolean(),
        pollerRunning: z.boolean(),
        pollerEnded: z.enum(["aborted", "replaced", "failed"]).nullable(),
        capturing: z.boolean(),
        capturesRunning: nonNegative,
        framesPaused: z.boolean(),
        frontTab: z.boolean(),
        unresponsiveForMs: nonNegative.nullable(),
        unresponsiveMethod: shortText.nullable(),
        consecutiveFailures: nonNegative,
        lastFailure: shortText.nullable(),
        sinceLastFailureMs: nonNegative.nullable(),
        emptyCaptures: nonNegative,
      }),
    )
    .max(64),
  sockets: z
    .array(
      z.object({
        targetId: shortText,
        ageMs: nonNegative,
        subscribed: z.boolean(),
        framesSent: nonNegative,
        sinceLastSentMs: nonNegative.nullable(),
        bufferedBytes: nonNegative,
      }),
    )
    .max(64),
});
export type BrowserFrameHealthValue = z.infer<typeof BrowserFrameHealth>;
const COMMAND_OK = "OPENGENI_BROWSER_CONTROL_CLIENT_OK";
const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{32,2048}$/u;
const MAX_REQUEST_TIMEOUT_MS = INTERACTION_ACTION_DEADLINE_MAX_MS;
const BROWSER_STATE_TRANSFER_TIMEOUT_MS = 20 * 60_000;
/** Stopping writes the recording's bundle (up to 200 MB) to local disk. */
const BROWSER_RECORDING_STOP_TIMEOUT_MS = 2 * 60_000;
/** How long one staging request waits for workspace files to finish copying
 * to the browser before it reports progress and asks again. */
const BROWSER_STAGING_WAIT_MS = 45_000;
/** Staging that reports no new byte for this long has stopped. */
const BROWSER_STAGING_STALL_MS = 5 * 60_000;
/** Slack for the controller to answer after its bounded upload wait. */
const BROWSER_UPLOAD_RESPONSE_MARGIN_MS = 15_000;
const PRIVATE_READ_CHUNK_BYTES = 512 * 1024;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

// Connected-machine browserd binds an OS-assigned loopback port. The agent
// owns that endpoint, so the API must never fall back to the image port merely
// because a fresh request constructed a fresh client. Cache the negotiated
// endpoint by its physical authority fence; a transport failure invalidates it
// and performs one idempotent ensure/retry below.
const nativeControllerPorts = new Map<string, number>();

type ExecResultLike = {
  output?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  sessionId?: number;
};

export type BrowserControlPlacementSession = {
  readonly backendId?: string;
  /** Connected Machine command stdin is byte-exact and private. Optional so
   * older placement adapters retain their existing file-based transport. */
  execWithInput?: (args: {
    cmd: string;
    stdin: Uint8Array;
    shell: string;
    login: boolean;
    workdir: string;
  }) => Promise<ExecResultLike>;
  /** Host family of a Connected Machine. Windows hosts have no POSIX shell,
   * /tmp or base64, so the controller transport uses its Windows form there. */
  controllerHostOs?: () => "posix" | "windows";
  exec?: (args: {
    cmd: string;
    workdir?: string;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
  }) => Promise<ExecResultLike | string>;
  execCommand?: (args: {
    cmd: string;
    workdir?: string;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
  }) => Promise<string>;
  readFile?: (args: { path: string; maxBytes?: number }) => Promise<string | Uint8Array>;
  writeFile?: (args: {
    path: string;
    content: string | Uint8Array;
    createParents?: boolean;
  }) => Promise<unknown>;
  writePlacementPrivate?: (args: {
    path: string;
    content: string | Uint8Array;
    createParents?: boolean;
  }) => Promise<unknown>;
  deletePlacementPrivate?: (path: string) => Promise<void>;
  writeStdin?: (args: {
    sessionId: number;
    chars?: string;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
  }) => Promise<string>;
  resolveExposedPort?: (port: number) => Promise<ExposedPortEndpoint>;
  ensureBrowserControl?: (
    request: BrowserControlEnsureRequest,
  ) => Promise<BrowserControlEnsureResponse>;
  /** Agent-native controller transport, addressed by authority scope. */
  browserControlHttp?: (request: BrowserControlHttpCall) => Promise<BrowserControlHttpOutcome>;
  openBrowserFrames?: (
    request: BrowserFramesOpenRequest,
  ) => Promise<{ channel: StreamChannel; endpoint: ExposedPortEndpoint }>;
  openComputerFrames?: (
    request: ComputerFramesOpenRequest,
  ) => Promise<{ channel: StreamChannel; endpoint: ExposedPortEndpoint }>;
  finalizeOpStreamOps?: () => Promise<void>;
};

export type ComputerControlFrame = {
  data: Uint8Array;
  mediaType: "image/jpeg" | "image/png";
  metadataHeader: string;
  metadata: ComputerControlFrameMetadata;
};

export type BrowserControlFrame = {
  data: Uint8Array;
  mediaType: "image/jpeg" | "image/png";
  metadataHeader: string;
  metadata: BrowserFrameMetadata;
  /** Set when a full-page capture could not keep every scrollbar's space. */
  inexactScrollbars?: true;
  /** CSS px a full-page capture left out inside one of the page's own
   * scrolling areas (the most of any such area). */
  hiddenScrolledHeight?: number;
};

export type BrowserControlScreenshotOptions = {
  fullPage?: boolean;
  format?: "jpeg" | "png";
  quality?: number;
};

type ExpectedBrowserFrameEvidence = {
  browserSessionId: string;
  controllerGeneration: string;
  targetId: string;
};

type FrameRequest = {
  method: "GET";
  path: string;
  token: string;
  timeoutMs?: number;
} & (
  | { surface: "browser"; expectedFrameEvidence: ExpectedBrowserFrameEvidence }
  | { surface: "computer"; expectedFrameEvidence: ExpectedComputerFrameEvidence }
);

export type ComputerControlFrameMetadata = {
  frameId: string;
  computerSessionId: string;
  controllerGeneration: string;
  targetId: string;
  targetGeneration: string;
  sequence: number;
  mediaType: "image/jpeg" | "image/png";
  width: number;
  height: number;
  capturedAt: string;
  sha256: string;
};

export type ComputerFrameEvidenceMismatchReason =
  | "frame_session_mismatch"
  | "frame_target_mismatch"
  | "frame_controller_mismatch"
  | "frame_media_mismatch"
  | "frame_digest_mismatch";

export type ExpectedComputerFrameEvidence = {
  computerSessionId: string;
  controllerGeneration: string;
  targetId: string;
};

/** Controller I/O uses absolute private paths under /tmp, so its cwd carries
 * no data authority. Connected Machines need a native /tmp cwd because their
 * session directory may disappear; managed sandboxes must use /workspace
 * because provider exec confines workdir to the workspace root. */
function placementControllerWorkdir(session: BrowserControlPlacementSession): string {
  if (!session.ensureBrowserControl) return MANAGED_PLACEMENT_CONTROLLER_WORKDIR;
  // A Windows machine has no /tmp. The relative "." resolves to its reported
  // workspace root, which exists for the connection's lifetime.
  return session.controllerHostOs?.() === "windows" ? "." : NATIVE_PLACEMENT_CONTROLLER_WORKDIR;
}

export type PlacementBrowserSessionReference = {
  browserSessionId: string;
  controllerGeneration: string;
};

export type PlacementBrowserSession = PlacementBrowserSessionReference & {
  /** Null when a session continued in the person's own browser with none of
   * its tabs left: it has no tab until one is opened. */
  observation: BrowserObservationValue | null;
  /** The tab inventory at creation, when the controller reports it. */
  targets?: BrowserTargetValue[];
  /** A plain line about how the controller launched this browser. */
  notice?: string;
  /** How a headed managed browser shows on its machine as launched: in a
   * native window, or offscreen with none. An older controller omits it. */
  display?: "window" | "offscreen";
};

export type PlacementComputerSessionReference = {
  computerSessionId: string;
  controllerGeneration: string;
};

export type PlacementComputerSession = PlacementComputerSessionReference & {
  platform: "linux" | "macos" | "windows";
  adapter: string;
  seatId: string;
  displayId: string;
  capabilities: ComputerSessionCapabilitiesValue;
  targets: ComputerTargetValue[];
};

export type CreatePlacementComputerSessionInput = PlacementComputerSessionReference & {
  cursorIdentity?: import("@opengeni/contracts").ComputerCursorIdentity;
  tokenGeneration: number;
  controlToken: string;
  viewToken: string;
};

export type CreatePlacementBrowserSessionInput = PlacementBrowserSessionReference & {
  tokenGeneration: number;
  controlToken: string;
  viewToken: string;
  headed: boolean;
  initialUrl?: string;
  /** Private same-runtime recovery intent; never restores a saved revision. */
  recoverExistingWorkingDirectory?: true;
  restore?: RestorePlacementBrowserStateInput;
  transport?: PlacementBrowserTransport;
  linkedComputer?: PlacementComputerSessionReference;
  networkRoute?: PlacementBrowserNetworkRoute;
};

export type PlacementBrowserNetworkRoute = {
  routeId: string;
  routeVersion: number;
  authorityDigest: string;
  kind: "direct" | "proxy" | "managed" | "tunnel";
  consistency: NetworkRouteConsistencyValue;
  /** Present for an initial authenticated-proxy launch; omitted only when
   * replaying an already-live controller after the referenced credential was
   * rotated. Never persisted or returned by the controller. */
  proxyUrl?: string;
  /** Provider-native egress selector. Provider API authority remains on the
   * external transport and is never duplicated into this route material. */
  providerRoute?: {
    providerId: "browserbase" | "kernel";
    routeId: string;
    egressClass: "datacenter" | "residential" | "isp";
    region: string | null;
  };
};

export type PlacementBrowserTransport =
  | { kind: "managed"; engine?: "chromium" | "lightpanda"; ephemeralPartition?: string }
  | {
      kind: "external_provider";
      providerId: "browserbase" | "kernel";
      placementId: string;
      /** Private launch authority. Browserd never returns or journals it. */
      authority: {
        apiKey: string;
        endpoint?: string;
      };
      timeoutSeconds?: number;
      stealth?: boolean;
    }
  | {
      kind: "attached_chrome";
      deviceId: string;
      connectionGeneration: string;
      browserName: string;
      browserVersion: string;
    };

export type BrowserViewGrant = {
  fencedInputBatches?: true;
  focusedInputObservations?: true;
  grantId: string;
  expiresAt: string;
};

export type ComputerViewGrant = BrowserViewGrant & { scopedRfbInput: boolean };

export type BrowserStateUploadGrant = {
  url: string;
  requiredHeaders: Readonly<Record<string, string>>;
  expiresAt: string;
};

export type BrowserStateDownloadGrant = {
  url: string;
  expiresAt: string;
};

export type RestorePlacementBrowserStateInput = {
  objectKey: string;
  format: typeof BROWSER_PROFILE_ARTIFACT_FORMAT;
  artifactDigest: string;
  contentDigest: string;
  manifestDigest: string;
  sizeBytes: number;
  dataKey: Uint8Array;
  aad: Uint8Array;
  materialization: BrowserRevisionMaterializationValue;
  download: BrowserStateDownloadGrant;
};

export type CapturePlacementBrowserStateInput = PlacementBrowserSessionReference & {
  operationId: string;
  objectKey: string;
  afterCapture: "restart" | "stop";
  dataKey: Uint8Array;
  aad: Uint8Array;
  upload: BrowserStateUploadGrant;
};

export type PlacementBrowserStateCaptureReceipt = PlacementBrowserSessionReference & {
  operationId: string;
  objectKey: string;
  format: typeof BROWSER_PROFILE_ARTIFACT_FORMAT;
  artifactDigest: string;
  contentDigest: string;
  sizeBytes: number;
  fileCount: number;
  profileBytes: number;
  manifest: {
    schemaVersion: 1;
    browserSessionId: string;
    controllerGeneration: string;
    capturedAt: string;
    engine: "chromium" | "chrome";
    engineVersion: string | null;
    driverId: string;
    driverSchemaVersion: number;
    profileCrypto: "chromium_basic" | "chromium_mock_keychain" | "platform_bound";
    platform: "linux" | "macos" | "windows";
    architecture: "x64" | "arm64";
    tabs: Array<{ url: string; selected: boolean }>;
  };
};

/** The exact controller authority a preserved working copy was launched
 * under; the controller refuses any other. */
export type PlacementBrowserWorkingCopyAuthority = PlacementBrowserSessionReference & {
  tokenGeneration: number;
  controlToken: string;
  viewToken: string;
};

export const BROWSER_WORKING_COPY_REFUSALS = [
  "unsupported_platform",
  "browser_running",
  "working_copy_invalid",
  "receipt_not_adoptable",
  "authority_changed",
  "process_state_unknown",
  "adoption_not_needed",
  "adoption_unresolved",
] as const;
export type PlacementBrowserWorkingCopyRefusal = (typeof BROWSER_WORKING_COPY_REFUSALS)[number];

export const BROWSER_WORKING_COPY_ADOPTION_PHASES = [
  "intent",
  "copied",
  "receipt",
  "source_preserved",
  "adopted",
  "interrupted",
  "failed",
  "collision",
  "reverting",
  "reverted",
] as const;
export type PlacementBrowserWorkingCopyAdoptionPhase =
  (typeof BROWSER_WORKING_COPY_ADOPTION_PHASES)[number];

export type PlacementBrowserWorkingCopyAdoption = PlacementBrowserSessionReference & {
  operationId: string;
  manifestDigest: string;
  phase: PlacementBrowserWorkingCopyAdoptionPhase;
  failureCode: string | null;
  /** Directories this adoption kept beside the browser's own, by name. */
  retainedDirectories: string[];
  createdAt: string;
  updatedAt: string;
};

export type PlacementBrowserWorkingCopyInspection = PlacementBrowserSessionReference & {
  platformSupported: boolean;
  refusal: PlacementBrowserWorkingCopyRefusal | null;
  /** Exact digest of the bytes an adoption would take; null when refused. */
  manifest: { digest: string; entries: number; bytes: number; excluded: string[] } | null;
  profileIdentityMatches: boolean;
  /** false only when no process provably uses the profile. */
  profileInUse: boolean | null;
  receipt: {
    operationId: string;
    intent: "launch" | "suspend" | "retire" | "adopt";
    state: string;
    directoryLaunchAllowed: boolean;
    authorityMatches: boolean;
    /** True when this working copy was first launched from a saved checkpoint. */
    launchedFromCheckpoint: boolean;
    adoption: { operationId: string; manifestDigest: string } | null;
  } | null;
  activeAdoption: PlacementBrowserWorkingCopyAdoption | null;
};

/** Runs one controller request on behalf of its owner (see
 * `BrowserControlClient`'s `trackRequest` option). The request calls
 * `checkpoint` before each physical dispatch it makes (the first send, a
 * controller start, an endpoint retry); it throws to stop the request there. */
export type ControllerRequestTracker = <T>(
  request: (checkpoint: () => void) => Promise<T>,
) => Promise<T>;

/** The checkpoint of the tracked controller request in progress, if any. */
const controllerDispatchCheckpoint = new AsyncLocalStorage<() => void>();

/** Throws if the tracked request in progress must not dispatch any more. */
function checkControllerDispatch(): void {
  controllerDispatchCheckpoint.getStore()?.();
}

type JsonControllerRequest = {
  /** Compute housekeeping: only the running agent's native transport. */
  noWake?: boolean;
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  token: string;
  body?: unknown;
  timeoutMs?: number;
};

export type ProvisionBrowserControlClientInput = {
  adminToken: string;
  adminTokenFile?: string;
  allowedOrigins?: readonly string[];
  port?: number;
  timeoutMs?: number;
  /** Called before a request whose own limit exceeds the client default (a
   *  browser state transfer), with that limit. */
  beforeLongRequest?: (timeoutMs: number) => void;
  /** See the `BrowserControlClient` option of the same name. */
  trackRequest?: ControllerRequestTracker;
  /** Native connected-machine sidecar authority. Ignored by image-backed
   * placements, whose browserd is already supervised inside the sandbox image. */
  nativeAuthority?: {
    scopeId: string;
    scopeGeneration: string;
  };
};

export type ProvisionBrowserControlClientResult = {
  client: BrowserControlClient;
  server: EnsureBrowserControlServerResult;
};

export class BrowserControlTransportError extends Error {
  readonly name = "BrowserControlTransportError";
  readonly retryable = true;
}

/**
 * An action request outlived the deadline derived from its own declared waits
 * (browserActionDeadlineMs / computerActionDeadlineMs). The controller may
 * still be running it, so it is neither a transport outage nor safe to replay:
 * callers report it as is and never retry it.
 */
export class BrowserControlActionDeadlineError extends Error {
  readonly name = "BrowserControlActionDeadlineError";
  readonly retryable = false;

  constructor(
    readonly surface: "browser" | "computer",
    readonly deadlineMs: number,
    options?: ErrorOptions,
  ) {
    super(`${surface} action did not finish within its ${deadlineMs} ms deadline`, options);
  }
}

/** Every transport bounds a request by its timeoutMs and then fails with a
 * transport error (curl max-time, the fetch abort, the runner's own deadline
 * or its reply timer). A transport failure that arrives once the deadline has
 * elapsed is that deadline; an earlier one remains an ordinary transport fault. */
const ACTION_DEADLINE_DETECTION_SLACK_MS = 1_000;
/** Connected Machine runners released before the 20-minute request maximum
 * clamp every request to 15 minutes, so on them a longer deadline ends there. */
const LEGACY_RUNNER_REQUEST_MAX_MS = 15 * 60_000;

/** The deadline a transport failure after `elapsedMs` proves was reached, if any. */
function reachedActionDeadline(deadlineMs: number, elapsedMs: number): number | null {
  if (elapsedMs >= deadlineMs - ACTION_DEADLINE_DETECTION_SLACK_MS) return deadlineMs;
  if (
    deadlineMs > LEGACY_RUNNER_REQUEST_MAX_MS &&
    elapsedMs >= LEGACY_RUNNER_REQUEST_MAX_MS - ACTION_DEADLINE_DETECTION_SLACK_MS
  )
    return LEGACY_RUNNER_REQUEST_MAX_MS;
  return null;
}

async function withActionDeadline<T>(
  surface: "browser" | "computer",
  deadlineMs: number,
  request: (timeoutMs: number) => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  try {
    return await request(deadlineMs);
  } catch (error) {
    const reached =
      error instanceof BrowserControlTransportError
        ? reachedActionDeadline(deadlineMs, Date.now() - startedAt)
        : null;
    if (reached !== null) {
      throw new BrowserControlActionDeadlineError(surface, reached, { cause: error });
    }
    throw error;
  }
}

export class BrowserControlProtocolError extends Error {
  readonly name = "BrowserControlProtocolError";
  readonly retryable = false;
}

/** The caller's time ran out while waiting on the controller; the controller's
 * own operation may still be running and a later request can join it. */
export class BrowserControlDeadlineError extends Error {
  readonly name = "BrowserControlDeadlineError";
  readonly retryable = false;
}

export class ComputerFrameEvidenceMismatchError extends BrowserControlProtocolError {
  constructor(readonly reason: ComputerFrameEvidenceMismatchReason) {
    super("computer frame evidence does not match its request");
  }
}

export class BrowserControlRequestError extends Error {
  readonly name = "BrowserControlRequestError";
  readonly retryable: boolean;

  constructor(
    readonly status: number,
    readonly error: InteractionErrorValue,
    /** Operator-only context the controller sent beside a driver failure;
     * logged, never shown to callers. */
    readonly diagnostic: InteractionDriverDiagnostic | null = null,
    /** Operator-only reason the controller sent beside a typed driver
     * failure (see InteractionFailureReason); for metrics, never shown to
     * callers. */
    readonly failureReason: InteractionFailureReason | null = null,
  ) {
    super(error.message);
    this.retryable = error.retryable;
  }
}

/** The controller no longer holds this browser: it has no runtime for it (a
 * 404 from a controller that restarted or dropped it), or it no longer
 * accepts the browser's tokens. Retrying the same request cannot succeed. */
export function isMissingBrowserControllerSession(error: unknown): boolean {
  if (!(error instanceof BrowserControlRequestError)) return false;
  if (error.status === 401 && error.error.code === "permission_denied") return true;
  return (
    error.status === 404 &&
    error.error.code === "resource_not_found" &&
    ["browser session not found", "browser session is not active"].includes(error.error.message)
  );
}

/** A browser action receipt with the operator-only failure reason the
 * controller returned beside it, if any. The reason is not part of
 * BrowserActionReceipt: remove it before passing the receipt on. */
export type BrowserControlActionReceipt = BrowserActionReceiptValue & {
  failureReason?: InteractionFailureReason;
};

export class BrowserControlUnsupportedError extends Error {
  readonly name = "BrowserControlUnsupportedError";
}

function browserControllerCompatibilityError(
  feature: string,
  controllerInAgent: boolean,
): BrowserControlRequestError {
  return new BrowserControlRequestError(409, {
    code: "unsupported",
    // A controller embedded in the Opengeni agent updates with that agent;
    // only image-backed placements have a controller image.
    message: controllerInAgent
      ? `browser controller does not support ${feature}; it runs in an older Opengeni agent, and updating the agent adds support`
      : `browser controller does not support ${feature}; update the placement's controller image to match this release`,
    retryable: false,
  });
}

/** The controller's route table rejected a request before dispatch: its release
 *  predates this route. Distinct from a missing target or session. */
function isLegacyRouteMiss(error: unknown): boolean {
  return (
    error instanceof BrowserControlRequestError &&
    error.status === 404 &&
    error.error.code === "resource_not_found" &&
    error.error.message === "route not found"
  );
}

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

/** Sends authenticated requests to the browser controller of one machine, over its exposed port or from inside the machine. @internal */
class BrowserControlRequests {
  readonly port: number;
  protected readonly session: BrowserControlPlacementSession;
  protected readonly adminToken: string;
  private readonly timeoutMs: number;
  protected readonly nativeAuthority: { scopeId: string; scopeGeneration: string } | undefined;
  private readonly beforeLongRequest: ((timeoutMs: number) => void) | undefined;
  private readonly trackRequest: ControllerRequestTracker | undefined;

  constructor(
    session: BrowserControlPlacementSession,
    options: {
      adminToken: string;
      port?: number;
      timeoutMs?: number;
      nativeAuthority?: { scopeId: string; scopeGeneration: string };
      /** Called before a request whose own timeout is longer than the default
       * (a browser state transfer), so the caller can keep its own deadline
       * above it. */
      beforeLongRequest?: (timeoutMs: number) => void;
      /** Wraps each controller request, so the caller can refuse new ones and
       * know while one is still in flight. */
      trackRequest?: ControllerRequestTracker;
    },
  ) {
    requirePlacementRequestSurface(session);
    this.session = session;
    this.adminToken = requireToken(options.adminToken, "browser controller admin token");
    this.port = boundedPort(options.port ?? BROWSER_CONTROL_PORT);
    this.timeoutMs = boundedTimeout(options.timeoutMs ?? INTERACTION_REQUEST_TIMEOUT_MS);
    this.nativeAuthority = options.nativeAuthority;
    this.beforeLongRequest = options.beforeLongRequest;
    this.trackRequest = options.trackRequest;
  }

  /** True when the controller ships inside the placement's Opengeni agent
   *  (connected machines, attached devices, compute sandboxes) rather than a
   *  controller image pinned to this release. */
  controllerRunsInAgent(): boolean {
    return typeof this.session.ensureBrowserControl === "function";
  }

  async requestForSession(input: {
    method: "GET" | "POST" | "DELETE";
    path: string;
    token: string;
    body?: unknown;
    timeoutMs?: number;
  }): Promise<unknown> {
    return await this.requestJson(input);
  }

  async requestBytesForSession(input: {
    method: "GET";
    path: string;
    token: string;
    expectedFrameEvidence: ExpectedComputerFrameEvidence;
    timeoutMs?: number;
  }): Promise<ComputerControlFrame> {
    return (await this.requestBytes({ ...input, surface: "computer" })) as ComputerControlFrame;
  }

  async requestBrowserBytesForSession(input: {
    method: "GET";
    path: string;
    token: string;
    expectedFrameEvidence: ExpectedBrowserFrameEvidence;
    timeoutMs?: number;
  }): Promise<BrowserControlFrame> {
    return (await this.requestBytes({ ...input, surface: "browser" })) as BrowserControlFrame;
  }

  protected async requestJson(
    input: JsonControllerRequest,
    retryNativeEndpoint = true,
  ): Promise<unknown> {
    // One request (with its internal endpoint retry) is one tracked request.
    if (retryNativeEndpoint && this.trackRequest) {
      return await this.trackRequest(
        async (checkpoint) =>
          await controllerDispatchCheckpoint.run(
            checkpoint,
            async () => await this.requestJsonOnce(input, true),
          ),
      );
    }
    return await this.requestJsonOnce(input, retryNativeEndpoint);
  }

  private async requestJsonOnce(
    input: JsonControllerRequest,
    retryNativeEndpoint: boolean,
  ): Promise<unknown> {
    // Every send, including an endpoint retry, is one physical dispatch.
    checkControllerDispatch();
    if (input.timeoutMs !== undefined && input.timeoutMs > this.timeoutMs) {
      try {
        this.beforeLongRequest?.(input.timeoutMs);
      } catch {
        // Deadline bookkeeping never fails the request.
      }
    }
    // Image-backed placements expose browserd through the provider tunnel. Use
    // that actual data plane for control too: one authenticated HTTP request,
    // instead of materializing files and starting curl through the sandbox exec
    // API for every click or key. Connected machines keep their agent transport.
    if (!input.noWake && this.session.resolveExposedPort && !this.session.ensureBrowserControl) {
      try {
        const endpoint = await this.session.resolveExposedPort(this.port);
        // A prefixed proxy may rewrite Authorization, so a host-side Bearer
        // cannot be both the proxy key and the browserd admin token. Native `/`
        // tunnels host-fetch; a prefixed proxy uses in-box loopback curl. A
        // cached controller-only session has no exec, so host-fetching a
        // prefixed proxy would 401; throw a retryable transport error so the
        // caller invalidates and provisions.
        const hostFetchAllowed = exposedPortAllowsHostFetch(endpoint);
        const canExec = Boolean(this.session.exec || this.session.execCommand);
        if (!hostFetchAllowed && !canExec) {
          throw new BrowserControlTransportError(
            "cached browser controller endpoint cannot host-fetch a prefixed proxy",
          );
        }
        if (hostFetchAllowed) {
          try {
            // The endpoint lookup may resolve after the request stopped.
            checkControllerDispatch();
            return await requestExposedController(endpoint, input, this.timeoutMs);
          } catch (error) {
            if (
              retryNativeEndpoint &&
              input.method === "GET" &&
              error instanceof BrowserControlTransportError
            ) {
              return await this.requestJson(input, false);
            }
            throw error;
          }
        }
      } catch (error) {
        // A stopped request ends here, not on another transport.
        checkControllerDispatch();
        if (
          error instanceof BrowserControlRequestError ||
          error instanceof BrowserControlProtocolError ||
          error instanceof BrowserControlTransportError ||
          error instanceof RangeError
        ) {
          throw error;
        }
        if (!this.session.exec && !this.session.execCommand) {
          throw new BrowserControlTransportError(
            "cached browser controller endpoint is temporarily unavailable",
            { cause: error },
          );
        }
        // A placement with exec falls back to in-box curl when port discovery
        // fails.
      }
    }

    const native = await this.requestNative(input, BROWSER_CONTROL_MAX_JSON_BYTES);
    // An asleep, absent or older agent keeps its normal idle release. Never
    // fall through to a command or a file transfer: either would wake it.
    if (!native && input.noWake) return undefined;
    if (native) {
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(native.body);
      } catch (error) {
        throw new BrowserControlProtocolError("browser controller response is not UTF-8", {
          cause: error,
        });
      }
      return parseEnvelope(text, native.status);
    }

    if (
      this.session.execWithInput &&
      (input.body === undefined || Buffer.byteLength(JSON.stringify(input.body)) <= 32 * 1024)
    ) {
      try {
        const response = await this.requestStream(input, BROWSER_CONTROL_MAX_JSON_BYTES);
        return parseEnvelope(
          new TextDecoder("utf-8", { fatal: true }).decode(response.data),
          response.status,
        );
      } catch (error) {
        if (
          retryNativeEndpoint &&
          input.method === "GET" &&
          this.nativeAuthority &&
          this.session.ensureBrowserControl &&
          error instanceof BrowserControlTransportError
        ) {
          nativeControllerPorts.delete(nativeControllerKey(this.nativeAuthority));
          await this.controllerPort();
          return await this.requestJson(input, false);
        }
        throw error;
      } finally {
        await this.session.finalizeOpStreamOps?.().catch(() => undefined);
      }
    }

    const controllerPort = await this.controllerPort();
    const directory = `${CLIENT_ROOT}/${randomUUID()}`;
    const configPath = `${directory}/curl.conf`;
    const requestPath = `${directory}/request.json`;
    const responsePath = `${directory}/response.json`;
    const statusPath = `${directory}/status`;
    const exitPath = `${directory}/curl-exit`;
    const token = requireToken(input.token, "browser controller token");
    const timeoutMs = boundedTimeout(input.timeoutMs ?? this.timeoutMs);
    const url = localControllerUrl(controllerPort, input.path);
    const body = input.body === undefined ? undefined : JSON.stringify(input.body);
    try {
      checkControllerDispatch();
      await runChecked(
        this.session,
        `umask 077; install -d -m 0700 -- ${shellQuote(directory)}; printf '%s\\n' ${shellQuote(COMMAND_OK)}`,
        timeoutMs,
      );
      if (body !== undefined) {
        if (Buffer.byteLength(body) > BROWSER_CONTROL_MAX_JSON_BYTES) {
          throw new RangeError("browser controller request body is too large");
        }
        await writePrivateFile(
          this.session,
          { path: requestPath, content: body, createParents: false },
          timeoutMs,
        );
      }
      await writePrivateFile(
        this.session,
        {
          path: configPath,
          content: curlConfig({
            method: input.method,
            url,
            token,
            responsePath,
            ...(body === undefined ? {} : { requestPath }),
            timeoutMs,
          }),
          createParents: false,
        },
        timeoutMs,
      );
      // The request may have stopped during the setup above.
      checkControllerDispatch();
      await runChecked(
        this.session,
        `chmod 0600 -- ${shellQuote(configPath)}${body === undefined ? "" : ` ${shellQuote(requestPath)}`}; : > ${shellQuote(statusPath)}; curl --disable --config ${shellQuote(configPath)} > ${shellQuote(statusPath)}; curl_exit=$?; printf '%s' "$curl_exit" > ${shellQuote(exitPath)}; printf '%s\\n' ${shellQuote(COMMAND_OK)}`,
        timeoutMs,
      );
      const curlExit = parseUnsignedInteger(
        await readText(this.session, exitPath, 32, timeoutMs),
        "curl exit",
      );
      if (curlExit !== 0) {
        throw new BrowserControlTransportError(
          `browser controller transport failed (curl exit ${curlExit})`,
        );
      }
      const status = parseHttpStatus(await readText(this.session, statusPath, 32, timeoutMs));
      const responseText = await readText(
        this.session,
        responsePath,
        BROWSER_CONTROL_MAX_JSON_BYTES + 1,
        timeoutMs,
      );
      if (Buffer.byteLength(responseText) > BROWSER_CONTROL_MAX_JSON_BYTES) {
        throw new BrowserControlProtocolError("browser controller response is too large");
      }
      return parseEnvelope(responseText, status);
    } catch (error) {
      // A stopped request ends with its abandonment, not a transport error.
      checkControllerDispatch();
      if (
        error instanceof BrowserControlRequestError ||
        error instanceof BrowserControlProtocolError ||
        error instanceof RangeError
      ) {
        throw error;
      }
      if (error instanceof BrowserControlTransportError) {
        if (
          retryNativeEndpoint &&
          input.method === "GET" &&
          this.nativeAuthority &&
          this.session.ensureBrowserControl
        ) {
          nativeControllerPorts.delete(nativeControllerKey(this.nativeAuthority));
          await this.controllerPort();
          return await this.requestJson(input, false);
        }
        throw error;
      }
      throw new BrowserControlTransportError("browser controller request transport failed", {
        cause: error,
      });
    } finally {
      await runBestEffort(this.session, `rm -rf -- ${shellQuote(directory)}`);
      await this.session.finalizeOpStreamOps?.().catch(() => undefined);
    }
  }

  private async requestBytes(
    input: FrameRequest,
    retryNativeEndpoint = true,
  ): Promise<ComputerControlFrame | BrowserControlFrame> {
    if (retryNativeEndpoint && this.trackRequest) {
      return await this.trackRequest(
        async (checkpoint) =>
          await controllerDispatchCheckpoint.run(
            checkpoint,
            async () => await this.requestBytesOnce(input, true),
          ),
      );
    }
    return await this.requestBytesOnce(input, retryNativeEndpoint);
  }

  private async requestBytesOnce(
    input: FrameRequest,
    retryNativeEndpoint: boolean,
  ): Promise<ComputerControlFrame | BrowserControlFrame> {
    checkControllerDispatch();
    if (this.session.resolveExposedPort && !this.session.ensureBrowserControl) {
      try {
        const endpoint = await this.session.resolveExposedPort(this.port);
        const hostFetchAllowed = exposedPortAllowsHostFetch(endpoint);
        const canExec = Boolean(this.session.exec || this.session.execCommand);
        if (!hostFetchAllowed && !canExec) {
          throw new BrowserControlTransportError(
            "cached browser controller endpoint cannot host-fetch a prefixed proxy",
          );
        }
        if (hostFetchAllowed) {
          try {
            checkControllerDispatch();
            return await requestExposedControllerBytes(endpoint, input, this.timeoutMs);
          } catch (error) {
            if (retryNativeEndpoint && error instanceof BrowserControlTransportError) {
              return await this.requestBytes(input, false);
            }
            throw error;
          }
        }
      } catch (error) {
        checkControllerDispatch();
        if (
          error instanceof BrowserControlRequestError ||
          error instanceof BrowserControlProtocolError ||
          error instanceof BrowserControlTransportError ||
          error instanceof RangeError
        ) {
          throw error;
        }
        if (!this.session.exec && !this.session.execCommand) {
          throw new BrowserControlTransportError(
            "cached browser controller endpoint is temporarily unavailable",
            { cause: error },
          );
        }
      }
    }

    const nativeFrame = await this.requestNative(
      input,
      input.surface === "browser" ? 24 * 1024 * 1024 : COMPUTER_SCREENSHOT_MAX_BYTES,
    );
    if (nativeFrame) {
      if (nativeFrame.status < 200 || nativeFrame.status >= 300) {
        parseEnvelope(new TextDecoder().decode(nativeFrame.body), nativeFrame.status);
        throw new BrowserControlProtocolError("browser controller image response is invalid");
      }
      return controllerImageFrame(nativeFrame.body, nativeFrame.headers, input);
    }

    if (this.session.execWithInput) {
      try {
        const response = await this.requestStream(
          input,
          input.surface === "browser" ? 24 * 1024 * 1024 : COMPUTER_SCREENSHOT_MAX_BYTES,
        );
        if (response.status < 200 || response.status >= 300) {
          parseEnvelope(new TextDecoder().decode(response.data), response.status);
          throw new BrowserControlProtocolError("browser controller image response is invalid");
        }
        return controllerImageFrame(response.data, response.headers, input);
      } catch (error) {
        if (
          retryNativeEndpoint &&
          this.nativeAuthority &&
          this.session.ensureBrowserControl &&
          error instanceof BrowserControlTransportError
        ) {
          nativeControllerPorts.delete(nativeControllerKey(this.nativeAuthority));
          await this.controllerPort();
          return await this.requestBytes(input, false);
        }
        throw error;
      } finally {
        await this.session.finalizeOpStreamOps?.().catch(() => undefined);
      }
    }

    const controllerPort = await this.controllerPort();
    const directory = `${CLIENT_ROOT}/${randomUUID()}`;
    const configPath = `${directory}/curl.conf`;
    const responsePath = `${directory}/response.bin`;
    const responseHeadersPath = `${directory}/response.headers`;
    const statusPath = `${directory}/status`;
    const exitPath = `${directory}/curl-exit`;
    const token = requireToken(input.token, "browser controller token");
    const timeoutMs = boundedTimeout(input.timeoutMs ?? this.timeoutMs);
    const url = localControllerUrl(controllerPort, input.path);
    try {
      checkControllerDispatch();
      await runChecked(
        this.session,
        `umask 077; install -d -m 0700 -- ${shellQuote(directory)}; printf '%s\n' ${shellQuote(COMMAND_OK)}`,
        timeoutMs,
      );
      await writePrivateFile(
        this.session,
        {
          path: configPath,
          content: curlConfig({
            method: input.method,
            url,
            token,
            responsePath,
            responseHeadersPath,
            timeoutMs,
          }),
          createParents: false,
        },
        timeoutMs,
      );
      checkControllerDispatch();
      await runChecked(
        this.session,
        `chmod 0600 -- ${shellQuote(configPath)}; : > ${shellQuote(statusPath)}; curl --disable --config ${shellQuote(configPath)} > ${shellQuote(statusPath)}; curl_exit=$?; printf '%s' "$curl_exit" > ${shellQuote(exitPath)}; printf '%s\n' ${shellQuote(COMMAND_OK)}`,
        timeoutMs,
      );
      const curlExit = parseUnsignedInteger(
        await readText(this.session, exitPath, 32, timeoutMs),
        "curl exit",
      );
      if (curlExit !== 0) {
        throw new BrowserControlTransportError(
          `browser controller transport failed (curl exit ${curlExit})`,
        );
      }
      const status = parseHttpStatus(await readText(this.session, statusPath, 32, timeoutMs));
      if (status < 200 || status >= 300) {
        const responseText = await readText(
          this.session,
          responsePath,
          BROWSER_CONTROL_MAX_JSON_BYTES + 1,
          timeoutMs,
        );
        parseEnvelope(responseText, status);
        throw new BrowserControlProtocolError("browser controller image response is invalid");
      }
      const headers = parseCurlResponseHeaders(
        await readText(this.session, responseHeadersPath, 64 * 1024, timeoutMs),
      );
      const data = await readBytes(
        this.session,
        responsePath,
        input.surface === "browser" ? 24 * 1024 * 1024 : COMPUTER_SCREENSHOT_MAX_BYTES,
        timeoutMs,
      );
      return controllerImageFrame(data, headers, input);
    } catch (error) {
      checkControllerDispatch();
      if (
        error instanceof BrowserControlRequestError ||
        error instanceof BrowserControlProtocolError ||
        error instanceof RangeError
      ) {
        throw error;
      }
      if (error instanceof BrowserControlTransportError) {
        if (retryNativeEndpoint && this.nativeAuthority && this.session.ensureBrowserControl) {
          nativeControllerPorts.delete(nativeControllerKey(this.nativeAuthority));
          await this.controllerPort();
          return await this.requestBytes(input, false);
        }
        throw error;
      }
      throw new BrowserControlTransportError("browser controller image transport failed", {
        cause: error,
      });
    } finally {
      await runBestEffort(this.session, `rm -rf -- ${shellQuote(directory)}`);
      await this.session.finalizeOpStreamOps?.().catch(() => undefined);
    }
  }

  private async requestStream(
    input: { method: string; path: string; token: string; body?: unknown; timeoutMs?: number },
    maxBytes: number,
  ): Promise<ReturnType<typeof parseControllerStreamResponse>> {
    const port = await this.controllerPort();
    const request = controllerStreamRequest({
      method: input.method,
      url: localControllerUrl(port, input.path),
      token: requireToken(input.token, "browser controller token"),
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      timeoutMs: boundedTimeout(input.timeoutMs ?? this.timeoutMs),
      maxBytes,
      host: this.session.controllerHostOs?.() ?? "posix",
    });
    try {
      checkControllerDispatch();
      const result = await this.session.execWithInput!({
        cmd: request.cmd,
        stdin: request.stdin,
        shell: request.shell,
        login: false,
        workdir: placementControllerWorkdir(this.session),
      });
      if (result.exitCode !== 0 || result.stdout === undefined) {
        throw new BrowserControlTransportError("browser controller command failed");
      }
      return parseControllerStreamResponse(result.stdout, request.marker, maxBytes);
    } catch (error) {
      checkControllerDispatch();
      if (error instanceof RangeError || error instanceof BrowserControlTransportError) throw error;
      throw new BrowserControlTransportError("browser controller request transport failed", {
        cause: error,
      });
    }
  }

  private async controllerPort(): Promise<number> {
    if (!this.nativeAuthority || !this.session.ensureBrowserControl) return this.port;
    return await this.ensureControllerPort(false);
  }

  /** The agent-native transport: one in-process loopback request on the
   * Connected Machine, addressed by authority scope, with no process started.
   * Null when the placement does not serve it; the caller then keeps its
   * command transport. A controller that is not running receives nothing, so
   * it is ensured and the request sent once more whatever its method, except
   * for a no-wake request, which never starts or retries anything. */
  private async requestNative(
    input: JsonControllerRequest,
    maxResponseBytes: number,
    retry = true,
  ): Promise<{ status: number; headers: Map<string, string>; body: Uint8Array } | null> {
    const authority = this.nativeAuthority;
    if (!authority || !this.session.browserControlHttp || !this.session.ensureBrowserControl) {
      return null;
    }
    const method = input.method;
    if (method !== "GET" && method !== "POST" && method !== "PUT" && method !== "DELETE") {
      throw new BrowserControlProtocolError("browser controller request method is invalid");
    }
    // Validates the path exactly as the command transport does.
    localControllerUrl(this.port, input.path);
    const body =
      input.body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(input.body));
    if (body !== undefined && body.byteLength > BROWSER_CONTROL_MAX_JSON_BYTES) {
      throw new RangeError("browser controller request body is too large");
    }
    let outcome: BrowserControlHttpOutcome;
    // Each send (and the resend after starting the controller) is a dispatch.
    checkControllerDispatch();
    try {
      outcome = await this.session.browserControlHttp({
        ...(input.noWake ? { noWake: true } : {}),
        scopeId: authority.scopeId,
        scopeGeneration: authority.scopeGeneration,
        method,
        path: input.path,
        bearerToken: requireToken(input.token, "browser controller token"),
        ...(body === undefined ? {} : { body }),
        timeoutMs: boundedTimeout(input.timeoutMs ?? this.timeoutMs),
        maxResponseBytes,
      });
    } catch (error) {
      if (input.noWake && isAgentNotAnswered(error)) return null;
      if (!input.noWake && retry && method === "GET") {
        await this.ensureControllerPort(true);
        return await this.requestNative(input, maxResponseBytes, false);
      }
      throw new BrowserControlTransportError("browser controller request transport failed", {
        cause: error,
      });
    }
    if (outcome.kind === "unsupported") return null;
    if (outcome.kind === "controller_absent") {
      if (input.noWake) return null;
      if (!retry) throw new BrowserControlTransportError("browser controller is not running");
      await this.ensureControllerPort(true);
      return await this.requestNative(input, maxResponseBytes, false);
    }
    return outcome;
  }

  private async ensureControllerPort(replace: boolean): Promise<number> {
    if (!this.nativeAuthority || !this.session.ensureBrowserControl) return this.port;
    const key = nativeControllerKey(this.nativeAuthority);
    if (replace) nativeControllerPorts.delete(key);
    const cached = nativeControllerPorts.get(key);
    if (cached !== undefined) return cached;
    // Starting the controller acts on the sandbox.
    checkControllerDispatch();
    const ensured = await this.session.ensureBrowserControl({
      scopeId: this.nativeAuthority.scopeId,
      scopeGeneration: this.nativeAuthority.scopeGeneration,
      adminToken: this.adminToken,
      allowedOrigins: [],
    });
    const port = boundedPort(ensured.port);
    nativeControllerPorts.set(key, port);
    return port;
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

function nativeControllerKey(authority: { scopeId: string; scopeGeneration: string }): string {
  return `${authority.scopeId}\u0000${authority.scopeGeneration}`;
}

export class BrowserControlSessionClient {
  readonly reference: PlacementBrowserSessionReference;
  private readonly parent: BrowserControlClient;
  private readonly controlToken: string;
  private readonly viewToken: string;

  constructor(
    parent: BrowserControlClient,
    input: {
      reference: PlacementBrowserSessionReference;
      controlToken: string;
      viewToken: string;
    },
  ) {
    this.parent = parent;
    this.reference = parseReference(input.reference);
    this.controlToken = requireToken(input.controlToken, "browser control token");
    this.viewToken = requireToken(input.viewToken, "browser view token");
  }

  async listTargets(): Promise<BrowserTargetValue[]> {
    const data = await this.parent.requestForSession({
      method: "GET",
      path: this.path("targets"),
      token: this.viewToken,
    });
    if (!Array.isArray(data)) {
      throw new BrowserControlProtocolError("browser controller returned malformed targets");
    }
    return data.map((target) => BrowserTarget.parse(target));
  }

  /** How the session's live frame streams are doing, from controllers that
   * report it (an older controller refuses the route). Diagnostics only:
   * states, counts and times, never page content. */
  async frameHealth(): Promise<BrowserFrameHealthValue> {
    const data = await this.parent.requestForSession({
      method: "GET",
      path: this.path("frame-health"),
      token: this.viewToken,
    });
    const health = BrowserFrameHealth.parse(data);
    if (
      health.browserSessionId !== this.reference.browserSessionId ||
      health.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError(
        "browser controller returned frame health for another session binding",
      );
    }
    return health;
  }

  async listDownloads(): Promise<BrowserDownloadListResponseValue> {
    const data = await this.parent.requestForSession({
      method: "GET",
      path: this.path("downloads"),
      token: this.viewToken,
    });
    const response = BrowserDownloadListResponse.parse(data);
    if (
      response.browserSessionId !== this.reference.browserSessionId ||
      response.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError(
        "browser controller returned downloads for another session binding",
      );
    }
    return response;
  }

  async download(downloadId: string): Promise<BrowserDownloadValue> {
    const id = requireUuid(downloadId, "download id");
    const data = await this.parent.requestForSession({
      method: "GET",
      path: this.path(`downloads/${id}`),
      token: this.viewToken,
    });
    const download = BrowserDownload.parse(data);
    if (
      download.id !== id ||
      download.browserSessionId !== this.reference.browserSessionId ||
      download.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError("browser controller returned another download binding");
    }
    return download;
  }

  /** A download and whether this controller uploads it in signed parts.
   * A controller that predates part uploads ignores the question and answers
   * with the download alone; it takes one signed PUT. */
  async downloadForUpload(
    downloadId: string,
  ): Promise<{ download: BrowserDownloadValue; uploadParts: boolean }> {
    const id = requireUuid(downloadId, "download id");
    const data = await this.parent.requestForSession({
      method: "GET",
      path: this.path(`downloads/${id}?uploadParts=1`),
      token: this.viewToken,
    });
    let uploadParts = false;
    let value = data;
    if (data && typeof data === "object" && "uploadParts" in data) {
      const { uploadParts: flag, ...rest } = data as Record<string, unknown>;
      if (flag !== true) {
        throw new BrowserControlProtocolError("browser controller returned an invalid download");
      }
      uploadParts = true;
      value = rest;
    }
    const download = BrowserDownload.parse(value);
    if (
      download.id !== id ||
      download.browserSessionId !== this.reference.browserSessionId ||
      download.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError("browser controller returned another download binding");
    }
    return { download, uploadParts };
  }

  async exportDownload(
    downloadId: string,
    requestInput: BrowserDownloadExportRequestValue,
    options: {
      /** Give up (the upload keeps its operation, so a retry joins it) once
       * this time (epoch milliseconds) passes. */
      deadlineAt?: number;
      /** How long the reported bytes may stay unchanged; tests shorten it. */
      stallMs?: number;
    } = {},
  ): Promise<BrowserDownloadExportReceiptValue> {
    const id = requireUuid(downloadId, "download id");
    const request = BrowserDownloadExportRequest.parse(requestInput);
    if (request.downloadId !== id) {
      throw new BrowserControlProtocolError("download export targets another resource");
    }
    // A large download uploads for as long as it keeps moving: join it in
    // bounded waits, and stop when the bytes it reports stop growing. The
    // controller also fails an upload that stops moving, which ends this loop
    // with its error.
    let lastBytes = -1;
    let lastMovedAt = Date.now();
    for (;;) {
      const remainingMs =
        options.deadlineAt === undefined
          ? Number.POSITIVE_INFINITY
          : options.deadlineAt - Date.now();
      if (remainingMs <= 0) {
        throw new BrowserControlDeadlineError(
          "the time left ran out before the download finished uploading",
        );
      }
      const status = await this.uploadDownload(
        {
          ...request,
          waitMs: Math.max(1_000, Math.min(BROWSER_STAGING_WAIT_MS, Math.floor(remainingMs))),
        },
        { progress: true },
      );
      if (!status) break;
      if (status.receipt) return status.receipt;
      if (status.uploadedBytes === undefined) continue;
      if (status.uploadedBytes !== lastBytes) {
        lastBytes = status.uploadedBytes;
        lastMovedAt = Date.now();
      } else if (Date.now() - lastMovedAt > (options.stallMs ?? BROWSER_STAGING_STALL_MS)) {
        throw new BrowserControlProtocolError("the download stopped uploading from the browser");
      }
    }
    // A controller that predates joinable uploads exports in one request.
    const receipt = BrowserDownloadExportReceipt.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path(`downloads/${id}/exports`),
        token: this.controlToken,
        body: request,
      }),
    );
    if (receipt.operationId !== request.operationId || receipt.downloadId !== id) {
      throw new BrowserControlProtocolError("browser controller returned another export receipt");
    }
    return receipt;
  }

  /** Starts or joins a download export with a bounded wait. Null means the
   * controller predates this route, not that an upload is still running. */
  async uploadDownload(
    requestInput: BrowserDownloadUploadRequestValue,
    options: { progress?: boolean } = {},
  ): Promise<BrowserDownloadUploadStatusValue | null> {
    const request = BrowserDownloadUploadRequest.parse(requestInput);
    let data: unknown;
    try {
      data = await this.parent.requestForSession({
        method: "POST",
        // A controller that predates progress ignores the question.
        path: this.path(
          `downloads/${request.downloadId}/uploads${options.progress ? "?progress=1" : ""}`,
        ),
        token: this.controlToken,
        body: request,
        timeoutMs: request.waitMs + BROWSER_UPLOAD_RESPONSE_MARGIN_MS,
      });
    } catch (error) {
      if (isLegacyRouteMiss(error)) return null;
      throw error;
    }
    const status = BrowserDownloadUploadStatus.parse(data);
    if (
      status.downloadId !== request.downloadId ||
      status.operationId !== request.operationId ||
      (status.receipt &&
        (status.receipt.downloadId !== request.downloadId ||
          status.receipt.operationId !== request.operationId))
    ) {
      throw new BrowserControlProtocolError("browser controller returned another export receipt");
    }
    return status;
  }

  async startRecording(targetId: string): Promise<BrowserRecordingSummaryValue> {
    let data: unknown;
    try {
      data = await this.parent.requestForSession({
        method: "POST",
        path: this.path("recordings"),
        token: this.controlToken,
        body: BrowserRecordingStartRequest.parse({ targetId }),
      });
    } catch (error) {
      // A controller older than browser recording has no such route; say so
      // instead of surfacing a bare "route not found".
      if (isLegacyRouteMiss(error))
        throw browserControllerCompatibilityError(
          "browser recording",
          this.parent.controllerRunsInAgent(),
        );
      throw error;
    }
    return BrowserRecordingSummary.parse(data);
  }

  async recording(recordingId: string): Promise<BrowserRecordingSummaryValue> {
    const id = requireUuid(recordingId, "recording id");
    return BrowserRecordingSummary.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: this.path(`recordings/${id}`),
        token: this.viewToken,
      }),
    );
  }

  async stopRecording(recordingId: string): Promise<BrowserRecordingSummaryValue> {
    const id = requireUuid(recordingId, "recording id");
    return BrowserRecordingSummary.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path(`recordings/${id}/stop`),
        token: this.controlToken,
        body: {},
        timeoutMs: BROWSER_RECORDING_STOP_TIMEOUT_MS,
      }),
    );
  }

  /** Waits for the whole bundle upload. Controllers that support it are asked
   * through `uploadRecording` instead, which never outlives a slow link. */
  async exportRecording(
    requestInput: BrowserRecordingExportRequestValue,
    options: { timeoutMs?: number } = {},
  ): Promise<BrowserRecordingExportReceiptValue> {
    const request = BrowserRecordingExportRequest.parse(requestInput);
    const receipt = BrowserRecordingExportReceipt.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path(`recordings/${request.recordingId}/exports`),
        token: this.controlToken,
        body: request,
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      }),
    );
    if (receipt.recordingId !== request.recordingId) {
      throw new BrowserControlProtocolError("browser controller returned another recording");
    }
    return receipt;
  }

  /** Starts or joins the bundle upload and waits at most `waitMs` for it to
   * land. Returns null from a controller that predates resumable uploads. */
  async uploadRecording(
    requestInput: BrowserRecordingUploadRequestValue,
  ): Promise<BrowserRecordingUploadStatusValue | null> {
    const request = BrowserRecordingUploadRequest.parse(requestInput);
    let data: unknown;
    try {
      data = await this.parent.requestForSession({
        method: "POST",
        path: this.path(`recordings/${request.recordingId}/uploads`),
        token: this.controlToken,
        body: request,
        timeoutMs: request.waitMs + BROWSER_UPLOAD_RESPONSE_MARGIN_MS,
      });
    } catch (error) {
      if (isLegacyRouteMiss(error)) return null;
      throw error;
    }
    const status = BrowserRecordingUploadStatus.parse(data);
    if (status.recordingId !== request.recordingId) {
      throw new BrowserControlProtocolError("browser controller returned another recording");
    }
    return status;
  }

  async openTarget(url?: string): Promise<BrowserObservationValue> {
    return BrowserObservation.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path("targets"),
        token: this.controlToken,
        body: url === undefined ? {} : { url: boundedUrl(url) },
      }),
    );
  }

  async openTargetWithInventory(url?: string): Promise<BrowserTargetListResponseValue> {
    let response: BrowserTargetListResponseValue;
    try {
      response = BrowserTargetListResponse.parse(
        await this.parent.requestForSession({
          method: "POST",
          path: this.path("targets/open-with-inventory"),
          token: this.controlToken,
          body: url === undefined ? {} : { url: boundedUrl(url) },
        }),
      );
    } catch (error) {
      // A controller image older than this release has no such route. Its
      // route table rejects the request before dispatch, so no tab was opened
      // and the original open route is safe to use instead. Every other
      // failure, including an uncertain open outcome, is never re-sent.
      if (!isLegacyRouteMiss(error)) throw error;
      const opened = await this.openTarget(url);
      if (
        opened.target.browserSessionId !== this.reference.browserSessionId ||
        opened.target.controllerGeneration !== this.reference.controllerGeneration
      ) {
        throw new BrowserControlProtocolError(
          "browser controller opened a tab for another session binding",
        );
      }
      let targets: BrowserTargetValue[];
      try {
        targets = await this.listTargets();
      } catch {
        // The tab is open. A raw inventory error (for example a missing or
        // re-tokened session) would let a caller's recovery replay the open.
        throw new BrowserControlRequestError(409, {
          code: "outcome_unknown",
          message:
            "browser tab was opened, but the tab list could not be read; list tabs before opening it again",
          retryable: false,
        });
      }
      response = {
        browserSessionId: this.reference.browserSessionId,
        controllerGeneration: this.reference.controllerGeneration,
        targets,
      };
    }
    if (
      response.browserSessionId !== this.reference.browserSessionId ||
      response.controllerGeneration !== this.reference.controllerGeneration ||
      response.targets.some(
        (target) =>
          target.browserSessionId !== this.reference.browserSessionId ||
          target.controllerGeneration !== this.reference.controllerGeneration,
      )
    ) {
      throw new BrowserControlProtocolError(
        "browser controller returned inventory for another session binding",
      );
    }
    return response;
  }

  /** notices: the caller is the agent and receives (and so uses up) any
   * notice about the tab; see BROWSER_OBSERVATION_NOTICES_PARAMETER. */
  async selectTarget(
    targetId: string,
    options: BrowserObservationNoticeRequest = {},
  ): Promise<BrowserObservationValue> {
    return BrowserObservation.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: withObservationNotices(this.targetPath(targetId, "select"), options),
        token: this.controlToken,
        body: {},
      }),
    );
  }

  async closeTarget(targetId: string): Promise<BrowserTargetValue[]> {
    const data = await this.parent.requestForSession({
      method: "DELETE",
      path: this.targetPath(targetId),
      token: this.controlToken,
    });
    if (!Array.isArray(data)) {
      throw new BrowserControlProtocolError("browser controller returned malformed targets");
    }
    return data.map((target) => BrowserTarget.parse(target));
  }

  async observe(
    targetId: string,
    options: BrowserObservationNoticeRequest = {},
  ): Promise<BrowserObservationValue> {
    return BrowserObservation.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: withObservationNotices(this.targetPath(targetId, "observation"), options),
        token: this.viewToken,
      }),
    );
  }

  async targetState(targetId: string): Promise<BrowserTargetStateValue> {
    let state: BrowserTargetStateValue;
    try {
      state = BrowserTargetState.parse(
        await this.parent.requestForSession({
          method: "GET",
          path: this.targetPath(targetId, "state"),
          token: this.viewToken,
        }),
      );
    } catch (error) {
      // Active Connected Machines can run an older browserd during an API rollout.
      // Only its exact unknown-route response permits the existing observation path.
      // A missing session or target must keep its original error.
      if (
        !(error instanceof BrowserControlRequestError) ||
        error.status !== 404 ||
        error.error.code !== "resource_not_found" ||
        error.error.message !== "route not found"
      ) {
        throw error;
      }
      const observation = await this.observe(targetId);
      state = BrowserTargetState.parse({
        browserSessionId: observation.browserSessionId,
        controllerGeneration: observation.target.controllerGeneration,
        targetId: observation.target.id,
        targetGeneration: observation.target.targetGeneration,
        documentGeneration: observation.target.documentGeneration,
        frameId: observation.frameId,
      });
    }
    if (
      state.browserSessionId !== this.reference.browserSessionId ||
      state.controllerGeneration !== this.reference.controllerGeneration ||
      state.targetId !== targetId
    ) {
      throw new BrowserControlProtocolError("browser target state belongs to another binding");
    }
    return state;
  }

  async readDom(
    targetId: string,
    requestInput: BrowserDomReadRequestValue,
  ): Promise<BrowserDomReadResponseValue> {
    const request = BrowserDomReadRequest.parse(requestInput);
    let data: unknown;
    try {
      data = await this.parent.requestForSession({
        method: "POST",
        path: this.targetPath(targetId, "dom-read"),
        token: this.viewToken,
        body: request,
      });
    } catch (error) {
      // Protocol v1 predates focused DOM reads. Distinguish that exact legacy
      // route response from a missing target/session; neither is safe to retry.
      if (isLegacyRouteMiss(error)) {
        throw browserControllerCompatibilityError(
          "focused DOM reads",
          this.parent.controllerRunsInAgent(),
        );
      }
      throw error;
    }
    const result = BrowserDomReadResponse.parse(data);
    if (
      result.browserSessionId !== this.reference.browserSessionId ||
      result.controllerGeneration !== this.reference.controllerGeneration ||
      result.targetId !== targetId ||
      result.targetGeneration !== request.expectedTargetGeneration ||
      result.documentGeneration !== request.expectedDocumentGeneration ||
      result.frameId !== request.expectedFrameId ||
      result.kind !== request.kind
    ) {
      throw new BrowserControlProtocolError("browser DOM read belongs to another binding");
    }
    return result;
  }

  async capture(
    targetId: string,
    options: BrowserControlScreenshotOptions = {},
  ): Promise<BrowserControlFrame> {
    const query = new URLSearchParams({
      format: options.format ?? "jpeg",
      quality: String(boundedInteger(options.quality ?? 55, 1, 100, "browser screenshot quality")),
    });
    if (options.format !== undefined && options.format !== "jpeg" && options.format !== "png") {
      throw new RangeError("browser screenshot format is invalid");
    }
    if (options.fullPage !== undefined) {
      if (typeof options.fullPage !== "boolean") {
        throw new RangeError("browser screenshot fullPage is invalid");
      }
      query.set("fullPage", String(options.fullPage));
    }
    return await this.parent.requestBrowserBytesForSession({
      method: "GET",
      path: this.targetPath(targetId, `screenshot?${query}`),
      token: this.viewToken,
      expectedFrameEvidence: {
        browserSessionId: this.reference.browserSessionId,
        controllerGeneration: this.reference.controllerGeneration,
        targetId: requireOpaqueId(targetId, "browser target id"),
      },
    });
  }

  async readClipboard(): Promise<BrowserClipboardValue> {
    return BrowserClipboard.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: this.path("clipboard"),
        token: this.viewToken,
      }),
    );
  }

  /** `deadline.uploadBytes`, when the caller knows the uploaded files' sizes,
   * lets the request's deadline follow them (browserActionDeadlineMs). */
  async action(
    command: BrowserActionCommandValue,
    options: BrowserObservationNoticeRequest = {},
    deadline: BrowserActionDeadlineOptions = {},
  ): Promise<BrowserControlActionReceipt> {
    const parsed = BrowserActionCommand.parse(command);
    if (
      parsed.browserSessionId !== this.reference.browserSessionId ||
      parsed.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError("browser action targets another controller binding");
    }
    let data: unknown;
    try {
      data = await withActionDeadline(
        "browser",
        browserActionDeadlineMs(parsed.action, deadline),
        async (timeoutMs) =>
          await this.parent.requestForSession({
            method: "POST",
            // Controllers that predate resolved targets, notes, notices or
            // failure reasons ignore these parameters.
            path: withObservationNotices(
              `${this.path("actions")}?${BROWSER_ACTION_RECEIPT_TARGETS_PARAMETER}=1&${BROWSER_ACTION_RECEIPT_NOTES_PARAMETER}=${BROWSER_ACTION_RECEIPT_NOTES_VERSION}&${BROWSER_ACTION_RECEIPT_FAILURE_REASON_PARAMETER}=1`,
              options,
            ),
            token: this.controlToken,
            body: parsed,
            timeoutMs,
          }),
      );
    } catch (error) {
      // This command already passed the release's schema. The controller's
      // exact parser rejection proves a schema mismatch, not invalid tool use.
      // Do not replay the action, restart the controller, or lose live tabs.
      // The controller parses before it runs anything, so nothing ran; name the
      // newer option it did not know.
      if (
        error instanceof BrowserControlRequestError &&
        error.status === 400 &&
        error.error.code === "invalid_action" &&
        error.error.message === "browser action is invalid"
      ) {
        throw new BrowserControlRequestError(409, {
          code: "unsupported",
          message: olderBrowserControllerMessage(
            parsed.action,
            this.parent.controllerRunsInAgent(),
          ),
          retryable: false,
        });
      }
      throw error;
    }
    // The failure reason travels beside the receipt's own fields.
    let failureReason: InteractionFailureReason | null = null;
    if (isRecord(data) && "failureReason" in data) {
      const { failureReason: sent, ...receipt } = data;
      failureReason = parseInteractionFailureReason(sent);
      data = receipt;
    }
    const receipt = BrowserActionReceipt.parse(data);
    return failureReason === null ? receipt : { ...receipt, failureReason };
  }

  /** API-broker-only file authority path. Signed read URLs are materialized by
   * browserd and never become part of the public action or durable receipt. */
  async stageWorkspaceFiles(
    request: BrowserWorkspaceFileStageRequestValue,
    options: {
      onProgress?: (status: BrowserWorkspaceFileStagingStatusValue) => void;
      /** How long no bytes may move before this gives up (tests shorten it). */
      stallMs?: number;
    } = {},
  ): Promise<BrowserWorkspaceFileStageResponseValue> {
    const parsed = BrowserWorkspaceFileStageRequest.parse(request);
    // Large files copy for as long as they keep moving: ask in bounded waits
    // and give up only when nothing moved for a while (the controller fails
    // a stalled download itself well before that).
    let lastBytes = -1;
    let lastMovedAt = Date.now();
    for (;;) {
      let data: unknown;
      try {
        data = await this.parent.requestForSession({
          method: "POST",
          path: this.path(`operations/${parsed.operationId}/workspace-files/stagings`),
          token: this.controlToken,
          body: BrowserWorkspaceFileStagingRequest.parse({
            stage: parsed,
            waitMs: BROWSER_STAGING_WAIT_MS,
          }),
          timeoutMs: BROWSER_STAGING_WAIT_MS + BROWSER_UPLOAD_RESPONSE_MARGIN_MS,
        });
      } catch (error) {
        if (isLegacyRouteMiss(error)) break;
        throw error;
      }
      const status = BrowserWorkspaceFileStagingStatus.parse(data);
      if (status.operationId !== parsed.operationId) {
        throw new BrowserControlProtocolError(
          "browser controller returned another staging operation",
        );
      }
      if (status.state === "staged" && status.response) {
        if (status.response.operationId !== parsed.operationId) {
          throw new BrowserControlProtocolError(
            "browser controller returned another staging operation",
          );
        }
        return status.response;
      }
      options.onProgress?.(status);
      if (status.receivedBytes !== lastBytes) {
        lastBytes = status.receivedBytes;
        lastMovedAt = Date.now();
      } else if (Date.now() - lastMovedAt > (options.stallMs ?? BROWSER_STAGING_STALL_MS)) {
        throw new BrowserControlProtocolError(
          "workspace files stopped copying to the browser placement",
        );
      }
    }
    // A controller that predates joinable staging stages in one request.
    return BrowserWorkspaceFileStageResponse.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path(`operations/${parsed.operationId}/workspace-files`),
        token: this.controlToken,
        body: parsed,
        timeoutMs: BROWSER_STATE_TRANSFER_TIMEOUT_MS,
      }),
    );
  }

  async receipt(operationId: string): Promise<BrowserActionReceiptValue> {
    return BrowserActionReceipt.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: this.path(`operations/${requireUuid(operationId, "operation id")}`),
        token: this.viewToken,
      }),
    );
  }

  /** Controller-private passkey exchange (design §10B.4): load the
   * principal's passkeys into every authenticator and pull registration and
   * assertion events. Controllers that predate it answer 404. */
  async passkeySync(
    request: BrowserPasskeySyncRequestValue,
  ): Promise<BrowserPasskeySyncResponseValue> {
    const parsed = BrowserPasskeySyncRequest.parse(request);
    if (
      parsed.browserSessionId !== this.reference.browserSessionId ||
      parsed.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError("passkey sync targets another controller binding");
    }
    // The owner rides in the query: controllers that predate it parse the
    // body strictly and ignore unknown query parameters.
    const { owner, ...body } = parsed;
    const query = owner ? `backupFlags=1&owner=${encodeURIComponent(owner)}` : "backupFlags=1";
    return BrowserPasskeySyncResponse.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path(`passkeys/sync?${query}`),
        token: this.controlToken,
        body,
      }),
    );
  }

  /** API-broker-only provider-auth path. The interactive URL response is
   * deliberately not exposed by any model-facing SDK or Codemode facade. */
  async externalAuth(
    commandInput: BrowserExternalAuthCommandValue,
  ): Promise<BrowserExternalAuthResultValue> {
    const command = BrowserExternalAuthCommand.parse(commandInput);
    if (
      command.browserSessionId !== this.reference.browserSessionId ||
      command.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError(
        "external authentication targets another browser controller binding",
      );
    }
    return BrowserExternalAuthResult.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path("external-auth"),
        token: this.controlToken,
        body: command,
      }),
    );
  }

  async diagnostics(
    targetId: string,
    options: {
      kinds?: readonly BrowserDiagnosticKind[];
      afterSequence?: number;
      limit?: number;
    } = {},
  ): Promise<BrowserDiagnosticBatchValue> {
    const query = new URLSearchParams();
    if (options.kinds) query.set("kinds", [...new Set(options.kinds)].join(","));
    if (options.afterSequence !== undefined) {
      query.set(
        "after",
        nonnegativeSafeInteger(options.afterSequence, "diagnostic cursor").toString(),
      );
    }
    if (options.limit !== undefined) {
      const limit = positiveSafeInteger(options.limit, "diagnostic limit");
      if (limit > 1_000) throw new RangeError("diagnostic limit is too large");
      query.set("limit", limit.toString());
    }
    const suffix = query.size === 0 ? "" : `?${query.toString()}`;
    return BrowserDiagnosticBatch.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: `${this.targetPath(targetId, "diagnostics")}${suffix}`,
        token: this.viewToken,
      }),
    );
  }

  private path(suffix: string): string {
    return `/v1/browser-sessions/${this.reference.browserSessionId}/${suffix}`;
  }

  private targetPath(targetId: string, suffix?: string): string {
    const base = this.path(`targets/${encodeURIComponent(requireOpaqueId(targetId, "target id"))}`);
    return suffix ? `${base}/${suffix}` : base;
  }
}

export class ComputerControlSessionClient {
  readonly reference: PlacementComputerSessionReference;
  private readonly parent: BrowserControlClient;
  private readonly controlToken: string;
  private readonly viewToken: string;

  constructor(
    parent: BrowserControlClient,
    input: {
      reference: PlacementComputerSessionReference;
      controlToken: string;
      viewToken: string;
    },
  ) {
    this.parent = parent;
    this.reference = parseComputerReference(input.reference);
    this.controlToken = requireToken(input.controlToken, "computer control token");
    this.viewToken = requireToken(input.viewToken, "computer view token");
  }

  async listTargets(): Promise<ComputerTargetValue[]> {
    const data = await this.parent.requestForSession({
      method: "GET",
      path: this.path("targets"),
      token: this.viewToken,
    });
    if (!Array.isArray(data)) {
      throw new BrowserControlProtocolError(
        "interaction controller returned malformed computer targets",
      );
    }
    return data.map((target) => ComputerTarget.parse(target));
  }

  async observe(targetId: string): Promise<ComputerObservationValue> {
    return ComputerObservation.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: this.targetPath(targetId, "observation"),
        token: this.viewToken,
      }),
    );
  }

  async capture(
    targetId: string,
    options: {
      format?: "jpeg" | "png";
      quality?: number;
      maxWidth?: number;
      maxHeight?: number;
    } = {},
  ): Promise<ComputerControlFrame> {
    const query = new URLSearchParams();
    if (options.format !== undefined) query.set("format", options.format);
    if (options.quality !== undefined) query.set("quality", String(options.quality));
    if (options.maxWidth !== undefined) query.set("maxWidth", String(options.maxWidth));
    if (options.maxHeight !== undefined) query.set("maxHeight", String(options.maxHeight));
    const suffix = query.size > 0 ? `screenshot?${query}` : "screenshot";
    return await this.parent.requestBytesForSession({
      method: "GET",
      path: this.targetPath(targetId, suffix),
      token: this.viewToken,
      expectedFrameEvidence: {
        computerSessionId: this.reference.computerSessionId,
        controllerGeneration: this.reference.controllerGeneration,
        targetId: requireOpaqueId(targetId, "computer target id"),
      },
    });
  }

  async readClipboard(): Promise<ComputerClipboardValue> {
    return ComputerClipboard.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: this.path("clipboard"),
        token: this.viewToken,
      }),
    );
  }

  async nativeCall(command: ComputerNativeCommand): Promise<ComputerNativeReceipt> {
    const parsed = ComputerNativeCommand.parse(command);
    if (
      parsed.computerSessionId !== this.reference.computerSessionId ||
      parsed.controllerGeneration !== this.reference.controllerGeneration
    )
      throw new BrowserControlProtocolError("native call targets another controller binding");
    return ComputerNativeReceipt.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path("native-calls"),
        token: this.controlToken,
        body: parsed,
      }),
    );
  }

  async action(command: ComputerActionCommandValue): Promise<ComputerActionReceiptValue> {
    const parsed = ComputerActionCommand.parse(command);
    if (
      parsed.computerSessionId !== this.reference.computerSessionId ||
      parsed.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError("computer action targets another controller binding");
    }
    return ComputerActionReceipt.parse(
      await withActionDeadline(
        "computer",
        computerActionDeadlineMs(parsed.action),
        async (timeoutMs) =>
          await this.parent.requestForSession({
            method: "POST",
            // Controllers that predate role stand-ins, unconfirmed input or
            // value commits ignore these parameters.
            path: `${this.path("actions")}?${COMPUTER_ACTION_RECEIPT_STAND_INS_PARAMETER}=1&${COMPUTER_ACTION_RECEIPT_UNCONFIRMED_INPUT_PARAMETER}=1&${COMPUTER_ACTION_RECEIPT_VALUE_COMMIT_PARAMETER}=1`,
            token: this.controlToken,
            body: parsed,
            timeoutMs,
          }),
      ),
    );
  }

  async receipt(operationId: string): Promise<ComputerOperationReceipt> {
    return ComputerOperationReceipt.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: this.path(`operations/${requireUuid(operationId, "operation id")}`),
        token: this.viewToken,
      }),
    );
  }

  async heartbeat(): Promise<void> {
    const data = await this.parent.requestForSession({
      method: "POST",
      path: this.path("heartbeat"),
      token: this.controlToken,
      body: {},
    });
    if (!isRecord(data) || data.alive !== true) {
      throw new BrowserControlProtocolError(
        "interaction controller returned malformed computer heartbeat",
      );
    }
  }

  private path(suffix: string): string {
    return `/v1/computer-sessions/${this.reference.computerSessionId}/${suffix}`;
  }

  private targetPath(targetId: string, suffix?: string): string {
    const base = this.path(
      `targets/${encodeURIComponent(requireOpaqueId(targetId, "computer target id"))}`,
    );
    return suffix ? `${base}/${suffix}` : base;
  }
}

function curlConfig(input: {
  method: string;
  url: string;
  token: string;
  responsePath: string;
  responseHeadersPath?: string;
  requestPath?: string;
  timeoutMs: number;
}): string {
  const seconds = Math.max(1, Math.ceil(input.timeoutMs / 1_000));
  return [
    "silent",
    "show-error",
    `noproxy = ${curlConfigQuote("*")}`,
    `connect-timeout = ${Math.min(seconds, 15)}`,
    `max-time = ${seconds}`,
    `request = ${curlConfigQuote(input.method)}`,
    `url = ${curlConfigQuote(input.url)}`,
    `header = ${curlConfigQuote(`Authorization: Bearer ${input.token}`)}`,
    ...(input.requestPath
      ? [
          `header = ${curlConfigQuote("Content-Type: application/json")}`,
          `data-binary = ${curlConfigQuote(`@${input.requestPath}`)}`,
        ]
      : []),
    `output = ${curlConfigQuote(input.responsePath)}`,
    ...(input.responseHeadersPath
      ? [`dump-header = ${curlConfigQuote(input.responseHeadersPath)}`]
      : []),
    `write-out = ${curlConfigQuote("%{http_code}")}`,
    "",
  ].join("\n");
}

function joinControllerPath(endpointPath: string | undefined, requestPath: string): string {
  try {
    return joinExposedPortPath(endpointPath, requestPath);
  } catch (error) {
    if (error instanceof StreamPortUnavailableError) {
      throw new BrowserControlProtocolError(error.message);
    }
    throw error;
  }
}

function exposedPortHeaders(endpoint: ExposedPortEndpoint): Record<string, string> {
  const raw = endpoint.headers;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key !== "string" || typeof value !== "string") continue;
    if (key.toLowerCase() === "authorization") continue;
    headers[key] = value;
  }
  return headers;
}

async function requestExposedController(
  endpoint: ExposedPortEndpoint,
  input: {
    method: "GET" | "POST" | "PUT" | "DELETE";
    path: string;
    token: string;
    body?: unknown;
    timeoutMs?: number;
  },
  defaultTimeoutMs: number,
): Promise<unknown> {
  const token = requireToken(input.token, "browser controller token");
  const timeoutMs = boundedTimeout(input.timeoutMs ?? defaultTimeoutMs);
  const streamUrl = exposedControllerUrl(endpoint, input.path);
  streamUrl.protocol = streamUrl.protocol === "wss:" ? "https:" : "http:";
  const body = input.body === undefined ? undefined : JSON.stringify(input.body);
  if (body !== undefined && Buffer.byteLength(body) > BROWSER_CONTROL_MAX_JSON_BYTES) {
    throw new RangeError("browser controller request body is too large");
  }
  const response = await controllerTransport(
    async () =>
      await fetch(streamUrl, {
        method: input.method,
        headers: {
          ...exposedPortHeaders(endpoint),
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body }),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        // The signal is this request's whole deadline. The runtime's default
        // five-minute socket idle timer would otherwise end a longer action
        // batch, whose controller sends nothing until the batch finishes.
        timeout: false,
      }),
  );
  const responseText = await controllerTransport(async () => await response.text());
  if (Buffer.byteLength(responseText) > BROWSER_CONTROL_MAX_JSON_BYTES) {
    throw new BrowserControlProtocolError("browser controller response is too large");
  }
  rejectProviderGatewayResponse(responseText, response.status);
  if (
    (response.status === 401 || response.status === 403) &&
    !looksLikeBrowserControlEnvelope(responseText)
  ) {
    throw new BrowserControlTransportError(`browser controller returned HTTP ${response.status}`);
  }
  return parseEnvelope(responseText, response.status);
}

async function requestExposedControllerBytes(
  endpoint: ExposedPortEndpoint,
  input: FrameRequest,
  defaultTimeoutMs: number,
): Promise<ComputerControlFrame | BrowserControlFrame> {
  const token = requireToken(input.token, "browser controller token");
  const timeoutMs = boundedTimeout(input.timeoutMs ?? defaultTimeoutMs);
  const streamUrl = exposedControllerUrl(endpoint, input.path);
  streamUrl.protocol = streamUrl.protocol === "wss:" ? "https:" : "http:";
  const response = await controllerTransport(
    async () =>
      await fetch(streamUrl, {
        method: input.method,
        headers: {
          ...exposedPortHeaders(endpoint),
          authorization: `Bearer ${token}`,
          accept: "image/jpeg, image/png",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      }),
  );
  if (!response.ok) {
    const responseText = await controllerTransport(async () => await response.text());
    if (Buffer.byteLength(responseText) > BROWSER_CONTROL_MAX_JSON_BYTES) {
      throw new BrowserControlProtocolError("browser controller response is too large");
    }
    rejectProviderGatewayResponse(responseText, response.status);
    parseEnvelope(responseText, response.status);
    throw new BrowserControlProtocolError("browser controller image response is invalid");
  }
  const declaredLength = Number(response.headers.get("content-length"));
  const maxBytes = input.surface === "browser" ? 24 * 1024 * 1024 : COMPUTER_SCREENSHOT_MAX_BYTES;
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel("frame exceeds its byte bound").catch(() => undefined);
    throw new RangeError("frame exceeds its byte bound");
  }
  const data = await controllerTransport(
    async () => await readBoundedFrameResponse(response, maxBytes),
  );
  return controllerImageFrame(data, response.headers, input);
}

async function controllerTransport<T>(readOrDispatch: () => Promise<T>): Promise<T> {
  try {
    return await readOrDispatch();
  } catch (error) {
    if (
      error instanceof BrowserControlProtocolError ||
      error instanceof BrowserControlTransportError ||
      error instanceof RangeError
    ) {
      throw error;
    }
    // Fetch or response-body failure cannot prove the controller did not
    // execute a mutation. Keep it typed so endpoint discovery's in-box fallback
    // cannot replay an already-dispatched request.
    throw new BrowserControlTransportError("browser controller host-fetch failed", {
      cause: error,
    });
  }
}

async function readBoundedFrameResponse(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) throw new BrowserControlProtocolError("browser controller image is empty");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel("frame exceeds its byte bound").catch(() => undefined);
        throw new RangeError("frame exceeds its byte bound");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

function controllerImageFrame(
  data: Uint8Array,
  headers: { get(name: string): string | null | undefined },
  input: FrameRequest,
): ComputerControlFrame | BrowserControlFrame {
  return input.surface === "browser"
    ? browserControlFrame(data, headers, input.expectedFrameEvidence)
    : computerControlFrame(data, headers, input.expectedFrameEvidence);
}

function browserControlFrame(
  data: Uint8Array,
  headers: { get(name: string): string | null | undefined },
  expected: ExpectedBrowserFrameEvidence,
): BrowserControlFrame {
  if (data.byteLength < 1 || data.byteLength > 24 * 1024 * 1024) {
    throw new RangeError("browser frame exceeds its byte bound");
  }
  const get = (name: string): string | null => headers.get(name.toLowerCase()) ?? null;
  const mediaType = get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "image/jpeg" && mediaType !== "image/png") {
    throw new BrowserControlProtocolError("browser frame media type is invalid");
  }
  const metadataHeader = get("x-opengeni-browser-frame");
  if (
    !metadataHeader ||
    metadataHeader.length > 64 * 1024 ||
    !/^[A-Za-z0-9_-]+$/u.test(metadataHeader)
  ) {
    throw new BrowserControlProtocolError("browser frame metadata is invalid");
  }
  let metadata: BrowserFrameMetadata;
  try {
    metadata = parseBrowserFrameMetadata(
      JSON.parse(Buffer.from(metadataHeader, "base64url").toString("utf8")),
    );
  } catch {
    throw new BrowserControlProtocolError("browser frame metadata is invalid");
  }
  if (
    metadata.browserSessionId !== expected.browserSessionId ||
    metadata.controllerGeneration !== expected.controllerGeneration ||
    metadata.targetId !== expected.targetId ||
    metadata.mediaType !== mediaType
  ) {
    throw new BrowserControlProtocolError("browser frame evidence does not match its request");
  }
  return {
    data,
    mediaType,
    metadataHeader,
    metadata,
    ...(get("x-opengeni-browser-frame-note") === "inexact-scrollbars"
      ? { inexactScrollbars: true as const }
      : {}),
    ...hiddenScrolledHeightHeader(get("x-opengeni-browser-frame-hidden-scrolled-height")),
  };
}

/** Ignores an absent or malformed value: the note only adds detail. */
function hiddenScrolledHeightHeader(value: string | null | undefined): {
  hiddenScrolledHeight?: number;
} {
  if (!value || !/^[1-9][0-9]{0,8}$/.test(value)) return {};
  return { hiddenScrolledHeight: Number(value) };
}

function computerControlFrame(
  data: Uint8Array,
  headers: { get(name: string): string | null | undefined },
  expected: ExpectedComputerFrameEvidence,
): ComputerControlFrame {
  if (data.byteLength < 1 || data.byteLength > COMPUTER_SCREENSHOT_MAX_BYTES) {
    throw new RangeError("computer frame exceeds its byte bound");
  }
  const get = (name: string): string | null => headers.get(name.toLowerCase()) ?? null;
  const mediaType = get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "image/jpeg" && mediaType !== "image/png") {
    throw new BrowserControlProtocolError("computer frame media type is invalid");
  }
  const metadataHeader = get("x-opengeni-computer-frame");
  if (
    !metadataHeader ||
    metadataHeader.length > 32 * 1024 ||
    !/^[A-Za-z0-9_-]+$/u.test(metadataHeader)
  ) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  return validateComputerControlFrameEvidence({ data, mediaType, metadataHeader }, expected);
}

export function validateComputerControlFrameEvidence(
  frame: Pick<ComputerControlFrame, "data" | "mediaType" | "metadataHeader">,
  expected: ExpectedComputerFrameEvidence,
): ComputerControlFrame {
  const metadata = decodeComputerControlFrameMetadataHeader(frame.metadataHeader);
  if (metadata.computerSessionId !== expected.computerSessionId) {
    throw new ComputerFrameEvidenceMismatchError("frame_session_mismatch");
  }
  if (metadata.targetId !== expected.targetId) {
    throw new ComputerFrameEvidenceMismatchError("frame_target_mismatch");
  }
  if (metadata.controllerGeneration !== expected.controllerGeneration) {
    throw new ComputerFrameEvidenceMismatchError("frame_controller_mismatch");
  }
  if (metadata.mediaType !== frame.mediaType) {
    throw new ComputerFrameEvidenceMismatchError("frame_media_mismatch");
  }
  const digest = createHash("sha256").update(frame.data).digest("hex");
  if (metadata.sha256 !== digest) {
    throw new ComputerFrameEvidenceMismatchError("frame_digest_mismatch");
  }
  return { ...frame, metadata };
}

export function decodeComputerControlFrameMetadataHeader(
  value: string,
): ComputerControlFrameMetadata {
  if (!value || value.length > 32 * 1024 || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  if (!isRecord(decoded)) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  const allowed = new Set([
    "frameId",
    "computerSessionId",
    "controllerGeneration",
    "targetId",
    "targetGeneration",
    "sequence",
    "mediaType",
    "width",
    "height",
    "capturedAt",
    "sha256",
  ]);
  if (Object.keys(decoded).some((key) => !allowed.has(key))) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  for (const key of [
    "frameId",
    "computerSessionId",
    "controllerGeneration",
    "targetId",
    "targetGeneration",
    "mediaType",
    "capturedAt",
  ] as const) {
    const item = decoded[key];
    const maxBytes = key === "targetId" ? 512 : key === "capturedAt" ? 128 : 256;
    if (typeof item !== "string" || item.length < 1 || Buffer.byteLength(item) > maxBytes) {
      throw new BrowserControlProtocolError("computer frame metadata is invalid");
    }
  }
  if (typeof decoded.sha256 !== "string" || !SHA256_PATTERN.test(decoded.sha256)) {
    throw new ComputerFrameEvidenceMismatchError("frame_digest_mismatch");
  }
  if (
    !Number.isSafeInteger(decoded.sequence) ||
    Number(decoded.sequence) < 0 ||
    !boundedComputerFrameDimension(decoded.width, decoded.height)
  ) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  if (decoded.mediaType !== "image/jpeg" && decoded.mediaType !== "image/png") {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  if (!isUuidString(decoded.computerSessionId)) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  const controllerGeneration = decoded.controllerGeneration;
  if (
    typeof controllerGeneration !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(controllerGeneration)
  ) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  const capturedAt = decoded.capturedAt;
  if (typeof capturedAt !== "string" || !Number.isFinite(new Date(capturedAt).valueOf())) {
    throw new BrowserControlProtocolError("computer frame metadata is invalid");
  }
  return decoded as ComputerControlFrameMetadata;
}

function boundedComputerFrameDimension(width: unknown, height: unknown): boolean {
  return (
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    Number(width) > 0 &&
    Number(height) > 0 &&
    Number(width) <= 32_768 &&
    Number(height) <= 32_768 &&
    Number(width) * Number(height) <= 100_000_000
  );
}

function isUuidString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  );
}

function exposedControllerUrl(endpoint: ExposedPortEndpoint, requestPath: string): URL {
  const separator = requestPath.indexOf("?");
  const path = separator === -1 ? requestPath : requestPath.slice(0, separator);
  const requestQuery = separator === -1 ? "" : requestPath.slice(separator + 1);
  const url = new URL(
    buildStreamUrl({ ...endpoint, path: joinControllerPath(endpoint.path, path) }),
  );
  for (const [name, value] of new URLSearchParams(requestQuery)) {
    url.searchParams.append(name, value);
  }
  return url;
}

function parseCurlResponseHeaders(value: string): Map<string, string> {
  const headers = new Map<string, string>();
  for (const line of value.split(/\r?\n/u)) {
    if (/^HTTP\//u.test(line)) {
      headers.clear();
      continue;
    }
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const name = line.slice(0, separator).trim().toLowerCase();
    const headerValue = line.slice(separator + 1).trim();
    if (name && headerValue) headers.set(name, headerValue);
  }
  return headers;
}

function looksLikeBrowserControlEnvelope(body: string): boolean {
  try {
    const value: unknown = JSON.parse(body);
    return isRecord(value) && value.protocolVersion === BROWSER_CONTROL_PROTOCOL_VERSION;
  } catch {
    return false;
  }
}

function rejectProviderGatewayResponse(body: string, status: number): void {
  // A tunnel's transient upstream failure is not a browserd protocol response.
  // Preserve browserd envelopes, including their semantic retry policy. This
  // transport classification cannot prove that a mutation was not dispatched.
  if ([502, 503, 504].includes(status) && !looksLikeBrowserControlEnvelope(body)) {
    throw new BrowserControlTransportError(`browser controller returned HTTP ${status}`);
  }
}

function parseEnvelope(body: string, status: number): unknown {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new BrowserControlProtocolError("browser controller response is invalid JSON");
  }
  if (!isRecord(value) || value.protocolVersion !== BROWSER_CONTROL_PROTOCOL_VERSION) {
    throw new BrowserControlProtocolError("browser controller protocol version is invalid");
  }
  if (value.ok === true && status >= 200 && status < 300 && "data" in value) return value.data;
  if (value.ok === false && status >= 400 && status <= 599) {
    const parsed = InteractionError.safeParse(value.error);
    if (parsed.success) {
      throw new BrowserControlRequestError(
        status,
        parsed.data,
        // A driver failure, or a read that kept failing for an unclassified
        // reason, carries the driver's error class and frame for logs.
        parsed.data.code === "driver_failed" || parsed.data.code === "resource_unavailable"
          ? parseInteractionDriverDiagnostic(value.diagnostic)
          : null,
        parseInteractionFailureReason(value.failureReason),
      );
    }
  }
  throw new BrowserControlProtocolError("browser controller response envelope is invalid");
}

function localControllerUrl(port: number, path: string): string {
  if (!path.startsWith("/") || path.includes("\0") || path.includes("#")) {
    throw new BrowserControlProtocolError("browser controller request path is invalid");
  }
  return `http://127.0.0.1:${port}${path}`;
}

function parseReference(value: unknown): PlacementBrowserSessionReference {
  if (!isRecord(value)) throw new BrowserControlProtocolError("browser session binding is invalid");
  return {
    browserSessionId: requireUuid(value.browserSessionId, "browser session id"),
    controllerGeneration: requireGeneration(value.controllerGeneration),
  };
}

/** A create's tab inventory is a convenience: an older controller omits it,
 * and an inventory that does not validate, or that belongs to another
 * binding, is dropped rather than failing a browser that did launch. */
function creationTargets(
  value: unknown,
  reference: PlacementBrowserSessionReference,
): { targets?: BrowserTargetValue[] } {
  if (!Array.isArray(value) || value.length > 10_000) return {};
  const targets: BrowserTargetValue[] = [];
  for (const entry of value) {
    const parsed = BrowserTarget.safeParse(entry);
    if (
      !parsed.success ||
      parsed.data.browserSessionId !== reference.browserSessionId ||
      parsed.data.controllerGeneration !== reference.controllerGeneration
    )
      return {};
    targets.push(parsed.data);
  }
  return { targets };
}

/** A launch notice is advisory text; an older controller omits it and a
 * malformed one is dropped rather than failing a browser that did launch. */
function creationNotice(value: unknown): { notice?: string } {
  if (typeof value !== "string") return {};
  const notice = value.replace(/\s+/gu, " ").trim();
  return notice.length > 0 && notice.length <= 1_024 ? { notice } : {};
}

/** The launched display is a report, not authority: anything but a known
 * value is dropped, as from an older controller that sends none. */
function creationDisplay(value: unknown): { display?: "window" | "offscreen" } {
  return value === "window" || value === "offscreen" ? { display: value } : {};
}

function parseComputerReference(value: unknown): PlacementComputerSessionReference {
  if (!isRecord(value)) {
    throw new BrowserControlProtocolError("computer session binding is invalid");
  }
  return {
    computerSessionId: requireUuid(value.computerSessionId, "computer session id"),
    controllerGeneration: requireGeneration(value.controllerGeneration),
  };
}

function placementBrowserTransport(input: PlacementBrowserTransport): PlacementBrowserTransport {
  if (input.kind === "managed") {
    if (
      input.engine !== undefined &&
      input.engine !== "chromium" &&
      input.engine !== "lightpanda"
    ) {
      throw new BrowserControlProtocolError("managed browser engine is invalid");
    }
    if (input.ephemeralPartition !== undefined && !SHA256_PATTERN.test(input.ephemeralPartition))
      throw new Error("ephemeral browser partition is invalid");
    return {
      kind: "managed",
      engine: input.engine ?? "chromium",
      ...(input.ephemeralPartition ? { ephemeralPartition: input.ephemeralPartition } : {}),
    };
  }
  if (input.kind === "external_provider") {
    if (input.providerId !== "browserbase" && input.providerId !== "kernel") {
      throw new BrowserControlProtocolError("external browser provider is unsupported");
    }
    const endpoint = input.authority.endpoint
      ? boundedHttpUrl(input.authority.endpoint, "external browser provider endpoint")
      : undefined;
    return {
      kind: "external_provider",
      providerId: input.providerId,
      placementId: requireOpaqueId(input.placementId, "external browser placement id"),
      authority: {
        apiKey: requireBoundedText(
          input.authority.apiKey,
          1,
          8_192,
          "external browser provider credential",
        ),
        ...(endpoint ? { endpoint } : {}),
      },
      ...(input.timeoutSeconds === undefined
        ? {}
        : {
            timeoutSeconds: boundedExternalBrowserTimeout(input.timeoutSeconds),
          }),
      ...(input.stealth === undefined ? {} : { stealth: input.stealth }),
    };
  }
  return {
    kind: "attached_chrome",
    deviceId: requireUuid(input.deviceId, "attached browser id"),
    connectionGeneration: requireBridgeGeneration(input.connectionGeneration),
    browserName: requireBoundedText(input.browserName, 1, 100, "attached browser name"),
    browserVersion: requireBoundedText(input.browserVersion, 1, 256, "attached browser version"),
  };
}

function boundedExternalBrowserTimeout(value: number): number {
  const timeout = positiveSafeInteger(value, "external browser timeout");
  if (timeout > 86_400) {
    throw new BrowserControlProtocolError("external browser timeout is invalid");
  }
  return timeout;
}

function boundedHttpUrl(value: string, label: string): string {
  if (Buffer.byteLength(value) > 16_384) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return parsed.toString().replace(/\/$/u, "");
}

function placementBrowserNetworkRoute(
  input: PlacementBrowserNetworkRoute,
): PlacementBrowserNetworkRoute {
  const kind = input.kind;
  if (kind !== "direct" && kind !== "proxy" && kind !== "managed" && kind !== "tunnel") {
    throw new BrowserControlProtocolError("browser network route kind is invalid");
  }
  if (!/^[A-Za-z0-9._~-]{16,256}$/u.test(input.authorityDigest)) {
    throw new BrowserControlProtocolError("browser network route authority is invalid");
  }
  const proxyUrl = input.proxyUrl === undefined ? undefined : boundedProxyUrl(input.proxyUrl);
  if (kind !== "proxy" && proxyUrl !== undefined) {
    throw new BrowserControlProtocolError("non-proxy browser route contains proxy authority");
  }
  const providerRoute =
    input.providerRoute === undefined ? undefined : placementProviderRoute(input.providerRoute);
  if (kind !== "managed" && providerRoute !== undefined) {
    throw new BrowserControlProtocolError(
      "non-managed browser route contains provider route material",
    );
  }
  if (kind === "managed" && providerRoute === undefined) {
    throw new BrowserControlProtocolError("managed browser route omits provider route material");
  }
  return {
    routeId: requireUuid(input.routeId, "network route id"),
    routeVersion: positiveSafeInteger(input.routeVersion, "network route version"),
    authorityDigest: input.authorityDigest,
    kind,
    consistency: NetworkRouteConsistency.parse(input.consistency),
    ...(proxyUrl === undefined ? {} : { proxyUrl }),
    ...(providerRoute === undefined ? {} : { providerRoute }),
  };
}

function placementProviderRoute(
  input: NonNullable<PlacementBrowserNetworkRoute["providerRoute"]>,
): NonNullable<PlacementBrowserNetworkRoute["providerRoute"]> {
  if (input.providerId !== "browserbase" && input.providerId !== "kernel") {
    throw new BrowserControlProtocolError("managed browser route provider is unsupported");
  }
  if (
    input.egressClass !== "datacenter" &&
    input.egressClass !== "residential" &&
    input.egressClass !== "isp"
  ) {
    throw new BrowserControlProtocolError("managed browser route egress class is invalid");
  }
  return {
    providerId: input.providerId,
    routeId: requireOpaqueId(input.routeId, "managed browser provider route id"),
    egressClass: input.egressClass,
    region:
      input.region === null
        ? null
        : requireBoundedText(input.region, 1, 128, "managed browser route region"),
  };
}

function boundedProxyUrl(value: string): string {
  if (Buffer.byteLength(value) > 16_384) {
    throw new BrowserControlProtocolError("browser proxy authority is too large");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BrowserControlProtocolError("browser proxy authority is invalid");
  }
  if (
    !["http:", "https:", "socks5:"].includes(url.protocol) ||
    !url.hostname ||
    (!url.port && url.protocol !== "http:" && url.protocol !== "https:") ||
    (url.pathname !== "" && url.pathname !== "/") ||
    url.search ||
    url.hash
  ) {
    throw new BrowserControlProtocolError("browser proxy authority is invalid");
  }
  return url.toString();
}

function workingCopyAuthorityBody(
  reference: PlacementBrowserSessionReference,
  input: PlacementBrowserWorkingCopyAuthority,
) {
  return {
    controllerGeneration: reference.controllerGeneration,
    tokenGeneration: positiveSafeInteger(input.tokenGeneration, "token generation"),
    controlToken: requireToken(input.controlToken, "control token"),
    viewToken: requireToken(input.viewToken, "view token"),
  };
}

/**
 * An adoption record. `generation: "current"` (a new adoption) requires the
 * record to belong to the requesting controller generation. `"recorded"`
 * (status, revert, inspection) keeps the generation the adoption was recorded
 * under: recovering an unfinished adoption after a controller restart means
 * reading and reverting a record made by an earlier generation, under the
 * browser's legitimate current control. The browser and operation always
 * have to match exactly.
 */
function parseWorkingCopyAdoption(
  value: unknown,
  reference: PlacementBrowserSessionReference,
  generation: "current" | "recorded",
): PlacementBrowserWorkingCopyAdoption {
  if (
    !isRecord(value) ||
    value.browserSessionId !== reference.browserSessionId ||
    (generation === "current" && value.controllerGeneration !== reference.controllerGeneration) ||
    !BROWSER_WORKING_COPY_ADOPTION_PHASES.includes(
      value.phase as PlacementBrowserWorkingCopyAdoptionPhase,
    ) ||
    !(value.failureCode === null || typeof value.failureCode === "string") ||
    !Array.isArray(value.retainedDirectories) ||
    value.retainedDirectories.length > 64 ||
    !value.retainedDirectories.every(
      (name) => typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(name),
    )
  ) {
    throw new BrowserControlProtocolError("browser controller returned a malformed adoption");
  }
  return {
    browserSessionId: reference.browserSessionId,
    controllerGeneration:
      generation === "current"
        ? reference.controllerGeneration
        : requireGeneration(value.controllerGeneration),
    operationId: requireUuid(value.operationId, "working copy adoption id"),
    manifestDigest: sha256(value.manifestDigest, "working copy manifest digest"),
    phase: value.phase as PlacementBrowserWorkingCopyAdoptionPhase,
    failureCode:
      value.failureCode === null ? null : requireOpaqueId(value.failureCode, "failure code"),
    retainedDirectories: value.retainedDirectories as string[],
    createdAt: timestamp(value.createdAt, "adoption created at"),
    updatedAt: timestamp(value.updatedAt, "adoption updated at"),
  };
}

function parseWorkingCopyInspection(
  value: unknown,
  reference: PlacementBrowserSessionReference,
): PlacementBrowserWorkingCopyInspection {
  if (
    !isRecord(value) ||
    value.browserSessionId !== reference.browserSessionId ||
    value.controllerGeneration !== reference.controllerGeneration ||
    typeof value.platformSupported !== "boolean" ||
    typeof value.profileIdentityMatches !== "boolean" ||
    !(value.profileInUse === null || typeof value.profileInUse === "boolean") ||
    !(
      value.refusal === null ||
      BROWSER_WORKING_COPY_REFUSALS.includes(value.refusal as PlacementBrowserWorkingCopyRefusal)
    )
  ) {
    throw new BrowserControlProtocolError("browser controller returned a malformed inspection");
  }
  let manifest: PlacementBrowserWorkingCopyInspection["manifest"] = null;
  if (value.manifest !== null) {
    if (!isRecord(value.manifest)) {
      throw new BrowserControlProtocolError("browser controller returned a malformed manifest");
    }
    manifest = {
      digest: sha256(value.manifest.digest, "working copy manifest digest"),
      entries: nonnegativeSafeInteger(value.manifest.entries, "working copy entries"),
      bytes: nonnegativeSafeInteger(value.manifest.bytes, "working copy bytes"),
      excluded: excludedWorkingCopyEntries(value.manifest.excluded),
    };
  }
  let receipt: PlacementBrowserWorkingCopyInspection["receipt"] = null;
  if (value.receipt !== null) {
    const raw = value.receipt;
    if (
      !isRecord(raw) ||
      !["launch", "suspend", "retire", "adopt"].includes(raw.intent as string) ||
      typeof raw.state !== "string" ||
      typeof raw.directoryLaunchAllowed !== "boolean" ||
      typeof raw.authorityMatches !== "boolean" ||
      !(raw.restoreAuthorityDigest === null || typeof raw.restoreAuthorityDigest === "string") ||
      !(raw.adoption === null || isRecord(raw.adoption))
    ) {
      throw new BrowserControlProtocolError("browser controller returned a malformed receipt");
    }
    receipt = {
      operationId: requireUuid(raw.operationId, "working runtime receipt id"),
      intent: raw.intent as "launch" | "suspend" | "retire" | "adopt",
      state: requireOpaqueId(raw.state, "working runtime receipt state"),
      directoryLaunchAllowed: raw.directoryLaunchAllowed,
      authorityMatches: raw.authorityMatches,
      launchedFromCheckpoint: raw.restoreAuthorityDigest !== null,
      adoption: isRecord(raw.adoption)
        ? {
            operationId: requireUuid(raw.adoption.operationId, "working copy adoption id"),
            manifestDigest: sha256(raw.adoption.manifestDigest, "working copy manifest digest"),
          }
        : null,
    };
  }
  return {
    browserSessionId: reference.browserSessionId,
    controllerGeneration: reference.controllerGeneration,
    platformSupported: value.platformSupported,
    refusal: value.refusal as PlacementBrowserWorkingCopyRefusal | null,
    manifest,
    profileIdentityMatches: value.profileIdentityMatches,
    profileInUse: value.profileInUse,
    receipt,
    activeAdoption:
      value.activeAdoption === null || value.activeAdoption === undefined
        ? null
        : parseWorkingCopyAdoption(value.activeAdoption, reference, "recorded"),
  };
}

function parseStateCaptureReceipt(value: unknown): PlacementBrowserStateCaptureReceipt {
  if (!isRecord(value) || !isRecord(value.manifest)) {
    throw new BrowserControlProtocolError(
      "browser controller returned malformed state-capture data",
    );
  }
  const manifest = value.manifest;
  if (!Array.isArray(manifest.tabs)) {
    throw new BrowserControlProtocolError(
      "browser controller returned malformed state-capture manifest",
    );
  }
  const browserSessionId = requireUuid(value.browserSessionId, "browser session id");
  const controllerGeneration = requireGeneration(value.controllerGeneration);
  const manifestSessionId = requireUuid(
    manifest.browserSessionId,
    "browser state manifest session id",
  );
  const manifestControllerGeneration = requireGeneration(manifest.controllerGeneration);
  if (
    manifestSessionId !== browserSessionId ||
    manifestControllerGeneration !== controllerGeneration
  ) {
    throw new BrowserControlProtocolError(
      "browser controller returned inconsistent state-capture metadata",
    );
  }
  if (
    value.format !== BROWSER_PROFILE_ARTIFACT_FORMAT ||
    manifest.schemaVersion !== 1 ||
    (manifest.engine !== "chromium" && manifest.engine !== "chrome") ||
    (manifest.platform !== "linux" &&
      manifest.platform !== "macos" &&
      manifest.platform !== "windows") ||
    (manifest.architecture !== "x64" && manifest.architecture !== "arm64")
  ) {
    throw new BrowserControlProtocolError(
      "browser controller returned unsupported state-capture metadata",
    );
  }
  if (
    manifest.profileCrypto !== "chromium_basic" &&
    manifest.profileCrypto !== "chromium_mock_keychain" &&
    manifest.profileCrypto !== "platform_bound"
  ) {
    throw new BrowserControlProtocolError(
      "browser controller returned unsupported profile crypto policy",
    );
  }
  const tabs = manifest.tabs.map((tab) => {
    if (!isRecord(tab) || typeof tab.selected !== "boolean") {
      throw new BrowserControlProtocolError(
        "browser controller returned malformed state-capture tab",
      );
    }
    return { url: boundedUrl(tab.url), selected: tab.selected };
  });
  if (tabs.length > 1_000 || tabs.filter((tab) => tab.selected).length > 1) {
    throw new BrowserControlProtocolError("browser controller returned invalid state-capture tabs");
  }
  return {
    operationId: requireUuid(value.operationId, "browser state operation id"),
    browserSessionId,
    controllerGeneration,
    objectKey: browserStateObjectKey(value.objectKey),
    format: BROWSER_PROFILE_ARTIFACT_FORMAT,
    artifactDigest: sha256(value.artifactDigest, "browser state artifact digest"),
    contentDigest: sha256(value.contentDigest, "browser state content digest"),
    sizeBytes: positiveSafeInteger(value.sizeBytes, "browser state artifact size"),
    fileCount: nonnegativeSafeInteger(value.fileCount, "browser state file count"),
    profileBytes: nonnegativeSafeInteger(value.profileBytes, "browser state profile size"),
    manifest: {
      schemaVersion: 1,
      browserSessionId: manifestSessionId,
      controllerGeneration: manifestControllerGeneration,
      capturedAt: timestamp(manifest.capturedAt, "browser state capture time"),
      engine: manifest.engine,
      engineVersion:
        manifest.engineVersion === null
          ? null
          : requireOpaqueId(manifest.engineVersion, "browser engine version"),
      driverId: requireOpaqueId(manifest.driverId, "browser driver id"),
      driverSchemaVersion: positiveSafeInteger(
        manifest.driverSchemaVersion,
        "browser driver schema version",
      ),
      profileCrypto: manifest.profileCrypto,
      platform: manifest.platform,
      architecture: manifest.architecture,
      tabs,
    },
  };
}

function browserStateObjectKey(value: unknown): string {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value) > 2_048 ||
    !/^workspaces\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/browser-state\/[A-Za-z0-9._=-]+(?:\/[A-Za-z0-9._=-]+)*$/iu.test(
      value,
    )
  ) {
    throw new RangeError("browser state object key is invalid");
  }
  return value;
}

function browserStateUploadGrant(value: unknown): BrowserStateUploadGrant {
  if (!isRecord(value) || !isRecord(value.requiredHeaders)) {
    throw new RangeError("browser state upload grant is invalid");
  }
  const url = boundedUrl(value.url);
  const parsed = new URL(url);
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new RangeError("browser state upload URL is invalid");
  }
  const headers: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value.requiredHeaders)) {
    if (
      (name !== "content-type" && name !== "x-ms-blob-type") ||
      typeof headerValue !== "string" ||
      /[\r\n]/u.test(headerValue)
    ) {
      throw new RangeError("browser state upload header is invalid");
    }
    headers[name] = headerValue;
  }
  if (Object.keys(headers).length < 1 || Object.keys(headers).length > 2) {
    throw new RangeError("browser state upload header count is invalid");
  }
  if (headers["content-type"] !== BROWSER_STATE_ARTIFACT_CONTENT_TYPE) {
    throw new RangeError("browser state upload content type is invalid");
  }
  return {
    url: parsed.toString(),
    requiredHeaders: headers,
    expiresAt: timestamp(value.expiresAt, "browser state upload expiry"),
  };
}

function browserStateDownloadGrant(value: unknown): BrowserStateDownloadGrant {
  if (!isRecord(value)) {
    throw new RangeError("browser state download grant is invalid");
  }
  const url = boundedUrl(value.url);
  const parsed = new URL(url);
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new RangeError("browser state download URL is invalid");
  }
  return {
    url: parsed.toString(),
    expiresAt: timestamp(value.expiresAt, "browser state download expiry"),
  };
}

function browserStateRestoreRequest(input: RestorePlacementBrowserStateInput): {
  wire: Record<string, unknown>;
  dataKey: Buffer;
  aad: Buffer;
} {
  if (input.format !== BROWSER_PROFILE_ARTIFACT_FORMAT) {
    throw new RangeError("browser state restore format is unsupported");
  }
  const dataKey = Buffer.from(exactBytes(input.dataKey, 32, "browser state data key"));
  const aad = Buffer.from(boundedBytes(input.aad, 1, 16 * 1024, "browser state associated data"));
  try {
    return {
      wire: {
        objectKey: browserStateObjectKey(input.objectKey),
        format: BROWSER_PROFILE_ARTIFACT_FORMAT,
        artifactDigest: sha256(input.artifactDigest, "browser state artifact digest"),
        contentDigest: sha256(input.contentDigest, "browser state content digest"),
        manifestDigest: sha256(input.manifestDigest, "browser state manifest digest"),
        sizeBytes: positiveSafeInteger(input.sizeBytes, "browser state artifact size"),
        dataKeyBase64: dataKey.toString("base64"),
        aadBase64: aad.toString("base64"),
        materialization: BrowserRevisionMaterialization.parse(input.materialization),
        download: browserStateDownloadGrant(input.download),
      },
      dataKey,
      aad,
    };
  } catch (error) {
    dataKey.fill(0);
    aad.fill(0);
    throw error;
  }
}

function exactBytes(value: Uint8Array, length: number, label: string): Uint8Array {
  return boundedBytes(value, length, length, label);
}

function boundedBytes(
  value: Uint8Array,
  minimum: number,
  maximum: number,
  label: string,
): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength < minimum || value.byteLength > maximum) {
    throw new RangeError(`${label} is invalid`);
  }
  return value;
}

function sha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return value;
}

function requirePlacementProvisioningSurface(session: BrowserControlPlacementSession): void {
  const hasPrivateWrite =
    typeof session.writePlacementPrivate === "function" ||
    typeof session.writeFile === "function" ||
    ((typeof session.exec === "function" || typeof session.execCommand === "function") &&
      typeof session.writeStdin === "function");
  if (
    (typeof session.exec !== "function" && typeof session.execCommand !== "function") ||
    !hasPrivateWrite
  ) {
    throw new BrowserControlUnsupportedError(
      "browser placement requires exec and a private file transport",
    );
  }
}

function requirePlacementRequestSurface(session: BrowserControlPlacementSession): void {
  const hasExec = typeof session.exec === "function" || typeof session.execCommand === "function";
  const hasPrivateWrite =
    typeof session.writePlacementPrivate === "function" ||
    typeof session.writeFile === "function" ||
    (hasExec && typeof session.writeStdin === "function");
  if (
    typeof session.execWithInput !== "function" &&
    typeof session.resolveExposedPort !== "function" &&
    (!hasExec || !hasPrivateWrite)
  ) {
    throw new BrowserControlUnsupportedError(
      "browser placement requires a controller endpoint or exec and a private file transport",
    );
  }
}

function isWorkspaceConfinedWrite(error: unknown): boolean {
  return (
    error instanceof Error &&
    /must stay within|confines|workspace mount|within \/workspace|escapes? the workspace(?: root)?/iu.test(
      error.message,
    )
  );
}

async function writePrivateFile(
  session: BrowserControlPlacementSession,
  input: {
    path: string;
    content: string | Uint8Array;
    createParents?: boolean;
  },
  timeoutMs = 60_000,
): Promise<void> {
  // Each write is a dispatch: a stopped tracked request starts no new one.
  checkControllerDispatch();
  if (session.writePlacementPrivate) {
    await session.writePlacementPrivate(input);
    return;
  }
  if (session.writeFile) {
    try {
      await session.writeFile(input);
      return;
    } catch (error) {
      if (
        !isWorkspaceConfinedWrite(error) ||
        (!session.exec && !session.execCommand) ||
        !session.writeStdin
      ) {
        throw error;
      }
    }
  }
  if ((!session.exec && !session.execCommand) || !session.writeStdin) {
    throw new BrowserControlUnsupportedError("browser placement has no private file transport");
  }
  const path = absolutePrivatePath(input.path, "browser private file path");
  const bytes = typeof input.content === "string" ? Buffer.from(input.content) : input.content;
  if (bytes.byteLength > BROWSER_CONTROL_MAX_JSON_BYTES) {
    throw new RangeError("browser private file is too large");
  }
  const parent = posixPath.dirname(path);
  if (input.createParents) {
    await runChecked(
      session,
      `umask 077; install -d -m 0700 -- ${shellQuote(parent)}; printf '%s\n' ${shellQuote(COMMAND_OK)}`,
      timeoutMs,
    );
  }
  if (bytes.byteLength === 0) {
    await runChecked(
      session,
      `umask 077; : > ${shellQuote(path)}; chmod 0600 -- ${shellQuote(path)}; printf '%s\n' ${shellQuote(COMMAND_OK)}`,
      timeoutMs,
    );
    return;
  }

  // SandboxSession deliberately has no generic writeFile capability. Stream a
  // bounded base64 payload over the provider's stdin channel into an exact-byte
  // decoder. Secret material never appears in a shell command, argv, env, URL,
  // workspace, or provider process listing.
  const payload = Buffer.from(bytes).toString("base64");
  const command = privateFileDecoderCommand({
    path,
    encodedLength: payload.length,
    readLimitSeconds:
      Math.ceil(boundedTimeout(timeoutMs) / 1_000) + PRIVATE_FILE_DECODER_READ_MARGIN_SECONDS,
  });
  checkControllerDispatch();
  const started = session.exec
    ? await session.exec({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: 250,
        maxOutputTokens: 2_000,
      })
    : await session.execCommand!({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: 250,
        maxOutputTokens: 2_000,
      });
  const startedSessionId =
    typeof started === "string"
      ? (() => {
          const banner = parseExecResponseBanner(started);
          return banner.kind === "running" ? banner.sessionId : null;
        })()
      : Number.isSafeInteger(started.sessionId) && (started.sessionId ?? -1) >= 0
        ? started.sessionId!
        : null;
  if (startedSessionId === null) {
    throw new BrowserControlTransportError(
      "browser private file transport did not yield an input session",
    );
  }
  // The decoder may start after the request stopped. Then it never gets the
  // payload: an equally long filler (base64 of zero bytes) ends its exact-byte
  // read at once, and the request still stops. If even the filler is not
  // delivered, the decoder's own read limit ends it.
  try {
    checkControllerDispatch();
  } catch (error) {
    await session
      .writeStdin({
        sessionId: startedSessionId,
        chars: "A".repeat(payload.length),
        yieldTimeMs: 1_000,
        maxOutputTokens: 200,
      })
      .catch(() => undefined);
    throw error;
  }
  const output = await session.writeStdin({
    sessionId: startedSessionId,
    chars: payload,
    yieldTimeMs: boundedTimeout(timeoutMs),
    maxOutputTokens: 2_000,
  });
  const terminal = parseExecResponseBanner(output);
  if (
    terminal.kind === "invalid" ||
    terminal.kind === "running" ||
    (terminal.kind === "exited" && terminal.exitCode !== 0) ||
    !output.includes(COMMAND_OK)
  ) {
    throw new BrowserControlTransportError("browser private file transport failed");
  }
}

const PRIVATE_FILE_DECODER_READ_MARGIN_SECONDS = 60;

/**
 * Shell that reads exactly `encodedLength` base64 bytes from stdin into `path`.
 * The read is bounded: if the bytes do not all arrive within
 * `readLimitSeconds` (for example the writer stopped or its write failed), a
 * watchdog ends the reader and the command fails, so no process is left
 * waiting on stdin.
 */
export function privateFileDecoderCommand(input: {
  path: string;
  encodedLength: number;
  readLimitSeconds: number;
}): string {
  const target = shellQuote(input.path);
  // A fresh directory per transfer: staging never writes into or removes
  // anything it did not create.
  const staging = stdinStagingDirectory(input.path);
  const read = boundedStdinReadToFile({
    directory: staging,
    length: positiveSafeInteger(input.encodedLength, "encoded length"),
    readLimitSeconds: positiveSafeInteger(input.readLimitSeconds, "read limit"),
  });
  return [
    "umask 077;",
    "if base64 --help 2>&1 | grep -q -- '--decode'; then decode_flag=--decode;",
    "elif printf '' | base64 -d >/dev/null 2>&1; then decode_flag=-d;",
    "elif printf '' | base64 -D >/dev/null 2>&1; then decode_flag=-D;",
    "else exit 69; fi;",
    `${read.script};`,
    `base64 "$decode_flag" < ${shellQuote(read.file)} > ${target};`,
    `rm -rf -- ${shellQuote(staging)};`,
    `chmod 0600 -- ${target};`,
    `printf '%s\n' ${shellQuote(COMMAND_OK)}`,
  ].join(" ");
}

async function runChecked(
  session: BrowserControlPlacementSession,
  command: string,
  timeoutMs = 60_000,
): Promise<void> {
  const bounded = boundedTimeout(timeoutMs);
  checkControllerDispatch();
  const result = session.exec
    ? await session.exec({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: bounded,
        maxOutputTokens: 2_000,
      })
    : await session.execCommand!({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: bounded,
        maxOutputTokens: 2_000,
      });
  const output = commandOutput(result);
  const exitCode = typeof result === "object" && result ? result.exitCode : undefined;
  if ((typeof exitCode === "number" && exitCode !== 0) || !output.includes(COMMAND_OK)) {
    throw new BrowserControlTransportError("browser placement command failed");
  }
}

async function runBestEffort(
  session: BrowserControlPlacementSession,
  command: string,
): Promise<void> {
  try {
    if (session.exec) {
      await session.exec({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: 15_000,
        maxOutputTokens: 100,
      });
    } else if (session.execCommand) {
      await session.execCommand({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: 15_000,
        maxOutputTokens: 100,
      });
    }
  } catch {
    // UUID-scoped request directories contain no durable state.
  }
}

async function readText(
  session: BrowserControlPlacementSession,
  path: string,
  maxBytes: number,
  timeoutMs: number,
): Promise<string> {
  checkControllerDispatch();
  const privatePath = absolutePrivatePath(path, "browser private response path");
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > BROWSER_CONTROL_MAX_JSON_BYTES + 1
  ) {
    throw new RangeError("browser private response limit is invalid");
  }
  if (session.readFile) {
    try {
      const value = await session.readFile({ path: privatePath, maxBytes });
      return typeof value === "string"
        ? value
        : new TextDecoder("utf-8", { fatal: true }).decode(value);
    } catch {
      // The standard Docker SandboxSession intentionally confines readFile to
      // its workspace mount. Keep controller traffic out of that capturable
      // mount and fall back to the same placement's bounded command channel.
    }
  }

  const sizeMarker = `OPENGENI_BROWSER_PRIVATE_SIZE_${randomUUID()}`;
  const sizeOutput = await runPrivateReadCommand(
    session,
    [
      "LC_ALL=C;",
      `size=$(wc -c < ${shellQuote(privatePath)}) || exit 66;`,
      `printf '%s%s%s' ${shellQuote(sizeMarker)} "$size" ${shellQuote(sizeMarker)}`,
    ].join(" "),
    1_024,
    timeoutMs,
  );
  const sizeText = extractMarkedValue(sizeOutput, sizeMarker);
  const size = parseUnsignedInteger(sizeText, "browser private response size");
  const requestedBytes = Math.min(size, maxBytes);
  if (requestedBytes === 0) return "";

  const chunks: Buffer[] = [];
  for (let offset = 0; offset < requestedBytes; offset += PRIVATE_READ_CHUNK_BYTES) {
    const chunkIndex = Math.floor(offset / PRIVATE_READ_CHUNK_BYTES);
    const expectedBytes = Math.min(PRIVATE_READ_CHUNK_BYTES, requestedBytes - offset);
    const marker = `OPENGENI_BROWSER_PRIVATE_CHUNK_${randomUUID()}`;
    const output = await runPrivateReadCommand(
      session,
      [
        "LC_ALL=C;",
        `printf '%s' ${shellQuote(marker)};`,
        `dd if=${shellQuote(privatePath)} bs=${PRIVATE_READ_CHUNK_BYTES} skip=${chunkIndex} count=1 2>/dev/null | base64 | tr -d '\\r\\n';`,
        `printf '%s' ${shellQuote(marker)}`,
      ].join(" "),
      Math.ceil((expectedBytes * 4) / 3) + 4_096,
      timeoutMs,
    );
    const encoded = extractMarkedValue(output, marker);
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) {
      throw new BrowserControlTransportError("browser private response encoding is invalid");
    }
    const decoded = Buffer.from(encoded, "base64");
    if (decoded.byteLength < expectedBytes) {
      throw new BrowserControlTransportError("browser private response changed during read");
    }
    chunks.push(decoded.subarray(0, expectedBytes));
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

async function readBytes(
  session: BrowserControlPlacementSession,
  path: string,
  maxBytes: number,
  timeoutMs: number,
): Promise<Uint8Array> {
  checkControllerDispatch();
  const privatePath = absolutePrivatePath(path, "browser private binary response path");
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > Math.max(24 * 1024 * 1024, COMPUTER_SCREENSHOT_MAX_BYTES)
  ) {
    throw new RangeError("browser private binary response limit is invalid");
  }
  const sizeMarker = `OPENGENI_BROWSER_PRIVATE_SIZE_${randomUUID()}`;
  const sizeOutput = await runPrivateReadCommand(
    session,
    [
      "LC_ALL=C;",
      `size=$(wc -c < ${shellQuote(privatePath)}) || exit 66;`,
      `printf '%s%s%s' ${shellQuote(sizeMarker)} "$size" ${shellQuote(sizeMarker)}`,
    ].join(" "),
    1_024,
    timeoutMs,
  );
  const size = parseUnsignedInteger(
    extractMarkedValue(sizeOutput, sizeMarker),
    "browser private binary response size",
  );
  if (size < 1 || size > maxBytes) {
    throw new RangeError("frame exceeds its byte bound");
  }
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < size; offset += PRIVATE_READ_CHUNK_BYTES) {
    const chunkIndex = Math.floor(offset / PRIVATE_READ_CHUNK_BYTES);
    const expectedBytes = Math.min(PRIVATE_READ_CHUNK_BYTES, size - offset);
    const marker = `OPENGENI_BROWSER_PRIVATE_CHUNK_${randomUUID()}`;
    const output = await runPrivateReadCommand(
      session,
      [
        "LC_ALL=C;",
        `printf '%s' ${shellQuote(marker)};`,
        `dd if=${shellQuote(privatePath)} bs=${PRIVATE_READ_CHUNK_BYTES} skip=${chunkIndex} count=1 2>/dev/null | base64 | tr -d '\\r\\n';`,
        `printf '%s' ${shellQuote(marker)}`,
      ].join(" "),
      Math.ceil((expectedBytes * 4) / 3) + 4_096,
      timeoutMs,
    );
    const encoded = extractMarkedValue(output, marker);
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) {
      throw new BrowserControlTransportError("browser private binary response encoding is invalid");
    }
    const decoded = Buffer.from(encoded, "base64");
    if (decoded.byteLength !== expectedBytes) {
      throw new BrowserControlTransportError("browser private binary response changed during read");
    }
    chunks.push(decoded);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function runPrivateReadCommand(
  session: BrowserControlPlacementSession,
  command: string,
  maxOutputTokens: number,
  timeoutMs: number,
): Promise<string> {
  const bounded = boundedTimeout(timeoutMs);
  // Every probe and chunk read is a dispatch: none starts once stopped.
  checkControllerDispatch();
  const result = session.exec
    ? await session.exec({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: bounded,
        maxOutputTokens,
      })
    : await session.execCommand!({
        cmd: command,
        workdir: placementControllerWorkdir(session),
        yieldTimeMs: bounded,
        maxOutputTokens,
      });
  const exitCode = typeof result === "object" && result ? result.exitCode : undefined;
  if (typeof result === "object" && result?.sessionId !== undefined) {
    throw new BrowserControlTransportError("browser private response read failed");
  }
  if (typeof result === "string") {
    const terminal = parseExecResponseBanner(result);
    if (
      terminal.kind === "invalid" ||
      terminal.kind === "running" ||
      (terminal.kind === "exited" && terminal.exitCode !== 0)
    ) {
      throw new BrowserControlTransportError("browser private response read failed");
    }
    return result;
  }
  if (typeof exitCode === "number" && exitCode !== 0) {
    throw new BrowserControlTransportError("browser private response read failed");
  }
  return result.stdout ?? result.output ?? "";
}

function extractMarkedValue(output: string, marker: string): string {
  const start = output.indexOf(marker);
  if (start < 0) {
    throw new BrowserControlTransportError("browser private response marker is absent");
  }
  const valueStart = start + marker.length;
  const end = output.indexOf(marker, valueStart);
  if (end < 0) {
    throw new BrowserControlTransportError("browser private response marker is incomplete");
  }
  return output.slice(valueStart, end);
}

function commandOutput(result: ExecResultLike | string): string {
  if (typeof result === "string") return result;
  return [result.output, result.stdout, result.stderr]
    .filter((part): part is string => typeof part === "string")
    .join("\n");
}

function curlConfigQuote(value: string): string {
  if (/[\r\n\0]/u.test(value)) throw new BrowserControlProtocolError("curl value is invalid");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function requireToken(value: unknown, label: string): string {
  if (typeof value !== "string" || !TOKEN_PATTERN.test(value)) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return value;
}

function requireUuid(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  ) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return value;
}

function requireGeneration(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 256 ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)
  ) {
    throw new BrowserControlProtocolError("controller generation is invalid");
  }
  return value;
}

function requireOpaqueId(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    Buffer.byteLength(value) > 512 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return value;
}

function requireBridgeGeneration(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 512 ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)
  ) {
    throw new BrowserControlProtocolError("attached browser connection generation is invalid");
  }
  return value;
}

function requireBoundedText(
  value: unknown,
  minimum: number,
  maximum: number,
  label: string,
): string {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value) < minimum ||
    Buffer.byteLength(value) > maximum ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return value;
}

/** Whether a request returns BrowserObservation.notice to its caller, the
 * agent; other callers neither receive nor use one up. */
export type BrowserObservationNoticeRequest = { notices?: boolean };

function withObservationNotices(path: string, options: BrowserObservationNoticeRequest): string {
  if (!options.notices) return path;
  return `${path}${path.includes("?") ? "&" : "?"}${BROWSER_OBSERVATION_NOTICES_PARAMETER}=1`;
}

function boundedUrl(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value) > 16_384) {
    throw new BrowserControlProtocolError("browser URL is invalid");
  }
  return value;
}

function normalizeOrigin(value: unknown): string {
  if (typeof value !== "string") throw new BrowserControlProtocolError("browser origin is invalid");
  try {
    const url = new URL(value);
    if (url.origin === "null" || url.pathname !== "/" || url.search || url.hash) throw new Error();
    return url.origin;
  } catch {
    throw new BrowserControlProtocolError("browser origin must be an absolute origin");
  }
}

function timestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length > 128 || !Number.isFinite(Date.parse(value))) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return value;
}

function absolutePrivatePath(value: string, label: string): string {
  if (
    !value.startsWith("/") ||
    value.includes("\0") ||
    value.endsWith("/") ||
    posixPath.normalize(value) !== value
  ) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return value;
}

function boundedPort(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) {
    throw new RangeError("browser controller port is invalid");
  }
  return value;
}

function boundedInteger(value: number, minimum: number, maximum: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${label} is invalid`);
  }
  return value;
}

function frameStreamUrlWithOptions(
  value: string,
  stream: {
    format?: "jpeg" | "png" | undefined;
    quality?: number | undefined;
    maxWidth?: number | undefined;
    maxHeight?: number | undefined;
    everyNthFrame?: number | undefined;
  },
): string {
  const url = new URL(value);
  if (stream.format !== undefined) url.searchParams.set("format", stream.format);
  if (stream.quality !== undefined) {
    url.searchParams.set(
      "quality",
      String(boundedInteger(stream.quality, 1, 100, "browser frame quality")),
    );
  }
  if (stream.maxWidth !== undefined) {
    url.searchParams.set(
      "maxWidth",
      String(boundedInteger(stream.maxWidth, 1, 4_096, "browser frame width")),
    );
  }
  if (stream.maxHeight !== undefined) {
    url.searchParams.set(
      "maxHeight",
      String(boundedInteger(stream.maxHeight, 1, 4_096, "browser frame height")),
    );
  }
  if (stream.everyNthFrame !== undefined) {
    url.searchParams.set(
      "everyNthFrame",
      String(boundedInteger(stream.everyNthFrame, 1, 60, "browser frame sampling interval")),
    );
  }
  return url.toString();
}

function boundedTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_REQUEST_TIMEOUT_MS) {
    throw new RangeError("browser controller timeout is invalid");
  }
  return value;
}

function positiveSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} is invalid`);
  }
  return value;
}

function nonnegativeSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} is invalid`);
  }
  return value;
}

function excludedWorkingCopyEntries(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > 16 ||
    !value.every((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= 256)
  ) {
    throw new BrowserControlProtocolError(
      "browser controller returned malformed working copy exclusions",
    );
  }
  return [...value];
}

function parseUnsignedInteger(value: string, label: string): number {
  const trimmed = value.trim();
  if (!/^(0|[1-9][0-9]*)$/u.test(trimmed)) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new BrowserControlProtocolError(`${label} is invalid`);
  }
  return parsed;
}

function parseHttpStatus(value: string): number {
  const status = parseUnsignedInteger(value, "HTTP status");
  if (status < 100 || status > 599) {
    throw new BrowserControlProtocolError("HTTP status is invalid");
  }
  return status;
}
