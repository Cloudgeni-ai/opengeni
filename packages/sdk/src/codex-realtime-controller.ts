import { type CallRecorder, createCallRecorder } from "./call-recorder";
import {
  type CodexRealtimeAudibleOutputState,
  type CodexRealtimeConnectionHealth,
  CodexRealtimeMicrophoneError,
  type CodexRealtimeMicrophoneErrorCode,
  type CodexRealtimeWebrtcSession,
  acquireCodexRealtimeMicrophone,
  codexRealtimeMicrophoneHealthy,
  defaultRealtimeRemoteAudio,
  startCodexRealtimeWebrtc,
} from "./codex-realtime";
import { abortable, waitForDataChannelOpen } from "./codex-realtime-controller/data-channel";
import { createCodexRealtimeEarlyEventBuffer } from "./codex-realtime-controller/early-events";
import { sendHandoverContext } from "./codex-realtime-controller/handover";
import {
  type CodexRealtimeFailureCode,
  CodexRealtimeGenerationError,
  type CodexRealtimeRefusal,
  REALTIME_FAILURE_CODES,
  codexRealtimeFailureCode,
  codexRealtimeRefusal,
  isAbortError,
  microphoneFailureMessage,
  realtimeRetryAfterMs,
  safeError,
} from "./codex-realtime-controller/failures";
import { type HungUpCall, finishHungUpCall } from "./codex-realtime-controller/hung-up-call";
import {
  OWNER_DELEGATION_REPLAY_MAX_BYTES,
  OWNER_DELEGATION_REPLAY_MAX_CALLS,
  OWNER_DELEGATION_REPLAY_VERSION,
  OWNER_RECORD_VERSION,
  type OwnerDelegationReplay,
  type OwnerRecord,
  defaultStorage,
  ownerStorageKey,
  readOwnerRecord,
} from "./codex-realtime-controller/owner-record";
import {
  BUSY_RETRY_SPREAD_MS,
  BUSY_RETRY_WAITS_MS,
  CODEX_REALTIME_NEGOTIATION_TIMEOUT_MS,
  CONNECTION_TICKET_WAIT_MS,
  DEFAULT_CONNECTION_ROTATION_INTERVAL_MS,
  DEFAULT_CONNECTION_ROTATION_MAX_DEFERRAL_MS,
  DEFAULT_RECONNECT_BACKOFF_MS,
  HEARTBEAT_INTERVAL_MS,
  HUNG_UP_TRY_MS,
  MAX_BROWSER_TIMEOUT_MS,
  OUTBOUND_SYNC_INTERVAL_MS,
  REALTIME_EVENTS_DATA_CHANNEL_ID,
  REPLACEMENT_RETRY_MS,
  REPLACEMENT_STANDBY_MS,
  ROTATION_QUIET_POLL_MS,
  ROTATION_QUIET_SETTLE_MS,
  NO_SESSION_LIMIT_MS,
  SESSION_LASTED_MS,
  SESSION_WORKED_MS,
  busyRetryDelayMs,
  diedSessionDelayMs,
  positiveDuration,
  validateReconnectBackoff,
} from "./codex-realtime-controller/timing";
import type {
  CodexRealtimeController,
  CodexRealtimeControllerSnapshot,
  CodexRealtimeDiagnostic,
  CodexRealtimeDiagnosticKind,
  ConnectionRuntime,
  CreateCodexRealtimeControllerOptions,
  Preparation,
  RealtimeVideoSource,
  RecoveryCause,
} from "./codex-realtime-controller/types";
import {
  CODEX_REALTIME_V3_DELIVERY_CONFIRMATION_MS,
  CODEX_REALTIME_V3_PENDING_MAX_ENTRIES,
  type CodexRealtimeV3Bridge,
  type CodexRealtimeV3BridgeFatal,
  type CodexRealtimeV3TranscriptEntry,
  createCodexRealtimeV3Bridge,
} from "./codex-realtime-v3";
import { domException } from "./dom-compat";
import { OpenGeniApiError } from "./errors";
import {
  type RealtimeAudioFlowIssue,
  type RealtimeAudioFlowWatch,
  watchRealtimeAudioFlow,
} from "./realtime-audio-flow";
import { holdRealtimeConnectionTicket } from "./realtime-connection-ticket";
import { type PreparedRealtimeWebrtc, prepareRealtimeWebrtc } from "./realtime-webrtc-preparation";
import { createSpokenStop, type SpokenStop } from "./realtime-spoken-stop";
import type {
  BeginSessionRealtimeRequest,
  SessionRealtimeInboundEntry,
  SessionRealtimeMode,
  SyncSessionRealtimeLedgerRequest,
  SyncSessionRealtimeLedgerResponse,
} from "./types";

export { projectSessionRealtimeLifecycle } from "./codex-realtime-lifecycle";
export type { SessionRealtimeLifecycleProjection } from "./codex-realtime-lifecycle";
export {
  type CodexRealtimeRefusal,
  type CodexRealtimeFailureCode,
  codexRealtimeRefusal,
  codexRealtimeFailureCode,
} from "./codex-realtime-controller/failures";
export {
  type CodexRealtimeOwnerStorage,
  sessionRealtimeOwnerStorageNamespace,
  sessionRealtimeOwnerStorageKey,
  hasStoredSessionRealtimeOwnerProof,
} from "./codex-realtime-controller/owner-record";
export {
  CODEX_REALTIME_NEGOTIATION_TIMEOUT_MS,
  REALTIME_EVENTS_DATA_CHANNEL_ID,
} from "./codex-realtime-controller/timing";
export type {
  RealtimeVideoSource,
  CodexRealtimeControllerStatus,
  CodexRealtimeMicrophoneState,
  CodexRealtimeDiagnosticKind,
  CodexRealtimeDiagnostic,
  CodexRealtimeControllerSnapshot,
  CodexRealtimeControllerClient,
  CreateCodexRealtimeControllerOptions,
  RealtimeControllerTransportStarter,
  CodexRealtimeController,
} from "./codex-realtime-controller/types";

/** Codex Live sends sound all the time, also when nobody speaks and while muted. */
const startCodexLive: typeof startCodexRealtimeWebrtc = async (input) => ({
  ...(await startCodexRealtimeWebrtc(input)),
  sendsContinuously: () => true,
});

const AUDIO_FLOW_MESSAGES: Record<RealtimeAudioFlowIssue, string> = {
  no_input_audio:
    "Your microphone isn't picking up any sound, so the voice can't hear you. Check that no other app is using the microphone, or end the call and try again.",
  output_silent: "A reply arrived but couldn't be played. Check your volume and audio output.",
};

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
    busyRetry: null,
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
  // A planned replacement being connected while the person goes on talking to
  // the session it is to replace.
  let handover: {
    from: ConnectionRuntime;
    /** What was said since the replacement was requested. */
    words: Array<Pick<CodexRealtimeV3TranscriptEntry, "role" | "text">>;
    /** Set once the old session is being closed. */
    switching: boolean;
    /** The new connection, once replies are played from it. */
    speaker: CodexRealtimeWebrtcSession | null;
  } | null = null;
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
  // The voice service refusing this call as busy: since when, and how many
  // times in a row. Null whenever the last failure was another one.
  let busy: { since: number; refusals: number } | null = null;
  // The call lacks a session that lasts: when it ends unless one works, how
  // many have died in a row, and the microphone failure that holds it up now,
  // if any.
  let trouble: {
    endsAt: number;
    deaths: number;
    microphone: CodexRealtimeMicrophoneError | null;
  } | null = null;
  let troubleTimer: unknown = null;
  // The end of a session's sound turned out to say nothing in this call: one
  // that was given up for it was still there. The connection's state decides.
  let soundMisleads = false;
  let gaveUpAt: number | null = null;
  // Whether this mode ever reached a live provider connection. A definitive
  // failure before that ends the mode instead of leaving an empty call open.
  let connectedInMode = false;
  let mutationTail = Promise.resolve();
  let connectionTask: Promise<void> | null = null;
  // The start or resume that is asking the server for the call.
  let beginning: Promise<unknown> | null = null;
  // Calls the person has hung up whose end the server may not know yet, and
  // every call hung up here: its late events must not bring it back.
  const hungUpCalls = new Map<string, HungUpCall>();
  const hungUpOperationIds = new Set<string>();
  const hungUpBeginnings = new Set<Promise<unknown>>();
  // Aborted a while after the hang-up, when requests under way got no answer.
  let requestsUnderWay = new AbortController();
  /** Whether this is still the call in use: not hung up, ended or replaced. */
  const inUse = (record: OwnerRecord): boolean => owner?.operationId === record.operationId;
  // A hung-up call keeps its own copies of these until its last words are stored.
  let acceptedDelegationItemIds = new Set(owner?.delegationReplay?.acceptedDelegationItemIds ?? []);
  let pendingDelegations = new Map(
    (owner?.delegationReplay?.pendingDelegations ?? []).flatMap((entry) =>
      entry.delegationItemId ? [[entry.delegationItemId, entry] as const] : [],
    ),
  );
  // Shared by every provider connection of this call, like the delegation
  // replay state: a reconnect must not drop what was said since the last
  // delegation.
  let undelegatedTranscript: CodexRealtimeV3TranscriptEntry[] = [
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
    // Only a call that is still trying to connect can be waiting for a busy service.
    if (patch.status !== undefined && patch.status !== "recovering") {
      busy = null;
      patch = { ...patch, busyRetry: null };
    }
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
    current?.spokenStop?.close("call_ended");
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
    if (closed || active) return;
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

  const clearTrouble = (): void => {
    if (troubleTimer !== null) unscheduleTimeout(troubleTimer);
    troubleTimer = null;
    trouble = null;
  };

  /** The call has no working session now. It ends if that goes on too long. */
  const inTrouble = (): NonNullable<typeof trouble> => {
    const at = now().getTime();
    const current = (trouble ??= {
      endsAt: at + NO_SESSION_LIMIT_MS,
      deaths: 0,
      microphone: null,
    });
    if (troubleTimer === null) {
      troubleTimer = scheduleTimeout(
        () => {
          troubleTimer = null;
          const why = trouble?.microphone;
          if (closed || recoveryTerminal || !trouble || !owner) return;
          // The loss of the session in use starts this again.
          if (active && (!active.lost || active.connected())) return;
          // A busy service has its own limit, and says how long to wait.
          if (state.busyRetry) return;
          void endAfterFailure(
            why ? microphoneFailureMessage(why) : "The voice service couldn't be reached.",
            why ? { microphone: why.code } : { failureCode: "provider_error" },
          );
        },
        Math.max(current.endsAt - at, 0),
      );
    }
    return current;
  };

  const lasted = (runtime: ConnectionRuntime): boolean =>
    now().getTime() - runtime.activatedAt >= SESSION_LASTED_MS;

  /**
   * The session in use worked until now. If it had lasted, earlier trouble is
   * over. Otherwise its time doesn't count towards the limit, and the call has
   * at least as long again, so a short drop doesn't end a call that worked.
   */
  const worked = (runtime: ConnectionRuntime): void => {
    if (lasted(runtime)) return clearTrouble();
    const at = now().getTime();
    const time = at - runtime.worksSince;
    if (!trouble || time < SESSION_WORKED_MS) return;
    if (troubleTimer !== null) unscheduleTimeout(troubleTimer);
    troubleTimer = null;
    trouble.endsAt = Math.max(trouble.endsAt, at) + time;
  };

  /** The session in use no longer works. */
  const markLost = (runtime: ConnectionRuntime): boolean => {
    if (runtime.lost) return false;
    runtime.lost = true;
    worked(runtime);
    return true;
  };

  const healed = (runtime: ConnectionRuntime): void => {
    if (!runtime.lost) return;
    runtime.lost = false;
    runtime.worksSince = now().getTime();
  };

  /** It broke or died. Returns how long to wait before the next, if longer than usual. */
  const sessionLost = (runtime: ConnectionRuntime): number | undefined => {
    if (markLost(runtime)) inTrouble().deaths += 1;
    return diedSessionDelayMs(trouble?.deaths ?? 0);
  };

  const closeBrowserResources = (releaseMedia = true): void => {
    preparation?.abort.abort(domException("Realtime preparation retired", "AbortError"));
    preparation = null;
    retire(startupMicrophone, "Realtime startup ended");
    startupMicrophone = null;
    stopTimers();
    clearTrouble();
    soundMisleads = false;
    gaveUpAt = null;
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
    acceptedDelegationItemIds = new Set();
    pendingDelegations = new Map();
    undelegatedTranscript = [];
  };

  const transitionEnded = (
    message = "Realtime mode ended",
    failed: Partial<CodexRealtimeControllerSnapshot> = {},
  ): void => {
    incoming = null;
    connectionTask = null;
    beginning = null;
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
      ...failed,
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
      if (closed || signal.aborted) {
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
        if (state.microphone === "acquiring" && !retiredSignals.has(signal))
          publish({ microphone: "inactive" });
        throw error;
      }
      throw publishMicrophoneFailure(error, signal);
    }
  };

  const publishMicrophoneFailure = (error: unknown, signal: AbortSignal): unknown => {
    // Stopping or closing aborts the capture on purpose; that is no failure.
    if (closed || retiredSignals.has(signal)) return error;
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
    record: OwnerRecord,
    targetGeneration: number,
    realtimeId: string,
    request: SyncSessionRealtimeLedgerRequest,
  ): Promise<SyncSessionRealtimeLedgerResponse> => {
    const ending = hungUpCalls.get(record.operationId);
    if (ending) return await ending.sync(request);
    const synced = exclusive(async () => {
      // Hung up while this waited its turn.
      const hungUp = hungUpCalls.get(record.operationId);
      if (hungUp) return await hungUp.sync(request);
      const current = state.mode;
      if (
        !inUse(record) ||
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
    return await abortable(synced, requestsUnderWay.signal);
  };

  const onAudibleOutput = (
    targetGeneration: number,
    next: CodexRealtimeAudibleOutputState,
  ): void => {
    if (active?.generation !== targetGeneration || closed) return;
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
    if (closed || active?.generation !== targetGeneration) return;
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
    onStopped: () => void,
  ): RealtimeAudioFlowWatch | null => {
    const peerConnection = transport.peerConnection as RTCPeerConnection | null | undefined;
    if (!peerConnection || typeof peerConnection.getStats !== "function") return null;
    return watchRealtimeAudioFlow({
      peerConnection,
      inputMuted: () => state.inputMuted,
      // Blocked playback already has its own diagnostic and remedy.
      outputMuted: () =>
        state.outputMuted || state.voiceQuiet === true || state.audibleOutput === "blocked",
      onIssue: (issue) => onAudioFlowIssue(targetGeneration, issue),
      sendsContinuously: () => !soundMisleads && (transport.sendsContinuously?.() ?? false),
      onStopped,
      now: () => now().getTime(),
      setInterval: scheduleInterval,
      clearInterval: unscheduleInterval,
    });
  };

  /** Null unless this call has the spoken stop: on the server, in this browser and in the host. */
  const startSpokenStop = (
    realtimeId: string,
    transport: CodexRealtimeWebrtcSession,
    audioFlow: RealtimeAudioFlowWatch | null,
  ): SpokenStop | null => {
    const voice = transport.spokenStop;
    if (!options.canShowVoiceQuiet || !voice) return null;
    if (!options.client.checkSessionRealtimeSpokenStop) return null;
    return createSpokenStop({
      voice,
      check: async (words, signal) => {
        const { stop } = await options.client.checkSessionRealtimeSpokenStop!(
          options.workspaceId,
          options.sessionId,
          realtimeId,
          words,
          { signal },
        );
        return stop;
      },
      onQuiet: (quiet) => publish({ voiceQuiet: quiet }),
      onEnd: (mute) => {
        // Only counted: a report that fails is not worth another try.
        void options.client
          .reportSessionRealtimeSpokenStop?.(
            options.workspaceId,
            options.sessionId,
            realtimeId,
            mute,
          )
          .catch(() => undefined);
      },
      ownMute: () => state.outputMuted,
      soundAt: () => audioFlow?.lastOutputAudioAt() ?? null,
      now: () => now().getTime(),
      setInterval: scheduleInterval,
      clearInterval: unscheduleInterval,
      setTimeout: scheduleTimeout,
      clearTimeout: unscheduleTimeout,
    });
  };

  const startActiveIntervals = (): void => {
    const record = owner;
    if (!record) return;
    if (heartbeatTimer === null) {
      heartbeatTimer = scheduleInterval(() => {
        void heartbeat().catch((error) => {
          if (!closed && inUse(record)) {
            publish({ error: safeError(error) });
            scheduleRecovery("reconnect", false);
          }
        });
      }, HEARTBEAT_INTERVAL_MS);
    }
    if (syncTimer === null) {
      syncTimer = scheduleInterval(() => {
        void flush().catch((error) => {
          if (!closed && inUse(record)) publish({ error: safeError(error) });
        });
      }, OUTBOUND_SYNC_INTERVAL_MS);
    }
  };

  const scheduleRecovery = (
    cause: RecoveryCause,
    replaceMicrophone: boolean,
    /** Overrides the usual reconnect backoff. */
    delayMs?: number,
  ): void => {
    if (closed || recoveryTerminal || !owner || state.mode?.state !== "active") return;
    if (connectionTask || reconnectTimer !== null) return;
    if (rotationTimer !== null) unscheduleTimeout(rotationTimer);
    rotationTimer = null;
    startActiveIntervals();
    // The call goes on in the old session meanwhile: there is nothing to say.
    const silent = cause === "rotation" && staysInUse(active);
    const kind =
      cause === "rotation" ? "rotation" : cause === "microphone" ? "device_failure" : "reconnect";
    const message =
      cause === "rotation"
        ? "Rotating the finite provider connection"
        : cause === "microphone"
          ? "Recovering microphone and realtime connection"
          : "Recovering the realtime provider connection";
    if (!silent)
      publish({
        status: "recovering",
        reconnectAttempt,
        diagnostic: diagnostic(kind, message, true),
        error: cause === "rotation" ? null : message,
      });
    const delay =
      delayMs ?? reconnectBackoff[Math.min(reconnectAttempt, reconnectBackoff.length - 1)]!;
    reconnectTimer = scheduleTimeout(() => {
      reconnectTimer = null;
      const record = owner;
      const mode = state.mode;
      if (connectionTask || !record || !mode || closed || mode.state !== "active") {
        return;
      }
      const task = establish(record, mode, cause, true, replaceMicrophone)
        .then(() => {
          if (!inUse(record)) return;
          reconnectAttempt = 0;
          publish({ reconnectAttempt: 0 });
        })
        .catch(async (error: unknown) => {
          // A late answer to an attempt the person cancelled is not news.
          if (!inUse(record)) return;
          connectionTask = null;
          await handleConnectionFailure(error, cause, replaceMicrophone);
        })
        .finally(() => {
          if (connectionTask === task) connectionTask = null;
        });
      connectionTask = task;
    }, delay);
  };

  // Whether a planned replacement is connected beside this session, which is
  // only closed once the new one has been accepted. Otherwise a session that
  // has to be drained is closed first.
  const staysInUse = (runtime: ConnectionRuntime | null): boolean =>
    runtime !== null &&
    runtime.transport.drain !== undefined &&
    runtime.transport.setMicrophoneTrack !== undefined &&
    runtime.connected();

  const handleConnectionFailure = async (
    error: unknown,
    cause: RecoveryCause,
    replaceMicrophone: boolean,
  ): Promise<void> => {
    if (closed) return;
    const kept = cause === "rotation" && staysInUse(active);
    if (isAbortError(error) && !kept) return;
    const message = safeError(error);
    const failureCode = codexRealtimeFailureCode(error);
    if (failureCode !== "rate_limited") {
      busy = null;
      if (state.busyRetry) publish({ busyRetry: null });
    }
    const microphoneError = error instanceof CodexRealtimeMicrophoneError ? error : null;
    if (!active?.connected()) {
      // Closed for its replacement, or gone meanwhile.
      if (active) markLost(active);
      inTrouble().microphone = microphoneError;
    }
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
    const record = owner;
    if (error instanceof OpenGeniApiError && error.status === 409 && error.retryable && record) {
      try {
        const reconciled = await begin(record, true, false);
        if (!reconciled || reconciled.state === "ended" || !inUse(record)) return;
      } catch (reconcileError) {
        if (!inUse(record)) return;
        if (reconcileError instanceof OpenGeniApiError && !reconcileError.retryable) {
          stopTimers();
          if (!active) releaseMicrophone();
          recoveryTerminal = true;
          clearTrouble();
          publish({
            status: "error",
            diagnostic: diagnostic("negotiation_failure", safeError(reconcileError), false),
            error: safeError(reconcileError),
            failureCode: codexRealtimeFailureCode(reconcileError),
          });
          return;
        }
      }
    } else if (
      error instanceof OpenGeniApiError &&
      ((!error.retryable && !connectedInMode) ||
        // The provider refuses what every new connection would send, so a call
        // that lost its connection can't get another. The server calls this
        // retryable, for older versions of this controller.
        (failureCode === "invalid_request" && !active?.connected()))
    ) {
      await endAfterFailure(message, { failureCode: codexRealtimeFailureCode(error) });
      return;
    } else if (error instanceof OpenGeniApiError && !error.retryable && !kept) {
      stopTimers();
      if (!active) releaseMicrophone();
      recoveryTerminal = true;
      clearTrouble();
      publish({
        status: "error",
        diagnostic: diagnostic("negotiation_failure", message, false),
        error: message,
        failureCode: codexRealtimeFailureCode(error),
      });
      return;
    }
    if (kept && active?.connected()) {
      postponeReplacement(realtimeRetryAfterMs(error) ?? REPLACEMENT_RETRY_MS);
      return;
    }
    let busyDelay: number | null = null;
    let retryAt: number | null = null;
    if (failureCode === "rate_limited") {
      const retryAfterMs = realtimeRetryAfterMs(error);
      if (cause !== "microphone" && active?.connected()) {
        postponeReplacement(retryAfterMs);
        return;
      }
      const at = now().getTime();
      busy = { since: busy?.since ?? at, refusals: (busy?.refusals ?? 0) + 1 };
      busyDelay = busyRetryDelayMs({
        refusals: busy.refusals,
        elapsedMs: at - busy.since,
        retryAfterMs,
      });
      if (busyDelay === null) {
        await endAfterFailure(message, { failureCode });
        return;
      }
      if (retryAfterMs !== null) {
        retryAt = at + retryAfterMs;
        busyDelay += Math.floor(Math.random() * BUSY_RETRY_SPREAD_MS);
      }
    }
    reconnectAttempt += 1;
    publish({
      status: "recovering",
      reconnectAttempt,
      diagnostic: diagnostic("negotiation_failure", message, true),
      error: message,
      failureCode,
      // A reload finds a call that was already under way.
      busyRetry: busy ? { reconnecting: connectedInMode || cause === "reload", retryAt } : null,
    });
    scheduleRecovery(
      cause === "rotation" ? "reconnect" : cause,
      replaceMicrophone,
      busyDelay ?? undefined,
    );
  };

  // A connection that still works could not be replaced now (a due rotation the
  // service was too busy for, or one beside a session that stays in use): the
  // call simply goes on, and the replacement is tried later.
  const postponeReplacement = (retryAfterMs: number | null): void => {
    goOnInSession(
      Math.min(
        retryAfterMs ?? BUSY_RETRY_WAITS_MS.at(-1)!,
        DEFAULT_CONNECTION_ROTATION_MAX_DEFERRAL_MS,
      ),
    );
  };

  const goOnInSession = (rotateAfterMs?: number): void => {
    reconnectAttempt = 0;
    publish({
      status: "active",
      reconnectAttempt,
      diagnostic: null,
      error: null,
      failureCode: null,
    });
    startTimers(rotateAfterMs);
  };

  const onBridgeFatal = (
    targetGeneration: number,
    failedBridge: CodexRealtimeV3Bridge,
    fatal: CodexRealtimeV3BridgeFatal,
  ): void => {
    const current = active;
    if (closed || !current || current.generation !== targetGeneration) return;
    const wait = sessionLost(current);
    active = null;
    current.spokenStop?.close("connection");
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
    scheduleRecovery("reconnect", false, wait ?? 0);
  };

  const onConnectionHealth = (
    targetGeneration: number,
    health: CodexRealtimeConnectionHealth,
  ): void => {
    if (closed) return;
    if (pendingGeneration === targetGeneration && health !== "connected") {
      pendingAbort?.abort(new Error(`Codex realtime replacement ${health} before activation`));
      return;
    }
    if (active?.generation !== targetGeneration) return;
    if (handover?.from.generation === targetGeneration) {
      // The session broke while its replacement is being connected. That one
      // takes over as soon as it can; until then nobody hears the person.
      if (handover.switching) return;
      const message = "Recovering the realtime provider connection";
      if (!active.connected()) {
        sessionLost(active);
        publish({
          status: "recovering",
          diagnostic: diagnostic("reconnect", message, true),
          error: message,
        });
      } else {
        healed(active);
        if (state.status === "recovering")
          publish({ status: "active", diagnostic: null, error: null });
      }
      return;
    }
    if (health !== "connected") {
      // Its replacement may already be on the way, as for a new microphone.
      scheduleRecovery("reconnect", false, connectionTask ? undefined : sessionLost(active));
      return;
    }
    // A short drop healed while the replacement had to wait, for a busy service
    // or because sessions keep dying.
    const waits = Boolean(state.busyRetry) || (trouble?.deaths ?? 0) > 1;
    if (
      reconnectTimer !== null &&
      waits &&
      active.connected() &&
      codexRealtimeMicrophoneHealthy(microphone)
    ) {
      const busyRetry = state.busyRetry;
      unscheduleTimeout(reconnectTimer);
      reconnectTimer = null;
      healed(active);
      if (!busyRetry) goOnInSession();
      else
        postponeReplacement(
          busyRetry.retryAt === null ? null : Math.max(busyRetry.retryAt - now().getTime(), 0),
        );
    }
  };

  const onMicrophoneEnded = (targetGeneration: number): void => {
    if (closed) return;
    if (pendingGeneration !== targetGeneration && active?.generation !== targetGeneration) return;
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
    scheduleRecovery("microphone", true, 0);
  };

  const startTimers = (rotateAfterMs = rotationInterval): void => {
    stopTimers();
    startActiveIntervals();
    rotationTimer = scheduleTimeout(() => {
      rotationTimer = null;
      if (!active) return;
      // A later try keeps the first deadline.
      active.replaceBy ??= now().getTime() + rotationMaxDeferral;
      rotateWhenQuiet(active.replaceBy);
    }, rotateAfterMs);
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
    if (state.voiceQuiet) {
      // Its last words may still be coming, muted.
      const silentFor = runtime.spokenStop?.silentForMs() ?? null;
      if (silentFor === null || silentFor < ROTATION_QUIET_SETTLE_MS) return false;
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
    if (closed) return;
    const current = active;
    if (!current || now().getTime() >= deadline || connectionQuiet(current)) {
      scheduleRecovery("rotation", false, 0);
      return;
    }
    rotationTimer = scheduleTimeout(() => {
      rotationTimer = null;
      rotateWhenQuiet(deadline);
    }, ROTATION_QUIET_POLL_MS);
  };

  const pause = (delayMs: number, signal: AbortSignal): Promise<void> => {
    let timer: unknown;
    return abortable(
      new Promise<void>((resolve) => {
        timer = scheduleTimeout(resolve, delayMs);
      }),
      signal,
    ).finally(() => unscheduleTimeout(timer));
  };

  /**
   * Move the call from the session in use to its accepted replacement: at a
   * quiet moment, with the microphone on one of them at a time. The old session
   * gives its last words only once it is closed, so it is closed here, and they
   * are stored while it still owns the ledger.
   */
  const switchSessions = async (
    current: NonNullable<typeof handover>,
    connected: CodexRealtimeWebrtcSession,
    signal: AbortSignal,
    armTimeout: () => void,
  ): Promise<void> => {
    const { from } = current;
    const check = (): void => {
      if (closed || signal.aborted || handover !== current) {
        throw signal.reason ?? domException("Aborted", "AbortError");
      }
    };
    const track = microphone?.getAudioTracks()[0];
    if (!track || !connected.setMicrophoneTrack) {
      throw new CodexRealtimeGenerationError("The replacement can't take over the microphone");
    }
    const pastDeadline = () => from.replaceBy !== null && now().getTime() >= from.replaceBy;
    const dropAt = now().getTime() + REPLACEMENT_STANDBY_MS;
    while (from.connected() && !connectionQuiet(from) && !pastDeadline()) {
      if (now().getTime() >= dropAt) {
        throw new CodexRealtimeGenerationError("No quiet moment to replace the voice session");
      }
      await pause(ROTATION_QUIET_POLL_MS, signal);
      check();
    }
    // An answer the old session has just been given is spoken there and must
    // not be repeated; one that arrives from now on is spoken by the new one.
    from.bridge.handover("switching");
    const settleBy = now().getTime() + CODEX_REALTIME_V3_DELIVERY_CONFIRMATION_MS;
    while (from.connected() && !from.bridge.deliveriesSettled() && now().getTime() < settleBy) {
      await pause(ROTATION_QUIET_POLL_MS, signal);
      check();
    }
    const speaking = from.connected() && !connectionQuiet(from);
    // From here until the new connection is active, nothing else may use the
    // lease version or the old connection's place in the ledger.
    stopTimers();
    const [, attached] = await Promise.all([
      from.transport.setMicrophoneTrack?.(null),
      connected.setMicrophoneTrack(track),
    ]);
    if (!attached || signal.aborted) {
      await from.transport.setMicrophoneTrack?.(track);
      check();
      throw new CodexRealtimeGenerationError("The replacement can't take over the microphone");
    }
    current.switching = true;
    armTimeout();
    const playFromReplacement = (): void => {
      current.speaker = connected;
      from.transport.setOutputMuted(true);
      from.spokenStop?.close("connection");
      connected.setOutputMuted(state.outputMuted);
      connected.activateRemoteAudio();
    };
    // A voice cut off by the deadline gets to finish what it is saying.
    if (!speaking) playFromReplacement();
    // Without a confirmation, what has arrived is all there is to keep: the new
    // session is in use already, so the call doesn't wait for more.
    const closing = from.closeUnconfirmed
      ? null
      : from.transport.drain?.().catch(() => {
          from.closeUnconfirmed = true;
        });
    if (closing) await abortable(closing, signal);
    check();
    if (speaking) playFromReplacement();
    await from.bridge.flush();
    check();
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
      // Compared by id: storing what was said meanwhile replaces the record.
      if (closed || !inUse(record)) {
        throw domException("Realtime connection generation was retired", "AbortError");
      }
      currentMode = renewedMode;
    }
    const kept = cause === "rotation" && staysInUse(active) ? active : null;
    // Freeze lease-version changes while this exact negotiation/activation
    // proof is in flight, but keep flushing the old active bridge so durable
    // updates are not suppressed while its replacement is prepared.
    stopNegotiationTimers();
    // The call goes on in the session in use, so its lease is renewed until the
    // switch. Activation then proves the newest version.
    if (kept) startActiveIntervals();
    const targetGeneration = ++generation;
    pendingGeneration = targetGeneration;
    const abort = new AbortController();
    pendingAbort = abort;
    const earlyEvents = createCodexRealtimeEarlyEventBuffer({
      onFatal: (error) => {
        if (pendingGeneration === targetGeneration && !abort.signal.aborted) abort.abort(error);
      },
    });
    const armNegotiationTimer = (): void => {
      clearNegotiationTimer();
      negotiationTimer = scheduleTimeout(() => {
        if (pendingGeneration === targetGeneration && !abort.signal.aborted) {
          abort.abort(
            new CodexRealtimeGenerationError(
              "Codex realtime negotiation did not open within 20 seconds",
            ),
          );
        }
      }, negotiationTimeout);
    };
    armNegotiationTimer();
    const endHandover = (): void => {
      if (!kept || handover?.from !== kept) return;
      handover = null;
      kept.bridge.handover(null);
    };
    // The person goes on in the old session and need not know of any of this.
    if (!kept)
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
              ? diagnostic(
                  "reconnect",
                  "Reconnecting the same realtime mode",
                  true,
                  targetGeneration,
                )
              : state.diagnostic,
        error: null,
      });
    let connected: CodexRealtimeWebrtcSession;
    // Updates sent to this connection only count as delivered while its
    // transport reports a healthy path.
    let transportHealth: CodexRealtimeConnectionHealth = "connected";
    // The session behind the path has died, whatever the path still reports.
    let sessionDied = false;
    try {
      // Persist a fragment provider's tail before the replacement broker reads
      // its startup history, while the old connection still owns the ledger.
      if (kept) {
        // The old session stays in use until its replacement is accepted, so
        // the replacement starts from what is stored now. What is said from
        // here on is collected and handed over at the switch.
        handover = { from: kept, words: [], switching: false, speaker: null };
        await kept.bridge.flush();
        kept.bridge.handover("requested");
      } else if (active?.transport.drain) {
        // Waited for once: over a path that is gone the confirmation never
        // comes, and what has arrived is all there is to keep.
        const old = active;
        if (!old.closeUnconfirmed) {
          await active.transport.drain().catch(() => {
            old.closeUnconfirmed = true;
          });
        }
        await old.bridge.flush();
      } else if (active && cause === "rotation") {
        // Record what the old connection delivered before the replacement
        // reads its startup state, so the new provider conversation is not
        // sent it again. Best effort: anything unrecorded is sent once more.
        await active.bridge.flush().catch(() => undefined);
      }
      if (closed || abort.signal.aborted || pendingGeneration !== targetGeneration) {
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
      if (closed || abort.signal.aborted || pendingGeneration !== targetGeneration) {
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
        ...(kept ? { holdMicrophone: true } : {}),
        onEventsCreated: earlyEvents.attach,
        onAudibleOutputState: (next: CodexRealtimeAudibleOutputState) =>
          onAudibleOutput(targetGeneration, next),
        onMicrophoneEnded: () => onMicrophoneEnded(targetGeneration),
        onConnectionHealth: (health: CodexRealtimeConnectionHealth) => {
          if (sessionDied) return;
          transportHealth = health;
          onConnectionHealth(targetGeneration, health);
        },
      };
      const starting = options.startTransport?.(commonTransportInput);
      connected = starting
        ? await (kept
            ? // An answer that never comes must not hold up the next try, and
              // one that comes too late is not used.
              abortable(starting, abort.signal).catch((error: unknown) => {
                void starting.then(
                  (late) => late.stop(),
                  () => undefined,
                );
                throw error;
              })
            : starting)
        : await startCodexLive({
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
      earlyEvents.close();
      endHandover();
      if (pendingGeneration === targetGeneration) {
        clearNegotiationTimer();
        pendingGeneration = null;
        pendingAbort = null;
      }
      throw error;
    }
    let audioFlow: RealtimeAudioFlowWatch | null = null;
    try {
      await waitForDataChannelOpen(connected.events, abort.signal);
      const words = handover?.words ?? [];
      if (kept && handover) {
        clearNegotiationTimer();
        await switchSessions(handover, connected, abort.signal, armNegotiationTimer);
      }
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
        if (closed || abort.signal.aborted || pendingGeneration !== targetGeneration) {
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
      const activate = () =>
        options.client.activateCodexRealtimeConnection(
          options.workspaceId,
          options.sessionId,
          currentMode.id,
          connected.connectionId,
          {
            operationId: connected.operationId,
            browserInstanceId: record.browserInstanceId,
            ownerKey: record.ownerKey,
            connectionEpoch: connected.connectionEpoch,
            // The lease was renewed while the old session stayed in use.
            expectedVersion: (kept && state.mode ? state.mode : currentMode).version,
            expectedConnectionEpoch: currentMode.connectionEpoch,
          },
          { signal: abort.signal },
        );
      const activated = kept ? await exclusive(activate) : await activate();
      if (activated.mode.state !== "active" && pendingGeneration === targetGeneration) {
        clearNegotiationTimer();
        earlyEvents.close();
        endHandover();
        connected.stop();
        transitionEnded();
        return;
      }
      if (
        closed ||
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
      const recorder = callRecorder;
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
          await syncForGeneration(record, targetGeneration, activated.mode.id, request),
        randomUUID,
        now: () => now().getTime(),
        setTimeout: scheduleTimeout,
        clearTimeout: unscheduleTimeout,
        deliveryHealthy: () =>
          transportHealth === "connected" &&
          (active?.generation === targetGeneration || hungUpCalls.has(record.operationId)),
        ...(options.getModelContext ? { getModelContext: options.getModelContext } : {}),
        acceptedDelegationItemIds,
        pendingDelegations,
        onDelegationReplayStateChange: (replay) => {
          if (inUse(record)) persistDelegationReplay(replay);
        },
        undelegatedTranscript,
        onUndelegatedTranscriptChange: (entries) => {
          if (inUse(record)) persistUndelegatedTranscript(entries);
        },
        onSnapshot: (nextBridge) => {
          if (active?.generation === targetGeneration) publish({ bridge: nextBridge });
        },
        onFatal: (fatal) => onBridgeFatal(targetGeneration, bridge, fatal),
        onFinalTranscript: (role, text) => {
          if (handover?.from.generation === targetGeneration) handover.words.push({ role, text });
          if (role === "assistant") audioFlow?.assistantReplied();
        },
        callClockMs: () => recorder?.clockMs() ?? null,
      });
      audioFlow = startAudioFlow(targetGeneration, connected, () => {
        if (active?.generation !== targetGeneration || transportHealth !== "connected") return;
        const at = now().getTime();
        if (!connected.drain && gaveUpAt !== null && at - gaveUpAt < SESSION_LASTED_MS) {
          // Nothing can confirm that such a session was dead, and two so close
          // together are more likely alive and quiet.
          soundMisleads = true;
          return;
        }
        gaveUpAt = at;
        sessionDied = true;
        // Asked to close in case it is there after all. Nothing waits for the
        // answer, but if one comes, silence doesn't mean that a session is dead.
        active.closeUnconfirmed = true;
        void connected.drain?.().then(
          () => {
            if (inUse(record)) soundMisleads = true;
          },
          () => undefined,
        );
        transportHealth = "failed";
        onConnectionHealth(targetGeneration, "failed");
      });
      if (previous && !previous.lost) worked(previous);
      previous?.spokenStop?.close("connection");
      active = {
        generation: targetGeneration,
        activatedAt: now().getTime(),
        worksSince: now().getTime(),
        lost: false,
        transport: connected,
        bridge,
        audioFlow,
        spokenStop: startSpokenStop(activated.mode.id, connected, audioFlow),
        replaceBy: null,
        // A drained session has ended although its path may still look healthy.
        connected: () => transportHealth === "connected" && connected.events.readyState === "open",
      };
      handover = null;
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
      sendHandoverContext(connected.events, words);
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
      earlyEvents.close();
      endHandover();
      connected.stop();
      // The call goes on without this one, so the server can close it already.
      // Ending the call closes it too, and so does the next connection.
      if (kept && inUse(record))
        void options.client
          .releaseSessionRealtimeConnection?.(
            options.workspaceId,
            options.sessionId,
            currentMode.id,
            connected.connectionId,
            {
              operationId: connected.operationId,
              browserInstanceId: record.browserInstanceId,
              ownerKey: record.ownerKey,
            },
          )
          .catch(() => undefined);
      if (pendingGeneration === targetGeneration) {
        clearNegotiationTimer();
        pendingGeneration = null;
        pendingAbort = null;
      }
      throw error;
    }
  };

  const beginRequest = (record: OwnerRecord): BeginSessionRealtimeRequest => ({
    operationId: record.operationId,
    browserInstanceId: record.browserInstanceId,
    ownerKey: record.ownerKey,
    model,
    ...(incoming ? { incomingCall: { callId: incoming.callId, device: incoming.device } } : {}),
  });

  const begin = async (
    record: OwnerRecord,
    recover: boolean,
    connectAfterBegin = true,
  ): Promise<SessionRealtimeMode | null> => {
    const request = beginRequest(record);
    const response = await options.client.beginSessionRealtime(
      options.workspaceId,
      options.sessionId,
      request,
    );
    const running = response.mode.state === "active" || response.mode.state === "preparing";
    if (closed || !inUse(record)) {
      // Hung up before the server answered. A hang-up that already knew the
      // call is ending it.
      if (running && !hungUpCalls.has(record.operationId)) {
        await finishInBackground(record, response.mode, request, "browser_unload").firstTry;
      }
      return null;
    }
    if (!running) {
      transitionEnded();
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
    const record = owner;
    await exclusive(async () => {
      const current = state.mode;
      if (!record || !inUse(record) || !current || current.state !== "active") {
        throw new Error("Codex realtime owner is not active");
      }
      const result = await options.client.heartbeatSessionRealtime(
        options.workspaceId,
        options.sessionId,
        current.id,
        {
          browserInstanceId: record.browserInstanceId,
          ownerKey: record.ownerKey,
          expectedVersion: current.version,
          ...(negotiateVideo ? { videoActive: videoSending } : {}),
        },
      );
      if (!inUse(record)) {
        // Hung up meanwhile: only its end needs the version.
        hungUpCalls.get(record.operationId)?.renewed(result.mode);
        return;
      }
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
    if (instruction && !closed) await endForRefusal(instruction);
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
    // The controller's own end, not the host's: it does not cancel a start.
    await hangUp(message, {
      status: "error",
      error: message,
      refusal: cause.refusal ?? null,
      failureCode: cause.failureCode ?? null,
      // Ending released the microphone; keep why it failed, so a host can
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
    if (trouble) {
      // Somebody is there: the call gets its full time again.
      const { deaths } = trouble;
      clearTrouble();
      inTrouble().deaths = deaths;
    }
    const replace = !codexRealtimeMicrophoneHealthy(microphone);
    scheduleRecovery(replace ? "microphone" : "manual", replace, 0);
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
    (handover?.speaker ?? active?.transport)?.setOutputMuted(muted);
    publish({ outputMuted: muted });
    active?.spokenStop?.ownMuteChanged();
  };

  const hearVoiceAgain = (): void => active?.spokenStop?.hear();

  const startCall = async () => {
    if (state.status === "lost_owner") {
      throw new Error("Realtime mode belongs to another browser owner");
    }
    if (!["idle", "error"].includes(state.status) || state.mode?.state === "active") return;
    closed = false;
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
    undelegatedTranscript = [];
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
      const task = (async () => {
        if (hungUpBeginnings.size > 0 || hungUpCalls.size > 0) await endHungUpCalls();
        if (inUse(record)) await begin(record, false);
      })();
      beginning = task;
      await task;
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
        // Waits for the server, and another call may ring meanwhile.
        await stopRealtime();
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
      // Refused by a busy service, the call is still starting: it tries again
      // by itself, and gives up in the snapshot.
      if (refusal || state.busyRetry) return;
      throw error;
    } finally {
      // A start that ended without connecting must not finish acquiring later.
      if (!active) microphoneWarmup.abort(domException("Realtime startup ended", "AbortError"));
      if (startupMicrophone === microphoneWarmup) startupMicrophone = null;
    }
  };

  const finishInBackground = (
    record: OwnerRecord,
    mode: SessionRealtimeMode,
    request: BeginSessionRealtimeRequest,
    reason: "user_stop" | "browser_unload",
    connection: ConnectionRuntime | null = null,
    underWay = new AbortController(),
  ): HungUpCall => {
    const call = finishHungUpCall({
      client: options.client,
      workspaceId: options.workspaceId,
      sessionId: options.sessionId,
      record,
      mode,
      begin: request,
      reason,
      connection,
      underWay,
      setTimeout: scheduleTimeout,
      clearTimeout: unscheduleTimeout,
    });
    hungUpCalls.set(record.operationId, call);
    void call.settled.then(() => hungUpCalls.delete(record.operationId));
    return call;
  };

  /**
   * End the call for the person at once: microphone released, sound off, and
   * the snapshot shows it ended, whatever the network, the provider or the
   * server does. Nothing brings it back. Its last words and its end reach the
   * server in the background; this settles after the first try.
   */
  const hangUp = async (
    message: string,
    failed?: Partial<CodexRealtimeControllerSnapshot>,
  ): Promise<void> => {
    const record = owner;
    const mode = state.mode;
    const connection = active;
    // During a switch the voice may already come from the replacement.
    handover?.speaker?.setOutputMuted(true);
    handover = null;
    // Kept from closing with the rest of the call: it may still have last words.
    active = null;
    connection?.spokenStop?.close("call_ended");
    connection?.audioFlow?.stop();
    connection?.transport.setOutputMuted(true);
    const request = record && beginRequest(record);
    const unanswered = mode ? null : (beginning ?? connectionTask);
    if (record) hungUpOperationIds.add(record.operationId);
    // The next call's requests must not wait for this one's.
    const underWay = requestsUnderWay;
    requestsUnderWay = new AbortController();
    mutationTail = Promise.resolve();
    microphoneAcquisition = null;
    transitionEnded(message, failed);
    if (unanswered) {
      const settled = unanswered.catch(() => undefined);
      hungUpBeginnings.add(settled);
      void settled.then(() => hungUpBeginnings.delete(settled));
    }
    if (record && request && mode && mode.state !== "ended") {
      await finishInBackground(record, mode, request, "user_stop", connection, underWay).firstTry;
    } else {
      connection?.bridge.close();
      connection?.transport.stop();
    }
  };

  /** Before a new call: the server takes one at a time. */
  const endHungUpCalls = async (): Promise<void> => {
    if (hungUpBeginnings.size > 0) {
      let timer: unknown;
      const limit = new Promise<void>((resolve) => {
        timer = scheduleTimeout(resolve, HUNG_UP_TRY_MS);
      });
      await Promise.race([Promise.all(hungUpBeginnings), limit]);
      unscheduleTimeout(timer);
    }
    for (const call of [...hungUpCalls.values()]) await call.end();
  };

  const stopRealtime = async (): Promise<void> => {
    // Another owner's call is not this one's to end.
    if (state.status !== "lost_owner") await hangUp("Realtime stopped by this browser");
  };

  /** Take up the call this browser already owns, after a reload. */
  const resume = async (record: OwnerRecord): Promise<void> => {
    closed = false;
    owner = record;
    const task = begin(record, true)
      .then(() => undefined)
      .catch(async (error: unknown) => {
        if (!inUse(record)) return;
        connectionTask = null;
        await handleConnectionFailure(error, "reload", false);
      })
      .finally(() => {
        if (connectionTask === task) connectionTask = null;
      });
    connectionTask = task;
    await task;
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
      if (closed || active || !["idle", "error"].includes(state.status)) return;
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
        const cancellation = cancellations;
        incoming.answered = true;
        incoming.accept();
        try {
          await incoming.task;
        } catch (error) {
          // Hung up while the failed connection was being ended.
          if (cancellations !== cancellation) return;
          // A failed speculative connection does not consume the accepted call.
          // Starting normally claims it with the existing answer path.
          if (incoming || closed) throw error;
          await startCall();
        }
        return;
      }
      await startCall();
    },
    observeLifecycle: async (lifecycle) => {
      // Late news of a call that was hung up here says nothing about this one.
      if (lifecycle && hungUpOperationIds.has(lifecycle.operationId)) return;
      // A busy call already waits for its next try. Its own events must not
      // start one early.
      if (
        busy &&
        (!lifecycle || (lifecycle.state === "active" && lifecycle.realtimeId === state.realtimeId))
      )
        return;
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
        publish({ status: "recovering", error: null });
        await resume(record);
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
          await resume(record);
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
      publish({
        status: "recovering",
        realtimeId: lifecycle.realtimeId,
        error: null,
      });
      await resume(record);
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
    hearVoiceAgain,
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
      closeBrowserResources();
      endCallRecording();
      listeners.clear();
    },
  };
  return controller;
}

function defaultRandomUUID(): string {
  if (!globalThis.crypto?.randomUUID) throw new Error("crypto.randomUUID is unavailable");
  return globalThis.crypto.randomUUID();
}
