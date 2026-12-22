import type {
  BrowserDiagnosticEntry,
  BrowserDialog,
  BrowserExternalAuthCommand,
  BrowserExternalAuthResult as BrowserExternalAuthResultValue,
} from "@opengeni/contracts";
import type { InteractionDispatchTrace } from "@opengeni/interaction";
import type { OwnedTabsState } from "../attached-tab-ledger";
import type { CdpDroppedMessage, CdpEvent } from "../cdp";
import type { CdpAccessibilitySnapshot } from "../cdp-accessibility";
import type { ClientHintsMetadata } from "../client-hints";
import type {
  BrowserDownloadBeginEvent,
  BrowserDownloadProgressEvent,
  BrowserDownloadProgressResult,
} from "../downloads";
import type { HeadlessSessionCookies } from "../headless-session-cookies";
import type { LatestBrowserFrameSubscription, NormalizedBrowserFrameStreamOptions } from "../media";
import type { TrackedRequest } from "../network-idle";
import type { BrowserPasskeyManager } from "../passkeys";
import type { AgentBrowserJsonCommand, OwnedManagedBrowserProcess } from "../runner/types";
import type { BrowserWindowParkingStatus } from "../window-parking";
import type { HitTargetGuard, HitTargetVerdict } from "./hit-target-guard";

export type BrowserCommandRunner = {
  run: AgentBrowserJsonCommand;
  terminate?: () => Promise<void>;
  ownedProcessIdentity?: (
    cdpEndpoint: string,
    cdpBrowserPid?: number,
  ) => Promise<OwnedManagedBrowserProcess | null>;
  readonly reattachedOwnedProcess?: OwnedManagedBrowserProcess | null;
  /** A plain line for the agent about how this browser was launched. */
  readonly networkNotice?: string | null;
  /** How a headed managed browser shows on its machine: in a native window or
   * offscreen with none. Absent for headless, remote and attached browsers. */
  readonly display?: "window" | "offscreen" | null;
  /** Credentials for the launch's proxy. They never reach the browser's
   * argv or environment; the driver answers the proxy's challenges. */
  readonly proxyCredentials?: { username: string; password: string } | null;
  externalAuth?: (
    command: BrowserExternalAuthCommand,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<BrowserExternalAuthDispatchResult>;
};

export type BrowserExternalAuthDispatchResult = {
  result: BrowserExternalAuthResultValue;
  /** The provider changed the physical browser behind its stable session. */
  browserReconfigured: boolean;
};

export type BrowserCdpConnection = {
  onDisconnect?: (listener: () => void) => () => void;
  onDroppedMessage?: (listener: (message: CdpDroppedMessage) => void) => () => void;
  /** Throws a definite error for a page this transport can never control. */
  assertNavigable?: (url: string) => void;
  send<T = Record<string, unknown>>(
    method: string,
    params?: Readonly<Record<string, unknown>>,
    options?: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T>;
  on(method: string, listener: (event: CdpEvent) => void, sessionId?: string): () => void;
  /**
   * Whether a tab is the one shown in its window, for transports that can
   * tell; null when unknown. Waits no longer than `timeoutMs`.
   */
  tabShown?: (targetId: string, options?: { timeoutMs?: number }) => Promise<boolean | null>;
  /**
   * Resolves once events the browser sent before this call have reached
   * listeners. Omitted by transports that deliver events in order with
   * command replies, where a reply already proves it.
   */
  flushEvents?: () => Promise<void>;
  waitForEvent(
    method: string,
    options?: {
      sessionId?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      predicate?: (params: Record<string, unknown>) => boolean;
    },
  ): Promise<CdpEvent>;
  close(): void;
};

export type TargetInfo = {
  browserContextId: string | null;
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached: boolean;
  openerId: string | null;
};

export type MainFrame = {
  id: string;
  loaderId: string;
  url: string;
};

export type PageFrameTree = {
  frame: MainFrame;
  childFrames: PageFrameTree[];
};

type Diagnostics = {
  consoleErrorCount: number;
  failedRequestCount: number;
  downloadCount: number;
  pageErrorCount: number;
};

export type TargetScreencast = {
  key: string;
  options: NormalizedBrowserFrameStreamOptions;
  sequence: number;
  lastFrameAt: number;
  captureScale: { width: number; height: number; scale: number } | null;
  fallbackAbort: AbortController;
  capturePromise: Promise<void> | null;
  subscriptions: Map<string, LatestBrowserFrameSubscription>;
  unsubscribe: () => void;
  health: FrameStreamHealthState;
};

/** How one frame stream is doing, kept so a stream that stops producing
 * frames can say why. Only states, counts, times and error kinds: never page
 * content, URLs or error text. */
export type FrameStreamHealthState = {
  createdAt: number;
  seeded: boolean;
  pollerRunning: boolean;
  /** Why the sampling loop ended, if it did while the stream existed. */
  pollerEnded: "aborted" | "replaced" | "failed" | null;
  unresponsiveSince: number | null;
  unresponsiveMethod: string | null;
  consecutiveFailures: number;
  lastFailure: string | null;
  lastFailureAt: number | null;
  /** Captures that finished without producing a frame. */
  emptyCaptures: number;
};

export type BrowserFrameStreamHealth = {
  windowParking: BrowserWindowParkingStatus | null;
  streams: Array<{
    targetId: string;
    subscribers: number;
    sequence: number;
    ageMs: number;
    sinceLastFrameMs: number | null;
    seeded: boolean;
    pollerRunning: boolean;
    pollerEnded: FrameStreamHealthState["pollerEnded"];
    capturing: boolean;
    capturesRunning: number;
    framesPaused: boolean;
    frontTab: boolean;
    unresponsiveForMs: number | null;
    unresponsiveMethod: string | null;
    consecutiveFailures: number;
    lastFailure: string | null;
    sinceLastFailureMs: number | null;
    emptyCaptures: number;
  }>;
};

/** What a target had seen before an action, so settling waits only for the
 * requests and navigation the action itself started. */
export type ActionSettleBaseline = {
  open: ReadonlySet<string>;
  activity: number;
  navigation: number;
};

/** A main-frame navigation the running action started, until it commits or
 * stops (see watchActionNavigation). */
export type ActionNavigationWatch = {
  sequence: number;
  commits: number;
  url: string;
  timer: ReturnType<typeof setTimeout> | undefined;
  ended: Promise<void>;
  end: () => void;
};

export type TargetState = {
  targetId: string;
  sessionId: string;
  authorityGeneration: string;
  actionEffectCount: number;
  /** This attachment started the page of a reopened tab Chrome had not
   * loaded; tab details read before it describe the tab before its page. */
  startedRestoredPage?: true;
  createdAt: string;
  frame: MainFrame;
  documentGeneration: string;
  frameGeneration: string;
  /** Main-frame documents (loader ids) this attachment saw commit, oldest
   * first and bounded. A navigation is complete only once its own loader
   * appears here: Chromium answers Page.navigate before the renderer commits. */
  committedLoaders: string[];
  /** Main-frame document requests the browser cancelled (bounded): a
   * navigation whose loader is here will not commit. */
  abandonedLoaders: string[];
  /** Counts main-frame commits, cross- and same-document alike, so a history
   * traversal can wait for the entry it asked for to commit. */
  mainFrameCommits: number;
  /** Counts the main-frame documents the tab switched to, so a Back step can
   * tell the page it opened from one that page went on to by itself. */
  documentCommits: number;
  /** The document an input action resolved its element in. The action's first
   * input event goes out only while that document is still the current one. */
  inputFence: string | null;
  /** The page-frame field a fill is writing and the value it writes, from its
   * first input on. When the tab's debugging ends under the fill, the next
   * attachment reads the field back (see fillHeldOnNewAttachment). */
  pendingFill?: { backendDOMNodeId: number; value: string };
  /** A single left click whose press went out on this attachment and whose
   * release has not been acknowledged, with what its hit-target guard
   * reported as the press reached the page. When the tab's debugging ends
   * under the press (a password manager adds its inline menu frame as the
   * press focuses a login field), the next attachment finishes the click
   * (see finishClickOnNewAttachment). */
  pendingClick?: {
    x: number;
    y: number;
    button: "left" | "right" | "middle";
    verdicts: ReadonlyArray<HitTargetVerdict | null>;
  };
  /** The document already known to draw, so input sent to it while its tab
   * is hidden reaches the page (see drawHiddenTabForInput). */
  inputDrawnDocument?: string;
  /** When set, the current action's locator waits end here instead of
   * LOCATOR_WAIT_MS after they start: a re-find keeps the action's deadline. */
  locatorDeadline?: number | null;
  accessibility: CdpAccessibilitySnapshot | null;
  /** actionEffectCount when `accessibility` was read; unset for a snapshot
   * carried over from an earlier attachment. */
  accessibilityReadAtEffect?: number;
  /** When Chromium's accessibility tree for this tab was last rebuilt, how
   * many nodes its last read had, and whether the next read is the first of a
   * call or batch action (see accessibilityRebuildWanted). */
  accessibilityRebuiltAt: number;
  accessibilityNodeCount: number | null;
  accessibilityRebuildDue: boolean;
  /** The tab's whole tree was too large to read at once, so reads are
   * bounded until a bounded read finds the whole tree within its budget. */
  accessibilityBounded: boolean;
  dialog: BrowserDialog | null;
  /** Hit-target guards a JavaScript dialog kept from being read back. Page
   * scripts are paused under the dialog, so they are removed once it closes. */
  unsettledHitTargetGuards: HitTargetGuard[];
  diagnostics: Diagnostics;
  diagnosticEntries: BrowserDiagnosticEntry[];
  diagnosticSequence: number;
  /** The highest sequence dropped from diagnosticEntries to keep it bounded. */
  droppedDiagnosticSequence: number;
  /** The tab's finished requests (kind "request"), listed only on request. */
  requestEntries: BrowserDiagnosticEntry[];
  /** The highest sequence dropped from requestEntries to keep it bounded. */
  droppedRequestSequence: number;
  /** Chrome's buffered console messages and exceptions already reported for
   * this tab, so each on-demand replay appends only what is new. */
  runtimeDiagnosticKeys: Set<string>;
  inflightRequests: Set<string>;
  networkTrackingOverflow: boolean;
  failedRequests: Set<string>;
  requests: Map<string, TrackedRequest>;
  /** When a request that counts as page loading (see requestLoading) last
   * started or ended. Requests that never count do not move it. */
  lastNetworkActivityAt: number;
  networkActivitySequence: number;
  /** Counts cross-document navigations the page started in its main frame. */
  navigationSequence: number;
  /** A main-frame cross-document navigation has started but not yet committed
   * or stopped. */
  navigationPending: boolean;
  /** An action is running on this tab, so navigations it starts are watched. */
  watchingActionNavigation?: boolean;
  actionNavigation?: ActionNavigationWatch | null;
  /** The address of a navigation the running action started that was
   * stopped because its website never answered. */
  unansweredActionNavigation?: string | null;
  screencasts: Map<string, TargetScreencast>;
  tail: Promise<void>;
  unsubscribe: Array<() => void>;
  /** Set only while dispatching one action of a traced command. */
  actionTrace?: { actionIndex: number; trace: InteractionDispatchTrace } | undefined;
  /** Set only while dispatching a later action of a batch without
   * fenceEachAction: its locator wait may follow the page to a new document.
   * Every other action acts only on the document it was checked against. */
  locatorFollowsNavigation?: boolean;
  /** Cross-origin iframes (out-of-process frames) by frame id. Each has its own
   * flattened CDP session, auto-attached from this page session. */
  oopifs: Map<string, OopifSession>;
  /** Dedicated workers of the page, its cross-origin iframes and other
   * workers, by session id, each with the session it was attached from and
   * the listeners that feed its requests into the ledger. */
  workers: Map<string, { parentSessionId: string; unsubscribe: Array<() => void> }>;
  /** Node-level CDP calls go to this OOPIF session while one operation acts on
   * a node inside it. Input always goes to the page session. */
  nodeRoute: OopifSession | null;
  /** Device size this controller emulates on the page, in CSS pixels. A
   * viewport screenshot of it is exactly this size times its scale factor. */
  emulatedViewport?: { width: number; height: number; deviceScaleFactor: number } | undefined;
  /** How the tab measured before this controller first emulated a size on
   * it, so a reset can check that it really returned there. */
  ownViewport?: MeasuredViewport | undefined;
  /** Whether this controller turned on touch emulation for the tab (a mobile
   * viewport). Turning it off makes Chrome report the machine's own pointer,
   * and a headless browser has none (no hover, no pointer), so it is turned
   * off only when it was on: a desktop size keeps the desktop mouse the
   * browser launched with (see managedChromeArguments). */
  touchEmulated?: boolean | undefined;
  /** Set while a viewport change is applied. Frame captures wait for it: a
   * clipped Page.captureScreenshot changes the page's emulation for the
   * capture and puts back what it saw when it began, which would undo a
   * change that landed in between. */
  framesPaused?: Promise<void> | undefined;
  /** Captures of this tab not answered yet, each with the time its caller
   * stops waiting for it. At most one is sent at a time (see sendCapture). */
  capturesRunning: Map<Promise<void>, number>;
  /** A frame's layout read not answered yet (see frameLayoutMetrics). */
  frameLayoutRunning?: Promise<LayoutMetrics> | undefined;
};

/** The page's visual viewport and content size in CSS pixels, and its pixel
 * ratio under emulation (Page.getLayoutMetrics). */
export type LayoutMetrics = {
  viewport: { x: number; y: number; width: number; height: number };
  content: { width: number; height: number };
  pixelRatio: number | null;
};

/** The page's size, screen and scale as it reports them, in CSS pixels, and
 * the browser window's bounds when the browser reports them. */
export type MeasuredViewport = {
  width: number;
  height: number;
  screenWidth: number;
  screenHeight: number;
  deviceScaleFactor: number;
  window: { width: number; height: number } | null;
};

/** A page size set explicitly or fitted to a viewer. */
export type ViewportEmulation = {
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
  mode: "explicit" | "fit";
};

export type OopifSession = {
  frameId: string;
  sessionId: string;
  /** Session that owns the frame's `<iframe>` element: the page, or an outer OOPIF. */
  parentSessionId: string;
  /** Frame ids rendered by this session (the OOPIF and its same-process children). */
  frameIds: Set<string>;
  /** Stops this session's network and load listeners when it detaches. */
  unsubscribe: Array<() => void>;
};

/**
 * Dialogs (alert, confirm, prompt) only the person sees: a page that opened
 * one before the debugger attached waits on it, and no debugger can read or
 * answer it. The browser closes such a dialog, as Cancel, when its tab is
 * hidden while nothing debugs it.
 */
export type PersonDialogs = {
  /** Whether the tab is the one shown in its window: only there can such a
   * dialog stay open. */
  inFront(browserTargetId: string): Promise<boolean>;
  /** Hide the tab for a moment, with its debugger released, so the browser
   * closes such a dialog. "not_front" when the tab is not shown (it has no
   * such dialog), "unavailable" when it cannot be hidden from here. */
  hideForAMoment(browserTargetId: string): Promise<"hidden" | "not_front" | "unavailable">;
};

export type AgentBrowserDriverOptions = {
  browserSessionId: string;
  controllerGeneration: string;
  runner: BrowserCommandRunner;
  now?: () => Date;
  createId?: () => string;
  resolveWorkspaceFiles?: (
    operationId: string,
    workspaceFileIds: readonly string[],
  ) => Promise<readonly string[]>;
  downloadDirectory?: string;
  downloadEvents?: {
    begin(event: BrowserDownloadBeginEvent): Promise<unknown>;
    progress(event: BrowserDownloadProgressEvent): Promise<BrowserDownloadProgressResult>;
    reject(
      guid: string,
      failureCode: string,
      cancellation: "confirmed" | "uncertain",
    ): Promise<void>;
  };
  /** Downloads are saved by the person's own browser (attached Chrome) in
   * their own downloads folder: completed events carry that file's path, the
   * store copies it, and the person's download is never cancelled. */
  downloadsSavedByPerson?: boolean;
  connect?: (endpoint: string) => Promise<BrowserCdpConnection>;
  engine?: "chromium" | "chrome" | "lightpanda";
  /** Whether the lifecycle runner or this controller-owned CDP connection
   * creates page targets. Remote and non-Chromium CDP engines commonly scope
   * targets to the connection that created them, so they require `cdp`. */
  targetLifecycle?: "runner" | "cdp";
  /** The browser belongs to the person (attached Chrome). The driver tracks
   * the tabs this session opens there, and closing the driver (however the
   * session's runtime goes away) closes the ones still blank. A runtime that
   * continues a session continues in the tab the earlier one was using. */
  ownedTabs?: {
    /** What an earlier runtime of this session left in the browser. */
    previous?: OwnedTabsState | null;
    /** Called whenever the tracked tabs change, before anything else can. */
    onChange?: (tabs: OwnedTabsState) => void;
    /** Called once the driver closed; `tabsSettled` is false when a blank
     * tab it opened could not be closed (or is still in use elsewhere). */
    onClosed?: (tabsSettled: boolean) => void | Promise<void>;
    /** A blank tab this session opened that another session is using now
     * stays open; whoever cleans up later closes it once it is free. */
    inUseElsewhere?: (targetId: string) => boolean;
    /** How long a continuing runtime waits for the earlier tab to answer
     * before it opens a new one instead. */
    rebindTimeoutMs?: number;
  };
  tabControl?: boolean;
  /** Keep owned Chromium pages active without changing the foreground tab. */
  focusEmulation?: boolean;
  frameStreaming?: boolean;
  emulation?: BrowserSessionEmulation;
  /** Whether permission actions work. `"opened_tabs"`: only in a tab this
   * session opened and no other session is using, and the command is sent on
   * that tab's session so the browser knows the exact tab (a browser that is
   * the person's own, where every other tab is theirs). */
  permissionControl?: boolean | "opened_tabs";
  /** Experimental ephemeral context lease. Never a durable browser profile. */
  browserContextId?: string;
  /** How long attaching to a tab waits for its page to answer before the tab
   * counts as not responding. Unbounded beyond each command's own deadline
   * when unset. */
  attachTimeoutMs?: number;
  /** A browser where a page can open a dialog (alert, confirm, prompt) that
   * only the person sees: one it opened before the debugger attached, which
   * no debugger can read or answer, and which holds every page command. */
  personDialogs?: PersonDialogs;
  /** Headless shell has no chrome://version page. Read its real Client Hints
   * from a controller-intercepted secure-origin document instead. */
  userAgentMetadataSource?: "chrome_internal" | "intercepted_local";
  /** The browser runs on this machine. When its User-Agent switch has emptied
   * the high-entropy Client Hints, present this machine's real values on
   * every page, frame and worker, as an ordinary Chrome would. */
  completeClientHints?: boolean;
  /** Set only by the verified, dedicated managed headless-shell launcher. */
  preserveHeadlessSessionCookies?: boolean;
  headlessSessionCookies?: HeadlessSessionCookies;
  /** Attach every page target (popups included) at the browser level as it is
   * created, paused until set up. Defaults to on for managed Chromium. */
  targetAutoAttach?: boolean;
  /** Install a virtual WebAuthn authenticator into every page target. Acting
   * on a tab then brings it to the front first: WebAuthn needs page focus. */
  passkeys?: BrowserPasskeyManager;
  /** Test seam for the navigation commit deadline. */
  navigationCommitTimeoutMs?: number;
  /** Windowed browser on a display without occlusion tracking: minimize its
   * windows after this long without any use, so idle pages stop rendering,
   * and present them again before the next use. */
  parkIdleWindowsAfterMs?: number;
};

export type BrowserSessionEmulation = {
  locale: string | null;
  timezone: string | null;
  geolocation: {
    latitude: number;
    longitude: number;
    accuracyMeters: number;
  } | null;
};

export type BrowserUserAgentMetadata = ClientHintsMetadata;

/** The User-Agent this controller presents on every scope it can reach. */
export type PresentedUserAgent = { userAgent: string; userAgentMetadata: BrowserUserAgentMetadata };

/** How a tab's navigation treats a page that fails to load. */
export type BrowserTabNavigationOptions = {
  /** Reopening a saved tab: when its page can't load (the host is unreachable
   * or no longer resolves), keep the tab open on the browser's error page with
   * its URL, as the browser's own session restore does, instead of failing.
   * Navigation policy refusals and invalid URLs still fail. */
  keepTabOnLoadError?: boolean;
  /** With keepTabOnLoadError, a saved tab whose server does not answer in
   * time is kept too, on the browser's own timed-out error page with its URL
   * (net::ERR_TIMED_OUT), as the browser shows once it gives up. A tab left
   * loading instead would hold every read of it until the server answered. */
  keepTabOnTimeout?: boolean;
};

export type BrowserRuntimeSnapshot = {
  engine: "chromium" | "chrome" | "lightpanda";
  engineVersion: string | null;
  tabs: Array<{ url: string; selected: boolean }>;
};
