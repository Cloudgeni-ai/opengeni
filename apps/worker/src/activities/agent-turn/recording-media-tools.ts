import type { AttemptToolDefinition } from "@opengeni/codemode";
import {
  AttemptToolResult,
  RECORDING_AUDIO_MAX_MILLISECONDS,
  RECORDING_AUDIO_TOKENS_PER_MINUTE,
  RECORDING_AUDIO_TOOL_NAME,
  RECORDING_FRAME_TOKENS,
  RECORDING_FRAMES_MAX_COUNT,
  RECORDING_FRAMES_MIN_INTERVAL_MILLISECONDS,
  RECORDING_FRAMES_TOOL_NAME,
  formatRecordingClock,
  parseRecordingClock,
  recordingAudioTokens,
  type RecordingMediaToolOffer,
} from "@opengeni/contracts";
import type { RetainedArtifactMetadata } from "@opengeni/contracts";
import type { Database, RecordingMediaIndex } from "@opengeni/db";
import { RECORDING_EXCERPT_AUDIO_META_KEY } from "@opengeni/runtime";
import type { ObjectStorage } from "@opengeni/storage";
import { z } from "zod";
import { retainSessionScreenshot } from "../retained-screenshots/history";
import {
  cutRecordingAudioExcerpt,
  RECORDING_AUDIO_MAX_DECODE_MILLISECONDS,
  recordingAudioDecodeMilliseconds,
  frameWithinBytes,
  isFrameTrack,
  pickRecordingFrames,
  recordingTrackEndMilliseconds,
  type RecordingClockGap,
  type RecordingMediaTrack,
} from "../recording-excerpts";

/**
 * The bytes one frames call may return together: well inside one tool
 * result's transport bound once base64-encoded, beside its text.
 */
export const RECORDING_FRAMES_TOTAL_MAX_BYTES = 600 * 1024;

export type RecordingExcerptToRetain = {
  kind: "recording_audio" | "recording_frame";
  bytes: Uint8Array;
  mediaType: string;
};

/**
 * Keep one model call's excerpts with the chat, through the same retained
 * tool-output media lifecycle as screenshots: one receipt per media block in
 * order, null where an excerpt could not be kept (it then stays inline).
 */
export async function retainRecordingExcerpts(input: {
  db: Database;
  objectStorage: ObjectStorage | null;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  callId: string;
  excerpts: readonly RecordingExcerptToRetain[];
  workspaceQuotaBytes: number;
  /** The workspace's audio retention; null keeps excerpts with the chat. */
  retentionMs: number | null;
}): Promise<Array<RetainedArtifactMetadata | null>> {
  const receipts: Array<RetainedArtifactMetadata | null> = [];
  for (const [index, excerpt] of input.excerpts.entries()) {
    const receipt = await retainSessionScreenshot({
      db: input.db,
      objectStorage: input.objectStorage,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      attemptId: input.attemptId,
      output: {
        callId: input.callId,
        toolOutputId: index === 0 ? input.callId : `${input.callId}:media:${index}`,
        bytes: excerpt.bytes,
        mediaType: excerpt.mediaType,
      },
      kind: excerpt.kind,
      ...(input.retentionMs === null ? {} : { retentionMs: input.retentionMs }),
      workspaceQuotaBytes: input.workspaceQuotaBytes,
    }).catch(() => null);
    receipts.push(receipt?.available ? receipt : null);
  }
  return receipts;
}

export type RecordingMediaToolDeps = {
  offer: RecordingMediaToolOffer;
  /** The recording's chunks, when it belongs to this chat and this turn's person; null otherwise. */
  readIndex: (recordingId: string) => Promise<RecordingMediaIndex | null>;
  storage: Pick<ObjectStorage, "getObjectBytes"> | null;
  ffmpegPath: string;
  /**
   * Keep a model call's excerpts with the chat, one receipt per media block
   * in order, so every later request replays the same bytes. Not called for
   * Codemode calls, whose results do not enter the model history.
   */
  retain: (callId: string, excerpts: readonly RecordingExcerptToRetain[]) => Promise<void>;
};

const clockArg = z.union([z.string().trim().min(1).max(32), z.number().nonnegative()]);
const recordingIdArg = z.string().uuid();

const audioArgs = z.object({ recordingId: recordingIdArg, from: clockArg, to: clockArg }).strict();
const framesArgs = z
  .object({
    recordingId: recordingIdArg,
    at: clockArg.optional(),
    from: clockArg.optional(),
    to: clockArg.optional(),
    everySeconds: z.number().positive().optional(),
  })
  .strict();

const CLOCK_SCHEMA = {
  type: "string",
  description:
    "A time on the recording's clock: m:ss, h:mm:ss, or seconds (for example 1:42 or 102).",
} as const;

function clockMilliseconds(value: string | number): number | null {
  return typeof value === "number" ? Math.round(value * 1_000) : parseRecordingClock(value);
}

function text(value: string) {
  return { type: "text" as const, text: value };
}

function refused(message: string) {
  return AttemptToolResult.parse({ isError: true, content: [text(message)] });
}

function formatTokens(tokens: number): string {
  return tokens.toLocaleString("en-US");
}

function gapsLine(gaps: readonly RecordingClockGap[]): string {
  if (gaps.length === 0) return "";
  const spans = gaps.map(
    (gap) =>
      `${formatRecordingClock(gap.startMilliseconds)}-${formatRecordingClock(gap.endMilliseconds)}`,
  );
  return ` Not recorded or not uploaded, so silent here: ${spans.join(", ")}.`;
}

const NOT_FOUND =
  "No such recording in this chat. Use a recording id given in this chat; recordings of calls and dictations are kept for about a day.";

function audioTrack(index: RecordingMediaIndex): RecordingMediaTrack | null {
  return index.tracks.find((track) => track.kind === "audio" && track.chunks.length > 0) ?? null;
}

function frameTrack(index: RecordingMediaIndex): RecordingMediaTrack | null {
  return index.tracks.find((track) => track.kind === "video") ?? null;
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

export function createRecordingAudioToolDefinition(
  deps: RecordingMediaToolDeps,
): AttemptToolDefinition {
  const maxTokens = recordingAudioTokens(RECORDING_AUDIO_MAX_MILLISECONDS);
  return {
    identity: { serverId: "opengeni", toolName: RECORDING_AUDIO_TOOL_NAME },
    modelName: RECORDING_AUDIO_TOOL_NAME,
    codemodePath: ["opengeni", RECORDING_AUDIO_TOOL_NAME],
    title: "Fetch recording audio",
    description:
      "Hear part of a voice call or dictation recording in this chat, from one time to another (for example from 1:10 to 1:40), " +
      "when how something was said matters: tone, pronunciation, a sound in the background. " +
      "Pass the recording id and times on the recording's clock. " +
      `At most ${formatRecordingClock(RECORDING_AUDIO_MAX_MILLISECONDS)} per call. ` +
      `Cost: about ${formatTokens(RECORDING_AUDIO_TOKENS_PER_MINUTE)} input tokens per minute of audio, kept in this chat's context from then on, so fetch only the stretch you need. ` +
      "Stretches that were not recorded come back silent and are named in the result.",
    inputSchema: {
      type: "object",
      properties: {
        recordingId: { type: "string", format: "uuid" },
        from: CLOCK_SCHEMA,
        to: CLOCK_SCHEMA,
      },
      required: ["recordingId", "from", "to"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    source: "opengeni",
    approval: "none",
    execute: async (args, context) => {
      if (!deps.offer.audio) return refused("This model cannot take audio input.");
      const parsed = audioArgs.safeParse(args);
      if (!parsed.success) {
        return refused("Pass recordingId, from and to; times are m:ss, h:mm:ss or seconds.");
      }
      const from = clockMilliseconds(parsed.data.from);
      const to = clockMilliseconds(parsed.data.to);
      if (from === null || to === null || to <= from) {
        return refused("Pass from and to as m:ss, h:mm:ss or seconds, with to after from.");
      }
      const length = to - from;
      if (length > RECORDING_AUDIO_MAX_MILLISECONDS) {
        return refused(
          `Not fetched: ${formatRecordingClock(length)} of audio would cost about ${formatTokens(recordingAudioTokens(length))} input tokens, ` +
            `over this tool's limit of ${formatRecordingClock(RECORDING_AUDIO_MAX_MILLISECONDS)} (about ${formatTokens(maxTokens)} tokens) per call. ` +
            "Ask for the shorter stretch that matters.",
        );
      }
      const index = await deps.readIndex(parsed.data.recordingId.toLowerCase());
      if (!index || !deps.storage) return refused(NOT_FOUND);
      const track = audioTrack(index);
      if (!track) return refused("This recording has no audio uploaded yet.");
      const recorded = recordingTrackEndMilliseconds(track);
      if (from >= recorded) {
        return refused(
          `This recording has ${formatRecordingClock(recorded)} of audio so far; ask for a time within it.`,
        );
      }
      const end = Math.min(to, recorded);
      const decoded = recordingAudioDecodeMilliseconds(track, from, end);
      if (decoded.decodeMilliseconds > RECORDING_AUDIO_MAX_DECODE_MILLISECONDS) {
        return refused(
          `Not fetched: this recording's audio can only be read from ${formatRecordingClock(decoded.fromMilliseconds)} onward in one piece, ` +
            `so ${formatRecordingClock(from)} to ${formatRecordingClock(end)} would mean decoding ${formatRecordingClock(decoded.decodeMilliseconds)} of audio, ` +
            `over this tool's ${formatRecordingClock(RECORDING_AUDIO_MAX_DECODE_MILLISECONDS)} per call. Ask for a stretch nearer ${formatRecordingClock(decoded.fromMilliseconds)}.`,
        );
      }
      const excerpt = await cutRecordingAudioExcerpt({
        ffmpegPath: deps.ffmpegPath,
        storage: deps.storage,
        track,
        startMilliseconds: from,
        endMilliseconds: end,
        ...(context.signal ? { signal: context.signal } : {}),
      });
      if (context.sourceCallId && context.caller.kind !== "codemode") {
        await deps.retain(context.sourceCallId, [
          { kind: "recording_audio", bytes: excerpt.bytes, mediaType: excerpt.mediaType },
        ]);
      }
      const clipped = end < to ? ` The recording ends at ${formatRecordingClock(recorded)}.` : "";
      return AttemptToolResult.parse({
        content: [
          text(
            `Audio of recording ${index.recordingId} from ${formatRecordingClock(from)} to ${formatRecordingClock(end)} ` +
              `(${formatRecordingClock(end - from)}, about ${formatTokens(recordingAudioTokens(end - from))} input tokens).` +
              clipped +
              gapsLine(excerpt.gaps),
          ),
          {
            type: "audio",
            data: base64(excerpt.bytes),
            mimeType: excerpt.mediaType,
            _meta: { [RECORDING_EXCERPT_AUDIO_META_KEY]: true },
          },
        ],
      });
    },
  };
}

export function createRecordingFramesToolDefinition(
  deps: RecordingMediaToolDeps,
): AttemptToolDefinition {
  return {
    identity: { serverId: "opengeni", toolName: RECORDING_FRAMES_TOOL_NAME },
    modelName: RECORDING_FRAMES_TOOL_NAME,
    codemodePath: ["opengeni", RECORDING_FRAMES_TOOL_NAME],
    title: "Fetch recording frames",
    description:
      "See what the caller showed on camera or shared from their screen during a voice call in this chat: " +
      "one frame at a moment (at), or one every n seconds across a stretch (from, to, everySeconds). " +
      "Pass the recording id and times on the call's clock. Frames were kept about once a second while the picture changed (an unchanged picture is kept once and stands until the next frame), at up to 1280x720. " +
      `At most ${RECORDING_FRAMES_MAX_COUNT} frames per call. ` +
      `Cost: about ${formatTokens(RECORDING_FRAME_TOKENS)} input tokens per frame, kept in this chat's context from then on, so ask for the fewest frames that answer the question.`,
    inputSchema: {
      type: "object",
      properties: {
        recordingId: { type: "string", format: "uuid" },
        at: CLOCK_SCHEMA,
        from: CLOCK_SCHEMA,
        to: CLOCK_SCHEMA,
        everySeconds: {
          type: "number",
          minimum: RECORDING_FRAMES_MIN_INTERVAL_MILLISECONDS / 1_000,
          description:
            "Spacing between frames across from..to; defaults to spreading the frames evenly.",
        },
      },
      required: ["recordingId"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    source: "opengeni",
    approval: "none",
    execute: async (args, context) => {
      if (!deps.offer.frames) return refused("This model cannot take image input.");
      const parsed = framesArgs.safeParse(args);
      const usage =
        "Pass recordingId and either at, or from and to (with everySeconds if you like); times are m:ss, h:mm:ss or seconds.";
      if (!parsed.success) return refused(usage);
      const moments: number[] = [];
      if (parsed.data.at !== undefined) {
        if (
          parsed.data.from !== undefined ||
          parsed.data.to !== undefined ||
          parsed.data.everySeconds !== undefined
        ) {
          return refused(usage);
        }
        const at = clockMilliseconds(parsed.data.at);
        if (at === null) return refused(usage);
        moments.push(at);
      } else {
        if (parsed.data.from === undefined || parsed.data.to === undefined) return refused(usage);
        const from = clockMilliseconds(parsed.data.from);
        const to = clockMilliseconds(parsed.data.to);
        if (from === null || to === null || to < from) return refused(usage);
        const every =
          parsed.data.everySeconds !== undefined
            ? Math.round(parsed.data.everySeconds * 1_000)
            : Math.max(
                RECORDING_FRAMES_MIN_INTERVAL_MILLISECONDS,
                Math.ceil((to - from) / Math.max(1, RECORDING_FRAMES_MAX_COUNT - 1)),
              );
        if (every < RECORDING_FRAMES_MIN_INTERVAL_MILLISECONDS) {
          return refused(
            `everySeconds must be at least ${RECORDING_FRAMES_MIN_INTERVAL_MILLISECONDS / 1_000}: frames were kept about once a second.`,
          );
        }
        const count = Math.floor((to - from) / every) + 1;
        if (count > RECORDING_FRAMES_MAX_COUNT) {
          return refused(
            `Not fetched: that is ${count} frames, about ${formatTokens(count * RECORDING_FRAME_TOKENS)} input tokens, ` +
              `over this tool's limit of ${RECORDING_FRAMES_MAX_COUNT} frames (about ${formatTokens(RECORDING_FRAMES_MAX_COUNT * RECORDING_FRAME_TOKENS)} tokens) per call. ` +
              "Use a larger everySeconds or a shorter stretch.",
          );
        }
        for (let index = 0; index < count; index += 1) moments.push(from + index * every);
      }
      const index = await deps.readIndex(parsed.data.recordingId.toLowerCase());
      if (!index || !deps.storage) return refused(NOT_FOUND);
      const track = frameTrack(index);
      if (!track || track.chunks.length === 0) {
        return refused(
          "This recording has no frames: nothing was shared on camera or screen, or no frame was uploaded.",
        );
      }
      if (!isFrameTrack(track)) {
        return refused("Frames from this recording's video are not available yet.");
      }
      // One frame is returned once even when several asked moments pick it.
      // Up to where the call's audio reaches, the last frame is the latest one.
      const audio = audioTrack(index);
      const picks = pickRecordingFrames(track, moments, {
        liveEdgeMilliseconds: audio ? recordingTrackEndMilliseconds(audio) : null,
      });
      const unique = [...new Set(picks.flatMap((pick) => (pick.chunk ? [pick.chunk] : [])))];
      const perFrameBytes = Math.floor(
        RECORDING_FRAMES_TOTAL_MAX_BYTES / Math.max(1, unique.length),
      );
      const frames = new Map<number, Uint8Array | null>();
      for (const chunk of unique) {
        const stored = (await deps.storage.getObjectBytes(chunk.objectKey))?.bytes ?? null;
        frames.set(
          chunk.chunkNumber,
          stored
            ? await frameWithinBytes({
                ffmpegPath: deps.ffmpegPath,
                bytes: stored,
                maxBytes: perFrameBytes,
                ...(context.signal ? { signal: context.signal } : {}),
              })
            : null,
        );
      }
      const content: AttemptToolResult["content"] = [];
      const retained: RecordingExcerptToRetain[] = [];
      const shown = new Set<number>();
      let count = 0;
      for (const pick of picks) {
        const asked = formatRecordingClock(pick.askedMilliseconds);
        const bytes = pick.chunk ? frames.get(pick.chunk.chunkNumber) : null;
        if (!pick.chunk || !bytes) {
          content.push(
            text(`No frame near ${asked}: nothing was shared then, or it was not uploaded.`),
          );
          continue;
        }
        const at = formatRecordingClock(pick.chunk.startMilliseconds);
        if (shown.has(pick.chunk.chunkNumber)) {
          content.push(
            text(
              pick.unchanged
                ? `At ${asked}: unchanged since the frame at ${at}.`
                : pick.latest
                  ? `At ${asked}: no newer frame than the one at ${at}.`
                  : `Near ${asked}: the same frame as at ${at}.`,
            ),
          );
          continue;
        }
        shown.add(pick.chunk.chunkNumber);
        count += 1;
        content.push(
          text(
            pick.unchanged
              ? `Frame at ${at}, unchanged at ${asked}:`
              : pick.latest
                ? `Frame at ${at}, the latest kept by ${asked}:`
                : `Frame at ${at}:`,
          ),
        );
        content.push({ type: "image", data: base64(bytes), mimeType: "image/jpeg" });
        retained.push({ kind: "recording_frame", bytes, mediaType: "image/jpeg" });
      }
      if (retained.length > 0 && context.sourceCallId && context.caller.kind !== "codemode") {
        await deps.retain(context.sourceCallId, retained);
      }
      return AttemptToolResult.parse({
        content: [
          text(
            `Frames of recording ${index.recordingId}: ${count} frame${count === 1 ? "" : "s"} ` +
              `(about ${formatTokens(count * RECORDING_FRAME_TOKENS)} input tokens).`,
          ),
          ...content,
        ],
      });
    },
  };
}

/** The recording tools a turn offers, in a fixed order. */
export function createRecordingMediaToolDefinitions(
  deps: RecordingMediaToolDeps,
): AttemptToolDefinition[] {
  return [
    ...(deps.offer.audio ? [createRecordingAudioToolDefinition(deps)] : []),
    ...(deps.offer.frames ? [createRecordingFramesToolDefinition(deps)] : []),
  ];
}
