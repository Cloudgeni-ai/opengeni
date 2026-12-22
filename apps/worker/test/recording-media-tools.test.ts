import { describe, expect, test } from "bun:test";
import {
  RECORDING_AUDIO_TOOL_NAME,
  RECORDING_FRAMES_TOOL_NAME,
  type RecordingMediaToolOffer,
} from "@opengeni/contracts";
import type { RecordingMediaIndex } from "@opengeni/db";
import {
  createRecordingMediaToolDefinitions,
  type RecordingExcerptToRetain,
} from "../src/activities/agent-turn/recording-media-tools";
import { ffmpegPath, hasFfmpeg } from "./recording-audio-fixtures";
import { spawnSync } from "node:child_process";
import { createAttemptToolEnvironment } from "@opengeni/codemode";

const RECORDING_ID = "33333333-3333-4333-8333-333333333333";

function jpeg(): Uint8Array {
  const result = spawnSync(ffmpegPath, [
    "-nostdin",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=green:s=160x90",
    "-frames:v",
    "1",
    "-f",
    "mjpeg",
    "pipe:1",
  ]);
  return new Uint8Array(result.stdout as Buffer);
}

function setup(
  options: {
    offer?: RecordingMediaToolOffer;
    index?: RecordingMediaIndex | null;
    /** The frames' chunk numbers: by default one frame between them was lost. */
    frameChunkNumbers?: [number, number];
  } = {},
) {
  const frameChunkNumbers = options.frameChunkNumbers ?? [0, 2];
  const objects = new Map<string, Uint8Array>();
  const frame = hasFfmpeg ? jpeg() : new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  for (const chunkNumber of [0, 1]) objects.set(`frame-${chunkNumber}`, frame);
  const index: RecordingMediaIndex | null =
    options.index === undefined
      ? {
          recordingId: RECORDING_ID,
          purpose: "call",
          state: "recording",
          startedAt: new Date(),
          tracks: [
            {
              trackNumber: 0,
              kind: "audio",
              source: "microphone",
              mimeType: "audio/aac",
              chunks: [
                {
                  chunkNumber: 0,
                  startMilliseconds: 0,
                  durationMilliseconds: 30_000,
                  byteLength: 10,
                  sha256: "0".repeat(64),
                  objectKey: "audio-0",
                },
              ],
            },
            {
              trackNumber: 1,
              kind: "video",
              source: "shared_video",
              mimeType: "image/jpeg",
              chunks: [10_000, 20_000].map((startMilliseconds, position) => ({
                chunkNumber: frameChunkNumbers[position]!,
                startMilliseconds,
                durationMilliseconds: 0,
                byteLength: frame.byteLength,
                sha256: "0".repeat(64),
                objectKey: `frame-${position}`,
              })),
            },
          ],
        }
      : options.index;
  const retained: Array<{ callId: string; excerpts: readonly RecordingExcerptToRetain[] }> = [];
  const reads: string[] = [];
  const tools = createRecordingMediaToolDefinitions({
    offer: options.offer ?? { audio: true, frames: true },
    readIndex: async (id) => (id === RECORDING_ID ? index : null),
    storage: {
      getObjectBytes: async (key: string) => {
        reads.push(key);
        const bytes = objects.get(key);
        return bytes ? { bytes, contentType: "image/jpeg" } : null;
      },
    },
    ffmpegPath,
    retain: async (callId, excerpts) => {
      retained.push({ callId, excerpts });
    },
  });
  const call = async (name: string, args: Record<string, unknown>, caller = "model") => {
    const tool = tools.find((candidate) => candidate.modelName === name);
    if (!tool) throw new Error(`${name} not offered`);
    return await tool.execute(args, {
      operationId: crypto.randomUUID(),
      caller: { kind: caller },
      sourceCallId: "call-1",
    } as never);
  };
  const textOf = (result: { content: ReadonlyArray<{ type: string; text?: string }> }) =>
    result.content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join("\n");
  return { tools, call, textOf, retained, reads };
}

describe("recording tools", () => {
  test("are offered per modality, audio first, with cost and limits in the description", () => {
    expect(setup().tools.map((tool) => tool.modelName)).toEqual([
      RECORDING_AUDIO_TOOL_NAME,
      RECORDING_FRAMES_TOOL_NAME,
    ]);
    expect(
      setup({ offer: { audio: false, frames: true } }).tools.map((tool) => tool.modelName),
    ).toEqual([RECORDING_FRAMES_TOOL_NAME]);
    expect(setup({ offer: { audio: false, frames: false } }).tools).toEqual([]);
    const [audio, frames] = setup().tools;
    expect(audio!.description).toContain("1,200 input tokens per minute");
    expect(audio!.description).toContain("At most 02:00 per call");
    expect(frames!.description).toContain("1,100 input tokens per frame");
    expect(frames!.description).toContain("At most 8 frames per call");
    for (const tool of [audio!, frames!]) expect(tool.annotations?.readOnlyHint).toBeTrue();
  });

  test("an over-long audio request is refused with its cost and the limit, before any read", async () => {
    const { call, textOf, reads, retained } = setup();
    const result = await call(RECORDING_AUDIO_TOOL_NAME, {
      recordingId: RECORDING_ID,
      from: "0:00",
      to: "10:00",
    });
    expect(result.isError).toBeTrue();
    expect(textOf(result)).toBe(
      "Not fetched: 10:00 of audio would cost about 12,000 input tokens, over this tool's limit of 02:00 (about 2,400 tokens) per call. Ask for the shorter stretch that matters.",
    );
    expect(reads).toEqual([]);
    expect(retained).toEqual([]);
  });

  test("bad times, unknown recordings and times past the end are refused plainly", async () => {
    const { call, textOf } = setup();
    expect(
      textOf(
        await call(RECORDING_AUDIO_TOOL_NAME, {
          recordingId: RECORDING_ID,
          from: "0:20",
          to: "0:10",
        }),
      ),
    ).toContain("with to after from");
    expect(
      textOf(
        await call(RECORDING_AUDIO_TOOL_NAME, {
          recordingId: "44444444-4444-4444-8444-444444444444",
          from: "0:00",
          to: "0:10",
        }),
      ),
    ).toContain("No such recording in this chat");
    expect(
      textOf(
        await call(RECORDING_AUDIO_TOOL_NAME, {
          recordingId: RECORDING_ID,
          from: "0:40",
          to: "0:50",
        }),
      ),
    ).toBe("This recording has 00:30 of audio so far; ask for a time within it.");
    expect(
      (await call(RECORDING_AUDIO_TOOL_NAME, { recordingId: RECORDING_ID, from: "0:00" })).isError,
    ).toBeTrue();
  });

  test("too many frames are refused with their cost and the limit", async () => {
    const { call, textOf, reads } = setup();
    const result = await call(RECORDING_FRAMES_TOOL_NAME, {
      recordingId: RECORDING_ID,
      from: "0:00",
      to: "1:00",
      everySeconds: 2,
    });
    expect(textOf(result)).toBe(
      "Not fetched: that is 31 frames, about 34,100 input tokens, over this tool's limit of 8 frames (about 8,800 tokens) per call. Use a larger everySeconds or a shorter stretch.",
    );
    expect(reads).toEqual([]);
    expect(
      textOf(
        await call(RECORDING_FRAMES_TOOL_NAME, {
          recordingId: RECORDING_ID,
          from: "0:00",
          to: "0:05",
          everySeconds: 0.5,
        }),
      ),
    ).toContain("everySeconds must be at least 1");
    expect(
      (
        await call(RECORDING_FRAMES_TOOL_NAME, {
          recordingId: RECORDING_ID,
          at: "0:01",
          from: "0:00",
          to: "0:02",
        })
      ).isError,
    ).toBeTrue();
  });

  test("a recording without frames says so", async () => {
    const { call, textOf } = setup({
      index: {
        recordingId: RECORDING_ID,
        purpose: "dictation",
        state: "complete" as never,
        startedAt: new Date(),
        tracks: [],
      },
    });
    expect(
      textOf(await call(RECORDING_FRAMES_TOOL_NAME, { recordingId: RECORDING_ID, at: "0:01" })),
    ).toContain("This recording has no frames");
  });

  test.skipIf(!hasFfmpeg)(
    "frames: each picked once, gaps named, kept for model calls only",
    async () => {
      const { call, textOf, retained } = setup();
      const result = await call(RECORDING_FRAMES_TOOL_NAME, {
        recordingId: RECORDING_ID,
        from: "0:10",
        to: "0:20",
        everySeconds: 1.5,
      });
      expect(result.isError ?? false).toBe(false);
      const images = result.content.filter((block) => block.type === "image");
      expect(images).toHaveLength(2);
      const text = textOf(result);
      expect(text).toContain("2 frames (about 2,200 input tokens)");
      expect(text).toContain("Frame at 00:10:");
      expect(text).toContain("Near 00:11: the same frame as at 00:10.");
      expect(text).toContain("No frame near 00:14");
      expect(text).toContain("Frame at 00:20:");
      expect(retained).toHaveLength(1);
      expect(retained[0]!.callId).toBe("call-1");
      expect(retained[0]!.excerpts.map((excerpt) => excerpt.kind)).toEqual([
        "recording_frame",
        "recording_frame",
      ]);

      const fromCode = setup();
      await fromCode.call(
        RECORDING_FRAMES_TOOL_NAME,
        { recordingId: RECORDING_ID, at: "0:10" },
        "codemode",
      );
      expect(fromCode.retained).toEqual([]);
    },
  );

  test.skipIf(!hasFfmpeg)(
    "frames: a stretch capture skipped as unchanged shows the frame before it",
    async () => {
      const { call, textOf } = setup({ frameChunkNumbers: [0, 1] });
      const result = await call(RECORDING_FRAMES_TOOL_NAME, {
        recordingId: RECORDING_ID,
        from: "0:10",
        to: "0:20",
        everySeconds: 5,
      });
      const text = textOf(result);
      expect(text).toContain("2 frames");
      expect(text).toContain("Frame at 00:10:");
      expect(text).toContain("At 00:15: unchanged since the frame at 00:10.");
      expect(text).toContain("Frame at 00:20:");
      expect(text).not.toContain("No frame");
      // Only the asked moment is unchanged: a frame first shown there says so.
      const later = textOf(
        await call(RECORDING_FRAMES_TOOL_NAME, { recordingId: RECORDING_ID, at: "0:16" }),
      );
      expect(later).toContain("Frame at 00:10, unchanged at 00:16:");
    },
  );

  test("a model without the modality is refused even by exact name", async () => {
    const { tools } = setup({ offer: { audio: true, frames: true } });
    expect(tools).toHaveLength(2);
    const audioOff = createRecordingMediaToolDefinitions({
      offer: { audio: false, frames: true },
      readIndex: async () => null,
      storage: null,
      ffmpegPath,
      retain: async () => {},
    });
    expect(audioOff.some((tool) => tool.modelName === RECORDING_AUDIO_TOOL_NAME)).toBeFalse();
    // Codemode lists and calls only the turn's catalog, built from the same
    // definitions: a tool the turn is not offered is not there either.
    const environment = createAttemptToolEnvironment({
      scope: {
        accountId: "11111111-1111-4111-8111-111111111111",
        workspaceId: "22222222-2222-4222-8222-222222222222",
        sessionId: "33333333-3333-4333-8333-333333333333",
        turnId: "44444444-4444-4444-8444-444444444444",
        attemptId: "55555555-5555-4555-8555-555555555555",
        executionGeneration: 1,
      },
      generation: 1,
      definitions: audioOff,
    });
    expect(environment.catalog.entries.map((entry) => entry.codemodePath.join("."))).toEqual([
      `opengeni.${RECORDING_FRAMES_TOOL_NAME}`,
    ]);
  });
});
