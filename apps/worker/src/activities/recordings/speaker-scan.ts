import type { RecordingDiarizerRun } from "@opengeni/core";

/** A meeting that sent no audio for this long is not scanned until it does. */
export const SPEAKER_SCAN_IDLE_MILLISECONDS = 15 * 60_000;

/** How often a speaker scan checks that its meeting is still recording. */
export const SPEAKER_SCAN_STATE_CHECK_MILLISECONDS = 5_000;

/** A diarizer run's figures as log attributes (all non-negative numbers). */
export function diarizerRunLogAttributes(run: RecordingDiarizerRun) {
  return {
    speakerReusedMilliseconds: run.reusedMilliseconds,
    speakerModelChunks: run.modelChunks,
    speakerWaitedMilliseconds: run.waitedMilliseconds,
    speakerRanMilliseconds: run.ranMilliseconds,
  };
}

/** How far into the track a speaker scan reaches (its header, at 16 kHz). */
export function speakerScanMilliseconds(scan: Uint8Array): number {
  if (scan.byteLength < 24) return 0;
  const view = new DataView(scan.buffer, scan.byteOffset, scan.byteLength);
  return Math.floor(Number(view.getBigUint64(16, true)) / 16);
}

/**
 * Whether enough new audio arrived to scan again: a minute, or a tenth of
 * what was scanned (at most five minutes) once a meeting runs long. The model
 * only goes through the new audio, but every scan still decodes the track
 * from its start. After the meeting ends, at most that much is left for the
 * final transcript to go through.
 */
export function speakerScanDue(input: {
  audioMilliseconds: number;
  scannedMilliseconds: number;
}): boolean {
  const step = Math.max(60_000, Math.min(input.scannedMilliseconds / 10, 5 * 60_000));
  return input.audioMilliseconds - input.scannedMilliseconds >= step;
}
