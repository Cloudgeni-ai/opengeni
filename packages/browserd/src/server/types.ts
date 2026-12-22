import type { Socket } from "node:net";
import type { ComputerFrameStreamOptions, ComputerFrameSubscription } from "../computer-media";
import type { ComputerSessionReference, ComputerSupervisor } from "../computer-supervisor";
import type { BrowserFrameStreamOptions, BrowserFrameSubscription } from "../media";
import type { RfbClientFilter } from "../rfb-client-filter";
import type { BrowserSessionReference } from "../supervisor/types";
import type { BrowserSupervisor } from "../supervisor";

export type ViewGrant = {
  id: string;
  digest: Buffer;
  expiresAt: string;
  expiresAtMs: number;
};

export type ComputerRfbScope = {
  targetId: string;
  targetGeneration: string;
  inputAllowed: boolean;
};

type ComputerViewGrant = ViewGrant & { rfbScope: ComputerRfbScope | null };

export type SessionAuthority = BrowserSessionReference & {
  tokenGeneration: number;
  controlDigest: Buffer;
  viewDigest: Buffer;
  viewGrants: Map<string, ViewGrant>;
};

export type SessionAuthorization =
  | { authority: SessionAuthority; kind: "session" }
  | { authority: SessionAuthority; kind: "grant"; grant: ViewGrant };

type BrowserSocketData = {
  kind: "browser";
  reference: BrowserSessionReference;
  authorization:
    | { kind: "session"; tokenGeneration: number }
    | { kind: "grant"; grantId: string; expiresAtMs: number };
  targetId: string;
  options: BrowserFrameStreamOptions;
  subscription: BrowserFrameSubscription | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  openedAt: number;
  framesSent: number;
  lastSentAt: number | null;
};

export type ComputerSessionAuthority = ComputerSessionReference & {
  tokenGeneration: number;
  controlDigest: Buffer;
  viewDigest: Buffer;
  viewGrants: Map<string, ComputerViewGrant>;
};

export type ComputerSessionAuthorization =
  | { authority: ComputerSessionAuthority; kind: "session" }
  | { authority: ComputerSessionAuthority; kind: "grant"; grant: ComputerViewGrant };

type ComputerSocketData = {
  kind: "computer";
  reference: ComputerSessionReference;
  authorization:
    | { kind: "session"; tokenGeneration: number }
    | { kind: "grant"; grantId: string; expiresAtMs: number };
  targetId: string;
  options: ComputerFrameStreamOptions;
  subscription: ComputerFrameSubscription | null;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
};

type ComputerRfbSocketData = {
  kind: "computer_rfb";
  reference: ComputerSessionReference;
  authorization:
    | { kind: "session"; tokenGeneration: number }
    | { kind: "grant"; grantId: string; expiresAtMs: number };
  targetId: string;
  targetGeneration: string;
  inputAllowed: boolean;
  filter: RfbClientFilter;
  incoming: Promise<void>;
  incomingBytes: number;
  rfbPort: number;
  upstream: Socket | null;
  pending: Uint8Array[];
  pendingBytes: number;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
};

export type InteractionSocketData = BrowserSocketData | ComputerSocketData | ComputerRfbSocketData;

export type BrowserServer = ReturnType<typeof Bun.serve<InteractionSocketData>>;

export type BrowserSocket = Bun.ServerWebSocket<InteractionSocketData>;

export type BrowserControlServerOptions = {
  supervisor: BrowserSupervisor;
  computerSupervisor?: ComputerSupervisor;
  adminToken: string;
  hostname?: string;
  port?: number;
  allowedOrigins?: readonly string[];
  browserExecutablePath?: string;
  closeSupervisorOnStop?: boolean;
  onUnexpectedError?: (error: unknown, context: ControllerFailureContext) => void;
};

export type ControllerFailureContext = {
  method: string;
  pathname: string;
  /** `driver_failed`: a driver failure with a code-written message, including
   * any failure of a read route's driver call; `unexpected`: any other error,
   * whose message can be any text. */
  kind: "unexpected" | "driver_failed";
};
