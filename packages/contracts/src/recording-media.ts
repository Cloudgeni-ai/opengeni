/**
 * The chat agent's view of voice-call and dictation recordings: two tools
 * that fetch exact stretches of a recording, and the short lines that tell
 * the agent such recordings exist. The agent pulls media only when it decides
 * it matters; a hand-off or a dictated message never carries media itself.
 */

import { resolveWorkspaceRecordingSettings } from "./recordings";

/** Audio of a recording from one time to another, for models that take audio input. */
export const RECORDING_AUDIO_TOOL_NAME = "recording_audio" as const;
/**
 * SDK file names survive both inline history and retained receipts, but
 * disappear when Responses gets input_audio. Version the excerpt here, at
 * creation, so adding an audio route never expands an older omitted file.
 * Not an authority check: only the built-in tool may create these blocks.
 */
export const RECORDING_AUDIO_V2_FILENAMES = {
  "audio/mpeg": "recording-excerpt-v2.mp3",
  "audio/wav": "recording-excerpt-v2.wav",
} as const;
/** Frames of a recording at one moment, or every n seconds across a stretch. */
export const RECORDING_FRAMES_TOOL_NAME = "recording_frames" as const;
export const RECORDING_MEDIA_TOOL_NAMES = [
  RECORDING_AUDIO_TOOL_NAME,
  RECORDING_FRAMES_TOOL_NAME,
] as const;
export type RecordingMediaToolName = (typeof RECORDING_MEDIA_TOOL_NAMES)[number];

export function isRecordingMediaToolName(name: string): name is RecordingMediaToolName {
  return (RECORDING_MEDIA_TOOL_NAMES as readonly string[]).includes(name);
}

/** The longest stretch one `recording_audio` call returns. */
export const RECORDING_AUDIO_MAX_MILLISECONDS = 2 * 60 * 1_000;
/** The most frames one `recording_frames` call returns. */
export const RECORDING_FRAMES_MAX_COUNT = 8;
/** The shortest spacing between frames across a stretch; calls sample about one frame a second. */
export const RECORDING_FRAMES_MIN_INTERVAL_MILLISECONDS = 1_000;
/** A frame within this distance of the asked moment counts as that moment. */
export const RECORDING_FRAME_MATCH_MILLISECONDS = 2_000;
/**
 * Call capture skips a frame that looks the same as the last one it uploaded,
 * but uploads one at least this often while sharing. A frame therefore stands
 * for every moment until the next uploaded frame when the two are at most
 * this (plus the match window) apart and no frame between them was lost.
 */
export const RECORDING_FRAME_KEEPALIVE_MILLISECONDS = 10_000;

const DAY_MILLISECONDS = 86_400_000;

/**
 * What a workspace's recording retention allows for voice-call media and
 * the excerpts the chat's agent fetches, from `recordings.retention.audioDays`:
 * 0 keeps no audio, so calls record no media, the tools are not offered and
 * no message names a recording; N days keeps each excerpt N days after it
 * was fetched; unset keeps excerpts with the chat until it is deleted. Call
 * recordings themselves last a day, which is never longer than N.
 */
export type RecordingMediaRetention = {
  record: boolean;
  /** How long a fetched excerpt is kept; null keeps it with the chat. */
  excerptRetentionMilliseconds: number | null;
};

export function recordingMediaRetention(workspaceSettings: unknown): RecordingMediaRetention {
  const audioDays = resolveWorkspaceRecordingSettings(workspaceSettings).retention?.audioDays;
  if (audioDays === undefined) return { record: true, excerptRetentionMilliseconds: null };
  if (audioDays === 0) return { record: false, excerptRetentionMilliseconds: null };
  return { record: true, excerptRetentionMilliseconds: audioDays * DAY_MILLISECONDS };
}

/**
 * Input tokens per minute of audio, as measured on the OpenAI API (about 20
 * per second; OpenAI documents about 10 per second for its older audio
 * models). Used only to state costs to the agent.
 */
export const RECORDING_AUDIO_TOKENS_PER_MINUTE = 1_200;
/**
 * Input tokens for one frame of up to 1280x720 on typical vision models:
 * about 1,100 on OpenAI's tile rule, about 1,230 on Claude (width x height /
 * 750), and fewer on Gemini. Used only to state costs to the agent.
 */
export const RECORDING_FRAME_TOKENS = 1_100;

/** Tokens a stretch of audio costs as model input, rounded up to the next 50. */
export function recordingAudioTokens(milliseconds: number): number {
  return Math.ceil(((milliseconds / 60_000) * RECORDING_AUDIO_TOKENS_PER_MINUTE) / 50) * 50;
}

/** `m:ss`, or `h:mm:ss` from an hour, of a call-clock offset. */
export function formatRecordingClock(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1_000));
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  const ss = String(seconds).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${ss}`
    : `${String(minutes).padStart(2, "0")}:${ss}`;
}

/**
 * A call-clock time the agent wrote: `m:ss`, `mm:ss`, `h:mm:ss`, each with
 * optional tenths, or plain seconds (`95`, `95.5`). Null when it is neither.
 */
export function parseRecordingClock(value: string): number | null {
  const text = value.trim();
  const seconds = /^(\d{1,6})(?:\.(\d{1,3}))?$/.exec(text);
  if (seconds) return Number(seconds[1]) * 1_000 + fractionMilliseconds(seconds[2]);
  const clock = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(text);
  if (!clock) return null;
  const minutes = Number(clock[2]);
  const secs = Number(clock[3]);
  if (secs >= 60 || (clock[1] !== undefined && minutes >= 60)) return null;
  return (
    (Number(clock[1] ?? 0) * 3_600 + minutes * 60 + secs) * 1_000 + fractionMilliseconds(clock[4])
  );
}

function fractionMilliseconds(digits: string | undefined): number {
  return digits ? Math.round(Number(`0.${digits}`) * 1_000) : 0;
}

/**
 * Which recording tools a turn offers, decided from the session model's
 * declared input and the route's evidence (see the tools' docs). Neither is
 * offered without the chat's search router: they are reached by exact name
 * through `tool_invoke` and never listed.
 */
export type RecordingMediaToolOffer = {
  audio: boolean;
  frames: boolean;
};

export function recordingMediaToolsOffered(
  offer: RecordingMediaToolOffer,
): RecordingMediaToolName[] {
  return [
    ...(offer.audio ? [RECORDING_AUDIO_TOOL_NAME] : []),
    ...(offer.frames ? [RECORDING_FRAMES_TOOL_NAME] : []),
  ];
}

/** The tools named at the end of a reference line, so it stands on its own. */
function referenceToolsClause(
  tools: readonly RecordingMediaToolName[],
  only?: RecordingMediaToolName,
): string {
  const named = only ? tools.filter((tool) => tool === only) : tools;
  return named.length === 0 ? "" : `; fetch stretches with ${named.join(" or ")}`;
}

/** The start of the once-per-chat notice; finding it in history means it was already given. */
export const RECORDING_MEDIA_NOTICE_MARKER = "[Opengeni recordings]";
/** The start of a line that names the recording a hand-off or dictated message belongs to. */
export const RECORDING_REFERENCE_MARKER = "[Opengeni recording reference]";

/**
 * The one line that tells the agent, once per chat, that it can fetch media
 * from the recordings referenced in this chat. It names, and describes, only
 * the tools given: a model without audio input is never told about sound or
 * dictations, and one given only the audio tool is never told about frames.
 */
export function recordingMediaNotice(tools: readonly RecordingMediaToolName[]): string {
  const names = tools.join(" and ");
  const audio = tools.includes(RECORDING_AUDIO_TOOL_NAME);
  const frames = tools.includes(RECORDING_FRAMES_TOOL_NAME);
  const kept = audio
    ? "Voice calls and dictated messages in this chat are kept as short-lived recordings."
    : "Voice calls in this chat keep short-lived frames of what the caller showed.";
  const matters = audio && frames ? "sound or picture" : audio ? "sound" : "picture";
  return (
    `${RECORDING_MEDIA_NOTICE_MARKER} ${kept} ` +
    `When the exact ${matters} matters, fetch only the stretch you need with ${names}: ` +
    "call the one you need by exact name through tool_invoke where you have it, otherwise load it once with tool_search by name. " +
    "Pass the recording id and the times given with it (they are accurate to a few seconds, so leave a little margin); " +
    "each tool states its cost and limits."
  );
}

/**
 * The tools a new notice must name: none when earlier history already names
 * every offered tool, otherwise every offered tool. `earlierTexts` are the
 * texts of items sent before this turn, so a retry decides the same way.
 */
export function recordingMediaNoticeNeeded(
  offered: readonly RecordingMediaToolName[],
  earlierTexts: Iterable<string>,
): boolean {
  if (offered.length === 0) return false;
  const named = new Set<RecordingMediaToolName>();
  for (const text of earlierTexts) {
    let index = text.indexOf(RECORDING_MEDIA_NOTICE_MARKER);
    while (index !== -1) {
      const end = text.indexOf("\n", index);
      const line = text.slice(index, end === -1 ? undefined : end);
      for (const tool of RECORDING_MEDIA_TOOL_NAMES) if (line.includes(tool)) named.add(tool);
      index = text.indexOf(RECORDING_MEDIA_NOTICE_MARKER, index + 1);
    }
  }
  return offered.some((tool) => !named.has(tool));
}

/** The per-turn line naming the call recording a voice hand-off belongs to. */
export function callRecordingReferenceLine(input: {
  recordingId: string;
  /** Where the hand-off fell on the call's clock, as the caller's client stamped it; null when it did not. */
  atMilliseconds: number | null;
  framesRecorded: boolean;
  tools: readonly RecordingMediaToolName[];
}): string {
  return (
    (input.atMilliseconds === null
      ? `${RECORDING_REFERENCE_MARKER} This hand-off came from voice call recording ${input.recordingId}`
      : `${RECORDING_REFERENCE_MARKER} This hand-off came ${formatRecordingClock(input.atMilliseconds)} into voice call recording ${input.recordingId}`) +
    (input.framesRecorded ? ", which has frames of what the caller showed" : "") +
    "; times in the hand-off are on the call's clock" +
    referenceToolsClause(input.tools) +
    "."
  );
}

/** The per-turn line naming the dictations a message was spoken as. */
export function dictationReferenceLine(
  dictations: ReadonlyArray<{ recordingId: string; durationMilliseconds: number }>,
  tools: readonly RecordingMediaToolName[],
): string {
  const items = dictations.map(
    (dictation) =>
      `${dictation.recordingId} (${formatRecordingClock(dictation.durationMilliseconds)})`,
  );
  return (
    `${RECORDING_REFERENCE_MARKER} The person dictated this message and may have edited the text before sending, so the recording is what they actually said. ` +
    `Dictation recording${items.length === 1 ? "" : "s"}: ${items.join(", ")}` +
    referenceToolsClause(tools, RECORDING_AUDIO_TOOL_NAME) +
    "."
  );
}

/** The most dictations one message names. */
export const MESSAGE_DICTATIONS_MAX = 8;

/**
 * Turn metadata key for the dictations a message was spoken as: the ids its
 * sender's composer took into the chat for exactly this message, frozen when
 * the message is accepted. Only these are referenced for the agent.
 */
export const MESSAGE_DICTATIONS_METADATA_KEY = "dictationRecordingIds" as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The dictation ids a message named, from its turn's metadata: distinct, in order, at most the max. */
export function messageDictationIds(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== "object") return [];
  const value = (metadata as Record<string, unknown>)[MESSAGE_DICTATIONS_METADATA_KEY];
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const id of value) {
    if (typeof id !== "string" || !UUID_PATTERN.test(id)) continue;
    const normalized = id.toLowerCase();
    if (!ids.includes(normalized)) ids.push(normalized);
    if (ids.length === MESSAGE_DICTATIONS_MAX) break;
  }
  return ids;
}
