import type { ComputerNativeCallRequest, ComputerNativeReceipt } from "@opengeni/contracts";
export type {
  ComputerNativeCallRequest,
  ComputerNativeReceipt,
  ComputerOperationReceipt,
} from "@opengeni/contracts";
import type { InteractionSessionListOptions, OpenGeniRequestOptions } from "./client";
import { browserSessionStorageMode } from "@opengeni/contracts/browser-storage";
import type {
  BrowserDomReadRequest,
  BrowserDomReadResponse,
  BrowserTargetState,
} from "@opengeni/contracts";
export type {
  BrowserDomReadRequest,
  BrowserDomReadResponse,
  BrowserDomSafeAttribute,
  BrowserTargetState,
} from "@opengeni/contracts";
import { OpenGeniApiError } from "./errors";
import type { RetainedArtifactReference } from "./types";
import { isRecord } from "@opengeni/contracts/values";

/** Public Browser/Computer protocol version. Driver and provider details stay private. */
export const INTERACTION_PROTOCOL_VERSION = 1 as const;
export const BROWSER_CONTROL_WEBSOCKET_PROTOCOL = "opengeni.browser.v1" as const;
export const COMPUTER_CONTROL_WEBSOCKET_PROTOCOL = "opengeni.computer.v1" as const;
export const BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX = "opengeni.auth." as const;
export const BROWSER_CONTROL_MAX_FRAME_HEADER_BYTES = 64 * 1024;
export const BROWSER_FRAME_MAX_BYTES = 24 * 1024 * 1024;
export const BROWSER_FRAME_MAX_DIMENSION = 32_768;
export const BROWSER_FRAME_MAX_PIXELS = 100_000_000;

/** Latest-wins invalidation cursor for workspace Browser/Computer resources. */
export type WorkspaceInteractionRevisionEvent = {
  workspaceId: string;
  sequence: number;
  revision: number;
  type: "workspace.interaction.changed";
  occurredAt: string;
};

export type InteractionJsonValue =
  | null
  | string
  | number
  | boolean
  | InteractionJsonValue[]
  | { [key: string]: InteractionJsonValue };

export type InteractionControlFailureCode =
  | "unknown"
  | "unsupported"
  | "os"
  | "not_found"
  | "consent_required"
  | "timeout"
  | "draining"
  | "protocol"
  | "stream"
  | "agent_offline"
  | "fenced"
  | "payload_too_large";

export type InteractionControlFailure = {
  layer: "connected_machine";
  surface: "browser" | "computer";
  code: InteractionControlFailureCode;
  retryable: boolean;
  outcomeUnknown: boolean;
  requestId: string | undefined;
  controlRequestId: string | undefined;
  message: string;
};

/** Decodes the bounded typed control-failure details emitted by Opengeni. Raw
 * provider/OS detail is intentionally absent; both correlation ids are opaque. */
export function interactionControlFailureFromError(
  error: unknown,
): InteractionControlFailure | null {
  if (!(error instanceof OpenGeniApiError)) return null;
  const details = error.details;
  if (!details || details.interactionLayer !== "connected_machine") return null;
  const surface = details.interactionSurface;
  const code = details.controlFailureCode;
  if ((surface !== "browser" && surface !== "computer") || !isControlFailureCode(code)) {
    return null;
  }
  const controlRequestId = boundedOpaqueCorrelation(details.controlRequestId);
  return {
    layer: "connected_machine",
    surface,
    code,
    retryable: error.retryable,
    outcomeUnknown: error.outcomeUnknown,
    requestId: error.correlationId,
    controlRequestId,
    message: error.message,
  };
}

function isControlFailureCode(value: unknown): value is InteractionControlFailureCode {
  return (
    typeof value === "string" &&
    [
      "unknown",
      "unsupported",
      "os",
      "not_found",
      "consent_required",
      "timeout",
      "draining",
      "protocol",
      "stream",
      "agent_offline",
      "fenced",
      "payload_too_large",
    ].includes(value)
  );
}

function boundedOpaqueCorrelation(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 128 && /^[A-Za-z0-9._:-]+$/u.test(value)
    ? value
    : undefined;
}

export type InteractionPlacement =
  | { kind: "sandbox_group"; sandboxGroupId: string }
  | { kind: "connected_machine"; sandboxId: string }
  | { kind: "attached_device"; deviceId: string }
  | { kind: "external_provider"; providerId: string; placementId: string };

export type AttachedBrowserDeviceCapabilities = {
  tabInventory: boolean;
  debuggerAttachment: boolean;
  semanticObservation: boolean;
  screenshots: boolean;
  liveFrames: boolean;
  humanInput: boolean;
  diagnostics: boolean;
  rawCdp: boolean;
  linkedComputer: boolean;
};

/** One live browser-profile endpoint on an enrolled machine. Saved, reusable
 *  login state is represented separately by BrowserIdentity. */
export type AttachedBrowserDevice = {
  id: string;
  accountId: string;
  workspaceId: string;
  enrollmentId: string;
  name: string;
  profileLabel: string | null;
  browserName: string;
  browserVersion: string;
  extensionVersion: string;
  platform: "linux" | "macos" | "windows";
  architecture: "x64" | "arm64";
  state: "connected" | "disconnected";
  connectionGeneration: string;
  inventoryRevision: number;
  tabCount: number;
  capabilities: AttachedBrowserDeviceCapabilities;
  lastSeenAt: string;
  disconnectedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AttachedBrowserBridge = {
  enrollmentId: string;
  /** The Connected Machine this bridge runs on; null when unknown. */
  sandboxId: string | null;
  /** That machine's plain name; null when unknown. */
  machineName: string | null;
  state: "online" | "offline";
  bridgeGeneration: string;
  inventoryRevision: number;
  connectedProfileCount: number;
  lastSeenAt: string;
};

export type AttachedBrowserDeviceListResponse = {
  revision: number;
  bridges: AttachedBrowserBridge[];
  devices: AttachedBrowserDevice[];
};

export type InteractionControllerBinding = {
  controllerId: string;
  controllerGeneration: string;
  placementInstanceId: string;
};

export type InteractionAssociation = {
  sessionId: string;
  turnId: string | null;
  attemptId: string | null;
  relationship: "created" | "using" | "observing" | "related";
  actorSubjectId: string;
  lastUsedAt: string;
};

export type InteractionLifecycle =
  | "starting"
  | "active"
  | "suspending"
  | "suspended"
  | "restoring"
  | "repair_required"
  | "lost"
  | "ending"
  | "ended"
  | "failed";

export type BrowserSessionCapabilities = {
  semanticObservation: boolean;
  screenshots: boolean;
  liveFrames: boolean;
  humanInput: boolean;
  tabs: boolean;
  downloads: boolean;
  uploads: boolean;
  clipboard: boolean;
  permissions: boolean;
  diagnostics: boolean;
  rawCdp: boolean;
  linkedComputer: boolean;
  privateCheckpoint: boolean;
  identityPublication: boolean;
  parallelTargets: boolean;
};

export type BrowserSession = {
  id: string;
  accountId: string;
  workspaceId: string;
  name: string;
  lifecycle: InteractionLifecycle;
  placement: InteractionPlacement;
  controller: InteractionControllerBinding | null;
  driverId: string;
  engine: "chromium" | "chrome" | "firefox" | "webkit" | "lightpanda" | "external";
  engineVersion: string | null;
  headless: boolean;
  identityId: string | null;
  baseRevisionId: string | null;
  networkRouteId: string | null;
  linkedComputerSessionId: string | null;
  capabilities: BrowserSessionCapabilities;
  associations: InteractionAssociation[];
  createdBySubjectId: string;
  createdAt: string;
  lastUsedAt: string;
  failureCode: string | null;
};

export type BrowserClipboard = {
  browserSessionId: string;
  controllerGeneration: string;
  revision: number;
  text: string;
  source: "empty" | "write" | "clear" | "copy" | "paste";
  sourceTargetId: string | null;
  updatedAt: string | null;
};

export type InteractionCredentialAuthorityRef = {
  connectionId: string;
  connectionSubjectId: string | null;
  providerDomain: string;
};

export type NetworkRouteConfiguration =
  | { kind: "direct" }
  | {
      kind: "proxy";
      protocol: "http" | "https" | "socks5";
      host: string;
      port: number;
      credential: InteractionCredentialAuthorityRef | null;
    }
  | {
      kind: "managed";
      providerId: string;
      routeId: string;
      egressClass: "datacenter" | "residential" | "isp";
      region: string | null;
      credential: InteractionCredentialAuthorityRef | null;
    }
  | { kind: "tunnel"; placement: InteractionPlacement; tunnelId: string };

export type NetworkRouteConsistency = {
  dns: "placement" | "proxy" | "provider";
  expectedPublicIp: string | null;
  expectedRegion: string | null;
  locale: string | null;
  timezone: string | null;
  geolocation: {
    latitude: number;
    longitude: number;
    accuracyMeters: number;
  } | null;
  webRtc: "default" | "disable_non_proxied_udp" | "proxy_only";
  stability: "session" | "sticky" | "persistent";
};

export type NetworkRoute = {
  id: string;
  accountId: string;
  workspaceId: string;
  name: string;
  status: "active" | "archived";
  configuration: NetworkRouteConfiguration;
  consistency: NetworkRouteConsistency;
  version: number;
  createdBySubjectId: string;
  createdAt: string;
  updatedAt: string;
};

export type NetworkRouteListResponse = { revision: number; routes: NetworkRoute[] };
export type CreateNetworkRouteRequest = {
  operationId: string;
  name: string;
  configuration: NetworkRouteConfiguration;
  consistency: NetworkRouteConsistency;
};
export type UpdateNetworkRouteRequest = {
  operationId: string;
  expectedVersion: number;
  name?: string | undefined;
  status?: "active" | "archived" | undefined;
  configuration?: NetworkRouteConfiguration | undefined;
  consistency?: NetworkRouteConsistency | undefined;
};
export type NetworkRouteMutationResponse = {
  route: NetworkRoute;
  operationId: string;
  replayed: boolean;
};

export type SiteAuthAuthority = {
  id: string;
  kind: "external_provider";
  label: string;
  adapterId: string;
  connectionId: string;
  credential: InteractionCredentialAuthorityRef | null;
};

export type SiteAuthMethod = {
  id: string;
  kind: "password" | "sso" | "magic_link" | "passkey" | "external";
  label: string;
  authorityIds: string[];
};

export type SiteAuthHealthPolicy = {
  mode: "on_use" | "maintained";
  intervalSeconds: number | null;
  automaticRepair: boolean;
};

export type SiteAuthConnectionConfiguration = {
  name: string;
  accountLabel: string;
  origins: string[];
  loginUrl: string | null;
  verificationUrlPrefixes: string[];
  authorities: SiteAuthAuthority[];
  methods: SiteAuthMethod[];
  preferredIdentityId: string | null;
  preferredPlacement: InteractionPlacement | null;
  preferredNetworkRouteId: string | null;
  healthPolicy: SiteAuthHealthPolicy;
};

export type SiteAuthConnection = SiteAuthConnectionConfiguration & {
  id: string;
  accountId: string;
  workspaceId: string;
  status: "active" | "archived";
  verificationState: "unknown" | "verified" | "needs_repair" | "failed";
  lastVerifiedAt: string | null;
  lastVerifiedUrl: string | null;
  lastCheckedAt: string | null;
  nextCheckAt: string | null;
  maintenance: {
    action: "health_check" | "repair";
    sessionId: string | null;
    dueAt: string;
    startedAt: string | null;
  } | null;
  repairCode: string | null;
  version: number;
  createdBySubjectId: string;
  createdAt: string;
  updatedAt: string;
};

export type SiteAuthConnectionListResponse = {
  revision: number;
  connections: SiteAuthConnection[];
};
export type CreateSiteAuthConnectionRequest = SiteAuthConnectionConfiguration & {
  operationId: string;
};
export type UpdateSiteAuthConnectionRequest = Partial<SiteAuthConnectionConfiguration> & {
  operationId: string;
  expectedVersion: number;
  status?: "active" | "archived" | undefined;
};
export type SiteAuthConnectionMutationResponse = {
  connection: SiteAuthConnection;
  operationId: string;
  replayed: boolean;
};

export type AuthRun = {
  id: string;
  accountId: string;
  workspaceId: string;
  siteAuthConnectionId: string;
  browserSessionId: string;
  targetId: string;
  controllerGeneration: string;
  targetGeneration: string;
  documentGeneration: string | null;
  purpose: "authenticate" | "health_check" | "repair";
  methodId: string | null;
  authorityId: string | null;
  state:
    | "discovering"
    | "awaiting_choice"
    | "awaiting_external_action"
    | "working"
    | "verified"
    | "failed"
    | "cancelled";
  choices: Array<{ id: string; label: string; methodId: string }>;
  externalAction: {
    kind: "push" | "security_key" | "passkey" | "device" | "human" | "other";
    label: string;
    expiresAt: string | null;
  } | null;
  interventionId: string | null;
  verifiedUrl: string | null;
  failureCode: string | null;
  version: number;
  operationId: string;
  createdBySubjectId: string;
  createdAt: string;
  updatedAt: string;
  settledAt: string | null;
};

export type AuthRunListResponse = { runs: AuthRun[] };
export type AuthRunMutationResponse = { run: AuthRun; operationId: string; replayed: boolean };
export type StartAuthRunRequest = {
  operationId: string;
  siteAuthConnectionId: string;
  targetId: string;
  expectedTargetGeneration: string;
  expectedDocumentGeneration: string | null;
  purpose?: "authenticate" | "health_check" | "repair" | undefined;
  methodId?: string | undefined;
  authorityId?: string | undefined;
};
export type ReportAuthRunRequest = {
  operationId: string;
  expectedVersion: number;
  methodId?: string | undefined;
  authorityId?: string | undefined;
  state: "awaiting_choice" | "awaiting_external_action" | "working" | "failed" | "cancelled";
  choices?: AuthRun["choices"] | undefined;
  externalAction?: AuthRun["externalAction"] | undefined;
  failureCode?: string | null | undefined;
};
export type ExternalAuthRunRequest = {
  operationId: string;
  expectedVersion: number;
  action: "start" | "poll";
};
export type ExternalAuthRunResponse = {
  run: AuthRun;
  status: "working" | "needs_human" | "ready_to_verify" | "failed";
  operationId: string;
  replayed: boolean;
};
export type ExternalAuthInteractiveRequest = {
  operationId: string;
  expectedVersion: number;
};
export type ExternalAuthInteractiveResponse = {
  authRunId: string;
  url: string;
  expiresAt: string | null;
};
export type VerifyAuthRunRequest = { operationId: string; expectedVersion: number };

export type InteractionIntervention = {
  id: string;
  accountId: string;
  workspaceId: string;
  resourceKind: "browser_session" | "computer_session";
  resourceId: string;
  targetId: string;
  controllerGeneration: string;
  targetGeneration: string;
  documentGeneration: string | null;
  kind: "manual_login" | "mfa" | "external_action" | "confirmation" | "other";
  reason: string;
  status: "open" | "completed" | "dismissed" | "expired" | "cancelled";
  authRunId: string | null;
  originatingSessionId: string;
  originatingTurnId: string | null;
  originatingAttemptId: string | null;
  originatingToolOperationId: string | null;
  responseActorSubjectId: string | null;
  version: number;
  operationId: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  settledAt: string | null;
};
export type InteractionInterventionListResponse = {
  interventions: InteractionIntervention[];
};
export type CreateInteractionInterventionRequest = {
  operationId: string;
  resourceKind: "browser_session" | "computer_session";
  resourceId: string;
  targetId: string;
  expectedControllerGeneration: string;
  expectedTargetGeneration: string;
  expectedDocumentGeneration: string | null;
  kind: InteractionIntervention["kind"];
  reason: string;
  authRunId?: string | undefined;
  expiresInSeconds?: number | undefined;
};
export type ResolveInteractionInterventionRequest = {
  operationId: string;
  expectedVersion: number;
  outcome: "completed" | "dismissed";
};
export type InteractionInterventionMutationResponse = {
  intervention: InteractionIntervention;
  operationId: string;
  replayed: boolean;
};

export type BrowserIdentityStatus = "active" | "archived";
export type BrowserRevisionComponentKind =
  | "chromium_profile"
  | "normalized_web_state"
  | "provider_snapshot";
export type BrowserRevisionPortability = "portable" | "provider_bound" | "placement_bound";

export type BrowserRevisionMaterialization = {
  portability: BrowserRevisionPortability;
  reason: string | null;
  platform: "linux" | "macos" | "windows" | null;
  architecture: "x64" | "arm64" | null;
  engine: "chromium" | "chrome" | "firefox" | "webkit" | "lightpanda" | "external";
  engineVersion: string | null;
  driverId: string;
  driverSchemaVersion: number;
  profileCrypto: "chromium_basic" | "chromium_mock_keychain" | "platform_bound";
  providerId: string | null;
  placement: InteractionPlacement | null;
};

export type BrowserRevisionComponent = {
  id: string;
  kind: BrowserRevisionComponentKind;
  format: string;
  artifactDigest: string;
  sizeBytes: number;
  materialization: BrowserRevisionMaterialization;
};

export type BrowserRevision = {
  id: string;
  accountId: string;
  workspaceId: string;
  identityId: string;
  parentRevisionId: string | null;
  ordinal: number;
  sourceBrowserSessionId: string;
  manifestDigest: string;
  components: BrowserRevisionComponent[];
  createdBySubjectId: string;
  createdAt: string;
};

export type BrowserIdentity = {
  id: string;
  accountId: string;
  workspaceId: string;
  name: string;
  status: BrowserIdentityStatus;
  version: number;
  defaultRevisionId: string | null;
  /** Where the default revision's saved browser opens. Chromium encrypts a
   *  profile's sign-ins for the system that saved it. Null without a default
   *  revision. */
  opensOn: { platform: "linux" | "macos" | "windows"; architecture: "x64" | "arm64" } | null;
  headGeneration: number;
  revisionCount: number;
  createdBySubjectId: string;
  createdAt: string;
  updatedAt: string;
};

export type BrowserIdentityListResponse = {
  revision: number;
  identities: BrowserIdentity[];
};

export type BrowserRevisionListResponse = {
  identity: BrowserIdentity;
  revisions: BrowserRevision[];
};

export type CreateBrowserIdentityRequest = {
  operationId: string;
  name: string;
};

export type UpdateBrowserIdentityRequest = {
  operationId: string;
  expectedVersion: number;
  name?: string | undefined;
  status?: BrowserIdentityStatus | undefined;
  defaultRevisionId?: string | undefined;
};

export type BrowserIdentityMutationResponse = {
  identity: BrowserIdentity;
  operationId: string;
  replayed: boolean;
};

export type PublishBrowserRevisionRequest = {
  operationId: string;
  identityId: string;
  expectedHeadGeneration: number;
  advanceDefault?: boolean | undefined;
};

export type PublishBrowserRevisionResponse = {
  identity: BrowserIdentity;
  revision: BrowserRevision;
  outcome: "saved_as_default" | "saved_not_default";
  replayed: boolean;
};

export type BrowserTarget = {
  id: string;
  browserSessionId: string;
  controllerGeneration: string;
  targetGeneration: string;
  documentGeneration: string | null;
  kind: "page" | "popup" | "background_page" | "worker";
  title: string;
  url: string;
  selected: boolean;
  attached: boolean;
  createdAt: string;
};

export type BrowserDownloadStatus =
  | "in_progress"
  | "completed"
  | "cancelled"
  | "failed"
  | "unavailable";

/** One browser-produced file. Its bytes remain private to the exact browser
 * controller until an explicit save publishes them into the workspace. */
export type BrowserDownload = {
  id: string;
  browserSessionId: string;
  controllerGeneration: string;
  targetId: string | null;
  filename: string;
  status: BrowserDownloadStatus;
  receivedBytes: number;
  totalBytes: number | null;
  sha256: string | null;
  version: number;
  startedAt: string;
  settledAt: string | null;
  failureCode: string | null;
};

export type BrowserDownloadListResponse = {
  browserSessionId: string;
  controllerGeneration: string;
  downloads: BrowserDownload[];
};

export type BrowserDownloadSaveRequest = {
  operationId: string;
  destinationPath: string;
  overwrite?: boolean | undefined;
};

export type BrowserDownloadSaveResponse = {
  download: BrowserDownload;
  destinationPath: string;
  fileId: string;
  operationId: string;
  replayed: boolean;
};

/** One browser recording as its controller reports it. */
export type BrowserRecordingSummary = {
  recordingId: string;
  state: "recording" | "stopped";
  startedAt: string;
  stoppedAt: string | null;
  stopReason: "requested" | "duration_limit" | "size_limit" | "session_ended" | null;
  durationMs: number;
  frameCount: number;
  frameBytes: number;
  actionCount: number;
  bundle: { sizeBytes: number; sha256: string } | null;
  streamError: string | null;
};

export type BrowserRecordingSaveRequest = {
  operationId: string;
  /** Workspace-relative .mp4 path; the action log is saved beside it. */
  destinationPath?: string | undefined;
};

export type BrowserRecordingSaveResponse = {
  recording: BrowserRecordingSummary;
  video: {
    path: string;
    artifactId: string;
    sizeBytes: number;
    durationMs: number;
    width: number;
    height: number;
    frameCount: number;
  };
  actionLogPath: string;
};

/** A save still in progress (HTTP 202): `uploading` while the recording
 * moves off its browser host, `encoding` while its video is made, `saving`
 * while the sandbox downloads it into the workspace and uploads the video as
 * an artifact. The SDK repeats the request with the same operationId after
 * `retryAfterMs`. */
export type BrowserRecordingSaveProgress = {
  state: "uploading" | "encoding" | "saving";
  recording: BrowserRecordingSummary;
  retryAfterMs: number;
};

export type InteractionRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type InteractionRedactedValue = {
  redacted: true;
  reason: "password" | "payment" | "private" | "policy";
};

export type InteractionSemanticNode = {
  ref: string;
  role: string;
  identifier?: string | undefined;
  name?: string | undefined;
  description?: string | undefined;
  value?: string | InteractionRedactedValue | undefined;
  states: string[];
  bounds?: InteractionRect | undefined;
  actions: string[];
  children?: InteractionSemanticNode[] | undefined;
  native?: { platform: "dom" | "mac_ax" | "at_spi" | "uia"; data: unknown } | undefined;
};

export type InteractionSemanticSnapshot = {
  kind: "snapshot";
  roots: InteractionSemanticNode[];
  nodeCount: number;
  incomplete?: { reason: "time_budget" | "node_budget"; unreadCount: number } | undefined;
  /** No elements are listed: the session reads them with the native window-state tool. */
  readByNativeTools?: true | undefined;
};

export type InteractionSemanticDiff = {
  kind: "diff";
  baseObservationId: string;
  removedRefs: string[];
  changed: InteractionSemanticNode[];
};

export type InteractionDiagnosticSummary = {
  consoleErrorCount: number;
  failedRequestCount: number;
  downloadCount: number;
  pageErrorCount: number;
};

export type BrowserDialog = {
  type: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultPrompt: string;
  openedAt: string;
};

export type BrowserObservation = {
  protocolVersion: typeof INTERACTION_PROTOCOL_VERSION;
  observationId: string;
  browserSessionId: string;
  target: BrowserTarget;
  frameId: string | null;
  semantic: InteractionSemanticSnapshot | InteractionSemanticDiff | null;
  screenshot: RetainedArtifactReference | null;
  viewport?:
    | {
        width: number;
        height: number;
        visualWidth: number;
        visualHeight: number;
        deviceScaleFactor: number;
        maxTouchPoints: number;
      }
    | null
    | undefined;
  focusedRef: string | null;
  changedRegions: InteractionRect[];
  diagnostics: InteractionDiagnosticSummary;
  dialog: BrowserDialog | null;
  observedAt: string;
};

export type BrowserDiagnosticKind =
  | "console"
  | "page_error"
  | "failed_request"
  | "download"
  | "request";

export type BrowserDiagnosticEntry = {
  sequence: number;
  kind: BrowserDiagnosticKind;
  level: "debug" | "info" | "warning" | "error" | null;
  message: string;
  url: string | null;
  method: string | null;
  status: number | null;
  filename: string | null;
  occurredAt: string;
};

export type BrowserDiagnosticBatch = {
  browserSessionId: string;
  controllerGeneration: string;
  targetId: string;
  targetGeneration: string;
  entries: BrowserDiagnosticEntry[];
  cursor: number;
  truncated: boolean;
};

export type BrowserLocator =
  | { kind: "ref"; ref: string }
  | {
      kind: "role";
      role: string;
      name?: string | undefined;
      exact?: boolean | undefined;
    }
  | { kind: "label"; text: string; exact?: boolean | undefined }
  | { kind: "text"; text: string; exact?: boolean | undefined }
  | { kind: "placeholder"; text: string }
  | { kind: "test_id"; value: string }
  | { kind: "css"; selector: string };

export type BrowserPermission =
  | "geolocation"
  | "notifications"
  | "camera"
  | "microphone"
  | "midi"
  | "midi_sysex"
  | "sensors"
  | "idle_detection"
  | "local_fonts"
  | "window_management";

export type BrowserPermissionSetting = "granted" | "denied" | "prompt";

export type BrowserAction =
  | { type: "navigate"; url: string }
  | { type: "history"; direction: "back" | "forward" }
  | { type: "activate" }
  | {
      type: "viewport";
      width: number;
      height: number;
      mobile: boolean;
      deviceScaleFactor?: number | undefined;
      /** Fit a viewer panel without replacing an explicitly set viewport. */
      mode?: "fit" | undefined;
    }
  | { type: "viewport_reset" }
  | {
      type: "click";
      locator: BrowserLocator;
      button?: "left" | "right" | "middle" | undefined;
    }
  | { type: "double_click"; locator: BrowserLocator }
  | { type: "hover"; locator: BrowserLocator }
  | { type: "fill"; locator: BrowserLocator; value: string }
  | {
      type: "type";
      locator?: BrowserLocator | undefined;
      text: string;
      /** `keys` sends one key press per character (split one-time-code boxes). */
      mode?: "insert" | "keys" | undefined;
    }
  | { type: "press"; locator?: BrowserLocator | undefined; key: string }
  | { type: "select"; locator: BrowserLocator; values: string[] }
  | { type: "check"; locator: BrowserLocator; checked: boolean }
  | {
      type: "scroll";
      locator?: BrowserLocator | undefined;
      deltaX: number;
      deltaY: number;
    }
  | { type: "drag"; from: BrowserLocator; to: BrowserLocator }
  | {
      type: "pointer";
      action: "click" | "double_click" | "move" | "scroll" | "drag";
      x: number;
      y: number;
      endX?: number | undefined;
      endY?: number | undefined;
      deltaX?: number | undefined;
      deltaY?: number | undefined;
      button?: "left" | "right" | "middle" | undefined;
      clickCount?: 1 | 2 | undefined;
    }
  | {
      type: "handle_dialog";
      response: "accept" | "dismiss";
      promptText?: string | undefined;
    }
  | { type: "upload"; locator: BrowserLocator; workspaceFileIds: string[] }
  | {
      type: "clipboard";
      operation: "write" | "clear" | "copy" | "paste";
      text?: string | undefined;
      locator?: BrowserLocator | undefined;
      content?: "selection" | "value" | "text" | undefined;
    }
  | {
      type: "permission";
      permission: BrowserPermission;
      setting: BrowserPermissionSetting;
    }
  | {
      type: "wait";
      condition: "load" | "network_idle" | "visible" | "hidden";
      locator?: BrowserLocator | undefined;
      timeoutMs?: number | undefined;
    };

export type BrowserActionBatch = {
  type: "batch";
  actions: BrowserAction[];
  fenceEachAction?: true | undefined;
};

export type InteractionError = {
  code:
    | "resource_not_found"
    | "resource_unavailable"
    | "controller_stale"
    | "target_not_found"
    | "target_stale"
    | "observation_stale"
    | "document_stale"
    | "frame_stale"
    | "locator_not_found"
    | "locator_ambiguous"
    | "unsupported"
    | "permission_denied"
    | "machine_locked"
    | "capacity_exhausted"
    | "attempt_stale"
    | "operation_conflict"
    | "outcome_unknown"
    | "invalid_action"
    | "timeout"
    | "tab_not_responding"
    | "tab_crashed"
    | "controller_lost"
    | "driver_failed";
  message: string;
  retryable: boolean;
  details?: Record<string, InteractionJsonValue> | undefined;
};

export type InteractionOperationState =
  | "prepared"
  | "dispatched"
  | "completed"
  | "failed"
  | "outcome_unknown";

export type InteractionLifecycleOperationReceipt = {
  operationId: string;
  resourceKind: "browser_session" | "computer_session";
  resourceId: string;
  kind: "create" | "resume" | "suspend" | "end" | "publish";
  state: InteractionOperationState;
  replayed: boolean;
  error: InteractionError | null;
  createdAt: string;
  dispatchedAt: string | null;
  settledAt: string | null;
};

export type CreateBrowserSessionRequest = {
  operationId: string;
  sessionId: string;
  name?: string | undefined;
  initialUrl?: string | undefined;
  headless?: boolean | undefined;
  storageMode?: "private_profile" | "ephemeral_context" | undefined;
  engine?: "chromium" | "lightpanda" | undefined;
  placement?: InteractionPlacement | undefined;
  identityId?: string | undefined;
  baseRevisionId?: string | undefined;
  networkRouteId?: string | undefined;
  linkedComputerSessionId?: string | undefined;
};

export type BrowserSessionListResponse = {
  revision: number;
  sessions: BrowserSession[];
};

export type BrowserSessionMutationResponse = {
  session: BrowserSession;
  operation: InteractionLifecycleOperationReceipt;
  /** Present only on a create that launched the browser in this request. */
  initialView?:
    | { targets: BrowserTarget[]; observation: BrowserObservation; notice?: string | undefined }
    | undefined;
};

export type BrowserSessionLifecycleRequest = { operationId: string };

/** Why a browser's preserved working copy cannot be adopted as it is. */
export type BrowserWorkingCopyRefusal =
  | "unsupported_platform"
  | "unsupported_browser"
  | "browser_running"
  | "working_copy_invalid"
  | "receipt_not_adoptable"
  | "authority_changed"
  | "process_state_unknown"
  | "adoption_not_needed"
  | "adoption_unresolved";

/** One adoption of a copied working directory, as its controller recorded it. */
export type BrowserWorkingCopyAdoption = {
  operationId: string;
  browserSessionId: string;
  controllerGeneration: string;
  manifestDigest: string;
  phase:
    | "intent"
    | "copied"
    | "receipt"
    | "source_preserved"
    | "adopted"
    | "interrupted"
    | "failed"
    | "collision"
    | "reverting"
    | "reverted";
  failureCode: string | null;
  retainedDirectories: string[];
  createdAt: string;
  updatedAt: string;
};

/** Evidence about a browser's preserved working copy after its controller lost
 * it. Freshness is never machine-proven. */
export type BrowserWorkingCopyInspection = {
  browserSessionId: string;
  controllerGeneration: string;
  adoptable: boolean;
  refusal: BrowserWorkingCopyRefusal | null;
  explanation: string;
  /** `excluded` lists the controller-owned derived entries left out of the
   * copy (journal shared-memory indexes and the per-launch launcher folder). */
  manifest: { digest: string; entries: number; bytes: number; excluded: string[] } | null;
  platformSupported: boolean;
  profileIdentityMatches: boolean;
  profileInUse: boolean | null;
  receipt: {
    operationId: string;
    intent: "launch" | "suspend" | "retire" | "adopt";
    state: string;
    directoryLaunchAllowed: boolean;
    authorityMatches: boolean;
    launchedFromCheckpoint: boolean;
    adoption: { operationId: string; manifestDigest: string } | null;
  } | null;
  freshness: { status: "unknown"; latestCheckpointAt: string | null };
  activeAdoption: BrowserWorkingCopyAdoption | null;
};

export type BrowserWorkingCopyAdoptionRequest = { operationId: string; manifestDigest: string };

export type BrowserWorkingCopyAdoptionResponse = {
  inFlight: boolean;
  adoption: BrowserWorkingCopyAdoption | null;
  explanation: string;
};

export type BrowserOpenTargetRequest = { url?: string | undefined };

export type BrowserTargetListResponse = {
  browserSessionId: string;
  controllerGeneration: string;
  targets: BrowserTarget[];
};

export type InteractionFrameStreamAttachment<RelayKind extends 3 | 4 = 3 | 4> =
  | { kind: "direct_websocket"; url: string; protocols: string[] }
  | {
      kind: "relay";
      url: string;
      token: string;
      channel: {
        channelId: string;
        workspaceId: string;
        agentId: string;
        kind: RelayKind;
        port: number;
      };
    };

export type ComputerFrameStreamAttachment =
  | InteractionFrameStreamAttachment<4>
  | { kind: "direct_rfb"; url: string; protocols: string[]; inputAllowed: boolean };

export type BrowserSessionAttachment = {
  browserSessionId: string;
  controllerGeneration: string;
  targetId: string;
  stream: InteractionFrameStreamAttachment<3>;
  /** Negotiated from this attachment’s live controller, absent on older helpers. */
  fencedInputBatches?: true | undefined;
  focusedInputObservations?: true | undefined;
  expiresAt: string;
};

export type BrowserSessionAttachmentRequest = {
  targetId: string;
  expiresInSeconds?: number | undefined;
  stream?: BrowserFrameStreamOptions | undefined;
};

export type BrowserActionRequest = {
  operationId: string;
  targetId: string;
  /** Omit the three fences to act on the target's current state; the API reads
   * them from the live controller in the same request. */
  expectedTargetGeneration?: string | undefined;
  expectedDocumentGeneration?: string | null | undefined;
  expectedFrameId?: string | null | undefined;
  /** `input` is negotiated by focusedInputObservations on a live attachment.
   * It returns optional native-select metadata after a pointer click, and null
   * for ordinary input. Use full for agent observations. */
  observationMode?: "full" | "none" | "input" | undefined;
  action: BrowserAction | BrowserActionBatch;
};

export type BrowserActionReceipt = {
  protocolVersion: typeof INTERACTION_PROTOCOL_VERSION;
  operationId: string;
  browserSessionId: string;
  controllerGeneration: string;
  targetId: string;
  state: InteractionOperationState;
  dispatchedAt: string | null;
  settledAt: string | null;
  observation: BrowserObservation | null;
  error: InteractionError | null;
  /** Elements the action's locators resolved to, in dispatch order. */
  targets?: BrowserActionResolvedTarget[] | undefined;
  /** Per-action notes, such as a network_idle wait that ended on a page whose
   * network kept busy, or a completed action after which the page could not
   * be read; `message` says what happened in plain words. */
  notes?: BrowserActionNote[] | undefined;
};

export type BrowserActionNote = {
  actionIndex: number;
  kind: "network_busy" | "observation_unavailable";
  message: string;
};

export type BrowserActionResolvedTarget = {
  actionIndex: number;
  ref: string | null;
  role: string;
  name: string | null;
  /** Nearest dialog, landmark, menu or toolbar around the element. */
  container: { role: string; name: string | null } | null;
};

export type BrowserSessionHeartbeatResponse = {
  browserSessionId: string;
  controllerGeneration: string;
  alive: true;
};

export type ComputerSessionCapabilities = {
  semanticObservation: boolean;
  appDiscovery: boolean;
  appLaunch: boolean;
  windowCapture: boolean;
  screenCapture: boolean;
  semanticActions: boolean;
  pointerInput: boolean;
  /** Causal count-2 input requires its exact confirmed first operation. Absent means unsupported. */
  pointerClickContinuation?: boolean | undefined;
  keyboardInput: boolean;
  clipboard: boolean;
  backgroundActions: boolean;
  /** Raw window input stays in the background. Absent means foreground-only. */
  backgroundInput?: boolean | undefined;
  /** Accepts a ComputerActionBatch as one operation. Absent means unsupported. */
  actionBatches?: boolean | undefined;
  parallelApps: boolean;
  /** A focus action brings a target's window to the front. Absent means not
   * reported. */
  targetFocus?: boolean | undefined;
};

export type ComputerClipboard = {
  computerSessionId: string;
  controllerGeneration: string;
  text: string | null;
  truncated: boolean;
  observedAt: string;
};

export type ComputerSession = {
  id: string;
  accountId: string;
  workspaceId: string;
  name: string;
  lifecycle: InteractionLifecycle;
  placement: InteractionPlacement;
  controller: InteractionControllerBinding | null;
  platform: "linux" | "macos" | "windows" | null;
  adapter: string | null;
  seatId: string | null;
  displayId: string | null;
  capabilities: ComputerSessionCapabilities | null;
  associations: InteractionAssociation[];
  createdBySubjectId: string;
  createdAt: string;
  lastUsedAt: string;
  failureCode: string | null;
};

export type ComputerTarget = {
  id: string;
  computerSessionId: string;
  controllerGeneration: string;
  targetGeneration: string;
  kind: "app" | "window" | "screen";
  applicationId: string | null;
  processId: number | null;
  title: string;
  bounds: InteractionRect | null;
  focused: boolean;
  /** Present on a window the platform cannot capture or read while it is off
   * screen. */
  offScreen?: true | undefined;
  /** Present on the target this computer was last observed or acted on in,
   * which a call that omits targetId works in. */
  current?: true | undefined;
  /** Present when someone other than Opengeni (a person, or other software)
   * used this computer's keyboard, mouse or trackpad within the last minute,
   * as of the listing or observation that carries it: how many whole seconds
   * before it. Input Opengeni's computer sessions on this computer send does
   * not count. */
  personInputSecondsAgo?: number | undefined;
};

export type ComputerObservation = {
  protocolVersion: typeof INTERACTION_PROTOCOL_VERSION;
  observationId: string;
  computerSessionId: string;
  target: ComputerTarget;
  frameId: string | null;
  semantic: InteractionSemanticSnapshot | InteractionSemanticDiff | null;
  screenshot: RetainedArtifactReference | null;
  focusedRef: string | null;
  changedRegions: InteractionRect[];
  observedAt: string;
};

export type ComputerLocator =
  | { kind: "ref"; ref: string }
  | {
      kind: "role";
      role: string;
      name?: string | undefined;
      exact?: boolean | undefined;
    }
  | { kind: "label"; text: string; exact?: boolean | undefined }
  | { kind: "text"; text: string; exact?: boolean | undefined }
  | { kind: "identifier"; value: string };

export type ComputerAction =
  | {
      type: "semantic";
      locator: ComputerLocator;
      action:
        | "invoke"
        | "focus"
        | "set_value"
        | "increment"
        | "decrement"
        | "select"
        | "deselect"
        | "expand"
        | "collapse"
        | "show_menu"
        | "scroll_into_view";
      value?: string | number | boolean | undefined;
    }
  | {
      type: "pointer";
      frameId: string;
      action: "click" | "double_click" | "move" | "scroll" | "drag";
      x: number;
      y: number;
      endX?: number | undefined;
      endY?: number | undefined;
      deltaX?: number | undefined;
      deltaY?: number | undefined;
      button?: "left" | "right" | "middle" | undefined;
      /** Click only; 2 delivers one second click pair after a completed first click. */
      clickCount?: 1 | 2 | undefined;
      continuationOfOperationId?: string | undefined;
    }
  | { type: "keyboard"; action: "type" | "press"; value: string }
  | {
      type: "clipboard";
      operation: "write" | "clear" | "copy" | "paste";
      text?: string | undefined;
    }
  | { type: "focus"; targetId: string }
  | { type: "launch"; applicationId: string };

/** Semantic and keyboard actions run in order on one target as one operation,
 * stopping at the first failure; the receipt observes the target once, after
 * the last action. A batch stopped part way names how many actions completed
 * in its error's details (`batchActionsCompleted`). Send it only to a session
 * whose capabilities include actionBatches. */
export type ComputerActionBatch = {
  type: "batch";
  actions: Extract<ComputerAction, { type: "semantic" | "keyboard" }>[];
};

export type CreateComputerSessionRequest = {
  operationId: string;
  sessionId: string;
  name?: string | undefined;
  placement?: InteractionPlacement | undefined;
};

export type ComputerSessionListResponse = {
  revision: number;
  sessions: ComputerSession[];
};

export type ComputerSessionMutationResponse = {
  session: ComputerSession;
  operation: InteractionLifecycleOperationReceipt;
};

export type ComputerSessionLifecycleRequest = { operationId: string };

export type ComputerTargetListResponse = {
  computerSessionId: string;
  controllerGeneration: string;
  targets: ComputerTarget[];
};

export type InteractionFrameStreamOptions = {
  format?: "jpeg" | "png" | undefined;
  quality?: number | undefined;
  maxWidth?: number | undefined;
  maxHeight?: number | undefined;
  everyNthFrame?: number | undefined;
};

export type ComputerFrameStreamOptions = InteractionFrameStreamOptions;

export type ComputerSessionAttachment = {
  computerSessionId: string;
  controllerGeneration: string;
  targetId: string;
  /** Viewer posture when attached; actions still reauthorize the live source. */
  inputAllowed?: boolean | undefined;
  stream: ComputerFrameStreamAttachment;
  expiresAt: string;
};

/** Caller-specific hint only; every action still requires live authorization. */
export type ComputerSessionInputPosture = {
  computerSessionId: string;
  controllerGeneration: string;
  inputAllowed: boolean;
};

export type ComputerSessionAttachmentRequest = {
  targetId: string;
  expiresInSeconds?: number | undefined;
  stream?: ComputerFrameStreamOptions | undefined;
};

export type ComputerActionRequest = {
  operationId: string;
  targetId: string;
  expectedTargetGeneration: string;
  expectedObservationId: string | null;
  expectedFrameId: string | null;
  action: ComputerAction | ComputerActionBatch;
};

export type ComputerActionReceipt = {
  protocolVersion: typeof INTERACTION_PROTOCOL_VERSION;
  operationId: string;
  computerSessionId: string;
  controllerGeneration: string;
  targetId: string;
  state: InteractionOperationState;
  dispatchedAt: string | null;
  settledAt: string | null;
  observation: ComputerObservation | null;
  error: InteractionError | null;
  /** Actions that acted on an element of another role than the one named. */
  roleStandIns?: ComputerActionRoleStandIn[] | undefined;
  /** The action sent raw input (a click or a key press) that its driver
   * reported as delivered without any confirmation that the app acted on it. */
  unconfirmedInput?: true | undefined;
  /** The action wrote a value or typed text that its driver could not
   * confirm the app took: "not_committed" when the edit could not be ended or
   * the app replaced the value when it ended, "unproven" when nothing but the
   * field reading the value back shows the app took it. */
  valueCommit?: "not_committed" | "unproven" | undefined;
};

/** An action that named a button or link by role and name, when nothing of
 * that role had the name and the one element of the other of the two roles
 * with that exact name was used instead. */
export type ComputerActionRoleStandIn = {
  actionIndex: number;
  requestedRole: string;
  role: string;
  name: string;
};

export type ComputerSessionHeartbeatResponse = {
  computerSessionId: string;
  controllerGeneration: string;
  alive: true;
};

export type BrowserDiagnosticsOptions = {
  kinds?: BrowserDiagnosticKind[] | undefined;
  after?: number | undefined;
  limit?: number | undefined;
  signal?: AbortSignal | undefined;
};

/** The exact HTTP surface needed by the framework-free interaction client. */
export interface InteractionTransport {
  listNetworkRoutes(
    workspaceId: string,
    options?: NetworkRouteListOptions,
  ): Promise<NetworkRouteListResponse>;
  getNetworkRoute(
    workspaceId: string,
    networkRouteId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<NetworkRoute>;
  createNetworkRoute(
    workspaceId: string,
    request: CreateNetworkRouteRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<NetworkRouteMutationResponse>;
  updateNetworkRoute(
    workspaceId: string,
    networkRouteId: string,
    request: UpdateNetworkRouteRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<NetworkRouteMutationResponse>;
  listSiteAuthConnections(
    workspaceId: string,
    options?: SiteAuthConnectionListOptions,
  ): Promise<SiteAuthConnectionListResponse>;
  getSiteAuthConnection(
    workspaceId: string,
    siteAuthConnectionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<SiteAuthConnection>;
  createSiteAuthConnection(
    workspaceId: string,
    request: CreateSiteAuthConnectionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<SiteAuthConnectionMutationResponse>;
  updateSiteAuthConnection(
    workspaceId: string,
    siteAuthConnectionId: string,
    request: UpdateSiteAuthConnectionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<SiteAuthConnectionMutationResponse>;
  listAuthRuns(workspaceId: string, options?: AuthRunListOptions): Promise<AuthRunListResponse>;
  getAuthRun(
    workspaceId: string,
    authRunId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<AuthRun>;
  startBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    request: StartAuthRunRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<AuthRunMutationResponse>;
  reportBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: ReportAuthRunRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<AuthRunMutationResponse>;
  advanceExternalBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: ExternalAuthRunRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ExternalAuthRunResponse>;
  openExternalBrowserAuthFlow(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: ExternalAuthInteractiveRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ExternalAuthInteractiveResponse>;
  verifyBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: VerifyAuthRunRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<AuthRunMutationResponse>;
  listInteractionInterventions(
    workspaceId: string,
    options?: InteractionInterventionListOptions,
  ): Promise<InteractionInterventionListResponse>;
  getInteractionIntervention(
    workspaceId: string,
    interventionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<InteractionIntervention>;
  createInteractionIntervention(
    workspaceId: string,
    request: CreateInteractionInterventionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<InteractionInterventionMutationResponse>;
  resolveInteractionIntervention(
    workspaceId: string,
    interventionId: string,
    request: ResolveInteractionInterventionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<InteractionInterventionMutationResponse>;
  listAttachedBrowsers(
    workspaceId: string,
    options?: AttachedBrowserDeviceListOptions,
  ): Promise<AttachedBrowserDeviceListResponse>;
  getAttachedBrowser(
    workspaceId: string,
    deviceId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<AttachedBrowserDevice>;
  listBrowserIdentities(
    workspaceId: string,
    options?: BrowserIdentityListOptions,
  ): Promise<BrowserIdentityListResponse>;
  getBrowserIdentity(
    workspaceId: string,
    identityId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserIdentity>;
  createBrowserIdentity(
    workspaceId: string,
    request: CreateBrowserIdentityRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserIdentityMutationResponse>;
  updateBrowserIdentity(
    workspaceId: string,
    identityId: string,
    request: UpdateBrowserIdentityRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserIdentityMutationResponse>;
  listBrowserRevisions(
    workspaceId: string,
    identityId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserRevisionListResponse>;
  listBrowserSessions(
    workspaceId: string,
    options?: OpenGeniRequestOptions | InteractionSessionListOptions,
  ): Promise<BrowserSessionListResponse>;
  getBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserSession>;
  readBrowserClipboard(
    workspaceId: string,
    browserSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserClipboard>;
  listBrowserDownloads(
    workspaceId: string,
    browserSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserDownloadListResponse>;
  getBrowserDownload(
    workspaceId: string,
    browserSessionId: string,
    downloadId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserDownload>;
  saveBrowserDownload(
    workspaceId: string,
    browserSessionId: string,
    downloadId: string,
    request: BrowserDownloadSaveRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserDownloadSaveResponse>;
  createBrowserSession(
    workspaceId: string,
    request: CreateBrowserSessionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserSessionMutationResponse>;
  listBrowserTargets(
    workspaceId: string,
    browserSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserTargetListResponse>;
  openBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    request?: BrowserOpenTargetRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserObservation>;
  /** Optional for custom transports predating metadata-only tab opening. */
  openBrowserTargetWithInventory?(
    workspaceId: string,
    browserSessionId: string,
    request?: BrowserOpenTargetRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserTargetListResponse>;
  selectBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserObservation>;
  closeBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserTargetListResponse>;
  observeBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserObservation>;
  getBrowserTargetState(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserTargetState>;
  readBrowserDom(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    request: BrowserDomReadRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserDomReadResponse>;
  captureBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options?: OpenGeniRequestOptions,
    captureOptions?: BrowserScreenshotOptions,
  ): Promise<BrowserFrame>;
  actInBrowser(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserActionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserActionReceipt>;
  getBrowserActionReceipt(
    workspaceId: string,
    browserSessionId: string,
    operationId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserActionReceipt>;
  listBrowserDiagnostics(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options?: BrowserDiagnosticsOptions,
  ): Promise<BrowserDiagnosticBatch>;
  attachBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionAttachmentRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserSessionAttachment>;
  heartbeatBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserSessionHeartbeatResponse>;
  publishBrowserRevision(
    workspaceId: string,
    browserSessionId: string,
    request: PublishBrowserRevisionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<PublishBrowserRevisionResponse>;
  suspendBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserSessionMutationResponse>;
  resumeBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserSessionMutationResponse>;
  endBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<BrowserSessionMutationResponse>;
  listComputerSessions(
    workspaceId: string,
    options?: OpenGeniRequestOptions | InteractionSessionListOptions,
  ): Promise<ComputerSessionListResponse>;
  getComputerSession(
    workspaceId: string,
    computerSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerSession>;
  getComputerInputPosture?(
    workspaceId: string,
    computerSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerSessionInputPosture>;
  readComputerClipboard(
    workspaceId: string,
    computerSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerClipboard>;
  createComputerSession(
    workspaceId: string,
    request: CreateComputerSessionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerSessionMutationResponse>;
  listComputerTargets(
    workspaceId: string,
    computerSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerTargetListResponse>;
  observeComputerTarget(
    workspaceId: string,
    computerSessionId: string,
    targetId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerObservation>;
  captureComputerTarget(
    workspaceId: string,
    computerSessionId: string,
    targetId: string,
    options?: OpenGeniRequestOptions,
    captureOptions?: ComputerScreenshotOptions,
  ): Promise<ComputerFrame>;
  callNativeComputerTool?(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerNativeCallRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerNativeReceipt>;
  actInComputer(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerActionRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerActionReceipt>;
  getNativeComputerToolReceipt?(
    workspaceId: string,
    computerSessionId: string,
    operationId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerNativeReceipt>;
  getComputerActionReceipt(
    workspaceId: string,
    computerSessionId: string,
    operationId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerActionReceipt>;
  attachComputerSession(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerSessionAttachmentRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerSessionAttachment>;
  heartbeatComputerSession(
    workspaceId: string,
    computerSessionId: string,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerSessionHeartbeatResponse>;
  endComputerSession(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerSessionLifecycleRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ComputerSessionMutationResponse>;
}

/** @deprecated Use InteractionTransport. */
export type BrowserInteractionTransport = InteractionTransport;

export type BrowserIdentityListOptions = OpenGeniRequestOptions & {
  includeArchived?: boolean | undefined;
};

export type NetworkRouteListOptions = OpenGeniRequestOptions & {
  includeArchived?: boolean | undefined;
};

export type SiteAuthConnectionListOptions = OpenGeniRequestOptions & {
  includeArchived?: boolean | undefined;
};

export type AuthRunListOptions = OpenGeniRequestOptions & {
  browserSessionId?: string | undefined;
  siteAuthConnectionId?: string | undefined;
  includeSettled?: boolean | undefined;
};

export type InteractionInterventionListOptions = OpenGeniRequestOptions & {
  resourceKind?: "browser_session" | "computer_session" | undefined;
  resourceId?: string | undefined;
  includeSettled?: boolean | undefined;
};

export type AttachedBrowserDeviceListOptions = OpenGeniRequestOptions & {
  includeDisconnected?: boolean | undefined;
};

export type BrowserDownloadSaveOptions = OpenGeniRequestOptions & {
  operationId?: string | undefined;
  overwrite?: boolean | undefined;
};

export type CurrentOrOpenBrowserOptions = {
  workspaceId: string;
  associationSessionId: string;
  operationId?: string | undefined;
  name?: string | undefined;
  initialUrl?: string | undefined;
  headless?: boolean | undefined;
  storageMode?: "private_profile" | "ephemeral_context" | undefined;
  placement?: InteractionPlacement | undefined;
  identityId?: string | undefined;
  baseRevisionId?: string | undefined;
  networkRouteId?: string | undefined;
  linkedComputerSessionId?: string | undefined;
  signal?: AbortSignal | undefined;
};

export type CurrentOrOpenComputerOptions = {
  workspaceId: string;
  associationSessionId: string;
  operationId?: string | undefined;
  name?: string | undefined;
  placement?: InteractionPlacement | undefined;
  signal?: AbortSignal | undefined;
};

/** Framework-free resource facade over the public interaction HTTP API. */
export class OpenGeniInteractionClient {
  readonly attachedBrowsers: AttachedBrowserDeviceCollection;
  readonly authRuns: AuthRunCollection;
  readonly browsers: BrowserSessionCollection;
  readonly computers: ComputerSessionCollection;
  readonly identities: BrowserIdentityCollection;
  readonly interventions: InteractionInterventionCollection;
  readonly networkRoutes: NetworkRouteCollection;
  readonly siteAuthConnections: SiteAuthConnectionCollection;

  constructor(transport: BrowserInteractionTransport) {
    this.attachedBrowsers = new AttachedBrowserDeviceCollection(transport);
    this.authRuns = new AuthRunCollection(transport);
    this.browsers = new BrowserSessionCollection(transport);
    this.computers = new ComputerSessionCollection(transport);
    this.identities = new BrowserIdentityCollection(transport);
    this.interventions = new InteractionInterventionCollection(transport);
    this.networkRoutes = new NetworkRouteCollection(transport);
    this.siteAuthConnections = new SiteAuthConnectionCollection(transport);
  }
}

export class NetworkRouteCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(
    workspaceId: string,
    options: NetworkRouteListOptions = {},
  ): Promise<NetworkRouteListResponse> {
    return await this.transport.listNetworkRoutes(workspaceId, options);
  }

  route(workspaceId: string, networkRouteId: string): NetworkRouteResource {
    return new NetworkRouteResource(this.transport, workspaceId, networkRouteId);
  }

  async create(
    workspaceId: string,
    request: CreateNetworkRouteRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<NetworkRouteResource> {
    const response = await this.transport.createNetworkRoute(workspaceId, request, options);
    return this.route(workspaceId, response.route.id);
  }
}

export class NetworkRouteResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly id: string,
  ) {}

  async get(options: OpenGeniRequestOptions = {}): Promise<NetworkRoute> {
    return await this.transport.getNetworkRoute(this.workspaceId, this.id, options);
  }

  async update(
    request: UpdateNetworkRouteRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<NetworkRouteMutationResponse> {
    return await this.transport.updateNetworkRoute(this.workspaceId, this.id, request, options);
  }
}

export class SiteAuthConnectionCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(
    workspaceId: string,
    options: SiteAuthConnectionListOptions = {},
  ): Promise<SiteAuthConnectionListResponse> {
    return await this.transport.listSiteAuthConnections(workspaceId, options);
  }

  connection(workspaceId: string, connectionId: string): SiteAuthConnectionResource {
    return new SiteAuthConnectionResource(this.transport, workspaceId, connectionId);
  }

  async create(
    workspaceId: string,
    request: CreateSiteAuthConnectionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<SiteAuthConnectionResource> {
    const response = await this.transport.createSiteAuthConnection(workspaceId, request, options);
    return this.connection(workspaceId, response.connection.id);
  }
}

export class SiteAuthConnectionResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly id: string,
  ) {}

  async get(options: OpenGeniRequestOptions = {}): Promise<SiteAuthConnection> {
    return await this.transport.getSiteAuthConnection(this.workspaceId, this.id, options);
  }

  async update(
    request: UpdateSiteAuthConnectionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<SiteAuthConnectionMutationResponse> {
    return await this.transport.updateSiteAuthConnection(
      this.workspaceId,
      this.id,
      request,
      options,
    );
  }
}

export class AuthRunCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(workspaceId: string, options: AuthRunListOptions = {}): Promise<AuthRunListResponse> {
    return await this.transport.listAuthRuns(workspaceId, options);
  }

  async get(
    workspaceId: string,
    authRunId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRun> {
    return await this.transport.getAuthRun(workspaceId, authRunId, options);
  }

  run(workspaceId: string, browserSessionId: string, authRunId: string): AuthRunResource {
    return new AuthRunResource(this.transport, workspaceId, browserSessionId, authRunId);
  }
}

export class BrowserAuthRunCollection {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly browserSessionId: string,
  ) {}

  async list(
    options: Omit<AuthRunListOptions, "browserSessionId"> = {},
  ): Promise<AuthRunListResponse> {
    return await this.transport.listAuthRuns(this.workspaceId, {
      ...options,
      browserSessionId: this.browserSessionId,
    });
  }

  run(authRunId: string): AuthRunResource {
    return new AuthRunResource(this.transport, this.workspaceId, this.browserSessionId, authRunId);
  }

  async start(
    request: StartAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRunResource> {
    const response = await this.transport.startBrowserAuthRun(
      this.workspaceId,
      this.browserSessionId,
      request,
      options,
    );
    return this.run(response.run.id);
  }
}

export class AuthRunResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly browserSessionId: string,
    readonly id: string,
  ) {}

  async get(options: OpenGeniRequestOptions = {}): Promise<AuthRun> {
    const run = await this.transport.getAuthRun(this.workspaceId, this.id, options);
    if (run.browserSessionId !== this.browserSessionId) {
      throw new Error("AuthRun belongs to another BrowserSession");
    }
    return run;
  }

  async report(
    request: ReportAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRunMutationResponse> {
    return await this.transport.reportBrowserAuthRun(
      this.workspaceId,
      this.browserSessionId,
      this.id,
      request,
      options,
    );
  }

  async advanceExternal(
    request: ExternalAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ExternalAuthRunResponse> {
    return await this.transport.advanceExternalBrowserAuthRun(
      this.workspaceId,
      this.browserSessionId,
      this.id,
      request,
      options,
    );
  }

  /** Human-session helper. Hosted provider URLs never appear in model tools. */
  async openExternalFlow(
    request: ExternalAuthInteractiveRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ExternalAuthInteractiveResponse> {
    return await this.transport.openExternalBrowserAuthFlow(
      this.workspaceId,
      this.browserSessionId,
      this.id,
      request,
      options,
    );
  }

  async verify(
    request: VerifyAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRunMutationResponse> {
    return await this.transport.verifyBrowserAuthRun(
      this.workspaceId,
      this.browserSessionId,
      this.id,
      request,
      options,
    );
  }
}

export class InteractionInterventionCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(
    workspaceId: string,
    options: InteractionInterventionListOptions = {},
  ): Promise<InteractionInterventionListResponse> {
    return await this.transport.listInteractionInterventions(workspaceId, options);
  }

  intervention(workspaceId: string, interventionId: string): InteractionInterventionResource {
    return new InteractionInterventionResource(this.transport, workspaceId, interventionId);
  }

  async create(
    workspaceId: string,
    request: CreateInteractionInterventionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<InteractionInterventionResource> {
    const response = await this.transport.createInteractionIntervention(
      workspaceId,
      request,
      options,
    );
    return this.intervention(workspaceId, response.intervention.id);
  }
}

export class InteractionInterventionResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly id: string,
  ) {}

  async get(options: OpenGeniRequestOptions = {}): Promise<InteractionIntervention> {
    return await this.transport.getInteractionIntervention(this.workspaceId, this.id, options);
  }

  async resolve(
    request: ResolveInteractionInterventionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<InteractionInterventionMutationResponse> {
    return await this.transport.resolveInteractionIntervention(
      this.workspaceId,
      this.id,
      request,
      options,
    );
  }
}

export class AttachedBrowserDeviceCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(
    workspaceId: string,
    options: AttachedBrowserDeviceListOptions = {},
  ): Promise<AttachedBrowserDeviceListResponse> {
    return await this.transport.listAttachedBrowsers(workspaceId, options);
  }

  device(workspaceId: string, deviceId: string): AttachedBrowserDeviceResource {
    return new AttachedBrowserDeviceResource(this.transport, workspaceId, deviceId);
  }
}

export class AttachedBrowserDeviceResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly id: string,
  ) {}

  async get(options: OpenGeniRequestOptions = {}): Promise<AttachedBrowserDevice> {
    return await this.transport.getAttachedBrowser(this.workspaceId, this.id, options);
  }
}

export class BrowserIdentityCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(
    workspaceId: string,
    options: BrowserIdentityListOptions = {},
  ): Promise<BrowserIdentityListResponse> {
    return await this.transport.listBrowserIdentities(workspaceId, options);
  }

  identity(workspaceId: string, identityId: string): BrowserIdentityResource {
    return new BrowserIdentityResource(this.transport, workspaceId, identityId);
  }

  async create(
    workspaceId: string,
    request: CreateBrowserIdentityRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserIdentityResource> {
    const response = await this.transport.createBrowserIdentity(workspaceId, request, options);
    return this.identity(workspaceId, response.identity.id);
  }
}

export class BrowserIdentityResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly id: string,
  ) {}

  async get(options: OpenGeniRequestOptions = {}): Promise<BrowserIdentity> {
    return await this.transport.getBrowserIdentity(this.workspaceId, this.id, options);
  }

  async revisions(options: OpenGeniRequestOptions = {}): Promise<BrowserRevisionListResponse> {
    return await this.transport.listBrowserRevisions(this.workspaceId, this.id, options);
  }

  async update(
    request: UpdateBrowserIdentityRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserIdentityMutationResponse> {
    return await this.transport.updateBrowserIdentity(this.workspaceId, this.id, request, options);
  }
}

export class BrowserSessionCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(
    workspaceId: string,
    options: OpenGeniRequestOptions | InteractionSessionListOptions = {},
  ): Promise<BrowserSessionListResponse> {
    return await this.transport.listBrowserSessions(workspaceId, options);
  }

  session(workspaceId: string, browserSessionId: string): BrowserSessionResource {
    return new BrowserSessionResource(this.transport, workspaceId, browserSessionId);
  }

  async open(
    workspaceId: string,
    request: CreateBrowserSessionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionResource> {
    const response = await this.transport.createBrowserSession(workspaceId, request, options);
    return this.session(workspaceId, response.session.id);
  }

  async currentOrOpen(options: CurrentOrOpenBrowserOptions): Promise<BrowserSessionResource> {
    const requestOptions = options.signal ? { signal: options.signal } : {};
    const listed = await this.list(options.workspaceId, requestOptions);
    const current = newestRelevantBrowser(
      listed.sessions.filter(
        (session) =>
          browserSessionStorageMode(session) === (options.storageMode ?? "private_profile"),
      ),
      options.associationSessionId,
    );
    if (current) {
      const resource = this.session(options.workspaceId, current.id);
      if (current.lifecycle === "suspended") {
        await resource.resume(
          { operationId: options.operationId ?? crypto.randomUUID() },
          requestOptions,
        );
      }
      return resource;
    }
    return await this.open(
      options.workspaceId,
      {
        operationId: options.operationId ?? crypto.randomUUID(),
        sessionId: options.associationSessionId,
        ...(options.name !== undefined ? { name: options.name } : {}),
        ...(options.initialUrl !== undefined ? { initialUrl: options.initialUrl } : {}),
        ...(options.headless !== undefined ? { headless: options.headless } : {}),
        ...(options.storageMode !== undefined ? { storageMode: options.storageMode } : {}),
        ...(options.placement !== undefined ? { placement: options.placement } : {}),
        ...(options.identityId !== undefined ? { identityId: options.identityId } : {}),
        ...(options.baseRevisionId !== undefined ? { baseRevisionId: options.baseRevisionId } : {}),
        ...(options.networkRouteId !== undefined ? { networkRouteId: options.networkRouteId } : {}),
        ...(options.linkedComputerSessionId !== undefined
          ? { linkedComputerSessionId: options.linkedComputerSessionId }
          : {}),
      },
      requestOptions,
    );
  }
}

export class BrowserSessionResource {
  readonly auth: BrowserAuthRunCollection;
  readonly clipboard: BrowserClipboardResource;
  readonly downloads: BrowserDownloadCollection;
  readonly tabs: BrowserTargetCollection;
  /** Alias for hosts that prefer the protocol term. */
  readonly targets: BrowserTargetCollection;

  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly id: string,
  ) {
    this.auth = new BrowserAuthRunCollection(transport, workspaceId, id);
    this.clipboard = new BrowserClipboardResource(transport, workspaceId, id);
    this.downloads = new BrowserDownloadCollection(transport, workspaceId, id);
    this.tabs = new BrowserTargetCollection(transport, workspaceId, id);
    this.targets = this.tabs;
  }

  async get(options: OpenGeniRequestOptions = {}): Promise<BrowserSession> {
    return await this.transport.getBrowserSession(this.workspaceId, this.id, options);
  }

  async observe(
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserObservation> {
    return await this.transport.observeBrowserTarget(this.workspaceId, this.id, targetId, options);
  }

  async targetState(
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserTargetState> {
    return await this.transport.getBrowserTargetState(this.workspaceId, this.id, targetId, options);
  }

  async readDom(
    targetId: string,
    request: BrowserDomReadRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserDomReadResponse> {
    return await this.transport.readBrowserDom(
      this.workspaceId,
      this.id,
      targetId,
      request,
      options,
    );
  }

  async capture(
    targetId: string,
    options: OpenGeniRequestOptions = {},
    captureOptions: BrowserScreenshotOptions = {},
  ): Promise<BrowserFrame> {
    return await this.transport.captureBrowserTarget(
      this.workspaceId,
      this.id,
      targetId,
      options,
      captureOptions,
    );
  }

  async screenshot(
    targetId: string,
    captureOptions: BrowserScreenshotOptions = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserFrame> {
    return await this.capture(targetId, options, captureOptions);
  }

  async act(
    request: BrowserActionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserActionReceipt> {
    return await this.transport.actInBrowser(this.workspaceId, this.id, request, options);
  }

  async receipt(
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserActionReceipt> {
    return await this.transport.getBrowserActionReceipt(
      this.workspaceId,
      this.id,
      operationId,
      options,
    );
  }

  async diagnostics(
    targetId: string,
    options: BrowserDiagnosticsOptions = {},
  ): Promise<BrowserDiagnosticBatch> {
    return await this.transport.listBrowserDiagnostics(
      this.workspaceId,
      this.id,
      targetId,
      options,
    );
  }

  async attach(
    request: BrowserSessionAttachmentRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionAttachment> {
    return await this.transport.attachBrowserSession(this.workspaceId, this.id, request, options);
  }

  async heartbeat(options: OpenGeniRequestOptions = {}): Promise<BrowserSessionHeartbeatResponse> {
    return await this.transport.heartbeatBrowserSession(this.workspaceId, this.id, options);
  }

  async publishRevision(
    request: PublishBrowserRevisionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<PublishBrowserRevisionResponse> {
    return await this.transport.publishBrowserRevision(this.workspaceId, this.id, request, options);
  }

  async suspend(
    request: BrowserSessionLifecycleRequest = {
      operationId: crypto.randomUUID(),
    },
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionMutationResponse> {
    return await this.transport.suspendBrowserSession(this.workspaceId, this.id, request, options);
  }

  async resume(
    request: BrowserSessionLifecycleRequest = {
      operationId: crypto.randomUUID(),
    },
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionMutationResponse> {
    return await this.transport.resumeBrowserSession(this.workspaceId, this.id, request, options);
  }

  async end(
    request: BrowserSessionLifecycleRequest = {
      operationId: crypto.randomUUID(),
    },
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionMutationResponse> {
    return await this.transport.endBrowserSession(this.workspaceId, this.id, request, options);
  }
}

export class BrowserClipboardResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly browserSessionId: string,
  ) {}

  async read(options: OpenGeniRequestOptions = {}): Promise<BrowserClipboard> {
    const clipboard = await this.transport.readBrowserClipboard(
      this.workspaceId,
      this.browserSessionId,
      options,
    );
    if (clipboard.browserSessionId !== this.browserSessionId) {
      throw new Error("Browser clipboard belongs to another BrowserSession");
    }
    return clipboard;
  }
}

export class BrowserDownloadCollection {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly browserSessionId: string,
  ) {}

  async list(options: OpenGeniRequestOptions = {}): Promise<BrowserDownloadListResponse> {
    return await this.transport.listBrowserDownloads(
      this.workspaceId,
      this.browserSessionId,
      options,
    );
  }

  download(downloadId: string): BrowserDownloadResource {
    return new BrowserDownloadResource(
      this.transport,
      this.workspaceId,
      this.browserSessionId,
      downloadId,
    );
  }
}

export class BrowserDownloadResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly browserSessionId: string,
    readonly id: string,
  ) {}

  async get(options: OpenGeniRequestOptions = {}): Promise<BrowserDownload> {
    const download = await this.transport.getBrowserDownload(
      this.workspaceId,
      this.browserSessionId,
      this.id,
      options,
    );
    if (download.browserSessionId !== this.browserSessionId) {
      throw new Error("BrowserDownload belongs to another BrowserSession");
    }
    return download;
  }

  /** Publish this exact private browser download into the source session's
   * workspace. Pass an operationId when the caller needs retry identity across
   * process boundaries; otherwise one is generated for this call. */
  async saveToWorkspace(
    destinationPath: string,
    options: BrowserDownloadSaveOptions = {},
  ): Promise<BrowserDownloadSaveResponse> {
    const { operationId = crypto.randomUUID(), overwrite = false, ...requestOptions } = options;
    const response = await this.transport.saveBrowserDownload(
      this.workspaceId,
      this.browserSessionId,
      this.id,
      { operationId, destinationPath, overwrite },
      requestOptions,
    );
    if (
      response.download.id !== this.id ||
      response.download.browserSessionId !== this.browserSessionId
    ) {
      throw new Error("BrowserDownload save returned another resource");
    }
    return response;
  }
}

export class BrowserTargetCollection {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    private readonly workspaceId: string,
    private readonly browserSessionId: string,
  ) {}

  async list(options: OpenGeniRequestOptions = {}): Promise<BrowserTargetListResponse> {
    return await this.transport.listBrowserTargets(
      this.workspaceId,
      this.browserSessionId,
      options,
    );
  }

  async open(url?: string, options: OpenGeniRequestOptions = {}): Promise<BrowserObservation> {
    return await this.transport.openBrowserTarget(
      this.workspaceId,
      this.browserSessionId,
      url === undefined ? {} : { url },
      options,
    );
  }

  async select(
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserObservation> {
    return await this.transport.selectBrowserTarget(
      this.workspaceId,
      this.browserSessionId,
      targetId,
      options,
    );
  }

  async close(
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserTargetListResponse> {
    return await this.transport.closeBrowserTarget(
      this.workspaceId,
      this.browserSessionId,
      targetId,
      options,
    );
  }
}

export class ComputerSessionCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(
    workspaceId: string,
    options: OpenGeniRequestOptions | InteractionSessionListOptions = {},
  ): Promise<ComputerSessionListResponse> {
    return await this.transport.listComputerSessions(workspaceId, options);
  }

  session(workspaceId: string, computerSessionId: string): ComputerSessionResource {
    return new ComputerSessionResource(this.transport, workspaceId, computerSessionId);
  }

  async open(
    workspaceId: string,
    request: CreateComputerSessionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionResource> {
    const response = await this.transport.createComputerSession(workspaceId, request, options);
    return this.session(workspaceId, response.session.id);
  }

  async currentOrOpen(options: CurrentOrOpenComputerOptions): Promise<ComputerSessionResource> {
    const requestOptions = options.signal ? { signal: options.signal } : {};
    const listed = await this.list(options.workspaceId, requestOptions);
    const current = newestRelevantComputer(listed.sessions, options.associationSessionId);
    if (current) {
      return this.session(options.workspaceId, current.id);
    }
    return await this.open(
      options.workspaceId,
      {
        operationId: options.operationId ?? crypto.randomUUID(),
        sessionId: options.associationSessionId,
        ...(options.name !== undefined ? { name: options.name } : {}),
        ...(options.placement !== undefined ? { placement: options.placement } : {}),
      },
      requestOptions,
    );
  }
}

export class ComputerSessionResource {
  readonly targets: ComputerTargetCollection;
  /** Native application/window targets are also the public app collection. */
  readonly apps: ComputerTargetCollection;
  readonly clipboard: ComputerClipboardResource;

  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly id: string,
  ) {
    this.targets = new ComputerTargetCollection(transport, workspaceId, id);
    this.apps = this.targets;
    this.clipboard = new ComputerClipboardResource(transport, workspaceId, id);
  }

  async get(options: OpenGeniRequestOptions = {}): Promise<ComputerSession> {
    return await this.transport.getComputerSession(this.workspaceId, this.id, options);
  }

  async observe(
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerObservation> {
    return await this.transport.observeComputerTarget(this.workspaceId, this.id, targetId, options);
  }

  async capture(
    targetId: string,
    options: OpenGeniRequestOptions = {},
    captureOptions: ComputerScreenshotOptions = {},
  ): Promise<ComputerFrame> {
    return await this.transport.captureComputerTarget(
      this.workspaceId,
      this.id,
      targetId,
      options,
      captureOptions,
    );
  }

  async callNativeTool(
    request: ComputerNativeCallRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerNativeReceipt> {
    if (!this.transport.callNativeComputerTool)
      throw new Error("Native CUA tools require a current interaction transport");
    return await this.transport.callNativeComputerTool(this.workspaceId, this.id, request, options);
  }

  async act(
    request: ComputerActionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerActionReceipt> {
    return await this.transport.actInComputer(this.workspaceId, this.id, request, options);
  }

  async nativeReceipt(
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerNativeReceipt> {
    if (!this.transport.getNativeComputerToolReceipt)
      throw new Error("Native CUA receipts require a current interaction transport");
    return await this.transport.getNativeComputerToolReceipt(
      this.workspaceId,
      this.id,
      operationId,
      options,
    );
  }

  async receipt(
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerActionReceipt> {
    return await this.transport.getComputerActionReceipt(
      this.workspaceId,
      this.id,
      operationId,
      options,
    );
  }

  async attach(
    request: ComputerSessionAttachmentRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionAttachment> {
    return await this.transport.attachComputerSession(this.workspaceId, this.id, request, options);
  }

  async inputPosture(options: OpenGeniRequestOptions = {}): Promise<ComputerSessionInputPosture> {
    if (!this.transport.getComputerInputPosture) {
      throw new Error("Computer input posture requires a current interaction transport.");
    }
    return await this.transport.getComputerInputPosture(this.workspaceId, this.id, options);
  }

  async heartbeat(options: OpenGeniRequestOptions = {}): Promise<ComputerSessionHeartbeatResponse> {
    return await this.transport.heartbeatComputerSession(this.workspaceId, this.id, options);
  }

  async end(
    request: ComputerSessionLifecycleRequest = { operationId: crypto.randomUUID() },
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionMutationResponse> {
    return await this.transport.endComputerSession(this.workspaceId, this.id, request, options);
  }
}

export class ComputerClipboardResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly computerSessionId: string,
  ) {}

  async read(options: OpenGeniRequestOptions = {}): Promise<ComputerClipboard> {
    const clipboard = await this.transport.readComputerClipboard(
      this.workspaceId,
      this.computerSessionId,
      options,
    );
    if (clipboard.computerSessionId !== this.computerSessionId) {
      throw new Error("Computer clipboard belongs to another ComputerSession");
    }
    return clipboard;
  }
}

export class ComputerTargetCollection {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    private readonly workspaceId: string,
    private readonly computerSessionId: string,
  ) {}

  async list(options: OpenGeniRequestOptions = {}): Promise<ComputerTargetListResponse> {
    return await this.transport.listComputerTargets(
      this.workspaceId,
      this.computerSessionId,
      options,
    );
  }
}

export type BrowserFrameMetadata = {
  frameId: string;
  browserSessionId: string;
  controllerGeneration: string;
  targetId: string;
  targetGeneration: string;
  documentGeneration: string;
  sequence: number;
  mediaType: "image/jpeg" | "image/png";
  width: number;
  height: number;
  deviceScaleFactor: number;
  scrollX: number;
  scrollY: number;
  capturedAt: string;
};

export type BrowserFrame = BrowserFrameMetadata & {
  data: Uint8Array;
  /**
   * Set when a full-page capture could not keep the space of some scrollbars
   * (horizontal ones, or ones inside shadow trees), so content beside them
   * may be offset by up to a scrollbar's width.
   */
  inexactScrollbars?: true;
  /**
   * Set when a full-page capture left out content the page scrolls inside its
   * own areas (an app's main pane, a table): the most CSS px that one such
   * area holds below what it shows.
   */
  hiddenScrolledHeight?: number;
};

export type BrowserScreenshotOptions = {
  /** Capture the document content instead of the visible viewport. */
  fullPage?: boolean;
  format?: "jpeg" | "png";
  /** JPEG quality, from 1 to 100. Ignored for PNG. */
  quality?: number;
};

export type ComputerFrameMetadata = {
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
  /** On a zoomed frame: the rectangle it shows, in the pixels of the
   *  `regionFrame` screenshot it was measured on. Its own pixels are
   *  `width`x`height`. */
  region?: ComputerFrameRegion;
  /** On a zoomed frame: the size of the screenshot `region` is measured in. */
  regionFrame?: ComputerFrameSize;
};

export type ComputerFrame = ComputerFrameMetadata & { data: Uint8Array };

/** A rectangle in the pixels of a screenshot of a target. */
export type ComputerFrameRegion = { x: number; y: number; width: number; height: number };

/** The pixel size of a screenshot of a target. */
export type ComputerFrameSize = { width: number; height: number };

export type ComputerScreenshotOptions = {
  /** Zoom: capture only this rectangle of a screenshot of the target, at up to
   *  the target's full resolution. The result is its own frame; pointer
   *  actions on it use its pixels. A server without zoom ignores it and
   *  returns the regular screenshot, whose metadata then has no `region`. */
  region?: ComputerFrameRegion;
  /** The size of the screenshot `region` was measured on. Defaults to the
   *  regular screenshot (the target fitted within 1024x768). */
  regionFrame?: ComputerFrameSize;
};

export type BrowserFrameStreamOptions = InteractionFrameStreamOptions;

/** Convert a short-lived HTTP attachment URL into its browser WebSocket URL. */
export function browserFrameSocketUrl(
  attachment: BrowserSessionAttachment,
  options: BrowserFrameStreamOptions = {},
): string {
  if (attachment.stream.kind !== "direct_websocket") {
    throw new Error("relay browser attachments are opened through the relay protocol");
  }
  const url = new URL(attachment.stream.url);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("browser frame attachment did not contain an HTTP or WebSocket URL");
  }
  upgradeMixedContentWebSocket(url);
  if (options.format !== undefined) url.searchParams.set("format", options.format);
  setBoundedIntegerQuery(url, "quality", options.quality, 1, 100);
  setBoundedIntegerQuery(url, "maxWidth", options.maxWidth, 1, 4_096);
  setBoundedIntegerQuery(url, "maxHeight", options.maxHeight, 1, 4_096);
  setBoundedIntegerQuery(url, "everyNthFrame", options.everyNthFrame, 1, 60);
  return url.toString();
}

/** Convert a direct ComputerSession attachment into its WebSocket URL. */
export function computerFrameSocketUrl(
  attachment: ComputerSessionAttachment,
  options: ComputerFrameStreamOptions = {},
): string {
  if (attachment.stream.kind !== "direct_websocket") {
    throw new Error("relay computer attachments are opened through the relay protocol");
  }
  const url = new URL(attachment.stream.url);
  if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("computer frame attachment did not contain an HTTP or WebSocket URL");
  }
  upgradeMixedContentWebSocket(url);
  if (options.format !== undefined) url.searchParams.set("format", options.format);
  setBoundedIntegerQuery(url, "quality", options.quality, 1, 100);
  setBoundedIntegerQuery(url, "maxWidth", options.maxWidth, 1, 4_096);
  setBoundedIntegerQuery(url, "maxHeight", options.maxHeight, 1, 4_096);
  setBoundedIntegerQuery(url, "everyNthFrame", options.everyNthFrame, 1, 60);
  return url.toString();
}

/** Decode one bounded binary frame message from the placement controller. */
export function decodeBrowserFrameMessage(message: ArrayBuffer | Uint8Array): BrowserFrame {
  const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
  if (
    bytes.byteLength < 5 ||
    bytes.byteLength > 4 + BROWSER_CONTROL_MAX_FRAME_HEADER_BYTES + BROWSER_FRAME_MAX_BYTES
  ) {
    throw new Error("browser frame message is truncated or too large");
  }
  const metadataLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    0,
    false,
  );
  if (
    metadataLength < 1 ||
    metadataLength > BROWSER_CONTROL_MAX_FRAME_HEADER_BYTES ||
    metadataLength + 4 >= bytes.byteLength
  ) {
    throw new Error("browser frame metadata length is invalid");
  }
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(4, 4 + metadataLength)),
    );
  } catch {
    throw new Error("browser frame metadata is invalid JSON");
  }
  const metadata = parseBrowserFrameMetadata(value);
  const data = bytes.slice(4 + metadataLength);
  if (data.byteLength < 1 || data.byteLength > BROWSER_FRAME_MAX_BYTES) {
    throw new Error("browser frame image is empty or too large");
  }
  const dimensions = imageDimensions(data, metadata.mediaType);
  if (dimensions.width !== metadata.width || dimensions.height !== metadata.height) {
    throw new Error("browser frame image dimensions do not match metadata");
  }
  return { ...metadata, data };
}

/** Decode and authenticate one bounded ComputerSession frame. Computer frames
 * carry a content digest because native capture adapters may cross process and
 * relay boundaries before reaching the SDK. */
export async function decodeComputerFrameMessage(
  message: ArrayBuffer | Uint8Array,
): Promise<ComputerFrame> {
  const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
  if (
    bytes.byteLength < 5 ||
    bytes.byteLength > 4 + BROWSER_CONTROL_MAX_FRAME_HEADER_BYTES + BROWSER_FRAME_MAX_BYTES
  ) {
    throw new Error("computer frame message is truncated or too large");
  }
  const metadataLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    0,
    false,
  );
  if (
    metadataLength < 1 ||
    metadataLength > BROWSER_CONTROL_MAX_FRAME_HEADER_BYTES ||
    metadataLength + 4 >= bytes.byteLength
  ) {
    throw new Error("computer frame metadata length is invalid");
  }
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(4, 4 + metadataLength)),
    );
  } catch {
    throw new Error("computer frame metadata is invalid JSON");
  }
  const metadata = parseComputerFrameMetadata(value);
  const data = bytes.slice(4 + metadataLength);
  if (data.byteLength < 1 || data.byteLength > BROWSER_FRAME_MAX_BYTES) {
    throw new Error("computer frame image is empty or too large");
  }
  const dimensions = imageDimensions(data, metadata.mediaType);
  if (dimensions.width !== metadata.width || dimensions.height !== metadata.height) {
    throw new Error("computer frame image dimensions do not match metadata");
  }
  if ((await sha256Hex(data)) !== metadata.sha256) {
    throw new Error("computer frame digest does not match image");
  }
  return { ...metadata, data };
}

export function parseBrowserFrameMetadata(value: unknown): BrowserFrameMetadata {
  if (!isRecord(value)) throw new Error("browser frame metadata is invalid");
  const allowed = new Set([
    "frameId",
    "browserSessionId",
    "controllerGeneration",
    "targetId",
    "targetGeneration",
    "documentGeneration",
    "sequence",
    "mediaType",
    "width",
    "height",
    "deviceScaleFactor",
    "scrollX",
    "scrollY",
    "capturedAt",
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new Error("browser frame metadata contains unknown fields");
  }
  const strings = [
    "frameId",
    "browserSessionId",
    "controllerGeneration",
    "targetId",
    "targetGeneration",
    "documentGeneration",
    "mediaType",
    "capturedAt",
  ] as const;
  for (const key of strings) {
    const item = value[key];
    const max = key === "targetId" ? 512 : key === "capturedAt" ? 128 : 256;
    if (typeof item !== "string" || item.length < 1 || utf8Bytes(item) > max) {
      throw new Error("browser frame metadata is invalid");
    }
  }
  const numbers = [
    "sequence",
    "width",
    "height",
    "deviceScaleFactor",
    "scrollX",
    "scrollY",
  ] as const;
  for (const key of numbers) {
    if (typeof value[key] !== "number" || !Number.isFinite(value[key])) {
      throw new Error("browser frame metadata is invalid");
    }
  }
  const metadata = value as unknown as BrowserFrameMetadata;
  if (
    !Number.isSafeInteger(metadata.sequence) ||
    metadata.sequence < 0 ||
    !Number.isSafeInteger(metadata.width) ||
    !Number.isSafeInteger(metadata.height)
  ) {
    throw new Error("browser frame metadata integers are invalid");
  }
  assertImageDimensions(metadata.width, metadata.height);
  if (
    metadata.deviceScaleFactor <= 0 ||
    metadata.deviceScaleFactor > 16 ||
    Math.abs(metadata.scrollX) > 1_000_000_000 ||
    Math.abs(metadata.scrollY) > 1_000_000_000
  ) {
    throw new Error("browser frame geometry metadata is invalid");
  }
  if (metadata.mediaType !== "image/jpeg" && metadata.mediaType !== "image/png") {
    throw new Error("browser frame media type is invalid");
  }
  if (!isUuid(metadata.browserSessionId)) throw new Error("browser frame session id is invalid");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(metadata.controllerGeneration)) {
    throw new Error("browser frame controller generation is invalid");
  }
  if (!Number.isFinite(new Date(metadata.capturedAt).valueOf())) {
    throw new Error("browser frame timestamp is invalid");
  }
  return metadata;
}

export function parseComputerFrameMetadata(value: unknown): ComputerFrameMetadata {
  if (!isRecord(value)) throw new Error("computer frame metadata is invalid");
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
    "region",
    "regionFrame",
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new Error("computer frame metadata contains unknown fields");
  }
  const strings = [
    "frameId",
    "computerSessionId",
    "controllerGeneration",
    "targetId",
    "targetGeneration",
    "mediaType",
    "capturedAt",
    "sha256",
  ] as const;
  for (const key of strings) {
    const item = value[key];
    const max = key === "targetId" ? 512 : key === "capturedAt" ? 128 : 256;
    if (typeof item !== "string" || item.length < 1 || utf8Bytes(item) > max) {
      throw new Error("computer frame metadata is invalid");
    }
  }
  const metadata = value as unknown as ComputerFrameMetadata;
  if (
    !Number.isSafeInteger(metadata.sequence) ||
    metadata.sequence < 0 ||
    !Number.isSafeInteger(metadata.width) ||
    !Number.isSafeInteger(metadata.height)
  ) {
    throw new Error("computer frame metadata integers are invalid");
  }
  assertImageDimensions(metadata.width, metadata.height);
  if (metadata.mediaType !== "image/jpeg" && metadata.mediaType !== "image/png") {
    throw new Error("computer frame media type is invalid");
  }
  if (!isUuid(metadata.computerSessionId)) {
    throw new Error("computer frame session id is invalid");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(metadata.controllerGeneration)) {
    throw new Error("computer frame controller generation is invalid");
  }
  if (!Number.isFinite(new Date(metadata.capturedAt).valueOf())) {
    throw new Error("computer frame timestamp is invalid");
  }
  if (!/^[0-9a-f]{64}$/u.test(metadata.sha256)) {
    throw new Error("computer frame digest is invalid");
  }
  if (metadata.region !== undefined && !isComputerFrameRegion(metadata.region)) {
    throw new Error("computer frame region is invalid");
  }
  if (metadata.regionFrame !== undefined && !isComputerFrameSize(metadata.regionFrame)) {
    throw new Error("computer frame region size is invalid");
  }
  return metadata;
}

function isComputerFrameSize(value: unknown): value is ComputerFrameSize {
  if (!isRecord(value)) return false;
  return (
    Object.keys(value).length === 2 &&
    (["width", "height"] as const).every(
      (key) => typeof value[key] === "number" && Number.isSafeInteger(value[key]) && value[key] > 0,
    )
  );
}

function isComputerFrameRegion(value: unknown): value is ComputerFrameRegion {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === 4 &&
    (["x", "y", "width", "height"] as const).every(
      (key) => typeof value[key] === "number" && Number.isFinite(value[key]) && value[key] >= 0,
    )
  );
}

export function decodeComputerFrameMetadataHeader(value: string): ComputerFrameMetadata {
  if (!value || value.length > 32 * 1024 || !/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error("computer frame metadata header is invalid");
  }
  const normalized = value.replace(/-/gu, "+").replace(/_/gu, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  let decoded: string;
  try {
    decoded = atob(padded);
  } catch {
    throw new Error("computer frame metadata header is invalid");
  }
  const bytes = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
  let metadata: unknown;
  try {
    metadata = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("computer frame metadata header is invalid");
  }
  return parseComputerFrameMetadata(metadata);
}

function newestRelevantBrowser(
  sessions: readonly BrowserSession[],
  associationSessionId: string,
): BrowserSession | null {
  const live = sessions.filter(
    (session) =>
      !["ending", "ended", "failed", "lost"].includes(session.lifecycle) &&
      session.associations.some((association) => association.sessionId === associationSessionId),
  );
  live.sort(
    (left, right) =>
      browserRelevance(right, associationSessionId) - browserRelevance(left, associationSessionId),
  );
  return live[0] ?? null;
}

function newestRelevantComputer(
  sessions: readonly ComputerSession[],
  associationSessionId: string,
): ComputerSession | null {
  const live = sessions.filter(
    (session) =>
      ["starting", "active", "restoring"].includes(session.lifecycle) &&
      session.associations.some((association) => association.sessionId === associationSessionId),
  );
  live.sort(
    (left, right) =>
      computerRelevance(right, associationSessionId) -
      computerRelevance(left, associationSessionId),
  );
  return live[0] ?? null;
}

function browserRelevance(session: BrowserSession, associationSessionId: string): number {
  const association = session.associations
    .filter((item) => item.sessionId === associationSessionId)
    .map((item) => Date.parse(item.lastUsedAt))
    .filter(Number.isFinite)
    .reduce((best, timestamp) => Math.max(best, timestamp), 0);
  const used = Date.parse(session.lastUsedAt);
  return Math.max(association, Number.isFinite(used) ? used : 0);
}

function computerRelevance(session: ComputerSession, associationSessionId: string): number {
  const association = session.associations
    .filter((item) => item.sessionId === associationSessionId)
    .map((item) => Date.parse(item.lastUsedAt))
    .filter(Number.isFinite)
    .reduce((best, timestamp) => Math.max(best, timestamp), 0);
  const used = Date.parse(session.lastUsedAt);
  return Math.max(association, Number.isFinite(used) ? used : 0);
}

function upgradeMixedContentWebSocket(url: URL): void {
  const protocol = (globalThis as { location?: { protocol?: string } }).location?.protocol;
  if (protocol === "https:" && url.protocol === "ws:") url.protocol = "wss:";
}

function setBoundedIntegerQuery(
  url: URL,
  name: string,
  value: number | undefined,
  min: number,
  max: number,
): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`browser frame ${name} must be an integer between ${min} and ${max}`);
  }
  url.searchParams.set(name, String(value));
}

function imageDimensions(
  data: Uint8Array,
  mediaType: BrowserFrameMetadata["mediaType"],
): { width: number; height: number } {
  const dimensions = mediaType === "image/png" ? pngDimensions(data) : jpegDimensions(data);
  assertImageDimensions(dimensions.width, dimensions.height);
  return dimensions;
}

function assertImageDimensions(width: number, height: number): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > BROWSER_FRAME_MAX_DIMENSION ||
    height > BROWSER_FRAME_MAX_DIMENSION ||
    width * height > BROWSER_FRAME_MAX_PIXELS
  ) {
    throw new Error("browser image dimensions exceed their bounded envelope");
  }
}

function pngDimensions(data: Uint8Array): { width: number; height: number } {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (
    data.byteLength < 24 ||
    !signature.every((byte, index) => data[index] === byte) ||
    String.fromCharCode(...data.slice(12, 16)) !== "IHDR"
  ) {
    throw new Error("browser returned an invalid PNG image");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function jpegDimensions(data: Uint8Array): { width: number; height: number } {
  if (data.byteLength < 4 || data[0] !== 0xff || data[1] !== 0xd8) {
    throw new Error("browser returned an invalid JPEG image");
  }
  let offset = 2;
  while (offset + 3 < data.byteLength) {
    if (data[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = data[offset + 1]!;
    while (marker === 0xff) {
      offset += 1;
      marker = data[offset + 1]!;
    }
    if (
      marker === 0xd8 ||
      marker === 0xd9 ||
      marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      offset += 2;
      continue;
    }
    if (offset + 3 >= data.byteLength) break;
    const length = (data[offset + 2]! << 8) | data[offset + 3]!;
    if (length < 2 || offset + 2 + length > data.byteLength) break;
    if (isJpegStartOfFrame(marker)) {
      if (length < 7 || offset + 8 >= data.byteLength) break;
      return {
        height: (data[offset + 5]! << 8) | data[offset + 6]!,
        width: (data[offset + 7]! << 8) | data[offset + 8]!,
      };
    }
    offset += 2 + length;
  }
  throw new Error("browser returned a JPEG without dimensions");
}

function isJpegStartOfFrame(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

async function sha256Hex(value: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("computer frame digest verification is unavailable");
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  const digest = new Uint8Array(await subtle.digest("SHA-256", copy));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}
