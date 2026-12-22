import type { CreateRecordingRequest, RecordingStorageFailure } from "@opengeni/contracts";
import type { LiveTranscriptTransport } from "../recording-live";
import type { OpenGeniRecordingsClient } from "./client";

/**
 * The client calls a recorder needs. An {@link OpenGeniRecordingsClient}
 * satisfies it; the live calls are needed only for `liveTranscript`.
 */
export type RecordingTransport = Pick<
  OpenGeniRecordingsClient,
  | "createRecording"
  | "createRecordingUploads"
  | "completeRecordingChunks"
  | "finalizeRecording"
  | "deleteRecording"
> &
  /** Needed to rename a recording once the server has it. */
  Partial<Pick<OpenGeniRecordingsClient, "updateRecording" | "reportRecordingTimings">> &
  Partial<LiveTranscriptTransport>;

/** One encoded piece of one track, as captured. */
export type RecordingChunk = {
  recordingId: string;
  trackNumber: number;
  chunkNumber: number;
  bytes: Uint8Array;
  /** Lowercase hex SHA-256 of `bytes`. */
  sha256: string;
  /** When the chunk's audio starts, from the start of the recording. */
  startMilliseconds: number;
  durationMilliseconds: number;
};

/** A chunk the local store holds, without its bytes (read them with `readChunk`). */
export type StoredRecordingChunk = Omit<RecordingChunk, "bytes"> & {
  byteLength: number;
};

/** What the local store knows about a recording until the server has all of it. */
export type StoredRecording = {
  workspaceId: string;
  recordingId: string;
  /**
   * Who made it, as the app knows them (such as their sign-in email), so
   * their recordings can be found and removed when they sign out. Absent
   * when the app gave none; such a recording counts as anyone's.
   */
  ownerId?: string;
  create: CreateRecordingRequest;
  /** The server has the recording. */
  created: boolean;
  /** `stopped` once capture ended; the recording is then finalized after its last upload. */
  phase: "capturing" | "stopped";
  endedAt: string | null;
  /** Chunks captured so far per track number. */
  chunkCounts: Record<number, number>;
  /** A title given after the server had the recording, still to be sent. */
  pendingTitle?: string;
  /**
   * When the server answered that it no longer has the recording (deleted
   * there, by its owner or by retention) while this device still held audio
   * for it. The audio stays here for its owner: resume() leaves the recording
   * alone, since trying again on its own would only be refused again;
   * retry() asks the server once more, and discard() removes it.
   */
  gone?: string;
  updatedAt: number;
};

/**
 * Durable local storage for chunks that are not confirmed by the server yet.
 * Listing returns chunk details only, so a long recording that waited
 * offline is never read into memory at once; bytes are read one chunk at a
 * time as they are sent.
 */
export interface RecordingChunkStore {
  putRecording(recording: StoredRecording): Promise<void>;
  getRecording(recordingId: string): Promise<StoredRecording | null>;
  listRecordings(): Promise<StoredRecording[]>;
  /** Removes the recording and every chunk it still has. */
  deleteRecording(recordingId: string): Promise<void>;
  putChunk(chunk: RecordingChunk): Promise<void>;
  /** Every stored chunk of the recording, ordered by track then chunk number. */
  listChunks(recordingId: string): Promise<StoredRecordingChunk[]>;
  /** One stored chunk's bytes; null once it is gone. */
  readChunk(
    recordingId: string,
    trackNumber: number,
    chunkNumber: number,
  ): Promise<Uint8Array | null>;
  deleteChunks(recordingId: string, trackNumber: number, chunkNumbers: number[]): Promise<void>;
}

export type RecordingUploadStatus = {
  recordingId: string;
  /** The server has the recording, so it shows in recording lists. */
  created: boolean;
  /**
   * The title the server named the recording with itself when it created
   * it, such as its owner's calendar event at the time; absent when it kept
   * the one it was given or has none yet.
   */
  serverTitle?: string;
  /** Chunks stored locally and not confirmed by the server yet. */
  pendingChunks: number;
  pendingBytes: number;
  /** A transfer is running now. */
  uploading: boolean;
  /** The last transfer failed and will be retried; null once a retry succeeds. */
  retryingAfterError: string | null;
  /**
   * With `retryingAfterError`: whether that failure came while the device
   * was demonstrably online. True when the server or storage answered with an
   * HTTP error, or when storage could not be reached right after the API
   * answered (as when storage refuses this page's cross-origin upload); false
   * when nothing answered, as when the connection is down. Either way the
   * audio stays on this device and the upload keeps retrying. Absent when not
   * retrying.
   */
  retryingWhileOnline?: boolean;
  /** A failure retrying cannot fix, such as the recording being deleted elsewhere. */
  failed: { code: string; message: string } | null;
  /**
   * Uploads to storage failing in a row (the API answered, storage did not
   * take the audio): how many, since when and the last failure as this
   * device saw it. The audio stays here and the upload keeps retrying.
   * Absent once an upload to storage gets through. Sent with the next
   * reservation so the server records why audio stopped arriving.
   */
  storageFailure?: RecordingStorageFailure;
  finalized: boolean;
  /**
   * Capture ended before any audio was recorded (stopped at once, or the app was
   * killed first), so the empty recording was removed instead of finalized.
   */
  discarded: boolean;
};
