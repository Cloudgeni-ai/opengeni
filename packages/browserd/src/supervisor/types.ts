import type {
  BROWSER_PROFILE_ARTIFACT_FORMAT,
  BrowserClipboard,
  BrowserDiagnosticBatch,
  BrowserDiagnosticKind,
  BrowserDomReadRequest,
  BrowserDomReadResponse,
  BrowserDownloadExportRequest as BrowserDownloadExportRequestValue,
  BrowserExternalAuthCommand,
  BrowserExternalAuthResult as BrowserExternalAuthResultValue,
  BrowserObservation,
  BrowserRevisionMaterialization,
  BrowserTarget,
  BrowserTargetState,
  NetworkRouteConsistency as NetworkRouteConsistencyValue,
} from "@opengeni/contracts";
import type {
  BrowserInteractionAuthority,
  BrowserInteractionController,
  BrowserInteractionDriver,
} from "@opengeni/interaction";
import type { AttachedBrowserBridgeConnector } from "../attached-cdp/bridge";
import type {
  BrowserFrameStreamHealth,
  BrowserRuntimeSnapshot,
  BrowserTabNavigationOptions,
} from "../cdp-driver/types";
import type { uploadBrowserDownload } from "../download-upload";
import type { BrowserDownloadStore } from "../downloads";
import type { HeadlessSessionCookies } from "../headless-session-cookies";
import type { VerifiedHeadlessShell } from "../headless-shell";
import type { SqliteBrowserOperationJournal } from "../journal";
import type { ResolvedLightpandaBinary } from "../lightpanda-binary";
import type {
  BrowserFrameStreamOptions,
  BrowserFrameSubscription,
  BrowserImageFrame,
  BrowserScreenshotOptions,
} from "../media";
import type { BrowserPasskeyManager } from "../passkeys";
import type { BrowserRecording } from "../recording";
import type { OwnedManagedBrowserProcess } from "../runner/types";
import type {
  assertManagedBrowserProfileUnused,
  inspectOwnedManagedBrowserProcess,
  stopEndedManagedBrowserProcess,
} from "../runner/managed-processes";
import type { BrowserStateDownloadAuthority } from "../state-download";
import type { SqliteBrowserStateTransferJournal } from "../state-journal";
import type { BrowserStateUploadAuthority } from "../state-upload";
import type { BrowserRelaunchedTabs, BrowserTabIdPair } from "../stopped-browser-tabs";
import type { AdoptionBoundary } from "../working-copy-adoption";
import type {
  BrowserWorkingRuntimeAuthority,
  BrowserWorkingRuntimeReceipt,
  SqliteBrowserWorkingRuntimeJournal,
} from "../working-runtime-journal";
import type { BrowserWorkspaceFileStager } from "../workspace-files";

/** A recording bundle (at most 200 MB) always goes up in one PUT. */
export type RecordingUploadTarget = Extract<
  BrowserDownloadExportRequestValue["upload"],
  { url: string }
>;

export type BrowserSessionReference = {
  browserSessionId: string;
  controllerGeneration: string;
};

/** About the caller of one createSession, not the session itself. */
export type BrowserSupervisorCreation = {
  /** The caller can take a session with no observation (null): one that
   * continued in the person's own browser with no tab of its own. Callers
   * from before such sessions omit it and get a new tab instead. */
  acceptsNoObservation?: boolean;
};

export type BrowserSupervisorSessionOptions = BrowserSessionReference & {
  initialUrl?: string;
  headed: boolean;
  browserExecutablePath?: string;
  authority?: BrowserInteractionAuthority;
  restore?: BrowserStateRestoreInput;
  transport?: BrowserSupervisorTransport;
  linkedComputer?: { computerSessionId: string; controllerGeneration: string };
  launchEnvironment?: NodeJS.ProcessEnv;
  networkRoute?: BrowserSupervisorNetworkRoute;
  recoverExistingWorkingDirectory?: true;
  workingRuntimeAuthority?: BrowserWorkingRuntimeAuthority;
};

export type BrowserSupervisorNetworkRoute = {
  routeId: string;
  routeVersion: number;
  authorityDigest: string;
  kind: "direct" | "proxy" | "managed" | "tunnel";
  consistency: NetworkRouteConsistencyValue;
  proxyUrl?: string;
  providerRoute?: {
    providerId: "browserbase" | "kernel";
    routeId: string;
    egressClass: "datacenter" | "residential" | "isp";
    region: string | null;
  };
};

export type BrowserSupervisorTransport =
  | { kind: "managed"; engine?: "chromium" | "lightpanda"; ephemeralPartition?: string }
  | {
      kind: "external_provider";
      providerId: "browserbase" | "kernel";
      placementId: string;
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
      authorityFile?: string;
    };

export type BrowserStateRestoreInput = {
  objectKey: string;
  format: typeof BROWSER_PROFILE_ARTIFACT_FORMAT;
  artifactDigest: string;
  contentDigest: string;
  manifestDigest: string;
  sizeBytes: number;
  dataKey: Uint8Array;
  aad: Uint8Array;
  materialization: BrowserRevisionMaterialization;
  download: BrowserStateDownloadAuthority;
};

export type BrowserSupervisorSession = BrowserSessionReference & {
  /** Null only in the person's own browser, for a session that continued
   * there with none of its tabs left: it has no tab until one is opened. */
  observation: BrowserObservation | null;
  /** Returned only by the create that launched the browser. */
  notice?: string;
  /** How this headed managed browser shows on the machine as launched: in a
   * native window, or offscreen with none. Absent for headless, remote and
   * attached browsers. */
  display?: "window" | "offscreen";
};

export type BrowserStateCaptureInput = BrowserSessionReference & {
  operationId: string;
  objectKey: string;
  afterCapture: "restart" | "stop";
  dataKey: Uint8Array;
  aad: Uint8Array;
  upload: BrowserStateUploadAuthority;
};

/** Whether the caller asked for BrowserObservation.notice (see
 * BROWSER_OBSERVATION_NOTICES_PARAMETER): the agent's own tools do, so a
 * notice reaches the agent and nothing else uses it up. */
export type BrowserObservationNoticeOptions = { notices?: boolean };

export type BrowserSupervisorDriver = BrowserInteractionDriver & {
  readonly fencedInputBatches?: boolean;
  readonly focusedInputObservations?: boolean;
  readonly networkNotice?: string | null;
  readonly display?: "window" | "offscreen" | null;
  /** The load error of the page start() kept on the browser's error page. */
  readonly startLoadError?: string | null;
  start(url?: string, options?: BrowserTabNavigationOptions): Promise<BrowserObservation>;
  /** Start a session continuing in the person's browser in a tab it left
   * there; null when it has none left, so it starts with no tab. */
  resume?(): Promise<BrowserObservation | null>;
  listTargets(): Promise<BrowserTarget[]>;
  openTarget(url?: string, options?: BrowserTabNavigationOptions): Promise<BrowserObservation>;
  openTargetWithInventory?(url?: string): Promise<BrowserTarget[]>;
  selectTarget(targetId: string): Promise<BrowserObservation>;
  closeTarget(targetId: string): Promise<BrowserTarget[]>;
  targetState(targetId: string): Promise<BrowserTargetState>;
  readDom(targetId: string, request: BrowserDomReadRequest): Promise<BrowserDomReadResponse>;
  captureScreenshot(
    targetId: string,
    options?: BrowserScreenshotOptions,
  ): Promise<BrowserImageFrame>;
  subscribeFrames(
    targetId: string,
    options?: BrowserFrameStreamOptions,
  ): Promise<BrowserFrameSubscription>;
  debug(
    targetId: string,
    options?: {
      kinds?: readonly BrowserDiagnosticKind[];
      afterSequence?: number;
      limit?: number;
    },
  ): Promise<BrowserDiagnosticBatch>;
  readClipboard(): BrowserClipboard;
  runtimeSnapshot(): Promise<BrowserRuntimeSnapshot>;
  /** Keeps the browser's windows presented until the returned release is
   * called (drivers that park idle windows). */
  acquirePresence?(): Promise<() => void>;
  /** How this browser's live frame streams are doing (drivers that stream). */
  frameStreamHealth?(): BrowserFrameStreamHealth;
  /** Change-driven JPEG frames of one tab, for recordings. */
  recordFrames?(
    targetId: string,
    onFrame: (jpeg: Uint8Array, capturedAtMs: number) => void,
    onEnd: (error: Error | null) => void,
  ): Promise<() => Promise<void>>;
  /** Private state capture adjunct, never part of runtimeSnapshot/public JSON. */
  captureSessionCookies?(): Promise<HeadlessSessionCookies | null>;
  readonly requiresExplicitProfileRestore?: boolean;
  externalAuth?(command: BrowserExternalAuthCommand): Promise<BrowserExternalAuthResultValue>;
  /** Provider liveness probe used only after another operation reports a
   * failure. Managed Chromium implements it; unsupported providers fail
   * honestly without implicit recovery. */
  isAvailable?(): Promise<boolean>;
  /** Whether the browser process answered a bounded browser-level probe
   * ("connected"), its connection is gone ("lost"), or it did not answer in
   * time ("unresponsive"). A busy page or a stuck renderer does not stop the
   * browser process from answering; preferred over isAvailable when present. */
  connectionState?(): Promise<"connected" | "lost" | "unresponsive">;
  isTerminal?(): boolean;
  /** When the most recent JavaScript dialog still waiting for an answer in
   * one of its tabs opened (epoch milliseconds), or null when none is.
   * Releasing the browser then would lose it: a relaunched browser no longer
   * has it, and in the person's own Chrome a debugger attached later can
   * neither see nor answer it. */
  openDialogSince?(): number | null;
  ownedProcessIdentity?(): Promise<OwnedManagedBrowserProcess | null>;
  /** Release a failed reattach transport without closing its owned browser. */
  detach?(): Promise<void>;
  /** This browser replaced an earlier one and reopened its tabs: each
   * reopened tab keeps its earlier ID, and calls naming an earlier tab that
   * did not reopen say why it is gone. */
  noteRelaunchedTabs?(relaunched: BrowserRelaunchedTabs): void;
  /** These tabs are ones the browser reopened from its last session; one it
   * has not loaded yet loads on first use instead of counting as crashed. */
  noteRestoredTargets?(targetIds: readonly string[]): void;
  /** The plain notice that a relaunch reloaded this tab's page, for the
   * first result about it that reaches the caller; null when there is none
   * or it was already given. */
  takeReloadedTabNotice?(tabId: string): string | null;
  /** The http(s) URL a tab showing the browser's error page failed to load:
   * the address the browser reopens it at after a relaunch. Null when it
   * can't be read. */
  errorPageUrl?(tabId: string): Promise<string | null>;
  /** Give open tabs the IDs callers already hold for them (an earlier
   * controller on the same browser gave them those IDs). */
  adoptTabIds?(tabs: readonly BrowserTabIdPair[]): void;
  /** The tab IDs that differ from the browser's own IDs for its tabs. */
  adoptedTabIds?(): BrowserTabIdPair[];
  /** Ends this runtime's hold on the browser. In the person's own browser
   * (attached Chrome) it also closes the tabs the session opened and left
   * blank, and releases Chrome's debugger, however the runtime goes away.
   * `hung`: the browser process stopped answering, so ending it skips every
   * step that waits for its answer and stops the process. */
  close(options?: { hung?: boolean }): Promise<void>;
};

export type BrowserSupervisorDriverContext = BrowserSessionReference & {
  sessionDirectory: string;
  profileDirectory: string;
  restoredProfile: boolean;
  recoverOwnedProcess?: OwnedManagedBrowserProcess;
  allowOwnedProcessLaunch?: boolean;
  headlessSessionCookies?: HeadlessSessionCookies;
  downloadDirectory: string;
  headed: boolean;
  transport: BrowserSupervisorTransport;
  browserExecutablePath?: string;
  linkedComputer?: { computerSessionId: string; controllerGeneration: string };
  launchEnvironment?: NodeJS.ProcessEnv;
  networkRoute?: BrowserSupervisorNetworkRoute;
  /** One per browser session; outlives driver restarts so loaded credentials
   * and undelivered passkey events survive browser recovery. */
  passkeys?: BrowserPasskeyManager;
  resolveWorkspaceFiles: (
    operationId: string,
    workspaceFileIds: readonly string[],
  ) => Promise<readonly string[]>;
  downloadEvents?: {
    begin: BrowserDownloadStore["begin"];
    progress: BrowserDownloadStore["progress"];
    reject: BrowserDownloadStore["reject"];
  };
};

export type BrowserSupervisorOptions = {
  ephemeralContextPoolEnabled?: boolean;
  /** Run managed Linux browsers in their own network namespace where the
   * machine supports it (default true). A deployment whose browsers already
   * own their network, such as a managed sandbox VM, turns it off. */
  networkIsolation?: boolean;
  /** Host a virtual WebAuthn authenticator in every page target (default true
   * where the transport supports it). Passkey placements bring the acted-on
   * tab to the front before each action, because Chromium refuses WebAuthn
   * ceremonies in a background tab; disabling passkeys keeps managed input in
   * the background. */
  passkeys?: boolean;
  rootDirectory: string;
  maxSessions?: number;
  /** Resolves the verified Lightpanda binary when a Lightpanda session first needs it. */
  lightpandaBinary?: () => Promise<ResolvedLightpandaBinary>;
  headlessShell?: VerifiedHeadlessShell;
  createDriver?: (context: BrowserSupervisorDriverContext) => Promise<BrowserSupervisorDriver>;
  uploadArtifact?: (artifactPath: string, authority: BrowserStateUploadAuthority) => Promise<void>;
  uploadDownload?: typeof uploadBrowserDownload;
  /** Read-only identity seam; tests supply generated process receipts only. */
  inspectOwnedProcess?: typeof inspectOwnedManagedBrowserProcess;
  /** Stops a browser an explicitly ended, non-resident session left running;
   * tests observe the exact recorded process instead of signalling it. */
  stopEndedProcess?: typeof stopEndedManagedBrowserProcess;
  /** Proves no process runs a browser on an exact private profile before an
   * interrupted launch is set aside; tests supply the outcome. */
  assertProfileUnused?: typeof assertManagedBrowserProfileUnused;
  /** Called after each durable boundary of a working copy adoption or
   * revert; tests use it to stop one at an exact boundary, as a crash would. */
  afterAdoptionPhase?: (boundary: AdoptionBoundary) => Promise<void>;
  /** Called once an end or launch holds a browser's working directory lock
   * and has found no adoption owning the directory; tests use it to hold
   * the lock while another controller tries to act. */
  afterWorkingDirectoryClaim?: (
    operation: "end" | "launch",
    browserSessionId: string,
  ) => Promise<void>;
  /** Close a managed browser nobody used for this long, keeping its profile
   * on disk; its next request relaunches it with the same tabs. A session in
   * the person's own Chrome lets go of that browser after the same time and
   * continues in its tab on its next request (default 10 minutes, 0
   * disables). */
  idleReleaseMs?: number;
  /** Clock for idle release; tests advance it. */
  now?: () => number;
  /** How many browser-level probes in a row must go unanswered, this far
   * apart, before a browser counts as hung and is restarted; tests shorten
   * them (defaults: 5 probes, 4 s apart, each waiting 2 s, about 30 s). */
  hungBrowserProbes?: number;
  hungBrowserProbeIntervalMs?: number;
  /** Opens a bridge to an attached Chrome profile; tests substitute a
   * fixture browser. */
  connectAttachedBridge?: AttachedBrowserBridgeConnector;
};

export type BrowserProcessState = "connected" | "lost" | "hung";

/** How long a handed-off browser gets to save its session and exit after a
 * close request before it is stopped by signal. */
export const HANDED_OFF_CLOSE_TIMEOUT_MS = 10_000;

/** How long cleanup in the person's own browser after a crashed controller is
 * retried (the browser may be closed or disconnected meanwhile). After that
 * its tab ids are no longer trusted to name the same tabs. */
export const ATTACHED_LEFTOVER_RETRY_MS = 24 * 60 * 60_000;

export type Runtime = {
  options: BrowserRuntimeOptions;
  sessionDirectory: string;
  driverContext: BrowserSupervisorDriverContext;
  journal: SqliteBrowserOperationJournal;
  stateJournal: SqliteBrowserStateTransferJournal;
  workingJournal: SqliteBrowserWorkingRuntimeJournal | null;
  workingReceipt: BrowserWorkingRuntimeReceipt | null;
  driver: BrowserSupervisorDriver;
  controller: BrowserInteractionController;
  workspaceFileStager: BrowserWorkspaceFileStager;
  downloadStore: BrowserDownloadStore | null;
  lastSnapshot: BrowserRuntimeSnapshot;
  lastTargets: BrowserTarget[];
  /** The session directory's live-tabs record (see writeLiveBrowserTabs):
   * written once this runtime's launch has taken the previous browser's,
   * then on every change to its tabs, one write at a time. */
  liveTabs: { ready: boolean; key: string | null; write: Promise<void> };
  /** Exact observation already produced while launching a new browser. It is
   * returned once from createSession instead of immediately rebuilding the
   * same accessibility tree through a second controller round trip. */
  creationObservation: BrowserObservation | null;
  /** The runtime continued a session that had no tab left, so it has none. */
  startedWithoutTab: boolean;
  recovery: Promise<void> | null;
  /** A running check of whether the browser process hung; see browserProcessState. */
  hangCheck: Promise<BrowserProcessState> | null;
  externalAuthTail: Promise<void> | null;
  /** Outstanding uses that keep the browser's windows presented. Each is
   * bound to the current driver and moves to its replacement on recovery. */
  presence: Set<PresenceHold>;
  /** The session's current or last recording; one at a time. */
  recording: BrowserRecording | null;
  /** When a request last reached this browser (supervisor clock). */
  lastUsedAt: number;
  /** Until when the agent session using this browser keeps it while it
   * works or deliberately waits (supervisor clock), or null; see
   * `waitHoldEnds`. */
  waitHoldUntil: number | null;
  lifecycle: "active" | "recovering" | "reconfiguring" | "capturing" | "captured" | "ending";
};

export type PresenceHold = { driver: BrowserSupervisorDriver | null; release: () => void };

export type BrowserRuntimeOptions = Omit<
  BrowserSupervisorSessionOptions,
  "restore" | "transport" | "launchEnvironment" | "networkRoute"
> & {
  transport: BrowserSupervisorTransport;
  restoreAuthorityDigest: string | null;
  networkRouteAuthorityDigest: string | null;
  networkRouteMaterialDigest: string | null;
};

export type ValidatedBrowserStateRestoreInput = Omit<
  BrowserStateRestoreInput,
  "dataKey" | "aad"
> & {
  dataKey: Buffer;
  aad: Buffer;
};

export type ValidatedBrowserSupervisorSessionOptions = Omit<
  BrowserSupervisorSessionOptions,
  "restore" | "transport"
> & {
  transport: BrowserSupervisorTransport;
  restore?: ValidatedBrowserStateRestoreInput;
};
