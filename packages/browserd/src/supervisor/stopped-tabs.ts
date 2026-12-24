import type { BrowserTarget } from "@opengeni/contracts";
import type { BrowserRuntimeSnapshot, BrowserTabNavigationOptions } from "../cdp-driver/types";
import { restoredTabUrl } from "../restored-tab-url";
import {
  type BrowserRelaunchReason,
  type StoppedBrowserTab,
  matchReopenedTabs,
  readBrowserTabIds,
  tabUrlHash,
  writeBrowserTabIds,
} from "../stopped-browser-tabs";
import type { BrowserSupervisorDriver } from "./types";

export function stoppedTabsOf(targets: readonly BrowserTarget[]): StoppedBrowserTab[] {
  return targets
    .filter((target) => target.kind === "page" || target.kind === "popup")
    .map((target) => ({
      targetId: target.id,
      urlHash: tabUrlHash(target.url),
      selected: target.selected,
    }));
}

/** Tabs as the browser reopens them after a relaunch: a tab showing the
 * browser's error page is reopened at the address it failed to load, so it is
 * recorded and matched under that address. Only for pairing tabs across a
 * relaunch; what callers are shown keeps the browser's own URL. */
export async function restorableTargets(
  driver: BrowserSupervisorDriver,
  targets: readonly BrowserTarget[],
): Promise<BrowserTarget[]> {
  return await Promise.all(
    targets.map(async (target) => {
      if (!driver.errorPageUrl || !target.url.toLowerCase().startsWith("chrome-error:"))
        return target;
      const url = await driver.errorPageUrl(target.id).catch(() => null);
      return url ? { ...target, url } : target;
    }),
  );
}

/** Tell a relaunched browser's driver which of its tabs reopened each tab of
 * the browser before it, so they keep their IDs. True when any did. Best
 * effort: a failure only leaves an old tab ID unexplained. */
export async function noteRelaunchedTabs(
  driver: BrowserSupervisorDriver,
  reason: BrowserRelaunchReason,
  previous: readonly StoppedBrowserTab[],
  details: { idleReleaseMinutes?: number },
  current?: readonly BrowserTarget[],
): Promise<boolean> {
  if (!driver.noteRelaunchedTabs || previous.length === 0) return false;
  try {
    const reopened = await restorableTargets(driver, current ?? (await driver.listTargets()));
    const tabs = matchReopenedTabs(previous, reopened);
    if (tabs.length > 0) {
      driver.noteRelaunchedTabs({
        reason,
        ...details,
        tabs,
        restoredTargetIds: reopened.map((target) => target.id),
      });
    }
    return tabs.some((tab) => tab.replacementId !== null);
  } catch {
    // Unexplained, not failed.
    return false;
  }
}

/** A reattached browser's tabs take the IDs its last controller gave them,
 * those whose tab is still open. True when any did. Best effort. */
export async function adoptRecordedTabIds(
  driver: BrowserSupervisorDriver,
  sessionDirectory: string,
): Promise<boolean> {
  if (!driver.adoptTabIds) return false;
  try {
    const recorded = await readBrowserTabIds(sessionDirectory);
    if (recorded.length === 0) return false;
    const open = new Set((await driver.listTargets()).map((target) => target.id));
    const live = recorded.filter((pair) => open.has(pair.browserTargetId));
    driver.adoptTabIds(live);
    return live.length > 0;
  } catch {
    return false;
  }
}

/** Keep the tab IDs this browser's tabs have beside its profile, for a
 * controller that later reattaches to it; a browser without any removes an
 * earlier browser's. Best effort. */
export async function recordTabIds(
  driver: BrowserSupervisorDriver,
  sessionDirectory: string,
): Promise<void> {
  if (!driver.adoptedTabIds) return;
  try {
    await writeBrowserTabIds(sessionDirectory, driver.adoptedTabIds());
  } catch {
    // A later reattach gives these tabs the browser's own IDs.
  }
}

/** Rebuild a checkpoint's tab set on a freshly launched restored profile. A
 * saved tab whose page can't load right now (its host is down or no longer
 * resolves) is still reopened on the browser's error page, and one whose
 * server doesn't answer stays loading, so one unreachable site never makes
 * the whole browser unrecoverable. */
export async function restoreTabs(
  driver: BrowserSupervisorDriver,
  capturedTabs: BrowserRuntimeSnapshot["tabs"],
): Promise<void> {
  const tabs =
    capturedTabs.length > 0
      ? capturedTabs.map((tab) => ({ ...tab, url: restoredTabUrl(tab.url) }))
      : [{ url: "about:blank", selected: true }];
  const primaryIndex = Math.max(
    0,
    tabs.findIndex((tab) => tab.selected),
  );
  const ordered = [tabs[primaryIndex]!, ...tabs.filter((_, index) => index !== primaryIndex)];
  const reopen = {
    keepTabOnLoadError: true,
    keepTabOnTimeout: true,
  } satisfies BrowserTabNavigationOptions;
  const first = await driver.start(ordered[0]!.url, reopen);
  const available = (await driver.listTargets()).filter(
    (target) => target.kind === "page" || target.kind === "popup",
  );
  // The browser's own session restore reopened these; one it has not loaded
  // yet loads when first used.
  driver.noteRestoredTargets?.(available.map((target) => target.id));
  const used = new Set<string>();
  let selectedTargetId: string | null = null;
  for (const [index, tab] of ordered.entries()) {
    // Startup chose a live tab for the primary and navigated it there. A
    // reopened tab with the same URL may have a dead renderer, so the primary
    // is always the tab startup returned, never a URL look-alike.
    const target =
      index === 0
        ? first.target
        : (available.find((candidate) => !used.has(candidate.id) && candidate.url === tab.url) ??
          (await driver.openTarget(tab.url, reopen)).target);
    used.add(target.id);
    if (index === 0) selectedTargetId = target.id;
  }
  for (const target of available) {
    if (!used.has(target.id)) await driver.closeTarget(target.id);
  }
  if (selectedTargetId) await driver.selectTarget(selectedTargetId);
}
