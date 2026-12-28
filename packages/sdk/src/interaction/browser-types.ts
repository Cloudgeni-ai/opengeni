import type { RetainedArtifactReference } from "../types";
import type {
  InteractionAssociation,
  InteractionControllerBinding,
  InteractionDiagnosticSummary,
  InteractionError,
  InteractionFrameStreamAttachment,
  InteractionLifecycle,
  InteractionLifecycleOperationReceipt,
  InteractionOperationState,
  InteractionPlacement,
  InteractionRect,
  InteractionSemanticDiff,
  InteractionSemanticSnapshot,
} from "./common";
import type { INTERACTION_PROTOCOL_VERSION } from "./constants";
import type { BrowserFrameStreamOptions } from "./frames";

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
