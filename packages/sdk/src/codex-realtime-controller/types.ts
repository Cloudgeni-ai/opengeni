import type {
  CallCaptureSources,
  CallRecorderClient,
  CallRecorderSnapshot,
} from "../call-recorder";
import type {
  CodexRealtimeAudibleOutputState,
  CodexRealtimeConnectionHealth,
  CodexRealtimeMicrophoneErrorCode,
  CodexRealtimeWebrtcSession,
} from "../codex-realtime";
import type { SessionRealtimeLifecycleProjection } from "../codex-realtime-lifecycle";
import type { CodexRealtimeV3Bridge, CodexRealtimeV3BridgeSnapshot } from "../codex-realtime-v3";
import type { RealtimeAudioFlowWatch } from "../realtime-audio-flow";
import type {
  RealtimeConnectionTicket,
  RealtimeConnectionTicketHolder,
} from "../realtime-connection-ticket";
import type { SpokenStop } from "../realtime-spoken-stop";
import type { PreparedRealtimeWebrtc } from "../realtime-webrtc-preparation";
import type {
  ActivateCodexRealtimeConnectionRequest,
  BeginSessionRealtimeRequest,
  CheckSessionRealtimeSpokenStopRequest,
  CheckSessionRealtimeSpokenStopResponse,
  CodexRealtimeWebrtcRequest,
  CodexRealtimeWebrtcResponse,
  EndSessionRealtimeRequest,
  GatewayRealtimeConnectRequest,
  GatewayRealtimeConnectResponse,
  PrepareSessionRealtimeConnectionRequest,
  PrepareSessionRealtimeConnectionResponse,
  RealtimeVoiceSettings,
  ReleaseSessionRealtimeConnectionRequest,
  RenewSessionRealtimeRequest,
  ReportSessionRealtimeSpokenStopRequest,
  SessionRealtimeMode,
  SessionRealtimeModel,
  SessionRealtimeMutationResponse,
  SessionRealtimeWebsocketRequest,
  SessionRealtimeWebsocketResponse,
  SyncSessionRealtimeLedgerRequest,
  SyncSessionRealtimeLedgerResponse,
} from "../types";
import type { CodexRealtimeFailureCode, CodexRealtimeRefusal } from "./failures";
import type { CodexRealtimeOwnerStorage } from "./owner-record";

/** Live video the caller shares on a call: a camera, or a screen on the web. */
export type RealtimeVideoSource = {
  track: MediaStreamTrack;
  kind: "camera" | "screen";
};

export type CodexRealtimeControllerStatus =
  | "idle"
  | "starting"
  | "active"
  /** Not reported any more: a hung-up call is `idle` at once. Custom controllers may. */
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
  /**
   * The voice is muted because the person asked it to be quiet, apart from
   * their own mute (`outputMuted`). Show it with a way to hear the voice again
   * (`hearVoiceAgain`). Absent in a call where that has not happened.
   */
  voiceQuiet?: boolean | undefined;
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
   * Set while the voice service refuses the call because it is busy and the
   * controller keeps trying by itself. It stays set from the first refusal,
   * through the waits and the tries, until the call connects, is stopped or
   * gives up (then `status` is `error` with `failureCode: "rate_limited"`). A
   * host that draws its own call button says so while it is set, and offers
   * `stop()` as the way to cancel. `reconnecting` is true for a call that was
   * already under way and lost its connection, false for one that has not
   * started yet. `retryAt` is when the service said it has room again (epoch
   * milliseconds), for showing about how long is left; the next try follows
   * within a few seconds of it. It is null when the service didn't say, and
   * moves when a later try is refused with a new time. Null or absent otherwise.
   */
  busyRetry?: { reconnecting: boolean; retryAt: number | null } | null;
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
  /**
   * Close a planned replacement that was accepted but never used. Optional:
   * without it, the server closes it at the next connection or the end.
   */
  releaseSessionRealtimeConnection?(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    connectionId: string,
    request: ReleaseSessionRealtimeConnectionRequest,
  ): Promise<SessionRealtimeMutationResponse>;
  /**
   * Ask whether words spoken over the voice only ask it to be quiet. Optional:
   * without it, a call never mutes the voice on a spoken stop.
   */
  checkSessionRealtimeSpokenStop?(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: CheckSessionRealtimeSpokenStopRequest,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<CheckSessionRealtimeSpokenStopResponse>;
  /** Count one finished mute after a spoken stop. Optional. */
  reportSessionRealtimeSpokenStop?(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: ReportSessionRealtimeSpokenStopRequest,
  ): Promise<void>;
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
  /**
   * The host shows `snapshot().voiceQuiet` and has a button that calls
   * `hearVoiceAgain()`. Without it a spoken stop never mutes the voice, even
   * where the deployment offers it: the person could not tell why it is silent.
   */
  canShowVoiceQuiet?: boolean | undefined;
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
  /**
   * Connect without sending `media` until the controller calls the session's
   * `setMicrophoneTrack`. Only asked of a transport whose sessions have both
   * `drain` and `setMicrophoneTrack`, for a planned replacement.
   */
  holdMicrophone?: boolean | undefined;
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
   * `stop()` ended the start first (a cancelled start is not a failure) or the
   * voice service is busy and the call keeps trying (`snapshot().busyRetry`).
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
  /** Hear the voice again after a spoken stop (`snapshot().voiceQuiet`). */
  hearVoiceAgain?(): void;
  /**
   * Share a camera or screen track on the call, or stop sharing with null.
   * The controller owns the track from here: it stops it when sharing is
   * replaced or stopped, or the call ends. Available while
   * `snapshot().video.available`.
   */
  setVideoSource?(source: RealtimeVideoSource | null): Promise<void>;
  /**
   * Hang up. By the time this returns, the microphone is released, the sound
   * is off and `snapshot()` shows the call ended, whatever the network does;
   * nothing but a new `start()` brings a call back. The last words and the end
   * reach the server in the background, with new tries. The promise settles
   * after the first try and never rejects, so there is no need to wait for it.
   */
  stop(): Promise<void>;
  /** Close browser resources but retain owner proof for truthful reload recovery. */
  close(): void;
};

/** A local offer prepared before the call starts, with its connection prepared in advance. */
export type Preparation = {
  abort: AbortController;
  task: Promise<PreparedRealtimeWebrtc>;
  /** The connection prepared in advance for this offer (Instant Connect). */
  ticket: RealtimeConnectionTicketHolder | null;
};

export type ConnectionRuntime = {
  /** When it became the session in use. */
  activatedAt: number;
  /** Since when it has worked without a break: when it came into use, or healed. */
  worksSince: number;
  /** It has broken or died, and is counted as such. */
  lost: boolean;
  generation: number;
  transport: CodexRealtimeWebrtcSession;
  bridge: CodexRealtimeV3Bridge;
  /**
   * When a planned replacement no longer waits for a quiet moment (ms, `now`);
   * null until the first one is due.
   */
  replaceBy: number | null;
  /** Whether the path is healthy and the session on it is still open. */
  connected(): boolean;
  /** The session was asked to close and did not confirm it in time. */
  closeUnconfirmed?: boolean;
  /** Mutes the voice when asked to be quiet; null where the call has no spoken stop. */
  spokenStop: SpokenStop | null;
  /** Watches the live call for silent audio; absent where stats are unavailable. */
  audioFlow: RealtimeAudioFlowWatch | null;
};

export type RecoveryCause = "rotation" | "reconnect" | "microphone" | "reload" | "manual";
