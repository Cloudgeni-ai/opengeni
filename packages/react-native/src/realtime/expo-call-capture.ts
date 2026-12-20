import { requireOptionalNativeModule } from "expo-modules-core";
import type { NativeCallCapture } from "@opengeni/sdk/realtime";

/**
 * The call recording taps of the OpenGeniCall native module: the call's
 * audio device (AAC in ADTS, 48 kHz mono on iOS, the device's rate on
 * Android) and a sink on the shared camera or screen track (JPEG). Builds
 * before them have none of these functions.
 */
type OpenGeniCallRecordingModule = {
  callRecordingCapabilities?(): { audio: boolean; frames: boolean };
  startCallRecordingAudio?(timesliceMs: number): boolean;
  setCallRecordingAudioMuted?(muted: boolean): void;
  stopCallRecordingAudio?(): Promise<void>;
  startCallRecordingFrames?(
    trackId: string,
    intervalMs: number,
    maxLongSide: number,
    maxShortSide: number,
  ): boolean;
  stopCallRecordingFrames?(): void;
  addListener(
    eventName: "onCallRecordingAudio" | "onCallRecordingFrame",
    listener: (event: CallRecordingEvent) => void,
  ): { remove(): void };
};

/** `signature` (frames only): the frame's brightness grid, for skipping an unchanged picture. */
type CallRecordingEvent = { data?: string; durationMs?: number; signature?: string };

function bytesFromBase64(data: string): Uint8Array {
  const binary = globalThis.atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/**
 * The native capture a voice call is recorded with on this phone, or null
 * when this build has no taps (or the app left out the call audio device on
 * iOS, which the audio tap lives in). With only frames, the recording keeps
 * frames; with neither, the call is not recorded. Nothing here throws into a
 * call: a tap that cannot start leaves that part out.
 */
export function createExpoCallCapture(): NativeCallCapture | null {
  const native = requireOptionalNativeModule<OpenGeniCallRecordingModule>("OpenGeniCall");
  if (!native?.callRecordingCapabilities || !native.startCallRecordingAudio) return null;
  let capabilities: { audio: boolean; frames: boolean };
  try {
    capabilities = native.callRecordingCapabilities();
  } catch {
    return null;
  }
  if (!capabilities.audio && !capabilities.frames) return null;
  let audio: { remove(): void } | null = null;
  let frames: { remove(): void } | null = null;
  const quietly = (action: () => void) => {
    try {
      action();
    } catch {
      // A tap that fails leaves its part of the recording out.
    }
  };
  return {
    audioMimeType: "audio/aac",
    startAudio({ timesliceMs, onChunk }) {
      if (!capabilities.audio) return;
      audio?.remove();
      audio = native.addListener("onCallRecordingAudio", (event) => {
        if (typeof event.data !== "string" || event.data.length === 0) return;
        quietly(() =>
          onChunk(
            bytesFromBase64(event.data!),
            typeof event.durationMs === "number" ? { durationMs: event.durationMs } : undefined,
          ),
        );
      });
      quietly(() => {
        if (!native.startCallRecordingAudio!(timesliceMs)) {
          audio?.remove();
          audio = null;
        }
      });
    },
    setAudioMuted(muted) {
      quietly(() => native.setCallRecordingAudioMuted?.(muted));
    },
    async stopAudio() {
      // The last chunk arrives before the stop resolves.
      try {
        await native.stopCallRecordingAudio?.();
      } catch {
        // Already stopped.
      }
      audio?.remove();
      audio = null;
    },
    startFrames({ track, intervalMs, maxLongSide, maxShortSide, onFrame }) {
      if (!capabilities.frames || typeof track?.id !== "string") return;
      frames?.remove();
      frames = native.addListener("onCallRecordingFrame", (event) => {
        if (typeof event.data !== "string" || event.data.length === 0) return;
        quietly(() =>
          onFrame(
            bytesFromBase64(event.data!),
            typeof event.signature === "string" && event.signature.length > 0
              ? { signature: bytesFromBase64(event.signature) }
              : undefined,
          ),
        );
      });
      quietly(() => {
        if (!native.startCallRecordingFrames?.(track.id, intervalMs, maxLongSide, maxShortSide)) {
          frames?.remove();
          frames = null;
        }
      });
    },
    stopFrames() {
      quietly(() => native.stopCallRecordingFrames?.());
      frames?.remove();
      frames = null;
    },
  };
}
