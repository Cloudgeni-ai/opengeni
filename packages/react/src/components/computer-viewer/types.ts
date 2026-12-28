import type { ChatClient } from "@opengeni/sdk";
import type { ComputerFrame } from "@opengeni/sdk/interaction";
import type { ReactNode } from "react";
import type { ComputerFrameWebSocketFactory } from "../../hooks/use-computer-frame-stream";
import type { EmbeddedComputerInteractionClientOverride } from "../../session-context";

export type ComputerViewerNotification = { kind: "error" | "info"; message: string };

export type ComputerViewerProps = EmbeddedComputerInteractionClientOverride<ChatClient> & {
  /** Selected Opengeni agent/session. Peer ComputerSessions remain visible. */
  sessionId: string;
  enabled?: boolean | undefined;
  className?: string | undefined;
  onNotify?: ((notification: ComputerViewerNotification) => void) | undefined;
  /** Tests/demos only. Production uses the browser's native WebSocket. */
  webSocketFactory?: ComputerFrameWebSocketFactory | undefined;
  renderEmpty?: ((create: () => void, creating: boolean) => ReactNode) | undefined;
  /** Host navigation request for one exact ComputerSession. */
  requestedComputerSessionId?: string | null | undefined;
  requestedComputerRequestId?: string | number | null | undefined;
  /** Restore and report the Desktop session selected in this task's dock. */
  initialComputerSessionId?: string | null | undefined;
  onComputerSessionIdChange?: ((computerSessionId: string | null) => void) | undefined;
};

export type ComputerSelection = { sessionId: string; pinned: boolean } | null;

export type PointerStart = { x: number; y: number; pointerId: number; frame: ComputerFrame };
