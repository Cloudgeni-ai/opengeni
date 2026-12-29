import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

// ── API-direct viewer attach (P1.4) ─────────────────────────────────────────
// A viewer holds the GROUP lease (keeping the box warm while watched). These
// shape the in-process attach/heartbeat/detach handlers. The scoped stream
// token + the un-redacted-pixel acknowledgment are P3/P4 — here it is the
// viewer-HOLDER lifecycle only.

// POST .../viewers — acquire a viewer holder. An omitted viewerId mints a fresh
// one (returned in the response, to carry through heartbeats + detach).
//
// Each optional plane flag declares exactly which live capability is being
// acquired. The holder itself is shared liveness; credentials are minted only
// for explicitly requested planes. `desktop` alone carries the un-redacted pixel
// consent gate, `terminal` carries terminal:attach, and `files` carries
// files:write. For compatibility, an entirely omitted plane set retains the old
// terminal-only meaning; new clients always send all three flags explicitly.
export const AttachViewerRequest = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.object({
    viewerId: primitives.optionalUuid,
    desktop: primitives.optionalBoolean,
    terminal: primitives.optionalBoolean,
    files: primitives.optionalBoolean,
    // How long ago the person last interacted with the page, as on the viewer
    // heartbeat. A box the server stopped because its page went unused is only
    // warmed again by an attach that reports interaction since then (or after
    // the session is used). Optional; older clients omit it.
    lastInteractionAgeMs: z.number().finite().nonnegative().optional(),
    // The client renews its relay streams: before a stream token expires it asks for
    // a new one (POST .../renew-streams) and presents it on the open connection. The
    // relay then ends a connection whose token was not renewed.
    // Optional; older clients omit it and older servers ignore it.
    renewsStreamTokens: primitives.optionalBoolean,
  }),
);

export type AttachViewerRequest = z.infer<typeof AttachViewerRequest>;

export const ViewerHolder = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.object({
    viewerId: primitives.uuid,
    sandboxGroupId: primitives.uuid,
    liveness: z.enum(["cold", "warming", "warm", "draining"]),
    // The epoch the viewer is fenced on; echoed back on heartbeats.
    leaseEpoch: primitives.nonnegativeInteger,
    workspaceGeneration: z.number().int().nonnegative().nullable(),
    archiveGeneration: z.number().int().nonnegative().nullable(),
    archiveComplete: primitives.boolean,
    viewerHeartbeatIntervalMs: primitives.positiveInteger,
    // The desktop pixel tunnel URL the viewer connects to directly; null until
    // a viewer grant is minted (gated until then).
    dataPlaneUrl: primitives.nullableString,
    // How long a viewer may go without reporting interaction on its heartbeat
    // (`lastInteractionAgeMs`) before the server may release it and drain a box
    // held only by viewers. Null when the deployment disables the idle drain.
    // Absent from older servers.
    viewerIdleDrainMs: z.number().int().nonnegative().nullable().optional(),
  }),
);

export type ViewerHolder = z.infer<typeof ViewerHolder>;

/** Exact POST /viewers response. Keep the credential cells in the contracts
 * package so API and zero-runtime SDK mirrors cannot silently drift. */
export const AttachViewerResponse = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  ViewerHolder.extend({
    streamToken: primitives.nullableString,
    streamExpiresAt: primitives.nullableString,
    resolution: z.tuple([primitives.positiveInteger, primitives.positiveInteger]).nullable(),
    transport: z.enum(["vnc-ws", "relay-frames"]).nullable(),
    client: z.enum(["novnc", "frames"]).nullable(),
    terminalUrl: primitives.nullableString,
    terminalToken: primitives.nullableString,
    terminalExpiresAt: primitives.nullableString,
    terminalTransport: z.enum(["pty-ws", "relay-pty"]).nullable(),
  }),
);

export type AttachViewerResponse = z.infer<typeof AttachViewerResponse>;

// POST .../viewers/:viewerId/renew-streams — new tokens for the relay streams this
// viewer has open. The request carries the tokens it holds, still valid, and the
// response the new ones for the same channels, after the same access check as opening
// a stream. 409 ⇒ attach again; 503 ⇒ the machine is briefly away, retry.
const heldStreamToken = /* @__PURE__ */ defineSchema(() => z.string().min(1).max(8192).optional());

export const RenewViewerStreamsRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      // The desktop stream's token.
      streamToken: heldStreamToken,
      terminalToken: heldStreamToken,
    })
    .refine((held) => held.streamToken !== undefined || held.terminalToken !== undefined),
);

export type RenewViewerStreamsRequest = z.infer<typeof RenewViewerStreamsRequest>;

/** Null for a stream the request did not name. */
export const RenewViewerStreamsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    streamToken: primitives.nullableString,
    streamExpiresAt: primitives.nullableString,
    terminalToken: primitives.nullableString,
    terminalExpiresAt: primitives.nullableString,
  }),
);

export type RenewViewerStreamsResponse = z.infer<typeof RenewViewerStreamsResponse>;

// POST .../stream-capabilities/acknowledge — record the calling principal's
// acknowledgment of the un-redacted pixel plane. Reuses the acknowledgment
// machinery — no new endpoint
// shape beyond this body, no new permission beyond stream:acknowledge.
//
// `acknowledgeShared` MUST be true when the box is shared (the group has >1
// session): the un-redacted desktop path returns 409 shared_acknowledgment_required
// until a shared box is acknowledged WITH the shared-exposure consent. For a
// solo box `acknowledgeShared` is irrelevant (the un-redacted ack alone gates).
export const AcknowledgeStreamRequest = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.object({
    // The principal accepts that the desktop pixel plane is un-redacted (can show
    // cloud creds the agent cat's into a terminal). Always true to record consent;
    // present for self-documentation + a future explicit withdraw.
    acknowledgeUnredacted: primitives.boolean.default(true),
    // The principal accepts the shared-exposure disclosure: watching this desktop
    // also shows sibling sessions' agents on the one framebuffer.
    acknowledgeShared: primitives.boolean.default(false),
  }),
);

export type AcknowledgeStreamRequest = z.infer<typeof AcknowledgeStreamRequest>;

export const AcknowledgeStreamResponse = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.object({
    acknowledged: primitives.boolean,
    acknowledgedShared: primitives.boolean,
  }),
);

export type AcknowledgeStreamResponse = z.infer<typeof AcknowledgeStreamResponse>;

// POST .../viewers/:viewerId/heartbeat — refresh the holder TTL. Epoch-fenced:
// a stale-epoch beat (a box re-established under a newer epoch) is rejected.
// `lastInteractionAgeMs` (optional) is how long ago the person last interacted
// with the page (pointer, keyboard, touch, focus). A box held only by viewers
// that reported no interaction for the server's idle window is drained; older
// clients that omit it fall back to the attach time and session activity.
export const ViewerHeartbeatRequest = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.object({
    leaseEpoch: primitives.nonnegativeInteger,
    lastInteractionAgeMs: z.number().finite().nonnegative().optional(),
  }),
);

export type ViewerHeartbeatRequest = z.infer<typeof ViewerHeartbeatRequest>;

export const ViewerHeartbeatResponse = /* @__PURE__ */ /* @__PURE__ */ defineSchema(() =>
  z.object({
    // false ⇒ the holder was reaped or the epoch is stale; the client re-attaches.
    alive: primitives.boolean,
  }),
);

export type ViewerHeartbeatResponse = z.infer<typeof ViewerHeartbeatResponse>;
