import type { RecordingDiarizerRun } from "@opengeni/core";
import {
  RecordingNotFoundError,
  getRecording,
  listRecordingChunks,
  recordingSpeakerScanObjectKey,
} from "@opengeni/db";
import { recordingTimingContext } from "@opengeni/observability";
import type { ObjectStorage } from "@opengeni/storage";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  SPEECH_PCM_FORMAT,
  prepareRecordingTrackAudioFile,
  recordingAudioDirectory,
} from "../recording-audio";
import { inBackground } from "../recording-priority";
import type { ControlActivityServices } from "../types";
import { MINUTE_MILLISECONDS } from "./piece-transcription";
import type { RecordingActivityOptions, RecordingProviders } from "./providers";
import {
  SPEAKER_SCAN_IDLE_MILLISECONDS,
  SPEAKER_SCAN_STATE_CHECK_MILLISECONDS,
  diarizerRunLogAttributes,
  speakerScanDue,
  speakerScanMilliseconds,
} from "./speaker-scan";
import type { RecordingWorkInput } from "./work-input";

/**
 * A fetch takes seconds to a minute. Past this, the attempt gives the meeting
 * back to Temporal, whose retry may land on a control worker that has them.
 */
export const SPEAKER_MODELS_WAIT_MILLISECONDS = 10 * MINUTE_MILLISECONDS;

/** The transcript activity's longest retry backoff (workflows/recordings.ts). */
export const SPEAKER_MODELS_RETRY_MAX_INTERVAL_MILLISECONDS = 15 * MINUTE_MILLISECONDS;

/** How long before the budget runs out a wait for the speaker models gives up. */
export const SPEAKER_MODELS_BUDGET_MARGIN_MILLISECONDS = MINUTE_MILLISECONDS;

/**
 * Delete a meeting's speaker scans once its transcript is settled, made or
 * failed: the scans have served their purpose, and kept they would only
 * store voice features beside the audio. A later re-run goes through the
 * audio afresh.
 */
export async function dropSpeakerScans(
  storage: ObjectStorage | null | undefined,
  recording: {
    workspaceId: string;
    recordingId: string;
    purpose: string;
    tracks: ReadonlyArray<{ trackNumber: number; kind: string }>;
  },
): Promise<void> {
  if (!storage || recording.purpose !== "meeting") return;
  await Promise.all(
    recording.tracks
      .filter((track) => track.kind !== "video")
      .map((track) =>
        storage
          .deleteObject(
            recordingSpeakerScanObjectKey({
              workspaceId: recording.workspaceId,
              recordingId: recording.recordingId,
              trackNumber: track.trackNumber,
            }),
          )
          .catch(() => undefined),
      ),
  );
}

/** The speaker scan a meeting gets while it is still being recorded. */
export function createSpeakerScan({
  services,
  options,
  diarizerFor,
  speakerModels,
  heartbeat,
  cancellation,
}: {
  services: () => Promise<ControlActivityServices>;
  options: RecordingActivityOptions;
  diarizerFor: RecordingProviders["diarizerFor"];
  speakerModels: RecordingProviders["speakerModels"];
  heartbeat: RecordingProviders["heartbeat"];
  cancellation: RecordingProviders["cancellation"];
}) {
  /**
   * Tell the speakers apart in a meeting's audio while it is still being
   * recorded, so after it ends only the last minutes are left to go through.
   * Each audio track's scan so far (the model's state and what it found)
   * is kept beside its audio, and the next scan and the final transcript
   * carry on from it. `again` is false once
   * there is nothing more to do: the meeting ended, it never uses our
   * diarizer, or no audio has arrived for a long while. While this worker
   * is still fetching the speaker models it scans nothing but asks again.
   */
  async function scanRecordingSpeakers(input: RecordingWorkInput): Promise<{ again: boolean }> {
    // Nobody waits for a scan: it runs below the transcript being made of
    // a meeting that ended, never beside it at the same priority.
    return await inBackground(() => scanRecordingSpeakersNow(input));
  }

  async function scanRecordingSpeakersNow(input: RecordingWorkInput): Promise<{ again: boolean }> {
    const { db, objectStorage, settings, observability } = await services();
    const diarizer = diarizerFor(settings);
    const fetching = !diarizer && speakerModels.pending();
    if (!objectStorage || (!diarizer?.scan && !fetching)) return { again: false };
    const actor = { workspaceId: input.workspaceId, subjectId: input.ownerSubjectId };
    const recording = await getRecording(db, { ...actor, recordingId: input.recordingId }).catch(
      (error: unknown) => {
        if (error instanceof RecordingNotFoundError) return null;
        throw error;
      },
    );
    if (!recording || recording.purpose !== "meeting" || recording.state !== "capturing") {
      return { again: false };
    }
    // The meeting ending stops a scan in progress: the final transcript goes
    // through what is left itself, so the scan would only compete with it.
    const ended = new AbortController();
    const stillCapturing = async () =>
      await getRecording(db, { ...actor, recordingId: input.recordingId }).then(
        (current) => current.state === "capturing",
        (error: unknown) => !(error instanceof RecordingNotFoundError),
      );
    const watch = setInterval(() => {
      void stillCapturing().then((capturing) => {
        if (!capturing) ended.abort();
      });
    }, options.speakerScanStateCheckMilliseconds ?? SPEAKER_SCAN_STATE_CHECK_MILLISECONDS);
    const stopped = cancellation();
    const signal = stopped ? AbortSignal.any([stopped, ended.signal]) : ended.signal;
    const { tracks, startedAt } = recording;
    // Each track's audio so far is decoded to a file, not into memory.
    const scanAudioFiles = recordingAudioDirectory();
    const scanTracks = async (): Promise<{ again: boolean }> => {
      let lastArrival = 0;
      for (const track of tracks) {
        if (track.kind === "video") continue;
        const chunks = await listRecordingChunks(db, {
          ...actor,
          recordingId: input.recordingId,
          trackNumber: track.trackNumber,
        });
        // The audio from the first chunk up to the first one not uploaded yet.
        const contiguous: typeof chunks = [];
        for (const chunk of chunks) {
          if (chunk.state !== "uploaded" || chunk.chunkNumber !== contiguous.length) break;
          contiguous.push(chunk);
        }
        for (const chunk of chunks) {
          lastArrival = Math.max(lastArrival, (chunk.uploadedAt ?? chunk.createdAt).getTime());
        }
        // Still fetching the models: only note when audio last arrived.
        if (contiguous.length === 0 || !diarizer?.scan) continue;
        const first = contiguous[0]!;
        const last = contiguous[contiguous.length - 1]!;
        const audioMilliseconds =
          last.startMilliseconds + last.durationMilliseconds - first.startMilliseconds;
        const key = recordingSpeakerScanObjectKey({
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          trackNumber: track.trackNumber,
        });
        const previous = (await objectStorage.getObjectBytes(key))?.bytes ?? null;
        const scannedMilliseconds = previous ? speakerScanMilliseconds(previous) : 0;
        if (!speakerScanDue({ audioMilliseconds, scannedMilliseconds })) continue;
        const started = performance.now();
        heartbeat({ phase: "scanning", trackNumber: track.trackNumber });
        const audio = await prepareRecordingTrackAudioFile({
          chunks: contiguous,
          mimeType: track.mimeType,
          // Decoded only: re-encoding an hour of audio for each scan took most
          // of a minute, and the speaker models hear 16 kHz PCM anyway.
          format: SPEECH_PCM_FORMAT,
          ffmpegPath: settings.voiceInputFfmpegPath,
          path: join(
            await scanAudioFiles.path(),
            `track-${track.trackNumber}.${SPEECH_PCM_FORMAT.extension}`,
          ),
          signal,
          onProgress: () => heartbeat({ phase: "scanning", trackNumber: track.trackNumber }),
          readChunk: async (chunk) =>
            (await objectStorage.getObjectBytes(chunk.objectKey))?.bytes ?? null,
        });
        const decodedMilliseconds = performance.now() - started;
        let run: RecordingDiarizerRun | null = null;
        const scan = await diarizer.scan(
          {
            path: audio.path,
            mimeType: audio.mimeType,
            fileName: `track-${track.trackNumber}.${audio.extension}`,
          },
          {
            cache: previous,
            durationMilliseconds: audioMilliseconds,
            signal,
            onRun: (done) => {
              run = done;
            },
          },
        );
        signal.throwIfAborted();
        await objectStorage.putObject({
          key,
          contentType: "application/octet-stream",
          body: scan,
          sha256: createHash("sha256").update(scan).digest("hex"),
        });
        // Ended while it was written: the transcript may already have used
        // and deleted the scan, and a scan kept now would only store voice
        // features beside the audio. At worst the transcript goes through
        // these minutes again itself.
        if (!(await stillCapturing())) {
          await objectStorage.deleteObject(key).catch(() => undefined);
          return { again: false };
        }
        const ran = run as RecordingDiarizerRun | null;
        observability.info("scanned a meeting's speakers while it records", {
          ...recordingTimingContext(input.recordingId, "meeting"),
          workspaceId: input.workspaceId,
          recordingId: input.recordingId,
          trackNumber: track.trackNumber,
          audioMilliseconds,
          previouslyScannedMilliseconds: scannedMilliseconds,
          scannedMilliseconds: speakerScanMilliseconds(scan),
          elapsedMilliseconds: Math.round(performance.now() - started),
          decodeMilliseconds: Math.round(decodedMilliseconds),
          ...(ran ? diarizerRunLogAttributes(ran) : {}),
        });
      }
      // A recorder that stopped sending without ending the meeting.
      const lastHeard = Math.max(lastArrival, new Date(startedAt).getTime());
      return { again: Date.now() - lastHeard < SPEAKER_SCAN_IDLE_MILLISECONDS };
    };
    try {
      return await scanTracks();
    } catch (error) {
      if (ended.signal.aborted && !stopped?.aborted) return { again: false };
      throw error;
    } finally {
      clearInterval(watch);
      await scanAudioFiles.remove();
    }
  }
  return { scanRecordingSpeakers };
}
