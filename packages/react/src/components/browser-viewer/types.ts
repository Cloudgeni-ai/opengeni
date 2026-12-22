import type { ChatClient } from "@opengeni/sdk";
import type {
  AttachedBrowserDevice,
  BrowserDiagnosticBatch,
  ComputerSession,
  InteractionPlacement,
} from "@opengeni/sdk/interaction";
import type { ReactNode } from "react";
import type { BrowserFrameWebSocketFactory } from "../../hooks/use-browser-frame-stream";
import type { EmbeddedBrowserInteractionClientOverride } from "../../session-context";
import type { BrowserFrame } from "./address-bar";

/** Auto-ending a lost attached-device browser: bounded retries for transient failures only. */
const STALE_BROWSER_END_MAX_ATTEMPTS = 3;

const STALE_BROWSER_END_RETRY_BASE_MS = 5_000;

/**
 * Delay before retrying an automatic end of a lost attached-device browser, or null to stop.
 * A refusal (4xx, e.g. 409 when the server will not end it) is never retried: re-sending it on
 * every registry refresh looped about one request per second on prod.
 */
export function staleBrowserEndRetryDelayMs(cause: unknown, failedAttempts: number): number | null {
  const status = (cause as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status >= 400 && status < 500) return null;
  if (failedAttempts >= STALE_BROWSER_END_MAX_ATTEMPTS) return null;
  return STALE_BROWSER_END_RETRY_BASE_MS * 2 ** (failedAttempts - 1);
}

export type BrowserViewerNotification = {
  kind: "error" | "info";
  message: string;
};

export type BrowserViewerProps = EmbeddedBrowserInteractionClientOverride<ChatClient> & {
  /** The selected Opengeni agent/session. Peer BrowserSessions stay discoverable. */
  sessionId: string;
  enabled?: boolean | undefined;
  /** Whether the Browser tab is selected. Keeps the mounted media stream warm
   * while pausing semantic reads behind other dock tabs. */
  active?: boolean | undefined;
  /** Hide workspace browser switching, browser/profile creation and diagnostics.
   * Keeps the current chat's tabs, address, live view, input and interventions. Defaults to true. */
  showAdvancedControls?: boolean | undefined;
  /** Fit a managed Chromium page to this panel unless the tab was explicitly resized.
   * Changes the real layout and agent screenshots. Defaults to scaling the frame. */
  fitViewport?: boolean | undefined;
  className?: string | undefined;
  /** Host actions at the end of the tab row, such as buttons that widen or hide
   * the panel. Shown in every state, including loading and errors. */
  toolbarEnd?: ReactNode | undefined;
  /** A short hint shown quietly over the live page while the pointer is on it,
   * until the person first clicks or types there (for example how to take over). */
  pageHint?: string | undefined;
  onNotify?: ((notification: BrowserViewerNotification) => void) | undefined;
  /** Tests/demos only. Production uses the browser's native WebSocket. */
  webSocketFactory?: BrowserFrameWebSocketFactory | undefined;
  renderEmpty?: ((create: () => void, creating: boolean) => ReactNode) | undefined;
  /** Optional host capability for placing a human-created headed browser inside
   * an exact ComputerSession. Browser-only embedders still create a headed
   * browser; they simply omit the linked desktop resource. */
  createLinkedComputer?:
    | ((
        name: string,
        placement?: InteractionPlacement,
      ) => Promise<Pick<ComputerSession, "id" | "placement">>)
    | undefined;
  /** Navigate to the exact linked ComputerSession; never a lookalike desktop. */
  onOpenComputer?: ((computerSessionId: string) => void) | undefined;
  /** Restore and report the BrowserSession selected in this task's dock. */
  initialBrowserSessionId?: string | null | undefined;
  onBrowserSessionIdChange?: ((browserSessionId: string | null) => void) | undefined;
  /** Host-owned install/setup surface for attaching an existing Chrome profile.
   * The machine bridge remains discoverable even when this URL is omitted. */
  browserExtensionSetupUrl?: string | undefined;
};

export type BrowserSelection = { sessionId: string; pinned: boolean } | null;

export type BrowserLaunchChoice =
  | { kind: "clean" }
  | { kind: "profile"; identityId: string; baseRevisionId?: string }
  | { kind: "attached"; device: AttachedBrowserDevice };

// ArrayBuffer is opaque to React development prop diagnostics; a Uint8Array
// exposes every image byte as an enumerable property retained in timing entries.
export type BrowserViewportFrame = Omit<BrowserFrame, "data"> & { data: ArrayBuffer };

export type PointerStart = {
  x: number;
  y: number;
  pointerId: number;
  frame: BrowserViewportFrame;
};

export type BrowserResumeAttempt = {
  operationId: string;
  running: boolean;
  terminal: boolean;
  error: Error | null;
};

export type BrowserDiagnosticsView = {
  browserSessionId: string;
  targetId: string;
  loading: boolean;
  batch: BrowserDiagnosticBatch | null;
  error: Error | null;
};
