/**
 * Local-first meeting recording for any JavaScript host.
 *
 * {@link OpenGeniRecordingsClient} is the typed client for the recordings API.
 * Capture never waits on the network: every chunk is written to a local
 * {@link RecordingChunkStore} first, then a {@link RecordingUploader} pushes
 * it straight to object storage through presigned URLs and confirms it.
 * A reload, a crash or an hour offline loses nothing; {@link RecordingUploader.resume}
 * finishes whatever an earlier page left behind.
 *
 * - {@link createBrowserRecorder} captures the microphone and, where the
 *   browser can share it, a tab's or the system's audio, as separate tracks.
 * - Other hosts (React Native, desktop shells) implement {@link Recorder} on
 *   their own capture and feed its encoded chunks to a {@link RecordingUploader}
 *   with {@link RecordingUploader.addChunk}; a {@link RecorderPlatform} hands
 *   such a recorder to the React hooks.
 */

export {
  microphoneSilenceWatch,
  SILENT_MICROPHONE_AFTER_MS,
  SILENT_MICROPHONE_LEVEL,
  SILENT_MICROPHONE_REOPENS,
  type MicrophoneSilence,
} from "./recording-silence";
export * from "./recording-live";
export { audioFileCreatedAt, audioFileDurationMilliseconds } from "./recording-audio-duration";
export * from "./recordings/audio-upload";
export * from "./recordings/browser-recorder";
export * from "./recordings/chunk-stores";
export * from "./recordings/client";
export * from "./recordings/images";
export { sha256Hex } from "@opengeni/contracts/values";
export * from "./recordings/recorder-types";
export * from "./recordings/system-audio";
export * from "./recordings/upload-types";
export {
  RECORDING_GONE,
  RECORDING_CHUNK_UNREADABLE,
  RECORDING_STORAGE_UNREACHABLE_FAILURES,
  recordingStorageUnreachable,
  type RecordingUploaderOptions,
  RecordingUploader,
} from "./recordings/uploader";
