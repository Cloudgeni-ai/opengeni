import type { ComponentType } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import {
  createSessionRealtimeController,
  nativeCallCaptureSources,
  type CreateSessionRealtimeControllerOptions,
  type NativeCallCapture,
  type SessionRealtimeController,
  type SessionRealtimeOwnerStorage,
} from "@opengeni/sdk/realtime";
import type { SessionRealtimeControllerFactory } from "@opengeni/react/session-realtime";

/**
 * The WebRTC entry points a native host supplies, in the shape of
 * `react-native-webrtc`. Everything else (negotiation, the realtime ledger,
 * delegation, recovery and lifecycle) stays in the shared SDK controller that
 * the web uses.
 */
export interface NativeWebRtcAdapter {
  createPeerConnection(): RTCPeerConnection;
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
  /**
   * Draws a local video track, for the call's live self-view while the
   * camera is shared. Without it the self-view shows a camera symbol.
   */
  VideoView?: ComponentType<NativeVideoViewProps> | undefined;
}

export type NativeVideoViewProps = {
  track: MediaStreamTrack;
  /** Mirror it, as the front camera is shown to the person it films. */
  mirror: boolean;
  style?: StyleProp<ViewStyle> | undefined;
};

export type NativeRealtimeControllerFactoryOptions = {
  /**
   * Owner-proof storage. Defaults to process memory, which matches the web's
   * tab-scoped session storage: a relaunched app recovers through the server
   * lifecycle rather than a stale local proof.
   */
  storage?: SessionRealtimeOwnerStorage | undefined;
  /**
   * The native taps that record the call for the chat's agent (the call's
   * audio device and the shared video track; see `NativeCallCapture`).
   * Without one, calls are not recorded on this host.
   */
  callCapture?: NativeCallCapture | undefined;
};

/** Process-lifetime owner storage, the native counterpart of `sessionStorage`. */
export function createMemoryRealtimeOwnerStorage(): SessionRealtimeOwnerStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, String(value)),
    removeItem: (key) => void values.delete(key),
  };
}

type AudioTrackLike = { kind?: string; enabled: boolean };
type StreamLike = { getAudioTracks?: () => AudioTrackLike[]; getTracks?: () => AudioTrackLike[] };

function audioTracks(stream: unknown): AudioTrackLike[] {
  const candidate = stream as StreamLike | null | undefined;
  if (!candidate) return [];
  if (typeof candidate.getAudioTracks === "function") return candidate.getAudioTracks();
  if (typeof candidate.getTracks === "function")
    return candidate.getTracks().filter((track) => track.kind === "audio");
  return [];
}

/**
 * Native WebRTC plays remote audio itself, through the call audio session. The
 * SDK still drives an audio element (attach, mute, play, detach), so this
 * stand-in maps those calls onto the remote audio tracks: muting disables the
 * tracks, and play resolves because playback is already live.
 */
export function createNativeRemoteAudio(): HTMLAudioElement {
  let source: unknown = null;
  let muted = false;
  let paused = true;
  const apply = () => {
    const enabled = !muted && !paused;
    for (const track of audioTracks(source)) track.enabled = enabled;
  };
  const element = {
    autoplay: true,
    get muted() {
      return muted;
    },
    set muted(value: boolean) {
      muted = Boolean(value);
      apply();
    },
    get srcObject() {
      return source;
    },
    set srcObject(value: unknown) {
      source = value ?? null;
      if (source === null) paused = true;
      apply();
    },
    get paused() {
      return paused;
    },
    async play() {
      paused = false;
      apply();
    },
    pause() {
      paused = true;
      apply();
    },
  };
  return element as unknown as HTMLAudioElement;
}

/**
 * Controller factory for `useSessionRealtime({ controllerFactory })`: the
 * shared SDK controller with native WebRTC, a native remote-audio stand-in and
 * owner storage injected. No realtime logic is forked.
 */
export function createNativeRealtimeControllerFactory(
  webrtc: NativeWebRtcAdapter,
  options: NativeRealtimeControllerFactoryOptions = {},
): SessionRealtimeControllerFactory {
  const storage = options.storage ?? createMemoryRealtimeOwnerStorage();
  const callCapture = options.callCapture;
  return (controllerOptions: CreateSessionRealtimeControllerOptions): SessionRealtimeController =>
    createSessionRealtimeController({
      ...controllerOptions,
      // Web capture (MediaRecorder, canvas) does not exist here: use the
      // native taps for the same recording client, or record nothing.
      callRecording:
        controllerOptions.callRecording && callCapture
          ? {
              client: controllerOptions.callRecording.client,
              sources: nativeCallCaptureSources(callCapture),
            }
          : undefined,
      storage: controllerOptions.storage ?? storage,
      remoteAudio: controllerOptions.remoteAudio ?? createNativeRemoteAudio(),
      createPeerConnection: () => webrtc.createPeerConnection(),
      getUserMedia: (constraints) => webrtc.getUserMedia(constraints),
    });
}

/**
 * The rear camera, for showing the voice model what is in front of the
 * caller, at a modest resolution: the model samples the view itself.
 */
export async function acquireNativeCameraTrack(
  webrtc: Pick<NativeWebRtcAdapter, "getUserMedia">,
  facing: "back" | "front" = "back",
): Promise<MediaStreamTrack> {
  const media = await webrtc.getUserMedia({
    audio: false,
    video: {
      facingMode: facing === "front" ? "user" : "environment",
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 15, max: 30 },
    },
  });
  const [track] = media.getVideoTracks();
  if (!track) {
    media.getTracks().forEach((candidate) => candidate.stop());
    throw new Error("No camera track is available");
  }
  return track;
}
