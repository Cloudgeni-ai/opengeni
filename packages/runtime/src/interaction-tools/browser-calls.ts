import {
  BrowserTargetResolutionError,
  NO_OWN_TAB_IN_PERSONS_BROWSER,
  type ResolvedBrowserSession,
  type ResolvedBrowserTarget,
} from "../browser-current-tab";
import {
  markResumeShown,
  restoredTabs,
  resumePausedBrowser,
  resumedBrowserError,
  unseenResume,
} from "./browser-resume";
import type { InteractionToolContext } from "./context";
import {
  isBrowserNotRunningError,
  isGoneBrowserError,
  isGoneBrowserTabError,
  isMissingBrowserTabError,
} from "./gone-targets";
import { explainMissingSession } from "./missing-sessions";

/** Run one call on the requested or current tab and remember it on success.
 * When the browser had stopped, it resumes. A read on the current tab then
 * runs again on the resumed browser's selected tab ("replay"); other calls
 * report the restored tabs instead ("report"), since they name a tab that no
 * longer exists or would act on a page the agent has not seen. A "report"
 * call never runs on a browser resumed after it started, or whose resume no
 * result had shown before it started. */
export async function onTab<T>(
  tools: InteractionToolContext,
  value: { browserSessionId?: string | undefined; targetId?: string | undefined },
  context: { operationId: string },
  afterResume: "replay" | "report",
  run: (tab: ResolvedBrowserTarget) => Promise<T>,
): Promise<T> {
  const startedAt = tools.browserEventCount;
  let tab: ResolvedBrowserTarget | undefined;
  try {
    // Finding the current tab lists the browser's tabs, which also fails
    // while it is stopped.
    tab = await tools.currentTab.target(value);
    if (afterResume === "report") {
      // A resume still in flight, or one no result had shown before this
      // call started, means the page it would act on reloaded unseen. A
      // failed resume fails this call too.
      await tools.resumesInFlight.get(tab.browserSessionId);
      const unseen = unseenResume(tools, tab.browserSessionId, startedAt);
      if (unseen) {
        throw await resumedBrowserError(
          tools,
          await restoredTabs(tools, tab.browserSessionId, unseen),
        );
      }
    }
    const output = await run(tab);
    tools.currentTab.use(tab.browserSessionId, tab.targetId);
    markResumeShown(tools, tab.browserSessionId);
    return output;
  } catch (error) {
    if (tab && isGoneBrowserTabError(error))
      tools.currentTab.forgetTarget(tab.browserSessionId, tab.targetId);
    else if (tab && isGoneBrowserError(error)) tools.currentTab.failed(tab);
    // The tab the agent was working in is gone. In the person's own
    // browser, with no other tab of its own left, say so plainly rather
    // than that an ID the agent never named does not exist.
    if (tab?.implicitTarget && isMissingBrowserTabError(error)) {
      const next = await tools.currentTab
        .target({ browserSessionId: tab.browserSessionId })
        .catch((resolution: unknown) => resolution);
      if (
        next instanceof BrowserTargetResolutionError &&
        next.message === NO_OWN_TAB_IN_PERSONS_BROWSER
      )
        throw next;
    }
    if (!isBrowserNotRunningError(error) || tools.resumeFailures.has(error as Error)) {
      throw await explainMissingSession(tools, error, "BrowserSession", value.browserSessionId);
    }
    const browser = tab ?? (await tools.currentTab.session(value.browserSessionId));
    const resumed = await resumePausedBrowser(
      tools,
      browser.browserSessionId,
      context.operationId,
      startedAt,
    );
    if (!resumed) throw error;
    const selectedTab = resumed.targets.find((target) => target.selected);
    if (afterResume === "report" || value.targetId !== undefined || !selectedTab) {
      throw await resumedBrowserError(tools, resumed);
    }
    const replayed = { ...browser, targetId: selectedTab.id, implicitTarget: true };
    const output = await run(replayed);
    tools.currentTab.use(replayed.browserSessionId, replayed.targetId);
    markResumeShown(tools, replayed.browserSessionId);
    return output;
  }
}

/** Run one tab operation on the requested or current browser and remember
 * it on success, resuming a browser that had stopped as onTab does. Listing
 * a tab, or opening one the browser refused to open, then runs again; select
 * and close name a tab from before the resume, whose ID no longer exists. */
export async function onBrowser<T>(
  tools: InteractionToolContext,
  value: {
    browserSessionId?: string | undefined;
    operation: string;
    targetId?: string | undefined;
  },
  context: { operationId: string },
  run: (browser: ResolvedBrowserSession, progress: { changed: boolean }) => Promise<T>,
): Promise<T> {
  const startedAt = tools.browserEventCount;
  const browser = await tools.currentTab.session(value.browserSessionId);
  // Set once the operation has changed the browser, so it never runs twice.
  const progress = { changed: false };
  try {
    const output = await run(browser, progress);
    tools.currentTab.use(browser.browserSessionId);
    markResumeShown(tools, browser.browserSessionId);
    return output;
  } catch (error) {
    // A tab that is gone leaves its browser usable: forget only that tab.
    if (value.targetId !== undefined && isGoneBrowserTabError(error)) {
      tools.currentTab.forgetTarget(browser.browserSessionId, value.targetId);
    } else if (isGoneBrowserError(error)) tools.currentTab.failed(browser);
    if (!isBrowserNotRunningError(error)) {
      throw await explainMissingSession(tools, error, "BrowserSession", value.browserSessionId);
    }
    const resumed = await resumePausedBrowser(
      tools,
      browser.browserSessionId,
      context.operationId,
      startedAt,
    );
    if (!resumed) throw error;
    if (progress.changed) throw await resumedBrowserError(tools, resumed, value.operation);
    if (value.operation !== "list" && value.operation !== "open") {
      throw await resumedBrowserError(tools, resumed);
    }
    const output = await run(browser, progress);
    tools.currentTab.use(browser.browserSessionId);
    markResumeShown(tools, browser.browserSessionId);
    return output;
  }
}
