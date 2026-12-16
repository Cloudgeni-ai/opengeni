import type {
  RecordingDiarization,
  RecordingLiveProtocol,
  RecordingTrackSource,
  RecordingTranscriptionCapabilities,
  RecordingTranscriptionFunding,
} from "@opengeni/contracts";
import type { VoiceInputPricing, VoiceInputUsage } from "@opengeni/config";
import { longProviderRequest } from "./provider-request";

/**
 * Speech to text: one interface for every provider any transcription uses
 * (meetings, dictation and whatever comes later), plus the pure pieces that
 * turn per-track words into a transcript. Providers declare what each model
 * can do and who pays for it; callers only ask for what the chosen model
 * supports.
 */

export type RecordingTranscriptionModelSpec = {
  model: string;
  name: string;
  capabilities: RecordingTranscriptionCapabilities;
  /** List price in USD per audio hour; null when unknown. */
  usdPerHour: number | null;
  /** Extra price share when keyterms are used (0.3 is 30% more). */
  keytermsPremium?: number;
  /**
   * Containers the model accepts. The worker converts other audio to the
   * first one; absent means any format a recording is prepared in.
   */
  audioFormats?: readonly RecordingProviderAudioFormat[];
  /**
   * The Opengeni credit price of a deployment-funded model, from the
   * deployment's voice pricing. Calls are charged in credits when credit
   * billing is on; without a price such a call is refused.
   */
  creditPricing?: VoiceInputPricing | null;
};

/** Audio containers a transcription model can be sent. */
export type RecordingProviderAudioFormat = "flac" | "wav" | "mp3" | "webm" | "mp4";

export type RecordingTranscriptionAudio = {
  bytes: Uint8Array;
  mimeType: string;
  fileName: string;
};

/**
 * Audio in a file the caller keeps until the call returns, for a long
 * meeting track that should never sit in memory whole.
 */
export type RecordingAudioFile = {
  path: string;
  mimeType: string;
  fileName: string;
};

/**
 * Who a call is for. Providers that sign in as the workspace (a connected
 * subscription) use it to find that sign-in; the request id is for logs.
 */
export type RecordingTranscriptionScope = {
  accountId: string;
  workspaceId: string;
  subjectId: string;
  requestId: string;
};

export type RecordingTranscriptionRequest = {
  audio: RecordingTranscriptionAudio;
  model: string;
  /** ISO 639 hint; omitted means detect. */
  language?: string | undefined;
  /** Ask the model to tell speakers apart. Ignored when it cannot. */
  diarize: boolean;
  /** Upper bound on distinct speakers. */
  maxSpeakers?: number | undefined;
  keyterms?: readonly string[] | undefined;
  signal?: AbortSignal | undefined;
  /** Required by providers funded by a workspace subscription. */
  scope?: RecordingTranscriptionScope | undefined;
};

export type RecordingTranscribedWord = {
  text: string;
  startMilliseconds: number;
  endMilliseconds: number;
  /** The model's own speaker id inside this call, when it diarized. */
  speaker: string | null;
  /** Whether a space separates this word from the previous one. */
  spaceBefore: boolean;
};

export type RecordingTranscriptionResult = {
  /** BCP 47 language tags ("en", "nb"), whatever form the provider reports them in. */
  languages: string[];
  /** Audio length the provider measured, when it says. */
  audioMilliseconds: number | null;
  diarized: boolean;
  /** Empty for models without word timestamps, which return `text` instead. */
  words: RecordingTranscribedWord[];
  /** The whole text, from models that give no word timings. */
  text?: string | undefined;
  /** What the provider reports it billed, for credit settlement. */
  usage?: VoiceInputUsage | null | undefined;
};

/** A provider key, or a short-lived token for providers that take one (Microsoft Entra ID). */
export type RecordingTranscriptionCredentials = { apiKey: string } | { accessToken: string };

/** A live session a client opens itself, straight to the provider. */
export type RecordingLiveSessionGrant = {
  protocol: RecordingLiveProtocol;
  /** WebSocket URL; it carries the single-use credential unless `token` does. Never the provider key. */
  url: string;
  /** A short-lived client secret the client sends in a header. Never the provider key. */
  token?: string;
  /** Where a browser posts its WebRTC offer, for protocols that offer WebRTC. */
  webrtcUrl?: string;
  audio: { encoding: "pcm_s16le"; sampleRate: number };
  expiresAt: Date;
};

export type RecordingLiveSessionRequest = {
  model: string;
  /** ISO 639 hint; omitted means detect. */
  language?: string | undefined;
  signal?: AbortSignal | undefined;
};

export type RecordingTranscriptionProvider = {
  id: string;
  name: string;
  /**
   * Who pays: the workspace's own key from its model connections, a
   * subscription the workspace signed in to (never charged by Opengeni), or
   * an account the deployment holds.
   */
  funding: RecordingTranscriptionFunding;
  models: readonly RecordingTranscriptionModelSpec[];
  /**
   * How the provider documents its requests' timing, for providers that do:
   * a request it hasn't answered within that time has failed, and failed
   * requests are tried again after the provider's own recommended waits
   * (`sendRecordingTranscriptionRequest`). Without it each request is sent
   * once and waits out its own timeout.
   */
  requestTiming?: RecordingTranscriptionRequestTiming;
  /**
   * Whether the provider can serve this workspace now, for providers whose
   * credential is not a key (a subscription sign-in). Key and deployment
   * providers are available when their credential resolves. Without a
   * scope it answers whether the deployment offers the provider at all.
   */
  available?(scope?: {
    accountId?: string;
    workspaceId: string;
    subjectId?: string;
  }): boolean | Promise<boolean>;
  /**
   * Transcribe a whole file. Only called for models with `capabilities.batch`.
   * `credentials` is null for subscription providers, which use `scope`.
   */
  transcribe(
    request: RecordingTranscriptionRequest,
    credentials: RecordingTranscriptionCredentials | null,
  ): Promise<RecordingTranscriptionResult>;
  /**
   * Grant a client one live session. Present when some model has
   * `capabilities.live`; only called for those models. `credentials` is null
   * for providers that hold their own (the deployment's account).
   */
  createLiveSession?(
    request: RecordingLiveSessionRequest,
    credentials: RecordingTranscriptionCredentials | null,
  ): Promise<RecordingLiveSessionGrant>;
  /**
   * The origins a client connects to for this provider's live sessions
   * (`wss://host:port`, or `https://host` for a WebRTC offer), which a
   * browser's Content-Security-Policy allows.
   */
  liveOrigins?: readonly string[];
  /**
   * The protocol its live sessions speak. The server serves a live model
   * only to a client that says it speaks this protocol.
   */
  liveProtocol?: RecordingLiveProtocol;
};

export type RecordingTranscriptionErrorCode =
  | "unauthorized"
  | "invalid_audio"
  | "too_large"
  | "not_supported"
  | "quota_exceeded"
  | "rate_limited"
  | "provider"
  | "timeout"
  | "network"
  | "unavailable";

/** A provider's documented request timing; see `RecordingTranscriptionProvider.requestTiming`. */
export type RecordingTranscriptionRequestTiming = {
  /**
   * The longest a request takes, as a multiple of its audio's length: 1 for
   * a provider that documents answering faster than real time.
   */
  realTimeFactor: number;
  /** The provider's recommended waits before each retry of a failed request, in order. */
  retryDelaysMilliseconds: readonly number[];
};

/**
 * What the provider said about a failed request, for the operator's log:
 * never audio or transcript text. Each field is bounded again where it is
 * logged.
 */
export type RecordingTranscriptionFailureDetail = {
  /** The HTTP status it answered with. */
  status?: number;
  /** Its error code, or the transport's (ECONNRESET) when no answer came. */
  providerCode?: string;
  /** Its error message, or the transport's. */
  providerMessage?: string;
  /** The provider's id for the request, from its response headers. */
  requestId?: string;
};

/** A provider call failed. Retryable failures may succeed if tried again later. */
export class RecordingTranscriptionError extends Error {
  readonly name = "RecordingTranscriptionError";
  constructor(
    message: string,
    readonly code: RecordingTranscriptionErrorCode,
    readonly retryable: boolean,
    readonly detail: RecordingTranscriptionFailureDetail = {},
  ) {
    super(message);
  }
}

/** Estimated cost of transcribing `audioMilliseconds` at the model's list price, in micro-dollars. */
export function estimateRecordingTranscriptionCostMicros(
  model: RecordingTranscriptionModelSpec,
  audioMilliseconds: number,
  options: { keyterms?: boolean } = {},
): number | null {
  if (model.usdPerHour === null) return null;
  const premium = options.keyterms ? 1 + (model.keytermsPremium ?? 0) : 1;
  return Math.round((audioMilliseconds / 3_600_000) * model.usdPerHour * premium * 1_000_000);
}

// --- Diarization -----------------------------------------------------------

/** One stretch of time in which a speaker talks. */
export type SpeakerTurn = {
  startMilliseconds: number;
  endMilliseconds: number;
  speaker: string;
};

/** A diarized speaker's voice: a unit-length embedding of what they said. */
export type DiarizedVoice = {
  speaker: string;
  speechMilliseconds: number;
  embedding: number[];
};

export type RecordingDiarizerResult = {
  turns: SpeakerTurn[];
  voices: DiarizedVoice[];
  /** The speaker model behind `voices`; vectors only compare within one model. */
  voiceModel: string;
};

/**
 * What one run of a diarizer did, for telling where a slow transcript's time
 * went: how much it carried on from an earlier scan rather than going
 * through again, and how long it waited for memory and then ran.
 */
export type RecordingDiarizerRun = {
  /** The audio it was given. */
  audioMilliseconds: number;
  /** The audio an earlier scan had gone through, which it carried on from. */
  reusedMilliseconds: number;
  /** How many pieces of audio its model went through now. */
  modelChunks: number;
  /** How long it waited for its share of the worker's memory. */
  waitedMilliseconds: number;
  /** How long it ran once it had that memory. */
  ranMilliseconds: number;
};

/**
 * Tells speakers apart in audio on its own, for models that cannot. Our CPU
 * diarizer implements this; GPU diarizers can later sit behind it too.
 */
export type RecordingDiarizer = {
  id: string;
  diarize(
    audio: RecordingTranscriptionAudio | RecordingAudioFile,
    options: {
      maxSpeakers?: number | undefined;
      /** Exactly this many speakers, when known. */
      speakers?: number | undefined;
      /** What `scan` already went through, reused rather than gone through again. */
      cache?: Uint8Array | null | undefined;
      /** How long the audio is, for setting aside the memory it takes. */
      durationMilliseconds?: number | undefined;
      signal?: AbortSignal | undefined;
      /** Told what the run did, once it succeeds. */
      onRun?: ((run: RecordingDiarizerRun) => void) | undefined;
    },
  ): Promise<RecordingDiarizerResult>;
  /**
   * Go through the audio so far of a recording still being made, ahead of
   * `diarize`, and return what it found to pass back as `cache`: the next
   * scan and the final `diarize` then only go through what is new.
   */
  scan?(
    audio: RecordingTranscriptionAudio | RecordingAudioFile,
    options: {
      cache?: Uint8Array | null | undefined;
      durationMilliseconds?: number | undefined;
      signal?: AbortSignal | undefined;
      /** Told what the run did, once it succeeds. */
      onRun?: ((run: RecordingDiarizerRun) => void) | undefined;
    },
  ): Promise<Uint8Array>;
};

// --- Word alignment --------------------------------------------------------

/** Where the aligner placed each word, in the order it was given them. */
export type RecordingAlignedWords = {
  words: Array<{
    startMilliseconds: number;
    endMilliseconds: number;
    /** Mean log-probability of the word's sound; null when it was spread or untimed. */
    score: number | null;
  }>;
  /** Words fixed by agreement with the aligner's own reading of the audio. */
  anchoredWords: number;
  /** Words spread evenly over a stretch that could not be aligned exactly. */
  spreadWords: number;
  /** Words with nothing to place (symbols); they take their neighbour's time. */
  untimedWords: number;
};

/**
 * Places a transcript's words on the audio (forced alignment), for models
 * that return only text. Our CPU aligner implements this.
 */
export type RecordingWordAligner = {
  id: string;
  align(
    audio: RecordingTranscriptionAudio,
    words: readonly string[],
    options: { signal?: AbortSignal | undefined },
  ): Promise<RecordingAlignedWords>;
};

/** A text-only model's text as the words the aligner places, split at whitespace. */
export function recordingTextWords(text: string | undefined): string[] {
  const trimmed = text?.trim() ?? "";
  return trimmed ? trimmed.split(/\s+/u) : [];
}

/** The words of `text` with the times the aligner gave them. */
export function alignedTranscribedWords(
  words: readonly string[],
  aligned: RecordingAlignedWords,
): RecordingTranscribedWord[] {
  if (aligned.words.length !== words.length) {
    throw new Error(`the aligner placed ${aligned.words.length} of ${words.length} words`);
  }
  return words.map((text, index) => ({
    text,
    startMilliseconds: aligned.words[index]!.startMilliseconds,
    endMilliseconds: aligned.words[index]!.endMilliseconds,
    speaker: null,
    spaceBefore: index > 0,
  }));
}

/**
 * Give each word the speaker whose turn overlaps it most. A word inside no
 * turn takes the nearest turn's speaker, so short gaps keep their speaker.
 */
export function labelWordsFromTurns(
  words: readonly RecordingTranscribedWord[],
  turns: readonly SpeakerTurn[],
): RecordingTranscribedWord[] {
  if (turns.length === 0) return words.map((word) => ({ ...word, speaker: null }));
  const ordered = [...turns].sort(
    (left, right) => left.startMilliseconds - right.startMilliseconds,
  );
  let first = 0;
  return words.map((word) => {
    while (first < ordered.length && ordered[first]!.endMilliseconds <= word.startMilliseconds) {
      first += 1;
    }
    const shares = new Map<string, number>();
    for (let index = first; index < ordered.length; index += 1) {
      const turn = ordered[index]!;
      if (turn.startMilliseconds >= word.endMilliseconds) break;
      const shared =
        Math.min(turn.endMilliseconds, word.endMilliseconds) -
        Math.max(turn.startMilliseconds, word.startMilliseconds);
      if (shared > 0) shares.set(turn.speaker, (shares.get(turn.speaker) ?? 0) + shared);
    }
    let speaker: string | null = null;
    let best = 0;
    for (const [candidate, shared] of shares) {
      if (shared > best) {
        best = shared;
        speaker = candidate;
      }
    }
    if (speaker === null) {
      const middle = (word.startMilliseconds + word.endMilliseconds) / 2;
      let distance = Number.POSITIVE_INFINITY;
      for (const turn of ordered) {
        const gap =
          middle < turn.startMilliseconds
            ? turn.startMilliseconds - middle
            : middle > turn.endMilliseconds
              ? middle - turn.endMilliseconds
              : 0;
        if (gap < distance) {
          distance = gap;
          speaker = turn.speaker;
        }
      }
    }
    return { ...word, speaker };
  });
}

// --- Pieces of long tracks --------------------------------------------------

/** A stretch of a track sent to the model on its own, on the track's timeline. */
export type RecordingTranscriptionPiece = {
  startMilliseconds: number;
  endMilliseconds: number;
  /** Words that start in [keepFrom, keepUntil) are taken from this piece. */
  keepFromMilliseconds: number;
  keepUntilMilliseconds: number;
};

/** Pieces overlap by this much on each side, so no word is cut at a boundary. */
export const RECORDING_PIECE_OVERLAP_MILLISECONDS = 10_000;

/**
 * Split a track a model can't take whole into overlapping pieces. Each word
 * is kept from the one piece whose keep window it starts in, and that piece
 * holds the whole word because the pieces overlap past their windows.
 *
 * With `pauses`, each cut between two keep windows falls in the middle of
 * the longest pause in the last quarter of the longest window, so it lands
 * where nobody is speaking rather than inside a word. Without a pause
 * there, the window is as long as it may be, as without `pauses`.
 */
export function planRecordingTranscriptionPieces(
  durationMilliseconds: number,
  maxPieceMilliseconds: number | null,
  overlapMilliseconds = RECORDING_PIECE_OVERLAP_MILLISECONDS,
  pauses: ReadonlyArray<RecordingSoundRange> = [],
): RecordingTranscriptionPiece[] {
  const duration = Math.max(0, Math.ceil(durationMilliseconds));
  if (maxPieceMilliseconds === null || duration <= maxPieceMilliseconds) {
    return [
      {
        startMilliseconds: 0,
        endMilliseconds: duration,
        keepFromMilliseconds: 0,
        keepUntilMilliseconds: Number.POSITIVE_INFINITY,
      },
    ];
  }
  const overlap = Math.min(overlapMilliseconds, Math.floor(maxPieceMilliseconds / 4));
  const stride = maxPieceMilliseconds - 2 * overlap;
  // Each keep window ends at a cut; the last runs to the end.
  const cuts: number[] = [];
  for (let from = 0; duration - from > stride;) {
    const earliest = from + Math.ceil(stride * 0.75);
    const latest = from + stride;
    let cut = latest;
    let longest = 0;
    for (const pause of pauses) {
      const start = Math.max(pause.startMilliseconds, earliest);
      const end = Math.min(pause.endMilliseconds, latest);
      if (end - start > longest) {
        longest = end - start;
        cut = Math.round((start + end) / 2);
      }
    }
    cuts.push(cut);
    from = cut;
  }
  const pieces: RecordingTranscriptionPiece[] = [];
  for (let index = 0; index <= cuts.length; index += 1) {
    const keepFrom = index === 0 ? 0 : cuts[index - 1]!;
    const last = index === cuts.length;
    const keepUntil = last ? Number.POSITIVE_INFINITY : cuts[index]!;
    pieces.push({
      startMilliseconds: Math.max(0, keepFrom - overlap),
      endMilliseconds: last ? duration : Math.min(duration, keepUntil + overlap),
      keepFromMilliseconds: keepFrom,
      keepUntilMilliseconds: keepUntil,
    });
  }
  return pieces;
}

/** A stretch of a track with sound in it, on the track's timeline. */
export type RecordingSoundRange = { startMilliseconds: number; endMilliseconds: number };

/**
 * Plan the pieces of a track over only its stretches with sound, so long
 * quiet stretches (a microphone while its person listens, the computer's
 * audio in a room meeting) are never sent or billed. Each stretch is split
 * like a whole track when it is longer than the model takes, in its pauses
 * where it has them. No stretches means nothing to send.
 */
export function planRecordingSoundPieces(
  durationMilliseconds: number,
  maxPieceMilliseconds: number | null,
  sound: ReadonlyArray<RecordingSoundRange>,
  pauses: ReadonlyArray<RecordingSoundRange> = [],
): RecordingTranscriptionPiece[] {
  const duration = Math.max(0, Math.ceil(durationMilliseconds));
  const ranges = sound
    .map((range) => ({
      startMilliseconds: Math.max(0, Math.floor(range.startMilliseconds)),
      endMilliseconds: Math.min(duration, Math.ceil(range.endMilliseconds)),
    }))
    .filter((range) => range.endMilliseconds > range.startMilliseconds);
  return ranges.flatMap((range, index) => {
    const last = index === ranges.length - 1;
    return planRecordingTranscriptionPieces(
      range.endMilliseconds - range.startMilliseconds,
      maxPieceMilliseconds,
      RECORDING_PIECE_OVERLAP_MILLISECONDS,
      pauses
        .filter(
          (pause) =>
            pause.endMilliseconds > range.startMilliseconds &&
            pause.startMilliseconds < range.endMilliseconds,
        )
        .map((pause) => ({
          startMilliseconds: pause.startMilliseconds - range.startMilliseconds,
          endMilliseconds: pause.endMilliseconds - range.startMilliseconds,
        })),
    ).map((piece) => ({
      startMilliseconds: range.startMilliseconds + piece.startMilliseconds,
      endMilliseconds: range.startMilliseconds + piece.endMilliseconds,
      keepFromMilliseconds: range.startMilliseconds + piece.keepFromMilliseconds,
      keepUntilMilliseconds:
        piece.keepUntilMilliseconds === Number.POSITIVE_INFINITY
          ? last
            ? Number.POSITIVE_INFINITY
            : range.endMilliseconds
          : range.startMilliseconds + piece.keepUntilMilliseconds,
    }));
  });
}

/**
 * Join the pieces' results into one track result. Speaker ids are only
 * meaningful inside one call, so a track sent in several pieces has none.
 */
export function mergeRecordingTranscriptionPieces(
  parts: ReadonlyArray<{
    piece: RecordingTranscriptionPiece;
    result: RecordingTranscriptionResult;
  }>,
): RecordingTranscriptionResult {
  if (parts.length === 1) {
    const [{ piece, result }] = parts as [(typeof parts)[number]];
    if (piece.startMilliseconds === 0) return result;
  }
  const several = parts.length > 1;
  const words: RecordingTranscribedWord[] = [];
  const languages = new Set<string>();
  let audioMilliseconds: number | null = 0;
  for (const { piece, result } of parts) {
    for (const language of result.languages) languages.add(language);
    audioMilliseconds =
      audioMilliseconds === null || result.audioMilliseconds === null
        ? null
        : Math.max(audioMilliseconds, piece.startMilliseconds + result.audioMilliseconds);
    let firstOfPiece = true;
    for (const word of result.words) {
      const start = word.startMilliseconds + piece.startMilliseconds;
      if (start < piece.keepFromMilliseconds || start >= piece.keepUntilMilliseconds) continue;
      const spaceBefore = words.length > 0 && (word.spaceBefore || firstOfPiece);
      firstOfPiece = false;
      words.push({
        ...word,
        startMilliseconds: start,
        endMilliseconds: word.endMilliseconds + piece.startMilliseconds,
        speaker: several ? null : word.speaker,
        spaceBefore,
      });
    }
  }
  return {
    languages: [...languages],
    audioMilliseconds,
    diarized: !several && (parts[0]?.result.diarized ?? false),
    words,
  };
}

// --- Tracks and segments ----------------------------------------------------

export type RecordingTrackPlan = {
  trackNumber: number;
  /**
   * The person recording's label (`track-N`) when this track is their
   * microphone next to computer audio. Their voice on it is them; anyone
   * else in the room with them is told apart like on any other track.
   */
  recorderLabel: string | null;
};

/**
 * Decide how to label each track. Every track is diarized. When a microphone
 * track sits next to a system-audio track, the microphone is the person
 * recording's, so their voice on it carries the track's label.
 */
export function planRecordingTracks(
  tracks: ReadonlyArray<{ trackNumber: number; source: RecordingTrackSource }>,
): RecordingTrackPlan[] {
  const hasSystem = tracks.some((track) => track.source === "system");
  return [...tracks]
    .sort((left, right) => left.trackNumber - right.trackNumber)
    .map((track) => ({
      trackNumber: track.trackNumber,
      recorderLabel:
        hasSystem && track.source === "microphone" ? `track-${track.trackNumber}` : null,
    }));
}

export type RecordingTrackWords = {
  trackNumber: number;
  /**
   * The person recording, on their own microphone: `speaker` is the diarized
   * id of their voice, or null when every word on the track is theirs.
   */
  recorder: { label: string; speaker: string | null } | null;
  words: readonly RecordingTranscribedWord[];
  /**
   * Diarized voices on this microphone whose words were almost all the call
   * heard from the speakers (see `withoutMicrophoneEchoes`). They are the
   * speakers, not people in the room.
   */
  echoSpeakers?: readonly string[];
};

const LETTER = /[\p{L}\p{N}]/gu;

/**
 * Find the person recording among the voices on their own microphone. One
 * voice (or none told apart) makes the whole track theirs. With several, it
 * is the voice that matched their remembered voice, else the one that spoke
 * the most (by letters said, which a misplaced word's timing can't inflate),
 * since the microphone is closest to them; the others are people in the room
 * with them. A voice that was almost all the call heard from the speakers is
 * not a person: it is never picked over a real voice, and what the echo left
 * of it is dropped.
 */
export function withRecorderVoice(
  track: RecordingTrackWords,
  matchedSpeaker: string | null,
): RecordingTrackWords {
  if (!track.recorder) return track;
  const said = new Map<string, number>();
  for (const word of track.words) {
    if (!word.text.trim() || word.speaker === null) continue;
    const letters = word.text.match(LETTER)?.length ?? 0;
    said.set(word.speaker, (said.get(word.speaker) ?? 0) + letters);
  }
  const echoes = new Set(track.echoSpeakers ?? []);
  // When every voice is an echo, the person recording may still be one of
  // them (told apart badly, or silent), so they are all candidates then.
  const people = [...said.keys()].filter((candidate) => !echoes.has(candidate));
  const candidates = people.length > 0 ? people : [...said.keys()];
  let speaker: string | null = null;
  if (said.size > 1) {
    if (matchedSpeaker !== null && said.has(matchedSpeaker)) {
      speaker = matchedSpeaker;
    } else {
      let most = -1;
      for (const candidate of candidates) {
        const letters = said.get(candidate)!;
        if (letters > most) {
          most = letters;
          speaker = candidate;
        }
      }
    }
  }
  const recorder = { label: track.recorder.label, speaker };
  if (speaker === null) return { ...track, recorder };
  const dropped = new Set([...echoes].filter((echo) => echo !== speaker));
  if (dropped.size === 0) return { ...track, recorder };
  return {
    ...track,
    recorder,
    words: track.words.filter((word) => word.speaker === null || !dropped.has(word.speaker)),
  };
}

/** How far apart the same word may land in two tracks and still be one sound. */
const ECHO_WINDOW_MILLISECONDS = 1_500;
/** Misheard words an echo may hold between words that match computer audio. */
const ECHO_MAX_MISHEARD_IN_A_ROW = 2;
/** Matching words an echo needs, so one shared "ja" or "okay" stays. */
const ECHO_MIN_MATCHED_WORDS = 2;
/**
 * Share of a microphone voice's spoken time that was echo before the voice is
 * the speakers rather than a person. On a real 29-minute call without
 * headphones, the voices diarized from the speakers' sound were 92 to 98%
 * echo and the person recording 7%; someone in the room is near 0%.
 */
const ECHO_VOICE_SHARE = 0.8;

/** A word as compared across tracks: letters and digits only, any case. */
function echoKey(text: string): string {
  return text
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Start times of each word in computer audio, sorted, by echoKey. */
function heardInComputerAudio(tracks: readonly RecordingTrackWords[]): Map<string, number[]> {
  const heard = new Map<string, number[]>();
  for (const track of tracks) {
    for (const word of track.words) {
      const key = echoKey(word.text);
      if (!key) continue;
      const starts = heard.get(key);
      if (starts) starts.push(word.startMilliseconds);
      else heard.set(key, [word.startMilliseconds]);
    }
  }
  for (const starts of heard.values()) starts.sort((left, right) => left - right);
  return heard;
}

function heardNear(starts: readonly number[] | undefined, at: number): boolean {
  if (!starts) return false;
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (starts[middle]! < at - ECHO_WINDOW_MILLISECONDS) low = middle + 1;
    else high = middle;
  }
  return low < starts.length && starts[low]! <= at + ECHO_WINDOW_MILLISECONDS;
}

/**
 * Without headphones, the microphone also hears the other people in a call
 * from the speakers, so their words would show up twice: from computer audio,
 * and again from the microphone as if the person recording said them. Drop
 * the microphone's runs of words that were said at the same moment in
 * computer audio: at least two matching words, with at most two misheard
 * words in a row between them. What the person says, even right after
 * someone else, stays. A diarized voice whose spoken time was almost all such
 * echo is the speakers themselves; it is marked in `echoSpeakers` so the
 * misheard bits the echo left behind don't become a person
 * (`withRecorderVoice` drops them).
 */
export function withoutMicrophoneEchoes(
  tracks: readonly RecordingTrackWords[],
  sources: ReadonlyArray<{ trackNumber: number; source: RecordingTrackSource }>,
): RecordingTrackWords[] {
  const sourceOf = (trackNumber: number) =>
    sources.find((track) => track.trackNumber === trackNumber)?.source;
  const computer = tracks.filter((track) => sourceOf(track.trackNumber) === "system");
  if (computer.length === 0) return [...tracks];
  const heard = heardInComputerAudio(computer);
  return tracks.map((track) => {
    if (sourceOf(track.trackNumber) !== "microphone") return track;
    const words = track.words;
    const keys = words.map((word) => echoKey(word.text));
    const matched = words.map(
      (word, index) =>
        keys[index] !== "" && heardNear(heard.get(keys[index]!), word.startMilliseconds),
    );
    const dropped = new Set<number>();
    let index = 0;
    while (index < words.length) {
      if (!matched[index]) {
        index += 1;
        continue;
      }
      let end = index;
      let count = 1;
      let misheard = 0;
      for (let next = index + 1; next < words.length; next += 1) {
        if (matched[next]) {
          end = next;
          count += 1;
          misheard = 0;
        } else if (keys[next] !== "" && ++misheard > ECHO_MAX_MISHEARD_IN_A_ROW) {
          break;
        }
      }
      // Punctuation the provider wrote as its own word goes with the echo.
      while (end + 1 < words.length && keys[end + 1] === "") end += 1;
      if (count >= ECHO_MIN_MATCHED_WORDS) {
        for (let position = index; position <= end; position += 1) dropped.add(position);
      }
      index = end + 1;
    }
    if (dropped.size === 0) return track;
    const spoken = new Map<string, { echo: number; total: number }>();
    words.forEach((word, position) => {
      if (word.speaker === null || keys[position] === "") return;
      const length = Math.max(0, word.endMilliseconds - word.startMilliseconds);
      const time = spoken.get(word.speaker) ?? { echo: 0, total: 0 };
      time.total += length;
      if (dropped.has(position)) time.echo += length;
      spoken.set(word.speaker, time);
    });
    const echoSpeakers = [...spoken]
      .filter(([, time]) => time.total > 0 && time.echo >= ECHO_VOICE_SHARE * time.total)
      .map(([speaker]) => speaker);
    return {
      ...track,
      words: words.filter((_, position) => !dropped.has(position)),
      ...(echoSpeakers.length > 0 ? { echoSpeakers } : {}),
    };
  });
}

export type RecordingTranscriptSegmentDraft = {
  startMilliseconds: number;
  endMilliseconds: number;
  trackNumber: number;
  speakerLabel: string | null;
  text: string;
  words: Array<{ text: string; startMs: number; endMs: number }>;
};

const SEGMENT_GAP_MILLISECONDS = 2_000;
const SEGMENT_SOFT_MAX_MILLISECONDS = 60_000;
const SEGMENT_HARD_MAX_MILLISECONDS = 180_000;
const SENTENCE_END = /[.!?…。！？]["')\]]*$/u;

/**
 * Speaker labels for every track's words. The person recording's voice on
 * their own microphone carries the track's label (`track-0`). Every other
 * diarized voice becomes `speaker_N`, numbered across the whole recording by
 * track and then by first appearance, since each track's diarization numbers
 * its speakers anew. (Versions made before this numbered each track on its
 * own and prefixed the track, as `t1_speaker_0`, when several were diarized.)
 */
function recordingLabeler(tracks: readonly RecordingTrackWords[]) {
  const isRecorder = (track: RecordingTrackWords, speaker: string | null) =>
    track.recorder !== null &&
    (track.recorder.speaker === null || speaker === null || speaker === track.recorder.speaker);
  const numbers = new Map<number, Map<string, number>>();
  let next = 0;
  for (const track of tracks) {
    const byId = new Map<string, number>();
    for (const word of track.words) {
      if (!word.text.trim() || word.speaker === null || byId.has(word.speaker)) continue;
      if (isRecorder(track, word.speaker)) continue;
      byId.set(word.speaker, next);
      next += 1;
    }
    numbers.set(track.trackNumber, byId);
  }
  return (track: RecordingTrackWords, speaker: string | null): string | null => {
    if (track.recorder && isRecorder(track, speaker)) return track.recorder.label;
    if (speaker === null) return null;
    const number = numbers.get(track.trackNumber)?.get(speaker);
    return number === undefined ? null : `speaker_${number}`;
  };
}

/**
 * The transcript label each diarized speaker id gets on each track, as
 * buildRecordingSegments assigns them, so per-speaker data (such as voices)
 * can follow the speakers into the transcript. The person recording's own
 * voice maps to their track's label.
 */
export function recordingSpeakerLabels(
  tracks: readonly RecordingTrackWords[],
): Map<number, Map<string, string>> {
  const label = recordingLabeler(tracks);
  const labels = new Map<number, Map<string, string>>();
  for (const track of tracks) {
    const byId = new Map<string, string>();
    for (const word of track.words) {
      if (!word.text.trim() || word.speaker === null || byId.has(word.speaker)) continue;
      byId.set(word.speaker, label(track, word.speaker)!);
    }
    if (byId.size > 0) labels.set(track.trackNumber, byId);
  }
  return labels;
}

/**
 * Turn per-track words into transcript segments ordered by time. A segment
 * ends when the speaker changes, after a pause over two seconds, at a
 * sentence end once it passes a minute, or at three minutes regardless.
 */
export function buildRecordingSegments(
  tracks: readonly RecordingTrackWords[],
): RecordingTranscriptSegmentDraft[] {
  const label = recordingLabeler(tracks);
  const segments: RecordingTranscriptSegmentDraft[] = [];
  for (const track of tracks) {
    let current: RecordingTranscriptSegmentDraft | null = null;
    const close = () => {
      if (current && current.text.trim()) {
        current.text = current.text.trim();
        segments.push(current);
      }
      current = null;
    };
    for (const word of track.words) {
      const text = word.text.trim();
      if (!text) continue;
      const speaker = label(track, word.speaker);
      const open = current as RecordingTranscriptSegmentDraft | null;
      if (open) {
        const length = open.endMilliseconds - open.startMilliseconds;
        const breakHere =
          open.speakerLabel !== speaker ||
          word.startMilliseconds - open.endMilliseconds > SEGMENT_GAP_MILLISECONDS ||
          length > SEGMENT_HARD_MAX_MILLISECONDS ||
          (length > SEGMENT_SOFT_MAX_MILLISECONDS && SENTENCE_END.test(open.text));
        if (breakHere) close();
      }
      const target = current as RecordingTranscriptSegmentDraft | null;
      if (!target) {
        current = {
          startMilliseconds: word.startMilliseconds,
          endMilliseconds: word.endMilliseconds,
          trackNumber: track.trackNumber,
          speakerLabel: speaker,
          text,
          words: [{ text, startMs: word.startMilliseconds, endMs: word.endMilliseconds }],
        };
        continue;
      }
      target.text += word.spaceBefore ? ` ${text}` : text;
      target.endMilliseconds = Math.max(target.endMilliseconds, word.endMilliseconds);
      target.words.push({ text, startMs: word.startMilliseconds, endMs: word.endMilliseconds });
    }
    close();
  }
  return segments.sort(
    (left, right) =>
      left.startMilliseconds - right.startMilliseconds || left.trackNumber - right.trackNumber,
  );
}

/** How a version's speakers were told apart, for the transcript's record. */
export function recordingDiarizationKind(input: {
  plans: readonly RecordingTrackPlan[];
  providerDiarized: boolean;
  ourDiarizer: boolean;
}): RecordingDiarization {
  if (input.ourDiarizer) return "ours";
  if (input.providerDiarized) return "provider";
  return input.plans.some((plan) => plan.recorderLabel) ? "tracks" : "none";
}

// --- ElevenLabs Scribe ------------------------------------------------------

const ELEVENLABS_SPEECH_TO_TEXT_URL = "https://api.elevenlabs.io/v1/speech-to-text";
const ELEVENLABS_API_BASE_URL = "https://api.elevenlabs.io";
const ELEVENLABS_REALTIME_URL = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
/** ElevenLabs single-use tokens last 15 minutes; grant a little less. */
const ELEVENLABS_LIVE_TOKEN_MILLISECONDS = 14 * 60 * 1_000;
const LIVE_SAMPLE_RATE = 16_000;
/** Long recordings are chunked server-side; an hour can take a few minutes. */
const ELEVENLABS_REQUEST_TIMEOUT_MILLISECONDS = 60 * 60 * 1_000;

const SCRIBE_CAPABILITIES: RecordingTranscriptionCapabilities = {
  batch: true,
  live: false,
  diarization: true,
  liveDiarization: false,
  multichannel: true,
  maxSpeakers: 32,
  wordTimestamps: true,
  languages: [],
  languageDetection: true,
  keyterms: true,
  speakerLibrary: false,
  maxDurationSeconds: 10 * 60 * 60,
  maxFileBytes: 3 * 1024 * 1024 * 1024,
};

/** Scribe v2 Realtime: words as they are spoken, per track, without speakers. */
const SCRIBE_REALTIME_CAPABILITIES: RecordingTranscriptionCapabilities = {
  batch: false,
  live: true,
  diarization: false,
  liveDiarization: false,
  multichannel: false,
  maxSpeakers: null,
  wordTimestamps: true,
  languages: [],
  languageDetection: true,
  keyterms: false,
  speakerLibrary: false,
  maxDurationSeconds: null,
  maxFileBytes: null,
};

type ElevenLabsWord = {
  text?: unknown;
  type?: unknown;
  start?: unknown;
  end?: unknown;
  speaker_id?: unknown;
};

type ElevenLabsResponse = {
  language_code?: unknown;
  words?: unknown;
  audio_duration_secs?: unknown;
};

/**
 * ElevenLabs knows Norwegian as one language ("no", "nor"), so Bokmål and
 * Nynorsk are sent as Norwegian.
 */
export function elevenLabsLanguage(code: string): string {
  return code === "nb" || code === "nn" || code === "nob" || code === "nno" ? "no" : code;
}

/**
 * The shortest standard form of a provider's language code: ISO 639-3 "eng"
 * and "nob" become "en" and "nb"; a code Intl can't read is kept as given.
 */
export function canonicalLanguageTag(code: string): string {
  try {
    return Intl.getCanonicalLocales(code.trim())[0] ?? code;
  } catch {
    return code;
  }
}

/**
 * The languages a transcript is in. One asked for in a language is in that
 * language, even when the model labels a few phrases with a neighbour (Danish
 * in Norwegian speech): the languages it heard that are the one asked for are
 * kept as it named them, or else the one asked for.
 *
 * `heard` may repeat a language once per piece (or phrase) it was heard in.
 * Without a language asked for, a model that labels each phrase on its own
 * can name dozens of languages over a long meeting, so the result keeps the
 * most often heard, at most MAX_TRANSCRIPT_LANGUAGES (what a transcript
 * stores), in order of how often they were heard.
 */
export const MAX_TRANSCRIPT_LANGUAGES = 16;

export function transcriptLanguages(
  requested: string | null | undefined,
  heard: Iterable<string>,
): string[] {
  const counts = new Map<string, number>();
  for (const tag of heard) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  // Sort is stable, so equally heard languages keep the order first heard.
  const all = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)!);
  if (!requested?.trim()) return all.slice(0, MAX_TRANSCRIPT_LANGUAGES);
  const asked = canonicalLanguageTag(requested);
  const matching = all.filter((tag) => languageFamily(tag) === languageFamily(asked));
  return matching.length > 0 ? matching.slice(0, MAX_TRANSCRIPT_LANGUAGES) : [asked];
}

/** A language without its region or script; Norwegian's written forms are one. */
function languageFamily(code: string): string {
  const base = canonicalLanguageTag(code).toLowerCase().split("-")[0] ?? code;
  return base === "nb" || base === "nn" || base === "no" ? "no" : base;
}

function seconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value * 1_000)
    : null;
}

/** Turn ElevenLabs words and spacing into our words. Audio events are dropped. */
export function parseElevenLabsTranscript(body: unknown): RecordingTranscriptionResult {
  if (!body || typeof body !== "object") {
    throw new RecordingTranscriptionError("ElevenLabs returned no transcript", "provider", true);
  }
  const response = body as ElevenLabsResponse;
  const raw = Array.isArray(response.words) ? (response.words as ElevenLabsWord[]) : [];
  const words: RecordingTranscribedWord[] = [];
  let pendingSpace = false;
  let diarized = false;
  for (const item of raw) {
    if (item.type === "spacing") {
      pendingSpace = true;
      continue;
    }
    if (item.type !== undefined && item.type !== "word") continue;
    const text = typeof item.text === "string" ? item.text : "";
    const start = seconds(item.start);
    const end = seconds(item.end);
    if (!text.trim() || start === null || end === null) continue;
    const speaker = typeof item.speaker_id === "string" ? item.speaker_id : null;
    if (speaker) diarized = true;
    words.push({
      text,
      startMilliseconds: start,
      endMilliseconds: Math.max(start, end),
      speaker,
      spaceBefore: words.length > 0 && pendingSpace,
    });
    pendingSpace = false;
  }
  const language =
    typeof response.language_code === "string" && response.language_code
      ? [canonicalLanguageTag(response.language_code)]
      : [];
  return {
    languages: language,
    audioMilliseconds: seconds(response.audio_duration_secs),
    diarized,
    words,
  };
}

function elevenLabsError(
  status: number,
  failure: { detail: string; outOfCredit: boolean },
  action = "transcribe this audio",
): RecordingTranscriptionError {
  const { detail } = failure;
  const message = `ElevenLabs could not ${action} (HTTP ${status}${detail ? `: ${detail}` : ""})`;
  // An empty balance comes back as 401, like a wrong key; only its body tells them apart.
  if (status === 402 || failure.outOfCredit) {
    return new RecordingTranscriptionError(message, "quota_exceeded", false);
  }
  if (status === 401 || status === 403) {
    return new RecordingTranscriptionError(message, "unauthorized", false);
  }
  if (status === 413) return new RecordingTranscriptionError(message, "too_large", false);
  if (status === 400 || status === 415 || status === 422) {
    return new RecordingTranscriptionError(message, "invalid_audio", false);
  }
  if (status === 429) return new RecordingTranscriptionError(message, "rate_limited", true);
  if (status >= 500) return new RecordingTranscriptionError(message, "unavailable", true);
  return new RecordingTranscriptionError(message, "provider", false);
}

/** ElevenLabs takes only its own API key. */
function elevenLabsApiKey(credentials: RecordingTranscriptionCredentials | null): string {
  if (credentials && "apiKey" in credentials && credentials.apiKey) return credentials.apiKey;
  throw new RecordingTranscriptionError("ElevenLabs needs an API key", "unauthorized", false);
}

async function elevenLabsFailure(
  response: Response,
): Promise<{ detail: string; outOfCredit: boolean }> {
  const body: unknown = await response.json().catch(() => null);
  const detail =
    body && typeof body === "object" ? (body as { detail?: unknown }).detail : undefined;
  const fields =
    detail && typeof detail === "object" ? (detail as { message?: unknown; status?: unknown }) : {};
  const message = typeof detail === "string" ? detail : (fields.message ?? fields.status);
  return {
    detail: typeof message === "string" ? message.slice(0, 300) : "",
    outOfCredit: transcriptionProviderOutOfCredit(body),
  };
}

/** Codes providers put in an error body when the account has run out of credit or quota. */
const OUT_OF_CREDIT_CODES = new Set([
  "quota_exceeded",
  "insufficient_credits",
  "insufficient_quota",
  "payment_required",
]);
/** How providers say it where their error code is generic. */
const OUT_OF_CREDIT_TEXT =
  /out of call volume quota|exceeded your current quota|exceeds your quota|insufficient (?:credits|quota)|run out of credits/iu;

/**
 * Whether a provider's error body says its account has run out of credit or
 * quota, rather than that its key is wrong or it is busy. Providers don't
 * agree on a status for it: ElevenLabs answers an empty balance with 401 and
 * `quota_exceeded`, OpenAI with 429 and `insufficient_quota`, Azure's free
 * tier with 403 and "Out of call volume quota". Reads a JSON body, its
 * `detail` or `error` object or string, or plain text.
 */
export function transcriptionProviderOutOfCredit(body: unknown): boolean {
  if (typeof body === "string") return OUT_OF_CREDIT_TEXT.test(body);
  if (!body || typeof body !== "object") return false;
  for (const part of [(body as { detail?: unknown }).detail, (body as { error?: unknown }).error]) {
    if (typeof part === "string" && OUT_OF_CREDIT_TEXT.test(part)) return true;
    if (!part || typeof part !== "object") continue;
    const fields = part as Record<string, unknown>;
    for (const key of ["status", "code", "type"]) {
      const value = fields[key];
      if (typeof value === "string" && OUT_OF_CREDIT_CODES.has(value.toLowerCase())) return true;
    }
    if (typeof fields.message === "string" && OUT_OF_CREDIT_TEXT.test(fields.message)) return true;
  }
  return false;
}

/** ElevenLabs Scribe, using the workspace's or organization's own ElevenLabs key. */
export function createElevenLabsRecordingTranscriptionProvider(
  options: {
    fetch?: typeof fetch;
    url?: string;
    timeoutMilliseconds?: number;
    now?: () => Date;
  } = {},
): RecordingTranscriptionProvider {
  const request = options.fetch ?? fetch;
  return {
    id: "elevenlabs",
    name: "ElevenLabs",
    funding: "workspace_key",
    liveOrigins: [new URL(ELEVENLABS_REALTIME_URL).origin],
    liveProtocol: "elevenlabs.scribe_realtime",
    models: [
      {
        model: "scribe_v2",
        name: "Scribe v2",
        capabilities: SCRIBE_CAPABILITIES,
        usdPerHour: 0.22,
        keytermsPremium: 0.3,
      },
      {
        model: "scribe_v2_realtime",
        name: "Scribe v2 Realtime",
        capabilities: SCRIBE_REALTIME_CAPABILITIES,
        usdPerHour: 0.39,
      },
    ],
    async createLiveSession(input, credentials) {
      const now = options.now?.() ?? new Date();
      let response: Response;
      try {
        response = await request(`${ELEVENLABS_API_BASE_URL}/v1/single-use-token/realtime_scribe`, {
          method: "POST",
          headers: { "xi-api-key": elevenLabsApiKey(credentials) },
          signal: input.signal
            ? AbortSignal.any([input.signal, AbortSignal.timeout(15_000)])
            : AbortSignal.timeout(15_000),
        });
      } catch (error) {
        if (input.signal?.aborted) throw error;
        throw new RecordingTranscriptionError("Could not reach ElevenLabs", "network", true);
      }
      if (!response.ok) {
        throw elevenLabsError(
          response.status,
          await elevenLabsFailure(response),
          "start a live transcript",
        );
      }
      const body = (await response.json().catch(() => null)) as { token?: unknown } | null;
      if (typeof body?.token !== "string" || body.token.length === 0) {
        throw new RecordingTranscriptionError(
          "ElevenLabs returned no live session token",
          "provider",
          true,
        );
      }
      const url = new URL(ELEVENLABS_REALTIME_URL);
      url.searchParams.set("model_id", input.model);
      url.searchParams.set("token", body.token);
      url.searchParams.set("audio_format", `pcm_${LIVE_SAMPLE_RATE}`);
      url.searchParams.set("commit_strategy", "vad");
      url.searchParams.set("include_timestamps", "true");
      if (input.language) url.searchParams.set("language_code", elevenLabsLanguage(input.language));
      return {
        protocol: "elevenlabs.scribe_realtime",
        url: url.toString(),
        audio: { encoding: "pcm_s16le", sampleRate: LIVE_SAMPLE_RATE },
        expiresAt: new Date(now.getTime() + ELEVENLABS_LIVE_TOKEN_MILLISECONDS),
      };
    },
    async transcribe(input, credentials) {
      const form = new FormData();
      form.append(
        "file",
        new Blob([input.audio.bytes as Uint8Array<ArrayBuffer>], { type: input.audio.mimeType }),
        input.audio.fileName,
      );
      form.append("model_id", input.model);
      form.append("timestamps_granularity", "word");
      form.append("tag_audio_events", "false");
      form.append("diarize", input.diarize ? "true" : "false");
      if (input.language) form.append("language_code", elevenLabsLanguage(input.language));
      if (input.diarize && input.maxSpeakers) {
        form.append("num_speakers", String(Math.min(32, Math.max(1, input.maxSpeakers))));
      }
      for (const term of input.keyterms ?? []) form.append("keyterms", term);
      const timeout = AbortSignal.timeout(
        options.timeoutMilliseconds ?? ELEVENLABS_REQUEST_TIMEOUT_MILLISECONDS,
      );
      const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await request(
          options.url ?? ELEVENLABS_SPEECH_TO_TEXT_URL,
          longProviderRequest({
            method: "POST",
            headers: { "xi-api-key": elevenLabsApiKey(credentials) },
            body: form,
            signal,
          }),
        );
      } catch (error) {
        if (timeout.aborted) {
          throw new RecordingTranscriptionError("ElevenLabs took too long", "timeout", true);
        }
        if (input.signal?.aborted) throw error;
        throw new RecordingTranscriptionError("Could not reach ElevenLabs", "network", true);
      }
      if (!response.ok) throw elevenLabsError(response.status, await elevenLabsFailure(response));
      return parseElevenLabsTranscript(await response.json());
    },
  };
}

/** Providers a deployment offers for recordings, by id. */
export type RecordingTranscriptionProviderRegistry = ReadonlyMap<
  string,
  RecordingTranscriptionProvider
>;

export function createRecordingTranscriptionProviderRegistry(
  providers: readonly RecordingTranscriptionProvider[] = [
    createElevenLabsRecordingTranscriptionProvider(),
  ],
): RecordingTranscriptionProviderRegistry {
  return new Map(providers.map((provider) => [provider.id, provider]));
}

export const DEFAULT_RECORDING_TRANSCRIPTION = { providerId: "elevenlabs", model: "scribe_v2" };
/** The live model a recorder streams to when a request names none. */
export const DEFAULT_RECORDING_LIVE_TRANSCRIPTION = {
  providerId: "elevenlabs",
  model: "scribe_v2_realtime",
};

/**
 * A provider's model, if it is offered for this use: `batch` transcribes
 * whole tracks, `live` streams while recording.
 */
export function findRecordingTranscriptionModel(
  registry: RecordingTranscriptionProviderRegistry,
  providerId: string,
  model: string,
  use: "batch" | "live" = "batch",
): { provider: RecordingTranscriptionProvider; spec: RecordingTranscriptionModelSpec } | null {
  const provider = registry.get(providerId);
  const spec = provider?.models.find((candidate) => candidate.model === model);
  if (!provider || !spec) return null;
  if (use === "live")
    return spec.capabilities.live && provider.createLiveSession ? { provider, spec } : null;
  return spec.capabilities.batch ? { provider, spec } : null;
}
