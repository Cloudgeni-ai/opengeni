// When a microphone counts as silent. Kept apart from the recorder, with no
// imports, so screens can use the rule without loading the recorder itself.

/**
 * A microphone level at or below this is digital silence. Recorders report
 * levels as RMS x 4, on the web and on phones. A working microphone's own
 * noise stays well above it (about -112 dBFS) even in a quiet room between
 * sentences; a muted, blocked or broken one, or one the system has switched
 * off, delivers exact zeros.
 */
export const SILENT_MICROPHONE_LEVEL = 0.00001;

/**
 * How long a microphone may deliver only digital silence before the recorder
 * acts on it. A working microphone is never that silent even for a moment,
 * and someone who sees nothing happen gives up within seconds.
 */
export const SILENT_MICROPHONE_AFTER_MS = 2_500;

/**
 * How many times one recording opens a microphone again that has sent only
 * digital silence, before its track is marked `silent`.
 */
export const SILENT_MICROPHONE_REOPENS = 1;

/** Where a microphone stands since it started recording. */
export type MicrophoneSilence = "listening" | "silent" | "heard";

/**
 * Follows one microphone's levels from `startedAt`, when it started (or
 * resumed) recording: `silent` once it has delivered nothing but digital
 * silence for {@link SILENT_MICROPHONE_AFTER_MS}, `heard` from the first level
 * above {@link SILENT_MICROPHONE_LEVEL} on (it is working, so it is never
 * called silent again), and `listening` until then. A level not known yet
 * counts as silence.
 */
export function microphoneSilenceWatch(
  startedAt: number,
): (level: number | null | undefined, now: number) => MicrophoneSilence {
  let heard = false;
  return (level, now) => {
    if ((level ?? 0) > SILENT_MICROPHONE_LEVEL) heard = true;
    if (heard) return "heard";
    return now - startedAt >= SILENT_MICROPHONE_AFTER_MS ? "silent" : "listening";
  };
}
