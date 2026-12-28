import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import {
  RealtimeTurnEagerness,
  RealtimeVoiceSettings,
  SessionRealtimeModel,
} from "./realtime-settings";

// Native connected-Codex GPT-Live WebRTC negotiation. The browser sends its
// SDP offer, non-provider session configuration, and proof of the exact active
// ordinary-session realtime owner. The API consumes that proof before resolving
// the subscription credential and returns only the provider's SDP answer.
export const CodexRealtimeWebrtcVersion = /* @__PURE__ */ defineSchema(() => z.literal("v3"));

/** The id of a pre-negotiated WebRTC data channel (WARP `transport.dcid`). */
export const SessionRealtimeDataChannelId = /* @__PURE__ */ defineSchema(() =>
  z.number().int().min(0).max(65_534),
);

/** An opaque prepared-connection ticket the server issued; only the server can read it. */
export const SessionRealtimeConnectionTicket = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(16_384)
    .regex(/^[A-Za-z0-9_-]+$/),
);

export type CodexRealtimeWebrtcVersion = z.infer<typeof CodexRealtimeWebrtcVersion>;

export const CodexRealtimeVoice = /* @__PURE__ */ defineSchema(() =>
  z.enum(["juniper", "maple", "spruce", "ember", "vale", "breeze", "arbor", "sol", "cove"]),
);

export type CodexRealtimeVoice = z.infer<typeof CodexRealtimeVoice>;

const SessionRealtimeOwnerProof = /* @__PURE__ */ defineSchema(() =>
  z.object({
    browserInstanceId: z.string().min(1).max(256),
    ownerKey: z.string().min(32).max(1024),
  }),
);

export const CodexRealtimeWebrtcRequest = /* @__PURE__ */ defineSchema(() =>
  SessionRealtimeOwnerProof.extend({
    realtimeId: primitives.uuid,
    operationId: primitives.uuid,
    expectedVersion: primitives.positiveInteger,
    expectedConnectionEpoch: primitives.positiveInteger,
    rotate: primitives.boolean,
    browserActivation: z.literal("required").optional(),
    sdp: primitives.nonEmptyString.max(1024 * 1024),
    version: CodexRealtimeWebrtcVersion,
    /**
     * @deprecated Accepted from clients of earlier releases and ignored: the
     * voice gets the session agent's own identity and instructions from the
     * server, on every provider path.
     */
    instructions: z.string().max(32_768).optional(),
    voice: CodexRealtimeVoice.optional(),
    /**
     * The id of the events data channel the offer pre-negotiated (WARP), for
     * models whose catalog entry has `capabilities.preNegotiatedDataChannel`.
     * Absent for a standard data channel.
     */
    dataChannelId: SessionRealtimeDataChannelId.optional(),
    /**
     * A connection this offer prepared in advance (`…/realtime/webrtc/connections`),
     * for models whose catalog entry has `capabilities.instantConnect`. The
     * server answers with the prepared connection when it still matches the
     * call, and negotiates as usual otherwise.
     */
    connectionTicket: SessionRealtimeConnectionTicket.optional(),
  }).strict(),
);

export type CodexRealtimeWebrtcRequest = z.infer<typeof CodexRealtimeWebrtcRequest>;

export const CodexRealtimeWebrtcResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      sdp: primitives.nonEmptyString.max(1024 * 1024),
      version: CodexRealtimeWebrtcVersion,
      model: z.enum([
        "gpt-live-1-boulder-alpha",
        "opengeni-azure/gpt-live-1",
        "opengeni-azure/gpt-live-1.2",
        "opengeni-openai/gpt-live-1.2",
        "opengeni-openai/gpt-live-1.1",
        "workspace-openai/gpt-live-1.2",
        "workspace-openai/gpt-live-1.1",
      ]),
      connectionId: primitives.uuid,
      connectionEpoch: primitives.positiveInteger,
      startupFenceSequence: primitives.nonnegativeInteger,
      modeVersion: primitives.positiveInteger,
      replay: primitives.boolean,
      /** True when the answer came from a connection prepared before the call started. */
      preparedConnection: primitives.optionalBoolean,
      /**
       * Present and true when the workspace has the spoken stop: the client asks
       * `…/realtime/{realtimeId}/spoken-stop` whether words spoken over the voice
       * ask it to be quiet, and mutes the voice itself. Absent when it is off.
       */
      spokenStop: primitives.optionalBoolean,
    })
    .strict(),
);

export type CodexRealtimeWebrtcResponse = z.infer<typeof CodexRealtimeWebrtcResponse>;

/** Whether what the caller just said over the voice only asks it to be quiet. */
export const CheckSessionRealtimeSpokenStopRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** The caller's words since they started speaking over the voice. */
      said: primitives.nonEmptyString.max(400),
      /** The last words of the voice, for context. */
      saying: z.string().max(400),
    })
    .strict(),
);

export type CheckSessionRealtimeSpokenStopRequest = z.infer<
  typeof CheckSessionRealtimeSpokenStopRequest
>;

export const CheckSessionRealtimeSpokenStopResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ stop: z.boolean() }).strict(),
);

export type CheckSessionRealtimeSpokenStopResponse = z.infer<
  typeof CheckSessionRealtimeSpokenStopResponse
>;

/** What let the voice be heard again after a spoken stop. */
export const SessionRealtimeSpokenStopEnd = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    // The caller pressed the button.
    "button",
    // More of the same words showed that they did not ask it to be quiet.
    "same_words",
    // They said something else.
    "new_words",
    // An answer, question or approval was waiting to be said.
    "answer",
    // The caller muted the voice themselves.
    "own_mute",
    // Another connection took over.
    "connection",
    // It lasted as long as it may.
    "timeout",
    "call_ended",
  ]),
);

export type SessionRealtimeSpokenStopEnd = z.infer<typeof SessionRealtimeSpokenStopEnd>;

/** One finished mute after a spoken stop, for counting. Carries no words. */
export const ReportSessionRealtimeSpokenStopRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      durationMs: primitives.nonnegativeInteger.max(24 * 60 * 60 * 1000),
      endedBy: SessionRealtimeSpokenStopEnd,
    })
    .strict(),
);

export type ReportSessionRealtimeSpokenStopRequest = z.infer<
  typeof ReportSessionRealtimeSpokenStopRequest
>;

/**
 * Prepare a WebRTC connection for a call the caller is likely to start
 * (OpenAI's Instant Connect), or refresh one with `ticket`. Nothing starts or
 * is billed: the provider's answer stays on the server until the call starts
 * with `connectionTicket`.
 */
export const PrepareSessionRealtimeConnectionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      model: SessionRealtimeModel,
      /** The local offer the call will start with. */
      sdp: primitives.nonEmptyString.max(1024 * 1024),
      dataChannelId: SessionRealtimeDataChannelId.optional(),
      /** The connection to refresh; it must have been prepared for this same offer. */
      ticket: SessionRealtimeConnectionTicket.optional(),
    })
    .strict(),
);

export type PrepareSessionRealtimeConnectionRequest = z.infer<
  typeof PrepareSessionRealtimeConnectionRequest
>;

export const PrepareSessionRealtimeConnectionResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Opaque; pass it as `connectionTicket` when the call starts, or as `ticket` to refresh. */
      ticket: SessionRealtimeConnectionTicket,
      /** When the prepared connection expires unless refreshed. */
      expiresAt: primitives.dateTime,
    })
    .strict(),
);

export type PrepareSessionRealtimeConnectionResponse = z.infer<
  typeof PrepareSessionRealtimeConnectionResponse
>;

/** Open (or rotate) the provider WebSocket connection of an active realtime mode. */
export const SessionRealtimeWebsocketRequest = /* @__PURE__ */ defineSchema(() =>
  SessionRealtimeOwnerProof.extend({
    realtimeId: primitives.uuid,
    operationId: primitives.uuid,
    expectedVersion: primitives.positiveInteger,
    expectedConnectionEpoch: primitives.positiveInteger,
    rotate: primitives.boolean,
    /**
     * BCP 47 tag of the language the person speaks, for example `nb-NO`.
     * Providers that need a fixed conversation language use it; the others
     * detect the spoken language themselves.
     */
    language: z.string().min(1).max(64).optional(),
    /**
     * Voice settings for this connection. Each set field overrides the
     * workspace's saved settings for the model; `voiceSettings.language` also
     * overrides `language`.
     */
    voiceSettings: RealtimeVoiceSettings.optional(),
  }).strict(),
);

export type SessionRealtimeWebsocketRequest = z.infer<typeof SessionRealtimeWebsocketRequest>;

/** @deprecated Use SessionRealtimeWebsocketRequest. */
export const GatewayRealtimeConnectRequest = SessionRealtimeWebsocketRequest;

/** @deprecated Use SessionRealtimeWebsocketRequest. */
export type GatewayRealtimeConnectRequest = SessionRealtimeWebsocketRequest;

export const SessionRealtimeWebsocketInitialItem = /* @__PURE__ */ defineSchema(() =>
  z.object({
    role: z.enum(["user", "developer", "assistant"]),
    text: z.string().min(1).max(131_072),
  }),
);

export type SessionRealtimeWebsocketInitialItem = z.infer<
  typeof SessionRealtimeWebsocketInitialItem
>;

/** @deprecated Use SessionRealtimeWebsocketInitialItem. */
export const GatewayRealtimeInitialItem = SessionRealtimeWebsocketInitialItem;

/** @deprecated Use SessionRealtimeWebsocketInitialItem. */
export type GatewayRealtimeInitialItem = SessionRealtimeWebsocketInitialItem;

/**
 * Wire protocol of a realtime WebSocket provider: the OpenAI Realtime protocol
 * (also spoken by xAI and ElevenLabs) or the AI Gateway's normalized protocol.
 */
export const RealtimeWebsocketProtocol = /* @__PURE__ */ defineSchema(() =>
  z.enum(["openai", "ai-gateway"]),
);

export type RealtimeWebsocketProtocol = z.infer<typeof RealtimeWebsocketProtocol>;

export const SessionRealtimeWebsocketResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocol: RealtimeWebsocketProtocol,
      /** WebSocket subprotocols to open the socket with; one carries the client secret. */
      protocols: z.array(z.string().min(1).max(16_384)).min(1).max(8),
      /** First client event to send once the socket opens; null when the mint configured it. */
      sessionUpdate: z.record(primitives.string, z.unknown()).nullable(),
      token: z.string().min(1).max(16_384),
      url: z.string().url(),
      upstreamModelId: z.string().min(1).max(256),
      expiresAt: z.number().int().positive().nullable(),
      connectionId: primitives.uuid,
      connectionEpoch: primitives.positiveInteger,
      startupFenceSequence: primitives.nonnegativeInteger,
      modeVersion: primitives.positiveInteger,
      /**
       * @deprecated Always empty: the prior conversation travels in the
       * provider's session instructions. Kept for clients of earlier releases.
       */
      initialItems: z.array(SessionRealtimeWebsocketInitialItem).max(128),
      instructions: z.string().min(1).max(32_768),
      /**
       * Assistant transcripts carry inline delivery tags such as `[calm]`,
       * which are spoken as tone, not words; clients drop them from transcripts.
       */
      transcriptAudioTags: primitives.optionalBoolean,
      replay: z.literal(false),
    })
    .strict(),
);

export type SessionRealtimeWebsocketResponse = z.infer<typeof SessionRealtimeWebsocketResponse>;

/** @deprecated Use SessionRealtimeWebsocketResponse. */
export const GatewayRealtimeConnectResponse = SessionRealtimeWebsocketResponse;

/** @deprecated Use SessionRealtimeWebsocketResponse. */
export type GatewayRealtimeConnectResponse = SessionRealtimeWebsocketResponse;

export const ActivateCodexRealtimeConnectionRequest = /* @__PURE__ */ defineSchema(() =>
  SessionRealtimeOwnerProof.extend({
    operationId: primitives.uuid,
    connectionEpoch: primitives.positiveInteger,
    expectedVersion: primitives.positiveInteger,
    expectedConnectionEpoch: primitives.positiveInteger,
  }).strict(),
);

export type ActivateCodexRealtimeConnectionRequest = z.infer<
  typeof ActivateCodexRealtimeConnectionRequest
>;

/** Drop a negotiated replacement connection that will not be activated. */
export const ReleaseSessionRealtimeConnectionRequest = /* @__PURE__ */ defineSchema(() =>
  SessionRealtimeOwnerProof.extend({ operationId: primitives.uuid }).strict(),
);

export type ReleaseSessionRealtimeConnectionRequest = z.infer<
  typeof ReleaseSessionRealtimeConnectionRequest
>;

export const SessionRealtimeLedgerDirection = /* @__PURE__ */ defineSchema(() =>
  z.enum(["provider_in", "provider_out"]),
);

export type SessionRealtimeLedgerDirection = z.infer<typeof SessionRealtimeLedgerDirection>;

export const SessionRealtimeLedgerKind = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "user_transcript",
    "assistant_transcript",
    "delegation_call",
    "delegation_progress",
    "delegation_result",
    "interruption",
    "session_update",
    "error",
  ]),
);

export type SessionRealtimeLedgerKind = z.infer<typeof SessionRealtimeLedgerKind>;

export const SessionRealtimeLedgerEntry = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      realtimeId: primitives.uuid,
      operationId: primitives.uuid,
      connectionEpoch: primitives.positiveInteger,
      sequence: primitives.positiveInteger,
      direction: SessionRealtimeLedgerDirection,
      kind: SessionRealtimeLedgerKind,
      role: z.enum(["user", "assistant"]).nullable(),
      providerEventId: primitives.nullableString,
      delegationItemId: primitives.nullableString,
      sourceUpdateId: primitives.nullableUuid,
      historyItemId: primitives.nullableUuid,
      turnId: primitives.nullableUuid,
      text: primitives.nullableString,
      payload: z.record(primitives.string, z.unknown()),
      clientAckedAt: z.string().datetime().nullable(),
      providerAckedAt: z.string().datetime().nullable(),
      createdAt: primitives.dateTime,
      updatedAt: primitives.dateTime,
    })
    .strict(),
);

export type SessionRealtimeLedgerEntry = z.infer<typeof SessionRealtimeLedgerEntry>;

export const SessionRealtimeInboundEntry = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      kind: z.enum([
        "user_transcript",
        "assistant_transcript",
        "delegation_call",
        "interruption",
        "error",
      ]),
      role: z.enum(["user", "assistant"]).nullable().optional(),
      providerEventId: z.string().max(1024).nullable().optional(),
      delegationItemId: z.string().max(1024).nullable().optional(),
      text: z.string().max(131_072).nullable().optional(),
      payload: z.record(primitives.string, z.unknown()).optional(),
      // Application context attached to the exact delegation/transcript message.
      // It is ordinary model-visible user-message content when materialized, not
      // a secret or instruction-authority boundary.
      modelContext: primitives.string.trim().min(1).max(32768).optional(),
    })
    .strict()
    .superRefine((entry, context) => {
      if (
        entry.modelContext !== undefined &&
        entry.kind !== "delegation_call" &&
        entry.kind !== "user_transcript" &&
        entry.kind !== "assistant_transcript"
      ) {
        context.addIssue({
          code: "custom",
          path: ["modelContext"],
          message: "modelContext requires a delegation or finalized transcript entry",
        });
      }
    }),
);

export type SessionRealtimeInboundEntry = z.infer<typeof SessionRealtimeInboundEntry>;

export const SyncSessionRealtimeLedgerRequest = /* @__PURE__ */ defineSchema(() =>
  SessionRealtimeOwnerProof.extend({
    expectedVersion: primitives.positiveInteger,
    connectionId: primitives.uuid,
    connectionEpoch: primitives.positiveInteger,
    entries: z.array(SessionRealtimeInboundEntry).max(64).optional(),
    clientAckThroughSequence: z.number().int().nonnegative().nullable().optional(),
    providerAckSequences: z.array(primitives.positiveInteger).max(100).optional(),
    providerStarted: z
      .object({
        providerSessionId: z.string().min(1).max(1024),
        providerEventId: z.string().min(1).max(1024).nullable().optional(),
      })
      .strict()
      .optional(),
  }).strict(),
);

export type SyncSessionRealtimeLedgerRequest = z.infer<typeof SyncSessionRealtimeLedgerRequest>;

export const SyncSessionRealtimeLedgerResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      accepted: z.array(
        z.object({ entry: SessionRealtimeLedgerEntry, replay: primitives.boolean }).strict(),
      ),
      outbound: z.array(SessionRealtimeLedgerEntry),
    })
    .strict(),
);

export type SyncSessionRealtimeLedgerResponse = z.infer<typeof SyncSessionRealtimeLedgerResponse>;

export const WorkspaceRealtimeModelCatalogItem = /* @__PURE__ */ defineSchema(() =>
  z.object({
    incomingPreparation: z.boolean().optional(),
    id: SessionRealtimeModel,
    label: primitives.nonEmptyString,
    provider: z.enum([
      "OpenGeni",
      "Connected Codex",
      "Connected SuperGrok",
      "Your Gateway",
      "Your ElevenLabs",
      "Your OpenAI",
    ]),
    description: primitives.nonEmptyString,
    available: primitives.boolean,
    unavailableReason: primitives.nullableString,
    /**
     * Machine-readable reason when unavailable. Credit refusals use the same
     * codes as voice input (`insufficient_credits`, `allowance_exhausted`,
     * `monthly_model_cost_limit`).
     */
    unavailableCode: z.string().min(1).max(64).nullable().optional(),
    recommended: primitives.boolean,
    /**
     * Languages a conversation with this model can be set to, as the provider's
     * language codes. Absent when the model detects the spoken language itself.
     */
    languages: z.array(z.string().min(1).max(64)).optional(),
    /** Voices this model can speak with. Absent when the voice cannot be chosen. */
    voices: z
      .array(z.object({ id: z.string().min(1).max(128), label: z.string().min(1).max(128) }))
      .optional(),
    /** Whether any provider voice id is accepted as `voice`, beyond the listed `voices`. */
    customVoice: primitives.optionalBoolean,
    /** Turn eagerness values this model accepts. Absent when it cannot be chosen. */
    turnEagerness: z.array(RealtimeTurnEagerness).optional(),
    /** The provider's defaults for the settings it offers, other than language. */
    voiceDefaults: RealtimeVoiceSettings.optional(),
    /**
     * What the model can do on a call beyond voice. Absent on servers of
     * earlier releases; treat absent as voice only.
     */
    capabilities: z
      .object({
        /**
         * The caller can share live video (a camera, or a screen on the web)
         * during the call. False while this deployment cannot price it.
         */
        videoInput: primitives.boolean,
        /** The provider can pause the call while nobody speaks. */
        standby: primitives.boolean,
        /**
         * A connection can be prepared before the call starts
         * (`…/realtime/webrtc/connections`), so starting makes no provider
         * request. Absent on servers of earlier releases: treat as false.
         */
        instantConnect: primitives.optionalBoolean,
        /**
         * The offer may pre-negotiate its events data channel (pass its id as
         * `dataChannelId`). Absent on servers of earlier releases: treat as false.
         */
        preNegotiatedDataChannel: primitives.optionalBoolean,
      })
      .strict()
      .optional(),
    /** The workspace's saved voice settings for this model. */
    workspaceVoiceSettings: RealtimeVoiceSettings.optional(),
    /**
     * The organization's default voice settings for this model, used while
     * the workspace has none of its own.
     */
    organizationVoiceSettings: RealtimeVoiceSettings.optional(),
    /** True on the model this workspace chose to start voice conversations with. */
    workspaceDefault: primitives.optionalBoolean,
    /**
     * True on the model the organization chose to start voice conversations
     * with. A workspace's own choice wins over it.
     */
    organizationDefault: primitives.optionalBoolean,
  }),
);

export type WorkspaceRealtimeModelCatalogItem = z.infer<typeof WorkspaceRealtimeModelCatalogItem>;

export const WorkspaceRealtimeModelCatalogResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    models: z.array(WorkspaceRealtimeModelCatalogItem),
  }),
);

export type WorkspaceRealtimeModelCatalogResponse = z.infer<
  typeof WorkspaceRealtimeModelCatalogResponse
>;

export const SessionRealtimeState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["preparing", "active", "ended"]),
);

export type SessionRealtimeState = z.infer<typeof SessionRealtimeState>;

export const SessionRealtimeEndReason = /* @__PURE__ */ defineSchema(() =>
  z.enum(["user_stop", "browser_unload", "lease_expired", "authority_revoked"]),
);

export type SessionRealtimeEndReason = z.infer<typeof SessionRealtimeEndReason>;

export const SessionRealtimeMode = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    sessionId: primitives.uuid,
    operationId: primitives.uuid,
    browserInstanceId: z.string().min(1).max(256),
    model: SessionRealtimeModel,
    state: SessionRealtimeState,
    version: primitives.positiveInteger,
    connectionEpoch: primitives.positiveInteger,
    leaseExpiresAt: primitives.dateTime,
    lastHeartbeatAt: primitives.dateTime,
    startedAt: primitives.dateTime,
    endedAt: z.string().datetime().nullable(),
    endReason: SessionRealtimeEndReason.nullable(),
  }),
);

export type SessionRealtimeMode = z.infer<typeof SessionRealtimeMode>;

export const BeginSessionRealtimeRequest = /* @__PURE__ */ defineSchema(() =>
  SessionRealtimeOwnerProof.extend({
    operationId: primitives.uuid,
    model: SessionRealtimeModel,
    incomingCall: z
      .object({
        callId: primitives.uuid,
        device: z.string().min(1).max(300),
        answered: z.boolean().optional(),
      })
      .optional(),
  }),
);

export type BeginSessionRealtimeRequest = z.infer<typeof BeginSessionRealtimeRequest>;

export const RenewSessionRealtimeRequest = /* @__PURE__ */ defineSchema(() =>
  SessionRealtimeOwnerProof.extend({
    expectedVersion: primitives.positiveInteger,
    /**
     * Whether the caller is sharing live video right now. The server records
     * when it first hears each change, and bills video minutes from that.
     * Omitted by clients that share no video.
     */
    videoActive: primitives.optionalBoolean,
  }),
);

export type RenewSessionRealtimeRequest = z.infer<typeof RenewSessionRealtimeRequest>;

export const EndSessionRealtimeRequest = /* @__PURE__ */ defineSchema(() =>
  RenewSessionRealtimeRequest.extend({
    reason: z.enum(["user_stop", "browser_unload"]),
  }),
);

export type EndSessionRealtimeRequest = z.infer<typeof EndSessionRealtimeRequest>;

/**
 * Server instruction to end a live call now. Deployment-funded voice returns
 * it from a heartbeat when credits run out; the lease is then no longer
 * extended, so the client should drain and end the call gracefully.
 */
export const SessionRealtimeStopInstruction = /* @__PURE__ */ defineSchema(() =>
  z.object({
    code: z.string().min(1).max(64),
    message: z.string().min(1).max(512),
    /** `allowance_exhausted` only: whose limit is used up, and when it resets. */
    scope: z.enum(["workspace", "member"]).optional(),
    resetsAt: z.string().nullable().optional(),
  }),
);

export type SessionRealtimeStopInstruction = z.infer<typeof SessionRealtimeStopInstruction>;

export const SessionRealtimeMutationResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    mode: SessionRealtimeMode,
    replay: primitives.boolean,
    stop: SessionRealtimeStopInstruction.optional(),
  }),
);

export type SessionRealtimeMutationResponse = z.infer<typeof SessionRealtimeMutationResponse>;
