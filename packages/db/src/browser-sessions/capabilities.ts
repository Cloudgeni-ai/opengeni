import { BrowserSessionCapabilities } from "@opengeni/contracts";

export const CONSISTENT_READ = {
  isolationLevel: "repeatable read",
  accessMode: "read only",
} as const;

export const MANAGED_BROWSER_SESSION_CAPABILITIES = BrowserSessionCapabilities.parse({
  semanticObservation: true,
  screenshots: true,
  liveFrames: true,
  humanInput: true,
  tabs: true,
  downloads: true,
  uploads: true,
  clipboard: true,
  permissions: true,
  diagnostics: true,
  rawCdp: false,
  linkedComputer: false,
  privateCheckpoint: true,
  identityPublication: true,
  parallelTargets: true,
});

export const EPHEMERAL_BROWSER_SESSION_CAPABILITIES = BrowserSessionCapabilities.parse({
  ...MANAGED_BROWSER_SESSION_CAPABILITIES,
  privateCheckpoint: false,
  identityPublication: false,
  linkedComputer: false,
});

export const ATTACHED_BROWSER_SESSION_CAPABILITIES = BrowserSessionCapabilities.parse({
  semanticObservation: true,
  screenshots: true,
  liveFrames: true,
  humanInput: true,
  tabs: true,
  downloads: false,
  uploads: false,
  clipboard: true,
  permissions: false,
  diagnostics: true,
  rawCdp: false,
  linkedComputer: false,
  privateCheckpoint: false,
  identityPublication: false,
  parallelTargets: true,
});

/** Remote Chromium controlled through the same native CDP driver. Files and
 * portable profile state remain false because their bytes live on another host. */
export const EXTERNAL_BROWSER_SESSION_CAPABILITIES = BrowserSessionCapabilities.parse({
  semanticObservation: true,
  screenshots: true,
  liveFrames: true,
  humanInput: true,
  tabs: true,
  downloads: false,
  uploads: false,
  clipboard: true,
  permissions: true,
  diagnostics: true,
  rawCdp: false,
  linkedComputer: false,
  privateCheckpoint: false,
  identityPublication: false,
  parallelTargets: true,
});

/** Measured against Lightpanda 0.3.5. Unsupported Chromium-only affordances
 * remain false instead of being emulated or silently routed elsewhere. */
export const LIGHTPANDA_BROWSER_SESSION_CAPABILITIES = BrowserSessionCapabilities.parse({
  semanticObservation: true,
  screenshots: false,
  liveFrames: false,
  humanInput: false,
  tabs: false,
  downloads: false,
  uploads: true,
  clipboard: false,
  permissions: false,
  diagnostics: true,
  rawCdp: false,
  linkedComputer: false,
  privateCheckpoint: false,
  identityPublication: false,
  parallelTargets: false,
});

export class BrowserSessionNotFoundError extends Error {
  readonly name = "BrowserSessionNotFoundError";
}

export class BrowserSessionOperationConflictError extends Error {
  readonly name = "BrowserSessionOperationConflictError";
}

export class BrowserSessionStateError extends Error {
  readonly name = "BrowserSessionStateError";
  /** Short code for logs and metrics; the caller only sees the message. */
  readonly rejectionReason: string | undefined;

  constructor(message: string, options: ErrorOptions & { rejectionReason?: string } = {}) {
    super(message, options);
    this.rejectionReason = options.rejectionReason;
  }
}

/** A capacity save's candidate no longer qualifies; nothing was written. */
export class BrowserCapacitySuspendClaimRejectedError extends Error {
  readonly name = "BrowserCapacitySuspendClaimRejectedError";
}
