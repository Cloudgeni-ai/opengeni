import type { AttachedBrowserBridgeOptions } from "../attached-bridge";
import { AttachedChromeCdpConnection, AttachedChromeRunner } from "../attached-cdp";
import { AgentBrowserDriver } from "../cdp-driver";
import { type AgentBrowserDriverOptions, type BrowserCommandRunner } from "../cdp-driver/types";
import { type AttachedBrowserBridgeConnector, ReconnectingAttachedBridge } from "./bridge";

// A live page answers attaching in well under a second; one that has not
// answered after this is blocked or hung.
const ATTACH_TIMEOUT_MS = 10_000;

export type AttachedChromeDriverOptions = AttachedBrowserBridgeOptions & {
  browserName: string;
  browserVersion: string;
  connectBridge?: AttachedBrowserBridgeConnector;
  /** Debugger attachments an earlier runtime of the session left in Chrome;
   * this connection releases them as its own. */
  inheritedAttachments?: readonly string[];
  /** Called whenever the tabs this connection holds Chrome's debugger on change. */
  onAttachmentsChange?: (tabs: readonly string[]) => void;
};

/** Build the runner + CDP transport consumed by the existing semantic browser
 * driver. Browserd therefore keeps one action/observation implementation for
 * managed Chromium and attached Chrome; only lifecycle and transport differ. */
export async function createAttachedChromeTransport(options: AttachedChromeDriverOptions): Promise<{
  runner: BrowserCommandRunner;
  connection: AttachedChromeCdpConnection;
}> {
  const bridge = await ReconnectingAttachedBridge.connect(
    {
      deviceId: options.deviceId,
      connectionGeneration: options.connectionGeneration,
      ...(options.authorityFile ? { authorityFile: options.authorityFile } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    },
    options.connectBridge,
  );
  const connection = new AttachedChromeCdpConnection(bridge, {
    browserName: options.browserName,
    browserVersion: options.browserVersion,
    attachments: {
      deviceId: options.deviceId,
      connectionGeneration: options.connectionGeneration,
      ...(options.inheritedAttachments ? { inherited: options.inheritedAttachments } : {}),
      ...(options.onAttachmentsChange ? { onChange: options.onAttachmentsChange } : {}),
    },
  });
  return {
    connection,
    runner: new AttachedChromeRunner(bridge, connection),
  };
}

/** The semantic driver for one session on an attached Chrome transport. */
export function createAttachedChromeDriver(
  session: { browserSessionId: string; controllerGeneration: string },
  transport: { runner: BrowserCommandRunner; connection: AttachedChromeCdpConnection },
  resolveWorkspaceFiles?: (
    operationId: string,
    workspaceFileIds: readonly string[],
  ) => Promise<readonly string[]>,
  downloadEvents?: AgentBrowserDriverOptions["downloadEvents"],
  ownedTabs: NonNullable<AgentBrowserDriverOptions["ownedTabs"]> = {},
): AgentBrowserDriver {
  return new AgentBrowserDriver({
    browserSessionId: session.browserSessionId,
    controllerGeneration: session.controllerGeneration,
    runner: transport.runner,
    targetLifecycle: "cdp",
    // The browser is the person's own: whatever ends this runtime closes the
    // tabs the session opened and left blank, unless another session is
    // using one of them now.
    ownedTabs: {
      inUseElsewhere: (tabId) => transport.connection.debuggerHeldElsewhere(tabId),
      ...ownedTabs,
    },
    connect: async () => transport.connection,
    engine: "chrome",
    // Permissions go through the extension (see setSitePermission), which
    // sets only some of them and only once the person allowed it to, and
    // only in a tab this session opened: every other tab is the person's.
    permissionControl: "opened_tabs",
    // Agent tabs open in the background so the user's foreground stays
    // theirs; focus emulation keeps them rendering and taking input.
    focusEmulation: true,
    // A dialog a page opened before Chrome's debugger attached blocks it and
    // can be neither read nor answered: a tab whose page does not answer says
    // so quickly, and handle_dialog dismiss hides the tab for a moment, which
    // makes Chrome close it.
    attachTimeoutMs: ATTACH_TIMEOUT_MS,
    personDialogs: {
      inFront: async (tabId) => await transport.connection.tabInFront(tabId),
      hideForAMoment: async (tabId) => await transport.connection.hideTabForAMoment(tabId),
    },
    ...(resolveWorkspaceFiles ? { resolveWorkspaceFiles } : {}),
    // Chrome saves downloads in the person's own downloads folder; the
    // session keeps a copy of each one its tabs start.
    ...(downloadEvents ? { downloadEvents, downloadsSavedByPerson: true } : {}),
  });
}
