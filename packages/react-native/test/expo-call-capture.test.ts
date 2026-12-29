import { describe, expect, mock, test } from "bun:test";

type Listener = (event: { data?: string; durationMs?: number; signature?: string }) => void;
const listeners = new Map<string, Listener>();
const calls: string[] = [];
let capabilities = { audio: true, frames: true };
const recordingModule: Record<string, unknown> = {
  callRecordingCapabilities: () => capabilities,
  startCallRecordingAudio: (timesliceMs: number) => {
    calls.push(`audio:${timesliceMs}`);
    return true;
  },
  setCallRecordingAudioMuted: (muted: boolean) => void calls.push(`muted:${muted}`),
  stopCallRecordingAudio: async () => {
    // The last chunk comes in before the stop resolves.
    listeners.get("onCallRecordingAudio")?.({ data: btoa("end"), durationMs: 1_200 });
    calls.push("audio:stop");
  },
  startCallRecordingFrames: (trackId: string, interval: number, long: number, short: number) => {
    calls.push(`frames:${trackId}:${interval}:${long}x${short}`);
    return trackId !== "missing";
  },
  stopCallRecordingFrames: () => void calls.push("frames:stop"),
  addListener: (name: string, listener: Listener) => {
    listeners.set(name, listener);
    return { remove: () => listeners.delete(name) };
  },
};

mock.module("expo-modules-core", () => ({
  requireOptionalNativeModule: (name: string) => (name === "OpenGeniCall" ? recordingModule : null),
}));

const { createExpoCallCapture } = await import("../src/realtime/expo-call-capture");

describe("Expo call capture", () => {
  test("hands the native taps' chunks and frames to the recorder as bytes", async () => {
    const capture = createExpoCallCapture();
    expect(capture?.audioMimeType).toBe("audio/aac");
    const chunks: Array<{ text: string; durationMs: number | undefined }> = [];
    capture!.startAudio({
      timesliceMs: 5_000,
      onChunk: (bytes, info) =>
        chunks.push({ text: new TextDecoder().decode(bytes), durationMs: info?.durationMs }),
    });
    listeners.get("onCallRecordingAudio")?.({ data: btoa("aac-1"), durationMs: 5_013 });
    capture!.setAudioMuted(true);
    const frames: string[] = [];
    capture!.startFrames({
      track: { id: "video-1" } as MediaStreamTrack,
      intervalMs: 1_000,
      maxLongSide: 1_280,
      maxShortSide: 720,
      onFrame: (bytes, info) =>
        frames.push(
          new TextDecoder().decode(bytes) +
            (info?.signature ? `+${[...info.signature].join(",")}` : ""),
        ),
    });
    listeners.get("onCallRecordingFrame")?.({ data: btoa("jpeg-1") });
    // The native side's brightness grid comes along when it sends one.
    listeners.get("onCallRecordingFrame")?.({
      data: btoa("jpeg-2"),
      signature: btoa(String.fromCharCode(1, 2, 255)),
    });
    capture!.stopFrames();
    listeners.get("onCallRecordingFrame")?.({ data: btoa("late") });
    await capture!.stopAudio();
    expect(chunks).toEqual([
      { text: "aac-1", durationMs: 5_013 },
      { text: "end", durationMs: 1_200 },
    ]);
    expect(frames).toEqual(["jpeg-1", "jpeg-2+1,2,255"]);
    expect(listeners.size).toBe(0);
    expect(calls).toEqual([
      "audio:5000",
      "muted:true",
      "frames:video-1:1000:1280x720",
      "frames:stop",
      "audio:stop",
    ]);
  });

  test("a track the native side cannot find records no frames, and nothing throws", () => {
    const capture = createExpoCallCapture();
    capture!.startFrames({
      track: { id: "missing" } as MediaStreamTrack,
      intervalMs: 1_000,
      maxLongSide: 1_280,
      maxShortSide: 720,
      onFrame: () => {
        throw new Error("never");
      },
    });
    expect(listeners.has("onCallRecordingFrame")).toBe(false);
  });

  test("a build with no taps records nothing", () => {
    capabilities = { audio: false, frames: false };
    expect(createExpoCallCapture()).toBeNull();
  });
});
