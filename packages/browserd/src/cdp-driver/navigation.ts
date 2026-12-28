import type { InteractionDestinationFailureReason } from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import { InteractionDefiniteDriverError } from "@opengeni/interaction";
import { CdpCommandTimeoutError } from "../cdp";
import { requestLoad } from "../network-idle";
import { actionBudgetSpent } from "./action-budget";
import {
  NavigationNotAnsweredError,
  TARGET_CLOSE_SETTLE_TIMEOUT_MS,
  delay,
  missingExecutionContext,
} from "./limits";
import { DialogOpenedSignal } from "./page-errors";
import { BrowserPageReader } from "./page-reader";
import {
  ACTION_NAVIGATION_SETTLE_LIMIT_MS,
  ACTION_REQUEST_POLL_MS,
  ACTION_REQUEST_SETTLE_LIMIT_MS,
  ACTION_RESPONSE_APPLY_MS,
  ANIMATION_SETTLE_LIMIT_MS,
  LATE_REQUEST_FRAME_EXPRESSION,
  PAGE_STARTUP_SETTLED_EXPRESSION,
  SETTLE_FINITE_ANIMATIONS_EXPRESSION,
} from "./settling";
import { sameOriginAndPath } from "./tabs";
import type { ActionSettleBaseline, BrowserTabNavigationOptions, TargetState } from "./types";
import { DEFAULT_ACTION_TIMEOUT_MS } from "./upload-scripts";

/** The least time a navigation's commit may take after Chromium answered it,
 * even when the server used up most of NAVIGATION_COMMIT_TIMEOUT_MS. */
const NAVIGATION_COMMIT_GRACE_MS = 2_000;

const NAVIGATION_COMMIT_POLL_MS = 25;

/** How often a navigation whose tab lost its debugging attaches it again. */
const NAVIGATION_REATTACH_LIMIT = 3;

const BROWSER_ERROR_PAGE_PREFIX = "chrome-error:";

/** The document the browser said a navigation loads, null until it answered. */
type NavigationAnswer = { loaderId: string | null };

/** Back passes over at most this many history entries whose page navigates
 * on by itself as soon as it opens (a redirect step of a sign-in flow, say). */
const HISTORY_REDIRECT_SKIPS = 3;

/** How many pages, one sending the tab on to the next by itself, a Back step
 * follows to see where it ends. */
const HISTORY_REDIRECT_HOPS = 4;

/** The most a Back step waits for its page's own start-up code to run. It
 * normally ends in a few milliseconds; this only bounds a page whose
 * scripts keep its event loop busy. */
const HISTORY_STARTUP_LIMIT_MS = 1_000;

/** Chromium's load error for an HTTP error status whose response had no body. */
const HTTP_ERROR_STATUS_LOAD_ERROR = "net::ERR_HTTP_RESPONSE_CODE_FAILURE";

/** Chromium's load error for a load it cancelled because the machine's
 * network changed while it was connecting. */
const NETWORK_CHANGED_LOAD_ERROR = "net::ERR_NETWORK_CHANGED";

/** Navigating, history, waiting for a page to be ready and settling after an action. @internal */
export class BrowserNavigation extends BrowserPageReader {
  /** Load `url` in the tab. Chrome can end an extension's debugging of a tab
   * as its new page commits: it does so for every PDF, whose viewer is a page
   * of Chrome's own extension. `state` is then no longer the tab's attachment
   * and `this.states` holds the new one. */
  protected async navigate(
    state: TargetState,
    url: string,
    options: BrowserTabNavigationOptions = {},
  ): Promise<string | null> {
    const loaderBefore = state.frame.loaderId;
    const answer: NavigationAnswer = { loaderId: null };
    try {
      return await this.navigateAttached(state, url, options, answer);
    } catch (error) {
      const arrived = (frame: TargetState["frame"]) =>
        !frame.url.startsWith(BROWSER_ERROR_PAGE_PREFIX) &&
        (answer.loaderId === null
          ? frame.loaderId !== loaderBefore && sameDocumentUrl(frame.url, url)
          : frame.loaderId === answer.loaderId);
      if (!(await this.arrivedOnNewAttachment(state, arrived, error))) throw error;
      return null;
    }
  }

  /**
   * Whether a navigation failed only because the tab's debugging ended under
   * it, while the tab went on to its new page. Attaches the tab again and
   * waits for that page. `arrived` tells the page this navigation loaded from
   * any other, since the tab may have moved by itself: the document the
   * browser answered with, or the requested URL when that answer was lost.
   * False otherwise, and when the tab cannot be attached or shows the
   * browser's error page: the navigation's own failure stands.
   */
  private async arrivedOnNewAttachment(
    state: TargetState,
    arrived: (frame: TargetState["frame"]) => boolean,
    error: unknown,
  ): Promise<boolean> {
    let ended = state;
    let cause = error;
    for (let attempt = 0; attempt < NAVIGATION_REATTACH_LIMIT; attempt += 1) {
      if (!(await this.attachmentEndedUnder(ended, cause))) return false;
      let current: TargetState;
      try {
        const connection = await this.ensureConnection();
        current = await this.ensureTargetState(
          await this.requireTargetInfo(connection, state.targetId),
        );
      } catch {
        return false;
      }
      try {
        await this.refreshFrame(current);
        if (!arrived(current.frame)) return false;
        await this.waitForDocumentReady(current, DEFAULT_ACTION_TIMEOUT_MS);
        await this.refreshFrame(current);
        return true;
      } catch (failure) {
        ended = current;
        cause = failure;
      }
    }
    return false;
  }

  private async navigateAttached(
    state: TargetState,
    url: string,
    options: BrowserTabNavigationOptions,
    answer: NavigationAnswer,
  ): Promise<string | null> {
    let errorText = await this.loadDestination(state, url, options, answer);
    // The browser cancels a load that is still connecting whenever an
    // address appears or disappears on any of the machine's interfaces (on
    // Linux even a container's bridge or veth), and its own error page then
    // reloads it. The website never answered, so load it once more, as the
    // browser would. A load kept on the browser's timed-out page never
    // connected (its request failed before it left), so it is not retried.
    if (errorText === NETWORK_CHANGED_LOAD_ERROR)
      errorText = await this.loadDestination(state, url, options, answer);
    // A failed load is reported whichever page the tab shows.
    if (errorText !== null && options.keepTabOnLoadError !== true) {
      const failure = new InteractionDefiniteDriverError(
        "resource_unavailable",
        `browser could not navigate to the requested URL (${errorText})`,
        true,
      );
      failure.failureReason = destinationLoadFailureReason(errorText);
      throw failure;
    }
    await this.waitForDocumentReady(state, DEFAULT_ACTION_TIMEOUT_MS);
    await this.refreshFrame(state);
    // The caller asked to keep the tab on the browser's error page.
    return errorText;
  }

  /** Load `url` in the tab once, until its document (or the browser's error
   * page) committed. Returns Chromium's load error, if any. */
  private async loadDestination(
    state: TargetState,
    url: string,
    options: BrowserTabNavigationOptions,
    answer: NavigationAnswer,
  ): Promise<string | null> {
    answer.loaderId = null;
    this.connection?.assertNavigable?.(url);
    const startedAt = Date.now();
    const loaderBefore = state.frame.loaderId;
    let result: { errorText?: unknown; loaderId?: unknown; isDownload?: unknown };
    try {
      result = await this.sendActionTarget<{
        errorText?: unknown;
        loaderId?: unknown;
        isDownload?: unknown;
      }>(state, "Page.navigate", { url }, { timeoutMs: this.navigationCommitTimeoutMs });
    } catch (error) {
      if (!(error instanceof CdpCommandTimeoutError)) throw error;
      // The server never answered. Stop the pending navigation so the tab
      // keeps its current document instead of committing at some later time.
      await this.sendActionTarget(
        state,
        "Page.stopLoading",
        {},
        { potentialEffect: false, timeoutMs: TARGET_CLOSE_SETTLE_TIMEOUT_MS },
      ).catch(() => undefined);
      if (options.keepTabOnTimeout !== true || options.keepTabOnLoadError !== true) {
        const failure = new NavigationNotAnsweredError(this.navigationCommitTimeoutMs);
        failure.cause = error;
        throw failure;
      }
      // A saved tab being reopened is kept, so one site that stopped
      // answering never fails the restore of every other tab.
      result = await this.navigateTimedOut(state, url);
    }
    const loaderId =
      typeof result.loaderId === "string" && result.loaderId ? result.loaderId : null;
    answer.loaderId = loaderId;
    let errorText =
      typeof result.errorText === "string" && result.errorText ? result.errorText : null;
    // A javascript: URL runs in the current document instead of loading one,
    // so Chromium answers it as an aborted load. It ran: the tab keeps its
    // page (or shows the document the script returned), and that is success.
    if (errorText === "net::ERR_ABORTED" && /^\s*javascript:/iu.test(url)) errorText = null;
    // A response the browser saves as a file ends the navigation there: the
    // tab keeps its page and the file appears among the session's downloads,
    // as after a click on a download link. Chromium reports the save as an
    // aborted load, but nothing failed.
    if (result.isDownload === true) errorText = null;
    if (errorText !== null && !isPageLoadError(errorText)) {
      throw new InteractionDefiniteDriverError(
        "resource_unavailable",
        "browser could not navigate to the requested URL",
        true,
      );
    }
    // Chromium answers once the response is ready to commit, while the tab
    // still shows the previous document. Until the new document commits, a
    // readiness check or a locator would read the page being left. A failed
    // load commits the browser's error page under the same loader, except an
    // aborted one (a download, an empty response), which commits nothing. A
    // response the browser turned into a download never commits either: the
    // tab keeps its page, and the navigation is over once Chromium says so.
    if (
      loaderId !== null &&
      this.engine !== "lightpanda" &&
      errorText !== "net::ERR_ABORTED" &&
      result.isDownload !== true
    ) {
      const committed = () => state.committedLoaders.includes(loaderId);
      const outcome = await this.waitForCommit(
        state,
        committed,
        () => state.abandonedLoaders.includes(loaderId),
        errorText === null
          ? Math.max(
              startedAt + this.navigationCommitTimeoutMs,
              Date.now() + NAVIGATION_COMMIT_GRACE_MS,
            )
          : Date.now() + NAVIGATION_COMMIT_GRACE_MS,
      );
      if (outcome === "committed") {
        // The server answered with an HTTP error status and an empty body, so
        // the browser shows its own page naming that status. That is the
        // site's answer, as a status page with a body would be, not a failure.
        if (errorText === HTTP_ERROR_STATUS_LOAD_ERROR) errorText = null;
      } else if (errorText === null) {
        await this.failUncommittedNavigation(state, loaderBefore, outcome, committed);
      }
    }
    return errorText;
  }

  /**
   * Load `url` again with its page request failed as timed out before it
   * leaves the browser, so the tab shows the browser's own error page for a
   * server that did not answer, with the URL, as the browser shows once it
   * gives up. The server is not asked again. Answers as Page.navigate does.
   */
  private async navigateTimedOut(
    state: TargetState,
    url: string,
  ): Promise<{ errorText?: unknown; loaderId?: unknown; isDownload?: unknown }> {
    const connection = await this.ensureConnection();
    const sessionId = state.sessionId;
    const options = { sessionId, timeoutMs: TIMED_OUT_PAGE_TIMEOUT_MS };
    const stop = connection.on(
      "Fetch.requestPaused",
      (event) => {
        const requestId = event.params.requestId;
        if (typeof requestId !== "string") return;
        // Only this tab's page; anything else carries on unchanged.
        const page =
          event.params.resourceType === "Document" && event.params.frameId === state.frame.id;
        void connection
          .send(
            page ? "Fetch.failRequest" : "Fetch.continueRequest",
            page ? { requestId, errorReason: "TimedOut" } : { requestId },
            options,
          )
          .catch(() => undefined);
      },
      sessionId,
    );
    try {
      await connection.send(
        "Fetch.enable",
        { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }] },
        options,
      );
      return await this.sendActionTarget<{
        errorText?: unknown;
        loaderId?: unknown;
        isDownload?: unknown;
      }>(state, "Page.navigate", { url }, { timeoutMs: TIMED_OUT_PAGE_TIMEOUT_MS });
    } finally {
      stop();
      await connection.send("Fetch.disable", {}, options).catch(() => undefined);
    }
  }

  /**
   * Wait until `committed` holds for the main frame, reading the frame tree as
   * the authority so a commit event still in flight cannot be missed. Ends
   * early when `abandoned` reports that the browser gave the navigation up.
   */
  private async waitForCommit(
    state: TargetState,
    committed: () => boolean,
    abandoned: () => boolean,
    deadline: number,
  ): Promise<"committed" | "abandoned" | "timeout"> {
    for (;;) {
      if (committed()) return "committed";
      await this.refreshFrame(state);
      if (committed()) return "committed";
      if (state.dialog) {
        // A beforeunload prompt holds the navigation until it is answered.
        throw new DialogOpenedSignal("browser navigation opened a JavaScript dialog");
      }
      if (abandoned()) return "abandoned";
      if (Date.now() >= deadline) return "timeout";
      await delay(NAVIGATION_COMMIT_POLL_MS);
    }
  }

  /**
   * Fail a navigation whose page did not commit. One still pending is stopped
   * first, so it cannot replace the page later; the failure observation then
   * shows the page the tab kept.
   */
  private async failUncommittedNavigation(
    state: TargetState,
    loaderBefore: string,
    outcome: "abandoned" | "timeout",
    committed: () => boolean,
  ): Promise<void> {
    if (outcome === "timeout") {
      await this.sendActionTarget(
        state,
        "Page.stopLoading",
        {},
        { potentialEffect: false, timeoutMs: TARGET_CLOSE_SETTLE_TIMEOUT_MS },
      ).catch(() => undefined);
    }
    await this.refreshFrame(state);
    if (committed()) return;
    const kept =
      state.frame.loaderId === loaderBefore ? "; the tab still shows its previous page" : "";
    throw outcome === "timeout"
      ? new InteractionDefiniteDriverError(
          "timeout",
          `browser navigation did not commit a new page in time and was stopped${kept}`,
          true,
        )
      : new InteractionDefiniteDriverError(
          "resource_unavailable",
          `browser navigation was cancelled before its page committed${kept}`,
          true,
        );
  }

  protected async navigateHistory(
    state: TargetState,
    direction: "back" | "forward",
  ): Promise<void> {
    if (this.engine === "lightpanda") {
      // Pinned Lightpanda mixes subframe loads into its session-wide history
      // and traverses every entry in the main frame. The CDP entries omit
      // frame identity, so filtering URLs cannot recover safe target history.
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        "Lightpanda does not support safe Back/Forward history; navigate to an explicit URL",
      );
    }
    const startedAt = Date.now();
    const deadline = startedAt + DEFAULT_ACTION_TIMEOUT_MS;
    const effectsBefore = state.actionEffectCount;
    const history = await this.navigationHistory(state);
    const start = history.entries[history.index];
    let index = history.index + (direction === "back" ? -1 : 1);
    // A page can add entries for the URL it already shows without the
    // person's input, as some sign-in pages do as they open. Going back to
    // one changes nothing visible, so Back passes over them, as Chromium's
    // own Back button does. Entries made after input (a dialog that closes
    // on Back) stay single steps.
    if (
      direction === "back" &&
      start &&
      history.entries[index]?.url === start.url &&
      !(await this.documentActivated(state))
    ) {
      while (history.entries[index]?.url === start.url) index -= 1;
    }
    if (!Number.isFinite(history.entries[index]?.id)) {
      throw new InteractionDefiniteDriverError(
        "invalid_action",
        `browser target has no ${direction} history entry`,
      );
    }
    for (let skipped = 0; ; skipped += 1) {
      const entry = history.entries[index]!;
      const documentsBefore = state.documentCommits;
      await this.stepToHistoryEntry(state, entry.id, skipped === 0 ? startedAt : Date.now());
      if (direction === "forward") return;
      if (!(await this.returnedToStart(state, documentsBefore, index, entry, start))) return;
      // The page sent the tab back to where Back started by itself as soon
      // as it opened: it is a redirect step, so going back to it changes
      // nothing. Go to the entry before it instead. A redirect only adds or
      // replaces entries from this one on, so the earlier ones are unchanged.
      // A page that sends the tab anywhere else is where Back goes, as in a
      // person's browser.
      const earlier = history.entries[index - 1];
      if (!earlier || skipped + 1 >= HISTORY_REDIRECT_SKIPS || Date.now() >= deadline) {
        // The outcome is known: the tab went on to a page by itself, and the
        // failure's observation shows which. Nothing is left to replay.
        state.actionEffectCount = effectsBefore;
        throw new InteractionDefiniteDriverError(
          "invalid_action",
          `going back opened ${entry.url}, which went on to ${state.frame.url} by itself; ${
            earlier
              ? `navigate to the page before it, ${earlier.url}, instead`
              : "there is no earlier page in this tab's history, so navigate to a URL instead"
          }`,
        );
      }
      index -= 1;
    }
  }

  /** The tab's history entries and the index of the one it shows. */
  private async navigationHistory(
    state: TargetState,
  ): Promise<{ index: number; entries: { id: number; url: string }[] }> {
    const history = await this.sendActionTarget<{
      currentIndex?: unknown;
      entries?: unknown;
    }>(state, "Page.getNavigationHistory", {});
    const entries = (Array.isArray(history.entries) ? history.entries : []).map((entry) =>
      isRecord(entry) && typeof entry.id === "number"
        ? { id: entry.id, url: typeof entry.url === "string" ? entry.url : "" }
        : { id: Number.NaN, url: "" },
    );
    const index = typeof history.currentIndex === "number" ? history.currentIndex : -1;
    return { index, entries };
  }

  /** Whether the page has had the person's (or the agent's) input since it
   * loaded. Unknown counts as yes, so Back then takes a single step. */
  private async documentActivated(state: TargetState): Promise<boolean> {
    try {
      return (
        (await this.evaluate(state, "navigator.userActivation?.hasBeenActive ?? true")) !== false
      );
    } catch {
      return true;
    }
  }

  private async stepToHistoryEntry(
    state: TargetState,
    entryId: number,
    startedAt: number,
  ): Promise<void> {
    const commitsBefore = state.mainFrameCommits;
    const loaderBefore = state.frame.loaderId;
    await this.sendActionTarget(state, "Page.navigateToHistoryEntry", { entryId });
    // The entry commits after Chromium answered: a new document, a page the
    // back/forward cache restores, or a same-document entry (pushState).
    const committed = () => state.mainFrameCommits !== commitsBefore;
    const outcome = await this.waitForCommit(
      state,
      committed,
      () => false,
      Math.max(startedAt + this.navigationCommitTimeoutMs, Date.now() + NAVIGATION_COMMIT_GRACE_MS),
    );
    if (outcome !== "committed")
      await this.failUncommittedNavigation(state, loaderBefore, outcome, committed);
    await this.waitForDocumentReady(state, DEFAULT_ACTION_TIMEOUT_MS);
    await this.refreshFrame(state);
  }

  /**
   * Whether the page a Back step opened sent the tab on by itself, right away,
   * to the page Back started from: the same origin and path (a sign-in page
   * often gains new query parameters), in a document committed after the
   * step's own, for a different entry or URL. A page that reloads itself as it
   * is shown again stays where it is.
   *
   * A same-document step (pushState) loads nothing, so nothing is watched.
   * Otherwise the page's start-up code is let run: what its scripts do as
   * they load, on DOMContentLoaded and, when the page has already loaded, on
   * load and pageshow (a page restored from the back/forward cache runs those
   * again), each followed by their zero-delay timers. A page still loading
   * images or other subresources is not waited for.
   */
  private async returnedToStart(
    state: TargetState,
    documentsBefore: number,
    index: number,
    entry: { id: number; url: string },
    start: { url: string } | undefined,
  ): Promise<boolean> {
    if (!start || state.documentCommits === documentsBefore) return false;
    for (let hop = 0; hop < HISTORY_REDIRECT_HOPS && !state.dialog; hop += 1) {
      const documents = state.documentCommits;
      if (!state.navigationPending) {
        try {
          await this.sendTarget(
            state,
            "Runtime.evaluate",
            { expression: PAGE_STARTUP_SETTLED_EXPRESSION, awaitPromise: true },
            { timeoutMs: HISTORY_STARTUP_LIMIT_MS },
          );
        } catch {
          // A page that sends the tab on takes its context with it, and a
          // busy one runs out the limit; the checks below see where it is.
        }
      }
      if (state.dialog) return false;
      if (state.navigationPending) await this.settleActionNavigation(state);
      await this.refreshFrame(state);
      if (state.documentCommits === documents) break;
    }
    if (state.dialog || state.documentCommits - documentsBefore < 2) return false;
    if (!sameOriginAndPath(state.frame.url, start.url)) return false;
    const now = await this.navigationHistory(state);
    return now.index !== index || now.entries[now.index]?.url !== entry.url;
  }

  private async waitForDocumentReady(state: TargetState, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (await this.documentReady(state)) return;
      } catch (error) {
        // A document that has just committed may not have its JavaScript
        // context yet; read it again shortly.
        if (!missingExecutionContext(error)) throw error;
      }
      await delay(25);
    }
    throw new InteractionDefiniteDriverError("timeout", "browser navigation timed out", true);
  }

  protected async documentReady(state: TargetState): Promise<boolean> {
    const value = await this.evaluate(state, "document.readyState");
    return value === "interactive" || value === "complete";
  }

  /**
   * A click often starts a request whose response then updates the page, as
   * when a form posts and shows "Submitted". Observing immediately shows the
   * page before that update, so the agent waits for, or guesses at, a result
   * that is already on its way. Briefly wait for the requests the action
   * itself started (not ones already open, such as long polls) to finish,
   * then give the page a moment to apply the response. Actions that caused
   * no network activity pay nothing, and the wait is bounded.
   */
  protected async settleActionRequests(
    state: TargetState,
    before: ActionSettleBaseline,
  ): Promise<void> {
    if (state.dialog) return;
    try {
      // The renderer reports a request or navigation it starts before it
      // answers a later command on the same session, so one cheap round trip
      // makes sure the ones this action started have been sent, and a flush
      // that they have been seen where events arrive separately from replies.
      await this.sendTarget(state, "Runtime.getIsolateId", {});
      await (await this.ensureConnection()).flushEvents?.();
    } catch {
      // Settling only improves the snapshot; it never decides the outcome.
    }
    if (state.navigationSequence !== before.navigation) await this.settleActionNavigation(state);
    if (state.dialog || state.networkActivitySequence === before.activity) return;
    const deadline = Date.now() + ACTION_REQUEST_SETTLE_LIMIT_MS;
    const pending = () =>
      state.networkTrackingOverflow ||
      [...state.inflightRequests].some(
        (requestId) =>
          !before.open.has(requestId) &&
          requestLoad(state.requests.get(requestId), Date.now()) === "loading",
      );
    while (pending() && Date.now() < deadline && !state.dialog && this.keepsSettling(state)) {
      await delay(ACTION_REQUEST_POLL_MS);
    }
    if (!state.dialog && this.keepsSettling(state)) await delay(ACTION_RESPONSE_APPLY_MS);
  }

  /** Whether settling may go on: `state` is still this tab's attachment and
   * the action has time left. A tab that closed (a popup its page closed, say)
   * or lost its attachment has nothing left to settle, and an action out of
   * time must answer now, so the settle waits end at once instead of at their
   * bound. */
  private keepsSettling(state: TargetState): boolean {
    return this.attached(state) && !actionBudgetSpent();
  }

  /**
   * An action started a main-frame navigation (a submitted form, a followed
   * link). Wait, within a bound, for the new document to commit and parse, so
   * the result shows the page the action led to instead of the one it left.
   * A navigation that ends without a new document (a 204 answer, a download)
   * stops the wait as soon as the frame stops loading.
   */
  private async settleActionNavigation(state: TargetState): Promise<void> {
    const deadline = Date.now() + ACTION_NAVIGATION_SETTLE_LIMIT_MS;
    const loaderId = state.frame.loaderId;
    while (
      state.navigationPending &&
      Date.now() < deadline &&
      !state.dialog &&
      this.keepsSettling(state)
    ) {
      if (state.frame.loaderId !== loaderId) break;
      await delay(ACTION_REQUEST_POLL_MS);
    }
    if (state.dialog || state.frame.loaderId === loaderId) return;
    while (Date.now() < deadline && !state.dialog && this.keepsSettling(state)) {
      try {
        if (await this.documentReady(state)) return;
      } catch {
        // The new document's context may not exist yet; try again shortly.
      }
      await delay(ACTION_REQUEST_POLL_MS);
    }
  }

  /** After an action's input: when it started a navigation that has not
   * committed yet, wait for it to commit or to be stopped as unanswered, and
   * end the action with a definite reason in the second case. */
  protected async awaitActionNavigation(state: TargetState): Promise<void> {
    const watch = state.actionNavigation;
    // A same-document step commits without ending the load, and a dialog
    // stops the wait: neither leaves an unanswered navigation behind.
    if (watch) {
      while (
        state.actionNavigation === watch &&
        state.navigationPending &&
        state.navigationSequence === watch.sequence &&
        state.mainFrameCommits === watch.commits &&
        !state.dialog &&
        this.attached(state)
      ) {
        await Promise.race([watch.ended, delay(ACTION_REQUEST_POLL_MS)]);
      }
    }
    const url = state.unansweredActionNavigation;
    if (url === null || url === undefined) return;
    state.unansweredActionNavigation = null;
    throw new ActionNavigationNotAnsweredError(url, this.navigationCommitTimeoutMs);
  }

  /**
   * Menus, listboxes and dialogs usually animate out before they leave the
   * DOM. A snapshot taken mid-animation reports UI the action already
   * dismissed, so briefly wait for finite running animations to finish.
   * Infinite ones (spinners) are ignored and the wait is bounded. This is a
   * read in an isolated world: page scripts cannot stall or observe it, and
   * any failure simply observes the page as it is.
   */
  protected async settleFiniteAnimations(state: TargetState): Promise<void> {
    if (this.engine !== "chromium" || state.dialog) return;
    await this.evaluateForSettle(
      state,
      SETTLE_FINITE_ANIMATIONS_EXPRESSION,
      ANIMATION_SETTLE_LIMIT_MS + 1_000,
    );
  }

  /**
   * Many handlers await something before their request: reading the chosen
   * file, hashing a password, a validation promise. When the action's first
   * settle ran, that request had not started, so the result would show the
   * page before the response the agent is waiting for. Give such a handler
   * one frame to start its request, and settle every request started since
   * `later` (taken before animations settled) like the others. A page that
   * starts nothing pays only that frame.
   */
  protected async settleLateActionRequests(
    state: TargetState,
    later: ActionSettleBaseline,
  ): Promise<void> {
    if (this.engine !== "chromium" || state.dialog) return;
    await this.evaluateForSettle(state, LATE_REQUEST_FRAME_EXPRESSION, 1_000);
    await this.settleActionRequests(state, later);
    if (
      state.networkActivitySequence !== later.activity ||
      state.navigationSequence !== later.navigation
    ) {
      await this.settleFiniteAnimations(state);
    }
  }
}

const TIMED_OUT_PAGE_TIMEOUT_MS = 5_000;

/** A page an action opened in its tab never answered, and the browser stopped
 * loading it: the tab keeps the page the action ran on. */
class ActionNavigationNotAnsweredError extends InteractionDefiniteDriverError {
  constructor(url: string, timeoutMs: number) {
    let origin = "";
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:")
        origin = ` (${parsed.origin})`;
    } catch {
      // No address to name.
    }
    super(
      "timeout",
      `the page it opened${origin} did not load: its website did not answer within ${Math.round(
        timeoutMs / 1_000,
      )} seconds, so the browser stopped loading it and the tab still shows the previous page`,
      false,
    );
    this.name = "ActionNavigationNotAnsweredError";
    this.failureReason = "destination_not_answered";
  }
}

/** Chromium reports a page that could not load (DNS, connection, TLS, ...)
 * as a `net::ERR_*` navigation error after committing its error page. Other
 * navigation errors, such as an invalid URL, leave no page for the URL. */
function isPageLoadError(errorText: string): boolean {
  return /^net::ERR_[A-Z0-9_]+$/u.test(errorText);
}

const DESTINATION_CONNECTION_LOAD_ERRORS = new Set([
  "net::ERR_CONNECTION_REFUSED",
  "net::ERR_CONNECTION_RESET",
  "net::ERR_CONNECTION_CLOSED",
  "net::ERR_CONNECTION_ABORTED",
  "net::ERR_CONNECTION_FAILED",
  "net::ERR_CONNECTION_TIMED_OUT",
  "net::ERR_ADDRESS_UNREACHABLE",
  "net::ERR_TIMED_OUT",
]);

const DESTINATION_RESPONSE_LOAD_ERRORS = new Set([
  "net::ERR_EMPTY_RESPONSE",
  "net::ERR_INVALID_RESPONSE",
  "net::ERR_INVALID_HTTP_RESPONSE",
  "net::ERR_TOO_MANY_REDIRECTS",
  "net::ERR_INVALID_REDIRECT",
  "net::ERR_RESPONSE_HEADERS_TOO_BIG",
  "net::ERR_RESPONSE_HEADERS_TRUNCATED",
  "net::ERR_RESPONSE_HEADERS_MULTIPLE_CONTENT_LENGTH",
  "net::ERR_RESPONSE_HEADERS_MULTIPLE_CONTENT_DISPOSITION",
  "net::ERR_RESPONSE_HEADERS_MULTIPLE_LOCATION",
  "net::ERR_CONTENT_DECODING_FAILED",
  "net::ERR_CONTENT_LENGTH_MISMATCH",
  "net::ERR_INCOMPLETE_CHUNKED_ENCODING",
  "net::ERR_INVALID_CHUNKED_ENCODING",
  "net::ERR_HTTP2_PROTOCOL_ERROR",
]);

/**
 * The operator-only reason for a page load error that is the website's own:
 * its name does not exist, it refused or dropped the connection, its TLS
 * failed, or it sent a response the browser cannot use. Errors that can be the
 * browser's or its network's (a proxy or tunnel, no network, a network
 * change, a blocked or aborted load, a failing resolver) have none, so they
 * keep counting as the browser's failures.
 */
export function destinationLoadFailureReason(
  errorText: string,
): InteractionDestinationFailureReason | undefined {
  if (errorText === "net::ERR_NAME_NOT_RESOLVED") return "destination_name_not_resolved";
  if (DESTINATION_CONNECTION_LOAD_ERRORS.has(errorText)) return "destination_connection_failed";
  if (/^net::ERR_(?:CERT_|CERTIFICATE_|SSL_|BAD_SSL_)[A-Z0-9_]+$/u.test(errorText))
    return "destination_tls_failed";
  if (DESTINATION_RESPONSE_LOAD_ERRORS.has(errorText)) return "destination_response_invalid";
  return undefined;
}

/** Whether a frame, whose URL Chromium gives without its fragment, shows the
 * document at `requested`. */
function sameDocumentUrl(frameUrl: string, requested: string): boolean {
  try {
    const url = new URL(requested);
    url.hash = "";
    return new URL(frameUrl).href === url.href;
  } catch {
    return false;
  }
}
