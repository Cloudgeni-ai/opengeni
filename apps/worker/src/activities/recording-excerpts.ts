import {
  CALL_RECORDING_FRAME_MIME_TYPE,
  RECORDING_FRAME_KEEPALIVE_MILLISECONDS,
  RECORDING_FRAME_MATCH_MILLISECONDS,
  recordingAudioContainer,
} from "@opengeni/contracts";
import type { RecordingMediaIndex } from "@opengeni/db";
import type { ObjectStorage } from "@opengeni/storage";
import {
  RECORDING_TIMELINE_FILTER,
  RecordingAudioError,
  readChunksInOrder,
  runFfmpeg,
  startsAdtsFrame,
  startsContainer,
} from "./recording-audio";

/**
 * Cutting excerpts out of a recording for the chat's agent. A recording is
 * a set of uploaded chunks, each placed on the recording's clock (for a call,
 * milliseconds since the call started). An excerpt is cut once, on that
 * clock: what was never uploaded becomes silence (audio) or is reported as
 * missing (frames), and the result says so.
 */

export type RecordingMediaTrack = RecordingMediaIndex["tracks"][number];
export type RecordingMediaChunk = RecordingMediaTrack["chunks"][number];

/** Excerpt audio is decoded to this, then encoded once as MP3. */
const EXCERPT_SAMPLE_RATE = 16_000;
const EXCERPT_BYTES_PER_MILLISECOND = (EXCERPT_SAMPLE_RATE * 2) / 1_000;
/** About 4 KB a second: two minutes stay well under one tool result's bound. */
const EXCERPT_MP3_BITRATE = "32k";
/** Consecutive chunks this close in time continue one another. */
const CHUNK_CONTINUITY_TOLERANCE_MILLISECONDS = 250;
/** ADTS chunks read on each side of the asked stretch, so the decoder settles before it. */
const ADTS_MARGIN_CHUNKS = 1;
/**
 * The most audio one excerpt decodes. A container stream (WebM, Ogg, MP4)
 * is decoded from the start of the run that holds the stretch; a call's web
 * recorder starts a new run every two minutes, so this is never reached
 * there, but a long recording made as one run would otherwise make a short
 * excerpt cost as much as the whole recording.
 */
export const RECORDING_AUDIO_MAX_DECODE_MILLISECONDS = 10 * 60_000;

export type RecordingClockGap = { startMilliseconds: number; endMilliseconds: number };

/** Where a track's uploaded chunks end on the recording clock. */
export function recordingTrackEndMilliseconds(track: RecordingMediaTrack): number {
  let end = 0;
  for (const chunk of track.chunks) {
    end = Math.max(end, chunk.startMilliseconds + chunk.durationMilliseconds);
  }
  return end;
}

/**
 * Stretches of [start, end) no uploaded chunk covers: chunks that never
 * arrived, or before the first and after the last.
 */
export function recordingClockGaps(
  chunks: readonly Pick<RecordingMediaChunk, "startMilliseconds" | "durationMilliseconds">[],
  startMilliseconds: number,
  endMilliseconds: number,
): RecordingClockGap[] {
  const spans = chunks
    .map((chunk) => ({
      start: chunk.startMilliseconds,
      end: chunk.startMilliseconds + chunk.durationMilliseconds,
    }))
    .filter((span) => span.end > startMilliseconds && span.start < endMilliseconds)
    .sort((a, b) => a.start - b.start);
  const gaps: RecordingClockGap[] = [];
  let cursor = startMilliseconds;
  for (const span of spans) {
    if (span.start - cursor > CHUNK_CONTINUITY_TOLERANCE_MILLISECONDS) {
      gaps.push({
        startMilliseconds: cursor,
        endMilliseconds: Math.min(span.start, endMilliseconds),
      });
    }
    cursor = Math.max(cursor, span.end);
    if (cursor >= endMilliseconds) break;
  }
  if (endMilliseconds - cursor > CHUNK_CONTINUITY_TOLERANCE_MILLISECONDS) {
    gaps.push({ startMilliseconds: cursor, endMilliseconds });
  }
  return gaps;
}

type DecodedPiece = { startMilliseconds: number; pcm: Uint8Array };

/**
 * Runs of a container track (WebM, Ogg, MP4): each begins at a chunk that
 * starts a new container and continues through the chunks after it, which
 * may split the stream at any byte. Only the first chunk of a run carries
 * the header, and a later chunk can begin inside a cluster, so a run is
 * decoded from its first chunk.
 */
function containerRuns(
  chunks: ReadonlyArray<{ chunk: RecordingMediaChunk; bytes: Uint8Array }>,
): Array<Array<{ chunk: RecordingMediaChunk; bytes: Uint8Array }>> {
  const runs: Array<Array<{ chunk: RecordingMediaChunk; bytes: Uint8Array }>> = [];
  for (const entry of chunks) {
    if (startsContainer(entry.bytes) || runs.length === 0) runs.push([entry]);
    else runs.at(-1)!.push(entry);
  }
  // A run whose header chunk is missing cannot be decoded.
  return runs.filter((run) => startsContainer(run[0]!.bytes));
}

/**
 * Where decoding [start, ...) of a container track begins: the chunk that
 * begins the run holding the stretch's start (one marked `startsRun`, or the
 * first chunk), as an index into `chunks` sorted by chunk number. Null when
 * no chunk reaches the stretch.
 */
function containerDecodeStart(
  chunks: readonly RecordingMediaChunk[],
  startMilliseconds: number,
): number | null {
  const needed = chunks.findIndex(
    (chunk) => chunk.startMilliseconds + chunk.durationMilliseconds > startMilliseconds,
  );
  if (needed === -1) return null;
  let from = needed;
  while (from > 0 && !chunks[from]!.startsRun) from -= 1;
  return from;
}

/**
 * How much audio cutting [start, end) decodes: from the run's start for a
 * container track, only the stretch (and a chunk of margin) for ADTS. The
 * tool refuses past RECORDING_AUDIO_MAX_DECODE_MILLISECONDS.
 */
export function recordingAudioDecodeMilliseconds(
  track: RecordingMediaTrack,
  startMilliseconds: number,
  endMilliseconds: number,
): { decodeMilliseconds: number; fromMilliseconds: number } {
  if (recordingAudioContainer(track.mimeType) === "aac") {
    return {
      decodeMilliseconds: endMilliseconds - startMilliseconds,
      fromMilliseconds: startMilliseconds,
    };
  }
  const chunks = [...track.chunks].sort((a, b) => a.chunkNumber - b.chunkNumber);
  const from = containerDecodeStart(chunks, startMilliseconds);
  const fromMilliseconds =
    from === null
      ? startMilliseconds
      : Math.min(startMilliseconds, chunks[from]!.startMilliseconds);
  return { decodeMilliseconds: endMilliseconds - fromMilliseconds, fromMilliseconds };
}

/** Runs of an ADTS track: chunks that follow one another without a hole. */
function adtsRuns(chunks: readonly RecordingMediaChunk[]): RecordingMediaChunk[][] {
  const runs: RecordingMediaChunk[][] = [];
  for (const chunk of chunks) {
    const previous = runs.at(-1)?.at(-1);
    if (
      previous &&
      chunk.chunkNumber === previous.chunkNumber + 1 &&
      Math.abs(
        chunk.startMilliseconds - (previous.startMilliseconds + previous.durationMilliseconds),
      ) <= CHUNK_CONTINUITY_TOLERANCE_MILLISECONDS
    ) {
      runs.at(-1)!.push(chunk);
    } else {
      runs.push([chunk]);
    }
  }
  return runs;
}

async function collect(
  stream: ReadableStream<Uint8Array>,
  limitBytes: number,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const part of stream) {
    total += part.byteLength;
    if (total > limitBytes)
      throw new RecordingAudioError("excerpt output too large", "invalid_audio");
    parts.push(part);
  }
  return new Uint8Array(Buffer.concat(parts));
}

/**
 * Decode bytes whose time zero is `zeroMilliseconds` on the recording clock,
 * keeping [start, end) as 16 kHz mono PCM, and say where it begins.
 */
async function decodePiece(input: {
  ffmpegPath: string;
  bytes: readonly Uint8Array[];
  zeroMilliseconds: number;
  startMilliseconds: number;
  endMilliseconds: number;
  signal?: AbortSignal | undefined;
}): Promise<DecodedPiece | null> {
  const from = Math.max(input.startMilliseconds, input.zeroMilliseconds);
  if (from >= input.endMilliseconds) return null;
  const trimStart = (from - input.zeroMilliseconds) / 1_000;
  const trimDuration = (input.endMilliseconds - from) / 1_000;
  let pcm: Uint8Array = new Uint8Array();
  try {
    await runFfmpeg(
      input.ffmpegPath,
      [
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-i",
        "pipe:0",
        "-vn",
        "-af",
        // On the container's own timeline from zero (holes become silence),
        // then only the asked stretch.
        `${RECORDING_TIMELINE_FILTER},atrim=start=${trimStart.toFixed(3)}:duration=${trimDuration.toFixed(3)},asetpts=PTS-STARTPTS`,
        "-ac",
        "1",
        "-ar",
        String(EXCERPT_SAMPLE_RATE),
        "-f",
        "s16le",
        "pipe:1",
      ],
      input.signal,
      undefined,
      {
        stdin: async (sink) => {
          for (const part of input.bytes) {
            sink.write(part);
            await sink.flush();
          }
        },
        stdout: async (stdout) => {
          pcm = await collect(
            stdout,
            Math.ceil(trimDuration * 1_000 * EXCERPT_BYTES_PER_MILLISECOND) + 64 * 1024,
          );
        },
      },
    );
  } catch (error) {
    // A run the decoder cannot read leaves its stretch silent, and the
    // excerpt reports it as missing.
    if (error instanceof RecordingAudioError && error.code === "ffmpeg_failed") return null;
    throw error;
  }
  return pcm.byteLength > 0 ? { startMilliseconds: from, pcm } : null;
}

export type RecordingAudioExcerpt = {
  bytes: Uint8Array;
  mediaType: "audio/mpeg";
  /** Stretches of the excerpt where nothing was recorded or could be decoded; they are silent. */
  gaps: RecordingClockGap[];
};

/**
 * Cut [start, end) of an audio track as MP3 on the recording clock. Each run
 * of chunks is decoded on its own and placed at its first chunk's declared
 * start, so a chunk boundary never shifts or drops audio, and anything not
 * uploaded is silence.
 */
export async function cutRecordingAudioExcerpt(input: {
  ffmpegPath: string;
  storage: Pick<ObjectStorage, "getObjectBytes">;
  track: RecordingMediaTrack;
  startMilliseconds: number;
  endMilliseconds: number;
  signal?: AbortSignal | undefined;
}): Promise<RecordingAudioExcerpt> {
  const { startMilliseconds: start, endMilliseconds: end } = input;
  const container = recordingAudioContainer(input.track.mimeType);
  if (!container) throw new RecordingAudioError("unsupported audio track", "invalid_audio");
  const chunks = [...input.track.chunks].sort((a, b) => a.chunkNumber - b.chunkNumber);
  const read = async (chunk: RecordingMediaChunk) =>
    (await input.storage.getObjectBytes(chunk.objectKey))?.bytes ?? null;
  const pieces: DecodedPiece[] = [];
  const unreadable: RecordingMediaChunk[] = [];
  if (container === "aac") {
    for (const run of adtsRuns(chunks)) {
      const first = run.findIndex(
        (chunk) => chunk.startMilliseconds + chunk.durationMilliseconds > start,
      );
      if (first === -1 || run[first]!.startMilliseconds >= end) continue;
      let last = run.findIndex((chunk) => chunk.startMilliseconds >= end);
      if (last === -1) last = run.length;
      const from = Math.max(0, first - ADTS_MARGIN_CHUNKS);
      const selected = run.slice(from, Math.min(run.length, last + ADTS_MARGIN_CHUNKS));
      const bytes: Uint8Array[] = [];
      for await (const entry of readChunksInOrder(selected, read)) {
        if (!entry.bytes || !startsAdtsFrame(entry.bytes)) {
          unreadable.push(entry.chunk);
          break;
        }
        bytes.push(entry.bytes);
      }
      if (bytes.length === 0) continue;
      const piece = await decodePiece({
        ffmpegPath: input.ffmpegPath,
        bytes,
        zeroMilliseconds: selected[0]!.startMilliseconds,
        startMilliseconds: start,
        endMilliseconds: Math.min(
          end,
          selected[bytes.length - 1]!.startMilliseconds +
            selected[bytes.length - 1]!.durationMilliseconds,
        ),
        signal: input.signal,
      });
      if (piece) pieces.push(piece);
    }
  } else {
    // Read from the start of the run that holds the stretch up to the last
    // chunk it needs, so the cost follows the excerpt, not the recording.
    const decoded = recordingAudioDecodeMilliseconds(input.track, start, end);
    if (decoded.decodeMilliseconds > RECORDING_AUDIO_MAX_DECODE_MILLISECONDS) {
      throw new RecordingAudioError("excerpt needs too much audio decoded", "invalid_audio");
    }
    const from = containerDecodeStart(chunks, start) ?? chunks.length;
    let last = chunks.findIndex((chunk) => chunk.startMilliseconds >= end);
    if (last === -1) last = chunks.length;
    const read_: Array<{ chunk: RecordingMediaChunk; bytes: Uint8Array }> = [];
    for await (const entry of readChunksInOrder(chunks.slice(from, Math.max(from, last)), read)) {
      if (entry.bytes) read_.push({ chunk: entry.chunk, bytes: entry.bytes });
      else unreadable.push(entry.chunk);
    }
    for (const run of containerRuns(read_)) {
      const runEnd = Math.max(
        ...run.map(({ chunk }) => chunk.startMilliseconds + chunk.durationMilliseconds),
      );
      if (runEnd <= start) continue;
      const piece = await decodePiece({
        ffmpegPath: input.ffmpegPath,
        bytes: run.map(({ bytes }) => bytes),
        zeroMilliseconds: run[0]!.chunk.startMilliseconds,
        startMilliseconds: start,
        endMilliseconds: Math.min(end, runEnd),
        signal: input.signal,
      });
      if (piece) pieces.push(piece);
    }
  }

  // Lay the pieces on the excerpt's clock; anything uncovered stays silent.
  const totalBytes = Math.round((end - start) * EXCERPT_BYTES_PER_MILLISECOND) & ~1;
  const pcm = new Uint8Array(totalBytes);
  const covered: Array<{ startMilliseconds: number; durationMilliseconds: number }> = [];
  for (const piece of pieces) {
    const offset =
      Math.round((piece.startMilliseconds - start) * EXCERPT_BYTES_PER_MILLISECOND) & ~1;
    const length = Math.min(piece.pcm.byteLength, totalBytes - offset) & ~1;
    if (length <= 0) continue;
    pcm.set(piece.pcm.subarray(0, length), offset);
    covered.push({
      startMilliseconds: piece.startMilliseconds,
      durationMilliseconds: length / EXCERPT_BYTES_PER_MILLISECOND,
    });
  }
  // Missing where no readable chunk was uploaded, or where nothing decoded.
  const gaps = unionGaps([
    ...recordingClockGaps(
      chunks.filter((chunk) => !unreadable.includes(chunk)),
      start,
      end,
    ),
    ...recordingClockGaps(covered, start, end),
  ]);
  const bytes = await encodeMp3(input.ffmpegPath, pcm, input.signal);
  return { bytes, mediaType: "audio/mpeg", gaps };
}

function unionGaps(gaps: readonly RecordingClockGap[]): RecordingClockGap[] {
  const sorted = [...gaps].sort((a, b) => a.startMilliseconds - b.startMilliseconds);
  const merged: RecordingClockGap[] = [];
  for (const gap of sorted) {
    const last = merged.at(-1);
    if (last && gap.startMilliseconds <= last.endMilliseconds) {
      last.endMilliseconds = Math.max(last.endMilliseconds, gap.endMilliseconds);
    } else {
      merged.push({ ...gap });
    }
  }
  return merged;
}

async function encodeMp3(
  ffmpegPath: string,
  pcm: Uint8Array,
  signal?: AbortSignal | undefined,
): Promise<Uint8Array> {
  let mp3: Uint8Array = new Uint8Array();
  await runFfmpeg(
    ffmpegPath,
    [
      "-hide_banner",
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "s16le",
      "-ar",
      String(EXCERPT_SAMPLE_RATE),
      "-ac",
      "1",
      "-i",
      "pipe:0",
      "-map_metadata",
      "-1",
      "-c:a",
      "libmp3lame",
      "-b:a",
      EXCERPT_MP3_BITRATE,
      "-f",
      "mp3",
      "pipe:1",
    ],
    signal,
    undefined,
    {
      stdin: async (sink) => {
        sink.write(pcm);
        await sink.flush();
      },
      stdout: async (stdout) => {
        mp3 = await collect(stdout, 4 * 1024 * 1024);
      },
    },
  );
  return mp3;
}

export type RecordingFramePick = {
  /** The asked moment on the recording clock. */
  askedMilliseconds: number;
  /** The frame showing that moment, or null when none was recorded there. */
  chunk: RecordingMediaChunk | null;
  /**
   * True when the frame is an earlier one that still stood at that moment:
   * capture skipped the frames after it because the picture did not change.
   */
  unchanged: boolean;
  /**
   * True when the frame is the newest one kept by that moment, at the edge
   * of what was recorded: no later frame exists yet to show whether the
   * picture stayed.
   */
  latest: boolean;
};

/**
 * The recorded frame showing each asked moment. Frames are JPEG chunks, each
 * placed at the moment it was captured. Capture skips a frame that looks the
 * same as the last one it uploaded and uploads one at least every
 * RECORDING_FRAME_KEEPALIVE_MILLISECONDS, so a frame stands until the next
 * one when they are at most that (plus the match window) apart, no chunk
 * between them was lost (chunk numbers are consecutive) and the next one
 * does not begin a new run (a new share, or the first frame after the
 * recorder had to drop some). After the last frame, up to the recording's
 * edge (`liveEdgeMilliseconds`: how far its audio reaches, so a call still
 * going), the last frame is given as the latest one for that long too: the
 * next may not be taken yet, so it is not claimed unchanged. Otherwise the nearest frame within RECORDING_FRAME_MATCH_MILLISECONDS
 * shows it, and nothing does when none is that close: sharing had stopped,
 * or frames were lost on the way.
 */
export function pickRecordingFrames(
  track: RecordingMediaTrack,
  moments: readonly number[],
  options: { liveEdgeMilliseconds?: number | null | undefined } = {},
): RecordingFramePick[] {
  const frames = [...track.chunks].sort((a, b) => a.startMilliseconds - b.startMilliseconds);
  const standsUntil = RECORDING_FRAME_KEEPALIVE_MILLISECONDS + RECORDING_FRAME_MATCH_MILLISECONDS;
  const liveEdge = options.liveEdgeMilliseconds ?? null;
  return moments.map((moment) => {
    let best: RecordingMediaChunk | null = null;
    for (const frame of frames) {
      const distance = Math.abs(frame.startMilliseconds - moment);
      if (distance > RECORDING_FRAME_MATCH_MILLISECONDS) continue;
      if (!best || distance < Math.abs(best.startMilliseconds - moment)) best = frame;
    }
    // An exact enough frame wins; a standing one covers a skipped stretch.
    if (best && Math.abs(best.startMilliseconds - moment) <= RECORDING_FRAME_MATCH_MILLISECONDS / 2)
      return { askedMilliseconds: moment, chunk: best, unchanged: false, latest: false };
    const after = frames.findIndex((frame) => frame.startMilliseconds > moment);
    const previous = after === -1 ? frames.at(-1) : after > 0 ? frames[after - 1] : undefined;
    const next = after === -1 ? undefined : frames[after];
    if (
      previous &&
      next &&
      next.chunkNumber === previous.chunkNumber + 1 &&
      !next.startsRun &&
      next.startMilliseconds - previous.startMilliseconds <= standsUntil
    ) {
      return { askedMilliseconds: moment, chunk: previous, unchanged: true, latest: false };
    }
    if (
      previous &&
      !next &&
      liveEdge !== null &&
      moment <= liveEdge &&
      moment - previous.startMilliseconds <= standsUntil
    ) {
      return { askedMilliseconds: moment, chunk: previous, unchanged: false, latest: true };
    }
    return { askedMilliseconds: moment, chunk: best, unchanged: false, latest: false };
  });
}

/** Whether a video track holds JPEG frames the tools can return directly. */
export function isFrameTrack(track: RecordingMediaTrack): boolean {
  return (
    track.kind === "video" &&
    track.mimeType.split(";")[0]!.trim().toLowerCase() === CALL_RECORDING_FRAME_MIME_TYPE
  );
}

/**
 * One frame as a JPEG within `maxBytes`: the stored frame when it fits,
 * otherwise re-encoded smaller with ffmpeg.
 */
export async function frameWithinBytes(input: {
  ffmpegPath: string;
  bytes: Uint8Array;
  maxBytes: number;
  signal?: AbortSignal | undefined;
}): Promise<Uint8Array | null> {
  if (input.bytes.byteLength <= input.maxBytes) return input.bytes;
  for (const [box, quality] of [
    [1280, 6],
    [960, 9],
    [640, 12],
  ] as const) {
    let jpeg: Uint8Array = new Uint8Array();
    try {
      await runFfmpeg(
        input.ffmpegPath,
        [
          "-hide_banner",
          "-nostdin",
          "-loglevel",
          "error",
          "-f",
          "image2pipe",
          "-c:v",
          "mjpeg",
          "-i",
          "pipe:0",
          "-vf",
          `scale=w='min(${box},iw)':h='min(${box},ih)':force_original_aspect_ratio=decrease`,
          "-frames:v",
          "1",
          "-q:v",
          String(quality),
          "-f",
          "mjpeg",
          "pipe:1",
        ],
        input.signal,
        undefined,
        {
          stdin: async (sink) => {
            sink.write(input.bytes);
            await sink.flush();
          },
          stdout: async (stdout) => {
            jpeg = await collect(stdout, 8 * 1024 * 1024);
          },
        },
      );
    } catch (error) {
      if (error instanceof RecordingAudioError && error.code === "ffmpeg_failed") return null;
      throw error;
    }
    if (jpeg.byteLength > 0 && jpeg.byteLength <= input.maxBytes) return jpeg;
  }
  return null;
}
