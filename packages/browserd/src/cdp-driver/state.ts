import {
  BROWSER_NAVIGATION_COMMIT_TIMEOUT_MS,
  type BrowserActionCommand as BrowserActionCommandValue,
  type BrowserClipboard as BrowserClipboardValue,
  type BrowserExternalAuthResult as BrowserExternalAuthResultValue,
  BrowserTarget,
  type BrowserTarget as BrowserTargetValue,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { InteractionDefiniteDriverError } from "@opengeni/interaction";
import { randomUUID } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import type { OwnedTabsState } from "../attached-tab-ledger";
import { CdpCommandTimeoutError, CdpConnection, CdpProtocolError, CdpTransportError } from "../cdp";
import type { CdpAccessibilitySnapshot } from "../cdp-accessibility";
import {
  type HeadlessSessionCookies,
  validateHeadlessSessionCookies,
} from "../headless-session-cookies";
import type { BrowserPasskeyManager } from "../passkeys";
import type { BrowserRelaunchedTabs } from "../stopped-browser-tabs";
import { BrowserWindowParking } from "../window-parking";
import {
  type GoneBrowserTarget,
  MAX_GONE_TARGETS,
  type ReloadedBrowserTab,
  goneBrowserTargetMessage,
  reloadedTabNotice,
} from "./gone-tabs";
import { AttachmentChangedError } from "./limits";
import {
  absoluteTargetUrl,
  generation,
  isVisibleTarget,
  normalizeTargetInfo,
  targetKind,
  visiblePageTargets,
} from "./tabs";
import type {
  AgentBrowserDriverOptions,
  BrowserCdpConnection,
  BrowserCommandRunner,
  BrowserSessionEmulation,
  BrowserUserAgentMetadata,
  PersonDialogs,
  PresentedUserAgent,
  TargetInfo,
  TargetScreencast,
  TargetState,
  ViewportEmulation,
} from "./types";

/** How long a navigation may wait for its server to answer before the tab
 * stops loading. Chromium itself waits for the operating system's connect
 * timeout, which outlives every caller's deadline. */
const NAVIGATION_COMMIT_TIMEOUT_MS = BROWSER_NAVIGATION_COMMIT_TIMEOUT_MS;

function hasBrowserEmulation(
  value: BrowserSessionEmulation | undefined,
): value is BrowserSessionEmulation {
  return Boolean(
    value && (value.locale !== null || value.timezone !== null || value.geolocation !== null),
  );
}

/** What one driver knows about its browser: options, the connection, open tabs and the ids callers use for them. @internal */
export class BrowserDriverState {
  readonly fencedInputBatches = true;
  get focusedInputObservations(): boolean {
    return this.engine !== "lightpanda";
  }
  get networkNotice(): string | null {
    return this.runner.networkNotice ?? null;
  }
  get display(): "window" | "offscreen" | null {
    return this.runner.display ?? null;
  }
  /** The load error of the page start() opened and kept on the browser's
   * error page (keepTabOnLoadError), such as net::ERR_CONNECTION_REFUSED. */
  startLoadError: string | null = null;
  protected readonly browserSessionId: string;
  protected readonly controllerGeneration: string;
  protected readonly runner: BrowserCommandRunner;
  protected connectionEndpoint: string | null = null;
  private readonly now: () => Date;
  protected readonly createId: () => string;
  /** Private physical-process fence. Provider target/loader ids are not
   * required to be globally unique and may repeat after crash recovery. */
  protected physicalGeneration: string;
  protected readonly engine: "chromium" | "chrome" | "lightpanda";
  protected readonly targetLifecycle: "runner" | "cdp";
  protected readonly ownedTabs: AgentBrowserDriverOptions["ownedTabs"] | null;
  protected readonly navigationCommitTimeoutMs: number;
  /** Tabs this session created, in a browser it does not own. */
  protected readonly createdTargetIds = new Set<string>();
  /** Hidden tabs this driver opened only to read the browser's User-Agent
   * metadata. Never pages: Chrome acknowledges closing one before it is gone,
   * and until then lists it, and attaches to it, like any other page. */
  protected readonly metadataTargetIds = new Set<string>();
  /** Blank tabs this session closed itself, most recent last. */
  protected readonly closedBlankTargetIds = new Set<string>();
  /** Tabs that vanished while this driver knew them, or that a relaunch
   * replaced, most recent last: a later call naming one learns why. */
  protected readonly goneTargets = new Map<string, GoneBrowserTarget>();
  /** Tabs a relaunch reopened under their earlier IDs whose reload the agent
   * has not been told of yet, by tab ID. The next observation the agent's
   * tools receive for one says so. */
  private readonly reloadedTabs = new Map<string, ReloadedBrowserTab>();
  /** Tabs a close-tab call of this driver is closing. */
  protected readonly closingTargetIds = new Set<string>();
  /** Settles when the tab closes started so far have ended. */
  protected tabClosing: Promise<void> = Promise.resolve();
  /** The tab an earlier runtime of this session was using; start continues
   * in it rather than opening another. */
  protected rebindTargetId: string | null = null;
  /** The tabs an earlier runtime of this session opened, most recent first:
   * start carries on in one of them when the selected one is gone. */
  protected rebindCandidates: string[] = [];
  private reportedOwnedTabs = "";
  protected readonly tabControl: boolean;
  /** Cleared once the browser refuses focus emulation, so later targets keep
   * working without it instead of each paying the refusal. */
  protected focusEmulation: boolean;
  protected readonly frameStreaming: boolean;
  protected readonly emulation: BrowserSessionEmulation | null;
  protected readonly permissionControl: boolean | "opened_tabs";
  protected readonly browserContextId: string | undefined;
  protected readonly attachTimeoutMs: number | undefined;
  protected readonly personDialogs: PersonDialogs | undefined;
  /** Tabs in front whose page did not answer, by the browser's own ID: a
   * dialog only the person sees may hold them. Cleared once one answers. */
  protected readonly unansweredTabs = new Set<string>();
  /** Shorter attach deadlines while checking whether such a tab's page
   * answers, by the browser's own ID. */
  protected readonly probeDeadlines = new Map<string, number>();
  protected readonly ownedDownloads = new Set<string>();
  protected readonly userAgentMetadataSource: "chrome_internal" | "intercepted_local";
  protected userAgentMetadataPromise: Promise<BrowserUserAgentMetadata> | null = null;
  protected readonly completeClientHints: boolean;
  /** Completed Client Hints for this browser connection; null when Chrome's
   * own hints are already complete. */
  protected presentedUserAgent: PresentedUserAgent | null = null;
  /** Auto-attached page and frame sessions that hold the presented User-Agent,
   * with the listeners that extend it to their child frames. */
  protected readonly presentationSessions = new Map<
    string,
    { parent: string | null; stop: Array<() => void> }
  >();
  protected readonly resolveWorkspaceFiles:
    | ((operationId: string, workspaceFileIds: readonly string[]) => Promise<readonly string[]>)
    | undefined;
  protected readonly downloadDirectory: string | null;
  protected readonly downloadEvents: AgentBrowserDriverOptions["downloadEvents"];
  protected readonly downloadsSavedByPerson: boolean;
  protected readonly connect: (endpoint: string) => Promise<BrowserCdpConnection>;
  protected readonly states = new Map<string, TargetState>();
  /** Only fitted sizes carry to tabs that were opened after the panel fit. */
  protected fittedViewport: { viewport: ViewportEmulation; preexisting: Set<string> } | null = null;
  /** Each tab's own emulated size, re-applied when the tab is attached again
   * (Chromium drops the override with the attachment). */
  protected readonly targetViewports = new Map<string, ViewportEmulation>();
  protected readonly firstSeenAt = new Map<string, string>();
  protected readonly attaching = new Map<string, Promise<TargetState>>();
  protected readonly attachingSessions = new Map<string, string>();
  /** Tabs whose renderer process died. Cleared when the tab attaches healthily again. */
  protected readonly crashedTargets = new Set<string>();
  /** Tabs a relaunch reopened that have not attached since, by the browser's
   * own ID. Chrome restores only the first few tabs' pages and leaves the
   * rest without a renderer until they are used, which a first attachment
   * would otherwise take for a crash. The value is when a load this driver
   * started stops being waited for; null before one started. */
  protected readonly restoredTargets = new Map<string, number | null>();
  protected readonly targetPhysicalGenerations = new Map<string, string>();
  /**
   * What a tab's ended debugger attachment knew of its document, kept until
   * the tab is attached again. Another extension adding a frame (a password
   * manager's inline menu) ends the attachment without changing the page;
   * when the new attachment finds the same document, it keeps the old
   * authority, so an observation made just before still holds.
   */
  protected readonly endedAttachments = new Map<
    string,
    {
      authorityGeneration: string;
      /** The authority minted when the attachment ended; a later end replaces it. */
      replacedBy: string;
      loaderId: string;
      frameId: string;
      accessibility: CdpAccessibilitySnapshot | null;
      accessibilityBounded: boolean;
      /** The ended attachment's drawn document; the same document has still drawn. */
      inputDrawnDocument?: string;
    }
  >();
  protected connection: BrowserCdpConnection | null = null;
  protected connectionPromise: Promise<BrowserCdpConnection> | null = null;
  protected selectedTargetId: string | null = null;
  protected userAgent = "";
  protected browserProduct = "";
  protected browserUnsubscribe: Array<() => void> = [];
  protected clipboardRevision = 0;
  protected clipboardText = "";
  protected clipboardSource: BrowserClipboardValue["source"] = "empty";
  protected clipboardSourceTargetId: string | null = null;
  protected clipboardUpdatedAt: string | null = null;
  protected readonly externalAuthResults = new Map<
    string,
    { digest: string; result: BrowserExternalAuthResultValue }
  >();
  protected started = false;
  protected readonly preserveHeadlessSessionCookies: boolean;
  protected headlessSessionCookies: HeadlessSessionCookies | null;
  protected readonly targetAutoAttach: boolean;
  protected readonly passkeys: BrowserPasskeyManager | null;
  /** Browser-level auto-attached session per page target (never the state session). */
  protected readonly autoSessions = new Map<string, string>();
  /** Listeners of each auto-attached shared worker session, by session id. */
  protected readonly sharedWorkerSessions = new Map<string, Array<() => void>>();
  /** Page target last brought to the front by this controller, when known. */
  protected frontTargetId: string | null = null;
  /**
   * Tab IDs callers see, keyed by the browser's own target ID, and back. A
   * tab's ID is the browser's ID for it, except for a tab that a relaunched
   * browser reopened: that tab keeps the ID it had before the relaunch
   * (adoptTabIds). Everything inside this driver uses the browser's IDs. Every
   * public method takes tab IDs and returns tab IDs.
   */
  private readonly tabIdsByBrowserId = new Map<string, string>();
  private readonly browserIdsByTabId = new Map<string, string>();
  protected readonly windowParking: BrowserWindowParking | null;

  constructor(options: AgentBrowserDriverOptions) {
    if (
      options.browserContextId !== undefined &&
      (!options.browserContextId ||
        options.targetLifecycle !== "cdp" ||
        options.runner.externalAuth ||
        (options.engine !== undefined && options.engine !== "chromium"))
    ) {
      throw new Error("ephemeral contexts require Chromium CDP lifecycle without external auth");
    }
    this.browserContextId = options.browserContextId;
    this.browserSessionId = options.browserSessionId;
    this.controllerGeneration = options.controllerGeneration;
    this.runner = options.runner;
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomUUID;
    this.physicalGeneration = randomUUID();
    this.engine = options.engine ?? "chromium";
    this.preserveHeadlessSessionCookies = options.preserveHeadlessSessionCookies ?? false;
    if (
      (this.preserveHeadlessSessionCookies || options.headlessSessionCookies) &&
      (this.engine !== "chromium" || (options.targetLifecycle ?? "runner") !== "runner")
    ) {
      throw new Error("Headless cookie state requires its dedicated managed launcher");
    }
    if (options.headlessSessionCookies && !this.preserveHeadlessSessionCookies)
      throw new Error("Headless cookie state requires its verified shell launcher");
    this.headlessSessionCookies = options.headlessSessionCookies
      ? validateHeadlessSessionCookies(options.headlessSessionCookies)
      : null;
    this.targetLifecycle = options.targetLifecycle ?? "runner";
    this.ownedTabs = options.ownedTabs ?? null;
    if (this.ownedTabs?.previous) {
      for (const targetId of this.ownedTabs.previous.created) this.createdTargetIds.add(targetId);
      for (const targetId of this.ownedTabs.previous.closedBlank)
        this.closedBlankTargetIds.add(targetId);
      this.rebindTargetId = this.ownedTabs.previous.selected;
      this.rebindCandidates = [...this.ownedTabs.previous.created].reverse();
    }
    this.navigationCommitTimeoutMs =
      options.navigationCommitTimeoutMs ?? NAVIGATION_COMMIT_TIMEOUT_MS;
    this.tabControl = options.tabControl ?? true;
    this.focusEmulation = options.focusEmulation ?? false;
    this.frameStreaming = options.frameStreaming ?? true;
    this.emulation = hasBrowserEmulation(options.emulation) ? options.emulation : null;
    this.permissionControl = options.permissionControl ?? true;
    this.attachTimeoutMs = options.attachTimeoutMs;
    this.personDialogs = options.personDialogs;
    this.targetAutoAttach = options.targetAutoAttach ?? this.engine === "chromium";
    this.passkeys = options.passkeys ?? null;
    this.userAgentMetadataSource = options.userAgentMetadataSource ?? "chrome_internal";
    this.completeClientHints = options.completeClientHints ?? false;
    this.resolveWorkspaceFiles = options.resolveWorkspaceFiles;
    this.downloadDirectory = options.downloadDirectory
      ? resolvePath(options.downloadDirectory)
      : null;
    this.downloadEvents = options.downloadEvents;
    this.downloadsSavedByPerson = options.downloadsSavedByPerson ?? false;
    this.connect = options.connect ?? (async (endpoint) => await CdpConnection.connect(endpoint));
    this.windowParking =
      options.parkIdleWindowsAfterMs === undefined
        ? null
        : new BrowserWindowParking({
            idleMs: options.parkIdleWindowsAfterMs,
            connection: () => this.connection,
            pageTargetIds: async () => {
              const connection = this.connection;
              if (!connection) return [];
              return visiblePageTargets(await this.targetInfos(connection)).map(
                (target) => target.targetId,
              );
            },
            // Focus emulation keeps every tab rendering as if it were being
            // captured; it is only needed while the browser is in use.
            suspendRendering: async () => await this.setTabFocusEmulation(false),
            resumeRendering: async () => await this.setTabFocusEmulation(true),
            onError: (phase, error) =>
              console.info(
                JSON.stringify({
                  event: "browser.window_parking.failed",
                  browserSessionId: this.browserSessionId,
                  phase,
                  error: errorMessage(error),
                  at: new Date().toISOString(),
                }),
              ),
          });
  }

  /** Keeps this browser's windows presented (not parked) until the returned
   * release is called. A no-op for browsers that never park their windows. */
  async acquirePresence(): Promise<() => void> {
    return this.windowParking ? await this.windowParking.acquire() : () => undefined;
  }

  private async setTabFocusEmulation(enabled: boolean): Promise<void> {
    const connection = this.connection;
    if (!connection || !this.focusEmulation) return;
    const results = await Promise.allSettled(
      [...this.states.values()].map(
        async (state) =>
          await connection.send(
            "Emulation.setFocusEmulationEnabled",
            { enabled },
            { sessionId: state.sessionId, timeoutMs: 2_000 },
          ),
      ),
    );
    // A tab that closed meanwhile refuses the command; nothing is left to do.
    const failure = results.find(
      (result): result is PromiseRejectedResult =>
        result.status === "rejected" && !(result.reason instanceof CdpProtocolError),
    );
    if (failure) throw failure.reason;
  }

  /** Bounded browser liveness probe for the supervisor's recovery path.
   * Renderer stalls and command deadlines do not prove browser loss: replacing
   * a live browser would discard document state that URL restoration cannot recover. */
  async isAvailable(): Promise<boolean> {
    if (!this.started || !this.connection) return false;
    try {
      await this.connection.send("Browser.getVersion", {}, { timeoutMs: 2_000 });
      return true;
    } catch (error) {
      return error instanceof CdpCommandTimeoutError || !(error instanceof CdpTransportError);
    }
  }

  /** Whether the browser answered a bounded probe ("connected"), its
   * connection is gone ("lost"), or it did not answer in time
   * ("unresponsive"), which proves neither. */
  async connectionState(): Promise<"connected" | "lost" | "unresponsive"> {
    if (!this.started || !this.connection) return "lost";
    try {
      await this.connection.send("Browser.getVersion", {}, { timeoutMs: 2_000 });
      return "connected";
    } catch (error) {
      if (error instanceof CdpCommandTimeoutError) return "unresponsive";
      return error instanceof CdpTransportError ? "lost" : "connected";
    }
  }

  protected recordCreatedTarget(targetId: string): void {
    if (!this.ownedTabs) return;
    this.createdTargetIds.add(targetId);
    this.ownedTabsChanged();
  }

  /** Report the tracked tabs to the owner's ledger when they changed. */
  protected ownedTabsChanged(): void {
    const onChange = this.ownedTabs?.onChange;
    if (!onChange) return;
    const tabs: OwnedTabsState = {
      created: [...this.createdTargetIds],
      selected: this.selectedTargetId,
      closedBlank: [...this.closedBlankTargetIds],
    };
    const serialized = JSON.stringify(tabs);
    if (serialized === this.reportedOwnedTabs) return;
    this.reportedOwnedTabs = serialized;
    try {
      onChange(tabs);
    } catch {
      // Recording is the owner's concern; it never fails browser work.
    }
  }

  get requiresExplicitProfileRestore(): boolean {
    return this.preserveHeadlessSessionCookies;
  }

  /** When the most recent JavaScript dialog still waiting for an answer
   * opened (epoch milliseconds), or null when none is. Chrome offers a dialog
   * only to the debugger that was attached when it opened: one attached later
   * can neither see nor answer it, and the page stays blocked. Letting go of
   * the browser now would strand it. */
  openDialogSince(): number | null {
    let newest: number | null = null;
    for (const state of this.states.values()) {
      if (!state.dialog) continue;
      const openedAt = Date.parse(state.dialog.openedAt);
      if (Number.isFinite(openedAt) && (newest === null || openedAt > newest)) newest = openedAt;
    }
    return newest;
  }

  protected failScreencast(state: TargetState, screencast: TargetScreencast, error: Error): void {
    if (state.screencasts.get(screencast.key) !== screencast) return;
    state.screencasts.delete(screencast.key);
    screencast.unsubscribe();
    screencast.fallbackAbort.abort();
    for (const subscription of screencast.subscriptions.values()) subscription.fail(error);
    screencast.subscriptions.clear();
  }

  private failAllScreencasts(state: TargetState, error: Error): void {
    for (const screencast of [...state.screencasts.values()]) {
      this.failScreencast(state, screencast, error);
    }
  }

  protected assertExpectedGenerations(
    command: BrowserActionCommandValue,
    state: TargetState,
  ): void {
    if (command.browserSessionId !== this.browserSessionId) {
      throw new InteractionDefiniteDriverError(
        "resource_not_found",
        "browser command targets another browser session",
      );
    }
    if (command.controllerGeneration !== this.controllerGeneration) {
      throw new InteractionDefiniteDriverError(
        "controller_stale",
        "browser command targets an earlier controller",
      );
    }
    if (command.expectedTargetGeneration !== this.targetGeneration(state.targetId)) {
      throw new InteractionDefiniteDriverError(
        "target_stale",
        "browser command targets an earlier target generation",
      );
    }
    if (command.expectedDocumentGeneration !== state.documentGeneration) {
      throw new InteractionDefiniteDriverError(
        "document_stale",
        "browser command targets an earlier document",
      );
    }
    if (command.expectedFrameId !== state.frameGeneration) {
      throw new InteractionDefiniteDriverError(
        "frame_stale",
        "browser command targets an earlier frame generation",
      );
    }
  }

  protected targetFromInfo(info: TargetInfo, state: TargetState | null): BrowserTargetValue {
    return BrowserTarget.parse({
      id: this.tabIdOf(info.targetId),
      browserSessionId: this.browserSessionId,
      controllerGeneration: this.controllerGeneration,
      targetGeneration: this.targetGeneration(info.targetId),
      documentGeneration: state?.documentGeneration ?? null,
      kind: targetKind(info),
      title: info.title,
      // Chromium can briefly report ":" or an empty main-frame URL during
      // target creation. Use the first absolute URL so an accepted tab create
      // cannot turn into a schema-validation 500.
      url: absoluteTargetUrl(state?.frame.url) ?? absoluteTargetUrl(info.url) ?? "about:blank",
      selected: this.selectedTargetId === info.targetId,
      attached: state !== null,
      createdAt: state?.createdAt ?? this.firstSeen(info.targetId),
    });
  }

  protected targetGeneration(targetId: string): string {
    return generation(
      "target",
      this.browserSessionId,
      this.controllerGeneration,
      this.targetPhysicalGeneration(targetId),
      targetId,
    );
  }

  protected targetPhysicalGeneration(targetId: string): string {
    return this.targetPhysicalGenerations.get(targetId) ?? this.physicalGeneration;
  }

  protected assertCurrentTargetState(state: TargetState): void {
    if (
      this.states.get(state.targetId) !== state ||
      this.targetPhysicalGeneration(state.targetId) !== state.authorityGeneration
    ) {
      throw new AttachmentChangedError();
    }
  }

  protected contextScope(): { browserContextId?: string } {
    return this.browserContextId ? { browserContextId: this.browserContextId } : {};
  }

  protected async targetInfos(connection: BrowserCdpConnection): Promise<TargetInfo[]> {
    const response = await connection.send<{ targetInfos?: unknown }>("Target.getTargets");
    if (!Array.isArray(response.targetInfos))
      throw new Error("CDP returned an invalid target list");
    return response.targetInfos
      .map(normalizeTargetInfo)
      .filter(
        (target) =>
          !this.metadataTargetIds.has(target.targetId) &&
          (this.browserContextId === undefined ||
            target.browserContextId === this.browserContextId),
      );
  }

  protected async requireTargetInfo(
    connection: BrowserCdpConnection,
    targetId: string,
  ): Promise<TargetInfo> {
    const info = (await this.targetInfos(connection)).find(
      (candidate) => candidate.targetId === targetId,
    );
    if (!info || !isVisibleTarget(info)) {
      if (!info && this.closedBlankTargetIds.has(targetId))
        throw this.closedBlankTargetError(targetId);
      throw this.missingTargetError(info ? null : targetId);
    }
    return info;
  }

  /** The ID callers know a tab by, from the browser's ID for it. */
  protected tabIdOf(browserTargetId: string): string {
    return this.tabIdsByBrowserId.get(browserTargetId) ?? browserTargetId;
  }

  /** The browser's ID for the tab a caller names. */
  protected browserTargetIdOf(tabId: string): string {
    return this.browserIdsByTabId.get(tabId) ?? tabId;
  }

  /** No open tab has this browser target ID: say why when this driver knows,
   * and how to carry on. */
  protected missingTargetError(browserTargetId: string | null): InteractionDefiniteDriverError {
    return new InteractionDefiniteDriverError(
      "target_not_found",
      goneBrowserTargetMessage(
        browserTargetId ? (this.goneTargets.get(this.tabIdOf(browserTargetId)) ?? null) : null,
      ),
    );
  }

  /** A tab this driver knew closed. A close this driver asked for says so;
   * any other close came from the page or from someone using the browser. */
  protected rememberClosedTarget(targetId: string, byCloseCall = false): void {
    const closing = byCloseCall || this.closingTargetIds.has(targetId);
    const tabId = this.tabIdOf(targetId);
    const existing = this.goneTargets.get(tabId);
    if (existing?.kind === "relaunched") return;
    if (existing && !closing) return;
    if (!closing && !this.firstSeenAt.has(targetId) && !this.states.has(targetId)) return;
    this.rememberGoneTarget(tabId, {
      kind: "closed",
      at: this.timestamp().replace(/\.\d{3}Z$/u, "Z"),
      byCloseCall: closing,
    });
  }

  private rememberGoneTarget(tabId: string, gone: GoneBrowserTarget): void {
    this.reloadedTabs.delete(tabId);
    this.goneTargets.delete(tabId);
    this.goneTargets.set(tabId, gone);
    while (this.goneTargets.size > MAX_GONE_TARGETS) {
      this.goneTargets.delete(this.goneTargets.keys().next().value!);
    }
  }

  /** The notice for an observation of this tab the agent receives, when a
   * relaunch reloaded its page and the agent was not told yet; said once. */
  takeReloadedTabNotice(tabId: string): string | null {
    const reloaded = this.reloadedTabs.get(tabId) ?? null;
    this.reloadedTabs.delete(tabId);
    return reloaded ? reloadedTabNotice(reloaded) : null;
  }

  /**
   * Give tabs the IDs they had before: each pair names a tab ID callers
   * already hold and the browser's ID for the open tab it now names. A pair
   * is skipped when either side already belongs to another tab, so one tab
   * never has two IDs and one ID never names two tabs.
   */
  adoptTabIds(tabs: ReadonlyArray<{ tabId: string; browserTargetId: string }>): void {
    for (const { tabId, browserTargetId } of tabs) {
      if (tabId === browserTargetId) continue;
      if (this.tabIdsByBrowserId.has(browserTargetId) || this.browserIdsByTabId.has(tabId))
        continue;
      // The ID names an open tab of its own (never true of IDs this driver
      // has not seen, as browser target IDs are unique).
      if (this.firstSeenAt.has(tabId) || this.states.has(tabId)) continue;
      this.tabIdsByBrowserId.set(browserTargetId, tabId);
      this.browserIdsByTabId.set(tabId, browserTargetId);
      this.goneTargets.delete(tabId);
    }
  }

  /** The tab IDs this driver gave tabs other than the browser's own IDs for
   * them (adoptTabIds), for a later controller on the same browser. Tabs
   * known to be closed are left out. */
  adoptedTabIds(): Array<{ tabId: string; browserTargetId: string }> {
    return [...this.tabIdsByBrowserId]
      .filter(([, tabId]) => !this.goneTargets.has(tabId))
      .map(([browserTargetId, tabId]) => ({ tabId, browserTargetId }));
  }

  /** These tabs are ones the browser reopened from its last session. One the
   * browser has not loaded yet has no page process until it is shown, so its
   * first use loads its page, as showing it would, instead of reporting it
   * as crashed. Tabs already in use are left alone. */
  noteRestoredTargets(targetIds: readonly string[]): void {
    for (const targetId of targetIds) {
      if (!this.states.has(targetId)) this.restoredTargets.set(targetId, null);
    }
  }

  /** The browser this driver runs replaced an earlier one and reopened its
   * tabs. Each reopened tab keeps its earlier ID; a call naming an earlier tab
   * that no reopened tab shows learns why it is gone, and the first result
   * about a reopened tab says that its page reloaded. */
  noteRelaunchedTabs(relaunched: BrowserRelaunchedTabs): void {
    this.restoredTargets.clear();
    this.noteRestoredTargets(
      relaunched.restoredTargetIds ??
        relaunched.tabs.flatMap((tab) => (tab.replacementId ? [tab.replacementId] : [])),
    );
    this.adoptTabIds(
      relaunched.tabs.flatMap((tab) =>
        tab.replacementId ? [{ tabId: tab.targetId, browserTargetId: tab.replacementId }] : [],
      ),
    );
    const reloaded: ReloadedBrowserTab = {
      reason: relaunched.reason,
      ...(relaunched.idleReleaseMinutes !== undefined
        ? { idleReleaseMinutes: relaunched.idleReleaseMinutes }
        : {}),
    };
    for (const tab of relaunched.tabs) {
      if (this.browserIdsByTabId.has(tab.targetId)) {
        // Reopened under its earlier ID: the same page, loaded again.
        if (this.browserIdsByTabId.get(tab.targetId) === tab.replacementId) {
          this.reloadedTabs.set(tab.targetId, reloaded);
        }
        continue;
      }
      this.rememberGoneTarget(tab.targetId, {
        kind: "relaunched",
        reason: relaunched.reason,
        ...(relaunched.idleReleaseMinutes !== undefined
          ? { idleReleaseMinutes: relaunched.idleReleaseMinutes }
          : {}),
      });
    }
  }

  /** The session closed its own empty tab when it last let go of the
   * person's browser: say so, and where to continue. */
  protected closedBlankTargetError(targetId: string): InteractionDefiniteDriverError {
    const current = this.selectedTargetId ? this.tabIdOf(this.selectedTargetId) : null;
    return new InteractionDefiniteDriverError(
      "target_not_found",
      `browser target does not exist: this session closed this empty tab after it stopped using it${current && current !== targetId ? `; its current tab is ${current}` : ""}`,
    );
  }

  protected removeState(targetId: string, preserveFirstSeen = false): void {
    // A closed or destroyed tab is gone; a crashed one that we only detached from stays marked.
    if (!preserveFirstSeen) this.crashedTargets.delete(targetId);
    const state = this.states.get(targetId);
    if (!state) return;
    this.failAllScreencasts(state, new CdpTransportError("browser target closed"));
    for (const unsubscribe of state.unsubscribe) unsubscribe();
    for (const oopif of state.oopifs.values()) {
      for (const stop of oopif.unsubscribe.splice(0)) stop();
    }
    for (const worker of state.workers.values()) {
      for (const stop of worker.unsubscribe.splice(0)) stop();
    }
    state.workers.clear();
    this.states.delete(targetId);
    if (!preserveFirstSeen) {
      this.firstSeenAt.delete(targetId);
      this.targetViewports.delete(targetId);
      this.endedAttachments.delete(targetId);
      this.restoredTargets.delete(targetId);
    }
  }

  protected firstSeen(targetId: string): string {
    const existing = this.firstSeenAt.get(targetId);
    if (existing) return existing;
    const createdAt = this.timestamp();
    this.firstSeenAt.set(targetId, createdAt);
    return createdAt;
  }

  protected timestamp(): string {
    return this.now().toISOString();
  }
}
