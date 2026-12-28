import type {
  BrowserControlEnsureRequest,
  BrowserControlEnsureResponse,
  BrowserFramesOpenRequest,
  ComputerFramesOpenRequest,
  StreamChannel,
} from "@opengeni/agent-proto";
import type {
  BROWSER_PROFILE_ARTIFACT_FORMAT,
  BrowserObservation as BrowserObservationValue,
  BrowserRevisionMaterialization as BrowserRevisionMaterializationValue,
  BrowserTarget as BrowserTargetValue,
  ComputerSessionCapabilities as ComputerSessionCapabilitiesValue,
  ComputerTarget as ComputerTargetValue,
  NetworkRouteConsistency as NetworkRouteConsistencyValue,
} from "@opengeni/contracts";
import type { BrowserFrameMetadata } from "@opengeni/sdk";
import { AsyncLocalStorage } from "node:async_hooks";
import type { BrowserControlClient } from "../browser-control-client";
import type { BrowserControlHttpCall, BrowserControlHttpOutcome } from "../browser-control-http";
import type { EnsureBrowserControlServerResult } from "../browser-control-server";
import type { ExposedPortEndpoint } from "../stream-port";

export type ExecResultLike = {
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

export type ExpectedBrowserFrameEvidence = {
  browserSessionId: string;
  controllerGeneration: string;
  targetId: string;
};

export type FrameRequest = {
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
export const controllerDispatchCheckpoint = new AsyncLocalStorage<() => void>();

/** Throws if the tracked request in progress must not dispatch any more. */
export function checkControllerDispatch(): void {
  controllerDispatchCheckpoint.getStore()?.();
}

export type JsonControllerRequest = {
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
