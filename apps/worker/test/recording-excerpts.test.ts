import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cutRecordingAudioExcerpt,
  frameWithinBytes,
  pickRecordingFrames,
  RECORDING_AUDIO_MAX_DECODE_MILLISECONDS,
  recordingAudioDecodeMilliseconds,
  recordingClockGaps,
  type RecordingMediaTrack,
} from "../src/activities/recording-excerpts";
import {
  adtsAac,
  adtsFrames,
  ffmpegPath,
  hasFfmpeg,
  loudnessAt,
  opusWebm,
} from "./recording-audio-fixtures";

function storageOf(objects: Map<string, Uint8Array>) {
  return {
    getObjectBytes: async (key: string) => {
      const bytes = objects.get(key);
      return bytes ? { bytes } : null;
    },
  };
}

/** Decode an MP3 excerpt to 16 kHz mono samples. */
function decodeMp3(bytes: Uint8Array): Int16Array {
  const result = spawnSync(
    ffmpegPath,
    [
      "-nostdin",
      "-loglevel",
      "error",
      "-i",
      "pipe:0",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-f",
      "s16le",
      "pipe:1",
    ],
    { input: bytes, maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.status !== 0) throw new Error(String(result.stderr));
  const out = result.stdout as Buffer;
  return new Int16Array(out.buffer, out.byteOffset, Math.floor(out.byteLength / 2));
}

/** Loudness of every 100 ms window, from 50 ms in to 50 ms before the end. */
function windowLoudness(samples: Int16Array): number[] {
  const seconds = samples.length / 16_000;
  const out: number[] = [];
  for (let at = 0.3; at <= seconds - 0.3; at += 0.1) out.push(loudnessAt(samples, at));
  return out;
}

/** Split bytes at the given offsets into chunks placed at the given call-clock starts. */
function splitTrack(
  bytes: Uint8Array,
  cuts: number[],
  starts: number[],
  totalMilliseconds: number,
  mimeType: string,
): { track: RecordingMediaTrack; objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  const bounds = [0, ...cuts, bytes.byteLength];
  const chunks = bounds.slice(0, -1).map((from, index) => {
    const piece = bytes.slice(from, bounds[index + 1]);
    const objectKey = `chunk-${index}`;
    objects.set(objectKey, piece);
    const startMilliseconds = starts[index]!;
    const next = starts[index + 1] ?? totalMilliseconds;
    return {
      chunkNumber: index,
      startMilliseconds,
      durationMilliseconds: next - startMilliseconds,
      byteLength: piece.byteLength,
      sha256: "0".repeat(64),
      objectKey,
    };
  });
  return {
    track: { trackNumber: 0, kind: "audio", source: "microphone", mimeType, chunks },
    objects,
  };
}

describe.skipIf(!hasFfmpeg)("recording audio excerpts on the call clock", () => {
  test("a WebM/Opus stream split at arbitrary bytes cuts with no gap across chunk boundaries", async () => {
    const webm = opusWebm(12);
    // Arbitrary byte cuts (inside clusters), placed at their share of the timeline.
    const cuts = [1_377, 9_901, 17_003, 26_455, 33_333].filter((cut) => cut < webm.byteLength - 10);
    const starts = [0, ...cuts.map((cut) => Math.round((cut / webm.byteLength) * 12_000))];
    const { track, objects } = splitTrack(webm, cuts, starts, 12_000, "audio/webm;codecs=opus");
    const excerpt = await cutRecordingAudioExcerpt({
      ffmpegPath,
      storage: storageOf(objects),
      track,
      startMilliseconds: 2_500,
      endMilliseconds: 9_500,
    });
    expect(excerpt.mediaType).toBe("audio/mpeg");
    expect(excerpt.gaps).toEqual([]);
    const samples = decodeMp3(excerpt.bytes);
    expect(Math.abs(samples.length / 16_000 - 7)).toBeLessThan(0.15);
    for (const loudness of windowLoudness(samples)) expect(loudness).toBeGreaterThan(0.05);
  });

  test("a web recorder's overlapping runs cut with no gap at the switch, and only the run that holds the stretch is read", async () => {
    // The recorder starts a new MediaRecorder at 5 s and stops the old one at 6 s.
    const first = opusWebm(6);
    const second = opusWebm(7, 660);
    const cut = Math.floor(second.byteLength / 2);
    const objects = new Map<string, Uint8Array>([
      ["a", first],
      ["b0", second.slice(0, cut)],
      ["b1", second.slice(cut)],
    ]);
    const reads: string[] = [];
    const storage = {
      getObjectBytes: async (key: string) => {
        reads.push(key);
        const bytes = objects.get(key);
        return bytes ? { bytes } : null;
      },
    };
    const chunk = (
      chunkNumber: number,
      objectKey: string,
      startMilliseconds: number,
      durationMilliseconds: number,
      startsRun: boolean,
    ) => ({
      chunkNumber,
      startMilliseconds,
      durationMilliseconds,
      startsRun,
      byteLength: objects.get(objectKey)!.byteLength,
      sha256: "0".repeat(64),
      objectKey,
    });
    const track: RecordingMediaTrack = {
      trackNumber: 0,
      kind: "audio",
      source: "microphone",
      mimeType: "audio/webm;codecs=opus",
      chunks: [
        chunk(0, "a", 0, 6_000, true),
        chunk(1, "b0", 5_000, 3_500, true),
        chunk(2, "b1", 8_500, 3_500, false),
      ],
    };
    const across = await cutRecordingAudioExcerpt({
      ffmpegPath,
      storage,
      track,
      startMilliseconds: 3_000,
      endMilliseconds: 10_000,
    });
    expect(across.gaps).toEqual([]);
    const samples = decodeMp3(across.bytes);
    expect(Math.abs(samples.length / 16_000 - 7)).toBeLessThan(0.15);
    for (const loudness of windowLoudness(samples)) expect(loudness).toBeGreaterThan(0.05);
    // A stretch inside the second run never reads the first.
    reads.length = 0;
    const later = await cutRecordingAudioExcerpt({
      ffmpegPath,
      storage,
      track,
      startMilliseconds: 9_000,
      endMilliseconds: 11_000,
    });
    expect(later.gaps).toEqual([]);
    expect(reads.sort()).toEqual(["b0", "b1"]);
    expect(recordingAudioDecodeMilliseconds(track, 9_000, 11_000)).toEqual({
      decodeMilliseconds: 6_000,
      fromMilliseconds: 5_000,
    });
  });

  test("one long run is decoded from its start, so far into it the cut is refused", async () => {
    const minute = 60_000;
    const chunks = Array.from({ length: 30 }, (_, index) => ({
      chunkNumber: index,
      startMilliseconds: index * minute,
      durationMilliseconds: minute,
      byteLength: 10,
      sha256: "0".repeat(64),
      objectKey: `long-${index}`,
      startsRun: index === 0,
    }));
    const track: RecordingMediaTrack = {
      trackNumber: 0,
      kind: "audio",
      source: "microphone",
      mimeType: "audio/webm",
      chunks,
    };
    const decoded = recordingAudioDecodeMilliseconds(track, 20 * minute, 21 * minute);
    expect(decoded).toEqual({ decodeMilliseconds: 21 * minute, fromMilliseconds: 0 });
    expect(decoded.decodeMilliseconds).toBeGreaterThan(RECORDING_AUDIO_MAX_DECODE_MILLISECONDS);
    const reads: string[] = [];
    await expect(
      cutRecordingAudioExcerpt({
        ffmpegPath,
        storage: {
          getObjectBytes: async (key: string) => {
            reads.push(key);
            return null;
          },
        },
        track,
        startMilliseconds: 20 * minute,
        endMilliseconds: 21 * minute,
      }),
    ).rejects.toThrow("too much audio decoded");
    expect(reads).toEqual([]);
  });

  test("a run that starts later lands at its own start, with silence and a gap before it", async () => {
    const first = opusWebm(4);
    const second = opusWebm(4, 660);
    const objects = new Map<string, Uint8Array>([
      ["a", first],
      ["b", second],
    ]);
    const track: RecordingMediaTrack = {
      trackNumber: 0,
      kind: "audio",
      source: "microphone",
      mimeType: "audio/webm",
      chunks: [
        {
          chunkNumber: 0,
          startMilliseconds: 0,
          durationMilliseconds: 4_000,
          byteLength: first.byteLength,
          sha256: "0".repeat(64),
          objectKey: "a",
        },
        // The recorder restarted 2 s after the first run ended.
        {
          chunkNumber: 1,
          startMilliseconds: 6_000,
          durationMilliseconds: 4_000,
          byteLength: second.byteLength,
          sha256: "0".repeat(64),
          objectKey: "b",
        },
      ],
    };
    const excerpt = await cutRecordingAudioExcerpt({
      ffmpegPath,
      storage: storageOf(objects),
      track,
      startMilliseconds: 3_000,
      endMilliseconds: 8_000,
    });
    expect(excerpt.gaps).toEqual([{ startMilliseconds: 4_000, endMilliseconds: 6_000 }]);
    const samples = decodeMp3(excerpt.bytes);
    expect(Math.abs(samples.length / 16_000 - 5)).toBeLessThan(0.15);
    expect(loudnessAt(samples, 0.5)).toBeGreaterThan(0.05); // 3.5 s: the first run
    expect(loudnessAt(samples, 2)).toBeLessThan(0.01); // 5 s: nothing recorded
    expect(loudnessAt(samples, 4)).toBeGreaterThan(0.05); // 7 s: the second run
  });

  test("ADTS chunks decode as separate runs placed at their declared starts", async () => {
    const frames = adtsFrames(adtsAac(10));
    const frameMilliseconds = (1_024 / 48_000) * 1_000;
    // About one second of frames per chunk, as a phone recorder uploads them.
    const perChunk = 47;
    const objects = new Map<string, Uint8Array>();
    const chunks: RecordingMediaTrack["chunks"] = [];
    for (let index = 0; index * perChunk < frames.length; index += 1) {
      const slice = frames.slice(index * perChunk, (index + 1) * perChunk);
      const bytes = new Uint8Array(Buffer.concat(slice));
      const objectKey = `adts-${index}`;
      objects.set(objectKey, bytes);
      chunks.push({
        chunkNumber: index,
        startMilliseconds: Math.round(index * perChunk * frameMilliseconds),
        durationMilliseconds: Math.round(slice.length * frameMilliseconds),
        byteLength: bytes.byteLength,
        sha256: "0".repeat(64),
        objectKey,
      });
    }
    const track: RecordingMediaTrack = {
      trackNumber: 0,
      kind: "audio",
      source: "microphone",
      mimeType: "audio/aac",
      chunks,
    };
    const excerpt = await cutRecordingAudioExcerpt({
      ffmpegPath,
      storage: storageOf(objects),
      track,
      startMilliseconds: 1_800,
      endMilliseconds: 6_200,
    });
    expect(excerpt.gaps).toEqual([]);
    const samples = decodeMp3(excerpt.bytes);
    expect(Math.abs(samples.length / 16_000 - 4.4)).toBeLessThan(0.15);
    for (const loudness of windowLoudness(samples)) expect(loudness).toBeGreaterThan(0.05);

    // A chunk that never arrived is silence, reported as a gap.
    const missing = chunks.find((chunk) => chunk.chunkNumber === 3)!;
    const withHole = await cutRecordingAudioExcerpt({
      ffmpegPath,
      storage: storageOf(objects),
      track: { ...track, chunks: chunks.filter((chunk) => chunk !== missing) },
      startMilliseconds: 1_800,
      endMilliseconds: 6_200,
    });
    expect(withHole.gaps).toEqual([
      {
        startMilliseconds: missing.startMilliseconds,
        endMilliseconds: chunks[4]!.startMilliseconds,
      },
    ]);
    const holed = decodeMp3(withHole.bytes);
    const holeMiddle =
      (missing.startMilliseconds + missing.durationMilliseconds / 2 - 1_800) / 1_000;
    expect(loudnessAt(holed, holeMiddle)).toBeLessThan(0.01);
    expect(loudnessAt(holed, 0.5)).toBeGreaterThan(0.05);
    expect(loudnessAt(holed, 4)).toBeGreaterThan(0.05);
  });
});

describe("recording frames", () => {
  const frameTrack: RecordingMediaTrack = {
    trackNumber: 1,
    kind: "video",
    source: "shared_video",
    mimeType: "image/jpeg",
    chunks: [0, 1_000, 2_000, 9_000, 30_000].map((startMilliseconds, chunkNumber) => ({
      chunkNumber,
      startMilliseconds,
      durationMilliseconds: 0,
      byteLength: 10,
      sha256: "0".repeat(64),
      objectKey: `frame-${chunkNumber}`,
    })),
  };

  test("picks the nearest frame within the match window, and none outside it", () => {
    const picks = pickRecordingFrames(frameTrack, [1_400, 8_000, 20_000, 33_000, 40_000]);
    // 20:00 falls between frames 21 s apart: sharing stopped, or frames were lost.
    expect(picks.map((pick) => pick.chunk?.chunkNumber ?? null)).toEqual([1, 3, null, null, null]);
    expect(picks.every((pick) => !pick.unchanged)).toBeTrue();
  });

  test("a skipped stretch shows the frame before it, unchanged, unless a frame was lost", () => {
    // Capture skipped 3..8 s: the picture did not change until the frame at 9 s.
    const picks = pickRecordingFrames(frameTrack, [5_500, 7_900, 9_200]);
    expect(picks.map((pick) => [pick.chunk?.chunkNumber ?? null, pick.unchanged])).toEqual([
      [2, true],
      [2, true],
      [3, false],
    ]);
    // A lost chunk between them (chunk numbers 2 and 4) is a gap, not an unchanged picture.
    const lost: RecordingMediaTrack = {
      ...frameTrack,
      chunks: frameTrack.chunks
        .filter((chunk) => chunk.chunkNumber !== 3)
        .map((chunk) => (chunk.chunkNumber === 4 ? { ...chunk, startMilliseconds: 9_000 } : chunk)),
    };
    expect(pickRecordingFrames(lost, [5_500])[0]).toEqual({
      askedMilliseconds: 5_500,
      chunk: null,
      unchanged: false,
      latest: false,
    });
  });

  test("a new share (or frames dropped before it) breaks the stretch a frame stands for", () => {
    const restarted: RecordingMediaTrack = {
      ...frameTrack,
      chunks: frameTrack.chunks.map((chunk) =>
        chunk.chunkNumber === 3 ? { ...chunk, startsRun: true } : chunk,
      ),
    };
    // Sharing stopped after 2 s and started again at 9 s: 5.5 s showed nothing kept.
    expect(
      pickRecordingFrames(restarted, [5_500, 9_200]).map((pick) => pick.chunk?.chunkNumber ?? null),
    ).toEqual([null, 3]);
  });

  test("at the recording's edge the last frame is the latest, never claimed unchanged", () => {
    // Audio reaches 38 s: the call went on after the frame at 30 s.
    const picks = pickRecordingFrames(frameTrack, [33_000, 39_000, 45_000], {
      liveEdgeMilliseconds: 38_000,
    });
    expect(
      picks.map((pick) => [pick.chunk?.chunkNumber ?? null, pick.unchanged, pick.latest]),
    ).toEqual([
      [4, false, true],
      // Past where anything was recorded, or past keep-alive plus the match window.
      [null, false, false],
      [null, false, false],
    ]);
    // Without an edge (nothing recorded after it), the last frame only matches nearby.
    expect(pickRecordingFrames(frameTrack, [33_000])[0]?.chunk).toBeNull();
  });

  test("gaps cover what no chunk covers", () => {
    expect(
      recordingClockGaps(
        [
          { startMilliseconds: 0, durationMilliseconds: 1_000 },
          { startMilliseconds: 3_000, durationMilliseconds: 1_000 },
        ],
        500,
        5_000,
      ),
    ).toEqual([
      { startMilliseconds: 1_000, endMilliseconds: 3_000 },
      { startMilliseconds: 4_000, endMilliseconds: 5_000 },
    ]);
  });

  test.skipIf(!hasFfmpeg)("a frame over its byte budget is re-encoded smaller", async () => {
    const result = spawnSync(ffmpegPath, [
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=1280x720:rate=1",
      "-frames:v",
      "1",
      "-q:v",
      "1",
      "-f",
      "mjpeg",
      "pipe:1",
    ]);
    const big = new Uint8Array(result.stdout as Buffer);
    const budget = Math.floor(big.byteLength / 3);
    const small = await frameWithinBytes({ ffmpegPath, bytes: big, maxBytes: budget });
    expect(small).not.toBeNull();
    expect(small!.byteLength).toBeLessThanOrEqual(budget);
    expect(small![0]).toBe(0xff);
    expect(small![1]).toBe(0xd8);
  });
});
