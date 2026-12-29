import type {
  BrowserObservation as BrowserObservationValue,
  BrowserTarget as BrowserTargetValue,
} from "@opengeni/contracts";
import {
  type BrowserInteractionDriver,
  InteractionDefiniteDriverError,
} from "@opengeni/interaction";
import { CdpCommandTimeoutError } from "./cdp";
import { BrowserActions } from "./cdp-driver/actions";
import {
  NavigationNotAnsweredError,
  TARGET_CLOSE_SETTLE_TIMEOUT_MS,
  assertOwnedCdpProcess,
  delay,
  ownedCdpProcessId,
} from "./cdp-driver/limits";
import {
  closedTargetListFailure,
  isBlankTabUrl,
  isVisibleTarget,
  visiblePageTargets,
  visibleTargets,
} from "./cdp-driver/tabs";
import type {
  BrowserCdpConnection,
  BrowserRuntimeSnapshot,
  BrowserTabNavigationOptions,
  TargetInfo,
  TargetState,
} from "./cdp-driver/types";
import {
  type HeadlessSessionCookies,
  captureHeadlessSessionCookies,
  restoreHeadlessSessionCookies,
} from "./headless-session-cookies";
import type { OwnedManagedBrowserProcess } from "./runner/types";

const BROWSER_START_TIMEOUT_MS = 30_000;

const GRACEFUL_BROWSER_CLOSE_TIMEOUT_MS = 30_000;

/** How long the controller's own close request may take to be acknowledged. */
const BROWSER_CLOSE_REQUEST_TIMEOUT_MS = 5_000;

/**
 * Target-scoped browser authority. The runner owns the browser process and
 * its private profile; Opengeni talks to that browser through one local CDP
 * connection and keeps an independent causal queue for every target.
 */
export class AgentBrowserDriver extends BrowserActions implements BrowserInteractionDriver {
  /**
   * Start a session that continues in the person's browser, where an earlier
   * runtime of it left its tabs (after an idle release or a controller
   * restart): carry on in the tab it was using, or else in another tab it
   * opened that is still open. With none of its tabs left it starts with
   * none, as it ended, and returns null: opening a tab nobody asked for would
   * put a stray blank tab in the person's window. A session with no earlier
   * runtime starts as start does.
   */
  async resume(): Promise<BrowserObservationValue | null> {
    if (this.targetLifecycle !== "cdp" || !this.ownedTabs?.previous) return await this.start();
    this.started = true;
    const connection = await this.ensureConnection();
    await this.windowParking?.presentNow();
    const rebound = await this.rebindPreviousTarget(connection);
    if (rebound) return rebound;
    this.windowParking?.arm();
    return null;
  }

  async start(
    url?: string,
    options: BrowserTabNavigationOptions = {},
  ): Promise<BrowserObservationValue> {
    const deferNavigation = url !== undefined && url !== "about:blank";
    // Resolving the browser's private CDP endpoint is itself the cold-start
    // primitive (it launches the browser when needed). Connect once, reuse the
    // launch-created page, and perform the one intended navigation through our
    // target-scoped CDP authority.
    this.started = true;
    let connection: BrowserCdpConnection;
    let target: TargetInfo;
    if (this.targetLifecycle === "cdp") {
      connection = await this.ensureConnection();
      await this.windowParking?.presentNow();
      if (deferNavigation) connection.assertNavigable?.(url);
      // A session continuing in the person's browser (after an idle release
      // or a controller restart) carries on in the tab it was using.
      const rebound = deferNavigation ? null : await this.rebindPreviousTarget(connection);
      if (rebound) return rebound;
      const created = await connection.send<{ targetId?: unknown }>(
        "Target.createTarget",
        { url: "about:blank", background: true, ...this.contextScope() },
        { timeoutMs: BROWSER_START_TIMEOUT_MS },
      );
      if (typeof created.targetId !== "string" || !created.targetId) {
        throw new Error("browser did not return its initial page target");
      }
      this.recordCreatedTarget(created.targetId);
      // Attached Chrome's tab inventory may lag the creation receipt. Never
      // substitute another tab (even another blank tab) for the exact target
      // we created: the initial navigation would overwrite the user's page.
      try {
        target = await this.waitForCreatedTargetInfo(connection, created.targetId);
        this.selectedTargetId = target.targetId;
        this.ownedTabsChanged();
        if (deferNavigation)
          this.startLoadError = await this.navigate(
            await this.ensureTargetState(target),
            url,
            options,
          );
        this.windowParking?.arm();
        return await this.observe(target.targetId);
      } catch (error) {
        // The session never started, so nothing can use or close this tab.
        await this.discardCreatedTarget(connection, created.targetId);
        throw error;
      }
    } else {
      connection = await this.ensureConnection();
      // A browser reattached after a controller restart may still have the
      // windows its previous controller parked.
      await this.windowParking?.presentNow();
      if (this.headlessSessionCookies) {
        await restoreHeadlessSessionCookies(connection, this.headlessSessionCookies);
        this.headlessSessionCookies = null;
      }
      // A restored profile can reopen a tab whose renderer is already dead.
      // That tab stays in the inventory for the user to close; startup selects
      // the first live tab instead, and only creates one when none is live.
      let page: TargetInfo | undefined;
      const initialTargets = await this.targetInfos(connection);
      for (const candidate of visiblePageTargets(initialTargets)) {
        try {
          await this.ensureTargetState(candidate);
        } catch (error) {
          if (this.crashedTargets.has(candidate.targetId)) continue;
          throw error;
        }
        page = candidate;
        break;
      }
      if (!page) {
        const created = await connection.send<{ targetId?: unknown }>(
          "Target.createTarget",
          { url: "about:blank", background: true, ...this.contextScope() },
          { timeoutMs: BROWSER_START_TIMEOUT_MS },
        );
        if (typeof created.targetId !== "string") {
          throw new Error("managed browser did not return its initial page target");
        }
        page = await this.waitForCreatedTargetInfo(connection, created.targetId);
      }
      target = page;
      this.closeStartupNewTabPages(connection, initialTargets, page.targetId);
    }
    this.selectedTargetId = target.targetId;
    // A managed browser starts on its own startup page (the new-tab page),
    // which is not the blank page the caller asked for.
    if (deferNavigation || (url === "about:blank" && target.url !== url)) {
      this.startLoadError = await this.navigate(await this.ensureTargetState(target), url, options);
    }
    this.windowParking?.arm();
    return await this.observe(target.targetId);
  }

  /** Private launch attestation; never returned in observations or snapshots. */
  async ownedProcessIdentity(): Promise<OwnedManagedBrowserProcess | null> {
    if (!this.connection || !this.connectionEndpoint || !this.runner.ownedProcessIdentity)
      return null;
    const pid = await ownedCdpProcessId(this.connection);
    const process = await this.runner.ownedProcessIdentity(this.connectionEndpoint, pid);
    if (!process) return null;
    await assertOwnedCdpProcess(this.connection, process);
    return process;
  }

  /** Tab inventory. Saved snapshots take their tabs from here. */
  async listTargets(): Promise<BrowserTargetValue[]> {
    const connection = await this.ensureConnection();
    const infos = visibleTargets(await this.targetInfos(connection));
    return infos.map((info) => this.targetFromInfo(info, this.states.get(info.targetId) ?? null));
  }

  async openTarget(
    url = "about:blank",
    options: BrowserTabNavigationOptions = {},
  ): Promise<BrowserObservationValue> {
    const state = await this.createTarget(url, options);
    return await this.observe(state.targetId);
  }

  /** Open a tab when the caller needs inventory rather than page content. */
  async openTargetWithInventory(url = "about:blank"): Promise<BrowserTargetValue[]> {
    const state = await this.createTarget(url);
    if (!state.dialog) await this.refreshFrame(state);
    const targets = await this.listTargets();
    this.assertCurrentTargetState(state);
    return targets;
  }

  private async createTarget(
    url: string,
    options: BrowserTabNavigationOptions = {},
  ): Promise<TargetState> {
    if (!this.tabControl) {
      throw new InteractionDefiniteDriverError(
        "unsupported",
        "this browser engine does not support multiple tabs",
      );
    }
    const connection = await this.ensureConnection();
    // Establish the blank document and target policies before remote navigation.
    // A slow response must use the navigation budget, not the target-creation deadline.
    const deferNavigation = url !== "about:blank";
    if (deferNavigation) connection.assertNavigable?.(url);
    const result = await connection.send<{ targetId?: unknown }>("Target.createTarget", {
      ...this.contextScope(),
      url: deferNavigation ? "about:blank" : url,
      background: true,
    });
    if (typeof result.targetId !== "string") throw new Error("CDP did not return a target id");
    this.recordCreatedTarget(result.targetId);
    const previousSelection = this.selectedTargetId;
    const createdTarget = await this.waitForCreatedTargetInfo(connection, result.targetId);
    const createdState = await this.ensureTargetState(createdTarget);
    await this.waitForCreatedTargetFrame(createdState);
    this.selectedTargetId = result.targetId;
    this.ownedTabsChanged();
    if (deferNavigation) {
      try {
        await this.navigate(createdState, url, options);
      } catch (error) {
        // A slow page may still finish loading in a tab the caller can list
        // and select. Any other failure leaves a tab nobody asked for: the
        // blank bootstrap document, or a page the browser will not let us
        // control. The caller was told the open failed, so close it.
        if (!isNavigationTimeout(error)) {
          await this.discardCreatedTarget(connection, result.targetId);
          if (this.selectedTargetId === result.targetId) this.selectedTargetId = previousSelection;
          this.ownedTabsChanged();
        }
        throw error;
      }
    }
    await this.closeLeftBlankTarget(connection, previousSelection);
    // Navigating may have moved the tab to a new attachment.
    return this.states.get(result.targetId) ?? createdState;
  }

  private async discardCreatedTarget(
    connection: BrowserCdpConnection,
    targetId: string,
  ): Promise<void> {
    this.removeState(targetId);
    if (this.selectedTargetId === targetId) this.selectedTargetId = null;
    try {
      await this.closeTargetAndSettle(connection, targetId);
      this.createdTargetIds.delete(targetId);
    } catch {
      // Best effort: the tab may already be gone, and the original failure
      // is what the caller needs to see. A tab still open stays recorded, so
      // the session's cleanup closes it while it is blank.
    }
    this.ownedTabsChanged();
  }

  /** A managed Chrome opens its own new-tab page at launch beside the page
   * the driver uses. Tab lists hide it, yet it keeps a renderer for the page
   * and another for its embedded Google bar alive for the browser's lifetime.
   * Close it in the background; startup does not wait for the close. */
  private closeStartupNewTabPages(
    connection: BrowserCdpConnection,
    targets: readonly TargetInfo[],
    selectedTargetId: string,
  ): void {
    for (const info of targets) {
      if (info.type !== "page" || info.targetId === selectedTargetId) continue;
      if (info.url !== "chrome://newtab/" && info.url !== "chrome://new-tab-page/") continue;
      this.removeState(info.targetId);
      void connection.send("Target.closeTarget", { targetId: info.targetId }).catch(() => {});
    }
  }

  /** Target.closeTarget is acknowledged before the browser drops the tab from
   * Target.getTargets, and a cold or loaded browser can keep listing it for a
   * moment. Wait until it is gone, so a tab list returned after a close never
   * shows the closed tab. */
  private async closeTargetAndSettle(
    connection: BrowserCdpConnection,
    targetId: string,
  ): Promise<void> {
    await this.keepingBrowserOpen(connection, targetId, async () => {
      await connection.send("Target.closeTarget", { targetId });
      await this.settleClosedTarget(connection, targetId);
    });
  }

  private async settleClosedTarget(
    connection: BrowserCdpConnection,
    targetId: string,
  ): Promise<void> {
    const deadline = Date.now() + TARGET_CLOSE_SETTLE_TIMEOUT_MS;
    while ((await this.targetInfos(connection)).some((info) => info.targetId === targetId)) {
      if (Date.now() >= deadline) return;
      await delay(25);
    }
  }

  async selectTarget(tabId: string): Promise<BrowserObservationValue> {
    const targetId = this.browserTargetIdOf(tabId);
    const connection = await this.ensureConnection();
    await this.requireTargetInfo(connection, targetId);
    const previousSelection = this.selectedTargetId;
    this.selectedTargetId = targetId;
    this.ownedTabsChanged();
    await this.closeLeftBlankTarget(connection, previousSelection);
    return await this.observe(tabId);
  }

  /** Close the tab this session just moved away from when the session opened
   * it and it is still blank, such as the empty tab a new session starts in.
   * The agent has moved on to another tab, and an empty tab would otherwise
   * stay in the person's browser until the session is released or ends.
   * Never touches a tab the session did not open, a tab showing a page, a tab
   * on its way to one (Chrome still lists a blank address until a navigation
   * commits), or a tab another session is using. A tab whose navigation this
   * session cannot see, because it no longer follows that tab, is left too.
   * Best effort: a tab that could not be closed stays recorded, so the
   * session's cleanup closes it later. */
  private async closeLeftBlankTarget(
    connection: BrowserCdpConnection,
    targetId: string | null,
  ): Promise<void> {
    if (!this.ownedTabs || targetId === null || targetId === this.selectedTargetId) return;
    if (!this.createdTargetIds.has(targetId) || this.ownedTabs.inUseElsewhere?.(targetId)) return;
    if (!this.leftWithoutNavigation(targetId)) return;
    try {
      const info = (await this.targetInfos(connection)).find(
        (candidate) => candidate.targetId === targetId,
      );
      // Read again after listing: a navigation may have started meanwhile.
      if (!info || !isBlankTabUrl(info.url) || !this.leftWithoutNavigation(targetId)) return;
      await this.closeTargetAndSettle(connection, targetId);
    } catch {
      return;
    }
    this.recordClosedBlankTarget(targetId);
    this.ownedTabsChanged();
  }

  /** Whether this session follows the tab and no navigation of its page has
   * started without committing. */
  private leftWithoutNavigation(targetId: string): boolean {
    const state = this.states.get(targetId);
    return state !== undefined && !state.navigationPending;
  }

  async closeTarget(tabId: string): Promise<BrowserTargetValue[]> {
    const targetId = this.browserTargetIdOf(tabId);
    if (!this.tabControl) {
      throw new InteractionDefiniteDriverError(
        "unsupported",
        "this browser engine does not support closing individual tabs",
      );
    }
    const connection = await this.ensureConnection();
    let settleFailure: unknown;
    await this.requireTargetInfo(connection, targetId);
    this.closingTargetIds.add(targetId);
    try {
      await this.keepingBrowserOpen(connection, targetId, async () => {
        await connection.send("Target.closeTarget", { targetId });
        // The browser closed the tab. Losing the connection before the tab
        // list is read must not report the close as a failure (attached Chrome
        // can end the connection right after the tab closes).
        try {
          await this.settleClosedTarget(connection, targetId);
        } catch (error) {
          settleFailure = error;
        }
      });
    } catch (error) {
      this.closingTargetIds.delete(targetId);
      throw error;
    }
    this.rememberClosedTarget(targetId, true);
    this.closingTargetIds.delete(targetId);
    this.removeState(targetId);
    this.createdTargetIds.delete(targetId);
    if (this.selectedTargetId === targetId) this.selectedTargetId = null;
    this.ownedTabsChanged();
    try {
      if (settleFailure !== undefined) throw settleFailure;
      return await this.listTargets();
    } catch (error) {
      throw closedTargetListFailure(error);
    }
  }

  /** Chrome with a window quits when its last tab closes. The next call would
   * then find the connection ended, and fail if it changes anything. So the
   * last tab is replaced by a blank one before it closes, and tabs close one
   * at a time: two closing together would each count the other as still there.
   * In the person's own Chrome the extension does the same; a browser context
   * shares a process that outlives its tabs. */
  private async keepingBrowserOpen(
    connection: BrowserCdpConnection,
    targetId: string,
    close: () => Promise<void>,
  ): Promise<void> {
    if (this.ownedTabs || this.browserContextId) return await close();
    const turn = this.tabClosing.then(async () => {
      // Another call may have closed this tab while this one waited.
      await this.requireTargetInfo(connection, targetId);
      const infos = await this.targetInfos(connection);
      if (!infos.some((info) => info.type === "page" && info.targetId !== targetId))
        await connection.send("Target.createTarget", { url: "about:blank", background: true });
      await close();
    });
    this.tabClosing = turn.catch(() => undefined);
    await turn;
  }

  /** Close the tabs this session opened in the person's browser that are
   * still blank, so a session never leaves empty tabs behind, however its
   * runtime goes away. Tabs that show a page stay: the person may still want
   * what the agent left there. Never touches a tab the session did not open.
   * Returns whether every such tab is closed. */
  async closeUnusedOwnedTabs(): Promise<boolean> {
    if (!this.ownedTabs || this.createdTargetIds.size === 0) return true;
    const connection = this.connection;
    if (!connection) return false;
    let infos: TargetInfo[];
    try {
      infos = await this.targetInfos(connection);
    } catch {
      return false;
    }
    let settled = true;
    for (const targetId of [...this.createdTargetIds]) {
      const info = infos.find((candidate) => candidate.targetId === targetId);
      if (!info) {
        // Already closed, by the person or by the browser.
        this.createdTargetIds.delete(targetId);
        continue;
      }
      if (!isBlankTabUrl(info.url)) continue;
      if (this.ownedTabs.inUseElsewhere?.(targetId)) {
        settled = false;
        continue;
      }
      try {
        await this.closeTargetAndSettle(connection, targetId);
        this.recordClosedBlankTarget(targetId);
      } catch {
        // Kept, so a later cleanup closes it.
        settled = false;
      }
    }
    this.ownedTabsChanged();
    return settled;
  }

  /** Continue in the tab an earlier runtime of this session was using when
   * it is still open and answers promptly; null when a new tab is needed
   * instead. A tab whose page does not answer (a dialog the page opened while
   * no agent held the browser blocks it, and only the person can answer that
   * one) is left as it is, rather than holding the session's return. */
  private async rebindPreviousTarget(
    connection: BrowserCdpConnection,
  ): Promise<BrowserObservationValue | null> {
    const selected = this.rebindTargetId;
    const candidates = [
      ...new Set([...(selected ? [selected] : []), ...this.rebindCandidates]),
    ].filter((targetId) => !this.closedBlankTargetIds.has(targetId));
    this.rebindTargetId = null;
    this.rebindCandidates = [];
    if (candidates.length === 0) return null;
    // Only tabs still open are worth trying; the selected one first.
    const open = new Set(
      (await this.targetInfos(connection).catch(() => []))
        .filter(isVisibleTarget)
        .map((info) => info.targetId),
    );
    for (const targetId of candidates) {
      if (!open.has(targetId)) continue;
      const rebound = await this.rebindTarget(connection, targetId);
      if (rebound) return rebound;
    }
    return null;
  }

  private async rebindTarget(
    connection: BrowserCdpConnection,
    targetId: string,
  ): Promise<BrowserObservationValue | null> {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<null>((resolve) => {
      deadline = setTimeout(
        () => resolve(null),
        this.ownedTabs?.rebindTimeoutMs ?? REBIND_TIMEOUT_MS,
      );
      deadline.unref?.();
    });
    let abandoned = false;
    const rebind = (async () => {
      const info = (await this.targetInfos(connection)).find(
        (candidate) => candidate.targetId === targetId,
      );
      if (abandoned || !info || !isVisibleTarget(info)) return null;
      this.selectedTargetId = targetId;
      return await this.observe(targetId);
    })().catch(() => null);
    try {
      const observation = await Promise.race([rebind, expired]);
      if (observation) {
        this.windowParking?.arm();
        this.ownedTabsChanged();
        return observation;
      }
    } finally {
      clearTimeout(deadline);
    }
    // A tab that cannot be read now (it closed meanwhile, Chrome will no
    // longer let the extension control it, or its page is not answering) is
    // not worth failing the session for: move on to the session's next tab,
    // or none. A read still waiting on the tab ends by itself.
    abandoned = true;
    if (this.selectedTargetId === targetId) this.selectedTargetId = null;
    if (!this.attaching.has(targetId)) {
      // The tab stays open but unread: detach its session too, so no frame
      // or worker it starts waits for a listener that is gone.
      const sessionId = this.states.get(targetId)?.sessionId;
      this.removeState(targetId);
      if (sessionId)
        void connection
          .send("Target.detachFromTarget", { sessionId }, { timeoutMs: 1_000 })
          .catch(() => undefined);
    }
    return null;
  }

  async close(options?: { hung?: boolean }): Promise<void> {
    if (options?.hung) {
      // A hung browser answers nothing: asking it to close its tabs or shut
      // down would only wait out each deadline, so stop its process.
      try {
        await this.closeDriver({ hung: true });
      } finally {
        await this.ownedTabs?.onClosed?.(false);
      }
      return;
    }
    // In the person's own browser, the empty tabs this session opened go
    // with it, whatever ends the runtime. Best effort: closing never fails
    // because a tab could not be closed.
    const tabsSettled =
      this.ownedTabs && this.started ? await this.closeUnusedOwnedTabs().catch(() => false) : true;
    try {
      await this.closeDriver();
    } finally {
      await this.ownedTabs?.onClosed?.(tabsSettled);
    }
  }

  private async closeDriver(options?: { hung?: boolean }): Promise<void> {
    this.windowParking?.close();
    for (const unsubscribe of this.browserUnsubscribe.splice(0)) unsubscribe();
    for (const targetId of [...this.states.keys()]) this.removeState(targetId);
    this.firstSeenAt.clear();
    this.attachingSessions.clear();
    this.targetPhysicalGenerations.clear();
    this.endedAttachments.clear();
    this.forgetAutoAttachments();
    this.ownedDownloads.clear();
    const connection = this.connection;
    this.connection = null;
    this.connectionPromise = null;
    let closeError: unknown = null;
    let terminationError: unknown = null;
    if (this.started && this.targetLifecycle === "runner" && !options?.hung) {
      // Ask the browser to shut down cleanly over CDP, so it writes its
      // profile state, then wait for the process to exit.
      if (connection) {
        try {
          await connection.send(
            "Browser.close",
            {},
            { timeoutMs: BROWSER_CLOSE_REQUEST_TIMEOUT_MS },
          );
        } catch {
          // Termination below still stops the browser.
        }
      }
      try {
        await this.runner.run(["close"], {
          timeoutMs: GRACEFUL_BROWSER_CLOSE_TIMEOUT_MS,
        });
      } catch (error) {
        closeError = error;
      }
    }
    this.started = false;
    try {
      await this.runner.terminate?.();
    } catch (error) {
      terminationError ??= error;
    } finally {
      connection?.close();
    }
    if (terminationError) {
      if (closeError) {
        throw new AggregateError([closeError, terminationError], "managed browser cleanup failed");
      }
      throw terminationError;
    }
    if (closeError && !this.runner.terminate) throw closeError;
  }

  async detach(): Promise<void> {
    this.windowParking?.close();
    for (const unsubscribe of this.browserUnsubscribe.splice(0)) unsubscribe();
    for (const targetId of [...this.states.keys()]) this.removeState(targetId);
    this.firstSeenAt.clear();
    this.attachingSessions.clear();
    this.targetPhysicalGenerations.clear();
    this.endedAttachments.clear();
    this.forgetAutoAttachments();
    this.ownedDownloads.clear();
    this.connection?.close();
    this.connection = null;
    this.connectionPromise = null;
    this.connectionEndpoint = null;
    this.started = false;
  }

  async runtimeSnapshot(): Promise<BrowserRuntimeSnapshot> {
    if (this.browserContextId) {
      throw new InteractionDefiniteDriverError(
        "unsupported",
        "ephemeral browser contexts cannot capture or restore durable profiles",
      );
    }
    const targets = await this.listTargets();
    const tabs: BrowserRuntimeSnapshot["tabs"] = [];
    for (const target of targets) {
      if (target.kind !== "page" && target.kind !== "popup") continue;
      // A tab showing the browser's error page still belongs to the page it
      // failed to load; save that page so a later restore can retry it.
      const url = target.url.toLowerCase().startsWith("chrome-error:")
        ? ((await this.errorPageDestination(this.browserTargetIdOf(target.id))) ?? target.url)
        : target.url;
      tabs.push({ url, selected: target.selected });
    }
    const separator = this.browserProduct.indexOf("/");
    const rawVersion = separator >= 0 ? this.browserProduct.slice(separator + 1) : "";
    const engineVersion =
      rawVersion.length > 0 && Buffer.byteLength(rawVersion) <= 256 ? rawVersion : null;
    return { engine: this.engine, engineVersion, tabs };
  }

  /** Supervisor-only read after both action controllers have quiesced. Never
   * exposed through the public browser observation/tool surface. */
  async captureSessionCookies(): Promise<HeadlessSessionCookies | null> {
    if (!this.preserveHeadlessSessionCookies) return null;
    if (!this.started || !this.connection)
      throw new Error("Headless cookie capture requires its active physical browser");
    return await captureHeadlessSessionCookies(this.connection, {
      browserSessionId: this.browserSessionId,
      controllerGeneration: this.controllerGeneration,
    });
  }
}

/** How long a runtime continuing a session in the person's own browser waits
 * for the tab the session was using before it opens a new one instead. A
 * live page answers in well under a second. */
const REBIND_TIMEOUT_MS = 5_000;

function isNavigationTimeout(error: unknown): boolean {
  return (
    !(error instanceof NavigationNotAnsweredError) &&
    (error instanceof CdpCommandTimeoutError ||
      (error instanceof InteractionDefiniteDriverError && error.code === "timeout"))
  );
}
