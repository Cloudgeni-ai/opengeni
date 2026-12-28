// Mirror of `@opengeni/contracts` SandboxBackend (13 values; every member is
// additive at the end). 3-way enum parity is pinned by
// `test/contract-parity.test.ts`.
export type SandboxBackend =
  | "docker"
  | "modal"
  | "local"
  | "none"
  | "daytona"
  | "runloop"
  | "e2b"
  | "blaxel"
  | "cloudflare"
  | "vercel"
  | "selfhosted"
  | "opensandbox"
  | "compute";

// Mirror of `@opengeni/contracts` SandboxOs. Only "linux" is reachable in v1.
export type SandboxOs = "linux" | "macos" | "windows";

// Mirror of `@opengeni/contracts` SandboxCapabilityName.
export type SandboxCapabilityName =
  | "FileSystem"
  | "Terminal"
  | "Git"
  | "DesktopStream"
  | "Recording";

// Mirror of `@opengeni/contracts` CapabilityUnavailableReason.
export type CapabilityUnavailableReason =
  | "backend_unsupported"
  | "os_unsupported"
  | "not_provisioned"
  | "disabled_by_policy"
  | "lease_cold"
  | "tier_headless"
  // selfhosted (bring-your-own-compute) negotiation states:
  | "agent_offline"
  | "agent_reconnecting"
  | "consent_required"
  | "display_unavailable";

// Mirror of `@opengeni/contracts` SessionCapabilities (the negotiated handshake
// document). The descriptor table itself is NOT mirrored — it lives in
// contracts (P0.1) and is consumed by the SDK config in a later PR.
export type SessionCapabilities = {
  sessionId: string;
  backend: SandboxBackend;
  os: SandboxOs;
  liveness: "cold" | "warming" | "warm" | "draining";
  leaseEpoch: number;
  workspaceGeneration: number | null;
  archiveGeneration: number | null;
  archiveComplete: boolean;
  viewerHeartbeatIntervalMs: number;
  FileSystem: {
    available: boolean;
    readOnly: boolean;
    root: string;
    pathSep: "/" | "\\";
    treeMode: "lazy" | "snapshot";
    reason: CapabilityUnavailableReason | null;
  };
  Terminal: {
    transport: "sse-events" | "pty-ws" | "relay-pty" | null;
    ptyCapable: boolean;
    shell: string;
    url: string | null;
    token: string | null;
    expiresAt: string | null;
    reason: CapabilityUnavailableReason | null;
  };
  Git: {
    available: boolean;
    repos: string[];
    reason: CapabilityUnavailableReason | null;
  };
  DesktopStream: {
    // "relay-frames" + "frames": the selfhosted framebuffer stream — PNG-per-frame
    // protobuf datagrams over the relay, painted by a canvas client (NOT RFB).
    transport: "vnc-ws" | "rdp-ws" | "webrtc" | "relay-frames" | null;
    client: "novnc" | "web-rdp" | "frames" | null;
    mode: "read-only" | "interactive";
    url: string | null;
    token: string | null;
    expiresAt: string | null;
    resolution: [number, number];
    unredacted: boolean;
    requiresAcknowledgment: boolean;
    acknowledged: boolean;
    // Shared-exposure disclosure (addendum E.1): `shared` when the group has >1
    // session; `sharedSessionIds` lists the OTHER sessions' ids ONLY (never their
    // conversation/metadata).
    shared: boolean;
    sharedSessionIds: string[];
    reason: CapabilityUnavailableReason | null;
  };
  Recording: {
    available: boolean;
    modes: ("manual" | "on-turn" | "on-verify")[];
    codecs: ("h264-mp4" | "vp9-webm")[];
    reason: CapabilityUnavailableReason | null;
  };
  /** @deprecated Use the managed ComputerSession interaction tools. */
  ComputerUse: {
    available: boolean;
    readOnly: boolean;
    reason: CapabilityUnavailableReason | null;
  };
  negotiatedAt: string;
};

// Convenience aliases for the per-surface cells of `SessionCapabilities`, so the
// client hooks/components can take a single cell without restating the inline
// shape. These are exact structural views of the cells above.
export type FileSystemCapability = SessionCapabilities["FileSystem"];

export type TerminalCapability = SessionCapabilities["Terminal"];

export type GitCapability = SessionCapabilities["Git"];

export type DesktopStreamCapability = SessionCapabilities["DesktopStream"];

export type RecordingCapability = SessionCapabilities["Recording"];

/** @deprecated Use the managed ComputerSession interaction tools. */
export type ComputerUseCapability = SessionCapabilities["ComputerUse"];

// ── Stream-surfacing client surface (Phase 5) ───────────────────────────────
// Mirrors of the contracts viewer-attach / acknowledge / heartbeat shapes that
// the capability-gated client (`@opengeni/react`) drives. The desktop pixel
// plane rides Channel B (direct-to-provider noVNC); the structured terminal/
// files/git surfaces ride Channel A (the existing event spine + the synchronous
// fs/git/terminal point queries above). These are TYPES only, so ordinary SDK
// entries do not reach the contracts runtime; the contract-parity test pins them.

// Mirror of `@opengeni/contracts` StreamUrlRotatedPayload — the Channel-A event
// the client folds in to hot-swap its noVNC socket on a box rollover, fenced on
// leaseEpoch.
export type StreamUrlRotatedPayload = {
  url: string;
  token: string | null;
  expiresAt: string | null;
  leaseEpoch: number;
  transport: "vnc-ws";
  viewerId: string | null;
};

export type StreamOpenedPayload = {
  viewerId: string;
  shared: boolean;
  viewerCount: number;
};

export type StreamClosedPayload = {
  viewerId: string;
  reason: "client-disconnect" | "reaped" | "revoked" | "box-rollover";
  viewerCount: number;
};

export type StreamRevokedPayload = {
  viewerId: string | null;
  reason: "grant-revoked" | "session-failed" | "admin";
};

// Mirror of `@opengeni/contracts` AttachViewerRequest. Omitting `viewerId` mints
// a fresh holder id (returned on the response, carried through heartbeat/detach).
// Plane flags are exact: credentials are minted only for the requested live
// surfaces and each surface enforces its own permission. An omitted plane set is
// retained as the legacy terminal-only request; current clients send all flags.
export type AttachViewerRequest = {
  viewerId?: string | undefined;
  desktop?: boolean | undefined;
  terminal?: boolean | undefined;
  files?: boolean | undefined;
  /** How long ago the person last interacted with the page; omit when
   * unknown. */
  lastInteractionAgeMs?: number | undefined;
  /** The client renews its relay streams (`relay-pty`, `relay-frames`): before a
   * stream token expires it asks for a new one (`renewViewerStreams`) and presents
   * it on the open connection. The relay then ends a connection whose token was not
   * renewed. Leave it out when the client does not do this. */
  renewsStreamTokens?: boolean | undefined;
};

// Mirror of `@opengeni/contracts` ViewerHolder + the P4.2 desktop-stream fields
// the POST /viewers handler folds in when the pixel plane is minted in-process.
export type ViewerHolder = {
  viewerId: string;
  sandboxGroupId: string;
  liveness: "cold" | "warming" | "warm" | "draining";
  leaseEpoch: number;
  workspaceGeneration: number | null;
  archiveGeneration: number | null;
  archiveComplete: boolean;
  viewerHeartbeatIntervalMs: number;
  dataPlaneUrl: string | null;
  /** How long the viewer may go without reporting interaction on its
   * heartbeat before a box held only by viewers may be drained. Null when the
   * idle drain is disabled; absent from older servers. */
  viewerIdleDrainMs?: number | null | undefined;
};

export type AttachViewerResponse = ViewerHolder & {
  // The scoped desktop-stream address minted for THIS holder (P4.2). Null when
  // the deployment is headless / desktop is disabled / the mint degraded —
  // the client then falls back to the Channel-A surfaces only.
  streamToken: string | null;
  streamExpiresAt: string | null;
  resolution: [number, number] | null;
  transport: "vnc-ws" | "relay-frames" | null;
  client: "novnc" | "frames" | null;
  // The scoped ttyd PTY-over-websocket address minted for THIS holder — the REAL
  // interactive terminal, symmetric with the desktop pixel plane (same Modal
  // tunnel, same scoped stream token). Populated on a warm box; null when the
  // terminal mint degraded (headless / no secret / tunnel failure), in which case
  // the client falls back to the Channel-A read-only command-output firehose.
  // `terminalTransport` is "pty-ws" iff a live `terminalUrl` was minted.
  terminalUrl: string | null;
  terminalToken: string | null;
  terminalExpiresAt: string | null;
  terminalTransport: "pty-ws" | "relay-pty" | null;
};

// Mirror of `@opengeni/contracts` RenewViewerStreamsRequest/Response.
/** The tokens the viewer holds for its open relay streams; at least one. */
export type RenewViewerStreamsRequest = {
  /** The desktop stream's token. */
  streamToken?: string | undefined;
  terminalToken?: string | undefined;
};

/** New tokens for the same streams; null for a stream the request did not name. */
export type RenewViewerStreamsResponse = {
  streamToken: string | null;
  streamExpiresAt: string | null;
  terminalToken: string | null;
  terminalExpiresAt: string | null;
};

// Mirror of `@opengeni/contracts` AcknowledgeStreamRequest/Response — the
// un-redacted-pixel + shared-exposure consent gate (P3.2).
export type AcknowledgeStreamRequest = {
  acknowledgeUnredacted?: boolean | undefined;
  acknowledgeShared?: boolean | undefined;
};

export type AcknowledgeStreamResponse = {
  acknowledged: boolean;
  acknowledgedShared: boolean;
};

// Mirror of `@opengeni/contracts` ViewerHeartbeatRequest/Response — the
// Channel-A viewer-liveness ping, epoch-fenced (a stale-epoch beat → alive:false
// → the client re-attaches).
// `lastInteractionAgeMs`: how long ago the person last interacted with the
// page; omit it when unknown.
export type ViewerHeartbeatRequest = {
  leaseEpoch: number;
  lastInteractionAgeMs?: number | undefined;
};

export type ViewerHeartbeatResponse = { alive: boolean };
