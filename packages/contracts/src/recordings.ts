import { z } from "zod";
import { defineSchema } from "./define-schema";
import { REGION_RESTRICTED } from "./inference-residency";
import * as primitives from "./primitives";

/**
 * Recordings: captured conversations (meetings, interviews, site walks) with
 * one or more audio tracks, versioned transcripts and editable speakers.
 * Visibility matches chats: "private" is Only me, "workspace" is shared.
 */
export const RECORDING_MAX_TRACKS = 8;
export const RECORDING_MAX_CHUNK_BYTES = 64 * 1024 * 1024;
export const RECORDING_MAX_DURATION_MILLISECONDS = 10 * 60 * 60 * 1_000;
export const RECORDING_UPLOAD_BATCH_MAX = 50;

/**
 * The audio containers a track can be captured in: WebM or Ogg Opus and MP4
 * AAC from browsers, and an ADTS AAC stream from phones, whose frames
 * concatenate across chunks the way WebM clusters do.
 */
export type RecordingAudioContainer = "webm" | "mp4" | "ogg" | "aac";

/** The container a track's MIME type names, or null when recordings cannot use it. */
export function recordingAudioContainer(mimeType: string): RecordingAudioContainer | null {
  const base = mimeType.split(";")[0]!.trim().toLowerCase();
  if (base === "audio/webm" || base === "video/webm") return "webm";
  if (base === "audio/mp4" || base === "video/mp4" || base === "audio/x-m4a") return "mp4";
  if (base === "audio/ogg" || base === "application/ogg") return "ogg";
  if (base === "audio/aac" || base === "audio/aacp" || base === "audio/x-aac") return "aac";
  return null;
}

export const RecordingVisibility = /* @__PURE__ */ defineSchema(() =>
  z.enum(["private", "workspace"]),
);
export type RecordingVisibility = z.infer<typeof RecordingVisibility>;

export const RecordingState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["capturing", "processing", "ready", "failed"]),
);
export type RecordingState = z.infer<typeof RecordingState>;

/**
 * What a recorder can capture into a track. microphone: the person
 * recording; system: the computer's audio (the other side).
 */
export const RecordingCaptureSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["microphone", "system", "mixed", "upload"]),
);
export type RecordingCaptureSource = z.infer<typeof RecordingCaptureSource>;

/**
 * Where a track came from: a recorder's capture, a browser tab an agent
 * recorded, or the camera or screen a caller shared in a voice call
 * (`shared_video`, kept as timestamped JPEG frames, one chunk per frame).
 */
export const RecordingTrackSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["microphone", "system", "mixed", "upload", "browser_tab", "shared_video"]),
);
export type RecordingTrackSource = z.infer<typeof RecordingTrackSource>;

export const RecordingTrackKind = /* @__PURE__ */ defineSchema(() => z.enum(["audio", "video"]));
export type RecordingTrackKind = z.infer<typeof RecordingTrackKind>;

/**
 * meeting: a recorded conversation, listed in Meetings. browser: an agent's
 * browser recording, a video of the tab with a log of what the agent did.
 * dictation: speech someone records to type it, such as into the chat box;
 * always private, never listed, and deleted a day after it is transcribed.
 * call: what a caller said and showed in a voice call with an agent, on the
 * call's clock, so the chat's agent can fetch exact stretches of it; always
 * the caller's own, never listed or transcribed, and deleted about a day
 * after the call.
 */
export const RecordingPurpose = /* @__PURE__ */ defineSchema(() =>
  z.enum(["meeting", "browser", "dictation", "call"]),
);
export type RecordingPurpose = z.infer<typeof RecordingPurpose>;

/**
 * What a client may record through `POST …/recordings`: browser recordings
 * are made by the server, and a call recording is created for its call
 * (`POST …/sessions/:sessionId/realtime/:realtimeId/recording`).
 */
export const RecordingCapturePurpose = /* @__PURE__ */ defineSchema(() =>
  z.enum(["meeting", "dictation"]),
);
export type RecordingCapturePurpose = z.infer<typeof RecordingCapturePurpose>;

/**
 * Where a recording's title came from. person: someone gave it, and nothing
 * replaces it. calendar: the owner's calendar event at the time it started.
 * conversation: written from what was said, with the meeting's notes.
 * app: a guess the recording app made, such as the call app's name.
 * default: none was given; the title is when it started.
 * A better source replaces a title from a weaker one, in that order.
 */
export const RecordingTitleSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["person", "calendar", "conversation", "app", "default"]),
);
export type RecordingTitleSource = z.infer<typeof RecordingTitleSource>;

/** The sources a client may name for the title it creates a recording with. */
export const RecordingCreateTitleSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["person", "app"]),
);
export type RecordingCreateTitleSource = z.infer<typeof RecordingCreateTitleSource>;

/** How long a dictation is kept after it is transcribed, for the client to take its text. */
export const DICTATION_RETENTION_MILLISECONDS = 24 * 60 * 60 * 1_000;

/**
 * How long a call recording is kept after its call started. Excerpts the
 * chat's agent fetched from it are separate files kept with the chat.
 */
export const CALL_RECORDING_RETENTION_MILLISECONDS = 24 * 60 * 60 * 1_000;

/** A call recording's tracks: the caller's microphone, and the frames they shared. */
export const CALL_RECORDING_AUDIO_TRACK = 0;
export const CALL_RECORDING_FRAMES_TRACK = 1;
/** Every chunk of a call's frames track is one JPEG frame. */
export const CALL_RECORDING_FRAME_MIME_TYPE = "image/jpeg";
/** The largest frame a client uploads, in bytes (a 720p JPEG is far smaller). */
export const CALL_RECORDING_MAX_FRAME_BYTES = 2 * 1024 * 1024;
/** The longest side of an uploaded frame, in pixels. */
export const CALL_RECORDING_MAX_FRAME_DIMENSION = 1_280;

const JPEG_FRAME_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

/**
 * Why an uploaded call frame is not one the server keeps, or null when it is:
 * a complete JPEG within `CALL_RECORDING_MAX_FRAME_BYTES` whose sides are at
 * most `CALL_RECORDING_MAX_FRAME_DIMENSION`. Reads the JPEG headers only.
 */
export function callRecordingFrameProblem(
  bytes: Uint8Array,
): "too_large" | "not_jpeg" | "too_big_dimensions" | null {
  if (bytes.byteLength > CALL_RECORDING_MAX_FRAME_BYTES) return "too_large";
  if (
    bytes.byteLength < 4 ||
    bytes[0] !== 0xff ||
    bytes[1] !== 0xd8 ||
    bytes[bytes.byteLength - 2] !== 0xff ||
    bytes[bytes.byteLength - 1] !== 0xd9
  ) {
    return "not_jpeg";
  }
  let offset = 2;
  while (offset + 4 <= bytes.byteLength) {
    if (bytes[offset] !== 0xff) return "not_jpeg";
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xd9 || marker === 0xda) return "not_jpeg";
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.byteLength) return "not_jpeg";
    const length = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (length < 2 || offset + length > bytes.byteLength) return "not_jpeg";
    if (JPEG_FRAME_MARKERS.has(marker)) {
      if (length < 7) return "not_jpeg";
      const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
      const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      if (width === 0 || height === 0) return "not_jpeg";
      return Math.max(width, height) > CALL_RECORDING_MAX_FRAME_DIMENSION
        ? "too_big_dimensions"
        : null;
    }
    offset += length;
  }
  return "not_jpeg";
}

/**
 * Create (or get again) the recording of one voice call. The server binds it
 * to the chat and the call, makes it private to the caller, and gives it two
 * tracks: `CALL_RECORDING_AUDIO_TRACK` (the microphone, in `audioMimeType`)
 * and `CALL_RECORDING_FRAMES_TRACK` (shared frames, one JPEG per chunk).
 * Chunks then go up through the recording's ordinary `uploads` and
 * `chunks/complete`, with `startMilliseconds` on the call's clock. Only
 * durations cross the wire, never a device's wall-clock time: the client
 * says how long ago it started capturing (`startedMillisecondsAgo`, by its
 * own monotonic clock), the server starts the call clock that long before
 * its own now, and answers with the call clock's time now
 * (`elapsedMilliseconds`). The page that created the recording uses its own
 * capture clock as is; a page that found it already there (a reload, a
 * second tab) adds `elapsedMilliseconds` less its capture clock at the
 * answer. It needs no `finalize` (which answers 409 `call_recording`): it
 * ends with its call, is never transcribed, and is deleted a day after the
 * server created it (sooner when the workspace keeps audio for less).
 */
export const CreateCallRecordingRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Client-generated id; creating it again for the same call returns the existing one. */
      recordingId: z.string().uuid(),
      audioMimeType: z
        .string()
        .trim()
        .min(1)
        .max(128)
        .refine(
          (mimeType) => recordingAudioContainer(mimeType) !== null,
          "audioMimeType must be audio/webm, audio/ogg, audio/mp4 or audio/aac",
        ),
      /**
       * How long ago the client started capturing, by its own monotonic
       * clock. The server cuts it to ten minutes.
       */
      startedMillisecondsAgo: z.number().int().min(0).max(86_400_000).optional(),
    })
    .strict(),
);
export type CreateCallRecordingRequest = z.infer<typeof CreateCallRecordingRequest>;

/**
 * Take a transcribed dictation into a chat: its text goes into the composer,
 * and the next message the person sends in that chat carries a reference to
 * the dictation's audio, which the chat's agent can fetch when tone or
 * pronunciation matters. A dictation is taken once; it is still deleted a
 * day after it was transcribed.
 */
export const TakeDictationRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ sessionId: z.string().uuid() }).strict(),
);
export type TakeDictationRequest = z.infer<typeof TakeDictationRequest>;

export const RecordingTranscriptVersionState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["queued", "processing", "complete", "failed"]),
);
export type RecordingTranscriptVersionState = z.infer<typeof RecordingTranscriptVersionState>;

export const RecordingSpeakerSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["confirmed", "suggested", "carried_over", "track"]),
);
export type RecordingSpeakerSource = z.infer<typeof RecordingSpeakerSource>;

/**
 * Who told the speakers apart in a version: the transcription provider, our
 * own diarizer, the tracks alone (microphone versus system audio), or nobody.
 */
export const RecordingDiarization = /* @__PURE__ */ defineSchema(() =>
  z.enum(["provider", "ours", "tracks", "none"]),
);
export type RecordingDiarization = z.infer<typeof RecordingDiarization>;

/**
 * Who tells speakers apart: `auto` uses the model's own diarization when it
 * has one and Opengeni's otherwise; `ours` always uses Opengeni's, for the
 * same speakers whatever the model.
 */
export const RecordingDiarizer = /* @__PURE__ */ defineSchema(() => z.enum(["auto", "ours"]));
export type RecordingDiarizer = z.infer<typeof RecordingDiarizer>;

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/u);
const externalRef = z.string().trim().min(1).max(512);
const jsonValue: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string().max(4096),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValue).max(100),
    z.record(z.string().max(128), jsonValue),
  ]),
);
/**
 * Product-owned metadata; Opengeni stores and filters on it but never
 * interprets it. One key is Opengeni's: `calendarEvent`, the calendar event
 * a recording was started for (`calendarEvent` on create), which it writes.
 */
const recordingMetadata = z
  .record(z.string().min(1).max(128), jsonValue)
  .refine((value) => JSON.stringify(value).length <= 16_384, "metadata is too large");

/** How to transcribe; every field is optional and falls back to workspace defaults. */
export const RecordingTranscriptionOptions = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      providerId: z.string().trim().min(1).max(128).optional(),
      model: z.string().trim().min(1).max(128).optional(),
      /** ISO 639-1 or 639-3 hint; omitted means detect. */
      language: z
        .string()
        .regex(/^[a-z]{2,3}$/u)
        .optional(),
      /** Upper bound on distinct speakers when the model diarizes. */
      maxSpeakers: z.number().int().min(1).max(32).optional(),
      /**
       * How many people speak, when known. Speaker detection then finds
       * exactly that many in a recording with one track; with several tracks
       * it is each track's upper bound.
       */
      speakers: z.number().int().min(1).max(32).optional(),
      /** Names and terms the model should recognize. */
      keyterms: z.array(z.string().trim().min(1).max(50)).max(100).optional(),
      /** Who tells speakers apart; defaults to the workspace's choice, else `auto`. */
      diarizer: RecordingDiarizer.optional(),
    })
    .strict(),
);
export type RecordingTranscriptionOptions = z.infer<typeof RecordingTranscriptionOptions>;

/**
 * How to transcribe, as asked for. A new recording that names no language
 * takes the workspace's meeting language; `null` detects it even then.
 */
export const RecordingTranscriptionRequest = /* @__PURE__ */ defineSchema(() =>
  RecordingTranscriptionOptions.extend({
    language: z
      .string()
      .regex(/^[a-z]{2,3}$/u)
      .nullable()
      .optional(),
  }).strict(),
);
export type RecordingTranscriptionRequest = z.infer<typeof RecordingTranscriptionRequest>;

/**
 * How long a workspace keeps meetings, in days after they were recorded.
 * Audio can go sooner than the transcript, never later.
 */
export const RecordingRetention = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      audioDays: z.number().int().min(0).max(36_500).optional(),
      transcriptDays: z.number().int().min(1).max(36_500).optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.audioDays === undefined ||
        value.transcriptDays === undefined ||
        value.audioDays <= value.transcriptDays,
      "audioDays can't be longer than transcriptDays",
    ),
);
export type RecordingRetention = z.infer<typeof RecordingRetention>;

const DAY_MILLISECONDS = 86_400_000;

/**
 * When retention deletes a meeting's audio and the meeting itself, counted
 * from when it was recorded. Null where nothing is set. The sweep runs every
 * few minutes, so deletion follows shortly after.
 */
export function recordingRetentionDates(
  retention: RecordingRetention | undefined,
  recordedAt: Date,
): { audio: Date | null; meeting: Date | null } {
  const at = (days: number | undefined) =>
    days === undefined ? null : new Date(recordedAt.getTime() + days * DAY_MILLISECONDS);
  return { audio: at(retention?.audioDays), meeting: at(retention?.transcriptDays) };
}

/**
 * A workspace's recording defaults. New recordings are Only me unless the
 * workspace says otherwise; products may always set visibility explicitly.
 */
export const WorkspaceRecordingSettings = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      defaultVisibility: RecordingVisibility.optional(),
      /** Provider and model new transcripts use when a request names none. */
      transcription: z
        .object({
          providerId: z.string().trim().min(1).max(128),
          model: z.string().trim().min(1).max(128),
        })
        .strict()
        .optional(),
      /** Who tells speakers apart in new transcripts. */
      diarizer: RecordingDiarizer.optional(),
      /**
       * The language new meetings are in, as an ISO 639-1 or 639-3 code,
       * when a recording names none. Unset detects it. A live transcript
       * hears only a few seconds at a time, so detecting can drift between
       * languages there; naming one keeps it steady.
       */
      language: z
        .string()
        .regex(/^[a-z]{2,3}$/u)
        .optional(),
      /**
       * Names and words every meeting transcript listens for, such as
       * people, products and trade terms. A recording's own keyterms come
       * first; together they are cut at the 100 a request takes. Models
       * without keyterm support ignore them.
       */
      keyterms: z.array(z.string().trim().min(1).max(50)).max(100).optional(),
      /**
       * Recognize people by voice. Off by default. While on, Opengeni keeps
       * each diarized speaker's voice vector with the transcript and
       * suggests who a speaker is from the voices of people who agreed to be
       * remembered. Turning it off forgets every remembered voice.
       */
      voiceprints: z.boolean().optional(),
      /**
       * Show a live transcript while recording, by default. Off by default.
       * While on, the recorder also streams each track to a live speech
       * model as it is captured, which the provider bills for the audio
       * streamed. The live text is a preview: the final transcript replaces
       * it when the recording is done.
       */
      liveTranscript: z.boolean().optional(),
      /**
       * Write a summary into each meeting's notes once its transcript is
       * ready. On when unset; `false` turns it off. An agent session writes
       * it, like any chat, and never replaces notes someone already saved.
       */
      autoSummary: z.boolean().optional(),
      /**
       * How long meetings are kept, in days after they were recorded. Unset
       * keeps them until someone deletes them. When `audioDays` passes, the
       * audio is deleted and the transcript stays (0 deletes it as soon as
       * the transcript is done); when `transcriptDays` passes, the whole
       * meeting is deleted.
       */
      retention: RecordingRetention.optional(),
    })
    .strict(),
);
export type WorkspaceRecordingSettings = z.infer<typeof WorkspaceRecordingSettings>;

/** Read a workspace's recording defaults leniently; a bad value means none. */
export function resolveWorkspaceRecordingSettings(settings: unknown): WorkspaceRecordingSettings {
  const value =
    settings !== null && typeof settings === "object"
      ? (settings as { recordings?: unknown }).recordings
      : undefined;
  return WorkspaceRecordingSettings.safeParse(value ?? {}).data ?? {};
}

/** One event on the owner's calendar, named by its provider's id. */
export const RecordingCalendarEventRef = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** The calendar it is on. */
      provider: z.enum(["google", "microsoft"]),
      id: z.string().trim().min(1).max(1024),
    })
    .strict(),
);
export type RecordingCalendarEventRef = z.infer<typeof RecordingCalendarEventRef>;
/** The calendar a meeting's event is on. */
export type RecordingCalendarProvider = RecordingCalendarEventRef["provider"];

export const CreateRecordingRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Client-generated id; creating the same id again returns the existing recording. */
      recordingId: z.string().uuid(),
      /**
       * meeting (the default) or dictation. A dictation is private and has one
       * microphone track; it is transcribed with the workspace's voice input
       * model, as text without speakers. Its `transcription` can name only the
       * `language` spoken; without one the language is detected.
       */
      purpose: RecordingCapturePurpose.optional(),
      /**
       * Leave it out unless the person gave one: Opengeni then names the
       * meeting from the owner's calendar event at the time, or else from
       * what was said once its notes are written.
       */
      title: z.string().trim().min(1).max(300).optional(),
      /**
       * How `title` was chosen: `person` (the default) when someone typed or
       * chose it, so nothing replaces it; `app` when your app guessed it,
       * such as "Zoom meeting", so a calendar event or a name from the
       * conversation replaces it.
       */
      titleSource: RecordingCreateTitleSource.optional(),
      visibility: RecordingVisibility.optional(),
      startedAt: z.string().datetime({ offset: true }).optional(),
      externalRef: externalRef.optional(),
      metadata: recordingMetadata.optional(),
      tracks: z
        .array(
          z
            .object({
              trackNumber: z
                .number()
                .int()
                .min(0)
                .max(RECORDING_MAX_TRACKS - 1),
              source: RecordingCaptureSource,
              mimeType: z
                .string()
                .trim()
                .min(1)
                .max(128)
                .refine(
                  (mimeType) => recordingAudioContainer(mimeType) !== null,
                  "mimeType must be audio/webm, audio/ogg, audio/mp4 or audio/aac",
                ),
            })
            .strict(),
        )
        .min(1)
        .max(RECORDING_MAX_TRACKS)
        .refine(
          (tracks) => new Set(tracks.map((track) => track.trackNumber)).size === tracks.length,
          "track numbers must be unique",
        ),
      transcription: RecordingTranscriptionRequest.optional(),
      /**
       * The person recording's name, as your app knows it. With computer or
       * tab audio beside the microphone, the microphone is theirs and is
       * named with this in the transcript, unless Opengeni already has a name
       * for them (their profile or membership label).
       */
      ownerName: z.string().trim().min(1).max(200).optional(),
      /**
       * The owner's calendar event the meeting is of, such as one from
       * `GET …/upcoming-meetings` that the person chose to join. Without a
       * title from the person, the meeting is named after that event; it is
       * kept in the recording's `metadata.calendarEvent`.
       */
      calendarEvent: RecordingCalendarEventRef.optional(),
      /**
       * The app the recorded call is in, when your app noticed it, such as
       * "Slack", "Zoom" or "Microsoft Teams"; leave it out for a browser,
       * which can join any service. A calendar event whose links all join
       * other services then never names the meeting. Opengeni keeps it with
       * the recording, apart from its `metadata`.
       */
      callApp: z.string().trim().min(1).max(100).optional(),
    })
    .strict(),
);
export type CreateRecordingRequest = z.infer<typeof CreateRecordingRequest>;

/**
 * An imported transcript's version carries this provider and model, so
 * clients and the server can tell a meeting imported as text (no audio, no
 * tracks) from a recorded one.
 */
export const RECORDING_IMPORT_PROVIDER_ID = "import";
export const RECORDING_IMPORT_MODEL = "text";
/** The most segments one imported transcript has. */
export const RECORDING_IMPORT_MAX_SEGMENTS = 20_000;
/** The most characters one imported segment has. */
export const RECORDING_IMPORT_MAX_SEGMENT_CHARACTERS = 10_000;
/** The most text, in UTF-8 bytes across every segment, one import takes. */
export const RECORDING_IMPORT_MAX_TEXT_BYTES = 2 * 1024 * 1024;
/**
 * How long a word takes to say, for the end of a last segment that gives
 * none: about 150 words a minute.
 */
export const RECORDING_IMPORT_MILLISECONDS_PER_WORD = 400;

/** Whether a transcript version is an imported text transcript rather than one made from audio. */
export function recordingTranscriptImported(
  version: { providerId: string; model: string } | null | undefined,
): boolean {
  return (
    version?.providerId === RECORDING_IMPORT_PROVIDER_ID && version.model === RECORDING_IMPORT_MODEL
  );
}

function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      // A surrogate pair is one four-byte character.
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

export const ImportRecordingTranscriptSegment = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** When the segment starts, in milliseconds from the meeting's start. */
      startMilliseconds: z.number().int().min(0).max(RECORDING_MAX_DURATION_MILLISECONDS),
      /**
       * When it ends. Without one it ends where the next segment starts; the
       * last one ends after about as long as its words take to say.
       */
      endMilliseconds: z.number().int().min(0).max(RECORDING_MAX_DURATION_MILLISECONDS).optional(),
      /** Who spoke it, by name. Segments with the same name are one speaker. */
      speaker: z.string().trim().min(1).max(200).optional(),
      text: z.string().trim().min(1).max(RECORDING_IMPORT_MAX_SEGMENT_CHARACTERS),
    })
    .strict()
    .refine(
      (segment) =>
        segment.endMilliseconds === undefined ||
        segment.endMilliseconds >= segment.startMilliseconds,
      { message: "endMilliseconds can't be before startMilliseconds", path: ["endMilliseconds"] },
    ),
);
export type ImportRecordingTranscriptSegment = z.infer<typeof ImportRecordingTranscriptSegment>;

/**
 * A meeting from a transcript that already exists, such as one exported from
 * another meeting tool. It has no audio: it is ready at once, and can't be
 * transcribed again.
 */
export const ImportRecordingTranscriptRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Client-generated id; importing the same id again returns the existing meeting. */
      recordingId: z.string().uuid().optional(),
      /** Without one the meeting is named after when it started, until its notes name it. */
      title: z.string().trim().min(1).max(300).optional(),
      /** When the meeting started; now when left out. */
      startedAt: z.string().datetime({ offset: true }).optional(),
      /** The workspace's default for new meetings when left out. */
      visibility: RecordingVisibility.optional(),
      externalRef: externalRef.optional(),
      metadata: recordingMetadata.optional(),
      /** The language spoken, as an ISO 639-1 or 639-3 code. */
      language: z
        .string()
        .regex(/^[a-z]{2,3}$/u)
        .optional(),
      segments: z
        .array(ImportRecordingTranscriptSegment)
        .min(1)
        .max(RECORDING_IMPORT_MAX_SEGMENTS)
        .refine(
          (segments) =>
            segments.reduce((sum, segment) => sum + utf8Bytes(segment.text), 0) <=
            RECORDING_IMPORT_MAX_TEXT_BYTES,
          "The transcript's text is larger than 2 MB, the most one import takes",
        ),
    })
    .strict(),
);
export type ImportRecordingTranscriptRequest = z.infer<typeof ImportRecordingTranscriptRequest>;

/** An imported segment with its end settled. */
export type ImportedRecordingTranscriptSegment = {
  startMilliseconds: number;
  endMilliseconds: number;
  speaker: string | null;
  text: string;
};

/**
 * An imported transcript's segments in start order (segments that start
 * together keep the order they were given), each with an end: its own, else
 * the next segment's start, else for the last one its start plus about as
 * long as its words take to say.
 */
export function importedRecordingTranscriptSegments(
  segments: readonly ImportRecordingTranscriptSegment[],
): ImportedRecordingTranscriptSegment[] {
  const ordered = segments
    .map((segment, given) => ({ segment, given }))
    .sort(
      (left, right) =>
        left.segment.startMilliseconds - right.segment.startMilliseconds ||
        left.given - right.given,
    )
    .map(({ segment }) => segment);
  return ordered.map((segment, index) => {
    const next = ordered[index + 1];
    const words = segment.text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
    const endMilliseconds =
      segment.endMilliseconds ??
      (next
        ? next.startMilliseconds
        : segment.startMilliseconds + Math.max(1, words) * RECORDING_IMPORT_MILLISECONDS_PER_WORD);
    return {
      startMilliseconds: segment.startMilliseconds,
      endMilliseconds,
      speaker: segment.speaker ?? null,
      text: segment.text,
    };
  });
}

/** A meeting on the caller's own calendar that starts soon, with the link that joins it. */
export const UpcomingMeeting = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The provider's event id; pass it back as `calendarEvent` when recording it. */
    id: z.string(),
    provider: z.enum(["google", "microsoft"]),
    /** The event's title; may be empty. */
    title: z.string(),
    /**
     * Private, personal or confidential. Show its title only to the caller,
     * and don't name a recording after it.
     */
    private: z.boolean(),
    startsAt: z.string(),
    endsAt: z.string(),
    /** An https link on Google Meet, Zoom, Microsoft Teams or Webex. */
    joinUrl: z.string(),
    /** The service the link joins, e.g. "Google Meet"; "Meeting" when unknown. */
    service: z.string(),
    /** The caller hasn't answered the invitation. */
    unanswered: z.boolean(),
    /** The calendar it was read from; `unread` names calendars the same way. */
    source: z.string().optional(),
  }),
);
export type UpcomingMeeting = z.infer<typeof UpcomingMeeting>;

/**
 * `GET /v1/workspaces/:workspaceId/upcoming-meetings`: the caller's meetings
 * with a join link that start in the next 20 minutes or started in the last 15,
 * soonest first. `calendar` is `none` when the caller has no calendar this
 * deployment can read (Google Calendar or Outlook, connected as themselves).
 */
export const UpcomingMeetingsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    calendar: z.enum(["connected", "none"]),
    /**
     * False when a calendar couldn't be read in time: the list may be
     * missing meetings, so a reminder already showing stays.
     */
    complete: z.boolean().optional(),
    /**
     * With `complete: false`, the calendars (each meeting's `source`) that
     * couldn't be read in time; the others' meetings are all listed. Absent:
     * any of them may be missing meetings.
     */
    unread: z.array(z.string()).optional(),
    meetings: z.array(UpcomingMeeting),
  }),
);
export type UpcomingMeetingsResponse = z.infer<typeof UpcomingMeetingsResponse>;

export const RecordingChunkDescriptor = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      chunkNumber: z.number().int().min(0).max(100_000),
      byteLength: z.number().int().positive().max(RECORDING_MAX_CHUNK_BYTES),
      sha256: sha256Hex,
      startMilliseconds: z.number().int().min(0).max(RECORDING_MAX_DURATION_MILLISECONDS),
      durationMilliseconds: z.number().int().min(0).max(RECORDING_MAX_DURATION_MILLISECONDS),
      /**
       * This chunk begins a new run: a new container (its header is in this
       * chunk) for audio, or the first frame after sharing started for a
       * call's frames. Readers then start decoding at the run that holds a
       * stretch instead of at the recording's first chunk. Sent only by call
       * recorders; the first chunk of a recording always begins a run.
       */
      startsRun: z.boolean().optional(),
    })
    .strict(),
);
export type RecordingChunkDescriptor = z.infer<typeof RecordingChunkDescriptor>;

/**
 * Why a device's uploads to storage keep failing, as the device saw it: sent
 * with its next reservation after a failed upload, and recorded with that
 * reservation's audit event so an operator can tell why audio stopped
 * arriving. Never shown to people.
 */
export const RecordingStorageFailure = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Uploads that failed in a row. */
      failures: z.number().int().min(1).max(1_000_000),
      /** When the first of them failed. */
      since: z.string().datetime({ offset: true }),
      /** When the last one failed. */
      at: z.string().datetime({ offset: true }),
      /** Storage's HTTP status, or null when nothing answered. */
      status: z.number().int().min(100).max(599).nullable(),
      /** The error as the device reported it, such as `TypeError: Load failed`. */
      error: z.string().max(300).nullable(),
    })
    .strict(),
);
export type RecordingStorageFailure = z.infer<typeof RecordingStorageFailure>;

/** Reserve chunks and get presigned URLs to PUT their bytes straight to storage. */
export const CreateRecordingUploadsRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      trackNumber: z
        .number()
        .int()
        .min(0)
        .max(RECORDING_MAX_TRACKS - 1),
      chunks: z.array(RecordingChunkDescriptor).min(1).max(RECORDING_UPLOAD_BATCH_MAX),
      /** This device's uploads to storage have been failing; for diagnosis only. */
      lastStorageFailure: RecordingStorageFailure.optional(),
    })
    .strict(),
);
export type CreateRecordingUploadsRequest = z.infer<typeof CreateRecordingUploadsRequest>;

export const RecordingChunkUpload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    chunkNumber: z.number().int(),
    /** Already stored; skip the PUT. */
    uploaded: z.boolean(),
    /** Presigned URL to PUT the chunk's bytes to; null when already stored. */
    url: z.string().nullable(),
    method: z.literal("PUT"),
    /** Headers the PUT must carry exactly. */
    headers: z.record(z.string(), z.string()),
    expiresAt: z.string().nullable(),
  }),
);
export type RecordingChunkUpload = z.infer<typeof RecordingChunkUpload>;

export const CreateRecordingUploadsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ uploads: z.array(RecordingChunkUpload) }),
);
export type CreateRecordingUploadsResponse = z.infer<typeof CreateRecordingUploadsResponse>;

/** Confirm chunks whose bytes were PUT; the server checks each object first. */
export const CompleteRecordingChunksRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      trackNumber: z
        .number()
        .int()
        .min(0)
        .max(RECORDING_MAX_TRACKS - 1),
      chunkNumbers: z
        .array(z.number().int().min(0).max(100_000))
        .min(1)
        .max(RECORDING_UPLOAD_BATCH_MAX),
    })
    .strict(),
);
export type CompleteRecordingChunksRequest = z.infer<typeof CompleteRecordingChunksRequest>;

export const CompleteRecordingChunksResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** Chunks now confirmed as stored. */
    uploaded: z.array(z.number().int()),
    /** Chunks whose bytes are not (fully) in storage yet; upload them again. */
    missing: z.array(z.number().int()),
    /**
     * Chunks of a call recording the server will never take (a frame that is
     * not a valid JPEG within limits, or stored bytes of the wrong size).
     * Their bytes were deleted; sending them again gets the same answer, so
     * the client gives them up as gaps. Always empty for other recordings,
     * and absent from servers that predate it.
     */
    refused: z.array(z.number().int()).optional(),
  }),
);
export type CompleteRecordingChunksResponse = z.infer<typeof CompleteRecordingChunksResponse>;

/** Capture is over: every listed chunk must be uploaded. Starts transcription. */
export const FinalizeRecordingRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      endedAt: z.string().datetime({ offset: true }).optional(),
      tracks: z
        .array(
          z
            .object({
              trackNumber: z
                .number()
                .int()
                .min(0)
                .max(RECORDING_MAX_TRACKS - 1),
              chunkCount: z.number().int().min(0).max(100_001),
            })
            .strict(),
        )
        .min(1)
        .max(RECORDING_MAX_TRACKS),
    })
    .strict(),
);
export type FinalizeRecordingRequest = z.infer<typeof FinalizeRecordingRequest>;

/** Timings are monotonic client measurements, not inputs to the recording pipeline. */
export const RecordingClientTimings = /* @__PURE__ */ defineSchema(() => {
  const duration = z
    .number()
    .min(0)
    .max(7 * 24 * 60 * 60 * 1_000);
  return z
    .object({
      purpose: RecordingCapturePurpose,
      stopToLastPutMs: duration.optional(),
      finalizeMs: duration.optional(),
      transcriptWaitMs: duration.optional(),
      stopToTranscriptMs: duration.optional(),
      stopToComposerMs: duration.optional(),
      /**
       * The microphone sent no sound at all up to Stop (it is muted, or the
       * system never connected it). Lets an empty transcript be told apart
       * from one where speech went unheard.
       */
      microphoneSilent: z.boolean().optional(),
    })
    .strict();
});
export type RecordingClientTimings = z.infer<typeof RecordingClientTimings>;

export const UpdateRecordingRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** A title given here is the person's, and nothing replaces it. */
      title: z.string().trim().min(1).max(300).optional(),
      visibility: RecordingVisibility.optional(),
      /**
       * Only the owner, for their Only me meeting: the other workspaces of the
       * organization where it also works, besides the one that stores it and
       * their Personal workspace. Null for every workspace they belong to.
       * Each must be a workspace the owner belongs to.
       */
      reachWorkspaceIds: z.array(z.string().uuid()).max(200).nullable().optional(),
      /**
       * Only the owner, sharing a meeting stored in their Personal workspace:
       * the team workspace of the organization to share it with (it implies
       * `visibility: "workspace"`). Its members can then open it there, read
       * only. With `visibility: "workspace"`, null or the storing workspace
       * shares it where it is stored.
       */
      sharedWorkspaceId: z.string().uuid().nullable().optional(),
      externalRef: externalRef.nullable().optional(),
      metadata: recordingMetadata.optional(),
    })
    .strict(),
);
export type UpdateRecordingRequest = z.infer<typeof UpdateRecordingRequest>;

/** Start a new transcript version over the recording's audio. */
export const CreateRecordingTranscriptRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      transcription: RecordingTranscriptionRequest.optional(),
    })
    .strict(),
);
export type CreateRecordingTranscriptRequest = z.infer<typeof CreateRecordingTranscriptRequest>;

/**
 * Name speakers in one version. An assignment names a label (a person from
 * the directory, or a plain name); a segment override moves one segment to
 * another label. Assigning two labels to one person merges them.
 */
export const UpdateRecordingSpeakersRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      assignments: z
        .array(
          z
            .object({
              label: z.string().min(1).max(128),
              personId: z.string().uuid().nullable().optional(),
              name: z.string().trim().min(1).max(200).nullable().optional(),
            })
            .strict(),
        )
        .max(64)
        .optional(),
      segmentOverrides: z
        .array(
          z
            .object({
              segmentIndex: z.number().int().min(0),
              label: z.string().min(1).max(128),
            })
            .strict(),
        )
        .max(500)
        .optional(),
      /**
       * Turn down a voice suggestion: the label loses its suggested name, and
       * that person is not suggested for this voice in this recording again.
       */
      rejectSuggestions: z
        .array(z.object({ label: z.string().min(1).max(128) }).strict())
        .max(64)
        .optional(),
    })
    .strict(),
);
export type UpdateRecordingSpeakersRequest = z.infer<typeof UpdateRecordingSpeakersRequest>;

/**
 * Agree to have a person's voice remembered. `self` is a member agreeing
 * for themselves; `attested` is someone confirming that a person outside
 * the workspace agreed. Members can only agree for themselves.
 */
export const RecordingVoiceprintConsent = /* @__PURE__ */ defineSchema(() =>
  z.enum(["self", "attested"]),
);
export type RecordingVoiceprintConsent = z.infer<typeof RecordingVoiceprintConsent>;

export const RememberRecordingPersonVoiceRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ consent: RecordingVoiceprintConsent }).strict(),
);
export type RememberRecordingPersonVoiceRequest = z.infer<
  typeof RememberRecordingPersonVoiceRequest
>;

/**
 * Correct the text of segments in one version. The version itself never
 * changes; edits are a layer on top. `text: null` reverts to the original.
 */
export const UpdateRecordingSegmentsRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      edits: z
        .array(
          z
            .object({
              segmentIndex: z.number().int().min(0),
              text: z.string().max(65_536).nullable(),
            })
            .strict(),
        )
        .min(1)
        .max(500),
    })
    .strict(),
);
export type UpdateRecordingSegmentsRequest = z.infer<typeof UpdateRecordingSegmentsRequest>;

export const CreateRecordingPersonRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Client-generated id; creating the same id again returns the existing person. */
      personId: z.string().uuid().optional(),
      displayName: z.string().trim().min(1).max(200),
      email: z.string().trim().email().max(320).optional(),
      memberSubjectId: z.string().min(1).max(1024).optional(),
      externalRef: externalRef.optional(),
    })
    .strict(),
);
export type CreateRecordingPersonRequest = z.infer<typeof CreateRecordingPersonRequest>;

/** A stretch of a recording one of its tracks has no audio for. */
export const RecordingUnrecordedStretch = /* @__PURE__ */ defineSchema(() =>
  z.object({
    startMilliseconds: z.number().int().min(0),
    /** Null when the stretch runs to the end of the recording. */
    endMilliseconds: z.number().int().min(0).nullable(),
  }),
);
export type RecordingUnrecordedStretch = z.infer<typeof RecordingUnrecordedStretch>;

export const RecordingTrack = /* @__PURE__ */ defineSchema(() =>
  z.object({
    trackNumber: z.number().int(),
    kind: RecordingTrackKind,
    source: RecordingTrackSource,
    mimeType: z.string(),
    chunkCount: z.number().int(),
    totalBytes: z.number().int(),
    durationMilliseconds: z.number().int(),
    /**
     * Stretches of the recording this track has no audio for, because its
     * source was lost (a microphone unplugged, tab sharing ended) or joined
     * late. Empty while the recording is being captured and when the track
     * covers all of it.
     */
    unrecorded: z.array(RecordingUnrecordedStretch),
    /** The worker has prepared one seekable file for this track. */
    playable: z.boolean(),
    /** A video track's picture, once its video is prepared; null otherwise. */
    video: z
      .object({
        width: z.number().int(),
        height: z.number().int(),
        frameCount: z.number().int(),
      })
      .nullable(),
    /** The live transcript streamed for this track, or null when none was. */
    live: z
      .object({
        providerId: z.string(),
        model: z.string(),
        /** Audio streamed to the live model so far. */
        streamedMilliseconds: z.number().int(),
        /** Estimated provider cost at list price, in US dollars. */
        costUsd: z.number().nullable(),
      })
      .nullable(),
    /**
     * Only when a call recording is created (or found again): the chunk
     * number its recorder continues from, one past the highest reserved, so
     * a reloaded page never reuses a number an earlier page took.
     */
    nextChunkNumber: z.number().int().min(0).optional(),
  }),
);
export type RecordingTrack = z.infer<typeof RecordingTrack>;

export const RecordingTranscriptVersion = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: z.string(),
    recordingId: z.string(),
    versionNumber: z.number().int(),
    providerId: z.string(),
    model: z.string(),
    options: RecordingTranscriptionOptions,
    state: RecordingTranscriptVersionState,
    isCurrent: z.boolean(),
    languages: z.array(z.string()),
    diarized: z.boolean(),
    diarization: RecordingDiarization.nullable(),
    audioMilliseconds: z.number().int(),
    segmentCount: z.number().int(),
    /** Estimated provider cost at list price, in US dollars. */
    costUsd: z.number().nullable(),
    requestedBySubjectId: z.string(),
    errorCode: z.string().nullable(),
    createdAt: z.string(),
    completedAt: z.string().nullable(),
  }),
);
export type RecordingTranscriptVersion = z.infer<typeof RecordingTranscriptVersion>;

export const Recording = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: z.string(),
    workspaceId: z.string(),
    ownerSubjectId: z.string(),
    visibility: RecordingVisibility,
    /**
     * An Only me meeting's other workspaces where it also works, besides the
     * one that stores it and its owner's Personal workspace; null for every
     * workspace the owner belongs to (meetings from before this list existed).
     * Shared meetings work only in their workspace and ignore it.
     */
    reachWorkspaceIds: z.array(z.string()).nullable().optional(),
    /**
     * A shared meeting stored in its owner's Personal workspace: the team
     * workspace it is shared with. Null when it is shared where it is stored,
     * or Only me. Absent from servers before sharing with a team existed.
     */
    sharedWorkspaceId: z.string().nullable().optional(),
    title: z.string(),
    /** Where the title came from. Absent from servers before it was added. */
    titleSource: RecordingTitleSource.optional(),
    purpose: RecordingPurpose,
    state: RecordingState,
    /**
     * Why the recording failed without a transcript: a browser recording's
     * video that could not be made, or a capture whose device stopped sending
     * audio and never came back (`capture_interrupted` when some audio
     * arrived, `no_audio_received` when none did).
     */
    errorCode: z.string().nullable(),
    startedAt: z.string(),
    captureEndedAt: z.string().nullable(),
    durationMilliseconds: z.number().int(),
    externalRef: z.string().nullable(),
    metadata: z.record(z.string(), z.unknown()),
    /**
     * When the audio was deleted, by the workspace's retention or by
     * `DELETE …/recordings/:recordingId/audio`; the transcript stays.
     */
    audioDeletedAt: z.string().nullable(),
    transcription: RecordingTranscriptionOptions,
    tracks: z.array(RecordingTrack),
    /** The current transcript version, or the newest one while none is complete. */
    transcript: RecordingTranscriptVersion.nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    /**
     * Set when the person's own Only me meeting is listed or opened in another
     * workspace of its organization than the one that stores it (`workspaceId`).
     */
    sourceWorkspace: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
  }),
);
export type Recording = z.infer<typeof Recording>;

/** A call's recording (CreateCallRecordingRequest), and its clock now by the server's clock. */
export const CreateCallRecordingResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    recording: Recording,
    /** The call clock's time when the server answered. */
    elapsedMilliseconds: z.number().int().min(0),
    /** This request created it; false when it was already there (another page of the call). */
    created: z.boolean(),
  }),
);
export type CreateCallRecordingResponse = z.infer<typeof CreateCallRecordingResponse>;

export const ListRecordingsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    recordings: z.array(Recording),
    /** Pass as `beforeStartedAt` and `beforeId` for the next page; null at the end. */
    nextBefore: z.object({ startedAt: z.string(), id: z.string() }).nullable(),
  }),
);
export type ListRecordingsResponse = z.infer<typeof ListRecordingsResponse>;

export const FinalizeRecordingResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ recording: Recording, transcript: RecordingTranscriptVersion }),
);
export type FinalizeRecordingResponse = z.infer<typeof FinalizeRecordingResponse>;

export const ListRecordingTranscriptVersionsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ versions: z.array(RecordingTranscriptVersion) }),
);
export type ListRecordingTranscriptVersionsResponse = z.infer<
  typeof ListRecordingTranscriptVersionsResponse
>;

export const RecordingPerson = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: z.string(),
    displayName: z.string(),
    memberSubjectId: z.string().nullable(),
    email: z.string().nullable(),
    externalRef: z.string().nullable(),
    createdAt: z.string(),
    /**
     * Whether this person's voice is remembered. `consent` is present once
     * they agreed; `learned` is false until a confirmed speaker taught it
     * their voice. The voice vectors themselves are never returned.
     */
    voice: z
      .object({
        consent: RecordingVoiceprintConsent,
        consentedAt: z.string(),
        learned: z.boolean(),
        updatedAt: z.string().nullable(),
      })
      .nullable(),
  }),
);
export type RecordingPerson = z.infer<typeof RecordingPerson>;

export const ListRecordingPeopleResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ people: z.array(RecordingPerson) }),
);
export type ListRecordingPeopleResponse = z.infer<typeof ListRecordingPeopleResponse>;

export const RecordingSpeaker = /* @__PURE__ */ defineSchema(() =>
  z.object({
    label: z.string(),
    /**
     * Resolved display name: the person's name or the plain name someone gave
     * the label, else its default (see defaultRecordingSpeakerName).
     */
    name: z.string(),
    personId: z.string().nullable(),
    /** How the label got its name; null when nobody named it and `name` is the default. */
    source: RecordingSpeakerSource.nullable(),
    confidence: z.number().nullable(),
  }),
);
export type RecordingSpeaker = z.infer<typeof RecordingSpeaker>;

const DIARIZED_SPEAKER_LABEL = /^(?:t\d+_)?speaker_(\d+)$/u;
const TRACK_SPEAKER_LABEL = /^track-(\d+)$/u;
const IMPORTED_SPEAKER_LABEL = /^imported:(\d+)$/u;

/** The label of an imported transcript's nth distinct speaker, counted from 1. */
export function recordingImportedSpeakerLabel(number: number): string {
  return `imported:${number}`;
}

/**
 * True when a recording's microphone is the person recording's: computer or
 * tab audio sits beside it, so the others in a call are on that track and
 * the microphone is mostly them (a finished transcript still tells apart
 * anyone in the room with them). A microphone alone (a phone, a room) may
 * hear several people.
 */
export function recordingMicrophoneIsOwner(
  tracks: readonly { source: RecordingTrackSource }[],
): boolean {
  return (
    tracks.some((track) => track.source === "microphone") &&
    tracks.some((track) => track.source === "system")
  );
}

/** What an unnamed speaker label stands for, for clients that word it in the reader's language. */
export type RecordingSpeakerDefault =
  | { kind: "speaker"; number: number }
  | { kind: "microphone" }
  | { kind: "system" }
  | { kind: "track"; number: number }
  | { kind: "label"; label: string };

/**
 * What a speaker label stands for until someone names it: the diarizer's
 * `speaker_1` (or `t0_speaker_1` in older versions) is speaker 2, and a
 * whole-track label such as `track-0` is that track's microphone, shared
 * audio or plain track number.
 */
export function recordingSpeakerDefault(
  label: string,
  tracks: readonly { trackNumber: number; source: RecordingTrackSource }[],
): RecordingSpeakerDefault {
  const diarized = DIARIZED_SPEAKER_LABEL.exec(label);
  if (diarized) return { kind: "speaker", number: Number(diarized[1]) + 1 };
  const imported = IMPORTED_SPEAKER_LABEL.exec(label);
  if (imported) return { kind: "speaker", number: Number(imported[1]) };
  const track = TRACK_SPEAKER_LABEL.exec(label);
  if (track) {
    const trackNumber = Number(track[1]);
    const source = tracks.find((candidate) => candidate.trackNumber === trackNumber)?.source;
    if (source === "microphone") return { kind: "microphone" };
    if (source === "system") return { kind: "system" };
    return { kind: "track", number: trackNumber + 1 };
  }
  return { kind: "label", label };
}

/**
 * The name a speaker label has until someone names it: "Speaker 2" for a
 * diarizer's `speaker_1` (or `t0_speaker_1` in older versions that diarized
 * several tracks), and the track's role for a whole-track label such as
 * `track-0`.
 * Servers and clients both use this, so the same voice reads the same
 * everywhere.
 */
export function defaultRecordingSpeakerName(
  label: string,
  tracks: readonly { trackNumber: number; source: RecordingTrackSource }[],
): string {
  const named = recordingSpeakerDefault(label, tracks);
  switch (named.kind) {
    case "speaker":
      return `Speaker ${named.number}`;
    case "microphone":
      return "Microphone";
    case "system":
      return "Shared audio";
    case "track":
      return `Track ${named.number}`;
    case "label":
      return named.label;
  }
}

export const UpdateRecordingSpeakersResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ speakers: z.array(RecordingSpeaker) }),
);
export type UpdateRecordingSpeakersResponse = z.infer<typeof UpdateRecordingSpeakersResponse>;

export const RecordingTranscriptSegment = /* @__PURE__ */ defineSchema(() =>
  z.object({
    index: z.number().int(),
    startMilliseconds: z.number().int(),
    endMilliseconds: z.number().int(),
    trackNumber: z.number().int().nullable(),
    /** Effective label after human edits; null when the model gave none. */
    speakerLabel: z.string().nullable(),
    /** Effective text after human edits. */
    text: z.string(),
    /** A person corrected this segment's text. */
    edited: z.boolean(),
  }),
);
export type RecordingTranscriptSegment = z.infer<typeof RecordingTranscriptSegment>;

export const UpdateRecordingSegmentsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ segments: z.array(RecordingTranscriptSegment) }),
);
export type UpdateRecordingSegmentsResponse = z.infer<typeof UpdateRecordingSegmentsResponse>;

export const RecordingTranscriptPage = /* @__PURE__ */ defineSchema(() =>
  z.object({
    version: RecordingTranscriptVersion,
    speakers: z.array(RecordingSpeaker),
    segments: z.array(RecordingTranscriptSegment),
    /** Pass as `after` to read the next page; null at the end. */
    nextAfter: z.number().int().nullable(),
  }),
);
export type RecordingTranscriptPage = z.infer<typeof RecordingTranscriptPage>;

/** A short-lived link to one track's prepared audio, for playback. */
export const RecordingTrackAudio = /* @__PURE__ */ defineSchema(() =>
  z.object({
    url: z.string(),
    expiresAt: z.string(),
    mimeType: z.string(),
    bytes: z.number().int(),
  }),
);
export type RecordingTrackAudio = z.infer<typeof RecordingTrackAudio>;

export const RecordingTranscriptionCapabilities = /* @__PURE__ */ defineSchema(() =>
  z.object({
    batch: z.boolean(),
    live: z.boolean(),
    diarization: z.boolean(),
    liveDiarization: z.boolean(),
    /** Transcribes several tracks in one call and keeps them apart. */
    multichannel: z.boolean(),
    maxSpeakers: z.number().int().nullable(),
    wordTimestamps: z.boolean(),
    /** ISO 639 codes the model supports; empty means it does not say. */
    languages: z.array(z.string()),
    languageDetection: z.boolean(),
    keyterms: z.boolean(),
    /** Provider-side matching against registered voices. */
    speakerLibrary: z.boolean(),
    maxDurationSeconds: z.number().nullable(),
    maxFileBytes: z.number().nullable(),
  }),
);
export type RecordingTranscriptionCapabilities = z.infer<typeof RecordingTranscriptionCapabilities>;

/**
 * Who pays for a speech-to-text model: the workspace's own provider key
 * (`workspace_key`), a subscription the workspace signed in to, which
 * Opengeni never charges (`workspace_subscription`), or an account the
 * deployment holds, charged in Opengeni credits where credit billing is on
 * (`deployment`).
 */
export const RecordingTranscriptionFunding = /* @__PURE__ */ defineSchema(() =>
  z.enum(["workspace_key", "workspace_subscription", "deployment"]),
);
export type RecordingTranscriptionFunding = z.infer<typeof RecordingTranscriptionFunding>;

/**
 * Why a transcription model is switched off when the reason is not setup:
 * `region_restricted` (EU-only workspace, no EU route: "Not supported in
 * EU"), or `unpriced` (a model the deployment pays for that has no credit
 * price while credits are billed, so it isn't served).
 */
export const RecordingTranscriptionUnavailableReason = /* @__PURE__ */ defineSchema(() =>
  z.enum([REGION_RESTRICTED, "unpriced"]),
);
export type RecordingTranscriptionUnavailableReason = z.infer<
  typeof RecordingTranscriptionUnavailableReason
>;

export const RecordingTranscriptionModel = /* @__PURE__ */ defineSchema(() =>
  z.object({
    providerId: z.string(),
    providerName: z.string(),
    model: z.string(),
    name: z.string(),
    /** The provider can serve this workspace now (its key, sign-in or account is set up). */
    available: z.boolean(),
    /**
     * Why `available` is false when the reason is not setup: `region_restricted`
     * when the workspace is EU-only and this provider has no EU route (show
     * "Not supported in EU"); `unpriced` when the deployment pays for it but
     * has no credit price for it while credits are billed.
     */
    unavailableReason: RecordingTranscriptionUnavailableReason.nullable().optional(),
    funding: RecordingTranscriptionFunding,
    capabilities: RecordingTranscriptionCapabilities,
    /**
     * What an audio hour costs this workspace in USD: the list price on its
     * own key, or the credits charged for a deployment's model. Null when it
     * pays nothing per hour (a subscription, or a model the deployment covers)
     * or the price is unknown.
     */
    usdPerHour: z.number().nullable(),
    /**
     * Transcribing with it is charged in credits, so a payer without credits
     * is refused. Absent from older servers, which tell it by `usdPerHour`.
     */
    chargedInCredits: z.boolean().optional(),
  }),
);
export type RecordingTranscriptionModel = z.infer<typeof RecordingTranscriptionModel>;

export const ListRecordingModelsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** Every speech-to-text model the deployment offers, for any use. */
    models: z.array(RecordingTranscriptionModel),
    /** The model new meeting transcripts use when a request names none. */
    default: z.object({ providerId: z.string(), model: z.string() }),
    /**
     * The model dictation tries first; null when none is set, which tries
     * the deployment's providers in order.
     */
    dictationDefault: z.object({ providerId: z.string(), model: z.string() }).nullable(),
    /** The deployment uses one model for everything; workspaces cannot pick. */
    pinned: z.boolean(),
    /**
     * The language this workspace's meetings are transcribed in unless a
     * recording names another; null detects it. Absent from older servers.
     */
    language: z.string().nullable().optional(),
    /**
     * Whether this workspace's recorders start with the live transcript on
     * (its `recordings.liveTranscript` setting). Absent from older servers.
     */
    liveTranscript: z.boolean().optional(),
  }),
);
export type ListRecordingModelsResponse = z.infer<typeof ListRecordingModelsResponse>;

/**
 * The wire protocols a live transcription session can speak. Clients connect
 * to the provider directly with a short-lived grant from the API, so the
 * workspace's provider key never leaves the server.
 *
 * `elevenlabs.scribe_realtime`: JSON over WebSocket. The client sends
 * `{"message_type":"input_audio_chunk","audio_base_64":…,"commit":false,"sample_rate":…}`
 * with little-endian 16-bit mono PCM; the provider answers with
 * `partial_transcript` and `committed_transcript_with_timestamps` messages.
 *
 * `openai.realtime`: an OpenAI Realtime transcription session (OpenAI or
 * Azure OpenAI), already configured. `token` is a short-lived client secret,
 * sent as `Authorization: Bearer <token>`. A browser posts its WebRTC offer
 * (`application/sdp`) to `webrtcUrl`, sends the track's audio as media and
 * reads events on a data channel named `oai-events`. A client that can set
 * headers on a WebSocket (React Native) opens `url` instead and sends
 * `{"type":"input_audio_buffer.append","audio":…}` with base64 PCM at
 * `audio.sampleRate`. Either way the provider answers with
 * `input_audio_buffer.speech_started`/`speech_stopped` (with `audio_start_ms`
 * and `audio_end_ms`) and
 * `conversation.item.input_audio_transcription.delta`/`completed` events.
 *
 * `aws.transcribe_streaming`: Amazon Transcribe's streaming WebSocket API.
 * `url` is presigned (AWS Signature Version 4, valid for a minute to
 * connect). Messages are binary AWS event-stream frames: the client sends
 * `AudioEvent`s whose payload is PCM at `audio.sampleRate`, and an empty one
 * to finish; the provider answers with `TranscriptEvent`s whose JSON results
 * are partial (`IsPartial`) or final, timed in seconds from the stream's
 * start, and with `exception` messages.
 */
export const RecordingLiveProtocol = /* @__PURE__ */ defineSchema(() =>
  z.enum(["elevenlabs.scribe_realtime", "openai.realtime", "aws.transcribe_streaming"]),
);
export type RecordingLiveProtocol = z.infer<typeof RecordingLiveProtocol>;

/** Ask for a live transcription session for one track of a recording being captured. */
export const CreateRecordingLiveSessionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      trackNumber: z
        .number()
        .int()
        .min(0)
        .max(RECORDING_MAX_TRACKS - 1),
      /** A live model; defaults to the deployment's live model. */
      providerId: z.string().trim().min(1).max(128).optional(),
      model: z.string().trim().min(1).max(128).optional(),
    })
    .strict(),
);
export type CreateRecordingLiveSessionRequest = z.infer<typeof CreateRecordingLiveSessionRequest>;

/**
 * A grant to stream one track to a live model. Connect before `expiresAt`,
 * and ask for a new session to reconnect. For `elevenlabs.scribe_realtime`,
 * `url` carries the single-use credential and the audio format, and for
 * `aws.transcribe_streaming` its short-lived presigned signature; for `openai.realtime`,
 * the credential is `token` (see {@link RecordingLiveProtocol}).
 */
export const RecordingLiveSession = /* @__PURE__ */ defineSchema(() =>
  z.object({
    providerId: z.string(),
    model: z.string(),
    protocol: RecordingLiveProtocol,
    url: z.string(),
    /** A short-lived client secret, for protocols that take it in a header. */
    token: z.string().optional(),
    /** Where a browser posts its WebRTC offer, for protocols that offer WebRTC. */
    webrtcUrl: z.string().optional(),
    audio: z.object({ encoding: z.literal("pcm_s16le"), sampleRate: z.number().int() }),
    expiresAt: z.string(),
  }),
);
export type RecordingLiveSession = z.infer<typeof RecordingLiveSession>;

/**
 * A finished stretch of live text on one track. Times are from the start of
 * the recording. Live segments are a preview: they are removed once the
 * recording's first transcript is ready.
 */
export const RecordingLiveSegment = /* @__PURE__ */ defineSchema(() =>
  z.object({
    trackNumber: z.number().int(),
    /** The recorder's own counter for the track, starting at 0. */
    segmentNumber: z.number().int(),
    startMilliseconds: z.number().int(),
    endMilliseconds: z.number().int(),
    text: z.string(),
    /** Order across tracks; pass the last one seen as `after`. */
    sequence: z.number().int(),
  }),
);
export type RecordingLiveSegment = z.infer<typeof RecordingLiveSegment>;

/**
 * Save finished live text for one track. Sending a segment number again
 * keeps the first copy, so a recorder can retry freely.
 */
export const AppendRecordingLiveSegmentsRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      trackNumber: z
        .number()
        .int()
        .min(0)
        .max(RECORDING_MAX_TRACKS - 1),
      /** All audio streamed for this track so far, for the cost estimate. */
      streamedMilliseconds: z.number().int().min(0).max(RECORDING_MAX_DURATION_MILLISECONDS),
      segments: z
        .array(
          z
            .object({
              segmentNumber: z.number().int().min(0).max(1_000_000),
              startMilliseconds: z.number().int().min(0).max(RECORDING_MAX_DURATION_MILLISECONDS),
              endMilliseconds: z.number().int().min(0).max(RECORDING_MAX_DURATION_MILLISECONDS),
              text: z.string().max(16_384),
            })
            .strict()
            .refine((segment) => segment.endMilliseconds >= segment.startMilliseconds, {
              message: "endMilliseconds is before startMilliseconds",
            }),
        )
        .max(100),
    })
    .strict(),
);
export type AppendRecordingLiveSegmentsRequest = z.infer<typeof AppendRecordingLiveSegmentsRequest>;

export const ListRecordingLiveSegmentsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    segments: z.array(RecordingLiveSegment),
    /** Pass as `after` for newer segments; the same value when there are none yet. */
    after: z.number().int(),
    /** A transcript is ready, so the live preview is over and its segments are gone. */
    ended: z.boolean(),
  }),
);
export type ListRecordingLiveSegmentsResponse = z.infer<typeof ListRecordingLiveSegmentsResponse>;

/**
 * A meeting's two Markdown documents. `notepad` is what people jot down
 * while it is recorded; `notes` is the written-up summary, decisions and
 * action items, by a person or an agent, afterwards.
 */
export const RECORDING_NOTE_KINDS = ["notepad", "notes"] as const;
export const RecordingNoteKind = /* @__PURE__ */ defineSchema(() => z.enum(RECORDING_NOTE_KINDS));
export type RecordingNoteKind = z.infer<typeof RecordingNoteKind>;

/** Notes can hold about 50 pages of text. */
export const RECORDING_NOTE_MAX_BYTES = 262_144;

export const RecordingNote = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: RecordingNoteKind,
    /** Markdown. */
    body: z.string(),
    /** Goes up by one with every save; send it back as `expectedRevision`. */
    revision: z.number().int().min(1),
    updatedAt: z.string(),
    updatedBy: z.object({
      subjectId: z.string(),
      /** The chat whose agent saved it, when an agent did. */
      sessionId: z.string().uuid().nullable(),
    }),
  }),
);
export type RecordingNote = z.infer<typeof RecordingNote>;

/**
 * The built-in summary chat that writes a meeting's `notes`: still writing,
 * finished (it may have found nothing worth noting) or failed.
 */
export const RECORDING_NOTES_CHAT_STATES = ["writing", "finished", "failed"] as const;

/** What writes a meeting's notes automatically, for the meeting's page. */
export const RecordingNotesSummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The workspace writes notes once a transcript is ready (`autoSummary` not turned off). */
    automatic: z.boolean(),
    /** The newest built-in summary chat of this meeting you can see; null before one starts. */
    chat: z
      .object({
        sessionId: z.string().uuid(),
        state: z.enum(RECORDING_NOTES_CHAT_STATES),
        startedAt: z.string(),
      })
      .nullable(),
  }),
);
export type RecordingNotesSummary = z.infer<typeof RecordingNotesSummary>;

export const ListRecordingNotesResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The notes saved so far; a kind nobody has written yet is absent. */
    notes: z.array(RecordingNote),
    /** The built-in summary's progress. Absent from servers older than this field. */
    summary: RecordingNotesSummary.optional(),
  }),
);
export type ListRecordingNotesResponse = z.infer<typeof ListRecordingNotesResponse>;

/**
 * Replace one of a meeting's notes. With `expectedRevision`, the save is
 * refused (409 `notes_changed`) when someone saved a newer revision first;
 * 0 means "nobody has written it yet". Without it, the save always wins.
 */
export const SaveRecordingNoteRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      body: z
        .string()
        .refine((body) => new TextEncoder().encode(body).length <= RECORDING_NOTE_MAX_BYTES, {
          message: `Notes can be at most ${RECORDING_NOTE_MAX_BYTES} bytes`,
        }),
      expectedRevision: z.number().int().min(0).optional(),
    })
    .strict(),
);
export type SaveRecordingNoteRequest = z.infer<typeof SaveRecordingNoteRequest>;

/**
 * Images pinned to a moment of a meeting (docs/recordings.md, "Images"): a
 * photo from a phone's camera, a screenshot of the window someone was looking
 * at, or a picture added afterwards. Each image is stored once, uploaded
 * straight to storage like audio, and follows the meeting's sharing and
 * deletion.
 */
export const RECORDING_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
/** The most images one meeting can hold. */
export const RECORDING_IMAGES_MAX = 500;
/** Images are kept as JPEG, PNG or WebP, which every app and browser shows. */
export const RECORDING_IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const RecordingImageMimeType = /* @__PURE__ */ defineSchema(() =>
  z.enum(RECORDING_IMAGE_MIME_TYPES),
);
export type RecordingImageMimeType = z.infer<typeof RecordingImageMimeType>;
/** Most characters of a screenshot's window text kept with it. */
export const RECORDING_IMAGE_TEXT_MAX_CHARS = 32_000;

/** Where an image came from: a camera, a window's screenshot, or a file added. */
export const RecordingImageSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["camera", "screenshot", "upload"]),
);
export type RecordingImageSource = z.infer<typeof RecordingImageSource>;

/** What a screenshot shows besides its picture: the app, its window and the window's text. */
export const RecordingImageContext = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** The app's name as the system shows it, e.g. "Safari". */
      app: z.string().trim().min(1).max(200).optional(),
      /** The window's title. */
      title: z.string().max(1_000).optional(),
      /** Text read from the window, including parts scrolled out of view. */
      text: z.string().max(RECORDING_IMAGE_TEXT_MAX_CHARS).optional(),
      /** Not all of the window's text was kept. */
      textTruncated: z.boolean().optional(),
      /** The page's address, when the window was a web browser's. */
      url: z.string().url().max(4_096).optional(),
    })
    .strict(),
);
export type RecordingImageContext = z.infer<typeof RecordingImageContext>;

/**
 * Add an image to a meeting. `imageId` is chosen by the device, so sending
 * the same request again (after a lost connection) returns the same image.
 * The response carries a presigned URL to PUT the bytes to; then confirm
 * with `POST …/images/{imageId}/complete`.
 */
export const CreateRecordingImageRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      imageId: z.string().uuid(),
      /**
       * Where in the recording the image belongs, in milliseconds of recorded
       * time: paused time doesn't count, so it lines up with the transcript.
       */
      positionMilliseconds: z.number().int().min(0).max(RECORDING_MAX_DURATION_MILLISECONDS),
      /** When the image was taken; now when absent. */
      capturedAt: z.string().datetime({ offset: true }).optional(),
      source: RecordingImageSource,
      mimeType: RecordingImageMimeType,
      byteLength: z.number().int().positive().max(RECORDING_IMAGE_MAX_BYTES),
      sha256: sha256Hex,
      width: z.number().int().positive().max(100_000).optional(),
      height: z.number().int().positive().max(100_000).optional(),
      context: RecordingImageContext.optional(),
    })
    .strict(),
);
export type CreateRecordingImageRequest = z.infer<typeof CreateRecordingImageRequest>;

export const RecordingImage = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: z.string().uuid(),
    positionMilliseconds: z.number().int(),
    capturedAt: z.string(),
    source: RecordingImageSource,
    mimeType: RecordingImageMimeType,
    byteLength: z.number().int(),
    width: z.number().int().nullable(),
    height: z.number().int().nullable(),
    context: RecordingImageContext.nullable(),
    /** `pending` until its bytes are uploaded and confirmed; lists show only `uploaded` ones. */
    state: z.enum(["pending", "uploaded"]),
    createdBy: z.string(),
    createdAt: z.string(),
    /** A short-lived link to the image's bytes; null while it is pending. */
    url: z.string().nullable(),
    urlExpiresAt: z.string().nullable(),
  }),
);
export type RecordingImage = z.infer<typeof RecordingImage>;

export const CreateRecordingImageResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    image: RecordingImage,
    /** Where to PUT the bytes; `uploaded` when they are already stored. */
    upload: RecordingChunkUpload.omit({ chunkNumber: true }),
  }),
);
export type CreateRecordingImageResponse = z.infer<typeof CreateRecordingImageResponse>;

export const RecordingImageResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ image: RecordingImage }),
);
export type RecordingImageResponse = z.infer<typeof RecordingImageResponse>;

export const ListRecordingImagesResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The meeting's uploaded images, in the order they appear in the recording. */
    images: z.array(RecordingImage),
  }),
);
export type ListRecordingImagesResponse = z.infer<typeof ListRecordingImagesResponse>;

export const RECORDING_EVENT_TYPES = [
  "recording.started",
  "recording.finished",
  "recording.transcript.ready",
  "recording.transcript.failed",
  "recording.transcript.current_changed",
  "recording.speakers.updated",
  "recording.notes.updated",
  "recording.images.updated",
  "recording.deleted",
] as const;
export type RecordingEventType = (typeof RECORDING_EVENT_TYPES)[number];

/**
 * The `data` of a recording webhook event. Events carry ids, states and
 * numbers only, never a title, audio or transcript text, so a receiver reads
 * the recording through the API with its own authority.
 *
 * It names every key a recording event's data can carry: the database
 * writes events only through this type, and "This workspace" event triggers
 * refuse a condition on any other `data` field, since it could never match.
 */
export type RecordingEventData = {
  recordingId: string;
  ownerSubjectId: string;
  visibility: RecordingVisibility;
  externalRef: string | null;
  purpose: RecordingPurpose;
  /** `deleting` on `recording.deleted`. */
  state: RecordingState | "deleting";
  /** `recording.started`: when it started and how many tracks it records. */
  startedAt?: string;
  trackCount?: number;
  durationMilliseconds?: number;
  /** `recording.finished`: null, with `interrupted`, when no audio reached the server. */
  versionId?: string | null;
  interrupted?: boolean;
  versionNumber?: number;
  providerId?: string;
  model?: string;
  segmentCount?: number;
  languages?: string[];
  errorCode?: string | null;
  previousVersionId?: string | null;
  /** `recording.notes.updated`: which notes, their new revision, and the chat whose agent saved them. */
  noteKind?: RecordingNoteKind;
  noteRevision?: number;
  sessionId?: string | null;
  /** `recording.images.updated`: the image added or removed, and how many the meeting now has. */
  imageId?: string;
  imageChange?: "added" | "removed";
  imageCount?: number;
};

/** Limits of durable (chunked, resumable) dictation, advertised in client config. */
export const ClientResumableVoiceInputConfig = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      maxDurationSeconds: primitives.positiveInteger.max(8 * 60 * 60),
      maxSizeBytes: primitives.positiveInteger.max(512 * 1024 * 1024),
      maxChunkSizeBytes: primitives.positiveInteger.max(25 * 1024 * 1024),
      providerSegmentSeconds: z.number().int().positive().max(600),
    })
    .strict(),
);
export type ClientResumableVoiceInputConfig = z.infer<typeof ClientResumableVoiceInputConfig>;

/** Audio is sent to a transcription provider in segments of at most this length. */
export const TRANSCRIPTION_PROVIDER_SEGMENT_SECONDS = 50;
