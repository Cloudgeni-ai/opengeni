import {
  type Settings,
  type VoiceInputPricing,
  voiceInputCreditBillingActive,
} from "@opengeni/config";
import {
  type RecordingAlignedWords,
  type RecordingAudioFile,
  type RecordingSoundRange,
  type RecordingTranscribedWord,
  type RecordingTranscriptionAudio,
  type RecordingTranscriptionCredentials,
  type RecordingTranscriptionModelSpec,
  type RecordingTranscriptionProvider,
  type RecordingTranscriptionRequest,
  type RecordingTranscriptionRequestFailure,
  type RecordingTranscriptionResult,
  type RecordingWordAligner,
  alignedTranscribedWords,
  mergeRecordingTranscriptionPieces,
  planRecordingSoundPieces,
  planRecordingTranscriptionPieces,
  recordingTextWords,
  sendRecordingTranscriptionRequest,
} from "@opengeni/core";
import {
  type DictationProvider,
  asRecordingTranscriptionError,
} from "@opengeni/core/transcription-service";
import type { RecordingTranscriptPieceResult } from "@opengeni/db";
import type { ObjectStorage } from "@opengeni/storage";
import { createHash } from "node:crypto";
import { mapConcurrently } from "../concurrently";
import {
  RECORDING_PIECE_BYTES_PER_SECOND,
  type RecordingPieceFormat,
  recordingAudioBytes,
  recordingAudioSha256,
  renderRecordingAudioPiece,
} from "../recording-audio";
import { type RecordingProcessingReport, measureRecordingStage } from "../recording-usage";
import { PermanentRecordingFailure } from "./work-input";

/**
 * A version lease outlives a provider call; a retry reclaims it by owner, so
 * it may be shorter than the activity's 12-hour start-to-close.
 */
export const TRANSCRIPT_LEASE_SECONDS = 3 * 60 * 60;

export const MINUTE_MILLISECONDS = 60_000;

/** At most this many pieces of one meeting track are sent to the model at once. */
const MEETING_PIECE_CONCURRENCY = 4;

/**
 * The longest piece of a meeting track sent in one request when its speakers
 * don't come from the model, well under the hours a model may take: a long
 * request is one long wait that, when it fails, is lost whole, while pieces
 * this long are each back in seconds to a minute and heard a few at once.
 */
export const MEETING_PIECE_MAX_MILLISECONDS = 20 * MINUTE_MILLISECONDS;

/**
 * How long one transcript may take from the moment it was asked for, waiting
 * and every retry included, before it fails as `timed_out`: half an hour plus
 * three times the audio's length, at most twelve hours. A text-only model's
 * word alignment runs on the worker's CPU at roughly half the audio's length
 * per CPU, so an hour-long meeting on a one-CPU worker takes about an hour;
 * the budget leaves room for that and a lost attempt, and still ends in a
 * failed state the person can retry rather than "Transcribing" for a day.
 */
export function recordingTranscriptBudgetMilliseconds(audioMilliseconds: number): number {
  return Math.min(
    12 * 60 * MINUTE_MILLISECONDS,
    30 * MINUTE_MILLISECONDS + 3 * Math.max(0, audioMilliseconds),
  );
}

export function shiftWords(
  words: readonly RecordingTranscribedWord[],
  offsetMilliseconds: number,
): RecordingTranscribedWord[] {
  if (offsetMilliseconds === 0) return [...words];
  return words.map((word) => ({
    ...word,
    startMilliseconds: word.startMilliseconds + offsetMilliseconds,
    endMilliseconds: word.endMilliseconds + offsetMilliseconds,
  }));
}

/** The prepared formats as a model names them. */
function preparedPieceFormat(extension: string): RecordingPieceFormat {
  if (extension === "wav") return "wav";
  return extension === "m4a" ? "mp4" : "webm";
}

/** Formats the worker can write, in the order it prefers them for a model. */
const WRITABLE_PIECE_FORMATS: readonly RecordingPieceFormat[] = ["flac", "wav", "webm", "mp4"];

/**
 * One track's view of the pieces kept for a version: reuses a kept piece
 * asked the same question, and saves each new one.
 */
export function trackPieceResults(input: {
  kept: readonly RecordingTranscriptPieceResult[];
  trackNumber: number;
  save: (piece: RecordingTranscriptPieceResult) => Promise<void>;
  onReused?: (pieceIndex: number) => void;
}): RecordingPieceResults {
  return {
    reuse: (pieceIndex, requestKey) => {
      const found = input.kept.find(
        (piece) =>
          piece.trackNumber === input.trackNumber &&
          piece.pieceIndex === pieceIndex &&
          piece.requestKey === requestKey,
      );
      const result = found ? keptTranscriptionResult(found.result) : null;
      if (result) input.onReused?.(pieceIndex);
      return result;
    },
    keep: async (pieceIndex, requestKey, result) => {
      await input.save({
        trackNumber: input.trackNumber,
        pieceIndex,
        requestKey,
        result: result as unknown as Record<string, unknown>,
      });
    },
  };
}

/** A kept piece read back; anything not shaped like a result is asked again. */
function keptTranscriptionResult(value: unknown): RecordingTranscriptionResult | null {
  if (!value || typeof value !== "object") return null;
  const result = value as Partial<RecordingTranscriptionResult>;
  if (!Array.isArray(result.words) || !Array.isArray(result.languages)) return null;
  if (typeof result.diarized !== "boolean") return null;
  return {
    languages: result.languages.filter(
      (language): language is string => typeof language === "string",
    ),
    audioMilliseconds:
      typeof result.audioMilliseconds === "number" ? result.audioMilliseconds : null,
    diarized: result.diarized,
    words: result.words,
    ...(typeof result.text === "string" ? { text: result.text } : {}),
    ...(result.usage ? { usage: result.usage } : {}),
  };
}

/**
 * Pieces a version's earlier attempts already got back from the provider.
 * `reuse` answers a piece only when it was asked the same question.
 */
export type RecordingPieceResults = {
  reuse: (pieceIndex: number, requestKey: string) => RecordingTranscriptionResult | null;
  keep: (
    pieceIndex: number,
    requestKey: string,
    result: RecordingTranscriptionResult,
  ) => Promise<void>;
};

/**
 * What one piece asks a model, as a hash: the model and options, where the
 * piece starts and ends, the format it is sent in and the audio itself.
 */
export function recordingPieceRequestKey(input: {
  model: string;
  request: Pick<RecordingTranscriptionRequest, "language" | "diarize" | "maxSpeakers" | "keyterms">;
  audioSha256: string;
  startMilliseconds: number;
  endMilliseconds: number;
  whole: boolean;
  format: RecordingPieceFormat | null;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        1,
        input.model,
        input.request.language ?? null,
        input.request.diarize ?? null,
        input.request.maxSpeakers ?? null,
        input.request.keyterms ?? null,
        input.audioSha256,
        input.whole ? null : [input.startMilliseconds, input.endMilliseconds],
        input.format,
      ]),
    )
    .digest("hex");
}

/**
 * Transcribe one track with a model, converting it when the model needs
 * another format and sending it in overlapping pieces when it is longer
 * than the model takes in one request. With `pieces`, a piece an earlier
 * attempt already got back is reused, and each new one is kept as soon as
 * it is back, so a lost worker never pays for the same audio twice.
 */
export async function transcribeTrack(input: {
  provider: RecordingTranscriptionProvider;
  spec: RecordingTranscriptionModelSpec;
  /** The track, as a file for a long one: only its pieces are read into memory. */
  audio: (RecordingTranscriptionAudio | RecordingAudioFile) & { extension: string };
  durationMilliseconds: number;
  ffmpegPath: string;
  credentials: RecordingTranscriptionCredentials | null;
  request: Omit<RecordingTranscriptionRequest, "audio">;
  onPiece?: (index: number) => void;
  tempRoot?: string;
  /** Places the words of a model that returns only text. */
  aligner?: RecordingWordAligner | null;
  /** Adds each aligned piece's placement counts and scores. */
  onAligned?: (aligned: RecordingAlignedWords) => void;
  pieces?: RecordingPieceResults;
  /**
   * The track's stretches with sound: only those are sent, in pieces of
   * their own, and none means nothing is sent. Omitted, the whole track is.
   * Speakers the model told apart don't carry across pieces, so this is for
   * tracks whose speakers come from elsewhere.
   */
  sound?: ReadonlyArray<RecordingSoundRange> | null;
  /**
   * Pieces no longer than `maxMilliseconds`, cut in one of `pauses` near it
   * where there is one. Only for tracks whose speakers don't come from the
   * model, since its speakers don't carry across pieces.
   */
  pieceLimit?: {
    maxMilliseconds: number;
    pauses: ReadonlyArray<RecordingSoundRange>;
  } | null;
  /** Adds the milliseconds of audio each piece sent to the model. */
  onSent?: (milliseconds: number) => void;
  /** Each provider request that failed, for the operator's log. */
  onFailedRequest?: (failure: RecordingTranscriptionRequestFailure) => void;
}): Promise<RecordingTranscriptionResult> {
  const shape = pieceShape(input.spec, input.audio.extension);
  const { source, format } = shape;
  const maxPieceMilliseconds = input.pieceLimit
    ? Math.min(
        shape.maxPieceMilliseconds ?? Number.POSITIVE_INFINITY,
        input.pieceLimit.maxMilliseconds,
      )
    : shape.maxPieceMilliseconds;
  const pauses = input.pieceLimit?.pauses ?? [];
  const pieces = input.sound
    ? planRecordingSoundPieces(
        input.durationMilliseconds,
        maxPieceMilliseconds,
        input.sound,
        pauses,
      )
    : planRecordingTranscriptionPieces(
        input.durationMilliseconds,
        maxPieceMilliseconds,
        undefined,
        pauses,
      );
  if (pieces.length === 0) {
    return {
      languages: [],
      audioMilliseconds: input.durationMilliseconds,
      diarized: false,
      words: [],
    };
  }
  const audioSha256 = input.pieces ? await recordingAudioSha256(input.audio) : "";
  // Pieces are heard a few at once: a long meeting's pieces one after another
  // took as long as all their requests together.
  const parts = await mapConcurrently(pieces, MEETING_PIECE_CONCURRENCY, async (piece, index) => {
    input.onPiece?.(index);
    const whole =
      pieces.length === 1 &&
      piece.startMilliseconds === 0 &&
      piece.endMilliseconds >= Math.ceil(input.durationMilliseconds);
    const requestKey = input.pieces
      ? recordingPieceRequestKey({
          model: input.spec.model,
          request: input.request,
          audioSha256,
          startMilliseconds: piece.startMilliseconds,
          endMilliseconds: piece.endMilliseconds,
          whole,
          format,
        })
      : "";
    const reused = input.pieces?.reuse(index, requestKey) ?? null;
    // A text-only model's piece kept before its words were placed is placed
    // again, which needs its audio; everything else is reused as it is.
    if (reused && (reused.words.length > 0 || !input.aligner)) {
      return { piece, result: reused };
    }
    const audio =
      whole && !format
        ? {
            bytes: await recordingAudioBytes(input.audio),
            mimeType: input.audio.mimeType,
            fileName: input.audio.fileName,
          }
        : await measureRecordingStage("convert", () =>
            renderRecordingAudioPiece({
              audio: input.audio,
              startMilliseconds: piece.startMilliseconds,
              endMilliseconds: piece.endMilliseconds,
              whole,
              format: format ?? source,
              ffmpegPath: input.ffmpegPath,
              tempRoot: input.tempRoot,
              signal: input.request.signal,
            }),
          ).then((rendered) => ({
            bytes: rendered.bytes,
            mimeType: rendered.mimeType,
            // The whole track in another container keeps the track's name.
            fileName: `${input.audio.fileName.replace(/\.[^.]+$/u, "")}${whole ? "" : `-${index}`}.${rendered.extension}`,
          }));
    // Each piece is its own provider request: a subscription provider sends
    // one request identity at most once, so pieces must not share it.
    const scope =
      input.request.scope && !whole
        ? { ...input.request.scope, requestId: `${input.request.scope.requestId}:p${index}` }
        : input.request.scope;
    let result = reused;
    if (!result) {
      result = await measureRecordingStage("transcribe", () =>
        sendRecordingTranscriptionRequest({
          provider: input.provider,
          request: {
            ...input.request,
            ...(scope ? { scope } : {}),
            audio: { bytes: audio.bytes, mimeType: audio.mimeType, fileName: audio.fileName },
          },
          credentials: input.credentials,
          audioMilliseconds: piece.endMilliseconds - piece.startMilliseconds,
          ...(input.onFailedRequest ? { onFailure: input.onFailedRequest } : {}),
        }),
      ).catch((error: unknown) => {
        throw asRecordingTranscriptionError(error);
      });
      // Kept the moment it is paid for: placing a text-only model's words
      // can take as long as the audio, and a worker lost meanwhile must not
      // ask again.
      await input.pieces?.keep(index, requestKey, result);
      input.onSent?.(piece.endMilliseconds - piece.startMilliseconds);
    }
    const aligned = await alignPiece(input, audio, result);
    if (aligned !== result) await input.pieces?.keep(index, requestKey, aligned);
    return { piece, result: aligned };
  });
  const merged = mergeRecordingTranscriptionPieces(parts);
  // Leaving quiet out doesn't shorten the track.
  return input.sound ? { ...merged, audioMilliseconds: input.durationMilliseconds } : merged;
}

/**
 * Give a text-only model's piece word timings by aligning its text on the
 * same audio it heard. Results that already time their words pass through.
 */
async function alignPiece(
  input: {
    aligner?: RecordingWordAligner | null;
    onAligned?: (aligned: RecordingAlignedWords) => void;
    request: { signal?: AbortSignal | undefined };
  },
  audio: RecordingTranscriptionAudio,
  result: RecordingTranscriptionResult,
): Promise<RecordingTranscriptionResult> {
  if (result.words.length > 0 || !input.aligner) return result;
  const text = recordingTextWords(result.text);
  if (text.length === 0) return result;
  const aligner = input.aligner;
  const aligned = await measureRecordingStage("align", () =>
    aligner.align(audio, text, { signal: input.request.signal }),
  );
  input.onAligned?.(aligned);
  return { ...result, words: alignedTranscribedWords(text, aligned) };
}

/**
 * The longest dictation piece every model that may hear it takes in one
 * request, by length and by the size of a 16 kHz WAV piece (the largest
 * form a piece is sent in), capped by the service's own limits.
 */
export function dictationPieceLimitMilliseconds(
  providers: readonly DictationProvider[],
  service: { maxDurationSeconds: number; maxSizeBytes: number },
): number {
  const wavBytesPerSecond = RECORDING_PIECE_BYTES_PER_SECOND.wav!;
  const bytesToMilliseconds = (bytes: number) =>
    Math.floor(((bytes * 0.9) / wavBytesPerSecond) * 1_000);
  const limits = [
    service.maxDurationSeconds * 1_000,
    bytesToMilliseconds(service.maxSizeBytes),
    ...providers.flatMap(({ model }) => [
      ...(model.capabilities.maxDurationSeconds === null
        ? []
        : [model.capabilities.maxDurationSeconds * 1_000]),
      ...(model.capabilities.maxFileBytes === null
        ? []
        : [bytesToMilliseconds(model.capabilities.maxFileBytes)]),
    ]),
  ];
  return Math.min(...limits);
}

/**
 * The format a model is sent a track in (null keeps the prepared one) and
 * the longest piece it takes in one request.
 */
function pieceShape(
  spec: RecordingTranscriptionModelSpec,
  extension: string,
): {
  source: RecordingPieceFormat;
  format: RecordingPieceFormat | null;
  maxPieceMilliseconds: number | null;
} {
  const source = preparedPieceFormat(extension);
  const accepted = spec.audioFormats;
  let format: RecordingPieceFormat | null = null;
  if (source === "wav" && (!accepted || accepted.includes("flac"))) {
    // The same samples in half the upload, and quick to write: FLAC of an
    // hour takes seconds, where Opus takes most of a minute. A model that
    // names no formats takes FLAC like any other speech API.
    format = "flac";
  } else if (accepted && !accepted.includes(source)) {
    format = WRITABLE_PIECE_FORMATS.find((candidate) => accepted.includes(candidate)) ?? null;
    if (!format) throw new PermanentRecordingFailure("model_unavailable");
  } else if (!accepted && source === "mp4") {
    // A meeting's kept file is Opus in MP4. A model that names no formats
    // gets the same Opus in WebM, which every speech API that reads Opus
    // takes; MP4 is mostly expected to hold AAC. Only the container changes.
    format = "webm";
  }
  const { maxDurationSeconds, maxFileBytes } = spec.capabilities;
  const bytesPerSecond = RECORDING_PIECE_BYTES_PER_SECOND[format ?? source];
  const limits = [
    maxDurationSeconds === null ? null : maxDurationSeconds * 1_000,
    // Converted audio has a known rate; keep a tenth spare under the file limit.
    maxFileBytes !== null && bytesPerSecond
      ? Math.floor(((maxFileBytes * 0.9) / bytesPerSecond) * 1_000)
      : null,
  ].filter((limit): limit is number => limit !== null);
  return {
    source,
    format,
    maxPieceMilliseconds: limits.length > 0 ? Math.min(...limits) : null,
  };
}

/**
 * How a meeting's transcript is paid for. A deployment-funded model with a
 * credit price is charged in Opengeni credits where credit billing is on;
 * everything else (the workspace's own key or subscription, or a
 * deployment that does not charge credits) counts toward the workspace's
 * allowance at its list price.
 */
/** Count one aligned piece into the version's alignment telemetry. */
export function addAlignment(
  telemetry: { alignment: RecordingProcessingReport["alignment"] },
  aligned: RecordingAlignedWords,
): void {
  const total = (telemetry.alignment ??= {
    words: 0,
    anchoredWords: 0,
    spreadWords: 0,
    untimedWords: 0,
    scoredWords: 0,
    scoreSum: 0,
  });
  total.words += aligned.words.length;
  total.anchoredWords += aligned.anchoredWords;
  total.spreadWords += aligned.spreadWords;
  total.untimedWords += aligned.untimedWords;
  for (const word of aligned.words) {
    if (word.score === null) continue;
    total.scoredWords += 1;
    total.scoreSum += word.score;
  }
}

export function meetingCharge(
  settings: Settings,
  provider: RecordingTranscriptionProvider,
  spec: RecordingTranscriptionModelSpec,
): { pricing: VoiceInputPricing } | null {
  if (provider.funding !== "deployment" || !voiceInputCreditBillingActive(settings)) return null;
  return spec.creditPricing ? { pricing: spec.creditPricing } : null;
}

/**
 * Wait for every track's work, then fail with the first track's failure, if
 * any: a track that fails never leaves another still running unseen, which a
 * retry would otherwise race.
 */
export async function everyTrack(work: ReadonlyArray<Promise<void>>): Promise<void> {
  const settled = await Promise.allSettled(work);
  for (const result of settled) if (result.status === "rejected") throw result.reason;
}

/**
 * One uploaded chunk's bytes. With `read`, a chunk is downloaded once for
 * everything made from the track's pieces in this attempt.
 */
export async function readTrackChunk(
  storage: ObjectStorage,
  chunk: { chunkNumber: number; objectKey: string },
  read?: Map<number, Uint8Array>,
): Promise<Uint8Array | null> {
  const known = read?.get(chunk.chunkNumber);
  if (known) return known;
  const bytes = (await storage.getObjectBytes(chunk.objectKey))?.bytes ?? null;
  if (bytes && read) read.set(chunk.chunkNumber, bytes);
  return bytes;
}

/** How many characters a transcript's lines hold, for telemetry that never carries the words. */
export function transcriptCharacters(segments: ReadonlyArray<{ text: string }>): number {
  return segments.reduce((total, segment) => total + segment.text.length, 0);
}
