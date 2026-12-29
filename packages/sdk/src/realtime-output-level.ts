// How loud the voice is while the person does not hear it. A muted track
// carries only silence, so the track stays on, the element is muted, and the
// level is read beside it.

export type RealtimeOutputLevelMeter = {
  /** Root mean square (0..1) of the newest sound, or null while it can't be read. */
  read(): number | null;
  close(): void;
};

type AudioContextConstructor = new () => AudioContext;

function audioContextConstructor(): AudioContextConstructor | undefined {
  return (globalThis as { AudioContext?: AudioContextConstructor }).AudioContext;
}

export function realtimeOutputLevelSupported(): boolean {
  return audioContextConstructor() !== undefined;
}

/** About 85 ms of sound at 48 kHz: nearly all that passes between two reads. */
const WINDOW_SAMPLES = 4096;

export function createRealtimeOutputLevelMeter(stream: MediaStream): RealtimeOutputLevelMeter {
  let context: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  try {
    context = new (audioContextConstructor()!)();
    analyser = context.createAnalyser();
    analyser.fftSize = WINDOW_SAMPLES;
    context.createMediaStreamSource(stream).connect(analyser);
  } catch {
    analyser = null;
  }
  const samples = new Float32Array(WINDOW_SAMPLES);
  return {
    read() {
      if (!context || !analyser) return null;
      if (context.state !== "running") {
        // Stopped by the browser, for example until the person has acted.
        void context.resume().catch(() => undefined);
        return null;
      }
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      return Math.sqrt(sum / samples.length);
    },
    close() {
      analyser = null;
      void context?.close().catch(() => undefined);
      context = null;
    },
  };
}
