import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { defineModelContractSchema } from "../models/capabilities";
import { SandboxBackend, SandboxOs } from "./backends";

// The negotiated capability handshake document (sandbox contract C.3). ONE shape;
// collapses the parallel per-module definitions. A capability cell is always
// present with `available`/`transport` + a `reason` when unavailable — never
// absent.
export const CapabilityUnavailableReason = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "backend_unsupported",
    "os_unsupported",
    "not_provisioned",
    "disabled_by_policy",
    "lease_cold",
    "tier_headless",
    // Selfhosted (bring-your-own-compute) negotiation states (M1 additive; the
    // selfhosted negotiation in select.ts wires them in M3):
    "agent_offline", // the enrolled agent process is not running / unreachable
    "agent_reconnecting", // a transient blip — the agent is reconnecting (warmable)
    "consent_required", // whole-machine / screen-control consent not yet acknowledged
    "display_unavailable", // headless machine with no display stack (no DesktopStream)
  ]),
);

export type CapabilityUnavailableReason = z.infer<typeof CapabilityUnavailableReason>;

export const SessionCapabilities = /* @__PURE__ */ defineModelContractSchema(() =>
  z.object({
    sessionId: primitives.uuid,
    backend: SandboxBackend,
    os: SandboxOs,
    liveness: z.enum(["cold", "warming", "warm", "draining"]),
    // Echoed on viewer heartbeats (the split-brain fence).
    leaseEpoch: primitives.nonnegativeInteger,
    workspaceGeneration: z.number().int().nonnegative().nullable().default(null),
    archiveGeneration: z.number().int().nonnegative().nullable().default(null),
    archiveComplete: primitives.boolean.default(false),
    viewerHeartbeatIntervalMs: primitives.positiveInteger.default(30_000),
    FileSystem: z.object({
      available: primitives.boolean,
      readOnly: primitives.boolean,
      root: primitives.string,
      pathSep: z.enum(["/", "\\"]),
      treeMode: z.enum(["lazy", "snapshot"]),
      reason: CapabilityUnavailableReason.nullable(),
    }),
    Terminal: z.object({
      transport: z.enum(["sse-events", "pty-ws", "relay-pty"]).nullable(),
      ptyCapable: primitives.boolean,
      shell: primitives.string,
      // The direct-to-provider ttyd PTY-over-websocket URL (pty-ws) resolved on the
      // SAME tunnel as the desktop; null on a cold lease / read-only sse-events
      // firehose / degraded terminal. The scoped stream token is recorded against
      // the holder (NEVER a URL query param), symmetric with DesktopStream.
      url: z.string().url().nullable(),
      token: primitives.nullableString,
      // ISO absolute expiry of the minted stream token (symmetric with
      // DesktopStream.expiresAt). Null when no live URL/token is minted.
      expiresAt: primitives.nullableString,
      reason: CapabilityUnavailableReason.nullable(),
    }),
    Git: z.object({
      available: primitives.boolean,
      repos: z.array(primitives.string),
      reason: CapabilityUnavailableReason.nullable(),
    }),
    DesktopStream: z.object({
      // "relay-frames" is the selfhosted framebuffer stream: PNG-per-frame protobuf
      // datagrams spliced over the relay (NOT RFB). The viewer renders it with the
      // "frames" client (a canvas painter), distinct from Modal's "vnc-ws"/"novnc".
      transport: z.enum(["vnc-ws", "rdp-ws", "webrtc", "relay-frames"]).nullable(),
      client: z.enum(["novnc", "web-rdp", "frames"]).nullable(),
      mode: z.enum(["read-only", "interactive"]).default("read-only"),
      url: z.string().url().nullable(),
      token: primitives.nullableString,
      expiresAt: primitives.nullableString,
      resolution: z
        .tuple([primitives.positiveInteger, primitives.positiveInteger])
        .default([1024, 768]),
      // REQUIRED, no default (the server must assert un-redacted pixels).
      unredacted: primitives.boolean,
      requiresAcknowledgment: primitives.boolean,
      acknowledged: primitives.boolean,
      // SHARED-EXPOSURE disclosure (addendum E.1). `shared` is true when the box's
      // group has >1 session: watching this desktop ALSO shows the sibling
      // sessions' agents on the one :0 framebuffer (the pixels cannot be redacted).
      // `sharedSessionIds` lists the OTHER sessions whose agents may appear — IDS
      // ONLY, never their goal/metadata/conversation (a viewer of A must not be
      // able to use "I can see B's id" to subscribe to B's events; stress g). When
      // shared, the consent gate requires the shared-exposure acknowledgment (409
      // shared_acknowledgment_required) before the desktop path is handed out.
      shared: primitives.boolean.default(false),
      sharedSessionIds: z.array(primitives.uuid).default([]),
      reason: CapabilityUnavailableReason.nullable(),
    }),
    Recording: z.object({
      available: primitives.boolean,
      modes: z.array(z.enum(["manual", "on-turn", "on-verify"])),
      codecs: z.array(z.enum(["h264-mp4", "vp9-webm"])),
      reason: CapabilityUnavailableReason.nullable(),
    }),
    // Deprecated compatibility cell for clients that predate managed
    // ComputerSession interaction tools. Newly negotiated documents report this
    // unavailable/read-only with `disabled_by_policy`; the shape remains so older
    // clients and persisted payloads still parse.
    ComputerUse: z.object({
      available: primitives.boolean,
      readOnly: primitives.boolean,
      reason: CapabilityUnavailableReason.nullable(),
    }),
    negotiatedAt: primitives.string,
  }),
);

export type SessionCapabilities = z.infer<typeof SessionCapabilities>;
