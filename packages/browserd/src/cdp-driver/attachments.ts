import type {
  BrowserActionCommand as BrowserActionCommandValue,
  BrowserTarget as BrowserTargetValue,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import { InteractionControllerError, InteractionDefiniteDriverError } from "@opengeni/interaction";
import { randomUUID } from "node:crypto";
import { MAX_CLOSED_BLANK_TABS } from "../attached-tab-ledger";
import {
  CdpCommandTimeoutError,
  type CdpEvent,
  CdpProtocolError,
  CdpSessionDetachedError,
  CdpTransportError,
} from "../cdp";
import { DialogBlockedError } from "./action-budget";
import { BrowserFrameStream } from "./frame-stream";
import {
  AttachmentChangedError,
  UNANSWERED_PROBE_TIMEOUT_MS,
  delay,
  missingExecutionContext,
} from "./limits";
import { browserDialog } from "./page-diagnostics";
import {
  DIALOG_NOT_CANCELLABLE_MESSAGE,
  PAGE_NOT_ANSWERING_HIDDEN_MESSAGE,
  PAGE_NOT_ANSWERING_MESSAGE,
  PAGE_STILL_BUSY_MESSAGE,
  tabCrashedError,
  tabNotRespondingError,
} from "./page-errors";
import {
  absoluteTargetUrl,
  documentGeneration,
  frameGeneration,
  isBlankTabUrl,
  isVisibleTarget,
  visiblePageTargets,
} from "./tabs";
import type { BrowserCdpConnection, MainFrame, TargetInfo, TargetState } from "./types";

const TARGET_CREATION_SETTLE_TIMEOUT_MS = 5_000;

/** The browser connection and attaching to each tab. @internal */
export class BrowserAttachments extends BrowserFrameStream {
  /** Forget a blank tab this session opened and has just closed, keeping its
   * ID so a later call that names it learns why it is gone. */
  protected recordClosedBlankTarget(targetId: string): void {
    this.removeState(targetId);
    this.createdTargetIds.delete(targetId);
    this.closedBlankTargetIds.delete(targetId);
    this.closedBlankTargetIds.add(targetId);
    while (this.closedBlankTargetIds.size > MAX_CLOSED_BLANK_TABS) {
      this.closedBlankTargetIds.delete(this.closedBlankTargetIds.values().next().value!);
    }
  }

  /** The http(s) URL an error page failed to load, read from its current
   * history entry. Null when it can't be read; the caller keeps the error URL. */
  async errorPageUrl(tabId: string): Promise<string | null> {
    return await this.errorPageDestination(this.browserTargetIdOf(tabId));
  }

  /** errorPageUrl by the browser's own target ID. */
  protected async errorPageDestination(targetId: string): Promise<string | null> {
    try {
      const connection = await this.ensureConnection();
      const info = (await this.targetInfos(connection)).find(
        (candidate) => candidate.targetId === targetId,
      );
      if (!info) return null;
      const history = await this.sendActionTarget<{ currentIndex?: unknown; entries?: unknown }>(
        await this.ensureTargetState(info),
        "Page.getNavigationHistory",
        {},
      );
      const entries = Array.isArray(history.entries) ? history.entries : [];
      const entry =
        typeof history.currentIndex === "number" ? entries[history.currentIndex] : undefined;
      if (!isRecord(entry) || typeof entry.url !== "string") return null;
      return /^https?:\/\//iu.test(entry.url) ? entry.url : null;
    } catch {
      return null;
    }
  }

  async target(tabId: string): Promise<BrowserTargetValue | null> {
    const targetId = this.browserTargetIdOf(tabId);
    const connection = await this.ensureConnection();
    const info = (await this.targetInfos(connection)).find(
      (candidate) => candidate.targetId === targetId,
    );
    if (!info && this.closedBlankTargetIds.has(targetId))
      throw this.closedBlankTargetError(targetId);
    if (!info && this.goneTargets.has(tabId)) throw this.missingTargetError(targetId);
    if (!info || !isVisibleTarget(info)) return null;
    let state = await this.ensureTargetState(info);
    // A JavaScript dialog blocks ordinary page-domain inspection. Keep the
    // event-derived target/document/frame generations authoritative until the
    // dialog is handled; otherwise the controller's generic pre-dispatch
    // target validation can fail before `handle_dialog` reaches Chromium.
    // A dialog can open just before its event arrives (the person's own
    // Chrome reports events by polling): a read that meets one reports it.
    const readFrame = async (current: TargetState) => {
      if (current.dialog) return;
      try {
        await this.untilDialog(current, async () => await this.refreshFrame(current));
      } catch (error) {
        if (!(error instanceof DialogBlockedError)) throw error;
      }
    };
    try {
      await readFrame(state);
    } catch (error) {
      // Like any read, one whose tab debugging ended since the last
      // observation (another extension's frame ends it) reads again on a new
      // attachment, once.
      if (!(await this.attachmentEndedUnder(state, error))) throw error;
      state = await this.ensureTargetState(await this.requireTargetInfo(connection, targetId));
      await readFrame(state);
    }
    return this.targetFromInfo(info, state);
  }

  protected async reconnectAfterProviderReconfiguration(): Promise<void> {
    for (const unsubscribe of this.browserUnsubscribe.splice(0)) unsubscribe();
    for (const targetId of [...this.states.keys()]) this.removeState(targetId);
    this.firstSeenAt.clear();
    this.attaching.clear();
    this.attachingSessions.clear();
    this.targetPhysicalGenerations.clear();
    this.endedAttachments.clear();
    this.forgetAutoAttachments();
    this.selectedTargetId = null;
    this.userAgentMetadataPromise = null;
    this.userAgent = "";
    this.presentedUserAgent = null;
    this.browserProduct = "";
    this.physicalGeneration = randomUUID();
    const previous = this.connection;
    this.connection = null;
    this.connectionPromise = null;
    previous?.close();

    const connection = await this.ensureConnection();
    let targets = visiblePageTargets(await this.targetInfos(connection));
    if (targets.length === 0) {
      const created = await connection.send<{ targetId?: unknown }>("Target.createTarget", {
        ...this.contextScope(),
        url: "about:blank",
        background: true,
      });
      if (typeof created.targetId !== "string") {
        throw new Error("reconfigured browser did not return a target id");
      }
      targets = visiblePageTargets(await this.targetInfos(connection));
    }
    const selected = targets[0];
    if (!selected) throw new Error("reconfigured browser has no page target");
    this.selectedTargetId = selected.targetId;
  }

  protected async withTarget<T>(
    targetId: string,
    operation: (state: TargetState, info: TargetInfo) => Promise<T>,
    options: { read?: boolean; retryBeforeInput?: () => boolean } = {},
  ): Promise<T> {
    const connection = await this.ensureConnection();
    let info = await this.requireTargetInfo(connection, targetId);
    const attached = this.states.get(targetId);
    const state = await this.ensureTargetState(info);
    if (state !== attached && state.startedRestoredPage) {
      info = await this.requireTargetInfo(connection, targetId);
    }
    const result = state.tail.then(async () => {
      this.assertCurrentTargetState(state);
      state.nodeRoute = null;
      state.accessibilityRebuildDue = true;
      try {
        return await operation(state, info);
      } finally {
        state.nodeRoute = null;
      }
    });
    state.tail = result.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await result;
    } catch (error) {
      // A renderer that died mid-command ends that command through the detach
      // below; report the crash itself rather than the transport symptom.
      if (this.crashedTargets.has(targetId)) throw tabCrashedError();
      if (error instanceof CdpCommandTimeoutError && error.sessionId)
        throw await this.notAnsweringError(targetId, error);
      // A read changes nothing, so one whose tab debugging ended under it
      // (Chrome detaches when another extension adds a frame to the page, as
      // password managers do for their inline menu) reads again on a new
      // attachment, as does an action that has not sent input yet. A tab
      // that closed meanwhile then says so.
      if (
        (options.read || options.retryBeforeInput?.() === true) &&
        (await this.attachmentEndedUnder(state, error))
      )
        return await this.withTarget(targetId, operation);
      throw error;
    }
  }

  /** Whether an operation failed only because the debugging session of its
   * tab ended while it ran. The session's end is applied once its detach
   * event has arrived, which attached Chrome reports by polling. */
  protected async attachmentEndedUnder(state: TargetState, error: unknown): Promise<boolean> {
    if (
      !(
        error instanceof CdpSessionDetachedError ||
        error instanceof CdpProtocolError ||
        error instanceof AttachmentChangedError ||
        (error instanceof InteractionControllerError &&
          error.code === "resource_unavailable" &&
          error.retryable)
      )
    )
      return false;
    try {
      await (await this.ensureConnection()).flushEvents?.();
    } catch {
      return false;
    }
    return this.states.get(state.targetId) !== state && !this.crashedTargets.has(state.targetId);
  }

  protected async ensureTargetState(info: TargetInfo): Promise<TargetState> {
    const existing = this.states.get(info.targetId);
    if (existing) return existing;
    const inFlight = this.attaching.get(info.targetId);
    if (inFlight) return await inFlight;
    const promise = this.attachTarget(info);
    this.attaching.set(info.targetId, promise);
    try {
      return await promise;
    } finally {
      this.attaching.delete(info.targetId);
    }
  }

  /**
   * The error for a tab whose page did not answer in time. Where a dialog
   * only the person sees may hold a tab in front, it says so and how to
   * cancel it, and the tab is remembered until its page answers again.
   */
  private async notAnsweringError(
    targetId: string,
    cause: CdpCommandTimeoutError,
  ): Promise<InteractionControllerError> {
    if (!this.personDialogs || !(await this.personDialogs.inFront(targetId).catch(() => false)))
      return tabNotRespondingError(cause);
    this.unansweredTabs.add(targetId);
    const failure = new InteractionControllerError(
      "tab_not_responding",
      PAGE_NOT_ANSWERING_MESSAGE,
    );
    failure.cause = cause;
    return failure;
  }

  /**
   * Cancel a dialog only the person sees in a tab whose page did not answer:
   * hide the tab for a moment, which makes the browser close it as Cancel.
   * True once the page answers again right after; false when it answered
   * already, so there was no such dialog and the action runs as usual.
   * Otherwise it fails without a claim of a cancelled dialog.
   */
  protected async cancelPersonDialog(
    command: BrowserActionCommandValue,
    targetId: string,
  ): Promise<boolean> {
    const personDialogs = this.personDialogs!;
    if (command.browserSessionId !== this.browserSessionId)
      throw new InteractionDefiniteDriverError(
        "resource_not_found",
        "browser command targets another browser session",
      );
    if (command.controllerGeneration !== this.controllerGeneration)
      throw new InteractionDefiniteDriverError(
        "controller_stale",
        "browser command targets an earlier controller",
      );
    // The page cannot be read, so only the tab itself is checked.
    if (command.expectedTargetGeneration !== this.targetGeneration(targetId))
      throw new InteractionDefiniteDriverError(
        "target_stale",
        "browser command targets an earlier target generation",
      );
    const connection = await this.ensureConnection();
    const info = await this.requireTargetInfo(connection, targetId);
    const answersWithin = async (timeoutMs: number) => {
      try {
        await this.probing(targetId, timeoutMs, () => this.ensureTargetState(info));
        return true;
      } catch (error) {
        if (error instanceof InteractionControllerError && error.code === "tab_not_responding")
          return false;
        throw error;
      }
    };
    // The person may have answered it meanwhile.
    if (await answersWithin(UNANSWERED_PROBE_TIMEOUT_MS)) return false;
    const hidden = await personDialogs.hideForAMoment(targetId);
    if (hidden === "unavailable")
      throw new InteractionDefiniteDriverError(
        "tab_not_responding",
        DIALOG_NOT_CANCELLABLE_MESSAGE,
      );
    // A tab not in front holds no such dialog: the browser closes them itself
    // there. Nothing was switched.
    if (hidden === "not_front")
      throw new InteractionDefiniteDriverError("tab_not_responding", PAGE_STILL_BUSY_MESSAGE);
    // A page such a dialog held answers right away once it closed; one that
    // does not is most likely busy (one whose work happens to end just then
    // cannot be told apart, nor a dialog whose page answers only later).
    if (!(await answersWithin(HIDDEN_TAB_ANSWER_TIMEOUT_MS)))
      throw new InteractionDefiniteDriverError(
        "tab_not_responding",
        PAGE_NOT_ANSWERING_HIDDEN_MESSAGE,
      );
    return true;
  }

  /** Run `work` with attaching to the tab bounded by `timeoutMs`. */
  protected async probing<T>(
    targetId: string,
    timeoutMs: number,
    work: () => Promise<T>,
  ): Promise<T> {
    this.probeDeadlines.set(targetId, timeoutMs);
    try {
      return await work();
    } finally {
      this.probeDeadlines.delete(targetId);
    }
  }

  private async attachTarget(info: TargetInfo): Promise<TargetState> {
    const connection = await this.ensureConnection();
    const authorityGeneration = this.targetPhysicalGeneration(info.targetId);
    const attached = await connection.send<{ sessionId?: unknown }>("Target.attachToTarget", {
      targetId: info.targetId,
      flatten: true,
    });
    if (typeof attached.sessionId !== "string") throw new Error("CDP did not attach the target");
    const sessionId = attached.sessionId;
    this.attachingSessions.set(info.targetId, sessionId);
    // A tab whose renderer already died answers no page command; Chrome says so
    // on Inspector.enable. Watch for it so attachment fails fast instead of
    // hanging every later command until its timeout.
    let signalCrash: () => void = () => undefined;
    const crashed = new Promise<null>((resolve) => {
      signalCrash = () => resolve(null);
    });
    const stopCrashWatch = connection.on("Inspector.targetCrashed", () => signalCrash(), sessionId);
    // Only the crash signal matters here; a slow or unsupported enable must not
    // replace the real initialization outcome.
    void connection.send("Inspector.enable", {}, { sessionId }).catch(() => undefined);
    let frame: MainFrame;
    let loadingRestored = false;
    const viewport = this.viewportFor(info.targetId);
    let attachTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const initialized = (async () => {
        await Promise.all([
          // Runtime stays disabled: a page can detect an enabled Runtime
          // domain (it serializes every console argument), the common
          // automation tell. Console messages and exceptions are read on
          // demand instead (harvestRuntimeDiagnostics).
          connection.send("Page.enable", {}, { sessionId }),
          // Lightpanda 0.3.5 does not replay earlier console messages when
          // Runtime is enabled, so an on-demand read would find nothing. It
          // keeps Runtime enabled and reports them as they happen.
          ...(this.engine === "lightpanda"
            ? [connection.send("Runtime.enable", {}, { sessionId })]
            : []),
          connection.send("DOM.enable", {}, { sessionId }),
          connection.send("Accessibility.enable", {}, { sessionId }),
          connection.send("Network.enable", {}, { sessionId }),
          connection.send("Log.enable", {}, { sessionId }),
        ]);
        await this.applyEmulation(connection, sessionId);
        if (viewport) await this.applyViewport(connection, sessionId, viewport);
        return await this.mainFrame(sessionId);
      })();
      // Checking whether a tab that did not answer before answers now waits
      // briefly; using it waits the full time, as a slow page may need.
      const probeDeadline = this.probeDeadlines.get(info.targetId);
      const attachTimeoutMs =
        this.attachTimeoutMs !== undefined && probeDeadline !== undefined
          ? Math.min(this.attachTimeoutMs, probeDeadline)
          : this.attachTimeoutMs;
      const outcome = await Promise.race([
        initialized,
        crashed,
        ...(attachTimeoutMs === undefined
          ? []
          : [
              new Promise<never>((_resolve, reject) => {
                attachTimer = setTimeout(() => {
                  void initialized.catch(() => undefined);
                  reject(new CdpCommandTimeoutError("Page.enable", sessionId));
                }, attachTimeoutMs);
                attachTimer.unref?.();
              }),
            ]),
      ]);
      if (!outcome) {
        // Detaching below ends the enables still waiting on the dead renderer.
        void initialized.catch(() => undefined);
        const loadUntil = this.restoredTargets.get(info.targetId);
        if (loadUntil === null || (loadUntil !== undefined && Date.now() < loadUntil)) {
          // A reopened tab Chrome has not loaded yet: load its page now, as
          // switching to it would but without activating it, and attach
          // again once it has a renderer.
          if (loadUntil === null) {
            this.restoredTargets.set(info.targetId, Date.now() + RESTORED_TAB_LOAD_TIMEOUT_MS);
            await connection
              .send("Page.reload", {}, { sessionId, timeoutMs: RESTORED_TAB_RELOAD_TIMEOUT_MS })
              .catch(() => undefined);
          }
          loadingRestored = true;
          throw new InteractionControllerError(
            "resource_unavailable",
            "Browser tab is loading its page",
            true,
          );
        }
        this.restoredTargets.delete(info.targetId);
        this.crashedTargets.add(info.targetId);
        throw tabCrashedError();
      }
      frame = outcome;
      if (
        this.attachingSessions.get(info.targetId) !== sessionId ||
        this.targetPhysicalGeneration(info.targetId) !== authorityGeneration
      ) {
        throw new InteractionControllerError(
          "resource_unavailable",
          "Browser tab detached during attachment",
          true,
        );
      }
    } catch (error) {
      // Failed initialization never enters states, so normal target cleanup cannot
      // find it. Release only this CDP attachment; preserve the page and profile.
      await connection
        .send("Target.detachFromTarget", { sessionId }, { timeoutMs: 500 })
        .catch(() => undefined);
      if (loadingRestored) {
        await delay(RESTORED_TAB_ATTACH_INTERVAL_MS);
        return await this.attachTarget(info);
      }
      if (error instanceof CdpCommandTimeoutError && error.sessionId)
        throw await this.notAnsweringError(info.targetId, error);
      throw error;
    } finally {
      if (attachTimer !== undefined) clearTimeout(attachTimer);
      stopCrashWatch();
      if (this.attachingSessions.get(info.targetId) === sessionId)
        this.attachingSessions.delete(info.targetId);
    }
    this.crashedTargets.delete(info.targetId);
    this.unansweredTabs.delete(info.targetId);
    // The same document as when the tab's last attachment ended keeps that
    // attachment's authority: its target, document and frame generations and
    // element references.
    const ended = this.endedAttachments.get(info.targetId);
    this.endedAttachments.delete(info.targetId);
    const resumed =
      ended?.replacedBy === authorityGeneration &&
      ended.loaderId === frame.loaderId &&
      ended.frameId === frame.id
        ? ended
        : null;
    const stateAuthority = resumed?.authorityGeneration ?? authorityGeneration;
    // A reopened tab whose page this attachment started shows it once it
    // has loaded, as a tab Chrome restored itself does.
    const startedRestoredLoad = typeof this.restoredTargets.get(info.targetId) === "number";
    this.restoredTargets.delete(info.targetId);
    const state: TargetState = {
      targetId: info.targetId,
      sessionId,
      authorityGeneration: stateAuthority,
      actionEffectCount: 0,
      ...(startedRestoredLoad ? { startedRestoredPage: true as const } : {}),
      unsettledHitTargetGuards: [],
      createdAt: this.firstSeen(info.targetId),
      frame,
      documentGeneration: documentGeneration(
        this.controllerGeneration,
        stateAuthority,
        info.targetId,
        frame.loaderId,
      ),
      frameGeneration: frameGeneration(
        this.controllerGeneration,
        stateAuthority,
        info.targetId,
        frame.id,
      ),
      committedLoaders: [frame.loaderId],
      abandonedLoaders: [],
      mainFrameCommits: 0,
      documentCommits: 0,
      inputFence: null,
      // Element references of a resumed document resolve as before; the next
      // full read still rebuilds the snapshot.
      accessibility: resumed?.accessibility ?? null,
      accessibilityRebuiltAt: 0,
      accessibilityNodeCount: null,
      accessibilityRebuildDue: true,
      accessibilityBounded: resumed?.accessibilityBounded ?? false,
      // A resumed document keeps its generation, and a document that drew
      // once still draws: input to it needs no new capture, which another
      // extension's frame in the page could refuse.
      ...(resumed?.inputDrawnDocument !== undefined
        ? { inputDrawnDocument: resumed.inputDrawnDocument }
        : {}),
      dialog: null,
      diagnostics: {
        consoleErrorCount: 0,
        failedRequestCount: 0,
        downloadCount: 0,
        pageErrorCount: 0,
      },
      diagnosticEntries: [],
      diagnosticSequence: 0,
      droppedDiagnosticSequence: 0,
      requestEntries: [],
      droppedRequestSequence: 0,
      runtimeDiagnosticKeys: new Set(),
      inflightRequests: new Set(),
      networkTrackingOverflow: false,
      failedRequests: new Set(),
      requests: new Map(),
      lastNetworkActivityAt: Date.now(),
      networkActivitySequence: 0,
      navigationSequence: 0,
      navigationPending: false,
      screencasts: new Map(),
      capturesRunning: new Map(),
      tail: Promise.resolve(),
      unsubscribe: [],
      oopifs: new Map(),
      workers: new Map(),
      nodeRoute: null,
      ...(viewport
        ? {
            emulatedViewport: {
              width: viewport.width,
              height: viewport.height,
              deviceScaleFactor: viewport.deviceScaleFactor,
            },
            touchEmulated: viewport.mobile,
          }
        : {}),
    };
    state.unsubscribe.push(
      connection.on("Inspector.targetCrashed", () => this.onTargetCrashed(state), sessionId),
      connection.on(
        "Page.frameNavigated",
        (event) => this.onFrameNavigated(state, event),
        sessionId,
      ),
      // A click that submits a form or follows a link starts a navigation the
      // renderer reports before it answers the click, while the request and the
      // new document come later. These events let an action wait for it.
      connection.on(
        "Page.frameRequestedNavigation",
        (event) => {
          if (event.params.disposition === "currentTab") this.onNavigationStarted(state, event);
        },
        sessionId,
      ),
      connection.on(
        "Page.frameStartedNavigating",
        (event) => {
          const type = event.params.navigationType;
          if (type !== "sameDocument" && type !== "historySameDocument")
            this.onNavigationStarted(state, event);
        },
        sessionId,
      ),
      connection.on(
        "Page.frameStoppedLoading",
        (event) => {
          if (event.params.frameId !== state.frame.id) return;
          state.navigationPending = false;
          this.endActionNavigationWatch(state);
        },
        sessionId,
      ),
      // A same-document navigation (a history entry made by pushState, a
      // fragment) commits without a new loader or frameNavigated event.
      connection.on(
        "Page.navigatedWithinDocument",
        (event) => {
          if (event.params.frameId === state.frame.id) state.mainFrameCommits += 1;
        },
        sessionId,
      ),
      ...(this.engine === "lightpanda"
        ? [
            connection.on(
              "Runtime.consoleAPICalled",
              (event) => this.appendRuntimeDiagnostic(state, "console", event.params),
              sessionId,
            ),
            connection.on(
              "Runtime.exceptionThrown",
              (event) => this.appendRuntimeDiagnostic(state, "page_error", event.params),
              sessionId,
            ),
          ]
        : []),
      ...this.trackNetwork(connection, state, sessionId, true),
      connection.on(
        "Page.javascriptDialogOpening",
        (event) => {
          state.dialog = browserDialog(event.params, this.timestamp());
        },
        sessionId,
      ),
      connection.on(
        "Page.javascriptDialogClosed",
        () => {
          state.dialog = null;
          // A click the dialog interrupted left its guard armed; with the
          // dialog gone, nothing is left for it to judge.
          void this.settleUnsettledHitTargetGuards(state).catch(() => undefined);
        },
        sessionId,
      ),
    );
    if (resumed) this.targetPhysicalGenerations.set(info.targetId, stateAuthority);
    this.states.set(info.targetId, state);
    if (this.engine === "chromium") {
      try {
        await this.attachFrameSessions(connection, state, sessionId, state.unsubscribe);
      } catch (error) {
        // Without OOPIF sessions cross-origin frames stay opaque, as before.
        if (error instanceof CdpTransportError) throw error;
      }
    }
    if (startedRestoredLoad) {
      // Best effort: a page still loading after this is observed as it is.
      await this.waitForRestoredPage(state, info.url).catch(() => undefined);
    }
    return state;
  }

  /** Wait until a reopened tab whose page this driver started shows that
   * page (not the empty document a new renderer starts with) and has parsed
   * it, as long as RESTORED_TAB_LOAD_TIMEOUT_MS. */
  private async waitForRestoredPage(state: TargetState, url: string): Promise<void> {
    const blank = isBlankTabUrl(url);
    const deadline = Date.now() + RESTORED_TAB_LOAD_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        const value = await this.evaluate(
          state,
          `document.readyState !== "loading" && (${blank} || location.href !== "about:blank")`,
        );
        if (value === true) return;
      } catch (error) {
        if (!missingExecutionContext(error)) throw error;
      }
      await delay(25);
    }
  }

  private onNavigationStarted(state: TargetState, event: CdpEvent): void {
    if (event.params.frameId !== state.frame.id) return;
    state.navigationPending = true;
    state.navigationSequence += 1;
    this.watchActionNavigation(state, event);
  }

  /** Headed Chromium can acknowledge a background target before its first URL
   * reaches Target.getTargets/Page.getFrameTree. Do not expose that transient
   * empty document (or fail after the tab was already created); wait for the
   * exact returned target to become observable while keeping it unfocused. */
  protected async waitForCreatedTargetInfo(
    connection: BrowserCdpConnection,
    targetId: string,
  ): Promise<TargetInfo> {
    const deadline = Date.now() + TARGET_CREATION_SETTLE_TIMEOUT_MS;
    let last: TargetInfo | null = null;
    do {
      last =
        (await this.targetInfos(connection)).find((candidate) => candidate.targetId === targetId) ??
        null;
      if (last && isVisibleTarget(last) && absoluteTargetUrl(last.url)) return last;
      await delay(25);
    } while (Date.now() < deadline);
    if (!last || !isVisibleTarget(last)) {
      throw new InteractionDefiniteDriverError("target_not_found", "browser target does not exist");
    }
    throw new InteractionDefiniteDriverError(
      "timeout",
      "browser target did not become observable",
      true,
    );
  }

  protected async waitForCreatedTargetFrame(state: TargetState): Promise<void> {
    const deadline = Date.now() + TARGET_CREATION_SETTLE_TIMEOUT_MS;
    do {
      await this.refreshFrame(state);
      if (absoluteTargetUrl(state.frame.url)) return;
      await delay(25);
    } while (Date.now() < deadline);
    throw new InteractionDefiniteDriverError(
      "timeout",
      "browser target document did not become observable",
      true,
    );
  }

  private onFrameNavigated(state: TargetState, event: CdpEvent): void {
    if (!isRecord(event.params.frame) || typeof event.params.frame.parentId === "string") return;
    const frame = event.params.frame;
    if (
      typeof frame.id !== "string" ||
      typeof frame.loaderId !== "string" ||
      typeof frame.url !== "string"
    ) {
      return;
    }
    // Some CDP-compatible engines omit `parentId` on child-frame navigation
    // events. A page target has one established main-frame id, so never let a
    // malformed child event invalidate the top-level document generation.
    // `refreshFrame` still detects the exceptional case where the real main
    // frame id itself changes.
    if (frame.id !== state.frame.id) return;
    state.navigationPending = false;
    state.mainFrameCommits += 1;
    this.endActionNavigationWatch(state);
    if (frame.loaderId !== state.frame.loaderId) {
      // The previous document and its frames are gone. Chromium does not
      // always report their unfinished requests (a WebUI start page's
      // resources, for one), so they must not keep the new page loading.
      for (const requestId of [...state.inflightRequests]) {
        const loaderId = state.requests.get(requestId)?.loaderId;
        if (loaderId == null || loaderId === frame.loaderId) continue;
        state.inflightRequests.delete(requestId);
        state.requests.delete(requestId);
      }
    }
    const replaced = frame.loaderId !== state.frame.loaderId;
    this.adoptMainFrame(state, { id: frame.id, loaderId: frame.loaderId, url: frame.url });
    // Any main-frame commit can change the page's content, so its snapshot
    // is read again even when the loader id stayed the same.
    if (!replaced) state.accessibility = null;
  }

  /**
   * The tab's renderer died. Nothing will answer its pending or later page
   * commands, so detach: that ends every command waiting on it at once, and
   * the next use re-attaches and reports the crash immediately.
   */
  private onTargetCrashed(state: TargetState): void {
    if (this.states.get(state.targetId) !== state) return;
    this.crashedTargets.add(state.targetId);
    const forget = () => {
      if (this.states.get(state.targetId) !== state) return;
      this.targetPhysicalGenerations.set(state.targetId, randomUUID());
      // A crashed page is never the same document again.
      this.endedAttachments.delete(state.targetId);
      this.removeState(state.targetId, true);
    };
    void this.ensureConnection()
      .then((connection) =>
        connection.send(
          "Target.detachFromTarget",
          { sessionId: state.sessionId },
          { timeoutMs: 1_000 },
        ),
      )
      .catch(() => undefined)
      .finally(forget);
  }
}

/** How long a reopened tab Chrome had not loaded yet gets to start a
 * renderer once its load was asked for, and how often attachment retries
 * meanwhile. A tab still without one after that is reported as crashed. */
const RESTORED_TAB_LOAD_TIMEOUT_MS = 10_000;

const RESTORED_TAB_RELOAD_TIMEOUT_MS = 2_000;

const RESTORED_TAB_ATTACH_INTERVAL_MS = 100;

/** How soon a page must answer once its tab was hidden for a moment to count
 * as one a dialog only the person sees held: such a page answers within tens
 * of milliseconds of the dialog closing, while a busy one rarely finishes its
 * work in exactly that moment. */
const HIDDEN_TAB_ANSWER_TIMEOUT_MS = 500;
