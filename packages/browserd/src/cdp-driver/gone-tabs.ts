import type { BrowserRelaunchReason } from "../stopped-browser-tabs";

/** How many vanished tabs the driver remembers, to say why each is gone. */
export const MAX_GONE_TARGETS = 64;

/** What the driver knows about a tab that no longer exists. A relaunched tab
 * is one of an earlier browser that no tab of its relaunched successor took
 * over (reopened tabs keep their IDs). */
export type GoneBrowserTarget =
  | { kind: "closed"; at: string; byCloseCall: boolean }
  | {
      kind: "relaunched";
      reason: BrowserRelaunchReason;
      idleReleaseMinutes?: number;
    };

export const LIST_CURRENT_TABS = "list the current tabs and use one of their IDs";

/** Why a relaunched browser stopped, as a clause: "this browser was stopped
 * after going unused for 10 minutes and relaunched on its next call". */
function relaunchText(relaunch: { reason: BrowserRelaunchReason; idleReleaseMinutes?: number }) {
  const minutes = relaunch.idleReleaseMinutes;
  return relaunch.reason === "idle_release"
    ? `this browser was stopped after going unused${minutes ? ` for ${minutes} minute${minutes === 1 ? "" : "s"}` : ""} and relaunched on its next call`
    : relaunch.reason === "controller_restart"
      ? "this browser stopped when its controller restarted (or while unused afterwards) and was relaunched on its next call"
      : relaunch.reason === "browser_lost"
        ? "this browser's process ended unexpectedly (a crash, or the system or a person ended it) and was relaunched"
        : relaunch.reason === "browser_hung"
          ? "this browser stopped responding and was restarted"
          : "this browser restarted to save its profile state";
}

/** A tab a relaunched browser reopened under its earlier ID: its page loaded
 * again, so whatever the page held only in memory is gone. */
export type ReloadedBrowserTab = { reason: BrowserRelaunchReason; idleReleaseMinutes?: number };

const RELOADED_PAGE =
  "so this tab's page reloaded: anything typed, selected or opened on it before then that the page did not save is gone";

/** The observation notice for a tab a relaunch reloaded. */
export function reloadedTabNotice(reloaded: ReloadedBrowserTab): string {
  const why = relaunchText(reloaded);
  return `${why.charAt(0).toUpperCase()}${why.slice(1)}, ${RELOADED_PAGE}.`;
}

/** The answer for a tab ID that names no open tab: why it is gone when the
 * driver knows, and how to carry on. Always starts "browser target does not
 * exist", which callers match. */
export function goneBrowserTargetMessage(gone: GoneBrowserTarget | null): string {
  if (!gone) {
    return `browser target does not exist: this ID is not one of this browser's tabs; ${LIST_CURRENT_TABS}`;
  }
  if (gone.kind === "closed") {
    const by = gone.byCloseCall
      ? "by a close-tab call"
      : "by its page, or by a person or agent using this browser";
    return `browser target does not exist: this tab was closed at ${gone.at} ${by}; ${LIST_CURRENT_TABS}`;
  }
  return `browser target does not exist: ${relaunchText(gone)}, and this tab was replaced: no reopened tab could be matched to it, so its page may be open under a new ID and unsaved page input may be lost; ${LIST_CURRENT_TABS}`;
}
