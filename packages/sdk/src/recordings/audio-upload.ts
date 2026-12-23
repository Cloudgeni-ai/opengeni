import type { CreateRecordingRequest, RecordingCaptureSource } from "@opengeni/contracts";
import { audioFileCreatedAt, audioFileDurationMilliseconds } from "../recording-audio-duration";
import type { RecordingUploadStatus } from "./upload-types";
import type { RecordingUploader } from "./uploader";
import { sha256Hex } from "@opengeni/contracts/values";

/** The largest piece {@link uploadRecordingAudio} sends in one upload. */
export const RECORDING_AUDIO_UPLOAD_PIECE_BYTES = 8 * 1024 * 1024;

export type UploadRecordingAudioOptions = {
  uploader: RecordingUploader;
  workspaceId: string;
  /** Who is sending it; see {@link StoredRecording.ownerId}. */
  ownerId?: string;
  /** One encoded audio file, such as a recorder's WebM or a phone's AAC. */
  audio: Blob;
  /** Its type; the blob's own type by default. */
  mimeType?: string;
  /** How long it plays. Read from an MP4 (M4A) file when omitted; 0 otherwise. */
  durationMilliseconds?: number;
  /** A new id by default. */
  recordingId?: string;
  /** What the recording is, as at the start of a capture. */
  create?: Omit<CreateRecordingRequest, "recordingId" | "tracks" | "startedAt"> & {
    startedAt?: string;
  };
  /** What the audio was recorded from. Default: the microphone. */
  source?: RecordingCaptureSource;
  /**
   * Called once every piece is saved on the device, before the upload is
   * waited for. From then on the recording survives the app closing: the
   * uploader's resume finishes it on the next start.
   */
  onStored?: (recordingId: string) => void;
  /** Stop waiting for the upload (it continues in the background). */
  signal?: AbortSignal;
};

/**
 * Send audio the app already has, such as a file or speech kept on the
 * device, as a new one-track recording. It goes the way live capture does:
 * stored locally first and uploaded in the background, so a dropped
 * connection only delays it. Resolves as {@link RecordingUploader.finish}
 * does, once the server has it and transcription has started.
 */
export async function uploadRecordingAudio(
  options: UploadRecordingAudioOptions,
): Promise<RecordingUploadStatus> {
  const mimeType = options.mimeType || options.audio.type;
  if (!mimeType) throw new TypeError("uploadRecordingAudio needs the audio's type.");
  const bytes = new Uint8Array(await options.audio.arrayBuffer());
  if (bytes.byteLength === 0) throw new TypeError("uploadRecordingAudio needs audio.");
  const recordingId = options.recordingId ?? crypto.randomUUID();
  const duration = Math.max(
    0,
    Math.round(options.durationMilliseconds ?? audioFileDurationMilliseconds(bytes) ?? 0),
  );
  const { startedAt, ...create } = options.create ?? {};
  // A given start, else the date the file says it was recorded, else it ended
  // just now. Either way it lasts as long as the audio plays, not as long as
  // it took to bring in.
  const now = Date.now();
  const recorded = audioFileCreatedAt(bytes)?.getTime();
  const startedAtMilliseconds = startedAt
    ? Date.parse(startedAt)
    : recorded !== undefined && recorded + duration <= now + 60_000
      ? recorded
      : now - duration;
  if (!Number.isFinite(startedAtMilliseconds)) {
    throw new TypeError("uploadRecordingAudio needs a valid startedAt.");
  }
  await options.uploader.begin({
    workspaceId: options.workspaceId,
    ...(options.ownerId ? { ownerId: options.ownerId } : {}),
    recordingId,
    create: {
      ...create,
      recordingId,
      startedAt: new Date(startedAtMilliseconds).toISOString(),
      tracks: [{ trackNumber: 0, source: options.source ?? "microphone", mimeType }],
    },
  });
  // Pieces of one file concatenate back into it, as a recorder's chunks do.
  const pieces = Math.max(1, Math.ceil(bytes.byteLength / RECORDING_AUDIO_UPLOAD_PIECE_BYTES));
  for (let index = 0; index < pieces; index += 1) {
    const from = index * RECORDING_AUDIO_UPLOAD_PIECE_BYTES;
    const piece = bytes.subarray(
      from,
      Math.min(bytes.byteLength, from + RECORDING_AUDIO_UPLOAD_PIECE_BYTES),
    );
    const start = Math.round((duration * from) / bytes.byteLength);
    const end = Math.round((duration * (from + piece.byteLength)) / bytes.byteLength);
    await options.uploader.addChunk({
      recordingId,
      trackNumber: 0,
      chunkNumber: index,
      bytes: piece,
      sha256: await sha256Hex(piece),
      startMilliseconds: start,
      durationMilliseconds: end - start,
    });
  }
  options.onStored?.(recordingId);
  return await options.uploader.finish(recordingId, {
    endedAt: new Date(startedAtMilliseconds + duration),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}
