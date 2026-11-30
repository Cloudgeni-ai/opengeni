import { BRAND } from "./brand";
import { HANDSHAKE_TIMEOUT_ERROR, agentStatus } from "./agent-status";
import {
  BRIDGE_PROTOCOL_VERSION,
  attachedTab,
  browserProduct,
  extensionArchitecture,
  extensionPlatform,
  isAgentUnavailable,
  isAllowedDebuggerMethod,
  nativeHostName,
  parseAgentUnavailable,
  parseExtensionCommand,
  parseExtensionReady,
  type AgentUnavailable,
  type AttachedTab,
  type BridgeCommand,
  type FoundDownload,
  type BridgeDebuggerEvent,
  type ExtensionDevice,
  type ExtensionCommandResult,
  type ExtensionHello,
  type ExtensionInventory,
} from "./protocol";
import {
  SitePermissionError,
  isSitePermission,
  openSitePermissionsPage,
  removeSitePermission,
  setSitePermission,
  sitePermissionsState,
  turnOffSitePermissions,
} from "./site-permissions";
import { TabGroup, parseTabGroupState } from "./tab-group";
import { TabIcon, parseTabIconState } from "./tab-icon";

const EXTENSION_VERSION = chrome.runtime.getManifest().version;
const RECONNECT_MAX_MS = 30_000;
// Chrome's shortest alarm period; it wakes a stopped worker to reconnect.
const RECONNECT_ALARM = "reconnect";
const RECONNECT_ALARM_PERIOD_MINUTES = 0.5;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const INVENTORY_DEBOUNCE_MS = 100;
const MAX_DEBUGGER_EVENTS = 10_000;
const MAX_DEBUGGER_EVENT_BYTES = 512 * 1024;
const DEBUGGER_PROTOCOL_VERSION = "1.3";
// Once no agent command has arrived for this long, attached tabs are treated as
// idle and a downloaded update is applied even though they are still attached.
const UPDATE_IDLE_RELOAD_MS = 15 * 60_000;
// Chrome throttles update checks; asking again sooner than this gains nothing.
const UPDATE_CHECK_INTERVAL_MS = 10 * 60_000;
// Chrome ends an extension's debugging of a whole tab the moment another
// extension adds one of its own pages to it as a frame, and refuses to attach
// again while that frame is there; Chromium treats this as intended. Password
// managers do it whenever a login field gets focus, to show their inline menu.
// So when Chrome ends debugging of a tab, refuses to attach to one, or refuses
// a command for one, the extension removes other extensions' frames from it. A
// page that keeps adding them is left alone after this many removals in this
// window.
const FRAME_REMOVAL_LIMIT = 5;
const FRAME_REMOVAL_WINDOW_MS = 30_000;
// A removal still running after this long (a page whose renderer hangs) is
// given up, as one Chrome refused, so it holds nothing up.
const FRAME_REMOVAL_TIMEOUT_MS = 3_000;
// The removal's scripts only walk the page's elements, so they run at once in
// every frame: by default Chrome holds a script back until every frame of the
// tab has finished loading, and on a page with a frame that keeps loading (an
// ad or tracker that never answers, say) the removal would time out with the
// password manager's frame still in place.
const FRAME_REMOVAL_INJECTION = { world: "ISOLATED", injectImmediately: true } as const;
// Extensions known to add such frames, named in the error when one keeps doing it.
const FRAME_EXTENSION_NAMES: Readonly<Record<string, string>> = {
  aeblfdkhhhdcdjpifhhbdiojplfjncoa: "1Password",
  nngceckbapebfimnlniiiahkandclblb: "Bitwarden",
  hdokiejnpimakedhajhdlcegeplioahd: "LastPass",
  fdjamakpfbbddfjaooikfcpapjohcfmg: "Dashlane",
};

type StoredState = {
  deviceId?: string;
  profileLabel?: string | null;
  inventoryRevision?: number;
};

// What outlives this worker. Chrome stops an extension's worker and starts a
// new one whenever it likes, and keeps the tabs, their ids and this
// extension's debugger attachments meanwhile; it drops the attachments when
// the extension reloads or updates, and everything when Chrome restarts.
// chrome.storage.session lives exactly as long, so the state generation kept
// there names that live state, and the debugger attachments recorded there
// let a new worker carry on with them.
type LiveState = {
  stateGeneration: string;
  lastAttachment: number;
  // Attached tab ids, each with the number of its current attachment.
  attachments: Record<string, number>;
  // Tabs an agent opened (with tabs.create) that are still open: only in
  // those can an agent set a site permission.
  createdTabs?: number[];
};
const LIVE_STATE_KEY = "liveState";
// How a new worker found the live state of the workers before it, newest
// last, in chrome.storage.local: which attachments it could carry on with.
const STATE_RESUMPTIONS_KEY = "stateResumptions";
const MAX_STATE_RESUMPTIONS = 20;
// A debugger command that reads and changes nothing, and that Chrome refuses
// unless this extension is attached to the tab.
const ATTACHMENT_PROBE_METHOD = "Target.getTargetInfo";
// How long a tab stays marked as controlled after control ends, in case it
// starts again (see TabGroup and TabIcon).
const CONTROLLED_TAB_RELEASE_MS = 2_000;
// The controlled tabs' groups and icons, in chrome.storage.local: unlike
// session storage it outlives an update or reload of the extension, which ends
// every control, so the next run puts those tabs back as they were.
const TAB_GROUP_KEY = "tabGroup";
const TAB_ICON_KEY = "tabIcon";
const TAB_GROUPS_PERMISSION: chrome.permissions.Permissions = { permissions: ["tabGroups"] };
// The agent's cursor as a tab icon. Pages load it from the extension because
// many sites' Content-Security-Policy refuses data: images as icons. Its URL
// is dynamic (manifest), so a site cannot probe for the extension; a page it
// is shown in can see it, and so that the tab is controlled.
const AGENT_CURSOR_PATH = "icons/agent-cursor.png";

let nativePort: chrome.runtime.Port | null = null;
let connectionGeneration: string | null = null;
let readyGeneration: string | null = null;
let reconnectDelayMs = 500;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
let inventoryTimer: ReturnType<typeof setTimeout> | null = null;
let inventoryPublication: Promise<void> = Promise.resolve();
let currentDeviceId: string | null = null;
let currentProfileLabel: string | null = null;
let lastError: string | null = null;
// The agent side's own explanation for the last refused connection.
let lastRefusal: AgentUnavailable | null = null;
let lastUpdateCheckAtMs = 0;
// The agent accepted this profile at least once in this worker's lifetime.
let everConnected = false;
let debuggerSequence = 0;
const debuggerEvents: BridgeDebuggerEvent[] = [];
// Attached tabs, each with the number of its current attachment. Commands that
// name an attachment are refused once it has ended, so a late one can never
// run under a newer attachment of the same tab.
const attachedDebuggerTabs = new Map<number, number>();
// Tabs an agent opened that are still open.
const agentCreatedTabs = new Set<number>();
// The tabs an agent controls sit in a grey tab group named after the product,
// neutral like the ink cursor they show as their icon. Chromium browsers
// without tab groups go without the group.
//
// Only while the person allows it: `tabGroups` is an optional permission.
// Chrome warns about it, and an update that adds a required permission Chrome
// warns about turns the extension off for everyone who has it until they
// accept, so the group must never be what keeps the extension from working.
// The person turns it on in the extension menu.
let tabGroup: TabGroup | null = null;
// Set once this run carried on with the controlled tabs: until then the
// group's record is not read, so a tab group allowed meanwhile waits for it.
let controlledTabsResumed = false;
let tabGroupPermission: Promise<void> = Promise.resolve();
const tabIcon = chrome.scripting
  ? new TabIcon(chrome as never, {
      icon: async () => chrome.runtime.getURL(AGENT_CURSOR_PATH),
      releaseDelayMs: CONTROLLED_TAB_RELEASE_MS,
      onChange: (state) => recordControlledTabs(TAB_ICON_KEY, state),
    })
  : null;
let controlledTabsWrite: Promise<void> = Promise.resolve();
// Starts at a random number, so a number from before this worker restarted
// does not name one of its attachments.
let lastAttachment = Math.floor(Math.random() * 2 ** 40);
// Removals of other extensions' frames still running, and when each tab's
// recent removals started.
const frameRemovals = new Map<number, Promise<readonly string[] | null>>();
const frameRemovalTimes = new Map<number, number[]>();
// How many removals of each tab have finished, and the last one's result: a
// refusal of something sent before a removal finished is explained by the
// frames that removal handled, so it does not spend another.
const finishedFrameRemovals = new Map<
  number,
  { count: number; removed: readonly string[] | null }
>();
// Other extensions whose frames were last removed from each tab.
const removedFrameExtensions = new Map<number, readonly string[]>();
let updatePending = false;
let updateTimer: ReturnType<typeof setTimeout> | null = null;
let commandsInFlight = 0;
let lastAgentCommandAtMs = Date.now();
// The live state's generation once read or started (see LiveState). Every
// native reconnect reports it, from this worker or a later one, so the agent
// keeps sessions bound across agent, native-host and worker restarts while the
// per-port connection generation still fences each transport.
let liveState: Promise<string> | null = null;
let currentStateGeneration: string | null = null;
let liveStateWrite: Promise<void> = Promise.resolve();
// The debugger event buffer lives only as long as this worker, and its
// sequence numbers start again with the next one. Each poll names this
// worker's stream, so a reader can tell a restarted buffer from its own.
const EVENT_STREAM = crypto.randomUUID();

/** The live state's generation: the one an earlier worker recorded, with the
 * debugger attachments it left that are still attached, or a new one. */
function stateGeneration(): Promise<string> {
  liveState ??= resumeLiveState();
  return liveState;
}

async function resumeLiveState(): Promise<string> {
  let stored: LiveState | null;
  try {
    stored = parseLiveState((await chrome.storage.session.get(LIVE_STATE_KEY))[LIVE_STATE_KEY]);
  } catch {
    // Without session storage this worker's state is all there is.
    currentStateGeneration = crypto.randomUUID();
    resumeControlledTabs();
    return currentStateGeneration;
  }
  if (!stored) {
    currentStateGeneration = crypto.randomUUID();
    // The extension reloaded or updated (or Chrome restarted): no tab an
    // earlier run marked is controlled now, unless attached since.
    resumeControlledTabs();
    await recordLiveState();
    return currentStateGeneration;
  }
  lastAttachment = stored.lastAttachment;
  let kept = 0;
  let detached = 0;
  let closed = 0;
  for (const [tab, attachment] of Object.entries(stored.attachments)) {
    const tabId = Number(tab);
    if (await debuggingTab(tabId)) {
      attachedDebuggerTabs.set(tabId, attachment);
      kept += 1;
    } else if (await tabExists(tabId)) {
      detached += 1;
    } else {
      closed += 1;
    }
  }
  for (const tabId of stored.createdTabs ?? []) {
    if (await tabExists(tabId)) agentCreatedTabs.add(tabId);
  }
  // Only now: until then nothing records the attachments or applies an update.
  currentStateGeneration = stored.stateGeneration;
  resumeControlledTabs();
  await recordLiveState();
  await recordResumption({ attachmentsKept: kept, attachmentsEnded: detached, tabsClosed: closed });
  maybeApplyUpdate();
  return stored.stateGeneration;
}

function parseLiveState(value: unknown): LiveState | null {
  if (value === null || typeof value !== "object") return null;
  const state = value as Partial<LiveState>;
  if (typeof state.stateGeneration !== "string" || state.stateGeneration.length === 0) return null;
  const attachments: Record<string, number> = {};
  for (const [tab, attachment] of Object.entries(state.attachments ?? {})) {
    if (Number.isSafeInteger(Number(tab)) && Number.isSafeInteger(attachment))
      attachments[tab] = attachment;
  }
  return {
    stateGeneration: state.stateGeneration,
    lastAttachment: Number.isSafeInteger(state.lastAttachment)
      ? state.lastAttachment!
      : lastAttachment,
    attachments,
    createdTabs: Array.isArray(state.createdTabs)
      ? state.createdTabs.filter((tabId) => Number.isSafeInteger(tabId))
      : [],
  };
}

/** Record the live state for the next worker, in order. Best effort: a
 * worker that cannot record it leaves the next one a new state. */
function recordLiveState(): Promise<void> {
  const generation = currentStateGeneration;
  if (generation === null) return liveStateWrite;
  const state: LiveState = {
    stateGeneration: generation,
    lastAttachment,
    attachments: Object.fromEntries(
      [...attachedDebuggerTabs].map(([tabId, attachment]) => [String(tabId), attachment]),
    ),
    createdTabs: [...agentCreatedTabs],
  };
  liveStateWrite = liveStateWrite
    .then(async () => await chrome.storage.session.set({ [LIVE_STATE_KEY]: state }))
    .catch(() => undefined);
  return liveStateWrite;
}

/** A new run carries on with the controlled tabs' groups and icons: tabs
 * attached by the time the record is read keep them, the others get their
 * place and icon back. */
function resumeControlledTabs(): void {
  controlledTabsResumed = true;
  void followTabGroupPermission();
  void tabIcon?.resume(recordedControlledTabs(TAB_ICON_KEY).then(parseTabIconState), () =>
    attachedDebuggerTabs.keys(),
  );
}

async function recordedControlledTabs(key: string): Promise<unknown> {
  return (await chrome.storage.local.get(key))[key];
}

/** Use the tab group while the person allows it. Once allowed, it carries on
 * from its record, so the controlled tabs join it right away. */
function followTabGroupPermission(): Promise<void> {
  tabGroupPermission = tabGroupPermission.then(async () => {
    const allowed = await tabGroupsAllowed();
    if (!allowed) {
      // Turned off: its tabs go back as when control ends. Turned off while
      // no run was there to see it (the extension was off): the last run's
      // record says which tabs.
      const old = tabGroup;
      tabGroup = null;
      if (old) return await old.dispose();
      const recorded = parseTabGroupState(
        await recordedControlledTabs(TAB_GROUP_KEY).catch(() => null),
      );
      if (!recorded || Object.keys(recorded.tabs).length === 0) return;
      await newTabGroup().dispose(recorded);
      return;
    }
    // Allowed again: Chrome may hand out a new tabGroups object.
    followTabGroups();
    if (tabGroup || !chrome.tabGroups || typeof chrome.tabs.group !== "function") return;
    tabGroup = newTabGroup();
    void tabGroup.resume(recordedControlledTabs(TAB_GROUP_KEY).then(parseTabGroupState), () =>
      attachedDebuggerTabs.keys(),
    );
  });
  return tabGroupPermission;
}

function newTabGroup(): TabGroup {
  return new TabGroup(chrome as never, {
    title: BRAND.product,
    color: "grey",
    releaseDelayMs: CONTROLLED_TAB_RELEASE_MS,
    onChange: (state) => recordControlledTabs(TAB_GROUP_KEY, state),
  });
}

async function tabGroupsAllowed(): Promise<boolean> {
  try {
    return (await chrome.permissions?.contains(TAB_GROUPS_PERMISSION)) === true;
  } catch {
    return false;
  }
}

/** Record the controlled tabs' groups or icons for the next run, in order. */
function recordControlledTabs(key: string, state: object): void {
  controlledTabsWrite = controlledTabsWrite
    .then(async () => await chrome.storage.local.set({ [key]: state }))
    .catch(() => undefined);
}

async function recordResumption(result: {
  attachmentsKept: number;
  attachmentsEnded: number;
  tabsClosed: number;
}): Promise<void> {
  console.info("continued the live state of an earlier worker", result);
  try {
    const stored = (await chrome.storage.local.get(STATE_RESUMPTIONS_KEY))[STATE_RESUMPTIONS_KEY];
    const earlier = Array.isArray(stored) ? stored : [];
    await chrome.storage.local.set({
      [STATE_RESUMPTIONS_KEY]: [...earlier, { at: new Date().toISOString(), ...result }].slice(
        -MAX_STATE_RESUMPTIONS,
      ),
    });
  } catch {
    // Diagnostics only.
  }
}

/** Whether this extension's debugger is attached to the tab, as Chrome
 * answers a command that does nothing. */
async function debuggingTab(tabId: number): Promise<boolean> {
  try {
    await chrome.debugger.sendCommand({ tabId }, ATTACHMENT_PROBE_METHOD, {});
    return true;
  } catch {
    return false;
  }
}

async function tabExists(tabId: number): Promise<boolean> {
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch {
    return false;
  }
}

async function storedState(): Promise<Required<StoredState>> {
  const stored = (await chrome.storage.local.get([
    "deviceId",
    "profileLabel",
    "inventoryRevision",
  ])) as StoredState;
  const deviceId = stored.deviceId ?? crypto.randomUUID();
  const profileLabel = normalizeProfileLabel(stored.profileLabel ?? null);
  const inventoryRevision = safeRevision(stored.inventoryRevision ?? 0);
  // Reading inventory must not write a stale label back over a concurrent
  // rename. Only the first device identity needs initializing here.
  if (!stored.deviceId) await chrome.storage.local.set({ deviceId });
  return { deviceId, profileLabel, inventoryRevision };
}

function normalizeProfileLabel(value: string | null): string | null {
  const normalized = value?.trim() ?? "";
  return normalized ? normalized.slice(0, 200) : null;
}

function safeRevision(value: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

async function nextInventoryRevision(): Promise<number> {
  const state = await storedState();
  const revision =
    state.inventoryRevision >= Number.MAX_SAFE_INTEGER ? 1 : state.inventoryRevision + 1;
  await chrome.storage.local.set({ inventoryRevision: revision });
  return revision;
}

async function tabs(): Promise<AttachedTab[]> {
  return (await chrome.tabs.query({}))
    .map(attachedTab)
    .filter((tab): tab is AttachedTab => tab !== null)
    .sort((left, right) => left.windowId - right.windowId || left.index - right.index);
}

async function device(revision: number, generation: string): Promise<ExtensionDevice> {
  const [state, platform, liveGeneration] = await Promise.all([
    storedState(),
    chrome.runtime.getPlatformInfo(),
    stateGeneration(),
  ]);
  const product = browserProduct(navigator.userAgent);
  currentDeviceId = state.deviceId;
  currentProfileLabel = state.profileLabel;
  return {
    id: state.deviceId,
    name: state.profileLabel ?? "Chrome profile",
    profileLabel: state.profileLabel,
    browserName: product.name,
    browserVersion: product.version,
    extensionVersion: EXTENSION_VERSION,
    platform: extensionPlatform(platform),
    architecture: extensionArchitecture(platform),
    connectionGeneration: generation,
    stateGeneration: liveGeneration,
    inventoryRevision: revision,
    capabilities: {
      tabInventory: true,
      debuggerAttachment: true,
      semanticObservation: true,
      screenshots: true,
      liveFrames: true,
      humanInput: true,
      diagnostics: true,
      rawCdp: false,
      linkedComputer: true,
      paymentFieldPrivacy: true,
    },
  };
}

async function connect(): Promise<void> {
  if (nativePort) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const generation = crypto.randomUUID();
  let port: chrome.runtime.Port | null = null;
  try {
    port = chrome.runtime.connectNative(nativeHostName(chrome.runtime.id));
    const connectingPort = port;
    nativePort = port;
    connectionGeneration = generation;
    readyGeneration = null;
    port.onMessage.addListener((message: unknown) => {
      if (nativePort === connectingPort) handleNativeMessage(message);
    });
    port.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError?.message ?? `${BRAND.product} agent disconnected`;
      disconnectPort(connectingPort, error);
    });
    await setBadge(false);
    const revision = await nextInventoryRevision();
    const hello: ExtensionHello = {
      type: "hello",
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      device: await device(revision, generation),
      tabs: await tabs(),
    };
    if (nativePort !== port || connectionGeneration !== generation) return;
    port.postMessage(hello);
    handshakeTimer = setTimeout(() => {
      if (
        nativePort === port &&
        connectionGeneration === generation &&
        readyGeneration !== generation
      ) {
        disconnectPort(connectingPort, HANDSHAKE_TIMEOUT_ERROR);
      }
    }, HANDSHAKE_TIMEOUT_MS);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (port) {
      disconnectPort(port, message);
    } else if (!nativePort) {
      lastError = message;
      lastRefusal = null;
      void setBadge(false);
      scheduleReconnect();
    }
  }
}

// Locally calling Port.disconnect() does not fire our onDisconnect listener.
// Clear the exact port before closing it; stale events must not reset a successor.
function disconnectPort(
  port: chrome.runtime.Port,
  error: string,
  refusal: AgentUnavailable | null = null,
): void {
  if (nativePort !== port) return;
  clearHandshakeTimer();
  nativePort = null;
  connectionGeneration = null;
  readyGeneration = null;
  lastError = error;
  lastRefusal = refusal;
  port.disconnect();
  void setBadge(false);
  scheduleReconnect();
}

function clearHandshakeTimer(): void {
  if (!handshakeTimer) return;
  clearTimeout(handshakeTimer);
  handshakeTimer = null;
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(RECONNECT_MAX_MS, reconnectDelayMs * 2);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delay);
}

function handleNativeMessage(message: unknown): void {
  const port = nativePort;
  const generation = connectionGeneration;
  if (!port || !generation) return;
  if (isAgentUnavailable(message)) {
    // The agent side cannot take this connection and says why before closing.
    const refusal = parseAgentUnavailable(message);
    if (refusal.reason === "extension_outdated") requestExtensionUpdate();
    disconnectPort(
      port,
      `${BRAND.product} agent unavailable: ${refusal.reason}${refusal.detail ? ` (${refusal.detail})` : ""}`,
      refusal,
    );
    return;
  }
  if (
    message !== null &&
    typeof message === "object" &&
    "type" in message &&
    message.type === "ready"
  ) {
    try {
      const ready = parseExtensionReady(message);
      if (ready.deviceId !== currentDeviceId || ready.connectionGeneration !== generation) {
        throw new Error("bridge ready fence does not match this browser profile");
      }
      clearHandshakeTimer();
      readyGeneration = generation;
      everConnected = true;
      reconnectDelayMs = 500;
      lastError = null;
      lastRefusal = null;
      void setBadge(true);
      // Catch changes made during the handshake on the accepted generation.
      void sendInventory();
    } catch (error) {
      disconnectPort(port, error instanceof Error ? error.message : String(error));
    }
    return;
  }
  void settleCommand(port, generation, message);
}

async function settleCommand(
  port: chrome.runtime.Port,
  generation: string,
  message: unknown,
): Promise<void> {
  commandsInFlight += 1;
  try {
    await settleCommandNow(port, generation, message);
  } finally {
    commandsInFlight -= 1;
    maybeApplyUpdate();
  }
}

async function settleCommandNow(
  port: chrome.runtime.Port,
  generation: string,
  message: unknown,
): Promise<void> {
  let requestId: string = crypto.randomUUID();
  let deviceId: string = currentDeviceId ?? crypto.randomUUID();
  let result: ExtensionCommandResult;
  try {
    const command = parseExtensionCommand(message);
    requestId = command.requestId;
    deviceId = command.deviceId;
    if (command.deviceId !== currentDeviceId || command.connectionGeneration !== generation) {
      throw new BridgeCommandError("fenced", "attached browser connection changed", true);
    }
    // A new worker first takes over the debugger attachments it inherited.
    await stateGeneration();
    // Event polling and pings continue while nothing is happening; only real
    // tab and debugger work counts as an agent using this browser.
    if (command.payload.type !== "debugger.poll" && command.payload.type !== "ping") {
      lastAgentCommandAtMs = Date.now();
    }
    result = {
      type: "command_result",
      requestId,
      deviceId,
      connectionGeneration: generation,
      ok: true,
      payload: await executeBridgeCommand(command.payload),
      error: null,
    };
  } catch (error) {
    const failure = bridgeCommandFailure(error);
    result = {
      type: "command_result",
      requestId,
      deviceId,
      connectionGeneration: generation,
      ok: false,
      payload: null,
      error: failure,
    };
  }
  if (nativePort === port && connectionGeneration === generation) port.postMessage(result);
}

async function executeBridgeCommand(command: BridgeCommand): Promise<unknown> {
  switch (command.type) {
    case "ping":
      // Commands added since the first release, so the agent can tell
      // whether this extension knows them before it sends one.
      return { pong: true, sitePermissions: true };
    case "tabs.list":
      return { tabs: await tabs() };
    case "tabs.create": {
      const created = await createTab(command.url);
      const tab = attachedTab(created);
      if (!tab) throw new BridgeCommandError("tab_unavailable", "Chrome did not create a tab");
      agentCreatedTabs.add(created.id!);
      void recordLiveState();
      scheduleInventory();
      return { tab };
    }
    case "tabs.activate": {
      const tabId = numericTabId(command.tabId);
      const updated = await chrome.tabs.update(tabId, { active: true });
      const tab = updated ? attachedTab(updated) : null;
      if (!tab) throw new BridgeCommandError("tab_unavailable", "Chrome tab is unavailable");
      return { tab };
    }
    case "tabs.close": {
      const tabId = numericTabId(command.tabId);
      await keepProfileOpenWithout(tabId);
      if (attachedDebuggerTabs.has(tabId)) await detachDebugger(tabId);
      // Out of the group first: Chrome keeps a group closed with its window
      // among the person's saved groups.
      await Promise.race([
        tabGroup?.releaseNow(tabId),
        new Promise((resolve) => setTimeout(resolve, CONTROLLED_TAB_RELEASE_MS)),
      ]);
      await chrome.tabs.remove(tabId);
      scheduleInventory();
      return { tabs: await tabs() };
    }
    case "debugger.attach": {
      const tabId = numericTabId(command.tabId);
      // Right after Chrome ended debugging of this tab, wait for the frames
      // that ended it to be removed.
      await frameRemovals.get(tabId);
      await requireControllableTab(tabId);
      if (!attachedDebuggerTabs.has(tabId)) await attachDebugger(tabId);
      void tabGroup?.show(tabId);
      void tabIcon?.show(tabId);
      return { attached: true, attachment: attachedDebuggerTabs.get(tabId) };
    }
    case "debugger.detach": {
      const tabId = numericTabId(command.tabId);
      await detachDebugger(tabId);
      return { detached: true };
    }
    case "debugger.command": {
      const tabId = numericTabId(command.tabId);
      const attachment = attachedDebuggerTabs.get(tabId);
      if (attachment === undefined) {
        throw new BridgeCommandError(
          "debugger_unavailable",
          `${BRAND.product} is not attached to this tab`,
        );
      }
      if (command.attachment !== undefined && command.attachment !== attachment) {
        throw new BridgeCommandError(
          "debugger_unavailable",
          `The ${BRAND.product} attachment this command was sent for has ended`,
        );
      }
      assertAllowedDebuggerMethod(command.method);
      const source: chrome.debugger.Debuggee = {
        tabId,
        ...(command.sessionId ? { sessionId: command.sessionId } : {}),
      };
      const send = () => chrome.debugger.sendCommand(source, command.method, command.params);
      const removalsBefore = finishedFrameRemovalCount(tabId);
      try {
        return { result: (await send()) ?? {} };
      } catch (error) {
        // Chrome can keep debugging a tab that holds another extension's page
        // as a frame (one it attached to while the frame was still loading)
        // but then refuses every command, without running it. Remove the
        // frames (sharing one removal among commands refused together) and
        // send the command again, once.
        if (!otherExtensionFrameRefusal(error)) throw error;
        let { removed, reused } = await frameRemovalSince(tabId, removalsBefore);
        for (;;) {
          if (removed === null) throw otherExtensionFramesError(tabId);
          if (attachedDebuggerTabs.get(tabId) !== attachment) {
            throw new BridgeCommandError(
              "debugger_unavailable",
              `The ${BRAND.product} attachment this command was sent for has ended`,
            );
          }
          try {
            return { result: (await send()) ?? {} };
          } catch (retry) {
            if (!otherExtensionFrameRefusal(retry)) throw retry;
            // The removal this refusal reused finished before the frame came
            // back: remove it once more before giving up.
            if (reused) {
              reused = false;
              removed = await frameRemoval(tabId);
              continue;
            }
            throw removed.length > 0 ? otherExtensionFramesError(tabId) : unremovableFrameError();
          }
        }
      }
    }
    case "downloads.find":
      return { downloads: await findDownloads(command.url, command.startedAfter) };
    case "permissions.set":
      try {
        return await setSitePermission(command, {
          openedByAgent: (tabId) => agentCreatedTabs.has(numericTabId(tabId)),
          controlledTab,
        });
      } catch (error) {
        if (error instanceof SitePermissionError) {
          throw new BridgeCommandError(error.code, error.message);
        }
        throw error;
      }
    case "debugger.poll": {
      const firstSequence = debuggerEvents[0]?.sequence ?? debuggerSequence + 1;
      const available = debuggerEvents.filter((event) => event.sequence > command.afterSequence);
      const events = available.slice(0, command.limit);
      return {
        events,
        cursor: events.at(-1)?.sequence ?? debuggerSequence,
        // Pagination is not history loss: the next poll continues from cursor.
        truncated: debuggerEvents.length > 0 && command.afterSequence < firstSequence - 1,
        // A different stream than a reader's last poll means this buffer
        // started again with a new worker: events in between are lost.
        stream: EVENT_STREAM,
      };
    }
  }
}

const MAX_FOUND_DOWNLOADS = 16;

/** The tab, while the agent's attachment to it lasts. */
async function controlledTab(tabId: string, attachment: number): Promise<chrome.tabs.Tab | null> {
  const id = numericTabId(tabId);
  if (attachedDebuggerTabs.get(id) !== attachment) return null;
  const tab = await chrome.tabs.get(id).catch(() => null);
  return attachedDebuggerTabs.get(id) === attachment ? tab : null;
}

/**
 * Opens a tab without raising Chrome. Opengeni renders and controls attached
 * tabs in its own Browser panel, so a new target must not steal focus; an
 * explicit user action can still activate it. Chrome keeps running with no
 * window open (on macOS closing the last window does not quit it), and then
 * has no window to put a tab in, so the tab gets a new unfocused window.
 */
async function createTab(url: string | undefined): Promise<chrome.tabs.Tab> {
  const windows = await chrome.windows.getAll({ windowTypes: ["normal"] });
  if (windows.length > 0) {
    return await chrome.tabs.create({ active: false, ...(url ? { url } : {}) });
  }
  const created = await chrome.windows.create({ focused: false, ...(url ? { url } : {}) });
  const tab = created?.tabs?.[0];
  if (!tab) throw new BridgeCommandError("tab_unavailable", "Chrome did not open a window");
  return tab;
}

/**
 * Closing the last tab of a window closes the window, and Chrome closes a
 * browser profile with its last window: it stops this extension, which ends
 * the profile's connection until someone opens a window in it again (on
 * Windows and Linux Chrome usually quits). So before the profile's last tab is
 * closed, the window gets a new tab page in its place, as a person closing
 * that tab would expect to keep the browser.
 */
async function keepProfileOpenWithout(tabId: number): Promise<void> {
  const open = await chrome.tabs.query({});
  const closing = open.find((tab) => tab.id === tabId);
  if (!closing || open.some((tab) => tab.id !== tabId)) return;
  // A popup or app window holds only its own tab; a new tab page needs a
  // normal window.
  const window = await chrome.windows.get(closing.windowId);
  if (window.type === "normal") {
    await chrome.tabs.create({ windowId: closing.windowId, active: false });
  } else {
    await chrome.windows.create({ focused: false });
  }
}

/** Completed downloads of one address since a time, as Chrome saved them. */
async function findDownloads(url: string, startedAfter: string): Promise<FoundDownload[]> {
  const found = new Map<number, chrome.downloads.DownloadItem>();
  for (const query of [{ url }, { finalUrl: url }]) {
    for (const item of await chrome.downloads.search({ ...query, startedAfter, state: "complete" }))
      found.set(item.id, item);
  }
  return [...found.values()]
    .filter((item) => item.exists && item.filename.length > 0)
    .sort((left, right) => left.startTime.localeCompare(right.startTime))
    .slice(0, MAX_FOUND_DOWNLOADS)
    .map((item) => ({
      id: item.id,
      filePath: item.filename,
      sizeBytes: item.fileSize >= 0 ? item.fileSize : item.bytesReceived,
    }));
}

async function requireControllableTab(tabId: number): Promise<void> {
  const tab = attachedTab(await chrome.tabs.get(tabId));
  if (!tab) throw new BridgeCommandError("tab_unavailable", "Chrome tab is unavailable");
  if (!tab.controllable) {
    throw new BridgeCommandError(
      "tab_unavailable",
      tab.unavailableReason ?? "Chrome does not permit control of this tab",
    );
  }
}

async function detachDebugger(tabId: number): Promise<void> {
  if (attachedDebuggerTabs.delete(tabId)) void recordLiveState();
  tabGroup?.release(tabId);
  tabIcon?.release(tabId);
  // Also an attachment an earlier worker left without recording it.
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Not attached is the desired idempotent state.
  }
}

/** Attaches Chrome's debugger to a tab, first removing other extensions'
 * frames when Chrome refuses because of one. An attachment an earlier worker
 * of this extension left on the tab without recording it is taken over. */
async function attachDebugger(tabId: number): Promise<void> {
  const removalsBefore = finishedFrameRemovalCount(tabId);
  try {
    await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
  } catch (error) {
    if (alreadyAttached(error) && (await debuggingTab(tabId))) {
      if (!attachedDebuggerTabs.has(tabId)) attachedDebuggerTabs.set(tabId, ++lastAttachment);
      void recordLiveState();
      return;
    }
    if (!otherExtensionFrameRefusal(error)) throw error;
    let { removed, reused } = await frameRemovalSince(tabId, removalsBefore);
    for (;;) {
      if (removed === null) throw otherExtensionFramesError(tabId);
      try {
        await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
        break;
      } catch (retry) {
        if (!otherExtensionFrameRefusal(retry)) throw retry;
        if (reused) {
          reused = false;
          removed = await frameRemoval(tabId);
          continue;
        }
        throw removed.length > 0 ? otherExtensionFramesError(tabId) : unremovableFrameError();
      }
    }
  }
  // Another attach of this tab may have finished first; keep its number.
  if (!attachedDebuggerTabs.has(tabId)) attachedDebuggerTabs.set(tabId, ++lastAttachment);
  void recordLiveState();
}

/** Chrome refuses a second attach of this extension to a tab with "Another
 * debugger is already attached to the tab with id: N." */
function alreadyAttached(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.trim().startsWith("Another debugger is already attached to the tab")
  );
}

/** Chrome refuses to attach to a tab holding another extension's page with
 * "Cannot access a chrome-extension:// URL of different extension", and
 * refuses commands on such a tab the same way. Nothing else that mentions an
 * extension address (a refused navigation to one, say) is about a frame. */
function otherExtensionFrameRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message
      .trim()
      .startsWith("Cannot access a chrome-extension:// URL of different extension")
  );
}

function otherExtensionFramesError(tabId: number): BridgeCommandError {
  const names = [
    ...new Set((removedFrameExtensions.get(tabId) ?? []).map((id) => FRAME_EXTENSION_NAMES[id])),
  ].filter((name): name is string => name !== undefined);
  const culprit = names.length > 0 ? names.join(" and ") : "Another browser extension";
  return new BridgeCommandError(
    "tab_unavailable",
    `${culprit} keeps adding its own frame to this page (password managers do this for ` +
      `their inline menu), and Chrome does not let ${BRAND.product} control a tab while it ` +
      "has one. Turn off that extension's inline menu for this site, or use a managed browser",
  );
}

function unremovableFrameError(): BridgeCommandError {
  return new BridgeCommandError(
    "tab_unavailable",
    "This page holds another browser extension's page, which Chrome does not let " +
      `${BRAND.product} control a tab with, and it could not be removed. Turn off that ` +
      "extension for this site, or use a managed browser",
  );
}

/** Starts removing other extensions' frames from a tab Chrome stopped
 * debugging; an attach of that tab waits for it. */
function startFrameRemoval(tabId: number): void {
  void frameRemoval(tabId);
}

/** The tab's running removal of other extensions' frames, or a new one. */
function frameRemoval(tabId: number): Promise<readonly string[] | null> {
  const running = frameRemovals.get(tabId);
  if (running) return running;
  const removal: Promise<readonly string[] | null> = removeOtherExtensionFrames(tabId)
    .then((removed) => {
      // A tab closed meanwhile keeps nothing.
      if (frameRemovals.get(tabId) === removal)
        finishedFrameRemovals.set(tabId, { count: finishedFrameRemovalCount(tabId) + 1, removed });
      return removed;
    })
    .finally(() => {
      if (frameRemovals.get(tabId) === removal) frameRemovals.delete(tabId);
    });
  frameRemovals.set(tabId, removal);
  return removal;
}

function finishedFrameRemovalCount(tabId: number): number {
  return finishedFrameRemovals.get(tabId)?.count ?? 0;
}

/** Removes the frames behind a refusal of something sent once
 * `finishedBefore` removals of the tab had finished. A removal that finished
 * since then already handled them (`reused`); one still running is shared. */
async function frameRemovalSince(
  tabId: number,
  finishedBefore: number,
): Promise<{ removed: readonly string[] | null; reused: boolean }> {
  const finished = finishedFrameRemovals.get(tabId);
  if (finished && finished.count !== finishedBefore)
    return { removed: finished.removed, reused: true };
  return { removed: await frameRemoval(tabId), reused: false };
}

/** Removes frames showing other extensions' pages from every frame of a tab.
 * Returns those extensions' ids, or null once the tab has used up its recent
 * removals. */
async function removeOtherExtensionFrames(tabId: number): Promise<readonly string[] | null> {
  const now = Date.now();
  const recent = (frameRemovalTimes.get(tabId) ?? []).filter(
    (time) => now - time < FRAME_REMOVAL_WINDOW_MS,
  );
  frameRemovalTimes.set(tabId, recent);
  if (recent.length >= FRAME_REMOVAL_LIMIT) return null;
  const run = (target: chrome.scripting.InjectionTarget) =>
    chrome.scripting.executeScript({
      target,
      ...FRAME_REMOVAL_INJECTION,
      func: removeFramesOfOtherExtensions,
      args: [chrome.runtime.id],
    });
  let results: Awaited<ReturnType<typeof run>>;
  // Whether every frame Chrome lets this extension script ran the removal.
  let everyFrame = true;
  try {
    results = await withinFrameRemovalTimeout(run({ tabId, allFrames: true }));
  } catch (error) {
    // A page that does not answer is not asked again.
    if (error instanceof FrameRemovalTimeout) return [];
    everyFrame = false;
    try {
      results = await withinFrameRemovalTimeout(run({ tabId }));
    } catch {
      // A closed tab, a page Chrome does not let extensions script, or one
      // that does not answer.
      return [];
    }
  }
  const removed = [
    ...new Set(
      results.flatMap((result) =>
        Array.isArray(result.result)
          ? result.result.filter((id): id is string => typeof id === "string")
          : [],
      ),
    ),
  ];
  // Only a page whose other extensions' frames were not found by their
  // address is searched for ones created blank.
  let blankCreated: BlankCreatedFrames | null = null;
  if (removed.length === 0 && everyFrame) {
    try {
      blankCreated = await blankCreatedExtensionFrames(tabId);
    } catch {
      // A page that does not answer, or went away meanwhile.
    }
  }
  if (blankCreated !== null) {
    try {
      const removals = await withinFrameRemovalTimeout(
        chrome.scripting.executeScript({
          target: { tabId, frameIds: blankCreated.parentFrameIds },
          ...FRAME_REMOVAL_INJECTION,
          func: removeUnseenFrames,
          args: [blankCreated.token],
        }),
      );
      if (
        removals.some((removal) => typeof removal.result === "number" && removal.result > 0) &&
        !removed.includes(blankCreated.extensionId)
      )
        removed.push(blankCreated.extensionId);
    } catch {
      // The frames' page went away or stopped answering meanwhile.
    }
  }
  if (removed.length > 0) {
    // Only a removal that changed the page counts against its limit.
    recent.push(now);
    removedFrameExtensions.set(tabId, removed);
    console.warn(`removed other extensions' frames from tab ${tabId}: ${removed.join(", ")}`);
  }
  return removed;
}

class FrameRemovalTimeout extends Error {}

/** The script's results, or a FrameRemovalTimeout once the removal has run
 * for FRAME_REMOVAL_TIMEOUT_MS. */
async function withinFrameRemovalTimeout<T>(script: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      script,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new FrameRemovalTimeout()), FRAME_REMOVAL_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Runs in a page frame, in this extension's isolated world: removes elements
 * showing another extension's page, also inside closed shadow roots (where
 * password managers put their inline menus), and returns their addresses'
 * hosts: the extension's id, or a random one for a page served at a dynamic
 * address (use_dynamic_url, as Bitwarden's menu is). Self-contained, since
 * Chrome runs it from its source. */
function removeFramesOfOtherExtensions(ownId: string): string[] {
  const removed = new Set<string>();
  const shadowRootOf = (element: Element): ShadowRoot | null => {
    try {
      return chrome.dom.openOrClosedShadowRoot(element as HTMLElement) ?? null;
    } catch {
      return element.shadowRoot;
    }
  };
  const visit = (root: Document | ShadowRoot): void => {
    for (const element of Array.from(root.querySelectorAll("*"))) {
      const source =
        element instanceof HTMLIFrameElement ||
        element instanceof HTMLFrameElement ||
        element instanceof HTMLEmbedElement
          ? element.src
          : element instanceof HTMLObjectElement
            ? element.data
            : "";
      const id = /^chrome-extension:\/\/([^/?#]+)\//i.exec(source)?.[1]?.toLowerCase();
      if (id && id !== ownId) {
        removed.add(id);
        element.remove();
        continue;
      }
      const shadow = shadowRootOf(element);
      if (shadow) visit(shadow);
    }
  };
  visit(document);
  return [...removed];
}

type BlankCreatedFrames = {
  token: string;
  parentFrameIds: number[];
  // The extension whose page they hold, or "" when Chrome holds pages of
  // more than one.
  extensionId: string;
};

/**
 * An extension can load its page into a frame it created blank, so the
 * frame's address does not show it, and nothing tells this extension which
 * element holds it. It is found by what Chrome reports, never by a frame
 * merely not answering, which may be the page's own:
 * - Chrome reports most frames of the page to this extension
 *   (webNavigation.getAllFrames), but not one holding another extension's
 *   page, nor some of the page's own (a blob: page, or a data: page a frame
 *   created blank was pointed at by script). It lets this extension script
 *   every frame except those and pages it may not access (an error page, a
 *   site the person took its access from).
 * - Every frame that runs this extension's script says so to its parent, so
 *   a parent knows which of its frames (`unseen`) did not.
 * - Chrome's debugging targets list other extensions' pages, but across the
 *   whole browser: they do not say which tab holds them. So an unseen frame
 *   is taken for another extension's page only as the one place this tab can
 *   hold it: the tab has exactly one unseen frame, which holds no frames of
 *   its own; every frame Chrome reports ran the script (none can hide the
 *   page instead, or be among the unseen); every frame that ran it was
 *   heard and answered; Chrome reports no frame after the search that it did
 *   not report before (a frame the page added meanwhile may be unseen); the
 *   tab holds no other extension's page found by its address (which would
 *   account for the targets instead); and the targets hold at least one
 *   other extension's page.
 * Otherwise nothing found this way is removed. Returns the parents whose
 * unseen frames are other extensions', or null.
 */
async function blankCreatedExtensionFrames(tabId: number): Promise<BlankCreatedFrames | null> {
  const ownId = chrome.runtime.id;
  const extensionFrames = (await withinFrameRemovalTimeout(chrome.debugger.getTargets())).flatMap(
    (target) => {
      const id = /^chrome-extension:\/\/([^/?#]+)\//i.exec(target.url)?.[1]?.toLowerCase();
      return target.type === "other" && id && id !== ownId ? [id] : [];
    },
  );
  if (extensionFrames.length === 0) return null;
  const reported =
    (await withinFrameRemovalTimeout(chrome.webNavigation.getAllFrames({ tabId }))) ?? [];
  const token = crypto.randomUUID();
  const inEveryFrame = <Args extends unknown[], Result>(
    func: (...args: Args) => Result,
    args: Args,
  ) =>
    withinFrameRemovalTimeout(
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        ...FRAME_REMOVAL_INJECTION,
        func,
        args,
      }),
    );
  await inEveryFrame(listenForFrameAnnouncements, [token]);
  const announced = await inEveryFrame(announceFrame, [token]);
  const ran = new Set(announced.map((result) => result.frameId));
  const expected = announced.flatMap((result) =>
    result.frameId !== 0 && typeof result.result === "string" ? [result.result] : [],
  );
  let reports: { frameId: number; probe: UnseenFrames | null }[] = [];
  for (let round = 0; ; round++) {
    const results = await inEveryFrame(unseenFrames, [token]);
    const heard = new Set(results.flatMap((result) => result.result?.heard ?? []));
    reports = results.map((result) => ({ frameId: result.frameId, probe: result.result ?? null }));
    if (expected.every((announcement) => heard.has(announcement))) break;
    // A frame that ran the script but was not heard may be among the unseen.
    if (round >= 2) return null;
  }
  const reportedAfter =
    (await withinFrameRemovalTimeout(chrome.webNavigation.getAllFrames({ tabId }))) ?? [];
  const reportedBefore = new Set(reported.map((frame) => frame.frameId));
  if (reportedAfter.some((frame) => !reportedBefore.has(frame.frameId))) return null;
  // A reported frame the script did not run in may hold the other
  // extension's page instead, or be one of its parent's unseen frames.
  if (reported.some((frame) => frame.frameId !== 0 && !ran.has(frame.frameId))) return null;
  const probes = reports.map((report) => report.probe);
  if (probes.some((probe) => probe === null || probe.addressed > 0 || probe.nested)) return null;
  const holding = reports.filter((report) => (report.probe?.unseen ?? 0) > 0);
  if (holding.length !== 1 || holding[0]!.probe!.unseen !== 1) return null;
  const extensions = new Set(extensionFrames);
  return {
    token,
    parentFrameIds: holding.map((report) => report.frameId),
    extensionId: extensions.size === 1 ? [...extensions][0]! : "",
  };
}

type FrameProbe = { token: string; heard: Map<MessageEventSource, string> };

/** What unseenFrames finds in one frame. */
type UnseenFrames = {
  // Frames it cannot see into that did not announce themselves.
  unseen: number;
  // Whether one of them holds frames of its own.
  nested: boolean;
  // Frames whose address shows another extension's page.
  addressed: number;
  heard: string[];
};

/** Runs in every page frame, in this extension's isolated world: records
 * which of its frames say `token` to it (see blankCreatedExtensionFrames).
 * Self-contained, since Chrome runs it from its source. */
function listenForFrameAnnouncements(token: string): void {
  const scope = globalThis as typeof globalThis & { __frameProbe?: FrameProbe };
  if (!scope.__frameProbe) {
    const probe: FrameProbe = { token, heard: new Map() };
    scope.__frameProbe = probe;
    addEventListener(
      "message",
      (event) => {
        const data: unknown = event.data;
        if (
          event.source &&
          typeof data === "string" &&
          data.startsWith(`${probe.token}:`) &&
          data.length > probe.token.length + 1
        )
          probe.heard.set(event.source, data.slice(probe.token.length + 1));
      },
      true,
    );
  }
  scope.__frameProbe.token = token;
  scope.__frameProbe.heard.clear();
}

/** Runs in every page frame, in this extension's isolated world: says
 * `token` to its parent with a new announcement id, and returns that id.
 * Self-contained, since Chrome runs it from its source. */
function announceFrame(token: string): string | null {
  if (window === window.parent) return null;
  const announcement = crypto.randomUUID();
  window.parent.postMessage(`${token}:${announcement}`, "*");
  return announcement;
}

/** Runs in every page frame, in this extension's isolated world, after its
 * frames announced themselves: keeps the frames this extension cannot see
 * into (no readable document, created blank, so their address names no page)
 * that did not say `token`, and returns how many there are, whether any holds
 * frames of its own, how many frames show another extension's page by their
 * address, and the announcements heard. Self-contained, since Chrome runs it
 * from its source. */
async function unseenFrames(token: string): Promise<UnseenFrames | null> {
  const probe = (globalThis as typeof globalThis & { __frameProbe?: FrameProbe }).__frameProbe;
  if (!probe || probe.token !== token) return null;
  // Messages from frames in other processes arrive a moment later.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const shadowRootOf = (element: Element): ShadowRoot | null => {
    try {
      return chrome.dom.openOrClosedShadowRoot(element as HTMLElement) ?? null;
    } catch {
      return element.shadowRoot;
    }
  };
  const unseen: Element[] = [];
  let nested = false;
  let addressed = 0;
  const visit = (root: Document | ShadowRoot): void => {
    for (const element of Array.from(root.querySelectorAll("*"))) {
      const source =
        element instanceof HTMLIFrameElement ||
        element instanceof HTMLFrameElement ||
        element instanceof HTMLEmbedElement
          ? element.src
          : element instanceof HTMLObjectElement
            ? element.data
            : "";
      const id = /^chrome-extension:\/\/([^/?#]+)\//i.exec(source)?.[1]?.toLowerCase();
      if (id && id !== chrome.runtime.id) addressed += 1;
      if (
        (element instanceof HTMLIFrameElement || element instanceof HTMLFrameElement) &&
        /^(about:blank)?$/i.test((element.getAttribute("src") ?? "").trim()) &&
        element.contentWindow !== null &&
        element.contentDocument === null &&
        !probe.heard.has(element.contentWindow)
      ) {
        unseen.push(element);
        // A frame's count of its own frames is readable across origins.
        if (element.contentWindow.length > 0) nested = true;
      }
      const shadow = shadowRootOf(element);
      if (shadow) visit(shadow);
    }
  };
  visit(document);
  (globalThis as typeof globalThis & { __unseenFrames?: [string, Element[]] }).__unseenFrames = [
    token,
    unseen,
  ];
  return { unseen: unseen.length, nested, addressed, heard: [...probe.heard.values()] };
}

/** Runs in a page frame blankCreatedExtensionFrames found holding other
 * extensions' pages, in this extension's isolated world: removes the frames
 * unseenFrames kept for `token` and returns how many it removed.
 * Self-contained, since Chrome runs it from its source. */
function removeUnseenFrames(token: string): number {
  const kept = (globalThis as typeof globalThis & { __unseenFrames?: [string, Element[]] })
    .__unseenFrames;
  if (!kept || kept[0] !== token) return 0;
  let count = 0;
  for (const element of kept[1]) {
    if (!element.isConnected) continue;
    element.remove();
    count += 1;
  }
  return count;
}

/**
 * Chrome downloads a new extension version but installs it only when this
 * worker stops, and the native port keeps the worker running for as long as
 * Chrome does. Without this, a fix reaches the person's browser only after
 * they restart Chrome. Reloading ends this worker's debugger attachments, so
 * it waits until no agent is driving a tab: nothing attached, or no agent
 * command for UPDATE_IDLE_RELOAD_MS, and never during a command.
 */
// When the agent reports this extension as the outdated side, fetch the
// update now instead of waiting for Chrome's periodic check. An available
// update raises onUpdateAvailable, and with no agent connected nothing is
// attached, so it applies at once.
function requestExtensionUpdate(): void {
  const now = Date.now();
  if (now - lastUpdateCheckAtMs < UPDATE_CHECK_INTERVAL_MS) return;
  lastUpdateCheckAtMs = now;
  void chrome.runtime.requestUpdateCheck?.().catch(() => undefined);
}

function maybeApplyUpdate(): void {
  // Until a new worker has taken over the attachments it inherited, it cannot
  // tell whether an agent is still driving a tab.
  if (!updatePending || commandsInFlight > 0 || currentStateGeneration === null) return;
  const idleMs = Date.now() - lastAgentCommandAtMs;
  if (attachedDebuggerTabs.size === 0 || idleMs >= UPDATE_IDLE_RELOAD_MS) {
    chrome.runtime.reload();
    return;
  }
  if (updateTimer !== null) return;
  updateTimer = setTimeout(
    () => {
      updateTimer = null;
      maybeApplyUpdate();
    },
    Math.max(1_000, UPDATE_IDLE_RELOAD_MS - idleMs),
  );
}

function numericTabId(value: string): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new BridgeCommandError("invalid_request", "browser tab id is invalid");
  }
  return id;
}

function assertAllowedDebuggerMethod(method: string): void {
  if (!isAllowedDebuggerMethod(method)) {
    throw new BridgeCommandError(
      "invalid_request",
      "debugger method is outside the browser driver surface",
    );
  }
}

class BridgeCommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

function bridgeCommandFailure(error: unknown): NonNullable<ExtensionCommandResult["error"]> {
  if (error instanceof BridgeCommandError) {
    return {
      code: error.code,
      message: boundedErrorMessage(error.message),
      retryable: error.retryable,
    };
  }
  return {
    code: "driver_failed",
    message: boundedErrorMessage(error instanceof Error ? error.message : "Chrome command failed"),
    retryable: false,
  };
}

function boundedErrorMessage(value: string): string {
  const normalized = value.trim();
  return (normalized || "Chrome command failed").slice(0, 8_192);
}

function scheduleInventory(): void {
  if (inventoryTimer) clearTimeout(inventoryTimer);
  inventoryTimer = setTimeout(() => {
    inventoryTimer = null;
    void sendInventory();
  }, INVENTORY_DEBOUNCE_MS);
}

function sendInventory(): Promise<void> {
  // One ordered publication stream keeps storage-backed revisions unique and
  // prevents an older tab/label snapshot from overtaking a newer one.
  const publication = inventoryPublication.then(publishInventory);
  inventoryPublication = publication.catch(() => undefined);
  return publication;
}

async function publishInventory(): Promise<void> {
  const port = nativePort;
  const generation = connectionGeneration;
  const state = await storedState();
  if (!port || !generation || readyGeneration !== generation) return;
  const message: ExtensionInventory = {
    type: "inventory",
    deviceId: state.deviceId,
    connectionGeneration: generation,
    inventoryRevision: await nextInventoryRevision(),
    profile: { profileLabel: state.profileLabel },
    tabs: await tabs(),
  };
  if (nativePort === port && connectionGeneration === generation) port.postMessage(message);
}

async function setBadge(connected: boolean): Promise<void> {
  await chrome.action.setBadgeText({ text: connected ? "" : "!" });
  if (!connected) await chrome.action.setBadgeBackgroundColor({ color: "#ef4444" });
  await chrome.action.setTitle({
    title: `${BRAND.name} · ${connected ? "Connected" : "Runner unavailable"}`,
  });
}

chrome.debugger.onEvent.addListener((source, method, params = {}) => {
  if (source.tabId === undefined || !attachedDebuggerTabs.has(source.tabId)) return;
  appendDebuggerEvent({
    tabId: String(source.tabId),
    sessionId: debuggerSessionId(source),
    method,
    params: boundedDebuggerParams(params),
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  const attachment = attachedDebuggerTabs.get(source.tabId);
  if (attachment === undefined) return;
  attachedDebuggerTabs.delete(source.tabId);
  void recordLiveState();
  tabGroup?.release(source.tabId);
  tabIcon?.release(source.tabId);
  appendDebuggerEvent({
    tabId: String(source.tabId),
    sessionId: null,
    method: "OpenGeni.debuggerDetached",
    params: { reason, attachment },
  });
  // Chrome reports a tab it stopped debugging because another extension
  // added a frame as closed, though it stays open. Remove such frames, so
  // the agent's next attach works.
  if (reason === "target_closed") startFrameRemoval(source.tabId);
  maybeApplyUpdate();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (agentCreatedTabs.delete(tabId)) void recordLiveState();
  void tabGroup?.closed(tabId);
  tabIcon?.closed(tabId);
  frameRemovalTimes.delete(tabId);
  frameRemovals.delete(tabId);
  finishedFrameRemovals.delete(tabId);
  removedFrameExtensions.delete(tabId);
  appendDebuggerEvent({
    tabId: String(tabId),
    sessionId: null,
    method: "Target.targetDestroyed",
    params: { targetId: String(tabId) },
  });
});

// A new page in a controlled tab gets the cursor again.
chrome.webNavigation?.onCommitted?.addListener(({ tabId, frameId, transitionQualifiers }) => {
  if (frameId === 0) void tabIcon?.navigated(tabId, transitionQualifiers.includes("forward_back"));
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  // A tab the person takes out of the group stays out until control ends.
  if (change.groupId !== undefined) void tabGroup?.groupChanged(tabId);
  // A page Chrome showed without a new commit (a prerendered one) gets the
  // cursor too; marking a marked page changes nothing.
  if (change.status === "complete") void tabIcon?.navigated(tabId);
});

// Chrome puts a tab opened from a controlled tab in the group.
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id !== undefined) tabGroup?.opened(tab.id);
});

// A group Chrome opens again (restoring a session, or the person opening it
// from their saved groups) that holds no controlled tab is dissolved. Chrome
// exposes tabGroups only while the person allows it, and a new object each
// time they allow it again, so this listens on each one it gets.
const groupAppeared = (group: chrome.tabGroups.TabGroup) => tabGroup?.appeared(group);
function followTabGroups(): void {
  const groups = chrome.tabGroups;
  if (!groups?.onCreated || groups.onCreated.hasListener?.(groupAppeared)) return;
  groups.onCreated.addListener(groupAppeared);
  groups.onUpdated?.addListener(groupAppeared);
}
followTabGroups();

// The person allowed or removed tab groups, in the menu or on chrome://extensions.
const followTabGroupChange = () => {
  if (controlledTabsResumed) void followTabGroupPermission();
};
chrome.permissions?.onAdded?.addListener(followTabGroupChange);
chrome.permissions?.onRemoved?.addListener(followTabGroupChange);

function appendDebuggerEvent(event: Omit<BridgeDebuggerEvent, "sequence">): void {
  debuggerSequence = debuggerSequence >= Number.MAX_SAFE_INTEGER ? 1 : debuggerSequence + 1;
  if (debuggerSequence === 1) debuggerEvents.length = 0;
  debuggerEvents.push({ sequence: debuggerSequence, ...event });
  if (debuggerEvents.length > MAX_DEBUGGER_EVENTS) {
    debuggerEvents.splice(0, debuggerEvents.length - MAX_DEBUGGER_EVENTS);
  }
}

function boundedDebuggerParams(params: object): Record<string, unknown> {
  const value = params as Record<string, unknown>;
  try {
    if (new TextEncoder().encode(JSON.stringify(value)).byteLength <= MAX_DEBUGGER_EVENT_BYTES) {
      return value;
    }
  } catch {
    // Fall through to an explicit truncation marker.
  }
  return { opengeniTruncated: true };
}

function debuggerSessionId(source: chrome.debugger.Debuggee): string | null {
  const value = (source as chrome.debugger.Debuggee & { sessionId?: unknown }).sessionId;
  return typeof value === "string" && value.length <= 512 ? value : null;
}

for (const event of [
  chrome.tabs.onCreated,
  chrome.tabs.onUpdated,
  chrome.tabs.onRemoved,
  chrome.tabs.onMoved,
  chrome.tabs.onAttached,
  chrome.tabs.onDetached,
  chrome.tabs.onActivated,
  chrome.tabs.onReplaced,
]) {
  event.addListener(scheduleInventory as never);
}

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (!message || typeof message !== "object" || !("type" in message)) return false;
  const typed = message as {
    type: string;
    profileLabel?: unknown;
    pattern?: unknown;
    permission?: unknown;
  };
  if (typed.type === "status") {
    const connected = nativePort !== null && readyGeneration === connectionGeneration;
    const status = connected
      ? null
      : agentStatus(lastError ? { error: lastError, everConnected, refusal: lastRefusal } : null);
    respond({
      connected,
      deviceId: currentDeviceId,
      connectionGeneration,
      profileLabel: currentProfileLabel,
      error: lastError,
      title: status?.title ?? null,
      detail: status?.detail ?? null,
    });
    return false;
  }
  if (typed.type === "set_profile_label") {
    const profileLabel = normalizeProfileLabel(
      typeof typed.profileLabel === "string" ? typed.profileLabel : null,
    );
    void chrome.storage.local.set({ profileLabel }).then(() => {
      currentProfileLabel = profileLabel;
      // A label is inventory metadata, not a new connection authority. Keep
      // active debuggers and pending command replies on the same native port.
      void sendInventory();
      respond({ saved: true, profileLabel });
    });
    return true;
  }
  // The popup and the site permissions page, never a page script.
  if (!sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
  const answer = (work: Promise<unknown>) => {
    void work.then(respond, (error: unknown) =>
      respond({ error: error instanceof Error ? error.message : String(error) }),
    );
    return true;
  };
  switch (typed.type) {
    case "site_permissions":
      return answer(sitePermissionsState());
    case "remove_site_permission":
      if (typeof typed.pattern !== "string" || !isSitePermission(typed.permission)) return false;
      return answer(removeSitePermission(typed.pattern, typed.permission));
    case "turn_off_site_permissions":
      return answer(turnOffSitePermissions());
    case "open_site_permissions":
      return answer(openSitePermissionsPage({ bringForward: true }).then(() => ({ opened: true })));
  }
  return false;
});

chrome.runtime.onUpdateAvailable?.addListener(() => {
  updatePending = true;
  maybeApplyUpdate();
});
chrome.runtime.onInstalled.addListener(() => void connect());
chrome.runtime.onStartup.addListener(() => void connect());
// Chrome stops an idle service worker, and a stopped worker's reconnect timer
// dies with it. Without a wake-up, a dropped agent connection stays down until
// the person happens to touch a tab. An alarm restarts a stopped worker, and
// its handler reconnects when nothing is connected.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM && !nativePort) void connect();
});
void chrome.alarms
  .create(RECONNECT_ALARM, { periodInMinutes: RECONNECT_ALARM_PERIOD_MINUTES })
  .catch(() => undefined);
void connect();
