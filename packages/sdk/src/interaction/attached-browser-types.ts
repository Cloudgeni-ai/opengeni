export type AttachedBrowserDeviceCapabilities = {
  tabInventory: boolean;
  debuggerAttachment: boolean;
  semanticObservation: boolean;
  screenshots: boolean;
  liveFrames: boolean;
  humanInput: boolean;
  diagnostics: boolean;
  rawCdp: boolean;
  linkedComputer: boolean;
};

/** One live browser-profile endpoint on an enrolled machine. Saved, reusable
 *  login state is represented separately by BrowserIdentity. */
export type AttachedBrowserDevice = {
  id: string;
  accountId: string;
  workspaceId: string;
  enrollmentId: string;
  name: string;
  profileLabel: string | null;
  browserName: string;
  browserVersion: string;
  extensionVersion: string;
  platform: "linux" | "macos" | "windows";
  architecture: "x64" | "arm64";
  state: "connected" | "disconnected";
  connectionGeneration: string;
  inventoryRevision: number;
  tabCount: number;
  capabilities: AttachedBrowserDeviceCapabilities;
  lastSeenAt: string;
  disconnectedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AttachedBrowserBridge = {
  enrollmentId: string;
  /** The Connected Machine this bridge runs on; null when unknown. */
  sandboxId: string | null;
  /** That machine's plain name; null when unknown. */
  machineName: string | null;
  state: "online" | "offline";
  bridgeGeneration: string;
  inventoryRevision: number;
  connectedProfileCount: number;
  lastSeenAt: string;
};

export type AttachedBrowserDeviceListResponse = {
  revision: number;
  bridges: AttachedBrowserBridge[];
  devices: AttachedBrowserDevice[];
};
