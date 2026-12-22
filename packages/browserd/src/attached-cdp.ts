import { InteractionControllerError, InteractionDefiniteDriverError } from "@opengeni/interaction";
import { randomUUID } from "node:crypto";
import { AttachedBrowserBridgeError } from "./attached-bridge";
import {
  type AttachedBrowserBridgeTransport,
  type AttachedTab,
  type BridgeDebuggerEvent,
  type EventListener,
  attachmentScope,
  debuggerHolders,
  holderKey,
} from "./attached-cdp/bridge";
import {
  type FoundDownload,
  boundedInteger,
  boundedString,
  boundedTimeout,
  boundedUrl,
  eventKey,
  listenerCount,
  mayChangePageContent,
  nestedSessionId,
  parseDebuggerEvent,
  parseFoundDownloads,
  profileReconnectedError,
  requireTab,
  requireTabs,
  requireTargetId,
} from "./attached-cdp/events";
import {
  EndedAttachmentRefusal,
  attachRefusal,
  chromeDetachedDuringCommand,
  chromeFrameRefusal,
  chromeNotAttached,
  chromeProtocolRefusal,
  closeTabFailure,
  commandFrameRefusal,
  mapBridgeError,
} from "./attached-cdp/refusals";
import {
  attachedChromePageRestriction,
  restrictedPageError,
} from "./attached-cdp/restricted-pages";
import {
  ATTACHED_SITE_PERMISSIONS,
  SITE_PERMISSIONS_OUTDATED,
  SITE_PERMISSION_TAB_CHANGED,
  SITE_PERMISSION_UNSUPPORTED,
  sitePermissionRefusal,
} from "./attached-cdp/site-permissions";
import { requireRecord } from "./attached-cdp/values";
import {
  CdpCommandTimeoutError,
  type CdpEvent,
  CdpProtocolError,
  CdpSessionDetachedError,
  CdpTransportError,
} from "./cdp";
import type { BrowserCdpConnection, BrowserCommandRunner } from "./cdp-driver";

export {
  type AttachedBrowserBridgeTransport,
  type AttachedBrowserBridgeConnector,
  connectAttachedBrowserBridge,
  attachedDebuggerHeld,
  ReconnectingAttachedBridge,
} from "./attached-cdp/bridge";
export * from "./attached-cdp/launch";
export { chromeProtocolRefusal } from "./attached-cdp/refusals";
export { attachedChromePageRestriction } from "./attached-cdp/restricted-pages";
export * from "./attached-cdp/tab-ledger-settlement";

const POLL_INTERVAL_MS = 50;

// A connection nobody has used for a while (an open session waiting for its
// next instruction) polls slowly: each poll is a native-messaging round trip
// into the person's browser. Polling stays fast while a command or event wait
// is running, any new one wakes an idle wait at once, and flushes still wait
// for the next batch, so actions never see the slower interval.
const POLL_IDLE_INTERVAL_MS = 1_000;

const POLL_ACTIVE_WINDOW_MS = 2_000;

const POLL_LIMIT = 1_000;

// Bound on waiting for events the extension already holds to reach listeners.
// Polling normally delivers them within one interval; this only stops a
// stalled bridge from holding an action open.
const EVENT_FLUSH_LIMIT_MS = 1_000;

const MAX_EVENT_LISTENERS = 16_384;

// Chrome reports the debugger detach that ends a refused navigation on its own
// event stream, usually just before or after the failed command's reply.
const REFUSED_NAVIGATION_DETACH_WAIT_MS = 1_000;

// A page command's deadline when its caller sets none, as on a direct CDP
// connection: a page that stops answering (a dialog it opened before the
// debugger attached blocks it) must fail the command, not hold it forever.
const PAGE_COMMAND_TIMEOUT_MS = 30_000;

// Retry bounds while the event stream is re-established after it broke.
const RESYNC_RETRY_MIN_MS = 100;

const RESYNC_RETRY_MAX_MS = 5_000;

// A tab's download events name the download but not the file Chrome saved;
// the extension finds that in Chrome's download list. A download is looked up
// among those of its address started shortly before its event arrived, and
// Chrome may list it as complete a moment after reporting it complete.
const DOWNLOAD_START_SLACK_MS = 5_000;

const DOWNLOAD_FIND_ATTEMPTS = 10;

const DOWNLOAD_FIND_RETRY_MS = 200;

const MAX_TRACKED_DOWNLOADS = 1_000;

export class AttachedChromeRunner implements BrowserCommandRunner {
  async terminate(): Promise<void> {
    await this.connection.shutdown();
  }

  readonly run = async <T = unknown>(args: readonly string[]): Promise<T> => {
    if (args[0] === "get" && args[1] === "cdp-url" && args.length === 2) {
      return { cdpUrl: "opengeni-attached://local" } as T;
    }
    if (args[0] === "open" && args.length <= 2) {
      if (args[1]) {
        const result = await this.bridge.request<{ tab: AttachedTab }>({
          type: "tabs.create",
          url: args[1],
        });
        const tab = requireTab(result.tab);
        return { url: tab.url ?? args[1], targetId: tab.id } as T;
      }
      const listed = await this.bridge.request<{ tabs: AttachedTab[] }>({ type: "tabs.list" });
      const current =
        requireTabs(listed.tabs).find((tab) => tab.active && tab.controllable) ??
        requireTabs(listed.tabs).find((tab) => tab.controllable);
      if (current) return { url: current.url ?? "about:blank" } as T;
      const created = await this.bridge.request<{ tab: AttachedTab }>({
        type: "tabs.create",
        url: "about:blank",
      });
      const tab = requireTab(created.tab);
      return { url: tab.url ?? "about:blank", targetId: tab.id } as T;
    }
    if (args[0] === "close" && args.length === 1) {
      await this.connection.shutdown();
      return {} as T;
    }
    throw new Error("attached Chrome runner received an unsupported lifecycle command");
  };

  constructor(
    private readonly bridge: AttachedBrowserBridgeTransport,
    private readonly connection: AttachedChromeCdpConnection,
  ) {}
}

export class AttachedChromeCdpConnection implements BrowserCdpConnection {
  private readonly listeners = new Map<string, Set<EventListener>>();
  private readonly sessionTabs = new Map<string, string>();
  private readonly tabSessions = new Map<string, string>();
  private readonly attachedTabs = new Set<string>();
  private readonly canceledTabs = new Set<string>();
  private readonly tabDetachEpochs = new Map<string, number>();
  private readonly pendingInput = new Map<string, number>();
  private readonly uncertainTabs = new Set<string>();
  // The debugger session of each tab on which Chrome last refused a command
  // because of another extension's frame. Chrome also refuses that way just
  // before it reports ending the attachment, so the first refusal ends the
  // attachment; only a refusal on a later session is reported as lasting.
  private readonly frameRefusedSessions = new Map<string, string>();
  // The extension's number for each tab's current debugger attachment, sent
  // with every command so the extension refuses one whose attachment ended.
  // Extensions that predate it report none.
  private readonly tabAttachments = new Map<string, number>();
  private readonly browserName: string;
  private readonly browserVersion: string;
  private readonly browserPlatform: NodeJS.Platform;
  private cursor = 0;
  // The extension worker's event stream the cursor counts in. A new worker
  // (Chrome restarts extension workers at will, keeping their tabs and
  // debugger attachments) starts its buffer again under a new stream.
  // Extensions that predate it name none.
  private stream: string | null = null;
  private pollTask: Promise<void> | null = null;
  private pollReady: Promise<void> | null = null;
  private wakePoll: (() => void) | null = null;
  // When a command was last sent or finished, or an event last arrived.
  private lastActivityAt = Date.now();
  // Commands and event waits still running; polling stays fast while any are.
  private inFlight = 0;
  // Whether the poll loop is waiting the slow idle interval.
  private pollingIdle = false;
  private readonly flushWaiters = new Set<{ sequence: number; release: () => void }>();
  private stopped = false;
  // Set only by a failure no retry can repair: the profile reconnected.
  private failure: Error | null = null;
  // The event stream broke and its cursor is being re-established.
  private resyncing = false;
  // Counts stream breaks, so an attach that spans one is not trusted.
  private streamBreaks = 0;
  // Downloads a controlled tab started and has not finished: what finding
  // their saved file needs.
  private readonly downloads = new Map<string, { url: string; startedAfter: string }>();
  // Downloads that finished, so a repeated event cannot settle one twice.
  private readonly finishedDownloads = new Set<string>();
  // Chrome's ids of saved files already matched to a download here.
  private readonly claimedDownloadFiles = new Set<number>();
  // Which browser profile connection this connection's debugger holds count
  // against (see debuggerHolders).
  private readonly attachmentScope: string;
  private readonly onAttachmentsChange: ((tabs: readonly string[]) => void) | null;
  // Attachments shutdown could not release.
  private leftovers: string[] = [];

  constructor(
    private readonly bridge: AttachedBrowserBridgeTransport,
    browser: {
      browserName: string;
      browserVersion: string;
      platform?: NodeJS.Platform;
      attachments?: {
        deviceId: string;
        connectionGeneration: string;
        inherited?: readonly string[];
        onChange?: (tabs: readonly string[]) => void;
      };
    },
  ) {
    this.browserName = boundedString(browser.browserName, 1, 100, "browser name");
    this.browserVersion = boundedString(browser.browserVersion, 1, 256, "browser version");
    // The attached bridge and browserd run on the browser's Connected Machine.
    // Preserve its OS when synthesizing the browser-scoped version response;
    // the shared driver uses this to choose native keyboard shortcuts.
    this.browserPlatform = browser.platform ?? process.platform;
    this.attachmentScope = browser.attachments
      ? attachmentScope(browser.attachments.deviceId, browser.attachments.connectionGeneration)
      : `connection:${randomUUID()}`;
    this.onAttachmentsChange = browser.attachments?.onChange ?? null;
    for (const tabId of browser.attachments?.inherited ?? []) this.holdDebugger(tabId);
  }

  /** Whether another live session in this process holds Chrome's debugger
   * on this tab, so it is in use there. */
  debuggerHeldElsewhere(tabId: string): boolean {
    const holders = debuggerHolders.get(holderKey(this.attachmentScope, tabId));
    if (!holders) return false;
    return holders.size > (holders.has(this) ? 1 : 0);
  }

  /** Debugger attachments the last shutdown could not release. */
  leftoverAttachments(): readonly string[] {
    return [...this.leftovers];
  }

  private holdDebugger(tabId: string): void {
    if (this.attachedTabs.has(tabId)) return;
    this.attachedTabs.add(tabId);
    const key = holderKey(this.attachmentScope, tabId);
    const holders = debuggerHolders.get(key) ?? new Set<AttachedChromeCdpConnection>();
    holders.add(this);
    debuggerHolders.set(key, holders);
    this.attachmentsChanged();
  }

  /** Stops holding a tab's debugger here. Returns whether another session in
   * this process still holds it, so Chrome's attachment must stay. */
  private releaseDebugger(tabId: string): boolean {
    const key = holderKey(this.attachmentScope, tabId);
    const holders = debuggerHolders.get(key);
    holders?.delete(this);
    if (holders?.size === 0) debuggerHolders.delete(key);
    if (this.attachedTabs.delete(tabId)) this.attachmentsChanged();
    return (holders?.size ?? 0) > 0;
  }

  private attachmentsChanged(): void {
    // Shutdown reports what it could not release once it is done.
    if (this.stopped) return;
    try {
      this.onAttachmentsChange?.([...this.attachedTabs]);
    } catch {
      // Recording is the owner's concern; it never fails browser work.
    }
  }

  /** Refuse, before anything is created or navigated, a page Chrome will not
   * let the extension control. */
  assertNavigable(url: string): void {
    const reason = attachedChromePageRestriction(url);
    if (reason) throw restrictedPageError(reason);
  }

  async send<T = Record<string, unknown>>(
    method: string,
    params: Readonly<Record<string, unknown>> = {},
    options: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (this.failure) throw this.failure;
    if (this.stopped) throw new CdpTransportError("attached Chrome transport is closed");
    if (options.signal?.aborted) throw new CdpTransportError(`CDP ${method} was aborted`);
    this.markActive();
    this.inFlight += 1;
    try {
      const sent = this.sendNow<T>(method, params, options);
      if (!options.sessionId) return await sent;
      return await withPageDeadline(
        sent,
        method,
        options.sessionId,
        options.timeoutMs ?? PAGE_COMMAND_TIMEOUT_MS,
      );
    } finally {
      this.inFlight -= 1;
      this.lastActivityAt = Date.now();
    }
  }

  /** Whether the tab is the one shown in its window. */
  async tabInFront(tabId: string): Promise<boolean> {
    if (this.stopped || this.failure) return false;
    return (await this.tabShown(tabId)) === true;
  }

  /**
   * Hide a tab in front for a moment with its debugger released. Chrome lets
   * no extension read or answer a dialog (alert, confirm, prompt) a page
   * opened while nothing debugged it, and holds every page command until
   * someone does; it closes such a dialog, as Cancel, when the tab is hidden
   * while nothing debugs it. The tab shown instead is a new blank one, so no
   * page of the person's sees anything, or else another tab of the same
   * window when the blank one opens in another window; anything created is
   * closed again. The tab comes back to front only if the person did not
   * show another one meanwhile. A tab not in front, or one another session
   * here is debugging, is left be.
   */
  async hideTabForAMoment(tabId: string): Promise<"hidden" | "not_front" | "unavailable"> {
    if (this.stopped || this.failure || this.debuggerHeldElsewhere(tabId)) return "unavailable";
    const listTabs = async () =>
      requireTabs((await this.bridge.request<{ tabs: unknown }>({ type: "tabs.list" })).tabs);
    const tab = (await listTabs()).find((entry) => entry.id === tabId);
    if (!tab?.active) return "not_front";
    if (tab.windowId === null) return "unavailable";
    const blank = requireTab(
      (
        await this.bridge.request<{ tab: unknown }>({
          type: "tabs.create",
          url: "about:blank",
        })
      ).tab,
    );
    try {
      let shown: AttachedTab | undefined = blank;
      if (blank.windowId !== tab.windowId) {
        const siblings = (await listTabs()).filter(
          (entry) => entry.id !== tabId && entry.id !== blank.id && entry.windowId === tab.windowId,
        );
        // Showing a discarded tab would load its page again.
        shown = siblings.find((entry) => !entry.discarded) ?? siblings[0];
      }
      if (!shown) return "unavailable";
      if (this.attachedTabs.has(tabId)) {
        const released = await this.bridge.request<{ heldElsewhere?: unknown }>({
          type: "debugger.detach",
          tabId,
        });
        this.forgetReleasedAttachment(tabId);
        // A controller of another workspace still debugs the tab, so Chrome
        // would not close the dialog: leave the tab where it is.
        if (released?.heldElsewhere === true) return "unavailable";
      }
      await this.bridge.request({ type: "tabs.activate", tabId: shown.id });
      // Give back only this switch, never one the person made meanwhile.
      const now = await listTabs();
      if (now.find((entry) => entry.id === shown.id)?.active === true)
        await this.bridge.request({ type: "tabs.activate", tabId });
      return "hidden";
    } finally {
      await this.bridge.request({ type: "tabs.close", tabId: blank.id }).catch(() => undefined);
    }
  }

  private async sendNow<T>(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options: { sessionId?: string; timeoutMs?: number },
  ): Promise<T> {
    try {
      if (options.sessionId) {
        const tabId = this.sessionTabs.get(options.sessionId);
        if (!tabId)
          throw new InteractionControllerError(
            "resource_unavailable",
            "Browser tab debugging disconnected; observe the tab again",
            true,
          );
        const navigation = method === "Page.navigate";
        // A permission for the site of exactly this tab (see setSitePermission).
        if (method === "Browser.setPermission")
          return (await this.setSitePermission(params, tabId)) as T;
        if (navigation && typeof params.url === "string") this.assertNavigable(params.url);
        const mayChangePage = mayChangePageContent(method);
        if (mayChangePage) this.pendingInput.set(tabId, (this.pendingInput.get(tabId) ?? 0) + 1);
        const detachEpoch = this.tabDetachEpochs.get(tabId) ?? 0;
        const attachment = this.tabAttachments.get(tabId);
        let response: { result: unknown };
        try {
          // send() stops waiting at the command's own deadline; the bridge's
          // pending request ends then too instead of at the connection's limit.
          response = await this.bridge.request<{ result: unknown }>(
            {
              type: "debugger.command",
              tabId,
              sessionId: nestedSessionId(options.sessionId),
              ...(attachment === undefined ? {} : { attachment }),
              method,
              params,
            },
            options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
          );
        } catch (error) {
          if (
            error instanceof AttachedBrowserBridgeError &&
            error.code === "debugger_unavailable"
          ) {
            // The extension refuses before sending anything to the page: the
            // attachment ended. Either Chrome ended it (another extension
            // added a frame to the page), and the extension recorded that
            // detach, with every event before it, before refusing; or
            // another controller released Chrome's debugger on this tab.
            // Take in the recorded events first, in order: a click's report
            // that its press reached the page comes before the detach that
            // ends its session, and is lost once the session is forgotten.
            // Only an attachment still current after them is forgotten here.
            // The tab is as it was; the next use attaches again. A refusal
            // for an attachment that has since been replaced leaves the new
            // one be. Without fencing (an older extension), a detach taken in
            // while this command counts as pending input would leave the tab
            // uncertain, so the session is forgotten at once, as before.
            if (attachment !== undefined && this.tabAttachments.get(tabId) === attachment)
              await this.flushEvents();
            if (attachment === undefined || this.tabAttachments.get(tabId) === attachment)
              this.forgetReleasedAttachment(tabId);
            throw error;
          }
          // Chrome refuses, before sending it anywhere, a command for a tab it
          // no longer debugs: the attachment ended (Chrome ends it when
          // another extension adds a frame to the page) and its detach has
          // not been reported yet. Nothing of this command reached the page.
          if (chromeNotAttached(error)) throw new EndedAttachmentRefusal();
          // Refused because the tab holds another extension's page; nothing
          // of this command ran.
          const frameRefusal = commandFrameRefusal(error);
          if (frameRefusal) {
            // Chrome's own refusal (an extension that does not remove the
            // frames) may only mean Chrome is ending this attachment: end it
            // and let the next use attach again, unless it already refused on
            // an earlier attachment of this tab.
            const refusedOn = this.frameRefusedSessions.get(tabId);
            if (
              chromeFrameRefusal(error) &&
              (refusedOn === undefined || refusedOn === options.sessionId)
            ) {
              this.frameRefusedSessions.set(tabId, options.sessionId);
              throw new EndedAttachmentRefusal();
            }
            throw frameRefusal;
          }
          // Chrome ended the attachment while it handled this command, so
          // nothing of it is left to arrive later; whether it took effect is
          // unknown.
          if (chromeDetachedDuringCommand(error)) throw new CdpSessionDetachedError(method);
          // The extension refuses a command it does not allow before sending
          // anything to the page (such as a method outside its surface).
          if (error instanceof AttachedBrowserBridgeError && error.code === "invalid_request")
            throw new CdpProtocolError(method, -32_601, error.message);
          // A failed bridge reply does not prove that a queued command cannot
          // arrive later. Do not attach a replacement debugger underneath it.
          // Chrome's own protocol refusal is the reply to that exact command,
          // so it leaves nothing in flight.
          if (mayChangePage && !chromeProtocolRefusal(error)) this.uncertainTabs.add(tabId);
          if (navigation && (await this.navigationEndedControl(tabId, detachEpoch)))
            throw new InteractionDefiniteDriverError(
              "unsupported",
              "Chrome ended control of this tab when it navigated; Chrome does not permit " +
                "extensions to control some pages, such as the Chrome Web Store or browser pages",
            );
          if (this.sessionTabs.get(options.sessionId) !== tabId)
            throw new CdpSessionDetachedError(method);
          throw error;
        } finally {
          if (mayChangePage) {
            const remaining = (this.pendingInput.get(tabId) ?? 1) - 1;
            if (remaining > 0) this.pendingInput.set(tabId, remaining);
            else this.pendingInput.delete(tabId);
          }
        }
        // A command may already have been sent when Chrome disconnects. Do
        // not turn a late response into proof that the current tab was used.
        if (this.sessionTabs.get(options.sessionId) !== tabId)
          throw new CdpSessionDetachedError(method);
        this.frameRefusedSessions.delete(tabId);
        return requireRecord(response.result, "debugger command result") as T;
      }
      return (await this.browserCommand(method, params)) as T;
    } catch (error) {
      if (error instanceof EndedAttachmentRefusal && options.sessionId) {
        await this.endAttachmentChromeEnded(options.sessionId);
        throw new InteractionControllerError(
          "resource_unavailable",
          "Browser tab debugging disconnected; observe the tab again",
          true,
        );
      }
      throw mapBridgeError(method, error, options.sessionId);
    }
  }

  /** Chrome no longer debugs the tab of this session, though the extension
   * has not reported its detach yet. Wait briefly for that report, which ends
   * the session the way any detach does; without it, end the session here,
   * so the tab's next use attaches again rather than repeating the refusal. */
  private async endAttachmentChromeEnded(sessionId: string): Promise<void> {
    const tabId = this.sessionTabs.get(sessionId);
    if (!tabId) return;
    const deadline = Date.now() + REFUSED_NAVIGATION_DETACH_WAIT_MS;
    while (this.sessionTabs.get(sessionId) === tabId) {
      if (this.stopped || this.failure || Date.now() >= deadline) break;
      this.wakePoll?.();
      await delay(POLL_INTERVAL_MS);
    }
    if (this.sessionTabs.get(sessionId) === tabId) this.forgetReleasedAttachment(tabId);
  }

  on(method: string, listener: EventListener, sessionId?: string): () => void {
    if (this.failure || this.stopped) return () => undefined;
    if (listenerCount(this.listeners) >= MAX_EVENT_LISTENERS) {
      throw new CdpTransportError("attached Chrome listener bound was reached");
    }
    const key = eventKey(method, sessionId ?? null);
    const listeners = this.listeners.get(key) ?? new Set<EventListener>();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    this.ensurePolling();
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }

  /** Whether the tab is the active one in its window, as Chrome reports it;
   * null for a tab Chrome does not list. The extension has no single-tab
   * lookup, so this lists the profile's tabs. */
  async tabShown(targetId: string, options: { timeoutMs?: number } = {}): Promise<boolean | null> {
    const listed = await withinTimeout(
      this.bridge.request<{ tabs: unknown }>({ type: "tabs.list" }, options),
      options.timeoutMs,
    );
    return requireTabs(listed.tabs).find((tab) => tab.id === targetId)?.active ?? null;
  }

  /**
   * Resolves once every debugger event the extension recorded before this
   * call has reached listeners. Events arrive by polling here, so a command
   * reply alone does not prove that the events Chrome sent before it (a
   * navigation a click started, a request it sent) have been seen yet.
   * Best effort and bounded: a stalled bridge only loses the guarantee.
   */
  async flushEvents(): Promise<void> {
    if (this.failure || this.stopped || !this.pollTask) return;
    try {
      await this.pollReady;
      // Asking for events after the largest sequence returns none, only the
      // extension's current sequence.
      const { cursor: sequence } = await this.pollEvents(Number.MAX_SAFE_INTEGER);
      if (this.cursor >= sequence || this.failure || this.stopped) return;
      await new Promise<void>((resolve) => {
        const waiter = {
          sequence,
          release: () => {
            clearTimeout(timer);
            this.flushWaiters.delete(waiter);
            resolve();
          },
        };
        const timer = setTimeout(waiter.release, EVENT_FLUSH_LIMIT_MS);
        this.flushWaiters.add(waiter);
        this.wakePoll?.();
      });
    } catch {
      // Flushing only sharpens what the caller observes next; it never fails it.
    }
  }

  async waitForEvent(
    method: string,
    options: {
      sessionId?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      predicate?: (params: Record<string, unknown>) => boolean;
    } = {},
  ): Promise<CdpEvent> {
    if (options.signal?.aborted) throw new CdpTransportError(`CDP ${method} wait was aborted`);
    const timeoutMs = boundedTimeout(options.timeoutMs ?? 30_000);
    this.markActive();
    this.inFlight += 1;
    let waiting = true;
    return await new Promise<CdpEvent>((resolveEvent, rejectEvent) => {
      const timer = setTimeout(() => {
        cleanup();
        rejectEvent(new CdpTransportError(`CDP ${method} event timed out`));
      }, timeoutMs);
      timer.unref?.();
      const unsubscribe = this.on(
        method,
        (event) => {
          if (options.predicate && !options.predicate(event.params)) return;
          cleanup();
          resolveEvent(event);
        },
        options.sessionId,
      );
      const aborted = () => {
        cleanup();
        rejectEvent(new CdpTransportError(`CDP ${method} wait was aborted`));
      };
      const cleanup = () => {
        clearTimeout(timer);
        unsubscribe();
        options.signal?.removeEventListener("abort", aborted);
        if (waiting) {
          waiting = false;
          this.inFlight -= 1;
          this.lastActivityAt = Date.now();
        }
      };
      options.signal?.addEventListener("abort", aborted, { once: true });
    });
  }

  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    // Chrome's attachments stay; shutdown is what releases them.
    for (const tabId of [...this.attachedTabs]) {
      const key = holderKey(this.attachmentScope, tabId);
      debuggerHolders.get(key)?.delete(this);
      if (debuggerHolders.get(key)?.size === 0) debuggerHolders.delete(key);
    }
    this.sessionTabs.clear();
    this.tabSessions.clear();
    this.canceledTabs.clear();
    this.tabDetachEpochs.clear();
    this.pendingInput.clear();
    this.uncertainTabs.clear();
    this.downloads.clear();
    this.frameRefusedSessions.clear();
    this.listeners.clear();
    this.releaseFlushWaiters();
    this.bridge.close();
  }

  /** Release Chrome's debugger on every tab this connection holds, except
   * those another live session in this process still holds, then close. A
   * detach that fails is reported by leftoverAttachments. */
  async shutdown(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const leftovers: string[] = [];
    await Promise.allSettled(
      [...this.attachedTabs].map(async (tabId) => {
        if (this.releaseDebugger(tabId)) return;
        try {
          await this.bridge.request({ type: "debugger.detach", tabId });
        } catch (error) {
          // A fenced request can never be retried: the profile reconnected
          // under another generation, which accepts none of this one's.
          if (!(error instanceof AttachedBrowserBridgeError && error.code === "fenced"))
            leftovers.push(tabId);
        }
      }),
    );
    this.leftovers = leftovers;
    this.sessionTabs.clear();
    this.tabSessions.clear();
    this.canceledTabs.clear();
    this.tabDetachEpochs.clear();
    this.pendingInput.clear();
    this.uncertainTabs.clear();
    this.frameRefusedSessions.clear();
    this.listeners.clear();
    this.releaseFlushWaiters();
    this.bridge.close();
    await this.pollTask?.catch(() => undefined);
  }

  private async browserCommand(
    method: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    switch (method) {
      case "Browser.getVersion":
        return {
          product: `${this.browserName}/${this.browserVersion}`,
          userAgent: `Mozilla/5.0 (${this.browserPlatform === "darwin" ? "Macintosh; Intel Mac OS X" : this.browserPlatform === "win32" ? "Windows NT 10.0" : "X11; Linux"}) Chrome/${this.browserVersion}`,
        };
      case "Target.setDiscoverTargets":
        return {};
      case "Target.getTargets": {
        const result = await this.bridge.request<{ tabs: AttachedTab[] }>({ type: "tabs.list" });
        return {
          targetInfos: requireTabs(result.tabs)
            .filter((tab) => tab.controllable)
            .map((tab) => ({
              targetId: tab.id,
              type: "page",
              title: tab.title,
              url: tab.url ?? "about:blank",
              attached: this.attachedTabs.has(tab.id),
              openerId: null,
            })),
        };
      }
      case "Target.createTarget": {
        const url = boundedUrl(params.url ?? "about:blank");
        if (url !== "about:blank") this.assertNavigable(url);
        const result = await this.bridge.request<{ tab: AttachedTab }>({
          type: "tabs.create",
          // Installed extensions exclude about: pages from target discovery
          // and debugger attachment. Bootstrap an inert, network-free document
          // instead; keep the exact new tab and all restricted-page guards.
          url: url === "about:blank" ? "data:text/html," : url,
        });
        return { targetId: requireTab(result.tab).id };
      }
      case "Target.activateTarget": {
        const targetId = requireTargetId(params.targetId);
        await this.bridge.request({ type: "tabs.activate", tabId: targetId });
        return {};
      }
      case "Target.closeTarget": {
        const targetId = requireTargetId(params.targetId);
        try {
          await this.bridge.request({ type: "tabs.close", tabId: targetId });
        } catch (error) {
          throw closeTabFailure(error);
        }
        this.removeTab(targetId);
        this.frameRefusedSessions.delete(targetId);
        return { success: true };
      }
      case "Target.attachToTarget": {
        const targetId = requireTargetId(params.targetId);
        // A tab left uncertain by a command the extension's worker held is
        // certain again once a new worker has taken over (see pollEvents).
        if (this.uncertainTabs.has(targetId))
          await this.pollEvents(Number.MAX_SAFE_INTEGER).catch(() => undefined);
        this.assertAttachAllowed(targetId);
        // Establish the event cursor before attaching, so a disconnect during
        // initialization cannot be discarded as pre-existing history.
        this.ensurePolling();
        await this.pollReady;
        if (this.resyncing)
          throw new InteractionControllerError(
            "resource_unavailable",
            "Browser connection is recovering; observe the tab again",
            true,
          );
        this.assertAttachAllowed(targetId);
        // Apply detaches Chrome already reported (one may have ended this tab's
        // attachment just now), so they cannot land on the new attachment.
        await this.flushEvents();
        this.assertAttachAllowed(targetId);
        const detachEpoch = this.tabDetachEpochs.get(targetId) ?? 0;
        const streamBreaks = this.streamBreaks;
        let attached: { attachment?: unknown };
        try {
          attached = await this.bridge.request<{ attachment?: unknown }>({
            type: "debugger.attach",
            tabId: targetId,
          });
        } catch (error) {
          throw attachRefusal(error);
        }
        if (Number.isSafeInteger(attached?.attachment) && (attached.attachment as number) > 0)
          this.tabAttachments.set(targetId, attached.attachment as number);
        else this.tabAttachments.delete(targetId);
        // Chrome's attachment exists now, whatever this session makes of it:
        // shutdown must detach it even if the session is refused below.
        this.holdDebugger(targetId);
        // Events of this attachment may be among those a break discarded.
        if (this.streamBreaks !== streamBreaks || this.resyncing)
          throw new InteractionControllerError(
            "resource_unavailable",
            "Browser connection is recovering; observe the tab again",
            true,
          );
        if ((this.tabDetachEpochs.get(targetId) ?? 0) !== detachEpoch) {
          // Chrome itself ended the attachment.
          this.releaseDebugger(targetId);
          throw new InteractionControllerError(
            "resource_unavailable",
            "Browser tab disconnected while attaching",
            !this.canceledTabs.has(targetId),
          );
        }
        const sessionId = this.tabSessions.get(targetId) ?? `attached:${targetId}:${randomUUID()}`;
        this.sessionTabs.set(sessionId, targetId);
        this.tabSessions.set(targetId, sessionId);
        return { sessionId };
      }
      case "Browser.setPermission":
        // Only for a tab: the driver sends it on that tab's session.
        throw new CdpProtocolError(method, -32_601, "CDP method is unavailable on attached Chrome");
      default:
        throw new CdpProtocolError(method, -32_601, "CDP method is unavailable on attached Chrome");
    }
  }

  /** A permission for the exact site the tab `tabId` shows, set by the
   * extension in the person's own Chrome once they allowed it to. The
   * extension sets it only while this connection's attachment to that tab
   * lasts and the tab shows that site. */
  private async setSitePermission(
    params: Readonly<Record<string, unknown>>,
    tabId: string,
  ): Promise<Record<string, unknown>> {
    const name =
      typeof params.permission === "object" && params.permission !== null
        ? (params.permission as { name?: unknown }).name
        : undefined;
    const permission = typeof name === "string" ? ATTACHED_SITE_PERMISSIONS.get(name) : undefined;
    if (!permission) {
      throw new InteractionDefiniteDriverError("unsupported", SITE_PERMISSION_UNSUPPORTED);
    }
    // An extension from before this command would not answer it at all.
    const ping = await this.bridge.request<{ sitePermissions?: unknown } | null>({ type: "ping" });
    if (ping?.sitePermissions !== true) {
      throw new InteractionDefiniteDriverError("unsupported", SITE_PERMISSIONS_OUTDATED);
    }
    const attachment = this.tabAttachments.get(tabId);
    if (attachment === undefined) {
      throw new InteractionDefiniteDriverError("document_stale", SITE_PERMISSION_TAB_CHANGED, true);
    }
    try {
      await this.bridge.request({
        type: "permissions.set",
        tabId,
        attachment,
        origin: params.origin,
        permission,
        setting: params.setting,
      });
    } catch (error) {
      if (error instanceof AttachedBrowserBridgeError) throw sitePermissionRefusal(error);
      throw error;
    }
    return {};
  }

  /** Chrome answers a navigation to a page the extension may not control by
   * detaching the debugger while the tab lives on. Distinguish that from a
   * closed tab or a user who canceled debugging. */
  private async navigationEndedControl(tabId: string, detachEpoch: number): Promise<boolean> {
    const deadline = Date.now() + REFUSED_NAVIGATION_DETACH_WAIT_MS;
    while ((this.tabDetachEpochs.get(tabId) ?? 0) === detachEpoch) {
      if (this.stopped || this.failure || Date.now() >= deadline) return false;
      await delay(POLL_INTERVAL_MS);
    }
    if (this.canceledTabs.has(tabId)) return false;
    try {
      const listed = await this.bridge.request<{ tabs: unknown }>({ type: "tabs.list" });
      return requireTabs(listed.tabs).some((tab) => tab.id === tabId);
    } catch {
      return false;
    }
  }

  private ensurePolling(): void {
    if (this.pollTask || this.stopped || this.failure) return;
    this.pollReady = this.pollEvents(Number.MAX_SAFE_INTEGER).then((initial) => {
      this.cursor = initial.cursor;
      this.stream = initial.stream;
    });
    this.pollTask = this.poll(this.pollReady);
  }

  private assertAttachAllowed(targetId: string): void {
    if (this.canceledTabs.has(targetId))
      throw new InteractionControllerError(
        "resource_unavailable",
        "Browser tab debugging was canceled; reconnect the browser profile to restore control",
        false,
      );
    if (this.uncertainTabs.has(targetId))
      throw new InteractionControllerError(
        "resource_unavailable",
        "Browser tab disconnected during input; check the tab and reconnect the browser profile before continuing",
        false,
      );
  }

  /**
   * Delivers debugger events until the connection stops. A broken stream (lost
   * history, a timed-out or failed poll, a lost bridge socket) never ends the
   * session: the stream is re-established and every tab is treated as
   * detached, since any event since the cursor may be lost. The driver then
   * re-attaches and reads fresh page state on its next use. Only a profile
   * that reconnected under a new generation fails the connection.
   */
  private async poll(ready: Promise<void>): Promise<void> {
    let synced = true;
    try {
      await ready;
    } catch (error) {
      if (this.stopped || !this.streamBroke(error, true)) return;
      synced = false;
    }
    let retryMs = RESYNC_RETRY_MIN_MS;
    while (!this.stopped && !this.failure) {
      try {
        if (!synced) {
          await this.resynchronize();
          synced = true;
          retryMs = RESYNC_RETRY_MIN_MS;
        }
        await this.pollOnce();
      } catch (error) {
        if (this.stopped || !this.streamBroke(error, synced)) return;
        if (!synced) {
          await delay(retryMs);
          retryMs = Math.min(retryMs * 2, RESYNC_RETRY_MAX_MS);
        }
        synced = false;
      }
    }
  }

  private async pollOnce(): Promise<void> {
    const batch = await this.pollEvents(this.cursor);
    // Older extensions also mark a full continuation page as truncated.
    // The sequence boundary is the authoritative proof of actual loss.
    const firstSequence = batch.events[0]?.sequence;
    if (
      (firstSequence !== undefined && firstSequence !== this.cursor + 1) ||
      (batch.truncated && firstSequence === undefined) ||
      batch.stream !== this.stream
    ) {
      throw new CdpTransportError("attached Chrome debugger event history was truncated");
    }
    for (const event of batch.events) this.emit(event);
    if (batch.events.length > 0) this.lastActivityAt = Date.now();
    this.cursor = batch.cursor;
    for (const waiter of this.flushWaiters) {
      if (this.cursor >= waiter.sequence) waiter.release();
    }
    if (batch.events.length === 0 && this.flushWaiters.size === 0) await this.pollPause();
  }

  /** Whether the stream can be re-established; fails the connection if not. */
  private streamBroke(error: unknown, wasSynced: boolean): boolean {
    if (error instanceof AttachedBrowserBridgeError && error.code === "fenced") {
      this.fail(profileReconnectedError());
      return false;
    }
    if (wasSynced) {
      console.error(
        "attached Chrome debugger event stream broke; resynchronizing",
        error instanceof Error ? error.message : "unknown failure",
      );
    }
    this.resyncing = true;
    this.streamBreaks += 1;
    return true;
  }

  /** Re-establish the event cursor after a broken stream. Attachments that
   * start meanwhile wait for it, so they never miss their own events. */
  private async resynchronize(): Promise<void> {
    this.resyncing = true;
    const ready = (async () => {
      for (const tabId of [...this.tabSessions.keys()])
        this.detachLocally(tabId, "event_stream_resynchronized", { synthetic: true });
      const { cursor, stream } = await this.pollEvents(Number.MAX_SAFE_INTEGER);
      this.cursor = cursor;
      this.stream = stream;
      this.resyncing = false;
    })();
    this.pollReady = ready;
    try {
      await ready;
    } finally {
      // Waiters for events from before the break cannot be satisfied.
      this.releaseFlushWaiters();
    }
  }

  /** Back to fast polling now; an idle wait ends early instead of delaying the
   * events this command causes. */
  private markActive(): void {
    this.lastActivityAt = Date.now();
    if (this.pollingIdle) this.wakePoll?.();
  }

  /** Waits one poll interval (the slow one after a quiet spell), or less when
   * a flush or a new command needs the next batch now. */
  private async pollPause(): Promise<void> {
    if (this.stopped) return;
    const idle = this.inFlight === 0 && Date.now() - this.lastActivityAt >= POLL_ACTIVE_WINDOW_MS;
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        if (this.wakePoll === wake) this.wakePoll = null;
        this.pollingIdle = false;
        resolve();
      };
      const timer = setTimeout(wake, idle ? POLL_IDLE_INTERVAL_MS : POLL_INTERVAL_MS);
      this.pollingIdle = idle;
      this.wakePoll = wake;
    });
  }

  private releaseFlushWaiters(): void {
    for (const waiter of this.flushWaiters) waiter.release();
    this.wakePoll?.();
  }

  private async pollEvents(afterSequence: number): Promise<{
    events: BridgeDebuggerEvent[];
    cursor: number;
    truncated: boolean;
    stream: string | null;
  }> {
    const value = await this.bridge.request<{
      events: unknown;
      cursor: unknown;
      truncated: unknown;
      stream?: unknown;
    }>({ type: "debugger.poll", afterSequence, limit: POLL_LIMIT });
    if (!Array.isArray(value.events) || typeof value.truncated !== "boolean") {
      throw new CdpTransportError("attached Chrome returned an invalid event batch");
    }
    const stream = typeof value.stream === "string" ? value.stream : null;
    const cursor = boundedInteger(value.cursor, 0, Number.MAX_SAFE_INTEGER, "debugger cursor");
    const events = value.events.map(parseDebuggerEvent);
    if (
      events.some((event, index) => index > 0 && event.sequence !== events[index - 1]!.sequence + 1)
    ) {
      throw new CdpTransportError("attached Chrome debugger event history has a sequence gap");
    }
    if (events.length > 0 && cursor !== events.at(-1)!.sequence) {
      throw new CdpTransportError("attached Chrome debugger cursor does not match its event batch");
    }
    if (this.stream !== null && stream !== null && stream !== this.stream) {
      // A new extension worker answered. The worker that held this
      // connection's unanswered commands is gone, and they with it: none can
      // reach a tab later, so a tab they left uncertain can be used again.
      // Their own outcome stays unknown.
      this.uncertainTabs.clear();
    }
    return { events, cursor, truncated: value.truncated, stream };
  }

  private emit(input: BridgeDebuggerEvent): void {
    if (input.method === "OpenGeni.debuggerDetached") {
      // A detach of an attachment this connection has already replaced
      // (reported after the replacement attached) leaves the new one be.
      const ended = input.params.attachment;
      const current = this.tabAttachments.get(input.tabId);
      if (typeof ended === "number" && current !== undefined && ended !== current) return;
      this.detachLocally(input.tabId, input.params.reason, { synthetic: false });
      return;
    }
    // A closed tab's frame refusal is forgotten with it. Not on detach: the
    // record has to outlive the attachment it ended.
    if (input.method === "Target.targetDestroyed") this.frameRefusedSessions.delete(input.tabId);
    if (input.method === "Page.downloadWillBegin" || input.method === "Page.downloadProgress") {
      this.forwardDownloadEvent(input.method, input.params);
    }
    const sessionId = input.sessionId ?? this.tabSessions.get(input.tabId) ?? null;
    const event: CdpEvent = { method: input.method, params: input.params, sessionId };
    this.emitEvent(event);
  }

  /** Report a controlled tab's download as Chrome's browser-wide download
   * events do, with the completed file's path. Chrome saves it in the
   * person's own downloads folder; the extension finds it there. */
  private forwardDownloadEvent(method: string, params: Record<string, unknown>): void {
    const guid = typeof params.guid === "string" ? params.guid : null;
    if (!guid || this.finishedDownloads.has(guid)) return;
    if (method === "Page.downloadWillBegin") {
      if (
        typeof params.url === "string" &&
        !this.downloads.has(guid) &&
        this.downloads.size < MAX_TRACKED_DOWNLOADS
      ) {
        this.downloads.set(guid, {
          url: params.url,
          startedAfter: new Date(Date.now() - DOWNLOAD_START_SLACK_MS).toISOString(),
        });
      }
      this.emitEvent({ method: "Browser.downloadWillBegin", params, sessionId: null });
      return;
    }
    if (params.state !== "completed") {
      if (params.state === "canceled") {
        this.downloads.delete(guid);
        this.finishedDownloads.add(guid);
      }
      this.emitEvent({ method: "Browser.downloadProgress", params, sessionId: null });
      return;
    }
    const download = this.downloads.get(guid);
    this.downloads.delete(guid);
    this.finishedDownloads.add(guid);
    void this.savedDownloadPath(download, params.receivedBytes).then((filePath) => {
      if (this.stopped) return;
      this.emitEvent({
        method: "Browser.downloadProgress",
        params: { ...params, ...(filePath ? { filePath } : {}) },
        sessionId: null,
      });
    });
  }

  /** Where Chrome saved a completed download: the oldest file of its address
   * since it began, of the size it reported, not already matched to another
   * download. Null when the extension cannot tell (one without download
   * lookup) or Chrome lists no such file. */
  private async savedDownloadPath(
    download: { url: string; startedAfter: string } | undefined,
    receivedBytes: unknown,
  ): Promise<string | null> {
    if (!download) return null;
    for (let attempt = 0; attempt < DOWNLOAD_FIND_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, DOWNLOAD_FIND_RETRY_MS));
      if (this.stopped || this.failure) return null;
      let found: FoundDownload[];
      try {
        const result = await this.bridge.request<{ downloads: unknown }>({
          type: "downloads.find",
          url: download.url,
          startedAfter: download.startedAfter,
        });
        found = parseFoundDownloads(result.downloads);
      } catch {
        return null;
      }
      const match = found.find(
        (candidate) =>
          !this.claimedDownloadFiles.has(candidate.id) &&
          (typeof receivedBytes !== "number" || candidate.sizeBytes === receivedBytes),
      );
      if (match) {
        this.claimedDownloadFiles.add(match.id);
        return match.filePath;
      }
    }
    return null;
  }

  private emitEvent(event: CdpEvent): void {
    const keys = new Set([
      eventKey(event.method, event.sessionId),
      eventKey(event.method, null),
      eventKey("*", event.sessionId),
      eventKey("*", null),
    ]);
    for (const key of keys) {
      for (const listener of this.listeners.get(key) ?? []) {
        try {
          listener(event);
        } catch {
          // Observers cannot corrupt transport dispatch.
        }
      }
    }
  }

  /** End this connection's session for a tab. Input still in flight leaves
   * the tab uncertain, so nothing attaches underneath it, unless the
   * extension fences each attachment: then Chrome's own detach means a late
   * command can only be refused, and the tab may be attached again. A synthetic detach
   * (after a broken event stream) is not evidence that Chrome detached: it
   * keeps Chrome's debugger attachment, which a later attach reuses and
   * shutdown still detaches, and it leaves the detach epochs that only
   * Chrome's own detach events advance (a refused navigation reads them). */
  private detachLocally(
    tabId: string,
    reason: unknown,
    { synthetic }: { synthetic: boolean },
  ): void {
    const fenced = !synthetic && this.tabAttachments.has(tabId);
    if ((this.pendingInput.get(tabId) ?? 0) > 0 && !fenced) this.uncertainTabs.add(tabId);
    if (!synthetic) this.tabDetachEpochs.set(tabId, (this.tabDetachEpochs.get(tabId) ?? 0) + 1);
    const sessionId = this.tabSessions.get(tabId);
    if (reason === "canceled_by_user") this.canceledTabs.add(tabId);
    const attached = this.attachedTabs.has(tabId);
    this.removeTab(tabId);
    if (synthetic && attached) this.holdDebugger(tabId);
    if (sessionId)
      this.emitEvent({
        method: "Target.detachedFromTarget",
        sessionId: null,
        params: { sessionId, targetId: tabId, ...(reason ? { reason } : {}) },
      });
  }

  /** Chrome's debugger on this tab was released by another controller. Ends
   * this connection's session for it without making it uncertain: the
   * refused command never reached the page. */
  private forgetReleasedAttachment(tabId: string): void {
    const sessionId = this.tabSessions.get(tabId);
    this.removeTab(tabId);
    if (sessionId)
      this.emitEvent({
        method: "Target.detachedFromTarget",
        sessionId: null,
        params: { sessionId, targetId: tabId, reason: "debugger_released" },
      });
  }

  private removeTab(tabId: string): void {
    if (this.attachedTabs.has(tabId)) this.releaseDebugger(tabId);
    this.tabSessions.delete(tabId);
    this.tabAttachments.delete(tabId);
    for (const [sessionId, mappedTabId] of this.sessionTabs) {
      if (mappedTabId === tabId) this.sessionTabs.delete(sessionId);
    }
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.listeners.clear();
    this.releaseFlushWaiters();
  }
}

/** A bridge reply waited for no longer than the caller allowed, whichever
 * bridge carries it. The command may still arrive or finish in Chrome. */
async function withinTimeout<T>(reply: Promise<T>, timeoutMs: number | undefined): Promise<T> {
  if (timeoutMs === undefined) return await reply;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new AttachedBrowserBridgeError("timeout", "attached browser command timed out", true),
        ),
      Math.max(1, Math.ceil(timeoutMs)),
    );
  });
  try {
    return await Promise.race([reply, expired]);
  } finally {
    clearTimeout(timer);
    reply.catch(() => undefined);
  }
}

/** A page command's result, or CdpCommandTimeoutError once its deadline
 * passes; a late result is dropped. */
async function withPageDeadline<T>(
  sent: Promise<T>,
  method: string,
  sessionId: string,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new CdpCommandTimeoutError(method, sessionId)),
      boundedTimeout(timeoutMs),
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([sent, deadline]);
  } finally {
    clearTimeout(timer);
    void sent.catch(() => undefined);
  }
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolveDelay) => {
    const timer = setTimeout(resolveDelay, milliseconds);
    timer.unref?.();
  });
}
