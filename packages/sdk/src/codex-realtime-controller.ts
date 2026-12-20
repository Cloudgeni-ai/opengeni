import { domException } from "./dom-compat";
import {
  CODEX_REALTIME_V3_MAX_EVENT_BYTES,
  CODEX_REALTIME_V3_PENDING_MAX_BYTES,
  CODEX_REALTIME_V3_PENDING_MAX_ENTRIES,
  createCodexRealtimeV3Bridge,
  parseCodexRealtimeV3Event,
} from "./codex-realtime-v3";
import type {
  CodexRealtimeV3Bridge,
  CodexRealtimeV3BridgeFatal,
  CodexRealtimeV3BridgeSnapshot,
  CodexRealtimeV3TranscriptEntry,
} from "./codex-realtime-v3";
import type { SessionRealtimeLifecycleProjection } from "./codex-realtime-lifecycle";
import {
  acquireCodexRealtimeMicrophone,
  codexRealtimeMicrophoneHealthy,
  CodexRealtimeMicrophoneError,
  defaultRealtimeRemoteAudio,
  startCodexRealtimeWebrtc,
} from "./codex-realtime";
import type {
  CodexRealtimeAudibleOutputState,
  CodexRealtimeConnectionHealth,
  CodexRealtimeMicrophoneErrorCode,
  CodexRealtimeWebrtcSession,
} from "./codex-realtime";
import { OpenGeniApiError } from "./errors";
import { prepareRealtimeWebrtc, type PreparedRealtimeWebrtc } from "./realtime-webrtc-preparation";
import {
  holdRealtimeConnectionTicket,
  type RealtimeConnectionTicket,
  type RealtimeConnectionTicketHolder,
} from "./realtime-connection-ticket";
import { watchRealtimeAudioFlow } from "./realtime-audio-flow";
import {
  createCallRecorder,
  type CallCaptureSources,
  type CallRecorder,
  type CallRecorderClient,
  type CallRecorderSnapshot,
} from "./call-recorder";
import type { RealtimeAudioFlowIssue, RealtimeAudioFlowWatch } from "./realtime-audio-flow";
import type {
  ActivateCodexRealtimeConnectionRequest,
  BeginSessionRealtimeRequest,
  CodexRealtimeWebrtcRequest,
  CodexRealtimeWebrtcResponse,
  GatewayRealtimeConnectRequest,
  GatewayRealtimeConnectResponse,
  PrepareSessionRealtimeConnectionRequest,
  PrepareSessionRealtimeConnectionResponse,
  SessionRealtimeWebsocketRequest,
  SessionRealtimeWebsocketResponse,
  EndSessionRealtimeRequest,
  RenewSessionRealtimeRequest,
  SessionRealtimeInboundEntry,
  SessionRealtimeMode,
  SessionRealtimeModel,
  SessionRealtimeMutationResponse,
  SyncSessionRealtimeLedgerRequest,
  SyncSessionRealtimeLedgerResponse,
  RealtimeVoiceSettings,
} from "./types";

/** Live video the caller shares on a call: a camera, or a screen on the web. */
export type RealtimeVideoSource = {
  track: MediaStreamTrack;
  kind: "camera" | "screen";
};

export { projectSessionRealtimeLifecycle } from "./codex-realtime-lifecycle";
export type { SessionRealtimeLifecycleProjection } from "./codex-realtime-lifecycle";

const HEARTBEAT_INTERVAL_MS = 10_000;
const OUTBOUND_SYNC_INTERVAL_MS = 1_000;
export const CODEX_REALTIME_NEGOTIATION_TIMEOUT_MS = 20_000;
/**
 * The id of the pre-negotiated events data channel (WARP), as in OpenAI's
 * example. Any id from 0 to 65534 works; the offer and request carry it.
 */
export const REALTIME_EVENTS_DATA_CHANNEL_ID = 4;
// How long a start waits for a connection still being prepared in advance
// before negotiating anew. It was requested earlier, so it usually finishes
// sooner than a new negotiation would.
const CONNECTION_TICKET_WAIT_MS = 1_500;
// Opengeni policy: rotate conservatively without asserting an upstream lifetime.
// The shortest documented provider session lifetime is Azure OpenAI Realtime's
// 30 minutes (OpenAI Realtime allows 60; GPT-Live documents an "expired" close
// without publishing a figure), so rotation is due at 15 minutes and is forced
// at the latest 5 minutes later, still 10 minutes inside that limit.
const DEFAULT_CONNECTION_ROTATION_INTERVAL_MS = 15 * 60_000;
const DEFAULT_CONNECTION_ROTATION_MAX_DEFERRAL_MS = 5 * 60_000;
// A due rotation waits for this much silence in both directions, so it never
// cuts the voice off mid-sentence or lands between a question and its answer.
const ROTATION_QUIET_SETTLE_MS = 3_000;
const ROTATION_QUIET_POLL_MS = 500;
const DEFAULT_RECONNECT_BACKOFF_MS = [250, 1_000, 2_000, 5_000] as const;
const MAX_BROWSER_TIMEOUT_MS = 2_147_483_647;
const OWNER_RECORD_VERSION = 1;
const OWNER_DELEGATION_REPLAY_VERSION = 1;
const OWNER_DELEGATION_REPLAY_MAX_CALLS = 4_096;
const OWNER_DELEGATION_REPLAY_MAX_BYTES = 4 * 1024 * 1024;
const SESSION_REALTIME_INBOUND_ENTRY_KEYS = new Set([
  "operationId",
  "kind",
  "role",
  "providerEventId",
  "delegationItemId",
  "text",
  "payload",
  "modelContext",
]);
const SESSION_REALTIME_INBOUND_KINDS = new Set([
  "user_transcript",
  "assistant_transcript",
  "delegation_call",
  "interruption",
  "error",
]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export type CodexRealtimeControllerStatus =
  | "idle"
  | "starting"
  | "active"
  | "stopping"
  | "recovering"
  | "lost_owner"
  | "error";

export type CodexRealtimeMicrophoneState =
  | "inactive"
  | "acquiring"
  | "active"
  | CodexRealtimeMicrophoneErrorCode;

export type CodexRealtimeDiagnosticKind =
  | "permission_failure"
  | "device_failure"
  | "autoplay_blocked"
  | "negotiation_failure"
  | "rotation"
  | "reconnect"
  | "lost_owner"
  | "terminal_stop"
  /**
   * The call is live but the microphone delivers no sound at all, so the
   * voice cannot hear the person. Clears once sound arrives.
   */
  | "no_input_audio"
  /** A reply was produced but none of its audio played. Clears once audio plays. */
  | "output_silent";

const AUDIO_FLOW_MESSAGES: Record<RealtimeAudioFlowIssue, string> = {
  no_input_audio:
    "Your microphone isn't picking up any sound, so the voice can't hear you. Check that no other app is using the microphone, or end the call and try again.",
  output_silent: "A reply arrived but couldn't be played. Check your volume and audio output.",
};

export type CodexRealtimeDiagnostic = {
  kind: CodexRealtimeDiagnosticKind;
  message: string;
  recoverable: boolean;
  connectionGeneration: number;
  attempt: number;
};

export type CodexRealtimeControllerSnapshot = {
  status: CodexRealtimeControllerStatus;
  realtimeId: string | null;
  mode: SessionRealtimeMode | null;
  bridge: CodexRealtimeV3BridgeSnapshot | null;
  microphone: CodexRealtimeMicrophoneState;
  inputMuted: boolean;
  audibleOutput: CodexRealtimeAudibleOutputState;
  outputMuted: boolean;
  connectionGeneration: number;
  reconnectAttempt: number;
  diagnostic: CodexRealtimeDiagnostic | null;
  error: string | null;
  /**
   * Set when Opengeni refused or ended deployment-funded voice for credits or
   * availability. Codes match voice input: `insufficient_credits`,
   * `allowance_exhausted`, `monthly_model_cost_limit`, plus
   * `realtime_voice_unavailable` and `region_restricted` (EU-only workspace,
   * voice model not EU). Cleared on the next start.
   */
  refusal?: CodexRealtimeRefusal | null;
  /**
   * Why the call failed, as a stable code a host words in its own language,
   * when Opengeni or the provider said: a refusal's code, the provider or
   * subscription reason, or the session state that kept voice from starting.
   * `error` keeps the server's own text for logs. Null for an uncoded failure
   * (and for a microphone failure, which `microphone` records). Cleared on the
   * next start. A custom controller that leaves this out words its own `error`.
   */
  failureCode?: CodexRealtimeFailureCode | null;
  /**
   * Live video on the call: whether the caller can share it now (the model
   * takes video and the connection negotiated it) and what they share.
   * `track` is the shared track itself, for a local preview (the controller
   * owns it and stops it when sharing ends). Absent from custom controllers;
   * treat absent as unavailable.
   */
  video?: {
    available: boolean;
    source: "camera" | "screen" | null;
    track?: MediaStreamTrack | null | undefined;
  };
  /**
   * The call's recording for the chat's agent, when the controller records
   * calls (`callRecording`): `starting` while the server creates it (audio
   * is already being captured), `recording` while it keeps up, `interrupted`
   * while uploads keep failing. A call UI shows it so the caller knows.
   * Null or absent when this call is not recorded.
   */
  recording?: CallRecorderSnapshot["state"] | null | undefined;
};

export type CodexRealtimeRefusal = { code: string; message: string };

/**
 * Stable reasons a voice call could not start or keep going, other than the
 * microphone. New codes may be added; word an unknown one generically.
 */
export type CodexRealtimeFailureCode =
  // Opengeni refused deployment-funded voice (see `refusal`).
  | "insufficient_credits"
  | "allowance_exhausted"
  | "monthly_model_cost_limit"
  | "realtime_voice_unavailable"
  | "region_restricted"
  // The connected subscription or the voice provider.
  | "incompatible"
  | "entitlement_denied"
  | "subscription_disabled"
  | "reconnect_required"
  | "credential_unavailable"
  | "model_unavailable"
  | "voice_unavailable"
  | "rate_limited"
  | "timeout"
  | "cancelled"
  | "network_error"
  | "provider_error"
  | "invalid_provider_response"
  | "invalid_request"
  // The session's state.
  | "realtime_active"
  | "control_not_active"
  | "session_cancelled";

const REALTIME_FAILURE_CODES: ReadonlySet<string> = new Set<CodexRealtimeFailureCode>([
  "insufficient_credits",
  "allowance_exhausted",
  "monthly_model_cost_limit",
  "realtime_voice_unavailable",
  "region_restricted",
  "incompatible",
  "entitlement_denied",
  "subscription_disabled",
  "reconnect_required",
  "credential_unavailable",
  "model_unavailable",
  "voice_unavailable",
  "rate_limited",
  "timeout",
  "cancelled",
  "network_error",
  "provider_error",
  "invalid_provider_response",
  "invalid_request",
  "realtime_active",
  "control_not_active",
  "session_cancelled",
]);

const REALTIME_REFUSAL_CODES = new Set([
  "insufficient_credits",
  "allowance_exhausted",
  "monthly_model_cost_limit",
  "realtime_voice_unavailable",
  "region_restricted",
]);

/** A definitive credit/availability refusal from Opengeni, with its plain message. */
export function codexRealtimeRefusal(error: unknown): CodexRealtimeRefusal | null {
  if (!(error instanceof OpenGeniApiError) || !error.code) return null;
  if (!REALTIME_REFUSAL_CODES.has(error.code)) return null;
  const message = apiErrorMessage(error);
  return {
    code: error.code,
    message:
      message ??
      (error.code === "insufficient_credits"
        ? "Live voice needs credits. Add credits to continue."
        : "Live voice is unavailable right now."),
  };
}

/**
 * The coded reason of a failed voice request: an Opengeni refusal's `code`,
 * otherwise the error's `details.reason` (the provider, subscription or
 * session-state reason). Null when the failure carries no known code.
 */
export function codexRealtimeFailureCode(error: unknown): CodexRealtimeFailureCode | null {
  // By name too, so an error from another copy of this package still reads.
  if (!(error instanceof Error) || error.name !== "OpenGeniApiError") return null;
  const { code, details } = error as { code?: unknown; details?: Record<string, unknown> };
  if (typeof code === "string" && REALTIME_REFUSAL_CODES.has(code)) {
    return code as CodexRealtimeFailureCode;
  }
  const reason = details?.reason;
  return typeof reason === "string" && REALTIME_FAILURE_CODES.has(reason)
    ? (reason as CodexRealtimeFailureCode)
    : null;
}

export type CodexRealtimeControllerClient = {
  beginSessionRealtime(
    workspaceId: string,
    sessionId: string,
    request: BeginSessionRealtimeRequest,
  ): Promise<SessionRealtimeMutationResponse>;
  heartbeatSessionRealtime(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: RenewSessionRealtimeRequest,
  ): Promise<SessionRealtimeMutationResponse>;
  negotiateCodexRealtimeWebrtc(
    workspaceId: string,
    sessionId: string,
    request: CodexRealtimeWebrtcRequest,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<CodexRealtimeWebrtcResponse>;
  /**
   * Prepare a provider connection in advance (Instant Connect). Optional:
   * without it, calls negotiate when they start.
   */
  prepareSessionRealtimeWebrtcConnection?(
    workspaceId: string,
    sessionId: string,
    request: PrepareSessionRealtimeConnectionRequest,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<PrepareSessionRealtimeConnectionResponse>;
  negotiateRealtimeWebsocket?(
    workspaceId: string,
    sessionId: string,
    request: SessionRealtimeWebsocketRequest,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<SessionRealtimeWebsocketResponse>;
  /** @deprecated Implement negotiateRealtimeWebsocket. */
  negotiateGatewayRealtime?(
    workspaceId: string,
    sessionId: string,
    request: GatewayRealtimeConnectRequest,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<GatewayRealtimeConnectResponse>;
  /** @deprecated Implement negotiateRealtimeWebsocket. */
  negotiateXaiSubscriptionRealtime?(
    workspaceId: string,
    sessionId: string,
    request: GatewayRealtimeConnectRequest,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<GatewayRealtimeConnectResponse>;
  activateCodexRealtimeConnection(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    connectionId: string,
    request: ActivateCodexRealtimeConnectionRequest,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<SessionRealtimeMutationResponse>;
  syncSessionRealtimeLedger(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: SyncSessionRealtimeLedgerRequest,
  ): Promise<SyncSessionRealtimeLedgerResponse>;
  endSessionRealtime(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: EndSessionRealtimeRequest,
  ): Promise<SessionRealtimeMutationResponse>;
};

export type CodexRealtimeOwnerStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Canonical browser-owner storage namespace for a public realtime model. */
export function sessionRealtimeOwnerStorageNamespace(model: SessionRealtimeModel): string {
  if (model === "opengeni-azure/gpt-live-1") return "azure-live-owner";
  if (model.startsWith("opengeni-openai/") || model.startsWith("workspace-openai/")) {
    return "gpt-live-owner";
  }
  if (model === "gpt-live-1-boulder-alpha") return "codex-realtime-owner";
  if (model === "supergrok/grok-voice-think-fast-2.0") return "xai-realtime-owner";
  return "gateway-realtime-owner";
}

/** Canonical browser-owner storage key shared by the SDK controller and React facade. */
export function sessionRealtimeOwnerStorageKey(
  workspaceId: string,
  sessionId: string,
  model: SessionRealtimeModel,
): string {
  return ownerStorageKey(workspaceId, sessionId, sessionRealtimeOwnerStorageNamespace(model));
}

/**
 * Preserve the existing pre-controller owner-presence projection used by the
 * lazy React control. The controller remains the sole authority that validates
 * or removes malformed records once it is constructed.
 */
export function hasStoredSessionRealtimeOwnerProof(input: {
  workspaceId: string;
  sessionId: string;
  model: SessionRealtimeModel;
  storage?: CodexRealtimeOwnerStorage | undefined;
}): boolean {
  const storage = input.storage ?? defaultStorage();
  if (!storage) return false;
  try {
    return (
      storage.getItem(
        sessionRealtimeOwnerStorageKey(input.workspaceId, input.sessionId, input.model),
      ) !== null
    );
  } catch {
    return false;
  }
}

export type CreateCodexRealtimeControllerOptions = {
  client: CodexRealtimeControllerClient;
  workspaceId: string;
  sessionId: string;
  storage?: CodexRealtimeOwnerStorage | undefined;
  /**
   * Element that plays the voice's replies. Optional: without one the
   * controller plays them through its own detached audio element.
   */
  remoteAudio?: HTMLAudioElement | undefined;
  createPeerConnection?: (() => RTCPeerConnection) | undefined;
  getUserMedia?: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | undefined;
  randomUUID?: (() => string) | undefined;
  now?: (() => Date) | undefined;
  setInterval?: ((callback: () => void, delayMs: number) => unknown) | undefined;
  clearInterval?: ((handle: unknown) => void) | undefined;
  setTimeout?: ((callback: () => void, delayMs: number) => unknown) | undefined;
  clearTimeout?: ((handle: unknown) => void) | undefined;
  negotiationTimeoutMs?: number | undefined;
  connectionRotationIntervalMs?: number | undefined;
  /**
   * How long a due rotation may wait for a quiet moment (the voice not
   * speaking, nothing just said or sent) before it rotates anyway. Defaults to
   * five minutes.
   */
  connectionRotationMaxDeferralMs?: number | undefined;
  reconnectBackoffMs?: readonly number[] | undefined;
  /** Defaults to connected Codex; alternate transports opt in explicitly. */
  model?: SessionRealtimeModel | undefined;
  ownerStorageNamespace?: string | undefined;
  startTransport?: RealtimeControllerTransportStarter | undefined;
  /** Alternate WebRTC transports can share local offer preparation. */
  prepareWebrtc?: boolean | undefined;
  /** Model-visible application context captured with each durable realtime message. */
  getModelContext?: (() => string | undefined) | undefined;
  /**
   * BCP 47 tag of the language the person speaks (for example `nb-NO`), read
   * whenever a provider connection opens. Models that hold a conversation in
   * one fixed language (catalog entries with `languages`) listen and reply in
   * it; the others detect the spoken language themselves.
   */
  getLanguage?: (() => string | undefined) | undefined;
  /**
   * Voice settings for this session's voice (voice, language, turn eagerness),
   * read whenever a provider connection opens. Each set field overrides the
   * workspace's saved settings for the model; settings the model does not
   * offer (see its catalog entry) are ignored.
   */
  getVoiceSettings?: (() => RealtimeVoiceSettings | undefined) | undefined;
  /**
   * Negotiate live video, so the caller can share a camera or screen with
   * `setVideoSource`. Only for a model whose catalog entry has
   * `capabilities.videoInput`; transports without video ignore it.
   */
  video?: boolean | undefined;
  /**
   * Prepare the provider connection in advance when `prepare()` is called
   * (the caller hovers or opens the call), so starting makes no provider
   * request. Only for a model whose catalog entry has
   * `capabilities.instantConnect`; other transports ignore it.
   */
  instantConnect?: boolean | undefined;
  /**
   * Pre-negotiate the events data channel (WARP). Only for a model whose
   * catalog entry has `capabilities.preNegotiatedDataChannel`; other
   * transports ignore it.
   */
  preNegotiatedDataChannel?: boolean | undefined;
  /**
   * Record the call for the chat's agent, which can then fetch exact
   * stretches of what the caller said and showed. Best-effort and private to
   * the caller; it never affects the call. Omit to not record.
   */
  callRecording?: { client: CallRecorderClient; sources: CallCaptureSources } | undefined;
};

export type RealtimeControllerTransportStarter = (input: {
  prepared?: PreparedRealtimeWebrtc | undefined;
  /** A connection prepared in advance for the prepared offer; start with its SDP. */
  connectionTicket?: RealtimeConnectionTicket | undefined;
  /** Pre-negotiate the events channel of a new (unprepared) offer with this id. */
  dataChannelId?: number | undefined;
  client: CodexRealtimeControllerClient;
  workspaceId: string;
  sessionId: string;
  realtimeId: string;
  operationId: string;
  browserInstanceId: string;
  ownerKey: string;
  expectedVersion: number;
  expectedConnectionEpoch: number;
  rotate: boolean;
  /** BCP 47 tag of the language the person speaks, when the host supplied one. */
  language?: string | undefined;
  /** Voice settings for this connection, when the host supplied them. */
  voiceSettings?: RealtimeVoiceSettings | undefined;
  signal: AbortSignal;
  media: MediaStream;
  onEventsCreated(events: RTCDataChannel): void;
  onAudibleOutputState(state: CodexRealtimeAudibleOutputState): void;
  onMicrophoneEnded(): void;
  onConnectionHealth(health: CodexRealtimeConnectionHealth): void;
}) => Promise<CodexRealtimeWebrtcSession>;

export type CodexRealtimeController = {
  /** Prepare local transport only. Does not capture audio or begin a server/provider call. */
  prepare?(): Promise<void>;
  /** Connect during ring only with an audio device that gates capture/playback until Answer; hold context delivery. */
  prepareIncoming?(input: { callId: string; device: string }): Promise<void>;
  /**
   * What a call would start with changed (the conversation, instructions or
   * voice settings): refresh the connection prepared in advance, if any, so
   * starting needs no request. A start never uses stale context either way:
   * the server checks the prepared session against the current one.
   */
  refreshPreparation?(): void;
  /**
   * Drop an unused preparation (local offer and prepared connection), for
   * example while the page or app is in the background. `prepare()` makes a
   * new one. Does nothing while a call starts or runs.
   */
  releasePreparation?(): void;
  snapshot(): CodexRealtimeControllerSnapshot;
  subscribe(listener: (snapshot: CodexRealtimeControllerSnapshot) => void): () => void;
  /**
   * Start a call. Resolves once voice is live, or without connecting when
   * `stop()` ended the start first: a cancelled start is not a failure.
   */
  start(): Promise<void>;
  observeLifecycle(lifecycle: SessionRealtimeLifecycleProjection | null): Promise<void>;
  heartbeat(): Promise<void>;
  flush(): Promise<void>;
  ingestProviderEvent(payload: string): Promise<void>;
  retry(): Promise<void>;
  retryAudibleOutput(): Promise<boolean>;
  setInputMuted(muted: boolean): void;
  setOutputMuted(muted: boolean): void;
  /**
   * Share a camera or screen track on the call, or stop sharing with null.
   * The controller owns the track from here: it stops it when sharing is
   * replaced or stopped, or the call ends. Available while
   * `snapshot().video.available`.
   */
  setVideoSource?(source: RealtimeVideoSource | null): Promise<void>;
  stop(): Promise<void>;
  /** Close browser resources but retain owner proof for truthful reload recovery. */
  close(): void;
};

/** A local offer prepared before the call starts, with its connection prepared in advance. */
type Preparation = {
  abort: AbortController;
  task: Promise<PreparedRealtimeWebrtc>;
  /** The connection prepared in advance for this offer (Instant Connect). */
  ticket: RealtimeConnectionTicketHolder | null;
};

type OwnerRecord = {
  version: typeof OWNER_RECORD_VERSION;
  workspaceId: string;
  sessionId: string;
  operationId: string;
  browserInstanceId: string;
  ownerKey: string;
  delegationReplay?: OwnerDelegationReplay | undefined;
  /** What was said since the last delegation, so a reload keeps it for the next one. */
  undelegatedTranscript?: CodexRealtimeV3TranscriptEntry[] | undefined;
};

type OwnerDelegationReplay = {
  version: typeof OWNER_DELEGATION_REPLAY_VERSION;
  acceptedDelegationItemIds: string[];
  pendingDelegations: SessionRealtimeInboundEntry[];
};

type ConnectionRuntime = {
  generation: number;
  transport: CodexRealtimeWebrtcSession;
  bridge: CodexRealtimeV3Bridge;
  /** Watches the live call for silent audio; absent where stats are unavailable. */
  audioFlow: RealtimeAudioFlowWatch | null;
};

type RecoveryCause = "rotation" | "reconnect" | "microphone" | "reload" | "manual";

/**
 * Compose the existing lifecycle API, WebRTC transport, and durable V3 bridge
 * into one indefinitely rotating browser owner. Provider protocol semantics stay
 * below this seam; this controller owns only browser resources and connection
 * generations.
 */
export function createCodexRealtimeController(
  options: CreateCodexRealtimeControllerOptions,
): CodexRealtimeController {
  const storage = options.storage ?? defaultStorage();
  const storageKey = ownerStorageKey(
    options.workspaceId,
    options.sessionId,
    options.ownerStorageNamespace,
  );
  const model = options.model ?? "gpt-live-1-boulder-alpha";
  // Every connection of this controller plays through one element, so a
  // rotation hands playback over instead of opening a second output.
  let ownRemoteAudio: HTMLAudioElement | undefined;
  const remoteAudio = (): HTMLAudioElement | undefined =>
    options.remoteAudio ?? (ownRemoteAudio ??= defaultRealtimeRemoteAudio());
  const randomUUID = options.randomUUID ?? defaultRandomUUID;
  const now = options.now ?? (() => new Date());
  const scheduleInterval =
    options.setInterval ?? ((callback, delay) => globalThis.setInterval(callback, delay));
  const unscheduleInterval =
    options.clearInterval ??
    ((handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>));
  const scheduleTimeout =
    options.setTimeout ?? ((callback, delay) => globalThis.setTimeout(callback, delay));
  const unscheduleTimeout =
    options.clearTimeout ??
    ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
  const rotationInterval = positiveDuration(
    options.connectionRotationIntervalMs ?? DEFAULT_CONNECTION_ROTATION_INTERVAL_MS,
    "connection rotation interval",
  );
  const rotationMaxDeferral =
    options.connectionRotationMaxDeferralMs ?? DEFAULT_CONNECTION_ROTATION_MAX_DEFERRAL_MS;
  if (!Number.isSafeInteger(rotationMaxDeferral) || rotationMaxDeferral < 0) {
    throw new Error("Codex realtime connection rotation max deferral is invalid");
  }
  const negotiationTimeout = positiveDuration(
    options.negotiationTimeoutMs ?? CODEX_REALTIME_NEGOTIATION_TIMEOUT_MS,
    "negotiation timeout",
  );
  const reconnectBackoff = validateReconnectBackoff(
    options.reconnectBackoffMs ?? DEFAULT_RECONNECT_BACKOFF_MS,
  );
  const listeners = new Set<(snapshot: CodexRealtimeControllerSnapshot) => void>();
  let owner: OwnerRecord | null = readOwnerRecord(storage, storageKey, options);
  let state: CodexRealtimeControllerSnapshot = {
    status: owner ? "recovering" : "idle",
    realtimeId: null,
    mode: null,
    bridge: null,
    microphone: "inactive",
    inputMuted: false,
    audibleOutput: "inactive",
    outputMuted: false,
    connectionGeneration: 0,
    reconnectAttempt: 0,
    diagnostic: null,
    error: null,
    refusal: null,
    failureCode: null,
    video: { available: false, source: null, track: null },
  };
  let active: ConnectionRuntime | null = null;
  // The default connected-Codex transport carries no video; GPT-Live ones do.
  const negotiateVideo = options.video === true && options.startTransport !== undefined;
  // Likewise, only alternate WebRTC transports opt in to Instant Connect and
  // the pre-negotiated events channel (the Codex call endpoint has neither).
  const instantConnect =
    options.instantConnect === true &&
    options.startTransport !== undefined &&
    options.prepareWebrtc === true;
  const preparedDataChannelId =
    options.preNegotiatedDataChannel === true &&
    options.startTransport !== undefined &&
    options.prepareWebrtc === true
      ? REALTIME_EVENTS_DATA_CHANNEL_ID
      : undefined;
  // The shared video, kept across connection rotations, and whether the live
  // connection is sending it (what the server bills video minutes from).
  let videoSource: RealtimeVideoSource | null = null;
  let videoSending = false;
  let pendingAbort: AbortController | null = null;
  let pendingGeneration: number | null = null;
  let microphone: MediaStream | null = null;
  // One recording per call, kept across connection rotations and microphone changes.
  let callRecorder: (CallRecorder & { realtimeId: string }) | null = null;
  let heartbeatTimer: unknown = null;
  let syncTimer: unknown = null;
  let rotationTimer: unknown = null;
  let reconnectTimer: unknown = null;
  let negotiationTimer: unknown = null;
  let lostOwnerExpiryTimer: unknown = null;
  let closed = false;
  let stopping = false;
  // Counts the host's stop() and close() calls. A start that one of them cut
  // short was cancelled, not failed: it ends quietly instead of rejecting.
  let cancellations = 0;
  // The microphone a starting call warms up while the server admits it.
  // Closing browser resources (a stop, an end) abandons it, so a capture that
  // completes after the stop is released instead of kept.
  let startupMicrophone: AbortController | null = null;
  // Signals a stop or close aborted. Their abort is the call ending, so a
  // microphone wait they cut short is no microphone failure, also where the
  // runtime's abort carries no reason (React Native).
  const retiredSignals = new WeakSet<AbortSignal>();
  const retire = (controller: AbortController | null, reason: string): void => {
    if (!controller) return;
    retiredSignals.add(controller.signal);
    controller.abort(domException(reason, "AbortError"));
  };
  let generation = 0;
  let reconnectAttempt = 0;
  let recoveryTerminal = false;
  // Whether this mode ever reached a live provider connection. A definitive
  // failure before that ends the mode instead of leaving an empty call open.
  let connectedInMode = false;
  let mutationTail = Promise.resolve();
  let connectionTask: Promise<void> | null = null;
  const acceptedDelegationItemIds = new Set(
    owner?.delegationReplay?.acceptedDelegationItemIds ?? [],
  );
  const pendingDelegations = new Map(
    (owner?.delegationReplay?.pendingDelegations ?? []).flatMap((entry) =>
      entry.delegationItemId ? [[entry.delegationItemId, entry] as const] : [],
    ),
  );
  // Shared by every provider connection of this call, like the delegation
  // replay state: a reconnect must not drop what was said since the last
  // delegation.
  const undelegatedTranscript: CodexRealtimeV3TranscriptEntry[] = [
    ...(owner?.undelegatedTranscript ?? []),
  ];
  const persistUndelegatedTranscript = (
    entries: readonly CodexRealtimeV3TranscriptEntry[],
  ): void => {
    if (!owner || !storage) return;
    const next: OwnerRecord = { ...owner, undelegatedTranscript: [...entries] };
    try {
      storage.setItem(storageKey, JSON.stringify(next));
      owner = next;
    } catch {
      // Best effort: the live call keeps the transcript in memory.
    }
  };

  const invalidateStoredOwner = (): void => {
    try {
      storage?.removeItem(storageKey);
    } catch {
      // Best effort only. The bridge still fails closed and retains the exact
      // in-memory snapshot for this controller's bounded recovery attempts.
    }
  };

  const persistDelegationReplay = (input: {
    acceptedDelegationItemIds: ReadonlySet<string>;
    pendingDelegations: ReadonlyMap<string, SessionRealtimeInboundEntry>;
  }): void => {
    if (!owner || !storage) return;
    const delegationReplay: OwnerDelegationReplay = {
      version: OWNER_DELEGATION_REPLAY_VERSION,
      acceptedDelegationItemIds: [...input.acceptedDelegationItemIds],
      pendingDelegations: [...input.pendingDelegations.values()],
    };
    if (
      delegationReplay.pendingDelegations.length > CODEX_REALTIME_V3_PENDING_MAX_ENTRIES ||
      delegationReplay.acceptedDelegationItemIds.length +
        delegationReplay.pendingDelegations.length >
        OWNER_DELEGATION_REPLAY_MAX_CALLS
    ) {
      invalidateStoredOwner();
      throw new Error("Realtime delegation replay journal exceeded its call limit");
    }
    const next: OwnerRecord = { ...owner, delegationReplay };
    const serialized = JSON.stringify(next);
    if (new TextEncoder().encode(serialized).byteLength > OWNER_DELEGATION_REPLAY_MAX_BYTES) {
      invalidateStoredOwner();
      throw new Error("Realtime delegation replay journal exceeded its byte limit");
    }
    try {
      storage.setItem(storageKey, serialized);
    } catch (error) {
      // Never leave older ownership proof reloadable without the delegation
      // snapshot that the active bridge just froze.
      invalidateStoredOwner();
      throw error;
    }
    owner = next;
  };

  const publish = (patch: Partial<CodexRealtimeControllerSnapshot>): void => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener({ ...state });
  };

  const diagnostic = (
    kind: CodexRealtimeDiagnosticKind,
    message: string,
    recoverable: boolean,
    targetGeneration = state.connectionGeneration,
  ): CodexRealtimeDiagnostic => ({
    kind,
    message,
    recoverable,
    connectionGeneration: targetGeneration,
    attempt: reconnectAttempt,
  });

  const exclusive = async <T>(operation: () => Promise<T>): Promise<T> => {
    const pending = mutationTail.then(operation, operation);
    mutationTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return await pending;
  };

  const stopTimers = (): void => {
    if (heartbeatTimer !== null) unscheduleInterval(heartbeatTimer);
    if (syncTimer !== null) unscheduleInterval(syncTimer);
    if (rotationTimer !== null) unscheduleTimeout(rotationTimer);
    if (reconnectTimer !== null) unscheduleTimeout(reconnectTimer);
    if (negotiationTimer !== null) unscheduleTimeout(negotiationTimer);
    if (lostOwnerExpiryTimer !== null) unscheduleTimeout(lostOwnerExpiryTimer);
    heartbeatTimer = null;
    syncTimer = null;
    rotationTimer = null;
    reconnectTimer = null;
    negotiationTimer = null;
    lostOwnerExpiryTimer = null;
  };

  const stopNegotiationTimers = (): void => {
    if (heartbeatTimer !== null) unscheduleInterval(heartbeatTimer);
    if (rotationTimer !== null) unscheduleTimeout(rotationTimer);
    if (reconnectTimer !== null) unscheduleTimeout(reconnectTimer);
    if (negotiationTimer !== null) unscheduleTimeout(negotiationTimer);
    heartbeatTimer = null;
    rotationTimer = null;
    reconnectTimer = null;
    negotiationTimer = null;
  };

  const clearNegotiationTimer = (): void => {
    if (negotiationTimer !== null) unscheduleTimeout(negotiationTimer);
    negotiationTimer = null;
  };

  const releaseMicrophone = (): void => {
    const current = microphone;
    microphone = null;
    callRecorder?.setMicrophone(null);
    current?.getTracks().forEach((track) => track.stop());
    publish({ microphone: "inactive" });
  };

  const ensureCallRecorder = (realtimeId: string): void => {
    const recording = options.callRecording;
    if (!recording || !microphone) return;
    if (callRecorder?.realtimeId === realtimeId) return;
    endCallRecording();
    try {
      let current: (CallRecorder & { realtimeId: string }) | null = null;
      const recorder = createCallRecorder({
        client: recording.client,
        workspaceId: options.workspaceId,
        sessionId: options.sessionId,
        realtimeId,
        microphone,
        sources: recording.sources,
        randomUUID,
        // The recorder keeps its own monotonic clock: only durations leave the device.
        onChange: (snapshot) => {
          // Counters change with every batch; listeners hear only a new state.
          if (current && callRecorder === current && state.recording !== snapshot.state) {
            publish({ recording: snapshot.state });
          }
        },
      });
      current = Object.assign(recorder, { realtimeId });
      callRecorder = current;
      publish({ recording: recorder.snapshot().state });
      recorder.setMuted(state.inputMuted);
      if (videoSource) recorder.setVideoTrack(videoSource.track);
    } catch {
      callRecorder = null;
    }
  };

  const endCallRecording = (): void => {
    const current = callRecorder;
    callRecorder = null;
    if (current && state.recording != null) publish({ recording: null });
    void current?.stop().catch(() => undefined);
  };

  const closeActive = (): void => {
    const current = active;
    active = null;
    videoSending = false;
    current?.audioFlow?.stop();
    current?.bridge.close();
    current?.transport.stop();
    publish({
      bridge: null,
      audibleOutput: "inactive",
      video: {
        available: false,
        source: videoSource?.kind ?? null,
        track: videoSource?.track ?? null,
      },
    });
  };

  const publishVideo = (): void => {
    publish({
      video: {
        available: active?.transport.setVideoTrack !== undefined,
        source: videoSource?.kind ?? null,
        track: videoSource?.track ?? null,
      },
    });
  };

  // Put the shared video on a connection and tell its voice model.
  const applyVideo = async (runtime: ConnectionRuntime): Promise<void> => {
    const transport = runtime.transport;
    if (!transport.setVideoTrack) return;
    const source = videoSource;
    const sent = await transport.setVideoTrack(source?.track ?? null);
    if (active !== runtime || videoSource !== source) return;
    videoSending = sent && source !== null;
    transport.announceVideo?.(videoSending ? source!.kind : null);
  };

  const releaseVideoSource = (): void => {
    const current = videoSource;
    videoSource = null;
    videoSending = false;
    callRecorder?.setVideoTrack(null);
    if (current) {
      current.track.removeEventListener?.("ended", onVideoTrackEnded);
      current.track.stop();
    }
  };

  const onVideoTrackEnded = (): void => {
    // The caller ended sharing outside the app (the browser's own stop button).
    void setVideoSource(null).catch(() => undefined);
  };

  const setVideoSource = async (source: RealtimeVideoSource | null): Promise<void> => {
    if (source && !negotiateVideo) {
      source.track.stop();
      throw new Error("This voice model does not take live video");
    }
    if (source?.track === videoSource?.track && source?.kind === videoSource?.kind) return;
    const wasSending = videoSending;
    releaseVideoSource();
    if (source) {
      videoSource = source;
      source.track.addEventListener?.("ended", onVideoTrackEnded);
      callRecorder?.setVideoTrack(source.track);
    }
    publishVideo();
    const runtime = active;
    if (runtime) await applyVideo(runtime);
    // Video minutes are billed from the server's own clock: report the change now.
    if (wasSending !== videoSending && state.mode?.state === "active") {
      void heartbeat().catch(() => undefined);
    }
  };

  let preparation: Preparation | null = null;
  let incoming: {
    callId: string;
    device: string;
    answered: boolean;
    accepted: Promise<void>;
    accept(): void;
    task: Promise<void> | null;
  } | null = null;
  const prepare = async (): Promise<void> => {
    if (closed || stopping || active) return;
    if (preparation) {
      await preparation.task;
      return;
    }
    if (options.startTransport && !options.prepareWebrtc) return;
    const abort = new AbortController();
    const entry: Preparation = {
      abort,
      task: prepareRealtimeWebrtc({
        createPeerConnection: options.createPeerConnection ?? (() => new RTCPeerConnection()),
        signal: abort.signal,
        ...(negotiateVideo ? { video: true } : {}),
        ...(preparedDataChannelId === undefined ? {} : { dataChannelId: preparedDataChannelId }),
      }),
      ticket: null,
    };
    preparation = entry;
    let prepared: PreparedRealtimeWebrtc;
    try {
      prepared = await entry.task;
    } catch (error) {
      if (preparation === entry) preparation = null;
      throw error;
    }
    const offer = prepared.offer();
    const prepareConnection = options.client.prepareSessionRealtimeWebrtcConnection;
    if (
      instantConnect &&
      offer &&
      prepareConnection &&
      preparation === entry &&
      !abort.signal.aborted
    ) {
      // In the background: preparing only shortens a start that may follow.
      entry.ticket = holdRealtimeConnectionTicket({
        peerConnection: prepared.peerConnection,
        offer,
        model,
        prepare: (request, requestOptions) =>
          prepareConnection.call(
            options.client,
            options.workspaceId,
            options.sessionId,
            request,
            requestOptions,
          ),
        now: () => now().getTime(),
        setTimeout: scheduleTimeout,
        clearTimeout: unscheduleTimeout,
      });
      abort.signal.addEventListener("abort", () => entry.ticket?.stop(), { once: true });
    }
  };

  const closeBrowserResources = (releaseMedia = true): void => {
    preparation?.abort.abort(domException("Realtime preparation retired", "AbortError"));
    preparation = null;
    retire(startupMicrophone, "Realtime startup ended");
    startupMicrophone = null;
    stopTimers();
    retire(pendingAbort, "Codex realtime browser owner closed");
    pendingAbort = null;
    pendingGeneration = null;
    closeActive();
    if (releaseMedia) {
      releaseVideoSource();
      releaseMicrophone();
      publish({ video: { available: false, source: null, track: null } });
    }
  };

  const clearOwner = (): void => {
    owner = null;
    storage?.removeItem(storageKey);
    acceptedDelegationItemIds.clear();
    pendingDelegations.clear();
    undelegatedTranscript.length = 0;
  };

  const transitionEnded = (message = "Realtime mode ended"): void => {
    incoming = null;
    stopping = false;
    connectionTask = null;
    closeBrowserResources();
    endCallRecording();
    clearOwner();
    reconnectAttempt = 0;
    recoveryTerminal = false;
    publish({
      status: "idle",
      realtimeId: null,
      mode: null,
      bridge: null,
      inputMuted: false,
      outputMuted: false,
      reconnectAttempt: 0,
      diagnostic: diagnostic("terminal_stop", message, false),
      error: null,
      failureCode: null,
    });
  };

  let microphoneAcquisition: Promise<MediaStream> | null = null;
  const ensureMicrophone = async (
    replace: boolean,
    signal: AbortSignal,
    warmup = false,
  ): Promise<MediaStream> => {
    if (!replace && codexRealtimeMicrophoneHealthy(microphone)) return microphone!;
    if (!replace && microphoneAcquisition) {
      // Startup acquires the microphone alongside the begin request; the
      // connection joins that acquisition instead of prompting twice.
      try {
        return await abortable(microphoneAcquisition, signal);
      } catch (error) {
        throw publishMicrophoneFailure(error, signal);
      }
    }
    const acquisition = acquireMicrophone(signal, warmup);
    microphoneAcquisition = acquisition;
    try {
      return await acquisition;
    } finally {
      if (microphoneAcquisition === acquisition) microphoneAcquisition = null;
    }
  };

  const acquireMicrophone = async (signal: AbortSignal, warmup: boolean): Promise<MediaStream> => {
    releaseMicrophone();
    publish({ microphone: "acquiring" });
    try {
      const acquired = await acquireCodexRealtimeMicrophone({
        signal,
        getUserMedia: options.getUserMedia,
      });
      if (closed || stopping || signal.aborted) {
        acquired.getTracks().forEach((track) => track.stop());
        throw signal.reason ?? domException("Aborted", "AbortError");
      }
      microphone = acquired;
      callRecorder?.setMicrophone(acquired);
      for (const track of acquired.getAudioTracks()) track.enabled = !state.inputMuted;
      publish({ microphone: "active" });
      return acquired;
    } catch (error) {
      // A cancelled warmup is not a microphone failure: startup either failed
      // for its own reason or ended before it needed the microphone.
      if (warmup && signal.aborted) {
        if (state.microphone === "acquiring") publish({ microphone: "inactive" });
        throw error;
      }
      throw publishMicrophoneFailure(error, signal);
    }
  };

  const publishMicrophoneFailure = (error: unknown, signal: AbortSignal): unknown => {
    // Stopping or closing aborts the capture on purpose; that is no failure.
    if (closed || stopping || retiredSignals.has(signal)) return error;
    const microphoneError =
      error instanceof CodexRealtimeMicrophoneError
        ? error
        : signal.aborted && state.microphone === "acquiring"
          ? new CodexRealtimeMicrophoneError(
              "acquisition_failed",
              "Microphone did not become available before voice startup timed out",
            )
          : null;
    if (!microphoneError) return error;
    const kind =
      microphoneError.code === "permission_denied" ? "permission_failure" : "device_failure";
    publish({
      microphone: microphoneError.code,
      status: state.mode?.state === "active" ? "recovering" : "error",
      diagnostic: diagnostic(kind, microphoneError.message, true),
      error: microphoneError.message,
    });
    return microphoneError;
  };

  const syncForGeneration = async (
    targetGeneration: number,
    realtimeId: string,
    request: SyncSessionRealtimeLedgerRequest,
  ): Promise<SyncSessionRealtimeLedgerResponse> =>
    await exclusive(async () => {
      const current = state.mode;
      if (
        !owner ||
        !current ||
        current.id !== realtimeId ||
        current.state !== "active" ||
        active?.generation !== targetGeneration
      ) {
        throw new Error("Codex realtime connection generation is no longer active");
      }
      return await options.client.syncSessionRealtimeLedger(
        options.workspaceId,
        options.sessionId,
        realtimeId,
        { ...request, expectedVersion: current.version },
      );
    });

  const onAudibleOutput = (
    targetGeneration: number,
    next: CodexRealtimeAudibleOutputState,
  ): void => {
    if (active?.generation !== targetGeneration || closed || stopping) return;
    if (next === "blocked") {
      const message =
        "Browser blocked audible realtime output. Use Resume audio to continue listening.";
      publish({
        audibleOutput: next,
        diagnostic: diagnostic("autoplay_blocked", message, true),
        error: message,
      });
      return;
    }
    publish({
      audibleOutput: next,
      ...(next === "audible" ? { error: null } : {}),
    });
  };

  // Say so when a live call is silent on one side instead of leaving the
  // person talking to nothing; clear it once audio flows again.
  const onAudioFlowIssue = (
    targetGeneration: number,
    issue: RealtimeAudioFlowIssue | null,
  ): void => {
    if (closed || stopping || active?.generation !== targetGeneration) return;
    const current = state.diagnostic?.kind;
    const showing = current === "no_input_audio" || current === "output_silent";
    if (issue === null) {
      if (showing) publish({ diagnostic: null, error: null });
      return;
    }
    if (state.status !== "active") return;
    const message = AUDIO_FLOW_MESSAGES[issue];
    publish({ diagnostic: diagnostic(issue, message, true, targetGeneration), error: message });
  };

  const startAudioFlow = (
    targetGeneration: number,
    transport: CodexRealtimeWebrtcSession,
  ): RealtimeAudioFlowWatch | null => {
    const peerConnection = transport.peerConnection as RTCPeerConnection | null | undefined;
    if (!peerConnection || typeof peerConnection.getStats !== "function") return null;
    return watchRealtimeAudioFlow({
      peerConnection,
      inputMuted: () => state.inputMuted,
      // Blocked playback already has its own diagnostic and remedy.
      outputMuted: () => state.outputMuted || state.audibleOutput === "blocked",
      onIssue: (issue) => onAudioFlowIssue(targetGeneration, issue),
      now: () => now().getTime(),
      setInterval: scheduleInterval,
      clearInterval: unscheduleInterval,
    });
  };

  const startActiveIntervals = (): void => {
    if (heartbeatTimer === null) {
      heartbeatTimer = scheduleInterval(() => {
        void heartbeat().catch((error) => {
          if (!closed && !stopping) {
            publish({ error: safeError(error) });
            scheduleRecovery("reconnect", false);
          }
        });
      }, HEARTBEAT_INTERVAL_MS);
    }
    if (syncTimer === null) {
      syncTimer = scheduleInterval(() => {
        void flush().catch((error) => {
          if (!closed && !stopping) publish({ error: safeError(error) });
        });
      }, OUTBOUND_SYNC_INTERVAL_MS);
    }
  };

  const scheduleRecovery = (
    cause: RecoveryCause,
    replaceMicrophone: boolean,
    immediate = false,
  ): void => {
    if (closed || stopping || recoveryTerminal || !owner || state.mode?.state !== "active") return;
    if (connectionTask || reconnectTimer !== null) return;
    if (rotationTimer !== null) unscheduleTimeout(rotationTimer);
    rotationTimer = null;
    startActiveIntervals();
    const kind =
      cause === "rotation" ? "rotation" : cause === "microphone" ? "device_failure" : "reconnect";
    const message =
      cause === "rotation"
        ? "Rotating the finite provider connection"
        : cause === "microphone"
          ? "Recovering microphone and realtime connection"
          : "Recovering the realtime provider connection";
    publish({
      status: "recovering",
      reconnectAttempt,
      diagnostic: diagnostic(kind, message, true),
      error: cause === "rotation" ? null : message,
    });
    const delay = immediate
      ? 0
      : reconnectBackoff[Math.min(reconnectAttempt, reconnectBackoff.length - 1)]!;
    reconnectTimer = scheduleTimeout(() => {
      reconnectTimer = null;
      const record = owner;
      const mode = state.mode;
      if (connectionTask || !record || !mode || closed || stopping || mode.state !== "active") {
        return;
      }
      connectionTask = establish(record, mode, cause, true, replaceMicrophone)
        .then(() => {
          reconnectAttempt = 0;
          publish({ reconnectAttempt: 0 });
        })
        .catch(async (error: unknown) => {
          connectionTask = null;
          await handleConnectionFailure(error, cause, replaceMicrophone);
        })
        .finally(() => {
          connectionTask = null;
        });
    }, delay);
  };

  const handleConnectionFailure = async (
    error: unknown,
    cause: RecoveryCause,
    replaceMicrophone: boolean,
  ): Promise<void> => {
    if (closed || stopping || isAbortError(error)) return;
    const message = safeError(error);
    if (error instanceof CodexRealtimeMicrophoneError) {
      if (error.code !== "track_ended" && !connectedInMode) {
        // No conversation exists yet: end the call and say how to fix the
        // microphone instead of holding an empty "reconnecting" call open.
        await endAfterFailure(microphoneFailureMessage(error), { microphone: error.code });
        return;
      }
      if (error.code === "track_ended" && state.mode?.state === "active") {
        reconnectAttempt += 1;
        publish({
          status: "recovering",
          microphone: error.code,
          reconnectAttempt,
          diagnostic: diagnostic("device_failure", error.message, true),
          error: error.message,
        });
        scheduleRecovery("microphone", true);
      } else if (state.mode?.state === "active") {
        // Keep the owned mode alive while an explicit permission/device retry
        // waits for a user gesture; no provider connection is claimed healthy.
        startActiveIntervals();
      }
      return;
    }
    if (error instanceof OpenGeniApiError && error.status === 404) {
      transitionEnded("Realtime owner no longer exists");
      return;
    }
    const refusal = codexRealtimeRefusal(error);
    if (refusal) {
      await endForRefusal(refusal);
      return;
    }
    if (error instanceof OpenGeniApiError && error.status === 409 && error.retryable && owner) {
      try {
        const reconciled = await begin(owner, true, false);
        if (!reconciled || reconciled.state === "ended") return;
      } catch (reconcileError) {
        if (reconcileError instanceof OpenGeniApiError && !reconcileError.retryable) {
          stopTimers();
          if (!active) releaseMicrophone();
          recoveryTerminal = true;
          publish({
            status: "error",
            diagnostic: diagnostic("negotiation_failure", safeError(reconcileError), false),
            error: safeError(reconcileError),
            failureCode: codexRealtimeFailureCode(reconcileError),
          });
          return;
        }
      }
    } else if (error instanceof OpenGeniApiError && !error.retryable && !connectedInMode) {
      await endAfterFailure(message, { failureCode: codexRealtimeFailureCode(error) });
      return;
    } else if (error instanceof OpenGeniApiError && !error.retryable) {
      stopTimers();
      if (!active) releaseMicrophone();
      recoveryTerminal = true;
      publish({
        status: "error",
        diagnostic: diagnostic("negotiation_failure", message, false),
        error: message,
        failureCode: codexRealtimeFailureCode(error),
      });
      return;
    }
    reconnectAttempt += 1;
    publish({
      status: "recovering",
      reconnectAttempt,
      diagnostic: diagnostic("negotiation_failure", message, true),
      error: message,
      failureCode: codexRealtimeFailureCode(error),
    });
    scheduleRecovery(cause === "rotation" ? "reconnect" : cause, replaceMicrophone);
  };

  const onBridgeFatal = (
    targetGeneration: number,
    failedBridge: CodexRealtimeV3Bridge,
    fatal: CodexRealtimeV3BridgeFatal,
  ): void => {
    const current = active;
    if (closed || stopping || !current || current.generation !== targetGeneration) return;
    active = null;
    current.audioFlow?.stop();
    failedBridge.close();
    current.transport.stop();
    publish({
      status: "recovering",
      bridge: failedBridge.snapshot(),
      audibleOutput: "inactive",
      diagnostic: diagnostic("negotiation_failure", fatal.message, true, targetGeneration),
      error: fatal.message,
    });
    scheduleRecovery("reconnect", false, true);
  };

  const onConnectionHealth = (
    targetGeneration: number,
    health: CodexRealtimeConnectionHealth,
  ): void => {
    if (closed || stopping) return;
    if (pendingGeneration === targetGeneration && health !== "connected") {
      pendingAbort?.abort(new Error(`Codex realtime replacement ${health} before activation`));
      return;
    }
    if (active?.generation !== targetGeneration || health === "connected") return;
    scheduleRecovery("reconnect", false);
  };

  const onMicrophoneEnded = (targetGeneration: number): void => {
    if (closed || stopping) return;
    const error = new CodexRealtimeMicrophoneError(
      "track_ended",
      "The microphone device was disconnected",
    );
    publish({
      microphone: "track_ended",
      diagnostic: diagnostic("device_failure", error.message, true),
      error: error.message,
    });
    if (pendingGeneration === targetGeneration) {
      pendingAbort?.abort(error);
      return;
    }
    if (active?.generation !== targetGeneration) return;
    scheduleRecovery("microphone", true, true);
  };

  const startTimers = (): void => {
    stopTimers();
    startActiveIntervals();
    rotationTimer = scheduleTimeout(() => {
      rotationTimer = null;
      rotateWhenQuiet(now().getTime() + rotationMaxDeferral);
    }, rotationInterval);
  };

  // Whether the live connection is at a quiet moment: the voice is not speaking
  // or playing, every outbound update sent to it is confirmed delivered, and
  // neither side has said anything, nor has reply audio sounded, for the
  // settle window.
  const connectionQuiet = (runtime: ConnectionRuntime): boolean => {
    try {
      if (runtime.transport.outputPlaying?.() === true) return false;
    } catch {
      // A failing playback probe must not hold the rotation; the bridge still
      // knows whether the voice is speaking.
    }
    const lastOutputAudioAt = runtime.audioFlow?.lastOutputAudioAt() ?? null;
    if (
      lastOutputAudioAt !== null &&
      now().getTime() - lastOutputAudioAt < ROTATION_QUIET_SETTLE_MS
    ) {
      return false;
    }
    const quietFor = runtime.bridge.quietForMs();
    return quietFor !== null && quietFor >= ROTATION_QUIET_SETTLE_MS;
  };

  // A due rotation waits for a quiet moment rather than cutting the voice off,
  // and rotates anyway at the deadline so the provider's own session limit is
  // never reached.
  const rotateWhenQuiet = (deadline: number): void => {
    if (closed || stopping) return;
    const current = active;
    if (!current || now().getTime() >= deadline || connectionQuiet(current)) {
      scheduleRecovery("rotation", false, true);
      return;
    }
    rotationTimer = scheduleTimeout(() => {
      rotationTimer = null;
      rotateWhenQuiet(deadline);
    }, ROTATION_QUIET_POLL_MS);
  };

  const establish = async (
    record: OwnerRecord,
    currentMode: SessionRealtimeMode,
    cause: RecoveryCause,
    rotate: boolean,
    replaceMicrophone: boolean,
  ): Promise<void> => {
    if (currentMode.state !== "active" && currentMode.state !== "preparing") {
      transitionEnded();
      return;
    }
    if (rotate) {
      // Refresh the 30-second lease immediately before freezing mode-version
      // changes for a negotiation that is itself bounded to 20 seconds.
      await heartbeat();
      const renewedMode = state.mode;
      if (!renewedMode || renewedMode.state !== "active") return;
      if (closed || stopping || owner !== record) {
        throw domException("Realtime connection generation was retired", "AbortError");
      }
      currentMode = renewedMode;
    }
    // Freeze lease-version changes while this exact negotiation/activation
    // proof is in flight, but keep flushing the old active bridge so durable
    // updates are not suppressed while its replacement is prepared.
    stopNegotiationTimers();
    const targetGeneration = ++generation;
    pendingGeneration = targetGeneration;
    const abort = new AbortController();
    pendingAbort = abort;
    const earlyEvents = createCodexRealtimeEarlyEventBuffer({
      onFatal: (error) => {
        if (pendingGeneration === targetGeneration && !abort.signal.aborted) abort.abort(error);
      },
    });
    negotiationTimer = scheduleTimeout(() => {
      if (pendingGeneration === targetGeneration && !abort.signal.aborted) {
        abort.abort(
          new CodexRealtimeGenerationError(
            "Codex realtime negotiation did not open within 20 seconds",
          ),
        );
      }
    }, negotiationTimeout);
    publish({
      status: rotate ? "recovering" : "starting",
      realtimeId: currentMode.id,
      mode: currentMode,
      connectionGeneration: targetGeneration,
      diagnostic:
        cause === "rotation"
          ? diagnostic(
              "rotation",
              "Rotating the finite provider connection",
              true,
              targetGeneration,
            )
          : cause === "reload" || cause === "reconnect"
            ? diagnostic("reconnect", "Reconnecting the same realtime mode", true, targetGeneration)
            : state.diagnostic,
      error: null,
    });
    let connected: CodexRealtimeWebrtcSession;
    // Updates sent to this connection only count as delivered while its
    // transport reports a healthy path.
    let transportHealth: CodexRealtimeConnectionHealth = "connected";
    try {
      // Persist a fragment provider's tail before the replacement broker reads
      // its startup history, while the old connection still owns the ledger.
      if (active?.transport.drain) {
        await active.transport.drain();
        await active.bridge.flush();
      } else if (active && cause === "rotation") {
        // Record what the old connection delivered before the replacement
        // reads its startup state, so the new provider conversation is not
        // sent it again. Best effort: anything unrecorded is sent once more.
        await active.bridge.flush().catch(() => undefined);
      }
      if (closed || stopping || abort.signal.aborted || pendingGeneration !== targetGeneration) {
        throw abort.signal.reason ?? domException("Aborted", "AbortError");
      }
      const localPreparation = preparation;
      const [media, prepared] = await Promise.all([
        ensureMicrophone(replaceMicrophone, abort.signal),
        localPreparation
          ? abortable(localPreparation.task, abort.signal).catch((error) => {
              localPreparation.abort.abort(error);
              return undefined;
            })
          : undefined,
      ]);
      // A connection prepared for this offer, if one is ready or nearly so: a
      // preparation already in flight finishes sooner than a new negotiation.
      const ticketHolder = prepared ? localPreparation?.ticket : null;
      const connectionTicket = ticketHolder
        ? await abortable(ticketHolder.take(CONNECTION_TICKET_WAIT_MS), abort.signal).catch(
            () => null,
          )
        : null;
      localPreparation?.ticket?.stop();
      if (closed || stopping || abort.signal.aborted || pendingGeneration !== targetGeneration) {
        throw abort.signal.reason ?? domException("Aborted", "AbortError");
      }
      if (preparation === localPreparation) preparation = null;
      const operationId = randomUUID();
      const commonTransportInput = {
        prepared,
        ...(prepared && connectionTicket ? { connectionTicket } : {}),
        ...(preparedDataChannelId === undefined ? {} : { dataChannelId: preparedDataChannelId }),
        client: options.client,
        workspaceId: options.workspaceId,
        sessionId: options.sessionId,
        realtimeId: currentMode.id,
        operationId,
        browserInstanceId: record.browserInstanceId,
        ownerKey: record.ownerKey,
        expectedVersion: currentMode.version,
        expectedConnectionEpoch: currentMode.connectionEpoch,
        rotate,
        language: options.getLanguage?.(),
        voiceSettings: options.getVoiceSettings?.(),
        signal: abort.signal,
        media,
        onEventsCreated: earlyEvents.attach,
        onAudibleOutputState: (next: CodexRealtimeAudibleOutputState) =>
          onAudibleOutput(targetGeneration, next),
        onMicrophoneEnded: () => onMicrophoneEnded(targetGeneration),
        onConnectionHealth: (health: CodexRealtimeConnectionHealth) => {
          transportHealth = health;
          onConnectionHealth(targetGeneration, health);
        },
      };
      connected = options.startTransport
        ? await options.startTransport(commonTransportInput)
        : await startCodexRealtimeWebrtc({
            ...commonTransportInput,
            remoteAudio: remoteAudio(),
            activateRemoteAudio: false,
            primeRemoteAudio: currentMode.state === "preparing",
            createPeerConnection: options.createPeerConnection,
            getUserMedia: options.getUserMedia,
            negotiate: async (request, requestOptions) =>
              await options.client.negotiateCodexRealtimeWebrtc(
                options.workspaceId,
                options.sessionId,
                request,
                requestOptions,
              ),
          });
    } catch (error) {
      clearNegotiationTimer();
      earlyEvents.close();
      if (pendingGeneration === targetGeneration) {
        pendingGeneration = null;
        pendingAbort = null;
      }
      throw error;
    }
    let audioFlow: RealtimeAudioFlowWatch | null = null;
    try {
      await waitForDataChannelOpen(connected.events, abort.signal);
      if (currentMode.state === "preparing") {
        clearNegotiationTimer();
        const ring = incoming;
        if (!ring) throw new Error("Incoming call preparation was retired");
        const expiry = Date.parse(currentMode.leaseExpiresAt) - Date.now();
        negotiationTimer = scheduleTimeout(
          () => abort.abort(domException("Incoming call expired", "AbortError")),
          Math.max(0, expiry),
        );
        // No bridge exists yet, so neither context nor delivery acknowledgments
        // can reach the provider before this exact phone wins the answer.
        await abortable(ring.accepted, abort.signal);
        const accepted = await options.client.beginSessionRealtime(
          options.workspaceId,
          options.sessionId,
          {
            operationId: record.operationId,
            browserInstanceId: record.browserInstanceId,
            ownerKey: record.ownerKey,
            model,
            incomingCall: { callId: ring.callId, device: ring.device, answered: true },
          },
        );
        if (accepted.mode.state !== "active") throw new Error("Incoming call was not accepted");
        if (closed || stopping || abort.signal.aborted || pendingGeneration !== targetGeneration) {
          await options.client
            .endSessionRealtime(options.workspaceId, options.sessionId, accepted.mode.id, {
              browserInstanceId: record.browserInstanceId,
              ownerKey: record.ownerKey,
              expectedVersion: accepted.mode.version,
              reason: "browser_unload",
            })
            .catch(() => undefined);
          throw abort.signal.reason ?? domException("Incoming call was retired", "AbortError");
        }
        currentMode = accepted.mode;
        publish({ mode: currentMode });
        // The native audio device switches from generated silence to capture
        // on system-call acceptance. The negotiated sender remains unchanged.
        clearNegotiationTimer();
      }
      if (
        closed ||
        stopping ||
        abort.signal.aborted ||
        pendingGeneration !== targetGeneration ||
        !connected.microphoneHealthy()
      ) {
        if (!connected.microphoneHealthy() && !abort.signal.aborted) {
          abort.abort(
            new CodexRealtimeMicrophoneError(
              "track_ended",
              "The microphone audio track ended before realtime activation",
            ),
          );
        }
        throw abort.signal.reason ?? domException("Aborted", "AbortError");
      }
      const activated = await options.client.activateCodexRealtimeConnection(
        options.workspaceId,
        options.sessionId,
        currentMode.id,
        connected.connectionId,
        {
          operationId: connected.operationId,
          browserInstanceId: record.browserInstanceId,
          ownerKey: record.ownerKey,
          connectionEpoch: connected.connectionEpoch,
          expectedVersion: currentMode.version,
          expectedConnectionEpoch: currentMode.connectionEpoch,
        },
        { signal: abort.signal },
      );
      if (activated.mode.state !== "active") {
        clearNegotiationTimer();
        earlyEvents.close();
        connected.stop();
        transitionEnded();
        return;
      }
      if (
        closed ||
        stopping ||
        abort.signal.aborted ||
        pendingGeneration !== targetGeneration ||
        !connected.microphoneHealthy()
      ) {
        if (!connected.microphoneHealthy() && !abort.signal.aborted) {
          abort.abort(
            new CodexRealtimeMicrophoneError(
              "track_ended",
              "The microphone audio track ended during realtime activation",
            ),
          );
        }
        throw abort.signal.reason ?? domException("Aborted", "AbortError");
      }
      clearNegotiationTimer();
      const previous = active;
      let bridge!: CodexRealtimeV3Bridge;
      ensureCallRecorder(activated.mode.id);
      bridge = createCodexRealtimeV3Bridge({
        events: connected.events,
        connectionId: connected.connectionId,
        connectionEpoch: connected.connectionEpoch,
        startupFenceSequence: connected.startupFenceSequence,
        modeVersion: activated.mode.version,
        owner: {
          browserInstanceId: record.browserInstanceId,
          ownerKey: record.ownerKey,
          expectedVersion: activated.mode.version,
        },
        listen: false,
        sync: async (request) =>
          await syncForGeneration(targetGeneration, activated.mode.id, request),
        randomUUID,
        now: () => now().getTime(),
        setTimeout: scheduleTimeout,
        clearTimeout: unscheduleTimeout,
        deliveryHealthy: () =>
          transportHealth === "connected" && active?.generation === targetGeneration,
        ...(options.getModelContext ? { getModelContext: options.getModelContext } : {}),
        acceptedDelegationItemIds,
        pendingDelegations,
        onDelegationReplayStateChange: persistDelegationReplay,
        undelegatedTranscript,
        onUndelegatedTranscriptChange: persistUndelegatedTranscript,
        onSnapshot: (nextBridge) => {
          if (active?.generation === targetGeneration) publish({ bridge: nextBridge });
        },
        onFatal: (fatal) => onBridgeFatal(targetGeneration, bridge, fatal),
        onFinalTranscript: (role) => {
          if (role === "assistant") audioFlow?.assistantReplied();
        },
        callClockMs: () => callRecorder?.clockMs() ?? null,
      });
      audioFlow = startAudioFlow(targetGeneration, connected);
      active = { generation: targetGeneration, transport: connected, bridge, audioFlow };
      connectedInMode = true;
      connected.setOutputMuted(state.outputMuted);
      recoveryTerminal = false;
      pendingAbort = null;
      pendingGeneration = null;
      publish({
        status: "active",
        realtimeId: activated.mode.id,
        mode: activated.mode,
        microphone: "active",
        failureCode: null,
        audibleOutput: connected.audibleOutputState(),
        bridge: bridge.snapshot(),
        connectionGeneration: targetGeneration,
        reconnectAttempt: 0,
        diagnostic:
          cause === "rotation"
            ? diagnostic(
                "rotation",
                "Provider connection rotation completed",
                true,
                targetGeneration,
              )
            : cause === "reload" || cause === "reconnect" || cause === "microphone"
              ? diagnostic("reconnect", "Realtime connection recovered", true, targetGeneration)
              : null,
        error: null,
      });
      connected.activateRemoteAudio();
      previous?.bridge.close();
      previous?.audioFlow?.stop();
      previous?.transport.stop();
      earlyEvents.handoff(bridge);
      if (active?.generation !== targetGeneration) {
        throw new CodexRealtimeGenerationError(
          bridge.snapshot().fatal?.message ??
            "Codex realtime connection generation was retired during activation",
        );
      }
      // The shared video continues on the new connection, and its voice
      // model is told what the caller shares. A new connection starts with
      // nothing attached, so there is nothing to do without a shared video.
      publishVideo();
      const runtime = active;
      if (videoSource) void applyVideo(runtime).catch(() => undefined);
      startTimers();
    } catch (error) {
      audioFlow?.stop();
      clearNegotiationTimer();
      earlyEvents.close();
      connected.stop();
      if (pendingGeneration === targetGeneration) {
        pendingGeneration = null;
        pendingAbort = null;
      }
      throw error;
    }
  };

  const begin = async (
    record: OwnerRecord,
    recover: boolean,
    connectAfterBegin = true,
  ): Promise<SessionRealtimeMode | null> => {
    const response = await options.client.beginSessionRealtime(
      options.workspaceId,
      options.sessionId,
      {
        operationId: record.operationId,
        browserInstanceId: record.browserInstanceId,
        ownerKey: record.ownerKey,
        model,
        ...(incoming ? { incomingCall: { callId: incoming.callId, device: incoming.device } } : {}),
      },
    );
    if (response.mode.state !== "active" && response.mode.state !== "preparing") {
      transitionEnded();
      return null;
    }
    if (closed || stopping || owner !== record) {
      await options.client
        .endSessionRealtime(options.workspaceId, options.sessionId, response.mode.id, {
          browserInstanceId: record.browserInstanceId,
          ownerKey: record.ownerKey,
          expectedVersion: response.mode.version,
          reason: "browser_unload",
        })
        .catch(() => undefined);
      return null;
    }
    if (incoming && !incoming.answered && response.mode.state !== "preparing") {
      await options.client.endSessionRealtime(
        options.workspaceId,
        options.sessionId,
        response.mode.id,
        {
          browserInstanceId: record.browserInstanceId,
          ownerKey: record.ownerKey,
          expectedVersion: response.mode.version,
          reason: "browser_unload",
        },
      );
      throw new Error("Server did not prepare the incoming call");
    }
    publish({ mode: response.mode, realtimeId: response.mode.id });
    if (connectAfterBegin) {
      await establish(
        record,
        response.mode,
        recover ? "reload" : "manual",
        recover || response.replay,
        false,
      );
    }
    return response.mode;
  };

  const heartbeat = async (): Promise<void> => {
    let stopInstruction: CodexRealtimeRefusal | null = null;
    await exclusive(async () => {
      const current = state.mode;
      if (!owner || !current || current.state !== "active") {
        throw new Error("Codex realtime owner is not active");
      }
      const result = await options.client.heartbeatSessionRealtime(
        options.workspaceId,
        options.sessionId,
        current.id,
        {
          browserInstanceId: owner.browserInstanceId,
          ownerKey: owner.ownerKey,
          expectedVersion: current.version,
          ...(negotiateVideo ? { videoActive: videoSending } : {}),
        },
      );
      // Publish the renewed version before releasing the mutation FIFO. A
      // queued ledger sync must never observe the pre-heartbeat version after
      // the server has already committed its successor.
      if (result.mode.state === "ended") {
        transitionEnded("Realtime lease ended");
        return;
      }
      publish({ mode: result.mode, realtimeId: result.mode.id, error: null });
      stopInstruction = result.stop ?? null;
    });
    // The server stopped extending the lease (for example, out of credits):
    // drain and end gracefully inside the remaining lease.
    const instruction = stopInstruction as CodexRealtimeRefusal | null;
    stopInstruction = null;
    if (instruction && !stopping && !closed) await endForRefusal(instruction);
  };

  /**
   * End the call because Opengeni refused it, keep final speech, and leave a
   * terminal, non-retrying state that explains why.
   */
  const endForRefusal = async (refusal: CodexRealtimeRefusal): Promise<void> =>
    await endAfterFailure(refusal.message, {
      refusal,
      failureCode: REALTIME_FAILURE_CODES.has(refusal.code)
        ? (refusal.code as CodexRealtimeFailureCode)
        : null,
    });

  const endAfterFailure = async (
    message: string,
    cause: {
      refusal?: CodexRealtimeRefusal;
      microphone?: CodexRealtimeMicrophoneErrorCode;
      failureCode?: CodexRealtimeFailureCode | null;
    },
  ): Promise<void> => {
    try {
      // The controller's own end, not the host's: it does not cancel a start.
      await stopRealtime();
    } catch {
      // The lease is no longer extended; a failed graceful end lapses on its own.
      stopping = false;
      closeBrowserResources();
      clearOwner();
    }
    recoveryTerminal = false;
    publish({
      status: "error",
      realtimeId: null,
      mode: null,
      bridge: null,
      diagnostic: diagnostic("terminal_stop", message, false),
      error: message,
      refusal: cause.refusal ?? null,
      failureCode: cause.failureCode ?? null,
      // Stopping released the microphone; keep why it failed, so a host can
      // word the failure from its code rather than show `error`.
      ...(cause.microphone ? { microphone: cause.microphone } : {}),
    });
  };

  const flush = async (): Promise<void> => {
    await active?.bridge.flush();
  };

  const retry = async (): Promise<void> => {
    if (!owner || state.mode?.state !== "active") {
      throw new Error("Codex realtime owner is not recoverable");
    }
    if (recoveryTerminal || state.diagnostic?.recoverable === false) {
      throw new Error("Codex realtime recovery is terminal; stop the mode before retrying");
    }
    if (reconnectTimer !== null) unscheduleTimeout(reconnectTimer);
    reconnectTimer = null;
    const replace = !codexRealtimeMicrophoneHealthy(microphone);
    scheduleRecovery(replace ? "microphone" : "manual", replace, true);
  };

  const retryAudibleOutput = async (): Promise<boolean> => {
    if (!active || state.audibleOutput !== "blocked") return false;
    const target = active;
    const resumed = await target.transport.retryAudibleOutput();
    if (active?.generation !== target.generation) return false;
    return resumed;
  };

  const setInputMuted = (muted: boolean): void => {
    if (state.inputMuted === muted) return;
    for (const track of microphone?.getAudioTracks() ?? []) track.enabled = !muted;
    callRecorder?.setMuted(muted);
    publish({ inputMuted: muted });
  };

  const setOutputMuted = (muted: boolean): void => {
    if (state.outputMuted === muted) return;
    active?.transport.setOutputMuted(muted);
    publish({ outputMuted: muted });
  };

  const startCall = async () => {
    if (state.status === "lost_owner") {
      throw new Error("Realtime mode belongs to another browser owner");
    }
    if (!["idle", "error"].includes(state.status) || state.mode?.state === "active") return;
    closed = false;
    stopping = false;
    recoveryTerminal = false;
    connectedInMode = false;
    const record: OwnerRecord = {
      version: OWNER_RECORD_VERSION,
      workspaceId: options.workspaceId,
      sessionId: options.sessionId,
      browserInstanceId: randomUUID(),
      ownerKey: `opengeni-realtime-owner:${randomUUID()}`,
      operationId: randomUUID(),
    };
    owner = record;
    undelegatedTranscript.length = 0;
    storage?.setItem(storageKey, JSON.stringify(record));
    publish({
      status: "starting",
      error: null,
      diagnostic: null,
      refusal: null,
      failureCode: null,
    });
    const microphoneWarmup = new AbortController();
    startupMicrophone = microphoneWarmup;
    const cancellation = cancellations;
    // Offer creation overlaps admission and microphone permission/capture.
    void prepare().catch(() => undefined);
    if (!incoming)
      void ensureMicrophone(false, microphoneWarmup.signal, true).catch(() => undefined);
    try {
      await begin(record, false);
    } catch (error) {
      microphoneWarmup.abort(domException("Realtime startup failed", "AbortError"));
      // The host stopped or closed the call while it was starting. That stop
      // ends the server's call and releases the media itself; what the
      // startup threw is only its own abort, not a reason the call failed.
      if (cancellations !== cancellation) return;
      closeBrowserResources(false);
      const refusal = codexRealtimeRefusal(error);
      const failedMode = state.mode as SessionRealtimeMode | null;
      if (failedMode?.state === "preparing") {
        await stopRealtime().catch(() => undefined);
        incoming = null;
      } else if (failedMode?.state === "active") {
        await handleConnectionFailure(error, "reconnect", false);
      } else {
        // The microphone was only warmed for this start; do not keep it live.
        releaseMicrophone();
        incoming = null;
        clearOwner();
        const microphoneFailure = error instanceof CodexRealtimeMicrophoneError ? error : null;
        publish({
          status: "error",
          realtimeId: null,
          mode: null,
          error:
            refusal?.message ??
            (microphoneFailure ? microphoneFailureMessage(microphoneFailure) : safeError(error)),
          // The failed capture's code, which a host words in its own language.
          ...(microphoneFailure ? { microphone: microphoneFailure.code } : {}),
          failureCode: codexRealtimeFailureCode(error),
          ...(refusal
            ? { refusal, diagnostic: diagnostic("terminal_stop", refusal.message, false) }
            : {}),
        });
      }
      if (refusal) return;
      throw error;
    } finally {
      // A start that ended without connecting must not finish acquiring later.
      if (!active) microphoneWarmup.abort(domException("Realtime startup ended", "AbortError"));
      if (startupMicrophone === microphoneWarmup) startupMicrophone = null;
    }
  };

  const stopRealtime = async (): Promise<void> => {
    const currentOwner = owner;
    if (!currentOwner || !state.mode) {
      if (state.status !== "lost_owner") transitionEnded();
      return;
    }
    stopping = true;
    publish({
      status: "stopping",
      diagnostic: diagnostic("terminal_stop", "Stopping realtime and releasing media", false),
      error: null,
    });
    stopTimers();
    retire(pendingAbort, "Realtime stopped");
    pendingGeneration = null;
    const retiredTask = connectionTask;
    connectionTask = null;
    void retiredTask?.catch(() => undefined);
    try {
      await active?.transport.drain?.();
      await active?.bridge.sealAndFlush();
      closeBrowserResources();
      let current = state.mode;
      if (!current) throw new Error("Codex realtime mode disappeared while stopping");
      let response: SessionRealtimeMutationResponse;
      try {
        response = await exclusive(
          async () =>
            await options.client.endSessionRealtime(
              options.workspaceId,
              options.sessionId,
              current.id,
              {
                browserInstanceId: currentOwner.browserInstanceId,
                ownerKey: currentOwner.ownerKey,
                expectedVersion: current.version,
                reason: "user_stop",
              },
            ),
        );
      } catch (error) {
        if (!(error instanceof OpenGeniApiError) || error.status !== 409) throw error;
        const reconciled = await begin(currentOwner, true, false);
        if (!reconciled || reconciled.state === "ended") return;
        current = reconciled;
        response = await exclusive(
          async () =>
            await options.client.endSessionRealtime(
              options.workspaceId,
              options.sessionId,
              current.id,
              {
                browserInstanceId: currentOwner.browserInstanceId,
                ownerKey: currentOwner.ownerKey,
                expectedVersion: current.version,
                reason: "user_stop",
              },
            ),
        );
      }
      if (response.mode.state === "ended") transitionEnded("Realtime stopped by this browser");
    } catch (error) {
      stopping = false;
      owner = currentOwner;
      startActiveIntervals();
      publish({
        status: "recovering",
        diagnostic: diagnostic("terminal_stop", safeError(error), true),
        error: safeError(error),
      });
      throw error;
    }
  };

  const controller: CodexRealtimeController = {
    prepare,
    refreshPreparation: () => {
      preparation?.ticket?.refresh();
    },
    releasePreparation: () => {
      const entry = preparation;
      if (!entry || active || incoming || pendingGeneration !== null) return;
      if (!["idle", "error"].includes(state.status)) return;
      preparation = null;
      entry.abort.abort(domException("Realtime preparation released", "AbortError"));
    },
    prepareIncoming: async (input) => {
      if (incoming) {
        await incoming.task;
        return;
      }
      if (closed || stopping || active || !["idle", "error"].includes(state.status)) return;
      if (options.startTransport && !options.prepareWebrtc) return;
      let accept!: () => void;
      const accepted = new Promise<void>((resolve) => {
        accept = resolve;
      });
      const ring = {
        ...input,
        answered: false,
        accepted,
        accept,
        task: null as Promise<void> | null,
      };
      incoming = ring;
      ring.task = startCall();
      await ring.task;
    },
    snapshot: () => ({ ...state }),
    subscribe: (listener) => {
      listeners.add(listener);
      listener({ ...state });
      return () => listeners.delete(listener);
    },
    start: async () => {
      if (incoming) {
        incoming.answered = true;
        incoming.accept();
        try {
          await incoming.task;
        } catch (error) {
          // A failed speculative connection does not consume the accepted call.
          // Starting normally claims it with the existing answer path.
          if (incoming || closed || stopping) throw error;
          await startCall();
        }
        return;
      }
      await startCall();
    },
    observeLifecycle: async (lifecycle) => {
      if (!lifecycle) {
        if (recoveryTerminal && state.mode?.state === "active") return;
        const record = readOwnerRecord(storage, storageKey, options);
        if (!record) {
          // A read-only ring preparation has no owner to end. Keep its local
          // offer when the first lifecycle observation arrives at Answer.
          if (state.status === "idle" && !state.mode) return;
          // Keep a terminal failure readable after the server records the end.
          if (state.status === "error" && !state.mode) return;
          transitionEnded();
          return;
        }
        if (connectionTask || state.status === "starting" || state.status === "active") return;
        closed = false;
        stopping = false;
        owner = record;
        publish({ status: "recovering", error: null });
        connectionTask = begin(record, true)
          .then(() => undefined)
          .catch(async (error) => {
            connectionTask = null;
            await handleConnectionFailure(error, "reload", false);
          })
          .finally(() => {
            connectionTask = null;
          });
        await connectionTask;
        return;
      }
      if (lifecycle.state === "ended") {
        const record = readOwnerRecord(storage, storageKey, options);
        if (!record && state.status === "idle" && !state.mode) return;
        if (record && record.operationId !== lifecycle.operationId) {
          // An earlier call's end is not news while this browser is starting
          // its own call (for example, waiting on the microphone prompt):
          // re-beginning would advance the lease and fail the pending start.
          if (connectionTask || state.status === "active" || state.status === "starting") return;
          closed = false;
          stopping = false;
          owner = record;
          connectionTask = begin(record, true)
            .then(() => undefined)
            .catch(async (error) => {
              connectionTask = null;
              await handleConnectionFailure(error, "reload", false);
            })
            .finally(() => {
              connectionTask = null;
            });
          await connectionTask;
          return;
        }
        // The server's end of a call that failed to start must not wipe the
        // failure the user still needs to read.
        if (state.status === "error" && !state.mode) return;
        if (state.realtimeId === null || lifecycle.realtimeId === state.realtimeId) {
          transitionEnded(`Realtime ended: ${lifecycle.reason}`);
        }
        return;
      }
      if (recoveryTerminal && state.realtimeId === lifecycle.realtimeId) return;
      if (state.status === "active" && state.realtimeId === lifecycle.realtimeId) return;
      const record = readOwnerRecord(storage, storageKey, options);
      if (!record || record.operationId !== lifecycle.operationId) {
        const leaseExpiresAt = Date.parse(lifecycle.leaseExpiresAt);
        const remainingLeaseMs = leaseExpiresAt - now().getTime();
        const leaseExpired = Number.isFinite(remainingLeaseMs) && remainingLeaseMs <= 0;
        // An earlier call whose lease already ran out (its end not yet in the
        // events) is not another owner: it must not fail the call this
        // browser is starting.
        if (
          leaseExpired &&
          lifecycle.realtimeId !== state.realtimeId &&
          (connectionTask || state.status === "starting")
        ) {
          return;
        }
        closeBrowserResources();
        owner = null;
        if (leaseExpired) {
          transitionEnded("Realtime lease expired");
          return;
        }
        const message =
          "Realtime is active in another browser owner. It can resume after that owner stops or its lease expires.";
        publish({
          status: "lost_owner",
          realtimeId: lifecycle.realtimeId,
          mode: null,
          bridge: null,
          diagnostic: diagnostic("lost_owner", message, false),
          error: message,
        });
        if (Number.isFinite(remainingLeaseMs) && remainingLeaseMs <= MAX_BROWSER_TIMEOUT_MS) {
          const observedRealtimeId = lifecycle.realtimeId;
          lostOwnerExpiryTimer = scheduleTimeout(() => {
            lostOwnerExpiryTimer = null;
            if (state.status === "lost_owner" && state.realtimeId === observedRealtimeId) {
              transitionEnded("Realtime lease expired");
            }
          }, remainingLeaseMs);
        }
        return;
      }
      if (connectionTask || state.status === "starting") return;
      closed = false;
      stopping = false;
      owner = record;
      publish({
        status: "recovering",
        realtimeId: lifecycle.realtimeId,
        error: null,
      });
      connectionTask = begin(record, true)
        .then(() => undefined)
        .catch(async (error) => {
          connectionTask = null;
          await handleConnectionFailure(error, "reload", false);
        })
        .finally(() => {
          connectionTask = null;
        });
      await connectionTask;
    },
    heartbeat,
    flush,
    ingestProviderEvent: async (payload) => {
      if (!active) throw new Error("Codex realtime provider channel is not connected");
      await active.bridge.ingest(payload);
    },
    retry,
    retryAudibleOutput,
    setInputMuted,
    setOutputMuted,
    setVideoSource,
    stop: async () => {
      cancellations += 1;
      await stopRealtime();
    },
    close: () => {
      cancellations += 1;
      if (state.mode?.state === "preparing" && owner) {
        void options.client
          .endSessionRealtime(options.workspaceId, options.sessionId, state.mode.id, {
            browserInstanceId: owner.browserInstanceId,
            ownerKey: owner.ownerKey,
            expectedVersion: state.mode.version,
            reason: "browser_unload",
          })
          .catch(() => undefined);
      }
      closed = true;
      incoming = null;
      stopping = false;
      closeBrowserResources();
      endCallRecording();
      listeners.clear();
    },
  };
  return controller;
}

type CodexRealtimeEarlyEventBuffer = {
  attach(events: RTCDataChannel): void;
  handoff(bridge: CodexRealtimeV3Bridge): void;
  close(): void;
};

function createCodexRealtimeEarlyEventBuffer(input: {
  onFatal(error: Error): void;
}): CodexRealtimeEarlyEventBuffer {
  let events: RTCDataChannel | null = null;
  let buffered: string[] = [];
  let bufferedBytes = 0;
  let fatal = false;

  const detach = (): void => {
    events?.removeEventListener("message", onMessage);
    events = null;
  };
  const fail = (): void => {
    if (fatal) return;
    fatal = true;
    detach();
    buffered = [];
    bufferedBytes = 0;
    input.onFatal(
      new CodexRealtimeGenerationError(
        "Codex realtime activation event buffer exceeded its hard limit",
      ),
    );
  };
  const onMessage = (message: MessageEvent): void => {
    if (fatal || typeof message.data !== "string") return;
    const parsed = parseCodexRealtimeV3Event(message.data);
    // Invalid and oversized provider input is quarantined before it can occupy
    // activation memory. Audio deltas are ephemeral browser playback only.
    if (!parsed.ok || parsed.event.type === "output_audio.delta") return;
    const bytes = new TextEncoder().encode(message.data).byteLength;
    if (
      bytes > CODEX_REALTIME_V3_MAX_EVENT_BYTES ||
      buffered.length + 1 > CODEX_REALTIME_V3_PENDING_MAX_ENTRIES ||
      bufferedBytes + bytes > CODEX_REALTIME_V3_PENDING_MAX_BYTES
    ) {
      fail();
      return;
    }
    buffered.push(message.data);
    bufferedBytes += bytes;
  };

  return {
    attach: (channel) => {
      if (fatal || events === channel) return;
      if (events) throw new Error("Codex realtime activation buffer is already attached");
      events = channel;
      events.addEventListener("message", onMessage);
    },
    handoff: (bridge) => {
      if (fatal) {
        bridge.close();
        return;
      }
      // JavaScript event dispatch cannot interleave between these synchronous
      // operations. Reentrant arrivals append to the same array and are picked
      // up by the loop before the early listener is removed; the direct bridge
      // listener is enabled only after that removal, so there is no duplicate.
      for (let index = 0; index < buffered.length; index += 1) {
        void bridge.ingest(buffered[index]!).catch(() => undefined);
      }
      buffered = [];
      bufferedBytes = 0;
      detach();
      bridge.listen();
    },
    close: () => {
      detach();
      buffered = [];
      bufferedBytes = 0;
    },
  };
}

class CodexRealtimeGenerationError extends Error {
  readonly name = "CodexRealtimeGenerationError";
}

function ownerStorageKey(
  workspaceId: string,
  sessionId: string,
  namespace = "codex-realtime-owner",
): string {
  return `opengeni:${namespace}:${workspaceId}:${sessionId}`;
}

function readOwnerRecord(
  storage: CodexRealtimeOwnerStorage | undefined,
  key: string,
  scope: Pick<CreateCodexRealtimeControllerOptions, "workspaceId" | "sessionId">,
): OwnerRecord | null {
  const raw = storage?.getItem(key);
  if (!raw) return null;
  if (new TextEncoder().encode(raw).byteLength > OWNER_DELEGATION_REPLAY_MAX_BYTES) {
    storage?.removeItem(key);
    return null;
  }
  try {
    const parsed = recordValue(JSON.parse(raw));
    const delegationReplay = readOwnerDelegationReplay(parsed?.delegationReplay);
    if (
      parsed?.version !== OWNER_RECORD_VERSION ||
      parsed.workspaceId !== scope.workspaceId ||
      parsed.sessionId !== scope.sessionId ||
      !stringValue(parsed.operationId) ||
      !stringValue(parsed.browserInstanceId) ||
      !stringValue(parsed.ownerKey) ||
      String(parsed.ownerKey).length < 32 ||
      delegationReplay === null
    ) {
      storage?.removeItem(key);
      return null;
    }
    const undelegatedTranscript = readUndelegatedTranscript(parsed.undelegatedTranscript);
    return {
      ...(parsed as Omit<OwnerRecord, "delegationReplay" | "undelegatedTranscript">),
      ...(delegationReplay ? { delegationReplay } : {}),
      ...(undelegatedTranscript ? { undelegatedTranscript } : {}),
    };
  } catch {
    storage?.removeItem(key);
    return null;
  }
}

/** A malformed transcript is dropped; it never invalidates the owner. */
function readUndelegatedTranscript(value: unknown): CodexRealtimeV3TranscriptEntry[] | undefined {
  if (!Array.isArray(value) || value.length > CODEX_REALTIME_V3_PENDING_MAX_ENTRIES)
    return undefined;
  const entries: CodexRealtimeV3TranscriptEntry[] = [];
  for (const candidate of value) {
    const record = recordValue(candidate);
    if (
      !record ||
      (record.role !== "user" && record.role !== "assistant") ||
      typeof record.text !== "string" ||
      record.text.length > 65_536 ||
      typeof record.turnId !== "string" ||
      record.turnId.length < 1 ||
      record.turnId.length > 1_024
    ) {
      return undefined;
    }
    entries.push({ role: record.role, text: record.text, turnId: record.turnId });
  }
  return entries;
}

function readOwnerDelegationReplay(value: unknown): OwnerDelegationReplay | undefined | null {
  if (value === undefined) return undefined;
  const record = recordValue(value);
  if (
    record?.version !== OWNER_DELEGATION_REPLAY_VERSION ||
    !Array.isArray(record.acceptedDelegationItemIds) ||
    !Array.isArray(record.pendingDelegations) ||
    record.acceptedDelegationItemIds.length + record.pendingDelegations.length >
      OWNER_DELEGATION_REPLAY_MAX_CALLS ||
    record.pendingDelegations.length > CODEX_REALTIME_V3_PENDING_MAX_ENTRIES
  ) {
    return null;
  }
  const acceptedDelegationItemIds: string[] = [];
  const accepted = new Set<string>();
  for (const candidate of record.acceptedDelegationItemIds) {
    if (typeof candidate !== "string" || candidate.length < 1 || candidate.length > 1_024) {
      return null;
    }
    if (!accepted.has(candidate)) {
      accepted.add(candidate);
      acceptedDelegationItemIds.push(candidate);
    }
  }
  const pendingDelegations: SessionRealtimeInboundEntry[] = [];
  const pendingIds = new Set<string>();
  for (const candidate of record.pendingDelegations) {
    const parsed = readSessionRealtimeInboundEntry(candidate);
    if (
      !parsed ||
      parsed.kind !== "delegation_call" ||
      !parsed.delegationItemId ||
      accepted.has(parsed.delegationItemId) ||
      pendingIds.has(parsed.delegationItemId)
    ) {
      return null;
    }
    pendingIds.add(parsed.delegationItemId);
    pendingDelegations.push(parsed);
  }
  const replay: OwnerDelegationReplay = {
    version: OWNER_DELEGATION_REPLAY_VERSION,
    acceptedDelegationItemIds,
    pendingDelegations,
  };
  if (
    new TextEncoder().encode(JSON.stringify(replay)).byteLength > OWNER_DELEGATION_REPLAY_MAX_BYTES
  ) {
    return null;
  }
  return replay;
}

function readSessionRealtimeInboundEntry(value: unknown): SessionRealtimeInboundEntry | null {
  const record = recordValue(value);
  if (
    !record ||
    Object.keys(record).some((key) => !SESSION_REALTIME_INBOUND_ENTRY_KEYS.has(key)) ||
    typeof record.operationId !== "string" ||
    !UUID_PATTERN.test(record.operationId) ||
    typeof record.kind !== "string" ||
    !SESSION_REALTIME_INBOUND_KINDS.has(record.kind) ||
    !optionalNullableEnum(record.role, ["user", "assistant"]) ||
    !optionalNullableBoundedString(record.providerEventId, 1_024) ||
    !optionalNullableBoundedString(record.delegationItemId, 1_024) ||
    !optionalNullableBoundedString(record.text, 131_072) ||
    (record.payload !== undefined && recordValue(record.payload) === null) ||
    !optionalModelContext(record.modelContext)
  ) {
    return null;
  }
  return record as SessionRealtimeInboundEntry;
}

function optionalNullableEnum(value: unknown, allowed: readonly string[]): boolean {
  return (
    value === undefined || value === null || (typeof value === "string" && allowed.includes(value))
  );
}

function optionalNullableBoundedString(value: unknown, maxLength: number): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.length <= maxLength)
  );
}

function optionalModelContext(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "string" &&
      value.length >= 1 &&
      value.length <= 32_768 &&
      value.trim() === value)
  );
}

function defaultStorage(): CodexRealtimeOwnerStorage | undefined {
  return typeof sessionStorage === "undefined" ? undefined : sessionStorage;
}

function defaultRandomUUID(): string {
  if (!globalThis.crypto?.randomUUID) throw new Error("crypto.randomUUID is unavailable");
  return globalThis.crypto.randomUUID();
}

function waitForDataChannelOpen(events: RTCDataChannel, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? domException("Aborted", "AbortError"));
  }
  if (events.readyState === "open") return Promise.resolve();
  if (events.readyState === "closing" || events.readyState === "closed") {
    return Promise.reject(new Error("Codex realtime data channel closed before opening"));
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      events.removeEventListener("open", onOpen);
      events.removeEventListener("close", onClose);
      events.removeEventListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onOpen = (): void => {
      cleanup();
      resolve();
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error("Codex realtime data channel closed before opening"));
    };
    const onError = (): void => {
      cleanup();
      reject(new Error("Codex realtime data channel failed before opening"));
    };
    const onAbort = (): void => {
      cleanup();
      reject(signal.reason ?? domException("Aborted", "AbortError"));
    };
    events.addEventListener("open", onOpen, { once: true });
    events.addEventListener("close", onClose, { once: true });
    events.addEventListener("error", onError, { once: true });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    else if (events.readyState === "open") onOpen();
    else if (events.readyState === "closing" || events.readyState === "closed") onClose();
  });
}

function positiveDuration(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error(`Codex realtime ${name} is invalid`);
  return value;
}

function validateReconnectBackoff(values: readonly number[]): readonly number[] {
  if (
    values.length === 0 ||
    values.some((value) => !Number.isSafeInteger(value) || value < 0 || value > 60_000)
  ) {
    throw new Error("Codex realtime reconnect backoff is invalid");
  }
  return [...values];
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Reject when `signal` aborts without cancelling the shared `promise`. */
async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason ?? domException("Aborted", "AbortError");
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? domException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function microphoneFailureMessage(error: CodexRealtimeMicrophoneError): string {
  switch (error.code) {
    case "permission_denied":
      return "Microphone access is blocked. Allow it in site settings, then try again.";
    case "device_not_found":
      return "No microphone was found. Connect one, then try again.";
    case "device_unavailable":
      return "Your microphone is busy or unavailable. Close other apps using it, then try again.";
    default:
      return /timed out/i.test(error.message)
        ? "Microphone access wasn't granted in time. Allow it when your browser asks, then try again."
        : "The microphone could not start. Try again.";
  }
}

/** The server's own message, without the transport prefix or reference id. */
function apiErrorMessage(error: OpenGeniApiError): string | null {
  try {
    const body = JSON.parse(error.body) as Record<string, unknown>;
    const nested =
      body.error && typeof body.error === "object" ? (body.error as Record<string, unknown>) : body;
    return typeof nested.message === "string" && nested.message ? nested.message : null;
  } catch {
    return null;
  }
}

function safeError(error: unknown): string {
  if (error instanceof OpenGeniApiError) {
    const message = apiErrorMessage(error);
    if (message) return /[.!?]$/.test(message) ? message : `${message}.`;
  }
  return error instanceof Error ? error.message : "Live voice failed in this browser.";
}
