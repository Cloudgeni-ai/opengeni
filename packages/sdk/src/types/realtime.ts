// Hand-written mirrors of the public wire shapes in `@opengeni/contracts`.
// Ordinary SDK entries stay framework-agnostic and do not import the contracts
// runtime; `test/contract-parity.test.ts` pins these types to the contracts
// package so drift fails the gate instead of shipping.

export type CodexRealtimeWebrtcVersion = "v3";

export type CodexRealtimeVoice =
  | "juniper"
  | "maple"
  | "spruce"
  | "ember"
  | "vale"
  | "breeze"
  | "arbor"
  | "sol"
  | "cove";

export type CodexRealtimeWebrtcRequest = {
  realtimeId: string;
  operationId: string;
  browserInstanceId: string;
  ownerKey: string;
  expectedVersion: number;
  expectedConnectionEpoch: number;
  rotate: boolean;
  browserActivation?: "required" | undefined;
  sdp: string;
  version: CodexRealtimeWebrtcVersion;
  instructions?: string | undefined;
  voice?: CodexRealtimeVoice | undefined;
  /**
   * The id of the events data channel the offer pre-negotiated, for models
   * whose catalog entry has `capabilities.preNegotiatedDataChannel`.
   */
  dataChannelId?: number | undefined;
  /**
   * A connection this offer prepared in advance, for models whose catalog
   * entry has `capabilities.instantConnect`. The server answers with it when
   * it still matches the call, and negotiates as usual otherwise.
   */
  connectionTicket?: string | undefined;
};

export type CodexRealtimeWebrtcResponse = {
  sdp: string;
  version: CodexRealtimeWebrtcVersion;
  model: CodexRealtimeWebrtcModel;
  connectionId: string;
  connectionEpoch: number;
  startupFenceSequence: number;
  modeVersion: number;
  replay: boolean;
  /** True when the answer came from a connection prepared before the call started. */
  preparedConnection?: boolean | undefined;
  /**
   * Present and true when the workspace has the spoken stop: the client may ask
   * `checkSessionRealtimeSpokenStop` about words spoken over the voice, and mutes
   * the voice itself. Absent when it is off.
   */
  spokenStop?: boolean | undefined;
};

/** Whether what the caller just said over the voice only asks it to be quiet. */
export type CheckSessionRealtimeSpokenStopRequest = {
  /** The caller's words since they started speaking over the voice. */
  said: string;
  /** The last words of the voice, for context. */
  saying: string;
};

export type CheckSessionRealtimeSpokenStopResponse = { stop: boolean };

/** What let the voice be heard again after a spoken stop. */
export type SessionRealtimeSpokenStopEnd =
  | "button"
  | "same_words"
  | "new_words"
  | "answer"
  | "own_mute"
  | "connection"
  | "timeout"
  | "call_ended";

/** One finished mute after a spoken stop, for counting. Carries no words. */
export type ReportSessionRealtimeSpokenStopRequest = {
  durationMs: number;
  endedBy: SessionRealtimeSpokenStopEnd;
};

/**
 * Prepare a WebRTC connection for a call the caller is likely to start, or
 * refresh one with `ticket`. Nothing starts or is billed until the call
 * starts with the returned ticket as `connectionTicket`.
 */
export type PrepareSessionRealtimeConnectionRequest = {
  model: SessionRealtimeModel;
  /** The local offer the call will start with. */
  sdp: string;
  dataChannelId?: number | undefined;
  /** The connection to refresh; it must have been prepared for this same offer. */
  ticket?: string | undefined;
};

export type PrepareSessionRealtimeConnectionResponse = {
  /** Opaque; pass it as `connectionTicket` when the call starts, or as `ticket` to refresh. */
  ticket: string;
  /** When the prepared connection expires unless refreshed (ISO 8601). */
  expiresAt: string;
};

/** Voice models that negotiate a WebRTC connection through the Opengeni API. */
export type CodexRealtimeWebrtcModel =
  | "gpt-live-1-boulder-alpha"
  | "opengeni-azure/gpt-live-1"
  | "opengeni-azure/gpt-live-1.2"
  | "opengeni-openai/gpt-live-1.2"
  | "opengeni-openai/gpt-live-1.1"
  | "workspace-openai/gpt-live-1.2"
  | "workspace-openai/gpt-live-1.1";

export type SessionRealtimeWebsocketRequest = {
  realtimeId: string;
  operationId: string;
  browserInstanceId: string;
  ownerKey: string;
  expectedVersion: number;
  expectedConnectionEpoch: number;
  rotate: boolean;
  /**
   * BCP 47 tag of the language the person speaks, for example `nb-NO`.
   * Providers that need a fixed conversation language use it; the others
   * detect the spoken language themselves.
   */
  language?: string | undefined;
  /**
   * Voice settings for this connection. Each set field overrides the
   * workspace's saved settings for the model; `voiceSettings.language` also
   * overrides `language`.
   */
  voiceSettings?: RealtimeVoiceSettings | undefined;
};

/** @deprecated Use SessionRealtimeWebsocketRequest. */
export type GatewayRealtimeConnectRequest = SessionRealtimeWebsocketRequest;

export type SessionRealtimeWebsocketInitialItem = {
  role: "user" | "developer" | "assistant";
  text: string;
};

/** @deprecated Use SessionRealtimeWebsocketInitialItem. */
export type GatewayRealtimeInitialItem = SessionRealtimeWebsocketInitialItem;

/**
 * Wire protocol of a realtime WebSocket provider: the OpenAI Realtime protocol
 * (also spoken by xAI and ElevenLabs) or the AI Gateway's normalized protocol.
 */
export type RealtimeWebsocketProtocol = "openai" | "ai-gateway";

export type SessionRealtimeWebsocketResponse = {
  protocol: RealtimeWebsocketProtocol;
  /** WebSocket subprotocols to open the socket with; one carries the client secret. */
  protocols: string[];
  /** First client event to send once the socket opens; null when the mint configured it. */
  sessionUpdate: Record<string, unknown> | null;
  token: string;
  url: string;
  upstreamModelId: string;
  expiresAt: number | null;
  connectionId: string;
  connectionEpoch: number;
  startupFenceSequence: number;
  modeVersion: number;
  /**
   * @deprecated Always empty: the prior conversation travels in the
   * provider's session instructions. Kept for clients of earlier releases.
   */
  initialItems: SessionRealtimeWebsocketInitialItem[];
  instructions: string;
  /**
   * Assistant transcripts carry inline delivery tags such as `[calm]`, which
   * are spoken as tone, not words; clients drop them from transcripts.
   */
  transcriptAudioTags?: boolean | undefined;
  replay: false;
};

/** @deprecated Use SessionRealtimeWebsocketResponse. */
export type GatewayRealtimeConnectResponse = SessionRealtimeWebsocketResponse;

export type ActivateCodexRealtimeConnectionRequest = {
  operationId: string;
  browserInstanceId: string;
  ownerKey: string;
  connectionEpoch: number;
  expectedVersion: number;
  expectedConnectionEpoch: number;
};

export type ReleaseSessionRealtimeConnectionRequest = {
  operationId: string;
  browserInstanceId: string;
  ownerKey: string;
};

export type SessionRealtimeLedgerDirection = "provider_in" | "provider_out";

export type SessionRealtimeLedgerKind =
  | "user_transcript"
  | "assistant_transcript"
  | "delegation_call"
  | "delegation_progress"
  | "delegation_result"
  | "interruption"
  | "session_update"
  | "error";

export type SessionRealtimeLedgerEntry = {
  id: string;
  realtimeId: string;
  operationId: string;
  connectionEpoch: number;
  sequence: number;
  direction: SessionRealtimeLedgerDirection;
  kind: SessionRealtimeLedgerKind;
  role: "user" | "assistant" | null;
  providerEventId: string | null;
  delegationItemId: string | null;
  sourceUpdateId: string | null;
  historyItemId: string | null;
  turnId: string | null;
  text: string | null;
  payload: Record<string, unknown>;
  clientAckedAt: string | null;
  providerAckedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SessionRealtimeInboundEntry = {
  operationId: string;
  kind: Exclude<
    SessionRealtimeLedgerKind,
    "delegation_progress" | "delegation_result" | "session_update"
  >;
  role?: "user" | "assistant" | null | undefined;
  providerEventId?: string | null | undefined;
  delegationItemId?: string | null | undefined;
  text?: string | null | undefined;
  payload?: Record<string, unknown> | undefined;
  /** Model-visible application context attached to this exact realtime message. */
  modelContext?: string | undefined;
};

export type SyncSessionRealtimeLedgerRequest = {
  browserInstanceId: string;
  ownerKey: string;
  expectedVersion: number;
  connectionId: string;
  connectionEpoch: number;
  entries?: SessionRealtimeInboundEntry[] | undefined;
  clientAckThroughSequence?: number | null | undefined;
  providerAckSequences?: number[] | undefined;
  providerStarted?:
    | { providerSessionId: string; providerEventId?: string | null | undefined }
    | undefined;
};

export type SyncSessionRealtimeLedgerResponse = {
  accepted: Array<{ entry: SessionRealtimeLedgerEntry; replay: boolean }>;
  outbound: SessionRealtimeLedgerEntry[];
};

export type SessionRealtimeModel =
  | "opengeni-azure/gpt-live-1"
  | "opengeni-azure/gpt-live-1.2"
  | "gpt-live-1-boulder-alpha"
  | "opengeni-openai/gpt-live-1.2"
  | "opengeni-openai/gpt-live-1.1"
  | "workspace-openai/gpt-live-1.2"
  | "workspace-openai/gpt-live-1.1"
  | "supergrok/grok-voice-think-fast-2.0"
  | "opengeni-gateway/openai/gpt-realtime-2.1"
  | "opengeni-gateway/openai/gpt-realtime-mini"
  | "opengeni-gateway/xai/grok-voice-think-fast-2.0"
  | "workspace-gateway/openai/gpt-realtime-2.1"
  | "workspace-gateway/openai/gpt-realtime-mini"
  | "workspace-gateway/xai/grok-voice-think-fast-2.0"
  | "workspace-elevenlabs/eleven_realtime_v1_max"
  | "workspace-elevenlabs/eleven_realtime_v1_mini";

export type WorkspaceRealtimeModelCatalogItem = {
  /** This server can hold an incoming connection until Answer. Requires a gated audio device. */
  incomingPreparation?: boolean | undefined;
  id: SessionRealtimeModel;
  label: string;
  provider:
    | "OpenGeni"
    | "Connected Codex"
    | "Connected SuperGrok"
    | "Your Gateway"
    | "Your ElevenLabs"
    | "Your OpenAI";
  description: string;
  available: boolean;
  unavailableReason: string | null;
  /** Machine-readable reason when unavailable, e.g. `insufficient_credits`. */
  unavailableCode?: string | null | undefined;
  recommended: boolean;
  /**
   * Languages a conversation with this model can be set to, as the provider's
   * language codes. Absent when the model detects the spoken language itself.
   */
  languages?: string[] | undefined;
  /** Voices this model can speak with. Absent when the voice cannot be chosen. */
  voices?: { id: string; label: string }[] | undefined;
  /** Whether any provider voice id is accepted as `voice`, beyond the listed `voices`. */
  customVoice?: boolean | undefined;
  /** Turn eagerness values this model accepts. Absent when it cannot be chosen. */
  turnEagerness?: RealtimeTurnEagerness[] | undefined;
  /** The provider's defaults for the settings it offers, other than language. */
  voiceDefaults?: RealtimeVoiceSettings | undefined;
  /**
   * What the model can do on a call beyond voice. Absent from servers of
   * earlier releases: treat it as voice only.
   */
  capabilities?: RealtimeModelCallCapabilities | undefined;
  /** The workspace's saved voice settings for this model. */
  workspaceVoiceSettings?: RealtimeVoiceSettings | undefined;
  /** The organization's default voice settings for this model, used while the workspace has none. */
  organizationVoiceSettings?: RealtimeVoiceSettings | undefined;
  /** True on the model this workspace chose to start voice conversations with. */
  workspaceDefault?: boolean | undefined;
  /** True on the model the organization chose to start voice conversations with; a workspace's own choice wins. */
  organizationDefault?: boolean | undefined;
};

/** How readily a realtime voice model decides the speaker is done and answers. */
export type RealtimeTurnEagerness = "low" | "medium" | "high";

/**
 * Voice settings for a realtime voice model. Unset fields keep the provider's
 * default. A model offers only the settings its catalog entry lists
 * (`voices`/`customVoice`, `languages`, `turnEagerness`); a value it does not
 * offer is ignored rather than failing the call.
 */
export type RealtimeVoiceSettings = {
  /** A listed voice id, or any provider voice id where `customVoice` is offered. */
  voice?: string | undefined;
  /** Conversation language (a catalog `languages` code or a BCP 47 tag), for models that need one. */
  language?: string | undefined;
  turnEagerness?: RealtimeTurnEagerness | undefined;
};

export type WorkspaceRealtimeModelCatalogResponse = {
  models: WorkspaceRealtimeModelCatalogItem[];
};

export type SessionRealtimeState = "preparing" | "active" | "ended";

export type SessionRealtimeEndReason =
  | "user_stop"
  | "browser_unload"
  | "lease_expired"
  | "authority_revoked";

export type SessionRealtimeMode = {
  id: string;
  sessionId: string;
  operationId: string;
  browserInstanceId: string;
  model: SessionRealtimeModel;
  state: SessionRealtimeState;
  version: number;
  connectionEpoch: number;
  leaseExpiresAt: string;
  lastHeartbeatAt: string;
  startedAt: string;
  endedAt: string | null;
  endReason: SessionRealtimeEndReason | null;
};

export type BeginSessionRealtimeRequest = {
  operationId: string;
  browserInstanceId: string;
  ownerKey: string;
  model: SessionRealtimeModel;
  incomingCall?: { callId: string; device: string; answered?: boolean | undefined } | undefined;
};

export type RenewSessionRealtimeRequest = {
  browserInstanceId: string;
  ownerKey: string;
  expectedVersion: number;
  /** Whether the caller is sharing live video right now; the server bills video minutes from it. */
  videoActive?: boolean | undefined;
};

/** What a voice model can do on a call beyond voice, as the catalog lists it. */
export type RealtimeModelCallCapabilities = {
  /** The caller can share live video (a camera, or a screen on the web). */
  videoInput: boolean;
  /** The provider can pause the call while nobody speaks. */
  standby: boolean;
  /**
   * A connection can be prepared before the call starts, so starting makes
   * no provider request. Absent from servers of earlier releases: false.
   */
  instantConnect?: boolean | undefined;
  /**
   * The offer may pre-negotiate its events data channel. Absent from servers
   * of earlier releases: false.
   */
  preNegotiatedDataChannel?: boolean | undefined;
};

export type EndSessionRealtimeRequest = RenewSessionRealtimeRequest & {
  reason: Extract<SessionRealtimeEndReason, "user_stop" | "browser_unload">;
};

/** Server instruction to end a live call now (for example, out of credits). */
export type SessionRealtimeStopInstruction = {
  code: string;
  message: string;
  /** `allowance_exhausted` only: whose limit is used up. */
  scope?: "workspace" | "member" | undefined;
  /** `allowance_exhausted` only: when the limit resets (ISO time), or null when it never does. */
  resetsAt?: string | null | undefined;
};

export type SessionRealtimeMutationResponse = {
  mode: SessionRealtimeMode;
  replay: boolean;
  /** Present on a heartbeat when the server stopped extending the lease. */
  stop?: SessionRealtimeStopInstruction | undefined;
};
