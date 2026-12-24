import {
  type DesktopBridge,
  type DesktopSystemAudioErrorCode,
  getDesktopBridge,
  getDesktopSystemAudio,
} from "../desktop-bridge";
import { RecorderCaptureError } from "./recorder-types";

/** Whether this browser can share a tab's or the system's audio (Chromium on desktop). */
export function canCaptureSystemAudio(): boolean {
  return desktopSystemAudioSource() !== null || canShareDisplayAudio();
}

function canShareDisplayAudio(): boolean {
  const media = globalThis.navigator?.mediaDevices;
  if (!media || typeof media.getDisplayMedia !== "function") return false;
  const agent = globalThis.navigator.userAgent ?? "";
  const chromium = /\b(Chrome|Chromium|Edg)\//u.test(agent) && !/\bMobile\b/u.test(agent);
  // An Electron app shows no share picker unless it builds one; it records
  // other apps' audio itself (desktopSystemAudioSource) or not at all.
  return chromium && !/\bElectron\//u.test(agent);
}

export type SystemAudioKind = "desktop" | "display";

/** An open system audio capture: its stream, and how to end it. */
export type SystemAudioCapture = {
  stream: MediaStream;
  label: string;
  stop(): void;
};

/** Where a recorder's system audio track comes from. */
export type SystemAudioSource = {
  kind: SystemAudioKind;
  /** Open the capture; throws a {@link RecorderCaptureError} when it can't. */
  open(): Promise<SystemAudioCapture>;
};

/** The browser's share prompt: a tab or the screen, with its audio. */
export function displaySystemAudioSource(): SystemAudioSource {
  return {
    kind: "display",
    async open() {
      const media = globalThis.navigator?.mediaDevices;
      if (!media?.getDisplayMedia) {
        throw new RecorderCaptureError(
          "system_audio_unavailable",
          "This browser cannot share tab or system audio.",
        );
      }
      let display: MediaStream;
      try {
        display = await media.getDisplayMedia({ audio: true, video: true });
      } catch {
        throw new RecorderCaptureError("system_audio_not_shared", "Audio sharing was cancelled.");
      }
      for (const track of display.getVideoTracks()) {
        track.stop();
        display.removeTrack(track);
      }
      const audio = display.getAudioTracks();
      if (audio.length === 0) {
        throw new RecorderCaptureError(
          "system_audio_not_shared",
          "No audio was shared. Choose a tab or screen and turn on audio sharing.",
        );
      }
      return {
        stream: display,
        label: audio[0]?.label || "Shared audio",
        stop: () => {
          for (const track of display.getTracks()) track.stop();
        },
      };
    },
  };
}

type AudioTrackGenerator = MediaStreamTrack & {
  writable: WritableStream<unknown>;
};

/**
 * Other apps' audio from the desktop app this page runs in, or null outside
 * one (or in a version that can't): the Opengeni desktop app, or any app that
 * defines `window.opengeniSystemAudio` with `@opengeni/desktop`. The app
 * records everything the computer plays except its own sounds, without a
 * share prompt.
 */
export function desktopSystemAudioSource(
  bridge: DesktopBridge | null = getDesktopBridge(),
): SystemAudioSource | null {
  const capture = getDesktopSystemAudio(bridge);
  const scope = globalThis as {
    MediaStreamTrackGenerator?: new (init: { kind: "audio" }) => AudioTrackGenerator;
    AudioData?: new (init: {
      format: "f32-planar";
      sampleRate: number;
      numberOfFrames: number;
      numberOfChannels: number;
      timestamp: number;
      data: Float32Array;
    }) => unknown;
  };
  const Generator = scope.MediaStreamTrackGenerator;
  const AudioDataClass = scope.AudioData;
  if (!capture || !Generator || !AudioDataClass) return null;
  return {
    kind: "desktop",
    async open() {
      const generator = new Generator({ kind: "audio" });
      const writer = generator.writable.getWriter();
      let captureId: string | null = null;
      let sampleRate = 0;
      let timestamp = 0;
      // Samples can arrive before start() resolves; keep them until it does.
      const early: Array<[string, Float32Array]> = [];
      const write = (samples: Float32Array) => {
        if (samples.length === 0 || generator.readyState === "ended") return;
        const frame = new AudioDataClass({
          format: "f32-planar",
          sampleRate,
          numberOfFrames: samples.length,
          numberOfChannels: 1,
          timestamp,
          data: samples,
        });
        timestamp += (samples.length * 1_000_000) / sampleRate;
        void writer.write(frame).catch(() => undefined);
      };
      const stopSamples = capture.onSamples((id, samples) => {
        if (captureId === null) early.push([id, samples]);
        else if (id === captureId) write(samples);
      });
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        stopSamples();
        stopEnded();
        void writer.close().catch(() => undefined);
        generator.stop();
      };
      const stopEnded = capture.onEnded((id) => {
        // The app stopped recording other apps' audio: end the track, which
        // ends this one track and keeps the microphone recording.
        if (id === captureId) {
          finish();
          generator.dispatchEvent(new Event("ended"));
        }
      });
      try {
        const started = await capture.start();
        captureId = started.captureId;
        sampleRate = started.sampleRate;
      } catch (error) {
        finish();
        const failure = (error && typeof error === "object" ? error : {}) as {
          code?: unknown;
          message?: unknown;
        };
        const message =
          typeof failure.message === "string"
            ? failure.message
            : "This computer can't record its own audio.";
        throw new RecorderCaptureError(
          "system_audio_unavailable",
          message,
          desktopSystemAudioReason(failure.code),
        );
      }
      for (const [id, samples] of early.splice(0)) if (id === captureId) write(samples);
      const id = captureId;
      return {
        stream: new MediaStream([generator]),
        label: "Computer audio",
        stop: () => {
          finish();
          void capture.stop(id).catch(() => undefined);
        },
      };
    },
  };
}

/** The system audio source a recorder uses when none is given. */
export function defaultSystemAudioSource(): SystemAudioSource | null {
  return desktopSystemAudioSource() ?? (canShareDisplayAudio() ? displaySystemAudioSource() : null);
}

function desktopSystemAudioReason(code: unknown): DesktopSystemAudioErrorCode {
  return code === "unavailable" ||
    code === "permission_denied" ||
    code === "sound_server_unavailable"
    ? code
    : "capture_failed";
}
