import { domException } from "./dom-compat";
import type {
  CodexRealtimeVoice,
  CodexRealtimeWebrtcRequest,
  CodexRealtimeWebrtcResponse,
} from "./types";
import {
  createRealtimeOutputLevelMeter,
  type RealtimeOutputLevelMeter,
  realtimeOutputLevelSupported,
} from "./realtime-output-level";
import type { SpokenStopVoice } from "./realtime-spoken-stop";
import type { PreparedRealtimeWebrtc } from "./realtime-webrtc-preparation";
import { createRealtimeEventsChannel } from "./realtime-webrtc-preparation";
import type { RealtimeConnectionTicket } from "./realtime-connection-ticket";

export type CodexRealtimeNegotiator = (
  request: CodexRealtimeWebrtcRequest,
  options: { signal?: AbortSignal | undefined },
) => Promise<CodexRealtimeWebrtcResponse>;

export type CodexRealtimeMicrophoneErrorCode =
  | "permission_denied"
  | "device_not_found"
  | "device_unavailable"
  | "track_ended"
  | "acquisition_failed";

export class CodexRealtimeMicrophoneError extends Error {
  constructor(
    readonly code: CodexRealtimeMicrophoneErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CodexRealtimeMicrophoneError";
  }
}

export type CodexRealtimeAudibleOutputState = "inactive" | "pending" | "audible" | "blocked";

export type CodexRealtimeConnectionHealth = "connected" | "disconnected" | "failed" | "closed";

export type AcquireCodexRealtimeMicrophoneOptions = {
  signal?: AbortSignal | undefined;
  getUserMedia?: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | undefined;
};

export type StartCodexRealtimeWebrtcOptions = {
  /** A caller-owned local offer, consumed once; microphone capture still starts at admission. */
  prepared?: PreparedRealtimeWebrtc | undefined;
  /**
   * A connection prepared in advance for `prepared`'s offer (Instant
   * Connect). The call starts with the exact SDP it was prepared for, and the
   * server answers without contacting the provider when it still matches.
   */
  connectionTicket?: RealtimeConnectionTicket | undefined;
  /**
   * Pre-negotiate the events channel of a new offer with this id (WARP),
   * only where the model's route takes one. A prepared offer keeps its own.
   */
  dataChannelId?: number | undefined;
  negotiate: CodexRealtimeNegotiator;
  /** Exact configured provider model expected from the server broker. */
  expectedModel?: CodexRealtimeWebrtcResponse["model"];
  realtimeId: string;
  operationId: string;
  browserInstanceId: string;
  ownerKey: string;
  expectedVersion: number;
  expectedConnectionEpoch: number;
  rotate: boolean;
  signal?: AbortSignal | undefined;
  /**
   * @deprecated Ignored and no longer sent. The voice gets the session
   * agent's own identity and instructions from the server; put voice guidance
   * in the session or agent instructions instead.
   */
  instructions?: string | undefined;
  voice?: CodexRealtimeVoice | undefined;
  /** Injectable browser seams make complete SDP negotiation deterministic in tests. */
  createPeerConnection?: (() => RTCPeerConnection) | undefined;
  getUserMedia?: ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | undefined;
  /** Called synchronously immediately after `oai-events` is created. */
  onEventsCreated?: ((events: RTCDataChannel) => void) | undefined;
  /** Reuse a caller-owned microphone across transparent connection rotations. */
  media?: MediaStream | undefined;
  /**
   * Connect without sending the microphone: the audio section carries no track
   * until `setMicrophoneTrack` attaches one. For a connection that is to take
   * over from one the person is still talking to.
   */
  holdMicrophone?: boolean | undefined;
  /**
   * Audio element that plays the provider's remote WebRTC track. Without one,
   * this low-level transport leaves the track to the caller; the realtime
   * controllers always supply one (see `defaultRealtimeRemoteAudio`).
   */
  remoteAudio?: HTMLAudioElement | undefined;
  /** Replacement transports defer taking over the shared audio element until promotion. */
  activateRemoteAudio?: boolean | undefined;
  /**
   * Negotiate a send-only video section (for models that take live video),
   * so `setVideoTrack` can share a camera or screen mid-call without
   * renegotiating. A prepared offer must have been prepared with video too.
   */
  video?: boolean | undefined;
  /** Consume muted incoming-call audio before acceptance to keep playout current. */
  primeRemoteAudio?: boolean | undefined;
  onAudibleOutputState?: ((state: CodexRealtimeAudibleOutputState) => void) | undefined;
  onMicrophoneEnded?: (() => void) | undefined;
  onConnectionHealth?: ((health: CodexRealtimeConnectionHealth) => void) | undefined;
};

export type CodexRealtimeWebrtcSession = {
  readonly peerConnection: RTCPeerConnection;
  readonly events: RTCDataChannel;
  readonly media: MediaStream;
  readonly operationId: string;
  readonly connectionId: string;
  readonly connectionEpoch: number;
  readonly startupFenceSequence: number;
  readonly modeVersion: number;
  microphoneHealthy(): boolean;
  audibleOutputState(): CodexRealtimeAudibleOutputState;
  setOutputMuted(muted: boolean): void;
  activateRemoteAudio(): void;
  retryAudibleOutput(): Promise<boolean>;
  /**
   * Silence the voice for the person while its loudness (0..1) can still be
   * read, apart from their own mute. Only where the call has the spoken stop
   * and the browser can do this.
   */
  quietOutput?: { set(quiet: boolean): void; level(): number | null };
  /** What a spoken stop needs of this connection; absent where it can't be had. */
  spokenStop?: SpokenStopVoice;
  /**
   * Send this microphone track on the connection, or no sound with null.
   * Absent where the runtime can't exchange tracks without renegotiating;
   * resolves false when the track could not be exchanged.
   */
  setMicrophoneTrack?(track: MediaStreamTrack | null): Promise<boolean>;
  /**
   * Send a video track (a camera or a screen) on the negotiated video
   * section, or stop sending with null. Absent when the connection has no
   * video section; resolves false when the track could not be attached.
   */
  setVideoTrack?(track: MediaStreamTrack | null): Promise<boolean>;
  /**
   * Tell the voice model what the caller shares now (`null`: nothing), so it
   * tells the live view apart from earlier frames. Transports whose model
   * takes no video leave it out.
   */
  announceVideo?(source: "camera" | "screen" | null): void;
  /** Gracefully finish provider output before sealing the durable ledger. */
  drain?(): Promise<void>;
  /**
   * Whether the provider sends sound all the time just now, silence included,
   * so that a call whose sound stops arriving has died. Transports that don't
   * know leave it out, and the connection's own state decides alone.
   */
  sendsContinuously?(): boolean;
  /**
   * Whether reply audio the transport buffered itself is still playing. Only
   * transports that play buffered audio after the provider finished a turn
   * implement it; a planned rotation waits until it is false.
   */
  outputPlaying?(): boolean;
  /** Idempotently close media, data channel, and peer transport. */
  stop(): void;
};

/**
 * Complete the browser half of native connected-Codex GPT-Live V3 negotiation.
 * Provider credentials never enter this boundary: `negotiate` sends SDP,
 * public session configuration, and the active browser-owner proof only to the
 * Opengeni API.
 */
export async function startCodexRealtimeWebrtc(
  options: StartCodexRealtimeWebrtcOptions,
): Promise<CodexRealtimeWebrtcSession> {
  throwIfAborted(options.signal);
  const prepared = options.prepared?.claim();
  const peerConnection =
    prepared?.peerConnection ?? (options.createPeerConnection ?? defaultPeerConnection)();
  const dataChannelId = prepared ? prepared.dataChannelId : options.dataChannelId;
  const events = prepared?.events ?? createRealtimeEventsChannel(peerConnection, dataChannelId);
  try {
    options.onEventsCreated?.(events);
  } catch (error) {
    try {
      events.close();
    } finally {
      peerConnection.close();
    }
    throw error;
  }
  let media: MediaStream | null = null;
  let ownsMedia = false;
  let stopped = false;
  let remoteStream: MediaStream | null = null;
  const remoteTracks = new Set<MediaStreamTrack>();
  let remoteAudioActive = options.activateRemoteAudio ?? true;
  let outputMuted = false;
  let outputQuiet = false;
  let levelMeter: RealtimeOutputLevelMeter | null = null;
  let audibleOutput: CodexRealtimeAudibleOutputState = "inactive";
  let audioAttempt = 0;

  const publishAudibleOutput = (next: CodexRealtimeAudibleOutputState): void => {
    if (stopped && next !== "inactive") return;
    audibleOutput = next;
    options.onAudibleOutputState?.(next);
  };

  // The person's own mute turns the tracks off. While the voice is only kept
  // quiet they stay on, or their loudness could not be read.
  const tracksEnabled = (): boolean => remoteAudioActive && !outputMuted;
  const applyOutput = (): void => {
    remoteTracks.forEach((track) => {
      track.enabled = tracksEnabled();
    });
    if (options.remoteAudio) options.remoteAudio.muted = !tracksEnabled() || outputQuiet;
  };

  const playRemoteAudio = async (): Promise<boolean> => {
    const remoteAudio = options.remoteAudio;
    const stream = remoteStream;
    if (stopped || !remoteAudioActive || !remoteAudio || !stream) return false;
    remoteAudio.autoplay = true;
    remoteAudio.muted = outputMuted || outputQuiet;
    if (remoteAudio.srcObject !== stream) remoteAudio.srcObject = stream;
    const attempt = ++audioAttempt;
    publishAudibleOutput("pending");
    try {
      await remoteAudio.play();
      if (stopped || attempt !== audioAttempt || remoteAudio.srcObject !== stream) return false;
      publishAudibleOutput("audible");
      return true;
    } catch {
      if (!stopped && attempt === audioAttempt && remoteAudio.srcObject === stream) {
        publishAudibleOutput("blocked");
      }
      return false;
    }
  };

  const onRemoteTrack = (event: RTCTrackEvent): void => {
    if (stopped || event.track.kind !== "audio") return;
    remoteTracks.add(event.track);
    event.track.enabled = tracksEnabled();
    const stream = event.streams[0];
    if (!stream) return;
    remoteStream = stream;
    if (remoteAudioActive) void playRemoteAudio();
    else if (
      options.primeRemoteAudio &&
      options.remoteAudio &&
      options.remoteAudio.srcObject === null
    ) {
      // Consume incoming silence while ringing instead of accumulating it in
      // the receiver's playout buffer. The track and sink both remain muted.
      // A staged replacement must never take the live connection's sink.
      options.remoteAudio.autoplay = true;
      options.remoteAudio.muted = true;
      options.remoteAudio.srcObject = stream;
      void options.remoteAudio.play().catch(() => undefined);
    }
  };
  if (options.remoteAudio) peerConnection.addEventListener("track", onRemoteTrack);
  const onConnectionState = (): void => {
    if (stopped) return;
    const peerState = peerConnection.connectionState;
    const iceState = peerConnection.iceConnectionState;
    if (peerState === "failed" || iceState === "failed") {
      options.onConnectionHealth?.("failed");
    } else if (peerState === "disconnected" || iceState === "disconnected") {
      options.onConnectionHealth?.("disconnected");
    } else if (peerState === "closed" || iceState === "closed") {
      options.onConnectionHealth?.("closed");
    } else if (peerState === "connected" || iceState === "connected" || iceState === "completed") {
      options.onConnectionHealth?.("connected");
    }
  };
  const onChannelClose = (): void => {
    if (!stopped) options.onConnectionHealth?.("closed");
  };
  const onChannelError = (): void => {
    if (!stopped) options.onConnectionHealth?.("failed");
  };
  peerConnection.addEventListener("connectionstatechange", onConnectionState);
  peerConnection.addEventListener("iceconnectionstatechange", onConnectionState);
  events.addEventListener("close", onChannelClose);
  events.addEventListener("error", onChannelError);
  let audioTracks: MediaStreamTrack[] = [];
  let microphoneSender: RTCRtpSender | null = prepared?.sender ?? null;
  let videoSender: RTCRtpSender | null = prepared?.videoSender ?? null;
  const onMicrophoneEnded = (): void => {
    if (!stopped) options.onMicrophoneEnded?.();
  };
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    audioAttempt += 1;
    levelMeter?.close();
    levelMeter = null;
    options.signal?.removeEventListener("abort", stop);
    if (options.remoteAudio) peerConnection.removeEventListener("track", onRemoteTrack);
    peerConnection.removeEventListener("connectionstatechange", onConnectionState);
    peerConnection.removeEventListener("iceconnectionstatechange", onConnectionState);
    events.removeEventListener("close", onChannelClose);
    events.removeEventListener("error", onChannelError);
    for (const track of audioTracks) track.removeEventListener?.("ended", onMicrophoneEnded);
    try {
      events.close();
    } finally {
      try {
        if (ownsMedia) media?.getTracks().forEach((track) => track.stop());
      } finally {
        if (options.remoteAudio && options.remoteAudio.srcObject === remoteStream) {
          options.remoteAudio.pause();
          options.remoteAudio.srcObject = null;
        }
        remoteStream = null;
        publishAudibleOutput("inactive");
        peerConnection.close();
      }
    }
  };
  options.signal?.addEventListener("abort", stop, { once: true });

  try {
    const getUserMedia = options.getUserMedia ?? defaultGetUserMedia;
    if (options.media) {
      media = options.media;
    } else {
      media = await acquireCodexRealtimeMicrophone({
        getUserMedia,
        signal: options.signal,
      });
      ownsMedia = true;
    }
    throwIfAborted(options.signal);
    audioTracks = media.getAudioTracks();
    if (audioTracks.length === 0) {
      throw new CodexRealtimeMicrophoneError(
        "device_not_found",
        "No microphone audio track is available",
      );
    }
    if (!microphoneTracksHealthy(audioTracks)) {
      throw new CodexRealtimeMicrophoneError(
        "track_ended",
        "The microphone audio track is no longer available",
      );
    }
    for (const track of audioTracks) {
      track.addEventListener?.("ended", onMicrophoneEnded);
      if (!prepared?.sender && !options.holdMicrophone)
        microphoneSender = peerConnection.addTrack(track, media!);
    }
    if (options.holdMicrophone && !microphoneSender) {
      microphoneSender = peerConnection.addTransceiver("audio", { direction: "sendrecv" }).sender;
    }
    if (
      options.video &&
      !videoSender &&
      !prepared?.sender &&
      typeof peerConnection.addTransceiver === "function"
    ) {
      // Before the offer, so the provider accepts video from the start; the
      // section sends nothing until a track is attached.
      videoSender = peerConnection.addTransceiver("video", { direction: "sendonly" }).sender;
    }
    let localSdp: string;
    if (prepared?.sender && prepared.sdp) {
      // The sendrecv audio section already exists; replacing its null track
      // does not renegotiate SDP or open the microphone before Answer.
      if (!options.holdMicrophone) await prepared.sender.replaceTrack(audioTracks[0]!);
      // A connection prepared in advance is for the SDP it was prepared with
      // (the same offer, perhaps without candidates gathered since).
      localSdp =
        options.connectionTicket?.sdp ?? peerConnection.localDescription?.sdp ?? prepared.sdp;
    } else {
      const offer = await peerConnection.createOffer();
      if (offer.type !== "offer" || !offer.sdp) {
        throw new Error("Browser did not create a WebRTC SDP offer");
      }
      await peerConnection.setLocalDescription(offer);
      localSdp = peerConnection.localDescription?.sdp ?? offer.sdp;
    }
    throwIfAborted(options.signal);
    const answer = await options.negotiate(
      {
        realtimeId: options.realtimeId,
        operationId: options.operationId,
        browserInstanceId: options.browserInstanceId,
        ownerKey: options.ownerKey,
        expectedVersion: options.expectedVersion,
        expectedConnectionEpoch: options.expectedConnectionEpoch,
        rotate: options.rotate,
        browserActivation: "required",
        sdp: localSdp,
        version: "v3",
        ...(options.voice === undefined ? {} : { voice: options.voice }),
        ...(dataChannelId === undefined ? {} : { dataChannelId }),
        ...(options.connectionTicket && prepared?.sender && prepared.sdp
          ? { connectionTicket: options.connectionTicket.ticket }
          : {}),
      },
      { signal: options.signal },
    );
    throwIfAborted(options.signal);
    if (
      answer.version !== "v3" ||
      answer.model !== (options.expectedModel ?? "gpt-live-1-boulder-alpha") ||
      !answer.sdp
    ) {
      throw new Error("The voice service returned an incompatible Codex realtime answer");
    }
    await peerConnection.setRemoteDescription({
      type: "answer",
      sdp: answer.sdp,
    });
    throwIfAborted(options.signal);
    return {
      peerConnection,
      events,
      media,
      operationId: options.operationId,
      connectionId: answer.connectionId,
      connectionEpoch: answer.connectionEpoch,
      startupFenceSequence: answer.startupFenceSequence,
      modeVersion: answer.modeVersion,
      microphoneHealthy: () => microphoneTracksHealthy(audioTracks),
      audibleOutputState: () => audibleOutput,
      setOutputMuted: (muted) => {
        outputMuted = muted;
        applyOutput();
      },
      activateRemoteAudio: () => {
        if (stopped || remoteAudioActive) return;
        remoteAudioActive = true;
        remoteTracks.forEach((track) => {
          track.enabled = tracksEnabled();
        });
        if (remoteStream) void playRemoteAudio();
      },
      retryAudibleOutput: playRemoteAudio,
      ...(answer.spokenStop === true && options.remoteAudio && realtimeOutputLevelSupported()
        ? {
            quietOutput: {
              set: (quiet: boolean) => {
                if (stopped) return;
                outputQuiet = quiet;
                applyOutput();
                if (quiet && remoteStream)
                  levelMeter ??= createRealtimeOutputLevelMeter(remoteStream);
              },
              level: () => levelMeter?.read() ?? null,
            },
          }
        : {}),
      ...(typeof microphoneSender?.replaceTrack === "function" &&
      typeof peerConnection.addTransceiver === "function"
        ? {
            setMicrophoneTrack: async (track: MediaStreamTrack | null): Promise<boolean> => {
              if (stopped || !microphoneSender) return false;
              try {
                await microphoneSender.replaceTrack(track);
                return true;
              } catch {
                return false;
              }
            },
          }
        : {}),
      ...(videoSender
        ? {
            setVideoTrack: async (track: MediaStreamTrack | null): Promise<boolean> => {
              if (stopped || !videoSender) return false;
              try {
                await videoSender.replaceTrack(track);
                return true;
              } catch {
                return false;
              }
            },
          }
        : {}),
      stop,
    };
  } catch (error) {
    stop();
    throw error;
  }
}

export async function acquireCodexRealtimeMicrophone(
  options: AcquireCodexRealtimeMicrophoneOptions = {},
): Promise<MediaStream> {
  const getUserMedia = options.getUserMedia ?? defaultGetUserMedia;
  let media: MediaStream;
  try {
    media = await abortableMedia(getUserMedia({ audio: true }), options.signal);
  } catch (error) {
    throw microphoneAcquisitionError(error, options.signal);
  }
  const tracks = media.getAudioTracks();
  if (tracks.length === 0) {
    media.getTracks().forEach((track) => track.stop());
    throw new CodexRealtimeMicrophoneError(
      "device_not_found",
      "No microphone audio track is available",
    );
  }
  if (!microphoneTracksHealthy(tracks)) {
    media.getTracks().forEach((track) => track.stop());
    throw new CodexRealtimeMicrophoneError(
      "track_ended",
      "The microphone audio track is no longer available",
    );
  }
  return media;
}

export function codexRealtimeMicrophoneHealthy(media: MediaStream | null): boolean {
  return media !== null && microphoneTracksHealthy(media.getAudioTracks());
}

function microphoneTracksHealthy(tracks: readonly MediaStreamTrack[]): boolean {
  return tracks.length > 0 && tracks.every((track) => track.readyState !== "ended");
}

function microphoneAcquisitionError(error: unknown, signal: AbortSignal | undefined): Error {
  if (signal?.aborted) {
    return signal.reason instanceof Error ? signal.reason : domException("Aborted", "AbortError");
  }
  const name = mediaErrorName(error);
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return new CodexRealtimeMicrophoneError(
      "permission_denied",
      "Microphone permission was denied",
    );
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return new CodexRealtimeMicrophoneError("device_not_found", "No microphone device was found");
  }
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
    return new CodexRealtimeMicrophoneError(
      "device_unavailable",
      "The microphone device is unavailable",
    );
  }
  return new CodexRealtimeMicrophoneError(
    "acquisition_failed",
    "Microphone capture could not be started",
  );
}

/**
 * The capture error's name. Browsers reject with a DOMException; React Native
 * WebRTC rejects with a plain `MediaStreamError` object (`{ name, message }`,
 * not an Error), for example `SecurityError` when microphone permission is
 * denied, so the name is read from any object.
 */
function mediaErrorName(error: unknown): string {
  if (error === null || typeof error !== "object") return "";
  const name = (error as { name?: unknown }).name;
  return typeof name === "string" ? name : "";
}

function defaultPeerConnection(): RTCPeerConnection {
  if (typeof RTCPeerConnection === "undefined") {
    throw new Error("WebRTC is not available in this environment");
  }
  return new RTCPeerConnection();
}

/**
 * The element a realtime controller plays replies through when its host
 * supplies none. It stays detached from the document: a media element plays a
 * WebRTC stream the same way without being rendered, and owning it here means
 * replies never depend on when, or whether, a host mounts an element. Undefined
 * outside browsers; native hosts pass their own.
 */
export function defaultRealtimeRemoteAudio(): HTMLAudioElement | undefined {
  if (typeof Audio === "undefined") return undefined;
  const element = new Audio();
  element.autoplay = true;
  return element;
}

async function defaultGetUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("Microphone capture is not available in this environment");
  }
  return await navigator.mediaDevices.getUserMedia(constraints);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason ?? domException("Aborted", "AbortError");
  }
}

async function abortableMedia(
  pending: Promise<MediaStream>,
  signal: AbortSignal | undefined,
): Promise<MediaStream> {
  if (!signal) return await pending;
  throwIfAborted(signal);
  let rejectAbort: ((reason?: unknown) => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const onAbort = (): void => {
    rejectAbort?.(signal.reason ?? domException("Aborted", "AbortError"));
  };
  signal.addEventListener("abort", onAbort, { once: true });
  // If permission resolves after cancellation won the race, stop the newly
  // acquired tracks rather than leaking a detached microphone capture.
  void pending.then(
    (lateMedia) => {
      if (signal.aborted) lateMedia.getTracks().forEach((track) => track.stop());
    },
    () => undefined,
  );
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
