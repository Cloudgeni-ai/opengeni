import { AttachedBrowserBridgeError } from "../attached-bridge";
import { type AttachedTabLedger, MAX_CLOSED_BLANK_TABS } from "../attached-tab-ledger";
import { isBlankTabUrl } from "../cdp-driver/tabs";
import {
  type AttachedBrowserBridgeConnector,
  type AttachedBrowserBridgeTransport,
  attachedDebuggerHeld,
} from "./bridge";
import { requireTabs } from "./events";

/**
 * Clean up after a session runtime that went away without doing so itself (a
 * crashed controller, or a cleanup that could not reach the browser): close
 * the tabs it opened that are still blank and release the debugger
 * attachments it held. A tab that shows a page, or that a live session in
 * this process holds, stays. A tab Chrome reports without an address yet
 * (just created, or still loading) is neither: it stays recorded for a later
 * sweep. Returns the record to keep; it is settled when nothing is left to
 * do. A profile that reconnected under another generation
 * can no longer be addressed with these tab ids, so its record settles as is.
 * Any other failure throws, for a later retry.
 */
export async function settleAttachedTabLedger(
  ledger: AttachedTabLedger,
  connectBridge: AttachedBrowserBridgeConnector,
  now: number,
): Promise<AttachedTabLedger> {
  const unaddressable: AttachedTabLedger = {
    ...ledger,
    settled: true,
    createdTabs: [],
    attachedTabs: [],
    updatedAt: now,
  };
  const fenced = (error: unknown) =>
    error instanceof AttachedBrowserBridgeError && error.code === "fenced";
  let bridge: AttachedBrowserBridgeTransport;
  try {
    bridge = await connectBridge({
      deviceId: ledger.deviceId,
      connectionGeneration: ledger.connectionGeneration,
      ...(ledger.authorityFile ? { authorityFile: ledger.authorityFile } : {}),
    });
  } catch (error) {
    if (fenced(error)) return unaddressable;
    throw error;
  }
  const held = (tabId: string) =>
    attachedDebuggerHeld(ledger.deviceId, ledger.connectionGeneration, tabId);
  try {
    const listed = await bridge.request<{ tabs: unknown }>({ type: "tabs.list" });
    const tabs = new Map(requireTabs(listed.tabs).map((tab) => [tab.id, tab]));
    let settled = true;
    const createdTabs: string[] = [];
    const closedBlankTabs = [...ledger.closedBlankTabs];
    const closed = new Set<string>();
    for (const tabId of ledger.createdTabs) {
      const tab = tabs.get(tabId);
      if (!tab) continue;
      if (tab.url === null) {
        // Whether it ends up blank or showing a page is not known yet.
        createdTabs.push(tabId);
        settled = false;
        continue;
      }
      if (!isBlankTabUrl(tab.url) || held(tabId)) {
        createdTabs.push(tabId);
        continue;
      }
      try {
        // Closing a tab also ends Chrome's debugger attachment to it.
        await bridge.request({ type: "tabs.close", tabId });
        closed.add(tabId);
        closedBlankTabs.push(tabId);
      } catch (error) {
        if (fenced(error)) throw error;
        createdTabs.push(tabId);
        settled = false;
      }
    }
    const attachedTabs: string[] = [];
    for (const tabId of ledger.attachedTabs) {
      if (!tabs.has(tabId) || closed.has(tabId) || held(tabId)) continue;
      try {
        await bridge.request({ type: "debugger.detach", tabId });
      } catch (error) {
        if (fenced(error)) throw error;
        attachedTabs.push(tabId);
        settled = false;
      }
    }
    return {
      ...ledger,
      settled,
      createdTabs,
      attachedTabs,
      closedBlankTabs: [...new Set(closedBlankTabs)].slice(-MAX_CLOSED_BLANK_TABS),
      updatedAt: now,
    };
  } catch (error) {
    if (fenced(error)) return unaddressable;
    throw error;
  } finally {
    bridge.close();
  }
}
